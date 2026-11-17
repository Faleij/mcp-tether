"""``mcp-tether ps``: what is running, what is tethered, what has been orphaned."""

from __future__ import annotations

import os
import re
import time
from dataclasses import dataclass
from typing import Any

from . import procs, registry
from .supervisor import LAUNCHERS

_MCP_HINT = re.compile(r"(^|[-_/@.])mcp([-_/@.]|$)", re.IGNORECASE)
_SELF_HINT = re.compile(r"(^|[/\s])(mcp-tether|mcp_tether)(\s|$)")


@dataclass
class Tethered:
    name: str
    tether_pid: int
    client_pid: int | None
    server_pid: int | None
    state: str
    alive: bool
    tree_rss_kb: int
    uptime_s: float
    hibernations: int
    restarts: int
    stray_stdout_lines: int


@dataclass
class Loose:
    pid: int
    ppid: int
    parent: str
    orphaned: bool
    tree_rss_kb: int
    tree_size: int
    command: str


def _tree_rss(snap: dict[int, procs.Proc], pid: int) -> tuple[int, int]:
    members = {pid} | procs.descendants(snap, pid)
    return sum(snap[p].rss_kb for p in members if p in snap), len(members)


def tethered(snap: dict[int, procs.Proc], prune: bool = True) -> list[Tethered]:
    out: list[Tethered] = []
    now = time.time()
    for e in registry.read_entries():
        tp = e.get("tether_pid")
        if not isinstance(tp, int):
            continue
        alive = tp in snap and snap[tp].state not in ("Z", "X")
        if not alive and prune:
            try:
                os.unlink(str(e["_file"]))
            except (OSError, KeyError):
                pass
        rss, _ = _tree_rss(snap, tp) if alive else (0, 0)
        sp = e.get("server_pid")
        out.append(
            Tethered(
                name=str(e.get("name", "?")),
                tether_pid=tp,
                client_pid=e.get("client_pid") if isinstance(e.get("client_pid"), int) else None,
                server_pid=sp if isinstance(sp, int) else None,
                state=str(e.get("state", "?")) if alive else "dead (stale entry)",
                alive=alive,
                tree_rss_kb=rss,
                uptime_s=now - float(e.get("started", now)),
                hibernations=int(e.get("hibernations", 0)),
                restarts=int(e.get("restarts", 0)),
                stray_stdout_lines=int(e.get("stray_stdout_lines", 0)),
            )
        )
    return out


def _under_tether(snap: dict[int, procs.Proc], pid: int) -> bool:
    seen: set[int] = set()
    cur = snap.get(pid)
    while cur is not None and cur.pid not in seen and cur.ppid > 0:
        seen.add(cur.pid)
        parent = snap.get(cur.ppid)
        if parent is None:
            return False
        if _SELF_HINT.search(parent.command):
            return True
        cur = parent
    return False


def identity_token(command: str) -> str:
    """The program, or the script/package it runs when the program is a launcher."""
    tokens = command.split()
    if not tokens:
        return ""
    head = os.path.basename(tokens[0])
    if head in LAUNCHERS or head.startswith("python3."):
        for tok in tokens[1:6]:
            if not tok.startswith("-") and tok not in ("run", "exec", "x", "dlx", "tool"):
                return tok
    return tokens[0]


def looks_like_mcp(command: str) -> bool:
    """'mcp' as a delimited part of the program or package name, nowhere else.

    A client started with a prompt that mentions MCP, or an editor with notes-on-mcp.md
    open, must not look like a server.
    """
    return bool(_MCP_HINT.search(identity_token(command)))


def is_adopter(p: procs.Proc | None) -> bool:
    """True if ``p`` is a process that adopts orphans (init, launchd, systemd --user)."""
    if p is None or p.pid == 1:
        return True
    parts = p.command.split()
    first = os.path.basename(parts[0]) if parts else ""
    return first in {"init", "launchd"} or (first == "systemd" and "--user" in parts)


def loose_servers(snap: dict[int, procs.Proc], signatures: list[str]) -> list[Loose]:
    """MCP-looking server processes that are not under a tether.

    A process is a candidate if its command line contains one of ``signatures``
    (server commands taken from the user's client configs) or the string "mcp".
    Only the topmost candidate of each tree is reported.
    """
    me = os.getpid()
    cands: set[int] = set()
    for p in snap.values():
        if p.pid == me or p.state in ("Z", "X") or _SELF_HINT.search(p.command):
            continue
        if p.command.startswith("["):
            continue
        if looks_like_mcp(p.command) or any(sig and sig in p.command for sig in signatures):
            cands.add(p.pid)
    tops = [pid for pid in cands if snap[pid].ppid not in cands]
    out: list[Loose] = []
    for pid in sorted(tops):
        p = snap[pid]
        if _under_tether(snap, pid):
            continue
        parent = snap.get(p.ppid)
        rss, size = _tree_rss(snap, pid)
        out.append(
            Loose(
                pid=pid,
                ppid=p.ppid,
                parent=parent.command[:60] if parent else "?",
                orphaned=is_adopter(parent),
                tree_rss_kb=rss,
                tree_size=size,
                command=p.command,
            )
        )
    return out


def signatures_from_configs(entries: list[dict[str, Any]]) -> list[str]:
    sigs: list[str] = []
    for e in entries:
        cmd = e.get("command")
        args = [a for a in e.get("args") or [] if isinstance(a, str)]
        if not isinstance(cmd, str):
            continue
        # the most specific stable token: the first arg that is not a flag (a package or script)
        for a in args:
            if not a.startswith("-") and len(a) > 3:
                sigs.append(a)
                break
        else:
            if os.path.basename(cmd) not in {"node", "python", "python3", "npx", "uvx", "uv", "docker", "bun", "deno"}:
                sigs.append(cmd)
    return sorted(set(sigs))


def fmt_kb(kb: int) -> str:
    if kb >= 1024 * 1024:
        return f"{kb / 1024 / 1024:.1f} GB"
    if kb >= 1024:
        return f"{kb / 1024:.0f} MB"
    return f"{kb} kB"


def fmt_age(seconds: float) -> str:
    s = int(seconds)
    if s >= 86400:
        return f"{s // 86400}d{(s % 86400) // 3600}h"
    if s >= 3600:
        return f"{s // 3600}h{(s % 3600) // 60}m"
    if s >= 60:
        return f"{s // 60}m"
    return f"{s}s"
