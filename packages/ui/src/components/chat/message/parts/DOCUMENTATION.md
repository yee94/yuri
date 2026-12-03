# Chat Message Parts: Rendering Architecture

OpenCode's original message/part order is authoritative. MessageList's sorted projection consolidates the ordered prefix (intermediate narration, reasoning, tools) into Activity and leaves only the trailing reply outside it. Adjacent tool grouping cannot cross visible narration/reasoning; Activity cannot cross checkpoints/notices. No timestamp, identity, type or completion-based sorting is allowed. Automatic live Activity expansion survives step gaps and missing final content; confirmed normal completion restores the configured default after processing ends. Explicit user choices remain authoritative. ProgressiveGroup uses one stable row container with an optional header. Inner reasoning expansion does not override the outer process fold. Cold history starts from its configured disclosure state.

Sorted compaction Activity uses localized Compacting / Compaction complete labels, a dedicated `fold-vertical` icon, and the same geometry, typography, info-token shimmer, and duration formatter as ordinary Activity. `/compact` is hidden as a user bubble at view-layer parse time; the compact turn still owns Activity so the previous assistant stream does not remount. The bottom working hint uses `chat.assistantStatus.compacting` while that last user command is compact and the session is working, so leftover previous-turn tools cannot paint Editing file. Before any assistant message arrives, `TurnItem` renders the standard Activity disclosure (`shouldShowCompactionStatus`): settled without assistants still shows; active Compacting only when the turn is last and the session is authoritatively working. The toggle stays available before foldable content arrives and preserves the user's state for the incoming summary body. Once assistants exist, `MessageBody` always mounts the Activity disclosure on the owner message (even with zero tool/reasoning segments). Summary body text is hidden while the turn is collapsed and restored when expanded — including while the summary is still streaming (`finish` not yet `stop`). Ordinary sorted turns still defer non-stop inline text so intermediate stream text does not paint outside Activity; expanded compaction is the exception because that stream *is* the foldable body. Reasoning projected into Activity continues to follow the disclosure expansion and `showReasoningTraces`. Header-only disclosures with empty activity rows still paint the chrome so the toggle stays available. Live mode keeps its current rendering.

This folder contains renderers for chat message parts (text, tools, reasoning, placeholders) and shared tool presentation helpers.

`UserTextPart` also provides `variant="preview"` for the prompt navigator's compact question. It shares the normal Markdown/reference-chip pipeline and citation hints, but omits transcript search markers, interactive chip wrappers, and message collapse/expansion behavior. The enclosing preview owns clipping and turn-selection clicks; ordinary message rendering is unchanged.

Tool grouping operates on visible Activity items: hidden reasoning and empty Thought placeholders do not split adjacent tools. Nonempty visible reasoning, narration, questions and other visible boundaries still retain their original positions. The source transcript and materialization inputs keep the original parts.

The flat/live MessageBody path applies the same invisible-reasoning filter before collecting consecutive tools. Error status does not start a new group: successful and failed process tools remain adjacent in source order. `MessageList.contentRetention.test.tsx` exercises both live/sorted modes with empty and hidden Thought between successful and failed calls.

Sorted Activity segments also use display adjacency across messages. A native synthetic record that has no displayable user content and is not a visible restart notice does not end the assistant run. This reuses the user-bubble visibility predicate instead of guessing from instruction text or file paths. Visible notices, checkpoints and authored user turns retain their boundaries; raw records remain intact. This matches OpenCode's graphical timeline policy of skipping hidden notices before flushing its assistant segment. The real MessageList regression reproduces two hidden instruction injections and verifies one group with 8 searches, 13 reads and 2 edits.

Use this doc when you ask an agent to change tool/header/description behavior.

## High-level flow

- Message parts are rendered from `MessageBody.tsx`.
- There are four tool rendering paths:
  - **Process tools** (explore `read` / `glob` / `grep` / `list` plus edit / write / bash / apply_patch / custom / MCP) -> consecutive runs collapse into one `ContextToolGroup` ("Running" / "Used" plus mixed search/read/list/edit/command/call counts and aggregated `+N / -M` when edits contribute lines). Explore children are `StaticToolRow`; used children are `ToolPart`. Body text splits the run; skill / task / question / todo stay out.
  - **Skill tools** (`skill`) -> consecutive calls collapse into `SkillToolGroup` ("Load Skill" plus original names on one line, including a lone skill so later names can flip-animate)
  - **Other static tools** -> single `StaticToolRow` in `ProgressiveGroup.tsx` (no consecutive merge)
  - **Expandable leftovers** (task / question / todowrite / todoread) -> `ToolPart.tsx`. Todo calls, like Skill calls, stay outside the process fold and its call counts; each retains its own expandable task-list row in source order and splits surrounding process runs.
- Shared tool artwork and native size mapping live in the import-type-only `toolIconModel.ts`; `toolPresentation.tsx` (`getToolIcon`) renders the React node, retaining the custom Todo progress mark. NSH consumes the same mapping without importing React.

## Which file controls what

