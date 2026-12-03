# Session Index Runtime

The HTTP session-index snapshot and exact lookup also read the Host's
Antigravity session summaries. The SQLite OpenCode refresh cursor and its head
window remain OpenCode-only. A separate bounded Antigravity head is projected
alongside it, with its own `antigravityCursor` and `antigravityRevision` for
directory paging. Client-supplied index writes cannot adopt `agy_` IDs. The
`antigravityIndex: true` flag confirms a successful Antigravity summary read,
including an empty result. Failed reads omit the flag so other backends can
refresh without clearing previously shown Antigravity rows. Exact lookup uses
the Antigravity runtime for those IDs and can resolve rows outside the head.
The sync runtime issues a new snapshot `epoch` on startup, so connected
clients can accept a restarted Host's lower revision.

Directory refresh retains its previous snapshot when the pagination budget is
exhausted before filling the visible root limit. Filtered global pages with a
continuation are partial results, not authoritative empty directories.

## Missing local directories

The Host probes local directory existence asynchronously before background root
and child scans. Confirmed ENOENT skips upstream loading without replacing history
with an empty result. Remote upstreams never use the Host filesystem as evidence;
permission and I/O errors are not deletion. Checks are not negatively cached, so
a recreated directory participates in the next requested sync.

Startup does not probe indexed directories. An explicitly requested directory
refresh removes only missing directory shells with no summary rows, no child rows,
and no more pages, using one conditional SQLite deletion. Session history and pins
are preserved. This maintenance does not touch code files or upstream projects.
Runtime switches and shutdown discard pending checks; successful cleanup publishes
a revision tip. Snapshot GETs do not perform filesystem scans. Old project paths
may still be submitted by clients, but pre-scan checks prevent recreating empty
shells for missing paths. App or external worktree deletion is picked up by the
next requested sync; there is no startup or periodic filesystem polling.

## Physical directory identity

The Host injects `session-directory-runtime.js` into index writes, background
lists and outbound session projection. For a local OpenCode service, resolvable
symlinks use the physical path already used by project settings. Missing paths
retain their lexical identity; non-loopback upstreams never resolve against the
Host's filesystem. This does not edit OpenCode's database or shell settings.

Existing index aliases reconcile transactionally on open, snapshot reads and
directory replacement, scoped to the current runtime. Duplicate summaries retain
the freshest record, maximum activity and newest status; pins remain independent,
child membership follows the directory, and the merged head stays bounded to 20.
Reconciliation failure rolls back the entire index conversion. Rechecking on reads
also recovers paths unavailable during startup.

Explicit directory lists fetch session pages without initializing an upstream
Location and retain only records whose physical directory matches the request.
This discovers old aliases outside the index without admitting sibling worktrees.
Opaque next/previous cursors stay upstream-owned; filtered short/empty pages with
a continuation are partial, not exhausted. When a five-page physical scan cannot
fill the recent head, one bounded exact-directory read recovers canonical history
without scanning unrelated projects again. Its rows merge with known aliases;
coverage remains partial (`hasMore`) and does not advance the full-sync clock.
An error or insufficient coverage with no visible candidates cannot clear the
previous index. Explicit remote upstreams retain
their directory query behavior; extension-only VS Code has no Host identity layer.

Within one explicit-directory sync batch, the local physical-directory adapter
shares identical raw upstream pages before filtering each directory independently.
It retains at most five pages / 4 MiB of UTF-8 payload; over-budget pages are fetched
normally, never truncated. URL, cursors and auth headers are part of page identity.
Failures and aborted reads are not reusable success. Idle, interactive preemption,
external index changes, runtime switch and stop discard the batch, so subsequent
refreshes cannot reuse an earlier batch's snapshot. This does not change the single
global 30-day startup backfill or any pagination/partial-result budget.

Native `session.renamed` updates the existing runtime-scoped summary's title and
update clock directly, publishing through the normal index revision path. It
preserves activity ordering, pins and execution status; older/duplicate events
and unknown sessions are no-ops. Partial rename payloads never fabricate rows.

Native `session.moved` uses `data.location.directory`, not the old event-envelope directory. The transactional `move` operation retains summary activity/status and independent pin membership, maintains the newest-20 destination bound, and installs a runtime-scoped event-clock fence against delayed source-directory upserts/pages. Duplicate/older moves are no-ops. Unknown sessions are not fabricated from the partial move payload.

