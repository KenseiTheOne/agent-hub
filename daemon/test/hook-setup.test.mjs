// Connecting the hook with a button (lib/hook/setup.mjs, primitives hook.connect / hook.disconnect): what is run, the
// confirmation before it, the outcomes and who may press. The CLIs are doubles in AGENTHUB_TEST_BIN_DIR; nothing goes to the
// network, and the real claude and codex are never started.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { failureDetail, failureReason, HOOK_SETUP_FILE, HookSetup, setupCommands } from "../lib/hook/setup.mjs";
import { HOOK_INSTALL_COMMAND } from "../lib/hook/seen.mjs";
import { curl, ensureNative, FILE_MODES, onlyDarwin, req, startHub, tempHome, cleanup, waitFor, writePlugin } from "./helpers.mjs";

const APP = { class: "app", pid: 10 };
const posix = { skip: process.platform === "win32" ? "the CLI doubles are shell scripts" : false };

// A double of both CLIs. Its state is files in the agent's folder ($CLAUDE_CONFIG_DIR / $CODEX_HOME): `market`, `plugin`;
// every call is a line in <bin>/calls.log; behaviour is switched by files in <bin>: fail-<word>, hang-<word>, no-list.
const DOUBLE = `#!/bin/sh
D="$(dirname "$0")"
N="$(basename "$0")"
if [ "$N" = claude ]; then H="$CLAUDE_CONFIG_DIR"; else H="$CODEX_HOME"; fi
[ -n "$H" ] || { echo "no folder" >> "$D/calls.log"; exit 9; }
echo "$N $*" >> "$D/calls.log"
env > "$D/env.log"
key="$2"; [ "$2" = marketplace ] && key="marketplace-$3"
[ -f "$D/hang-$key" ] && { sleep 30 & echo $! > "$D/hung.pid"; wait; }
if [ -f "$D/fail-$key" ]; then cat "$D/fail-$key" >&2; exit 1; fi
case "$key" in
  list)
    [ -f "$D/no-list" ] && { echo "error: unknown option '--json'" >&2; exit 1; }
    on=true; [ -f "$H/plugin-off" ] && on=false
    if [ "$N" = claude ]; then
      [ -f "$H/plugin" ] && echo "[{\\"id\\":\\"agent-hub@agent-hub\\",\\"scope\\":\\"user\\",\\"enabled\\":$on}]" || echo "[]"
    else
      [ -f "$H/plugin" ] && echo "{\\"installed\\":[{\\"pluginId\\":\\"agent-hub@agent-hub\\",\\"installed\\":true,\\"enabled\\":$on}],\\"available\\":[]}" || echo '{"installed":[],"available":[]}'
    fi ;;
  marketplace-add) touch "$H/market" ;;
  marketplace-remove) [ -f "$H/market" ] || { echo "Marketplace 'agent-hub' not found" >&2; exit 1; }; rm "$H/market" ;;
  install|add) [ -f "$H/market" ] || exit 1; [ -f "$D/lie" ] || touch "$H/plugin"; rm -f "$H/plugin-off" ;;
  uninstall|remove) [ -f "$H/plugin" ] || { echo "not found in installed plugins" >&2; exit 1; }; rm "$H/plugin" ;;
esac
`;

