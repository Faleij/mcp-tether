/** Minimal stdio MCP server: two setsid helpers + signal log. argv[1]=marker argv[2]=logfile */

import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const MARK = process.argv[2] ?? "";
const LOG = process.argv[3] ?? "";
const T0 = performance.now();

function log(msg: string): void {
  appendFileSync(LOG, `${((performance.now() - T0) / 1000).toFixed(3)} ${msg}\n`);
}

function onSignal(name: string): void {
  log(`signal ${name}`);
}
process.on("SIGINT", () => onSignal("SIGINT"));
process.on("SIGTERM", () => onSignal("SIGTERM"));

for (let i = 0; i < 2; i++) {
  spawn(process.execPath, ["-e", `setInterval(()=>{},1000); process.title=${JSON.stringify(MARK)}`], {
    detached: true,
    stdio: "ignore",
  }).unref();
}
log("started");

function send(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line) as Record<string, unknown>;
  const mid = msg.id;
  const method = msg.method;
  if (mid === undefined) return;
  if (method === "initialize") {
    const params = (msg.params ?? {}) as Record<string, unknown>;
    send({
      jsonrpc: "2.0",
      id: mid,
      result: {
        protocolVersion: params.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "probe", version: "0" },
      },
    });
  } else if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: mid,
      result: { tools: [{ name: "ping", description: "Returns pong.", inputSchema: { type: "object", properties: {} } }] },
    });
  } else if (method === "tools/call") {
    send({ jsonrpc: "2.0", id: mid, result: { content: [{ type: "text", text: "pong" }] } });
  } else send({ jsonrpc: "2.0", id: mid, error: { code: -32601, message: "not found" } });
});
rl.on("close", () => {
  log("stdin EOF (ignored, keep running)");
  setInterval(() => {
    /* */
  }, 1000);
});
