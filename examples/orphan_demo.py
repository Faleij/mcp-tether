"""Reproduce the orphaned-MCP-server bug, then show the same crash with mcp-tether in front.

    python examples/orphan_demo.py

No network, no API key, no real MCP client: a tiny client process starts a misbehaving
stdio server (it ignores stdin EOF and SIGTERM, and has spawned two helpers, one of which
called setsid()), then the client is SIGKILLed, which is what happens when an editor
crashes, is force-quit, or its terminal closes. We count what is still running.
"""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIX = ROOT / "tests" / "fixtures"
SERVER = [sys.executable, str(FIX / "fake_server.py")]
CLIENT = [sys.executable, str(FIX / "client_proc.py")]


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    stat = Path(f"/proc/{pid}/stat")
    if stat.exists():
        try:
            return stat.read_text().rpartition(")")[2].split()[0] not in ("Z", "X")
        except (OSError, IndexError):
            return False
    out = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    return bool(out) and not out.startswith("Z")


def scenario(server_argv: list[str], env: dict[str, str], wait: float) -> tuple[list[int], list[int], float]:
    client = subprocess.Popen([*CLIENT, "2", "--", *server_argv], stdout=subprocess.PIPE, env=env)
    assert client.stdout is not None
    info = json.loads(client.stdout.readline())
    tree = [info["server"]["pid"], *info["spawned"]]
    if info["direct_child"] not in tree:
        tree.insert(0, info["direct_child"])
    client.kill()  # the editor crashes
    client.wait()
    t0 = time.monotonic()
    left = list(tree)
    while left and time.monotonic() - t0 < wait:
        time.sleep(0.05)
        left = [p for p in left if alive(p)]
    return tree, left, time.monotonic() - t0


def main() -> int:
    env = dict(os.environ)
    env["PYTHONPATH"] = str(ROOT / "src") + os.pathsep + env.get("PYTHONPATH", "")
    env.update({"FAKE_STUBBORN": "1", "FAKE_IGNORE_TERM": "1", "FAKE_SETSID": "1"})
    with tempfile.TemporaryDirectory() as home:
        env["MCP_TETHER_HOME"] = home
        print("A client is SIGKILLed while its stdio MCP server runs. The server ignores")
        print("stdin EOF and SIGTERM and has spawned 2 helpers (one setsid()).\n")

        tree, left, _ = scenario(SERVER, env, wait=3)
        print(f"without mcp-tether: {len(left)}/{len(tree)} processes still running 3s after the client died")
        for p in left:
            os.kill(p, signal.SIGKILL)

        tether = [sys.executable, "-m", "mcp_tether", "run", "--grace", "1s", "--term-timeout", "1s", "--", *SERVER]
        tree2, left2, took = scenario(tether, env, wait=10)
        print(f"with mcp-tether:    {len(left2)}/{len(tree2)} processes still running "
              f"(tether + server + 2 helpers), all gone {took:.1f}s after the client died")
        for p in left2:
            os.kill(p, signal.SIGKILL)
    ok = len(left) == len(tree) and not left2
    if not ok:
        print("UNEXPECTED RESULT", file=sys.stderr)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
