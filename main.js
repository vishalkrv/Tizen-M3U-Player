(function (global) {
    'use strict';

    /**
     * Tizen M3U IPTV Player — main application controller.
     * Supports Samsung TV remote D-pad navigation, windowed rendering for huge playlists,
     * fullscreen playback with OSD, favorites, search, and M3U URL diagnostics.
     */
    var WINDOW_SIZE = 10; // rows visible at once in #channel-list
    var CAT_WINDOW_SIZE = 11;
    var FETCH_TIMEOUT_MS = 18000;
    var CONFIG = global.APP_CONFIG || {};

    var state = {
        focusZone: 'channels', // 'actions' | 'categories' | 'channels' | 'modal'
        actionIndex: 1,
        catIndex: 0,
        channelIndex: 0,
        modalIndex: 0,
        isFullscreen: false,
        allChannels: [],
        categories: [], // [{ key, name, count }]
        filteredChannels: [],
        activeCategoryKey: '__ALL__',
        searchQuery: '',
        activePlaylist: null,
        playingChannel: null,
        osdTimer: null,
        epgUrl: '',
        guideOpen: false,
        guideChIdx: 0,
        guideIndex: 0,
        guideSched: null,
        lastFocusZone: 'channels'
    };
    var GUIDE_WINDOW = 10;

    var els = {};
    var player = null;

    function $(id) {
        return document.getElementById(id);
    }

    function initElements() {
        els.playlistTitle = $('playlist-title');
        els.topActions = $('top-actions');
        els.searchBar = $('search-bar');
        els.searchInput = $('search-input');
        els.searchClearBtn = $('search-clear-btn');
        els.categoryList = $('category-list');
        els.channelPaneTitle = $('channel-pane-title');
        els.channelCount = $('channel-count');
        els.channelList = $('channel-list');
        els.channelEmpty = $('channel-empty');
        els.previewStage = $('preview-stage');
        els.previewOverlay = $('preview-overlay');
        els.previewBadge = $('preview-badge');
        els.previewMessage = $('preview-message');
        els.nowTitle = $('now-playing-title');
        els.nowMeta = $('now-playing-meta');
        els.diagStatus = $('diag-status');
        els.diagStream = $('diag-stream');
        els.diagUrl = $('diag-url');
        els.fullscreenOsd = $('fullscreen-osd');
        els.osdNum = $('osd-num');
        els.osdName = $('osd-name');
        els.osdStatus = $('osd-status');
        els.osdMeta = $('osd-meta');
        els.modal = $('playlist-modal');
        els.plNameInput = $('pl-name-input');
        els.plUrlInput = $('pl-url-input');
        els.modalStatus = $('modal-status');
        els.savedPlaylistsList = $('saved-playlists-list');
        els.epgPill = $('epg-pill');
        els.clockTime = $('clock-time');
        els.clockZone = $('clock-zone');
        els.progBox = $('prog-box');
        els.progTime = $('prog-time');
        els.progTitle = $('prog-title');
        els.progBarFill = $('prog-bar-fill');
        els.progDesc = $('prog-desc');
        els.progNext = $('prog-next');
        els.osdClock = $('osd-clock');
        els.osdProg = $('osd-prog');
        els.osdProgTime = $('osd-prog-time');
        els.osdProgTitle = $('osd-prog-title');
        els.osdBarFill = $('osd-bar-fill');
        els.osdProgDesc = $('osd-prog-desc');
        els.osdProgNext = $('osd-prog-next');
        els.guide = $('guide-overlay');
        els.guideLogo = $('guide-logo');
        els.guideChName = $('guide-ch-name');
        els.guideChSub = $('guide-ch-sub');
        els.guideList = $('guide-list');
        els.gdDay = $('gd-day');
        els.gdTitle = $('gd-title');
        els.gdTime = $('gd-time');
        els.gdMeta = $('gd-meta');
        els.gdBarFill = $('gd-bar-fill');
        els.gdDesc = $('gd-desc');
        els.epgUrlInput = $('epg-url-input');
        els.epgStatus = $('epg-status');
    }

    function registerTvKeys() {
        if (!global.tizen || !global.tizen.tvinputdevice) {
            return;
        }
        var keys = [
            'MediaPlayPause',
            'MediaPlay',
            'MediaPause',
            'MediaStop',
            'ChannelUp',
            'ChannelDown',
            'ColorF0Red',
            'ColorF1Green',
            'ColorF2Yellow',
            'ColorF3Blue',
            'Info',
            'Guide'
        ];
        try {
            if (typeof global.tizen.tvinputdevice.registerKeyBatch === 'function') {
                global.tizen.tvinputdevice.registerKeyBatch(keys);
                return;
            }
        } catch (e) {}

        for (var i = 0; i < keys.length; i++) {
            try {
                global.tizen.tvinputdevice.registerKey(keys[i]);
            } catch (err) {}
        }
    }

    function setStatusBadge(kind, text) {
        var cls = 'status-badge status-' + kind;
        els.previewBadge.className = cls;
        els.previewBadge.textContent = kind.toUpperCase();
        els.previewMessage.textContent = text;
        els.diagStatus.textContent = text;
        els.osdStatus.className = cls;
        els.osdStatus.textContent = kind.toUpperCase();

        if (kind === 'playing') {
            els.previewOverlay.classList.add('hidden-overlay');
        } else {
            els.previewOverlay.classList.remove('hidden-overlay');
        }
    }

    function fetchText(url, onSuccess, onError) {
        var xhr = new XMLHttpRequest();
        var done = false;
        var timer = setTimeout(function () {
            if (done) {
                return;
            }
            done = true;
            try {
                xhr.abort();
            } catch (e) {}
            onError('Timeout fetching playlist (no response in 18s — server slow or unreachable)');
        }, FETCH_TIMEOUT_MS);

        try {
            xhr.open('GET', url, true);
            xhr.onreadystatechange = function () {
                if (xhr.readyState !== 4 || done) {
                    return;
                }
                done = true;
                clearTimeout(timer);
                if (xhr.status >= 200 && xhr.status < 300) {
                    onSuccess(xhr.responseText || '');
                } else if (xhr.status === 0) {
                    onError('Network error (server unreachable, DNS failure, or request blocked).');
                } else {
                    onError('HTTP ' + xhr.status + ' ' + (xhr.statusText || 'Error'));
                }
            };
            xhr.send();
        } catch (err) {
            if (!done) {
                done = true;
                clearTimeout(timer);
                onError(err.message || 'XHR failed');
            }
        }
    }

    function applyParsedPlaylist(playlistMeta, text) {
        var parsed = global.M3UParser.parse(text);
        state.allChannels = parsed.channels;
        var epgUrl = playlistMeta.epgUrl || parsed.epgUrl || '';
        state.activePlaylist = global.IPTVStorage.addOrUpdatePlaylist({
            id: playlistMeta.id,
            name: playlistMeta.name,
            url: playlistMeta.url,
            rawM3U: text,
            isDemo: !!playlistMeta.isDemo,
            epgUrl: epgUrl,
            channelCount: parsed.channels.length
        });
        startEpg(epgUrl, false);
        loadSubscriptionInfo(playlistMeta.url);

        els.playlistTitle.textContent = state.activePlaylist.name + ' (' + parsed.channels.length + ')';
        rebuildCategories();
        state.activeCategoryKey = '__ALL__';
        state.catIndex = 0;
        applyFilter();

        if (state.filteredChannels.length > 0) {
            state.focusZone = 'channels';
            var lastUrl = global.IPTVStorage.getLastChannelUrl();
            var matchIdx = 0;
            for (var i = 0; i < state.filteredChannels.length; i++) {
                if (state.filteredChannels[i].url === lastUrl) {
                    matchIdx = i;
                    break;
                }
            }
            // Don't auto-start a channel that is known not to be in the plan
            for (var k = 0; k < state.filteredChannels.length && needsSubscription(state.filteredChannels[matchIdx]); k++) {
                matchIdx = (matchIdx + 1) % state.filteredChannels.length;
            }
            state.channelIndex = matchIdx;
            renderAll();
            playChannel(state.filteredChannels[matchIdx], false);
            runAutoTest();
        } else {
            state.focusZone = 'actions';
            renderAll();
            setStatusBadge('error', 'Playlist loaded, but 0 playable stream URLs were found.');
        }
    }

    function rebuildCategories() {
        var favMap = global.IPTVStorage.getFavoritesMap();
        var favCount = 0;
        var groupMap = {};
        var i;

        var visibleCount = 0;
        for (i = 0; i < state.allChannels.length; i++) {
            var ch = state.allChannels[i];
            if (state.hideSub && needsSubscription(ch)) {
                continue;
            }
            visibleCount++;
            if (favMap[ch.url]) {
                favCount++;
            }
            groupMap[ch.group] = (groupMap[ch.group] || 0) + 1;
        }

        var cats = [
            { key: '__ALL__', name: 'All Channels', count: visibleCount },
            { key: '__FAV__', name: 'Favorites', count: favCount }
        ];

        var groupNames = Object.keys(groupMap).sort(function (a, b) {
            return a.localeCompare(b);
        });
        for (i = 0; i < groupNames.length; i++) {
            cats.push({
                key: groupNames[i],
                name: groupNames[i],
                count: groupMap[groupNames[i]]
            });
        }
        state.categories = cats;
    }

    function applyFilter() {
        var favMap = global.IPTVStorage.getFavoritesMap();
        var q = (state.searchQuery || '').trim().toLowerCase();
        var result = [];

        for (var i = 0; i < state.allChannels.length; i++) {
            var ch = state.allChannels[i];
            if (state.activeCategoryKey === '__FAV__' && !favMap[ch.url]) {
                continue;
            }
            if (state.activeCategoryKey !== '__ALL__' && state.activeCategoryKey !== '__FAV__' && ch.group !== state.activeCategoryKey) {
                continue;
            }
            if (q && ch.name.toLowerCase().indexOf(q) === -1 && ch.group.toLowerCase().indexOf(q) === -1) {
                continue;
            }
            if (state.hideSub && needsSubscription(ch)) {
                continue;
            }
            result.push(ch);
        }

        state.filteredChannels = result;
        if (state.channelIndex >= result.length) {
            state.channelIndex = Math.max(0, result.length - 1);
        }
    }

    function renderActions() {
        var subBtn = document.getElementById('sub-toggle-btn');
        if (subBtn) {
            subBtn.innerHTML = (state.hideSub ? '&#9745;' : '&#9744;') + ' Hide subscription' +
                (subscriptionCount() ? ' (' + subscriptionCount() + ')' : '');
            if (state.hideSub) {
                subBtn.classList.add('is-on');
            } else {
                subBtn.classList.remove('is-on');
            }
        }
        var btns = els.topActions.querySelectorAll('.action-btn');
        for (var i = 0; i < btns.length; i++) {
            if (state.focusZone === 'actions' && i === state.actionIndex) {
                btns[i].classList.add('focused');
            } else {
                btns[i].classList.remove('focused');
            }
        }
    }

    function renderCategories() {
        var total = state.categories.length;
        var half = Math.floor(CAT_WINDOW_SIZE / 2);
        var start = Math.max(0, state.catIndex - half);
        if (start + CAT_WINDOW_SIZE > total) {
            start = Math.max(0, total - CAT_WINDOW_SIZE);
        }
        var end = Math.min(total, start + CAT_WINDOW_SIZE);

        els.categoryList.innerHTML = '';
        for (var i = start; i < end; i++) {
            var cat = state.categories[i];
            var div = document.createElement('div');
            div.className = 'cat-item';
            if (cat.key === state.activeCategoryKey) {
                div.className += ' selected';
            }
            if (state.focusZone === 'categories' && i === state.catIndex) {
                div.className += ' focused';
            }
            div.setAttribute('data-cat-idx', String(i));

            var labelSpan = document.createElement('span');
            labelSpan.textContent = cat.name;
            var countSpan = document.createElement('span');
            countSpan.className = 'cat-count';
            countSpan.textContent = String(cat.count);

            div.appendChild(labelSpan);
            div.appendChild(countSpan);
            els.categoryList.appendChild(div);
        }
    }

    function renderChannels() {
        var list = state.filteredChannels;
        var total = list.length;
        var favMap = global.IPTVStorage.getFavoritesMap();

        var catTitle = 'All Channels';
        for (var c = 0; c < state.categories.length; c++) {
            if (state.categories[c].key === state.activeCategoryKey) {
                catTitle = state.categories[c].name;
                break;
            }
        }
        els.channelPaneTitle.textContent = state.searchQuery ? (catTitle + ' — "' + state.searchQuery + '"') : catTitle;
        els.channelCount.textContent = total + ' ch';

        if (total === 0) {
            els.channelList.innerHTML = '';
            els.channelEmpty.classList.remove('hidden');
            return;
        }
        els.channelEmpty.classList.add('hidden');

        var half = Math.floor(WINDOW_SIZE / 2);
        var start = Math.max(0, state.channelIndex - half);
        if (start + WINDOW_SIZE > total) {
            start = Math.max(0, total - WINDOW_SIZE);
        }
        var end = Math.min(total, start + WINDOW_SIZE);
        var nowS = global.EPG.nowSec();

        els.channelList.innerHTML = '';
        for (var i = start; i < end; i++) {
            var ch = list[i];
            var row = document.createElement('div');
            row.className = 'channel-row';
            if (state.playingChannel && state.playingChannel.url === ch.url) {
                row.className += ' playing';
            }
            if (state.focusZone === 'channels' && i === state.channelIndex) {
                row.className += ' focused';
            }
            row.setAttribute('data-ch-idx', String(i));

            var numEl = document.createElement('div');
            numEl.className = 'ch-num';
            numEl.textContent = padNum(ch.index);

            var logoWrap = document.createElement('div');
            logoWrap.className = 'ch-logo-wrap';
            if (ch.logo) {
                var img = document.createElement('img');
                img.className = 'ch-logo';
                img.src = ch.logo;
                img.alt = '';
                img.onerror = (function (wrap, title) {
                    return function () {
                        wrap.innerHTML = '';
                        wrap.textContent = title.slice(0, 2).toUpperCase();
                    };
                })(logoWrap, ch.name);
                logoWrap.appendChild(img);
            } else {
                logoWrap.textContent = ch.name.slice(0, 2).toUpperCase();
            }

            var textWrap = document.createElement('div');
            textWrap.className = 'ch-text';
            var nameEl = document.createElement('div');
            nameEl.className = 'ch-name';
            nameEl.textContent = ch.name;
            var grpEl = document.createElement('div');
            grpEl.className = 'ch-group';
            if (needsSubscription(ch)) {
                row.className += ' needs-sub';
                var badge = document.createElement('span');
                badge.className = 'sub-badge';
                badge.textContent = 'SUBSCRIPTION';
                nameEl.appendChild(badge);
            }
            textWrap.appendChild(nameEl);
            textWrap.appendChild(grpEl);
            var nn = global.EPG.hasData() ? global.EPG.getNowNext(ch, nowS) : null;
            if (isUnavailable(ch)) {
                row.className += ' unavailable';
                grpEl.textContent = CONFIG.notEntitledShort || 'Not in your subscription';
            } else if (nn && nn.now) {
                grpEl.textContent = global.EPG.fmtTime(nn.now.start) + '  ' + nn.now.title;
                var bar = document.createElement('div');
                bar.className = 'ch-prog-bar';
                var fill = document.createElement('div');
                fill.className = 'ch-prog-fill';
                fill.style.width = Math.round(global.EPG.progress(nn.now, nowS) * 100) + '%';
                bar.appendChild(fill);
                textWrap.appendChild(bar);
            } else {
                grpEl.textContent = ch.group;
            }

            var favEl = document.createElement('div');
            favEl.className = 'ch-fav';
            favEl.textContent = favMap[ch.url] ? '★' : '';

            row.appendChild(numEl);
            row.appendChild(logoWrap);
            row.appendChild(textWrap);
            row.appendChild(favEl);
            els.channelList.appendChild(row);
        }
    }

    function padNum(n) {
        var s = String(n);
        while (s.length < 3) {
            s = '0' + s;
        }
        return s;
    }

    function renderAll() {
        renderActions();
        renderCategories();
        renderChannels();
    }

    function log(msg) {
        if (global.DiagLog) {
            global.DiagLog.add(msg);
        }
    }

    /**
     * One-shot diagnostic: if localStorage 'tizen_m3u_autotest' holds channel numbers (e.g. "1,3,4"),
     * play each in turn and record time-to-play in the DiagLog. The flag is cleared immediately.
     */
    function runAutoTest() {
        var spec = null;
        try {
            spec = global.localStorage.getItem('tizen_m3u_autotest');
            global.localStorage.removeItem('tizen_m3u_autotest');
        } catch (e) {}
        if (!spec || state.autoTestRunning) {
            return;
        }
        state.autoTestRunning = true;
        var nums = spec.split(',');
        var idx = 0;
        function next() {
            if (idx >= nums.length) {
                log('AUTOTEST done');
                state.autoTestRunning = false;
                return;
            }
            var n = parseInt(nums[idx++], 10);
            var ch = null;
            for (var i = 0; i < state.allChannels.length; i++) {
                if (state.allChannels[i].index === n) {
                    ch = state.allChannels[i];
                    break;
                }
            }
            if (!ch) {
                next();
                return;
            }
            var t0 = Date.now();
            playChannel(ch, false);
            var iv = setInterval(function () {
                var st = els.diagStatus ? els.diagStatus.textContent : '';
                var secs = (Date.now() - t0) / 1000;
                if (/^Playing/.test(st) || /error|did not|could not|Not included/i.test(st) || secs > 45) {
                    clearInterval(iv);
                    log('AUTOTEST ' + padNum(n) + ' ' + ch.name + ' -> ' + st.slice(0, 60) + ' after ' + secs.toFixed(1) + 's');
                    setTimeout(next, 4000);
                }
            }, 250);
        }
        setTimeout(next, 3000);
    }

    function playChannel(channel, openFullscreen) {
        if (!channel) {
            return;
        }
        state.playingChannel = channel;
        global.IPTVStorage.setLastChannelUrl(channel.url);
        log('playChannel ' + padNum(channel.index) + ' ' + channel.name + (openFullscreen ? ' [fullscreen]' : ''));

        els.nowTitle.textContent = padNum(channel.index) + '  ' + channel.name;
        els.nowMeta.textContent = channel.group + (channel.drm && channel.drm.licenseUrl ? '  •  DASH + Widevine' : '');
        els.diagStream.textContent = (channel.drm && channel.drm.licenseUrl) ? 'MPEG-DASH (Widevine DRM)' : 'Detecting...';
        els.diagUrl.textContent = channel.url;
        els.osdNum.textContent = padNum(channel.index);
        els.osdName.textContent = channel.name;

        if (openFullscreen) {
            enterFullscreen();
        } else {
            player.updateRectFromElement(els.previewStage);
        }

        if (document.hidden) {
            // Prelaunched in the background: decoders/DRM are not ours yet. Start when shown.
            state.resumeOnShow = true;
            setStatusBadge('idle', 'Ready — starts when the app is opened');
            log('play deferred: app hidden');
            renderChannels();
            return;
        }
        player.play(channel);
        renderChannels();
        renderNowInfo();
    }

    function enterFullscreen() {
        if (!state.playingChannel) {
            return;
        }
        state.isFullscreen = true;
        player.isFullscreen = true;
        document.body.classList.add('is-fullscreen');
        player.setDisplayRect(0, 0, 1920, 1080);
        showFullscreenOsd();
    }

    function exitFullscreen() {
        state.isFullscreen = false;
        player.isFullscreen = false;
        document.body.classList.remove('is-fullscreen');
        els.fullscreenOsd.classList.add('hidden');
        player.updateRectFromElement(els.previewStage);
        renderAll();
    }

    function showFullscreenOsd() {
        if (!state.isFullscreen) {
            return;
        }
        renderOsdProgramme();
        els.fullscreenOsd.classList.remove('hidden');
        if (state.osdTimer) {
            clearTimeout(state.osdTimer);
        }
        state.osdTimer = setTimeout(function () {
            els.fullscreenOsd.classList.add('hidden');
        }, 6000);
    }

    // Channels the server reported as not part of the subscription plan: { url: timestampMs }
    var UNAVAILABLE_TTL_MS = 3 * 24 * 3600 * 1000;
    var unavailable = null;

    function getUnavailable() {
        if (!unavailable) {
            unavailable = global.IPTVStorage.getSetting('unavailableChannels', {}) || {};
            var now = Date.now();
            for (var u in unavailable) {
                if (Object.prototype.hasOwnProperty.call(unavailable, u) && now - unavailable[u] > UNAVAILABLE_TTL_MS) {
                    delete unavailable[u]; // re-check occasionally in case the plan changes
                }
            }
        }
        return unavailable;
    }

    function isUnavailable(ch) {
        return !!(ch && getUnavailable()[ch.url]);
    }

    // ---------------- Subscription channels (JioTV Go /channels "requiresSubscription") ----------------
    var subInfo = null; // { origin, fetchedAt, ids: { channelId: 1 } }
    var SUB_INFO_MAX_AGE_MS = 24 * 3600 * 1000;

    function serverChannelId(ch) {
        if (ch._sid !== undefined) {
            return ch._sid;
        }
        var m = /\/live\/[a-z]+\/(\d+)(?:\.m3u8)?(?:[?#]|$)/i.exec(ch.url || '');
        ch._sid = ch.tvgId || (m ? m[1] : null);
        return ch._sid;
    }

    function needsSubscription(ch) {
        if (!ch) {
            return false;
        }
        if (isUnavailable(ch)) {
            return true; // the server already refused it ("No eligible plans")
        }
        var id = serverChannelId(ch);
        return !!(subInfo && id && subInfo.ids[id]);
    }

    function subscriptionCount() {
        var n = 0;
        for (var i = 0; i < state.allChannels.length; i++) {
            if (needsSubscription(state.allChannels[i])) {
                n++;
            }
        }
        return n;
    }

    function refreshChannelViews(keepChannel) {
        var keep = keepChannel || state.filteredChannels[state.channelIndex];
        rebuildCategories();
        applyFilter();
        if (keep) {
            for (var i = 0; i < state.filteredChannels.length; i++) {
                if (state.filteredChannels[i] === keep) {
                    state.channelIndex = i;
                    break;
                }
            }
        }
        if (state.channelIndex >= state.filteredChannels.length) {
            state.channelIndex = Math.max(0, state.filteredChannels.length - 1);
        }
        renderAll();
    }

    function setHideSubscription(on) {
        state.hideSub = !!on;
        global.IPTVStorage.setSetting('hideSubChannels', state.hideSub);
        refreshChannelViews();
    }

    /** JioTV Go serves its channel list (with requiresSubscription) at <origin>/channels. */
    function loadSubscriptionInfo(playlistUrl) {
        var m = /^(https?:\/\/[^\/]+)/i.exec(playlistUrl || '');
        if (!m) {
            return;
        }
        var origin = m[1];
        var cached = global.IPTVStorage.getSetting('subscriptionInfo', null);
        if (cached && cached.origin === origin && cached.ids) {
            subInfo = cached;
            refreshChannelViews();
            if (Date.now() - cached.fetchedAt < SUB_INFO_MAX_AGE_MS) {
                return;
            }
        }
        fetchText(origin + '/channels', function (text) {
            var list;
            try {
                var json = JSON.parse(text);
                list = json && (json.result || json);
            } catch (e) {
                list = null;
            }
            if (!list || typeof list.length !== 'number') {
                log('subscription info: /channels is not a JioTV Go channel list');
                return;
            }
            var ids = {};
            var n = 0;
            for (var i = 0; i < list.length; i++) {
                var c = list[i];
                if (c && c.requiresSubscription && c.channel_id !== undefined) {
                    ids[String(c.channel_id)] = 1;
                    n++;
                }
            }
            subInfo = { origin: origin, fetchedAt: Date.now(), ids: ids };
            global.IPTVStorage.setSetting('subscriptionInfo', subInfo);
            log('subscription info: ' + n + ' of ' + list.length + ' channels need a subscription');
            refreshChannelViews();
        }, function (err) {
            log('subscription info fetch failed: ' + err);
        });
    }

    function markUnavailable(ch) {
        getUnavailable()[ch.url] = Date.now();
        global.IPTVStorage.setSetting('unavailableChannels', unavailable);
        refreshChannelViews(state.hideSub ? null : ch);
    }

    function zapChannel(delta) {
        var list = state.filteredChannels;
        if (!list.length) {
            return;
        }
        var idx = state.channelIndex;
        for (var tries = 0; tries < list.length; tries++) {
            idx = (idx + delta + list.length) % list.length;
            if (!needsSubscription(list[idx])) {
                break;
            }
        }
        state.channelIndex = idx;
        playChannel(list[state.channelIndex], state.isFullscreen);
        if (state.isFullscreen) {
            showFullscreenOsd();
        }
    }

    function toggleFavoriteCurrent() {
        var target = state.filteredChannels[state.channelIndex] || state.playingChannel;
        if (!target) {
            return;
        }
        global.IPTVStorage.toggleFavorite(target);
        rebuildCategories();
        if (state.activeCategoryKey === '__FAV__') {
            applyFilter();
        }
        renderAll();
    }

    function toggleSearchBar() {
        var isHidden = els.searchBar.classList.contains('hidden');
        if (isHidden) {
            els.searchBar.classList.remove('hidden');
            els.searchInput.value = state.searchQuery;
            els.searchInput.focus();
        } else {
            els.searchBar.classList.add('hidden');
            els.searchInput.blur();
            if (state.filteredChannels.length > 0) {
                state.focusZone = 'channels';
            }
            renderAll();
        }
    }

    function setModalStatus(msg, isError) {
        els.modalStatus.textContent = msg || '';
        if (isError) {
            els.modalStatus.classList.add('is-error');
        } else {
            els.modalStatus.classList.remove('is-error');
        }
    }

    function getModalFocusables() {
        return els.modal.querySelectorAll('.modal-focusable');
    }

    function updateModalFocus() {
        var items = getModalFocusables();
        if (!items.length) {
            return;
        }
        if (state.modalIndex >= items.length) {
            state.modalIndex = items.length - 1;
        }
        if (state.modalIndex < 0) {
            state.modalIndex = 0;
        }
        for (var i = 0; i < items.length; i++) {
            if (i === state.modalIndex) {
                items[i].classList.add('focused');
                if (items[i].tagName === 'INPUT') {
                    items[i].focus();
                } else {
                    items[i].focus();
                }
            } else {
                items[i].classList.remove('focused');
            }
        }
    }

    function renderSavedPlaylists() {
        var list = global.IPTVStorage.getPlaylists();
        els.savedPlaylistsList.innerHTML = '';

        if (!list.length) {
            var empty = document.createElement('div');
            empty.className = 'diag-url';
            empty.textContent = 'No saved playlists yet. Enter an M3U URL above or load Public Test Streams.';
            els.savedPlaylistsList.appendChild(empty);
            return;
        }

        for (var i = 0; i < list.length; i++) {
            var pl = list[i];
            var row = document.createElement('div');
            row.className = 'saved-pl-row';

            var info = document.createElement('div');
            info.className = 'saved-pl-info';
            var nameEl = document.createElement('div');
            nameEl.className = 'saved-pl-name';
            nameEl.textContent = pl.name + ' (' + (pl.channelCount || 0) + ' ch)';
            var urlEl = document.createElement('div');
            urlEl.className = 'saved-pl-url';
            urlEl.textContent = pl.isDemo ? 'Built-in Public Test Streams' : (pl.url || 'Cached M3U');
            info.appendChild(nameEl);
            info.appendChild(urlEl);

            var actions = document.createElement('div');
            actions.className = 'saved-pl-actions';

            var useBtn = document.createElement('button');
            useBtn.className = 'small-btn modal-focusable';
            useBtn.textContent = 'Load';
            useBtn.setAttribute('data-modal-action', 'activate-pl');
            useBtn.setAttribute('data-pl-id', pl.id);

            var delBtn = document.createElement('button');
            delBtn.className = 'small-btn modal-focusable';
            delBtn.textContent = 'Delete';
            delBtn.setAttribute('data-modal-action', 'delete-pl');
            delBtn.setAttribute('data-pl-id', pl.id);

            actions.appendChild(useBtn);
            actions.appendChild(delBtn);
            row.appendChild(info);
            row.appendChild(actions);
            els.savedPlaylistsList.appendChild(row);
        }
    }

    function openPlaylistModal() {
        if (state.isFullscreen) {
            exitFullscreen();
        }
        els.modal.classList.remove('hidden');
        state.focusZone = 'modal';
        setModalStatus('', false);
        els.epgUrlInput.value = state.epgUrl || '';
        renderEpgStatus();
        renderSavedPlaylists();
        state.modalIndex = 2; // default focus on M3U URL input or Load button
        updateModalFocus();
    }

    function closePlaylistModal() {
        els.modal.classList.add('hidden');
        if (document.activeElement && typeof document.activeElement.blur === 'function') {
            document.activeElement.blur();
        }
        state.focusZone = state.filteredChannels.length > 0 ? 'channels' : 'actions';
        renderAll();
    }

    function handleModalAction(el) {
        if (!el) {
            return;
        }
        var action = el.getAttribute('data-modal-action');
        var plId = el.getAttribute('data-pl-id');

        if (action === 'close') {
            closePlaylistModal();
            return;
        }

        if (action === 'epg-save') {
            var newEpg = (els.epgUrlInput.value || '').trim();
            if (newEpg && !/^https?:\/\//i.test(newEpg)) {
                els.epgStatus.textContent = 'Please enter a valid http:// or https:// guide URL.';
                return;
            }
            if (state.activePlaylist) {
                state.activePlaylist.epgUrl = newEpg;
                var lists = global.IPTVStorage.getPlaylists();
                for (var li = 0; li < lists.length; li++) {
                    if (lists[li].id === state.activePlaylist.id) {
                        lists[li].epgUrl = newEpg;
                        global.IPTVStorage.addOrUpdatePlaylist(lists[li]);
                        break;
                    }
                }
            }
            startEpg(newEpg, true);
            renderEpgStatus();
            return;
        }

        if (action === 'epg-shift-minus' || action === 'epg-shift-plus' || action === 'epg-shift-reset') {
            var cur = global.EPG.getShiftMinutes();
            var next = action === 'epg-shift-reset' ? 0 : cur + (action === 'epg-shift-plus' ? 30 : -30);
            global.EPG.setShiftMinutes(next);
            global.IPTVStorage.setSetting('epgShiftMin', next);
            renderEpgStatus();
            refreshEpgViews();
            return;
        }

        if (action === 'load-demo') {
            setModalStatus('Loading built-in public test streams...', false);
            applyParsedPlaylist({
                id: 'demo_public_streams',
                name: 'Public Test Streams',
                url: '',
                isDemo: true
            }, global.M3UParser.DEMO_PLAYLIST);
            closePlaylistModal();
            return;
        }

        if (action === 'load-url') {
            var url = (els.plUrlInput.value || '').trim();
            var name = (els.plNameInput.value || '').trim() || 'My IPTV';
            if (!/^https?:\/\//i.test(url)) {
                setModalStatus('Please enter a valid http:// or https:// M3U URL.', true);
                return;
            }
            setModalStatus('Downloading and parsing M3U playlist...', false);
            fetchText(
                url,
                function (text) {
                    var parsed = global.M3UParser.parse(text);
                    if (!parsed.channels.length) {
                        setModalStatus('Downloaded file had 0 stream URLs (not a valid #EXTM3U playlist or empty response).', true);
                        return;
                    }
                    applyParsedPlaylist({
                        id: 'pl_' + Date.now(),
                        name: name,
                        url: url,
                        isDemo: false
                    }, text);
                    closePlaylistModal();
                },
                function (errMsg) {
                    setModalStatus('Failed to load M3U: ' + errMsg, true);
                }
            );
            return;
        }

        if (action === 'activate-pl' && plId) {
            var playlists = global.IPTVStorage.getPlaylists();
            for (var i = 0; i < playlists.length; i++) {
                if (playlists[i].id === plId) {
                    activateSavedPlaylist(playlists[i]);
                    break;
                }
            }
            return;
        }

        if (action === 'delete-pl' && plId) {
            global.IPTVStorage.deletePlaylist(plId);
            renderSavedPlaylists();
            updateModalFocus();
        }
    }

    function activateSavedPlaylist(pl) {
        if (pl.isDemo) {
            applyParsedPlaylist(pl, global.M3UParser.DEMO_PLAYLIST);
            closePlaylistModal();
            return;
        }
        if (pl.url) {
            setModalStatus('Refreshing "' + pl.name + '"...', false);
            fetchText(
                pl.url,
                function (text) {
                    applyParsedPlaylist(pl, text);
                    closePlaylistModal();
                },
                function (errMsg) {
                    if (pl.rawM3U) {
                        setModalStatus('Live refresh failed (' + errMsg + '), using cached copy.', false);
                        applyParsedPlaylist(pl, pl.rawM3U);
                        closePlaylistModal();
                    } else {
                        setModalStatus('Failed to refresh: ' + errMsg, true);
                    }
                }
            );
        } else if (pl.rawM3U) {
            applyParsedPlaylist(pl, pl.rawM3U);
            closePlaylistModal();
        }
    }

    function reloadActivePlaylist() {
        var pl = state.activePlaylist;
        if (!pl) {
            openPlaylistModal();
            return;
        }
        if (pl.isDemo) {
            applyParsedPlaylist(pl, global.M3UParser.DEMO_PLAYLIST);
            return;
        }
        if (!pl.url) {
            return;
        }
        setStatusBadge('connecting', 'Reloading playlist...');
        fetchText(
            pl.url,
            function (text) {
                applyParsedPlaylist(pl, text);
            },
            function (errMsg) {
                setStatusBadge('error', 'Reload failed: ' + errMsg);
            }
        );
    }

    function handleTopAction(action) {
        if (action === 'search') {
            toggleSearchBar();
        } else if (action === 'playlists') {
            openPlaylistModal();
        } else if (action === 'reload') {
            reloadActivePlaylist();
        } else if (action === 'guide') {
            openGuide();
        } else if (action === 'toggle-sub') {
            setHideSubscription(!state.hideSub);
        }
    }

    function handleBackKey() {
        if (state.guideOpen) {
            closeGuide();
            return;
        }
        if (!els.modal.classList.contains('hidden')) {
            closePlaylistModal();
            return;
        }
        if (!els.searchBar.classList.contains('hidden')) {
            toggleSearchBar();
            return;
        }
        if (state.isFullscreen) {
            exitFullscreen();
            return;
        }
        player.stop();
        if (global.tizen && global.tizen.application) {
            try {
                global.tizen.application.getCurrentApplication().exit();
            } catch (e) {}
        }
    }

    function onKeyDown(e) {
        var code = e.keyCode;
        log('key ' + code);
        var activeEl = document.activeElement;
        var inInput = activeEl && activeEl.tagName === 'INPUT';

        // Always allow Return/Back (10009) or Escape (27)
        if (code === 10009 || code === 27) {
            e.preventDefault();
            handleBackKey();
            return;
        }

        // Let text input handle typing unless Up/Down navigates out of modal inputs
        if (inInput && activeEl.id === 'search-input') {
            if (code === 13 || code === 65376) {
                e.preventDefault();
                state.searchQuery = els.searchInput.value || '';
                applyFilter();
                els.searchInput.blur();
                state.focusZone = 'channels';
                renderAll();
            } else if (code === 65385) {
                e.preventDefault();
                els.searchInput.blur();
                state.focusZone = 'channels';
                renderAll();
            }
            return;
        }

        if (inInput && (code === 65376 || code === 65385)) {
            e.preventDefault();
            activeEl.blur();
            return;
        }

        // TV Guide overlay navigation
        if (state.guideOpen) {
            handleGuideKey(e, code);
            return;
        }

        if (code === 457 || code === 458) { // INFO / GUIDE
            e.preventDefault();
            if (state.focusZone === 'modal') {
                return;
            }
            if (state.isFullscreen && code === 457) {
                showFullscreenOsd();
            } else {
                openGuide();
            }
            return;
        }

        // Color keys & Media keys
        if (code === 403) { // Red
            e.preventDefault();
            reloadActivePlaylist();
            return;
        }
        if (code === 404) { // Green
            e.preventDefault();
            toggleSearchBar();
            return;
        }
        if (code === 405) { // Yellow
            e.preventDefault();
            toggleFavoriteCurrent();
            return;
        }
        if (code === 406) { // Blue
            e.preventDefault();
            openPlaylistModal();
            return;
        }
        if (code === 427) { // ChannelUp
            e.preventDefault();
            zapChannel(-1);
            return;
        }
        if (code === 428) { // ChannelDown
            e.preventDefault();
            zapChannel(1);
            return;
        }
        if (code === 10252 || code === 415 || code === 19) { // MediaPlayPause / Play / Pause
            e.preventDefault();
            player.togglePause();
            showFullscreenOsd();
            return;
        }
        if (code === 413) { // Stop
            e.preventDefault();
            player.stop();
            setStatusBadge('idle', 'Stopped');
            return;
        }

        // Modal navigation
        if (state.focusZone === 'modal') {
            var items = getModalFocusables();
            if (inInput && (code === 37 || code === 39)) {
                return; // allow cursor move inside text field
            }
            if (code === 38) { // Up
                e.preventDefault();
                state.modalIndex = Math.max(0, state.modalIndex - 1);
                updateModalFocus();
            } else if (code === 40) { // Down
                e.preventDefault();
                state.modalIndex = Math.min(items.length - 1, state.modalIndex + 1);
                updateModalFocus();
            } else if (code === 37) { // Left
                e.preventDefault();
                state.modalIndex = Math.max(0, state.modalIndex - 1);
                updateModalFocus();
            } else if (code === 39) { // Right
                e.preventDefault();
                state.modalIndex = Math.min(items.length - 1, state.modalIndex + 1);
                updateModalFocus();
            } else if (code === 13) { // Enter
                var focusedItem = items[state.modalIndex];
                if (focusedItem && focusedItem.tagName !== 'INPUT') {
                    e.preventDefault();
                    handleModalAction(focusedItem);
                }
            }
            return;
        }

        // Fullscreen navigation
        if (state.isFullscreen) {
            if (code === 38) {
                e.preventDefault();
                zapChannel(-1);
            } else if (code === 40) {
                e.preventDefault();
                zapChannel(1);
            } else if (code === 13) {
                e.preventDefault();
                player.togglePause();
                showFullscreenOsd();
            } else {
                showFullscreenOsd();
            }
            return;
        }

        // Main Guide D-pad navigation
        if (code === 38) { // Up
            e.preventDefault();
            if (state.focusZone === 'categories') {
                if (state.catIndex === 0) {
                    state.focusZone = 'actions';
                } else {
                    state.catIndex--;
                }
            } else if (state.focusZone === 'channels') {
                if (state.channelIndex === 0) {
                    state.focusZone = 'actions';
                } else {
                    state.channelIndex--;
                }
            }
            renderAll();
        } else if (code === 40) { // Down
            e.preventDefault();
            if (state.focusZone === 'actions') {
                state.focusZone = state.filteredChannels.length > 0 ? 'channels' : 'categories';
            } else if (state.focusZone === 'categories') {
                if (state.catIndex < state.categories.length - 1) {
                    state.catIndex++;
                }
            } else if (state.focusZone === 'channels') {
                if (state.channelIndex < state.filteredChannels.length - 1) {
                    state.channelIndex++;
                }
            }
            renderAll();
        } else if (code === 37) { // Left
            e.preventDefault();
            if (state.focusZone === 'actions') {
                state.actionIndex = Math.max(0, state.actionIndex - 1);
            } else if (state.focusZone === 'channels') {
                state.focusZone = 'categories';
            }
            renderAll();
        } else if (code === 39) { // Right
            e.preventDefault();
            if (state.focusZone === 'actions') {
                var btns = els.topActions.querySelectorAll('.action-btn');
                state.actionIndex = Math.min(btns.length - 1, state.actionIndex + 1);
            } else if (state.focusZone === 'categories' && state.filteredChannels.length > 0) {
                state.focusZone = 'channels';
            } else if (state.focusZone === 'channels' && state.filteredChannels.length > 0) {
                openGuide();
                return;
            }
            renderAll();
        } else if (code === 13) { // Enter
            e.preventDefault();
            if (state.focusZone === 'actions') {
                var actionBtns = els.topActions.querySelectorAll('.action-btn');
                var btn = actionBtns[state.actionIndex];
                if (btn) {
                    handleTopAction(btn.getAttribute('data-action'));
                }
            } else if (state.focusZone === 'categories') {
                var chosenCat = state.categories[state.catIndex];
                if (chosenCat) {
                    state.activeCategoryKey = chosenCat.key;
                    state.channelIndex = 0;
                    applyFilter();
                    if (state.filteredChannels.length > 0) {
                        state.focusZone = 'channels';
                    }
                    renderAll();
                }
            } else if (state.focusZone === 'channels') {
                var ch = state.filteredChannels[state.channelIndex];
                if (ch) {
                    if (state.playingChannel && state.playingChannel.url === ch.url) {
                        enterFullscreen();
                    } else {
                        playChannel(ch, false);
                    }
                }
            }
        }
    }

    // ---------------------------------------------------------------------
    // EPG / TV Guide
    // ---------------------------------------------------------------------

    function initEpg() {
        global.EPG.setShiftMinutes(global.IPTVStorage.getSetting('epgShiftMin', 0));
        state.hideSub = !!global.IPTVStorage.getSetting('hideSubChannels', false);
        global.EPG.on('progress', function (phase, f) {
            var pct = Math.round((f || 0) * 100);
            var label = phase === 'download' ? 'Guide: downloading ' + pct + '%'
                : phase === 'process' ? 'Guide: processing ' + pct + '%'
                    : 'Guide: loading...';
            setEpgPill(label, 'is-loading');
            if (!els.modal.classList.contains('hidden')) {
                els.epgStatus.textContent = label;
            }
        });
        global.EPG.on('ready', function (info) {
            var st = global.EPG.getStats();
            setEpgPill('Guide: ' + st.channelCount + ' ch' + (info.isFinal ? '' : ' (updating...)'), info.isFinal ? '' : 'is-loading');
            refreshEpgViews();
            renderEpgStatus();
        });
        global.EPG.on('error', function (msg) {
            setEpgPill(global.EPG.hasData() ? 'Guide: cached' : 'Guide: unavailable', global.EPG.hasData() ? '' : 'is-error');
            if (!els.modal.classList.contains('hidden')) {
                els.epgStatus.textContent = 'Guide error: ' + msg;
            }
            state.epgError = msg;
        });
    }

    function startEpg(url, force) {
        state.epgUrl = url || '';
        state.epgError = '';
        if (!url) {
            setEpgPill('', null);
            refreshEpgViews();
            return;
        }
        // Defer so the channel list paints first; heavy work runs in the worker.
        setTimeout(function () {
            global.EPG.load(url, state.allChannels, force);
        }, 300);
    }

    function setEpgPill(text, cls) {
        if (!text) {
            els.epgPill.classList.add('hidden');
            return;
        }
        els.epgPill.className = 'epg-pill' + (cls ? ' ' + cls : '');
        els.epgPill.textContent = text;
    }

    function renderEpgStatus() {
        if (!els.epgStatus) {
            return;
        }
        var shift = global.EPG.getShiftMinutes();
        var parts = [];
        var st = global.EPG.getStats();
        if (st) {
            var d = new Date(st.fetchedAt);
            parts.push(st.channelCount + ' channels, ' + st.programmes + ' programmes (of ' + st.total + ')');
            parts.push('updated ' + global.EPG.fmtDay(Math.floor(st.fetchedAt / 1000)) + ' ' +
                (d.getHours() < 10 ? '0' : '') + d.getHours() + ':' + (d.getMinutes() < 10 ? '0' : '') + d.getMinutes());
        } else if (global.EPG.isLoading()) {
            parts.push('Loading guide...');
        } else if (state.epgError) {
            parts.push('Guide error: ' + state.epgError);
        } else {
            parts.push('No guide loaded');
        }
        parts.push('times shown in TV time ' + global.EPG.localZoneLabel() +
            (shift ? ', adjusted ' + (shift > 0 ? '+' : '') + shift + ' min' : ''));
        els.epgStatus.textContent = parts.join('  •  ');
    }

    function updateClock() {
        var now = global.EPG.nowSec();
        els.clockTime.textContent = global.EPG.fmtTime(now);
        var sc = CONFIG.secondaryClock;
        els.clockZone.textContent = global.EPG.localZoneLabel() +
            (sc ? '  •  ' + sc.label + ' ' + global.EPG.fmtTimeAtOffset(now, sc.offsetMin) : '');
        if (els.osdClock) {
            els.osdClock.textContent = global.EPG.fmtTime(now);
        }
    }

    function onMinuteTick() {
        updateClock();
        if (state.isFullscreen) {
            return; // nothing visible to refresh except the OSD clock
        }
        refreshEpgViews();
    }

    function refreshEpgViews() {
        if (!state.isFullscreen) {
            renderChannels();
        }
        renderNowInfo();
        if (state.guideOpen) {
            state.guideSched = null; // re-read schedule (offset may have changed)
            renderGuide();
        }
    }

    function nextLine(nn) {
        if (!nn || !nn.next) {
            return '';
        }
        return 'Next  ' + global.EPG.fmtTime(nn.next.start) + '  ' + nn.next.title;
    }

    function renderNowInfo() {
        var ch = state.playingChannel;
        var nn = (ch && global.EPG.hasData()) ? global.EPG.getNowNext(ch) : null;
        if (nn && nn.now) {
            els.progTime.textContent = global.EPG.fmtTime(nn.now.start) + ' – ' + global.EPG.fmtTime(nn.now.stop);
            els.progTitle.textContent = nn.now.title;
            els.progBarFill.style.width = Math.round(global.EPG.progress(nn.now) * 100) + '%';
            els.progDesc.textContent = nn.now.desc || '';
            els.progNext.textContent = nextLine(nn);
        } else {
            els.progTime.textContent = '';
            els.progTitle.textContent = !ch ? 'No channel selected'
                : (global.EPG.isLoading() && !global.EPG.hasData()) ? 'Loading TV guide...'
                    : 'No programme information';
            els.progBarFill.style.width = '0';
            els.progDesc.textContent = (nn && nn.next) ? '' : (state.epgUrl ? '' : 'No EPG URL for this playlist (set one in Playlists).');
            els.progNext.textContent = nextLine(nn);
        }
    }

    function renderOsdProgramme() {
        var ch = state.playingChannel;
        var nn = (ch && global.EPG.hasData()) ? global.EPG.getNowNext(ch) : null;
        updateClock();
        if (nn && nn.now) {
            els.osdProg.classList.remove('hidden');
            els.osdProgTime.textContent = global.EPG.fmtTime(nn.now.start) + ' – ' + global.EPG.fmtTime(nn.now.stop);
            els.osdProgTitle.textContent = nn.now.title;
            els.osdBarFill.style.width = Math.round(global.EPG.progress(nn.now) * 100) + '%';
            els.osdProgDesc.textContent = nn.now.desc || '';
            els.osdProgNext.textContent = nextLine(nn);
        } else {
            els.osdProg.classList.add('hidden');
        }
    }

    function openGuide() {
        var list = state.filteredChannels;
        if (!list.length) {
            return;
        }
        if (state.isFullscreen) {
            exitFullscreen();
        }
        var idx = state.channelIndex;
        if (state.focusZone !== 'channels' && state.playingChannel) {
            for (var i = 0; i < list.length; i++) {
                if (list[i].url === state.playingChannel.url) {
                    idx = i;
                    break;
                }
            }
        }
        state.lastFocusZone = state.focusZone === 'modal' ? 'channels' : state.focusZone;
        state.guideOpen = true;
        state.guideChIdx = Math.max(0, Math.min(idx, list.length - 1));
        state.guideSched = null;
        state.guideIndex = -1;
        els.guide.classList.remove('hidden');
        renderGuide();
    }

    function closeGuide() {
        state.guideOpen = false;
        state.guideSched = null;
        els.guide.classList.add('hidden');
        state.focusZone = state.filteredChannels.length ? 'channels' : 'actions';
        state.channelIndex = state.guideChIdx;
        renderAll();
    }

    function renderGuide() {
        var ch = state.filteredChannels[state.guideChIdx];
        if (!ch) {
            return;
        }
        els.guideChName.textContent = padNum(ch.index) + '  ' + ch.name;
        els.guideChSub.textContent = ch.group + '  •  times in ' + global.EPG.localZoneLabel() +
            (global.EPG.getShiftMinutes() ? ' (adjusted ' + global.EPG.getShiftMinutes() + ' min)' : '') +
            '  •  ' + (state.guideChIdx + 1) + ' / ' + state.filteredChannels.length;
        els.guideLogo.innerHTML = '';
        if (ch.logo) {
            var img = document.createElement('img');
            img.src = ch.logo;
            img.onerror = function () {
                els.guideLogo.textContent = ch.name.slice(0, 2).toUpperCase();
            };
            els.guideLogo.appendChild(img);
        } else {
            els.guideLogo.textContent = ch.name.slice(0, 2).toUpperCase();
        }

        if (!state.guideSched) {
            state.guideSched = global.EPG.hasData() ? global.EPG.getSchedule(ch) : null;
            if (state.guideIndex < 0 || !state.guideSched) {
                state.guideIndex = state.guideSched ? state.guideSched.currentIndex : 0;
            }
        }
        var sched = state.guideSched;
        els.guideList.innerHTML = '';
        if (!sched || !sched.length) {
            var empty = document.createElement('div');
            empty.className = 'guide-empty';
            empty.textContent = global.EPG.isLoading() ? 'Loading TV guide...'
                : !state.epgUrl ? 'This playlist has no EPG URL. Add one in Playlists (Blue key).'
                    : 'No schedule available for this channel.';
            els.guideList.appendChild(empty);
            renderGuideDetail(null);
            return;
        }
        if (state.guideIndex >= sched.length) {
            state.guideIndex = sched.length - 1;
        }
        if (state.guideIndex < 0) {
            state.guideIndex = 0;
        }

        var half = Math.floor(GUIDE_WINDOW / 2) - 2;
        var start = Math.max(0, state.guideIndex - half);
        if (start + GUIDE_WINDOW > sched.length) {
            start = Math.max(0, sched.length - GUIDE_WINDOW);
        }
        var end = Math.min(sched.length, start + GUIDE_WINDOW);
        var now = global.EPG.nowSec();
        var lastDay = null;
        var rowsShown = 0;
        for (var i = start; i < end && rowsShown < GUIDE_WINDOW; i++) {
            var p = sched.get(i);
            var dk = global.EPG.dayKey(p.start);
            if (dk !== lastDay) {
                var dayEl = document.createElement('div');
                dayEl.className = 'guide-day';
                dayEl.textContent = global.EPG.fmtDay(p.start);
                els.guideList.appendChild(dayEl);
                lastDay = dk;
                if (i !== start) {
                    rowsShown++; // a day header takes roughly a row of space
                }
            }
            var row = document.createElement('div');
            row.className = 'guide-row';
            var live = p.start <= now && p.stop > now;
            if (p.stop <= now) {
                row.className += ' is-past';
            }
            if (live) {
                row.className += ' is-live';
            }
            if (i === state.guideIndex) {
                row.className += ' focused';
            }
            var t = document.createElement('div');
            t.className = 'guide-row-time';
            t.textContent = global.EPG.fmtTime(p.start) + ' – ' + global.EPG.fmtTime(p.stop);
            var ti = document.createElement('div');
            ti.className = 'guide-row-title';
            ti.textContent = p.title;
            row.appendChild(t);
            row.appendChild(ti);
            if (live) {
                var tag = document.createElement('span');
                tag.className = 'live-tag';
                tag.textContent = 'LIVE';
                row.appendChild(tag);
            }
            els.guideList.appendChild(row);
            rowsShown++;
        }
        renderGuideDetail(sched.get(state.guideIndex));
    }

    function renderGuideDetail(p) {
        if (!p) {
            els.gdDay.textContent = '';
            els.gdTitle.textContent = '';
            els.gdTime.textContent = '';
            els.gdMeta.textContent = '';
            els.gdDesc.textContent = '';
            els.gdBarFill.style.width = '0';
            return;
        }
        var now = global.EPG.nowSec();
        var live = p.start <= now && p.stop > now;
        els.gdDay.textContent = global.EPG.fmtDay(p.start) + (live ? '  •  On now' : p.stop <= now ? '  •  Ended' : '');
        els.gdTitle.textContent = p.title;
        els.gdTime.textContent = global.EPG.fmtTime(p.start) + ' – ' + global.EPG.fmtTime(p.stop) +
            '  (' + global.EPG.fmtDuration(p.stop - p.start) + ')';
        var sc = CONFIG.secondaryClock;
        var meta = sc ? (sc.longLabel || sc.label) + ' ' + global.EPG.fmtTimeAtOffset(p.start, sc.offsetMin) + ' – ' +
            global.EPG.fmtTimeAtOffset(p.stop, sc.offsetMin) + ' ' + sc.label : '';
        if (p.category) {
            meta = meta ? p.category + '  •  ' + meta : p.category;
        }
        if (live) {
            meta += '  •  ' + Math.max(1, Math.round((p.stop - now) / 60)) + ' min left';
        } else if (p.start > now) {
            meta += '  •  starts in ' + global.EPG.fmtDuration(p.start - now);
        }
        els.gdMeta.textContent = meta;
        els.gdBarFill.style.width = live ? Math.round(global.EPG.progress(p, now) * 100) + '%' : (p.stop <= now ? '100%' : '0');
        els.gdDesc.textContent = p.desc || 'No description available.';
    }

    function handleGuideKey(e, code) {
        var list = state.filteredChannels;
        if (code === 38) { // Up
            e.preventDefault();
            if (state.guideIndex > 0) {
                state.guideIndex--;
                renderGuide();
            }
        } else if (code === 40) { // Down
            e.preventDefault();
            if (state.guideSched && state.guideIndex < state.guideSched.length - 1) {
                state.guideIndex++;
                renderGuide();
            }
        } else if (code === 37 || code === 39 || code === 427 || code === 428) { // Left/Right/CH-/CH+
            e.preventDefault();
            var delta = (code === 39 || code === 428) ? 1 : -1;
            if (code === 427) {
                delta = -1;
            }
            state.guideChIdx = (state.guideChIdx + delta + list.length) % list.length;
            state.guideSched = null;
            state.guideIndex = -1;
            renderGuide();
        } else if (code === 13) { // OK -> watch this channel
            e.preventDefault();
            var ch = list[state.guideChIdx];
            closeGuide();
            if (ch && (!state.playingChannel || state.playingChannel.url !== ch.url)) {
                playChannel(ch, true);
            } else if (ch) {
                enterFullscreen();
            }
        } else if (code === 457 || code === 458 || code === 406) {
            e.preventDefault();
            closeGuide();
        } else if (code === 33 || code === 34) { // Page up/down (keyboard testing)
            e.preventDefault();
            if (state.guideSched) {
                state.guideIndex = Math.max(0, Math.min(state.guideSched.length - 1, state.guideIndex + (code === 34 ? 8 : -8)));
                renderGuide();
            }
        }
    }

    function bindMouseSupport() {
        els.topActions.addEventListener('click', function (e) {
            var btn = e.target.closest ? e.target.closest('.action-btn') : e.target;
            if (btn && btn.getAttribute('data-action')) {
                handleTopAction(btn.getAttribute('data-action'));
            }
        });

        els.searchClearBtn.addEventListener('click', function () {
            els.searchInput.value = '';
            state.searchQuery = '';
            applyFilter();
            toggleSearchBar();
        });

        els.categoryList.addEventListener('click', function (e) {
            var row = e.target;
            while (row && row !== els.categoryList && !row.getAttribute('data-cat-idx')) {
                row = row.parentNode;
            }
            if (row && row.getAttribute('data-cat-idx')) {
                state.catIndex = parseInt(row.getAttribute('data-cat-idx'), 10);
                state.activeCategoryKey = state.categories[state.catIndex].key;
                state.channelIndex = 0;
                state.focusZone = 'categories';
                applyFilter();
                renderAll();
            }
        });

        els.channelList.addEventListener('click', function (e) {
            var row = e.target;
            while (row && row !== els.channelList && !row.getAttribute('data-ch-idx')) {
                row = row.parentNode;
            }
            if (row && row.getAttribute('data-ch-idx')) {
                var idx = parseInt(row.getAttribute('data-ch-idx'), 10);
                state.channelIndex = idx;
                state.focusZone = 'channels';
                var ch = state.filteredChannels[idx];
                if (ch) {
                    if (state.playingChannel && state.playingChannel.url === ch.url) {
                        enterFullscreen();
                    } else {
                        playChannel(ch, false);
                    }
                }
            }
        });

        els.modal.addEventListener('click', function (e) {
            var btn = e.target;
            while (btn && btn !== els.modal && !btn.getAttribute('data-modal-action')) {
                btn = btn.parentNode;
            }
            if (btn && btn.getAttribute('data-modal-action')) {
                handleModalAction(btn);
            }
        });
    }

    function boot() {
        initElements();
        registerTvKeys();

        player = new global.TVPlayer({
            onStatus: function (kind, msg) {
                log('status ' + kind + ': ' + msg);
                var badgeKind = kind.toLowerCase();
                if (badgeKind === 'paused' || badgeKind === 'ended') {
                    badgeKind = 'idle';
                }
                setStatusBadge(badgeKind, msg);
            },
            onError: function (msg, info) {
                log('ERROR ' + msg);
                setStatusBadge('error', msg);
                if (info && info.notEntitled && info.channel) {
                    markUnavailable(info.channel);
                }
            },
            onStreamInfo: function (infoText) {
                els.diagStream.textContent = infoText;
            }
        });

        player.updateRectFromElement(els.previewStage);
        bindMouseSupport();
        initEpg();
        updateClock();
        setInterval(onMinuteTick, 30000);
        document.addEventListener('keydown', onKeyDown);

        // Samsung prelaunch / multitasking: the app can be loaded or kept hidden in the
        // background. Stop playback while hidden and always restart the channel when shown.
        document.addEventListener('visibilitychange', function () {
            log('visibilitychange hidden=' + document.hidden + ' state=' + document.visibilityState);
            if (!player) {
                return;
            }
            if (document.hidden) {
                if (state.playingChannel) {
                    state.resumeOnShow = true;
                }
                player.stop();
            } else if (state.resumeOnShow && state.playingChannel) {
                state.resumeOnShow = false;
                log('resume channel after becoming visible: ' + state.playingChannel.name);
                playChannel(state.playingChannel, state.isFullscreen);
            }
        });
        global.addEventListener('pagehide', function () {
            log('pagehide');
            if (global.DiagLog) {
                global.DiagLog.flush();
            }
            if (player) {
                player.stop();
            }
        });

        var saved = global.IPTVStorage.getPlaylists();
        var hasDemo = false;
        var defPl = CONFIG.defaultPlaylist;
        var hasDefault = !defPl;
        var i;
        for (i = 0; i < saved.length; i++) {
            if (saved[i].id === 'demo_public_streams') {
                hasDemo = true;
            }
            if (defPl && (saved[i].id === defPl.id || saved[i].url === defPl.url)) {
                hasDefault = true;
            }
        }
        if (!hasDemo) {
            global.IPTVStorage.addOrUpdatePlaylist({
                id: 'demo_public_streams',
                name: 'Public Test Streams',
                url: '',
                isDemo: true,
                channelCount: 4
            });
        }
        if (!hasDefault) {
            global.IPTVStorage.addOrUpdatePlaylist({
                id: defPl.id || 'pl_default',
                name: defPl.name || 'Default',
                url: defPl.url,
                epgUrl: defPl.epgUrl || '',
                isDemo: false
            });
            global.IPTVStorage.setActivePlaylistId(defPl.id || 'pl_default');
        }

        saved = global.IPTVStorage.getPlaylists();
        var activeId = global.IPTVStorage.getActivePlaylistId();
        var initial = null;
        for (i = 0; i < saved.length; i++) {
            if (saved[i].id === activeId) {
                initial = saved[i];
                break;
            }
        }
        if (!initial && saved.length > 0) {
            initial = saved[0];
        }

        if (initial) {
            if (initial.isDemo) {
                applyParsedPlaylist(initial, global.M3UParser.DEMO_PLAYLIST);
            } else if (initial.url) {
                els.playlistTitle.textContent = initial.name + ' (Loading...)';
                setStatusBadge('connecting', 'Loading "' + initial.name + '" M3U playlist...');
                fetchText(
                    initial.url,
                    function (text) {
                        applyParsedPlaylist(initial, text);
                    },
                    function (errMsg) {
                        if (initial.rawM3U) {
                            setStatusBadge('error', 'Live refresh failed (' + errMsg + ') — showing cached playlist.');
                            applyParsedPlaylist(initial, initial.rawM3U);
                        } else {
                            setStatusBadge('error', 'Could not load "' + initial.name + '": ' + errMsg);
                            openPlaylistModal();
                            setModalStatus('Could not load "' + initial.name + '": ' + errMsg, true);
                        }
                    }
                );
            } else if (initial.rawM3U) {
                applyParsedPlaylist(initial, initial.rawM3U);
            }
        } else {
            // First launch fallback
            applyParsedPlaylist({
                id: 'demo_public_streams',
                name: 'Public Test Streams',
                url: '',
                isDemo: true
            }, global.M3UParser.DEMO_PLAYLIST);
            openPlaylistModal();
        }
    }

    global.addEventListener('DOMContentLoaded', boot);
})(window);