- `ProgressiveGroup.tsx`
  - Renders grouped Activity rows, the unified process Used group, consecutive Skill groups, and single-call static tools.
  - Contains `StaticToolRow`.
  - Contains static tool short description logic (`getToolShortDescription`).
  - Consecutive process tools (explore + used) collapse into `tool-context-group` rows
    via `collectConsecutiveProcessTools` + `isProcessGroupTool` before standalone/expandable/static checks.
  - Consecutive `skill` calls collapse into `tool-skill-group` rows via
    `collectConsecutiveSkillTools` + `isSkillGroupTool`. A lone skill still uses the group header so adding the next name can flip-animate.
    Task and question stay individual rows. A lone process tool still uses the Used header so the next call cannot remount the wrapper.
  - Completed ordinary Activity headers show localized elapsed time (`Worked for {duration}` in English) at the start in muted, regular-weight text, without a leading icon or underline. Missing timing falls back to the completed status label. A small disclosure chevron immediately after the elapsed time appears on hover or keyboard focus, with its space reserved to avoid layout shifts. Both disclosure states retain the trailing agent summary, diff totals, full-width hit target, and ARIA toggle. The elapsed label is vertically centered in the original 20px mobile / 24px desktop row height.
   - Agent summary counts and avatars deduplicate by the task's resolved child-session identity (including resumed task IDs), not by tool-call count. Repeated calls to the same task count once; unassigned calls fall back to their tool part IDs. Active and total identities are collected separately in first-seen order.
   - Compaction headers retain their `fold-vertical` icon, status, duration, and trailing summary/chevron layout.
  - While `completionDisposition === 'active'`, the Activity disclosure is locked open:
    no collapse chevron/toggle, and the indent rail (`ml-2 pl-3` + connector line) is
    omitted so in-flight rows do not jump horizontally when the turn settles.
  - Live non-compaction with zero activity rows renders nothing (header stays hidden
    until the first tool/reasoning/justification row exists). Compaction still keeps
    its header-only chrome so the foldable summary body has an anchor.
  - Collapsed Activity hides Used / Thought rows with the rest of the timeline.
  - Nested row React keys and expand-state ids are the projected activity id
    (`resolveActivityPartId`, i.e. `part.id` for anything the server sent).
  - Row mounting depends **only** on the disclosure (`!showHeader || effectivelyExpanded ||
    previewCount > 0`, where `effectivelyExpanded` forces open while live). It must not
    consult `completionDisposition` or `streamPhase` beyond that lock: a settled-turn
    branch keyed on "was live" never released for aborted turns, and a one-frame
    disposition flap unmounted every nested row. Structural stability against
    regressing store frames belongs to `@/sync/displayParts`, not to this component.
  - If you want to change how individual `read`/`skill` compact rows look inside or outside a group, edit `StaticToolRow` here.
  - Every visible static call uses the shared tool lifecycle: a 14px desktop / 12px mobile `LatticeOrb` stays in the fixed 14px desktop / 16px mobile leading slot until status or valid end timing proves settlement, then the mapped tool icon returns. Its 3×3 grid optically spans about 12px on desktop and 10.3px on mobile; the mobile slot centers the lighter orb with 2px of space on each side. Expanded context-group children use this same row.

- `ContextToolGroup.tsx`
  - Collapsible "Running" / "Used" header for consecutive process tools (explore + used). Uses `chat.usedGroup.running` / `chat.usedGroup.used`.
  - Summary joins search/read/list/edit/command/call counts and shows aggregated `+N / -M` when edits contribute lines.
  - Receives `children` for the expanded list (do not import `StaticToolRow` / `ToolPart` here — that would cycle with `ProgressiveGroup`).
  - Active state uses the 14px desktop / 12px mobile S1 `LatticeOrb` in the 14px desktop / 16px mobile leading slot (same orb as streaming Thought in `ReasoningPart`) while any grouped call lacks settlement evidence, or while the turn is still live and no later body text / skill / task / question has appeared. The mobile slot centers the orb. Reasoning between process calls does not settle the group. Individual child rows still use the shared per-call lifecycle.
  - The fixed leading slot restores the Search icon after every grouped call settles; the disclosure chevron stays in the trailing slot across activity states.
  - While Running, the whole count summary flips upward when the counts change. The 20px / 24px line box stays fixed (`min-h-0` so a flex item cannot grow with the moving layers). Nested `overflow: clip` keeps the `translateY` layers inside that box without creating an Android overlay scrollbar thumb.

- `contextToolGrouping.ts`
  - Explore-class count helpers: `summarizeContextTools`, `isContextToolActive`, count keys for search/read/list summary copy.
- `processToolGrouping.ts`
  - Unified process fold helpers: `collectConsecutiveProcessTools`, `summarizeProcessTools`, `summarizeUsedToolDiffs`, `isProcessGroupActive`.
  - Body text / skill / task / question settle the live label. Explore and used tools do not.

- `SkillToolGroup.tsx`
  - Collapsible "Load Skill" header for consecutive skill tools.
  - Summary shows original skill names on one line, comma-separated, at most three names.
  - More than three names append the localized overflow (`{names} and {count} more` / `{names} 等 {total} 个`).
  - While any grouped call is still active, the summary uses the same `FlipUpText` upward flip as Used counts.
  - Receives `children` for the expanded list (do not import `StaticToolRow` here — that would cycle with `ProgressiveGroup`).
  - Active state uses the same 14px desktop / 12px mobile `LatticeOrb` in the 14px desktop / 16px mobile leading slot while any grouped call lacks settlement evidence; the mobile slot centers the orb, and the leading slot restores the Book icon after every grouped call settles.

