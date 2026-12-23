/** How to re-exec this program (source, tsc emit, or bun --compile). */

export function selfInvocation(): { execPath: string; scriptArgs: string[] } {
  const execPath = process.execPath;
  const a1 = process.argv[1];
  if (!a1 || a1 === execPath) return { execPath, scriptArgs: [] };
  return { execPath, scriptArgs: [a1] };
}
