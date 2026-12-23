import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const n = Number(process.argv[1]);
const cmd = process.argv.slice(process.argv.indexOf("--") + 1);
const p = spawn(cmd[0]!, cmd.slice(1), { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });

function call(i: number, method: string, params: unknown = {}): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onLine = (line: string) => {
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg.id === i) {
        rl.off("line", onLine);
        resolve(msg);
      }
    };
    const rl = createInterface({ input: p.stdout! });
    rl.on("line", onLine);
    p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n");
    setTimeout(() => reject(new Error("timeout")), 20_000);
  });
}

const rl = createInterface({ input: p.stdout! });
function waitId(i: number): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const onLine = (line: string) => {
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg.id === i) {
        rl.off("line", onLine);
        resolve(msg);
      }
    };
    rl.on("line", onLine);
  });
}

async function main(): Promise<void> {
  p.stdin!.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
    }) + "\n",
  );
  await waitId(1);
  p.stdin!.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const spawned: number[] = [];
  for (let k = 0; k < n; k++) {
    p.stdin!.write(
      JSON.stringify({ jsonrpc: "2.0", id: 10 + k, method: "tools/call", params: { name: "spawn", arguments: {} } }) + "\n",
    );
    const msg = await waitId(10 + k);
    const text = (msg.result as { content: { text: string }[] }).content[0]!.text;
    spawned.push(Number(text));
  }
  p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "pid" } }) + "\n");
  const reportMsg = await waitId(99);
  const report = JSON.parse((reportMsg.result as { content: { text: string }[] }).content[0]!.text);
  process.stdout.write(JSON.stringify({ direct_child: p.pid, spawned, server: report }) + "\n");
  setInterval(() => {
    /* idle */
  }, 1000);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

void call;
