"""The core promise: when the client goes, the server's whole tree goes, every way it can go."""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import time

import pytest
from conftest import CLIENT_PROC, SERVER, Client, Reaper, alive, server_log, tether_argv, wait_dead

FAST = ("--grace", "0.5s", "--term-timeout", "0.5s")
NASTY = {"FAKE_STUBBORN": "1", "FAKE_IGNORE_TERM": "1", "FAKE_SETSID": "1"}


def _launch_client(argv: list[str], env: dict[str, str], n_spawn: int) -> tuple[subprocess.Popen[bytes], dict]:
    proc = subprocess.Popen([*CLIENT_PROC, str(n_spawn), "--", *argv], stdout=subprocess.PIPE, env=env)
    assert proc.stdout is not None
    line = proc.stdout.readline()
    assert line, "client_proc died before reporting"
    return proc, json.loads(line)


def test_roundtrip_and_clean_exit(env: dict[str, str]) -> None:
    c = Client(tether_argv(), env)
    assert c.initialize()["result"]["serverInfo"]["name"] == "fake"
    tools = c.request(1, "tools/list")["result"]["tools"]
    assert "echo" in {t["name"] for t in tools}
    assert c.text(c.call(2, "echo", text="héllo")) == "héllo"
    c.close_stdin()
    assert c.wait(10) == 0
    assert c.other == []


def test_baseline_without_tether_the_tree_leaks(env: dict[str, str], reaper: Reaper) -> None:
    """The bug this project exists for, reproduced: kill the client, the server lives on."""
    client, info = _launch_client(SERVER, {**env, **NASTY}, n_spawn=2)
    server_pid = info["server"]["pid"]
    tree = [server_pid, *info["spawned"]]
    reaper.track(*tree)
    client.kill()
    client.wait()
    time.sleep(1.5)
    assert [p for p in tree if alive(p)] == tree, "without a tether every process should survive"


def test_client_sigkill_leaves_no_survivors(env: dict[str, str], reaper: Reaper) -> None:
    client, info = _launch_client(tether_argv(*FAST), {**env, **NASTY}, n_spawn=2)
    tether_pid = info["direct_child"]
    tree = [tether_pid, info["server"]["pid"], *info["spawned"]]
    reaper.track(*tree)
    assert all(alive(p) for p in tree)
    client.kill()
    client.wait()
    assert wait_dead(tree, timeout=8) == []


def test_stdin_close_escalates_to_sigkill_for_stubborn_trees(env: dict[str, str], reaper: Reaper, tmp_path) -> None:
    log = tmp_path / "events.jsonl"
    c = Client(tether_argv(*FAST, "--log", str(log)), {**env, **NASTY, "FAKE_SPAWN_AT_START": "2"})
    c.initialize()
    info = json.loads(c.text(c.call(1, "pid")))
    tree = [info["pid"], *info["children"]]
    reaper.track(c.proc.pid, *tree)
    c.close_stdin()
    assert c.wait(10) == 0
    assert wait_dead(tree, timeout=1) == []
    stopped = [json.loads(x) for x in log.read_text().splitlines() if '"stopped"' in x]
    assert stopped and stopped[-1]["forced"] == 3 and stopped[-1]["survivors"] == []


def test_sigterm_to_tether_takes_the_tree(env: dict[str, str], reaper: Reaper) -> None:
    c = Client(tether_argv(*FAST), {**env, **NASTY, "FAKE_SPAWN_AT_START": "1"})
    c.initialize()
    info = json.loads(c.text(c.call(1, "pid")))
    tree = [info["pid"], *info["children"]]
    reaper.track(c.proc.pid, *tree)
    c.proc.send_signal(signal.SIGTERM)
    assert c.wait(10) == 128 + signal.SIGTERM
    assert wait_dead(tree, timeout=1) == []


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="PR_SET_PDEATHSIG is Linux-only")
def test_sigkilled_tether_still_takes_its_direct_child(env: dict[str, str], reaper: Reaper) -> None:
    c = Client(tether_argv(*FAST), {**env, "FAKE_STUBBORN": "1", "FAKE_IGNORE_TERM": "1"})
    c.initialize()
    server_pid = json.loads(c.text(c.call(1, "pid")))["pid"]
    reaper.track(c.proc.pid, server_pid)
    c.proc.kill()
    c.wait(5)
    assert wait_dead([server_pid], timeout=5) == []


