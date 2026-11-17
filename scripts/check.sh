#!/usr/bin/env bash
# The whole offline gate: no network, no API key, no MCP client needed.
set -euo pipefail
cd "$(dirname "$0")/.."
export PYTHONPATH="$PWD/src${PYTHONPATH:+:$PYTHONPATH}"
PY="${PYTHON:-python3}"

echo "== compileall"; "$PY" -m compileall -q src tests examples
if "$PY" -c "import mypy" 2>/dev/null; then
  echo "== mypy --strict"; "$PY" -m mypy --strict src/mcp_tether
else
  echo "== mypy not available, skipped"
fi
echo "== pytest"; "$PY" -m pytest -q
echo "== demo: leak vs tether"; "$PY" examples/orphan_demo.py
echo "OK"
