/**
 * Yuri kebab icon name → Lucide static icon mapping.
 *
 * Used by scripts/generate-icon-sprite.mjs. Keep Yuri `Icon name="..."`
 * stable; only the rendered Lucide glyph changes.
 *
 * `fill: true` marks solid variants (bake fill="currentColor" onto paths).
 * Brand marks without Lucide equivalents use `brand` fallback SVG markup.
 * `custom` is raw inner SVG (used for Codex-style folder glyphs that read
 * clearly at sidebar sizes — Lucide's redesigned folder looks too boxy at 14px).
 */

/** @typedef {{ lucide: string, fill?: boolean } | { brand: string } | { custom: string }} IconMapEntry */

/**
 * Lucide / Codex `folder-open` — open flap reads clearly as a folder at sidebar
 * sizes (closed Lucide folder collapses into a boxy rectangle at ~14–16px).
 */
export const CODEX_FOLDER_SVG =
  `<path d="M3 17V6a3 3 0 0 1 3-3h2.2c.9 0 1.7.4 2.2 1.1l.6.8c.5.7 1.3 1.1 2.2 1.1H18a3 3 0 0 1 3 3v1M3 17l3-5a3 3 0 0 1 2.6-1.5h10.6a2 2 0 0 1 1.9 2.6l-1.5 5a2.7 2.7 0 0 1-2.6 1.9H6a3 3 0 0 1-3-3Z" />`

/** Open folder with a plus (new project / new folder). */
export const CODEX_FOLDER_PLUS_SVG =
  `${CODEX_FOLDER_SVG}<path d="M12 11v6" /><path d="M9 14h6" />`

/** Compact sidebar toggle with softer corners for titlebar chrome. */
export const ROUNDED_PANEL_LEFT_SVG =
  `<rect width="18" height="18" x="3" y="3" rx="4" /><path d="M9.5 3v18" />`

/**
 * Message-action glyphs: same 24×24 weight as Lucide, but softer corners /
 * curves so 14px chrome reads rounder and quieter (not smaller).
 */
export const SOFT_TIME_SVG =
  `<circle cx="12" cy="12" r="9" /><path d="M12 7v5.25l3.25 1.75" />`

/** Aborted-turn mark: same 9px ring as soft time, small rounded stop. */
export const SOFT_STOP_CIRCLE_SVG =
  `<circle cx="12" cy="12" r="9" /><rect x="9.25" y="9.25" width="5.5" height="5.5" rx="1.25" />`

export const SOFT_UNDO_SVG =
  `<path d="M9 14 4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H12" />`

export const SOFT_EDIT_SVG =
  `<path d="M15 5.5 18.5 9" /><path d="M4.5 19.5 5.75 14.75 15.25 5.25a2.1 2.1 0 0 1 3 0l.5.5a2.1 2.1 0 0 1 0 3L9.25 18.25Z" />`

export const SOFT_COPY_SVG =
  `<rect width="14" height="14" x="8" y="8" rx="3.5" ry="3.5" /><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />`

export const SOFT_GIT_BRANCH_SVG =
  `<circle cx="6" cy="17.5" r="2.75" /><circle cx="18" cy="6.5" r="2.75" /><path d="M6 14.75V3.5M18 9.25c0 4.75-3.5 8.25-9.25 8.25" />`

/** Worktree: soft workspace nodes joined by a curved fork, legible at 14px. */
const SOFT_WORKTREE_SVG =
  `<rect x="9" y="3" width="6" height="5" rx="2" /><path d="M12 8v1.5c0 4-6 2-6 6.5M12 9.5c0 4 6 2 6 6.5" /><rect x="3" y="16" width="6" height="5" rx="2" /><rect x="15" y="16" width="6" height="5" rx="2" />`

/** Rounded document and pencil, matching the project / branch / worktree set. */
const SOFT_FILE_EDIT_SVG =
  `<path d="M10 21H7a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3h5.2c.8 0 1.6.3 2.1.9l2.8 2.8c.6.5.9 1.3.9 2.1V10M12 3.2V7a2 2 0 0 0 2 2h3.8" /><path d="m12 17 6-6a2.1 2.1 0 0 1 3 3l-6 6-4 1 1-4ZM17 12l3 3" />`

/**
 * Cartoon hourglass: one closed outline, rounded top/bottom, soft middle.
 * No caps sticking out, no sand, no open endpoints.
 */
export const SOFT_HOURGLASS_SVG =
  `<path d="M8 3.5h8c.8 0 1.5.7 1.5 1.5 0 2.6-1.8 4.5-3.8 5.9-.4.3-.7.6-.7 1.1s.3.8.7 1.1c2 1.4 3.8 3.3 3.8 5.9 0 .8-.7 1.5-1.5 1.5H8c-.8 0-1.5-.7-1.5-1.5 0-2.6 1.8-4.5 3.8-5.9.4-.3.7-.6.7-1.1s-.3-.8-.7-1.1C8.3 9.5 6.5 7.6 6.5 5c0-.8.7-1.5 1.5-1.5z" />`

