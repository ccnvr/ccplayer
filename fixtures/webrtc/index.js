import Player from '../../packages/xgplayer/src'
import WebrtcPlugin from '../../packages/xgplayer-webrtc/src'

const form = document.querySelector('#connect-form')
const sourceInput = document.querySelector('#source-url')
const status = document.querySelector('#status')
let player

function setStatus(message) {
  status.textContent = message
}

form.addEventListener('submit', (event) => {
  event.preventDefault()
  const url = sourceInput.value.trim()
  if (!url) return

  player?.destroy()
  setStatus('正在协商 WebRTC 连接…')
  player = new Player({
    id: 'player',
    url,
    isLive: true,
    autoplay: true,
    autoplayMuted: true,
    plugins: [WebrtcPlugin]
  })

  player.on('webrtc_connection_state', (connectionState) => {
    setStatus(`WebRTC 状态：${connectionState}`)
  })
  player.on('error', (error) => {
    setStatus(
      `播放失败：${error?.message || error?.errorMessage || '请检查地址和信令服务'}`
    )
  })
})
