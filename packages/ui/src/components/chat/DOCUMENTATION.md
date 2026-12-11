# Chat components

In a new draft, the project chip uses the selected workspace's configured name.
A multi-directory workspace replaces the branch picker with a read-only
directories chip (double-folder icon and directory count). Its popover has one
row per attached directory in configured order: the last path segment, a
primary marker on the first directory, the full path middle-truncated, and the
current branch (branch icon) only for a Git repository. Non-Git, loading or
failed directories show no branch text. Branch queries mount only when the
popover opens; it lists no other branches, switches nothing and does not change
the draft's working directory. Ordinary single-directory projects retain their
branch picker.

An explicit branch or worktree selection can use a checkout discovered by the
picker before the shared worktree catalog lists it. The draft keeps that directory
until the shared catalog recognizes it. Later catalog removal can then restore the
project root as usual. An explicit selection of another directory still takes effect.

## BTW user messages

`BtwPanel` renders questions through the same `UserMessageBubble` and `UserTextPart` as primary session messages, including `--chat-user-message-bg`, radius, Markdown, references and long-message disclosure. `formatSessionBtwUserTurn` supplies the canonical quote prefix for both display and prompt replay, so BTW questions beginning with `/` retain their quotes without gaining primary-command semantics. Remote BTW wraps this shared renderer in its existing `HostRuntimeProvider`, keeping Skill lookups and file actions on the owning Host.

## Remote Project primary chat

Remote session autocomplete selects from the **same Host summaries Query** as the
sidebar and Assistant picker. It does not create a directory/composer cache or call
the summary query function behind QueryClient. Reopening or using another directory
on the same Host shares cached data and the in-flight request; existing Host/event
invalidation remains authoritative. Send-time reads use `fetchQuery` to respect
invalidation and check the captured entry before and after cache access. Title-only
hydration reads that same snapshot without fetching. Files retain their 30-second,
Host/directory/query-scoped cache and in-flight deduplication; model/Agent/Skill and
command cache policies are unchanged.

`ChatContainer` consumes `useSessionNavigationStore.remoteSession` before mounting
the local retained-view controller. Explicit mobile pages carry `explicitSession.location`;
a remote raw session ID alone is not a local session selection. `RemoteChatContainer`
resolves that Location's registry entry and mounts `HostRuntimeProvider` plus a shared
`RemoteChatContext`. Local and remote chat render the same interaction layer; they
differ only in data source and send actions. That layer has three owners:

- `useChatSessionShell` wires auto-follow, the mobile composer/header swap
  (`useMobileComposerSwap`), the timeline controller, turn navigation, keyboard
  navigation, `--chat-scroll-height`, session pin and the desktop history warm-up.
  `ChatContainer` and `RemoteChatContainer` both call it, so a new interaction is
  added once.
- `ChatSessionFrame` is the only place the swap scope ref and the
  `yuri-chat-composer-swap-scope` class are bound. Shells with no scrolling
  transcript (load error, empty, idle draft) opt out with `swap={false}`; the remote
  new-session draft does the same. `ChatSessionFoot`, `ChatSessionScrollControls`,
  `ChatTranscript` and `ChatSessionTimelineDialog` are its companions.
- `ChatViewport` (message list, prompt rail, request cards, scroller) is the one
  transcript painter. `RemoteChatContainer` has no viewport fallback or injection
  point; a parallel copy of this layer is what once left remote sessions without
  swipe-to-collapse on mobile.

Remote still uses the existing `ChatInput`, search and timeline dialog. Context-panel
callers may supply their own navigation callback without changing the main selection.

`ChatContainer` explicitly supplies `composerPresentation="primary"` to its remote
branch. Direct `RemoteChatContainer` consumers default to `panel`; active panel
and inactive/read-only/background views cannot claim native input. This role is
separate from `ChatInputSurface.kind`: remote remains `secondary` for its explicit
Host backend, catalog, draft store, attachment resources and raw directory. Changing
the presentation must never redirect it to the Hub's primary singleton resources.
Local `ChatContainer` also passes its foreground `active` signal to `ChatInput`,
so a retained inactive local page cannot reclaim the process overlay.

Desktop `ContextPanel` only overrides a chat tab's read-only state after its
session is confirmed as a child. With `allowPromptingSubagentSessions` enabled,
the child uses its own draft, model/agent selection, request cards and native
inbox, on the session's directory or its owning Remote Host. Disabling the
setting restores the read-only banner. The local writable composer is loaded
and mounted only for a visible, writable child. The disabled path keeps the
parent-presence selector and does not start composer draft, catalog, inbox, or
request-card work. Panel pickers and timeline are local to
the panel; it does not register as the main composer's global shortcut target
or follow its expanded state. Tab and Shift+Tab cycle the focused composer's
Agent. Timeline, picker, thinking variant, favorite model, focus-input and
compact shortcuts use the visible panel composer when the key event originates
in the panel. A panel without a writable composer leaves the main conversation
untouched. The panel's Enter/Send follows the queue/steer
preference, and Ctrl/Cmd+Enter steers a running child directly.

The native bridge is keyed by the complete DraftKey, not raw session/directory.
It claims the process session only in layout commit, with an instance token.
Native listeners, async props, delayed Web send and leave-conceal callbacks are
fenced by that token. Departing-owner cleanup cannot hide or dismiss a successor.
Foreground release clears handlers and hides immediately; the installed glass
view keeps its existing delayed teardown/remount continuity. See the composer
module's foreground ownership contract for test and platform boundaries.

One registry entry owns one remote state/repository; concurrent primary/panel views
share it and reference-count content demand. Host reconnection replaces the fenced
entry; late operations cannot commit into its successor. Remote draft keys contain
Hub/Host/directory identity, while all upstream session IDs and directories remain raw.
New-session admission moves the local draft to the created remote session before
navigation; a failed first prompt remains recoverable on that session.

Remote editor dispatch exits before primary local commands, question recovery and
Hub queue staging. Ordinary sends and native queue/steer use the remote state;
command, shell, attachment upload, permission/form replies, fork, revert/redo and
permission policy use the same entry. Inbox edit restores the complete payload by
DraftKey CAS before cancelling the remote item. Remote bodies never use Hub queue
or transcript-cache endpoints. The remote image Hook supplies its entry to the
shared file-resource owner; local image behavior is unchanged. Legacy Markdown
images and Markdown/Markstream file links also carry the entry. File probes cache
by entry query scope, while file/diff/preview UI actions use its Location key;
physical paths remain raw. Remote file gestures never open local OS/editor APIs
or mint desktop-local outside-file grants.

Remote submission captures inline comments and synthetic context with their
attachments, consumes only captured resources after success, and retains them on
failure. Remote identity is an icon beside the new-draft Project label, with only
the machine name on hover; existing sessions do not add a Project row above the
composer. Local and remote conversations share `ComposerFoot`, `StatusRow` and
the queue card layout, including the mobile overlap and desktop edge fade.
Remote status inputs come from the bound Host snapshot, never Hub activity.
On desktop, a remote transcript without visible content shows the Host's connection
phase in the viewport and shows message synchronization once connected. The hint
clears when content can paint, an authoritative empty transcript arrives, or the
load fails. Existing Host error and retry presentation remains beside the machine
label. Sending remains gated by the existing Host readiness check, and draft
editing is preserved.
Ordinary remote sends add an optimistic user row through the shared transcript
repository. Its optimistic parts survive stale history reads until authority
replaces them; failed admission removes only that row. Explicit queue delivery
does not insert a transcript row. Inbox entries already represented in the
transcript do not also render above the composer.
The shared status row receives explicit text: sending during direct admission
and while its inbox entry awaits consumption, then working/retry/permission
from Host authority. Pending admission overrides a pre-send idle snapshot;
failure clears the pending-send flag instead of leaving a silent model header.
Idle desktop drafts use the shared in-flow `ChatSessionFoot` and omit the empty
transcript viewport. Direct submission keeps the composer mounted as the first
prompt takes over the viewport and the foot moves into its overlay position.
New-draft delivery uses a null session ID, not the editor's placeholder.
Read-only checks guard mutation handlers as well as the visible controls.
Remote draft, observation and catalog failures never insert transcript banners.
Visible owners publish transient errors through the registry/Host-scoped
`operation-errors` channel; Header and project machine labels display the shared
`RemoteHostErrorIndicator` immediately to the right of the name. Hover or activation
opens details and retry in an anchored popup. Recovery and owner departure remove
only that owner's error, without clearing another view's failure. Draft retries
rehydrate metadata/attachments rather than treating a transcript refresh as recovery.
Remote context-overview failures use the same channel and retain their last snapshot.
Model catalogs load on explicit picker demand, not on typing or opening a
session. Existing remote sessions also observe the Host/Location-scoped Agent
catalog for permission-control visibility, without opening a picker or enumerating
models. Drafts still load Agents on explicit picker/send demand. Global allow/deny
rules hide the auto-accept shield; ask and unknown rules keep it available. These
reads never use the Hub's Agent permissions, and typing does not refetch catalogs.
A cold send without a captured choice ensures the provider catalog at
that action and resolves its validated `default` mapping, never the first model.
Real picker choices override defaults and transfer to the created session before
navigation so a failed first model switch retries the same choice and session.
Direct sends apply selection before prompt; native queued inputs still inherit
selection at consumption. The native inbox reuses shared queue rows and preserves
attachment previews; requeue requires an actual callback and no conflicting flight.
`useRemoteSessionViewed` reads Host unread revisions before acknowledgement;
manual reminders added while viewing survive until explicit reopen/refocus.
Notifications with Host identity resolve through the current Hub catalog and
never fall back to local bare-ID lookup.

Focused tests exercise the mounted remote pane's repository/editor backend boundary
and remote state authority; they do not establish live Electron/iOS/Relay acceptance
or the production-build input/scroll timing budgets.
The composer wire regression additionally mounts the real editor with generated
SDK/scoped service and HTTP-only response replay (catalog default, picker, create,
model-switch failure/retry and prompt ordering). Replay is not live-device proof.

Remote `@` autocomplete mounts a separate Host data leaf: Agent and Skill catalogs,
file/directory SDK searches and recent-file tabs use the captured entry/query scope;
Session candidates use that Host's bounded summaries, never Hub stores. Closing the
picker unmounts these consumers. A Host/scope change remounts the picker, fences late
reads and rejects stale selections. Refresh errors retain the previous search
snapshot with explicit error feedback; they are not successful empty catalogs.
`remoteComposerQueries` owns the session/file Query options and cancellation.

Remote send captures model/Agent selection and draft resources before catalog waits,
ensures cold scoped catalogs on the send action, and passes an explicit session
catalog into `chatComposerDelivery`; even an empty remote catalog cannot consult
Hub session titles. Session selection verifies metadata on that Host without local
transcript prefetch. Delivery resolves each referenced Session's own directory and
title from the same Host before building the retrieval card. Native command-chip
icon slots use the shared slash parser, retaining command arguments and synthetic
context. Scoped command/Skill imperative snapshot and refresh helpers accept the
same entry and reject revoked entries rather than reading bare-directory caches.

`RemoteChatContainer.composer.test.tsx` covers the real 300-row `@` catalogs,
same-ID/cwd Host handoff, reference sends and closed/open/closed operation counts
(50 input events per closed phase). `remoteComposerQueries.test.ts` additionally
covers empty remote catalogs, snapshot partitioning and post-retarget completion
rejection. These remain deterministic tests, not browser timing acceptance.

`message/TextSelectionMenu` dismisses on session-switch intent, but does not call
document Selection `removeAllRanges()` when a chat textarea is focused. Chromium
otherwise temporarily reports that textarea's range as 0–0, which can be captured
by a second composer remount after returning from remote. Transcript selection
cleanup remains unchanged outside a focused composer. See the composer module's
web-selection continuity contract and `RemoteChatContainer.composer.test.tsx`.

## Android native IME viewport experiment

The A experiment APK translates the native WebView while a local header snapshot
stays fixed. Viewport resizing happens only at handoff. Shared UI receives
`nativeResize: true` keyboard bookends, not per-frame geometry.
`yuri:keyboard-native-layout` captures the current viewport before resizing;
`useChatAutoFollow` owns the one-shot compensation for released history so removing
native translation does not undo the movement already shown. It never acquires
follow; following remains at the live edge. A intentionally moves history too.
The iOS/legacy non-native-resize path retains its geometry freeze. No second
scroll writer, CSS composer lift or cached keyboard-height estimate is added.
The auto-follow regression covers both modes and both following/reading states;
actual IME-to-WebView synchronization and frame pacing require device evidence.

Explicit Markdown directory links in a local desktop session open in the system
file manager, including with Cmd/Ctrl click. Directory detection runs only against
the active local desktop; remote paths never target the local machine. This uses
the installer-owned `desktop_is_directory_path` command.

## Project icon alignment

Compact project labels in the composer, multi-run and scheduled-task project
pickers use a static `relative top-px` on the icon container, matching the sidebar
project icon. Image and fallback share that position on the initial render;
text, disclosure arrows and loading spinners retain their existing alignment.
This geometry belongs to the built-in components, not asynchronously loaded
GUI-plugin CSS.

## Desktop composer pickers

`ModelControls`' anchored model and Agent menus share the scoped
`yuri-composer-picker` layout in `styles/mobile.css`. Search is pinned at the top;
add-provider/reset actions and shared hint keycaps stay outside the scrolling
catalog. Add-provider is a labeled icon-only button at the footer's lower right,
alongside keyboard hints, not a separate action row. Favorites/recent rows separate the model name from provider/context
metadata; provider-group rows omit the repeated provider and keep context beside
the name. Aligned trailing slots reserve thinking, selection and favorites. Compact
group headings and shared hairlines separate sections. Agent names use the same label scale, with
two-line descriptions (full text in the title) and a current-selection check.
Only the outer shared popup owns glass, edge and shadow. All desktop model
selectors use `DesktopModelPickerContent` and `ModelPickerList`: the Session
composer, the single-model settings fields (including Assistant and scheduled
tasks), and the multi-run/Agent Manager/fusion pickers. The same model picker
opens as `MobileModelPickerPanel` on mobile. Each caller still owns its
selection and save behavior. Session and single-model settings share the
desktop thinking-variant view; multi-run retains its per-instance variant controls.
Model context/cost formatting reuses `lib/intlFormatters`' bounded locale-aware
formatter slots rather than constructing formatters for every row on each search.
Row tooltips mount only after the active row's 450ms delay, anchored to the existing
row without wrapping/remounting it. Catalog opening must not initialize a floating
root/trigger for every model. Keyboard and pointer highlight retain the same
metadata/copy action; leaving the active row or closing the picker cancels its hint.
`ModelPickerList` always virtualizes model rows: TanStack Virtual
selects visible model rows plus overscan; offscreen rows reserve their exact
compact desktop height (40px mixed-source, 32px provider-group at 16px root).
Headers and sortable section containers remain mounted, preserving whole-section
drag geometry. The full filtered catalog still owns search, ordering and keyboard
selection. Keyboard scrolling uses the reserved row element even before hydration;
dragged favorites remain mounted. Row indices are derived from that catalog, never
a mutable counter inside deferred sortable render callbacks. Settings' optional
clear action is pinned outside the virtual list and does not affect rail offsets.

The desktop model picker has a 44px provider rail (first entry
"All", then one icon per selectable provider in `providerOrder`, hover shows the
name) jumps to each provider group and follows scrolling. Offsets come from the
virtual layout, never DOM measurement; a clicked entry stays active until the
list scrolls away from its target, so short trailing groups remain selectable.
Favorites and Recent sit under "All". Group labels are plain, sticky text
(no icons or collapse; provider labels remain drag-reorderable). While searching,
the rail is inert and results form one flat list ranked by
`lib/search/modelSearch.scoreModelSearch`: text tier (exact 100, prefix 80, token
prefix 65, substring 50, provider/loose 20) plus a recency boost (+40 for the most
recent, −8 per step, from `recencyOrder`, the raw usage history including
favorites) and +8 for favorites. Remembered thinking variants survive ranking.
Existing provider and model allowlists still apply to the rail and search.

Favorites follow the surface that owns the composer. Local surfaces use
`useUIStore.favoriteModels`; a Remote Project surface supplies
`ChatInputSelection.favorites` from the target machine's own settings
(`queries/remoteModelFavoriteQueries`, one cache entry per Hub/Host, optimistic
edits written in order, reload plus error on a failed write). `useModelLists`
then resolves those favorites and recents against the surface catalog, and the
favorite-cycle shortcut reads the same list, so the local favorites never leak
into a remote picker. Recents stay local and are filtered by the surface catalog.
The mobile `MobileModelPickerPanel` has the same capabilities through its own
layout (it is not virtualized): a 40px icon rail ("All" plus selectable providers,
selected provider first) beside one continuous list with sticky plain group labels
and no accordion. Rail offsets are measured from the `data-rail-section` elements;
a tapped entry stays active until the list scrolls away from its target. Search is
a flat list with the same ranking and ID/multi-term matching. Ranking and
selected-provider lifting are shared in `lib/search/modelPickerRanking.ts`; the
mobile panel takes `recencyOrder` (raw usage history) like the desktop list.
Because every group is expanded, the panel bounds row work explicitly:
- rows are a memoized `MobileModelRow` with primitive props and `useEvent`
  handlers, so rail highlight, scroll sync, and another row's expansion never
  re-render them;
- display names and thinking variants come from a per-catalog index instead of
  per-row provider scans. The mobile WebView and NSH share `modelVariantOrder.ts`
  for both inline and overflow options: Default first, known efforts in ascending
  order, then custom variants in catalog order;
- the first commit mounts about 40 rows and the rest follow in a transition (a
  rail tap before then mounts them synchronously with `flushSync`);
- provider groups use `content-visibility: auto` with intrinsic sizes from the
  measured row/label heights, so off-screen groups skip layout and paint and
  rail jumps land on the rendered position;
- scroll sync runs at most once per animation frame, and filtering follows a
  deferred query so typing does not wait for the list.
The closed-sheet gate still keeps all of it out of the closed state.

## Mobile session read/unread actions

The mobile Projects home, Sessions sheet (including the iPad sidebar), and status
bar session menus share `mobile/sessionMenuModel.ts`. Read/unread sits directly
below Pin/Unpin, using the same Mail/MailOpen icons and labels as desktop. Root
sessions expose the action; child sessions omit it. `useSessionReadMenuAction`
subscribes only to the targeted session's unread count and delegates mutations to
the existing notification/Host sync boundary. Open menus reflect remote updates;
failed writes retain authoritative state and show the existing error toast. Menu
actions close the sheet without opening the conversation or clearing its reminder.

## Find in loaded conversation

`TranscriptSearch` handles Cmd/Ctrl+F on the active chat surface, Enter /
Shift+Enter to cycle occurrences, and Escape to close and restore prior focus.
It searches available user/assistant text, including folded intermediate replies,
not tool output, reasoning, attachments, unloaded pages or unmaterialized slim
content. Common Markdown formatting and link destinations are excluded from the
text index. Custom rendered cards/math/reference chips may differ from the plain
Markdown projection; these are not a full rendered-document search contract.

Find state and query-result caches belong to the mounted session view. Closed
find does not scan messages. An active query weakly caches results by immutable
part-array identity so streaming updates do not rescan settled history. Display
text is weakly cached by immutable Part identity; neither cache retains source
messages or survives their collection. Query changes discard the result cache.

`MessageList` temporarily overrides only the target turn's expansion without
changing the user's stored disclosure choices. User text also bypasses its clamp
while targeted. The existing list scroll owner first reveals the virtual row,
then cancels index correction before aligning the mounted text range. It never
calls history loading or timeline reveal APIs. `ChatViewport` suppresses
scroll-event history paging while a find target is active; explicit user upward
intent / load-earlier controls remain independent. Mutation observation exists
only during an active hit and rebuilds CSS Custom Highlights after Markdown
hydration or row recycling; it never wraps or replaces React-owned DOM. Only the
initial hit positions the viewport, and user pointer/scroll input cancels that
pending positioning. Closing, session changes and unmount clean up observers,
animation frames and highlights. Older renderers without CSS Custom Highlights
retain navigation but do not paint text highlights. This is shared renderer
behavior, not an Electron-only native find/IPC implementation.

The compact two-row popup has one material owner, a borderless integrated input,
quiet navigation at the lower left and a tabular result count at the lower right.
There are no search-mode switches or explanatory chrome. Ordinary hits use the
system `Mark` / `MarkText` colors (bright yellow with readable text in Chromium);
the current hit uses the theme accent with an underline and higher highlight
priority. Custom styles may override `--chat-findMatch`,
`--chat-findMatchForeground`, `--chat-findActiveMatch`, and
`--chat-findActiveMatchForeground` without changing layout.

## Streaming text fade

`MarkstreamTextNode` selects `MotionStreamText` for live assistant/reasoning text
when `disableStreamAnimation` is false, retaining that leaf through completion.
Motion mini animates only newly appended, inline four-grapheme groups for 160ms
with at most 80ms stagger. Existing text stays opaque. Each leaf bounds its active
tail to 24 groups; finished groups compact into ordinary text nodes. Completion,
replacement, reduced-motion and unmount cancel outstanding animations. They use
`cancel()`, never Motion's `stop()`: `stop()` commits each span's style first, one
forced style/layout flush per span, which froze long mobile replies for close to a
second at completion. The status-row label transition follows the same rule and
passes both opacity keyframes so Motion never reads the computed style. No per-frame
React updates or scroll writes are added. Static history retains the library text
renderer; whole-message/block entrance, library fade, typewriter batching and
`smoothStreaming` remain disabled. Completion displays authoritative text immediately.

Code line-number gutters inherit the connected code's font family, font size and
line height before insertion. Waiting for the deferred wrap measurement let the
13px default gutter temporarily stretch a 12px code body at stream completion;
the later geometry sync still aligns wrapped lines but no longer corrects a
different initial font size.

## Turn-completion spacing

The settled `AssistantMessageFooter` replaces the transcript's live status row
without shrinking the list's total height for a single-line footer. Its top margin
is 10px on desktop and 6px on mobile; the bottom margin is 12px on desktop and 8px
on mobile. Distributing the extra space above and below the controls
balances their distance from the body while accounting for the status wrapper's padding and
collapsed margins as well as the message body's existing bottom spacing.
Textless/interrupted replies use that same footer and its existing disabled-copy
action as soon as TPS is publishable, even before `time.completed` arrives. There
is no separate TPS-only row or alternate spacing: later completion metadata and
copy availability update the mounted footer in place. Footer copy availability
uses the original parts' trailing body (`getSortedBodyPartIndex`), not process
narration or the arrival of `time.completed`. TPS can precede message completion
but still requires the same turn-level settlement as the footer. The Activity
header's idle or non-latest fallback to `abnormal` cannot publish TPS or a footer
for an active continuation, including Remote Project transcripts with no local
streaming pointer. This is normal-flow spacing, not a delayed
status removal, retained empty placeholder or extra scroll compensation. Verify
the whole pin-reveal root and reading position at completion, not just Markdown
height. Wrapped metadata/Changes controls can still legitimately add another row.

The non-embedded transcript `StatusRow` uses 14px bottom padding to match that
footer footprint. The tool-row default bottom padding (6px desktop / 4px mobile)
left the live pin-reveal root 8px / 10px shorter than its completed state.
Bottom margins cannot fill this difference: they collapse outside the measured
root. Keep the live status and footer top aligned, and reserve the difference
with in-flow padding on the status owner, not a delayed removal or scroll write.
Its bottom margin matches the outer status wrapper's 4px margin; an 8px child
margin otherwise escapes the pin-reveal root and shrinks the scrollable height
by 4px on removal even when the measured root height is unchanged.
Embedded composer rows retain their existing spacing.
For a turn observed live by `MessageBody`, the footer occupies its final space
immediately and fades in with Motion over 350ms (`easeOut`, opacity only).
The reveal reuses the existing message-scoped streaming lifecycle marker; it
adds no separate lifecycle Effect, state update, timer or subscription.
Cold settled history does not replay the entrance, metadata updates keep the same
footer node, and reduced motion reveals synchronously. No height/scale/translation
animation or retained live status is involved in this handoff.

## Composer status popovers

Desktop primary-session composers (including VS Code) snapshot their in-flow
form height in the entry layout phase. That reservation stays fixed for the
mounted conversation: attachments, Changes, TODO, queue and text growth extend
upward into the transcript's existing tail spacing without shrinking its viewport
or adding another scroll compensation. Contents remain bottom-aligned and do
not shrink. Switching session or returning from expanded input takes a fresh
snapshot; new-session drafts, secondary composers and mobile keep their existing
layout owners. `ChatInput.hooks.test.tsx` guards one measurement across 50 updates
and reservation cleanup on session/mode changes.

`StatusRow` owns Tasks and pending Changes expansion for the composer. On mobile,
they open mutually exclusively, span the full composer column through
`statusBarComposerPopoverStyle`, and share outside-click dismissal. Mobile Tasks
uses the Changes trigger's responsive type scale throughout its header, counter
and list. Desktop and VS Code retain independently controlled, trigger-anchored,
bounded popovers with their original typography and individual outside-click
dismissal. `PendingChangesBar` receives its expansion state from that owner;
opening still refreshes Git silently, and closed change lists do not construct
per-file rows. Turn-level file popovers keep their bounded size.

Multi-path turn projection reuses extracted tool edits for unchanged assistant
message arrays in the same workspace scope. Streaming updates to another turn
do not read historical tool metadata again. OpenCode snapshot query keys still
use the primary snapshot's raw paths; formatting paths for display or recovering
secondary-repository edits does not invalidate that query.

## Workspace review boundary

`/workspace-review` remains an in-session prompt. There is no separate Review
changes dialog, `/handoff-review`, linked-review transfer action, or automatic
review runner. Startup and queue scheduling never restore or wait for a persisted
review run. Existing sessions, messages and opaque metadata remain intact; generic
metadata access lives in `lib/sessionMetadata.ts`. Goal state instead comes from native OpenCode RPC.
Git change lists and working-tree/session/turn diff previews remain independent.

## Scroll hot-path boundary

The reserved mobile history-loading slot retains its height when idle, but its
spinner pauses through the existing `role=status` / `aria-busy=false` scope in
`index.css`. Invisible rotation still wakes WebKit on large transcripts. Only an
authoritative load resumes it; the status slot never unmounts to save animation
work or changes scroll geometry.

The active-turn scroll spy reads cached turn offsets during scrolling. When
`ResizeObserver` is available it refreshes geometry in the post-layout callback;
streaming subtree mutations do not schedule an additional pre-layout scan. The
mutation-driven fallback is used only without ResizeObserver. Registration and
removal still invalidate the structural offset cache. The spy never writes scroll.

History overscan keeps its existing surface-specific row-count ceiling, but
`getHistoryRenderRange` also bounds extra rows to two observed viewports of
distance on either side. Every core-visible row and its immediate neighbours
remain mounted, even for a single very tall turn: core can retain that visible
range while scrolling within it, so an adjacent row must be hydrated before the
next boundary. Speech retains its independently pinned row. This reads only the
virtualizer's measurement/viewport snapshots and at most the count-window
candidates, never DOM geometry or the whole catalog. Missing measurements or an
unmeasured viewport retain the count-window fallback. It does not migrate live
tail turns or substitute estimated sizes for mounted content.

When core clamps its range to the last history row while the viewport is in the
separate live tail, that core row and its neighbour remain mounted. Pruning this
last window introduced native remount/overflow-affordance height corrections and
lost scroll steps in long transcripts; lower DOM/CPU alone does not justify that
interaction regression.

Markstream full-DOM mode keeps the library's node virtualization and deferral off.
The version-pinned Bun patch also omits placeholder-height measurement in that
mode; it does not disable height measurement for virtual/deferred consumers.
`markstreamMeasurement.test.tsx` guards the installed dependency's real render path.

`MarkstreamRendererImpl` paces streaming source updates at the existing platform
Markdown cadence before entering its memoized renderer. Message/part identity
keys the pacing lifetime; completion renders the authoritative text immediately.
Streaming does not compute settled-height cache hashes. Disabled file references
retain a content-independent context, and the code-block host context carries
the stable part ID rather than the token-updated Part object. Enabled references
still reset their content-scoped budget when content changes. Stable top-level
AST reuse is enabled through the library parse option; differential tests cover
Markdown boundaries, replacements and completion, not only append counts.

