#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
echo "== tsc"
npx tsc --noEmit
echo "== tests"
npx tsc -p tsconfig.test.json
node --test --test-force-exit dist-test/tests/*.test.js
if command -v bun >/dev/null 2>&1; then
  echo "== bun compile smoke"
  bun build --compile src/cli.ts --outfile dist/mcp-tether
  dist/mcp-tether run -- node -e "process.exit(0)"
fi
echo "OK"