- `skillToolGrouping.ts`
  - Grouping helpers: `collectConsecutiveSkillTools`, `getSkillNameFromToolPart`, `summarizeSkillNames`, visible-name limit.
  - `getSkillNameFromToolPart` reads `metadata.name`, then `input.name`, then `input.id`, then `output.name`, so published OpenCode (`input.name`), completed metadata, and the unreleased `input.id` schema all display.

- `usedToolGrouping.ts`
  - Used-class count helpers consumed by the unified process fold: `summarizeUsedTools`, `summarizeUsedToolDiffs`.
   - Count keys: edit (`edit` / `write` / `apply_patch` / …), command (`bash` / `shell` / …), other (custom / MCP / web). Todo calls are excluded.

- `../../lib/turns/resolveActivityPartId.ts`
  - Stable activity / tool row identity for keys and bash default-open expand state.

- `../../lib/turns/streamingTailEntry.ts`
  - The live tail subscribes to the raw part store so streaming text is not held back by
    snapshot suspension, and applies `mergePartsForDisplay` from `@/sync/displayParts` —
    the same contract the snapshot uses. Both readers of `state.part` therefore agree on
    when a frame may shrink. Views hold nothing of their own across renders.

- `ToolPart.tsx`
  - Renders expandable tool rows (bash/edit/write/question/task + fallback).
   - Controls expandable header title/description/diff stats/timer and expanded output body.
   - Generic JSON output uses `ToolJsonOutput`: a bounded one-line code preview and a single code action, never an inline expandable tree or mode/copy toolbar. The action opens the complete, unmodified JSON source with wrapping and scrolling in `MobileResizableSheet` on mobile (72dvh, resizable to 98dvh) or a viewport-bounded desktop `Dialog`. Copy belongs in that overlay's shared header. Closed previews do not mount the code highlighter. Preview and expanded-tool padding/gaps use the shared spacing scale, without nested JSON padding. `ToolJsonOutput.test.tsx` covers both real overlay primitives, exact-source display/copy (including unsafe integers), and zero closed-preview highlighting across 50 updates with 1,000 items; `ToolPart.background.test.tsx` checks the production tool-output entry. These DOM tests are not native iOS/Android gesture acceptance.
   - Shell (`bash` / `shell`) rows use compact peek + inspector (`shellOutputModel.ts` + `ShellOutputInspector.tsx`): `parseShellOutput` strips trailing `Exit code: N` banners and trailing blank lines without mutating `part.state.output` (preferring authoritative `metadata.exitCode` / `metadata.exit_code`), classifies flat/nested JSON, mixed JSONL, test summaries, and plain logs, and runs lazily only when expanded or when the inspector is open. Collapsed rows stay minimal without inline summary pills or exit badges. Expanded rows render a borderless soft-surface compact peek (only showing the full `$ command` block when multi-line or truncated in the header, plus either flat JSON `key=value` flow or at most 4 preview lines, and a footer with any non-zero `exit {code}` badge, non-flat output summary, line count, and action button to open the inspector). `ShellOutputInspector` mounts zero search/tree/highlighting work while closed and opens in desktop `Dialog` or mobile `MobileResizableSheet` with clean-output copy (excluding trailing `Exit code`), view switching (Fields / JSON Tree / Events / Raw via `WorkerHighlightedCode` on exact unmodified source), search filtering, and an error-only toggle. Logs and Raw output wrap to fit the inspector width. Non-shell tools continue to use `ToolJsonOutput`.
   - The Shell inspector header stays fixed. The command, search and view controls, and output share one scroll region so a long command cannot clip the output.
   - Shell elapsed time uses projected server start/end timestamps directly, with no duration cap. Below one minute it displays seconds with one decimal place (`59.0s`); from one minute onward it displays whole minutes and remaining whole seconds (`13m 45s`). Remounting or switching sessions cannot restart it; missing start timing (or missing end timing on a settled call) hides the duration instead of inventing a local timestamp. Background shell activity retains its existing live-duration behavior.
  - Every visible expandable call shows the shared 14px desktop / 12px mobile `LatticeOrb` in the fixed 14px desktop / 16px mobile leading slot while active and keeps its original tool title. The mobile slot centers the orb. Only an unassigned live Task uses the delegating label; after assignment the row keeps `AgentAvatar` plus the agent nickname. Settled rows never keep the delegating label. The row opens the child session when a session id is present.
  - Expandable rows keep their chevron in the trailing slot, so hover and expansion preserve the lifecycle indicator. Task shows that chevron when Settings → Visual → "Show Sub-agent Work Details" (`showSubagentTaskDetails`) is on.
  - That setting defaults **off**: no vertical task-summary rail. Clicking the compact row always
    opens the sub-agent session (context panel / mobile session switch), including while the task
    is still loading — if the child session id is delayed, the click is queued until it arrives.
    When details are on, the rail + output expand UI return (expand via the leading chevron), and
    child-session summary fetches run again; the row click still opens the sub-agent.
  - While a task is active, the title shimmers with `--tools-title`. The following description
    line uses the same thinking-label tokens as `WorkingPlaceholder`
    (`--yuri-text-shimmer-base: var(--surface-muted-foreground)`, foreground highlight). Subagent
    names need not appear in the main agent picker. Task avatars use the child session ID
    (tool part ID until assigned), matching activity-header and work-status faces.
  - A successful session-status snapshot stops stale task loading when the child session is idle
    or when the task started before the snapshot request. Tasks created after that boundary wait
    for live status. The original tool part remains unchanged for history and diagnostics.
  - Background subagent / shell tasks settle the tool part immediately (tool success with a
    historical `metadata.status=running` hint). That hint is **not** permanent live proof —
    official shell background never terminal-patches the tool part. Live busy chrome is driven by
    `resolveBackgroundToolActivity`: authoritative child session status takes precedence over
    synthetic completion notices (`<shell …>` / `<subagent …>` or metadata `source=shell|subagent`).
    Task rows continuously observe the same cross-directory live status used by session lists
    (`useGlobalSessionStatus`), including its global fallback, even after idle or tool completion.
    OpenCode 2.0.24 seeds this authority from `session.active()` and updates it from
    `session.execution.*`; background tool success does not end the child execution. A reused
    child can become busy/retry again, so neither an old notice nor a one-shot idle latch may
    override it. Parent completion history is observed only while child status is unknown.
    Shell completion observation remains one-shot because shells have no child session status.
    `ToolPart.background.test.tsx` covers mounted desktop/mobile idle→busy→retry→idle→busy.
  - Nested task-session navigation delegates to `SessionSurfaceContext`. In an
    ContextPanel transcript, the strict read-only panel surface accepts
    same-directory local navigation and preserves the primary session selection.
  - When About → client diagnostics is on, each Task row records `feat: task`
    events through the shared diagnostics hub (`task-row` on identity/status
    change, `task-click` on row click or queued open). Events keep session/part
    identities and loading/click facts only — never titles, prompts, or agent
    names. Recording is silent when the switch is off.
  - If you want to change expandable tool layout, edit here.

