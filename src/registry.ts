/** On-disk registry of live tethers for `mcp-tether ps`. */

import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function home(): string {
  const env = process.env.MCP_TETHER_HOME;
  if (env) return env;
  const xdg = process.env.XDG_CACHE_HOME;
  const base = xdg ? xdg : join(homedir(), ".cache");
  return join(base, "mcp-tether");
}

export function runDir(): string {
  return join(home(), "run");
}

export function writeEntry(pid: number, data: Record<string, unknown>): void {
  const d = runDir();
  try {
    mkdirSync(d, { recursive: true });
    const tmp = join(d, `.${pid}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
    writeFileSync(tmp, JSON.stringify(data));
    renameSync(tmp, join(d, `${pid}.json`));
  } catch {
    /* convenience only */
  }
}

export function removeEntry(pid: number): void {
  try {
    unlinkSync(join(runDir(), `${pid}.json`));
  } catch {
    /* */
  }
}

export function readEntries(): Record<string, unknown>[] {
  const d = runDir();
  let names: string[];
  try {
    names = readdirSync(d).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const out: Record<string, unknown>[] = [];
  for (const name of names) {
    const f = join(d, name);
    try {
      const data = JSON.parse(readFileSync(f, "utf8")) as unknown;
      if (data && typeof data === "object" && !Array.isArray(data)) {
        (data as Record<string, unknown>)._file = f;
        out.push(data as Record<string, unknown>);
      }
    } catch {
      continue;
    }
  }
  return out;
}

