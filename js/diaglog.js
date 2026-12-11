(function (global) {
    'use strict';

    /**
     * Tiny persistent "flight recorder" for diagnosing problems that only happen in normal
     * (non-debug) launches. Keeps the last MAX entries in localStorage so they survive an app
     * restart and can be read later via the Remote Web Inspector: DiagLog.dump().
     * ES5 only.
     */
    var KEY = 'tizen_m3u_diaglog_v1';
    var MAX = 400;
    var entries = [];
    var saveTimer = null;
    var t0 = Date.now();

    try {
        entries = JSON.parse(global.localStorage.getItem(KEY) || '[]') || [];
    } catch (e) {
        entries = [];
    }

    function pad2(n) {
        return n < 10 ? '0' + n : String(n);
    }

    function stamp() {
        var d = new Date();
        return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) +
            '.' + String(1000 + d.getMilliseconds()).slice(1) + ' +' + ((Date.now() - t0) / 1000).toFixed(1) + 's';
    }

    function save() {
        saveTimer = null;
        try {
            global.localStorage.setItem(KEY, JSON.stringify(entries));
        } catch (e) {}
    }

    function add(msg) {
        entries.push(stamp() + (document.hidden ? ' [hidden] ' : ' ') + String(msg).slice(0, 300));
        if (entries.length > MAX) {
            entries.splice(0, entries.length - MAX);
        }
        if (!saveTimer) {
            saveTimer = setTimeout(save, 1500);
        }
    }

    global.DiagLog = {
        add: add,
        flush: save,
        dump: function () {
            return entries.join('\n');
        },
        clear: function () {
            entries = [];
            save();
        }
    };

    add('==== app start (hidden=' + document.hidden + ', visibility=' + document.visibilityState + ') ====');
    document.addEventListener('securitypolicyviolation', function (e) {
        add('[CSP] blocked ' + e.blockedURI + ' by ' + e.violatedDirective + ' (policy: ' + String(e.originalPolicy).slice(0, 120) + ')');
    });

    /** Start-up self test: does MediaSource open, and does Widevine EME answer, in this launch mode? */
    function selfTest(tag) {
        var t = Date.now();
        try {
            var MS = global.MediaSource || global.WebKitMediaSource;
            if (!MS) {
                add('[selftest ' + tag + '] no MediaSource');
                return;
            }
            var ms = new MS();
            var v = document.createElement('video');
            v.style.cssText = 'position:absolute;left:0;top:0;width:2px;height:2px;opacity:0.01;';
            document.body.appendChild(v);
            var done = false;
            ms.addEventListener('sourceopen', function () {
                done = true;
                add('[selftest ' + tag + '] MSE sourceopen in ' + (Date.now() - t) + 'ms');
                setTimeout(function () { v.removeAttribute('src'); v.load(); if (v.parentNode) { v.parentNode.removeChild(v); } }, 100);
            });
            v.src = global.URL.createObjectURL(ms);
            setTimeout(function () {
                if (!done) {
                    add('[selftest ' + tag + '] MSE NO sourceopen after 6s (ms.readyState=' + ms.readyState + ' v.networkState=' + v.networkState + ' err=' + (v.error ? v.error.code : '-') + ')');
                }
            }, 6000);
        } catch (e) {
            add('[selftest ' + tag + '] MSE exception ' + e);
        }
        try {
            var t2 = Date.now();
            navigator.requestMediaKeySystemAccess('com.widevine.alpha', [{
                initDataTypes: ['cenc'],
                videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.640028"' }],
                audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"' }]
            }]).then(function (acc) {
                add('[selftest ' + tag + '] EME widevine access in ' + (Date.now() - t2) + 'ms');
                return acc.createMediaKeys().then(function () {
                    add('[selftest ' + tag + '] EME createMediaKeys ok in ' + (Date.now() - t2) + 'ms');
                });
            }).catch(function (e) {
                add('[selftest ' + tag + '] EME failed: ' + (e && (e.name + ' ' + e.message)));
            });
        } catch (e2) {
            add('[selftest ' + tag + '] EME exception ' + e2);
        }
    }
    global.addEventListener('load', function () {
        add('ua=' + navigator.userAgent.slice(0, 140));
        try {
            var MS = global.MediaSource;
            add('[selftest] isTypeSupported avc=' + MS.isTypeSupported('video/mp4; codecs="avc1.640028"') +
                ' aac=' + MS.isTypeSupported('audio/mp4; codecs="mp4a.40.2"'));
        } catch (e) {}
        selfTest('load');
    });
})(window);
