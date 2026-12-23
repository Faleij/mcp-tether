/** `mcp-tether ps`: what is running, tethered, or orphaned. */

import { unlinkSync } from "node:fs";
import { basename } from "node:path";
import * as procs from "./procs.js";
import * as registry from "./registry.js";
import { LAUNCHERS } from "./labels.js";

const MCP_HINT = /(^|[-_/@.])mcp([-_/@.]|$)/i;
const SELF_HINT = /(^|[/\s])(mcp-tether|mcp_tether)(\s|$)/;

export type Tethered = {
  name: string;
  tether_pid: number;
  client_pid: number | null;
  server_pid: number | null;
  state: string;
  alive: boolean;
  tree_rss_kb: number;
  uptime_s: number;
  hibernations: number;
  restarts: number;
  stray_stdout_lines: number;
};

export type Loose = {
  pid: number;
  ppid: number;
  parent: string;
  orphaned: boolean;
  tree_rss_kb: number;
  tree_size: number;
  command: string;
};

function treeRss(snap: Map<number, procs.Proc>, pid: number): [number, number] {
  const members = new Set([pid, ...procs.descendants(snap, pid)]);
  let rss = 0;
  for (const p of members) {
    const pr = snap.get(p);
    if (pr) rss += pr.rss_kb;
  }
  return [rss, members.size];
}

export function tethered(snap: Map<number, procs.Proc>, prune = true): Tethered[] {
  const out: Tethered[] = [];
  const now = Date.now() / 1000;
  for (const e of registry.readEntries()) {
    const tp = e.tether_pid;
    if (typeof tp !== "number") continue;
    const proc = snap.get(tp);
    const alive = Boolean(proc && proc.state !== "Z" && proc.state !== "X");
    if (!alive && prune) {
      try {
        unlinkSync(String(e._file));
      } catch {
        /* */
      }
    }
    const [rss] = alive ? treeRss(snap, tp) : [0, 0];
    const sp = e.server_pid;
    out.push({
      name: String(e.name ?? "?"),
      tether_pid: tp,
      client_pid: typeof e.client_pid === "number" ? e.client_pid : null,
      server_pid: typeof sp === "number" ? sp : null,
      state: alive ? String(e.state ?? "?") : "dead (stale entry)",
      alive,
      tree_rss_kb: rss,
      uptime_s: now - Number(e.started ?? now),
      hibernations: Number(e.hibernations ?? 0),
      restarts: Number(e.restarts ?? 0),
      stray_stdout_lines: Number(e.stray_stdout_lines ?? 0),
    });
  }
  return out;
}

function underTether(snap: Map<number, procs.Proc>, pid: number): boolean {
  const seen = new Set<number>();
  let cur = snap.get(pid);
  while (cur && !seen.has(cur.pid) && cur.ppid > 0) {
    seen.add(cur.pid);
    const parent = snap.get(cur.ppid);
    if (!parent) return false;
    if (SELF_HINT.test(parent.command)) return true;
    cur = parent;
  }
  return false;
}

export function identityToken(command: string): string {
  const tokens = command.split(/\s+/);
  if (!tokens.length) return "";
  const head = basename(tokens[0]!);
  if (LAUNCHERS.has(head) || head.startsWith("python3.")) {
    for (const tok of tokens.slice(1, 6)) {
      if (!tok.startsWith("-") && !["run", "exec", "x", "dlx", "tool"].includes(tok)) return tok;
    }
  }
  return tokens[0]!;
}

export function looksLikeMcp(command: string): boolean {
  return MCP_HINT.test(identityToken(command));
}

export function isAdopter(p: procs.Proc | undefined): boolean {
  if (!p || p.pid === 1 || p.pid === 0) return true;
  const parts = p.command.split(/\s+/);
  const first = parts[0] ? basename(parts[0]).toLowerCase() : "";
  return (
    first === "init" ||
    first === "launchd" ||
    (first === "systemd" && parts.includes("--user")) ||
    first === "services.exe" ||
    first === "wininit.exe" ||
    first === "svchost.exe"
  );
}

export function looseServers(snap: Map<number, procs.Proc>, signatures: string[]): Loose[] {
  const me = process.pid;
  const cands = new Set<number>();
  for (const p of snap.values()) {
    if (p.pid === me || p.state === "Z" || p.state === "X" || SELF_HINT.test(p.command)) continue;
    if (p.command.startsWith("[")) continue;
    if (looksLikeMcp(p.command) || signatures.some((sig) => sig && p.command.includes(sig))) cands.add(p.pid);
  }
  const tops = [...cands].filter((pid) => !cands.has(snap.get(pid)!.ppid));
  const out: Loose[] = [];
  for (const pid of tops.sort((a, b) => a - b)) {
    const p = snap.get(pid)!;
    if (underTether(snap, pid)) continue;
    const parent = snap.get(p.ppid);
    const [rss, size] = treeRss(snap, pid);
    out.push({
      pid,
      ppid: p.ppid,
      parent: parent ? parent.command.slice(0, 60) : "?",
      orphaned: isAdopter(parent),
      tree_rss_kb: rss,
      tree_size: size,
      command: p.command,
    });
  }
  return out;
}

export function signaturesFromConfigs(entries: Record<string, unknown>[]): string[] {
  const sigs: string[] = [];
  const skip = new Set(["node", "python", "python3", "npx", "uvx", "uv", "docker", "bun", "deno"]);
  for (const e of entries) {
    const cmd = e.command;
    const args = ((e.args as unknown[]) ?? []).filter((a): a is string => typeof a === "string");
    if (typeof cmd !== "string") continue;
    let found = false;
    for (const a of args) {
      if (!a.startsWith("-") && a.length > 3) {
        sigs.push(a);
        found = true;
        break;
      }
    }
    if (!found && !skip.has(basename(cmd))) sigs.push(cmd);
  }
  return [...new Set(sigs)].sort();
}

export function fmtKb(kb: number): string {
  if (kb >= 1024 * 1024) return `${(kb / 1024 / 1024).toFixed(1)} GB`;
  if (kb >= 1024) return `${(kb / 1024).toFixed(0)} MB`;
  return `${kb} kB`;
}

export function fmtAge(seconds: number): string {
  const s = Math.floor(seconds);
  if (s >= 86400) return `${Math.floor(s / 86400)}d${Math.floor((s % 86400) / 3600)}h`;
  if (s >= 3600) return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m`;
  return `${s}s`;
}
