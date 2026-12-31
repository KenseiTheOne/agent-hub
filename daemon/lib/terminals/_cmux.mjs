// The operations on cmux tabs: what may be run (an allowlist), with which arguments, and what comes back. Used by the bridge
// (bridge/agenthub-bridge.mjs — a process in a cmux tab) and by the hub itself when cmux answers it directly
// (lib/services/actions.mjs). The file starts with `_`: a helper, not an adapter.
//
// By default cmux answers only processes started in its own tabs. With Settings → Automation → Socket Control Mode →
// "Automation mode" it answers any process of this user, and then no bridge is needed. Which it is, the socket says itself
// (askCmux): cmux's settings are not read.

import { execFile } from "node:child_process";
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { myUid } from "../platform.mjs";
import { execOf, LAUNCH_SH, shQuote } from "./_exec.mjs";
import { open } from "./_sock.mjs";
import { analyzeScreen, SCREEN_LINES_DEFAULT, SCREEN_LINES_MAX, typeLine } from "./_screen.mjs";

export { LAUNCH_SH };
export const DEFAULT_CMUX = "/Applications/cmux.app/Contents/Resources/bin/cmux";

const UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SESSION_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,63}$/u;
export const OPS = ["surface.focus", "send-key", "new-workspace", "read-screen", "send-text", "find-surface"];
// A terminal device as the daemon names it (find-surface): "/dev/ttys004".
const TTY_RE = /^\/dev\/tty[A-Za-z0-9]{1,12}$/;
const CMUX_TIMEOUT_MS = 10_000;
// A line for send-text: printable ASCII (space … "~") without backslash, without a leading or trailing space.
// No control characters or line breaks: the bridge itself presses Enter as a single key after checking the field.
export const SEND_TEXT_RE = /^[\x21-\x5B\x5D-\x7E](?:[\x20-\x5B\x5D-\x7E]{0,198}[\x21-\x5B\x5D-\x7E])?$/;
// Pause between typing the line and checking the field (lets the terminal render).
const SETTLE_MS = 250;

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// Daemon operation → an argv list for cmux or {error}. Anything not on the allowlist is not-allowed.
export function buildArgv(op, { launchDir, launchSh = LAUNCH_SH, uid = myUid() } = {}) {
  if (!op || typeof op !== "object" || !OPS.includes(op.op)) return { error: "not-allowed" };
  const known = {
    "surface.focus": ["surfaceId", "workspaceId"],
    "send-key": ["surfaceId", "workspaceId", "key", "sessionId"],
    "new-workspace": ["cwd", "name", "sessionId", "promptFile"],
    "read-screen": ["surfaceId", "workspaceId", "sessionId", "lines"],
    "send-text": ["surfaceId", "workspaceId", "sessionId", "text", "enterBy"],
    "find-surface": ["tty"],
  }[op.op];
  for (const k of Object.keys(op)) if (!["op", "id", "expiresAt", "deadline", ...known].includes(k)) return { error: `bad-field:${k.slice(0, 32)}` };
  if (op.deadline !== undefined && !Number.isFinite(op.deadline)) return { error: "bad-deadline" };
  if (op.op === "find-surface") {
    if (typeof op.tty !== "string" || !TTY_RE.test(op.tty)) return { error: "bad-tty" };
    // read-only: the whole tree of windows, with full ids; the answer is cut down to two ids in surfaceByTty
    return { argvs: [["--json", "--id-format", "uuids", "tree", "--all"]] };
  }
  if (op.op === "surface.focus" || op.op === "send-key" || op.op === "read-screen" || op.op === "send-text") {
    if (!UUID_RE.test(op.surfaceId || "")) return { error: "bad-surface" };
    if (!UUID_RE.test(op.workspaceId || "")) return { error: "bad-workspace" };
    if (op.sessionId !== undefined && (typeof op.sessionId !== "string" || !SESSION_ID_RE.test(op.sessionId.toLowerCase()))) return { error: "bad-session" };
    // visible screen only: no --scrollback and no --lines (--lines includes history)
    const read = ["read-screen", "--workspace", op.workspaceId, "--surface", op.surfaceId];
    if (op.op === "read-screen") {
      if (op.lines !== undefined && (!Number.isInteger(op.lines) || op.lines < 1 || op.lines > SCREEN_LINES_MAX)) return { error: "bad-lines" };
      return { argvs: [read] };
    }
    if (op.op === "send-text") {
      if (typeof op.text !== "string" || !SEND_TEXT_RE.test(op.text)) return { error: "bad-text" };
      if (op.enterBy !== undefined && !Number.isFinite(op.enterBy)) return { error: "bad-deadline" };
      return {
        read,
        send: ["send", "--workspace", op.workspaceId, "--surface", op.surfaceId, "--", op.text],
        enter: ["send-key", "--workspace", op.workspaceId, "--surface", op.surfaceId, "enter"],
        // take back exactly n typed characters (DEL is Backspace for the terminal); n comes from the line's own length
        erase: (n) => ["send", "--workspace", op.workspaceId, "--surface", op.surfaceId, "--", "\x7f".repeat(Math.min(Math.max(0, n | 0), 200))],
      };
    }
    if (op.op === "surface.focus") {
      return {
        argvs: [
          ["select-workspace", "--workspace", op.workspaceId],
          ["focus-panel", "--panel", op.surfaceId, "--workspace", op.workspaceId],
        ],
      };
    }
    if (op.key !== "escape") return { error: "bad-key" };
    return { argvs: [["send-key", "--workspace", op.workspaceId, "--surface", op.surfaceId, "escape"]] };
  }
  // new-workspace
  if (typeof op.cwd !== "string" || !isAbsolute(op.cwd) || /[\0\n\r]/.test(op.cwd) || op.cwd.length > 1024 || !isDir(op.cwd)) return { error: "bad-cwd" };
  if (typeof op.name !== "string" || !SESSION_NAME_RE.test(op.name)) return { error: "bad-name" };
  if (typeof op.sessionId !== "string" || !SESSION_ID_RE.test(op.sessionId)) return { error: "bad-session" };
  if (!launchDir || op.promptFile !== join(launchDir, `${op.sessionId}.prompt`)) return { error: "bad-prompt-file" };
  let st;
  try {
    st = lstatSync(op.promptFile);
  } catch {
    return { error: "no-prompt-file" };
  }
  if (!st.isFile() || st.uid !== uid || (st.mode & 0o077) !== 0) return { error: "bad-prompt-file" };
  const command = [launchSh, op.sessionId, asciiName(op.name), op.promptFile].map(shQuote).join(" ");
  return { argvs: [["new-workspace", "--name", op.name, "--cwd", op.cwd, "--command", command]] };
}

