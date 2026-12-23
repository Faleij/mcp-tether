/** Linux prctl / execvp. bun:ffi, then optional koffi, else no-ops. */

export const IS_LINUX = process.platform === "linux";

const PR_SET_PDEATHSIG = 1;
const PR_SET_CHILD_SUBREAPER = 36;
const SIGKILL = 9;

type Prctl = (opt: number, arg: number) => number;
type ExecvpFn = (file: string, argv: string[]) => number;

let prctlImpl: Prctl | null = null;
let execvpImpl: ExecvpFn | null = null;
let bunTried = false;

if (IS_LINUX && typeof (globalThis as { Bun?: unknown }).Bun === "undefined") {
  try {
    const { createRequire } = await import("node:module");
    const req = createRequire(import.meta.url);
    const koffi = req("koffi") as {
      load: (n: null) => { func: (sig: string) => (...a: unknown[]) => number };
    };
    const libc = koffi.load(null);
    const prctl = libc.func("int prctl(int, int, int, int, int)");
    const execvp = libc.func("int execvp(const char *, const char **)");
    prctlImpl = (opt, arg) => prctl(opt, arg, 0, 0, 0);
    execvpImpl = (file, argv) => execvp(file, [...argv, null]);
  } catch {
    /* optional */
  }
}

function ensureBun(): void {
  if (bunTried || !IS_LINUX) return;
  bunTried = true;
  if (typeof (globalThis as { Bun?: unknown }).Bun === "undefined") return;
  const req = (import.meta as { require?: (s: string) => BunFfi }).require;
  if (!req) return;
  try {
    const ffi = req("bun:ffi");
    const { symbols } = ffi.dlopen("libc.so.6", {
      prctl: { args: ["i32", "i32", "i32", "i32", "i32"], returns: "i32" },
      execvp: { args: ["cstring", "ptr"], returns: "i32" },
    });
    prctlImpl = (opt, arg) => symbols.prctl(opt, arg, 0, 0, 0);
    execvpImpl = (file, argv) => {
      const bufs = argv.map((s) => Buffer.from(s + "\0"));
      const table = Buffer.alloc((argv.length + 1) * 8);
      for (let i = 0; i < bufs.length; i++) {
        table.writeBigUInt64LE(BigInt(ffi.ptr(bufs[i]!)), i * 8);
      }
      return symbols.execvp(Buffer.from(file + "\0"), ffi.ptr(table));
    };
  } catch {
    /* */
  }
}

type BunFfi = {
  dlopen: (
    name: string,
    syms: Record<string, { args: string[]; returns: string }>,
  ) => { symbols: Record<string, (...a: unknown[]) => number> };
  ptr: (buf: Buffer) => number;
};

export function becomeSubreaper(): boolean {
  ensureBun();
  if (!prctlImpl) return false;
  return prctlImpl(PR_SET_CHILD_SUBREAPER, 1) === 0;
}

export function setPdeathsigKill(): boolean {
  ensureBun();
  if (!prctlImpl) return false;
  return prctlImpl(PR_SET_PDEATHSIG, SIGKILL) === 0;
}

export function canExecvp(): boolean {
  ensureBun();
  return execvpImpl !== null;
}

export function execvpOrThrow(file: string, argv: string[]): never {
  ensureBun();
  if (!execvpImpl) throw new Error("execvp unavailable");
  execvpImpl(file, argv);
  throw new Error(`execvp failed: ${file}`);
}