Markstream's code adapter marks its source `sourceIsPaced`: the outer renderer
already owns source cadence, so nested legacy code cards must not start a second
reveal loop or mirror each source update into pacing state. The disabled inner
pacing Hook receives a stable empty source; rendering uses the adapter's current
authoritative fence text. This does not disable `live` parsing, incremental code
highlighting or decoration. Standalone legacy Markdown keeps its existing pacing
by default, and completion still renders the full source. The real adapter test
covers 50 updates without a second rAF loop and preserves standalone animation.

The nested legacy renderer also skips settled-height keys while its authoritative
`isStreaming` flag is true, including when stream animation is disabled. Turning
off animation does not make a growing reply a settled cache candidate. The real
renderer regression covers 50 updates in each animation mode and records the
height key again on completion.

The pinned dependency also avoids resetting its smooth-stream controller when
smoothing is off. The installed-library regression requires one commit per
content update and verifies transitions between enabled/disabled smoothing.

Native iOS primary transcripts promote each Markstream host to a separate
compositing layer, so growing one reply does not make WebKit traverse every
settled reply's touch regions. This uses the existing Capacitor/non-Android root
scope, independent of native-composer preference or pointer capability. Content,
normal-flow height, selection and scroll ownership are unchanged; no offscreen
intrinsic-size substitution or extra scroll writer is introduced. Other runtimes
and secondary surfaces retain their existing compositing. Nested popup content
continues to use its existing portal owners.

Only an authoritatively streaming host also promotes its nested code cards on
native iOS. Completion removes that extra promotion; settled history never gains
one layer per code card. This limits the layer-count cost while isolating the
current reply's code subtree during growth. The host's streaming attribute comes
from `isStreaming`, not DOM order, inferred activity or persisted message text.

The first plain-code to highlighted-lines upgrade constructs a detached fragment
and replaces the connected code body's children in one call. It must not empty
the connected body and append lines individually; those intermediate sizes can
clamp a native scroller before the replacement finishes. Subsequent prefix-diff
updates retain unchanged leading line nodes. This invariant alone does not prove
that every native bottom-follow loss has been resolved.

Incremental code updates retain existing line wrappers and newline separators by
index, including an unchanged trailing blank line. A changed earlier line must
not remove and rebuild the suffix: even a temporarily missing trailing separator
can make native WebKit clamp the transcript by one line and release bottom-follow.
Only an authoritative decrease in line count removes trailing nodes. Both worker
highlight output and the plain-text failure path use this same reconciliation.

Preserving a streaming fence subtree does not freeze its language metadata. The
incoming fence owns `data-md-lang`, `data-md-label`, and the code language class;
these are synchronized without replacing line wrappers. A completed language
name invalidates the applied-highlight marker even when source text is unchanged.
Worker results must still match both current source and language before commit,
so an earlier partial-language grammar cannot overwrite the authoritative one.

Message hover chrome uses `lib/messageHover.ts` boundary handlers and the
`data-message-hovered` scope marker. The handlers write only that DOM attribute;
pointer movement must not publish React state or subscribe to scroll. Newly
streamed footer leaves inherit the current marker. Touch does not arm hover.
`index.css` targets the timestamp/actions leaves explicitly. Do not restore
ancestor `group-hover` or descendant `:hover` rules around rich message bodies:
Chromium invalidates the entire descendant tree on pointer-boundary changes,
including boundaries crossed by scrolling under a stationary pointer. Keep
generic `group` scopes local to individual attachment/code controls.

`styles/desktopTyping.chrome.test.ts` compiles production CSS and reads the
production message classes/handlers, then crosses 5,000-node message boundaries.
The style-recalculation guard is fewer than 100 elements per update, independent
of machine speed. Content DOM, selection, height, and scroll ownership remain
with their existing owners; this boundary does not unmount or defer content.
`markstreamStyles.chrome.test.ts` additionally replays 60 live Markdown updates
while scrolling across settled history, requiring stable history DOM/height,
all 60 output items, and p95 frame intervals below 50ms in production Chromium.

## Direct-send inbox presentation

Composer inbox chips exclude identities already present in the current primary
transcript, including optimistic user rows. Prompt admission and enqueue events
can precede consumption; that gap must not flash a second copy in the queue.
The inbox ledger remains intact for authoritative reconciliation and recovery.
Pending items without a transcript row still appear normally. This projection
reuses the existing session-message subscription and skips transcript work when
the inbox is empty. `ChatInput.hooks.test.tsx` covers admission, consumption and
pending recovery through the production projection.

## Mobile composer actions

Mobile web composer actions share one trailing slot in compact and expanded
layouts. While a session can abort, draft content (including attachments and
quotes) replaces Stop with Send; an empty draft shows Stop alone, even with queued
messages or a queue admission in flight. Send keeps the existing admission and
disabled-state rules. Desktop retains its floating follow-up Send above Stop;
native iOS chrome is unchanged.

## Mobile composer height snaps

Web composers with text expose the shared height handle (native iOS composer is excluded).
`MobileComposerHeightHandle` is a memoized leaf mounted only while that handle is
available. It receives a stable textarea ref, DraftKey string, translated label and
the parent's stable manual-height setter, never draft text. Snap/viewport Hooks and
DOM mode attributes live in that leaf; it publishes height ownership only on discrete
interaction transitions. Ordinary typing performs zero leaf Hook/effect/listener work.
`useMobileComposerSnap` owns draft-local `auto`, `min`, and `full` positions: existing
eight-line autosize, the empty textarea minimum, and the available space below the
conversation navigation. The absolute handle sits inside the card's top padding;
the handle fits within the existing 10px top inset without changing textarea padding or card height, and
the mobile status row has no extra bottom margin, whether or not the handle is present. Full mode
reaches the header's bottom edge. Visual viewport resize/scroll recomputes full
height without changing the selected mode. Native shell `yuri:keyboard-settled` also
recomputes full height after keyboard layout is applied: resize-none WebViews do not
emit a visual viewport resize when the shell shrinks. Clearing text or switching DraftKey resets
to auto. Full mode and active resizing pin the existing compact/expanded swap.

`useHeightSnap` owns pointer capture, coalesced height writes, cancellation, snapping,
and reduced-motion-aware settlement for both composers and sheets. The same textarea
stays mounted. `useComposerTextareaAutosize` yields height ownership during dragging
and manual modes, including the entire snap settlement. The default max-height must
remain released until WAAPI finishes; otherwise it clips the animated height and
autosize reads an animated scrollHeight as the resting content height. Settlement
cancels its fill before handing height ownership back to autosize. Typing in manual
modes performs no sizing measurements, and returning to auto explicitly permits
shrinking. Height preferences are local, not durable draft state.
While manual height owns the textarea, the autosize effect also drops text from its
dependencies instead of running and immediately returning on each edit. Returning
to auto reintroduces the latest text and measures once.
The composer keeps real textarea resizing while sheets use a translated frozen canvas.
Both share recent-velocity flick selection and an interruptible critically damped spring;
short flicks can change stops, while holding before release falls back to proximity.
The textarea's CSS minimum remains authoritative during downward resistance.

## Generated avatars

`AgentAvatar` uses local DiceBear Bottts Neutral artwork with rounded corners and
each identity's computed accent color as its background. Ordinary Agent faces use
trimmed, case-normalized Agent names. Subagent task faces use the child session ID
(tool part ID until assigned), consistently across task rows, activity headers,
and work status. `useAgentAvatarPalette` reads the current theme's resolved tokens,
so theme changes repaint the same face without render-time DOM probes.
Only the tiny message-header badge face passes `shape="square"`. Composer faces
are 20px on desktop/VS Code and 24px on mobile web (22pt in native iOS); other
surfaces retain their existing sizes.
Assistant consumers
explicitly pass `kind="assistant"` to select the procedural Open Mascot adapter.
`lib/generatedAvatar.ts` imports only the Bottts Neutral DiceBear definition;
Assistant SVGs come from the pinned MIT core in `lib/assistant-avatar/`.
Both styles use deterministic seeds and no remote avatar requests. Live Assistant
list/header/processing faces switch idle/thinking; history and native PNGs stay
static. The saved animation switch, system reduced motion, document visibility and
intersection gate the shared animation clock. See `../assistants/DOCUMENTATION.md#generated-avatars`.
Avatar frames lock min/max width and height and clip animated artwork.
Assistant IDs, ordinary Agent names, and subagent task IDs
are the respective seeds. Explicit emoji overrides remain supported. The memoized
component generates only on seed/style/emoji/palette changes, not draft or streaming
updates. SVG images isolate internal definition IDs and preserve attribution
metadata from their renderer.

Identical faces also share generated SVGs across row mounts through the existing
`DualLimitLru` (128 entries / 1 MiB of UTF-16 key + URI payload). Keys include
normalized identity, kind and resolved background color. Exported SVGs are static;
the live Assistant adapter animates paths independently of this cache.
Theme changes select another key; style definitions are build-pinned. Artwork is
pure local data, deliberately reusable across runtimes with the same inputs,
without retaining session/auth state. Oversized results are returned but not
cached. `generatedAvatar.test.ts` guards duplicate generation and variant/bound
semantics; per-component memoization still skips unrelated render work.

Native iOS composer receives an optional `agentIcon` PNG generated only when its
Agent identity or palette changes. Late rasterizations are fenced on identity/availability
changes; text echo does not resend the image. Old shells retain the identicon
payload fallback. Native Assistant share catalogs carry optional procedural `avatarPng`
data, generated serially; a newer publication cancels older work. Native share
UI and shortcut donations prefer the PNG, retaining emoji and legacy catalog
fallbacks. A new native build is required for PNG-consuming native surfaces.

## Image presentation

Native hit-only file-cache lookups are optional. If desktop IPC is unavailable (including a window-only remote-plugin document), complete-body and range reads fall back to the active runtime. Runtime authorization, cancellation, scope checks and source failures remain authoritative.

The complete-byte owner is `lib/runtime-file-resource.ts`, backed by `runtime-file-store.ts`; `runtime-image-cache.ts` and `runtime-image-store.ts` remain compatibility exports. Existing IndexedDB name/version and opaque content keys are preserved. Image display leases, file reads, saves, cached video ranges, descriptor attachments, imports and confirmed uploads share that owner. `readRuntimeFile` returns a leased Response: EOF awaits verified commit; cancellation releases only that reader. The 32 MiB limit controls retention, never whether a valid read/export is permitted. `readRuntimeFileBlob` supports legacy Blob/base64 destinations without adding a size rejection. Full-body retention uses 128 entries/256 MiB persistent and 32 entries/64 MiB/five minutes memory. Cold ranges and oversized bodies stream without entering the complete-body store. Partial coverage is never persisted as a complete file.

Video popup entrypoints capture `video.directory`; playback and save resolve relative paths against that origin snapshot. Direct video playback uses an authenticated browser URL for streaming/seek (this does not guarantee reuse of the client body store). The iOS range bridge reads through the shared owner, including raw API URL query/grant parameters, and releases on auth changes. Browser Relay playback/downloads and native export retain their previous Blob/base64 compatibility paths when no streaming destination exists. Those oversized bytes are uncached; their existing browser/device memory constraints remain. Direct oversized downloads use browser streaming. A cache budget must not silently narrow the supported file size.

File saves reuse complete source bytes, including relative `/api/fs/raw?path=...` URLs with directory/outside-grant parameters. Web/VS Code downloads and non-optional text reads use the owner; optional reads retain the existing missing-file contract. FilesView binary reads are selected inside the owner, while direct image/PDF/HTML navigation uses `directFileResource` with explicit browser-cache semantics and unchanged URLs. Mobile Relay HTML and local Mermaid reads share the body owner. External HTTP/CORS reads use `readFileResourceUrl` as uncached sources. Native share uses `importFileResource` to read staged bytes once and optionally seed bounded reuse; it is not a remote download. Prompt and Assistant attachment PUTs still execute and verify their real destination results before seeding; cache failure does not fail an already successful upload. Assistant protocol/upload limits remain distinct from cache capacity.

HTML direct previews retain original URLs/origins, relative references and existing iframe sandbox behavior. Host `/api/fs/serve` offers private ETag revalidation after authorization; this is independent of client persistence and is not guaranteed durable across browser restarts. Plain HTTP LAN HTML subresources remain browser-owned. No environment blocker or service worker is introduced.

Markdown (Markstream and marked) and attachment popup entrypoints capture the originating directory in `ToolPopupContent.image.directory`. File Markdown previews (`FilesView`, `MobileFilesSurface`, `SkillsPage`) pass the Markdown file's parent directory via `SimpleMarkdownRenderer.baseDirectory` so relative image paths (including query/fragment suffixes) resolve against the file's directory rather than the workspace root and stream through the runtime image owner on both direct and Relay transports even without an explicit popup callback; file preview surfaces also wire `onShowPopup` to their `ToolOutputDialog` so inline images open fullscreen against the same directory snapshot. The fullscreen gallery resolves relative sources against that snapshot, so changing the active session/worktree while it is open cannot reinterpret its paths. Callers without a snapshot retain the active-directory fallback.

`ToolOutputDialog` image and video previews share `MediaSaveButton`: one icon-only
download action in the shared control row, alongside image zoom controls. Mobile
uses the bottom-right safe area with 32px visible circles, 16px icons and preserved
36px hit areas. These compact flat circles have no borders or
shadows. Desktop uses the bottom-left with larger controls and icons, reusing the
close button's shared `mobileGlass` variant and design tokens. The gallery counter
has its own rounded backing matching the mobile circles, with opaque light text
so it remains readable over bright images; the toolbar row stays transparent.
Both use a filled
download icon. Video uses the same toolbar shell and control
sizing. The saving/check states replace the icon in place. Clicking materializes bytes and
saves directly; pending shows a dim circular track and a solid arc reflecting
downloaded byte percentage, success a checkmark. There
is no save sheet, long-press save, visible status text or success toast. Accessible
labels/live status remain localized. A failed save restores the retryable download
icon; native document-picker cancellation returns to idle. Browser success means
the download was handed off to the browser, not a confirmed filesystem write.
The control is keyed by source/runtime, rejects duplicate clicks, and aborts reads
on close or source change. Late native completions cannot update another preview.
Native picker/Photos confirmation remains owned by the OS. Thumbnail and Markdown
images open the full-screen preview; they no longer own save gestures or sheets.

`lib/download-progress.ts` reads response chunks and publishes only changed integer
percentages (at most 101 notifications per transfer). Image and video saves share
this reader, including native one-use image source re-reads. Host raw-file saves
request the full `Range: bytes=0-` so `Content-Range` supplies the total even when
Relay strips `Content-Length`. Cached Blobs are already downloaded and report 100%.
The full ring remains until native save completes; it does not imply Photos/file
write success. Unknown or compressed decoded lengths keep the faint track until
EOF rather than fabricating progress. Interrupted/truncated reads never show the
success check. The ring has an accessible percentage but no visible numeric text.

Video attachments and Markdown video-file links open the same overlay with a
native `video controls playsInline` player; there is no third-party player or
autoplay. The player shares the bottom download control with images.
HTTP/data/blob sources play directly. iOS shells with `YuriVideo` give the
native player an opaque loopback HTTP URL. Its Range reads pass through
`native-video.ts` → `runtimeFetch` → the existing direct/Relay transport, capped at
1 MiB per request. Seek/disconnect and preview/runtime teardown abort the request
and release the native lease. Host `/api/fs/raw` must support 206/Content-Range;
an old Host that ignores Range fails without downloading the entire file.
Other runtimes and older iOS shells retain an abortable, runtime-keyed query and a
temporary blob URL released on close (full download before playback).
Codec support follows the browser/WebView. Save reuses loaded bytes when available.
Web/Electron download the original file; Capacitor video save uses the existing
system document picker, while image save still writes Photos. VS Code local video
save uses `files.downloadFile`; nonlocal video save reports unsupported failure.

Native image display URLs are one-use streams, not reusable download URLs.
`relay-image-stream.readRelayImageDisplayBlob` retrieves the verified backing Blob
or reloads its canonical runtime path under the same transport identity. Backing
Blob references follow the existing display lease/TTL and 32 MiB per-image bound;
they are not a separate cache. Runtime-file saves fetch original bytes directly,
without opening another native display stream. Electron's reusable disk-asset
URLs retain their ordinary fetch path. Save never fetches the iOS video loopback
URL as a whole-file download; it uses the canonical source.

`message/mediaPreviewTransition` animates loaded image previews through one temporary,
fixed, paint-contained crop frame and one image. Thumbnail `object-fit`, percentage
`object-position`, clipping ancestors and matching-frame corner radius determine the
return geometry. Frame bounds and image translation/scale animate together in both
directions; no React state updates or DOM measurements occur per animation frame.
Completion and cancellation remove the temporary layer and restore image visibility.
Successful close retains the viewer's opacity-zero animation until overlay cleanup,
so deferred React unmount cannot briefly repaint the fullscreen image or backdrop.
Non-image previews retain View Transitions; unavailable geometry and reduced motion
retain the shared fallback. All `MediaPreviewOverlay` image consumers use this path.

Markdown content, attachment thumbnails/gallery, Assistant contact images and composer attachments use `LoadingImage` from shared UI on desktop and mobile, over direct or Relay connections. URL acquisition and browser decode are separate pending phases; both show the shared dotted shimmer canvas. Body images use one fixed-height frame (`contentFrame`, 10rem) in every phase so late image bytes never shift the transcript: 320px wide on desktop, full message width on mobile, with the image contained inside and full size available in the preview. Thumbnail slots retain their existing square size. Fullscreen previews and file sheets use `ImageLoadingPlaceholder` during resource acquisition. Failures end loading and preserve the owning surface's error/retry path; image preview/save metadata continues to carry the original source. Legacy Markdown keeps its DOM presentation owner and only marks streamed images loaded after the actual image load event. See `../ui/DOCUMENTATION.md#image-loading`.

## Mobile automatic read-aloud

Read-aloud content defaults to `final` (existing explicit choices are retained).
This mode selects the exact trailing body part owned by sorted presentation,
using `getSortedBodyPartIndex` from `assistantMessageLifecycle.ts` in both
`projectTurnActivity` and MessageBody. Only the last assistant of a settled,
non-compaction turn can supply this text. It is the full body part, not the last
paragraph, a heading heuristic, or a generated summary. Live and sorted views,
manual read-aloud and automatic read-aloud use the same choice; intermediate
Activity actions have no speech target in this mode. Other content modes retain
their existing behavior. Settings uses a Select with a description per option.

The chat overflow menu owns a device-local persistent auto-read preference through
`mobile/chat/MobileAutoRead.tsx`, stored as a boolean at `yuri.auto-read`
using `useLocalStorage`. Missing/invalid values default to off. Navigation,
runtime switches, unmounts and playback failures stop transient playback without
clearing the preference. Explicit menu/message stop actions persist off. Restored
sessions unlock browser audio on their next user pointer gesture.
Each active, hydrated session snapshots completed message IDs and the
current creation watermark only after transcript hydration. Assistant bodies
notify `auto-read-context.ts` after completion, streaming cooldown and two paint
frames. Historical rows, duplicate mounts and other sessions cannot requeue a
reply; a reply observed live can complete even before the snapshot watermark.
Only assistant text is read, not reasoning or tool output. Audio is serialized
using actual playback completion callbacks, not synthesis-request completion.
The separate auto-read playback context exposes the active session/message identity
to message actions, so the matching read-aloud button shows its active state and
can stop automatic reading. Completion, cancellation and backgrounding clear it;
playback updates do not invalidate the rendered-reply registration context.

The provider keeps high-frequency transcript subscriptions outside MobileApp;
context identity stays stable across token updates. Disable, navigation and
runtime changes stop speech and clear the queue. Backgrounding stops playback
and releases the screen lock; foregrounding reacquires while still enabled.
`useMessageTTS` shares voice settings, unlocks mobile audio on the menu gesture,
and fences late summaries/playback callbacks after cancellation. Message read-aloud
has one active owner per UI instance, shared by manual and automatic reading across
sessions. A new request stops the previous owner before preparing its text; unmounting
the owning message stops playback, while removing an inactive message cannot cancel
the new owner. Native mobile
uses `YuriScreenAwake`; browsers use Screen Wake Lock and show a localized
warning when unavailable. Native support requires a new iOS/Android binary.

### Reading position, following and recovery

`useMessageTTS` sends a server-backed reply (Volcengine/OpenAI/compatible) as one
whole-text request; paragraph/sentence highlighting must never split synthesis.
Current Volcengine TTS 2.0 direct sessions enable subtitles and forward event 364.
The independently drained subtitle timeline maps session-relative seconds to
source ranges. Only the actual PCM output clock, including pitch, buffering and
starvation, advances highlighting/checkpoints. Receipt of audio or a subtitle is
not playback. Expired subtitles do not rewind the highlight; missing/unsupported
subtitles leave playback intact without fabricated word progress. A whole reply
over the direct transport's 10000-character limit fails explicitly, not by silently
changing synthesis semantics. Browser/local/Say retain their bounded passage queue.

Progress is in-memory, not durable across page reloads. One interrupted checkpoint
can hand automatic reading off to the same session/message's manual action;
runtime changes clear it. Server playback retains only the most recent stream,
with at most 24 MiB of raw PCM and a separately bounded subtitle timeline. Fully
received audio resumes at its stopped sample without another synthesis request.
For a cancelled/broken stream, a cached tail can play to a known subtitle boundary,
then one new request synthesizes the remaining text. Unaligned audio is not used
to guess or skip text; the last known passage can repeat. No provider-session
reconnect, sample-exact network continuation or seamless recovery is promised.
Completion/restart/replacement/runtime switches release or replace the cache;
no credentials, persisted audio, or transcript-wide progress stores are added.
After interruption, activating the message's read-aloud icon opens an anchored
shared popup with Resume and Restart choices. Resume reuses cached audio when
available, otherwise resumes at the last known passage; Restart explicitly
discards that position and reads from the beginning.
Both choices use shared play/restart icons at medium stroke; touch-context rows
have at least 44px hit height while retaining the shared popup material and spacing.
First playback and playback after full completion start directly. Dismissing the
popup does not start audio or consume progress. `useMessageTTS.canResume` checks
the same exact text, identity, provider and content-mode checkpoint as playback
at interaction time, including automatic-to-manual handoff; no transcript-wide
progress subscription is added. Popup selection restores focus without scrolling,
so speech following remains the sole viewport owner across shared UI runtimes.

Transient failures retry twice with 600/1200ms backoff, using the same checkpoint
and cache identity (one remaining-text session on a stream miss, never a normal
paragraph-by-paragraph queue).
Missing terminal events have a rate/length-bounded watchdog; permanent autoplay,
authorization and unsupported errors are not retried. Exhausted recovery reports
failure and retains the checkpoint rather than pretending the reply completed.
User stop, Escape, microphone capture, replacement, unmount and runtime changes
cancel recovery as well as audio. Browser synthesis forwards post-start errors.

`lib/voice/speech-tracking.ts` indexes only the active visible reply's speech DOM
once and paints audible subtitle ranges (fallback providers: actual-start passages)
with `speech-marker.ts`. Only cue transitions notify the tracking consumers;
the 50ms PCM clock stays outside React state. A single
absolute, pointer-inert layer draws rounded, lightly graduated theme-accent
strokes for each visual line, with 0.24em inline and 0.12em block paint padding.
The marker uses 22% theme primary color without changing ordinary text contrast.
Overlapping inline/text rectangles merge so formatted text is not painted twice.
The layer travels with its relative reply owner without scroll listeners; only
the active target has a ResizeObserver for line reflow. It does not wrap or replace
Markdown nodes, affect normal-flow geometry, or change the user's Selection.
CSS Custom Highlights supplies foreground color only; older engines use a
paint-only paragraph foreground marker. The current range's intersecting inline
code nodes temporarily clear their own opaque backgrounds so they cannot mask
the underlying marker strokes; inactive inline code and fenced blocks keep their
normal surfaces. Only the current range's common ancestor is queried on cue
changes, never during resize. Advancing, unmatched ranges, replacement and stop
clear those paint-only attributes without replacing text or changing selection.
Summaries/unmatched source text do not
fabricate a location. Replacement and stop remove paint and observer ownership.
Only the small `TranscriptScrollControls` leaf subscribes to range changes; the history
list subscribes to the stable target, not each passage. Virtualized history retains
the speaking turn as one extra range item with explicit gap spacing so scrolling
away does not unmount its playback owner.

`useChatAutoFollow` remains the scroll owner: speech releases bottom pinning and
requests a visibility adjustment only at passage start or explicit resume, and
only when the passage needs a real, reachable viewport movement. No overflow,
an unmeasured range, a passage inside the reading safe zone or a clamped/subpixel no-op must not write
scroll or release bottom-follow ownership. Movement uses native smooth scrolling
(instant under reduced motion). Desktop and mobile reserve 20% of the scroll
viewport above and below: crossing either safe-zone edge triggers movement before
the passage leaves the screen, landing centered in that viewport. There is no
fixed-pixel cap on these margins. Passages taller than the middle 60% align their
leading readable portion within the safe zone rather than repeatedly chasing an
unreachable full-range fit. Scroll extents still clamp the reachable destination.
Starting/stopping a short reply that needs no reachable adjustment preserves
the bottom pin without a transient navigation button or reveal change. Wheel,
directional touch, navigation keys and scrollbar dragging release speech following
without stopping audio. Following never writes during a held touch. The bottom-right
control above the composer restores it. It shares one right-aligned, horizontal
row with the scroll-to-bottom action, bounded by `.chat-input-column` including
its responsive padding. Both actions reuse the shared `Button` `mobileGlass` /
`mobileIcon` floating-circle material. Local CSS reduces diameter to 1.875rem
(30px) on desktop/expanded mobile and 1.5rem (24px) in compact mobile, scaling the
icons and horizontal gap proportionally without changing the row's anchor.
The following state uses the player's `--voice-active-fill` green background with
fixed-white icons and two 2.4s breathing edge halos (static under reduced motion).
It exposes `aria-pressed`: clicking toggles following off/on without stopping or restarting
audio; manual scrolling also clears the selected state. There is
no restart action or duplicate scroll action in the primary compact/native composer.
Mobile hides the row entirely during composer `tracking` and `snapping`, without
position/size animation or hit targets. At `rest`, current speech and scroll state
determine which actions appear. Expanded mode uses `--yuri-chat-foot-inset`;
compact mode uses the pill's measured top, with the same 8px gap.
Compact width follows the centered 80% pill
and keeps its actions 0.625rem inside the right edge. A leaf ResizeObserver measures
the untransformed pill geometry only when the composer resizes. Its anchor is
the pill's positioning stack, not the motion viewport inside the exiting expanded
layer: controls can first mount mid-transition, and transformed coordinates would
otherwise remain cached after settlement and place the button below the screen.
Regression coverage mounts controls during that transition with the production
nesting and checks the final 8px gap and hit testing, not just layout-box presence.
Visibility and
resting layout use the existing CSS phase/rest attributes, never change transcript
occupancy, and do not rerender the composer.
Native iOS retains the native foot-inset anchor rather than measuring its hidden web pill.
Stops remove highlighting and the speech action without forcing a bottom
jump or hiding the independent bottom action. The same shared UI applies to web,
Electron, VS Code, hosted mobile and Capacitor; no native bridge changes are needed.

Markdown file previews in `MobileFilesSurface` and `FilesView` reuse the same
`ReadAloudButton` (with `VoiceActivityIcon`, Resume/Restart menu, error recovery
toast, and frontmatter-stripped text) and `useSpeechScrollFollow` / `SpeechFollowButton`
against the Markdown preview's `[data-speech-content]` scroll owner, keeping
highlighting, auto-scroll safe zone, and follow-toggle parity with chat replies.
Both Markdown preview display (`stripFrontmatter` on `SimpleMarkdownRenderer` and its
skeleton fallback) and `sanitizeForTTS` strip leading YAML (`---` ... `---` / `...`)
and TOML (`+++` ... `+++`) frontmatter blocks via `@/lib/markdown/frontmatter` while
preserving normal horizontal rules.

## Mobile hold-to-talk

Desktop dictation writes provisional transcripts directly into the existing
composer via `useDictation.onPartialTranscript`. ChatInput captures the starting
document text and replaces its own successive preview, so a final correction
does not append a duplicate transcript. Programmatic edits retain composer reference
handling. If the user changes the preview, subsequent ASR results relinquish
ownership rather than overwrite that edit. Escape stops recognition and clears
preview ownership and highlighting without changing the current input text.
After failure, clicking the desktop microphone discards the failed audio, retains
the current text and starts a fresh capture; it never silently replays the old audio.
Desktop provisional speech uses the existing composer highlight overlay with an
underline only over the appended transcript (excluding the original draft and
separator). Finalization clears the decoration even when the text is unchanged.
The decoration is scoped to the draft identity and exact preview text; switching
drafts or editing the text cannot underline unrelated content.

