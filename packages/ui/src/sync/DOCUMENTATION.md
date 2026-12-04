# Sync architecture, event handling & store update rules

## Explicit Remote Project state

`createRemoteSessionState(registry, location)` owns a remote Location's Query
transcript, native prompt/inbox and visible content demand. It never switches the
global runtime or replaces the local SyncProvider binding. Create it once per
registry/Location/logical scope revision and dispose it when that owner changes;
the Host's `scopeGeneration` authorization/descriptor identity fences old HTTP, SDK
and durable commits. Physical wire `generation`, connection state and
`lastConnectedAt` are live transport metadata, not the logical request scope:
opening/closing a zero-reference short HTTP connection must not cancel its own
bootstrap or rebuild Model/files/git consumers. Actual scope revocation still
replaces their captured entry; wire generations independently reject stale events.
First admission of an authenticated instance identity also replaces the unpinned
entry and advances its Query scope. A replacement remote repository cannot reuse
the disposed predecessor's pending transcript/metadata Query functions; stable
durable keys still retain the same Host/Location drafts and cached content.
Creating state performs no network/subscription/timer work. `observe(sessionID,
onError)` seeds the transcript and retains the shared content lease; multiple
views of the same session share one listener and lease until the last leaves.
It consumes events from the existing Hub channel, not another socket.
Global transport ingress bridges Host aggregate envelopes into the existing Yuri
event bus before local normalization; they never enter local transcript reducers.
Global stream ready/reconnect uses the remote runtime's distinct
`global-event-stream-ready` notification to recover leases without refetching local
product state. The native-capture regression exercises this production ingress,
not a mocked event-bus emit, and preserves logical scope revocation and physical
wire event fences independently. Hosts missing the new field conservatively retain
legacy fencing; missing-token unavailable rows revoke an already-known scope, and
late snapshots cannot resurrect a retired authorization token.
The optional third `onRecovered` observer callback runs only after the full
content/inbox/metadata refresh succeeds. Views clear observation errors there,
not unrelated failed-mutation errors.

Remote repositories register under the full `locationKey` separately from the
local binding. `getTranscriptRepository(location)` and `transcriptScope(location,
sessionID)` resolve them explicitly. Initial/older/refresh/retry/materialization
and purge runtime entrypoints accept `string | HostLocation`; strings retain
their existing local meaning. Unbound remote Locations never fall back to the
local repository. Imperative `getSyncMessages` and materialization readers accept
the Location; remote `getSyncParts` additionally requires the owning session ID.
Remote rendering must pass the repository and its scope explicitly rather than
call an old local-only observer with just the physical directory.

The repository Query transport includes Hub/Host/Location/logical scope revision;
durable partition uses stable Hub+Host identity. Physical directory remains raw
at every HTTP/SDK boundary. The runtime durable selector accepts `location` and
always chooses client IndexedDB for a Remote Host, even in local Electron; remote
generation cleanup also skips HTTP/SQLite. Authority inbox retirement uses the
same remote session key, so it cannot clear a local session's queue chips.

`session-prompt-api` and `session-inbox-query` accept an optional resolved
`HostRuntimeEntry` as `scope`. Prompt, reconcile, interrupt, inbox GET/PATCH/DELETE
use its fenced transport and raw directory. Overlay, terminal receipts and
compaction barriers use `locationSessionKey`; received inbox items retain their
Location while wire session IDs stay raw. `applySessionInboxEvent(event, scope)`
is the remote event seam. Native queued inputs do not change the session's
model/agent on enqueue; direct sends use the captured selection and authoritative
remote session record. `createRemoteSessionState.send` rejects disconnected
Hosts. Remote bodies never enter Yuri's Hub-owned queue: that queue's admission
boundary rejects explicit remote `scope.location` or `scope.hostId` before staging,
upload or POST. Do not erase that identity and then invoke a local queue fallback.

Draft key factories accept an optional `location` alongside transport identity.
Their existing owner field carries the remote session key through metadata and
IndexedDB blob references, with no schema migration and identical local keys.
Selection-store model/agent/variant reads and writes accept an optional final
Location argument; remote choices never fall back to a bare session ID or update
the local `lastUsedProvider` preference.
Remote draft selections use `REMOTE_NEW_SESSION_DRAFT_ID` under that same Location
key. The remote composer subscribes to its own saved model/agent/variant, so an
unmount while switching projects does not reset the draft's selection or borrow
the local default. Directory and Host changes resolve separate saved selections.

`remote-input-store.getRemoteInputStore(location)` owns the production remote
composer's separate, per-Hub draft store. Its namespaced metadata sink and default
IndexedDB attachment driver use a stable Hub durable transport; Host/directory
and raw session remain in the draft owner. LAN/Relay endpoint identity still
fences HTTP/SDK work but does not move or delete these client draft partitions.
If the remote draft attachment database cannot open, readable metadata can
still hydrate and save text. Existing attachment references are preserved, and
attachment reads and new blob writes still require the real database.
Native/menu/worktree initial text uses `seedRemoteDraft`; programmatic input and
preset submission use the explicit Location pending-composer bridge, never the
retained Hub's singleton draft or pending fields. Real Chromium document reload
evidence covers the current factory and attachment bytes, not packaged mobile
or network lifecycle acceptance.

`remote-input-store` partitions durable metadata and blob databases per Hub,
with stable `remote-hub:` transport keys independent of LAN/Relay fingerprints.
Location and draft/session identities remain part of every draft key. Its
explicit store is injected into the real composer and inbox edit CAS; native
seed/pending-input/preset entrypoints must use this owner, never the Hub singleton.
Each blob coordinator reconciles only its Hub database, not local or other-Hub
references. Network operations retain the current logical authorization scope fence.
If the runtime changes while attachment reconciliation initializes the draft
store, that hydration cannot publish its snapshot. A retry reuses the committed
durable baseline and re-reads metadata for the current runtime.

Production primary chat now mounts this entry through `RemoteChatContainer` and
`RemoteChatContext`; concurrent primary/context-panel views share one state per
registry entry. Its metadata Query reads session identity, live status, permissions
and forms separately, preserving each successful snapshot through unrelated read
failures. Native execution and status events update live activity; terminal events
and content-demand reconnect refresh authority. Permission/question/form responses
use the same captured Host. Recovery reads native `/session/active` through
`getSessionActive` and the per-Host connection-scoped active Query; a validated
empty membership is inactive, while unknown/unsupported/failed reads preserve the
previous snapshot. Never call the disabled legacy directory-status wrapper here:
current OpenCode treats `/session/status` as an invalid session ID. Cached
SessionInfo metadata also supplies remote Header titles independently of whether
the Hub's summary index has caught up, without another content lease.
Permission/question/form responses
never call the local session-actions or local form store. `session-inbox-edit`
accepts an explicit entry and retires only that Location's inbox identity.
`useRemoteSessionViewed` owns visible remote read acknowledgement through scoped
unread Query/API calls. Reads capture the observed row revision and fence late
focus completions by entry/session; later manual reminders stay unread until
refocus. The local viewed predicate ignores the retained primary session while
remote navigation is active. Native notification details carrying Hub/Host
identity resolve the catalog-backed remote route rather than the local store.

This remains an explicit scoped integration seam, not a migration of all old global
session APIs. `session-ui-store`, local child-store status and global catalog
ownership still require dedicated remote-aware callers; passing remote rows to
their bare-ID/local-only APIs is unsupported. Regression coverage is in
`remote-session-state.test.ts` and `RemoteChatContainer.test.tsx`; no Electron/iOS timing or live Relay acceptance
is established by these tests.

## Prompt client provenance

`postSessionPrompt` declares `metadata.client.id: "yuri"` on each actual user
prompt, for both steer and queue delivery. Existing diagnostic metadata is
preserved without mutating the caller's object; retries retain the same input
id and declaration. This shared boundary covers web, desktop, VS Code and mobile
transports. Merely opening a session does not relabel it. OpenCode persists this
application-defined metadata in its native inbox events, where telemetry can
read it without changing HTTP User-Agent, execution Agent or model selection.
The declaration is for observability, not authentication or proof of identity.

`vcs.branch.updated` invalidates the exact runtime/directory Git branch Query
before child-store lookup. Mounted branch selectors and Assistant Session cards
therefore share a fresh directory snapshot even when no Location child exists.
Inactive Query entries become stale without bootstrapping Locations or reading
messages. Detached events without a branch still invalidate; the authoritative
Git read distinguishes no branch from refresh failure. Covered by
`git-branch-query-events.test.ts`.

Configuration reconnect/events invalidate matching Query catalogs, but imperative
Provider/Agent projections refresh only the currently selected directory. Persisted
`directoryScoped` selection keys never constitute live demand: enumerating them
would boot every historical OpenCode Location on `server.connected`. Inactive
catalogs remain stale until directory activation ensures them. Mounted Query
observers retain their ordinary active-refetch behavior. The production event
dispatcher is covered with 61 historical scopes and a 50-event reconnect burst in
`config-reconnect-demand.test.ts`.

Directory re-bootstrap follows the same demand rule. Outside the recent-boot
window, `server.connected` / `global.disposed` mark every initialized child store
`loading` (clearing its status snapshot), but only directories that are visible
right now bootstrap immediately: the client's current directory, the active
session, the Context Panel session, and unexpired externally viewed sessions
(`getVisibleBootstrapDirectories`). Each bootstrap boots an upstream Location
(plugins, skills, file watchers), and a restarted shared service would otherwise
cold start every historical directory at once. Other stores keep their
last-known sessions and receive live events, and they bootstrap on their next
demanding `ensureChild`. The reconnect status/blocking-request resync still runs
for them, and those reads use only Locations that are already loaded (see
`resolveBlockingRequestDirectories`). Cost: a deferred directory's config/VCS
refreshes when it is next opened. Covered by `reconnect-bootstrap-demand.test.ts`.

Mobile transcript demand keeps correctness reads enabled: opening/observing a
session, authored-user anchor recovery (up to four extra projection pages),
reconnect/terminal authority refresh, durable-seed exact revalidation, send
confirmation, and explicit older-history requests. Desktop history warmup stays
behind its mobile/dedicated-app gate and is disabled on Relay, including PC.
The idle callback rechecks the active transport before requesting a page.
Session-reference selection in
`ChatInput` skips only the subsequent historical prefetch on mobile layouts,
Capacitor and hosted mobile; its necessary initial renderable read remains.
`ContextPanelSessionTranscript` loads on active display or empty-visible focus
recovery; its older-page action requires explicit user interaction. Do not disable
authority recovery merely because it adds a message-list request after opening.

`SyncAppEffects` and `SyncRuntimeEffects` isolate their subscriptions from unrelated
parent renders. Runtime effects do not mount `useSessionAutoCleanup(autoRun:false)`:
that unused retention controller subscribed to the full catalog without performing
cleanup. Settings retains its explicit retention controller. Queue ownership changes,
embedded visibility and runtime start/stop still reach their owning effects.
`AppEffects.performance.test.tsx` covers 50 parent/catalog updates, enabled changes
and runtime teardown; restoring the unused retention subscription fails the guard.

The desktop/web App subscribes to the derived directory-bootstrap boolean rather
than each selected session and draft object. Same-directory session changes do not
invalidate the whole App when that policy remains true; opening an unbound draft
still disables bootstrap. Window-title subscriptions likewise select the rendered
project basename, so unrelated project metadata cannot invalidate App.
`App.subscriptions.performance.test.tsx` guards 50 identity/draft updates and the
policy's false/true transitions.

## Per-request history message budget

`context-usage-projection.ts` owns the pure native-message normalizer and identity
helpers. `session-projection-api.ts` re-exports their existing public names and
retains HTTP, pagination and reconciliation. The NSH context overview consumes
the same normalizer without importing browser transport; this extraction does
not change Web projection, cursor or reconciliation semantics.

The data-only compaction card types and predicates live in `session-compaction.ts`.
`session-projection-api.ts` re-exports the existing public names unchanged. Pure
turn/display consumers import the data module directly, so Native reuse cannot
pull the browser `runtimeFetch` transport into its projection dependency closure.

`fetchTranscriptPreviousPage(directory, sessionID, pageSize?)` forwards an optional native message count through the repository and InfiniteQuery controller to the production projection API's `limit`. PC post-paint warmup and load-earlier requests use 50 messages per page; mobile history keeps the default native page size of 20. This override is distinct from the legacy turn budget, which native projection does not consume. Concurrent previous-page callers share the active flight and its original budget. The controller restores its normal query options after success or failure; transport-page cache keys include the effective limit, while canonical transcript identity remains runtime/directory/session scoped. A large page is merged atomically through the same pagination and viewport-preservation path, retaining unchanged message and part references.

## Durable transcript partition

Production mounts the durable transcript store with `durablePartition: getRuntimeKey`. Durable rows are keyed by `[runtimeKey, 0, directory, sessionID]` rather than the in-memory transport fingerprint and generation, which reset on every cold start and differ between LAN and relay. A restarted app (especially mobile, whose auto-connect and transport race bump the generation) therefore seeds first paint from disk before the authority tail. Runtime switch and provider dispose purge only memory; partitioned disk rows are pruned by the byte-budget LRU, `clearSession`/revert, or the explicit cache clear. Writes whose captured transport/generation is no longer live are dropped so late completions cannot land in the new runtime's partition; seed reads are fenced after the await as before. Rows written under the old transport/generation keys are no longer read and age out through the same LRU. Tests and callers without `durablePartition` keep the four-field runtime scope and `clearGeneration` behavior.

The InfiniteQuery controller writes cold initial and previous-page loads directly into the Query cache without passing through `apply`, so `ensureInitial` (controller branch) and `fetchPreviousPage` persist the loaded settled rows after success (`persistControllerLoad`; prepend writes only newly loaded ids). Without this, a conversation opened once and never touched by SSE afterward had no disk rows, and every restart fell back to the skeleton.

Automatic enter-revalidation (`loadMessages` tail → `refreshTranscriptFromAuthority(..., { background: true })`) does not register the user-refresh flight, so a cache-painted transcript does not show the mobile "syncing" whisper for the whole GET. User pull-to-refresh / menu refresh still registers it.

## Global content search

Explicit-directory blocking-request recovery reads forms/permissions only for live
Locations in that scope. It does not repeat a default-Location read per directory:
the synthetic 51-live-directory regression fixture requires 102 snapshots rather
than 204. This is not a fixed startup request count or a filesystem scan: actual
recovery depends on known candidate sessions and the loaded Location inventory.
Pending questions/permissions serve sidebar indicators, actionable request cards
and background request notifications; historical idle status alone cannot prove
that a directory has no pending requests. Unscoped callers retain
their default-Location read. Inventory/snapshot failures still throw so reconnect
preserves prior state; question and permission failures remain isolated. Search
snapshots carry high Chromium request priority while form/permission recovery is
low priority; these are browser hints, not a relay scheduling guarantee.

The Host now owns the production index; see `packages/web/server/lib/content-search/DOCUMENTATION.md`. Search calls `/api/yuri/content-search` without a directory restriction and receives session titles and directories from the server. Opening a conversation is not required. The palette opens directly into search without index-count, progress or current-project scope chrome; search failures remain visible. Content queries refresh while open to discover background writes. Runtime-scoped Query keys prevent cross-host result reuse.

`ContentIndexOnboarding` mounts in the connected web/desktop and mobile shells and renders the shared `OnboardingScreen` content-index step. The Host's durable first-initialization completion marker determines whether onboarding is needed; later incremental refreshes and retries never clear it or reopen the step. Authoritative startup verification still checks for background backfill; no browser flag or app-version heuristic certifies completeness. Query polls only through startup verification/backfill, then stops after success or a runtime-local background dismissal. Failed refreshes retain progress and show automatic-retry guidance. A runtime switch resets dismissal and checks the new Host. Older Hosts without this status contract and VS Code's direct OpenCode connection do not show the step. See the Host documentation for timestamp and checkpoint semantics.

`ContentIndexStep` owns presentation only: the accessible SVG progress ring, localized status, and background-continuation action. The ring and percentage follow server progress; they add no polling, timers, or independent completion state. Visual transitions respect reduced motion.

The earlier `transcript-content-search.ts` IndexedDB projection is retained only for legacy cache cleanup and adapter contract tests; production no longer writes or queries it. Full transcript persistence keeps its existing reasoning-visibility gate. Message-hash navigation loads earlier pages when a global hit lies outside the loaded tail, stops on session changes or lack of pagination progress, and then reveals the matching message.

## Native Android notification ownership

`apps/useAndroidNotifications.ts` controls an Android-only native foreground service through `lib/native-android-notifications.ts`. It observes the existing notification toggle, runtime-endpoint changes and auth generations, not live session stores. Temporary UI SSE disconnects never stop the native receiver. Endpoint/auth changes immediately stop the old credentials and fence delayed config reads; auth invalidation cannot restart the old connection. Native receives only notification events from the selected Host (direct or native E2EE relay), handles replay/backoff and local alerts, and keeps working while WebView JS is suspended. The normal global event pipeline remains the UI's sync owner. See `packages/mobile/README.md` for runtime limitations and verification.

## Scheduled-task foreground compensation

The shared `yuriEvents` transport reconnects after a hidden→visible gap,
persisted pageshow, or system resume, even when a recent heartbeat arrived.
Heartbeats do not prove delivery of domain events during suspension. Recovery
signals in the same turn share one connection attempt; the last unsubscribe
removes lifecycle listeners and fences queued recovery. Online interrupts a
pending reconnect backoff. Existing runtime-attempt guards reject old frames.
The server's new `event-stream-ready` triggers authoritative GET refreshes for
the scheduled navigation badge and the workspace task/history queries. Workspace
keys follow the current transport rather than the module's initial runtime.
Failed refreshes retain prior data; only successful snapshots settle indicators.
Scheduled workspace query failures do not emit toasts: background reconnects keep
the cached task list visible, while an initial load failure remains inline. Explicit
task mutation failures still report through their action feedback.
`ScheduledNavigationRecovery.test.tsx` covers a mounted badge with the real shared
SSE consumer, a missed completion and fresh heartbeat across resume paths.

## Desktop notification navigation

Electron owns notification window routing: renderer notifications return to their originating window, backend notifications target a local-runtime window, and closed or shell-runtime-switched owners reject stale clicks. `openSessionFromNotification.ts` opens the session on the receiving window's current runtime, preserving the directory hint; it must not switch remote direct/Relay windows to local. No delayed runtime-switch listener or timer is needed. Regression coverage: `openSessionFromNotification.test.ts` and `packages/electron/notification-routing.test.mjs`.

## Session-tree activity indicators

`session-activity-identity.ts` hydrates missing identities for live active IDs and their ancestor chain using runtime/generation-scoped `sessionIdentity` queries (`session.get`, metadata only). Root index snapshots deliberately omit subagents, so retaining busy membership alone is insufficient to light up a parent. This provider-owned coordinator subscribes to live status and structural catalog changes, coalesces them, and runs at most two identity reads concurrently. It inserts confirmed identities into their authoritative directory store without bootstrapping that directory or loading messages; parent execution status is never rewritten. Failures keep live activity intact, isolate unrelated identities and use bounded query retry plus a retry cooldown. Runtime changes, provider disposal and newer live identities fence late results. `session-activity-identity.test.ts` covers the real cold-catalog case, nested ancestry, failure isolation and disposal.

Stream-ready/reconnect seeds the complete process-global `session.active()` membership through the shared runtime/generation-scoped Query flight, independently of directory/catalog readiness. Directory status reconciliation also retains the full membership before projecting only directory-local IDs. Restore candidates include previously idle status keys even when their catalog rows have been evicted, so stale local idle cannot mask the new authority. Active IDs missing from the catalog stay in the global live-status map with an unknown directory until real identity/event data arrives; loading a subagent transcript is not required to discover its running state. Successful empty membership clears old global activity; failed/unsupported reads preserve it. Lifecycle events received during the request (including an idle event for an unseen session) supersede that snapshot, and older snapshots cannot replace a newer boundary. Local directory snapshots and execution gates retain their own scope.

The shared activity reader also projects background task counts. Each distinct busy/retrying descendant contributes once to each ancestor, excluding the ancestor's own execution. Each live Agent-owned shell contributes once to its owning session and each ancestor, so one running descendant plus one running shell displays two tasks. Navigation uses the complete family activity; assistant footers pass an explicit `BackgroundTaskScope` derived from their own turn's tool identities. `readBackgroundCount(sessionID, scope)` intersects direct shell IDs and dispatched child subtrees with the shared live-work index, deduplicating overlaps. A session-wide count must never be rendered under unrelated turns. Counts update even when the active ancestor set is unchanged; changing task identities also notifies scoped consumers when aggregate counts remain equal. The footer subscribes to one numeric value; all surfaces share the same runtime-scoped projection without additional polling or per-row tree scans. Transcript metadata establishes ownership only, not running state.

`session-shell-activity.ts` owns a runtime/child-manager-scoped live shell inventory, populated before directory-store routing by `shell.created`, `shell.exited`, and `shell.deleted`. Only running processes with `metadata.sessionID` qualify; the upstream `metadata.background: true` marker identifies user-entered session shells (completion does not resume the Agent), which are excluded. Its visible projection includes only shells whose `time.started` is at or after their owner's latest authored user message. Older shells remain in the inventory until their terminal receipt but no longer contribute navigation loading or footer counts; no process is stopped. Shell activity never rewrites execution status or composer/queue admission. Both same-session and descendant-owned commands keep navigation loading active even after execution goes idle. No command-name heuristic excludes dev servers, and historical tool results are never activity authority.

The latest-round boundary uses a runtime/directory/session-scoped Query over native `message.list(type: user, order: desc, limit: 1)`, not a transcript scan or persisted cache. Initial shell discovery and reconnect recover this boundary only for live shell owners, with at most two owner reads at a time during snapshot recovery. `session.inbox.delivered` invalidates an owner's boundary; queued inputs and synthetic completions do not themselves establish a user round. Same-owner reads coalesce, delivery during an in-flight read requires a fresh read, and runtime teardown fences late responses. Failed reads preserve the previous boundary (or the live inventory while initially unknown); successful empty user results mean no authored boundary. Token events never trigger boundary reads.

Stream-ready/reconnect uses `sessionShellQueries.ts` to read the already-loaded Location inventory, then `shell.list` with at most two concurrent requests. It never boots historical directories or reads shell output/full transcripts; only the newest authored-user record is read for the round boundary. Query flights are transport/generation scoped; per-directory failure preserves prior live shells, while successful empty results and unloaded Locations clear them. Events received during a snapshot, including unseen exits and Location shutdown, supersede that read. Runtime switches/provider disposal clear the inventory and fence late responses. Active shell owners participate in the existing bounded missing-ancestry recovery. Catalog topology and execution membership are reused across shell lifecycle updates; neither token events nor repeated/no-op shell events rescan all sessions. Shared UI covers web, Electron, VS Code, hosted mobile and Capacitor through the existing SDK/event boundary. Regression coverage includes generated SDK request/signal fidelity, mixed counts, snapshot races, runtime teardown and a 2000-session/100-consumer operation-count guard; these are not live-device or Relay acceptance results.

`session-activity.ts` derives navigation loading from live busy/retry statuses of a session and its descendants, following OpenCode's root-tab family activity semantics. Parent execution may be idle while background descendants run; their live status keeps the parent's sidebar/mobile row and in-progress visibility active. Parent/child metadata only provides ancestry, never proof of running. Explicit child-store idle overrides global fallback activity. The raw session status, composer and queue gates remain session-local.

One weakly keyed reader per runtime child-store manager shares the projection across rows. Only status/identity fields and live shell inventory invalidate it; token/part updates do not scan the tree. Unchanged active sets and live-work buckets preserve identity, row subscribers select one boolean, and the final unsubscription releases all observers. Bootstrap/reconnect snapshots, late parent metadata, cross-directory descendants and terminal events all derive through the same reader. Mounted lifecycle and isolation tests live in `session-activity.test.tsx`.

## Viewed-session terminal reconciliation

`session-unread-sync.ts` mounts with the SyncProvider. A runtime-scoped TanStack
Query observer owns the Host unread snapshot and projects it into the existing
notification store's narrow session/project badge indexes (sidebar, switcher,
tray/dock and widget share the same projection). Local live notifications retain
their error details but never double-count Host attention. The Host commits a
completion only after its own identity read, so its snapshot trails the live
event that ends the run. An unviewed live completion therefore stands in for that
session's attention (count = max with the Host row, never a sum) until the Host row
revision passes the one recorded when the notification arrived, the session is
viewed, or 15 seconds elapse. Running → unread is then one transition instead of
running → read → unread. Conversely, a completion in the session this client is
viewing is read on receipt, yet the Host still commits it as unread because it does
not know who is watching. The read acknowledgement therefore projects that row as
read at once, until the Host row revision passes the acknowledged one; a failed
write restores the Host marker. Running → read is then one transition instead of
read → unread → read. Initial GET, revision
tips and stream-ready recovery converge without per-session polling or transcript
reads; tips received during a GET force a trailing read. Failed refreshes keep the
last authoritative snapshot. Transport/generation fences reject stale responses,
and runtime switches clear the old projection.

Opening/refocusing a session acknowledges its observed row revision. A completion
received while a session is visibly focused is acknowledged by the same path.
Explicit manual unread markers are not auto-acknowledged by background snapshots;
they remain until a subsequent open/refocus action. Read and manual-unread changes
apply only after confirmed server success, so failed mutations leave attention
intact. Standalone VS Code retains local-only state without issuing Host routes.

Local completion badges use `isVisibleGlobalSession`, matching catalog exclusions
for native children and explicitly linked CLI workers. A worker marker is
`metadata.yuri.worker.parentSessionID`; an ordinary CLI root without explicit
ownership stays visible. Host startup and metadata-event reconciliation remove
persisted hidden attention before a successful unread snapshot is returned.

Successful top-level turn completion also emits the existing directory-scoped `sessionEvents.requestGitRefresh` hint, refreshing mounted Changes/Diff consumers through their runtime Git API. This is independent of window focus and targets the completed session's directory. The native succeeded event and its trailing legacy idle share the completion deduplication gate; streaming events do not trigger extra Git reads.

A native success receipt with an event ID in the focused primary conversation
also notifies the optional desktop GitHub Star prompt. Legacy idle, failures,
external views, and history bootstrap do not count toward prompt eligibility.

Turn-complete and error notifications use the same viewed-session gate: the matching active directory/session in a focused window, or an externally registered viewed session, is already read on receipt. Background or other-session completions remain unread. `session.execution.succeeded` and its legacy `session.idle` fallback share this rule and retain completion deduplication. The global status map clears a session's running state for every directory, so run start/end attention also applies when the event's directory has no child store (the session is resolved from the global catalog). The completion marker therefore lands in the same dispatch that ends the run instead of waiting for the Host unread commit. Regression coverage: `session-execution-failed.test.ts`.

An idle/succeeded/failed/interrupted receipt for the viewed session requests an authoritative tail reconciliation regardless of the locally known assistant finish. A wholly missing final step cannot be detected from completion metadata on the preceding step. The materialization scheduler coalesces terminal receipts and drains them after any pre-terminal materialization; a receipt during reconciliation schedules another pass after that flight. Runtime/directory-store fences apply before each pass. Failures preserve the transcript and defer recovery until another terminal receipt or selection. Background sessions retain their bounded materialization policy. `sync-context.settle-repair.test.ts` covers absent final rows after both tool-calls and stop, overlapping reads, duplicate receipts and retry after failure.

## Consumed inbox transcript handoff

Before `applySessionInboxEvent` retires a delivered queue chip, `session-inbox-transcript.ts` commits the known user payload through the native projection normalizer and repository SSE batch, using the inbox/message identity and delivery clock. Text and file resources become transcript content together. Already-materialized messages are not overwritten; duplicate deliveries do not append another row.

