import { ExpGolomb, getAvcCodec } from '../utils'
import { NALu } from './nalu'

export class AVC {
  static parseAVCDecoderConfigurationRecord(data) {
    if (!data || data.length < 7 || data[0] !== 1) return
    const nalUnitSize = (data[4] & 3) + 1

    let spsParsed
    const spsArr = []
    const ppsArr = []

    let offset = 6
    const spsCount = data[5] & 0x1f
    if (!spsCount) return
    let spsSize
    for (let i = 0; i < spsCount; i++) {
      if (offset + 2 > data.length) return
      spsSize = (data[offset] << 8) | data[offset + 1]
      offset += 2
      if (!spsSize) continue
      if (offset + spsSize > data.length) return

      const sps = data.subarray(offset, offset + spsSize)
      if (!AVC._isNalUnit(sps, 7)) return
      offset += spsSize
      spsArr.push(sps)

      if (!spsParsed) {
        try {
          spsParsed = AVC.parseSPS(NALu.removeEPB(sps))
        } catch (_error) {
          // Some recorders emit a truncated/repeated AVCDecoderConfiguration
          // in-band. Keep the raw SPS for the software decoder and continue
          // parsing PPS/other parameter sets instead of aborting the stream.
          spsParsed = undefined
        }
      }
    }

    if (offset >= data.length) return
    const ppsCount = data[offset]
    offset++
    if (!ppsCount) return
    let ppsSize
    for (let i = 0; i < ppsCount; i++) {
      if (offset + 2 > data.length) return
      ppsSize = (data[offset] << 8) | data[offset + 1]
      offset += 2
      if (!ppsSize) continue
      if (offset + ppsSize > data.length) return
      const pps = data.subarray(offset, offset + ppsSize)
      if (!AVC._isNalUnit(pps, 8)) return
      ppsArr.push(pps)
      offset += ppsSize
    }

    // High-profile records may append a sequence-parameter-set extension.
    // Validate and consume it so trailing VCL data is not silently accepted as
    // a parameter set. Some encoders repeat an AVC sequence header with the
    // following IDR payload still attached; treating that as configuration is
    // what used to force a decoder restart in the middle of every GOP.
    if (offset < data.length) {
      if (!AVC._hasConfigurationExtension(data[1])) return
      if (offset + 4 > data.length) return
      const extCount = data[offset + 3]
      offset += 4
      for (let i = 0; i < extCount; i++) {
        if (offset + 2 > data.length) return
        const extSize = (data[offset] << 8) | data[offset + 1]
        offset += 2
        if (!extSize || offset + extSize > data.length) return
        offset += extSize
      }
    }
    if (offset !== data.length) return

    return {
      sps: spsParsed,
      spsArr,
      ppsArr,
      nalUnitSize
    }
  }

  /** @param {Uint8Array} unit @param {number} type */
  static _isNalUnit(unit, type) {
    return !!(
      unit &&
      unit.byteLength > 1 &&
      (unit[0] & 0x80) === 0 &&
      (unit[0] & 0x1f) === type
    )
  }

  /** @param {number} profileIdc */
  static _hasConfigurationExtension(profileIdc) {
    return [44, 83, 86, 100, 110, 118, 122, 128, 134, 135, 138, 139, 144, 244].includes(
      profileIdc
    )
  }

