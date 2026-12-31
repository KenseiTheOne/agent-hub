// The cmux terminal adapter (lib/terminals/index.mjs describes the interface).
//
// Where the session is: cmux knows the tab and workspace of a Claude Code session — the ~/.cmuxterm/claude-hook-sessions.json file (written
// by cmux hooks). Only the binding fields are taken from it (sessionId, pid, surfaceId, workspaceId, agentLifecycle),
// not lastBody. The entry must belong to the same pid as in the core session registry (the Claude Code signature is verified by the core).
//
// A session without an entry: cmux drops entries it has not updated for 7 days, and only a real prompt updates one (a slash
// command does not) — a session left idle for a week is still open in its tab, but the file no longer lists it. Then the tab
// is found the way the tmux adapter finds a pane: the nearest terminal among the ancestors of the Claude Code process must
// be cmux itself (lib/terminals/_proc.mjs — so a tmux server or an ssh session started in a cmux tab is not taken), and when
// an operation runs the bridge is asked which tab holds the process's controlling terminal (find-surface: `cmux tree`,
// only the tab's and the workspace's ids come back). The process environment is never read.
//
// How to execute: through the channel of the actions service (lib/services/actions.mjs). cmux by default answers only processes
// started in its tabs, so the operations run in the cmux bridge in a pinned tab (bridge/agenthub-bridge.mjs); when cmux
// answers the hub itself ("Automation mode"), the channel runs the same operations directly. The allowlist (_cmux.mjs): surface.focus, send-key escape, new-workspace, read-screen
// (only the input field flags {promptFound, promptEmpty, busy} come back), send-text (the bridge checks the field itself before
// typing and before Enter), find-surface. All of it is this adapter's internal detail: with neither way every
// operation answers bridge-offline.

import { existsSync } from "node:fs";
import { bridgeOf, cfgOf, findSurface, readCmuxSessions, UUID_RE } from "../primitives/_actions-support.mjs";
import { hostOf, ttyOfAsync } from "./_proc.mjs";

export const id = "cmux";
export const label = "cmux";
// The place in the adapter list (lib/terminals/index.mjs): a session two adapters could claim goes to the lower one.
export const order = 10;
// The adapter's operations run through the cmux bridge: the shell shows the bridge state and its start command for it.
export const via = "bridge";
export const capabilities = Object.freeze(["focus", "read-screen", "send-text", "send-esc", "launch"]);
export const APP_PATHS = Object.freeze(["/Applications/cmux.app"]);

// → { target: {terminal, tab, surfaceId, workspaceId, lifecycle, bound} } — by the cmux file entry
//   | { target: {terminal, tab: "pid:N", pid, startSec} } — no entry: by the live process (its tab is asked when an operation runs)
//   | { error } | null (the session is not in this terminal)
export function locate(session, facts) {
  const cfg = cfgOf(facts);
  if (!cfg) return null; // the actions service is off — cmux is unavailable
  const e = readCmuxSessions(cfg)?.get(String(session.sessionId).toLowerCase());
  if (!e) return byProcess(session, facts);
  if (e.pid !== session.pid) return { error: "pid-mismatch" };
  // the process start time from the cmux entry is the same as that of the process verified by the core (the pid is not reused, the entry
  // is not from a previous process with the same pid); a one-second difference is rounding
  // Without a start time on either side the comparison cannot be made: the entry may be left from an earlier process that had
  // this pid. The tab is still shown and can be switched to, but target.bound is false and nothing is typed into it
  // (the terminal service: terminal:binding-unknown).
  const bound = Number.isFinite(e.pidStartSeconds) && Number.isFinite(session.startSec);
  if (bound && Math.abs(e.pidStartSeconds - session.startSec) > 1) return { error: "pid-mismatch" };
  if (!e.surfaceId || !e.workspaceId || !UUID_RE.test(e.surfaceId) || !UUID_RE.test(e.workspaceId)) return { error: "no-tab" };
  return { target: { terminal: id, tab: e.surfaceId, surfaceId: e.surfaceId, workspaceId: e.workspaceId, lifecycle: e.agentLifecycle, bound } };
}

