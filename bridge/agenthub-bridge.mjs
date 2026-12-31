#!/usr/bin/env node
// Agent Hub ↔ cmux bridge (stage 5).
//
// Runs in a pinned cmux tab (where it legitimately inherits access to the cmux socket) and connects to
// the daemon's hub.sock as a peer of class bridge (the daemon recognizes it by this file's path — peer.bridgePaths).
// Executes only an allowlist of operations, each via the absolute path to the cmux CLI:
//   surface.focus  → cmux select-workspace --workspace W; cmux focus-panel --panel S --workspace W
//   send-key       → cmux send-key --workspace W --surface S escape            (escape only)
//   new-workspace  → cmux new-workspace --name N --cwd D --command '<bridge/launch.sh> <uuid> <N> <prompt file>'
//   read-screen    → cmux read-screen --workspace W --surface S                (visible screen only, no history)
//                    only Claude Code input field flags go to the daemon {promptFound, promptEmpty, busy} — not text
//   send-text      → read-screen (input field found, session idle) → cmux send --workspace W --surface S -- <line>
//                    → read-screen (the field holds exactly this line) → cmux send-key --workspace W --surface S enter
//                    a human's draft was in the field → the typed characters are erased (cmux send -- <DEL × length>), no Enter
//                    → read-screen: Claude Code asks about exactly this command ("1. Yes, … <argument>") → enter once more
//                    Enter only before enterBy (deadline from the daemon): later the daemon has already told the plugin the line didn't go
//                    the line — printable ASCII without "\" (cmux send treats \n, \r, \t as Enter and Tab), 1…200 chars
//   find-surface   → cmux --json --id-format uuids tree --all                  (which tab holds the terminal device <tty>)
//                    only {surfaceId, workspaceId} of the single terminal tab with that tty go to the daemon — no titles,
//                    no addresses, not the tree; no such tab — no-tab, two or more — tab-ambiguous, an answer that is not
//                    the tree this bridge knows — cmux-bad-output
// The target (tab, workspace) is always given explicitly: otherwise cmux would take $CMUX_SURFACE_ID — the bridge's own tab.
// An operation with a `deadline` (the moment the daemon stops waiting for it) starts no cmux command after that moment, and
// a command that is running is cut at it: no key is pressed once the daemon has answered "timed out".
// An operation with an expired expiresAt is not executed. The result is metadata only (ok, code, workspaceId, surfaceId, input field flags);
// neither the screen text nor the typed line gets into the result or the bridge's stderr.
// The daemon logs every operation (bridge-op); the bridge writes the same short line to its own stderr.
//
// Environment: AGENTHUB_HOME (the daemon directory, as for agenthubd), AGENTHUB_CMUX (absolute path to the cmux CLI,
// by default /Applications/cmux.app/Contents/Resources/bin/cmux). The bridge doesn't print environment values.
//
// Hub updates. The daemon knows the bridge by the directory it runs from, and an installed hub lives in
// Versions/<version>: after an update the new daemon no longer takes the old version's bridge for one (403 peer:cli).
// The wrapper passes the path it was started by (AGENTHUB_BRIDGE_ENTRY, e.g. …/Versions/current/src/bridge/…); once
// that path leads to another version, the bridge exits with RESTART_EXIT and the wrapper starts the new code.
// A bridge the daemon rejects for another reason (started from a different tree) says so on every attempt, with the
// command the hub expects — it only prints it, it never runs anything the daemon sent.

import { request } from "node:http";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildArgv, childEnv, DEFAULT_CMUX, execCmux, LAUNCH_SH, OPS, runOp, SEND_TEXT_RE, surfaceByTty } from "../daemon/lib/terminals/_cmux.mjs";
import { shQuote } from "../daemon/lib/terminals/_exec.mjs";
import { analyzeScreen, SCREEN_LINES_DEFAULT, SCREEN_LINES_MAX } from "../daemon/lib/terminals/_screen.mjs";

// The version is the VERSION file at the repository root (the hub's single source of truth, docs/hub-updates.md).
export const VERSION = (() => {
  try {
    const v = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "VERSION"), "utf8").trim();
    return /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v) ? v : "0.0.0";
  } catch {
    return "0.0.0";
  }
})();
const HERE = dirname(fileURLToPath(import.meta.url));
// The operations themselves are shared with the hub, which runs them itself when cmux lets it (lib/terminals/_cmux.mjs).
export { analyzeScreen, buildArgv, childEnv, DEFAULT_CMUX, execCmux, LAUNCH_SH, OPS, runOp, SCREEN_LINES_DEFAULT, SCREEN_LINES_MAX, SEND_TEXT_RE, shQuote, surfaceByTty };

// Exit code that asks the wrapper to start the bridge again by the same path (EX_TEMPFAIL)
export const RESTART_EXIT = 75;

// AGENTHUB_BRIDGE_ENTRY — the path the wrapper was started by, symlinks not resolved. → the directory that path leads
// to now when it is no longer this one and holds a bridge (the hub was updated, Versions/current moved); otherwise null.
export function movedEntry(entry, here = HERE) {
  if (typeof entry !== "string" || !isAbsolute(entry)) return null;
  try {
    const dir = realpathSync(dirname(entry));
    if (dir === realpathSync(here)) return null;
    return statSync(join(dir, "agenthub-bridge.mjs")).isFile() ? dir : null;
  } catch {
    return null;
  }
}

