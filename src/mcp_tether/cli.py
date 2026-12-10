"""Command-line entry point: run, wrap, unwrap, ps."""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import shutil
import sys
import tomllib
from pathlib import Path
from typing import Any

from . import __version__, configs, procs, survey
from .supervisor import Options, Tether

_DURATION = re.compile(r"^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$")
CLIENTS = ["claude-code", "claude-desktop", "cursor", "vscode", "gemini", "windsurf", "codex"]


def parse_duration(text: str) -> float:
    """'500ms', '30s', '10m', '1h' or a bare number of seconds."""
    m = _DURATION.match(text)
    if not m:
        raise argparse.ArgumentTypeError(f"not a duration: {text!r} (try 30s, 10m, 1h)")
    value = float(m.group(1))
    unit = m.group(2) or "s"
    return value * {"ms": 0.001, "s": 1.0, "m": 60.0, "h": 3600.0}[unit]


def positive_duration(text: str) -> float:
    """Like parse_duration, but zero is refused (``--idle 0`` would hibernate a server at once)."""
    value = parse_duration(text)
    if value <= 0:
        raise argparse.ArgumentTypeError(f"must be greater than zero: {text!r} (try 30s, 10m, 1h)")
    return value


def non_negative_int(text: str) -> int:
    try:
        value = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"not a whole number: {text!r}") from None
    if value < 0:
        raise argparse.ArgumentTypeError(f"must be 0 or more: {text!r}")
    return value


def fmt_duration(seconds: float) -> str:
    if seconds >= 3600 and seconds % 3600 == 0:
        return f"{int(seconds // 3600)}h"
    if seconds >= 60 and seconds % 60 == 0:
        return f"{int(seconds // 60)}m"
    return f"{seconds:g}s"


# --------------------------------------------------------------------------- run


def cmd_run(ns: argparse.Namespace) -> int:
    command: list[str] = list(ns.command)
    if command and command[0] == "--":
        command = command[1:]
    if not command:
        print(
            "mcp-tether run: give the server command after --, for example\n"
            "  mcp-tether run -- uvx mcp-server-fetch",
            file=sys.stderr,
        )
        return 2
    opts = Options(
        command=command,
        name=ns.name or "",
        grace=ns.grace,
        term_timeout=ns.term_timeout,
        idle=ns.idle,
        restart=ns.restart,
        strict_stdout=not ns.allow_stdout_noise,
        log_path=ns.log or os.environ.get("MCP_TETHER_LOG") or None,
        verbose=ns.verbose,
    )
    return Tether(opts).run()


# --------------------------------------------------------------------------- wrap / unwrap


def _explicit_tether_command(explicit: str) -> list[str] | str:
    """The argv for ``--tether-command``, or the reason it cannot work.

    Client configs are rewritten to launch this, so a path that does not exist (or is not
    executable) would break every wrapped server on the next client restart.
    """
    try:
        argv = shlex.split(explicit)
    except ValueError as exc:
        return f"--tether-command {explicit!r}: {exc}"
    if not argv:
        return "--tether-command is empty"
    head = argv[0]
    found = os.path.abspath(head) if os.sep in head else shutil.which(head)
    if not found or not os.path.isfile(found) or not os.access(found, os.X_OK):
        return f"--tether-command: {head!r} is not an executable file (give the absolute path of mcp-tether)"
    return [os.path.abspath(found), *argv[1:]]


def tether_command(explicit: str | None) -> list[str] | None:
    if explicit:
        result = _explicit_tether_command(explicit)
        return result if isinstance(result, list) else None
    found = shutil.which("mcp-tether")
    if found:
        return [os.path.abspath(found)]
    argv0 = os.path.abspath(sys.argv[0])
    if os.path.basename(argv0) in configs.TETHER_NAMES and os.access(argv0, os.X_OK):
        return [argv0]
    return None


def _config_home() -> Path:
    return Path(os.environ.get("MCP_TETHER_CONFIG_HOME") or Path.home())


def _selected_configs(ns: argparse.Namespace) -> list[configs.ConfigFile]:
    if ns.file:
        return [configs.config_for_path(Path(f).expanduser()) for f in ns.file]
    found = [c for c in configs.candidate_configs(_config_home(), Path.cwd()) if c.path.is_file()]
    if ns.client:
        found = [c for c in found if c.client in set(ns.client)]
    return found


