# UI Stores

## Remote project location ownership

`useProjectsStore` projects the Query-owned `settings.hubProjectLayout` onto the
same project array consumed by desktop and mobile. IDs are local project IDs or
Hub remote-reference IDs, never raw directories or upstream remote project IDs.
It retains the layout while the catalog loads, then applies mixed ordering and
explicit true/false collapse values when references arrive. Drag, collapse and
activity promotion persist only the dedicated layout field; remote references
never enter local `settings.projects`. Failed writes restore confirmed layout
without dropping projects or unrelated metadata. Instance storage remains an
offline startup cache, not cross-client authority.

`useSessionNavigationStore.remoteSession` owns the aggregate selection separately
from the Hub's local `session-ui-store`. It carries the project reference, explicit
Hub/Host/raw directory and raw session ID; a null ID denotes a remote draft. Remote
selection never changes the global runtime endpoint or the retained local session.

Context-panel, file-tab and terminal buckets accept serialized Location identities.
Local Location keys retain their existing directory bytes. Remote keys preserve the
Hub and Host; containment checks decode only the physical directory instead of
normalizing the serialized key. `useEffectiveDirectory` returns a physical cwd,
while `useEffectiveLocationKey` returns the UI bucket identity. A selected remote
worktree uses its session location, not the parent project's root, for both APIs and
state. Native HTML preview targets also carry the captured location.

`useTerminalStore.closeTab` requires a scoped closer for a remote live terminal.
An absent closer or failed remote close preserves the tab and reports failure;
it never falls back to the Hub's terminal endpoint. Local close behavior remains
unchanged. Remote filesystem/native IDE actions likewise cannot fall back to the
Hub filesystem merely because their selected paths look local.

`useTerminalStore.openShellTab` adds a transient read-only shell-log descriptor
to the ordinary terminal tab strip, deduplicated by runtime and shell ID.
These tabs have no PTY session, cannot spawn one, and are excluded from persisted
terminal tabs. Closing one does not stop its shell. Query owns output; the store
only owns tab selection and identity.

## Delegated worker visibility

Ordinary session visibility also excludes explicit delegated CLI workers carrying
`metadata.yuri.worker.parentSessionID`, regardless of native `parentID`. The Host
index/unread runtime and standalone VS Code notification gate use the same marker.
Titles and selected agents never establish worker ownership. Removing the marker
restores ordinary catalog eligibility on refresh without restoring old unread.

`openSettingsAtItem` atomically selects a Settings page, opens its surface and
queues a transient `settingsFocusItemId`. The sidebar logo targets
`appearance.sidebar-brand`; the mounted Appearance input consumes the request
after modal focus setup, scrolls into view and selects its text. Closing Settings
or switching pages cancels pending focus. The request is never persisted and
ordinary Settings opens do not autofocus the brand field.

Native `openContextPreview`/`openContextBrowser` actions open the transient
`mobile/useMobileHtmlPreviewStore` URL sheet. Targets carry the runtime generation,
are not persisted, and are hidden on runtime switch. The sheet and GUI host share
native Relay ownership through `lib/preview/mobile-html-network.ts`; this selection
store owns no transport or credentials.

Provider Settings uses two transient selections: `__add_provider__` for the
provider grid and `__custom_provider__` for a new custom draft. Catalog refresh and
directory snapshot reconciliation preserve both in memory; persistence strips both
from root and directory selections so a fresh launch never restores an empty draft.

The session sidebar no longer reads or refreshes `useGitHubPrStatusStore`; its
PR-only visual-summary selector/cache has been removed. Retained explicit GitHub
workflows own any PR demand, not session-tree lifecycle or persisted PR entries.

Assistant catalog partitions derive `isDefaultShareTarget` from their first enabled
entry in authoritative snapshot order, both on refresh and persisted-cache restore.
The legacy `defaultShareAssistant` field remains readable for compatibility but
cannot override this rule. Existing native share bridges consume the derived flag;
no UI switch or separate preference write is needed. Failed catalog refreshes still
retain the prior complete partition; disabled/all-empty partitions have no target.

Mobile updates use native-authoritative shell metadata through `YuriUpdateConfig`.
An `install_native_required` decision is actionable only with both a target version
and an installation URL. Incomplete targets fail the check (`available: false`,
`otaPhase: error`) rather than opening an empty update dialog or claiming the client
is current. Same-version native targets remain valid when a different build is
required; version equality alone is not a shell-compatibility check.

Session-index snapshot application builds `sessionsByDirectory` once and reuses
it for pending-directory loading/refreshing classification. Never scan all
active sessions once per pending directory: that cross-product runs on the UI
thread during startup/background refresh and stalls typing even when the input
handler itself is fast. `useGlobalSessionsStore.performance.test.ts` exercises
the public hydration path with 2,000 sessions and 301 pending directories and
guards directory reads independently of timing. Failed/completed directory
cleanup and authoritative tail/pagination ownership keep their existing rules.

Index projections share unchanged session objects after a bounded comparison of
all JSON fields (including nested extension metadata). Identical ordered rows
retain the active list and its derived indexes; unchanged sets/maps retain their
references. Comparison budget exhaustion conservatively replaces the object.
The latest authoritative revision is scoped to runtime generation and transport:
older snapshots cannot replace the projection, and equal revisions skip session
replacement while still reconciling observer-owned loading/refreshing state.
Runtime reset or a newly captured runtime clears that revision fence. Persistent
startup seeds do not advance it. Pending deletions and loaded pagination tails
keep their existing ownership and filtering rules.

Directory pagination records `loadedMore` only after the explicit load-more reader
successfully adopts a page. A newer bounded index head with `hasMore:true` may
preserve that reader's older tail and deeper/terminal pagination; neither a fixed
20-row threshold nor an older cursor alone proves that the client paged. A confirmed
complete head (`hasMore:false`) still replaces the directory and removes old tails,
including successful empty results. Cold startup seeds do not acquire `loadedMore`.

Failed/pending directories preserve confirmed rows and pagination; saved index rows
may seed display without proving completeness. `sessionIndexSyncByDirectory.incomplete`
tracks those states even when the directory has no snapshot row. An explicit completed
directory clears that marker, but missing rows alone do not authorize empty replacement.
Unchanged maps/rows continue to share references. Projects count suffixes derive from
either remote pages or this local incompleteness, independent of visible row limits.
The local retry calls `refreshSessionIndex()` through the existing runtime-scoped
Query GET; it does not start a sync job or add polling. Transport errors preserve the
projection and reject; late responses cannot cross a runtime reset. These shared store
semantics apply to web, Electron, VS Code and mobile consumers, not just the card UI.

Global snapshot/live-upsert signatures include the session model reference,
including variant. Model-only changes are not recency-only ticks: they must reach
Assistant session cards. Lightweight live updates that omit a model preserve the
known reference; repeated equivalent updates retain existing list references.

The startup observer returns the projection's original state for equivalent
snapshots; adding unchanged progress must not spread that state into a fresh
object and notify every subscriber. The hydrate flight clears by its shared
promise identity on both success and failure, so an early failed restore can retry.
First paint and blocking first-install restore apply immediately. Nonblocking
index projections and P1 enqueue run inside `scheduler.postTask` at background
priority, or `requestIdleCallback` (500ms timeout), or a 32ms timer on runtimes
without either API. This defers the actual external-store write; React transitions
cannot lower a Zustand write's priority. Each task checks cancellation and runtime
identity before committing. Tip waits attach before yielding to avoid losing an
idle-index update while the task waits. A single projection remains synchronous
once it starts; this policy does not claim to make that work interruptible.

