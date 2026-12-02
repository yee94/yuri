# Composer module

Session-reference selection keeps its necessary `ensureSessionRenderable` read.
The subsequent `ensureSessionMentionTranscripts` historical prefetch runs only
outside mobile layouts, Capacitor and hosted mobile surfaces. Mobile sends use
the loaded transcript plus the existing read-only session lookup instructions;
manual history loading and send admission reconciliation remain available.
`session-mention-instruction.ts` owns the shared retrieval card used by Web and
NSH. NSH sends the confirmed session metadata without fetching referenced history.

## Native composer cleanup

### Foreground native ownership

Native eligibility requires an active, foreground primary **presentation**, not a
local-resource `kind`. Remote main chat has that presentation while preserving its
explicit secondary resource/backend contract; panel and background chat never do.
The local retained page receives its foreground activity from `ChatContainer`.
Web, Electron, VS Code, hosted mobile, Android and unsupported iOS continue on the
existing web editor path; native preference/plugin/platform checks still apply.

`NativeIosComposerBridge` is keyed by the complete DraftKey (including remote
Hub/Host identity). Its layout claim installs one current instance token in
`native-ios-composer-session`; no render-phase handler mutation is allowed.
Native listener registrations belong to that claim, and superseded listeners or
pending installations cannot deliver, present, update, focus or release the new
owner. Prop publication and leave-conceal closures check the same token; delayed
Web submission checks it again before dispatch. Release clears handlers, hides
and clears the native document class immediately; only the current token may do
so. The glass view itself is reused, not rebuilt on Host/draft handoff.

The mounted production composer test covers local → remote A → same-ID/directory
Host B → local, concurrent panel/background views, raw store text and attachment
isolation, stale events, external preset/CAS and 50 unrelated parent updates plus
50 native text events without listener rebind or text/thumbnail/model-icon echo.
Bridge/session tests cover inactive and superseded mounted owners, late listener
installation, delayed send and cleanup CAS. These are React/bridge operation and
correctness tests, not actual UIKit/IME/Relay or input-to-paint acceptance. Native
payloads have no Host/draft token; platform validation must independently verify
the native-to-Capacitor event ordering at a real handoff, rather than treating a
synthetic stale-listener replay as proof of every native queue ordering.

`native-ios-composer-session.shutdown()` always clears DOM presentation state,
but only calls native `dismiss()` after a warm/retain lifecycle. Repeated shutdown
is idempotent. Mobile web startup can disable native UI without invoking the
iOS-only plugin; this path must not produce an unhandled Capacitor rejection.

## Input responsiveness contract

Typing is the highest-priority interactive path. This contract applies to primary/new-session and secondary composers, their pickers/toolbars, draft subscriptions, autocomplete, and shared state that can invalidate them. Regressions block acceptance of the affected change.

### Work ownership

- Composer text is literal, including Markdown and fenced code. `ChatInput` never runs Markdown/code tokenization for input decoration. The overlay is reserved for references, commands, attachment citations and provisional dictation; without those decorations, the textarea paints its own text and owns caret/selection in the same layer.
- Keep text echo, caret/selection and IME composition immediate. Defer ancillary work, never the authoritative input value. Preserve paste, undo/redo, references, send snapshots and draft durability semantics.
- Per-keystroke work is bounded by the edited document and active suggestions, not total projects, sessions, branches, models, agents or transcript history. Subscribe to the current draft's exact fields; unrelated entity updates must not fan out into composer work.
- Closed pickers perform **zero catalog enumeration and zero row/label construction** during typing, including after opening and closing once. Render expensive children as components inside the popup/sheet presence boundary. JSX `.map()` arguments execute in the parent even when a portal eventually returns `null`; CSS hiding and memoizing the outer popup do not establish this boundary. Let the existing presence owner retain rows through exit animation.
- Keep network waits, synchronous storage writes, global catalog scans and transcript recomputation off the text-echo path. Coalesce ancillary persistence/derived work through its existing owner; retain explicit flush-on-send and lifecycle guarantees.
- Independent idle controls (including ASR) perform **zero leaf Hook evaluation and zero subscription setup/cleanup caused by unrelated draft edits**. Keep callback adapters stable at the production JSX boundary and verify latest-state delivery plus DraftKey teardown. Follow `.agents/skills/ui-api-decoupling/SKILL.md#callback-boundaries-on-high-frequency-paths` for Hook selection and identity rules; stable callbacks alone do not isolate a leaf from parent renders.

### Acceptance gate

