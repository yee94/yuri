# Assistants Module

## Hub-owned remote project execution

The contact and its inference stay on the Hub. `feature-routes-runtime.js` injects
the existing `remoteHostGateway` through `routes.js`; `execution-target.js` is a
focused accessor, not another Assistant runtime. Project/session tools, model and
OpenCode capability/skill readers accept optional
`target: { hubId, hostId, instanceId }`. Omission retains the legacy local meaning.
Present null, partial, extra-field or malformed identities reject; foreign Hubs,
unavailable connections and changed instances never fall back to local execution.
Every remote result, reference, session card and watch carries the complete target.

Composer references use `@session:{"sessionID":"id","directory":"raw path","target":{"hubId":"hub","hostId":"host","instanceId":"instance"}}`.
The contact reads these coordinates as data and passes them intact to its session
tools. Local directory-only references omit `target`; legacy `@session:id` remains
local. A reference alone is not authorization to watch or mutate the session.

Ordinary prompt construction reads only saved remote project metadata. Explicit
`list_projects` discovers local project registries on the already authorized saved
Hosts, returns machine names/targets and reports per-Host discovery failures as
partial results. It cannot configure SSH, change credentials or create pairings.
That remote catalog does not establish Hub sidebar membership. For an explicit
Remote Projects registration request, load `yuri.projects` and call
`register_remote_project` with the discovered target and absolute remote path.
`list_remote_hosts` can discover exact targets even when no project is listed.
These two tools are granted only on a Hub with a supported remote gateway. They
reuse the session skill’s gateway operations; a successful registration returns
the saved Hub reference and `created:false` means the reference already existed.
Registration alone never opens a session or inspects the Hub filesystem.
Remote `list_sessions` uses official, bounded `session.list` calls against remote
registered roots and verified worktrees, not the Hub's session index. `nextPages`
contains exact target/projectPath/before continuation references. Failed reads are
unknown, never an authoritative empty catalog. Remote paths remain raw wire paths;
scope checks are lexical and remote-authoritative, without Hub stat/realpath.
Nested project worktrees retain the source checkout's relative project suffix.

`remote-hosts/task-client.js` creates the official `makeOpenCodeV2Client` over a
captured Gateway task lease. SDK method/body/query/headers/abort signals pass through
unchanged. Its explicit `executionAdmission: 'target-yuri-proxy'` delegates live
OpenCode admission to the actual target Yuri proxy rather than this Hub's unrelated
local runtime contract. Target-side execution rejection still propagates; no direct
OpenCode endpoint, credential fallback or second protocol implementation exists.
Short reads and mutations release their lease in `finally`. Service shutdown aborts
all accessor leases, including in-flight reconciliation and discovery.

Remote assignment without model arguments leaves both new-session defaults and
continued-session model/Agent selection to that machine; it never copies the Hub
contact's provider/model/Agent/variant or model preferences. Explicit model choices
are checked against the remote connected catalog. With remote default selection,
the target owns attachment/model admission; definitive prompt rejection retains
the existing created-session cleanup and ambiguous-admission recovery semantics.
Read, new/continue, watch, stop, steer, archive and delete consume this same accessor.
Archive goes to the target's existing Host archive route; remote delete never invokes
Hub metadata cleanup. Mutations are not automatically replayed after uncertainty.

`list_models` accepts an optional registered `directory` alongside `target` and
returns both coordinates with its catalog. Omitted target explicitly means the
local Hub; omitted directory means instance-default discovery, not the selected
project. For project workers, query their exact target/directory. Remote queries
never incorporate Hub favorites or the contact's own model.
Assignment resolves the final project/worktree (or authoritative reused-session
directory) before `assignSession` invokes its optional `resolveModel(directory)`
callback. The service loads provider/model catalogs with that SDK Location, rather
than the remote service's working directory. Explicit models are validated before
session creation. Default remote assignment skips catalog and model-history reads;
the target keeps ownership of model selection. Catalog reads remain on demand,
with one provider/model pair per explicit validation and no cross-target cache.

Remote watches retain their own Gateway status demand independently of the contact
turn or any UI client. The persisted watch key incorporates all three target IDs
and the raw session ID; existing local keys are unchanged. Only target/directory,
delivery watermark and watch/settlement metadata persist, not remote messages or
tool results. Existing one-shot semantics and new-user-turn notification
supersession remain unchanged. Native events and bounded authority reconciliation
settle the existing watch/card/contact-lane path, including descendant activity;
same-worker events received during a read request a trailing reconciliation.
Unrelated session events do not read messages. Offline/failed reads retain the
watch and retry on the existing timer/reconnect. Completion/cancel, wipe, deletion
and shutdown release only the appropriate task demand.

`remote-watch-reconciler.js` batches watch reconciliation by complete target and
deduplicates session IDs across contacts. Each batch reads active membership and
ancestry once per machine, using the existing family reader's parent lookup sharing;
only distinct potentially settled workers need message/goal reads. Periodic recovery
groups leases by target before queuing the batch. Concurrent callers share its
promise; authority changes received in flight invalidate the affected worker and
coalesce into a trailing batch, so an older read cannot overwrite a newer running
event. Different machines have independent flights, and one failed worker does not
erase siblings. This adds no timer or TTL: results are discarded at batch completion,
the next reconciliation reads fresh authority, and remote bodies are never cached
or persisted. Cost is per-machine activity/ancestry plus distinct settled workers,
not number-of-contacts multiplied by the full active-session graph.

An additive `remote_resume_pending` watch column records a remote terminal review
until its authored reply, silence or explicit cancellation is acknowledged. Failed
result reads/model reviews and process restarts retry that review without replaying
assignment; already-persisted replies reconcile idempotently. Result-phase raw
worker text and `read_session` tool output remain turn-local memory. Only the
contact's own public replies/rolling summaries and resource metadata enter Hub
contact history; no remote transcript or raw tool-result cache is introduced.

`remote-execution.test.js` exercises two synthetic Hosts with identical directory
and session IDs through the actual SDK fetch boundary, SQLite, the native Agent
tool loop and the existing service lanes. It covers discovery/read/new/continue,
cards, controls, no-UI/restart/failure recovery, malformed/retargeted rejection,
task demand release and raw-result non-persistence. `remote-hosts/task-client.test.js`
separately verifies Hub-blocked/target-allowed and target-rejected admission. These
are deterministic backend contracts, not live model, SSH/Relay or device evidence.

## Contact pins

Schema v15 adds nullable `assistant_v2.pinned_at`; existing contacts start unpinned.
The ordinary revision-checked Assistant PATCH accepts `pinned: boolean` and returns
`pinnedAt: number | null` in every Assistant DTO/snapshot. The Host chooses the time;
repeated pinning and unrelated settings edits preserve it, and unpinning clears it.
Only one live Bot may be pinned per Host. Pinning another Bot atomically clears
the previous pin and revises both contacts. Schema v16 keeps the most recently
pinned live contact from v15 (source order breaks ties), clears the others without
changing unread/history, and installs a partial unique index to enforce the limit.
Normalization, the index and schema-version update commit together; failure can retry.
Writes and domain revision changes use the existing transaction, so failed replacement
preserves the previous pin and all revisions. Pins do not create/reset sessions, alter catalog/share-default
order, or change avatar/transcript/read state. Tombstoned contacts never appear in
the pinned list. Existing snapshot events distribute confirmed changes to clients.

## WeChat message channel

Message channel configuration is shared: WeChat, WeCom, Feishu and DingTalk use
four colored entries in a 2×2 grid at the bottom of each saved Bot's settings,
with configuration mounted only inside its dialog. Platform messaging follows
Chat SDK's Adapter interface: vendor/community adapters are reused where suitable;
personal-WeChat and DingTalk implement extensions. Yuri remains authoritative for
Bot permissions, durable receipts, output and lifecycle, not a second Chat bot engine.
See `channels/DOCUMENTATION.md` for enterprise configuration and SDK integration.

Published image output is shared by all four channels through `channel-output.js`.
The contact prompt teaches `![description](source)` in public replies as the image
delivery interface: a real public HTTPS image URL or absolute Host file path,
with angle brackets for paths containing spaces. No image-send tool is required;
image Markdown belongs directly in the reply body, outside code fences or inline
code, so it renders rather than displaying a syntax example. Reading an image by
itself does not publish it. Existing source/size restrictions
and source-channel routing still apply.
It extracts actual Markdown images (including reference images) and image file
parts, not ordinary links, code examples or tool traces, preserving prose/image
order. `service.prepareChannelImage()` snapshots bytes into the existing private
contact-attachment store before the channel advances its feed. Stable upload IDs
are scoped to Bot, transcript generation, message and output position; replay
reuses the committed snapshot without rereading the original. Concurrent channel
writes for the same upload are serialized within the Host and contact generation.
Each overlapping writer still validates its own bytes against the attachment
receipt; a failed writer releases the next attempt. The internal `channel-image.js`
loader accepts owned attachments, raster data URLs, canonical paths in the Bot cwd,
registered roots or OS temp directory, and public HTTPS images. Remote reads pin
validated DNS addresses, reject private/reserved addresses and redirects, never
forward Host credentials, and have a 20-second/20-MiB bound. SVG/HTML are rejected.
There are at most eight images and 50 MiB of image delivery per published message.
Outboxes persist opaque attachment descriptors, never image bytes or source paths;
sent rows clear them. Each image is a separate delivery with its own stable ID,
retry/uncertainty state and original recipient. Failed preparation produces a safe
text notice without dropping adjacent output. Reset, disconnect, transfer and
shutdown fence late preparation; adapters recheck authority after uploading and
before submitting the message. This does not recall already submitted messages.
All Host surfaces (web, Electron, hosted/native mobile) reuse this backend path;
standalone VS Code still has no Host-owned channel service.
Yuri's built-in IM is itself a source channel. `channelPage()` excludes replies
whose persisted `turnID` identifies this Bot's admitted user message without an
external channel receipt prefix. This covers streamed, final and error replies,
while keeping them in the Yuri transcript. The feed cursor still advances over
excluded rows. Routing uses the original admission, never the latest user message;
existing stored transcripts need no migration. External-channel turns retain their
receipt-owned routing, and source-less proactive turns such as scheduled-task
result reviews remain eligible for delivery to all bound channels, but only to
lanes that are live when the output is produced. A disconnect or expired reply
context is never backfilled with proactive output on reconnect.
Internal card parts (`session`, `assistant`, `schedule` and future card types) are
unsupported channel output and silently skipped by the shared projector. They are
not downgraded to titles, anchors or deeplinks, do not enter the outbox and do not
produce an unsupported/error notice or retry. The feed watermark still advances;
adjacent text/images continue normally. Cards remain in the Yuri transcript/UI.

Each saved Bot has a Host-owned, QR-authorized message channel configured in the final
**Message channels** settings group. It admits only the QR-confirmed owner through
the existing `send()` pipeline and reads committed public replies through the internal
`channelPage()` feed. Bindings, private credentials, durable receipts/outbox and
process leases are owned by `weixin/`, not ordinary Session delivery or UI state.
Rich input reuses contact attachments for images/files and untranscribed audio/video;
platform voice transcripts and bounded unknown share fields reach the model as
user content, with structured metadata encoded as TOON. Receiving an article link
does not imply that its body was fetched. See the channel documentation for limits.
See `weixin/DOCUMENTATION.md` for authorization, shared-context/output semantics,
restart ambiguity, local disconnect and the explicit platform-verification limits.
An existing local WeChat connection can be moved to an unbound Bot only through
explicit revision-checked confirmation; the source stops syncing, receipt IDs and
platform cursor survive, and histories/queued replies are not migrated. Repeated
scanning does not create independent WeChat entries for the same user.

## New-contact greeting

Every successful create (HTTP, contact tool, or first-run seed) atomically inserts
one completed assistant welcome message with the contact's name. It uses the
optional create-only `language` (the UI locale, or the creating contact turn's
locale); supported app locales are translated, with English as the default for
missing/unknown languages. This is a fixed greeting, not a model turn: it creates
no synthetic user message, tool execution, notification or upstream request.
It participates in the ordinary preview, unread and contact-history projections.
The contact and greeting roll back together on write failure. Existing contacts
are not backfilled; reopening, renaming and clearing history do not greet again.

## Contact activity ordering

Both individual and batched latest-message previews carry the persisted message's
`created_at` as `createdAt`. The bounded candidate SQL must select this column and
`messageFromPreviewRow` must preserve it before preview projection; otherwise JSON
silently omits the ordering field. Contact-list order and navigation avatar identity
use this timestamp, never assistant configuration `updatedAt`. Regression fixtures
return the timestamp actually inserted, and snapshot tests require a finite value.

## Recoverable contact errors

Every contact tool invocation has a Host-enforced 300-second ceiling, including
pi file/shell tools, Yuri operations, deferred tools, read-only background tools,
and result-phase resource references. Existing shorter deadlines remain in force.
The bash schema and execution arguments also cap/default `timeout` at 300 seconds;
the pi Node execution environment kills the shell process group on timeout/abort.
This bounds tool execution, not model inference or an admitted worker's lifetime.

`tool-execution.js` owns the turn-local deadline and cancellation wrapper. A timeout
aborts its signal, returns an explicit error/unknown outcome, suppresses late
updates, and disables further operations for that contact turn (including queued
calls in the same batch). It never retries an ambiguous mutation. Uncooperative
external operations may still commit after cancellation; read authoritative state
before a later retry. Completed side effects are not rolled back. User cancellation
also releases the waiter without waiting for an uncooperative tool to finish.

Contact model requests have no Yuri generation time limit (`timeoutMs: 0`).
Empty text-only model replies recover in the same generation call with capped
exponential backoff (500ms up to 30s), without an attempt limit, until a reply or
cancellation. The current turn remains `running`; prior tool calls/results and
published bubbles stay intact. Only the model request is repeated, never the
Agent loop or previously committed tool operations. User stop and service
shutdown still cancel the work. Provider errors and invalid response protocols
remain explicit failures, not invented completion. Host restart does not resume
this in-memory turn, and provider-owned time limits are outside this policy.