Session-index HTTP flights include transport identity and runtime generation.
GETs share only within the same cancellation owner (including the shared Query
signal); an independent reader's abort must not cancel another reader. Concurrent
sync POSTs share canonical directory sets and release the flight after either
success or failure. These are in-flight handles, not an additional snapshot cache.

## Purpose

`useUIStore.contextPanelByDirectory` owns preview visibility independently from
tab selection. `openContextPanel` can open an empty preview; `toggleContextPanel`
never creates a placeholder tab or clears cached files. Closing the last tab closes
the whole preview, including its nested Files/Git rail. Closing an explicitly empty preview via the tab-close action
dismisses it before window-close fallback. Explicit empty previews survive
persistence and session workspace restoration; filtering transient-only BTW tabs
still cannot persist an open phantom surface. `isRightSidebarOpen` now controls
the Files/Git/Browser rail nested inside the desktop preview, not an outer column.
Its toggle never changes preview visibility. Session snapshots retain both flags.
Transcript file links request `closeFileTree` when opening a file or line reference.
After navigation validation and the unsaved-file guard allow it, desktop opens the
preview and synchronously hides the nested rail, preserving its tab and width.
Ordinary file-tree navigation and mobile drawer visibility remain unchanged.

With no saved workspace-panel state, the desktop workspace opens its empty preview
and Files/Git rail on Git Changes when the first directory becomes available.
`getContextPanelState` derives a stable initial empty panel when the rail is open
and no directory panel has been saved; rendering does not write to the store or
wait for an Effect. The first user action materializes the layout. Header controls,
workspace snapshots and work-status exclusion use the same selector, so closing
or leaving the derived panel works before any prior layout write. Existing closed
panels and rail tab selections remain authoritative. Mobile keeps its drawers closed on startup.

Compact preview focus is the panel's transient `activeView`, updated synchronously
by open/select actions: opening the panel or selecting the rail focuses `rail`,
while confirmed tab/file navigation focuses `preview`. Blocked navigation leaves
focus unchanged. Session snapshots retain it; persisted layout omits it and starts
on the rail. Empty panels always reveal the rail. Unavailable saved rail tabs are
resolved during render by both the toolbar and content without overwriting the
saved choice. No panel-open, focus-restoration or fallback-selection Effect is used.
The desktop preview keeps `py-1.5` outer vertical padding in both split and expanded
mode; its internal header subtracts the combined 0.75rem inset (including the
shared `--padding-scale` density multiplier) from
`--yuri-header-height`, aligning its tabs and buttons with the conversation header's centerline.
The surface outline is an inset ring rather than a layout border, so it does not
offset the preview header by a pixel.
The persisted `expanded` flag is the explicit fullscreen request; `ChatWorkspace`
also derives fullscreen when the remaining conversation width falls below 350px.
`ContextPanel` uses one effective fullscreen presentation for both, without an
absolute overlay. Automatic fullscreen still reports its numeric requested width,
not Infinity, so dragging back can restore the split. Resize moves stay local;
only the final width is persisted. The restore button uses the last fitting split
width and the workspace's current maximum split width, scoped to the directory.

`useOpenInAppsStore` caches the desktop machine's installed editor catalog, not the
active Host's apps. Discovery remains behind local-page Electron IPC but is also
available while that trusted UI is connected to SSH. `sshEditorQueries` owns the
runtime-scoped SSH handoff capability; `OpenInAppButton` filters the local catalog
with that capability without mutating the shared catalog or the saved preference.

Session ordering keeps its existing scope map and activity-baseline comparators.
`useSessionOrderSync` projects the runtime-scoped server Query into
`useSessionFoldersStore`; the store owns drag optimism and per-scope rollback,
while `sessionOrderQueries` owns HTTP, serialized writes and SSE invalidation.
Only confirmed snapshots are persisted to the local startup cache. Pending drag
scopes cannot be overwritten by a background snapshot or imported as legacy data.
Web/desktop/mobile share Host authority; VS Code keeps local directory ordering.

`globalSessions.ts` follows the authoritative V2 cursor even when a returned page
is short or empty: a Host can filter a project page down to one physical directory
while recovering symlink aliases. Page length alone cannot establish exhaustion.
Sidebar, retention and Live Activity use the framework-neutral session visibility
rules in `lib/session-retention-policy.ts`.

`packages/ui/src/stores` contains app-level Zustand stores for persistent UI state, runtime state, and feature caches.

Not all state in the UI belongs here.

Notification preferences in `useUIStore` are mirrored to the active runtime by
`lib/appearanceAutoSave.ts`, including permission, scheduled-task, assistant and
goal event switches. Local Zustand persistence alone is not authoritative for
Host notification delivery: every notification switch must participate in the
auto-save snapshot and diff. `lib/persistence.ts` applies confirmed server
settings after saves and reloads. `appearanceAutoSave.test.ts` guards each
switch's off/on round trip through the real auto-save and reconciliation path,
including unrelated settings saves that must not resurrect a disabled event.

`useUIStore.scheduledTaskOpenRequest` is a transient exact-task navigation intent,
consumed once by the active scheduled-task host. It is excluded from persistence;
browser reload/history selection comes from `/schedule/tasks/$projectId/$taskId`.

`useUpdateStore` owns update-dialog orchestration. Electron and Capacitor use the
same OTA channel override and beta→stable confirmation flow; Electron delegates
checks/download/relaunch to main-process IPC, while Capacitor uses mobileUpdates.
The desktop decision and pending-restart state are main-process authoritative and
independent of the selected Host. Web and VS Code keep their existing package paths.
`downloadError` is separate from general check/apply errors, so only failed
downloads become resumable background tasks. Downloads synchronously reject
duplicate starts; `downloadUpdate({ resume: true })` preserves the original
version/channel and refuses changed candidates; the background task then offers
Dismiss (`discardInterruptedDownload`) so the stale intent can be cleared and a
new download started from the update dialog. Ordinary explicit new downloads
can choose a newly checked version. Dismissal preserves active/failed downloads.
Only version/channel/client-runtime intent is stored under
`yuri-client-update-download`; no URLs, credentials, release contents or error
messages are persisted. Restoring this intent reports an interruption, never
live activity; Continue rechecks the native owner before retrying. Progress-only
updates perform no persistence writes. Successful native-ready evidence clears
the intent. This state belongs to the local client, not the selected Host.

Use a store when state is:

- shared across distant parts of the app
- needed outside a single component subtree
- cache-like and keyed by runtime identity (for example directory, branch, session id)
- updated imperatively from multiple surfaces

Do not put high-frequency local component state here just because it is convenient.

## V2 configuration changes

Ordinary Provider, Agent, Command, Skill, MCP and Plugin mutations do not start a
blocking config-reload overlay or manage the OpenCode service lifecycle. Writes
confirm persistence; Config/Credential/PluginSupervisor own runtime activation.
`refreshOpenCodeConfiguration` only refreshes UI catalogs. Explicit Settings
reload, and the VS Code composer `/reload` command, use `reloadOpenCodeLocations`.
This action awaits only the official `location.reload()` acknowledgement. Existing
location/domain events own demand-driven catalog refresh; the action must not poll
service readiness, enumerate all projects, or join unrelated catalog reads into
its success result. Catalog read failures remain owned by their queries.
Web, desktop, and mobile do not offer `/reload`. Binary changes, upgrades and opaque
plugin-owned config may use `restartOpenCodeService` (legacy `/api/config/reload`
host/bridge endpoint). Do not substitute location reload for automatic hot updates.

