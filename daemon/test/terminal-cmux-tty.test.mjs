// cmux sessions that cmux's own file no longer lists. cmux drops an entry of ~/.cmuxterm/claude-hook-sessions.json it has not
// updated for 7 days, and only a real prompt updates one: a session left idle for a week is still open in its tab, but the
// file knows nothing about it. The cmux adapter then finds the tab the way tmux finds a pane: the nearest terminal among the
// process's ancestors is cmux, and the bridge says which tab holds the process's controlling terminal (find-surface).
// Everything runs on doubles: the process table and signatures are faked, cmux is a double (a tree of tabs and their
// screens), and the bridge is a programmatic channel double with the bridge's real runOp. The real cmux is never called.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../lib/config.mjs";
import { Core } from "../lib/core.mjs";
import { createPeer } from "../lib/peer.mjs";
import { BRIDGE_OPS, BridgeChannel } from "../lib/services/actions.mjs";
import { TerminalService } from "../lib/services/terminal.mjs";
import { locate, tabOf } from "../lib/terminals/index.mjs";
import { clearCache } from "../lib/terminals/_proc.mjs";
import * as cmux from "../lib/terminals/cmux.mjs";
import { buildArgv, execCmux, OPS, runOp, surfaceByTty } from "../../bridge/agenthub-bridge.mjs";
import { cleanup, onlyDarwin, tempHome, waitFor, writePlugin } from "./helpers.mjs";

const SESSIONS_PLUGIN = join(dirname(fileURLToPath(import.meta.url)), "../../plugins/claude-sessions/claude-sessions.mjs");

const CLAUDE = "/Users/u/.local/share/claude/versions/9.9.9";
const CMUX_APP = "/Applications/cmux.app/Contents/MacOS/cmux";
const TMUX_BIN = "/opt/homebrew/bin/tmux";
const START = 1792600000;
// processes of another user (root): proc_pidinfo answers nothing for them
const ROOT = /^\/usr\/(?:bin\/login|sbin\/sshd|libexec\/sshd-session)$/;
const SID = "aaaaaaaa-1111-4111-8111-111111111111"; // in a cmux tab, not in the cmux file
const SID_FILE = "bbbbbbbb-2222-4222-8222-222222222222"; // in a cmux tab and in the cmux file
const SID_TMUX = "cccccccc-3333-4333-8333-333333333333"; // tmux started in a cmux tab
const SID_SSH = "dddddddd-4444-4444-8444-444444444444"; // ssh to this Mac from a cmux tab
const SID_BG = "eeeeeeee-5555-4555-8555-555555555555"; // claude -p started by the session in the cmux tab
const SURF = "C0FFEE00-1111-4111-8111-111111111111";
const SURF_FILE = "C0FFEE00-2222-4222-8222-222222222222";
const SURF_OTHER = "C0FFEE00-3333-4333-8333-333333333333";
const WS = "DEADBEEF-2222-4222-8222-222222222222";
const WS2 = "DEADBEEF-3333-4333-8333-333333333333";
const APP = { class: "app", pid: 10 };
const CLI = { class: "cli", pid: 20 };
const PLUGIN_PEER = { class: "cli", pid: 21 };
const RULE = "─".repeat(60);

// The process table: claude → zsh → login → cmux; tmux and sshd between them make another terminal the nearest one.
function table() {
  const claude = (ppid, tty) => ({ path: CLAUDE, ppid, tty, argv: ["claude"], isTty: true });
  return {
    100: { path: CMUX_APP, ppid: 1 },
    2220: claude(2221, "ttys006"),
    2221: { path: "/bin/zsh", ppid: 2222 },
    2222: { path: "/usr/bin/login", ppid: 100 },
    3330: claude(3331, "ttys007"),
    3331: { path: "/bin/zsh", ppid: 3332 },
    3332: { path: "/usr/bin/login", ppid: 100 },
    // a tmux server is its own process tree: the cmux tab only holds the client
    4440: claude(4441, "ttys020"),
    4441: { path: "/bin/zsh", ppid: 4442 },
    4442: { path: TMUX_BIN, ppid: 1, argv: ["tmux", "new-session"] },
    // ssh localhost typed in a cmux tab: the session's ancestors are sshd, not cmux
    5550: claude(5551, "ttys021"),
    5551: { path: "/bin/zsh", ppid: 5552 },
    5552: { path: "/usr/libexec/sshd-session", ppid: 5553 },
    5553: { path: "/usr/sbin/sshd", ppid: 1 },
    // a background run started by the first session: it inherits that tab's terminal device
    6660: { path: CLAUDE, ppid: 2220, tty: "ttys006", argv: ["claude", "-p", "summarize"], isTty: true },
  };
}

function fakeSys(procs) {
  return {
    available: true,
    peerPid: () => null,
    peerUid: () => 501,
    pidPath: (pid) => procs[pid]?.path ?? null,
    // like proc_pidinfo: nothing for another user's process (login and sshd run as root)
    pidInfo: (pid) => (procs[pid] && !ROOT.test(procs[pid].path) ? { pid, ppid: procs[pid].ppid ?? 1, uid: 501, startSec: procs[pid].start ?? START, startUsec: 0, tty: procs[pid].isTty === true } : null),
    // like sysctl KERN_PROC_PID: parent and start time of a process of any user
    parentInfo: (pid) => (procs[pid] ? { ppid: procs[pid].ppid ?? 1, startSec: procs[pid].start ?? START } : null),
    procArgv: (pid) => procs[pid]?.argv ?? null,
    codesignVerify: async (path, req) => path === CLAUDE && req.includes("com.anthropic.claude-code"),
    fileId: (p) => `${p}|${JSON.stringify(procs)}`,
    myUid: () => 501,
    readJson: (p) => JSON.parse(readFileSync(p, "utf8")),
    // stopped — Ctrl+Z; fg: false — not in the foreground group of its terminal; noState — ps could not tell
    procState: (pid) => (procs[pid] && !procs[pid].noState ? { stopped: procs[pid].stopped === true, foreground: procs[pid].fg !== false } : null),
    ttyName: (pid) => procs[pid]?.tty ?? null,
  };
}

// The core's claudeProcess fact for the layer without a hub: a controlling terminal and argv without -p.
const claudeProcessOf = (procs) => (pid) => (procs[pid]?.isTty === true && Array.isArray(procs[pid].argv) && !procs[pid].argv.includes("-p") ? { ok: true } : { ok: false, reason: "print" });

// What `cmux --json --id-format uuids tree --all` prints: windows → workspaces → panes → surfaces. Titles and addresses are
// there too — the bridge must not pass them on.
function tree(surfaces) {
  const byWs = new Map();
  for (const s of surfaces) byWs.set(s.ws, [...(byWs.get(s.ws) || []), s]);
  return {
    active: { surface_id: SURF_OTHER, workspace_id: WS },
    caller: { surface_id: SURF_OTHER, workspace_id: WS },
    windows: [
      {
        id: "AAAAAAAA-0000-4000-8000-000000000001",
        workspaces: [...byWs].map(([ws, list]) => ({
          id: ws,
          title: "SECRET workspace title",
          panes: [{ id: "AAAAAAAA-0000-4000-8000-000000000002", surface_ids: list.map((s) => s.id), surfaces: list.map((s) => ({ id: s.id, type: s.type || "terminal", tty: s.tty, title: "SECRET tab title", url: s.url ?? null })) }],
        })),
      },
    ],
  };
}

const screen = (t) => ["● reply text", t.busy ? "✻ Thinking… (3s · esc to interrupt)" : "", RULE, `> ${t.prompt}`, RULE, "  ? for shortcuts", ""].join("\n");

