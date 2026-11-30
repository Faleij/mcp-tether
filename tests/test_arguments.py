"""Command-line arguments that used to be accepted and then behaved badly."""

from __future__ import annotations

import subprocess
import sys

import pytest

from conftest import ROOT


def _cli(*args: str) -> subprocess.CompletedProcess[str]:
    env = {"PYTHONPATH": str(ROOT / "src"), "PATH": "/usr/bin:/bin"}
    return subprocess.run(
        [sys.executable, "-m", "mcp_tether", *args],
        capture_output=True, text=True, timeout=20, env=env, stdin=subprocess.DEVNULL,
    )


@pytest.mark.parametrize("sub", ["run", "wrap"])
@pytest.mark.parametrize("value", ["0", "0s", "0ms", "0.0m"])
def test_idle_zero_is_refused(sub: str, value: str) -> None:
    # `--idle 0` hibernated the server ~13 ms after it spawned, before the client said anything.
    tail = ["--", sys.executable, "-c", "pass"] if sub == "run" else ["--tether-command", "/abs/t", "--file", "/nonexistent.json"]
    r = _cli(sub, "--idle", value, *tail)
    assert r.returncode == 2
    assert "must be greater than zero" in r.stderr


@pytest.mark.parametrize("sub", ["run", "wrap"])
@pytest.mark.parametrize("value", ["-1", "-5"])
def test_negative_restart_is_refused(sub: str, value: str) -> None:
    tail = ["--", sys.executable, "-c", "pass"] if sub == "run" else ["--tether-command", "/abs/t", "--file", "/nonexistent.json"]
    r = _cli(sub, f"--restart={value}", *tail)
    assert r.returncode == 2
    assert "must be 0 or more" in r.stderr


def test_restart_not_a_number_still_a_clean_error() -> None:
    r = _cli("run", "--restart", "x", "--", sys.executable, "-c", "pass")
    assert r.returncode == 2
    assert "not a whole number" in r.stderr


def test_valid_idle_and_zero_restart_still_accepted() -> None:
    r = _cli("run", "--idle", "1s", "--restart", "0", "--", sys.executable, "-c", "pass")
    assert r.returncode == 0, r.stderr