// cmux (0.64) types the command into the new tab byte by byte as Latin-1: "Проба" arrives broken. A name with other letters goes
// as %ooo (octal bytes) and launch.sh turns it back; "%" itself is not allowed in a name (SESSION_NAME_RE).
export function asciiName(name) {
  return /^[\x20-\x7e]*$/.test(name) ? name : [...Buffer.from(name, "utf8")].map((b) => (b > 0x20 && b < 0x7f ? String.fromCharCode(b) : `%${b.toString(8).padStart(3, "0")}`)).join("");
}

// Environment for cmux: like the bridge's (access to the cmux socket), but without NODE_OPTIONS and without "its own" tab —
// so that a missing flag doesn't land in the bridge's tab.
export function childEnv(env = process.env) {
  const out = { ...env };
  for (const k of ["NODE_OPTIONS", "CMUX_SURFACE_ID", "CMUX_PANEL_ID", "CMUX_TAB_ID"]) delete out[k];
  return out;
}

// → { code, stdout, timedOut, tooLarge }. Node kills the child both when it runs out of time and when it prints more than
// maxBuffer: the two are told apart, an answer cut at the limit is not "cmux did not answer in time".
export function execCmux(cmux, argv, { timeout = CMUX_TIMEOUT_MS, maxBuffer = 1024 * 1024 } = {}) {
  return new Promise((res) => {
    execFile(cmux, argv, { timeout, env: childEnv(), maxBuffer }, (err, stdout) => {
      const code = err ? (typeof err.code === "number" ? err.code : -1) : 0;
      const tooLarge = err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      res({ code, stdout: String(stdout ?? ""), timedOut: Boolean(err?.killed) && !tooLarge, tooLarge });
    });
  });
}

