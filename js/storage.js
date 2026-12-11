(function (global) {
    'use strict';

    /**
     * Local persistence layer for playlists, favorites, and last played channel.
     */
    var KEY_PLAYLISTS = 'tizen_m3u_playlists_v1';
    var KEY_ACTIVE_ID = 'tizen_m3u_active_id_v1';
    var KEY_FAVORITES = 'tizen_m3u_favorites_v1';
    var KEY_LAST_CHANNEL = 'tizen_m3u_last_channel_v1';
    var KEY_SETTINGS = 'tizen_m3u_settings_v1';
    var MAX_INLINE_RAW_BYTES = 1500000; // ~1.5 MB safe localStorage cap on Tizen 4.0

    function safeRead(key, fallback) {
        try {
            var raw = global.localStorage.getItem(key);
            if (!raw) {
                return fallback;
            }
            return JSON.parse(raw);
        } catch (e) {
            return fallback;
        }
    }

    function safeWrite(key, value) {
        try {
            global.localStorage.setItem(key, JSON.stringify(value));
            return true;
        } catch (e) {
            return false;
        }
    }

    function getPlaylists() {
        var list = safeRead(KEY_PLAYLISTS, []);
        return Array.isArray(list) ? list : [];
    }

    function savePlaylists(list) {
        return safeWrite(KEY_PLAYLISTS, list);
    }

    function addOrUpdatePlaylist(playlist) {
        var list = getPlaylists();
        var item = {
            id: playlist.id || ('pl_' + Date.now()),
            name: playlist.name || 'My IPTV Playlist',
            url: playlist.url || '',
            rawM3U: (playlist.rawM3U && playlist.rawM3U.length <= MAX_INLINE_RAW_BYTES) ? playlist.rawM3U : '',
            isDemo: !!playlist.isDemo,
            epgUrl: playlist.epgUrl || '',
            channelCount: playlist.channelCount || 0,
            updatedAt: Date.now()
        };

        var updated = false;
        for (var i = 0; i < list.length; i++) {
            if (list[i].id === item.id) {
                list[i] = item;
                updated = true;
                break;
            }
        }
        if (!updated) {
            list.unshift(item);
        }

        if (!savePlaylists(list) && item.rawM3U) {
            // Quota exceeded: strip raw text cache and keep URL + metadata
            item.rawM3U = '';
            savePlaylists(list);
        }
        setActivePlaylistId(item.id);
        return item;
    }

    function deletePlaylist(id) {
        var list = getPlaylists();
        var next = [];
        for (var i = 0; i < list.length; i++) {
            if (list[i].id !== id) {
                next.push(list[i]);
            }
        }
        savePlaylists(next);
        if (getActivePlaylistId() === id) {
            setActivePlaylistId(next.length > 0 ? next[0].id : '');
        }
        return next;
    }

    function getActivePlaylistId() {
        try {
            return global.localStorage.getItem(KEY_ACTIVE_ID) || '';
        } catch (e) {
            return '';
        }
    }

    function setActivePlaylistId(id) {
        try {
            if (id) {
                global.localStorage.setItem(KEY_ACTIVE_ID, id);
            } else {
                global.localStorage.removeItem(KEY_ACTIVE_ID);
            }
        } catch (e) {}
    }

    function getFavoritesMap() {
        var map = safeRead(KEY_FAVORITES, {});
        return (map && typeof map === 'object') ? map : {};
    }

    function toggleFavorite(channel) {
        if (!channel || !channel.url) {
            return false;
        }
        var map = getFavoritesMap();
        var key = channel.url;
        var nextState = !map[key];
        if (nextState) {
            map[key] = true;
        } else {
            delete map[key];
        }
        safeWrite(KEY_FAVORITES, map);
        return nextState;
    }

    function isFavorite(channel) {
        if (!channel || !channel.url) {
            return false;
        }
        var map = getFavoritesMap();
        return !!map[channel.url];
    }

    function getLastChannelUrl() {
        try {
            return global.localStorage.getItem(KEY_LAST_CHANNEL) || '';
        } catch (e) {
            return '';
        }
    }

    function setLastChannelUrl(url) {
        try {
            if (url) {
                global.localStorage.setItem(KEY_LAST_CHANNEL, url);
            }
        } catch (e) {}
    }

    function getSetting(key, fallback) {
        var all = safeRead(KEY_SETTINGS, {});
        return (all && Object.prototype.hasOwnProperty.call(all, key)) ? all[key] : fallback;
    }

    function setSetting(key, value) {
        var all = safeRead(KEY_SETTINGS, {});
        if (!all || typeof all !== 'object') {
            all = {};
        }
        all[key] = value;
        safeWrite(KEY_SETTINGS, all);
    }

    global.IPTVStorage = {
        getSetting: getSetting,
        setSetting: setSetting,
        getPlaylists: getPlaylists,
        addOrUpdatePlaylist: addOrUpdatePlaylist,
        deletePlaylist: deletePlaylist,
        getActivePlaylistId: getActivePlaylistId,
        setActivePlaylistId: setActivePlaylistId,
        getFavoritesMap: getFavoritesMap,
        toggleFavorite: toggleFavorite,
        isFavorite: isFavorite,
        getLastChannelUrl: getLastChannelUrl,
        setLastChannelUrl: setLastChannelUrl
    };
})(window);