1. Run the owning behavior tests and `components/chat/composerClosedPickers.test.tsx` for input/adjacent-control changes. Its 300-entry catalogs and repeated closed/open/closed renders are the minimum scale guard; use the larger reported scale when available. Extend operation-count coverage at the real call site for each new source of work. A component render count alone does not detect selectors or JSX construction performed upstream.
2. Exercise continuous typing, deletion, Chinese IME composition, paste, undo/redo and autocomplete for changed editing behavior. Check first entry and typing after picker dismissal. For store/subscription changes, also exercise concurrent streaming and unrelated-session updates. Verify text, selection and focus as well as timing.
3. Measure at least 50 input events per relevant browser scenario on a recorded device/browser/build and dataset. Record median, P95 and maximum synchronous input-processing time separately from input-to-next-paint latency. Budget: synchronous input processing **P95 ≤ 16ms**, with **no input-attributable main-thread task ≥ 50ms**. Measure input-to-paint for scheduling/layout regressions; passing handler timing alone does not prove visible responsiveness. Compare before/after under the same configuration, separating profiler/development overhead from production behavior.
4. Use deterministic operation counts in unit tests rather than machine-dependent millisecond assertions. Browser measurements cover the timing budget; a production build, type check or happy-dom run alone cannot satisfy it. Report untested runtimes and any missing evidence explicitly; an unmet budget remains unresolved, not an accepted tradeoff for an ancillary feature.

The closed-project/branch regression and its implementation boundary are documented in `../components/chat/DOCUMENTATION.md#composer-closed-picker-work`. This is the canonical input-performance contract; other guides link here instead of defining competing budgets.

### Input Hook ownership

`ChatInput` uses `useEvent` for event-time callbacks, `useMemo` factories for
render-time store selectors, and module-level helpers for context-free transforms
and project labels. Submission routes call the event handler directly rather
than maintaining a parallel callback ref. Per-operation send/flight closures keep
their captured scope so an asynchronous completion cannot release another surface's flight.
ESLint rejects `useCallback` in ChatInput and its textarea layout owner.

`components/chat/useComposerTextareaAutosize.ts` owns textarea sizing, the stable
imperative resize callback, and one layout effect for text, expansion, platform,
and dictation-height changes. Simultaneous changes perform one measurement;
unrelated parent renders perform none. Text growth avoids the shrink/grow cycle;
deletion, collapse, and dictation finalization permit shrinking. Autocomplete's
resize subscription uses `useEventListener` with a target resolver: in the installed
ReactUse version a bare null target defaults to window, whereas a resolver returning
null disables registration. Text edits do not rebind that listener.

Regression coverage: `ChatInput.hooks.test.tsx` checks current-render draft selection,
selector identity, resize listener lifetime and latest callbacks;
`useComposerTextareaAutosize.test.tsx` checks operation counts, expansion/collapse,
text growth/deletion, dictation finalization and scroll preservation.

`ChatInput` keeps the primary selection catalog reference stable across draft
edits and passes an event-time selection callback through the memoized adapter.
The catalog changes only with its provider/agent/variant collections or readiness
flags; the callback sees the latest committed surface. Recreating either on each
keystroke defeats `MemoModelControls`, including its closed-tooltip formatting
and Hooks. `ChatInput.hooks.test.tsx` executes the production catalog, adapter and
JSX boundary for 50 edits with zero extra leaf evaluations, then checks callback
freshness, catalog replacement and active-surface changes.

Session title materialization accepts a `get`-only lookup and resolves titles only
for actual references at restore time; typing never constructs a global title map.
Mobile Agent/Model controls share stable catalog references and `useEvent` adapters
at the production JSX boundary. Unsupported platforms never mount
`NativeIosComposerBridge` or evaluate its labels/Hooks. The bridge sets the native
DOM chrome class in the layout phase and retains the process-owned overlay across text/draft updates,
then releases it on unmount. Browser edits leave sizing exclusively to the autosize
layout owner; their deferred DOM correction runs only for an actual text/caret
correction. `ChatInput.hooks.test.tsx` counts 50 edits at these call sites;
`NativeIosComposerBridge.test.tsx` covers layout, callback freshness and teardown.

## Document and delivery ownership

### Web selection across owner unmounts

`use-composer-selection.ts` retains textarea start/end/direction at the departing
ChatInput's layout cleanup and restores them only after the same draft record's
controlled text is committed. This covers local → remote → local, where the local
production composer is actually unmounted, not merely hidden. Selection is
process-local continuity, not durable draft metadata: weak store/record keys keep
Hub and remote stores isolated and release replaced/deleted records naturally.
An external CAS (even replacing identical text) invalidates the old selection;
cleanup must still match the live record, DOM text and latest mounted owner.
An older concurrent owner's cleanup cannot overwrite a newer owner's snapshot.

