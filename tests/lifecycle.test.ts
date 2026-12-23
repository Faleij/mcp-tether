import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client, CLI, CLIENT_PROC, mkEnv, Reaper, SERVER, serverLog, tetherArgv, tetherArgvServer, waitDead } from "./helper.js";

const FAST = ["--grace", "0.5s", "--term-timeout", "0.5s"];
const NASTY = { FAKE_STUBBORN: "1", FAKE_IGNORE_TERM: "1", FAKE_SETSID: "1" };

function launchClient(argv: string[], env: NodeJS.ProcessEnv, nSpawn: number) {
  const proc = spawn(CLIENT_PROC[0]!, [...CLIENT_PROC.slice(1), String(nSpawn), "--", ...argv], {
    stdio: ["ignore", "pipe", "inherit"],
    env,
    windowsHide: true,
  });
  return new Promise<{ proc: typeof proc; info: Record<string, unknown> }>((resolve, reject) => {
    let buf = "";
    proc.stdout!.on("data", (c: Buffer) => {
      buf += c.toString();
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        resolve({ proc, info: JSON.parse(buf.slice(0, nl)) as Record<string, unknown> });
      }
    });
    proc.on("exit", (c) => reject(new Error("client_proc died " + c)));
  });
}

test("roundtrip and clean exit", async () => {
  const env = mkEnv(mkdtempSync(join(tmpdir(), "t-")));
  const c = new Client(tetherArgv(), env);
  const init = await c.initialize();
  assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, "fake");
  const tools = ((await c.request(1, "tools/list")).result as { tools: { name: string }[] }).tools;
  assert.ok(tools.some((t) => t.name === "echo"));
  assert.equal(c.text(await c.call(2, "echo", { text: "héllo" })), "héllo");
  c.closeStdin();
  assert.equal(await c.wait(10), 0);
  assert.deepEqual(c.other, []);
});

test("baseline without tether the tree leaks", { skip: process.platform === "win32" }, async () => {
  const env = { ...mkEnv(mkdtempSync(join(tmpdir(), "t-"))), ...NASTY };
  const reaper = new Reaper();
  const { proc, info } = await launchClient(SERVER, env, 2);
  const serverPid = (info.server as { pid: number }).pid;
  const tree = [serverPid, ...(info.spawned as number[])];
  reaper.track(...tree);
  proc.kill("SIGKILL");
  await new Promise((r) => proc.on("exit", r));
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(
    tree.filter((p) => {
      try {
        process.kill(p, 0);
        return true;
      } catch {
        return false;
      }
    }),
    tree,
  );
  reaper.cleanup();
});

test("client sigkill leaves no survivors", async () => {
  const env = { ...mkEnv(mkdtempSync(join(tmpdir(), "t-"))), ...NASTY };
  const reaper = new Reaper();
  const { proc, info } = await launchClient(tetherArgv(...FAST), env, 2);
  const tetherPid = info.direct_child as number;
  const tree = [tetherPid, (info.server as { pid: number }).pid, ...(info.spawned as number[])];
  reaper.track(...tree);
  proc.kill("SIGKILL");
  await new Promise((r) => proc.on("exit", r));
  assert.deepEqual(await waitDead(tree, 8), []);
  reaper.cleanup();
});

test("stdin close escalates for stubborn trees", async () => {
  const dir = mkdtempSync(join(tmpdir(), "t-"));
  const env = { ...mkEnv(dir), ...NASTY, FAKE_SPAWN_AT_START: "2" };
  const log = join(dir, "events.jsonl");
  const reaper = new Reaper();
  const c = new Client(tetherArgv(...FAST, "--log", log), env);
  await c.initialize();
  const info = JSON.parse(c.text(await c.call(1, "pid"))) as { pid: number; children: number[] };
  const tree = [info.pid, ...info.children];
  reaper.track(c.proc.pid!, ...tree);
  c.closeStdin();
  assert.equal(await c.wait(10), 0);
  assert.deepEqual(await waitDead(tree, 1), []);
  reaper.cleanup();
});

test("sigterm to tether takes the tree", async () => {
  const env = { ...mkEnv(mkdtempSync(join(tmpdir(), "t-"))), ...NASTY, FAKE_SPAWN_AT_START: "1" };
  const reaper = new Reaper();
  const c = new Client(tetherArgv(...FAST), env);
  await c.initialize();
  const info = JSON.parse(c.text(await c.call(1, "pid"))) as { pid: number; children: number[] };
  const tree = [info.pid, ...info.children];
  reaper.track(c.proc.pid!, ...tree);
  c.proc.kill("SIGTERM");
  assert.equal(await c.wait(10), 128 + 15);
  assert.deepEqual(await waitDead(tree, 1), []);
  reaper.cleanup();
});

test("sigkilled tether still takes direct child", { skip: process.platform !== "linux" }, async () => {
  const env = { ...mkEnv(mkdtempSync(join(tmpdir(), "t-"))), FAKE_STUBBORN: "1", FAKE_IGNORE_TERM: "1" };
  const reaper = new Reaper();
  const c = new Client(tetherArgv(...FAST), env);
  await c.initialize();
  const serverPid = JSON.parse(c.text(await c.call(1, "pid"))).pid as number;
  reaper.track(c.proc.pid!, serverPid);
  c.proc.kill("SIGKILL");
  await c.wait(5);
  assert.deepEqual(await waitDead([serverPid], 5), []);
  reaper.cleanup();
});

