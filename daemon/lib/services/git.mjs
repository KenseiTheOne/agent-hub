// The git service: "is it committed, is it pushed" next to every live session — the `git` field of /state.sessions,
// /state.externalSessions and their events (docs/api.md), and which sessions work in the same working tree.
//
// Folders come from the session registries only: where a Claude Code session works now (workCwd — a session started in ~ usually
// goes to a project), otherwise where it started (cwd); agentCwd= of other agents' ones. The first of them in a working tree counts; reading
// them safely is lib/git.mjs. Nothing goes to disk: not to the journal, not to the metadata file given to plugins.
// Git runs once per working tree, not per session, at most CONCURRENCY at a time, and only:
//   - when a session appears or changes its folder;
//   - when a session's turn ends (busy → anything else: that is when it has just committed, or has not);
//   - otherwise every intervalMs (60 s) while an event stream is open (someone runs the app).
// A tree git does not read within the timeout is asked less and less often (up to MAX_BACKOFF_MS).
//
// The hint "same folder" counts live interactive sessions; a background run (`claude -p`) is not a neighbour. It is a hint:
// no notification, no part in the "can I shut down" verdict.
//
// Settings (config.json → services.git): enabled (false — no service, git is null everywhere), intervalMs (60 000, at least
// 10 000; in test mode at least 50; there also timeoutMs and gitPath).

import { homedir } from "node:os";
import { TIMEOUT_MS, findGit, findRoot, gitRunner, readTree, resolveFolder } from "../git.mjs";
import { isPrintArgv } from "../hook/agents.mjs";

export const name = "git";
const INTERVAL_MS = 60_000;
const MIN_INTERVAL_MS = 10_000;
// a turn's end and a frame right after it are one reading
const MIN_GAP_MS = 2000;
const MAX_BACKOFF_MS = 30 * 60_000;
// a folder found to be in a working tree is looked up again this often (git init in a subfolder, a removed worktree)
const FOLDER_TTL_MS = 10 * 60_000;
// no git, or no sandbox for it: look again after this long (the tools may get installed)
const NO_GIT_RETRY_MS = 10 * 60_000;
const CONCURRENCY = 2;
const FACT = "sessions.git";

const byFacts = new WeakMap(); // the fact cannot be removed: it answers from the core's current instance
const running = new Map(); // ctx → GitService

export class GitService {
  constructor(ctx) {
    this.ctx = ctx;
    const cfg = ctx.config.services?.git || {};
    const test = Boolean(ctx.config.testMode);
    this.intervalMs = Math.max(test ? 50 : MIN_INTERVAL_MS, Number(cfg.intervalMs) || INTERVAL_MS);
    this.minGapMs = test ? Math.min(MIN_GAP_MS, this.intervalMs) : MIN_GAP_MS;
    this.timeoutMs = test && Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : TIMEOUT_MS;
    this.gitPath = test && typeof cfg.gitPath === "string" ? cfg.gitPath : null;
    // plugins shorten folders with their own home (a synthetic one in tests)
    this.home = ctx.config.pluginHome || homedir();
    this.runner = null;
    this.runnerAt = 0;
    this.folders = new Map(); // folder as given → { root: undefined | null | path, next, fails, busy }
    this.trees = new Map(); // root → { info, at, fails, until, again, busy, timer }
    this.statuses = new Map(); // sessionId → last status
    this.background = new Map(); // "pid:startSec" → boolean
    this.sent = { claude: null, external: null };
    this.queue = [];
    this.active = 0;
    this.timer = null;
    this.pending = null;
    this.stopped = false;
    // the list in the event already carries the current fields (the core asks the fact)
    this.onSessions = () => this.changed("claude");
    this.onExternal = () => this.changed("external");
  }

