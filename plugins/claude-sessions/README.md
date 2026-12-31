# claude-sessions

Built-in Agent Hub plugin (`streamable`). Read-only.

**Sources.** `claude agents --json` every 2 s is the source of truth (`pid, sessionId, name, cwd, kind, status
busy|waiting|idle, waitingFor`). `~/.claude/sessions/<pid>.json` is a hint: `procStart` to verify the pid,
`statusUpdatedAt` for "waiting N min", and sessions missing from agents (`status: "shell"` is shown as is and is not
passed to the core as a status). `*.key` files are never opened. `~/.cmuxterm/claude-hook-sessions.json` binds a
session to a tab: `surfaceId`, `workspaceId`, `agentLifecycle`, `pidStartSeconds`; text fields are not used.
On `fileChanged`/`refresh` from stdin the plugin polls immediately.

**Effort of the last turn.** Transcript `~/.claude/projects/<folder>/<sessionId>.jsonl` (the folder is the cwd with
every non-alphanumeric character replaced by "-"; otherwise the folders are searched every 30 s). Only the tail is
read: up to 512 KB from the end (up to 2 MB if it contains no turn — for example, one huge tool_result line — or no
ultracode marker), and when the file has only grown, just the appended part (up to 2 MB). The level comes from the
last turn record — `assistant` (not API errors, not sidechain) or `api-request`:
`perTurnEffort` ?? `effort` or `params.output_config.effort`; if the field is missing or the value is unknown, there
is no level, and earlier turns are not substituted. Claude Code writes ultracode markers (`attachment.type` =
`ultra_effort_enter` / `ultra_effort_exit`) only when the state changes, so the state carries over until the appended
part contains a new marker. The result survives a plugin restart (language change, daemon restart,
`builtin update`): `$AGENTHUB_PLUGIN_DATA_PATH/effort.json` (0600) holds the session id, transcript path, its
size/mtime, the level, ultracode and the turn time; it is rewritten only when the result changes. Message text is
never extracted or printed. Cache key: the file's (size, mtime). The session line carries
`sessionEffort=low|medium|high|xhigh|max` and `sessionUltracode=true|false`; for an idle session the value may be
stale (it is the level of the last turn).

