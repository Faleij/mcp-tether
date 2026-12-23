/** Warden process: owns the server tree; IPC hangup means the tether died. */

import { fork, spawn, type ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { becomeSubreaper, canExecvp } from "./linux.js";
import * as procs from "./procs.js";
import { selfInvocation } from "./self.js";
import {
  IS_WIN32,
  assignPidToJob,
  assignSelfToJob,
  canJobObjects,
  closeJob,
  createKillJob,
  jobPids,
  spawnHide,
  terminateJob,
} from "./win32.js";

export class WardenLost extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "WardenLost";
  }
}

export class ServerHandle {
  pid: number;
  stdout: PassThrough;
  returncode: number | null = null;
  private exited = false;
  private waiters: (() => void)[] = [];
  private stdinOpen = true;

  constructor(
    pid: number,
    private ipc: ChildProcess,
    stdout: PassThrough,
  ) {
    this.pid = pid;
    this.stdout = stdout;
  }

  setExit(code: number | null): void {
    if (this.returncode === null) this.returncode = code;
    this.exited = true;
    for (const w of this.waiters) w();
    this.waiters = [];
  }

  poll(): number | null {
    return this.exited ? this.returncode : null;
  }

  wait(timeout: number): Promise<number | null> {
    if (this.exited) return Promise.resolve(this.poll());
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(this.poll()), timeout * 1000);
      this.waiters.push(() => {
        clearTimeout(t);
        resolve(this.poll());
      });
    });
  }

  write(data: Buffer): void {
    if (!this.stdinOpen) throw new Error("server stdin closed");
    this.ipc.send({ op: "in", pid: this.pid, data: data.toString("base64") });
  }

  closeStdin(): void {
    if (!this.stdinOpen) return;
    this.stdinOpen = false;
    try {
      this.ipc.send({ op: "in-end", pid: this.pid });
    } catch {
      /* */
    }
  }
}

type Reply = Record<string, unknown>;

export class WardenClient {
  pid: number;
  subreaper = false;
  private child: ChildProcess;
  private replies: Reply[] = [];
  private waiters: ((m: Reply) => void)[] = [];
  private handles = new Map<number, ServerHandle>();
  private lock = Promise.resolve();
  alive = true;
  closing = false;

  constructor(
    termTimeout: number,
    public onExit: (pid: number, code: number | null) => void,
    public onLost: () => void,
  ) {
    const { execPath, scriptArgs } = selfInvocation();
    const env = { ...process.env, MCP_TETHER_ROLE: "warden" };
    const spawnOpts = {
      detached: true,
      stdio: ["ignore", "ignore", "inherit", "ipc"] as ["ignore", "ignore", "inherit", "ipc"],
      env,
      ...spawnHide(),
    };
    if (scriptArgs.length) {
      this.child = fork(scriptArgs[0]!, ["--internal-warden", String(termTimeout)], {
        execPath,
        ...spawnOpts,
      });
    } else {
      this.child = spawn(execPath, ["--internal-warden", String(termTimeout)], spawnOpts);
    }
    this.pid = this.child.pid!;
    this.child.unref();
    this.child.on("message", (msg: unknown) => this.onMessage(msg));
    this.child.on("disconnect", () => this.lost());
    this.child.on("exit", () => this.lost());
  }

  private lost(): void {
    if (!this.alive) return;
    this.alive = false;
    this.replies.push({ ev: "lost" });
    this.flushWaiters();
    if (!this.closing) this.onLost();
  }

  private flushWaiters(): void {
    while (this.waiters.length && this.replies.length) {
      this.waiters.shift()!(this.replies.shift()!);
    }
  }

  private onMessage(msg: unknown): void {
    if (!msg || typeof msg !== "object") return;
    const m = msg as Reply;
    if (m.ev === "out") {
      const h = this.handles.get(Number(m.pid));
      if (h && typeof m.data === "string") h.stdout.write(Buffer.from(m.data, "base64"));
      return;
    }
    if (m.ev === "out-end") {
      this.handles.get(Number(m.pid))?.stdout.end();
      return;
    }
    if (m.ev === "exited") {
      const pid = Number(m.pid);
      const code = typeof m.code === "number" ? m.code : null;
      this.handles.get(pid)?.setExit(code);
      this.handles.get(pid)?.stdout.end();
      this.onExit(pid, code);
      return;
    }
    this.replies.push(m);
    this.flushWaiters();
  }