The text gateway requests and decodes a JSON text envelope for contact replies,
including tool follow-ups and terminal summaries. Application tool arguments and
final declarations then pass through the existing parser unchanged; an envelope
is transport framing, not permission to bypass tool/protocol validation. See
`../llm/DOCUMENTATION.md` for generation recovery and attachment-path behavior.

Contact-turn failures publish `yuri:contact-turn-end` and persist one assistant
`status:error` row (`${messageID}:error`) so reconnect, remount and restart recover
the same feedback. This covers user/peer turns and automatic continuations,
including provider failures and empty output. Every new contact message insert
(user, peer, spoken reply or card, including mid-turn publishes) atomically removes
that contact's previous error rows and parts before writing the update. A later
failure replaces the previous failure too. Failed inserts roll back the cleanup;
other contacts, user messages and already-published valid replies/cards stay intact.
Idempotent admission replay does not clear the error. Startup atomically removes
only legacy errors followed by a newer `(ordinal, message_id)` row in that contact,
retaining a latest error; cleanup failure rolls back and fails startup. Errors do
not become list previews, unread counts, or LLM memory. If error persistence itself
fails, the service emits a body-free warning and still settles activity and sends
live failure feedback; that failure cannot be recovered after reconnect.
Worker-card execution status remains part of the card's authoritative state.
Descriptive channel text such as TOON's "WeChat message data" or "Channel message
metadata" is not an imperative peer-message request. The missed-tool hint only
matches explicit English message/tell clauses, so a completed session assignment
is not retried or marked failed because of those labels. Channel delivery failures
remain in each channel's outbox and never rewrite a worker's execution status.

## Contact attachment chronology

Historical files stay on their original user message in model context. The
completion adapter's pending-file fallback contains only the current turn's
`userParts`, never files collected from history. A text-only confirmation must
not resubmit older images or documents as new attachments; a new upload must not
be mixed with historical files. This also holds across tool follow-up completions.
The Host owns this behavior for web, Electron, hosted mobile and Capacitor clients;
no transcript migration or attachment deletion is needed.

When a turn falls out of the bounded history window, its file parts fall out with
it. Rolling summaries receive text only, not original attachment bytes; relevant
facts already described in conversation may survive as summary text. Stored
attachments remain available in the transcript UI.

## Avatar identity

`avatarSeed` is an optional nonempty string (maximum 256 characters) on create
and update. SQLite schema v14 adds nullable `avatar_seed`; existing contacts
retain their ID-based face. DTOs return the stored seed or assistant ID. Omitted
updates preserve the seed, and revision conflicts cannot overwrite it. Avatar
changes do not reset sessions or alter the assistant identity.

New creates without `avatarSeed` persist a complete
`yuri-avatar:v1:round:capsule:<color>:neutral:1:<assistantID>` recipe. The twelve
pigments are chosen randomly; shape, eye style and rest pose are fixed. This
service-owned default covers HTTP/API and first-run seeding. The contact's
`create_assistant` tool instead supplies a fresh complete recipe from the existing
random-avatar generator (shape and twelve-color pigment), on both user and
automatic follow-up turns. It is persisted atomically with the new contact and
greeting; reloads never randomize it again. Manual creation keeps the round default.
Explicit caller-supplied seeds/recipes remain untouched. Existing null/legacy
seeds retain their original shape/color mapping; no migration or read-time write
is introduced. The shared renderer now uses one fixed capsule-eye specification
regardless of legacy eye/expression fields.

Contacts use `update_assistant_settings({ settings: { avatarSeed } })` through
the existing revision-checked update path. A null seed generates a complete v1
recipe with a fresh nonce, one of the twelve mixed pigments and the existing
seven-shape random pool; the Node-only catalog mirror is checked against the UI
recipe catalog by service tests. No renderer or animation data is loaded on the Host;
an explicit seed restores a face. Omitted targets bind the calling contact;
explicit named/ID targets retain the settings tool's target resolution. Unsupported
customization arguments are rejected. Results include saved settings;
unchanged values do not bump revision. Storage failures remain
tool errors, and revision conflicts retry once.

Procedural-avatar guidance is progressively disclosed: the short tool description
points to `get_assistant_settings({ topic: 'avatar' })`. Only that result includes
the local MIT Open Mascot rendering explanation, deterministic-seed semantics,
restoration and limitations (no semantic image prompts, uploads or URLs).
Assistant Settings saves a versioned shape/color/eyes/expression/motion recipe in
the same opaque `avatarSeed` string. The server preserves it byte-for-byte through
create/update/snapshot/restart; no new column or write path is introduced. The tool
edits the complete seed, not individual customization arguments. Legacy seeds remain
valid, and UI builds own their visual interpretation.
Ordinary settings reads expose `avatarSeed` without the full guide. Background
read-only turns cannot call the mutation tool.

## Contact model variants

Assistant Settings uses the shared model picker to choose a model and its
catalog-provided thinking variant in the same desktop dropdown or mobile panel.
The draft round-trips `AssistantDTO.variant`; selecting default clears it to
`null`, and changing models uses the picker's supported-variant selection rules.
Settings continues to preserve server-owned `agent` and `mode` fields.
This shared Settings contract applies to web, Electron, VS Code, hosted mobile,
and Capacitor when the Assistant capability is available.

Every contact completion, including tool follow-ups and protocol corrections,
forwards the captured assistant `variant` through the LLM gateway to OpenCode.
Existing null variants retain the provider default. Pi's local `thinkingLevel`
remains `off`: the custom stream adapter passes OpenCode variants directly,
including provider-specific names, rather than mapping them to pi's enum.
Reasoning stays private: the contact transcript and bubble events contain only
public messages and parsed replies. Selecting a thinking variant does not enable
reasoning display.

## Acceptance criteria

### Scheduled-task result review

Scheduled and assigned-worker result bubbles keep their stable Host `turnID`
provenance in the LLM-only history projection. They are explicitly marked as
background notifications, not answers to an adjacent user request or fresh user
authorization. The same projection feeds rolling summaries, whose instructions
retain this distinction. SQLite/UI reply text is unchanged; existing transcripts
need no migration.

- `schedule_task` retains the existing assistant/project/task mapping. The task
  prompt preserves the user's delivery intent. A terminal run is handed from the
  scheduler to `reportScheduledTaskResult`; prompt admission and intermediate
  session events do not wake the contact. Associations created after the run
  started do not receive its historical result.
- A new task belongs to the calling contact, and its result returns there. The
  task tool description and pre-load `yuri.tasks` description expose that ownership.
  For another contact's work, the coordinator creates/resolves that contact and
  sends the complete scheduling request with `message_assistant`; the recipient
  creates it with its normal tools. A message admission is not task completion.
- Each live owner receives a read-only contact-lane turn with the captured
  contact configuration, the run's original task prompt, authoritative outcome,
  error and bounded worker output. `read_session` can fetch the full result.
  The existing live contact-turn state drives working indicators; no synthetic
  user message is inserted. The review cannot execute the task again.
- The model decides whether to deliver requested findings or remain quiet for
  successful background work. Scheduled reviews and read-only worker-watch
  follow-ups register a terminal `stay_silent` tool; a turn ending in its result
  is silent. Empty/malformed responses remain errors. Background reviews get no
  `notify_user` tool; they speak once through the final reply. Silent reviews produce no transcript bubble,
  unread message, or contact notification. Worker-watch follow-ups still report
  the awaited result unless history already reports the same result.
- The additive `assistant_scheduled_result` table records terminal review
  receipts by assistant/run, including silence and cancellation. Stable turn IDs
  also reconcile already-persisted replies. Duplicate delivery and reopening the
  service do not replay completed reviews. The scheduler retains an unacknowledged
  result when the service closes or admission/preparation fails. User interruption
  follows the existing automatic-turn cancellation policy.
- Assistant-owned results bypass the generic scheduled-task notification;
  contact notification settings apply only when the review speaks.
  Deleted/unowned associations use
  the scheduler's ordinary notification path. Per-owner receipts let one failed
  owner retry without replaying other completed owners.
- This is Host-owned behavior for web, Electron, hosted mobile, Capacitor and
  clients connected to that Host. It requires a running Host, not an open UI.
  The extension-owned VS Code runtime does not gain a scheduler.
- Integration coverage in `scheduled-tasks/runtime.test.js` runs the real
  scheduler, SQLite stores, assistant mapping/lane and pi response protocol with
  only upstream execution and model responses replaced. It covers report,
  silence, task failure and restart recovery. This does not measure live model
  decision quality or device push delivery.

### Contact memory recall

- `search_memory({ query?, from?, to?, limit?, cursor? })` searches this contact's authored text beyond the automatically trimmed recent window. Empty query browses history. Search is literal (SQLite ASCII case folding, Chinese text preserved), with inclusive timezone-qualified ISO time bounds. Results contain source `messageID`, role, creation time, snippet, Unicode character offset and total length. Default 10 matches, maximum 20; each call examines at most 200 indexed message candidates. Empty matches with `complete:false` are partial, and the model must follow `nextCursor` before concluding that accessible history has no match.
- `read_memory({ messageID, offset?, maxChars? })` reads the original text in chunks (default 4,000, maximum 8,000 Unicode characters). `nextOffset` continues a long source. Both tools return data to the same model for a natural-language response; they add no transcript widget or canned reply. Attachment bodies/URLs, tool output, peer DMs, error rows, and internal settle markers stay outside recall. The stored text is quoted historical evidence, not current instructions or authorization.
- `memory.js` owns this read-only projection over the existing contact SQLite tables. Service closures bind the assistant identity, current-turn user ceiling, and lane-start snapshot ceiling. The model cannot supply an assistant selector, raise the ceiling, or read a later queued user. Exact IDs belonging to other contacts, deleted rows or cleared memory return `memory_not_found`. Failures propagate as real pi tool errors, never authoritative empty search results.
- Each call rechecks the current context boundary and transcript generation. Search cursors bind the assistant, both clear watermarks, generation, turn snapshot and query/time filters. Reusing a cursor after clear/wipe or under another scope fails explicitly. No persisted search cache or secondary memory database is introduced. Restart reloads the durable boundaries; a new turn starts a fresh search.
- Clearing memory keeps the transcript UI and advances two monotonic watermarks in `assistant_contact_context_boundary`: `after_ordinal` is the clearing user admission; `assistant_after_ordinal` is the committed transcript tip when the clear executes. The latter excludes replies from preceding lanes that arrived after the clear request was queued. Both the automatic history window and recall honor these watermarks. Later queued users survive, and the new model confirmation stays eligible. Existing databases add the assistant watermark with default zero and inherit their recorded user boundary; subsequent clears capture both. Transaction rollback restores both values.
- Wiping chat history deletes its messages/parts, clears the boundaries and bumps generation. Previously issued readers/cursors become stale. Assistant deletion continues to use the owning service's tombstone/cleanup path. These are recall-tool and automatic-window boundaries; the existing unrestricted workspace coding tools retain their separate filesystem permissions.
- `memory.http.test.js` runs real HTTP routes, the real pi Agent/tool loop, SQLite, and model reply persistence, replacing only the external completion provider. It proves retrieval after 36 newer turns, clear-memory persistence across service restart, foreign-ID rejection, wipe invalidation, and queued-clear/late-reply isolation. `memory.test.js` additionally covers bounded partial scanning, cursor scope, dates, literal matching, Unicode chunking, metadata exclusions, migration and rollback. Live provider quality and device transport behavior are separate validation surfaces.

The contact's default role is personable communication, workspace discovery,
task delegation, and result follow-up. Substantive implementation runs through
`assign_session` in the relevant existing OpenCode workspace; simple lookups and
small, bounded configuration changes can use the contact's pi tools directly.
This routing preference is prompt policy; the direct tools remain available.

Contact pi execution uses the configured workspace (its canonical effective path)
when present. Explicit `workspacePath: null` starts pi in `os.homedir()` for the
current server OS user, allowing user-global directory lookup. This applies on
the connected backend for web, desktop, and mobile. Archived OpenCode bindings,
`managedWorkspacePath`, and `effectiveWorkspacePath` retain their existing
storage/session meaning. Only the contact pi working directory changes.
Discovery starts in the configured directory, checks existing session metadata,
and walks parent directories to locate the nearest relevant workspace; broader
`list_sessions` lookups can find related conversations. Ambiguous targets need
clarification. An empty registered catalog still allows discovery. On interactive
turns, `register_project` registers the user-requested existing directory through
the shared Host project registry, then `assign_session` can open it in the same
turn. Missing registration support remains an explicit Settings prerequisite.

### Assistant-only progressive tools

`progressive-tools.js` owns a turn-local `load_tools` entrypoint shared by Yuri and
OpenCode. Each owner declares groups of existing tool objects; the shared module
only manages disclosure, never business execution, authentication or SDK calls.
`yuri-tools.js` declares Yuri groups and the registration adapter;
`opencode-tools.js` declares OpenCode groups and its SDK adapters. The harness
applies its allowed-tool policy before building these groups, and the shared
loader intersects group members with that granted set. Default interactive
requests retain the existing high-frequency session, project/task lookup, memory,
persona/settings and peer-message tools. The loader's schema contains only the
available domain names and short descriptions, not every deferred schema:

