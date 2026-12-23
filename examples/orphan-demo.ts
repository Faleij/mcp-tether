/** Reproduce the orphaned MCP server bug, then the same crash with mcp-tether. */

import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = join(ROOT, "tests", "fixtures");
const SERVER = [process.execPath, join(FIX, "fake-server.ts")];
const CLIENT = [process.execPath, join(FIX, "client-proc.ts")];
const CLI = join(ROOT, "src", "cli.ts");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function scenario(serverArgv: string[], env: NodeJS.ProcessEnv, wait: number) {
  const client = spawn(CLIENT[0]!, [...CLIENT.slice(1), "2", "--", ...serverArgv], {
    stdio: ["ignore", "pipe", "inherit"],
    env,
    windowsHide: true,
  });
  const info = await new Promise<Record<string, unknown>>((resolve, reject) => {
    let buf = "";
    client.stdout!.on("data", (c: Buffer) => {
      buf += c.toString();
      const nl = buf.indexOf("\n");
      if (nl >= 0) resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
    });
    client.on("exit", () => reject(new Error("client died")));
  });
  const tree = [(info.server as { pid: number }).pid, ...(info.spawned as number[])];
  if (!tree.includes(info.direct_child as number)) tree.unshift(info.direct_child as number);
  client.kill("SIGKILL");
  await new Promise((r) => client.on("exit", r));
  const t0 = Date.now();
  let left = [...tree];
  while (left.length && Date.now() - t0 < wait * 1000) {
    await new Promise((r) => setTimeout(r, 50));
    left = left.filter(alive);
  }
  return { tree, left, took: (Date.now() - t0) / 1000 };
}

async function main(): Promise<number> {
  const env = { ...process.env, FAKE_STUBBORN: "1", FAKE_IGNORE_TERM: "1", FAKE_SETSID: "1", MCP_TETHER_HOME: mkdtempSync(join(tmpdir(), "tether-")) };
  console.log("A client is SIGKILLed while its stdio MCP server runs. The server ignores");
  console.log("stdin EOF and SIGTERM and has spawned 2 helpers (one setsid()).\n");
  const a = await scenario(SERVER, env, 3);
  console.log(`without mcp-tether: ${a.left.length}/${a.tree.length} processes still running 3s after the client died`);
  for (const p of a.left) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      /* */
    }
  }
  const tether = [process.execPath, CLI, "run", "--grace", "1s", "--term-timeout", "1s", "--", ...SERVER];
  const b = await scenario(tether, env, 10);
  console.log(
    `with mcp-tether:    ${b.left.length}/${b.tree.length} processes still running (tether + server + 2 helpers), all gone ${b.took.toFixed(1)}s after the client died`,
  );
  for (const p of b.left) {
    try {
      process.kill(p, "SIGKILL");
    } catch {
      /* */
    }
  }
  const ok = a.left.length === a.tree.length && b.left.length === 0;
  if (!ok) console.error("UNEXPECTED RESULT");
  return ok ? 0 : 1;
}

main().then((c) => process.exit(c));
