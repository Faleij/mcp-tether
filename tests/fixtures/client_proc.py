"""A minimal MCP client process that the tests can SIGKILL.

Usage: client_proc.py N_SPAWN -- server command...
Starts the server, initializes, asks it to spawn N_SPAWN stubborn grandchildren,
prints one JSON line {"direct_child": pid, "spawned": [...], "server": {...}}, then
idles until killed.
"""

import json
import subprocess
import sys
import time

n = int(sys.argv[1])
cmd = sys.argv[sys.argv.index("--") + 1 :]
p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
assert p.stdin and p.stdout


def call(i, method, params=None):
    line = json.dumps({"jsonrpc": "2.0", "id": i, "method": method, "params": params or {}})
    p.stdin.write((line + "\n").encode())
    p.stdin.flush()
    while True:
        msg = json.loads(p.stdout.readline())
        if msg.get("id") == i:
            return msg


call(1, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}})
p.stdin.write(b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
p.stdin.flush()
spawned = [
    int(call(10 + k, "tools/call", {"name": "spawn", "arguments": {}})["result"]["content"][0]["text"]) for k in range(n)
]
report = json.loads(call(99, "tools/call", {"name": "pid"})["result"]["content"][0]["text"])
print(json.dumps({"direct_child": p.pid, "spawned": spawned, "server": report}), flush=True)
while True:
    time.sleep(1)
