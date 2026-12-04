# Assistant UI

## Floating Assistant workspace

`assistant-workspace.css` is loaded eagerly from `index.css`. The Assistant
workspace and phone catalog own a locally bundled Telegram Web K line-art
wallpaper (source and separate asset license in `assets/assistant-wallpaper/`).
The repeating tile is 504 × 1036 CSS pixels, preserving the artwork's aspect ratio.
`index.css` owns its asset URL through `--assistant-wallpaper-pattern`, so the
flattened stylesheet resolves the image from the same entry in dev and builds.
The canvas retains `surface.background`. Contact/header panels and incoming
bubbles use that theme background mixed in sRGB: 6% white in dark mode, 3% black
in light mode, with no accent tint or color-space conversion. Light elevation is
role-specific: panels use a 4px/12px shadow at 12% foreground, composer
material uses 3px/10px at 14%, and name/date tags use 1px/3px at 10%. The
contact transcript applies the same 1px/1px drop shadow at 16% to message
silhouettes and contact cards, including in Electron Mini Chat. Dark mode
disables these shadows. The mask's faint lines use muted-foreground and
primary theme tokens; no runtime image fetch, timer or canvas rendering is used.

Desktop uses an inset rounded contact panel with transparent transcript/composer
surroundings. The workspace has no right inset, keeping the transcript scrollbar
at its right edge while message/composer content retains its own padding.
The desktop workspace and conversation pane have no bottom inset: the scrollport
fills the entire canvas. `--assistant-workspace-inset` (1rem, 0.625rem below 900px)
instead gives the catalog its own block margins and the overlay footer its bottom
padding. Input material and catalog still align, but messages scroll behind and
below the floating composer. Its shadow fits inside the pane without changing
overflow clipping. Phone safe-area and Mini Chat composer spacing are unchanged.

The desktop and phone workspaces opt into `AssistantConversationSurface.overlayComposer`:
the footer is an absolute overlay, and the transcript scrollport extends behind
it to the pane bottom. Only the composer column receives pointer events; the
transparent gutters pass scrolling through. `useAssistantContactAutoFollow`
measures the footer's layout height once on attachment and on border-box resize,
publishing `--contact-composer-height` without React state or per-keystroke work.
The scrollport reserves that height as bottom padding, preserving a fully visible
latest message and the existing 48px status slot. Composer resizing uses the same
follow/reading-anchor owner, never a second scroll writer. Sticky avatar rails
clear the overlay as well. Mini Chat retains the flow footer.
On desktop and phone the sticky avatar rail uses a 0.5rem bottom inset: the scrollport's
composer-height bottom padding already lifts its sticky boundary above the input.
Adding composer height again would leave a full extra footer-height gap.
Phone uses the same measured inset and existing keyboard viewport owner. Its
composer host and home-indicator surroundings are transparent; a footer scrim
fades over the upper 3.5rem and footer from transparent to 95% canvas opacity
without fully hiding messages below. The input material is opaque without an
added border, keeping transcript text from competing with the draft; the phone
name pill is 94% opaque with a subtle outline. The phone header owns a separate
full-width scrim extending through the top safe area plus 10rem, fading from 95%
through 80% and 45% to transparent below the name. The native
keyboard transition curtain below the composer remains separate from this scrim.
On phone the active Assistant tab puts the wallpaper on the non-scrolling
`MobileTabsRoot` shell, covering page gutters and the dock area for long or short
lists. The catalog is transparent, with independent contact-row surfaces rather
than one enclosing card; other tabs retain their own canvas. The conversation
header is only a centered live avatar and pill-shaped name, clickable to open that
Bot's Settings; its background is a fading theme-canvas scrim, not a card or drop
shadow. It omits last-contact/typing text, gear and Mini Chat actions (Mini Chat
remains in contact menus). Phone navigation retains Back independently of the
identity control. The transcript reserves space beneath the overlay on both layouts.
Back's center aligns with the 56px design-point-scaled avatar, not the combined
avatar/name height; its 40px shared button and safe-area owner remain unchanged.
Back uses the shared `mobileGlass` / `mobileIcon` Button material. Assistant's
focus resets exclude `.yuri-mobile-floating-action`, preserving glass fill,
reflection, backdrop blur/saturation and focus tokens. Assistant glass actions,
including the catalog add button, keep the shared shadow in both themes without
local material overrides.
`yuri-assistant-mobile-header` owns the phone header layout and material tokens
on the header itself, not through workspace ancestors. The native IME mirror
clones only that header, so its centering, Back alignment, name fill and scrim
remain identical without copying the page or changing native tap-index paths.
The Assistant header disables the shared navigation's `::after` fade, leaving
only its own short `::before` scrim in both live and mirrored headers.
The desktop scrim sits flush with the workspace top and is 4.5rem tall, fading vertically
and through an alpha mask over its left/right 20% edges; the avatar/name
control keeps a separate 0.5rem top gap (below the system safe area on phone).
The desktop workspace also exposes window-drag segments at `--yuri-header-height`,
only over chrome with no behavior of its own: the two flanks beside the header
identity (`AssistantDragSegment`, sibling elements, so they never overlap the
identity button) and the catalog header row, whose add and mark-all-read buttons
carry `app-region-no-drag`. Header-less desktop states (loading, unavailable,
onboarding) use one full-width strip. Phone renders none of them.
Only its dark-theme avatar has a silhouette drop shadow; light-theme avatars
have no filter shadow. Light surfaces use their role-specific elevation tokens. Keyboard focus
retains an explicit outline. Incoming bubbles use the panel surface here; outgoing
bubbles retain their avatar-derived fill. Other app tabs and Settings keep their
existing surfaces, and Mini Chat keeps its existing shell.

Session, Bot and scheduled-task contact cards share the incoming-message panel
fill, opaque at rest and on hover. Hover mixes that fill with 6% black in sRGB
for a subtle darker state, never a translucent interactive overlay.
Outside the wallpaper workspace, the shared card fill falls back to the same
muted surface as incoming text. Focus rings and card navigation are unchanged.

Workspace/pane frames remain `overflow-clip`. Only the catalog/transcript (or
the existing phone page) owns scrolling. Contact identity, row keys, read markers,
failure/retry, menus, swipe, composer sizing and keyboard ownership are unchanged.

## Telegram-style contact geometry and composer motion

`ContactMessageBubble` owns the text bubble's entire filled SVG silhouette. Body
and tail use one closed path, not a separately attached triangle or overlapping
paint layers. Resize observation updates that path without React state or frame
work; unrelated renders do not remeasure it. Consecutive messages from the same
sender and turn share 8px gaps and joined-side corners; only the last bubble has a tail.
The compact bottom-right timestamp reserves inline space on the final text line.
No delivery/read checkmarks or sending label are rendered. Existing failed-send
indicators and retry snapshots remain unchanged. User fill still follows the Bot's
avatar palette; incoming text uses the theme's muted surface.