- `taskToolModel.ts`
  - Owns Task metadata parsing and child-session summary projection.
  - Plugin tool name `task` and native OpenCode tool name `subagent` share the same task-row
    family via `isTaskToolName` (standalone Activity rows, avatars, child-session navigation).
  - Live identity prefers structured metadata `sessionId` / `sessionID` (native publishes
    `sessionID`). A running Task may briefly have no id; render waiting until the authoritative
    part update arrives. Never match parallel children by order, title, timestamp, or status.
  - Native agent name is `input.agent`; plugin may use `subagent_type`. Both are accepted by
    `resolveTaskAgentName` in `ToolPart.tsx`.
  - Part-level metadata and output parsing exist only for older persisted records and never override state metadata.
  - `readTaskStatusFromRecord` / `readTaskRunningFromOutput` detect the background-subagent
    running hint (settled output that still says `status: running`) — hint only, not live proof.
   - `parseSubagentNotification` re-exports the shared `lib/opencode/subagent-notification.ts` parser for synthetic `<subagent sessionID state description>` reports. It accepts `running` as well as `completed/error/cancelled`; non-matching text returns undefined. A `running` report uses the existing running label and delegated-task fallback title, with no new UI copy. The tag's state takes precedence over message metadata: OpenCode 2.3 can retain period-level `metadata.state=completed` while the tag says outstanding work is still running.
  - `parseShellNotification` parses official `<shell id state command>` completion notices
    (`core/shell/result.ts`); non-matching text returns undefined.

- `sessionBackgroundModel.ts`
  - Pure projection of blocking vs already-background work from parent transcript tools.
  - `collectBackgroundWorkScope` extracts shell/child-session identities from one turn's tools for footer ownership filtering. It does not decide running state; the footer intersects those IDs with the shared live inventory, never historical running hints or the entire session's count.
  - Blocking = backgroundable tool (`subagent` / `task` / `shell` / `bash` …) with
    `state.status` still running/pending/started.
  - `hasSettledBackgroundRunningHint` = tool settled (`completed`) while metadata still says
    `running` (official shell/subagent background return shape). Never alone drives permanent busy.
   - `collectBackgroundCompletions` + `resolveBackgroundToolActivity` project terminal facts from
     synthetic notices and (for subagent) live child session status; background-running only while
     those authorities have not settled.
   - `running` subagent reports never enter the terminal completion index and clear an earlier period's terminal fact for that child. Later final reports settle normally; live child status retains its existing precedence.
  - Move action calls official `session.background({ sessionID })` on the **parent** session
    (whole-session detach of every currently blocking backgroundable tool). Idle is a no-op.
  - `ToolPart` shows a "Move to background" control only while that row is blocking; failures
    toast without clearing authoritative state. Shell/subagent background rows keep busy chrome
    only while activity resolves to `background-running`.

- `toolPresentation.tsx`
  - Shared icon mapping for tool names (`getToolIcon`).
  - Used by both `ProgressiveGroup.tsx` and `ToolPart.tsx`.

- `../../todo/TodoList.tsx`
  - Owns the task-row presentation used by Todo tool output.