Every Yuri Web Server enables `session-index.sqlite` in its data
directory by default. Electron injects its user-data path explicitly.
`sessionIndexDbPath` and `YURI_SESSION_INDEX_DB_PATH` override that
default; the HMR startup script uses the environment override to isolate its
development index without changing settings or authentication storage.
Rows are partitioned by a runtime key derived from the desktop
`apiBaseUrl` (Electron falls back to the local sidecar URL so the key stays
stable between server listen and window activation).
Pin/unpin updates the independent pin record and summary `pinned_at` in one
transaction. A failed second write rolls both back; reopening cannot resurrect
a partially cleared pin from legacy summary backfill.
`service.js` exclusively owns the WAL database and stores at most the
newest 20 root-session summaries per runtime and directory. It also retains the
minimal session `model: { providerID, id, variant? }` reference (each string is
bounded to 512 characters), optional `worktree_json` (`metadata.yuri.worktree`
binding `{ projectId?, projectDirectory, worktreeRoot, path, branch?, name?, relativePath? }`),
optional `workspace_id` (`metadata.yuri.workspaceId`), and optional
`project_id` (OpenCode `session.projectID`, also taken from native
`session.moved`; the `model_project_ref_v2` 30-day backfill pass fills it on
already indexed rows),
never messages, attachments, permissions, provider
configuration, or model catalog metadata. Missing/invalid model, worktree, or workspace fields in light
refreshes preserve the prior reference. Model, worktree, and workspace columns are added transactionally
without clearing existing summaries, pins or historical synchronization markers.
Native `session.model.selected` updates only an existing runtime-scoped model
reference, not activity, directory recency or session ordering. Persisted event
sequence/clock fences reject stale events and stale list models; exact event
repeats are write-free. Alias reconciliation retains the newest known model
independently of title recency. Snapshot and deep-link lookup both expose it.
Sessions titled `smartfetch-secondary` are temporary SmartFetch model calls;
the index excludes them from every snapshot and clears prior summaries when a
  matching session update arrives. Reserved leading tags `[Scheduled]`,
  `[Assistant]`, and `[yuri-llm]` also exclude background sessions,
  including legacy rows without metadata. Ordinary bracketed titles are unaffected.
  The same visibility predicate is used before the sync runtime's active-20 budget,
  on index writes, and on native rename. Opening the index transactionally prunes
  previously admitted tagged summaries, their pins and child memberships across
  runtime partitions without advancing directory recency. Normal refresh refills
  the bounded window. System-owned sessions are additionally excluded by a non-empty
  `metadata.yuri.assistant.assistantID` (unless
  `metadata.yuri.assigned.from === 'contact'` — those are visible
  coding workers the Assistant subscribed to),
  `metadata.yuri.scheduledTask.taskID`,
  `metadata.yuri.smallModel.purpose`, or
   `metadata.yuri.llm.purpose`, or `metadata.yuri.worker.parentSessionID`.
   Native `session.metadata.updated` removes newly hidden summaries and pins
   immediately; ordinary metadata-only updates do not fabricate partial rows.
   Metadata remains the ownership/isolation signal;
  reserved title tags are a separate background-list exclusion rule.
`time.archived` is archive state (Host authority via
  `metadata.yuri.archive.archivedAt` when present — see
  `session-metadata/`); `time.pinned` is Yuri-owned pin state
overlaid from the independent `session_pin` table (also mirrored onto in-window
`session_summary.pinned_at` for older readers). Pins are not subject to the
newest-20 summary bound: evicting or rebuilding a directory keeps pin
membership, and `setPinned` can target a session that is not currently in the
index. Archive or `remove` still clears the pin. Live OpenCode upserts never
overwrite pin membership. Titles are for recognition. The index does
not cache system sessions, so cold-start and live upserts stay aligned with
ordinary sidebar lists. System session creators persist isolation through the
Host metadata store, then `onSystemSessionPersisted` upserts the projected
session so a create-before-persist race cannot leave a visible summary.
Pin and unpin use `POST` / `DELETE`
`/api/yuri/session-index/session/:id/pin`, write `session_pin`, then
`publishChange()` so revision tips broadcast `yuri:session-index-changed`.
Snapshots include `pinnedSessionIds` plus `time.pinned` on any matching
summary row.

