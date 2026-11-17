"""The tether: a line-level stdio proxy that owns the MCP server's whole lifetime.

The client talks to the tether exactly as it would talk to the server. The tether
spawns the server in its own session, forwards newline-delimited JSON-RPC both
ways, and guarantees that the server's entire process tree is gone when any of
these happens:

* the client closes our stdin (the MCP stdio shutdown sequence),
* the client process dies (our parent pid changes, even if a leaked pipe stays open),
* we receive SIGTERM / SIGINT / SIGHUP,
* the server exits by itself (leftover descendants are swept).

Shutdown follows the MCP spec: close the server's stdin, give it ``grace`` seconds,
then SIGTERM the tree, then SIGKILL whatever ignored that.

Optional behaviours: ``idle`` hibernation (stop an idle server and transparently
restart it on the next message by replaying the cached ``initialize`` handshake),
``restart`` after an unexpected crash, and stdout hygiene (non-JSON lines the server
prints to stdout are diverted to stderr instead of corrupting the protocol stream).
"""

from __future__ import annotations

import json
import os
import queue
import shlex
import signal
import sys
import threading
import time
from dataclasses import dataclass, field
from enum import Enum
from typing import IO, Any

from . import registry
from .warden import ServerHandle, WardenClient, WardenLost

REPLAY_PREFIX = "mcp-tether-replay-"


@dataclass
class Options:
    command: list[str]
    name: str = ""
    grace: float = 3.0  # after closing the server's stdin, before SIGTERM
    term_timeout: float = 2.0  # after SIGTERM, before SIGKILL
    idle: float | None = None  # hibernate after this many idle seconds
    restart: int = 0  # unexpected exits to recover from
    parent_poll: float = 0.5
    init_timeout: float = 30.0  # replayed initialize must answer within this
    strict_stdout: bool = True
    log_path: str | None = None
    verbose: bool = False
    env: dict[str, str] | None = None

    def label(self) -> str:
        if self.name:
            return self.name
        return default_label(self.command)


LAUNCHERS = {"node", "python", "python3", "npx", "uvx", "uv", "bunx", "bun", "deno", "pnpm", "yarn", "docker", "pipx"}


def default_label(command: list[str]) -> str:
    """A readable name: the package or script, not the interpreter that runs it."""
    if not command:
        return "server"
    head = os.path.basename(command[0])
    if head in LAUNCHERS or head.startswith("python3."):
        for arg in command[1:]:
            if not arg.startswith("-") and arg not in ("run", "exec", "x", "dlx", "tool"):
                return arg if arg.startswith("@") else os.path.basename(arg.rstrip("/"))
    return head


class State(Enum):
    RUNNING = "running"
    WAKING = "waking"  # respawned, waiting for the replayed initialize
    HIBERNATING = "hibernating"
    STOPPING = "stopping"


Event = tuple[str, int, bytes]


def id_key(value: Any) -> str:
    return json.dumps(value, sort_keys=True)


def parse_message(line: bytes) -> list[dict[str, Any]] | None:
    """JSON-RPC message(s) in ``line``; None if it is not a protocol message."""
    try:
        obj = json.loads(line)
    except (ValueError, UnicodeDecodeError):
        return None
    if isinstance(obj, dict):
        return [obj]
    if isinstance(obj, list) and obj and all(isinstance(x, dict) for x in obj):
        return list(obj)
    return None


def error_response(req_id: Any, message: str) -> bytes:
    body = {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32603, "message": message}}
    return json.dumps(body, separators=(",", ":")).encode() + b"\n"


@dataclass
class Stats:
    spawns: int = 0
    hibernations: int = 0
    restarts: int = 0
    stray_stdout_lines: int = 0
    forced_kills: int = 0
    to_server: int = 0
    to_client: int = 0
    extra: dict[str, int] = field(default_factory=dict)


