# Daemon HTTP API

HTTP/1.1 **only** on the Unix socket `<home>/hub.sock` (mode 0600, the `<home>` directory 0700;
`<home>` = `~/Library/Application Support/AgentHub` or `AGENTHUB_HOME`). No TCP is opened for the API at all. The only
exception is a temporary sign-in code receiver on `127.0.0.1` (section "Connections"): up to 5 min, one request, not
the API. The host in the URL does not matter, but the `Host` header must be a plain name (`hub`):
`curl --unix-socket "$HOME/Library/Application Support/AgentHub/hub.sock" http://hub/state`.
Node answers `400` to a `Host` holding the percent-encoded socket path — which is what AsyncHTTPClient sends by default
for `http+unix://`; the shell sends `Host: hub`.
Request and response bodies are JSON (`content-type: application/json`), with a 64 KB body limit (`/hook` — 1 MB).

## Peer classes

The class is determined **once at accept** from the client pid (`LOCAL_PEERPID`, the `daemon/native/peercred` addon)
and is bound to the connection:

| Class | How it is determined | What it may do |
|---|---|---|
| `app` | the executable is inside `AgentHub.app/Contents/MacOS/` **and** `codesign --verify --strict -R=<requirements.app>` passes | everything |
| `hook` | the process is `agenthub-hook` (a path from `peer.hookPaths`; for an interpreter — `argv[1]`) **and** among its ancestors (up to 4 levels by ppid) there is a process passing `requirements.claudeCode` or `requirements.codex`; the agent and its pid are remembered (`agent`, `agentPid`; for Claude Code also `claudePid`) | only `POST /hook` (+ `/health`, `/peer`) |
| `bridge` | the bridge script from `peer.bridgePaths`, run directly by an interpreter, the file itself inside the hub's own tree and writable by this user only ("The bridge class" below) | only its own routes (stage 5) (+ `/health`, `/peer`) |
| `cli` | everything else, including `curl` | reading (`/state`, `/events` without `hook.*` events, `/journal`) and `immediate` actions, except app-only ones |
| `foreign` | another uid (the 0600 socket does not allow this; just in case) | nothing, `403 peer:uid` |

**The bridge class.** The `app` class rests on a code signature the kernel vouches for. A script has none: the kernel
says which interpreter runs, and what the interpreter was told to run is the process's own `argv`. So the class is the
most that can be checked from outside (`daemon/lib/peer.mjs`, `bridgeCandidate`), and each rule closes one cheap way of
posing as the bridge:

