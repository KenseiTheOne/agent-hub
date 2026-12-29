// Reading the git state of a folder an agent works in: which working tree it belongs to, branch, changed files, commits
// ahead of / behind the last fetched upstream, the last tag. Used by the git service (lib/services/git.mjs). Read-only.
//
// The folder is not trusted. An agent in it may run in a sandbox while the daemon does not, and git executes programs named
// in a repository's own config (fsmonitor, clean/process filters, hooks — config-defined ones too since git 2.54, ssh, askpass,
// a lazy fetch of a partial clone…). Two independent layers keep that from happening:
//   1. The kernel: every git runs under /usr/bin/sandbox-exec with a profile that denies fork, exec of anything but this git,
//      network, any write, and reads of the folders macOS asks the user about. It holds whatever the config says, also when it
//      is swapped between two of our commands. No sandbox (not macOS, or the daemon is itself sandboxed) — no git at all.
//   2. Git's own switches: a clean environment, no optional locks, and config overrides (command scope beats the repository's):
//      a fixed list plus every filter.<x> and hook.<x> named anywhere in the effective config, includes and config.worktree
//      counted. So a repository with an ordinary filter (LFS) reads quietly instead of failing on the denied fork.
//
// TCC: the daemon never opens ~/Desktop, ~/Documents, ~/Downloads, iCloud Drive, other apps' containers or other volumes —
// macOS would show the user a permission prompt for the daemon, and there is no way to ask "is it allowed" without
// prompting. resolveFolder follows links one step at a time and stops before entering such a folder.

import { spawn } from "node:child_process";
import { constants, accessSync, readlinkSync, realpathSync } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { MAC_GIT } from "./platform.mjs";

export const TIMEOUT_MS = 3000;
// More changed files than this are not counted: git is stopped there. dirty === DIRTY_CAP means "that many or more".
export const DIRTY_CAP = 1000;
// Filters and hooks named in a config beyond this — the list is not overridden, the changed files are not read (dirty null).
const MAX_DRIVERS = 200;
const MAX_NAME = 200;
const MAX_OUT = 1024 * 1024;

// ---------- which git ----------
// The real binary, never /usr/bin/git: that one is a shim which opens the "install the command line developer tools" window
// when there are none. The order is xcode-select's: the selected developer directory, Xcode.app, the Command Line Tools;
// then Homebrew. → an absolute path with links resolved | null (nothing installed; no window)
export function findGit({ candidates = null } = {}) {
  let list = candidates;
  if (!list) {
    list = MAC_GIT.gitDirs.map((d) => join(d, "git"));
    try {
      list.unshift(join(readlinkSync(MAC_GIT.xcodeSelect), "usr/bin/git"));
    } catch {} // no explicit choice
  }
  for (const p of list) {
    if (!isAbsolute(p) || p === MAC_GIT.shim) continue;
    try {
      accessSync(p, constants.X_OK);
      const real = realpathSync(p);
      if (real !== MAC_GIT.shim) return real;
    } catch {}
  }
  return null;
}

// ---------- folders ----------
// APFS is case-insensitive by default; /System/Volumes/Data/Users is /Users under another name.
const key = (p) => p.normalize("NFC").toLowerCase().replace(/^\/system\/volumes\/data(?=\/|$)/, "") || "/";
const inside = (p, dir) => p === dir || p.startsWith(dir === "/" ? "/" : `${dir}/`);

// Whether macOS guards this folder (a prompt for the user) or it is on another volume.
export function isProtected(path, home = homedir()) {
  const k = key(path);
  return MAC_GIT.guardedHome.some((d) => inside(k, key(join(home, d)))) || MAC_GIT.guardedRoot.some((d) => inside(k, key(d)));
}