`contact-message-bubble.css` defines one shared contact column for messages and
composer: desktop 45.5rem (Telegram's 47.5rem container minus its two 1rem insets),
bounded by available space; mobile retains its 42rem cap. The scroll owner publishes
the actual native scrollbar width so the footer has the same usable width and
horizontal center as the transcript, including classic desktop scrollbars.
Desktop uses the UI-label body size, 24px message avatars and 40px composer rails;
mobile retains the Markdown size, 32px avatars and 48px rails. Message body leading
is 1.65 times the current font size on both layouts, including inherited Markdown
text; composer metrics and compact timestamps remain unchanged. Header, catalog
and primary Chat sizes are unchanged.
Within contact bubbles, lists use 1.5 leading and 0.15em item margins; prose uses
0.5em paragraph spacing. List paragraphs do not add another margin, and final
lists have no trailing margin. These scoped overrides cover both Markdown engines
without changing primary Chat's typography.

Consecutive incoming rows from the same sender and turn share one
`data-assistant-contact-group`, including all card, file and text rows. One avatar
occupies a bottom-sticky sibling rail spanning the entire group, 8px above the
transcript's composer-reserved bottom edge. Its containing block is the group, never just its last
message: the avatar stays above the composer while any of that group remains in
view and leaves when the group leaves. Prepends adopt a surviving member's group
key so adding the earlier card does not remount its existing reply/reading anchor.
All three card types use `--contact-bubble-radius` (1.125rem) on all four corners,
matching the large corners of text bubbles on desktop and mobile. Cards have no
tail. Their fixed size, padding and navigation contracts remain unchanged.
Non-tail SVG corners use circular arcs, matching the cards' CSS `border-radius`
geometry; a quadratic curve through the corner does not produce the same contour
even when its nominal radius is identical. Joined message corners retain their
smaller radius, and the tail remains part of the single closed silhouette.
Attachment images (cached and legacy), Markdown images in both renderers and
their loading frames also use `--contact-bubble-radius`, without tails. The frame
and actual image bounds share that radius through loading, success and failure;
reserved heights, intrinsic aspect ratios and preview activation are unchanged.

Group spacing is owned by the outer group, not its first message: incoming replies
start with 16px clearance, and a new outgoing turn starts with 24px. The first group
and date separators retain their own spacing. Message parts and same-turn rows
use 8px gaps. A first-row margin reset therefore cannot collapse two turns together.

Active inline contact composers opt into `ChatComposerSurface.animateResize`.
Its memoized material leaf owns the existing shared surface paint. On a real size
change, Motion animates only the paint's bottom-origin `scaleY` and the input
shell's translation over 200ms. Layout height and glyph scale are never animated;
bottom-aligned attachment/send rails receive no transform. Interrupted growth
starts from the current visual pose. Reduced motion, deactivation and unmount
stop animations and clear text transforms. Default consumers do not mount this
leaf or its observer. Text editing, reference overlays, focus, IME and max-height
textarea scrolling remain with the existing composer.

Focused tests cover the single silhouette, no remeasurement on 50 parent renders,
transform-only growth/retarget/cleanup, smooth return-before-flight, cancellation,
and unchanged request timing. Development-browser checks measured equal message
and composer bounds and zero action-icon drift across 50 input events. This is
not production-build timing or native-device keyboard/animation acceptance.

## Inline composer geometry

`ChatPromptComposer` derives the inline single-line height from the textarea's
computed line height, vertical padding and minimum height, rather than a fixed
48px baseline. The same metrics determine multiline alignment, allowing native
design-point scaling to retain centered single-line text.
Scroll-height rounding alone must not mark a single line as grown. Stacked Chat
composers retain their existing sizing. Only mobile inline Assistant text uses a
`spacing-2` left inset instead of `spacing-3`; the reference overlay shares that inset while
desktop spacing, vertical padding and action rails remain unchanged.

## Mobile settings save navigation

After a successful Bot configuration write, `AssistantsSettingsPage` emits the
localized saved notification and calls its optional `onSaved` owner callback.
`MobileAssistantSettingsPage` uses the existing route Back action; the mobile
Settings split editor returns to its Bot list through the existing stage/history
handler. Failed writes and validation errors keep the draft/editor open without
navigating. Desktop Settings does not pass this callback and stays in its editor.

## Settings scheduled-task list

Each available task is a normal-flow shared `Button` row containing its name,
schedule and execution status. The row itself owns navigation and keyboard focus;
no invisible button overlays its content. Unresolved associations and failed reads
do not add a verification notice or retry row. Existing tasks stay visible after
partial/refresh failures, and a failed read never becomes the successful empty
state. With no available tasks after a failed read, the group is omitted. Query
fallback and automatic refresh behavior remain unchanged across shared runtimes.

## Desktop Mini Chat

Direct-connected Electron surfaces expose Open in Mini Chat in each contact's
context menu and the conversation header. Double-clicking a desktop contact, pinned
or ordinary, opens the same window. Native main reuses the existing Mini
Chat window lifecycle and deduplicates by runtime plus Assistant ID, independently
of ordinary session windows. Reopening restores/focuses that window and retains
its pin state. `MiniChatWindowHeader` owns shared drag regions, native controls,
Pin/Unpin and Open in main window for both conversation types. Pin state is native,
per-window and not persisted across closing. Failed actions retain the window and
report an error; failed native navigation destroys the partially opened window.

`AssistantMiniChatLayout` renders the existing contact transcript/composer for the
explicit URL Assistant ID, not a persisted selection or an OpenCode Session. It
reuses capability/snapshot/contact Queries and their event reconciliation; it does
not mount session bootstrap, draft creation or worktree discovery. Deleted contacts
and disabled/unsupported Hosts remain unavailable rather than selecting another
Bot; failed initial reads offer retry. Session-only model/new-chat shortcuts do not
change Bot settings. The contact-list pin and native always-on-top pin are separate.

Contact cards use the optional `AssistantCardNavigation` context to open the exact
session, task or Bot in a primary window on the same runtime without closing Mini
Chat. The header's main-window action closes Mini Chat only after successful
handoff. If no matching primary window exists, main creates one at the target
route instead of redirecting another Host's window. Ordinary Assistant surfaces
retain their existing card navigation. Web, VS Code, hosted/mobile/Capacitor and
Relay connections do not expose this native window capability. It requires an
updated desktop installer (main IPC), not only a UI OTA.

Focused UI/native tests cover fixed contact identity, failed reads/actions,
pin serialization, card handoff and shortcut isolation. The real-macOS Electron
evidence fixture runs production native Mini Chat functions, preload and shared
header through both Vite HMR and bundled `yuri-ui` origins; it verifies actual
always-on-top state, unpinning, deduplication, close cleanup and primary routing.
It is not a full live Bot/backend, signed-installer, visual-material or Windows/Linux
acceptance test.

## Pinned contacts

Desktop right-click and mobile long-press share `AssistantContactMenu` with Pin / Unpin,
Edit and Delete. Mobile rows retain their existing swipe edit/delete actions.
`AssistantPinnedContacts` displays the single pinned Bot above ordinary rows as a
centered 64px face in a tile capped at 112px wide, with a truncated name, live working dot and unread badge. Pinning
another Bot automatically replaces the previous one. The region shares the catalog scroll owner; no separate card, heading or
scroller is introduced. Selection uses the existing neutral theme surface.
The mobile catalog removes the pinned group's top padding and uses a 4px tile
top inset; desktop retains the 8px group and 12px tile top insets.

`partitionAssistantContacts` selects the Host-owned pin; legacy multiple-pin
snapshots display only the latest `pinnedAt` (source order breaks ties), returning
the remaining contacts to ordinary rows. Ordinary rows keep message-recency ordering.
Unpinning restores that ordinary position. The authoritative source catalog,
Settings/share default order, and navigation's latest-contact avatar are unchanged.
The at-most-100-contact snapshot is partitioned/sorted only when its array changes;
there are no new history requests, timers or broad live-status subscriptions.

Pin mutations send only `{ pinned, expectedRevision }` through the existing PATCH,
then cancel pre-write snapshot reads and fetch the complete captured-runtime catalog
so both owners' pin states and revisions update together. No optimistic movement
occurs: failure retains the previous layout and reports a translated toast.
If the write succeeds but reconciliation fails, the prior snapshot remains until
the existing snapshot refresh recovers; retry/conflict never fabricates an unpin.
Host persistence and existing snapshot events reconcile other clients. Legacy Hosts
omit `pinnedAt`, so their pin action is unavailable rather than an unsupported write.
Web, Electron, Host-backed VS Code, hosted mobile and Capacitor share this behavior;
standalone VS Code retains its existing unsupported-Assistant capability.

`AssistantPinning.test.tsx` covers the real context menu, large-face presentation,
navigation, legacy Hosts and failed-write retry; `assistantPinQueries.test.ts`
covers minimal PATCH payloads, complete runtime-scoped reconciliation, cancelled
pre-write reads, failed refresh retention and stale completions. Service tests
cover single-pin replacement across clients, the database uniqueness constraint,
v14/v15 migration without changing unread state, conflicts, malformed input,
replacement/migration rollback, persistence across restart and deletion.
Browser component-fixture checks use production CSS for right-click, touch
long-press, pin/unpin, failure retention, light/dark and 320/390px avatar bounds;
installed-shell and physical-device acceptance remain separate.

## Per-Bot message channels

Each saved Bot's settings ends with `AssistantChannelsGroup`, after scheduled tasks.
The shared labelled **Message channels** card shows a 2×2 grid of brand entries:
WeChat, WeCom, Feishu and DingTalk. Brand marks are bundled SVG assets with an
upstream source and license in `packages/ui/src/assets/brand/channels/`; only those
assets carry brand color, while tiles, dialogs and status use semantic theme tokens.
Opening an entry mounts one `AssistantChannelDialog`; no channel query or polling
runs while the dialog is closed. The dialog supplies the Settings workspace scope;
credential fields stay full-width and left-aligned rather than using the compact
right-aligned value grammar.

The WeChat entry reuses the existing QR login, scan/verification, transfer,
disconnect, delivery-unknown retry and error presentation inside its dialog. Its
personal-account long-poll protocol is unchanged and is not presented as
streamable HTTP. Dynamic Bot channel rows are not global Settings search entries.

WeCom, Feishu and DingTalk share the platform channel contract in
`queries/assistantChannelQueries.ts`:
`/api/yuri/assistants/:assistantID/channels/:provider` (provider `wecom`,
`feishu` or `dingtalk`). `GET` returns
`{ provider, status, error, configured, clientID?, ownerID?, hasSecret, transport }`
and never returns a secret. `PUT` saves `{ clientID, clientSecret?, ownerID, language? }`
and starts platform authentication. An omitted secret preserves the saved one only
while `clientID` is unchanged; a first save or a changed client ID requires a new
secret, so reusing the old account credential is impossible. `POST /retry` only
reconnects, and `DELETE` disconnects and removes the configuration. `PUT`/`POST`/`DELETE`
return the same snapshot shape (or `204` followed by a refetch), except discovery
which returns `{ ownerID }`. Saving never reports
`connected`: only an authenticated platform snapshot does. The channel uses the
platform's native long-lived connection, not MCP streamable HTTP. The backend
adapter is intentionally outside this UI contract.

Each platform form requires one platform identifier, one secret and a non-empty
`ownerID` restricting access and proactive delivery to one private-chat sender
(WeCom `userid`, Feishu `open_id`, DingTalk `senderStaffId`). If blank, Save stays
disabled and the user can explicitly start automatic discovery after entering
credentials, then send the robot a private message. `POST /discover` temporarily
connects without saving credentials or executing the message, and fills the first
private sender ID for user confirmation. It expires after 90 seconds; credential
edits, manual owner edits, cancellation, dialog unmount and runtime switches abort
the request. Late/aborted results never overwrite the form. The existing stored
secret may be used only for the unchanged account. Successful configured Save
shows a localized success notification and closes the dialog; failure leaves the
form open. This means persisted configuration, not proof of platform connection.
Its subtitle explains the restriction and how to obtain the correct
ID, with a platform-specific official documentation link opened through the shared
external URL helper. Group chats and multi-sender allowlists are unsupported. All
channels on the same Bot share one conversation context.
Channel-originated replies return only to their source channel; only messages
without a channel origin proactively push to eligible bound platforms.
Configuration dialogs show the title and configuration fields without protocol or shared-context introductory
paragraphs; connection errors and destructive confirmations remain visible. Secrets use password inputs,
stay in component memory only, are never written to browser storage, logged, or sent
back by `GET`; an existing secret is shown only as `hasSecret`. Both channel panels
are keyed by runtime transport, Bot and channel; the dialog subscribes to runtime
endpoint changes and the platform form also clears its unsaved secret as soon as the
runtime generation changes, before any mutation.

Status polling is dialog-scoped: `connecting` polls every 2 seconds, `connected`
and `reconnecting` every 15 seconds, and other states do not poll. The query is
keyed by runtime transport, Bot and provider with `gcTime: 0`, so unmounting the
dialog drops pending work. `disabled` and unsupported hosts show explicit messages
without credential forms; the development-build copy tells users to use a release
build or enable channels in the host configuration before reopening the dialog.
Fetch failures preserve any cached snapshot instead of rendering a fabricated
disconnected form. Platform error codes map distinctly: `delivery_unknown` says a
reconnect will not resend the message, `connection_replaced` discloses the session
takeover, and `account_in_use` points at the other binding instead of being reported
as a network failure.

Unconfigured enterprise channels also expose local `transferSources` with Bot
name, client ID and revision. The panel offers matching sources using the existing
WeChat move button, discard warning and explicit confirmation, not an implicit
overwrite on Save. `POST /transfer` sends only `{ sourceAssistantID, revision }`;
the secret remains Host-owned. Cancel performs no mutation; changed revisions
disable a stale confirmation, and runtime switches clear it. Success reconciles
both source and destination runtime-scoped channel Queries. Cross-process lease
conflicts are not bypassed, and other accounts/providers remain bound as before.

Host-backed web/desktop/mobile use the same routes; standalone VS Code and older
unsupported Hosts show an explicit unsupported state. See the backend
`assistants/weixin/DOCUMENTATION.md` for existing WeChat permissions and delivery
semantics. No new App deeplink or native SDK integration is included.
Host-reported `disabled` is distinct from disconnected/unsupported: it shows an
explicit disabled message, offers no channel actions, and does not poll. Development
Hosts disable the channel before opening channel storage; this is not a UI-only gate.

Unbound Bots also show local WeChat connection candidates by the current owner's name.
Moving requires a separate confirmation that discloses discarded pending messages
and unsent replies; it sends the selected source ID and binding revision, not a
freshly inferred default. A changed revision disables the old confirmation and a
runtime/Bot switch clears it. Success refreshes all mounted channel queries on the
captured Host, so the old Bot cannot retain a cached connected state. Cross-app
bindings cannot be moved with local credentials; the conflict copy asks users to
unlink in the owning application before scanning again.

## Creation and session return

The phone Schedule root header offers a zero-height anchored Bot shortcut. It
selects the pinned contact using the existing latest-pin/tie semantics, or the
first contact in the authoritative snapshot catalog when none is pinned (not
message-recency order or the previously selected contact). The existing snapshot
Query supplies only ID, name and avatar seed; unknown/disabled/empty catalogs show
no shortcut, while a failed refresh retains its known target. Clicking its face
or copy calls the existing mobile `openAssistant` route, preserving Schedule as
the Back destination. It opens no creation dialog and sends no automatic message.
Inactive tabs, covered pages and an open task editor unmount the shortcut observer
and live avatar. The saved avatar uses the existing motion/visibility runtime in
`idle` with `animateIdle` for the seven-second greeting and a one-shot double blink.
Capsule entrance, hold and exit retain the same renderer and ordinary idle player;
the default up-right rest face enters ordinary idle through its native pose bridge
with open eyes, and only then plays the double blink. It never hides the initial
turn behind a blink or enters the working state. After the capsule returns, the
existing springs ease it to rest and release frame work, respecting reduced motion
and saved animation-off preferences. The capsule sizes to its copy rather than a
fixed track, keeping only the explicit avatar gap and trailing padding.

Creating a Bot forwards the current UI locale to the Host. The Host stores its
single welcome message in the contact transcript and returns its preview in the
creation DTO; the UI does not inject a fake user prompt or repeat it on mounting.

Phone session-card navigation captures the originating Assistant ID and root tab
in the mobile chat route. Header, system, browser and gesture Back restore that
contact instead of dismissing to the catalog. The immediate Assistant underlay
stays mounted and inactive, preserving its draft while the worker is open. Nested
chat, replacement and `/btw` routes retain the return target; tab/runtime changes
discard it. An unvisited worker parent cannot displace this explicit entry point.
Desktop/iPad and standalone VS Code keep their existing session/URL navigation.

## File resource ownership

`assistant-attachment-cache.ts` is a descriptor/error/display adapter over `runtime-file-resource.ts`. Its former independent body LRU and Assistant body databases (both Yuri and legacy brand namespaces) are retired; disposable bodies are deleted without blocking operations and are never imported into the shared store. The shared file owner verifies size/SHA-256 and owns singleflight, retention budgets, persistence and independent cancellation. Display URL leases and pending UI state remain in the Assistant adapter. Bearer descriptors can persist in the shared store; cookie-only descriptor reads retain their previous process-local authorization behavior. Captured scope/bearer tags allow explicit forget to remove the matching durable bytes, while runtime switches preserve durable partitions. Auth changes cancel live reads. The existing descriptor/upload limits and error codes remain protocol rules, not cache-budget rules.

Confirmed Assistant uploads seed the shared content owner after the real PUT and descriptor validation. Native incoming shares import staged local bytes once; forwarding/sending still performs the actual destination operation. Cross-consumer tests cover imported bytes → file reads → descriptor reads without another source transfer, persistent A→B→A recovery, failed writes, integrity checks and cancellation of one concurrent reader.

## Video and fullscreen save

Contact video attachments open the shared native-video preview. Descriptor-backed
videos acquire bytes through the existing attachment cache only after Preview is
pressed; their blob lease lives with the row. Legacy direct URLs and Markdown
video-file links use the same `ToolPopupContent.video` contract. The global preview
flag includes video. Every fullscreen preview hosts its own save sheet, including
image long-press, so contact conversations do not require a `ChatContainer` host.

## Hold-to-talk input

Mobile contact composers reuse the memoized `HoldToTalkComposer` shared with primary Chat: hold an empty textarea to record, release at center to edit, slide left to cancel or right to send. The dictation setting and capture/runtime support gate activation (VS Code is unsupported). Final recognition is passed explicitly into the existing contact admission path, retaining attachments, failed-message snapshots and retry identity. Edit results use the reference-aware document commit. Text typed during finalization is preserved and receives the transcript without automatic submission. Inactive contacts unmount capture; the existing runtime/assistant key fences late results. Stable event callbacks isolate idle audio Hooks from ordinary typing; working contacts remain usable while admission-pending contacts disable dictation but keep text entry available.

## Contact session references

Remote session-card DTOs retain `target:{hubId,hostId,instanceId}` plus raw directory/session ID; malformed present targets reject parsing. Local cards retain their old branch/status readers. Remote cards lazily load their own catalog/summary and registry-fenced Git Query, never the Hub's bare-ID status/session lookup. Unavailable targets retain the receipt without a local fallback; persisted busy/retry is unknown without live authority. Render keys include authority, directory and ID. Clicking validates the same authority before and after ownership resolution and uses `openRemoteProjectSession`. Mini Chat passes the complete target through native handoff into a same-Hub main window. Cold routes, warm events and saved window routes preserve the coordinate, and malformed targets fail before navigation.

The Assistant session-only picker lists only the contact runtime's own session index. It does not enumerate connected Hosts or fetch their summaries, even while open: `@` selection stays on the same execution machine. Selection preserves the owning directory in the shared composer codec. Ordinary remote Chat likewise lists only its own Host and rejects references carrying another Host target before sending. Explicit Assistant remote project operations and their returned resource cards retain their target contract independently of autocomplete. Browser timing and native/Relay navigation require separate acceptance evidence.

Contact submission keeps the textarea mounted, enabled and focused during admission. Inline send pointer presses preserve input focus; pending admission still blocks duplicate sends and attachment changes, while the next text draft remains editable. Mobile transcript bottom padding reserves an additional 2.75rem outside the content/status slot to clear the composer fade, including with a reduced keyboard viewport. The existing auto-follow hook remains the sole scroll writer.

The Assistant workspace and conversation pane are `overflow-clip` frames, never
scroll owners. Mobile's generic `overflow-hidden` rewrite would turn these into
vertical scrollports: the native composer's full-viewport keyboard curtain then
creates an outer scrollbar during keyboard opening, which can reserve horizontal
space and reflow messages. Keep scrolling inside the contact transcript (and the
desktop catalog), not on either frame. `assistantKeyboardGeometry.chrome.test.ts`
loads production CSS and checks three open/close cycles for Android's composer
transform, iOS-style shell shrink and hosted-mobile resize, with short and long
content. It guards outer scroll ownership and horizontal geometry; physical-device
IME animation and platform scrollbar painting still require device validation.

Assistant Settings resolves model choices through the directory-scoped `providerQueryOptions`, which reuses the complete `providerCatalogQueryOptions` loader and its abort signal. The catalog includes models and thinking variants; the v2 provider-only list is not a model catalog. Favorites and recents remain shortcuts alongside the full provider/model sections.

`AssistantSessionComposer` composes the existing inline `ChatPromptComposer` with a session-only `@` picker. It uses `resolveComposerAutocompleteTrigger`, `getVisibleSessionMentionCandidates`, `ComposerAutocompleteLayer`, and the shared touch-selection controller. Keyboard arrows navigate; Enter/Tab insert; Escape, outside press, and the close button dismiss. IME confirmation retains input ownership. Mobile uses the shared keyboard-aware body portal, scroll bounds, and touch-pan guard. The textarea remains focused after selection.

The mounted picker observes the existing transport-scoped `sessionIndexSnapshotQueryOptions` through TanStack Query, and supported aggregate clients also observe the existing remote catalog and bounded Host summary Queries. Its select projection takes each row's directory from the authoritative snapshot directory bucket, excludes archived rows, and shares Chat's title-relevance ranking, literal ID fallback and updated-time tie-breaker. This recent-session-only surface explicitly requests its own presentation bounds: empty search shows up to 3 rows; title/ID search shows up to 10. Unlike the primary mixed picker, it does not remove those bounds. The source is the server's bounded per-directory recent summary (currently newest 20), so older catalog entries beyond that window require a future bounded server search capability. The header explicitly describes recent indexed sessions. Opening revalidates the existing Query; query text changes and ordinary parent renders issue zero additional requests. Closing or deactivating unmounts the observer. Query retains cached rows on failure and exposes Retry; loading, unsupported, and successful empty states remain distinct. This surface performs zero full-session-catalog, file-search, or agent-catalog requests.

Selection inserts ordinary editable message text in this format:

```text
@session:ses_example {"title":"Readable session title","sessionID":"ses_example","directory":"/workspace/project"}
```

The token reuses `getSessionMentionToken`; JSON serialization escapes the title and directory. Selection only updates the existing contact draft. The user adds their watch/continue/stop instruction and sends through the existing text part; backend tools own `watch_session`, `assign_session` with `sessionID`, and `stop_session`. Message admission, attachment handling, failed-message retention, and retry message identity stay owned by `AssistantConversationSurface`. Picker UI resets across Assistant/runtime changes while the existing surface retains draft ownership. Web, Electron, VS Code, hosted mobile, and Capacitor use this shared React contact composer and runtime transport; the primary Chat native composer keeps its own path.

Focused `AssistantSessionComposer.test.tsx` covers selection, cancellation, IME/paste, mobile touch, query failure/retry, runtime isolation, and bounded row/request counts. `AssistantConversationSurface.scroll.test.tsx` verifies plain-text reference admission, failed-send preservation, and same-ID retry. Physical-device keyboard geometry and live assistant tool execution require integration validation.

## Failed contact sends

Each user text/file part owns its own vertically centered, transparent error
trigger. Text and an image in the same send therefore show two indicators, not
one indicator centered against the entire stack. Hover never paints a trigger
background. No shadow/ring glow or outer outline is applied, including on focus;
the marker is a solid exclamation glyph in the error color, with no circular
background or enclosing ring. Keyboard focus changes only the marker opacity. Click opens a Base UI Popover next to that trigger with the concrete
error and the shared neutral `Button` retry action. The shared overlay surface
owns elevation; viewport collisions may flip or shift the anchored popup.

Submission transfers text, attachment previews and blob leases out of the
composer immediately. Failed sends remain local transcript rows with per-message
retry snapshots, not restored composer drafts or inline error/retry banners.
Retry uses the original text, Files, attachment IDs and message ID, keeps the row
and its local creation time in place, and does not touch the next draft. One send
gate prevents concurrent retries across indicators. Admission/authoritative
reconciliation releases the retry snapshot and its upload/blob resources;
Assistant/runtime switches and unmount discard local retry state. These failed
rows are not durable across unmount/restart. Shared web, Electron, VS Code,
hosted-mobile and Capacitor surfaces use the same UI and existing transport.

`ContactUserMessagePart.chrome.test.ts` checks independent centering, transparent
hover, viewport bounds, adjacent popup placement, keyboard dismissal and retry at
320/390/1024px in light/dark themes with production CSS. The contact surface tests
cover upload/send failures, stable IDs/rows, multiple failures, attachment leases,
new-draft preservation and 50 edits without failed-popup Hook reevaluation.

## English display naming

The feature's English navigation and Settings name is **Bots**; individual
contacts use **bot**. English actions, accessibility labels, notifications and
native share surfaces use the same terminology. Other locales and user-defined
contact names are unchanged. Internal `assistants` routes, translation keys,
types, native identifiers and stored data retain their existing names. Coding
Agent terminology and the generic chat `assistant` role are separate concepts.

## Generated avatars

Assistant faces use the locally bundled procedural avatar engine through
`AgentAvatar kind="assistant"` and `ProceduralAssistantAvatar`. This covers list,
header, transcript, Settings, navigation, recipient picker and native share PNG
handoff without changing coding-agent Bottts Neutral faces or application branding.
Names stay intact, including emoji. No third-party avatar API, image model, WebGL
or runtime network fetch is used. Pinned engine and data files, including
the optional geometry callback patch, live in `lib/assistant-avatar/vendor/`.

Contact user text bubbles derive their identity color from the selected Assistant's
`avatarSeed` (falling back to its ID, exactly like its avatar). `lib/assistant-avatar/palette.ts`
keeps luminous jade/cyan pigments unchanged with dark text and maps the six
soft/neutral pigments to stronger same-hue fills. Orange/blue/violet/rose use
deeper bubble fills for white text, without changing their avatar pigments or hue
families. Bubble text prefers white at 4.5:1 contrast
or better, otherwise black, in light and dark themes. Avatar edits and contact switches update
the bubble color directly; assistant/peer replies and primary Chat are unchanged.

`lib/assistant-avatar/recipe.ts` owns deterministic seed resolution, whitelist
validation, nineteen shapes, twelve fixed artwork pigment identifiers and the saved animation
switch. Legacy eye/expression fields remain valid in stored recipes but no longer
choose the rendered rest-eye specification. Fixed pigments are artwork, not UI
theme/status colors. A versioned recipe fits the existing opaque, maximum-256-char
`avatarSeed` field: `yuri-avatar:v1:<shape>:<eyes>:<color>:<expression>:<0|1>:<nonce>`.
No SQLite migration, extra settings store or network request is required. Existing
IDs/random seeds remain deterministic; malformed/future recipes are treated as
opaque seeds, never executable config or URLs. Old UI builds preserve the string
but paint their old style until upgraded; restoring a saved seed on a new client
restores the configured face. The unified `update_assistant_settings` tool randomizes/restores this string through `settings.avatarSeed` (null randomizes).
The recipe module is pure and imports no rendering engine or animation data;
server-side default seed creation does not initialize geometry, trails or scenes.

The original seven-shape/six-color opaque-seed mapping is frozen separately from picker
order: adding/reordering choices does not reassign contacts. Explicit v1 recipes
retain their shape selection; the new renderer intentionally replaces the artwork.
`catalog.ts` owns the nineteen-shape whitelist. `geometry.ts` independently fills
the upstream player's missing non-sphere branch following the article's pipeline:
normalized outline -> solid convex envelope / beveled extrusion / loft mesh ->
quaternion projection -> silhouette -> front or curved surface eye seat. Convex
hulls are used only for solid bodies; extrusion/loft silhouette edges feed the
reference radial union so concave valleys survive. Mesh topology and radial
profiles are lazy, finite, per-shape data, never identity-keyed or built per frame.
Only vertices on the front/back silhouette boundary are projected, not every
interior mesh vertex. Compact single-body frames without an active morph bypass
cross-body outline mixing and angle sorting: solid hulls retain their vertices,
while concave bodies use the reference 192 base rays. Full-size, morph and
cross-body frames retain the general reference builder; static exports retain
its full detail. Compact sample points are tested against that builder.
Cloud/superellipse/rounded-polygon formulas follow the article; missing contour
functions (including heart/shield/leaf/drop) are independently authored. This is
not a claim of original-app frame equivalence for non-sphere bodies. There is no
fallback that silently turns an unsupported body into a sphere.

New Bot drafts use `createDefaultAssistantAvatarSeed`: round body, capsule eyes,
neutral rest pose and animation enabled; only pigment and nonce vary. The server
applies the same complete v1 recipe when create omits `avatarSeed`, covering API,
tool and first-run creation without migrating existing identities. Explicit
customizations still win.

The twelve-color pool mixes the unchanged mint, iris, coral, sky, sand and graphite
artwork with orange, jade, blue, violet, rose and cyan. New defaults and explicit
randomization can choose every pigment. `createRandomAssistantAvatarSeed` persists
the selected color in a complete v1 recipe instead of a fresh opaque UUID, so
expanding the pool does not reassign any saved opaque seed. Randomization retains
the existing seven-shape random distribution; the shape picker is unchanged.
The compact color picker uses two six-column rows on desktop and mobile. All
pigments share the same static/live/native-PNG paint path and existing graphite
eye-contrast policy. These pigments are avatar artwork, not UI/status theme tokens.

The reference neutral eye descriptors (`wid: .13`, `tilt: 0`), eye basis, mirror
flags and base head quaternion are used without screen-space angle overrides.
Sphere rendering follows the reference spherical mapping / horizon clipping
pipeline. Non-sphere contours sample that same descriptor and use the reference
shape metrics to seat it on the front/curved surface before the shared quaternion
projection; surface normals clip back-facing portions. Body clipping/masking
prevents detached eyes. No eye dimensions, angles or expressions are randomized
per Bot. Stored eye/expression fields remain round-trippable but do not select
different rest eyes. Static/rest always uses the reference neutral settle sequence
(pause, seek zero, sixty .1-second steps), and the original eye data is unmodified.
Light pigments use the source cutout mode. Graphite uses the source painted-eye
mode with a fixed light artwork pigment, preserving contrast on dark surfaces.
Its eye paths/projection are identical; non-sphere painted eyes are clipped to
the body. Static SVG, live SVG and PNG use the same pigment policy.

`engine.ts` owns a fixed per-shape artboard derived from the projected rest model,
not browser measurement. The longest rest dimension fills 94% of the slot.
Static SVG/native PNG, live SVG and reduced-motion poses use that same viewBox at
every display size. During an excursion the entire posed scene is uniformly fit
only if necessary to stay inside the slot; eye proportions are never fit separately.
Bounds come from model coordinates (including the thinking discs), not per-frame
DOM measurements or SVG path parsing. Rest models/artboards have at most nineteen
entries each (at most two paint variants per rest model), independent of seeds
and runtime identity. No extra rounded CSS mask
clips the leaf, working wrapper or Settings avatar instances.

The picker offers sixteen shapes through `AVATAR_PICKER_SHAPES`; tall, compact
and large are retired from selection only. The nineteen-shape recipe whitelist,
legacy-seed mapping and renderer still support those stored identities. Editing
color or other preferences never silently replaces a retired shape.

`AssistantAvatarEditor` previews changes in the existing Settings draft. Save uses
the ordinary revision-checked Assistant mutation; failed saves retain the draft,
and leaving discards unsaved changes. Its compact visual picker shows one live
shape thumbnails, pigment swatches and a compact labelled randomize button, without a visible title, Reset or separate
preview stage. The existing contact header shows the selected face. Shape targets
use 44px mobile targets (36px on desktop, 32px artwork), in four mobile columns
or eight desktop columns (two rows), with an 8px desktop gap. The card fills the
available width; its centered shape/swatch content is capped at 28rem on desktop
and 24rem on mobile. Mobile retains wider tile gaps, larger symmetric inner
padding and a larger randomize label/icon; desktop stays compact. Randomize is absolutely positioned in the card's top-right padding as a
muted small icon/text button; it reserves no row height. The picker has symmetric
vertical padding. This replaces the hidden header-avatar
overlay, and only changes the draft until Save. Shape/color edits preserve any existing hidden eye, rest-expression and
motion preferences.

Name, model selection and the stacked default-prompt editor share the first configuration card. Individual Bots are always available: no enable checkbox, disabled-contact warning or dimmed catalog state remains. Settings drafts omit the retired enable field; the Host retains an always-true DTO field only for installed-client compatibility and restores old disabled rows without losing their settings or chats.
There is no manual default-share switch or corresponding Settings search entry.
Share catalogs mark the first enabled contact in authoritative snapshot order as
their default, ignoring the retired client preference; disabling/deleting it
promotes the next eligible entry. Empty/all-disabled catalogs have no target.
No nonfunctional generation/upload tabs are shown. These selected-entity controls
are deliberately not indexed in Settings search.

Live list/header/contact faces, including settled transcript rows and empty/error
states, receive idle or working motion from the same existing live working
authority, never from persisted message status. Peer faces follow their own
sender's live authority. Inactive contact surfaces, standalone historical faces,
pickers and PNG exports remain static; navigation has its own ambient mode below. Live SVGs use the
source attribute-diff renderer, mask/clipPath skeleton and decoration-node pool,
without React state updates per frame. `lib/assistant-avatar/runtime.ts` owns the
player, SVG, pointer lease and subscriptions behind mount/update/hover/dispose;
the React leaf only supplies live eligibility and semantic state. The runtime owns
an isolated DOM subtree and instance-unique definition IDs; React owns only the mounting leaf. Global button
SVG styles must preserve rect fills inside `defs`: the white mask
background is functional geometry, not an icon background to clear. This applies
to desktop list buttons and mobile contact cards as well as plain headers.
List/header faces follow the mouse while idle, when the reactive
`(any-hover: hover) and (any-pointer: fine)` capability query matches. Without
that capability they hold the reference static up-right idle pose. Transcript,
processing, empty and error faces explicitly disable pointer following on every
device. These static-idle faces allocate no player, pointer lease or frame callback
outside their first-visible blink or hover; the bounded resting player is released after restoring the exact
static pose. Work completion also returns them to that pose and releases live work.
The player and state machine persist through continuous non-idle motion changes,
so those transitions use the source bridge/springs. Only intersecting,
foreground, motion-enabled faces subscribe to Motion's shared read/render pipeline
with a 30fps geometry cap; offscreen,
hidden-document, reduced-motion and unmounted faces release it and paint a stable
rest pose. Visibility resumes create a bounded player without replaying background
time. Working wrappers and the legacy `animated` prop select the source `working`
state (Working_A–F, looking around), not the three-dot `thinking` morph. Explicit
idle/thinking/happy states remain available independently. Working uses the same
compact clip/geometry mode at every display size. Explicitly keyed contact faces
also use that same mode during idle and transitions. Other standalone states below
48px select the source compact clips;
resizing updates that mode on the same state machine, not the viewBox or eye size.
The saved motion-off switch bypasses live observers altogether. At rest,
all static faces share the existing 128-entry / 1 MiB artwork LRU.

For idle pointer-enabled list/header faces and ambient navigation, mouse gaze follows the pointer
anywhere in the avatar's owning window, using
the source width-based/upwards-y mapping. `pointerTracker.ts` owns one shared
pointer sample and one listener per event type (pointermove, window leave, blur)
per window, acquired only by active live faces. Mouse events only replace that
sample; they do not measure DOM, render React or schedule additional frames.
Touch/pen movement, leaving the window and blur clear the sample. The last active
face releasing it removes all listeners and discards the sample. Transcript,
touch-only, standalone historical, picker, native-PNG and saved motion-off faces
never acquire it.

List/header/card/transcript/processing faces share one window-scoped player for
their assistant ID and saved recipe in every state, regardless of slot size or
pointer capability. New messages and returning visible rows immediately join the
current pose before paint rather than starting a separate clip or greeting blink.
One first-visible pointer-enabled slot supplies a shared gaze origin; idle hover
and appearance blinks are also shared, including with pointer-disabled transcript
slots. Working suppresses those interactions for the whole contact. Idle/work
transitions reuse that player and broadcast the same frame to every eligible SVG.
Model evaluation runs once per contact per paint; SVG rendering remains instance-local.
Quiet or all-inactive contacts release player, clock and pointer resources without
background replay. Last unmount removes the contact group.

The shared clock measures active gaze-origin rectangles before any SVG writes,
only when a mouse sample exists. This preserves gaze after scrolling/layout moves
without a long-lived geometry cache, per-event layout reads or read/write
interleaving. At twenty distinct visible contacts the upper bound is twenty rectangle reads
per paint (600/second at 30Hz), regardless of pointer-event frequency. Unchanged
gaze vectors do not call the runtime again. Twenty slots of the same contact use
one rectangle read and one model evaluation per paint.

Outside working, mouse hover triggers one .65-second whole-avatar shrink/rebound (down to 82%,
then up to 104% where containment permits), with a smooth-envelope sway of the
complete head quaternion composed after the ongoing runtime pose. Scale is
applied to the complete SVG scene after fitting so the fit cannot cancel the
shrink; rebound is capped at the available bounds. It does not rotate
individual eye descriptors, restart working clips, create timers or stack an
unbounded poke queue. Re-entry during the sway is ignored; completion returns
exactly to the continuing live pose, or the reference static pose for idle faces.
Touch, offscreen and reduced-motion faces
do not trigger it.

Desktop contact rows and mobile contact cards pass their button ref as
`hoverTarget` through `AssistantWorkingAvatar`/`AgentAvatar` to the live leaf.
One native `pointerenter` listener on that target covers the name, preview and
empty card area. Crossing descendants (including entering the face after text)
does not retrigger it. Standalone live faces default to their own host. The leaf
owns listener cleanup with visibility/motion and target changes; standalone historical and
motion-off faces attach none. No hover state, parent rerender, extra timer or
per-pointermove work is introduced.

Performance contract: 20 visible live faces share one pair of Motion read/render
callbacks at up to 30 paints/second each; pointer-disabled idle faces outside first-visible blink/hover and
static/standalone history faces schedule zero work;
50 unrelated parent renders cause zero observer rebinds or frame writes. Live
faces do not serialize an unused static SVG URI. Focused recipe, frame-clock and
mounted-component tests guard this. `bun run test:avatar-performance` is a separate,
serial production-Chromium gate with p95 CPU ceilings of 4ms (one ambient face),
8ms (20 idle) and 10ms (20 working), plus actual lifecycle/React/pointer checks.
See `lib/assistant-avatar/DOCUMENTATION.md` for the reusable interface and exact
measurement limits. The isolated production-component lab and browser evidence
remain documented in `scripts/experiments/assistant-avatar/README.md`.
Native PNG generation reuses the same static recipe; actual device share-sheet
painting, Electron/VS Code and Capacitor runtime acceptance are separate validation.

The Settings refresh icon appears at the avatar's bottom-right on hover or
keyboard focus (always available on touch) and generates a new `avatarSeed` in the local draft only.
Its compact circular badge uses the Settings avatar-action white background and
black foreground tokens on both desktop and mobile; the full avatar remains the touch target.
Mobile Settings hosts provide a navigation action container: the editor portals
its save action there using the same glass/check control as Scheduled Tasks,
including pending-state disabling and a spinner. Desktop keeps the footer save action.
Save persists it through the existing revision-checked mutation; leaving without
saving preserves the stored face. All contact avatar surfaces and native share
PNG handoffs use this seed, falling back to the assistant ID for older servers.
Working subscriptions remain keyed by assistant ID, independently of the seed.
This selected-entity action is intentionally absent from Settings search.

New-contact result cards resolve the **created** assistant from the conversation's
existing snapshot and pass its saved `avatarSeed` to `AssistantWorkingAvatar`,
falling back to its ID until that snapshot arrives. The surrounding message keeps
the speaking assistant's identity; recruiting a contact never replaces the sender
or current header. There is no uploaded/custom-image field in the current contract.

Live contact faces opt into one first-visible blink per mounted identity/recipe.
The runtime consumes it once, so ordinary renders and visibility return cannot
loop it. First appearance during working consumes the blink without playing it,
so eyes stay on the same shared frame;
idle pointer-disabled faces release their player/clock after the bounded blink
(at most .4 seconds of animation time). Hover and subsequent work remain available.
Offscreen/hidden/reduced-motion faces do not play it, and saved motion-off faces
remain static images with no observers. Standalone history/pickers do not opt in.

## Contact message time separators

Date tags have equal 1rem block padding above and below, including the first tag
in a message group; group-first styling must not shrink only the upper gap.
In incoming groups the date row spans the avatar gutter, so it centers on the
transcript column rather than the narrower message column. This is a horizontal
layout adjustment only; the tag stays in flow and the message anchor stays mounted.

The contact transcript inserts a centered, muted date before the first visible message and across local calendar days, never for time gaps within a day. Separators use message `createdAt` and the viewer's local timezone: localized Today/Yesterday labels, localized month/day for earlier dates, and the year for other years, without a time. Message bubbles retain their 24-hour timestamps, and the header's last-contact timestamp is unchanged. Labels refresh on the next render after a local day change; no timer or extra request is introduced. One linear pass compares visible rows; internal settle-only records and empty processing previews do not consume boundaries. Cards, attachments, and errors participate. Prepending history recomputes boundaries from loaded rows, preserving message DOM anchors and the existing auto-follow owner. A separator also restarts the assistant avatar grouping.

## Homepage message previews

Mobile catalog cards retain the shared soft touch press-grow feedback. Their
swipe shell uses `overflow-clip`, never `overflow-hidden` (which mobile-pointer
rewrites into a vertical scrollport). The foreground still grows while pressed
without introducing a nested scrollbar; horizontal swipe actions and the
independent mouse-only avatar hover rebound remain intact. The existing soft
feedback marker also enables native tap haptics. The catalog/page owns scrolling.
`assistantMessagePreview.chrome.test.ts` loads production CSS and source-derived
card classes/feedback to guard touch press, clipping, swipe and long-list scroll.

Assistant avatar frames have transparent backgrounds; desktop selection keeps
the existing elevated row background. `AssistantContactStatus` owns
the desktop and mobile header subtitle: live local/snapshot work displays the
localized typing label; otherwise it shows the timestamp from the authoritative
`latestMessagePreview.createdAt`, falling back to a passive projection of the
runtime-scoped contact cache for older snapshots. Only a complete, gap-free empty
cache displays no contact; unknown and failed reads retain loading/error states.
It subscribes only to that Assistant's live working entry and contact cache,
introduces no history request or timer, and never derives activity from timestamps.

Desktop sidebar rows and mobile catalog cards share `getAssistantMessagePreview` and `ASSISTANT_MESSAGE_PREVIEW_CLASS`: one title line plus one muted preview line, truncated with an ellipsis. A 44px softly rounded square avatar matches the combined title/preview height; the desktop conversation header uses a 40px face matching its two text lines. `AssistantDTO.latestMessagePreview` comes from the runtime-scoped snapshot and all Assistant mutation responses. The server selects the latest visible user/assistant message by its authoritative ordinal (peer messages map to user); internal tool content stays server-filtered. The UI displays nonempty text after whitespace normalization, including supplied filenames/card titles. Empty text uses the existing image/file/session/assistant/schedule locale label; null or a legacy missing field uses `assistants.contact.empty`. The parser normalizes missing fields to null. Configuration `defaultPrompt` stays in Settings.

Text previews hide common Markdown markers (emphasis, inline code, headings, quotes,
lists, fences and link/image wrappers) through lightweight string replacements on
the server-bounded 500-character snapshot. Link labels and image alt text remain;
incomplete image/link tails from snapshot truncation are tolerated. This is not a
Markdown parser or renderer, performs no resource loads and leaves stored messages
and transcript rendering untouched. Attachment filenames and card titles remain literal.

Preview freshness follows the existing snapshot revision/events, foreground reconcile, and focus/reconnect query path. List rows add zero history requests, transcript-cache reads, or message subscriptions. Creation, selection, avatars, working dots, and context/long-press edit/delete ownership remain unchanged.

Snapshot event refreshes share one serial drain per transport across observers.
When a tip arrives during an existing GET (including the first uncached read),
the drain awaits that flight and performs a trailing authoritative GET; a stale
idle response cannot consume a channel-originated working update. Bursts coalesce,
failed reads preserve prior state, and unmount/runtime changes fence trailing work.
All four external channels reuse the same live contact-turn authority as Yuri IM.

## Shared unread and read visibility

Desktop and mobile mark-all-read use the shared double-check icon action in the catalog header, immediately before the add button. Desktop uses a ghost icon button; mobile uses the shared glass icon button. The translated action remains available through its accessible label and title, not visible text or a separate row. When unread reaches zero the compact button is disabled and hidden with `visibility: hidden`, retaining its horizontal space so read updates do not shift the header or list.

`AssistantDTO.unreadCount`, `readWatermark`, and `readTip` come from the server snapshot. The shared watermark is scoped to the Assistant on that runtime and persists across clients. Legacy DTOs with missing fields normalize to zero/null. Desktop list rows and mobile catalog cards display `AssistantUnreadBadge`; the sidebar and mobile dock share a Query-selected catalog total (`useAssistantUnreadTotal` / `selectAssistantUnreadTotal` over the snapshot — no extra request). Positive counts display through `99`, larger counts display `99+`, and zero hides the badge. The selected assistant root tab still shows the dock total; only authoritative read/mark-all clears it. Web, Android, and hosted-mobile paint `AssistantNavigationUnreadBadge` on the floating dock icon with overflow-visible so the bubble is not clipped; native iOS still receives the same total via the dock bridge. A loading badge replaces that unread bubble only when the catalog unread total is zero and an assistant is working. The scheduled tab uses the same loading badge while a task is `running`; it has no unread count. Native iOS receives that mark as `activity` (spinner badge plus `activityLabel`) and never combines it with `badge`. Unread badges share the fixed calibrated red fill and white text described below. All ten dictionaries own the unread label, mark-all action and partial-failure message.

Automatic reading uses `getLoadedAssistantReadPosition` and `AssistantReadMarker`. The cursor comes from the latest loaded, persisted, renderable complete/error message, with the contact page's generation. A newer snapshot tip may remain ahead of that row. Internal settle-only rows, empty text rows, and streaming/optimistic previews stay outside this selection (visible-part filter is per-part: settle beside body/file/card still qualifies). Read/already-read fencing and transcript merge use the full keyset `(ordinal, messageID)` with SQLite BINARY-equivalent string order — not `localeCompare`. The current snapshot supplies the generation fence and shared read watermark. The surface mounts one marker only while active, Settings is closed, and the loaded transcript is gap-free. Historical OpenCode history surfaces have no marker.

The marker requires a visible document, focused web/Electron/VS Code window or Capacitor's `yuri-native-app-active` lifecycle class, a fully intersecting row-end marker within the scroller and visual viewport, and the transcript's true bottom (2px tolerance). Inert/aria-hidden underlays and runtime-generation changes block reporting. Reading older scroll positions preserves unread state. Focus, visibility, native lifecycle, scroll and viewport resize re-check eligibility; a single mounted-marker timer retries failures after 15 seconds. A successful position is reported once per marker lifetime. Unmount releases browser observers, listeners and the retry timer. Contact polling and list badges introduce zero per-assistant history fetches.

`markAssistantContactRead` sends the exact `{ generation, ordinal, messageID }` through `runtimeFetch` to `POST /api/yuri/assistants/:id/contact/read`, with a 15-second timeout and runtime fencing. Authoritative complete snapshot GETs own count reconciliation after both success and failure; failed GETs preserve prior counts. The shared Assistant revision subscription is reference-counted per transport. Other-client reads converge through `assistants-changed`, focus/reconnect and the existing foreground reconcile interval.

Desktop and mobile catalogs keep `AssistantMarkAllReadButton` mounted in compact header mode. Empty catalogs, zero counts, and legacy missing counts hide the action; positive unread counts with missing read tips keep it visible and disabled until an actionable target exists. Component-owned pending and flight state survives unread → zero → unread transitions, keeping a single batch active until its promise settles. It freezes each target's click-time tip, runs at most four independent requests concurrently, and collects all failures. Successful targets stay committed on the server and refresh independently of failed targets. The action stays disabled during its flight, then exposes a translated error for partial failure and permits retry. New arrivals after the captured tip remain unread.

The UI native-iOS bridge includes nullable `badge` values and a boolean `activity` flag, and compares both when updating the dock. The Swift plugin in `packages/mobile` parses these values and updates `UITabBarItem.badgeValue` without rebuilding unchanged tabs. Web, Android and hosted-mobile docks render the shared badge directly. UI tests verify bridge delivery and clearing; physical-device native painting remains separate validation.

Focused coverage: `queries/assistantUnread.test.tsx`, `AssistantUnread.test.tsx`, the visibility-gate case in `AssistantConversationSurface.scroll.test.tsx`, `mobile/useNativeIosTabBar.unread.test.tsx`, and `lib/native-ios-tab-bar.test.ts`. These cover server DTO fixtures, loaded-row versus newer-tip races, generation fencing, background/history/underlay guards, cooldown retries, shared GET subscriptions, cross-client changes, retained counts on failed GET, batch partial failure, runtime-stale completions, badge capping/zero hiding, and native bridge forwarding.

All Assistant unread badges use the shared opaque `--assistant-unread-fill` / `--assistant-unread-foreground` pair, including desktop navigation/list rows, pinned contacts and mobile. The fill is calibrated like recording green: sRGB `#F95252` targets screenshot RGB `#CF6A58` under the Rec2020/sRGB-transfer profile (see `styles/DOCUMENTATION.md`). No theme-accent or inverse-surface color overrides remain. The web-painted mobile dock retains bold 11px digits and a 2px outside background ring. It sits beyond the icon's right edge with a 2px gap; multi-digit counts grow outward while the icon stays centered. Native iOS maps the same fill to `UITabBarItem.badgeColor` with white text in normal/selected states; a native rebuild is required.

## Acceptance criteria

Contact progress consists of model-authored natural-language messages delivered through
the existing bubble SSE and persisted history. Explicit public message records arrive
while the model and tools are still running; stable message IDs reconcile them without
turn-end duplication. The UI adds no tool log, timer narration, or progress widget.
Failed-turn previews render as centered, muted 11px `role=alert`
feedback, separately from assistant avatars and speech bubbles.
Only errors after the latest visible message show this error feedback: a newer user,
assistant, or peer message (including a live preview) dismisses earlier errors.
Errors arrive only through live turn-end events; the server does not persist error
messages and deletes legacy error rows and parts on startup. Reload does not recover
errors from history. Temporary previews retain their message anchor. Tool confirmation text remains
model input; the model supplies the visible result summary, including settings saves.

The Assistant conversation is a Grok-like **contact**, not an OpenCode coding agent. Primary Chat still owns LegendList / Activity / tools. Assistant must not wrap `ChatContainer` as its transcript. Server-side contact turns may run pi `read` / `write` / `edit` / `bash` in the assistant workspace and load merged `.agents`/`.claude` skills; the contact UI still does not render tool traces. Contact bubbles wrap unbreakable tokens (`overflow-wrap: anywhere`); the transcript scroller is `overflow-x-hidden` so a long path cannot grow the page sideways.

**Session cards (this PR)**

Card height and grid tracks follow the same `--padding-scale` as inner padding
and row heights. The dimensions below are the 1× baseline, not unscaled mobile
pixel constraints. Native iOS scaling and user density must preserve the bottom
inset. The native-density browser regression applies the production design-point
PostCSS transform and checks all three card types at 0.9×, 1×, iOS 7/6× and 1.2×.
The shared `--contact-bubble-radius` rule above supersedes the legacy 1.35rem
outer radius in the baseline description below; cards never draw a tail.

- Cards are first-class in-transcript UI (`type: 'card'`, `cardType` `session` | `assistant` | `schedule`), not markdown links and not Activity/tool rows.
- The three card types share a 148px-high, 19rem-wide frame, capped at the transcript column width (`max-w-full min-w-0`), with 40/20/20/48px grid rows in `contactCardChrome.ts`. Short titles and missing optional fields never change the height. Surface, 1.35rem radius and padding match ordinary Assistant messages: `surface.muted`, `px-4 py-2.5`, no resting border, outline, shadow or divider. Keyboard focus retains its ring. Titles stay single-line with ellipsis and native full-value titles; the outer frame does not clip content or avatars. Assistant cards emphasize their saved 32px avatar and vertically centered name; Assistant and Session cards reuse `ContactCardModelLine` for the same muted brain icon + single-line `provider/model`. Conversation mode is hidden. Session project, optional diff and model occupy one information region with 16px rows and 6px gaps; model/entry-arrow placement is unchanged with or without diff. Only complete/idle receipts show actual non-zero `summary.additions` / `deletions` / `files`; missing and all-zero summaries create no statistics node. Working, retry, question, failure and cancellation never display historical diff. Schedule cards keep a single-line prompt, then frequency followed by time in one compact, baseline-aligned, bottom-aligned row (6px gap), not opposite ends or stacked lines. A single clock is 1.25em; rules/dates/multiple times use compact text. Timezone and metadata icons are hidden without changing stored schedule semantics. Missing time remains explicitly labelled, never inferred as the next run. All layouts are shared by web, Electron, VS Code, hosted mobile and Capacitor. Whole-card click/Enter/Space retain the existing session/contact/exact-task navigation; no extra CTA button is added.
- Session branch labels come exclusively from the existing runtime/directory-scoped `useGitBranchesQuery` for the session's actual directory, independent of the selected project. `main` and feature branches are equally visible. VCS branch events invalidate that exact Query even without a child store; active observers re-read, inactive entries only become stale. Window focus revalidates stale branch reads. Multiple cards in the same directory share the read/cache; there are no per-session message reads or card-owned polling timers. Detached/non-Git snapshots hide the branch and do not resurrect persisted `card.branch` or session-shaped guesses. Cold failures remain unknown/hidden; failed warm refreshes preserve the last Query snapshot and its error state. Directory and runtime changes use distinct Query keys and fence aborted old completions.
- `AssistantContactCards.test.tsx` covers navigation, state/diff gating and missing fields. `AssistantSessionCard.branches.test.tsx` exercises production cards with real Query observers (40 same-directory cards, 50 rerenders, branch changes, failure, no-branch, directory/runtime switch and abort). `contactCardChrome.chrome.test.tsx` measures production markup/CSS at 320–430px and 100/150/200% text size: 148px height, bounds, one-line titles, 16px information rows, 6px gaps, icon/text alignment and stable model placement, plus bottom-aligned schedule metadata. Dark/light desktop/mobile screenshots remain browser evidence, not native-device or installed-app acceptance.
- Assigned-session finish/error/question (SSE, session-goal settle, or boot/60s poll of in-flight watches) updates **that same card**. complete/error also kicks a server contact-lane continuation so the Agent summarizes or re-assigns; the user sees that spoken summary, not canned 「会话已完成/会话失败」. Legacy transcript rows whose text is `yuri.settle.*` are **not rendered**. The UI does not invent a second status banner. The worker session stays visible in Chat.
- Cards persist in the Yuri-owned contact transcript (SQLite) and survive reload.
- A successful watched worker also gets one new completion receipt card at the end of the transcript, atomically persisted with server-side watch release. It reuses this session card and its existing actual session-summary diff (no invented zero counts or second card type), even if the contact review stays silent. Pending `busy`/`retry` card state is family-owned: a live parent-only `idle` does not mark it complete or expose stale diff while background descendants still run.
- Schedule cards preserve optional `cron`, `date`, `times`, and `weekdays` alongside the legacy flat fields. `scheduleCardPresentation.ts` owns their type-specific presentation: raw Cron rule (not a missing clock), date + time for once, every configured daily time, and localized weekly weekdays. Rules/dates/multiple times use compact text rather than the large single-clock style; native titles expose complete values. No local-time conversion or next-run guess is introduced. Only legacy cards with omitted fields trigger the existing Assistant-scoped scheduled-task Query, once at the active conversation boundary, with a memoized project/task index. Match both project ID and task ID. Complete card snapshots remain historical snapshots; missing/deleted/failed live lookups leave the stored card intact. An unresolved legacy Cron card shows its known kind/timezone, never claims its valid schedule has no time. No task or transcript write/backfill occurs.
- Contact attach supports images and files via paperclip, paste, and drag-drop, with no client-side size limit (the server stores large files and references them to the model by path). On Android the paperclip opens the shared photos/files half-sheet (`MobileAttachPickSheet`) before the system picker; iOS, desktop, and other mobile surfaces open the file picker directly. Android Capacitor photos use the native media picker, with the image file input as fallback. New attachments retain their original File and local Blob preview through upload and message admission; PUT returns `{ type: 'file', attachmentID, sha256, size, mime, filename? }` for the contact DB. Upload/send retries reuse uploadID/messageID, and completed uploads are reused while retrying admission. Images render inline; named file chips expose a download action. Historical URL parts retain direct web/data/blob image compatibility through the shared image-source resolver with no workspace-path authority.
- The card slot is extensible. Later project / worktree / watch cards reuse `cardType`. Do not invent a second card system.
- Cards are **assistant-emitted UI** (Grok-Bot style: title, status chip, metadata). The whole card is the hit target. The user never types `/card`. Insert: `assign_session` / `create_assistant` / `schedule_task` auto-cards, and API `POST /api/yuri/assistants/:id/contact/cards` for harness/tests.
- Assistant cards open that contact (`openAssistant`). Schedule cards and Assistant Settings task rows use `openScheduledTask(projectID, taskID)` to open the exact task route/editor. Mobile uses the shared resizable sheet. Session cards still open the worker session.

**Inter-assistant DM (this PR, read-only)**

- Assistant A can deliver a message to assistant B by name or `assistantID`. Natural Chinese (`给 PeerQA 说一声 …`) calls the `message_assistant` contact tool, which uses `POST /:fromID/contact/dm` `{ toAssistantID, text, parts? }`. The user never types `/dm`.
- Delivery is **read-only coordination**: it inserts text (and later cards) into B’s Yuri contact transcript only. It must not call OpenCode `session.promptAsync`, mutate B’s sessions/files/worktrees, or run tools on B’s behalf.
- The user sees inbound peer rows in the contact UI, visually distinct from user and assistant turns (`role: 'peer'`).
- Peer rows persist in the same contact store as user/assistant bubbles and session cards.
- This is the inbox primitive. Assign opens a worker session on the sender contact turn and auto-inserts a session card — it must not go through this DM channel. Full summon-to-work and unsolicited user pushes stay out; when they land they must use cards + this DM path.

**Contact memory (this PR)**

- Natural language `开新对话` / “new conversation” / `清除记忆` / “clear chat” calls the `new_conversation` contact tool. That clears **LLM memory only** (server context boundary). The transcript UI keeps every prior bubble. It does not call OpenCode `session/new`.
- Explicit wipe phrasing: `清空/清除聊天记录` / “clear chat history” / “delete chat history” is a tool-selection hint for `clear_chat_history` (or intentional `POST …/contact/reset`). When the tool runs it keeps only the wipe user + later-queued user admissions; all other roles (including late prior-lane assistant/cards) are deleted. There is no separate user-text authorization gate and no silent/denied warning bubble — a successful wipe shows only the short confirm.
- The same turn persists only the short confirm bubble; leftover model text about pre-reset attachments or cards is discarded.
- Settings does not expose a continuous/stateless memory toggle. List cards omit provider/model badges; Settings detail still shows the bound model. New assistants stay continuous contact history; the server trims the LLM window behind the durable boundary. The contact surface has no compact / new-session chrome.

`GET /api/yuri/assistants/capability` still hides navigation when Assistants are disabled.

---

Assistant history entries require `{ sessionID, directory, info, parts }`, where `directory` is `string | null`. The UI retains the server `Message` and `Part` objects, validates entry/message/part session and message identity, renders paged history from oldest to newest, and opens historical sessions when their entry directory is known. Unknown legacy directories retain a null source context, which keeps workspace-dependent source and file actions unavailable.

Assistant face frames retain an 8px corner radius across list, header, Settings and transcript. Width/min/max and height/min/max stay fixed; `overflow: clip` contains the procedural SVG without mobile overflow rewrites introducing scrollbars. The transparent SVG uses a 432-unit viewBox crop around the character. Names are unchanged; faces derive from their saved recipe/seed or stable ID, independently of emoji in the name. List cards show a name and one latest-message preview line, with model identity confined to Settings detail.

The Assistant UI owns the current-runtime Assistant surface. Its product information architecture is an assistant list plus the selected assistant’s **contact** conversation. Desktop uses a flat Scheduled Tasks-style workspace with a soft left assistant list beside the conversation, elevated selected rows, and a light border between panes. Phone navigation makes that hierarchy explicit: the Assistant root tab is a content-height catalog where every Assistant owns an independent shared floating-surface card, and choosing a card opens its full-width conversation as the shared second-level mobile page. Assistant list cards reuse the Project card title typography token for names and keep the prompt as a clamped body line — no model badge on the catalog. The conversation header owns the selected Assistant identity and a quiet trailing Settings gear; desktop uses a breathable identity cluster and a subtle divider, while phone owns Back through the same overlay header. On the dedicated phone shell, the gear pushes `MobileAssistantSettingsPage` above the retained conversation through `pushAssistantSettings`. The route owns its Assistant ID and reuses `AssistantsSettingsPage`; the Settings root tab, global Settings selection, and open-request revision stay unchanged. Header, system, and gesture Back pop this detail through the shared mobile coordinator, revealing the mounted conversation and its draft. The covered conversation is inactive while the detail is open. Desktop and iPad keep `openAssistantSettings`; catalog editing keeps its existing Settings entry. Tapping the Settings tab always returns to the first-level list. On phone the header uses the same overlay `MobileDetailNavigation` fade as session chat, placing the translucent gradient above the scrolling transcript. The contact scroller owns matching top padding (`max(0.625rem, safe-top)` + `--yuri-mobile-detail-navigation-height` + `1.25rem`) so the first bubble can scroll fully above that overlay. Settings runtime selection is model-only — no Agent picker. The root tab owns vertical catalog scrolling and hides native scrollbar chrome, while the conversation owns only its transcript scroll. Each Assistant DTO carries `mode` (`continuous` | `stateless`), the current `sessionID`, `sessionGeneration`, a bounded compatibility `historySessionIDs` window, and `historySessionCount`.

Working status is a **10px green dot** (`size-2.5`) on the bottom-right of the assistant avatar **only in the outer assistant list** (`AssistantWorkingAvatar`, `data-assistant-working-dot`). The conversation header and transcript avatars never show it. The avatar and dot share a fixed-size relative wrapper so the marker cannot drift with flex/text baseline. **Server snapshot is authoritative:** `AssistantDTO.working` / `activeContactTurn` / `activeContactTurns` from TanStack snapshot HTTP recover list green dots, the contact 3-dot row, and queued-turn indicators (`data-assistant-contact-queued`, shown only on non-head queued user turns waiting behind an earlier active turn) after APP restart or reconnect. When a delayed assistant reply appears below newer user messages (`turnID` differs from the immediately preceding user message), the run start displays a subtle reply-to provenance label (`data-assistant-contact-reply-to`) referencing the originating user turn. Spoken bubbles and cards that have already published live in `GET /contact/messages` (same ids as turn-end persist) so another device or remount sees them while the turn is still running. Local optimistic send and SSE token-level bubble-delta previews are temporary continuity only for the in-flight bubble and must not become the durable source. The 3-dot processing row seeds from `activeContactTurn` on remount and stays through partial spoken bubbles until a real turn settle. When snapshot is idle and its revision covers admission, local admitted/streaming overlays clear (missed SSE end recovery); a newer send or still-sending optimistic turn is never wiped by a stale idle snapshot. TanStack foreground-reconciles snapshot/contact on a fixed cadence (busy ~2.5s, idle ~15s; `refetchIntervalInBackground: false`) so missed SSE start/end/revision tips still converge without APP restart; focus/reconnect and tip invalidation remain. Green dots cannot stick after a missed end, and completed replies appear without relying on heartbeat-only streams. `admission_timeout` re-checks the original `messageID` instead of minting a new send; durable server error bubbles recover failed state without SSE. Failed turn overlays are ephemeral: a newer user turn, history wipe, or vanished turnID drops them so a timeout cannot trail into the next conversation. Local false idle must not cover server busy; a stale `contact-turn-end` for an older `turnID` must not wipe a newer turn. Assigned-session busy in Chat does not keep the list badge on. This is Grok-Bot contact language, not an OpenCode Activity banner.

`AssistantConversationSurface` is the contact transcript: short Telegram-style bubbles, first-class session cards, and inbound peer DMs. `ContactMessageBubble` owns the geometry described above; user fill follows the Bot's identity palette, while assistant and peer fill uses the muted surface. Assistant/peer text goes through the shared `MarkdownRenderer` (markstream-react, marked fallback); user text stays plain. Internal `yuri.settle.*` markers are hidden and file-reference underlines stay off. This surface does not host `ChatContainer`, Activity, tools or thinking. Assign results appear as bubbles/cards, not OpenCode Activity.

The composer reuses `ChatPromptComposer` / `ChatComposerSurface` in inline layout: paperclip, autosizing textarea and the existing circular send control, with no empty footer band. Desktop/mobile dimensions and transform-only growth are specified above. Soft-wrap and authored newlines grow to `max-h-32`, then scroll inside the textarea. It remains a message box, not `ChatInput` or a slash/model/agent picker. Paperclip, paste and drop reuse `onAddFiles`; Android alone offers the shared photos/files sheet. Mobile retains `yuri-mobile-composer-surface` and `bottom-safe-area`, not the primary Chat pill-swap.

Submission immediately transfers the sent draft and attachments into its optimistic row/retry snapshot; admission never clears a subsequent draft. The pending state and synchronous gate serialize submit. Failures keep the original messageID/uploadIDs and per-part retry indicators. The contact POST retains its 15s admission timeout and server `202` persistence acknowledgement; uncertain admission rechecks the original messageID. The authoritative user row reconciles independently from the turn preview keyed by that same `yuri_contact_*` turn ID. Same-turn assistant rows share an avatar indent; same-sender adjacent messages keep tight gaps. The reserved typing pill uses three staggered opacity pulses with reduced-motion support. Real contact SSE deltas populate per-Assistant previews; completed bubbles remain while later indexes start, and authoritative GET reconciles them after turn end. Delta events are not revision watermarks and do not individually invalidate the contact query. Settings retains create/edit/delete and model selection.

Markdown image/mermaid activation in contact bubbles matches session-body rendering: the surface passes `onShowPopup` into the shared `MarkdownRenderer` and hosts one lazy `ToolOutputDialog` image viewer (`useUIStore.setImagePreviewOpen` marks the global overlay). Activating a runtime-file image (absolute path / `file://`) opens the shared viewer, whose `useResolvedImageSource` streams it through the runtime API; on the marked fallback renderer the same prop also enables runtime-file image auto-load. Transcript attachment images are focusable buttons. Descriptor images open the viewer with a separate reusable object URL from the shared verified bytes, never with the thumbnail's potentially single-use native URL. The surface cancels pending reads and revokes the preview URL on dismissal, replacement, contact/runtime/auth changes, or unmount. Legacy URL parts continue to use their direct web/data/blob source. File-reference underlines remain off.

Standalone inline Markdown images have no text-bubble padding, SVG background or timestamp. Detection is conservative: captions, multiple images and ambiguous syntax retain text spacing. `data-assistant-contact-media` keeps the shared intrinsic-aspect image presentation and rounded image corners in both Markdown renderers. The transparent fixed-height frame still owns loading geometry; removing the backing does not move subsequent rows when bytes arrive.

Contact history starts with the query-owned latest 20 messages. The surface consumes `data.messages`, `fetchPreviousPage`, `hasPreviousPage`, `isFetchingPreviousPage`, `previousPageError`, `hasMessageGap`, `isFillingMessageGap`, and `retryMessageGap`. A quiet top button and upward gestures within 80px share one in-flight request; failed paging preserves rows and waits for explicit Retry. Gap recovery has a visible status and the same request gate. Initial loading and initial failure have accessible feedback and retry.

A fresh user send (not a same-ID retry) re-attaches bottom follow through `followLatest`, never an immediate snap from history. The optimistic bubble reserves its natural layout immediately and admission proceeds without waiting for animation. For an eligible text morph, that bubble stays hidden while the single scroll owner smoothly returns to the latest position; arrival then starts its flight from the captured composer. Already-bottom sends start their flight with the new row's synchronized insertion scroll. Upward input, pagination, replacement sends, deactivation, identity/node changes and unmount cancel the pending flight and reveal the ordinary row. Stale animation completions cannot start a later flight. Reduced motion positions immediately without a morph; same-ID retries keep their row and reading position. Submission clears only the sent draft and transfers attachments to its retry snapshot; admission never clears the next draft and failure retains the outgoing row.

The send transition (`contactSendFlight.ts`) runs for 350ms and uses Telegram-iOS `ChatMessageTransitionNode` text-input → bubble bezier curves: horizontal motion on `cubic-bezier(0.23, 1, 0.32, 1)`, vertical motion on `cubic-bezier(0.199, 0.011, 0.279, 0.910)`. One Web Animation drives `translate` horizontally and `transform` vertically, each with its native easing on a shared clock. The `aria-hidden`, `inert` stand-in has fixed dimensions and paints plain text. It starts fully opaque with its text origin on the field's text origin (including the field's scroll offset). The clock starts on the frame after mount, after remeasuring the landing position. During flight, a scroll event updates the vertical destination keyframe on that same clock. The vertical curve blends from the fixed source toward the latest bubble position, so the scroll delta is weighted by flight progress rather than applied in full at lift-off. This leaves the fixed layer's layout unchanged during playback and does no per-frame JavaScript work when the transcript is still. The follow scroll uses the same vertical curve and duration (Telegram's `verticalListCurve`). The real bubble keeps its layout and is only `visibility: hidden`. The flown row skips the generic append fade. Voice, attachment, retry and reduced-motion sends do not fly. Deactivation, Assistant/runtime switches and unmount cancel the animation and remove the stand-in.

