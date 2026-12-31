// cmux without the bridge: the hub asks cmux's socket whether it answers, and while it does runs the bridge's operations
// itself. The socket is a double, the cmux CLI is a function: the live cmux is never called.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, connect } from "node:net";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { BridgeChannel } from "../lib/services/actions.mjs";
import { realExec } from "../lib/terminals/_exec.mjs";
import { askCmux } from "../lib/terminals/_cmux.mjs";
import * as cmux from "../lib/terminals/cmux.mjs";
import { cleanup, onlyDarwin, tempHome, waitFor } from "./helpers.mjs";

const SURF = "C0FFEE00-1111-4111-8111-111111111111";
const WS = "DEADBEEF-2222-4222-8222-222222222222";
const SKIP = onlyDarwin("cmux");
const CLI = "/usr/bin/true"; // must exist; it is never started: the runner is a double
const DENIED = "ERROR: Access denied - only processes started inside cmux can connect\n";
const TARGET = { terminal: "cmux", tab: SURF, surfaceId: SURF, workspaceId: WS, bound: true };

// cmux's socket: every connection gets `says()` for its line
async function fakeSocket(path, says) {
  const srv = createServer((c) => {
    c.on("error", () => {});
    c.on("data", () => c.end(says()));
  });
  await new Promise((r) => srv.listen(path, r));
  return { close: () => new Promise((r) => srv.close(r)) };
}

// A channel with its context: exec — the cmux CLI double, (argv, opts) → {code, stdout}
function channelOf(home, exec, { sockets, more = {}, ...opts } = {}) {
  const log = { journal: [], events: [], runs: [] };
  const facts = {
    terminalConnect: (p) => connect(p),
    terminalExec: async (file, argv, o) => {
      log.runs.push({ file, argv, env: o.env, timeoutMs: o.timeoutMs });
      return { code: 0, stdout: "", timedOut: false, ...(await exec(argv, o)) };
    },
    get: (n) => (n === "bridge.channel" ? ch : null),
  };
  const ctx = { config: { paths: { home } }, facts, journal: { write: (e) => log.journal.push(e) }, emit: (e) => log.events.push(e), estop: () => log.paused === true };
  const ch = new BridgeChannel(ctx, { ...opts, cmux: { cli: CLI, sockets, askTimeoutMs: 300, ...more } });
  return { ch, facts, log };
}

test("askCmux: PONG — open, a refusal — closed, nobody listens or a test hub — off; only our own sockets are asked", { skip: SKIP }, async () => {
  const dir = tempHome("ah-cd-");
  const p = join(dir, "c.sock");
  const facts = { terminalConnect: (x) => connect(x) };
  let says = "PONG\n";
  const srv = await fakeSocket(p, () => says);
  try {
    assert.deepEqual(await askCmux(facts, { sockets: [join(dir, "none.sock"), p], cli: CLI }), { state: "open", socket: p });
    assert.deepEqual(await askCmux(facts, { sockets: [p], cli: join(dir, "cmux") }), { state: "no-cli" });
    says = DENIED;
    assert.deepEqual(await askCmux(facts, { sockets: [p] }), { state: "closed" });
    says = "ERROR: Authentication required. Send auth <password> first.\n";
    assert.deepEqual(await askCmux(facts, { sockets: [p] }), { state: "closed" });
    assert.deepEqual(await askCmux({}, { sockets: [p] }), { state: "off" }, "no connector: a test hub");
    assert.deepEqual(await askCmux(facts, { sockets: [dir] }), { state: "off" }, "not a socket");
  } finally {
    await srv.close();
    cleanup(dir);
  }
});

