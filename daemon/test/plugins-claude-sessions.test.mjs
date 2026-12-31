// The claude-sessions plugin (streamable): agents as the source of truth, sessions/*.json hints, binding to a cmux tab,
// liveness via kill -0 + procStart with a time zone correction, "died mid-turn", corruption → unknown + source-broken.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fsMod from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseOutput, splitFrames } from "../lib/output.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DIR = join(REPO, "plugins/claude-sessions");
const FILE = join(DIR, "claude-sessions.mjs");
const FIX = join(DIR, "fixtures");
const C = await import(FILE);

const SID = {
  busy: "11111111-1111-4111-8111-111111111111",
  wait: "22222222-2222-4222-8222-222222222222",
  idle: "33333333-3333-4333-8333-333333333333",
  deadCmux: "44444444-4444-4444-8444-444444444444",
  shell: "66666666-6666-4666-8666-666666666666",
  reused: "77777777-7777-4777-8777-777777777777",
};

function sleeper() {
  const p = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  return p;
}

async function deadPid() {
  const p = spawn("/usr/bin/true", [], { stdio: "ignore" });
  await new Promise((r) => p.on("exit", r));
  return p.pid;
}

// `ps -o lstart` with TZ=UTC — this is how Claude Code writes procStart
function lstartUtc(pid) {
  return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { env: { TZ: "UTC", LC_ALL: "C", PATH: "/usr/bin:/bin" }, encoding: "utf8" }).trim();
}

function fill(text, vars) {
  return text.replace(/\{\{(\w+)\}\}/g, (_, k) => (k in vars ? String(vars[k]) : `{{${k}}}`));
}

async function world() {
  const root = mkdtempSync(join(tmpdir(), "ah-cs-"));
  const home = join(root, "home");
  const bin = join(root, "bin");
  mkdirSync(join(home, ".claude/sessions"), { recursive: true });
  mkdirSync(join(home, ".cmuxterm"), { recursive: true });
  mkdirSync(bin);
  const procs = { busy: sleeper(), wait: sleeper(), idle: sleeper(), shell: sleeper(), reused: sleeper() };
  await new Promise((r) => setTimeout(r, 100));
  const vars = {
    HOME: home,
    PID_BUSY: procs.busy.pid,
    PID_WAIT: procs.wait.pid,
    PID_IDLE: procs.idle.pid,
    PID_DEAD: await deadPid(),
    START_BUSY: C.parseLstartUtc(lstartUtc(procs.busy.pid)),
    NOW_SEC: Math.floor(Date.now() / 1000),
  };
  const w = {
    root,
    home,
    bin,
    vars,
    procs,
    setAgents(text) {
      writeFileSync(join(root, "agents.out"), text);
      writeFileSync(join(bin, "claude"), `#!/bin/sh\n[ "$1 $2" = "agents --json" ] || exit 64\ncat '${join(root, "agents.out")}'\n`);
      chmodSync(join(bin, "claude"), 0o755);
    },
    agentsFixture(filter = () => true) {
      const list = JSON.parse(fill(readFileSync(join(FIX, "agents.json"), "utf8"), vars)).filter(filter);
      return JSON.stringify(list);
    },
    hint(pid, { sid, status = "idle", name = "hint", procStart, updated = Date.now() }) {
      const t = fill(readFileSync(join(FIX, "session.template.json"), "utf8"), {
        ...vars,
        PID: pid,
        SID: sid,
        DIR: name,
        NAME: name,
        STATUS: status,
        PROCSTART: procStart ?? lstartUtc(pid),
        UPDATED: updated,
      });
      writeFileSync(join(home, ".claude/sessions", `${pid}.json`), t);
    },
    stop() {
      for (const p of Object.values(procs)) p.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    },
  };
  writeFileSync(join(home, ".cmuxterm/claude-hook-sessions.json"), fill(readFileSync(join(FIX, "cmux.template.json"), "utf8"), vars));
  // a key next to the session file: the plugin doesn't open it (mode 000 — opening would fail)
  writeFileSync(join(home, ".claude/sessions", `${procs.busy.pid}.0123abcd.key`), "synthetic");
  chmodSync(join(home, ".claude/sessions", `${procs.busy.pid}.0123abcd.key`), 0o000);
  w.setAgents(w.agentsFixture());
  return w;
}

// Run streamable the way the core does: stdin open, frames separated by `~~~`.
function startPlugin(w, extraEnv = {}) {
  const child = spawn(process.execPath, [FILE], {
    env: { HOME: w.home, PATH: "/usr/bin:/bin", AGENTHUB_TEST_BIN_DIR: w.bin, AGENTHUB_TEST_POLL_MS: "150", ...extraEnv },
    stdio: ["pipe", "pipe", "inherit"],
  });
  let buf = "";
  const waiters = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    buf += d;
    for (const wt of [...waiters]) wt();
  });
  return {
    child,
    send(obj) {
      child.stdin.write(JSON.stringify(obj) + "\n");
    },
    // the next frame satisfying the condition
    frame(pred = () => true, timeoutMs = 8000) {
      return new Promise((resolveFrame, reject) => {
        const timer = setTimeout(() => reject(new Error(`no frame; output:\n${buf}`)), timeoutMs);
        const check = () => {
          let idx;
          while ((idx = buf.indexOf("\n~~~\n")) >= 0) {
            const text = buf.slice(0, idx);
            buf = buf.slice(idx + 5);
            if (pred(text)) {
              clearTimeout(timer);
              waiters.splice(waiters.indexOf(check), 1);
              resolveFrame({ text, parsed: parseOutput(text) });
              return;
            }
          }
        };
        waiters.push(check);
        check();
      });
    },
    async stop() {
      child.stdin.end();
      await new Promise((r) => (child.exitCode !== null ? r() : child.on("exit", r)));
    },
  };
}

const byTitle = (items, re) => items.find((i) => re.test(i.title));

test("claude-sessions: frame — waiting ones on top, session parameters for the core, cmux tab, died per cmux", async () => {
  const w = await world();
  const p = startPlugin(w);
  try {
    const { parsed, text } = await p.frame();
    assert.deepEqual(parsed.warnings, [], text);
    assert.equal(parsed.status, "wait");
    // the working sessions are still counted next to the waiting one
    assert.match(parsed.header[0].title, /^1 сессия ждёт вас( · \d+ в работе)?$/);
    assert.match(parsed.header[0].params.tile, /^1 ждёт( · \d+ раб\.)?$/);
    // the waiting one is first among sessions; a foreign "| bash=evil" in the name didn't become a parameter
    const sessions = parsed.body.filter((i) => i.params.session);
    assert.equal(sessions[0].params.session, SID.wait);
    // a folder inside home is "~/…", not a truncated "/Projects/…"
    assert.equal(sessions[0].params.sessionCwd, "~/Projects/Beta");
    assert.equal(sessions[0].params.pid, String(w.vars.PID_WAIT));
    assert.equal(sessions[0].params.sessionStatus, "waiting");
    assert.equal(sessions[0].params.waitingFor, "permission prompt");
    assert.equal(sessions[0].params.sessionName, "beta ¦ bash=evil");
    assert.equal(sessions[0].event, `waiting:${SID.wait}`);
    assert.equal(sessions[0].status, "wait");
    assert.ok(!("bash" in sessions[0].params));
    const busy = sessions.find((s) => s.params.session === SID.busy);
    assert.equal(busy.params.surfaceId, "AAAAAAAA-0000-4000-8000-000000000001");
    assert.equal(busy.params.workspaceId, "BBBBBBBB-0000-4000-8000-000000000001");
    assert.match(busy.title, /^alpha-refactor — работает$/);
    // offers to the core: switch to the tab, interrupt the turn (busy only), stop — arguments are only the id
    const effects = parsed.body.map((i) => i.effect).filter(Boolean);
    assert.ok(effects.includes(`cmux.focus AAAAAAAA-0000-4000-8000-000000000001 workspaceId=BBBBBBBB-0000-4000-8000-000000000001`), effects.join("\n"));
    if (/^[0-9a-f-]{36}$/i.test(SID.busy)) {
      assert.ok(effects.includes(`session.interrupt ${SID.busy}`));
      assert.ok(effects.includes(`session.stop ${SID.busy}`));
      assert.ok(!effects.includes(`session.interrupt ${SID.idle}`), "only a running turn can be interrupted");
    }
    // a terminal session the cmux file doesn't list (its entry expired, or another terminal): no "not in a cmux tab" mark,
    // and the tab is left to the core — session.focus by the session id
    const idle = sessions.find((s) => s.params.session === SID.idle);
    assert.match(idle.title, /^gamma — свободна$/);
    assert.ok(!idle.params.surfaceId);
    assert.ok(effects.includes(`session.focus ${SID.idle}`), effects.join("\n"));
    assert.ok(!effects.includes(`session.focus ${SID.busy}`), "a session with a tab in the cmux file keeps cmux.focus");
    // cmux: running + dead pid + fresh record → died mid-turn; no session= (there's no signature there)
    const died = byTitle(parsed.body, /оборвалась посреди работы/);
    assert.equal(died.event, `died:${SID.deadCmux}`);
    assert.ok(!died.params.session);
    assert.ok(parsed.events.includes(`waiting:${SID.wait}`));
    // text from cmux (lastBody etc.) doesn't get into the output
    assert.doesNotMatch(text, /синтетика|synthetic\.jsonl/);
  } finally {
    await p.stop();
    w.stop();
  }
});

