# Real-world evidence

What was run against a real MCP client, what came out, and how each number was obtained.
Nothing here is simulated: the client is the `claude` CLI (Claude Code), not a mock.

## 1. Does a real client leave the server tree running? (Claude Code, two versions)

**Setup.** `examples/real_client_probe.sh`. A probe server (`examples/probe_server.py`) speaks
enough MCP to answer one `ping` tool call, spawns two helpers (each in its own session via
`setsid()`, the shape of a server that launches a browser or a daemon), ignores SIGINT and SIGTERM,
and logs the signals it receives. `claude -p ... --model haiku --strict-mcp-config` makes one tool
call and exits normally (exit code 0). Three seconds later the script counts processes carrying
that run's unique marker string. "Direct" starts the probe as the MCP server; "tethered" starts it
behind `mcp-tether run --`.

| Claude Code | recorded | direct: survivors (of 3 processes) | tethered: survivors |
|---|---|---|---|
| 2.1.323 | 2026-11-18 | 2, 2, 2 | 0, 0, 0 |
| 2.1.330 | 2026-11-30 | 2, 2, 2 | 0, 0, 0 |

All 12 runs: client exit code 0, the tool replied `pong`. The 2.1.330 rows were re-run for this
document with the committed script (the 2.1.323 rows are the original run's results as recorded in this repo's README, same server and
same method; its signal logs were read back on 2026-11-30). Survivors in the direct case are the two
`setsid()` helpers, reparented to init; the server itself did die.

**How Claude Code stops a server** (the server's own log, same 12 runs):

| | direct | tethered |
|---|---|---|
| signals the server received | SIGINT, then SIGTERM ~100 ms later (6 of 6 runs, both versions) | SIGTERM (once, or twice in 2 of 6 runs), then stdin EOF within ~20 ms |
| first signal at | 2.1-3.2 s after start | 1.7-3.4 s after start |

A SIGKILL cannot be logged by the process receiving it, so this table cannot show whether one
followed; the README's "SIGKILL about 0.45 s later" came from observing the client, not from this log.
No stdin EOF was logged in the direct runs, so a server that only exits on EOF is not helped by
the client (the probe also ignores SIGINT/SIGTERM, which is the worst case, not the typical one). In the tethered case the order the log shows (SIGTERM, then EOF) was not
investigated further.

**Limits.** 3 runs per cell, one machine, Linux, one probe server, one client. Not tested: macOS,
Claude Desktop, Cursor, Codex, a client crash or `kill -9` of the client (covered only by
`examples/orphan_demo.py` and `tests/test_lifecycle.py` with a stand-in client).

## 2. Offline gate

`scripts/check.sh` on 2026-11-30: compileall clean, `mypy --strict` clean (9 source files),
62 tests passed in 26 s, then `examples/orphan_demo.py` printed
`without mcp-tether: 3/3 processes still running 3s after the client died` and
`with mcp-tether: 0/4 processes still running ... all gone 2.2s after the client died`.
(Test count before the argument checks below was 62; it is now 76.)

## 3. Probing the command line (defects found and fixed)

Awkward arguments were run through `run` and `wrap` one at a time:

| input | before | now |
|---|---|---|
| `run --idle 0 -- <server>` | accepted; the server was hibernated 13 ms after spawn (`hibernate idle_s=0.0`, then killed with SIGKILL, `forced=1`) before the client sent a single message | error: must be greater than zero (exit 2) |
| `wrap --idle 0` | accepted and written into every client config as `--idle 0s` | same error, nothing written |
| `run --restart -1`, `wrap --restart -2` | accepted silently (treated as 0) | error: must be 0 or more |
| `run --restart x` | already an error | unchanged message style: `not a whole number` |

Covered by `tests/test_arguments.py` (14 tests; 13 of them fail on the previous source, checked by
stashing the fix).

## 4. This machine's own configs

`mcp-tether ps` and `mcp-tether wrap` on the host that produced the numbers above found
`~/.claude.json` with no stdio servers and no running MCP servers (0 tethered, 0 untethered, 0
orphans). So there is no "orphans found in the wild" figure here; the leak numbers are from the
probe in section 1 only.