Session-switch transcript selection cleanup must not clear the document Selection
while `textarea[data-chat-input="true"]` is focused. Chromium's `removeAllRanges()`
then exposes the textarea range as 0–0 until blur, even though its text and draft
record are unchanged. A restored local composer can mount before a later switch
intent and second remount; capturing that temporary 0–0 loses continuity. The
transcript menu still dismisses on every intent and clears non-composer selection.
The selection owner must not compensate by replaying an older user range or
weakening its current-record/latest-owner fences.

Restore never focuses, schedules a retry, or writes a draft revision. Explicit
input/focus/selection cancels any pending text-materialization restore, so later
user intent wins. Native-owned iOS document sinks are excluded; ordinary input
fields do not mount this owner. Existing session-entry and action focus policies
remain separate and unchanged. Per-edit work is a constant-size current-record
lookup, with no subscriptions, catalog scans or persistence writes added.

`RemoteChatContainer.composer.test.tsx` replays the sanitized real candidate-final
selection fixture through mounted production ChatInput/RemoteChatContainer and
their actual draft stores. `use-composer-selection.test.tsx` mounts the production
controller against `createInputStore` to cover owner switches, backward selection,
external CAS, stale cleanup, focus preservation, and 50 unrelated-draft/typing
updates. The production composer test also covers restore → session-switch intent
→ second remount, a newer user range, and focused/unfocused/no-intent controls.
Its explicit Chromium Selection double is backed by an isolated browser API
control; happy-dom itself does not implement that interaction. These are
correctness/operation-count guards, not Electron,
iOS, IME or browser timing acceptance.

`components/dictation/useHoldToTalkInput` shares only hold-to-talk state between Chat and Assistant inputs: the global dictation setting, runtime/capture availability, current hint and stable `onHintChange` callback. Callers supply surface availability and mount `HoldToTalkComposer` only while enabled, releasing capture when the global setting turns off. Disabled surfaces receive a null hint. Each input independently chooses its placeholder and localized copy; Assistant idle/disabled copy retains its contextual Assistant name. Gesture/audio behavior stays in the shared component; drafts and sends stay with each input owner.

Mobile hold-to-talk sends on release by default; sliding to the upper-right target edits the transcript instead, while the left target cancels. Returning to the center restores send. Hold-to-talk target transitions use the shared mobile haptic gate: entering cancel/edit gives medium feedback, returning to the center gives light feedback. Repeated movement within the same intent gives no feedback. These transitions bypass streaming cadence; haptics remain limited to visible, active Capacitor apps with native haptic support.