test("direct: the adapter works without the bridge — the same commands, sent to the socket that answered; journal and state say so", { skip: SKIP }, async () => {
  const dir = tempHome("ah-cd-");
  const p = join(dir, "c.sock");
  const srv = await fakeSocket(p, () => "PONG\n");
  const { ch, facts, log } = channelOf(dir, async () => ({}), { sockets: [p] });
  try {
    assert.deepEqual(cmux.available(facts), { error: "bridge-offline" });
    await ch.ask();
    assert.deepEqual(cmux.available(facts), { ok: true });
    assert.deepEqual([ch.status().online, ch.status().direct, ch.bridgeOnline()], [true, true, false]);
    assert.deepEqual(log.events, [{ type: "bridge.connected", pid: null, direct: true }]);
    await ch.ask();
    assert.equal(log.events.length, 1, "nothing new — no event");
    assert.equal((await cmux.focus(TARGET, facts)).ok, true);
    const env = { CMUX_SOCKET_PATH: p, CMUX_SURFACE_ID: undefined, CMUX_PANEL_ID: undefined, CMUX_TAB_ID: undefined };
    assert.deepEqual(log.runs.map((r) => [r.file, r.argv[0], r.env]), [[CLI, "select-workspace", env], [CLI, "focus-panel", env]]);
    const line = log.journal.find((e) => e.type === "bridge-op");
    assert.deepEqual([line.op, line.direct, line.ok, line.surfaceId], ["surface.focus", true, true, SURF]);
    // the allowlist is the bridge's
    assert.equal((await ch.call({ op: "send-key", key: "ctrl+c", surfaceId: SURF, workspaceId: WS })).error, "bad-key");
    assert.equal((await ch.call({ op: "run", command: "x" })).error, "bridge-op-unknown");
    // the pause
    log.paused = true;
    const n = log.runs.length;
    assert.equal((await cmux.sendKey(TARGET, "escape", facts)).error, "estop");
    assert.equal(log.runs.length, n);
  } finally {
    ch.close();
    await srv.close();
    cleanup(dir);
  }
});

test("direct: one operation at a time; one that waited too long, or was overtaken by the pause, is not run", { skip: SKIP }, async () => {
  const dir = tempHome("ah-cd-");
  const p = join(dir, "c.sock");
  const srv = await fakeSocket(p, () => "PONG\n");
  let release;
  const { ch, log } = channelOf(dir, () => new Promise((r) => (release = () => r({}))), { sockets: [p], pickupMs: 60, resultMs: 5000 });
  try {
    await ch.ask();
    const esc = { op: "send-key", key: "escape", surfaceId: SURF, workspaceId: WS };
    const first = ch.call(esc);
    const second = ch.call(esc);
    const third = ch.call(esc, { pickupMs: 5000 });
    await waitFor(() => release);
    assert.equal(log.runs.length, 1);
    await new Promise((r) => setTimeout(r, 90));
    log.paused = true;
    release();
    assert.equal((await first).ok, true);
    assert.equal((await second).ok, false);
    assert.equal((await third).error, "estop");
    assert.equal(log.runs.length, 1, "Esc pressed a minute later would interrupt another turn");
    log.paused = false;
    const fourth = ch.call(esc);
    const late = ch.call(esc);
    await waitFor(() => log.runs.length === 2);
    await new Promise((r) => setTimeout(r, 90));
    release();
    assert.equal((await fourth).ok, true);
    assert.equal((await late).error, "cmux-timeout");
    assert.equal(log.runs.length, 2);
  } finally {
    ch.close();
    await srv.close();
    cleanup(dir);
  }
});