export const SOFT_SWAP_SVG =
  `<path d="M8 7H3v5" /><path d="m3 7 7 7" /><path d="M16 17h5v-5" /><path d="m21 17-7-7" />`

/** Round chat bubble with a compact tail that stays legible at 12–16px. */
export const ROUND_CHAT_BUBBLE_SVG =
  `<path d="M12 3a9 9 0 0 1 7.45 14.05L21 21l-4.05-1.55A9 9 0 1 1 12 3Z" />`

/**
 * Device badges for the connected-device list. Brand marks (Apple, Android)
 * keep their real silhouette; desktop and CLI stay in the rounded outline
 * family so the column does not read as a logo wall.
 */
/** iOS: Apple mark — one continuous outline, bite and leaf kept soft. */
export const ROUND_DEVICE_IOS_SVG =
  `<path d="M12.9 6.3c.9-.1 2-.6 2.6-1.5.6-.8.9-1.9.8-2.8-1 .1-2.1.7-2.8 1.5-.6.7-1 1.8-.9 2.8Z" />` +
  `<path d="M16.4 12.6c0-2 1.6-3 1.7-3.1-.9-1.4-2.4-1.6-2.9-1.6-1.2-.1-2.4.7-3 .7-.6 0-1.6-.7-2.6-.7-1.3 0-2.6.8-3.3 2-1.4 2.5-.4 6.1 1 8.1.7 1 1.5 2.1 2.5 2 1-.04 1.4-.6 2.6-.6s1.5.6 2.6.6c1.1 0 1.8-1 2.5-2 .8-1.2 1.1-2.3 1.1-2.4-.02-.01-2.2-.9-2.2-3z" />`

/** Android: robot head with antennae and rounded eyes. */
export const ROUND_DEVICE_ANDROID_SVG =
  `<path d="m7 9-2-3.5M17 9l2-3.5" />` +
  `<path d="M2 18a10 10 0 0 1 20 0H2Z" />` +
  `<path d="M7.5 14h.01M16.5 14h.01" />`

/** Tablet: same rounded language as desktop, wider body, centered home dot. */
export const ROUND_DEVICE_TABLET_SVG =
  `<rect x="4.5" y="2.5" width="15" height="19" rx="4" /><path d="M11.5 18h1" />`

/** Desktop: monitor with a soft stand and a rounded base. */
export const ROUND_DEVICE_DESKTOP_SVG =
  `<rect x="2.5" y="4" width="19" height="12.5" rx="3.5" /><path d="M9 20h6" /><path d="M12 16.5V20" />`

/** Terminal / CLI: rounded window with a prompt caret and no title bar noise. */
export const ROUND_DEVICE_TERMINAL_SVG =
  `<rect x="2.5" y="3.5" width="19" height="17" rx="4" /><path d="m8 10 2.25 2L8 14" /><path d="M12.75 14h3.5" />`

/**
 * Compact, overlapping double speech bubbles for session references. The outer
 * contours stay round at 12–16px and match the chat-thread glyph in product UI.
 */
export const ROUND_CHAT_THREAD_SVG =
  `<path d="M10.5 7C11.3 4.9 13.1 3.5 15.25 3.5c3.45 0 6.25 2.45 6.25 5.5 0 1.13-.38 2.18-1.03 3.06l.58 2.14-2.3-.75c-.4.18-.8.32-1.2.43" />` +
  `<path d="M8.5 8.25c-3.6 0-6.5 2.55-6.5 5.75 0 1.21.42 2.33 1.13 3.25l-.63 2.27 2.48-.8c1.04.56 2.24.88 3.52.88 3.6 0 6.5-2.55 6.5-5.75S12.1 8.25 8.5 8.25Z" />`

/**
 * Remixicon `PushpinFill` — classic diagonal thumbtack. Lucide's upright `pin`
 * reads poorly as a sidebar pinned marker at 12px.
 */
export const REMIX_PUSHPIN_FILL_SVG =
  `<path d="M22.3126 10.1753L20.8984 11.5895L20.1913 10.8824L15.9486 15.125L15.2415 18.6606L13.8273 20.0748L9.58466 15.8321L4.63492 20.7819L3.2207 19.3677L8.17045 14.4179L3.92781 10.1753L5.34202 8.76107L8.87756 8.05396L13.1202 3.81132L12.4131 3.10422L13.8273 1.69L22.3126 10.1753Z" fill="currentColor" />`

