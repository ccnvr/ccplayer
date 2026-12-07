# xgplayer-webrtc

WebRTC playback plugin for xgplayer. The browser's native WebRTC stack handles
the media transport and decoding, so the negotiated video codec must be
supported by the browser and device.

```js
import Player from 'xgplayer'
import WebrtcPlugin from 'xgplayer-webrtc'

const player = new Player({
  url: 'webrtc://127.0.0.1:16188/index/api/webrtc?app=pull&stream=live&type=play&token=...',
  plugins: [WebrtcPlugin],
  webrtc: {
    receiveAudio: true
  }
})
```

For CCNVR, the signaling path goes through its media proxy:

```text
webrtc://127.0.0.1:16188/api/proxy/media/index/api/webrtc?app=pull&stream=<stream>&type=play&token=<token>
```

The CCNVR WebRTC distribution must be enabled. See [`fixtures/webrtc`](../../fixtures/webrtc/README.md)
for a runnable demo.

The default signaling request changes `webrtc://` to `http://` on HTTP pages and
to `https://` on HTTPS pages. For paths ending in `/index/api/webrtc`, it POSTs
the local SDP with `Content-Type: application/json`. Other paths default to
`application/sdp`. The response may be an SDP body or JSON containing `sdp`
(including `{ code: 0, sdp: '...' }`). Set `webrtc.signalingUrl` when the HTTP
endpoint differs from the source URL. Set `webrtc.contentType` to override the
header.

For a signaling service with a different handshake, provide
`webrtc.negotiate({ url, offer, peerConnection, signal })` and return the SDP
answer string or an object containing `sdp`. This callback owns the signaling
exchange. `webrtc.headers`, `webrtc.credentials`, `webrtc.rtcConfiguration`,
`webrtc.receiveAudio`, and `webrtc.iceGatheringTimeout` can customize the
default connection.

The signaling server must accept browser SDP offers and return an SDP answer.
The plugin does not transcode media. H.265 playback therefore requires native
WebRTC H.265 negotiation and decode support in the browser and device.
