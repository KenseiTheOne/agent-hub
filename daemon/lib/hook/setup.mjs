// "Connect the hook" on a human's press (primitives hook.connect / hook.disconnect, service hook-setup): the hub runs the
// agent's own CLI — `claude plugin …`, `codex plugin …` — and never edits ~/.claude or ~/.codex itself.
//
// SETUP_AGENTS is the whole of what may be run: fixed argument lists, no shell, nothing from a request but the agent's id.
// The same lists give the commands shown before the confirmation and the one offered for copying, so what is shown,
// copied and run cannot drift apart.
//
// Why the marketplace is GitHub and not the installed hub's own folder (checked with claude 2.1.358 and codex 0.177.1 on
// temporary config folders): Codex resolves a local path when it is added, so `Versions/current/src` is remembered as
// `Versions/<label>/src`; once the hub prunes that version `codex plugin list` fails for every marketplace. Claude Code keeps
// the link and loads the plugin in place, but refuses the documented GitHub source afterwards (and the other way round), and
// the plugin stops loading when the hub is removed. A GitHub install is a copy in the agent's own cache: it depends neither on
// the hub's version nor on its folder.
//
// The CLI's own `plugin list --json` is asked only as part of a press (is it there already; did it really get installed).
// In between the hub knows what it did and what it heard:
//
//   status "unknown"       nothing was pressed and no event from this agent has come (the hook may still be installed)
//          "connected"     installed by a press, no event since: a new session is needed
//          "active"        an event from this agent has come (since the last press)
//          "disconnected"  removed by a press; sessions already open keep the hook until they end, so only the start of a
//                          new session brings the agent back to "active"
//
// connectedAt, disconnectedAt and heardAt survive a restart in <home>/hook-setup.json (0600, atomic; heardAt is written once
// per press, not per event). A failure is kept in memory only, until the next press or the first event.

import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, sep } from "node:path";
import { t } from "../i18n.mjs";
import { killTree, samePath, standardPath, treeSpawnOptions } from "../platform.mjs";
import { readJsonFile, writeJsonAtomic } from "../statefile.mjs";

export const HOOK_SETUP_FILE = "hook-setup.json";
export const HOOK_MARKETPLACE_SOURCE = "KenseiTheOne/agent-hub";
const MARKETPLACE = "agent-hub";
const PLUGIN = "agent-hub@agent-hub";

// bin — the program; places — where else it lives when it is not on PATH; home — the config key with the agent's folder,
// homeEnv — the variable that moves it, homeDir — its default name in ~; files — what the CLI changes there;
// find(list) — our plugin in the parsed `list` output: { on } | null (not installed).
export const SETUP_AGENTS = Object.freeze({
  claude: {
    title: "Claude Code",
    bin: "claude",
    places: [],
    home: "claudeHome",
    homeEnv: "CLAUDE_CONFIG_DIR",
    homeDir: ".claude",
    files: ["plugins", "settings.json"],
    list: ["plugin", "list", "--json"],
    connect: [["plugin", "marketplace", "add", HOOK_MARKETPLACE_SOURCE], ["plugin", "install", PLUGIN]],
    disconnect: [["plugin", "uninstall", PLUGIN], ["plugin", "marketplace", "remove", MARKETPLACE]],
    // user scope only: a project's own install says nothing about other folders. `errors` — it is listed but does not load
    find: (j) => {
      const p = Array.isArray(j) ? j.find((x) => x?.id === PLUGIN && (x.scope ?? "user") === "user") : undefined;
      return p ? { on: p.enabled === true && !(Array.isArray(p.errors) && p.errors.length) } : null;
    },
  },
  codex: {
    title: "Codex",
    bin: "codex",
    places: ["/Applications/Codex.app/Contents/Resources/codex"],
    home: "codexHome",
    homeEnv: "CODEX_HOME",
    homeDir: ".codex",
    files: ["config.toml", "plugins", ".tmp/marketplaces"],
    list: ["plugin", "list", "--json"],
    connect: [["plugin", "marketplace", "add", HOOK_MARKETPLACE_SOURCE], ["plugin", "add", PLUGIN]],
    disconnect: [["plugin", "remove", PLUGIN], ["plugin", "marketplace", "remove", MARKETPLACE]],
    find: (j) => {
      const p = Array.isArray(j?.installed) ? j.installed.find((x) => x?.pluginId === PLUGIN && x.installed !== false) : undefined;
      return p ? { on: p.enabled === true } : null;
    },
  },
});

// The commands of an operation as a person would type them. op — "connect" | "disconnect".
export const setupCommands = (agent, op) => SETUP_AGENTS[agent][op].map((argv) => [SETUP_AGENTS[agent].bin, ...argv].join(" "));

