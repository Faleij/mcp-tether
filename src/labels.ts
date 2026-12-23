import { basename } from "node:path";

export const LAUNCHERS = new Set([
  "node",
  "python",
  "python3",
  "npx",
  "uvx",
  "uv",
  "bunx",
  "bun",
  "deno",
  "pnpm",
  "yarn",
  "docker",
  "pipx",
]);

export function defaultLabel(command: string[]): string {
  if (!command.length) return "server";
  const head = basename(command[0]!);
  if (LAUNCHERS.has(head) || head.startsWith("python3.")) {
    for (const arg of command.slice(1)) {
      if (!arg.startsWith("-") && !["run", "exec", "x", "dlx", "tool"].includes(arg)) {
        return arg.startsWith("@") ? arg : basename(arg.replace(/\/+$/, ""));
      }
    }
  }
  return head;
}