- **launch shape** — the script is the interpreter's first argument (`argv[1]`). `node --require=x.js <bridge>`,
  `--import=…`, `--eval=…`, `--inspect` run other code under the bridge's name: class `cli`, `reason:
  "peer:bridge-launch"`;
- **the real file** — only the script's realpath counts, and it must be one of `peer.bridgePaths` (a directory link in
  a listed path, such as an install's `Versions/current`, is resolved). A symlink with the bridge's name that leads
  elsewhere is not the bridge: `reason: "peer:bridge-file"`;
- **the hub's own tree** — whatever `config.json` lists in `peer.bridgePaths`, the file must be inside the tree this
  daemon runs from (or the install's `Versions/current`), be a regular file owned by this user (or root) with no group
  or world write bit, and so must every directory from it up to the tree's root: `reason: "peer:bridge-file"`. On
  Windows only the location is checked (owner and mode bits mean nothing there).

A process refused by these rules is class `cli`; a route closed to it answers `403` with that reason instead of the bare
`peer:cli` (the bridge prints it), `GET /peer` shows it in `reason`, and the `denied` journal line carries `detail`:
`interpreter-options`, `symlink`, `outside-tree`, `not-a-file`, `owner`, `writable`, `dir-owner`, `dir-writable`, `stat`.

**What this does not prove** (an accepted v1 limit, the same as for the app pin — a tripwire between the user's own
processes, not a wall): a process of the same user can edit the bridge file in the hub's tree, preload code through the
interpreter's environment (`NODE_OPTIONS`), put its own binary named `node` in front, or rewrite its own `argv` after
start. What the class gives is narrow: the `/bridge/*` routes only, and only while no other bridge is connected
(`409 bridge:busy`) — a fake bridge can receive the daemon's terminal operations for cmux tabs (switch to a tab, Esc, a
new workspace, a screen read, a line a trusted plugin types), drop them or answer falsely. It gets no `app` right and no
access to `/state`.

**Plugin processes (2026-11-12).** Next to the class the server binds `peer.plugin = {id, trusted, tier, source}` when
the client pid **or one of its ancestors** (any depth by ppid, not above the daemon) is a running plugin process: a
standard run, a streamable process, an action or a background job (the `pluginByPid` fact with `{actions: true}`) — or
**the process group** of the client (or of one of those ancestors) is one: every plugin process is spawned detached and
leads its own group, which its descendants inherit even when they are reparented to launchd. So a `curl` started by a
shell plugin, `agenthub` from a plugin's action, or a double-forked helper is recognized as that plugin. A group counts
until its run, action, job or streamable process has ended and the group was killed — not only while the group's first
process lives: a background `( sleep 1; curl … ) &` that outlives the run's leader is still the plugin's (re-review 63).
A group counts only while it still has a member: once it is empty its id is forgotten, even if a descendant that left
it still holds stdout (review 3). A plugin that is being stopped stays attributed until its processes are gone: a
streamable process told `{"type":"stopping"}` for a restart keeps the plugin's trust; on an update, removal or policy
change the old instance's processes (its stopping stream, its background jobs being killed) count as an untrusted
plugin's until they exit (review 3).

- **Untrusted plugin** (`community`, `local`): only `GET /health` and `GET /peer`; every other route — `403
  peer:untrusted-plugin` (`{error, peer, plugin}`), journaled as `denied {route, peer, pid, plugin, tier, error}` at
  most once a minute per plugin and route. Why one rule instead of a trimmed `/state`: such a plugin has no use for the
  hub API — it doesn't get `AGENTHUB_HUB_SOCKET`, connections, terminal and secrets need trust — while the `cli` view
  lets it read every session with its folder, press `immediate` actions of other plugins, refresh them and pause the
  hub. A smaller `/state` would be one more contract to keep in sync; a 403 is simple to explain and to test.
- **Trusted plugin** (`builtin`, `official`, `own`): the class it already had (`cli`), nothing changes. Routes that
  serve plugins (`/connections/:id/mcp`, `/connections/:id/http`, `/terminal/*`) still identify the plugin themselves.
- Extension routes may opt in with `untrustedPlugin: true` (none do today).
- **Gone process:** a connection whose process could not be found when it was classified (`peer:no-process`,
  `peer:no-pid`) gets only the routes an untrusted plugin gets (`GET /health`, `GET /peer`); every other route answers
  `403 {"error":"peer:no-process"|"peer:no-pid","peer":"cli"}`, journaled as `denied` — it could be a plugin process that
  exited right after connecting (review 3).
- **Limit:** the attribution follows the parent chain and the process group, nothing else. A descendant that leaves the
  plugin's process group (`setsid`/`setpgid` — one call, no double fork needed) is a plain `cli` as soon as the plugin
  process above it has exited and it was reparented to launchd; a connection without peercred (`peer:no-peercred`) is
  `cli` too. The rule keeps honest plugins' helpers in their lane; it does not sandbox code running under the same UID
  (see "Limit" below). `GET /peer` shows `plugin: {id, trusted}` (or `null`) for debugging.

Requirements are strings in `config.json` (`requirements.app`, `requirements.claudeCode`, `requirements.codex`), not in code:

- `requirements.app` is `null` by default → the `app` class is unreachable (everything is `cli`). The default mode
  (decision 2026-11-05) is an ad hoc build pinned by cdhash: `identifier "com.kensei.agenthub" and cdhash H"<build cdhash>"`
  (`scripts/bundle.sh` → `agenthub pin-app <AgentHub.app>`). One build is in force: any other (a rebuild, an old copy) →
  `cli` with the reason `peer:app-signature`. An optional mode is
  `identifier "com.kensei.agenthub" and certificate leaf = H"<sha1 of the AgentHub Local Signing certificate>"`
  (`agenthub install --app-cert-sha1 <sha1> --apply`, `bundle.sh --cert`).
- The daemon re-reads `requirements.app` **without a restart**: fs.watch on the directory, a poll every 5 s and a check
  before every classification of a process from `AgentHub.app` (`lib/app-pin.mjs`). On a change, app verdicts are reset,
  connections of processes from `AgentHub.app` are closed (including SSE), and their requests are classified again.
  Every change is a journal record `app-requirement-changed` (`old`, `new` — fingerprints `cdhash:<hex>` /
  `cert:<sha1>` / `req:<sha256/16>` / `none`; `by`, `under` — as stated by `agenthub pin-app`, otherwise «неизвестно»;
  `source`), the SSE event `app-pin.changed` and the push `@hub:app-pin-changed` (the banner is always `osascript`;
  `POST /push/ack` does not suppress it). A change made while the daemon was stopped, or between reading the config and
  starting, is noticed at startup (`<home>/app-pin.json`, 0600, `source=start`). The request that first noticed the
  change gets an answer under the new pin on the same connection (the others are closed).
- `requirements.claudeCode` = `identifier "com.anthropic.claude-code" and anchor apple generic and certificate leaf[subject.OU] = "Q6L2SF6YDW"`.
  The real binary `~/.local/share/claude/versions/<version>` is verified, not the cmux shim.
- `requirements.codex` = `identifier "codex" and anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"`
  (the Codex CLI binary signed by OpenAI; [`hook.md`](hook.md), "Codex CLI").

The signature is verified for the **running process**: the peercred addon (`codeInfo`, the csops system call) gets the
process's cdhash, flags, identifier and Team ID from the kernel, and `codesign --verify --strict -R=<requirement> <pid>`
verifies the process itself. The verdict is cached by cdhash (another binary at the same path — another cdhash — a new
check): `codesign` on the 200 MB Claude binary takes ~1 s, repeated checks come from the cache. For the app the cache key
is the cdhash plus the process itself (pid + start time): `--strict` also checks the bundle seal (Info.plist,
resources), so a copy of the bundle with the same executable but a modified Info.plist does not inherit the real
build's verdict. If auto-update deleted the version file while the process is alive, it is accepted if the kernel
confirms the same cdhash, not ad hoc, with the same identifier and Team ID, and that cdhash has already passed the
requirement (`<home>/verified-code.json`, 0600). A failure of the check itself (timeout, EAGAIN) is not cached. Without
`codeInfo` (doubles) — a file-based check, cached by (realpath, dev:ino, mtime, ctime, birthtime, size).
A process with `--probe-action` in argv never gets the `app` class (`peer:app-probe`); release builds do not have that
flag. No addon → all clients are `cli` (`peer:no-peercred`), process signatures are not checked (fail closed, not open).

**Limit:** a pid-based check does not protect against an attacker running as the same UID who passes an open fd to
another process, rewrites `config.json` (re-pins their own build) and the daemon code, or signs their binary with the
same key. So against an agent of the same user, cdhash and certificate are equivalent. A re-pin is visible in the
journal, in push and in the panel, but not forbidden (an accepted v1 risk, see design §3; Touch ID would close it).

## Error codes

An error response is `{"error": "<code>", ...}`. The code is stable and never translated; human text next to it
(`detail`, linter `errors`, hub-update `detail`) is in the hub language at the moment it was produced.

| HTTP | `error` | When |
|---|---|---|
| 400 | `json`, `body`, `args:<field>:<required\|type\|unknown\|pattern\|too-long\|range\|enum>` | body/arguments |
| 403 | `peer:cli`, `peer:hook`, `peer:bridge`, `peer:uid` | the route or action is not available to the class |
| 403 | `peer:app-signature`, `peer:app-requirement-missing` | the executable is in `AgentHub.app`, but the signature failed / no requirement is set (for actions) |
| 403 | `peer:no-agent-ancestor` | `agenthub-hook` without a signed agent (Claude Code, Codex) among its ancestors |
| 403 | `peer:bridge-launch`, `peer:bridge-file` | the process runs the bridge script but is not taken for the bridge: interpreter options before the script / the file is a link elsewhere, outside the hub's tree or writable by others ("The bridge class" above) |
| 403 | `peer:untrusted-plugin` | the client is a process of an untrusted plugin (or its child): only `/health` and `/peer` ("Plugin processes" above) |
| 403 | `peer:session-mismatch`, `peer:no-session-file` | the hook's `session_id` does not belong to the verified agent: Claude Code — not in `~/.claude/sessions/<claudePid>.json`; Codex — the thread lock is not open in the codex ancestor or `transcript_path` is not that thread's rollout ([`hook.md`](hook.md)) |
| 403 | `confirm:invalid` | the confirmation token is foreign, expired, used or from another pid |
| 404 | `not-found` | no such route/action/plugin |
| 405 | `method` | wrong method |
| 409 | `facts:<reason>` | the arguments did not match the core facts (`facts:scheme`, `facts:unknown-session`, …) |
| 413 | `too-large` | the body exceeds the limit |
| 423 | `estop` | the hub is paused (hub pause; internal name estop, file `ESTOP`) |
| 428 | `confirm-required` | a confirmation is needed (see below) |
| 429 | `terminal:rate-limited`, `mcp:wait`, `http:wait`, `own:too-many-requests` | more often than allowed: the `/terminal/*` routes (`scope`, `retryAfterMs`), a fresh or write call of a connection held by its budget or backoff (`why`, `nextAt`; not sent), too many own-plugin requests |
| 500 | `internal` | daemon error |

## Routes

### `GET /health` — all classes (untrusted plugin processes too)
`{"ok":true,"pid":123,"uptimeMs":4567,"contract":3}` — `contract` is the plugin contract version the core understands
(`daemon/lib/meta.mjs` CONTRACT_VERSION; changelog in [`extension-points.md`](extension-points.md), "Contract versions").

### `GET /peer` — all classes (untrusted plugin processes too)
Your class: `{"class":"cli","reason":null,"pid":4242,"plugin":null}`. For debugging the app signature and the bridge
class (`reason`: `peer:app-signature`, `peer:bridge-launch`, `peer:bridge-file`, …); `plugin` —
`{id, trusted}` when the client is a plugin process or its child ("Plugin processes" above).

### `GET /state` — app, cli
Snapshot:
```jsonc
{
  "version": "0.1.0", "contract": 3, "now": "2026-11-04T13:00:00.000Z", "pid": 123, "seq": 57,   // contract — the core's plugin contract version
  "estop": false,
  "status": "wait",                      // the worst plugin status: ok < unknown < wait < block < error
  "waitingSessions": 1,                  // verified sessions with status=waiting
  "severity": {"ok":0,"unknown":1,"wait":2,"block":3,"error":4},
  "plugins": [{
    "id": "quota", "source": "builtin|installed|local", "tier": "builtin|official|own|community|local",
    "trusted": true, "official": false, "file": "/…/quota.5m.mjs",
    "registry": "extra", "registryLabel": "extra",  // installed registry plugins only: the registry it came from; registryLabel — null with only the default registry
    "type": "standard|streamable", "title": "Quota", "desc": "…", "lang": "en", "version": "1.0.0", "interval": "5m", "schedule": null,
    "author": {"name": "Kensei", "github": "KenseiTheOne"},          // <agenthub.author.*>; {} — not specified
    "statusLabels": {"wait": {"label": "Quota running low", "hint": "…"}},   // <agenthub.status>, in the hub language
    "effects": ["open.url"],
    "actions": [{"id":"skip","level":"confirm","title":"Skip task","arg":{"name":"taskId","pattern":"^[A-Za-z0-9_-]{1,64}$"}},
                {"id":"note","level":"confirm","title":"Add a note","arg":{"name":"text","pattern":"^.{1,200}$"},
                 "input":{"placeholder":"Note text","maxLength":200}},                 // input=: the human types the value
                {"id":"sync","level":"immediate","title":"Sync","arg":null,"background":true,"net":"none"}],
    "jobs": [{"id":"9f2c4e1a7b3d5c60","actionId":"sync","title":"Sync","startedAt":"…","pid":4242}],   // running background jobs
    "pushRules": [{"key":"build-blocked","label":"…","hold":"evening","kind":"plugin"}],   // <agenthub.push>: trusted plugins; community — kind="plugin" only, label and macOnly only ("community": true)
    "testTier": true,                     // only on a test hub with AGENTHUB_TEST_TIER=own: a Plugins/local plugin running as own
    "icon": {"symbol":"gauge.with.dots.needle.50percent","color":"#0A84FF"},   // <agenthub.icon>; null — not declared
    "contract": 2,                        // <agenthub.contract>; 1 — not declared
    "connections": [{"id":"tix","title":"Tix","note":"…","url":"https://mcp.example.com/mcp","host":"mcp.example.com","hosts":[],
                     "scope":"read","tools":["get_user"],"intervalMs":900000,"budget":100}],   // <agenthub.connection>, trusted plugins only
    "status": "ok", "error": null, "lastRunAt": "…", "durationMs": 31, "pid": null, "events": ["week-80"],
    "header": [Item], "body": [Item]
  }],
  "sessions": [{"sessionId":"…","pid":2220,"startSec":1792600000,"status":"waiting","waitingFor":"permission prompt",
                "name":"…","cwd":"~/…","surfaceId":"…","workspaceId":"…","sources":["plugin:claude-sessions"],"interactive":false,"updatedAt":0,
                "effort":"high","ultracode":false,"model":"claude-opus-5-5","modelSource":"turn","effortSource":"command",
                "metaAt":"2026-11-10T12:00:00.000Z","terminal":"tmux","focusable":true,
                "terminalInfo":{"adapter":"tmux","label":"tmux","capabilities":["focus","read-screen","send-text","send-esc","launch"],
                                "focusable":true,"via":null}}],
  "primitives": [{"name":"open.url","level":"immediate","remoteAllowed":false,"appOnly":false,"safeUnderEstop":true},
                 {"name":"cmux.focus","level":"immediate","remoteAllowed":false,"appOnly":false,"safeUnderEstop":false,
                  "aliasOf":"terminal.focus","deprecated":true}],
  "terminals": {"adapters":[{"id":"cmux","label":"cmux","capabilities":["focus","read-screen","send-text","send-esc","launch"],
                             "via":"bridge","installed":true,"available":false,"reason":"bridge-offline","reasonText":null,
                             "needsSetup":false,"messages":{},"source":"builtin","sessions":0},
                            {"id":"iterm2","label":"iTerm2","capabilities":["focus","launch"],"via":null,"installed":true,
                             "available":true,"reason":null,"reasonText":null,"needsSetup":false,"messages":{},
                             "source":"builtin","sessions":2}],
                "launch":{"adapter":"iterm2","why":"sessions"},"prefer":"auto"},
  "extensions": {"dir":"~/Library/Application Support/AgentHub/Extensions","enabled":true,"testAutoApprove":false,
                 "consent":"An extension is code that runs inside the Agent Hub daemon with its full rights: …","pending":1,
                 "items":[{"path":"services/my-sync.mjs","file":"/…/Extensions/services/my-sync.mjs","kind":"service",
                           "name":"my-sync","sha256":"<64 hex>","size":812,"mtime":"2026-11-12T10:00:00.000Z",
                           "status":"pending","loaded":false,"restartRequired":false,"approvedSha256":null,
                           "autoApproved":false,"error":null,"errorText":null}]},
  "appPin": {"kind":"cdhash","fingerprint":"cdhash:<40 hex>","changedAt":"2026-11-05T09:53:53.645Z","by":"agenthub pin-app",
             "under":"terminal","source":"check","old":"none","path":"/…/agent-hub/app/build/AgentHub.app","generation":1},
  "lang": {"setting":"system","effective":"en","system":"en","locales":["en-US","de-DE"]},
  "hub": {"home":"/tmp/ahl","testMode":true,"builtinDir":"/tmp/ahl/Builtin","builtin":"copy","cli":"/…/agent-hub/daemon/bin/agenthub"},
  "launchAtLogin": {"setting":true,"launchAgent":"ok"},
  "notifications": {"enabled":true,"kinds":{"sessions":true,"finished":true,"updates":true,"problems":true,"other":true},
                    "plugins":[{"id":"builder","title":"Builder","on":false,"labels":["Build won't start"],"legacy":true}],
                    "quiet":{"enabled":true,"start":"23:00","end":"08:00","from":"config"},
                    "security":[{"key":"app-pin-changed","plugin":"@hub","label":"Agent Hub re-pinned"},
                                {"key":"tamper","plugin":"builder","pluginTitle":"Builder","label":"Tampering marker"}],
                    "service":true,"awayAfterMs":600000,
                    "channels":[{"id":"mac","type":"mac","label":"macOS","security":true,"events":null},
                                {"id":"ntfy-1","type":"ntfy","label":"Phone","security":false,"events":["mail:*"]}]},
  "connections": [{"id":"tix","title":"Tix","note":"tickets assigned to you","plugin":"tix","host":"mcp.example.com",
                   "tools":["get_user","filter_tasks"],"state":"connected","scope":"read",
                   "intervalMs":900000,"dailyBudget":100,"calls24h":12,"nextAt":"2026-11-09T12:15:00.000Z","why":null,"error":null}],
  "idle": {"verdict":"busy","since":"2026-11-07T10:02:00.000Z",
           "items":[{"source":"plugin:agents","kind":"busy","text":"Run \"m81-gold\" running, 12 min","target":"plugin:agents","plugin":"Agents","trusted":true},
                    {"source":"plugin:builder","kind":"needs-on","text":"Build at 04:30 — needs the Mac on","target":"plugin:builder","plugin":"Builder","trusted":true},
                    {"source":"sessions","kind":"waiting","text":"1 session is waiting for an answer: my-session — you can answer after turning the Mac back on","target":"sessions"}],
           "checked":["Mail","Updates in progress"]},
  "awake": {"supported":true,"granted":true,"on":false,"onBattery":false,"charge":80,"threshold":10},   // keep the Mac awake with the lid closed
  "bridge": {"online":false,"direct":false,"since":null,"version":null,"command":"/…/agent-hub/bridge/agenthub-bridge","home":"/tmp/ahl","defaultHome":false},
  "pluginUpdates": {"enabled":true,"setting":true,"config":true,"configured":true,
                    "checkedAt":"2026-11-05T21:05:51.676Z","nextCheckAt":"2026-11-06T03:21:40.000Z","error":null,
                    "items":[{"id":"builder","title":"Builder","installed":"0.4.0","version":"0.4.1","sha256":"<64 hex>",
                              "tier":"official","permissionsGrow":true,
                              "added":[{"kind":"watch","what":"$AGENTHUB_USAGE_FILE","why":"the usage service wrote a fresh quota: …"}]}]},
  "hubUpdate": {"installed":true,"running":"0.2.0","label":"0.2.0","current":{"label":"0.2.0","tag":"v0.2.0","commit":"…"},
                "previous":{"label":"0.1.0"},"enabled":true,"configured":true,"available":{"version":"0.3.0","tag":"v0.3.0"},
                "install":{"phase":"idle"},"blocked":null},
  "registryKeys": [{"registry":"default","registryLabel":null,"trust":"official",                 // [] — nothing waits
                    "since":"2026-11-17T10:00:00.000Z",
                    "was":{"keyId":"A1B2C3D4E5F60718","fingerprint":"<32 hex>"},
                    "now":{"keyId":"0F1E2D3C4B5A6978","fingerprint":"<32 hex>"}}],
  "damagedFiles": [{"file":"settings.json","backup":"settings.json.bad","detail":"Unexpected end of JSON input",
                    "at":"2026-11-17T10:00:00.000Z"}],                                             // [] — all read fine
  "limits": {"actionTimeoutMs": 30000},                                                           // how long one plugin action may run
  "hook": {"installed": true, "lastEventAt": "2026-11-17T10:00:00.000Z",                          // or {"installed":false,"lastEventAt":null,"reason":"no-events", …}
           "installCommand": "claude plugin marketplace add KenseiTheOne/agent-hub && claude plugin install agent-hub@agent-hub"},
  "hookSetup": {"agents": [{"id":"claude","title":"Claude Code","found":true,"status":"connected","busy":null,             // connecting the hook with a button
                            "command":"claude plugin marketplace add … && claude plugin install …","disconnectCommand":"claude plugin uninstall … && …",
                            "last":{"op":"connect","ok":true,"result":"installed","at":"2026-12-29T10:00:00.000Z"}}]},
  "builtinPlugins": [{"id":"quota","title":"Квота","desc":"…","version":"0.5.3","icon":null,"enabled":true,"running":true,
                      "held":null,"requires":[{"name":"Claude Code","url":"https://…","note":"…","check":"~/.claude","present":true}]}],
  "heldPlugins": [{"id":"codex-quota","source":"builtin","reason":"requires",
                   "requires":[{"name":"Codex","url":"https://…","note":"…","check":"~/.codex","present":false}]}],
  "peer": {"class":"cli","reason":null}
}
```
`registryKeys` — **"the registry key changed"** (the plugins service; `null` — no such service): registries whose
`publicKey` in `config.json` is not the key the hub accepted. `registryLabel` — the registry's name for display, the
same value as in the `428` window of `POST /registry/key/accept`: `null` while the default registry is the only one
configured, otherwise the registry name (an older daemon has no field). `was` — the accepted key, `now` — the one in the
file (`null` — the file's value is not a minisign key or was removed), `keyId` — the minisign key id (16 hex, what
`minisign` prints), `fingerprint` — 32 hex of sha256 over the key, `since` — when the hub first saw the new one. While
an entry is here the hub keeps verifying that registry with the accepted key, refuses catalogs signed with the new one
and waits for a human: `POST /registry/key/accept` (app) or `agenthub plugins trust-key`
([`plugins-registry.md`](plugins-registry.md), "The registry key is remembered"). On a change — the
`plugins.registry-keys` event.
`damagedFiles` — state files this daemon could not read when it started and went on without (below, "Other files in the
state directory" → "Damaged state files"): `file` and `backup` are names inside the state directory (`backup` — the kept
copy, `<file>.bad`, or `null` if the copy could not be made), `detail` — the parse error (≤ 200 characters), `at` — when
it was found. The list stays until the daemon restarts, so the shell can say which file to look at; an older daemon has
no field.
`limits` — the limits a client shows next to what it starts: `actionTimeoutMs` — how long one plugin action may run
before the hub kills it, in milliseconds (`config.json` → `plugins.actionTimeoutMs`, 30000 by default; background jobs
are not bound by it). An older daemon has no field.
`hook` — the agent hook (Claude Code and Codex share it) as this hub sees it: `{installed, lastEventAt, reason?, installCommand}`. The hub does not
read Claude Code's settings, so the answer rests on the events themselves (what a press of "Connect" did — `hookSetup`,
below): `installed: true` — a verified hook event (`POST /hook` that passed the peer and session
checks) has reached this hub, the last one at `lastEventAt` (ISO 8601; kept across daemon restarts in
`<home>/hook-seen.json`); `installed: false`, `lastEventAt: null`, `reason: "no-events"` — none ever has: the hook is
not installed, the daemon does not take its script for the hook (`peer.hookPaths`), or no Claude Code session has run
since the hub was set up — the hub cannot tell which. `reason` is present only with `installed: false`; it is a code,
and `no-events` ("the hub has never heard from the hook") is the only one so far — new codes may be added, and each will
be listed here. A hook that was removed later still reads `installed: true` with an old `lastEventAt`. `installCommand`
— always present, a string: the command the user runs in a terminal to install the hook for good (the "Permanently"
commands of [`claude-plugin/README.md`](../claude-plugin/README.md) joined with `&&`); a client shows it as is instead
of keeping its own copy. An older daemon has no `hook` field.
`hookSetup` — connecting the hook with a button (the `hook-setup` service, [`hook.md`](hook.md), "Connecting the hook"; an
older daemon or no service — no field): `agents[]`, one per agent the hook works with (`claude`, `codex`). `found` — its CLI is on
this Mac (looked for once a minute and on every press); `status` — `unknown` (nothing was pressed and no event came: the hook
may still be installed), `connected` (a press installed it, no event yet), `active` (an event of this agent came since),
`disconnected` (a press removed it); `busy` — `connect` | `disconnect` while the CLI runs, otherwise `null`; `command`,
`disconnectCommand` — the same commands to run by hand; `last` — how the last press ended, `null` — none since the daemon
started: `{op, ok, result, reason?, at}`, `result` — `installed`, `already-installed`, `removed`, `not-installed` (all four are
successes) or `failed` with `reason` — `network`, `timeout`, `conflict`, `old-cli`, `no-git`, `permission`, `paused`,
`not-confirmed`, `failed`; new codes may be added. On every change — the `hook.setup` event.
`builtinPlugins` — every built-in plugin the last scan found, running or not, sorted by id: `title`, `desc` in the hub
language, `version`, `icon`, `enabled` (the person's switch, `settings.json → builtinOff`; `PUT /settings/builtin-plugins`
below), `running`, `held` — why it is not run: `"off"` (turned off), `"requires"` (a declared requirement is missing) or
`null`, and `requires` — its `<agenthub.requires>` with the plugin's own `name` and `note` in the hub language and
`present` (the `check` path exists in the plugins' `HOME`). The Plugins page builds the switches from this list; the
sidebar, panel and popover show only `plugins`, so a held plugin has no section.
`heldPlugins` — plugins of any source (`builtin`, `installed`, `local`) found but not run, `{id, source, reason, requires}`
with `reason` `off` or `requires` (off wins over requires). A plugin held by `requires` starts by itself when the
missing path appears (the core watches it; at the latest on the next safety rescan, `plugins.rescanIntervalMs`), and is
held again — stopped, its section gone — when the path disappears. Its files, `PluginData` and settings stay. Both
lists change with the `plugins.held` event. An older daemon has neither field.
Sections of services: `pluginUpdates`, `ownPlugins`, `registryKeys`, `hubUpdate`, `idle`, `awake`, `connections` and `bridge` are
each filled by its service (`ctx.provideState`, [`extension-points.md`](extension-points.md)) and are `null` without it;
the service also adds its fields to `launchAtLogin` (`launchAgent`) and `notifications` (`channels`). A service or an
approved extension may register a section of its own: it comes after `hook`, so a client must ignore keys it does not
know.
`hubUpdate` — updating the hub itself (the hub-update service, section "Hub updates" below and
[`hub-updates.md`](hub-updates.md); `null` — no such service).
`awake` — **keep the Mac awake with the lid closed** (the awake service, section "Awake" below; `null` — no such
service): `supported` — this Mac has a lid and the daemon may look at the system (`false` on a desktop Mac and in a
test directory without a double: then `granted` and `on` are `false`, `onBattery` and `charge` are `null`); `granted` —
the hub can switch: the rule file `/etc/sudoers.d/agenthub-sleep` is in place, `sudo` would run the switch for this
account without a password, and it has not refused a switch since the file last changed (a password-free `sudo` without
the file does not count); `on` — the system flag `SleepDisabled` as it is now, whoever set it;
`onBattery` — the power source (`null` — unknown); `charge` — percent (`null` — unknown); `threshold` — the charge
below which the hub returns sleep on the battery: always `10`, one fixed value, not a setting (it is in the section so
that the app and the CLI print the number from one place). On every change of the section — the `awake` event.
`idle` — **can the computer be shut down** (the idle service, `daemon/lib/idle.mjs`; `null` — no such service): one daemon
answer for the popover, the menu bar icon and future notifications; on a change — the `idle.verdict` event. `verdict`:
`quiet` — nothing is running and all participants answered; `quiet-needs-on` — quiet, but someone will need the computer
later (a plugin's `needsOn=`) or the hub does not know about some source (an `unknown` line); `busy` — work is in
progress. Sessions waiting for an answer **do not change** the verdict (decision 2026-11-09): they do nothing by
themselves; sleep does not affect them — the question is still there after waking; shutdown closes the process, but the
conversation is saved (the transcript is written as it goes) and `claude --resume` reopens it, though the question
window will not come back by itself and the asked step is not done (an interrupted tool call is not repeated on resume —
code.claude.com/docs/en/sessions, "What a resumed session restores"). **The exception** (review 2026-11-09): the waiting
session shows ongoing work — a card from a subagent (`subagent` in the `hook.pending` fact: the hook had an `agent_id`),
`waitingFor` "worker request" or `status=busy` with a card (while a permission dialog is open, Claude Code sets
`waiting`: the PermissionRequest hook runs in parallel with the dialog; `busy` with a card means the registry has not
caught up or other work is running). Such a session is a `busy` obstacle "1 session is working and waiting for an
answer on a step: …": shutdown will cut off the subagents and commands, and `--resume` will not restart them. Other
background work of a waiting session (Bash, Monitor) is not visible in its status — the shell writes "no work in sight"
and says so in the line tooltip; `null` means "checking": the first 60 s after the daemon starts, until all plugins have
sent their first frame (otherwise after every daemon restart the popover would first turn green with "OK to shut down";
the shell shows the regular icon and no card). `items` — one line per obstacle, in order: work (`busy`: working
sessions, then waiting sessions with visible work; plugins' `activity=`; building and installing a hub update — phases
`building`, `switching`, `trial`, `rolling-back`, but no longer `ready`; installing and updating plugins; plugin actions
still running), "don't know" (`unknown`), `needs-on`, and last a summary that is not an obstacle: waiting for an answer
(`waiting`: PermissionRequest cards and sessions in `waiting` — "2 sessions are waiting for an answer: … — you can
answer after turning the Mac back on"; "Sessions" is then absent from `checked` — there is already a line about them).
Hub texts are in its language, plugin phrases as the plugin sent them (it gets `AGENTHUB_LANG`); phrases of plugins that
are not trusted (builtin, official, own) get a "<name>: " prefix (so a third-party plugin cannot pass its line off as a hub
line). `target` — where the line leads: `sessions`, `settings`, `manager`, `plugin:<id>`; `plugin` — the plugin name on
its lines; `trusted` — a phrase from a trusted plugin (builtin, official, own): only such a phrase goes into the card title ("OK, but
build at 04:30"). `checked` — names of sources where all is well: "Sessions" (only if the `claude-sessions` sessions
plugin is alive and sent a frame; no frame or the plugin itself failing — an `unknown` line "Don't know about sessions:
the sessions plugin did not answer"; a frame exists but the plugin reported `status=unknown`/`error` with its own reason
— "Don't know about sessions: <reason>", for example "claude not found — …"; no plugin at all — from the session
registry, as before), plugins that report `activity=`/`needsOn=` with an empty value (except a failed or blocked
plugin), "Updates" (if the hub-update or plugins service exists). **A failed or silent participant** (a failure of the
plugin itself — exit ≠ 0, timeout, empty output; `status=error` without such a failure is a domain error, for example a
plugin task that failed — not a failure: the plugin phrases are taken as usual; no frame for more than 3 intervals, but
at least 2 min; for a streamable plugin with non-empty phrases — more than 5 min) does not drop out of the check, but its
phrases are not shown as is: a line "Builder: failure — last: <phrase> (HH:MM)" / "Builder is not answering — last: …"
— `busy` if the last thing was work, otherwise `unknown` (such a plugin's needsOn does not get its own line). An empty
frame with an error (exit ≠ 0 without output) does not erase the plugin's last phrases. `since` — when `verdict`
changed. **The hub pause does not affect the verdict**: while paused, sessions and scheduled work keep running (sessions
ask in the terminal), and shutdown would interrupt them just the same. A plugin block (`status=block`) is not part of the
verdict — shutdown will not make it worse; the icon shows the block as before.
`launchAtLogin` — "Launch at login" (`settings.json → launchAtLogin`, `PUT /settings/launch-at-login`; app supervision
below); `launchAgent` — the daemon job's KeepAlive from the plist in `~/Library/LaunchAgents` (`ok`; `outdated` — a plist
from before 2026-11-06 with `KeepAlive true`: the off setting does not work with it, and the shell locks the switch with
the hint `agenthub install --apply`; `missing`; `unknown`); no key — not checked (the app service is off, a test directory
without `services.app.test.launchAgent`). `hub.cli` — the full path to this daemon's CLI: the shell substitutes it into
hint commands (`agenthub pin-app`).
`ownPlugins` — own plugins from local folders (the plugins service, 2026-11-09; `null` — no such service): `{requests:
[{requestId, id, title, version, path, pathShort, fingerprint, permissions, update, migrate, createdAt, expiresAt, by}],
problems: [{id, title, status: missing|broken|update|paused, error}]}` — installation requests waiting for a human in the
app (`POST /registry/own/request`, `agenthub plugins install --from`), and own plugins whose folder disappeared, broke or
waits for consent to new permissions. The popover shows a line "Waiting for confirmation: own plugin "…"" with "Open".
Details: [`plugins-registry.md`](plugins-registry.md), "Own sources".
`pluginUpdates` — the background update check of registry plugins (the plugins service, `daemon/lib/registry/updates.mjs`;
`null` — no such service). The daemon downloads the signed index itself the same way as `POST /registry/fetch` (the same
signature and rollback checks): ~1 min after start and every 6 h (+ up to 30 min of jitter), on error — backoff 5 min →
15 min → 1 h → 3 h; registry not connected — no network, a re-check every 15 min. It installs nothing. `items` — installed
plugins for which the verified catalog has a **newer** version (a rollback and a rebuild of the same version are not
included; neither is a blocked new version or a foreign platform): `installed` → `version`, `permissionsGrow` — the new
version asks for permissions beyond the agreed ones, `added` — which ones (in the hub language). `enabled` — the check is
running: both the shell setting (`setting`, `PUT /settings/plugin-updates`) and `services.plugins.checkUpdates`
(`config`, false in `config.json` overrides the setting). `error` — the code of the last failed check
(`registry:not-found`, `registry:fetch`, `registry:http`, signature errors) or `null` (when off — always `null`, the
previous error is cleared); `checkedAt` — the last successful one; `nextCheckAt` — the next check or retry after an
error, `null` if off. `title` and `added` are in the hub language: when it changes, a `plugins.updates` event arrives with
the translation.
`sessions[].effort` — the effort of the session's last turn (`low` | `medium` | `high` | `xhigh` | `max`, otherwise
`null`), `ultracode` — `true`/`false` from the last ultracode marker, `null` — no markers. The source is the
claude-sessions plugin (the `sessionEffort=` / `sessionUltracode=` parameters; in the session transcript tail it reads
only the effort fields, never the conversation text). For an idle session the value may be stale: it is the level of the
last turn. Contract 3: `model` — the session model (`message.model` of the last turn record, for example
`claude-opus-5-5`, or a name from `/model` output after it — `Opus 5.5 (default)`; letters, digits, space and
`._:()[]/+-`, up to 64), `modelSource` and `effortSource` — where the model and effort came from: `turn` (the last turn)
or `command` (a `/model` or `/effort` command after it — it wins over the turn), `metaAt` — the time of the transcript
record the model and effort came from (the newer of the two, ISO 8601). The source is the same trusted-plugin line
parameters: `sessionModel=`, `sessionModelSource=`, `sessionEffortSource=`, `sessionAt=`; an unknown value is `null`.
`workCwd` (hub 0.1.22+) — the folder the session works in now, when that is not `cwd` (where it was started), otherwise
`null`; `git` is read there first. `turn` (hub 0.1.22+) — `null` or `{startedAt, silentSince, finishedAt, lastMs, outcome, settling, background, seen?}`: the running turn began
at `startedAt` (moved forward by the time it waited for the human); `silentSince` — a working session has written nothing
since then (sent past 15 min); `finishedAt`, `lastMs` — the last turn ended then and took that
long (before 0.1.23 only a turn of 10 min or more; the built-in plugins still announce only those), `seen` (0.1.23+) — the human
has looked at the tab since then; there is no field when no turn has ended or the session's terminal cannot say (now only
Herdr can), `outcome: "error"` — it stopped on an API error (counted from 1 min); `background` — the turn is over, but a
background shell still works (counted as work in `idle`); `settling` — it has just stopped (Claude Code sessions up to 0.1.23; now a
turn is finished at once). Times are ISO 8601, unknown ones `null`. `limit` (0.1.22+) — `null` or `{until,
auto, over}`: the session stands on a usage limit; `until` — when it resets (`null` — not said), `auto` — whether the session
continues by itself then (`null` — not known), `over` — it has reset and the session still stands (one that continues by itself
gets 10 min from the reset or from the Mac waking up); it stays for 12 h after the reset, until the session goes on. The source is
the trusted-plugin line parameters `sessionTurnAt=` … `sessionLimitAuto=` ([`extension-points.md`](extension-points.md)).
`nameSource` — where the session name comes from (the `sessionNameSource=` parameter; `auto` — a title Claude Code
composed from the conversation, `derived` — from the folder and branch): `/state` shows the name as is, but an `auto`
name is not put into `Cache/claude-sessions.json` (`name: null`). These fields and the `Cache/claude-sessions.json` file
(below, "Other files") are metadata only. `terminal` and `focusable` (contract 3) are computed by the core on every
response and are not stored in the registry: `terminal` — the id of the terminal layer adapter (`lib/terminals/`) that
found the session tab (`cmux`, `herdr`, `tmux`, `iterm2`, `terminal-app`; a string, as in contract 3), otherwise `null` (a cmux
session is found by cmux's own session file, and one that file no longer lists — by its process: cmux is the nearest
terminal among its ancestors);
`focusable` — the tab was found and the adapter can switch to it (`session.focus`); `terminalInfo` — `{adapter, label,
capabilities, focusable, via}` or `null`: what the hub can do in that terminal (`focus`, `read-screen`, `send-text`,
`send-esc`, `launch`), `via: "bridge"` — through the cmux bridge. The adapter's availability (the cmux bridge) is not
included — see `bridge` and `terminals`.
`git` — the state of the working tree the session's folder belongs to (the `git` service), the same field in
`externalSessions[]`: `{"root":"~/Projects/app","branch":"main"|null,"dirty":5|null,"ahead":2|null,"behind":0|null,
"upstream":true,"tag":"v1.2.0"|null,"sinceTag":3|null,"sharedWith":["<sessionId>",…]}` or `null` — not a repository, not
known (yet), not read (below), the service is off; an older daemon has no field. `root` — the top folder of the working
tree, home-shortened (`git worktree` folders are different trees). `branch` — `null` for a detached HEAD. `dirty` — changed
files, untracked ones included (a new folder counts as one, a rename as two; submodules only when they point to another
commit), counted up to 1000 (`1000` means "that many or more"); `null` — the files were not read (too slow, or the
repository's filters cannot be switched off for certain). `ahead`/`behind` — commits against the local remote-tracking
branch, **as of the last fetch**: the hub never goes to the network. `upstream: false` — the branch tracks nothing (it was
not published, or was pushed without `-u`), then both are `null`; `upstream: true` with `null` — the tracked branch is gone.
`tag`/`sinceTag` — the nearest tag reachable from HEAD and the commits after it. `sharedWith` — other live sessions of
either list whose folder is in the same working tree; background runs (`claude -p`) are neither counted nor told. It is
a hint: no notification, no part in `idle`.
How it is read: once per working tree — when a session appears or changes its folder, when its turn ends, otherwise every
`services.git.intervalMs` (60 s, at least 10 s) while an event stream is open; a tree git does not read in 3 s is asked
less and less often (up to 30 min). A repository is not trusted: git runs under `sandbox-exec` without fork, exec, network
and writes, with its fsmonitor, hooks and filters switched off (`daemon/lib/git.mjs`). With filters off a file whose time
changed but whose content did not may count as changed until someone's `git status` refreshes the index (LFS). Folders macOS
guards with a permission prompt — `~/Desktop`, `~/Documents`, `~/Downloads`, iCloud Drive and other cloud storage, other
volumes — are not entered: `null`. The git is Xcode's or the Command Line Tools' own binary (then Homebrew's), never the
`/usr/bin/git` shim, so a Mac without the tools gets `null` and no install window. macOS only. Nothing of it is written to
the journal or to `Cache/claude-sessions.json`. The switch is `services.git.enabled: false`.
`externalSessions` (hub 0.1.3+, within contract 3) — sessions of other (non-Claude) agents that trusted plugins report
with `agentSession=<id> pid=<pid>` lines: `[{"sessionId":"cx-1","pid":48213,"startSec":1792600000,"kind":"external",
"agent":"codex"|null,"name":"Refactor auth"|null,"owner":"<plugin id>","updatedAt":0,"cwd":"~/Projects/app"?,
"terminal":"iterm2"|null,"focusable":true,"terminalInfo":{…}|null,"status":"busy"|"waiting"|"idle"|null,"turn":{…}|null,
"limit":{…}|null,"git":{…}|null}]` (`cwd` — only when the plugin gave `agentCwd=`; `status`, `turn`, `limit` (0.1.22+) — as
in `sessions[]`, `null` when the plugin doesn't report them; `git` — as in `sessions[]`). A separate list: `sessions` stays Claude Code only (its consumers and
`Cache/claude-sessions.json` see no change). There is no signature check, so the only operation is `session.focus
<sessionId>` (the "Go to tab" button when `focusable`); interrupt, stop, answers, typing do not apply. An entry goes when
the line disappears, the process ends (or its pid is reused) or the plugin is removed; updates come as the
`sessions.external` event. An older daemon has no field.
`terminals` — Settings → Terminal ([`extension-points.md`](extension-points.md#terminal-adapter-daemonlibterminalsidmjs)):
`adapters[]` — every built-in terminal adapter with its `capabilities`, `via`, `installed` (the app or binary is on this
Mac; `null` — unknown), `available`/`reason` (can run operations now; cmux that answers neither the hub nor a bridge — `false`,
`bridge-offline`), `reasonText` — the adapter's own text for `reason` in the hub language (its `messages` export; `null` —
the shell uses its own text for the code), `needsSetup` — the adapter says a human must set something up first (install a
helper, grant a permission: `available()` returned `{error, setup: true}`; the shell shows `reasonText` as a setup hint),
`messages` — all of the adapter's own texts `{code: text}` in the hub language (for refusals of its operations,
`409 facts:<code>` / `terminal:<code>`), `source` — `builtin` (`daemon/lib/terminals`) or `extension`
(`<home>/Extensions/terminals`, below "Extensions"), `sessions` (live sessions detected in it); `launch` — where `session.launch` opens a new tab
(`{adapter, why}`: `setting` — `services.terminal.launch`, `sessions` — most live sessions run there, `installed` — the
first installed of cmux, Herdr, iTerm2, Terminal) or `null` — no terminal can; `prefer` — the setting (`auto` by default).
`extensions` — external daemon extensions in `<home>/Extensions` (below, "Extensions"); an older daemon has no field.
`bridge` — the way to cmux tabs (the actions service; `null` if there is no such service): `online` — operations can run:
cmux answers the hub itself (`direct: true`, hub 0.1.24+: Socket Control Mode "Automation mode" in cmux, no bridge needed; the hub
asks its socket every 15 s) or the bridge is connected and polling
(stopped polling for more than 40 s — `false` and the `bridge.disconnected` event with `reason: "stale"`),
`since`/`version` — since when and which version (of the bridge), `command` — the bridge script path (the first of
`peer.bridgePaths`), `home`/`defaultHome` — whether the start command needs `AGENTHUB_HOME=…`. The bridge is the cmux
adapter's detail: without it the shell disables "Go to tab" and Esc only for sessions in cmux and shows the command with
"Copy" (`AGENTHUB_HOME=<dir> <command>` if the directory is not the default) — in the session list when such sessions
exist, and in Settings → Terminal under the cmux row.
`appPin` — what is pinned in `requirements.app` (`kind`: `cdhash` | `cert` | `other` | `none`) and when that requirement
appeared; `by`/`under` — as stated by whoever wrote it (`agenthub pin-app`), not a verified fact. `by` is a code or a
command: `agenthub pin-app`, `manual` (config.json changed bypassing pin-app), `unknown`; the human-readable text is
built by the shell (the note "The app was rebuilt and pinned · <time> · from a Claude Code session") and by push in the
hub language. `old` — the fingerprint before this change: `none` — the first pin (the note "The app was pinned", the push
"Agent Hub pinned"), `unknown` — the daemon does not remember what it was; `null` — the change was recorded by a daemon
older than 2026-11-05. Removing the pin — the push "Agent Hub pin removed", re-pinning — "Agent Hub re-pinned". `path` —
the bundle the daemon launches at startup and after a crash (`appPin.path`, realpath); `null` — no path (`--cert` mode,
a record from before 2026-11-06).
`hub` — where the hub lives: `home` — the state directory; `testMode` — this is not the default directory
(`AGENTHUB_HOME`), and the shell draws the «ТЕСТ · <directory>» label; `builtin` — where built-in plugins come from:
`copy` (`<home>/Builtin`, the copy that `agenthub install --apply` and `agenthub builtin update` put there), `repo` (the
working tree `<repo>/plugins`), `custom`. `builtinDir` — the directory the daemon runs on **now** (it reads
`builtinPluginsDir` at startup); `agenthub builtin` uses it to check whether the daemon has moved to the copy.
`author` — the author's name and GitHub login (the login only per GitHub rules; the shell shows the name first and the
login as a link to the profile); the same field in `GET /registry/catalog` comes from the index.
`title`, `desc`, `actions[].title`, `statusLabels` — in the effective hub language (the `lang` variants of the metadata).
`Item`: `{title, level, separator?, status?, event?, params:{color,sfimage,…}, offer?, session?}`;
`offer`: `{id, kind:"effect"|"action", primitive, action, level, label, appOnly?, input?, background?}` — `id` is passed
to `POST /actions/:id`; for a parameterized action the argument (from `arg=` in the output) is already part of the
offer and the `label`; `input: {placeholder, maxLength, pattern}` — the action takes text a human types (render a field;
`pattern` is the plugin's JavaScript pattern, for a hint only — the core checks it); `background: true` — pressing starts
a job (`jobs[]`). A line whose `href=`/`effect=` the primitive would refuse on every press (`open.url`: not http/https,
credentials in the URL — `message://`, `mailto:`) has no `offer`: the core journals a `warning` for the plugin instead
(re-review 71);
`actions[]`: `{id, level, title, arg, input?: {placeholder, maxLength, pattern?}, background?: true, net?: "none"}` (`input.pattern` — the
action's `inputPattern=`: `arg` is then the row argument) — `level` is the
effective level after the core's floors; `jobs[]` — running background jobs of the plugin `{id, actionId, title,
startedAt, pid}` (`title` — the action's title plus its `arg=` value; a second running job with the same title gets its
start time, "Long (14:05:31)"; only jobs of the plugin's current instance — after an update the jobs being stopped are
not listed): stop one with `POST /actions/job.cancel {"args":{"job":"<id>"}}` (app only; cli too on a test hub for a
test-tier plugin);
`tier` — the plugin tier: `builtin` (the app's directory), `local` (`Plugins/local`; `own` on a test hub with
`AGENTHUB_TEST_TIER=own`, then `testTier: true`), `own` (installed from your own folder after a human confirmed it in the
app), and for installed registry ones `official` or `community` — by the verified signed catalog **at check time** (the id is named `official`, the archive sha256 is the
same as in `plugins.lock`, the files on disk are exactly that archive), never from the plugin metadata and not from a
lock entry alone; if the registry owner demoted the tier, after `POST /registry/fetch` the plugin runs as `community`;
`trusted` = `builtin`, `official` or `own`;
`session`: `{id, pid, verified: true|false|null, label?: "signature not verified"}` (`label` in the hub language; `null` — the check is still running).

### `GET /events` — app, cli (SSE)
`text/event-stream`. Each event: `id: <seq>`, `event: <type>`, `data: <JSON>` (the JSON carries the same `id`, `type`,
`ts`). Every 15 s — a `: ping` comment. On connect a `snapshot` arrives (`{state: <as GET /state>}`); with a
`Last-Event-ID` header — the missed events from a buffer of the last 500, if they are there, otherwise a `snapshot` again.
In a replay the `plugin` event carries the plugin's **current** state (the buffer does not store frame snapshots), and
events of an already removed plugin are skipped — its `plugin.removed` follows in the same tail.
`seq` is an integer starting at the daemon start timestamp (ms × 1000, fits in 2^53): the previous instance's numbers are
always below the new instance's start, so after a daemon restart the client gets a `snapshot`, not a foreign tail.

| `event` | `data` |
|---|---|
| `snapshot` | `{state}` |
| `plugin` | `{plugin: <plugin state>, status: <worst status>}` — only when the plugin state changed; at most one per 250 ms per plugin (`plugins.emitMinIntervalMs`), the latest state always follows (trailing); the first change after a quiet period, the first frame after an action or a job's end and a change of `jobs` go out at once |
| `plugin.removed` | `{plugin: id, restart?: true}` — `restart`: the host removed the plugin to restart it (the same id on disk; it comes back with the next `plugin`), this is not a removal; if it does not come back, a `plugin.removed` without `restart` follows |
| `sessions` | `{sessions: [...]}` — the whole `sessions` list after a change, of `sessions[].git` too |
| `sessions.external` | `{sessions: [...]}` — the whole `externalSessions` list after a change, of `git` too (non-Claude agent sessions) |
| `estop` | `{on: bool}` |
| `action` | `{action: id, ok, plugin, primitive, job?}` — `job`: the background job the action started |
| `job.started` / `job.exited` | `{plugin, actionId, job, pid}` / `{plugin, actionId, job, ok, code, signal, cancelled?}` — a background job (`cancelled`: `cancelled`, `paused`, `plugin-removed`, `plugin-restarted`, `shutdown`) |
| `event.raised` / `event.cleared` | `{plugin, key: "<plugin>:<key>", status?, title?}` — from plugins' `event=` and `plugin-error`; `title` (raised only, when the row has one) — the sanitized text of the first row carrying the key, ≤ 120 graphemes |
| `push.notify` | `{notifyId, title, subtitle, body, plugin, key, digest, actions, href}` — show a macOS notification (the push service, [`daemon/lib/push/README.md`](../daemon/lib/push/README.md)); the shell shows a banner and answers `POST /push/ack`. `actions` — up to 2 banner buttons `[{offer, label, level}]`: the offers of the direct children of the line with `event=` (no typed-input offers), taken from the plugin's current frame when the banner is sent; pressing one is `POST /actions/:offer` exactly like the panel button (not `immediate` — the app's confirmation sheet first). `href` — the click target: the event line's `href=` when `open.url` would accept it (http/https, no credentials), else `null` (click — the plugin page). Both are empty (`[]`, `null`) for hub events, the digest and banners without the row text (untrusted plugins; a community event only with its reviewed rule). An older daemon sends neither: no buttons, click — the plugin page |
| `secrets.changed` | `{plugin, key, state}` — a declared secret was set or removed in the app (section "Secrets"); never the value |
| `extensions.changed` | `{extensions: <as in /state>}` — a file in `<home>/Extensions` appeared, changed or disappeared, or an approval, load or revocation happened (below, "Extensions") |
| `hook.setup` | `{hookSetup: <as in /state>}` — connecting or disconnecting the hook started or ended, the first event came, a CLI appeared or went; app only |
| `hook.card` / `hook.card.removed` / `hook.paused` | session answer cards, metadata only ([`hook.md`](hook.md)) |
| `app-pin.changed` | `{appPin: <as in /state>, old: "<fingerprint>"}` — `requirements.app` changed (a build was re-pinned) |
| `app-pin.path-changed` | `{appPin: <as in /state, with path>, old: "<previous path>"\|null}` — `appPin.path` changed with the same requirement (the bundle the daemon launches); connections are not dropped |
| `hub.stopping` | `{reason: "shutdown" \| "login-off"}` — a final exit of the daemon, nothing will start it again: `shutdown` — on `POST /shutdown` (the app is quitting; sent once, also when a SIGTERM stop had already begun), `login-off` — launch at login is off and the app did not appear; connections close next |
| `app.restart-stopped` | `{restarts, windowMs}` — the app keeps crashing, supervision (the app service) stopped restarting it; the push service → a notification |
| `settings.changed` | `{lang: {setting, effective, system, locales}}` — the hub language changed; `{checkPluginUpdates: bool}` — the "Check for plugin updates" switch; `{notifications: <as in /state>}` — "Settings → Notifications"; `{builtinPlugins: <as in /state>}` — a built-in plugin was turned on or off |
| `plugins.held` | `{builtinPlugins, heldPlugins}` (as in `/state`) — a scan held a plugin back or let it run: a built-in was turned off or on, a declared requirement disappeared or appeared |
| `hub-update.status` | `{hubUpdate: <as in /state>}` — something in the hub update changed: the check, the available version, installation progress, the hub pause (`blocked`) |
| `hub-update.available` | `{version, tag, from}` — a new release was found; once per version (`HubUpdate/check.json`), push "A new Agent Hub version is available" |
| `hub-update.restarting` | `{label, op}` — the hub is switching to another version: the app quits by itself **without** `POST /shutdown` |
| `hub-update.installed` | `{label, from, op, cdhash}` — the new version is confirmed (its app opened the stream); push "Agent Hub updated" |
| `hub-update.failed` | `{label, from, op, error, log}` — the installation or rollback failed; push "The Agent Hub update failed" |
| `hub-update.ready` | `{label, op, waiting, notify}` — the version is built and verified, but cards are waiting: restart only via `POST /hub-update/switch`. `notify: true` — the first time for this version (`HubUpdate/check.json → readyNotified`, only `op: install`): push "A new Agent Hub version is built — waiting for restart" (`@hub:hub-update-ready:<label>`) |
| `hub-update.tag-moved` | `{version, tag, old, new}` — the tag of the version the hub would offer moved to another commit; push "Agent Hub release tag moved" (immediately, during quiet hours, banner bypassing the shell) |
| `connections.changed` | `{connections: <as in /state>}` — an OAuth connection changed state: sign-in started, completed, cancelled, expired, "Disconnect", a new MCP call (`calls24h`, `nextAt`, `why`); no tokens (section "Connections") |
| `awake` | `{awake: <as in /state>}` — the section changed: the switch, the rule, the power source or the charge |
| `awake.low-battery` | `{charge, threshold}` — the battery guard returned sleep (the awake service); the push service → a notification "Battery low — sleep is back" |
| `idle.verdict` | `{idle: <as in /state>}` — the "can I shut down" verdict, its lines or "checked" changed (the idle service; recomputed on any bus event, at most once per tick) |
| `action.started` | `{action, plugin, actionId}` — a plugin action started running; the end is the `action` event |
| `plugins.busy` | `{busy: [{id, op: "install"\|"update", title, version, since}]}` — a plugin installation / update started or ended (downloading and checking the archive, writing files) |
| `plugins.own-request` | `{requestId, plugin, version}` — a new own-plugin request; `{requestId, plugin, done: installed\|declined}` — the request is gone. The shell re-reads `/registry/installed` |
| `plugins.own` | `{plugin, status}` — the state of an own plugin's folder changed (`ok`, `update`, `paused`, `missing`, `broken`) |
| `plugins.own-updated` | `{plugin, version, from, files}` — an own plugin's folder changed without new permissions, and the hub installed the new copy by itself (no consent window); the push service shows "Plugin updated — "<title>" updated to <version>" (`@hub:plugin-own-updated:<id>:<version>`, kind `updates`) |
| `plugins.updates` | `{pluginUpdates: <as in /state>}` — something in `pluginUpdates` changed: the list of available updates, a check error, the next check time (including a retry after the same error), the switch or the hub language (titles) |
| `plugins.registry-keys` | `{changed: [<as /state.registryKeys>]}` — a registry's key in `config.json` stopped matching the accepted one, was accepted or was put back |
| `plugins.update-available` | `{plugin, title, installed, version, permissionsGrow}` — a new version of an installed plugin, **once** per "id@version" (also across restarts: `Registry/updates.json`); the push service → a macOS notification "Update available: Builder 0.4.1" — the title from the verified catalog in the hub language, as in the popover (`@hub:plugin-update:<id>:<version>`, no flap window) |
| `bridge.connected` / `bridge.disconnected` / `bridge.op` / `bridge.launch.registered` / `bridge.launch.timeout` | cmux tabs are within reach or not, and session launches ([`bridge/README.md`](../bridge/README.md)); `direct` in `bridge.connected` — cmux answers the hub itself (`true`) or the way is the bridge again; `bridge.disconnected` with `reason: "direct-off"` — cmux quit or no longer lets the hub in, with `reason: "stale"` — the bridge stopped polling without `bye`, `bridge.connected` with `reason: "resumed"` — it is polling again |
| `usage.updated` | `{ok, error}` — the usage service refreshed the quota cache (`error` — a code or `null`; no rows and no token) |
| `models.updated` | `{ok, error, models}` — the models service's outcome or model list changed (`error` — a code or `null`, `models` — how many; no ids and no token) |
| `plugins.catalog` / `plugins.installed` / `plugins.removed` / `plugins.blocked` / `plugins.quarantined` | the plugin manager ([`plugins-registry.md`](plugins-registry.md)) |
| `<ext>.*` | other extension events (`source` — who sent it) |

### `POST /actions/:id` — app, cli
`:id` is an `offer.id` from `/state` (a plugin offer: the arguments come from the offer, `args` from the body are
ignored) **or** a primitive name (`open.url`) with arguments in the body. A declared plugin action (`<agenthub.action>`)
can only be called through an offer.

Body: `{"args": {...}, "input": "…", "confirmToken": "…"}` (all optional). `input` — the text a human typed into the
field of an offer with `input` (see below); for any other target it is ignored.

The order of core checks: target → peer class → hub pause (estop) → arguments of a direct primitive call → `verifyFacts`
→ confirmation → run. Arguments are checked **after** the peer class: `POST /actions/session.stop` with an empty body from
cli gets `403 peer:cli`, not `400 args:…` (UI pass 2026-11-05).

- Level `immediate` and not app-only — `app` and `cli`.
- Levels `confirm`/`confirm-cost` and app-only primitives (`session.respond|launch|stop|interrupt`, `process.*`) —
  **`app` only**; otherwise `403 peer:cli`. Actions of non-built-in plugins — **always `app` only**, at any level (the
  offer has `"appOnly": true`): an official (or own) plugin without declared network access may declare `immediate`
  (since 2026-11-09 — for example, a mode toggle) — then without a confirmation window, but not from cli; with network
  access or a price on the action (`cost=`) — at least `confirm-cost`, unless the action declares `net="none"` (then
  the network floor is lifted for it; a `cost=` still counts). A community plugin's action — at least `confirm`. The one
  exception to "app only": a test hub started with `AGENTHUB_TEST_TIER=own` (and `AGENTHUB_HOME` other than the live
  directory) lets cli press actions of its test-tier plugins (`plugins[].testTier`) at any level; the 428 token is not
  bound to the requester's pid there. The same hub lets cli call `job.cancel` for a job of a test-tier plugin (a job of
  any other plugin stays app only: `403 peer:cli`).
- **Input actions** (`offer.input`, contract 3 additive): app only, any tier (cli on a test hub as above). The text is checked like an argument —
  `400 input:required|too-long|control|option-like|pattern` (empty, over `maxLength` characters, control or format
  characters including line breaks, a leading `-`, not matching the declared pattern). It goes to the action process on
  **stdin** — the text, one `\n`, end of input — never into argv; the journal records `inputLength`, never the text; a
  streamable plugin's `actionResult` gets `arg: null` and `inputLength`. An `immediate` input action needs `input` in the
  request. At `confirm`/`confirm-cost` the app may send the request without `input`: the 428 then carries
  `"input": {placeholder, maxLength, pattern}` and the text says it is typed in the window — the app shows the field in the
  confirmation sheet and repeats the request with `input` and `confirmToken` (such a token accepts any valid text); a
  request with `input` gets a 428 whose text quotes it, and its token accepts only that text (`403 confirm:invalid`).
  An input action declared with `inputPattern=` (contract 3 additive, re-review 65) is also bound to a row: the offer
  carries the row's `arg=` value (checked against the action's `arg=` pattern, `409 facts:bad-arg` when it no longer
  matches), it goes to argv as for any parameterized action, `offer.label`, the 428 text and `actionResult.arg` name it,
  and the typed text is checked against `inputPattern` (that is `input.pattern` then); the text still goes only to stdin.
  The request body is the same: `input` (+ `confirmToken`), never `args` — the row value comes from the offer.
- **Background actions** (`offer.background`): the request returns as soon as the job has started —
  `200 {"ok":true,"result":{"ok":true,"job":"<16 hex>","pid":…}}`; `409 facts:jobs-limit` — the plugin already has
  `plugins.maxJobsPerPlugin` (4) jobs (jobs still starting count too; jobs of a removed or updated instance that are being killed do not). The job is listed in `plugins[].jobs` and in the idle verdict, journaled
  (`job-start`, `job-exit`), has no timeout, and is stopped by `job.cancel`, the hub pause, removing/disabling/updating
  the plugin and the daemon stopping — not by a restart of the plugin's streamable process.
- The core decides on confirmation: the first request without a token →
  `428 {"error":"confirm-required","needsConfirm":true,"token":"…","level":"confirm","text":"<core text>","cost":null|"…","expiresInMs":120000}`.
  The app shows `text`/`cost` in an `NSAlert` and repeats the request with `confirmToken`. The token is single-use,
  lives 120 s, and is bound to the action with its arguments, to the plugin action fingerprint (command, level, argument
  pattern, plugin version and tier) and to the requester's pid: a token issued for one version's text gives
  `403 confirm:invalid` after the plugin is updated. Extra 428 fields (additive): `row` — the sanitized title of the
  row that carries the button (≤ 120 graphemes, control characters replaced), also quoted at the end of `text`; a child
  row whose text only repeats the action's title gives its parent row's title instead. The same offer (same action and
  arguments) on rows with different titles is split into one offer per title, so `row` is always the row that was
  pressed. The first title in frame order (header lines, then body) keeps the usual id; each further title gets an id
  derived from the base id and its position (not from the text), so ids stay stable when a row text changes every frame
  (a time in it) and when a later copy appears or disappears. When a copy appears before it, the id moves to that
  copy — the same action and arguments, so an open confirmation still runs (re-review 64, review 3);
  `input` (above); `background: true` — the action starts a job; `parts` (plugin actions, task 100) — the same
  confirmation by parts for a shell that lays the window out itself: `plugin`, `tier`, `title`, `command`, `arg`,
  `row`, `parentRow` (the row a child button hangs under, even when the button has its own text), `costNet` (the hub's
  words about network or quota; only for `confirm-cost`, and the generic line only when no host is declared and the
  action says nothing about its cost), `note` (the action's `cost=` words, without the hub's prefix), `notePlugin`
  (`note` is a plugin author's words, not a built-in plugin's), `input` (the typed text, if sent), `background`.
  `text` and `cost` stay whole for older shells.
- Success: `200 {"ok":true|false,"result":{…scalars only…}}`. After the action a standard plugin is restarted, a
  streamable one gets `{"type":"actionResult","id","actionId","primitive","arg","ok","code","inputLength"?,"job"?}` on
  stdin (`arg` — the checked argument value from the offer or `null`).
- A plugin action: the core writes the confirmation text in the hub language (`lib/i18n.mjs`) —
  `«<название>» (<уровень>) просит: «<title>» для <значение>. Выполнится: <команда>.` / `"<plugin>" (<tier>) asks to: "<title>" for <value>. Will run: <command>.`,
  where the command is shown as it will run: the value replaces the word `{name}`, or without it goes at the end
  (`my-tool.30s.mjs --action skip ABC-1`); the price comes from the core (`confirm-cost`: "The command may access the
  network: <hosts>") plus the author's words marked "According to the plugin: …". `title`/`cost` are taken in the hub
  language from the `title-xx`/`cost-xx` metadata, if present; all variants are part of the action fingerprint, so a
  language change does not cause `facts:action-changed`. Before the confirmation and the run the core re-reads the plugin
  file metadata from disk: an argument that does not match the current pattern — `409 facts:bad-arg`; the command, level,
  pattern, version or plugin tier changed (the file was replaced before a rescan, updated, demoted) —
  `409 facts:action-changed`. The command is argv without a shell, the argument value is a separate element. `result`:
  `code`, `timedOut`, `durationMs`, `reason` (the action's last stdout line `reason=<code>` — the plugin's own
  machine-readable refusal reason), `message` (contract 2: a `message=<text>` line among the last 5 non-empty stdout
  lines — an explanation for the human in the hub language, the plugin gets `AGENTHUB_LANG`; cleaned like `activity=`
  phrases, up to 120 graphemes) and, since hub 0.1.6, the optional refusal details `hint`, `session` and `facts` (the
  `hint=` / `session=` / `fact=` lines among the last 12 non-empty stdout lines of a foreground action; `facts` — up to
  three `"<label>: <value>"` strings, the only list a result carries). The shell shows a refusal in its own window:
  `message` is the headline (without it — "The plugin refused", the reason code in small print), then the "Action" row,
  the session's tab, the `facts` rows and the `hint` — see [`extension-points.md`](extension-points.md), "Refusal
  details". The hub has no texts of its own for specific plugins' codes.

### `POST /estop` — app, cli (hub pause)
In the UI it is «Пауза хаба» / "Pause hub", lifting it — «Снять паузу» / "Resume hub" (the button, the banner, the icon
menu and the app menu use one label); the internal name of the route, event and file is still `estop`/`ESTOP`.
`{"on": true}` — turn on (any of app/cli, `agenthub pause`; creates the file `<home>/ESTOP`). `{"on": false}` — lift,
**app only** (or delete the file by hand). Response `{"estop": bool}`. The pause can also be turned on by creating the
file — the daemon sees it right away (fs.watch) and checks it on every action.
Contract 3: every plugin run gets `AGENTHUB_PAUSED=1` while paused and `0` otherwise, and setting or lifting the pause
(both by route and by file) restarts plugins, like a language change: streamable ones from scratch, interval ones out of
turn, with `AGENTHUB_REFRESH_REASON=Paused|Resumed`. This way a plugin with deferred background work (for example,
typing a command into a tab once the session is free) holds it back while paused.
While paused: all actions except `open.url`/`open.file` (`safeUnderEstop`) → 423 — answering sessions from the hub,
launching, interrupting and stopping sessions, switching to tabs (`session.focus`, `terminal.focus`; `cmux.focus` — its
deprecated alias),
plugin action buttons, installing and updating plugins; `/hook` → `{}` (sessions ask in the terminal as usual; handlers
still receive `SessionStart`, `SessionEnd` and `Stop` while paused — the interactive session registry stays in sync with
Claude). Statuses, plugin polling, notifications, opening links and files, and removing plugins keep working.

### `GET /settings` — app, cli; `PUT /settings/lang`, `PUT /settings/plugin-updates`, `PUT /settings/hub-updates`, `PUT /settings/launch-at-login`, `PUT /settings/notifications`, `PUT /settings/builtin-plugins` — app only
The hub language (UI pass 2026-11-05). `GET` → `{"lang": {"setting": "system"|"ru"|"en", "effective": "ru"|"en", "system": "ru"|"en", "locales": ["de-DE", "en-US"]}, "checkPluginUpdates": {"setting": true}}`
(the same as `GET /state.lang`). `PUT /settings/lang {"lang": "system"|"ru"|"en"}` → `200 {"lang": {...}}`;
cli — `403`, an invalid value — `400 args:lang:enum`. Stored in `<home>/settings.json` (0600) — not in `config.json`,
which the build pin watches. "system" = ru if the first macOS language (`defaults read -g AppleLanguages`) is Russian,
otherwise en; re-checked once a minute together with `locales` (one `defaults` call for both). The UI has only ru and en (a third UI language is out of scope); `locales` — the
system preferred languages as BCP-47 tags in order (at most 8; `AGENTHUB_SYSTEM_LOCALES="de-DE,en-US"` overrides them for
checks): plugins get them in `AGENTHUB_LOCALE`, and they choose plugin metadata translations in any language (
`lib/i18n.mjs` `contentLang`: the hub language if the plugin has it → the system languages up to the first ru/en one → the
plugin's base text). A change of `locales` alone (noticed within about a minute) re-translates plugin labels from
metadata and emits `settings.changed {lang}`, but does not restart plugins (they get the new `AGENTHUB_LOCALE` at their
next start or run). On a change — the journal record `settings-changed`, the SSE event
`settings.changed {lang}`, plugins get the new `AGENTHUB_LANG` (streamable ones restart — consecutive changes are chained,
one process; interval ones run out of turn), plugin labels from metadata are translated, and the texts of
confirmations, hook refusals and notifications are built in the new language.

`PUT /settings/plugin-updates {"enabled": true|false}` — "Check for plugin updates" (same place,
`settings.json → checkPluginUpdates`, `true` by default) → `200 {"checkPluginUpdates": {"setting"}, "pluginUpdates":
<as in /state>}`; cli — `403 peer:cli`, not a boolean — `400 args:enabled:type`. Journal `settings-changed`
(`key: checkPluginUpdates`), events `settings.changed {checkPluginUpdates}` and `plugins.updates`. Turned on — the first
check in ~1 min; turned off — no network and no notifications (the already known list stays in `/state`).

`PUT /settings/hub-updates {"enabled": true|false}` — "Check for hub updates" (`settings.json → checkHubUpdates`, `true`
by default; 2026-11-06, [`hub-updates.md`](hub-updates.md)) → `200 {"checkHubUpdates": {"setting"}, "hubUpdate": <as in
/state>}`; cli — `403`, not a boolean — `400 args:enabled:type`. Journal `settings-changed` (`key: checkHubUpdates`),
event `settings.changed {checkHubUpdates}`. `GET /settings` also returns `checkHubUpdates: {setting}`.

`PUT /settings/launch-at-login {"enabled": true|false}` — "Launch at login" (`settings.json → launchAtLogin`, `true` by
default; decision 2026-11-07): the daemon + app pair → `200 {"launchAtLogin": {"setting"}}`; cli — `403`, not a boolean
— `400 args:enabled:type`. Journal `settings-changed` (`key: launchAtLogin`), event `settings.changed {launchAtLogin}`;
`GET /settings` and `/state` return `launchAtLogin: {setting, launchAgent?}`. It takes effect at the next daemon start
(how — "App supervision", item "Launch at login"). The app's former registration in "Login Items"
(`SMAppService.mainApp`) is not needed — the shell removes it, but only based on a state snapshot showing that the
daemon will launch the app at login: `launchAtLogin` is present, `appPin` has a `path`, `launchAgent` is not `missing`.
Otherwise the registration stays (the "run agenthub pin-app" banner says what is missing).

`PUT /settings/builtin-plugins {"id": "<built-in id>", "enabled": true|false}` — turn a built-in plugin on or off
(`settings.json → builtinOff`, the ids turned off; nothing by default) → `200 {"builtinPlugins": <as in /state>}`. cli —
`403`; `id` not a string — `400 args:id:type`, `enabled` not a boolean — `400 args:enabled:type`; not a built-in the
last scan found — `404 builtin:unknown`. On a change: journal `settings-changed` (`key: builtinPlugins`, `plugin`,
`value`), the plugins are rescanned (turned off — stopped with no frames, notifications or section; turned on — started
again), then events `plugins.held` and `settings.changed {builtinPlugins}`. The same value again changes nothing. The
plugin's files and `PluginData` stay; the switch lives in `settings.json`, which neither `agenthub builtin update` nor a
hub update rewrites, so a built-in turned off stays off when its files are copied anew. `GET /settings` returns
`builtinPlugins` too. There is no CLI command: other plugins have no on/off command either.

`PUT /settings/notifications` — "Settings → Notifications" (`settings.json → notifications`, 2026-11-09;
`daemon/lib/push/prefs.mjs`, [`daemon/lib/push/README.md`](../daemon/lib/push/README.md)). The body is a partial edit:
`{"enabled"?: bool, "kinds"?: {"sessions"|"finished"|"updates"|"problems"|"other": bool}, "plugins"?: {"<plugin id>": bool},
"quiet"?: {"enabled"?: bool, "start"?: "HH:MM", "end"?: "HH:MM"}}` → `200 {"notifications": <as in /state>}`. cli and an
unpinned build — `403`; errors — `400`: `args:body:type|keys`, `args:enabled:type`, `args:kinds:type`, `args:kinds:enum`
(including `security` — security exceptions cannot be turned off — and the former contract 1 kinds `runs`/`night`),
`args:plugins:type|id|too-many`, `args:quiet:type|keys|time`, `args:quiet:empty` (start = end).

**Contract 2 (2026-11-09).** There are four core kinds — `sessions`, `updates`, `problems`, `other` (plus the
non-switchable `security`). Everything a plugin declared with `kind="plugin"` is silenced by **its own toggle** —
`plugins.<id>`; the daemon builds the `notifications.plugins: [{id, title, on, labels, legacy?}]` lines from installed
trusted and community plugins with such rules (the title in the hub language, `labels` — the labels of its rules): no plugin — no
line. Migrating former settings: turned-off `kinds.runs`/`kinds.night` in `settings.json` turn off the toggle (without an
explicit choice) of a plugin whose rule declared that kind (`kind="runs|night"` — a deprecated synonym, or
`kind="plugin" was="runs|night"`); such an inference is fixed right away as an explicit `plugins.<id> = false` (journal
`settings-migrated {plugin, from}`), and the line is marked `legacy: true` until the human touches it. The migration
happens once (only for plugins installed at the first scan) and survives a hub rollback to a contract 1 core: in
`settings.json` the turned-off `runs`/`night` stay in `notifications.kinds`, and the plugin toggles live in the top-level
key `pluginNotifications` ([`daemon/lib/push/README.md`](../daemon/lib/push/README.md), "Migration"). Journal
`settings-changed` (`key: notifications`, `value` — the edit body), event `settings.changed {notifications: <in full>}`;
the push service applies it right away. `GET /settings` and `/state` return `notifications`: `enabled`, `kinds`,
`plugins`, `quiet` with `from` (`settings` — set here; `config` — `services.push.quietStart/quietEnd` from config.json
while nothing is set here; equal start and end there mean "no quiet hours", `enabled: false`; `default` — 23:00–08:00)
and `timezone` (the zone in which the daemon computes quiet hours: `services.push.timezone` or the system one),
`awayAfterMs` (the idle threshold after which the human counts as away from the Mac, `services.push.idleThresholdMs`:
quiet hours then hold banners for the digest), `security` — the list of what cannot be turned off (hub events and trusted
plugins' rules with `kind="security"`: `key`, `plugin`, `pluginTitle?`, `label` in the hub language), `service` (the push
service is not turned off in config.json), `channels` (hub 0.1.3+: where notifications go — `mac`, the banner, always
first, then the channels of `services.push.channels` in config.json and the ones hub services registered: `id`,
`type` (`mac|webhook|ntfy|service`), `label`, `security` (also gets security exceptions), `events` (its filter, `null` —
everything); **never a URL, topic or token**; empty while the push service is off). An event whose rule has `macOnly`
(`<agenthub.push macOnly="true">` or `services.push.rules`) goes to `mac` only. The app lists the channels other than
`mac` in Settings → Notifications. A turned-off kind does not arrive at all — no `push.notify`, no osascript, no
digest; it stays in the plugin's `/state` and in the journal (`push-muted`).

### Connections — `GET /connections` (app, cli), `POST /connections/:id/connect|cancel|disconnect` (app only), `POST /connections/:id/mcp`, `POST /connections/:id/http` (a plugin process)
The hub signs into external services via OAuth 2.1 and calls their MCP servers on behalf of plugins (the `oauth`
service, `daemon/lib/services/oauth.mjs`, `lib/oauth.mjs`, `lib/mcp-client.mjs`; routes — `lib/routes/connections.mjs`;
decision 2026-11-09). **The core does not know which connections exist** (contract 2): plugins declare them themselves
with the tag `<agenthub.connection id=… type="mcp" url="https://…" scope=… tools=… interval=… budget=… title=…>why</…>`
([`extension-points.md`](extension-points.md)). The core takes a declaration only from trusted plugins
(builtin/official/own), with the plugin id or `<plugin id>.<name>` (the whole id starts with a letter, up to 64), and
only if the `url` host (and the authorization server `hosts`) is in the plugin's `<agenthub.net>`; otherwise — the
journal record `connection-rejected {plugin, connection, why: id|net|duplicate|taken}` and no connection. A plugin
restart (`plugin.removed` with `restart: true`) does not touch the connection: an ongoing sign-in and the result cache
stay. If the plugin was removed (or stopped declaring the connection) but the sign-in remains in the keychain, the
connection is **orphaned**: listed with `orphan: true`, only `disconnect` (`connect` — `409 oauth:orphan`, plugin calls —
`409 oauth:orphan`); after a daemon restart such connections are found via `Cache/oauth-<id>.json` (call timestamps,
plugin id and title, no tokens); "Disconnect" removes the sign-in, the line and this file (journal
`connection-orphaned`). If the plugin comes back, it is a regular connection again with the previous sign-in. Removing a
plugin "with data" (`POST /registry/remove` with `purge`, event `plugins.removed {purge: true}`) also removes the
sign-in of its connections (journal `connection-purged`). For an own plugin a connection is a `connections` permission
in the consent window (address, scope, allowlist; anything new is a permission increase). No service —
`503 oauth:disabled`; an unknown `:id` — `404`. The examples below use a `tix` connection to
`https://mcp.example.com/mcp`.

**Sign-in** (`POST /connections/tix/connect`, no body needed) → `200 {authorizeUrl, expiresAt, connection}`. The shell
opens the `authorizeUrl` page (the default browser); the confirmation happens on the service's site, the hub shows no
window of its own. Before that the core:
- discovers the authorization server: a request without a token → `401` with `WWW-Authenticate … resource_metadata=` →
  resource metadata (RFC 9728; only from the same origin as the resource; `resource` must match) → server metadata
  (RFC 8414; `issuer` must match). Without `S256` in `code_challenge_methods_supported`, without
  `registration_endpoint` or without `none` among the client authentication methods — refusal `oauth:discovery`. All
  addresses are https on the connection's hosts (the `url` host and `hosts` from the declaration); in test mode also a
  double on 127.0.0.1/localhost. Metadata is cached for an hour;
- registers a **public** client (RFC 7591: `token_endpoint_auth_method: none`, no client_secret; `grant_types` — the
  intersection of `authorization_code`, `refresh_token` with what the server declares — sometimes only
  `authorization_code`; both 200 and 201 responses are success). The registration is kept and reused at the next sign-in
  if the same receiver port is free (otherwise a new registration with a new redirect address);
- starts a **temporary receiver** `http://127.0.0.1:<random port>/oauth/callback` — the only place where the daemon
  listens on TCP: 127.0.0.1 only, only `GET` on this path, a 5 min lifetime (`loginTimeoutMs`), one acceptance: the first
  request with the correct `state` (constant-time comparison) and the correct `iss` (RFC 9207: if the server declared
  it, a response without `iss` is not accepted) closes the receiver; a foreign `state` — `400`, the sign-in keeps
  waiting; `error=access_denied` — the sign-in is cancelled;
- PKCE `S256` (verifier — 32 random bytes), `state` — 24 bytes, `scope` — the words from the plugin declaration that the
  server lists (for example `read`: then the server itself enforces "read-only"), `resource=<MCP address>` (RFC 8707).
  The code, verifier and state live only in memory.

The code exchange (`code_verifier`, `resource`, `redirect_uri`, `client_id`) happens before answering the browser: the
page tells the truth ("<name from the declaration> connected — you can close this tab" / "it did not work"; the name is
escaped), in the hub language. Errors (`connection.error` and the route response `error`, `oauth:<code>`): `discovery`
(the details are in the response `reason` and `connection.errorReason`: `resource-mismatch`, `issuer-url`, `no-s256`,
`no-public-client`, …; `no-resource-metadata`/`no-as-metadata` can also come from a server failure), `register`,
`exchange`, `invalid-grant`, `denied`, `iss-mismatch`, `timeout`, `keychain`, `keychain-read` (`503`: the keychain did
not answer), `no-keychain` (`409`: the secrets service is off, or in test mode there is no `security` double), `net`,
`http`. `POST …/cancel` — abort an ongoing sign-in (the state returns to what it was). A repeated `connect` aborts the
previous sign-in.

**Storage.** The client registration and tokens live **only in the keychain**, through the `secrets` service (the
`secrets.store` fact): service `agent-hub.oauth`, entries `<id>.client` and `<id>.token` (the connection id; before
contract 2 the same names — an existing sign-in is kept), the value is JSON in base64url. A token remembers the resource
address it was issued for (`resource`): if the plugin changed `url`, the old token is not sent to the new address, the
connection becomes `disconnected` (journal `oauth-resource-changed`), and a new sign-in is needed. An entry from before
contract 2 does not remember an address: on first read it is bound to the declared address (journal
`oauth-resource-pinned`) if a built-in or official plugin declared the connection; for an own plugin it is not accepted
(journal `oauth-resource-unknown`, a new sign-in is needed): an own plugin with the same id could have appeared after the
official one was removed. Writes go through stdin of `security -i` (`lib/keychain.mjs`), not argv. `oauth.*` keys are
never given to plugins (`denyReason` → `reserved`, including a plugin with id `oauth`). Neither the token, the code nor
the verifier ever reaches the journal, the bus, SSE, `/state`, route responses or plugins; the service reads the token
itself from the keychain on every call. `security -i` reads a line of at most 4095 characters: a longer entry is not
written as one line (`writeItem` → `too-large` without calling `security`, the previous entry stays intact), and the
store splits the value into parts `<entry>.<a|b><n>` with a header `parts_<generation>_<n>_<sha256>` (the header is
written last, the parts of the previous generation are deleted afterwards). A keychain read failure (timeout, a locked
keychain, a code ≠ 44) is not "no entry": at startup the connection stays `unknown` with the `keychain-read` error and is
re-read after `reloadMs` (60 s) or on a plugin call; during a call — an `error` backoff, without marking a sign-in
failure. **"Disconnect"** (`POST …/disconnect`) deletes both entries; if the token was not deleted —
`500 oauth:keychain-delete`, the state is unchanged (the sign-in stays in the keychain), and the "Disconnect" button
stays. The hub does not try to revoke the granted access on the service side (MCP servers usually do not declare a
`revocation_endpoint`) — the shell suggests doing it in the service's settings.

**Expiry and revocation.** If the server issued a refresh token, the service refreshes access itself (ahead of time if
less than 1 min remains, and on a `401` from MCP; a new refresh token replaces the old one — rotation; only the core
refreshes). No refresh token (the server did not issue one), it was revoked (`invalid_grant`) or the server answered
`401` — the `expired` state: the shell says "Sign-in expired or access revoked — connect again", the plugin gets
`409 oauth:expired`, journal `oauth-expired`. A network failure or `5xx` during refresh is not expiry: the plugin gets
`200` with `error: oauth:refresh`, an `error` backoff, the refresh token is intact. A `403` from MCP (except
`invalid_token`; `insufficient_scope` — the sign-in lacks permissions) is not expiry either: `error: mcp:forbidden`,
`connection.error: forbidden` (`errorReason` — the error from `WWW-Authenticate`), a `why: forbidden` backoff for an
hour.

**An MCP call on behalf of a plugin** (`POST /connections/tix/mcp {tool, args, fresh?}`, peer class `cli`). The core
recognizes the plugin by the peer pid on the socket (the `pluginByPid` fact with `{actions: true}`: a running standard
run, a streamable process or an action a human started — not a descendant); the plugin must be **trusted** (builtin/official/own), **the one that declared the
connection**, and have the service host in `<agenthub.net>`; the tool must be on the declaration's allowlist
(`tools=`). Refusals: `403 mcp:not-a-plugin|mcp:untrusted|mcp:not-owner|mcp:net-not-declared|mcp:tool-not-allowed`,
`403 net:none` (hub 0.1.3+: the caller is the process of an action, or a background job, declared with `net="none"` —
it promised no network, and the hub's proxy is network; journal `mcp-denied` with `action`),
`400 args:tool:required|args:args:type|args:fresh:type`, `413 too-large` (arguments > 8 KB),
`409 oauth:not-connected|oauth:expired|oauth:unavailable` (with `connection`). A `200` response:
`{ok, result: <the tools/call result: content, structuredContent?> | null, fetchedAt, nextAt, why, intervalMs,
calls24h, dailyBudget, fresh, pending?, error?, errorText?}`. A result with `isError` (not a rate limit) is not a
successful refresh: it is not stored in memory, `lastOkAt` does not move, the previous result stays,
`error: mcp:tool-error` and `errorText` — the service text as one line up to 300 characters (repeated in answers from
memory until a successful call), a `why: tool-error` backoff. The protocol is Streamable HTTP: `initialize` and
`notifications/initialized` once per session (`Mcp-Session-Id`, `MCP-Protocol-Version`), the response is JSON or SSE; if
the server forgot the session (`404`) — one retry with a new one.

**Writes: `fresh: true`.** A call that changes something on the service (or a refresh a human asked for) passes
`fresh: true` (a boolean; anything else — `400 args:fresh:type`). Since hub 0.1.3 two more calls count as fresh without
the flag, so a write is never answered from the cache: a tool the declaration lists in `writes=` (a subset of
`tools=`; `GET /connections` and `/state` show it as `writes`), and any call from a foreground action process
(a human pressed the button) — even one with an explicit `"fresh": false`, on `/mcp` and `/http` alike. A background
job follows the interval cache like a run and passes `fresh: true` itself when it needs a current answer: forcing every
poll fresh would spend the daily budget and mark the plugin's cached results stale each time (review 3). It skips the interval cache and is not merged with an
identical call in flight; the reply waits for the service (the call's own 20 s deadline, not `callWaitMs`). The daily
budget and every backoff still apply: if the connection is gated, the call is **not made** —
`429 {error: "mcp:wait", why, nextAt, intervalMs, calls24h, dailyBudget}` (no previous result is passed off as the
answer). A `200` response has the same shape as above: success — `{ok: true, result, fetchedAt, fresh: true, nextAt:
null, why: null, …}`; a failure — `{ok: false, result: null, fresh: false, error, errorText?}`. The result is not kept in
memory; a tool error (`mcp:tool-error`) on a fresh call starts no backoff (it is usually the input, not the service)
and is not repeated in later answers. A successful fresh call marks every cached result of that plugin on that
connection **stale**: the next ordinary call goes to the service (subject to the gate; while gated it still gets the
previous result), and a read that was in flight during the write is stored stale too. Journal: `mcp-call` with
`fresh: true`.

**The core enforces the rate, not the plugin.** The same request (plugin + tool + arguments) runs at most once per
`intervalMs` (`interval=` from the declaration, 15 min by default; the core keeps it within 5 min … 24 h); between calls
the plugin gets the previous result from the service's memory (`fresh: false`). Daily budget: at most `dailyBudget − 4`
calls in 24 h (`budget=` from the declaration, 100 by default; core limits 1…10000; the core knows nothing about the
service's plans) (`why: budget`); a call let through is counted from that moment (before the keychain read), so
parallel calls cannot all pass the gate before the first one is recorded. A service rate limit — `RATE_LIMIT_EXCEEDED` in a JSON-RPC error or in a tool result
(`retryAfter` — seconds, ms or an epoch timestamp; 1 min … 24 h), `429` with `Retry-After` — backoff (`why: rate-limit`;
without `retryAfter` — 15 min → 30 min → 1 h → 3 h → 6 h); `x-ratelimit-remaining ≤ 2` — wait for
`x-ratelimit-reset` (`why: http-limit`); other failures — 1 → 2 → 5 → 10 min (`why: error`). If the service does not
answer within `callWaitMs` (3 s) — `pending: true`, the call completes in the background and lands in the service's
memory. Call timestamps, the backoff and the sign-in failure mark survive restarts: `<home>/Cache/oauth-<id>.json` (0600;
only times — at least as many timestamps as the daily budget, otherwise a budget above 500 could not be enforced — plus
the plugin id and title, no tokens or content). Response content lives only in daemon memory. Journal:
`mcp-call {connector, plugin, tool, fresh?, ok, error?, ms}`, `mcp-call-failed {kind, status, waitS, fresh?}`, `mcp-denied`.

`/state.connections` and `GET /connections` → `[{id, title, note, plugin, orphan?, host, tools, type, apiHosts?, methods?,
paths?, state, since, error, errorReason, scope, requestedScope, expiresAt, refresh, login: {startedAt, expiresAt} | null,
intervalMs, dailyBudget, calls24h, lastOkAt, nextAt, why, keychain}]` (`type`: `mcp` | `http`; for `http` — `apiHosts`,
`methods`, `paths` from the declaration and `tools: []`); `state`: `unknown` (the keychain has not been read yet), `unavailable` (no keychain),
`disconnected`, `connecting`, `connected`, `expired`; `title` and `note` come from the plugin declaration in the hub
language (without `title=` — the plugin name). A change — the `connections.changed {connections}` event; appearance and
disappearance — journal `connection-added`, `connection-removed`. The sign-in journal: `oauth-login-start {port,
scope}`, `oauth-client-registered {grants}`, `oauth-connected {scope, refresh, expiresInS}`,
`oauth-login-failed {error}`, `oauth-login-cancelled`, `oauth-refreshed {rotated}`, `oauth-refresh-failed`,
`oauth-disconnected`; the secrets service — `secret-store {op, account, ok}`.

Settings (`config.json → services.oauth`): `enabled`; `<id>.intervalMs` and `<id>.dailyBudget` — over the plugin
declaration, within the same core limits; `<id>.loginTimeoutMs` (300000), `<id>.callWaitMs` (3000), `<id>.reloadMs`
(60000 — re-read the keychain if it did not answer at startup); in test mode — `<id>.resource` and `<id>.hosts` (a double
on 127.0.0.1; overriding is not accepted in the live hub); for `type="http"` — `<id>.authorize`, `<id>.token` (loopback
endpoints), `<id>.api` (the loopback origin every declared API host is sent to) and `<id>.port`. The service gives
trusted plugins the `AGENTHUB_HUB_SOCKET` variable — the hub socket path.

**`type="http"`: a pre-registered public client and an HTTP proxy (contract 3 additive).** For a service without
MCP the plugin declares `<agenthub.connection type="http" client_id=… authorize="https://…" token="https://…"
hosts="api.example.com" scope=… methods="GET,POST" paths="/v1/" port=… interval=… budget=… title=…>` (grammar —
`lib/meta.mjs` `parseHttpConnection`; every host — `authorize`, `token`, `hosts` — must be in `<agenthub.net>`).
Sign-in is the same route and receiver as above, but: no discovery and no client registration — the declared endpoints
(https on the declared hosts; test mode — loopback doubles) and the declared public `client_id` (no secret; the token
request carries `client_id` and the PKCE verifier, no `resource`); `scope` as declared; a declared `port` is used as the
only receiver port (busy — `409 oauth:port-busy`). Only `<id>.token` is stored (no `<id>.client`); the token is bound to
the declaration (token endpoint, client id, API hosts): a changed declaration means `disconnected` and a new sign-in.
Refresh, expiry, Disconnect, orphans, purge — as above.

`POST /connections/:id/http {method?, host?, path, query?, headers?, body?, fresh?}` — the same callers as `/mcp` (a
trusted plugin process that declared the connection, recognized by pid, actions included). The hub checks: `method`
(default `GET`) in `methods`, `host` (default — the first) in `hosts` and in the plugin's `<agenthub.net>`, `path`
absolute (not `//…`), no `?`/`#`/backslash/whitespace/control characters/dot segments, and none of `%2F`, `%5C`, `%2E`,
`%25` (double encoding), a malformed `%` escape or `;` in any case (a server or a proxy could decode them past the prefix:
`..%2F`, `..;/`, `%252e`) — refused, not normalized; under one of `paths` if declared; `query` — an object of
strings/numbers/booleans (or arrays of them, ≤ 64 pairs), never the key `_method` (a method override for some frameworks:
`403 http:query-not-allowed` with `key`); request `headers` from an allow-list only (`Accept`, `Accept-Language`,
`Content-Type`, `If-Match`, `If-None-Match`, `If-Modified-Since`, `If-Unmodified-Since`, `Prefer`, `Idempotency-Key`,
`Range` and API version headers `…-Version` such as `Notion-Version` or `X-GitHub-Api-Version`, except routing names;
any other `X-…` header — `X-Override-URL`, `X-Envoy-*`, `x-middleware-subrequest`, vendor ones — is refused; ≤ 16,
values ≤ 1024 without control characters); `body` — a string or JSON
(`Content-Type: application/json` by default), ≤ 64 KB, not for `GET`/`HEAD`. The request goes to `https://<host><path>`
with `Authorization: Bearer <token>`, no redirects followed, 15 s timeout. Refusals: `403 http:not-a-plugin|untrusted|
not-owner|net-not-declared|method-not-allowed|host-not-allowed|path-not-allowed|header-not-allowed` (+`header`)|
query-not-allowed` (+`key`), `403 net:none` (an action declared `net="none"`, as for `/mcp`; journal `http-denied`;
a read from any other foreground action process is served fresh, past the cache, even with `"fresh": false`; a
background job's read uses the cache unless it sends `fresh: true`),
`400 http:not-http|args:body:type|args:path:invalid|args:query:type|args:query:too-many|args:headers:type|
args:headers:too-many|args:headers:value|args:body:not-allowed|args:fresh:type`, `413 too-large`,
`409 oauth:not-connected|expired|unavailable|orphan`; `/mcp` on an `http` connection — `400 mcp:not-mcp`.

A `200` reply has the `/mcp` shape with `response` instead of `result`: `{ok, response: {status, headers, body, encoding:
"utf8"|"base64", json?, truncated?} | null, fetchedAt, nextAt, why, intervalMs, calls24h, dailyBudget, fresh, pending?,
error?}`. Response headers from an allow-list (`Content-Type`, `Content-Language`, `Content-Range`, `ETag`,
`Last-Modified`, `Link`, `Location`, `Retry-After`, `Cache-Control`, `Date`, `Expires`, `X-Total-Count`, `X-Request-Id`,
`X-RateLimit-*`, `RateLimit*`); the body is capped at 256 KB (`truncated: true`), text and JSON types as UTF-8 (JSON also
parsed into `json`), anything else base64. `GET`/`HEAD` are reads: interval cache per (plugin, method, host, path, query,
headers), merged with an identical read in flight, `fresh: true` skips the cache. Other methods are writes: always
fresh (gated — `429 http:wait`, not sent), never cached, and a success marks the plugin's cached reads stale. Any status
the service answers is `ok: true` (a `4xx` read is cached like any answer) except: `401` — one refresh and a retry, then
`409 oauth:expired`; `429` or `503` with `Retry-After` — `error: http:rate-limited` (with `response`) and a rate backoff
(`Retry-After` in seconds or a date, 1 min … 24 h); `5xx` — `error: http:server-error` (with `response`; for reads an
`error` backoff); a network failure — `error: http:net`. `X-RateLimit-Remaining`/`RateLimit-Remaining` ≤ 2 waits for the
reset like MCP (`why: http-limit`). Journal: `http-call {connector, plugin, method, host, path (≤120), fresh?, ok, error?,
ms}`, `http-call-failed {request, kind: net|rate|server, status, waitS}`, `http-denied`; never query values, bodies or
tokens.

### Secrets — `GET /secrets/:plugin`, `PUT /secrets/:plugin/:key`, `DELETE /secrets/:plugin/:key` (app only)
Entering a plugin's declared secret in the app ("Set key…" on the plugin page) instead of `security
add-generic-password` (the `secrets` service, `daemon/lib/services/secrets.mjs`; routes — `lib/routes/secrets.mjs`).
Only keys the plugin declares in `<agenthub.secrets>` and would actually receive (built-in — any key except `oauth.*` and
`telegram.*`; installed — only `<plugin id>.*`; `local` — none). No service — `503 secrets:disabled`; an unknown plugin —
`404 not-found`.

`GET /secrets/tool` → `200 {plugin, keychain, secrets: [{key, why, env, state, editable, reason?, error?}], more?}` — in
declaration order, at most 32 keys (`more` — how many further declared keys were not listed), **never values**: `env` —
the variable it arrives as (`AGENTHUB_SECRET_TOOL_TOKEN`), `why` — the explanation through the content language chain
(the hub language, then the system languages — as for other plugin metadata), `state` — `set` | `unset` | `denied` (`reason`: `reserved`, `foreign-namespace`,
`untrusted`, `bad-key`) | `error` (the keychain did not answer; `error`: `timeout`, `exit-<n>`) | `unavailable` (no
keychain: test mode without a `security` double, `keychain: false`); `editable` — the shell may offer "Set key…". A key
the provider has cached (a plugin run looked it up within the cache time) answers from the cache; any other is an
existence check (`security find-generic-password` without `-w` — exit code only, the value is never read), at most 4 at a
time. A test-tier own plugin (`AGENTHUB_TEST_TIER=own`) has its own `<id>.*` keys allowed, as when it runs.

`PUT /secrets/tool/tool.token {value}` (body ≤ 8 KB) → `200 {ok: true, restarted: "restart"|"refresh", secret: {…}}`.
The value goes to the stdin of `security -i` (`add-generic-password -U -s agent-hub.tool -a token -w <value>`), never
argv; it is stored as is (the plugin reads it raw, the same as an entry made in the terminal), so it must be printable
ASCII without spaces, `"`, `'` and `\`, 1…3072 characters (`security -i` splits its line on whitespace and parses
quotes) — otherwise `400 args:value:required|args:value:chars|args:value:length`; such values are entered with
`security add-generic-password`. `DELETE /secrets/tool/tool.token` → `200 {ok: true, missing?, restarted, secret}`
(`missing` — there was no entry). Refusals for both: `404 secrets:not-declared`,
`403 secrets:reserved|secrets:foreign-namespace|secrets:untrusted|secrets:bad-key`, `409 secrets:no-keychain`,
`500|503 secrets:keychain` with `reason` (`exit-<n>`, `timeout`) — nothing changed.

After a write or delete the key leaves the cache at once and the plugin restarts with a fresh environment,
`AGENTHUB_REFRESH_REASON=SecretChanged`: through the core's `ctx.restartPlugin` (a streamable plugin is stopped and started
again; `restarted: "restart"`), or, while the core does not offer it, an extra run (`restarted: "refresh"`: enough for a
standard plugin; a streamable one then sees the value only after its next restart). Other plugins that declare the same
key read the new value on their next run. The bus gets `secrets.changed {plugin, key, state}`, the journal `secret-set`;
the value reaches neither, nor any response.

Cache timings (`config.json → services.secrets`): a found value is reused for `ttlMs` (300000), a missing one for
`missTtlMs` (60000) — an entry made in the terminal reaches the plugin within a minute, a replaced one within 5 minutes;
`timeoutMs` (5000) per `security` call. Key format: `<service>.<account>`, service `[a-z0-9][a-z0-9_-]{0,63}` (any plugin
id fits), account `[a-z][a-z0-9_.-]{0,63}`.

### Terminal — `POST /terminal/read-screen`, `POST /terminal/send-text` (a trusted plugin process, contract 3)

"Read the tab screen" and "type a line into the tab" of a Claude Code session (the `terminal` service,
`daemon/lib/services/terminal.mjs`; routes — `lib/routes/terminal.mjs`; the terminal layer — `lib/terminals/`: the cmux
adapter runs operations through the bridge, [`bridge/README.md`](../bridge/README.md), the tmux adapter through the tmux
CLI; iTerm2 and Terminal.app do not support these routes — `409 terminal:unsupported {terminal, capability}`). Class `cli`, but only the
plugin's own process is admitted — a running run, a streamable process or a running action (the fact
`pluginByPid(pid, {actions: true})`: the peer pid from the kernel) — of a trusted plugin (builtin/official/own) that
declared `<agenthub.terminal>`: `read-screen` for the first route, `send </commands>|*` for the second (by command — a
declared slash command at the start and at most 3 arguments from `[A-Za-z0-9._:[]-]`; with `*` — any line except a
leading `!`, `#`, `&`). Why not a primitive: control primitives are accepted only from the app and with a confirmation,
while a plugin also needs background typing per its own setting; the human granted the permission once in the consent
window (as a red line).

| Route | Body | 200 |
|---|---|---|
| `POST /terminal/read-screen` | `{sessionId, lines?}` (1…30) | `{ok, sessionId, terminal, idle, foreground, promptFound, promptEmpty, busy, bound, ready}` — flags only, no screen text; `bound` — the tab is confirmed to belong to this very session process (`false` — `send-text` would answer `terminal:binding-unknown`, and `ready` is `false`) |
| `POST /terminal/send-text` | `{sessionId, text}` | `{ok, sessionId, terminal}` |

Checks in order: the plugin and permission (`403 terminal:not-a-plugin|untrusted|not-declared`), the plugin's overall
request rate (`429`, `scope: requests`), the pause (`423 estop`), the body (`400 body`, `args:sessionId:*`,
`args:<field>:unknown`, `args:text:too-long`, `terminal:bad-text` — not printable ASCII, `\`, leading/trailing spaces),
the line against the permission (`403 terminal:text-not-declared`), the session in the registry
(`409 terminal:unknown-session`; a non-Claude agent session — `409 terminal:external-session`), the Claude Code signature now and the same start time (`409 terminal:unverified`), the
terminal knows the tab and it belongs to the same pid and start time (`409 terminal:no-tab|pid-mismatch`), the terminal
supports the operation (`409 terminal:unsupported`, with `terminal` and `capability`), for typing — the binding
session → process → tab is **confirmed**, not merely "not contradicted" (`409 terminal:binding-unknown` with `part`:
`process` — the start time of the session's process is missing in the registry or in the verification just made, so a
reused pid cannot be ruled out; `tab` — the terminal's record of the tab carries no start time to match, with
`terminal`; nothing is typed, the plugin tries again on a later frame; `read-screen` still answers, with
`bound: false`),
the session is free (`409 terminal:session-busy`: the registry status, without it — the terminal's), the process is not
stopped and is in the foreground of its terminal (`409 terminal:not-foreground|process-unknown`) and the typing rate per
plugin and per tab (`429`, `scope: plugin|tab`; the tab is counted by the session's process, pid and start time — one
live process sits in one tab, whatever key the adapter gives the tab and whatever the session id becomes after `/clear`
or `/resume`). Then the terminal:
`409 terminal:bridge-offline|no-tab|tab-ambiguous|prompt-not-found|prompt-not-empty|session-busy|prompt-mismatch|not-foreground|herdr-offline|herdr-typing|terminal-test-mode`
(`no-tab` — the terminal does not show a tab for the session's process; `tab-ambiguous` — a cmux session the cmux file
does not list, and cmux names its terminal device in more than one tab: the hub does not guess),
`501 terminal:bridge-outdated` (a bridge without these operations, or without `find-surface` for a cmux session the cmux
file does not list), `502 terminal:cmux-failed|cmux-bad-output|cmux-output-too-large|tmux-failed|herdr-failed` (`cmux-bad-output` —
cmux answered `find-surface` with something that is not the tree the bridge knows: another cmux version;
`cmux-output-too-large` — its answer did not fit the bridge's buffer),
`504 terminal:bridge-timeout|bridge-pickup-timeout|cmux-timeout|tmux-timeout|herdr-timeout|deadline` (Enter only before the `enterBy` deadline the
daemon puts into the operation; a late bridge answer is `bridge-op-late` in the journal). No service —
`503 terminal:disabled`. Journal: `terminal-send {plugin, sessionId, surfaceId, workspaceId, terminal, tab, len, sha, head,
ok, error}` (`surfaceId`/`workspaceId` — cmux only, and `null` for a cmux session found by its process: the tab found for
it is in the `bridge-op` line of `find-surface`; `tab` — the adapter's tab key, there `pid:<pid>`) (head — the declared slash command at the start of the line, sha — 12 characters of the line's sha256, only
together with head; for a line under the `*` permission both are `null`; in the main journal only — it is a routine
record, up to `sendPerMin` a minute, and the audit log is kept for rare ones),
`bridge-op-late {op, opId, sessionId, surfaceId, ok, error, lateMs}` (also in the audit log) and
`terminal-denied {plugin, op, sessionId, error, part?, repeats?}` — refusals, collapsed: `part` — only with
`terminal:binding-unknown`, the `part` of the reply (`"process"` \| `"tab"`: which half of the session → process → tab
binding could not be confirmed), in the first line and in the counted one; the first refusal of a kind (the same
plugin, operation, session, reason and `part`; for the overall request rate — the plugin alone) is written at once, the same
one again within `deniedWindowMs` is only counted, and when the window ends one more line with `repeats: N` says how
many there were (a plugin polling a screen it may not read no longer writes a line per request); bus —
`terminal.send {plugin, sessionId, ok, error}`. The whole line and the screen text never go anywhere. Settings —
`services.terminal`: `requestsPerMin` (60), `sendPerMin` (12), `sendPerTabPerMin` (4), `deniedWindowMs` (60000).

### Hub updates — `GET /hub-update` (app, cli), `POST /hub-update/check|install|rollback|switch` (app only)
Auto-update of the hub itself (daemon + app) by releases — `vX.Y.Z` tags in origin; design, installation steps, rollback
and limits — [`hub-updates.md`](hub-updates.md). The `hub-update` service (`daemon/lib/services/hub-update.mjs`), routes
— `daemon/lib/routes/hub-update.mjs`. No service — `503 hub-update:disabled`.

| Route | Body | Response |
|---|---|---|
| `GET /hub-update` | — | `200 <hubUpdate>` (the same as `/state.hubUpdate`) |
| `POST /hub-update/check` | — | "Check now": `git ls-remote --tags <origin>` (≤ 30 s; the release description from the tag is fetched after the answer, with an overall 15 s budget — a `hub-update.status` will follow; works even with the setting off, but not with `services.hubUpdate.checkUpdates = false`) → `200 {hubUpdate, result: {ok, error, skipped}}` |
| `POST /hub-update/install` | `{"version": "0.3.0", "acceptCommit"?: "<40 hex>"}` | `202 {hubUpdate}` — the build has started in a separate process; progress comes as `hub-update.status` events. If the tag moved to another commit after the hub saw it (`available.moved`) — only with `acceptCommit` = the new commit, otherwise `409 hub-update:tag-moved` |
| `POST /hub-update/rollback` | `{"version"?: "<label>"}` | `202 {hubUpdate}` — switching to `Versions/previous` (or the given built version) without building; only to a build the hub itself pinned for that label (`HubUpdate/history.json`), otherwise `409 hub-update:untrusted-build` |
| `POST /hub-update/switch` | — | `202 {hubUpdate}` — a built and verified version is waiting for a second press (`install.phase: ready`: PermissionRequest cards were waiting) — restart into it now; nothing to switch to — `409 hub-update:not-ready` |

Refusals (`{error, hubUpdate}`): `423 hub-update:estop` (hub paused), `409 hub-update:busy` (an installation is in
progress), `409 hub-update:not-installed` (the daemon runs from a working folder — `agenthub hub migrate`),
`409 hub-update:not-newer`, `404 hub-update:unknown-version` (not the one the check found),
`404 hub-update:no-previous`, `409 hub-update:tag-moved`, `409 hub-update:untrusted-build`, `409 hub-update:not-ready`,
`409 hub-update:ready` (a built version is waiting for a restart: installing the same version or rolling back would
silently throw it away — `switch` first), `400 args:version:*`, `400 args:acceptCommit:type`; cli and others —
`403 peer:<class>`.

`/state.hubUpdate`: `installed` (from `Versions/<label>`), `running` (the code's VERSION), `label`, `current` and
`previous` (`{label, version, tag, commit, builtAt, dirty, cdhash, notes}`), `versions` (built ones, newest first),
`enabled`, `setting`, `config`, `configured` (origin is known), `checkedAt`, `nextCheckAt`, `error` (`hub-update:remote`,
`hub-update:remote-timeout`), `checking`, `available` (`{version, tag, commit, notes?, moved?: {old, new, at}}` or
`null`; tags more than `services.hubUpdate.maxMajorJump` = 1 major version above the current one are not considered),
`install` (`{phase: idle|building|ready|switching|trial|rolling-back|done|failed|rolled-back, op:
install|rollback|migrate, label, step, error, detail, log, from, startedAt, finishedAt, commit, waiting, waitingCards,
waitingSessions}`; during a build `step` is the builder step `clone → build → verify → selftest → promote`, then the
daemon's `verify`, `switch`, `restart`, `confirm`; `waiting` — in `ready`: how many are waiting for an answer (the
larger of `waitingCards` — the hub's PermissionRequest cards, which a restart removes — and `waitingSessions` — sessions
waiting for an answer)), `blocked` (`estop`, `not-installed`, `busy` or `null`). `notes` — the release description:
`{subject, body}` from the message of the annotated `vX.Y.Z` tag (a lightweight tag or a tagless build — `null`/absent),
data from origin: subject ≤ 200 characters, body ≤ 2000, control characters removed; the shell shows them as plain text,
without markup. Installation error codes beyond those in [`hub-updates.md`](hub-updates.md): `not-on-main` (the tag
commit is outside origin's release branch), `no-space`, `untrusted-build`, `tag-moved`, `state-write` (`install.json` was
not written — the switch did not start), `interrupted` (including the daemon stopping while the app was leaving).

During the switch (`phase: switching`) a `POST /shutdown` from the departing app answers 202 but does not stop the
daemon: it exits by itself with code **75**, and launchd brings it up from `Versions/current` (the new version).

### Extensions — `GET /extensions` (app, cli), `POST /extensions/approve`, `POST /extensions/revoke` (app only)

External daemon extensions ([`extension-points.md`](extension-points.md#external-extensions-homeextensions)):
`<home>/Extensions/{services,routes,primitives,terminals}/*.mjs`. Each one is **code inside the daemon with its full rights**,
so it loads only after a human approved the file's exact bytes in the pinned app. The app shows `consent` (the hub
language) with the file's `path`, `kind`, `sha256` and a way to read the file (`file` — the absolute path), and asks.

- `GET /extensions` → the same object as `/state.extensions` (rescanned for the request): `{dir, enabled, testAutoApprove,
  consent, pending, items}`. `items[]`: `path` (`<folder>/<file>.mjs` — the id for the routes below), `file`, `kind`
  (`service` | `route` | `primitive` | `terminal`), `name` (the file name; after a load — the registered name: service,
  primitive, terminal id), `sha256`, `size`, `mtime`, `status`, `loaded`, `restartRequired`, `approvedSha256`,
  `autoApproved`, `skipped?` (`"disabled"` — an approved service that `services.<name>.enabled: false` or
  `AGENTHUB_SERVICES` keeps off), `error`, `errorText` (the hub language), `errorDetail?` (the exception, ≤ 160 chars).
  `status`: `pending` — never approved: ask; `changed` — approved earlier but the bytes differ from the approved sha256
  now: ask again, the new bytes do not load; `revoked` — the approval was revoked while the module is loaded: it keeps
  running until the daemon restarts (`restartRequired: true`), nothing to ask (after a restart a file still in the folder
  is `pending` again); `approved` — these bytes are approved (loaded unless `skipped`); `error`
  — refused: `bad-name`, `unreadable`, `not-a-file`, `unsafe-file` (someone else's file, or group/other may write it),
  `too-large` (> 1 MB), `import-failed`, `bad-module` (does not fit its kind's contract), `name-taken` (a built-in or an
  earlier extension already has the name), `start-failed`. `restartRequired` — the running code is not what is approved
  now (changed, re-approved or revoked while loaded): the old approved bytes keep running until the daemon restarts.
  `pending` — how many items wait for a human (`pending` + `changed`; not `revoked`): the badge. Two approvals of the same
  file at once load it once.
- `POST /extensions/approve {path, sha256}` (app only; a diagnostic run — `403 peer:diagnostic`) — the human approved the
  bytes with this sha256 (the one shown in the sheet). The current file must have it: otherwise `409 extensions:changed
  {sha256: <current>}` (show the sheet again). Recorded in `Registry/ext-approvals.json` and loaded right away (a route
  joins the live route table; a service starts) → `200 {ok: true, item}`. Errors: `400 args:path|args:sha256`, `404
  extensions:not-found`, `409 extensions:<error>` for an `error` item that cannot load (`unsafe-file`, `too-large`, …),
  `409 extensions:disabled` (`extensions.enabled: false`), `423 estop` (the hub is paused), `500 extensions:write-failed`.
  A load failure after approval is not an HTTP error: the item comes back with `status: "error"`.
- `POST /extensions/revoke {path}` (app only) → `200 {ok: true, item}`: the approval is gone; a loaded module keeps
  running until the daemon restarts (`status: "revoked"`, `restartRequired: true`), the next start does not load it. `404 extensions:not-found`.

Only these routes write the approvals file, and the daemon keeps every approval in memory too: an entry another process
writes into the file while the daemon runs approves nothing (it can only revoke). The file is read as is only at daemon
start — the same limit as for own-plugin consents and the app pin. `AGENTHUB_TEST_EXTENSIONS=1` with `AGENTHUB_HOME` (not
the live directory) approves every file automatically (`testAutoApprove: true`, `autoApproved: true`) — tests only.

### Awake — `GET /awake`, `POST /awake` (app, cli)
"Keep the Mac awake with the lid closed" (the `awake` service, `daemon/lib/services/awake.mjs`; system commands —
`daemon/lib/platform.mjs`). The switch is the system flag `pmset -a disablesleep 0|1`: machine-wide, it survives a
reboot, and it is the only truth — the hub stores no wish of its own, and a flag set by hand in a terminal shows as on.
The flag needs root, so the daemon runs `sudo -n /usr/bin/pmset -a disablesleep 0|1` and nothing else; `sudo -n` never
asks for a password. What makes it work is one sudoers rule, `/etc/sudoers.d/agenthub-sleep` (root:wheel, 0440):

```
<user> ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 0, /usr/bin/pmset -a disablesleep 1
```

A human installs it once with their password — the question at the end of `agenthub setup` / the installer, or
`agenthub awake grant` — and `agenthub awake revoke` / `agenthub uninstall` remove it (the rule text is checked with
`visudo -cf` before it is installed; the short user name may have Latin letters of both cases, digits, `_`, `-` and a
non-leading `.`, at most 32 characters, and must not consist of capitals only — sudoers reads such a word as an alias,
and `ALL` as "everyone").

`granted` is the file plus a probe: without the rule file it is `false` and no `sudo` is run at all; with the file the
daemon asks `sudo -n -k -l /usr/bin/pmset -a disablesleep 1` (`-k` — cached credentials are ignored: a `sudo` typed a
minute ago in some terminal must not pass for the rule). The probe can still say yes when the switch will not work — the
file names another account and this one has some other password-free entry. So a switch that `sudo` itself refuses
turns `granted` to `false` at once, and it stays `false` until the rule file changes. Without `granted` the switch is
refused.

`GET /awake` → `200 {"awake": <as in /state>}` after a fresh look at the system (the rule included; `/state` may be up
to 5 min behind on a rule installed or removed outside the hub). `POST /awake {"on": true|false}` →
`200 {"awake": {...}}`; asking for the state the flag already has is a `200` that changes nothing.

| HTTP | `error` | When |
|---|---|---|
| 400 | `args:on:type` | `on` is not a boolean |
| 409 | `awake:unsupported` | no lid, or a test directory without a double |
| 409 | `awake:not-granted` | the rule file is not there, or `sudo` refused the switch (it wants a password: the rule does not work for this account) — `awake.granted` in the response is already `false` |
| 500 | `awake:failed` | the rule works, but `pmset` failed or the flag did not change; also `on: true` while the daemon is on its final exit and is returning sleep |
| 503 | `awake:disabled` | the awake service is off (`services.awake.enabled: false`) |

The error responses of `POST /awake` carry `awake` too (except `args:on:type` and `awake:disabled`). hook and
bridge — `403 peer:<class>`.

**The battery guard.** While the flag is on, the daemon looks at the power source and the charge every 60 s
(`pmset -g batt`); on the battery and below 10 % (`threshold`; exactly 10 % does not trip) it turns the flag off, writes `awake-low-battery` and emits
`awake.low-battery` (a notification, rule `awake-low-battery`, kind `other`). On AC power, or with an unknown source or
charge, nothing trips — but a source or a charge that cannot be read while the flag is on means the guard is not
watching: one journal `warning` per run of such reads. A read that fails is "unknown", never "off": a failed read of
the lid or of the flag keeps the last answer (a lid that could not be read at start is asked again every 60 s). After
the guard switches the flag off, the trip is reported when the command succeeded and the flag does not read as on; a
flag that cannot be read back then is not a failure. It never turns the flag back on.
Clearing the flag does not put a Mac with an already closed lid to sleep (macOS acts on the lid when it closes), so 5 s
after the trip — the notification leaves first — the daemon looks again and, with the lid closed
(`AppleClamshellState`), still on the battery, below the threshold and with the flag off, runs `pmset sleepnow` (no root)
and writes `awake-slept`. An open lid, a charger or the switch turned on again cancel it; an unreadable state or a failed
command is tried again every 60 s with one journal `warning`. The 10 % is fixed: there is no setting, no route and no
`config.json` key for it, and an `awakeBatteryThreshold` key left in `settings.json` by an earlier build is ignored.
Turning the switch on while already below 10 % on the battery is answered with `200` and `on: false` — the guard returned it at once. A flag that is already on when the
daemon starts is guarded the same way. While the flag is off the daemon looks every 5 min (a flag set outside the hub,
a rule installed or removed). If the flag is on but there is no rule, the guard cannot return sleep: one
`awake-failed` record per run of failures.

**Stopping.** A final exit of the daemon — one after which nothing starts it again — returns sleep before the process
is gone: nobody would guard the battery afterwards. Two exits are final: `POST /shutdown` (the human quits the hub; a
logout, a restart and a power-off of the Mac look the same — the app quits) and `login-off` (launch at login is off and
the app did not appear). Any other stop — a hub update, `agenthub restart`, a bare SIGTERM — leaves the flag as it is,
and the next daemon picks it up. The quit fits into the daemon's exit: its commands have short timeouts (4.5 s in all
at worst), and the 5 s hard-exit limit waits up to 3 s more for a quit that started late.

What is not covered: the daemon must be alive and still listening to hear the app. At a logout launchd's SIGTERM can
reach the daemon before the app's `POST /shutdown`. A request the daemon is already handling still returns sleep and is
journaled, but a SIGTERM stop closes the socket first thing, so a request sent after that gets no connection; and after
a SIGKILL or a crash nobody is asked at all. In these cases the flag stays on until the next daemon starts (it guards
the battery again from its first check) or a human runs `sudo pmset -a disablesleep 0`.

Journal: `awake-set {on, peer, pid}` (on a final exit — `{on: false, peer: "hub", reason: "quit", stop:
"shutdown"|"login-off"}`) and `awake-low-battery {charge, threshold}` — both duplicated in the audit log;
`awake-failed {on, reason: set|low-battery|quit, code, granted, …}` (`refused: true` — `sudo` itself said no; `stop` on
a final exit); `warning` — the guard cannot read the power source or the charge; `threshold` in these records is
always 10; installing and removing the rule — `hub-update-cli` with
`op: "awake-grant" | "awake-revoke"` (`file`, `under`; revoke also `removed`, `sleepReturned`, `stillOn`).
Settings in `config.json` — `services.awake`: `enabled`, `pollMs` (60000), `idlePollMs` (300000).

Tests and stands: the daemon and the CLI run these commands only in the account's own live directory
(`~/Library/Application Support/AgentHub` of the user the process runs as — wherever `HOME` points, and also when
`AGENTHUB_HOME` names that directory). In any other directory they run none, and three variables take over — they are
ignored in the live directory: `AGENTHUB_TEST_AWAKE_FILE` — a JSON double `{flag, granted, lid, charge, onBattery}`
read and written instead of the system (also `refuse` — sudo says no, `fail` — the command fails, `blind` — the flag
cannot be read, `lid: null` — the lid cannot be read, `inert` — an installed rule that sudo does not apply);
`AGENTHUB_TEST_SUDOERS_DIR` — a directory instead of `/etc/sudoers.d` (the rule is copied there without `sudo`, still
checked with `visudo -cf`); `AGENTHUB_AWAKE_REAL=1` — the real commands in a test directory (a manual stand check).

### `POST /shutdown` — app only (daemon and app lifecycle, 2026-11-06)
"We close the hub — we close the daemon too": on quit (the "Quit Agent Hub" item in the icon menu and the popover, ⌘Q,
logout) the pinned app asks the daemon to exit. No body needed. The response `202 {"ok":true,"stopping":true}` goes out
**before** stopping; then the same stop as on SIGTERM (`daemon/lib/lifecycle.mjs`), and exit with code **0**. The
LaunchAgent (`KeepAlive = {SuccessfulExit: false}`) does not restart a normal exit, but does restart a crash (code ≠ 0).
cli, hook, bridge and an unpinned build get `403 peer:<class>` (`peer:app-signature`), and the daemon keeps running. A
repeated request during the stop gets 202 again. The record `shutdown-requested` (`peer`, `pid`; duplicated in the audit
log), the SSE event `hub.stopping {reason: "shutdown"}`, then `stop` with `reason: "shutdown"`. A switched-on "keep the
Mac awake with the lid closed" is turned off during this stop ("Awake" above). A request that is handled after a
SIGTERM stop has begun (a logout: launchd was first) is recorded and announced the same way — once — and returns sleep
too; the stop itself stays the SIGTERM one (`stop` with `reason: "SIGTERM"`). A request sent once the socket is closed
gets no connection.

What others see during the stop: connections close, the socket is removed. A pending `PermissionRequest` hook loses its
connection — `agenthub-hook` prints `{}` and exits with code 0 (a fraction of a second), Claude Code shows its regular
permission dialog in the terminal. A new hook no longer sees the socket — `{}` right away («демон не запущен»), see
[`hook.md`](hook.md).

**Who brings the daemon up again:** RunAtLoad at login; the app itself at startup — if there is no socket or the
connection is refused, it runs `launchctl print gui/<uid>/com.kensei.agenthub` (is the job loaded) and
`launchctl kickstart gui/<uid>/com.kensei.agenthub` (without `-k`) and waits up to 10 s for the socket, at most once
every 30 s (if the socket never appears — for example, kickstart hit a process that was still stopping and returned 0
for nothing — the attempt does not count towards the pause, and the next reconnect tries again); a diagnostic run does
not bring the daemon up; no job — the banner "The hub service is not installed — run agenthub install". Only for the
default directory: a test copy (`--home`, `AGENTHUB_HOME`) does not touch launchd.

### App supervision (the `app` service)
"The hub is dead but the daemon is alive — the daemon brings the hub back" (`daemon/lib/services/app.mjs`, logic —
`daemon/lib/app-supervisor.mjs`, platform — `appControl` in `daemon/lib/platform.mjs`). It has no routes of its own.

- **The app crashed or was killed.** The last `app`-class connection closed, its process is gone (pid and start time —
  from the kernel), and no `/shutdown` came → the record `app-lost`; after `restartDelayMs` (2 s) — a check: is there an
  `app` connection or a process at the pinned build's path (the executable in `<bundle>/Contents/MacOS/`: candidates come
  from `ps -x -o pid=,comm=`, where `comm` is only argv[0], and `proc_pidpath` confirms each one's path against the bundle
  realpath) — then nothing (`app-launch-skipped why=connected|running`); if not — `open -g <bundle>` (no shell) and the
  record `app-launch reason=lost`. The process is alive (a re-pin closed the connections, the stream dropped) — wait for
  a reconnect, but look again after `verifyMs`: if the process disappeared without ever connecting, it is a crash
  (`app-lost later=true`, `app-launch reason=lost-later`, counted towards the limit). While there is a process but no
  connection (including after launch until the first connection), the check repeats every `verifyMs`.
- **Diagnostic runs** of the pinned build (`--probe-peer`, `--snapshot-panel`, `--quit-after-snapshot`,
  `--snapshot-menubar`, `--print-status-item`, `--show-popover`, `--self-test-*` in argv) are class `app`, but
  supervision does not see their connections (`APP_DIAGNOSTIC_ARGS` in `lib/peer.mjs`): such a process exits by itself,
  and its exit is not a crash. In such a run the shell does not bring up the daemon either (`QuitPolicy.startsDaemon`).
- **The daemon started** (RunAtLoad, kickstart) → after `restartDelayMs`: no app — launch it (`app-launch
  reason=start`); started at the app's own request — the process is already there, nothing to do.
- **"Launch at login" is off** (`settings.json → launchAtLogin: false`, decision 2026-11-07) — neither the daemon nor
  the app starts at login. launchd still brings up the daemon (RunAtLoad), so the daemon tells a login apart from a
  kickstart requested by the app itself: after `restartDelayMs` it looks for the app — an `app`-class connection, a
  process at the pinned build's path or any open `GET /events` stream (an unpinned copy is class `cli`). Found —
  `app-login-gate decision=stay why=connected|running|stream`, the daemon stays (a process without a connection — then
  the regular `lost-later` check). `ps` did not answer — `app-login-gate decision=retry why=unknown`, a retry after
  `verifyMs`, but no later than `loginGraceMs` from start; if it still has not answered by the deadline — decide by
  connections and streams. Not found — `app-login-gate decision=wait ms=…` and once more after `loginGraceMs` (30 s) from
  the service start (after a kickstart the app waits up to 10 s for the socket); still nothing — `app-login-gate
  decision=exit`, a normal stop (`stop reason=login-off`, stderr says `"Launch at login" is off and the app did not show up`) with code 0:
  launchd (`KeepAlive.SuccessfulExit=false`) does not restart it. The app is not launched. An old LaunchAgent
  (`KeepAlive true`, a plist from before 2026-11-06; `/state.launchAtLogin.launchAgent = "outdated"`) — do not exit
  (launchd would bring the daemon up again after 10 s, for the whole session): `app-login-gate decision=stay
  why=launch-agent-outdated` and a `warning` "reinstall: agenthub install --apply".
  Exceptions: a start the hub update is waiting for (`hub.update.startVerdict` — `confirm-wait`, `finalize-failed`,
  `restore`: a trial run of the new version and a return to the previous one) launches the app as with the setting on;
  bringing the app back after a switch that did not happen has the reason `relaunch`, bypassing the setting and not
  counted as a crash. If the setting is turned on while the daemon was waiting, the app is launched. A crashed app is
  restarted regardless of the setting; `supervise: false` does not launch the app, but the exit with the setting off
  still applies.
- **After a launch**, after `verifyMs` (15 s) — a check that the app is alive; if not, it is a new crash
  (`app-launch reason=verify`).
- **Limit:** at most `maxRestarts` (3) restarts after crashes within `windowMs` (10 min). Then it stops:
  `app-restart-stopped` (`restarts`, `windowMs`; duplicated in the audit log), the SSE event `app.restart-stopped` and
  the push `@hub:app-restart-stopped` "Agent Hub keeps crashing — restarts stopped: 3 restarts in 10 min. Open Agent Hub
  yourself; details — agenthub logs" (the banner goes straight to `osascript`: there is no app). If the app opens the
  `GET /events` stream as `app` again (a human opened it), it is `app-supervise-resumed`, and supervision is in force with
  a clean window (past restarts are forgotten). A one-off connection (`--probe-peer`: a request and exit) does not lift
  the stop: one `app-restart-stopped` record and one notification per stop episode.
- **A temporary skip** — `why` `unknown` (the process table could not be read), `pin-mismatch` (the wrong signature —
  for example, the bundle is being rebuilt), `verify-error` (`codesign` did not answer within 15 s or did not start),
  `path-missing`, `path-unsafe`: the check repeats after `verifyMs`, at most `maxRestarts` times within `windowMs`; if it
  does not pass — the same stop, `app-restart-stopped why=<reason>` and the push "Cannot launch Agent Hub (<reason>)…".
- **The build path** — only `config.json → appPin.path` (written by `agenthub pin-app`, which `scripts/bundle.sh` calls;
  the path is a realpath), and only if `appPin.requirementSha` matches the current `requirements.app`. No path (`--cert`
  mode, a pin from before 2026-11-06) — the daemon does not launch the app, neither at startup nor after a crash:
  `app-launch-skipped why=no-path` (decision 2026-11-07; there is no longer a fallback "bundle of the last connection" or
  an `app-path-seen` record). The shell sees a pin without `path` in `/state.appPin` and shows the banner "The hub does
  not know where to launch the app from… Run agenthub pin-app" with a ready command. A path is acceptable only if the
  bundle and all directories above it belong to the user (or root) and are not group- or world-writable
  (`appBundleProblem` in `lib/platform.mjs`; otherwise `why=path-unsafe`, and `pin-app` does not record such a path;
  `/tmp` is allowed only in test mode). Before launching, the signature of the bundle on disk is checked against
  `requirements.app` (`codesign --verify --strict -R=…`): not confirmed — no launch (`why=pin-mismatch`, or
  `why=verify-error` if `codesign` gave no answer). Final `why` values: `no-pin`, `no-path`, `test-mode`,
  `unsupported`.
- **A path change** with the same requirement (`agenthub pin-app <a copy of the build in another directory>`) is noticed
  like a pin change (`AppPinWatcher`, `<home>/app-pin.json → path`): the record `app-pin-path-changed` (`old`, `new`,
  `source`; duplicated in the audit log), the SSE event `app-pin.path-changed` (`appPin` with the new `path`, `old`) and
  the push `@hub:app-pin-path-changed` "The path of the pinned Agent Hub build changed" (immediately, during quiet hours,
  banner bypassing the shell). The path is visible in `/state.appPin.path` and in "Settings" next to the fingerprint.
- **Settings** `services.app`: `supervise` (`false` — no supervision, record `app-supervise on=false`),
  `restartDelayMs`, `verifyMs`, `maxRestarts`, `windowMs`, `loginGraceMs` (30000 — how long to wait for the app with
  "Launch at login" off).
- **Test mode** (a non-default directory): the real app is never launched; the LaunchAgent is checked only via
  `services.app.test.launchAgent` (the plist path). Instead of `open` — only the double command
  `services.app.test.launch` (argv without a shell, the bundle path as the last argument); without it —
  `app-launch-skipped why=test-mode`. `services.app.test.processes` — a process table file instead of `ps` (lines
  `<pid> <path>`).

### `POST /plugins/:id/refresh` — app, cli
Restart a plugin (`AGENTHUB_REFRESH_REASON=Manual`). `202 {"ok":true}` or 404.

### `GET /journal?limit=N` — app, cli
`{"entries": [...]}` — the last N (1–1000, 100 by default) records of `journal.jsonl`; right after a rotation the missing
ones are read from the tail of `journal.jsonl.1`. Metadata only.

### `POST /hook` — hook only
The body is the agent hook's stdin as `agenthub-hook` forwards it. The core checks that `session_id` belongs to the
verified agent — Claude Code: `sessionId` from `<claudeHome>/sessions/<claudePid>.json`; Codex: the thread lock and the
rollout ([`hook.md`](hook.md), "Codex session proof") — otherwise `403 peer:session-mismatch`, then calls the `ctx.onHook` handlers
(stage 6) as `h(body, {peer, signal})`; `signal` fires if `agenthub-hook` closed the connection before the answer (Claude
killed the hook — it was answered in the terminal). The response is JSON for the hook's stdout; no handler, a hub pause
or an error → `{}` (while paused, handlers are called only for `SessionStart`, `UserPromptSubmit`, `SessionEnd`,
`Stop`, and the answer is still `{}`). The journal gets `hook_event_name`, `session_id`, `claudePid` (other agents —
`agent`, `agentPid`), `handled`; `tool_input` — never.

## Extension routes

| Route | Classes | Description |
|---|---|---|
| `GET /hook/cards`, `GET /hook/cards/:id` | app | session permission and question cards — [`hook.md`](hook.md) |
| `GET /hook/status` | app, cli | metadata of cards and interactive sessions — [`hook.md`](hook.md) |
| `POST /actions/session.respond` | app | an answer to a card: `{requestId, decision: once\|deny\|answer\|terminal, answers?}` — [`hook.md`](hook.md) |
| `POST /push/ack` | app (cli — only with `services.push.acceptCliAck`) | `{"id": notifyId}` → `{ok}`; `400 body`, `403 peer:<class>`. Suppresses the duplicate osascript banner — [`daemon/lib/push/README.md`](../daemon/lib/push/README.md); it does not suppress the `@hub:app-pin-changed` notification (that one never goes to the shell) |
| `GET /registry/catalog`, `GET /registry/installed` | app, cli | the registry catalog and installed plugins — [`plugins-registry.md`](plugins-registry.md) |
| `POST /registry/check-updates` | app | "Check now" for plugin updates: the same check as the background one (a new version is announced once) → `200 {pluginUpdates, result: {ok, error, skipped}}` |
| `POST /registry/own/request` | app, cli | a request for an own plugin from a local folder `{path}` (absolute or `~/…`; a repository root — the plugin from `agenthub/<id>/`) → `200 {pending, requestId, id, title, version, path, pathShort, fingerprint, permissions, migrate}` or `{already}`; it installs nothing. Without a pinned app — `409 own:no-app`; the check failed — `422 own:lint` with `errors` (in the hub language); the plugin needs a newer contract than the hub (`<agenthub.contract>`) — `409 own:hub-too-old` with `need` and `have`; path problems — `own:not-found`, `own:not-dir`, `own:no-plugin`, `own:ambiguous` (`ids`); a request for the same id from another folder is waiting — `409 own:request-conflict` (`pending: {requestId, path, pathShort}`); 10 are already waiting — `429 own:too-many-requests`. `migrate.from: "catalog"` (`tier`, `title`) — the id matches a catalog plugin that is not installed. Requests survive daemon restarts |
| `POST /registry/own/approve`, `/registry/own/decline` | app | `{requestId}` → always `428 consent-required` with a consent window (`source: {kind:"own", path, pathShort, fingerprint, writable: {mine, others, parentOpen, acl}, warnings}`, `migrate`, `changedSinceRequest`); the request folder was replaced — `409 own:path-changed`; `{requestId, consentToken}` → installs exactly the bytes shown in the window; while paused — 423. `decline` drops the request. A diagnostic shell run (`--snapshot-consent`) gets only the window and does not reset the human's window |
| `POST /registry/fetch`, `/registry/install`, `/registry/remove` | app | the plugin manager; installation — `428 consent-required` with a permissions window, then `consentToken` (the catalog changed the sha256 or the tier while the window was open — `409 registry:catalog-changed`; the plugin needs a newer contract than the hub — `409 registry:hub-too-old` with `need`/`have`, and the catalog marks such an entry `needsHub: {need, have}`; the consent window carries the `icon` from the archive metadata); `{id, source: "registry"}` — from the catalog over an own plugin (a window with `migrate.from: "own"`). A diagnostic shell run (`peer.diagnostic`: `--snapshot-consent` and the other `APP_DIAGNOSTIC_ARGS` flags) changes nothing: any non-GET route gives `403 peer:diagnostic`, except `install` and `own/approve` — those return only the window (`428` or `409 consent:nothing`). Without a signed app — `agenthub plugins install|remove <id>` from your own terminal: a TTY is required, and Claude Code must not be among the process ancestors (by signature or name; `CLAUDECODE` in the environment is also refused, `terminal:agent`) |
| `POST /registry/key/accept` | app | accept a registry's changed public key: `{registry}` → `428 consent-required` with both key ids and fingerprints, then `{registry, consentToken}` → `200 {ok, registry, key, fetched, fetchError?}`; a diagnostic shell run (`peer.diagnostic`) gets the window only — the same `428` body with a token nothing accepts, `403 peer:diagnostic` with any `consentToken` — [`plugins-registry.md`](plugins-registry.md), "The registry key is remembered" |
| `POST /bridge/hello`, `GET /bridge/next`, `POST /bridge/result/:id`, `POST /bridge/bye` | bridge | the cmux bridge channel — [`bridge/README.md`](../bridge/README.md) |
| `POST /terminal/read-screen`, `POST /terminal/send-text` | a trusted plugin process (cli by pid) | terminal, contract 3 — above, "Terminal" |
| `GET /secrets/:plugin`, `PUT /secrets/:plugin/:key`, `DELETE /secrets/:plugin/:key` | app | a plugin's declared secrets: state without values, set (`{value}`, via stdin of `security -i`) and delete, then the plugin restarts with a fresh environment — above, "Secrets" |
| `GET /extensions` (app, cli), `POST /extensions/approve`, `POST /extensions/revoke` (app) | | external daemon extensions and the human's approval — above, "Extensions" |
| routes of approved extensions | as each route declares | `<home>/Extensions/routes/*.mjs` — after every built-in route; a method and path already served refuses the whole file |

## Action primitives

| Primitive | Level | Arguments | Details |
|---|---|---|---|
| `open.url`, `open.file` | immediate, also work while the hub is paused | `url` / `path` | `daemon/lib/primitives/` |
| `session.focus` | immediate (for cli and third-party plugins too) | `sessionId` | below |
| `terminal.focus` | immediate (for cli and third-party plugins too) | `surfaceId`, `workspaceId?` | below |
| `cmux.focus` | **deprecated** alias of `terminal.focus` until the next contract — new plugins use `session.focus` | `surfaceId`, `workspaceId?` | below |
| `session.interrupt` | immediate, app only (the same as Esc in the tab) | `sessionId` | below, [`bridge/README.md`](../bridge/README.md) |
| `session.stop` | confirmation, app only | `sessionId` | below, [`bridge/README.md`](../bridge/README.md) |
| `session.launch` | immediate, app only, only from the form (the form is the consent; it says the session uses quota) | `cwd`, `name`, `prompt`, `remote` (default `true`) | below, [`bridge/README.md`](../bridge/README.md) |
| `session.respond` | immediate, app only (the card itself is the consent) | `requestId`, `decision`, `answers?` | [`hook.md`](hook.md) |
| `hook.connect`, `hook.disconnect` | confirmation, app only; a plugin cannot offer them | `agent`: `claude` \| `codex` | the hub installs or removes its hook through the agent's CLI ([`hook.md`](hook.md), "Connecting the hook"). The 428 text names the commands and the files they change. The confirmed request answers at once, `200 {ok: true, result: {ok: true, started: true}}`; the outcome — `/state.hookSetup`. Refusals: `409 facts:hook-no-cli` (the CLI is not on this Mac), `facts:hook-busy`, `facts:hook-setup-off` (`services.hook-setup.enabled: false`) |
| `job.cancel` | immediate, app only | `job` (16 hex, from `plugins[].jobs[].id`) | stop a plugin's background job: SIGTERM to its process group, SIGKILL 2 s later; `409 facts:no-job`. While the hub is paused there is nothing to cancel: the pause stops all jobs |

`session.focus <sessionId>` (contract 3) — switch to the tab of a Claude Code session from the core registry. The
terminal layer (`daemon/lib/terminals/`, `locate`) finds the tab, and the adapter switches to it (`focus`; cmux — the
bridge operation `surface.focus`; for a session cmux's own file no longer lists — cmux drops entries idle for 7 days —
the tab is first found by the tty of the session's process, the bridge operation `find-surface`). `remoteAllowed: false`. Refusals before switching — 409 `facts:unknown-session` (not
in the registry), `facts:no-terminal` (no adapter knows the tab), `facts:pid-mismatch` (the terminal tab belongs to
another process), `facts:focus-unsupported` (the adapter cannot switch), `facts:bridge-offline` (the cmux adapter
without the bridge); a switch failure — 200 `{ok: false, result: {error, terminal}}` with the adapter code
(`bridge-outdated`, `bridge-timeout`, `no-tab` — the terminal does not show a tab for the session's process,
`tab-ambiguous`, `cmux-bad-output`, `tmux-failed`, `osascript-failed` — macOS did not allow controlling the terminal,
`terminal-test-mode` — a test hub never touches real terminals, …). The action text: "Go to tab "<session name>"" (a
conversation-based auto-title is not shown), otherwise "…session <first 8 characters of the id>…".
It also takes a non-Claude agent session from `externalSessions` (hub 0.1.3+): `sessionId` is then
`[A-Za-z0-9][A-Za-z0-9._-]{0,63}` (a UUID fits too; anything else — `400 args:sessionId:pattern`), the tab is found by the
agent's pid (Herdr, tmux, iTerm2, Terminal.app). `session.interrupt` and `session.stop` refuse such a session with 409
`facts:external-session`, the `/terminal/*` routes with `409 terminal:external-session`.

`terminal.focus <surfaceId> [workspaceId=…]` — switch to a terminal tab by its id (the `surfaceId` of a session record):
the first adapter that knows the id (`findTab`; today cmux, through the bridge). Refusals — 409 `facts:actions-off`,
`facts:bridge-offline`, `facts:unknown-surface`, `facts:workspace-mismatch`, `facts:focus-unsupported`. `cmux.focus` is
the same primitive under its former name: accepted until the next contract, `/state.primitives[]` marks it
`aliasOf: "terminal.focus", deprecated: true`, and in `<agenthub.effects>` either name allows the other.

`session.interrupt <sessionId>` — Esc in the session's tab through its terminal adapter, only while a turn is running
(cmux: `agentLifecycle: running`; terminals without their own turn state — tmux, and cmux for a session its file no
longer lists: the registry status `busy`), and only when the session's process can take the key: not stopped (Ctrl+Z) and
in the foreground group of its terminal — otherwise Esc would go to whatever runs in the tab now. Refusals —
409 `facts:unknown-session`, `facts:no-terminal`, `facts:pid-mismatch`, `facts:esc-unsupported` (iTerm2, Terminal.app),
`facts:bridge-offline` (cmux), `facts:not-running`. At run time — 200 `{ok: false, result: {error, terminal?}}`:
`not-foreground` (the process is stopped or in the background of its tab), `process-unknown` (its state cannot be read),
the facts above if they changed meanwhile, and the adapter's code — for a cmux session found by its process `no-tab`,
`tab-ambiguous`, `binding-unknown` (the process start time is not known on both sides), `bridge-outdated`,
`cmux-bad-output`, `bridge-timeout`. For that session the checks run twice: before the tab is looked up and again right
before the key (the lookup goes through the bridge and may take seconds; the turn may have ended and a dialog opened).

`session.launch` — a new tab in the launch terminal (`/state.terminals.launch`: `services.terminal.launch` or auto).
Refusals besides the folder and name checks — `facts:no-launch-terminal` (no terminal can open a tab),
`facts:launch-unsupported`, `facts:bridge-offline` (cmux).
The launch is tracked until the session appears (cmux — its session file, other terminals — the core registry):
events `bridge.launch.registered` / `bridge.launch.timeout` (names kept for compatibility) now carry `terminal`.
`remote: false` (the form's Remote Control switch off) launches without `--remote-control`: the core writes an empty 0600
`launch/<uuid>.local` marker next to the prompt file, `launch.sh` deletes it and drops the flag; the result carries
`remote`. An older daemon doesn't know the argument — the app sends it only
when the switch is off.

`open.file` opens only document types (text, Markdown, JSON/YAML, PDF, office files, images, audio, video — `OPEN_EXT`
in `open.file.mjs`) and regular folders (without an extension). A file with the x bit — `409 facts:executable`, other
types — `facts:risky-type`, a directory with an extension (`.app`, `.sparsebundle`, `.playground`…) or with the
"package" flag — `facts:bundle`, a Finder alias under any name — `facts:alias`, a file with its own opening program
(`com.apple.LaunchServices.OpenWith`) — `facts:open-with`; all of these can only be revealed in Finder (`reveal: true`).
An ordinary folder with a dot in its name (`site.com`, `notes.d`) is treated as a package too and only revealed: this is
deliberate (decision 2026-11-11) — the extension is what `open` would act on.
The type is checked once more before running `open`. This narrows the link-swap window but does not close it: `open`
gets a path, not a descriptor, and a swap a fraction of a second before it runs will get through — the primitive is meant
for files that no foreign process swaps.

The `409 facts:<reason>` codes of primitives are in [`bridge/README.md`](../bridge/README.md) and [`hook.md`](hook.md).
Control of external agents is not among the primitives: those are declared actions of their plugins
(`<agenthub.action>`, [`extension-points.md`](extension-points.md)) — described in the plugins' own READMEs. The plugin
explains a refusal of such an action itself (`message=`, see `POST /actions/:id` above).

## Journal `journal.jsonl`

One JSON line per record, mode 0600, rotated at 8 MB into `journal.jsonl.1`. `type` and other codes are stable; human
text (`detail` of `warning`, the `[hidden]`/`[скрыто]` placeholder) is rendered in the hub language when the record is
written, so older records keep the language they were written in. The records `estop`, `estop-set`,
`app-requirement-changed`, `app-pin-path-changed`, `shutdown-requested`, `app-restart-stopped`, `hub-update-cli`,
`hub-update-tag-moved`, `bridge-op-late`, `registry-key-pinned`, `registry-key-changed`, `registry-key-accepted`,
`awake-set` and `awake-low-battery` are
duplicated into `journal-audit.jsonl` (0600, rotated at 1 MB into `.1`): a flood of other records cannot push them out.
Only rare records are audit types — the file is a single 1 MB generation; `terminal-send` (every line a plugin types
into a tab) is **not** one and lives in the main journal only. Plugin warnings (`warning`) — at most
20 per minute from one plugin (an exact repeat — once per 10 min); beyond that, one `warning` record with
`suppressed: N` at the next warning after the minute changes. Types: `start`, `stop`, `plugin-add`, `plugin-remove`,
`plugin-exit`, `warning`, `action`, `action-denied`, `action-confirm-requested`, `denied`, `estop`, `estop-set`,
`app-requirement-changed`, `shutdown-requested`, `hook`, `hook-denied`, `service-start`, `service-error`, `load-error`
(`stop` carries `reason`: `shutdown`, `login-off`, `SIGTERM`, `SIGINT`; `denied {route, peer, pid, error, detail?}` —
`detail` says why a process running the bridge script was not taken for the bridge, "The bridge class" above), the
daemon's own state — `state-file-damaged {file, backup, detail}` (a state file could not be read at start, once per
file; below, "Damaged state files"), `plugin-throttled {plugin, maxFramesPerSec, dropped}` (a streamable plugin prints
frames faster than `plugins.maxFramesPerSec`: one record when frames start being dropped, then at most one a minute
with the number dropped since; below, "Frame rate of a streamable plugin") — and extension types: app supervision (the app
service) — `app-supervise` (`on`, `testMode`, `launch`), `app-lost`, `app-launch` (`reason`:
`start`/`lost`/`verify`/`lost-later`/`relaunch`, `ok`, `code`, `path`, `restarts`), `app-launch-skipped` (`reason`,
`why`), `app-restart-stopped` (`restarts`, `windowMs`, `why?`), `app-supervise-resumed`, `app-supervise-error`,
`app-login-gate` (`decision`: `wait` with `ms` / `retry` with `why=unknown` and `ms` / `stay` with `why` / `exit` with
`waitedMs`; before 2026-11-07 also `app-path-seen`); pinning — `app-pin-path-changed` (`old`, `new`, `source`; in the
audit log); push — `push-start` (`channels` — channel ids), `push-sent`, `push-held`, `push-deferred`, `push-suppressed`, `push-fallback`,
`push-digest`, `push-error`, `push-muted` (`key`, `rule`, `kind`, `reason: kind|all`; `key: "digest"` with `count` —
items of turned-off kinds not sent in the morning); `push-sent`/`push-digest` carry `also` — the extra channels it went
to; push channels — `push-channel-invalid {index, reason}` (a bad `services.push.channels` entry, at start),
`push-channel-registered {channel, security}`, `push-channel-error {channel, key, code}` (`http-<status>`, `timeout`,
`network`, `error`; never the channel's URL); external extensions — `extension-load {path, kind, name, sha256, auto?,
now?, skipped?}`, `extension-denied {path, kind, sha256, status: pending|changed}` (once per file content per daemon run),
`extension-error {path, kind, sha256, error, detail?}`, `extension-approved {path, kind, sha256, pid}`,
`extension-approve-refused {path, sha256, now, pid}`, `extension-revoked {path, pid}`, and `service-start` of an
extension service carries `extension: true`; answers — `hook-session`, `hook-session-end`, `hook-card`,
`hook-answer`, `hook-cancel`, `hook-skip` (`reason`, among them `session-ended` — [`hook.md`](hook.md)), `hook-paused`; connecting the hook — `hook-setup-start {op, agent, peer, pid}`, `hook-setup {op, agent, ok, result, reason?, step?,
code?, detail?, ms}` (`detail` — the CLI's error line without paths); bridge — `bridge-op`, `bridge-stale`; quota — `usage-fetch`
(when the outcome changes: `ok`, the `error` code, the number of rows), `usage-write-error`, `usage-error`, `usage-demand`
(`polling` — the service started or stopped polling because a running plugin that reads the file appeared or went; at
start only `polling: false`); models — `models-fetch` (when the outcome or the list changes: `ok`, the `error` code, the
number of models), `models-write-error`, `models-error`, `models-demand` (as `usage-demand`); held plugins —
`plugin-held {plugin, reason: off|requires, requires?: [names]}` (once per change; a plugin let run again shows up as
its usual start); registry —
`registry-*` (among them the registry key: `registry-key-pinned`, `registry-key-changed`, `registry-key-accepted`,
`registry-key-restored`, `registry-key-consent-requested`, `registry-key-declined`, `registry-key-pin-error`, and
catalog freshness: `registry-no-expiry`, `registry-expired`, `registry-cache-rejected` —
[`plugins-registry.md`](plugins-registry.md)), `plugin-installed`, `plugin-consent-requested`, `plugin-removed-by-user`, `plugin-installed-terminal`,
`plugin-consent-declined`, `plugin-blocked`, `plugin-unblocked`, `plugin-quarantined`, `registry-update-check`
(background check: `ok`, `error`, `failures`; when the outcome changes), `plugin-update-available` (`plugin`, `from`,
`version`, `permissionsGrow` — once per version; for an own plugin — on every new folder content); own sources —
`plugin-own-requested` (`plugin`, `version`, `by`, `migrate?`), `plugin-own-rejected`, `plugin-own-declined`,
`plugin-own-updated` (`from`, `version`, `sha256`), `plugin-own-source` (`status`, `error`, `reason` — when the folder
state changes), and `plugin-installed` carries `source: "own"` and `migrate`; secrets — `secret-lookup`,
`secret-denied`, `secret-set {op: set|delete, plugin, key, ok, missing?, error?}` (only the key and the outcome, never
values); background jobs — `job-start {plugin, actionId, job, pid}`, `job-exit {plugin, actionId, job, ok, code, signal,
ms, cancelled?, reason?, error?}` (`reason: "orphaned"` — a cancelled job whose end could not be observed, ended by the
hub), `job-cancel {plugin, actionId, job, peer, pid}`, `job-orphan-killed {plugin, job, actionId, pid}` /
`job-orphan-skipped {plugin, pid, reason}` (at start: job groups left in `<home>/jobs.json` by a daemon that crashed — killed
only when pid and start time still match), `jobs-persist-error {detail}`, and `action` carries `background`,
`job`; streamable processes — `stream-orphan-killed {plugin, pid}` / `stream-orphan-skipped {plugin, pid, reason}` (at
start: streamable plugin processes left in `<home>/streams.json` by a daemon that died without stopping them — killed
only when pid and start time still match, `reason: "unverified"` otherwise), `streams-persist-error {detail}`; `stdin-backlog {plugin}` — a streamable process stopped reading stdin, messages to it are dropped (once a minute); input actions — `action` carries `inputLength` (never the text); `plugin-restart {plugin, reason}` — a service
restarted a plugin with a fresh environment (`ctx.restartPlugin`, e.g. `SecretChanged`); a plugin process pressing a
button over the socket — `action`, `action-denied`, `action-confirm-requested` carry `byPlugin` (the plugin id the server
found for the peer) next to `peer: cli`; event subscriptions — `subscribe-dropped {plugin, dropped}` (over 600 messages a
minute); non-Claude agent sessions — `agent-session {plugin, sessionId, pid, agent}` (registered or moved),
`agent-session-gone {plugin, sessionId, pid}` (its process ended); awake — `awake-set {on, peer, pid}`,
`awake-low-battery {charge, threshold}`, `awake-slept {charge}`, `awake-failed {on, reason, code, granted, refused?, stop?}` ("Awake" above).
Metadata only (see [`extension-points.md`](extension-points.md), `journal.write`).

## Other files in the state directory

`Cache/usage.json` (0600, atomic writes) — the Claude subscription quota from the `usage` service
(`daemon/lib/services/usage.mjs`): `{version: 1, fetched_at, checked_at, error, rows: [{kind, group, percent,
severity, resets_at, scope?: {model: {display_name}}, label?}]}`. `fetched_at` — the last success, `checked_at` — the
last attempt (epoch seconds); `error` — a code: `no-token` (not signed in: no keychain entry — `security` returned 44 —
and no `.credentials.json`; rows are wiped), `keychain-unavailable` (the keychain could not be read: a 5 s timeout, the
access dialog was denied, locked after sleep, other `security` codes; rows stay, this is not a sign-out),
`token-expired` (the token is not refreshed — we wait for Claude Code to refresh it; rows stay), `http-401|403|429|<n>`,
`network`, `timeout`, `too-large`, `bad-response`, `no-endpoint` (test mode without a double) or `null`. There is no
token in the file. `retry_at` (epoch seconds; only after a network or API error) — when the service will call the API
again: the backoff survives a daemon restart (the new instance waits until it ends, no longer than an hour). Rows whose
`resets_at` has already passed remain from the last success — their percentage means nothing after the reset, and plugins
ignore them. Every 3 min (backoff: 401 — 10 min, 403 — 1 h, 429 — 15 min, other — 5 min; without a token — only a
keychain check, no request; the overall request deadline is `timeoutMs`, 8 s, and a slow response does not extend it)
the service takes the Claude Code OAuth token from the keychain (`/usr/bin/security find-generic-password -s
"Claude Code-credentials" -w`; with the daemon's `CLAUDE_CONFIG_DIR`/`CLAUDE_SECURESTORAGE_CONFIG_DIR` or
`services.usage.claudeConfigDir` — the entry with the suffix `-<sha256(NFC(directory))[:8]>`, as Claude Code does), with
a fallback to `<Claude config directory>/.credentials.json`, and makes `GET https://api.anthropic.com/api/oauth/usage`
(`Authorization: Bearer`, `anthropic-beta: oauth-2025-04-20`, no redirects, body ≤ 256 KB). Plugins get the path as
`AGENTHUB_USAGE_FILE` (only builtin, official and own); `<agenthub.watch>$AGENTHUB_USAGE_FILE` runs the plugin right
after the cache is written (for example, quota). The service polls only while a running trusted plugin declares
`$AGENTHUB_USAGE_FILE` in `<agenthub.fsRead>`, `<agenthub.watch>` or `<agenthub.fsWrite>` (journal `usage-demand`): with
no such plugin running (of the built-ins — quota and spend) there are no requests at all, and the cache stays as it was. The path is given either
way. `services.usage.onDemand: false` — poll always. The switch is `services.usage.enabled: false`.

`Cache/models.json` (0600, atomic writes; hub 0.1.5) — the Claude models the Claude Code sign-in can use, from the
`models` service (`daemon/lib/services/models.mjs`):
`{version: 1, fetched_at, checked_at, error, retry_at?, models: [{id, name?, created_at?}]}` — `models` in the API's
order (newest first), only the id (`claude-…`), the display name and the release date, at most 200; `error` — a code
without text (`no-token`, `token-expired`, `keychain-unavailable`, `http-<code>`, `network`, `timeout`, `too-large`,
`bad-response`, `no-endpoint`) or `null`. On an error the previous list stays (an empty reply counts as `bad-response`);
signed out (`no-token`) — the list is erased. Every 6 h (backoff: 401 and 429 — 1 h, 403 and 404 — 6 h, other — 15 min;
without a token — only a keychain check every 10 min; the backoff survives a daemon restart) the service reads the
token exactly as `usage` does (the same keychain entry and fallback file; `services.models.claudeConfigDir`, otherwise
the one of `usage`) and makes `GET https://api.anthropic.com/v1/models?limit=1000` (`Authorization: Bearer`,
`anthropic-beta: oauth-2025-04-20`, `anthropic-version: 2023-06-01`, no redirects, body ≤ 256 KB). The token never
reaches the disk, the journal, the bus or plugins. Plugins get the path as `AGENTHUB_CLAUDE_MODELS_FILE` (only builtin,
official and own); `<agenthub.watch>$AGENTHUB_CLAUDE_MODELS_FILE` runs the plugin right after a write. Like `usage`, the
service polls only while a running trusted plugin declares reading or watching `$AGENTHUB_CLAUDE_MODELS_FILE` (journal
`models-demand`; `services.models.onDemand: false` — always). The switch is `services.models.enabled: false`.

`Cache/claude-sessions.json` (0600, atomic writes; contract 3) — metadata of live Claude Code sessions from the
`sessions` service (`daemon/lib/services/sessions.mjs`), taken from the core session registry:

```json
{ "version": 1, "updatedAt": "2026-11-10T12:00:00.000Z",
  "sessions": [{ "sessionId": "<uuid>", "pid": 12345, "verified": true, "status": "idle | busy | waiting | null",
                 "model": "claude-opus-5-5", "modelId": "claude-opus-5-5 | null", "modelSource": "turn | command | null",
                 "effort": "low | medium | high | xhigh | max | null", "effortSource": "turn | command | null",
                 "ultracode": false, "surfaceId": "<cmux tab | null>", "workspaceId": "<cmux workspace | null>",
                 "name": "<session or tab name | null>", "at": "<time of the transcript record model/effort came from | null>" }] }
```

`verified` — the process's `requirements.claudeCode` signature was verified by the core at write time (as for
`session=`; cached by pid and start time): if the process exited or the pid is taken by another one — `false`. Only
sessions with a verified signature enter the registry, so `false` means "it was, but cannot be confirmed now": never
type into such a session. The `/model` and `/effort` commands win over the last turn (`modelSource`/`effortSource:
"command"`): for an idle session the turn may predate the command. `modelId` is always a model id: with
`modelSource: "turn"` — `model` itself, with `"command"` (`model` holds the name from `/model` output,
"Opus 5.5 (default)") — the normalized name (`claude-opus-5-5`; bracketed marks are dropped, families Opus, Sonnet,
Haiku, Fable), unknown — `null`. The plugin compares `at` with the time of its own last typing into that tab and shows
whichever is newer. There is no conversation text, no folder and no "what the session is waiting for" (`waitingFor`) in
the file. It is rewritten on the bus `sessions` event, at most once every 2 s (`services.sessions.minIntervalMs`) and only
when the content changes; at service start — an empty list. Plugins get the path as `AGENTHUB_CLAUDE_SESSIONS_FILE` (only
builtin, official and own); the permission is
`<agenthub.fsRead>$AGENTHUB_CLAUDE_SESSIONS_FILE — why</agenthub.fsRead>`, and
`<agenthub.watch>$AGENTHUB_CLAUDE_SESSIONS_FILE` runs the plugin right after a write. The switch is
`services.sessions.enabled: false` (then there is no variable).

`daemon.lock` (0600) — **one daemon per state directory.** A daemon claims the directory before it reads or writes
anything in it (`daemon/lib/instance.mjs`, `bin/agenthubd`): the file is created exclusively and holds
`{pid, startSec, lstart, at}` — the daemon's pid and its start time from two sources. A second `agenthubd` on the same
directory prints one line ("a daemon is already running on this directory (pid N): <home>", or "a daemon is already
listening on <socket>" when a daemon that writes no lock — an older version — still answers on `hub.sock`), exits with
code 1 and touches nothing:
otherwise it would take the live daemon's background jobs for orphans and kill them, rewrite `jobs.json` and "finish" a
hub update that is still running. The holder counts as alive while that pid exists **with the same start time** (a pid
reused after a crash or a reboot is not the daemon); a lock whose holder is gone is removed and taken, so nothing has
to be cleaned by hand after `kill -9`. The file is removed on a regular exit. Running two hubs side by side still works
the usual way — a different `AGENTHUB_HOME` each.

`hook-seen.json` (0600, atomic writes) — `{version: 1, lastEventAt}`: when the daemon last received a verified hook
event (`/state.hook`, `daemon/lib/hook/seen.mjs`). Hook events come with every tool call, so the file is written at
most once a minute and on a regular stop; a file that cannot be read counts as "no events yet" and is replaced by the
next write (no `.bad` copy).

`hook-setup.json` (0600, atomic writes) — `{version: 1, agents: {claude: {connectedAt, disconnectedAt, heardAt}, codex: {…}}}`:
what the presses of "Connect" / "Disconnect" did and when the first event came after them (`/state.hookSetup`,
`daemon/lib/hook/setup.mjs`). Written on a press and on that first event; a file that cannot be read counts as "nothing pressed
yet".

`streams.json` (0600, atomic writes) — the live processes of streamable plugins,
`{streams: [{plugin, pid, pgid, startSec}]}`, rewritten on every start and exit of such a process. A daemon that dies
without stopping them (SIGKILL, a crash) leaves them running in their own process groups, and the next daemon would
start a second copy next to each. At start the daemon reads the file and stops what is left before any plugin starts:
SIGTERM to the group, SIGKILL a second later — only when the process is provably the same (pid and start time match;
`stream-orphan-killed`), otherwise it is left alone (`stream-orphan-skipped`, `reason: "unverified"`). The same guard
as for background jobs in `jobs.json`.

**Damaged state files (`<file>.bad`).** A state file that cannot be parsed, is empty or is not a JSON object is not
silently replaced by defaults (`daemon/lib/statefile.mjs`, `loadStateJson`): the daemon copies its bytes to
`<file>.bad` next to it (0600, the previous copy is replaced), writes `state-file-damaged {file, backup, detail}` to
the journal once per file and lists it in `/state.damagedFiles` until it restarts. What happens to the file itself is
up to its owner:

| File | With a damaged file the daemon… |
|---|---|
| `config.json` | **starts on the defaults and leaves the file for a human to fix** (it never rewrites `config.json` on its own); a line in `daemon.log` says so. It does not refuse to start: launchd would restart it every 10 s forever with nothing in the journal. Because whatever was switched off in the file is now unknown, the parts that let code other than the hub's own act are **closed** until the file is fixed and the daemon restarted: `requirements.app` stays empty (the `app` class is unreachable — nothing app-only can be done, and the pin watcher raises no "pin removed" alarm for it), `extensions.enabled = false` (`<home>/Extensions` is not scanned), `services.terminal.enabled = false` (plugins neither read nor type into tabs). Everything else runs on the defaults — a service that had been disabled with `services.<name>.enabled: false` starts again. The CLI is stricter: `agenthub …` refuses to run on a `config.json` it cannot parse and names the error — except `agenthub restart`, which does not read the file (after fixing it, that is the command to run) |
| `settings.json` | runs on the default settings (language `system`, update checks on, launch at login on, default notifications); the next settings change writes a fresh file |
| `jobs.json`, `streams.json` | cannot tell which processes the previous daemon left, so none are killed; the file is replaced by the current (empty) table |
| `app-pin.json` | forgets which pin it had seen: the current one is recorded as a change from `unknown` — the alert errs on the loud side |

Every write of a state file is atomic (a temp file `<file>.tmp-<pid>` in the same directory + rename, the mode kept; a
reader never sees a half-written file), and `config.json` — which several processes write (the daemon, the CLI, the
hub-update builder and watchdog) — is changed read-modify-write under a cross-process lock file, so one writer's change
is not lost under another's.

**Frame rate of a streamable plugin (`plugins.maxFramesPerSec`, 10).** Parsing a frame and rebuilding the state is work
the daemon does on its only thread, so per plugin at most `plugins.maxFramesPerSec` frames a second are applied, with a
second's worth of burst (a plugin that prints a few frames in a row is not slowed down). Above that the frames are
coalesced, not queued: the latest frame waits for the next free slot and replaces the one that waited before it, so the
state always ends up at the last frame printed. Journal: `plugin-throttled` (above). `0` — no limit. Standard plugins
are not affected (their runs are limited by `plugins.minIntervalMs`).

`push-state.json` (0600) — what was sent and the digest queue (the push service); `launch/` (0700) — `session.launch`
prompt files (0600, deleted after reading; the actions service cleans up abandoned ones older than 10 min); `Registry/` —
the registry catalog, quarantine, disabled plugins, accepted registry keys (`Registry/registry-keys.json`)
([`plugins-registry.md`](plugins-registry.md));
`Registry/updates.json` (0600, atomic) — which "id@version" the background check has already announced (`notified`) and
the time of the last successful check.
