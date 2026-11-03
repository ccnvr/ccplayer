import { HEVC } from '../../src/codec'

describe('HEVCDecoderConfigurationRecord validation', () => {
  test('rejects truncated configuration records', () => {
    const data = new Uint8Array([
      1, 1, 96, 0, 0, 0, 176, 0, 0, 0, 0, 0, 90, 240, 0, 252, 253, 248, 248, 0, 0, 15,
      3, 160, 0, 1, 0, 24,
      64, 1, 12
    ])

    expect(HEVC.parseHEVCDecoderConfigurationRecord(data)).toBeUndefined()
  })

  test('rejects parameter sets with an invalid NAL header', () => {
    const vps = [0xc0, 1, 12, 1]
    const data = new Uint8Array([
      1, 1, 96, 0, 0, 0, 176, 0, 0, 0, 0, 0, 90, 240, 0, 252, 253, 248, 248, 0, 0, 15,
      1, 32, 0, 1, 0, vps.length,
      ...vps
    ])

    expect(HEVC.parseHEVCDecoderConfigurationRecord(data)).toBeUndefined()
  })
})