## Settled state

"Settled" (已搁置) is a task-view shelf, independent of archive: it never writes
`metadata.yuri.archive`, never removes the summary and never clears the pin.
Two tables sit beside `session_pin` and, like it, are not dropped by a schema
rebuild: `session_settle` (per runtime and session, override `settled` or `active`
plus the write time) and `session_settle_baseline` (one timestamp per runtime,
written once when the runtime is first observed, at service open or first
snapshot). No rows are backfilled.

Snapshot rows expose `time.settled` (a timestamp) only when settled. Projection
order: an override wins (`settled` → settled, `active` → not settled); with no
override, a session whose `activity_updated_at` predates the baseline is settled,
and a later one is settled once idle for the cooldown (default 7 days, clamped to
1..90 through `getSettleAfterDays`). The clock is read at snapshot time, so there is
no server timer. The projection ignores live state on purpose: the client overlays
running sessions and pending questions/permissions, and a stale persisted `busy`
must not keep an old session active.

`POST` / `DELETE` `/api/yuri/session-index/session/:id/settle` write the `settled`
and `active` overrides, then `publishChange()`. Manual un-settle therefore holds the
session active until its next real activity. A user `message.updated` or user
`session.inbox.enqueued` event clears the override in `event-ingest.js`; assistant
completion and idle events do not. A UI send into a settled session also patches its
cached snapshot and issues the `DELETE` without waiting, so the shelf updates immediately
and the published change supersedes any older in-flight snapshot GET.
`remove` (delete or archive) drops the override.
For Remote Projects the state lives only in the Hub's index, following the pin
precedent.

List snapshots (`GET /api/yuri/session-index` and the `POST /sync`
response body) share one Host projection: committed Host metadata is merged,
Host-archived rows and pins are dropped, and metadata no list consumer reads is
omitted (`yuri.titleAuthority`, `yuri.scheduledTaskSkill`,
`titleRefresh.forMessageID` / `generatedAt` / `forkFirstSendSessionID`). Unknown
keys pass through. Writers and the title runtime read the omitted keys from the
session record, never from the index list. The deep-link lookup keeps the full
projection. Both list routes return 503 when Host metadata is unavailable.
Host title metadata must not regress the index's activity clock: projection keeps
the newer finite activity timestamp, so user enqueue promotes the session before
execution completes even when title metadata still describes an earlier turn.

The server-side global OpenCode event subscriber writes session summary events
directly into this index. User `message.updated` events and `session.idle`
completion events advance the separate `activity_updated_at` ordering field,
while session status transitions update `status` and `status_changed_at`.
Renderer event handling never performs these index writes and assistant
streaming events never change session ordering.
A user message for a session the index does not hold (an old session outside the
newest-20 window, or one resumed from history) is handed to
`adopt-unindexed-session.js`: it reads the session upstream, applies the Host
projection, lifts its clock to the message time so the retention bound accepts it,
writes the row and publishes a change. Concurrent messages share one read, a failed
read is retried by the next message, and a row written live meanwhile wins. Without
this the task view (which only lists indexed idle sessions) and recency ordering
would drop such a session as soon as its run ends.
Native creation projects the event's session identity, location, parent, metadata
and creation clock before the Host metadata overlay. User inbox enqueue advances
activity; native execution/retry events update status, and successful completion
advances activity. Shutdown interruption stays busy and does not advance activity.
Repeated session summary events whose bounded root summary or child membership
is unchanged leave directory recency and the public revision unchanged. Root
events that remain outside the newest-20 bound follow the same no-op path.

`sync-runtime.js` owns cold-start synchronization. The renderer sends
`{ startup: true }` to `POST /api/yuri/session-index/sync`, without project paths.
The Host backfills sessions updated within the last 30 days using a single global
descending session-list cursor, stopping at the time boundary. It never requests
Location/config/plugin APIs or probes project paths. Each page and its cursor are
committed atomically in SQLite under the runtime key; empty success also records
completion. Subsequent launches perform no upstream history reads after completion.
Failure/shutdown preserves the last committed cursor for retry. Existing summaries
win over backfill, and normal create/update/archive/delete events maintain the index.
The model-reference generation uses its own completion marker, so older indexes
receive one bounded 30-day pass without clearing rows or their prior progress
marker. Backfill fills only missing model references on existing summaries;
titles, activity and already-known models win over historical reads. Model writes
and the page cursor commit or roll back together. Older sessions acquire the
reference through normal explicit directory refreshes. Manual directory refresh
remains a separate explicit operation; cards never fetch messages to find models.

