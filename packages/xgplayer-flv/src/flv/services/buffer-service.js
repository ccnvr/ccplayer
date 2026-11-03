import {
  Buffer,
  concatUint8Array,
  ERR,
  EVENT,
  isHevcTrack,
  Logger,
  MSE,
  MseSink,
  SinkManager,
  SinkSwitchReason,
  StreamingError,
  supportsHevcMse
} from 'xgplayer-streaming-shared'
import { AudioCodecType, FlvDemuxer, FMP4Remuxer, WarningType } from 'xgplayer-transmuxer'
import { createSilentClockTrack, fillSilentClock } from './silent-clock'
import { TRANSFER_EVENT } from './transfer-cost'
import { WebAudioOutput } from './web-audio-output'

const logger = new Logger('BufferService')

/**
 * Bind the per-player soft decode options to a sink factory without losing the
 * factory's own capabilities.
 *
 * `SinkManager` asks `canDecode` *before* it retires the MSE sink, and the
 * wrapping arrow used to drop that property, which quietly turned every codec
 * into a supported one.
 *
 * @param {(context: object) => any} factory
 * @param {object} [options] `softDecodeOptions`
 * @returns {(context: object) => any}
 */
function wrapSoftSinkFactory(factory, options) {
  const wrapper = (context) => factory({ ...context, options: options || {} })
  if (typeof factory.canDecode === 'function') {
    wrapper.canDecode = (info) => factory.canDecode(info)
  }
  return wrapper
}

/**
 * Keep the demuxed samples alive after FMP4Remuxer drains the shared tracks.
 * NAL payloads are immutable by contract, so copying the sample/unit arrays is
 * enough and avoids duplicating the bulk of an FLV chunk on every append.
 *
 * @param {object|null} track
 * @returns {object|null}
 */
function copyTrackForFallback(track) {
  if (!track) return null
  const copy = Object.assign(Object.create(Object.getPrototypeOf(track)), track)
  copy.samples = (track.samples || []).map((sample) => ({
    ...sample,
    units: Array.isArray(sample.units) ? sample.units.slice() : sample.units
  }))
  copy.warnings = (track.warnings || []).slice()
  return copy
}

function copyTrackDescription(track) {
  const copy = copyTrackForFallback(track)
  if (copy) copy.samples = []
  return copy
}

export class BufferService {
  /** @type {import('../index').Flv | null} */
  flv = null

  _demuxer = new FlvDemuxer()
  _remuxer = null
  _rawMse = null
  _sinkManager = null
  _softVideo = null
  _webAudio = null
  _webAudioActive = false
  /** Audio route is fixed for the lifetime of one stream: `webaudio` or `mse`. */
  _audioMode = null
  _clockTrack = null
  _clockPts = 0
  _clockStarted = false

  _sourceCreated = false
  _videoSourceCreated = false
  _audioSourceCreated = false

  /**
   * Codec the current stream carries, kept so the runtime soft-decode entry
   * points can be answered without a track in hand.
   * @type {{codec?: string, width?: number, height?: number}|null}
   */
  _softCodecHint = null
  /** Latest raw tracks, retained until the next append for media-error replay. */
  _fallbackTracks = null
  /** Lightweight last video description used by runtime/manual fallback. */
  _softTrackHint = null
  /** One shared switch/replay transaction, even if media and MSE both report. */
  _fallbackPromise = null
  _fallbackAppendChain = Promise.resolve()
  _replayedTracks = new WeakSet()
  /** Codec a forced soft switch was already declined for, to log it once. */
  _softDeclineCodec = ''

  _needInitSegment = true
  _discontinuity = true
  _contiguous = false

  _initSegmentId = ''

  _cachedBuffer = null

  _demuxStartTime = 0

  _opts = null

  get baseDts() {
    return this._demuxer?._fixer?._baseDts
  }

  get blobUrl() {
    if (this._sinkManager) return this._sinkManager.sink?.blobUrl
    return this._mse?.url
  }

  /** Active MSE instance, whether it is owned directly or by a sink. */
  get _mse() {
    return this._sinkManager ? this._sinkManager.mse : this._rawMse
  }

  /** Currently installed sink, only present when a soft sink factory was injected. */
  get sink() {
    return this._sinkManager?.sink || null
  }

