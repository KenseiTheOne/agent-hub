// hook.connect — installs the agent-hub plugin (the hook) into Claude Code or Codex through the agent's own CLI
// (lib/hook/setup.mjs). The answer comes at once ({started: true}); progress and the outcome — /state.hookSetup, event hook.setup.

import { setupPrimitive } from "./_hook-setup.mjs";

export const name = "hook.connect";
export const level = "confirm";
export const remoteAllowed = false;
export const appOnly = true;
export const { argsSchema, checkOffer, verifyFacts, describe, run } = setupPrimitive("connect");
