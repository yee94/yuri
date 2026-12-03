# Antigravity Host

`runtime.js` owns Yuri Antigravity sessions and ACP v1 execution. `connection.js`
implements bidirectional JSON-RPC over stdio. `storage.js` owns the SQLite read
model, and `presentation.js` maps ACP updates into the transcript. `routes.js`
registers the routes under `/api/yuri/antigravity`. The Host bootstrap supplies
the database path, configured-project authorizer, API authentication, JSON body
parser, event broadcaster, and session-index callback. Web, Electron, hosted
mobile and Capacitor use those same Host routes. Standalone VS Code omits the
feature.

## Executable and workspace trust

The Host looks for `YURI_ANTIGRAVITY_BINARY` first, followed by `agy` on an
absolute PATH entry and Google's platform installation directory. The environment
override is an absolute executable path. An invalid override disables discovery
until it is corrected. `/capability` reports executable discovery. `initialize`
on first use checks ACP v1 and identifies the client as Yuri. Only then can
`session/new`, `session/resume` or `session/load` run. The fixed launch arguments
are `acp --sandbox`, using the registered project's canonical path as cwd. The
administrator controls executable discovery and the OS-user environment. The
child gets an allowlisted login/home and OS environment, and uses the same OS
user's locally managed Antigravity login. Sign in with Antigravity on the Host.

Explicit creation on a registered project establishes workspace trust. The
authorizer checks the saved canonical path again for each new prompt, including
on a warm process. The sandbox flag asks Google to sandbox the agent's terminal
tools. Project trust still matters because the agent controls its own workspace
behavior. Yuri advertises empty client capabilities, supplies an empty MCP list,
and declines unfamiliar reverse RPCs. Only explicit selections from live
`allow_once` and `reject_once` options can resolve permission requests. Each
request has a public ID bound to the exact pending request and Yuri session.
Agent stderr, raw RPC errors, raw tool data and authentication metadata are
discarded. Session snapshots require the same Host authentication as other
private APIs and use `private, no-store`. Body-bearing mutations require
`application/json`. Parser failures return bounded JSON error codes without
echoing submitted text.

## Model catalog and selection

`POST /models` accepts `{ directory }` and returns `{ catalog }`. A catalog
contains `{ currentModelId, models: [{ id, name }] }`. The current model ID is
nullable. A successful `session/new` without a usable model catalog returns
`{ catalog: null }`. Launch, authentication and protocol errors return HTTP
errors. The Host authorizes the workspace and shares concurrent probes of the
same canonical directory. A probe starts a temporary ACP session and closes its
connection. It also sends `session/close` when the CLI advertises that method.
It creates no Yuri history. The native CLI controls whether it retains an empty
native session.

`POST /sessions` accepts `{ directory, modelId? }`. An explicit model must
appear in the new session's ACP catalog. The Host uses `session/set_model` when
the requested model differs from the active model reported by the CLI. It
inserts the session, catalog, explicit choice and initial slash commands in one
write after ACP confirms the selection.

`PATCH /sessions/:id/model` accepts `{ modelId }` and returns the updated
catalog directly. It reauthorizes the saved workspace and uses a warm connection
or resumes the native session. When resume omits the catalog, the Host checks
the saved catalog and probes the directory if needed. Concurrent selection,
prompt, shell and delete operations on the same session receive 409 while
another operation holds the session owner. Selection does not create a turn.
The Host commits the catalog and choice together after ACP confirmation. A
failed selection preserves the committed choice and closes the connection so
a retry can reopen the native session. If the local commit fails after an ACP
switch, the Host attempts to restore the previous model when it is known.
Selecting the already active model on the same connection skips
`session/set_model`.

On reconnect, the Host uses a newly advertised catalog and retains the saved
catalog if the response omits it. An explicit saved choice is reapplied before
dispatch when ACP reports another model or omits the current model. If the
available catalog drops that choice, the next prompt fails with `invalid_model`
and the updated catalog lets the user select a replacement. A session without
an explicit choice uses the CLI's current default. Session snapshots expose
the catalog when available. A dispatched prompt records its model ID when ACP
reports or confirms it. Historical pages retain that ID and the turn timestamps.
Pre-existing rows without model metadata remain readable and gain catalog data
on a resume that reports it or a successful model selection.

## Durable sessions and live turns

The public session ID is a Host-generated `agy_` ID. The native ID is private and
stored with the canonical directory. `POST /sessions` returns a summary after
the agent creates the session and the Host commits the mapping. The initial title
comes from an agent title update when available, or starts as `Antigravity` and
uses the first prompt until the agent sends a title. `PATCH /sessions/:id`
records a local title, which takes precedence over later agent titles.
`DELETE /sessions/:id` removes the local summary and transcript and closes the
idle process. Deletion during an active turn returns 409. Native history stays
with Antigravity.

The prompt endpoint records the turn and acquires a per-session owner atomically
before dispatch. A repeated message ID and identical text return the original
acceptance. Reusing the ID for other text or sending another turn while a turn is
active returns 409. The same database can serve more than one Host process. The
active owner handles cancel and permission responses. A different process can
read committed transcript progress and the running phase, while the live
permissions and revision stream stay with the owning Host. On shutdown, the
owner closes the child before settling incomplete turns as interrupted. A later
latest snapshot, summary lookup, or list read can recover a turn whose owner has
exited. A crashed process may lose the most recent unflushed deltas. Accepted
prompts are never replayed automatically.