  /** Whether pictures are produced by software decoding. */
  get isSoftDecoding() {
    return !!this._softVideo || (!!this._sinkManager && this._sinkManager.isSoft)
  }

  /**
   * @param {import('../index').Flv} flv
   * @param {Object} [softVideo]
   */
  constructor(flv, softVideo, opts = {}) {
    this.flv = flv
    this._opts = opts
    const createSoftSink =
      typeof opts.createSoftSink === 'function' ? opts.createSoftSink : null

    if (softVideo) {
      // soft decode
      this._softVideo = softVideo
    } else {
      this._remuxer = new FMP4Remuxer(this._demuxer.videoTrack, this._demuxer.audioTrack)
      if (createSoftSink) {
        this._sinkManager = new SinkManager({
          media: flv.media,
          createMseSink: () => new MseSink(flv.media, opts),
          createSoftSink: wrapSoftSinkFactory(createSoftSink, opts.softDecodeOptions),
          onFallback: (info) => this._onFallback(info)
        })
        // Built and attached up front even when software decoding is forced: the
        // switch can be declined for a codec without a software decoder, and the
        // MSE sink has to exist and be open by the first append.
        this._sinkManager.ensureMse()
        this.flv.media?.addEventListener?.('error', this._onMediaError)
      } else {
        this._rawMse = new MSE(null, {
          preferMMS:
            typeof opts.preferMMS === 'boolean'
              ? opts.preferMMS
              : !!opts.perferMMS /* perferMMS is typo, deprecated */
        })
        this._rawMse.bindMedia(flv.media)
      }
    }
  }

  isFull(mediaType = MSE.VIDEO) {
    if (this._sinkManager) return !!this._sinkManager.sink?.isFull(mediaType)
    return this._mse.isFull(mediaType)
  }

  seamlessSwitch() {
    this._needInitSegment = true
    this._discontinuity = true
    this._contiguous = true
    this._initSegmentId = ''
  }

  unContiguous(startTime) {
    this._contiguous = false
    this._demuxStartTime = startTime
  }

  async reset(reuseMse = false) {
    this._webAudio?.reset()
    this._webAudioActive = false
    this._audioMode = null
    this._clockTrack = null
    this._clockPts = 0
    this._clockStarted = false
    if (this._sinkManager) {
      await this._sinkManager.sink?.reset(reuseMse)
    } else if (this._rawMse && !reuseMse) {
      await this._rawMse.unbindMedia()
      await this._rawMse.bindMedia(this.flv.media)
    }
    this._needInitSegment = true
    this._discontinuity = true
    this._contiguous = false
    this._sourceCreated = false
    this._videoSourceCreated = false
    this._audioSourceCreated = false
    this._initSegmentId = ''
    this._softCodecHint = null
    this._softTrackHint = null
    this._fallbackTracks = null
    this._fallbackPromise = null
    this._fallbackAppendChain = Promise.resolve()
    this._replayedTracks = new WeakSet()
    this._softDeclineCodec = ''
    this.resetSeamlessSwitchStats()
  }

  resetSeamlessSwitchStats() {
    this.seamlessLoadingSwitch = null
    this.seamlessLoadingSwitching = false
    if (this._demuxer) {
      this._demuxer.seamlessLoadingSwitching = false
    }
  }

  async endOfStream() {
    await this._webAudio?.endOfStream()
    if (this._softVideo) {
      await this._softVideo.endOfStream()
    } else if (this._sinkManager && this._sinkManager.isSoft) {
      await this._sinkManager.soft.endOfStream()
    } else if (this._mse) {
      if (this._sourceCreated) {
        await this._mse.endOfStream()
        this.flv.emit(EVENT.BUFFEREOS)
      }
    }
  }

  async updateDuration(duration) {
    if (this._sinkManager) {
      // Always go through the manager, whichever sink is live. It publishes on
      // the active sink and remembers the number, so a switch that happens
      // later still gets it. Reaching for `MSE` here instead worked for forced
      // soft decoding and quietly lost the duration for `auto`: the player
      // starts on MSE, the script tag carrying the duration is parsed while MSE
      // is still active, and the soft sink installed by the first HEVC append
      // had nothing to replay.
      await this._sinkManager.updateDuration(duration)
      return
    }
    const mse = this._mse
    if (!mse) return
    logger.debug('update duration', duration)
    await mse.updateDuration(duration)
  }

