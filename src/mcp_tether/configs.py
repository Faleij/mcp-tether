"""Find MCP client configs and (un)wrap their stdio servers with mcp-tether.

Rewrites are surgical and verified:

* JSON configs are re-serialised with their detected indent; only the ``command`` and
  ``args`` of selected stdio servers change.
* Codex ``config.toml`` is edited line by line (comments and layout survive), then
  re-parsed with ``tomllib``. The result must equal the intended document exactly,
  or the file is left alone.

Nothing is written unless the caller asks; every write keeps a timestamped backup.
"""

from __future__ import annotations

import copy
import difflib
import json
import os
import re
import shutil
import sys
import tempfile
import time
import tomllib
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

TETHER_NAMES = {"mcp-tether", "mcp-tether.exe"}


# --------------------------------------------------------------------------- discovery


@dataclass(frozen=True)
class ConfigFile:
    client: str
    path: Path
    fmt: str  # "json" | "toml"


def candidate_configs(home: Path, cwd: Path) -> list[ConfigFile]:
    """Known MCP config locations, in a stable order. Existence is not checked."""
    out = [
        ConfigFile("claude-code", home / ".claude.json", "json"),
        ConfigFile("claude-code", cwd / ".mcp.json", "json"),
        ConfigFile("cursor", home / ".cursor" / "mcp.json", "json"),
        ConfigFile("cursor", cwd / ".cursor" / "mcp.json", "json"),
        ConfigFile("vscode", cwd / ".vscode" / "mcp.json", "json"),
        ConfigFile("gemini", home / ".gemini" / "settings.json", "json"),
        ConfigFile("gemini", cwd / ".gemini" / "settings.json", "json"),
        ConfigFile("windsurf", home / ".codeium" / "windsurf" / "mcp_config.json", "json"),
        ConfigFile("codex", home / ".codex" / "config.toml", "toml"),
    ]
    if sys.platform == "darwin":
        desktop = home / "Library" / "Application Support" / "Claude" / "claude_desktop_config.json"
    else:
        desktop = home / ".config" / "Claude" / "claude_desktop_config.json"
    out.append(ConfigFile("claude-desktop", desktop, "json"))
    seen: set[Path] = set()
    unique: list[ConfigFile] = []
    for c in out:
        key = c.path.resolve() if c.path.exists() else c.path
        if key not in seen:
            seen.add(key)
            unique.append(c)
    return unique


def config_for_path(path: Path) -> ConfigFile:
    fmt = "toml" if path.suffix == ".toml" else "json"
    return ConfigFile("file", path, fmt)


# --------------------------------------------------------------------------- server entries


def is_stdio(entry: Any) -> bool:
    if not isinstance(entry, dict):
        return False
    if "url" in entry or "serverUrl" in entry or "httpUrl" in entry:
        return False
    if entry.get("type") not in (None, "stdio"):
        return False
    cmd = entry.get("command")
    return isinstance(cmd, str) and bool(cmd)


def _json_type(value: Any) -> str:
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    return {str: "string", list: "array", dict: "object", type(None): "null"}.get(type(value), type(value).__name__)


def malformed_reason(entry: dict[str, Any]) -> str | None:
    """Why a local-looking entry cannot be wrapped safely, or None.

    Wrapping splices ``command`` and ``args`` into one argv. A string ``args`` would be spread into single
    characters and a non-string item would reach the OS as a number, so the entry is left alone and named.
    """
    if "url" in entry or "serverUrl" in entry or "httpUrl" in entry or entry.get("type") not in (None, "stdio"):
        return None
    if "command" not in entry:
        return "no 'command' to wrap"
    cmd = entry["command"]
    if not isinstance(cmd, str) or not cmd:
        return f"'command' must be a non-empty string (found {'empty string' if cmd == '' else _json_type(cmd)})"
    args = entry.get("args")
    if args is None:
        return None
    if not isinstance(args, list):
        return f"'args' must be an array of strings (found {_json_type(args)})"
    if not all(isinstance(a, str) for a in args):
        return "'args' must be an array of strings (found a non-string item)"
    return None


