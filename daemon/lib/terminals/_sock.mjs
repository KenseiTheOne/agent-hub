// Talking to a terminal over its own Unix socket (Herdr; cmux — only the question whether it answers us) for the terminal layer. The file starts with `_`: a helper, not an adapter.
//
// The core hands the connector to adapters as the terminalConnect fact (Core opts.terminalConnect): path → net.Socket, or null —
// refused. A test hub (config.testMode) without an explicit connector gets a refusal, like terminalExec (_exec.mjs): a test
// copy never talks to a real terminal.
//
// The protocol of Herdr is JSON-RPC 2.0, one JSON object per line. Closing the connection cancels the request it carries: a caller that
// has stopped waiting never sees its line typed later. Nothing that comes over the socket goes to the journal.

import { connect } from "node:net";

export const RPC_TIMEOUT_MS = 5_000;
const LINE_MAX = 8 * 1024 * 1024;

export const realConnect = (path) => connect(path);
export const refuseConnect = () => null;

// Calls fn(object) for every line that is a JSON object; a line that grows past LINE_MAX closes the connection.
function onLines(sock, fn) {
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let j = null;
      try {
        j = JSON.parse(line);
      } catch {}
      if (j && typeof j === "object") fn(j);
    }
    if (buf.length > LINE_MAX) sock.destroy();
  });
}

// → net.Socket | null (refused).
export function open(facts, path) {
  try {
    return (typeof facts?.terminalConnect === "function" ? facts.terminalConnect : refuseConnect)(path);
  } catch {
    return null;
  }
}

// One request on its own connection. → Promise<{ ok: true, result } | { ok: false, error }>, error — "refused" (a test hub),
// "offline" (nobody listens), "timeout", or the kind the other side named ("not_found", "blocked", …; "failed" — none).
export function rpc(facts, path, method, params = {}, { timeoutMs = RPC_TIMEOUT_MS } = {}) {
  return new Promise((res) => {
    const sock = open(facts, path);
    if (!sock) return res({ ok: false, error: "refused" });
    const end = (v) => {
      clearTimeout(timer);
      sock.destroy();
      res(v);
    };
    const timer = setTimeout(() => end({ ok: false, error: "timeout" }), timeoutMs);
    sock.on("error", () => end({ ok: false, error: "offline" }));
    sock.on("close", () => end({ ok: false, error: "offline" }));
    onLines(sock, (j) => {
      if (j.id !== 1) return;
      if (j.error) end({ ok: false, error: typeof j.error?.data?.kind === "string" ? j.error.data.kind : "failed" });
      else end({ ok: true, result: j.result ?? null });
    });
    sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`);
  });
}

// A connection that stays open and brings notifications. on.message(object) — every line; on.close() — once, also when it
// could not be opened. → a function that closes it (on.close is not called then).
export function stream(facts, path, method, params, on) {
  const sock = open(facts, path);
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    on.close();
  };
  if (!sock) {
    queueMicrotask(finish);
    return () => (done = true);
  }
  sock.unref?.();
  sock.on("error", finish);
  sock.on("close", finish);
  onLines(sock, (j) => {
    if (!done) on.message(j);
  });
  sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`);
  return () => {
    done = true;
    sock.destroy();
  };
}