- `toolRowChrome.ts`
  - Shared Codex-style rounded chip classes for interactive tool / reasoning headers.
  - Hover-only wash matches sidebar session-row hover (`surface-foreground` color-mix); idle rows stay flush.
  - Tight `py-0.5` + `my-1.5` keeps row height compact while spacing tool rows apart; `-mx-2` cancels `px-2` so hover wash expands without shifting icons (message body must not `overflow-hidden` or the wash radius gets clipped); `yuri-tool-row` keeps pointer cursor on desktop.
  - `getToolGroupExpandedListClass` spaces Used / Skill fold children with the same mobile `py-1` / desktop `py-1.5` step as `getToolRowBlockClass` (`gap-1 pt-1` vs `gap-1.5 pt-1.5`).
  - `TOOL_ROW_CHIP_GEOMETRY_CLASS` (`rounded-lg px-2 py-0.5`) is the tool-row chip geometry. Assistant error / retry / abort rows no longer use it: they are borderless full-width meta rows owned by `MessageBody` (see chat `DOCUMENTATION.md`).
  - Also exports composer chrome (`SELECTOR_CHIP_HOVER_CLASS`, `COMPOSER_TRIGGER_CHROME_CLASS`, `COMPOSER_ICON_HOVER_CLASS`) for draft project/branch selectors and input footer controls.
  - Used by `ToolPart.tsx`, `ReasoningPart.tsx`, `ProgressiveGroup.tsx`, `ChatInput.tsx`, and `ModelControls.tsx`.

- `toolRenderUtils.ts`
  - Core classification helpers:
    - `isExpandableTool`
    - `isStaticTool`
    - `isStandaloneTool`
    - `isContextGroupTool` (`read` / `glob` / `grep` / `list`)
    - `isSkillGroupTool` (`skill`)
    - `isUsedGroupTool` (edit / command / other; not explore / skill / task / question / todowrite / todoread)
    - `isProcessGroupTool` (explore + used; the unified process fold)
    - `isToolPartActive` / `isToolPartSettled` lifecycle evidence shared by flat rendering, static rows, process groups, skill groups, and expandable rows
  - If a tool should switch between static vs expandable, or join the process / Skill grouping, change it here.

- `ReasoningPart.tsx`
  - Thinking block UI (`ReasoningTimelineBlock`), summary + optional duration.
  - Streaming Thought uses the 14px desktop / 12px mobile S1 `LatticeOrb` as the active indicator in its flex-centered title row, matching Used process groups.

- `JustificationBlock.tsx`
  - Renders intermediate assistant text projected into Activity as ordinary assistant Markdown at its timeline position.
  - It follows the Activity group's disclosure and keeps message export, copy/TTS actions, file references, streaming updates, and text haptics without adding a nested reasoning disclosure.

## Current important behavior

- Status-text transitions take 250ms to fade out and 350ms to fade in. Both halves run uninterrupted: fade-out consumes the latest pending label; updates during fade-in merge into one pending label and start another transition only after full opacity returns, and only if the label still differs. No timer, per-frame React update, or unbounded transition queue is added.
- Tool rows, process folds, and the transcript StatusRow share `getToolRowBlockClass` for vertical spacing. The transcript StatusRow uses `-mt-2` and `mb-1`; the bottom margin matches its outer wrapper so a collapsing child margin cannot leave an extra 4px of scrollable height during live work. A ProgressiveGroup without a painted disclosure header is only a `flow-root`: its child rows own the padding, without another outer layer. StatusRow's content height follows its icon slot plus chip padding rather than a shorter fixed height.
- The non-embedded transcript StatusRow overrides bottom padding to 14px to match the completed footer's total occupancy; the tool-row default left an 8px desktop / 10px mobile completion jump. This is normal-flow padding, not a retained placeholder; embedded composer rows do not use it. See chat `DOCUMENTATION.md#turn-completion-spacing`.
- `WorkingPlaceholder` keeps its normal status text and elapsed timer together in one persistent, content-sized group. Motion mini fades that group out, replaces the text, then fades it in; rapid changes during fade-out coalesce to the latest label without restarting the exit. The timer stays next to the text with the shared gap, moves only with the hidden text replacement, and uses `tabular-nums` so equal-length digit changes keep the same width. Clock ticks alone do not animate. Text length must not move the orb, row height, or adjacent composer. The accessible label updates immediately; reduced motion replaces text synchronously, and settlement/unmount cancels pending animation. Retry countdown and authoritative status/linger rules remain unchanged.
- `assistantStatusLabel.ts` shares the tool and streaming labels, stable generic phrases, retry label formatting, and transition durations with NSH. Each surface supplies its own live execution state and renders the status using its own view system.

- When assistant text is the first content directly below the model header, `MessageBody` adds 6px mobile / 8px desktop top padding, matching the Activity block's top padding plus chip inset. Text after Activity or in continuation messages does not receive this header gap.

