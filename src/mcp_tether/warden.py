"""The warden: a forked helper that owns the server's process tree.

Why a second process? Clients do not wait for us. Measured on Claude Code 2.1.323: an MCP
server process gets SIGINT, then SIGTERM 100 ms later, then SIGKILL about 0.45 s after that,
and stdin is never closed first. Cleanup code that lives in the process the client kills cannot
be guaranteed to finish, so it lives here instead:

* forked from the tether before any thread exists (so the fork is safe and nearly free:
  memory pages are shared copy-on-write),
* moved to its own session, so a process-group kill aimed at the tether misses it,
* the Linux child subreaper, so descendants that double-fork or setsid() stay ours,
* the parent of the server, with PR_SET_PDEATHSIG on the server as a last resort.

The tether and the warden share a socketpair. The tether dying for any reason, SIGKILL
included, closes its end; the warden sees EOF at once and takes the whole tree down.

Protocol: JSON lines. ``spawn`` carries the server's stdin-read and stdout-write fds as
SCM_RIGHTS ancillary data, so the tether keeps proxying the protocol itself.

    tether -> warden  {"op": "spawn", "argv": [...], "env": {...} | null}   + 2 fds
                      {"op": "stop", "pid": N, "grace": s, "term": s}
    warden -> tether  {"ev": "ready", "pid": N, "subreaper": bool}
                      {"ev": "spawned", "pid": N} | {"ev": "spawn_failed", "error": "..."}
                      {"ev": "exited", "pid": N, "code": C}          (asynchronous)
                      {"ev": "stopped", "pid": N, "code": C, "tree": n, "forced": [...], "survivors": [...]}
"""

from __future__ import annotations

import collections
import json
import os
import queue
import selectors
import signal
import socket
import subprocess
import threading
import time
from collections.abc import Callable
from typing import Any

from . import procs

_RECV = 65536


def _send(sock: socket.socket, msg: dict[str, Any], fds: list[int] | None = None) -> None:
    data = (json.dumps(msg) + "\n").encode()
    if fds:
        socket.send_fds(sock, [data], fds)
    else:
        sock.sendall(data)


# =========================================================================== warden side