def cmd_wrap(ns: argparse.Namespace, mode: str) -> int:
    tether: list[str] = []
    run_args: list[str] = []
    if mode == "wrap":
        if ns.tether_command:
            checked = _explicit_tether_command(ns.tether_command)
            if isinstance(checked, str):
                print(f"mcp-tether wrap: error: {checked}", file=sys.stderr)
                return 2
        resolved = tether_command(ns.tether_command)
        if resolved is None:
            print(
                "mcp-tether is not on PATH, so client configs cannot point at it.\n"
                "Put it on PATH first (README, Quickstart), or pass --tether-command '/abs/path/to/mcp-tether'.",
                file=sys.stderr,
            )
            return 2
        tether = resolved
        if ns.idle is not None:
            run_args += ["--idle", fmt_duration(ns.idle)]
        if ns.restart:
            run_args += ["--restart", str(ns.restart)]
        if ns.grace is not None:
            run_args += ["--grace", fmt_duration(ns.grace)]
    files = _selected_configs(ns)
    if not files:
        print("No MCP client configs found. Point at one with --file PATH.", file=sys.stderr)
        return 1
    wanted = set(ns.server or [])
    plans = [configs.plan_file(cfg, mode, tether, run_args, wanted) for cfg in files]
    if wanted:
        # A mistyped --server must not read as a clean "nothing to do" (or silently skip the write).
        known = set().union(*(p.names for p in plans))
        missing = sorted(wanted - known)
        if missing:
            print(
                f"mcp-tether {mode}: error: no server named {', '.join(map(repr, missing))} in "
                + ", ".join(str(c.path) for c in files)
                + (f" (known: {', '.join(sorted(known))})" if known else ""),
                file=sys.stderr,
            )
            return 2
    total = errors = 0
    for cfg, plan in zip(files, plans):
        print(f"{cfg.client:15} {cfg.path}")
        if plan.error:
            errors += 1
            print(f"    ! {plan.error}")
            continue
        if not plan.changes:
            print("    (no stdio servers)" if mode == "wrap" else "    (nothing tethered)")
        for ch in plan.changes:
            where = "" if ch.scope in ("mcpServers", "servers", "mcp_servers") else f"  [{ch.scope}]"
            if ch.action == "skip":
                print(f"    - {ch.name}: skip, {ch.reason}{where}")
            else:
                print(f"    + {ch.name}: {'tether' if ch.action == 'wrap' else 'untether'}{where}")
        if not plan.actionable:
            continue
        total += len(plan.actionable)
        if ns.diff:
            sys.stdout.write(plan.diff())
        if ns.write:
            try:
                backup = configs.write_plan(plan)
            except (OSError, RuntimeError) as exc:
                errors += 1
                print(f"    ! write failed: {exc}")
                continue
            print(f"    written; backup at {backup}")
    verb = "tethered" if mode == "wrap" else "untethered"
    if total and not ns.write:
        print(f"\nDry run: {total} server(s) would be {verb}. Re-run with --write to apply (--diff shows the change).")
    elif total:
        print(f"\n{total} server(s) {verb}. Restart your MCP client to pick up the change.")
    else:
        print("\nNothing to do.")
    return 1 if errors else 0


# --------------------------------------------------------------------------- ps


def configured_servers() -> list[dict[str, Any]]:
    """Every stdio server entry in the discovered client configs, untethered form."""
    entries: list[dict[str, Any]] = []
    for cfg in configs.candidate_configs(_config_home(), Path.cwd()):
        if not cfg.path.is_file():
            continue
        try:
            text = cfg.path.read_text(encoding="utf-8")
            data: Any = tomllib.loads(text) if cfg.fmt == "toml" else json.loads(text)
        except (OSError, ValueError):
            continue
        for _scope, table in configs.server_tables(data, cfg.client):
            for entry in table.values():
                if not configs.is_stdio(entry):
                    continue
                plain = configs.unwrapped_entry(entry) if configs.is_wrapped(entry) else entry
                if plain is not None:
                    entries.append(plain)
    return entries