// The launch command from /state (bridge.command) — only to print it: an absolute path without control characters.
export function shownCommand(state) {
  const c = state?.bridge?.command;
  return typeof c === "string" && c.length <= 400 && isAbsolute(c) && !/[\x00-\x1f\x7f]/.test(c) ? c : null;
}

// What a rejected bridge writes to its tab (403 on hello: the daemon doesn't take this process for a bridge)
export function rejectedLine(error, command, here = HERE) {
  const why = `the hub doesn't accept this bridge (${error || "403"}): it runs from ${here}`;
  return command ? `${why} — stop it (Ctrl-C) and start: ${shQuote(command)}` : `${why} — stop it (Ctrl-C) and start the one from the hub's Settings → Terminal`;
}

export function hubHome(env = process.env) {
  return env.AGENTHUB_HOME ? resolve(env.AGENTHUB_HOME) : join(homedir(), "Library", "Application Support", "AgentHub");
}

// ---------- HTTP over a Unix socket ----------
function call(sock, method, path, body, timeoutMs = 35_000) {
  return new Promise((res, rej) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const r = request(
      { socketPath: sock, agent: false, method, path, timeout: timeoutMs, headers: data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {} },
      (resp) => {
        let s = "";
        resp.setEncoding("utf8");
        resp.on("data", (c) => (s += c));
        resp.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(s);
          } catch {}
          res({ status: resp.statusCode, body: json });
        });
      },
    );
    r.on("timeout", () => r.destroy(new Error("timeout")));
    r.on("error", rej);
    if (data) r.write(data);
    r.end();
  });
}

function log(msg) {
  process.stderr.write(`[agenthub-bridge ${new Date().toISOString()}] ${msg}\n`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function main({ env = process.env } = {}) {
  const home = hubHome(env);
  const sock = join(home, "hub.sock");
  const launchDir = join(home, "launch");
  const cmux = env.AGENTHUB_CMUX || DEFAULT_CMUX;
  if (!isAbsolute(cmux)) {
    log("AGENTHUB_CMUX must be an absolute path");
    process.exit(2);
  }
  try {
    accessSync(cmux, constants.X_OK);
  } catch {
    log(`no executable cmux CLI: ${cmux}`);
    process.exit(2);
  }
  if (!("CMUX_SOCKET_PATH" in env)) log("WARNING: the bridge is not running in a cmux tab — cmux commands may fail");

  let stopping = false;
  let registered = false;
  let command; // the launch command the hub expects: asked once, on the first rejection
  // not registered and the entry path leads to another version → hand over to it (the wrapper restarts us)
  const restartIfMoved = () => {
    if (!movedEntry(env.AGENTHUB_BRIDGE_ENTRY)) return;
    log("the hub was updated — restarting the bridge from the new version");
    process.exit(RESTART_EXIT);
  };
  const bye = async () => {
    if (stopping) return;
    stopping = true;
    if (registered) await call(sock, "POST", "/bridge/bye", {}, 2000).catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", bye);
  process.on("SIGTERM", bye);

  let backoff = 1000;
  for (;;) {
    if (stopping) return;
    try {
      if (!registered) {
        const h = await call(sock, "POST", "/bridge/hello", { version: VERSION });
        if (h.status === 409) {
          log("another bridge is already connected — waiting");
          await sleep(10_000);
          continue;
        }
        if (h.status === 403) {
          restartIfMoved();
          if (command === undefined) command = shownCommand((await call(sock, "GET", "/state", undefined, 5000).catch(() => null))?.body);
          log(rejectedLine(h.body?.error, command));
          await sleep(backoff);
          backoff = Math.min(backoff * 2, 30_000);
          continue;
        }
        if (h.status !== 200) {
          log(`hello: ${h.status} ${h.body?.error || ""}`);
          await sleep(backoff);
          backoff = Math.min(backoff * 2, 30_000);
          continue;
        }
        registered = true;
        backoff = 1000;
        log(`connected to ${sock}`);
      }
      const n = await call(sock, "GET", "/bridge/next?wait=20000");
      if (n.status === 204) continue;
      if (n.status === 409) {
        registered = false;
        continue;
      }
      if (n.status !== 200 || !n.body?.op) {
        log(`next: ${n.status} ${n.body?.error || ""}`);
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 30_000);
        continue;
      }
      const op = n.body.op;
      const t0 = Date.now();
      const r = await runOp(op, { cmux, launchDir });
      log(`op=${op.op} ok=${r.ok} code=${r.code ?? "-"}${r.error ? ` error=${r.error}` : ""} ms=${Date.now() - t0}`);
      await call(sock, "POST", `/bridge/result/${encodeURIComponent(String(op.id))}`, r).catch(() => {});
    } catch (e) {
      if (registered) log(`daemon connection: ${e.code || e.message}`);
      registered = false;
      restartIfMoved(); // the daemon is restarting after an update: don't wait to be rejected by the new one
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
