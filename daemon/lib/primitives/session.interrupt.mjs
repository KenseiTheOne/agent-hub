// session.interrupt primitive: interrupts the session's current turn by pressing Esc in its terminal tab (the terminal layer,
// lib/terminals/: cmux — through the bridge, tmux — send-keys Escape). Only for a session in the core registry (Claude Code
// signature verified), whose terminal supports Esc (send-esc), and only while a turn is running — according to the terminal
// if it knows (cmux: agentLifecycle=running in ~/.cmuxterm/claude-hook-sessions.json), otherwise the registry status (busy:
// the terminal has no running() or it answers null — cmux for a session its file no longer lists);
// otherwise Esc would close someone else's dialog or hit an empty prompt.
// The session's process must be able to take the key: not stopped (Ctrl+Z) and in the foreground group of its terminal —
// otherwise Esc goes to whatever runs in the tab now (the shell, another session started there).
// The checks are repeated right before the key press: the turn may have ended in between. An adapter that does something
// slow before pressing (cmux looks the tab up through the bridge for a session its file does not list) gets them as
// `guard` and asks again when the key is next.
// Level "immediate" (the same as pressing Esc in the tab), from app only (the core enforces this for session.*).
//
// Refusals (facts:<code>): actions-off, unknown-session, external-session (a non-Claude agent session, G13), no-terminal (no adapter knows the tab), pid-mismatch, esc-unsupported
// (the session's terminal cannot press Esc), the adapter's code when it is unavailable (bridge-offline), not-running.
// At run time (200, ok: false, error): not-foreground (the process is stopped or in the background of its tab),
// process-unknown (its state cannot be read), the facts above if they changed, the adapter's own code (no-tab, …).

import { availability, locate, supports } from "../terminals/index.mjs";
import { EXTERNAL_SESSION_SRC, cfgOf } from "./_actions-support.mjs";

export const name = "session.interrupt";
export const level = "immediate";
// A "stop" direction only reduces spend, so remote channels (once they exist) may use it.
export const remoteAllowed = true;
export const appOnly = true;

export const argsSchema = {
  // a UUID (Claude Code) or an external agent session id (G13; UUIDs match this pattern too): a non-Claude session must get its
  // documented refusal facts:external-session, not a pattern error (B8); any other non-UUID id is facts:unknown-session
  sessionId: { type: "string", required: true, positional: true, pattern: EXTERNAL_SESSION_SRC },
};

function check(args, facts) {
  // a non-Claude agent session (G13): only session.focus works for it — refused before anything else
  if (!facts.session(args.sessionId) && facts.externalSession?.(args.sessionId)) return { ok: false, reason: "external-session" };
  const cfg = cfgOf(facts);
  if (!cfg) return { ok: false, reason: "actions-off" };
  const s = facts.session(args.sessionId);
  if (!s || !Number.isInteger(s.pid)) return { ok: false, reason: "unknown-session" };
  const loc = locate(s, facts);
  if (loc.error) return { ok: false, reason: loc.error === "no-tab" ? "no-terminal" : loc.error };
  if (!supports(loc.adapter, "send-esc")) return { ok: false, reason: "esc-unsupported", terminal: loc.adapter.id };
  const av = availability(loc.adapter, facts);
  if (av.error) return { ok: false, reason: av.error };
  const byTerminal = typeof loc.adapter.running === "function" ? loc.adapter.running(loc.target) : null;
  const running = byTerminal === null || byTerminal === undefined ? s.status === "busy" : Boolean(byTerminal);
  if (!running) return { ok: false, reason: "not-running" };
  return { ok: true, s, adapter: loc.adapter, target: loc.target };
}

export function verifyFacts(args, facts) {
  const r = check(args, facts);
  return r.ok ? { ok: true } : { ok: false, reason: r.reason };
}

// The session process isn't stopped and is in its terminal's foreground group. → Promise<true | false | null (can't tell)>
async function foreground(ctx, pid) {
  let st = null;
  try {
    const peer = ctx.peer;
    st = (typeof peer?.procStateAsync === "function" ? await peer.procStateAsync(pid) : peer?.procState?.(pid)) ?? null;
  } catch {}
  if (!st) return null;
  return !st.stopped && st.foreground === true;
}

export async function run(args, ctx) {
  // Everything that makes the key safe, in one place: the facts and the process state. → null | a refusal code
  let found = null;
  const guard = async () => {
    const c = check(args, ctx.facts);
    if (!c.ok) return c.reason;
    const fg = await foreground(ctx, c.s.pid);
    if (fg !== true) return fg === false ? "not-foreground" : "process-unknown";
    found = c;
    return null;
  };
  const stop = await guard();
  if (stop) return { ok: false, error: stop };
  const r = found;
  let res;
  try {
    res = await r.adapter.sendKey(r.target, "escape", ctx.facts, { sessionId: args.sessionId, guard });
  } catch {
    res = { ok: false, error: "terminal-failed" };
  }
  return { ok: Boolean(res?.ok), code: res?.code ?? null, error: res?.ok ? null : res?.error || "terminal-failed", pid: r.s.pid, terminal: r.target.terminal };
}
