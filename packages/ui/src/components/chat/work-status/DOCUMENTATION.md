# Work-status column

## Remote Projects

The desktop column preserves all built-in rows for Remote Projects. `ChatView`
selects the explicit remote session and raw cwd, never the retained Hub session.
Layout, Git-open and child-chat-open state uses the full Location key; filesystem
and SDK requests retain the raw cwd (including Windows backslashes).
`useRemoteWorkStatus` shares `getRemoteChatOwner` with the main/panel chat, retaining
one content lease rather than creating a second repository or reading Hub child
stores. Todos use the remote transcript and its revert boundary, including empty
writes; local persisted todos/worktree attachments are not remote fallbacks.
Project metadata is matched by Hub/Host; worktrees, Git and child titles/status
come from captured Host APIs. Child live-status events refresh only the scoped
status snapshot, never child messages. Ready/reconnect demand refreshes the
visible status resources. Failed queries retain their last successful rows and
expose a retry action. GUI widgets still come from the Hub's window-level inventory;
the slot injects the displayed remote session and captured Host scope without
loading remote GUI code or changing the window's primary session/client.
Status membership shares `remoteSessionActiveQueryOptions` with chat and uses
the captured Host's real v2 `session.active`, not the disabled legacy status stub.
Unknown/unsupported responses fail visibly rather than inventing idle children.
Hidden/inactive columns release their observers; token events do not refetch
status, worktrees or child catalogs. `WorkStatus.remote.test.tsx` mounts the real
ChatView/Panel/Compact/Todos under the real Host provider and registry, including
same-path/ID Host isolation, live child status, empty todos, late responses,
real GUI widget mounting/cleanup, shared lease counts and
50-parent-update/100-token request and plugin-remount guards. This is mounted
client evidence, not native/Relay network acceptance.

A short column beside the transcript. It is not a card and not a context-panel
surface. It occupies its final width as soon as a session is selected or the
first-prompt draft enters its establishing/submitting transcript state. Message
loading does not gate the column. Idle welcome drafts keep it hidden. An open
preview rail or non-chat context panel suppresses the automatic inline column,
but never blocks the manually requested popup in the conversation column.
Opening a subagent chat keeps the
column and its expanded agent list visible. The column overlays the transcript instead
of shrinking it, and stays one scrollbar-lane left of the viewport edge. The
chat scroller remains full width, so its scrollbar sits on the right edge of
the screen rather than between the transcript and this column. Message and
composer columns stay centered within the remaining width, excluding the column
and its scrollbar lane. Their maximum width is capped to that remaining space.

Rows stay one line: project, current branch, secondary worktree name, and working
tree changes. Every row shares the same leading-icon and text alignment; there
are no section headers, cards, or duplicate Browser /
Terminal / Files shortcuts. Long names truncate and expose their full value/path
on hover. Project, branch, worktree, and changes consume the shared `folder`,
`git-branch`, `node-tree`, and `changes` sprites, with rounded geometry from
`scripts/icon-name-map.mjs`. Worktree shares its glyph with the left sidebar.
All four status-column icons use medium stroke without extra opacity reduction. Context usage, MCP,
and skills are not shown here. Subagents use a collapsed disclosure row matching
the chat activity header: up to three tightly stacked `AgentAvatar` faces, a
localized nonzero working and completed counts, and a chevron. While any agent
is still working, that stack shows only working faces. After every agent is
done, it shows the full set, still capped at three. Expanding
groups agents by state, working first, omitting empty groups. Group headings show
their counts; spaced, borderless agent rows do not repeat the status. Rows with an authoritative
child session ID open that session in the context panel; unresolved rows remain
disabled rather than guessing a navigation target. Faces come
from loaded parent-transcript `task` / `subagent` tool parts and native `subtask`
parts, plus direct child sessions those parts do not already link. Identity is
the child session id, not the tool part id or the title: continuing a subagent,
or renaming its session, updates that one row instead of adding another. A part
that has not published a session id yet stays on its own row. The label is the
live child session title when OpenCode has one, otherwise the task description
OpenCode uses as that title, otherwise the agent name. Titles come from
`session.list` scoped to the parent (`workStatusChildren` query). A missing
payload is a failure and leaves the previous titles in place; it does not clear
the column. The query refreshes while the column is mounted so a rename shows
up on the same row. A pending or running tool part is working. A busy or retrying
child session stays working after its parent tool part completes. Completed
faces stay in the disclosure. Hover and accessible labels identify each face. The column
reads the transcript already loaded for the session and the displayed
directory's `session_status`. It does not fetch child messages.

Task rows, activity-header faces, and work-status faces seed avatar artwork and
color with the task's child session ID, not its Agent name. `readTaskToolSessionId`
shares the transcript row's authoritative metadata precedence and legacy output
fallback. Until the session ID arrives, each task uses its own tool part ID.
Unlinked child sessions use their own session ID immediately, so later transcript
hydration, continuation, or renaming preserves their face. Titles and Agent names
only own labels; no extra message fetch is needed.

