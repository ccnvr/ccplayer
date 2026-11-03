import {
  MediaSink,
  MseSink,
  SinkKind,
  SinkManager,
  SinkSwitchReason,
  reasonFromError
} from '../src/sink'

describe('MediaSink', () => {
  test('exposes inert defaults', async () => {
    const sink = new MediaSink()
    expect(sink.kind).toBe('unknown')
    expect(sink.blobUrl).toBe(null)
    expect(sink.media).toBe(null)
    expect(sink.isOpened).toBe(false)
    expect(sink.isFull('video')).toBe(false)
    await expect(sink.endOfStream()).resolves.toBeUndefined()
    await expect(sink.reset()).resolves.toBeUndefined()
    await expect(sink.destroy()).resolves.toBeUndefined()
  })
})

describe('MseSink', () => {
  test('wraps an MSE instance without touching the DOM', () => {
    const sink = new MseSink()
    expect(sink.kind).toBe(SinkKind.MSE)
    expect(sink.mse).toBeTruthy()
    expect(sink.isOpened).toBe(false)
    // Forwarded primitives must stay safe before a media element is attached.
    expect(sink.bufferEnd('video')).toBe(0)
    expect(sink.isFull('video')).toBe(false)
  })

  test('destroy detaches and drops the MSE reference', async () => {
    const sink = new MseSink()
    await sink.destroy()
    expect(sink.mse).toBe(null)
    expect(sink.blobUrl).toBe(null)
  })
})

describe('reasonFromError', () => {
  test('classifies the common failure shapes', () => {
    expect(reasonFromError({ name: 'NotSupportedError' })).toBe(
      SinkSwitchReason.UNSUPPORTED
    )
    expect(reasonFromError({ type: 'updateError' })).toBe(
      SinkSwitchReason.APPEND_ERROR
    )
    expect(reasonFromError(new Error('MEDIA_ELEMENT_ERROR: Format error'))).toBe(
      SinkSwitchReason.MEDIA_ERROR
    )
    expect(reasonFromError({ type: 'lowdecode' })).toBe(
      SinkSwitchReason.LOWDECODE
    )
  })
})

