# cmux bridge and actions (stage 5)

## Without the bridge

cmux answers on its socket only processes started in its own tabs — that is why there is a bridge. Since 0.1.24 the hub
works with cmux directly when cmux lets it: Settings → Automation → Socket Control Mode → **"Automation mode"** (or
`"automation": {"socketControlMode": "automation"}` in `~/.config/cmux/cmux.json`). "Full open access" works too, but lets
in other users of the Mac; "Password mode" is not supported.

The price: any program of yours can then control cmux tabs, type into them included — as it can with Herdr or tmux.

There is nothing to set in the hub. It asks the socket every 15 s (`ping`; the refusal is cmux's "Access denied") and while
the answer is `PONG` runs the operations below itself, one at a time, with the same allowlist, checks and time limits
(`daemon/lib/terminals/_cmux.mjs` is shared by both); the journal line `bridge-op` then says `direct: true`. A bridge that
is running as well just waits: it is used again when cmux closes the door. cmux installed elsewhere than `/Applications`: the
hub needs the path of its command line tool, `services.actions.cmux.cli` in `config.json`; without it only the bridge works.

## With the bridge

The bridge is a small process that lives in a **pinned cmux tab** and runs allowlisted cmux operations for the daemon
(three since stage 5; `read-screen` and `send-text` since contract 3, for the terminal layer and the `/terminal/*`
routes of trusted plugins; `find-surface` for sessions cmux's own file no longer lists). Inside a cmux tab it legitimately inherits access to the cmux socket, which the daemon
does not have by default. The daemon takes a process for the bridge — peer class `bridge`, which may use only
the `/bridge/*` routes — when all of this holds: the interpreter runs the script directly (it is `argv[1]`, with no
`--require` / `--import` / `--eval` / `--inspect` before it); the script's real path, not a symlink with its name, is one
of `peer.bridgePaths` (by default `<repo>/bridge/agenthub-bridge.mjs`); and that file sits inside the hub's own tree as
a regular file owned by this user (or root) that nobody else can write, the same for every directory above it up to the
tree's root. A process that fails a rule is an ordinary `cli` peer and is told why (`403 peer:bridge-launch` or
`peer:bridge-file`). A script has no code signature, so this narrows the class rather than proves it — see "The bridge
class" in [`docs/api.md`](../docs/api.md#peer-classes).

The bridge is the **cmux terminal adapter's internal detail** (`daemon/lib/terminals/cmux.mjs`): the core and the shell
talk to terminals only through the terminal layer, and only cmux sessions need the bridge. Other terminals (Herdr, tmux, iTerm2,
Terminal.app) have their own adapters and work without it — see
[`docs/extension-points.md`](../docs/extension-points.md#terminal-adapter-daemonlibterminalsidmjs). The input-field
analysis (`analyzeScreen`) lives in `daemon/lib/terminals/_screen.mjs` and is shared with the tmux and Herdr adapters; the bridge
imports it from there, so it runs only from a hub tree that has `daemon/` next to `bridge/`.

## Running

```sh
# in a separate cmux tab that you then pin (tab-action pin)
~/path/to/agent-hub/bridge/agenthub-bridge
```

`agenthub-bridge` clears `NODE_OPTIONS` (the cmux preload crashes child node processes) and starts
`agenthub-bridge.mjs`. Environment: `AGENTHUB_HOME` — the daemon directory (same as for `agenthubd`, by default
`~/Library/Application Support/AgentHub`), `AGENTHUB_CMUX` — absolute path to the cmux CLI (by default
`/Applications/cmux.app/Contents/Resources/bin/cmux`). The bridge never prints or sends environment values.
Stop it with Ctrl-C (the bridge tells the daemon `bye`). A second bridge started while the first is alive gets
`409 bridge:busy` and waits.

**Hub updates.** The daemon knows the bridge by the directory it runs from, and an installed hub lives in
`Versions/<version>`: the new daemon does not take the previous version's bridge for one. So the wrapper passes the
bridge the path it was started by, symlinks kept (`AGENTHUB_BRIDGE_ENTRY`; for an install that is
`…/Versions/current/src/bridge/agenthub-bridge`, the command the shell shows). While the bridge is not registered and
that path leads to another directory holding a bridge, it exits with code 75 and the wrapper starts itself again by the
same path — now the new version's code. Started without the wrapper (`node agenthub-bridge.mjs`), the bridge does not
restart.

**A rejected bridge.** A bridge started from a tree the running hub does not list (a working copy next to an installed
hub, an old checkout) gets `403 peer:cli` on `hello`. On every attempt it writes to its tab where it runs from and the
command the hub expects (`bridge.command` from `GET /state`): the bridge only prints that command — it runs nothing the
daemon sent. Stop it and start the printed one.

## Allowlist

| Operation | cmux commands |
|---|---|
| `surface.focus` | `select-workspace --workspace W`, then `focus-panel --panel S --workspace W` |
| `send-key` | `send-key --workspace W --surface S escape` — `escape` only |
| `new-workspace` | `new-workspace --name N --cwd D --command '<bridge/launch.sh>' '<uuid>' '<N>' '<prompt file>'` |
| `read-screen` (contract 3) | `read-screen --workspace W --surface S` — visible screen only, without `--scrollback` or `--lines`; the daemon receives only input-field flags `{promptFound, promptEmpty, busy}` computed from the last N ≤ 30 lines, **never the text** |
| `send-text` (contract 3) | `read-screen` → field found, empty, no turn running → `send --workspace W --surface S -- <line>` → `read-screen` → the field contains exactly that line → `send-key --workspace W --surface S enter` |
| `find-surface` | `--json --id-format uuids tree --all` — read-only; the daemon gives a terminal device (`tty`: `/dev/ttysNNN`) and receives only `{surfaceId, workspaceId}` of the single terminal tab that holds it, **never titles, addresses or the tree** |

- The tab and workspace are **always passed explicitly**; `CMUX_SURFACE_ID`, `CMUX_PANEL_ID`, `CMUX_TAB_ID` are removed
  from the child cmux environment, so a missing flag cannot land in the bridge's own tab.
- An extra field in an operation, another key, another operation → `not-allowed` / `bad-*`, cmux is not called.
- An operation with an expired `expiresAt` is not run (`expired`): the daemon drops an operation that was not picked up
  within `pickupMs` (5 s), so Esc cannot be pressed later during someone else's turn.
- An operation may carry `deadline` — the moment the daemon stops waiting for it (a little earlier: a tenth of the wait,
  at most 1 s). The bridge then starts no cmux command after it (`deadline`) and gives a running one no more time than
  is left, so neither Enter nor Esc is pressed once the daemon has answered "timed out" — a caller that retries would
  otherwise send the line twice. The daemon sets it for calls with a shortened wait: the operation that follows
  `find-surface` in the same time window, and the lookup itself.
- `read-screen` / `send-text`: the Claude Code input field is a line with `>` or `❯` right under a `─` rule, plus the
  lines up to the next rule (the older `│ … │` frame too); a turn is running when "esc to interrupt" is outside the
  field. `send-text` refusals: `prompt-not-found`, `prompt-not-empty` (a human draft: the typed characters are erased, the draft
  stays as it was, Enter is not pressed), `session-busy`, `prompt-mismatch` (after typing, the field does not hold
  exactly that line and it is not "the draft plus our line" — someone was typing at the same time; Enter is not
  pressed, the typed text stays in the field). The faint text of an empty field (the `Try "…"` placeholder, Claude
  Code's suggested next message) cannot be told apart from typed text on a text screen, so a non-empty field is tested
  by typing: faint text vanishes at the first character and the field then holds exactly the line; a draft does not.
  After Enter the screen is read once more: when Claude Code asks about exactly this command (no input field, the
  selected option is `1. Yes, … <the command's argument>`, the next one is `2. No…` — "Switch model?"), Enter is
  pressed once more and the answer carries `confirmed: true`. Any other question is left to the human. The line is printable ASCII without `\` (cmux `send` treats `\n`, `\r`, `\t` as Enter and Tab), without
  leading or trailing spaces, 1…200 characters; Enter is pressed only as a key after the check (`send-key` still allows
  only `escape`). Neither the screen text nor the line ends up in the result, in the bridge's stderr or in the daemon
  journal (`bridge-op` is metadata only).
- `find-surface`: which cmux tab a process runs in, by the process's controlling terminal. cmux drops an entry of
  `claude-hook-sessions.json` it has not updated for 7 days (only a real prompt updates one), so a session left idle for
  a week is open in its tab but missing from the file; the cmux adapter then asks the bridge for the tab of the
  session's tty (the daemon takes the tty from the process table — the process environment is never read — and only
  for an interactive Claude Code process whose nearest terminal ancestor is cmux; a `claude -p` run started in a tab
  shares that tab's device and is not taken). The bridge walks `windows[].workspaces[].panes[].surfaces[]`
  and counts the surfaces with `type: "terminal"` whose `tty` is exactly that device: one — its id and the id of the
  workspace that holds it, both UUIDs; none — `no-tab`; two or more — `tab-ambiguous` (the hub never guesses which tab
  gets the keys). The tree is read strictly, so that another cmux's output is not taken for "no such tab":
  `cmux-bad-output` when the answer is not JSON, a level is not a list of objects, a tab has no `type`, there are
  terminal tabs and none of them has a `tty`, or the ids are not UUIDs. An answer larger than the bridge's buffer
  (1 MiB) is `cmux-output-too-large` for any operation — not `cmux-timeout`, which is for a cmux that did not answer in
  10 s. `tty` must match `/dev/tty[A-Za-z0-9]{1,12}` (`bad-tty`). The lookup runs before every operation on such a
  session (a tab can move to another workspace), and the two share one time window: the daemon gives the operation
  only what the lookup left of a single call's pickup + result time, and both carry `deadline` (above).
- `new-workspace`: the name is letters/digits, space, `. _ ( ) -`; the prompt file is exactly
  `<AGENTHUB_HOME>/launch/<uuid>.prompt`, a regular file, owned by the user, mode 0600. The tab command is built
  only from these values; arbitrary command text is not accepted. cmux breaks letters outside ASCII in a tab's command,
  so such a name goes with its bytes as `%ooo` (octal) and `launch.sh` turns it back.

## launch.sh

`launch.sh <uuid> <name> <prompt file>` is the first command of a new tab. It checks the uuid, the file name
(`<uuid>.prompt`), the owner and mode 0600; reads the prompt and **deletes the file right away**; then
`exec claude --session-id <uuid> --remote-control -n <name> -- <prompt>` (without a prompt — without the last
argument). A `<uuid>.local` marker next to the prompt file — a regular file of ours, not a link — means the form's
Remote Control switch was off: `launch.sh` deletes it and runs without `--remote-control`. `claude` comes from the tab's PATH — that is the cmux shim with its hooks, so the session appears in
`~/.cmuxterm/claude-hook-sessions.json`. No `--allow-dangerously-skip-permissions`.

## Protocol (HTTP on `hub.sock`, `bridge` class only)

| Route | What |
|---|---|
| `POST /bridge/hello` `{version}` | registration; `409 bridge:busy` if another bridge is alive |
| `GET /bridge/next?wait=<ms≤25000>` | long poll: `200 {op}` or `204`; `409 bridge:not-registered` — say hello again |
| `POST /bridge/result/:id` `{ok, code, error?, workspaceId?, surfaceId?, promptFound?, promptEmpty?, busy?}` | result (metadata only; field flags only for `read-screen`/`send-text`, booleans only; `surfaceId` only for `find-surface`, a UUID only) |
| `POST /bridge/bye` | disconnect |

**Versions.** The protocol has no version number of its own: `hello` carries the hub version (the `VERSION` file) for
display, and the daemon and the bridge ship together. In an installed hub a previous version's bridge never serves the
new daemon ("Hub updates" above): the daemon does not take it for a bridge (`403` on `hello`), the wrapper restarts it
from the new version, and a bridge started without the wrapper keeps printing the command to start — until then every
cmux operation answers `bridge-offline`. `bridge-outdated` is for the other case, a bridge whose **running code is
older than the file at its path**: a working copy that was updated while the bridge kept running. The daemon accepts it
by its path, it does not know a newer operation and answers `not-allowed`, and the cmux adapter turns that into
`bridge-outdated` (`501 terminal:bridge-outdated` for a plugin; the app says to restart the bridge). With `find-surface`
that means: sessions listed in the cmux file keep working through such a bridge, the ones found by their process wait
for its restart.

The bridge counts as connected while it keeps polling (`staleMs` 40 s). The daemon writes every operation to the
journal (`bridge-op`: op, opId, surfaceId, workspaceId, sessionId, ok, code, error, ms) and to the bus (`bridge.op`);
connecting is `bridge-hello` / `bridge.connected`, disconnecting is `bridge-bye` / `bridge.disconnected`.
The channel and facts (`actions.config`, `bridge.channel`, `bridge.online`) are held by the
`daemon/lib/services/actions.mjs` service, the routes by `daemon/lib/routes/bridge.mjs`.

## Action primitives

All except `session.focus` and `cmux.focus` are accepted **only from `app`** and only with a confirmation (by the core).
Before running, the core calls `verifyFacts`; facts that do not match give `409 facts:<reason>`. Checks that could have
gone stale while the confirmation was open (the turn ended, a scheduled run started) are repeated right before running.

| Primitive | Level | remoteAllowed | What it does | 409 reasons |
|---|---|---|---|---|
| `session.focus sessionId` | immediate (for cli and third-party plugins too) | no | the core terminal layer finds the session tab; the cmux adapter uses bridge `surface.focus` (after `find-surface` for a session the cmux file does not list) | `unknown-session`, `no-terminal`, `pid-mismatch`, `focus-unsupported`, `bridge-offline` |
| `cmux.focus surfaceId [workspaceId]` | immediate (for cli and third-party plugins too); kept for compatibility — new plugins use `session.focus` | no | bridge: switch to the tab | `bridge-offline`, `unknown-surface`, `workspace-mismatch` |
| `session.interrupt sessionId` | immediate (app only) | yes | bridge: Esc in the session tab (after `find-surface` for a session the cmux file does not list); only for a process in the foreground of its tab — at run time `ok: false` with `not-foreground` / `process-unknown` | `unknown-session`, `bridge-offline`, `no-cmux-session`, `pid-mismatch`, `not-running`, `no-surface` |
| `session.stop sessionId` | confirmation | yes | `kill -TERM <pid>` | `unknown-session`, `no-start`, `session-file-mismatch`, `non-interactive`, `proc-start-mismatch`; at run time — `pid-reused`, `signature:*` (ok:false) |
| `session.launch cwd name [prompt]` | immediate (app only, from the form) | no | bridge: new tab + `launch.sh` | `bad-name`, `bad-cwd`, `forbidden-cwd`, `bridge-offline`; for a plugin offer — `offer-not-allowed` (the core passes the plugin id to `verifyFacts`, refusal comes before anything runs) |

The shared reason `actions-off` means the `actions` service is not running (fail closed, not open).

## Terminal for plugins (contract 3)

`read-screen` and `send-text` are not primitives: they are called by the terminal layer (`daemon/lib/terminals/`,
adapter `cmux.mjs`) from the `terminal` service through the `POST /terminal/read-screen` and `POST /terminal/send-text`
routes, which are available only to a trusted plugin process (a run, streamable or action) with the
`<agenthub.terminal>` permission ([`docs/extension-points.md`](../docs/extension-points.md), "Contract 3"). The session
tab comes from `claude-hook-sessions.json` (the same record for the same pid and start time as in the core registry),
and for a session that file does not list — from `find-surface` by the tty of the session's process;
whether the session is free comes from the Claude Code status in the core registry, and without it from
`agentLifecycle: idle`; the Claude Code process must not be stopped and must be in the foreground of its terminal. For
`send-text` the daemon sets an `enterBy` deadline: after it the bridge does not press Enter (`deadline`) — the daemon
has already answered the plugin. An old bridge (without these operations) answers `not-allowed` → the plugin gets
`501 terminal:bridge-outdated`: restart the bridge.

Text for the shell: `facts:bridge-offline` — cmux isn't connected: turn on "Automation mode" in it or run the bridge.

Controlling third-party tools (Hermes, a runner) is not among the primitives (decision 2026-11-04): those are declared
`<agenthub.action>` actions of official plugins (registry `agent-hub-plugins`, see their READMEs).

**remoteAllowed.** There are no remote action channels in v1 (the hub only notifies you with macOS banners). The flag separates in advance
"stopping" actions (interrupt a turn, stop a session, stop a run, skip a task — yes) from actions that start spending or
reach outside (launching a session — only from the Mac, design §5).

## Settings (`<AgentHub>/config.json`)

```jsonc
{
  "actions": {
    "cmuxHookSessions": "~/.cmuxterm/claude-hook-sessions.json",
    "launch": { "registerTimeoutMs": 60000, "pollMs": 500 }
  },
  "services": { "actions": { "pickupMs": 5000, "resultMs": 15000, "staleMs": 40000, "maxWaitMs": 25000 } }
}
```

Only the needed fields are taken from other programs' files: from `claude-hook-sessions.json` — sessionId, pid,
surfaceId, workspaceId, agentLifecycle (not `lastBody`); from `~/.claude/sessions/<pid>.json` — sessionId, pid, kind,
procStart.

## Tests

`env -u NODE_OPTIONS node --test test/actions-*.test.mjs` in `daemon/`: doubles for processes and signatures, a bridge
double, doubles for the cmux CLI and `claude`; no external programs are run (`AGENTHUB_TEST_EXEC_LOG`). The end-to-end
test starts a real bridge process on the test daemon's socket.