test("server crash sweeps descendants", { skip: process.platform === "win32" }, async () => {
  const env = { ...mkEnv(mkdtempSync(join(tmpdir(), "t-"))), FAKE_SPAWN_AT_START: "1", FAKE_IGNORE_TERM: "1" };
  const reaper = new Reaper();
  const c = new Client(tetherArgv(...FAST), env);
  await c.initialize();
  const info = JSON.parse(c.text(await c.call(1, "pid"))) as { pid: number; children: number[] };
  reaper.track(c.proc.pid!, info.pid, ...info.children);
  c.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "crash" } });
  const err = await c.waitFor(2, 10);
  assert.match(String((err.error as { message: string }).message), /exited unexpectedly \(exit code 3\)/);
  assert.equal(await c.wait(10), 3);
  assert.deepEqual(await waitDead([info.pid, ...info.children], 2), []);
  reaper.cleanup();
});

test("setsid escapee adopted after crash", { skip: process.platform !== "linux" }, async () => {
  const env = { ...mkEnv(mkdtempSync(join(tmpdir(), "t-"))), ...NASTY, FAKE_SPAWN_AT_START: "1" };
  const reaper = new Reaper();
  const c = new Client(tetherArgv(...FAST), env);
  await c.initialize();
  const info = JSON.parse(c.text(await c.call(1, "pid"))) as { pid: number; children: number[] };
  const escapee = info.children[0]!;
  reaper.track(c.proc.pid!, info.pid, escapee);
  c.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "crash" } });
  await c.waitFor(2);
  assert.equal(await c.wait(10), 3);
  assert.deepEqual(await waitDead([escapee], 2), []);
  reaper.cleanup();
});

test("spawn failure exits 127", async () => {
  const env = mkEnv(mkdtempSync(join(tmpdir(), "t-")));
  const c = new Client(tetherArgvServer([], ["/nonexistent/mcp-server-xyz"]), env);
  assert.equal(await c.wait(10), 127);
  assert.match(c.stderr, /spawn_failed/);
});

test("registry lists live tether", async () => {
  const env = mkEnv(mkdtempSync(join(tmpdir(), "t-")));
  const c = new Client(tetherArgv("--name", "fake-one"), env);
  await c.initialize();
  const out = spawnSync(process.execPath, [CLI, "ps", "--json"], { encoding: "utf8", env, windowsHide: true });
  assert.equal(out.status, 0, out.stderr);
  const names = (JSON.parse(out.stdout).tethered as { name: string }[]).map((t) => t.name);
  assert.ok(names.includes("fake-one"));
  c.closeStdin();
  await c.wait(10);
});

test("single initialize in server log", async () => {
  const env = mkEnv(mkdtempSync(join(tmpdir(), "t-")));
  const c = new Client(tetherArgv(), env);
  await c.initialize();
  await c.call(1, "echo", { text: "x" });
  c.closeStdin();
  await c.wait(10);
  const log = serverLog(env);
  assert.equal(log.filter((x) => x.startsWith("initialize ")).length, 1);
});

test("claude code shutdown sequence", async () => {
  const env = { ...mkEnv(mkdtempSync(join(tmpdir(), "t-"))), ...NASTY, FAKE_SPAWN_AT_START: "2" };
  const reaper = new Reaper();
  const c = new Client(tetherArgv("--term-timeout", "1s"), env);
  await c.initialize();
  const info = JSON.parse(c.text(await c.call(1, "pid"))) as { pid: number; children: number[] };
  const tree = [info.pid, ...info.children];
  reaper.track(c.proc.pid!, ...tree);
  c.proc.kill("SIGINT");
  await new Promise((r) => setTimeout(r, 100));
  if (c.proc.exitCode === null) c.proc.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 450));
  if (c.proc.exitCode === null) c.proc.kill("SIGKILL");
  await c.wait(5);
  assert.deepEqual(await waitDead(tree, 6), []);
  reaper.cleanup();
});

test("process group kill of tether", { skip: process.platform === "win32" }, async () => {
  const env = { ...mkEnv(mkdtempSync(join(tmpdir(), "t-"))), ...NASTY, FAKE_SPAWN_AT_START: "1" };
  const reaper = new Reaper();
  const c = new Client(tetherArgv("--term-timeout", "0.5s"), env, true, true);
  await c.initialize();
  const info = JSON.parse(c.text(await c.call(1, "pid"))) as { pid: number; children: number[] };
  const tree = [info.pid, ...info.children];
  reaper.track(c.proc.pid!, ...tree);
  process.kill(-c.proc.pid!, "SIGKILL");
  await c.wait(5);
  assert.deepEqual(await waitDead(tree, 6), []);
  reaper.cleanup();
});

test("tether sigkill mid session", async () => {
  const env = { ...mkEnv(mkdtempSync(join(tmpdir(), "t-"))), ...NASTY, FAKE_SPAWN_AT_START: "2" };
  const reaper = new Reaper();
  const c = new Client(tetherArgv("--term-timeout", "0.5s"), env);
  await c.initialize();
  const info = JSON.parse(c.text(await c.call(1, "pid"))) as { pid: number; children: number[] };
  const tree = [info.pid, ...info.children];
  reaper.track(c.proc.pid!, ...tree);
  c.proc.kill("SIGKILL");
  await c.wait(5);
  assert.deepEqual(await waitDead(tree, 6), []);
  reaper.cleanup();
});