// A Claude Code session the cmux file does not list (see the header): its process runs right in a cmux tab — the nearest
// terminal among its ancestors is cmux. Only the process table is read here (cheap: locate runs for every /state); which tab
// it is, the bridge says when an operation runs (surfaceOf). The tab is derived from the live process itself, so `bound` is left
// out (lib/terminals/index.mjs), as the tmux, iTerm2 and Terminal.app adapters do.
// Only a session a human runs in the tab is taken. A background run (claude -p, the SDK) inherits the terminal device of
// whoever started it, so the tab with that device shows another program's screen — often another session's input field;
// a non-Claude agent session (kind "external") is not taken either: cmux tabs are known for Claude Code sessions only.
function byProcess(session, facts) {
  if (!Number.isInteger(session.pid) || (session.kind && session.kind !== "interactive")) return null;
  if (hostOf(session.pid, facts)?.id !== id) return null;
  // the core's own check of the process: a controlling terminal, argv without -p/--print. No such fact, or it fails —
  // no binding (closed, not open): the tty alone does not say whose screen the tab shows
  let proc = null;
  try {
    proc = facts.claudeProcess?.(session.pid) ?? null;
  } catch {}
  if (proc?.ok !== true) return null;
  return { target: { terminal: id, tab: `pid:${session.pid}`, pid: session.pid, startSec: Number.isFinite(session.startSec) ? session.startSec : null } };
}

// The time one operation may take through the bridge: the channel's pickup + result window of a single call. An operation
// on a tab found by the process makes two calls (the lookup, then the operation itself) — both share this one window, so
// the whole operation ends when a single call would: before the hub's limit on a plugin action (plugins.actionTimeoutMs).
// A shortened wait no longer leaves room for a whole cmux call (10 s) after the last check, so these calls carry a hard
// deadline (the channel's `deadline`): the bridge starts no cmux command after it and cuts a running one at it — neither
// Enter nor Esc is pressed after the daemon has answered "timed out" (a caller that retries would send the line twice).
function windowOf(ch) {
  const ms = (v, d) => (Number.isFinite(v) && v > 0 ? v : d);
  const pickupMs = ms(ch.pickupMs, 5_000);
  return { pickupMs, until: Date.now() + pickupMs + ms(ch.resultMs, 15_000) };
}
// What is left of the window for the next call. → { pickupMs, resultMs } | null (nothing is left)
function restOf(w) {
  const left = w.until - Date.now();
  if (left <= 0) return null;
  const pickupMs = Math.min(w.pickupMs, left);
  return { pickupMs, resultMs: left - pickupMs };
}
// A call to the bridge within the operation's window (tab.window — only for a tab found by the process; a tab from the
// cmux file needs one call, with the channel's own timing).
function callIn(ch, tab, op) {
  if (!tab.window) return ch.call(op);
  const rest = restOf(tab.window);
  return rest ? ch.call(op, { ...rest, deadline: true }) : Promise.resolve({ ok: false, error: "bridge-timeout" });
}

