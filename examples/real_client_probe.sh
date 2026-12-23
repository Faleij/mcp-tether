#!/usr/bin/env bash
# Real-client orphan check. Needs the `claude` CLI (Claude Code) and makes one tiny haiku call per run.
# For each run: `claude -p` calls one tool on a probe MCP server (two setsid() helpers, signal log)
# and exits normally; 3 s later we count the processes still carrying the run's marker string.
#
# usage: examples/real_client_probe.sh direct|tethered [N]      (N defaults to 3)
# output: one line per run, plus the server's signal log; scratch files go to $OUT (default: mktemp -d)
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
CLI="$HERE/../dist/cli.js"
PROBE="$HERE/probe-server.ts"
OUT="${OUT:-$(mktemp -d)}"
mode=${1:?usage: real_client_probe.sh direct|tethered [N]}
n=${2:-3}
RUNTIME=node
if command -v bun >/dev/null 2>&1; then RUNTIME=bun; CLI="$HERE/../src/cli.ts"; fi
for i in $(seq 1 "$n"); do
  mark="probemark-$mode-$i-$$"
  log="$OUT/sig-$mode-$i.log"; rm -f "$log"
  if [ "$mode" = direct ]; then
    cmd='"command":"'"$RUNTIME"'","args":["'"$PROBE"'","'"$mark"'","'"$log"'"]'
  else
    cmd='"command":"'"$RUNTIME"'","args":["'"$CLI"'","run","--","'"$RUNTIME"'","'"$PROBE"'","'"$mark"'","'"$log"'"]'
  fi
  printf '{"mcpServers":{"probe":{%s}}}' "$cmd" > "$OUT/mcp-$mode.json"
  claude -p "Call the ping tool from the probe MCP server once and reply with its output only." \
    --model haiku --mcp-config "$OUT/mcp-$mode.json" --strict-mcp-config \
    --allowedTools "mcp__probe__ping" > "$OUT/out-$mode-$i.txt" 2>&1 < /dev/null
  rc=$?
  sleep 3
  alive=$(pgrep -f "$mark" | wc -l)
  echo "$mode run $i: claude rc=$rc reply=$(tr -d '\n' < "$OUT/out-$mode-$i.txt" | tail -c 20) survivors=$alive signals=[$(tr '\n' ';' < "$log")]"
  pkill -9 -f "$mark" 2>/dev/null
done
echo "scratch: $OUT"