test("direct: cmux quits or shuts the door — found out on the first failure; the bridge takes over when it is there", { skip: SKIP }, async () => {
  const dir = tempHome("ah-cd-");
  const p = join(dir, "c.sock");
  let says = "PONG\n";
  const srv = await fakeSocket(p, () => says);
  const { ch, facts, log } = channelOf(dir, async () => ({ code: 1 }), { sockets: [p] });
  const peer = { pid: 77, startSec: 1 };
  try {
    await ch.ask();
    says = DENIED;
    assert.equal((await cmux.focus(TARGET, facts)).error, "cmux-failed");
    await waitFor(() => !ch.direct);
    assert.deepEqual(log.events.at(-1), { type: "bridge.disconnected", pid: null, reason: "direct-off" });
    assert.equal((await cmux.focus(TARGET, facts)).error, "bridge-offline");
    // the bridge connects; then cmux opens again: no "disconnected" in between, and its leaving changes nothing
    assert.equal(ch.hello(peer, { version: "1.0.0" }).status, 200);
    says = "PONG\n";
    await ch.ask();
    assert.deepEqual([ch.status().direct, log.events.at(-1).direct], [true, true]);
    says = DENIED;
    await ch.ask();
    assert.deepEqual([ch.online(), ch.status().direct, log.events.at(-1)], [true, false, { type: "bridge.connected", pid: 77, direct: false }]);
    says = "PONG\n";
    await ch.ask();
    const n = log.events.length;
    assert.equal(ch.bye(peer).status, 200);
    assert.equal(log.events.length, n, "still online");
    assert.equal(ch.online(), true);
    rmSync(p, { force: true });
    await ch.ask();
    assert.equal(ch.online(), false);
  } finally {
    ch.close();
    await srv.close();
    cleanup(dir);
  }
});

// A screen with Claude Code's input field that keeps what is typed; every command takes `ms`
function fakeScreen(ms = 0) {
  let field = "";
  const rule = "─".repeat(20);
  return async (argv) => {
    await new Promise((r) => setTimeout(r, ms));
    if (argv[0] === "send") field += argv.at(-1);
    if (argv[0] === "send-key") field = "";
    return { stdout: `SCREEN-WORDS\n${rule}\n❯ ${field}\n${rule}\n` };
  };
}

test("direct: a line is typed and entered; neither it nor the screen gets into the journal and the events", { skip: SKIP }, async () => {
  const dir = tempHome("ah-cd-");
  const p = join(dir, "c.sock");
  const srv = await fakeSocket(p, () => "PONG\n");
  const { ch, facts, log } = channelOf(dir, fakeScreen(), { sockets: [p] });
  try {
    await ch.ask();
    assert.deepEqual(await cmux.sendText(TARGET, "/effort high", facts), { ok: true });
    assert.deepEqual(log.runs.map((r) => r.argv[0]).filter((a) => a !== "read-screen"), ["send", "send-key"]);
    const all = JSON.stringify([log.journal, log.events]);
    assert.ok(log.journal.some((e) => e.op === "send-text" && e.ok));
    assert.ok(!/effort high|SCREEN-WORDS/.test(all), all);
  } finally {
    ch.close();
    await srv.close();
    cleanup(dir);
  }
});

test("direct: Enter only while the caller still waits — not past enterBy, no command past the deadline", { skip: SKIP }, async () => {
  const dir = tempHome("ah-cd-");
  const p = join(dir, "c.sock");
  const srv = await fakeSocket(p, () => "PONG\n");
  const run = async (ms, opts) => {
    const { ch, facts, log } = channelOf(dir, fakeScreen(ms), { sockets: [p], ...opts });
    try {
      await ch.ask();
      const t0 = Date.now();
      const r = await cmux.sendText(TARGET, "/effort high", facts);
      return { r, log, took: Date.now() - t0, keys: log.runs.filter((x) => x.argv[0] === "send-key").length };
    } finally {
      ch.close();
    }
  };
  try {
    // read 150, type 150, look 250 + 150 → 700 ms: past enterBy (500), before the end of the wait (1000)
    const late = await run(150, { pickupMs: 100, resultMs: 900 });
    assert.deepEqual([late.r.ok, late.keys], [false, 0]);
    // commands of 400 ms: the third one would start after the end of the wait
    const over = await run(400, { pickupMs: 100, resultMs: 600 });
    assert.deepEqual([over.r.error, over.keys], ["cmux-timeout", 0]);
    assert.ok(over.log.runs.every((x) => x.timeoutMs <= 700), "a command gets no more time than is left");
    assert.ok(over.log.runs.at(-1).timeoutMs < 400);
  } finally {
    await srv.close();
    cleanup(dir);
  }
});

