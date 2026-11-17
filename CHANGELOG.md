# Changelog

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
