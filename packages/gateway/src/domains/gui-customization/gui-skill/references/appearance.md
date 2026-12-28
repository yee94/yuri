# Appearance contracts

Choose the mechanism by target client:

- **Native shell (NSH Desktop / NSH Mobile) host chrome** — use a **Host theme JSON** under `<yuriDataDir>/themes/` and select it in Settings. This also works across Web, Electron and Capacitor.
- **DOM shell (Web, Electron, Capacitor) plugins** — use `Plugin`, `Registry` (`yuri.theme`, `yuri.branding`) and `Style` from `@opencode/plugin/gui`. Start with the [direct-CJS package](workflow.md); TypeScript below documents shapes, not a compilation requirement.
- **Plugin-owned WebView views on Native shells** — `Style` styles the plugin's own WebView document; host theme CSS variables are injected automatically from the active Host theme.

## Host theme JSON (all clients, including Native shell)

Gateway loads custom theme files from `<yuriDataDir>/themes/*.json` via `GET /api/config/themes` (up to 256 valid themes; one malformed file leaves the others intact). Once selected as `lightThemeId` / `darkThemeId` (or `themeId`) in Settings, every connected client — including NSH Desktop and NSH Mobile — applies the palette to its native chrome and forwards the generated CSS variables into plugin WebViews.

Required fields (all non-empty strings; `metadata.variant` must be `'light'` or `'dark'`):

- `metadata`: `id`, `name`, `variant` (`'light' | 'dark'`)
- `colors.primary`: `base`, `foreground`
- `colors.surface`: `background`, `foreground`, `muted`, `mutedForeground`, `elevated`, `elevatedForeground`, `subtle`
- `colors.interactive`: `border`, `selection`, `selectionForeground`, `focusRing`, `hover`
- `colors.status`: `error`, `errorForeground`, `errorBackground`, `errorBorder`, `warning`, `warningForeground`, `warningBackground`, `warningBorder`, `success`, `successForeground`, `successBackground`, `successBorder`, `info`, `infoForeground`, `infoBackground`, `infoBorder`
- `colors.syntax.base`: `background`, `foreground`, `keyword`, `string`, `number`, `function`, `variable`, `type`, `comment`, `operator`
- `colors.syntax.highlights`: `diffAdded`, `diffRemoved`, `lineNumber`

Optional `colors.chat`, `colors.markdown`, `colors.tools`, `config.fonts.sans`, and inline `chrome` (full `brand.mark` / `brand.wordmark` Logo replacement, `composerRim` / `sidebarRim`, and declarative background/texture `slots` such as `window.backdrop`, `workspace.backdrop`, `sidebar.backdrop`, `header.backdrop`, `composer.backdrop`, `panel.backdrop`) are also consumed when present. Native shell validates palettes and enforces base-text brightness floors; unsupported custom font files or `@font-face` bundles are outside this contract (pick supported UI/mono font options in Settings).

### Declarative brand & background texture overlays (`yuri.chrome-decorations` / `theme.chrome`)

Both Host theme JSON (`theme.chrome`) and GUI plugins (`Registry.define('yuri.chrome-decorations')`) share the same declarative contract for NSH Native shells:

- **Full Logo replacement** (`brand: { mark?, wordmark? }`): replaces `YuriMark` / `YuriWordmark` holistically across sidebar, About, welcome, and empty states (cold startup splashes stay built-in). Accepts inline SVG, PNG, WebP, or JPEG data URIs (dark/light variants or single shared asset). External `yuri.branding` plugins (with optional `wordmark` and `whenThemeIds`) also sync to NSH Desktop and take highest priority.
- **Background & surface overlay slots**: `window.backdrop` (unified overall window canvas behind sidebar and main stage), `workspace.backdrop` (chat/new-session main content), `sidebar.backdrop`, `header.backdrop`, `composer.backdrop`, `panel.backdrop` (right workbench/context panel), plus structural/artwork slots (`sidebar.top-canopy`, `sidebar.footer-corner`, `titlebar.leading`, `composer.frame`, `welcome.hero`, `empty.tasks`).
- **Generic layer primitives**: each layer provides at least one of `asset` (SVG/PNG/WebP/JPEG data URI up to 1 MiB), `gradient` (`linear-gradient(...)` / `radial-gradient(...)`), `fill` (color or semantic token), or `shader` (controlled WGSL fragment shader exposing `fn shade(uv: vec2f) -> vec4f`, up to 16 KiB, max 2 shader layers per decoration, no direct `nsh.time` or `while`/`loop`, host-driven low-frequency `timeUniform` capped at 1–15 Hz, `renderScale` 0.25–1, automatic fallback to same-layer `gradient`/`fill` on Android or compile error). Image layers support `fit: 'fill' | 'contain' | 'cover' | 'tile'` (`tileWidth` / `tileHeight` for viewport-only seamless texture tiling), `tintColor` (literal color or semantic token: `foreground`, `mutedForeground`, `primary`, `border`, `background`), `mask` (gradient edge fade), `opacity` / `quietOpacity`, and optional GPU-composited `motion` / `stateMotions`. Optional `chrome.headerScrim` (`'default' | 'subtle' | 'none'`) lets top-area ambient layers blend seamlessly beneath the desktop titlebar.

For `window.backdrop` and `workspace.backdrop`, set `overlay: true` beside `layers` to preserve the user's chat animation. Both slots must be absent or overlays for that animation to remain visible. The winning contribution still replaces the entire slot. Shader source must be trusted, loop-free (including `for`) and may only read `nsh.size` from `nsh`. On Native desktop, the built-in Fluid Glow uses `window.backdrop` when chat animation is enabled and that slot is free. It yields to a `workspace.backdrop` that takes over the background.