`sync/config-live-refresh.ts` batches V2 domain events, invalidates matching
transport/directory Query entries and refreshes existing composer projections.
Inactive queries stay stale until observed; failed reads retain previous data.
Provider catalog `ensure` treats partial snapshots as stale even when they contain
providers, so a later demand retries instead of keeping an incomplete catalog
fresh forever. Cold partial data remains provisional and usable; failed requests
stay Query errors without manufacturing an empty successful result. Complete
cached catalogs remain reusable, and failed refreshes retain them. Optional
default-selection configuration is independent of provider/model list success.
Provider, raw Agent, and settings-bootstrap Query attempts have a 30-second
deadline covering headers and body consumption. The deadline rejects independently
of transport abort support, so a healthy Relay socket with a stalled HTTP request
cannot pin the shared flight and startup recovery indefinitely. Query retries and
existing catalog recovery retain ownership; timeouts preserve previous complete
data, and late responses cannot overwrite a recovered snapshot. Abandoning a
directory activation before its Agent loader starts clears the reserved loading
flag unless a newer Agent load has taken ownership.
Plugin Settings page/sidebar observe `pluginQueries.ts`, including external
plugin/config changes, while the legacy store mirrors explicit list loads for
imperative selection/mutation callers. The store loader now shares Query IO.
Plugin operations with their own lifecycle (in-place or pinned-entry update, OpenCode
reload, update check) are TanStack mutations in `queries/pluginMutations.ts`; the
store keeps no pending/error state for them. Per-target update state is read with
`usePluginPackageUpdateState`, keyed by runtime transport, directory and target, so
the detail page and every list row agree. Package icons come from the registry
result (`RegistryResult.icon`, the server-vetted top-level package.json `icon`).
Pinned updates retain the config entry identity and destination spec through the
write/reload, so a changed spec cannot lose the pending/error state. Registry and
runtime update notices share one compact strip; the registry banner only reports
validation/read failures. Healthy rows omit redundant loaded/type indicators.
After a config spec rewrite changes its server-owned entry ID, mutation
reconciliation moves the selection to the confirmed replacement in the same
scope/source file. It does not override a selection the user changed meanwhile.
The mutation captures the original entry from the Query catalog, not a possibly
stale legacy Store projection. If a live config refresh announces the new ID
before the write returns, detail resolution follows the mutation's exact
destination spec and source identity; only the pending operation may retain its
original entry snapshot until the authoritative replacement arrives. It never
falls back across transport/directory boundaries or replaces another selection.
Unreported runtime status uses the same compact blue strip and spinner as
update progress, with description only; it is not proof the plugin is active.
Settings navigation shows one right-aligned red attention dot for known load
failures or available registry/runtime updates. Update counts are not repeated
in the collection header; per-plugin update details remain on the row/editor.
The failure notifier continues to announce failures only, not available updates.
Plugin row and detail subtitles display the effective version reported by an
active runtime package, including unpinned specs. Config selectors and registry
latest versions are not evidence of the effective version; unknown versions are
omitted. A failed replacement may still show the previous active revision.

## Architecture

`queries/speechSettingsQueries.ts` owns all Host speech settings. TTS/ASR switches,
providers, voices, resources and credentials are saved through `/api/voice/settings`.
Forms keep separate memory-only drafts and one Save button per section. Speech
settings never read or write localStorage, including legacy credential migration.
`sync/speech-settings-sync.ts` loads at app startup, refreshes on SSE save/reconnect
tips, and projects public preferences into `useConfigStore` for existing consumers.
Runtime switches reset this projection; failed refreshes retain prior snapshots.
The config store persistence envelope and general settings bootstrap cannot restore
or overwrite speech preferences. Keys stay on the Host and are not returned.

Quota Magpie discovery uses the host's aggregate endpoint and runtime/directory-scoped Query flights.
The quota store mirrors its results for the existing header, tray, Settings and mobile consumers.
Dynamic provider IDs are namespaced and have explicit account groups; they never overwrite built-ins.
Scope generations reject late completions, failed refreshes retain prior readings, and authoritative
empty responses remove missing providers. See the web quota module documentation for discovery,
credentials, stale/error behavior and persisted visibility settings.
Quota dots in the sidebar and Limits tab share an in-memory acknowledgement for
the active runtime. Viewing Limits acknowledges current low-quota providers.
A directory change during session navigation retains the displayed Magpie snapshot
while discovery runs. An unchanged low reading or a failed refresh preserves
the dot state. An explicit gateway change or runtime reset clears old readings.
A successful recovery rearms the provider for the next low reading. Limits cards
follow the saved header usage order and the same provider catalog defaults.

Session list overlays choose the title from the snapshot with the newer
`time.updated` (falling back to `time.created`); live directory rows win ties.
A refreshed global/index title must not be masked by an older cached directory
row until that session is selected. This shared merge applies to desktop sidebar,
mobile lists and navigation; live directory metadata and global share precedence
remain unchanged. Coverage lives in `useGlobalSessionsStore.test.ts`.

There are multiple store categories in this directory.

### Feature cache / query stores

These are the most performance-sensitive.

- `useGitStore.ts`
- `useGitHubPrStatusStore.ts`
- `useFilesViewTabsStore.ts`

These stores act like centralized keyed caches. UI should consume narrow slices from them instead of re-fetching the same data in multiple places.

TanStack Query owns runtime-scoped pull server state. Every query key begins with
the runtime transport identity; `queryKeys.scoped()` appends feature arguments
such as directory, and `queryKeys.quota()` appends the provider. A runtime
transport identity change clears the Query client, so cached data never crosses
runtime transports.

`fileQueries.ts` owns runtime-scoped directory, search, content, and stat pull
state. Its keys include transport, normalized path scope, resource, and behavior
options. `MobileFilesSurface` uses this baseline while retaining navigation,
route, drafts, raw asset auth, and mutations locally.
`DiagramView` keeps initial diagram reads in the content Query while retaining XML editing and its serial save queue locally.

`agentQueries.ts` and `commandQueries.ts` own their official SDK catalogs, then
resolve Yuri-owned scope metadata with one bounded batched runtime request.
Keep this batch boundary to prevent catalog-sized metadata request fanout during cold
startup. `useAgentsStore` and `useCommandsStore` own selection, drafts, and mutation
actions.

Agent, command, and installed-skills queries use transport identity plus configuration directory.
Composer consumers pass the effective session, worktree, or draft directory explicitly so discovery,
highlighting, and send-time slash classification share the same query scope. Settings consumers retain
the active project configuration directory.
Metadata failures retain the prior complete query snapshot for that key; the
failed refresh leaves that snapshot available. `useAgentsStore` owns agent
selection, drafts, and mutation actions while `agentQueries.ts` owns agent server
state and metadata enrichment. `useConfigStore` retains SDK agent ownership.

`mcpQueries.ts` owns MCP configuration lists and official runtime status by
transport identity and normalized directory. `useMcpConfigStore` retains
selection, drafts, and configuration mutations; `useMcpStore` retains runtime
diagnostics and connection/OAuth mutations. Every mutation captures transport
and directory before dispatch, then refreshes the matching Query keys.

MCP OAuth uses the V2 server's `integrationID` from `mcp.list`, discovers its
OAuth method with `integration.get`, and calls `integration.oauth.connect`.
The store retains only transient, runtime-generation/directory/server-scoped
attempts. Settings opens the returned URL through `openExternalUrl`; `auto`
completion is determined by `integration.oauth.status`, not MCP connectivity.
Only `code` attempts expose manual completion via `integration.oauth.complete`.
Replacing or clearing an attempt cancels it; abandoned attempts expire on the
OpenCode server. Credential removal uses only IDs returned by that integration's
connections, never a guessed MCP/provider ID. A partial removal failure is
reported; retry re-reads remaining connections rather than restoring credentials.