test("claude-sessions: hints — status shell, pid reused (procStart mismatch), one-hour zone shift", async () => {
  const w = await world();
  // a live session only in the file, status "shell", procStart shifted by exactly an hour — the same second in another zone
  const real = C.parseLstartUtc(lstartUtc(w.procs.shell.pid));
  const shifted = new Date((real + 3600) * 1000).toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) (\S+) GMT$/, (_, d, dd, mon, y, t) => `${d} ${mon} ${String(Number(dd)).padStart(2)} ${t} ${y}`);
  w.hint(w.procs.shell.pid, { sid: SID.shell, status: "shell", name: "shelly", procStart: shifted });
  // a live pid, but the start time is off by 37 minutes — it's another process
  const other = new Date((C.parseLstartUtc(lstartUtc(w.procs.reused.pid)) - 37 * 60) * 1000).toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) (\S+) GMT$/, (_, d, dd, mon, y, t) => `${d} ${mon} ${String(Number(dd)).padStart(2)} ${t} ${y}`);
  w.hint(w.procs.reused.pid, { sid: SID.reused, status: "busy", name: "reused", procStart: other });
  const p = startPlugin(w);
  try {
    const { parsed, text } = await p.frame();
    const shell = parsed.body.find((i) => i.params.session === SID.shell);
    assert.ok(shell, text);
    assert.match(shell.title, /^shelly — shell$/);
    assert.ok(!shell.params.sessionStatus, "shell is not a registry status");
    assert.ok(!parsed.body.some((i) => i.params.session === SID.reused), "a reused pid is not a session");
    // busy per the file and not alive → died mid-turn (fresh record)
    const died = parsed.body.find((i) => i.event === `died:${SID.reused}`);
    assert.match(died.title, /номер процесса занят другим/);
  } finally {
    await p.stop();
    w.stop();
  }
});

test(`claude-sessions: a busy session vanished and the process died → "died mid-turn"; refresh from stdin`, async () => {
  const w = await world();
  const p = startPlugin(w, { AGENTHUB_TEST_POLL_MS: "60000" });
  try {
    await p.frame();
    w.procs.busy.kill("SIGKILL");
    await new Promise((r) => w.procs.busy.on("exit", r));
    w.setAgents(w.agentsFixture((a) => a.sessionId !== SID.busy));
    p.send({ type: "fileChanged", path: join(w.home, ".claude/sessions/x.json") });
    const { parsed } = await p.frame((t) => t.includes(`died:${SID.busy}`));
    const died = parsed.body.find((i) => i.event === `died:${SID.busy}`);
    assert.match(died.title, /^alpha-refactor — оборвалась посреди работы \(процесс завершился\)$/);
    assert.equal(parsed.status, "wait");
    // the session came back with the same id (resume) — the "died" record is cleared
    w.setAgents(JSON.stringify([{ pid: w.vars.PID_IDLE, cwd: "/x", kind: "interactive", startedAt: 1, sessionId: SID.busy, name: "alpha-refactor", status: "idle" }]));
    p.send({ type: "refresh", reason: "Manual" });
    const back = await p.frame((t) => !t.includes(`died:${SID.busy}`));
    assert.ok(back.parsed.body.some((i) => i.params.session === SID.busy));
  } finally {
    await p.stop();
    w.stop();
  }
});

test("claude-sessions: corrupted agents output → unknown + source-broken; no claude — files only", async () => {
  const w = await world();
  rmSync(join(w.home, ".cmuxterm/claude-hook-sessions.json")); // without the one that died per cmux: its wait would have masked unknown
  w.setAgents('{"sessions": []}');
  w.hint(w.procs.idle.pid, { sid: SID.idle, status: "idle", name: "gamma-file" });
  const p = startPlugin(w);
  try {
    const { parsed, text } = await p.frame();
    assert.equal(parsed.status, "unknown");
    assert.ok(parsed.events.includes("source-broken"));
    assert.match(text, /claude agents --json: не массив/);
    assert.ok(parsed.body.some((i) => i.params.session === SID.idle));
    assert.match(text, /Данные из файла сессии/);
    // an unknown status in a record is also form corruption
    w.setAgents(JSON.stringify([{ pid: w.vars.PID_IDLE, sessionId: SID.idle, status: "thinking", name: "g" }]));
    p.send({ type: "refresh" });
    const f2 = await p.frame((t) => t.includes("thinking"));
    assert.equal(f2.parsed.status, "unknown");
    assert.ok(f2.parsed.events.includes("source-broken"));
  } finally {
    await p.stop();
    w.stop();
  }
  const w2 = await world();
  rmSync(join(w2.bin, "claude"));
  rmSync(join(w2.home, ".cmuxterm/claude-hook-sessions.json"));
  const p2 = startPlugin(w2, { PATH: "/nonexistent" });
  try {
    const { parsed, text } = await p2.frame();
    assert.equal(parsed.status, "unknown");
    // claude not found — the header says exactly that (no advice to update Claude Code), not repeated in the line below
    assert.equal(parsed.header[0].title, "Не найден claude — нужен Claude Code");
    assert.ok(parsed.events.includes("source-broken"));
    assert.doesNotMatch(text, /обновите/);
    assert.equal(text.split("Не найден claude").length, 2, "the reason appears once");
    assert.match(text, /только файлы/);
  } finally {
    await p2.stop();
    w2.stop();
  }
});

test("claude-sessions: closed stdin — the plugin exits", async () => {
  const w = await world();
  const p = startPlugin(w);
  try {
    await p.frame();
    const t0 = Date.now();
    await p.stop();
    assert.ok(Date.now() - t0 < 3000);
    assert.equal(p.child.exitCode, 0);
  } finally {
    w.stop();
  }
});

test("claude-sessions: pure functions — start time, zones, source parsing", () => {
  assert.equal(C.parseLstartUtc("Thu Oct 22 20:46:52 2026"), Date.UTC(2026, 9, 22, 20, 46, 52) / 1000);
  assert.equal(C.parseLstartUtc("Mon Nov  9 01:02:03 2026"), Date.UTC(2026, 10, 9, 1, 2, 3) / 1000);
  assert.equal(C.parseLstartUtc("вчера"), null);
  assert.equal(C.sameStart(1000, 1001), true);
  assert.equal(C.sameStart(1000 + 3600, 1000), true);
  assert.equal(C.sameStart(1000 + 2 * 3600 + 1, 1000), true);
  assert.equal(C.sameStart(1000 + 37 * 60, 1000), false);
  assert.equal(C.sameStart(1000 + 20 * 3600, 1000), false);
  assert.equal(C.sameStart(null, 1000), null);
  const m = C.parsePsStarts("  123 Thu Oct 22 20:46:52 2026\n  45 Mon Nov  9 01:02:03 2026\n");
  assert.equal(m.get(45), Date.UTC(2026, 10, 9, 1, 2, 3) / 1000);
  assert.equal(C.parseAgents("[]").ok, true);
  assert.equal(C.parseAgents("{}").ok, false);
  assert.deepEqual(C.parseAgents('[{"pid":"1"}]').problems, ["agents:bad-record"]);
  assert.equal(C.problemText("agents:bad-record"), "claude agents --json: запись без pid/sessionId/status");
  assert.equal(C.problemText("agents:bad-status:thinking", "en"), 'claude agents --json: unknown status "thinking"');
  assert.equal(C.problemText("agents:failed:timeout", "en"), "claude agents --json: no answer within 5 s");
  assert.equal(C.parseCmux('{"sessions":[]}').ok, false);
  assert.equal(C.parseCmux('{"version":1,"sessions":{}}').ok, true);
  // "died" per file: only a fresh record; a repeat after the expiry doesn't resurrect it
  const mem = C.newMemory();
  const hint = { pid: 9, sessionId: SID.reused, status: "busy", statusUpdatedAt: 1_000_000, procStart: null };
  const base = { agents: { ok: true, sessions: [], problems: [] }, hints: { hints: new Map([[9, hint]]), problems: [] }, cmux: null, alive: new Map([[9, { alive: false, reason: "нет процесса" }]]), mem };
  assert.equal(C.merge({ ...base, nowMs: 1_000_000 + 1000 }).died.length, 1);
  assert.equal(C.merge({ ...base, nowMs: 1_000_000 + 31 * 60_000 }).died.length, 0);
  assert.equal(C.merge({ ...base, nowMs: 1_000_000 + 32 * 60_000 }).died.length, 0);
  const old = C.merge({ ...base, mem: C.newMemory(), nowMs: 1_000_000 + 3 * 3_600_000 });
  assert.equal(old.died.length, 0, "an old trace after a reboot is not a mid-turn death");
});

