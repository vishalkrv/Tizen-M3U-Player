/* Background EPG loader: keeps download, gzip inflate and XML parsing off the UI thread. ES5. */
/* global importScripts, EPGCore */
importScripts('lib/pako_inflate.es5.min.js', 'epg-core.js');

var lastProgressAt = 0;

self.onmessage = function (e) {
    var msg = e.data || {};
    if (msg.cmd !== 'load') {
        return;
    }
    var reqId = msg.reqId;
    EPGCore.run(msg.req, {
        progress: function (phase, fraction) {
            var now = Date.now();
            if (fraction > 0 && fraction < 1 && now - lastProgressAt < 400) {
                return; // throttle messages to the UI thread
            }
            lastProgressAt = now;
            self.postMessage({ type: 'progress', reqId: reqId, phase: phase, fraction: fraction });
        },
        result: function (record, fromCache, isFinal) {
            self.postMessage({ type: 'result', reqId: reqId, record: record, fromCache: fromCache, isFinal: isFinal });
        },
        error: function (message) {
            self.postMessage({ type: 'error', reqId: reqId, message: message });
        }
    });
};
