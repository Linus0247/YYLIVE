#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if [ -d "$HOME/.local/node/bin" ]; then
  export PATH="$HOME/.local/node/bin:$PATH"
fi

if [ ! -d "node_modules" ]; then
  echo "Đang cài đặt thư viện..."
  npm install
fi

if [ ! -f "dist/index.html" ] || [ ! -f "dist/server.mjs" ]; then
  echo "Đang đóng gói bản web production..."
  npm run build
fi

echo "Đang khởi chạy Rắn Cute Auto tại http://localhost:${PORT:-3000}"
NODE_ENV=production node dist/server.mjs