async function hub({ clis = ["claude", "codex"], services = "hook-setup", cfg = {}, ...rest } = {}) {
  const bin = tempHome("ah-bin-");
  for (const n of clis) writePlugin(bin, n, DOUBLE);
  const h = await startHub({ services, env: { AGENTHUB_TEST_BIN_DIR: bin, AGENTHUB_SYSTEM_LANG: "en" }, overrides: { services: { "hook-setup": cfg } }, ...rest });
  const events = [];
  h.core.on("hook.setup", (e) => events.push(e.hookSetup));
  const agent = (id = "claude") => h.core.snapshot().hookSetup.agents.find((a) => a.id === id);
  return {
    ...h,
    bin,
    events,
    agent,
    set: (name, text = "") => writeFileSync(join(bin, name), text),
    calls: () => (existsSync(join(bin, "calls.log")) ? readFileSync(join(bin, "calls.log"), "utf8").trim().split("\n") : []),
    journal: () => h.core.journal.tail(200),
    // the whole press: the question, the answer, the outcome
    async press(op, id = "claude", peer = APP) {
      const args = { agent: id };
      const asked = await h.core.invoke({ id: `hook.${op}`, args, peer });
      if (asked.status !== 428) return { asked };
      const run = await h.core.invoke({ id: `hook.${op}`, args, confirmToken: asked.body.token, peer });
      await waitFor(() => !agent(id).busy, { label: `${op} ${id} to end` });
      return { asked, run };
    },
    async stop() {
      await h.stop();
      cleanup(bin);
    },
  };
}

test("the commands shown, copied and run are one list; the Claude Code one is /state.hook.installCommand", () => {
  assert.equal(HOOK_INSTALL_COMMAND, setupCommands("claude", "connect").join(" && "));
  assert.deepEqual(setupCommands("codex", "connect"), ["codex plugin marketplace add KenseiTheOne/agent-hub", "codex plugin add agent-hub@agent-hub"]);
  // the hook's README documents the same Codex commands
  const readme = readFileSync(join(import.meta.dirname, "..", "..", "claude-plugin", "README.md"), "utf8");
  for (const c of [...setupCommands("claude", "connect"), ...setupCommands("codex", "connect")]) assert.ok(readme.includes(c), c);
});

test("connect Claude Code: nothing runs before the confirmation, which names the commands and the files; then installed", posix, async () => {
  const h = await hub();
  try {
    assert.deepEqual(h.agent(), {
      id: "claude", title: "Claude Code", found: true, status: "unknown", busy: null,
      command: HOOK_INSTALL_COMMAND,
      disconnectCommand: "claude plugin uninstall agent-hub@agent-hub && claude plugin marketplace remove agent-hub",
      last: null,
    });
    const asked = await h.core.invoke({ id: "hook.connect", args: { agent: "claude" }, peer: APP });
    assert.equal(asked.status, 428);
    assert.equal(asked.body.level, "confirm");
    for (const c of setupCommands("claude", "connect")) assert.ok(asked.body.text.includes(c), c);
    assert.ok(asked.body.text.includes(`${h.claudeHome}/plugins, ${h.claudeHome}/settings.json`), "the folder this hub works with");
    assert.match(asked.body.text, /new ones pick the hook up/);
    assert.deepEqual(h.calls(), [], "asking runs nothing");
    assert.equal((await h.core.invoke({ id: "hook.connect", args: { agent: "codex" }, confirmToken: asked.body.token, peer: APP })).body.error, "confirm:invalid", "a token is for one agent");
    assert.deepEqual(h.calls(), []);

    const { run } = await h.press("connect");
    assert.deepEqual(run.body, { ok: true, result: { ok: true, started: true } });
    assert.deepEqual(h.calls(), ["claude plugin list --json", "claude plugin marketplace add KenseiTheOne/agent-hub", "claude plugin install agent-hub@agent-hub", "claude plugin list --json"]);
    const a = h.agent();
    assert.equal(a.status, "connected");
    assert.deepEqual([a.last.op, a.last.ok, a.last.result, a.last.reason], ["connect", true, "installed", undefined]);
    // the app hears the start and the end; /state.hook keeps its meaning — no event has come
    assert.deepEqual(h.events.map((e) => [e.agents[0].busy, e.agents[0].status]), [["connect", "unknown"], [null, "connected"]]);
    assert.equal(h.core.snapshot().hook.installed, false);
    const j = h.journal();
    assert.deepEqual(j.filter((e) => e.type === "hook-setup-start").map((e) => [e.op, e.agent, e.peer, e.pid]), [["connect", "claude", "app", 10]]);
    assert.deepEqual(j.filter((e) => e.type === "hook-setup").map((e) => [e.op, e.agent, e.ok, e.result]), [["connect", "claude", true, "installed"]]);
    // the CLI gets a plain environment: nothing of the hub or of an agent session the daemon was started from
    const env = readFileSync(join(h.bin, "env.log"), "utf8");
    assert.doesNotMatch(env, /^(AGENTHUB_|NODE_OPTIONS|CLAUDECODE|CLAUDE_CODE)/m);
    if (FILE_MODES) assert.equal((statSync(join(h.home, HOOK_SETUP_FILE)).mode & 0o777).toString(8), "600");
  } finally {
    await h.stop();
  }
});