- `read` is both a **static navigation tool** (`StaticToolRow`) and a **process-group member**. In sorted mode, consecutive explore tools (`read` / `glob` / `grep` / `list`) and used tools (edit / write / bash / custom / MCP) collapse into one `ContextToolGroup` ("Running" from the first process call until later body text / skill / task / question appears or the turn is no longer live, otherwise "Used" plus mixed counts and aggregated `+N / -M`). Expanded explore children are `StaticToolRow`; used children are `ToolPart`. Grouping is client-side on `part.tool` names — not an OpenCode API v1/v2 feature. Logic lives in `processToolGrouping.ts` + `isProcessGroupTool`; Activity (`ProgressiveGroup.aggregateRows`) and the sorted-mode fallback in `MessageBody` apply it. Those rows live inside Activity and collapse with the Processed disclosure. Live mode renders individual tool rows directly, without a Running / Used process-group disclosure.
- A visible tool part stays in loading presentation until an explicit terminal status or valid end timing proves settlement. `completed`, `error`, `failed`, `timeout`, `cancelled`, and `aborted` restore the tool identity; `pending`, `started`, and `running` keep the 14px desktop / 12px mobile orb in the 14px desktop / 16px mobile leading slot even when timing fields arrive early. Mobile slots center the orb. Flat `MessageBody` rendering keeps lifecycle-unknown tool parts visible so this contract starts with the call row itself.
- Consecutive `skill` calls collapse into one `SkillToolGroup` ("Load Skill" plus original names, max three, then localized overflow). A lone skill still uses this header so the next name can flip-animate. Skill is not a process-group tool and must not join Used collapse.
- Task and question stay individual expandable rows and must not join the process fold. Do not render a separate explore-only sibling fold next to Used / 运行了.
- For `read` / `skill` rows, the whole row is the hit target (same as Edit/Write). On dedicated mobile, clicks call `mobileActions.openFile` and open the same gesture `MobileResizableSheet` used by direct Edit/Write diffs (phone) or the right Files panel (iPad); desktop still uses context-panel `openContextFile`.
- Do **not** revive multi-target chip merge (`+N` hidden targets on one static row). A lone non-skill static tool stays one call per row. Consecutive process tools share one Used header; consecutive skills share a Skill header.
- Sorted Activity keeps Task tools at their original position as expandable rows. `MessageBody` suppresses every tool already projected into a sorted Activity segment, preventing a second flat Task row; live mode continues to render Task through its established standalone path.
- Each sorted turn uses one Activity container with the same full-width clickable header DOM, layout, typography, spacing, mobile behavior, and ARIA disclosure contract while collapsed and expanded. Live-active presentation (latest turn while the session is working) always starts expanded for untouched turns regardless of `activityRenderMode`; settled turns use that setting for the untouched default (`summary` open, `collapsed` closed). The newest turn stays open until the projection confirms its final body (`turn.hasConfirmedFinalBody`: terminal stop with zero continuation tools, no error, plus model-produced text); confirmation of an untouched live turn then re-applies the setting so `collapsed` auto-folds. Every click reverses the current per-turn value, and touched values survive later setting and disposition changes. Before toggling, the header captures its viewport top; the next layout synchronously compensates `[data-scrollbar="chat"]` and performs one frame-level correction after virtualizer measurement, keeping the control under the pointer. Collapsed turns render only this header; expanded turns render the complete ordered detail timeline. Live non-compaction turns do **not** paint the Working disclosure header (`paintDisclosureHeader` is false while `completionDisposition === 'active'` and the turn is not compaction): only the force-expanded tool/reasoning rows render, with no indent rail. Compaction still shows localized Compacting text with the info-token shimmer while active. Normal and abnormal completed headers keep the foldable Processed / Compaction complete chrome plus the authoritative duration across both disclosure states. Those headers also show the disclosure's aggregated line diff (`+N / -M`, hidden when both are zero) from every tool part in that fold — the same metadata, per-file, patch, and write-line totals as process rows — including while collapsed, when rows are not mounted. Slim tool metadata already keeps additions and deletions, so the rollup does not require materializing bodies. Live elapsed while working remains owned only by `WorkingPlaceholder` on the status row. An undefined completion disposition shows localized Processing details. Task inputs contribute their robustly parsed `subagent_type` to unbordered square avatars (up to two on mobile, three on desktop) separated by a small gap. Localized status text uses the authoritative total: active headers count running and pending Tasks, and completed headers count every participating Task. The disclosure header is a single-line full-width flex row: the left cluster (icon + status + duration) uses `flex-1` to absorb free space; the right trailer (agents when present + chevron) uses `ml-auto` so it stays on the trailing edge. Desktop keeps chip `px-2` so hover wash padding is symmetric; mobile only drops right padding (`pr-0` + slight chevron `-mr`) so the glyph has no dead trailing slot.
- Tool titles (including Shell) render immediately at full opacity while running. The shared `--tools-title` color mixes the theme title/foreground with muted foreground equally, placing tool and process-group titles between body text and muted descriptions. Busy opacity shine (`MinDurationShineText`) is not used on tool headers; only Task tools keep `animate-text-shimmer` for active subagent work. Shell still shows a live duration ticker next to the title.
- Tool rows render synchronously without entrance, fade, wipe, or tail-text animation. Shell completion can update tool output and row height without an animation-driven Activity flash.
- Expanded Activity details use the same horizontal alignment as live reasoning, without an extra left inset or vertical rail. Loading, error, and empty-output states follow that same alignment.
- `edit` / `multiedit` / `write` stay in `ToolPart` for title + path + diff-stats chrome and use **non-expandable file navigation**. Web/Desktop and dedicated mobile `edit` / `multiedit` / `write` clicks open the selected tool's single-file patch, including paths outside the workspace such as `/tmp` (`write` / `create` / `file_write` synthesize a full added-file patch from the written content; a single outside-workspace or write patch path is normalized to the click target so the Changes view can find the file). The patch is already on the tool part, so this does not read the outside file or request an outside-file grant. A click with no renderable patch still opens the outside file itself; `apply_patch` clicks open every renderable file patch from that tool invocation. The initial target scrolls to its first changed line, and the existing bounded stacked-diff policy limits how many large patches mount at once. Web/Desktop renderable-patch fallback opens the target file from the owning turn, or the working-tree change for writes (brand-new files are often absent from the turn snapshot). Dedicated mobile uses the closable Motion sheet on phones and the right Changes panel on iPad; standard file Changes handles edit fallback, while apply-patch fallback presents every file from the owning turn. VS Code opens the primary file in its native diff editor. Patch records lacking a complete renderable file set open the owning turn's complete diff. OpenCode 2 stores that path on `files[].file` (workspace-relative) while edit `input.path` is often absolute; `toolFilePathsMatch` treats those as the same file so the click still opens that patch instead of an empty last-turn Changes view. `patchFilePath` also accepts `movePath`, `relativePath`, and `filePath`. A one-file patch row shows `+added/-removed` from that file's `additions` and `deletions`, or from its patch text when those counts are absent. V2 does not ship `multiedit`; a historical part with that name uses the edit label. The shell tool arrives as `shell` and renders through the `bash` command row. No chevron / expanded diff body.
- Every other tool, including web search/fetch, OpenCode built-ins, custom tools, plugins, and MCP tools, is **expandable** and renders through `ToolPart`. Context-group tools (`glob`/`grep`/`list`) are the exception: they join Used grouping even though they are not static navigation tools.
- Mobile expandable tools share one compact content boundary: the timeline shell keeps the common rail inset, content shells remove their extra horizontal padding, and scroll surfaces use zero padding. Expanded content uses `gap-1 py-1` on both layouts; desktop adds `pl-2 pr-1` and `p-1` scroll padding. Todo keeps its list dividers and zero-padding list surface through the same shared layout rules. Mobile Shell input and highlighted output use a `1.25rem` line height with a tighter `gap-0.5` between the two blocks.
- `ToolPart` defers expanded content after a user toggle, preventing large tool input/output payloads from mounting during the initial chat render.
- Virtualized history uses a `MarkdownHydrationProvider` per stable turn entry. The visible window is released as one batch ordered from bottom to top, so entering a session reaches its final layout in a single commit instead of remeasuring and re-anchoring the virtualizer once per turn. Only once the viewport is fully released does upward scrolling preload the nearest three mounted turns above it, one turn per commit.
- Historical Markdown/tool hydration state updates run in React transitions. Hiding the owning `Activity` cancels queued frame work and aborts the Markdown pipeline before subsequent blocks can parse or commit.
- Shiki worker requests carry an `AbortSignal` plus `visible`/`background` priority. Cancelled hidden-session jobs are removed before they start, while current visible work overtakes queued historical highlighting. A Shiki call already executing is the single non-preemptible worker unit; its cancelled result is discarded.
- Historical Markdown that has not been released renders a bounded skeleton over an invisible `white-space: pre-wrap` size spacer. Raw Markdown syntax is never visually exposed, while the spacer preserves approximately the same pre-hydration row height. It does not mount the lazy rich renderer, run marked/DOMPurify/decoration, or attach Markdown interactions yet.
- Historical user text enables the installed-skills query only when its text can contain a slash skill token. Static tool rows enable it only for the `skill` tool. Unrelated history rendering therefore consumes a warm Query snapshot without starting catalog traffic on the chat first-paint path.
- Assistant file links attach as soon as the part stops streaming. They do not wait for `part.time.end`; many settled replies never receive that field, and waiting left the blue link visible while the click handler was off. Streaming turns still defer the handler so path probes do not run on every token.
- Markdown file references classify file content before opening. Morphdom wraps path tokens during `decorateMarkdown` so it owns the underline structure; annotation only stats and sets `data-yuri-file-link`. Markstream wraps the same tokens during the React render of `text` / `inline_code` / `link` nodes rather than mutating the tree after paint. Binary files try the desktop system handler first. If that handler cannot open the file, a warning explains there is no in-app preview and the context panel (desktop) or phone file sheet still opens. Every other local path opens in those same surfaces with no project-boundary check and no outside-file grant. The file view reports a later read error. Image paths open the shared `image-preview` popup. HTML/HTM paths open the Files/mobile webview preview (`viewerMode: 'preview'`), not the source editor or VS Code `editor.openFile`.
- Mobile surfaces annotate previewable text, image, and HTML paths. Other binary paths remain plain text. Direct/LAN HTML preview uses a sandboxed iframe on `/api/fs/serve`. Relay cannot load iframe `src` through the tunnel, so the document is fetched with `runtimeFetch` (or the already-read file body on desktop) and inlined as `srcDoc`.
- User-message Markdown containing Session, Skill, Command, image, or attachment references keeps each Markdown text segment in the same inline formatting context as its reference chip. Segment renderer roots use inline width, Markdown containers use `display: contents`, and paragraph/spacer descendants use inline display, so block wrappers cannot force a reference onto its own line. Visible Session titles recover their exact identity from the same message's synthetic Session context; image citations recover their icon identity from sibling file parts. Both render through the shared trigger-icon size contract.
- Assistant/tool Markdown images and message file images open the shared image preview with gallery navigation. Direct and LAN transports preserve browser-native Markdown image loading. In Relay, DOMPurify keeps `file:` image locators in `data-md-image-source` while removing the browser-owned `src`; file URLs plus absolute or effective-directory-relative local paths then mount as focusable image placeholders that auto-load on first paint and subsequent DOM commits through `streamRelayImageDisplayUrl` (`runtimeFetch('/api/fs/raw')` → native `openAsset` returns a virtual URL immediately so `<img>` can request it while a background body reader continues `writeChunk` backpressure and `endAsset`, else Blob object URL). Transport keys and host paths stay in the renderer; native bridges receive only opaque `assetId`, MIME, and bounded chunks. Each binary read retries through transient tunnel reconnects, loading is deduped while in flight, failures retain a retryable placeholder (click or Enter/Space retries), and activation of a loaded image opens the shared preview. Assets have TTL, size ceilings, Abort/cancel, transport-change cleanup, and write backpressure; background pump failures abort/release the native asset without unhandled rejections. Each Markdown renderer captures its transport when it mounts; the image-interaction layout effect arms reconcile before Morphdom's first-paint layout commit so placeholders load without a user click. Initial and streaming DOM commits decorate image placeholders explicitly, while commit reconciliation cancels removed reads, releases their display URLs, and starts loads for newly present runtime-file images. External HTTP(S), data, and blob images render directly in every runtime, and preview payloads retain the original source URL.
- Mobile primary chat omits the synthetic subtask prompt disclosure, keeping child-agent prompt folding out of the home conversation surface. Panel and embedded transcripts retain the disclosure.
- After a row is released, the first layout pass sync-paints Markdown and reveals before the browser paints (so a streaming-tail → history remount does not flash the skeleton over already-rendered content). Async morphdom still upgrades to the rich DOM afterward. The target subtree remains exclusively imperative-owned.
- Hydration state is keyed by stable turn/message entry keys rather than virtual indexes, so prepending older pages does not shift the wrong rows into the hydrated set. The newest entry stays hydrated immediately; streaming-tail Markdown remains immediate.
- Thinking duration is hidden in `sorted` mode (handled in `ReasoningPart.tsx`).
- Native mobile haptics follow visible AI output during an active message lifecycle: each Reasoning or Tool part fires once when it appears, while assistant text, including intermediate text projected into Activity, fires for every visible content change. The native `YuriHaptics` hot path invokes each accepted event directly without timers, queues, or cadence scheduling.