OpenCode owns the OAuth callback listener. Settings no longer writes a Yuri
callback URI or queues callback state; starting auth removes a saved legacy
`/mcp/oauth/callback` redirect while preserving custom redirects. All UI runtimes
use the same SDK and their existing external-browser opener. Automatic loopback
callbacks require the browser to reach the OpenCode host's listener (normally
the same machine); this does not add remote-host/mobile callback tunneling.

`githubAuthQueries.ts` owns GitHub authentication status by transport identity.
Auth refreshes retain the prior complete snapshot on failure, while
`useGitHubAuthStore` provides only imperative refresh and cache-write actions.
PR status watchers keep their specialized visible-consumer lifecycle in
`useGitHubPrStatusStore`.

Skills Catalog sources and source pages belong to TanStack Query. Their keys use
transport identity, configuration directory, and source ID for source pages.
`useSkillsCatalogStore` owns source selection and scan/install mutation state.
Skills mutations capture their directory and transport before dispatch. Successful
mutations refresh the matching installed-skills query and invalidate matching
Catalog queries without waiting for a service restart. V2 domain events close the
save-to-activation gap. The installed-skills query is the sole
owner of the installed list; `useSkillsStore` retains selection, drafts, detail
reads, and mutations. Concurrent reads and mutation refreshes for one transport
and configuration directory share the same TanStack Query flight.

`useQuotaStore` keeps UI settings and rendered provider results. Runtime reset
clears quota results, fetch state, errors, and active refresh generations.
Provider refreshes commit independently, so successful providers remain visible
when another provider fails; the store reports the failed provider error.

### UI state stores

Examples:

- `useUIStore.ts`
- `useDirectoryStore.ts`
- `useFeatureFlagsStore.ts`
- `useUpdateStore.ts`
- `useSidebarBrandStore.ts`

These stores coordinate visible app state, navigation, selected tabs, dialogs, and lightweight feature flags.

`useFeatureFlagsStore` owns lightweight localStorage A/B flags. TanStack Virtual
with StaticHistoryList and auto-follow is the only production chat list path on
every platform and in the context panel. The Legend flag, reader, and setter
have been removed; old `yuri:legend-timeline` values are ignored. TimelineList and
its algorithms are retained without a production entry.
On this experiment branch, assistant Markdown defaults to
`markstream-react` (`markstreamReactEnabled` is false only when
`localStorage.yuri:markstream-react === '0'`). Set that key to `0` to fall back
to marked + Shiki + morphdom. User, tool, and other `SimpleMarkdownRenderer`
surfaces stay on the current path. Markstream in-bubble node virtualization
is off (`maxLiveNodes=0` plus batch/smooth/defer off) so TanStack remains the
only MessageList height owner.

`useSidebarBrandStore` persists the sidebar wordmark per host instance (`sidebarBrandName`
in Host `settings.json`, mirrored in instance-scoped localStorage `yuri.inst.{runtimeKey}.sidebar-brand-store`
so SSH local-forward port changes and direct⇄relay switches never reset it). Packaged Electron
multi-window stays isolated per host, reads legacy transport-scoped keys (`yuri.rt.*`) once to
migrate existing installs, and resets in-memory state to default when switching in-window to a host
with no saved brand. Theme localStorage keys remain transport-scoped (`runtimeScopedStorage.ts`) so
remote windows do not inherit the local theme.

Model picker sections are always expanded in the shared picker. Legacy section-collapse preferences are no longer read or written.

`useUIStore` scopes the complete right workspace to the primary session: context-panel tabs, their order and active selection, open/expanded state, preview width, exact tool diff, and the right sidebar git/files selection. `contextPanelByDirectory` is the live directory-addressed projection consumed by existing panel actions and views, not a shared tab catalog. `syncWorkspacePanelsForSessionSwitch()` captures immutable panel references in `sessionWorkspacePanelById` (keyed by runtime plus session, bounded to 40 snapshots) and replaces the projection with the next session's complete snapshot. A session without a snapshot gets an empty closed panel; leaving a directory also clears its live tabs so Welcome/draft cannot reopen them. Pending file-navigation intents are cleared at the same boundary. Snapshots remain in-memory; persisted directory layout still provides startup continuity, and the initial selection before any snapshot exists preserves that layout. Callers that leave a real session must invoke the boundary: `setCurrentSession()` on session id change, and `openNewSessionDraft()` when clearing the current session for Welcome/draft (it does not go through `setCurrentSession`). A single store-owned session-switch intent subscription closes global model/agent pickers instantly; already-closed pickers skip the store write and persistence projection. ModelControls owns local mobile panels/tooltips and subscribes only while one is open, dismissing on intent or Activity cleanup. TextSelectionMenu uses one module-level subscription to clear the selection once and dismiss its sole visible menu; delayed selection reads reject stale intents.

Exact tool patches selected from `edit`, `multiedit`, `write`, and `apply_patch` rows live in the transient `contextToolDiffByDirectory` map. Edit-style and write-style rows retain one file, while an `apply_patch` row retains every renderable file from that invocation. The persisted tab keeps only its target path, turn message, and focus line; regular diff navigation, scope changes, tab close, and runtime switches clear the transient patches.

ContextPanel chat navigation stays component-local and is keyed by normalized
directory plus tab ID. It owns its anchor/current/stack and retained transcript
view metadata; `useUIStore` owns tab content, active tab, close, and reorder.
Panel navigation preserves the primary session selection in `session-ui-store`.
Web and Electron store up to four panel transcript views within a 48 MiB local cache;
the cache is runtime-scoped through each view's geometry key and is cleared for
all nested views when its tab closes.

ContextPanel file tabs pass their target path to a directory/path-keyed `FilesView`.
`openContextFile`, `openContextFileAtLine`, and file-tab selection consult the
existing `mainTabGuard` before changing the active target or pending file intent.
The guard can retain a continuation in the existing FilesView unsaved-changes
dialog: cancel keeps the current tab/editor/draft, save resumes only after success,
and discard resumes explicitly. Thus the old keyed editor and its autosave timer
stay mounted until the navigation decision completes. `openContextPanelTab` is
the low-level tab commit used after the file-navigation guard has allowed the move.
That target owns the editor content and read error even when the shared file-tab
store removes a missing file or directory and falls back to another open file.
The selected text file's read owns failure cleanup; background tab stat pruning
skips that path (binary previews retain stat validation). A current failed read atomically clears only matching pending file
focus/navigation, preserving a newer target. Failed reads stay terminal for that
view until an explicit Retry or a new selection/remount; stale completions are discarded and concurrent
renders share one selected-file read. Full FilesView retains its open-file fallback
and expands directory references in the tree. Existing runtime read permissions
and outside-file grants remain authoritative.

