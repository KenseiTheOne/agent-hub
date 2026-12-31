// The Herdr terminal adapter (lib/terminals/index.mjs describes the interface): the desktop app from herdr.dev. Its terminals
// run in herdr-core (`hc`), which keeps them alive when the window is closed; the app shows them in spaces and tabs. The older
// terminal multiplexer `herdr` is another program and is not supported.
//
// Where the session is: the nearest terminal among the ancestors of the process is herdr-core (lib/terminals/_proc.mjs). Which
// of its terminals — asked when an operation runs: herdr-core names the pid of each terminal's program, and that pid is the
// session's process or one of its ancestors. Terminals of other machines ("pc/t1") are skipped: their pids are not ours.
// The process environment (HC_TERMINAL_ID) is not read: it may hold secrets of the session.
//
// No bridge is needed: herdr-core answers any process of this user on its socket (`hc schema` — the API).
//   focus       — the app's own command, `herdr-app do agent.focus`, then the app comes to the front; a closed window is opened;
//   read-screen — terminal.read of the visible screen: only the input field flags leave the adapter;
//   send-text   — see sendText: terminal.send pastes the line and presses Enter as one step;
//   send-esc    — terminal.interrupt, only for a program that reports its state;
//   launch      — `herdr-app do tab.new` with bridge/launch.sh, in the background.
//
// Seen or not: Herdr counts the turns an agent has finished and keeps the number the human has looked at (the herdr.seen
// label), on any of their computers. watch() follows both, and seen() says it to the hub: "finished, not looked at yet".

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ancestorsOf, hostOf } from "./_proc.mjs";
import { execError, execOf, LAUNCH_SH } from "./_exec.mjs";
import { analyzeScreen, confirmsCommand, flags } from "./_screen.mjs";
import { rpc, stream } from "./_sock.mjs";

export const id = "herdr";
export const label = "Herdr";
// The place in the adapter list (lib/terminals/index.mjs): a session two adapters could claim goes to the lower one.
export const order = 15;
export const capabilities = Object.freeze(["focus", "read-screen", "send-text", "send-esc", "launch"]);
export const APP_PATHS = Object.freeze(["/Applications/Herdr.app", join(homedir(), "Applications", "Herdr.app")]);
export const SOCKET = join(homedir(), ".local", "state", "herdr-core", "default", "default.sock");
export const OPEN = "/usr/bin/open";
const APP_ID = "dev.herdr.app";
const ADDRESS_RE = /^t[0-9a-z]{1,12}$/;
const SEND_TIMEOUT_MS = 12_000;
const NO_WINDOW = 2; // herdr-app's exit code: the window is not open

export const messages = Object.freeze({
  ru: {
    "herdr-offline": "Herdr не отвечает: откройте приложение Herdr и повторите",
    "herdr-timeout": "Herdr не ответил вовремя — посмотрите, что во вкладке, прежде чем повторять",
    "herdr-typing": "Во вкладке сейчас печатают — строка не отправлена",
    "herdr-failed": "Herdr не выполнил команду",
    "herdr-no-window": "Окно Herdr не открылось — откройте Herdr и повторите",
  },
  en: {
    "herdr-offline": "Herdr isn't answering: open the Herdr app and try again",
    "herdr-timeout": "Herdr didn't answer in time — look at the tab before trying again",
    "herdr-typing": "Someone is typing in the tab — the line was not sent",
    "herdr-failed": "Herdr didn't run the command",
    "herdr-no-window": "The Herdr window didn't open — open Herdr and try again",
  },
});

// → { target: {terminal, tab, pid, startSec} } | null
export function locate(session, facts) {
  if (hostOf(session.pid, facts)?.id !== id) return null;
  return { target: { terminal: id, tab: `pid:${session.pid}`, pid: session.pid, startSec: Number.isFinite(session.startSec) ? session.startSec : null } };
}

export function idle() {
  return false; // the registry status is Claude Code's own word already
}

export function installed({ exists = existsSync } = {}) {
  return APP_PATHS.some((p) => exists(p));
}

const ERRORS = { refused: "terminal-test-mode", offline: "herdr-offline", timeout: "herdr-timeout", not_found: "no-tab", finished: "no-tab", blocked: "prompt-not-found" };
const failed = (r) => ({ ok: false, error: ERRORS[r.error] || "herdr-failed" });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// The terminals of this computer that are running now.
const localOf = (list) => (Array.isArray(list) ? list : []).filter((t) => t && ADDRESS_RE.test(t.address || "") && t.state === "live" && Number.isInteger(t.pid));