// The tab an operation goes to. A target from the cmux file carries it. A target found by the process (byProcess) — the
// bridge looks up the tab that holds the process's controlling terminal, on every operation (a tab can be moved to another
// workspace, and a closed tab's terminal device is given to a new one).
// keys — the operation sends keys to the tab (a line, Esc): then the process start time must be known on both sides and
// equal — "cannot compare" is a refusal (binding-unknown), as for typing into a tab from a record. Switching to the tab
// and reading its flags only need the process to be alive and not known to be another one.
// → { surfaceId, workspaceId, window? } | { error }
async function surfaceOf(target, facts, ch, { keys = false } = {}) {
  if (target.surfaceId) return { surfaceId: target.surfaceId, workspaceId: target.workspaceId };
  if (!Number.isInteger(target.pid)) return { error: "no-tab" };
  if (keys && !Number.isFinite(target.startSec)) return { error: "binding-unknown" };
  const window = windowOf(ch);
  const tty = await ttyOfAsync(target.pid, facts);
  if (!tty) return { error: "no-tab" };
  const r = await callIn(ch, { window }, { op: "find-surface", tty });
  if (!r.ok) return { error: mapError(r.error) };
  if (!UUID_RE.test(r.surfaceId || "") || !UUID_RE.test(r.workspaceId || "")) return { error: "no-tab" };
  // the process is still the one the tab was looked up for: had it exited meanwhile, its terminal device (and this answer)
  // could already belong to another tab
  let info = null;
  try {
    info = facts.processInfo?.(target.pid) ?? null;
  } catch {}
  if (!info) return { error: "no-tab" };
  const known = Number.isFinite(target.startSec) && Number.isFinite(info.startSec);
  if (known && Math.abs(info.startSec - target.startSec) > 1) return { error: "no-tab" };
  if (keys && !known) return { error: "binding-unknown" };
  return { surfaceId: r.surfaceId, workspaceId: r.workspaceId, window };
}

// A tab by its id (the terminal.focus primitive and its alias cmux.focus): the core session registry, then the cmux file.
// → { target } | { error } | null (not a cmux tab). The order of the refusals is that of the former cmux.focus.
export function findTab({ surfaceId, workspaceId }, facts) {
  const cfg = cfgOf(facts);
  if (!cfg) return { error: "actions-off" };
  if (!online(facts)) return { error: "bridge-offline" };
  const t = findSurface(surfaceId, facts, cfg);
  if (!t) return null;
  if (workspaceId && workspaceId.toLowerCase() !== t.workspaceId.toLowerCase()) return { error: "workspace-mismatch" };
  return { target: { terminal: id, tab: t.surfaceId, surfaceId: t.surfaceId, workspaceId: t.workspaceId } };
}

// The session is free according to cmux (agentLifecycle — idle). Only a hint: the terminal service asks for it only when
// the registry has no Claude Code status of its own (after Esc mid-turn cmux stays in "running").
export function idle(target) {
  return target?.lifecycle === "idle";
}

// A turn is running according to cmux (session.interrupt presses Esc only then: otherwise Esc would close someone else's
// dialog or hit an empty prompt). null — cmux has no say: the tab was found by the process, without a file entry, so the
// caller goes by the session's status in the core registry, as for the terminals that know nothing about turns.
export function running(target) {
  if (target && target.lifecycle === undefined) return null;
  return target?.lifecycle === "running";
}

function online(facts) {
  const ch = bridgeOf(facts);
  return ch?.online() ? ch : null;
}

// Bridge errors → the terminal layer's common codes. An older bridge (does not know the operation) — bridge-outdated.
function mapError(e) {
  if (e === "not-allowed") return "bridge-outdated";
  return e || "bridge-failed";
}

// Whether the terminal is available right now (before confirmation and switching): cmux answers, directly or through the bridge. → { ok } | { error }
export function available(facts) {
  return online(facts) ? { ok: true } : { error: "bridge-offline" };
}

// Installed on this Mac (Settings → Terminal). exists — a double in tests.
export function installed({ exists = existsSync } = {}) {
  return APP_PATHS.some((p) => exists(p));
}

// → { ok, error?, promptFound?, promptEmpty?, busy? }
export async function readScreen(target, facts, { sessionId, lines } = {}) {
  const ch = online(facts);
  if (!ch) return { ok: false, error: "bridge-offline" };
  const tab = await surfaceOf(target, facts, ch);
  if (tab.error) return { ok: false, error: tab.error };
  const r = await callIn(ch, tab, { op: "read-screen", surfaceId: tab.surfaceId, workspaceId: tab.workspaceId, ...(sessionId ? { sessionId } : {}), ...(lines ? { lines } : {}) });
  if (!r.ok) return { ok: false, error: mapError(r.error) };
  return { ok: true, promptFound: r.promptFound === true, promptEmpty: typeof r.promptEmpty === "boolean" ? r.promptEmpty : null, busy: r.busy === true };
}

