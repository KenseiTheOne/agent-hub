// Connecting the hook on a human's press (lib/hook/setup.mjs): /state.hookSetup, the hook.setup event and the
// hook.setup.api fact behind the primitives hook.connect / hook.disconnect. The hub runs the agents' own CLIs and only then;
// nothing of ~/.claude or ~/.codex is read or written by the service itself.
//
// Settings — config.services["hook-setup"]: stepTimeoutMs (one install command), listTimeoutMs (`plugin list`).

import { HookSetup } from "../hook/setup.mjs";

export const name = "hook-setup";

const running = new Map(); // ctx → { setup, off }
const byFacts = new WeakMap(); // one per core

export async function start(ctx) {
  const setup = new HookSetup(ctx).load();
  const onSeen = (ev) => setup.heard(ev);
  ctx.on("hook.seen", onSeen);
  byFacts.set(ctx.facts, setup);
  ctx.provideState("hookSetup", () => byFacts.get(ctx.facts)?.state() ?? null);
  try {
    ctx.facts.provide("hook.setup.api", () => byFacts.get(ctx.facts) ?? null);
  } catch {} // already there from a previous start in this core
  running.set(ctx, { setup, off: () => ctx.off("hook.seen", onSeen) });
}

export async function stop(ctx) {
  for (const [c, inst] of [...running]) {
    if (ctx && c !== ctx) continue;
    inst.off();
    inst.setup.stop();
    if (byFacts.get(c.facts) === inst.setup) byFacts.delete(c.facts);
    running.delete(c);
  }
}