When enqueue was missed, the shared bounded exact-fill scheduler fetches that message through the scoped SDK. Runtime transport/generation, repository identity and moved-directory authority fence async completion. Failure preserves unrelated content and reports a recovery warning; subsequent delivery or normal authoritative history recovery can retry. Pending, unconsumed queue items remain outside the transcript. Regression coverage: `session-inbox-transcript.test.ts`.

## Native session title events

Project activity promotion consumes native execution, retry and step-start events
alongside legacy status transitions. Only actual busy/retry/idle changes for a
known visible conversation promote its project; duplicate events preserve later
manual drags. Settings sync adopts the Host registry order on every client.

`project-order-sync.ts` owns project ordering catch-up for shared Host clients.
It subscribes before the initial GET, coalesces `project-order-changed` tips and
stream-ready reconnects, and waits for pending local settings and Hub layout writes before
reading. Queries use current runtime transport identity; generation checks
reject late results after switching away and back. A local edit during a read
forces another read after the write settles. Failures preserve cached ordering;
successful empty lists clear it. Remote order changes do not change the selected
project. VS Code keeps its workspace registry.

The same GET consumes the read-only SQLite-backed `hasRemoteProjects` hint into
the existing bootstrap Query. Thus a safe project-order tip can discover another
client's first reference without unconditional Host discovery, a second event
subscription or polling. A last-reference removal refreshes the already-observed
catalog and clears its projections. `hubProjectLayout` is a separate Hub-owned
ID-only layout, not remote `settings.projects`; its order and explicit collapse
booleans apply even when the Host catalog arrives after settings. Layout writes
serialize with runtime/generation fences, wait for existing local settings writes,
and expose failed saves while restoring the last confirmed layout. A stale Hub
completion cannot alter another Hub's selection or layout.

Live session list equality includes the title-refresh presentation fields
`isGenerating`, `generationExpiresAt`, `lastError`, and `failedAt`. Metadata-only completion must release
the sidebar title shimmer even when the title is unchanged and execution remains
busy. Recency ticks and unrelated metadata do not invalidate that list.
Manual rename explicitly clears title-refresh loading, pending requests and errors.
Smart-title retry clears stale loading/errors with merge-patch nulls while writing
the new request, so an old persisted loading flag cannot block admission.

Yuri manual rename first persists `yuri.titleAuthority` with a new
revision, then updates the official session title. This revision fences in-flight
summary generation only: OpenCode `session.title` remains the display authority,
and later native title events are never overwritten by the stored choice. Rename/smart-title metadata
patches are narrow and never replay an old authority snapshot. See the Host
`packages/web/server/lib/session-title/DOCUMENTATION.md` for convergence/failure
and extension-only runtime boundaries.

`session.renamed` (`data.sessionID`, `data.title`, envelope `created`) updates
existing global and directory session rows through the shared rename freshness
rule. The normalizer retains the clock as `eventCreated`; older and duplicate
events are ignored. Rename events advance the snapshot revision fence, preserve
unrelated row references and execution state, and never invent an incomplete
session. The Host session index independently consumes the same event for
index-backed sidebar snapshots. This shared UI path also covers extension-only
VS Code where no Host index is available.

## V2 retry, move and fork boundaries (07/10/11)

Verified against client/schema **2.0.23**. Ingress maps `session.retry.scheduled` (`attempt`, absolute millisecond `at`, structured `error.message`) to retry status. Retry is non-idle; the leaf working row paints reason, attempt and countdown. Execution start/resumed text or reasoning clears the countdown; terminal execution clears it through the existing idle gate, while shutdown retains busy recovery. Native event clocks reject older retry/output frames; outstanding tool progress does not end backoff. Countdown expiry never releases execution or a queue.

`session.moved.data.location.directory` owns routing, independent of the old envelope directory. `session-move.ts` transfers live status/blocking requests, retires the source transcript scope, updates global identity and the current session directory, and preserves session-keyed drafts. Runtime-scoped move fences reject old-directory catalog/status writes. A guarded `session.get` enriches event identity; reconnect identity reads recover missed moves. Catalog snapshots never relocate a session: `time.updated` advances with any activity, so a row still naming the source directory routinely looks newer than the move. A disagreeing snapshot only triggers one guarded `session.get` per authority entry (`setSessionLocationVerifier`), and only that authoritative identity may adopt a new location. Otherwise a round-trip move (A→B→A) followed by a stale B row routed live transcript events into B while the view read A, and a sidebar refresh targeted B. SQLite index ingestion moves the same identity while retaining pins/activity/status and rejecting older source-directory snapshots.

Fork reads native `message.list` pages through the scoped client, independently of the filtered/rendered window. `before` is exclusive: explicit assistant forks retain subsequent steps and context through the native idle boundary, excluding later compaction/turns; live `/fork` retains its latest user and context carriers before execution. Shell is a separate input boundary. Missing targets, failed/stationary pages and switched runtime/directory fail explicitly. Native records preserve attachments, skills and synthetic/system context on the server; selected-message composer restoration fetches missing/exact attachment bodies. Copied-event suppression uses exact ID membership, never ID order. Focused tests: `session-retry-lifecycle`, `WorkingPlaceholder.retry`, `session-status-snapshot`, `session-move`, `session-fork-boundary`, and the fork cases in `session-actions`.

User forks of scheduled-task conversations persist a title without the leading
`[Scheduled]` tag before entering the sidebar, preserving the task name and native
fork suffix. They also remove the inherited `yuri.scheduledTask` ownership through
the Host metadata merge-patch route, including when the title was already renamed.
The confirmed response replaces any create-event row before navigation. A single
nonblocking directory sync refills the Host index: creation was excluded and a
native rename cannot insert an unknown row. Ordinary forks do not request this
sync. The source task conversation stays isolated. Rename or metadata-write
failure fails the fork-opening flow rather than reporting a hidden fork as opened;
the created fork remains upstream for recovery. Index-sync failure preserves the
visible fork and can be retried through the normal project session sync.

## Structured execution error presentation

`summarizeOpenCodeError` preserves native `type` and valid HTTP `status` alongside its existing `name`/bounded `message` fields. The in-memory notification store carries those fields through to `SessionErrorNotice`; failures before an assistant row exists use the same localized error classification as transcript assistant failures. Step-failure SSE and compaction GET/SSE projection also preserve upstream HTTP status, so error details agree before and after reload. Do not flatten structured types into text or infer automatic retries from error codes. Live retry state remains authoritative for countdown/activity; historical interruption and restart notices never start a live spinner.

## Queue recovery after compaction

An authoritative transcript tail reconciles the queue barrier from its latest compaction checkpoint: running blocks promotion; completed or failed restores the ordinary queue actions even when the terminal live event was missed. No checkpoint means unknown and preserves the barrier. Older-history pagination never changes the live barrier. A read whose runtime generation or barrier-store snapshot changed while awaiting HTTP cannot overwrite newer live state. Coverage: `compaction-transcript.regression.test.ts`.

## Context usage after compaction

`context-token-baseline.ts` owns the backward baseline scan for web/Electron headers, mini chat, VS Code and mobile. Running and failed compactions are skipped, including their request token counts; only a completed checkpoint invalidates the earlier window. A checkpoint with unavailable status is conservatively unknown. Compaction request tokens are never treated as the resulting context size. The next ordinary assistant with nonzero token usage replaces the pending baseline.

`buildSessionContextUsage` represents invalidated usage with `pending: true` (numeric fields are placeholders, not measured zero). All UI consumers use `useSessionContextUsage` / `useTranscriptContextUsage`, a repository selector that observes both messages and parts while publishing only changed usage fields. A part-only compaction completion updates the control; summary/text deltas do not rerender it. `ContextUsageDisplay` keeps the control visible with localized “Awaiting update”, neutral styling and no numeric ARIA value. Mobile maps pending usage to a `null` total (`0` means no baseline) and shows the pending label in its context panel. No estimation, polling or persisted fallback is introduced. Refresh/revisit derives the same state from authoritative projected compaction parts. Regression coverage includes `context-usage-display.test.tsx`, which mounts the controls against the Query-backed repository and real live-event reducer.

## Message content order

Message sequence follows the native projection/event order as well. OpenCode core `session/projector.ts` stores each appended row at `event.durable.seq`; `session/store.ts` paginates by that sequence. `session/message-updater.ts` appends a compaction checkpoint on start and updates the same row on completion. Neither message IDs nor `time.created` provide an equivalent ordering contract.

For overlapping windows, `transcript-order.ts` is shared by authority reconciliation and materialization: fetched IDs retain fetched order, repairing a previously misplaced checkpoint, while retained local-only rows keep a surviving neighbor. A local tail stays after its last shared neighbor, ahead of newly fetched trailing rows. Freshness/touched-row rules choose content independently of position. Disjoint windows still use the owning caller's placement policy; they cannot infer an exact cross-window sequence from IDs.

InfiniteData rebuild preserves the flat reducer's sequence when distributing rows across retained pages. It must not append recovered checkpoints to the last page or sort them again by creation time/ID. Query structural sharing reconciles all incoming pages, including a repaired checkpoint moved into an earlier page; it never infers authority from clock/ID monotonicity. Existing pagination boundaries and unaffected row references remain intact. `compaction-transcript.regression.test.ts` covers missing/misplaced checkpoints, equal clocks with opposing IDs, retained-page recovery, repeated authority refresh and structural sharing; the mounted chat content-retention suite verifies the resulting sorted DOM order on desktop/mobile.

Within a message, native `content[]` / projected `parts[]` order is authoritative. Part IDs are identity only: tool `call-*` IDs and generated `msg_*:text:N` / `reasoning:N` IDs cannot rank content. Production page loading, materialization, optimistic insertion, and both repository adapters preserve array order. Live updates and removals locate parts by identity, replace in place, and append newly observed parts; optimistic replacement keeps its slot. Partial materialization retains omitted live parts before their next surviving neighbor (or at the tail when none remains), without reordering the incoming snapshot. These shared rules apply to web, Electron, VS Code, hosted mobile, and Capacitor.

An authoritative refresh repairs previously ID-sorted in-memory or durable-seeded content; settled writes persist the corrected array, whose content fingerprint includes order. Existing cache records cannot reconstruct source order on their own and may retain the old order until authority refresh succeeds. No identity or storage schema changes are needed. Regression coverage: `transcript-part-order.test.ts`.

## OpenCode 2 shell, form replies, and stream timing

Tool execution timing is server-owned: native tool `time.ran` / `time.completed` project to `state.time.start` / `state.time.end`. Live `session.tool.called` and success/failure events use their envelope creation clocks for the same fields; progress preserves them. Missing clocks remain unknown, never the time a row mounts. Shell elapsed labels therefore survive session re-entry and freeze on authoritative completion. Regression coverage: `ToolPart.background.test.tsx` exercises GET projection, live events and real row remounts.

`session-tool-content.ts` owns the pure output/clock leaves shared by this HTTP projection and the NSH native renderer. An actual `state.content` array is authoritative over legacy `state.output`, including an empty array; only text leaves become display output. Finite `time.ran/completed` values retain zero, while absent/invalid clocks remain unknown. This module has no React, runtime-fetch or transport dependency; sharing it does not make native QuickJS import the browser projection transport.

### Interrupt acknowledgement versus execution settlement

`session-interrupt.ts` owns the bounded stop race: HTTP acknowledgement, a newly observed idle state, or a five-second unconfirmed outcome. It unsubscribes and aborts transport best-effort on settlement, even when a bridge ignores cancellation. `abortCurrentOperation` deduplicates simultaneous callers by captured directory store, session and runtime/execution generation. Failed/unconfirmed operations roll back only their matching queue-abort block and presentation, preserve execution authority, and show localized retry feedback. A replaced runtime/store or newer execution cannot receive a stale acknowledgement or rollback.

An accepted request writes only `session_interrupt_acknowledged_at`; `session_status` and its authoritative observation time remain unchanged. `useSessionStatus` / `useSessionStatusObservedAt` project that receipt for interaction/activity display. Queue dispatch and history mutation code continue reading raw store authority and the existing server-idle queue gate. `session_execution_version` increments for native execution starts and local direct sends (including already-materialized sends), invalidating previous stops without relying on millisecond clock uniqueness. These starts, terminal events and cache eviction remove the receipt; newer authoritative observation/snapshot clocks supersede it after reconnect. Receipt/version maps are runtime memory only and follow the child-store lifecycle, with no persisted format or transport changes.

Regression coverage: `session-interrupt.test.tsx` and the abort group in `session-actions.test.ts`, including event-before-HTTP, late success/failure after a new turn, same-clock new execution, runtime/store replacement, duplicate stop callers, ignored abort signals, timeout/retry, and unrelated-session rendering isolation.

Native compaction is a standalone `Session.Message.Compaction` checkpoint (`running` / `completed` / `failed`). Live starts use `inputID` for manual requests or `messageIDFromEventID(event.id)` for automatic requests, with the envelope creation clock. Delta/end/failure events update the latest running checkpoint, never the first historical card; deltas without a running checkpoint are ignored. Terminal events without a running checkpoint must not mint another row from the terminal event ID: HTTP may already have completed the original row. Failure with an explicit `inputID` retains that identity. Both terminal types clear the compaction barrier and trigger the existing bounded viewed-session materialization, recovering missed starts from authoritative GET. Transcript merge targets compaction rows explicitly and compares status, reason, summary, recent context and error so both SSE batches and HTTP refreshes publish changes instead of retaining stale parts. GET projection keeps the same identity across reload. Regression coverage: `compaction-transcript.regression.test.ts`.

`session-projection-api.ts` excludes native `system` rows from the shared transcript projection. These rows carry model instructions such as Code Mode catalog updates. Filtering follows the authoritative row type, preserving user/assistant text even when it quotes those instructions. Full system-only pages preserve the upstream cursor so older conversation history remains reachable.

Native `message.list` cursors describe positions, not existence of another page: even a one-message session returns `cursor.next`. `normalizeSessionProjectionPage` receives the actual request limit and marks a short **raw wire** page exhausted before projecting/filtering records. It clears the continuation at exhaustion. A full page retains its cursor even if every row is filtered from chat. This boundary flows through TranscriptRepository to all shared chat surfaces; first-send/layout changes cannot turn an exhausted short session into a load-older request. Errors still throw rather than manufacturing an exhausted page.

Durable-seeded boundaries hold an exclusive message-ID anchor, not an upstream cursor. Overlapping authority tails preserve that older anchor so cached history stays contiguous. `fetchSessionProjectionPage` converts `msg_*` anchors to OpenCode's base64url JSON `{ id, order: "desc", direction: "next" }` at the request boundary (ascending requests use `previous`); native tokens remain unchanged and cursor requests omit `order`. This also handles existing in-memory seeded boundaries without cache deletion or authority replay. The Host turn-page service applies the same conversion. Regression coverage in `session-projection-api.test.ts` exercises seed → overlapping authority → consecutive older pages → exhaustion without duplicate or skipped fixture rows.

`TranscriptTransportPage.coverageMessageIDs` carries projection coverage separately from exact-parent enrichment. Production anchor extension preserves this coverage, and `refreshFromAuthority` passes it to `reconcileFetched`: only projection IDs can establish the start of the range in which missing rows imply deletion. An empty coverage array on a system-only page is not an empty authoritative transcript. Complete projection snapshots still own genuine removals, and in-flight touched/optimistic rows retain their existing protection. `transcript-history-retention.test.ts` covers 65 rows across four pages, system-only tails, concurrent prepend/refresh/live send in both completion orders, failures, stationary cursors, and successful retry.

### Synthetic message identity (Ticket 03)

Native `type: "synthetic"` rows (history GET and live `session.synthetic`) project through the shared `normalizeSessionProjectionMessage` rule: user-shaped Message/Part view model, `nativeType: "synthetic"`, text parts marked `synthetic: true`, plus description/metadata/association ids when present. `isAuthoredUserTurnRecord` / recovery anchors / page `turnCount` treat them as system-produced input, not authored user turns. Compact/fold/hide display choices stay downstream of this domain identity. Their ids are not chronological: persisted background notices keep the id minted at backgrounding while `time.created` is stamped at completion, and the live row derives its id from the completion event. OpenCode 2 tool name `patch` (same `patchText` input and `metadata.files` as `apply_patch`) projects as `apply_patch` in both GET and live tool parts (`normalizeProjectionToolName`), so patch rendering, edit counts, and diff navigation stay keyed on one name.

### Shutdown execution recovery (Ticket 07)

Explicit Question dismissal uses the scoped SDK session interrupt with continuation disabled before any form cancellation. This supplies the native user interruption reason; the existing interrupted reducer settles idle and clears recovery. `form.cancel` is only an idle-orphan fallback after `interrupted: false`. Failure preserves the pending question, and runtime changes fence late local cleanup and follow-up requests. See `session-actions.test.ts` dismissal regressions.

Verified against `@opencode/client` 2.0.12 / OpenCode core: `session.execution.interrupted` carries `reason: "user" | "shutdown" | "superseded" | "inactivity"`. Shutdown preserves the durable execution claim for restart; user/inactivity release it. Directory reducer: shutdown keeps `session_status` busy, writes `session_execution_recovery[sessionID] = { reason: "shutdown", observedAt }`, and **does not** call `onServerSessionIdle` (queue abort blocks / auto-continue stay closed). User interrupt, succeeded, failed, idle, and authoritative `session.status` clear recovery and reopen the idle gate. Global status map mirrors shutdown→busy. Goal/Host consumers retain their own ownership; they should read the recovery marker rather than treating busy as live work forever. Authoritative reconnect status ends recovery.

### Revert committed read retirement (Ticket 08)

`session.revert.committed` (data: `{ sessionID, to }`) clears the catalog `session.revert` marker and runs TranscriptRepository `revert-committed`: locate boundary `to` by exact id in repository `messageOrder` (chronological / seq-equivalent, matching upstream projector `gte(boundary.seq)`), drop that message and every later one, bump per-scope read epoch so in-flight HTTP/materialize completions lose commit eligibility. **Never** rank the cut with message-id string comparison (`id >= to`) — queue ids are minted at enqueue and can lexicographically precede earlier turns. When the boundary is missing from an incomplete window, force authority recovery (clear + `ensureInitial`) instead of inventing a range; exhausted windows missing the boundary are a no-op. Stage/clear remain marker-only. Other sessions' epochs stay untouched.

### Best-effort worktree location release (compatibility Ticket 08)

`SyncProvider` owns `location-release.ts` for its current runtime. Leaving a known worktree schedules one five-minute timer; project roots and unknown directories never qualify. Paths are compared with `normalizePath`. Reentry cancels that directory's timer and request, and runtime endpoint changes / SDK replacement / unmount dispose all timers and abort outstanding probes. A new runtime begins without inherited departures.

At expiry, a complete child store with a successful status snapshot supplies local authority. Busy/retry status, permission, question, generic session forms, global live activity, known external viewers and the Context Panel defer another five minutes. Missing/incomplete authority skips release. Only otherwise-free departed scopes perform `shell.list` + `form.list` through `opencodeClient.getScopedSdkClient` with explicit `{ location: { directory } }` and an abort signal; running shells or pending forms defer. The coordinator rechecks runtime generation/key/SDK, current directory, worktree eligibility and local use after that await, then calls official `debug.location.evict`. The entire probe/eviction attempt has a ten-second independent deadline even when a bridge ignores abort. Failure/timeout leaves cleanup to OpenCode's sweep, without clearing local stores or manufacturing idle state.

This is the user-selected reference **best-effort** policy for shared and private services, not an atomic cross-client lease: unknown external consumers and the check→evict race remain possible, and 204 does not prove OS/MCP handles were closed. There is no exclusive-process prerequisite. The same shared provider/SDK path serves web, Electron, VS Code and hosted/native mobile; a runtime without a known worktree catalog simply has no candidates. This branch has no independent managed Chats directory contract, so it does not introduce the reference's thirty-second Chats policy or infer it from path names. No catalog-wide probing, MCP warmup, high-frequency subscriptions or new persisted state is added. Focused lifecycle and generated-SDK transport tests cover cancellation, late completions, failures and bounded request counts; live multi-client/MCP resource counts have not been measured.

### Demand-driven location services (Ticket 09)

Directory bootstrap does not schedule `lsp.status`: that capability is not
available on the V2 client. Deferred VCS, form and permission failures remain
visible as real errors; an unsupported LSP placeholder must not mask them.

Directory bootstrap phase 1 stays critical (location/config/active status). Phase 2 keeps form + permission lists so background sessions remain reachable without a visible MCP surface. **MCP is not listed during bootstrap**, and the directory child store holds no MCP state. Demand for location-scoped catalogs (MCP configs/status, command catalog) is the set of mounted, enabled TanStack Query observers; there is no separate demand counter. `location-services-demand.ts` `refreshDemandedLocationServices` invalidates those catalogs with `refetchType: "active"`: `location.shutdown` (legacy `server.instance.disposed`) targets that directory, and `server.connected` / `global.disposed` outside the recent-boot window target every directory. Only observed catalogs refetch; unobserved ones are marked stale and load on their next consumer. Query keys carry the transport identity and runtime identity changes clear the client, so an old runtime's demand and results never refresh on the new one. Sidebar index browse with `bootstrap: false` never starts location MCP.

`session-projection-api.ts` projects native `shell` rows into user-owned `shellAction` cards, preserving command, output, and running/success/failure state. The transcript reducer handles `session.shell.started` / `ended` using the SDK's event-to-message ID rule and shell identity. Query merge resolves a shell event's target card through the same `findShellMessageID` rule, and part equality compares `shellAction`, so an HTTP-loaded running card completes from the live end event or an authoritative page. Terminal shell events trigger the existing bounded active-session materialization to recover a missed start.

Question reply adapters fetch `session.form.get` on the captured scoped client before `session.form.reply`. The form schema owns answer keys, option values, and scalar/array types; failures preserve the request for retry. No list-key cache or synthetic field keys participate in submission.

Question-tool forms (`metadata.kind === "question"`, with `metadata.tool`) are the QuestionCard contract. `form.list` and live `form.created` project only those rows into the question store; `form.replied` and `form.cancelled` remove them by form id. Other pending forms stay on the session form store and render as FormCard. A question form is not also a FormCard.

Projection and live `session.step.streamed` preserve OpenCode's `time.streamed` clock through completion. It marks the provider response body ending, before tool settlement. TPS follows the OpenCode TUI contract: for each assistant turn, sum output + reasoning tokens across its assistant steps and divide by the sum of `max(0, time.streamed - time.created)`; omit the rate if any step lacks that clock. Formatting is one decimal place plus `tok/s`. The context panel uses the same per-step interval and authoritative message token usage for its latest-turn and session aggregates. Interrupted, aborted, and failed turns still calculate that rate when every included step has the streamed clock; an in-flight continuation does not. Transcript failure presentation suppresses the completion footer and TPS while showing the error; explicit user stops retain their metadata. There is no legacy wall-clock/tool-duration fallback. OpenCode client 2.0.12 exposes these measurement inputs rather than a precomputed TPS field.

Idle materialization and insert-only backfill also fill a missing `time.streamed` from the authoritative snapshot, including when finish/completion/tokens already arrived. Existing live stream clocks and unrelated message references remain unchanged. A missed streamed event must not leave TPS unavailable after HTTP recovery; an aborted step without measurement data stays unmeasurable without affecting separate turns. Coverage: `transcript-merge.settle-tokens-batch.test.ts` exercises native lifecycle batches and Query-backed recovery across normal/aborted/normal turns.

## Session model switch on send (OpenCode 2.x)

Official OpenCode 2.0.12 runs each turn from authoritative **`session.model`** /
**`session.agent`**. Prompt `metadata.model` alone does **not** change the
runner (see MODEL-SWITCH-DIAGNOSIS: UI metadata B, step still A).

### Steer / idle (apply composer selection)

Before `POST .../prompt` when `delivery` is **`steer`** (or omitted):

1. `resolveSendSelection(sessionId, directory, desired)` compares the composer
   pick to the directory/global session row (`session.model.id` + `providerID` +
   variant; `session.agent`). Official wire variant `"default"` is the no-effort
   sentinel and is equivalent to an omitted/empty composer variant, so same
   provider/id re-sends do not POST a redundant `/model` after the server echoes
   `variant:"default"`. Explicit non-default variants still switch; clearing a
   real variant (e.g. `high` → omit) still switches.
2. Only differences travel: `switchModel` uses official wire
   `{ id, providerID, variant? }` via `POST /api/session/:id/model` (field is
   **`id`**, not `modelID`); agent via `session.switchAgent`.
3. Switch failure **blocks** prompt (no wrong-model send).
4. Same-session concurrent sends share a per-session serial boundary queue on
   the client so switch+prompt order stays correct.
5. After a successful switch, `patchLocalSessionSelection` updates the
   directory session row so the next resolve does not re-switch before SSE.

New conversations that already set `session.model` on create need no extra
switch when the pick matches. An in-flight turn keeps the old model until it
settles; the **next steer** applies the new selection.

### Native queue (inherit session config at consume) — Ticket 01

`session-inbox-edit.ts` owns native queue-to-draft editing. It fetches authoritative inbox content, reconstructs Composer resources with the shared restoration builder, and requires a current durable draft CAS before DELETE. Draft conflicts or invalid attachments leave the inbox untouched. HTTP 4xx cancellation rejection rolls back with the committed draft revision, preserving subsequent user edits; unknown cancellation outcomes retain the durable recovery draft. Confirmed DELETE records the existing cancelled terminal receipt. Runtime/session fences prevent cancellation on a switched target and late focus in another Composer.

Queue attachment restoration accepts prompt `uri` files and native `data`/`mime`/`source.uri` files. Native embedded bytes take precedence over temporary source URLs and become durable draft blobs; URI-only files retain their MIME type. Invalid resources fail before inbox cancellation, preserving the original queued message.

When `delivery: "queue"`, **do not** call `applySendSelection` / model+agent
switch on enqueue. Composer picks may be recorded in prompt `metadata` for
diagnostics only. The runner re-reads authoritative `session.model` /
`session.agent` / variant at the step boundary when the inbox item is consumed.
Steer remains the explicit interrupt path that applies the current selection
immediately. Yuri Host/Assistant **captured** queues keep their own
per-item `sendConfig` contract (skill queue-capture clause); that does not
override native OpenCode inbox queue.

Queue admission must also skip optimistic transcript insertion and pending-user send animation. `optimisticSend` carries the delivery mode from `routeMessage`; native queue keeps the connection wait, fixed message ID, runtime/child-store fences, error classification, and confirmation callback, but creates no optimistic ticket and never changes live busy/idle state. Composer pending admission owns “Queuing…” until the native inbox takes over. Ordinary direct/steer sends retain their optimistic transcript path.

The inbox overlay displays every admitted, unconsumed user item, including direct steer. Visibility never requires client-local queue history: a cold client and a revisiting client render the same server inbox. `session.inbox.delivered` or authority-confirmed transcript identities retire queue/steer chips immediately and record a consumed receipt, fencing late POST/PATCH responses and older inbox snapshots. 引导中 describes an unconsumed message, not the lifetime of the AI turn; busy/idle state neither retains consumed chips nor consumes pending ones. Explicit cancel retires immediately. During an authoritative compaction barrier, waiting-for-compaction copy takes precedence over steering copy. This lifecycle is shared across web, Electron, VS Code, hosted mobile and Capacitor.

Composer Stop (`abortCurrentOperation`) sends interrupt with `resume=true`, matching OpenCode's native clients: after interruption settles, upstream resumes pending steering input and next-in-line control items while ordinary queued prompts remain parked. History mutation interrupts retain their non-resuming behavior. Pending chips still retire only on authoritative consumption, never on the interrupt acknowledgement.

