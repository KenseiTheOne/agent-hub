// The Herdr adapter (lib/terminals/herdr.mjs), its socket (lib/terminals/_sock.mjs) and the terminal-watch service.
// herdr-core is a double on a real Unix socket: terminals with a screen model, the answers and events in the shape of
// `hc schema` 0.1.23. The Herdr app is a command double. The real ones are never touched.

import { test } from "node:test";
import assert from "node:assert/strict";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { loadConfig } from "../lib/config.mjs";
import { Core } from "../lib/core.mjs";
import { createPeer } from "../lib/peer.mjs";
import { locate, seenOf } from "../lib/terminals/index.mjs";
import { clearCache, hostOfPath } from "../lib/terminals/_proc.mjs";
import * as herdr from "../lib/terminals/herdr.mjs";
import { cleanup, tempHome, waitFor } from "./helpers.mjs";

const CLAUDE = "/Users/u/.local/share/claude/versions/9.9.9";
const CORE = "/Users/u/.local/share/herdr-core/active/Herdr Core.app/Contents/MacOS/herdr-core";
const START = 1792600000;
const SID = "aaaaaaaa-1111-4111-8111-111111111111";
const RULE = "─".repeat(60);
const fast = { settleMs: 0 };

// claude (102) ← zsh (101, the program Herdr started) ← herdr-core; 202 — claude started by Herdr directly
const table = () => ({
  102: { path: CLAUDE, ppid: 101, argv: ["claude"], tty: true },
  101: { path: "/bin/zsh", ppid: 90 },
  202: { path: CLAUDE, ppid: 90, argv: ["claude"], tty: true },
  90: { path: CORE, ppid: 1 },
});
const sysOf = (procs) => ({
  available: true, peerPid: () => null, peerUid: () => 501, myUid: () => 501,
  pidPath: (pid) => procs[pid]?.path ?? null,
  pidInfo: (pid) => (procs[pid] ? { pid, ppid: procs[pid].ppid, uid: 501, startSec: procs[pid].start ?? START, tty: procs[pid].tty === true } : null),
  parentInfo: (pid) => (procs[pid] ? { ppid: procs[pid].ppid, startSec: procs[pid].start ?? START } : null),
  procArgv: (pid) => procs[pid]?.argv ?? null,
  codesignVerify: async (path, req) => path === CLAUDE && req.includes("com.anthropic.claude-code"),
  fileId: (p) => p, readJson: () => ({}),
  procState: (pid) => (procs[pid] ? { stopped: false, foreground: true } : null), ttyName: () => null,
});

