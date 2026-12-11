(function (global) {
    'use strict';

    /**
     * App configuration — the ONLY place for deployment-specific values.
     *
     * The public build ships with no default playlist: on first launch the user adds an
     * M3U URL from the "Playlists & TV Guide" screen. To build a personal variant, edit
     * this file (for example on a private git branch) instead of changing the app code.
     *
     * ES5 only (Tizen 4.0 / Chromium 56).
     */
    global.APP_CONFIG = {
        /**
         * Playlist added (and made active) on first launch, or null for none.
         * Example:
         *   { id: 'pl_home', name: 'Home', url: 'https://example.com/playlist.m3u', epgUrl: 'https://example.com/epg.xml.gz' }
         * If it is missing from the saved playlists it is added again on the next launch.
         */
        defaultPlaylist: null,

        /**
         * Optional second clock shown next to the TV clock and in programme details
         * (useful when the guide's home time zone differs from the TV's), or null.
         * Example: { label: 'IST', longLabel: 'India time', offsetMin: 330 }
         */
        secondaryClock: null,

        /** Texts for channels the server says are not part of the user's subscription. */
        notEntitledShort: 'Not in your subscription',
        notEntitledLong: 'Not included in your subscription (server: "No eligible plans found")'
    };
})(window);
