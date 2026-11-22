import { AudioCodecType } from 'xgplayer-transmuxer'
import {
  WebAudioOutput,
  decodeG711A,
  decodeG711U
} from '../../src/flv/services/web-audio-output'

class FakeAudioContext {
  constructor () {
    this.currentTime = 0
    this.state = 'running'
    this.destination = {}
    this.buffers = []
    this.sources = []
    this.resumeCalls = 0
  }

  createGain () {
    return { gain: { value: 1 }, connect () {} }
  }

  createBuffer (channels, length, sampleRate) {
    const buffer = {
      channels: Array.from({ length: channels }, () => new Float32Array(length)),
      sampleRate,
      copyToChannel (data, channel) {
        this.channels[channel].set(data)
      }
    }
    this.buffers.push(buffer)
    return buffer
  }

  createBufferSource () {
    const source = {
      buffer: null,
      playbackRate: { value: 1 },
      connect () {},
      disconnect () {},
      start: (when) => {
        source.startedAt = when
      },
      stop () {},
      onended: null
    }
    this.sources.push(source)
    return source
  }

  resume () {
    this.resumeCalls += 1
    this.state = 'running'
    return Promise.resolve()
  }

  suspend () {
    this.state = 'suspended'
    return Promise.resolve()
  }

  close () {
    this.state = 'closed'
    return Promise.resolve()
  }
}

class FakeMedia {
  constructor () {
    this.currentTime = 0
    this.muted = false
    this.volume = 1
    this.playbackRate = 1
    this.listeners = {}
  }

  addEventListener (type, listener) {
    this.listeners[type] = listener
  }

  removeEventListener (type) {
    delete this.listeners[type]
  }
}

function g711Track (codecType, bytes = [0, 1, 2, 3]) {
  return {
    codecType,
    sampleRate: 8000,
    channelCount: 1,
    samples: [{ pts: 0, data: new Uint8Array(bytes) }]
  }
}

describe('G.711 decoding', () => {
  test('expands A-law and mu-law silence correctly', () => {
    expect(decodeG711A(0xd5)).toBe(8)
    expect(decodeG711A(0x55)).toBe(-8)
    expect(decodeG711U(0xff)).toBe(0)
    expect(decodeG711U(0x7f)).toBe(0)
  })

  test('schedules G.711A directly through WebAudio', async () => {
    const context = new FakeAudioContext()
    const media = new FakeMedia()
    const output = new WebAudioOutput(media, {}, {
      AudioContext: function AudioContext () {
        return context
      }
    })
    const track = g711Track(AudioCodecType.G711PCMA)

    expect(output.canDecode(track)).toBe(true)
    await expect(output.append(track)).resolves.toBe(true)
    expect(context.buffers).toHaveLength(1)
    expect(context.buffers[0].sampleRate).toBe(8000)
    expect(context.buffers[0].channels[0]).toHaveLength(4)
    expect(context.sources).toHaveLength(1)
    expect(context.sources[0].startedAt).toBeGreaterThan(0)
    await output.destroy()
  })

  test('deinterleaves stereo G.711U into left and right channels', async () => {
    const context = new FakeAudioContext()
    const media = new FakeMedia()
    const output = new WebAudioOutput(media, {}, {
      AudioContext: function AudioContext () {
        return context
      }
    })
    const track = g711Track(AudioCodecType.G711PCMU, [0xff, 0x7f, 0xff, 0x7f])
    track.channelCount = 2

    await expect(output.append(track)).resolves.toBe(true)
    expect(context.buffers[0].channels).toHaveLength(2)
    expect(context.buffers[0].channels[0]).toHaveLength(2)
    expect(Array.from(context.buffers[0].channels[0])).toEqual([0, 0])
    expect(Array.from(context.buffers[0].channels[1])).toEqual([0, 0])
    await output.destroy()
  })

  test('updates scheduled audio when the element playback rate changes', async () => {
    const context = new FakeAudioContext()
    const media = new FakeMedia()
    const output = new WebAudioOutput(media, {}, {
      AudioContext: function AudioContext () {
        return context
      }
    })
    await output.append(g711Track(AudioCodecType.G711PCMA))

    media.playbackRate = 1.25
    media.listeners.ratechange()

    expect(context.sources[0].playbackRate.value).toBe(1.25)
    expect(context.sources[0].startedAt).toBeGreaterThan(0)
    await output.destroy()
  })

  test('queues audio while paused and resumes it from the play event', async () => {
    const context = new FakeAudioContext()
    context.state = 'suspended'
    const media = new FakeMedia()
    media.paused = true
    const output = new WebAudioOutput(media, {}, {
      AudioContext: function AudioContext () {
        return context
      }
    })

    await output.append(g711Track(AudioCodecType.G711PCMA))
    expect(context.sources).toHaveLength(1)
    expect(context.resumeCalls).toBe(0)

    media.paused = false
    media.listeners.play()
    expect(context.resumeCalls).toBe(1)
    await output.destroy()
  })

  test('reschedules retained PCM at the current media time after unmuting', async () => {
    const context = new FakeAudioContext()
    context.state = 'suspended'
    const media = new FakeMedia()
    media.paused = true
    media.muted = true
    const output = new WebAudioOutput(media, {}, {
      AudioContext: function AudioContext () {
        return context
      }
    })
    const track = g711Track(AudioCodecType.G711PCMA)
    track.samples = [0, 160, 320, 480, 640].map((pts) => ({
      pts,
      data: new Uint8Array([0, 1, 2, 3])
    }))
    await output.append(track)
    expect(output._sources.size).toBe(5)

    media.currentTime = 0.32
    media.paused = false
    media.muted = false
    media.listeners.volumechange()

    expect(output._sources.size).toBe(3)
    expect(context.resumeCalls).toBe(1)
    await output.destroy()
  })
})