// The terminal the session's process runs in. keys — something will be typed there: the process must be the program in front
// and the same process the target was made for. → { address } | { error }
async function terminalOf(target, facts, { keys = false } = {}) {
  const r = await rpc(facts, SOCKET, "terminal.list");
  if (!r.ok) return { error: failed(r).error };
  const chain = ancestorsOf(target.pid, facts);
  const t = localOf(r.result?.terminals).find((x) => chain.includes(x.pid));
  if (!t) return { error: "no-tab" };
  if (keys) {
    if (t.foreground?.pid !== target.pid) return { error: "not-foreground" };
    let info = null;
    try {
      info = facts.processInfo(target.pid);
    } catch {}
    if (!Number.isFinite(target.startSec) || !Number.isFinite(info?.startSec)) return { error: "binding-unknown" };
    if (Math.abs(info.startSec - target.startSec) > 1) return { error: "no-tab" };
  }
  return { address: t.address, reports: Boolean(t.status?.state) };
}

// One command of the app in its open window. The window may be closed while the terminals live on: it is opened then, and the
// command is repeated until the window answers. → { ok } | { ok: false, error }
async function appDo(facts, args, { exists = existsSync, tries = 12, stepMs = 500 } = {}) {
  const app = APP_PATHS.find((p) => exists(p));
  if (!app) return { ok: false, error: "not-installed" };
  const exec = execOf(facts);
  const bin = join(app, "Contents", "MacOS", "Herdr");
  let r = await exec(bin, ["do", ...args]);
  if (r.code === NO_WINDOW) {
    const o = await exec(OPEN, ["-b", APP_ID]);
    if (o.code !== 0) return { ok: false, error: execError(o, "herdr") };
    for (let i = 0; i < tries && r.code === NO_WINDOW; i++) {
      await pause(stepMs);
      r = await exec(bin, ["do", ...args]);
    }
    if (r.code === NO_WINDOW) return { ok: false, error: "herdr-no-window" };
  }
  return r.code === 0 ? { ok: true } : { ok: false, error: execError(r, "herdr"), said: String(r.stdout ?? "") };
}

export async function focus(target, facts, opts = {}) {
  const t = await terminalOf(target, facts);
  if (t.error) return { ok: false, error: t.error };
  const r = await appDo(facts, ["agent.focus", "--terminal", t.address], opts);
  if (!r.ok) return { ok: false, error: r.error };
  // the tab is already in front of its window; a failure here only leaves another app's window on top
  await execOf(facts)(OPEN, ["-b", APP_ID]);
  return { ok: true };
}

async function screen(address, facts) {
  const r = await rpc(facts, SOCKET, "terminal.read", { terminal: address });
  return r.ok ? { ok: true, text: String(r.result?.text ?? "") } : failed(r);
}

async function press(address, keys, facts) {
  const r = await rpc(facts, SOCKET, "terminal.keys", { terminal: address, keys });
  return r.ok ? { ok: true } : failed(r);
}

// → { ok, error?, promptFound?, promptEmpty?, busy? }
export async function readScreen(target, facts, { lines } = {}) {
  const t = await terminalOf(target, facts);
  if (t.error) return { ok: false, error: t.error };
  const r = await screen(t.address, facts);
  return r.ok ? { ok: true, ...flags(analyzeScreen(r.text, lines || undefined)) } : r;
}

// Pastes text and presses Enter. Herdr waits while the human types or has an unsent draft; hanging up cancels a send that is
// still waiting (terminal.keys has no such cancel: a key that waited is pressed later, after the refusal).
async function submit(address, text, facts, timeoutMs, more = {}) {
  const r = await rpc(facts, SOCKET, "terminal.send", { terminal: address, text, ...more }, { timeoutMs });
  return r.ok ? { ok: true } : r.error === "timeout" ? { ok: false, error: "herdr-typing" } : failed(r);
}

// What is in the field: a draft, or Claude Code's pale hint? They look the same on a text screen: one character is typed — a
// hint gives way to it, a draft keeps its text — and erased. A field that changes by itself is being typed in: hands off.
// → null (a hint, the field is free) | { ok: false, error }
async function draftIn(address, field, facts, settleMs) {
  const look = async () => {
    await pause(settleMs);
    const r = await screen(address, facts);
    return r.ok ? (analyzeScreen(r.text).promptText ?? "") : null;
  };
  const busy = { ok: false, error: "prompt-not-empty" };
  if ((await look()) !== field) return busy;
  let r = await press(address, ["x"], facts);
  if (!r.ok) return r;
  const now = await look();
  const hint = now === "x";
  // someone types on: what the backspace would erase is no longer ours
  if (!hint && (now?.length !== field.length + 1 || !now.includes("x"))) return busy;
  r = await press(address, ["backspace"], facts);
  if (!hint) return busy;
  if (!r.ok) return r;
  await pause(settleMs);
  return null;
}

