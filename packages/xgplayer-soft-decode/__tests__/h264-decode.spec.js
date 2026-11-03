/**
 * End-to-end H.264 decode through the same demuxer and libmedia session used
 * by the player. This guards the AVC-specific codec id, SPS/PPS extradata and
 * IDR detection rather than only exercising the HEVC backend.
 *
 * @jest-environment node
 */
import fs from 'fs'
import path from 'path'
import { FlvDemuxer } from 'xgplayer-transmuxer'
import {
  buildVideoCodecParSerialize,
  buildVideoPackets,
  createVideoDecoderSession,
  resolveWasmResource
} from 'xgplayer-soft-decode'

const FIXTURE = path.resolve(
  __dirname,
  '../../xgplayer-transmuxer/__tests__/movies/flv/h264_only.flv'
)
const CORRUPT_FIXTURE = path.resolve(
  __dirname,
  '../../../fixtures/flv/movies/gb28181-corrupt-033aef92.flv'
)

const WASM_CANDIDATES = [
  process.env.XGPLAYER_H264_WASM,
  path.resolve(__dirname, '../../../../libmedia/dist/decode/h264-simd.wasm'),
  path.resolve(__dirname, '../../../../libmedia/dist/decode/h264.wasm')
].filter(Boolean)

const wasmPath = WASM_CANDIDATES.find((candidate) => {
  try {
    return fs.statSync(candidate).isFile()
  } catch (_error) {
    return false
  }
})

const fileFetch = async () => {
  const bytes = fs.readFileSync(wasmPath)
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  }
}

const hasWasm = !!wasmPath && fs.existsSync(FIXTURE)
const describeWasm = hasWasm ? describe : describe.skip

if (!hasWasm) {
  console.warn('[xgplayer-soft-decode] no local H.264 wasm found, skipping the real decode suite')
}

describeWasm('H.264 wasm decode', () => {
  jest.setTimeout(120000)

  let track
  let packets

  beforeAll(() => {
    const file = new Uint8Array(fs.readFileSync(FIXTURE))
    const demuxer = new FlvDemuxer()
    const { videoTrack } = demuxer.demuxAndFix(file)
    track = videoTrack
    packets = buildVideoPackets(track)
  })

  test('describes the fixture as an AVC stream', () => {
    expect(track.codec).toMatch(/^avc1\./)
    expect(track.width).toBe(620)
    expect(track.height).toBe(368)
    expect(packets.length).toBeGreaterThan(200)
    expect(packets.some((packet) => packet.keyframe)).toBe(true)
  })

  test('uses the H.264 codec id and SPS/PPS extradata', () => {
    const serialized = buildVideoCodecParSerialize(track)
    expect(serialized.codecId).toBe(27)
    expect(serialized.width).toBe(620)
    expect(serialized.height).toBe(368)
    expect(serialized.flags).toBe(1)
    expect(serialized.extradata.byteLength).toBe(
      track.sps[0].byteLength + track.pps[0].byteLength + 8
    )
    expect(Array.from(serialized.extradata.slice(0, 5))).toEqual([0, 0, 0, 1, 0x67])
  })

  test('loads h264 wasm through the normal resource resolver', async () => {
    const resolved = await resolveWasmResource({
      codec: 'h264',
      decoderWasmUrl: 'local://h264-simd.wasm',
      fetchImpl: fileFetch
    })
    expect(resolved.resource).toBeTruthy()
    expect(resolved.source).toBe('local://h264-simd.wasm')
  })

  test('decodes the fixture to paintable pictures', async () => {
    const session = await createVideoDecoderSession({
      track,
      options: {
        codec: 'h264',
        decoderWasmUrl: 'local://h264-simd.wasm',
        fetchImpl: fileFetch
      }
    })
    expect(session.codec).toBe('avc')

    const decoded = []
    for (let i = 0; i < packets.length; i += 8) {
      decoded.push(...(await session.decode(packets.slice(i, i + 8))))
    }
    decoded.push(...(await session.flush()))
    await session.destroy()

    expect(decoded.length).toBeGreaterThan(200)
    for (const frame of decoded) {
      expect(frame.width).toBe(620)
      expect(frame.height).toBe(368)
      expect([0, 12]).toContain(frame.format)
      expect(frame.data).toBeInstanceOf(Uint8Array)
      expect(frame.bytes).toBeGreaterThan(0)
    }
  })

  test('returns recoverable pictures from a damaged GB28181 stream', async () => {
    if (!fs.existsSync(CORRUPT_FIXTURE)) return
    const file = new Uint8Array(fs.readFileSync(CORRUPT_FIXTURE))
    const damagedTrack = new FlvDemuxer().demuxAndFix(file).videoTrack
    const damagedPackets = buildVideoPackets(damagedTrack)
    const session = await createVideoDecoderSession({
      track: damagedTrack,
      options: {
        decoderWasmUrl: 'local://h264-simd.wasm',
        fetchImpl: fileFetch
      }
    })

    const decoded = []
    for (let i = 0; i < damagedPackets.length; i += 8) {
      decoded.push(...(await session.decode(damagedPackets.slice(i, i + 8))))
    }
    decoded.push(...(await session.flush()))
    await session.destroy()

    expect(damagedPackets.length).toBeGreaterThanOrEqual(847)
    // Before output_corrupt this stream only produced 704 pictures. Keep a
    // margin below the measured 845 so decoder patch updates can fluctuate.
    expect(decoded.length).toBeGreaterThanOrEqual(820)
  })
})