// Installing clones the marketplace: the CLI itself allows two attempts of 120 s (SSH, then HTTPS).
const DEFAULTS = Object.freeze({ stepTimeoutMs: 5 * 60_000, listTimeoutMs: 20_000 });
const OUTPUT_MAX = 64 * 1024;
const KILL_AFTER_MS = 2000;
// How often a CLI that appeared or went is looked for: /state answers from memory.
const FIND_MS = 60_000;

const ms = (v, def) => (Number.isFinite(v) && v >= 10 ? v : def);

// Why a step failed, from the CLI's own words; anything else is "failed" (the exit code goes to the journal).
const REASONS = [
  ["conflict", /source doesn't match|already added from a different source/i],
  ["old-cli", /unknown command|unrecognized subcommand|unknown option|unexpected argument/i],
  ["no-git", /git(?: executable)?(?: is|:)? (?:not found|not installed|command not found)|spawn git ENOENT|xcrun: error|xcode-select/i],
  ["network", /could not resolve host|unable to access|failed to connect|couldn't connect|network is (?:unreachable|down)|connection (?:refused|reset|timed out)|could not read from remote repository|ENOTFOUND|ETIMEDOUT|ECONNREFUSED|getaddrinfo/i],
  ["permission", /EACCES|EPERM|permission denied|operation not permitted|read-only file system/i],
];
export function failureReason(output) {
  return REASONS.find(([, re]) => re.test(output))?.[0] ?? "failed";
}

// The line of the output that says what went wrong, for the journal: no paths (folder names are private), no control characters.
export function failureDetail(output, dirs = []) {
  const lines = String(output).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
  let s = lines.find((l) => /error|fail|fatal|cannot|denied/i.test(l)) ?? lines.at(-1) ?? "";
  for (const d of [...dirs].filter(Boolean).sort((a, b) => b.length - a.length)) s = s.split(d).join("<path>");
  return s
    .replace(/(?<![\w:/.])~?\/[^\s'"`,;)]+/g, "<path>")
    .replace(/(?:<path>)+/g, "<path>")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .slice(0, 160);
}

function runnable(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// ctx — a service context; the core's internal bus event hook.seen feeds heard().
export class HookSetup {
  constructor(ctx, { now = () => Date.now() } = {}) {
    this.ctx = ctx;
    this.now = now;
    const cfg = ctx.config.services?.["hook-setup"] || {};
    this.stepTimeoutMs = ms(cfg.stepTimeoutMs, DEFAULTS.stepTimeoutMs);
    this.listTimeoutMs = ms(cfg.listTimeoutMs, DEFAULTS.listTimeoutMs);
    this.path = join(ctx.paths.home, HOOK_SETUP_FILE);
    this.saved = Object.fromEntries(Object.keys(SETUP_AGENTS).map((id) => [id, { connectedAt: null, disconnectedAt: null, heardAt: null }]));
    this.bins = {};
    this.busy = new Map(); // agent → "connect" | "disconnect"
    this.last = new Map(); // agent → { op, ok, result, reason?, at }
    this.children = new Set();
    this.stopped = false;
    this.sig = null;
    this.timer = null;
  }

  // Never throws: a file that cannot be read is "nothing pressed yet".
  load() {
    let v = null;
    try {
      v = readJsonFile(this.path);
    } catch {}
    for (const [id, rec] of Object.entries(this.saved))
      for (const k of Object.keys(rec)) {
        const s = v?.agents?.[id]?.[k];
        if (typeof s === "string" && Number.isFinite(Date.parse(s))) rec[k] = new Date(s).toISOString();
      }
    this.findAll();
    this.sig = JSON.stringify(this.state());
    this.timer = setInterval(() => {
      this.findAll();
      this.publish();
    }, FIND_MS);
    this.timer.unref?.();
    return this;
  }

  save() {
    try {
      writeJsonAtomic(this.path, { version: 1, agents: this.saved }, { mode: 0o600 });
    } catch (e) {
      this.ctx.journal.write({ type: "warning", detail: `hook-setup: ${String(e?.code || e?.message || e).slice(0, 80)}` });
    }
  }

  // ---------- the CLI ----------

  // A copied environment, minus what the hub and an agent session put there: the daemon may have been started from one.
  // The agent's folder is named only when it is not the default one: naming ~/.claude explicitly makes Claude Code keep
  // its state file elsewhere.
  env(agent) {
    const a = SETUP_AGENTS[agent];
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^(AGENTHUB_|CLAUDE|CODEX_|NODE_OPTIONS$)/.test(k)) env[k] = v;
    env.PATH = standardPath();
    const home = this.ctx.config[a.home];
    if (!samePath(home, join(homedir(), a.homeDir))) env[a.homeEnv] = home;
    return env;
  }

  // The same search the built-in plugins use for these programs. A test hub looks only into AGENTHUB_TEST_BIN_DIR, and only
  // when the agent's folder is not the person's real one: a stand never changes ~/.claude or ~/.codex.
  find(agent) {
    const a = SETUP_AGENTS[agent];
    const { config } = this.ctx;
    if (config.testMode) {
      if (!config.testBinDir || samePath(config[a.home], join(homedir(), a.homeDir))) return null;
      const p = join(config.testBinDir, a.bin);
      return runnable(p) ? p : null;
    }
    return [...standardPath().split(delimiter).filter(Boolean).map((d) => join(d, a.bin)), ...a.places].find(runnable) ?? null;
  }
  findAll() {
    for (const id of Object.keys(SETUP_AGENTS)) this.bins[id] = this.find(id);
  }

  // One run of the CLI: its own process group (git runs under it), nothing on stdin, at most OUTPUT_MAX of output kept.
  // → { code, stdout, output, timedOut }; never rejects.
  run(agent, bin, argv, timeoutMs) {
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let exit = null;
      const timers = [];
      const after = (fn, wait) => timers.push(setTimeout(fn, wait));
      let child;
      const done = (code) => {
        for (const x of timers) clearTimeout(x);
        this.children.delete(child);
        resolve({ code, stdout, output: `${stdout}\n${stderr}`, timedOut });
      };
      // the daemon is stopping: whatever comes after a killed command is not started
      if (this.stopped) return done(-1);
      try {
        const opts = { cwd: this.ctx.paths.home, env: this.env(agent), stdio: ["ignore", "pipe", "pipe"], ...treeSpawnOptions() };
        child = spawn(bin, argv, opts);
      } catch (e) {
        stderr = String(e?.code || "spawn");
        return done(-1);
      }
      this.children.add(child);
      child.stdout.setEncoding("utf8").on("data", (c) => (stdout = (stdout + c).slice(0, OUTPUT_MAX)));
      child.stderr.setEncoding("utf8").on("data", (c) => (stderr = (stderr + c).slice(0, OUTPUT_MAX)));
      child.on("error", (e) => {
        stderr += String(e?.code || "spawn");
        done(-1);
      });
      // a helper the CLI left behind may hold the pipes: the exit is the answer, the rest of the output gets a moment
      child.on("exit", (code) => {
        exit = code ?? -1;
        after(() => done(exit), 500);
      });
      child.on("close", () => done(exit ?? -1));
      after(() => {
        timedOut = true;
        killTree(child, "SIGTERM");
        after(() => {
          killTree(child, "SIGKILL");
          after(() => done(exit ?? -1), 1000);
        }, KILL_AFTER_MS);
      }, timeoutMs);
    });
  }

  // → { on } | null (not installed) | undefined (the CLI did not say: an old version, a broken marketplace)
  async installed(agent, bin) {
    const a = SETUP_AGENTS[agent];
    const r = await this.run(agent, bin, a.list, this.listTimeoutMs);
    if (r.code !== 0) return undefined;
    try {
      const j = JSON.parse(r.stdout);
      return j && typeof j === "object" ? a.find(j) : undefined;
    } catch {
      return undefined;
    }
  }

  // ---------- a press ----------

  // Why a press would be refused now; null — it may run.
  refusal(agent) {
    if (!SETUP_AGENTS[agent]) return "hook-no-agent";
    if (this.stopped) return "hook-setup-off";
    if (this.busy.has(agent)) return "hook-busy";
    this.bins[agent] = this.find(agent);
    return this.bins[agent] ? null : "hook-no-cli";
  }

  // Start the operation and answer at once: installing takes from a second to minutes, the outcome comes with hook.setup.
  // → { ok: true, started: true } | { ok: false, error }
  start(op, agent, peer = null) {
    const no = this.refusal(agent);
    if (no) return { ok: false, error: no };
    this.busy.set(agent, op);
    this.last.delete(agent);
    this.ctx.journal.write({ type: "hook-setup-start", op, agent, peer: peer?.class, pid: peer?.pid });
    this.publish();
    const began = this.now();
    this.job = this.perform(op, agent, this.bins[agent])
      .catch((e) => ({ ok: false, reason: "failed", detail: String(e?.code || e?.name || "error") }))
      .then((r) => {
        this.busy.delete(agent);
        if (this.stopped) return;
        this.finish(op, agent, r, this.now() - began);
      });
    return { ok: true, started: true };
  }

  // → { ok: true, result } | { ok: false, reason, step?, code?, detail? }
  async perform(op, agent, bin) {
    const a = SETUP_AGENTS[agent];
    const dirs = [this.ctx.paths.home, this.ctx.config[a.home], homedir(), tmpdir()];
    const step = async (argv) => {
      // a pause set while an earlier command ran: that one is over, the next is not started
      if (this.ctx.estop()) return { ok: false, reason: "paused" };
      const r = await this.run(agent, bin, argv, this.stepTimeoutMs);
      if (r.code === 0 && !r.timedOut) return { ok: true };
      return { ok: false, reason: r.timedOut ? "timeout" : failureReason(r.output), step: argv.slice(1, -1).join(" "), code: r.code, detail: failureDetail(r.output, dirs) };
    };
    const was = await this.installed(agent, bin);
    if (op === "connect") {
      if (was?.on) return { ok: true, result: "already-installed" };
      for (const argv of a.connect) {
        const r = await step(argv);
        if (!r.ok) return r;
      }
      // exit code 0 is the CLI's word that it ran; whether the plugin is there and on is its list
      const now = await this.installed(agent, bin);
      if (now === null || now?.on === false) return { ok: false, reason: "not-confirmed" };
      return { ok: true, result: "installed" };
    }
    const [remove, forget] = a.disconnect;
    if (was !== null) {
      const r = await step(remove);
      // "not installed" is what was asked for: only a plugin that is still listed (or a CLI that cannot say) is a failure
      if (!r.ok && (r.reason === "paused" || (await this.installed(agent, bin)) !== null)) return r;
    }
    // without the plugin the marketplace entry does nothing: one that is not there or cannot be removed is not a failure
    const r = await step(forget);
    return { ok: true, result: was === null ? "not-installed" : "removed", ...(r.ok ? {} : { detail: r.detail }) };
  }

  finish(op, agent, r, took) {
    const at = new Date(this.now()).toISOString();
    const rec = this.saved[agent];
    if (r.ok && op === "connect") {
      rec.disconnectedAt = null;
      // it was there all along and the hub hears it: nothing new to wait for
      if (r.result !== "already-installed" || !rec.heardAt) Object.assign(rec, { connectedAt: at, heardAt: null });
    } else if (r.ok) Object.assign(rec, { connectedAt: null, disconnectedAt: at, heardAt: null });
    if (r.ok) this.save();
    this.last.set(agent, { op, ok: r.ok, result: r.ok ? r.result : "failed", ...(r.ok ? {} : { reason: r.reason }), at });
    this.ctx.journal.write({ type: "hook-setup", op, agent, ok: r.ok, result: r.result ?? "failed", reason: r.reason, step: r.step, code: r.code, detail: r.detail, ms: took });
    this.publish();
  }

  // A verified hook event of this agent came (the core's internal event hook.seen: {agent, event, source}).
  heard({ agent, event, source } = {}) {
    const rec = this.saved[agent];
    if (!rec) return;
    if (rec.disconnectedAt) {
      if (event !== "SessionStart" || source !== "startup") return;
    } else if (rec.heardAt) return;
    Object.assign(rec, { disconnectedAt: null, heardAt: new Date(this.now()).toISOString() });
    // it works now, whatever the last press said
    if (this.last.get(agent)?.ok === false) this.last.delete(agent);
    this.save();
    this.publish();
  }

  // ---------- what is shown ----------

  status(agent) {
    const r = this.saved[agent];
    return r.disconnectedAt ? "disconnected" : r.heardAt ? "active" : r.connectedAt ? "connected" : "unknown";
  }

  // /state.hookSetup
  state() {
    return {
      agents: Object.entries(SETUP_AGENTS).map(([id, a]) => ({
        id,
        title: a.title,
        found: Boolean(this.bins[id]),
        status: this.status(id),
        busy: this.busy.get(id) ?? null,
        command: setupCommands(id, "connect").join(" && "),
        disconnectCommand: setupCommands(id, "disconnect").join(" && "),
        last: this.last.get(id) ?? null,
      })),
    };
  }

  publish() {
    if (this.stopped) return;
    const hookSetup = this.state();
    const sig = JSON.stringify(hookSetup);
    if (sig === this.sig) return;
    this.sig = sig;
    this.ctx.emit({ type: "hook.setup", hookSetup });
  }

  // The confirmation text: the commands and what they change, before anything runs.
  describe(op, agent, lang) {
    const a = SETUP_AGENTS[agent];
    const home = this.ctx.config[a.home];
    const user = homedir();
    const shown = home.startsWith(user + sep) ? "~" + home.slice(user.length) : home;
    const parts = [
      t(lang, `hook.${op}.run`, { commands: setupCommands(agent, op).join("\n") }),
      t(lang, `hook.${op}.changes`, { title: a.title, source: HOOK_MARKETPLACE_SOURCE, files: a.files.map((f) => `${shown}/${f}`).join(", ") }),
      t(lang, `hook.${op}.then.${agent}`),
    ];
    return parts.join("\n\n");
  }

  // A stop in the middle of a run ends the CLI: whether it got installed shows on the next press.
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    for (const c of this.children) killTree(c, "SIGTERM");
  }
}