`GET /api/sessions/:id/delivery` reads the Yuri server-owned delivery projection: authoritative native inbox rows plus the globally observed compaction phase. It is independent of viewed clients. HTTP 404/501 or an older Host's HTML route fallback selects the native inbox read (including standalone VS Code); other failures preserve prior state and remain failures. A compaction event received after the read began wins over the snapshot. Successful prompt dispatch is not reclassified as failure when navigation disposes the original directory store; runtime transport fencing still prevents old-runtime callbacks from committing into another runtime.

Owning modules: `session-send-selection.ts`, `lib/opencode/client.ts`
(`applySendSelection` / `switchSessionModel` / `sendMessage`),
`session-ui-store.routeMessage`.

## Prompt admission lifecycle — Ticket 02

`session-inbox-query.ts` restores the native inbox on session selection (including
hot transcript-cache revisits) and on stream-ready/reconnect for viewed sessions.
The Query key includes transport, generation, directory and session; concurrent
reads share a flight and each lifecycle edge fetches fresh authority. GET failures
retain the prior overlay and Query snapshot, with one bounded retry. Successful
empty snapshots clear pending rows. Runtime fences and terminal receipts reject
stale completions; per-item overlay identities captured at request start preserve
live admissions and delivery changes racing the GET. Transcript hydration and
inbox recovery start independently. No persisted browser queue or polling is
needed; all shared UI runtimes use the same path.

### Draft permission selection

An unchecked draft auto-accept shield is an explicit `false` policy. Such drafts use the existing separate create/send path: register the new session directory, await `setSessionAutoAccept(sessionId, false)`, then select the session and dispatch the first prompt. The combined create-with-prompt capability has no pre-prompt policy field, so it is eligible only when the draft explicitly enables auto-accept. This shared ordering applies to web, Electron, VS Code, hosted mobile, and Capacitor. A failed policy write restores the draft and prevents prompt dispatch; the already-created empty upstream session remains. Existing session policies and inherited/default policy resolution are unchanged. Regression coverage: `issue-2039.test.ts` and `session-combined-send.test.ts`.

The separate create/send path retains the draft's pending user presentation under the real session ID **before selection**, just like combined admission. A current draft claim owns that handoff. `ChatContainer` uses the retained identity to bypass cold-view scheduling and the initial Markdown reveal gate, so the already-painted first prompt never returns to a loading placeholder. Displayable authoritative content retires the presentation normally. Failed sends clear only their own retained message in the captured runtime; explicitly preserved ambiguous dispatches retain it for reconciliation. Policy failures never publish a handoff.

Verified on **2.0.12** / **2.0.14** core inbox. Installed `@opencode/client` / `@opencode/schema` are **2.0.23**; the generated prompt and message routes retain the verified admission contract. `admit` is idempotent for the
same session + message id (fixed id + fixed payload; reconcile returns existing
pending or promoted-from-message). Empty inbox + empty projection after a lost
response is **unknown** (pending-not-visible vs cancelled) — never a new draft.

1. `sendMessage` captures runtime generation, runtime key, directory, and a
   `PromptCommitScope` at the **earliest entry**, before attachment upload,
   `runSessionBoundary`, selection switch, or prompt POST. Every await re-checks
   the capture before side effects. Upload and model/agent switch use the same
   capture so a mid-flight runtime switch cannot land on the new target.
  2. HTTP `POST .../prompt` success **is** admission on the captured commit
   boundary only: `rememberUnpromotedInbox` after parse. Terminal receipts
   (`cancelled` | `consumed`) are owner-bounded by transport + generation +
   session + inbox id with a monotonic mark — late HTTP after SSE
   cancel/delivered is a no-op (no ghost chip). Live authority (`enqueued`
   SSE, user items only) may clear the receipt before remember. Snapshot
   authority (`GET .../inbox` via `fetchSessionInboxAuthority`) captures
   `startedMark` at request start: a terminal recorded **after** that mark
   beats the stale GET (no clear, no re-admit). Delivery mutation is
   `PATCH .../inbox/:id` body `{ delivery }` → 204 (not `.../steer|queue`).
  3. `settleSessionPromptAfterSend` is **sync only**. Missing inbox after success
   means consumed-or-pending-reconcile — **never** throw. Projection / inbox
   fetch failures keep explicit admission + optimistic user content.
  4. Lost/ambiguous responses: reconcile by fixed id (inbox pending **or**
   projected), then at most **one** prompt-only retry with the same id/payload.
   Explicit 4xx rejects are not retried. Model/agent switch is never part of
   the retry. `unknown` does not mint a new identity. Runtime switch discards
   stale completions for the old capture (`RuntimeGenerationMismatchError`).
  5. Known SSE: `session.inbox.enqueued|cancelled|delivered|delivery.changed`
   update the overlay via `applySessionInboxEvent`. Enqueued
   synthetic/compaction/move never become empty user chips. Unknown types
   leave state. Inbox mutations (PATCH/DELETE/GET side effects) re-check
   runtime scope after the response before overlay/compaction writes.

Owning modules: `session-prompt-api.ts`, `session-inbox-overlay.ts`,
`lib/opencode/client.ts` (`sendMessage`), `session-actions.settleSessionPromptAfterSend`,
`sync-context` inbox event branch.

## Scope

After a successful transcript tail pull, `reconcileActiveSessionStatusAfterMessagePull` also probes `session.active` when the session's local status is missing. Cold-start bootstrap / stream-ready snapshots can run before the restored route or catalog discovers the session; a quiet long-running tool supplies no new live frames to repair that omission. The tail pull supplies the directory-local session ID, while the active snapshot alone supplies busy/idle authority. Explicit idle, history-only, empty, stale, and live-superseded pulls retain their existing skip behavior; failed probes preserve unknown state and newer live events win. This shared recovery applies to every UI runtime without periodic status polling or historical-tool activity inference.

Production v2 transcript page flights retain the 30-second independent timer race from Host turn pages, including anchor enrichment. Abort is best-effort; a native bridge ignoring it cannot leave the caller pending forever. Failed flights do not publish partial pages.

This document covers the current client-side session/data architecture in `packages/ui/src/sync` and the rules for updating stores safely.

There are **two distinct session data scopes** in the UI:

1. **Directory-scoped sync stores**
   - Owned by the sync layer child stores created in `sync-context.tsx`
   - Source for per-directory live session catalog, status, permission, question, and other non-transcript domain state
   - Transcript message/part/pagination live only in QueryCache / TranscriptRepository (sole production authority)
   - Backed by SSE / directory-scoped polling for non-transcript domains
   - Read via hooks like `useSessions()`, `useDirectorySync()`, `getSyncSessions()`, `getDirectoryState()`; transcript reads use repository facades (`useSessionMessages`, `useSessionTranscriptPagination`, …)

2. **Global sessions cache**
   - Owned by `packages/ui/src/stores/useGlobalSessionsStore.ts`
   - Shared source of truth for the Sessions sidebar global lists and Session Retention cleanup
   - Holds:
     - global active sessions
     - global archived sessions
     - active sessions indexed by directory

These two scopes are intentionally different, but they are no longer equal peers for live UI truth.

### Why both exist

The directory-scoped sync stores are **not** a complete global view.

- They are created lazily per directory
- They only contain data for directories initialized in the current app session
- They are optimized for live per-directory domain data
- They do not maintain the complete global active+archived session view needed by the sidebar and retention settings

So:

- Use the **directory sync stores** for per-directory live session/status/permission/question state
- Use **QueryCache / TranscriptRepository** for transcript message/part/pagination (sole production authority)
- Use the **global sessions store** for cold/global session coverage (especially archived pages and unopened directories)
- Use **aggregated child-store snapshots** for live session/status truth across already initialized directories
- Sidebar-only consumers may create and subscribe to a child store with
  `ensureChild(directory, { bootstrap: false })`. Global events can still route
  live status/permission updates into that store, but merely rendering a cached
  row must never start the directory's full bootstrap.
- `SyncProvider` keeps the current directory child store available during an
  open blank new-session draft with `bootstrapDirectory={false}`. The store
  remains in `loading` and accepts live or optimistic updates. A root enables
  bootstrap when the draft closes or a real session becomes current; the same
  directory then performs one full bootstrap. Reconnect, transport-switch, and
  watchdog resyncs use this gate for the current draft directory, while other
  initialized directories retain their normal recovery lifecycle.

## Ownership map

### Project activity ordering

`handleEvent` compares status-bearing live events against the directory child's
status (or the global live status map for unopened directories) before applying
them. A real busy/retry/idle transition for a known visible, unarchived root
conversation calls `promoteProjectForConversation`,
shared with successful sends, to resolve project/worktree ownership and advance
both the owning worktree within its project and the current project order.
`useWorktreeOrderStore.promoteWorktree` uses the longest matching catalog path,
retains peer order, and skips already-first writes. Duplicate statuses preserve subsequent manual drags.
Bootstrap/reconnect snapshots establish the baseline; token/part events leave
structural project ordering unchanged. `useProjectsStore.moveProjectToTop`
updates both registry and existing manual order, persists the result, and keeps
references stable when the project is already first. Shared web, Electron,
hosted/native mobile use this path; VS Code retains its workspace-owned registry.
Background-tagged, metadata-owned, child, archived, and unknown sessions never
promote a project. The gate is shared with successful sends and reads only the
event directory's live/catalog rows on status transitions. It does not suppress
background execution status or transcript updates, fetch unknown identities, or
attempt to reconstruct manual order already changed by an older client.

### Question auto-delegate pull authority

Question answer drafts live in the chat-owned `questionDraftStore`, separate from Query snapshots. Runtime endpoint changes clear drafts, while temporary card unmounts and countdown snapshot transitions preserve them. The transcript-level delegation observer retires drafts only for explicitly settled request IDs, never an absent/failed snapshot.

`lib/questionAutoDelegate.ts` owns a TanStack Query keyed by transport identity and runtime generation. It validates the Host `question-auto-delegate/core.d.ts` snapshot, passes GET cancellation to `runtimeFetch`, retains the previous snapshot after read failure, and applies mutation `{ outcome, snapshot }` responses (including 409 claims). Same-epoch revisions, retired epochs, and request sequence prevent late snapshots from replacing newer host state. Runtime-generation checks discard stale GET/mutation completions.

`sync-context.handleEvent` consumes `yuri:question-auto-delegate-changed` as an invalidation tip only. The stream-ready compensation edge also invalidates; active query observers lead with GET and runtime changes select a fresh key. Invalidation cancels an older in-flight GET before refetching, including cold-query tip races. `QuestionAutoDelegateNotifications` remains mounted through pending-card removal for confirmed automatic success feedback. High-frequency countdown paint belongs only to the card's leaf component. Session actions accept an optional authoritative question directory while preserving existing directory resolution for their other callers.

VS Code webview tip delivery may directly call the exported `refreshQuestionAutoDelegate()` function. It resolves the current runtime at call time and invalidates the shared Query; this integration uses the existing export without a second DOM-event listener. Manual SDK claim conflicts preserve structured `status` and `code` through `assertSdkSuccess` and use the same refresh entrypoint.

### Worktree topology catalog reconciliation

`worktreeTopologySync.ts` owns renderer-level worktree catalog reconciliation. It starts from `AppEffects`, remains shared through a realm ref-count, and skips VS Code. The first stream-ready edge reuses pending startup enumeration and revalidates completed projects; subsequent ready edges repair reconnects. Topology changes, registry topology changes, and deduplicated unknown recovery directories force per-project catalog enumeration. Active projects cannot run twice in one lifecycle; unknown recovery reuses pending work, while topology changes during a read queue one trailing read. Recovery candidates are the union of live `activeSessions` directories and session-index snapshot `cachedDirectories`, so an empty worktree (no live sessions) still recovers catalog for other clients that only have index-backed directories. Candidate membership is semantic: a new Set/array with the same members does not force an extra catalog refresh. When a directory leaves the candidate set, its unknown/suppression bookkeeping is cleared so a later reappearance can recover again in the same ready epoch. Successful empty results authoritatively clear that project, failed reads preserve its prior catalog, and added or still-unloaded worktree directories start global session synchronization only when no loading/refreshing owner already covers them. Unknown-directory suppression begins only after every registered project completes successfully for its recovery epoch; failures retain bounded retry and lifecycle/runtime changes discard stale work.

| Layer / Store | Owns | Scope |
|---|---|---|
| child directory stores in `sync-context.tsx` | `session`, `permission`, `question`, `session_status`, `session_error_at`, etc. — non-transcript domains only | One directory |
| `scoped-blocking-requests.ts` | Blocking-request scope (`useScopedBlockingQuestions` / `useScopedBlockingPermissions`): catalog `parentID` subtree plus structured `task`/native `subagent` dispatch ownership. Foreground calls and completed tools with `metadata.status=running` contribute; child identity accepts `sessionId`/`sessionID`, parent identity uses explicit dispatch metadata or the owning part's `sessionID`. This keeps pending questions/permissions reachable before child catalog hydration and for fork + task reuse. The transcript reader applies synthetic reports in source order: `running` retains/restores ownership, final reports retire it, and redispatch reopens it. Ordinary user text cannot retire an edge. Edges provide ownership only, never live activity; child identities deduplicate and semantically equal snapshots retain stable references | One directory |
| QueryCache / TranscriptRepository | Production sole authority for transcript message/part/pagination boundary, request lifecycle, optimistic rows, SSE transcript merge, reconnect compensation | Transport + generation + directory + session |
| `session-ui-store.ts` | Session selection, draft lifecycle, abort prompts, worktree metadata, SDK-facing action entrypoints | App UI state |
| `useGlobalSessionsStore.ts` | Global active sessions, global archived sessions, `sessionsByDirectory` | All opened project/worktree session lists |
| session-index Query (`sessionIndexQueries` / `sessionIndexPinQueries`) | Authoritative session-index snapshot; pinned IDs derived from `pinnedSessionIds` plus in-window `time.pinned` | Transport-scoped pull + optimistic pin/unpin |
| `viewport-store.ts` | Scroll anchors, session memory, loading indicators | App UI state |
| `input-store.ts` | Legacy pending input state plus keyed draft metadata, hydration, persistence state, and DraftKey-scoped attachment views; explicit-key VS Code attach primitives (`addDraftVSCodeFileAttachment` / `addDraftVSCodeSelectionAttachment`); atomic root attachment replace via `replaceDraftRootAttachments` (single `commitDraftSnapshot` CAS, preserves text/composer/mentions/synthetic) | App UI state |
| `draft-attachment-resource-adapter.ts` | Explicit DraftKey attachment resource adapter for ChatInput/Assistant surfaces (add local, remove by attachmentID, root-only clear, replace root AttachedFile[] via single CAS + per-draftKeyString serial flight, VS Code file/selection); owns `resolveDraftAttachmentRefID` | App UI state |
| `message-composer-restoration.ts` | Thin facade re-exporting restoration builders + CAS (see sources/cas modules) | App UI state |
| `message-composer-restoration-sources.ts` | Sent/queue Composer restoration payload builders (path/mention/data-URL helpers) | App UI state |
| `message-composer-restoration-cas.ts` | Composer restoration CAS capture/commit/rollback (prior absence uses durable `deleteDraftSnapshot`) | App UI state |
| `session-history-mutation-coordinator.ts` | Serial flight for same-session revert/unrevert keyed by transport/generation/directory/session; failures never block the next op | App UI state |
| `conversation-order.ts` | Pure conversation-position helpers for revert visibility, dock, history, and slash undo/redo — `messageOrder`, never id lexicographic order | App UI state |
| `composer-send-manager.ts` | Per-surface submit flight plus new-session establishing follow-ups (client pending-admission chips) | App UI state |
| `composer-send-drain.ts` | After createWithPrompt materializes a session, drain establishing follow-ups into server/legacy queue | App UI state |
| `input-draft-metadata-store.ts` | Validated durable draft metadata, legacy staging, migration markers | Browser storage |
| `selection-store.ts` | Model/agent/variant selections | App UI state |
| `voice-store.ts` | Voice state | App UI state |

### Keyed draft metadata

`input-store.ts` owns memory-first validated `DraftRecord` state keyed by transport identity and draft owner. `DraftRecord` stores textarea-visible text, Composer Session/Paste sidecars, and attachment metadata; per-occurrence `AttachedFile` views, missing blob occurrence IDs, and attachment hydration/persistence state remain runtime memory. `packages/ui/src/composer/use-composer-controller.ts` projects the active `DraftKey` record into ChatInput and commits document plus file/agent mentions through `setDraftComposerState` as one revision. Primary session and new-draft keys retain their durable shape; an explicit `surface` owner isolates a secondary ChatInput surface. The durability and blob-reconciliation lanes admit all three owner kinds (`session`, `draft`, and `surface`) so Assistant surface attachments survive handoff and restart. Persistence enablement controls the durability lane while memory editing remains available. Composer ranges use UTF-16 offsets, and durable sidecars validate sorted non-overlapping ranges, unique IDs, bounded per-reference and cumulative Paste payloads, and stable Session IDs. Blob put and draft-reference retain complete before a snapshot containing that metadata enters the durability lane; quota and storage failures preserve editable memory views for explicit retry. Removal and replacement persist metadata before releasing old blob references. `moveDraftWithAttachments()` retains destination references, moves metadata, persists, then releases source references; synchronous `moveDraft()` remains URL-only. Hydration isolates transport generation, key epoch, and record identity, so delayed blob reads cannot replace newer attachment views. Disabled persistence keeps drafts and attachment views in memory without IndexedDB work. Legacy session drafts import into the migration's claimed transport; legacy Composer envelopes become visible text plus validated sidecars, and the legacy `new` record remains staged until `claimLegacyNewDraft()` receives its destination key. Queue admission and send ownership transfers remain outside this store.

Legacy imperative attachment actions route into the active `DraftKey` record and attachment views; an independent unowned in-memory bucket remains for callers without an active draft. Delayed FileReader completion stays scoped to its captured source key, and clearing that key invalidates the pending read. Legacy migration treats the durable staged snapshot claim as authoritative; a valid marker carrying another transport identity is repaired to that captured claim before cleanup, while malformed markers and failed repair writes preserve the staged data and fail closed.

`input-draft-durability-coordinator.ts` owns serialized draft durability. `input-store.ts` keeps memory-first records and submits scoped candidates through the coordinator; blob materialization, references, metadata ordering, rollback, release cleanup, and move transfers stay behind that boundary. Hydration seeds the coordinator once after migration, persists every touched snapshot, flushes durability before completion, and replays locally dirty keys after the durable baseline is available. Disabled persistence keeps editable memory records and blocks durable admission until re-enabled.

Text and Composer-state bursts use one per-store 40ms latest-wins persistence window. Memory revisions publish synchronously and persistence reports `saving`; flush drains the window before coordinator flush. Attachment, ownership, move, delete, retry, and other durability barriers absorb a pending Composer request for their keys and persist the latest complete record immediately. Disable clears pending timers and preserves dirty memory for a later enabled persistence pass.

Committed draft snapshot, durable delete (`deleteDraftSnapshot`), and ownership actions use per-key CAS epochs plus a captured runtime generation. The durability lane validates candidate currentness before every blob, cleanup, or metadata operation and validates it again before metadata persistence. A metadata-committed action adopts its durable draft or tombstone keys independently after post-write epoch changes; runtime-stale completions clear attachment views, missing-ref IDs, hydration, and both persistence maps in one publication while preserving newer memory records. Durable delete commits tombstone + metadata delete first, then removes the memory draft and clears ephemeral attachment/hydration/persistence maps when the key epoch is still current; revision/runtime races return conflict/stale and leave newer memory intact, while durable-stale reports `durable=true` with `current=false`. Ownership finalization evaluates source and destination epochs independently, so one durable source tombstone can coexist with a newer destination record. Composer restoration rollback requires `status=committed` and `current=true`; prior absence restores true absence through `deleteDraftSnapshot` rather than an empty snapshot. Revision increments require positive safe integers, including delete tombstones. Synchronous `deleteDraft` remains for in-memory-first paths that schedule deferred persist.

`snapshotViews` always resolves URL locators from `locator.url` (or an explicit same-value entry in `values`); existing attachment views never override a URL locator with a placeholder File/Blob. Blob locators may reuse `values`, existing view files, or durable data URLs. `replaceDraftRootAttachments` re-supplies every preserved synthetic URL locator into `values` so a root-only clear/replace keeps hydrated synthetic durable URLs.

Before `revertToMessage` / `stageMessageEdit` call `buildSentMessageComposerRestoration`, they read transcript file parts. A slim or url-less authored file part awaits `materializeTranscriptMessage` under the existing directory/session/message identity (repository single-flight), then re-reads parts. Complete file parts make no extra request. Materialize failure or a still-incomplete file body fails the edit explicitly and leaves the live composer/attachments untouched — attachments are never silently dropped. The action captures runtime generation; a stale materialize cannot commit into a new runtime. `buildSentMessageComposerRestoration` skips `slim === true` file parts before url/type parsing so a preview/stub url cannot be written into Composer; full data/file/http URLs restore as before.

Cross-runtime restoration rollback (`message-composer-restoration-cas.ts`) writes only through a capture matching the draft key transport. A missing matching capture or stale write returns `failed` and ends the best-effort attempt. Revision conflicts preserve the user's newer draft, and no retry queue or runtime subscription participates in restoration.

Root attachment send consumption (`draft-attachment-resource-adapter.ts`) serializes clear/restore/replace on the same per-`draftKeyString` lane across factory instances. `clearRootAttachments` clears root metadata in memory first through `setDraftAttachments`, so sent chips disappear immediately while store persistence continues. `restoreRootAttachments` merges failed-send attachments with live root metadata through one CAS.

Draft metadata hydration is single-flight per transport and returns an explicit success signal; external durable handoffs proceed only after that authoritative hydration succeeds. Android share handoff commits text, image blobs, and a hidden synthetic receipt in the same draft CAS. Composer submission atomically retains that receipt until native cancellation and runtime-correct Assistant navigation finish, then the bridge durably removes the receipt before finalizing its handoff journal.

## Session list rules

### Directory-scoped session list

Use the directory-scoped sync store when the UI needs the live session list for the **current directory**.

Examples:

- current chat/session switching
- per-directory session catalog bootstrap
- session/status/permission/question SSE updates (transcript SSE commits to Query via `sse-event`)

### Global session list

Use `useGlobalSessionsStore` when the UI needs a **shared global session cache**.

Current consumers:

- `useSessionAutoCleanup.ts`

### Live cross-directory session/status view

Use the sync hooks backed by aggregated child stores when the UI needs **live truth** for sessions or statuses across all initialized directories.

Current consumers:

- `SessionSidebar.tsx`
- `SessionNodeItem.tsx`
- agent/session activity surfaces using `useGlobalSessionStatus()` / `useAllSessionStatuses()`

Cross-directory selectors subscribe to the narrow child-store field they aggregate. Session aggregation listens to `state.session`; per-session status listens only to that session's `state.session_status` entry. Unrelated streaming events such as `message.part.delta` must not trigger global session/status scans.

`useRunningSessions` observes a caller-supplied unique ID set using live child-store authority. It publishes only changes in running membership, selects only those IDs in each child store, and makes no subscription for an empty set. Background-task candidates are transcript dispatch identities; only live busy/retry children appear in their list. Membership (not merely count) must change when one child settles as another starts.

Sessions titled `smartfetch-secondary` are temporary SmartFetch model calls. The
directory event reducer never inserts them into live child-store session lists,
and `aggregateLiveSessions` excludes them so sidebar/mobile merges cannot flash
them before `session.deleted` arrives. The same title blacklist is shared with
`useGlobalSessionsStore` and the server session index. Reserved leading tags
`[Scheduled]`, `[Assistant]`, and `[yuri-llm]` hide background sessions
even without metadata, before list limits and project activity promotion.
Other bracketed titles and mentions of a tag inside a title remain visible.
System sessions are also hidden from ordinary active/archived lists by a
  non-empty `metadata.yuri.assistant.assistantID`,
  `metadata.yuri.scheduledTask.taskID`,
  `metadata.yuri.smallModel.purpose`, or
  `metadata.yuri.llm.purpose`. Sessions with a non-empty
  `parentID` are also excluded from the root catalog (`isVisibleGlobalSession`
  and `aggregateLiveSessions` by default). The sidebar tree opts into
  `useAllLiveSessions({ includeChildren: true })` so explicitly loaded children
  survive aggregation and can attach to their parents. Title/system isolation
  still applies, and the tree builder never promotes children to roots when the
  parent is missing, archived, or system-owned. Metadata is ownership/isolation;
  `time.archived` is archive state; reserved title tags additionally exclude
  background work from the ordinary catalog. Direct open by sessionID+directory is
  unaffected. Assistant history and scheduled-task source surfaces remain the
  entry points.

Catalog visibility must not destroy live transcript caches. `session.created` /
`session.updated` remove system, unloaded subagent, and archived sessions from the live
directory list only. Already-loaded child identities remain eligible for live
updates, rename, and metadata patches so an expanded subtree does not disappear
on its next event; unknown children are not inserted by these events. They do **not** call `dropSessionCaches` / Query
`purgeSession` for those rows. `yuri:session-metadata` replaces metadata
on an already-known row and applies the same list-only hide when the committed
patch makes the session system-owned (create-before-persist race). Wiping status on hide is reserved for temporary
SmartFetch secondaries and for `session.deleted`. Scheduled tasks and assistants
archive while still streaming — wiping on archive is what made mid-run viewing
look nothing like a normal live session. When caches are wiped,
`dropSessionCaches` clears non-transcript domains only; Query `purgeSession`
owns the transcript key families (canonical InfiniteData, transport-page,
tail/reconcile/checkpoint). A deleted session, a wiped temporary secondary, and
an ordinarily evicted session all leave pagination clean — a later visit reads
`unknown` and performs one authoritative tail refresh.
The global event router includes catalog visibility in its change signature, so
a metadata-only ownership change on `session.updated` removes the previous
visible row even when its title and archive state have not changed.

`useCurrentSessionEntity(sessionID)` owns current-session entity resolution for the desktop Header and mobile Header. It prioritizes the matching cross-directory live session, then the matching global active session. A resolved entity remains available for two seconds during a brief source gap; clearing or changing the session ID immediately clears that fallback.

Renderable messages and session identity are independent completeness signals. Missing session identity keeps `session.get` eligible even when the repository transcript is already resolved, blocks prompt submission while preserving the mounted primary Composer and its editable draft, and receives a bounded current-view retry. The subagent read-only prompt banner requires a confirmed child `parentID` before first paint; loading, missing, cached cross-directory, root, and generic read-only states never display it. Once that child identity is confirmed for the current chat view, `resolveSubagentReadOnlyBannerLatch` keeps the parent target and last-known agent/provider/model through temporary live-list gaps (`session.updated` hides subagents from the directory list; recovery may reinsert the row) and resets when the view identity changes. Parent navigation derives its target identity from the authoritative child `parentID`; a cached parent entity enriches its title and directory. Cover the latch in `components/chat/chatPromptAvailability.test.ts`.

`scoped-session-status.ts` owns exact `(directory, sessionID)` status reads and subscriptions. A missing child-store snapshot reads as `unknown`; a successful directory status snapshot with no matching entry reads as `idle`. Its registry subscription rebinds when a requested directory store appears, and status listeners ignore parts plus other session IDs.

`session_error_at` is a live per-session timestamp written from `session.error` and v2 `session.execution.failed` with `callbacks.now`. It is not persisted history and is not invented from ordinary `session.idle` / `session.status` idle / `session.execution.succeeded` / `session.execution.interrupted`. The next authoritative `busy` or `retry` (`session.status`, `session.execution.started`, or a directory status snapshot applying busy/retry) clears that session's entry; `handleEvent` also drops that session's `type:"error"` notifications on `session.execution.started` so `useLatestSessionError` does not keep a stale failure across retry. `useSessionErrorAt(sessionID, directory)` is read-only (`bootstrap: false`) and notifies only when that session's `session_error_at` value changes. The error text itself is kept in the notification store (`type: "error"`) and the in-memory `session-error-log` for diagnostics; OpenCode does not persist the failure reason on the session row after reload.

