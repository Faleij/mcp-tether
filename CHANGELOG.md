# Changelog

## 0.1.3 (2026-12-14)

- `wrap` no longer rewrites an entry whose shape is wrong. A string `args` (`"args": "-y pkg"`)
  was spread into single characters (`"-", "y", " ", ...`) and `--write` saved that into the
  client config; a non-string `args` item or a non-string `command` was wrapped or called a
  "remote server". Each is now skipped with the reason (`'args' must be an array of strings
  (found string)`) and the file is left byte-identical if nothing else changes.
- A server table that is not an object (`{"mcpServers": [...]}`) or an entry that is not an
  object (`"a": "npx -y x"`) is named in the output instead of reading as `(no stdio servers)`;
  `--server NAME` finds such an entry instead of reporting "no server named".
- `tests/test_malformed_entries.py` 18 tests (17 fail on 0.1.2); 104 in total.

## 0.1.2 (2026-12-10)

- `wrap --tether-command X` now checks that X is an executable file (a bare name is looked up on
  PATH, a relative path is made absolute) and exits 2 otherwise. Before, `--write` with a typo'd
  path rewrote every server in every client config to launch a binary that does not exist.
- `wrap`/`unwrap --server NAME` exits 2 with the known names when NAME is in none of the scanned
  configs, before any file is written. Before, a typo printed `(no stdio servers)` /
  `Nothing to do.` and exited 0.
- `tests/test_arguments.py` 24 tests (8 new; they fail on 0.1.1).

## 0.1.1 (2026-11-30)

- `--idle 0` is refused (it hibernated the server ~13 ms after spawn, before the client sent a
  message); in `wrap` it also would have been written into every client config. `--restart` below
  zero is refused. Both are one-line argument errors (exit 2).
- New `docs/real-world.md`: the real-client probe re-run on Claude Code 2.1.330 (0 of 3 survivors
  tethered, 2 of 3 direct, same as 2.1.323), with the method; `examples/real_client_probe.sh` and
  `examples/probe_server.py` reproduce it.
- `tests/test_arguments.py` (14 tests; 13 fail on 0.1.0).

## 0.1.0 (2026-11-17)

First release.

- `mcp-tether run -- <server>`: line-level stdio proxy that ties the server's whole process tree to
  the client. Triggers: client closes stdin, client process dies, client signals, server exits.
  Takedown follows the MCP spec (close stdin, grace, SIGTERM, SIGKILL).
- Warden process (forked, own session, Linux child subreaper, parent of the server) that
  finishes the takedown even when the client SIGKILLs the tether. Built after measuring Claude
  Code 2.1.323's shutdown sequence (SIGINT, SIGTERM +100 ms, SIGKILL ~+450 ms), which killed a
  single-process design mid-cleanup.
- `--idle`: hibernate idle servers and wake them transparently by replaying `initialize`.
- `--restart N`: recover from crashes; in-flight requests get JSON-RPC errors instead of hanging.
- Stdout hygiene: non-JSON stdout lines go to stderr instead of corrupting the protocol.
- `mcp-tether wrap/unwrap`: dry-run-first config rewriting for Claude Code, Claude Desktop, Cursor,
  VS Code, Gemini CLI, Windsurf (JSON) and Codex (TOML, verified by re-parse), with backups.
- `mcp-tether ps`: tethered servers, untethered servers, and orphans (`--kill-orphans`).