  private getReply(timeout: number): Promise<Reply> {
    if (this.replies.length) return Promise.resolve(this.replies.shift()!);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new WardenLost("no reply")), timeout * 1000);
      this.waiters.push((m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  }

  private request(msg: Reply, timeout: number): Promise<Reply> {
    const run = async () => {
      if (!this.alive) throw new WardenLost("warden is gone");
      this.child.send(msg);
      const reply = await this.getReply(timeout);
      if (reply.ev === "lost") throw new WardenLost("warden is gone");
      return reply;
    };
    const p = this.lock.then(run, run);
    this.lock = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }

  async ready(timeout = 10): Promise<void> {
    const ready = await this.getReply(timeout);
    if (ready.ev !== "ready") throw new WardenLost("warden did not start");
    if (IS_WIN32 && ready.job === false) {
      throw new WardenLost(String(ready.error ?? "Job Objects unavailable"));
    }
    this.subreaper = Boolean(ready.subreaper);
  }

  async spawn(argv: string[], env: Record<string, string> | null): Promise<ServerHandle | string> {
    const reply = await this.request({ op: "spawn", argv, env }, 30);
    if (reply.ev !== "spawned") return String(reply.error ?? "spawn failed");
    const out = new PassThrough();
    const h = new ServerHandle(Number(reply.pid), this.child, out);
    this.handles.set(h.pid, h);
    return h;
  }

  async stop(handle: ServerHandle, grace: number, term: number): Promise<Reply> {
    const reply = await this.request({ op: "stop", pid: handle.pid, grace, term }, grace + term + 10);
    const code = reply.code;
    handle.setExit(typeof code === "number" ? code : handle.returncode);
    this.handles.delete(handle.pid);
    return reply;
  }

  close(_timeout = 10): void {
    this.closing = true;
    try {
      this.child.disconnect();
    } catch {
      /* */
    }
    try {
      this.child.kill();
    } catch {
      /* */
    }
  }
}

