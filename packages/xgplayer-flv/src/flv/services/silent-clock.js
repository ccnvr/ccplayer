import { AAC, AudioSample, AudioTrack } from 'xgplayer-transmuxer'

export const SILENT_CLOCK_SAMPLE_RATE = 48000
export const AAC_SAMPLES_PER_FRAME = 1024
const MAX_CLOCK_CHASE_SECONDS = 10

/**
 * Minimal AAC-LC track used only as the media element's clock when real audio
 * is decoded by WebAudio. Keeping this track in MSE also keeps native
 * `currentTime`, `buffered`, pause and seek behaviour.
 */
export function createSilentClockTrack() {
  const sampleRate = SILENT_CLOCK_SAMPLE_RATE
  const channelCount = 2
  const samplingIndex = AAC.getRateIndexByRate(sampleRate)
  const { config, codec } = AAC._getConfig(samplingIndex, channelCount, 2)
  const track = new AudioTrack()
  track.id = 2
  track.codec = codec
  track.sampleRate = sampleRate
  track.channelCount = channelCount
  track.sampleRateIndex = samplingIndex
  track.objectType = 2
  track.timescale = sampleRate
  track.config = config
  track.present = true
  track.samples = []
  return track
}

/**
 * Fill one contiguous block of the silent clock.
 *
 * @param {AudioTrack} track
 * @param {number} nextPts first tick to produce
 * @param {number} targetPts required end tick
 * @returns {number} next tick after the generated samples
 */
export function fillSilentClock(track, nextPts, targetPts) {
  if (!track) return nextPts
  const frame = AAC.getSilentFrame(track.codec, track.channelCount)
  if (!frame) return nextPts
  let pts = Math.max(0, Math.round(nextPts))
  const maxPts = pts + Math.round(MAX_CLOCK_CHASE_SECONDS * track.timescale)
  const end = Math.min(Math.round(targetPts), maxPts)
  while (pts < end) {
    track.samples.push(new AudioSample(pts, frame, AAC_SAMPLES_PER_FRAME))
    pts += AAC_SAMPLES_PER_FRAME
  }
  return pts
}