class Tether:
    def __init__(
        self,
        opts: Options,
        stdin: IO[bytes] | None = None,
        stdout: IO[bytes] | None = None,
        stderr: IO[str] | None = None,
    ) -> None:
        if not opts.command:
            raise ValueError("no server command given")
        self.opts = opts
        self.stdin = stdin if stdin is not None else sys.stdin.buffer
        self.stdout = stdout if stdout is not None else sys.stdout.buffer
        self.stderr = stderr if stderr is not None else sys.stderr
        self.q: queue.Queue[Event] = queue.Queue()
        self.state = State.RUNNING
        self.child: ServerHandle | None = None
        self.warden: WardenClient | None = None
        self.gen = 0
        self.stats = Stats()
        self.exit_code: int | None = None
        self.stop_deadline = 0.0
        self.stop_reason = ""
        self.client_eof = False
        self.client_gone = False
        self.init_request: dict[str, Any] | None = None
        self.initialized_note: bytes | None = None
        self.replay_id: str | None = None
        self.wake_deadline = 0.0
        self.buffer: list[bytes] = []
        self.client_pending: dict[str, tuple[Any, str]] = {}
        self.server_pending: set[str] = set()
        self.stale_server_ids: set[str] = set()
        self.last_activity = time.monotonic()
        self.restarts_left = opts.restart
        self.child_exited_at: float | None = None
        self.fast_exit = False
        self.parent_pid = os.getppid()
        self.next_parent_check = 0.0
        self.started = time.time()
        self._log_fh: IO[str] | None = None

    # ------------------------------------------------------------------ logging

    def event(self, kind: str, loud: bool = False, **fields: Any) -> None:
        rec = {"ts": round(time.time(), 3), "event": kind, "name": self.opts.label(), **fields}
        if self._log_fh is not None:
            try:
                self._log_fh.write(json.dumps(rec) + "\n")
                self._log_fh.flush()
            except OSError:
                pass
        if loud or self.opts.verbose:
            detail = " ".join(f"{k}={v}" for k, v in fields.items())
            try:
                self.stderr.write(f"[mcp-tether:{self.opts.label()}] {kind} {detail}".rstrip() + "\n")
                self.stderr.flush()
            except (OSError, ValueError):
                pass

    def _registry(self) -> None:
        child = self.child
        registry.write_entry(
            os.getpid(),
            {
                "tether_pid": os.getpid(),
                "client_pid": self.parent_pid,
                "server_pid": child.pid if child is not None and child.poll() is None else None,
                "name": self.opts.label(),
                "command": self.opts.command,
                "state": self.state.value,
                "started": self.started,
                "idle": self.opts.idle,
                "spawns": self.stats.spawns,
                "hibernations": self.stats.hibernations,
                "restarts": self.stats.restarts,
                "stray_stdout_lines": self.stats.stray_stdout_lines,
                "forced_kills": self.stats.forced_kills,
            },
        )

    # ------------------------------------------------------------------ io threads

    def _pump(self, fd: int, kind: str, eof_kind: str, gen: int) -> None:
        """Read ``fd`` with raw os.read and enqueue complete lines.

        Raw reads on purpose: a daemon thread blocked inside a *buffered* readline
        holds the buffer lock, and CPython aborts (SIGABRT) if the interpreter exits
        while another thread holds it.
        """
        pending = b""
        while True:
            try:
                chunk = os.read(fd, 65536)
            except InterruptedError:
                continue
            except OSError:
                chunk = b""
            if not chunk:
                if pending:
                    self.q.put((kind, gen, pending))
                self.q.put((eof_kind, gen, b""))
                return
            pending += chunk
            while True:
                nl = pending.find(b"\n")
                if nl < 0:
                    break
                self.q.put((kind, gen, pending[: nl + 1]))
                pending = pending[nl + 1 :]

    def _read_client(self) -> None:
        self._pump(self.stdin.fileno(), "client", "client_eof", 0)

    def _read_server(self, gen: int, fd: int) -> None:
        try:
            self._pump(fd, "server", "server_eof", gen)
        finally:
            try:
                os.close(fd)
            except OSError:
                pass

    # ------------------------------------------------------------------ child management

    def _spawn(self) -> bool:
        self.gen += 1
        assert self.warden is not None
        try:
            got = self.warden.spawn(self.opts.command, self.opts.env)
        except WardenLost as exc:
            got = f"warden unavailable: {exc}"
        if isinstance(got, str):
            self.event("spawn_failed", loud=True, error=got, command=shlex.join(self.opts.command))
            return False
        self.child = got
        self.child_exited_at = None
        self.stats.spawns += 1
        threading.Thread(target=self._read_server, args=(self.gen, got.stdout_fd), daemon=True).start()
        self.event("spawn", pid=got.pid, gen=self.gen)
        self._registry()
        return True

    def _stop_child(self, graceful: bool, reason: str) -> None:
        """Bring the whole server tree down (the warden does the killing).

        Blocks for at most grace + term_timeout + a few seconds.
        """
        child = self.child
        if child is None:
            return
        child.close_stdin()  # the MCP stdio shutdown sequence starts with closing stdin
        report: dict[str, Any] = {}
        assert self.warden is not None
        try:
            report = self.warden.stop(child, self.opts.grace if graceful else 0.0, self.opts.term_timeout)
        except WardenLost as exc:
            self.event("warden_lost", loud=True, error=str(exc))
        forced = report.get("forced") or []
        survivors = report.get("survivors") or []
        self.stats.forced_kills += len(forced)
        self.event(
            "stopped",
            reason=reason,
            exit_code=child.returncode,
            tree=report.get("tree", 0),
            forced=len(forced),
            survivors=survivors,
        )
        if survivors:
            self.event("survivors", loud=True, pids=survivors)
        self.child = None
        self.gen += 1  # anything still queued from this instance is now stale

    def _close_child_stdin(self) -> None:
        if self.child is not None:
            self.child.close_stdin()

    # ------------------------------------------------------------------ writing

    def _to_server(self, line: bytes) -> None:
        child = self.child
        if child is None:
            return
        try:
            child.write(line if line.endswith(b"\n") else line + b"\n")
            self.stats.to_server += 1
        except OSError:
            pass  # the server is gone; server_eof will follow

    def _to_client(self, line: bytes) -> None:
        if self.client_gone:
            return
        try:
            self.stdout.write(line if line.endswith(b"\n") else line + b"\n")
            self.stdout.flush()
            self.stats.to_client += 1
        except (OSError, ValueError):
            self.client_gone = True
            self._begin_stop("client stopped reading", grace=0.0)

    # ------------------------------------------------------------------ message handling

    def _on_client(self, line: bytes) -> None:
        self.last_activity = time.monotonic()
        msgs = parse_message(line)
        forward = True
        for m in msgs or []:
            method = m.get("method")
            if isinstance(method, str) and "id" in m:
                self.client_pending[id_key(m["id"])] = (m["id"], method)
                if method == "initialize":
                    self.init_request = m
            elif isinstance(method, str):
                if method == "notifications/initialized":
                    self.initialized_note = line
                elif method == "notifications/cancelled":
                    params = m.get("params")
                    if isinstance(params, dict) and "requestId" in params:
                        self.client_pending.pop(id_key(params["requestId"]), None)
            elif "id" in m:
                key = id_key(m["id"])
                self.server_pending.discard(key)
                if key in self.stale_server_ids:
                    # answer to a request from a server instance that no longer exists
                    self.stale_server_ids.discard(key)
                    forward = len(msgs or []) > 1
        if not forward:
            return
        if self.state is State.RUNNING:
            self._to_server(line)
        elif self.state is State.HIBERNATING:
            self.buffer.append(line)
            self._wake("message while hibernating")
        elif self.state is State.WAKING:
            self.buffer.append(line)

    def _on_server(self, gen: int, line: bytes) -> None:
        if gen != self.gen:
            return
        self.last_activity = time.monotonic()
        if not line.strip():
            return
        msgs = parse_message(line)
        if msgs is None:
            if self.opts.strict_stdout:
                self.stats.stray_stdout_lines += 1
                text = line.decode("utf-8", "replace").rstrip("\r\n")
                self.event("stray_stdout", loud=True, line=text[:300])
                return
            self._to_client(line)
            return
        for m in msgs:
            if "method" in m and "id" in m:
                self.server_pending.add(id_key(m["id"]))
            elif "method" not in m and "id" in m:
                if self.replay_id is not None and m.get("id") == self.replay_id:
                    self._replay_done(m)
                    return
                self.client_pending.pop(id_key(m["id"]), None)
        self._to_client(line)

    # ------------------------------------------------------------------ hibernation / restart

    def _wake(self, reason: str) -> None:
        if not self._spawn():
            self._fail_buffered("could not start the server")
            self.state = State.HIBERNATING
            return
        if self.init_request is None:
            self.state = State.RUNNING
            self._flush_buffer()
        else:
            self.replay_id = f"{REPLAY_PREFIX}{self.gen}"
            replay = {**self.init_request, "id": self.replay_id}
            self.state = State.WAKING
            self.wake_deadline = time.monotonic() + self.opts.init_timeout
            self._to_server(json.dumps(replay, separators=(",", ":")).encode() + b"\n")
        self.event("wake", reason=reason, pid=self.child.pid if self.child else None)
        self._registry()

    def _replay_done(self, response: dict[str, Any]) -> None:
        self.replay_id = None
        if "error" in response:
            self.event("replay_error", loud=True, error=response.get("error"))
        if self.initialized_note is not None:
            self._to_server(self.initialized_note)
        self.state = State.RUNNING
        self._flush_buffer()
        self._registry()

    def _flush_buffer(self) -> None:
        pending, self.buffer = self.buffer, []
        for line in pending:
            self._to_server(line)

    def _fail_buffered(self, why: str) -> None:
        pending, self.buffer = self.buffer, []
        for line in pending:
            for m in parse_message(line) or []:
                if "method" in m and "id" in m:
                    self.client_pending.pop(id_key(m["id"]), None)
                    self._to_client(error_response(m["id"], f"mcp-tether: {why}"))

    def _fail_pending(self, why: str) -> None:
        for raw_id, method in list(self.client_pending.values()):
            self._to_client(error_response(raw_id, f"mcp-tether: {why} (while handling {method})"))
        self.client_pending.clear()
        self.stale_server_ids |= self.server_pending
        self.server_pending.clear()

    def _hibernate(self) -> None:
        self.event("hibernate", idle_s=self.opts.idle)
        self._stop_child(graceful=True, reason="idle")
        self.stats.hibernations += 1
        self.state = State.HIBERNATING
        self._registry()

    # ------------------------------------------------------------------ shutdown

    def _begin_stop(self, reason: str, grace: float) -> None:
        if self.state is State.STOPPING:
            return
        self.stop_reason = reason
        self.event("shutdown", reason=reason)
        self.state = State.STOPPING
        if self.child is None:
            self.exit_code = 0
            return
        self._close_child_stdin()
        self.stop_deadline = time.monotonic() + grace

    def _finish_stop(self) -> None:
        self._stop_child(graceful=False, reason=self.stop_reason)
        if self.exit_code is None:
            self.exit_code = 0

    def _on_server_eof(self, gen: int) -> None:
        if gen != self.gen or self.child is None:
            return
        child = self.child
        code = child.wait(timeout=min(self.opts.grace, 2.0))
        if self.state is State.STOPPING:
            self._finish_stop()
            return
        if self.state is State.HIBERNATING:
            return
        # the server went away on its own
        self._stop_child(graceful=False, reason="server exited")
        if code is None:
            code = child.returncode
        code_text = "unknown" if code is None else str(code)
        if self.restarts_left > 0 and not self.client_eof:
            self.restarts_left -= 1
            self.stats.restarts += 1
            self.event("restart", loud=True, exit_code=code_text, left=self.restarts_left)
            self._fail_pending(f"server exited unexpectedly (exit code {code_text}) and was restarted")
            self.replay_id = None
            self._wake("restart after crash")
            return
        self._fail_pending(f"server exited unexpectedly (exit code {code_text})")
        self._fail_buffered(f"server exited unexpectedly (exit code {code_text})")
        self.event("server_exit", loud=self.opts.verbose, exit_code=code_text)
        if code is None:
            self.exit_code = 1
        elif code < 0:
            self.exit_code = 128 + (-code)
        else:
            self.exit_code = code

    def _on_signal(self, signum: int) -> None:
        # The client is killing us and will not wait long (Claude Code escalates to
        # SIGKILL within ~0.5 s). Exit now; hanging up on the warden hands it the tree.
        self.stop_reason = f"received {signal.Signals(signum).name}"
        self.event("signal", signal=signal.Signals(signum).name)
        self.state = State.STOPPING
        self.fast_exit = True
        self.exit_code = 128 + signum

    # ------------------------------------------------------------------ main loop

    def _tick(self) -> None:
        now = time.monotonic()
        if now >= self.next_parent_check:
            self.next_parent_check = now + self.opts.parent_poll
            ppid = os.getppid()
            if self.parent_pid > 1 and ppid != self.parent_pid and self.state is not State.STOPPING:
                self.client_gone = True
                self.event("client_died", old_parent=self.parent_pid, new_parent=ppid)
                self._begin_stop("client process exited", grace=self.opts.grace)
        if self.state is State.STOPPING and self.exit_code is None:
            # finish on the server's stdout EOF (see _on_server_eof) or at the deadline:
            # the direct child exiting is not enough while a descendant holds the pipe
            if self.child is None:
                self.exit_code = 0
            elif now >= self.stop_deadline:
                self._finish_stop()
            return
        child = self.child
        if child is not None and self.state in (State.RUNNING, State.WAKING) and child.poll() is not None:
            # The server process is gone but its stdout is still open: a descendant
            # inherited the pipe (launcher shim + real server). The session is over;
            # give the pipe a moment to drain, then treat it as a server exit.
            if self.child_exited_at is None:
                self.child_exited_at = now
            elif now - self.child_exited_at >= min(self.opts.grace, 1.0):
                self._on_server_eof(self.gen)
                return
        if self.state is State.WAKING and now >= self.wake_deadline:
            self.event("replay_timeout", loud=True, seconds=self.opts.init_timeout)
            self.replay_id = None
            self._stop_child(graceful=False, reason="replayed initialize timed out")
            self._fail_buffered("server did not answer initialize after waking")
            self.state = State.HIBERNATING
            return
        if (
            self.state is State.RUNNING
            and self.opts.idle is not None
            and self.child is not None
            and not self.client_pending
            and not self.server_pending
            and now - self.last_activity >= self.opts.idle
        ):
            self._hibernate()

    def _timeout(self) -> float:
        t = self.opts.parent_poll
        if self.state is State.STOPPING:
            t = min(t, 0.05)
        if self.state is State.RUNNING and self.opts.idle is not None:
            remaining = self.opts.idle - (time.monotonic() - self.last_activity)
            t = min(t, max(remaining, 0.01))
        return max(t, 0.01)

    def _handle(self, ev: Event) -> None:
        kind, gen, data = ev
        if kind == "client":
            if self.state is not State.STOPPING:
                self._on_client(data)
        elif kind == "client_eof":
            self.client_eof = True
            self._begin_stop("client closed stdin", grace=self.opts.grace)
        elif kind == "server":
            self._on_server(gen, data)
        elif kind == "server_eof":
            self._on_server_eof(gen)
        elif kind == "signal":
            self._on_signal(gen)
        elif kind == "warden_lost":
            self.event("warden_lost", loud=True)
            self._begin_stop("warden died", grace=0.0)
        # "server_exited" only needs to wake the loop: _tick sees child.poll()

    def _install_signals(self) -> None:
        def handler(signum: int, _frame: object) -> None:
            self.q.put(("signal", signum, b""))

        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            try:
                signal.signal(sig, handler)
            except (ValueError, OSError):
                pass

    def run(self) -> int:
        if self.opts.log_path:
            try:
                self._log_fh = open(self.opts.log_path, "a", encoding="utf-8")
            except OSError as exc:
                self.event("log_open_failed", loud=True, error=str(exc))
        try:
            self.warden = WardenClient(
                self.opts.term_timeout,
                on_exit=lambda pid, code: self.q.put(("server_exited", pid, b"")),
                on_lost=lambda: self.q.put(("warden_lost", 0, b"")),
            )
        except (OSError, WardenLost) as exc:
            self.event("warden_failed", loud=True, error=str(exc))
            return 70
        self._install_signals()
        self.event("start", command=shlex.join(self.opts.command), warden=self.warden.pid, subreaper=self.warden.subreaper)
        if not self._spawn():
            self.event("exit", code=127)
            self.warden.close()
            return 127
        threading.Thread(target=self._read_client, daemon=True).start()
        try:
            while self.exit_code is None:
                try:
                    ev: Event | None = self.q.get(timeout=self._timeout())
                except queue.Empty:
                    ev = None
                if ev is not None:
                    self._handle(ev)
                    # drain whatever else is ready before housekeeping
                    while self.exit_code is None:
                        try:
                            self._handle(self.q.get_nowait())
                        except queue.Empty:
                            break
                if self.exit_code is None:
                    self._tick()
        finally:
            if self.child is not None and not self.fast_exit:
                self._stop_child(graceful=False, reason="tether exiting")
            if self.warden is not None:
                # on a client signal we do not wait: hanging up makes the warden
                # take the tree down on its own, even after we are SIGKILLed
                self.warden.close(timeout=0.0 if self.fast_exit else 10.0)
            registry.remove_entry(os.getpid())
            self.event(
                "exit",
                code=self.exit_code,
                spawns=self.stats.spawns,
                hibernations=self.stats.hibernations,
                restarts=self.stats.restarts,
                stray_stdout_lines=self.stats.stray_stdout_lines,
                forced_kills=self.stats.forced_kills,
            )
            if self._log_fh is not None:
                self._log_fh.close()
        return self.exit_code if self.exit_code is not None else 0
