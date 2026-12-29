// What the hook.connect and hook.disconnect primitives share (the file starts with `_`: the loader skips it).
//
// Level confirm and app-only: the core shows the commands and the files they change (428) and runs only what a human in
// the pinned app agreed to. A plugin can neither offer the button (checkOffer) nor press it (verifyFacts, run).
// Refusals (facts:<code>): offer-not-allowed, hook-setup-off (no service), hook-no-cli (the program is not on this Mac),
// hook-busy (this agent is being connected or disconnected right now).

const apiOf = (facts) => facts?.get?.("hook.setup.api") ?? null;

export function setupPrimitive(op) {
  return {
    argsSchema: { agent: { type: "string", required: true, positional: true, pattern: "^(claude|codex)$" } },
    checkOffer: () => ({ ok: false, reason: "offer-not-allowed" }),
    verifyFacts(args, facts, { plugin = null } = {}) {
      if (plugin) return { ok: false, reason: "offer-not-allowed" };
      const api = apiOf(facts);
      const reason = api ? api.refusal(args.agent) : "hook-setup-off";
      return reason ? { ok: false, reason } : { ok: true };
    },
    describe: (args, facts, lang = "ru") => ({ text: apiOf(facts)?.describe(op, args.agent, lang) ?? "", cost: null }),
    async run(args, ctx) {
      if (ctx.plugin) return { ok: false, error: "offer-not-allowed" };
      const api = apiOf(ctx.facts);
      return api ? api.start(op, args.agent, ctx.requester) : { ok: false, error: "hook-setup-off" };
    },
  };
}
