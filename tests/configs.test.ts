import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { parse as parseToml } from "smol-toml";
import * as configs from "../src/configs.js";
import { CLI } from "./helper.js";

const TETHER = ["/opt/bin/mcp-tether"];

const CLAUDE = {
  numStartups: 12,
  mcpServers: {
    github: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "${GH}" },
    },
    remote: { type: "http", url: "https://mcp.example.com/mcp" },
    fetch: { command: "uvx", args: ["mcp-server-fetch"] },
  },
  projects: {
    "/home/u/app": { allowedTools: [], mcpServers: { pw: { command: "npx", args: ["@playwright/mcp@latest"] } } },
  },
};

const CODEX = `# Codex config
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
`;

function write(dir: string, name: string, text: string): string {
  const p = join(dir, name);
  writeFileSync(p, text);
  return p;
}

test("json wrap selects stdio everywhere", () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const path = write(dir, ".claude.json", JSON.stringify(CLAUDE, null, 2) + "\n");
  const plan = configs.planFile({ client: "claude-code", path, fmt: "json" }, "wrap", TETHER, ["--idle", "10m"]);
  const acts = Object.fromEntries(plan.changes.map((c) => [`${c.scope}|${c.name}`, c.action]));
  assert.equal(acts["mcpServers|github"], "wrap");
  assert.equal(acts["mcpServers|remote"], "skip");
  assert.equal(acts["mcpServers|fetch"], "wrap");
  assert.equal(acts["projects[/home/u/app]|pw"], "wrap");
  const data = JSON.parse(plan.updated) as typeof CLAUDE;
  const gh = data.mcpServers.github as { command: string; args: string[]; env: unknown; type: string };
  assert.equal(gh.command, "/opt/bin/mcp-tether");
  assert.deepEqual(gh.args, ["run", "--name", "github", "--idle", "10m", "--", "npx", "-y", "@modelcontextprotocol/server-github"]);
  assert.deepEqual(gh.env, { GITHUB_PERSONAL_ACCESS_TOKEN: "${GH}" });
  assert.equal(gh.type, "stdio");
  assert.ok(plan.updated.endsWith("\n"));
});

test("wrap idempotent unwrap round trip", () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const path = write(dir, ".claude.json", JSON.stringify(CLAUDE, null, 2) + "\n");
  const cfg = { client: "claude-code", path, fmt: "json" as const };
  configs.writePlan(configs.planFile(cfg, "wrap", TETHER));
  const again = configs.planFile(cfg, "wrap", TETHER);
  assert.equal(again.actionable.length, 0);
  configs.writePlan(configs.planFile(cfg, "unwrap", []));
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), CLAUDE);
});

test("indent and trailing newline", () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const src = { mcpServers: { a: { command: "node", args: ["s.js"] } } };
  const path = write(dir, "mcp.json", JSON.stringify(src, null, 4));
  const plan = configs.planFile(configs.configForPath(path), "wrap", TETHER);
  assert.ok(plan.updated.split("\n")[1]!.startsWith('    "mcpServers"'));
  assert.ok(!plan.updated.endsWith("\n"));
});

test("vscode servers key", () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const src = { servers: { fs: { type: "stdio", command: "node", args: ["fs.js"] }, web: { type: "sse", url: "http://x" } } };
  const path = write(dir, "mcp.json", JSON.stringify(src));
  const plan = configs.planFile({ client: "vscode", path, fmt: "json" }, "wrap", TETHER);
  assert.deepEqual(
    plan.changes.map((c) => [c.name, c.action]),
    [
      ["fs", "wrap"],
      ["web", "skip"],
    ],
  );
});

test("jsonc refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const path = write(dir, "mcp.json", '{\n  // my servers\n  "servers": {}\n}\n');
  const plan = configs.planFile(configs.configForPath(path), "wrap", TETHER);
  assert.match(plan.error, /edit it by hand/);
  assert.equal(configs.writePlan(plan), null);
});

test("only filter", () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const path = write(dir, ".claude.json", JSON.stringify(CLAUDE));
  const plan = configs.planFile({ client: "claude-code", path, fmt: "json" }, "wrap", TETHER, [], new Set(["fetch"]));
  assert.deepEqual(
    plan.actionable.map((c) => c.name),
    ["fetch"],
  );
});

test("write backup mode race", () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const path = write(dir, "mcp.json", JSON.stringify({ mcpServers: { a: { command: "node" } } }));
  chmodSync(path, 0o600);
  const plan = configs.planFile(configs.configForPath(path), "wrap", TETHER);
  const backup = configs.writePlan(plan);
  assert.ok(backup);
  assert.deepEqual(JSON.parse(readFileSync(backup, "utf8")), { mcpServers: { a: { command: "node" } } });
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).mcpServers.a.args, ["run", "--name", "a", "--", "node"]);
  const plan2 = configs.planFile(configs.configForPath(path), "unwrap", []);
  writeFileSync(path, readFileSync(path, "utf8") + " ");
  assert.throws(() => configs.writePlan(plan2));
});