// cmux double: the tree of tabs, and each tab's screen for read-screen / send / send-key.
function fakeCmux(surfaces) {
  const log = [];
  const tabs = Object.fromEntries(surfaces.map((s) => [s.id, { prompt: "", busy: false, submitted: [], keys: [] }]));
  // onTree — runs while the bridge is looking the tab up (the world may change meanwhile)
  const state = { surfaces, tabs, log, treeOut: null, onTree: null };
  state.exec = async (_cmux, argv) => {
    log.push(argv);
    if (argv.includes("tree")) {
      await state.onTree?.();
      return { code: 0, stdout: state.treeOut ?? JSON.stringify(tree(state.surfaces)) };
    }
    const flag = argv.includes("--surface") ? "--surface" : "--panel";
    const t = argv.includes(flag) ? tabs[argv[argv.indexOf(flag) + 1]] : null;
    if (argv[0] === "select-workspace") return { code: 0, stdout: "" };
    if (!t) return { code: 1, stdout: "" };
    if (argv[0] === "focus-panel") return { code: 0, stdout: "" };
    if (argv[0] === "read-screen") return { code: 0, stdout: screen(t) };
    if (argv[0] === "send") {
      t.prompt += argv.at(-1);
      return { code: 0, stdout: "" };
    }
    if (argv[0] === "send-key" && argv.at(-1) === "enter") {
      t.submitted.push(t.prompt);
      t.prompt = "";
      return { code: 0, stdout: "" };
    }
    if (argv[0] === "send-key") {
      t.keys.push(argv.at(-1));
      return { code: 0, stdout: "" };
    }
    return { code: 1, stdout: "" };
  };
  return state;
}

const DEFAULT_SURFACES = () => [
  { id: SURF, ws: WS, tty: "ttys006" },
  { id: SURF_FILE, ws: WS, tty: "ttys007" },
  { id: SURF_OTHER, ws: WS2, tty: "ttys000" },
];

async function makeHub({ surfaces = DEFAULT_SURFACES(), terminal = {}, builtin = null } = {}) {
  const home = tempHome("ah-cmux-tty-");
  const claudeHome = join(home, "claude");
  mkdirSync(join(claudeHome, "sessions"), { recursive: true });
  const cmuxFile = join(home, "claude-hook-sessions.json");
  const config = loadConfig({
    env: { AGENTHUB_HOME: home, AGENTHUB_BUILTIN_PLUGINS: builtin || join(home, "no-builtin"), AGENTHUB_CLAUDE_HOME: claudeHome, AGENTHUB_SERVICES: "actions,terminal" },
    overrides: { actions: { cmuxHookSessions: cmuxFile }, services: { actions: { pickupMs: 500, resultMs: 1000 }, terminal } },
  });
  const procs = table();
  // a test hub never starts a terminal tool: tmux here is only a process in the table
  const core = new Core({ config, peer: createPeer({ config, sys: fakeSys(procs) }), terminalExec: async () => ({ code: 1, stdout: "" }) });
  await core.init();
  const pl = { id: "tabs", source: "builtin", granted: null, meta: { net: [], terminal: ["read-screen — why", "send /model /effort — why"] } };
  core.host.pluginByPid = (pid) => (pid === PLUGIN_PEER.pid ? pl : null);
  clearCache();
  const fake = fakeCmux(surfaces);
  const channel = core.facts.get("bridge.channel");
  let on = false;
  const h = {
    home,
    core,
    procs,
    cmux: fake,
    svc: core.facts.get("terminal.api"),
    // the cmux file lists only the second session — the first one's entry has expired
    hook(entries = [{ sessionId: SID_FILE, pid: 3330, pidStartSeconds: START, surfaceId: SURF_FILE, workspaceId: WS, agentLifecycle: "idle" }]) {
      writeFileSync(cmuxFile, JSON.stringify({ version: 1, sessions: Object.fromEntries(entries.map((e) => [e.sessionId, e])) }));
    },
    async register(sid, pid, status = "idle") {
      assert.equal((await core.sessions.register(sid, { pid, source: "plugin:test", status })).verified, true);
    },
    // bridge double: the bridge's real runOp over the cmux double. old — a bridge from before find-surface: its allowlist
    // does not have the operation, so it answers not-allowed, as the real older script does.
    bridge({ old = false } = {}) {
      const bp = { class: "bridge", pid: 777, startSec: 5 };
      assert.equal(channel.hello(bp, { version: "test" }).status, 200);
      on = true;
      (async () => {
        while (on) {
          const r = await channel.next(bp, 100);
          const op = r?.body?.op;
          if (!op) continue;
          channel.result(bp, op.id, old && op.op === "find-surface" ? { ok: false, code: null, error: "not-allowed" } : await runOp(op, { cmux: "/fake/cmux", exec: fake.exec, settleMs: 0 }));
        }
      })();
    },
    ops: () => fake.log.map((a) => (a.includes("tree") ? "tree" : a[0])),
    async stop() {
      on = false;
      await core.stop();
      cleanup(home);
    },
  };
  return h;
}

// ---------- the bridge operation ----------

test("bridge find-surface: a tty in, one read-only tree query; nothing but the tab's and the workspace's ids comes out", async () => {
  assert.equal(OPS.includes("find-surface"), true);
  assert.deepEqual(BRIDGE_OPS, OPS);
  assert.deepEqual(buildArgv({ op: "find-surface", tty: "/dev/ttys006" }).argvs, [["--json", "--id-format", "uuids", "tree", "--all"]]);
  for (const tty of [undefined, "", "ttys006", "/dev/ttys006; rm -rf ~", "/dev/../etc/passwd", "/dev/null", 6]) assert.equal(buildArgv({ op: "find-surface", tty }).error, "bad-tty", String(tty));
  assert.equal(buildArgv({ op: "find-surface", tty: "/dev/ttys006", surfaceId: SURF }).error, "bad-field:surfaceId");
  assert.equal(buildArgv({ op: "find-surface", tty: "/dev/ttys006", all: true }).error, "bad-field:all");

  const fake = fakeCmux(DEFAULT_SURFACES());
  const r = await runOp({ op: "find-surface", tty: "/dev/ttys006" }, { cmux: "/fake/cmux", exec: fake.exec });
  assert.deepEqual(r, { ok: true, code: 0, surfaceId: SURF, workspaceId: WS }, "exactly these fields: no titles, no addresses, no tree");
  assert.equal(JSON.stringify(r).includes("SECRET"), false);
  assert.deepEqual(fake.log, [["--json", "--id-format", "uuids", "tree", "--all"]], "nothing is typed, focused or pressed");
  // the workspace is the one that holds the tab
  assert.deepEqual(await runOp({ op: "find-surface", tty: "/dev/ttys000" }, { cmux: "/fake/cmux", exec: fake.exec }), { ok: true, code: 0, surfaceId: SURF_OTHER, workspaceId: WS2 });
  // an expired operation is not executed, a cmux failure is ok:false
  assert.equal((await runOp({ op: "find-surface", tty: "/dev/ttys006", expiresAt: 1 }, { cmux: "/fake/cmux", exec: fake.exec, now: 2 })).error, "expired");
  assert.deepEqual(await runOp({ op: "find-surface", tty: "/dev/ttys006" }, { cmux: "/fake/cmux", exec: async () => ({ code: 1, stdout: "" }) }), { ok: false, code: 1, error: "cmux-failed" });
});

test("bridge find-surface: no tab with the tty — no-tab; two or more — refused as ambiguous; only terminal tabs count", () => {
  const out = (surfaces) => JSON.stringify(tree(surfaces));
  assert.deepEqual(surfaceByTty(out(DEFAULT_SURFACES()), "/dev/ttys006"), { surfaceId: SURF, workspaceId: WS });
  assert.deepEqual(surfaceByTty(out(DEFAULT_SURFACES()), "/dev/ttys099"), { error: "no-tab" });
  // the same device named by two tabs (in one workspace or in two): never guess which one gets the keys
  assert.deepEqual(surfaceByTty(out([{ id: SURF, ws: WS, tty: "ttys006" }, { id: SURF_OTHER, ws: WS, tty: "ttys006" }]), "/dev/ttys006"), { error: "tab-ambiguous" });
  assert.deepEqual(surfaceByTty(out([{ id: SURF, ws: WS, tty: "ttys006" }, { id: SURF_OTHER, ws: WS2, tty: "/dev/ttys006" }]), "/dev/ttys006"), { error: "tab-ambiguous" });
  // a browser tab is not a terminal, whatever its tty field says; a tab without a tty never matches
  assert.deepEqual(surfaceByTty(out([{ id: SURF, ws: WS, tty: "ttys006", type: "browser" }]), "/dev/ttys006"), { error: "no-tab" });
  assert.deepEqual(surfaceByTty(out([{ id: SURF, ws: WS, tty: null }, { id: SURF_OTHER, ws: WS, tty: "ttys000" }]), "/dev/ttys006"), { error: "no-tab" });
  // a prefix of the device name is another device
  assert.deepEqual(surfaceByTty(out([{ id: SURF, ws: WS, tty: "ttys0061" }]), "/dev/ttys006"), { error: "no-tab" });
  // no windows, a workspace without panes, a pane without tabs: the tree is as expected, the tab is not there
  assert.deepEqual(surfaceByTty('{"windows":[]}', "/dev/ttys006"), { error: "no-tab" });
  assert.deepEqual(surfaceByTty(`{"windows":[{"workspaces":[{"id":"${WS}","panes":[]},{"id":"${WS2}","panes":[{"surfaces":[]}]}]}]}`, "/dev/ttys006"), { error: "no-tab" });
});

