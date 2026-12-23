/** Line-level stdio proxy that owns the MCP server lifetime. */

import { read as fsRead } from "node:fs";
import { createWriteStream, type WriteStream } from "node:fs";
import { defaultLabel, LAUNCHERS } from "./labels.js";
import * as registry from "./registry.js";
import { ServerHandle, WardenClient, WardenLost } from "./warden.js";

export { defaultLabel, LAUNCHERS };

export const REPLAY_PREFIX = "mcp-tether-replay-";

export type Options = {
  command: string[];
  name?: string;
  grace?: number;
  termTimeout?: number;
  idle?: number | null;
  restart?: number;
  parentPoll?: number;
  initTimeout?: number;
  strictStdout?: boolean;
  logPath?: string | null;
  verbose?: boolean;
  env?: Record<string, string> | null;
};

function labelOf(opts: Options): string {
  return opts.name || defaultLabel(opts.command);
}

export type State = "running" | "waking" | "hibernating" | "stopping";

type Event = { kind: string; gen: number; data: Buffer };

export function idKey(value: unknown): string {
  return JSON.stringify(value);
}

export function parseMessage(line: Buffer): Record<string, unknown>[] | null {
  try {
    const obj = JSON.parse(line.toString("utf8")) as unknown;
    if (obj && typeof obj === "object" && !Array.isArray(obj)) return [obj as Record<string, unknown>];
    if (Array.isArray(obj) && obj.length && obj.every((x) => x && typeof x === "object" && !Array.isArray(x))) {
      return obj as Record<string, unknown>[];
    }
    return null;
  } catch {
    return null;
  }
}

export function errorResponse(reqId: unknown, message: string): Buffer {
  return Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: reqId, error: { code: -32603, message } }) + "\n");
}

class WaitQueue {
  private items: Event[] = [];
  private waiters: ((e: Event | undefined) => void)[] = [];

  put(e: Event): void {
    const w = this.waiters.shift();
    if (w) w(e);
    else this.items.push(e);
  }

  get(timeout: number): Promise<Event | undefined> {
    if (this.items.length) return Promise.resolve(this.items.shift());
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        const i = this.waiters.indexOf(fn);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(undefined);
      }, timeout * 1000);
      const fn = (e: Event | undefined) => {
        clearTimeout(t);
        resolve(e);
      };
      this.waiters.push(fn);
    });
  }

  getNowait(): Event | undefined {
    return this.items.shift();
  }
}

export class Tether {
  opts: Required<Pick<Options, "command">> & Options;
  q = new WaitQueue();
  state: State = "running";
  child: ServerHandle | null = null;
  warden: WardenClient | null = null;
  gen = 0;
  stats = {
    spawns: 0,
    hibernations: 0,
    restarts: 0,
    stray_stdout_lines: 0,
    forced_kills: 0,
    to_server: 0,
    to_client: 0,
  };
  exitCode: number | null = null;
  stopDeadline = 0;
  stopReason = "";
  clientEof = false;
  clientGone = false;
  initRequest: Record<string, unknown> | null = null;
  initializedNote: Buffer | null = null;
  replayId: string | null = null;
  wakeDeadline = 0;
  buffer: Buffer[] = [];
  clientPending = new Map<string, [unknown, string]>();
  serverPending = new Set<string>();
  staleServerIds = new Set<string>();
  lastActivity = now();
  restartsLeft: number;
  childExitedAt: number | null = null;
  fastExit = false;
  parentPid = process.ppid;
  nextParentCheck = 0;
  started = Date.now() / 1000;
  private logFh: WriteStream | null = null;
  private grace: number;
  private termTimeout: number;
  private idle: number | null;
  private parentPoll: number;
  private initTimeout: number;
  private strictStdout: boolean;

  constructor(opts: Options) {
    if (!opts.command.length) throw new Error("no server command given");
    this.opts = opts;
    this.grace = opts.grace ?? 3;
    this.termTimeout = opts.termTimeout ?? 2;
    this.idle = opts.idle ?? null;
    this.restartsLeft = opts.restart ?? 0;
    this.parentPoll = opts.parentPoll ?? 0.5;
    this.initTimeout = opts.initTimeout ?? 30;
    this.strictStdout = opts.strictStdout ?? true;
  }

