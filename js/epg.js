(function (global) {
    'use strict';

    /**
     * EPG manager for the UI thread.
     *  - Loads/refreshes the XMLTV guide through a Web Worker (falls back to sliced main-thread parsing).
     *  - Maps playlist channels to guide channels (tvg-id first, then normalized display name).
     *  - O(log n) now/next lookups and time formatting in the TV's local time zone
     *    with an optional user adjustment for feeds whose times are mislabeled.
     * ES5 only.
     */
    var IST_OFFSET_MIN = 330; // India Standard Time, UTC+05:30
    var DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    var MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    var record = null; // { progs, strs, names, fetchedAt, ... }
    var nameIndex = null; // normalized display-name -> guide channel id
    var shiftSec = 0;
    var worker = null;
    var workerBroken = false;
    var reqCounter = 0;
    var activeReqId = 0;
    var loading = false;
    var listeners = { progress: [], ready: [], error: [] };

    function emit(type, a, b) {
        var list = listeners[type];
        for (var i = 0; i < list.length; i++) {
            try {
                list[i](a, b);
            } catch (e) {}
        }
    }

    function on(type, fn) {
        if (listeners[type]) {
            listeners[type].push(fn);
        }
    }

    function nowSec() {
        return Math.floor(Date.now() / 1000);
    }

    function setShiftMinutes(min) {
        shiftSec = (parseInt(min, 10) || 0) * 60;
    }

    function getShiftMinutes() {
        return Math.round(shiftSec / 60);
    }

    function buildNameIndex() {
        nameIndex = {};
        if (!record || !record.names) {
            return;
        }
        for (var id in record.names) {
            if (Object.prototype.hasOwnProperty.call(record.names, id)) {
                var key = global.EPGCore.normalizeName(record.names[id]);
                if (key && nameIndex[key] === undefined) {
                    nameIndex[key] = id;
                }
            }
        }
    }

    function acceptRecord(rec, fromCache, isFinal) {
        record = rec;
        buildNameIndex();
        emit('ready', { fromCache: fromCache, isFinal: isFinal });
    }

    function getWorker() {
        if (worker || workerBroken) {
            return worker;
        }
        try {
            worker = new global.Worker('js/epg-worker.js');
            worker.onmessage = function (e) {
                var m = e.data || {};
                if (m.reqId !== activeReqId) {
                    return; // stale request
                }
                if (m.type === 'progress') {
                    emit('progress', m.phase, m.fraction);
                } else if (m.type === 'result') {
                    if (m.isFinal) {
                        loading = false;
                    }
                    acceptRecord(m.record, m.fromCache, m.isFinal);
                } else if (m.type === 'error') {
                    loading = false;
                    emit('error', m.message);
                }
            };
            worker.onerror = function (err) {
                // Worker could not start (or crashed): fall back to the main thread next time
                workerBroken = true;
                try {
                    worker.terminate();
                } catch (e) {}
                worker = null;
                if (loading && lastReq) {
                    runOnMainThread(lastReq);
                } else {
                    emit('error', 'EPG worker failed: ' + ((err && err.message) || 'unknown'));
                }
            };
        } catch (e) {
            workerBroken = true;
            worker = null;
        }
        return worker;
    }

    var lastReq = null;

    function runOnMainThread(req) {
        var myId = activeReqId;
        global.EPGCore.run(req, {
            yieldFn: function (fn) {
                setTimeout(fn, 0); // keep the remote control responsive between slices
            },
            progress: function (phase, f) {
                if (myId === activeReqId) {
                    emit('progress', phase, f);
                }
            },
            result: function (rec, fromCache, isFinal) {
                if (myId !== activeReqId) {
                    return;
                }
                if (isFinal) {
                    loading = false;
                }
                acceptRecord(rec, fromCache, isFinal);
            },
            error: function (msg) {
                if (myId === activeReqId) {
                    loading = false;
                    emit('error', msg);
                }
            }
        });
    }

    /**
     * Load the guide for a playlist.
     * channels: playlist channel objects (used to keep only wanted guide channels).
     */
    function load(url, channels, force) {
        if (!url) {
            return;
        }
        var wantedIds = {};
        var wantedNames = {};
        var any = false;
        for (var i = 0; i < (channels || []).length; i++) {
            var ch = channels[i];
            if (ch.tvgId) {
                wantedIds[ch.tvgId] = 1;
                any = true;
            }
            var nn = global.EPGCore.normalizeName(ch.tvgName || ch.name);
            if (nn) {
                wantedNames[nn] = 1;
                any = true;
            }
        }
        var req = {
            url: url,
            wantedIds: any ? wantedIds : null,
            wantedNames: any ? wantedNames : null,
            pastHours: 3,
            futureHours: 30,
            maxDesc: 600,
            maxAgeMs: 6 * 3600 * 1000,
            force: !!force
        };
        lastReq = req;
        loading = true;
        activeReqId = ++reqCounter;
        if (record && record.url !== url) {
            record = null;
            nameIndex = null;
        }
        var w = getWorker();
        if (w) {
            w.postMessage({ cmd: 'load', reqId: activeReqId, req: req });
        } else {
            runOnMainThread(req);
        }
    }

    /** Resolve and memoize the guide channel id for a playlist channel. */
    function resolveChannelId(ch) {
        if (!record || !ch) {
            return null;
        }
        if (ch._epgRec === record) {
            return ch._epgId;
        }
        var id = null;
        if (ch.tvgId && record.progs[ch.tvgId]) {
            id = ch.tvgId;
        } else if (nameIndex) {
            var key = global.EPGCore.normalizeName(ch.tvgName || ch.name);
            if (key && nameIndex[key] !== undefined) {
                id = nameIndex[key];
            }
        }
        ch._epgRec = record;
        ch._epgId = id;
        return id;
    }

    function expand(p) {
        if (!p) {
            return null;
        }
        return {
            start: p[0] + shiftSec,
            stop: p[1] + shiftSec,
            title: record.strs[p[2]] || '',
            desc: record.strs[p[3]] || '',
            category: record.strs[p[4]] || ''
        };
    }

    /** Index of the programme on air at time t (or of the first upcoming one). */
    function findIndex(list, t) {
        var lo = 0;
        var hi = list.length - 1;
        var ans = -1;
        var raw = t - shiftSec;
        while (lo <= hi) {
            var mid = (lo + hi) >> 1;
            if (list[mid][0] <= raw) {
                ans = mid;
                lo = mid + 1;
            } else {
                hi = mid - 1;
            }
        }
        if (ans >= 0 && list[ans][1] > raw) {
            return ans;
        }
        return ans + 1 < list.length ? ans + 1 : -1;
    }

    /** { now, next } expanded programmes (now is null if nothing is on air). */
    function getNowNext(ch, t) {
        var id = resolveChannelId(ch);
        if (!id) {
            return null;
        }
        var list = record.progs[id];
        if (!list || !list.length) {
            return null;
        }
        t = t || nowSec();
        var idx = findIndex(list, t);
        if (idx < 0) {
            return { now: null, next: null };
        }
        var cur = expand(list[idx]);
        if (cur.start > t) {
            return { now: null, next: cur };
        }
        return { now: cur, next: expand(list[idx + 1]) };
    }

    /** Lightweight schedule accessor: { length, get(i), currentIndex } (no bulk expansion). */
    function getSchedule(ch) {
        var id = resolveChannelId(ch);
        if (!id) {
            return null;
        }
        var list = record.progs[id] || [];
        var t = nowSec();
        var first = 0;
        // Skip programmes that ended more than ~1h ago
        while (first < list.length && list[first][1] + shiftSec < t - 3600) {
            first++;
        }
        var cur = findIndex(list, t);
        return {
            length: list.length - first,
            currentIndex: cur >= first ? cur - first : 0,
            get: function (i) {
                return expand(list[first + i]);
            }
        };
    }

    // ---------------- formatting ----------------

    function pad2(n) {
        return n < 10 ? '0' + n : String(n);
    }

    function fmtTime(sec) {
        var d = new Date(sec * 1000);
        return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    }

    function fmtTimeIST(sec) {
        return fmtTimeAtOffset(sec, IST_OFFSET_MIN);
    }

    /** HH:MM at a fixed UTC offset (minutes), independent of the TV's time zone. */
    function fmtTimeAtOffset(sec, offsetMin) {
        var d = new Date((sec + (offsetMin || 0) * 60) * 1000);
        return pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
    }

    function dayKey(sec) {
        var d = new Date(sec * 1000);
        return d.getFullYear() * 10000 + d.getMonth() * 100 + d.getDate();
    }

    function fmtDay(sec) {
        var t = nowSec();
        var k = dayKey(sec);
        if (k === dayKey(t)) {
            return 'Today';
        }
        if (k === dayKey(t + 86400)) {
            return 'Tomorrow';
        }
        if (k === dayKey(t - 86400)) {
            return 'Yesterday';
        }
        var d = new Date(sec * 1000);
        return DAY_NAMES[d.getDay()] + ' ' + d.getDate() + ' ' + MONTH_NAMES[d.getMonth()];
    }

    function fmtDuration(sec) {
        var m = Math.round(sec / 60);
        if (m < 60) {
            return m + ' min';
        }
        return Math.floor(m / 60) + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '');
    }

    /** e.g. "UTC+08:00" for the TV's configured zone. */
    function localZoneLabel() {
        var off = -new Date().getTimezoneOffset();
        var sign = off >= 0 ? '+' : '-';
        off = Math.abs(off);
        return 'UTC' + sign + pad2(Math.floor(off / 60)) + ':' + pad2(off % 60);
    }

    function progress(p, t) {
        if (!p) {
            return 0;
        }
        t = t || nowSec();
        var span = p.stop - p.start;
        if (span <= 0) {
            return 0;
        }
        return Math.max(0, Math.min(1, (t - p.start) / span));
    }

    function getStats() {
        if (!record) {
            return null;
        }
        return {
            url: record.url,
            fetchedAt: record.fetchedAt,
            channelCount: record.channelCount,
            programmes: record.kept,
            total: record.total
        };
    }

    global.EPG = {
        on: on,
        load: load,
        isLoading: function () {
            return loading;
        },
        hasData: function () {
            return !!record;
        },
        getStats: getStats,
        getNowNext: getNowNext,
        getSchedule: getSchedule,
        resolveChannelId: resolveChannelId,
        setShiftMinutes: setShiftMinutes,
        getShiftMinutes: getShiftMinutes,
        nowSec: nowSec,
        progress: progress,
        fmtTime: fmtTime,
        fmtTimeIST: fmtTimeIST,
        fmtTimeAtOffset: fmtTimeAtOffset,
        fmtDay: fmtDay,
        dayKey: dayKey,
        fmtDuration: fmtDuration,
        localZoneLabel: localZoneLabel
    };
})(window);
