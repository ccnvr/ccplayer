# xgplayer-soft-decode

H.264/HEVC (H.265) 的 wasm 软件解码 sink，供 `xgplayer-flv` / `xgplayer-hls` 使用。解码内核为
[libmedia](https://github.com/zhaohappy/libmedia) 1.3.1（FFmpeg 的 wasm 构建），画面渲染在覆盖
于 `<video>` 上的 canvas。

默认仍然走浏览器硬解。只有探测不到当前视频编码的 MSE 能力，或硬解在运行中报错时，才按源视频
编码切换到 `h264*.wasm` / `hevc*.wasm`，业务侧不需要写判断代码。当前音频仍由浏览器原生解码。

## 安装

```bash
yarn add xgplayer-soft-decode
```

## 使用

```js
import Player from 'xgplayer'
import 'xgplayer-flv'
import 'xgplayer-soft-decode' // import 即注册全局，之后 softDecode 默认为 'auto'

new Player({
  url: 'https://example.com/live/stream.flv',
  isLive: true,
  // 'auto' 探测和运行期失败回退（默认）/ true 强制视频软解 / false 彻底关闭
  softDecode: 'auto',
  softDecodeOptions: {
    wasmBaseUrl: '/wasm', // 指向包含 decode/ 的那一层，内网部署必须自托管
    openLog: true
  },
  onSoftDecodeFallback (info) {
    // { reason, from: 'mse', to: 'soft', codec, width, height, message }
    // 拒绝切换时：{ declined: true, from: 'mse', to: 'mse', codec, message }
    console.log('已回退软解', info.reason)
  }
})
```

UMD：

```html
<script src="xgplayer/dist/xgplayer.min.js"></script>
<script src="xgplayer-soft-decode/dist/index.min.js"></script>
<script src="xgplayer-hls/dist/xgplayer-hls.min.js"></script>
<script src="xgplayer-flv/dist/xgplayer-flv.min.js"></script>
```

脚本顺序必须是核心包 → 软解包 → hls → flv。软解包只往 `window` 注册
`SoftDecode` / `XGPlayerSoftDecode`，hls/flv 在创建插件实例时读取它。

## 回退是怎么发生的

1. 起流时读 `videoTrack.codec`。H.264/H.265 在 `MediaSource.isTypeSupported` 为否时直接切软解。
2. `softDecode: true`（强制）只对**本包有解码后端的编码**生效，也就是
   `softDecodeCodecs`（默认 `['avc', 'hevc']`）。AV1/VVC 等没有 wasm 后端的编码会保持原生
   MSE，并带 `declined: true` 走一次 `onSoftDecodeFallback`。
3. 已选中的 sink 在 addSourceBuffer、append、媒体元素解码或格式报告错误时切换。切换前会先
   加载 wasm 并打开解码器；准备失败会保留原本的 MSE Sink。
4. 切过去之后，解封装出的 Annex-B 交给 `WasmVideoDecoder` 解码，YUV 帧按音频时钟投给 canvas，
   迟到帧按 `lateFrameThreshold` 丢弃。
5. AAC 经 `FMP4Remuxer` 打成音频-only MSE 挂在同一个 `<video>` 上，`currentTime` / `duration` /
   `buffered` / seek / 倍速全部沿用原生语义，控件、进度、统计插件不受影响。
6. 纯视频流会注入一条静音 AAC 轨维持时钟，所以无音频的 FLV 也能正常播。

进入软解后不会自动切回 MSE，但 H.264 与 HEVC 之间发生编码切换时会在同一个 SoftSink 内重建
对应的 wasm 解码器。AV1/VVC 等没有软解后端的编码仍需重新载入播放源。

监控和 GB28181 代理流经常包含不完整 NALU、缺失参数集或错误参考帧。软解默认向 FFmpeg 传入
`flags=+output_corrupt`、`err_detect=ignore_err` 和 `skip_gray=false`，使可恢复的损坏画面继续进入
时间轴，而不是整帧丢失后造成周期性卡顿。调用方仍可通过 `wasmDecoderOptions` 覆盖这些 AVOption；
参数会被合并，而不是整体替换默认容错设置。

## 选项

| 选项 | 默认 | 说明 |
|------|------|------|
| `enabled` | `true` | 本 sink 的总开关 |
| `wasmBaseUrl` | libmedia CDN | 包含 `decode/h264*.wasm`、`decode/hevc*.wasm` 的基址，自托管改这里 |
| `wasmVariant` | `'auto'` | `'auto' \| 'simd' \| 'atomic' \| 'baseline' \| '64'` |
| `worker` | `'auto'` | 仅在能建出 worker 时进 worker，否则主线程解码 |
| `renderer` | `'canvas'` | 软解画面统一走 canvas |
| `maxSoftResolution` | `0` | 高于该高度不启用软解，`0` 为不限制 |
| `maxDecodeSliceMs` | `12` | 每轮事件循环允许的同步解码毫秒数，调低更跟手 |
| `maxDecodeBatch` | `8` | 每轮交给解码器的压缩包数量 |
| `maxDecodeLead` | `1` | 解码允许跑在音频时钟前面的秒数，`0` 为不限 |
| `maxFrameQueue` | `24` | 内存中保留的已解码帧数 |
| `maxQueuedBytes` | `160 MiB` | 已解码帧字节上限，`0` 为不限 |
| `maxPendingPackets` | `600` | 落后于时钟的压缩包上限，超出裁到最近关键帧 |
| `timelineJumpThreshold` | `1` | 源自身时间戳与当前映射偏差超过该秒数即重建映射（见下） |
| `softDecodeCodecs` | `['avc', 'hevc']` | 本包能软解的编码族 |
| `dropLateFrames` | `true` | 丢弃落后于音频时钟的帧 |
| `lateFrameThreshold` | `0.12` | 迟到判定阈值（秒） |
| `audioThrough` | `'mse-native'` | 音频解码方式，目前只有这一种 |
| `audioSampleRate` / `audioChannelCount` | `48000` / `2` | 合成静音轨的参数 |
| `silentFillAhead` | `0.2` | 静音轨保持在前方的秒数 |
| `canvas` | `null` | 复用外部 canvas |
| `openLog` | `false` | 打印可恢复的解码告警 |

可插拔的接缝，用于换后端或自定义加载：`loadWasm`、`fetchImpl`、`wasmBytes`、`wasmModule`、
`decoderWasmUrl`、`wasmDecoderOptions`、`decoderWorkerFactory`、`decoderWorkerUrl`、
`createDecoderSession`（整条解码会话替换）。`xgplayer-flv` / `xgplayer-hls` 一侧还支持
`softDecodeOptions.createSoftSink` 直接注入 sink。

完整定义见 `src/config.js` 与 `es/config.d.ts`。

## wasm 资源

npm 依赖里只有 JS 胶水（`@libmedia/avcodec`、`@libmedia/avutil`、`@libmedia/cheap`），wasm 二进制
不在包内，首次真正需要软解时才按需加载。查找顺序：

```text
wasmBytes > wasmModule > loadWasm > decoderWasmUrl > wasmBaseUrl 下的能力阶梯
```

能力阶梯按 `simd -> atomic -> baseline` 逐个下载并 `WebAssembly.validate`，取第一个能编译的。
每种编码需要分发 SIMD、atomic、baseline 三个二进制，共六个文件：

```text
decode/h264-simd.wasm
decode/h264-atomic.wasm
decode/h264.wasm
decode/hevc-simd.wasm
decode/hevc-atomic.wasm
decode/hevc.wasm
```

`scripts/download-wasm.sh` 与 `scripts/pack-soft-decode.js` 会复制这些文件。`wasmVariant:
'64'` 会先试当前编码的 wasm64 构建，但正式浏览器通常无法编译它，因此不随发布包分发。
默认基址：

```text
https://cdn.jsdelivr.net/gh/zhaohappy/libmedia@1.3.1/dist
```

只有当前视频编码对应的一个 wasm 会被拉取，没有音频二进制。导入本包不会产生任何网络请求。

内网 / 离线部署必须把 `wasm/decode/` 拷到自己的静态目录并设 `wasmBaseUrl`，否则回退时下载不到
二进制，切换会被拒绝并保留当前 MSE Sink。服务端需要给
`Content-Type: application/wasm`。

升级 libmedia 时，npm 依赖版本、`LIBMEDIA_WASM_VERSION` 和包内按值固定的 FFmpeg 常量要一起改。

## 运行时接口

```js
player.plugins.flv.core.isSoftDecoding   // 当前是否处于软解，hls 同理
player.plugins.flv.core.softDecodeStats  // { decoded, rendered, dropped, caughtUp, suppressed,
                                         //   resyncAbandoned, timelineJumps, queue, pending,
                                         //   resyncing, decoder, variant }
player.forceSoftDecode('自定义原因')        // 主动切软解；编码没有软解后端时 resolve(null)
player.plugins.flv.core.canSoftDecode('avc1.64001f')  // true，hls 同理
player.on('core.softdecodefallback', function (info) {})
player.root.querySelector('.xgplayer-soft-decode-canvas')
```

软解时 `<video>` 只挂音频轨，从 `video` 取像素的插件（`screenShot`、`dynamicBg`）会拿到黑帧，
需要改从上面这块 canvas 取。

## 时间轴对齐

HLS 分片带的是源 mp4 自己的 `tfdt`，元素播的是播放列表位置，两者差值（`offset`）按分片算：
视频压缩包加上它、音频 MSE 的 `timestampOffset` 设成它，所以 offset 是“每个分片一份”，不是挂在
sink 上的全局量。这样预加载提前读到下一个文件时，不会挪动当前文件已经入队的画面。

录像后端常常每个分片文件都从 0 重新计时（GB28181/NVR 的常见形态，m3u8 里表现为
`EXT-X-DISCONTINUITY`），此时旧 offset 会把音频写到负数时间：`buffered` 永远到不了 seek 目标，
seek 被弹回旧缓存末端，加载器只能一个分片一个分片地往前追。所以当某个分片自身时间戳与当前
offset 的预期值相差超过 `timelineJumpThreshold` 秒时，offset 会按这个分片重建，正向、反向、
跨文件 seek 都因此成立。`softDecodeStats.timelineJumps` 记录了重建次数。

audio-output 里的静音轨也按源时间轴铺，所以 offset 变化时会重新从新分片的 span 起铺，
避免为了跨文件而合成整段静音。

向后 seek 会把时钟退回到已入队画面之前；陈旧包和已解码帧在时钟“后面”反而成了未来，
`_trimPending` 和 `maxDecodeLead` 都不会清理它们，因此 sink 会在时钟后退时直接丢弃队列
（日志 `clock moved back ...`）。

## 在本仓库里验证

```bash
yarn build
yarn dev:wasm          # 8098，托管同级 libmedia/dist
yarn dev:flv           # 或 yarn dev:hls
# 播放页加 ?softDecode=true&wasmBaseUrl=http://127.0.0.1:8098
```

此时 wasm 只从本地来源加载。测试：

```bash
yarn jest packages/xgplayer-soft-decode
```

## 许可

- 本包：MIT。
- libmedia 及其 wasm 二进制：LGPL-3.0-or-later（内含 FFmpeg 组件）。wasm 以独立资源形式在运行时
  动态加载，不嵌入本包产物；使用者需保留上游许可声明，并自行确认所加载的构建未包含 GPL 组件。
  分发时请同时提供 libmedia 的源码获取方式与所用版本（`src/decoder/libmedia.js` 的
  `LIBMEDIA_WASM_VERSION`）。