  event(kind: string, loud = false, fields: Record<string, unknown> = {}): void {
    const rec = { ts: Math.round(Date.now() / 10) / 100, event: kind, name: labelOf(this.opts), ...fields };
    if (this.logFh) {
      try {
        this.logFh.write(JSON.stringify(rec) + "\n");
      } catch {
        /* */
      }
    }
    if (loud || this.opts.verbose) {
      const detail = Object.entries(fields)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ");
      try {
        process.stderr.write(`[mcp-tether:${labelOf(this.opts)}] ${kind} ${detail}`.trimEnd() + "\n");
      } catch {
        /* */
      }
    }
  }

  private registry(): void {
    const child = this.child;
    registry.writeEntry(process.pid, {
      tether_pid: process.pid,
      client_pid: this.parentPid,
      server_pid: child && child.poll() === null ? child.pid : null,
      name: labelOf(this.opts),
      command: this.opts.command,
      state: this.state,
      started: this.started,
      idle: this.idle,
      spawns: this.stats.spawns,
      hibernations: this.stats.hibernations,
      restarts: this.stats.restarts,
      stray_stdout_lines: this.stats.stray_stdout_lines,
      forced_kills: this.stats.forced_kills,
    });
  }

  private pump(stream: NodeJS.ReadableStream | number, kind: string, eofKind: string, gen: number): void {
    if (typeof stream === "number") {
      const readMore = (pending: Buffer) => {
        const buf = Buffer.alloc(65536);
        fsRead(stream, buf, 0, buf.length, null, (err, n) => {
          if (err || !n) {
            if (pending.length) this.q.put({ kind, gen, data: pending });
            this.q.put({ kind: eofKind, gen, data: Buffer.alloc(0) });
            return;
          }
          let acc = Buffer.concat([pending, buf.subarray(0, n)]);
          for (;;) {
            const nl = acc.indexOf(0x0a);
            if (nl < 0) break;
            this.q.put({ kind, gen, data: acc.subarray(0, nl + 1) });
            acc = acc.subarray(nl + 1);
          }
          readMore(acc);
        });
      };
      readMore(Buffer.alloc(0));
      return;
    }
    let pending = Buffer.alloc(0);
    stream.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        const nl = pending.indexOf(0x0a);
        if (nl < 0) break;
        this.q.put({ kind, gen, data: pending.subarray(0, nl + 1) });
        pending = pending.subarray(nl + 1);
      }
    });
    stream.on("end", () => {
      if (pending.length) this.q.put({ kind, gen, data: pending });
      this.q.put({ kind: eofKind, gen, data: Buffer.alloc(0) });
    });
    stream.on("error", () => this.q.put({ kind: eofKind, gen, data: Buffer.alloc(0) }));
  }

  private async spawnChild(): Promise<boolean> {
    this.gen += 1;
    if (!this.warden) return false;
    let got: ServerHandle | string;
    try {
      got = await this.warden.spawn(this.opts.command, this.opts.env ?? null);
    } catch (exc) {
      got = `warden unavailable: ${exc}`;
    }
    if (typeof got === "string") {
      this.event("spawn_failed", true, { error: got, command: this.opts.command.join(" ") });
      return false;
    }
    this.child = got;
    this.childExitedAt = null;
    this.stats.spawns += 1;
    this.pump(got.stdout, "server", "server_eof", this.gen);
    this.event("spawn", false, { pid: got.pid, gen: this.gen });
    this.registry();
    return true;
  }

  private async stopChild(graceful: boolean, reason: string): Promise<void> {
    const child = this.child;
    if (!child || !this.warden) return;
    child.closeStdin();
    let report: Record<string, unknown> = {};
    try {
      report = await this.warden.stop(child, graceful ? this.grace : 0, this.termTimeout);
    } catch (exc) {
      this.event("warden_lost", true, { error: String(exc) });
    }
    const forced = (report.forced as number[]) || [];
    const survivors = (report.survivors as number[]) || [];
    this.stats.forced_kills += forced.length;
    this.event("stopped", false, {
      reason,
      exit_code: child.returncode,
      tree: report.tree ?? 0,
      forced: forced.length,
      survivors,
    });
    if (survivors.length) this.event("survivors", true, { pids: survivors });
    this.child = null;
    this.gen += 1;
  }

  private toServer(line: Buffer): void {
    const child = this.child;
    if (!child) return;
    try {
      child.write(line[line.length - 1] === 0x0a ? line : Buffer.concat([line, Buffer.from("\n")]));
      this.stats.to_server += 1;
    } catch {
      /* */
    }
  }

  private toClient(line: Buffer): void {
    if (this.clientGone) return;
    try {
      const buf = line[line.length - 1] === 0x0a ? line : Buffer.concat([line, Buffer.from("\n")]);
      process.stdout.write(buf);
      this.stats.to_client += 1;
    } catch {
      this.clientGone = true;
      void this.beginStop("client stopped reading", 0);
    }
  }

  private onClient(line: Buffer): void {
    this.lastActivity = now();
    const msgs = parseMessage(line);
    let forward = true;
    for (const m of msgs ?? []) {
      const method = m.method;
      if (typeof method === "string" && "id" in m) {
        this.clientPending.set(idKey(m.id), [m.id, method]);
        if (method === "initialize") this.initRequest = m;
      } else if (typeof method === "string") {
        if (method === "notifications/initialized") this.initializedNote = line;
        else if (method === "notifications/cancelled") {
          const params = m.params;
          if (params && typeof params === "object" && params !== null && "requestId" in (params as object)) {
            this.clientPending.delete(idKey((params as { requestId: unknown }).requestId));
          }
        }
      } else if ("id" in m) {
        const key = idKey(m.id);
        this.serverPending.delete(key);
        if (this.staleServerIds.has(key)) {
          this.staleServerIds.delete(key);
          forward = (msgs?.length ?? 0) > 1;
        }
      }
    }
    if (!forward) return;
    if (this.state === "running") this.toServer(line);
    else if (this.state === "hibernating") {
      this.buffer.push(line);
      void this.wake("message while hibernating");
    } else if (this.state === "waking") this.buffer.push(line);
  }

  private onServer(gen: number, line: Buffer): void {
    if (gen !== this.gen) return;
    this.lastActivity = now();
    if (!line.toString().trim()) return;
    const msgs = parseMessage(line);
    if (!msgs) {
      if (this.strictStdout) {
        this.stats.stray_stdout_lines += 1;
        this.event("stray_stdout", true, { line: line.toString("utf8").replace(/\r?\n$/, "").slice(0, 300) });
        return;
      }
      this.toClient(line);
      return;
    }
    for (const m of msgs) {
      if ("method" in m && "id" in m) this.serverPending.add(idKey(m.id));
      else if (!("method" in m) && "id" in m) {
        if (this.replayId !== null && m.id === this.replayId) {
          this.replayDone(m);
          return;
        }
        this.clientPending.delete(idKey(m.id));
      }
    }
    this.toClient(line);
  }

  private async wake(reason: string): Promise<void> {
    if (!(await this.spawnChild())) {
      this.failBuffered("could not start the server");
      this.state = "hibernating";
      return;
    }
    if (!this.initRequest) {
      this.state = "running";
      this.flushBuffer();
    } else {
      this.replayId = `${REPLAY_PREFIX}${this.gen}`;
      const replay = { ...this.initRequest, id: this.replayId };
      this.state = "waking";
      this.wakeDeadline = now() + this.initTimeout;
      this.toServer(Buffer.from(JSON.stringify(replay) + "\n"));
    }
    this.event("wake", false, { reason, pid: this.child?.pid ?? null });
    this.registry();
  }

  private replayDone(response: Record<string, unknown>): void {
    this.replayId = null;
    if ("error" in response) this.event("replay_error", true, { error: response.error });
    if (this.initializedNote) this.toServer(this.initializedNote);
    this.state = "running";
    this.flushBuffer();
    this.registry();
  }

  private flushBuffer(): void {
    const pending = this.buffer;
    this.buffer = [];
    for (const line of pending) this.toServer(line);
  }

  private failBuffered(why: string): void {
    const pending = this.buffer;
    this.buffer = [];
    for (const line of pending) {
      for (const m of parseMessage(line) ?? []) {
        if ("method" in m && "id" in m) {
          this.clientPending.delete(idKey(m.id));
          this.toClient(errorResponse(m.id, `mcp-tether: ${why}`));
        }
      }
    }
  }

  private failPending(why: string): void {
    for (const [rawId, method] of this.clientPending.values()) {
      this.toClient(errorResponse(rawId, `mcp-tether: ${why} (while handling ${method})`));
    }
    this.clientPending.clear();
    for (const k of this.serverPending) this.staleServerIds.add(k);
    this.serverPending.clear();
  }

  private async hibernate(): Promise<void> {
    this.event("hibernate", false, { idle_s: this.idle });
    await this.stopChild(true, "idle");
    this.stats.hibernations += 1;
    this.state = "hibernating";
    this.registry();
  }

  private beginStop(reason: string, grace: number): void {
    if (this.state === "stopping") return;
    this.stopReason = reason;
    this.event("shutdown", false, { reason });
    this.state = "stopping";
    if (!this.child) {
      this.exitCode = 0;
      return;
    }
    this.child.closeStdin();
    this.stopDeadline = now() + grace;
  }

  private async finishStop(): Promise<void> {
    await this.stopChild(false, this.stopReason);
    if (this.exitCode === null) this.exitCode = 0;
  }

  private async onServerEof(gen: number): Promise<void> {
    if (gen !== this.gen || !this.child) return;
    const child = this.child;
    let code = await child.wait(Math.min(this.grace, 2));
    if (this.state === "stopping") {
      await this.finishStop();
      return;
    }
    if (this.state === "hibernating") return;
    await this.stopChild(false, "server exited");
    if (code === null) code = child.returncode;
    const codeText = code === null ? "unknown" : String(code);
    if (this.restartsLeft > 0 && !this.clientEof) {
      this.restartsLeft -= 1;
      this.stats.restarts += 1;
      this.event("restart", true, { exit_code: codeText, left: this.restartsLeft });
      this.failPending(`server exited unexpectedly (exit code ${codeText}) and was restarted`);
      this.replayId = null;
      await this.wake("restart after crash");
      return;
    }
    this.failPending(`server exited unexpectedly (exit code ${codeText})`);
    this.failBuffered(`server exited unexpectedly (exit code ${codeText})`);
    this.event("server_exit", Boolean(this.opts.verbose), { exit_code: codeText });
    if (code === null) this.exitCode = 1;
    else if (code < 0) this.exitCode = 128 + -code;
    else this.exitCode = code;
  }

  private onSignal(signum: number): void {
    const names: Record<number, string> = { 2: "SIGINT", 15: "SIGTERM", 1: "SIGHUP" };
    this.stopReason = `received ${names[signum] ?? signum}`;
    this.event("signal", false, { signal: names[signum] ?? signum });
    this.state = "stopping";
    this.fastExit = true;
    this.exitCode = 128 + signum;
  }

  private async tick(): Promise<void> {
    const t = now();
    if (t >= this.nextParentCheck) {
      this.nextParentCheck = t + this.parentPoll;
      const ppid = process.ppid;
      if (this.parentPid > 0 && ppid !== this.parentPid && this.state !== "stopping") {
        this.clientGone = true;
        this.event("client_died", false, { old_parent: this.parentPid, new_parent: ppid });
        this.beginStop("client process exited", this.grace);
      }
    }
    if (this.state === "stopping" && this.exitCode === null) {
      if (!this.child) this.exitCode = 0;
      else if (t >= this.stopDeadline) await this.finishStop();
      return;
    }
    const child = this.child;
    if (child && (this.state === "running" || this.state === "waking") && child.poll() !== null) {
      if (this.childExitedAt === null) this.childExitedAt = t;
      else if (t - this.childExitedAt >= Math.min(this.grace, 1)) {
        await this.onServerEof(this.gen);
        return;
      }
    }
    if (this.state === "waking" && t >= this.wakeDeadline) {
      this.event("replay_timeout", true, { seconds: this.initTimeout });
      this.replayId = null;
      await this.stopChild(false, "replayed initialize timed out");
      this.failBuffered("server did not answer initialize after waking");
      this.state = "hibernating";
      return;
    }
    if (
      this.state === "running" &&
      this.idle !== null &&
      this.child &&
      !this.clientPending.size &&
      !this.serverPending.size &&
      t - this.lastActivity >= this.idle
    ) {
      await this.hibernate();
    }
  }

  private timeout(): number {
    let t = this.parentPoll;
    if (this.state === "stopping") t = Math.min(t, 0.05);
    if (this.state === "running" && this.idle !== null) {
      const remaining = this.idle - (now() - this.lastActivity);
      t = Math.min(t, Math.max(remaining, 0.01));
    }
    return Math.max(t, 0.01);
  }

  private async handle(ev: Event): Promise<void> {
    if (ev.kind === "client") {
      if (this.state !== "stopping") this.onClient(ev.data);
    } else if (ev.kind === "client_eof") {
      this.clientEof = true;
      this.beginStop("client closed stdin", this.grace);
    } else if (ev.kind === "server") this.onServer(ev.gen, ev.data);
    else if (ev.kind === "server_eof") await this.onServerEof(ev.gen);
    else if (ev.kind === "server_exited") {
      if (this.child && this.child.pid === ev.gen) await this.onServerEof(this.gen);
    }
    else if (ev.kind === "signal") this.onSignal(ev.gen);
    else if (ev.kind === "warden_lost") {
      this.event("warden_lost", true);
      this.beginStop("warden died", 0);
    }
  }

  async run(): Promise<number> {
    if (this.opts.logPath) {
      try {
        this.logFh = createWriteStream(this.opts.logPath, { flags: "a" });
      } catch (exc) {
        this.event("log_open_failed", true, { error: String(exc) });
      }
    }
    try {
      this.warden = new WardenClient(
        this.termTimeout,
        (pid) => this.q.put({ kind: "server_exited", gen: pid, data: Buffer.alloc(0) }),
        () => this.q.put({ kind: "warden_lost", gen: 0, data: Buffer.alloc(0) }),
      );
      await this.warden.ready();
    } catch (exc) {
      this.event("warden_failed", true, { error: String(exc) });
      return 70;
    }
    const sigs: NodeJS.Signals[] = process.platform === "win32" ? ["SIGTERM", "SIGINT"] : ["SIGTERM", "SIGINT", "SIGHUP"];
    for (const sig of sigs) {
      try {
        process.on(sig, () => {
          const n = sig === "SIGINT" ? 2 : sig === "SIGTERM" ? 15 : 1;
          this.q.put({ kind: "signal", gen: n, data: Buffer.alloc(0) });
        });
      } catch {
        /* */
      }
    }
    this.event("start", false, {
      command: this.opts.command.join(" "),
      warden: this.warden.pid,
      subreaper: this.warden.subreaper,
    });
    if (!(await this.spawnChild())) {
      this.event("exit", false, { code: 127 });
      this.warden.close();
      return 127;
    }
    process.stdin.pause();
    this.pump(0, "client", "client_eof", 0);
    try {
      while (this.exitCode === null) {
        const ev = await this.q.get(this.timeout());
        if (ev) {
          await this.handle(ev);
          while (this.exitCode === null) {
            const n = this.q.getNowait();
            if (!n) break;
            await this.handle(n);
          }
        }
        if (this.exitCode === null) await this.tick();
      }
    } finally {
      if (this.child && !this.fastExit) await this.stopChild(false, "tether exiting");
      this.warden?.close(this.fastExit ? 0 : 10);
      registry.removeEntry(process.pid);
      this.event("exit", false, {
        code: this.exitCode,
        spawns: this.stats.spawns,
        hibernations: this.stats.hibernations,
        restarts: this.stats.restarts,
        stray_stdout_lines: this.stats.stray_stdout_lines,
        forced_kills: this.stats.forced_kills,
      });
      this.logFh?.end();
      try {
        process.stdin.destroy();
      } catch {
        /* */
      }
    }
    return this.exitCode ?? 0;
  }
}

function now(): number {
  return performance.now() / 1000;
}

void WardenLost;
