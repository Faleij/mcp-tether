/** Windows Job Objects + Toolhelp32. bun:ffi, then optional koffi. */

import { createRequire } from "node:module";

export const IS_WIN32 = process.platform === "win32";

const JobObjectExtendedLimitInformation = 9;
const JobObjectBasicProcessIdList = 3;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const TH32CS_SNAPPROCESS = 0x2;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const MAX_PATH = 260;

type Api = {
  CreateJobObjectW: (a: number | null, b: number | null) => number | bigint;
  SetInformationJobObject: (h: number | bigint, c: number, p: number | bigint, n: number) => number;
  AssignProcessToJobObject: (j: number | bigint, p: number | bigint) => number;
  TerminateJobObject: (j: number | bigint, c: number) => number;
  QueryInformationJobObject: (
    j: number | bigint,
    c: number,
    p: number | bigint,
    n: number,
    ret: number,
  ) => number;
  OpenProcess: (a: number, inh: number, pid: number) => number | bigint;
  CloseHandle: (h: number | bigint) => number;
  GetCurrentProcess: () => number | bigint;
  CreateToolhelp32Snapshot: (f: number, pid: number) => number | bigint;
  Process32FirstW: (h: number | bigint, p: number | bigint) => number;
  Process32NextW: (h: number | bigint, p: number | bigint) => number;
  QueryFullProcessImageNameW: (
    h: number | bigint,
    f: number,
    name: number | bigint,
    size: number | bigint,
  ) => number;
  ptr: (buf: Buffer) => number | bigint;
};

let api: Api | null = null;
let tried = false;

function badHandle(h: number | bigint): boolean {
  const n = typeof h === "bigint" ? h : BigInt(h >>> 0);
  return n === 0n || n === 0xffffffffn || n === 0xffffffffffffffffn;
}

type BunFfi = {
  dlopen: (
    name: string,
    syms: Record<string, { args: string[]; returns: string }>,
  ) => { symbols: Record<string, (...a: unknown[]) => number | bigint> };
  ptr: (buf: Buffer) => number | bigint;
};

function loadBun(): Api | null {
  if (typeof (globalThis as { Bun?: unknown }).Bun === "undefined") return null;
  const req = (import.meta as { require?: (s: string) => BunFfi }).require;
  if (!req) return null;
  const ffi = req("bun:ffi");
  const { symbols } = ffi.dlopen("kernel32.dll", {
    CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
    SetInformationJobObject: { args: ["ptr", "u32", "ptr", "u32"], returns: "i32" },
    AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
    TerminateJobObject: { args: ["ptr", "u32"], returns: "i32" },
    QueryInformationJobObject: { args: ["ptr", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
    CloseHandle: { args: ["ptr"], returns: "i32" },
    GetCurrentProcess: { args: [], returns: "ptr" },
    CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "ptr" },
    Process32FirstW: { args: ["ptr", "ptr"], returns: "i32" },
    Process32NextW: { args: ["ptr", "ptr"], returns: "i32" },
    QueryFullProcessImageNameW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
  });
  return { ...(symbols as unknown as Api), ptr: ffi.ptr };
}

function loadKoffi(): Api | null {
  const req = createRequire(import.meta.url);
  const koffi = req("koffi") as {
    load: (n: string) => { func: (sig: string) => (...a: unknown[]) => number | bigint };
  };
  const k32 = koffi.load("kernel32.dll");
  const CreateJobObjectW = k32.func("uintptr_t CreateJobObjectW(void *, void *)");
  const SetInformationJobObject = k32.func("int SetInformationJobObject(uintptr_t, int, void *, uint32)");
  const AssignProcessToJobObject = k32.func("int AssignProcessToJobObject(uintptr_t, uintptr_t)");
  const TerminateJobObject = k32.func("int TerminateJobObject(uintptr_t, uint32)");
  const QueryInformationJobObject = k32.func(
    "int QueryInformationJobObject(uintptr_t, int, void *, uint32, void *)",
  );
  const OpenProcess = k32.func("uintptr_t OpenProcess(uint32, int, uint32)");
  const CloseHandle = k32.func("int CloseHandle(uintptr_t)");
  const GetCurrentProcess = k32.func("uintptr_t GetCurrentProcess()");
  const CreateToolhelp32Snapshot = k32.func("uintptr_t CreateToolhelp32Snapshot(uint32, uint32)");
  const Process32FirstW = k32.func("int Process32FirstW(uintptr_t, void *)");
  const Process32NextW = k32.func("int Process32NextW(uintptr_t, void *)");
  const QueryFullProcessImageNameW = k32.func("int QueryFullProcessImageNameW(uintptr_t, uint32, void *, void *)");
  return {
    CreateJobObjectW: (a, b) => CreateJobObjectW(a, b),
    SetInformationJobObject: (h, c, p, n) => Number(SetInformationJobObject(h, c, p, n)),
    AssignProcessToJobObject: (j, p) => Number(AssignProcessToJobObject(j, p)),
    TerminateJobObject: (j, c) => Number(TerminateJobObject(j, c)),
    QueryInformationJobObject: (j, c, p, n, ret) => Number(QueryInformationJobObject(j, c, p, n, ret)),
    OpenProcess: (a, inh, pid) => OpenProcess(a, inh, pid),
    CloseHandle: (h) => Number(CloseHandle(h)),
    GetCurrentProcess: () => GetCurrentProcess(),
    CreateToolhelp32Snapshot: (f, pid) => CreateToolhelp32Snapshot(f, pid),
    Process32FirstW: (h, p) => Number(Process32FirstW(h, p)),
    Process32NextW: (h, p) => Number(Process32NextW(h, p)),
    QueryFullProcessImageNameW: (h, f, name, size) => Number(QueryFullProcessImageNameW(h, f, name, size)),
    ptr: (buf) => buf as unknown as number,
  };
}

function ensure(): Api | null {
  if (!IS_WIN32) return null;
  if (tried) return api;
  tried = true;
  try {
    api = loadBun();
  } catch {
    api = null;
  }
  if (!api) {
    try {
      api = loadKoffi();
    } catch {
      api = null;
    }
  }
  return api;
}

export function canJobObjects(): boolean {
  return ensure() !== null;
}

export function spawnHide(): { windowsHide?: boolean } {
  return IS_WIN32 ? { windowsHide: true } : {};
}

/** One job per server: KILL_ON_JOB_CLOSE, no breakaway. Warden is not a member (hibernate). */
export function createKillJob(): bigint | number | null {
  const a = ensure();
  if (!a) return null;
  const h = a.CreateJobObjectW(null, null);
  if (badHandle(h)) return null;
  const info = Buffer.alloc(144);
  info.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 16);
  const ok = a.SetInformationJobObject(h, JobObjectExtendedLimitInformation, a.ptr(info), info.length);
  if (!ok) {
    a.CloseHandle(h);
    return null;
  }
  return h;
}

