#!/usr/bin/env node
/** Command-line entry: run, wrap, unwrap, ps. */

import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parse as parseToml } from "smol-toml";
import { readFileSync } from "node:fs";
import * as configs from "./configs.js";
import { canExecvp, execvpOrThrow, setPdeathsigKill } from "./linux.js";
import * as procs from "./procs.js";
import { selfInvocation } from "./self.js";
import * as survey from "./survey.js";
import { Tether } from "./supervisor.js";
import { runWarden } from "./warden.js";
import { spawnHide } from "./win32.js";

export const VERSION = "0.1.4";
const DURATION = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/;
export const CLIENTS = ["claude-code", "claude-desktop", "cursor", "vscode", "gemini", "windsurf", "codex"];

export function parseDuration(text: string): number {
  const m = DURATION.exec(text);
  if (!m) throw new Error(`not a duration: ${JSON.stringify(text)} (try 30s, 10m, 1h)`);
  const value = Number(m[1]);
  const unit = m[2] || "s";
  return value * { ms: 0.001, s: 1, m: 60, h: 3600 }[unit]!;
}

export function positiveDuration(text: string): number {
  const value = parseDuration(text);
  if (value <= 0) throw new Error(`must be greater than zero: ${JSON.stringify(text)} (try 30s, 10m, 1h)`);
  return value;
}

export function nonNegativeInt(text: string): number {
  if (!/^-?\d+$/.test(text)) throw new Error(`not a whole number: ${JSON.stringify(text)}`);
  const value = Number(text);
  if (value < 0) throw new Error(`must be 0 or more: ${JSON.stringify(text)}`);
  return value;
}