class _Warden:
    def __init__(self, ctl: socket.socket, term_timeout: float) -> None:
        self.ctl = ctl
        self.term_timeout = term_timeout
        self.servers: dict[int, subprocess.Popen[bytes]] = {}
        self.reported: set[int] = set()
        self.fds: collections.deque[int] = collections.deque()
        self.buf = b""
        self.dying = False
        self.sigchld = True
        self.ctl_open = True
        self.subreaper = False

    def say(self, msg: dict[str, Any]) -> None:
        if not self.ctl_open:
            return
        try:
            _send(self.ctl, msg)
        except OSError:
            self.ctl_open = False

    # ------------------------------------------------------------------ ops

    def op_spawn(self, msg: dict[str, Any]) -> None:
        if len(self.fds) < 2:
            self.say({"ev": "spawn_failed", "error": "internal: spawn without pipe fds"})
            return
        stdin_r, stdout_w = self.fds.popleft(), self.fds.popleft()
        env = msg.get("env")
        try:
            p = subprocess.Popen(
                msg["argv"],
                stdin=stdin_r,
                stdout=stdout_w,
                stderr=None,  # inherited: the client keeps seeing server logs
                start_new_session=True,
                preexec_fn=procs.pdeathsig_preexec(),
                env={**os.environ, **env} if isinstance(env, dict) else None,
            )
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            self.say({"ev": "spawn_failed", "error": str(exc)})
            return
        finally:
            os.close(stdin_r)
            os.close(stdout_w)
        self.servers[p.pid] = p
        self.say({"ev": "spawned", "pid": p.pid})

    def op_stop(self, msg: dict[str, Any]) -> None:
        pid = int(msg["pid"])
        p = self.servers.get(pid)
        grace = float(msg.get("grace", 0))
        term = float(msg.get("term", self.term_timeout))
        if p is not None and grace > 0:
            deadline = time.monotonic() + grace
            while p.poll() is None and time.monotonic() < deadline:
                time.sleep(0.02)
        report = self.take_down(pid, term)
        self.reported.add(pid)
        self.servers.pop(pid, None)
        self.say({"ev": "stopped", "pid": pid, "code": p.returncode if p else None, **report})

    # ------------------------------------------------------------------ killing

    def take_down(self, pid: int, term: float) -> dict[str, Any]:
        p = self.servers.get(pid)
        pids, groups = procs.collect_tree(pid, pid, include_adopted=self.subreaper)
        poll: Callable[[], object] | None = p.poll if p is not None else None
        report = procs.terminate_tree(pids, groups, term, on_poll=poll)
        if p is not None and p.poll() is None:
            try:
                p.kill()
                p.wait(timeout=2)
            except (OSError, subprocess.TimeoutExpired):
                pass
        procs.reap_adopted(exclude=list(self.servers))
        return {"tree": len(report.targeted), "forced": report.forced, "survivors": report.survivors}

    def take_down_everything(self) -> None:
        for pid in list(self.servers):
            self.take_down(pid, self.term_timeout)
            self.servers.pop(pid, None)
        if self.subreaper:  # anything still adopted by us
            pids, groups = procs.collect_tree(os.getpid(), None, include_adopted=True)
            pids.discard(os.getpid())
            if pids:
                procs.terminate_tree(pids, groups, self.term_timeout)
            procs.reap_adopted()

    # ------------------------------------------------------------------ loop

    def handle_line(self, line: bytes) -> None:
        try:
            msg = json.loads(line)
        except ValueError:
            return
        if not isinstance(msg, dict):
            return
        op = msg.get("op")
        if op == "spawn":
            self.op_spawn(msg)
        elif op == "stop":
            self.op_stop(msg)

    def run(self) -> None:
        self.subreaper = procs.become_subreaper()
        self.say({"ev": "ready", "pid": os.getpid(), "subreaper": self.subreaper})
        sel = selectors.DefaultSelector()
        sel.register(self.ctl, selectors.EVENT_READ)
        while True:
            if sel.select(timeout=0.25):
                try:
                    data, fds, _flags, _addr = socket.recv_fds(self.ctl, _RECV, 8)
                except InterruptedError:
                    continue
                except OSError:
                    data, fds = b"", []
                self.fds.extend(fds)
                if not data:
                    # the tether is gone (exit, crash or SIGKILL): nothing may outlive it
                    self.ctl_open = False
                    self.take_down_everything()
                    return
                self.buf += data
                while b"\n" in self.buf:
                    line, self.buf = self.buf.split(b"\n", 1)
                    self.handle_line(line)
            for pid, p in list(self.servers.items()):
                if pid not in self.reported and p.poll() is not None:
                    self.reported.add(pid)
                    self.say({"ev": "exited", "pid": pid, "code": p.returncode})
            if self.subreaper and self.sigchld:
                self.sigchld = False  # only scan /proc when a child actually changed state
                procs.reap_adopted(exclude=list(self.servers))
            if self.dying:
                self.take_down_everything()
                return


def _warden_entry(ctl: socket.socket, term_timeout: float) -> None:
    """Runs in the forked child. Never returns: always os._exit."""
    code = 0
    try:
        os.setsid()
        # We inherited the client's stdin/stdout pipes through fork. Holding them would
        # keep the client from seeing EOF when the tether exits, so drop them now.
        devnull = os.open(os.devnull, os.O_RDWR)
        os.dup2(devnull, 0)
        os.dup2(devnull, 1)
        os.close(devnull)
        w = _Warden(ctl, term_timeout)

        def _die(_sig: int, _frame: object) -> None:
            w.dying = True

        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(sig, _die)
        signal.signal(signal.SIGPIPE, signal.SIG_IGN)

        def _child(_sig: int, _frame: object) -> None:
            w.sigchld = True

        signal.signal(signal.SIGCHLD, _child)
        w.run()
    except BaseException:  # noqa: BLE001 - nothing may escape a forked child
        code = 1
    finally:
        os._exit(code)


# =========================================================================== tether side


class ServerHandle:
    """What the tether holds for one running server: Popen-like, but owned by the warden."""

    def __init__(self, pid: int, stdin_fd: int, stdout_fd: int) -> None:
        self.pid = pid
        self.stdin_fd: int | None = stdin_fd
        self.stdout_fd = stdout_fd
        self.returncode: int | None = None
        self._exited = threading.Event()

    def set_exit(self, code: int | None) -> None:
        if self.returncode is None:
            self.returncode = code
        self._exited.set()

    def poll(self) -> int | None:
        return self.returncode if self._exited.is_set() else None

    def wait(self, timeout: float) -> int | None:
        self._exited.wait(timeout)
        return self.poll()

    def write(self, data: bytes) -> None:
        if self.stdin_fd is None:
            raise BrokenPipeError("server stdin closed")
        view = memoryview(data)
        while view:
            n = os.write(self.stdin_fd, view)
            view = view[n:]

    def close_stdin(self) -> None:
        if self.stdin_fd is not None:
            try:
                os.close(self.stdin_fd)
            except OSError:
                pass
            self.stdin_fd = None


