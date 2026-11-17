"""Protocol-level behaviour: hibernation, restart, stdout hygiene, request bookkeeping."""

from __future__ import annotations

import json
import time

from conftest import Client, Reaper, alive, server_log, tether_argv, wait_dead


def _pid(c: Client, req_id: int) -> int:
    return int(json.loads(c.text(c.call(req_id, "pid")))["pid"])


def test_stray_stdout_is_diverted_to_stderr(env: dict[str, str]) -> None:
    c = Client(tether_argv(), env)
    c.initialize()
    assert c.text(c.call(1, "stray")) == "ok"  # Client.json-parses every stdout line
    c.close_stdin()
    c.wait(10)
    assert "console.log went to stdout by mistake" in c.stderr
    assert all(line.strip().startswith(b"{") for line in c.raw)


def test_allow_stdout_noise_passes_it_through(env: dict[str, str]) -> None:
    c = Client(tether_argv("--allow-stdout-noise"), env, strict=False)
    c.initialize()
    c.send({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "stray"}})
    time.sleep(1.0)
    assert any(b"console.log" in line for line in c.raw)
    c.proc.kill()


def test_hibernate_then_wake_transparently(env: dict[str, str], reaper: Reaper) -> None:
    c = Client(tether_argv("--idle", "600ms", "--grace", "0.3s"), env)
    c.initialize()
    first = _pid(c, 1)
    reaper.track(c.proc.pid, first)
    assert wait_dead([first], timeout=5) == [], "server should hibernate when idle"
    second = _pid(c, 2)  # the next message wakes it
    reaper.track(second)
    assert second != first
    assert c.text(c.call(3, "echo", text="still here")) == "still here"
    assert c.other == [], "the replayed initialize must not leak to the client"
    log = server_log(env)
    inits = [x for x in log if x.startswith("initialize ")]
    assert len(inits) == 2 and "mcp-tether-replay-" in inits[1]
    assert log.count("initialized") == 2
    c.close_stdin()
    assert c.wait(10) == 0


def test_buffered_burst_during_wake_keeps_order(env: dict[str, str], reaper: Reaper) -> None:
    c = Client(tether_argv("--idle", "400ms", "--grace", "0.2s"), env)
    c.initialize()
    first = _pid(c, 1)
    reaper.track(c.proc.pid, first)
    assert wait_dead([first], timeout=5) == []
    for i in range(10, 20):
        c.send({"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": "echo", "arguments": {"text": str(i)}}})
    got = [c.wait_for(i) for i in range(10, 20)]
    assert [c.text(r) for r in got] == [str(i) for i in range(10, 20)]
    c.proc.kill()


def test_no_hibernation_while_a_request_is_in_flight(env: dict[str, str], reaper: Reaper) -> None:
    c = Client(tether_argv("--idle", "300ms"), env)
    c.initialize()
    pid = _pid(c, 1)
    reaper.track(c.proc.pid, pid)
    assert c.text(c.call(2, "sleep", seconds=1.5)) == "slept"
    assert _pid(c, 3) == pid
    c.proc.kill()


def test_no_hibernation_while_server_waits_on_client(env: dict[str, str], reaper: Reaper) -> None:
    c = Client(tether_argv("--idle", "300ms"), env)
    c.initialize()
    pid = _pid(c, 1)
    reaper.track(c.proc.pid, pid)
    c.call(2, "ask")
    assert any(m.get("method") == "roots/list" for m in c.other)
    time.sleep(1.0)  # the server's roots/list is unanswered: it must stay up
    assert alive(pid)
    c.send({"jsonrpc": "2.0", "id": "srv-1", "result": {"roots": []}})
    assert wait_dead([pid], timeout=5) == []
    c.proc.kill()


def test_cancelled_request_does_not_pin_the_server(env: dict[str, str], reaper: Reaper) -> None:
    c = Client(tether_argv("--idle", "500ms", "--grace", "0.2s", "--term-timeout", "0.2s"), env)
    c.initialize()
    pid = _pid(c, 1)
    reaper.track(c.proc.pid, pid)
    c.send({"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "sleep", "arguments": {"seconds": 30}}})
    c.send({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {"requestId": 7}})
    assert wait_dead([pid], timeout=5) == []
    c.proc.kill()


def test_restart_after_crash_errors_inflight_then_recovers(env: dict[str, str], reaper: Reaper) -> None:
    c = Client(tether_argv("--restart", "1", "--grace", "0.3s"), env)
    c.initialize()
    first = _pid(c, 1)
    reaper.track(c.proc.pid, first)
    c.send({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "crash"}})
    err = c.wait_for(5)
    assert err["error"]["code"] == -32603 and "restarted" in err["error"]["message"]
    second = _pid(c, 6)
    reaper.track(second)
    assert second != first
    # restarts exhausted: the next crash ends the session with the server's code
    c.send({"jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": {"name": "crash"}})
    assert "exit code 3" in c.wait_for(8)["error"]["message"]
    assert c.wait(10) == 3
    assert sum(1 for x in server_log(env) if x.startswith("initialize ")) == 2


def test_wake_with_no_initialize_seen_just_forwards(env: dict[str, str], reaper: Reaper) -> None:
    c = Client(tether_argv("--idle", "300ms", "--grace", "0.2s"), env)
    resp = c.request(1, "tools/list")  # a client that skips initialize (the fake allows it)
    assert resp["result"]["tools"]
    time.sleep(1.2)
    assert c.request(2, "tools/list")["result"]["tools"]
    c.proc.kill()
