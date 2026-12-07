#!/bin/bash
set -e
cd "$(dirname "$0")"

echo "=============================="
echo " xgplayer H.264 / H.265 软解 Demo"
echo "=============================="

# 1. 始终使用最新构建产物，避免 demo 残留旧 JS/CSS。
echo "🔧 拷贝最新构建产物到 demo/umd/ ..."
mkdir -p umd
if [ -f "../packages/xgplayer/dist/index.min.js" ]; then
  cp ../packages/xgplayer/dist/index.min.js umd/xgplayer.min.js
  cp ../packages/xgplayer/dist/index.min.css umd/xgplayer.min.css
  cp ../packages/xgplayer-soft-decode/dist/index.min.js umd/xgplayer-soft-decode.min.js
  cp ../packages/xgplayer-hls/dist/index.min.js umd/xgplayer-hls.min.js
  cp ../packages/xgplayer-flv/dist/index.min.js umd/xgplayer-flv.min.js
  cp ../packages/xgplayer-webrtc/dist/index.min.js umd/xgplayer-webrtc.min.js
  if [ -f "../packages/xgplayer-mp4-new/dist/index.min.js" ]; then
    cp ../packages/xgplayer-mp4-new/dist/index.min.js umd/xgplayer-mp4.min.js
  fi
  echo "✅ JS/CSS 已更新"
else
  echo "❌ 构建产物不存在，请先执行:"
  echo "   cd .. && yarn && yarn build:all"
  exit 1
fi

# 2. 检查完整能力阶梯：H.264 + H.265 的 simd/atomic/baseline。
WASM_DIR="wasm/decode"
WASM_FILES="h264-simd.wasm h264-atomic.wasm h264.wasm hevc-simd.wasm hevc-atomic.wasm hevc.wasm"
MISSING_WASM=0
for file in $WASM_FILES; do
  if [ ! -f "$WASM_DIR/$file" ]; then
    MISSING_WASM=1
  fi
done
if [ "$MISSING_WASM" -eq 1 ]; then
  echo "🔧 补齐 wasm 软解文件 ..."
  bash ../scripts/download-wasm.sh "$WASM_DIR"
fi

# 3. 启动 HTTP 服务
echo ""
echo "✅ 就绪！启动 HTTP 服务..."
echo ""

PORT=${1:-8080}

if command -v python3 &>/dev/null; then
  cd ..
  echo "➡️  打开 http://127.0.0.1:$PORT/demo/index.html"
  echo "   按 Ctrl+C 停止"
  python3 -m http.server "$PORT"
elif command -v python &>/dev/null; then
  cd ..
  echo "➡️  打开 http://127.0.0.1:$PORT/demo/index.html"
  python -m SimpleHTTPServer "$PORT"
elif command -v npx &>/dev/null; then
  cd ..
  echo "➡️  打开 http://127.0.0.1:$PORT"
  npx serve . -p "$PORT"
else
  echo "❌ 未找到 python 或 npx，请手动启动 HTTP 服务"
  exit 1
fi
