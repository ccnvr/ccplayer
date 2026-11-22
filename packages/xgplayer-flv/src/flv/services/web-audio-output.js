import { AudioCodecType } from 'xgplayer-transmuxer'

const DEFAULT_SCHEDULE_LEAD = 0.12
const MAX_DECODE_QUEUE = 32

function getAudioContext(options, deps) {
  return (
    deps.AudioContext ||
    options.audioContext ||
    (typeof globalThis !== 'undefined' && globalThis.AudioContext) ||
    (typeof globalThis !== 'undefined' && globalThis.webkitAudioContext) ||
    null
  )
}

function getAudioDecoder(options, deps) {
  return (
    deps.AudioDecoder ||
    options.audioDecoder ||
    (typeof globalThis !== 'undefined' && globalThis.AudioDecoder) ||
    null
  )
}

function getEncodedAudioChunk(deps) {
  return (
    deps.EncodedAudioChunk ||
    (typeof globalThis !== 'undefined' && globalThis.EncodedAudioChunk) ||
    null
  )
}

/** Decode one 8-bit G.711 A-law sample to signed 16-bit PCM. */
export function decodeG711A(value) {
  const a = value ^ 0x55
  let t = (a & 0x0f) << 4
  const segment = (a & 0x70) >> 4
  if (segment === 0) t += 8
  else if (segment === 1) t += 0x108
  else {
    t += 0x108
    t <<= segment - 1
  }
  return (a & 0x80) !== 0 ? t : -t
}

/** Decode one 8-bit G.711 mu-law sample to signed 16-bit PCM. */
export function decodeG711U(value) {
  const u = ~value & 0xff
  let t = ((u & 0x0f) << 3) + 0x84
  t <<= (u & 0x70) >> 4
  return (u & 0x80) !== 0 ? 0x84 - t : t - 0x84
}

function isAac(track) {
  return track?.codecType === AudioCodecType.AAC
}

function isG711(track) {
  return (
    track?.codecType === AudioCodecType.G711PCMA ||
    track?.codecType === AudioCodecType.G711PCMU
  )
}

/**
 * Live audio output that is independent from MediaSource.
 *
 * The video still uses the browser's MSE pipeline. This class only decodes and
 * schedules audio: AAC is decoded by WebCodecs and G.711 is expanded to PCM
 * directly. Keeping audio out of the video MediaSource lets a missing or badly
 * timestamped audio packet pause sound without pausing the video playhead.
 */
export class WebAudioOutput {
  /**
   * @param {HTMLMediaElement} media
   * @param {object} [options]
   * @param {object} [deps]
   */
  constructor(media, options = {}, deps = {}) {
    this._media = media
    this._options = options
    this._deps = deps
    this._Context = getAudioContext(options, deps)
    this._AudioDecoder = getAudioDecoder(options, deps)
    this._EncodedAudioChunk = getEncodedAudioChunk(deps)
    this._context = null
    this._gain = null
    this._decoder = null
    this._decoderConfig = ''
    this._decoderError = null
    this._sources = new Set()
    this._timelineOffset = 0
    this._anchorMediaTime = null
    this._anchorContextTime = null
    this._lastMediaTime = null
    this._destroyed = false

    this._onPlay = () => {
      this._resyncScheduleToMedia()
      if (!this._media?.muted) this._resume()
    }
    this._onPause = () => this._suspend()
    this._onSeeking = () => this._resyncScheduleToMedia(true)
    this._onRateChange = () => this._syncPlaybackRate()
    this._onVolumeChange = () => {
      this._syncGain()
      if (!this._media?.muted && !this._media?.paused) {
        this._resyncScheduleToMedia()
        this._resume()
      }
    }

    media?.addEventListener?.('play', this._onPlay)
    media?.addEventListener?.('pause', this._onPause)
    media?.addEventListener?.('seeking', this._onSeeking)
    media?.addEventListener?.('ratechange', this._onRateChange)
    media?.addEventListener?.('volumechange', this._onVolumeChange)
  }

  get lastError() {
    return this._decoderError
  }

  get audioContext() {
    return this._context
  }

  /**
   * @param {{codecType?: string}} track
   * @returns {boolean}
   */
  canDecode(track) {
    if (!this._Context) return false
    if (isG711(track)) return true
    return !!(isAac(track) && this._AudioDecoder && this._EncodedAudioChunk)
  }

  /** Media seconds minus container seconds. */
  setTimeline(offset) {
    const value = Math.abs(offset || 0) < 0.001 ? 0 : offset
    if (value === this._timelineOffset) return
    this._timelineOffset = value
    this._resetSchedule()
  }

  _ensureContext() {
    if (this._context || !this._Context || this._destroyed) return this._context
    try {
      this._context = new this._Context({ latencyHint: 'interactive' })
      this._gain = this._context.createGain()
      this._gain.connect(this._context.destination)
      this._syncGain()
    } catch (error) {
      this._decoderError = error
    }
    return this._context
  }

  _syncGain() {
    if (!this._gain || !this._media) return
    const volume = Number.isFinite(this._media.volume) ? this._media.volume : 1
    this._gain.gain.value = this._media.muted ? 0 : Math.max(0, Math.min(1, volume))
  }