def test_server_crash_sweeps_descendants_and_propagates_exit_code(env: dict[str, str], reaper: Reaper) -> None:
    # the grandchild holds the server's stdout open, so EOF never comes: the tether
    # has to notice the direct child's exit by itself
    c = Client(tether_argv(*FAST), {**env, "FAKE_SPAWN_AT_START": "1", "FAKE_IGNORE_TERM": "1"})
    c.initialize()
    info = json.loads(c.text(c.call(1, "pid")))
    reaper.track(c.proc.pid, info["pid"], *info["children"])
    c.send({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "crash"}})
    err = c.wait_for(2, timeout=10)
    assert "exited unexpectedly (exit code 3)" in err["error"]["message"]
    assert c.wait(10) == 3
    assert wait_dead([info["pid"], *info["children"]], timeout=2) == []


@pytest.mark.skipif(not sys.platform.startswith("linux"), reason="subreaper adoption is Linux-only")
def test_setsid_escapee_is_adopted_and_killed_after_crash(env: dict[str, str], reaper: Reaper) -> None:
    c = Client(tether_argv(*FAST), {**env, **NASTY, "FAKE_SPAWN_AT_START": "1"})
    c.initialize()
    info = json.loads(c.text(c.call(1, "pid")))
    escapee = info["children"][0]
    reaper.track(c.proc.pid, info["pid"], escapee)
    c.send({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "crash"}})
    c.wait_for(2)
    assert c.wait(10) == 3
    assert wait_dead([escapee], timeout=2) == []


def test_spawn_failure_exits_127(env: dict[str, str]) -> None:
    c = Client(tether_argv(server=["/nonexistent/mcp-server-xyz"]), env)
    assert c.wait(10) == 127
    assert "spawn_failed" in c.stderr


def test_registry_lists_live_tether_and_cleans_up(env: dict[str, str]) -> None:
    c = Client(tether_argv("--name", "fake-one"), env)
    c.initialize()
    out = subprocess.run([sys.executable, "-m", "mcp_tether", "ps", "--json"], capture_output=True, text=True, env=env, check=True)
    names = [t["name"] for t in json.loads(out.stdout)["tethered"]]
    assert "fake-one" in names
    c.close_stdin()
    c.wait(10)
    home = env["MCP_TETHER_HOME"]
    assert not any(f.endswith(".json") for f in os.listdir(os.path.join(home, "run")))


def test_server_log_sees_single_initialize(env: dict[str, str]) -> None:
    c = Client(tether_argv(), env)
    c.initialize()
    c.call(1, "echo", text="x")
    c.close_stdin()
    c.wait(10)
    log = server_log(env)
    assert sum(1 for x in log if x.startswith("initialize ")) == 1


def test_claude_code_shutdown_sequence_leaves_no_survivors(env: dict[str, str], reaper: Reaper) -> None:
    """Measured on Claude Code 2.1.323: SIGINT, SIGTERM 100 ms later, SIGKILL ~450 ms after that.

    A single-process wrapper is SIGKILLed mid-cleanup by this sequence; the warden is not.
    """
    c = Client(tether_argv("--term-timeout", "1s"), {**env, **NASTY, "FAKE_SPAWN_AT_START": "2"})
    c.initialize()
    info = json.loads(c.text(c.call(1, "pid")))
    tree = [info["pid"], *info["children"]]
    reaper.track(c.proc.pid, *tree)
    c.proc.send_signal(signal.SIGINT)
    time.sleep(0.1)
    if c.proc.poll() is None:
        c.proc.send_signal(signal.SIGTERM)
    time.sleep(0.45)
    if c.proc.poll() is None:
        c.proc.kill()
    c.wait(5)
    assert wait_dead(tree, timeout=6) == []


def test_process_group_kill_of_the_tether_leaves_no_survivors(env: dict[str, str], reaper: Reaper) -> None:
    c = Client(tether_argv("--term-timeout", "0.5s"), {**env, **NASTY, "FAKE_SPAWN_AT_START": "1"}, new_session=True)
    c.initialize()
    info = json.loads(c.text(c.call(1, "pid")))
    tree = [info["pid"], *info["children"]]
    reaper.track(c.proc.pid, *tree)
    os.killpg(c.proc.pid, signal.SIGKILL)  # some clients kill the whole group, hard
    c.wait(5)
    assert wait_dead(tree, timeout=6) == []


def test_tether_sigkill_mid_session_leaves_no_survivors(env: dict[str, str], reaper: Reaper) -> None:
    c = Client(tether_argv("--term-timeout", "0.5s"), {**env, **NASTY, "FAKE_SPAWN_AT_START": "2"})
    c.initialize()
    info = json.loads(c.text(c.call(1, "pid")))
    tree = [info["pid"], *info["children"]]
    reaper.track(c.proc.pid, *tree)
    c.proc.kill()
    c.wait(5)
    assert wait_dead(tree, timeout=6) == []