export function assignPidToJob(job: bigint | number, pid: number): boolean {
  const a = ensure();
  if (!a) return false;
  const proc = a.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (badHandle(proc)) return false;
  const ok = a.AssignProcessToJobObject(job, proc);
  a.CloseHandle(proc);
  return Boolean(ok);
}

export function assignSelfToJob(job: bigint | number): boolean {
  const a = ensure();
  if (!a) return false;
  return Boolean(a.AssignProcessToJobObject(job, a.GetCurrentProcess()));
}

export function jobPids(job: bigint | number): number[] {
  const a = ensure();
  if (!a) return [];
  const buf = Buffer.alloc(8 + 8 * 512);
  const ok = a.QueryInformationJobObject(job, JobObjectBasicProcessIdList, a.ptr(buf), buf.length, 0);
  if (!ok) return [];
  const n = buf.readUInt32LE(4);
  const out: number[] = [];
  for (let i = 0; i < n && i < 512; i++) {
    out.push(Number(buf.readBigUInt64LE(8 + i * 8)));
  }
  return out;
}

export function terminateJob(job: bigint | number, code = 1): boolean {
  const a = ensure();
  if (!a) return false;
  return Boolean(a.TerminateJobObject(job, code));
}

export function closeJob(job: bigint | number): void {
  ensure()?.CloseHandle(job);
}

function wcharZ(buf: Buffer, off: number, maxChars: number): string {
  const chars: number[] = [];
  for (let i = 0; i < maxChars; i++) {
    const c = buf.readUInt16LE(off + i * 2);
    if (!c) break;
    chars.push(c);
  }
  return String.fromCharCode(...chars);
}

function imageName(a: Api, pid: number): string {
  const proc = a.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (badHandle(proc)) return "";
  const name = Buffer.alloc((MAX_PATH + 1) * 2);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(MAX_PATH);
  const ok = a.QueryFullProcessImageNameW(proc, 0, a.ptr(name), a.ptr(size));
  a.CloseHandle(proc);
  return ok ? wcharZ(name, 0, MAX_PATH) : "";
}

export function toolhelpSnapshot(): Map<
  number,
  { pid: number; ppid: number; pgid: number; state: string; rss_kb: number; start: string; command: string }
> {
  const out = new Map<
    number,
    { pid: number; ppid: number; pgid: number; state: string; rss_kb: number; start: string; command: string }
  >();
  const a = ensure();
  if (!a) return out;
  const snap = a.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (badHandle(snap)) return out;
  const pe = Buffer.alloc(8 + 8 + 4 + 4 + 4 + 4 + 4 + 4 + MAX_PATH * 2 + 16);
  pe.writeUInt32LE(pe.length, 0);
  let ok = a.Process32FirstW(snap, a.ptr(pe));
  while (ok) {
    const pid = pe.readUInt32LE(8);
    const ppid = pe.readUInt32LE(32);
    const exe = wcharZ(pe, 44, MAX_PATH);
    const command = imageName(a, pid) || exe;
    out.set(pid, { pid, ppid, pgid: 0, state: "R", rss_kb: 0, start: "", command });
    ok = a.Process32NextW(snap, a.ptr(pe));
  }
  a.CloseHandle(snap);
  return out;
}
