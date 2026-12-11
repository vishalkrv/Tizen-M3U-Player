(function (global) {
    'use strict';

    /**
     * Parses Extended M3U (#EXTM3U / #EXTINF) playlists into structured channel and group lists.
     * Written in ES5-compatible JS for Samsung Tizen 4.0 Chromium compatibility.
     */
    var DEMO_PLAYLIST = [
        '#EXTM3U',
        '#EXTINF:-1 tvg-id="bipbop" tvg-name="Apple BipBop (HTTP HLS)" group-title="Public Test Streams",Apple BipBop (HTTP HLS)',
        'http://devimages.apple.com/iphone/samples/bipbop/bipbopall.m3u8',
        '#EXTINF:-1 tvg-id="vodobox" tvg-name="Skate Phantom 4K (HTTP HLS)" group-title="Public Test Streams",Skate Phantom 4K (HTTP HLS)',
        'http://sample.vodobox.net/skate_phantom_flex_4k/skate_phantom_flex_4k.m3u8',
        '#EXTINF:-1 tvg-id="bipbop16x9" tvg-name="Apple BipBop 16:9 (HTTPS HLS)" group-title="Public Test Streams",Apple BipBop 16:9 (HTTPS HLS)',
        'https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_16x9/bipbop_16x9_variant.m3u8',
        '#EXTINF:-1 tvg-id="akamai-live" tvg-name="Akamai Live Loop (HTTPS HLS)" group-title="Public Test Streams",Akamai Live Loop (HTTPS HLS)',
        'https://moctobpltc-i.akamaihd.net/hls/live/571329/eight/playlist.m3u8'
    ].join('\n');

    function stripBom(str) {
        if (!str) {
            return '';
        }
        return str.charCodeAt(0) === 0xFEFF ? str.slice(1) : str;
    }

    function parseAttributes(attrString) {
        var attrs = {};
        if (!attrString) {
            return attrs;
        }
        // Matches key="value", key='value', or key=value
        var regex = /([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,]+))/g;
        var match;
        while ((match = regex.exec(attrString)) !== null) {
            var key = match[1].toLowerCase();
            var val = match[2] !== undefined ? match[2] : (match[3] !== undefined ? match[3] : match[4]);
            attrs[key] = (val || '').trim();
        }
        return attrs;
    }

    /**
     * Find the comma that separates #EXTINF attributes from the channel display title.
     * Commas inside quoted attribute values are ignored.
     */
    function splitExtInf(rawLine) {
        var body = rawLine.slice(8).trim(); // strip '#EXTINF:'
        var inSingle = false;
        var inDouble = false;
        var splitIdx = -1;

        for (var i = 0; i < body.length; i++) {
            var ch = body.charAt(i);
            if (ch === '"' && !inSingle) {
                inDouble = !inDouble;
            } else if (ch === "'" && !inDouble) {
                inSingle = !inSingle;
            } else if (ch === ',' && !inSingle && !inDouble) {
                splitIdx = i;
                break;
            }
        }

        var metaPart = splitIdx >= 0 ? body.slice(0, splitIdx).trim() : body;
        var titlePart = splitIdx >= 0 ? body.slice(splitIdx + 1).trim() : '';

        var firstSpace = metaPart.search(/\s/);
        var durationStr = firstSpace >= 0 ? metaPart.slice(0, firstSpace) : metaPart;
        var attrStr = firstSpace >= 0 ? metaPart.slice(firstSpace + 1).trim() : '';

        return {
            duration: parseFloat(durationStr) || -1,
            attrs: parseAttributes(attrStr),
            title: titlePart
        };
    }

    function parseStreamUrl(rawUrlLine, pendingOpts) {
        var line = rawUrlLine.trim();
        var pipeIdx = line.indexOf('|');
        var url = line;
        var headers = {};
        var k;

        if (pendingOpts) {
            for (k in pendingOpts) {
                if (Object.prototype.hasOwnProperty.call(pendingOpts, k)) {
                    headers[k] = pendingOpts[k];
                }
            }
        }

        if (pipeIdx > 0) {
            url = line.slice(0, pipeIdx).trim();
            var paramStr = line.slice(pipeIdx + 1);
            var pairs = paramStr.split('&');
            for (var i = 0; i < pairs.length; i++) {
                var eqIdx = pairs[i].indexOf('=');
                if (eqIdx > 0) {
                    var hKey = decodeURIComponent(pairs[i].slice(0, eqIdx).trim());
                    var hVal = decodeURIComponent(pairs[i].slice(eqIdx + 1).trim());
                    headers[hKey] = hVal;
                }
            }
        }

        return {
            url: url,
            headers: headers
        };
    }

    function parse(text) {
        var cleanText = stripBom(text || '');
        var lines = cleanText.split(/\r?\n/);
        var header = { attrs: {} };
        var channels = [];
        var groupCounts = {};
        var pendingExtInf = null;
        var pendingGroup = '';
        var pendingOpts = {};
        var pendingDrm = null;

        for (var i = 0; i < lines.length; i++) {
            var line = lines[i].trim();
            if (!line) {
                continue;
            }

            if (line.indexOf('#EXTM3U') === 0) {
                header.attrs = parseAttributes(line.slice(7).trim());
                continue;
            }

            if (line.indexOf('#EXTINF:') === 0) {
                pendingExtInf = splitExtInf(line);
                continue;
            }

            if (line.indexOf('#EXTGRP:') === 0) {
                pendingGroup = line.slice(8).trim();
                continue;
            }

            if (line.indexOf('#EXTVLCOPT:') === 0) {
                var opt = line.slice(11).trim();
                if (opt.indexOf('http-user-agent=') === 0) {
                    pendingOpts['User-Agent'] = opt.slice(16).trim();
                } else if (opt.indexOf('http-referrer=') === 0) {
                    pendingOpts['Referer'] = opt.slice(14).trim();
                }
                continue;
            }

            if (line.indexOf('#KODIPROP:') === 0) {
                var kodiProp = line.slice(10).trim();
                var eqPos = kodiProp.indexOf('=');
                if (eqPos > 0) {
                    var kKey = kodiProp.slice(0, eqPos).trim().toLowerCase();
                    var kVal = kodiProp.slice(eqPos + 1).trim();
                    if (!pendingDrm) {
                        pendingDrm = {};
                    }
                    if (kKey === 'inputstream.adaptive.manifest_type') {
                        pendingDrm.manifestType = kVal.toLowerCase();
                    } else if (kKey === 'inputstream.adaptive.license_type') {
                        pendingDrm.licenseType = kVal.toLowerCase();
                    } else if (kKey === 'inputstream.adaptive.license_key') {
                        var parsedLic = parseStreamUrl(kVal, null);
                        pendingDrm.licenseUrl = parsedLic.url;
                        pendingDrm.licenseHeaders = parsedLic.headers;
                    }
                }
                continue;
            }

            if (line.charAt(0) === '#') {
                continue;
            }

            // Stream URL line
            if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(line)) {
                var parsedUrl = parseStreamUrl(line, pendingOpts);
                var attrs = pendingExtInf ? pendingExtInf.attrs : {};
                var group = (attrs['group-title'] || pendingGroup || 'Uncategorized').trim();
                if (!group) {
                    group = 'Uncategorized';
                }
                var name = (pendingExtInf && pendingExtInf.title) || attrs['tvg-name'] || attrs['tvg-id'] || ('Channel ' + (channels.length + 1));
                var channel = {
                    index: channels.length + 1,
                    id: (attrs['tvg-id'] || '') + '::' + parsedUrl.url,
                    tvgId: attrs['tvg-id'] || '',
                    tvgName: attrs['tvg-name'] || '',
                    name: name,
                    logo: attrs['tvg-logo'] || '',
                    group: group,
                    url: parsedUrl.url,
                    headers: parsedUrl.headers,
                    drm: pendingDrm,
                    duration: pendingExtInf ? pendingExtInf.duration : -1
                };
                channels.push(channel);
                groupCounts[group] = (groupCounts[group] || 0) + 1;
            }

            pendingExtInf = null;
            pendingGroup = '';
            pendingOpts = {};
            pendingDrm = null;
        }

        var groups = [];
        for (var gName in groupCounts) {
            if (Object.prototype.hasOwnProperty.call(groupCounts, gName)) {
                groups.push({ name: gName, count: groupCounts[gName] });
            }
        }
        groups.sort(function (a, b) {
            return a.name.localeCompare(b.name);
        });

        var epgUrl = header.attrs['x-tvg-url'] || header.attrs['url-tvg'] || header.attrs['tvg-url'] || '';
        if (epgUrl.indexOf(',') > 0) {
            epgUrl = epgUrl.split(',')[0].trim();
        }

        return {
            header: header,
            epgUrl: epgUrl,
            channels: channels,
            groups: groups
        };
    }

    global.M3UParser = {
        parse: parse,
        DEMO_PLAYLIST: DEMO_PLAYLIST
    };
})(window);
