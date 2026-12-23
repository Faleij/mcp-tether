import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { CLI, ROOT } from "./helper.js";

function cli(args: string[], extra: { env?: NodeJS.ProcessEnv; cwd?: string } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    timeout: 20_000,
    env: extra.env ?? { PATH: "/usr/bin:/bin", HOME: tmpdir() },
    cwd: extra.cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

const CONFIG = '{"mcpServers": {"a": {"command": "echo", "args": ["x"]}, "r": {"url": "http://x"}}}';

for (const sub of ["run", "wrap"]) {
  for (const value of ["0", "0s", "0ms", "0.0m"]) {
    test(`idle zero refused ${sub} ${value}`, () => {
      const tail =
        sub === "run"
          ? ["--", process.execPath, "-e", ""]
          : ["--tether-command", "/abs/t", "--file", "/nonexistent.json"];
      const r = cli([sub, "--idle", value, ...tail]);
      assert.equal(r.status, 2);
      assert.match(r.stderr, /must be greater than zero/);
    });
  }
}

for (const sub of ["run", "wrap"]) {
  for (const value of ["-1", "-5"]) {
    test(`negative restart refused ${sub} ${value}`, () => {
      const tail =
        sub === "run"
          ? ["--", process.execPath, "-e", ""]
          : ["--tether-command", "/abs/t", "--file", "/nonexistent.json"];
      const r = cli([sub, `--restart=${value}`, ...tail]);
      assert.equal(r.status, 2);
      assert.match(r.stderr, /must be 0 or more/);
    });
  }
}

test("restart not a number", () => {
  const r = cli(["run", "--restart", "x", "--", process.execPath, "-e", ""]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not a whole number/);
});

test("valid idle and zero restart", () => {
  const r = cli(["run", "--idle", "1s", "--restart", "0", "--", process.execPath, "-e", ""]);
  assert.equal(r.status, 0, r.stderr);
});

for (const value of ["/nonexistent/mcp-tether", "relative/not-there", "", "'unclosed"]) {
  test(`tether-command refused ${value}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "tether-"));
    const cfg = join(dir, "c.json");
    writeFileSync(cfg, CONFIG);
    const r = cli(["wrap", "--file", cfg, "--write", "--tether-command", value]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /tether-command/);
    assert.equal(readFileSync(cfg, "utf8"), CONFIG);
    assert.deepEqual(readdirSync(dir), ["c.json"]);
  });
}

test("tether-command not executable", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "tether-"));
  const cfg = join(dir, "c.json");
  const tool = join(dir, "tool");
  writeFileSync(cfg, CONFIG);
  writeFileSync(tool, "#!/bin/sh\n");
  const r = cli(["wrap", "--file", cfg, "--tether-command", tool]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not an executable file/);
});

test("tether-command relative is made absolute", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "tether-"));
  const cfg = join(dir, "c.json");
  const tool = join(dir, "tool");
  writeFileSync(cfg, CONFIG);
  writeFileSync(tool, "#!/bin/sh\n");
  chmodSync(tool, 0o755);
  const r = spawnSync(process.execPath, [CLI, "wrap", "--file", "c.json", "--write", "--tether-command", "./tool"], {
    encoding: "utf8",
    timeout: 20_000,
    env: { PATH: "/usr/bin:/bin" },
    cwd: dir,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(readFileSync(cfg, "utf8").includes(tool));
});

for (const mode of ["wrap", "unwrap"]) {
  test(`unknown server name ${mode}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "tether-"));
    const cfg = join(dir, "c.json");
    writeFileSync(cfg, CONFIG);
    const extra = mode === "wrap" ? ["--tether-command", process.execPath] : [];
    const r = cli([mode, "--file", cfg, "--server", "typo", "--write", ...extra]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no server named "typo"/);
    assert.match(r.stderr, /known: a, r/);
    assert.equal(readFileSync(cfg, "utf8"), CONFIG);
  });
}

test("unknown name blocks writes", () => {
  const dir = mkdtempSync(join(tmpdir(), "tether-"));
  const cfg = join(dir, "c.json");
  writeFileSync(cfg, CONFIG);
  const r = cli(["wrap", "--file", cfg, "--server", "a", "--server", "typo", "--write", "--tether-command", process.execPath]);
  assert.equal(r.status, 2);
  assert.equal(readFileSync(cfg, "utf8"), CONFIG);
});

test("known remote name still works", () => {
  const dir = mkdtempSync(join(tmpdir(), "tether-"));
  const cfg = join(dir, "c.json");
  writeFileSync(cfg, CONFIG);
  const r = cli(["wrap", "--file", cfg, "--server", "r", "--tether-command", process.execPath]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /remote server/);
  const r2 = cli(["unwrap", "--file", cfg, "--server", "a"]);
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /Nothing to do/);
});

void ROOT;
void mkdirSync;