describe('AAC WebAudio decoding', () => {
  test('configures WebCodecs and schedules decoded PCM', async () => {
    const context = new FakeAudioContext()
    const media = new FakeMedia()
    const chunks = []
    let decoderConfig

    class FakeAudioDecoder {
      static async isConfigSupported (config) {
        return {
          supported:
            config.codec === 'mp4a.40.2' &&
            Array.from(new Uint8Array(config.description)).join(',') === '17,136'
        }
      }

      constructor (callbacks) {
        this.callbacks = callbacks
        this.state = 'unconfigured'
        this.decodeQueueSize = 0
      }

      configure (config) {
        decoderConfig = config
        this.state = 'configured'
      }

      decode (chunk) {
        chunks.push(chunk)
        const pcm = new Float32Array([0.25, -0.25])
        this.callbacks.output({
          numberOfChannels: 1,
          numberOfFrames: 2,
          sampleRate: 8000,
          timestamp: 128000,
          copyTo: (target, options) => {
            expect(options).toEqual({ planeIndex: 0, format: 'f32-planar' })
            target.set(pcm)
          },
          close: () => {}
        })
      }
    }

    class FakeEncodedAudioChunk {
      constructor (init) {
        this.init = init
      }
    }

    const output = new WebAudioOutput(media, {}, {
      AudioContext: function AudioContext () {
        return context
      },
      AudioDecoder: FakeAudioDecoder,
      EncodedAudioChunk: FakeEncodedAudioChunk
    })
    const track = {
      codecType: AudioCodecType.AAC,
      codec: 'mp4a.40.5',
      sampleRate: 8000,
      channelCount: 1,
      config: [0x2b, 0x11, 0x88, 0],
      decoderCodec: 'mp4a.40.2',
      decoderConfig: [0x11, 0x88],
      samples: [
        {
          pts: 128,
          duration: 1024,
          data: new Uint8Array([1, 2, 3])
        }
      ]
    }

    await expect(output.append(track)).resolves.toBe(true)
    expect(decoderConfig.codec).toBe('mp4a.40.2')
    expect(decoderConfig.sampleRate).toBe(8000)
    expect(decoderConfig.numberOfChannels).toBe(1)
    expect(Array.from(new Uint8Array(decoderConfig.description))).toEqual([0x11, 0x88])
    expect(chunks).toHaveLength(1)
    expect(chunks[0].init.timestamp).toBe(128000)
    expect(context.buffers).toHaveLength(1)
    expect(Array.from(context.buffers[0].channels[0])).toEqual([0.25, -0.25])
    await output.destroy()
  })
})