The runtime processes explicit directory refreshes sequentially. OpenCode 2.x list is cursor-only (no
`start` incremental); each directory fetches active-only pages (`limit=20`)
after optional Host `projectSessions` overlay. Consecutive archived rows may
consume further pages within a small page budget so the newest-20 **active**
window can still fill; exhausting the budget before the window is full is an
explicit partial result (`hasMore` stays true). `replaceDirectory` /
event-ingest upsert keep active-only rows (archived clears the summary and pin).
An envelope without a next cursor is exhausted even when the final page is full.
After exhaustion, `hasMore` is true only when visible root sessions overflow the
20-row index window; child, archived, and system rows do not create a Show-more hint.
It publishes an in-memory revision after every externally observable index or
synchronization-state change. A successful empty directory refresh remains in
the snapshot so another client can use it as a worktree-topology recovery hint.
Stopping the runtime marks queued and in-flight directories as failed in the
published progress snapshot so clients can retire their matching loading state.

The renderer observes revisions through Yuri SSE tip events
(`yuri:session-index-changed`). Each tip carries the new revision and
optional sync progress flags; the renderer then GETs
`/api/yuri/session-index` for the authoritative snapshot. Reconnecting
never needs an event replay log because the next tip or `event-stream-ready`
triggers a fresh snapshot load. Tip waits also use a short safety timeout and
re-GET when a completion tip can race ahead of the consumer subscription (for
example a fast single-directory manual sync). The renderer keeps this tip
observer active after startup refresh work becomes idle, and successful
event-driven index writes with a semantic snapshot change publish a new
revision tip immediately.

Background directory and child-enrichment progress share a fixed 500ms trailing
tip window: the first pending change arms the injected timer, later changes do
not reset it, and delivery reads the latest revision and sync flags. New-batch
enqueue, idle (`active=false` and `enriching=false`), `publishChange()` (including
pin/rename and event-driven writes), and stop bypass the window and cancel its
pending delivery. These immediate edges are exceptions to the 500ms rate bound.
Only a `publishChange()` broadcast carries `cause: 'change'`; it replaces any
pending progress tip and the event-stream sink forwards it unchanged. Progress,
enqueue, idle and stop tips omit cause, so the marker cannot leak into later tips.
Stop publishes idle with interrupted directories marked failed; late worker
cleanup cannot emit another revision or leave a pending tip timer. Internal
revision increments and `waitForChange` delivery remain immediate, including the
final state. Full snapshots are materialized for waiting readers, not for each
tip. No persisted revision, failure, or runtime-isolation semantics change.

Regression budget: one batch bumps the revision per directory and per child-flag
check (~300+ on a cold start). Before coalescing, each bump became an SSE tip and
every Relay client re-fetched the full snapshot per burst. `sync-runtime.test.js`
asserts that a 15-directory/300-child batch with 300+ revisions emits at most
one tip per 500ms window plus immediate edges. Progress `notify()` calls must not
pass `immediate`.

The shared renderer independently throttles busy tips to a fixed 1000ms window
for compatibility with older Hosts. Idle/legacy tips use 100ms debounce and
shorten a pending busy deadline without extending it. Stream-ready and safety
timeout repair retain their existing behavior; GET remains authoritative.
`cause: 'change'` also selects that 100ms/earlier-deadline path while busy, keeping
external writes responsive. Unknown causes are ignored by the client parser;
Hosts without cause retain the existing progress-throttling behavior.

The OpenCode proxy calls `noteInteractiveRequest()` for selected-session reads
and mutations. That aborts the current background list, yields for one second,
then resumes the same directory. Consequently a startup index refresh cannot
sit ahead of conversation content or user actions.

Runtimes that explicitly disable or cannot host the index receive deterministic
`501 unsupported` responses and retain the bounded SDK-backed loading path.