// A session's folder ("~/…" or absolute) → { ok: true, path (canonical) } | { ok: false, reason: "bad-path" | "missing" |
// "protected" | "volume" }. Nothing under a protected folder is touched, not even through a link.
export async function resolveFolder(folder, { home = homedir() } = {}) {
  const no = (reason) => ({ ok: false, reason });
  if (typeof folder !== "string" || !folder || folder.includes("\0")) return no("bad-path");
  const abs = folder === "~" ? home : folder.startsWith("~/") ? join(home, folder.slice(2)) : folder;
  if (!isAbsolute(abs)) return no("bad-path");
  let cur = "/";
  let rest = abs.split("/").filter(Boolean);
  let hops = 0;
  let st = null;
  try {
    const realHome = await realpath(home);
    while (rest.length) {
      const part = rest.shift();
      if (part === ".") continue;
      if (part === "..") {
        cur = dirname(cur);
        continue;
      }
      const next = join(cur, part);
      if (isProtected(next, home) || isProtected(next, realHome)) return no("protected");
      st = await lstat(next);
      if (st.isSymbolicLink()) {
        if (++hops > 40) return no("bad-path");
        const target = await readlink(next);
        rest = [...target.split("/").filter(Boolean), ...rest];
        if (isAbsolute(target)) cur = "/";
      } else cur = next;
    }
    st = await lstat(cur);
    if (!st.isDirectory()) return no("missing");
    // a disk mounted outside /Volumes: another device than the home folder's
    if (st.dev !== (await lstat(realHome)).dev) return no("volume");
    // the canonical spelling (letter case) — every link is already resolved, so this enters nothing new
    return { ok: true, path: await realpath(cur) };
  } catch {
    return no("missing");
  }
}

// ---------- running git ----------
// Later rules win. GIT — the binary, HOME — the canonical home folder.
const PROFILE = [
  "(version 1)",
  "(allow default)",
  "(deny network*)",
  "(deny process-fork)",
  "(deny process-exec*)",
  '(allow process-exec* (literal (param "GIT")))',
  "(deny file-write*)",
  '(allow file-write* (literal "/dev/null"))',
  `(deny file-read* ${MAC_GIT.guardedHome.map((d) => `(subpath (string-append (param "HOME") "/${d}"))`).join(" ")} ${MAC_GIT.guardedRoot.map((d) => `(subpath "${d}")`).join(" ")})`,
].join("\n");