  start() {
    this.ctx.on("sessions", this.onSessions);
    this.ctx.on("sessions.external", this.onExternal);
    // four looks per interval: a tree is read when its own interval has passed, soon after someone starts looking
    this.timer = setInterval(() => this.tick(), Math.max(25, this.intervalMs / 4));
    this.timer.unref?.();
    this.schedule();
  }
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    if (this.pending) clearImmediate(this.pending);
    this.queue = [];
    for (const t of this.trees.values()) clearTimeout(t.timer);
    this.ctx.off("sessions", this.onSessions);
    this.ctx.off("sessions.external", this.onExternal);
  }

  // ---------- sessions ----------
  // → [{ kind, id, folders, background, status }] — live sessions of both registries
  sessions() {
    const own = this.ctx.sessions.list().map((s) => ({ kind: "claude", id: s.sessionId, folders: [...new Set([s.workCwd, s.cwd])].filter(Boolean), status: s.status || null, background: this.isBackground(s) }));
    const others = this.ctx.sessions.externalEntries().map((s) => ({ kind: "external", id: s.sessionId, folders: [s.cwd].filter(Boolean), status: s.status || null, background: false }));
    return [...own, ...others];
  }
  // A run without a human: another kind than interactive, or -p/--print in its arguments (`claude -p` registers as interactive).
  isBackground(s) {
    if (s.kind && s.kind !== "interactive") return true;
    const k = `${s.pid}:${s.startSec ?? ""}`;
    let v = this.background.get(k);
    if (v === undefined) {
      try {
        v = isPrintArgv(this.ctx.facts.processArgv(s.pid));
      } catch {
        v = false;
      }
      this.background.set(k, v);
    }
    return v;
  }
  rootOf(s) {
    for (const f of s.folders) if (this.folders.get(f)?.root) return this.folders.get(f).root;
    return null;
  }

  // What the core puts into sessions[].git: Map(sessionId → git | null) for one registry.
  fields(kind) {
    const list = this.sessions();
    const inTree = new Map(); // root → ids of interactive sessions
    for (const s of list) {
      const root = s.background ? null : this.rootOf(s);
      if (root) inTree.set(root, [...(inTree.get(root) || []), s.id]);
    }
    const out = new Map();
    for (const s of list) {
      if (s.kind !== kind) continue;
      const root = this.rootOf(s);
      const info = root && this.trees.get(root)?.info;
      out.set(s.id, info ? { root: this.shortRoot(root), ...info, sharedWith: s.background ? [] : inTree.get(root).filter((id) => id !== s.id) } : null);
    }
    return out;
  }
  shortRoot(root) {
    const h = this.runner?.home;
    return h && root.startsWith(`${h}/`) ? `~${root.slice(h.length)}` : root;
  }

  signature(kind) {
    return JSON.stringify([...this.fields(kind)].filter(([, v]) => v));
  }
  changed(kind) {
    this.sent[kind] = this.signature(kind);
    this.schedule();
  }
  // Re-send a session list whose git fields changed since it was last sent.
  publish() {
    if (this.stopped) return;
    for (const kind of ["claude", "external"]) {
      const sig = this.signature(kind);
      if (sig === (this.sent[kind] ?? "[]")) continue;
      this.sent[kind] = sig; // before the event: it comes back to changed()
      this.ctx.sessions.publish(kind);
    }
  }

  // ---------- what to read ----------
  schedule() {
    if (this.pending || this.stopped) return;
    this.pending = setImmediate(() => {
      this.pending = null;
      if (!this.stopped) this.scan();
    });
  }
  // A session list changed: new folders, ended turns, folders and trees nobody works in any more.
  scan() {
    const list = this.sessions();
    const folders = new Set(list.flatMap((s) => s.folders));
    for (const f of [...this.folders.keys()]) if (!folders.has(f)) this.folders.delete(f);
    for (const f of folders) if (!this.folders.has(f)) this.lookUp(f);
    const before = this.statuses;
    this.statuses = new Map(list.map((s) => [s.id, s.status]));
    for (const s of list) if (before.get(s.id) === "busy" && s.status !== "busy") this.want(this.rootOf(s));
    this.dropTrees();
    const alive = new Set(this.ctx.sessions.list().map((s) => `${s.pid}:${s.startSec ?? ""}`));
    for (const k of [...this.background.keys()]) if (!alive.has(k)) this.background.delete(k);
    this.publish();
  }
  dropTrees() {
    const used = new Set([...this.folders.values()].map((f) => f.root).filter(Boolean));
    for (const [r, t] of [...this.trees]) {
      if (used.has(r)) continue;
      clearTimeout(t.timer);
      this.trees.delete(r);
    }
  }
  tick() {
    if (!(Number(this.ctx.facts.eventStreams?.() ?? 0) > 0)) return; // nobody is looking
    const now = Date.now();
    for (const [folder, f] of this.folders) if (now >= f.next) this.lookUp(folder);
    for (const [root, t] of this.trees) if (now - t.at >= this.intervalMs) this.want(root);
  }
  backoff(fails) {
    return Math.min(Math.max(MAX_BACKOFF_MS, this.intervalMs), this.intervalMs * 2 ** Math.min(fails, 20));
  }

  // git and its sandbox, looked for again once in a while when absent. → runner | null
  git() {
    const now = Date.now();
    if (!this.runner && now >= this.runnerAt) {
      this.runner = gitRunner({ git: this.gitPath ? findGit({ candidates: [this.gitPath] }) : findGit(), home: this.home });
      if (!this.runner) this.noGit("no-git");
    }
    return this.runner;
  }
  noGit(why) {
    this.runner = null;
    // said once per daemon: every retry would only repeat it
    if (!this.runnerAt) this.ctx.journal.write({ type: "git-off", reason: why });
    this.runnerAt = Date.now() + NO_GIT_RETRY_MS;
  }

  lookUp(folder) {
    const f = this.folders.get(folder) || { root: undefined, next: 0, fails: 0, busy: false };
    this.folders.set(folder, f);
    if (f.busy) return;
    f.busy = true;
    this.run(async () => {
      const runner = this.git();
      const real = runner ? await resolveFolder(folder, { home: runner.home }) : { ok: false };
      const r = real.ok ? await findRoot(runner, real.path, { timeoutMs: this.timeoutMs }) : { root: null };
      if (r.error === "no-sandbox") this.noGit(r.error);
      f.busy = false;
      f.fails = r.error === "timeout" ? f.fails + 1 : 0;
      // a slow moment does not take a folder out of the tree it is known to be in
      if (!(r.error === "timeout" && f.root)) f.root = r.root ?? null;
      f.next = Date.now() + (f.fails ? this.backoff(f.fails) : f.root ? Math.max(FOLDER_TTL_MS, this.intervalMs) : this.intervalMs);
      if (this.folders.get(folder) !== f) return; // the session is gone meanwhile
      if (f.root && !this.trees.has(f.root)) this.want(f.root);
      this.dropTrees();
      this.publish(); // a folder that joined a tree already read
    });
  }
  // Read a tree as soon as its gap and backoff allow; several wishes meanwhile are one reading.
  want(root) {
    if (!root || this.stopped) return;
    let t = this.trees.get(root);
    if (!t) this.trees.set(root, (t = { info: null, at: 0, fails: 0, until: 0, again: false, busy: false, timer: null }));
    if (t.busy) {
      t.again = true;
      return;
    }
    if (t.timer) return;
    const wait = Math.max(t.until, t.at + this.minGapMs) - Date.now();
    if (wait > 0) {
      t.timer = setTimeout(() => {
        t.timer = null;
        this.want(root);
      }, wait);
      t.timer.unref?.();
      return;
    }
    t.busy = true;
    this.run(async () => {
      t.again = false; // wishes that came while it stood in the queue are this reading
      const runner = this.git();
      const r = runner ? await readTree(runner, root, { timeoutMs: this.timeoutMs }) : { info: null, slow: false };
      if (r.error) this.noGit(r.error);
      t.busy = false;
      t.at = Date.now();
      t.info = r.info;
      // not read (a broken or removed repository) or too slow: 2, 4, 8… intervals
      t.fails = r.slow || !r.info ? t.fails + 1 : 0;
      t.until = t.fails ? t.at + this.backoff(t.fails) : 0;
      if (this.trees.get(root) !== t) return;
      if (!r.info) for (const f of this.folders.values()) if (f.root === root) f.next = 0; // is it still a repository?
      if (t.again) this.want(root);
      this.publish();
    });
  }

  // At most CONCURRENCY readings at once.
  run(job) {
    this.queue.push(job);
    this.pump();
  }
  pump() {
    while (this.active < CONCURRENCY && this.queue.length && !this.stopped) {
      const job = this.queue.shift();
      this.active++;
      job()
        .catch((e) => this.ctx.journal.write({ type: "warning", detail: `git: ${String(e?.code || e?.name || "error").slice(0, 60)}` }))
        .finally(() => {
          this.active--;
          this.pump();
        });
    }
  }
}

export async function start(ctx) {
  const svc = new GitService(ctx);
  running.set(ctx, svc);
  byFacts.set(ctx.facts, svc);
  try {
    ctx.facts.provide(FACT, (kind) => byFacts.get(ctx.facts)?.fields(kind) ?? null);
  } catch {} // already there from a previous start in this core
  svc.start();
}

export async function stop(ctx) {
  for (const [c, svc] of [...running]) {
    if (ctx && c !== ctx) continue;
    svc.stop();
    running.delete(c);
    if (byFacts.get(c.facts) === svc) byFacts.delete(c.facts);
  }
}