The next explicit prompt uses an existing connection or resumes the saved native
session. ACP v1 `session/resume` takes priority when advertised. `session/load`
provides compatibility for agents that advertise only `loadSession`. Transcript
updates delivered during restore are ignored because the Host already stores its
own transcript. Resume errors preserve earlier turns and add a failed turn with a
stable error code. Missing capabilities and unavailable native sessions have
distinct codes. `session/cancel` sends a notification and cancels pending
permissions. Final output is accepted until the original `session/prompt`
returns. A missing acknowledgement after five seconds closes the connection and
sets `cancel_timeout`. Protocol or transport failure interrupts the turn. A
terminal ACP result exposes `stopReason`. `cancelled` becomes a cancelled turn,
while `end_turn`, `refusal`, `max_tokens` and `max_turn_requests` are completed
turns with the corresponding reason. ACP discards a refused turn from its next
prompt context. Yuri retains the locally displayed turn.

ACP `available_commands_update` replaces the stored per-session slash catalog.
This catalog survives an idle-process eviction or Host restart and updates when
the native session reconnects. Agent slash commands use the text prompt. Yuri's
`/new` creates a fresh session through the standard create route. The verified
`agy` 1.5.20 does not advertise or accept `session/fork` over ACP.

Prompt text can contain up to eight relative `@path` file references. Quoted
references support spaces. The Host checks the resolved physical path against
the registered session directory and sends valid files as ACP `resource_link`
blocks without reading their contents. The text is also preserved in full.

`POST /sessions/:id/shell` accepts `{ messageId, command }` for a direct user
command. The same per-session owner and receipt transaction cover both shell
and prompt turns. A retry must match the original text and turn mode. The
Host reauthorizes the saved workspace before launching the command. The child
uses the workspace terminal's shell precedence and environment, with the
registered directory as cwd. It runs without a PTY or interactive stdin, under
the Host user. This is the user's terminal capability. The ACP sandbox and
agent permissions apply to agent tool calls. Shell turns do not change the
native session binding or title and are not sent to the model.

Output combines stdout and stderr as plain text up to the first 64 KiB. The
snapshot and history include output, truncation and the exit code or signal.
The shared cancel route terminates the process group on Unix and uses Windows
process-tree termination. Host shutdown interrupts live shell turns and saves
the output already captured. Shell receipts, like prompt receipts, are never
replayed automatically.

## Reads and invalidation

`GET /sessions/:id` reads the latest committed turn page with live phase and
permissions. A `before` cursor belongs to that session. Older pages read
committed rows in chronological order without starting, resuming or cancelling
a process. Each turn includes a durable sequence so clients can merge disjoint
history windows. Pages return at most 12 turns and keep the newest eligible turn even
when it exceeds the page's byte budget. ACP frames, transcript blocks, tool
content and prompt size are bounded. Text/thought chunks coalesce, tool updates
replace content for the same tool call, and supported text/diff content uses
explicit fields. Streaming commits are batched to at most four updates per
second during uninterrupted streaming. Settlement and permission requests flush
pending output promptly. The Host allows eight ACP connections and eight
direct shell runs at a time. It evicts idle ACP processes when it needs a slot
and closes idle connections after two minutes.

`listSummaries()` returns the newest 21 rows per directory for a 20-row index
head and a lookahead. `getSummary(id)` reads any local summary by exact ID.
`GET /sessions?directory=…&cursor=…` and `listDirectorySummaries(directory, cursor)`
use a directory-bound opaque cursor, ordered by `updated` then ID descending,
and return 20 rows with a `nextCursor` when more exist. The index can derive a
cursor from the last displayed summary with `antigravitySummaryCursor(summary)`.
`getIndexRevision()` increments on the same transitions as `onIndexChanged()`.
The index callback fires for membership, title, and entering or leaving a busy
turn. `onSessionChanged({ sessionId })` emits a revision tip for committed
snapshot changes through the existing Host event transport. Authenticated GET
provides the authoritative snapshot after a tip or reconnect.

## Validation

`runtime.test.js` exercises the HTTP routes, persistence and a real child process
running `fixtures/agy.mjs`. On Unix, set `YURI_ANTIGRAVITY_BINARY` to that fixture's
absolute path to test the Host UI. The fixture returns a text echo for ordinary
prompts and advertises `Fixture Fast` (the default), `Fixture Pro`, `/compact`
and `/fixture-help`. `/fixture-help` and the plain prompt `fixture model` report
the actual model in the fixture process. `fixture permissions` produces two
permission requests plus tool/diff updates. `fixture cancel` leaves a permission
pending until the turn is stopped. The fixture covers selection rejection,
shutdown during a pending selection, and old or changed catalogs after resume.
The official macOS `agy` 1.5.20 advertised both load and resume
(`sessionCapabilities.resume: {}`) and accepted `session/set_model` in a prior
probe. `session/set_model` is an Antigravity compatibility path for the legacy
ACP model API.
