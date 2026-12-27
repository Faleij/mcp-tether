/** Process table and conservative tree termination. */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { IS_LINUX } from "./linux.js";
import { IS_WIN32, toolhelpSnapshot } from "./win32.js";

export type Proc = {
  pid: number;
  ppid: number;
  pgid: number;
  state: string;
  rss_kb: number;
  start: string;
  command: string;
};

export type KillReport = {
  targeted: number[];
  forced: number[];
  survivors: number[];
};

export function snapshot(): Map<number, Proc> {
  if (IS_WIN32) return toolhelpSnapshot();
  if (IS_LINUX) {
    try {
      return procSnapshot("/proc");
    } catch {
      return psSnapshot();
    }
  }
  return psSnapshot();
}

function pageKb(): number {
  return 4;
}

export function parseProcStat(text: string): [number, string, number, number, string, number] | null {
  try {
    const idx = text.lastIndexOf(")");
    if (idx < 0) return null;
    const head = text.slice(0, idx);
    const rest = text.slice(idx + 1);
    const pid = parseInt(head.split("(")[0]!, 10);
    const fields = rest.trim().split(/\s+/);
    return [pid, fields[0]!, parseInt(fields[1]!, 10), parseInt(fields[2]!, 10), fields[19]!, parseInt(fields[21]!, 10)];
  } catch {
    return null;
  }
}

export function procSnapshot(root = "/proc"): Map<number, Proc> {
  const out = new Map<number, Proc>();
  const page = (() => {
    try {
      return Math.max(1, Math.floor(Number(requireOsPage()) / 1024));
    } catch {
      return pageKb();
    }
  })();
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const base = join(root, name);
    try {
      const parsed = parseProcStat(readFileSync(join(base, "stat"), "utf8"));
      if (!parsed) continue;
      const raw = readFileSync(join(base, "cmdline"));
      const [pid, state, ppid, pgid, start, rssPages] = parsed;
      let command = raw
        .toString("utf8")
        .split("\0")
        .filter(Boolean)
        .join(" ");
      if (!command) command = "[" + comm(base) + "]";
      out.set(pid, { pid, ppid, pgid, state, rss_kb: rssPages * page, start, command });
    } catch {
      continue;
    }
  }
  return out;
}

function requireOsPage(): number {
  return 4096;
}

function comm(base: string): string {
  try {
    return readFileSync(join(base, "comm"), "utf8").trim();
  } catch {
    return "?";
  }
}

export function parsePsLine(line: string): Proc | null {
  const parts = line.trimStart().split(/\s+/);
  if (parts.length < 10) return null;
  const pid = Number(parts[0]);
  const ppid = Number(parts[1]);
  const pgid = Number(parts[2]);
  const rss = Number(parts[4]);
  if (![pid, ppid, pgid, rss].every((n) => Number.isFinite(n))) return null;
  const command = parts.length > 10 ? parts.slice(10).join(" ") : "";
  return {
    pid,
    ppid,
    pgid,
    state: (parts[3] ?? "").slice(0, 1),
    rss_kb: rss,
    start: parts.slice(5, 10).join(" "),
    command,
  };
}

export function psSnapshot(): Map<number, Proc> {
  if (process.platform === "win32") return new Map();
  let stdout: string;
  try {
    stdout = execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,rss=,lstart=,command="], {
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, LC_ALL: "C" },
    });
  } catch {
    return new Map();
  }
  const out = new Map<number, Proc>();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const p = parsePsLine(line);
    if (p) out.set(p.pid, p);
  }
  return out;
}

export function childrenMap(snap: Map<number, Proc>): Map<number, number[]> {
  const kids = new Map<number, number[]>();
  for (const p of snap.values()) {
    const list = kids.get(p.ppid) ?? [];
    list.push(p.pid);
    kids.set(p.ppid, list);
  }
  return kids;
}

