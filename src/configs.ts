/** Find MCP client configs and (un)wrap stdio servers. */

import { copyFileSync, chmodSync, unlinkSync, renameSync, writeFileSync, readFileSync, existsSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";

export const TETHER_NAMES = new Set(["mcp-tether", "mcp-tether.exe"]);

export type ConfigFile = { client: string; path: string; fmt: "json" | "toml" };

export function candidateConfigs(home: string, cwd: string): ConfigFile[] {
  const out: ConfigFile[] = [
    { client: "claude-code", path: join(home, ".claude.json"), fmt: "json" },
    { client: "claude-code", path: join(cwd, ".mcp.json"), fmt: "json" },
    { client: "cursor", path: join(home, ".cursor", "mcp.json"), fmt: "json" },
    { client: "cursor", path: join(cwd, ".cursor", "mcp.json"), fmt: "json" },
    { client: "vscode", path: join(cwd, ".vscode", "mcp.json"), fmt: "json" },
    { client: "gemini", path: join(home, ".gemini", "settings.json"), fmt: "json" },
    { client: "gemini", path: join(cwd, ".gemini", "settings.json"), fmt: "json" },
    { client: "windsurf", path: join(home, ".codeium", "windsurf", "mcp_config.json"), fmt: "json" },
    { client: "codex", path: join(home, ".codex", "config.toml"), fmt: "toml" },
  ];
  const desktop =
    process.platform === "darwin"
      ? join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : join(home, ".config", "Claude", "claude_desktop_config.json");
  out.push({ client: "claude-desktop", path: desktop, fmt: "json" });
  const seen = new Set<string>();
  const unique: ConfigFile[] = [];
  for (const c of out) {
    const key = existsSync(c.path) ? resolve(c.path) : c.path;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(c);
    }
  }
  return unique;
}

export function configForPath(path: string): ConfigFile {
  return { client: "file", path, fmt: path.endsWith(".toml") ? "toml" : "json" };
}

export function isStdio(entry: unknown): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const e = entry as Record<string, unknown>;
  if ("url" in e || "serverUrl" in e || "httpUrl" in e) return false;
  if (e.type !== undefined && e.type !== "stdio") return false;
  return typeof e.command === "string" && Boolean(e.command);
}

function jsonType(value: unknown): string {
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return "number";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "object";
  if (typeof value === "string") return "string";
  return typeof value;
}

export function malformedReason(entry: Record<string, unknown>): string | null {
  if ("url" in entry || "serverUrl" in entry || "httpUrl" in entry || (entry.type !== undefined && entry.type !== "stdio")) {
    return null;
  }
  if (!("command" in entry)) return "no 'command' to wrap";
  const cmd = entry.command;
  if (typeof cmd !== "string" || !cmd) {
    return `'command' must be a non-empty string (found ${cmd === "" ? "empty string" : jsonType(cmd)})`;
  }
  const args = entry.args;
  if (args === undefined || args === null) return null;
  if (!Array.isArray(args)) return `'args' must be an array of strings (found ${jsonType(args)})`;
  if (!args.every((a) => typeof a === "string")) return "'args' must be an array of strings (found a non-string item)";
  return null;
}

export function isWrapped(entry: Record<string, unknown>): boolean {
  const cmd = entry.command;
  if (typeof cmd === "string" && TETHER_NAMES.has(basename(cmd))) return true;
  const args = entry.args;
  if (Array.isArray(args) && args.includes("--")) {
    const idx = args.indexOf("--");
    const head = args.slice(0, idx).filter((a): a is string => typeof a === "string");
    return head.includes("mcp-tether") || head.includes("mcp_tether");
  }
  return false;
}

export function wrappedEntry(
  entry: Record<string, unknown>,
  name: string,
  tether: string[],
  runArgs: string[],
): Record<string, unknown> {
  const args = (entry.args as string[] | undefined) ?? [];
  const neu = { ...entry };
  neu.command = tether[0];
  neu.args = [...tether.slice(1), "run", "--name", name, ...runArgs, "--", entry.command as string, ...args];
  return neu;
}

export function unwrappedEntry(entry: Record<string, unknown>): Record<string, unknown> | null {
  const args = entry.args;
  if (!Array.isArray(args) || !args.includes("--")) return null;
  const rest = args.slice(args.indexOf("--") + 1);
  if (!rest.length || typeof rest[0] !== "string") return null;
  const neu = { ...entry };
  neu.command = rest[0];
  if (rest.length > 1) neu.args = rest.slice(1);
  else delete neu.args;
  return neu;
}