def cmd_ps(ns: argparse.Namespace) -> int:
    snap = procs.snapshot()
    teth = survey.tethered(snap)
    loose = survey.loose_servers(snap, survey.signatures_from_configs(configured_servers()))
    orphans = [x for x in loose if x.orphaned]
    if ns.json:
        print(json.dumps({"tethered": [t.__dict__ for t in teth], "untethered": [x.__dict__ for x in loose]}, indent=2))
    else:
        print(f"TETHERED ({len(teth)})")
        for t in teth:
            print(
                f"  {t.name:24} tether {t.tether_pid:<7} server {str(t.server_pid or '-'):<7} "
                f"{t.state:12} {survey.fmt_kb(t.tree_rss_kb):>8}  up {survey.fmt_age(t.uptime_s):>6}"
                f"  hibernations {t.hibernations}  restarts {t.restarts}"
            )
        print(f"\nUNTETHERED ({len(loose)}, {len(orphans)} orphaned)")
        for x in loose:
            tag = "ORPHAN" if x.orphaned else "live  "
            print(
                f"  {tag} pid {x.pid:<7} +{x.tree_size - 1:<3} {survey.fmt_kb(x.tree_rss_kb):>8}  "
                f"parent {x.ppid} {x.parent[:30]}"
            )
            print(f"         {x.command[:110]}")
        if orphans and not ns.kill_orphans:
            total = sum(x.tree_rss_kb for x in orphans)
            print(
                f"\n{len(orphans)} orphaned server tree(s) holding {survey.fmt_kb(total)}. "
                "Clean up with: mcp-tether ps --kill-orphans"
            )
    if not ns.kill_orphans:
        return 0
    if not orphans:
        print("No orphans to kill.")
        return 0
    if not ns.yes:
        if not sys.stdin.isatty():
            print("Refusing to kill without --yes when stdin is not a terminal.", file=sys.stderr)
            return 2
        if input(f"Kill {len(orphans)} orphaned server tree(s)? [y/N] ").strip().lower() not in ("y", "yes"):
            return 1
    for x in orphans:
        try:
            pgid = os.getpgid(x.pid)
        except OSError:
            continue
        pids, groups = procs.collect_tree(x.pid, pgid, include_adopted=False)
        report = procs.terminate_tree(pids, groups, 2.0)
        status = "killed" if not report.survivors else f"survivors {report.survivors}"
        print(f"  {status}: pid {x.pid} (+{max(len(report.targeted) - 1, 0)}), needed SIGKILL: {len(report.forced)}")
    return 0


# --------------------------------------------------------------------------- parser


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="mcp-tether",
        description="Tie every stdio MCP server's whole process tree to the client that started it.",
    )
    p.add_argument("--version", action="version", version=f"mcp-tether {__version__}")
    sub = p.add_subparsers(dest="cmd")

    r = sub.add_parser("run", help="run one MCP server behind the tether (this is what client configs call)")
    r.add_argument("--name", help="label for logs and `ps` (default: the command name)")
    r.add_argument("--grace", type=parse_duration, default=3.0,
                   help="after closing the server's stdin, wait this long before SIGTERM (default 3s)")
    r.add_argument("--term-timeout", type=parse_duration, default=2.0,
                   help="after SIGTERM, wait this long before SIGKILL (default 2s)")
    r.add_argument("--idle", type=positive_duration, default=None,
                   help="hibernate the server after this much inactivity; restart it transparently on the next message")
    r.add_argument("--restart", type=non_negative_int, default=0, metavar="N",
                   help="restart the server up to N times if it crashes (in-flight requests get an error)")
    r.add_argument("--allow-stdout-noise", action="store_true",
                   help="forward non-JSON stdout lines instead of diverting them to stderr")
    r.add_argument("--log", help="append JSONL lifecycle events here (or set MCP_TETHER_LOG)")
    r.add_argument("-v", "--verbose", action="store_true", help="print lifecycle events to stderr")
    r.add_argument("command", nargs=argparse.REMAINDER, help="-- server command and arguments")

    for name, help_text in (
        ("wrap", "put mcp-tether in front of the stdio servers in your client configs"),
        ("unwrap", "remove mcp-tether from your client configs"),
    ):
        w = sub.add_parser(name, help=help_text)
        w.add_argument("--client", action="append", choices=CLIENTS, help="only this client (repeatable)")
        w.add_argument("--file", action="append", help="explicit config file (repeatable); skips discovery")
        w.add_argument("--server", action="append", help="only this server name (repeatable)")
        w.add_argument("--write", action="store_true",
                       help="apply the change (default is a dry run); a timestamped backup is kept")
        w.add_argument("--diff", action="store_true", help="show the unified diff")
        if name == "wrap":
            w.add_argument("--idle", type=positive_duration, default=None, help="pass --idle to each tethered server")
            w.add_argument("--restart", type=non_negative_int, default=0, help="pass --restart to each tethered server")
            w.add_argument("--grace", type=parse_duration, default=None, help="pass --grace to each tethered server")
            w.add_argument("--tether-command",
                           help="command line the configs should use to start mcp-tether (default: its absolute path)")

    s = sub.add_parser("ps", help="list tethered servers and untethered / orphaned MCP server processes")
    s.add_argument("--json", action="store_true")
    s.add_argument("--kill-orphans", action="store_true", help="terminate orphaned untethered server trees")
    s.add_argument("--yes", action="store_true", help="do not ask for confirmation")
    return p


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args and args[0] == "--":  # shorthand: mcp-tether -- <server command>
        args = ["run", *args]
    ns = build_parser().parse_args(args)
    if ns.cmd == "run":
        return cmd_run(ns)
    if ns.cmd in ("wrap", "unwrap"):
        return cmd_wrap(ns, ns.cmd)
    if ns.cmd == "ps":
        return cmd_ps(ns)
    build_parser().print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())
