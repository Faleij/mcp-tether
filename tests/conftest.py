from __future__ import annotations

import json
import os
import queue
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parent.parent
FIX = ROOT / "tests" / "fixtures"
SERVER = [sys.executable, str(FIX / "fake_server.py")]
CLIENT_PROC = [sys.executable, str(FIX / "client_proc.py")]

INIT_PARAMS = {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "pytest", "version": "0"}}


def tether_argv(*opts: str, server: list[str] | None = None) -> list[str]:
    return [sys.executable, "-m", "mcp_tether", "run", *opts, "--", *(server or SERVER)]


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
            state = stat.read_text().rpartition(")")[2].split()[0]
        except (OSError, IndexError):
            return False
        return state not in ("Z", "X")
    if sys.platform != "linux":
        res = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True)
        return bool(res.stdout.strip()) and not res.stdout.strip().startswith("Z")
    return True


def wait_dead(pids: list[int], timeout: float) -> list[int]:
    """Wait until every pid is gone; return the survivors."""
    deadline = time.monotonic() + timeout
    left = [p for p in pids if alive(p)]
    while left and time.monotonic() < deadline:
        time.sleep(0.05)
        left = [p for p in left if alive(p)]
    return left


class Reaper:
    """Remembers pids a test created and SIGKILLs any survivors at teardown."""

    def __init__(self) -> None:
        self.pids: set[int] = set()

    def track(self, *pids: int) -> None:
        self.pids.update(pids)

    def cleanup(self) -> None:
        for pid in self.pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass


@pytest.fixture
def reaper() -> Iterator[Reaper]:
    r = Reaper()
    yield r
    r.cleanup()


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, str]:
    home = tmp_path / "tether-home"
    e = dict(os.environ)
    e["PYTHONPATH"] = str(ROOT / "src") + os.pathsep + e.get("PYTHONPATH", "")
    e["MCP_TETHER_HOME"] = str(home)
    e["FAKE_LOG"] = str(tmp_path / "server.log")
    monkeypatch.setenv("MCP_TETHER_HOME", str(home))
    return e


def server_log(env: dict[str, str]) -> list[str]:
    p = Path(env["FAKE_LOG"])
    return p.read_text().splitlines() if p.exists() else []


class Client:
    """Drives a stdio MCP server (or a tether) from the test process."""

    def __init__(self, argv: list[str], env: dict[str, str], strict: bool = True, new_session: bool = False) -> None:
        self.strict = strict
        self.proc = subprocess.Popen(
            argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, start_new_session=new_session
        )
        self.q: queue.Queue[dict[str, Any] | None] = queue.Queue()
        self.raw: list[bytes] = []
        self.err: list[str] = []
        self.other: list[dict[str, Any]] = []
        threading.Thread(target=self._out, daemon=True).start()
        threading.Thread(target=self._errs, daemon=True).start()

    def _out(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            self.raw.append(line)
            if not self.strict:
                try:
                    json.loads(line)
                except ValueError:
                    continue
            self.q.put(json.loads(line))  # in strict mode a non-JSON line fails the test loudly
        self.q.put(None)

    def _errs(self) -> None:
        assert self.proc.stderr is not None
        for line in self.proc.stderr:
            self.err.append(line.decode("utf-8", "replace"))

    @property
    def stderr(self) -> str:
        return "".join(self.err)

    def send(self, obj: dict[str, Any]) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write((json.dumps(obj) + "\n").encode())
        self.proc.stdin.flush()

    def recv(self, timeout: float = 10.0) -> dict[str, Any] | None:
        return self.q.get(timeout=timeout)

    def wait_for(self, req_id: Any, timeout: float = 10.0) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        while True:
            msg = self.recv(max(deadline - time.monotonic(), 0.01))
            if msg is None:
                raise AssertionError(f"stream closed waiting for id {req_id!r}; stderr:\n{self.stderr}")
            if msg.get("id") == req_id and "method" not in msg:
                return msg
            self.other.append(msg)

    def request(self, req_id: Any, method: str, params: dict[str, Any] | None = None, timeout: float = 10.0) -> dict[str, Any]:
        self.send({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}})
        return self.wait_for(req_id, timeout)

    def initialize(self) -> dict[str, Any]:
        resp = self.request(0, "initialize", INIT_PARAMS)
        self.send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        return resp

    def call(self, req_id: Any, tool: str, timeout: float = 10.0, **arguments: Any) -> dict[str, Any]:
        return self.request(req_id, "tools/call", {"name": tool, "arguments": arguments}, timeout)

    def text(self, resp: dict[str, Any]) -> str:
        return str(resp["result"]["content"][0]["text"])

    def close_stdin(self) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.close()

    def wait(self, timeout: float) -> int:
        return self.proc.wait(timeout=timeout)