async function fakeHerdr() {
  const dir = tempHome("ah-herdr-");
  const path = join(dir, "s");
  const T = (address, pid, fg, o = {}) => ({ address, pid, state: "live", foreground: { pid: fg }, turn: 0, labels: {}, status: null, prompt: "", hint: "", busy: false, sent: [], keys: [], ...o });
  // the other machine's terminal has the same pid as ours
  const terms = [T("pc/t1", 101, 102), T("t1", 101, 102), T("t2", 202, 202)];
  const live = new Set();
  const calls = [];
  const find = (a) => terms.find((t) => t.address === a);
  const h = {
    dir, path, terms, calls,
    typing: false, // a human types: a send waits (hanging up cancels it), keys wait too (and are pressed whatever happens)
    waiting: [],
    calm: () => { h.typing = false; for (const f of h.waiting.splice(0)) f(); },
    connect: () => connect(path),
    event: (type, terminal) => { for (const s of live) s.write(`${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { type, terminal, data: {}, seq: 1 } })}\n`); },
    drop: () => { for (const s of live) s.destroy(); },
    get streams() { return live.size; },
    stop: () => new Promise((r) => { h.drop(); server.close(() => (cleanup(dir), r())); }),
  };
  const server = createServer((s) => {
    s.on("error", () => {});
    s.on("data", (d) => {
      const { id, method, params } = JSON.parse(String(d));
      calls.push([method, params]);
      const ok = (result) => s.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
      const no = (kind) => s.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: kind, data: { kind } } })}\n`);
      const t = find(params.terminal);
      if (method === "terminal.list") return ok({ terminals: terms });
      if (method === "events.subscribe") return live.add(s), s.on("close", () => live.delete(s)), ok({ seq: 1, terminals: terms });
      if (!t) return no("not_found");
      if (method === "terminal.read") return ok({ text: t.dialog ?? ["● reply text", t.busy ? "✻ Thinking… (3s · esc to interrupt)" : "", RULE, `❯ ${t.prompt || t.hint}`, RULE, ""].join("\n") });
      if (method === "terminal.keys") {
        const type = () => {
          for (const k of params.keys) {
            if (k === "backspace") t.prompt = t.prompt.slice(0, -1);
            else if (k.length === 1) t.prompt += k;
          }
          t.onKey?.();
          ok({ turn: 0 });
        };
        return h.typing ? h.waiting.push(type) : type();
      }
      if (method === "terminal.interrupt") return t.keys.push(t.status ? "esc" : "ctrl+c"), ok({ key: "esc", outcome: "stopped" });
      if (method === "terminal.send") {
        const send = () => {
          if (s.destroyed) return;
          if (t.dialog && !params.force) return no("blocked");
          t.sent.push(params.text);
          t.dialog = t.dialog ? null : (t.ask ?? null);
          ok({ turn: 0 });
        };
        return h.typing ? h.waiting.push(send) : send();
      }
    });
  });
  await new Promise((r) => server.listen(path, r));
  return h;
}

const factsOf = (procs, h, exec = async () => ({ code: 0, stdout: "{}" })) => {
  const sys = sysOf(procs);
  return { processInfo: sys.pidInfo, processParent: sys.parentInfo, processPath: sys.pidPath, processArgv: sys.procArgv, terminalConnect: h?.connect, terminalExec: exec, get: () => undefined };
};
const target = (f, pid = 102) => locate({ sessionId: SID, pid, startSec: START }, f).target;

test("herdr: the session's terminal — by herdr-core among the ancestors; the terminal whose program is an ancestor or the session itself; not another machine's", async () => {
  clearCache();
  assert.equal(hostOfPath("/Applications/Herdr.app/Contents/MacOS/Herdr"), "herdr");
  assert.equal(hostOfPath("/Users/u/.local/bin/herdr-core"), "herdr");
  assert.equal(hostOfPath("/opt/homebrew/bin/herdr"), null, "the terminal multiplexer is another program");
  const h = await fakeHerdr();
  try {
    const f = factsOf(table(), h);
    assert.deepEqual(target(f), { terminal: "herdr", tab: "pid:102", pid: 102, startSec: START });
    for (const [pid, address] of [[102, "t1"], [202, "t2"]]) {
      assert.deepEqual(await herdr.readScreen(target(f, pid), f), { ok: true, promptFound: true, promptEmpty: true, busy: false });
      assert.equal(h.calls.at(-1)[1].terminal, address);
    }
    h.terms.splice(1, 1);
    assert.deepEqual(await herdr.readScreen(target(f), f), { ok: false, error: "no-tab" });
  } finally {
    await h.stop();
  }
});

test("herdr: send-text — an empty field or a hint; never a draft, a running turn, a dialog, a program behind another one or a reused pid", async () => {
  clearCache();
  const h = await fakeHerdr();
  try {
    const procs = table();
    const f = factsOf(procs, h);
    const t = h.terms[1];
    const send = (text = "/model opus", o = fast) => herdr.sendText(target(f), text, f, o);
    assert.deepEqual(await send(), { ok: true });
    assert.deepEqual(h.calls.map((c) => c[0]), ["terminal.list", "terminal.read", "terminal.send", "terminal.read"], "an empty field: nothing else is typed");
    t.hint = "Try something";
    assert.deepEqual(await send(), { ok: true });
    assert.deepEqual([t.sent, t.prompt], [["/model opus", "/model opus"], ""]);
    t.prompt = "my draft";
    assert.deepEqual(await send(), { ok: false, error: "prompt-not-empty" });
    assert.equal(t.prompt, "my draft", "the draft is as it was");
    t.prompt = "";
    t.busy = true;
    assert.deepEqual(await send(), { ok: false, error: "session-busy" });
    t.busy = false;
    t.dialog = "Do you want to proceed?\n❯ 1. Yes\n  2. No";
    assert.deepEqual(await send(), { ok: false, error: "prompt-not-found" });
    assert.deepEqual(t.keys, [], "nothing answers a dialog");
    t.dialog = null;
    // Claude Code asks about exactly this command
    t.ask = "Switch model?\n❯ 1. Yes, switch to opus\n  2. No, go back";
    assert.deepEqual(await send(), { ok: true });
    assert.deepEqual([t.sent.at(-1), t.dialog], ["", null], "its Yes");
    t.ask = null;
    const n = t.sent.length;
    t.foreground.pid = 555;
    assert.deepEqual(await send(), { ok: false, error: "not-foreground" });
    t.foreground.pid = 102;
    const old = target(f);
    procs[102].start = START + 60;
    assert.deepEqual(await herdr.sendText(old, "/model opus", f, fast), { ok: false, error: "no-tab" });
    assert.deepEqual(await herdr.sendText({ ...old, startSec: null }, "/model opus", f, fast), { ok: false, error: "binding-unknown" });
    procs[102].start = START;
    // someone is typing: Herdr waits, the hub hangs up — the line is not typed later either
    t.hint = "";
    h.typing = true;
    assert.deepEqual(await send("/late", { ...fast, timeoutMs: 60 }), { ok: false, error: "herdr-typing" });
    await new Promise((r) => setTimeout(r, 20));
    h.calm();
    assert.equal(t.sent.length, n);
    // a draft that changes by itself is left alone; so is one the human goes on with after the probe: no letter of theirs is erased
    t.prompt = "fix the bug";
    t.onKey = () => (t.prompt += " now");
    assert.deepEqual(await send(), { ok: false, error: "prompt-not-empty" });
    assert.equal(t.prompt, "fix the bugx now");
    t.onKey = null;
  } finally {
    await h.stop();
  }
});

test("herdr: Esc after the caller's checks; no herdr-core, a test copy — clear refusals", async () => {
  clearCache();
  const h = await fakeHerdr();
  const f = factsOf(table(), h);
  const t = target(f);
  assert.deepEqual(await herdr.sendKey(t, "escape", f, { guard: async () => null }), { ok: false, error: "not-running" }, "no state reported: the key would be Ctrl+C");
  h.terms[1].status = { state: "working" };
  h.typing = true; // Esc does not wait for the human to stop typing
  assert.deepEqual(await herdr.sendKey(t, "escape", f, { guard: async () => "not-running" }), { ok: false, error: "not-running" });
  assert.deepEqual(h.terms[1].keys, []);
  assert.deepEqual(await herdr.sendKey(t, "escape", f, { guard: async () => null }), { ok: true });
  assert.deepEqual(h.terms[1].keys, ["esc"]);
  assert.deepEqual(await herdr.sendKey(t, "enter", f), { ok: false, error: "bad-key" });
  await h.stop();
  assert.deepEqual(await herdr.focus(t, f), { ok: false, error: "herdr-offline" });
  assert.deepEqual(await herdr.focus(t, factsOf(table(), null)), { ok: false, error: "terminal-test-mode" });
  for (const l of ["ru", "en"]) assert.ok(herdr.messages[l]["herdr-offline"]);
});

test("herdr: focus and launch go through the app; a closed window is opened first; no space yet — the tab gets one", async () => {
  clearCache();
  const h = await fakeHerdr();
  try {
    const calls = [];
    let answer = () => 0;
    const f = factsOf(table(), h, async (file, args) => (calls.push([file.split("/").at(-1), ...args]), { code: answer(file, args), stdout: said }));
    let said = "";
    const opts = { exists: (p) => p === "/Applications/Herdr.app", stepMs: 0, tries: 3 };
    const show = ["Herdr", "do", "agent.focus", "--terminal", "t1"];
    const front = ["open", "-b", "dev.herdr.app"];
    assert.deepEqual(await herdr.focus(target(f), f, opts), { ok: true });
    assert.deepEqual(calls.splice(0), [show, front]);
    let closed = 2;
    answer = (file) => (file.endsWith("Herdr") && closed-- > 0 ? 2 : 0);
    assert.deepEqual(await herdr.focus(target(f), f, opts), { ok: true });
    assert.deepEqual(calls.splice(0), [show, front, show, show, front]);
    answer = (file) => (file.endsWith("Herdr") ? 2 : 0);
    assert.deepEqual(await herdr.focus(target(f), f, opts), { ok: false, error: "herdr-no-window" });
    calls.length = 0;
    answer = (_, args) => (args[1] === "tab.new" ? 1 : 0);
    said = '{"error":"no folder"}';
    assert.deepEqual(await herdr.launch({ cwd: "/p", name: "n", sessionId: SID, promptFile: "/h/x.prompt" }, f, opts), { ok: false, error: "herdr-failed" });
    assert.equal(calls.splice(0).length, 1, "only a missing space is made up for");
    said = '{"error":"no space is open"}';
    assert.deepEqual(await herdr.launch({ cwd: "/p/it's", name: "--odd", sessionId: SID, promptFile: "/h/x.prompt" }, f, opts), { ok: true });
    assert.deepEqual(calls.map((c) => c[2]), ["tab.new", "space.new"]);
    const args = JSON.parse(calls[0][3]);
    assert.deepEqual([args.name, args.folder, args.focus, args.argv.slice(1)], ["--odd", "/p/it's", false, [SID, "--odd", "/h/x.prompt"]]);
    assert.match(args.argv[0], /bridge\/launch\.sh$/);
    assert.deepEqual(await herdr.launch({}, f, { exists: () => false }), { ok: false, error: "not-installed" });
  } finally {
    await h.stop();
  }
});

test("herdr: seen() — after a turn has ended; follows the events, comes back after a lost connection", async () => {
  clearCache();
  const h = await fakeHerdr();
  let stop = null;
  try {
    const f = factsOf(table(), h);
    const s = { sessionId: SID, pid: 102, startSec: START };
    const t = h.terms[1];
    let changes = 0;
    assert.equal(seenOf(s, f), null, "nobody watches");
    stop = herdr.watch(f, () => changes++, { settleMs: 5, retryMs: 20 });
    await waitFor(() => changes === 1);
    assert.equal(seenOf(s, f), null, "no turn has ended here");
    const step = async (o, want) => {
      Object.assign(t, o);
      const n = changes;
      h.event("status", "t1");
      await waitFor(() => changes > n);
      assert.equal(seenOf(s, f), want, JSON.stringify(o));
    };
    await step({ turn: 1, status: { state: "done" } }, false);
    await step({ labels: { "herdr.seen": "1" } }, true);
    await step({ status: { state: "working" } }, null);
    await step({ turn: 2, status: { state: "done" } }, false);
    const lists = h.calls.length;
    h.event("title", "t1");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.calls.length, lists, "a spinner in the title is not news");
    h.drop();
    await waitFor(() => h.streams === 1 && seenOf(s, f) === false);
    stop();
    await waitFor(() => h.streams === 0);
    assert.equal(seenOf(s, f), null);
  } finally {
    stop?.();
    await h.stop();
  }
});

test("hub: sessions[].turn.seen comes and changes with Herdr's word, with an event; without a finished turn there is no field", async () => {
  clearCache();
  const h = await fakeHerdr();
  const home = tempHome("ah-herdr-hub-");
  const config = loadConfig({ env: { AGENTHUB_HOME: home, AGENTHUB_BUILTIN_PLUGINS: join(home, "none"), AGENTHUB_SERVICES: "actions,terminal,terminal-watch" } });
  Object.assign(h.terms[1], { turn: 1, status: { state: "done" } });
  const core = new Core({ config, peer: createPeer({ config, sys: sysOf(table()) }), terminalConnect: h.connect });
  try {
    await core.init();
    const reg = (turn) => core.sessions.register(SID, { pid: 102, source: "plugin:t", status: "idle", turn });
    const turn = () => core.sessionList()[0].turn;
    await reg(null);
    assert.equal(turn(), null);
    await reg({ finishedAt: "2026-12-31T10:00:00.000Z", lastMs: 5000 });
    await waitFor(() => turn().seen === false);
    let sent = null;
    core.bus.on("sessions", (e) => (sent = e.sessions[0].turn.seen));
    h.terms[1].labels = { "herdr.seen": "1" };
    h.event("labels", "t1");
    await waitFor(() => sent === true);
    assert.equal(core.sessionList()[0].terminalInfo.label, "Herdr");
  } finally {
    await core.stop();
    await h.stop();
    cleanup(home);
  }
});