export function* malformedTables(data: unknown, client: string): Generator<[string, string]> {
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const d = data as Record<string, unknown>;
  const keys = client === "codex" || "mcp_servers" in d ? (["mcp_servers"] as const) : (["mcpServers", "servers"] as const);
  for (const key of keys) {
    if (key in d && (typeof d[key] !== "object" || d[key] === null || Array.isArray(d[key]))) {
      yield [key, jsonType(d[key])];
    }
  }
}

export function* serverTables(data: unknown, client: string): Generator<[string, Record<string, unknown>]> {
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const d = data as Record<string, unknown>;
  if (client === "codex" || "mcp_servers" in d) {
    const t = d.mcp_servers;
    if (t && typeof t === "object" && !Array.isArray(t)) yield ["mcp_servers", t as Record<string, unknown>];
    return;
  }
  for (const key of ["mcpServers", "servers"] as const) {
    const t = d[key];
    if (t && typeof t === "object" && !Array.isArray(t)) yield [key, t as Record<string, unknown>];
  }
  const projects = d.projects;
  if (projects && typeof projects === "object" && !Array.isArray(projects)) {
    for (const [proj, pdata] of Object.entries(projects as Record<string, unknown>)) {
      if (pdata && typeof pdata === "object" && !Array.isArray(pdata)) {
        const ms = (pdata as Record<string, unknown>).mcpServers;
        if (ms && typeof ms === "object" && !Array.isArray(ms)) yield [`projects[${proj}]`, ms as Record<string, unknown>];
      }
    }
  }
}

export type Change = {
  scope: string;
  name: string;
  action: "wrap" | "unwrap" | "skip";
  reason: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
};

export class FilePlan {
  config: ConfigFile;
  changes: Change[] = [];
  original = "";
  updated = "";
  error = "";
  names = new Set<string>();

  constructor(config: ConfigFile) {
    this.config = config;
  }

  get actionable(): Change[] {
    return this.changes.filter((c) => c.action === "wrap" || c.action === "unwrap");
  }

  diff(): string {
    const a = this.original.split("\n").map((l, i, arr) => (i < arr.length - 1 || this.original.endsWith("\n") ? l + "\n" : l));
    const b = this.updated.split("\n").map((l, i, arr) => (i < arr.length - 1 || this.updated.endsWith("\n") ? l + "\n" : l));
    return unifiedDiff(a, b, this.config.path, this.config.path + " (mcp-tether)");
  }
}

function unifiedDiff(a: string[], b: string[], fromfile: string, tofile: string): string {
  // ponytail: full-file hunk, enough for wrap --diff
  if (a.join("") === b.join("")) return "";
  const lines = [`--- ${fromfile}\n`, `+++ ${tofile}\n`, `@@ -1,${a.length} +1,${b.length} @@\n`];
  for (const l of a) lines.push("-" + (l.endsWith("\n") ? l : l + "\n"));
  for (const l of b) lines.push("+" + (l.endsWith("\n") ? l : l + "\n"));
  return lines.join("");
}

function planEntries(
  data: unknown,
  client: string,
  mode: string,
  only: Set<string>,
  tether: string[],
  runArgs: string[],
  seen?: Set<string>,
): Change[] {
  const changes: Change[] = [];
  for (const [key, kind] of malformedTables(data, client)) {
    changes.push({ scope: key, name: `<${key}>`, action: "skip", reason: `'${key}' must be an object of named servers (found ${kind})` });
  }
  for (const [scope, table] of serverTables(data, client)) {
    for (const name of Object.keys(table)) {
      const entry = table[name];
      seen?.add(name);
      if (only.size && !only.has(name)) continue;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        if (mode === "wrap") changes.push({ scope, name, action: "skip", reason: `entry must be an object (found ${jsonType(entry)})` });
        continue;
      }
      const rec = entry as Record<string, unknown>;
      if (mode === "wrap") {
        const bad = malformedReason(rec);
        if (bad) changes.push({ scope, name, action: "skip", reason: bad });
        else if (!isStdio(rec)) changes.push({ scope, name, action: "skip", reason: "remote server (no local process)" });
        else if (isWrapped(rec)) changes.push({ scope, name, action: "skip", reason: "already tethered" });
        else {
          const after = wrappedEntry(rec, name, tether, runArgs);
          changes.push({ scope, name, action: "wrap", reason: "", before: rec, after });
          table[name] = after;
        }
      } else {
        if (!isWrapped(rec)) continue;
        const after2 = unwrappedEntry(rec);
        if (!after2) {
          changes.push({ scope, name, action: "skip", reason: "tethered but no '--' separator found" });
          continue;
        }
        changes.push({ scope, name, action: "unwrap", reason: "", before: rec, after: after2 });
        table[name] = after2;
      }
    }
  }
  return changes;
}