test("connect Codex: its own commands and folder; the question says Codex will ask to review the hooks", posix, async () => {
  const h = await hub();
  try {
    const { asked } = await h.press("connect", "codex");
    assert.match(asked.body.text, /Hooks need review/);
    assert.ok(asked.body.text.includes(`${h.codexHome}/config.toml`));
    assert.deepEqual(h.calls().slice(1, 3), setupCommands("codex", "connect"));
    assert.equal(h.agent("codex").status, "connected");
    assert.equal(h.agent("claude").status, "unknown", "one agent says nothing about the other");
  } finally {
    await h.stop();
  }
});

test("already installed is a success and changes nothing; a plugin turned off is installed again", posix, async () => {
  const h = await hub();
  try {
    writeFileSync(join(h.claudeHome, "plugin"), "");
    await h.press("connect");
    assert.deepEqual(h.calls(), ["claude plugin list --json"]);
    assert.equal(h.agent().last.result, "already-installed");
    assert.equal(h.agent().status, "connected");
    writeFileSync(join(h.claudeHome, "plugin-off"), "");
    await h.press("connect");
    assert.equal(h.agent().last.result, "installed");
    // a CLI without `list --json` cannot say: the install commands decide
    h.set("no-list");
    await h.press("connect");
    assert.equal(h.agent().last.result, "installed");
  } finally {
    await h.stop();
  }
});

test("no CLI: found is false and the press is refused before the confirmation", posix, async () => {
  const h = await hub({ clis: ["claude"] });
  try {
    assert.equal(h.agent("codex").found, false);
    const { asked } = await h.press("connect", "codex");
    assert.deepEqual([asked.status, asked.body.error], [409, "facts:hook-no-cli"]);
    // no service — closed
    const bare = await startHub();
    try {
      assert.equal((await bare.core.invoke({ id: "hook.connect", args: { agent: "claude" }, peer: APP })).body.error, "facts:hook-setup-off");
    } finally {
      await bare.stop();
    }
    assert.equal((await h.core.invoke({ id: "hook.connect", args: { agent: "other" }, peer: APP })).body.error, "args:agent:pattern");
  } finally {
    await h.stop();
  }
});

test("a test hub never reaches the real CLIs or the person's own agent folder", () => {
  const find = (config) => HookSetup.prototype.find.call({ ctx: { config } }, "claude");
  assert.equal(find({ testMode: true, testBinDir: null, claudeHome: "/tmp/x" }), null, "no doubles — nothing to run");
  const bin = tempHome("ah-bin-");
  try {
    writePlugin(bin, "claude", DOUBLE);
    assert.equal(find({ testMode: true, testBinDir: bin, claudeHome: join(homedir(), ".claude") }), null, "the real ~/.claude");
    assert.equal(find({ testMode: true, testBinDir: bin, claudeHome: join(bin, "c") }), join(bin, "claude"));
  } finally {
    cleanup(bin);
  }
});