// ---------- which tab holds a terminal device ----------
// `cmux --json --id-format uuids tree --all` → windows[].workspaces[].panes[].surfaces[]: {id, type: "terminal", tty: "ttys004", …}.
// → { surfaceId, workspaceId } of the single terminal tab whose tty is the asked one (the workspace is the one that holds
// the tab) | { error }: no-tab — the tree is as expected and no tab holds this tty; tab-ambiguous — two or more tabs name
// it (never guess which one gets the keys); cmux-bad-output — the answer is not the tree this bridge knows. Nothing else
// of the tree is returned.
// The shape is checked strictly, level by level: another cmux may rename a field or nest the tabs differently, and a tree
// read loosely would then answer "no such tab" for a tab that is open. Anything unexpected is cmux-bad-output: not JSON,
// a level that is not a list of objects, a tab without a type, terminal tabs none of which has a tty, ids that are not
// UUIDs (--id-format was not honoured).
export function surfaceByTty(stdout, tty) {
  const bad = { error: "cmux-bad-output" };
  let tree;
  try {
    tree = JSON.parse(stdout);
  } catch {
    return bad;
  }
  const obj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  const name = (t) => (typeof t === "string" ? t.trim().replace(/^\/dev\//, "") : "");
  const want = name(tty);
  if (!want || !obj(tree) || !Array.isArray(tree.windows)) return bad;
  const found = [];
  let terminals = 0;
  let named = 0;
  for (const w of tree.windows) {
    if (!obj(w) || !Array.isArray(w.workspaces)) return bad;
    for (const ws of w.workspaces) {
      if (!obj(ws) || !Array.isArray(ws.panes)) return bad;
      for (const pane of ws.panes) {
        if (!obj(pane) || !Array.isArray(pane.surfaces)) return bad;
        for (const s of pane.surfaces) {
          if (!obj(s) || typeof s.type !== "string") return bad;
          if (s.type !== "terminal") continue;
          terminals++;
          const t = name(s.tty);
          if (t) named++;
          if (t === want) found.push({ surfaceId: s.id, workspaceId: ws.id });
        }
      }
    }
  }
  if (found.length > 1) return { error: "tab-ambiguous" };
  if (!found.length) return terminals > 0 && named === 0 ? bad : { error: "no-tab" };
  const f = found[0];
  if (typeof f.surfaceId !== "string" || typeof f.workspaceId !== "string" || !UUID_RE.test(f.surfaceId) || !UUID_RE.test(f.workspaceId)) return bad;
  return f;
}

const flags = (a) => ({ promptFound: a.promptFound, promptEmpty: a.promptEmpty, busy: a.busy });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Execute an operation. → {ok, code, error?, workspaceId?, surfaceId?, promptFound?, promptEmpty?, busy?}
export async function runOp(op, { cmux, launchDir, exec = execCmux, now = Date.now(), clock = Date.now, settleMs = SETTLE_MS, sleep = pause } = {}) {
  if (typeof op?.expiresAt === "number" && now > op.expiresAt) return { ok: false, code: null, error: "expired" };
  const b = buildArgv(op, { launchDir });
  if (b.error) return { ok: false, code: null, error: b.error };
  const fail = (r) => (r.late ? { ok: false, code: null, error: "deadline" } : { ok: false, code: r.code, error: r.tooLarge ? "cmux-output-too-large" : r.timedOut ? "cmux-timeout" : "cmux-failed" });
  // One cmux command. With op.deadline: not started after it (late), and given no more time than is left until it.
  const run = (argv) => {
    if (typeof op.deadline !== "number") return exec(cmux, argv);
    const left = op.deadline - clock();
    if (left <= 0) return Promise.resolve({ code: -1, stdout: "", timedOut: false, tooLarge: false, late: true });
    return exec(cmux, argv, { timeout: Math.max(1, Math.min(CMUX_TIMEOUT_MS, Math.floor(left))) });
  };
  if (op.op === "read-screen") {
    const r = await run(b.argvs[0]);
    if (r.code !== 0) return fail(r);
    return { ok: true, code: 0, ...flags(analyzeScreen(r.stdout, op.lines ?? SCREEN_LINES_DEFAULT)) };
  }
  if (op.op === "find-surface") {
    const r = await run(b.argvs[0]);
    if (r.code !== 0) return fail(r);
    const f = surfaceByTty(r.stdout, op.tty);
    return f.error ? { ok: false, code: 0, error: f.error } : { ok: true, code: 0, surfaceId: f.surfaceId, workspaceId: f.workspaceId };
  }
  if (op.op === "send-text") {
    // the protocol itself (draft or hint, the line check before Enter, Claude Code's question) is typeLine
    const io = async (argv, text) => {
      const r = await run(argv);
      return r.code === 0 ? { ok: true, ...(text ? { text: r.stdout } : {}) } : fail(r);
    };
    const r = await typeLine(
      { read: () => io(b.read, true), type: () => io(b.send), enter: () => io(b.enter), erase: (n) => io(b.erase(n)) },
      op.text,
      { settleMs, sleep, enterBy: op.enterBy, clock, withFlags: true },
    );
    return r.ok ? { ok: true, code: 0, ...(r.confirmed ? { confirmed: true } : {}) } : { code: null, ...r };
  }
  let last = { code: 0, stdout: "" };
  for (const argv of b.argvs) {
    last = await run(argv);
    if (last.code !== 0) return fail(last);
  }
  const out = { ok: true, code: 0 };
  if (op.op === "new-workspace") {
    const m = /[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}/.exec(last.stdout) || /workspace:\d{1,6}/.exec(last.stdout);
    if (m) out.workspaceId = m[0];
  }
  return out;
}

// ---------- without the bridge ----------
// Where cmux listens (its CLI looks in the same places).
export function cmuxSockets(uid = myUid()) {
  const dir = join(homedir(), ".local", "state", "cmux");
  return [join(dir, "cmux.sock"), "/tmp/cmux.sock", join(dir, `cmux-${uid}.sock`), `/tmp/cmux-${uid}.sock`];
}

const ASK_MS = 2_000;
const ownSocket = (path, uid = myUid()) => {
  try {
    const st = lstatSync(path);
    return st.isSocket() && st.uid === uid;
  } catch {
    return false;
  }
};

const runnable = (file) => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

// Does cmux answer this process? "ping" → "PONG", or "ERROR: Access denied …" (only its own tabs may connect), or
// "ERROR: Authentication required …" (Password mode — not supported). A file another user left in /tmp is not asked.
// → Promise<{ state: "open", socket } | { state: "closed" | "slow" | "off" | "no-cli" }>: slow — connected, but no answer in time;
// off — cmux is not running (or this is a test hub); no-cli — it answers, but its command line tool is not where the hub
// looks for it: nothing can be run, the bridge may know better (AGENTHUB_CMUX).
export async function askCmux(facts, { sockets = cmuxSockets(), cli = DEFAULT_CMUX, timeoutMs = ASK_MS } = {}) {
  for (const socket of sockets) {
    if (!ownSocket(socket)) continue;
    const said = await new Promise((res) => {
      const sock = open(facts, socket);
      if (!sock) return res(null);
      let buf = "";
      const end = (v) => {
        clearTimeout(timer);
        sock.destroy();
        res(v);
      };
      const timer = setTimeout(() => end("slow"), timeoutMs);
      sock.setEncoding("utf8");
      sock.on("error", () => end(null));
      sock.on("close", () => end(null));
      sock.on("data", (d) => {
        buf += d;
        if (buf.includes("\n") || buf.length > 1000) end(buf.trim());
      });
      sock.write("ping\n");
    });
    if (said === "PONG") return runnable(cli) ? { state: "open", socket } : { state: "no-cli" };
    if (said === "slow") return { state: "slow" };
    if (said) return { state: "closed" };
  }
  return { state: "off" };
}

// runOp's exec for the hub itself: the same CLI, sent to the socket that has answered.
export function execDirect(facts, socket) {
  return (file, argv, { timeout = CMUX_TIMEOUT_MS } = {}) => execOf(facts)(file, argv, { timeoutMs: timeout, env: { CMUX_SOCKET_PATH: socket, CMUX_SURFACE_ID: undefined, CMUX_PANEL_ID: undefined, CMUX_TAB_ID: undefined } });
}