The three-dot status renders inside an assistant-style `surface-muted` bubble (36px tall) that scales in from its bottom-left; it stays absolutely positioned in the reserved 48px bottom padding.

Transcript group avatars and the typing bubble use 24px desktop artwork with an 8px gap, or 32px mobile artwork in a 36px gutter with a 10px gap. One sticky rail spans every card/file/text row in an incoming turn group, rather than belonging to its first or last row. Neither avatar shows the list-only green dot; the typing avatar does not add transcript height. Header and catalog avatar sizes are unchanged.

Desktop and mobile send flights both start as the bubble itself over the typed text; neither morphs from the composer frame.

Typing dots wait for both local send admission and the outgoing bubble's actual animation completion. Sending alone never activates dots; local processing or authoritative server work is still required. The flight completion callback also settles cancellation, and its UI gate is scoped to the runtime/contact. Reduced-motion and non-morph sends have no animation gate. This presentation gate does not delay requests or alter live working state.

Newly appended contact rows enter with a 180ms opacity/4px translation animation through Motion. Initial history, prepended pages, contact/runtime activation, and processing placeholders do not animate; stable message keys prevent streaming updates or persistence reconciliation from replaying entry. Reduced-motion preference disables entry animation. Animation never owns row height or scroll position; the existing auto-follow hook remains the sole scroll owner.

