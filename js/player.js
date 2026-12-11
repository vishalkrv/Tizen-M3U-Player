(function (global) {
    'use strict';

    /**
     * Unified playback engine for Samsung Tizen TV.
     *
     * Engines:
     *  - 'shaka'  : MPEG-DASH + Widevine (and any #KODIPROP DRM channel) via Shaka Player on the
     *               HTML5 <video> element using MSE/EME. Verified on this Tizen 4.0 TV: the web
     *               engine's EME supports com.widevine.alpha, while the AVPlay Widevine path fails
     *               with "Createhandle/getrights/drmwebset/parserurl error" before any license
     *               challenge. Shaka is lazy-loaded the first time a DRM channel is played.
     *  - 'avplay' : HLS / MPEG-TS / plain streams via webapis.avplay (hardware pipeline).
     *  - 'html'   : <video src> fallback when neither is available (desktop browser testing).
     *
     * ES5 only (Tizen 4.0 / Chromium 56).
     */
    var PREPARE_TIMEOUT_MS = 20000;
    // The first Widevine session on a TV also provisions the CDM (one-time, can take ~20s)
    // Covers the first-use Widevine provisioning plus several license retries
    var DRM_TIMEOUT_MS = 75000;
    var SHAKA_SRC = 'js/lib/shaka-player.dash.js';

    function log(msg) {
        if (global.DiagLog) {
            global.DiagLog.add('[player] ' + msg);
        }
    }

    var shakaState = 'idle'; // idle | loading | ready | failed
    var shakaWaiters = [];

    function loadShaka(cb) {
        if (shakaState === 'ready') {
            cb(true);
            return;
        }
        if (shakaState === 'failed') {
            cb(false);
            return;
        }
        shakaWaiters.push(cb);
        if (shakaState === 'loading') {
            return;
        }
        shakaState = 'loading';
        var s = document.createElement('script');
        s.type = 'text/javascript';
        s.src = SHAKA_SRC;
        s.onload = function () {
            var ok = false;
            try {
                global.shaka.polyfill.installAll();
                ok = global.shaka.Player.isBrowserSupported();
            } catch (e) {
                ok = false;
            }
            shakaState = ok ? 'ready' : 'failed';
            log('shaka loaded ok=' + ok);
            flush(ok);
        };
        s.onerror = function () {
            log('shaka script failed to load');
            shakaState = 'failed';
            flush(false);
        };
        document.head.appendChild(s);

        function flush(ok) {
            var w = shakaWaiters;
            shakaWaiters = [];
            for (var i = 0; i < w.length; i++) {
                w[i](ok);
            }
        }
    }

    var SHAKA_CATEGORY = {
        1: 'Network',
        2: 'Text',
        3: 'Media',
        4: 'Manifest',
        5: 'Streaming',
        6: 'DRM',
        7: 'Player',
        8: 'Cast',
        9: 'Storage',
        10: 'Ads'
    };

    function describeShakaError(err) {
        if (!err) {
            return 'Unknown playback error';
        }
        var code = err.code;
        var cat = SHAKA_CATEGORY[err.category] || 'Player';
        var data = err.data || [];
        var detail = '';
        switch (code) {
        case 1001:
            detail = 'server returned HTTP ' + data[1] + ' for ' + shortUrl(data[0]);
            break;
        case 1002:
            detail = 'network request failed for ' + shortUrl(data[0]);
            break;
        case 1003:
            detail = 'request timed out: ' + shortUrl(data[0]);
            break;
        case 6001:
            detail = 'Widevine is not available on this TV';
            break;
        case 6007:
            var inner = data[0] || {};
            if (inner.code === 1003) {
                detail = 'license server did not respond in time';
            } else if (inner.code === 1001 && inner.data) {
                detail = 'license server returned HTTP ' + inner.data[1];
            } else {
                detail = 'license request failed' + (inner.code ? ' (' + inner.code + ')' : '');
            }
            break;
        case 6008:
            detail = 'license server not configured';
            break;
        case 6012:
            detail = 'no license server for this channel';
            break;
        case 3016:
            detail = 'video decoder error';
            break;
        case 4000:
        case 4001:
            detail = 'could not parse the DASH manifest';
            break;
        default:
            detail = 'code ' + code;
        }
        return cat + ' error ' + code + ': ' + detail;
    }

    function shortUrl(u) {
        u = String(u || '');
        var q = u.indexOf('?');
        if (q > 0) {
            u = u.slice(0, q);
        }
        return u.length > 70 ? u.slice(0, 67) + '...' : u;
    }

    function isDrmChannel(ch) {
        return !!(ch && ch.drm && (ch.drm.licenseUrl || ch.drm.manifestType === 'mpd'));
    }

    function isDashUrl(url) {
        return /\.mpd(\?|$)/i.test(url) || /\/mpd\//i.test(url) || /render\.mpd/i.test(url);
    }

    function TVPlayer(options) {
        this.avObj = null; // created on demand (see _ensureAvObject)
        this.video = document.getElementById('html-player');
        this.onStatus = (options && options.onStatus) || function () {};
        this.onError = (options && options.onError) || function () {};
        this.onStreamInfo = (options && options.onStreamInfo) || function () {};

        this.hasAvPlay = !!(global.webapis && global.webapis.avplay);
        this.hasEme = !!(global.navigator && global.navigator.requestMediaKeySystemAccess && global.MediaSource);
        this.engine = null;
        this.currentChannel = null;
        this.isFullscreen = false;
        this.isPaused = false;
        this.playToken = 0;
        this.watchdogTimer = null;
        this.currentRect = { x: 1160, y: 88, w: 760, h: 428 };
        this.shakaPlayer = null;

        if (this.video) {
            this._bindVideoEvents();
        }
    }

    TVPlayer.prototype._clearWatchdog = function () {
        if (this.watchdogTimer) {
            clearTimeout(this.watchdogTimer);
            this.watchdogTimer = null;
        }
    };

    TVPlayer.prototype._startWatchdog = function (token, ms) {
        var self = this;
        var timeout = ms || PREPARE_TIMEOUT_MS;
        this._clearWatchdog();
        this.watchdogTimer = setTimeout(function () {
            if (token !== self.playToken) {
                return;
            }
            var v = self.video;
            log('watchdog fired engine=' + self.engine + (v ? ' video rs=' + v.readyState + ' net=' + v.networkState + ' paused=' + v.paused + ' t=' + (v.currentTime || 0).toFixed(1) : ''));
            self.stop();
            self.onError('Stream did not start within ' + Math.round(timeout / 1000) + 's (server slow or channel offline)');
        }, timeout);
    };

    TVPlayer.prototype._bindVideoEvents = function (v) {
        var self = this;
        v = v || this.video;
        var evs = ['loadedmetadata', 'canplay', 'playing', 'stalled', 'error', 'emptied', 'suspend', 'abort'];
        for (var i = 0; i < evs.length; i++) {
            (function (n) {
                v.addEventListener(n, function () {
                    log('video.' + n + ' rs=' + v.readyState + ' ' + v.videoWidth + 'x' + v.videoHeight +
                        (v.error ? ' mediaError=' + v.error.code + ' ' + (v.error.message || '') : ''));
                });
            })(evs[i]);
        }
        v.addEventListener('playing', function () {
            if (v !== self.video || (self.engine !== 'shaka' && self.engine !== 'html')) {
                return;
            }
            self._markPlaying('playing event');
        });
        v.addEventListener('waiting', function () {
            if (v === self.video && !self.watchdogTimer && (self.engine === 'shaka' || self.engine === 'html')) {
                self.onStatus('BUFFERING', 'Buffering...');
            }
        });
        v.addEventListener('error', function () {
            if (v !== self.video || self.engine !== 'html') {
                return; // Shaka reports its own errors
            }
            self._clearWatchdog();
            self.onError('This stream format is not supported by the browser video element');
        });
    };

    /** Called once a start is confirmed (event or real progress of currentTime). */
    TVPlayer.prototype._markPlaying = function (why) {
        if (this.watchdogTimer) {
            log('playing confirmed (' + why + ')');
        }
        this._clearWatchdog();
        this.isPaused = false;
        this.onStatus('PLAYING', 'Playing');
        this._readStreamInfo();
    };

    /**
     * Tizen's web engine does not reliably fire 'playing' for EME/MSE video, so detect a
     * successful start by the playback position actually advancing.
     */
    TVPlayer.prototype._startProgressMonitor = function (token) {
        var self = this;
        this._stopProgressMonitor();
        var lastT = -1;
        this.progressTimer = setInterval(function () {
            if (token !== self.playToken) {
                self._stopProgressMonitor();
                return;
            }
            var v = self.video;
            var t = v ? (v.currentTime || 0) : 0;
            if (lastT >= 0 && t > lastT + 0.2 && v.readyState >= 2 && !v.paused) {
                if (self.watchdogTimer) {
                    self._markPlaying('position advancing');
                }
            }
            // Start-up stall seen on Tizen 4.0: segments + license are in, but the playhead sits
            // outside (or at the very end of) the buffered range, so nothing ever plays.
            // Nudge it back inside the buffer.
            if (self.watchdogTimer && self._licenseAt && Date.now() - self._licenseAt > 2500 &&
                    v && v.readyState < 3 && v.buffered && v.buffered.length &&
                    (!self._lastNudge || Date.now() - self._lastNudge > 3000)) {
                var bs = v.buffered.start(v.buffered.length - 1);
                var be = v.buffered.end(v.buffered.length - 1);
                var inside = t >= bs && t <= be - 0.5;
                if (inside && !v.paused && t <= lastT + 0.05 && be - t > 2.5) {
                    // Frozen inside the buffer (frames that arrived before the key are dropped by
                    // the Tizen decoder): jump to video that was appended after the license.
                    self._lastNudge = Date.now();
                    var jump = be - 1.5;
                    log('jump past undecodable start: t=' + t.toFixed(1) + ' -> ' + jump.toFixed(1) + ' (buffered ' + bs.toFixed(1) + '-' + be.toFixed(1) + ')');
                    try {
                        v.currentTime = jump;
                    } catch (jumpErr) {}
                } else if (inside && (v.paused || t === lastT)) {
                    // Data is buffered under the playhead but nothing moves: a play() that got
                    // interrupted during load leaves the element paused. Kick it.
                    self._lastNudge = Date.now();
                    log('kick: paused=' + v.paused + ' t=' + t.toFixed(1) + ' buffered ' + bs.toFixed(1) + '-' + be.toFixed(1));
                    try {
                        if (!v.paused) {
                            v.currentTime = t + 0.1;
                        }
                        var kp = v.play();
                        if (kp && typeof kp.catch === 'function') {
                            kp.catch(function () {});
                        }
                    } catch (kickErr) {}
                } else if (be - bs > 1 && (t < bs || t > be - 0.5)) {
                    var target = Math.max(bs + 0.1, be - 3);
                    self._lastNudge = Date.now();
                    log('nudge playhead ' + t.toFixed(1) + ' -> ' + target.toFixed(1) + ' (buffered ' + bs.toFixed(1) + '-' + be.toFixed(1) + ')');
                    try {
                        v.currentTime = target;
                        var pp = v.play();
                        if (pp && typeof pp.catch === 'function') {
                            pp.catch(function () {});
                        }
                    } catch (nudgeErr) {}
                }
            }
            lastT = t;
        }, 1000);
    };

    TVPlayer.prototype._stopProgressMonitor = function () {
        if (this.progressTimer) {
            clearInterval(this.progressTimer);
            this.progressTimer = null;
        }
    };

    /**
     * Replace <video id="html-player"> with a brand-new visible element. A media element whose
     * MediaSource got wedged (e.g. re-initialised while display:none on Tizen) never recovers,
     * so every Shaka start gets a fresh one.
     */
    TVPlayer.prototype._freshVideoElement = function () {
        var old = this.video;
        var v = document.createElement('video');
        v.id = 'html-player';
        v.setAttribute('playsinline', '');
        v.style.display = 'block';
        if (old && old.parentNode) {
            old.id = 'html-player-old';
            old.style.display = 'none';
        }
        document.body.insertBefore(v, document.body.firstChild);
        this.video = v;
        this._bindVideoEvents(v);
        this._applyVideoRect();
        if (old) {
            // Safety net: drop the previous element once its player has had time to shut down
            setTimeout(function () {
                if (old.parentNode && old.id !== 'html-player') {
                    try {
                        old.removeAttribute('src');
                        old.load();
                    } catch (e) {}
                    old.parentNode.removeChild(old);
                }
            }, 5000);
        }
        return old;
    };

    /**
     * Tear down the current Shaka player AND its <video> element, releasing the DRM session and
     * Tizen's single secure video decoder. this._releasePromise resolves when that is finished
     * (or after 3s at most); the next channel must wait for it, otherwise the new element gets
     * no decoder and sits at readyState 1 forever with video already buffered.
     */
    TVPlayer.prototype._disposeShaka = function () {
        var sp = this.shakaPlayer;
        var oldVideo = this.video;
        this.shakaPlayer = null;
        if (!sp) {
            return;
        }
        var t0 = Date.now();
        var prev = this._releasePromise;
        this._releasePromise = new Promise(function (resolve) {
            var finished = false;
            function finish(how) {
                if (finished) {
                    return;
                }
                finished = true;
                try {
                    oldVideo.pause();
                } catch (e0) {}
                var afterKeys = function () {
                    try {
                        oldVideo.removeAttribute('src');
                        oldVideo.load();
                    } catch (e1) {}
                    if (oldVideo.parentNode) {
                        oldVideo.parentNode.removeChild(oldVideo);
                    }
                    log('previous player released (' + how + ') in ' + (Date.now() - t0) + 'ms');
                    resolve();
                };
                try {
                    if (oldVideo.mediaKeys && oldVideo.setMediaKeys) {
                        oldVideo.setMediaKeys(null).then(afterKeys, afterKeys);
                        return;
                    }
                } catch (e2) {}
                afterKeys();
            }
            var go = function () {
                try {
                    sp.destroy().then(function () { finish('destroy'); }, function () { finish('destroy-err'); });
                } catch (e) {
                    finish('destroy-throw');
                }
                setTimeout(function () { finish('timeout'); }, 3000);
            };
            if (prev) {
                prev.then(go, go);
            } else {
                go();
            }
        });
    };

    TVPlayer.prototype.updateRectFromElement = function (el) {
        if (!el) {
            return;
        }
        var rect = el.getBoundingClientRect();
        var scaleX = 1920 / (global.innerWidth || 1920);
        var scaleY = 1080 / (global.innerHeight || 1080);
        this.setDisplayRect(
            Math.round(rect.left * scaleX),
            Math.round(rect.top * scaleY),
            Math.round(rect.width * scaleX),
            Math.round(rect.height * scaleY)
        );
    };

    TVPlayer.prototype._applyVideoRect = function () {
        var r = this.currentRect;
        var s = this.video.style;
        s.left = r.x + 'px';
        s.top = r.y + 'px';
        s.width = r.w + 'px';
        s.height = r.h + 'px';
    };

    TVPlayer.prototype.setDisplayRect = function (x, y, w, h) {
        this.currentRect = { x: x, y: y, w: w, h: h };
        if (this.engine === 'avplay') {
            try {
                var state = global.webapis.avplay.getState();
                if (state && state !== 'NONE') {
                    global.webapis.avplay.setDisplayRect(x, y, w, h);
                }
            } catch (e) {}
        } else if (this.video) {
            this._applyVideoRect();
        }
    };

    function arrayBufferToBase64(buffer) {
        var binary = '';
        var bytes = new Uint8Array(buffer);
        for (var i = 0; i < bytes.byteLength; i++) {
            binary += String.fromCharCode(bytes[i]);
        }
        return global.btoa(binary);
    }

    function base64ToArrayBuffer(base64) {
        var binaryStr = global.atob(base64);
        var len = binaryStr.length;
        var bytes = new Uint8Array(len);
        for (var i = 0; i < len; i++) {
            bytes[i] = binaryStr.charCodeAt(i);
        }
        return bytes.buffer;
    }

    TVPlayer.prototype._stopAvPlay = function () {
        if (!this.hasAvPlay) {
            return;
        }
        try {
            if (this.drmActive) {
                try {
                    global.webapis.avplay.setDrm('WIDEVINE_CDM', 'Finalize', '');
                } catch (finErr) {}
                this.drmActive = false;
            }
            var state = global.webapis.avplay.getState();
            if (state === 'PLAYING' || state === 'PAUSED' || state === 'READY') {
                global.webapis.avplay.stop();
            }
            if (state && state !== 'NONE') {
                global.webapis.avplay.close();
            }
        } catch (e) {}
    };

    TVPlayer.prototype.stop = function () {
        this._clearWatchdog();
        this._stopProgressMonitor();
        this.playToken++;
        this.isPaused = false;
        var engine = this.engine;
        this.engine = null;

        if (engine === 'avplay') {
            this._stopAvPlay();
        }
        if (this.shakaPlayer) {
            // Do NOT unload() and reuse: unload re-creates the MediaSource on the (then hidden)
            // element, which on Tizen can wedge the next load before any network request.
            this._disposeShaka();
        }
        if (engine === 'html' && this.video) {
            try {
                this.video.pause();
                this.video.removeAttribute('src');
                this.video.load();
            } catch (e) {}
        }
        if (this.video) {
            this.video.style.display = 'none';
        }
    };

    TVPlayer.prototype.play = function (channel, isRetry) {
        if (!channel || !channel.url) {
            return;
        }
        if (!isRetry) {
            this._retries = 0;
        }
        this.stop();
        var token = this.playToken;
        this.currentChannel = channel;
        this.isPaused = false;

        this.onStatus('CONNECTING', 'Connecting to stream...');

        var self = this;
        var useShaka = this.hasEme && (isDrmChannel(channel) || isDashUrl(channel.url));
        log('play ' + channel.name + ' useShaka=' + useShaka + ' retry=' + !!isRetry + ' hidden=' + document.hidden);
        this._startWatchdog(token, useShaka ? DRM_TIMEOUT_MS : PREPARE_TIMEOUT_MS);
        if (useShaka && !isRetry) {
            // A start occasionally stalls even after the license arrives; a fresh attempt
            // normally plays within ~5s, so restart once instead of waiting out the watchdog.
            setTimeout(function () {
                if (token === self.playToken && self.watchdogTimer && (self._retries || 0) < 2) {
                    self._retries = (self._retries || 0) + 1;
                    self.onStatus('CONNECTING', 'Start is stuck — retrying channel...');
                    self.play(channel, true);
                }
            }, 25000);
        }
        if (useShaka) {
            this.onStatus('CONNECTING', 'Loading DASH/Widevine player...');
            loadShaka(function (ok) {
                if (token !== self.playToken) {
                    return;
                }
                if (ok) {
                    self._playShaka(channel, token);
                } else if (self.hasAvPlay) {
                    self._playAvPlay(channel, token);
                } else {
                    self._clearWatchdog();
                    self.onError('Could not load the DASH/Widevine player library');
                }
            });
            return;
        }
        if (this.hasAvPlay) {
            this._playAvPlay(channel, token);
        } else {
            this._playHtmlVideo(channel);
        }
    };

    // ---------------- Shaka (DASH + Widevine via EME) ----------------

    TVPlayer.prototype._createShakaPlayer = function () {
        var self = this;
        var sp = new global.shaka.Player();
        sp.addEventListener('error', function (ev) {
            var err = ev.detail;
            if (err) {
                log('shaka error ' + err.code + ' sev=' + err.severity + ' data=' +
                    JSON.stringify(err.data, function (k, val) {
                        return (val && val.byteLength !== undefined) ? '[bytes]' : val;
                    }).slice(0, 220));
            }
            if (!err || self.engine !== 'shaka' || sp !== self.shakaPlayer) {
                return;
            }
            if (err.severity === 2) { // CRITICAL
                self._handleShakaFatal(err);
            }
        });
        sp.addEventListener('buffering', function (ev) {
            if (self.engine !== 'shaka') {
                return;
            }
            if (sp !== self.shakaPlayer) {
                return;
            }
            if (ev.buffering) {
                if (!self.watchdogTimer) {
                    self.onStatus('BUFFERING', 'Buffering...');
                }
            } else if (!self.watchdogTimer && !self.video.paused) {
                self.onStatus('PLAYING', 'Playing');
            }
        });
        // Fired for every retried request (e.g. a license request the server left hanging)
        try {
            sp.getNetworkingEngine().addEventListener('retry', function (ev) {
                if (self.engine === 'shaka' && self.watchdogTimer && sp === self.shakaPlayer) {
                    var n = (ev && ev.retryCount) || '';
                    self.onStatus('BUFFERING', 'Server not responding — retrying' + (n ? ' (' + n + ')' : '') + '...');
                }
            });
        } catch (retryEvErr) {}
        sp.addEventListener('adaptation', function () {
            self._readStreamInfo();
        });
        sp.addEventListener('variantchanged', function () {
            self._readStreamInfo();
        });
        this.shakaPlayer = sp;
        return sp;
    };

    TVPlayer.prototype._playShaka = function (channel, token) {
        var self = this;
        this._stopAvPlay();
        this._removeAvObject();
        this._disposeShaka();
        var release = this._releasePromise;
        if (release && !this._releaseWaited) {
            this.onStatus('CONNECTING', 'Releasing previous channel...');
            var go = function () {
                setTimeout(function () {
                    if (token !== self.playToken) {
                        return;
                    }
                    if (self._releasePromise === release) {
                        self._releasePromise = null;
                    }
                    self._releaseWaited = true;
                    self._playShaka(channel, token);
                }, 300);
            };
            release.then(go, go);
            return;
        }
        this._releaseWaited = false;
        log('start shaka ' + String(channel.url).split('?')[0]);
        var sp;
        try {
            this._freshVideoElement();
            sp = this._createShakaPlayer();
            this.shakaPlayer = sp;
        } catch (e) {
            this._clearWatchdog();
            this.onError('Could not start DASH player: ' + (e.message || e));
            return;
        }
        this.engine = 'shaka';

        var drm = channel.drm || {};
        var servers = {};
        if (drm.licenseUrl) {
            var ks = drm.licenseType && drm.licenseType.indexOf('playready') !== -1
                ? 'com.microsoft.playready'
                : 'com.widevine.alpha';
            servers[ks] = drm.licenseUrl;
        }

        sp.configure({
            drm: {
                servers: servers,
                // Healthy license replies take ~0.4-1.2s, but behind some proxies/tunnels a POST can
                // hang forever while an immediate retry succeeds. So: abandon a silent request after
                // 5s and retry.
                retryParameters: {
                    maxAttempts: 8,
                    baseDelay: 200,
                    backoffFactor: 1.3,
                    fuzzFactor: 0.2,
                    timeout: 15000,
                    connectionTimeout: 5000,
                    stallTimeout: 5000
                }
            },
            manifest: {
                // One retry only: a failing manifest (e.g. HTTP 500 "not in plan") must not hold up
                // the next channel the user switches to.
                retryParameters: { maxAttempts: 2, baseDelay: 300, backoffFactor: 1.5, timeout: 12000, connectionTimeout: 6000, stallTimeout: 6000 }
            },
            streaming: {
                startAtSegmentBoundary: true,
                bufferingGoal: 16,
                rebufferingGoal: 2,
                bufferBehind: 8,
                retryParameters: { maxAttempts: 6, baseDelay: 500, backoffFactor: 2, timeout: 15000 }
            },
            abr: {
                enabled: true,
                // Start on a lighter rendition so the first segments arrive quickly over slower or
                // long-distance routes; ABR climbs to 1080p once it has measured the bandwidth.
                defaultBandwidthEstimate: 1500000,
                switchInterval: 4,
                restrictions: { maxHeight: 1080 }
            }
        });

        sp.getNetworkingEngine().clearAllRequestFilters();
        sp.getNetworkingEngine().clearAllResponseFilters();
        sp.getNetworkingEngine().registerResponseFilter(function (type, response) {
            var RT = global.shaka.net.NetworkingEngine.RequestType;
            if (type === RT.MANIFEST) {
                self._manifestSeen = true;
            }
            if (type === RT.LICENSE && token === self.playToken) {
                self._licenseAt = Date.now();
            }
            if (type === RT.LICENSE && token === self.playToken && self.watchdogTimer) {
                self.onStatus('BUFFERING', 'License OK — loading video...');
                // Once the license is in, a healthy start plays within a few seconds. If nothing
                // plays 12s later the pipeline is wedged: restart once with a fresh player.
                setTimeout(function () {
                    if (token === self.playToken && self.watchdogTimer && (self._retries || 0) < 2) {
                        var v = self.video;
                        log('no playback 12s after license (rs=' + (v ? v.readyState : '-') + ' segs=' + self._segCount + ') -> fresh retry');
                        self._retries = (self._retries || 0) + 1;
                        self.onStatus('CONNECTING', 'Start is stuck — retrying channel...');
                        self.play(channel, true);
                    }
                }, 12000);
            }
            if (type === RT.SEGMENT && token === self.playToken) {
                self._segCount = (self._segCount || 0) + 1;
                var ms = response.timeMs || 0;
                var kb = response.data ? Math.round(response.data.byteLength / 1024) : 0;
                // Log the start-up segments and any slow one later on
                if (self._segCount <= 8 || ms > 3000) {
                    var vv = self.video;
                    log('segment #' + self._segCount + ' ' + kb + 'KB in ' + ms + 'ms' +
                        ' rs=' + (vv ? vv.readyState : '-') +
                        ' buf=' + (vv && vv.buffered.length ? (vv.buffered.end(vv.buffered.length - 1) - vv.currentTime).toFixed(1) : '0'));
                }
            }
            if (type === RT.LICENSE || (type === RT.MANIFEST && self.watchdogTimer)) {
                log((type === RT.LICENSE ? 'license' : 'manifest') + ' response ' + (response.status || '') +
                    ' ' + (response.data ? response.data.byteLength : 0) + 'B in ' + (response.timeMs || '?') + 'ms');
            }
        });
        var licHeaders = drm.licenseHeaders || {};
        var streamHeaders = channel.headers || {};
        sp.getNetworkingEngine().registerRequestFilter(function (type, request) {
            var h;
            var isLicense = type === global.shaka.net.NetworkingEngine.RequestType.LICENSE;
            var src = isLicense ? licHeaders : streamHeaders;
            if (isLicense && token === self.playToken && self.watchdogTimer) {
                self.onStatus('BUFFERING', 'Getting Widevine license...');
            }
            if (isLicense || (type === global.shaka.net.NetworkingEngine.RequestType.MANIFEST && self.watchdogTimer)) {
                request.__t0 = Date.now();
                log((isLicense ? 'license' : 'manifest') + ' request ' + String(request.uris[0]).split('?')[0].replace(/^https?:\/\/[^/]+/, ''));
            }
            for (h in src) {
                // Browsers refuse to set these; skip them silently
                if (Object.prototype.hasOwnProperty.call(src, h) && !/^(user-agent|referer|origin|host)$/i.test(h)) {
                    request.headers[h] = src[h];
                }
            }
        });

        this.onStatus('CONNECTING', 'Loading DASH manifest...');
        this._manifestSeen = false;
        this._segCount = 0;
        this._licenseAt = 0;
        this._lastNudge = 0;
        this._startProgressMonitor(token);

        // Pass the MIME type: some servers' URLs (e.g. JioTV Go's /live/mpd/<id>) have no extension,
        // so Shaka would otherwise spend an extra HEAD round trip just to detect DASH.
        var mime = (isDrmChannel(channel) || isDashUrl(channel.url)) ? 'application/dash+xml' : undefined;
        var video = this.video;
        video.autoplay = true;
        var attachT0 = Date.now();
        sp.attach(video).then(function () {
            if (token !== self.playToken || sp !== self.shakaPlayer) {
                return null;
            }
            log('shaka attached in ' + (Date.now() - attachT0) + 'ms, loading manifest');
            return sp.load(channel.url, null, mime);
        }).then(function () {
            if (token !== self.playToken || sp !== self.shakaPlayer) {
                return;
            }
            log('shaka load complete');
            var p = video.play();
            if (p && typeof p.catch === 'function') {
                p.catch(function () {});
            }
            self._readStreamInfo();
        }, function (err) {
            if (token !== self.playToken) {
                return;
            }
            if (err && err.code === 7000) {
                return; // LOAD_INTERRUPTED by a newer channel switch
            }
            self._handleShakaFatal(err);
        });

        // If the pipeline wedges before even requesting the manifest, start over cleanly
        setTimeout(function () {
            if (token === self.playToken && self.watchdogTimer && !self._manifestSeen) {
                log('no manifest response after 10s -> fresh retry');
                if ((self._retries || 0) < 2) {
                    self._retries = (self._retries || 0) + 1;
                    self.onStatus('CONNECTING', 'Player stalled — restarting...');
                    self.play(channel, true);
                }
            }
        }, 10000);

        // Tell the user when the license server is being slow instead of looking frozen
        setTimeout(function () {
            if (token === self.playToken && self.watchdogTimer && self.engine === 'shaka') {
                self.onStatus('BUFFERING', 'Still connecting — server is slow...');
            }
        }, 9000);
    };

    /** True when the server says the channel is not part of the account's subscription. */
    function isNotEntitled(err) {
        if (!err || err.code !== 1001 || !err.data) {
            return false;
        }
        var body = String(err.data[2] || '');
        return /No eligible plans|"code":\s*3012|\\"code\\":3012/i.test(body) ||
            ((err.data[1] === 403 || err.data[1] === 500) && /not (entitled|subscribed)|subscription/i.test(body));
    }

    TVPlayer.prototype._handleShakaFatal = function (err) {
        var channel = this.currentChannel;
        var code = err && err.code;
        if (isNotEntitled(err)) {
            this._clearWatchdog();
            this.stop();
            this.onError((global.APP_CONFIG && global.APP_CONFIG.notEntitledLong) || 'Not included in your subscription', { notEntitled: true, channel: channel });
            return;
        }
        // Transient MSE/decoder errors (e.g. 3015 right after app start): retry the channel once
        var retryable = code === 3014 || code === 3015 || code === 3016 || code === 3017 ||
            (code === 6007 && err.data && err.data[0] && err.data[0].code === 1003);
        if (retryable && channel && (this._retries || 0) < 2) {
            this._retries = (this._retries || 0) + 1;
            this.onStatus('CONNECTING', 'Retrying after ' + (SHAKA_CATEGORY[err.category] || 'player') + ' error ' + code + '...');
            this.play(channel, true);
            return;
        }
        this._clearWatchdog();
        var msg = describeShakaError(err);
        this.stop();
        this.onError(msg);
    };

    // ---------------- AVPlay ----------------

    TVPlayer.prototype._playHtmlVideo = function (channel) {
        if (!this.video) {
            return;
        }
        this.engine = 'html';
        this.video.style.display = 'block';
        this._applyVideoRect();
        this.video.src = channel.url;
        var playPromise = this.video.play();
        if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch(function () {});
        }
    };

    TVPlayer.prototype._setupWidevineDrm = function (channel) {
        var avplay = global.webapis.avplay;
        var dataType = (channel.drm && channel.drm.manifestType === 'hls') ? 'HLS' : 'MPEG-DASH';
        var appSession = 'iptv_' + Date.now();
        this.drmActive = true;

        try {
            avplay.setDrm('WIDEVINE_CDM', 'Initialize', '');
            avplay.setDrm('WIDEVINE_CDM', 'widevine_app_session', appSession);
            avplay.setDrm('WIDEVINE_CDM', 'widevine_data_type', dataType);
        } catch (legacyErr) {
            avplay.setDrm('WIDEVINE_CDM', 'SetProperties', JSON.stringify({
                AppSession: appSession,
                DataType: dataType
            }));
        }
    };

    TVPlayer.prototype._requestWidevineLicense = function (channel, drmData, token) {
        var self = this;
        var avplay = global.webapis.avplay;
        var licenseUrl = channel.drm && channel.drm.licenseUrl;
        if (!licenseUrl) {
            self.onError('DRM challenge received but no Widevine license URL in M3U');
            return;
        }

        var xhr = new XMLHttpRequest();
        xhr.open('POST', licenseUrl, true);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.responseType = 'arraybuffer';
        xhr.onload = function () {
            if (token !== self.playToken) {
                return;
            }
            if (xhr.status >= 200 && xhr.status < 300 && xhr.response) {
                var licenseParam = (drmData.session_id || '') + 'PARAM_START_POSITION' +
                    arrayBufferToBase64(xhr.response) + 'PARAM_START_POSITION';
                try {
                    avplay.setDrm('WIDEVINE_CDM', 'widevine_license_data', licenseParam);
                } catch (tizen4Err) {
                    try {
                        avplay.setDrm('WIDEVINE_CDM', 'InstallLicense', licenseParam);
                    } catch (tizen5Err) {
                        self.onError('Widevine InstallLicense failed: ' + (tizen5Err.message || tizen5Err));
                    }
                }
            } else {
                self.onError('Widevine license server HTTP ' + xhr.status);
            }
        };
        xhr.onerror = function () {
            if (token === self.playToken) {
                self.onError('Network error requesting Widevine license');
            }
        };
        try {
            xhr.send(base64ToArrayBuffer(drmData.challenge));
        } catch (sendErr) {
            self.onError('Failed to send Widevine challenge: ' + (sendErr.message || sendErr));
        }
    };

    /** The AVPlay <object> must only exist while AVPlay is in use: it blocks MSE otherwise. */
    TVPlayer.prototype._ensureAvObject = function () {
        if (this.avObj && this.avObj.parentNode) {
            return;
        }
        var o = document.createElement('object');
        o.id = 'av-player';
        o.setAttribute('type', 'application/avplayer');
        document.body.insertBefore(o, document.body.firstChild);
        this.avObj = o;
        log('avplay object created');
    };

    TVPlayer.prototype._removeAvObject = function () {
        if (this.avObj && this.avObj.parentNode) {
            this.avObj.parentNode.removeChild(this.avObj);
            log('avplay object removed');
        }
        this.avObj = null;
    };

    TVPlayer.prototype._playAvPlay = function (channel, token) {
        var self = this;
        log('start avplay ' + String(channel.url).split('?')[0]);
        this._ensureAvObject();
        var avplay = global.webapis.avplay;
        var hasWidevine = !!(channel.drm && channel.drm.licenseUrl);
        var step = 'init';
        this.drmActive = false;
        this.engine = 'avplay';
        if (this.video) {
            this.video.style.display = 'none';
        }

        try {
            step = 'open';
            avplay.open(channel.url);

            if (channel.headers && channel.headers['User-Agent']) {
                try {
                    avplay.setStreamingProperty('USER_AGENT', channel.headers['User-Agent']);
                } catch (uaErr) {}
            }

            step = 'setListener';
            avplay.setListener({
                onbufferingstart: function () {
                    if (token === self.playToken) {
                        self.onStatus('BUFFERING', 'Buffering stream...');
                    }
                },
                onbufferingprogress: function (percent) {
                    if (token === self.playToken) {
                        self.onStatus('BUFFERING', 'Buffering ' + percent + '%');
                    }
                },
                onbufferingcomplete: function () {
                    if (token !== self.playToken) {
                        return;
                    }
                    self._clearWatchdog();
                    self.onStatus('PLAYING', 'Playing');
                    self._readStreamInfo();
                },
                oncurrentplaytime: function () {
                    if (token !== self.playToken) {
                        return;
                    }
                    if (self.watchdogTimer) {
                        self._clearWatchdog();
                        self.onStatus('PLAYING', 'Playing');
                    }
                },
                onevent: function (eventType, eventData) {
                    if (token === self.playToken && eventType === 'PLAYER_MSG_RESOLUTION_CHANGED' && eventData) {
                        self.onStreamInfo(eventData);
                    }
                },
                ondrmevent: function (drmType, drmData) {
                    if (token !== self.playToken) {
                        return;
                    }
                    if (drmType === 'WIDEVINE_CDM' && drmData && drmData.name === 'Challenge') {
                        self.onStatus('BUFFERING', 'Acquiring Widevine DRM license...');
                        self._requestWidevineLicense(channel, drmData, token);
                    } else if (drmData && drmData.name === 'DrmError') {
                        self._clearWatchdog();
                        self.stop();
                        self.onError('TV DRM module error: ' + (drmData.message || drmData.code));
                    }
                },
                onerror: function (eventType) {
                    if (token !== self.playToken) {
                        return;
                    }
                    self._clearWatchdog();
                    self.stop();
                    self.onError('AVPlay error: ' + eventType);
                },
                onstreamcompleted: function () {
                    if (token !== self.playToken) {
                        return;
                    }
                    self._clearWatchdog();
                    self.onStatus('ENDED', 'Stream ended');
                    self.stop();
                }
            });

            if (hasWidevine) {
                step = 'setDrm';
                this._setupWidevineDrm(channel);
            }

            step = 'setDisplayRect';
            avplay.setDisplayRect(this.currentRect.x, this.currentRect.y, this.currentRect.w, this.currentRect.h);
            try {
                avplay.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX');
            } catch (dmErr) {}

            step = 'prepareAsync';
            avplay.prepareAsync(
                function () {
                    if (token !== self.playToken) {
                        return;
                    }
                    self._clearWatchdog();
                    try {
                        avplay.setDisplayRect(self.currentRect.x, self.currentRect.y, self.currentRect.w, self.currentRect.h);
                        avplay.play();
                        self.onStatus('PLAYING', 'Playing');
                        self._readStreamInfo();
                    } catch (playErr) {
                        self.onError('AVPlay play() failed: ' + (playErr.message || playErr));
                    }
                },
                function (err) {
                    if (token !== self.playToken) {
                        return;
                    }
                    self._clearWatchdog();
                    var msg = (err && (err.message || err.name)) || String(err || 'Unknown error');
                    self.stop();
                    self.onError('Stream could not be opened: ' + msg);
                }
            );
        } catch (err) {
            this._clearWatchdog();
            this.onError('AVPlay [' + step + '] exception: ' + (err.message || err.name || err));
        }
    };

    TVPlayer.prototype._readStreamInfo = function () {
        if (this.engine === 'shaka' && this.shakaPlayer) {
            try {
                var tracks = this.shakaPlayer.getVariantTracks();
                for (var t = 0; t < tracks.length; t++) {
                    if (tracks[t].active) {
                        var tr = tracks[t];
                        this.onStreamInfo('DASH/Widevine ' + (tr.height ? tr.height + 'p' : '') +
                            (tr.bandwidth ? ' • ' + (tr.bandwidth / 1e6).toFixed(1) + ' Mbps' : '') +
                            (tr.videoCodec ? ' • ' + tr.videoCodec : ''));
                        return;
                    }
                }
            } catch (e) {}
            return;
        }
        if (this.engine !== 'avplay') {
            return;
        }
        try {
            var info = global.webapis.avplay.getCurrentStreamInfo();
            if (info && info.length) {
                var parts = [];
                for (var i = 0; i < info.length; i++) {
                    if (info[i].type === 'VIDEO' && info[i].extra_info) {
                        parts.push('Video: ' + info[i].extra_info);
                    } else if (info[i].type === 'AUDIO' && info[i].extra_info) {
                        parts.push('Audio: ' + info[i].extra_info);
                    }
                }
                if (parts.length > 0) {
                    this.onStreamInfo(parts.join(' | '));
                }
            }
        } catch (e) {}
    };

    TVPlayer.prototype.togglePause = function () {
        if (!this.currentChannel) {
            return;
        }
        if (this.watchdogTimer) {
            log('OK/pause ignored: channel is still starting');
            return; // pausing a start that has not begun just leaves it looking stuck
        }
        if (this.engine === 'avplay') {
            try {
                var state = global.webapis.avplay.getState();
                if (state === 'PLAYING') {
                    global.webapis.avplay.pause();
                    this.isPaused = true;
                    this.onStatus('PAUSED', 'Paused');
                } else if (state === 'PAUSED') {
                    global.webapis.avplay.play();
                    this.isPaused = false;
                    this.onStatus('PLAYING', 'Playing');
                }
            } catch (e) {}
        } else if (this.engine && this.video) {
            if (this.video.paused) {
                this.video.play();
                this.isPaused = false;
                this.onStatus('PLAYING', 'Playing');
            } else {
                this.video.pause();
                this.isPaused = true;
                this.onStatus('PAUSED', 'Paused');
            }
        }
    };

    global.TVPlayer = TVPlayer;
})(window);