## "I want to change description for Perplexity" (example recipe)

If task is: "change text shown near Read or Skill in compact mode":

1. Edit `ProgressiveGroup.tsx` -> `getToolShortDescription(activity)`.
2. Update the branch that handles `read` or `skill` in `StaticToolRow`.
3. Keep all other tool header/output behavior in `ToolPart.tsx`.
4. Keep icon changes (if any) in `toolPresentation.tsx`.

Why: only navigation tools use the compact static path; all other tools need observable input and output.

## "I want tool to become expandable" (example)

1. Update `toolRenderUtils.ts`:
   - add/remove a tool name from `STATIC_TOOL_NAMES` only when it has a reliable direct in-app navigation action
2. Ensure `ToolPart.tsx` supports desired header + expanded output format for that tool.
3. Validate both modes (`sorted` and `live`).

## Safe editing checklist

- Do not duplicate icon logic; keep it in `toolPresentation.tsx`.
- For static tool copy changes, prefer `ProgressiveGroup.tsx` first.
- For expanded output changes, edit `ToolPart.tsx`.
- Keep historical Markdown scheduling at the `MessageList` entry boundary. Do not add one `IntersectionObserver` per Markdown block or reverse virtual-row DOM order.
- After edits run:
  - `bun run type-check`
  - `bun run lint`
  - `bun run build`

