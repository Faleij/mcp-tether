import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { parseDuration, fmtDuration } from "../src/cli.js";
import * as procs from "../src/procs.js";
import * as survey from "../src/survey.js";
import { defaultLabel, parseMessage } from "../src/supervisor.js";

test("parse proc stat hostile comm", () => {
  const text = "4242 (we(ird) name)) S 1 4242 4242 0 -1 4194560 " + Array(12).fill("0").join(" ") + " 777 0 99 " + Array(20).fill("0").join(" ");
  const parsed = procs.parseProcStat(text);
  assert.ok(parsed);
  const [pid, state, ppid, pgid, start, rss] = parsed;
  assert.deepEqual([pid, state, ppid, pgid], [4242, "S", 1, 4242]);
  assert.equal(start, "777");
  assert.equal(rss, 99);
});

test("parse ps line", () => {
  const p = procs.parsePsLine("  812     1   812 Ss    20480 Mon Nov 17 10:00:00 2026 node /x/server.js --stdio");
  assert.ok(p);
  assert.deepEqual([p.pid, p.ppid, p.pgid, p.state, p.rss_kb], [812, 1, 812, "S", 20480]);
  assert.equal(p.start, "Mon Nov 17 10:00:00 2026");
  assert.equal(p.command, "node /x/server.js --stdio");
  assert.equal(procs.parsePsLine("garbage"), null);
});

test("snapshot sees this process", () => {
  const snap = procs.snapshot();
  const me = snap.get(process.pid);
  assert.ok(me);
  assert.equal(me.ppid, process.ppid);
});

test("proc and ps backends agree", { skip: !process.platform.startsWith("linux") }, () => {
  const a = procs.procSnapshot();
  const b = procs.psSnapshot();
  const me = process.pid;
  assert.equal(a.get(me)?.ppid, b.get(me)?.ppid);
  assert.equal(a.get(me)?.pgid, b.get(me)?.pgid);
});

test("descendants and collect tree never include self", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:false,windowsHide:true});},0); setTimeout(()=>{}, 30000)"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  try {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && procs.descendants(procs.snapshot(), child.pid!).size === 0) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const snap = procs.snapshot();
    const kids = procs.descendants(snap, child.pid!);
    assert.equal(kids.size, 1);
    const [pids, groups] = procs.collectTree(child.pid!, child.pid!, false);
    assert.ok(pids.has(child.pid!));
    assert.ok(!pids.has(process.pid));
    if (process.platform !== "win32") assert.ok(groups.has(child.pid!));
    const report = procs.terminateTree(pids, groups, 2, () => child.exitCode);
    assert.deepEqual(report.survivors, []);
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {
      /* */
    }
  }
});

test("survey flags orphans", () => {
  const P = (pid: number, ppid: number, pgid: number, state: string, rss: number, start: string, command: string): procs.Proc => ({
    pid,
    ppid,
    pgid,
    state,
    rss_kb: rss,
    start,
    command,
  });
  const snap = new Map<number, procs.Proc>([
    [1, P(1, 0, 1, "S", 0, "", "/sbin/init")],
    [2, P(2, 0, 2, "S", 0, "", "C:/Windows/System32/services.exe")],
    [10, P(10, 1, 10, "S", 0, "", "/usr/bin/claude")],
    [11, P(11, 10, 11, "S", 0, "", "/opt/bin/mcp-tether run --name gh -- node gh-mcp.js")],
    [12, P(12, 11, 12, "S", 50_000, "", "node gh-mcp.js")],
    [20, P(20, 1, 20, "S", 300_000, "", "node /home/u/.npm/_npx/abc/node_modules/.bin/mcp-server-playwright")],
    [21, P(21, 20, 20, "S", 600_000, "", "chrome --headless")],
    [30, P(30, 10, 30, "S", 40_000, "", "uvx mcp-server-fetch")],
    [40, P(40, 1, 40, "S", 1_000, "", "python my_tool_server.py")],
    [50, P(50, 1, 50, "S", 1_000, "", "/usr/lib/systemd/systemd --user")],
    [51, P(51, 50, 51, "S", 1_000, "", "node context7-mcp")],
    [60, P(60, 1, 60, "S", 1_000, "", "timeout 5400 claude -p Read the MCP docs and fix mcp-server issues")],
    [61, P(61, 1, 61, "S", 1_000, "", "vim notes-on-mcp-architecture.md")],
  ]);
  const loose = Object.fromEntries(survey.looseServers(snap, ["my_tool_server.py"]).map((x) => [x.pid, x]));
  assert.deepEqual(Object.keys(loose).map(Number).sort((a, b) => a - b), [20, 30, 40, 51]);
  assert.ok(loose[20]!.orphaned);
  assert.equal(loose[20]!.tree_size, 2);
  assert.equal(loose[20]!.tree_rss_kb, 900_000);
  assert.ok(!loose[30]!.orphaned);
  assert.ok(loose[40]!.orphaned);
  assert.ok(loose[51]!.orphaned);
  assert.ok(survey.isAdopter(snap.get(2)));
});

const mcpCases: [string, boolean][] = [
  ["node /x/node_modules/.bin/mcp-server-playwright", true],
  ["node /x/node_modules/@playwright/mcp/cli.js", true],
  ["/usr/local/bin/github-mcp-server stdio", true],
  ["python -m mcp_server_git", true],
  ["uvx mcp-server-fetch", true],
  ["claude -p fix the MCP server", false],
  ["/usr/bin/mcpd", false],
];
for (const [cmd, hit] of mcpCases) {
  test(`looks like mcp: ${cmd}`, () => {
    assert.equal(survey.looksLikeMcp(cmd), hit);
  });
}

test("signatures from configs", () => {
  const sigs = survey.signaturesFromConfigs([
    { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
    { command: "/opt/my-server" },
    { command: "node" },
  ]);
  assert.deepEqual(sigs, ["/opt/my-server", "@modelcontextprotocol/server-github"]);
});

const dur: [string, number][] = [
  ["30", 30],
  ["30s", 30],
  ["10m", 600],
  ["1h", 3600],
  ["250ms", 0.25],
  ["1.5m", 90],
];
for (const [text, seconds] of dur) {
  test(`parse duration ${text}`, () => {
    assert.equal(parseDuration(text), seconds);
  });
}

test("fmt duration round trip", () => {
  for (const s of [0.5, 30, 600, 3600, 90]) {
    assert.equal(parseDuration(fmtDuration(s)), s);
  }
});

const labels: [string[], string][] = [
  [["npx", "-y", "@modelcontextprotocol/server-github"], "@modelcontextprotocol/server-github"],
  [["uvx", "mcp-server-fetch"], "mcp-server-fetch"],
  [["python3", "-u", "/srv/tools/server.py"], "server.py"],
  [["/usr/local/bin/github-mcp-server", "stdio"], "github-mcp-server"],
];
for (const [argv, label] of labels) {
  test(`default label ${label}`, () => {
    assert.equal(defaultLabel(argv), label);
  });
}

test("parse message", () => {
  assert.deepEqual(parseMessage(Buffer.from('{"jsonrpc":"2.0","id":1}\n')), [{ jsonrpc: "2.0", id: 1 }]);
  assert.deepEqual(parseMessage(Buffer.from('[{"id":1},{"id":2}]')), [{ id: 1 }, { id: 2 }]);
  assert.equal(parseMessage(Buffer.from("42\n")), null);
  assert.equal(parseMessage(Buffer.from("Server listening on stdio\n")), null);
  assert.equal(parseMessage(Buffer.from("\xff\xfe")), null);
});
