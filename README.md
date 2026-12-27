# mcp-tether

**Your MCP servers die when your agent does. All of them, every process in the tree, in every client.**

[![CI](https://github.com/Faleij/mcp-tether/actions/workflows/ci.yml/badge.svg)](https://github.com/Faleij/mcp-tether/actions/workflows/ci.yml)
![node](https://img.shields.io/badge/node-20%2B-blue)
![bun](https://img.shields.io/badge/bun-compile-black)
![license](https://img.shields.io/badge/license-MIT-green)

Every MCP client leaks stdio servers. It is an open bug in
[Claude Code](https://github.com/anthropics/claude-code/issues/1935) (open since June 2025),
in Codex ("9+ GB RSS", per-thread processes never cleaned up), opencode, Kiro, cline and others.
Each client has to fix it separately, and until it does, your laptop collects zombie `node`
processes and headless browsers.

`mcp-tether` fixes it **once, outside the client**. Put it in front of a server command and the
server's whole process tree is tied to the client's lifetime. That holds for a crash, a force-quit,
`kill -9`, a closed terminal, or a normal exit.

```text
$ bun examples/orphan-demo.ts
A client is SIGKILLed while its stdio MCP server runs. The server ignores
stdin EOF and SIGTERM and has spawned 2 helpers (one setsid()).

without mcp-tether: 3/3 processes still running 3s after the client died
with mcp-tether:    0/4 processes still running (tether + server + 2 helpers), all gone 2.1s after the client died
```

## Measured on a real client, not just a fake one

(Method, raw logs summary and limits: [docs/real-world.md](docs/real-world.md). Re-run it yourself with `examples/real_client_probe.sh`; it needs the `claude` CLI.)

We ran real **Claude Code 2.1.323** (`claude -p`, haiku) with a server that spawns two
`setsid()` helpers, which is the shape of a server that launches a browser or a daemon. The task
called one tool, and Claude Code exited normally with code 0.

| run | server started directly | same server behind `mcp-tether` |
|---|---|---|
| 1 | 2 of 3 processes still running, reparented to init | 0 of 3 |
| 2 | 2 of 3 | 0 of 3 |
| 3 | 2 of 3 | 0 of 3 |

A probe server also recorded how Claude Code stops a server: **SIGINT, then SIGTERM 100 ms
later, then SIGKILL about 0.45 s after that, and stdin is never closed first.** No wrapper can
finish a careful TERM-then-KILL escalation in that window. Our first design tried, and the client
killed it mid-cleanup. That is why mcp-tether hands the tree to a **warden** process that the
client never targets (see [How it works](#how-it-works)).

## Quickstart (30 seconds)

Install globally so `mcp-tether` is on PATH:

```bash
npm install -g mcp-tether
mcp-tether ps              # what is running, what is tethered, what is already orphaned
mcp-tether wrap            # dry run: every stdio server it would tether, in every client config
mcp-tether wrap --write    # apply it (timestamped backups); then restart your MCP client
```

Or run with `npx` and no global install:

```bash
npx -y mcp-tether@latest ps
npx -y mcp-tether@latest wrap
npx -y mcp-tether@latest wrap --write
```

`wrap` finds the configs of Claude Code (`~/.claude.json` including per-project servers, plus
`.mcp.json`), Claude Desktop, Cursor, VS Code (`.vscode/mcp.json`), Gemini CLI, Windsurf and
Codex (`~/.codex/config.toml`). It rewrites only the `command`/`args` of local stdio servers,
skips remote (`url`) servers, and is idempotent. `mcp-tether unwrap --write` restores the
original commands. `wrap --write` needs `mcp-tether` on PATH (or pass `--tether-command`).

Or wrap a single server by hand. Use a global binary, or start the tether with `npx` the same
way as other MCP servers:

```json
"github": {
  "command": "npx",
  "args": [
    "-y",
    "--prefer-online",
    "mcp-tether@latest",
    "run",
    "--name", "github",
    "--",
    "npx", "-y", "@modelcontextprotocol/server-github"
  ],
  "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "..." }
}
```

If `mcp-tether` is on PATH, the same change is:

```diff
 "github": {
-  "command": "npx",
-  "args": ["-y", "@modelcontextprotocol/server-github"],
+  "command": "mcp-tether",
+  "args": ["run", "--name", "github", "--", "npx", "-y", "@modelcontextprotocol/server-github"],
   "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "..." }
 }
```

Already have orphans? `mcp-tether ps --kill-orphans` finds untethered servers whose client is
gone (parent is init, launchd or `systemd --user`) and takes their trees down. It asks first.

## What you get

| | client's own cleanup | after-the-fact reapers | **mcp-tether** |
|---|---|---|---|
| Server dies when the client crashes or is `kill -9`ed | ✗ (the bug) | later, on a timer | **immediately** |
| Grandchildren (shim → node → browser) | ✗ | heuristics | **whole tree: process group / Job Object** |
| Descendants that `setsid()` / double-fork away | ✗ | if they still look like MCP | **Linux subreaper; Windows Job Object (`KILL_ON_JOB_CLOSE`)** |
| Client SIGKILLs the wrapper mid-cleanup | n/a | n/a | **warden in its own session finishes the job** |
| Works with any client, no client patch | n/a | ✓ | ✓ |
| Idle servers stop holding RAM (`--idle 10m`) | ✗ | ✗ | **hibernate + transparent wake** |
| Crash recovery (`--restart N`) | client-specific | ✗ | **restart + replayed handshake** |
| `console.log` on stdout breaks the protocol | ✗ | ✗ | **diverted to stderr, logged** |

Reapers such as [mcp-reaper](https://github.com/akshay-th/mcp-reaper) and
[mcp-orphan-monitor](https://github.com/41fred/mcp-orphan-monitor) clean up after the fact and
work well alongside this. mcp-tether is the prevention side.

## How it works

```mermaid
flowchart LR
    C["MCP client<br/>Claude Code · Codex · Cursor · ..."] -- "stdio JSON-RPC" --> T["mcp-tether<br/>line proxy + lifecycle"]
    T -- "stdin / stdout pipes" --> S["MCP server"]
    T <-. "IPC hangup<br/>(EOF = tether died)" .-> W["warden<br/>own session · subreaper / Job Object"]
    W -- "parent of" --> S
    S --> G["helpers, browsers,<br/>setsid() escapees"]
    W -. "adopts + kills" .-> G
```

* **The tether** is what the client starts. It proxies newline-delimited JSON-RPC both ways,
  byte for byte. It decides *when* the server must stop:
  * the client closes stdin, which is the MCP spec's shutdown, and the server's in-flight
    replies still drain to the client;
  * the client process dies, so our parent pid changes, even if a leaked pipe stays open;
  * the client signals us (SIGINT, SIGTERM or SIGHUP);
  * the server exits by itself, even when a grandchild still holds its stdout open.
* **The warden** is forked from the tether before any thread exists (copy-on-write, so it is
  cheap). It calls `setsid()` so a process-group kill aimed at the tether misses it, becomes the
  Linux **child subreaper**, and is the parent of the server, with `PR_SET_PDEATHSIG` as a last
  resort. On Windows the warden owns a **Job Object** with `KILL_ON_JOB_CLOSE` (breakaway off)
  so the OS kills the server tree when the last job handle closes. When the
  tether dies for any reason, `SIGKILL` included, the warden sees hangup on IPC and takes
  the tree down.
* **Takedown** follows the MCP spec: close the server's stdin, wait `--grace`, then SIGTERM /
  Job Object terminate, wait `--term-timeout`, then SIGKILL. A pid is signalled only if it is
  in the tree, and a process group only if *every* member is in the tree. The tether's own pid
  and group are never signalled.

### Hibernation (`--idle`)

With `--idle 10m`, a server that has had no traffic for 10 minutes and has no requests in flight
in either direction is stopped, tree and all. The client still holds an open pipe to the tether.
On the next message the tether restarts the server and replays the client's cached `initialize`
under a private id, which it swallows. It then sends `notifications/initialized` and forwards the
buffered messages in order. The client sees the same server, just slower to answer once.

Use it for stateless servers such as fetch, search, docs or GitHub. **Do not** use it for servers
whose state you need: a logged-in browser session, resource subscriptions, or `list_changed`
pushes. A hibernated server cannot push, and a restarted one has forgotten its state.

### Crash restart (`--restart N`)

If the server dies unexpectedly, every request still in flight gets a JSON-RPC error. The client
does not hang waiting. Then the server restarts with the replayed handshake, up to N times. After
that, the tether exits with the server's exit code.

### Stdout hygiene

The stdio transport is only for protocol messages, and one stray `console.log` corrupts it. By
default, lines from the server's stdout that are not JSON-RPC go to stderr, marked
`[mcp-tether:<name>] stray_stdout ...`, instead of to the client. Use `--allow-stdout-noise` to
turn this off.

## Reference

```text
mcp-tether run [options] -- <server command...>     (shorthand: mcp-tether -- <server command...>)
  --name NAME            label for logs and `ps` (default: the package/script name)
  --grace 3s             after closing the server's stdin, wait before SIGTERM
  --term-timeout 2s      after SIGTERM, wait before SIGKILL
  --idle 10m             hibernate when idle; wake transparently on the next message
  --restart N            restart after unexpected exits, erroring in-flight requests
  --allow-stdout-noise   forward non-JSON stdout lines instead of diverting them
  --log FILE             append JSONL lifecycle events (also: MCP_TETHER_LOG)
  -v, --verbose          lifecycle events on stderr

mcp-tether wrap   [--client NAME] [--file PATH] [--server NAME] [--idle D] [--restart N] [--diff] [--write]
mcp-tether unwrap [--client NAME] [--file PATH] [--server NAME] [--diff] [--write]
mcp-tether ps     [--json] [--kill-orphans [--yes]]
```

Lifecycle log events: `start`, `spawn`, `shutdown`, `signal`, `client_died`, `stopped` (with tree
size, how many needed SIGKILL, survivors), `hibernate`, `wake`, `restart`, `stray_stdout`,
`server_exit`, `exit`. Message bodies are never logged.

Config safety: `wrap`/`unwrap` are dry runs until `--write`. Every write keeps a timestamped
`*.bak-mcp-tether-*` copy, preserves the file mode, and refuses if the file changed between
planning and writing. JSON with comments is refused rather than mangled. Codex TOML is edited line
by line, so comments and layout survive, and the result is re-parsed. If the parsed result is not
exactly the intended change, nothing is written.

## Verification

`./scripts/check.sh` runs `tsc` and the Node test suite (CI: Ubuntu, macOS, Windows, Node 20–22, plus Bun compile).
The tests use real processes, real signals and no mocks:

* client `SIGKILL`, stdin close, `SIGTERM`, a tether `SIGKILL` mid-session, a process-group kill,
  and Claude Code's exact SIGINT → SIGTERM → SIGKILL timing, each against a server that ignores
  EOF and SIGTERM and has spawned `setsid()` helpers. Every one ends with zero survivors.
* a baseline test that *proves the leak* without the tether, so the suite fails if the fixture
  stops reproducing the bug;
* hibernate/wake with handshake replay and ordering of a buffered burst, no hibernation while
  either side is waiting, cancellation, crash restart, and stdout hygiene;
* config round-trips (wrap → unwrap equals the original) for JSON and Codex TOML.

## Limitations (read before relying on it)

* **Linux and macOS** use a process group plus (on Linux) a child subreaper. **Windows** uses a
  Job Object with `KILL_ON_JOB_CLOSE`. A process that is already in a job that forbids nesting,
  then breakaways before assign, can still leak (same class as macOS `setsid` after parent exit).
* **macOS has no subreaper.** A descendant that calls `setsid()` *and* whose parent has already
  exited cannot be found there. The process group and live descendants are still swept.
* **Overhead:** tether + warden are two processes (Node, or two copies of a Bun compiled
  binary). That is small next to a typical node server, but it is not zero.
* **Docker-launched servers:** the container belongs to `dockerd`, not to the process tree.
  The tether stops the `docker run` client process; whether the container stops depends on your
  `--rm`/`-i` flags. We have not verified this.
* **Clients verified at runtime:** Claude Code 2.1.323. For Codex, Cursor, VS Code, Gemini CLI,
  Windsurf and Claude Desktop we support the config formats, but runtime behaviour there is
  *unverified*. Codex's per-thread retention, where the client is alive but keeps idle servers,
  is the case `--idle` targets; that is also unverified on Codex itself.

## Roadmap

- [x] Windows: Job Objects with `KILL_ON_JOB_CLOSE`
- [ ] `mcp-tether doctor`: per-client checks (wrapped? shutdown timing measured live?)
- [ ] Lazy start: answer `initialize` from a cached response and spawn on the first real call
- [ ] Per-server memory/CPU caps (rlimits, cgroups v2 on Linux)
- [ ] OpenTelemetry export of lifecycle events
- [x] Single static binary (`bun run compile`)

## Development

```bash
git clone https://github.com/Faleij/mcp-tether && cd mcp-tether
npm install && ./scripts/check.sh
```

This TypeScript package is a port of the Python [mcp-tether](https://github.com/Prime-agentai/mcp-tether) by Prime-agentai, with Windows Job Object support added.

MIT licensed. Built by [Faleij](https://github.com/Faleij). Issues and PRs welcome.