Assistant bubble React keys, part keys and Markdown renderer identity use runtime + assistant + turn + bubble index, so replacing a `:preview:*` message with its authoritative message preserves the mounted bubble and Markdown tree. Error rows retain their message identity. `data-message-id` and read acknowledgements continue to carry the actual message ID.

Transient state does not own transcript geometry. The content container always reserves 48px of bottom padding; one absolutely positioned three-dot status lives there during local processing/server work after the send/flight gate clears. Admitted preview rows stay in the domain model but are filtered from the rendered transcript before grouping/time separators. No sending label or extra streaming-caret line is painted. Working start/end, admission and streaming completion therefore do not insert/remove status-row height. No measured-height cache or monotonic min-height lock is used: primary text, images and cards retain natural layout.

The 1px read marker is absolutely positioned at the bottom of its relative bubble/error container. It still participates in intersection/read acknowledgement checks but never adds a flex gap or changes transcript height as the read cursor advances.

Snapshot and contact queries use `staleTime: 0` so reopening, focus/reconnect, and contact reactivation immediately revalidate instead of inheriting the global 30-second fresh-cache window. Activating a retained contact also invalidates its runtime's snapshot, sharing an in-flight snapshot GET without cancellation, since that observer may have stayed mounted. Published intermediate replies and `activeContactTurn` recover together without waiting for SSE or the next polling interval. Previous successful data remains visible if refresh fails; existing foreground polling cadence and disabled-contact polling behavior are preserved.