export function descendants(snap: Map<number, Proc>, root: number): Set<number> {
  const kids = childrenMap(snap);
  const out = new Set<number>();
  const stack = [...(kids.get(root) ?? [])];
  while (stack.length) {
    const pid = stack.pop()!;
    if (out.has(pid) || pid === root) continue;
    out.add(pid);
    stack.push(...(kids.get(pid) ?? []));
  }
  return out;
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ESRCH") return false;
    if (err.code === "EPERM") return true;
    return false;
  }
  if (IS_LINUX) {
    try {
      const parsed = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
      if (parsed && (parsed[1] === "Z" || parsed[1] === "X")) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function reap(_pid: number): void {
  /* Node cannot waitpid a pid we did not spawn; harmless no-op. */
}

export function reapAdopted(exclude: Iterable<number> = []): number[] {
  if (!IS_LINUX) return [];
  const me = process.pid;
  const skip = new Set(exclude);
  const reaped: number[] = [];
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return [];
  }
  for (const name of names) {
    if (!/^\d+$/.test(name) || skip.has(Number(name))) continue;
    try {
      const parsed = parseProcStat(readFileSync(`/proc/${name}/stat`, "utf8"));
      if (!parsed || parsed[2] !== me || (parsed[1] !== "Z" && parsed[1] !== "X")) continue;
      reaped.push(parsed[0]);
    } catch {
      continue;
    }
  }
  return reaped;
}

function pgidOf(snap: Map<number, Proc>, pid: number): number {
  return snap.get(pid)?.pgid ?? 0;
}

export function collectTree(
  rootPid: number,
  rootPgid: number | null,
  includeAdopted: boolean,
): [Set<number>, Set<number>] {
  const me = process.pid;
  const snap = snapshot();
  const myPgid = pgidOf(snap, me);
  const pids = new Set<number>();
  if (snap.has(rootPid)) pids.add(rootPid);
  for (const p of descendants(snap, rootPid)) pids.add(p);
  if (rootPgid !== null && rootPgid !== myPgid) {
    for (const p of snap.values()) if (p.pgid === rootPgid) pids.add(p.pid);
  }
  if (includeAdopted) {
    for (const p of descendants(snap, me)) pids.add(p);
    // Darwin has no subreaper: dead-server kids reparent to 1 but keep our pgid.
    for (const p of snap.values()) {
      if (p.pgid === myPgid && p.pid !== me) pids.add(p.pid);
    }
  }
  pids.delete(me);
  const groups = new Set<number>();
  const pgids = new Set<number>();
  for (const p of pids) {
    const proc = snap.get(p);
    if (proc) pgids.add(proc.pgid);
  }
  for (const pgid of pgids) {
    if (pgid === myPgid || pgid === 0 || pgid === 1) continue;
    const members = new Set<number>();
    for (const p of snap.values()) if (p.pgid === pgid) members.add(p.pid);
    let subset = true;
    for (const m of members) if (!pids.has(m)) subset = false;
    if (members.size && subset) groups.add(pgid);
  }
  return [pids, groups];
}

function signalAll(pids: Iterable<number>, groups: Iterable<number>, sig: NodeJS.Signals | number): void {
  for (const g of groups) {
    try {
      process.kill(-g, sig);
    } catch {
      /* */
    }
  }
  for (const p of pids) {
    try {
      process.kill(p, sig);
    } catch {
      /* */
    }
  }
}

function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

export function terminateTree(
  pids: Set<number>,
  groups: Set<number>,
  termTimeout: number,
  onPoll?: () => unknown,
): KillReport {
  const targeted = [...pids].sort((a, b) => a - b);
  const alive = (): Set<number> => {
    onPoll?.();
    const left = new Set<number>();
    for (const p of pids) if (pidAlive(p)) left.add(p);
    return left;
  };
  let remaining = alive();
  if (!remaining.size) return { targeted, forced: [], survivors: [] };
  signalAll(remaining, groups, "SIGTERM");
  const deadline = Date.now() + termTimeout * 1000;
  while (remaining.size && Date.now() < deadline) {
    sleepSync(20);
    remaining = alive();
  }
  const forced = [...remaining].sort((a, b) => a - b);
  if (remaining.size) {
    signalAll(remaining, groups, "SIGKILL");
    const kd = Date.now() + 2000;
    while (remaining.size && Date.now() < kd) {
      sleepSync(20);
      remaining = alive();
    }
  }
  return { targeted, forced, survivors: [...remaining].sort((a, b) => a - b) };
}