test("a failure: a reason code for the shell, no paths and no raw output; the next step is not run; the state stays", posix, async () => {
  const h = await hub();
  try {
    h.set("fail-marketplace-add", `Cloning into '${h.claudeHome}/plugins/marketplaces/x'...\nfatal: unable to access 'https://github.com/KenseiTheOne/agent-hub.git/': Could not resolve host: github.com\n`);
    const { run } = await h.press("connect");
    assert.equal(run.body.ok, true, "the press itself went through; the outcome is in the state");
    const a = h.agent();
    assert.deepEqual([a.status, a.last.ok, a.last.result, a.last.reason], ["unknown", false, "failed", "network"]);
    assert.deepEqual(Object.keys(a.last).sort(), ["at", "ok", "op", "reason", "result"], "no output in /state");
    assert.equal(h.calls().length, 2);
    const rec = h.journal().find((e) => e.type === "hook-setup");
    assert.deepEqual([rec.ok, rec.reason, rec.step, rec.code], [false, "network", "marketplace add", 1]);
    assert.ok(rec.detail.includes("Could not resolve host") && !rec.detail.includes(h.home));
    assert.equal(existsSync(join(h.home, HOOK_SETUP_FILE)), false);
    // exit code 0 without the plugin in the list is not a success
    rmSync(join(h.bin, "fail-marketplace-add"));
    h.set("lie");
    await h.press("connect");
    assert.deepEqual([h.agent().last.result, h.agent().last.reason], ["failed", "not-confirmed"]);
  } finally {
    await h.stop();
  }
});

test("failureReason and failureDetail on the CLIs' own words", () => {
  const cases = {
    conflict: `✘ Failed to add marketplace: Cannot add marketplace "agent-hub": its source doesn't match its extraKnownMarketplaces entry in user or managed settings`,
    "old-cli": "error: unrecognized subcommand 'plugin'",
    network: "fatal: unable to access 'https://github.com/x.git/': Failed to connect to 127.0.0.1 port 1",
    "no-git": "Error: spawn git ENOENT",
    permission: "EACCES: permission denied, mkdir '/Users/u/.claude/plugins'",
    failed: "something else",
  };
  for (const [reason, text] of Object.entries(cases)) assert.equal(failureReason(text), reason, text);
  // an SSH refusal followed by a failed HTTPS clone is the network, not file permissions
  assert.equal(failureReason("git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository."), "network");
  assert.equal(failureDetail("\x1b[31mError: git clone https://github.com/a/b.git /Users/u/.codex/.tmp/x failed\x1b[0m"), "Error: git clone https://github.com/a/b.git <path> failed");
  assert.equal(failureDetail("fatal: cannot write /Users/u/My Hub/x", ["/Users/u/My Hub"]), "fatal: cannot write <path>");
});

test("a CLI that hangs is ended with its children; the reason is timeout and the button works again", posix, async () => {
  const h = await hub({ cfg: { stepTimeoutMs: 300 } });
  try {
    h.set("hang-marketplace-add");
    await h.press("connect");
    assert.deepEqual([h.agent().last.result, h.agent().last.reason], ["failed", "timeout"]);
    const pid = Number(readFileSync(join(h.bin, "hung.pid"), "utf8"));
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, { label: "the CLI's child to be gone" });
    assert.equal((await h.core.invoke({ id: "hook.connect", args: { agent: "claude" }, peer: APP })).status, 428);
  } finally {
    await h.stop();
  }
});

test("presses at the same time: one runs, the other is refused; the other agent is independent", posix, async () => {
  const h = await hub({ cfg: { stepTimeoutMs: 1500 } });
  try {
    const ask = (id) => h.core.invoke({ id: "hook.connect", args: { agent: id }, peer: APP });
    const [t1, t2, x] = await Promise.all([ask("claude"), ask("claude"), ask("codex")]);
    h.set("hang-marketplace-add");
    const go = (id, t) => h.core.invoke({ id: "hook.connect", args: { agent: id }, confirmToken: t.body.token, peer: APP });
    const [r1, r2, rx] = await Promise.all([go("claude", t1), go("claude", t2), go("codex", x)]);
    assert.deepEqual([r1, r2].map((r) => (r.body.ok ? "started" : r.body.error || r.body.result?.error)).sort(), ["hook-busy", "started"]);
    assert.equal(rx.body.ok, true);
    assert.equal((await ask("claude")).body.error, "facts:hook-busy");
    assert.equal((await h.core.invoke({ id: "hook.disconnect", args: { agent: "claude" }, peer: APP })).body.error, "facts:hook-busy");
    await waitFor(() => !h.agent().busy && !h.agent("codex").busy);
    assert.equal(h.calls().filter((c) => c === "claude plugin marketplace add KenseiTheOne/agent-hub").length, 1);
  } finally {
    await h.stop();
  }
});