const BASE_CONFIG = Object.freeze([
  ["core.fsmonitor", "false"],
  ["core.hooksPath", "/dev/null"],
  ["core.untrackedCache", "false"],
  ["core.pager", "cat"],
  ["core.askPass", MAC_GIT.no],
  ["core.sshCommand", MAC_GIT.no],
  ["core.alternateRefsCommand", MAC_GIT.no],
  ["credential.helper", ""],
  ["protocol.allow", "never"],
  ["diff.external", ""],
  ["submodule.recurse", "false"],
  ["status.submoduleSummary", "false"],
  ["log.showSignature", "false"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
]);

// The whole environment of git: nothing of the daemon's own (GIT_* variables above all).
function gitEnv(home, config) {
  const env = {
    HOME: home,
    PATH: MAC_GIT.path,
    LC_ALL: "C",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: MAC_GIT.no,
    SSH_ASKPASS: MAC_GIT.no,
    GIT_SSH_COMMAND: MAC_GIT.no,
    GIT_PAGER: "cat",
    GIT_EDITOR: MAC_GIT.no,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    // a home folder kept in git (dotfiles) is not the repository of every folder inside it
    GIT_CEILING_DIRECTORIES: home,
    GIT_CONFIG_COUNT: String(config.length),
  };
  config.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return env;
}

// runner — { git, home, sandbox }. sandbox: false exists for tests alone: they show that layer 2 holds without layer 1.
export function gitRunner({ git = findGit(), home = homedir(), sandbox = true, platform = process.platform } = {}) {
  if (!git || platform !== "darwin") return null;
  let realHome = home;
  try {
    realHome = realpathSync(home);
  } catch {}
  return { git, home: realHome, sandbox };
}

// One git command in dir. onRecord(record) — output split at NUL as it comes; returning false stops git (→ stopped).
// → { code, out, err, timedOut, stopped, noSandbox }; never rejects.
export function runGit(runner, dir, args, { config = [], timeoutMs = TIMEOUT_MS, onRecord = null } = {}) {
  const argv = ["--no-optional-locks", "--no-pager", "-C", dir, ...args];
  const [file, full] = runner.sandbox ? [MAC_GIT.sandboxExec, ["-D", `GIT=${runner.git}`, "-D", `HOME=${runner.home}`, "-p", PROFILE, runner.git, ...argv]] : [runner.git, argv];
  return new Promise((resolve) => {
    const r = { code: null, out: "", err: "", timedOut: false, stopped: false, noSandbox: false };
    let done = false;
    let child;
    let timer;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // sandbox-exec's own refusal (a sandboxed process cannot start another sandbox), not git's
      r.noSandbox = runner.sandbox && /^sandbox-exec: /m.test(r.err);
      resolve(r);
    };
    const kill = () => {
      try {
        child.kill("SIGKILL");
      } catch {}
      // not waiting for the exit: a process stuck in the kernel (a dead disk) would hold the queue
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      finish();
    };
    try {
      child = spawn(file, full, { cwd: "/", env: gitEnv(runner.home, [...BASE_CONFIG, ...config]), stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      r.err = String(e?.code || "spawn");
      return finish();
    }
    timer = setTimeout(() => {
      r.timedOut = true;
      kill();
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    let tail = "";
    child.stdout.on("data", (s) => {
      if (done) return;
      if (!onRecord) {
        r.out += s;
        if (r.out.length > MAX_OUT) {
          r.stopped = true;
          kill();
        }
        return;
      }
      const parts = (tail + s).split("\0");
      tail = parts.pop();
      for (const p of parts) {
        if (onRecord(p) !== false) continue;
        r.stopped = true;
        return kill();
      }
      if (tail.length > MAX_OUT) {
        r.stopped = true;
        kill();
      }
    });
    child.stderr.on("data", (s) => {
      if (r.err.length < 4096) r.err += s;
    });
    child.on("error", (e) => {
      r.err = String(e?.code || "spawn");
      finish();
    });
    child.on("close", (code) => {
      r.code = code;
      finish();
    });
  });
}

// ---------- what is read ----------
// Overrides for every filter and hook named in the effective config (all scopes, includes, config.worktree).
// `git config --list --name-only -z` runs nothing. → [[key, value]…] | null — cannot be listed or too many
export function driverOverrides(names) {
  const filters = new Set();
  const hooks = new Set();
  for (const n of names) {
    // the subsection keeps its case, may hold dots and may be empty ([filter ""]): section and variable are the first and the last part
    const m = /^(filter|hook)\.([\s\S]*)\.[^.]+$/i.exec(n);
    if (m) (m[1].toLowerCase() === "filter" ? filters : hooks).add(m[2]);
  }
  if (filters.size + hooks.size > MAX_DRIVERS) return null;
  const out = [];
  for (const f of filters) out.push([`filter.${f}.clean`, ""], [`filter.${f}.smudge`, ""], [`filter.${f}.process`, ""], [`filter.${f}.required`, "false"]);
  for (const h of hooks) out.push([`hook.${h}.enabled`, "false"]);
  return out;
}

// A branch or tag name for the UI: one line, no control or format characters (bidi), capped.
const cleanRef = (s) => {
  const t = Array.from(String(s).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim());
  return t.length ? t.slice(0, MAX_NAME).join("") : null;
};

// Collects `git status --porcelain=v2 --branch -z` records.
export function statusCollector() {
  const st = { oid: null, branch: null, detached: false, upstream: false, ahead: null, behind: null, dirty: 0 };
  return {
    st,
    record(line) {
      if (line.startsWith("# ")) {
        const [, k, v] = /^# (\S+) ([\s\S]*)$/.exec(line) || [];
        if (k === "branch.oid") st.oid = v === "(initial)" ? null : v;
        else if (k === "branch.head") {
          st.detached = v === "(detached)";
          st.branch = st.detached ? null : cleanRef(v);
        } else if (k === "branch.upstream") st.upstream = true;
        else if (k === "branch.ab") {
          const m = /^\+(\d+) -(\d+)$/.exec(v);
          if (m) [st.ahead, st.behind] = [Number(m[1]), Number(m[2])];
        }
        return true;
      }
      // "1" changed, "2" renamed (not asked for), "u" unmerged, "?" untracked (a new folder counts as one)
      if (/^[12u?] /.test(line)) st.dirty++;
      return st.dirty < DIRTY_CAP;
    },
  };
}

// The working tree a folder belongs to. folder — a canonical path from resolveFolder.
// → { root } — root null: not in a repository, or one the hub does not read (the tree is the home folder or above it, lies
// elsewhere than the folder (core.worktree), or is guarded) | { error: "timeout" | "no-sandbox" }
export async function findRoot(runner, folder, { timeoutMs } = {}) {
  const r = await runGit(runner, folder, ["rev-parse", "--show-toplevel"], { timeoutMs });
  if (r.noSandbox) return { error: "no-sandbox" };
  if (r.timedOut) return { error: "timeout" };
  const top = r.code === 0 ? r.out.replace(/\n$/, "") : "";
  if (!top) return { root: null };
  const real = await resolveFolder(top, { home: runner.home });
  if (!real.ok || !inside(folder, real.path) || inside(runner.home, real.path)) return { root: null };
  return { root: real.path };
}

const STATUS = ["status", "--porcelain=v2", "--branch", "--ahead-behind", "--no-renames", "--ignore-submodules=dirty", "-z"];
// A path no repository has: the header (branch, upstream) without looking at a single file.
const NO_FILES = ["--untracked-files=no", "--", ":(top,literal).git/agenthub-none"];

// The state of a working tree. root — from findRoot.
// → { info: { branch, dirty, ahead, behind, upstream, tag, sinceTag } | null, slow, error? }
//   dirty null — the files were not read: git did not manage in time (slow) or its filters cannot be switched off for certain.
//   upstream true with ahead null — the branch tracks a remote branch that is gone.
export async function readTree(runner, root, { timeoutMs } = {}) {
  const none = (r) => ({ info: null, slow: r.timedOut, ...(r.noSandbox ? { error: "no-sandbox" } : {}) });
  const cfg = await runGit(runner, root, ["config", "--list", "--includes", "--name-only", "-z"], { timeoutMs });
  if (cfg.noSandbox || cfg.timedOut) return none(cfg);
  const config = cfg.code === 0 && !cfg.stopped ? driverOverrides(cfg.out.split("\0")) : null;
  let slow = false;
  let st = null;
  if (config) {
    const c = statusCollector();
    const r = await runGit(runner, root, [...STATUS, "--untracked-files=normal"], { config, timeoutMs, onRecord: c.record });
    if (r.stopped || r.code === 0) st = c.st;
    slow = r.timedOut;
  }
  if (!st) {
    const c = statusCollector();
    const r = await runGit(runner, root, [...STATUS, ...NO_FILES], { config: config || [], timeoutMs, onRecord: c.record });
    if (r.code !== 0) return none(r);
    st = { ...c.st, dirty: null };
  }
  const tag = st.oid ? await lastTag(runner, root, { timeoutMs }) : { tag: null, sinceTag: null };
  return { info: { branch: st.branch, dirty: st.dirty, ahead: st.ahead, behind: st.behind, upstream: st.upstream, tag: tag.tag, sinceTag: tag.sinceTag }, slow };
}

// The nearest tag reachable from HEAD and the commits after it.
async function lastTag(runner, root, { timeoutMs } = {}) {
  const r = await runGit(runner, root, ["describe", "--tags", "--long"], { timeoutMs });
  const m = r.code === 0 ? /^([\s\S]+)-(\d+)-g[0-9a-f]+\n?$/.exec(r.out) : null;
  return m ? { tag: cleanRef(m[1]), sinceTag: Number(m[2]) } : { tag: null, sinceTag: null };
}
