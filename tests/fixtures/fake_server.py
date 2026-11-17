"""A small stdio MCP server with switchable misbehaviour, for tests and demos.

Environment switches:
  FAKE_LOG=path           append one line per lifecycle event (initialize, exit, ...)
  FAKE_STUBBORN=1         keep running after stdin EOF (does not exit when the client leaves)
  FAKE_IGNORE_TERM=1      ignore SIGTERM / SIGHUP
  FAKE_SPAWN_AT_START=N   spawn N stubborn grandchildren at startup (like a package-runner
                          shim that starts the real node process)
  FAKE_SETSID=1           those grandchildren call setsid() (escape the process group)
"""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS = ["echo", "pid", "sleep", "crash", "spawn", "stray", "ask"]


def log(line: str) -> None:
    path = os.environ.get("FAKE_LOG")
    if path:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")


def send(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def spawn_child(setsid: bool) -> int:
    cmd = [sys.executable, os.path.join(HERE, "stubborn_child.py")]
    if setsid:
        cmd.append("--setsid")
    # stdout/stderr are inherited on purpose: real launcher shims share the pipes
    p = subprocess.Popen(cmd, stdin=subprocess.DEVNULL)
    return p.pid


def result(req_id, text: str) -> None:
    send({"jsonrpc": "2.0", "id": req_id, "result": {"content": [{"type": "text", "text": text}]}})


def main() -> None:
    if os.environ.get("FAKE_IGNORE_TERM"):
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
    setsid = bool(os.environ.get("FAKE_SETSID"))
    started = [spawn_child(setsid) for _ in range(int(os.environ.get("FAKE_SPAWN_AT_START", "0")))]
    log(f"start {os.getpid()} children={started}")
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        msg = json.loads(raw)
        method, req_id = msg.get("method"), msg.get("id")
        if method == "initialize":
            log(f"initialize {json.dumps(req_id)}")
            send({"jsonrpc": "2.0", "id": req_id, "result": {
                "protocolVersion": msg["params"].get("protocolVersion", "2025-06-18"),
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "fake", "version": "1.0"}}})
        elif method == "notifications/initialized":
            log("initialized")
        elif method == "tools/list":
            send({"jsonrpc": "2.0", "id": req_id, "result": {"tools": [
                {"name": t, "inputSchema": {"type": "object"}} for t in TOOLS]}})
        elif method == "tools/call":
            name = msg["params"]["name"]
            args = msg["params"].get("arguments") or {}
            if name == "echo":
                result(req_id, str(args.get("text", "")))
            elif name == "pid":
                result(req_id, json.dumps({"pid": os.getpid(), "children": started}))
            elif name == "sleep":
                time.sleep(float(args.get("seconds", 1)))
                result(req_id, "slept")
            elif name == "crash":
                os._exit(3)
            elif name == "spawn":
                pid = spawn_child(bool(args.get("setsid", setsid)))
                started.append(pid)
                result(req_id, str(pid))
            elif name == "stray":
                print("debug: this console.log went to stdout by mistake", flush=True)
                result(req_id, "ok")
            elif name == "ask":
                # a server -> client request (roots/list) before answering
                send({"jsonrpc": "2.0", "id": "srv-1", "method": "roots/list"})
                result(req_id, "asked")
        elif req_id is not None and method is not None:
            send({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": "no such method"}})
    log("stdin-eof")
    if os.environ.get("FAKE_STUBBORN"):
        while True:
            time.sleep(1)


if __name__ == "__main__":
    main()
