from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import tomllib
from pathlib import Path

import pytest
from conftest import ROOT

from mcp_tether import configs

TETHER = ["/opt/bin/mcp-tether"]

CLAUDE = {
    "numStartups": 12,
    "mcpServers": {
        "github": {"type": "stdio", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"],
                   "env": {"GITHUB_PERSONAL_ACCESS_TOKEN": "${GH}"}},
        "remote": {"type": "http", "url": "https://mcp.example.com/mcp"},
        "fetch": {"command": "uvx", "args": ["mcp-server-fetch"]},
    },
    "projects": {
        "/home/u/app": {"allowedTools": [], "mcpServers": {"pw": {"command": "npx", "args": ["@playwright/mcp@latest"]}}}
    },
}

CODEX = '''# Codex config
model = "gpt-5"

[mcp_servers.github]
command = "npx"   # the npm launcher
args = [
  "-y",
  "@modelcontextprotocol/server-github",  # pinned below
]
startup_timeout_sec = 20

[mcp_servers.github.env]
GITHUB_PERSONAL_ACCESS_TOKEN = "x"

[mcp_servers."my fetch"]
command = "uvx"

[mcp_servers.docs]
url = "https://mcp.example.com/mcp"

[profiles.fast]
model = "gpt-5-mini"
'''


def _write(tmp_path: Path, name: str, text: str) -> Path:
    p = tmp_path / name
    p.write_text(text, encoding="utf-8")
    return p


def test_json_wrap_selects_only_stdio_servers_everywhere(tmp_path: Path) -> None:
    path = _write(tmp_path, ".claude.json", json.dumps(CLAUDE, indent=2) + "\n")
    plan = configs.plan_file(configs.ConfigFile("claude-code", path, "json"), "wrap", TETHER, ["--idle", "10m"])
    acts = {(c.scope, c.name): c.action for c in plan.changes}
    assert acts == {
        ("mcpServers", "github"): "wrap",
        ("mcpServers", "remote"): "skip",
        ("mcpServers", "fetch"): "wrap",
        ("projects[/home/u/app]", "pw"): "wrap",
    }
    data = json.loads(plan.updated)
    gh = data["mcpServers"]["github"]
    assert gh["command"] == "/opt/bin/mcp-tether"
    assert gh["args"] == ["run", "--name", "github", "--idle", "10m", "--", "npx", "-y", "@modelcontextprotocol/server-github"]
    assert gh["env"] == {"GITHUB_PERSONAL_ACCESS_TOKEN": "${GH}"} and gh["type"] == "stdio"
    assert data["mcpServers"]["remote"] == CLAUDE["mcpServers"]["remote"]
    assert data["numStartups"] == 12 and list(data) == list(CLAUDE)  # key order kept
    assert plan.updated.endswith("\n")


def test_wrap_is_idempotent_and_unwrap_round_trips(tmp_path: Path) -> None:
    path = _write(tmp_path, ".claude.json", json.dumps(CLAUDE, indent=2) + "\n")
    cfg = configs.ConfigFile("claude-code", path, "json")
    configs.write_plan(configs.plan_file(cfg, "wrap", TETHER))
    again = configs.plan_file(cfg, "wrap", TETHER)
    assert again.actionable == [] and {c.reason for c in again.changes} >= {"already tethered"}
    configs.write_plan(configs.plan_file(cfg, "unwrap", []))
    assert json.loads(path.read_text()) == CLAUDE


def test_indent_and_trailing_newline_preserved(tmp_path: Path) -> None:
    src = {"mcpServers": {"a": {"command": "node", "args": ["s.js"]}}}
    path = _write(tmp_path, "mcp.json", json.dumps(src, indent=4))
    plan = configs.plan_file(configs.config_for_path(path), "wrap", TETHER)
    assert plan.updated.splitlines()[1].startswith("    \"mcpServers\"")
    assert not plan.updated.endswith("\n")


def test_vscode_servers_key(tmp_path: Path) -> None:
    src = {"servers": {"fs": {"type": "stdio", "command": "node", "args": ["fs.js"]}, "web": {"type": "sse", "url": "http://x"}}}
    path = _write(tmp_path, "mcp.json", json.dumps(src))
    plan = configs.plan_file(configs.ConfigFile("vscode", path, "json"), "wrap", TETHER)
    assert [(c.name, c.action) for c in plan.changes] == [("fs", "wrap"), ("web", "skip")]


def test_jsonc_is_refused_not_mangled(tmp_path: Path) -> None:
    path = _write(tmp_path, "mcp.json", '{\n  // my servers\n  "servers": {}\n}\n')
    plan = configs.plan_file(configs.config_for_path(path), "wrap", TETHER)
    assert "edit it by hand" in plan.error
    assert configs.write_plan(plan) is None


def test_only_filter(tmp_path: Path) -> None:
    path = _write(tmp_path, ".claude.json", json.dumps(CLAUDE))
    plan = configs.plan_file(configs.ConfigFile("claude-code", path, "json"), "wrap", TETHER, only={"fetch"})
    assert [c.name for c in plan.actionable] == ["fetch"]