`configCatalogQueries.ts` owns the safe Provider catalog and the composer Agent
catalog by transport identity and normalized actual directory. Different
worktrees/instances must not share one cache; every official request carries
that directory (`listAgents(directory)`). New
Yuri hosts always use the safe
projection from `GET /api/config/catalog/providers` via `runtimeFetch`, with directory and AbortSignal
propagation. Older Yuri hosts that answer 404 or 501 use one compatibility read through the
official SDK's `provider.list` / `model.list` / optional `config.get`; its raw response is parsed immediately into the
safe DTO. The Provider DTO admits only provider/model display and capability fields;
the parser constructs each field, drops unknown keys, bounds collections, and accepts
partial catalogs with invalid individual entities removed. TanStack Query owns the sole
network retry policy, exact invalidation, and single-flight. Populated Provider
catalogs use infinite freshness/retention; empty Provider catalogs use
`staleTime: 0` (every later `ensure`/`fetchQuery` refetches) and are never
seeded into Query, written into the store, or trusted as a
persist snapshot. `useConfigStore.ts` owns Provider and Agent UI projections
(Provider cache and directoryScoped snapshots are per config directory),
per-project selection (including directory-scoped `lastUserSelection` plus
cross-project `globalLastUserSelection` for new-draft unit inherit of
agent+model+variant; legacy `agentModelSelections` / `lastSelectedAgentName` are
hydrate-only), and mutation orchestration. Agent selection and prompt identity
use the authoritative OpenCode agent **id** (domain `Agent.name` after
`projectAgent` in `lib/opencode/agent-identity.ts`). Wire display labels live on
`Agent.displayName`. Persisted selections that still store a display label
(e.g. `"Build"` for id `"build"`) remap through exact `displayName` match when
the catalog loads — never via blind `toLowerCase`, so custom ids that differ
only by case stay distinct. It applies the Provider DTO allowlist
again when projecting Query results into the store. TanStack Query remains the
Provider/Agent network SWR owner. `config-store` version 5 persists selections only
under transport-scoped storage keys; it never persists providers, agents, catalog
defaults or OpenCode/Yuri default-config snapshots. Legacy envelopes are
allowlist-migrated without seeding Query; valid model/agent/variant intent survives.
Known foreign-transport envelopes cannot supply selections. Runtime reset suppresses
the empty reset write before rehydrating the destination bucket.

Both Provider and raw Agent Query keys include the normalized **actual Location
directory**, including worktrees. OpenCode owns inheritance; no parent-project
mapping is applied, including during initialization. Directory switches expose
only that directory's projections and loading flags. Late results update only
their own directory, with per-resource request epochs and runtime generations.
Prewarm loads only the active directory, never enumerating projects/locations.
Directory activation always ensures the directory's Provider and Agent queries:
fresh Query data is reused, while invalidated or absent data is fetched even when
a prior UI projection exists. Reconnect invalidation never eagerly reloads
persisted inactive directory scopes.
Empty/partial startup catalogs do not erase model, agent or thinking intent;
catalog absence never rewrites saved settings. Configured default model strings
`provider/model#variant` and objects `{ providerID, model, variant }` share
`modelIdentifier.ts` normalization. Explicit configured/remembered choices remain
intact while plugins are late; invalid syntax produces no model reference.
The same normalized variant reaches new drafts and official send model refs.
The server's `model.default` consumers already read ModelInfo rather than raw
config documents and remain server-owned.
Failed refreshes retain the previous snapshot. An empty Agent catalog is still a
valid success response but uses `staleTime: 0` so the next `ensure`/`fetchQuery`
refetches instead of treating the empty list as infinitely fresh. Cold-start
  recovery still uses `refreshMissingCatalogs`, which re-reads the authoritative
  store and force-refreshes only missing catalogs over the network so a temporary
  empty warm response cannot stick until a page restart. A Host-confirmed missing
  directory stops automatic catalog requests for that directory and transport;
  directory activation and picker-open refresh can check again. Opening a model or agent
  picker always force-refreshes both catalogs in the background via
  `refreshCatalogsOnPickerOpen`. Concurrent recovery and picker-open calls each
   share one in-flight promise per transport, generation and directory. App shells own the poll via `useStartupCatalogRecovery`
  (`useInterval` + bounded attempts); VS Code bootstrap invokes the store action
   directly. Persisted selections carry
transport identity; another transport receives isolated catalogs and directory
selection. Runtime
endpoint reset clears Provider and Agent snapshots, directory scopes, defaults, and catalog
selection state. Reset and same-device LAN⇄relay rebinds must assign
`catalogTransportIdentity` from `getRuntimeTransportIdentity()`, never from `runtimeKey`;
`runtimeKey` is the stable device/instance id shared across transports, while catalog loaders
discard writes whose transport fingerprint does not match the active one. The persisted allowlist excludes credential fields, catalogs, config defaults and unknown keys; migration
rewrites legacy envelopes through that allowlist. Partial Provider refreshes retain an existing
complete snapshot while cold partial snapshots stay memory-only. Provider and Agent loads capture
runtime generation and transport identity before every commit, trace, error log, and loading
cleanup, so an earlier runtime lifetime cannot republish catalog state after a switch. Refresh
failures retain the previous in-memory snapshot.

Catalog loaders synchronously bind `catalogTransportIdentity` to the live transport at request start. They cannot depend on App's mounted endpoint listener: desktop restore can switch to Relay before that listener exists. This identity-only bind does not write persisted selections; hydration also uses the live fingerprint even when no saved envelope exists. Completion retains the generation, transport and load-epoch guards, so an old request cannot rebind the store or commit into a newer connection. Regression: `useConfigStore.test.ts` covers successful catalogs with a stale startup identity and stale completions across runtime switches.

`catalogTransportIdentity` must equal `getRuntimeTransportIdentity()` — the
`direct:` / `relay:` transport fingerprint — not `runtimeKey`. `runtimeKey` is the
stable paired-device/instance id and stays the same across LAN⇄relay; Provider/Agent
loaders compare against the transport fingerprint, so writing `runtimeKey` into
`catalogTransportIdentity` silently drops catalog results after a transport switch
while the rest of the app looks connected. Both `resetAppForRuntimeEndpointChange`
and `reconnectAppForTransportSwitch` in `runtimeEndpointReset.ts` must keep that
fingerprint in sync. On the parser and Host/VS Code projection sides, `partial` is structural only
(dropped/truncated providers, models, defaults, or variants). Soft allowlist
stripping of optional metadata—including empty/null/invalid `release_date`,
unknown modalities, and out-of-range cost/limit numbers—must not force
`partial: true` when the providers/models themselves remain usable. When Host catalog routes are missing,
Relay/mobile clients can still receive SPA HTML for `/api/config/catalog/providers`;
fix that against the Host process that holds the relay claim before debugging the
UI gate.
Settings bootstrap defaults are read through `settingsBootstrapQueries.ts` by
runtime transport identity from the dedicated `GET /api/config/settings/bootstrap`
safe projection. Provider and Agent loads across configuration
directories share its infinite-freshness Query snapshot, and the response-style
send-path cache is partitioned by transport and warms from that same snapshot.
Confirmed settings saves capture their originating transport and patch that exact
snapshot through the allowlisted DTO parser; failed loads and saves retain the prior
Query or Store snapshot. Full Settings synchronization keeps its short-lived cache,
in-flight request, debounce batch, and hydrated diff scoped to the same captured
transport. The Behavior surface loads the response-style bootstrap and AGENTS.md
independently; each editor remains read-only until its authoritative source succeeds.

`ChatInput` subscribes directly to the active `agents` snapshot for permission
auto-accept visibility. It derives the selected agent's prompt capability locally,
so this UI decision adds no server request.

### Session / project coordination stores

Examples:

- `useProjectsStore.ts`
- `useGlobalSessionsStore.ts`
- `useSessionFoldersStore.ts`
- `useSessionFocusStore.ts`
- `useSessionBtwStore.ts`

These stores coordinate persistent project/session metadata across multiple views.

`useComposerQuoteStore.ts` holds the main composer's staged selection quotes, keyed by
`composerQuoteKey` (`session:<id>` or `draft:<id>`). Quotes are memory-only,
deduped, and capped. Send paths in `ChatInput` prepend them and clear the key;
a failed send restores the same list. Backspace at caret 0 removes the last quote.