export function detectIndent(text: string): number | string {
  const lines = text.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const stripped = line.replace(/^[ \t]+/, "");
    if (stripped && stripped.length !== line.length) {
      const ws = line.slice(0, line.length - stripped.length);
      return ws.startsWith("\t") ? "\t" : ws.length;
    }
  }
  return 2;
}

export function planFile(
  config: ConfigFile,
  mode: string,
  tether: string[],
  runArgs: string[] = [],
  only: Set<string> = new Set(),
): FilePlan {
  const plan = new FilePlan(config);
  try {
    plan.original = readFileSync(config.path, "utf8");
  } catch (exc) {
    plan.error = `cannot read: ${exc}`;
    return plan;
  }
  if (config.fmt === "toml") return planToml(plan, mode, tether, runArgs, only);
  let data: unknown;
  try {
    data = JSON.parse(plan.original);
  } catch (exc) {
    plan.error = `not plain JSON (${(exc as Error).name}: comments or trailing commas?); edit it by hand`;
    return plan;
  }
  plan.changes = planEntries(data, config.client, mode, only, tether, runArgs, plan.names);
  if (plan.actionable.length) {
    const indent = detectIndent(plan.original);
    const text = JSON.stringify(data, null, indent);
    plan.updated = text + (plan.original.endsWith("\n") ? "\n" : "");
  } else plan.updated = plan.original;
  return plan;
}

export function tomlStr(s: string): string {
  return JSON.stringify(s);
}

export function tomlArray(items: string[]): string {
  return "[" + items.map(tomlStr).join(", ") + "]";
}

const HEADER = /^\s*\[\s*([^[\]]+?)\s*\]\s*(#.*)?$/;
const KEY = /^(\s*)(command|args)\s*=/;

export function headerKeys(raw: string): string[] | null {
  const keys: string[] = [];
  let i = 0;
  const n = raw.length;
  while (i < n) {
    while (i < n && (raw[i] === " " || raw[i] === "\t")) i++;
    if (i < n && (raw[i] === '"' || raw[i] === "'")) {
      const q = raw[i]!;
      let j = i + 1;
      const buf: string[] = [];
      while (j < n && raw[j] !== q) {
        if (q === '"' && raw[j] === "\\" && j + 1 < n) {
          buf.push(raw.slice(j, j + 2));
          j += 2;
          continue;
        }
        buf.push(raw[j]!);
        j++;
      }
      if (j >= n) return null;
      const token = buf.join("");
      keys.push(q === '"' ? (JSON.parse(`"${token}"`) as string) : token);
      i = j + 1;
    } else {
      let j = i;
      while (j < n && raw[j] !== "." && raw[j] !== " " && raw[j] !== "\t") j++;
      keys.push(raw.slice(i, j));
      i = j;
    }
    while (i < n && (raw[i] === " " || raw[i] === "\t")) i++;
    if (i < n) {
      if (raw[i] !== ".") return null;
      i++;
    }
  }
  return keys;
}

function valueEnd(lines: string[], start: number, col: number): number {
  let depth = 0;
  let i = start;
  let j = col;
  let inStr: string | null = null;
  while (i < lines.length) {
    const line = lines[i]!;
    while (j < line.length) {
      const ch = line[j]!;
      if (inStr) {
        if (inStr === '"' && ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === inStr) inStr = null;
      } else if (ch === '"' || ch === "'") inStr = ch;
      else if (ch === "#") break;
      else if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) return i;
      }
      j++;
    }
    if (depth === 0 && inStr === null) return i;
    i++;
    j = 0;
  }
  return lines.length - 1;
}

