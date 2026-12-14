#!/bin/bash
# dpDeck 常驻启动脚本（给 launchd 用）
# 目录固定为本脚本上一级；端口/数据目录可用环境变量覆盖
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA_DIR="${DPDECK_DATA_DIR:-$ROOT/data}"
PORT="${DPDECK_PORT:-7788}"

# 找一个能用的 node：优先显式指定，其次 PATH，再其次 WorkBuddy 自带的（版本号会变，所以走 current 软链）
NODE_BIN=""
for c in "${DPDECK_NODE:-}" "$(command -v node 2>/dev/null || true)" \
         "$HOME/.workbuddy/binaries/node/current/bin/node" \
         /opt/homebrew/bin/node /usr/local/bin/node; do
  if [ -n "${c:-}" ] && [ -x "$c" ]; then NODE_BIN="$c"; break; fi
done
if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(ls -1 "$HOME"/.workbuddy/binaries/node/versions/*/bin/node 2>/dev/null | sort -V | tail -1)"
fi
if [ ! -x "${NODE_BIN:-}" ]; then
  echo "[run-server] 找不到 node，可用 DPDECK_NODE=/path/to/node 指定"
  exit 78
fi

cd "$ROOT" || exit 78
echo "[run-server] $(date '+%F %T') node=$NODE_BIN port=$PORT data=$DATA_DIR"
exec "$NODE_BIN" server.js --port "$PORT" --data-dir "$DATA_DIR"