test("bridge find-surface: an answer that is not the tree this bridge knows is cmux-bad-output, never a quiet no-tab", async () => {
  const BAD = { error: "cmux-bad-output" };
  const out = (surfaces) => JSON.stringify(tree(surfaces));
  // not the tree at all
  for (const bad of ["", "Error: unknown command", "[]", "null", '{"windows":"x"}', '{"workspaces":[]}']) assert.deepEqual(surfaceByTty(bad, "/dev/ttys006"), BAD, bad);
  // another cmux nests the tabs differently or renames a level: every level must be a list of objects
  const drift = (change) => {
    const t = tree(DEFAULT_SURFACES());
    change(t);
    return surfaceByTty(JSON.stringify(t), "/dev/ttys006");
  };
  assert.deepEqual(drift(() => {}), { surfaceId: SURF, workspaceId: WS });
  assert.deepEqual(drift((t) => (t.windows[0].spaces = t.windows[0].workspaces, delete t.windows[0].workspaces)), BAD, "workspaces renamed");
  assert.deepEqual(drift((t) => delete t.windows[0].workspaces[0].panes), BAD, "no panes");
  assert.deepEqual(drift((t) => (t.windows[0].workspaces[1].panes = { 0: {} })), BAD, "panes is not a list");
  assert.deepEqual(drift((t) => (t.windows[0].workspaces[0].panes[0].tabs = t.windows[0].workspaces[0].panes[0].surfaces, delete t.windows[0].workspaces[0].panes[0].surfaces)), BAD, "surfaces renamed");
  assert.deepEqual(drift((t) => t.windows[0].workspaces[0].panes[0].surfaces.push(7)), BAD, "a tab that is not an object");
  assert.deepEqual(drift((t) => t.windows.push(null)), BAD);
  assert.deepEqual(drift((t) => { for (const ws of t.windows[0].workspaces) for (const s of ws.panes[0].surfaces) (s.kind = s.type), delete s.type; }), BAD, "type renamed");
  // the tty field renamed: there are terminal tabs and none of them names a device
  assert.deepEqual(drift((t) => { for (const ws of t.windows[0].workspaces) for (const s of ws.panes[0].surfaces) (s.device = s.tty), delete s.tty; }), BAD, "tty renamed");
  // ids that are not UUIDs (--id-format not honoured) are not passed on and are not "no tab"
  assert.deepEqual(surfaceByTty(out([{ id: "surface:3", ws: WS, tty: "ttys006" }]), "/dev/ttys006"), BAD);
  assert.deepEqual(surfaceByTty(out([{ id: SURF, ws: "workspace:1", tty: "ttys006" }]), "/dev/ttys006"), BAD);
  // through runOp: the code reaches the daemon as it is
  assert.deepEqual(await runOp({ op: "find-surface", tty: "/dev/ttys006" }, { cmux: "/fake/cmux", exec: async () => ({ code: 0, stdout: '{"windows":[{}]}' }) }), { ok: false, code: 0, error: "cmux-bad-output" });
});

test("bridge: output over the buffer limit is cmux-output-too-large, not a timeout", { skip: onlyDarwin("cmux bridge") }, async () => {
  // a real child process through the bridge's own exec: printing past maxBuffer gets it killed, like a timeout does
  const big = await execCmux("/bin/sh", ["-c", "head -c 300000 /dev/zero"], { maxBuffer: 64 * 1024 });
  assert.deepEqual([big.tooLarge, big.timedOut, big.code !== 0], [true, false, true]);
  const slow = await execCmux("/bin/sh", ["-c", "sleep 5"], { timeout: 100 });
  assert.deepEqual([slow.tooLarge, slow.timedOut], [false, true]);
  const fine = await execCmux("/bin/sh", ["-c", "printf ok"]);
  assert.deepEqual([fine.code, fine.stdout, fine.tooLarge, fine.timedOut], [0, "ok", false, false]);
  // the operation's answer names it
  const over = async () => ({ code: -1, stdout: "", timedOut: false, tooLarge: true });
  assert.deepEqual(await runOp({ op: "find-surface", tty: "/dev/ttys006" }, { cmux: "/fake/cmux", exec: over }), { ok: false, code: -1, error: "cmux-output-too-large" });
  assert.equal((await runOp({ op: "read-screen", surfaceId: SURF, workspaceId: WS }, { cmux: "/fake/cmux", exec: over })).error, "cmux-output-too-large");
  assert.equal((await runOp({ op: "surface.focus", surfaceId: SURF, workspaceId: WS }, { cmux: "/fake/cmux", exec: async () => ({ code: -1, stdout: "", timedOut: true, tooLarge: false }) })).error, "cmux-timeout");
});

test("bridge channel: the tab id of a find-surface answer passes only as a UUID, and only for that operation", async () => {
  const journal = [];
  const ch = new BridgeChannel({ journal: { write: (e) => journal.push(e) }, emit: () => {}, estop: () => false, config: {} }, { pickupMs: 500, resultMs: 500 });
  const bp = { class: "bridge", pid: 777, startSec: 5 };
  ch.hello(bp, { version: "test" });
  const answer = async (op, body) => {
    const call = ch.call(op);
    const handed = (await ch.next(bp, 100)).body.op;
    ch.result(bp, handed.id, body);
    return call;
  };
  try {
    assert.deepEqual(await answer({ op: "find-surface", tty: "/dev/ttys006" }, { ok: true, code: 0, surfaceId: SURF, workspaceId: WS, title: "SECRET", tree: { x: 1 } }), { ok: true, code: 0, workspaceId: WS, surfaceId: SURF });
    assert.equal("surfaceId" in (await answer({ op: "find-surface", tty: "/dev/ttys006" }, { ok: true, code: 0, surfaceId: "surface:3; rm", workspaceId: WS })), false);
    assert.equal("surfaceId" in (await answer({ op: "read-screen", surfaceId: SURF, workspaceId: WS }, { ok: true, code: 0, surfaceId: SURF_OTHER, promptFound: true })), false);
    // the journal line of the lookup names the tab it found, and nothing of the tree
    const line = journal.find((e) => e.type === "bridge-op" && e.op === "find-surface");
    assert.deepEqual([line.surfaceId, line.workspaceId, line.ok], [SURF, WS, true]);
    assert.equal(JSON.stringify(journal).includes("SECRET"), false);
  } finally {
    ch.close();
  }
});

// ---------- the adapter: where the session is ----------

test("cmux locate: an entry in the cmux file is used as before — the process table is not consulted", () => {
  const home = tempHome("ah-cmux-tty-");
  try {
    const file = join(home, "claude-hook-sessions.json");
    writeFileSync(file, JSON.stringify({ version: 1, sessions: { [SID_FILE]: { sessionId: SID_FILE, pid: 3330, pidStartSeconds: START, surfaceId: SURF_FILE, workspaceId: WS, agentLifecycle: "running" } } }));
    const asked = [];
    const facts = {
      get: (k) => (k === "actions.config" ? { cmuxHookSessions: file } : null),
      processInfo: (pid) => (asked.push(pid), null),
      processPath: (pid) => (asked.push(pid), null),
    };
    const r = cmux.locate({ sessionId: SID_FILE, pid: 3330, startSec: START }, facts);
    assert.deepEqual(r, { target: { terminal: "cmux", tab: SURF_FILE, surfaceId: SURF_FILE, workspaceId: WS, lifecycle: "running", bound: true } });
    assert.deepEqual(asked, []);
    // the refusals of an entry stay refusals: the process is not asked instead
    assert.deepEqual(cmux.locate({ sessionId: SID_FILE, pid: 9999, startSec: START }, facts), { error: "pid-mismatch" });
    assert.deepEqual(asked, []);
    assert.equal(cmux.running(r.target), true);
    assert.equal(cmux.running({ ...r.target, lifecycle: "idle" }), false);
    assert.equal(cmux.running({ ...r.target, lifecycle: null }), false, "an entry without a lifecycle: not running, as before");
  } finally {
    cleanup(home);
  }
});