def is_wrapped(entry: dict[str, Any]) -> bool:
    cmd = entry.get("command")
    if not isinstance(cmd, str):
        return False
    if os.path.basename(cmd) in TETHER_NAMES:
        return True
    args = entry.get("args")
    # also recognise "uvx mcp-tether run ... --" and "python -m mcp_tether run ... --"
    if isinstance(args, list) and "--" in args:
        head = [a for a in args[: args.index("--")] if isinstance(a, str)]
        return "mcp-tether" in head or "mcp_tether" in head
    return False


def wrapped_entry(entry: dict[str, Any], name: str, tether: list[str], run_args: list[str]) -> dict[str, Any]:
    args = entry.get("args") or []
    new = dict(entry)
    new["command"] = tether[0]
    new["args"] = [*tether[1:], "run", "--name", name, *run_args, "--", entry["command"], *args]
    return new


def unwrapped_entry(entry: dict[str, Any]) -> dict[str, Any] | None:
    args = entry.get("args")
    if not isinstance(args, list) or "--" not in args:
        return None
    rest = args[args.index("--") + 1 :]
    if not rest or not isinstance(rest[0], str):
        return None
    new = dict(entry)
    new["command"] = rest[0]
    if rest[1:]:
        new["args"] = rest[1:]
    else:
        new.pop("args", None)
    return new


def malformed_tables(data: Any, client: str) -> Iterator[tuple[str, str]]:
    """Yield (key, json type) for a server table that is present but not an object (so it is skipped)."""
    if not isinstance(data, dict):
        return
    keys = ("mcp_servers",) if client == "codex" or "mcp_servers" in data else ("mcpServers", "servers")
    for key in keys:
        if key in data and not isinstance(data[key], dict):
            yield key, _json_type(data[key])


def server_tables(data: Any, client: str) -> Iterator[tuple[str, dict[str, Any]]]:
    """Yield (scope label, mapping of name -> server entry) for every server table."""
    if not isinstance(data, dict):
        return
    if client == "codex" or "mcp_servers" in data:
        t = data.get("mcp_servers")
        if isinstance(t, dict):
            yield "mcp_servers", t
        return
    for key in ("mcpServers", "servers"):
        t = data.get(key)
        if isinstance(t, dict):
            yield key, t
    projects = data.get("projects")
    if isinstance(projects, dict):  # ~/.claude.json keeps per-project servers here
        for proj, pdata in projects.items():
            if isinstance(pdata, dict) and isinstance(pdata.get("mcpServers"), dict):
                yield f"projects[{proj}]", pdata["mcpServers"]


# --------------------------------------------------------------------------- plan


@dataclass
class Change:
    scope: str
    name: str
    action: str  # "wrap" | "unwrap" | "skip"
    reason: str = ""
    before: dict[str, Any] | None = None
    after: dict[str, Any] | None = None


@dataclass
class FilePlan:
    config: ConfigFile
    changes: list[Change] = field(default_factory=list)
    original: str = ""
    updated: str = ""
    error: str = ""
    names: set[str] = field(default_factory=set)  # every server name in the file, before --server filtering

    @property
    def actionable(self) -> list[Change]:
        return [c for c in self.changes if c.action in ("wrap", "unwrap")]

    def diff(self) -> str:
        return "".join(
            difflib.unified_diff(
                self.original.splitlines(keepends=True),
                self.updated.splitlines(keepends=True),
                fromfile=str(self.config.path),
                tofile=str(self.config.path) + " (mcp-tether)",
            )
        )