## Context panel transcript verification

- `components/layout/contextPanelSessionSurface.test.ts` covers strict panel
  navigation planning, runtime-scoped geometry keys, retained-view cache limits,
  close cleanup, and viewed-session resolution.
- Keep browser and preview iframe behavior outside this transcript contract.

## Quick map of files in this folder

- Text: `AssistantTextPart.tsx`, `UserTextPart.tsx`
- Tools: `ToolPart.tsx`, `ProgressiveGroup.tsx`, `ContextToolGroup.tsx`, `SkillToolGroup.tsx`, `toolPresentation.tsx`, `toolRowChrome.ts`, `toolRenderUtils.ts`
- Reasoning/justification: `ReasoningPart.tsx`, `JustificationBlock.tsx`
- Status/placeholders: `WorkingPlaceholder.tsx`, `SessionActiveSpinner.tsx`, `MigratingPart.tsx`, `BusyDots.tsx`, `LatticeOrb.tsx`, `MorphOrb.tsx` (the live-status icon follows the aicss.dev Orbs M3 “Unfolding” eight-dot quarter-turn reference implementation, with its stage radius raised from 7 to 10.5 so the 28px geometry fills the 14px desktop / 12px mobile box; elapsed turn time comes from the latest user message's server `time.created`). `WorkingPlaceholder` uses the same fixed leading-icon slot and responsive gap as tool rows and `ProgressiveGroup`, keeping their text axes aligned. Trailing markdown zeros last-paragraph margin so a process fold can sit on `getToolRowBlockClass`; a live composing reply whose last painted content is assistant text therefore applies that same 4px/6px block padding (`data-live-status-text-gap`) so StatusRow does not stick to the body. A trailing tool row already owns the gap and is left unchanged. Generic status phrases queue behind the 1200ms display window (never paint immediately over a specific tool status); after `isWorking` drops the last phrase lingers ~600ms so step gaps do not collapse the status row. That linger is skipped the moment the last assistant has a confirmed final body (`isTurnSettled` / `hasConfirmedFinalBody` — the same authority that reveals Changes chrome): the hint unmounts in that commit so it cannot flash after the turn has already settled.
- Utility renderers: `VirtualizedCodeBlock.tsx`