class WardenLost(RuntimeError):
    pass


class WardenClient:
    """Fork a warden and talk to it. Create it before starting any thread."""

    def __init__(self, term_timeout: float, on_exit: Callable[[int, int | None], None], on_lost: Callable[[], None]) -> None:
        parent_end, child_end = socket.socketpair()
        pid = os.fork()
        if pid == 0:  # pragma: no cover - runs in the forked child
            parent_end.close()
            _warden_entry(child_end, term_timeout)
        child_end.close()
        self.pid = pid
        self.sock = parent_end
        self.on_exit = on_exit
        self.on_lost = on_lost
        self.replies: queue.Queue[dict[str, Any]] = queue.Queue()
        self.handles: dict[int, ServerHandle] = {}
        self.lock = threading.Lock()
        self.alive = True
        self.closing = False
        self.subreaper = False
        self._buf = b""
        ready = self._read_one(timeout=10)
        if ready is None or ready.get("ev") != "ready":
            raise WardenLost("warden did not start")
        self.subreaper = bool(ready.get("subreaper"))
        threading.Thread(target=self._reader, daemon=True).start()

    def _read_one(self, timeout: float) -> dict[str, Any] | None:
        self.sock.settimeout(timeout)
        try:
            while b"\n" not in self._buf:
                chunk = self.sock.recv(_RECV)
                if not chunk:
                    return None
                self._buf += chunk
        except OSError:
            return None
        finally:
            self.sock.settimeout(None)
        line, self._buf = self._buf.split(b"\n", 1)
        msg = json.loads(line)
        return msg if isinstance(msg, dict) else None

    def _reader(self) -> None:
        while True:
            while b"\n" in self._buf:
                line, self._buf = self._buf.split(b"\n", 1)
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(msg, dict):
                    continue
                if msg.get("ev") == "exited":
                    pid = int(msg["pid"])
                    code = msg.get("code")
                    h = self.handles.get(pid)
                    if h is not None:
                        h.set_exit(code if isinstance(code, int) else None)
                    self.on_exit(pid, code if isinstance(code, int) else None)
                else:
                    self.replies.put(msg)
            try:
                chunk = self.sock.recv(_RECV)
            except OSError:
                chunk = b""
            if not chunk:
                self.alive = False
                self.replies.put({"ev": "lost"})
                if not self.closing:
                    self.on_lost()
                return
            self._buf += chunk

    def _request(self, msg: dict[str, Any], timeout: float, fds: list[int] | None = None) -> dict[str, Any]:
        with self.lock:
            if not self.alive:
                raise WardenLost("warden is gone")
            try:
                _send(self.sock, msg, fds)
            except OSError as exc:
                raise WardenLost(str(exc)) from exc
            try:
                reply = self.replies.get(timeout=timeout)
            except queue.Empty as exc:
                raise WardenLost(f"no reply to {msg.get('op')}") from exc
        if reply.get("ev") == "lost":
            raise WardenLost("warden is gone")
        return reply

    def spawn(self, argv: list[str], env: dict[str, str] | None) -> ServerHandle | str:
        stdin_r, stdin_w = os.pipe()
        stdout_r, stdout_w = os.pipe()
        try:
            reply = self._request({"op": "spawn", "argv": argv, "env": env}, timeout=30, fds=[stdin_r, stdout_w])
        finally:
            os.close(stdin_r)  # the warden has its own copies now
            os.close(stdout_w)
        if reply.get("ev") != "spawned":
            os.close(stdin_w)
            os.close(stdout_r)
            return str(reply.get("error", "spawn failed"))
        h = ServerHandle(int(reply["pid"]), stdin_w, stdout_r)
        self.handles[h.pid] = h
        return h

    def stop(self, handle: ServerHandle, grace: float, term: float) -> dict[str, Any]:
        reply = self._request({"op": "stop", "pid": handle.pid, "grace": grace, "term": term}, timeout=grace + term + 10)
        code = reply.get("code")
        handle.set_exit(code if isinstance(code, int) else handle.returncode)
        self.handles.pop(handle.pid, None)
        return reply

    def close(self, timeout: float = 10.0) -> None:
        """Hang up; the warden sweeps whatever is left and exits."""
        self.closing = True
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        self.sock.close()
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                got, _ = os.waitpid(self.pid, os.WNOHANG)
            except ChildProcessError:
                return
            if got:
                return
            time.sleep(0.02)
