import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { CLI } from "./helper.js";

function wrap(path: string, extra: string[] = []) {
  return spawnSync(process.execPath, [CLI, "wrap", "--tether-command", process.execPath, "--file", path, ...extra], {
    encoding: "utf8",
    timeout: 20_000,
    env: { PATH: "/usr/bin:/bin" },
    windowsHide: true,
  });
}

function cfg(dir: string, data: unknown): string {
  const p = join(dir, "mcp.json");
  writeFileSync(p, JSON.stringify(data));
  return p;
}

const entries: [unknown, string][] = [
  [{ command: "npx", args: "-y some-pkg" }, "'args' must be an array of strings (found string)"],
  [{ command: "npx", args: { a: 1 } }, "'args' must be an array of strings (found object)"],
  [{ command: "npx", args: ["-y", 3] }, "found a non-string item"],
  [{ command: ["npx", "-y", "x"] }, "'command' must be a non-empty string (found array)"],
  [{ command: 7 }, "'command' must be a non-empty string (found number)"],
  [{ command: "" }, "found empty string"],
  [{ args: ["x"] }, "no 'command' to wrap"],
  ["npx -y some-pkg", "entry must be an object (found string)"],
];

for (const [entry, reason] of entries) {
  test(`malformed skipped: ${reason}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "t-"));
    const path = cfg(dir, { mcpServers: { a: entry } });
    const before = readFileSync(path, "utf8");
    const r = wrap(path, ["--write"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /a: skip/);
    assert.ok(r.stdout.includes(reason));
    assert.ok(!r.stdout.includes("remote server"));
    assert.equal(readFileSync(path, "utf8"), before);
    assert.equal(readdirSync(dir).filter((n) => n.includes(".bak")).length, 0);
    assert.equal(readdirSync(dir).length, 1);
  });
}

test("good next to bad still wrapped", () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const path = cfg(dir, {
    mcpServers: { bad: { command: "npx", args: "-y x" }, good: { command: "npx", args: ["-y", "x"] } },
  });
  const r = wrap(path, ["--write"]);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(data.mcpServers.bad, { command: "npx", args: "-y x" });
  assert.equal(data.mcpServers.good.command, process.execPath);
  assert.deepEqual(data.mcpServers.good.args, ["run", "--name", "good", "--", "npx", "-y", "x"]);
  assert.match(r.stdout, /bad: skip/);
  assert.match(r.stdout, /good: tether/);
});

for (const key of ["mcpServers", "servers"]) {
  for (const [value, kind] of [
    [[{ command: "npx" }], "array"],
    ["npx", "string"],
    [5, "number"],
  ] as [unknown, string][]) {
    test(`table not object ${key} ${kind}`, () => {
      const dir = mkdtempSync(join(tmpdir(), "t-"));
      const r = wrap(cfg(dir, { [key]: value }));
      assert.equal(r.status, 0, r.stderr);
      assert.ok(r.stdout.includes(`'${key}' must be an object of named servers (found ${kind})`));
      assert.ok(!r.stdout.includes("(no stdio servers)"));
    });
  }
}

test("remote and null args", () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const path = cfg(dir, {
    mcpServers: {
      r: { url: "https://x.example/mcp" },
      t: { type: "http", command: ["x"] },
      n: { command: "npx", args: null },
    },
  });
  const r = wrap(path);
  assert.match(r.stdout, /r: skip, remote server/);
  assert.match(r.stdout, /t: skip, remote server/);
  assert.match(r.stdout, /n: tether/);
});

test("server flag finds malformed", () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const r = wrap(cfg(dir, { mcpServers: { a: "npx x" } }), ["--server", "a"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /a: skip/);
});

test("codex toml string args skipped", () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const path = join(dir, "config.toml");
  writeFileSync(path, '[mcp_servers.a]\ncommand = "npx"\nargs = "-y pkg"\n');
  const before = readFileSync(path, "utf8");
  const r = wrap(path, ["--write"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /a: skip, 'args' must be an array of strings \(found string\)/);
  assert.equal(readFileSync(path, "utf8"), before);
});