test("codex toml surgical rewrite", () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const path = write(dir, "config.toml", CODEX);
  const plan = configs.planFile({ client: "codex", path, fmt: "toml" }, "wrap", TETHER, ["--restart", "2"]);
  assert.equal(plan.error, "", plan.error);
  const actions = Object.fromEntries(plan.changes.map((c) => [c.name, c.action]));
  assert.equal(actions.github, "wrap");
  assert.equal(actions["my fetch"], "wrap");
  assert.equal(actions.docs, "skip");
  const neu = parseToml(plan.updated) as { mcp_servers: Record<string, { args?: string[]; env?: unknown }>; profiles: unknown };
  assert.deepEqual(neu.mcp_servers.github!.args, [
    "run",
    "--name",
    "github",
    "--restart",
    "2",
    "--",
    "npx",
    "-y",
    "@modelcontextprotocol/server-github",
  ]);
  assert.equal(JSON.stringify(neu.mcp_servers.github!.env), JSON.stringify({ GITHUB_PERSONAL_ACCESS_TOKEN: "x" }));
  assert.deepEqual(neu.mcp_servers["my fetch"]!.args, ["run", "--name", "my fetch", "--restart", "2", "--", "uvx"]);
  assert.equal(JSON.stringify(neu.profiles), JSON.stringify({ fast: { model: "gpt-5-mini" } }));
  assert.ok(plan.updated.startsWith('# Codex config\nmodel = "gpt-5"\n'));
  assert.ok(plan.updated.includes("startup_timeout_sec = 20"));
  configs.writePlan(plan);
  const back = configs.planFile({ client: "codex", path, fmt: "toml" }, "unwrap", []);
  assert.equal(back.error, "");
  assert.equal(JSON.stringify(parseToml(back.updated)), JSON.stringify(parseToml(CODEX)));
});

test("codex inline table refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const path = write(dir, "config.toml", 'mcp_servers = { gh = { command = "npx", args = ["-y", "x"] } }\n');
  const plan = configs.planFile({ client: "codex", path, fmt: "toml" }, "wrap", TETHER);
  assert.ok(plan.error);
  assert.equal(configs.writePlan(plan), null);
});

test("header keys", () => {
  assert.deepEqual(configs.headerKeys('mcp_servers."my server"'), ["mcp_servers", "my server"]);
  assert.deepEqual(configs.headerKeys("mcp_servers . gh"), ["mcp_servers", "gh"]);
  assert.deepEqual(configs.headerKeys("a.'b.c'"), ["a", "b.c"]);
});

test("is wrapped other launch forms", () => {
  assert.ok(configs.isWrapped({ command: "uvx", args: ["mcp-tether", "run", "--", "node", "x.js"] }));
  assert.ok(configs.isWrapped({ command: "python3", args: ["-m", "mcp_tether", "run", "--", "node"] }));
  assert.ok(!configs.isWrapped({ command: "node", args: ["--", "x"] }));
});

function fakeTether(dir: string): string {
  mkdirSync(join(dir, "bin"), { recursive: true });
  const tool = join(dir, "bin", "mcp-tether");
  writeFileSync(tool, "#!/bin/sh\nexit 0\n");
  chmodSync(tool, 0o755);
  return tool;
}

test("cli wrap dry run until write", () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const tether = fakeTether(dir);
  const path = write(dir, "cfg.json", JSON.stringify({ mcpServers: { a: { command: "node", args: ["s.js"] } } }));
  const before = readFileSync(path, "utf8");
  const dry = spawnSync(process.execPath, [CLI, "wrap", "--file", path, "--tether-command", tether, "--diff"], {
    encoding: "utf8",
    env: { ...process.env, MCP_TETHER_CONFIG_HOME: join(dir, "nohome") },
    cwd: dir,
    windowsHide: true,
  });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Dry run: 1 server\(s\) would be tethered/);
  assert.ok(dry.stdout.includes(`"command": ${JSON.stringify(tether)}`) || dry.stdout.includes(`"command": "${tether}"`));
  assert.equal(readFileSync(path, "utf8"), before);
  const wet = spawnSync(process.execPath, [CLI, "wrap", "--file", path, "--tether-command", tether, "--write"], {
    encoding: "utf8",
    env: { ...process.env, MCP_TETHER_CONFIG_HOME: join(dir, "nohome") },
    cwd: dir,
    windowsHide: true,
  });
  assert.equal(wet.status, 0, wet.stderr);
  assert.match(wet.stdout, /backup at/);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).mcpServers.a.command, tether);
  const un = spawnSync(process.execPath, [CLI, "unwrap", "--file", path, "--write"], {
    encoding: "utf8",
    env: { ...process.env, MCP_TETHER_CONFIG_HOME: join(dir, "nohome") },
    cwd: dir,
    windowsHide: true,
  });
  assert.equal(un.status, 0);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), JSON.parse(before));
});

test("cli discovers configs under home", () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const home = join(dir, "nohome");
  mkdirSync(join(home, ".cursor"), { recursive: true });
  writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { c: { command: "node" } } }));
  const res = spawnSync(process.execPath, [CLI, "wrap", "--tether-command", fakeTether(dir)], {
    encoding: "utf8",
    env: { ...process.env, MCP_TETHER_CONFIG_HOME: home },
    cwd: dir,
    windowsHide: true,
  });
  assert.match(res.stdout, /cursor/);
  assert.match(res.stdout, /\+ c: tether/);
});