test("cmux locate: no entry — the tab is bound by the process when cmux itself is its nearest terminal; tmux and ssh in a cmux tab are not cmux's", () => {
  const home = tempHome("ah-cmux-tty-");
  try {
    clearCache();
    const file = join(home, "claude-hook-sessions.json");
    const procs = table();
    const sys = fakeSys(procs);
    const cfg = { cmuxHookSessions: file };
    const facts = { get: (k) => (k === "actions.config" ? cfg : undefined), processInfo: sys.pidInfo, processPath: sys.pidPath, processParent: sys.parentInfo, processArgv: sys.procArgv, processTty: sys.ttyName, claudeProcess: claudeProcessOf(procs) };
    // the file does not exist, then exists without this session: the same answer
    for (const write of [false, true]) {
      if (write) writeFileSync(file, JSON.stringify({ version: 1, sessions: { [SID_FILE]: { sessionId: SID_FILE, pid: 3330, pidStartSeconds: START, surfaceId: SURF_FILE, workspaceId: WS } } }));
      const r = cmux.locate({ sessionId: SID, pid: 2220, startSec: START }, facts);
      assert.deepEqual(r, { target: { terminal: "cmux", tab: "pid:2220", pid: 2220, startSec: START } });
      // derived from the live process, like tmux, iTerm2 and Terminal.app: `bound` is left out (lib/terminals/index.mjs)
      assert.equal("bound" in r.target, false);
      assert.equal(cmux.running(r.target), null, "cmux has no say about turns here: the registry status decides");
      assert.equal(cmux.idle(r.target), false);
    }
    // the layer: cmux for the session in a cmux tab; tmux started in a cmux tab goes to the tmux adapter; ssh — to nobody
    const pick = (sessionId, pid) => {
      const r = locate({ sessionId, pid, startSec: START }, facts);
      return r.error ? r.error : r.adapter.id;
    };
    assert.equal(pick(SID, 2220), "cmux");
    assert.equal(cmux.locate({ sessionId: SID_TMUX, pid: 4440, startSec: START }, facts), null);
    assert.equal(pick(SID_TMUX, 4440), "tmux");
    assert.equal(cmux.locate({ sessionId: SID_SSH, pid: 5550, startSec: START }, facts), null);
    assert.equal(pick(SID_SSH, 5550), "no-tab");
    // a non-Claude agent session is not taken; a process that is gone is not; without the actions service cmux is off
    assert.equal(cmux.locate({ sessionId: "codex-1", pid: 2220, startSec: START, kind: "external" }, facts), null);
    assert.equal(cmux.locate({ sessionId: SID, pid: 2220, startSec: START, kind: "sdk-cli" }, facts), null);
    assert.equal(cmux.locate({ sessionId: SID, pid: 2220, startSec: START, kind: "interactive" }, facts).target.tab, "pid:2220");
    // the core's check of the process (the claudeProcess fact) says it is not a session a human runs in the tab
    assert.equal(cmux.locate({ sessionId: SID, pid: 2220, startSec: START }, { ...facts, claudeProcess: () => ({ ok: false, reason: "print" }) }), null);
    assert.equal(cmux.locate({ sessionId: SID_BG, pid: 6660, startSec: START }, facts), null, "claude -p shares the tab's device");
    // no such check, or it fails: no binding (closed, not open)
    assert.equal(cmux.locate({ sessionId: SID, pid: 2220, startSec: START }, { ...facts, claudeProcess: undefined }), null);
    assert.equal(cmux.locate({ sessionId: SID, pid: 2220, startSec: START }, { ...facts, claudeProcess: () => null }), null);
    assert.equal(cmux.locate({ sessionId: SID, pid: 2220, startSec: START }, { ...facts, claudeProcess: () => { throw new Error("x"); } }), null);
    assert.equal(cmux.locate({ sessionId: SID, pid: 2220, startSec: START }, { ...facts, claudeProcess: () => ({ ok: true }) }).target.pid, 2220);
    assert.equal(cmux.locate({ sessionId: SID, pid: 9999, startSec: START }, facts), null);
    assert.equal(cmux.locate({ sessionId: SID, pid: 2220, startSec: START }, { ...facts, get: () => undefined }), null);
    // for the shell: the tab is found and can be switched to
    assert.deepEqual(tabOf({ sessionId: SID, pid: 2220, startSec: START }, facts), {
      terminal: "cmux",
      focusable: true,
      terminalInfo: { adapter: "cmux", label: "cmux", capabilities: ["focus", "read-screen", "send-text", "send-esc", "launch"], focusable: true, via: "bridge" },
    });
  } finally {
    cleanup(home);
  }
});

test("cmux operations by the process: the tab is asked from the bridge every time; a process replaced meanwhile gets nothing", async () => {
  clearCache();
  const procs = table();
  const sys = fakeSys(procs);
  const calls = [];
  let found = { ok: true, code: 0, surfaceId: SURF, workspaceId: WS };
  const channel = {
    online: () => true,
    call: async (op) => {
      calls.push(op);
      return op.op === "find-surface" ? found : { ok: true, code: 0 };
    },
  };
  const facts = { get: (k) => (k === "bridge.channel" ? channel : undefined), processInfo: sys.pidInfo, processPath: sys.pidPath, processParent: sys.parentInfo, processTty: sys.ttyName };
  const target = { terminal: "cmux", tab: "pid:2220", pid: 2220, startSec: START };
  assert.deepEqual(await cmux.focus(target, facts), { ok: true, error: null, code: 0 });
  assert.deepEqual(calls, [
    { op: "find-surface", tty: "/dev/ttys006" },
    { op: "surface.focus", surfaceId: SURF, workspaceId: WS },
  ]);
  // the tab moved to another workspace: the next operation asks again
  calls.length = 0;
  found = { ok: true, code: 0, surfaceId: SURF, workspaceId: WS2 };
  assert.equal((await cmux.sendKey(target, "escape", facts, { sessionId: SID })).ok, true);
  assert.deepEqual(calls[1], { op: "send-key", key: "escape", surfaceId: SURF, workspaceId: WS2, sessionId: SID });
  // the bridge's refusals pass as they are; an answer without proper ids is no tab
  for (const [answer, error] of [
    [{ ok: false, error: "no-tab" }, "no-tab"],
    [{ ok: false, error: "tab-ambiguous" }, "tab-ambiguous"],
    [{ ok: false, error: "not-allowed" }, "bridge-outdated"],
    [{ ok: false, error: "bridge-pickup-timeout" }, "bridge-pickup-timeout"],
    [{ ok: true, code: 0, workspaceId: WS }, "no-tab"],
    [{ ok: true, code: 0, surfaceId: SURF, workspaceId: "workspace:1" }, "no-tab"],
  ]) {
    calls.length = 0;
    found = answer;
    assert.equal((await cmux.sendText(target, "/model opus", facts, { sessionId: SID })).error, error);
    assert.equal((await cmux.readScreen(target, facts, { sessionId: SID })).error, error);
    assert.equal((await cmux.focus(target, facts)).error, error);
    assert.deepEqual([...new Set(calls.map((c) => c.op))], ["find-surface"], `${error}: nothing was sent to a tab`);
  }
  found = { ok: true, code: 0, surfaceId: SURF, workspaceId: WS };
  // the process has no controlling terminal: the bridge is not even asked
  calls.length = 0;
  assert.equal((await cmux.focus({ ...target, pid: 100, tab: "pid:100" }, facts)).error, "no-tab");
  assert.deepEqual(calls, []);
  // the process exited (or its pid went to another one) while the bridge was looking: its tty may be another tab's by now
  calls.length = 0;
  procs[2220].start = START + 500;
  assert.equal((await cmux.sendText(target, "/model opus", facts, { sessionId: SID })).error, "no-tab");
  delete procs[2220];
  assert.equal((await cmux.sendText(target, "/model opus", facts, { sessionId: SID })).error, "no-tab");
  assert.equal(calls.some((c) => c.op === "send-text"), false);
  // without the bridge — as every cmux operation
  assert.equal((await cmux.focus(target, { ...facts, get: () => undefined })).error, "bridge-offline");
});

