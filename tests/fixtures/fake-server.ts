import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOLS = ["echo", "pid", "sleep", "crash", "spawn", "stray", "ask"];

function log(line: string): void {
  const path = process.env.FAKE_LOG;
  if (path) appendFileSync(path, line + "\n");
}

function send(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function spawnChild(doSetsid: boolean): number {
  const cmd = [process.execPath, join(HERE, "stubborn-child.js")];
  if (doSetsid) cmd.push("--setsid");
  const p = spawn(cmd[0]!, cmd.slice(1), {
    stdio: ["ignore", "inherit", "inherit"],
    detached: doSetsid,
    windowsHide: true,
  });
  p.unref();
  return p.pid!;
}

function result(reqId: unknown, text: string): void {
  send({ jsonrpc: "2.0", id: reqId, result: { content: [{ type: "text", text }] } });
}

if (process.env.FAKE_IGNORE_TERM) {
  process.on("SIGTERM", () => {
    /* ignore */
  });
  process.on("SIGHUP", () => {
    /* ignore */
  });
}
const setsid = Boolean(process.env.FAKE_SETSID);
const started: number[] = [];
for (let i = 0; i < Number(process.env.FAKE_SPAWN_AT_START ?? "0"); i++) started.push(spawnChild(setsid));
log(`start ${process.pid} children=${JSON.stringify(started)}`);

const rl = createInterface({ input: process.stdin });
rl.on("line", (raw) => {
  const line = raw.trim();
  if (!line) return;
  const msg = JSON.parse(line) as Record<string, unknown>;
  const method = msg.method as string | undefined;
  const reqId = msg.id;
  if (method === "initialize") {
    log(`initialize ${JSON.stringify(reqId)}`);
    const params = (msg.params ?? {}) as Record<string, unknown>;
    send({
      jsonrpc: "2.0",
      id: reqId,
      result: {
        protocolVersion: params.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fake", version: "1.0" },
      },
    });
  } else if (method === "notifications/initialized") log("initialized");
  else if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: reqId,
      result: { tools: TOOLS.map((t) => ({ name: t, inputSchema: { type: "object" } })) },
    });
  } else if (method === "tools/call") {
    const params = msg.params as { name: string; arguments?: Record<string, unknown> };
    const name = params.name;
    const args = params.arguments ?? {};
    if (name === "echo") result(reqId, String(args.text ?? ""));
    else if (name === "pid") result(reqId, JSON.stringify({ pid: process.pid, children: started }));
    else if (name === "sleep") {
      setTimeout(() => result(reqId, "slept"), Number(args.seconds ?? 1) * 1000);
    } else if (name === "crash") process.exit(3);
    else if (name === "spawn") {
      const pid = spawnChild(Boolean(args.setsid ?? setsid));
      started.push(pid);
      result(reqId, String(pid));
    } else if (name === "stray") {
      console.log("debug: this console.log went to stdout by mistake");
      result(reqId, "ok");
    } else if (name === "ask") {
      send({ jsonrpc: "2.0", id: "srv-1", method: "roots/list" });
      result(reqId, "asked");
    }
  } else if (reqId !== undefined && method !== undefined) {
    send({ jsonrpc: "2.0", id: reqId, error: { code: -32601, message: "no such method" } });
  }
});
rl.on("close", () => {
  log("stdin-eof");
  if (process.env.FAKE_STUBBORN) {
    setInterval(() => {
      /* */
    }, 1000);
  } else process.exit(0);
});