Within the same generation, an authoritative latest page replaces cached server messages from its first keyset through the latest end; a complete page replaces the full set. This reconciles reset-confirmation replacements even when deleting turn outputs moves the server tip backward. Older history outside a partial page remains cached, and generation/revision fences preserve newer state against stale responses. Optimistic and streaming overlays stay owned by the contact surface.

Each message root has a stable `data-message-id`. `useAssistantContactAutoFollow` exclusively captures the first visible message and its viewport offset before prepend, restores synchronously in layout, and compensates asynchronous image/content growth through its resize observer. User scrolling updates that anchor; bottom follow retains its existing gesture, keyboard, and inactive-surface contracts. The Chrome fixture covers a 20→40 prepend and delayed image growth above the reading anchor with ≤2px tolerance.

The anchor records the `scrollTop` it was captured at. A restore subtracts the scroll movement since capture, so wheel/scrollbar input that already moved the row is never undone and growth landing in the same frame as a scroll is still compensated; the scroll handler restores before re-capturing so that growth cannot become the new baseline. While a finger is down the hook only re-captures: a write would cancel the native pan. Images cannot cause that growth: contact images use `LoadingImage`'s fixed-height `contentFrame` (see `../ui/DOCUMENTATION.md#image-loading`). Other late growth during a held touch stays uncompensated, a known gap.

