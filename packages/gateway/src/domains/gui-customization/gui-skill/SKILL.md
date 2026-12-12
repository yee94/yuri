---
name: change-yuri
description: Customize Yuri UI and build Yuri GUI plugins across Native shell (NSH Desktop/Mobile) and DOM shell (Web, Electron, VS Code, Capacitor) — Host theme JSON, global pages, shortcuts, custom file previews, work-status widgets, exports, and DOM-shell CSS/branding.
---

# Change Yuri

## Workflow

1. Identify the target client family before choosing a mechanism:
   - **Native shell** — NSH Desktop (macOS/Windows) and NSH Mobile (iOS/Android). Host chrome is native; plugin surfaces (`yuri.page`, file previews, `yuri.work-status`) render inside isolated WebViews.
   - **DOM shell** — Web, Electron, VS Code, hosted mobile, Capacitor. Host chrome is React DOM; plugins share the host document.
   Inspect existing plugins/config first; treat explanation requests as read-only.
2. Read only the reference matching the requested capability:
   - Support matrix, commands, shortcuts (`yuri.page.bind`, `Command.page`), panels, files, RPC, lifecycle: [GUI API](references/gui-api.md).
   - Host-side `YuriPlugin.tools` shared by assistants and scripts: [Host plugin tools](references/host-plugin-tools.md).
   - Host theme JSON (all clients, including Native shell) and DOM-shell `yuri.theme` / `yuri.branding` / CSS: [appearance](references/appearance.md).
   - DOM-shell UI blocks, selectors, transparency (**DOM shell only**): [UI structure and styles](references/ui-surfaces.md).
   - Styling plugin-owned views (Native WebView & DOM shell): [plugin styles](references/plugin-styles.md).
   - Global pages, sidebar/Apps entries, page shortcuts: [global pages](references/global-pages.md).
   - Work-status widgets under Changes (Web desktop, Electron, NSH Desktop): [work-status widgets](references/work-status.md).
   - Icons (SVG/data-URI, built-in names): [icons](references/icons.md).
   - Custom file previews and `yuri.file-icon` (required for NSH whitelist): [file previews](references/file-previews.md).
   - Preview toolbar actions and native PDF/PNG/HTML exports: [preview actions and exports](references/preview-exports.md).
   - Packaging, install, live reload, rollback: [workflow](references/workflow.md).
3. Default to `package.json` + a directly authored `gui-experimental.cjs` using host-provided modules and inline CSS/assets (no install or build). Add a build step only when TS/TSX or bundled dependencies are required. Share style via CSS variables and icon references, not host React components.
4. Syntax-check the `.cjs` and install in global OpenCode config (project-only config supplies no GUI inventory). Saving local CJS edits reloads live across DOM and Native shells via Gateway SSE.
5. Verify normal, unavailable, and disable/cleanup states in the target client. Report the plugin/theme path, changed settings, verified behavior, platform limits, and rollback steps.

## Boundaries

- `Style` scopes to the plugin WebView on **Native shells** and the whole host document on **DOM shells**.
- Theme **Native shell** chrome via Host theme JSON (`<dataDir>/themes/*.json`, see [appearance](references/appearance.md)). `yuri.theme`, `yuri.branding`, and host-chrome `Style` apply to **DOM shells** only.
- Running macOS Dock icon customization and native `main` run in trusted local Electron only.
- Startup screens keep built-in branding; plugins load after the usable shell.
- Verify undocumented APIs in https://github.com/yee94/yuri (installed tag or `main`) before claiming support or unavailability.