/** @type {Record<string, IconMapEntry>} */
export const ICON_NAME_MAP = {
  'connection-relay': { custom: '<g transform="scale(.75)" stroke-width="1.65"><path d="M9 21H8a5 5 0 0 1-1-9.9A7.2 7.2 0 0 1 20.8 9a5.9 5.9 0 0 1 4 11.5M11 19h10m-3-3 3 3-3 3M21 25H11m3-3-3 3 3 3"/><path d="m25 4 .5 1.5L27 6l-1.5.5L25 8l-.5-1.5L23 6l1.5-.5Z" fill="currentColor" stroke="none"/></g>' },
  'connection-lan': { custom: '<g transform="scale(.75)" stroke-width="1.65"><rect x="5" y="18" width="22" height="9" rx="4"/><path d="M10 18v-4m12 4v-4M10 8a9 9 0 0 1 12 0m-9 3a4.7 4.7 0 0 1 6 0M10 22.5h3m8 0h1"/><circle cx="16" cy="14" r="1" fill="currentColor" stroke="none"/></g>' },
  'connection-ssh': { custom: '<g transform="scale(.75)" stroke-width="1.65"><path d="M18 27H9a5 5 0 0 1-5-5V11a5 5 0 0 1 5-5h14a5 5 0 0 1 5 5v8M4 12h24m-19-3h.1m3 0h.1m-3 7 3.5 3L9 22m7 0h2M23 24v-2a2 2 0 0 1 4 0v2"/><rect x="21.5" y="24" width="7" height="5" rx="1.6"/></g>' },
  'connection-local': { custom: '<g transform="scale(.75)" stroke-width="1.65"><rect x="6" y="5" width="20" height="17" rx="4"/><path d="M12 26h8m-4-4v4M3 27h26M10 18h12"/></g>' },
  'memory': { lucide: 'brain', fill: false },
  'usage-cny': { custom: '<circle cx="12" cy="12" r="10"/><path d="M8.5 7.5 12 12l3.5-4.5M9 12h6m-6 3h6m-3-3v5.5"/>' },
  'usage-usd': { custom: '<circle cx="12" cy="12" r="10"/><path d="M12 5.5v13M15.2 8.5C13 7 8.8 7.5 8.8 9.8c0 3 6.4 1.4 6.4 4.5 0 2.3-4.2 2.8-6.6 1.2"/>' },
  'usage-token': { custom: '<path d="M11 2.3a2 2 0 0 1 2 0l7 4a2 2 0 0 1 1 1.7v8a2 2 0 0 1-1 1.7l-7 4a2 2 0 0 1-2 0l-7-4A2 2 0 0 1 3 16V8a2 2 0 0 1 1-1.7zM8.5 8.5h7M12 9v7"/>' },
  'usage-sessions': { custom: '<path d="M5 3h9a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3H8l-5 3v-4a3 3 0 0 1-1-2V6a3 3 0 0 1 3-3ZM21 9v7a2 2 0 0 1-1 2v3l-5-3h-5M6.5 8.5h6"/>' },
  'usage-turns': { custom: '<path d="M3 11V9a2 2 0 0 1 2-2h15m-4-4 4 4-4 4m5 2v2a2 2 0 0 1-2 2H4m4 4-4-4 4-4"/>' },
  "devices-connected": { custom: '<path d="M13 17H5a2.5 2.5 0 0 1-2.5-2.5v-8A2.5 2.5 0 0 1 5 4h12a2.5 2.5 0 0 1 2.5 2.5V8M8 20h4M10 17v3" /><rect x="15" y="10" width="7" height="11" rx="2" /><path d="M18 18.5h1" />' },
  "add": { lucide: "plus", fill: false },
  "changes": { custom: '<path d="M6 8h12M12 2v12M6 21h12" />' },
  "add-circle": { lucide: "circle-plus", fill: false },
  "ai-agent": {
    custom: `<rect x="4" y="7.5" width="16" height="13" rx="4.5" /><path d="M12 7.5V4.75" /><circle cx="12" cy="3.5" r="1.25" /><path d="M1.75 12.5v3M22.25 12.5v3M9 12.5v2M15 12.5v2" />`,
  },
  "ai-agent-fill": { lucide: "bot", fill: true },
  "ai-generate-2": { lucide: "wand-sparkles", fill: false },
  "alert": { lucide: "circle-alert", fill: false },
  "exclamation-fill": { custom: '<path d="M10.5 4h3v10h-3zm0 13h3v3h-3z" fill="currentColor" stroke="none" />' },
  "align-justify": { lucide: "align-justify", fill: false },
  "apple": { lucide: "apple", fill: false },
  "apps-2-ai": { lucide: "layout-grid", fill: false },
  "archive": { lucide: "archive", fill: false },
  "archive-stack": { lucide: "archive", fill: false },
  "arrow-down": { lucide: "arrow-down", fill: false },
  "arrow-down-s": { lucide: "chevron-down", fill: false },
  "arrow-go-back": { custom: SOFT_UNDO_SVG },
  "arrow-go-forward": { lucide: "redo-2", fill: false },
  "arrow-left": { lucide: "arrow-left", fill: false },
  "arrow-left-long": { lucide: "arrow-left", fill: false },
  "arrow-left-right": { custom: SOFT_SWAP_SVG },
  "arrow-left-s": { lucide: "chevron-left", fill: false },
  "arrow-right": { lucide: "arrow-right", fill: false },
  "arrow-right-circle": { lucide: "circle-arrow-right", fill: false },
  "arrow-right-s": { lucide: "chevron-right", fill: false },
  "arrow-up": { lucide: "arrow-up", fill: false },
  "arrow-up-double": { lucide: "chevrons-up", fill: false },
  "arrow-up-s": { lucide: "chevron-up", fill: false },
  "attachment-2": { lucide: "paperclip", fill: false },
  "bar-chart-2": { lucide: "chart-column", fill: false },
  "bar-chart-box": { lucide: "chart-column", fill: false },
  "book": { lucide: "book", fill: false },
  "book-open": { lucide: "book-open", fill: false },
  "booklet": { lucide: "book", fill: false },
  "brain": { lucide: "brain", fill: false },
  "brain-ai-3": { lucide: "brain", fill: false },
  "briefcase": { lucide: "briefcase", fill: false },
  "bug": { lucide: "bug", fill: false },
  "calendar": { lucide: "calendar", fill: false },
  "calendar-fill": { custom: '<path d="M8 2v4M16 2v4"/><path fill="currentColor" stroke="none" d="M2 9V6a3 3 0 0 1 3-3h14a3 3 0 0 1 3 3v3ZM2 11h20v9a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3Z"/>' },
  "calendar-schedule": { lucide: "calendar-clock", fill: false },
  "camera": { lucide: "camera", fill: false },
  "chat-1": { lucide: "message-square", fill: false },
  "chat-3": { lucide: "message-square", fill: false },
  "chat-4": { custom: ROUND_CHAT_BUBBLE_SVG },
  "chat-ai-3": { lucide: "bot-message-square", fill: false },
  "chat-history": { lucide: "history", fill: false },
  "chat-new": {
    custom: `<path d="M11.5 4.5H9A4.5 4.5 0 0 0 4.5 9v6.5A4.5 4.5 0 0 0 9 20h6.5a4.5 4.5 0 0 0 4.5-4.5V13" /><path d="m10 14.25.6-1.8a2 2 0 0 1 .48-.78l6.62-6.62a1.91 1.91 0 0 1 2.7 2.7l-6.62 6.62a2 2 0 0 1-.78.48l-1.8.6a.95.95 0 0 1-1.2-1.2Z" />`,
  },
  "chat-thread": { custom: ROUND_CHAT_THREAD_SVG },
  "check": { lucide: "check", fill: false },
  "check-double": { lucide: "check-check", fill: false },
  "checkbox": { lucide: "square-check", fill: false },
  "checkbox-blank": { lucide: "square", fill: false },
  "checkbox-blank-circle-fill": { lucide: "circle", fill: true },
  "checkbox-circle": { lucide: "circle-check", fill: false },
  "checkbox-multiple": { lucide: "copy-check", fill: false },
  "clipboard": { lucide: "clipboard", fill: false },
  "circle-dashed": { lucide: "circle-dashed", fill: false },
  "close": { lucide: "x", fill: false },
  "close-circle": { lucide: "circle-x", fill: false },
  "cloud": { lucide: "cloud", fill: false },
  "cloud-off": { lucide: "cloud-off", fill: false },
  "code": { lucide: "code", fill: false },
  "code-ai": { lucide: "code", fill: false },
  "code-box": { lucide: "code-xml", fill: false },
  "code-sslash": { lucide: "code", fill: false },
  "command": { lucide: "command", fill: false },
  "compass-3": { lucide: "compass", fill: false },
  "computer": { lucide: "monitor", fill: false },
  "contract-up-down": { lucide: "chevrons-down-up", fill: false },
  "collapse-diagonal": { lucide: "minimize-2", fill: false },
  "corner-down-left": { lucide: "corner-down-left", fill: false },
  "corner-up-left": { lucide: "corner-up-left", fill: false },
  "arrow-right-to-line": { lucide: "arrow-right-to-line", fill: false },
  "delete-back": { lucide: "delete", fill: false },
  "fold-vertical": { lucide: "fold-vertical", fill: false },
  "cursor": { lucide: "mouse-pointer", fill: false },
  "database-2": { lucide: "database", fill: false },
  "delete-bin": { lucide: "trash-2", fill: false },
  "discord-fill": { lucide: "message-circle", fill: true },
  "donut-chart": { lucide: "chart-pie", fill: false },
  "donut-chart-fill": { lucide: "chart-pie", fill: true },
  "download": { lucide: "download", fill: false },
  "download-cloud": { lucide: "cloud-download", fill: false },
  "drag-move-2": { lucide: "grip-vertical", fill: false },
  "draggable": { lucide: "grip-vertical", fill: false },
  "earth": { lucide: "globe", fill: false },
  "edit": { custom: SOFT_EDIT_SVG },
  "edit-2": { lucide: "pen", fill: false },
  "emotion-happy": { lucide: "smile", fill: false },
  "equalizer-2": { lucide: "sliders-horizontal", fill: false },
  "error-warning": { lucide: "triangle-alert", fill: false },
  "expand-up-down": { lucide: "chevrons-up-down", fill: false },
  "expand-diagonal": { lucide: "maximize-2", fill: false },
  "external-link": { lucide: "external-link", fill: false },
  "eye": { lucide: "eye", fill: false },
  "eye-off": { lucide: "eye-off", fill: false },
  "file": { lucide: "file", fill: false },
  "file-add": { lucide: "file-plus", fill: false },
  "file-check": { lucide: "file-check", fill: false },
  "file-check-fill": { lucide: "file-check", fill: true },
  "file-code": { lucide: "file-code", fill: false },
  "file-copy": { custom: SOFT_COPY_SVG },
  "file-copy-2": { lucide: "files", fill: false },
  "file-download": { lucide: "file-down", fill: false },
  "file-edit": { custom: SOFT_FILE_EDIT_SVG },
  "file-image": { lucide: "file-image", fill: false },
  "file-list-2": { lucide: "file-text", fill: false },
  "file-music": { lucide: "file-music", fill: false },
  "file-pdf": { lucide: "file-text", fill: false },
  "file-search": { lucide: "file-search", fill: false },
  "file-text": { lucide: "file-text", fill: false },
  "file-transfer": { lucide: "file-input", fill: false },
  "file-video": { lucide: "file-video", fill: false },
  "flashlight": { lucide: "flashlight", fill: false },
  "flask": { lucide: "flask-conical", fill: false },
  "folder": { custom: CODEX_FOLDER_SVG },
  "folder-fill": { custom: '<path fill="currentColor" stroke="none" d="M2 15V6a4 4 0 0 1 4-4h2.2c2.8 0 3 3 5 3H18a4 4 0 0 1 4 4H8.6a4 4 0 0 0-3.5 2ZM2.5 17.5l3.4-5.4A3 3 0 0 1 8.5 10.6H20a2.3 2.3 0 0 1 2.2 3l-1.5 5A3.5 3.5 0 0 1 17.3 21H6a3.5 3.5 0 0 1-3.5-3.5Z"/>' },
  "folder-3": { custom: CODEX_FOLDER_SVG },
  "folder-3-fill": { custom: CODEX_FOLDER_SVG },
  "folder-6": { custom: CODEX_FOLDER_SVG },
  "folder-add": { custom: CODEX_FOLDER_PLUS_SVG },
  "folder-open": { custom: CODEX_FOLDER_SVG },
  "folder-open-fill": { custom: CODEX_FOLDER_SVG },
  "folder-received": { lucide: "folder-input", fill: false },
  "folders": { lucide: "folders", fill: false },
  "fullscreen": { lucide: "maximize", fill: false },
  "fullscreen-exit": { lucide: "minimize", fill: false },
  "gamepad": { lucide: "gamepad-2", fill: false },
  "git-branch": { custom: SOFT_GIT_BRANCH_SVG },
  "git-close-pull-request": { lucide: "git-pull-request-closed", fill: false },
  "git-commit": { lucide: "git-commit", fill: false },
  "git-merge": { lucide: "git-merge", fill: false },
  "git-pr-draft": { lucide: "git-pull-request-draft", fill: false },
  "git-pull-request": { lucide: "git-pull-request", fill: false },
  "git-repository": { lucide: "folder-git-2", fill: false },
  "github": { brand: '<path d="M5.88401 18.6533C5.58404 18.4526 5.32587 18.1975 5.0239 17.8369C4.91473 17.7065 4.47283 17.1524 4.55811 17.2583C4.09533 16.6833 3.80296 16.417 3.50156 16.3089C2.9817 16.1225 2.7114 15.5499 2.89784 15.0301C3.08428 14.5102 3.65685 14.2399 4.17672 14.4263C4.92936 14.6963 5.43847 15.1611 6.12425 16.0143C6.03025 15.8974 6.46364 16.441 6.55731 16.5529C6.74784 16.7804 6.88732 16.9182 6.99629 16.9911C7.20118 17.1283 7.58451 17.1874 8.14709 17.1311C8.17065 16.7489 8.24136 16.3783 8.34919 16.0358C5.38097 15.3104 3.70116 13.3952 3.70116 9.63971C3.70116 8.40085 4.0704 7.28393 4.75917 6.3478C4.5415 5.45392 4.57433 4.37284 5.06092 3.15636C5.1725 2.87739 5.40361 2.66338 5.69031 2.57352C5.77242 2.54973 5.81791 2.53915 5.89878 2.52673C6.70167 2.40343 7.83573 2.69705 9.31449 3.62336C10.181 3.41879 11.0885 3.315 12.0012 3.315C12.9129 3.315 13.8196 3.4186 14.6854 3.62277C16.1619 2.69 17.2986 2.39649 18.1072 2.52651C18.1919 2.54013 18.2645 2.55783 18.3249 2.57766C18.6059 2.66991 18.8316 2.88179 18.9414 3.15636C19.4279 4.37256 19.4608 5.45344 19.2433 6.3472C19.9342 7.28337 20.3012 8.39208 20.3012 9.63971C20.3012 13.3968 18.627 15.3048 15.6588 16.032C15.7837 16.447 15.8496 16.9105 15.8496 17.4121C15.8496 18.0765 15.8471 18.711 15.8424 19.4225C15.8412 19.6127 15.8397 19.8159 15.8375 20.1281C16.2129 20.2109 16.5229 20.5077 16.6031 20.9089C16.7114 21.4504 16.3602 21.9773 15.8186 22.0856C14.6794 22.3134 13.8353 21.5538 13.8353 20.5611C13.8353 20.4708 13.836 20.3417 13.8375 20.1145C13.8398 19.8015 13.8412 19.599 13.8425 19.4094C13.8471 18.7019 13.8496 18.0716 13.8496 17.4121C13.8496 16.7148 13.6664 16.2602 13.4237 16.051C12.7627 15.4812 13.0977 14.3973 13.965 14.2999C16.9314 13.9666 18.3012 12.8177 18.3012 9.63971C18.3012 8.68508 17.9893 7.89571 17.3881 7.23559C17.1301 6.95233 17.0567 6.54659 17.199 6.19087C17.3647 5.77663 17.4354 5.23384 17.2941 4.57702L17.2847 4.57968C16.7928 4.71886 16.1744 5.0198 15.4261 5.5285C15.182 5.69438 14.8772 5.74401 14.5932 5.66413C13.7729 5.43343 12.8913 5.315 12.0012 5.315C11.111 5.315 10.2294 5.43343 9.40916 5.66413C9.12662 5.74359 8.82344 5.69492 8.57997 5.53101C7.8274 5.02439 7.2056 4.72379 6.71079 4.58376C6.56735 5.23696 6.63814 5.77782 6.80336 6.19087C6.94565 6.54659 6.87219 6.95233 6.61423 7.23559C6.01715 7.8912 5.70116 8.69376 5.70116 9.63971C5.70116 12.8116 7.07225 13.9683 10.023 14.2999C10.8883 14.3971 11.2246 15.4769 10.5675 16.0482C10.3751 16.2156 10.1384 16.7802 10.1384 17.4121V20.5611C10.1384 21.5474 9.30356 22.2869 8.17878 22.09C7.63476 21.9948 7.27093 21.4766 7.36613 20.9326C7.43827 20.5204 7.75331 20.2116 8.13841 20.1276V19.1381C7.22829 19.1994 6.47656 19.0498 5.88401 18.6533Z" fill="currentColor"/>' },
  "github-fill": { brand: '<path d="M12.001 2C6.47598 2 2.00098 6.475 2.00098 12C2.00098 16.425 4.86348 20.1625 8.83848 21.4875C9.33848 21.575 9.52598 21.275 9.52598 21.0125C9.52598 20.775 9.51348 19.9875 9.51348 19.15C7.00098 19.6125 6.35098 18.5375 6.15098 17.975C6.03848 17.6875 5.55098 16.8 5.12598 16.5625C4.77598 16.375 4.27598 15.9125 5.11348 15.9C5.90098 15.8875 6.46348 16.625 6.65098 16.925C7.55098 18.4375 8.98848 18.0125 9.56348 17.75C9.65098 17.1 9.91348 16.6625 10.201 16.4125C7.97598 16.1625 5.65098 15.3 5.65098 11.475C5.65098 10.3875 6.03848 9.4875 6.67598 8.7875C6.57598 8.5375 6.22598 7.5125 6.77598 6.1375C6.77598 6.1375 7.61348 5.875 9.52598 7.1625C10.326 6.9375 11.176 6.825 12.026 6.825C12.876 6.825 13.726 6.9375 14.526 7.1625C16.4385 5.8625 17.276 6.1375 17.276 6.1375C17.826 7.5125 17.476 8.5375 17.376 8.7875C18.0135 9.4875 18.401 10.375 18.401 11.475C18.401 15.3125 16.0635 16.1625 13.8385 16.4125C14.201 16.725 14.5135 17.325 14.5135 18.2625C14.5135 19.6 14.501 20.675 14.501 21.0125C14.501 21.275 14.6885 21.5875 15.1885 21.4875C19.259 20.1133 21.9999 16.2963 22.001 12C22.001 6.475 17.526 2 12.001 2Z" fill="currentColor"/>' },
  "global": { lucide: "globe", fill: false },
  "graduation-cap": { lucide: "graduation-cap", fill: false },
  "hammer": { lucide: "hammer", fill: false },
  "heart": { lucide: "heart", fill: false },
  "history": { lucide: "history", fill: false },
  "home": { lucide: "home", fill: false },
  "home-fill": { custom: '<path d="M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2h-4v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8H5a2 2 0 0 1-2-2Z" fill="currentColor" stroke="none"/>' },
  "hourglass": { custom: SOFT_HOURGLASS_SVG },
  "hourglass-fill": { lucide: "hourglass", fill: true },
  "image-download": { lucide: "image-down", fill: false },
  "inbox-archive": { lucide: "archive", fill: false },
  "inbox-unarchive": { lucide: "archive-restore", fill: false },
  "inbox-unarchive-fill": { lucide: "archive-restore", fill: true },
  "information": { lucide: "info", fill: false },
  "key": { lucide: "key", fill: false },
  "layout-column": { lucide: "columns-2", fill: false },
  "layout-left": { lucide: "panel-left", fill: false },
  "layout-left-rounded": { custom: ROUNDED_PANEL_LEFT_SVG },
  "layout-right": { lucide: "panel-right", fill: false },
  "leaf": { lucide: "leaf", fill: false },
  "lightbulb": { lucide: "lightbulb", fill: false },
  "link-unlink-m": { lucide: "unlink", fill: false },
  "list-check-2": { lucide: "list-checks", fill: false },
  "folder-tree": { lucide: "folder-tree", fill: false },
  "moon": { lucide: "moon", fill: false },
  "list-check-3": { lucide: "list-todo", fill: false },
  "list-unordered": { lucide: "list", fill: false },
  "loader": { lucide: "loader", fill: false },
  "loader-4": { lucide: "loader-circle", fill: false },
  "lock": { lucide: "lock", fill: false },
  "lock-2": { lucide: "lock", fill: false },
  "lock-unlock": { lucide: "lock-open", fill: false },
  "loop-right-ai": { lucide: "refresh-cw", fill: false },
  "macbook": { lucide: "laptop", fill: false },
  "mail": { lucide: "mail", fill: false },
  "mail-open": { lucide: "mail-open", fill: false },
  "menu-2": { lucide: "menu", fill: false },
  "menu-fold-2": { lucide: "panel-left-close", fill: false },
  "menu-search": { lucide: "search", fill: false },
  "mic": { lucide: "mic", fill: false },
  "more": { lucide: "ellipsis", fill: false },
  "more-2": { lucide: "ellipsis", fill: false },
  "more-2-fill": { lucide: "ellipsis", fill: true },
  "music": { lucide: "music", fill: false },
  "node-tree": { custom: SOFT_WORKTREE_SVG },
  "notification-3": { lucide: "bell", fill: false },
  "palette": { lucide: "palette", fill: false },
  "pause-circle": { lucide: "circle-pause", fill: false },
  "pencil": { lucide: "pencil", fill: false },
  "pencil-ai": { lucide: "sparkles", fill: false },
  "pencil-ai-2": { lucide: "sparkles", fill: false },
  "picture-in-picture-2": { lucide: "picture-in-picture-2", fill: false },
  "pie-chart": { lucide: "chart-pie", fill: false },
  "play": { lucide: "play", fill: false },
  "play-list-add": { lucide: "list-plus", fill: false },
  "plug": { lucide: "plug", fill: false },
  "plug-2": { lucide: "plug", fill: false },
  "pulse": { lucide: "activity", fill: false },
  "pushpin": { lucide: "pin", fill: false },
  "pushpin-2": { lucide: "pin", fill: false },
  // Remix solid thumbtack — clearer pinned marker than Lucide's upright pin.
  "pushpin-2-fill": { custom: REMIX_PUSHPIN_FILL_SVG },
  "question": { lucide: "circle-help", fill: false },
  "record-circle": { lucide: "circle-dot", fill: false },
  "refresh": { lucide: "refresh-cw", fill: false },
  "restart": { lucide: "rotate-ccw", fill: false },
  "undo-2": { lucide: "undo-2", fill: false },
  "robot": { lucide: "bot", fill: false },
  "robot-2": { lucide: "bot", fill: false },
  "rocket": { lucide: "rocket", fill: false },
  "save-3": { lucide: "save", fill: false },
  "scales-3": { lucide: "scale", fill: false },
  "scan-2": { lucide: "scan", fill: false },
  "scissors": { lucide: "scissors", fill: false },
  "search": { lucide: "search", fill: false },
  "search-eye": { lucide: "scan-search", fill: false },
  "send-plane": { lucide: "send", fill: false },
  "send-plane-2": { lucide: "send-horizontal", fill: false },
  "server": { lucide: "server", fill: false },
  "settings-2": { lucide: "settings-2", fill: false },
  "settings-3": { lucide: "settings", fill: false },
  "settings-3-fill": { custom: '<path fill="currentColor" fill-rule="evenodd" stroke="none" d="M9 3a3 3 0 0 1 6 0 1.5 1.5 0 0 0 2.25 1.3 3 3 0 0 1 3 5.2 2.9 2.9 0 0 0 0 5 3 3 0 0 1-3 5.2A1.5 1.5 0 0 0 15 21a3 3 0 0 1-6 0 1.5 1.5 0 0 0-2.25-1.3 3 3 0 0 1-3-5.2 2.9 2.9 0 0 0 0-5 3 3 0 0 1 3-5.2A1.5 1.5 0 0 0 9 3ZM8 12a4 4 0 1 0 8 0 4 4 0 1 0-8 0Z"/>' },
  "share-2": { lucide: "share", fill: false },
  "shield": { lucide: "shield", fill: false },
  "shield-check": { lucide: "shield-check", fill: false },
  "shield-keyhole": { lucide: "shield", fill: false },
  "shield-user": { lucide: "shield-user", fill: false },
  "shuffle": { lucide: "shuffle", fill: false },
  "slash-commands-2": { lucide: "terminal", fill: false },
  "device-android": { custom: ROUND_DEVICE_ANDROID_SVG },
  "device-apple": { custom: ROUND_DEVICE_IOS_SVG },
  "device-ios": { custom: ROUND_DEVICE_IOS_SVG },
  "device-tablet": { custom: ROUND_DEVICE_TABLET_SVG },
  "device-desktop": { custom: ROUND_DEVICE_DESKTOP_SVG },
  "device-mini": { custom: `<rect x="2.5" y="7.5" width="19" height="9" rx="2.5" /><path d="M6 10.5h12M6 13.5h2m2 0h2m5 0h.1" stroke-width="1.5" />` },
  "device-studio": { custom: `<rect x="3.5" y="4.5" width="17" height="15" rx="3" /><path d="M4 9h16M7 15h4m2.5 0h1m2.5 0h.1" stroke-width="1.5" />` },
  "device-macos": { custom: ROUND_DEVICE_DESKTOP_SVG },
  "device-windows": { custom: ROUND_DEVICE_DESKTOP_SVG },
  "device-linux": { custom: ROUND_DEVICE_TERMINAL_SVG },
  "device-cli": { custom: ROUND_DEVICE_TERMINAL_SVG },
  "smartphone": { lucide: "smartphone", fill: false },
  "sparkling": { lucide: "sparkles", fill: false },
  "sparkling-fill": { lucide: "sparkles", fill: true },
  "split-cells-horizontal": { lucide: "split-square-horizontal", fill: false },
  "stack": { lucide: "layers", fill: false },
  "star": { lucide: "star", fill: false },
  "star-fill": { lucide: "star", fill: true },
  "sticky-note": { lucide: "sticky-note", fill: false },
  "stop": { lucide: "square", fill: false },
  "stop-circle": { custom: SOFT_STOP_CIRCLE_SVG },
  "subtract": { lucide: "minus", fill: false },
  "route": { lucide: "route", fill: false },
  "survey": { lucide: "clipboard-list", fill: false },
  // Goal chip / row — Lucide stroke rings; Remix fill+system stroke looked too heavy.
  "target": { lucide: "target", fill: false },
  "task": { lucide: "circle-check-big", fill: false },
  "terminal": { lucide: "terminal", fill: false },
  "terminal-box": { lucide: "terminal", fill: false },
  "terminal-window": { lucide: "square-terminal", fill: false },
  "text": { lucide: "type", fill: false },
  "text-wrap": { lucide: "wrap-text", fill: false },
  "time": { custom: SOFT_TIME_SVG },
  "timer": { lucide: "timer", fill: false },
  "tools": { lucide: "wrench", fill: false },
  "twitter-xfill": { brand: '<path d="M17.6874 3.0625L12.6907 8.77425L8.37045 3.0625H2.11328L9.58961 12.8387L2.50378 20.9375H5.53795L11.0068 14.6886L15.7863 20.9375H21.8885L14.095 10.6342L20.7198 3.0625H17.6874ZM16.6232 19.1225L5.65436 4.78217H7.45745L18.3034 19.1225H16.6232Z" fill="currentColor"/>' },
  "unpin": { lucide: "pin-off", fill: false },
  "user": { lucide: "user", fill: false },
  "user-3": { lucide: "user", fill: false },
  "video-chat": { lucide: "video", fill: false },
  "volume-up": { custom: '<path d="M11.5 4.25a.75.75 0 0 0-1.25-.56L6 7.5H3.5A1.5 1.5 0 0 0 2 9v6a1.5 1.5 0 0 0 1.5 1.5H6l4.25 3.81a.75.75 0 0 0 1.25-.56Z" /><path d="M16 8a6 6 0 0 1 0 8M19 4.5a10.5 10.5 0 0 1 0 15" />' },
  "window": { lucide: "app-window", fill: false },
};
