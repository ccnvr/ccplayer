# WebRTC demo

Start the demo from the repository root with:

```sh
yarn dev:webrtc
```

Paste a WebRTC source address into the page and select **连接**. The plugin
creates a browser `RTCPeerConnection`, posts its SDP offer to the signaling
endpoint, applies the SDP answer, and attaches the received tracks to the video
element.

For CCNVR, enable WebRTC under **设置 → 流媒体分发** and use an address in this
form:

```text
webrtc://127.0.0.1:16188/api/proxy/media/index/api/webrtc?app=pull&stream=<stream>&type=play&token=<token>
```

Replace `<stream>` and `<token>` with values from the CCNVR playback address.
The token is only entered into the local demo page and should not be committed
or shared in screenshots.

For direct ZLMediaKit signaling, use its `/index/api/webrtc` endpoint and the
same `app`, `stream`, and `type=play` query parameters. The plugin converts the
`webrtc://` scheme to HTTP or HTTPS for signaling. Media still travels through
the WebRTC ICE connection, so the configured WebRTC media port must be reachable
from the browser.