  static parseSPS(unit) {
    const eg = new ExpGolomb(unit)
    eg.readUByte()

    const profileIdc = eg.readUByte()
    const profileCompatibility = eg.readUByte()
    const levelIdc = eg.readUByte()
    eg.skipUEG()

    let chromaFormat = 420
    if (
      profileIdc === 100 ||
      profileIdc === 110 ||
      profileIdc === 122 ||
      profileIdc === 244 ||
      profileIdc === 44 ||
      profileIdc === 83 ||
      profileIdc === 86 ||
      profileIdc === 118 ||
      profileIdc === 128 ||
      profileIdc === 138 ||
      profileIdc === 144
    ) {
      const chromaFormatIdc = eg.readUEG()
      if (chromaFormatIdc <= 3) chromaFormat = [0, 420, 422, 444][chromaFormatIdc]
      if (chromaFormatIdc === 3) eg.skipBits(1)
      eg.skipUEG()
      eg.skipUEG()
      eg.skipBits(1)
      if (eg.readBool()) {
        const scalingListCount = chromaFormatIdc !== 3 ? 8 : 12
        for (let i = 0; i < scalingListCount; i++) {
          if (eg.readBool()) {
            if (i < 6) {
              eg.skipScalingList(16)
            } else {
              eg.skipScalingList(64)
            }
          }
        }
      }
    }

    eg.skipUEG()
    const picOrderCntType = eg.readUEG()
    if (picOrderCntType === 0) {
      eg.readUEG()
    } else if (picOrderCntType === 1) {
      eg.skipBits(1)
      eg.skipUEG()
      eg.skipUEG()
      const numRefFramesInPicOrderCntCycle = eg.readUEG()
      for (let i = 0; i < numRefFramesInPicOrderCntCycle; i++) {
        eg.skipUEG()
      }
    }

    eg.skipUEG()
    eg.skipBits(1)
    const picWidthInMbsMinus1 = eg.readUEG()
    const picHeightInMapUnitsMinus1 = eg.readUEG()
    const frameMbsOnlyFlag = eg.readBits(1)
    if (frameMbsOnlyFlag === 0) eg.skipBits(1)
    eg.skipBits(1)

    let frameCropLeftOffset = 0
    let frameCropRightOffset = 0
    let frameCropTopOffset = 0
    let frameCropBottomOffset = 0

    if (eg.readBool()) {
      frameCropLeftOffset = eg.readUEG()
      frameCropRightOffset = eg.readUEG()
      frameCropTopOffset = eg.readUEG()
      frameCropBottomOffset = eg.readUEG()
    }

    let sarRatio
    let fixedFrame
    let fpsNum
    let fpsDen
    let fps
    if (eg.readBool()) {
      if (eg.readBool()) {
        const aspectRatioIdc = eg.readUByte()
        switch (aspectRatioIdc) {
          case 1:
            sarRatio = [1, 1]
            break
          case 2:
            sarRatio = [12, 11]
            break
          case 3:
            sarRatio = [10, 11]
            break
          case 4:
            sarRatio = [16, 11]
            break
          case 5:
            sarRatio = [40, 33]
            break
          case 6:
            sarRatio = [24, 11]
            break
          case 7:
            sarRatio = [20, 11]
            break
          case 8:
            sarRatio = [32, 11]
            break
          case 9:
            sarRatio = [80, 33]
            break
          case 10:
            sarRatio = [18, 11]
            break
          case 11:
            sarRatio = [15, 11]
            break
          case 12:
            sarRatio = [64, 33]
            break
          case 13:
            sarRatio = [160, 99]
            break
          case 14:
            sarRatio = [4, 3]
            break
          case 15:
            sarRatio = [3, 2]
            break
          case 16:
            sarRatio = [2, 1]
            break
          case 255: {
            sarRatio = [
              (eg.readUByte() << 8) | eg.readUByte(),
              (eg.readUByte() << 8) | eg.readUByte()
            ]
            break
          }
          default:
        }
      }

      if (eg.readBool()) eg.readBool()

      if (eg.readBool()) {
        eg.readBits(4)
        if (eg.readBool()) eg.readBits(24)
      }

      if (eg.readBool()) {
        eg.readUEG()
        eg.readUEG()
      }

      if (eg.readBool()) {
        const numUnitsInTick = eg.readBits(32)
        const timeScale = eg.readBits(32)
        fixedFrame = eg.readBool()

        fpsNum = timeScale
        fpsDen = numUnitsInTick * 2
        fps = fpsNum / fpsDen
      }
    }

    const width = Math.ceil(
      (picWidthInMbsMinus1 + 1) * 16 - 2 * (frameCropLeftOffset + frameCropRightOffset)
    )
    const height =
      (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 -
      (frameMbsOnlyFlag ? 2 : 4) * (frameCropTopOffset + frameCropBottomOffset)
    if (!(width > 0 && height > 0) || width > 16384 || height > 16384) {
      return undefined
    }

    return {
      codec: getAvcCodec(unit.subarray(1, 4)),
      profileIdc,
      profileCompatibility,
      levelIdc,
      chromaFormat,
      width,
      height,
      sarRatio,
      fpsNum,
      fpsDen,
      fps,
      fixedFrame
    }
  }
}