  _syncPlaybackRate() {
    const rate = Math.max(0.1, this._media?.playbackRate || 1)
    for (const entry of this._sources) {
      entry.source.playbackRate.value = rate
    }
    if (this._context && this._lastMediaTime !== null) {
      this._anchorMediaTime = this._lastMediaTime
      this._anchorContextTime = this._context.currentTime + DEFAULT_SCHEDULE_LEAD
    }
  }

  _resume() {
    const context = this._ensureContext()
    if (context?.state === 'suspended') {
      Promise.resolve(context.resume()).catch(() => {})
    }
  }

  _suspend() {
    if (this._context?.state === 'running') {
      Promise.resolve(this._context.suspend()).catch(() => {})
    }
  }

  async _ensureDecoder(track) {
    if (!isAac(track)) return
    const codec = track.decoderCodec || track.codec
    const description = track.decoderConfig?.length ? track.decoderConfig : track.config
    this._log('AAC decoder setup', codec, track.sampleRate, track.channelCount)
    const key = [
      codec,
      track.sampleRate,
      track.channelCount,
      description?.join?.(',') || ''
    ].join('|')
    if (this._decoder && this._decoderConfig === key) return
    this._closeDecoder()

    const config = {
      codec,
      sampleRate: track.sampleRate,
      numberOfChannels: track.channelCount
    }
    if (description?.length) {
      config.description = Uint8Array.from(description).buffer
    }
    if (typeof this._AudioDecoder.isConfigSupported === 'function') {
      const result = await this._AudioDecoder.isConfigSupported(config)
      this._log('AAC config support', result)
      if (!result?.supported) {
        throw new Error(`AAC audio/WebCodecs unsupported: ${codec}`)
      }
    }
    this._decoder = new this._AudioDecoder({
      output: (data) => this._onAudioData(data),
      error: (error) => {
        this._decoderError = error
      }
    })
    this._decoder.configure(config)
    this._decoderConfig = key
    this._log('AAC decoder configured')
  }

  _log(...args) {
    if (this._options.openLog) console.log('[xgplayer-flv] WebAudio', ...args)
  }

  _onAudioData(data) {
    if (this._destroyed) {
      data.close()
      return
    }
    try {
      const channelCount = Math.max(1, data.numberOfChannels || 1)
      const frameCount = data.numberOfFrames || 0
      if (!frameCount) return
      const channels = []
      for (let channel = 0; channel < channelCount; channel += 1) {
        const output = new Float32Array(frameCount)
        data.copyTo(output, { planeIndex: channel, format: 'f32-planar' })
        channels.push(output)
      }
      this._scheduleChannels(channels, data.sampleRate, data.timestamp / 1_000_000)
    } finally {
      data.close()
    }
  }

  _scheduleChannels(channels, sampleRate, mediaTime) {
    const context = this._ensureContext()
    if (!context || !channels.length || this._destroyed) return
    if (context.state === 'suspended' && !this._media?.paused && !this._media?.muted) {
      Promise.resolve(context.resume()).catch(() => {})
    }

    const sampleCount = channels[0].length
    if (!sampleCount || !(sampleRate > 0)) return
    const buffer = context.createBuffer(channels.length, sampleCount, sampleRate)
    for (let channel = 0; channel < channels.length; channel += 1) {
      buffer.copyToChannel(channels[channel], channel)
    }

    this._startBuffer(buffer, mediaTime)
  }

  _startBuffer(buffer, mediaTime) {
    const context = this._context
    if (!context) return
    const when = this._contextTimeFor(mediaTime)
    if (when === null) return
    const source = context.createBufferSource()
    source.buffer = buffer
    source.playbackRate.value = Math.max(0.1, this._media?.playbackRate || 1)
    source.connect(this._gain)
    const entry = { source, buffer, mediaTime }
    this._sources.add(entry)
    source.onended = () => {
      this._sources.delete(entry)
      try {
        source.disconnect()
      } catch (_error) {
        // already disconnected
      }
    }
    source.start(when)
  }

  _contextTimeFor(mediaTime) {
    const context = this._context
    if (!context) return null
    const now = context.currentTime
    const rate = Math.max(0.1, this._media?.playbackRate || 1)
    if (
      this._anchorMediaTime === null ||
      this._lastMediaTime === null ||
      mediaTime < this._lastMediaTime - 0.25 ||
      mediaTime - this._lastMediaTime > 5
    ) {
      this._anchorMediaTime = mediaTime
      this._anchorContextTime = now + DEFAULT_SCHEDULE_LEAD
    }
    this._lastMediaTime = mediaTime
    const when = this._anchorContextTime + (mediaTime - this._anchorMediaTime) / rate
    if (when < now - 0.05) return null
    return Math.max(now + 0.005, when)
  }

