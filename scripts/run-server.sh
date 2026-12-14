#!/bin/bash
# dpDeck 常驻启动脚本（给 launchd 用）
# 目录固定为本脚本上一级；端口/数据目录可用环境变量覆盖
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA_DIR="${DPDECK_DATA_DIR:-$ROOT/data}"
PORT="${DPDECK_PORT:-7788}"

# 找一个能用的 node：优先显式指定，其次 PATH，再其次 WorkBuddy 自带的
# 注意 WorkBuddy 的目录结构是 <base>/versions/<版本号>/bin/node，<base>/versions/current
# 是个**文本文件**（里面写版本号），不是软链，别直接拼 /current/bin/node
NODE_BIN=""
for c in "${DPDECK_NODE:-}" "$(command -v node 2>/dev/null || true)" \
         /opt/homebrew/bin/node /usr/local/bin/node; do
  if [ -n "${c:-}" ] && [ -x "$c" ]; then NODE_BIN="$c"; break; fi
done

WB_NODE_BASE="$HOME/.workbuddy/binaries/node"
if [ -z "$NODE_BIN" ] && [ -f "$WB_NODE_BASE/versions/current" ]; then
  v="$(cat "$WB_NODE_BASE/versions/current" 2>/dev/null | tr -d '[:space:]')"
  if [ -n "$v" ] && [ -x "$WB_NODE_BASE/versions/$v/bin/node" ]; then
    NODE_BIN="$WB_NODE_BASE/versions/$v/bin/node"
  fi
fi
if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(ls -1 "$WB_NODE_BASE"/versions/*/bin/node 2>/dev/null | sort -V | tail -1)"
fi
if [ ! -x "${NODE_BIN:-}" ]; then
  echo "[run-server] 找不到 node，可用 DPDECK_NODE=/path/to/node 指定"
  exit 78
fi

cd "$ROOT" || exit 78
echo "[run-server] $(date '+%F %T') node=$NODE_BIN port=$PORT data=$DATA_DIR"
exec "$NODE_BIN" server.js --port "$PORT" --data-dir "$DATA_DIR"
