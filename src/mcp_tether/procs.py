"""Process-table access and tree termination.

Linux reads ``/proc`` directly (fast, no subprocess). Everything else uses ``ps``,
which is identical on macOS and BSD for the columns we ask for.

The kill logic is deliberately conservative. It signals individual pids that are
provably part of the tree, and it signals a whole process group only when every
member of that group is in the tree. It never signals the caller's own pid or group.
"""

from __future__ import annotations

import ctypes
import os
import signal
import subprocess
import sys
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass

IS_LINUX = sys.platform.startswith("linux")

PR_SET_PDEATHSIG = 1
PR_SET_CHILD_SUBREAPER = 36


@dataclass(frozen=True)
class Proc:
    pid: int
    ppid: int
    pgid: int
    state: str  # one-letter state ("R", "S", "Z", ...); "" when unknown
    rss_kb: int
    start: str  # opaque start-time token, used to detect pid reuse
    command: str


# --------------------------------------------------------------------------- snapshot


def snapshot() -> dict[int, Proc]:
    """Return every visible process, keyed by pid."""
    if IS_LINUX and os.path.isdir("/proc"):
        return proc_snapshot()
    return ps_snapshot()


def _page_kb() -> int:
    try:
        return max(1, os.sysconf("SC_PAGE_SIZE") // 1024)
    except (ValueError, OSError):
        return 4


def parse_proc_stat(text: str) -> tuple[int, str, int, int, str, int] | None:
    """Parse /proc/<pid>/stat into (pid, state, ppid, pgid, starttime, rss_pages).

    ``comm`` may contain spaces and parentheses, so split at the last ')'.
    """
    try:
        head, _, rest = text.rpartition(")")
        pid = int(head.split("(", 1)[0])
        fields = rest.split()
        return pid, fields[0], int(fields[1]), int(fields[2]), fields[19], int(fields[21])
    except (ValueError, IndexError):
        return None


def proc_snapshot(root: str = "/proc") -> dict[int, Proc]:
    out: dict[int, Proc] = {}
    page_kb = _page_kb()
    for name in os.listdir(root):
        if not name.isdigit():
            continue
        base = os.path.join(root, name)
        try:
            with open(os.path.join(base, "stat"), encoding="utf-8", errors="replace") as fh:
                parsed = parse_proc_stat(fh.read())
            if parsed is None:
                continue
            with open(os.path.join(base, "cmdline"), "rb") as fb:
                raw = fb.read()
        except OSError:
            continue  # raced with exit, or not ours to read
        pid, state, ppid, pgid, start, rss_pages = parsed
        command = " ".join(p.decode("utf-8", "replace") for p in raw.split(b"\0") if p)
        if not command:
            command = "[" + _comm(base) + "]"
        out[pid] = Proc(pid, ppid, pgid, state, rss_pages * page_kb, start, command)
    return out


def _comm(base: str) -> str:
    try:
        with open(os.path.join(base, "comm"), encoding="utf-8", errors="replace") as fh:
            return fh.read().strip()
    except OSError:
        return "?"


def parse_ps_line(line: str) -> Proc | None:
    """Parse one line of ``ps -axo pid=,ppid=,pgid=,stat=,rss=,lstart=,command=``.

    ``lstart`` is always five whitespace-separated tokens ("Mon Nov 17 10:00:00 2026").
    """
    parts = line.split(None, 10)
    if len(parts) < 10:
        return None
    try:
        pid, ppid, pgid = int(parts[0]), int(parts[1]), int(parts[2])
        rss = int(parts[4])
    except ValueError:
        return None
    command = parts[10] if len(parts) > 10 else ""
    return Proc(pid, ppid, pgid, parts[3][:1], rss, " ".join(parts[5:10]), command)


def ps_snapshot() -> dict[int, Proc]:
    try:
        res = subprocess.run(
            ["ps", "-axo", "pid=,ppid=,pgid=,stat=,rss=,lstart=,command="],
            capture_output=True,
            text=True,
            errors="replace",
            env={**os.environ, "LC_ALL": "C"},
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return {}
    out: dict[int, Proc] = {}
    for line in res.stdout.splitlines():
        p = parse_ps_line(line)
        if p is not None:
            out[p.pid] = p
    return out


def children_map(snap: dict[int, Proc]) -> dict[int, list[int]]:
    kids: dict[int, list[int]] = {}
    for p in snap.values():
        kids.setdefault(p.ppid, []).append(p.pid)
    return kids


def descendants(snap: dict[int, Proc], root: int) -> set[int]:
    """All pids below ``root`` (not including it)."""
    kids = children_map(snap)
    out: set[int] = set()
    stack = list(kids.get(root, []))
    while stack:
        pid = stack.pop()
        if pid in out or pid == root:
            continue
        out.add(pid)
        stack.extend(kids.get(pid, []))
    return out


# --------------------------------------------------------------------------- liveness


def pid_alive(pid: int) -> bool:
    """True if ``pid`` exists and is not a zombie."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    if IS_LINUX:
        try:
            with open(f"/proc/{pid}/stat", encoding="utf-8", errors="replace") as fh:
                parsed = parse_proc_stat(fh.read())
            if parsed is not None and parsed[1] in ("Z", "X"):
                return False
        except OSError:
            return False
    return True


def reap(pid: int) -> None:
    """Collect ``pid`` if it is our exited child; harmless otherwise."""
    try:
        os.waitpid(pid, os.WNOHANG)
    except (ChildProcessError, OSError):
        pass


def reap_adopted(exclude: Iterable[int] = ()) -> list[int]:
    """Collect zombie children of this process (Linux subreaper adoptees).

    ``exclude`` lists pids owned by someone else's ``waitpid`` (our Popen child),
    which must not be reaped here or their exit status would be lost.
    """
    if not IS_LINUX:
        return []
    me = os.getpid()
    skip = set(exclude)
    reaped: list[int] = []
    for name in os.listdir("/proc"):
        if not name.isdigit() or int(name) in skip:
            continue
        try:
            with open(f"/proc/{name}/stat", encoding="utf-8", errors="replace") as fh:
                parsed = parse_proc_stat(fh.read())
        except OSError:
            continue
        if parsed is None or parsed[2] != me or parsed[1] not in ("Z", "X"):
            continue
        try:
            got, _ = os.waitpid(parsed[0], os.WNOHANG)
        except (ChildProcessError, OSError):
            continue
        if got:
            reaped.append(parsed[0])
    return reaped


# --------------------------------------------------------------------------- Linux prctl


def _prctl(option: int, arg: int) -> bool:
    if not IS_LINUX:
        return False
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        return int(libc.prctl(option, arg, 0, 0, 0)) == 0
    except (OSError, AttributeError):
        return False


def become_subreaper() -> bool:
    """Make orphaned descendants reparent to us instead of init (Linux >= 3.4)."""
    return _prctl(PR_SET_CHILD_SUBREAPER, 1)


def pdeathsig_preexec() -> Callable[[], None] | None:
    """A ``preexec_fn`` that makes the child get SIGKILL when we die (Linux only).

    The ctypes function is resolved here, before fork, so the child runs no imports.
    The signal fires when the *thread* that forked exits, so only fork from the
    main thread.
    """
    if not IS_LINUX:
        return None
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        prctl = libc.prctl
    except (OSError, AttributeError):
        return None
    sigkill = int(signal.SIGKILL)

    def _set() -> None:
        prctl(PR_SET_PDEATHSIG, sigkill, 0, 0, 0)

    return _set


# --------------------------------------------------------------------------- tree kill


@dataclass
class KillReport:
    targeted: list[int]
    forced: list[int]  # pids that ignored SIGTERM and needed SIGKILL
    survivors: list[int]  # pids still alive afterwards (should be empty)


def collect_tree(root_pid: int, root_pgid: int | None, include_adopted: bool) -> tuple[set[int], set[int]]:
    """Pids and safe-to-signal process groups that belong to the server tree.

    The tree is: descendants of the server, every process still in the server's
    process group (that is how orphans that never called setsid stay findable on
    macOS), and on Linux everything adopted by this subreaper.
    """
    me, my_pgid = os.getpid(), os.getpgid(0)
    snap = snapshot()
    pids: set[int] = set()
    if root_pid in snap:
        pids.add(root_pid)
    pids |= descendants(snap, root_pid)
    if root_pgid is not None and root_pgid != my_pgid:
        pids |= {p.pid for p in snap.values() if p.pgid == root_pgid}
    if include_adopted:
        pids |= descendants(snap, me)
    pids.discard(me)
    groups: set[int] = set()
    for pgid in {snap[p].pgid for p in pids if p in snap}:
        if pgid in (my_pgid, 0, 1):
            continue
        members = {p.pid for p in snap.values() if p.pgid == pgid}
        if members and members <= pids:
            groups.add(pgid)
    return pids, groups


def _signal_all(pids: Iterable[int], groups: Iterable[int], sig: int) -> None:
    for g in groups:
        try:
            os.killpg(g, sig)
        except (ProcessLookupError, PermissionError):
            pass
    for p in pids:
        try:
            os.kill(p, sig)
        except (ProcessLookupError, PermissionError):
            pass


def terminate_tree(
    pids: set[int],
    groups: set[int],
    term_timeout: float,
    on_poll: Callable[[], object] | None = None,
) -> KillReport:
    """SIGTERM everything, wait up to ``term_timeout``, then SIGKILL what is left."""
    targeted = sorted(pids)

    def alive() -> set[int]:
        if on_poll is not None:
            on_poll()
        for p in pids:
            reap(p)
        return {p for p in pids if pid_alive(p)}

    remaining = alive()
    if not remaining:
        return KillReport(targeted, [], [])
    _signal_all(remaining, groups, signal.SIGTERM)
    deadline = time.monotonic() + term_timeout
    while remaining and time.monotonic() < deadline:
        time.sleep(0.02)
        remaining = alive()
    forced = sorted(remaining)
    if remaining:
        _signal_all(remaining, groups, signal.SIGKILL)
        deadline = time.monotonic() + 2.0
        while remaining and time.monotonic() < deadline:
            time.sleep(0.02)
            remaining = alive()
    return KillReport(targeted, forced, sorted(remaining))
