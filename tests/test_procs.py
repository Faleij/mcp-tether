from __future__ import annotations

import os
import subprocess
import sys

import pytest

from mcp_tether import procs, survey
from mcp_tether.cli import fmt_duration, parse_duration
from mcp_tether.supervisor import default_label, parse_message


def test_parse_proc_stat_with_hostile_comm() -> None:
    text = "4242 (we(ird) name)) S 1 4242 4242 0 -1 4194560 " + " ".join(["0"] * 12) + " 777 0 99 " + " ".join(["0"] * 20)
    parsed = procs.parse_proc_stat(text)
    assert parsed is not None
    pid, state, ppid, pgid, start, rss = parsed
    assert (pid, state, ppid, pgid) == (4242, "S", 1, 4242)
    assert start == "777" and rss == 99


def test_parse_ps_line() -> None:
    p = procs.parse_ps_line("  812     1   812 Ss    20480 Mon Nov 17 10:00:00 2026 node /x/server.js --stdio")
    assert p is not None
    assert (p.pid, p.ppid, p.pgid, p.state, p.rss_kb) == (812, 1, 812, "S", 20480)
    assert p.start == "Mon Nov 17 10:00:00 2026" and p.command == "node /x/server.js --stdio"
    assert procs.parse_ps_line("garbage") is None


def test_snapshot_sees_this_process() -> None:
    snap = procs.snapshot()
    me = snap[os.getpid()]
    assert me.ppid == os.getppid() and me.pgid == os.getpgid(0)


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="compares /proc with ps")
def test_proc_and_ps_backends_agree() -> None:
    a, b = procs.proc_snapshot(), procs.ps_snapshot()
    me = os.getpid()
    assert (a[me].ppid, a[me].pgid) == (b[me].ppid, b[me].pgid)


def test_descendants_and_collect_tree_never_include_self() -> None:
    child = subprocess.Popen([sys.executable, "-c", "import subprocess,sys,time; subprocess.Popen([sys.executable,'-c','import time; time.sleep(30)']); time.sleep(30)"],
                             start_new_session=True)
    try:
        import time

        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not procs.descendants(procs.snapshot(), child.pid):
            time.sleep(0.05)
        snap = procs.snapshot()
        kids = procs.descendants(snap, child.pid)
        assert len(kids) == 1
        pids, groups = procs.collect_tree(child.pid, child.pid, include_adopted=False)
        assert pids == {child.pid, *kids} and os.getpid() not in pids
        assert groups == {child.pid} and os.getpgid(0) not in groups
        report = procs.terminate_tree(pids, groups, 2.0, on_poll=child.poll)
        assert report.survivors == [] and report.forced == []
    finally:
        child.kill()
        child.wait()


def test_survey_flags_orphans_and_ignores_tethered() -> None:
    P = procs.Proc
    snap = {
        1: P(1, 0, 1, "S", 0, "", "/sbin/init"),
        10: P(10, 1, 10, "S", 0, "", "/usr/bin/claude"),
        11: P(11, 10, 11, "S", 0, "", "/opt/bin/mcp-tether run --name gh -- node gh-mcp.js"),
        12: P(12, 11, 12, "S", 50_000, "", "node gh-mcp.js"),
        20: P(20, 1, 20, "S", 300_000, "", "node /home/u/.npm/_npx/abc/node_modules/.bin/mcp-server-playwright"),
        21: P(21, 20, 20, "S", 600_000, "", "chrome --headless"),
        30: P(30, 10, 30, "S", 40_000, "", "uvx mcp-server-fetch"),
        40: P(40, 1, 40, "S", 1_000, "", "python my_tool_server.py"),
        50: P(50, 1, 50, "S", 1_000, "", "/usr/lib/systemd/systemd --user"),
        51: P(51, 50, 51, "S", 1_000, "", "node context7-mcp"),
        60: P(60, 1, 60, "S", 1_000, "", "timeout 5400 claude -p Read the MCP docs and fix mcp-server issues"),
        61: P(61, 1, 61, "S", 1_000, "", "vim notes-on-mcp-architecture.md"),
    }
    loose = {x.pid: x for x in survey.loose_servers(snap, ["my_tool_server.py"])}
    assert set(loose) == {20, 30, 40, 51}  # 12 is under a tether
    assert loose[20].orphaned and loose[20].tree_size == 2 and loose[20].tree_rss_kb == 900_000
    assert not loose[30].orphaned
    assert loose[40].orphaned  # matched through the config signature, not the "mcp" hint
    assert loose[51].orphaned  # adopted by systemd --user


@pytest.mark.parametrize("cmd,hit", [
    ("node /x/node_modules/.bin/mcp-server-playwright", True),
    ("node /x/node_modules/@playwright/mcp/cli.js", True),
    ("/usr/local/bin/github-mcp-server stdio", True),
    ("python -m mcp_server_git", True),
    ("uvx mcp-server-fetch", True),
    ("claude -p fix the MCP server", False),
    ("/usr/bin/mcpd", False),
])
def test_looks_like_mcp(cmd: str, hit: bool) -> None:
    assert survey.looks_like_mcp(cmd) is hit


def test_signatures_from_configs() -> None:
    sigs = survey.signatures_from_configs([
        {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"]},
        {"command": "/opt/my-server"},
        {"command": "node"},
    ])
    assert sigs == ["/opt/my-server", "@modelcontextprotocol/server-github"]


@pytest.mark.parametrize("text,seconds", [("30", 30), ("30s", 30), ("10m", 600), ("1h", 3600), ("250ms", 0.25), ("1.5m", 90)])
def test_parse_duration(text: str, seconds: float) -> None:
    assert parse_duration(text) == pytest.approx(seconds)


def test_fmt_duration_round_trips() -> None:
    for s in (0.5, 30, 600, 3600, 90):
        assert parse_duration(fmt_duration(s)) == pytest.approx(s)


@pytest.mark.parametrize("argv,label", [
    (["npx", "-y", "@modelcontextprotocol/server-github"], "@modelcontextprotocol/server-github"),
    (["uvx", "mcp-server-fetch"], "mcp-server-fetch"),
    (["python3", "-u", "/srv/tools/server.py"], "server.py"),
    (["/usr/local/bin/github-mcp-server", "stdio"], "github-mcp-server"),
])
def test_default_label(argv: list[str], label: str) -> None:
    assert default_label(argv) == label


def test_parse_message() -> None:
    assert parse_message(b'{"jsonrpc":"2.0","id":1}\n') == [{"jsonrpc": "2.0", "id": 1}]
    assert parse_message(b'[{"id":1},{"id":2}]') == [{"id": 1}, {"id": 2}]
    assert parse_message(b"42\n") is None
    assert parse_message(b"Server listening on stdio\n") is None
    assert parse_message(b"\xff\xfe") is None