export async function runWarden(termTimeout: number): Promise<void> {
  const subreaper = becomeSubreaper();
  const servers = new Map<number, ChildProcess>();
  const jobs = new Map<number, bigint | number>();
  const reported = new Set<number>();
  let dying = false;
  let ctlOpen = true;
  const jobsOk = !IS_WIN32 || canJobObjects();
  let sessionJob: bigint | number | null = null;
  let wardenInJob = false;
  if (IS_WIN32 && jobsOk) {
    sessionJob = createKillJob();
    if (sessionJob) wardenInJob = assignSelfToJob(sessionJob);
    if (sessionJob && !wardenInJob) {
      closeJob(sessionJob);
      sessionJob = null;
    }
  }

  const say = (msg: Reply) => {
    if (!ctlOpen || !process.send) return;
    try {
      process.send(msg);
    } catch {
      ctlOpen = false;
    }
  };

  if (IS_WIN32 && !jobsOk) {
    say({ ev: "ready", pid: process.pid, subreaper: false, job: false, error: "Job Objects unavailable (install optional koffi or use bun)" });
  } else {
    say({ ev: "ready", pid: process.pid, subreaper, job: IS_WIN32 ? Boolean(sessionJob || canJobObjects()) : subreaper });
  }

  const takeDown = (pid: number, term: number): Record<string, unknown> => {
    const p = servers.get(pid);
    const job = jobs.get(pid) ?? sessionJob;
    if (IS_WIN32 && job && !wardenInJob) {
      const listed = jobPids(job);
      terminateJob(job);
      closeJob(job);
      jobs.delete(pid);
      return { tree: listed.length || 1, forced: listed, survivors: [] };
    }
    if (IS_WIN32 && job && wardenInJob) {
      const listed = jobPids(job).filter((id) => id !== process.pid);
      try {
        p?.kill();
      } catch {
        /* */
      }
      for (const id of listed) {
        try {
          process.kill(id);
        } catch {
          /* */
        }
      }
      return { tree: listed.length, forced: listed, survivors: [] };
    }
    const [pids, groups] = procs.collectTree(pid, pid, subreaper);
    const report = procs.terminateTree(pids, groups, term, () => p?.exitCode);
    if (p && p.exitCode === null && p.signalCode === null) {
      try {
        p.kill("SIGKILL");
      } catch {
        /* */
      }
    }
    procs.reapAdopted([...servers.keys()]);
    return { tree: report.targeted.length, forced: report.forced, survivors: report.survivors };
  };

  const takeDownEverything = () => {
    for (const pid of [...servers.keys()]) {
      takeDown(pid, termTimeout);
      servers.delete(pid);
    }
    if (IS_WIN32 && sessionJob && wardenInJob) {
      terminateJob(sessionJob);
      closeJob(sessionJob);
      sessionJob = null;
    } else if (subreaper) {
      const [pids, groups] = procs.collectTree(process.pid, null, true);
      pids.delete(process.pid);
      if (pids.size) procs.terminateTree(pids, groups, termTimeout);
      procs.reapAdopted();
    }
  };

  const opSpawn = (msg: Reply) => {
    const argv = msg.argv as string[];
    const extra = msg.env as Record<string, string> | null;
    const env = { ...(extra ? { ...process.env, ...extra } : process.env) };
    delete env.MCP_TETHER_ROLE;
    const { execPath, scriptArgs } = selfInvocation();
    const useExec = canExecvp();
    const cmd = useExec ? execPath : argv[0]!;
    const args = useExec ? [...scriptArgs, "--internal-exec", "--", ...argv] : argv.slice(1);
    let p: ChildProcess;
    try {
      p = spawn(cmd, args, {
        stdio: ["pipe", "pipe", "inherit"],
        detached: !IS_WIN32,
        env,
        ...spawnHide(),
      });
    } catch (exc) {
      say({ ev: "spawn_failed", error: String(exc) });
      return;
    }
    if (!p.pid || !p.stdin || !p.stdout) {
      say({ ev: "spawn_failed", error: "spawn produced no pid/pipes" });
      return;
    }
    servers.set(p.pid, p);
    if (IS_WIN32) {
      const job = wardenInJob ? sessionJob : createKillJob();
      if (job) {
        if (!wardenInJob && !assignPidToJob(job, p.pid)) {
          process.stderr.write(`[mcp-tether:warden] AssignProcessToJobObject failed for pid ${p.pid}\n`);
          closeJob(job);
        } else {
          jobs.set(p.pid, job);
        }
      } else {
        process.stderr.write("[mcp-tether:warden] CreateJobObject failed\n");
      }
    }
      p.stdout.on("data", (c: Buffer) => say({ ev: "out", pid: p.pid, data: c.toString("base64") }));
    p.stdout.on("end", () => say({ ev: "out-end", pid: p.pid }));
    p.on("exit", (code, signal) => {
      const c = code ?? (signal ? 128 : null);
      if (!reported.has(p.pid!)) {
        reported.add(p.pid!);
        say({ ev: "exited", pid: p.pid, code: c });
      }
    });
    p.on("close", () => {
      if (!reported.has(p.pid!)) {
        reported.add(p.pid!);
        say({ ev: "exited", pid: p.pid, code: p.exitCode });
      }
    });
    say({ ev: "spawned", pid: p.pid });
  };

  const opStop = (msg: Reply) => {
    const pid = Number(msg.pid);
    const p = servers.get(pid);
    const grace = Number(msg.grace ?? 0);
    const term = Number(msg.term ?? termTimeout);
    const finish = () => {
      const report = takeDown(pid, term);
      reported.add(pid);
      servers.delete(pid);
      say({ ev: "stopped", pid, code: p?.exitCode ?? null, ...report });
    };
    if (p && grace > 0 && p.exitCode === null) {
      const deadline = Date.now() + grace * 1000;
      const tick = () => {
        if (p.exitCode !== null || Date.now() >= deadline) finish();
        else setTimeout(tick, 20);
      };
      tick();
    } else finish();
  };

  process.on("message", (msg: unknown) => {
    if (!msg || typeof msg !== "object") return;
    const m = msg as Reply;
    if (m.op === "spawn") opSpawn(m);
    else if (m.op === "stop") opStop(m);
    else if (m.op === "in") {
      const p = servers.get(Number(m.pid));
      if (p?.stdin && typeof m.data === "string") p.stdin.write(Buffer.from(m.data, "base64"));
    } else if (m.op === "in-end") {
      const p = servers.get(Number(m.pid));
      try {
        p?.stdin?.end();
      } catch {
        /* */
      }
    }
  });

  process.on("disconnect", () => {
    ctlOpen = false;
    takeDownEverything();
    process.exit(0);
  });

  const die = () => {
    dying = true;
    takeDownEverything();
    process.exit(0);
  };
  process.on("SIGTERM", die);
  process.on("SIGINT", die);
  if (!IS_WIN32) process.on("SIGHUP", die);
  process.on("SIGPIPE", () => {
    /* ignore */
  });
  void dying;
  await new Promise<never>(() => {
    /* stay alive until disconnect */
  });
}
