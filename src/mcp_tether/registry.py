"""A tiny on-disk registry of live tethers, so ``mcp-tether ps`` can list them.

Each tether owns one JSON file named after its own pid. The file is removed on a
clean exit; a file whose tether pid is dead is stale (the tether was SIGKILLed).
"""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from typing import Any


def home() -> Path:
    env = os.environ.get("MCP_TETHER_HOME")
    if env:
        return Path(env)
    xdg = os.environ.get("XDG_CACHE_HOME")
    base = Path(xdg) if xdg else Path.home() / ".cache"
    return base / "mcp-tether"


def run_dir() -> Path:
    return home() / "run"


def write_entry(pid: int, data: dict[str, Any]) -> None:
    d = run_dir()
    try:
        d.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=d, prefix=f".{pid}.", suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
        os.replace(tmp, d / f"{pid}.json")
    except OSError:
        pass  # the registry is a convenience; never let it break the proxy


def remove_entry(pid: int) -> None:
    try:
        (run_dir() / f"{pid}.json").unlink()
    except OSError:
        pass


def read_entries() -> list[dict[str, Any]]:
    d = run_dir()
    out: list[dict[str, Any]] = []
    if not d.is_dir():
        return out
    for f in sorted(d.glob("*.json")):
        try:
            data = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(data, dict):
            data["_file"] = str(f)
            out.append(data)
    return out