Imperative cross-directory session lookups use the cached ID index from `getAllSyncSessionMap()`. The index is rebuilt only when a child store's `state.session` reference changes; permission lineage checks must reuse it instead of rebuilding a full session map per call.

### Mutation responsibility

`useGlobalSessionsStore` is not maintained by SSE directly. It is kept correct by:

1. shared global fetch/reconciliation via `loadSessions()` / `refreshGlobalSessions()`
2. direct mutation from session actions after successful SDK calls:
   - create
   - title update
   - share
   - unshare
   - archive
   - delete
   - retention cleanup batch archive/delete

This keeps cold/global lists responsive without requiring a refetch after every change.

Live activity/status indicators must not depend on this cache. They must derive from aggregated child-store state.

Cross-directory status aggregation resolves duplicate session entries by the
latest live session source. Session-index ordering timestamps and persisted
status transitions are owned by the Yuri server's global event
subscriber. Renderer session events update visible metadata only; time-only
session updates, busy/retry transitions, and token/message delta events do not
replace the global session list or write the SQLite index. The session-index
SSE tip observer remains active after startup so user-message and task-completion
ordering revisions promote their session inside its project immediately.
The desktop tray's one-shot cross-project status seed compares canonicalized
directory and session-ID membership. Directory/session iteration order changes
reuse the existing seed, while a membership change during an in-flight seed is
coalesced into one latest-target follow-up.

Sidebar directory refreshes are intentionally bounded snapshots, not full catalogs:

- active and archived requests are independent and capped at 20 rows per directory
- directory-sync bootstrap also loads only 20 root sessions; it no longer performs a 500-row full pagination pass or a 200-row mixed root/child prefetch
- active requests coalesce by directory with bounded concurrency
- active pagination stores a per-directory cursor; reaching the local Show more boundary requests and appends the next 20 roots
- child sessions arrive through live `session.created` events. Historical recovery
  runs only on an explicit parent-tree expansion, via official `session.list` with
  `parentID` and directory, following opaque next cursors in 50-row pages. Short raw
  pages are exhausted even when OpenCode returns an end-anchor cursor. Already-known
  children do not imply completeness. Query coalesces in-flight reads by transport,
  generation, normalized directory and parent; reopening refreshes, without polling
  or mount/selection prefetch. Page failures keep the previous tree, and runtime or
  directory-store replacement fences late results. The startup watchdog must not
  fan out one request per active or persisted parent.
- Active identities missing from those bounded catalogs are the narrow exception:
  the activity identity coordinator fetches only live IDs and missing ancestors,
  never every historical child of each root.
- `loadingDirectories` means no usable active snapshot; `refreshingDirectories` keeps stale rows visible
- archived rows load only when the archived bucket is expanded
- retention must wait for `hasLoadedFullCatalog` and use `ensureFullGlobalSessionsLoaded()`, never treat a bounded directory snapshot as authoritative for cleanup

### Runtime session index cold-start ownership

The runtime session index (SQLite-backed) provides one durable session-summary
source. The legacy per-directory `localStorage` session list is removed
on child-store creation and must not be reintroduced. `main.tsx` establishes a
startup barrier before React effects; `SessionStartupCoordinator` starts the
session-index flow immediately: SQLite hydrate (`GET /session-index`) is fired
without waiting for settings so the last snapshot can paint first (local-first /
server-cache-first). On the client, TanStack Query owns that GET as transport-
scoped SWR (`queryKeys.sessionIndex.snapshot(transport)`), while a separate
runtimeKey-scoped persistent snapshot (`yuri.sessionIndexStartupCache`, at most
eight runtime entries and 1 MiB) seeds
stale first paint so one saved connection can reuse LAN↔relay cold-start rows.
On mobile, different Relay addresses for the same Host remain separate
connections with separate runtime keys and snapshots, even with shared LAN
candidates. The
persistent payload is only the public session-index summary (revision, sync
progress, directory session rows) — never credentials, tokens, messages, or
attachments. Query/local storage accelerate paint only; server SQLite + GET
remain authoritative. A failed authoritative GET keeps the last good seed; a
successful empty snapshot clears rows under the existing merge rules; a
501/unsupported `null` must not be written as a successful empty storage entry.
Startup requests one Host-owned 30-day historical backfill, with persisted
runtime-scoped completion and page checkpoints. It does not submit the project
or worktree catalog, nor schedule a deferred catalog refresh. Later startups read
the local index; normal live events maintain it. Backfill pages commit atomically,
then release normal
global and directory bootstrap. Concurrent early + startup hydrate callers
share one in-flight GET. A runtime that reports the capability as unsupported
uses the existing bounded SDK-backed path. Desktop main splash dismisses when a
cached snapshot is restored, or when both OpenCode init and hydrate have
settled (so an empty list is not shown before the restore attempt finishes).

**Startup directory priority** (`planSessionStartupDirectories` +
`startSessionIndexStartup`):

| Condition | Immediate POST `/session-index/sync` set | Blocking `startupSyncProgress` | Deferred (P1) |
|---|---|---|---|
| No SQLite cache (`hasCachedSessionIndex=false`) | `{ startup: true }`, no directory set | Yes — wait until backfill settles | None |
| Cache hit | `{ startup: true }`; Host skips completed backfill | No — hydrate returns cache | None |

Only explicitly unsupported Hosts retain the legacy P0/P1 SDK fallback. Network
failure must preserve the local index rather than trigger catalog-wide fallback.
That fallback's P1 reuses the existing server enqueue + tip/GET observer path
(`startSessionIndexBackgroundSync` / `syncSessionsForDirectories`); it must not
introduce a parallel sync pipeline. The only allowed client-side browser cache
for session-index is the transport/runtime-scoped Query + startup snapshot
above (stale paint only). Runtime switches still discard in-flight work through
`captureSessionIndexRuntime` / `isCurrentSessionIndexRuntime`, and Query memory
clears on transport identity change via the shared query lifecycle.

Every global session-index asynchronous entry captures the runtime generation
and transport identity. Snapshot hydration, startup sync, persistence, and
tip-driven snapshot reloads commit only while that capture remains current.
Authoritative GET traffic goes through session-index Query helpers (which call
`loadSessionIndexSnapshot` via `runtimeFetch` so relay stays transparent).
`loadSessionIndexSnapshot` shares one in-flight GET per runtime generation,
transport and cancellation owner. `waitForSessionIndexInvalidation` coalesces busy
tips (`sync.active || sync.enriching`) in a fixed 1000ms window starting at the
first tip; later busy tips never reset it. Idle tips (including legacy tips with
no sync flags) retain the 100ms trailing debounce. During a busy window they
shorten its deadline to the earlier of the existing deadline and 100ms from
receipt, so completion promptly loads authority. Stream-ready keeps its existing
100ms debounce; abort and the safety timeout retain their cleanup and semantics.
This client bound also covers older Hosts that emit every background revision.
The Host coalesces background progress tips in fixed 500ms trailing windows and
flushes the latest revision immediately on a new batch, idle, external changes
such as pin/rename, or stop. Internal revisions and long-poll waiters still advance
on every change; tip coalescing never replaces authoritative snapshots.
External writes carry the optional `cause: 'change'` on their immediate Host
tip. The parser only accepts this value and ignores unknown causes without
rejecting the event. These tips take the 100ms debounce/earlier-deadline path even
while sync or enrichment is busy, so pin/rename/archive changes do not wait for
the 1000ms progress window. Older Hosts without cause retain the busy-tip policy.

Regression budget (Relay cold start): a startup publishes hundreds of busy tips
in bursts spaced wider than 100ms, and every observer resolution is a full
snapshot GET (~170KB per Relay round trip). Debounce-only handling measured
12-57 snapshot GETs per mobile cold start. `useGlobalSessionsStore.test.ts`
("dense busy tip storm") bounds a ~1.2s storm to at most 3 sequential GETs and
requires the final idle revision to load; do not route busy tips through the
debounce path or arm a hang-break while idle.
Successful non-null POST/GET snapshots write back through the Query helper so
memory and the runtimeKey persistent seed stay aligned.

Tip-driven observers use `ensureSessionIndexRevisionQuery` with the latest live
SSE revision watermark. A completed, non-invalidated live Query snapshot already
covering that revision is shared even if another observer's GET has finished.
Disk seeds (`dataUpdatedAt: 0`) never satisfy this check. Newer tips, reconnect,
timeout and explicit refresh still read authority; no TTL suppresses revisions.

The startup observer in `startSessionIndexStartup` never exits — it keeps
watching for later tips — so it disables the wait hang-break
(`safetyTimeoutMs: null`) whenever server sync is idle. An armed hang-break
inside a re-entering wait is a fixed-interval poll, not a rescue:
Trace-20260804T171706 shows `GET /session-index` every 1.5s for the life of the
app, each one re-rendering the entire sidebar (~120ms of main thread). The
hang-break stays armed only while `sync.active` is true, which is the one window
where a tip can be published between POST `/sync` returning and the subscription
attaching. Idle waits resolve on a tip, a stream-ready edge, or abort.

Password-gated runtimes force a fresh settings hydration after authentication
and keep the app tree behind the auth gate until persisted project paths have
been applied. This prevents a pre-authenticated `401` settings request from
becoming the cached startup result consumed by the session coordinator.

## Empty queue bootstrap

Queue snapshot descriptors authoritatively include `itemCount` at their revision.
`message-queue-server-runtime.ts` materializes zero-count descriptors as complete
empty scopes without a detail GET; non-empty scopes still page and validate all
items. This applies to bootstrap, tip catch-up and snapshot-backed mutation repair.
Supplied first pages retain normal validation. Failed snapshots preserve prior
scopes, and runtime/generation/revision fences still reject stale commits. The
128-scope regression checks zero empty-detail requests and populated→empty→retry
transitions, including failed refresh preservation.

## Session message loading

### Native projection SWR and revisit continuity

Selection's cold path enters `ensureTranscriptInitial`, sharing the repository's durable seed, request state and single flight with mounted observers. Leaving a session does not invalidate its scoped response; runtime/projection/read-epoch retirement does. Selection-dependent todo/status side effects still stop after navigation.

Hot ensure, explicit refresh, observe checks and reconnect use the same `refreshFromAuthority` touched-message reconciliation. Concurrent refreshes share one promise per runtime/directory/session/read epoch/projection revision. Unchanged message/part references survive; a failed fetch preserves the prior transcript. Repository disposal retires late refresh completions.

Hidden-to-visible recovery drains its captured gap through a new stream-ready edge even when heartbeats are fresh: transport activity alone does not prove transcript completeness. A reconnect arriving during an older compensation read schedules a trailing read before the shared recovery promise settles. Directory reconnect recovery also uses the repository refresh flight rather than independently fetching/applying a recovery page. Regression coverage: `__tests__/event-pipeline-resume.test.js`, `session-transcript-reconnect-compensation.test.ts`, and `sync-context.reconnect-flight.test.ts`.

Recovery marks cached scopes stale, prioritizes viewed/busy/observed sessions, and limits per-directory concurrency to two. It uses native projection through the repository, never Host anchor scans, continuation rounds or destructive recovery resets. Inactive scopes refresh on observation; successful observe checks have a 60-second throttle and failures remain retryable. A disjoint new tail retains cached older rows but adopts the new native cursor so the missing middle remains pageable. Gap pages insert chronologically among retained rows rather than ahead of the entire cache.

Behavior tests: `session-actions.test.ts` (A→B→A), `transcript-repository-query-adapter.test.ts` (SSE races, shared refresh, disposal), `session-transcript-reconnect-compensation.test.ts` (native recovery scheduling), `session-transcript-long-gap.runtime.test.js` (100-message gap and cursor traversal).

### Transcript repository seam (QueryCache sole production authority)

`TranscriptRepository` is the unified read/command contract for session
transcript data. **QueryCache / TranscriptRepository is the sole production
authority** for transcript message, part, and pagination boundary. Child
directory stores hold only non-transcript domains (session catalog, status,
permission, question, …).

It covers:

- **Reads**: flat transcript data (`messageOrder`, `messagesByID`,
  `partsByMessageID`, `boundary`, `liveRevision`), pagination projection
  (`hasPreviousPage`, `isComplete`, `cursor`, `loadedTurns`, `boundary`),
  request lifecycle (`getRequestState`), per-message exact-fill status
  (`getMessageMaterializationState`), hydration phase
  (`getHydrationState`: `idle` / `p0` / `p1` / `p2` + `p0Satisfied`),
  and single-message / parts selectors.
- **Commands**: `http-page` (purpose =
  `initial` / `prepend` / `recovery` / `materialize`), `sse-event` (message /
  part events only), `sse-event-batch` (ordered multi-event SSE merge with one
  rebuild per flush frame), `optimistic-add` / `optimistic-confirm` /
  `optimistic-remove`, `materialize-snapshots`, `remove-message`, and `reset`
  (clear or rebuild tail). Production never uses a `commit-reduced` command.

Modules:

| Module | Role |
|---|---|
| `lib/reasoning-projection-client.ts` | Leaf includeReasoning flag + revision (no store/React). Synced from `useUIStore.showReasoningTraces` (init/hydrate/setter). Read by `runtime-fetch`, `event-pipeline`, transcript adapter. |
| `transcript-repository.ts` | Contract types, pure pagination/transcript projections, SSE event-type guard, command union (`http-page`, `sse-event`, `sse-event-batch`, optimistic, `materialize-snapshots`, `remove-message`, `reset`); `messageNeedsExactMaterialization` / `messageNeedsExactRevalidation`; `hasTailAssistantMissingSettledCompletion` (lost settle-tick gap detection: missing completed, or stop without positive tokens); optional `materializeMessage` / `getMessageMaterializationState` / `getHydrationState`; P0/P1/P2 helpers |
| `transcript-repository-query-adapter.ts` | **Production** Query-backed implementation: canonical InfiniteData in QueryCache; active-scope retain on `subscribe`; cache budget enforce; per-scope projection cache (one `projectFlatFromTranscriptData` per immutable canonical reference shared by `getTranscript` / pagination / message / parts readers until notify/purge); `fetchPreviousPage` / `ensureInitial` (cold authority tail + enter-and-sync hot reconcile); on-demand `materializeMessage` (single-flight, idle/loading/ready/error); optional injected `durableStore` first-paint + persist queue; durable-seeded slim or open tool/reasoning/file parts exact-fill via `session.message` after the authority tail (≤4 concurrent FIFO; settled full rows skip); post-write durable byte evict with retained-scope protect; destructive reset / purgeSession / purgeGeneration; `resetReasoningProjection` (toggle-safe Query clear without durable wipe or listener drop); closed `showReasoningTraces` bypasses durable seed/write and discards stale async via projection revision |
| `session-authority-revalidate.ts` | Enter-and-sync 30s window keyed by transport+generation+directory+sessionID; stamped only after a successful authority pull |
| `transcript-repository-store-adapter.ts` | **Test-only / pure-merge** child-store-backed adapter: maps commands onto pure reducers for unit tests and residual pure-merge helpers — not production SyncProvider binding |
| `session-transcript-query-cache.ts` | Key-family shapes (canonical / transport-page / tail·reconcile·checkpoint), active-scope registry, QueryCache LRU enforce, purgeSession, purgeGeneration, destructiveReset; incremental `sessionID → canonical scopes` index (`listCanonicalScopesForSession`) kept in sync with QueryCache add/remove and cleared on purge/evict/dispose |
| `session-cache-limits.ts` | Shared platform capacity targets (VS Code 4 / mobile 12 / default 40 sessions) plus durable body budgets (`getTranscriptDurableByteBudget`: 4 / 12 / 40 MiB) |
| `session-transcript-reconnect-compensation.ts` | Native recovery scheduler — stale marking, viewed/busy/observed demand, per-directory concurrency, native repository refresh, failed-fetch retention and retry, 60s successful observe-check throttle |
| `transcript-event-broadcast.ts` | Pure helper: list every current-runtime canonical scope that should receive one transcript `sse-event` (multi-directory broadcast; zero hits fall back to resolved directory) |
| `transcript-reconnect-compensation-runtime.ts` | Registration seam; production `mountProductionTranscriptStack` registers the Query controller so SyncProvider `onRecoveryContextCaptured` / `onCompensation` reach it |
| `transcript-exact-fill-scheduler.ts` | Process-wide exact `session.message` fill queue (concurrency ≤4, `user` ahead of `background`, same-key coalesce). Used by `materializeTranscriptMessage` and durable-seed background fills |
| `transcript-repository-runtime.ts` | Production binding revision + `bindTranscriptRepositoryInstance` (Query) / test-only store bind; `fetchTranscriptPreviousPage` / `ensureTranscriptInitial` / `retryTranscriptInitial` / `materializeTranscriptMessage` (shared exact-fill scheduler) / `getTranscriptHydrationState` / `getTranscriptMessageMaterializationState` / `refreshTranscriptFromAuthority` / `purgeTranscriptSession` / `listCanonicalTranscriptScopes` |
| `session-projection-api.ts` | Official v2 `GET /api/session/:id/message` projection page via Host shallow proxy + `runtimeFetch`; normalizes `SessionMessage.Info` to Message+Part; unknown variants stay as placeholders |
| `transcript-repository-production.ts` | `mountProductionTranscriptStack` (registry + budget + Query repo + compensation; default runtime durable store, optional injected `durableStore`) and Host turn-page production fetcher (`fetchProductionTranscriptTransportPage` → Query `http-page`) |
| `session-todo-projection.ts` | Hydrate-path todo seed: project the latest loaded `todowrite`/`todoread` list into `store.todo` + persist when live `todo.updated` never arrived. No extra HTTP. |
| `transcript-diagnostics.ts` | Client diagnostics hub: named `feat` events (`transcript`, `task`, and `perf`), redacted snapshots (bounded user text only; no assistant bodies/tokens/URLs/titles), bounded recorder, export schema `yuri.client-diagnostics.v1`; `transcript-diff` before/after identity snapshots; `task-row` / `task-click` lifecycle facts; `perf-window` aggregates |
| `transcript-diagnostics-runtime.ts` | Production selector: About switch (beta default on, stable default off), IndexedDB/memory sink, export/download, `recordTranscriptDiff`; command path uses `shouldRecordTranscriptCommandDiagnostics` then lazy suppliers on `recordTranscriptCommandDiagnostics` |
| `perf-diagnostics.ts` | App-level perf probes (`feat: perf`, `kind: perf-window`): always-on longtask + event-loop lag, duty-cycled FPS (first 3s of each 30s window), haptic counters; writes only while the About diagnostics switch is on |
| `transcript-diagnostics-diff.test.ts` | Canonical snapshot capture + added/removed/partsChanged/downgraded/optimisticLost contracts |
| `transcript-diagnostics-command-gate.test.ts` | Command eligibility: disabled switch / SSE delta noise / unchanged SSE batches never invoke expensive transcript/request/hydration suppliers |
| `transcript-diagnostics-indexeddb.ts` | IndexedDB ring buffer (`TRANSCRIPT_DIAGNOSTICS_LIMIT` = 500): single live connection + single-flight open; single in-flight/scheduled `flushFlight` coalesces many appends onto one readwrite transaction (add + trim); pending queue bounded to last-N; read/clear use call-time seq barriers (not a blind while-drain) so post-op appends stay queued and export/clear observe only ≤ barrier data |
| `transcript-diagnostics-indexeddb.test.ts` | Connection reuse, single-flushFlight batching, seq read/clear barriers, fake-transaction rollback + slow-write backpressure, last-500 bound, failure isolation |
| `transcript-repository-projection-cache.test.ts` | Multi-reader warm path projects once per immutable canonical reference; notify fans out without dropping a still-valid same-raw projection; raw identity change clears derived slots; empty/cross-scope isolation |
| `transcript-repository.test.ts` | Focused seam tests (reads, all purposes, SSE, optimistic, reset, materialize/remove, subscribe) |
| `session-transcript-query-cache.test.ts` | Capacity constants, key families, active retain, LRU order, purge families, long growth, destructive reset, generation isolation, adapter integration |
| `session-transcript-reconnect-compensation.test.ts` | First-ready skip, priority set, concurrency, failure/retry, inactive observation, generation cancellation and runtime registration |

**Client diagnostics hub:** Query adapter, Task rows, and About export share one local recorder. Each event names a `feat` (`transcript`, `task`, or `perf` today). About has a switch: prerelease versions default on, stable versions default off, and the user can override. Export appears only while the switch is on. **Command recording gate (hot path):** `shouldRecordTranscriptCommandDiagnostics` decides eligibility **before** any expensive work — order is (1) command kind eligible, (2) reject SSE `message.part.delta` noise and `changed === false` SSE/batch frames, (3) About `isEnabled`. Only then may `recordTranscriptCommandDiagnostics` resolve lazy `transcript` / `request` / `hydration` suppliers (value or `() => value`). Disabled / noise / unchanged paths must not call those suppliers. **IndexedDB sink ownership:** production uses one process connection with single-flight open, versionchange/close recovery, and a single coalesced `flushFlight` (at most one scheduled/in-flight exclusive flush — no per-append chain node). Each flush captures one batch at the exclusive boundary onto one readwrite transaction (add + trim to `TRANSCRIPT_DIAGNOSTICS_LIMIT` = last 500); it does **not** while-drain post-read/clear appends in the same turn. Pending queue is also bounded to last-N. **read/clear seq barriers:** at call time the driver records `barrier = nextSeq` into `pendingOpBarriers` *before* enqueue on the exclusive chain. A concurrent flush may only write `seq <= min(barriers)`; later appends stay queued. `read` flushes up to its barrier then readonly-snapshots the store (so export never observes post-read appends). `clear` drops pre-barrier pending (including failed re-queues, settled as resolved) then clears the store, leaving after-clear appends intact for a follow-up flush. Full transaction abort rolls every add back (no half-commit); failed batches re-queue ahead of newer pending without tight auto-retry. Failures invalidate the connection and isolate later ops. Memory sink remains the test/no-IDB fallback. User-message text is copied into snapshots (400-char bound; credential-shaped values become `redacted-text`) so duplicate or optimistic user rows can be located. Assistant/system bodies, URLs, tokens, titles, prompts, agent names, and attachments stay out. SSE `message.part.delta` and unchanged connection batches are not recorded. Each `transcript` event records `source` (`network` / `query-cache` / `durable-cache` / `sse`), optional `durationMs`, request status, hydration/paint order (`lastMessageIDs`), command/SSE type, and sanitized `error` / `httpStatus` so GET vs cache vs on-screen order and settled load-failed walls are reconstructable. `purpose: load-failed` is the visible "unable to load this conversation" wall; `purpose: retry` is the user retry. `kind: transcript-diff` is a before/after identity snapshot (`messageIDs`, per-message part/slim/full/optimistic counts, plus bounded user text) recorded around user send/edit/delete/refresh and reconnect compensation / materialize / destructiveReset. Diff fields are `addedMessageIDs`, `removedMessageIDs`, `partsChanged`, `downgraded` (full parts replaced by slim-only), and `optimisticLost` (optimistic row vanished or became non-optimistic without `time.completed > 0`). Capture is read-only `getTranscript` and is swallowed on throw. `feat: task` records compact Task-row lifecycle facts (`kind: task-row` on identity/status change, `kind: task-click` on row click or queued open): parent/child session IDs, whether a child id is present, tool status, finalized/background/effective-active/suppress-loading/delegating, child/parent `session_status` (`idle`/`busy`/`retry`/`missing`), idle-confirmed, navigate capability, directory presence, and click outcome (`opened` / `queued` / `capability-off` / `missing-directory` / `navigate-rejected`). Recording is gated by the same About switch as transcript events and never writes when the switch is off. `feat: perf` (`kind: perf-window`) is produced by `perf-diagnostics.ts`: always-on longtask PerformanceObserver + 1s event-loop lag probe, plus duty-cycled FPS sampling for the first 3s of each 30s window; haptic success counts come from `notePerfHapticFired`. Window flush writes only while the About switch is on (otherwise counters reset with no record). Export fields include optional `fpsAvg`/`fpsMin`/`fpsP10` (omitted when no samples), `longTask*`, `eventLoopLag*`, `haptic*Count`, optional Chromium `jsHeap*MB`, `visible`/`foreground`, and `platform`; `sessionID` is `app`. Probe callbacks are try/catch-wrapped so diagnostics never affect the call path. Export writes `yuri.client-diagnostics.v1` JSON from the local ring buffer; native `diagnostics.downloadLogs` is optional and never replaces an empty local report with a failed fetch. Capacitor uses `YuriMedia.saveFile` (iOS document picker / Android create-document) so export is a real file save, not clipboard or `navigator.share`. Android writes a cache file first and drops `dataBase64` from the persisted plugin call so DocumentsUI pause/restore cannot `TransactionTooLarge`; the create-document MIME is `application/octet-stream` because `application/json` crashes some OEM pickers on confirm.

**Ownership boundary (QueryCache sole production authority):**

- Production transcript **writes and reads** bind a **Query-backed** repository
  from SyncProvider via `mountProductionTranscriptStack`: one active registry,
  one cache budget (30s min-residency), one Query repo, one reconnect
  compensation controller. Binding revision re-subscribes observers after
  provider-bind. Runtime identity uses `subscribeRuntimeEndpointChanged` (no
  polling); stack lifecycle is independent of ordinary directory switches.
- **UI history pagination**: Chat / Context / timeline call
  `fetchTranscriptPreviousPage` (Query `fetchPreviousPage`,
  `cancelRefetch:false`). Success / availability read repository pagination +
  request state via `useSessionTranscriptPagination` and
  `useSessionMessageLoadState`. There is no production `useSync.loadMore` /
  `sync.loadMore` facade.
- Initial / recovery / materialize / selection: production transport fetcher
  (`fetchProductionTranscriptTransportPage`) enters Query as `http-page`
  directly, or via `ensureTranscriptInitial` / `ensureInitial`. On-demand
   exact fills use `materializeTranscriptMessage` → Query `materializeMessage`
  (`session.message`, captured transport+generation, `materialize-snapshots`).
   Durable first-paint seeds the canonical transcript from the local cache
   before the authority tail **only while canonical is still empty**. After
   `readSession` resolves, `ensureInitial` re-checks emptiness: a non-empty
   canonical (HTTP `initial` won the race) skips seed — older rows load
   through `fetchPreviousPage`, not a late seed. If a seed still lands on a
   non-empty canonical, unowned snapshots insert by `time.created` (same as
   reconcile-page), never append to the tail.    Seeded tool / reasoning / file parts schedule a background exact
   `session.message` fill only when the store still holds a slim part of
   those types, or the message snapshot is still open (`isMessageSnapshotOpen`).
   Settled messages whose matching parts are already full skip revalidation
   and report materialization `ready` (cold-start must not fan out one exact
   fetch per historical tool/reasoning row). Remaining fills run with bounded
   concurrency (≤4 FIFO) after the authority tail lands. Authority-tail pull
   itself is gated by `seededAuthorityPending`, independent of the exact-fill
   pending set.
   An `http-page initial` (authority tail, recovery) normally collapses the
   chain to one tail page with the tail's cursor. When the tail's oldest
   record is already held by an existing page, the chain is paged history
   the tail cannot extend: `rebuildFromReducedState` keeps the page layout
   and the chain's existing older boundary
   (`resolveOverlappingTailBoundary`). Collapsing there rewinds the cursor
   onto rows the client holds, so each following prepend re-downloads them
   and a user scroll-load adds nothing. A tail that overlaps nothing (gap or
   durable-only seed) still collapses so older fetches fill the gap.
   Slim text parts take the on-demand exact-fill path
   (`messageNeedsExactMaterialization` requires `isSlimPart`, and the set
   includes `text`) so an explicit `materializeMessage` replaces a summary
   with the Host full body. They stay out of the durable-seed revalidation
   set (`messageNeedsExactRevalidation` remains `{tool, reasoning, file}` plus
   slim/open gates) so cold-start text-only messages do not fan out exact
   `session.message` fetches.
   Visible slim file images subscribe to that message's live parts so the fill
  upgrades in place. File `url` / `slim` are part of merge equality so an exact
  fill is not dropped as a no-op. A fill that leaves slim parts is `error`, not
  `ready`.
  A late result after a runtime switch is discarded and does not write the
  current Query. SSE, optimistic, and recovery reconcile apply through the
  repository command path. Store adapter / pure reducer paths are **tests or
  pure merge only**. Activity-lane loading UI is not wired here.
