"""Wrapping a config entry whose shape is wrong must not rewrite it into something broken."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

from conftest import ROOT


def _wrap(path: Path, *extra: str) -> subprocess.CompletedProcess[str]:
    env = {"PYTHONPATH": str(ROOT / "src"), "PATH": "/usr/bin:/bin"}
    return subprocess.run(
        [sys.executable, "-m", "mcp_tether", "wrap", "--tether-command", sys.executable, "--file", str(path), *extra],
        capture_output=True, text=True, timeout=20, env=env, stdin=subprocess.DEVNULL,
    )


def _cfg(tmp_path: Path, data: object) -> Path:
    p = tmp_path / "mcp.json"
    p.write_text(json.dumps(data))
    return p


@pytest.mark.parametrize(
    "entry, reason",
    [
        ({"command": "npx", "args": "-y some-pkg"}, "'args' must be an array of strings (found string)"),
        ({"command": "npx", "args": {"a": 1}}, "'args' must be an array of strings (found object)"),
        ({"command": "npx", "args": ["-y", 3]}, "found a non-string item"),
        ({"command": ["npx", "-y", "x"]}, "'command' must be a non-empty string (found array)"),
        ({"command": 7}, "'command' must be a non-empty string (found number)"),
        ({"command": ""}, "found empty string"),
        ({"args": ["x"]}, "no 'command' to wrap"),
        ("npx -y some-pkg", "entry must be an object (found string)"),
    ],
)
def test_malformed_entry_is_skipped_with_its_reason(tmp_path: Path, entry: object, reason: str) -> None:
    # args "-y pkg" used to be spread into "-", "y", " ", ... and `--write` saved that into the user's config.
    path = _cfg(tmp_path, {"mcpServers": {"a": entry}})
    before = path.read_text()
    r = _wrap(path, "--write")
    assert r.returncode == 0, r.stderr
    assert "a: skip" in r.stdout and reason in r.stdout
    assert "remote server" not in r.stdout
    assert path.read_text() == before  # nothing to write, nothing written
    assert not list(tmp_path.glob("*.bak*")) and len(list(tmp_path.iterdir())) == 1


def test_good_entries_next_to_a_bad_one_are_still_wrapped(tmp_path: Path) -> None:
    path = _cfg(tmp_path, {"mcpServers": {"bad": {"command": "npx", "args": "-y x"}, "good": {"command": "npx", "args": ["-y", "x"]}}})
    r = _wrap(path, "--write")
    assert r.returncode == 0, r.stderr
    data = json.loads(path.read_text())
    assert data["mcpServers"]["bad"] == {"command": "npx", "args": "-y x"}
    assert data["mcpServers"]["good"]["command"] == sys.executable
    assert data["mcpServers"]["good"]["args"] == ["run", "--name", "good", "--", "npx", "-y", "x"]
    assert "bad: skip" in r.stdout and "good: tether" in r.stdout


@pytest.mark.parametrize("key", ["mcpServers", "servers"])
@pytest.mark.parametrize("value, kind", [([{"command": "npx"}], "array"), ("npx", "string"), (5, "number")])
def test_server_table_that_is_not_an_object_is_named(tmp_path: Path, key: str, value: object, kind: str) -> None:
    # `{"mcpServers": [...]}` used to read as "(no stdio servers)", i.e. as an empty config.
    r = _wrap(_cfg(tmp_path, {key: value}))
    assert r.returncode == 0, r.stderr
    assert f"'{key}' must be an object of named servers (found {kind})" in r.stdout
    assert "(no stdio servers)" not in r.stdout


def test_remote_and_null_args_are_unchanged(tmp_path: Path) -> None:
    path = _cfg(tmp_path, {"mcpServers": {"r": {"url": "https://x.example/mcp"}, "t": {"type": "http", "command": ["x"]}, "n": {"command": "npx", "args": None}}})
    r = _wrap(path)
    assert "r: skip, remote server" in r.stdout
    assert "t: skip, remote server" in r.stdout
    assert "n: tether" in r.stdout


def test_server_flag_finds_a_malformed_entry_by_name(tmp_path: Path) -> None:
    # `--server a` named a server that exists, but "no server named 'a'" was printed for a non-object entry.
    r = _wrap(_cfg(tmp_path, {"mcpServers": {"a": "npx x"}}), "--server", "a")
    assert r.returncode == 0, r.stdout + r.stderr
    assert "a: skip" in r.stdout


def test_codex_toml_with_string_args_is_skipped(tmp_path: Path) -> None:
    path = tmp_path / "config.toml"
    path.write_text('[mcp_servers.a]\ncommand = "npx"\nargs = "-y pkg"\n')
    before = path.read_text()
    r = _wrap(path, "--write")
    assert r.returncode == 0, r.stderr
    assert "a: skip, 'args' must be an array of strings (found string)" in r.stdout
    assert path.read_text() == before