// ---------- end to end in a hub: primitives and /terminal/* ----------

test("a cmux session without a file entry: shown with its tab, switched to, read and typed into through the tab found by its tty", async () => {
  const h = await makeHub();
  try {
    h.hook();
    await h.register(SID, 2220);
    await h.register(SID_FILE, 3330);
    await h.register(SID_TMUX, 4440);
    await h.register(SID_SSH, 5550);
    const by = Object.fromEntries(h.core.snapshot().sessions.map((s) => [s.sessionId, s]));
    assert.deepEqual([by[SID].terminal, by[SID].focusable, by[SID].terminalInfo.via], ["cmux", true, "bridge"]);
    assert.deepEqual([by[SID_FILE].terminal, by[SID_FILE].focusable], ["cmux", true]);
    assert.equal(by[SID_TMUX].terminal, "tmux", "tmux started in a cmux tab is the tmux adapter's");
    assert.deepEqual([by[SID_SSH].terminal, by[SID_SSH].focusable], [null, false], "ssh from a cmux tab: no cmux binding");
    // claude -p started by the first session shares its terminal device: that tab shows the first session, not this run
    await h.register(SID_BG, 6660);
    assert.equal(h.core.snapshot().sessions.find((s) => s.sessionId === SID_BG).terminal, null);
    const bg = await h.svc.sendText(PLUGIN_PEER, { sessionId: SID_BG, text: "/effort high" });
    assert.deepEqual([bg.status, bg.body.error], [409, "terminal:no-tab"]);
    assert.deepEqual(h.ops(), [], "showing sessions asks the bridge nothing");

    // without the bridge — the same refusal as for any cmux session
    let r = await h.core.invoke({ id: "session.focus", args: { sessionId: SID }, peer: CLI });
    assert.equal(r.body.error, "facts:bridge-offline");
    h.bridge();

    r = await h.core.invoke({ id: "session.focus", args: { sessionId: SID }, peer: CLI });
    assert.deepEqual([r.status, r.body.ok, r.body.result.terminal], [200, true, "cmux"], JSON.stringify(r.body));
    assert.deepEqual(h.cmux.log, [
      ["--json", "--id-format", "uuids", "tree", "--all"],
      ["select-workspace", "--workspace", WS],
      ["focus-panel", "--panel", SURF, "--workspace", WS],
    ]);
    // the session with an entry goes straight to its tab: no lookup
    h.cmux.log.length = 0;
    r = await h.core.invoke({ id: "session.focus", args: { sessionId: SID_FILE }, peer: CLI });
    assert.equal(r.body.ok, true);
    assert.deepEqual(h.ops(), ["select-workspace", "focus-panel"]);

    // /terminal/*: the binding is confirmed (the tab comes from the live process), the line lands in the session's own tab
    const read = await h.svc.readScreen(PLUGIN_PEER, { sessionId: SID });
    assert.deepEqual([read.status, read.body.terminal, read.body.bound, read.body.ready], [200, "cmux", true, true], JSON.stringify(read.body));
    const sent = await h.svc.sendText(PLUGIN_PEER, { sessionId: SID, text: "/effort high" });
    assert.deepEqual([sent.status, sent.body], [200, { ok: true, sessionId: SID, terminal: "cmux" }]);
    assert.deepEqual(h.cmux.tabs[SURF].submitted, ["/effort high"]);
    assert.deepEqual(h.cmux.tabs[SURF_FILE].submitted, []);
    assert.deepEqual(h.cmux.tabs[SURF_OTHER].submitted, []);
    const journal = readFileSync(h.core.config.paths.journal, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const line = journal.find((e) => e.type === "terminal-send");
    assert.deepEqual([line.terminal, line.tab, line.ok, line.head], ["cmux", "pid:2220", true, "/effort"]);
    assert.equal(JSON.stringify(journal).includes("SECRET"), false, "no tab or workspace title reaches the journal");
  } finally {
    await h.stop();
  }
});

test("a cmux session without a file entry: no tab with its tty — terminal:no-tab; two tabs with it — refused, nothing typed", async () => {
  const h = await makeHub();
  try {
    h.hook();
    await h.register(SID, 2220);
    h.bridge();
    // the tab is not in cmux's tree (closed; the process outlived it)
    h.cmux.surfaces = [{ id: SURF_OTHER, ws: WS2, tty: "ttys000" }];
    let r = await h.svc.sendText(PLUGIN_PEER, { sessionId: SID, text: "/effort high" });
    assert.deepEqual([r.status, r.body.error], [409, "terminal:no-tab"]);
    r = await h.svc.readScreen(PLUGIN_PEER, { sessionId: SID });
    assert.deepEqual([r.status, r.body.error], [409, "terminal:no-tab"]);
    let f = await h.core.invoke({ id: "session.focus", args: { sessionId: SID }, peer: CLI });
    assert.deepEqual([f.status, f.body.ok, f.body.result.error], [200, false, "no-tab"]);
    // two tabs name the session's tty
    h.cmux.surfaces = [{ id: SURF, ws: WS, tty: "ttys006" }, { id: SURF_OTHER, ws: WS2, tty: "ttys006" }];
    r = await h.svc.sendText(PLUGIN_PEER, { sessionId: SID, text: "/effort high" });
    assert.deepEqual([r.status, r.body.error], [409, "terminal:tab-ambiguous"]);
    f = await h.core.invoke({ id: "session.focus", args: { sessionId: SID }, peer: CLI });
    assert.deepEqual([f.body.ok, f.body.result.error], [false, "tab-ambiguous"]);
    assert.deepEqual([...new Set(h.ops())], ["tree"], "only the read-only lookup ran");
    for (const t of Object.values(h.cmux.tabs)) assert.deepEqual([t.prompt, t.submitted, t.keys], ["", [], []]);
  } finally {
    await h.stop();
  }
});

test("a bridge from before find-surface answers not-allowed — bridge-outdated, as for any operation an older bridge lacks", async () => {
  const h = await makeHub();
  try {
    h.hook();
    await h.register(SID, 2220);
    await h.register(SID_FILE, 3330);
    h.bridge({ old: true });
    const r = await h.svc.sendText(PLUGIN_PEER, { sessionId: SID, text: "/effort high" });
    assert.deepEqual([r.status, r.body.error], [501, "terminal:bridge-outdated"]);
    assert.deepEqual([(await h.svc.readScreen(PLUGIN_PEER, { sessionId: SID })).status, (await h.svc.readScreen(PLUGIN_PEER, { sessionId: SID })).body.error], [501, "terminal:bridge-outdated"]);
    const f = await h.core.invoke({ id: "session.focus", args: { sessionId: SID }, peer: CLI });
    assert.deepEqual([f.status, f.body.ok, f.body.result.error], [200, false, "bridge-outdated"]);
    assert.deepEqual(h.ops(), [], "the older bridge ran nothing");
    // sessions the cmux file lists do not need the new operation: the older bridge still serves them
    const ok = await h.svc.sendText(PLUGIN_PEER, { sessionId: SID_FILE, text: "/effort high" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(h.cmux.tabs[SURF_FILE].submitted, ["/effort high"]);
  } finally {
    await h.stop();
  }
});

test("session.interrupt for a cmux session without a file entry: the registry status decides, Esc goes to the tab found by its tty", async () => {
  const h = await makeHub();
  try {
    h.hook();
    await h.register(SID, 2220, "idle");
    h.bridge();
    let r = await h.core.invoke({ id: "session.interrupt", args: { sessionId: SID }, peer: APP });
    assert.equal(r.body.error, "facts:not-running", "the registry says idle: Esc would hit an empty prompt");
    assert.deepEqual(h.ops(), []);
    await h.register(SID, 2220, "busy");
    r = await h.core.invoke({ id: "session.interrupt", args: { sessionId: SID }, peer: APP });
    assert.deepEqual([r.status, r.body.ok, r.body.result.terminal], [200, true, "cmux"], JSON.stringify(r.body));
    assert.deepEqual(h.cmux.tabs[SURF].keys, ["escape"]);
    assert.deepEqual(h.cmux.tabs[SURF_FILE].keys, []);
    // a session the file lists still goes by cmux's own word, whatever the registry says
    await h.register(SID_FILE, 3330, "busy");
    r = await h.core.invoke({ id: "session.interrupt", args: { sessionId: SID_FILE }, peer: APP });
    assert.equal(r.body.error, "facts:not-running", "agentLifecycle of the entry is idle");
    assert.deepEqual(h.cmux.tabs[SURF_FILE].keys, []);
  } finally {
    await h.stop();
  }
});

// ---------- safety of the keys: one time window, a known process, the checks right before the key ----------

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// A channel double that records every call with the timing it was given; find-surface answers after `delay` ms.
function slowChannel({ delay = 0, pickupMs = 60, resultMs = 140 } = {}) {
  const calls = [];
  const ch = {
    pickupMs,
    resultMs,
    delay,
    online: () => true,
    call: async (op, timing) => {
      calls.push({ op: op.op, timing: timing ?? null });
      if (op.op !== "find-surface") return { ok: true, code: 0, promptFound: true, promptEmpty: true, busy: false };
      await pause(ch.delay);
      return { ok: true, code: 0, surfaceId: SURF, workspaceId: WS };
    },
  };
  return { ch, calls };
}

function layerFacts(procs, channel, extra = {}) {
  const sys = fakeSys(procs);
  return { get: (k) => (k === "bridge.channel" ? channel : undefined), processInfo: sys.pidInfo, processPath: sys.pidPath, processParent: sys.parentInfo, processTty: sys.ttyName, ...extra };
}

test("cmux operations by the process: the lookup and the operation share one time window — never two in a row", async () => {
  clearCache();
  const target = { terminal: "cmux", tab: "pid:2220", pid: 2220, startSec: START };
  const total = (t) => t.pickupMs + t.resultMs;
  // the lookup is quick: the operation gets what is left of the single window (pickup 60 + result 140)
  let { ch, calls } = slowChannel();
  assert.equal((await cmux.sendText(target, "/model opus", layerFacts(table(), ch), { sessionId: SID })).ok, true);
  assert.deepEqual(calls.map((c) => c.op), ["find-surface", "send-text"]);
  for (const c of calls) assert.ok(c.timing && c.timing.pickupMs <= 60 && c.timing.resultMs >= 0 && total(c.timing) <= 200, JSON.stringify(c));
  // a shortened wait has no room for a whole cmux call after the last check: both calls carry the hard deadline
  assert.deepEqual(calls.map((c) => c.timing.deadline), [true, true]);
  // the lookup took most of the window: the operation gets only the rest
  ({ ch, calls } = slowChannel({ delay: 120 }));
  assert.equal((await cmux.sendKey(target, "escape", layerFacts(table(), ch), { sessionId: SID })).ok, true);
  assert.ok(total(calls[1].timing) <= 85 && total(calls[1].timing) > 0, JSON.stringify(calls[1]));
  // the window is over when the lookup answers: nothing is sent to the tab, the answer is a timeout
  for (const op of [(f) => cmux.sendText(target, "/model opus", f, { sessionId: SID }), (f) => cmux.sendKey(target, "escape", f, { sessionId: SID }), (f) => cmux.focus(target, f), (f) => cmux.readScreen(target, f, { sessionId: SID })]) {
    ({ ch, calls } = slowChannel({ delay: 230 }));
    const r = await op(layerFacts(table(), ch));
    assert.deepEqual([r.ok, r.error], [false, "bridge-timeout"]);
    assert.deepEqual(calls.map((c) => c.op), ["find-surface"]);
  }
  // a tab from the cmux file needs one call: the channel's own timing, as before
  ({ ch, calls } = slowChannel());
  await cmux.sendText({ terminal: "cmux", tab: SURF, surfaceId: SURF, workspaceId: WS, lifecycle: "idle", bound: true }, "/model opus", layerFacts(table(), ch), { sessionId: SID });
  assert.deepEqual(calls, [{ op: "send-text", timing: null }]);

  // the channel counts the Enter deadline of send-text from the window it is given, so it stays inside the shared one
  const real = new BridgeChannel({ journal: { write: () => {} }, emit: () => {}, estop: () => false, config: {} }, { pickupMs: 5000, resultMs: 15_000 });
  const bp = { class: "bridge", pid: 777, startSec: 5 };
  real.hello(bp, { version: "test" });
  try {
    const t0 = Date.now();
    const call = real.call({ op: "send-text", surfaceId: SURF, workspaceId: WS, text: "/model opus" }, { pickupMs: 100, resultMs: 200 });
    const handed = (await real.next(bp, 100)).body.op;
    assert.ok(handed.expiresAt <= t0 + 150 && handed.enterBy <= t0 + 350, JSON.stringify(handed));
    assert.equal("deadline" in handed, false, "an ordinary call: an older bridge would refuse an unknown field");
    real.result(bp, handed.id, { ok: true, code: 0 });
    assert.equal((await call).ok, true);
    // deadline: the operation says when the daemon stops waiting — a little before its own timer (a tenth of the wait, ≤ 1 s)
    const t1 = Date.now();
    const hard = real.call({ op: "send-key", key: "escape", surfaceId: SURF, workspaceId: WS }, { pickupMs: 100, resultMs: 200, deadline: true });
    const h2 = (await real.next(bp, 100)).body.op;
    assert.ok(h2.deadline >= t1 + 270 && h2.deadline <= Date.now() + 270, JSON.stringify(h2));
    real.result(bp, h2.id, { ok: true, code: 0 });
    await hard;
    const t2 = Date.now();
    const long = real.call({ op: "find-surface", tty: "/dev/ttys006" }, { pickupMs: 5000, resultMs: 15_000, deadline: true });
    const h3 = (await real.next(bp, 100)).body.op;
    assert.ok(h3.deadline >= t2 + 19_000 && h3.deadline <= Date.now() + 19_000, JSON.stringify(h3));
    real.result(bp, h3.id, { ok: false, code: 0, error: "no-tab" });
    await long;
  } finally {
    real.close();
  }
});

test("cmux operations by the process: keys only for a process whose start time is known on both sides; Esc asks the caller's checks again right before the key", async () => {
  clearCache();
  const target = { terminal: "cmux", tab: "pid:2220", pid: 2220, startSec: START };
  // the registry has no start time for the session: nothing is typed or pressed, the bridge is not even asked
  let { ch, calls } = slowChannel();
  let facts = layerFacts(table(), ch);
  const loose = { ...target, startSec: null };
  assert.equal((await cmux.sendText(loose, "/model opus", facts, { sessionId: SID })).error, "binding-unknown");
  assert.equal((await cmux.sendKey(loose, "escape", facts, { sessionId: SID })).error, "binding-unknown");
  assert.deepEqual(calls, []);
  // switching to the tab and reading its flags do not send keys
  assert.equal((await cmux.focus(loose, facts)).ok, true);
  assert.equal((await cmux.readScreen(loose, facts, { sessionId: SID })).ok, true);
  // the process table has none: the same refusal, after the lookup and before any key
  ({ ch, calls } = slowChannel());
  const sys = fakeSys(table());
  facts = layerFacts(table(), ch, { processInfo: (pid) => ({ ...sys.pidInfo(pid), startSec: null }) });
  assert.equal((await cmux.sendText(target, "/model opus", facts, { sessionId: SID })).error, "binding-unknown");
  assert.equal((await cmux.sendKey(target, "escape", facts, { sessionId: SID })).error, "binding-unknown");
  assert.deepEqual([...new Set(calls.map((c) => c.op))], ["find-surface"]);
  assert.equal((await cmux.focus(target, facts)).ok, true);

  // guard: asked once, after the lookup and before the key
  const order = [];
  ({ ch, calls } = slowChannel());
  const inner = ch.call;
  ch.call = async (op, timing) => (order.push(op.op), inner(op, timing));
  facts = layerFacts(table(), ch);
  let r = await cmux.sendKey(target, "escape", facts, { sessionId: SID, guard: async () => (order.push("guard"), null) });
  assert.equal(r.ok, true);
  assert.deepEqual(order, ["find-surface", "guard", "send-key"]);
  // the turn ended (or anything else the caller checks changed) while the bridge was looking: no key
  for (const [guard, error] of [[async () => "not-running", "not-running"], [async () => "not-foreground", "not-foreground"], [async () => { throw new Error("x"); }, "terminal-failed"]]) {
    order.length = 0;
    r = await cmux.sendKey(target, "escape", facts, { sessionId: SID, guard });
    assert.deepEqual([r.ok, r.error], [false, error]);
    assert.deepEqual(order, ["find-surface"]);
  }
  // a tab from the cmux file: no lookup, nothing to wait for — the caller has just checked
  order.length = 0;
  r = await cmux.sendKey({ terminal: "cmux", tab: SURF, surfaceId: SURF, workspaceId: WS, lifecycle: "running", bound: true }, "escape", facts, { sessionId: SID, guard: async () => (order.push("guard"), "not-running") });
  assert.equal(r.ok, true);
  assert.deepEqual(order, ["send-key"]);
});

test("session.interrupt for a cmux session without a file entry: no tab, two tabs, an older bridge — no key is pressed", async () => {
  const esc = (h, sessionId = SID) => h.core.invoke({ id: "session.interrupt", args: { sessionId }, peer: APP });
  const noKeys = (h) => assert.deepEqual(Object.values(h.cmux.tabs).map((t) => t.keys), Object.values(h.cmux.tabs).map(() => []));
  const h = await makeHub();
  try {
    h.hook();
    await h.register(SID, 2220, "busy");
    h.bridge();
    h.cmux.surfaces = [{ id: SURF_OTHER, ws: WS2, tty: "ttys000" }];
    let r = await esc(h);
    assert.deepEqual([r.status, r.body.ok, r.body.result.error, r.body.result.terminal], [200, false, "no-tab", "cmux"], JSON.stringify(r.body));
    h.cmux.surfaces = [{ id: SURF, ws: WS, tty: "ttys006" }, { id: SURF_OTHER, ws: WS2, tty: "ttys006" }];
    r = await esc(h);
    assert.deepEqual([r.body.ok, r.body.result.error], [false, "tab-ambiguous"]);
    h.cmux.treeOut = '{"windows":[{"spaces":[]}]}';
    r = await esc(h);
    assert.deepEqual([r.body.ok, r.body.result.error], [false, "cmux-bad-output"]);
    assert.deepEqual([...new Set(h.ops())], ["tree"]);
    noKeys(h);
  } finally {
    await h.stop();
  }
  const old = await makeHub();
  try {
    old.hook();
    await old.register(SID, 2220, "busy");
    old.bridge({ old: true });
    const r = await esc(old);
    assert.deepEqual([r.status, r.body.ok, r.body.result.error], [200, false, "bridge-outdated"]);
    assert.deepEqual(old.ops(), []);
    noKeys(old);
  } finally {
    await old.stop();
  }
});

test("session.interrupt: the turn and the foreground process are checked again right before Esc — the lookup takes time", async () => {
  const esc = (h, sessionId = SID) => h.core.invoke({ id: "session.interrupt", args: { sessionId }, peer: APP });
  const h = await makeHub();
  try {
    h.hook([{ sessionId: SID_FILE, pid: 3330, pidStartSeconds: START, surfaceId: SURF_FILE, workspaceId: WS, agentLifecycle: "running" }]);
    await h.register(SID, 2220, "busy");
    await h.register(SID_FILE, 3330, "busy");
    h.bridge();

    // the turn ends while the bridge looks the tab up (a permission dialog may be open by now): Esc is not pressed
    h.cmux.onTree = () => h.register(SID, 2220, "waiting");
    let r = await esc(h);
    assert.deepEqual([r.status, r.body.ok, r.body.result.error], [200, false, "not-running"], JSON.stringify(r.body));
    assert.deepEqual(h.ops(), ["tree"]);
    assert.deepEqual(h.cmux.tabs[SURF].keys, []);
    h.cmux.onTree = null;
    await h.register(SID, 2220, "busy");

    // the session's process is stopped (Ctrl+Z) and something else runs in its tab: refused before anything is asked
    h.cmux.log.length = 0;
    h.procs[2220].stopped = true;
    r = await esc(h);
    assert.deepEqual([r.body.ok, r.body.result.error], [false, "not-foreground"]);
    assert.deepEqual(h.ops(), []);
    h.procs[2220].stopped = false;
    // it leaves the foreground while the bridge looks the tab up
    h.cmux.onTree = () => {
      h.procs[2220].fg = false;
    };
    r = await esc(h);
    assert.deepEqual([r.body.ok, r.body.result.error], [false, "not-foreground"]);
    assert.deepEqual(h.ops(), ["tree"]);
    h.cmux.onTree = null;
    h.procs[2220].fg = true;
    // its state cannot be read: not pressed either
    h.cmux.log.length = 0;
    h.procs[2220].noState = true;
    r = await esc(h);
    assert.deepEqual([r.body.ok, r.body.result.error], [false, "process-unknown"]);
    assert.deepEqual(h.ops(), []);
    h.procs[2220].noState = false;
    assert.deepEqual(h.cmux.tabs[SURF].keys, [], "nothing was pressed so far");

    // the same for a session the cmux file lists
    h.procs[3330].fg = false;
    r = await esc(h, SID_FILE);
    assert.deepEqual([r.body.ok, r.body.result.error], [false, "not-foreground"]);
    assert.deepEqual(h.cmux.tabs[SURF_FILE].keys, []);
    h.procs[3330].fg = true;
    r = await esc(h, SID_FILE);
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    assert.deepEqual(h.cmux.tabs[SURF_FILE].keys, ["escape"]);

    // and everything in place: Esc goes to the tab found by the tty
    r = await esc(h);
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
    assert.deepEqual(h.cmux.tabs[SURF].keys, ["escape"]);
  } finally {
    await h.stop();
  }
});

test("the per-tab typing rate follows the session: it does not start over when the cmux file gets the session's entry", async () => {
  const h = await makeHub({ terminal: { sendPerTabPerMin: 2 } });
  try {
    h.hook();
    await h.register(SID, 2220);
    h.bridge();
    const send = () => h.svc.sendText(PLUGIN_PEER, { sessionId: SID, text: "/effort high" });
    assert.equal((await send()).status, 200);
    // a prompt was typed in the tab: cmux wrote the entry, the adapter now names the tab by it
    h.hook([{ sessionId: SID, pid: 2220, pidStartSeconds: START, surfaceId: SURF, workspaceId: WS, agentLifecycle: "idle" }]);
    assert.equal((await send()).status, 200);
    const r = await send();
    assert.deepEqual([r.status, r.body.error, r.body.scope], [429, "terminal:rate-limited", "tab"]);
    assert.deepEqual(h.cmux.tabs[SURF].submitted, ["/effort high", "/effort high"]);
    const sends = readFileSync(h.core.config.paths.journal, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.type === "terminal-send");
    assert.deepEqual(sends.map((e) => e.tab), ["pid:2220", SURF], "the same tab under two names");
  } finally {
    await h.stop();
  }
});

// ---------- the sessions plugin's frame → the core's offer → the tab ----------

test("the built-in sessions plugin's \"Go to tab\" for a session the cmux file does not list: its frame becomes a session.focus offer, the core finds the tab", async () => {
  const builtin = tempHome("ah-cmux-tty-bi-");
  const h = await makeHub({ builtin });
  try {
    h.hook(); // the cmux file lists another session only
    h.bridge();
    // the plugin's own frame for such a session, under the plugin's own declared effects (its real metadata lines)
    const C = await import(SESSIONS_PLUGIN);
    const frame = C.render({ sessions: [{ sessionId: SID, pid: 2220, status: "idle", name: "idle-for-a-week", cwd: "/tmp", kind: "interactive", entrypoint: "cli" }], died: [], problems: [], agentsOk: true }, Date.now(), "en");
    const meta = readFileSync(SESSIONS_PLUGIN, "utf8").split("\n").filter((l) => /<agenthub\.(effects|contract)>/.test(l)).map((l) => l.replace(/^\/\//, "#"));
    assert.equal(meta.length, 2, "the effects and the contract lines");
    assert.equal(frame.includes("\nFRAME\n"), false);
    writePlugin(builtin, ".tmp-claude-sessions.1h.sh", `#!/bin/sh\n${meta.join("\n")}\ncat <<'FRAME'\n${frame}\nFRAME\n`);
    renameSync(join(builtin, ".tmp-claude-sessions.1h.sh"), join(builtin, "claude-sessions.1h.sh"));
    await h.core.host.rescan();
    const offers = (items) => (items || []).flatMap((i) => [...(i.offer ? [i.offer] : []), ...offers(i.children || i.items || i.submenu)]);
    const offer = await waitFor(() => offers(h.core.pluginState("claude-sessions")?.body).find((o) => o.primitive === "session.focus"));
    assert.deepEqual(h.core.facts.offer(offer.id).args, { sessionId: SID });
    assert.equal(offers(h.core.pluginState("claude-sessions").body).some((o) => o.primitive === "cmux.focus"), false);
    // the session line of the frame registered the session (signature verified by the core)
    await waitFor(() => h.core.sessions.get(SID));
    const r = await h.core.invoke({ id: offer.id, peer: CLI });
    assert.deepEqual([r.status, r.body.ok, r.body.result.terminal], [200, true, "cmux"], JSON.stringify(r.body));
    assert.deepEqual(h.cmux.log, [
      ["--json", "--id-format", "uuids", "tree", "--all"],
      ["select-workspace", "--workspace", WS],
      ["focus-panel", "--panel", SURF, "--workspace", WS],
    ]);
  } finally {
    await h.stop();
    cleanup(builtin);
  }
});

test("bridge: an operation with a deadline starts no cmux command after it and gives a running one no more time than is left", async () => {
  assert.equal(buildArgv({ op: "send-key", key: "escape", surfaceId: SURF, workspaceId: WS, deadline: "soon" }).error, "bad-deadline");
  assert.equal(buildArgv({ op: "find-surface", tty: "/dev/ttys006", deadline: 5 }).error, undefined);
  // cmux double that records the time each command was given
  const world = () => {
    const fake = fakeCmux(DEFAULT_SURFACES());
    const given = [];
    const exec = (c, argv, opts) => (given.push(opts?.timeout ?? null), fake.exec(c, argv));
    return { fake, given, exec };
  };
  // without a deadline: the bridge's own timeout, as before
  let w = world();
  let now = 1000;
  await runOp({ op: "send-key", key: "escape", surfaceId: SURF, workspaceId: WS }, { cmux: "/fake/cmux", exec: w.exec, clock: () => now });
  assert.deepEqual([w.given, w.fake.tabs[SURF].keys], [[null], ["escape"]]);
  // time is left: the command gets exactly what is left (never more than the usual 10 s)
  w = world();
  await runOp({ op: "send-key", key: "escape", surfaceId: SURF, workspaceId: WS, deadline: 1600 }, { cmux: "/fake/cmux", exec: w.exec, clock: () => now });
  assert.deepEqual([w.given, w.fake.tabs[SURF].keys], [[600], ["escape"]]);
  w = world();
  await runOp({ op: "find-surface", tty: "/dev/ttys006", deadline: 1000 + 60_000 }, { cmux: "/fake/cmux", exec: w.exec, clock: () => now });
  assert.deepEqual(w.given, [10_000]);
  // the deadline has passed: nothing is run — no Esc, no focus, no lookup
  for (const op of [{ op: "send-key", key: "escape", surfaceId: SURF, workspaceId: WS }, { op: "surface.focus", surfaceId: SURF, workspaceId: WS }, { op: "find-surface", tty: "/dev/ttys006" }, { op: "read-screen", surfaceId: SURF, workspaceId: WS }]) {
    w = world();
    assert.deepEqual(await runOp({ ...op, deadline: 999 }, { cmux: "/fake/cmux", exec: w.exec, clock: () => now }), { ok: false, code: null, error: "deadline" }, op.op);
    assert.deepEqual([w.given, w.fake.log, w.fake.tabs[SURF].keys], [[], [], []]);
  }
  // send-text: the deadline passes after the line is typed and checked — Enter is not pressed, whatever enterBy says
  w = world();
  now = 1000;
  const slow = (c, argv, opts) => {
    const r = w.exec(c, argv, opts);
    now += 300; // every cmux command takes 300 ms
    return r;
  };
  const r = await runOp({ op: "send-text", surfaceId: SURF, workspaceId: WS, text: "/effort high", enterBy: 99_999, deadline: 1800 }, { cmux: "/fake/cmux", exec: slow, clock: () => now, settleMs: 0 });
  assert.deepEqual([r.ok, r.error], [false, "deadline"]);
  assert.deepEqual(w.fake.log.map((a) => a[0]), ["read-screen", "send", "read-screen"], "read, typed, read again — and no Enter");
  assert.deepEqual(w.given, [800, 500, 200]);
  assert.deepEqual(w.fake.tabs[SURF].submitted, []);
  // with time to spare the same operation goes through
  w = world();
  now = 1000;
  const ok = await runOp({ op: "send-text", surfaceId: SURF, workspaceId: WS, text: "/effort high", deadline: 60_000 }, { cmux: "/fake/cmux", exec: w.exec, clock: () => now, settleMs: 0 });
  assert.equal(ok.ok, true);
  assert.deepEqual(w.fake.tabs[SURF].submitted, ["/effort high"]);
});

test("the per-tab typing rate is counted by the session's process: a new session id in the same tab (/clear, /resume) does not start it over", async () => {
  const A = "aaaaaaaa-0000-4000-8000-000000000001"; // the session in the tab
  const B = "aaaaaaaa-0000-4000-8000-000000000002"; // the same process after /clear: a new id
  const C = "aaaaaaaa-0000-4000-8000-000000000003"; // another process in another tab
  const D = "aaaaaaaa-0000-4000-8000-000000000004"; // a later process that got the first one's pid
  const procOf = { [A]: [2220, START], [B]: [2220, START], [C]: [3330, START], [D]: [2220, START + 900] };
  const typed = [];
  const adapter = {
    id: "fake",
    capabilities: ["read-screen", "send-text"],
    // the adapter names the tab by the session id — a key that changes with it
    locate: (s) => ({ target: { terminal: "fake", tab: `tab-of-${s.sessionId}` } }),
    idle: () => true,
    sendText: async (t, text) => (typed.push(t.tab), { ok: true }),
  };
  const session = (id) => (procOf[id] ? { sessionId: id, pid: procOf[id][0], startSec: procOf[id][1], status: "idle" } : null);
  const ctx = {
    config: { services: { terminal: { sendPerTabPerMin: 2, sendPerMin: 100 } } },
    facts: { pluginByPid: () => ({ id: "p", trusted: true, terminal: ["send /model /clear — why"] }), provide: () => {} },
    estop: () => false,
    journal: { write: () => {} },
    emit: () => {},
    sessions: { get: session, list: () => [], external: () => null },
    peer: { verifySigned: async (pid) => ({ ok: true, startSec: Object.values(procOf).find((p) => p[0] === pid && p[1] === current[pid])?.[1] ?? null }), procState: () => ({ stopped: false, foreground: true }) },
  };
  // which process holds each pid right now (the signature check reports its start time)
  const current = { 2220: START, 3330: START };
  const svc = new TerminalService(ctx, { adapters: [adapter] });
  const send = (sessionId) => svc.sendText(PLUGIN_PEER, { sessionId, text: "/model opus" });
  try {
    assert.equal((await send(A)).status, 200);
    assert.equal((await send(A)).status, 200);
    // /clear gave the tab a new session id: the limit of the tab is already used up
    let r = await send(B);
    assert.deepEqual([r.status, r.body.error, r.body.scope], [429, "terminal:rate-limited", "tab"]);
    r = await send(A);
    assert.equal(r.status, 429);
    // another process is another tab
    assert.equal((await send(C)).status, 200);
    // a later process with the same pid is not the same tab
    current[2220] = START + 900;
    assert.equal((await send(D)).status, 200);
    assert.deepEqual(typed, [`tab-of-${A}`, `tab-of-${A}`, `tab-of-${C}`, `tab-of-${D}`]);
  } finally {
    svc.dispose();
  }
});