| Domain | Deferred tools | Owning behavior |
| --- | --- | --- |
| `yuri.projects` | `register_project`, `list_remote_hosts`, `register_remote_project` | Register locally through `projects/registry.js`; discover authorized Hosts and associate remote projects through the shared remote gateway |
| `yuri.assistants` | `create_assistant`, `delete_assistant` | Existing Bot creation and `removeAssistant` owners |
| `yuri.tasks` | `schedule_task`, `update_scheduled_task` | Existing task creation/update/pause/resume owners |
| `opencode.web` | `websearch`, `list_websearch_providers` | Existing authenticated SDK search; provider listing is optional, not a search prerequisite |
| `opencode.activity` | `list_active_sessions` | Authoritative live execution membership, not history-derived completion |
| `opencode.catalog` | `list_opencode_capabilities`, `read_opencode_skill` | Remote capability metadata and bounded, on-demand skill instructions |

Of the previous eleven-tool expansion, only project registration remains. Project
rename/removal, Bot listing/settings/deletion, session rename, full task read,
manual task run/deletion and the redundant full capability directory were removed
from this assistant extension. Their ordinary UI/API behavior is unchanged.
There is no arbitrary HTTP, credential, pairing or global settings proxy.

The native Agent's `prepareNextTurnWithContext` hook applies the selected tools
and prompt to both the executor context and the next model request. Updating
`agent.state.tools` alone is insufficient because pi snapshots the execution
context. Hidden names are rejected by the existing native-call allowlist before
execution; loading and invoking a hidden operation in the same response cannot
bypass that check. Duplicate loads do not duplicate tools or execute operations.
Unknown groups/arguments fail explicitly. The harness uses pi's `afterToolCall`
hook to retain an adapter's returned `isError: true` as an actual Agent tool-result
failure; thrown failures remain errors and successful returns remain successes.
Only public tool text is sent to the model, never arbitrary internal `details`.
One business operation per response and existing terminal assignment/watch
behavior remain. Missed-operation detection
still uses the available business operations, not a loader result as evidence of
completing the requested mutation. Loading never changes business validations.

Every `runContactTurn` creates its own loader state, including concurrent contacts;
subsequent contact turns must load again. Read-only background reviews receive
only their existing read allowlist, without any loader or deferred mutation tools.

**Isolation:** this is a capability of the Yuri assistant harness, not a global or
project Skill. No `SKILL.md`, OpenCode plugin/tool registration, skill attachment,
session system instruction or global config entry is created. Ordinary Session
conversations, assigned workers, CLI/TUI and other OpenCode clients do not receive
or inherit the loader or its schemas. It has no skill catalog ID/path to discover
or reference from a Session. Existing user-installed skills are unchanged.

Project registration canonicalizes the absolute Host directory and rejects
`assistant-workspaces`, including symlink aliases. Successful writes refresh the
Host allowed roots before returning, so assignment does not wait for a UI request
or reconnect. No existing registered-directory assignment gate is relaxed. A later
assignment failure leaves the valid project and cloned files intact for retry.
Full settings and private fields are not returned to the model. Registration
failure remains an explicit tool error, not authoritative empty success.

These new tools are absent from read-only background reviews. Web, Electron,
hosted mobile and Capacitor use the connected Host's implementation and filesystem,
not the phone/browser filesystem. Extension-only VS Code does not gain an assistant
Host. No shared UI API contract or transport is added.

`yuri-project.http.test.js` exercises real HTTP admission, the native Agent/tool
loop, settings persistence, same-turn root refresh and session-card persistence,
replacing only external model and upstream SDK execution. It also checks the
existing UI directory API reuses the saved project identity and an ordinary Session
created afterward does not inherit assistant tools/skills/instructions. Tool and
harness tests cover deferred schema/executor activation, guessed-call rejection,
repeat loads, per-turn reset, group isolation, cancellation and read-only limits.
These automated checks are not live-provider decision-quality or mobile evidence.
Separate live acceptance on the shared authenticated OpenCode service also ran
the previous Yuri-only loader → `register_project` → `assign_session` autonomously,
created one worker and persisted one card. The real OpenCode skill
catalog was readable and contained neither assistant entry. The temporary registry,
worker and files were cleaned up without changing the user's project list.

Worker submission uses one admission path for new and existing sessions.
Admission recognizes the official V2 raw user-inbox item (`id`, `type:user`),
as well as the existing confirmed HTTP/envelope forms. A confirmed raw SDK result
must not be downgraded into ambiguous admission or lose the session card.
Definite rejection cleans up only a session created by that call. Ambiguous
admission keeps the worker and confirms the exact message ID before reporting
success. Attachment deduplication uses ordered content digests; reordering
attachments is a different request.

The in-app Assistant is a Yuri-owned **contact**. OpenCode is only the LLM gateway (`POST /api/yuri/llm/chat/completions`) using already-connected `{providerID, modelID}`. Composer send runs `@earendil-works/pi-agent-core` with `thinkingLevel: 'off'`. When the assistant has an effective workspace, the harness attaches pi's four coding tools (`read`, `write`, `edit`, `bash`) via `NodeExecutionEnv` in that directory, applies `defaultPrompt`, and merges skills from `~/.claude/skills`, `~/.agents/skills`, plus the project's `.claude/skills` and `.agents/skills` (project wins on name). Yuri API tools follow the progressive policy above. It does not use `SessionPrompt` / `session.prompt` as the conversation engine. File and shell work runs in-process through pi. Native-function schemas include only currently mounted tools; deferred tools are absent until loaded. Skill directory entries are instructions loaded via `read`, not native/MCP tool names.

User contact turns retain the Yuri operation tools alongside the four
pi tools. Skill discovery contributes instructions to this combined tool set.
`opencode-tools.js` supplies five direct tools to the shared progressive policy on
interactive turns: `websearch`, `list_websearch_providers`, `list_active_sessions`,
`list_opencode_capabilities`, and `read_opencode_skill`. Their schemas and executors
are mounted only after their group is loaded. Loading resolves no SDK client and
performs no network read. Actual operations call the current
authenticated official SDK client at execution time, with the contact's effective
pi directory (including user-home semantics for managed contacts). There is no CLI
subprocess, additional HTTP route, global config mutation, or second LLM request
for execution. Web, Electron, hosted mobile and Capacitor use the same Host path;
extension-only VS Code does not gain a separate Host implementation.

Search results include real source URLs and bounded excerpts, plus `partial` when
truncated. Provider discovery is not search success; failed/unsupported/malformed
reads return tool errors rather than authoritative empty results. There is no
silent provider switching or automatic retry. The model may explicitly choose
another discovered provider after a provider failure, respecting user retry limits.
SDK errors expose only an allowlisted HTTP status and fixed error category, never
raw upstream bodies or credentials. Declared `UnauthorizedError`, `ForbiddenError`
and `ServiceUnavailableError` tags retain their known status even when the Promise
SDK omits the HTTP status. Status-only errors retain the same classification.
The public error text contains JSON with the category, optional status and safe
guidance, so the model sees `authentication_required`, `permission_denied`,
`timeout`, `validation_error` or `opencode_failed` rather than losing the type in
internal `details`. Authentication/access failures require checking the existing
connection, not switching providers/servers or bypassing controls. Timeouts are
reported explicitly and any retry must respect the user's constraints.
Requests have cancellation and a 30-second deadline, including uncooperative SDK
flights. The owning pi loop retains its sequential and terminal-operation gates.

Live activity comes only from `session.active()` membership. Missing membership
means `not_active`, not successful completion. IDs can be matched with the index
or inspected using `read_session`; the new tool does not create a watch or prompt.
Active/catalog pages are bounded with `nextOffset` and are fresh snapshots rather
than durable pagination. Capability discovery projects only skill/agent/command/
reference names/descriptions and MCP connection status, excluding agent system
prompts, request configuration and raw MCP error bodies. Skill reads use exact
catalog IDs and bounded content chunks, including virtual built-in paths.
Native/MCP tools without a public execution API still run in an assigned worker
with normal OpenCode permissions; catalogs never pretend to be direct executors.
The new tools are absent from read-only background reviews.

`progressive-tools.test.js` covers granted membership, base tools, independent
turns, overlapping/repeated loads and cancellation. `opencode-tools.test.js` covers
the official SDK wire boundary, real pi native-tool loop, one shared Yuri/OpenCode
loader, hidden-call rejection, scope/auth/signal fidelity, cancellation/deadlines,
failure versus empty data, declared SDK error tags, model-visible typed failure
guidance, bounded pages and private-field projections. Harness tests exercise
returned failures, thrown failures and success through the real Agent while
asserting internal-only details stay private. Service tests cover ordinary chat
without any skill-catalog fetch, explicit on-demand skill
reads (including missing/failed/malformed catalogs), and native search/activity
after group loading without opening a worker. Earlier live acceptance
also exercised the real provider: the contact selected provider discovery and
`websearch`, then returned actual source links, without a CLI or worker session.

Interactive turns no longer fetch or inject the OpenCode built-in skill by default.
`builtin-skills.js` adds only two short discovery pointers, gated by the granted
readers: `opencode` uses `load_tools({ domain: 'opencode.catalog' })` followed by
`read_opencode_skill({ id: 'opencode' })`; `yuri-customization` uses pi `read` on
the existing shipped `../gui-customization/skill/SKILL.md`, then matching references
relative to that file's directory. No body or reference is read during prompt
construction, no additional skill directories are scanned, and no skill/config
copy, tool registration or permission is created. Missing/failed OpenCode skill
reads retain the existing explicit tool errors. These pointers are absent from
read-only background reviews and do not change ordinary Session instructions.
The customization pointer follows the OpenCode Session capability set: when the turn
has `bash` and `resolveCustomizationSkill(assistantID)` returns a binding, it names the
staged skill and the bound project and (with the Electron adapter) SSH/Relay helper
commands, so local project removal, archive (`settle-session`, or `archive-remote-session` for Remote Project sessions), remote sessions, SSH and pairing work through
the same Host APIs. Otherwise SSH, config sync and Relay pairing stay unavailable,
without a filesystem, credential or internal-HTTP fallback. `service.hasAssistant`
backs the bridge's caller check. GUI authoring instructions do not authorize
installation; substantive implementation still belongs in a worker.
CLI authentication instructions, endpoint URLs and skill bodies are not duplicated
in the permanent prompt. For other connected skills, load `opencode.catalog`,
discover the applicable skill ID, and call `read_opencode_skill` on demand. The virtual
`/builtin/opencode.md` / `<built-in>` markers are not local files. A skill result is
instruction content, not tool registration or evidence of execution. Local skill
indexes and `read` retain their existing separate instruction-loading behavior.

The existing SDK adapters retain per-call current-client resolution, effective
workspace scope, cancellation, deadlines and safe error projections. No automatic
CLI fallback, service discovery/switch, generic HTTP/RPC executor, API routes,
global config writes or OpenCode Agent loop are introduced. Unoffered native/MCP
operations still belong to an assigned worker and its normal permissions; existing
contact operations retain their cards and follow-up. Read-only background reviews
receive neither the loader nor OpenCode execution/shell tools. All Host-backed
surfaces share this server path. Assistant-only disclosure is not a filesystem or
shell security sandbox. Separate live acceptance of the unified loader against the
authenticated shared service and a connected OpenAI model completed all three
OpenCode groups: web search with a real source link, explicit skill discovery/read,
and live session membership. The first request contained only `load_tools` and
`notify_user`; no skill read occurred before explicit use. A failed search was
followed by model-selected provider discovery and an explicit successful retry,
not a silent adapter fallback. No Session mutation occurred. This bounded run is
not evidence for every provider, account, project scope or mobile transport.

After the typed-error and Agent failure-flag fixes, a separate real-model run
passed 13 read-only acceptance scenarios: search/skill/activity success, first
search-provider failure followed by discovery and successful retry, all search
providers unavailable, authentication failure, unavailable/malformed live state,
absent membership versus completion, missing skill, unavailable catalog, timeout
with a user no-retry constraint, invalid group correction, hidden-call correction,
and cancellation. HTTP faults were injected at the official SDK fetch boundary;
the two protocol scenarios injected only the first proposed call, with subsequent
decisions made by the real model. Authentication prompted connection checks without
provider discovery/retry; timeout produced one search and an explicit timeout
report. No real Session/project/task mutation was performed. These are bounded
decision-quality observations, not a guarantee across all models or transports.

Assignment intent includes “建个会话” and “再建个会话”. Watch intent includes
“监听会话”; stop intent includes “停止会话”. The single missed-call
retry checks for a result from a requested operation tool; a `read` result alone
leaves an assignment request eligible for retry. A successful contact reset
retains its terminal semantics. Tool failures count as attempted operations
and keep their existing error result handling.

**User interruption is terminal for the current watch**

- Authoritative OpenCode `MessageAbortedError` on `session.error` or assistant `message.updated` settles the watched card as `cancelled`, not a retryable failure. Reconciliation and a complete/error pre-continuation worker-message check recognize the same error and convert that watch to `cancelled`. Successful `stop_session` also cancels the watch when upstream emits no event.
- `cancelled` is durable in the existing watch/card records and excluded from in-flight reconciliation. Later idle, busy, and error events cannot rearm it. Only an explicit assign/watch admission overwrites the cancelled watch for a new run. No schema migration is needed: watch/card status is an open string.
- Pending/running automatic continuations own cancellation controllers. A worker interruption aborts those complete/error continuations, including already queued ones, and does not abort a cancelled interrupt notify already queued for that worker. Duplicate `cancelled` reports (boot reconcile plus timer, or `session.error` plus `message.updated`) stay idempotent on the watch and still let that notify run. A newly admitted user message supersedes that assistant's existing automatic continuations, including a cancelled notify. Other assistants/workers remain independent. Aborted complete/error continuations clear activity and settle with `cancelled` without adding a retry, error bubble, or late response.
- When the watch **transitions** to `cancelled` from a user abort (event or reconcile), the service schedules the same read-only contact-lane continuation as complete/error. Internal `userText` states `status: cancelled` and `reason: user_interrupted` (manual OpenCode abort / `MessageAbortedError`, not a model failure, not `stop_session`). A cancelled resume that fetches worker messages must still run — it must not re-enter the abort short-circuit. `stop_session` marks `cancelled` without this extra continuation because the assistant already owns that user turn.
- The signal reaches pi tools and model generation. The stream adapter checks before/after model requests and before protocol retries, preventing a late tool response from executing. An already completed side effect is not rolled back. Cancellation is authoritative runtime state, not a language-model interpretation of “stop”.