  async destroy() {
    await this._webAudio?.destroy()
    this._webAudio = null
    this.flv?.media?.removeEventListener?.('error', this._onMediaError)
    if (this._sinkManager) {
      await this._sinkManager.destroy()
      this._sinkManager = null
    }
    if (this._rawMse) {
      await this._rawMse.unbindMedia()
      this._rawMse = null
    }

    this._softVideo = null
    this._demuxer = null
    this._remuxer = null
    this._softTrackHint = null
    this._fallbackTracks = null
    this._fallbackPromise = null
    this._fallbackAppendChain = Promise.resolve()
    this._replayedTracks = new WeakSet()
  }

  async appendBuffer(chunk) {
    let switchingNoReset = false
    if (this._cachedBuffer) {
      chunk = concatUint8Array(this._cachedBuffer, chunk)
      this._cachedBuffer = null
    }

    const demuxer = this._demuxer
    if (!chunk || !chunk.length || !demuxer) return

    try {
      this.flv._transferCost.start(TRANSFER_EVENT.DEMUX)
      demuxer.demuxAndFix(
        chunk,
        this.seamlessLoadingSwitching || this._discontinuity,
        this._contiguous,
        this._demuxStartTime,
        this.seamlessLoadingSwitching
      )
      this.seamlessLoadingSwitching = false
      this.flv._transferCost.end(TRANSFER_EVENT.DEMUX)
    } catch (error) {
      throw new StreamingError(ERR.DEMUX, ERR.SUB_TYPES.FLV, error)
    }
    let { videoTrack, audioTrack, metadataTrack } = demuxer

    if (this.seamlessLoadingSwitch) {
      const idx = videoTrack.samples.findIndex(
        (sample) => sample.originDts === videoTrack.lastKeyFrameDts
      )
      if (idx >= 0) {
        videoTrack.samples.splice(idx)
        await this.seamlessLoadingSwitch()
        // 切换清晰度后，删除原清晰度数据
        this.seamlessLoadingSwitch = null
        chunk = null
        switchingNoReset = true
      }
    }
    // else if (this._opts.onlyLastGop && !this._initSegmentId) {
    //   // 首次添加数据，只保留最后一个gop数据
    //   const idx = videoTrack.samples.findIndex(sample => (sample.originDts === videoTrack.lastKeyFrameDts))
    //   if (idx >= 0) {
    //     videoTrack.samples.splice(idx)
    //   }
    //   audioTrack.samples = audioTrack.samples.filter(sample => (sample.originPts >= videoTrack.lastKeyFrameDts))
    // }

    let videoExist = videoTrack.exist()
    let audioExist = audioTrack.exist()

    if (this._opts.onlyAudio) {
      videoExist = false
      videoTrack.present = false
    }

    if (this._opts.onlyVideo) {
      audioExist = false
      audioTrack.present = false
    }

    if ((!videoExist && videoTrack.present) || (!audioExist && audioTrack.present)) {
      let duration = 0
      const track = videoExist ? videoTrack : audioExist ? audioTrack : undefined
      if (track && track.samples.length) {
        duration =
          ((track.samples[track.samples.length - 1].originPts -
            track.samples[0].originPts) /
            track.timescale) *
          1000
      }
      if (duration > this._opts.analyzeDuration) {
        logger.warn(`analyze duration exceeded, ${duration}ms`, track)
        videoTrack.present = videoExist
        audioTrack.present = audioExist
        this.flv.emit(EVENT.ANALYZE_DURATION_EXCEEDED, { duration })
      } else {
        this._cachedBuffer = chunk
        return
      }
    }

    const videoType = videoTrack.type
    const audioType = audioTrack.type
    this._fireEvents(videoTrack, audioTrack, metadataTrack)
    if (!switchingNoReset) {
      this._discontinuity = false
      this._contiguous = true
      this._demuxStartTime = 0
    }

    const mse = this._mse
    const afterAppend = () => {
      if (this.flv?.emit) {
        this.flv?.emit(EVENT.APPEND_BUFFER, {})
      }
    }

    // emit demuxed track
    this.flv.emit(EVENT.DEMUXED_TRACK, { videoTrack })

    const newId = `${videoTrack.codec}/${videoTrack.width}/${videoTrack.height}/${audioTrack.codec}/${audioTrack.config}`
    if (newId !== this._initSegmentId) {
      this._needInitSegment = true
      this._initSegmentId = newId
      this._emitMetaParsedEvent(videoTrack, audioTrack)
    }

    // A soft sink may be requested up-front (`softDecode: true`) or selected
    // because the platform cannot decode this stream (`softDecode: 'auto'`).
    const fallbackTracks = this._sinkManager
      ? {
          video: videoExist ? copyTrackForFallback(videoTrack) : null,
          audio: audioExist ? copyTrackForFallback(audioTrack) : null
        }
      : null
    if (fallbackTracks?.video) {
      this._fallbackTracks = fallbackTracks
      this._softTrackHint = copyTrackDescription(videoTrack)
    } else if (fallbackTracks?.audio && this._fallbackTracks) {
      this._fallbackTracks.audio = fallbackTracks.audio
    }

    if (audioExist) {
      const routed = await this._routeAudio(videoTrack, audioTrack)
      audioTrack = routed.audioTrack
      audioExist = routed.audioExist
    }

    const softSink = await this._selectSoftSink(videoTrack, videoExist, audioTrack)
    if (softSink) {
      await softSink.append(videoTrack, audioTrack)
      afterAppend()
      return
    }

    if (this._softVideo) {
      this._softVideo.appendBuffer(videoTrack, audioTrack)
      afterAppend()
      return
    }

    if (mse) {
      const needsVideoSource = videoExist && !this._videoSourceCreated
      const needsAudioSource = audioExist && !this._audioSourceCreated
      if (!this._sourceCreated || needsVideoSource || needsAudioSource) {
        try {
          await mse.open()
          let sourceCreated = false
          if (needsVideoSource) {
            logger.log(`codec: video/mp4;codecs=${videoTrack.codec}`)
            mse.createSource(videoType, `video/mp4;codecs=${videoTrack.codec}`)
            this._videoSourceCreated = true
            sourceCreated = true
          }
          if (needsAudioSource) {
            logger.log(`codec: audio/mp4;codecs=${audioTrack.codec}`)
            mse.createSource(audioType, `audio/mp4;codecs=${audioTrack.codec}`)
            this._audioSourceCreated = true
            sourceCreated = true
          }
          if (sourceCreated) {
            this._sourceCreated = true
            this._needInitSegment = true
            this.flv.emit(EVENT.SOURCEBUFFER_CREATED)
          }
        } catch (error) {
          // The codec was rejected while creating the SourceBuffer. The tracks
          // have not been drained yet, so the same chunk can go straight to the
          // soft sink without dropping data.
          const fallback = await this._fallbackFromError(
            error,
            videoTrack,
            audioTrack,
            false
          )
          if (fallback) {
            await fallback.append(videoTrack, audioTrack)
            afterAppend()
            return
          }
          throw error
        }
      }

      let remuxResult
      try {
        // LG webos5.4系统上发现, 直播流开启low latency mode渲染的话，出首帧后需要等一段时间才触发loadeddata、canplay事件,影响首帧统计
        // low latency mode通过解析封装的fmp4中对媒体播放时长的描述判断 https://issues.chromium.org/issues/41161663
        if (this._needInitSegment && !this._opts.mseLowLatency) {
          videoTrack.duration =
            this._opts.durationForMSELowLatencyOff * videoTrack.timescale
          audioTrack.duration =
            this._opts.durationForMSELowLatencyOff * audioTrack.timescale
        }
        this.flv._transferCost.start(TRANSFER_EVENT.REMUX)
        remuxResult = this._remuxer.remux(this._needInitSegment)
        this.flv._transferCost.end(TRANSFER_EVENT.REMUX)
      } catch (error) {
        throw new StreamingError(ERR.REMUX, ERR.SUB_TYPES.FMP4, error)
      }

      if (
        this._needInitSegment &&
        !remuxResult.videoInitSegment &&
        !remuxResult.audioInitSegment
      ) {
        return
      }

      this._needInitSegment = false

      const p = []
      if (remuxResult.videoInitSegment)
        p.push(mse.append(videoType, remuxResult.videoInitSegment))
      if (remuxResult.audioInitSegment)
        p.push(mse.append(audioType, remuxResult.audioInitSegment))
      if (remuxResult.videoSegment)
        p.push(mse.append(videoType, remuxResult.videoSegment))
      if (remuxResult.audioSegment)
        p.push(mse.append(audioType, remuxResult.audioSegment))

      this.flv._transferCost.start(TRANSFER_EVENT.APPEND)

      return Promise.all(p)
        .then(() => {
          this.flv._transferCost.end(TRANSFER_EVENT.APPEND)
          afterAppend()
        })
        .catch(async (error) => {
          this.flv._transferCost.end(TRANSFER_EVENT.APPEND)
          // The remuxer drained the shared tracks. Replay the copies on the
          // soft sink and only surface the failure when neither path can play.
          const fallback = await this._fallbackFromError(
            error,
            fallbackTracks?.video,
            fallbackTracks?.audio
          )
          if (!fallback) throw error
          afterAppend()
        })
    }
  }