- Production transcript **reads** go through repository observers in
  `transcript-repository-observers.ts`, exposed as
  `useSessionMessages` / `useSessionParts` / `useSessionMessageCount` /
  `useSessionMessagesResolved` / `useSessionTranscriptPagination` /
  `useSessionMessageRecords` / `useSessionMaterializationStatus` /
  `useEnsureSessionMessages` / `useUserMessageHistory` facades in
  `sync-context.tsx`. Chat, Context Panel, timeline, activity, queue auto-send
  completion/turn, and RevertedMessageDock
  consume repository projections only (session.revert metadata may still come
  from the directory session list). Message-record snapshots and materialization
  status are built from repository TranscriptData + catalog `session.revert`;
  observer subscribe schedules `ensureTranscriptOnObserve` for reconnect-stale
  inactive scopes. Multi-scope readers use
  `subscribeTranscriptScopes` + `readTranscriptCompletionSignature` /
  `readTranscriptMessages`.
- Message and materialization selectors reuse a single immutable repository
  snapshot keyed by selector/equality policy, scope, enabled/resolved state and binding revision.
  Parent edits and no-op notifications do not rescan the transcript. User-input
  history also reuses its projection until transcript identity or the current
  session's revert boundary changes; unrelated directory fields do not notify it.
  These caches live with the mounted reader and retain only its last source/result.
  Render-time snapshots and scope-dependent subscription factories use `useMemo`,
  not event-time callbacks: a scope switch reads the new data during render and
  reattaches the subscription after commit. `transcript-repository-observers.hooks.test.tsx`
  exercises 300 messages, 50 edits/notifications/stream updates, revert, empty success,
  selector changes, disabled readers, scope/binding replacement and cleanup.
- `useSessionMessageRecords(..., { enabled })` freeze/resume: when
  `enabled === false` (phone predecessor underlay, hidden retained views),
  the hook holds a **scope-stamped** painted list
  (`sessionID` / `directory` / `store` / `bindingRevision` /
  `transportIdentity` / `generation`). Same-scope frozen `getSnapshot`
  returns only that stamped list and **must not** re-read live
  `getTranscript` (that bug painted a silent body under an animating status
  line). Scope identity changes while frozen drop the old snapshot and seed
  the new scope once. **Frozen subscribe is low-frequency only:**
  `subscribeTranscriptRepositoryBinding` + `subscribeRuntimeEndpointChanged`
  so binding/runtime identity can refresh the stamp without high-frequency
  transcript content, directory-store, or ensure-on-observe work. Active
  mode keeps full repository content + catalog store + binding/runtime
  subscriptions and may schedule `ensureTranscriptOnObserve`. Resume
  (`enabled` true again) re-subscribes content and seeds from live
  authority. This freezes message-list reactivity for that surface only —
  it is **not** a claim that the whole mobile home, every background store,
  directory SSE, status aggregation, or Query authority writes stop.
- Production session actions (last-assistant model, optimistic dedupe, send
  presence wait, revert/unrevert/stage/fork source messages and parts, message
  counts, selection cache reuse) read via `getTranscriptRepository` /
  `getTranscript` / `getMessage` / `getParts` / `hasSession`. Directory
  resolution prefers session catalog / status / permission / question and
  Query `listCanonical` inventory — never child-store message ownership.
  Fork target discard uses Query `destructiveReset`; unrevert may
  destructiveReset when message count does not grow. Imperative
  `getSyncMessages` / `getSyncParts` / `getSyncSessionMaterializationStatus`
  / `resolveMaterializedSessionDirectory` also use repository projections.
- Production `State` / DirectoryStore does **not** define `message` / `part` /
  history-boundary fields. Transcript SSE is pure
  `applyTranscriptDirectoryEvent` in `transcript-event-reducer.ts`; production
  `applyDirectoryEvent` ignores message/part events (Query `sse-event` owns
  them). Routing index ingest uses catalog + Query inventory. Streaming
  derives from `session_status` + repository tail. `dropSessionCaches` is
  non-transcript only; Query `purgeSession` owns transcript purge. Reconnect
  candidate selection does not scan store transcript. Production transport
  recovery lives in `transcript-parent-recovery.ts` (Query classifier owns
  retries; no nested store page-loader commit).
- Covered writers: `http-page` (initial/prepend/recovery/materialize), SSE
  `sse-event`, optimistic add/confirm/remove, `materialize-snapshots`,
  `remove-message`, narrow `reset`, Query compensation `reconcile-page`.
- Pure internals remain: `reduceSessionMessagePage`, `materializeSessionSnapshots`,
  `applyDirectoryEvent`, `mergeSessionTranscript` — adapter/model / test only.
- **Not** owned by the repository: session catalog, status, permission, question,
  todo, session_diff, and multi-domain eviction (`dropSessionCaches` for
  session.deleted / non-transcript cache eviction). Those keep their existing writers.
  `todo` is written by live `todo.updated` SSE; after transcript hydrate
  (`loadMessages`, session cache reuse, reconnect recovery, materialize),
  `session-todo-projection.ts` may fill an unoccupied `store.todo[sessionID]`
  from the latest loaded todowrite/todoread part so clients that missed the
  write event (typical mobile) still show the list. Occupied keys, including
  an explicit empty list, are never overwritten, and empty projections do not
  clear existing data.
- Query projection cache (per canonical scope key): while the immutable
  InfiniteData / `SessionTranscriptData` reference (`cachedFrom`) is
  unchanged, the first reader pays `projectFlatFromTranscriptData` once;
  later `getTranscript`, pagination, `getMessage`, and `getParts` reuse the
  same projected `TranscriptData` object identity. **`notify` only fans out
  listeners** — it does **not** drop a still-valid same-raw projection (that
  forced duplicate `projectFlat` work on every query event). When the
  canonical raw identity changes, derived message/parts/pagination slots are
  cleared and the next reader rebuilds against the new projection. Purge /
  destroy / destructive reset still delete the scope map entry. This is
  reference sharing on one projection, not a second authority store.
- QueryCache transcript LRU is production-active:
  - Capacity reuses `session-cache-limits` (VS Code 4 / mobile 12 / default 40)
    per transport / generation / directory bucket for **inactive** canonical
    sessions; min-residency protects freshly ensured/observed scopes. The
    mobile **12** inactive-session LRU bound remains authoritative for
    QueryCache eviction (distinct from ChatContainer retained-view entry
    limits).
  - Active retain = TanStack Query observer count **or** repository listener
    scopes via an explicit active-scope registry (cache subscribers alone do not
    increment Query observers). A subscribed scope therefore also attaches a
    disabled keep-alive `QueryObserver` to its canonical query (re-attached when
    the query is recreated after purge), so TanStack `gcTime` cannot remove a
    transcript that is still mounted; unsubscribe releases it and normal GC resumes.
  - Active transcripts keep every loaded page; inactive order by canonical
    `dataUpdatedAt` LRU.
  - `purgeSession` cancel+removes canonical, transport-page, and reserved
    tail/reconcile/checkpoint key families.
  - Destructive reset purges the old cursor/task/checkpoint chain, ensures a
    fresh tail, and on ensure failure leaves empty/failed state without
    restoring old authoritative data. Delete/evict only purge.
  - Runtime switch: `cancelTranscriptReconnectCompensation` then
    `purgeGeneration` for the previous transport/generation identity.
- Transcript hydration phases (ticket 05): repository `getHydrationState`
  is the only writer of `phase` (`idle` / `p0` / `p1` / `p2`) and
  `p0Satisfied`. UI reads via `useSessionTranscriptHydration` /
  `getTranscriptHydrationState` and must not push phases. P0 latches when
  the latest authored user turn is readable and the same-turn assistant has
  displayable parts or an in-progress Activity-shell row. A user-only tail
  stays unsatisfied. Initial HTTP / durable seed that meets P0 enters `p0`
  immediately. In-flight prepend or more than one authored turn is `p1`.
  In-flight per-message materialize is `p2`. After work settles, phase
  returns to the highest satisfied stage. A later empty read cannot drop a
  latched P0 back to skeleton. Runtime `purgeGeneration` resets the latch.
  ChatContainer / Activity wiring is not in this slice.
- Durable transcript cache (ticket 11): successful `upsertSettled` writes on
  the persist queue schedule `evictToBytes` with
  `getTranscriptDurableByteBudget()` (VS Code 4 MiB / mobile 32 MiB / default
  40 MiB). Eviction is coalesced: it runs once after every enqueued persist has
  settled (a 50-message page triggers one check, not 50), and each persist
  promise resolves after that check. The IndexedDB adapter tracks its committed
  byte total, so an under-budget check skips the full index scan; deletes,
  orphan repair and overlapping writes invalidate the total and the next check
  rescans. Another tab's writes can leave the total stale until that rescan.
  `activeRegistry.listRetained()` scopes stay protected. Hash-skipped writes do
  not schedule a check. `clearAll` / `clearCurrentRuntimeTranscriptCache` wipe
  the current runtime backend only (Electron local → HTTP/SQLite; otherwise
  IndexedDB). `clearGeneration` still hits both backends. `destroy` stays
  lifecycle-only. Settings UI is not wired here.
- Native reconnect compensation is production-registered. Ready with
  `isReconnect:true` refreshes the viewed/busy/observed set after replay;
  first ready skips gap work. Disconnect capture marks cached scopes stale
  without copying messages. Recovery uses `refreshFromAuthority` for warm
  scopes and `ensureInitial` for cold scopes. Neither clears cached content.
  Non-stale observe checks reuse the same refresh with a 60-second successful
  check throttle. A failed check preserves rows and remains retryable.

Pagination projection is derived solely from repository `SessionHistoryBoundary`
(`unknown` / `has-more` / `exhausted`). Request lifecycle is
`repository.getRequestState` (loading / ready / error). Session catalog, status,
permission, question, and message queue stay outside this repository. The
`reset` command is transcript-scoped only: it purges the target session's
Query transcript families (and optionally rebuilds from a fresh tail). It must
not call `dropSessionCaches` and must not clear `session_status`, `todo`,
`permission`, `question`, or `session_diff`.

### Module map

Session transcript HTTP pull and SSE push converge at the **Query-backed**
TranscriptRepository (production sole authority):

```
HTTP pull (initial / prepend / recovery / materialize)
  session-message-policy.ts          limit per runtime + purpose (single source)
  session-merge-strategy.ts          (purpose, stale) → frozen merge strategy
  session-message-reducer.ts         pure page → transcript draft (model/test)
  transcript-repository-production   fetchProductionTranscriptTransportPage
                                     v2 projection + parent recovery
  transcript-repository-query-adapter
                                     http-page → canonical InfiniteData (QueryCache)
  transcript-repository-runtime      fetchTranscriptPreviousPage / ensureInitial
                │
                ▼
        QueryCache / TranscriptRepository (message / part / boundary / request)

SSE push (live transcript increments)
  event-pipeline.ts                  WS/SSE transport
  handleEvent → listTranscriptEventBroadcastScopes
              → TranscriptRepository.apply(sse-event) per matching scope
  transcript-event-reducer.ts        pure applyTranscriptDirectoryEvent
                │
                ▼
        QueryCache / TranscriptRepository

  Transcript `sse-event` commands broadcast to every canonical scope whose
  sessionID matches on the current transport/generation. Zero inventory
  hits fall back to the resolved directory (apply is a no-op when that
  scope has no canonical). Child-store session_status / todo / permission
  routing stays single-directory.

UI history pagination
  Chat / Context → fetchTranscriptPreviousPage
                 → useSessionTranscriptPagination + useSessionMessageLoadState
```

### Event pipeline recovery barrier

`event-pipeline.ts` owns the browser-side reconnect barrier that pairs with the
Host global WS `replay events → ready` protocol:

- Global WS reconnects may deliver buffered `event` frames before `{ type:
  "ready" }`. The pipeline flushes queued events on ready so reducers merge
  replay before compensation starts.
- Disconnect, visibility hidden, system resume (`yuri:system-resume`),
  pageshow (bfcache), and online-driven reconnect capture a recovery context
  with `lastEventId`, `disconnectedAt`, and `runtimeGeneration`.
- Each ready barrier publishes **one** `onCompensation` trigger carrying that
  context (or current live tip + generation when no gap was captured). The
  trigger always includes `isReconnect`: `false` on the clean first ready,
  `true` when a recovery context was captured for a real gap. SSE and WS share
  the same hook so reconnect, visibility restore, and system resume use one
  compensation seam.
- **WS protocol consistency:** JSON parse failure, an unknown/missing top-level
  frame `type`, or an `event` frame whose payload cannot be normalized are real
  transport faults (not silent drops). The pipeline keeps the last
  **successfully ingested** `eventId` (ingest success is explicit; `eventId`
  advances only after a domain event is enqueued), captures recovery context,
  closes the socket, and enters the normal disconnect/reconnect path so the next
  ready compensation is `isReconnect:true`. In `auto` mode these faults also arm
  the SSE fallback window. Bad frames never call `reportTransportActivity`, so
  corrupted input cannot postpone heartbeat recovery. Frame bodies and other
  sensitive payload data are never logged. SSE keeps its existing per-event
  drop semantics for non-normalizable payloads.
- `onReconnect` remains the connection-state hook for non-transcript resync
  (status, catalog, blocking requests). Production wires
  **`onRecoveryContextCaptured`** (checkpoint capture with `lastEventId`, once
  per gap, before any replay merge — covers transport errors, visibility hidden,
  pageshow, system resume, and online) and `onCompensation` through
  `transcript-reconnect-compensation-runtime.ts` to the registered Query
  controller. `onDisconnect` stays connection UI/state only so visibility-only
  gaps are not missed. Ready + `isReconnect === true` runs Query gap
  compensation; first ready (`isReconnect:false`) is a lightweight skip.
  Immediate/capture sets include `activeRegistry.listRetained()` scopes that may
  lack a canonical query entry.
- Runtime switch cancels compensation and `purgeGeneration` for the previous
  transport/generation identity via `subscribeRuntimeEndpointChanged`.
- Relay stays transparent: sockets still open via `openRuntimeWebSocket` with
  URL-token auth; SSE still uses bearer headers. This barrier does not change
  transport authentication.

Rules that keep this single-sourced:

- Production HTTP transcript pages enter Query only through the production
  transport fetcher → repository `http-page` (or `ensureInitial` /
  `fetchPreviousPage`). Exact one-message fills use `session.message` through
  `materializeMessage` / parent recovery (same single-flight helper). No
  production callsite fetches `session.messages` and writes a child-store
  transcript map.
- `session-message-policy.ts` is the only place a page-size number appears.
  Purpose (`initial` / `prepend` / `recovery` / `materialize`) determines the
  limit; no `RECONNECT_MESSAGE_LIMIT`-style constants exist elsewhere.
- `session-merge-strategy.ts` is the only place that resolves how one fetched
  HTTP page folds into existing transcript state. `resolveSessionMergeStrategy({
  purpose, stale })` returns a frozen `SessionMergeStrategy`; the Query
  adapter, pure reducer's apply gate, and materialization's message/part
  merge only read that value. Layers must not re-derive drop/backfill,
  insert-only/upsert, or streaming preservation from `purpose` or staleness.
- `session-message-reducer.ts` holds no SDK/Query/store side effects; it is a
  pure function so all four purposes stay unit-testable (store adapter / tests).
- UI transcript selectors read Query / TranscriptRepository projections via
  repository facades — never child-store message/part maps.
- Pagination fact ownership is exclusive: v2 projection page responses are
  **transport input** into Query; repository `SessionHistoryBoundary` is the
  **only client-side fact** for older-history availability; request lifecycle
  is `getRequestState` and must never be read for cursor/complete/loaded-turns.
- `displayParts.ts` is the only place that decides when the parts a view already
  painted may shrink. See below.

### Display part monotonicity

HTTP and SSE channels both update repository parts for a message, so a single
commit can hand the UI fewer parts than the previous commit: a `materialize`
page for a still-open assistant omits tools SSE already admitted, and a part map
is briefly empty between commits. Painting those frames removed rows the user
was watching and put them back on the next frame.

`displayParts.ts` owns the invariant, and `buildSessionMessageRecordsSnapshot` in
`sync-context.tsx` is where it is applied — the snapshot is the stable model every
view consumes:

- `allowsAuthoritativeShrink(info)` — a settled assistant (`finish` or
  `time.completed`) and every non-assistant row follow authoritative repository
  parts exactly. User rows must, or optimistic part replacement would paint twice.
- `mergePartsForDisplay(previous, incoming, info)` — while an assistant turn is
  open, parts the snapshot already published are unioned back in by part id, at
  their previous relative position. An unchanged lagging frame resolves to the
  previous array reference, so the snapshot and the turn projection behind it are
  not rebuilt.
- Explicit trade-off: a genuine `message.part.removed` on a still-open assistant is
  held until the message settles. Aborts stamp `finish`/`error`, which releases the
  hold on the next commit.

Views must not re-derive this. A render-phase hold cannot distinguish a lagging page
from a real removal, and feeding its own output back as the baseline turns a
one-frame regression into permanently stale UI. `streamingTailEntry.ts` subscribes to
repository parts for streaming text and calls the same `mergePartsForDisplay`, so
both readers agree on when a frame may shrink.

### Context panel session transcripts

- Web and Electron ContextPanel chat tabs render an in-realm strict-read-only transcript through the root `SyncProvider`. They read the same Query/TranscriptRepository transcript and directory-scoped non-transcript stores as the primary chat and do not create an independent sync lifecycle.
- Browser and preview iframe surfaces retain their existing ownership and bridge behavior.
- The direct `?yuriPanel=session-chat` embedded entry remains available for compatibility, while ContextPanel chat rendering always selects the in-realm transcript.
- A panel transcript's domain identity is the normalized `(directory, sessionId)` target. Its geometry/view identity is `JSON.stringify([runtimeKey, surfaceId, normalizedDirectory, sessionId])`; `surfaceId` is scoped to normalized `(directoryKey, tabId)`. Keep these identities separate when changing viewport restoration or retained-view behavior.
- Nested panel navigation is local to the `(directoryKey, tabId)` surface. It accepts same-directory targets, maintains anchor/current/stack metadata, and never writes the primary `setCurrentSession()` selection.
- ContextPanel retains a bounded panel-local `React.Activity` cache of three transcript views and 32 MiB. The active view is touched, hidden views pause effects, estimate callbacks update their matching view, and closing a tab removes every retained nested view for that tab.
- Context panel transcript capabilities are strict read-only: nested-session navigation is available within the panel directory; composer, session mutation, and primary-selection ownership remain outside the surface. Once a viewed session is authoritatively confirmed as a child session, its fixed read-only execution footer remains mounted through temporary session-identity gaps and resets with the panel view identity. Primary `ChatContainer` (including mobile nested-session pages) uses the same confirmation rule for its read-only execution footer via `resolveSubagentReadOnlyBannerLatch`, so a live-list hide of the child row cannot flash the footer to the metadata-less banner.
- Cover planner, navigation, geometry key, cache touch/estimate/close, render-mode, and viewed-session behavior in `components/layout/contextPanelSessionSurface.test.ts`.

- HTTP page → transcript draft conversion is owned by the pure reducer
  `session-message-reducer.ts` (`reduceSessionMessagePage`). Page purpose
  (`initial` first load, `prepend` history pagination, `recovery` reconnect,
  `materialize` orphan/missing-part repair) is an input, not a second merge
  vocabulary. The reducer resolves one `SessionMergeStrategy` from
  `(purpose, liveRevisionStale)` via `resolveSessionMergeStrategy`, carries that
  strategy on `ReduceSessionMessagePageResult.merge`, and passes it into
  `materializeSessionSnapshots` through the `merge` option. Materialization
  reads message/part merge modes and streaming preservation from the strategy
  (`shouldPreserveStreamingParts(merge, role)`); it does not re-derive them from
  purpose. (A separate local role check in materialization still decides empty
  snapshots: assistant rows store an explicit `[]` renderability marker so
  materialization status can settle aborted turns; user/system rows
  keep non-empty local parts when the snapshot is empty — idle/materialize
  turn pages must not wipe a bubble that SSE already delivered — and leave the
  key absent when both sides are empty. That empty-key policy is not part of
  the merge strategy.) The reducer also performs optimistic merge,
  returns reference-stable state when unchanged, resolves the session's next
  `SessionHistoryBoundary` (`result.boundary` + `boundaryChanged`; the legacy
  flat `result.meta` is a derived projection), and emits commands such as
  `clear-optimistic`. Production commits the reduced draft into Query
  InfiniteData via the Query adapter `http-page` path; store-adapter callers
  (tests) may still commit a pure draft surface in one update. A
  boundary-only page (unchanged message references) still commits the
  boundary. The reducer never touches SDK/Query/store. Fetch errors
  (`ok: false`) preserve prior state and never write empty success.

  Strategy dimensions (`SessionMergeStrategy`):

  | field | values | meaning |
  |---|---|---|
  | `onStale` | `drop` \| `backfill` | discard the page, or still apply it as hole-filling |
  | `messages` | `upsert` \| `insert-only` | replace existing message objects, or only add absent IDs. Insert-only also copies missing terminal settle fields (`finish`, `time.completed`, `error`, and positive `tokens` when live counts are still zero) onto the live object; live terminal fields and positive tokens are never cleared |
  | `parts` | `replace` \| `skip-existing` | fetched parts are authoritative, or leave messages that already have parts |
  | `preserveStreaming` | `assistant` \| `all` \| `none` | which roles keep live parts the snapshot omits or truncates (streaming text/output, in-flight tools, and mid-turn completed tools) |
  | `protectOptimistic` | `none` \| `keep-unless-full` | unconfirmed optimistic parts (`__yuriOptimistic`) keep the local set when incoming is slim or empty; a non-empty full snapshot still replaces |

  Resolution (`id` is a debug label, not a behavioral input):

  | purpose | stale | id | onStale | messages | parts | preserveStreaming |
  |---|---|---|---|---|---|---|
  | `initial` | — | `initial` | drop | insert-only | replace | assistant |
  | `prepend` | — | `history` | drop | insert-only | skip-existing | assistant |
  | `materialize` | — | `materialize` | drop | insert-only | replace | assistant |
  | `recovery` / `reconcile-page` | no | `recovery` / `reconcile-page` | backfill | upsert | replace | assistant |
  | `recovery` / `reconcile-page` | yes | `recovery-backfill` | backfill | insert-only | skip-existing | assistant |

  Staleness (`liveRevision > capturedRevision`) therefore downgrades two
  dimensions for recovery and reconcile-page: `messages` goes from `upsert` to
  `insert-only`, and `parts` goes from `replace` to `skip-existing`. A stale
  reconnect page still supplies messages/parts the SSE gap swallowed (`onStale:
  backfill`), but never replaces existing live messages or their already-held
  parts. Insert-only may still copy missing terminal settle fields (`finish`,
  `time.completed`, `error`) onto a live assistant so Activity can auto-collapse
  after idle/Query backfill; a lagging snapshot cannot strip fields the live
  row already has.   Current recovery/reconcile still upserts messages and replaces parts
  against server truth. Current `reconcile-page` (non-stale) additionally
  sets `protectOptimistic: keep-unless-full`. When a local message already
  holds an unconfirmed part (`__yuriOptimistic: true`), a slim or
  empty incoming snapshot keeps those local parts as a whole — Host
  reconnect pages can carry an older server copy with a different slim
  part id, and `preferExistingFullOverIncomingSlim` only shields the same
  part id. A non-empty full incoming snapshot still replaces (authoritative
  confirmation, same as SSE `message.part.updated`). Message shell fields
  (`time`, …) still upsert. Other purposes, stale backfill
  (`skip-existing`), reset, and edit/`remove-message` are unchanged.
  Every other purpose drops the page when stale
  (`shouldDropStalePage(purpose)`), except a cold empty transcript: the first
  tail still applies so the skeleton can leave. Note the historical helper names:
  `mergeMessages` is insert-only while `mergeRecoveryMessages` is an upsert —
  the strategy field names that asymmetry explicitly.

  Known limitation: `initial` resolves to `insert-only`, so a first-screen load
  cannot refresh a message body the server has since changed for settled full
  rows. Durable-seeded tool / reasoning / file parts still schedule one
  background exact `session.message` fill when the store holds a slim part or
  the snapshot is open; settled full parts skip that fan-out. Whether to widen
  insert-only itself is a separate decision; the table makes the behavior
  visible.
  Ticket 05: a stale `initial` / `materialize` page no longer drops when
  liveRevision advanced — it backfills missing ids and keeps live rows.
  User-triggered refresh is a reconcile, not a reset: `refreshFromAuthority`
  fetches a fresh tail, then merges `{type:"http-page", purpose:"reconcile-page"}`
  with `capturedLiveRevision` taken **before** the fetch and `liveRevision` at
  apply time. It does **not** issue `reset`. After a non-stale merge it deletes
  only canonical messages that are absent from the new page, have
  `time.created` strictly later than the page's oldest message (the tail-window
  anchor), and are not unconfirmed optimistic rows (`__yuriOptimistic`).
  Messages older than the anchor stay — a tail page must not truncate already-
  loaded history. Optimistic rows stay until server confirmation or a separate
  timeout. An empty page skips the deletion pass (no anchor). Fetch failure
  keeps the prior transcript and does not apply. `clearOptimisticShadow` runs
  only for ids actually removed. `reconcile-page` already preserves the history
  boundary / cursor / loadedTurns (Host `complete` ends a compensation round,
  not older-history exhaustion); refresh keeps that, because older-than-anchor
  pages remain.   SSE that advances revision during the pull trips
  `STALE_RECOVERY` and skips the deletion pass so live objects are not
  overwritten. The fetch is outside the
  InfiniteQuery observer, so `getRequestState` stays `ready`;
   `refreshTranscriptFromAuthority` publishes an in-flight signal
   (`transcript-authority-refresh-flight`) for mobile title hints. The whisper
   stays up only while that refresh is in flight, during cold first paint
   (no transcript yet), or while reconnecting before any messages exist.
   A content-renderable transcript hides it even if the socket is still reconnecting or
   the InfiniteQuery observer is still `isFetching`. Background catch-up has
   its own ref-counted signal (`transcript-resync-flight`): the reconnect
   recovery tail pull for materialized sessions in `resyncDirectoryAfterReconnect`,
   every compensation reconcile flight (`pumpDirectory`), and stale-on-observe
   `ensureInitial` mark it. The whisper means a known gap is being chased
   (disconnect, background resume, marked-stale session), so it also shows for
   warm transcripts while those flights run and clears when the last
   overlapping flight ends; every mark ends in a `finally`, so a failed fetch
   cannot strand the hint. Routine verification fetches stay silent by design:
   while foregrounded the SSE stream merges every canonical scope live, so
   hot revalidation (`runAuthorityHotRevalidate`), idle materialization, and
   the observe-time head check almost never find a diff — whispering there
   would flash noise on every session switch past their revalidation windows.
   Native V2 metadata-only message rows do not count as a loaded transcript:
   the title uses `useSessionMaterializationStatus`, matching Chat's cold
   first-paint gate. Missing content keeps the hint through idle/ready request
   gaps; a settled error ends it until retry. The painted hint is smoothed at the display layer
   (`createSyncHintSmoother` in `useMobileTranscriptSyncHint`): it appears
   only after 250ms of sustained work and stays 1000ms past the last flight
   clear, because one foreground resume legitimately runs several relayed
   recovery/reconcise flights (visibilitychange, pageshow, system-resume,
   debounced online each trigger their own cycle). The flight registries stay
   exact; only the whisper rendering is hysteresis-debounced. Smoother state and
   timers reset on session/directory change, immediately dropping the old hint.
   Desktop session context-menu
   "Sync messages", the dedicated-mobile overflow "Sync messages", and the
   mobile session row-actions sheet all call
   `refreshSessionTranscript`. Do not route those buttons through `ensureInitial`
   (enter-and-sync reconcile without the in-range delete pass) or `destructiveReset` (ensure failure blanks the chat).