// → { ok, error? }
export async function sendText(target, text, facts, { sessionId } = {}) {
  const ch = online(facts);
  if (!ch) return { ok: false, error: "bridge-offline" };
  const tab = await surfaceOf(target, facts, ch, { keys: true });
  if (tab.error) return { ok: false, error: tab.error };
  const r = await callIn(ch, tab, { op: "send-text", surfaceId: tab.surfaceId, workspaceId: tab.workspaceId, ...(sessionId ? { sessionId } : {}), text });
  return r.ok ? { ok: true } : { ok: false, error: mapError(r.error) };
}

// Esc in the session's tab (session.interrupt). The bridge knows only escape. → { ok, error?, code? }
// guard (lib/terminals/index.mjs) — the caller's checks, asked again right before the key: looking the tab up through the
// bridge can take seconds (the bridge runs one operation at a time), and by then the turn may have ended and a dialog
// opened in the tab — Esc would dismiss it.
export async function sendKey(target, key, facts, { sessionId, guard } = {}) {
  if (key !== "escape") return { ok: false, error: "bad-key" };
  const ch = online(facts);
  if (!ch) return { ok: false, error: "bridge-offline" };
  const tab = await surfaceOf(target, facts, ch, { keys: true });
  if (tab.error) return { ok: false, error: tab.error, code: null };
  if (tab.window && typeof guard === "function") {
    let stop = "terminal-failed";
    try {
      stop = await guard();
    } catch {}
    if (stop) return { ok: false, error: String(stop), code: null };
  }
  const r = await callIn(ch, tab, { op: "send-key", key: "escape", surfaceId: tab.surfaceId, workspaceId: tab.workspaceId, ...(sessionId ? { sessionId } : {}) });
  return { ok: Boolean(r.ok), error: r.ok ? null : mapError(r.error), code: r.code ?? null };
}

// Switch to the session's tab. → { ok, error? }
export async function focus(target, facts) {
  const ch = online(facts);
  if (!ch) return { ok: false, error: "bridge-offline" };
  const tab = await surfaceOf(target, facts, ch);
  if (tab.error) return { ok: false, error: tab.error, code: null };
  const r = await callIn(ch, tab, { op: "surface.focus", surfaceId: tab.surfaceId, workspaceId: tab.workspaceId });
  return { ok: Boolean(r.ok), error: r.ok ? null : mapError(r.error), code: r.code ?? null };
}

// A new tab with a Claude Code session (session.launch): the bridge runs cmux new-workspace with bridge/launch.sh.
// → { ok, error?, code?, workspaceId? }
export async function launch({ cwd, name, sessionId, promptFile }, facts) {
  const ch = online(facts);
  if (!ch) return { ok: false, error: "bridge-offline" };
  const r = await ch.call({ op: "new-workspace", cwd, name, sessionId, promptFile }, { resultMs: 20_000 });
  if (!r.ok) return { ok: false, error: r.error ?? null, code: r.code ?? null };
  return { ok: true, workspaceId: r.workspaceId || null };
}

// The launched session has appeared: cmux wrote it with its tab to claude-hook-sessions.json (in the workspace the bridge
// reported, if any). → { surfaceId, workspaceId, pid } | null
export function registered(sessionId, facts, { workspaceId = null } = {}) {
  const cfg = cfgOf(facts);
  if (!cfg) return null;
  const e = readCmuxSessions(cfg)?.get(String(sessionId).toLowerCase());
  if (!e?.surfaceId) return null;
  if (workspaceId && UUID_RE.test(workspaceId) && e.workspaceId && e.workspaceId.toLowerCase() !== workspaceId.toLowerCase()) return null;
  return { surfaceId: e.surfaceId, workspaceId: e.workspaceId, pid: e.pid };
}
