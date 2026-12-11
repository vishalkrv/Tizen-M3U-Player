# Tizen M3U Player

An IPTV player for **Samsung Smart TVs (Tizen)** that plays **M3U / M3U8 playlists**, including **MPEG-DASH channels protected by Widevine DRM** (Kodi-style `#KODIPROP` playlists), with a full **TV guide (XMLTV EPG)** and remote-friendly 10-foot UI.

Built and tested on a retail **Tizen 4.0 (2018)** Samsung TV, where most store M3U apps fail on DRM/DASH playlists. Written in plain ES5 with no build step, so it runs on old Tizen web engines (Chromium 56) as well as newer ones.

![Main screen](docs/screenshot.png)

> **Disclaimer:** This app does not include, host or link to any TV channels or content. You need your own playlist from a source you are legally allowed to use.

---

## Features

### Playback
- **Two playback engines, chosen per channel automatically**
  - **DASH / DRM** (`.mpd`, `#KODIPROP` Widevine): [Shaka Player](https://github.com/shaka-project/shaka-player) on an HTML5 `<video>` using EME + MSE.
  - **HLS / plain streams** (`.m3u8`, `.ts`, …): Samsung's native **AVPlay** for hardware decoding.
- **Widevine Modular DRM** with license URLs and headers taken straight from the playlist.
- **Fast, robust channel start:** a brand-new player and video element for every channel, a careful release of the TV's single secure decoder, and automatic recovery when the decoder freezes at start (seek into buffer, resume, or clean restart, up to twice).
- **Adaptive bitrate** up to 1080p, starting on a lighter rendition for a quick first frame.
- **Watchdogs** for stalled manifests, licenses and playback.
- Playback stops when the app is hidden and resumes the same channel when you come back.

### Playlists
- Extended M3U parser: `#EXTINF` attributes (`tvg-id`, `tvg-name`, `tvg-logo`, `group-title`), `#EXTGRP`, `#EXTVLCOPT`, pipe-style headers (`url|User-Agent=…`), and `#KODIPROP` (`inputstream.adaptive.manifest_type`, `license_type`, `license_key`).
- Multiple saved playlists; the raw playlist is cached so the list still opens if the server is down.
- Handles **large playlists** (thousands of channels) with windowed rendering.
- Categories from `group-title`, **search**, **favourites**, channel numbers, and **resume last channel**.
- Built-in public test streams for checking the TV setup.

### TV Guide (EPG)
- **XMLTV** guide, plain or **gzip** (`.xml.gz`), auto-detected from the playlist's `x-tvg-url` / `url-tvg`, or set manually.
- Streaming gzip + XML parser in a **Web Worker**: handles 30 MB+ guides with ~70k programmes on a 2018 TV without freezing the UI.
- Keeps only your playlist's channels and a window of 3 h back / 30 h ahead; cached in IndexedDB (refreshed every 6 h).
- **Now / next** with progress bars in the channel list, a programme box, fullscreen OSD, and a full **guide overlay**.
- Shown in the TV's local time, with a manual ±30 min shift for mislabelled feeds and an optional second clock (see [Configuration](#configuration)).

### Subscription-aware channels (optional)
For servers that report which channels need a subscription (e.g. a `/channels` JSON list with `requiresSubscription`, as served by [JioTV Go](https://github.com/jiotv-go/jiotv_go)):
- Red **SUBSCRIPTION** badge on those channels.
- **Hide subscription** toggle that removes them from the list, category counts and channel zapping.
- Channels the server rejects at play time ("No eligible plans") are remembered and greyed out for 3 days.

With a plain M3U playlist these features simply stay inactive.

### Remote control

| Key | Action |
|---|---|
| D-pad | Navigate |
| OK | Play; OK again for fullscreen; pause once playing |
| Back | Close overlay / leave fullscreen / exit |
| CH + / CH − | Previous / next channel |
| Right / INFO / GUIDE | TV guide |
| 🔴 Red | Reload playlist |
| 🟢 Green | Search |
| 🟡 Yellow | Toggle favourite |
| 🔵 Blue | Playlists & TV guide settings |

### Diagnostics
- On-screen status, stream type and URL for the current channel.
- A small **flight recorder** (last 400 events in `localStorage`) recording start-up timings, retries and errors. You can read it later through the Remote Web Inspector, since retail TVs don't expose logs.

---

## Screenshots

| Main screen | Playlists & TV guide settings |
|---|---|
| ![Main screen](docs/screenshot.png) | ![Playlists](docs/screenshot-playlists.png) |

*Captured from the app running in desktop Chrome at 1920×1080 with the built-in public test streams.*

---

## Requirements

- Samsung Smart TV with Tizen **4.0 or newer** (2018+), in **Developer Mode**.
- [Tizen Studio](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html) with the **TV extension**, or the Tizen CLI.
- A **Samsung certificate** (author + distributor) created in Tizen Studio's Certificate Manager for your TV's DUID. DRM playback requires the Samsung (not Tizen) distributor certificate.

## Build & install

1. **Enable Developer Mode on the TV:** open *Apps*, type `12345` on the remote, switch Developer Mode on and enter your computer's IP address, then restart the TV.
2. **Connect to the TV:**
   ```sh
   sdb connect <TV-IP>
   sdb devices
   ```
3. **Create your certificate profile** in Tizen Studio → *Certificate Manager* → Samsung, adding your TV's DUID.
4. **Build and sign:**
   ```sh
   tizen build-web -- .
   tizen package -t wgt -s <your-profile> -- .buildResult
   ```
   (Or open the folder in Tizen Studio and use *Build Signed Package*.)
5. **Install and run:**
   ```sh
   tizen install -n TizenM3UPlayer.wgt -t <device-name>
   tizen run -p MKFoHvKH1H.TizenM3UPlayer -t <device-name>
   ```

> If the package ID clashes with another app on your TV, change `MKFoHvKH1H` in `config.xml` (both the `id` and `package` attributes) to any 10 alphanumeric characters.

On first launch, open **Playlists** (Blue key), enter your M3U URL and, optionally, an EPG URL.

## Configuration

Deployment-specific settings live in one file, **`js/config.js`**:

```js
global.APP_CONFIG = {
    // Playlist added and selected on first launch (null = none)
    defaultPlaylist: { id: 'pl_home', name: 'Home', url: 'https://example.com/playlist.m3u', epgUrl: 'https://example.com/epg.xml.gz' },

    // Optional second clock, e.g. the guide's home time zone (null = off)
    secondaryClock: { label: 'IST', longLabel: 'India time', offsetMin: 330 },

    notEntitledShort: 'Not in your subscription',
    notEntitledLong: 'Not included in your subscription'
};
```

**Keeping a personal build:** put your own values in `config.js` on a private branch, and rebase it on `main` whenever you pull updates:

```sh
git checkout -b my-tv          # once
# edit js/config.js, then:
git commit -am "Personal config"
git rebase main                # after each update to main
```

---

## Project layout

```
config.xml               Tizen manifest (privileges, CSP)
index.html               UI markup
main.js                  UI, remote keys, playlists, EPG UI, subscriptions
css/style.css            1920×1080 TV styles
js/config.js             Deployment settings (see above)
js/player.js             Playback engines (Shaka / AVPlay), recovery, watchdogs
js/m3u-parser.js         Extended M3U + #KODIPROP parser, demo playlist
js/storage.js            localStorage persistence
js/epg-core.js           Streaming gzip + XMLTV parser
js/epg-worker.js         Web Worker wrapper for the parser
js/epg.js                Guide cache (IndexedDB), lookups, time formatting
js/diaglog.js            Flight recorder for diagnostics
js/lib/                  Shaka Player 4.16 (DASH build), pako 2.1 (inflate)
tizen_web_project.yaml   Tizen CLI build file — lists every packaged file
```

## Notes for developers

- **ES5 only:** no `let`/`const`, arrow functions, `async/await`, `?.`, `??` or modules (Tizen 4.0 = Chromium 56). No CSS flex/grid `gap`.
- **Keep the `<tizen:content-security-policy>` in `config.xml`.** Tizen enforces a default CSP in normal launches (but *not* in debug launches) that blocks `blob:` URLs, which MSE needs. Without it, DASH channels never start, but only for real users.
- **Keep the video area transparent:** DRM video is drawn on a hardware plane behind the page, so any background colour on `html`, `body`, the containers or `#html-player` hides the picture.
- New source files must be added to `files:` in `tizen_web_project.yaml`, or they are silently left out of the package.
- Always test with a **normal** launch, not only a debug launch.

## Acknowledgements

- [Shaka Player](https://github.com/shaka-project/shaka-player) (Apache-2.0)
- [pako](https://github.com/nodeca/pako) (MIT and Zlib)

## License

[MIT](LICENSE)