## Activation and priority (DOM-shell plugins)

Enabled DOM-shell plugins apply `yuri.theme`, `Style`, `logo` and supported Dock icons automatically. Native shells ignore `yuri.theme` and `yuri.branding`. There is no separate plugin-appearance selector. For each resource kind (and each theme variant), the last matching contribution wins: later plugins in the service's global inventory take priority, then later contributions within that plugin. Priority follows inventory order, not asynchronous bundle arrival or plugin names.

Disabling, failure or withdrawal reveals the preceding active contribution, then the user's base theme or Yuri's default branding. Existing light/dark mode and saved base theme choices remain unchanged. Expose only the intended active resources; if a plugin needs its own variants, choose which to register through its own configuration.

## Theme contributions: `yuri.theme` (DOM shells)

Each contribution is:

```ts
type ThemeContribution = {
  id: string
  title: string
  variant: 'light' | 'dark'
  colors?: Record<string, unknown>
  config?: {
    fonts?: { sans?: string; mono?: string; heading?: string }
    spacing?: { xs?: string; sm?: string; md?: string; lg?: string; xl?: string }
    transitions?: { fast?: string; normal?: string; slow?: string }
  }
}
```

`colors` is a deep partial Yuri theme, merged onto the built-in default for the variant. Common families: `primary` (base/foreground/hover/active), `surface` (background/foreground/muted/mutedForeground/elevated/elevatedForeground/overlay/subtle), `interactive` (border/hover/active/selection/selectionForeground/focusRing), `status`, `syntax`, `chat`, `markdown`, `tools`. Preserve the schema's nested string/color structure. Required resulting tokens are validated. Neutral base-text brightness floors still apply; syntax, secondary and accent colors remain theme-owned.

```ts
const Theme = Registry.define<ThemeContribution>('yuri.theme')
ctx.add(Theme, {
  id: 'ink-dark', title: 'Ink Dark', variant: 'dark',
  colors: {
    primary: { base: '#8dafff' },
    surface: { background: '#151820', muted: '#202532' },
  },
})
```

The host owns a collision-free theme ID `gui:` + `JSON.stringify([pluginId, id])`; authors supply only the local `id`. Themes override the current matching light/dark variant while enabled and are not added as Settings choices. Up to 16 themes per plugin, 128 per window, 64 KiB per theme. VS Code continues to follow its editor theme; embedded views follow their parent theme.

## CSS: official `Style`

```js
const { Style } = require('@opencode/plugin/gui')
ctx.add(Style, `[data-yuri-logo] { border-radius: 12%; }`)
```

CSS is active immediately while the plugin is enabled. On **Native shells**, `Style` applies only inside the plugin's own WebView document (pages, file previews, work-status widgets); on **DOM shells**, it applies to the whole host document. Declarative resource priority does not reorder style elements; normal cascade rules still apply. For existing DOM-shell blocks, read [UI structure and styles](ui-surfaces.md): it maps material owners, selectors, theme aliases, specificity, scoped recipes and native transparency boundaries.

## Branding: `yuri.branding` (DOM shells)

```ts
type Branding = {
  id: string
  title: string
  logo?: { svg: string; lightSvg?: string }
  dockIcon?: { png: string; lightPng?: string }
}
const Branding = Registry.define<Branding>('yuri.branding')
ctx.add(Branding, {
  id: 'studio', title: 'Studio',
  logo: { svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="#8dafff"/></svg>' },
})
```

At least one of `logo` / `dockIcon` is required. `svg` / `png` are the dark/default resource; the `light*` resource is optional. Logo and Dock are resolved independently, so a Logo-only plugin does not suppress another plugin's Dock icon. Branding does not rename the app or replace its wordmark text.

- Logos: inline complete SVG text with SVG namespace; maximum 16 KiB UTF-8 each. Static geometry, groups, gradients, defs, clipPath, mask and local `#id` references are allowed. Scripts, event handlers, embedded HTML, stylesheets, inline style, external references, DTD and processing instructions are rejected. Resources render as images, never injected SVG markup.
- Dock: inline `data:image/png;base64,...`, at most 2 MiB of URL text, valid PNG, dimensions 1–1024 per side. Encode the chosen image once and embed the data URL in the CJS file. No filesystem path or remote image URL. Requires trusted local macOS Electron; no plugin `main` needed. Preview builds or older shells may reject the capability. Other runtimes still support the logo.
- Maximum 8 branding entries/plugin, 64/window; combined serialized appearance contributions 8 MiB/plugin, 16 MiB/window. IDs/titles are nonempty strings up to 128 characters; IDs are unique within each registry/plugin.
- Unregister, disable, reload, failure and runtime switch withdraw resources. If several local windows apply a Dock icon, the newest active window update wins; closing/releasing it restores the previous window's icon or Yuri default. System appearance changes cannot overwrite an active plugin icon.
- Invalid appearance contributions or a failed Dock application fail the owning plugin and clean its contributions; unrelated plugins remain active. Diagnostics appear in plugin settings. These contracts do not grant a JS sandbox.

## Verification

- **Host theme JSON:** confirm `GET /api/config/themes` lists the theme, selecting it updates light/dark palettes across Native and DOM shells (including plugin WebViews), and removing or unselecting it restores the built-in theme cleanly.
- **DOM-shell plugin appearance:** for each supplied resource, verify automatic activation, light/dark behavior, disable restoring the fallback, re-enable restoring the resource, and hot reload removing obsolete resources. Confirm saved base theme preferences remain intact and multiple providers follow inventory priority. CSS overrides must retain their intended precedence after theme switches. Check Logo changes in the running UI; startup branding remains built-in. Dock verification requires a real trusted local macOS Electron window, including lease release and multiple-window ownership when applicable.