  _scheduleG711(track, sample) {
    const bytes = sample?.data
    if (!bytes?.length || !track.sampleRate) return
    const channelCount = Math.max(1, track.channelCount || 1)
    const frameCount = Math.floor(bytes.length / channelCount)
    if (!frameCount) return
    const channels = Array.from(
      { length: channelCount },
      () => new Float32Array(frameCount)
    )
    const decode = track.codecType === AudioCodecType.G711PCMA ? decodeG711A : decodeG711U
    for (let frame = 0; frame < frameCount; frame += 1) {
      const offset = frame * channelCount
      for (let channel = 0; channel < channelCount; channel += 1) {
        channels[channel][frame] = decode(bytes[offset + channel]) / 32768
      }
    }
    this._scheduleChannels(
      channels,
      track.sampleRate,
      sample.pts / 1000 + this._timelineOffset
    )
  }

  async append(track) {
    if (this._destroyed || !track || !this.canDecode(track)) return false
    if (!track.samples?.length) return true
    if (isG711(track)) {
      this._log('schedule G.711', track.codecType, track.samples.length)
      for (const sample of track.samples) this._scheduleG711(track, sample)
      return true
    }

    try {
      this._log('AAC append begin')
      await this._ensureDecoder(track)
      this._log('AAC append configured')
      if (!this._decoder || this._decoder.state === 'closed') return false
      for (const sample of track.samples) {
        if (!sample?.data?.byteLength) continue
        if (this._decoder.decodeQueueSize > MAX_DECODE_QUEUE) {
          await this._decoder.flush()
        }
        const duration = Math.round(
          ((sample.duration || 1024) / track.sampleRate) * 1_000_000
        )
        this._decoder.decode(
          new this._EncodedAudioChunk({
            type: 'key',
            timestamp: Math.round(sample.pts * 1000),
            duration,
            data: sample.data
          })
        )
      }
      this._log('AAC chunks queued', track.samples.length)
      return true
    } catch (error) {
      this._decoderError = error
      if (this._options.openLog) {
        console.warn('[xgplayer-flv] WebAudio AAC decode failed', error)
      }
      return false
    }
  }

  _resetSchedule() {
    this._anchorMediaTime = null
    this._anchorContextTime = null
    this._lastMediaTime = null
    for (const entry of this._sources) {
      try {
        entry.source.stop()
      } catch (_error) {
        // already stopped
      }
    }
    this._sources.clear()
  }

  /**
   * Rebuild the pending schedule around the media element's current position.
   *
   * Audio may be decoded while autoplay is blocked, muted or paused. Resuming
   * the context without moving the schedule would replay those frames from the
   * old position and leave sound behind the picture. AudioBufferSourceNode is
   * one-shot, so recreate the sources from the retained PCM buffers.
   */
  _resyncScheduleToMedia(force = false) {
    const context = this._context
    const media = this._media
    if (!context || !media || !this._sources.size) {
      this._anchorMediaTime = null
      this._anchorContextTime = null
      this._lastMediaTime = null
      return
    }

    const target = Math.max(0, Number.isFinite(media.currentTime) ? media.currentTime : 0)
    const anchor = this._anchorMediaTime
    if (!force && anchor !== null && Math.abs(target - anchor) < 0.25) return

    const pending = Array.from(this._sources)
      .filter((entry) => entry.mediaTime >= target - 0.05)
      .sort((a, b) => a.mediaTime - b.mediaTime)
    const previous = this._sources
    this._sources = new Set()
    for (const entry of previous) {
      try {
        entry.source.stop()
      } catch (_error) {
        // already stopped
      }
    }

    this._anchorMediaTime = null
    this._anchorContextTime = null
    this._lastMediaTime = null
    for (const entry of pending) this._startBuffer(entry.buffer, entry.mediaTime)
  }

  _closeDecoder() {
    if (!this._decoder) return
    try {
      if (this._decoder.state !== 'closed') this._decoder.close()
    } catch (_error) {
      // already closed
    }
    this._decoder = null
    this._decoderConfig = ''
  }

  async endOfStream() {
    if (this._decoder && this._decoder.state === 'configured') {
      try {
        await this._decoder.flush()
      } catch (_error) {
        // A flaky final decode must not block teardown.
      }
    }
  }

  evict(beforeTime) {
    for (const entry of this._sources) {
      if (entry.mediaTime < beforeTime) {
        try {
          entry.source.stop()
        } catch (_error) {
          // already stopped
        }
        this._sources.delete(entry)
      }
    }
  }

  reset() {
    this._resetSchedule()
    this._closeDecoder()
    this._decoderError = null
    this._suspend()
  }

  async destroy() {
    if (this._destroyed) return
    this._destroyed = true
    this._resetSchedule()
    this._closeDecoder()
    this._media?.removeEventListener?.('play', this._onPlay)
    this._media?.removeEventListener?.('pause', this._onPause)
    this._media?.removeEventListener?.('seeking', this._onSeeking)
    this._media?.removeEventListener?.('ratechange', this._onRateChange)
    this._media?.removeEventListener?.('volumechange', this._onVolumeChange)
    const context = this._context
    this._context = null
    this._gain = null
    if (context && context.state !== 'closed') {
      try {
        await context.close()
      } catch (_error) {
        // already closed
      }
    }
  }
}
