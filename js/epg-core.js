(function (root) {
    'use strict';

    /**
     * XMLTV EPG engine shared by the Web Worker (js/epg-worker.js) and the main-thread fallback.
     *
     * Designed for very large guides (e.g. 2 MB .gz -> 30 MB XML, 70k+ programmes) on Tizen 4.0:
     *  - gzip is inflated incrementally (pako) and decoded with a streaming TextDecoder,
     *  - XML is scanned with indexOf() (no DOMParser / no full in-memory document),
     *  - only programmes inside a time window and for wanted channels are kept,
     *  - the compact result is cached in IndexedDB so later launches skip the download.
     *
     * Compact programme tuple: [startSec, stopSec, titleIdx, descIdx, categoryIdx] (UTC epoch seconds);
 * the *Idx fields index into record.strs, a de-duplicated string table (the same show description
 * repeats all day, so this cuts guide memory roughly 4x).
     * ES5 only.
     */

    var DB_NAME = 'tizen_iptv_epg';
    var DB_STORE = 'guides';
    var DB_VERSION = 1;

    var P_START = 0;
    var P_STOP = 1;
    var P_TITLE = 2;
    var P_DESC = 3;
    var P_CAT = 4;

    var ENTITY_RE = /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g;
    var NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

    function decodeEntities(s) {
        if (!s || s.indexOf('&') === -1) {
            return s;
        }
        return s.replace(ENTITY_RE, function (m, ent) {
            if (ent.charAt(0) === '#') {
                var code = ent.charAt(1) === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
                if (code > 0 && code < 0x110000) {
                    try {
                        return String.fromCharCode(code);
                    } catch (e) {
                        return '';
                    }
                }
                return '';
            }
            return NAMED[ent] || m;
        });
    }

    function cleanText(s) {
        if (!s) {
            return '';
        }
        if (s.indexOf('<![CDATA[') !== -1) {
            s = s.replace(/<!\[CDATA\[/g, '').replace(/\]\]>/g, '');
        }
        return decodeEntities(s).replace(/\s+/g, ' ').trim();
    }

    /** "20261204183000 +0000" -> UTC epoch seconds. Missing zone = UTC (XMLTV spec). */
    function parseXmltvTime(str) {
        if (!str || str.length < 12) {
            return NaN;
        }
        var y = +str.substr(0, 4);
        var mo = +str.substr(4, 2) - 1;
        var d = +str.substr(6, 2);
        var h = +str.substr(8, 2);
        var mi = +str.substr(10, 2);
        var se = str.length >= 14 ? (+str.substr(12, 2) || 0) : 0;
        var ms = Date.UTC(y, mo, d, h, mi, se);
        var m = /([+-])(\d{2}):?(\d{2})\s*$/.exec(str);
        if (m) {
            var offMin = (+m[2]) * 60 + (+m[3]);
            ms -= (m[1] === '-' ? -1 : 1) * offMin * 60000;
        }
        return Math.floor(ms / 1000);
    }

    function normalizeName(name) {
        return String(name || '').toLowerCase().replace(/&amp;/g, '&').replace(/[^a-z0-9]+/g, '');
    }

    function attr(head, name) {
        var key = name + '="';
        var i = head.indexOf(key);
        if (i === -1) {
            key = name + "='";
            i = head.indexOf(key);
            if (i === -1) {
                return '';
            }
            var endS = head.indexOf("'", i + key.length);
            return endS === -1 ? '' : head.substring(i + key.length, endS);
        }
        var end = head.indexOf('"', i + key.length);
        return end === -1 ? '' : head.substring(i + key.length, end);
    }

    function innerOf(block, tag, from) {
        var open = block.indexOf('<' + tag, from || 0);
        if (open === -1) {
            return '';
        }
        var gt = block.indexOf('>', open);
        if (gt === -1 || block.charAt(gt - 1) === '/') {
            return '';
        }
        var close = block.indexOf('</' + tag + '>', gt);
        if (close === -1) {
            return '';
        }
        return block.substring(gt + 1, close);
    }

    /**
     * Incremental XMLTV parser: push() decoded text in any chunk size, then finish().
     * opts: { windowStart, windowEnd (epoch sec), maxDesc, wantedIds: {id:1}, wantedNames: {normName:1} }
     */
    function EpgStreamParser(opts) {
        opts = opts || {};
        this.windowStart = opts.windowStart || 0;
        this.windowEnd = opts.windowEnd || 4102444800;
        this.maxDesc = opts.maxDesc || 600;
        this.wantedIds = opts.wantedIds || null;
        this.wantedNames = opts.wantedNames || null;
        this.buf = '';
        this.channelsDone = false;
        this.names = {};
        this.keepChannel = {};
        this.progs = {};
        this.strs = [''];
        this.strIdx = { '$': 0 };
        this.total = 0;
        this.kept = 0;
        this.minStart = 0;
        this.maxStop = 0;
    }

    EpgStreamParser.prototype._isWanted = function (id) {
        if (this.keepChannel[id] !== undefined) {
            return this.keepChannel[id];
        }
        var keep = true;
        if (this.wantedIds || this.wantedNames) {
            keep = !!((this.wantedIds && this.wantedIds[id]) ||
                (this.wantedNames && this.names[id] && this.wantedNames[normalizeName(this.names[id])]));
        }
        this.keepChannel[id] = keep;
        return keep;
    };

    EpgStreamParser.prototype._intern = function (s) {
        var key = '$' + s;
        var idx = this.strIdx[key];
        if (idx === undefined) {
            idx = this.strs.length;
            this.strs.push((' ' + s).slice(1));
            this.strIdx[key] = idx;
        }
        return idx;
    };

    EpgStreamParser.prototype._handleChannel = function (block) {
        var gt = block.indexOf('>');
        var id = decodeEntities(attr(block.substring(0, gt), 'id'));
        if (!id) {
            return;
        }
        var name = cleanText(innerOf(block, 'display-name', gt));
        // Copy out of the big buffer (avoid V8 sliced strings pinning the chunk in memory)
        this.names[id] = (' ' + name).slice(1);
    };

    EpgStreamParser.prototype._handleProgramme = function (block) {
        this.total++;
        var gt = block.indexOf('>');
        if (gt === -1) {
            return;
        }
        var head = block.substring(0, gt);
        var start = parseXmltvTime(attr(head, 'start'));
        var stop = parseXmltvTime(attr(head, 'stop'));
        if (isNaN(start)) {
            return;
        }
        if (isNaN(stop) || stop <= start) {
            stop = start + 1800;
        }
        if (stop < this.windowStart || start > this.windowEnd) {
            return;
        }
        var ch = decodeEntities(attr(head, 'channel'));
        if (!ch || !this._isWanted(ch)) {
            return;
        }
        var title = cleanText(innerOf(block, 'title', gt)) || 'No information';
        var desc = cleanText(innerOf(block, 'desc', gt));
        if (desc.length > this.maxDesc) {
            desc = desc.slice(0, this.maxDesc - 1) + '…';
        }
        var cat = cleanText(innerOf(block, 'category', gt));
        var list = this.progs[ch];
        if (!list) {
            list = this.progs[ch] = [];
        }
        list.push([start, stop, this._intern(title), this._intern(desc), this._intern(cat)]);
        this.kept++;
        if (!this.minStart || start < this.minStart) {
            this.minStart = start;
        }
        if (stop > this.maxStop) {
            this.maxStop = stop;
        }
    };

    EpgStreamParser.prototype.push = function (text) {
        var buf = this.buf ? this.buf + text : text;
        var pos = 0;
        var len = buf.length;
        while (pos < len) {
            var ip = buf.indexOf('<programme', pos);
            var ic = this.channelsDone ? -1 : buf.indexOf('<channel', pos);
            var end;
            if (ic !== -1 && (ip === -1 || ic < ip)) {
                end = buf.indexOf('</channel>', ic);
                if (end === -1) {
                    pos = ic;
                    break;
                }
                this._handleChannel(buf.substring(ic, end));
                pos = end + 10;
                continue;
            }
            if (ip === -1) {
                // keep a small tail in case "<programme" is split across chunks
                pos = Math.max(pos, len - 16);
                break;
            }
            this.channelsDone = true;
            end = buf.indexOf('</programme>', ip);
            if (end === -1) {
                pos = ip;
                break;
            }
            this._handleProgramme(buf.substring(ip, end));
            pos = end + 12;
        }
        this.buf = pos < len ? buf.substring(pos) : '';
    };

    EpgStreamParser.prototype.finish = function () {
        this.buf = '';
        this.strIdx = null;
        var ids = Object.keys(this.progs);
        for (var i = 0; i < ids.length; i++) {
            this.progs[ids[i]].sort(function (a, b) {
                return a[P_START] - b[P_START];
            });
        }
        var names = {};
        for (var id in this.names) {
            if (Object.prototype.hasOwnProperty.call(this.names, id) && this.progs[id]) {
                names[id] = this.names[id];
            }
        }
        return {
            progs: this.progs,
            strs: this.strs,
            names: names,
            channelCount: ids.length,
            total: this.total,
            kept: this.kept,
            minStart: this.minStart,
            maxStop: this.maxStop
        };
    };

    /**
     * Inflate (if gzip) + decode + parse an ArrayBuffer in slices.
     * yieldFn(fn) decides how the next slice is scheduled (immediate in a worker, setTimeout on main thread).
     */
    function processBuffer(arrayBuffer, parser, onProgress, yieldFn, done) {
        var bytes = new Uint8Array(arrayBuffer);
        var isGzip = bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
        var decoder = new root.TextDecoder('utf-8');
        var SLICE = 192 * 1024;
        var pos = 0;
        var inflator = null;
        var failed = false;

        if (isGzip) {
            if (!root.pako || !root.pako.Inflate) {
                done(new Error('gzip EPG but pako inflate library is not loaded'));
                return;
            }
            inflator = new root.pako.Inflate({ chunkSize: 256 * 1024 });
            inflator.onData = function (chunk) {
                parser.push(decoder.decode(chunk, { stream: true }));
            };
        }

        function step() {
            if (failed) {
                return;
            }
            var end = Math.min(bytes.length, pos + SLICE);
            var last = end >= bytes.length;
            try {
                if (inflator) {
                    inflator.push(bytes.subarray(pos, end), last);
                    if (inflator.err) {
                        failed = true;
                        done(new Error('EPG gzip inflate failed: ' + (inflator.msg || inflator.err)));
                        return;
                    }
                } else {
                    parser.push(decoder.decode(bytes.subarray(pos, end), { stream: !last }));
                }
            } catch (e) {
                failed = true;
                done(e);
                return;
            }
            pos = end;
            if (onProgress) {
                onProgress(pos / bytes.length);
            }
            if (last) {
                var tail = decoder.decode();
                if (tail) {
                    parser.push(tail);
                }
                done(null, parser.finish());
            } else {
                yieldFn(step);
            }
        }
        step();
    }

    function download(url, onProgress, done) {
        var xhr = new root.XMLHttpRequest();
        var finished = false;
        var timer = setTimeout(function () {
            if (!finished) {
                finished = true;
                try {
                    xhr.abort();
                } catch (e) {}
                done(new Error('EPG download timed out after 90s'));
            }
        }, 90000);
        xhr.open('GET', url, true);
        xhr.responseType = 'arraybuffer';
        xhr.onprogress = function (ev) {
            if (onProgress && ev.lengthComputable && ev.total) {
                onProgress(ev.loaded / ev.total);
            }
        };
        xhr.onloadend = function () {
            if (finished) {
                return;
            }
            finished = true;
            clearTimeout(timer);
            if (xhr.status >= 200 && xhr.status < 300 && xhr.response) {
                done(null, xhr.response);
            } else if (xhr.status === 0) {
                done(new Error('EPG network error (server unreachable or blocked)'));
            } else {
                done(new Error('EPG HTTP ' + xhr.status));
            }
        };
        xhr.send();
    }

    // ---------------- IndexedDB cache ----------------

    function openDb(cb) {
        if (!root.indexedDB) {
            cb(null);
            return;
        }
        var req;
        try {
            req = root.indexedDB.open(DB_NAME, DB_VERSION);
        } catch (e) {
            cb(null);
            return;
        }
        req.onupgradeneeded = function () {
            var db = req.result;
            if (!db.objectStoreNames.contains(DB_STORE)) {
                db.createObjectStore(DB_STORE, { keyPath: 'url' });
            }
        };
        req.onsuccess = function () {
            cb(req.result);
        };
        req.onerror = function () {
            cb(null);
        };
    }

    function cacheGet(url, cb) {
        openDb(function (db) {
            if (!db) {
                cb(null);
                return;
            }
            try {
                var r = db.transaction(DB_STORE, 'readonly').objectStore(DB_STORE).get(url);
                r.onsuccess = function () {
                    cb(r.result || null);
                    db.close();
                };
                r.onerror = function () {
                    cb(null);
                    db.close();
                };
            } catch (e) {
                cb(null);
            }
        });
    }

    function cachePut(record, cb) {
        openDb(function (db) {
            if (!db) {
                if (cb) {
                    cb(false);
                }
                return;
            }
            try {
                var tx = db.transaction(DB_STORE, 'readwrite');
                var store = tx.objectStore(DB_STORE);
                store.clear(); // keep only one guide on the TV to save space
                store.put(record);
                tx.oncomplete = function () {
                    db.close();
                    if (cb) {
                        cb(true);
                    }
                };
                tx.onerror = function () {
                    db.close();
                    if (cb) {
                        cb(false);
                    }
                };
            } catch (e) {
                if (cb) {
                    cb(false);
                }
            }
        });
    }

    /**
     * Full pipeline: cache check -> download -> inflate/parse -> cache store.
     * req: { url, wantedIds, wantedNames, pastHours, futureHours, maxDesc, maxAgeMs, force }
     * hooks: { progress(phase, fraction), result(record, fromCache, isFinal), error(message), yieldFn }
     */
    function run(req, hooks) {
        var nowSec = Math.floor(Date.now() / 1000);
        var yieldFn = hooks.yieldFn || function (fn) {
            fn();
        };

        function fetchFresh(hadCache) {
            hooks.progress('download', 0);
            download(req.url, function (f) {
                hooks.progress('download', f);
            }, function (err, buffer) {
                if (err) {
                    hooks.error(err.message + (hadCache ? ' (showing cached guide)' : ''));
                    return;
                }
                var parser = new EpgStreamParser({
                    windowStart: nowSec - (req.pastHours || 4) * 3600,
                    windowEnd: nowSec + (req.futureHours || 36) * 3600,
                    maxDesc: req.maxDesc || 600,
                    wantedIds: req.wantedIds,
                    wantedNames: req.wantedNames
                });
                hooks.progress('process', 0);
                processBuffer(buffer, parser, function (f) {
                    hooks.progress('process', f);
                }, yieldFn, function (perr, result) {
                    buffer = null;
                    if (perr) {
                        hooks.error(perr.message);
                        return;
                    }
                    var record = {
                        url: req.url,
                        fetchedAt: Date.now(),
                        progs: result.progs,
                        strs: result.strs,
                        names: result.names,
                        channelCount: result.channelCount,
                        total: result.total,
                        kept: result.kept,
                        minStart: result.minStart,
                        maxStop: result.maxStop
                    };
                    hooks.result(record, false, true);
                    cachePut(record);
                });
            });
        }

        if (req.force) {
            fetchFresh(false);
            return;
        }
        hooks.progress('cache', 0);
        cacheGet(req.url, function (cached) {
            var maxAge = req.maxAgeMs || 6 * 3600 * 1000;
            if (cached && cached.progs && cached.strs && cached.maxStop > nowSec) {
                var fresh = (Date.now() - cached.fetchedAt) < maxAge && cached.maxStop > nowSec + 8 * 3600;
                hooks.result(cached, true, fresh);
                if (!fresh) {
                    fetchFresh(true);
                }
                return;
            }
            fetchFresh(false);
        });
    }

    root.EPGCore = {
        P_START: P_START,
        P_STOP: P_STOP,
        P_TITLE: P_TITLE,
        P_DESC: P_DESC,
        P_CAT: P_CAT,
        parseXmltvTime: parseXmltvTime,
        normalizeName: normalizeName,
        EpgStreamParser: EpgStreamParser,
        processBuffer: processBuffer,
        run: run
    };
})(typeof self !== 'undefined' ? self : this);