test("only the app may press: cli, hook and bridge are refused, and so is a paused hub", posix, async () => {
  const h = await hub();
  try {
    for (const op of ["hook.connect", "hook.disconnect"]) {
      for (const cls of ["cli", "hook", "bridge"]) {
        const r = await h.core.invoke({ id: op, args: { agent: "claude" }, peer: { class: cls, pid: 20 } });
        assert.deepEqual([r.status, r.body.error], [403, `peer:${cls}`], `${op} ${cls}`);
      }
    }
    h.core.setEstop(true, APP);
    assert.equal((await h.core.invoke({ id: "hook.connect", args: { agent: "claude" }, peer: APP })).status, 423);
    assert.deepEqual(h.calls(), []);
  } finally {
    await h.stop();
  }
});

test("over the socket a process that is not the app gets 403", { skip: onlyDarwin("peercred") }, async () => {
  ensureNative();
  const h = await hub();
  try {
    const r = await curl(h.sock, "POST", "/actions/hook.connect", { args: { agent: "claude" } });
    assert.deepEqual([r.status, r.body.error], [403, "peer:cli"]);
    assert.ok((await req(h.sock, "GET", "/state")).body.hookSetup.agents.length === 2);
    assert.deepEqual(h.calls(), []);
  } finally {
    await h.stop();
  }
});

test("a plugin gets no button for it, built-in ones included, and cannot press it", posix, async () => {
  const dir = tempHome("ah-plug-");
  writePlugin(dir, "x.1h.sh", `#!/bin/sh\n# <agenthub.effects>hook.connect,hook.disconnect</agenthub.effects>\necho "X"\necho "---"\necho "Go | effect='hook.connect claude'"\necho "Row"\n`);
  const h = await hub({ pluginsDir: dir });
  try {
    await waitFor(() => h.core.snapshot().plugins[0]?.frame || h.core.snapshot().plugins[0]?.items?.length || h.journal().some((e) => e.type === "warning" && e.plugin === "x"));
    assert.equal([...h.core.offers.values()].some((o) => String(o.primitive).startsWith("hook.")), false);
    assert.ok(h.journal().some((e) => e.type === "warning" && /hook\.connect/.test(e.detail)));
    const prim = h.core.primitives.get("hook.connect");
    assert.deepEqual(prim.verifyFacts({ agent: "claude" }, h.core.facts, { plugin: "x" }), { ok: false, reason: "offer-not-allowed" });
    assert.deepEqual(await prim.run({ agent: "claude" }, { plugin: "x", facts: h.core.facts }), { ok: false, error: "offer-not-allowed" });
    assert.deepEqual(h.calls(), []);
  } finally {
    await h.stop();
    cleanup(dir);
  }
});