test("direct: PONG but no command line tool — not a way to run anything: the bridge works on", { skip: SKIP }, async () => {
  const dir = tempHome("ah-cd-");
  const p = join(dir, "c.sock");
  const srv = await fakeSocket(p, () => "PONG\n");
  const { ch } = channelOf(dir, async () => ({}), { sockets: [p], more: { cli: join(dir, "cmux") } });
  try {
    await ch.ask();
    assert.equal(ch.online(), false);
    ch.hello({ pid: 77, startSec: 1 }, { version: "1.0.0" });
    await ch.ask();
    assert.deepEqual([ch.online(), ch.status().direct], [true, false]);
  } finally {
    ch.close();
    await srv.close();
    cleanup(dir);
  }
});

test("direct: a busy cmux is asked once more before it counts as gone", { skip: SKIP }, async () => {
  const dir = tempHome("ah-cd-");
  const p = join(dir, "c.sock");
  let mute = false;
  const srv = createServer((c) => {
    c.on("error", () => {});
    c.on("data", () => mute || c.end("PONG\n"));
  });
  await new Promise((r) => srv.listen(p, r));
  const { ch, log } = channelOf(dir, async () => ({}), { sockets: [p], more: { askTimeoutMs: 60 } });
  try {
    await ch.ask();
    mute = true;
    await ch.ask();
    assert.equal(ch.online(), true);
    mute = false;
    await waitFor(() => ch.slow === false);
    assert.deepEqual([ch.online(), log.events.length], [true, 1]);
    mute = true;
    await ch.ask();
    await waitFor(() => !ch.online());
    assert.equal(log.events.at(-1).reason, "direct-off");
  } finally {
    ch.close();
    srv.close();
    cleanup(dir);
  }
});

test("direct and the bridge never work at the same time while the way changes", { skip: SKIP }, async () => {
  const dir = tempHome("ah-cd-");
  const p = join(dir, "c.sock");
  let says = DENIED;
  const srv = await fakeSocket(p, () => says);
  let release;
  const { ch, log } = channelOf(dir, () => new Promise((r) => (release = () => r({}))), { sockets: [p] });
  const peer = { pid: 77, startSec: 1 };
  const esc = { op: "send-key", key: "escape", surfaceId: SURF, workspaceId: WS };
  const tick = () => new Promise((r) => setTimeout(r, 30));
  try {
    ch.hello(peer, { version: "1.0.0" });
    const byBridge = ch.call(esc);
    const { body } = await ch.next(peer, 0);
    says = "PONG\n";
    await ch.ask();
    const direct = ch.call(esc);
    await tick();
    assert.equal(log.runs.length, 0, "the bridge is still at it");
    ch.result(peer, body.op.id, { ok: true, code: 0 });
    assert.equal((await byBridge).ok, true);
    await waitFor(() => release);
    // and the other way round
    says = DENIED;
    await ch.ask();
    const again = ch.call(esc);
    await tick();
    assert.equal(await ch.next(peer, 0), null, "nothing for the bridge while the hub runs its own");
    release();
    assert.equal((await direct).ok, true);
    await tick();
    const next = await ch.next(peer, 0);
    ch.result(peer, next.body.op.id, { ok: true, code: 0 });
    assert.equal((await again).ok, true);
    assert.equal(log.runs.length, 1);
  } finally {
    ch.close();
    await srv.close();
    cleanup(dir);
  }
});

test("realExec: too much output is not a timeout; undefined takes a variable away", { skip: SKIP }, async () => {
  const big = await realExec("/bin/sh", ["-c", "yes | head -c 2000000"]);
  assert.deepEqual([big.tooLarge, big.timedOut], [true, false]);
  assert.equal((await realExec("/bin/sh", ["-c", "sleep 5"], { timeoutMs: 50 })).timedOut, true);
  const env = await realExec("/bin/sh", ["-c", 'echo "$A|${HOME-none}"'], { env: { A: "1", HOME: undefined } });
  assert.equal(env.stdout.trim(), "1|none");
});
