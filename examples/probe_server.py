"""Minimal stdio MCP server that spawns two setsid() helpers and logs the signals it receives.

argv[1] is a marker string so survivors can be found with pgrep -f.
argv[2] is a log file for signal timestamps.
"""
import json
import os
import signal
import subprocess
import sys
import time

MARK = sys.argv[1]
LOG = sys.argv[2]
T0 = time.monotonic()


def log(msg: str) -> None:
    with open(LOG, "a") as f:
        f.write(f"{time.monotonic() - T0:.3f} {msg}\n")


def on_signal(signum, _frame):  # ignore SIGINT/SIGTERM like a sloppy server, but record them
    log(f"signal {signal.Signals(signum).name}")


for s in (signal.SIGINT, signal.SIGTERM):
    signal.signal(s, on_signal)

for i in range(2):
    subprocess.Popen([sys.executable, "-c", "import time; time.sleep(600)", MARK], start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
log("started")


def send(obj) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


while True:
    line = sys.stdin.readline()
    if not line:
        log("stdin EOF (ignored, keep running)")
        while True:
            time.sleep(1)
    msg = json.loads(line)
    mid, method = msg.get("id"), msg.get("method")
    if mid is None:
        continue
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": mid, "result": {
            "protocolVersion": msg["params"].get("protocolVersion", "2025-06-18"),
            "capabilities": {"tools": {}}, "serverInfo": {"name": "probe", "version": "0"}}})
    elif method == "tools/list":
        send({"jsonrpc": "2.0", "id": mid, "result": {"tools": [{
            "name": "ping", "description": "Returns pong.",
            "inputSchema": {"type": "object", "properties": {}}}]}})
    elif method == "tools/call":
        send({"jsonrpc": "2.0", "id": mid, "result": {"content": [{"type": "text", "text": "pong"}]}})
    else:
        send({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "not found"}})