describe('SinkManager', () => {
  const createMseSink = () => ({
    kind: SinkKind.MSE,
    mse: { name: 'mse' },
    destroy: jest.fn(async () => {})
  })

  test('starts on the MSE sink and lazily builds it', () => {
    const factory = jest.fn(createMseSink)
    const manager = new SinkManager({ createMseSink: factory })
    expect(factory).not.toHaveBeenCalled()
    expect(manager.kind).toBe(SinkKind.MSE)
    expect(manager.mse).toBe(null)

    manager.ensureMse()
    expect(factory).toHaveBeenCalledTimes(1)
    expect(manager.mse).toEqual({ name: 'mse' })
    expect(manager.isSoft).toBe(false)
  })

  test('switchToSoft installs the soft sink, retires MSE and reports the fallback', async () => {
    const mseDestroy = jest.fn(async () => {})
    const softSink = { kind: SinkKind.SOFT, destroy: jest.fn(async () => {}) }
    const createSoftSink = jest.fn(() => softSink)
    const onFallback = jest.fn()
    const manager = new SinkManager({
      createMseSink: () => ({ kind: SinkKind.MSE, mse: {}, destroy: mseDestroy }),
      createSoftSink,
      onFallback
    })
    manager.ensureMse()

    const result = await manager.switchToSoft(SinkSwitchReason.UNSUPPORTED, {
      codec: 'hev1.1.6.L120.90'
    })

    expect(result).toBe(softSink)
    expect(manager.isSoft).toBe(true)
    expect(manager.soft).toBe(softSink)
    expect(manager.mse).toBe(null)
    expect(mseDestroy).toHaveBeenCalledTimes(1)
    expect(onFallback).toHaveBeenCalledWith({
      reason: SinkSwitchReason.UNSUPPORTED,
      from: SinkKind.MSE,
      to: SinkKind.SOFT,
      codec: 'hev1.1.6.L120.90'
    })
  })

  test('switchToSoft is a no-op once already soft', async () => {
    const createSoftSink = jest.fn(() => ({ kind: SinkKind.SOFT, destroy: jest.fn() }))
    const manager = new SinkManager({
      createMseSink: createMseSink,
      createSoftSink
    })
    await manager.switchToSoft()
    await manager.switchToSoft()
    expect(createSoftSink).toHaveBeenCalledTimes(1)
  })

  test('prepares the soft decoder before retiring the working MSE sink', async () => {
    const order = []
    const previous = {
      kind: SinkKind.MSE,
      mse: {},
      destroy: jest.fn(async () => order.push('destroy-mse'))
    }
    const state = jest.fn()
    const soft = {
      kind: SinkKind.SOFT,
      setPlaybackState: state,
      prepare: jest.fn(async (track) => order.push(`prepare:${track.codec}`)),
      destroy: jest.fn()
    }
    const media = {
      currentTime: 12,
      paused: false,
      playbackRate: 1.5,
      volume: 0.4,
      muted: true
    }
    const manager = new SinkManager({
      media,
      createMseSink: () => previous,
      createSoftSink: () => soft
    })
    manager.ensureMse()
    const track = { codec: 'avc1.64001f' }

    await expect(
      manager.switchToSoft(SinkSwitchReason.APPEND_ERROR, { codec: track.codec }, { track })
    ).resolves.toBe(soft)

    expect(state).toHaveBeenCalledWith({
      currentTime: 12,
      paused: false,
      playbackRate: 1.5,
      volume: 0.4,
      muted: true
    })
    expect(order).toEqual(['prepare:avc1.64001f', 'destroy-mse'])
  })

  test('keeps MSE live when the soft decoder cannot prepare', async () => {
    const destroyMse = jest.fn()
    const destroySoft = jest.fn()
    const manager = new SinkManager({
      createMseSink: () => ({
        kind: SinkKind.MSE,
        mse: { name: 'mse' },
        destroy: destroyMse
      }),
      createSoftSink: () => ({
        kind: SinkKind.SOFT,
        prepare: async () => {
          throw new Error('wasm unavailable')
        },
        destroy: destroySoft
      })
    })
    manager.ensureMse()

    await expect(
      manager.switchToSoft(
        SinkSwitchReason.APPEND_ERROR,
        { codec: 'avc1.64001f' },
        { track: { codec: 'avc1.64001f' } }
      )
    ).rejects.toThrow('wasm unavailable')
    expect(destroyMse).not.toHaveBeenCalled()
    expect(destroySoft).toHaveBeenCalledTimes(1)
    expect(manager.isSoft).toBe(false)
    expect(manager.mse).toEqual({ name: 'mse' })
  })

  test('switchToSoft returns null when no factory is configured', async () => {
    const manager = new SinkManager({ createMseSink })
    expect(manager.canSoftDecode).toBe(false)
    await expect(manager.switchToSoft()).resolves.toBe(null)
  })

  test('declines a codec the factory cannot decode, keeping the live sink', async () => {
    const mseDestroy = jest.fn(async () => {})
    const createSoftSink = jest.fn(() => ({ kind: SinkKind.SOFT, destroy: jest.fn() }))
    createSoftSink.canDecode = (info) => /^hev1|^hvc1/.test(info?.codec || '')
    const manager = new SinkManager({
      createMseSink: () => ({ kind: SinkKind.MSE, mse: { name: 'mse' }, destroy: mseDestroy }),
      createSoftSink
    })
    manager.ensureMse()

    expect(manager.canSoftDecodeTrack({ codec: 'avc1.64001f' })).toBe(false)
    await expect(
      manager.switchToSoft(SinkSwitchReason.FORCED, { codec: 'avc1.64001f' })
    ).resolves.toBe(null)

    // The MSE sink is still the one playing: a switch cannot be undone.
    expect(createSoftSink).not.toHaveBeenCalled()
    expect(mseDestroy).not.toHaveBeenCalled()
    expect(manager.isSoft).toBe(false)
    expect(manager.mse).toEqual({ name: 'mse' })

    expect(manager.canSoftDecodeTrack({ codec: 'hev1.1.6.L120.90' })).toBe(true)
    await expect(
      manager.switchToSoft(SinkSwitchReason.FORCED, { codec: 'hev1.1.6.L120.90' })
    ).resolves.toBeTruthy()
    expect(manager.isSoft).toBe(true)
  })

  test('assumes a factory without canDecode can decode anything', async () => {
    const createSoftSink = jest.fn(() => ({ kind: SinkKind.SOFT, destroy: jest.fn() }))
    const manager = new SinkManager({ createMseSink, createSoftSink })
    expect(manager.canSoftDecodeTrack({ codec: 'avc1.64001f' })).toBe(true)
    await expect(manager.switchToSoft()).resolves.toBeTruthy()
  })

  test('a throwing capability probe does not block the switch', async () => {
    const createSoftSink = jest.fn(() => ({ kind: SinkKind.SOFT, destroy: jest.fn() }))
    createSoftSink.canDecode = () => {
      throw new Error('probe failed')
    }
    const manager = new SinkManager({ createMseSink, createSoftSink })
    expect(manager.canSoftDecodeTrack({ codec: 'avc1.64001f' })).toBe(true)
  })

  test('handleError maps the error to a switch reason', async () => {
    const softSink = { kind: SinkKind.SOFT, destroy: jest.fn() }
    const manager = new SinkManager({
      createMseSink,
      createSoftSink: () => softSink
    })
    manager.ensureMse()
    await manager.handleError({ name: 'NotSupportedError' })
    expect(manager.fallbackInfo.reason).toBe(SinkSwitchReason.UNSUPPORTED)
    expect(manager.fallbackInfo.message).toBe('NotSupportedError')
  })

  test('destroy tears down the active sink', async () => {
    const destroy = jest.fn(async () => {})
    const manager = new SinkManager({
      createMseSink: () => ({ kind: SinkKind.MSE, mse: {}, destroy })
    })
    manager.ensureMse()
    await manager.destroy()
    expect(destroy).toHaveBeenCalledTimes(1)
    expect(manager.sink).toBe(null)
  })

  // The `auto` regression: the playlist publishes the real duration while the
  // MSE sink is still live, and only the first HEVC append falls back. The soft
  // sink has to be told the number or the progress bar reads `00:00`.
  test('updateDuration publishes on the live sink and replays after a later fallback', async () => {
    const mseUpdateDuration = jest.fn(async () => {})
    const softUpdateDuration = jest.fn(async () => {})
    const manager = new SinkManager({
      createMseSink: () => ({
        kind: SinkKind.MSE,
        mse: {},
        destroy: jest.fn(),
        updateDuration: mseUpdateDuration
      }),
      createSoftSink: () => ({
        kind: SinkKind.SOFT,
        destroy: jest.fn(),
        updateDuration: softUpdateDuration
      })
    })
    manager.ensureMse()

    await manager.updateDuration(2011.97)
    expect(mseUpdateDuration).toHaveBeenCalledWith(2011.97)
    expect(softUpdateDuration).not.toHaveBeenCalled()

    await manager.switchToSoft(SinkSwitchReason.UNSUPPORTED)
    expect(softUpdateDuration).toHaveBeenCalledWith(2011.97)
    expect(manager.duration).toBe(2011.97)
  })

  test('ensureMse replays a duration published before any sink existed', async () => {
    const updateDuration = jest.fn(async () => {})
    const manager = new SinkManager({
      createMseSink: () => ({
        kind: SinkKind.MSE,
        mse: {},
        destroy: jest.fn(),
        updateDuration
      })
    })

    await manager.updateDuration(268)
    expect(updateDuration).not.toHaveBeenCalled()

    manager.ensureMse()
    expect(updateDuration).toHaveBeenCalledWith(268)
  })
})
