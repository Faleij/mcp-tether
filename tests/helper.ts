import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
export const CLI = join(dirname(fileURLToPath(import.meta.url)), "../src/cli.js");
export const SERVER = [process.execPath, join(FIX, "fake-server.js")];
export const CLIENT_PROC = [process.execPath, join(FIX, "client-proc.js")];

export const INIT_PARAMS = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "pytest", version: "0" },
};

export function tetherArgv(...opts: string[]): string[] {
  const server = opts.includes("--") ? [] : SERVER;
  return [process.execPath, CLI, "run", ...opts, "--", ...server];
}

export function tetherArgvServer(opts: string[], server: string[]): string[] {
  return [process.execPath, CLI, "run", ...opts, "--", ...server];
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ESRCH") return false;
    if (err.code === "EPERM") return true;
  }
  if (process.platform === "win32") return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[0];
    return state !== "Z" && state !== "X";
  } catch {
    if (process.platform !== "linux") {
      try {
        const out = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
        return Boolean(out) && !out.startsWith("Z");
      } catch {
        return false;
      }
    }
    return false;
  }
}

export async function waitDead(pids: number[], timeout: number): Promise<number[]> {
  const deadline = Date.now() + timeout * 1000;
  let left = pids.filter(alive);
  while (left.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    left = left.filter(alive);
  }
  return left;
}

export class Reaper {
  pids = new Set<number>();
  track(...pids: number[]): void {
    for (const p of pids) this.pids.add(p);
  }
  cleanup(): void {
    for (const pid of this.pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* */
      }
    }
  }
}

export function serverLog(env: NodeJS.ProcessEnv): string[] {
  const p = env.FAKE_LOG;
  if (!p) return [];
  try {
    return readFileSync(p, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

export class Client {
  strict: boolean;
  proc: ChildProcess;
  raw: Buffer[] = [];
  err: string[] = [];
  other: Record<string, unknown>[] = [];
  private pending = new Map<unknown, (m: Record<string, unknown>) => void>();
  private queue: Record<string, unknown>[] = [];
  closed = false;

  constructor(argv: string[], env: NodeJS.ProcessEnv, strict = true, newSession = false) {
    this.strict = strict;
    this.proc = spawn(argv[0]!, argv.slice(1), {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      detached: newSession,
      windowsHide: true,
    });
    const out = createInterface({ input: this.proc.stdout! });
    out.on("line", (line) => {
      this.raw.push(Buffer.from(line + "\n"));
      if (!this.strict) {
        try {
          JSON.parse(line);
        } catch {
          return;
        }
      }
      const msg = JSON.parse(line) as Record<string, unknown>;
      if ("id" in msg && !("method" in msg) && this.pending.has(msg.id)) {
        this.pending.get(msg.id)!(msg);
        this.pending.delete(msg.id);
      } else if ("method" in msg) this.other.push(msg);
      else this.queue.push(msg);
    });
    this.proc.stderr!.on("data", (c: Buffer) => this.err.push(c.toString("utf8")));
  }

  get stderr(): string {
    return this.err.join("");
  }

  send(obj: unknown): void {
    this.proc.stdin!.write(JSON.stringify(obj) + "\n");
  }

  waitFor(reqId: unknown, timeout = 10): Promise<Record<string, unknown>> {
    const queued = this.queue.findIndex((m) => m.id === reqId && !("method" in m));
    if (queued >= 0) {
      const m = this.queue.splice(queued, 1)[0]!;
      return Promise.resolve(m);
    }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`stream closed waiting for id ${JSON.stringify(reqId)}; stderr:\n${this.stderr}`)), timeout * 1000);
      this.pending.set(reqId, (m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  }

  request(reqId: unknown, method: string, params: unknown = {}, timeout = 10): Promise<Record<string, unknown>> {
    this.send({ jsonrpc: "2.0", id: reqId, method, params });
    return this.waitFor(reqId, timeout);
  }

  async initialize(): Promise<Record<string, unknown>> {
    const resp = await this.request(0, "initialize", INIT_PARAMS);
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return resp;
  }

  call(reqId: unknown, tool: string, arguments_: Record<string, unknown> = {}, timeout = 10): Promise<Record<string, unknown>> {
    return this.request(reqId, "tools/call", { name: tool, arguments: arguments_ }, timeout);
  }

  text(resp: Record<string, unknown>): string {
    return String((resp.result as { content: { text: string }[] }).content[0]!.text);
  }

  closeStdin(): void {
    this.proc.stdin!.end();
  }

  wait(timeout: number): Promise<number> {
    const codeOf = (c: number | null, s: NodeJS.Signals | null) =>
      c ?? (s ? 128 + (s === "SIGTERM" ? 15 : s === "SIGINT" ? 2 : 9) : 1);
    if (this.proc.exitCode !== null || this.proc.signalCode) {
      return Promise.resolve(codeOf(this.proc.exitCode, this.proc.signalCode));
    }
    return new Promise((resolve, reject) => {
      const t = setTimeout(
        () => reject(new Error(`wait timeout exit=${this.proc.exitCode} sig=${this.proc.signalCode} stderr:\n${this.stderr}`)),
        timeout * 1000,
      );
      this.proc.on("exit", (c, s) => {
        clearTimeout(t);
        resolve(codeOf(c, s));
      });
    });
  }
}

export function mkEnv(tmp: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    MCP_TETHER_HOME: join(tmp, "tether-home"),
    FAKE_LOG: join(tmp, "server.log"),
  };
}