Desktop ASR uses `DesktopDictationButton` in the composer action row when
dictation is enabled and capture is supported (web/Electron, not VS Code).
The microphone stays visible as a filled glyph in primary-foreground over a
`--voice-active-fill` (fixed `#3BCC80` in dark mode and `#38CD80` in light mode for both dictation and read-aloud; see the styles module's color calibration) disc with two compact breathing halo layers while recording
(reduced motion keeps them static). Its button has no
background. The same `VoiceActivityIcon` treatment is used by active read-aloud;
clicking again, plain Enter, button blur, or window/background blur after capture starts
finalizes recognition into the current draft without sending it. Permission-dialog
window blur before capture starts is ignored. The component is keyed by DraftKey,
so changing drafts/runtimes tears down capture and fences late results through
`useDictation`. Recording updates stay local to the button rather than invalidating
the composer; no transcript overlay or duration meter is mounted on desktop.
The desktop dictation leaf is memoized at the ChatInput boundary with stable
event callbacks, including final transcript insertion. Ordinary draft edits do
not rerun its dictation/audio Hooks or callback synchronization effects; local
recording state and subscribed settings still update the leaf normally.
Mobile footer microphones reuse this leaf with `interactionMode="mobile"` and
the same inline provisional-text decoration. Compact and expanded controls share
one capture owner and the same filled `VoiceActivityIcon` recording disc and halos.
Mobile capture only finalizes on another microphone click;
blur, touch elsewhere, scrolling, visibility changes and keyboard actions do not
stop it. No dictation overlay or desktop keyboard hint is mounted for this entry
point. Draft/runtime disposal retains the existing cleanup boundary.
While mobile click-to-record is active (including finalization), normal autosizing
continues as transcript text grows, up to the existing height limit; explicit manual
height modes retain ownership. Each transcript update scrolls the textarea and
its underline overlay to the bottom in the same layout phase without moving focus.
Desktop also supports a 500ms left-button hold on the editable textarea, without
modifiers. After pointer-release finalization, focus returns to the same textarea with
the caret at the end, without scrolling. Draft disposal, backgrounding or focus moved
to another control prevents this restoration. Short clicks retain native focus;
dragging more than 6px, keyboard input,
pointer cancellation or backgrounding cancels the pending hold. The timer rechecks
editability and text selection before capture. The idle placeholder preserves the usual
input instructions and appends mouse hold-to-talk guidance inline, without adding a line break or changing input height.
The shared web composer uses a solid surface fill with a 1px border, lightly gray
in light mode (50% interactive border) and transparent in dark mode.
Border space stays reserved in both idle and focused states; ordinary focus adds no ring.
In light mode the fill uses surface background with a restrained glass-style
shadow: a short 2px/6px drop shadow at 4% foreground opacity and the shared glass
top highlight, without an outer edge halo. Hover and focus leave the fill unchanged.
In dark mode it mixes surface
background with 8% surface foreground at rest and 11% on both hover and focus
within, without a shadow. Focus never further intensifies hover.
Color transitions take 150ms and respect reduced motion.
Mobile web expanded composers inherit this shared material without CSS overrides;
compact composers use the same light/dark fill, border and shadow recipe.
Session web composer Send controls always use the inverted filled-circle arrow,
including empty or blocked drafts and floating follow-up controls. Disabled Send
keeps the same geometry at 50% opacity; admission and Stop behavior are unchanged.
The attached queue card shares the composer's palette and border on desktop and
mobile without stacking another elevation shadow. Its dark fill uses 4% foreground
instead of the input's 8% to separate the rear queue from the front input.
Desktop queue controls are 24px tall with 1px row padding above and below
(26px total), plus 4px card padding above and below.
The desktop dictation lifecycle uses `--voice-active-fill` for the 1px composer
border without an additional focus ring, including microphone/connection initialization
and finalization. Loading and listening share the active composer presentation,
including its caret, placeholder and border. Throughout desktop capture startup, recording and finalization, other footer
controls become 40% opaque, including the complete agent, model and variant selector
group. Opacity applies once per group, not again to nested buttons; the dictation
control stays fully visible.
Held capture replaces the mouse pointer with a small theme-green animated three-bar
listening indicator. Its position follows pointer events through a DOM transform without
React updates; reduced motion leaves the bars static. Release restores the normal pointer.
During microphone and stream initialization, the microphone button shows the B2 lens
animation (three orbiting dots with depth blur, theme green, static under reduced motion)
without visible loading text; the pointer shows the same B2 animation, then switches
to listening bars when ready. The desktop leaf waits for the
complete `startDictation()` promise (audio plus initial stream setup) before replacing
the loading glyphs with recording glyphs and the microphone-side release hint.
Mobile footer microphones also show B2 during initialization and finalization.
`components/dictation/DictationLoading` is the single B2 renderer shared by the desktop
pointer, desktop/mobile microphone buttons and mobile fullscreen overlay, including
both initialization and finalization. It adds no visible label, background or halo.
The fullscreen overlay horizontally centers its 72px loading indicator in the normal
ASR caption area, retaining that area's existing vertical position;
compact microphone and pointer indicators retain their own sizing.
Mobile hold-to-talk keeps its overlay in B2 loading after release, without gesture
targets or visible loading text, until confirmation completes; edit focus resumes then.
Release awaits the complete `confirmDictation()` operation: audio teardown flushes
remaining samples, then stream finalization returns the corrected transcript. During
that entire wait the desktop mic shows B2 loading and the composer stays active;
repeated confirmation is blocked. Final success or failure ends that local wait.
Desktop recording renders a green caret
at the end of the existing text overlay, without changing textarea metrics. Text updates
illuminate a compact, vertically contained halo extending behind the caret: an 80ms
attack followed by a slow fade across a 1600ms animation; an idle caret does not
pulse. Reduced motion disables the halo. The native text caret is hidden.
Release, cancellation and capture teardown remove the global selection override.
At hold activation the non-input dictation control captures the pointer and the
textarea blurs, ending native drag selection. During held capture, selection-start and mouse-drag defaults are suppressed and
textarea/document selections are collapsed; pending holds retain native selection.
Held recording shows “Release to confirm” beside the mic. The initiating
pointer is tracked on window capture: leaving the field does not
stop capture; left-button release finalizes into the draft without sending.
Pointer cancellation cancels recognition. Recording transitions alone
are published to ChatInput; ordinary keystrokes and pointer movement add no renders.
While recording, a small muted hint to the right of the microphone shows Enter
to confirm. Capture-phase Enter handling suppresses composer
submission during recording/finalization; modified Enter and IME composition are
left untouched, and key-repeat does not confirm again. Esc stops recognition and
clears provisional highlighting while preserving all current input text.

Prompt attachment delivery is owned by `lib/opencode/client.ts`: non-images become synthetic text path references, never native `files` that OpenCode eagerly reads into context. Reference instructions have explicit `<system-reminder>` / `</system-reminder>` boundaries, matching OpenCode V2 editor context. The shared `wrapSystemReminder` / `stripSystemReminders` contract keeps them hidden after V2 flattens text parts and loses per-part `synthetic`; authored mentions and subsequent authored text remain visible. JSON-quoted attachment names/paths escape `<` so filenames cannot terminate the block. Only images with a verified size at or below 20 MiB remain native attachments; oversized or unknown-size images become references too. The shared builder covers ordinary/queued sends, first-message creation, additional parts, and command sends. Inline data/blob attachments are uploaded through `runtimeFetch` to the active host's temporary directory before references are emitted; relay/browser/mobile clients reference the returned host path, not a client path. Existing host `file://` references need no upload. Runtime switches during upload/stat discard the send. Upload/inspection failures remain failures rather than fabricated usable paths.

`skill-attachments.ts` converts canonical `[skill:id]` tokens in non-synthetic send text into deduplicated native V2 prompt attachments. Both existing-session sends (steer/queue) and combined first-message sends use it. Canonical text remains intact for history and draft restoration. Catalog `name` is the path-derived skill ID, not frontmatter display text; leading legacy `/id` invocations are resolved against the installed catalog before canonicalization.

`document.ts` owns normalized document ranges, validation, canonical materialization, and send-plan preparation. `extensions.ts` owns each reference strategy's payload validation, decoration shape, semantics, opaque-payload budget, canonical codec, and resource identity. `inline-attachment-sync.ts` owns inline attachment citation range find/strip helpers (images, documents, and VS Code files/selections) and Draft text+mention rebase when an attachment is removed; `input-store.removeDraftAttachment` clears those citations in the same revision so ChatInput does not hand-sync textarea text after remove. `reference-history.ts` owns bounded undo/redo snapshots for complete Composer reference documents. `use-composer-controller.ts` owns DraftKey-scoped local editing, store commits, history preview, submission capture/recovery, and post-commit resource deltas. Chat surfaces use the same controller and provide an explicit stable `DraftKey`; primary session and new-draft keys retain their existing durable encoding, while `surface` owners isolate secondary surfaces.

Session reference payloads optionally retain `directory` and the complete
`target: { hubId, hostId, instanceId }`. A present malformed target (including null,
partial or empty identities) rejects the reference; a target requires a directory.
Legacy unscoped tokens retain their exact `@session:id` bytes. Scoped canonical
text is `@session:{"sessionID":"id","directory":"raw cwd","target":{"hubId":"hub","hostId":"host","instanceId":"instance"}}`
(target omitted for directory-only local references). JSON escaping preserves raw
paths, including spaces, quotes and Unicode. Materialization and durable sidecar
validation retain that scope, and remote labels never borrow the Hub title for a
same-ID session. Direct-send semantics also retain both fields. Local transcript
delivery/hydration explicitly rejects remote semantics; remote chat validates the
target against its captured entry before any backend reads/writes. Assistant
contact drafts/send text use the scoped canonical form directly. The real
Assistant picker → durable sidecar → canonical → contact-message HTTP regression
lives in `components/assistants/AssistantSessionComposer.test.tsx`.

External, recovery, serialization, and materialization boundaries use full Composer validation. Browser-local edits use trusted normalization after the Draft parser or insertion validator has established typed payloads; it validates structural range and budget invariants without another opaque Paste Unicode scan. Native dictation and IME replacement ranges stay under browser ownership when reconciliation preserves their text and selection, except on Capacitor iOS primary chat: `YuriComposer` presents a native `UITextView` overlay, ChatInput keeps the web textarea as a hidden document sink, and complete text (not marked-text ranges) crosses the bridge. Active IME composition suppresses imperative value, selection, and atomic-selection correction until `compositionend`, preventing iOS marked text from becoming a native blue selection. Reconciliation emits `requiresTextCorrection` from reference-range expansion, and imperative textarea correction runs only when this structural signal or caret mapping requires it. Unicode metrics use a shared bounded 400k UTF-16 LRU cache.

Add a reference kind by extending the durable draft union, then add its exhaustive strategy in `extensions.ts`. A strategy supplies its decoration and send contribution; ChatInput structurally merges the decoration into `HighlightRange` and keeps rendering, paste labels, and temporary attachment behavior locally. Chip-like mentions share one metric-safe visual contract in `inline-visual.ts`: `ComposerTriggerIconSpec` defines any trigger, icon, label, and optional suffix; `composerTriggerIconDisplay()` adds the durable em-space icon slot; `composerTriggerIconVisual()` maps the exact source display into the overlay; `composerTriggerIconText()` produces semantic delivery text. `COMPOSER_TRIGGER_ICON_SIZE_CLASS` owns the shared Composer and sent-message icon size for Session, Skill, Command, image, and attachment references. Session, Skill, Command, and attachment/image citations use the reserved em-space slot so a fixed 1em×1em icon well stays inside textarea metrics. `ComposerTriggerIconMark` centers that well in the trigger run with equal left/right inset (`COMPOSER_TRIGGER_ICON_LABEL_GAP`) so lead-in air and icon→label air stay balanced across `[`/`@`/`/`. Legacy compact source text (`[file]` without the slot) still renders, but may overflow a narrow trigger. Durable Skill references retain a `skillName`, serialize as `[skill:name]`, and display as an `@skill` trigger chip (legacy `/skill` displays still validate). OpenCode 2 does not treat that token as a skill load: send also attaches `{ id }` and the server injects `<skill_content>`. The id is the directory basename and may be Unicode (`绘画`); spaces and `]` stay invalid so a display label is not mistaken for an id. Session mentions still ship a retrieval card; OpenCode 2 reads `session_message` (user `data.text`, assistant `data.content` text parts), with the OpenCode 1 `message`/`part` query only as a fallback when that table is absent. A missing local transcript still emits the card so the model is not left with only the `@title` label. Durable Command references retain `commandName` plus a bounded `reference`, serialize as `[command:reference]`. Both use `mentionCommand` decoration, materialize from canonical tokens, and contribute no synthetic semantic; authored legacy slash skills retain their semantic delivery path.

Cross-input chip copy/paste is deliberate: ChatInput copy/cut writes semantic plain text through `stripComposerTriggerIconSlotsForPlainText` (no icon em-spaces) so pasting into another composer or a plain field does not leave a visible gap. Known slash tokens re-promote to reserved-slot chips on the next ChatInput edit. Send routing uses `parseSlashCommandInvocation` so a pasted or hand-typed `/\u2003name args` chip never treats the icon slot as the first argument separator.

On Capacitor iOS primary chat, `YuriComposer` is a process-owned overlay (hide first, teardown later, do not rebuild across session and phone-page remounts). Native tab-bar adoption `warm`s the glass view hidden on the homepage so entering chat applies state onto an already-installed overlay instead of creating `UIGlassEffect` on that frame. ChatInput sets `:root.yuri-native-ios-composer` in `useLayoutEffect` so the first chat paint skips the web composer chrome. Leaving chat conceals the overlay immediately (`hide`) so it is gone before the Projects underlay finishes appearing; `dismiss` waits for the remount window while listeners stay attached. Typing `/` or `@` opens a liquid-glass suggestion list above the card (same width as the card, 8pt gap, clamped below the mobile header). Trigger detection, fuzzy rank, and keyword match live in `packages/ui/src/lib/composer-autocomplete/` so a later language-server consumer can reuse them. Catalog fetch stays on the existing JS Command and File mention components (skills are `@` rows in the mention list); native only paints rows (WebView-rasterized sprite icons) and forwards tap or Return as `autocompleteAccept`. It paints a full-width collapsed pill (`+` inside, Send/Stop) and an expanded glass card whose footer matches web order (`+`, spacer, Agent, model, Send). Ready Send and Stop use the same inverted 24pt disc as web `SendCircleIcon` / `StopIcon` (idle Send stays a ghost arrow). Agent cycling and the agent/model pickers stay ChatInput-owned; native only forwards `cycleAgent` / `openAgent` / `openModel`. The native `UITextView` is uncontrolled while first responder or IME marked text is active; ChatInput echoes do not rewrite the field (`forceText` for attach / clear / session / sent-message edit and other external document presets). Trigger-icon chips are paint-only on native: JS publishes slim `chipRanges` (range + color, no icons) from the same highlight visuals as the web overlay; native colors the whole token with `--primary`, collapses the reserved U+2003 icon well visually (clear + kern; glyph stays in delivery text), unions those ranges with citations for whole-token delete, and never replaces glyphs or changes delivery text — sent messages still render through the web `ComposerTriggerIconMark` path. Chip attributes are not applied while IME marked text is active. Chrome-only native updates (`canSend`, scroll, abort) omit `chipRanges` and must not re-walk `textStorage` or re-rasterize model bitmaps; chip paint and model chrome bitmaps run only when those fields actually change. JS rasterizes missing chip icons once per icon+color and does not re-walk highlights on web/desktop. Native send is a fire-and-forget Web handoff (`send` → ChatInput `handlePrimaryAction` on the next macrotask): it does not wait on `update`/`forceText`, and Web owns queue, in-flight, and errors. The send event itself must not mark the draft as an echo; after Web clears the document, the empty write `forceText`s the `UITextView` even if a leftover echo flag is still set. Echoed keystrokes skip the Capacitor bridge unless chrome actually changed, and those diffs omit preview/icon bytes. Cancelled back `reveal` only `show()`s the existing overlay — it does not `present(lastState)` over a live field. The expanded card paints a horizontal attachment preview strip (40pt image thumbs and file chips, each with a remove control) from `attachmentPreviews`; `removeAttachment` calls the same store sink as the web list so citations clear in the same revision. JS also sends `citationRanges` so a backspace/delete that touches `[filename]` expands to the whole token; ChatInput then runs `reconcileComposerAttachmentTextDeletion` so deleting the citation text drops the attachment. The field still shows source text (`[\u2003filename]`) — it does not paint Web `ComposerTriggerIconMark` chips (that would be a separate TextKit overlay). IME marked text skips both the native range expand and JS reconcile. Return sends or queues and does not insert a newline unless IME marked text is confirming. While a turn can abort, Stop stays on the card; queue Send sits above it only when the card is expanded. `+` opens a `UIMenu` above the plus (photos first, then files) without resigning first responder. Photos use `PHPickerViewController`; files use `UIDocumentPickerViewController`. System pickers may hide the keyboard once; the card stays expanded and focus returns when they close. `filesPicked` (base64, 32 MiB cap) is forwarded so ChatInput can attach `File` objects — it must not open the disabled web attach sheet, because that is outside the iOS user gesture. The model chip paints name in medium 11pt and the thinking suffix in regular muted 11pt, both as bitmaps (`rasterModelChrome`) so a session switch on the process-owned overlay cannot keep the previous `UILabel` glyphs. JS republishes name + thinking with the icon whenever model identity changes. Expand/collapse snaps without footer layout animation so the model/agent labels do not slide. `--yuri-native-composer-height` is the collapsed occupancy only so Changes / TODO / queue stay docked just above the pill while typing; accessory height is `--yuri-native-composer-accessory`. The queue card hides its composer-overlap tail and uses matching top/bottom padding because the native pill does not cover that spacer. Those rows fade with `--yuri-native-composer-dock` (distance from the live edge — the parked send when a reply is reserved, otherwise `scrollHeight`; hidden until that edge, fade-out over the first ~40px leaving) instead of composer-swap rest or translating away, and they have no page-background veil. Scroll-to-bottom is a circular liquid-glass control above Send (`scrollToBottom`) that appears after ~80px of upward travel from that same edge, returns to the parked hole without dropping it, and is excluded from published occupancy so the strip does not jump; the WebView control is hidden. Keyboard hide closes the native keyboard session (so a leftover `changeFrame` cannot keep the overlay raised), re-pins to the window home-indicator inset, collapses the card, blurs the native field, and re-reports that collapsed height. The web keyboard hide path still unwinds leftover `--yuri-kb-layout` while skipping composer FLIP.

Resource owners receive `ComposerResourceDelta` identities after successful local commits. Image strategies return `{ type: 'attachment', attachmentRefID }`; Session, Paste, Skill, and Command strategies return no resource. Store hydration and DraftKey switches establish state without a local resource delta. Atomic Composer reference deletion owns whitespace normalization and records before/after snapshots containing text, every reference kind, mentions, and selection. Browser undo/redo restores these snapshots only when its current document matches the recorded boundary, preserving Paste payloads and all Session/Skill/Command semantics together. Sent-message Session, Skill, Command, and citation references reuse the trigger/icon/label/suffix reserved run (`trigger` + em-space, equal left/right inset — same as `ComposerTriggerIconMark`) so the icon cannot bleed into the first label letter. Slash/skill/command insert via ChatInput sets `padLeadingDocumentEdge: false` so document-start chips keep a trailing edge space for args without a leading auto space before `/`.

Generated send chunks use `generated-reference` provenance with strategy semantics. `delivery.ts` owns authored-only chunk aggregation, attachment deduplication by normalized server path or ID, exhaustive semantic partitioning, and Session and Skill synthetic delivery parts from the owner directory snapshot. `components/chat/chatComposerDelivery.ts` is the shared chat authored compiler for direct sends and queue dispatch; it resolves agent, file, skill, session-label, and citation delivery only in authored chunks. After prompt-attachment upload, `buildMessageParts` expands `[image-1.png]` citations to the durable host path so later agents can Read the file; sent-message chips map that path back to the short filename. Relay/slim still drops attachment bodies. Composer `@` file mentions stay plain query text until confirmation: autocomplete Enter/Tab, a terminating space, or a pasted path-like reference (`src/a.ts`, `src/foo/`). npm scoped package specs (`@scope/name`, `@scope/name@version`) are not file paths: a terminating space does not confirm them, and send does not attach them unless that exact path was picked from file autocomplete. A pasted or dropped absolute path may contain spaces in the filename; that whole `@path` is one mention. A later edit must not append an overlapping shorter token, because Draft validation rejects the overlap and the composer then drops keystrokes. In-progress tokens such as `@yi.ts` are not highlighted and backspace deletes a character. Ranking prefers source paths over `test/`, files when the query has an extension, and directories when it ends with `/`. Inline `@` file mentions normalize with browser-safe `pathe` (`normalize` / `isAbsolute` / `join` / `basename`): Windows drive and UNC absolutes keep their own root (never project-joined) as `C:/...` or `//server/share/...`, relative mentions resolve under the session root (POSIX, drive, or UNC), and `file://` URLs encode drive letters as `file:///C:/...` with path-segment encoding. Composer citation decoration preserves image identity with the image icon while other attached files (documents, VS Code files, and code selections) use the attachment icon. Generated references and Paste payload chunks remain byte-for-byte opaque.

Queue edit, session revert, and sent-message edit share Composer restoration under `packages/ui/src/sync/`: `message-composer-restoration-sources.ts` builds complete `DraftSnapshot` + attachment values payloads (queue sidecars or authored message parts); `message-composer-restoration-cas.ts` owns capture/commit/rollback; `message-composer-restoration.ts` is a thin facade for existing imports. Invalid payloads fail before write; API failures roll back only when the restored revision is still current (`status=committed` and `current=true`). Prior draft absence rolls back through durable CAS `deleteDraftSnapshot` (tombstone + metadata delete) so memory returns to true absence rather than an empty snapshot. Cross-runtime or stale-runtime rollback ends after one best-effort attempt. Queue bridges still gate queue remove on `draft.durable` (durable-before-remove). Surface attachment CRUD uses `draft-attachment-resource-adapter.ts` with an explicit DraftKey (not `activeAttachmentDraft`). Root replacement is a single input-store CAS (`replaceDraftRootAttachments`) serialized per draft key so multi-step fire-and-forget clear/restore cannot interleave.

Queue admission stores `content` as the queue-canonical projection and an optional `composerDocument` sidecar as the authoritative semantic body. Strict parsing requires queue-canonical sidecar serialization to equal `content`; a sidecar's visible `text` may retain compact Paste labels or Session labels. Legacy rows use text-only delivery. `describeComposerDocumentResources()` defines sidecar attachment identities, which form a subset of queue attachments; independent attachments remain valid queue resources.

Queued Composer documents may carry `composerMentions`, a bounded authored file/agent identity sidecar. It retains confirmed file identity across queueing, recovery, edits, and durable delivery. The controller creates a stable range order before commit, while strict Draft and Queue parsers reject overlap, token drift, and reference-range collisions. Skill and image behavior remains owned by Composer reference strategies.

Project-scoped new-session drafts (`new-session:project:…` / directory / default) reuse a stable `draftID` so close + same-project reopen restores the complete durable `DraftRecord`: visible text, all Composer reference sidecars (`session` / `paste` / `skill` / `command`), file/directory/agent mentions, root and synthetic attachment metadata, and synthetic parts. Different projects keep isolated keys. ChatInput agent chip selection writes a durable `DraftMention` with `kind: 'agent'` whose range covers only the exact `@agentName` token (boundary spaces from `insertTokenWithReferenceBoundaries` are excluded); existing mentions are rebased and deduped by kind/value/range the same way as file/directory mentions.