def _plan_entries(
    data: Any,
    client: str,
    mode: str,
    only: set[str],
    tether: list[str],
    run_args: list[str],
    seen: set[str] | None = None,
) -> list[Change]:
    changes: list[Change] = []
    for key, kind in malformed_tables(data, client):
        changes.append(Change(key, f"<{key}>", "skip", f"'{key}' must be an object of named servers (found {kind})"))
    for scope, table in server_tables(data, client):
        for name in list(table):
            entry = table[name]
            if seen is not None:
                seen.add(name)
            if only and name not in only:
                continue
            if not isinstance(entry, dict):
                if mode == "wrap":
                    changes.append(Change(scope, name, "skip", f"entry must be an object (found {_json_type(entry)})"))
                continue
            if mode == "wrap":
                bad = malformed_reason(entry)
                if bad:
                    changes.append(Change(scope, name, "skip", bad))
                elif not is_stdio(entry):
                    changes.append(Change(scope, name, "skip", "remote server (no local process)"))
                elif is_wrapped(entry):
                    changes.append(Change(scope, name, "skip", "already tethered"))
                else:
                    after = wrapped_entry(entry, name, tether, run_args)
                    changes.append(Change(scope, name, "wrap", "", entry, after))
                    table[name] = after
            else:
                if not is_wrapped(entry):
                    continue
                after2 = unwrapped_entry(entry)
                if after2 is None:
                    changes.append(Change(scope, name, "skip", "tethered but no '--' separator found"))
                    continue
                changes.append(Change(scope, name, "unwrap", "", entry, after2))
                table[name] = after2
    return changes


def detect_indent(text: str) -> int | str:
    for line in text.splitlines()[1:]:
        stripped = line.lstrip(" \t")
        if stripped and len(stripped) != len(line):
            ws = line[: len(line) - len(stripped)]
            return "\t" if ws.startswith("\t") else len(ws)
    return 2


def plan_file(
    config: ConfigFile,
    mode: str,
    tether: list[str],
    run_args: list[str] | None = None,
    only: set[str] | None = None,
) -> FilePlan:
    plan = FilePlan(config)
    try:
        plan.original = config.path.read_text(encoding="utf-8")
    except OSError as exc:
        plan.error = f"cannot read: {exc}"
        return plan
    run_args = run_args or []
    only = only or set()
    if config.fmt == "toml":
        return _plan_toml(plan, mode, tether, run_args, only)
    try:
        data = json.loads(plan.original)
    except ValueError as exc:
        plan.error = f"not plain JSON ({exc.__class__.__name__}: comments or trailing commas?); edit it by hand"
        return plan
    plan.changes = _plan_entries(data, config.client, mode, only, tether, run_args, plan.names)
    if plan.actionable:
        text = json.dumps(data, indent=detect_indent(plan.original), ensure_ascii=False)
        plan.updated = text + ("\n" if plan.original.endswith("\n") else "")
    else:
        plan.updated = plan.original
    return plan


# --------------------------------------------------------------------------- TOML (Codex)


def toml_str(s: str) -> str:
    # A JSON string literal is a valid TOML basic string (same escapes, \uXXXX included).
    return json.dumps(s, ensure_ascii=False)


def toml_array(items: list[str]) -> str:
    return "[" + ", ".join(toml_str(i) for i in items) + "]"


_HEADER = re.compile(r"^\s*\[\s*([^\[\]]+?)\s*\]\s*(#.*)?$")
_KEY = re.compile(r"^(\s*)(command|args)\s*=")


def _header_keys(raw: str) -> list[str] | None:
    """Split a table header such as ``mcp_servers."my server"`` into keys."""
    keys: list[str] = []
    i, n = 0, len(raw)
    while i < n:
        while i < n and raw[i] in " \t":
            i += 1
        if i < n and raw[i] in "\"'":
            q = raw[i]
            j = i + 1
            buf = []
            while j < n and raw[j] != q:
                if q == '"' and raw[j] == "\\" and j + 1 < n:
                    buf.append(raw[j : j + 2])
                    j += 2
                    continue
                buf.append(raw[j])
                j += 1
            if j >= n:
                return None
            token = "".join(buf)
            keys.append(json.loads(f'"{token}"') if q == '"' else token)
            i = j + 1
        else:
            j = i
            while j < n and raw[j] not in ". \t":
                j += 1
            keys.append(raw[i:j])
            i = j
        while i < n and raw[i] in " \t":
            i += 1
        if i < n:
            if raw[i] != ".":
                return None
            i += 1
    return keys


def _value_end(lines: list[str], start: int, col: int) -> int:
    """Index of the line where the value starting at lines[start][col:] ends."""
    depth = 0
    i, j = start, col
    in_str: str | None = None
    while i < len(lines):
        line = lines[i]
        while j < len(line):
            ch = line[j]
            if in_str:
                if in_str == '"' and ch == "\\":
                    j += 2
                    continue
                if ch == in_str:
                    in_str = None
            elif ch in "\"'":
                in_str = ch
            elif ch == "#":
                break
            elif ch == "[":
                depth += 1
            elif ch == "]":
                depth -= 1
                if depth == 0:
                    return i
            j += 1
        if depth == 0 and in_str is None:
            return i
        i, j = i + 1, 0
    return len(lines) - 1


