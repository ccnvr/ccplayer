import {
  AAC_SAMPLES_PER_FRAME,
  createSilentClockTrack,
  fillSilentClock
} from '../../src/flv/services/silent-clock'

describe('silent video clock', () => {
  test('creates a supported AAC clock track', () => {
    const track = createSilentClockTrack()

    expect(track.codec).toMatch(/^mp4a\.40\./)
    expect(track.sampleRate).toBe(48000)
    expect(track.channelCount).toBe(2)
    expect(track.samples).toHaveLength(0)
  })

  test('fills contiguous AAC frames through the requested target', () => {
    const track = createSilentClockTrack()
    const next = fillSilentClock(track, 0, 96000)

    expect(next).toBeGreaterThanOrEqual(96000)
    expect(track.samples.length).toBeGreaterThan(0)
    expect(track.samples[0].pts).toBe(0)
    expect(track.samples[1].pts).toBe(AAC_SAMPLES_PER_FRAME)
    expect(track.samples[0].duration).toBe(AAC_SAMPLES_PER_FRAME)
    expect(track.samples.at(-1).pts + AAC_SAMPLES_PER_FRAME).toBe(next)
  })
})
