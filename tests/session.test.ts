import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { alive, Client, mkEnv, Reaper, serverLog, tetherArgv, waitDead } from "./helper.js";

async function pidOf(c: Client, reqId: number): Promise<number> {
  return Number(JSON.parse(c.text(await c.call(reqId, "pid"))).pid);
}

test("stray stdout diverted", async () => {
  const env = mkEnv(mkdtempSync(join(tmpdir(), "t-")));
  const c = new Client(tetherArgv(), env);
  await c.initialize();
  assert.equal(c.text(await c.call(1, "stray")), "ok");
  c.closeStdin();
  await c.wait(10);
  assert.match(c.stderr, /console.log went to stdout by mistake/);
  assert.ok(c.raw.every((line) => line.toString().trim().startsWith("{")));
});

test("allow stdout noise", async () => {
  const env = mkEnv(mkdtempSync(join(tmpdir(), "t-")));
  const c = new Client(tetherArgv("--allow-stdout-noise"), env, false);
  await c.initialize();
  c.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "stray" } });
  await new Promise((r) => setTimeout(r, 1000));
  assert.ok(c.raw.some((line) => line.includes("console.log")));
  c.proc.kill();
});

test("hibernate then wake", async () => {
  const env = mkEnv(mkdtempSync(join(tmpdir(), "t-")));
  const reaper = new Reaper();
  const c = new Client(tetherArgv("--idle", "600ms", "--grace", "0.3s"), env);
  await c.initialize();
  const first = await pidOf(c, 1);
  reaper.track(c.proc.pid!, first);
  assert.deepEqual(await waitDead([first], 5), []);
  const second = await pidOf(c, 2);
  reaper.track(second);
  assert.notEqual(second, first);
  assert.equal(c.text(await c.call(3, "echo", { text: "still here" })), "still here");
  assert.deepEqual(c.other, []);
  const log = serverLog(env);
  const inits = log.filter((x) => x.startsWith("initialize "));
  assert.equal(inits.length, 2);
  assert.ok(inits[1]!.includes("mcp-tether-replay-"));
  assert.equal(log.filter((x) => x === "initialized").length, 2);
  c.closeStdin();
  assert.equal(await c.wait(10), 0);
  reaper.cleanup();
});

test("buffered burst during wake", async () => {
  const env = mkEnv(mkdtempSync(join(tmpdir(), "t-")));
  const reaper = new Reaper();
  const c = new Client(tetherArgv("--idle", "400ms", "--grace", "0.2s"), env);
  await c.initialize();
  const first = await pidOf(c, 1);
  reaper.track(c.proc.pid!, first);
  assert.deepEqual(await waitDead([first], 5), []);
  for (let i = 10; i < 20; i++) {
    c.send({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "echo", arguments: { text: String(i) } } });
  }
  const got = [];
  for (let i = 10; i < 20; i++) got.push(await c.waitFor(i));
  assert.deepEqual(
    got.map((r) => c.text(r)),
    [...Array(10)].map((_, i) => String(i + 10)),
  );
  c.proc.kill();
  reaper.cleanup();
});

test("no hibernation while request in flight", async () => {
  const env = mkEnv(mkdtempSync(join(tmpdir(), "t-")));
  const reaper = new Reaper();
  const c = new Client(tetherArgv("--idle", "300ms"), env);
  await c.initialize();
  const pid = await pidOf(c, 1);
  reaper.track(c.proc.pid!, pid);
  assert.equal(c.text(await c.call(2, "sleep", { seconds: 1.5 })), "slept");
  assert.equal(await pidOf(c, 3), pid);
  c.proc.kill();
  reaper.cleanup();
});

test("no hibernation while server waits on client", async () => {
  const env = mkEnv(mkdtempSync(join(tmpdir(), "t-")));
  const reaper = new Reaper();
  const c = new Client(tetherArgv("--idle", "300ms"), env);
  await c.initialize();
  const pid = await pidOf(c, 1);
  reaper.track(c.proc.pid!, pid);
  await c.call(2, "ask");
  const until = Date.now() + 2000;
  while (!c.other.some((m) => m.method === "roots/list") && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(c.other.some((m) => m.method === "roots/list"));
  await new Promise((r) => setTimeout(r, 1000));
  assert.ok(alive(pid));
  c.send({ jsonrpc: "2.0", id: "srv-1", result: { roots: [] } });
  assert.deepEqual(await waitDead([pid], 5), []);
  c.proc.kill();
  reaper.cleanup();
});

test("cancelled request does not pin server", async () => {
  const env = mkEnv(mkdtempSync(join(tmpdir(), "t-")));
  const reaper = new Reaper();
  const c = new Client(tetherArgv("--idle", "500ms", "--grace", "0.2s", "--term-timeout", "0.2s"), env);
  await c.initialize();
  const pid = await pidOf(c, 1);
  reaper.track(c.proc.pid!, pid);
  c.send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "sleep", arguments: { seconds: 30 } } });
  c.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } });
  assert.deepEqual(await waitDead([pid], 5), []);
  c.proc.kill();
  reaper.cleanup();
});

test("restart after crash", { skip: process.platform === "win32" }, async () => {
  const env = mkEnv(mkdtempSync(join(tmpdir(), "t-")));
  const reaper = new Reaper();
  const c = new Client(tetherArgv("--restart", "1", "--grace", "0.3s"), env);
  await c.initialize();
  const first = await pidOf(c, 1);
  reaper.track(c.proc.pid!, first);
  c.send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "crash" } });
  const err = await c.waitFor(5);
  assert.equal((err.error as { code: number }).code, -32603);
  assert.match((err.error as { message: string }).message, /restarted/);
  const second = await pidOf(c, 6);
  reaper.track(second);
  assert.notEqual(second, first);
  c.send({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "crash" } });
  assert.match(((await c.waitFor(8)).error as { message: string }).message, /exit code 3/);
  assert.equal(await c.wait(10), 3);
  assert.equal(serverLog(env).filter((x) => x.startsWith("initialize ")).length, 2);
  reaper.cleanup();
});

test("wake with no initialize", async () => {
  const env = mkEnv(mkdtempSync(join(tmpdir(), "t-")));
  const c = new Client(tetherArgv("--idle", "300ms", "--grace", "0.2s"), env);
  const resp = await c.request(1, "tools/list");
  assert.ok((resp.result as { tools: unknown[] }).tools);
  await new Promise((r) => setTimeout(r, 1200));
  assert.ok(((await c.request(2, "tools/list")).result as { tools: unknown[] }).tools);
  c.proc.kill();
});