`useSessionBtwStore.ts` owns in-memory `/btw` side-question state shared by
desktop and mobile. Keys are `getSessionBtwKey(scope)` =
transport identity + normalized directory + sessionId. Entries are a side
conversation `{ turns: { id, quotes, question, answer, error, pending }[], quotes }`
(bounded to 50 turns) with a stable frozen `EMPTY_SESSION_BTW_ENTRY` for missing keys.
Successful turns additionally carry optional `completedAt` (client receipt wall time)
and `durationMs` (monotonic elapsed time for that request, including selection apply).
These are client-observed timing, not provider generation clocks or token usage.
Only the owning successful completion writes them; retry clears both before sending,
and failure/cancel/stale completion cannot reuse a previous attempt's timing. Older
in-memory fixtures without timing remain valid and simply omit footer metadata.
Entry-level `quotes` are staged text selections (`addQuote` trims/dedupes, capped
at 10; `removeQuote` by index); they never request anything and are consumed into
the next `ask` turn, whose prompt carries them as `>`-quoted blocks.
`ask` / `retry` / `cancel` / `clear` are module-stable methods: empty questions
never leave the client; `ask` appends a turn, and a same-scope send settles and
aborts the previous in-flight turn, with controller identity keeping late
success/failure from writing; `retry` re-runs the last turn in place; `cancel`
clears pending and keeps the turn for retry; `clear` aborts and drops the whole
conversation (later completions stay dropped). Runtime identity switches call
`resetSessionBtwStoreForRuntimeSwitch` from `runtimeEndpointReset` (abort
in-flight + drop entries). Each turn is one upstream `session.generate` call
through `opencodeClient.generateSessionAside` only (call-time scoped SDK
client; no `withDirectory` / directory queue) — no session is created or
mutated, and no prompt/inbox/queue path runs. Generate is stateless, so the
prompt joins upstream side-question instructions (no tools / no actions) with
up to 12 earlier answered side turns; the main session history is server-side
context only and is never loaded into the UI. Empty generate text is a failure,
never a successful empty answer. Conversation count is bounded (LRU-ish
eviction of non-pending keys). The primary Composer's `BtwComposerSurface`
owns scope/unmount cancellation with StrictMode-safe cleanup. Closing the btw
tab, the panel, or the mobile sheet clears the conversation; switching desktop
tabs retains it.
The leaf `BtwPanel` subscribes to one entry. `useUIStore` accepts the transient
`btw` ContextPanel mode in memory and filters it from persistence/migration,
resolving a surviving active tab or closing an otherwise empty persisted panel.

`useProjectsStore.ts` caches the project registry, active project, and manual
drag order in instance-scoped localStorage (`yuri.inst.{runtimeKey}.*` via
`instanceScopedStorage.ts`). `runtimeKey` is the stable paired-device /
Yuri-host id, so two mobile relay instances that share the UI origin
keep independent project lists and order. LAN⇄relay for the same device
reuses the same bucket. Relay instances never fall back to the old
API-URL or unscoped `projects` keys. `resetForRuntimeSwitch` reloads the
new instance's list, active project, and manual order. Drag reorders write
both the registry and `manualProjectOrder` (and PUT the registry to server
settings). Activity promotions (`moveProjectToTop`) advance the registry and,
when a manual drag order exists, promote on that list too so manual sort mode
still pins after a successful send or a live session status transition while
preserving the remaining relative order. Duplicate status events preserve a
later drag; child-store status supplies the baseline for synced directories,
and the global live status map covers unopened directories.
`synchronizeFromSettings` adopts the incoming registry and rebases the cached
manual order onto that authoritative array, even when only the cached manual
order differs. Missing projects preserve the cache; explicit empty projects
clear it. Local manual order is startup continuity, not a per-device override.

`useSessionDisplayStore` (`projectSortOrder`), `useSidebarBrandStore` (`sidebarBrandName`),
and `useMobileSessionTreeStore` use instance-scoped persistence and rehydrate when `runtimeKey`
changes. Directory last/home caches, sidebar chrome (`yuri.sessions.*`),
session folders, and settings mirrors in `persistence.ts` follow the
same instance key. Theme localStorage mirrors remain transport-scoped
(`runtimeScopedStorage.ts`) because packaged multi-window shares an origin
across different API hosts.

Project sort mode is persisted in Host settings (`projectSortOrder`), with
`manual` as the default for older Hosts. `SyncProvider` mounts
`project-order-sync.ts`: initial GET, project-order tips and stream reconnects
refresh the transport-scoped Query snapshot. It waits for local settings writes,
coalesces tips during reads, rejects stale runtime/generation completions, and
preserves selection during remote reorders. Failed reads retain prior state.
VS Code retains workspace-owned registry/order and local sort preferences.

`useWorktreeOrderStore.ts` persists worktree display order and pending write
intent in runtime-scoped partitions. Server revision maps stay transient because
the sync layer owns runtime reconciliation. Worktree order is shared across
surfaces; expansion, selection, and session navigation state remain locally owned
by their respective stores.
Conversation activity promotes the matching linked worktree through the same
writer as manual drag. Desktop groups and mobile worktrees read this shared order;
the desktop legacy group preference remains a fallback until shared order exists.
First promotion carries legacy peer order forward. Main workspace and archived
bucket placement stay owned by the desktop grouping projection.
Server responses advance a project's transient revision only. Equal and older
revisions preserve the current authoritative paths; pending local intent retains
its local paths while recording a newer server revision. Pending resolution always
clears its matching intent while retaining the greatest observed revision. A
pending project keeps its greatest remote order in transient runtime memory; an
older mutation acknowledgement applies that deferred order, while a newer
acknowledgement retains the local order and clears the deferred record.

`useSessionFocusStore.ts` is intentionally transient and narrow. It records the
exact sidebar attention identity (`recent` or `project`, session, and project)
separately from the authoritative current session. Shortcut navigation and row
Active styling must read this identity instead of inferring origin from duplicate
session data.

`useGlobalSessionsStore.ts` distinguishes bounded display snapshots from the full
retention catalog. Sidebar active/archived loads are directory-keyed, capped, and
deduplicated. Catalog snapshots still fetch OpenCode `session.list({ archived })`
pages, but membership is re-cut by `time.archived` before they enter
`activeSessions` / `archivedSessions`: a session is archived only when that
timestamp is truthy (`0` and missing stay active). Duplicate ids collapse to one
row. Directory active/archived refreshes and live upserts share the same field.
List labels are a fetch hint, not the archive contract; this does not add
  requests. `isVisibleGlobalSession` (shared with live aggregate and event
  reducers) excludes SmartFetch temporary titles, any session with a non-empty
  `parentID` (subagents never belong in the root catalog; they load only on
  parent expand), and system-owned sessions whose metadata carries a non-empty
  `yuri.assistant.assistantID`, `yuri.scheduledTask.taskID`,
  `yuri.smallModel.purpose`, or `yuri.llm.purpose`;
  title prefixes are not ownership signals.
  The sidebar tree explicitly opts into `includeChildren` for already-loaded live
  identities. This skips only the parent-ID exclusion, retaining title/system
  isolation. Global/root catalog callers keep the default exclusion. The tree
  builder attaches children only under present, visible parents and never promotes
  orphan children into roots; the option does not initiate any child requests.