When dictation is enabled and microphone capture is supported, `ChatInput` mounts
the mobile speech controls. With voice input disabled, no mobile dictation engine
is mounted: normal placeholders, native selection and input behavior are restored.
The legacy dictation toggle listener also requires the enabled/supported gates.
When enabled, it mounts
`HoldToTalkComposer` keyed by DraftKey. The existing expanded card, compact pill,
attachments and footer remain visible and unchanged; only the empty input's
placeholder changes. A short tap focuses the existing textarea. Holding an empty,
unfocused input for 300 ms records. A focused textarea retains native touch,
selection and context-menu behavior, including paste on an empty draft, in both
Chat and Assistant composers. Empty input touch ownership (`touch-action`,
selection/callout suppression) applies only while the textarea is unfocused,
including the compact placeholder. Toolbar controls are excluded. The empty
state attribute and focus selectors scope CSS so focused or nonempty inputs regain
native behavior. The 300 ms timer rechecks focus/emptiness/editability before starting capture, including paste or
keyboard input during the pending hold.
An explicit non-passive `touchstart` listener prevents native touch selection on
eligible empty input surfaces; a confirmed hold blurs the textarea to dismiss its
native caret. Short taps still focus it, and nonempty drafts keep native editing.
Horizontal displacement of 64 CSS pixels
selects cancel (left) or send (right); entering the bottom targets selects the
half under the finger regardless of displacement. Release in the center focuses the
existing textarea for editing without sending. Release on the right sends the final text
through the same primary send action as the Send button, preserving queue admission,
establishing-session follow-ups and submission-flight guards. Both releases hide the
gesture targets and keep the overlay in B2 loading until microphone teardown and
recognition finalization complete. Background blur cannot cancel this finalization.
Edit release restores textarea focus after loading ends. The last partial text is
staged in the composer and replaced by the final text; user edits take precedence
over late results and suppress automatic sending. Processing stays in the composer
hint, with no post-release cancel action. Late errors use a toast and retain the
staged text; completion dismisses the loading overlay. Returning
to the center outside the targets restores edit. Pointer interruption/backgrounding cancels; leaving the draft fences
late recognition results. Nonempty inputs retain native text selection/editing;
disabled and read-only inputs cannot start capture.

The recording leaf portals a pointer-transparent overlay to the document body,
outside composer transforms, with a scrim covering the bottom as well. The original top gradient, six volume-responsive
animated lights and safe-area-positioned underlined captions remain intact.
The bottom gesture stage scales with viewport width (400×226 SVG plus safe area).
Cancel and edit occupy mirrored halves as concentric annular segments with rounded
inner ends and a center gap. Their 600/524 radii and the lower surface's 500 radius
share the same (200, 620) center; one SVG preserves that geometry at every width.
The muted translucent fills and light labels sit above an opaque curved holding
surface; the underlying composer must not show through that lower surface.
There is no command action. Active targets increase their background opacity
from 12% to 40% for a brighter highlight; text opacity and scale stay unchanged.
The original input placeholder also shows release-to-send, cancel,
edit, or processing. The underlying input surface becomes transparent during the
gesture without changing layout or pointer capture. Only these low-frequency transitions reach
ChatInput; captions and volume remain leaf-owned. Partial ASR
text is underlined until finalization (the current transport supplies provisional
full text, not per-word stability). Reduced-motion preferences disable animation.
While holding, errors replace the listening caption
with red alert text and make the entire overlay dismissible by a tap. Releasing
an ongoing hold after an error cancels instead of confirming; idle startup errors
are discarded as well as failed recordings. The holding finger stays tracked
within a global pointer lifecycle after starting on the original composer.
Move/up/cancel listeners run on window capture and filter by the initiating
pointer ID. Leaving the textarea or losing element pointer capture does not
cancel; actual pointercancel, backgrounding, or draft disposal does. The gesture
does not depend on textarea pointer capture surviving layout/keyboard changes.
The hold-to-talk leaf renders no additional idle chrome. With ASR enabled and
capture supported, both compact and expanded mobile footers also expose a
microphone button. Both control one `DesktopDictationButton` leaf in mobile
interaction mode: provisional text is inserted and underlined inline using the
same preview ownership as desktop, without a recording overlay. Only another
microphone click finalizes; touching elsewhere, scrolling, button/window blur,
visibility changes and keyboard shortcuts do not finalize or cancel mobile capture.
Its active lifecycle disables hold-to-talk so the two entry points cannot capture
simultaneously. The click-to-record leaf is keyed by DraftKey and uses stable props
at its memo boundary. Draft/runtime disposal still releases capture and fences late
results; capture errors retain their existing recovery behavior.

Captions and volume updates are owned by the leaf, not ChatInput or a
global store. ASR-enabled mobile uses the web input surface, including Capacitor
iOS; the native composer overlay is disabled while this feature is enabled.
Volcengine uses live streaming captions; other providers retain their existing
partial-result cadence. See `packages/web/server/lib/dictation/DOCUMENTATION.md`.

Composer horizontal session-switch gestures and their preview/transition UI have
been removed. The transcript's session-list gesture still excludes the complete
`.yuri-mobile-composer` so it cannot compete with dictation or text editing.

## Markdown math delimiters

Markstream's `customMarkdownIt` adapter replaces its permissive inline math rule with the shared `markdownMath.matchDollarMath` pairing used by the legacy renderer. Dollar currency in prose must remain literal in both streaming and completed messages. Explicit `$...$`, `$$...$$`, and `\(...\)` inline formulas remain supported; incomplete inline formulas stay literal until their closing delimiter arrives. Block math remains owned by Markstream's block rules. Code spans and escaped dollar signs follow the normal Markdown tokenizer. An inline candidate never crosses an inline code span (a currency amount must not pair with the `$` of a `` `${template}` `` inside backticks), and a candidate whose body contains CJK characters or CJK/fullwidth punctuation is prose, not TeX — Chinese amounts are often glued to surrounding text without spaces. Digit-leading candidates with spaces or quotes in the body are likewise prose even when they contain `/` or `+`; spaceless digit-leading formulas (`$2\pi$`, `$1+x$`) still pair. Coverage: `MarkstreamRenderer.codeblock.regression.test.tsx` and `markdown/markdownMath.test.ts`.

## Mermaid diagrams

`markdown/mermaidRender.ts` owns synchronous Pele SVG rendering for both Markdown paths, tool previews and fullscreen diagrams across all runtimes. There is no ASCII mode or renderer selector. UI-store v14 drops the obsolete `mermaidRenderingMode`; host/client settings sanitizers ignore old values.

The renderer retains a 100-entry / 8 MiB LRU keyed by resolved theme colors, local date (Gantt today markers), and source. It sanitizes Pele output, disables diagram links and external images, and embeds theme variables on the SVG so downloads retain their colors. Pele's source/output/edge limits remain enabled. Invalid or incomplete source stays visible as escaped source and is retried when the source changes.

Use `render()`, not `mount()`: `mermaidViewer.ts` remains the sole pan/zoom/resize owner. Layout is independent of container width and automatic direction switching is disabled, keeping cache geometry stable across inline/fullscreen and mobile views. `decorate.ts` scopes accessibility IDs per displayed instance, while the original SVG is retained for unzoomed downloads. Coverage: `mermaidRender.test.ts`, `mermaidViewer.test.ts`, and `useUIStore.mermaidMigration.test.ts`.

`ToolOutputDialog` uses `MediaPreviewOverlay` for both images and Mermaid: one portal, focus boundary, close control, mobile Back route and shared-element transition lifecycle. Mobile previews fill the viewport with an opaque black canvas; desktop previews fit within 80% viewport width / 95% height, with a 70%-opaque black backdrop for images and 90% for Mermaid. The existing image and Mermaid viewers retain their own pan/zoom. Mermaid previews pass the selected dark theme (default dark fallback) through `SimpleMarkdownRenderer.mermaidTheme` to Pele, including node, edge, text and accent colors. Inline diagrams retain the page theme; exported preview SVGs carry the preview's dark colors.

Activation passes the actual clicked DOM element as ephemeral `ToolPopupContent.previewSource` (never persisted). `mediaPreviewTransition` hands a unique snapshot name from that source to the preview and back using the browser View Transitions API, with a 280ms transition and cleanup on interruption/unmount. Missing/offscreen sources, unsupported browsers and a changed gallery image fall back to a 150ms fade; reduced-motion skips animation. The preview never scans the transcript for a matching URL. Mobile system/gesture/history Back dismisses the preview before the underlying page; image pointer-dismissal guards never block explicit Back. Coverage: `ToolOutputDialog.preview.test.tsx`, `mediaPreviewTransition.test.ts`.

Opening and closing must not restyle or re-render unrelated app regions. The preview portal is appended to `body`, so large hidden subtrees (the file-type icon sprite, ~6k nodes) are mounted before `#root` instead of last; as the portal's previous sibling they were restyled on every mount/unmount (~30ms desktop, worse on phones). The app-root `useRouter` keeps its route state when an overlay's history entry pops without a path change, so closing does not re-render `MobileApp`/`App`. `mediaPreviewTransition.css` is imported by `index.css`, not by the lazy preview chunk: injecting a stylesheet on the first open forced a whole-document style recalc (~90ms with a long transcript). Coverage: `lib/fileTypeIcons.test.ts`, `hooks/useRouter.test.ts`, `mediaPreviewTransition.test.ts`.

`index.css` eagerly imports `markstreamTheme.css` alongside KaTeX, so renderer JavaScript can remain lazy without late stylesheet injection restyling the transcript. Web/desktop and mobile entries do not preload Markdown JavaScript. Mini Chat and VS Code still call `preloadMarkdownRenderer()`, which loads only the selected renderer; actual `SimpleMarkdownRenderer` demand can independently load the legacy renderer.

Both preview kinds keep the canvas edge-to-edge and toolbar spacing fixed. Only the mobile close button respects the top and right safe-area insets, with its normal spacing added inside the safe area.

## Composer closed-picker work

Project and branch picker catalogs are rendered by leaf components inside the existing popup/sheet presence boundary (`DraftProjectItems`, `BranchList`, `WorktreeItems`). Composer typing must not filter or construct closed project/branch rows in the parent render: hiding a portal does not defer evaluation of inline JSX array maps. The popup remains mounted through its normal exit lifecycle, so list content survives closing animations without an extra presence flag or cache. `composerClosedPickers.test.tsx` covers repeated closed renders, first opening, selection and closing again with 300-entry catalogs on desktop and mobile presentations.

ChatInput reserves the initially measured input/chrome height plus the current Changes / TODO / queue accessory height. Only the accessory region is observed for subsequent occupancy changes. Typing, wrapping, height-handle dragging and spring settling never update the root reservation; publishing inherited root inset variables on those frames would restyle the entire transcript. The base measurement resets when the web occupancy publisher is disabled or unmounted.

## Composer pointer focus boundary

`composerFocus.preventComposerActionPointerFocus` owns the mobile form's capture policy. Toolbar actions inside the actual composer DOM prevent default focus and mark the composer gesture; the textarea and attachment controls retain their existing exceptions. React portal events still traverse the parent form, so the handler must check `currentTarget.contains(target)` before applying this policy. Model/agent pickers and other portaled dialogs own their inputs independently: do not cancel their pointerdown or compensate with manual pointerup focus. `MobileWindowMotion.focus.test.tsx` exercises this production handler with the real portaled picker, including toolbar prevention and search permission.

## Clipboard images

ChatInput prioritizes image bytes from clipboard files/items over accompanying file paths (including clipboard-manager and Electron native paths). Path-only plain text accompanying an image is omitted; accompanying prose is retained. Files take precedence over item representations, with a single preferred PNG/WebP/JPEG/GIF item when macOS exposes format twins. Without image bytes, existing file-reference paste behavior applies; no local path is fetched from a potentially remote runtime. Coverage: `ChatInput.paste.test.ts` executes the production paste callback with controlled clipboard payloads.

## Prompt navigator

`MessageListEntry` owns the Markdown hydration provider inside its existing memo
boundary. Both history renderers pass the primitive `hydrateMarkdown` prop;
virtual-range/scroll updates with unchanged entry props execute neither the row
nor its provider. Hydration-window policy still owns placeholder release, and a
boolean change reaches the existing mounted content without replacing row DOM.
`MessageList.hydrationBoundary.test.tsx` covers 50 unchanged parent updates,
placeholder release, DOM continuity and fresh callbacks; restoring the outer
provider placement fails the render-count guard.

On direct-connected PC surfaces with fewer than 12 authored-user turns loaded, `useDesktopHistoryWarmup` requests one 50-message history page after content readiness and 800ms of unchanged messages, scroll height and position. Relay disables this idle warmup on every surface; the callback rechecks the transport before requesting a page, including transport changes without a render. Explicit history loading and correctness recovery remain available. The enlarged page commits together rather than cascading small pages. The 50-message cap bounds tool-heavy sessions; it does not guarantee 12 turns when a turn contains many messages. Mobile, inactive/hidden views, initial hydration, working sessions and concurrent history loads do not warm. A failed or short page does not automatically retry during that visit; explicit pagination remains available. Existing timeline prepend compensation owns the viewport; warmup does not release follow, show a loading indicator or toast. Only eligible views sample geometry, at 200ms intervals; starting the single request stops sampling.

`StaticHistoryList` retains the same root/row-parent structure when history crosses the virtualization threshold. It seeds the first virtual range with the mounted viewport dimensions and the keyed reading position shifted by the prepend, so there is no empty-range commit that destroys visible rows. Already painted Markdown stays hydrated. The repository prepend retains unchanged message/part references; the real-browser `desktop-warmup` fixture asserts the existing message and Markdown nodes survive a 50-message background prepend with subpixel reading-offset preservation.

After an Activity-hidden history becomes visible, `StaticHistoryList` reattaches the virtualizer in a passive effect after parent refs settle, adopting the current DOM scroll offset and notifying the rendered range while retaining measured row sizes.

Normal-flow history does not measure every row on every commit just to prepare
that seed. On virtualization activation, it reads the still-mounted old rows
before the virtualized commit changes their geometry; only newly prepended rows
use estimates. This includes late image/font/width changes since the previous
commit. Restored measurement snapshots take precedence, and the active
virtualizer retains measurement ownership afterwards. The production-boundary
`MessageList.measurementSeed.test.tsx` guards 50 normal-flow commits with zero
seed reads, one read per old row at activation, fractional sizes, reactivation,
and snapshot restore.

PC history enables virtualization at 12 render entries; mobile retains its five-entry threshold. Both the list and controller-facing virtualization flag use the same surface policy. A bottom-pinned background prepend calls `goToBottom` with `reveal: false`: position compensation must never re-arm a whole-transcript visibility gate. As a validation trial on current TanStack/Legend versions, both list implementations now disable the legacy Markdown pin-reveal gate entirely, including cold open and explicit jump-to-latest. Its helper remains for comparison, but no production list enables it. Per-row Markdown hydration, measured sizes and scroll anchoring remain active. Browser warmup regressions cover pinned short history below the PC threshold, pinned history crossing it, and a released reading viewport; they observe visibility mutations as well as DOM identity and scroll offsets.

Desktop prepends wait for 800ms without wheel/scroll input before adopting the
fetched page. Request-owned viewport snapshots survive this display hold: the
ordinary 250ms render timeout must not retire them or classify a fetched but
undisplayed page as collapsed history needing another request. The existing
50ms adoption check refreshes anchor/top/height from the user's current position
immediately before adoption, retaining the snapshot's request identity. The
compensated display commit precedes cleanup. This also covers an initially empty
history region with the reading row entirely in the live tail when the first
prepend crosses the virtualization threshold; the request's whole-viewport
anchor owns that transition without adding another scroll writer.

Desktop and mobile render waits have a 10-second ceiling. If continuous input
still holds the fetched page at that deadline, pagination stops and retains one
deferred completion until actual adoption; the request-owned loading indicator,
re-entry guard and viewport snapshot remain active. The ceiling does not force
insertion underneath the reader or certify display readiness. Scope changes
discard the old snapshot/deferred completion and resolve old render waiters.
Mobile retains its gesture policy, but both normal-flow and virtualized prepends
now stage at the controller so the request cannot finish ahead of list adoption. The
controller boundary test verifies one request through the hold, current-user
anchor recapture and post-adoption cleanup; `desktop-short` exercises real
normal-flow → virtualized geometry.

The left-side prompt navigation rail is enabled by default; saved enable/disable preferences remain authoritative. It appears for supported desktop chat surfaces with at least two turns, without automatically opening the hover/keyboard preview. Mobile and VS Code retain their existing exclusion. Remote chat also excludes mobile before passing the preference to the shared viewport; enabling the desktop preference must not mount a rail in a phone conversation.

Shared `MessageReferenceChip` text and icon slots inherit the surrounding font size and line height. Image/attachment references do not have their own chip height or line-height reset; the same rule applies in transcript messages, queued previews and navigator previews. The painted icon remains 1em and does not define the text line box.

The left-side rail highlights every prompt whose turn or message intersects the chat viewport, including a turn where only its assistant reply remains visible. `useVisiblePromptTurns` observes mounted transcript nodes with the chat scroller as its intersection root; virtual row additions, removals, and identity changes update registrations. Stable message ownership avoids reconnecting observers on text deltas, and unchanged visible sets retain their reference. Keyboard navigation's single active turn does not determine viewport highlighting.

Hover/focus shows one shadow-free, theme-token conversation preview beside the corresponding tick: a single-line user question and up to four lines of assistant text. The question reuses `UserTextPart` in preview mode, including shared reference chips and Markdown; the reply reuses `SimpleMarkdownRenderer`. Rich renderers mount only for the highlighted prompt, not every tick. Reference-stripped, truncated text remains the tick's accessible label, not the preview source. Preview mode omits transcript search markers, message expansion and interactive chip wrappers. Preview clicks, including Markdown links, select the turn rather than navigating away; file-reference probing is disabled. Replies follow message order and explicit parent ownership when provided; tool and reasoning parts are excluded. The rail retains click/keyboard navigation and wheel scrubbing without rendering a prompt list. Coverage: `components/PromptNavigatorRail.test.tsx` and `hooks/useKeyboardShortcuts.escape.test.tsx`.

## Markdown file-link navigation

Primary HTTP(S) link clicks open the context Browser panel on desktop and hand off to the browser on mobile surfaces. Both Markdown renderers use this routing. Android uses the existing `YuriExternalBrowser` native bridge; hosted H5 and iOS retain their window browser handoff.

Both renderers suppress document navigation for local-path anchors, including extensionless directories, root and parent paths. Directory links remain inert instead of navigating the application to a filesystem path and reloading it. Navigation suppression does not depend on successful file probing or file-name extension detection.

Markstream's delegated primary-click handler prevents document navigation for file-path anchors even before existence probing has annotated them, when probing fails, or while file references are disabled during streaming. Explicit file anchors use the shared file opener even if a background probe failed; disabled references remain inert. Mobile consumes file-open requests in its preview surface, and image links use the shared image preview. File probes carry the session directory, cache by runtime/directory/path, and reject failures without caching them as missing files. HTTP(S) links follow the runtime routing above. Coverage: `markstream/markstreamInteractions.test.ts`, `markstream/markstreamFileReferences.test.tsx`, and `fileReferenceActions.test.ts`.

Both Markdown renderers resolve anchor hrefs as URL-encoded references for probing
and opening. Decode the path once after extracting line fragments; escaped `#` and
`;` belong to the filename. `file:` URLs already decode in the parser. Raw filesystem
references (including inline code and Changes paths) remain literal, and malformed
percent escapes in ordinary hrefs remain literal rather than throwing. Annotated
Markstream wrappers retain their descendant anchor as the href source.

Markstream links disable the library's global hover tooltip. Desktop uses the shared component-owned Tooltip so unmount removes its portal; mobile omits hover popups to avoid touch-generated mouse events leaving a detached bubble after navigation.

`openFileReference` opens local references in the internal file surface by default,
including binary-classified plugin files, archives and `.app` bundles. Opening the
surface does not depend on renderer support or a system application's ability to
open the path; the file surface owns preview selection and unsupported-file feedback.
System-app opening belongs to explicit external-open actions, never the default
reference click. Explicit `preferRuntimeEditor` still routes non-HTML files to the
provided editor; HTML preview and the shared image popup keep their existing routing.
The binary argument remains accepted for callers but does not choose an opener.

## Revert failure feedback

The primary session store reports every revert failure with a localized toast and the original diagnostic; a confirmed missing-message recovery only claims the conversation was refreshed after successful reconciliation. `ChatMessage` consumes the rejected promise and releases its pending action in `finally`. Hosted-surface callbacks report failures at that boundary. Busy errors retain their specific copy.

## Received-content continuity