def _plan_toml(plan: FilePlan, mode: str, tether: list[str], run_args: list[str], only: set[str]) -> FilePlan:
    try:
        data = tomllib.loads(plan.original)
    except tomllib.TOMLDecodeError as exc:
        plan.error = f"invalid TOML: {exc}"
        return plan
    expected = copy.deepcopy(data)
    plan.changes = _plan_entries(expected, "codex", mode, only, tether, run_args, plan.names)
    todo = {c.name: c for c in plan.actionable}
    if not todo:
        plan.updated = plan.original
        return plan
    lines = plan.original.splitlines(keepends=True)
    sections: dict[str, tuple[int, int]] = {}
    current: str | None = None
    start = 0
    for idx, line in enumerate(lines):
        m = _HEADER.match(line.rstrip("\r\n"))
        if m and not line.lstrip().startswith("[["):
            if current is not None:
                sections[current] = (start, idx)
            keys = _header_keys(m.group(1))
            current = keys[1] if keys and len(keys) == 2 and keys[0] == "mcp_servers" else None
            start = idx + 1
    if current is not None:
        sections[current] = (start, len(lines))
    replacements: list[tuple[int, int, list[str]]] = []
    for name, change in todo.items():
        if name not in sections or change.after is None:
            plan.error = f"server {name!r} is not a plain [mcp_servers.{name}] table; edit it by hand"
            plan.updated = plan.original
            return plan
        s, e = sections[name]
        found: dict[str, tuple[int, int, str]] = {}
        k = s
        while k < e:
            m = _KEY.match(lines[k])
            if m:
                end = _value_end(lines, k, m.end())
                found[m.group(2)] = (k, end, m.group(1))
                k = end + 1
            else:
                k += 1
        if "command" not in found:
            plan.error = f"no command line found for {name!r}"
            plan.updated = plan.original
            return plan
        nl = "\r\n" if lines[found["command"][0]].endswith("\r\n") else "\n"
        cs, ce, indent = found["command"]
        new_cmd = [f"{indent}command = {toml_str(change.after['command'])}{nl}"]
        new_args = change.after.get("args")
        if "args" in found:
            a_s, a_e, a_indent = found["args"]
            replacements.append((cs, ce, new_cmd))
            replacements.append((a_s, a_e, [f"{a_indent}args = {toml_array(new_args)}{nl}"] if new_args else []))
        else:
            replacements.append((cs, ce, new_cmd + ([f"{indent}args = {toml_array(new_args)}{nl}"] if new_args else [])))
    for s, e, new in sorted(replacements, key=lambda r: r[0], reverse=True):
        lines[s : e + 1] = new
    updated = "".join(lines)
    try:
        reparsed = tomllib.loads(updated)
    except tomllib.TOMLDecodeError as exc:
        plan.error = f"refusing: rewritten TOML does not parse ({exc})"
        plan.updated = plan.original
        return plan
    if reparsed != expected:
        plan.error = "refusing: rewritten TOML would differ from the intended change"
        plan.updated = plan.original
        return plan
    plan.updated = updated
    return plan


# --------------------------------------------------------------------------- write


def write_plan(plan: FilePlan) -> Path | None:
    """Apply ``plan`` atomically. Returns the backup path (None when nothing changed)."""
    if plan.error or plan.updated == plan.original:
        return None
    path = plan.config.path
    stamp = time.strftime("%Y%m%dT%H%M%S")
    backup = path.with_name(f"{path.name}.bak-mcp-tether-{stamp}")
    n = 1
    while backup.exists():
        backup = path.with_name(f"{path.name}.bak-mcp-tether-{stamp}-{n}")
        n += 1
    current = path.read_text(encoding="utf-8")
    if current != plan.original:
        raise RuntimeError(f"{path} changed while planning; re-run")
    shutil.copy2(path, backup)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(plan.updated)
        shutil.copymode(path, tmp)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return backup