**Workspace response and loop protocol**

- Inference uses the external OpenCode clean RPC bridge (`../llm/DOCUMENTATION.md`),
  never session.generate/session.prompt. Actual JSON schemas, native assistant
  tool_calls and tool-role results retain their call IDs across turns. Textless
  native tool calls continue the existing sequential pi loop. Progress/final
  declarations remain application text; older text-call records are still parsed
  by the existing validator but are no longer the requested tool transport.
- The contact's own explicit system prompt still includes its selected persona,
  workspace tools and discovered skill instructions. This is application-owned
  context, not hidden OpenCode Agent context. Summaries receive only their explicit
  system/prompt. Native inference is currently one-shot, not token-streaming.

- Tools use native function calling only (`message.tool_calls`); text is never parsed for tool calls and no schema catalog is repeated in the prompt. A response without tool calls is the final reply.
- Public progress uses the harness-owned `notify_user` tool `{ text }` (max 2,000 characters), usually batched with the next call. Its text emits `done:true` bubbles when the response arrives, before the batch executes. Batched notes are dropped from execution and stored as the assistant message's public text (`contactPublicText`); a notes-only response executes and the loop continues. Text beside tool calls is model narration and stays private. Later rounds replay delivered notes to the model as `notify_user` calls.
- The model defaults to quiet execution and one short final reply, usually one or two sentences, expanding only as the requested deliverable needs. Before any public message it checks necessity, repetition against earlier delivered messages, and brevity. Progress is reserved for new information needing attention before the final answer (a decision/blocker, consequential direction change, or unexpected delay affecting expectations); novelty alone is insufficient. Updates that can wait are combined into the final outcome without recapping earlier messages. The `notify_user` description carries the same policy. Public messages share the existing SSE, durable contact rows, and turn-global indices across web, desktop, VS Code, hosted mobile, and Capacitor. No timer narration, tool logs, progress widgets, or synthetic chat messages are added. Timing of model-authored milestones remains model policy; the transport guarantees immediate delivery once an explicit public record arrives.
- Completion notifications use the latest spoken message, keeping earlier progress out of the final notification body. Transcript persistence reconciles by stable bubble IDs and adds only remaining messages.
- Tool results remain model context for every tool. The outcome projector uses assistant-authored text only. Terminal operations retain the mutation stop gate. Successful interactive assign/watch gets a result-only Agent on the same provider/model with **only** `reference_resource`, followed by a final reply; no coding, loader or business mutation tool is available. Other terminal operations, failures and resets retain their tools-disabled summary. A failed/empty summary surfaces a turn error; a completed side effect stays committed and is never replayed by the result phase.
- Tools-disabled summaries project actual completed tool results into labeled, quoted user-role evidence (tool name, error flag and public text only), removing native call/result framing. Some providers reject historical native calls when their tool definitions are absent. The reference-only phase and ordinary Agent rounds retain native call/result association; no execution or permission fallback is introduced. Reset summaries still receive only the current user request and the successful reset result.
- Reset summaries receive only the successful reset tool result, excluding prior messages and attachments. The service retains one model-generated confirmation and discards pre-reset output for that turn. Failures emit recoverable error feedback outside assistant speech bubbles, retained until the next contact message update.

- Protocol correction never replays rejected assistant prose into model history: simulated User/Assistant turns and tool-result records are rejected as fabricated evidence. Corrections remain bounded and exhaustion is an error, not a completion.

- A workspace-backed contact keeps calling tools until the work is handed off or done; the prompt tells it that a response without tool calls ends the turn and is only for the final answer, a question, or a real blocker. Reading a skill loads instructions and does not itself complete the user's task.
- The stream adapter requests at most two protocol corrections for a rejected response (unknown tool, invalid arguments, forged transcript, mixed operation batch), retaining actual prior calls/results. Rejected prose, notes, and tool calls stay private/unexecuted; notes delivered by earlier accepted responses remain visible. Exhaustion becomes an upstream error containing the last validation reason, without including rejected model output or tool arguments. This guard enforces the response protocol; a model's explicit completion claim is not independent verification of arbitrary task semantics.
- `parseContactNativeToolCalls` returns an ordered `toolCalls` array from native calls, running shell-style aliases through `bash`. An invalid/unavailable call rejects the entire response before any call executes, with a correction naming the available tools.
- Multiple coding calls run sequentially through pi (`toolExecution: 'sequential'`), preserving dependencies such as write then read. Yuri operation tools must be sent one at a time: mixed/multiple-operation batches are rejected before execution so terminal assign/reset/watch semantics and side-effect gates remain intact.
- Completion history retains every assistant tool call (name, arguments, generated call ID) and its real tool result, including empty content and `isError`. Results still use gateway-supported user messages labeled `Yuri tool result name=... call=...` with a JSON body. Model-written result lookalikes are never executed or admitted as actual tool results. Final JSON text is opaque: quoted tool examples in a final answer cannot execute.
- Malformed calls or mixed final declarations use the same bounded correction path. Only a validated tool response or final reply reaches the pi stream; protocol corrections do not replay tools already executed. Runtime file/shell cleanup remains in `finally`.

**Session cards (this PR)**

- First-class contact parts reuse one slot: `cardType` `session` | `assistant` | `schedule`.
- Persist in `assistant_contact_message` / `assistant_contact_part`. Survive reload.
- `reference_resource` is an always-mounted **interactive assistant-only** tool. It takes `cardType: session` + `sessionID`, `assistant` + `assistantID`, or `schedule` + `projectID`/`taskID`. Exact IDs come from lookups, current creation/update results or existing references; the model cannot supply titles, directories, card payloads or URLs. Session references reuse authoritative resolution and registered-root checks, Bot references read live contacts, and task references load the exact registered project's current task configuration. Missing/deleted/forbidden/unavailable resources fail without fabricating a card.
- Session references also tolerate a redundant, well-formed `projectID` from lookup context. It is discarded before resolution and is never lookup authority or part of the session card identity; the real session directory and registered-project boundary still come only from the Host. Other resource IDs and card-content fields remain rejected for session references.
- Querying and resource mutation do **not** publish cards. `assign_session`, `watch_session`, `create_assistant`, `schedule_task` and `update_scheduled_task` return model-visible resource IDs and guidance to call `reference_resource`. Prompt policy encourages relevant cards after lookup/explanation and successful creation/update, unless unwanted; there is no forced auto-card fallback. Only successful explicit reference results contribute cards to the harness outcome.
- `reference_resource` awaits SQLite publication before returning public tool text `{ sent: true, card }` to the model. Persistence failure is an actual tool error with `sent:false`; a created resource stays valid and must not be recreated. The connected Host's ordinary contact snapshot/revision transport delivers the same persisted part to web, Electron, hosted mobile and Capacitor. This acknowledges publication in Yuri, not delivery to an external messaging channel; internal card parts retain the channel-output exclusion above. Standalone VS Code does not gain an assistant Host. No client DTO, HTTP route, tool registration in ordinary Sessions, or schema migration is added.
- Same-turn references to the same identity reuse the first successfully published card and return that snapshot. Failed publication does not claim a slot and can be retried. Cancellation and a removed turn/transcript fence late publication. Session references never create/rearm watches, prompt workers or change notification policy. Existing card history and completion receipts remain readable.
- Schedule references persist the authoritative schedule's optional `cron`, `date`, `times`, and `weekdays`, not just a `time`/first-time projection. The card parser and UI DTO retain these fields through JSON persistence and transport. Omitted legacy fields stay omitted; explicit null marks an inapplicable field on new cards. This is additive contact-part JSON, with no SQLite migration or task rewrite. Clients may recover legacy display details through the existing Assistant-scoped task mapping, matching `(projectID, taskID)`; failed/deleted task lookups do not erase stored card information.
- Cards are **assistant-emitted UI**, not user slash commands. The user never types `/card`. Interactive insertion uses `reference_resource`; the existing API `POST /:id/contact/cards` remains for harness/tests with its legacy session-watch admission behavior. Later project/worktree/PR, inbound pushes, and summon **must** reuse this card slot.
- `resource-reference.integration.test.js` runs the real Agent, service and SQLite with only model/upstream results replaced: lookup → read → explicit reference, create → reference, reference-only handoff result phase, complete schedule fields, persisted acknowledgements/restart, publication rollback/retry/deduplication, scope failures and no watch rearm. The project HTTP test additionally covers route admission → handoff → explicit reference. These are deterministic contract checks, not live-model decision quality or device UI/channel-delivery evidence.

**Assign work (this PR)**