`fullCatalogSessionIds` and `fullCatalogGeneration` replace the snapshot only after
one complete active+archived catalog result; retention cleanup consumes that snapshot.
Once a complete catalog exists (`fullCatalogGeneration > 0`), incremental live upserts,
directory/archived refreshes, and local archives extend `fullCatalogSessionIds` with newly
seen IDs (preserving the previous Set reference when no new IDs appear) and explicit
removals prune deleted IDs, without bumping `fullCatalogGeneration`. Failed catalog loads
preserve the prior snapshot, and runtime switches clear it. Initial loading and background refreshing are separate
sets so an in-flight refresh never hides an existing session snapshot.
Sidebar project headers subscribe to project-local boolean membership in those
sets; the sidebar orchestration observes only the aggregate pending boolean for
focus reconciliation. Moving a different directory between pending/completed sets
must not invalidate every project header or recreate its rendered group body.
Pending session deletions are runtime-memory UI orchestration state. Their IDs filter
session-index snapshots, directory refreshes, direct upserts, pagination, archived
refreshes, and aggregated live child-store sessions throughout the undo window;
cancellation or delete settlement clears the matching IDs, and runtime switches clear
the complete set.

Electron cache refresh uses two timestamps per directory. Recent restarts query
the Electron Web Server, which performs `session.list(start=lastSyncedAt)` and
merges changed summaries into SQLite when that directory already has cached
root summaries. Empty cached directories omit `start` so a later refresh can
rediscover historical roots older than `lastSyncedAt`;
`lastFullSyncedAt` still enforces a periodic full newest-page reconciliation so
offline deletes/archives cannot remain indefinitely.

Directory session loads also wait on the runtime-keyed OpenCode readiness
coordinator. Concurrent directories share one health-probe chain, so a cold
OpenCode process is not hit by parallel `session.list` calls. A runtime reset
invalidates both the directory requests and the matching readiness generation.
Cold directory refresh starts at three concurrent requests because each request
initializes directory-scoped OpenCode config and plugins. Successful completions
raise concurrency toward seven; timeout or overload feedback drops it to three
and then one. A failed readiness probe also enters a short runtime-scoped
cooldown, so queued directories share the same failure instead of starting a
new health-probe chain each time.

On Electron, `useGlobalSessionsStore` remains the sole UI projection and
mutation/realtime owner for SessionSidebar/Mobile. TanStack Query owns the
session-index GET as client-side SWR (transport-scoped memory key); a
runtimeKey-scoped persistent cold-start snapshot seeds stale first paint so the
same paired host can reuse rows across LAN↔relay. The root coordinator restores
summaries first (early hydrate, independent of settings): seed the Query entry
from storage, project it into the store (`authoritative=false`,
`hasCachedSessionIndex=true`), then await the live GET refresh and merge under
the existing runtime gates. Concurrent hydrate callers share one in-flight GET;
a transport failure leaves `hasHydratedSessionIndex` false so startup can retry
(and must keep the seed projection), while a definitive unsupported (`null`)
marks hydrated without writing storage as an empty success. Progress is observed
through Yuri SSE revision tips (`yuri:session-index-changed`)
followed by an authoritative GET via the Query helper; it must not issue
per-directory OpenCode requests from the renderer. Tip waits include a short
safety timeout so a completed server job whose tip arrived before the consumer
subscribed cannot hang manual or startup sync forever. An observer that exits
after a failed revalidation clears only the loading entries it owns; concurrent
SDK directory refreshes retain their own loading state. The long-lived tip
observer keeps the last successful store projection across transient
authoritative GET failures and retries that GET with abortable exponential
backoff (500ms base, ×2, capped at 10s) inside the same lifecycle/runtime
generation; success resets the backoff and the loop continues waiting for the
next tip. Dense tips stay sequential (debounce + single in-flight GET path).
A definitive unsupported result (`null` / 501) still terminates the observer
without retry. Runtime switch and lifecycle abort cancel tip waits and retry
timers so a stale completion cannot commit. Successful non-null
POST/GET snapshots write back through the Query helper (memory + persistent
seed). Do not add a second session-summary cache outside that Query/startup
path or a sidebar-local startup refresh.
Every global session-index asynchronous entry captures runtime generation and
transport identity, then applies its result only while both still match. This
covers snapshot hydration, startup sync, persistence, and tip-driven revisions.
Sidebar "同步会话" / Sync sessions re-lists project worktrees first, then
enqueues those directories into the server session-index sync so newly created
trees and OpenCode sessions land in SQLite.

## Git / PR Stores

The Git and PR stores are the most important stores to understand before editing this directory.

### `useGitStore.ts`

`useGitStore` is a centralized per-directory Git compatibility cache for status,
log, identity, diffs, and branch Query mirrors. TanStack Query owns runtime-scoped
branches, remotes, and persisted branch startup snapshots through `gitBranchQueries.ts`.

Core model:

- top-level keyed by `directory`
- each directory entry contains:
  - repo detection
  - status
  - branches
  - log
  - identity
  - diff cache
  - per-directory loading flags
  - freshness timestamps

Important properties:

- `directories: Map<string, DirectoryGitState>` owns status, log, identity, and diff state
- branches/remotes Query keys contain transport identity plus normalized directory;
  branches use 30-second SWR freshness and infinite retention
- `fetchBranches()` delegates to the branches Query and mirrors successful results into
  the legacy store with their transport identity; Query owns persisted startup snapshots
- branch startup snapshots use version 2 transport-plus-normalized-directory keys; the
  former directory-only payload migrates once to the first reading transport, while
  malformed and unsupported payloads are ignored
- branch mutations use exact Query refresh before status refresh; Query observers
  share a single in-flight request for one runtime and directory
- loading state is per-directory, not global
- `ensureStatus()` and `ensureAll()` are the preferred entry points for consumers
- in-flight dedupe exists for status and `ensureAll()`
- diff data is separately cached and capped with size + count limits

### `useGitHubPrStatusStore.ts`

`useGitHubPrStatusStore` is a centralized PR cache keyed by `directory::branch`.

Core model:

- each entry stores:
  - current PR status payload
  - loading / error state
  - whether initial status was resolved
  - refresh timestamps
  - watch count
  - runtime params
  - resolved identity

Important properties:

- `ensureEntry()` initializes a key lazily
- `setParams()` attaches runtime context
- `startWatching()` / `stopWatching()` are for true live PR consumers only
- `refreshTargets()` supports one-shot multi-target bootstrap without turning on live watching
- persisted cache is for page refresh continuity, not for broad background syncing

## Ownership Rules

These rules are important. Breaking them tends to reintroduce idle CPU churn, stale UI, or rerender fanout.

1. No broad `directories` or `entries` subscriptions in normal UI components.
2. No root pollers for Git or PR.
3. No broad idle sweeps across many directories.
4. Prefer store `ensure*` methods over direct runtime API calls from views.
5. Visible consumers should drive refresh. Hidden consumers should not.
6. Header should not depend on PR store.
7. Closed sidebar should not create live PR work.
8. File tree Git status should update only when the file tree is visible.

## Message queue ledger

`message-queue-ledger.ts` owns the JSON-safe v4 durable queue contract under
`yuri_message_queue_ledger_v4`. Its parser accepts only plain DTOs,
bounded strings and collections, durable URL locators, and blob IDs; runtime
`File`, `Blob`, bytes, `data:` and `blob:` values remain outside metadata.
Attachment references and recovery issues carry complete display metadata.
Local, server, and VS Code sources have mutually exclusive path fields, and
the parser enforces canonical scope keys plus global queue, operation, and
message identity uniqueness. Shared limits bound scopes, rows, attachments,
issues, content, and legacy byte decoding. Queue items may carry a validated
Composer sidecar. `content` remains the canonical projection and legacy fallback;
`composerDocument` owns semantic delivery after strict durable-document parsing
and exact queue-canonical equality validation.
`composerMentions` is a bounded authored file/agent identity sidecar for the transition through v3 and v4 queues. Skill and image identity stays with Composer reference strategies.
Detailed reads preserve raw metadata, normalized valid rows, parse issues, and
degraded scope keys. Compatibility reads report partial metadata as corrupt, so
only a complete snapshot becomes authoritative. Queue, operation, and message
IDs remain globally unique across scopes. Repository persistence deep-clones
admitted snapshots, coalesces concurrent flush waiters, and cancels pending work
when durability is disabled while an active write completes.
The canonical scope key uses the v3 encoding. Persisted sending work normalizes
to reconciling during migration/hydration. The ledger sink serializes writes and
reports unavailable, quota, corrupt, serialization, and cancelled outcomes.