- **Enter-and-sync hot revalidate.** A hot cache (canonical pages present,
  boundary known) used to make `ensureInitial` a no-op (`staleTime: Infinity`).
  Entering a session now performs one light authority check:
  - `use-sync.syncSession` and `fetchMessagesForSession` short-circuit only
    when the last successful authority pull for that
    `(transport, generation, directory, sessionID)` is younger than
    `SESSION_AUTHORITY_REVALIDATE_WINDOW_MS` (30s). The window is stamped in
    the adapter after a real successful pull — never on a failed or skipped
    load. Runtime/generation isolation is in the key.
  - `ensureInitial` on a hot cache that is **not** `activeRegistry`-retained
    joins `refreshFromAuthority`. It snapshots message/part references before
    GET and reconciles per touched id; SSE on B cannot freeze untouched A.
    Automatic and explicit refresh share the same scope flight.
  - Retained scopes (repository `subscribe` / live UI) skip the hot pull —
    SSE already owns that tail. `setCurrentSession` fires
    `fetchMessagesForSession` before React commits, so the newly entered
    session is not retained yet and still revalidates.
  - Fetch failure keeps the prior transcript (Failure Is Not Empty), does not
    stamp the window, and does not surface as request `error`. Existing
    `getTranscript` data is never cleared; `getRequestState` may be `loading`
    while the check runs.
  - `refreshFromAuthority` is a user-triggered reconcile (not reset); see above.
   The chat load-error wall has no transcript to keep, so Retry calls
   `retryTranscriptInitial` (`destructiveReset` + fresh ensure) and the gate
   treats that click as `hydrating` until the reload settles.
    Manual refresh remains available during busy/retry, including stale local
    status after a missed terminal event. Request-touched rows preserve live
    SSE updates, failures retain content, and a successful pull reconciles
    active status with runtime/store fences (`use-sync.refresh.test.tsx`).
    Send self-heal: if the event stream has been silent past
   the stale threshold, `waitForConnectionOrThrow` reconnects before trusting
   `isConnected`; a hung prompt times out and requests the same reconnect so
   "Sending message" cannot stick forever.
   Open / focus / 「同步消息」 force GET the v2 projection tail and merge as
   `{type:"http-page", purpose:"reconcile-page"}` (non-optimistic in-range
   absences deleted only after a non-stale merge; optimistic rows protected).
   `ensureInitial` may still short-circuit a hot cache
   on other ensure/selection paths; those buttons and the force-GET refresh
   must not use it.
 - Production application orchestration for transcript pages is owned by
   `transcript-repository-production.ts` + the Query adapter: official v2
   projection via `fetchProductionTranscriptTransportPage` (limit=20 order=desc,
   continuation token = Host `cursor.next` under desc / `cursor.previous` under
   asc, parent recovery, abort signal), then repository `http-page` /
    InfiniteQuery `fetchPreviousPage` / `ensureInitial`. First paint and authority
    refresh use projection only, with no `/context` fetch or overlay. Projection
    normalization owns compaction checkpoints; barrier updates retain their
    lifecycle fences. A missing authored-user anchor may require up to four extra
    projection pages, followed by exact parent recovery when needed. These reads
    restore the visible turn and remain enabled on mobile. Prepend keeps
   already-visible overlapping ids in place and only inserts truly new earlier
   rows in Host page order while the continuation cursor advances independently.
   Empty system-only older pages may advance the Host cursor while keeping prior
   records. A repeated continuation (`request.before === response.cursor`) is a
   non-retryable transport-page contract error **before** Query cache write so a
   stuck same→same page cannot warm `staleTime: Infinity` and block later Host
   fixes; explicit retry must issue another HTTP. Transport-page Query owns
   classified 502/503/504 retry (max 2); InfiniteQuery and `ensureInitial` must
   not stack a second budget. One older-history interaction loads exactly one
   page, and that page makes at most 3 fetch attempts (1 + 2 classified
    retries); a first-paint attempt with a complete turn anchor issues one
    projection GET; a prepend attempt issues one projection GET. Stale pages gate with `shouldDropStalePage(purpose)`.
   Loading / ready / error status lives on repository `getRequestState`. Pure
   `reduceSessionMessagePage` remains the model for merge math (Query adapter
   and test store adapter).
- Canonical transcript InfiniteData lives in QueryCache under
  transport/generation/directory/session keys. SSE/WS enter only through
  repository `sse-event` (not as raw transport-page cache entries). Runtime
  switches cancel compensation and `purgeGeneration` for the previous identity;
  stale generation results never commit.
- Session selection / ensure / reactive sync share Query single-flight for the
  same scope so mount/remount must not issue duplicate tail requests, and a
  smaller concurrent request must not satisfy a larger request.
- `queries/sessionStatusQueries.ts` owns runtime- and directory-scoped
  `/session/status` pull snapshots for reconciliation. Its Query entry uses
  `staleTime: 0`, forwards the Query abort signal, and shares one in-flight GET
  across concurrent callers with the same transport and directory. Query data
  carries the request-start timestamp created inside the shared `queryFn`, so
  every joined caller applies the same conservative authority boundary.
- `queries/sessionActiveQueries.ts` owns process-global
  `v2.session.active` (`GET /api/session/active`) single-flight keyed by
  transport identity **and** runtime generation (no directory). Concurrent
  directory reconnect and post-message-pull callers on the same
  transport+generation share one HTTP request; a new generation never reuses
  an older in-flight request or cache entry. Query completion is gated by
  `assertRuntimeCurrent` so a superseded generation cannot commit.
  `client.getSessionActive()` returns a three-state result:
  - `supported` — HTTP 200 with a strict `{ [sessionID]: { type: "running" } }` map
  - `unsupported` — HTTP 404 / 405 / 501 (older OpenCode)
  - `unknown` — 401, 5xx, network, or malformed body (never empty success)
- `session-status-reconciliation.ts` owns authoritative status snapshot fuse and
  post-message-pull convergence. Each resync issues **parallel** directory
  legacy `/session/status` and process-global active membership pulls, then
  fuses them (`fuseActiveWithLegacyStatus`):
   - active running + legacy retry still inside `next` → keep retry metadata
   - active running + expired retry → busy (the attempt has resumed)
   - active running + busy / absent → busy
  - active supported + absent from membership → idle (stale busy converges)
  - active supported + absent from membership + `tailOpenSessionIds` → keep
    an existing busy or retry claim so a briefly incomplete membership
    snapshot does not downgrade a live turn. Idle or missing legacy status
    stays idle: opening a session must not invent a run from a historical
    assistant that lacks finish/completed.
  - active unknown / unsupported → legacy only
  - directory reconnect restore IDs are the child-store catalog, the viewed
    session (even before its row is stored), and global-index sessions for
    that directory. Bootstrap does not publish `session_status_snapshot_at`
    when that directory still has no known session IDs.
  - a live step/text/tool/reasoning frame (`noteLiveSessionActivity`) marks a
    missing or idle session busy. Restart can miss `session.execution.started`
    while those frames continue.
  - both unusable → preserve prior status; **do not** advance
    `session_status_snapshot_at`
  - active supported with a failed legacy load still fuses (empty legacy map)
  - fuse scope is directory-local only: `candidateSessionIds` ∪ this
    directory's legacy status keys. Pure process-global membership IDs from
    other directories are never written into the wrong child store
  - empty candidates + failed legacy + active listing only foreign IDs →
    preserve prior status; **do not** advance `session_status_snapshot_at`
  After each terminal reconnect-compensation outcome for an immediate session,
  the production stack confirms directory session status once so the child
  store can recover live status from its authoritative status endpoint. Native
  transcript recovery never resets the cache due to an anchor or scan budget.
  Authority boundary uses the earlier of the two request-start timestamps so
  SSE/WS status observed during either in-flight window keeps precedence via
  `session_status_observed_at`. Unknown session IDs are never invented outside
  the candidate + directory-local snapshot apply set. Only a successful
  fused/legacy boundary with at least one directory-local apply ID advances
  `session_status_snapshot_at`. After such a successful apply, the module
  converges the global busy/retry fallback for the same directory and apply-id
  set, building the payload from **post-apply** child-store status so live
  SSE/WS that won via `session_status_observed_at` stays preferred over the
  older snapshot (non-idle entries only; absence within apply IDs means idle).
  Failed loads, unusable dual paths, empty apply sets, and stale resyncs
  **do not** converge — they preserve the existing global busy/retry fallback.
  Session selection, reactive sync, forced sync, reconnect, and materialization
  share the Query request layer. Idle, empty, history, stale, and superseded
  pulls add zero status requests.
- `session-todo-projection.ts` seeds `store.todo` after transcript hydrate
  without a new HTTP round-trip. Live `todo.updated` remains authoritative;
  projection only fills a missing key from the newest loaded todowrite/todoread
  part. Cache-reuse session opens still seed, because eviction can drop
  `store.todo` while Query still has the transcript.
- `opencode-event-normalizer.ts` is a pure transport-ingress normalizer that
  runs **before** directory resolution and coalescing. It accepts legacy
  `{ type, properties }`, current `{ type, data, location, durable }`, and
  global `{ directory, payload }` envelopes; strips versioned type suffixes
  (`session.status.1` → `session.status`); drops durable `sync` replicas so the
  same logical event is not consumed twice; maps current `session.status` into
  the legacy Event reducer contract; and exposes admission / domain-activity
  hints for   `session.next.*` without inventing `message.part.*` events.
  `event-pipeline.ts` keeps `/global/event` WS/SSE + Relay (never
  `client.v2.event.subscribe`). WS URL and runtimeFetch message/SSE GETs carry
  `includeReasoning=false` from `reasoning-projection-client` when
  `showReasoningTraces` is off; toggle reconnect drops pending batches. Current
  `session.next.*` frames emit `onNormalizedEvent` only and skip the legacy
  reducer queue. Official durable streams use `session.step.*` /
  `session.text.*` / `session.tool.*` (from `@opencode/client`); those enter
  the transcript SSE whitelist and `transcript-event-reducer` live overlay.
  `session.step.started` bootstraps assistant identity + envelope `created`
  (never `time.created: 0`, which breaks turn attribution). `session.step.ended`
  / `.failed` stamp finish/cost/tokens/error and completed time. Ingress keeps
  envelope `created` as `properties.eventCreated`. Canonical `session.status`
  still enters the reducer and coalesces per session. Execution terminals
  (`session.execution.succeeded|failed|interrupted`) call the same
  `onServerSessionIdle` path as legacy idle. Top-level unread (the blue dot)
  is recorded from `session.execution.succeeded`; deprecated `session.idle`
  is only a fallback and must not double-count that completion. A successful
  completion stays unseen until a later explicit view — the selected session
  and a focused window do not mark it read at completion time. Projection GET keeps assistant
  `tokens`/`cost` for TPS. `sync-context.handleNormalizedOpenCodeHints` issues
  **one** bounded repository materialize / ensure for the currently viewed
  session on terminal `session.step.ended` / `.failed` and
  `session.next.step.ended` / `.failed` only.
- **P2 promptAsync admission gate (documented, not switched):** OpenCode 1.18
  `v2.session.prompt` does not yet expose a per-item immutable
  provider/model/agent/variant admission contract matching Yuri's direct
  send and durable queue requirements. Direct-send and the durable message
  queue therefore remain on `promptAsync`. Do not implement a pseudo-atomic
  `switchAgent` / `switchModel` then `prompt` path as a substitute.
- Session materialization coalescing is scoped to the owning directory store.
  A remounted `SyncProvider` must start its own commit path even when the
  runtime, directory, and session ids match an old in-flight request; transport
  single-flight can still share the HTTP response, but the new store must not
  reuse a promise that only commits into a detached store.
- Product **`limit` means authored-user turns**, never message count. Budgets are
  **link-tiered** via `isRelayModeActive()`: **local/LAN** first paint **6** turns
  and prepend **4** turns; **Relay** first paint **2** turns and prepend
  **4** turns. Repository pagination `loadedTurns` accumulates turn budgets
  across pages. Host→OpenCode message
  scan chunk is **server-owned** (`_inner_scanLimit` /
  env `YURI_SESSION_TURN_SCAN_LIMIT`, default 100); the shared client
  omits `scanLimit` on the wire. Optional client `scanLimit` remains an
  explicit override only. Initial / recovery / materialize / selection use the
  production transport fetcher →
  `GET /api/yuri/sessions/:id/messages?turns=…` (no scanLimit by default)
  and commit via repository `http-page` / `ensureInitial`. Policy lives in
  `session-message-policy.ts`. Incomplete Host pages may recover missing parent
  user messages by exact ID (up to eight). A missing or failed parent fetch is a
  miss: the Host page stays, and one 404 must not fail the initial transcript.
  Authoritative complete pages skip parent recovery. OpenCode 2 stores each
  assistant step as its own message, so one long turn (typical for subagents)
  can fill the 20-message first projection page with no authored user row;
  turn projection would then render nothing. The initial fetch walks older
  projection pages by cursor until an authored user turn appears, history is
  exhausted, or four extra pages (100 messages) were scanned
  (`extendInitialPageToAuthoredUserTurn`); the page keeps the oldest cursor.
  OpenCode 2 `session.created` / `session.updated` carry only ids (no `info`);
  the directory reducer ignores them, and `flushDir` isolates each event so one
  handler failure cannot drop the rest of its batch. Loading failures are
  subscribable via repository request state and preserve prior ready records.
- Message loading status is runtime-scoped on the Query repository. Reactive
  ensure/selection share Query single-flight so a remounted provider does not
  dual-commit a shared transport response into a detached child store.
- Older history is user-driven pagination only. Prepend uses one Host turn-page
  request (`turns=4` local/LAN and Relay) via
  `fetchTranscriptPreviousPage` → Query `fetchPreviousPage`
  (`cancelRefetch:false`). Callers must pass the session's workspace
  `directory` into pagination reads and fetch helpers so cross-project sessions
  resolve the correct Query scope — using only the primary sync directory for a
  cross-project session yields the wrong scope. Repository
  `SessionHistoryBoundary` (`unknown` / `has-more(cursor, required non-empty)` /
  `exhausted` plus cumulative `loadedTurns`) is the **only** client fact for
  older-history availability. UI reads it through
  `useSessionTranscriptPagination` (and related request state via
  `useSessionMessageLoadState`); Chat / Context call
  `fetchTranscriptPreviousPage` directly (no production `sync.loadMore`).
  Every successful initial/prepend/recovery/materialize page commits
  message/part/boundary into Query — even when message references are unchanged.
  Failures keep the last known boundary and only flip request status to error;
  stale generation completions never commit. Live append never mutates the
  older-history boundary. Query `purgeSession` removes transcript families on
  `session.deleted`, temporary SmartFetch-secondary cleanup, and ordinary
  eviction — no orphan boundary survives its session, and the next visit reads
  `unknown`. Explicit load-earlier refreshes the authoritative tail once when
  the boundary is `unknown` (via `ensureTranscriptInitial`), then prepends from
  the recovered cursor; persistent cursor absence and request `status=error`
  surface to user-initiated load-earlier as `chat.history.loadOlderFailed`. The
  client asserts a strict page contract: each record is an object with non-empty
  `info.id` and optional `parts` array; `turnCount` is an integer in
  `0..requestedTurns`; `complete=true` requires `cursor=null`, `complete=false`
  requires a non-empty cursor string; empty cursor strings and `partial:true`
  are rejected. The pure reducer additionally enforces the **cursor progress
  invariant** for incomplete pages: an empty page makes no progress, and a
  prepend whose response cursor equals the previous `has-more` cursor would
  paginate the same window forever — both are page contract errors. A contract
  error behaves like a failed load: no commit, previous
  boundary/messages/loadedTurns preserved exactly, request status error, later
  retry can still converge. Legal cursor advances accumulate `loadedTurns` per
  prepend; a final `complete=true` page resolves to `exhausted`.
  Host `scanLimit` is not sent by default. Refetch 100 and send-confirmation 30
  are unchanged. The chat timeline controller requires explicit upward user
  intent for near-top pagination. Mobile gestures load one page; desktop may
  continue through collapsed pages within the bounded interaction budget.
  Explicit load-earlier is TanStack
  `useMutation`-owned (`chatTimelineLoadEarlierMutationKey`); UI busy is
  `mutation.isPending` for the active session (plus synchronous fetch state),
  never background `historyLoading` alone which can stick on Relay. Concurrent
  wheel bursts share one in-flight chain via a synchronous loading guard;
  fetches check `historyLoading` and cancel viewport-anchor hold only while
  still owning the armed snapshot. Initial paint, hydration, viewport resize,
  cursor updates, and programmatic scroll restoration never auto-fill earlier
  history, including short desktop transcripts. Timeline handlers use
  `@reactuses/core` `useEvent`; chat/DOCUMENTATION.md owns gesture budgets.
- Composer session mention search filters every loaded global active-session
  summary across projects, while the empty menu keeps three recent suggestions.
  Opening the mention menu performs no referenced-session fetch. Selecting a
  session lazily materializes its bounded identity snapshot in its owning
  directory before inserting the durable reference, then kicks a background
  full-transcript prefetch (failures fall back to the send-boundary retrieval
  card). Sending resolves each referenced session at the owner boundary and
  adds a hidden reference part that is self-describing: every entry carries the
  stable session ID, display title, owning directory, and messages inlined
  from the client cache when loaded — an empty messages array means not-loaded,
  never an empty session — and the instruction prefix embeds a verified
  read-only SQLite recipe (candidate DB paths plus the exact query) so the
  receiving assistant can retrieve any referenced transcript itself, because
  the server API is auth-gated and no session-reading tool exists. Delivery
  compilation also matches visible `@<title>` labels in authored text against
  loaded session summaries (the same matching the sent-message display
  fallback uses), so pasted or copied references still deliver session
  semantics; canonical `@session:<id>` tokens and matched titles dedupe by
  session ID. The textarea stores visible Session labels plus DraftRecord
  sidecars containing stable Session IDs. Sending resolves each sidecar at the
  send boundary into stable Session identity and visible sent text
  `@<session title>`.
- A rejected shared request is removed from the coordinator so the next
  explicit/reactive attempt can retry; failure must never be cached as an empty
  authoritative history.
- Reconnect recovery may poll lightweight status for multiple active sessions,
  but it materializes `session.get` plus one transcript ensure/recovery page
  only for the currently viewed session (status path) while Query reconnect
  compensation covers gap reconciliation for retained scopes. Message pages for
  reconnect (`purpose: "recovery"`) and orphan/ensure materialization
  (`purpose: "materialize"`) go through the production transport fetcher →
  repository `http-page` / `ensureInitial` (policy limit, single-flight,
  assistant-tail recovery, pure merge, request state, stale/live revision).
  Failure and skipped loads preserve the existing transcript. Viewed-session
  materialization requires only a matching directory; it must not depend on the
  session already appearing in the reconnect candidate list or child-store
  catalog. Background busy sessions wait until selection and continue receiving
  live events without fetching their bodies. `statusOnly` reconnect (clean first
  stream ready only) still runs this bounded viewed-body recovery and an
  authoritative blocking-request resync (`question.list` / `permission.list`);
  it only skips heavier reconnect work such as full routing ingest, never viewed
  transcript reconciliation. A viewed session whose transcript still has an
  unanswered `question` tool while `state.question[sessionID]` is empty lists
  once via `useRecoverPendingQuestions` (`resyncBlockingRequestsForDirectory`
  scoped to that session); it never invents a `QuestionRequest` from tool
  parts. Ready + `isReconnect:true` triggers Query
  compensation after replay; first ready skips gap compensation.
- Blocking-request resync lists directory-scoped forms and permissions only in
  live upstream Locations (`debug.location.list`, one short shared flight per
  reconnect burst). Those requests live in Location memory, and a scoped list on
  any other directory boots a full Location that OpenCode never evicts. Child
  stores created for sidebar rows or events therefore never fan out boots on
  reconnect. An unreadable live set rejects the refresh, preserving existing
  requests without probing cold directories. The location-release
  probe likewise skips Locations that are not booted.
- A real reconnect and every transport switch can gap **every** cached
  transcript in an initialized directory, not just the viewed session.
  Recovery-context capture writes Query checkpoints before replay; ready +
  `isReconnect` drives compensation for retained/canonical scopes. Runtime
  switch explicitly cancels compensation and `purgeGeneration` for the previous
  transport/generation. Known repository boundary and cached transcript stay as
  last-known UI facts until compensation or ensure converges; no eager body
  fetch is required on every background session during resync. `statusOnly` is
  resolved by `resolveReconnectStatusOnly` and qualifies ONLY for a clean first
  connect (no disconnect before it) — a disconnect racing the first connect is a
  real gap regardless of boot recency and takes full reconnect semantics. A
  failed viewed-session recovery keeps the boundary and request error so the
  next entry still refetches; a successful pull commits new messages+boundary
  and restores ready.
- Reconnect recovery gates session identity and the message body on separate
  live revisions. The identity revision is captured before `session.get`; the
  body revision is captured after it returns. A missing session or live events
  landing during `session.get` skip only the identity write. Sharing one
  revision strands the transcript of a session that keeps streaming, because
  every `session.get` round trip loses the race and aborts body recovery.
- A bounded bootstrap may omit a selected session. `ensureSessionRenderable()`
  accepts an explicit target directory for this exact materialization path. It
  creates that directory child store with `bootstrap: false` for non-transcript
  identity, uses that directory's scoped SDK client for `session.get`, and
  commits identity into the child store while transcript materialization goes
  through Query ensure / `http-page`. Message readiness and session identity
  remain independent: a ready transcript page with missing identity still
  performs the exact identity read.
- Snapshot-revision and live transcript SSE commit through repository
  `sse-event` (and related ensure/materialize). Each event is applied to
  every current-runtime canonical scope for that session, not only the
  single resolved directory. Repository pagination and
  request state own older-history facts and flight status. An `unknown`
  boundary always ensures; a known boundary retains UI facts while background
  ensure/compensation may refresh. The next `syncSession` / selection ensure
  performs one bounded tail ensure through Query when needed; merge is
  reference-stable when unchanged, so same-size completed parts replace
  truncated live text. On `session.idle` or native execution completion
  (success/failure/non-shutdown interrupt), `handleEvent` enqueues a bounded
  `session-idle` materialization for the active top-level session and retained
  background transcripts with a known history boundary. Thus previously loaded
  chats settle before revisit without mounting hidden views or fetching cold
  conversations. Cold scopes defer until selection; child completion still
  materializes the parent (`child-session-idle`). Concurrent completion frames
  share the pending session request. Failure/skipped recovery preserves cached
  content and retains a selection-time retry. Runtime/transport/store changes
  fence queued and in-flight commits. Background step-level hints alone do not
  fetch bodies. Idle materialize captures live revision before the
  HTTP round trip and drops the page when SSE advanced while it was in flight.
  Query `structuralSharing` (`shareSessionTranscriptData`) re-merges a same-
  length or collapsed tail through insert-only `materialize` so a lagging Host
  snapshot cannot replace a live last turn the stream already admitted, while
  still filling `finish` / `time.completed` / `error` the live row is missing.
   A **ref-stable subset** (`remove-message` / `message.removed` / revert commit)
   is kept even when a commit collapses multiple pages: remaining message/part
   objects are the prior refs, so it is not a rebuilt lagging tail. An empty cut
   has no remaining refs and must advance the existing live revision; raw HTTP
   pages start at zero and cannot authorize that clear. Revert regression tests
   load through `ensureInitial` so the real Query structural-sharing path runs.
  Events missed during a suspend with no SSE delivery
  remain covered by reconnect compensation + viewed-session recovery.
  A lost settle tick — tail assistant with a server-stamped terminal finish
  (`stop` / `length`) but no `time.completed`, or a confirmed `stop` with
  `time.completed` but no positive token counts (tokens half of the settle
  tick lost), detected via `hasTailAssistantMissingSettledCompletion` —
  self-heals through
  `refreshTranscriptFromAuthority` (reconcile upsert, never stale-dropped):
  a cooldown-suppressed materialization enqueue re-checks the gap one
  microtask after the event frame (transcript SSE batches commit at flush
  end), and a completed materialization re-checks after its page applies.
  Without this repair, turn duration and assistant TPS stay missing until a
  cold start because the transcript stall watchdog only runs while the
  session reports work.
- The client stall timer starts before SSE response headers arrive. Transport
  activity includes SSE comments and heartbeats, iterator events, and every
  WebSocket message frame. A transport stale watchdog reconnects after this
  activity expires; quiet heartbeat streams remain healthy.
- A viewed `busy` or `retry` session records message and part domain activity.
  Fresh transport with no such activity for 60 seconds triggers one directory
  recovery per minute. Recovery reuses reconnect materialization, so only the
  viewed session receives `session.get` plus one runtime-sized message page.
- Domain activity and recovery revisions resolve only from an event's explicit
  session identity or an indexed message identity. Orphan materialization keeps
  its active-session fallback without affecting domain health or recovery
  freshness. Recovery captures a monotonic per-session live revision and skips
  its session/message commit when a newer live event arrives before HTTP settles.
- Current (non-stale) recovery/reconcile upserts fetched-tail message metadata
  with the authoritative server snapshot, including completion, finish, and
  token fields, and uses `parts: replace` with `preserveStreaming: assistant`
  so live assistant parts retain precedence until an authoritative completed
  snapshot arrives: streaming text/output is never truncated by a lagging page;
  in-flight tool/reasoning parts omitted by the page are kept; while the
  snapshot message is still open, earlier completed tools omitted by a partial
  mid-turn page are also kept (so Activity tool rows do not flicker away during
  inference); same-id hollow tool snapshots cannot regress richer live
  status/input/output. A settled message snapshot remains authoritative for the
  part set. Stale recovery/reconcile backfill is insert-only for messages and
  skip-existing for parts: it only adds missing messages and missing part
  buckets, never rewrites existing live parts (including completed /
  non-streaming state that `preserveStreaming` alone would not protect against a
  lagging in-flight HTTP page). Local messages outside the bounded tail remain
  intact in both cases.
- `getSessionMaterializationStatus` does **not** treat a trailing *open*
  assistant (no `time.completed` / `finish`) with missing parts as unrenderable.
  Live multi-step turns emit `message.updated` before the first `part.updated`;
  counting that gap as missing flipped `hasRenderableSessionSnapshot` false and
  re-fired `ensureSessionRenderable` → thrashing `GET .../messages` mid-turn
  (Performance traces showed 5+ messages pulls within ~4s of one prompt).
- A later `message.updated` for an existing message is merged, not wholesale
  replaced. Token/cost/time ticks that omit `agent` / `mode` / `providerID` /
  `modelID` / `variant` keep the identity already stored so the assistant
  header cannot flash between a model name and the empty `Assistant` fallback.
  The same identity preservation applies to every transcript write seam that
  replaces existing messages — HTTP `recovery` / `reconcile-page` upserts
  (`materialization.ts`) route through `mergeTranscriptMessageUpdate` too, so
  a fetched snapshot can refresh content without blanking identity a live
  event established. String identity fields (`agent` / `mode` / `providerID` /
  `modelID` / `variant`) keep omit-preserves-existing semantics; object
  `model` (UserMessage since OpenCode 1.4.0 — carries nested `variant`) is
  retained wholesale when incoming omits it and replaced wholesale when
  present, never run through string emptiness checks that would delete it. Assistant-header display additionally keeps a bounded
  last-known-identity cache per message id (`ChatMessage.tsx`) so a remounted
  row renders stable identity before authoritative fields arrive, and client
  diagnostics record `identityMissingCount` / diff `identityLost` (facts
  only, never values) to make any remaining loss visible in exports.