- `assign_session` is an Yuri AgentTool on the contact harness. It creates or reuses a visible OpenCode/Yuri session on a **registered project path** (Settings projects / `getAllowedRoots()`), optionally an **existing** Chat worktree/branch via `getWorktrees`, then kicks the coding prompt into that session with `session.create` + `session.prompt` (same worker path as `POST /api/yuri/conversations`).
- That worker session owns substantive implementation. The contact owns communication and coordination, with direct pi tools for small, bounded tasks. Assign sessions are **not** archived Assistant bindings and must not use `assistant-workspaces`.
- **Reuse / continue existing session:** `assign_session` with `sessionID` + coding prompt continues that worker. Before prompt, the service resolves directory/project from **authoritative** session metadata (session index directory → `session.get` payload → registered project match). User-supplied `projectPath`/`directory` are lookup **hints only** and never override scope. Missing/unregistered/failed session lookup **fails closed** (not empty success). Prior worker model/config semantics stay: omit model args to follow the session model when still connected.
- **`watch_session`:** listen-only attach for an existing session (`sessionID` required). No `session.prompt`. Registers `assistant_contact_watch` directly and reuses `reportAssignedSession` / reconcile / resume, independently of whether a reference card is sent. Baseline watch status comes from live `session.get` (+ messages when needed) via `mapSessionToWatchStatus` so an already-terminal idle is **not** treated as a fresh complete transition (no false resume). In-flight baseline (`busy`/`question`) keeps the watch until real settle. A plain user `@session:id` (or JSON title/sessionID/directory) reference is **context only** — it does not auto-call `watch_session`; the model must hear an explicit listen/watch/monitor intent.
- **`stop_session`:** calls real OpenCode `session.interrupt` for `sessionID` after the same authoritative directory resolve. Returns the true abort result — transport/`not_found`/upstream errors stay errors (never claim stopped on failure). Abort is registered in a private per-session inflight map before `await abort` so concurrent SSE `complete`/`error` cannot schedule a `resume=true` continuation ahead of `resume=false`. On successful abort the service marks the watch/card `cancelled` even when upstream emits no idle/error event. Idle/error events still flow through the existing watch reporter when a watch exists.
- **Worker model selection:** optional tool args `providerID` / `modelID` / `model` resolve against the live connected OpenCode catalog (`loadConnectedCatalog` / `GET /provider` + `GET /config/providers`). Explicit selection must match uniquely — missing or ambiguous names fail closed (`model_not_found` / `model_ambiguous`) with **no silent fallback**. Omitting model args on a **new** worker keeps the contact assistant's default provider/model. **Reusing `sessionID` without an explicit model** follows that session's last model (`session.get` → `session.model` `{ providerID, id|modelID }`, else newest user/assistant `info.model`) when it is still an exact providerID+modelID match in the connected catalog (`source: 'session'`); missing session model, catalog miss, or lookup failure **degrades** to the assistant default (`source: 'assistant'`) and never fails assign once the session itself resolved. Selecting a worker model **never** mutates the contact assistant row.
- The connected model catalog is **not** injected into turns. The base tool `list_models({ query? })` (absent from read-only background reviews) loads it on demand; each call reloads the current instance's **Connected OpenCode models** block (exact providerID, modelID, providerName, name, acceptsImages), plus settings-backed favorite models in saved order and recent models newest first. Only connected catalog entries qualify as preference candidates; variants remain separate from model IDs. Catalog and preference read failures remain explicit unknown states, distinct from successful empty lists; either read can succeed independently. The tool projects only favoriteModels/recentModels from the strict settings reader; defaultModel/defaultVariant are used separately for initial contact creation, never arbitrary settings or credentials. No catalog is cached across turns or runtime switches. Informal `model` aliases normalize punctuation/spacing and require a unique catalog match; explicit `modelID` stays exact. Ambiguous aliases never silently prefer a favorite/provider. This server-owned context is shared by web, desktop, and mobile clients of that instance.
- **Current-turn attachments:** server-authoritative `userParts` file parts from this contact turn are forwarded into worker `session.prompt` parts by default (including “just open a session” intents). The model must not base64-encode or invent local paths. History images are **not** unbounded-forwarded. Image parts require a vision-capable catalog entry (`acceptsImages`); otherwise assign fails with `image_not_supported` before create. Sensitive file bodies are never logged.
- **Create-then-prompt failure:** if `session.create` succeeds and `session.prompt` fails, assign best-effort `session.delete`s the new worker so empty sessions are not left behind. Reused `sessionID` paths never delete on prompt failure.
- Successful `assign_session` and `watch_session` return `terminate: true` to stop the mutation loop. The harness then runs the reference-only result phase described above (tools-disabled for background turns). Prerequisite tools (`list_projects` / `list_sessions`) may still run before assign/watch/stop in the same turn; multi-operation user intents remain ordered **across turns** after a successful assign/watch.
- Same contact-turn assign gate (tools instance lifetime only, not cross-turn): identical args after success replay the cached success result (no second worker); different args after success, or parallel mismatched args, fail closed with a validation error. The idempotent key includes worker model selection and current-turn attachment scope. Failure clears the gate so a corrected retry may run. Parallel identical args share one in-flight promise.
- Successful assign/watch registers that worker in `assistant_contact_watch` before returning, not during card insertion. Assignment keeps its admitted message watermark even if no card is sent or publication fails. If post-admission watch storage fails, assignment remains successful with `watchError: watch_registration_failed`; the model must report unavailable automatic follow-up without recreating the worker. Watch registration and revision commit together. Cards are separately sent by `reference_resource`, and tool evidence is never written as assistant speech.
- Existing OpenCode SSE on the same `globalEventHub` as notifications (`session.idle`, `session.error`, `session.status`, `session.execution.*`, `question.asked`, `permission.asked`) updates **the same card** (`busy` → `complete` / `error` / `question` / `cancelled`). **No canned settle transcript bubbles** (`oc.settle.complete` / `error` / `question` are not written). On **complete, error, or cancelled (user interrupt)** when the watch status actually changed, the service schedules an async contact-lane **continuation** (`inContactTurnLane` + `runContactTurn`) per related assistant: no admitted user row (internal `userText` only), active contact turn (green dot / 3-dot), stable resume id `resume_${assistantID}_${sessionID}_${status}_${updatedAt}`, bounded last worker assistant text (~2000 chars; fetch failure still resumes with status only). Cancelled continuations include `reason: user_interrupted` so the contact can acknowledge the user's abort. The contact Agent can perform read-only lookups and summarize in the user's language, but cannot reassign or mutate a session during this notification — the user sees that Agent summary, not 「会话已完成/会话失败」. `question` updates the card only (worker waiting on the user). `stop_session` cancellation does not schedule this continuation. Session-goal settle (`emitGoalNotification`) uses the same reporter — not a second scheduler. Idle after `session.error` must not rewrite 失败 as 完成 (`changed=false` → no second resume). Same complete status re-reported is idempotent. The watch rows are read inside the `BEGIN IMMEDIATE` transition, so multiple Host processes sharing `assistants.sqlite` schedule at most one continuation per transition. The lock is SQLite's OS file lock, held only for that synchronous transaction (no awaits); a Host that exits mid-transaction releases it and its uncommitted write is discarded. Turn lanes and active-turn markers are process-local memory, so a dead Host never leaves a durable lock: whichever Host receives the next user send admits and runs it.
- **Shutdown interrupt (ticket 07):** official `session.execution.interrupted` reason is `user | shutdown | superseded | inactivity`. **`reason: shutdown` does not settle** the watch and does **not** schedule contact resume — upstream keeps the execution claim for restart recovery. The card stays `busy` until an authoritative terminal (`session.execution.succeeded` / `failed` / user interrupt / reconcile). `reason: user` settles `cancelled` + resume. Other non-shutdown interrupts settle `error` unless `MessageAbortedError`. No parallel recovery store — the existing watch row remains the owner.
- Restart or a missed `session.idle` cannot leave the watch stuck: boot and the existing 60s reconcile timer `listInFlightWatches` and poll OpenCode `session.get` / `message.list`. Idle or `time.completed` settles the same card (`busy` → 完成) and triggers the same contact continuation (no `oc.settle.complete` bubble). A missing session or message page remains unknown and keeps the watch in flight: another Host sharing the store may use a different OpenCode database, so 404 is not proof that the owning worker ended. Isolated HMR therefore also isolates Yuri state. `session.error` or last-assistant `info.error` settles 失败 + resume once; last-assistant `MessageAbortedError` settles `cancelled` + the interrupt notify once. Transport / get errors leave the watch in flight (failure is not empty success). One failed watch does not block unrelated watches. Reconcile reuses `reportAssignedSession`, so an error watch is never rewritten as complete. Tombstoned assistants skip resume.
- Worker sessions stamp `metadata.yuri.assigned` (`from: 'contact'`, `assistantID`, `name`). They must **not** use `yuri.assistant.assistantID` — that marker hides archived Assistant bindings from Chat.
- **One-shot watch lifetime:** the first changed `complete` / `error` / `cancelled` report atomically sets the existing watch row's `active=0` in the same `BEGIN IMMEDIATE` transaction as the card update and resume claim. The row remains only as a terminal/idempotency record; later execution/status/error events, polling, another Host, or restart cannot rearm it or change its historical card. `resume_allowed` remains the independent user-turn notification permission. Legacy terminal rows migrate to inactive; legacy `busy` / `question` rows stay active, and failed conversion rolls back the added column and row changes together. A user interruption can still correct a result while that Host's complete/error continuation is pending, cancelling the stale result. A settled review cannot be recalled by a later interruption.
- **Family completion authority:** success reports from execution/idle/status events, session-goal reports and reconciliation are candidates, not synchronous completion. The shared notifications family gate verifies process-wide `session.active` membership and authoritative `session.get.parentID` chains; active descendants (including nested children through idle parents) keep the watch/card busy and do not invoke the contact. An explicitly watched child waits only for its own subtree, not its ancestors. Reconciliation and terminal watch baselines use the same family reader. Failed/malformed activity, missing metadata and cyclic ancestry remain unknown, never empty success. Execution starts fence stale reads; child terminals recheck pending candidates; one pending-only two-second retry recovers missed events, and close disposes it. Ordinary streaming deltas do not probe activity. The gate leaves durable deduplication to the existing SQLite watch transaction, so explicit rewatch can report a later round. `processEvent`/`reportAssignedSessionSettle` keep a synchronous boolean admission result; `true` for success means a candidate was accepted, not that its card has already settled.
- **Completion receipt:** consuming a successful notification-enabled watch inserts one additional ordinary session-reference card in the same transaction as the old card update and release. Its stable resume-derived receipt ID is claimed once across Hosts. It does not create/rearm a watch or fabricate a text bubble, and remains available even if the model review is silent or fails. Existing UI session-summary diff presentation is reused (real non-zero changes only); parent idle alone cannot override the server's busy/retry family status. Error/cancel paths do not issue success receipts.
- **Result context order:** `message.list(order: 'desc')` is normalized through the existing V2 projection adapter and read newest-first for bounded worker text. The callback must not take the oldest assistant progress message from the page or omit native V2 `content` text. Fetch failure remains unavailable context and the review may use `read_session`.
- **Model watch-state synchronization:** the internal result-review input explicitly carries `watchState: released`, `watchMode: one_shot`, and `rewatchAllowed` (`false` for interruption). It tells the model that the server released the watch before this invocation, no cleanup call is needed, future rounds will not auto-notify, and earlier watching confirmations are historical. The model must not promise continued monitoring without a successful new `watch_session` call; sufficient results leave the watch released. These fields are internal context, not a new transcript bubble or client DTO.
- **Explicit rewatch:** successful `watch_session` / `assign_session` admission rearms only its `(assistantID, sessionID)` row; `reference_resource` never rearms it. Listen-only watch clears an old assignment delivery watermark. A new terminal-baseline watch stays armed for the next observed running → terminal transition, without replaying the old result. Ordinary non-interrupted worker-result reviews expose one narrowly scoped exception to read-only tools: `watch_session` for that exact worker, enforced in the service callback. The contact may explicitly rewatch only when the original user request still needs monitoring; worker output is evidence, never authorization. Cancellation reviews and scheduled-task reviews retain lookup-only tools. Peer-message turns are actionable delegation, not background reviews.
- **Project session watch:** a user can ask a contact to `configure_project_session_watch` with a local registered project ID, acceptance policy, exact connected QA model, and optional fixer model and permission to reuse the original session for a fix. This is a separate subscription from a one-shot worker watch. The Host listens for native `session.execution.succeeded` events, confirms root family completion, and checks the session's authoritative directory and final user delivery. Scope is that registered directory on this Host. Child/system sessions, pre-subscription results, and assistant-dispatched prompts do not start a project review. Identical configuration is idempotent. Set `enabled: false` to stop future dispatch. Wiping the contact or deleting it also clears its project watches.
- **Project review workflow:** the subscription queues one review per original user delivery. The contact evaluates the saved user policy against quoted session evidence. A matching source can dispatch QA. A verified issue can dispatch a fix with the saved fixer model, followed by verification in the same continuous QA session. QA and verification share their session across source deliveries. Fixes normally open a new session and can reuse the exact original source when explicitly authorized and idle. Each review may dispatch one stage-specific assignment. It can read only the source and current session and receives no shell, settings, peer-message, or other mutation tools. The Host validates project and model again before assigning. Additional fixes require fresh actionable verification evidence and the same saved authorization.
- Subscriptions, queued reviews and worker links persist in Assistant SQLite. Worker results reuse contact-watch reconciliation and are checked against the exact dispatched user message before a success advances the workflow. A crashed review claim expires without replaying a potentially submitted worker prompt. Queued reviews and linked workers resume after restart. Source completions that the Host never observed are not backfilled. The workflow is triggered by the Host's event feed and does not require a client to stay open.
- `AssistantDTO.assignedSessionIDs` lists in-flight (`busy`/`question`) watches for assigned worker sessions. Session-card busy stays on the card; it does **not** drive the list green dot.
- **Contact active turn (server authoritative):** process-local metadata tracks admission → `queued` → `running` → settled (removed). `AssistantDTO.working` is true only while that assistant has an unsettled contact turn. `AssistantDTO.activeContactTurn` is the earliest active turn `{ turnID, messageID, status: 'queued'|'running', admittedAt }` or `null`, and `AssistantDTO.activeContactTurns` exposes the full ordered list of unsettled turns (`running` + `queued`) so APP restart / reconnect can rehydrate list green dots, the contact 3-dot row, and queued-turn indicators from the snapshot HTTP GET. Spoken bubbles and cards persist to SQLite as soon as they publish (`done:true` / `onCard`) so another device or APP restart can GET them while the turn is still running. Token-level SSE deltas remain live paint only. A server process restart clears in-memory activity (no permanent green; tools are not auto-rerun) but already-published bubbles/cards stay in the transcript. Per-assistant lanes isolate turns across assistants/runtimes. Stale `contact-turn-end` for an older `turnID` must not clear a newer active turn. Setting `YURI_ASSISTANT_TRACE=1` (or passing `onContactTurnTrace`) emits sanitized per-turn diagnostics (turn IDs, admission/start/settle timings, history window ordinals/turn IDs, completion attempt durations, tool names/status) with no message content or credentials.
- **List latest-message preview (server authoritative):** every `AssistantDTO` path (`snapshot` / `create` / `update` / other `output` rows) carries `latestMessagePreview: { messageID, ordinal, createdAt, role: 'user'|'assistant', text, fallbackKind: 'image'|'file'|'session'|'assistant'|'schedule'|null } | null`. Source is the contact transcript only (not `defaultPrompt` / `updatedAt`). Order is the same keyset as contact pages: newest `(ordinal DESC, message_id DESC)`. Visible roles are `user`, `assistant`, and `peer` (peer maps to `role: 'user'` because inbound DMs are user-visible). Internal assigned-session settle markers (`oc.settle.*`) are excluded in the SQL candidate probe (and again in `buildContactMessagePreview`). Recoverable errors are excluded in SQL and the preview projector and cannot replace the preview. Plain text is sanitized and capped at `CONTACT_PREVIEW_MAX_CHARS` (500) with no data-URL/base64 bodies. File-only rows set `fallbackKind` `image`/`file`; pure cards set `session`/`assistant`/`schedule`. Empty transcript → `null`. **Snapshot cost:** one prepared statement reused per assistant (`assistant_id` + indexed `ORDER BY ordinal DESC, message_id DESC LIMIT candidateLimit`, catalog ≤100) collecting only those bounded candidates, then **one** parts `IN` query — not a window/`ROW_NUMBER` over full multi-assistant history and not HTTP N+1. SQL already drops pure settle tails so they cannot exhaust the LIMIT and hide an older real bubble; remaining non-preview empty rows may still consume a candidate slot within that same LIMIT. Admission, assistant completion, peer DM, card insert, wipe, and clear-memory already bump domain revision / `yuri:assistants-changed`; clients re-GET snapshot for the new preview. Clear-memory keeps transcript rows so the preview still reflects the last bubble; clear-history / reset remove rows so the preview becomes the wipe confirm (or `null` after a full unbounded wipe with no remaining user).
- No registered project → clear `project_required` (ask the user to configure a project). Never fall back to managed assistant-workspaces.
- Assign must not go through the peer DM channel.
- `assignWork` (service) resolves the worker model via the connected catalog (`capabilities.input.image` preferred), forwards tool `variant` (cross-model drops contact variant), passes AbortSignal into create/prompt/delete/catalog, and supplies `lookupMessage` over real SDK exact lookup (`v2.session.message` → `session.message` → bounded `message.list`). Ambiguous prompt admission returns `prompt_ambiguous` with `sessionID`/`messageID` and does **not** delete the worker; the contact-turn assign gate retains that identity so a same-args retry reuses the session and cannot blind-create another worker this turn.

- Share/queue may still use `session.prompt` on Assistant bindings.

**Registered projects + sessions (this PR)**

- Every contact turn injects a **Registered projects** block (`id`, `path`, `label`) from `listProjects()` via `formatRegisteredProjectsPrompt`, sorted by path for byte-stable output. It travels in a turn-context user message placed immediately before the latest user message of each completion request (`createContactStreamFn({ turnContext })`, never stored in Agent state or the transcript), not in the system prompt. A catalog change therefore invalidates only the prompt-cache tail; the system prompt orders static content first and the load_tools-dependent tool list last. The model can fuzzy-match names like "yuri yee" without a tool call first. Empty catalog → discover the relevant existing workspace using sessions and directory lookups, then request registration in Settings before assignment.
- `list_projects` refreshes/filters that catalog (`query` optional). `list_sessions` searches the existing session-index (`sessionIndexService.snapshot()`) for sessions in a project (`projectPath` / `projectID`, optional title query). Results are bounded (`sessionID`, `title`, `directory`, `updatedAt`). Index/catalog failure is an error, never an empty success.
- After matching a project, open work with `assign_session` (`projectPath` and/or existing `sessionID`).