export function fmtDuration(seconds: number): string {
  if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

function pathExts(): string[] {
  if (process.platform !== "win32") return [""];
  return (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean);
}

function which(cmd: string): string | null {
  if (cmd.includes("/") || cmd.includes("\\")) {
    const p = resolve(cmd);
    return existsSync(p) ? p : null;
  }
  const paths = (process.env.PATH ?? "").split(delimiter);
  const exts = pathExts();
  const hasExt = process.platform === "win32" && /\.[A-Za-z0-9]+$/.test(cmd);
  for (const dir of paths) {
    if (hasExt || process.platform !== "win32") {
      const p = join(dir, cmd);
      if (existsSync(p)) return p;
    } else {
      for (const ext of exts) {
        const p = join(dir, cmd + ext);
        if (existsSync(p)) return p;
      }
    }
  }
  return null;
}

function isExecFile(p: string): boolean {
  try {
    const st = statSync(p);
    if (!st.isFile()) return false;
    if (process.platform === "win32") return true;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function shlexSplit(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (q) {
      if (ch === q) q = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") q = ch;
    else if (ch === " " || ch === "\t") {
      if (cur) {
        out.push(cur);
        cur = "";
      }
    } else cur += ch;
  }
  if (q) throw new Error("unclosed quote");
  if (cur) out.push(cur);
  return out;
}

function explicitTetherCommand(explicit: string): string[] | string {
  let argv: string[];
  try {
    argv = shlexSplit(explicit);
  } catch (exc) {
    return `--tether-command ${JSON.stringify(explicit)}: ${exc}`;
  }
  if (!argv.length) return "--tether-command is empty";
  const head = argv[0]!;
  const found = head.includes("/") || head.includes("\\") ? resolve(head) : which(head);
  if (!found || !isExecFile(found)) {
    return `--tether-command: ${JSON.stringify(head)} is not an executable file (give the absolute path of mcp-tether)`;
  }
  return [resolve(found), ...argv.slice(1)];
}

function tetherCommand(explicit: string | null): string[] | null {
  if (explicit) {
    const r = explicitTetherCommand(explicit);
    return Array.isArray(r) ? r : null;
  }
  const found = which("mcp-tether");
  if (found) return [resolve(found)];
  const argv0 = resolve(process.argv[1] ?? process.execPath);
  if (configs.TETHER_NAMES.has(basename(argv0)) && isExecFile(argv0)) return [argv0];
  const { execPath, scriptArgs } = selfInvocation();
  if (scriptArgs.length && existsSync(scriptArgs[0]!)) return [execPath, ...scriptArgs];
  if (isExecFile(execPath)) return [execPath, ...scriptArgs];
  return null;
}

function configHome(): string {
  return process.env.MCP_TETHER_CONFIG_HOME || homedir();
}

type Ns = {
  cmd?: string;
  command?: string[];
  name?: string;
  grace?: number;
  termTimeout?: number;
  idle?: number;
  restart?: number;
  allowStdoutNoise?: boolean;
  log?: string;
  verbose?: boolean;
  client?: string[];
  file?: string[];
  server?: string[];
  write?: boolean;
  diff?: boolean;
  tetherCommand?: string;
  json?: boolean;
  killOrphans?: boolean;
  yes?: boolean;
};

function selectedConfigs(ns: Ns): configs.ConfigFile[] {
  if (ns.file?.length) return ns.file.map((f) => configs.configForPath(resolve(f.replace(/^~/, homedir()))));
  let found = configs.candidateConfigs(configHome(), process.cwd()).filter((c) => existsSync(c.path));
  if (ns.client?.length) {
    const set = new Set(ns.client);
    found = found.filter((c) => set.has(c.client));
  }
  return found;
}

async function cmdRun(ns: Ns): Promise<number> {
  let command = [...(ns.command ?? [])];
  if (command[0] === "--") command = command.slice(1);
  if (!command.length) {
    process.stderr.write(
      "mcp-tether run: give the server command after --, for example\n  mcp-tether run -- uvx mcp-server-fetch\n",
    );
    return 2;
  }
  const t = new Tether({
    command,
    name: ns.name || "",
    grace: ns.grace ?? 3,
    termTimeout: ns.termTimeout ?? 2,
    idle: ns.idle ?? null,
    restart: ns.restart ?? 0,
    strictStdout: !ns.allowStdoutNoise,
    logPath: ns.log || process.env.MCP_TETHER_LOG || null,
    verbose: Boolean(ns.verbose),
  });
  const code = await t.run();
  try {
    process.stdin.destroy();
  } catch {
    /* */
  }
  process.exit(code);
}

function cmdWrap(ns: Ns, mode: string): number {
  let tether: string[] = [];
  const runArgs: string[] = [];
  if (mode === "wrap") {
    if (ns.tetherCommand !== undefined) {
      const checked = explicitTetherCommand(ns.tetherCommand);
      if (typeof checked === "string") {
        process.stderr.write(`mcp-tether wrap: error: ${checked}\n`);
        return 2;
      }
    }
    const resolved = tetherCommand(ns.tetherCommand ?? null);
    if (!resolved) {
      process.stderr.write(
        "mcp-tether is not on PATH, so client configs cannot point at it.\nPut it on PATH first (README, Quickstart), or pass --tether-command '/abs/path/to/mcp-tether'.\n",
      );
      return 2;
    }
    tether = resolved;
    if (ns.idle !== undefined) runArgs.push("--idle", fmtDuration(ns.idle));
    if (ns.restart) runArgs.push("--restart", String(ns.restart));
    if (ns.grace !== undefined) runArgs.push("--grace", fmtDuration(ns.grace));
  }
  const files = selectedConfigs(ns);
  if (!files.length) {
    process.stderr.write("No MCP client configs found. Point at one with --file PATH.\n");
    return 1;
  }
  const wanted = new Set(ns.server ?? []);
  const plans = files.map((cfg) => configs.planFile(cfg, mode, tether, runArgs, wanted));
  if (wanted.size) {
    const known = new Set<string>();
    for (const p of plans) for (const n of p.names) known.add(n);
    const missing = [...wanted].filter((n) => !known.has(n)).sort();
    if (missing.length) {
      process.stderr.write(
        `mcp-tether ${mode}: error: no server named ${missing.map((m) => JSON.stringify(m)).join(", ")} in ` +
          files.map((c) => c.path).join(", ") +
          (known.size ? ` (known: ${[...known].sort().join(", ")})` : "") +
          "\n",
      );
      return 2;
    }
  }
  let total = 0;
  let errors = 0;
  for (let i = 0; i < files.length; i++) {
    const cfg = files[i]!;
    const plan = plans[i]!;
    process.stdout.write(`${cfg.client.padEnd(15)} ${cfg.path}\n`);
    if (plan.error) {
      errors++;
      process.stdout.write(`    ! ${plan.error}\n`);
      continue;
    }
    if (!plan.changes.length) {
      process.stdout.write(mode === "wrap" ? "    (no stdio servers)\n" : "    (nothing tethered)\n");
    }
    for (const ch of plan.changes) {
      const where = ["mcpServers", "servers", "mcp_servers"].includes(ch.scope) ? "" : `  [${ch.scope}]`;
      if (ch.action === "skip") process.stdout.write(`    - ${ch.name}: skip, ${ch.reason}${where}\n`);
      else process.stdout.write(`    + ${ch.name}: ${ch.action === "wrap" ? "tether" : "untether"}${where}\n`);
    }
    if (!plan.actionable.length) continue;
    total += plan.actionable.length;
    if (ns.diff) process.stdout.write(plan.diff());
    if (ns.write) {
      try {
        const backup = configs.writePlan(plan);
        process.stdout.write(`    written; backup at ${backup}\n`);
      } catch (exc) {
        errors++;
        process.stdout.write(`    ! write failed: ${exc}\n`);
      }
    }
  }
  const verb = mode === "wrap" ? "tethered" : "untethered";
  if (total && !ns.write) {
    process.stdout.write(`\nDry run: ${total} server(s) would be ${verb}. Re-run with --write to apply (--diff shows the change).\n`);
  } else if (total) process.stdout.write(`\n${total} server(s) ${verb}. Restart your MCP client to pick up the change.\n`);
  else process.stdout.write("\nNothing to do.\n");
  return errors ? 1 : 0;
}

function configuredServers(): Record<string, unknown>[] {
  const entries: Record<string, unknown>[] = [];
  for (const cfg of configs.candidateConfigs(configHome(), process.cwd())) {
    if (!existsSync(cfg.path)) continue;
    try {
      const text = readFileSync(cfg.path, "utf8");
      const data = cfg.fmt === "toml" ? parseToml(text) : JSON.parse(text);
      for (const [, table] of configs.serverTables(data, cfg.client)) {
        for (const entry of Object.values(table)) {
          if (!configs.isStdio(entry)) continue;
          const rec = entry as Record<string, unknown>;
          const plain = configs.isWrapped(rec) ? configs.unwrappedEntry(rec) : rec;
          if (plain) entries.push(plain);
        }
      }
    } catch {
      continue;
    }
  }
  return entries;
}

async function cmdPs(ns: Ns): Promise<number> {
  const snap = procs.snapshot();
  const teth = survey.tethered(snap);
  const loose = survey.looseServers(snap, survey.signaturesFromConfigs(configuredServers()));
  const orphans = loose.filter((x) => x.orphaned);
  if (ns.json) {
    process.stdout.write(JSON.stringify({ tethered: teth, untethered: loose }, null, 2) + "\n");
  } else {
    process.stdout.write(`TETHERED (${teth.length})\n`);
    for (const t of teth) {
      process.stdout.write(
        `  ${t.name.padEnd(24)} tether ${String(t.tether_pid).padEnd(7)} server ${String(t.server_pid ?? "-").padEnd(7)} ${t.state.padEnd(12)} ${survey.fmtKb(t.tree_rss_kb).padStart(8)}  up ${survey.fmtAge(t.uptime_s).padStart(6)}  hibernations ${t.hibernations}  restarts ${t.restarts}\n`,
      );
    }
    process.stdout.write(`\nUNTETHERED (${loose.length}, ${orphans.length} orphaned)\n`);
    for (const x of loose) {
      const tag = x.orphaned ? "ORPHAN" : "live  ";
      process.stdout.write(
        `  ${tag} pid ${String(x.pid).padEnd(7)} +${String(x.tree_size - 1).padEnd(3)} ${survey.fmtKb(x.tree_rss_kb).padStart(8)}  parent ${x.ppid} ${x.parent.slice(0, 30)}\n`,
      );
      process.stdout.write(`         ${x.command.slice(0, 110)}\n`);
    }
    if (orphans.length && !ns.killOrphans) {
      const total = orphans.reduce((s, x) => s + x.tree_rss_kb, 0);
      process.stdout.write(
        `\n${orphans.length} orphaned server tree(s) holding ${survey.fmtKb(total)}. Clean up with: mcp-tether ps --kill-orphans\n`,
      );
    }
  }
  if (!ns.killOrphans) return 0;
  if (!orphans.length) {
    process.stdout.write("No orphans to kill.\n");
    return 0;
  }
  if (!ns.yes) {
    if (!process.stdin.isTTY) {
      process.stderr.write("Refusing to kill without --yes when stdin is not a terminal.\n");
      return 2;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const ans = await new Promise<string>((res) => rl.question(`Kill ${orphans.length} orphaned server tree(s)? [y/N] `, res));
    rl.close();
    if (!["y", "yes"].includes(ans.trim().toLowerCase())) return 1;
  }
  for (const x of orphans) {
    const snap2 = procs.snapshot();
    const pgid = snap2.get(x.pid)?.pgid;
    if (pgid === undefined) continue;
    const [pids, groups] = procs.collectTree(x.pid, pgid, false);
    const report = procs.terminateTree(pids, groups, 2);
    const status = report.survivors.length ? `survivors ${report.survivors}` : "killed";
    process.stdout.write(
      `  ${status}: pid ${x.pid} (+${Math.max(report.targeted.length - 1, 0)}), needed SIGKILL: ${report.forced.length}\n`,
    );
  }
  return 0;
}

function help(): void {
  process.stdout.write(`usage: mcp-tether [-h] [--version] {run,wrap,unwrap,ps} ...

Tie every stdio MCP server's whole process tree to the client that started it.

options:
  --version   show program's version number and exit
`);
}

function takeFlag(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

function takeOpt(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) {
    const eq = args.findIndex((a) => a.startsWith(name + "="));
    if (eq < 0) return undefined;
    const v = args[eq]!.slice(name.length + 1);
    args.splice(eq, 1);
    return v;
  }
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

function takeAll(args: string[], name: string): string[] {
  const out: string[] = [];
  for (;;) {
    const v = takeOpt(args, name);
    if (v === undefined) break;
    out.push(v);
  }
  return out;
}

function parseArgs(argv: string[]): Ns {
  if (argv.includes("--version") || argv.includes("-V")) {
    process.stdout.write(`mcp-tether ${VERSION}\n`);
    process.exit(0);
  }
  if (!argv.length || argv[0] === "-h" || argv[0] === "--help") {
    help();
    process.exit(0);
  }
  const cmd = argv[0]!;
  const rest = argv.slice(1);
  if (cmd === "run") {
    const ns: Ns = { cmd: "run" };
    ns.name = takeOpt(rest, "--name");
    const g = takeOpt(rest, "--grace");
    if (g !== undefined) ns.grace = parseDuration(g);
    const tt = takeOpt(rest, "--term-timeout");
    if (tt !== undefined) ns.termTimeout = parseDuration(tt);
    const idle = takeOpt(rest, "--idle");
    if (idle !== undefined) ns.idle = positiveDuration(idle);
    const rst = takeOpt(rest, "--restart");
    if (rst !== undefined) ns.restart = nonNegativeInt(rst);
    ns.allowStdoutNoise = takeFlag(rest, "--allow-stdout-noise");
    ns.log = takeOpt(rest, "--log");
    ns.verbose = takeFlag(rest, "-v") || takeFlag(rest, "--verbose");
    ns.command = rest;
    return ns;
  }
  if (cmd === "wrap" || cmd === "unwrap") {
    const ns: Ns = { cmd };
    ns.client = takeAll(rest, "--client");
    ns.file = takeAll(rest, "--file");
    ns.server = takeAll(rest, "--server");
    ns.write = takeFlag(rest, "--write");
    ns.diff = takeFlag(rest, "--diff");
    if (cmd === "wrap") {
      const idle = takeOpt(rest, "--idle");
      if (idle !== undefined) ns.idle = positiveDuration(idle);
      const rst = takeOpt(rest, "--restart");
      if (rst !== undefined) ns.restart = nonNegativeInt(rst);
      const g = takeOpt(rest, "--grace");
      if (g !== undefined) ns.grace = parseDuration(g);
      ns.tetherCommand = takeOpt(rest, "--tether-command");
    }
    return ns;
  }
  if (cmd === "ps") {
    return {
      cmd: "ps",
      json: takeFlag(rest, "--json"),
      killOrphans: takeFlag(rest, "--kill-orphans"),
      yes: takeFlag(rest, "--yes"),
    };
  }
  throw new Error(`unknown command: ${cmd}`);
}

export async function main(argv?: string[]): Promise<number> {
  let args = argv ?? process.argv.slice(2);
  if (args[0] === "--internal-warden") {
    await runWarden(Number(args[1] ?? 2));
    return 0;
  }
  if (args[0] === "--internal-exec") {
    const rest = args[1] === "--" ? args.slice(2) : args.slice(1);
    if (!rest.length) return 127;
    setPdeathsigKill();
    if (canExecvp()) execvpOrThrow(rest[0]!, rest);
    const { spawn } = await import("node:child_process");
    const p = spawn(rest[0]!, rest.slice(1), { stdio: "inherit", ...spawnHide() });
    return await new Promise((res) => p.on("exit", (c, s) => res(c ?? (s ? 128 : 1))));
  }
  if (process.env.MCP_TETHER_ROLE === "warden") {
    await runWarden(Number(args[0] ?? 2));
    return 0;
  }
  if (args[0] === "--") args = ["run", ...args];
  let ns: Ns;
  try {
    ns = parseArgs(args);
  } catch (e) {
    process.stderr.write(`mcp-tether: error: ${(e as Error).message}\n`);
    return 2;
  }
  if (ns.cmd === "run") return cmdRun(ns);
  if (ns.cmd === "wrap" || ns.cmd === "unwrap") return cmdWrap(ns, ns.cmd);
  if (ns.cmd === "ps") return cmdPs(ns);
  help();
  return 0;
}

const isMain = process.argv[1] && (process.argv[1].endsWith("cli.js") || process.argv[1].endsWith("cli.ts") || process.argv[1].includes("mcp-tether"));
if (isMain) {
  main().then(
    (c) => {
      if (process.env.MCP_TETHER_ROLE === "warden" || process.argv[2] === "--internal-warden") return;
      process.exitCode = c;
      process.exit(c);
    },
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