- A WebSocket-to-SSE fallback enters connecting or reconnecting state. Connected
  state publishes after the fallback SSE stream reports its real connection.
- A successful directory status snapshot records its conservative request-start
  time. Historical assistant/tool activity that started before that boundary and
  is absent from the active-only snapshot resolves as idle. Activity created
  after the boundary waits for live status, and a failed snapshot preserves the
  previous unresolved state.
- The periodic status watchdog polls only sessions with live `busy` or `retry`
  status. Historical incomplete messages participate in one-shot reconnect
  recovery without keeping a directory on the five-second polling path.
- Network session-detail and message-page reads for the current selection use
  high fetch priority; background materialization of other sessions does not.
  Broad
  cold-start discovery reads (status, config, Git, quota, and bounded session
  lists) use low priority, so opening a chat is not stuck behind an already
  queued bootstrap burst. This is only a direct-network scheduling hint; relay
  request ordering and request payloads are unchanged.

## Runtime endpoint lifecycle

- Same-origin Web's empty API base maps directly to `url:default` (transport
  `direct:url:default`). Identity reads are a per-subscriber hot path: do not
  construct an invalid URL and catch an exception for this normal case.
  `runtime-switch.test.ts` guards 1,000 repeated reads and later injected-endpoint
  changes; reads still resolve current runtime state rather than freezing it.
- A runtime transport identity change means the normalized direct endpoint URL
  or relay descriptor changed. A direct-runtime key alias on the same endpoint
  is storage metadata, not a transport change, and must not reset app state or
  remount `SyncProvider`.
- Updating a bearer token or request headers for the same endpoint is a
  credential refresh, not a runtime switch. It must update transport auth in
  place without re-running global bootstrap, authentication checks, or opening
  another global event stream.
- Startup host restoration can publish several intermediate endpoint identities
  in one short burst. App reset and authentication consumers coalesce that burst
  and apply only its final identity; never remount `SyncProvider` once per
  intermediate host/token state.
- TanStack Query owns runtime-scoped pull server state. Query keys begin with
  transport identity and append feature scope such as directory or quota
  provider. A transport identity change clears the Query client.
- Agent and command queries scope by transport identity plus configuration directory.
  Each resolves scope metadata through one bounded batch request; a metadata refresh
  failure retains the prior complete query snapshot for that key. Directory bootstrap
  does not fetch the command catalog; composer, settings, and slash routing consume
  the shared TanStack Query entry.
- Quota runtime reset clears rendered results, fetch state, errors, and active
  refresh generations. Provider refreshes commit independently, preserving
  successful provider results while exposing a failed provider error.

### Queue transport and admission invariants

### Queue server shared-UI lane (Phase 2)

Each TanStack card mutation variable and exact scope key include the runtime transport and generation. Its mutation function compares that capture with the current runtime before calling a headless action, and an old runtime resolves as stale. An A→B→A transport sequence receives a fresh generation for the final A lifetime, so pending mutations from the earlier A lifetime never lock the new generation.

`messageQueueQueries.ts` owns server queue catalog, revision-pinned scope pages, and capability reads through TanStack Query, including imperative `ensure`/`refresh` helpers so non-React observers share in-flight GETs. Queue query keys start with transport identity; scope pages contain at most eight items and fetch every `nextOffset` under the first-page revision. Failed page sequences retain the prior complete scope snapshot. `message-queue-server-runtime.ts` is a headless attachment surface with exact-scope reads only. Production status and snapshot pulls go through those Query helpers (status honors staleTime; tip/mutation snapshot pulls force network but still coalesce). Scope page GETs (`fetchMessageQueueScope`) single-flight by scopeID+offset+limit+expectedRevision so concurrent startup observer and cutover refresh share one network request per page. Successful status, catalog, and scope reads write their transport-scoped Query keys. Descriptor state and stable scope snapshots bind their captured transport identity, and a direct identity read clears them before a delayed runtime-switch callback runs. `getScope()` reads a stable complete current-scope reference from Query data. A successful empty catalog clears queue scope cache, and removal of one catalog scope clears every revision key for that transport and scope; failed polls and failed later pages preserve prior complete data. Local attachments upload bytes, server attachments retain their canonical server path and authoritative byte size, and VS Code attachments close server admission. SSE revision tips (`yuri:message-queue-changed`) arrive through the shared `runtimeFetch` streamed-response transport, including Relay tunnels, then trigger a snapshot GET; only scopes with a changed revision are page-loaded, with abortable exponential backoff on failures. Its lazy singleton performs no fetch or storage work at import; AppEffects starts it, installs one ref-counted runtime-switch observer, and releases both on cleanup. `useMessageQueueServerScope()` subscribes to its exact scope and returns capability, authority, import state, hydration, scope items, and actions. Available active authority selects server mode directly; `canActivate` remains the Phase 3 activation gate. Shadow and unsupported states expose legacy mode. Phase 2 keeps v3 production authority and auto-send active. Client queue mutations are overwrite intent for the scope the client saw: after each commit the runtime replaces display state with a complete authoritative scope, and a reorder conflict reapplies the visible order while retaining rows appended by another device after that visible subset. Removing an active attempt discards queue tracking only; it cannot unsend a request that already crossed the upstream boundary.

Message-queue scope-page transport single-flight keys include the resolved runtime endpoint, scope ID, paging parameters, and expected revision. A runtime endpoint switch therefore cannot reuse an in-flight page from the previous endpoint even when scope IDs collide. A server runtime constructed with an injected QueryClient derives its default status and snapshot pulls from that same client and its captured transport identity.

Server admission publishes an exact-scope, headless pending shadow. ChatInput may call `stageAdmission` with a stable request/queue identity before any await so chips appear immediately; `admit` reuses that identity (no duplicate chip). When `admit` is called without a prior stage, it still publishes the shadow synchronously before attachment upload. `unstageAdmission` drops a staged shadow when flush/compile fails before commit. The shadow is outside TanStack Query and carries only display-safe admission fields plus an uploading, admitting, ambiguous, or acknowledged phase. `hasPendingAdmission` includes every shadow for visibility and diagnostics; `hasBlockingAdmission` identifies uploading, admitting, and ambiguous phases for telemetry only and never disables Composer send, queue admission, or existing queue controls. Multiple client admissions may coexist; each owns its immutable request identity and resource capture. Upload, each idempotent POST attempt, and acknowledged reconciliation have independent bounded deadlines; failure removes only that shadow and preserves its captured Composer resources. Its acknowledged shadow remains visible through authoritative convergence or until the bounded reconciliation attempt settles. Targeted background scope paging reconciles the authoritative projection without status/catalog refreshes or global hydration/error updates. An acknowledgement reuses an already complete authoritative scope at its revision and skips a duplicate targeted GET. Authoritative rows win duplicate queue IDs, and a complete scope revision at or beyond the acknowledgement revision clears its acknowledged shadow, including worker-claimed or completed rows. Scope cache publication precedes pending cleanup, so exact-scope readers retain a readable authoritative scope through convergence. Runtime transport reset clears pending shadows, notifies every pending exact scope, and delayed work remains generation-scoped.

Full catalog reads page every changed scope before one monotonic commit. The commit compares the incoming catalog revision against the cached snapshot and every current scope revision, then preserves newer Query and descriptor references when an older result settles late. Targeted reconciliation commits only its captured scope and retains sibling descriptors and pages. Failed page sequences preserve the prior complete authoritative snapshot.

`queuedMessageChipsState.ts` owns the pure UI data contract for server queue chip state. It exports `ServerQueueOperationKind` (`edit | send | remove | reorder`), exact-scope pending-operation selectors, committed-ack-revision send shadows (`selectCommittedSendShadows`), and ordered optimistic projection helpers. Every client mutation enters the TanStack Mutation Cache immediately, so edit/remove hide their target, pending/committed send overlays leave the waiting row visible in a "Sending…" state (matching pending-admission "Queuing…"), and reorder replaces the visible authoritative order without waiting for the previous network write. Reorder requests retain every authoritative scope ID and move visible waiting IDs only through visible slots, so hidden tracking rows keep their server positions. The network mutations then drain serially by exact runtime generation and queue scope; another session has an independent lane. After a send mutation succeeds, `MessageQueueServerMutationResult.committedRevision` (from the action receipt, retained even when post-commit scope reload fails) keeps the same exact runtime generation/scope send overlay selected for "Sending…" UI ownership until the authoritative scope revision catches up, the runtime switches, or the success mutation is cleaned from the cache—so the chip stays visible between pending end and authoritative `manualDispatchRequested` without flashing Send back. Chips hide only after authoritative `sending`/`reconciling` (or removal/confirm). Client send-pending presentation times out after `SERVER_QUEUE_SEND_PENDING_TIMEOUT_MS` (8s) and restores clickable Send when stuck without reaching sending/reconciling/removal; a later pending send starts a fresh cycle. Legacy dispatch rows (`sending`/`reconciling`) use the same chip "Sending…" presentation and 8s client timeout while optimistic transcript paint is unconfirmed. The overlay never writes the revision-pinned Query cache, and a failed/aborted operation removes only its own intent so authoritative reconciliation restores the affected row. `isServerQueueItemDispatchPending` returns true for an authoritative `MessageQueueItem` whose `manualDispatchRequested === true` (manual Send POST acknowledged but the worker has not yet started) or whose status is `sending`/`reconciling`; `isServerQueueItemActiveAttempt` is narrower and returns true only after the POST boundary. Active attempts disable only their own Send and drag actions; Edit may restore the captured payload to the draft and Remove may discard the tracking row even though neither action can unsend an upstream POST. They do not globally disable waiting-row edit, remove, manual send, reorder, pending admission, or another client mutation; a waiting manual intent remains client-mutable and shows "Sending…" (not clickable Send) until authoritative `sending`/`reconciling`/removal, or until the 8s client timeout restores Send so the user can retry. Revision and row-version conflicts are internal convergence signals: the client reloads the exact scope and replays the same desired operation with a bounded retry. `MessageQueueItem.manualDispatchRequested` is optional and parsed strictly: a missing field reads as absent, `true`/`false` are accepted, and any other type is rejected as a malformed authoritative response.

The server observer leads once with an authoritative status+snapshot GET (via Query), applies scope pages when the catalog diverges, then waits for the next SSE tip. Each loop iteration leads with another GET and re-GETs after paging until the catalog revision is stable, so tips published while pages load or between unsubscribe and the next wait cannot leave a stale sending/reconciling chip after confirm-by-message. Tip waits use the max of the cached snapshot revision and every loaded scope revision. Shared `yuriEvents` keeps a module-level latest revision watermark per tip domain (`session-index-changed` | `message-queue-changed` | `assistants-changed`); `waitForMessageQueueInvalidation` registers its listener first, then reads that watermark so a tip delivered while only peer domain listeners held the SSE open still resolves as `tip`. A 15s safety timeout returns `timeout` for silent frame drops / transport gaps and is treated like tip/ready (authoritative GET, continue). Runtime endpoint changes clear watermarks before reconnect so A→B→A and LAN/relay switches never inherit an old tip. Relay still uses the shared runtime SSE path. `start`/`stop` are ref-counted with a zero-delay deferred stop so React StrictMode cleanup+remount reuses the first observer. Cutover prefers the status written by `server.refresh()` and does not issue a second status GET when the Query cache is warm; worktree-order shares the same snapshot Query helpers. `remove` treats authoritative `not_found` as a committed delete after reloading the scope. Runtime changes abort its observer and isolate Query cache identity. The observer captures runtime generation for each snapshot, tip wait, upload, and mutation. Web, Electron, hosted mobile, and Capacitor use the server-capable route; `501` marks capability unsupported, and VS Code retains its legacy fallback. Active and paused server authority use the manual-send CAS endpoint; paused promotion moves the item to the queued head with a due time of now while the worker remains stopped, and resume dispatches that promoted head. A mutation conflict reloads only the mutated scope before one retry; sibling scope descriptors stay on their last loaded revision so unrelated queues do not render empty. After a committed mutation (including manual send), the client always reconciles that scope from the latest snapshot instead of pinning pages to the mutation revision, so a worker claim cannot regress descriptors into an empty chip list. A failed mutation still best-effort reloads the scope before surfacing the error. Scope advancement after a committed response preserves the original idempotent request as a single execution. Shadow and unsupported authority delegate to the explicit legacy callback. Server authority stays `shadow` and its worker stays paused throughout Phase 2. The v3 production queue remains authoritative until Phase 3 activation.

`message-queue-shadow-import.ts` hydrates the v4 runtime read-only and constructs stable scope/item ordinals, canonical payload hashes, snapshot hashes, and manifests without mutating the local ledger. It materializes or uploads canonical attachment payloads, creates a protocol-4 import, stages every payload, and seals the manifest. Payload tokens release through one `finally` path. `message-queue-cutover.ts` owns the headless external-store cutover lifecycle: probing, legacy-unsupported, server-active, server-paused, and blocked ownership; freezing, staging, activating, late-importing, complete, and error migration states. It freezes admission while shadow staging, calls injected quiesce/flush barriers, activates sealed shadow imports, and commits late imports after active or paused ownership. A lost commit response confirms through status epoch and manifest. Only HTTP 501 enables legacy ownership; transport and authorization failures remain blocked with backoff. Runtime switches abort the old flow and isolate the next transport. Phase 3 binds every cutover publication to the v3 ownership gate and mutation fence. The module starts quiescing; only HTTP 501 enables v3 dispatch and user mutations. Quiescing blocks new dispatch before begin and immediately before POST, waits for dispatch and reconciliation flights, resolves and atomically binds every unbound legacy scope, then flushes persistence and captures the final v3 ledger. A server-active or server-paused transport enters the retired transport set, so its bound scopes remain read-only while a newly selected HTTP 501 transport opens its own v3 queue. Existing sending rows retain internal confirmation and failure settlement before retirement.

Cutover refreshes are single-flight, and `start`/`stop` use the same deferred-stop pattern as the server runtime so StrictMode does not abort an in-flight first refresh. A committed import response completes directly without staging or committing again. Importer pending, degraded, and transient failures preserve the current shadow or server-authoritative source and retry with exponential backoff. Activation conflicts re-read authority, retain server ownership, prepare the current local snapshot, and append it as a late import.

- `message-queue-runtime-controller.ts` owns the v4 queue runtime snapshot,
  hydration state, mutation serialization, and scope-reference stability.
  `message-queue-runtime.ts` exposes a lazy default facade. Importing it and
  obtaining the facade perform zero storage, migration, hydration, or
  reconciliation work; explicit `hydrate()` opens that durable boundary.
  Every mutating call captures its runtime at the public API boundary; a queued
  serialized operation retains that capture through blob and metadata work.
  `message-queue-dispatch.ts` is the dependency-injected v4 dispatch boundary.
  It owns send acquisition, durable sending/reconciliation transitions, exact
  confirmation, and the pure one-head-per-scope scheduler planner.
  The v3 production queue remains authoritative until the Lane 4 atomic cutover.

- `queue-attachment-coordinator.ts` owns queue and send blob references. Queue
  references use `queueItemID`; temporary send references use `operationID` and
  monotonic BigInt-derived string acquisition tokens. Token-matched release owns send cleanup.
  Admission acquires queue references before persisting v4 metadata and rolls
  them back on a failed write. Removal persists metadata before releasing both
  reference classes; release failures enter its retryable cleanup ledger.
- The coordinator serializes every operation and validates runtime transport,
  generation, and currentness before commit. The v4 ledger is authoritative for
  queue desired references during hydration/reconciliation. Live reconciliation
  includes active send references; startup reconciliation begins with an empty
  send desired set and clears stale send ownership. Cleanup entries are discarded
  when the same queue or send reference becomes desired again. Composer sidecars
  remain immutable through queue transitions. Admission validates Composer image
  resource identities against attachment occurrence IDs; Session and Paste
  references currently have no attachment identity.
- A metadata write that completes as the runtime becomes stale still becomes the
  controller's durable baseline before the caller receives its `stale` result.
- Partial or corrupt v4 hydration enters a recovery-required read-only state.
  Valid rows from a partial snapshot remain visible, while every metadata or blob
  mutation waits for a complete authoritative hydrate. Disabled hydration reads
  and seeds the baseline while performing zero blob mutations and metadata writes.

- Queue ownership uses stable transport identity plus directory and session ID.
  The v3 ledger address (`queueScopeKey`) is exactly that tuple plus the delivery
  target. Runtime generation must never enter it: rows persist in `localStorage`,
  while generation only counts transport switches inside one process, so an
  A→B→A bounce (LAN⇄relay, host restore) would re-address rows that still belong
  to the same endpoint and strand them until a restart reset the counter. It
  stays on the owner as staleness metadata, and hydration re-keys every persisted
  row from its own owner, so rows stranded by an earlier encoding are recovered.
  Queue admission captures an OpenCode-compatible `msg_` message identity.
  Legacy migration constructs recovery metadata, then degrades every unbound
  attachment into a `legacy-unbound-data` issue before source validation, URL
  classification, or byte decoding; unbound rows store empty `attachments`.
  Single binding accepts one attachment-free unbound source row whose three IDs
  match the request. Bulk binding accepts the complete ordered source scope.
  Each binding persists one snapshot and prepends moved rows to the target scope.
  Unbound rows own no transport-scoped blob references, so binding performs zero
  blob retain or release operations.
  Runtime generation captures the active transport lifetime; delayed work validates
  that generation before committing to a child store or queue scope.
- Child-store async work captures its owning store and directory. Shared HTTP
  responses may serve concurrent requests, while each live child store commits
  only through its own current capture.
- Queue failures classify as pre-dispatch retry, ambiguous dispatched
  reconciliation, or definitive rejection. Reconciliation confirms through the
  response or HTTP records before a queued item is removed.
- Reconciliation keeps persistent `reconciliationChecks`, `reconciliationDeadlineAt`,
  and `reconciliationNextCheckAt`. In-flight checks own no timer; each miss writes
  the next persistent check time, which drives the single global scheduler wake.
Exhausted checks or a reached deadline resolve to editable `unresolved` items.
Auto-send never re-POSTs unresolved rows (ambiguous delivery), but terminal
`failed` and `unresolved` rows no longer block later dispatchable FIFO work. Explicit manual
Send may select any recoverable row, atomically promote it to the scoped head, and POST once; automatic dispatch retains FIFO order among dispatchable rows. Edit and Remove still
release the terminal state without another POST. Queue drain depends on live
session authority and exact-scope abort/dispatch gates, never persisted review runs.

- Definitive `failed` heads share the terminal manual-recovery contract with
`unresolved` heads. The v3 production scheduler auto-dispatches only `queued`
heads and due `retrying` heads with an authoritative scoped `idle` status;
`unknown`, `busy`, and `retry` statuses keep dispatch paused. Message completion
revisions wake the scheduler and never override live session status. A trailing
user or unknown-role message keeps an idle scope paused; a trailing assistant
trusts authoritative idle and does not wait for `time.completed`. Missing
message materialization preserves the idle path.
- Aborting a turn creates a transient queue-dispatch block keyed by the exact
  `(transportIdentity, directory, sessionID)` queue scope before the SDK abort
  request. The block preserves queued rows, releases early on authoritative
  server idle events (`session.idle` / `session.error` / `session.status` idle),
  falls back to a six-second timeout when idle is delayed or missing, rolls back
  only its matching token when abort fails, clears on runtime restore, and wakes
  the scheduler at expiry or early release. Manual dispatch remains available
  during this window.
- Status snapshots apply per session only when their request-start timestamp is
  newer than that session's observed status timestamp. Optimistic busy and
  rollback idle writes advance the observed timestamp, so an in-flight HTTP
  snapshot cannot overwrite either transition. Successful authoritative polls
  retain their directory snapshot timestamp.
- Message-sent confirmation precedes dependent queue side effects. A composer
  queue admission completes before it consumes inline drafts, body text, or
  attachments. New queue rows require a complete captured `sendConfig`
  (providerID+modelID); incomplete capture aborts admission and keeps composer
  resources. Local chat commands retain these composer resources across both
  successful actions and action failures. Immediate local commands (`/compact`,
  `/fork`, `/undo`, and `/redo`) consume only their command text before awaiting
  their action, clear the source session's legacy text draft synchronously, and
  preserve attachments, inline drafts, synthetic parts, linked context, and
  queue state. Legacy queue rows remain visible in their legacy scope until a
  manual dispatch path performs a safe bulk bind into the active bound scope.

Receipt-backed queue mutations replay the exact request once after an unavailable transport response. A failed post-commit scope read preserves the committed result (including `committedRevision` from the action receipt) and retained authoritative snapshot while the observer converges a later revision. Queue mutation errors use queue-specific copy; an exhausted unavailable replay reports unknown status.

## Session action rules

Session actions live in `session-actions.ts` and are the canonical place for SDK-calling session mutations that affect global session lists.

### Session history mutation serialization (revert / unrevert)

Revert visibility, the revert dock, user-message history, and slash undo/redo use transcript `messageOrder` (conversation position), not id lexicographic comparison. A missing revert target fails visible rather than hiding by id. Successful `revertToMessage` / slash redo remain marker-only. A native stage `404 MessageNotFoundError` rolls back the marker/draft, reloads session metadata and reconciles the transcript through `refreshTranscriptFromAuthority`; the exact missing ID is removed even outside the fetched page. Other 404s do not authorize deletion. Refresh failure preserves unrelated history and reports both failures rather than claiming refresh succeeded. Commit publication failure awaits authority reconciliation before allowing the send to proceed. All recovery publication is runtime-fenced. Editing a sent message may await per-message `materializeTranscriptMessage` only when an authored file part is slim or missing `url`, then restore from the re-read parts.

`revertToMessage`, `unrevertSession`, `commitStagedRevertBeforeSend`, and the complete `commitMessageEdit` transaction share `session-history-mutation-coordinator.ts`, keyed by `[transportIdentity, generation, directory, sessionId]`. Same-session mutations run in call order; different sessions remain parallel. Queued operations re-read state after the queue wait and validate the captured runtime after awaits. Failure releases the lane. `stageMessageEdit` only restores a draft; its optional `{ directory, draftKey }` and opaque CAS `rollback()` handle retain the existing draft-ownership contract. Cancel/blur/navigation before submission never mutates remote history.

Primary edit submission keeps `messageEditCommitting` painted through SDK interrupt(resume:false) → SDK session.wait → native `revert.stage({ messageID, files: false })` → `revert.commit()`. Interrupt and wait are unconditional: missing or stale local status cannot authorize a revert. Wait has a 15-second abort deadline; failure blocks stage and send. It does not fetch a bounded membership snapshot or call the unavailable V1 `deleteMessage`. OpenCode owns the full forward boundary, including unloaded history and pending native inbox inputs covered by its revert. Replacements always bypass follow-up queues and dispatch as steer after commit; an already-admitted `preserveMessageId` / pending replacement fails closed because V2 cannot exclude it from truncation. The directory override routes the entire transaction to the session's own scope. Confirmed commit applies `revert-committed` to every current-runtime canonical scope, retiring stale reads and clearing durable tail copies.

Interrupt/idle/stage failures preserve the draft and transcript. An existing staged file rollback must be resolved first: upstream stage(files:false) would otherwise restore that operation's original snapshot and alter the working tree. Commit rejection clears the temporary revert with `DELETE /api/session/:sessionID/revert`, or restores a pre-existing conversation-only boundary. Cleanup failure keeps the last confirmed marker for recovery rather than pretending rollback succeeded. For ambiguous transport failures, an exact official message read returning the native `MessageNotFoundError` establishes that the boundary was removed; read failure leaves the outcome unresolved and blocks replacement send. A failed replacement after confirmed commit keeps the draft for ordinary resend. Runtime switches block subsequent requests, local publication, and replacement send to the new endpoint.

Query transcript repositories deduplicate HTTP/SSE commit acknowledgements using at most 256 receipts keyed by transport/generation/directory/session/boundary, purged with the generation or repository. This prevents a duplicate echo from invoking missing-boundary recovery and clearing a replacement in an incomplete history window. Conversation order, not message-ID rank, governs the store-adapter fallback too.

Ordinary sends after undo also defer optimistic transcript admission until the staged revert commits. `beginOptimisticSend` captures the ticket and marks sending immediately; `settleOptimisticSend` commits the boundary before painting that ticket, so the local history cut cannot consume the new user row. Failed commits block dispatch and retain the old history; ordinary sends without a revert still paint synchronously before connection recovery.

Rules:

1. If an action mutates session list membership or visible session metadata, update `useGlobalSessionsStore` there.
2. If an action targets a session by ID, resolve the **session's own directory**. Do not assume the current directory is correct.
3. Scope-sensitive session actions use `getAuthoritativeDirectoryForSession()`, which resolves worktree metadata, session attachments, sync metadata, and global session metadata.
4. `session-ui-store.ts` should delegate to `session-actions.ts` for these mutations instead of duplicating SDK calls.
5. `setCurrentSession()` announces a monotonic session-switch intent before directory resolution or store publication; `openNewSessionDraft()` announces a null intent when clearing the session, and `restoreForRuntimeSwitch()` always announces, including equal ids or two Welcome views with null ids across runtimes. Delayed visual/transition callbacks must validate that intent and silently discard stale work. Session-scoped transient popups (text selection, model/agent pickers) dismiss on this intent while their trigger view is still mounted. Optional `skipMessageFetch` skips the same-tick transcript fetch for callers that own the subsequent load (fork).
6. On a real session id change, `setCurrentSession()` also calls `useUIStore.syncWorkspacePanelsForSessionSwitch()` so right-side workspace panels (context/subagent chat, file preview, git changes sidebar) follow the session. Complete tab lists, order, active selection, preview geometry and exact tool diffs restore from bounded runtime/session snapshots; the directory map is only the live projection. Unknown sessions start empty and closed rather than inheriting another session's tabs. The initial selection before any session snapshot exists preserves the persisted startup layout, including the zero-settings Git Changes rail. `openNewSessionDraft()` must call the same helper when clearing a real session for Welcome/draft, because it does not go through `setCurrentSession()`.
7. Edit staging restores the composer from the visible user-message snapshot captured at click time. Primary send interrupts a busy turn, waits for idle, and commits the native V2 history boundary with `files:false` before admitting the optimistic replacement. Pre-commit failures retain the draft; confirmed commit removes the old tail in conversation order. A replacement-send failure keeps the draft for ordinary retry. Leaving the session disarms `stagedMessageEdit`.
8. Sidebar previous/next navigation follows the rendered sidebar order. `SessionSidebar` publishes pinned rows plus logically visible project rows to `session-navigation.ts`; keyboard and native-menu actions share that registry and update the explicit session Focus before committing current-session authority. Adjacent navigation concatenates those rings (pinned first) and wraps across both sections, never falling through to hidden project rows.
9. Global Mod+1…9 navigation is session-row based, not project based. `SessionSidebar` combines the currently revealed pinned rows with logically visible project rows, caps the visual order at nine, and publishes it through `sidebar-numbered-navigation.ts`. The numbered activation preserves the selected row's exact Pinned/Project Focus identity.
10. `optimisticSend()` inserts the optimistic user message and local `busy` status **before** the connection grace wait (`waitForConnectionOrThrow`). Long-idle reconnect must not leave the composer cleared / status busy while the chat list still shows the pre-send snapshot. Connection failure remains a pre-dispatch rollback of that optimistic row.
  11. `fetchMessagesForSession()` may early-return on a renderable repository transcript only when pagination boundary is known (`has-more`/`exhausted`) **and** repository request state allows reuse (clean ready, not error/dirty) **and** the enter-and-sync authority window is still fresh (last successful pull < 30s). An `unknown` boundary always performs one authoritative tail ensure even when user messages are already cached. A known hot cache outside the window goes through repository `ensureInitial` (reconcile-page, not reset). It always bypasses that cache for a live `busy`/`retry` session whose local tail is **not** already a user message (pre-send snapshot while status is busy). Ordinary busy sessions with an optimistic/confirmed trailing user row keep the early-return when request state is clean **and** the window is fresh, so rapid remounts do not force a refetch or loading flash. The cold pull itself goes through production transport → `http-page`; the hot revalidate shares Query single-flight / `authorityTailInflight`, assistant-tail parent recovery, and one atomic reconcile-page commit. A switched-away stale generation completion never commits (next visit reads unknown → ensure). Concurrent callers share the in-flight Query / coordinator / inflight promise.