def test_write_keeps_backup_and_mode_and_detects_races(tmp_path: Path) -> None:
    path = _write(tmp_path, "mcp.json", json.dumps({"mcpServers": {"a": {"command": "node"}}}))
    os.chmod(path, 0o600)
    plan = configs.plan_file(configs.config_for_path(path), "wrap", TETHER)
    backup = configs.write_plan(plan)
    assert backup is not None and json.loads(backup.read_text()) == {"mcpServers": {"a": {"command": "node"}}}
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert json.loads(path.read_text())["mcpServers"]["a"]["args"] == ["run", "--name", "a", "--", "node"]
    # a client rewrote the file between plan and write: refuse
    plan2 = configs.plan_file(configs.config_for_path(path), "unwrap", [])
    path.write_text(path.read_text() + " ")
    with pytest.raises(RuntimeError):
        configs.write_plan(plan2)


def test_codex_toml_surgical_rewrite(tmp_path: Path) -> None:
    path = _write(tmp_path, "config.toml", CODEX)
    plan = configs.plan_file(configs.ConfigFile("codex", path, "toml"), "wrap", TETHER, ["--restart", "2"])
    assert not plan.error, plan.error
    assert {c.name: c.action for c in plan.changes} == {"github": "wrap", "my fetch": "wrap", "docs": "skip"}
    new = tomllib.loads(plan.updated)
    assert new["mcp_servers"]["github"]["args"] == [
        "run", "--name", "github", "--restart", "2", "--", "npx", "-y", "@modelcontextprotocol/server-github"]
    assert new["mcp_servers"]["github"]["env"] == {"GITHUB_PERSONAL_ACCESS_TOKEN": "x"}
    assert new["mcp_servers"]["my fetch"]["args"] == ["run", "--name", "my fetch", "--restart", "2", "--", "uvx"]
    assert new["profiles"] == {"fast": {"model": "gpt-5-mini"}}
    # layout and comments elsewhere survive
    assert plan.updated.startswith("# Codex config\nmodel = \"gpt-5\"\n")
    assert "startup_timeout_sec = 20" in plan.updated
    configs.write_plan(plan)
    back = configs.plan_file(configs.ConfigFile("codex", path, "toml"), "unwrap", [])
    assert not back.error
    assert tomllib.loads(back.updated) == tomllib.loads(CODEX)


def test_codex_inline_table_is_refused(tmp_path: Path) -> None:
    path = _write(tmp_path, "config.toml", 'mcp_servers = { gh = { command = "npx", args = ["-y", "x"] } }\n')
    plan = configs.plan_file(configs.ConfigFile("codex", path, "toml"), "wrap", TETHER)
    assert plan.error and configs.write_plan(plan) is None


def test_header_keys() -> None:
    assert configs._header_keys('mcp_servers."my server"') == ["mcp_servers", "my server"]
    assert configs._header_keys("mcp_servers . gh") == ["mcp_servers", "gh"]
    assert configs._header_keys("a.'b.c'") == ["a", "b.c"]


def test_is_wrapped_recognises_other_launch_forms() -> None:
    assert configs.is_wrapped({"command": "uvx", "args": ["mcp-tether", "run", "--", "node", "x.js"]})
    assert configs.is_wrapped({"command": "python3", "args": ["-m", "mcp_tether", "run", "--", "node"]})
    assert not configs.is_wrapped({"command": "node", "args": ["--", "x"]})


def _cli(args: list[str], tmp_path: Path) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "PYTHONPATH": str(ROOT / "src"), "MCP_TETHER_CONFIG_HOME": str(tmp_path / "nohome")}
    return subprocess.run([sys.executable, "-m", "mcp_tether", *args], capture_output=True, text=True, env=env, cwd=tmp_path)


def _fake_tether(tmp_path: Path) -> str:
    tool = tmp_path / "bin" / "mcp-tether"
    tool.parent.mkdir(exist_ok=True)
    tool.write_text("#!/bin/sh\nexit 0\n")
    tool.chmod(0o755)
    return str(tool)


def test_cli_wrap_is_a_dry_run_until_write(tmp_path: Path) -> None:
    tether = _fake_tether(tmp_path)
    path = _write(tmp_path, "cfg.json", json.dumps({"mcpServers": {"a": {"command": "node", "args": ["s.js"]}}}))
    before = path.read_text()
    dry = _cli(["wrap", "--file", str(path), "--tether-command", tether, "--diff"], tmp_path)
    assert dry.returncode == 0 and "Dry run: 1 server(s) would be tethered" in dry.stdout
    assert f'+      "command": "{tether}",' in dry.stdout
    assert path.read_text() == before
    wet = _cli(["wrap", "--file", str(path), "--tether-command", tether, "--write"], tmp_path)
    assert wet.returncode == 0 and "backup at" in wet.stdout
    assert json.loads(path.read_text())["mcpServers"]["a"]["command"] == tether
    un = _cli(["unwrap", "--file", str(path), "--write"], tmp_path)
    assert un.returncode == 0
    assert json.loads(path.read_text()) == json.loads(before)


def test_cli_discovers_configs_under_home(tmp_path: Path) -> None:
    home = tmp_path / "nohome"
    (home / ".cursor").mkdir(parents=True)
    (home / ".cursor" / "mcp.json").write_text(json.dumps({"mcpServers": {"c": {"command": "node"}}}))
    res = _cli(["wrap", "--tether-command", _fake_tether(tmp_path)], tmp_path)
    assert "cursor" in res.stdout and "+ c: tether" in res.stdout