function deepEqual(a: unknown, b: unknown): boolean {
  const norm = (x: unknown) => JSON.parse(JSON.stringify(x));
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

function planToml(plan: FilePlan, mode: string, tether: string[], runArgs: string[], only: Set<string>): FilePlan {
  let data: unknown;
  try {
    data = parseToml(plan.original);
  } catch (exc) {
    plan.error = `invalid TOML: ${exc}`;
    return plan;
  }
  const expected = structuredClone(data);
  plan.changes = planEntries(expected, "codex", mode, only, tether, runArgs, plan.names);
  const todo = new Map(plan.actionable.map((c) => [c.name, c]));
  if (!todo.size) {
    plan.updated = plan.original;
    return plan;
  }
  const rawLines = splitKeepEnds(plan.original);
  const sections = new Map<string, [number, number]>();
  let current: string | null = null;
  let start = 0;
  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx]!;
    const m = HEADER.exec(line.replace(/\r?\n$/, ""));
    if (m && !line.trimStart().startsWith("[[")) {
      if (current !== null) sections.set(current, [start, idx]);
      const keys = headerKeys(m[1]!);
      current = keys && keys.length === 2 && keys[0] === "mcp_servers" ? keys[1]! : null;
      start = idx + 1;
    }
  }
  if (current !== null) sections.set(current, [start, rawLines.length]);
  const replacements: [number, number, string[]][] = [];
  for (const [name, change] of todo) {
    if (!sections.has(name) || !change.after) {
      plan.error = `server ${JSON.stringify(name)} is not a plain [mcp_servers.${name}] table; edit it by hand`;
      plan.updated = plan.original;
      return plan;
    }
    const [s, e] = sections.get(name)!;
    const found: Record<string, [number, number, string]> = {};
    let k = s;
    while (k < e) {
      const m = KEY.exec(rawLines[k]!);
      if (m) {
        const end = valueEnd(rawLines, k, m[0].length);
        found[m[2]!] = [k, end, m[1]!];
        k = end + 1;
      } else k++;
    }
    if (!("command" in found)) {
      plan.error = `no command line found for ${JSON.stringify(name)}`;
      plan.updated = plan.original;
      return plan;
    }
    const nl = rawLines[found.command![0]]!.endsWith("\r\n") ? "\r\n" : "\n";
    const [cs, ce, indent] = found.command!;
    const newCmd = [`${indent}command = ${tomlStr(change.after.command as string)}${nl}`];
    const newArgs = change.after.args as string[] | undefined;
    if ("args" in found) {
      const [aS, aE, aIndent] = found.args!;
      replacements.push([cs, ce, newCmd]);
      replacements.push([aS, aE, newArgs?.length ? [`${aIndent}args = ${tomlArray(newArgs)}${nl}`] : []]);
    } else {
      replacements.push([
        cs,
        ce,
        newCmd.concat(newArgs?.length ? [`${indent}args = ${tomlArray(newArgs)}${nl}`] : []),
      ]);
    }
  }
  const work = [...rawLines];
  for (const [s, e, neu] of replacements.sort((x, y) => y[0] - x[0])) {
    work.splice(s, e - s + 1, ...neu);
  }
  const updated = work.join("");
  let reparsed: unknown;
  try {
    reparsed = parseToml(updated);
  } catch (exc) {
    plan.error = `refusing: rewritten TOML does not parse (${exc})`;
    plan.updated = plan.original;
    return plan;
  }
  if (!deepEqual(reparsed, expected)) {
    plan.error = "refusing: rewritten TOML would differ from the intended change";
    plan.updated = plan.original;
    return plan;
  }
  plan.updated = updated;
  return plan;
}

function splitKeepEnds(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const n = text.indexOf("\n", i);
    if (n < 0) {
      out.push(text.slice(i));
      break;
    }
    out.push(text.slice(i, n + 1));
    i = n + 1;
  }
  return out;
}

export function writePlan(plan: FilePlan): string | null {
  if (plan.error || plan.updated === plan.original) return null;
  const path = plan.config.path;
  const stamp = formatStamp(new Date());
  let backup = join(dirname(path), `${basename(path)}.bak-mcp-tether-${stamp}`);
  let n = 1;
  while (existsSync(backup)) {
    backup = join(dirname(path), `${basename(path)}.bak-mcp-tether-${stamp}-${n}`);
    n++;
  }
  const current = readFileSync(path, "utf8");
  if (current !== plan.original) throw new Error(`${path} changed while planning; re-run`);
  copyFileSync(path, backup);
  const dir = dirname(path);
  const tmp = join(dir, `.${basename(path)}.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, plan.updated);
    chmodSync(tmp, statSync(path).mode & 0o777);
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* */
    }
    throw e;
  }
  return backup;
}

function formatStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

