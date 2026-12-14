#!/bin/bash
# 把 dpDeck 交给 launchd 常驻托管（需要在「你自己的终端」里跑，不要在 AI/沙箱里跑）
#
#   bash scripts/install-launchd.sh
#
# 做三件事：停掉当前占着端口的实例 → 注册 LaunchAgent → 验证健康检查
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="cn.dpdeck.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
PORT="${DPDECK_PORT:-7788}"
DOMAIN="gui/$(id -u)"

if [ ! -f "$PLIST" ]; then
  echo "✖ 找不到 $PLIST"
  exit 1
fi

PID="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null | head -1)"
if [ -n "${PID:-}" ]; then
  echo "· 停掉当前实例 pid=${PID}（可能是某个会话/终端里起的）"
  kill "$PID" 2>/dev/null
  for _ in $(seq 1 20); do
    lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t >/dev/null 2>&1 || break
    sleep 0.3
  done
fi

echo "· 注册 LaunchAgent $LABEL"
# 由 AI/工具生成的 plist 可能带 provenance 扩展属性，launchd 会拒（Bootstrap failed: 5）
xattr -c "$PLIST" 2>/dev/null || true
xattr -c "$ROOT/scripts/run-server.sh" 2>/dev/null || true

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null
ok=0
if launchctl bootstrap "$DOMAIN" "$PLIST"; then
  ok=1
else
  echo "  bootstrap 失败，回退到 launchctl load"
  if launchctl load -w "$PLIST"; then ok=1; fi
fi

if [ "$ok" != "1" ]; then
  echo "⚠ 两种注册方式都失败，先按老方式把服务拉起来，别让页面空着"
  nohup bash "$ROOT/scripts/run-server.sh" >> "$ROOT/data/server.log" 2>&1 &
  sleep 2
  if curl -s -m 2 -o /dev/null "http://127.0.0.1:$PORT/api/health"; then
    echo "  服务已恢复（仍是普通进程），托管未生效：请把上面的报错发给 AI"
  else
    echo "  ✖ 服务没起来，看日志：tail -50 $ROOT/data/server.log"
  fi
  exit 1
fi

for _ in $(seq 1 30); do
  if curl -s -m 2 -o /dev/null "http://127.0.0.1:$PORT/api/health"; then
    echo "✓ dpDeck 已由 launchd 托管（端口 ${PORT}，日志 ${ROOT}/data/server.log）"
    echo "  停止: launchctl bootout $DOMAIN/$LABEL"
    echo "  重启: launchctl kickstart -k $DOMAIN/$LABEL"
    exit 0
  fi
  sleep 0.5
done

echo "✖ 15 秒内没起来，看日志：tail -50 $ROOT/data/server.log"
exit 1