// The line goes in with terminal.send. It differs from typeLine (_screen.mjs), where the hub types, looks and presses Enter:
// Herdr pastes and presses Enter as one step, holds the keys a human presses meanwhile, waits for an unsent draft and refuses
// a program that shows a dialog. Before it: the field is there, no turn runs, no draft is in it. After it, Claude Code's own
// question about exactly this command gets its "Yes", as in typeLine.
export async function sendText(target, text, facts, { settleMs = 250, timeoutMs = SEND_TIMEOUT_MS } = {}) {
  const t = await terminalOf(target, facts, { keys: true });
  if (t.error) return { ok: false, error: t.error };
  let r = await screen(t.address, facts);
  if (!r.ok) return r;
  const a = analyzeScreen(r.text);
  if (!a.promptFound) return { ok: false, error: "prompt-not-found" };
  if (a.busy) return { ok: false, error: "session-busy" };
  const stop = a.promptEmpty ? null : await draftIn(t.address, a.promptText, facts, settleMs);
  if (stop) return stop;
  r = await submit(t.address, text, facts, timeoutMs);
  if (!r.ok) return r;
  for (let i = 0; i < 2; i++) {
    await pause(settleMs);
    r = await screen(t.address, facts);
    if (!r.ok) break;
    if (confirmsCommand(r.text, text)) {
      // force: the dialog is what this Enter is for
      await submit(t.address, "", facts, timeoutMs, { force: true });
      break;
    }
    if (analyzeScreen(r.text).promptFound) break;
  }
  return { ok: true };
}

// guard (lib/terminals/index.mjs) — the caller's checks, asked again after the lookup, right before the key. terminal.interrupt
// presses at once, also while someone types; for a program that reports no state its key is Ctrl+C — not ours to press.
export async function sendKey(target, key, facts, { guard } = {}) {
  if (key !== "escape") return { ok: false, error: "bad-key" };
  const t = await terminalOf(target, facts, { keys: true });
  if (t.error) return { ok: false, error: t.error };
  if (!t.reports) return { ok: false, error: "not-running" };
  if (typeof guard === "function") {
    let stop = "terminal-failed";
    try {
      stop = await guard();
    } catch {}
    if (stop) return { ok: false, error: String(stop) };
  }
  const r = await rpc(facts, SOCKET, "terminal.interrupt", { terminal: t.address, timeout: 1 });
  return r.ok ? { ok: true } : failed(r);
}

// A new tab in the space the window shows, in the background. → { ok, error? }
export async function launch({ cwd, name, sessionId, promptFile }, facts, opts = {}) {
  const argv = [LAUNCH_SH, sessionId, name, promptFile];
  const r = await appDo(facts, ["tab.new", JSON.stringify({ name, folder: cwd, argv, focus: false })], opts);
  if (r.ok) return r;
  // no space is open yet: the tab needs one
  const s = /\bspace\b/i.test(r.said || "") ? await appDo(facts, ["space.new", JSON.stringify({ name, folder: cwd, argv, focus: false })], opts) : r;
  return s.ok ? { ok: true } : { ok: false, error: s.error };
}

// ---------- seen or not ----------

const RETRY_MS = 30_000;
const SETTLE_MS = 200;
// facts that say nothing about turns: a spinner in the title changes it several times a second
const QUIET_EVENTS = new Set(["title", "size", "doc", "keep"]);
const known = new WeakMap(); // facts → [{ pid, turn, seen, state }]

// Follows herdr-core's terminals: a snapshot after every event that may change a turn. onChange — what seen() answers has changed.
// → stop()
export function watch(facts, onChange, { retryMs = RETRY_MS, settleMs = SETTLE_MS } = {}) {
  let stopped = false;
  let close = null;
  let timer = null;
  const set = (list) => {
    const next = localOf(list).map((t) => ({ pid: t.pid, turn: Number(t.turn) || 0, seen: Number(t.labels?.["herdr.seen"]) || 0, state: t.status?.state ?? null }));
    const changed = JSON.stringify(next) !== JSON.stringify(known.get(facts) ?? []);
    known.set(facts, next);
    if (changed) onChange();
  };
  const refresh = async () => {
    timer = null;
    const mine = close; // an answer that comes after this connection is gone is old news
    const r = await rpc(facts, SOCKET, "terminal.list");
    if (stopped || close !== mine) return;
    if (r.ok) set(r.result?.terminals);
    else timer ??= setTimeout(refresh, settleMs * 10);
  };
  const connect = () => {
    timer = null;
    close = stream(facts, SOCKET, "events.subscribe", {}, {
      message(j) {
        if (j.id === 1 && j.result) return set(j.result.terminals);
        if (j.method === "heartbeat" || QUIET_EVENTS.has(j.params?.type)) return;
        timer ??= setTimeout(refresh, settleMs);
      },
      close() {
        close = null;
        clearTimeout(timer);
        if (stopped) return;
        set([]);
        timer = setTimeout(connect, retryMs);
        timer.unref?.();
      },
    });
  };
  connect();
  return () => {
    stopped = true;
    clearTimeout(timer);
    close?.();
    known.delete(facts);
  };
}

// Has the human looked at the tab since the session finished its last turn? → true | false | null (Herdr does not say: no
// turn has ended in this process, or it does not report itself as finished — a background command still runs).
export function seen(target, facts) {
  const list = known.get(facts);
  if (!list?.length) return null;
  const chain = ancestorsOf(target.pid, facts);
  const t = list.find((x) => chain.includes(x.pid));
  if (!t || t.turn < 1 || (t.state !== "done" && t.state !== "idle")) return null;
  return t.seen >= t.turn;
}