Render keys must be unique per row. Text bubbles use `turnID:assistant:bubbleIndex` so a live preview hands its DOM to the authoritative row; cards, files and errors key by `messageID`, because the server reuses a turn's bubble index across a text bubble and its card. Duplicate keys make React reorder rows during a prepend, which reads as a viewport jump. `AssistantConversationSurface.scroll.test.tsx` fails on a duplicate-key warning.

After the first transcript positioning, bottom-follow growth uses one 220ms ease-out Motion animation, retargeted only when the bottom changes. Each frame updates the accepted scroll baseline; upward intent, pending native upward movement, pagination, deactivation, identity/node changes and unmount stop the animation. Initial history and reduced-motion mode position immediately. Reading-anchor compensation stays synchronous and never animates.

`AssistantContactAttachment` consumes the cache lane's display lease for images and verified Blob for explicit file downloads. Stable scalar descriptor identity keeps ordinary polling from reacquiring a display URL. Runtime/descriptor changes and unmount abort work and release leases; late completions release immediately. Desktop/Capacitor receive cache-owned `yuri-asset` display URLs, while web/VS Code receive Blob URLs. Loading, failure and retry reuse shared Button/theme primitives and translated copy. Native download handling remains owned by the runtime/browser download boundary.

Contact scroll ownership starts each active Assistant at the latest bubble, follows streaming plus asynchronous markdown/image growth while the user remains at the bottom, releases immediately on upward wheel/touch/key intent, and resumes after a downward user gesture reaches the true bottom. Released reading positions survive contact refetches and content resize. Inactive surfaces detach listeners and resize observation and perform zero scroll writes. The contact scroller matches primary chat geometry policy (`overflow-anchor: none`, `overscroll-behavior: contain`), requesting application-owned anchoring and contained scroll chaining in supporting engines. Shared Markdown code cards use `overflow-clip`; mobile compatibility opt-outs target the named legacy card shells. The [iOS overflow validation](../../styles/ios-overflow-validation.md) confirms static Safari CSS and gesture ownership. Full contact streaming, asynchronous image growth, and primary-chat virtualization remain application-level validation tasks.