  async evictBuffer(bufferBehind) {
    const media = this.flv.media
    if (!this._mse || !this._demuxer || !media || !bufferBehind || bufferBehind < 0)
      return
    const currentTime = media.currentTime
    const removeEnd = currentTime - bufferBehind
    if (removeEnd <= 0) return
    const start = Buffer.start(Buffer.get(media))
    if (start + 1 >= removeEnd) return
    this._webAudio?.evict(removeEnd)
    return this._mse
      .clearBuffer(0, removeEnd)
      .then(() => this.flv.emit(EVENT.REMOVE_BUFFER, { removeEnd }))
  }

  /**
   * Choose the soft sink for the current chunk when software decoding is either
   * requested up-front (`softDecode: true`) or required because the platform
   * cannot decode HEVC (`softDecode: 'auto'`).
   *
   * The forced branch is still subject to the sink's own capability check:
   * `switchToSoft` declines (and keeps the MSE sink) for a codec the soft
   * package has no decoder for, which is what keeps `softDecode: true` on an
   * H.264 stream on the platform decoder.
   *
   * @private
   * @returns {Promise<import('xgplayer-streaming-shared').MediaSink | null>}
   */
  async _selectSoftSink(videoTrack, videoExist, audioTrack) {
    if (!this._sinkManager) return null
    const info = {
      codec: videoTrack?.codec,
      width: videoTrack?.width,
      height: videoTrack?.height
    }
    // Remembered so the runtime entry points (`player.forceSoftDecode()`) can be
    // answered without a track in hand.
    if (info.codec) {
      this._softCodecHint = info
      this._softTrackHint = copyTrackDescription(videoTrack)
    }
    if (this._opts.softDecode === true) {
      if (this._sinkManager.canSoftDecodeTrack(info)) {
        await this._sinkManager.switchToSoft(SinkSwitchReason.FORCED, info, {
          track: this._softTrackHint,
          audioTrack
        })
      } else {
        this._warnSoftDecodeUnavailable(info)
      }
    } else if (
      this._opts.softDecode === 'auto' &&
      videoExist &&
      !this._sinkManager.isSoft
    ) {
      const codec = videoTrack?.codec
      const mseSupported = isHevcTrack(videoTrack)
        ? supportsHevcMse(codec)
        : !!codec &&
          MSE.isSupported(/^video\//i.test(codec) ? codec : `video/mp4;codecs="${codec}"`)
      if (!mseSupported && this._sinkManager.canSoftDecodeTrack(info)) {
        await this._sinkManager.switchToSoft(
          SinkSwitchReason.UNSUPPORTED,
          {
            codec,
            width: videoTrack.width,
            height: videoTrack.height
          },
          { track: this._softTrackHint, audioTrack }
        )
      }
    }
    return this._sinkManager.soft
  }

  /**
   * Whether the configured soft sink could decode the given codec, or the codec
   * of the stream that is playing when nothing is passed.
   * @param {string|{codec?: string}|null} [value]
   * @returns {boolean}
   */
  canSoftDecode(value) {
    if (!this._sinkManager) return false
    const info =
      typeof value === 'string' ? { codec: value } : value || this._softCodecHint
    return this._sinkManager.canSoftDecodeTrack(info || {})
  }

  /**
   * Say once why a requested soft switch is not happening, instead of on every
   * appended chunk.
   * @private
   */
  _warnSoftDecodeUnavailable(info) {
    const codec = info?.codec || 'unknown codec'
    if (this._softDeclineCodec === codec) return
    this._softDeclineCodec = codec
    const active = this._sinkManager?.isSoft ? 'soft' : 'mse'
    logger.warn(
      `softDecode is forced but ${codec} has no software decoder, ` +
        (active === 'soft'
          ? 'the soft sink cannot be undone without a reload'
          : 'keeping native decode')
    )
    if (typeof this.flv?.emit === 'function') {
      this.flv.emit(EVENT.SOFT_DECODE_FALLBACK, {
        reason: SinkSwitchReason.FORCED,
        from: active,
        to: active,
        declined: true,
        codec: info?.codec,
        message: `${codec} has no software decoder`
      })
    }
  }

  /**
   * Switch to software decoding after a runtime decode/append failure.
   * @private
   */
  async _fallbackFromError(error, videoTrack, audioTrack = null, replay = true) {
    if (!this._sinkManager) return null
    const track = videoTrack || this._softTrackHint
    if (this._sinkManager.isSoft) {
      return this._replayOnSoft(this._sinkManager.soft, track, audioTrack, replay)
    }
    if (!this._fallbackPromise) {
      this._fallbackPromise = this._sinkManager.handleError(
        error,
        {
          codec: track?.codec || this._softCodecHint?.codec,
          width: track?.width,
          height: track?.height
        },
        {
          track,
          audioTrack: audioTrack || this._fallbackTracks?.audio
        }
      )
      this._fallbackPromise = this._fallbackPromise.finally(() => {
        this._fallbackPromise = null
      })
    }
    const fallback = await this._fallbackPromise
    await this._replayOnSoft(
      fallback,
      track,
      audioTrack || this._fallbackTracks?.audio,
      replay
    )
    if (fallback) {
      try {
        await this.flv?.media?.play?.()
      } catch (_error) {
        // Autoplay policy can still require a user gesture.
      }
    }
    return fallback
  }

  async _replayOnSoft(fallback, track, audioTrack, replay) {
    if (!fallback) return null
    const softAudioTrack = this._webAudioActive
      ? this._resetClockTrack(track)
      : audioTrack
    if (replay && track?.samples?.length && !this._replayedTracks.has(track)) {
      this._replayedTracks.add(track)
      const append = this._fallbackAppendChain.then(() =>
        fallback.append(track, softAudioTrack)
      )
      this._fallbackAppendChain = append.catch(() => {})
      await append
    }
    return fallback
  }

  _onMediaError = () => {
    const error = this.flv?.media?.error
    if (!error || !this._sinkManager || this._sinkManager.isSoft) return
    if (error.code !== 3 && error.code !== 4) return
    const failure = new Error(
      error.message ||
        (error.code === 3 ? 'MEDIA_ERR_DECODE' : 'MEDIA_ERR_SRC_NOT_SUPPORTED')
    )
    failure.name = 'MediaError'
    failure.code = error.code
    this._fallbackFromError(
      failure,
      this._fallbackTracks?.video || this._softTrackHint,
      this._fallbackTracks?.audio
    ).catch((fallbackError) => {
      logger.warn('software decode fallback failed', fallbackError)
    })
  }

  /**
   * Force software decoding from an external signal (`lowdecode` etc).
   *
   * Resolves to `null` when the sink has no decoder for the stream that is
   * playing, so a caller can tell a decline from a switch.
   *
   * @param {string} [reason]
   * @param {object} [info]
   * @returns {Promise<import('xgplayer-streaming-shared').MediaSink | null>}
   */
  fallbackToSoft(reason = SinkSwitchReason.LOWDECODE, info = {}) {
    if (!this._sinkManager || this._sinkManager.isSoft) return Promise.resolve(null)
    const withCodec = { ...(this._softCodecHint || {}), ...info }
    if (!this._sinkManager.canSoftDecodeTrack(withCodec)) {
      this._warnSoftDecodeUnavailable(withCodec)
      return Promise.resolve(null)
    }
    return this._sinkManager.switchToSoft(reason, withCodec, {
      track: this._softTrackHint,
      audioTrack: this._webAudioActive
        ? this._resetClockTrack(this._softTrackHint)
        : this._fallbackTracks?.audio || null
    })
  }

  _onFallback(info) {
    if (typeof this.flv?.emit === 'function') {
      this.flv.emit(EVENT.SOFT_DECODE_FALLBACK, info)
    }
  }

  /**
   * Live FLV defaults to independent WebAudio because camera streams commonly
   * carry sparse AAC or G.711 audio whose gaps must not gate video playback.
   * G.711 always uses it because browser MSE has no native decoder. AAC VOD
   * keeps native MSE audio unless WebAudio is explicitly requested.
   *
   * @param {object} track
   * @returns {boolean}
   */
  _canUseWebAudio(track) {
    const mode = this._opts.audioThrough || 'auto'
    if (mode === 'mse' || mode === false) return false
    const isG711 =
      track.codecType === AudioCodecType.G711PCMA ||
      track.codecType === AudioCodecType.G711PCMU
    if (mode !== 'webaudio' && mode !== true && !this.flv.isLive && !isG711) {
      return false
    }
    if (!this._webAudio) {
      this._webAudio = new WebAudioOutput(this.flv.media, this._opts)
    }
    return this._webAudio.canDecode(track)
  }

  /**
   * Decode real audio once and replace its track in the video pipeline with a
   * contiguous silent clock. Both hard MSE video and the WASM sink consume the
   * clock, so sparse AAC or G.711 can never stall video.
   *
   * @param {object} videoTrack
   * @param {object} audioTrack
   * @returns {Promise<{audioTrack: object, audioExist: boolean}>}
   */
  async _routeAudio(videoTrack, audioTrack) {
    const originalTrack = audioTrack
    if (!this._audioMode) {
      this._audioMode = this._canUseWebAudio(audioTrack) ? 'webaudio' : 'mse'
      logger.debug(`audio route: ${this._audioMode}`, audioTrack.codec)
    }
    if (this._audioMode !== 'webaudio') {
      return { audioTrack: originalTrack, audioExist: true }
    }

    this._webAudio.setTimeline(0)
    const appended = await this._webAudio.append(audioTrack)
    if (!appended && !this._webAudioActive) {
      // The first decode failed before any SourceBuffer was created, so the
      // native path can still own audio without changing codec mid-stream.
      this._audioMode = 'mse'
      this._webAudio.reset()
      logger.warn(
        'WebAudio unavailable, using native MSE audio',
        this._webAudio.lastError
      )
      return { audioTrack: originalTrack, audioExist: true }
    }
    if (!appended) {
      // Once the element owns the silent clock, changing that SourceBuffer back
      // to G.711/AAC is not portable. Keep video moving and retain the error.
      logger.warn('WebAudio decode failed; continuing with silent clock')
    }

    this._webAudioActive = true
    this._fillClock(videoTrack, originalTrack)
    if (this._clockTrack?.samples?.length) {
      this._remuxer.audioTrack = this._clockTrack
      return { audioTrack: this._clockTrack, audioExist: true }
    }
    return { audioTrack: originalTrack, audioExist: true }
  }

  /**
   * Build a fresh silent clock when a sink is installed mid-stream. The current
   * video batch is replayed there, so the new source starts at that batch.
   *
   * @param {object|null} videoTrack
   * @returns {object|null}
   */
  _resetClockTrack(videoTrack) {
    this._clockTrack = createSilentClockTrack()
    this._clockPts = 0
    this._clockStarted = false
    this._fillClock(videoTrack)
    if (!this._clockTrack.samples.length) return null
    this._remuxer.audioTrack = this._clockTrack
    return this._clockTrack
  }

  _fillClock(videoTrack, audioTrack = null) {
    const videoSamples = videoTrack?.samples
    const audioSamples = audioTrack?.samples
    let first
    let end
    if (videoSamples?.length) {
      const timescale = videoTrack.timescale || 1000
      const last = videoSamples[videoSamples.length - 1]
      first = videoSamples[0].dts / timescale
      end = (last.dts + (last.duration || 0)) / timescale
    } else if (audioSamples?.length && audioTrack.timescale > 0) {
      const last = audioSamples[audioSamples.length - 1]
      first = audioSamples[0].pts / 1000
      end = last.pts / 1000 + (last.duration || 0) / audioTrack.timescale
    } else {
      return false
    }
    if (!this._clockTrack) this._clockTrack = createSilentClockTrack()
    const rate = this._clockTrack.timescale
    if (!this._clockStarted) {
      this._clockPts = Math.max(0, Math.round(first * rate))
      this._clockStarted = true
    }
    const ahead = Number.isFinite(this._opts.silentFillAhead)
      ? this._opts.silentFillAhead
      : 0.2
    this._clockPts = fillSilentClock(
      this._clockTrack,
      this._clockPts,
      Math.round((end + ahead) * rate)
    )
    if (this._clockTrack.samples.length) {
      this._clockTrack.baseMediaDecodeTime = this._clockTrack.samples[0].pts
    }
    return this._clockTrack.samples.length > 0
  }

  _emitMetaParsedEvent(videoTrack, audioTrack) {
    if (videoTrack.exist()) {
      this.flv.emit(EVENT.METADATA_PARSED, {
        type: 'video',
        track: videoTrack,
        meta: {
          codec: videoTrack.codec,
          timescale: videoTrack.timescale,
          width: videoTrack.width,
          height: videoTrack.height,
          sarRatio: videoTrack.sarRatio,
          baseDts: videoTrack.baseDts
        }
      })
    }
    if (audioTrack.exist()) {
      this.flv.emit(EVENT.METADATA_PARSED, {
        type: 'audio',
        track: audioTrack,
        meta: {
          codec: audioTrack.codec,
          channelCount: audioTrack.channelCount,
          sampleRate: audioTrack.sampleRate,
          timescale: audioTrack.timescale,
          baseDts: audioTrack.baseDts
        }
      })
    }

    logger.debug('track parsed', videoTrack, audioTrack)
  }

  _fireEvents(videoTrack, audioTrack, metadataTrack) {
    logger.debug(
      `videoTrack samples count: ${videoTrack.samples.length}, audioTrack samples count: ${audioTrack.samples.length}`
    )

    metadataTrack.flvScriptSamples.forEach((sample) => {
      this.flv.emit(EVENT.FLV_SCRIPT_DATA, sample)
      logger.debug('flvScriptData', sample)
    })

    videoTrack.samples.forEach((sample) => {
      if (sample.keyframe) {
        this.flv.emit(EVENT.KEYFRAME, { pts: sample.originPts })
      }
    })

    videoTrack.warnings.forEach((warn) => {
      let type
      switch (warn.type) {
        case WarningType.LARGE_AV_SHIFT:
          type = EVENT.LARGE_AV_FIRST_FRAME_GAP_DETECT
          break
        case WarningType.LARGE_VIDEO_GAP:
          type = EVENT.LARGE_VIDEO_DTS_GAP_DETECT
          break
        case WarningType.LARGE_VIDEO_GAP_BETWEEN_CHUNK:
          type = EVENT.MAX_DTS_DELTA_WITH_NEXT_SEGMENT_DETECT
          break
        default:
      }

      if (type) this.flv.emit(EVENT.STREAM_EXCEPTION, { ...warn, type })
      logger.warn('video exception', warn)
    })
    audioTrack.warnings.forEach((warn) => {
      let type
      switch (warn.type) {
        case WarningType.LARGE_AUDIO_GAP:
          type = EVENT.LARGE_AUDIO_DTS_GAP_DETECT
          break
        case WarningType.AUDIO_FILLED:
          type = EVENT.AUDIO_GAP_DETECT
          break
        case WarningType.AUDIO_DROPPED:
          type = EVENT.AUDIO_OVERLAP_DETECT
          break
        default:
      }

      if (type) this.flv.emit(EVENT.STREAM_EXCEPTION, { ...warn, type })
      logger.warn('audio exception', warn)
    })

    metadataTrack.seiSamples.forEach((sei) => {
      this.flv.emit(EVENT.SEI, {
        ...sei,
        sei: {
          code: sei.data.type,
          content: sei.data.payload,
          dts: sei.pts
        }
      })
    })
  }
}
