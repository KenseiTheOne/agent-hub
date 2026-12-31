// The terminal-watch service: follows the terminals that can say more about a session than the process table does (an adapter
// with watch(), lib/terminals/index.mjs — Herdr: whether the human has looked at the tab since the last turn ended). When an
// answer changes, both session lists are sent again: sessions[].turn.seen is computed from the adapter each time.

import { adaptersOf } from "../terminals/index.mjs";

export const name = "terminal-watch";

const running = new Map(); // ctx → [stop]

export async function start(ctx) {
  const stops = [];
  running.set(ctx, stops);
  const changed = () => {
    if (!running.has(ctx)) return;
    ctx.sessions.publish("claude");
    if (ctx.sessions.externalEntries().length) ctx.sessions.publish("external");
  };
  for (const a of adaptersOf(ctx.facts)) {
    if (typeof a.watch !== "function") continue;
    try {
      const stop = a.watch(ctx.facts, changed);
      if (typeof stop === "function") stops.push(stop);
    } catch {}
  }
}

export async function stop(ctx) {
  for (const [c, stops] of [...running]) {
    if (ctx && c !== ctx) continue;
    running.delete(c);
    for (const fn of stops) {
      try {
        fn();
      } catch {}
    }
  }
}