Touch intent accumulates consecutive directional samples across small moves, resets accumulation on reversal or nested-scroll consumption, and checks vertical dominance. Every bottom-pin entry checks pending upward DOM movement against the last accepted scroll position before writing, including layout commits that precede native scroll delivery. That baseline resets on Assistant activation/identity or scroller-node changes; ordinary streaming commits preserve it. The comparison accounts for the current scroll-range maximum so content shrink and viewport expansion can clamp the browser while preserving follow. Released growth/refetch/resize and bottom no-op frames retain a zero-write budget.

Resume requires a positive native scroll-position delta plus current downward or mouse-scrollbar intent within the existing 2px bottom tolerance. Each touchstart clears the previous gesture's direction; eligible vertical touch samples update direction immediately, while cumulative upward intent retains its existing release threshold. A no-growth layout that releases a pending upward move consumes that position as its baseline, so delayed zero-delta scroll delivery preserves release through subsequent growth. Mouse scrollbar intent survives direction changes within its intent window, allowing the same drag to return downward to the bottom.

Pending capability or snapshot uses a spinner (`common.loading`), never `assistants.state.unavailable`. A `/assistant/$id` selection whose assistant is missing stays loading until the snapshot settles. Unavailable is only for error, unsupported, disabled, or a missing assistant after that success. The mobile catalog skeleton uses the same loading label.

Legacy OpenCode binding, share, and queued `promptAsync` paths remain server-side for share/queue. Assign uses `promptAsync` only on the dedicated worker session. They are not the user-visible contact thread.

`AssistantConversationSurface` previously hosted the shared `ChatContainer` shell. That path is retired for Assistant. It injects the Assistant session/directory, secondary `ChatInput` surface, embedded `SessionSurfaceContext`, and host `onRevertMessage` / continuous-only `onEditMessage` so message/timeline revert and sent-message edit restore into the Assistant draft partition (`surfaceDraftKey`). Continuous staged edits are owned by `assistantStagedMessageEdit.ts`, scoped by `transport + assistantID`, and serialized per scope for stage and best-effort rollback cleanup. `AssistantView` uses `stageExclusive` for continuous edit while primary `stagedMessageEdit` remains untouched. Staging retains an opaque CAS rollback handle for binding and runtime cleanup. Assistant send synchronously clears its staged marker and delivers the restored Composer content through the ordinary new-message path.