`message-queue-migration.ts` imports the v3 Zustand envelope only while v4 is
absent. It assigns deterministic IDs, retains bound data-URL bytes before the
v4 commit, records attachment migration issues, and preserves the legacy payload
for degraded migrations. Attachment issues take terminal unresolved ownership;
legacy retry, ambiguous, definitive, and unresolved states map to strict v4
state shapes. Partial or corrupt v4 metadata enters recovery-required mode and
performs zero migration mutation. Existing v4 metadata remains authoritative.

The v3 message queue physically partitions entries by
`transportIdentity + directory + sessionID`. Queue item identity has three
separate IDs: `queueItemID` identifies the ledger row, `operationID` identifies
one send operation, and `messageID` begins as an admission candidate. Each real
v3 POST reads the scoped maximum `msg_` ID, rotates to a fresh ID above it, and
persists that ID with `sending` through one barrier. Stable flights use scope,
queue item, and operation. Ambiguous dispatch keeps its fresh ID for
reconciliation; pre-dispatch retries and manual terminal sends rotate again. The
v4 cutover requires this same fresh-ID barrier. States progress through queued, sending, reconciling, retrying,
failed, and confirmed removal; persisted `sending` entries hydrate as
`reconciling` because delivery status requires confirmation.

Sending and reconciling items remain immutable while dispatch ownership or
delivery status is unresolved. The v3 auto-send owner tracks dispatch flights
by exact scope, queue item, and operation identity plus one scope-level flight through POST promise settlement. The message ID matches the current attempt during confirmation and reconciliation; live `sending`
heads outside that registry recover into reconciling (same as v4). Queued heads and due
retrying heads auto-dispatch only with an authoritative scoped `idle` status.
Failed and unresolved entries are terminal queue states and require explicit
manual Send, Edit, or Remove. Manual Send may select any recoverable row, atomically promote it to the scoped head, and dispatch it with a fresh identity; automatic dispatch remains FIFO. A scope with sending or reconciling work accepts no second dispatch. Reconciliation persists
its check count, deadline, and `nextCheckAt`; in-flight requests own no timer,
while the global scheduler wakes once at the earliest persisted next check. A
max-check or deadline terminal result becomes unresolved and triggers no auto
POST.
Legacy migration preserves known bound owners and places unresolved entries in
an unbound legacy scope until an explicit bulk send bind at the dispatch boundary. Cutover resolves every legacy session through authoritative session-directory state, plans every binding before one atomic apply, then flushes the fully bound snapshot for v4 migration. A missing directory leaves every legacy scope in place and keeps cutover blocked. Queue UI selects one scope or one item at a time; it
avoids broad ledger subscriptions, cross-scope scans in render paths, and
selector allocations that amplify queue updates.
Legacy admission may publish an in-memory `pendingAdmissions` chip (`kind: pending-admission`) before selection flush; it is excluded from `partialize`, never mutates durable `QueueItemStatus`, and is cleared by `unstageAdmission` on failure or `confirmAdmission` once sendConfig is committed.


## Selector Rules

Use leaf selectors.

Good:

- `useGitStatus(directory)`
- `useGitBranches(directory)`
- `useGitBranchLabel(directory)`
- `useGitRepoStatusMap(directories)`
- `usePrVisualSummaryByKeys(keys)`

Bad:

- `useGitStore((state) => state.directories)` in feature components
- `useGitHubPrStatusStore((state) => state.entries)` in feature components
- render-time scans over every PR entry for a single project/group badge

Why this matters:

- Zustand reruns selectors on every `set`
- rerenders are avoided only if the selected result stays referentially stable
- broad subscriptions magnify fanout even when only one directory changed

## Performance Rules

### 1. Preserve references for unaffected entities

If directory `A` changes, directory `B` should keep the same derived reference where possible.

### 2. Keep loading state per entity

Do not add new global `isLoadingWhatever` flags for keyed cache work.

### 3. Avoid hidden work

If a surface is not visible, it should not keep refreshing Git/PR state.

Examples:

- `PullRequestSection` may watch a PR while visible
- `SessionSidebar` may bootstrap missing PR data for expanded visible groups
- hidden sidebar should not watch PRs

### 4. Prefer one-shot event hints over polling

Example already in use:

- successful mutating tools emit a centralized Git refresh hint through `sessionEvents`
- visible `GitView` / `DiffView` consume the hint and refresh current-directory status

This is preferred over background polling.

### 5. Treat `diffStats` carefully

`GitStatus.diffStats` may be omitted by light status fetches.

Rules:

- do not erase richer existing `diffStats` with a lighter payload
- if a UI surface requires per-file `+/-` stats, it must ensure a full enough status payload exists

### 6. Keep diff cache bounded

Diff cache has explicit limits because large repos can otherwise blow up memory.

Do not raise limits casually.

## Refresh Model

### Git

Expected model:

- `GitView` / `DiffView` ensure current-directory Git state when visible
- explicit Git actions refresh status/branches/log as needed
- successful file-mutating tools can issue a one-shot Git refresh hint
- no root-level background Git polling

Startup worktree discovery belongs to the shared topology coordinator; MobileApp
does not run a second all-project force-refresh sweep. `gitApiHttp` shares its
two-slot discovery budget across batch discovery, repository checks, primary-root
reads, and worktree listings. Single readers join in-flight batches before reading
the runtime-scoped TTL cache. Overlapping batches reuse completed entries. Batch
failure releases the slot before bounded single-request fallback; failed directories
remain unknown rather than being cached as non-repositories. A runtime switch
prevents pending discovery from launching follow-up reads on the new runtime.

### PR

Expected model:

- `PullRequestSection` is the only true live PR watcher
- `SessionSidebar` may do one-shot bootstrap for expanded visible project/worktree groups if PR info is missing
- no live PR work for header
- no background PR sweeps outside visible demand

## Known Intentional Fallbacks

There is still one explicit fallback path worth knowing about:

- `SessionSidebar` may call `checkIsGitRepository(...)` during initial worktree/project discovery when store state is not populated yet

This is currently acceptable as a narrow bootstrap fallback.

Do not widen it into a polling or broad refresh system.

## When Editing These Stores

Before changing store shape or selectors, ask:

1. Is this keyed by the right identity (directory, branch, session, root)?
2. Will this force unrelated consumers to rerender?
3. Should this be visible-demand-driven instead of background-driven?
4. Is there already a store cache for this data?
5. Am I duplicating fetch ownership in a component when it should live in a store action?

## Validation Checklist

After meaningful Git/PR store changes, verify manually:

1. Idle desktop app stays quiet on draft/chat screen.
2. Git view still loads status, branches, log, identity.
3. Diff view still opens the correct file and stays in sync.
4. Worktree sessions still show branch labels in header.
5. Expanded sidebar projects/worktrees can show PR state without requiring prior selection.
6. Hidden surfaces do not reintroduce live background work.