test(`memory survives a plugin restart (language change): an expired "cut off" doesn't resurface, waiting isn't reset`, () => {
  const dir = mkdtempSync(join(tmpdir(), "ah-mem-"));
  try {
    const path = join(dir, "memory.json");
    const sid = "11111111-2222-3333-4444-555555555555";
    const wsid = "22222222-2222-3333-4444-555555555555";
    const t0 = Date.parse("2026-11-05T10:00:00Z");
    const hint = { sessionId: sid, pid: 999999, status: "busy", statusUpdatedAt: t0 - 60_000, name: "demo", cwd: "/tmp/demo" };
    const waiting = { sessionId: wsid, pid: 4242, status: "waiting", waitingFor: "permission", name: "w", cwd: "/tmp/w" };
    const input = (now, mem) => ({
      agents: { ok: true, sessions: [waiting] },
      hints: { hints: new Map([[hint.pid, hint]]) },
      cmux: null,
      alive: new Map([[hint.pid, { alive: false, reason: "gone" }]]),
      mem,
      nowMs: now,
    });
    const mem = C.newMemory();
    assert.deepEqual(C.merge(input(t0, mem)).died.map((d) => d.sessionId), [sid]);
    const since = mem.waitingSince.get(wsid);
    assert.deepEqual(C.merge(input(t0 + 31 * 60_000, mem)).died, [], "expired — gone");
    assert.equal(C.saveMemory(path, mem), true);
    assert.equal(C.saveMemory(path, mem), false, "without changes the file isn't rewritten");
    assert.equal(statSyncMode(path), 0o600);
    const back = C.loadMemory(path); // a new plugin process
    assert.deepEqual(C.merge(input(t0 + 32 * 60_000, back)).died, [], "one cleared long ago doesn't resurface");
    assert.equal(back.waitingSince.get(wsid), since, "the waiting time is preserved");
    writeFileSync(path, "{мусор");
    assert.equal(C.loadMemory(path).died.size, 0, "a broken file — clean memory");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function statSyncMode(p) {
  return execFileSync("/usr/bin/stat", ["-f", "%Lp", p]).toString().trim() === "600" ? 0o600 : -1;
}

// Effort of the last turn: only metadata fields of the transcript tail (synthetic), cached by (size, mtime).
test("claude-sessions: effort from the transcript tail — perTurnEffort beats effort, API errors and traps in text don't count, ultracode via attachment", () => {
  const text = readFileSync(join(FIX, "transcript.synthetic.jsonl"), "utf8");
  assert.deepEqual(C.effortFromTail(text, { fromStart: true }), { effort: "xhigh", ultracode: true, at: "2026-11-05T10:01:09.000Z" });
  // exit from ultracode later than entry
  const exit = text + JSON.stringify({ type: "attachment", attachment: { type: "ultra_effort_exit" } }) + "\n";
  assert.equal(C.effortFromTail(exit, { fromStart: true }).ultracode, false);
  // api-request later than the reply — its output_config.effort
  const req = text + JSON.stringify({ type: "api-request", params: { output_config: { effort: "max" }, messages: [{ role: "user", content: "СИНТЕТИКА" }] } }) + "\n";
  assert.equal(C.effortFromTail(req, { fromStart: true }).effort, "max");
  // an unknown level and an empty tail — null
  assert.deepEqual(C.effortFromTail(JSON.stringify({ type: "assistant", effort: "ultra" }), { fromStart: true }), { effort: null, ultracode: null, at: null });
  assert.deepEqual(C.effortFromTail(""), { effort: null, ultracode: null, at: null });
  // the tail doesn't start at the file start: the first (cut) line isn't parsed
  const cut = '"perTurnEffort":"max"}\n' + JSON.stringify({ type: "assistant", effort: "low" }) + "\n";
  assert.equal(C.effortFromTail(cut).effort, "low");
  assert.equal(C.projectSlug("/Users/a/src/agent-hub"), "-Users-a-src-agent-hub");
});

test("claude-sessions: readTail — no more than the limit from the end; attachEffort — folder by cwd or by search, cache by (size, mtime)", () => {
  const root = mkdtempSync(join(tmpdir(), "ah-eff-"));
  try {
    const big = join(root, "big.jsonl");
    writeFileSync(big, "x".repeat(10_000) + "\n" + JSON.stringify({ type: "assistant", effort: "high" }) + "\n");
    const t = C.readTail(big, 200);
    assert.ok(t.text.length <= 200);
    assert.equal(t.fromStart, false);
    assert.equal(C.effortFromTail(t.text).effort, "high");
    const home = join(root, "home");
    const sid1 = "11111111-1111-4111-8111-111111111111";
    const sid2 = "22222222-2222-4222-8222-222222222222";
    const cwd = "/Users/x/Projects/Alpha";
    mkdirSync(join(home, ".claude/projects", C.projectSlug(cwd)), { recursive: true });
    mkdirSync(join(home, ".claude/projects/-elsewhere"), { recursive: true });
    const f1 = join(home, ".claude/projects", C.projectSlug(cwd), `${sid1}.jsonl`);
    writeFileSync(f1, readFileSync(join(FIX, "transcript.synthetic.jsonl")));
    fsMod.utimesSync(f1, 1_700_000_000, 1_700_000_000);
    writeFileSync(join(home, ".claude/projects/-elsewhere", `${sid2}.jsonl`), JSON.stringify({ type: "assistant", effort: "low" }) + "\n");
    const cache = C.newEffortCache();
    const list = [{ sessionId: sid1, cwd }, { sessionId: sid2, cwd: "/nowhere" }, { sessionId: "not-a-uuid" }];
    C.attachEffort(list, { home, cache, nowMs: 1 });
    assert.equal(list[0].effort, "xhigh");
    assert.equal(list[0].ultracode, true);
    assert.equal(list[1].effort, "low");
    assert.equal(list[2].effort, undefined);
    // same size and mtime — the file isn't re-read (contents replaced with the same size and time)
    const same = readFileSync(f1, "utf8").replace('"perTurnEffort":"xhigh"', '"perTurnEffort":"max__"');
    writeFileSync(f1, same);
    fsMod.utimesSync(f1, 1_700_000_000, 1_700_000_000);
    const again = [{ sessionId: sid1, cwd }];
    C.attachEffort(again, { home, cache, nowMs: 2 });
    assert.equal(again[0].effort, "xhigh", "cache by (size, mtime)");
    // the file grew — re-read
    writeFileSync(f1, readFileSync(join(FIX, "transcript.synthetic.jsonl"), "utf8") + JSON.stringify({ type: "assistant", perTurnEffort: "medium" }) + "\n");
    C.attachEffort(again, { home, cache, nowMs: 3 });
    assert.equal(again[0].effort, "medium");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("claude-sessions: the last turn decides effort, no fallback to earlier ones; a huge line after a turn; ultracode survives the mark leaving the tail", () => {
  const A = (o) => JSON.stringify({ type: "assistant", ...o }) + "\n";
  // last assistant without effort — no level (not high from the previous turn); unknown — also none
  assert.equal(C.effortFromTail(A({ effort: "high" }) + A({}), { fromStart: true }).effort, null);
  assert.equal(C.effortFromTail(A({ effort: "low" }) + A({ effort: "auto" }), { fromStart: true }).effort, null);
  // an API error and a sidechain turn don't decide
  assert.equal(C.effortFromTail(A({ effort: "low" }) + A({ effort: "max", isApiErrorMessage: true }) + A({ effort: "max", isSidechain: true }), { fromStart: true }).effort, "low");
  const root = mkdtempSync(join(tmpdir(), "ah-eff2-"));
  try {
    const home = join(root, "home");
    const sid = "33333333-3333-4333-8333-333333333333";
    const cwd = "/Users/x/Projects/Beta";
    const dir = join(home, ".claude/projects", C.projectSlug(cwd));
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `${sid}.jsonl`);
    const filler = (kb) => {
      let out = "";
      for (let i = 0; i < kb; i++) out += JSON.stringify({ type: "user", message: { content: "x".repeat(1000) } }) + "\n";
      return out;
    };
    // an xhigh turn followed by one 600 KB tool_result line (fresh cache, file not seen before) — the level is still there
    writeFileSync(f, A({ perTurnEffort: "xhigh" }) + JSON.stringify({ type: "user", message: { content: "y".repeat(600 * 1024) } }) + "\n");
    const list = [{ sessionId: sid, cwd }];
    C.attachEffort(list, { home, cache: C.newEffortCache(), nowMs: 1 });
    assert.equal(list[0].effort, "xhigh", "a huge line after the turn");
    // ultracode: entry mark, max turn; then ~560 KB of regular turns without marks
    writeFileSync(f, JSON.stringify({ type: "attachment", attachment: { type: "ultra_effort_enter" } }) + "\n" + A({ effort: "max" }));
    const cache = C.newEffortCache();
    const s1 = [{ sessionId: sid, cwd }];
    C.attachEffort(s1, { home, cache, nowMs: 2 });
    assert.equal(s1[0].ultracode, true);
    fsMod.appendFileSync(f, filler(560) + A({ effort: "max" }));
    const s2 = [{ sessionId: sid, cwd }];
    C.attachEffort(s2, { home, cache, nowMs: 3 });
    assert.equal(s2[0].effort, "max");
    assert.equal(s2[0].ultracode, true, "the mark moved beyond 512 KB, ultracode wasn't turned off");
    // exit from ultracode in the appended part — off; a new turn without effort — no level
    fsMod.appendFileSync(f, JSON.stringify({ type: "attachment", attachment: { type: "ultra_effort_exit" } }) + "\n" + A({}));
    const s3 = [{ sessionId: sid, cwd }];
    C.attachEffort(s3, { home, cache, nowMs: 4 });
    assert.equal(s3[0].ultracode, false);
    assert.equal(s3[0].effort, null);
    // only user records appended — the previous level and state stay
    fsMod.appendFileSync(f, A({ effort: "medium" }));
    C.attachEffort(s3, { home, cache, nowMs: 5 });
    fsMod.appendFileSync(f, filler(3));
    const s4 = [{ sessionId: sid, cwd }];
    C.attachEffort(s4, { home, cache, nowMs: 6 });
    assert.equal(s4[0].effort, "medium");
    assert.equal(s4[0].ultracode, false);
    // the file was rewritten shorter — no carry-over
    writeFileSync(f, A({ effort: "low" }));
    const s5 = [{ sessionId: sid, cwd }];
    C.attachEffort(s5, { home, cache, nowMs: 7 });
    assert.equal(s5[0].effort, "low");
    assert.equal(s5[0].ultracode, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(`claude-sessions: the frame has sessionEffort/sessionUltracode on the session and the "by last turn" line; no conversation text`, async () => {
  const w = await world();
  const dir = join(w.home, ".claude/projects", C.projectSlug(join(w.home, "Projects/Alpha")));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${SID.busy}.jsonl`), readFileSync(join(FIX, "transcript.synthetic.jsonl")));
  const p = startPlugin(w);
  try {
    const { parsed, text } = await p.frame((t) => t.includes("sessionEffort="));
    assert.deepEqual(parsed.warnings, [], text);
    const busy = parsed.body.find((i) => i.params.session === SID.busy);
    assert.equal(busy.params.sessionEffort, "xhigh");
    assert.equal(busy.params.sessionUltracode, "true");
    assert.match(text, /--Effort: xhigh · ⚡ultracode \(по последнему ходу\)/);
    const idle = parsed.body.find((i) => i.params.session === SID.idle);
    assert.equal(idle.params.sessionEffort, undefined);
    assert.doesNotMatch(text, /СИНТЕТИКА/);
  } finally {
    await p.stop();
    w.stop();
  }
});

test("claude-sessions (contract 3): model and sources in the frame — sessionModel, sessionModelSource, sessionEffortSource, sessionAt; /model and /effort commands beat the turn", async () => {
  const w = await world();
  const dir = join(w.home, ".claude/projects", C.projectSlug(join(w.home, "Projects/Alpha")));
  mkdirSync(dir, { recursive: true });
  const rec = (o) => JSON.stringify(o);
  writeFileSync(
    join(dir, `${SID.busy}.jsonl`),
    [
      rec({ type: "user", timestamp: "2026-11-05T10:00:00.000Z", message: { role: "user", content: "СИНТЕТИКА: вопрос" } }),
      rec({ type: "assistant", timestamp: "2026-11-05T10:00:05.000Z", effort: "high", message: { model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: "СИНТЕТИКА: ответ" }] } }),
      rec({ type: "user", timestamp: "2026-11-05T10:02:00.000Z", message: { role: "user", content: "<local-command-stdout>Set effort level to max (this session only): СИНТЕТИКА</local-command-stdout>" } }),
      "",
    ].join("\n"),
  );
  const p = startPlugin(w);
  try {
    const { parsed, text } = await p.frame((t) => t.includes("sessionModel="));
    assert.deepEqual(parsed.warnings, [], text);
    const busy = parsed.body.find((i) => i.params.session === SID.busy);
    assert.equal(busy.params.sessionModel, "claude-opus-5-5");
    assert.equal(busy.params.sessionModelSource, "turn");
    assert.equal(busy.params.sessionEffort, "max");
    assert.equal(busy.params.sessionEffortSource, "command");
    assert.equal(busy.params.sessionAt, "2026-11-05T10:02:00.000Z", "the time is that of the freshest model and effort record");
    assert.match(text, /--Модель: claude-opus-5-5\n/);
    assert.match(text, /--Effort: max \(по команде \/effort\)/);
    assert.doesNotMatch(text, /СИНТЕТИКА/);
  } finally {
    await p.stop();
    w.stop();
  }
});

const RU_RE = /[А-Яа-яЁё]/;

test("claude-sessions: in English the corruption details are in English; the header reason depends on the failure kind", () => {
  const frame = (problems, lang, extra = {}) => parseOutput(C.render({ sessions: [], died: [], problems, agentsOk: false, ...extra }, Date.now(), lang));
  // an unknown output shape — advice to update Claude Code; details in the hub language
  let f = frame(["agents:not-array", "hints:bad-file"], "en");
  assert.equal(f.header[0].title, "Can't read the session list — update Claude Code");
  assert.ok(f.events.includes("source-broken"));
  const detail = f.body.find((i) => /^Details:/.test(i.title));
  assert.equal(detail.title, "Details: claude agents --json: not an array; ~/.claude/sessions: a file without pid/sessionId");
  for (const i of [...f.header, ...f.body]) assert.doesNotMatch(i.title, RU_RE, i.title);
  // didn't answer (timeout) — no advice to update
  f = frame(["agents:failed:timeout"], "ru");
  assert.equal(f.header[0].title, "claude agents --json не ответил — список сессий не прочитан");
  assert.match(f.body.map((i) => i.title).join("\n"), /нет ответа за 5 с/);
  // no claude, in English
  f = frame(["claude:not-found"], "en");
  assert.equal(f.header[0].title, "claude not found — Claude Code is needed");
  // no claude: the header is short (it's also the reason in the "Safe to shut down" card, without paths that break there
  // across lines), and the details don't repeat it — where we looked and what to do
  f = frame(["claude:not-found"], "ru");
  assert.equal(f.header[0].title, "Не найден claude — нужен Claude Code");
  assert.doesNotMatch(f.header[0].title, /\//);
  const why = f.body.find((i) => /^Подробности:/.test(i.title));
  assert.equal(why?.title, "Подробности: хаб ищет claude в ~/.local/bin, /opt/homebrew/bin и /usr/local/bin — поставьте Claude Code или положите ссылку на claude в одну из этих папок");
  // sessions exist (from files) but claude doesn't: the corruption line and the details under it use different words
  const waitingByFile = { sessionId: SID.idle, pid: 9, status: "waiting", name: "ES", source: "file" };
  const text = C.render({ sessions: [waitingByFile], died: [], problems: ["claude:not-found"], agentsOk: false }, Date.now(), "ru");
  assert.match(text, /\nНе найден claude — нужен Claude Code \|.*\n--Подробности: хаб ищет claude в/);
  assert.equal(text.match(/не найден/gi).length, 1, "\"не найден\" appears once");
  // sessions exist, only the files are broken — the header is about sessions, the corruption line below with details
  const idle = { sessionId: SID.idle, pid: 9, status: "idle", name: "g", cwd: "/x" };
  f = frame(["cmux:no-sessions"], "en", { sessions: [idle], agentsOk: true });
  assert.equal(f.header[0].title, "All idle");
  const line = f.body.find((i) => i.event === "source-broken");
  assert.equal(line.title, "Some session data can't be read");
  assert.match(C.render({ sessions: [idle], died: [], problems: ["cmux:no-sessions"], agentsOk: true }, Date.now(), "en"), /--Details: cmux claude-hook-sessions\.json: no sessions/);
});

test(`claude-sessions: the waiting tile is inflected; sessionCwd — "~" only for folders inside home`, () => {
  const w = (n) => Array.from({ length: n }, (_, i) => ({ sessionId: `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, "0")}`, pid: 100 + i, status: "waiting", name: `s${i}` }));
  const tile = (n, lang = "ru") => parseOutput(C.render({ sessions: w(n), died: [], problems: [], agentsOk: true }, Date.now(), lang)).header[0].params.tile;
  assert.equal(tile(1), "1 ждёт");
  assert.equal(tile(2), "2 ждут");
  assert.equal(tile(5), "5 ждут");
  assert.equal(tile(11), "11 ждут");
  assert.equal(tile(21), "21 ждёт");
  assert.equal(tile(1, "en"), "1 waiting");
  assert.equal(C.homeShort("/Users/k/Projects/Alpha", "/Users/k"), "~/Projects/Alpha");
  assert.equal(C.homeShort("/Users/k", "/Users/k"), "~");
  assert.equal(C.homeShort("/Users/k2/x", "/Users/k"), "/Users/k2/x");
  assert.equal(C.homeShort("/opt/x", "/Users/k/"), "/opt/x");
  // in the session line "~" isn't stripped by value parsing
  const s = { sessionId: SID.idle, pid: 9, status: "idle", name: "-~name", cwd: `${process.env.HOME}/Projects/Alpha` };
  const f = parseOutput(C.render({ sessions: [s], died: [], problems: [], agentsOk: true }, Date.now(), "ru"));
  const item = f.body.find((i) => i.params.session === SID.idle);
  assert.equal(item.params.sessionCwd, "~/Projects/Alpha");
  assert.equal(item.params.sessionName, "-~name");
});

test(`claude-sessions: a normal exit (session file removed), claude -p and old memory are not "cut off"; a crashed one (file stayed) is cut off`, () => {
  const sid = "12121212-1212-4121-8121-121212121212";
  const t0 = Date.parse("2026-11-05T10:00:00Z");
  const hint = (o = {}) => ({ pid: 77, sessionId: sid, status: "busy", statusUpdatedAt: t0, procStart: null, name: "n", cwd: "/x", entrypoint: "cli", ...o });
  const busy = { sessionId: sid, pid: 77, status: "busy", name: "n", cwd: "/x", kind: "interactive" };
  const step = (mem, { agents = [], hints = [], now = t0, alive = false }) =>
    C.merge({ agents: { ok: true, sessions: agents, problems: [] }, hints: { hints: new Map(hints.map((h) => [h.pid, h])), problems: [] }, cmux: null, alive: new Map([[77, { alive, reason: "gone" }]]), mem, nowMs: now });
  // 1. busy (file exists) → the process exited and removed the file itself: a normal exit (claude -p reply, "End session", exit)
  let mem = C.newMemory();
  step(mem, { agents: [busy], hints: [hint()], alive: true });
  assert.equal(mem.lastBusy.get(sid).hadFile, true);
  assert.deepEqual(step(mem, { now: t0 + 2000 }).died, [], "file removed — normal exit");
  // a cmux "running" record after a normal exit (the tab didn't update in time) doesn't raise "cut off" either
  mem = C.newMemory();
  step(mem, { agents: [busy], hints: [hint()], alive: true });
  const cmux = { ok: true, bySession: new Map([[sid, { pid: 77, pidStartSeconds: null, surfaceId: null, workspaceId: null, lifecycle: "running", updatedAt: t0 / 1000 }]]) };
  assert.deepEqual(C.merge({ agents: { ok: true, sessions: [], problems: [] }, hints: { hints: new Map(), problems: [] }, cmux, alive: new Map([[77, { alive: false, reason: "gone" }]]), mem, nowMs: t0 + 2000 }).died, []);
  // 2. busy → the process crashed, the file stayed (the file status is no longer busy) → cut off
  mem = C.newMemory();
  step(mem, { agents: [busy], hints: [hint()], alive: true });
  assert.deepEqual(step(mem, { hints: [hint({ status: "idle" })], now: t0 + 2000 }).died.map((d) => d.sessionId), [sid]);
  // 3. claude -p (entrypoint sdk-cli): even with a leftover busy file — not "cut off"; the line says background, without "End"
  mem = C.newMemory();
  const m1 = step(mem, { agents: [busy], hints: [hint({ entrypoint: "sdk-cli" })], alive: true });
  const text = C.render({ ...m1, problems: [] }, t0, "ru");
  assert.match(text, /фоновая \(claude -p\)/);
  assert.doesNotMatch(text, /session\.stop|session\.interrupt/);
  assert.deepEqual(step(mem, { hints: [hint({ entrypoint: "sdk-cli" })], now: t0 + 2000 }).died, []);
  // 4. no session file at all (old Claude Code) — still "cut off"
  mem = C.newMemory();
  step(mem, { agents: [busy], alive: true });
  assert.equal(step(mem, { now: t0 + 2000 }).died.length, 1);
  // 5. memory restored after a long hub downtime: "busy" was seen 3 h ago — an old trace
  const dir = mkdtempSync(join(tmpdir(), "ah-mem2-"));
  try {
    const path = join(dir, "memory.json");
    mem = C.newMemory();
    step(mem, { agents: [busy], alive: true }); // no file — otherwise it would be filtered out as a normal exit
    C.saveMemory(path, mem);
    assert.equal(step(C.loadMemory(path), { now: t0 + 3 * 3_600_000 }).died.length, 0, "an old trace after downtime");
    assert.equal(step(C.loadMemory(path), { now: t0 + 5 * 60_000 }).died.length, 1, "a short restart — the death is visible");
    // memory before 0.3.1 (no seenAt): "seen" is the file write time
    const j = JSON.parse(readFileSync(path, "utf8"));
    for (const [, v] of j.lastBusy) delete v.seenAt;
    writeFileSync(path, JSON.stringify(j));
    fsMod.utimesSync(path, t0 / 1000, t0 / 1000);
    assert.equal(step(C.loadMemory(path), { now: t0 + 3 * 3_600_000 }).died.length, 0);
    assert.equal(step(C.loadMemory(path), { now: t0 + 60_000 }).died.length, 1);
    // seenAt is written with minute precision: a busy session doesn't rewrite the file on every poll
    mem = C.loadMemory(path);
    step(mem, { agents: [busy], alive: true, now: t0 + 10 * 60_000 });
    assert.equal(C.saveMemory(path, mem), true);
    step(mem, { agents: [busy], alive: true, now: t0 + 10 * 60_000 + 2000 });
    assert.equal(C.saveMemory(path, mem), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claude-sessions: the effort cache survives a restart — ⚡ultracode doesn't vanish when the mark is more than 2 MB from the end", () => {
  const root = mkdtempSync(join(tmpdir(), "ah-eff3-"));
  try {
    const home = join(root, "home");
    const sid = "34343434-3434-4343-8343-343434343434";
    const cwd = "/Users/x/Projects/Delta";
    const dir = join(home, ".claude/projects", C.projectSlug(cwd));
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `${sid}.jsonl`);
    const A = (o) => JSON.stringify({ type: "assistant", ...o }) + "\n";
    const filler = (kb) => {
      let out = "";
      for (let i = 0; i < kb; i++) out += JSON.stringify({ type: "user", message: { content: "x".repeat(1000) } }) + "\n";
      return out;
    };
    writeFileSync(f, JSON.stringify({ type: "attachment", attachment: { type: "ultra_effort_enter" } }) + "\n" + A({ effort: "max" }));
    const cache = C.newEffortCache();
    const s1 = [{ sessionId: sid, cwd }];
    C.attachEffort(s1, { home, cache, nowMs: 1 });
    assert.equal(s1[0].ultracode, true);
    // ~1.5 MB appended, then a turn — within the process ultracode carries over
    fsMod.appendFileSync(f, filler(1500) + A({ effort: "xhigh" }));
    C.attachEffort([{ sessionId: sid, cwd }], { home, cache, nowMs: 2 });
    const path = join(root, "effort.json");
    assert.equal(C.saveEffortCache(path, cache), true);
    assert.equal(C.saveEffortCache(path, cache), false, "the result didn't change — the file isn't rewritten");
    assert.equal(statSyncMode(path), 0o600);
    assert.doesNotMatch(readFileSync(path, "utf8"), /xxxx/, "the cache holds no transcript text");
    // another 1.5 MB (the mark is now more than 2 MB from the end) — and a plugin restart
    fsMod.appendFileSync(f, filler(1500) + A({ effort: "high" }));
    const cold = [{ sessionId: sid, cwd }];
    C.attachEffort(cold, { home, cache: C.newEffortCache(), nowMs: 3 });
    assert.equal(cold[0].ultracode, null, "without a saved cache the mark is lost (as before)");
    const back = [{ sessionId: sid, cwd }];
    C.attachEffort(back, { home, cache: C.loadEffortCache(path), nowMs: 3 });
    assert.equal(back[0].effort, "high");
    assert.equal(back[0].ultracode, true, "after a restart ultracode comes from the saved cache");
    writeFileSync(path, "{мусор");
    assert.equal(C.loadEffortCache(path).results.size, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("claude-sessions: header counts working sessions next to the waiting ones", () => {
  const s = (status, i) => ({ status, sessionId: `0000000${i}-0000-4000-8000-000000000000`, pid: 100 + i, name: `demo-${i}`, cwd: "/tmp" });
  const sessions = [s("waiting", 1), s("busy", 2), s("busy", 3), s("idle", 4)];
  const en = parseOutput(C.render({ sessions, died: [], problems: [], agentsOk: true }, Date.now(), "en"));
  assert.equal(en.header[0].title, "1 session needs you · 2 working");
  assert.equal(en.header[0].params.tile, "1 wait · 2 run");
  const ru = parseOutput(C.render({ sessions: [s("waiting", 1), s("idle", 2)], died: [], problems: [], agentsOk: true }, Date.now(), "ru"));
  assert.equal(ru.header[0].title, "1 сессия ждёт вас");
});

test("claude-sessions: a session the cmux file doesn't list — session.focus by its id and no \"not in a cmux tab\" mark; a background run keeps the mark and gets no button", () => {
  const SURFACE = "AAAAAAAA-0000-4000-8000-000000000001";
  const WORKSPACE = "BBBBBBBB-0000-4000-8000-000000000001";
  const s = (i, extra = {}) => ({ status: "idle", sessionId: `0000000${i}-0000-4000-8000-000000000000`, pid: 100 + i, name: `demo-${i}`, cwd: "/tmp", kind: "interactive", ...extra });
  const listed = s(1, { surfaceId: SURFACE, workspaceId: WORKSPACE, lifecycle: "idle" });
  const expired = s(2, { status: "busy" }); // idle in its cmux tab for more than 7 days: cmux dropped the entry
  const fileOnly = s(3, { kind: undefined, source: "file" });
  const background = s(4, { entrypoint: "sdk-cli" });
  const otherKind = s(5, { kind: "sdk-ts" });
  const cli = s(6, { entrypoint: "cli" }); // started from a terminal, per its own session file
  const panel = s(7, { entrypoint: "claude-vscode", status: "busy" }); // an editor's own panel: no terminal tab
  for (const lang of ["ru", "en"]) {
    const f = parseOutput(C.render({ sessions: [listed, expired, fileOnly, background, otherKind, cli, panel], died: [], problems: [], agentsOk: true }, Date.now(), lang));
    assert.deepEqual(f.warnings, []);
    const row = (x) => f.body.find((i) => i.params.session === x.sessionId);
    const effects = f.body.map((i) => i.effect).filter(Boolean);
    const mark = lang === "ru" ? "не во вкладке cmux" : "not in a cmux tab";
    // listed in the cmux file — as before: the tab id from the file
    assert.ok(effects.includes(`cmux.focus ${SURFACE} workspaceId=${WORKSPACE}`));
    assert.ok(!effects.includes(`session.focus ${listed.sessionId}`));
    assert.ok(!row(listed).title.includes(mark));
    // not listed: the core finds the tab by the session id; interrupt and stop as for any terminal session
    for (const x of [expired, fileOnly, cli]) {
      assert.ok(effects.includes(`session.focus ${x.sessionId}`), `${lang}: ${effects.join("\n")}`);
      assert.ok(!row(x).title.includes(mark), row(x).title);
      assert.ok(!row(x).params.surfaceId);
      assert.ok(effects.includes(`session.stop ${x.sessionId}`));
    }
    assert.ok(effects.includes(`session.interrupt ${expired.sessionId}`));
    assert.ok(!effects.some((e) => e.startsWith("cmux.focus") && e.includes(expired.sessionId)));
    // background runs (claude -p, the SDK) have no tab: the mark stays, no button
    for (const x of [background, otherKind]) {
      assert.ok(row(x).title.includes(mark), row(x).title);
      assert.ok(!effects.some((e) => e.endsWith(x.sessionId)), `no offers for ${x.name}`);
    }
    // a session that says itself it was not started from a terminal (entrypoint is known and is not "cli"): the mark stays
    // and there is no "Go to tab" that could only be refused; it is still a session a human drives — interrupt and stop
    assert.ok(row(panel).title.includes(mark), row(panel).title);
    assert.ok(!effects.includes(`session.focus ${panel.sessionId}`));
    assert.ok(effects.includes(`session.interrupt ${panel.sessionId}`));
    assert.ok(effects.includes(`session.stop ${panel.sessionId}`));
  }
  // the plugin declares the effect it offers (the core drops an offer of an undeclared primitive)
  const head = readFileSync(FILE, "utf8").split("\n").slice(0, 40).join("\n");
  assert.match(head, /<agenthub\.effects>cmux\.focus,session\.focus,session\.interrupt,session\.stop<\/agenthub\.effects>/);
});

// ---------- the turn (0.6.0) ----------

const MIN = 60_000;
const T0 = Date.parse("2026-12-29T10:00:00.000Z");
const ts = (ms) => new Date(ms).toISOString();
const asst = (ms, extra = {}) => JSON.stringify({ type: "assistant", timestamp: ts(ms), effort: "high", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "PRIVATE" }] }, ...extra });
const user = (ms, content, extra = {}) => JSON.stringify({ type: "user", timestamp: ts(ms), message: { role: "user", content }, ...extra });
const RESET = Date.parse("2026-12-29T15:00:00.000Z");
const limitRec = (ms, extra = {}) => asst(ms, { isApiErrorMessage: true, error: "rate_limit", apiError: "usage_limit_reached", quotaLimits: { status: "rejected", resetsAt: RESET / 1000, rateLimitType: "five_hour" }, ...extra });
const notice = (ms, content) => JSON.stringify({ type: "system", subtype: "informational", timestamp: ts(ms), content });
const AUTO_ON = "Usage limit reached · set to continue automatically at 5am";
const AUTO_OFF = "Automatic continue was turned off · this task will not resume on its own";
const tail = (...lines) => {
  const { end, limitUntil, limitAuto } = C.scanTail(lines.join("\n") + "\n", { fromStart: true });
  return { end, limitUntil, limitAuto };
};

test("claude-sessions: how the turn ended — an answer, an API error, Esc, a limit with and without automatic continue", () => {
  const ok = { end: "ok", limitUntil: null, limitAuto: null };
  assert.deepEqual(tail(user(T0, "do it"), asst(T0 + 1)), ok);
  assert.deepEqual(tail(asst(T0), asst(T0 + 1, { isApiErrorMessage: true, error: "server_error", apiError: "connection_failed" })), { ...ok, end: "error" });
  assert.deepEqual(tail(asst(T0), user(T0 + 1, [{ type: "text", text: "[Request interrupted by user]" }])), { ...ok, end: "interrupted" });
  // text of a tool result that looks like one is not an interruption
  assert.deepEqual(tail(asst(T0), user(T0 + 1, [{ type: "tool_result", content: "[Request interrupted by user]" }])), ok);
  // a limit: Claude Code's own notice says whether it continues by itself; none — not known
  assert.deepEqual(tail(asst(T0), limitRec(T0 + 1), notice(T0 + 2, AUTO_ON)), { end: "limit", limitUntil: RESET, limitAuto: true });
  assert.deepEqual(tail(asst(T0), limitRec(T0 + 1), notice(T0 + 2, AUTO_ON), notice(T0 + 3, AUTO_OFF)), { end: "limit", limitUntil: RESET, limitAuto: false });
  assert.deepEqual(tail(asst(T0), limitRec(T0 + 1)), { end: "limit", limitUntil: RESET, limitAuto: null });
  // hit again right after another prompt: the second record has no notice of its own, the first one still holds
  assert.deepEqual(tail(asst(T0), limitRec(T0 + 1), notice(T0 + 2, AUTO_ON), user(T0 + 3, "again"), limitRec(T0 + 4)), { end: "limit", limitUntil: RESET, limitAuto: true });
  // …but not across an answer: that notice was about an earlier limit
  assert.deepEqual(tail(limitRec(T0), notice(T0 + 1, AUTO_ON), asst(T0 + 2), limitRec(T0 + 3)), { end: "limit", limitUntil: RESET, limitAuto: null });
  // a model's own limit has no reset time
  assert.deepEqual(tail(asst(T0), limitRec(T0 + 1, { apiError: "model_requires_usage_credits", quotaLimits: undefined })), { end: "limit", limitUntil: null, limitAuto: null });
  // over: it went on, the human wrote, another model was picked; /usage changes nothing; a subagent's limit is not the session's
  assert.deepEqual(tail(limitRec(T0), notice(T0 + 1, AUTO_ON), notice(T0 + 2, "Usage limit reset · Continuing automatically")), ok);
  assert.deepEqual(tail(limitRec(T0), user(T0 + 1, "go on")), ok);
  assert.deepEqual(tail(limitRec(T0), user(T0 + 1, "<local-command-stdout>Set model to `Opus 5.5`</local-command-stdout>")), ok);
  assert.equal(tail(limitRec(T0), user(T0 + 1, "<local-command-caveat>x"), user(T0 + 1, "<command-name>/usage</command-name>"), user(T0 + 1, "<bash-input>ls</bash-input>"), user(T0 + 1, "<bash-stdout>x</bash-stdout>"), user(T0 + 1, "<local-command-stdout>Limits</local-command-stdout>")).end, "limit");
  assert.deepEqual(tail(asst(T0), limitRec(T0 + 1, { isSidechain: true })), ok);
});

test("claude-sessions: the turn's end survives appended pieces and a plugin restart; an older cache is re-read", () => {
  const root = mkdtempSync(join(tmpdir(), "ah-cs-"));
  try {
    const dir = join(root, ".claude/projects", C.projectSlug("/x/p"));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${SID.idle}.jsonl`);
    const pad = JSON.stringify({ type: "progress", data: "x".repeat(80 * 1024) });
    const read = (cache) => C.attachEffort([{ sessionId: SID.idle, cwd: "/x/p" }], { home: root, cache, nowMs: T0 })[0];
    writeFileSync(file, [asst(T0), limitRec(T0 + 1), pad].join("\n") + "\n");
    const cache = C.newEffortCache();
    assert.deepEqual(read(cache).limit, { at: T0 + 1, until: RESET, auto: null });
    // the notice came in a piece that no longer holds the record (64 KB overlap)
    fsMod.appendFileSync(file, notice(T0 + 2, AUTO_ON) + "\n");
    assert.deepEqual(read(cache).limit, { at: T0 + 1, until: RESET, auto: true });
    fsMod.appendFileSync(file, pad + "\n" + limitRec(T0 + 3) + "\n");
    assert.deepEqual(read(cache).limit, { at: T0 + 3, until: RESET, auto: true }, "hit again without a notice of its own");
    C.saveEffortCache(join(root, "effort.json"), cache);
    assert.ok(!readFileSync(join(root, "effort.json"), "utf8").includes("PRIVATE"));
    const again = C.loadEffortCache(join(root, "effort.json"));
    assert.deepEqual(read(again).limit, { at: T0 + 3, until: RESET, auto: true });
    // version 2 had no turn end: sizes are reset, the tail is read once more
    // (the version is still 2: the previous release reads this file after a rollback)
    const j = JSON.parse(readFileSync(join(root, "effort.json"), "utf8"));
    assert.equal(j.version, 2);
    for (const [, v] of j.results) for (const k of ["cwd", "end", "limitAt", "limitUntil", "limitAuto"]) delete v.r[k];
    writeFileSync(join(root, "effort.json"), JSON.stringify(j));
    assert.equal(read(C.loadEffortCache(join(root, "effort.json"))).end, "limit");
    fsMod.appendFileSync(file, user(T0 + 4, "go on") + "\n");
    const s = read(again);
    assert.equal(s.limit, undefined);
    assert.equal(s.end, "ok");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// One session through a sequence of polls: [ms from T0, fields, subagents' last write]
function follow(steps, mem = C.newMemory()) {
  let s;
  for (const [at, fields, sub = 0] of steps) {
    s = { sessionId: SID.busy, pid: 1, name: "alpha", kind: "interactive", entrypoint: "cli", transcript: "/t.jsonl", ...fields };
    C.trackTurns([s], mem, T0 + at, { subagents: () => sub });
  }
  return { s, mem };
}
// busy polls every 30 s (a longer gap means the Mac slept), writing to the transcript all along
const work = (from, to, fields = {}) => Array.from({ length: (to - from) / 30_000 + 1 }, (_, i) => [from + i * 30_000, { status: "busy", writtenAt: T0 + from + i * 30_000, ...fields }]);

test("claude-sessions: a turn that ended is finished at once, with the time it worked; a long one is announced once it settled; an interrupted one is neither", () => {
  const idle = (at, extra = {}, sub) => [at, { status: "idle", ...extra }, sub];
  const told = (s) => [s.finishedAt, s.turnMs, s.outcome, s.justFinished];
  const run = work(0, 12 * MIN);
  const done = follow([...run, idle(12 * MIN + 5000)]);
  assert.deepEqual(told(done.s), [T0 + 12 * MIN + 5000, 12 * MIN + 5000, null, false], "no notification yet: Claude Code may go on by itself");
  C.trackTurns([(done.s = { ...done.s, status: "idle" })], done.mem, T0 + 12 * MIN + 30_000, { subagents: () => 0 });
  assert.deepEqual(told(done.s), [T0 + 12 * MIN + 5000, 12 * MIN + 5000, null, true]);
  // stays on the row, the event only for half an hour; a new turn clears it; 12 hours later it is gone
  assert.equal(follow([[60 * MIN, { status: "idle" }]], done.mem).s.justFinished, false);
  assert.equal(follow([[61 * MIN, { status: "busy" }], idle(61 * MIN + 5000), idle(62 * MIN)], done.mem).s.turnMs, 5000);
  // short: the hub is told (its terminal may know that nobody has looked yet), but it is not announced
  const short = follow([...work(0, 9 * MIN), idle(9 * MIN + 5000), idle(10 * MIN)]).s;
  assert.deepEqual([short.finishedAt, short.justFinished], [T0 + 9 * MIN + 5000, false]);
  const row = parseOutput(C.render({ sessions: [{ ...short, kind: "interactive", name: "a" }], died: [], problems: [], agentsOk: true }, T0 + 10 * MIN, "en")).body.find((i) => i.params.session);
  assert.deepEqual([row.title, row.event ?? null, row.params.sessionTurnMs], ["a — idle", null, String(9 * MIN + 5000)]);
  // a pause shorter than the settling time is the same turn
  assert.equal(follow([...work(0, 6 * MIN), idle(6 * MIN + 5000), ...work(6 * MIN + 10_000, 12 * MIN + 10_000), idle(12 * MIN + 20_000), idle(13 * MIN)]).s.turnMs, 12 * MIN + 20_000);
  const on = follow([...work(0, 11 * MIN), idle(11 * MIN + 5000), [11 * MIN + 10_000, { status: "busy" }]]).s;
  assert.deepEqual([on.finishedAt, on.turnAt], [undefined, T0], "it went on: not finished after all");
  // Esc — the human is at the keyboard; also when its record is read a poll later than the status
  assert.equal(follow([...run, idle(12 * MIN + 5000, { end: "interrupted" }), idle(13 * MIN, { end: "interrupted" })]).s.finishedAt, undefined);
  assert.equal(follow([...run, idle(12 * MIN + 5000), idle(12 * MIN + 7000, { end: "interrupted" })]).s.finishedAt, undefined);
  // an API error counts after a minute and is told apart
  const err = follow([...work(0, 2 * MIN), idle(2 * MIN + 5000, { end: "error" }), idle(3 * MIN, { end: "error" })]).s;
  assert.deepEqual([err.finishedAt, err.outcome], [T0 + 2 * MIN + 5000, "error"]);
  // a background agent or workflow keeps the session "busy" until it stops; that its file has just been written says nothing
  const bg = follow([...run, idle(12 * MIN + 5000, {}, T0 + 12 * MIN + 4000)]).s;
  assert.deepEqual([bg.background, bg.finishedAt], [undefined, T0 + 12 * MIN + 5000]);
  // claude -p has its own runner
  assert.equal(follow([...work(0, 12 * MIN, { entrypoint: "sdk-cli" }), idle(13 * MIN, { entrypoint: "sdk-cli" }), idle(14 * MIN, { entrypoint: "sdk-cli" })]).s.finishedAt, undefined);
});

test("claude-sessions: how the turn ended is taken from the transcript, which lags behind the status — Esc and an early error never look like an answer", () => {
  const root = mkdtempSync(join(tmpdir(), "ah-cs-"));
  try {
    const dir = join(root, ".claude/projects", C.projectSlug("/x/p"));
    mkdirSync(dir, { recursive: true });
    const line = (type, content, extra = {}, top = {}) => JSON.stringify({ type, timestamp: new Date(T0).toISOString(), message: { role: type, content, ...extra }, ...top }) + "\n";
    const call = line("user", "go") + line("assistant", [{ type: "tool_use", id: "t", name: "Bash", input: {} }], { stop_reason: "tool_use" });
    const result = line("user", [{ type: "tool_result", tool_use_id: "t", content: "x" }]);
    // [what is there when the status turns idle, what comes after it] → finishedAt at the first poll, a poll later, and one more
    const run = (sid, before, after) => {
      const file = join(dir, `${sid}.jsonl`);
      const cache = C.newEffortCache();
      const mem = C.newMemory();
      const poll = (ms, status) => {
        const s = { sessionId: sid, pid: 1, name: "a", cwd: "/x/p", kind: "interactive", entrypoint: "cli", status, statusUpdatedAt: T0 + (status === "idle" ? 30_000 : 0) };
        C.attachEffort([s], { home: root, cache, nowMs: T0 + ms });
        C.trackTurns([s], mem, T0 + ms);
        return s.finishedAt ?? null;
      };
      writeFileSync(file, before);
      poll(0, "busy");
      const first = poll(30_500, "idle");
      if (after) fsMod.appendFileSync(file, after);
      return [first, poll(32_500, "idle"), poll(34_500, "idle")];
    };
    const answer = line("assistant", [{ type: "text", text: "done" }], { stop_reason: "end_turn" });
    const end = T0 + 30_000;
    assert.deepEqual(run(SID.idle, call + result + answer), [end, end, end]);
    assert.deepEqual(run(SID.busy, call + result, answer), [null, end, end]);
    assert.deepEqual(run(SID.reused, call + result, line("user", [{ type: "text", text: "[Request interrupted by user]" }])), [null, null, null], "Esc");
    assert.deepEqual(run(SID.wait, call + result, line("assistant", [{ type: "text", text: "API Error" }], {}, { isApiErrorMessage: true })), [null, null, null], "an error within the first minute");
    assert.deepEqual(run("99999999-1111-4111-8111-111111111111", line("user", "go")), [null, null, null], "Esc before the first word: Claude Code takes the prompt back and writes nothing");
    assert.deepEqual(run("99999999-2222-4222-8222-222222222222", line("user", "Summary", {}, { isCompactSummary: true })), [end, end, end], "/compact");
    assert.deepEqual(run("99999999-3333-4333-8333-333333333333", line("assistant", [{ type: "text", text: "done" }])), [end, end, end], "an answer without a stop reason");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("claude-sessions: the Mac sleeps right after a turn — its time stays, the notification comes after waking up", () => {
  const idle = (at, updated) => [at, { status: "idle", statusUpdatedAt: T0 + updated }];
  const end = 40 * MIN + 1000;
  const woke = 8 * 60 * MIN;
  const seen = follow([...work(0, 40 * MIN), idle(end + 1000, end), idle(woke, end)]).s;
  assert.deepEqual([seen.turnMs, seen.finishedAt, seen.justFinished], [end, T0 + end, false], "too old for a notification after 8 hours");
  const nap = follow([...work(0, 15 * MIN), idle(15 * MIN + 2000, 15 * MIN + 1000), idle(25 * MIN, 15 * MIN + 1000)]).s;
  assert.deepEqual([nap.turnMs, nap.justFinished], [15 * MIN + 1000, true]);
  // the end itself was not seen before the sleep: exact to a poll (here the second after the last one is lost)
  const unseen = follow([...work(0, 40 * MIN), idle(woke, end), idle(woke + 2000, end)]).s;
  assert.deepEqual([unseen.turnMs, unseen.finishedAt], [40 * MIN, T0 + end]);
});

test("claude-sessions: a question right after the end of a turn takes \"finished\" back", () => {
  const { s } = follow([...work(0, 12 * MIN), [12 * MIN + 2000, { status: "idle" }], [12 * MIN + 8000, { status: "waiting", waitingSince: T0 + 12 * MIN + 7000 }]]);
  assert.deepEqual([s.finishedAt, s.turnAt], [undefined, T0]);
});

test("claude-sessions: one session open in two tabs — each process has its own turn", () => {
  const mem = C.newMemory();
  let pair;
  const at = (ms, status) => {
    const S = (pid, o) => ({ sessionId: SID.busy, pid, kind: "interactive", entrypoint: "cli", end: null, ...o });
    pair = [S(1, { status: "idle" }), S(2, { status, writtenAt: T0 + ms, waitingSince: T0 + 12 * MIN })];
    C.trackTurns(pair, mem, T0 + ms, { subagents: () => 0 });
  };
  for (let t = 0; t <= 19 * MIN; t += 30_000) at(t, t > 12 * MIN && t < 17 * MIN ? "waiting" : "busy");
  assert.equal(pair[1].turnAt, T0 + 5 * MIN);
  at(19 * MIN + 5000, "idle");
  at(20 * MIN, "idle");
  assert.deepEqual([pair[0].finishedAt, pair[1].turnMs, pair[1].justFinished], [undefined, 14 * MIN + 5000, true]);
});

test("claude-sessions: time spent waiting for the human is not work", () => {
  const { s, mem } = follow([...work(0, 5 * MIN), [5 * MIN + 1000, { status: "waiting", waitingSince: T0 + 5 * MIN }], [6 * MIN, { status: "waiting", waitingSince: T0 + 5 * MIN }]]);
  assert.equal(s.turnAt, T0);
  const back = follow([...Array.from({ length: 100 }, (_, i) => [6 * MIN + i * 30_000, { status: "waiting", waitingSince: T0 + 5 * MIN }]), [55 * MIN + 30_000, { status: "busy" }]], mem).s;
  assert.equal(back.turnAt, T0 + 50 * MIN + 30_000, "5 minutes of work so far");
  assert.equal(follow([[57 * MIN, { status: "idle" }], [57 * MIN + 30_000, { status: "idle" }]], mem).s.turnMs, 5 * MIN, "49 minutes of waiting are not in it");
});

test("claude-sessions: silent — working, but nothing written for 15 minutes; subagents, sleep and a limit are not silence", () => {
  const quiet = (from, to, extra = {}, sub = 0) => Array.from({ length: (to - from) / 30_000 + 1 }, (_, i) => [from + i * 30_000, { status: "busy", writtenAt: T0 + MIN, ...extra }, sub]);
  assert.equal(follow(quiet(0, 15 * MIN)).s.silentSince, undefined);
  assert.equal(follow(quiet(0, 17 * MIN)).s.silentSince, T0 + MIN);
  assert.equal(follow(quiet(0, 17 * MIN, {}, T0 + 10 * MIN)).s.silentSince, undefined, "a subagent wrote 7 minutes ago");
  assert.equal(follow(quiet(0, 17 * MIN, { transcript: undefined })).s.silentSince, undefined, "no transcript found — not known");
  assert.equal(follow(quiet(0, 17 * MIN, { limit: { at: T0 + MIN, until: RESET, auto: true } })).s.silentSince, undefined);
  // the Mac slept for an hour: counted anew from waking up
  const { mem } = follow(quiet(0, 5 * MIN));
  assert.equal(follow([[65 * MIN, { status: "busy", writtenAt: T0 + MIN }]], mem).s.silentSince, undefined);
  assert.equal(follow(quiet(65 * MIN + 30_000, 81 * MIN), mem).s.silentSince, T0 + 65 * MIN);
});

test("claude-sessions: on a limit — until the reset, then \"stands still\"; one set to continue gets ten more minutes; forgotten after 12 hours", () => {
  const at = (ms, auto, until = RESET) => follow([[ms - T0, { status: "idle", limit: { at: T0, until, auto } }]]).s;
  assert.equal(at(RESET - MIN, null).limitState, "on");
  assert.equal(at(RESET + MIN, null).limitState, "over");
  assert.equal(at(RESET + MIN, true).limitState, "on");
  // …from the reset, or from the Mac waking up after it (the first look is a wake-up)
  const polls = (from, to, step = 30_000) => Array.from({ length: (to - from) / step + 1 }, (_, i) => [from - T0 + i * step, { status: "idle", limit: { at: T0, until: RESET, auto: true } }]);
  assert.equal(follow(polls(RESET - MIN, RESET + 9 * MIN)).s.limitState, "on");
  assert.equal(follow(polls(RESET - MIN, RESET + 10 * MIN)).s.limitState, "over");
  assert.equal(follow([...polls(RESET - 60 * MIN, RESET - 50 * MIN), ...polls(RESET + 120 * MIN, RESET + 129 * MIN)]).s.limitState, "on", "woke up two hours after the reset");
  assert.equal(follow([...polls(RESET - 60 * MIN, RESET - 50 * MIN), ...polls(RESET + 120 * MIN, RESET + 130 * MIN)]).s.limitState, "over");
  assert.equal(at(T0 + 60 * MIN, null, null).limitState, "on", "no reset time — never over");
  assert.equal(at(RESET + 13 * 60 * MIN, null).limit, undefined);
  assert.equal(at(T0 + 13 * 60 * MIN, null, null).limit, undefined);
});

test("claude-sessions: the frame — texts, events and registry parameters of the turn and the limit, in both languages", () => {
  const hm = (ms) => `${String(new Date(ms).getHours()).padStart(2, "0")}:${String(new Date(ms).getMinutes()).padStart(2, "0")}`;
  const now = T0 + 60 * MIN;
  const S = (id, name, o) => ({ sessionId: id, pid: 1, name, kind: "interactive", entrypoint: "cli", ...o });
  const list = [
    S(SID.wait, "limited", { status: "idle", limit: { at: T0, until: RESET, auto: true }, limitState: "on" }),
    S(SID.busy, "quiet", { status: "busy", turnAt: T0, silentSince: T0 + 40 * MIN }),
    S(SID.idle, "done", { status: "idle", finishedAt: T0 + 50 * MIN, turnMs: 42 * MIN, outcome: null, justFinished: true }),
    S(SID.shell, "failed", { status: "idle", finishedAt: T0 + 50 * MIN, turnMs: 3 * MIN, outcome: "error", justFinished: false }),
    S(SID.reused, "bg", { status: "idle", background: true }),
  ];
  const frame = (lang, l = list) => parseOutput(C.render({ sessions: l, died: [], problems: [], agentsOk: true }, now, lang));
  const ru = frame("ru");
  const rows = ru.body.filter((i) => i.params.session);
  assert.deepEqual(rows.map((i) => i.title), [
    `limited — на лимите до ${hm(RESET)} · продолжит сама`,
    "quiet — работает · 1 ч 00 мин, молчит 20 мин",
    `done — закончила в ${hm(T0 + 50 * MIN)} · работала 42 мин`,
    `failed — остановилась на ошибке API в ${hm(T0 + 50 * MIN)}`,
    "bg — ход закончен, фоновая работа идёт",
  ]);
  assert.deepEqual(rows.map((i) => i.event ?? null), [null, `session-silent:${SID.busy}`, `session-finished:${SID.idle}`, null, null]);
  assert.deepEqual([rows[0].params.sessionLimitUntil, rows[0].params.sessionLimitAuto], [ts(RESET), "true"]);
  assert.deepEqual([rows[1].params.sessionTurnAt, rows[1].params.sessionSilentSince], [ts(T0), ts(T0 + 40 * MIN)]);
  assert.deepEqual([rows[2].params.sessionFinishedAt, rows[2].params.sessionTurnMs, rows[2].params.sessionOutcome], [ts(T0 + 50 * MIN), String(42 * MIN), undefined]);
  assert.equal(rows[3].params.sessionOutcome, "error");
  assert.equal(rows[4].params.sessionBackground, "true");
  assert.equal(ru.status, "ok", "none of these needs the human");
  assert.deepEqual(frame("en").body.filter((i) => i.params.session).map((i) => i.title.split(" — ")[1]), [`on the limit until ${hm(RESET)} · continues by itself`, "working · 1 h 00 min, silent for 20 min", `finished at ${hm(T0 + 50 * MIN)} · worked 42 min`, `stopped on an API error at ${hm(T0 + 50 * MIN)}`, "turn over, background work is running"]);
  // the limit has reset and the sessions still stand: they need the human, with one event for all
  const over = [SID.wait, SID.idle].map((id, i) => S(id, `n${i}`, { status: "idle", limit: { at: T0, until: T0 + 30 * MIN, auto: i === 0 }, limitState: "over" }));
  const o = frame("ru", [...over, S(SID.busy, "b", { status: "busy", turnAt: now - 1000 })]);
  assert.equal(o.status, "wait");
  assert.equal(o.header[0].title, "Лимит снят: 2 сессии стоят · 1 в работе");
  assert.deepEqual(o.body.filter((i) => i.params.session).map((i) => i.title), ["n0 — лимит снят, но сама не продолжила", "n1 — лимит снят, можно продолжать", "b — работает"]);
  assert.deepEqual(o.events, [`session-limit-over:${(T0 + 30 * MIN) / MIN}`]);
});

test("claude-sessions: turns and finished ones survive a plugin restart", () => {
  const root = mkdtempSync(join(tmpdir(), "ah-cs-"));
  try {
    const { mem } = follow(work(0, 12 * MIN));
    mem.finished.set(SID.idle, { at: T0, ms: 11 * MIN, outcome: "error" });
    C.saveMemory(join(root, "memory.json"), mem);
    const back = C.loadMemory(join(root, "memory.json"));
    assert.deepEqual([...back.turns], [...mem.turns].map(([k, v]) => [k, { ...v, seenAt: Math.floor(v.seenAt / MIN) * MIN }]));
    assert.deepEqual([...back.finished], [...mem.finished]);
    assert.equal(follow([[12 * MIN + 5000, { status: "idle" }], [13 * MIN, { status: "idle" }]], back).s.finishedAt, T0 + 12 * MIN + 5000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("claude-sessions: subagents' files — only modification times, runs of a Workflow included", () => {
  const root = mkdtempSync(join(tmpdir(), "ah-cs-"));
  try {
    const t = join(root, "s.jsonl");
    assert.equal(C.subagentsAt(t), 0);
    assert.equal(C.subagentsAt(undefined), 0);
    mkdirSync(join(root, "s/subagents/workflows/wf_1"), { recursive: true });
    for (const [f, at] of [["agent-a.jsonl", 1000], ["workflows/wf_1/agent-b.jsonl", 3000], ["agent-c.meta.json", 9000]]) {
      const p = join(root, "s/subagents", f);
      writeFileSync(p, "PRIVATE");
      chmodSync(p, 0o000); // opening it would fail
      fsMod.utimesSync(p, at, at);
    }
    assert.equal(C.subagentsAt(t), 3_000_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("claude-sessions: the folder a session works in now — from its own records, not from tool text or subagents", () => {
  const at = (...l) => C.scanTail(l.join("\n") + "\n", { fromStart: true }).cwd;
  assert.equal(at(asst(T0, { cwd: "/u/a" }), asst(T0 + 1, { cwd: "/u/b" })), "/u/b");
  assert.equal(at(asst(T0, { cwd: "/u/a" }), asst(T0 + 1, { cwd: "/u/b", isSidechain: true })), "/u/a");
  assert.equal(at(asst(T0, { message: { model: "claude-opus-5-5", content: [{ type: "tool_use", input: { cwd: "/evil" } }] } })), null);
  const line = (o) => C.render({ sessions: [{ sessionId: SID.idle, pid: 1, name: "n", status: "idle", kind: "interactive", ...o }], died: [], problems: [], agentsOk: true }, T0, "en");
  assert.match(line({ cwd: "/u/a", workCwd: "/u/b" }), /sessionCwd="\/u\/a" sessionWorkCwd="\/u\/b"[\s\S]*--Folder: b\n/);
  assert.doesNotMatch(line({ cwd: "/u/a", workCwd: "/u/a" }), /sessionWorkCwd/);
});

// Claude Code 2.1.358: with a background shell `claude agents` says "busy" while the session file says "shell"
test("claude-sessions: a background shell is not a running turn — no silence, the turn is finished at once, the next one starts anew", () => {
  const shell = (from, to) => Array.from({ length: (to - from) / 30_000 + 1 }, (_, i) => [from + i * 30_000, { status: "busy", hintStatus: "shell", statusUpdatedAt: T0 + from, writtenAt: T0 + from }]);
  // a short turn starts a dev server: hours later nothing is silent, nothing is announced
  const dev = follow([...work(0, 2 * MIN), ...shell(2 * MIN, 60 * MIN)]);
  assert.deepEqual([dev.s.background, dev.s.silentSince, dev.s.justFinished, dev.s.turnAt], [true, undefined, false, undefined]);
  assert.equal(follow([[61 * MIN, { status: "busy", hintStatus: "busy", statusUpdatedAt: T0 + 61 * MIN }]], dev.mem).s.turnAt, T0 + 61 * MIN, "a new prompt is a new turn");
  // a long one is announced although the shell goes on
  const long = follow([...work(0, 12 * MIN), ...shell(12 * MIN + 1000, 13 * MIN + 1000)]).s;
  assert.deepEqual([long.background, long.finishedAt, long.turnMs, long.justFinished], [true, T0 + 12 * MIN + 1000, 12 * MIN + 1000, true]);
  // the frame: the header doesn't count it as working, there is nothing to interrupt; the status goes to the hub as it is
  const f = parseOutput(C.render({ sessions: [{ sessionId: SID.busy, pid: 1, name: "dev", status: "busy", kind: "interactive", entrypoint: "cli", background: true }], died: [], problems: [], agentsOk: true }, T0, "en"));
  assert.equal(f.header[0].title, "All idle");
  const row = f.body.find((i) => i.params.session);
  assert.deepEqual([row.title, row.params.sessionStatus, row.params.sessionBackground], ["dev — turn over, background work is running", "busy", "true"]);
  assert.ok(!f.body.some((i) => /session\.interrupt/.test(i.effect || "")));
});

test("claude-sessions: the time the Mac slept is not work; a turn saved before the plugin was down for long is not continued", () => {
  // 5 minutes of work with 9 hours of sleep inside
  const { s, mem } = follow([...work(0, 3 * MIN), ...work(543 * MIN, 545 * MIN)]);
  assert.equal(s.turnAt, T0 + 540 * MIN);
  assert.equal(follow([[545 * MIN + 5000, { status: "idle" }], [546 * MIN, { status: "idle" }]], mem).s.turnMs, 5 * MIN + 5000);
  // the plugin was off for 7 hours
  const root = mkdtempSync(join(tmpdir(), "ah-cs-"));
  try {
    C.saveMemory(join(root, "memory.json"), follow(work(0, 5 * MIN)).mem);
    const load = () => C.loadMemory(join(root, "memory.json"));
    assert.equal(follow([[425 * MIN, { status: "idle", statusUpdatedAt: T0 + 400 * MIN }], [426 * MIN, { status: "idle", statusUpdatedAt: T0 + 400 * MIN }]], load()).s.finishedAt, undefined);
    assert.equal(follow([[425 * MIN, { status: "busy", statusUpdatedAt: T0 + 424 * MIN }]], load()).s.turnAt, T0 + 424 * MIN);
    // a quick restart (an update of the hub) goes on with it
    assert.equal(follow([[6 * MIN, { status: "busy", statusUpdatedAt: T0 }]], load()).s.turnAt, T0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
