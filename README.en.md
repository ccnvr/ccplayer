<p align="center">
  <img src="./docs/assets/ccplayer-icon.png" width="160" height="160" alt="CCPLAYER">
</p>

# CCPlayer · H.265 Web Player

xgplayer with H.265 soft decode for MP4 / FLV / WS-FLV / HLS. No transcoding, no browser plugins.
When hardware HEVC is available (Chrome/Edge with GPU HEVC, Safari 16+) it plays natively.
When it's not (Firefox, most China/domestic browsers, Linux without HEVC decoder) it transparently falls back to wasm soft decode
on a canvas overlay. Audio is always native, so volume, seek, subtitles, and playback rate all work normally.

## Supported formats

| Format | URL                    | H.265 hardware | H.265 software | Plugin                              |
| ------ | ---------------------- | -------------- | -------------- | ----------------------------------- |
| MP4    | `.mp4`                 | ✅             | ✅             | `MP4Player` + `xgplayer-mp4.min.js` |
| FLV    | `http(s)://…/live.flv` | ✅             | ✅             | `FlvPlayer` + `xgplayer-flv.min.js` |
| WS-FLV | `ws(s)://…/live.flv`   | ✅             | ✅             | `FlvPlayer`                         |
| HLS    | `.m3u8`                | ✅             | ✅             | `HlsPlayer` + `xgplayer-hls.min.js` |
| WebRTC | `webrtc://…`           | Browser native | —              | `WebrtcPlayer` + `xgplayer-webrtc.min.js` |

> MP4, FLV, WS-FLV, and HLS try H.265 hardware first and switch to wasm when unavailable. WebRTC uses the browser's native WebRTC decoding capabilities.

---

## Quick Start (3 steps)

**1. Copy files.** Drop `umd/` and `wasm/` into your static directory:

```
your-project/public/
  umd/
    xgplayer.min.js
    xgplayer-soft-decode.min.js
    xgplayer-hls.min.js
    xgplayer-flv.min.js
    xgplayer-mp4.min.js
    xgplayer-webrtc.min.js
    xgplayer.min.css
  wasm/
    decode/
      hevc-simd.wasm
      hevc-atomic.wasm
      hevc.wasm
```

`es/` and `loader.js` are optional (see below).

**2. Add scripts.** Order: core -> soft decode -> hls -> flv -> mp4.

```html
<link rel="stylesheet" href="/umd/xgplayer.min.css" />
<script src="/umd/xgplayer.min.js"></script>
<script src="/umd/xgplayer-soft-decode.min.js"></script>
<script src="/umd/xgplayer-hls.min.js"></script>
<script src="/umd/xgplayer-flv.min.js"></script>
<script src="/umd/xgplayer-mp4.min.js"></script>
<script src="/umd/xgplayer-webrtc.min.js"></script>
```

**3. Create a player.**

```html
<div id="player" style="width:100%;height:480px"></div>
<script>
  var player = new Player({
    id: "player",
    url: "https://your-host/live/stream.flv",
    isLive: true,
    autoplay: true,
    autoplayMuted: true,
    plugins: [FlvPlayer], // HlsPlayer for .m3u8, MP4Player for .mp4
    softDecode: "auto", // 'auto' / true / false
    softDecodeOptions: { wasmBaseUrl: "/wasm" },
    flv: { targetLatency: 1, maxLatency: 3 },
  });
</script>
```

> wasm cannot load from `file://`, serve the page over http.

### WebSocket FLV (`ws://` / `wss://`)

Put the WebSocket address in `url`; the transport is selected from the scheme

```js
var player = new Player({
  id: "player",
  url: "ws://192.168.1.4:8098/api/proxy/sms/pull/splw2lv.live.flv?token=...",
  isLive: true,
  autoplay: true,
  plugins: [FlvPlayer],
  softDecode: "auto",
  softDecodeOptions: { wasmBaseUrl: "/wasm" },
  flv: {
    retryCount: 3,
    retryDelay: 1000,
    maxReaderInterval: 5000,
    disconnectRetryCount: 3, // reconnect after the server closes a live stream
  },
});
```

### MP4 (H.265 software decoding)

Use `MP4Player`; pass the soft-decode factory to `mp4.createSoftSink`:

```js
var soft = { wasmBaseUrl: "/wasm" };
var player = new Player({
  id: "player",
  url: "https://your-host/video.mp4",
  plugins: [MP4Player],
  softDecode: "auto",
  softDecodeOptions: soft,
  mp4: {
    softDecode: "auto",
    createSoftSink: SoftDecode.createSoftSinkFactory(soft),
  },
});
```

H.264 MP4 needs no wasm; it uses native MSE even when the factory is present.

### WebRTC

WebRTC uses the browser's native media stack and does not use the H.265 wasm software decoder. Codec and hardware decoding support depend on the browser and device. For CCNVR, enable WebRTC distribution on the server, then use its media proxy URL:

```js
var player = new Player({
  id: "player",
  url: "webrtc://127.0.0.1:16188/api/proxy/media/index/api/webrtc?app=pull&stream=<stream>&type=play&token=<token>",
  isLive: true,
  autoplay: true,
  plugins: [WebrtcPlayer],
});
```

The plugin converts the `webrtc://` signaling address to HTTP or HTTPS for the current page and sends an SDP offer to `/index/api/webrtc`. See the [static UMD demo](./demo/umd) and [runnable fixture](./fixtures/webrtc/README.md).

---

## Lazy Loading (optional)

Don't want every page to carry 1.2 MB of scripts? Use `loader.js` -- it injects everything on first call:

```html
<script src="/loader.js"></script>
<script>
  XgPlayerLoader.create({
    id: "player",
    url: "/live/stream.flv",
    isLive: true,
  });
</script>
```

`loader.js` lives alongside `umd/` and `wasm/`. Different layout? Use tag attributes:

```html
<script src="/assets/xg/loader.js" data-js-dir="." data-wasm-dir="."></script>
```

Scripts only, no player: `await XgPlayerLoader.load()`.

---

## Configuration

| Option                          | Description                                                      |
| ------------------------------- | ---------------------------------------------------------------- |
| `softDecode`                    | `'auto'`(default) fallback / `true` force soft / `false` disable |
| `softDecodeOptions.wasmBaseUrl` | Directory containing `decode/`                                   |
| `softDecodeOptions.renderer`    | `'canvas'`(default) / `'video'`                                  |
| `softDecodeOptions.wasmVariant` | `'simd'` / `'atomic'` / `'baseline'` / `'64'`                    |
| `onSoftDecodeFallback`          | Callback `function(info)` when soft decode kicks in              |

---

## Runtime API

```js
player.forceSoftDecode(reason); // Switch to soft decode at runtime
player.plugins.flv.core.isSoftDecoding; // true/false
player.plugins.flv.core.softDecodeStats; // decoded, rendered, dropped counters
player.getLiveLatency(); // Live latency in seconds
```

For HLS replace `flv` with `hls`.

## Run Demo

Clone the repo and run the demo page (no manual download needed):

```bash
# 1. Install dependencies
yarn

# 2. Build all packages
yarn build:all

# 3. Start demo (auto-copy JS + auto-download wasm)
cd demo
bash start.sh
# Open http://127.0.0.1:8080/demo/index.html in browser
```

> Wasm files are auto-downloaded by `start.sh` from the libmedia release to `demo/wasm/decode/`, ready for offline use.

---

## Directory structure

```
umd/      4 JS + 1 CSS, for script-tag usage
es/       6 ESM packages, for bundlers / internal npm
loader.js Optional lazy loader
wasm/     HEVC soft decode 4 variants (auto-selected)
demo.html Self-check page
```

Browser downloads: JS+CSS ≈1.2 MB + one wasm (861 KB - 1.16 MB). Wasm only fetched when soft decode is needed.

## CCPLAYER × xgplayer

<p align="center">
  <img src="./docs/assets/ccplayer-icon.png" width="80" height="80" alt="CCPLAYER">
  <strong>×</strong>
  <img src="./xgplayer.png" width="192" height="48" alt="xgplayer">
</p>

CCPLAYER builds on xgplayer and extends its player and plugin system with WASM software decoding and live streaming features. Thanks to the xgplayer project and its contributors.

## Contact the author

<table>
  <tr>
    <th align="center">WeChat</th>
    <th align="center">WhatsApp</th>
  </tr>
  <tr>
    <td align="center"><img src="./docs/assets/wechat.png" width="160" alt="WeChat"></td>
    <td align="center"><img src="./docs/assets/whatsapp.png" width="160" alt="WhatsApp"></td>
  </tr>
</table>