Todos sit under the changes row and follow the displayed session. The list is derived from the latest completed `todowrite` in the transcript (already cut at the revert boundary), because OpenCode v2 keeps no todo state and emits no `todo.updated`; an empty write clears it. Legacy live `todo` state and the persisted copy only cover sessions with no `todowrite` loaded. Rows use the same glyph set as OpenCode's native to-do pill: ring, half-filled in-progress (warning color), check, and slash. Cancelled items stay, struck through. The header shows completed/total, collapses the list, and turns into a green check once every item is completed or cancelled. The in-progress item is the only row in foreground color and scrolls into view as the plan advances. The group renders nothing without todos and is read-only.

GUI `yuri.work-status` widgets occupy the space between Changes and Todos, even
when the clean working tree has no Changes row. They receive this column's
session/directory, resolved project/worktree, shared Git summary and inline/popover
placement. Null Git counts mean unknown, never clean success; foreground loading
is exposed separately and refresh failures retain the store's previous snapshot.
The existing diff-stat aggregation is memoized by its snapshot and shared by the
built-in row and plugins. Widgets add no Git reads or polling. The GUI catalog has
an independent subscription and data updates preserve mounted foreign DOM.
`active={visible}` releases plugin views immediately when hiding the popup, even
while built-in rows remain for its exit transition. The slot has natural height,
uses the column's scrolling, and adds no host chrome or component library.
See `lib/gui-plugins/DOCUMENTATION.md` for registration, ordering and lifetime.

Changes uses a vertical plus/minus glyph and opens the Git sidebar. The branch
and worktree copy buttons, and the changes row, use the hand cursor. The
desktop shell otherwise draws an arrow on buttons; these controls keep the
hand through `.yuri-work-status-action`. Project, branch, and worktree text stay
the arrow. Branch and worktree rows each reveal a copy button on hover or keyboard focus,
immediately after the name. Branch copies the branch name; worktree copies the
full worktree path. Both use the shared clipboard helper and briefly show a
check only on success. Hovering the branch glyph shows the current-branch
label, and hovering the worktree glyph shows the worktree label. Each button
keeps its layout slot so revealing it does not shift the name.

Project ownership uses `resolveProjectForSessionDirectory`, as upstream does,
including worktrees outside the project root. Session-attached worktree metadata
must match the displayed directory; otherwise use the owning project's discovered
worktrees. Only secondary worktrees get a separate row. Branch and diff totals
come from this fork's shared `useGitStore` (its diff stats are flat per-file, unlike
upstream's staged/working maps). ChatInput already owns live Git refresh hints;
this column only ensures the shared snapshot on mount and adds no polling.
Changes opens the Git sidebar. Branch does not navigate.
Inline layout exclusion is scoped to the displayed directory, without mutating
the saved visibility preference. Overlay eligibility depends on an active desktop
conversation, not on preview visibility. Mobile, VS Code, inactive transcripts,
and expanded input still exclude both modes.

Inline width is fixed at 196px; the overlay is wider (264px) with `p-2` and `rounded-xl` so the popup reads as its own surface. Inline and overlay modes are both absolutely positioned; neither consumes flex width. Inline display requires a window viewport of at least
1440px, evaluated on the first render with `useMediaQuery`; it does not wait for
chat-area measurements. Inline width and margins do not animate, so entering
chat and crossing the breakpoint do not repeatedly reflow the transcript.
Narrow windows retain the manually opened overlay with opacity/transform
transitions. Mobile and VS Code keep the column disabled.
Overlay mode reuses `statusBarPopoverSurfaceClassName` from `statusBarPopover.ts`,
the same shared frosted popup material, fine outline and compact shadow as the
Changed files popup. The `yuri-popup-surface` modifier keeps elevation below the
larger picker dialog; reduced transparency restores an opaque elevated fill.
Inline mode stays transparent and borderless.
The desktop chat header uses `WorkStatusToggle` with `settings-2`, including for a
selected Remote Project session. In popup mode, a single click
both enables a previously disabled preference and opens the popup; subsequent
clicks close/reopen it. Inline mode keeps its preference toggle behavior.
The global Escape capture closes this popup before either preview dismissal or
double-Escape abort priming, including while the conversation is running.

## Background shells

The subagent disclosure is the column's background-task disclosure: when the
displayed session has running agent shells it also lists them, counted together
with running subagents (e.g. `3 working`, group label "Background tasks").
Expanded rows share the same working group. The list comes from the
authoritative running-shell inventory (`useRunningSessionShells`, backed by
`getSessionShellActivity`), filtered to the displayed session; user-entered
`background` shells are excluded by that inventory. Desktop and mobile rows resolve
the command with `shell.get` through `workStatusShells.ts`. Opening a desktop row
opens/selects a read-only shell tab in the bottom
Terminal dock. The tab uses the existing Ghostty viewport, preserving ANSI color,
bold and scrollback; it never creates a PTY or sends input. Reopening the same
runtime/shell selects the existing tab. Query owns cursor-based output, with a
1 MB buffer and polling only while the tab is visible. Status is read before
output so exit drains the final page; failures preserve output and show an error.
Closing a tab stops observation, not the process; Stop explicitly calls
`shell.remove`. Shell tabs are transient and excluded from PTY persistence.
Remote Projects intentionally show no shell rows: the remote column does not
read the local Hub shell inventory.
