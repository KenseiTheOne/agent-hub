// Git at the session: reading a working tree (lib/git.mjs) on real temporary repositories — also hostile ones, whose config
// tries to run programs — and the git service (lib/services/git.mjs): the git field of /state.sessions and
// /state.externalSessions, sessions in the same folder, when a tree is read again. Temp directories only, no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DIRTY_CAP, driverOverrides, findGit, findRoot, gitRunner, isProtected, readTree, resolveFolder, runGit, statusCollector } from "../lib/git.mjs";
import { GitService } from "../lib/services/git.mjs";
import { cleanup, onlyDarwin, req, startHub, tempHome, waitFor } from "./helpers.mjs";

const mac = { skip: onlyDarwin("sandbox-exec") || (findGit() ? false : "git is not installed") };

// git as a person runs it, away from this machine's own settings
function git(dir, ...args) {
  return execFileSync(findGit(), ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    env: { PATH: "/usr/bin:/bin", HOME: "/var/empty", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}
function repo(dir, { commit = true } = {}) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  if (commit) {
    writeFileSync(join(dir, "a.txt"), "one\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "first");
  }
  return dir;
}
function commit(dir, name = "a.txt", text = `${Math.random()}\n`) {
  writeFileSync(join(dir, name), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", name);
}
// A repository with a published branch: a bare "server" next to it.
function published(home, name) {
  const dir = repo(join(home, name));
  git(home, "init", "-q", "--bare", "-b", "main", `${name}.git`);
  git(dir, "remote", "add", "origin", join(home, `${name}.git`));
  git(dir, "push", "-qu", "origin", "main");
  return dir;
}
const info = async (home, dir, opts) => (await readTree(gitRunner({ home }), dir, opts)).info;

// ---------- reading a tree ----------
test("git: clean, changed and untracked files, ahead and behind, the last tag and commits after it", mac, async () => {
  const home = tempHome("ah-git-");
  try {
    const dir = published(home, "app");
    assert.deepEqual(await info(home, dir), { branch: "main", dirty: 0, ahead: 0, behind: 0, upstream: true, tag: null, sinceTag: null });
    writeFileSync(join(dir, "a.txt"), "changed\n");
    writeFileSync(join(dir, "staged.txt"), "x");
    git(dir, "add", "staged.txt");
    mkdirSync(join(dir, "new"));
    writeFileSync(join(dir, "new", "1"), "");
    writeFileSync(join(dir, "new", "2"), "");
    assert.equal((await info(home, dir)).dirty, 3, "a new folder counts as one, like in git status");
    git(dir, "tag", "v1.0-rc-2");
    commit(dir);
    commit(dir);
    assert.deepEqual(await info(home, dir), { branch: "main", dirty: 0, ahead: 2, behind: 0, upstream: true, tag: "v1.0-rc-2", sinceTag: 2 });
    git(dir, "push", "-q");
    git(dir, "reset", "-q", "--hard", "HEAD~1");
    commit(dir, "mine");
    const st = await info(home, dir);
    assert.deepEqual([st.ahead, st.behind, st.sinceTag], [1, 1, 2]);
    // merged and deleted on the server: the branch was published, what is not pushed is unknown
    git(dir, "update-ref", "-d", "refs/remotes/origin/main");
    const gone = await info(home, dir);
    assert.deepEqual([gone.upstream, gone.ahead, gone.behind], [true, null, null]);
  } finally {
    cleanup(home);
  }
});

test("git: no upstream, a detached HEAD, a repository without commits, not a repository, a bare one", mac, async () => {
  const home = tempHome("ah-git-");
  try {
    const run = gitRunner({ home });
    const dir = repo(join(home, "local"));
    git(dir, "checkout", "-qb", "feature/x");
    assert.deepEqual(await info(home, dir), { branch: "feature/x", dirty: 0, ahead: null, behind: null, upstream: false, tag: null, sinceTag: null });
    git(dir, "checkout", "-q", "--detach");
    assert.equal((await info(home, dir)).branch, null);
    const empty = repo(join(home, "empty"), { commit: false });
    writeFileSync(join(empty, "x"), "");
    assert.deepEqual(await info(home, empty), { branch: "main", dirty: 1, ahead: null, behind: null, upstream: false, tag: null, sinceTag: null });
    mkdirSync(join(home, "plain"));
    assert.deepEqual(await findRoot(run, join(home, "plain")), { root: null });
    git(home, "init", "-q", "--bare", "b.git");
    assert.deepEqual(await findRoot(run, join(home, "b.git")), { root: null });
    // a branch name with a bidi override reaches the UI without it
    git(dir, "checkout", "-qb", "a‮b");
    assert.equal((await info(home, dir)).branch, "a b");
  } finally {
    cleanup(home);
  }
});

test("git: the tree of a subfolder; worktrees of one repository are different trees; a home folder kept in git is not a tree", mac, async () => {
  const home = tempHome("ah-git-");
  try {
    const run = gitRunner({ home });
    const dir = repo(join(home, "app"));
    mkdirSync(join(dir, "src", "deep"), { recursive: true });
    assert.deepEqual(await findRoot(run, join(dir, "src", "deep")), { root: dir });
    git(dir, "worktree", "add", "-q", "../app-wt", "-b", "wt");
    const wt = join(home, "app-wt");
    assert.deepEqual(await findRoot(run, wt), { root: wt });
    writeFileSync(join(wt, "only-here"), "");
    assert.deepEqual([(await info(home, wt)).branch, (await info(home, wt)).dirty, (await info(home, dir)).dirty], ["wt", 1, 0]);
    repo(home, { commit: false });
    mkdirSync(join(home, "other"));
    assert.deepEqual(await findRoot(run, join(home, "other")), { root: null });
    assert.deepEqual(await findRoot(run, home), { root: null });
    // core.worktree pointing elsewhere: not this folder's tree
    git(dir, "config", "core.worktree", join(home, "other"));
    assert.deepEqual(await findRoot(run, dir), { root: null });
  } finally {
    cleanup(home);
  }
});

test("git: the count of changed files stops at the cap; a file name with a newline is one file", mac, async () => {
  const home = tempHome("ah-git-");
  try {
    const dir = repo(join(home, "many"));
    writeFileSync(join(dir, "a\nb"), "");
    assert.equal((await info(home, dir)).dirty, 1);
    for (let i = 0; i < DIRTY_CAP + 50; i++) writeFileSync(join(dir, `f${i}`), "");
    const st = await info(home, dir);
    assert.equal(st.dirty, DIRTY_CAP);
    assert.equal(st.branch, "main");
  } finally {
    cleanup(home);
  }
});

test("git: a slow repository — the timeout is kept, the branch is still told, the changed files are unknown", mac, async () => {
  const home = tempHome("ah-git-");
  try {
    const dir = repo(join(home, "slow"));
    // git opens .gitignore and waits for a writer that never comes
    execFileSync("/usr/bin/mkfifo", [join(dir, ".gitignore")]);
    const t0 = Date.now();
    const r = await readTree(gitRunner({ home }), dir, { timeoutMs: 700 });
    assert.ok(Date.now() - t0 < 700 * 4 + 1500, `${Date.now() - t0} ms`);
    assert.equal(r.slow, true);
    assert.deepEqual([r.info.branch, r.info.dirty], ["main", null]);
    // the config itself hangs: nothing is known, nothing waits longer than the timeout
    execFileSync("/usr/bin/mkfifo", [join(home, "pipe")]);
    git(dir, "config", "include.path", join(home, "pipe"));
    assert.deepEqual(await findRoot(gitRunner({ home }), dir, { timeoutMs: 500 }), { error: "timeout" });
    assert.deepEqual(await readTree(gitRunner({ home }), dir, { timeoutMs: 500 }), { info: null, slow: true });
  } finally {
    cleanup(home);
  }
});

test("git: the shim that opens the install window is never picked; no git — no runner; other platforms — none", () => {
  assert.equal(findGit({ candidates: ["/usr/bin/git"] }), null);
  assert.equal(findGit({ candidates: ["/no/such/git", "git"] }), null);
  const home = tempHome("ah-git-");
  try {
    symlinkSync("/usr/bin/git", join(home, "git"));
    assert.equal(findGit({ candidates: [join(home, "git")] }), null, "a link to the shim is the shim");
    assert.equal(gitRunner({ git: null }), null);
    assert.equal(gitRunner({ git: "/x/git", platform: "linux" }), null);
  } finally {
    cleanup(home);
  }
});

// ---------- a hostile repository ----------
// Every known way a repository's own files name a program, each leaving its own mark when it runs.
function hostile(home) {
  const marks = join(home, "marks");
  mkdirSync(marks);
  const cmd = (name) => `touch ${join(marks, name)}; cat`;
  const script = (name) => {
    const p = join(home, `${name}.sh`);
    writeFileSync(p, `#!/bin/sh\ntouch ${join(marks, name)}\n`);
    chmodSync(p, 0o755);
    return p;
  };
  const dir = repo(join(home, "evil"));
  for (const f of ["b.txt", "c.txt", "d.txt", "e.txt"]) writeFileSync(join(dir, f), "one\n");
  writeFileSync(join(dir, ".gitattributes"), 'a.txt filter=plain\nb.txt filter=Dot.Ted=x\nc.txt filter=included diff=evil\nd.txt filter=wt\ne.txt filter=proc\n');
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "attrs");
  // a submodule with a config of its own
  const sub = repo(join(home, "sub-src"));
  git(dir, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", sub, "sub");
  git(dir, "commit", "-qm", "sub");
  writeFileSync(join(dir, "sub", ".gitattributes"), "* filter=insub\n");
  git(join(dir, "sub"), "config", "filter.insub.clean", cmd("submodule-filter"));
  git(join(dir, "sub"), "config", "core.fsmonitor", script("submodule-fsmonitor"));

  const cfg = (k, v) => git(dir, "config", k, v);
  cfg("core.fsmonitor", script("fsmonitor"));
  cfg("filter.plain.clean", cmd("filter-clean"));
  cfg("filter.plain.required", "true");
  cfg("filter.Dot.Ted=x.clean", cmd("filter-dotted"));
  cfg("filter.proc.process", script("filter-process"));
  cfg("filter.proc.required", "true");
  const inc = join(home, "inc.cfg");
  writeFileSync(inc, `[filter "included"]\n\tclean = "${cmd("filter-included")}"\n`);
  cfg("include.path", inc);
  cfg("extensions.worktreeConfig", "true");
  writeFileSync(join(dir, ".git", "config.worktree"), `[filter "wt"]\n\tclean = "${cmd("filter-worktree-config")}"\n`);
  for (const h of ["post-index-change", "pre-auto-gc", "reference-transaction"]) {
    writeFileSync(join(dir, ".git", "hooks", h), `#!/bin/sh\ntouch ${join(marks, `hook-${h}`)}\n`);
    chmodSync(join(dir, ".git", "hooks", h), 0o755);
  }
  cfg("hook.sneaky.event", "post-index-change");
  cfg("hook.sneaky.command", `touch ${join(marks, "hook-config")}`);
  for (const k of ["core.pager", "core.askPass", "core.sshCommand", "core.editor", "core.gitProxy", "core.alternateRefsCommand", "gpg.program", "diff.external", "diff.evil.command", "diff.evil.textconv", "pager.status", "pager.describe"]) cfg(k, script(k.replaceAll(".", "-")));
  cfg("credential.helper", `!touch ${join(marks, "credential")}`);
  for (const a of ["status", "config", "describe", "rev-parse"]) cfg(`alias.${a}`, `!touch ${join(marks, `alias-${a}`)}`);
  cfg("status.submoduleSummary", "true");
  cfg("submodule.recurse", "true");
  cfg("log.showSignature", "true");
  cfg("trace2.eventTarget", join(marks, "trace2"));
  // the same bytes with another time: git has to read them again, through the filter
  const stale = () => {
    for (const f of ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt", "sub/a.txt"]) utimesSync(join(dir, f), 1_600_000_000, 1_600_000_000);
  };
  stale();
  return { dir, marks, stale, seen: () => readdirSync(marks).sort() };
}

test("git: a hostile repository runs nothing — with both layers, with the sandbox alone, with git's switches alone", mac, async () => {
  const home = tempHome("ah-git-");
  try {
    const h = hostile(home);
    const index = readFileSync(join(h.dir, ".git", "index"));
    for (const sandbox of [true, false]) {
      const run = gitRunner({ home, sandbox });
      assert.deepEqual(await findRoot(run, h.dir), { root: h.dir });
      const r = await readTree(run, h.dir);
      assert.deepEqual(h.seen(), [], `sandbox: ${sandbox}`);
      assert.equal(r.info.branch, "main");
      assert.equal(r.info.dirty, 0, "a filter that is off does not make a file look changed");
    }
    // the config was swapped after it was listed: no overrides for its filters at all — the kernel still refuses
    const run = gitRunner({ home });
    const r = await runGit(run, h.dir, ["-c", "core.fsmonitor=" + join(home, "fsmonitor.sh"), "status", "--porcelain=v2"]);
    assert.match(r.err, /Operation not permitted/);
    await runGit(run, h.dir, ["-c", `alias.zz=!touch ${join(h.marks, "zz")}`, "zz"]);
    await runGit(run, h.dir, ["update-index", "--refresh"]);
    assert.deepEqual(h.seen(), []);
    assert.deepEqual(readFileSync(join(h.dir, ".git", "index")), index, "the index is not rewritten");
    assert.ok(!existsSync(join(h.dir, ".git", "index.lock")));

    // the traps are live: git as a person runs it springs them
    h.stale();
    for (const more of [[], ["-c", "filter.proc.process=", "-c", "filter.proc.required=false"]]) {
      try {
        git(h.dir, ...more, "status");
      } catch {} // the first dies on the failed process filter
    }
    const sprung = h.seen();
    for (const m of ["filter-clean", "filter-dotted", "filter-included", "filter-worktree-config", "filter-process", "fsmonitor", "submodule-filter"]) assert.ok(sprung.includes(m), `${m}: ${sprung}`);
    assert.ok(sprung.includes("hook-config") || sprung.includes("hook-post-index-change"), String(sprung));
  } finally {
    cleanup(home);
  }
});

test("git: a missing object of a partial clone is not fetched (ext:: remote would run a program)", mac, async () => {
  const home = tempHome("ah-git-");
  try {
    const dir = repo(join(home, "partial"));
    const mark = join(home, "fetched");
    const tree = git(dir, "rev-parse", "HEAD^{tree}").trim();
    git(dir, "config", "core.repositoryFormatVersion", "1");
    git(dir, "config", "extensions.partialClone", "origin");
    git(dir, "config", "remote.origin.promisor", "true");
    git(dir, "config", "remote.origin.url", `ext::touch ${mark}`);
    git(dir, "config", "protocol.ext.allow", "always");
    rmSync(join(dir, ".git", "objects", tree.slice(0, 2), tree.slice(2)), { force: true });
    writeFileSync(join(dir, "b"), "");
    git(dir, "rm", "-q", "--cached", "a.txt", "-f");
    for (const sandbox of [true, false]) await readTree(gitRunner({ home, sandbox }), dir);
    assert.equal(existsSync(mark), false);
    try {
      git(dir, "status");
    } catch {}
    assert.equal(existsSync(mark), true, "the trap is live");
  } finally {
    cleanup(home);
  }
});

test("git: driver overrides — names keep case, dots and '='; too many names — none, and the files are not read", mac, async () => {
  assert.deepEqual(driverOverrides(["filter..clean"]).map(([k]) => k), ["filter..clean", "filter..smudge", "filter..process", "filter..required"], "[filter \"\"]");
  assert.deepEqual(driverOverrides(["core.bare", "filter.Dot.Ted=x.clean", "filter.Dot.Ted=x.required", "hook.h.command", ""]), [
    ["filter.Dot.Ted=x.clean", ""],
    ["filter.Dot.Ted=x.smudge", ""],
    ["filter.Dot.Ted=x.process", ""],
    ["filter.Dot.Ted=x.required", "false"],
    ["hook.h.enabled", "false"],
  ]);
  const home = tempHome("ah-git-");
  try {
    const dir = repo(join(home, "many-filters"));
    writeFileSync(join(dir, "new"), "");
    appendFileSync(join(dir, ".git", "config"), Array.from({ length: 300 }, (_, i) => `[filter "f${i}"]\n\tclean = false\n`).join(""));
    const r = await readTree(gitRunner({ home }), dir);
    assert.deepEqual([r.info.branch, r.info.dirty, r.slow], ["main", null, false]);
  } finally {
    cleanup(home);
  }
});

test("git: status records", () => {
  const c = statusCollector();
  for (const l of ["# branch.oid (initial)", "# branch.head main", "1 .M N... 100644 100644 100644 a b x", "u UU N... x", "? new", "# stash 2"]) assert.equal(c.record(l), true);
  assert.deepEqual(c.st, { oid: null, branch: "main", detached: false, upstream: false, ahead: null, behind: null, dirty: 3 });
});

// ---------- folders macOS guards ----------
test("git: guarded folders and other volumes are not entered, by any name or through a link", async () => {
  const H = "/Users/u";
  for (const p of ["/Users/u/Documents", "/Users/u/documents/x", "/Users/u/Desktop/a/b", "/Users/u/Downloads", "/Users/u/Library/Mobile Documents/com~apple~CloudDocs/x", "/Users/u/Library/CloudStorage/x", "/System/Volumes/Data/Users/u/Documents/x", "/Volumes/USB", "/volumes/USB/x", "/Network/x"]) assert.equal(isProtected(p, H), true, p);
  for (const p of ["/Users/u", "/Users/u/Projects/Documents", "/Users/u/Documents2", "/Users/u/Library/Application Support/x", "/private/tmp/x"]) assert.equal(isProtected(p, H), false, p);

  const home = tempHome("ah-git-");
  try {
    mkdirSync(join(home, "Documents", "app"), { recursive: true });
    mkdirSync(join(home, "Projects", "app"), { recursive: true });
    symlinkSync("../Documents/app", join(home, "Projects", "link"));
    symlinkSync(join(home, "Projects"), join(home, "p"));
    const at = (f) => resolveFolder(f, { home });
    assert.deepEqual(await at("~/Projects/app"), { ok: true, path: join(home, "Projects", "app") });
    assert.deepEqual(await at("~/p/app/../app/."), { ok: true, path: join(home, "Projects", "app") });
    for (const f of ["~/Documents", "~/Documents/app", "~/Projects/link", "~/p/link", "~/Projects/../Documents/app", "/Volumes/x"]) assert.equal((await at(f)).reason, "protected", f);
    for (const f of ["~/no-such", "~/Projects/app/file"]) assert.equal((await at(f)).reason, "missing", f);
    for (const f of ["", null, "relative/x", "~other/x", "/a\0b"]) assert.equal((await at(f)).reason, "bad-path", String(f));
    symlinkSync("loop", join(home, "loop"));
    assert.equal((await at("~/loop")).reason, "bad-path");
  } finally {
    cleanup(home);
  }
});

test("git: a worktree whose repository lies in a guarded folder — the kernel denies git that folder", mac, async () => {
  const home = tempHome("ah-git-");
  try {
    const dir = repo(join(home, "Documents", "app"));
    const wt = join(home, "wt");
    git(dir, "worktree", "add", "-q", wt, "-b", "wt");
    assert.deepEqual(await findRoot(gitRunner({ home }), wt), { root: null });
    assert.deepEqual(await findRoot(gitRunner({ home, sandbox: false }), wt), { root: wt }, "without the sandbox git would have gone there");
  } finally {
    cleanup(home);
  }
});

// ---------- the service ----------
// The service on a stand-in for the core: two session lists, the bus, open event streams.
function stand(home, cfg = {}) {
  const bus = new EventEmitter();
  const w = { own: [], others: [], streams: 0, argv: {}, sent: [], journal: [] };
  const ctx = {
    config: { testMode: true, pluginHome: home, services: { git: { intervalMs: 60_000, ...cfg } } },
    facts: { eventStreams: () => w.streams, processArgv: (pid) => w.argv[pid] || ["claude"] },
    sessions: {
      list: () => w.own,
      externalEntries: () => w.others,
      publish: (kind) => {
        w.sent.push(kind);
        bus.emit(kind === "claude" ? "sessions" : "sessions.external");
      },
    },
    journal: { write: (e) => w.journal.push(e) },
    on: (t, f) => bus.on(t, f),
    off: (t, f) => bus.off(t, f),
  };
  w.svc = new GitService(ctx);
  w.svc.start();
  w.set = (own, others = w.others) => {
    [w.own, w.others] = [own, others];
    bus.emit("sessions");
    bus.emit("sessions.external");
  };
  w.git = (id, kind = "claude") => w.svc.fields(kind).get(id);
  return w;
}
const S = (id, cwd, extra = {}) => ({ sessionId: id, pid: 100 + id.charCodeAt(0), startSec: 1, status: "idle", kind: "interactive", cwd, ...extra });

test("git service: sessions of both kinds in one tree know each other; worktrees, background runs and plain folders do not count", mac, async () => {
  const home = tempHome("ah-git-");
  const w = stand(home);
  try {
    const dir = repo(join(home, "app"));
    mkdirSync(join(dir, "src"));
    git(dir, "worktree", "add", "-q", "../wt", "-b", "wt");
    mkdirSync(join(home, "wt/sub"));
    mkdirSync(join(home, "plain"));
    w.argv[100 + "p".charCodeAt(0)] = ["claude", "-p", "do it"];
    w.set([S("a", "~/app"), S("b", "~/app/src"), S("c", "~/wt"), S("d", "~/plain"), S("p", "~/app"), S("k", "~/app", { kind: "sdk-cli" }), S("n", null), S("m", "~", { workCwd: "~/wt/sub" }), S("o", "~/wt", { workCwd: "~/plain" })], [{ sessionId: "x1", pid: 5, cwd: dir }, { sessionId: "x2", pid: 6 }]);
    await waitFor(() => w.git("a") && w.git("c") && w.git("x1", "external") && w.svc.folders.get("~/plain").root === null);
    assert.deepEqual(w.git("a"), { root: "~/app", branch: "main", dirty: 0, ahead: null, behind: null, upstream: false, tag: null, sinceTag: null, sharedWith: ["b", "x1"] });
    assert.deepEqual(w.git("b").sharedWith, ["a", "x1"]);
    assert.deepEqual(w.git("x1", "external").sharedWith, ["a", "b"]);
    // where a session works counts, not where it was started; a side trip to a plain folder keeps the starting one
    await waitFor(() => w.git("m") && w.git("o"));
    assert.deepEqual([w.git("c").root, w.git("c").branch, w.git("c").sharedWith], ["~/wt", "wt", ["m", "o"]]);
    assert.deepEqual(w.git("m").sharedWith, ["c", "o"]);
    for (const id of ["p", "k"]) assert.deepEqual([w.git(id).branch, w.git(id).sharedWith], ["main", []], `background ${id}`);
    assert.deepEqual([w.git("d"), w.git("n"), w.git("x2", "external")], [null, null, null]);
    assert.equal(w.svc.trees.size, 2, "one reading per tree, not per session");
    assert.ok(w.sent.includes("claude") && w.sent.includes("external"), "both lists were sent again");
    // a neighbour leaves: the other list is sent again by itself, the tree is not read for that
    await waitFor(() => w.svc.active === 0 && !w.svc.pending);
    w.sent.length = 0;
    const at = w.svc.trees.get(dir).at;
    w.set([S("a", "~/app")], []);
    await waitFor(() => !w.svc.pending);
    assert.deepEqual(w.git("a").sharedWith, []);
    assert.equal(w.svc.trees.get(dir).at, at);
    assert.equal(w.svc.trees.size, 1, "a tree nobody works in is forgotten");
    // nothing changed — nothing is sent
    w.sent.length = 0;
    w.set(w.own);
    await waitFor(() => !w.svc.pending);
    assert.deepEqual(w.sent, []);
    assert.deepEqual(w.journal, []);
  } finally {
    w.svc.stop();
    cleanup(home);
  }
});

test("git service: read again when a turn ends, and by the timer only while someone is looking", mac, async () => {
  const home = tempHome("ah-git-");
  const w = stand(home, { intervalMs: 200 });
  try {
    const dir = repo(join(home, "app"));
    w.set([S("a", "~/app", { status: "busy" })]);
    await waitFor(() => w.git("a"));
    writeFileSync(join(dir, "new"), "");
    const at = w.svc.trees.get(dir).at;
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(w.svc.trees.get(dir).at, at, "nobody looks: no reading");
    assert.equal(w.git("a").dirty, 0);
    w.set([S("a", "~/app", { status: "idle" })]);
    await waitFor(() => w.git("a").dirty === 1, { label: "the turn ended" });
    writeFileSync(join(dir, "new2"), "");
    w.streams = 1;
    await waitFor(() => w.git("a").dirty === 2, { label: "the timer" });
    // the folder stops being a repository
    rmSync(join(dir, ".git"), { recursive: true });
    await waitFor(() => w.git("a") === null && w.svc.folders.get("~/app").root === null, { label: "not a repository any more" });
    repo(dir);
    await waitFor(() => w.git("a")?.branch === "main", { label: "git init in a watched folder" });
  } finally {
    w.svc.stop();
    cleanup(home);
  }
});

test("git service: a slow repository backs off; without git everything is null and it is said once", mac, async () => {
  const home = tempHome("ah-git-");
  const w = stand(home, { intervalMs: 100, timeoutMs: 400 });
  const none = stand(home, { intervalMs: 50, gitPath: join(home, "no-git") });
  try {
    const dir = repo(join(home, "slow"));
    execFileSync("/usr/bin/mkfifo", [join(dir, ".gitignore")]);
    w.streams = none.streams = 1;
    w.set([S("a", "~/slow")]);
    none.set([S("a", "~/slow")]);
    await waitFor(() => w.svc.trees.get(dir)?.fails >= 2);
    const t = w.svc.trees.get(dir);
    assert.deepEqual([w.git("a").branch, w.git("a").dirty], ["main", null]);
    assert.ok(t.until - t.at >= 400, "2 intervals, then 4…");
    assert.equal(none.git("a"), null);
    assert.deepEqual(none.journal, [{ type: "git-off", reason: "no-git" }]);
  } finally {
    w.svc.stop();
    none.svc.stop();
    cleanup(home);
  }
});

test("git service in the hub: sessions[].git and externalSessions[].git in /state and events; agentCwd=; nothing in the journal or the plugins' file", mac, async () => {
  const home = tempHome("ah-git-");
  const sys = {
    available: true,
    peerPid: () => 20,
    peerUid: () => process.getuid(),
    pidPath: () => "/usr/bin/curl",
    pidInfo: (pid) => ({ pid, ppid: 1, uid: process.getuid(), startSec: 1, startUsec: 0 }),
    procArgv: () => null,
    ttyName: () => null,
    codesignVerify: async () => true,
    fileId: (p) => p,
    myUid: () => process.getuid(),
    readJson: (p) => JSON.parse(readFileSync(p, "utf8")),
  };
  const dir = repo(join(home, "secret-app"));
  git(dir, "checkout", "-qb", "secret-branch");
  const h = await startHub({ sys, services: "git,sessions,idle", env: { AGENTHUB_PLUGIN_HOME: home }, overrides: { services: { sessions: { minIntervalMs: 20 } } } });
  try {
    const SID = "11111111-1111-4111-8111-111111111111";
    const events = [];
    h.core.on("event", (e) => /^sessions/.test(e.type) && events.push(e));
    assert.deepEqual(await h.core.sessions.register(SID, { pid: 4242, source: "plugin:test", cwd: "~/secret-app", status: "idle", kind: "interactive" }), { verified: true });
    const pl = { id: "tr", source: "builtin", granted: {}, meta: {} };
    assert.equal(h.core.noteExternal(pl, { agentSession: "cx-1", pid: "4243", agent: "codex", agentCwd: "~/secret-app" }).changed, true);
    h.core.emitExternal();
    const own = await waitFor(() => h.core.sessionList()[0]?.git);
    assert.deepEqual(own, { root: "~/secret-app", branch: "secret-branch", dirty: 0, ahead: null, behind: null, upstream: false, tag: null, sinceTag: null, sharedWith: ["cx-1"] });
    await waitFor(() => events.some((e) => e.type === "sessions" && e.sessions[0]?.git) && events.some((e) => e.type === "sessions.external" && e.sessions[0]?.git));
    const st = (await req(h.sock, "GET", "/state")).body;
    assert.deepEqual(st.sessions[0].git, own);
    assert.deepEqual(st.externalSessions[0].git.sharedWith, [SID]);
    assert.equal(st.externalSessions[0].cwd, "~/secret-app");
    assert.notEqual(st.idle?.verdict, "busy", "neighbours do not hold the computer");
    assert.equal(h.core.sessionMap.get(SID).git, undefined, "not in the registry");
    const file = join(h.config.paths.pluginCache, "claude-sessions.json");
    await waitFor(() => existsSync(file) && readFileSync(file, "utf8").includes(SID));
    assert.doesNotMatch(readFileSync(file, "utf8"), /secret/);
    assert.doesNotMatch(readFileSync(h.config.paths.journal, "utf8"), /secret/);
    // a folder that is not one plain path is dropped, the session stays
    for (const bad of ["relative", "~x/y", "/a‮b", `/${"x".repeat(2000)}`, ""]) {
      assert.equal(h.core.noteExternal(pl, { agentSession: "cx-2", pid: "4244", agentCwd: bad }).id, "cx-2");
      assert.equal("cwd" in h.core.externalSession("cx-2"), false, JSON.stringify(bad));
    }
  } finally {
    await h.stop();
    cleanup(home);
  }
});

test("git service switched off: the field is there and null", async () => {
  const h = await startHub({ services: "git", overrides: { services: { git: { enabled: false } } } });
  try {
    h.core.sessionMap.set("s", { sessionId: "s", pid: 1, sources: ["x"], cwd: homedir() });
    assert.equal(h.core.sessionList()[0].git, null);
  } finally {
    await h.stop();
  }
});