**Model and the `/model`, `/effort` commands (0.5.0, contract 3).** From the same tail: the model of the last
`assistant` record (`message.model`, otherwise `requestedModel`; `<synthetic>` and anything that does not look like
a model is skipped). If the transcript contains local command output after the turn — a `user` record whose content
is a string starting with (or a `system` record with `subtype: "local_command"` and such a string in `content`: this
is how Claude Code 2.1.3xx writes "Kept model as")
`<local-command-stdout>Set model to `<x>`` (or `Kept model as `<x>``) or `<local-command-stdout>Set effort level to <level>`
— the command wins: for an idle session the turn may predate it. Tool output with such text (an array, not a
string), subagents (sidechain) and message text do not count as commands; only that line is taken from a command
record. The session line carries `sessionModel="…"`, `sessionModelSource=turn|command`, `sessionEffortSource=turn|command` and
`sessionAt=<time of the newest of these records>`; the core puts them into the session registry, and the `sessions`
service writes them to `Cache/claude-sessions.json` for trusted plugins (`AGENTHUB_CLAUDE_SESSIONS_FILE`). The result
cache is version 2 (with the model, the folder and the turn's end); a version 1 cache and entries without these fields are still
read, and what they lack is found by the next tail read.
Session details show "Model: …" and "Effort: … (from the last turn | from the /effort command)".

**The turn (0.6.0).** `trackTurns` follows sessions a human drives (`claude -p` and the SDK have their own runner):

- *how long* — from the moment the status became `busy`, without the time spent waiting for the human and the time the Mac slept; a turn
  saved before the plugin was down for more than 2 min is not continued;
- *finished* — at once when Claude Code says `idle`; the hub is told about every turn. After one that worked 10 min or more the row
  says "finished at 14:05 · worked 42 min" for 12 h or until the next turn, and `event=session-finished:<sessionId>` comes 20 s
  later (the session may go on by itself: then it is the same turn) and stays for 30 min. An API error at the end
  ("stopped on an API error") counts after a minute; a turn interrupted with Esc does not count. While the session's
  background agents or a workflow work, Claude Code says `busy`: the turn goes on. A background shell is different — a dev server
  may run for days: `claude agents` keeps calling such a session `busy`, its session file says `shell`, and the turn is finished
  at once ("turn over, background work is running");
- *silent* — `busy`, but neither the transcript nor the subagents' files changed for 15 min: `event=session-silent:<sessionId>`.
  A gap of more than a minute between polls means the Mac slept, and silence is counted anew.

The thresholds come from 45 days of one user's transcripts: 16% of turns are longer than 10 min; a pause over 15 min that is not a
question to the human happens less than once a day.

**The limit (0.6.0).** The transcript's last record is an API error with `apiError: "usage_limit_reached"` (or
`model_requires_usage_credits`); `quotaLimits.resetsAt` gives the time. Whether the session goes on by itself is what Claude
Code itself wrote next to it (a `system`/`informational` line: "set to continue automatically at …" or "will not resume on its
own"); no line — not known, and the row does not promise anything. Any later answer, prompt or `/model` switch ends it. After the
reset (for one that continues by itself — 10 min after it or after the Mac woke up) the row says "the limit has reset, ready to continue", `status=wait`,
`event=session-limit-over:<minute of the reset>` — one event for all sessions of that limit; forgotten after 12 h.

**Where the name comes from (contract 3).** Next to `sessionName="…"` the plugin prints
`sessionNameSource=<nameSource>` from `~/.claude/sessions/<pid>.json` (`derived` — from the folder and branch,
`auto` — a title Claude Code composed from the conversation). The core shows the name as usual, but does not put an
`auto` name into `claude-sessions.json` for plugins (`name: null`): it is derived from conversation text.

**Liveness** — `kill -0` (signal 0, the process receives nothing) plus the start time: `TZ=UTC ps -o lstart` against
`procStart` (Claude Code writes it in UTC — hence the "one hour shift" against a local `ps`; a whole number of hours
of difference counts as the same second) or against cmux's `pidStartSeconds`. A mismatch means the pid was reused.

**Died mid-turn** (`status=wait`, `event=died:<sessionId>`, 30 min; the plugin declares the push rule itself —
`<agenthub.push key="died" kind="plugin" was="runs">`, since 0.4.0, contract 2: its own "Claude Code Sessions" toggle in
"Settings → Notifications"; "Agent runs" that were turned off before 2026-11-09 carry over to it; "waiting for an
answer" `waiting:` uses the core's shared "Sessions waiting for an answer" kind): the session was `busy` and
disappeared with a dead pid; a `busy` session file with a fresh `statusUpdatedAt` and a dead pid; a cmux `running`
record younger than 2 h with a dead pid. Not counted: **a normal exit** — on exit Claude Code removes its own
`~/.claude/sessions/<pid>.json` (a `claude -p` reply, "End session" from the hub, leaving the session), while a
crashed process leaves the file behind; **background runs** — `entrypoint` `sdk-*` (`claude -p` registers with
`kind: interactive`, only `entrypoint` tells it apart): they are labeled "background (claude -p)" and cannot be
interrupted or ended from here; **an old trace** — "busy" was seen more than 2 h ago (memory restored after the hub
was down). Memory (`memory.json`) stores `seenAt` to the minute.

**Output.** The header answers "do I need to do anything": "1 session is waiting for you" (tile "1 waiting",
"2 waiting"), "N sessions broke off", "N working, none waiting", "All idle"; `status=wait` if someone is waiting or
died. A session line carries parameters for the core: `session=<id> pid=<pid> sessionStatus=… waitingFor=… sessionName=…
sessionCwd=… surfaceId=… workspaceId=…` (a `sessionCwd` inside the home folder is shown as `~/…`); a waiting one adds
`event=waiting:<sessionId>`. **Authenticity is checked by the core** (signature `requirements.claudeCode`); a session
that fails gets the label "not Claude Code" and does not enter the registry.

**Go to tab (0.5.5).** A session with a tab in the cmux file gets `cmux.focus <surfaceId>`, as before. A terminal session
the file does not list gets `session.focus <sessionId>`: cmux drops an entry it has not updated for 7 days (only a real
prompt updates one), so a session left idle for a week is still open in its tab, and a session may run in Herdr, tmux, iTerm2
or Terminal.app. The plugin does not look for the tab itself — the hub's terminal layer does, by the session id, and
answers `facts:no-terminal` when it knows none. Such a session no longer carries the "not in a cmux tab" mark; the mark
stays on sessions without a terminal tab, which get no button: background runs (`claude -p`, the SDK) and sessions whose
`entrypoint` in `~/.claude/sessions/<pid>.json` is known and is not `cli` (an editor's or a desktop app's own panel).
The plugin cannot tell more than that: a `cli` session in a terminal the hub has no adapter for (Ghostty, an editor's
built-in terminal, `ssh`) looks the same to it as a cmux session with an expired entry — it gets the button too, and
the button answers `facts:no-terminal`. Which terminal a process runs in is the core's knowledge (the process's
ancestors); the plugin does not repeat that search.

**Broken source** (`agents` is not an array, a record without pid/sessionId/status, an unknown `status`, a session
file without pid/sessionId, cmux without `sessions`) → `status=unknown` + `event=source-broken`. The reason depends on
the failure: claude not found in `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` (the plugin PATH is the
standard one); `claude agents --json` did not answer (timeout, exit code); "update Claude Code" — only for an unknown
output shape. If no sessions are visible at all, the reason is in the header (which also carries the event), with
details below. Texts are in the hub language (`AGENTHUB_LANG`).

Tests: `daemon/test/plugins-claude-sessions.test.mjs`; fixtures in `fixtures/` (synthetic).