test("connected becomes active with the first event of that agent, once; it survives a restart", posix, async () => {
  const h = await hub();
  const file = join(h.home, HOOK_SETUP_FILE);
  const event = (event, agent = "claude", source) => h.core.handleHook({ hook_event_name: event, session_id: "s", ...(source ? { source } : {}) }, agent === "claude" ? { class: "hook", agent, agentPid: 1, claudePid: 1 } : { class: "hook", agent, agentPid: 1 });
  try {
    await h.press("connect");
    await event("Stop", "codex");
    assert.equal(h.agent("codex").status, "active", "an event is enough, whoever installed the hook");
    assert.equal(h.agent().status, "connected");
    await event("Stop");
    assert.equal(h.agent().status, "active");
    const text = readFileSync(file, "utf8");
    await new Promise((r) => setTimeout(r, 5));
    await event("Stop");
    assert.equal(readFileSync(file, "utf8"), text, "written once, not per event");
    // pressing again on a hook that is there and heard asks for no new session
    await h.press("connect");
    assert.deepEqual([h.agent().last.result, h.agent().status], ["already-installed", "active"]);
    const again = new HookSetup({ config: h.config, paths: h.config.paths, journal: { write() {} } }).load();
    again.stop();
    assert.deepEqual([again.status("claude"), again.status("codex")], ["active", "active"]);
    // a broken file is "nothing pressed yet"
    writeFileSync(file, "{");
    const bad = new HookSetup({ config: h.config, paths: h.config.paths, journal: { write() {} } }).load();
    bad.stop();
    assert.equal(bad.status("claude"), "unknown");
  } finally {
    await h.stop();
  }
});

test("disconnect: asked, the reverse commands, sessions still open do not bring it back; not installed is a success", posix, async () => {
  const h = await hub();
  const event = (event, source) => h.core.handleHook({ hook_event_name: event, session_id: "s", ...(source ? { source } : {}) }, { class: "hook", agent: "claude", agentPid: 1, claudePid: 1 });
  try {
    await h.press("connect");
    const before = h.calls().length;
    const { asked } = await h.press("disconnect");
    for (const c of setupCommands("claude", "disconnect")) assert.ok(asked.body.text.includes(c), c);
    assert.deepEqual(h.calls().slice(before), ["claude plugin list --json", ...setupCommands("claude", "disconnect")]);
    assert.deepEqual([h.agent().status, h.agent().last.result], ["disconnected", "removed"]);
    await event("Stop");
    await event("SessionStart", "clear");
    assert.equal(h.agent().status, "disconnected", "an open session keeps the hook until it ends");
    await event("SessionStart", "startup");
    assert.equal(h.agent().status, "active", "a new session has it: installed again outside the hub");
    await h.press("disconnect");
    assert.deepEqual([h.agent().status, h.agent().last.ok, h.agent().last.result], ["disconnected", true, "not-installed"]);
    // the plugin is still listed after a failed uninstall — a failure
    mkdirSync(h.claudeHome, { recursive: true });
    writeFileSync(join(h.claudeHome, "plugin"), "");
    h.set("fail-uninstall", "EACCES: permission denied");
    await h.press("disconnect");
    assert.deepEqual([h.agent().last.result, h.agent().last.reason], ["failed", "permission"]);
  } finally {
    await h.stop();
  }
});

test("a pause set during the run stops before the next command; a daemon stop ends the CLI", posix, async () => {
  const h = await hub({ cfg: { stepTimeoutMs: 20_000 } });
  try {
    h.set("hang-marketplace-add");
    const asked = await h.core.invoke({ id: "hook.connect", args: { agent: "claude" }, peer: APP });
    await h.core.invoke({ id: "hook.connect", args: { agent: "claude" }, confirmToken: asked.body.token, peer: APP });
    const pidFile = join(h.bin, "hung.pid");
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim());
    h.core.setEstop(true, APP);
    process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM"); // the first command ends by itself
    await waitFor(() => !h.agent().busy);
    assert.equal(h.agent().last.reason, "paused");
    assert.equal(h.calls().length, 2);
  } finally {
    await h.stop();
  }
  const g = await hub({ cfg: { stepTimeoutMs: 20_000 } });
  g.set("hang-marketplace-add");
  const asked = await g.core.invoke({ id: "hook.connect", args: { agent: "claude" }, peer: APP });
  await g.core.invoke({ id: "hook.connect", args: { agent: "claude" }, confirmToken: asked.body.token, peer: APP });
  const pidFile = join(g.bin, "hung.pid");
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim());
  const pid = Number(readFileSync(pidFile, "utf8"));
  await g.stop();
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }, { label: "the CLI's child to be gone after a stop" });
});