Examples of global-store updates performed in `session-actions.ts`:

- `createSession()` -> `upsertSession(session)`
- `updateSessionTitle()` -> `upsertSession(result.data)`
- `requestSessionSmartTitle()` -> writes `titleRefresh.requestedAt`, then `upsertSession(result.data)` (server session-title runtime regenerates the title)
- `shareSession()` / `unshareSession()` -> `upsertSession(result.data)`
- `archiveSession()` -> optimistic `archiveSessions([id], archivedAt)` then Host `updateSession({ time: { archived } })` (`PUT /api/yuri/sessions/:id/archive`); same-runtime Host failure restores snapshots; runtime generation/identity change abandons without rolling A snapshots into B
- `unarchiveSession()` -> Host `updateSession({ time: { archived: 0 } })` then `upsertSession` into the active list (strip any residual `0` stamp); same-runtime failure restores prior archived snapshot; runtime switch abandons without B pollution
- `deleteSession()` -> optimistic `removeSessions([id])` then immediate server delete
- UI hard-deletes use `scheduleSessionDeletes()` so the server delete waits for a 5s undo window; `cancelScheduledSessionDeletes()` restores local state without calling the server. Pending deletion IDs keep global refreshes and aggregated live child-store sessions hidden until cancellation restores the snapshot or delete settlement clears the pending state.
- Archive success toasts use `showArchivedSessionsUndoToast()` (undo + open `ArchivedSessionsDialog` via `setArchivedSessionsDialogOpen`); delete success toasts use `deleteSessionsWithUndo()`. Neither expands the sidebar archived bucket by default.

### Fork transition and event isolation

OpenCode publishes one `message.updated` event per cloned message and one
`message.part.updated` event per cloned part while `session.fork` runs. The UI
must not materialize that complete copied history into the production Query
transcript (or any residual pure draft surface) as an unscoped full dump.

- Enter the shared fork transition view before dispatching the SDK request.
- Do not require the source session to already exist in a directory child
  store. Cold start may only have the session in the global index (or messages
  already loaded without a `state.session` row). Resolve the directory from
  current selection / worktree / global index, then hydrate the source session
  into the target directory store from the global snapshot or `session.get`
  before forking. Missing directory is a hard failure with user-visible toast.
- Suppress copied message/part events for the target session while the request
  is active.
- When the real session ID arrives, bind the loading shell to that session and
  select it immediately (`setCurrentSession` with `skipMessageFetch`, which
  writes the path route). Do not wait for `markForkSessionAsLatest`, transcript
  reset, or the bounded tail load. After the target is bound, navigating back
  to the source session stays fully interactive; the overlay follows the target
  only. The caller then owns `destructiveReset` + `fetchMessagesForSession()`.
- Restore composer text/attachments only while the user is still viewing the
  forked session. Leaving the fork path must not dump pending input onto the
  source conversation.
- Keep a short message-ID cutoff after the response so transport-buffered copy
  events cannot refill the complete history. Newer user/assistant events pass
  through normally.
- OpenCode `session.fork(messageID)` copies strictly before that message.
  Current-session `/fork` while idle — including a missing status entry, because
  `/session/status` omits idle sessions — passes `undefined` and keeps the full
  source history through the latest completed turn.
- A current-session fork during `busy` or `retry` (or a missing status whose
  transcript tail is still an open assistant) passes the first message after the
  latest user message. That user turn is included; in-progress assistant work is
  not. A live session with no user message after refresh is a hard failure.
- An explicit user-message fork passes that user message ID and restores its text and file parts.
- An explicit assistant-message fork passes the following source message ID; an assistant at the source tail passes `undefined` and retains the full history through that reply.
- A current-session fork preserves the composer's existing resources.

### New conversation orchestration

Direct and combined first-prompt file parts go through
`opencodeClient.buildMessageParts`. Local `data:` / `blob:` attachments upload
bytes first (`PUT /api/fs/prompt-attachments/:id`) and the prompt JSON keeps
only a host `file://` path. Upload failure is explicit and never silently
re-embeds the data URL. Queue admission already uploads local blobs through
`/api/yuri/message-queue/attachments/uploads` and delivers
`attachmentID` / `server-path` locators.

Normal first prompts from an open draft use the optional runtime
`conversations.createWithPrompt` capability. Web and mobile send one
Yuri-owned request; the server creates the OpenCode session and admits
the first prompt. VS Code provides the same contract through its extension-host
bridge. Existing sessions, shell input, slash commands, explicit delivery
modes, and older runtimes keep the regular SDK sequence.

The client generates the message ID before the request. The server/runtime host
uses it as the bounded operation key, so reconnect retries reuse the in-flight
or completed operation instead of creating another session. ChatInput publishes
the stable-ID pending user-message presentation while it sets `draftEstablishing`
in the submit event, before clearing the editor, flushing selection or compiling
the prompt. The initial row uses the visible text, attachments, and available
model selection. Claim can enrich the same row with compiled parts and mentions.
`claimDraftSubmission` reuses that message identity and promotes the draft to
`draftSubmitting`. The shared MessageList renders the pending presentation while
create+prompt remains in flight, with the establishing status below it. On
success that same presentation is retained against the new session id until its
authoritative record lands, so the row never blinks out during the handover.
Definitive failure clears only that submission's pending row and restores its
draft input, including when preparation fails before the claim.

Send-path prep must not compete for Chromium's per-origin HTTP/1.1 sockets:
`fetchResponseStyleInstruction` reads an in-memory cache warmed by settings
bootstrap / Behavior saves. Hash-prefixed prompt text is sent literally; no
snippet catalog or expansion request participates in sending. Git discovery
(`primary-root` / `worktrees`) is capped at 2 concurrent network calls with a
short TTL + in-flight dedupe so sidebar fan-out cannot starve create/prompt.
Cold-start project lists use `GET /api/git/discover` (via
`discoverGitRepositories`) once from `SessionStartupCoordinator` to seed the
check/primary-root caches; on 501/network failure the client falls back to
the existing single-request path.

Before `createWithPrompt`, the client synchronously ensures the resolved
directory child store exists via `dirStoreForDirectory(dir, { bootstrap: false })`
so any message SSE that races the HTTP response can route into a live store
without bypassing the new-draft bootstrap gate (no full directory bootstrap).
After a successful response, commit session-directory routing
(`recordCreatedSession`), retain the sent row as presentation for the real
session id, then finalize / select (which starts the ordinary selection page
fetch) / fill-void busy / consume / notify. Combined success never fabricates
client user/assistant domain rows, never stamps `__yuriOptimistic`, and
— this is the load-bearing part — **issues no confirmation request of its own**.
The send path costs exactly what it cost before this remediation existed.

Busy is a fill-void write on the captured directory store **after** finalize /
select: if `session_status` still has no key for the new session, write
`busy` + `observed_at`. The retained presentation is chat-view only, while
sidebar activity, queue gating and abort all read `session_status`, so without
this write the new session would read idle until its first status event. Any
status already observed came from the server after creation and outranks the
inference. `fetchMessagesForSession` judges an in-flight send only from the
last user row in the store (not UI retained state); the presence watch covers
the combined miss path.

Remediation is reactive, never speculative. `ensureSentUserMessagePresence`
waits locally (a child-store subscription, no network) for `messageID` to
appear with parts; SSE or the ordinary selection
page fetch normally delivers it well inside
`COMBINED_SEND_PRESENCE_GRACE_MS` (2s), and that path issues zero requests.
Only a real presence miss enters one bounded recovery pull
(`fetchRecentSendConfirmationRecords` + gap-fill materialize, about 12 attempts
at 500ms, inlined in `ensureSentUserMessagePresence`). Presence requires parts,
not just the row: a part-less record paints an empty bubble, which is the same
defect as an absent row.

The recovery pull is gap-fill only
(`SEND_GAP_FILL_SESSION_MERGE_STRATEGY`: insert-only messages, `skip-existing`
parts). By the time it runs, live SSE may own the tail, and an
upsert/replace page would replay an older snapshot over it — silently dropping
already-finished tool and reasoning parts and reverting `finish` / `time.completed`
on a streaming assistant row. Presence waiting and the pull are both
runtime-scoped to the draft claim (`isCurrent` / `claim.runtime`): a runtime
switch stops further network attempts and never materializes into the captured
old store (currentness is rechecked after fetch and before materialize). A
bounded miss or a single exception logs one structured warning
(sessionId / messageID / directory only; no user body); the retained row stays
visible. Fetch failure never clears existing store messages; reconnect recovery
remains the last-resort gap filler.

The retained presentation is what actually closes the original gap: the draft's
`pendingUserMessage` used to vanish with the draft at `setCurrentSession` while
the store could still be empty. `retainedPendingUserMessages` (session-keyed,
presentation only, never written into the sync store) keeps that row on screen
across the handover, and the transcript drops it through
`clearRetainedPendingUserMessages` once the same ID exists **with parts**. A row
that never materializes stays visible on purpose — a sent message is never
silently lost from the body. Non-empty pending/retained rows keep the composer
in working only until session status has clearly finished that send; a fresh
authoritative idle (`sessionStatusObservedAt` at/after newest pending
`time.created`) clears working while the retained presentation may still paint
until the same ID materializes with parts. Runtime switch clears the map; the
new runtime reads its own transcript from the store.

Prompt-phase ambiguous confirmed materialize keeps its existing
confirmation-record path (also gap-fill only). Create-phase failures restore the
draft and input. Prompt-phase failures keep the created session; ambiguous
delivery is confirmed by message ID and is never automatically re-submitted.
Direct-send and the durable queue remain on `promptAsync` until OpenCode exposes
a matching immutable admission contract (see P2 promptAsync admission gate
above).

While that first create+prompt flight is held, later composer submits for the
same draft do not open another session. `composer-send-manager.ts` records the
establishing draft identity **synchronously when the first create flight is
claimed** (before selection.flush / paint awaits), stages follow-ups as
client-only pending-admission chips (same "Queuing…" continuum as legacy/server
stageAdmission), and blocks `openNewSessionDraft()` so Mod+N cannot rotate the
draft mid-create. During establishing the composer stays editable and Send stays
enabled so Enter/button can stage chips despite the primary flight. Flight is
keyed by ChatInput surface ID so primary and secondary composers never block each
other. After the first prompt selects a real session, `composer-send-drain.ts`
takes those follow-ups and admits them into that session's server or legacy queue
with stable request/queue/message identities. Removing a client pending chip
restores its text/attachments into the composer; failed create clears establishing
state without starting another create.

Composer surfaces read one derived `ComposerSendPhase` (`flightKind`, `inFlight`,
`establishing`) instead of recombining flight booleans per call site, and every
submit entry point (button, Enter, form, preset, dictation) checks the same
manager claim before the flight gate. Event handlers read flight state from the
store at call time rather than from a render snapshot. Draft-open blocking is
owned solely by the manager; `openNewSessionDraft()` does not rotate identity
while `draftSubmitting` / `draftEstablishing` (or manager establishing) is active.


### New-session draft ownership (Phase 1 Lane 3b)

An open new-session draft carries a stable `draftID` derived by
`deriveNewSessionDraftID` after project/directory resolution: project id first,
then normalized directory, else a default bucket (`new-session:project:…` /
`new-session:directory:…` / `new-session:default`). Same project close + reopen
reuses that id so the durable input-store body and attachments survive; different
projects get different ids. Runtime isolation remains on
`DraftKey.transportIdentity`. Opening while `draftSubmitting` or
`draftEstablishing` is a no-op that keeps the in-flight identity. Close may clear
the UI `draftID` because reopen re-derives the same ownerID. When setting the
active draft key, if input-store already has that durable record, body and
attachments are preserved (no `clearAttachedFiles`); a fresh key still clears
attachments. That restored record includes the full Composer document sidecars
(`composerReferences` for session/paste/skill/command), file/directory/agent
mentions, synthetic parts, and durable attachment metadata (server file, image
URL, VS Code selection, etc.). Agent chip selection in ChatInput commits a
`kind: 'agent'` mention with a range that matches only `@agentName` (boundary
spaces excluded). Runtime session memory preserves the complete draft state,
including its identity, per runtime.

Submission claims capture the draft ID, token, UI draft snapshot, input runtime
capture, runtime-memory key, fallback directory, and the existing source record
key/revision. Composer acquires the claim in the click handler before any
asynchronous preparation. Same-runtime navigation leaves the accepted request
running. The claim CAS gates UI restoration with draft ID, token, and runtime capture; its
runtime memory uses the same claim identity so a switched-away runtime cannot
retain a submitting draft forever. A stale completion records its created remote
session while leaving the current runtime UI and any reopened draft intact.
Follow-ups staged during first send drain to the session acknowledged by that
submission. A runtime change invalidates further writes.

Ownership finalization calls `input.finalizeDraftOwnership` only when the
claimed source exists. `consume` applies after a confirmed combined prompt or a
successful fallback route; `preserve` applies after standalone materialization,
permanent prompt failure, ambiguous unresolved delivery, and fallback route
failure. Pre-create failures retain the source record. Finalization reports
non-committed outcomes through diagnostics and does not reopen drafts or retry.

Lane 3b owns client-side draft identity and ownership finalization. Lane 4 owns
production queue admission and atomic queue cutover.

### Queue dispatcher execution invariants

`useQueuedMessageAutoSend.ts` owns the v3 dispatch flight registry keyed by the
exact scope, queue item, and operation identity plus one scope-level flight that lasts through POST promise settlement. Admission message IDs are
candidates. Before every real POST, v3 reads the current largest scoped `msg_`
message ID, rotates to a fresh ID above that floor, and durably enters `sending`
as one barrier. Ambiguous delivery retains that fresh ID for reconciliation;
pre-dispatch retry and manual terminal send rotate again. The v4 cutover requires
the same fresh-ID barrier before it becomes authoritative. Direct manual and
automatic dispatches share one POST flight; reconciliation queries retain their
separate scheduler flight. Payload acquisition returns a monotonic token; each non-confirmed path
releases its own token. Durable confirmation removes queue and send references
before one best-effort notification. The planner exposes one head and one
nearest wake per scope; it observes scope flights so confirmation before POST settlement never starts a following row. Lane 4 must preserve manual arbitrary-row promotion, scope single-flight, and automatic FIFO eligibility at cutover.
Each queued dispatch passes its verified bound-scope directory through the
session send target, optimistic route, and OpenCode request. Duplicate session
IDs retain their exact queue-owner directory across manual and automatic
dispatches.

Reconciliation persists `pending` next checks and durable `unresolved` terminal
states. Authoritative misses increment a safe-integer count; unavailable queries
preserve it while scheduling a bounded wake. Hydrated `sending` rows recover by
persisting `sending → reconciling` without a POST.

### Queue edit bridge (Phase 1 Lane 3c)

`message-queue-edit-bridge.ts` materializes one locked queue identity into a
target draft through injected queue and draft commit dependencies. It captures
matching queue/input transport generations before any owner call, validates a
complete root-occurrence attachment payload, then commits the draft before
removing the queue row. A durable draft always attempts removal, including a
runtime-stale draft completion. Queue removal reports `durableRemoval` from the
coordinator metadata commit: post-commit stale results remain durable, while
pre-commit outcomes retain the queue for retry. The default convenience entry
captures both runtimes at invocation and keeps module import lazy. One queue
identity shares one edit flight; distinct identities run independently. Every
bridge failure returns a stable diagnostic result without exposing draft text or
attachment values. Materialization holds an owner-level send reservation through
draft commit and queue removal. Dispatch acquisition, transition, and confirmation
honor that reservation; every bridge completion path releases it, while durable
removal releases its coordinator send ownership. Ordinary remove, reorder, bind,
and bind-many return `reserved` for a reserved identity. `removeEditReservation`
accepts the matching reservation token and runtime capture as the sole durable
remove capability. A matching coordinator release clears reservation ownership
for both committed and cleanup-failed outcomes because its send acquisition has
ended; stale keeps the reservation for its matching token. Owner throw handling
clears the local fence and reports cleanup diagnostics. Hydrate and disable
attempt old reservation release before rebuilding or fencing runtime state.

`message-queue-server-edit-bridge.ts` owns the server-authority edit path. It captures matching server and input runtime generations, reserves the exact queue row by revision and row version, downloads every canonical attachment through the authenticated queue content route, validates its occurrence tuple, MIME type, and byte size, then durably commits the draft. Edit-flight deduplication keys include server transport identity, runtime generation, scope ID, and queue item ID. One awaitable renewal flight serves heartbeat and pre-commit freshness; each acknowledgement must match the item, token, generation, and a strictly future expiry before draft commit. Attachment metadata above 50 MiB fails before download, and downloads preserve canonical order with four concurrent requests. Reserved removal uses the reservation generation and CAS values; a durable draft with a retained queue reports `queue-retained`. Runtime-stale work releases its reservation and never commits or removes. Server attachment paths remain server-owned and reach the UI only as downloaded `Blob` values.

### Shared worktree ordering

`worktree-order-sync.ts` reconciles the worktree display order with the
message-queue server. Local order and pending write intent persist by runtime for
startup continuity and unsupported-runtime fallback; server revisions remain
runtime memory. Server records are mapped by normalized project directory and
advance settled local order only with a greater project revision. Equal and older
records preserve the current paths. Pending local edits retain their optimistic
order while receiving a greater server revision, then write through per-project
latest-wins CAS flights. A pending project holds the greatest remote order in
runtime memory; an acknowledgement behind that revision resolves to the deferred
remote order, while a newer acknowledgement retains the local order. Observer recovery replays every persisted pending project,
including an empty order, and seeds non-empty local-only orders. Retry-classified
transport failures back off; unsupported and permanent failures stop the observer.
Transport retries reuse one request ID, revision-conflict retries use a new request
ID, and runtime changes abort both observers and writes.
Shared ordering covers worktree row order; expanded groups, selected sessions,
and other local navigation state retain their existing local ownership.

## Demand-scoped bootstrap

Global bootstrap probes only `server.info`, which does not resolve a location.
It preserves existing seed data and startup-error reporting. Path, project ID
and merged configuration load through explicit-directory calls in
`bootstrapDirectory`; an empty directory is rejected before any request.
Global bootstrap no longer enumerates location-scoped project/config catalogs
or boots the server default/home directory. The sidebar's host-owned project
and session catalogs retain their own ownership.

A failed critical-path read (for example a non-transient `LocationNotFoundError`
while a restarted host or tunnel settles) leaves the directory store at
`partial`, which `ensureChild` never re-bootstraps. The sync provider therefore
runs `bootstrapDirectoryWithRecovery`: bounded backoff (2s, 5s, 15s, 30s) that
stops as soon as the store completes, is replaced or disposed, the runtime
generation/transport changes, or the bootstrap gate closes. After the last
attempt the store stays `partial` and the failure remains logged; the next
`server.connected` still re-arms it.

Automatic navigation eviction is not supported: public V2 has no cross-client
consumer lease or atomic idle eviction. Private process ownership alone does
not prove absence of other consumers. Explicit worktree deletion uses its
separate host-owned best-effort policy.

## V2 configuration hot-update events

`config-live-refresh.ts` consumes configuration-domain events before session
routing. Credential events are runtime-global; other events retain their location.
It batches bursts over 100ms and retains a trailing batch when an event arrives
during a pull. Unrelated streaming events schedule no work. Runtime transport and
generation are checked before delayed work and after asynchronous invalidation.

Provider/integration/model events invalidate connection/model catalogs; agent,
command, skill, MCP and plugin events invalidate their own Query families. Only
active observers refetch. Existing composer store projections are refreshed for
known directories, not the project catalog. Connection recovery invalidates all
configuration families to recover events missed while offline. GUI inventory and
bundles without successful data participate in recovery, but already loaded GUI
bundles stay valid on ordinary reconnects. Only actual plugin/config update events
or explicit refresh revalidate those bundles; batched/trailing update events keep
that intent independently of reconnect events. Missed GUI code-only changes take
effect on the next such update/refresh or transport re-entry rather than every
foreground resume. GUI inventory refresh completes before bundle refresh: removed
owners have pending bundle requests cancelled, and only active surviving plugins
may fetch code. An inventory failure preserves the previous instances and does
not trigger bundle reloads from stale ownership. Failed pulls keep
prior snapshots; successful authoritative empty Provider catalogs may clear a
disconnected provider. Config-updated is not a claim that every domain has finished
activation: later domain events close that gap. No event restarts the process or
reloads locations.

## The golden rule

When creating a draft in `handleDirectoryEvent`, **only clone the state fields the event will mutate**. Never spread all fields eagerly.

```typescript
// WRONG — clones everything, breaks referential equality for all subscribers
const draft = {
  ...current,
  session: [...current.session],
  message: { ...current.message },
  part: { ...current.part },
  permission: { ...current.permission },
  // ...
}

// RIGHT — only clone what this event type touches
const draft = { ...current }
switch (event.type) {
  case "message.part.delta":
    draft.part = { ...current.part }
    break
}
```

## Why this matters

Zustand skips re-renders when a selector returns the same reference (`Object.is`). If you spread `session: [...current.session]` but the event only modifies `part`, the `session` array gets a new reference. Every component using `useSessions()` re-renders for nothing.

During streaming, `message.part.delta` fires ~60 times/sec. Eagerly cloning all fields caused every subscriber in the entire app to re-render 60/sec — a 10x overhead. Targeted cloning reduced MessageList renders from ~1972 to ~296 per session.

## Event → field mapping

Keep this in sync with `handleDirectoryEvent` in `sync-context.tsx`:

| Event type | Fields to clone |
|---|---|
| `session.created/updated/deleted` | `session`, `permission`, `todo`, `part` |
| `session.diff` | `session_diff` (preview summary only: file/status/additions/deletions; no patch bodies — full patches load on demand via `GET /session/{id}/diff`) |
| `session.status/session.idle/session.error` | `session_status`, `session_status_observed_at`; `session.error` also writes `session_error_at`; `session.status` busy/retry may clear `session_error_at` |
| `session.execution.started/succeeded/failed/interrupted` | `session_status`, `session_status_observed_at`; `started` clears `session_error_at` (+ error notifications in `handleEvent`); `failed` writes `session_error_at` (error text via notification store + session-error-log) |
| `todo.updated` | `todo` |
| `message.updated` | `message`, `part` when a loaded session observes a new assistant before its first part |
| `message.removed` | `message`, `part` |
| `message.part.updated/removed/delta` | `part` |
| `vcs.branch.updated` | (none — mutates `draft.vcs` directly) |
| `permission.asked/replied` | `permission` |
| `question.asked/replied/rejected` | `question` |
| `lsp.updated` | `lsp` |

## Adding a new event type

1. Add the case to the event reducer (`event-reducer.ts`)
2. Add a corresponding case to the switch in `handleDirectoryEvent` (`sync-context.tsx`) that clones **only** the fields your reducer writes to
3. If your event fires frequently (more than a few times per second), verify that unrelated components don't re-render — check with the stream perf counters

## Selector hygiene

Select leaf values, not containers:

```typescript
// WRONG — returns entire Map/object, new reference on any mutation
useDirectorySync((s) => s.permission)

// RIGHT — returns the value for one key, stable unless that key changes
useDirectorySync((s) => s.permission[sessionID] ?? EMPTY)
```

Same applies to `useStreamingStore` — select `.get(key)` not the Map itself.

## Store splitting pattern

### Why split

A single Zustand store with N properties means every subscriber's selector re-evaluates on every state change — even if the change is unrelated to what that subscriber reads. During streaming, `sessionMemoryState` updates ~60/sec. Before the split, all 68+ `useSessionUIStore` subscribers re-evaluated on each update. After splitting into focused stores, only `useViewportStore` subscribers (2-3 components) re-evaluate.

The optimization multiplies with targeted event cloning: fewer new references per event × fewer subscribers per store = dramatically less work per SSE frame.

### The stores

| Store | Owns | When it changes |
|-------|------|-----------------|
| `session-ui-store.ts` | Session selection, draft lifecycle, abort, worktree, SDK actions | Session switch, draft open/close |
| `voice-store.ts` | Voice connection/activity state | Voice toggle |
| `input-store.ts` | Pending input text, synthetic parts, attached files | User typing, file attach, revert/edit/fork |
| `selection-store.ts` | Per-session model/agent/variant memory (localStorage, last 150 sessions). History (latest user message) is the cross-client baseline; this store is same-client fallback when messages are not ready. Variant is persisted in Zustand state (`undefined` deletes the entry). Project-level agent/model defaults live in config-store (`lastSelectedAgentName`, `agentModelSelections`), not here. | Session switch restore, primary composer flush |
| `viewport-store.ts` | Scroll anchors, session memory state, sync status | Streaming, scroll, session switch |

### Rules for new UI state

1. **Never add to `session-ui-store`** unless it's session selection, draft lifecycle, or abort state
2. **Group by change frequency** — state that changes during streaming (viewport, memory) must not live with state that changes on user action (selections, input)
3. **Group by subscriber set** — if only 2 components read a value, it should be in a store that only those 2 components subscribe to
4. **Prefer a new store over growing an existing one** if the new state has different subscribers or change frequency
5. **Cross-store reads use `.getState()`** — actions in one store that need to read another store call `useOtherStore.getState()` (imperative, no subscription)

### Anti-patterns

```typescript
// WRONG — stuffing unrelated state into one store
const useEverythingStore = create(() => ({
  voiceMode: "idle",
  scrollAnchor: 0,
  selectedModel: null,
  pendingInput: "",
  // 20 more fields...
}))

// RIGHT — separate stores by concern + change frequency
const useVoiceStore = create(() => ({ voiceMode: "idle" }))
const useViewportStore = create(() => ({ scrollAnchor: 0 }))
const useSelectionStore = create(() => ({ selectedModel: null }))
const useInputStore = create(() => ({ pendingInput: "" }))
```

## Session deep link (`openSessionFromDeepLink`)

Desktop `yuri://session/<id>?directory=<path>` is first located across open desktop windows: Electron asks each workspace window's `probeSessionLink` (registered in `App.tsx` through the `sessionLinks` desktop bridge) whether its own runtime knows the id, from loaded lists then `findSessionIndexEntryById`. Lookup failures reject so they are reported as unchecked rather than absent. A single owning runtime's window receives `yuri:open-session-link`; otherwise the local-runtime window does, with `probe: 'ambiguous'` (open nothing) or `probe: 'unconfirmed'` (continue below, but report misses as `unresolved` instead of `notFound`). See `packages/electron/README.md#deep-link-compatibility`. In the receiving window, `openSessionFromDeepLink` resolves the id through the local session index first. If it is absent, `directory` (a path on the machine that produced the link) must be owned by exactly one connected Remote Project; the route then goes through `applyRemoteProjectRoute` with that project's `hostId`/`hubId`. Missing directory, no Remote Project support, zero or several owning Hosts, or a catalog failure surface the `sessions.toast.notFound` toast; the link never guesses a Host and never carries Host or credential identity. Notification clicks keep using `openSessionFromNotification` with explicit Host identity. Mobile deep links (`deepLinkNavigation`) are unchanged and do not perform Remote Project lookup.