Revert success and successful `/new`/compact/shortcut-new intentionally clear the staged identity only (no pre-stage draft rollback): those paths are user-explicit history/binding replacements that already restore or replace the composer body through the existing command/revert consumption path; rolling back the pre-edit draft would fight that intentional replacement. Remote create/compact failure retains the stage. Stateless Assistants set `mutateSession: false` and omit `onEditMessage`, which removes edit/revert from message and timeline actions; continuous Assistants keep mutation. History segments stay read-only via source-scoped surfaces. Task and subagent rows use the same destinations as primary chat: desktop and iPad open the nested session in the right-hand `ContextPanel` (AssistantView mounts it with the assistant workspace directory), while phone, mobile web, and VS Code redirect into that session. Archived history rows keep nested navigation while remaining non-mutable. The surface also provides `openSourceSession`, so each Assistant reply can jump into its underlying OpenCode session in Chat for follow-up. On the dedicated mobile phone shell (Capacitor phone and hosted H5), that jump mounts chat through `useMobileNavigationStore.openSession` — the same secondary-route contract as scheduled-task history open — because `setActiveMainTab('chat')` alone does not mount the phone chat page. Desktop and iPad keep the main-tab + `setCurrentSession` path. The transcript uses the same MessageList / StatusRow / question-permission / timeline / auto-follow path as primary chat; Assistant does not keep a forked rendering tree. Assistant-only ownership stays in `AssistantView` (list, selection, binding, admission). `AssistantView` owns the complete secondary surface identity, scoped draft resources, scoped provider/model/agent/variant catalog (agents filtered via shared `chatComposerCatalog` / `filterVisibleAgents`), binding backend, command policy, activity, and shortcuts. Global Ctrl+X leader chords and agent-cycle hotkeys target the active mounted composer surface (`activeChatInputSurface`), not the primary chat tab alone. Assistant drafts and attachments use a stable transport-scoped `surfaceDraftKey` partition per Assistant. Selection PATCHes use latest-wins serialization keyed by Assistant ID, transport identity, and runtime generation; identity activation establishes the authoritative caller identity, while stale enqueue and flush callers reject with `AssistantSelectionStaleError`. Each selection flight owns an `AbortController`; retirement, disposal, and identity activation abort its in-flight conflict refresh. The selection backend verifies that identity before conflict refreshes and retries, then verifies it again after every asynchronous refresh boundary. Identity changes reject active selection and flush waiters as stale and isolate the new selection flight. A provider or model change clears the variant. Selection PATCH busy must not disable the composer textarea — Tab agent cycling stays focus-stable like primary chat. Hosted secondary composers must not block send on a missing directory session-list entity: the Assistant binding is authoritative, and mobile share/new often rebinds before the managed-workspace index has the row. When the session is busy, follow-up “queue” only admits through the server-backed queue; legacy/frozen ownership falls back to steer so share-busy turns stay sendable. ChatInput flushes the selection before direct or queued delivery. Assistant commands retain standard custom and skill routing; fork, thread, and branch commands are unavailable. Assistant SQLite owns admitted message durability; OpenCode sync owns richer live message content and replaces the matching SQLite fallback.

The current availability policy is authoritative for staged send behavior: sent-message restoration is best-effort. Assistant send clears the staged marker and delivers the captured Composer content through the ordinary new-message path; restoration state never gates delivery. The registry has no commit-before-send operation.

An admitted composer send completes immediately while bounded background materialization retries refresh its returned binding. The stable-ID pending user row remains visible until the same message ID appears in authoritative live or Assistant history, an explicit send failure removes it, or the runtime/component lifecycle releases the local surface state. Runtime changes retire delayed refresh work and clear every pending Assistant row.

Current hosts always enable Assistants and seed one `Yuri` contact on the first snapshot when a connected model is available. Settings has no global enable switch or corresponding search target. Existing contacts are preserved, and deleting the last contact does not recreate it. Supported instances with an empty catalog (no configured model yet, or explicitly deleted contacts) show onboarding. The primary action opens Settings → Assistants, records a create intent, and focuses the assistant name field after the settings page mounts. Successful creation invalidates the Assistant snapshot; the still-mounted Assistant surface selects the new first assistant after Settings closes. Pending catalog reads stay on the loading spinner. Unsupported, legacy-host disabled, transport-error, stale-data, assistant-disabled, and invalid-model states remain distinct from that spinner.

On native iOS and Android only, the first supported, enabled Assistant-page visit shows `AssistantShareWelcome`. It is dismissed per device with `yuri:assistant-share-welcome:v1`; the dialog explains the iOS Share Sheet, Android Direct Share, and selecting an Assistant target that receives shared content in its Inbox Topic. The compact Assistants Settings sidebar has no introductory description or separate welcome-dialog entry. On iOS, an admitted Assistant composer send donates an `INSendMessageIntent` through the native share bridge with identity and generated avatar metadata only; message content stays out of the donation. Share Extension submissions perform the same donation inside the extension, and suggested-recipient launches route by the donated `conversationIdentifier`.

`queries/assistantQueries.ts` is the current-instance HTTP and TanStack Query boundary. Snapshot and capability keys begin with the active runtime transport identity. `fetchAssistantSnapshot(signal)` performs an abortable direct snapshot read for stale selection-conflict recovery; it parses the route response without Query cache writes or retries. Ensure and new return `SessionBinding`; compact returns `{ binding, summarized: true }`; messages return `{ binding, messageID, admitted: true }`. Snapshot hooks listen to the shared `yuri:assistants-changed` revision tip and invalidate only their exact runtime snapshot; returned bindings older than the cached Assistant generation are ignored. Assistant history uses a transport-, Assistant-, and binding-scoped `useInfiniteQuery` over `GET assistants/:id/messages?before=&limit=`. Both the history `queryFn` and `ensureAssistantSession` capture transport identity and runtime generation first, wait for `waitForSessionStartupBarrier()` before any network request, then re-assert that the captured identity is still current so a barrier-held boot cannot silently rewrite the flight onto another runtime. The surface reads one persisted history page initially, retains each server `Message`/`Part` plus its source session ID, inserts the existing session dividers before the current binding, and merges current-session SQLite rows with live messages by stable message ID. Timeline loading exhausts the live session sync page first, then requests the next Assistant history page only after live pagination is complete. History host `loading` is initial/next-page fetch only (not background refetch); `complete` is true when there is no next page or the history query has errored so load-older cannot spin forever. When assistant-owned history rows are already rendered, a live-session prefetch failure must not replace the transcript with the chat history load-failure wall. A share operation carries top-level `sessionID` and `messageID` plus its persisted state, phase, attempt, lease, and error fields. It polls `share-operations/:operationID` with its captured runtime identity and generation; only `completed` settles delivery, while `failed` and `unresolved` retain structured errors. A consumer that needs a completed share binding reads a fresh Assistant snapshot or calls ensure. `AssistantView` calls ensure only while the active Assistant has no authoritative snapshot binding; an existing binding proceeds directly to session materialization. Assistant activity and streaming presentation derive from the scoped standard OpenCode sync state after HTTP admission. Ordinary message admission uses a soft `ensureSessionRenderable` so the transcript updates in place from live sync; force rematerialization is reserved for `/new`, compact, and explicit retry. Full-body loading only covers cold empty transcripts, never a background refresh of an already-rendered conversation.

`stores/useAssistantUIStore.ts` owns current-runtime assistant selection, the transient Settings create-request revision, the client-global default share identity (`serverInstanceID + assistantID`), and persisted complete Assistant catalog partitions keyed by connection key. Persisted selection stores only the assistant ID. `MobileShareBridge` validates share targets after runtime switches, reads a fresh Assistant DTO, dispatches by assistant ID, and opens that assistant. Generic Android shares remain unassigned in native durable storage until the full-screen in-app recipient page assigns an enabled Assistant from the persisted catalog; this selector is a complete page using the shared `MobileDetailNavigation` secondary-page treatment, not a bottom sheet or a locally recreated bordered header. Android Direct Share retains its native exact target and bypasses the picker. Android share-draft handoff journals its exact assigned runtime target through `materializing`, `materialized`, and `cancelled`; a durable draft snapshot includes a stable synthetic receipt marker, cancellation retains the journal, successful target navigation finalizes it, and marker removal preserves existing attachment views in the Composer. Its durable outbox assigns each native share operation one OpenCode-compatible `msg_` message ID before network work; retry, resume, and WebView restoration reuse that ID, while `operationID` remains the native UUID.

Settings uses the standard split-page shell, background, border, spacing, sidebar layout, list rows, and semantic selection state shared by Agents, Providers, and Projects. Its Settings-only selection stays transient. Existing Assistant details include compact scheduled-task rows sourced from the Assistant mapping route. While that route is unavailable, contact transcript schedule cards join against the live global scheduled-task catalog; mapping and partial-project failures stay visible with Retry, and cached rows remain available. Selecting a row opens the shared Scheduled Tasks surface. New assistants default to the managed workspace (`workspacePath: null`); registered project options come from `useProjectsStore` and save their canonical paths. A removed project referenced by an existing assistant remains visible as a read-only current-path option until the user chooses a registered or managed workspace. Workspace changes are saved through the Assistant update route, where the server creates and binds the replacement session. Assistant UI contracts and mutation drafts carry no skill-root field.

Focused tests verify desktop and mobile menu order, independent scheduled-task visibility, empty-catalog Settings routing and create-field focus, phone catalog-to-conversation navigation, split Settings structure and responsive workspace selection, removal of topic and skill-root UI, semantic Assistant theme tokens, Assistant secondary surface isolation, and shared `ChatContainer` host / `ChatInput` consumption. Keep standard chat behavior unchanged when extending these shared surfaces.

A persisted session card status `cancelled` denotes a user-interrupted watch. It displays the localized cancelled label and takes precedence over trailing live idle/busy events; only an explicitly rearmed watch changes it.


The contact composer is send-only: its contract excludes `onStop` / `stopLabel`, and the contact surface has no interrupt/abort action. Processing and authoritative server work drive transcript feedback, never the send button's pending state. Users can send follow-ups while the Assistant is replying, through the same contact admission path without interrupting the current turn. Only upload/admission pending blocks duplicate submission and attachment changes; the textarea stays mounted, enabled and editable for the next draft. Web, Electron, VS Code, hosted mobile and Capacitor share this behavior. Primary Chat stop controls and Assistant tools for managing worker sessions are unchanged.

Below pinned contacts, desktop and mobile ordinary contact lists share `sortAssistantContacts`: descending latest visible message `createdAt`, with stable source order for ties. Incoming and outgoing messages both advance interaction time, so a new sent message also ranks ahead of older unread messages. Unread state, unread volume, and configuration `updatedAt` do not rank contacts; marking read preserves the interaction order. Empty histories and legacy missing timestamps stay below timestamped contacts. Each list memoizes the bounded (at most 100 contacts) snapshot partition/sort; no per-contact requests or token-frequency sorting are introduced. Settings catalog order is unchanged.

Navigation uses `useAssistantNavigationAvatar` to select an identity seed with the
same order among enabled contacts. Its narrow selector exposes only identity/seed;
work, unread counts and unrelated metadata do not restart the animator. React web,
Electron, VS Code and hosted/Capacitor web-dock navigation use an idle live face
with `randomizeShape`: every 4–7 seconds of active animation it chooses a different
shape from the sixteen picker shapes and blends through the existing body
spring. The most recently contacted Bot still supplies pigment and motion
preference; no stored recipe, individual contact face or new-Bot default changes.
Navigation eyes are opaque fixed artwork colors: pure white in the app's light
theme and pure black in its dark theme, never holes showing the dock/selection
behind them. Live animation, reduced motion and saved motion-off use the same
policy; ordinary contact faces and exported share thumbnails remain unchanged.
This ambient motion is not a work indicator. Empty/disabled catalogs restore the
default icon, and unread/activity badges retain their independent authority.

The cycle runs inside the existing bounded player advance and shared 30Hz clock,
not an interval or React update. Hidden/offscreen/reduced-motion faces stop and
paint their static identity; resume never replays missed changes. `size-full` on
the live SVG keeps Button's generic 16px icon rule from shrinking mobile artwork.
The native iOS dock is unchanged: `MobileTabsRoot` continues to send system tabs,
badges and activity, not per-frame SVGs. Its web fallback uses the ambient face.

Mobile web navigation keeps all icon slots at 23px with centered contents, preserving identical label baselines. The filled avatar artwork uses a centered 23px box with gentle 105% scaling (24.15px artwork box) to balance its visual weight against the outline icons; idle morphing and hover shrink/bounce remain unchanged. The default glyph, badges, and slot geometry do not scale. Native iOS retains its existing system icon slot. Verify painted bounds as well as box sizes.

Mobile contact cards expose Edit/Delete by left swipe, using the same `useMobileSwipeActions` and `MobileSwipeActionRail` as homepage session rows. Long hold does not open a menu. Vertical gestures keep scrolling, a swipe suppresses navigation, tapping a revealed row closes it, and only one rail stays open across both surfaces. Actions close the rail and reuse existing Settings/delete-confirmation flows. Desktop context actions are unchanged.

The contact session mention composer uses the regular Chat Composer document/reference codecs and `ComposerTriggerIconMark` overlay for session chips. Its external draft remains queue-canonical `@session:<id>` (no inline JSON metadata); selected titles are local display data, while exact IDs survive insert/edit, atomic delete, undo/redo, copy, and cut. Clipboard references serialize canonically instead of losing identity as labels. Incoming canonical drafts materialize through the same shared session codec. Referenced transcripts are read through the assistant's bounded `read_session` tool; a mention alone does not authorize worker mutation.
