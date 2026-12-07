import { BasePlugin, Errors, Events } from 'xgplayer'

const DEFAULT_ICE_GATHERING_TIMEOUT = 5000

export function parseWebrtcUrl(value, pageProtocol = 'http:') {
  const url = new URL(value)
  if (url.protocol !== 'webrtc:') {
    throw new Error('WebRTC source URL must use the webrtc:// scheme')
  }

  url.protocol = pageProtocol === 'https:' ? 'https:' : 'http:'
  return url
}

function waitForIceGatheringComplete(peerConnection, timeout) {
  if (peerConnection.iceGatheringState === 'complete') return Promise.resolve()

  return new Promise((resolve) => {
    const finish = () => {
      peerConnection.removeEventListener('icegatheringstatechange', onStateChange)
      resolve()
    }
    const onStateChange = () => {
      if (peerConnection.iceGatheringState === 'complete') finish()
    }

    peerConnection.addEventListener('icegatheringstatechange', onStateChange)
    setTimeout(finish, timeout)
  })
}

export class WebrtcPlugin extends BasePlugin {
  static isStreamingPlugin = true

  static get pluginName() {
    return 'webrtc'
  }

  peerConnection = null
  generation = 0
  abortController = null

  beforePlayerInit() {
    const { url } = this.player.config
    if (!this._isWebrtcUrl(url)) return

    this.player.handleSource = false
    this.player.switchURL = this._switchUrl
    this.on(Events.URL_CHANGE, this._onUrlChange)
    this.on(Events.DESTROY, this.destroy)
    this._start(url)
  }

  destroy = () => {
    this.generation++
    this.abortController?.abort()
    this.abortController = null
    this.peerConnection?.close()
    this.peerConnection = null
    const video = this.player?.video
    if (video?.srcObject) video.srcObject = null
  }

  _isWebrtcUrl(url) {
    return typeof url === 'string' && /^webrtc:\/\//i.test(url)
  }

  _switchUrl = (url) => {
    this.player.config.url = url
    if (this._isWebrtcUrl(url)) {
      this.player.handleSource = false
      this._start(url)
    } else {
      this.destroy()
      this.player.handleSource = true
      this.player.video.src = url
    }
  }

  _onUrlChange = (url) => {
    if (this._isWebrtcUrl(url)) this._start(url)
  }

  async _start(source) {
    const generation = ++this.generation
    this.abortController?.abort()
    this.abortController = new AbortController()
    this.peerConnection?.close()
    this.peerConnection = null

    try {
      const config = this.player.config.webrtc || {}
      const pageProtocol = typeof location === 'undefined' ? 'http:' : location.protocol
      const signalingUrl = config.signalingUrl
        ? new URL(
            config.signalingUrl,
            typeof location === 'undefined' ? undefined : location.href
          )
        : parseWebrtcUrl(source, pageProtocol)
      const pc = new RTCPeerConnection(config.rtcConfiguration || {})
      this.peerConnection = pc

      pc.addTransceiver('video', { direction: 'recvonly' })
      if (config.receiveAudio !== false) {
        pc.addTransceiver('audio', { direction: 'recvonly' })
      }

      pc.addEventListener('track', (event) => {
        if (generation !== this.generation) return
        const video = this.player.video
        const stream = event.streams[0] || new MediaStream([event.track])
        if (video.srcObject !== stream) video.srcObject = stream
      })
      pc.addEventListener('connectionstatechange', () => {
        if (generation !== this.generation) return
        this.player.emit('webrtc_connection_state', pc.connectionState)
        if (pc.connectionState === 'failed') {
          this._emitError(new Error('WebRTC connection failed'))
        }
      })

      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      await waitForIceGatheringComplete(
        pc,
        config.iceGatheringTimeout ?? DEFAULT_ICE_GATHERING_TIMEOUT
      )
      if (generation !== this.generation) return

      let answer
      if (typeof config.negotiate === 'function') {
        answer = await config.negotiate({
          url: signalingUrl,
          offer: pc.localDescription.sdp,
          peerConnection: pc,
          signal: this.abortController.signal
        })
      } else {
        const isZlmApi = /\/index\/api\/webrtc\/?$/i.test(signalingUrl.pathname)
        const contentType =
          config.contentType || (isZlmApi ? 'application/json' : 'application/sdp')
        const response = await fetch(signalingUrl.href, {
          method: 'POST',
          headers: { 'Content-Type': contentType, ...(config.headers || {}) },
          body: pc.localDescription.sdp,
          credentials: config.credentials || 'same-origin',
          signal: this.abortController.signal
        })
        if (!response.ok)
          throw new Error(`WebRTC signaling failed with HTTP ${response.status}`)

        const payload = await response.text()
        if (generation !== this.generation) return
        try {
          const json = JSON.parse(payload)
          if (json.code !== undefined && json.code !== 0) {
            throw new Error(json.msg || json.message || `Signaling error ${json.code}`)
          }
          answer = json.sdp || json.data?.sdp
        } catch (error) {
          if (error instanceof SyntaxError) answer = payload
          else throw error
        }
      }
      if (generation !== this.generation) return
      if (typeof answer !== 'string') answer = answer?.sdp
      if (!answer)
        throw new Error('WebRTC signaling response did not contain an SDP answer')

      await pc.setRemoteDescription({ type: 'answer', sdp: answer })
    } catch (error) {
      if (generation === this.generation) this._emitError(error)
    }
  }

  _emitError(error) {
    this.player?.emit(
      Events.ERROR,
      new Errors(this.player, {
        errorType: 'network',
        errorCode: 0,
        errorMessage: error?.message || 'WebRTC playback failed',
        originError: error,
        ext: { protocol: 'webrtc' }
      })
    )
  }
}