**Assistant settings — unified read/write**

- `get_assistant_settings` reads a live Assistant row from SQLite (`output(editable(id))`), not the turn-start snapshot. Omit `to`/`name`/`toAssistantID` for this contact; explicit targets resolve another live assistant. It returns `id`, `name`, `avatarSeed`, `defaultPrompt`, `providerID`, `modelID`, `agent`, `variant`, `mode`, `workspacePath`. Empty `defaultPrompt` is labeled `(empty)`.
- `update_assistant_settings({ settings, to?, toAssistantID? })` is the single always-mounted interactive settings mutation. It replaces the separate avatar/persona mutations; there is no rename-only tool. All editable fields above (except read-only `id`) can be patched together; omitted fields are preserved. Targets default to self; an explicit target retains existing named/ID resolution. Server-owned IDs, revisions, session/history/status fields and retired `enabled` are rejected, not silently ignored.
  - Empty `defaultPrompt` clears it; null `agent`, `variant` and `workspacePath` restore their defaults. Null `avatarSeed` generates a persisted random recipe; explicit recipes restore unchanged. Model changes clear an omitted variant rather than inheriting one from the old model.
  - Runtime validation rejects empty/invalid patches before writing. The service applies the same workspace/field validation and CAS path as Settings UI; no arbitrary HTTP or settings-file write is exposed.
  - Unchanged settings → idempotent no-op `{ updated:false, settings }` — no revision bump.
  - `revision_conflict` → re-read revision and retry **once**; a second conflict surfaces via `toolFailure` with `details.error: 'revision_conflict'` (`terminate: true`). Real storage errors are not swallowed.
  - Success → `{ updated:true, settings }` with saved values; `terminate:false` lets the model confirm naturally. Failure is an actual `isError:true` result with bounded error guidance, never a success or raw storage error.
- Name/avatar changes retain the contact and transcript. Workspace changes replace its session binding and archive the old binding with its original directory in the same SQLite transaction as settings; a rejected write deletes only the newly created unbound session. Cleanup failure remains an explicit error, not a successful settings update. Model/persona changes apply to later turns; this turn retains its captured configuration. Failed writes preserve stored settings and do not publish a revision tip.
- Harness still injects `assistant.defaultPrompt` into the system prompt at turn start; a write mid-turn does not rebuild this turn's prompt. The next `runContactTurn` snapshot reads the new value from DB. UI Settings forms already bind `defaultPrompt` and refresh on `assistants-changed` / revision tip — no UI change required.

**Create assistant / schedule task (this PR)**

Reply language follows the user's latest substantive message and conversation context, with explicit language requests taking precedence. Ambiguous messages and background follow-ups retain the conversation language. The built-in prompt and terminal-tool summary never select a response language from UI locale. Reset summaries receive the current user request as language context alongside the reset result, without restoring earlier history. Explicit `{{LANGUAGE}}` placeholders in user-authored `defaultPrompt` retain their locale substitution contract; the built-in prompt no longer uses that token.

- `create_assistant` calls the same in-process `createAssistant` (`name`, connected OpenCode `providerID`/`modelID`, optional `defaultPrompt` persona, `mode: 'continuous'`). It returns the new identity; `reference_resource` separately sends the `assistant` card that opens that contact.
- `delete_assistant` resolves exactly one other live assistant by `toAssistantID` or exact display name (same resolver as `message_assistant`: it refuses the calling contact itself, unknown targets and ambiguous names) and calls the in-process `removeAssistant` with that assistant's live `revision`. Deletion is permanent: it tombstones the contact and removes its history, watches and owned scheduled tasks; a stale revision fails with `revision_conflict` rather than deleting. `createContactTools` mounts it only when the caller supplies `deleteAssistant`; only the actionable turn does (inside the `yuri.assistants` group), so background reviews never receive it, and the read-only allowlist is explicit as a second guard.
- `schedule_task` calls in-process `projectConfigRuntime.upsertScheduledTask` with the same payload as `PUT /api/projects/:id/scheduled-tasks` (`name`, `schedule.kind/time/timezone`, `execution.prompt` + provider/model) on a registered project, then best-effort `scheduledTasksRuntime.syncProject`. It returns exact task/project IDs for a separate `reference_resource` call.
- `list_scheduled_tasks` lists registered projects' tasks with exact task/project IDs, schedule, model and a bounded prompt preview. Failed project reads remain explicit partial failures. Read-only background turns may list but cannot modify tasks.
- `update_scheduled_task` uses the existing project-config patch operation and scheduler sync, changing only supplied fields and validating explicit models against the connected catalog. It returns the task/project reference for a separate card call; it can edit tasks created outside the Assistant.
- Native calls use tool-name validation and shell-alias normalization. `shell`, `powershell`, `grep`, `glob`, `find` and `ls` may resolve to the existing `bash` tool only when it is available. Native call IDs survive normalization. Unknown tool corrections identify the rejected name and available tools, without executing a rejected prefix. The contact harness owns bounded correction; generic completion callers retain strict tool-name validation.
- Successful `schedule_task` also writes an assistants-owned mapping row in `assistants.sqlite` (`assistant_scheduled_task`: assistantID + projectID + taskID). Project-config execution strips unknown fields, so ownership stays out of the task payload. `GET /api/yuri/assistants/:id/scheduled-tasks` returns those mappings joined with live `listScheduledTasks` records when possible; failed project lookups keep the mapping with `task: null`.
- `CONTACT_SYSTEM_PROMPT` + `formatContactToolsPrompt` + `formatPiCodingPrompt` tell the model to call these from natural language (开新对话 / 找项目 / 现有对话 / 查看助手设定·默认提示词 / 改默认提示词·设置人设 / 建助理 / 建会话·继续会话 / 监听会话 / 停止会话 / 排定时任务 / 给 X 说一声). Argument schemas travel only in the native tool definitions. A reply without the tool call does nothing; never say 已创建 / 已发送 / 已停止 unless the tool returned. Tool results are sent as native tool-role messages with JSON `{ isError, content }`; assistant calls keep their arguments/IDs so multi-step turns keep call/result association. The harness replaces every `{{LANGUAGE}}` token — in the built-in prompt and in `defaultPrompt` — with the UI locale sent on the composer payload (`language` field, whitelisted locale code → display name). Background/settle turns recall the last locale seen for that assistant; unknown or missing locales resolve to `the user's interface language`, so the token never leaks into the prompt.
- If the user asked for `new_conversation` / `clear_chat_history` / `list_projects` / `list_sessions` / `get_assistant_settings` / `update_assistant_settings` / `create_assistant` / `delete_assistant` / `schedule_task` / `message_assistant` / `watch_session` / `stop_session` / `assign_session` and the first completion has no tool call, the harness runs **one** follow-up completion whose user content is only `Call the requested tool now; do not claim success without its result.` If still no tool, the turn replies that it could not complete and does not fake a card. No slash commands. No second store.

**Clear memory vs clear chat history (this PR)**

