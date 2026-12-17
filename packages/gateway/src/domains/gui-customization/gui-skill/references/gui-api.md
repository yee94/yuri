# Yuri GUI host reference

The supported contract is OpenCode GUI SDK **2.2.0**. Consult current official docs at https://opencode.ai/v2/docs/build/plugins/gui for SDK syntax, then follow Yuri's runtime matrix and narrower contract below.

## Client support matrix

This is the single source of truth for which Yuri clients support each extension point:

| Capability | NSH Desktop (Native) | NSH Mobile (iOS / Android) | Electron (DOM) | Web / hosted mobile (DOM) | VS Code (DOM) | Capacitor (DOM) |
| --- | --- | --- | --- | --- | --- | --- |
| `yuri.page` / `yuri.pages` | Sidebar, command palette, main WebView | `Projects → Apps` cards, native sheet/modal | Main tab | Web desktop only | Main tab | `Projects → Apps` sheet |
| Page shortcuts (`yuri.page.bind`, `Command.page`, `Command.bind`) | Native keymap, command palette, `shortcutOverrides` | — | Window shortcuts | Web desktop | Window shortcuts | — |
| File previews (`LinkHandler` + `Panel` + `PanelTab.file`) | Yes (requires `yuri.file-icon` for whitelist) | Yes (requires `yuri.file-icon` for whitelist) | Yes | Yes | Yes | Yes |
| `yuri.previewActions` + `exportPDF` / `exportLongImage` | Native toolbar & export | Native header & export | Toolbar & export | Toolbar only (probe export) | Toolbar only | Toolbar & export |
| `yuri.work-status` | Transparent WebView under Changes (window's own Host) | — | Inline & popover | Web desktop | — | — |
| Host theme JSON (`<dataDir>/themes/*.json`, incl. optional `chrome` brand/backdrops) | Yes (native chrome, full brand, backdrops & plugin WebViews) | Yes (native chrome, full brand, backdrops & plugin WebViews) | Yes | Yes | Editor theme | Yes |
| `yuri.theme` / `yuri.branding` / `yuri.chrome-decorations` / host-chrome `Style` | `yuri.theme`, `yuri.branding` (logo/wordmark), `yuri.chrome-decorations` (`Style` scopes to plugin WebView) | Built-in / `theme.chrome` (`Style` scopes to plugin WebView) | Yes (Dock: local macOS) | Yes (logo/theme/CSS) | CSS/logo only | Yes (logo/theme/CSS) |
| `TitlebarItem` / `SettingsPage` / `MenuItem` | — | — | Yes | Yes | Yes | Partial (sheet/settings) |
| Native `main` + `Ipc.define` | — | — | Trusted local only | — | — | — |

## Window APIs

- `Command`: palette, plugin management and window keyboard shortcuts. `bind` provides the default chord; hidden commands keep their shortcuts. Users can remap/unbind commands in Settings > Shortcuts. See [Command shortcuts](#command-shortcuts). Slash autocomplete and `ctx.keybinds` remain unsupported.
- `TitlebarItem`: global action/status on DOM shells, independent of a session; reactive label/title/icon/busy/pressed. Direct SVG/data-URI icon strings, built-in names and upstream/Yuri differences: [icons](icons.md). On Native shells, expose pages via `yuri.page` directly instead of relying on `TitlebarItem`.
- `Panel`: Solid `list/render`, reactive session/tab getters; file panels mount in existing file previews across both Native and DOM shells. Independent panels use a dialog/sheet rather than upstream's draggable workspace layout.
- `LinkHandler`: match, exists and open file/custom links. Use `ctx.links.open({ href, base, session })` for navigation. Preserve workspace-relative identity; resolve against the link's own session directory.
- `SettingsPage`: independent plugin settings pages on DOM shells; host `page/section` injection is unsupported.
- `MenuItem`: `session.panel` only (DOM shells).
- `Style`: document CSS with automatic cleanup. Scopes to the plugin WebView on Native shells and the full host document on DOM shells.
- `Registry` / `Contract`: contribution lists and live APIs. Own provided token IDs under your plugin ID; `yuri.*` is host-reserved for providers. Declare tokens once in a contract module. Use `bindPlugin` for Solid components shared with another plugin.
- `Store.global` / `Store.session`, translation dictionaries, `ctx.options`; no `from` migration or live cross-window store sync yet. Keep options/credentials out of URLs, DOM and storage snapshots.
- `ctx.sessions.current()`, current screen files and implemented layout operations; missing members explicitly reject.
- `ctx.toast.show`: pure-text title/description, default/success/error/loading, duration/persistent, returned dismiss (mirrored to native Toast on NSH Desktop); no icon/actions.
- `ctx.system.save`: client-owned UTF-8 file save (32 MiB bound); platform cancellation returns `false`. `ctx.system.copy` / `openExternal` are available across DOM and Native shells.
- Server plugin RPC through the current authenticated `ctx.client`; GUI cannot install remote server tools by itself.

Unsupported registries include upstream `Server`, `ComposerPill`, `Slot`, `FileViewer`, native menu/embeds. Unsupported APIs reject rather than succeeding silently.

Plugin renderers own their Solid/DOM content. Yuri keeps React components internal and omits upstream `ctx.ui`; follow [CSS variables and styling](plugin-styles.md) and [icons](icons.md) for visual consistency.

## Command shortcuts

For shortcuts that open a global page, declare `bind` directly on `yuri.page` or set `page` on `Command` so **NSH Desktop** navigates natively via its keymap without spawning a hidden WebView:

```ts
import { Command, Contract, Plugin, Registry, type Command as GuiCommand } from "@opencode/plugin/gui"

type YuriCommand = GuiCommand & {
  readonly priority?: number
  /** Target local yuri.page id for zero-WebView native navigation on NSH Desktop. */
  readonly page?: string
}

export default Plugin.define({
  setup(ctx) {
    ctx.add(Registry.define("yuri.page"), {
      id: "board", title: "Session board", bind: "mod+shift+m",
      render: () => document.createElement("section"),
    })
    const pages = ctx.use(Contract.define<{ open(id: string): boolean }>("yuri.pages"))
    const command: YuriCommand = {
      id: "open-board",
      title: "Open session board",
      page: "board",
      priority: 10,
      run() {
        const state = pages()
        if (state.status === "active") state.value.open("board")
      },
    }
    ctx.add(Command, command)
  },
})
```

- `yuri.page.bind` and `Command.page` are Yuri declarative extensions; other hosts ignore them. When a plugin registers a legacy `Command.bind` without `page` or `scope`, NSH Desktop falls back to matching a `yuri.page` with the same ID (or the plugin's sole page) and dispatches non-page commands only into an already-mounted foreground page WebView.
- `priority` is Yuri-only and finite; higher wins. Built-in defaults have priority 0 and win ties, so a positive value can override them. Explicit user mappings (`shortcutOverrides`) always win over developer priority. Equal-priority plugins resolve by stable command identity, not asynchronous loading order.
- `mod` means Command on macOS desktop (NSH Desktop / Electron), Ctrl elsewhere (browsers keep their existing platform matcher). Electron menu overrides require an updated desktop installer; browser/OS/editor shortcuts intercepted before the page remain outside plugin control. On NSH Desktop, OS-reserved keystrokes cannot be bound (`Cmd+Q`, `Cmd+H`, `Cmd+Opt+H`, `Cmd+M`, and `Ctrl+Cmd+F` on macOS; `Ctrl+Q`, `Alt+F4`, and `F11` on Windows/Linux)—prefer cross-platform chords such as `mod+shift+<key>` or `mod+alt+<key>`.
- Keep `enabled` reactive when command availability changes. `hidden` hides only the palette entry. `scope` limits focus to a CSS selector; unmodified keys yield to text fields unless `editable:true`. A synchronous `run()` return of `false` declines the key; asynchronous completion cannot undo event consumption.
- Already-consumed events, IME, terminal-owned keys, active leader follow-ups, Escape interruption, and desktop `Cmd+Q` quit confirmation retain host ownership. Prefer declarative commands over document listeners. Disabling, replacing, failing or unloading a plugin revokes its bindings without affecting other plugins.

## Yuri supplemental registries and contracts

- `yuri.theme`, `yuri.branding` (DOM shells) and Host theme JSON (all clients): see [appearance](appearance.md).
- `yuri.file-icon`: `{ id, extensions: string[], svg, lightSvg? }`; static SVG file icons on DOM shells **and** required extension whitelist signal for Native shell file previews ([file previews](file-previews.md)).
- `yuri.page` / `yuri.pages`: global pages across NSH Desktop, NSH Mobile, Web desktop, Electron, VS Code and Capacitor ([global pages](global-pages.md)).
- `yuri.work-status`: widgets below Changes in the desktop conversation status column across Web desktop, Electron and NSH Desktop ([work-status widgets](work-status.md)).
- Custom suffix parsing, normalized file identities, `PanelTab.file` and mobile sheets: [file previews](file-previews.md).
- `yuri.exportPDF`, `yuri.exportLongImage`, `yuri.previewActions`: client-owned preview toolbar and native exports ([preview actions and exports](preview-exports.md)).

## Lifecycle and platforms

`setup` is synchronous and runs under a Solid owner. Register contributions there; pair timers/listeners with `onCleanup`, and observe `ctx.signal` for long work. Keep mutable state inside the plugin instance rather than module globals. Async setup is invalid. Read reactive `props.session` / `props.tab` inside reactive calculations rather than destructuring once.

**Native shells (NSH Desktop / NSH Mobile)** run plugin pages, file previews and work-status widgets in isolated WebView documents fed by the current Host's theme CSS and authenticated request bridge. Live edits and settings changes broadcast `yuri:plugins-changed` from Gateway SSE and reapply in place.

**Electron `main`** is optional, app-scoped, and runs only on trusted local Electron with an active native lease. It may import Electron and Node built-ins. Window/WebView evaluation sees inert placeholders for those imports. IPC uses official `Ipc.define` schemas; Native shells, remote/Relay, Web, VS Code and mobile run window/WebView code only. Native storage, serverEndpoints, cli, embeds and menus are unsupported in Yuri's main host.

Consume `ctx.use(token)` as a live accessor: `pending`, `inactive`, or `active`. Check status before using its value so a disabled provider never breaks the consumer. Prefer declarative contributions over DOM replacement, private React stores, or direct native APIs.