Text containing only whitespace and zero-width formatting placeholders (including DeepSeek's U+200B) is not visible body content. `partUtils.hasVisibleText` is shared by display filtering, Activity projection and final-body confirmation, so these parts neither paint blank paragraphs nor divide consecutive process tools. Visible text retains its original formatting characters; source records are never rewritten.

OpenCode message order and each message's `content[]` / normalized `parts[]` order are the only display order. Sorted mode consolidates adjacent items; it never sorts by timestamp, id, kind, finish or a preferred summary. `projectTurnActivity` walks that sequence once, retaining intermediate text, reasoning and tools in an ordered Activity prefix. Only the trailing model text of the last assistant without continuation tools is left inline after the prefix; earlier text is not concatenated into the final answer. The snapshot, classic live tail and Legend live tail all consume this same partition, with no separate live-reveal filter.

Checkpoints and visible synthetic notices break assistant runs. Hidden native instruction records do not: their user-bubble visibility is checked before ending the segment, matching OpenCode's graphical timeline policy for hidden notices. Each display-adjacent run retains its first-painted assistant Activity anchor as older siblings arrive; nothing crosses a visible notice. Live repository overlays replace assistants by identity in the complete `turn.messages` sequence, preserving every intervening record. Terminal-stop detection owns completion chrome, never content order.

Parentless native V2 assistants belong to the preceding user in that same sequence, resolved in one forward pass. Equal or non-monotonic creation clocks must not move pre-checkpoint replies under a later user while leaving the checkpoint behind. Explicit legacy `parentID` still owns attachment; parentless assistants before the first loaded user form a partial turn with no fabricated user message. Authority reconciliation and page rebuilding preserve/repair checkpoint placement before this projection (see sync documentation).

MessageList distinguishes automatic live expansion from explicit user choices in its session-scoped disclosure state. Automatic expansion survives step gaps, errors and missing final content. Once the turn is normally completed with a confirmed final body and is no longer processing, it follows the configured disclosure default again. Explicit user choices retain precedence. The final answer remains outside the folded process. ProgressiveGroup retains the same row parent when its header appears. Cold historical turns use the configured initial disclosure state.

`MessageList.contentRetention.test.tsx` mounts the real list, providers and Markdown renderer across sibling arrival, completion, delayed streaming status, live repository overlay, next-turn handoff and explicit collapse. It also asserts intermediate-text/tool/final order, native text/reasoning/tool sequences with reversed timestamps and IDs, checkpoint boundaries during live overlays, and separation of process text from the final answer. The runtime mounts before the list so the test subscribes to its real bound Query repository. `session-inbox-transcript.test.ts` covers consumed-input handoff at the real normalized event → Query repository boundary.

ChatInput uses one mode-aware placeholder for desktop, mobile expanded/compact surfaces, and the native iOS composer. Desktop chat mode keeps the full reference, command, and Shell hints. Mobile chat mode uses the short enter-message placeholder so it stays on one line. Shell mode and the no-session prompt are unchanged on every surface.

## Mobile history gesture budget

PC upward-scroll and explicit load-earlier requests use a 50-message native page. Mounted mobile layouts and dedicated mobile apps omit the override and retain the default 20-message page. First paint keeps its existing budget.

Mobile near-top pagination requires explicit upward user intent. Each touch gesture authorizes at most one page, consumed synchronously before starting the mutation. A gesture starting outside the threshold can spend that authorization when upward scrolling (including momentum) enters it. Plain scroll events, prepend/anchor compensation, request completion, and repeated touchmove intent cannot re-arm a spent gesture. A new touchstart resets the budget; a touch starting while loading is consumed rather than queued. Session/directory/runtime changes clear authorization. Desktop also requires upward intent before a near-top scroll can load; it consumes that intent on load and clears unused intent on downward scrolling or scope change.

Scroll-triggered mobile mutations set `singlePage`: even collapsed or system-only pages with an advancing cursor stop after one fetch, and stationary pages do not invoke the internal retry loop. The multi-page interaction behavior described below remains for desktop and explicit navigation. Failure preserves existing history and error feedback; a later gesture can retry after the existing cooldown. Regression coverage in `useChatTimelineController.mobileHistoryBoundary.test.tsx` asserts operation counts after successful prepends, repeated scroll/touch intent, collapsed cursor-only pages, stationary pages, and failures.

## iOS history read-position restoration

The timeline controller binds touch tracking when the actual scroll element mounts, including after the initial loading branch. It resets tracking only when the element or history scope changes; ordinary rerenders must preserve an in-progress first gesture. `useChatTimelineController.mobileHistoryBoundary.test.tsx` covers delayed scroller mounting and rerendering with the finger held.

`MessageList.restoreViewportAnchor` routes absolute restores through the active TanStack virtualizer's `scrollToOffset`. It must not write `scrollTop` directly for a virtualized transcript: iOS core may still hold deferred touch/momentum compensation, which an absolute virtualizer command invalidates. A direct DOM restore followed by the deferred delta compensates the prepend twice, clamps to the bottom, and re-enables auto-follow. Non-virtual lists retain direct DOM restoration.

Mobile prepend rendering waits for the existing quiet window even near the top: neither the pagination threshold nor a hold timeout may insert history under an active finger or momentum scroll. Fetching still starts immediately; the displayed history snapshot adopts the fetched rows once scrolling settles. The same staging applies before crossing the tiny-history virtualization threshold, so enabling the virtualizer cannot blank or resize the old snapshot early. Adoption captures the current reading anchor, rather than reusing the request-start position after the reader has moved. Parent restoration skips a virtualizer that still displays the old row count. Late row measurement restores use the virtualizer's absolute-scroll API as well.

Non-virtual mobile momentum compensation preserves both inline overflow axes when temporarily setting `overflow: hidden`. Restoring only the shorthand would erase an existing `overflow-y: auto`, remove scrolling and reset the reading position to the top. Partial-turn browser coverage includes this small-history path.

That compensation is a single synchronous transaction, not a multi-frame position lock. The old 20-frame watchdog and its generation/cancellation state are removed: after adoption, later scroll movement belongs to the reader or the active viewport owner. Touch-deferred partial-turn compensation still shares the container's gesture state; it does not create another scroll watcher. The no-reclaim regression verifies that subsequent movement without a fresh touchstart is not overwritten. The request snapshot and relative height baseline remain distinct: the former expires when the reader moves, while the latter must survive to measure actual prepend growth. The DOM keeper covers nested hydration outside message commits and is disabled for virtualized history and suspended during mobile gestures.

`ChatHistoryScroll.chrome.test.ts` mounts the real MessageList, pagination controller, auto-follow Hook, providers, and production CSS with controlled history pages. It asserts that touch-triggered loading leaves the reading message in the viewport rather than at the live edge. Run `IOS_HISTORY_SIM=1 bunx vitest run --project @yuriai/ui packages/ui/src/components/chat/ChatHistoryScroll.chrome.test.ts` with one booted simulator and serve-sim running to additionally drive native touches in an isolated iOS WKWebView fixture app. The test builds/installs/removes that app without replacing the installed Yuri app. Set `YURI_TEST_EVIDENCE_DIR` to retain before/after screenshots and sampled positions. Chrome emulation alone does not exercise WebKit's deferred compensation.

The native cases cover ordinary release, delayed body sizes, continued dragging, and crossing the virtualization threshold. Held-finger cases assert displacement both before release and after settlement, and verify the fetched rows really increase the rendered scroll range. ResizeObserver deferred-delivery notifications are counted separately from uncaught script errors.

Session-entry pin grace applies only to inherited opening events. A new directional touch gesture (with a touchstart observed after entry), upward wheel, or navigation key immediately releases auto-follow and cancels the pending core command, even within 450ms. Entry clears old touch tracking and seeds scroll direction from the current DOM position, never the persisted reading offset. Late `restoreSnapshot` retries for the same released viewport cannot restore following. A genuine scroll-away also ends entry-stick. `fast-entry` in the browser/native fixture starts at the live edge without pre-releasing follow, flings upward into pagination, and verifies both released ownership and actual adoption of fetched history after native momentum settles; it does not assume a fling ends in a fixed 2.5 seconds.

`fast-entry-desktop-wheel` and `fast-entry-desktop-key` run the same production fixture with a desktop viewport and mouse/keyboard input. They assert that wheel/PageUp releases entry follow, crosses the pagination threshold, and stays away from the live edge after older history commits. Native Android WebView and the VS Code extension host require separate runtime validation; mobile Chromium emulation does not stand in for those shells.

After history preservation releases follow, layout-only downward scroll events and temporarily non-scrollable measurement frames must preserve that released state. Resuming at the bottom requires downward wheel/touch/navigation-key/overlay-scrollbar intent or an explicit go-to-bottom command. Downward intent survives intermediate momentum events but expires at scrollend, upward release, history preservation, or viewport replacement. Nested scrollers and editable key targets do not authorize transcript following. The Hook regression covers late anchor correction and short measurement frames followed by content growth; browser fixtures also cover compact pages, sorted user/assistant turns, and body resize after the fetch has resolved.

Non-virtual desktop prepend restoration hands its committed position to the existing hydration anchor keeper synchronously. A scroll event reporting that same position must not rebase the reading anchor: Markdown can shrink above it before the event arrives. Real scroll-position changes still rebase, so subsequent user scrolling wins. `historyViewportAnchorKeeper.test.ts` covers this delayed read-back ordering.

Small, non-virtual transcripts also stage mobile prepends in the timeline controller until touch/momentum is quiet. This includes a partial assistant turn enriched in the live tail, which does not pass through StaticHistoryList's staging. The committed message snapshot is retained without an extra render for ordinary streaming updates. The existing quiet-window check samples the still-displayed DOM immediately before allowing adoption, refreshing both the relative height baseline and any armed snapshot. A fetch-time height is stale when nested Markdown shrinks or grows during the hold; that earlier resize must not be counted again as prepend growth. The native `mobile-partial-turn` case covers held-finger continuity and final reading position; the controller regression covers pre-adoption shrink and growth without a transcript update.

An explicit history fetch seeds the relative prepend baseline alongside its absolute viewport snapshot. If fast scrolling invalidates that snapshot and the response arrives after momentum settles, the relative path still subtracts the measured pre-fetch height. An unknown baseline is `null`, never zero: adding hidden records can change the oldest message without adding any pixels, and must not treat the whole document as growth or clamp the reader to the bottom. Controller regression fixtures keep `goToBottom` stable like the production `useEvent` callback, so unrelated loading-state renders cannot accidentally refresh the baseline and hide this race.

The non-virtual hydration anchor keeper shares the controller's mobile touch/momentum quiet-window predicate. During an active gesture it performs no anchor layout reads or corrective writes from scroll/mutation callbacks. The first idle observation rebases to the user's current position rather than applying accumulated drift; later idle hydration retains ordinary anchor preservation. This prevents a second scroll writer and forced layout reads from interrupting native dragging. Keeper and controller tests cover both held-gesture suppression and idle recovery.

Transcript panels (Reasoning and Tool expanded content) open with layout first, motion second. The panel commits its final height in one frame, so the virtualizer measures the row once and the existing above-fold compensation applies once; `message/parts/panelReveal.ts` then animates only `clip-path` and `opacity` as a Web Animation, which leaves no inline style behind. Per-frame `height` animation is not allowed here: it re-measures the row every frame. Collapse commits its final layout at once with no animation. A panel that mounts already open (virtualizer recycle, history load) stays static. After a user expand, the part asks the scroll owner with `onContentChange('reveal', { revealElement })`; `useChatAutoFollow.revealElement` waits two frames for the measured extent, then writes at most one native smooth `scrollTo` (instant under reduced motion) that shows the panel's bottom edge with a 16px margin and never moves its header above the top margin. A bottom-following reader needs no reveal write: the bottom chase below follows the growth. Held touches write nothing, and a wheel/touch gesture interrupts the native movement.

**Bottom chase.** Passive following no longer pins to the bottom in the frame the content grows. Growth (streaming text, expanded panels, late measurement) leaves the viewport behind and `useChatAutoFollow` runs a single rAF loop that re-reads the gap every frame and closes `1 - e^(-dt/90ms)` of it (minimum 1px), so a far gap moves fast, the tail settles softly and further growth just moves the target. The loop is the only writer: it writes through the controller's `scrollToOffset` (virtualizer) when present, else `scrollTop`; `chasingRef` makes the scroll handler treat its events as its own so they never release follow, and any upward/user gesture, held touch, scrollbar drag, keyboard freeze, history preservation or `released` state stops it on the next frame. Content-growth callers chase (`handleContentResize` with an unchanged viewport height, `notifyContentChange`, chunk kicks, scroll-event re-pins). The send re-pin (`scrollToBottomOnSend`) and the work-start re-pin are forced but also chase: they re-arm following, even from a released viewport, and ease over the height the new user row and pending reply added instead of jumping in one frame. Other forced jumps (go-to-bottom, entry-stick, session restore) and viewport resizes (keyboard, composer) stay instant and cancel a running chase. Reduced motion pins immediately. `useChatAutoFollow.chase.test.ts` guards easing, farther-is-faster, retargeting, user interruption and reduced motion. `useChatAutoFollow.reveal.test.ts` and `ReasoningPart.reveal.test.tsx` guard the contract; measure changes with a per-frame header-position recorder (no frame where the header moves back toward its start).

## Message header identity recovery

Turn and ungrouped message headers subscribe to the resolved per-session model
selection value, not only the stable store getter. Late selection hydration
therefore fills an unknown header without remounting or waiting for a message
update. Existing message/user identity precedence and composer fallback scope
remain unchanged. Selectors read only the relevant session/agent selection;
unrelated session updates do not invalidate the header.

## Cached transcript first paint

The session loading, load-error, empty and transcript branches share stable `composer-foot` and `composer-input` keys. History arrival and insertion of warning/scroll controls must retain the same mounted textarea, focus, selection and in-progress input rather than restore a draft into a newly mounted field. `ChatContainer.composerContinuity.test.tsx` executes the production render branches through these transitions for desktop, expanded desktop and mobile layouts.

`ChatContainer` passes current-scope transcript records into `resolveChatSessionTranscriptGate`. A cached visible user body, assistant text, or tool row paints immediately on re-entry even if another message is missing parts or a background pull fails. Metadata-only rows still use the cold skeleton. Repository completeness continues to drive background filling; it is not a whole-conversation visibility gate. No rows from a different session are used as placeholders.

Row visibility is enforced independently of that first-paint gate: `ChatMessage` hides empty, non-active assistant rows even when upstream completion metadata is absent. Such historical metadata shells must not render standalone model headings after a cached body or a previously painted viewport opens the gate. Grouped empty streaming rows also stay hidden: the turn owns execution feedback, so a new step must not insert a body skeleton or blank spacing beside existing activity. Ungrouped active streaming shells, errors and turn activity owners keep their presentation, and arriving parts reveal the same record without inventing completion or deleting history. An ungrouped trailing row belongs only to the tail, never simultaneously to history. Rendered regression coverage includes parentless V2 shells, partial/full body recovery, the active empty tail, empty failures and desktop/mobile live/sorted modes.

Assistant row visibility uses filtered display parts: empty/whitespace reasoning, hidden system reminders and non-body metadata do not establish visible content. Native compaction cards retain their independent presentation. Only an ungrouped active empty assistant shows a localized loading skeleton until content arrives; settled empty rows disappear on the data update without requiring a scroll/remount. This is presentation only and does not mark missing history content as fully loaded.

Sorted body folding requires a `TurnGroupingContext`. A partial V2 window can have assistant records before their authored user row is loaded; the partial turn uses the same Activity owner and configured disclosure as a complete turn from its first content paint. Final text stays outside Activity. `TurnRecord.userMessage` / `userMessageId` are absent until loaded; duration and user actions must not invent that missing boundary. Metadata-only partial turns stay hidden, except an explicitly active empty assistant retains its loading presentation.

Prepending older siblings or the real user retains the mounted turn identity and existing Activity segment anchors through the previous projection. The user identity remains separately indexed for navigation. Visible checkpoints/notices still divide Activity segments in source order. A shared projection cache cannot replace a mounted view's own anchor history. This preserves explicit disclosure choices and the existing answer DOM rather than switching from standalone messages into a new turn tree. No additional network requests are needed for correct folding; failed or incomplete history loads keep the readable partial turn. `MessageList.contentRetention.test.tsx` covers multi-page enrichment, explicit expansion, answer/Activity node retention and checkpoint order; `ChatHistoryScroll.chrome.test.ts` covers reading-position continuity with production CSS.

## OpenCode response status presentation

Settled assistant footers include `BackgroundActivityHint` after elapsed duration and before the absolute timestamp, inside the shared metadata gap group without its own margin or padding, on both desktop and mobile. Each footer derives task ownership from **that turn's** tool records via `collectBackgroundWorkScope`, then intersects those identities with the shared live session/shell inventory. It never displays a session-wide total: unrelated turns remain empty even while the session is working. The turn's direct shell IDs and dispatched child-session subtrees are deduplicated; one live subagent plus one live shell displays two tasks. The parent's own execution is excluded. Older turns may retain a hint for their live subagents, but shell counts use the shared latest-authored-user-round filter; `isLatestTurn` is not task ownership authority. Historical `status: running` metadata supplies identity only, never proof of live work. Missing identities and zero live matches hide the hint; turns without work IDs mount no live subscription. Mini-chat surfaces omit it. The final assistant's memo comparison observes background identities from preceding steps in the same turn, so late tool metadata updates the right footer without treating every token change as relevant. This leaf adds no polling or transcript scans. Neither timeline nor classic layouts mount a separate expandable background-task list below the turn; tool details remain in the original Activity rows. `MessageBody.shell.test.tsx`, `BackgroundActivityHint.test.tsx`, and `renderCompare.test.ts` cover unrelated/latest turns, older owning turns, mixed counts, same-total identity replacement, and late preceding-step identity.

Native retry events now supply absolute-millisecond deadlines, attempt and reason to `WorkingPlaceholder`. Its leaf countdown uses existing translated retry copy, displays attempt 1 as well, and does not infer seconds/relative delays from numeric magnitude. Expiry changes presentation only; authoritative execution state owns clearing and queue release. `WorkingPlaceholder.retry.test.tsx` mounts the row with a controlled clock through the real normalizer/reducer.

Composer Stop follows the displayed session activity; a pending HTTP reply never forces the button to remain a Stop after a terminal event. Primary Stop/Esc/list actions share the sync-owned interrupt flight. Native Goal controls do not interrupt. Either the HTTP acknowledgement or a current-session idle observation releases it; five seconds without confirmation cancels the request best-effort, restores retry and reports a localized unconfirmed-stop notice. HTTP acknowledgement creates a UI-only idle receipt, not authoritative execution idle, so input can resume while queue/history settlement gates remain closed. New execution/local direct-send versions, runtime/store replacement, and terminal events fence or retire receipts. The Composer keeps its synchronous surface-scoped click guard and a five-second fallback for secondary backends. Late completion cannot release a newer flight. Compact and expanded web controls share this behavior across web, Electron, VS Code and mobile.

`message/assistantErrorPresentation.ts` maps the OpenCode V2 structured session errors from core `session/to-session-error.ts`, `runner/step.ts`, `execution/restart.ts`, and `compaction.ts`. It covers all twelve current `provider.*` types (rate-limit, auth, quota, content-filter, transport, internal, invalid-output, invalid-request, unsupported-operation, no-route, unknown, timeout), permission rejection, tool execution, compaction failure/unavailability/interruption and aborted execution. The protocol permits future type strings: unknown errors keep a localized generic failure label plus the upstream message, type and valid HTTP status. Structured types take precedence over legacy text-based auth detection. Labels are translated in every shipped locale; arbitrary upstream diagnostics remain verbatim.

`ResponseStatusRow` is the shared borderless, single-line meta row for inline assistant failures, pre-assistant session failures and compaction failures. Labels and diagnostics stay inline, truncate at the available width, and retain the full diagnostic in the title. Failure uses alert semantics; recovery/retry information and interruptions use status semantics. All icons inherit the row's neutral muted foreground without variant-specific colors. Auth/permission use lock, timeout uses time, user stop uses stop-circle, generic interruption uses pause-circle, retry uses refresh, and restart continuation uses restart. `aborted` alone never claims a user stop: only the explicit user interruption message does. The official repeated-interruption recovery-exhaustion message is a failure, not a muted user stop. A retryable error does not itself claim retry is running.

Failure presentation suppresses the message completion footer, including the standalone TPS fallback; explicit user stops retain their settled metadata. `useAssistantStatus` excludes native synthetic notices from user-turn boundaries: a restart notice cannot reopen a failed turn and fabricate ordinary working feedback from a retained busy claim. Until a new assistant arrives, only the failure and restart notice remain. The new assistant retires both through existing turn/display normalization; its normal completion restores the footer. DOM regressions cover desktop/mobile, live/sorted, empty resumed steps and reloaded history.

Live feedback takes precedence over the failed attempt: `AssistantResponseStatus` suppresses the latest assistant's generic interruption while shutdown recovery is pending, and its error while authoritative retry is active. Older assistant errors and read-only history retain their own presentation. `SessionErrorNotice` likewise defers to live recovery/retry. `useAssistantStatus` never derives thinking/composing from an errored assistant or a previous turn's parts; errors settle the working hint immediately unless authoritative retry is active. Shutdown recovery has a separate flag: `StatusRowContainer` unmounts the ordinary working hint (including its linger/timer), while the Composer's `SessionRecoveryNotice` is the single current-status row, using the neutral restart icon and localized “Service restarted. Waiting to confirm task status.” It makes no promise of successful automatic continuation. The retained busy claim and cancellation/queue semantics remain sync-owned. New authoritative activity clears recovery and new assistant parts restore normal live feedback. Coverage: `useAssistantStatus.turnSettled.test.tsx`, `SessionRecoveryNotice.test.tsx`, and `SessionErrorNotice.test.tsx`.

Native synthetic `description: "Continuing after restart"` renders as a localized timeline notice until a later assistant row confirms resumed execution. `MessageList` retires superseded restart notices during display normalization using transcript source order, for both live output and reloaded history; a subsequent restart remains visible until its own continuation. The repository retains the synthetic record and its model-facing instruction, which stays hidden. Turn projection retains other visible synthetic notices in `turn.messages` in source order while excluding them from assistant lifecycle/activity and authored-user turn counts. `TurnAssistantBlock` interleaves notices with the visible assistants; notice changes invalidate only their owning turn. The notice never proves current activity, and a page reload alone does not fabricate it. Regression coverage includes GET projection, live/sorted desktop/mobile transcript rendering, settled history, repeated restart, icons, structured notification retention and all locale dictionaries.

## OpenCode 2 compaction checkpoints

`useAssistantStatus` recognizes the native checkpoint's `clientRole` and part lifecycle. A running manual inbox compaction uses its own server creation clock; automatic compaction (including overflow recovery) retains the current user's task clock. Both show compacting feedback only while live session activity permits it. Manual completion and either kind of failure settle the working hint even before idle arrives; automatic completion keeps the runner continuation open. A later assistant restores normal task feedback and its original user clock, while a new user supersedes the checkpoint. Part-only terminal updates are observed through the existing last-message subscription. Coverage: `useAssistantStatus.turnStartedAt.test.tsx` includes manual compaction during a task, automatic tool/length continuation, repeated checkpoints, missing history and idle snapshots.

Native V2 checkpoints render as independent `CompactionCard` timeline separators — the same hairline-plus-label grammar as hosted session dividers, not Activity tool rows. Each checkpoint owns one separator, updated in place from running to completed or failed. Running and completed use the same muted label, typography and disclosure geometry without shimmer; failed keeps an error-tinted line. Available summary text defaults to collapsed; the label button toggles Markdown below the separator, retaining the user's expansion through streaming and completion. Empty summaries and failures remain plain separators. `CompactionCard.test.tsx` covers these states. The legacy `/compact` turn presentation described below remains for older message shapes.

The shared row comparator includes compaction status, summary, recent context, reason and structured error fields. Native summary deltas and terminal events update parts without changing message info; they must invalidate memoized transcript rows so an expanded checkpoint renders every accumulated summary update. Mounted `pendingAssistantHeaderContinuity.regression.test.tsx` coverage exercises this in desktop/mobile live/sorted layouts.

Compaction disclosure belongs to the mounted `MessageList` view, scoped by session and directory, not to a virtualized row. `compactionDisclosureState.ts` retains only explicitly expanded checkpoint identities (session/message/part); collapse removes the entry and destroying the view releases its store. History/tail handoffs, virtualizer recycling and transient empty projections cannot reset the choice. Separate transcript views and sessions are isolated. Each card subscribes only to its own boolean; toggling one card does not rerender sibling cards or the message list. Standalone cards have a local store fallback. Mounted regression tests cover state changes, row remount, explicit collapse, scope isolation and subscription counts.

Within a loaded user turn, checkpoints stay in `turn.messages` in source order and render through the turn's interleaved notice path, outside assistant activity/lifecycle aggregation. They must not be ungrouped siblings after the entire turn: that would place the separator after post-compaction replies. A leading checkpoint without a loaded user turn remains ungrouped. A trailing running/completed automatic checkpoint keeps the turn disposition open until a later assistant supplies its own result; the pre-compaction step's `length` finish is not the request's terminal result. Live session status still gates working chrome, failed checkpoints do not claim continuation, and later answered user turns retain historical settlement. Regression coverage: `projectTurnRecords.test.ts` and `pendingAssistantHeaderContinuity.regression.test.tsx` (desktop/mobile, live/sorted, checkpoint transitions, continuation and reload).

## OpenCode 2 initial transcript synchronization

`resolveChatSessionTranscriptGate` requires the repository's materialization `renderable` result before first-painting loaded rows. Native `session.step.started` metadata can exist before history GET/content arrives; message count, busy status and P0 alone must not reveal a stack of empty model headers or mark that partial view as painted. Cold loading stays on the existing skeleton; settled failures show retry. Pending user sends and hosted history remain immediate, and previously painted transcripts remain mounted during background refresh/failure.

Mobile title subtitles use the same `useSessionMaterializationStatus` content readiness instead of `hasSession`/message-list existence. Missing content keeps the existing localized synchronization hint through idle-before-request and metadata-before-parts frames. A settled failed load stops the hint; retry restarts it. Warm resync flights retain their existing signal. The hint's delay/grace state is scoped to session and directory so navigation cannot carry an old subtitle/timer into the next chat. Coverage includes native V2 envelopes → Query repository → delayed GET projection in `transcript-repository-hydration.test.ts`, gate tests, and mounted `MobileChatHeader` transitions in `useMobileTranscriptSyncHint.render.test.tsx`.

## Queue touch sorting

Enabled queue drag handles opt out of the global mobile press treatment with
`data-mobile-press-feedback="none"`. This preserves their `touch-none` utility:
the global button rule otherwise overrides it with `touch-action: manipulation`,
allowing native scrolling to compete with the drag. Touch holds activate after
200ms with 6px movement tolerance; mouse dragging retains its 8px activation
distance. Only the handle claims the drag, leaving Edit/Steer/Remove unchanged.
Successful drag activation fires one light haptic through the shared native-mobile
gate, bypassing streaming cadence. Releasing an activated drag fires a second
light pulse, including a drop back in place. Taps and pre-activation swipes remain
silent; moving or cancelling an activated drag does not add another pulse.
Desktop, browser-only and inactive/background apps retain the gate's no-op behavior.
Existing server/local queue mutations own the committed execution order; native
OpenCode inbox items retain their separate unsupported-reorder guard.
`QueuedMessageChips.inbox.test.tsx` checks actual rendered handles against compiled
production CSS in Chromium for Android, iOS and hosted-mobile root classes, plus
the real touch sensor's long-press commit, quick-swipe and cancellation paths.
These checks do not replace physical-device gesture validation.

## Native inbox configuration and shutdown recovery

Steering chips show only the steering status and removal action, with no action to switch back to Queue. This applies to both local and remote native inbox rows, including after the steer request completes.

Native queued inbox Edit restores the authoritative text, files, agents and skill references into the captured Composer draft through `session-inbox-edit.ts`, then cancels the pending inbox identity. Successful edits focus the Composer. Edit/Send/Remove on that chip are locked during the edit mutation; admitted steer items stay send-pending. Draft persistence must commit before cancellation. Definitive cancellation rejection uses revision-guarded rollback; an ambiguous network failure retains the recovered draft and reports failure. Session/runtime changes and unmount fence late work. Shared behavior applies to desktop, web, VS Code and mobile.

Native inbox chips preserve the compact queue presentation without execution-configuration hints. Enter and the primary Send button follow the selected follow-up behavior, which defaults to queue, so a busy send stays on the queue surface. Cmd/Ctrl+Enter is the steer shortcut. The queued-item steer action also promotes delivery to steer. The queued-item action is labeled steer. It shows steering feedback immediately through its mutation, then stays in that state while authoritative delivery is `steer`, until consumption removes the chip. Failed promotion restores the queued action. Native consumption still inherits session configuration; Host/Assistant captured queues retain their own configuration contracts.

Native queue submission stages a runtime/session-scoped `pending-admission` chip synchronously before selection flush or network work, using the prompt's fixed message ID. Ordinary queue admission reuses the localized “Queuing…” presentation. Ctrl/Cmd+Enter steer-via-queue uses the same chip with the steering presentation from the first paint. Authoritative inbox rows replace that presentation by the same identity without a duplicate. Early exit or failed submission clears the pending chip and restores the captured draft through the existing recovery path. `delivery: "queue"` skips both the Composer pre-await optimistic ticket and the send layer's transcript insertion / pending-user animation; only actual upstream consumption may put that user message in the transcript.

Existing queue items redirect a new Composer submission only during authoritative busy/retry. Idle/unknown submissions send directly, and explicit steer bypasses that redirect. A direct submission with authored content does not merge or clear waiting queue items. All unconsumed native user inbox rows render pending chips, including direct steer and items restored on another device without local admission history. Ctrl/Cmd+Enter during a running primary turn, and the queued-item 引导 action, admit or promote through the queue and show 引导中 until that message is consumed. Server-held compaction takes display precedence as 等待压缩完成. An immediate `session.inbox.delivered` or authority-confirmed transcript identity retires the chip even while the AI continues responding. Terminal receipts prevent late admission/promotion responses from reviving it; navigation and Composer busy/idle changes do not decide consumption. Idle Ctrl/Cmd+Enter keeps the direct submit path.

`SessionRecoveryNotice` sits beside the queue surface near the Composer. It reads only the exact directory/session shutdown marker through `useDirectoryStore(directory, { bootstrap: false })` and a Zustand boolean selector. Primary chat supplies its resolved session directory; secondary surfaces supply their own directory. Failed connections preserve the confirmation notice until sync clears the marker; busy history alone supplies no notice or running animation. The leaf stays outside `QueuedMessageChips.trailing`, preserving the empty queue shell gate. Rendered coverage: `SessionRecoveryNotice.test.tsx` and `QueuedMessageChips.inbox.test.tsx`.

## Side questions (`/btw`)

Primary session composers expose the Yuri `/btw` candidate on desktop and mobile. `/btw` is in the auto-submit list: Enter/tap on the candidate opens the side conversation directly, because its draft lives in the panel composer. Hosted secondary composers retain their command policy and omit this primary-session presentation.

`btwCommand.ts` claims manual, pasted, keyboard and native/button submissions before main-turn flight, queue admission, prompt history, selection flush, or optimistic transcript work. Main-session busy/retry and an in-flight main send leave the side-question Send action available. Bare `/btw` clears the token and opens the panel without any request; `/btw <question>` also sends that question as the first turn through `useSessionBtwStore.ask`. Missing sessions retain the input and show a localized toast. Reference-bearing documents (including confirmed mentions) retain their complete draft and request plain text; accepted commands clear only the body, preserving root attachments, inline-comment drafts, queued messages and synthetic resources.

`layout/BtwPanel.tsx` is a self-contained Side Chat backed by OpenCode's native `session.generate` (request body is prompt-only; model/agent come from the parent session on the server). The panel composer is the same `ChatPromptComposer` pill as primary ChatInput: 1.5rem radius, stacked textarea, quote chips as `inputHeader`, read-only model label in the footer left, and the shared circular send/stop on the footer right. It does not invent a separate boxed field or put Send beside the placeholder. Phone and mobile-sheet feet add `yuri-mobile-composer` (and `yuri-mobile-composer-surface`) so the input follows the primary composer's page foot, including Android transform lift and iOS shell shrink. The phone page owns bottom safe area on that foot; the sheet does not add a second safe pad. While that web foot is the visible input, the iOS native composer overlay is concealed so it cannot cover the field; focusing `[data-btw-composer]` still runs the web keyboard path. The current model is display-only (no picker, no agent switch); before each turn the store calls `applySendSelection` with that session's current model. Attachments and queue are still unavailable on this API path (not on fork-based btw). It renders only the side turns (question bubble, shared Markdown answer, per-turn copy, retry on the last turn) and never loads the main session transcript. Send is Enter (IME-safe, Shift+Enter newline) and swaps to Stop while a turn is pending. Desktop uses the existing resizable/expandable ContextPanel with a transient `btw` tab; mobile uses the shared `MobileResizableSheet`. The main Composer focuses the panel composer after opening (`btwComposerFocus.ts`) and renders no btw chip of its own.

BTW answers use the same rich `MarkdownRenderer` entrypoint as primary and nested
session assistant text, including the selected Markstream/legacy engine, shared
Shiki pipeline and measured-height fallback. Each answer has a stable turn identity;
memoized turn leaves receive primitive scope fields so unrelated parent/quote
updates do not rerun settled Markdown. Desktop BTW tabs use the same `React.Activity`
retention as nested session tabs: switching tabs or showing the file rail preserves
answer DOM and the unsent draft. Closing the tab or changing parent session releases
that mounted view. The BTW transcript uses `useChatAutoFollow` as its only scroll
writer, with a separate `btw:` viewport key and a stable inner content node for late
code/image resize observation. Readers who scroll away are not forced to the bottom
by subsequent answers. Its composer and prompt-only backend remain independent;
it never loads the parent transcript or fabricates session-message records.
`message/AssistantMessageFooter.tsx` and `AssistantMessageActionButtons.tsx` own the
shared footer presentation and copy/read-aloud lifecycle for primary, nested and BTW
replies. The same icon sizing, spacing, tooltips, copy success/failure feedback,
read-aloud stop/resume/restart, narrow-container labels and desktop-hover/mobile-tap
absolute times apply. BTW supplies only its answer, available client receipt/elapsed
timing and last-turn retry; missing timing stays absent. Native `session.generate`
returns no token clocks/usage, diff records or forkable message identity, so BTW
does not fabricate TPS, changes, fork or source-session actions from its parent.
The primary footer still owns its authoritative turn metadata and capability-gated
preview/fork/changes/background slots. Retry removes the old answer and receipt
timing before starting another attempt; failed copy never paints the success check.
Footer regression coverage includes both surfaces, missing data, retry timing reset,
copy failure/success, read-aloud entry and mobile time focus. Production-CSS Chromium
checks at 700px, 240px and 390px in light/dark modes confirmed 24px action targets,
14px glyphs, 8px action gaps, 12px group gaps, 11px timestamps, narrow-label collapse,
hover/tap time reveal and no horizontal overflow. These fixtures do not validate
native WebView audio playback or packaged-app behavior.
`layout/BtwPanel.test.tsx` exercises the production tab JSX, DOM/draft retention,
50 unrelated updates, rich-renderer selection and released-reader behavior. A
production-CSS/real-Shiki Chromium fixture was also checked at 1100px and 390px,
with both engines and three repetitions each: after highlighting settled, 50 parent
updates and three hide/show cycles retained the code/textarea nodes with zero code
or body height drift. This covers retained-display geometry, not cold first paint,
long-history prepend, packaged Electron or native WebView acceptance.

`message/TextSelectionMenu.tsx` offers exactly two selection actions: Add to Chat (`mod+l`; FilesView editor selections use the same shortcut) and Add to Side Chat (`mod+shift+s`, primary session only). On mobile the actions sit in a page-background foot that covers only the composer, so the transcript above stays selectable; the foot follows the composer box and keyboard overlap, including when the iOS native composer is concealed for the selection. It is not a half-sheet and does not dim the page. Desktop keeps the compact pill above the selection. Both stage the selection as a quote chip (`ComposerQuoteChips`) instead of inserting it into the draft text. A real send still prepends those quotes for the model, and the user bubble renders the same quotes as compact lines above the authored text (`splitQuotedConversationMessage`) so the selection stays visible after send. The optimistic row uses that prefixed text too; markdown rendering must not be the only place the selection appears, because user markdown escapes `>`. Mobile pointer mode keeps quote chips and those lines compact and opts the chip close button out of the 36px touch floor so the stack does not cover the transcript. Add to Chat stores chips on `useComposerQuoteStore`, keyed by the current session or the new-session draft; Backspace with the caret at the start removes the last chip, and the close button removes one chip. A real send prepends those quotes as `>` blocks and clears them; a failed send restores them; a slash command leaves them staged. Side Chat stages through `useSessionBtwStore.addQuote` and opens the panel through `openSessionBtw`; the next side turn consumes them the same way. Selection shortcuts listen in the capture phase only while a selection exists inside the transcript, so they take precedence over the global `mod+shift+s` services-menu binding only then.

The mounted primary Composer owns request lifetime. Leaving its active session/directory or unmounting cancels the in-flight turn; a microtask lease skips StrictMode same-scope rehearsal and protects a newer request. Closing the btw tab, the panel, or the mobile sheet clears the conversation. Selecting another desktop tab keeps it. Runtime resets remain store-owned. Turns and the `btw` tab stay memory-only, and UI persistence repairs the active tab reference after filtering transient tabs.

Focused coverage: `CommandAutocomplete.btw.test.tsx` (desktop/mobile discovery and Enter/tap auto-submit), `btwCommand.test.ts` (bare open without request, real store generate seam, production entrance-order guards), `layout/BtwPanel.test.tsx` (empty mini chat without requests, panel composer multi-turn send, localized failure/retry, copy, tab/sheet close clearing, StrictMode scope lifetime), `stores/useSessionBtwStore.test.ts` (turn history, supersede/cancel/retry/clear, runtime isolation, bounds), and `stores/useUIStore.contextPanel.test.ts` (transient tab projection). Browser/native layout and keyboard appearance require runtime verification.

## Agent labels and execution failure feedback

User-executed shell turns (native `shellAction` and legacy user-marker/bash bridges) render as full-width, left-aligned neutral terminal results. `TurnItem` suppresses the turn-owned model/agent header for these turns, including pending and completed frames, and keeps the result outside the sticky user header. `MessageBody` shows the command plus verbatim, whitespace-preserving output immediately in a bounded scroll area; output copying and localized pending/running/error feedback remain available. Ordinary user bubbles and assistant-owned bash tools retain their existing presentation. Shell marker normalization preserves the attached result payload.

Primary composer history parsing reads authoritative top-level `providerID` / `modelID` on both user and assistant rows, with nested model objects as a compatibility fallback. A string `model` remains a display label. When a manual next-turn pick becomes an optimistic user row, that row supersedes the previous assistant execution for restore/flush, so the composer, user row, and captured send retain the same selection. The existing session/scope guards and pinned-history lifetime remain in force. `primaryComposerSelection.test.ts` covers this transition with the projected user-row shape observed in browser verification.

Native synthetic notices (`nativeType` or native `type` equal to `synthetic`) are excluded from both selection-history and execution-boundary parsing, even when they carry model metadata. Their user-shaped projection must not advance the pinned user-message identity: notices and assistant completion preserve an explicit next-turn model/agent/variant pick through restore and send flush. Actual later user sends retain the existing supersession rule.

`ModelControls` uses `agentDisplayName` for catalog labels, the selected label, and search. Selection values retain the catalog's authoritative `Agent.name` ID; the core identity projection owns the mapping between IDs and display names.

`TurnItem` mounts `SessionErrorNotice` inside the latest turn, following its assistant content and model header. The composer owns no execution-error banner. Failures before an assistant exists use the user turn's header identity, including on reload; an existing pending/assistant header stays the sole header. The notice combines `useLatestSessionError(sessionId)` with the directory-scoped `useSessionErrorAt` marker, preserves feedback after a notification is viewed, and hides when the authoritative marker clears. Inactive/read-only surfaces and known directory mismatches suppress the notice; a tail assistant's inline error owns presentation when present. The component reuses the assistant error formatter, semantic error colors, `role="alert"`, and localized fallback text. Sync owns error-marker creation and retry cleanup. `SessionErrorNotice.test.tsx` and `pendingAssistantHeaderContinuity.regression.test.tsx` cover these presentation gates; the Chrome continuity fixture checks that provider errors sit directly below the model header at desktop/mobile widths. Live event delivery requires integration verification.

## Question auto-delegation

Snapshot refresh silently cancels superseded GETs without reverting newer mutation snapshots. Cancellation is not a query failure; actual refresh failures retain their error feedback and previous snapshot. This prevents a false status-error flash when interaction pauses automatic delegation during an in-flight read.

`questionDraftStore.ts` owns in-memory answer drafts by runtime generation, session and request ID. Selection, custom text, active tab, interaction hold and pause-flight/error state survive QuestionCard remounts and snapshot changes. Each card subscribes only to its own selection/mode/completion fields; non-empty custom typing does not republish those fields. Successful reply/dismiss, authoritative settled snapshots and runtime changes release drafts; unmount and failed mutations do not. Drafts are not written to browser storage.

Question cards have no manual-pause or immediate-delegation buttons. Completed clicks, keyboard, input, paste, composition and tab interactions hold the local countdown and POST pause with `reason: interaction`; programmatic focus remains inert. Pointer-down alone does not pause: removing the countdown between pointer-down and pointer-up shifts bottom-pinned choices and loses clicks. Interaction before snapshot discovery uses the question identity, and `not_found` is retried when the counting request appears. Pending pauses are single-flight and failures require explicit retry. Pausing and paused states remove the entire status/progress region with no blank footprint, regardless of pointer active state. Failure feedback and retry remain visible. Selection remains click-owned so a touch-scroll gesture does not answer a question.

Pending Question, Permission, and native Form interactions all render through
`QuestionCardFrame`, the shared transcript presentation based on the existing
QuestionCard: the same neutral card surface, rounded border, and separated
header/body/action rhythm. Its `mobile` mode owns the mobile spacing. Choice rows
keep semantic selection styling and wrap within the chat column; action controls
retain mobile touch targets. Feature cards may keep their own content and
response behavior, but must not define a separate card shell or interaction
layout.

The Question card's explicit Dismiss action calls `session-actions.dismissQuestion`: interrupt the owning session with continuation disabled (`@opencode/client` 2.0.12 `resume: false`), letting OpenCode `Form.ask` cancel the form during user-interrupt cleanup. Never cancel a running question first: that path can terminate without an explicit user reason and be classified upstream as shutdown, leaving false recovery/busy chrome. Only an authoritative `interrupted: false` permits orphan-form cancellation. Failed stops leave the question actionable; live user-interrupt events own idle/recovery settlement. The send-path `rejectQuestion` remains the form-cancellation primitive. No queue-head promotion is performed by explicit question dismissal.

Native `FormCard` uses shared chip buttons for string options and semantic surface/border tokens. Its initialized answer matches the visible initial option; explicit custom string answers survive projection. Reply/cancel failures stay visible in the card and keep answers available for retry. The form remains in its existing composer location.

OpenCode question-tool forms (`metadata.kind === "question"`) render only as `QuestionCard`. Generic pending forms still use `FormCard` and do not repeat that question.

`QuestionCard` retains its question/session identity and existing parent-view subagent attribution. `QuestionAutoDelegateStatus` reads the runtime-scoped Query snapshot through `lib/questionAutoDelegate.ts`. Manual reply/reject retain the official SDK path and pass the matching request's authoritative directory to session actions. The SDK error wrapper preserves the structured payload `code` plus HTTP `status`; precisely `409` + `question_submission_claimed` triggers a snapshot refresh and a scope-bound local submission lock. Drafts remain mounted. A stale or failed refresh keeps the result-pending presentation and offers status refresh. Other failures retain ordinary failure handling; submitting, uncertain, and settled authority states disable answer submission.

The countdown strip sits above the submit/dismiss row. A full-width `h-1` bar (`data-question-delegate-bar`) appears as soon as the card mounts **while automatic delegation is enabled** (default until the snapshot says otherwise); snapshot matching uses `requestID === question.id` and does not require `sessionID`. `snapshot.enabled === false` hides the bar immediately, including when this question is not yet listed. Until the snapshot provides `deadlineAt`, the bar is display-only from card mount (30s). `serverNow` plus a monotonic receipt timestamp then corrects remaining time. Only the countdown leaf ticks (250ms), with a transform-only progress transition and reduced-motion override. Reaching zero displays an awaiting-confirmation state. The server owns the 30-second timer and answer submission.

`QuestionAutoDelegateNotifications`, mounted alongside the transcript under SyncProvider, shows confirmed automatic reply feedback even after the card leaves the pending list. It uses a stable epoch/request toast ID, transition detection, and foreground visibility gating; background clients consume the new snapshot quietly. Separate simultaneously visible clients each own their local toast.

Reply history remains upstream-owned: `ToolPart` displays parsed Q&A from a completed question tool's string output. Missing or unparseable upstream output falls back to question input, so the actual auto-reply text may be unavailable in that history view. Delegation snapshots contain state and resolution only; the UI creates no synthetic answer/message from a success receipt.

Chat settings expose `questionAutoDelegateEnabled` (default true) through the existing `RuntimeAPIs.settings.save` and `chat.question-auto-delegate` search anchor. Authoritative GET supplies the toggle state; failed saves preserve the prior value. The server owns off/on cancellation and fresh deadlines. Question cards do not offer an immediate-delegation button, whether automatic countdown is enabled or disabled. Shared controls, wrapping actions, and all shipped locales apply across runtimes; runtimeFetch bridge delivery belongs to the runtime adapter.

`lib/questionAutoDelegateData.ts` holds the dependency-free snapshot merge shared with the NSH native client, which implements the same countdown, interaction-pause and submission-lock contract in `packages/nsh/question-delegate.tsx`.

Focused coverage: `QuestionCard.autoDelegate.test.tsx`, `QuestionCard.customTextarea.test.tsx`, `lib/questionAutoDelegate.test.ts`, and `sections/yuri/QuestionAutoDelegateSetting.test.tsx`. Browser/native visual, network, and bridge integration require their owning runtime checks.

Assistant model headers show recorded non-default thinking intensity on desktop and mobile. Both turn-owned and standalone headers prefer the assistant execution message's `model.variant`, falling back to stamped user/pending metadata only when absent. Historical variants do not depend on the current model catalog or composer selection; missing values and `default` remain hidden. Projection-to-render coverage includes assistant history arriving before its user row and an unavailable model catalog.

The first-prompt establishing draft uses the same overlay Composer foot and swap scope as the final transcript. The idle draft keeps the in-flow Composer contract. Direct sends in a Remote Project publish the scoped pending row and status before catalog or upload work. Creation transfers that row to the new session before navigation and carries the mounted viewport and Composer into the session. The history slot opens when the Host confirms older pages. The repository's displayable row with the matching message ID takes over as soon as it is available, and a failed submission clears its own preview and restores the captured composer body to its current owner.

`ChatPromptComposer` inline layout defaults to a 48px single-line rail and always measures the textarea `scrollHeight`, including soft wrapping with no authored newline. Wrapped or explicit multiline content grows with 24px line-height and 12px vertical padding up to `max-h-32`; overflow then scrolls inside the textarea. A measured height above the computed compact height bottom-aligns the fixed attach/send rails. Assistant contact CSS supplies 40px desktop rails and retains 48px mobile rails. Active contacts opt into `ChatComposerSurface.animateResize`: a memoized observer leaf animates only the existing surface material's bottom-origin scale and input-shell translation through Motion, never layout height, glyph scale or action rails. Other consumers keep their existing material and mount no resize-animation observer. See `../assistants/DOCUMENTATION.md#telegram-style-contact-geometry-and-composer-motion` for scope, interruption and validation limits.

Turn Changes rows that point outside the current project open a file preview instead of an empty turn-diff panel (`openTurnChangedFile.ts`). The ContextPanel shows a short notice only for that degraded open path.

Optimistic send paints the user row plus a turn-owned assistant header shell. The optimistic row stamps the visible composer provider/model (surface selection when directory-scoped capture is empty) as an object `model`, so the shell can show that logo and name before the assistant exists. OpenCode 2 user rows often omit model; projection still copies official `model.id` and prompt `metadata.model` when the server echoes them. `TurnItem` keeps that shell mounted from the pending working frame through assistant metadata, streaming, status gaps, and completion; `TurnAssistantHeader` updates its identity in place using assistant execution identity, the stamped user row, session memory, and—only while the turn is still pending or actively streaming—the live composer pick. Settled history does not borrow the composer. Catalog display names and the established agent/variant fallbacks stay in place. The pending shell latches once current live work starts, so busy→idle before the first assistant retains the same geometry. Compaction keeps its dedicated pre-assistant Activity path, and an existing `activeStreamingMessageId` keeps ownership with its current assistant turn. The agent badge stays content-sized next to the model name on the left; the heading must not grow and push the badge to the opposite end.

Sorted compaction turns use the turn-owned Activity visual language with a dedicated `fold-vertical` icon. `/compact` is a session command, not a user-authored bubble: view-layer parsing keeps the compact turn identity (so the previous assistant stream does not remount) but hides the user row and attaches Compacting / Compaction complete to the continuous assistant Activity. Active compaction shows localized Compacting text, the shared info-token shimmer, and live elapsed time; the bottom working hint also prefers localized Compacting over leftover previous-turn tool status such as Editing file while the last user command is compact and the session is working. Normal and abnormal completion show localized Compaction complete text with authoritative `turn.durationMs`. Before any assistant message arrives, `TurnItem` supplies the Activity disclosure (`shouldShowCompactionStatus`): settled (`normal`/`abnormal`) without assistants still qualifies, while `active` is gated by the last turn plus the authoritative live `sessionIsWorking` signal so history pagination or partial loads cannot paint a stale Compacting state on idle or older turns. Its ordinary per-turn toggle remains available while summary content is still arriving, so the user's expanded state carries forward to the foldable body. Once assistant messages exist, `MessageBody` owns the Activity disclosure on the activity-owner message even when there are no tool/reasoning segments: summary body text folds under that header when the turn is collapsed (`activityRenderMode=collapsed` or an explicit collapse), and expands with the ordinary per-turn toggle. Live mode and default turns keep their established paths.

`ChatInput` owns the complete composer DOM for primary chat and explicit chat surfaces. `chatInputSurface.ts` defines a discriminated primary/secondary contract with stable surface and draft identity, active state, session and directory, selection flush/capture, scoped model/agent/variant catalog readiness, typed backend operations, command policy, activity, delivery target, and scoped composer resources. Selection values carry provider, model, agent, and variant; catalogs carry variants for that selected model plus their readiness state. Secondary model controls and mobile agent cycling consume the surface catalog, keeping workspace catalogs isolated from global configuration.

Global keyboard shortcut dropdown gating distinguishes popup presence from inline listboxes. Select popups use `data-slot="select-content"`; the prompt navigator rail and Assistant list only own keys targeted inside their listbox. With Composer focus, the visible prompt rail allows double-Escape abort. An explicitly opened prompt navigator panel consumes the first Escape to close, then a fresh double Escape can abort. `useKeyboardShortcuts.escape.test.tsx` exercises the real shortcut Hook and prompt rail across a session switch.

Global bubble-phase shortcuts ignore IME events (`isComposing` or WebKit's `keyCode === 229`), just like ChatInput. Returning early from the textarea does not stop propagation, so the global listener must retain this guard. Text input and pasted tab characters never cycle agents; plain Tab and Shift+Tab remain forward/backward shortcuts outside composition. `useKeyboardShortcuts.input.test.tsx` covers these boundaries and already-consumed events.

Desktop model/agent pickers cancel Base UI `trigger-hover` dismiss (`searchableSelectorDismiss.ts`): keyboard/imperative opens are not click-like, so filter typing that shrinks the list under the cursor (or IME candidate pointer leave) must not close the popup. Esc, outside press, item select, and controlled close still dismiss.

Primary composer catalogs expose independent `modelsReady` / `agentsReady` gates.
An Agent request or settings-default read cannot hide already-loaded model names,
pickers, or variants. ModelControls honors those resource gates; surfaces without
them retain their combined `ready` / `loading` contract and scoped error gate.

### Closed-work shells and bounded Intl formatters

Expensive overlay bodies mount only under portal / motion **presence** (including exit retain until exit completes). Stable shells keep cross-open UI state without building lists while closed:

- `TimelineDialog`: shell always mountable from `ChatContainer`; `TimelineDialogBody` (message subscription, preview/full-text, list build) lives only under desktop `DialogContent` or `MobileResizableSheet` motion presence. Closed shell must perform no `useSessionMessageRecords` or preview work under parent rerenders. Fork/revert pending UI state and the reentry gate live on the shell (survive body remount through exit/reopen) and stay locked until the in-flight promise settles; a generation token prevents a late settle from clearing a newer scoped action.
- `MobileModelPickerPanel`: shell owns query/expand/view chrome and `MobileResizableSheet`; `MobileModelPickerPanelBody` (provider/model row build + metadata formatting) mounts under MobileWindowMotion presence. Closed sheet builds no model rows under parent rerenders or provider churn.
- `ModelControls` composes those pickers; desktop `DropdownMenuContent` / mobile sheet presence gates the expensive `ModelPickerList` path the same way.

The timeline uses the same shared translucent overlay surface as global search on
desktop, while mobile uses the standard resizable sheet and its header/close
controls. `timeline-dialog.css` owns only layout, local type hierarchy and token-
based interaction states: 13px previews, 10px timestamps, 11px date groups with
12px separation, and 2px between rows at the default root size. No explanatory
subtitle, Actions heading, help card or date-divider lines are rendered. Previous-
turn/latest controls remain as a compact toolbar only when their callbacks exist.
Search stays outside `ScrollableOverlay`; the existing list ref remains the only
scroll-position owner, including initial-latest and load-earlier anchor handling.
Rows expose message navigation separately from labeled revert/fork buttons, so
clicking an action never navigates the row. Touch keeps navigation targets at
least 44px tall and never hides row actions. Mobile opening does not force the IME.

`lib/intlFormatters.ts` reuses three fixed `Intl.NumberFormat` configs (compact, compact-tokens-short, USD) keyed by app locale; locale change invalidates the slot cache. Date/time helpers (`formatReleaseDate`, `formatTimelineDateGroup`, `formatTimelineMessageTime`) intentionally format per call via `toLocale*` so system timezone stays dynamic — caching `DateTimeFormat` would freeze `resolvedOptions().timeZone` at first construction. ModelControls / mobile model rows take the NumberFormat path; timeline date labels keep the per-call date path.

### Mobile recent-sessions status bar (closed list gate + exit presence)

`MobileSessionStatusBar` keeps badge totals live while the recent-sessions sheet is closed via `countMobileSessionStatusBadges` / `buildMobileSessionStatusList(..., listEnabled=false)` in `mobileSessionStatusBarList.ts`. Closed mode skips parent/child enrichment and sort entirely (`listBuildCount === 0`) so repeated status/SSE ticks do not rebuild the open-sheet list. Opening or interactive-present preview (`listEnabled=open || sheetPreview`) enables the full enrichment path from the existing catalog before paint; it never waits for gesture release or a network refresh. Motion reports preview lifecycle through `onPreviewChange`, including cancel and interruption, without publishing per-frame progress into React. Pinned-filter presence still reads the raw catalog so a closed enrichment skip cannot clear the filter chip. `MobileSessionStatusBar.preview.test.tsx` mounts the real status bar and Motion and covers first preview, repeated warm openings, cancellation, all/project/pinned scopes, closed catalog updates and zero list builds during gesture frames.

**Exit presence (`sheetPresent`):** `open` alone is not presence. The status bar holds `sheetPresent` true from open or preview through `MobileWindowMotion` exit animation and clears it only in `onExitComplete={handleSheetExitComplete}` (also resets snap) — never a guessed timeout. While `sheetPresent` and neither open nor previewing, `useSessionGrouping(..., listEnabled=open || sheetPreview, retainLastOpenList=sheetPresent)` freezes the last visible session rows for the body (no empty-body flash) while badge totals (`totalRunning` / `totalUnread`) stay on the live closed path. Grouping / project / worktree filters that key off presence also use `sheetPresent` so exit frames keep the same open-list geometry. Badge open-口径 remains the always-on totals path independent of retained rows. This is closed-list derivation + exit retain only — **not** a stop of home model rebuilds, global status aggregation, SSE, or other background stores, and not a claim of device thermal cooling.

Primary selection ownership: ModelControls always receives the surface `selectionAdapter`, so session restore is coordinated by primary `ChatInput` (not ModelControls). On session/messages/catalog/config-scope change, primary waits for `useSessionMaterializationStatus.renderable` before treating assistant execution, transcript history, or selection-store memory as authoritative (`transcriptReady`). While the conversation is still loading, only the SDK session-entity (`Session.agent` / `Session.model`) may restore — an empty or partial message list is not "no history". Once renderable, it resolves latest assistant execution (top-level `providerID`/`modelID` on the newest assistant that has not been superseded by a later user send) then history (latest user message agent/provider/model/variant) then same-client selection-store memory, then session-entity when prior tiers miss. Arriving execution data updates the current composer selection unless an explicit user pick is held. Applies via `applyPrimaryComposerSessionRestore` (session memory only — never Project/global `saveAgentModelSelection` / `lastUserSelection`). A history model with no variant falls back to session-memory variant instead of treating omission as an explicit default; an invalid history variant still clears. Adapter model picks without `applyVariant` keep the remembered/current variant rather than writing `undefined` into lastUserSelection. Restore effect and flush both require `activeDirectoryKey === getConfigDirectoryKey(sessionDirectory)` so a Project B session never writes into Project A's active config; flush activates the session directory when needed, then awaits `ensureSessionRenderable` with that directory and re-validates runtime generation/transport/session/session-directory/active-config-key/edit revision before apply. Explicit user picks use `applyPrimaryComposerSelectionChange`, bump an edit revision, and pin the latest known history message id (`null` while the transcript is still loading) so restore and flush keep the visible pick until a newer user message arrives — finishing the existing conversation load is not a newer message (writes Project + global last unit pick). After flush, primary send/queue capture reads live `useConfigStore.getState()` (scoped by session Project key); secondary continues surface selection values. New queue admission requires a complete `sendConfig` (providerID+modelID) and keeps composer resources when capture fails; legacy rows missing `sendConfig` may still resolve live fallback at dispatch. Queued items with `sendConfig` keep that capture and skip flush when queued-only.

Every backend request pins surface ID, transport identity, runtime generation, session, and directory **before** selection flush so a mid-flight Session switch cannot retarget the body. Primary `backend.send` rejects stale runtime generation/transport (restoreFailedSubmission path), and injects request `sessionId`/`directoryHint` into `sendMessage` for existing sessions while draft `sessionID=null` keeps materialization. Captured provider/model/agent/variant stay first-submit authoritative. Server-queued Assistant items retain required compiled `deliveryParts`; queued dispatch uses `backend.sendQueued` with captured queue scope.

Every surface supplies a stable `DraftKey`; `surface` draft owners isolate secondary drafts and attachments from primary session and new-draft keys. Primary attachments subscribe to `draftAttachmentViews` for that DraftKey (not legacy `attachedFiles`). Attachment mutations go through `createDraftAttachmentResourceAdapter(draftKey, getInput)` — an explicit DraftKey binding that never routes via `activeAttachmentDraft`. Root attachment mutations (add/remove/clear/replace/restore/VS Code) share a module-level per-`draftKeyString` serial lane across factory instances so clear→restore across factory instances stays ordered; `replaceRootAttachments` / `clearRootAttachments` / `restoreRootAttachments` use one `replaceDraftRootAttachments` CAS (no multi-step remove+add). `clearRootAttachments` and surface `clearAttachments` return `Promise<boolean>` that is true only for `status=committed && current=true` (exception/failed/conflict/stale → false). `restoreRootAttachments` / surface `restoreAttachments` enter the same lane, read **live** root DraftRecord + views, merge failed snapshot with live extras by attachmentID (`[failed..., live extras...]`), then one CAS replace so concurrent user adds during send are preserved. Submit awaits root clear before backend/send when non-queued, non-resource-preserving, and captured root attachments exist; clear false blocks send, runs full restore (queue/body/synthetic/inline + attachment merge), and toasts sendFailed. Send/command failure paths `await`/`void` async restore so unhandled rejections cannot strand resources. Queue admission (server and legacy) stages a stable admission identity and clears the composer body synchronously after claiming flight and before the first await (`selection.flush`) — same optimistic policy as direct send. Server uses `runtime.stageAdmission` so `QueuedMessageChips` immediately shows a pending-admission chip (“Queuing…”); later `admit` reuses that identity without a duplicate chip. Legacy stages an ephe... (line truncated to 2000 chars)

Slash-command autocomplete auto-submit is name-whitelisted in `commandSelection.ts`. `/goal` is no longer a Yuri-local action: the catalog supplies exactly the native OpenCode entry, selecting it inserts the command, and submitting `/goal <objective>` or `/goal pause|resume|clear` executes `session.command`. No second normal prompt or optimistic authored row is created for the native synthetic notice. Run-as-goal plan/fork flows keep only a transient UI arm and submit through that same command; rejection preserves the arm for retry. Non-built-in OpenCode commands share one durable reserved-slot chip insert (`composerTriggerIconDisplay`); plain and hand-typed complete slash tokens are promoted by `typedSlashChipPromotion.ts`. Query parsing strips the reserved slot before ranking. `ComposerTriggerIconMark` uses equal insets without `overflow-hidden`, preserving the inline baseline.

### Native session goals

Goal composer submissions execute the native command immediately, even while busy
or with an existing queue. They never enter Yuri's ordinary queue, create a
pending authored inbox chip, promote a fabricated inbox ID, dismiss questions or
interrupt current work. This includes transient run-as-goal sends. Like Desktop's
composer, the command retains the selected queue/steer delivery: queue does not
switch the active model/agent; steer applies the composer selection. Any queued
kickoff is owned by the native Goal plugin, not a second authored `/goal` message.
Pause/resume/clear buttons instead call the native command without delivery or
composer selection, matching Desktop's Goal panel.

`queries/sessionGoalQueries.ts` reads `client.rpc(Goal.Definition).get` using the official `@opencode/schema/goal` contract (SDK 2.2.1+). Keys include runtime transport, directory and session. The existing sync pipeline applies `rpc.opencode.goal.changed` before child-store routing, cancelling an older GET so it cannot replace a newer event. Reconnect invalidates observed native snapshots; failed refreshes preserve previous data. There are no extra Goal sockets or timers. `SessionGoalRow` / `SessionGoalDialog` display only native objective, status, reason, rounds and maxRounds. Pause/resume/clear use native `session.command` without extra interrupts or question-triggered mutations. Web, Electron, VS Code and hosted/Capacitor mobile share this path. The local display preference affects visibility only, not execution. Native objective limit is 4000 characters; no Yuri budget, distillation, objective file, metadata goal or continuation loop remains. Old stored Host goal metadata is inert and is not automatically resumed or imported.

Primary `/new` and controller-create actions use
`openNewSessionDraftForActiveLayout`. A mounted phone shell (native or hosted web)
routes through `useMobileNavigationStore.openDraft`, updating both draft selection
and the visible secondary page. Updating only the session store leaves the old
chat route on screen. Desktop, VS Code, mini chat and iPad keep the ordinary
session-store draft flow when no phone shell is mounted. The dispatch checks
existing shell presence at event time and adds no render subscription or polling.

Current best-effort policy: direct submit and legacy queue admission use captured attachment views immediately. Attachment clear, failed-send restore, and queue cleanup results stay outside the send/admission gate. Sent chips clear from memory while persistence continues in the background; restoration errors are allowed.

A user abort (Stop / Esc / session-list stop) synchronously marks the waiting queue head through `promoteQueueHeadOnAbort` before `session.abort`: the chip stays visible in the same "Sending…" presentation as a manual jump, and the follow-up does **not** paint onto the transcript until OpenCode actually consumes it (`sending`/`reconciling` or an authoritative user row). Native Goal pause does not abort or promote the queue head. The worker still waits for `available + idle + settled`. Abort failure, a failed/unresolved head, or a completed dispatch that used another message ID rolls the presentation back so Edit/Send return. Question-dismiss abort on the send path does not promote. Earlier assistant errors in the same turn are hidden once a later assistant exists (a retry superseded them), and an error-only row with no remaining content unmounts. Only the last assistant may show a generation error. Error and interruption copy/icons follow the structured response presentation contract above; status color stays on the icon only, localized text and upstream diagnostics wrap, and `type · status` remains dimmed. No chip box and no full-size markdown callout.

Queue actions use server admission after authoritative active or paused ownership for the current transport, including a lagging `probing` cutover publication. Shadow, blocked, wrong-transport, and otherwise unconfirmed ownership keep queue mutations frozen; a busy Composer submit falls back to captured-session `steer` so the running turn remains interactive. Submission identity gates still disable unsafe targeting. An in-flight queue admission is visible and permits later send, admission, edit, remove, manual promotion, and reorder actions. Composer `submissionFlightKind='queue'` keeps the floating queue control visible with a queuing spinner (`queuingMessageAria`) after the body clears so admission still feels immediate. Pending-admission chips show spinner plus `chat.queuedMessage.queuing` text until the authoritative row replaces them. Manual send / jump chips keep the waiting row visible with spinner plus `chat.queuedMessage.sending` while a pending mutation, committed-ack send shadow, authoritative `manualDispatchRequested`, or an abort-promoted queue head is active; they hide only after authoritative `sending`/`reconciling` (or removal/confirm). Legacy dispatch rows (`sending`/`reconciling`) stay visible in the same "Sending…" presentation while optimistic on-screen dispatch is unconfirmed—message-on-screen optimism and chip Edit/Send lock are separate concerns. Client send-pending presentation times out after 8s and restores Edit/Send (legacy Send remains status-gated). After server admission commits, body consumption compares the captured Composer document with the current live document rather than DraftRecord object identity or persistence timing; identical delayed hydration cannot restore an admitted body, while any continued authored edit changes the document fingerprint and remains in the Composer. Attachments and inline drafts retain their independent occurrence/fingerprint checks.

`ChatContainer` accepts an optional `host` (`chatContainerHost.ts`) for embedded transcripts. Hosted mode skips the primary session-view cache, injects session/directory/composer surface/`SessionSurfaceContext`, merges `onRevertMessage` into that surface so message actions and the timeline restore into the host draft partition, and disables primary-only draft/prompt-navigator/return-to-parent features unless explicitly re-enabled.

A primary staged message edit is visible on its own row before send: `ChatMessage` reads `stagedMessageEdit` / `messageEditCommitting` and `MessageBody` preserves row geometry while painting `editStaged` plus cancel, then shimmering `editing`. Staging restores the draft without a remote mutation. Cancel, leaving the session, and Composer blur disarm it; an empty Composer is explicitly **not** a disarm signal because dispatch clears the body before the edit commit starts. `resolveStagedEditBlurDisarm` waits one tick for focus and preserves a newly staged row, an in-flight submit, held mobile focus, overlays, and focus inside the whole `[data-composer-content]` shell or its short chrome-action window. Staging focuses the textarea once per staged row, retrying when it is not mounted or enabled yet.

V2 edit submission defers the primary optimistic ticket: `commitMessageEdit` must finish interrupt → native session.wait → stage(files:false) → commit before the replacement row is inserted. The shared submit entry resolves a current-session staged edit before follow-up delivery or existing-queue routing. Send, Enter, and Cmd/Ctrl+Enter replacements never use queue admission or queue-then-steer; a queue entry delegates an armed primary edit back to direct submit. The send store forces committed replacements to steer. Failures retain the draft, and matching editing indicators are released when the send settles or pre-dispatch work fails. HTTP/SSE commit echo deduplication and rollback/unknown-outcome handling are owned by sync; see `sync/DOCUMENTATION.md`. An edit disarmed before submission becomes an ordinary append.

Hosted continuous Assistants inject `onEditMessage` so sent-message edit stages into the surface `DraftKey` (`surfaceDraftKey`) and a per-assistant entry owned by `assistantStagedMessageEdit.ts`. The registry scopes entries by `transport + assistantID`, serializes stage and best-effort rollback cleanup per scope, and keeps primary `stagedMessageEdit` untouched. Assistant send synchronously clears its staged marker and delivers the restored Composer content as a new message through the ordinary path. Runtime and binding changes may attempt CAS rollback in the background; failures retain the restored draft until a later user action replaces or clears it. Assistant `resources.attachments` project root DraftRecord attachments only; synthetic parts restore merge by partID and never double-send via root attachments.

Assistant send clears the staged restoration marker and follows the ordinary delivery path. Restored content is sent as a new message, so staged history mutation cannot block delivery.

History segments remain read-only (`mutateSession: false` on source-scoped surfaces). Stateless Assistants omit `onEditMessage`.

Hosted Assistant history uses the Assistant HTTP infinite query instead of per-session sync materialization. Its key and request closure capture transport identity plus runtime generation, and validate currentness before and after every page request. It preserves server `Message`/`Part` references plus source session and nullable directory while adding semantic session dividers ahead of the live binding. Each historical message with a source session receives a source-scoped read-only `SessionSurfaceContext`; known directories scope file paths, tool actions, and source-session navigation to the archived workspace, while unknown legacy directories keep these directory-dependent actions unavailable. The shared timeline controller loads current-session sync history first and then asks the host for the next Assistant history page, so desktop and mobile near-top loading share one completion/loading signal through small and empty cursor pages.

Desktop and mobile older-history loading is owned by `useChatTimelineController` with gates in `shouldLoadEarlierHistory`. Both trigger within `max(1200px, 1.5 × viewport height)` of the top, after explicit upward intent (wheel/touch/key via `useChatAutoFollow` `onUpwardUserIntent`, bridged through a render-phase ref + `useEvent` in `ChatContainer`). Ordinary scroll never loads while auto-follow is pinned; explicit upward intent may bypass a stale pin so a gesture at `scrollTop === 0` still loads without a scroll event. Nested ancestors that still have upward scroll room (`scrollTop > 0` and overflow content, detected by a shallow walk from the event target) and overlay-scrollbar pointer drags do not fire that intent. Mobile has no manual load-older button; its stable in-flow status slot shows localized loading feedback through a real pagination flight and its held-page display phase. Gesture budgets use the mounted `isMobile` prop from `ChatContainer` (`useUIStore.isMobile`), not width/pointer inference. Cache capacity, keeper, and momentum paths may still use the runtime probe. Product **`limit` is authored-user turns** (local/LAN: initial 6 / prepend 4; Relay: 2 / 4), not message count — Host turn-page windows via `session-message-policy.ts` and `isRelayModeActive()`. History meta `limit` accumulates turns. Pagination directory must be the session workspace directory (not only the primary sync directory) so cross-project sessions resolve the correct Query/TranscriptRepository scope. UI history pagination uses `fetchTranscriptPreviousPage` with boundary/request facts from `useSessionTranscriptPagination` (and load state via `useSessionMessageLoadState`). Explicit load-earlier is **TanStack `useMutation`-owned** (`chatTimelineLoadEarlierMutationKey`); the status spinner tracks the current scope's mutation and request-owned display completion — never background `historyLoading` alone, which can stick true on Relay and painted a permanent spinner with no real load-more flight. Older pages are raw OpenCode 2 projection windows (20 messages), and one long agent turn stores each step as its own message, so a window often lands inside a collapsed turn without growing `scrollHeight`. Desktop and explicit navigation interactions keep paging while data or the cursor advances until height grows, history is exhausted, or `HISTORY_INTERACTION_MAX_PAGES` (8) is reached. Mobile scroll retains its one-page gesture budget. `isLoadingOlderRef` is armed synchronously at fetch start so concurrent wheel events cannot open parallel pagination chains; `fetchOlderHistory` also refuses to start while `historyLoading` is true.

Initial mount, skeleton-to-content hydration, viewport resize, cursor updates, and programmatic scroll restoration never trigger older-history loading on any surface, even for a short or collapsed transcript. There is no short-viewport auto-fill query or geometry-publishing state. Only explicit upward intent or explicit history navigation can start pagination; a gesture outside the threshold can authorize its subsequent upward scroll into the threshold. Request completion cannot start another interaction. Handlers use `@reactuses/core` `useEvent`; unmount cleanup uses `useUnmount`; DOM scroll compensation stays on `useIsomorphicLayoutEffect` (pre-paint geometry). `historyMeta.complete` is only true after repository pagination positively reports live exhausted (and assistant archive complete when present); an `unknown` boundary is neither complete nor loadable. Timeline `hasMoreAboveTurns` derives solely from `historyMeta.canLoadEarlier` whenever meta exists (`resolveHasMoreAboveTurns`) — there is deliberately no `!complete` fallback, so an unknown boundary can never be reinterpreted as has-more by the timeline; the legacy message-count heuristic applies only when no Chat caller supplies meta at all.

History-load errors use one stable toast ID per runtime/directory/session, retaining the existing localized text and Copy action. Only a thrown fetch failure or the `historyLoading` wait timeout toasts; a page that made no progress is logged but never toasted, because nothing failed. Successful progress or authoritative exhaustion clears the entry. Scope cleanup dismisses the old entry, and scope-instance plus runtime-generation checks isolate late completions, loading state, and viewport cleanup. The page decision checks progress before the interaction bound: an authoritative repository cursor advance counts even when a system-only page adds zero projected records. A stationary cursor with no added records means the fetched page was discarded (it resolved into a cache another writer had already replaced); the interaction refetches it once from the settled cursor (`HISTORY_STALLED_PAGE_RETRIES`). If it still stalls, or a fetch throws, scroll/upward gestures pause for `HISTORY_STALL_COOLDOWN_MS` only, preserving authoritative `canLoadEarlier`; the next gesture after that pages again by itself. Desktop has no retry button: its only history affordance is the absolute icon-only glass disc (`yuri-mobile-glass-control`, accessible name `chat.history.loadingMore`) shown through the explicit load and its held-page display phase. Mobile shows non-interactive loading text and a spinner over that same lifetime, with a reserved slot to avoid shifting the transcript. Background prefetch alone never enables either indicator. The overlay never pushes transcript layout or remounts MessageList. Exhausted/unknown boundaries return before starting a mutation, avoiding a transient loading paint even for a stale explicit action. Coverage lives in `hooks/useChatTimelineController.mobileHistoryBoundary.test.tsx`, exercising the real toast wrapper/Sonner store, native short-page projection, and Query TranscriptRepository; HTTP cursor extraction remains sync-owned.

TanStack history rows use fractional border-box measurements. Ref registration returns a cached size or estimate; newly attached rows are read together in the list layout effect and committed through the existing `resizeItem` microtask batch. A seeded cache can contain estimates, so cache membership must not skip this first DOM measurement. Unmeasured rows reveal after sizes, padding and the existing reading anchor have committed. Observer remeasurements use fractional border boxes. Cleanup flushes sizes and releases pending opacity; unchanged parent renders do no additional row reads. `MessageList.measurementSeed.test.tsx` covers seeded estimates, scrolling-time ref registration and 50 unchanged renders.

Column-width invalidation enrolls connected virtualizer row elements in that same measurement batch **before** calling `measure()`. Clearing the size cache does not reattach stable refs or trigger ResizeObserver for unchanged row boxes; relying on either leaves retained rows at `opacity: 0`. The invalidation captures a one-batch reading anchor through the existing owner (unless a touch is held), so the batch restores the reading position before releasing opacity. Input and cleanup clear this anchor; the completed batch consumes it so later live-tail growth cannot reclaim an old reading position. Do not remove the pre-measure opacity gate or add a second scroll writer. The measurement-boundary test covers cache reset without observer delivery and zero extra reads across 50 subsequent commits; the `column-resize-desktop` Chrome scenario checks every frame across repeated width changes for transparent rows, retained reading DOM and ≤1.1px displacement with unchanged row geometry.

Loading readiness is not a zero-jump guarantee. The `normal` and `continued-drag`
Chrome scenarios check that the reading row remains in view, not that its offset
is unchanged; both the original and loading-corrected paths still exhibited a
252px post-touch adoption offset in this fixture. Desktop long-history probes
also retained a 49px normal-flow prepend shift and an occasional 8.75px late
virtualized shift. These remain separate scroll-correctness gaps; passing the
loading assertion or the existing broad browser cases does not close them.

Desktop prepends arriving during wheel/scroll motion remain in the controller's displayed snapshot until 800ms quiet. Multiple responses collapse into the latest snapshot; live-tail changes or scope changes adopt immediately. Repository pagination stays authoritative throughout. The displayed snapshot advances during render, before child measurement effects can emit programmatic scroll: a layout-phase ref update can re-stage the old snapshot during nested commits and visibly roll back an already adopted page. Quiet checks do not read geometry until adoption. Capture listeners filter against the current scroll node so loading-to-content ref attachment cannot lose input. `useDesktopHistoryWarmup` uses the same wheel-input rule even at a clamped boundary, retaining the 12-turn eligibility, one 50-message page and 800ms quiet policy. The scrolling-warmup Chrome fixture delivers a response during continued input and checks the final reading offset.

On mobile session open, `useChatAutoFollow` arms a short pin grace (`SESSION_OPEN_PIN_GRACE_MS`) so the leftover list-row tap cannot release follow or cancel the force-bottom watchdog; iOS restore uses the momentum-defeating pin. The timeline controller resets touch-defer state on session change so a pending lift-off write cannot yank the new transcript mid-timeline.

Primary auto-follow retains released ownership on stationary bottom-edge events. Downward arrival in the bottom band restores following; upward travel inside that band releases, with the previous offset clamped to the current scroll range to preserve content-shrink and bottom-bounce behavior. Touch intent accumulates consecutive vertically dominant samples, resetting travel on reversal and nested upward-scroll consumption. Small samples therefore release before delayed scroll delivery; horizontal code gestures retain their own scroll surface.

`lib/scroll/chatTailSpacer.ts` owns the empty tail under the newest message **and** the at-bottom band that reads it, because a spacer that outgrows its band strands the scroll-to-bottom pill on screen at rest. The tail is not `--yuri-chat-foot-inset`: the inset reserves the chrome the Composer occupies (input, queued messages, changes / tasks strip) and the tail is the scrollable breathing room stacked on top of it, so the last message never ends exactly where that chrome begins. Desktop uses `10vh`; mobile uses a fixed 56px rather than a viewport fraction, because the visual viewport moves with the keyboard and browser chrome and a breathing tail would shift the at-bottom band under the reader. Mobile was previously 40px — sized like a scroll threshold rather than like empty space — which left a streaming reply pressed against the queue card with nothing to scroll up into. 80px still left the newest lines inside the 2.75rem composer fade once the queue or changes strip outgrew the old fixed 8rem foot inset, and 144px was the stopgap. Now that the web inset is the measured Composer occupancy (card + Changes / TODO / queue), the tail only needs to clear the fade, so 56px is enough and the gap no longer double-counts the chrome. The two timeline engines consume it differently: `useChatAutoFollow` gets the chrome reservation from `.chat-scroll-foot-inset` padding and renders the tail alone, while the legend timeline derives content size from measured slots plus *style-object* padding and cannot see that class at all, so its footer spacer is `CHAT_TAIL_SPACER_MOBILE_WITH_FOOT_INSET_HEIGHT` (tail + inset) or its scroll math (`isAtEnd`, end maintenance) would ignore the reservation entirely.

History viewport restore arms a pre-fetch snapshot, but **ownership splits by engine**. Virtualized history (`resolveHistoryPrependCompensation` → `tanstack-core`) uses TanStack `anchorTo: 'end'` plus one keyed DOM verification at the end of each batched measurement commit. `StaticHistoryList` consumes the same explicit `timelineHistoryAnchorToken` as LegendList, captures the pre-request message position, and verifies it after `flushSync` has committed virtual padding. This covers late Markdown hydration without a competing MutationObserver scroll writer or a multi-frame rAF hold. Wheel, touch, pointer, and keyboard intent release the reading anchor; another explicit history action captures a fresh one. Unknown-row estimates remain fixed for the timeline/activity mode so measuring one row cannot silently relocate other unmeasured rows.

Non-virtual lists keep the controller's one-shot anchor/height correction and `historyViewportAnchorKeeper` for nested DOM hydration on desktop and mobile. The keeper stays request-owned while awaiting a page; `settle()` then starts its ~600ms quiet window and ~6s idle cap. Latency cannot consume the post-render protection window. Scope change/unmount disposes it, and switching to virtualization stops it before virtual measurement takes ownership. External scroll writes rebase it rather than rolling back user movement. `releaseSnapshot` settles only its captured keeper so an old interaction cannot retire a newer one. `shouldHoldHistoryViewportAnchor` remains false.

Desktop upward intent on a released, non-virtual list (with no request already in flight) starts an already-settled hydration keeper. Auto-follow stops owning the viewport once the reader leaves the bottom, yet deferred Markdown above the reader still swaps its estimated spacer for shorter or taller rendered content. Without the keeper, cold-session reading drifts by that delta (observed: 28px). The keeper retires through its normal quiet window and idle cap. Viewport anchors (`MessageListHandle.captureViewportAnchor`) prefer the first message whose top lies inside the viewport. A message straddling the top edge can resize internally while its own top stays fixed, which hides the shift from the anchor.

The tiny-history virtualization transition anchor falls back to the last history message when no history message intersects the viewport, because the reader is in the live tail. Without that anchor, `initialOffset` adopts the raw normal-flow `scrollTop` and the new virtual padding shifts the whole viewport by about the size of the unrendered range (observed: ~1150px). `MessageList.viewportAnchor.test.ts` guards both anchor rules.

Desktop loading stays an absolute overlay. The in-flight state is the glass disc, not a line of text, so it does not paint across the transcript. The legend list arms its prepend anchor during the request render from the previous commit's keys (`resolveRequestedHistoryAnchorArm`); capturing the keys of the page being delivered lets estimated rows overlap the transcript and then jump away. Once a mobile session has shown the explicit history control, its slot remains reserved for that session/directory after exhaustion (the button becomes invisible, disabled, and aria-hidden). Removing the control must not remove header height in a later commit after prepend compensation. New/unknown sessions reserve no slot. Spinner space is stable in idle/loading/retry states.

Hosted surfaces may provide stable-ID pending user-message presentations. `ChatContainer` appends each pending row through the standard MessageList path, keeps it visible across host binding changes, and lets an authoritative current/history row with the same message ID replace it. Assistant admission atomically rebinds that pending identity to a stateless result session, then runs bounded background materialization retries. Admission success remains final for the Composer; materialized IDs or the bounded retention deadline release pending attachment data. Rejected admission removes its pending row while the Composer restores the captured submission. Assistant session loading uses `ensureSessionRenderable` as its single authoritative materialization path.

Hosted current-session merge (`mergeHostedCurrentSessionHistory`) seeds from Assistant SQLite for the live binding, then overlays directory-sync rows by message ID. Live wins only when it carries **displayable** user parts (`normalizeUserDisplayParts`); part-less or synthetic-only shells (e.g. `<system-reminder>`) must not wipe SQLite admission text. `normalizeUserDisplayParts` also strips `<system-reminder>` blocks from user text when the server omits `synthetic`, so a response-style reminder never paints inside the user bubble — `ChatMessage` still renders those as `null`. Pending stays until a displayable authoritative row exists. Hosted `ChatContainer` registers `setActiveSession` so orphaned SSE part events route into the assistant workspace store (primary chat never opens that session). Successful assistant admit invalidates history queries so SQLite admission is available for merge. Assistant history infinite queries keep same-assistant placeholder data across binding key changes (`sessionID` / `sessionGeneration`) so a stateless turn does not blank the stitched transcript while the new key loads; assistant/runtime switches stay cold.

On mobile, only the Composer is an explicit Session-swipe surface: left switches to the next ranked Session and right switches to the previous ranked Session. The transcript's right-to-left gesture presents the Session List half-sheet; code blocks and horizontal scrollers retain their own gestures. Capacitor phone nested-session entries push through the mobile navigation store; iPad, VS Code, embedded, and desktop surfaces retain their established navigation owners. The phone stack stores lightweight route metadata at arbitrary depth and renders only the top transcript plus its read-only immediate predecessor, each bound to a page-local `SessionSurfaceContext` without the primary retained-view cache. The active page retains primary capabilities. Its predecessor **keeps underlay transcript DOM** and a frozen message snapshot: `ChatContainer` passes `enabled: active` into `useSessionMessageRecords` so the inactive surface unsubscribes from live transcript notifies and never re-reads live authority while frozen; resume re-subscribes. Streaming presentation, auto-follow observers, global scroll/keyboard listeners, and the transcript stall watchdog (`shouldArmTranscriptStallWatchdog` in `transcriptStallWatchdogEffect.ts`) arm only while `active && sessionIsWorking` for that surface — inactive predecessors reset stall state so a later activate cannot inherit a stale threshold clock. This is reference isolation + freeze/unsubscribe for the underlay list path, **not** a claim that the whole mobile home or every background store stops. QueryCache inactive-session LRU remains `session-cache-limits` mobile **12** (VS Code 4 / default 40). Phone page-back is owned by the shared native navigation driver: iOS recognizes the physical left edge and Android supplies Predictive Back progress. Hosted H5 registers no page-back touch gesture. Because the phone chat subtree mounts after navigation, the transcript and Composer Session gesture Hooks re-bind from the active secondary-page state. Nested-session pages replace `ChatInput` with `ReadOnlyPromptBanner`; once the viewed child is confirmed, `ChatContainer` latches that parent target plus last-known agent/model so `session.updated` live-list hides cannot flash the solid mobile foot to the metadata-less banner.

Mobile direct-send keeps the Composer textarea focused so the keyboard remains available for consecutive messages. Only controls that intentionally open another mobile panel or sheet explicitly blur the textarea. Slash / skill / `@` mention trigger detection is owned by `packages/ui/src/lib/composer-autocomplete/` (`resolveComposerAutocompleteTrigger`). ChatInput applies that result to the existing React catalogs. On Capacitor iOS the catalogs stay mounted (hidden with the web chrome) and emit flat rows through `emitComposerAutocompleteRows`; ChatInput commits them with `commitComposerAutocompleteRows` so an equal echo cannot re-render the hidden catalogs into a React update loop. `useNativeIosComposer` rasterizes sprite icons and `YuriComposer` paints a liquid-glass list above the card. Native height uses the same clamp as the web popup (`computeMobileAutocompleteMaxHeight`) so the first row stays below the session header when the keyboard is open. Tap and Return call the same accept/insert handlers as the web list: replace the open `/` `@` `#` token (`resolveComposerAutocompleteReplaceRange` + `insertTokenWithReferenceBoundaries`), park the caret after the token, and close the list when `updateAutocompleteState` sees a completed token. The native field is `forceText`d with that document and caret.

Capacitor iOS primary chat is the exception unless Appearance Settings turns native UI off (`yuri.iosNativeUi`): `useNativeIosComposer` drives a process-owned `YuriComposer` singleton (homepage `warm`s the glass while hidden, conceal immediately on leave / back-start, `dismiss` after the remount window without dropping listeners, never rebuild the UITextView across session or phone-page remounts) — a full-width collapsed glass pill with ghost `+` and Send/Stop, and an expanded glass card matching web footer order (`+`, Agent with a brief name flash, model icon + bitmap name/thinking, Send). Send, model, and agent remain ChatInput-owned. Native `send` only stages the document and schedules `handlePrimaryAction`; it must not `forceText` or `present` on that tap, and a cancelled-back `reveal` is `show()` only so a background→type→send burst cannot stall the main thread on text/preview transfer. Keyboard Return sends or queues (no newline except IME confirm). While a turn can abort, Stop stays on the card; queue Send sits above it only when the card is expanded. `+` opens a `UIMenu` above the plus (photos first, then files) without resigning first responder. Photos use `PHPickerViewController`. System pickers may hide the keyboard once; the card stays expanded and focus returns when they close. `filesPicked` goes to `attachFiles`; it must not open the web attach sheet. That photos/files half-sheet (`usesAndroidAttachPickSheet`) is Android-only, including hosted Android browsers. iOS, desktop, VS Code, and non-Android mobile open the file input directly. After attach, the native card shows the image/file preview strip with a remove control; deleting a citation in the native field (or tapping remove) uses the same `removeAttachment` sink as web so the attachment and its `[filename]` text stay in lockstep. The web `AttachedFilesList` stays hidden while the native overlay is active — it would sit in the 0-height overlay foot and is not tappable. Inline trigger-icon chips are paint-only on native: `useNativeIosComposer` sends `chipRanges` from the same highlight parts as the web overlay; the UITextView keeps source glyphs, colors the label with `--primary`, hides the trigger well, and overlays the rasterized icon. IME marked text is not attributed. Chip icon rasterization and highlight walking run only on Capacitor iOS; chrome-only plugin updates do not re-paint chips or re-rasterize the model name/thinking bitmaps. Chip ranges join citation ranges for atomic token delete. Native does not use NSTextAttachment. The model chip keeps the web thinking-suffix weight/color (regular muted) and does not slide its title on expand. Model/agent open the existing WebView pickers after the native overlay suppresses itself. Tapping the identicon cycles the primary agent; a long-press opens the agent picker. `--yuri-native-composer-height` stays at the collapsed occupancy while typing so Changes / TODO / queue stay docked just above the pill. They keep that absolute overlay position and fade with `--yuri-native-composer-dock` (distance from the live edge, visible only at the true bottom, and only after arriving there — a short downward approach stays hidden; leaving fades out over the first ~40px) instead of composer-swap rest or translating away; there is no page-background veil. Toward-bottom travel can rest the composer expanded far from the bottom — those rows have no background and must stay hidden until the viewport is actually there. The native liquid-glass `arrow.down` above Send emits `scrollToBottom` and stays hidden until the viewport has travelled ~80px from the live edge (the 40px follow-rearm band alone would flash it on the first nudge). Published occupancy never includes that button, so Changes / TODO / queue do not jump when it appears; they fade instead. The WebView scroll-to-bottom control stays hidden. The native field stays uncontrolled while first responder or IME marked text is active so Chinese composition is not rewritten. Keyboard hide closes the native keyboard session and re-pins to the window home-indicator inset (not `keyboardLayoutGuide` / view safe-area), and still clears leftover web `--yuri-kb-layout`. Android, hosted H5, iPad desktop layout, and secondary surfaces keep the web Composer.

The mobile overlay keeps one `TranscriptScrollControls` row as a foot sibling with the original `mb-2` gap. Expanded uses `--yuri-chat-foot-inset`; compact follows the measured pill top and width, inset slightly from its right edge. Its circular bottom/follow actions remain side by side through expanded/compact transitions. Primary ChatInput receives no inline/native scroll-action props, avoiding duplicate controls. `:root.yuri-native-ios-composer` hides the web textarea/pill but not this row, retaining the native foot-inset anchor. `useMobileComposerSwap` still tracks scroll so Changes / TODO / queue can fade from distance (`--yuri-native-composer-dock`), not from swap rest; those rows stay absolutely docked to the overlay at `--yuri-native-composer-height` minus an 8px settle toward the pill and do not use a background veil. The queue card hides its composer-overlap tail (`data-yuri-queue-composer-overlap`) and uses symmetric vertical padding so it reads as a rounded card rather than a strip tucked behind the input. Approaching the bottom keeps them hidden until the true edge; leaving fades them over the first ~40px of upward travel. Transcript controls are excluded from published occupancy so the strip does not jump. `--yuri-chat-foot-inset` is the collapsed `--yuri-native-composer-height` plus `--yuri-native-composer-accessory` (JS never writes `--yuri-chat-foot-inset`). Expanding the native field does not change that inset. That override and the web default are both plain root selectors so the native one wins by its extra class; keeping the web default scope-qualified made it out-specify the native rule and native iOS reserved the 8rem web value instead of the measured pill plus accessory — see `packages/ui/src/styles/DOCUMENTATION.md`.

The mobile Composer mounts separate expanded and compact layers. Main chat and hydrating layouts place their `.yuri-mobile-composer-foot--overlay` inside `.yuri-chat-composer-swap-scope` while React `isMobile` is true; draft, empty, and history-error layouts retain the in-flow expanded Composer. Those in-flow feet pin swap progress to expanded and do not paint the compact pill, so a session→new-chat ChatContainer reuse cannot leave a non-interactive "Tap to type" bar over the real input. On `:root.yuri-native-ios-composer` the web textarea is gone, so those in-flow feet reserve `calc(var(--yuri-native-composer-height) - 8px)` as padding-bottom — the same empty occupancy overlay pages get from absolute `bottom` — so project / branch (the same `[data-native-composer-accessories]` strip as Changes / TODO) sit above the native pill. The swap hook clears published CSS from a detached scope. Follow is relative: every user-owned scroll frame moves progress by its own travel (80px = 0…1, ~40px per half), from wherever the composer rests, so a gesture far up the transcript tracks the finger instead of jumping; travel toward the bottom is also bounded by the remaining distance so expanded lands exactly at the live edge. A single frame that crosses ≥0.5 of the range (fling) snaps with the 240ms transition. Commit waits for touchend / scrollend / idle and follows the last same-direction run (≥16px within 250ms); a stationary release falls back to the 0.5 midpoint. Touches only claim scroll ownership after 6px of vertical travel so tap jitter cannot turn program scroll into user travel. A short post-compact settle (~320ms) only suppresses return-follow while momentum dies; leaving the bottom band or a later gesture clears it so expand↔compact can repeat. Snapping is interruptible so the machine cannot stick. Queue, changes, todos, and the complete input card move down together in the expanded layer while a centered 80% translucent compact preview rises from below with attachment and Stop or ready-Send actions. A tap on the compact preview (outside attach/Stop/Send) restores the expanded endpoint and focuses the textarea. Textarea focus, active dictation, and native keyboard state pin the expanded endpoint immediately; reduced motion makes the snap instant, and disabled surfaces remain expanded. The per-frame `--yuri-mobile-composer-swap` / `--yuri-native-composer-dock` variables are written on the overlay foot, not the scope, so tracking frames restyle only the composer subtree; phase / rest attributes stay on the scope. The transcript reserves `--yuri-chat-foot-inset`, resolved from the measured `--yuri-mobile-composer-occupancy` that ChatInput publishes on the root via ResizeObserver (primary mobile overlay foot, non-native iOS); swap motion is transform/opacity only and never changes it or scroll geometry. Desktop keeps a persistent page-background fade above the in-flow composer (`DesktopComposerEdgeFade`) so the last messages blend into the input instead of meeting a hard edge; mobile already owns that blend on `.yuri-mobile-composer::after`. The legend timeline cannot wrap its scroller in `ScrollShadow`, so `TimelineList` stamps the same `data-scroll-shadow` mask on the list-owned element and hides the bottom mask on mobile (the composer fade owns that edge) and the top mask when a sticky user header is already painting one.

Swap geometry carries user ownership only after a vertical-dominant `touchmove`. Each fresh touch gesture resets the prior intent, travel, and geometry baseline; hold, tap, horizontal movement, and cancellation leave later program scroll frames isolated. A claimed gesture keeps ownership through its active fingers and a bounded lift-off momentum window. Timeline anchoring advances the distance/size baseline, clears accumulated travel, and rebases active touch coordinates, so released prepend correction stays isolated while the next real vertical move can claim the gesture immediately. Content-height and viewport-height changes also advance the baseline without contributing to the 24px reveal travel. In `mobileComposerSwap.ts`, `userDriven=false` preserves the exact current swap phase, rest, and progress, including tracking and snapping; their already-armed timers remain the lifecycle owner. Native accessory dock publication continues to follow its independent live-edge distance contract.

Auto-follow observes wheel/touch intent on the actual scroller in passive capture;
composer swap observes the complete touch lifecycle there in capture as well.
Child propagation stops must neither mask release nor strand swap in `tracking`
(which deliberately hides transcript controls). These capture subscriptions use
explicit, symmetric cleanup because the installed ReactUse listener Hook omits
the capture flag when removing listeners. They rebind only on scroller identity
or enablement, never draft edits. Nested scroll consumption still gates follow release.
Explicit resume-to-latest first delegates to `goToBottom`, then calls the stable
expansion action returned by `useMobileComposerSwap`: cancel idle/compact-settle
intent, refresh distance, and expand both composer and mirrored header without
focusing the textarea or opening the keyboard. No scroll event is required, including
when already at the bottom. Passive growth/anchor correction retains its existing
no-reveal behavior. Hook regressions cover stopped propagation and subscription
cleanup; the `mobile-scroll-controls` Chrome fixture repeats visibility and resume
with production CSS. It is not Android/iOS device acceptance.

`QueuedMessageChips` roots the queue surface with `yuri-composer-queue` and uses compact mobile control sizes. Those sizes only stick under real touch when `mobile.css` opts the cluster out of the global `:root.mobile-pointer` 36px button min — React `isMobile` alone is not enough. See `packages/ui/src/styles/DOCUMENTATION.md` (`isMobile` vs `mobile-pointer`) before debugging queue chip spacing that changes when DevTools inspect opens or closes. The shell uses `-mb-5` plus a trailing overlap spacer (`h-4` / `h-5` on `data-yuri-queue-composer-overlap`) so the card tucks behind the in-flow composer on web and Android. Native iOS hides that spacer and zeros the negative margin because the overlay does not cover it; the card then uses matching top and bottom padding. The same shell may host `SessionGoalRow` as an optional `trailing` strip under the queue chips (with a divider when both are present) so goal and queue share one border/surface above the composer; the shell still renders when only the goal is present. The goal strip shows the native objective, status and continuation count (`rounds/maxRounds`), with pause/resume and a detail dialog for the native reason. It has no Yuri token or elapsed-time accounting.

Streaming assistant and reasoning rendering reads `streamingRenderCadence.ts`: Android native uses a 100ms source throttle and 128ms Markdown reveal pace; web, desktop, VS Code, and iOS use 20ms and 64ms. Finalized content renders immediately. `shouldStreamSortedFinalBody` controls inline text animation only. Text membership comes from the ordered projection: intermediate narration is interleaved with its reasoning/tools inside Activity, and only the trailing reply is inline. No message-wide live-reveal dedup removes selected text from that prefix. The phase derivation remains owned by `resolveSortedRevealStreamPhase` in `assistantMessageLifecycle.ts`.

Activity disclosure settings define the initial state of cold settled turns: `collapsed` starts closed and `summary` starts open. Turns shown live retain their expanded state after settlement and after a newer turn arrives. Every header click strictly reverses the current state; explicit choices survive later disposition changes. Settled and compaction titles share one full-width header DOM, layout, typography, spacing, click target, mobile behavior, and ARIA disclosure contract. Live non-compaction turns omit the Working header while retaining the same row container. A toggle captures the header's viewport position and synchronously compensates the chat scroll container, with a frame-level correction for virtualizer measurement. Header order is status label, duration, Task context, then trailing arrow. Active compaction uses `animate-text-shimmer` with `--yuri-text-shimmer-base: var(--status-info)`. Completed headers keep localized Processed text and authoritative duration. Task context keeps up to three unbordered square avatars with the authoritative localized total: active turns count running/pending Tasks, completed turns count every participant.

Turn anchors are user rows except OpenCode 2 native synthetic notices (`nativeType: 'synthetic'`: background, `<subagent …>`, `<shell …>` completion). After the first turn exists, those notices stay grouped but open no turn, so assistant steps that resume after a background completion continue the current turn instead of splitting the reply or moving between blocks when the notice's `time.created` is stamped at completion. The one exception: when the preceding assistant step already has a confirmed final body (and no automatic compaction checkpoint follows it) and the notice gets its own reply, the notice anchors a new turn so the finished answer is not demoted into Activity. Until that reply arrives the notice stays in the previous turn. A notice anchor is never pinned as a sticky header, and it never opens a diff execution cycle: the diff route accepts only authored user messages as `from`, so edits made in a notice-only cycle after `idle` get no changes card (as in OpenCode's timeline). A leading native synthetic row may still anchor actual assistant replies (including explicit legacy parent links). Without assistant content it remains ungrouped, not an empty turn: late context notices must not insert the settled turn's 32px bottom gap above the first real prompt.

Sorted multi-step turns keep every received assistant visible. A delayed streaming pointer cannot truncate the set to an older prefix. Activity row membership follows the same assistant set. The first adjacent assistant run uses `${turnId}:activity`; a later run after a checkpoint/notice adds its stable first-assistant id. Empty-parts frames cannot move an anchor. Cold idle/historical turns may use Processed chrome; that presentation cannot revoke retained expansion. Once the latest mounted turn has been observed live, its existing turn-lifecycle claim also preserves active Activity presentation across busy/idle step gaps until its own terminal disposition arrives. The disclosure stays locked open without an elapsed header, indent rail, or TPS footer. This is presentation continuity only: it does not change authoritative session activity, Stop availability, or cold-history behavior. Final completion and errors release the active presentation. `MessageList.contentRetention.test.tsx` covers desktop/mobile step gaps, final completion, interruption, and cold idle history.

The fallback/default-disclosure calculations below apply when MessageList has no explicit user choice, including after automatic live expansion is released on confirmed normal completion. Error/partial turns keep their automatic expansion until final content arrives. Activity justification records are the original intermediate model text at their native positions, not synthesized summaries.

Each sorted turn renders one turn-owned Activity container with one disclosure state and one unified full-width header. Its untouched default expands while presentation is live-active (latest turn processing), then follows the collapsed Activity default for settled normal and abnormal turns: the default starts closed, and only an explicit per-turn expansion opens it (the Settings activity-default choice was removed; `activityRenderMode` is no longer user-configurable). A click anywhere on the compact header flips the turn state immediately. Message-level `active` is presented as live Working only for the last turn while `sessionIsWorking` is true (`resolveTurnActivityPresentation`); that same presentation disposition drives the forced-open default. A turn settles only on an authoritative terminal signal from its last assistant. `finish === 'stop'` is such a signal but does **not** settle a turn whose last assistant still carries a continuation tool part (any ordinary tool in any state — completed included; provider-executed tools and interrupted orphans excluded — the OpenCode runLoop exit rule): a completed ordinary tool still means the model may owe a follow-up step, so the stop is a step boundary, not the final answer. An `error` settles regardless, so an aborted turn with a dangling tool does not tick forever. Idle reconnects, abnormal exits without `time.completed`, and older incomplete turns settle to abnormal so collapsed headers stop the duration ticker and show Processed, and so expansion falls back to the setting. Grouped-turn bottom padding belongs to `TurnItem`; its lifecycle-owned gap keeps StatusRow close during live work and remains geometrically stable when completion metadata lands. Standalone assistant padding follows `shouldTightenWorkingBottomGap`. Historical turns that stay message-active are also settled in `projectTurnRecords` once a later turn has an assistant response (a user row alone may be queued while this turn still streams), freezing duration from the provider-stream boundary (`time.streamed`, which OpenCode 2 compaction stamps instead of `time.completed`), part end times, or the next turn start. Live non-compaction turns omit the Working disclosure header and only expand tool/reasoning rows; live elapsed stays on `WorkingPlaceholder`. Compaction still shows Compacting while active. Completed normal and abnormal headers keep localized Processed text plus an optional duration from authoritative `turn.durationMs` across both disclosure states. An undefined completion disposition shows localized Processing details. Up to three Task subagents appear as overlapping avatars with a localized complete count message and a `+N` remainder: active turns include running and pending Tasks, while completed turns include every Task that participated. `TurnBlock` passes that presentation state through memoized `TurnItem` to memoized `TurnAssistantBlock` as `activityExpanded`, so a disclosure change re-renders the assistant block and lets the stable render-phase callback deliver its current grouping context. `MessageRow` and `ChatMessage` share a comparator that treats `isGroupExpanded` as a direct render dependency for every assistant context, while `toggleGroup` retains owner/segment relevance filtering. Every collapsed state renders zero detail rows; expanding restores the complete ordered tool, reasoning, and justification timeline. Activity preserves the turn’s original part order, including Task tools; sorted messages suppress tool parts already projected into Activity, while live rendering keeps its flat tool path. Turn-completion chrome — the message footer (duration, TPS, actions, changed-files fallback) and the Changes preview — gates on `resolveTurnSettledForPresentation`, carried to `MessageBody` as `turnGroupingContext.isTurnSettled`. It must not ask the last assistant message whether it finished: a multi-step agent stamps `time.completed` (and sometimes `finish`) when one step ends, while that message is still the turn's last assistant, so message-level completion published a completed-turn footer in the middle of a running loop and withdrew it when the next step arrived. The gate needs the projection **and** session status to agree during a multi-step gap (projection settles mid-loop while status is still busy; status alone flaps busy/idle between steps). When `turn.hasConfirmedFinalBody` is true, that authoritative last-assistant settle overrides a lagging `sessionIsWorking` so live SSE settle can show TPS/duration before pending-user / status-observedAt gates flip — without waiting for a later HTTP reconcile. `completionDisposition === 'active'` still forces unsettled (step-gap flicker guard). A stopped turn with authoritative `user summary.diffs` renders a separate Changes preview directly after the final Summary. The preview is a borderless, transparent, compact single-column list on every screen. Its title, first five full-width file targets, and same-level `+N` remainder share 28px height, horizontal padding, leading icon-slot alignment, and one vertical rhythm; each internal row stays flat and transparent. File rows retain icons, truncated names, and diff stats (summary-only; no patch bodies). The title and remainder open the complete turn diff, while each file target opens through the established turn-aware path. `DiffView` turn scope loads full patches on demand via `opencodeClient.getSessionDiff` (`GET /session/{id}/diff?messageID=…`) and merges them with summary stats; tool-patch paths keep inline patches and skip that fetch. Its dense controls opt out through the existing message-action `mobile-pointer` rule. Historical desktop, dedicated mobile, and fallback navigation keep opening the owning turn. Older non-Git tool-metadata records continue through the footer changed-files fallback when authoritative diffs are absent.

Grouped-turn bottom spacing belongs to `TurnItem`. A latest turn enters live work whenever `sessionIsWorking` is true, even when its preceding assistant is already settled (for example, manual compaction after a completed answer). It keeps compact `pb-1` geometry from pending through metadata, streaming, busy/idle status flaps, and terminal completion while it remains latest; header and grouped assistant wrappers stay at `pb-0`, preserving existing body position and occupied height when completion metadata arrives. Checkpoint rows retain their ordinary separator padding and never add an inter-turn gap. A settled turn switches to the established `pb-8` interval when a later turn exists. Historical incomplete, idle compaction, and queued boundaries that never entered live work keep full ordinary spacing; ungrouped assistant rows continue to use `shouldTightenWorkingBottomGap`. Trailing markdown zeros last-paragraph margin so a process fold can sit on `getToolRowBlockClass`; when the last painted content is still assistant text, `MessageBody` applies that same 4px/6px block padding so live StatusRow does not stick to the body.

`MessageList`'s `renderMessage` and `renderEntry` are render props — `TurnAssistantBlock` calls them while rendering — so they use `useRenderPhaseCallback`, never `useEvent`. `useEvent` refreshes its handler ref in a layout effect, one commit after the render that changed the closure, so a turn that just grew resolved its new message against the previous render's `visibleAssistantIds`. The lookup missed, `assistantIndex` came back `-1`, and the message fell through the assistant branch entirely: no `turnGroupingContext`, so it rendered as a standalone assistant with its own model header and the between-turns `pb-8` gap instead of joining the turn. Because `TurnItem` is memoized on the turn, that render committed permanently once the stream ended. `useRenderPhaseCallback` writes its ref during render, keeping one identity for the memo while always dispatching to the current closure.

The transcript splits into `StaticHistoryList` (virtualized history) and `StreamingTailContent` (live tail). They are different React parents, so moving a turn between them destroys and rebuilds its subtree even when its key is unchanged. The latest turn therefore belongs to the tail from its **first paint, including idle history**; a later idle→working transition only changes presentation, never ownership. The tail is mounted unconditionally, including empty projections. `useTurnRecords` latches its first turn **identity** and rebases the index after prepends; older history must not consume the `MAX_LIVE_TAIL_TURNS` budget and trigger a false idle flush. An empty projection retains the claim. The existing bounded idle flush still permits old tail rows to return to virtualized history, so durable-in-view disclosure state must live above those rows. Ungrouped checkpoints retain source order relative to the split via `splitTimelineRenderEntries`. The latch resets during render on session/projection-setting changes, never again in a post-render effect. Mounted continuity tests assert DOM identity across idle/working changes and prepends, plus disclosure recovery after genuine row remounts. Trace-20260804T171706 documented the earlier empty-projection latch bug: 17 tail mounts and 42 unmounts in 11s.

The legacy cold-open/jump-to-latest whole-transcript visibility gate is currently disabled in both list engines for validation against the updated libraries; the retained readiness/handoff plumbing below no longer hides production transcripts. Virtualized rows still defer rich Markdown, and `markdownHydrationWindow.ts` decides which rows may hydrate in the next commit. Preload reaches `resolveMarkdownPreloadEntries(activityRenderMode, visibleCount)` rows past both edges of the viewport, ordered by travel direction, so a row is normally hydrated before it is ever painted; hydration that only starts once a row is on screen guarantees a visible placeholder-to-Markdown swap. Collapsed activity packs more turns into the viewport, so the preload floor is higher (`MARKDOWN_PRELOAD_ENTRIES_COLLAPSED`) and never narrower than the visible range — otherwise a fast upward fling paints skeletons that then remeasure and yank scroll. Scrolling withholds visible rows and meters off-screen preload (`resolveMarkdownPreloadReleaseWhileScrolling`: 2 while collapsed, 1 otherwise). Once idle, visible rows release under `resolveMarkdownVisibleReleaseLimit` (4 collapsed / 6 summary) rather than dumping the entire dense viewport in one commit — an unmetered scroll-end batch was a ~480ms React freeze of `ChatMessage` trees in collapsed traces. Remaining visible rows continue on later idle frames; one-per-row release is still avoided because each partial batch remeasures together.

The first-prompt draft handoff uses the same `ChatViewport` shell before and after session claim, including mobile head/tail/foot spacing, transcript status placement, and composer occupancy. Draft welcome, establishing and session branches share the same keyed `ComposerFoot`: the editor stays mounted and visible, with only its positioning changing from in-flow to overlay. Project/branch draft-target selectors stay unmounted while submission owns the target. The phone draft page projects the authoritative current session and directory immediately, before the navigation mirror's effect materializes the route; a closed draft must never pass through a null-session empty state. The establishing draft paints its pending row without the Markdown pin-reveal hide: that gate is for cold history and jump-to-latest, not a live first prompt whose Markdown is still settling. After claim, generic busy still paints WorkingPlaceholder under the model header (`StatusRowContainer` keeps `isWorking`, including no-part thinking phrases) so the live “what is it doing” line does not blank while Stop stays armed. `RuntimeScopedChatContainer` records the local draft pending identity in the layout phase once that shell commits. A matching message ID in the newly selected session's retained rows then materializes the first session view immediately and seeds `MessageList` pin reveal as complete. Retained pending rows for the claimed session keep that skip even if the committed draft identity missed the same render. The same-frame claim is safe because it presents the pending row committed by this surface, even before a browser paint opportunity. Ordinary cold history and explicit jump-to-latest keep the Markdown readiness gate.

Forced live user-bubble reveals use a CSS mount animation, never an `opacity-0` state waiting for a JavaScript frame. Their mount-time animation decision and wrapper remain stable when the parent consumes the reveal flag, so consumption cannot remount Markdown or replay the entrance. `ChatContainer.composerContinuity.test.tsx`, `MobilePhoneShell.btw.test.tsx` and `message/FadeInOnReveal.test.tsx` guard these handoff boundaries; browser measurements remain necessary for visible frame continuity.

Primary sends reuse the Assistant send flight (`assistants/contactSendFlight.ts`). ChatInput captures the visible composer text before clearing the draft; queue chips can also supply a source. `registerUserSendFlight` in `lib/userSendAnimation.ts` waits for the matching message bubble, finishes its ordinary entrance animation, and flies a fixed-size plain-text stand-in (or a hydrated DOM clone for draft media sends: cloned images switch off `loading="lazy"`, reveal immediately when already decoded, and listen for `load` so they never stay frozen on the `LoadingImage` shimmer placeholder during the flight). The real bubble keeps its layout while hidden. The flight starts on the frame after mount so the send commit does not consume its clock. When the draft hands off to a mounted session, the running flight targets the replacement bubble with the same message ID and keeps its clock. Projected authoritative user rows that arrive with `slim: true` / url-less file parts upgrade those parts in place from the retained pending presentation until the full part lands, and `MessageImageCard` keys by stable image identity (`resolveMessageImageCardKey`) with `loading="eager"` for direct `data:`/`blob:` URLs so optimistic-to-server part ID changes never remount or re-flash the image. The transcript retains scroll ownership: while it moves, the flight keeps its source fixed and updates the destination on its existing easing curve. The wait expires after 1.5s; a late row uses its ordinary entrance and an already-flown message does not replay on remount. `YURI_DRAFT_HANDOFF_CHROME=1` enables the Chrome regression with fast and slow claims at desktop and phone widths.

When sending away from the bottom, the new row can first mount below the Composer. The stand-in holds at the visible source until the row comes up into reach, then starts the flight on the browser timeline while follow-scroll continues. If scrolling never brings it into reach within 600ms, the stand-in is removed and the real row is revealed.

Remote Project sends capture the flight origin and publish the optimistic transcript before remote preparation, then clear the submitted Composer body in the same event. The active draft and its new session share a keyed transcript and status slot. An acknowledgement does not clear text again. On failure, the captured body is restored ahead of any newer edits; if a first send moved the draft to a newly created remote session, recovery follows that draft to its destination.
The remote transcript keeps the same Composer preview, including image parts and their local sources, after prompt acknowledgment. Authoritative parts replace that preview in the same message row.
An accepted remote first send retains the captured Host chat owner through
catalog preparation and dispatch. A late create only selects the resulting
session if the original draft is still visible. Host authority changes still
invalidate the retained operation.

Desktop draft titles, preset chips, and composer attachment strips leave when `draftEstablishing` or `draftSubmitting` starts, not when the real session ID arrives (the underlying draft attachments stay in the store until claim settles so creation failure restores them cleanly). Keeping preset chips or the attachment strip under the establishing editor reserves extra height and makes the editor jump again at claim. `ChatInput.hooks.test.tsx` guards both production welcome conditions and the busy attachment-strip hide, including their return after submission failure.

Chat timeline has no auto-fill geometry state. Streaming shell/tool part commits must not re-run a messages-keyed layout effect that `setState`s a fresh metrics object when height is unchanged — that double-rendered `ChatContainer` and forced a full-document layout next to programmatic `ScrollLayer` writes (Trace-20260805). Auto-follow's content ResizeObserver reads geometry once per callback and skips `scrollTop` writes when already within the bottom tolerance so dual container/content observers cannot double-pin.

The only production chat list path on every platform is TanStack Virtual / `StaticHistoryList` plus `StreamingTailContent` and auto-follow. `ChatContainer` and `ContextPanelSessionTranscript` both use their existing default `ScrollShadow` viewport and enable auto-follow for active views. Legend engine selection, its host, and its dedicated state/scroll bridges have been removed. The old `yuri:legend-timeline=1` value is ignored because no production flag reader or setter remains.

`TimelineList.tsx` and its dedicated algorithms remain in the tree without a production entry. The six `TimelineList.*.test.*` files are temporarily skipped with that reason; default TanStack, shared scroll helpers, mobile history, and `desktop-short` remain enabled. `timelineScrollAnchoring.ts` also contains helpers used by mobile Composer, so it and its shared tests remain intact. `useChatTimelineController` serves the default path and remains active. Entry removal does not change default scroll thresholds, quiet windows, history warmup, or Markdown preload policy. Historical Legend behavior described below documents the retained implementation, not an available runtime option.

The `timelineHistoryAnchorToken` bridge remains active: user-initiated pagination calls `onWillLoadEarlier`, `ChatContainer` increments the token, and `StaticHistoryList` captures its reading anchor before the request changes rows. Despite its name, this is shared default-path protection, not a retired Legend bridge. The two Legend-only bridge assertions in `ChatContainer.hooks.test.ts` are skipped; its default follow, send, status-slot and history-anchor assertions still run.

Markstream CSS enters through `markstream/markstreamTheme.css` in the `components` cascade layer, below Yuri utilities. Its generated `.rounded` and button reset otherwise override the nested legacy card's control radius and muted color. The host also maps `--border` to the complete color `var(--interactive-border)`: the library's bare HSL channels make Tailwind `border-border/80` and `/70` color-mixes invalid, producing `currentColor` edges in light mode. Chromium controls reproduced that black edge with layer-only isolation and restored theme borders with the token mapping. Keep `decorate.ts`'s intentional 16px rounded elevated card, 1px outer border and 1px header-bottom divider. `markstreamStyles.chrome.test.ts` builds both real renderers and library CSS, compares computed styles at 390px with touch enabled in light/dark, checks standalone/global isolation, and replays A→B→A with restored and identical message/part IDs. Run it with `bunx vitest run --project @yuriai/ui packages/ui/src/components/chat/markstream/markstreamStyles.chrome.test.ts`; `YURI_TEST_EVIDENCE_DIR` retains screenshots and `computed.json`. It uses installed Chrome through the shared CDP harness and explicitly skips when Chrome is unavailable; phone WebKit remains a separate device check.

On this experiment branch, assistant Markdown defaults to `markstream-react`. `markstreamReactEnabled` is false only when `localStorage.yuri:markstream-react === '0'`; that opt-out restores the current marked + Shiki + morphdom renderer for streaming and settled `MarkdownRenderer` bodies (assistant text and reasoning). `SimpleMarkdownRenderer` (user, tool, files, changelog) stays on the current path. A per-message error boundary falls back to the current renderer if Markstream throws. TanStack Virtual is the **only** height owner for `MessageList`. Markstream's in-bubble live-node window is **off** (`MARKSTREAM_CHAT_STREAM_PERFORMANCE`: `maxLiveNodes=0`, `batchRendering=false`, `smoothStreaming=false`, `deferNodesUntilVisible=false`, `data-yuri-markstream-virtual="off"`) so placeholders cannot resize a bubble while scrolling. The same host boundary disables the library root’s CSS `content-visibility: auto` and intrinsic-size estimate: disabling the JS node window alone leaves browser-level size substitution active. iOS WKWebView then changes settled bubble heights as they cross the viewport, shifting reading position in both the main transcript and Assistant contacts. Keep `content-visibility: visible` / `contain-intrinsic-size: none` on `.yuri-markstream-host .markstream-react.markdown-renderer`; retain layout containment. The real-renderer browser regression checks cold forward/reverse scrolling preserves total height. Host CSS overrides Markstream's `.image-node__img { max-width: none }` so images use the same `max-width: 100%` / `height: auto` / `object-fit: contain` contract as decorated Yuri markdown (`max-w-full`). List indent matches the previous renderer (`ul` 18px / `ol` 19px / `li` 1px, compact item margins) rather than Markstream's `pl-[calc(13/8*1em)]` plus `li.pl-1.5`. Inline code and fenced blocks use `var(--text-code)` so they follow Settings / dpt scale instead of Markstream's `text-[85%]` and inline `fontSize:12px`. ```mermaid, ```d2, ```d2lang, and ```infographic are language overrides, resolved before `code_block`. Register all four on the same custom-component map so they reuse `MarkdownRendererImpl`. Only mermaid is drawn (`decorate.ts` + Pele SVG). d2 and infographic have no Yuri diagram renderer and stay code cards; do not leave them on markstream's peer shells (`mermaid`, `@terrastruct/d2`, `@antv/infographic` are not installed).

The host still stamps `data-markdown-ready="true"` and records settled height on the outer box. Last Markstream `.node-slot` paragraphs drop trailing margin (same contract as `[data-md-block]:last-child`) so the Running process fold does not inherit extra space. Settled Markstream bodies wrap file-reference path tokens in the React `text` / `inline_code` / `link` overrides (`markstreamFileReferences.tsx`) so the first committed tree already owns the underline structure; existence still stats through `fileReferenceActions.ts` and only then sets `data-yuri-file-link`. Fenced `code_block` nodes are overridden once via `markstreamCustomComponents.ts` (`code_block` → `MarkstreamCodeBlockNode`) and re-render through `MarkdownRendererImpl` (marked + Shiki + morphdom decorate) so chat keeps the compact Yuri code card (`data-component="markdown-code"`) instead of markstream-react's default multi-control toolbar; host props (streaming, variant, popup, file refs) flow through `MarkstreamHostContext`. Nested fence morphdom identity is `markstreamCodeBlockMessageId` (`${messageId}:part-${partId|body}:code:${indexKey}`) — `part` is omitted on the nested renderer so multiple fences cannot share one part-id cache slot, while part id + Markstream `indexKey` still separate multi-part and same-language blocks. `fenceMarkdownFromCodeBlockNode` keeps usable parser `raw` as-is (indent, longer runs, tilde, trailing body whitespace on open fences) and only rebuilds with a content-safe fence marker when raw is missing or not fence-shaped. Rebuilt loading nodes remain unclosed until the parser reports completion, preserving the incremental Shiki path across updates instead of synthesizing a closed fence on every chunk. Host already passes `codeBlockStream={isStreaming}`; the adapter gates nested `isStreaming` on host + node.loading and does not treat the library stream default as a proven blank-on-remount root cause. That single `setCustomComponents` map also owns text/inline_code/link — never register partial maps from multiple modules or later calls wipe earlier ones. markstream-react looks up fenced-block *language* overrides in the same map as AST node types, so the `text` key collides with ```text fences: the registration uses a dispatcher (`MarkstreamTextMapEntry`) that routes `code_block` nodes to `MarkstreamCodeBlockNode` and true text nodes to `MarkstreamTextNode`, otherwise ASCII/plain ```text bodies paint blank. Fenced code path tokens stay Morphdom-only inside that nested renderer (including mermaid fences). Known remaining gaps versus a full `MarkdownRendererImpl` body: no Relay image auto-load / grant path on non-code Markstream nodes, and non-code sanitization is Markstream's `htmlPolicy` rather than DOMPurify + morphdom.

Markstream's `image` override (`markstreamImage.tsx`), attachments, and `ToolOutputDialog` galleries use `useResolvedImageResource`; the legacy marked renderer uses `acquireMarkdownImage` with reconnect retries. Their `lib/runtime-image-cache.ts` entrypoint delegates to `runtime-file-resource.ts`. Electron keeps its native disk cache. Web, hosted mobile, Capacitor and VS Code use `runtime-file-store.ts` (`yuri-runtime-images`, version 1, `meta` / `bytes` stores). The shared brand migration copies same-origin legacy data before opening the store, preserves existing Yuri ownership, and commits copied rows and its completion marker atomically. Failed migration leaves legacy data intact, falls back through the file owner's bounded memory path, and retries on a later acquisition; no partially migrated store is opened for normal writes. Durable capacity is 128 entries / 256 MiB, LRU by access, with a 32 MiB complete-file ceiling. The optional memory tier stays bounded at 32 entries / 64 MiB / five minutes. Display resources have independent lifetimes. Cache eviction never revokes another consumer's active display URL. This store uses no Cache Storage, service worker or third-party proxy; Host HTML private HTTP revalidation is a separate mechanism.

Every acquisition authorizes and resolves its file through the existing stat Query with `fingerprint: true`. The Host/VS Code returns SHA-256 of actual content, not a hash of path/size/mtime. The server owns the bounded canonical-file → filesystem-version → SHA-256 memo (device/inode/size/mtimeNs/ctimeNs); it serializes hashing with a 256 KiB read buffer and checks for changes during the read. Clients compare downloaded bytes to that SHA-256 before committing. Thus size/mtime-preserving edits invalidate through ctime, and existing verified content can be shared across different files without another body transfer. This still relies on truthful filesystem version metadata; filesystems that fail to update ctime on external changes cannot provide that guarantee.

Legacy Hosts without SHA-256 key native in-flight resources by normalized path **and size/mtime**, as well as runtime/auth scope. A still-mounted original view must not cause a fork's newly validated, changed file version to reuse the old native resource. Metadata is checked before joining an existing flight; session IDs never enter the content key. The Markstream native regression in `imageSource.cache.test.tsx` covers delayed stat, concurrent original/fork views, a changed legacy version and a subsequent disk hit.

Native disk hits still await a fresh remote stat before a display URL is published. `yuri-asset://cache/…` identifies the adapter, not whether the acquisition downloaded bytes. Re-entering a session can therefore show loading even with zero body retransmission. This path need not recreate IndexedDB. Retaining a native lease alone does not remove that authoritative wait, and the native protocol does not promise browser decode reuse. Do not introduce a metadata TTL or display an old URL during validation without an explicit freshness contract; image deletion and authorization failure currently prevent publication on re-entry.

Durable blob keys are opaque SHA-256 of the format version, stable runtime key, current credential/header scope and content SHA-256. Neither session IDs, source paths, URLs, plaintext credentials nor process-local generations are stored as keys. Cookie-only clients have a stable same-runtime partition but must pass the current authenticated fingerprint request before any cached body can be read; offline authorization is deliberately unsupported. Relative sources resolve through the existing worktree/session directory and path normalizer before stat. Forks resolving to the same file reuse its bytes; same relative names under different directories are separately authorized and merge only if their actual content fingerprints match. Normal runtime/transport switches release memory/display work but preserve durable partitions. Credential invalidation/logout conservatively clears the image database and the available native disk cache; late writes are fenced by runtime/auth generations and abort signals. New Electron installers expose the gated native `clear` IPC; old installers cannot physically purge their legacy cache through that missing capability.

Browser acquisitions await IndexedDB transaction commit before publishing a Blob URL. Native progressive readers keep independent one-use URLs; once the full body has arrived, its validation/persistence task stays owned through the final display release and settles before retiring the flight. Runtime/auth revocation still cancels it. Quota/unavailable IndexedDB falls back to bounded memory with a diagnostic and retry on a later cold acquisition. A Host without SHA-256 support explicitly falls back to the prior size/mtime memory behavior (legacy Electron disk keys remain supported); no durable browser guarantee is claimed for old Hosts. A runtime without stat support retains the one-use noncached path. Decode/loading UI may recur on remount even when no body transfer occurs.

HTTP/data/blob and already-resolved `/api` image display sources remain browser-owned and outside this cache. Saves can resolve relative `/api/fs/raw?path=...` sources through the shared owner. `data-md-image-source` retains the original source for gallery preview; Enter/Space activate that preview. The `image` language key still dispatches code fences to the code adapter. `useResolvedImageResource` exposes loading/errors, and decode failures retain the existing error UI. `imageSource.cache.test.tsx` exercises the real Hook/asset owner for remounts, concurrent consumers, cancellation, scope/version changes, failure retries, retention limits, native progressive readers, cross-consumer saves/uploads, complete video ranges and oversized streaming cancellation. Existing Electron disk-cache and MobileFilesSurface inline/sheet/fullscreen regressions remain applicable. Transport payload counts in mocked-boundary tests are not encrypted Relay wire measurements.

Row-size scroll compensation uses `lib/scroll/historyItemSizeAdjustment.ts`. It keeps core's first-measure and fully-above-fold re-measure rules, but also compensates fully-above rows while scrolling backward. After load-more, Markdown placeholders above an upward reader hydrate and shrink/grow; core's default skips backward compensation, so every hydration moved the visible messages (real session: 11–13 passive jumps, ~400px per scroll-to-top run). Rows spanning the fold are still never compensated. Smooth-scroll and iOS gesture deferral remain in core.

Row size writes from ResizeObserver are coalesced in `batchResizeUpdates.ts`: LegendList shares one observer and applies `setItemSize` in a `queueMicrotask`. TanStack `resizeItem` batches run in `flushSync` outside the React lifecycle, then verify the explicit history reading anchor against committed DOM geometry. Cleanup flushes pending sizes without forcing a lifecycle render. History virtualization uses `@tanstack/react-virtual` (pinned with `@tanstack/virtual-core`) in end-anchored chat mode: `anchorTo: 'end'`, `followOnAppend: true`, and `scrollEndThreshold` (80px). Jump-to-latest calls `scrollToEnd()`. Core retains its default size-change predicate; the explicit history anchor verification handles delayed above-reader growth after a prepend without changing that predicate.

Opening the Context Panel (or otherwise shrinking the transcript column) must call `virtualizer.measure()` once the column width actually changes: row ResizeObservers are supposed to push wrap-driven height changes, but Electron 41 can skip those callbacks, leaving `itemSizeCache` at the wide-column sizes so later turns paint on top of earlier ones (`shouldInvalidateVirtualizerMeasurementsOnColumnResize`). TanStack uses the unpatched official core. Cold initial offset is bounded by seeded/estimated history height minus viewport height, rather than a `MAX_SAFE_INTEGER` sentinel that requires a range-clamp patch. Cold estimates remain activity-density aware (`resolveTanstackEstimatedEntrySize`): summary ~320px, collapsed ~168px. They do not change with the running average. Timeline measurement snapshots are keyed by `resolveTimelineVirtualizerCacheKey(virtualizerKey, activityRenderMode)` so collapsed and summary geometry never cross-seed.

The history frame is a `minHeight: totalSize` box with padding for the unrendered range (`resolveTanstackHistoryFrameStyle`), not `height: totalSize`: visible rows live in normal flow so sticky headers work, and the live tail is the next sibling — a cached-short row must grow that frame and push the tail down instead of overflowing onto it. Core 3.19 can report negative row starts while holding an unwritable scroll correction; a negative inner margin inside a flow-root preserves this shift without transforms or margin collapse. `scrollToFn` writes `scrollTop` and that minHeight **synchronously** (`applyTanstackHistoryFrameMinHeight`) — deferring to a microtask/rAF desyncs core's end-anchor offset from the DOM and blanks cold session open; writing `height` would re-lock the overflow. Session open pin in `ChatContainer` waits until the transcript gate leaves `hydrating` and re-pins once when message count first goes `0 → N` for that session so deep links do not pin against an empty skeleton.

`useChatAutoFollow` owns following/released policy and composer/content observers, but delegates virtualized bottom writes through `MessageListHandle.scrollToBottom`. The handle returns whether an active list handled the request; normal-flow transcripts retain the DOM fallback. Passive growth uses `reveal: false`; explicit jumps re-arm Markdown reveal. Resume invokes only `goToBottom`, which updates policy and makes one list request. TanStack does not run the outer overflow-toggle/24-frame force-bottom watchdog. User release cancels the core scroll command; virtualizer-threshold anchor restoration also goes through `scrollToOffset`. `ChatHistoryScroll.chrome.test.ts` covers cold entry, prepend/late measurement, jump-to-latest, external live-tail growth, and released reading after growth. iOS gesture checks use its optional native fixture.

`markdownHeightCache.ts` records the height each content string actually rendered at, and the deferred placeholder in `MarkdownRenderer` reserves that box instead of laying out the Markdown source as an invisible spacer. Rendered Markdown is far shorter than its source — fenced code, link targets and table pipes all collapse — so the plain-text fallback overshoots and the swap into real content shrinks the row, which the virtualizer then compensates by yanking the scroll offset. Heights come from `ResizeObserver` entries rather than a measured read, keeping a batch of rows revealing together from thrashing layout, and are recorded only for a settled non-streaming render. Only the rich renderer records and reserves; the simple renderer produces different output for the same source. Every entry is dropped when the column is next measured at a new width, because one width applies to the whole transcript.

Marked parse (segment / heal / KaTeX) runs in the same Shiki worker as highlight (`parse` job). The main thread sanitizes with DOMPurify and patches via morphdom. Short fence-free text stays on the sync main-thread fast path. A worker failure falls back to the main parser so a bubble is never blanked. Streaming sends only uncached tail blocks. Every entry point into the Shiki worker — `highlightCodeInWorker`, `highlightLinesInWorker`, `highlightTokensInWorker`, `parseMarkdownInWorker` — is memoized in `markdownHighlightCache.ts` (`HighlightMemo` constructed in `markdown-worker.ts`) and owns that caching for all callers, including the file and diff surfaces. Keys are content-addressed (language, plus theme name for token runs, plus the code itself) rather than derived from a message or block position, because `markdownCore`'s per-block cache is keyed by part id and block index and therefore misses whenever a message re-segments or history scrolls far enough to evict it. Concurrent requests for the same snippet share one worker job, and the job is cancelled only once every caller has abandoned it, so a row scrolling out of view cannot strip highlighting from a row still waiting on the same code. Failed highlighting resolves to `null` and is never cached, keeping a worker outage retryable.

Open/streaming fences stay off the full `codeToHtml` path until they close. The parse stamps `data-md-stream-fence` on that last `<pre>`; morphdom preserves its highlighted children (`shouldPreserveStreamingFence`) and `highlightLinesInWorker` tokenizes the latest source. `applyPrefixDiffHtmlLines` reuses unchanged leading line spans and only replaces/appends/truncates the suffix (`codeStreamHighlight.ts`). A worker miss advances the latest source as escaped plain text while retaining already highlighted equal prefix lines; failure stays retryable, and stale worker completions cannot overwrite a newer source. Line spans retain literal newline separators so highlighting preserves source text and preformatted height. Closed fences keep the existing full-highlight splice.

A fence whose info string is a `startLine:endLine:filepath` code reference is split by `codeFenceInfo.ts` into the Shiki language id to tokenize with — resolved from the referenced file's name or extension — and the label shown on the code card header. The two cannot be the same string: the id has to be lowercased to match Shiki's registry, and the whole triple matches no grammar at all, so treating it as a language leaves every reference block uncolored under a mangled path. The highlight pass stamps `data-md-label` alongside `data-md-lang` only for references, so plain fences still morph to the markup they had before; `decorate.ts` prefers that label and otherwise parses the `language-*` class marked emits, which is all the synchronous first paint has. A bare `mermaid` fence stays unhighlighted for the diagram pass, but a reference to a `.mmd` file is source and colors like any other.

`ToolOutputDialog` owns image gallery selection and the image-only full-viewport viewer. File image previews (`FilesView`, `MobileFilesSurface` / `MobileFileDetail`) open this same viewer on click so pinch/pan/wheel/zoom controls stay one implementation. Keyed `ImageViewerSlide` children own Relay-resolved image leases, decode state, and fitted dimensions. Mobile mounts at most the current image and its two unique neighbors; promotion retains the neighbor's decoded element and lease. A two-image gallery repositions one neighbor for either swipe direction rather than duplicating a one-use native stream. Every gallery change resets the image to its fitted `1x` transform.

`imageViewerTransform.ts` owns scale-origin, pinch-midpoint, pan, boundary-clamp math, direction locking, overflow handoff, and release classification. Mobile horizontal dragging moves the gallery continuously; downward dragging translates/shrinks the image and fades the independent `MediaPreviewOverlay` backdrop and controls. Above `1x`, image pan consumes movement first; only overflow beyond the image bounds can drive gallery or downward-dismiss motion. Horizontal overflow moves the gallery track at once, with no dead zone, but release pages only after the axis has locked; downward dismissal still starts after a 32px handoff threshold. At `1x`, a gesture locks its axis after movement exceeds tap tolerance; downward diagonals (vertical travel at least 0.6× horizontal) and every single-image drag lock to pull-to-dismiss so it never stalls on an undecided axis. Above `1x`, the first edge pushed past its handoff threshold locks the axis. Release uses overflow distance and the 100ms sample-window velocity to commit or rebound, not total movement through a zoomed image. Gallery track and dismiss offsets are Motion values; release settles them with a critically damped spring seeded with finger velocity toward the target, and gallery selection commits when the spring finishes. A new touch stops the spring and catches the track or dismissal at its current offset instead of being ignored; zoom controls and other input stop it without committing. On mobile the canvas and active image are `touch-none`, and the canvas also cancels `touchmove` through a non-passive listener: Android Chromium resolves touch-action on the compositor against transformed (zoomed) layers and can otherwise start a native pan that `pointercancel`s the drag, which only rebounds. Cancellation rebounds, resize cancels transient motion while reconciling zoom bounds, and unmount cancels pending frames/animations. Reduced-motion skips automatic settling animations. Opening transitions are cancelled on pointer down so they cannot hide a manipulated image; closing transitions reject new pointer gestures. Downward close flushes its final frame before the existing return-to-thumbnail animation measures the target.

Pointer, wheel and spring updates remain ref-owned and coalesce into one Motion `frame.render` step with no React state/resource work per move; unchanged style values are not rewritten, independently of gallery length. The interaction budget is one bounded visual write per display frame (16.7ms at 60Hz, 8.3ms at 120Hz); image fetch/decode is outside the pointer path and retained only for the three mounted slides. `ToolOutputDialog.preview.test.tsx` checks a 1000-item gallery with 100 pointer events, slide identity promotion, pan-to-overflow handoff, cancellation, resize, and animation lifecycle. These operation-count tests do not prove native-device frame rates.

On mobile, a stationary single tap closes at every scale after the 280ms double-tap window, and pinch zooms. A second stationary tap within that window and 32px zooms to `2x` around the tapped point (clamped to image bounds), or restores `1x` when already zoomed, without closing. A mobile close arms a short, coordinate-scoped native capture guard before closing, consuming the browser's synthesized trailing click so the source image stays closed. Pinch, drag, gallery swipe, and cancelled pointers suppress tap close; continuing on one finger after a pinch can pan but cannot dismiss or navigate until a new gesture. On desktop, an empty-canvas click closes the viewer, while image, gallery, and zoom controls retain interaction ownership. Escape closes on every hardware-keyboard surface. The localized close action receives initial focus, the viewer traps focus, and close restores the previously focused element. Desktop double-click, wheel, drag, keyboard shortcuts, resize reconciliation, and the zoom controls share the same `1x` through `5x` clamped transform.

`MessageFilesDisplay` gates Relay image auto-load by known byte size (`imageSource.ts` `RELAY_IMAGE_AUTO_LOAD_MAX_BYTES`, 1 MiB; `imageRequiresManualLoadOverRelay`). Dev-only `localStorage.yuri.debug.simulateRelayImageGate=1` (or `?simulateRelayImageGate=1` if the router keeps it) treats the image gate as Relay without switching the real transport. A slim oversized image defers whole-message visibility materialization and a file-stream (`file://`/host-path) oversized image defers its own byte fetch until the user taps that image's load row. Each gated image is its own compact clickable row (icon + filename + size). Tapping one approves only that image; slim fills still use one `session.message` request, but unclicked siblings stay gated until tapped. `data:`/`blob:`/`http(s)` URLs and unknown sizes never gate, and direct (non-Relay) transports keep unconditional auto-load. Compact user-message images render as square cards: one capped column, or two or more in a two-column row that wraps. `FileAttachment.tsx` owns the pure decisions (`messageSlimImageManualLoadRequired`, `filePartImageManualLoadRequired`, `filePartImageKnownBytes` preferring measured `byteSize` over declared `size`). Markdown images (`MarkdownRendererImpl`) carry no size metadata and stay auto-load; the full-screen viewer keeps its own Relay-resolved loading because it only opens on explicit click.

After a user send, the legend timeline enters `anchoring-new-turn`. `beginOptimisticSend` marks the pending send **before** it inserts the optimistic user row, so MessageList's render-phase consume sees the pending count on that same insert (ChatInput paints the row well before `sendMessage` runs). Pending is the send signal: consume parks the current last user row even if a sibling or earlier paint already recorded that id. MessageList passes that live `nextAnchorId` into the list on the same render — waiting on `useState` lets end maintenance pin the just-sent row to the bottom for a frame. The consumed id is remembered at module scope (`userSendAnimation`) so a React Strict Mode remount — fresh component state, pending count already zero — can re-latch the same send instead of treating the transcript as a session swap. That latch is not last-read memory: the primary list delayed-clears it on leave (`queueMicrotask` after layout unmount) so a same-turn remount can still peek and a later reopen cannot park on the old user row instead of `initialScrollAtEnd`. Idle renders and secondary transcripts (context panel `enableSendPark={false}`) must not consume or clear that remount latch. Occupancy is a trailing list item after that last turn (`resolveReplyReserveUpdate`: leftover of the chrome-aware middle window, capped at 40% of the list viewport, `getFixedItemSize` so the virtualizer can park immediately), not a `minHeight` on the turn and not a footer — collapse, hydration, and streaming keep writing the row's natural height through `resolveShrunkItemSizeUpdate`. On immersive mobile the list is the full screen, so usable height subtracts the measured header (safe area + floating nav) and footer (composer inset + tail); the parked row sits just below that header. There is exactly one bottom inset in that math — the measured footer. `TimelineList` previously also took a `composerOverlayHeight` prop that `resolveUsableViewportHeight` and `getAnchoredTurnMetrics` subtracted on top of the footer; every caller passed `0`, so it was a second name for the same quantity and an invitation to double-count it. `endInsetHeight` is now the only one. The hole is the live edge — there is no further downward scroll room under it. Distance, the scroll-to-bottom pill, and `--yuri-native-composer-dock` all read that parked offset (`data-yuri-timeline-park-end`), not `scrollHeight`. **That published offset is bounded by the scroll room that actually exists** (`resolveParkedLiveEdgeOffset` with `resolveMaxScrollOffset`). Because the hole is capped at 40% of the viewport, it is routinely smaller than the window the anchor offset asks for: on a phone (viewport 852, header 135, footer 290 ⇒ usable 427, cap 341) the scroller stops 86px short of the ideal offset right after a send and 46px short a few tokens later, closing only once the reply is ~120px tall. Publishing the ideal there let the platform silently clamp the park scroll and then reported the resting viewport as 86px from its own live edge — past both the 40px re-arm band and the 80px pill threshold — so the scroll-to-bottom control appeared at rest and the at-end re-arm was withheld until the reply grew, then both flipped. The one-shot park *scroll* deliberately still targets the unbounded ideal, since the scroller clamps a too-far target itself while a content length that has not counted the fresh hole yet would park short and stay there. **Nothing corrects the position toward the parked edge on scroll.** The hole makes that offset the end of the content, so the scroller's own bounds hold it and a touch surface keeps its native rubber-band; a per-frame correction read iOS overscroll `scrollTop` (which passes the maximum mid-bounce) as "scrolled past the edge" and wrote scroll under a live gesture, felt as the transcript fighting the finger. Slack below the edge only opens as the reserve is being dropped, which returns to `following-end` regardless. Live status (`StatusRow` / 正在发送消息 / 思考中) stays inside the newest turn row so the reserve cannot push it to the bottom; the legend footer keeps only questions, permissions, and the composer inset. The working hint uses the same last-assistant `hasConfirmedFinalBody` settle as Changes chrome and unmounts in that commit (no 600ms step-gap linger), so it cannot flash after the turn is already done. The spacer starts as that capped hole and shrinks as the turn grows; a same-row collapse that would reopen it or overflow (`isReplyReserveOverflowing`) drops the reserve, clears the remount latch, and returns to `following-end`. Jump-to-latest returns to the parked offset and keeps the hole. A taller usable viewport (keyboard dismiss) keeps filling the hole up to the cap instead of dropping the park; an unmeasured (`0`) viewport must not wipe an already-seeded reserve. The list parks the row `CHAT_LIST_ANCHOR_OFFSET` from the top once per send (`reserveId` is the user-message id, so an ungrouped `msg:` row becoming a `turn:` relatches the spacer instead of treating that as a collapse). Composer send re-arms follow so a send from mid-history still parks. The TanStack fallback still force-pins to the bottom on send.

On mobile, history availability is owned by QueryCache / TranscriptRepository pagination (`SessionHistoryBoundary`: `unknown` / `has-more(cursor, loadedTurns)` / `exhausted(loadedTurns)`). `ChatContainer` reads it through `useSessionTranscriptPagination`, so a boundary-only repository commit re-renders the container and converges the history entry immediately without a broad child-store subscription. A `has-more` boundary enables the localized load-older action; `exhausted` removes it; `unknown` renders nothing — never a speculative placeholder or spinner, with background initial/SWR pulls owning convergence to a known boundary. `historyMeta` derives straight from the boundary: unknown → `complete:false`/`canLoadEarlier:false`/`limit 0`; has-more → `canLoadEarlier:true` + `loadedTurns`; exhausted → live `complete:true` + `loadedTurns`, and the assistant archive (when present and incomplete) may still page after live exhaustion. The button exists only while `canLoadEarlier` is true or a real user-initiated loadEarlier mutation is in flight; that flight keeps the button painted so its spinner has an anchor. Load-more busy stays mutation-owned: background ensure/SWR loading never paints or busies the button, and repository request state contributes loading/error to transcript hydration only — never cursor/complete/limit facts. Timeline `historyMeta.loading` (the concurrent-page wait gate in `fetchOlderHistory`) is repository/sync load state `|| assistantHistory.loading` only (`resolveChatHistoryPaginationLoading`); stuck background loading must never block user-initiated `fetchTranscriptPreviousPage`. The context-panel transcript derives its load-older entry the same way (`resolveContextPanelHasMore` on repository pagination for the same scoped session), and its button spinner stays mutation-owned; both surfaces call `fetchTranscriptPreviousPage` for live prepend. An explicit history interaction holds auto-follow released through its keyed viewport restoration, so TanStack transition and measurement scroll events cannot claim bottom ownership during the transaction. When a prepend crosses `MESSAGE_LIST_VIRTUALIZE_THRESHOLD`, `StaticHistoryList` captures the first visible message from its normal-flow DOM during render. Its layout effect brings the same keyed virtual row into range and restores the message's exact viewport offset before paint. This transition-local correction runs at most once and keeps TanStack core as the owner of ordinary virtualized prepend and measurement compensation.

`MessageHeader` keeps model and agent metadata on one line through pending-to-authoritative identity changes: nested flex items can shrink, model text truncates, and the nonwrapping agent badge is capped at half the available header width. Long identities must not change the header height between replay frames; the Chrome continuity test covers desktop and phone widths.

### Mobile chat header collapse

The phone chat header (`MobileDetailNavigation collapsible`, found through `.mobile-chat-screen > [data-yuri-collapsible-header]`) owns no state. `useMobileComposerSwap` mirrors the single composer swap state onto it on every publish (`mobileHeaderCollapse.ts`: same progress, phase and rest; compact = collapsed), so header and composer cannot disagree. Readers move top to bottom, so toward-bottom travel ignores the collapse until the viewport is within `COMPOSER_SWAP_RETURN_ZONE_PX` of the live edge; inside it the return is progressive and lands expanded exactly at the edge. A release that was reading downward outside the zone never commits an expand. Away-from-bottom travel is unchanged. Motion is paint-only (`--yuri-mobile-header-collapse`); the transform exists only off the expanded rest so menus inside the header keep their containing block.
# Explicit Remote Project composer boundary

When mounted under `HostRuntimeProvider` with a remote Location, `ChatInput` adds
the host indicator and feeds unsupported/offline/connecting/degraded states into
its existing `submissionBlocked` admission gate. The composer body remains
mounted so connectivity changes do not erase input. The outer remote boundary
owns the one-host subscription; local text edits do not read host status or
enumerate catalogs. Local composers retain their existing presentation. Compact
uses the provider's scoped service rather than the singleton client.

This boundary is not a substitute for location-scoped drafts, delivery, queues,
catalogs and transcripts. The integrating view must supply the correct provider
and scoped state; an unscoped global-store fallback is not a remote implementation.

## Session switch transition

`sessionSwitchTransition.ts` owns the entrance motion when switching between primary chat sessions (local `React.Activity` cached views, cold-materialized views, new-session drafts, and remote project sessions). Switching advances a monotonic `transitionToken` in `ChatContainer` / `RuntimeScopedChatContainer` / `RemoteChatLocation` without delaying mount or commit. `useSessionContentTransition` runs in layout phase before paint via Web Animations API with `fill: 'none'` (`180ms`, `cubic-bezier(0.22, 1, 0.36, 1)`, `opacity: 0 → 1`, `translate3d(0, 10px, 0) → translate3d(0, 0, 0)`) on the content wrapper rather than the composer foot during active transcripts, so no residual `transform` stays on the DOM and `position: fixed` / `position: sticky` containing blocks remain intact. In-place draft promotion (`promotedViewKeys` / `claimedDraft`), initial app mount, phone secondary pages (`explicitSession`), and `prefers-reduced-motion: reduce` skip the motion. Hydrating skeletons fade softly (`120ms`, opacity-only) without consuming the content token so the transcript still enters cleanly once messages arrive. Desktop `Header` pairs this with a `160ms` (`5px`) session-title entrance keyed strictly by session identity (never on same-session renames).