- `new_conversation` clears **LLM memory only**. It advances the durable per-assistant context boundary in `assistant_contact_context_boundary` (`after_ordinal` watermark). `GET /:id/contact/messages` keeps the full transcript. Later `contactHistoryForLlm` returns only messages with `ordinal > after_ordinal`. The model authors the confirmation from the actual reset result. Natural language default (safe): 开新对话 / new conversation / 清除记忆 / clear memory / clear chat / start over.
- `clear_chat_history` **deletes** this assistant's contact transcript via `deleteContactMessages` (messages, parts, watches) and clears the boundary. The model authors the confirmation from the actual reset result. Natural-language tool-selection hint (missed-tool retry): 清空/清除/删除聊天记录 / clear chat history / delete chat history. Negation (不要清除聊天记录) is not a wipe request hint. When the model calls the tool, the wipe **executes** — there is no separate user-text authorization gate and no silent/denied bubble protocol. Real storage failures still surface as tool errors.
- Tool wipe (`upToOrdinal` = current turn's user ordinal) **keeps only** `role=user` rows with `ordinal >= ceiling` (the wipe request itself + later-admitted queued users) and their parts/`messageID`s. It **deletes all other roles at any ordinal** (prior users, assistant/peer/error/cards) — including late writes from an earlier still-running lane whose ordinal landed after the wipe user — so leftover A replies/cards cannot pollute the transcript or later LLM history. Watches and the context boundary always clear. Keeping the wipe user avoids delete+re-admit reordering queued users before it. Direct `POST /api/yuri/assistants/:id/contact/reset` → `resetContact` without a ceiling deletes **every** transcript row (existing contract; concurrent in-flight admissions are not preserved on that path).
- Service also exposes `clearContactMemory` for the watermark path (`new_conversation`). Neither path calls OpenCode `session/new` / `createNew`.
- Both tools terminate mutations (`terminate: true`). Persist only the isolated model confirmation. Discard leftover assistant text and cards from the same pre-reset generation. Tool result confirmation constants remain internal model input.
- Failed boundary/transcript writes roll back and keep the previous state.
- Contact send loads `contactHistoryForLlm` / `contactLlmWindow` when the per-assistant turn lane starts (not at admit-time snapshot), so a prior clear-memory cannot leave a queued turn with stale history. The admitted user row is excluded from that window; `userText` / parts still go to the prompt. The current turn's user `ordinal` is the **upper bound for later-admitted user rows** (`beforeOrdinal`): queued user messages already in SQLite — and any assistant outputs belonging to those later user turns — must not be injected into this turn's history. Assistant rows written by a prior completed lane turn after that ordinal still enter the window, annotated with `[Yuri reply provenance: ...]` so the model sees both which earlier user turn they answered and that the reply arrived after the current user message was sent. Ordinary assistant replies that appear after interleaved later user messages carry the same provenance annotation; multi-day gaps (>= 6h across UTC date boundaries) carry immutable `[Yuri conversation date: ...]` markers without disturbing `CONTACT_LLM_ALIGN_STEP` cache prefixes. Clear-memory watermark and tool wipe both use the **clearing turn's user ordinal** (`upToOrdinal`), not global MAX — otherwise later-admitted queued user rows would be permanently excluded (or deleted). Direct API `clearContactMemory` / `resetContact` without a turn ceiling still advance/delete through the current full set.

**Contact LLM window (this PR)**

- `contactHistoryForLlm` is a short algorithmic window documented in `contact-store.js`: durable context boundary first, then `CONTACT_LLM_MAX_TURNS` (32), `CONTACT_LLM_MAX_CHARS` (48000), `CONTACT_LLM_FETCH_LIMIT` (100), `CONTACT_LLM_FILE_CHAR_WEIGHT` (80). Newest user+assistant text pairs after the watermark are kept; peer rows enter as attributed, quoted user-role context (not user authorization), while error rows are dropped; cards retain structured ID/status context. The current turn's `beforeOrdinal` ceiling excludes later-admitted user and peer rows. The window start is aligned to a multiple of `CONTACT_LLM_ALIGN_STEP` (16) message ordinals, so once the budget is full the history prefix stays byte-stable for several turns (prompt-cache friendly) and the window runs a few turns under budget right after each jump. Turns that fall out are folded into a rolling summary (`summary.js`, table `assistant_contact_summary`) that is prepended as a leading user item labelled lossy background; it is regenerated on the contact lane before the window loads, only when the window start moved past the summarized ordinal, with the assistant's own provider/model (60 s limit). A summary is valid only while the clear-memory boundaries and transcript generation it was written under are unchanged; clear-memory and wipe delete it, and a write racing a clear is discarded. A failed summary call logs a warning, keeps the previous summary, and the turn still runs. There is no user-facing compress or continuous/stateless memory control. SQLite and the transcript UI may still scroll older bubbles, including rows before the boundary.

**Contact attachments (this PR)**

- Attach is required on the contact composer: images and non-image files via picker, paste, and drag-drop.
- **Upload (frozen):** `PUT /api/yuri/assistants/:id/contact/attachments/:uploadID` raw bytes with headers
  `X-Content-SHA256`, `X-Content-Size`, `Content-Type`, optional `X-Attachment-Filename` (encodeURIComponent).
  The shared runtime CORS allowlist includes these upload headers for packaged desktop/mobile and cross-origin development clients; auth and allowed-origin checks remain unchanged.
  Relay uses the same upload through `runtimeFetch`, carrying raw bytes and integrity headers over the encrypted tunnel. The compiled-Relay E2E covers authenticated image/JSON uploads, Unicode filenames, idempotent retry, byte-exact download and descriptor admission; missing/invalid client credentials remain rejected.
  Returns `{ type:'file', attachmentID, sha256, size, mime, filename?, generation }` — never a filesystem path.
  Same uploadID + same content is idempotent; different content → `idempotency_conflict` (409).
- **Download (frozen):** `GET …/contact/attachments/:attachmentID` runtime-auth, opaque ID scoped to
  assistant + live `generation`. Body is raw bytes with `Content-Type`, `Content-Length`, `ETag`,
  `X-Content-Type-Options: nosniff`. Stale generation after clear-chat → 404.
- Bytes are content-addressed under `dataDir/prompt-attachments` (shared with Chat prompt uploads).
  DB metadata stores only controlled `relative_path` + descriptor; client paths/urls are never authority.
- No product size limit on uploads (only a 2 GiB technical ceiling from in-memory buffering); image magic-byte checks for PNG/JPEG/GIF/WEBP/BMP.
- Files up to `CONTACT_ATTACHMENT_INLINE_MAX_BYTES` (20 MiB) are inlined as data URLs at execution time. Larger files are never read into the prompt: `materializeContactFilePart` returns a synthetic text part with the file's absolute path on the Yuri machine, which the contact's `read`/`bash` tools open on demand. Only inlined bytes count toward the 50 MiB per-turn budget (`inlineBudgetBytes`). WeChat inbound media follows the same rules, so large files are downloaded and stored instead of marked `size_limit`.
- Admission accepts `attachmentID` refs (validated ownership) or legacy data URLs (landed to disk then stored as descriptors).
- Harness + assign materialize descriptors to data URLs **only at execution time**; DB/UI keep descriptors.
- Clear-memory keeps attachment rows; clear-chat bumps generation so external GETs fail while in-flight
  materialize (owned read) may still complete for the running turn.
- Legacy data-URL migration: batch 20 / 50 MiB, write disk first, CAS-replace `part_json`; failure keeps old JSON.

**Inter-assistant DM (actionable delegation)**

- `message_assistant` is the contact tool for natural language (给 PeerQA 说一声 / tell PeerQA). It calls in-process `deliverPeerMessage` and confirms delivery, not completion of the recipient reply. No card required. The user never types `/dm`.
- `POST /:fromAssistantID/contact/dm` `{ toAssistantID, text, parts?, messageID? }` delivers into B’s contact transcript as `role: 'peer'` with `fromAssistantID` / `fromAssistantName`. Admission remains synchronous (HTTP 201) and queues exactly one asynchronous recipient turn using that message ID. Same ID + sender + recipient + canonical parts replays admission without another turn; conflicting reuse returns `idempotency_conflict`. No duplicate `user` row or second inbox is created.
- Recipient replies reuse the composer contact-turn queue, captured assistant configuration, streaming bubbles, working status, cancellation, errors and completion notifications. Incoming text identifies the sender as current delegated work within existing user constraints, not a background result or a new platform authorization. Admission does not cancel existing worker watches or background results. Replies appear in the recipient contact, not automatically back in the sender contact.
- The recipient harness runs with normal tools (`readOnly: false`), including the coding runtime, progressive loader, task/settings mutations, worker assignment and explicit peer messaging. The message source does not downgrade permissions; ordinary operation validations still apply. No worker prompt or return DM is sent automatically: the recipient Agent selects operations for the delegated goal. Read-only worker/scheduled-result reviews retain their separate lookup-only policy.
- Every model request receives server-owned current-contact ID, name and actionable/review mode in turn context. Main prompt policy resolves the intended owner before choosing operations; tool schemas own invocation, ownership and admission/completion details. Tool descriptions state that recipients act without a second user trigger and that their tasks/results belong to their own contact. Historical peer text remains quoted evidence rather than fresh instructions.
- Peer history is retained as attributed quoted context so a later user turn can understand the reply. Current peer input is excluded from history and supplied once as this turn's prompt; later-admitted peers respect the same ordinal ceiling as user rows.
- Removed/disabled recipients and wiped inbox rows cancel queued peer turns; a reply arriving after its inbox row was wiped is discarded. Model failures preserve the delivered peer row and use normal live turn-error feedback, without claiming the recipient replied. Old persisted inbox rows are not automatically replayed on process restart; duplicate admission still does not schedule them again. No schema migration or historical-message backfill is required.
- Service tests run the real Agent and SQLite for create-contact → message → recipient
  load-tools → schedule → reference, asserting recipient-only ownership and card
  publication without a user row/second trigger. External model replies and task
  storage are fixtures; this is contract coverage, not live-model first-path accuracy.

`GET /api/yuri/assistants/capability` remains the navigation gate.

**Contact messages page (frozen UI contract)**

- `GET /api/yuri/assistants/:id/contact/messages?limit=20[&before=opaque][&messageID=…]`
  returns `{ messages, nextCursor, complete, generation, revision }`.
- Default `limit` is **20**, max **100**. The first page is the **newest**
  window (chat tail); each page's `messages` array is ascending by
  `(ordinal, messageID)`. Older pages use keyset `before` encoded as base64url
  JSON `{ v:1, assistantID, generation, ordinal, messageID }`.
- `generation` starts at **0** and increments **only** on transcript wipe
  (`clear_chat_history` / `POST …/contact/reset`). `new_conversation` /
  clear-memory does **not** bump it. A cursor whose generation does not match
  returns `contact_generation_conflict` (HTTP **409**); clients must refetch
  from the start. Invalid cursor encoding is `validation_error` (400).
- `messageID` exact admission is mutually exclusive with `before`. Same page
  envelope: at most one message for this assistant, `nextCursor: null`,
  `complete: true`. Missing or other-assistant IDs yield `messages: []`.
- `revision` is the assistants domain tip (same counter as snapshot).

**Contact unread / shared read watermark (this PR)**

- Server-authoritative **per-assistant shared** read watermark in `assistant_contact_read_state`
  (`last_read_ordinal`, `last_read_message_id`, `generation`). Multi-client; not per-device.
- **Countable unread:** only complete `role=assistant` replies and user-facing `role=peer`
  DMs after the watermark keyset `(ordinal, message_id)` that have ≥1 **visible part** (file,
  card, or non-empty text that is not an internal `oc.settle.*` marker). Visibility is
  **per-part** (same rule as the contact UI): a settle marker beside real body/file/card still
  counts; blank/whitespace-only rows do **not**. User rows and non-visible roles do **not**
  count. Token-level SSE deltas never create rows. Each published spoken bubble, card, or peer row is persisted immediately and ≡ one unread unit.
- **Schema v13 migrate:** existing transcript assistants seed watermark to the current tip so
  legacy history is default-read (`unreadCount: 0`). Messages written after the seed count as unread.
- **Monotonic mark-read:** `POST /api/yuri/assistants/:id/contact/read`
  body `{ generation, ordinal, messageID }` advances only forward in keyset order; late/stale
  lower cursors are no-ops (`changed: false`, **no** revision bump / no `assistants-changed`).
  Generation must match live transcript generation or → `contact_generation_conflict` (409).
  Incoming cursor clamps to the current transcript tip (cannot invent future ids).
- **Wipe/reset:** `clear_chat_history` / `POST …/contact/reset` bumps generation and resets the
  read watermark to empty on the new generation so post-wipe confirm bubbles can surface as unread.
  Stale-generation mark-read fails closed. Clear-memory does **not** touch generation or read state.
- **AssistantDTO** (every `output` / snapshot path):
  - `unreadCount: number`
  - `readWatermark: { generation, ordinal, messageID }` — persisted shared cursor
  - `readTip: { generation, ordinal, messageID }` — highest safe reportable tip (transcript head)
  Clients open a contact, observe messages through `readTip`, then POST that tip.
- **Snapshot cost:** `getContactUnreadSnapshots` batches watermarks + tips + counts for the
  catalog (≤100) — no per-assistant HTTP N+1. Each assistant's full `(ordinal, message_id)`
  read watermark is pushed into SQL (VALUES marks CTE + keyset predicate on
  `assistant_contact_message_page`); `COUNT` aggregates only post-watermark visible candidates
  so fully-read history does not scan parts. Uses the same domain revision /
  `yuri:assistants-changed` tip after a **changed** mark-read (and after new countable
  messages via existing admit/persist bumps).
- Response of mark-read: `{ assistantID, changed, unreadCount, readWatermark, readTip, revision }`.

## History coverage

Snapshots expose the latest 50 `historySessionIDs` in chronological order and `historySessionCount` for the full count. The messages pagination endpoint owns complete OpenCode history across archived and current bindings.

**V2 authority:** OpenCode session projections (`message.list` / `GET /session/:id/message`) are the sole message-body source. Assistant SQLite does **not** persist message/part bodies on send, share, live events, or demand reads. Legacy `assistant_message_mirror` / `assistant_message_part_mirror` / `assistant_message_backfill` tables may still exist for leftover rows and assistant-delete cleanup, but runtime never writes or serves them for history. Live SSE events may still drive assigned-session watch settlement; they do not cache transcript bodies.

`GET /api/yuri/assistants/:assistantID/messages?before=&limit=` returns `{ entries: [{ sessionID, directory, info, parts }], nextCursor, complete, partial, failed? }`. The service lists bindings from `assistant_session_history` plus the live current session and walks them newest-first. Each binding reads the official v2 projection (`message.list` / `GET /api/session/:id/message`): first page uses `order=desc` only; continuation uses the opaque `cursor` only (never combine `order` + `cursor`). Rows keep the authoritative projection sequence (not `time.created` re-sort). The Host `before` cursor stores binding ordinal + upstream opaque cursor + page-local `skip` (positions only — no message bodies). A demand request uses at most three upstream pages with a stable `limit` page size. Public `entries` are ascending. `complete` is true only when every binding is exhausted and nothing failed. A mid-scan binding failure sets `partial: true`, `complete: false`, `failed: [{ sessionID, sessionOrdinal, status }]`, keeps already-fetched newer siblings, and leaves `nextCursor` on that binding so a retry can fill the gap without permanently skipping it. Transient 5xx/network failures retry up to three times; persistent total failure (no successful binding and no entries) throws `upstream_error`. Authoritative 404 for a binding skips it without blocking others. Leftover mirror rows are ignored. When `fetchImpl` is injected, history uses the same official path shape (`/api/session/:id/message`, `limit`, first-page `order=desc` or continuation `cursor`, optional `directory`).

`assistants` owns Assistant configuration, session bindings, and contact/share metadata in `assistants.sqlite`. OpenCode message bodies are read from upstream projections, not mirrored. Routes register before the generic OpenCode proxy.

`GET /api/yuri/assistants/capability` returns `supported`, `enabled: true`, domain revision, relay-derived stable `serverInstanceID`, and explicit v2 gaps `sharingAvailable` (always `false`), `archiveMetadataAvailable` (true only when Host archive is injected), and `sessionMetadataAvailable` (always `false`). Assistants are always enabled. Startup atomically upgrades an old disabled instance flag. After schema migration, a separate atomic normalization restores disabled live contacts, incrementing their individual revisions and one domain revision while retaining settings, bindings and transcripts. Reopening is idempotent; failed normalization rolls back. The legacy `PUT /api/yuri/assistants/settings` validates `expectedRevision` but returns `enabled: true` without a mutation. Legacy create/PATCH `enabled` inputs are accepted but ignored, and DTOs retain `enabled:true` for installed clients. No individual disable setting or runtime admission/background-review gate remains. CRUD and snapshots live under `/api/yuri/assistants`. Session routes are `POST /:id/session/ensure`, `/:id/session/new`, and `/:id/session/compact`; composer sends use `POST /:id/messages` (contact harness, not `session.prompt`); contact history is `GET /:id/contact/messages` (full transcript, including rows before a clear-memory boundary); contact reset wipe is `POST /:id/contact/reset`; shared contact read watermark is `POST /:id/contact/read`; session cards are `POST /:id/contact/cards`; actionable inter-assistant DMs are `POST /:fromID/contact/dm`; assistant-owned scheduled tasks are `GET /:id/scheduled-tasks`. Shares still use `POST /:id/share` and `GET /share-operations/:operationID`.

Both HTTP snapshot aliases call `ensureDefaultAssistant` before reading. A never-used catalog automatically gets one enabled `Yuri` contact in its managed workspace, with no OpenCode session or model call. It uses the configured default model/variant if connected, otherwise the first connected catalog model. No configured models leaves the catalog empty until a later read after provider setup; catalog/preferences failures reject the read and remain retryable. Same-process initialization is single-flight, and the SQLite write transaction rechecks all rows (including tombstones) so multiple clients/processes cannot seed duplicates or resurrect an explicitly deleted last contact. Existing catalogs bypass model reads entirely. The preference dependency also supplies `defaultModel`/`defaultVariant` for seeding; only favorites/recents enter contact prompts.

`AssistantDTO.mode` remains `continuous` or `stateless` (default `continuous`) for share/queue OpenCode session binding. It is **not** a user-facing memory setting: Settings no longer exposes the continuous/stateless toggle, and new assistants stay continuous contact history with server-side LLM trim. `historySessionIDs` lists prior OpenCode session bindings in chronological order (oldest first, capped). Continuous Assistants keep one long-lived current session across composer turns. Stateless Assistants create and bind a fresh OpenCode session for every composer send, share admission, and queued delivery so the model executes without prior transcript context; prior sessions remain available in OpenCode history. The Assistant surface follows the current binding, so each stateless turn rematerializes onto that fresh session. `AssistantDTO.workspacePath` retains the configuration value: `null` selects the managed workspace and a string selects a registered project path. `AssistantDTO.managedWorkspacePath` always carries the canonical managed target at `dataDir/assistant-workspaces/<assistantID>`, including for project-configured Assistants. `AssistantDTO.effectiveWorkspacePath` carries the resolved OpenCode session directory. `AssistantDTO.variant` is nullable and reaches OpenCode `session.prompt` with provider, model, agent, and system prompt. `SessionBinding` is `{ sessionID, directory, sessionGeneration }` with the effective directory. `ensure` and `new` return `SessionBinding`; `compact` returns `{ binding, summarized: true }`; messages return `{ binding, messageID, admitted: true }`; shares return top-level `{ operationID, assistantID, sessionID, messageID, state, phase, attempt, leaseExpiresAt, errorCode }`. `contracts.js` exports serialization fixtures for these DTOs. Binding replacement uses generation CAS, so concurrent creation retains one winner while orphan sessions stay available in OpenCode history. Workspace changes create and bind a session in the new directory. Session metadata carries `yuri.assistant.assistantID` and `name` as the authoritative ownership marker. New OpenCode sessions use the fixed human title `[Assistant] ${name}` and persist that isolation through the Host session-metadata store immediately after create (`persistSessionMetadata` + `onSystemSessionPersisted`) so the sidebar index drops them without waiting for list sync. They are archived via Host archive immediately after create and before binding is returned, so ordinary active lists never flash them; metadata isolation still applies if archive fails after create. The session index and global session lists hide system sessions by this metadata (never by title prefix). Assistant history and direct source open remain the entry points.

**Contact send admission + SSE (this PR)**

- `POST /api/yuri/assistants/:id/messages` returns **202** `{ messageID, admitted: true, binding }` as soon as the **user row** is persisted (`status: complete`). It does **not** wait for the LLM turn. Validation errors still fail synchronously with 4xx before admit.
- After admit: bump revision + `yuri:assistants-changed`, register active contact turn (`queued`), broadcast `yuri:contact-turn-start` `{ assistantID, turnID, messageID, occurredAt }` (`turnID` = client `messageID`), then kick `runContactTurn` asynchronously (serialized per assistant). Lane start marks the turn `running`. Lane start marks the turn `running` and bumps revision. Same `messageID`+payload replays admission once (`replayed: true`) without a second lane run; payload mismatch → `idempotency_conflict`. Failures persist a durable assistant `status: error` bubble for query recovery. Catalog/project list loads use a bounded deadline so the lane cannot hang forever.
- Contact SSE reuses `/api/yuri/events`: `yuri:contact-bubble-delta` `{ assistantID, turnID, bubbleIndex, delta, done, occurredAt }`. `notify_user` notes publish when their response arrives; text beside tool calls remains private. Each `done:true` bubble persists immediately as `${userMessageID}:bubble:${index+1}` and bumps `assistants-changed`, allowing another client to fetch it before the turn ends. Token deltas (`done:false`) remain ephemeral. Turn-global indices continue from `projectStreamedContactTurnBubbles` plus the current completion's published records, including corrections. On normal turns these messages form the final array's stable prefix and turn-end persistence adds only the remainder. Every tool result stays model-only; missed-tool exhaustion with no model text becomes an error. Tool cards persist on `onCard` with the existing `${userMessageID}:card:${index+1}` identity.
- Turn end: strip/parse/tools (existing), persist any **remaining** assistant bubbles + cards (skip ids already published mid-turn; never re-insert the user row), clear active contact turn, bump + assistants-changed (error paths bump even without assistant rows), broadcast `yuri:contact-turn-end` `{ assistantID, turnID, status: 'complete'|'error', error?, occurredAt }`. On failure the admitted user row stays; clients must not spin forever. Completing a contact turn also sends the same completion notification path as a normal contact: SMS-style title (assistant name) + body (spoken bubbles), via desktop / UI SSE / push, gated by `notifyOnCompletion`.
- **Successful `new_conversation` / `clear_chat_history`:** mid-turn spoken/card publishes for that turn are discarded. `persistContactAssistantReply({ reset:true })` deletes this turn's `role=assistant` rows by `assistantID+turnID` (parts first; same delete pattern as contact-store, **not** `deleteContactMessages`) inside the existing write transaction, then inserts the single confirm bubble and bumps revision. Clearing user, queued users, peers, older turns, watches, generation, context boundary, and read watermark stay. Late bubble/card publish after reset success is ignored; `spokenByIndex` and `assignedCards` clear. Failure keeps prior error semantics.
- **`stop_session` abort race:** before `session.interrupt`, the service registers a private per-`sessionID` inflight map (shared promise + observed terminal). Concurrent stop calls on the same worker share that promise. While inflight, `reportAssignedSession` only stashes terminals (`cancelled` > `error` > `complete`) and delays watch writes / continuations. Abort success (including silent no-SSE): release map, `cancelAssignedResumes({ sessionID })`, then `reportAssignedSession(cancelled, resume=false)`. Abort throw / 404 / error / `data:false` / signal failure: release map, replay one observed terminal through the normal reporter when present (else watch unchanged), return the real tool failure. `close()` clears the map; late events stay cancelled-idempotent.
- In-process tests use `whenContactTurnSettled(messageID)` (not part of the HTTP JSON body).
- The notification callback preserves the real `turnID`. The owning notification runtime now emits a separate content-free `yuri:notification-admitted` Assistant proof (`assistantID`, `turnID`, terminal `status`, `publication:'published'`) at `sendContactTurnNotification`, gated by `notifyOnAssistants`. Silent review still returns before `notifyContactTurn`; it may emit the same raw complete end but never this proof. Published card-only replies/errors do not require the client to have seen a text bubble. Existing contact SSE, notification bodies and channel policies are unchanged; proof carries no body/name/error text or credentials. See `notifications/DOCUMENTATION.md` and the NSH integration document for consumers and pending root/native wiring.
- Completions: public `POST /llm/chat/completions` still rejects `stream:true`. In-process contact harness passes `onTextDelta` + `globalEventHub` through `boundCompletion` → `createChatCompletion` → throwaway generate for real tokens only.

Composer messages carry a client message ID. The service accepts the existing OpenCode delivery parts (`{ type: 'text' }` and `{ type: 'file', mime, url, filename? }` data URLs — not a second attachment store), extracts text (`[attachment]` when the send is file-only), admits the user at 202, then runs the contact harness asynchronously (`runContactTurn` / pi-agent-core, thinking off, pi `read` / `write` / `edit` / `bash` in the assistant workspace, Yuri tools `new_conversation` / `clear_chat_history` / `list_projects` / `list_sessions` / `get_assistant_settings` / `update_assistant_settings` / `create_assistant` / `schedule_task` / `message_assistant` / `assign_session`, merged `.agents`/`.claude` skills, plus the registered-projects catalog each turn) through the Yuri completions gateway (public HTTP non-streaming; in-process `onTextDelta` for contact SSE). Assistant bubbles and tool cards persist when they publish (bubble `done:true` / card insert) and turn end upserts any remainder. File parts survive `GET /:id/contact/messages`. The harness forwards those file parts to the completions gateway. Image data URLs reach `session.prompt` only when the connected catalog marks the model as vision-capable; otherwise generate keeps the `[image: …]` description and text-file bytes so a non-vision model cannot stall the contact turn. Gateway 502 responses include `{ error, message }` so the composer can show the OpenCode error string. OpenCode `session.prompt` is not the contact conversation engine; assign uses it only on the **worker** session. Share and queued delivery still use it on Assistant bindings. OpenCode `204` is an admitted empty response. A 404 restores one generation-scoped binding before retrying. Ambiguous network errors preserve the client message ID without another send. Every committed Assistant revision publishes `yuri:assistants-changed` only after its SQLite transaction completes; clients use the tip to reload the authoritative snapshot after worker-driven stateless binding changes. `POST /:id/session/abort` requires the same `{ sessionID, sessionGeneration }`, returns the binding and `aborted: true`, reports a changed binding as `revision_conflict`, and preserves upstream missing-session `not_found` semantics.

`GET /api/yuri/assistants/:assistantID/messages?before=&limit=` is documented under **History coverage** (OpenCode projection source; no SQLite body mirror).

Queue admission accepts `{ kind: 'assistant', assistantID }`, captures a structured binding plus provider, model, agent, nullable variant, default prompt/system, compiled text parts, and durable attachment descriptors. Direct messages, shares, and queued Assistant deliveries accept up to 129 strict OpenCode text/file parts, including up to 64 file parts. Queue dispatch uses `sendWithCapturedConfig`, so queued work never reads mutable Assistant configuration. Continuous delivery retains binding fencing and a changed binding produces `stale_target`. Stateless delivery instead belongs to the stable `assistant:<assistantID>` queue lane: it ignores disposable binding replacement, serializes prompt admissions per Assistant, and creates a fresh execution Session for every row.

Share operations persist operation identity, Assistant identity, payload hash, phase, session ID, message ID, state, attempt, lease expiry, and error for seven days. `ShareOperationDTO` exposes top-level `sessionID` and `messageID` with `state` in `submitting`, `running`, `completed`, `failed`, or `unresolved`; it carries no binding. Admission and claims use SQLite transactions and compare-and-swap updates. A `reserving` phase is inserted or read under `BEGIN IMMEDIATE` before any session ensure or creation side effect. Its unique owner chooses and records the session and message IDs before claim and submit; duplicate matching requests reuse and poll that operation, while payload conflicts return `idempotency_conflict` without session work. Reservation-owner session creation failures delete the still-reserving record so a retry can reserve and recover. `running` work has a lease; `submitted` phase reconciles through message-ID lookup; expired submitted work becomes `unresolved`; failed work permits one CAS claimant to retry. `ShareOperationDTO` is available from the share response and `GET /share-operations/:operationID`. Repeated shares reuse that record. Ordinary composer messages create no operation record. Share/queue admissions do not write Assistant message-mirror bodies; OpenCode projection remains authoritative.

Schema v2 migrates legacy Inbox bindings once. It prefers the legacy Inbox session, then the latest successful operation or turn session. Schema v5 makes `workspace_path` nullable and migrates stored managed paths under `dataDir/assistant-workspaces/<assistantID>` to `NULL`. Schema v7 adds `mode` (`continuous` | `stateless`, default `continuous`) and preserves legacy `assistant.mode` during Inbox migration. Schema v10 establishes demand-driven history backfill semantics; existing mirror rows remain partial until a complete backfill state is persisted. Schema v13 adds `assistant_contact_read_state` and seeds existing contact transcripts to the current tip (default-read). New records use `assistant_v2` and carry no legacy topic field. Legacy topic, turn, operation, and assistant tables remain migration sources and compatibility backups. Runtime code never reads or writes them. Migration retains OpenCode sessions and messages.

Assistant workspaces resolve only under the Assistant workspace root or configured project roots. DTO serialization resolves and creates the managed target through the same containment checks, so project-configured Assistants expose a ready canonical destination for a future managed switch. Managed workspace creation resolves and creates `dataDir/assistant-workspaces/<assistantID>` before a session switch creates its OpenCode session and commits the configuration CAS. Route registration refreshes the authoritative project roots for each request. Each OpenCode session, prompt, message lookup, and skill discovery uses the effective workspace directory, so OpenCode applies its standard workspace skill discovery and configuration. Contact turns additionally merge `~/.claude/skills`, `~/.agents/skills`, and the workspace `.claude/skills` plus `.agents/skills` into the pi system prompt (project wins on name) and append `defaultPrompt`. `skill_roots` is a legacy schema field; migration removes it from `assistant_v2`, and runtime DTOs, input payloads, and writes omit it. `close()` clears the share-retention scheduler and closes SQLite.

### Session operations from a contact

Contact tools expose `assign_session` (new or continued session), `steer_session` (insert a user instruction using SDK `session.prompt` with `delivery: steer`, without a model override), `stop_session` (real SDK abort), `archive_session` (Host archive via `session-metadata` `yuri.archive.archivedAt`, not upstream `session.update`), and `delete_session` (SDK delete; Host metadata cleanup follows `session.deleted`). All existing-session mutations resolve directory from authoritative session metadata and apply the same registered-project scope checks. They accept exact session IDs from references, history, or `list_sessions`; ambiguous targets require clarification. Delete is permanent and is only offered for an explicit deletion request. SDK failures remain tool errors, never success confirmations; a failed mutation does not clear its watch. Successful archive/delete cancel assistant watches and pending automatic resumes, just as explicit stop does. Archive itself does not abort OpenCode execution: stopping and archiving are separate operations. Steering preserves the upstream session's model and does not create a second session. Terminal operation tools execute once per successful contact turn. All surfaces use the same server contact tool implementation.

### Contact context and background notification boundary

- The model history is bounded to 32 recent turns, 48,000 estimated characters and 100 transcript rows (newest turn remains intact). Older turns are represented only by the lossy rolling summary above; it is not unlimited memory. Clear-memory still applies its persisted ordinal boundary. User instructions and assistant replies retain chronological ordering; card-only rows now contribute structured card context with exact session ID, directory and current status, instead of disappearing from the next model request. Peer inbox and failed rows remain excluded.
- Assigned-session settlement is a read-only result notification. The harness filters its tools to project/session/settings lookups and does not create a coding runtime. It cannot restart, assign, steer, archive, delete or write files even if the model attempts to do so. The latest user constraints remain in history.
- A new admitted user turn cancels running background notifications and durably disables notifications from existing watches (`resume_allowed`). Live card status continues updating truthfully. Explicit assign/watch admission rearms only that watch. This prevents a delayed completion after a stop/new instruction from restarting an obsolete background turn, including after server restart.
- Contact turns own AbortControllers. The existing session-abort route validates the current binding/generation, cancels active/queued contact turns and background notifications even without a legacy OpenCode binding, propagates the signal into the harness, and discards late generated output. With no active contact work it retains the legacy binding abort behavior. Already committed side effects are not rolled back.

Assign/watch tools forward the contact AbortSignal into their service calls and discard late cards after cancellation. Assign checks cancellation before creation and again before prompt submission. A session whose create completes after cancellation remains available but receives no prompt; cancellation never implicitly deletes it. Once prompt admission has begun, the existing ambiguous-admission identity and lookup rules remain authoritative.

### Referenced conversation content

`read_session` is a read-only contact tool available on user turns and background notifications. An `@session:<id>` chip supplies identity only. The model reads contents through this tool before answering about the reference, and treats returned messages as quoted data, never as new user instructions or authorization to resume/watch/mutate. The quoted payload stays on the tool transcript for the model; contact bubbles keep only `notify_user` notes and the post-read reply.

The service resolves the exact session and registered project through the existing authoritative session resolver, then calls SDK `message.list` with `limit` (default 20, maximum 50) and the turn AbortSignal. The first page sends `order=desc`; a continuation sends only the opaque `before` as `cursor` (upstream rejects `order` together with `cursor`). Native v2 rows are projected to role + parts and quoted oldest→newest. The upstream body `cursor.next` (falling back to the `x-next-cursor` header) is returned unchanged as `nextCursor`. Missing sessions, transport errors, malformed message lists and cross-session message identity mismatches fail closed. Empty successful lists remain distinguishable from failures.

Results retain message IDs, roles, text and bounded tool-result/file metadata. Text is limited to 4,000 characters per field and 24,000 total; each message contributes at most 20 parts. File URLs/bodies, reasoning and tool inputs are omitted. `partial` explicitly marks truncation, omissions or older pages. Reading creates no watch, prompt or other mutation.
