# Shared UI styles

Owning module for global CSS under `packages/ui/src/styles/`, including touch-mode adaptations in `mobile.css`.

## Mobile root tabs

`mobile/mobileTabHeaderGeometry.ts` supplies the top and side insets, title and action sizes, content clearance, and scroll motion to `MobileTabPageHeader` and NSH `OuterHeader`. Mobile Web renders a sticky row and a static spacer. NSH renders an overlay with the same initial content clearance. Scroll updates only title and action transforms and fade opacity. The active scroll container continues to own its offset, including when returning to a retained tab. Page-specific widths and spacing belong to the body below the shared header. The Projects and Bots actions use the same `MobileTabAddMenu` trigger and popup on mobile Web.

## Hidden spinner lifetime

The parked mobile root-tab underlay pauses descendant `animate-spin` animations
until it is revealed for page-back or becomes active again. Hiding it with
`visibility`/`content-visibility` alone does not stop WebKit's animation-driven
touch-region traversal. Visible secondary-page spinners remain running.

The reserved chat-history status slot also pauses its spinner while its existing
authoritative `aria-busy` is false. The slot and icon stay mounted with unchanged
geometry; an actual history load resumes the animation. Neither rule changes
scroll ownership, content mounting, native gestures or reduced-motion policy.
`hiddenSpinner.test.ts` covers pause/resume and unrelated visible controls; native
CPU and animation-progress checks are required separately.

## Control selection

Model picker sheets opt out of keyboard geometry through
`.yuri-keyboard-inset-none`, which locally resets `--yuri-keyboard-inset` to zero.
Both the overlay bottom and the descendant `.pwa-overlay-panel` max-height must
use that local value. Overriding only `bottom` still shrinks the bottom-anchored
sheet and moves its search field downward. On Capacitor iOS and Android, the
keyboard covers the list without adding padding or changing sheet geometry.

Mobile floating glass buttons keep their material shadow while focused. The global
focus shadow reset excludes `yuri-mobile-floating-action`; only `:active` supplies
pointer press feedback, without hover brightening that can stick after a touch.
Keyboard `:focus-visible` uses a separate outline without replacing the glass shadow.
Reduced-transparency shadows retain their existing fallback recipe.

`lib/theme/cssGenerator.ts` owns the global `--interactive-selection` and
`--interactive-selection-foreground` tokens. Light mode uses a neutral 7%
foreground/background mix and ordinary foreground for every selection-token
consumer, including header folder buttons, preview toggles and panel tabs.
Dark mode retains the theme's selection tokens. Controls do not add local
selection-color overrides. Raw theme selection colors used by CodeMirror and
terminal text selection remain unchanged.

## Android native IME viewport experiment

On the Android A experiment APK, `ImeSyncBridge` translates the native WebView
with system IME frames and pins a header-only bitmap at 1:1 native pixels.
There is no full-page screenshot cover. Browser-composited header alpha is resolved
against the current backdrop; the captured glass backdrop is temporarily static.
Resizing occurs only at handoff. At rest `100dvh` excludes that inset: shared shell,
chat-scroll, full-screen forms and body-portaled sheets must not subtract it
again. The Android hook keeps `--yuri-keyboard-inset`, `--yuri-kb-layout` and
`--yuri-kb-scroll-inset` at zero. Keyboard-only height/bottom CSS transitions and
composer FLIP promotion/curtains are disabled on Android; sheet motion keeps its
existing WAAPI owner. iOS and hosted browser layout are unchanged. Deliver the
native and Web assets together, not as Web-only OTA to the previous shell.

## Android native scrollbars

On `html.yuri-capacitor-app.yuri-platform-android`, `mobile.css` hides native
scrollbars on the root and descendants and resets `scrollbar-gutter` to `auto`.
The global desktop track dimensions can otherwise consume content width when
overflow appears; making the track thinner still permits layout shifts.
Both `scrollbar-width` and `::-webkit-scrollbar` are covered for older WebViews.
Overflow, touch scrolling, and existing custom overlay thumbs stay unchanged.
This is independent of `mobile-pointer`, so pointer inspection or a connected
mouse cannot bring the occupying track back. iOS and hosted/desktop browsers
retain their existing behavior. `androidScrollbar.chrome.test.ts` checks the
production CSS with classic scrollbar geometry, including chat's two-edge
gutter and horizontal scrolling; physical Android validation remains required.

## Native QR scanner backdrop

Android's bundled CameraX fallback renders behind the WebView. While
`yuri-barcode-scanner-active` is on the Capacitor root, the document and body
must be transparent, application content hidden, and scanner cancel chrome visible.
The scanner transparency selectors must outrank the important
`:root.yuri-capacitor-app` theme canvas rules; hiding content alone leaves an
opaque white/dark canvas over the camera. Removing the scan marker restores the
normal theme background without changing theme tokens. The production-CSS
Chromium regression is `apps/mobileQrScan.chrome.test.ts`; native camera startup
still requires device validation.

## Compact Settings rows

`settings.css` keeps ordinary Settings labels and values side by side, including
cards at or below 32rem. Selects, numbers, short option groups, and segmented switches
use a content-sized right column capped at `min(60cqw, 20rem)`; long labels wrap.
Only explicit `yuri-settings-split-row-stacked` editors and collections occupy a
separate full-width line. The card container query must not stack all rows.
The minimum supported mobile viewport for this layout is 350px. Compact numeric
controls shrink around adjacent units/reset actions while retaining touch targets.
Text-only selected values use ellipsis; intrinsic sizing includes their padding
so nested triggers do not clip the beginning of a value.
Compact controls stay inside the value column without a negative trailing margin.
`yuri-settings-equal-controls` on a grouped card opts related form fields into a
shared fixed value track even below 32rem, rather than sizing each row from its
content. Custom-provider name, protocol, URL and key use this track. URL request
previews use `SettingsRow.footer` to span both columns below the input, while the
input keeps its equal-width value track. The footer retains the row's card insets.
Adorned Inputs participate in the same width rules as native inputs and Selects.
Their native input still owns the material; trailing padding reserves one control
height plus a gap, and the inner action fits that 36px field at every density.
Hovering or keyboard-focusing the action highlights the field without an extra
outline/ring; disabled input/action pairs remain inactive.
Inputs, selects, numeric controls, inline value triggers, and shared `Textarea`
surfaces consume `--yuri-settings-control-background` (transparent),
and `--yuri-settings-control-interaction-background` (`--interactive-hover`).
The workspace owns material independently of row geometry: the same rules cover
row values, model-filter inputs, standalone search/toolbars, project pickers, and
scoped Settings dialogs. Hover, popup-open, pointer focus, and keyboard focus never
add a focus-specific border, outline, or ring/shadow. Hover/open/focus uses a solid
background that persists after the pointer leaves, including focus inside compound
controls. Numeric steppers and their inner inputs never add a second outline or
divider. Transparent border space preserves compact-control geometry. Disabled
fields do not gain hover/focus material; invalid controls retain one stable
semantic inset error indicator. Channel credential fields retain their left
alignment and full-width layout, not a separate bordered/filled material recipe.
Sidebar collection surfaces use `yuri-settings-sidebar` on both desktop and mobile;
the shared sidebar layout also supplies it. Within that scope, controls inherit
`--yuri-settings-control-border: var(--form-surface-border)` instead of the detail
form's transparent default. Sidebar search/filter fields and project/context
pickers retain the same faint edge at rest, hover, open, and focus. A standalone
project picker can opt into the same token via `yuri-settings-sidebar-picker`.
Only the background changes with interaction; no focus ring or outline returns.
Filled detail-form fields remain borderless by default. `Input bordered` opts a specific
field into the same faint border; `bordered={false}` explicitly hides it, even in
a sidebar. When the option is omitted, empty text inputs also receive the faint
border through `:placeholder-shown`; entering a value restores the surface default
and clearing restores the border, including while focused. The primitive supplies
an invisible placeholder when needed so this works without a user-facing hint,
React state, or a value-attribute heuristic. Explicit `true`/`false` always wins.
Only the control-local border token changes, never a focus ring or outline.
Both provider model-filter toolbars opt in explicitly.
Multi-line editors retain their height, left-aligned content, scrolling, and
resize handle. Textarea-only cards and rows have no outer padding; text and the
resize footer keep their own content insets. Label/value rows retain their usual
spacing. `Textarea` (`data-slot="textarea"`) shares the hover/focus background.
Neither wrapper nor inner content paints a focus ring,
outline, or shadow. Disabled editors do not gain hover material. Validation alone
retains a stable inset error indicator via `hasError` or `aria-invalid`, unchanged
by focus. Outside Settings the primitive's existing material is unchanged.
See `components/sections/shared/SETTINGS_DESIGN_SPEC.md` for the form contract.

Boolean `SettingsSwitch` controls use an intrinsic two-column muted track and
the existing `yuri-segmented-selected-pill` material. Equal-width Off / On
segments reserve their geometry in both states and accept the global 36px
Button touch minimum. They retain a keyboard focus indicator independently
of the borderless text/value-input recipe above.
Appearance color mode reuses this track, option, and selected-pill material with
three content-sized columns. Options keep a transparent button background on
hover and press; only the selected pill paints a segment background.
On hover-capable devices, unselected enabled options subtly shift their text
toward the foreground token on hover, without changing the background.

## Voice color calibration

`design-system.css` owns `.yuri-dictation-caret` and its trailing glow, including
geometry, gradient, keyframes and reduced-motion handling. ChatInput mounts the
trail only for a current provisional transcript and keys it by text to restart the
animation on recognition updates; entering recording alone does not animate it.

Dark `--voice-active-fill` uses fixed sRGB `#3BCC80`, independent of the theme
primary color, including the recording border, microphone and provisional-text trail.
The dark startup fallback also mirrors Cursor's neutral surfaces and blue accent.
Light mode uses sRGB `#38CD80`, targeting raw screenshot RGB `#85C688`
under the embedded `Rec2020 Gamut with sRGB Transfer` screenshot profile. These
profile-dependent raw pixel values are not display-independent CSS colors.

The transcript's selected speech-follow circle uses that same `--voice-active-fill`
as its background, with fixed-white `--voice-active-foreground` icon contrast.
Two concentric green edge halos use the player's 15% / 25% tint and 2.4s breathing
cadence; only the halo dims, never the button or white icon. Reduced motion keeps
a static glow. Its inactive state retains the shared floating glass recipe. The mobile control row
is not displayed during composer `tracking` or `snapping`; it reappears only at
`rest` when the current speech/scroll state requires it. Resting compact mode uses
the measured compact pill top and 80% width, with an 8px vertical gap and 0.625rem trailing inset; the leaf owns the
ResizeObserver measurement, not per-frame React state or transcript padding.
Native iOS keeps the native inset because its web pill is hidden.
Both navigation circles use a 1.875rem diameter (30px at the default scale)
on desktop and in both expanded and resting compact mobile states.
Icons and the inter-button gap scale with
the circle. Only this cluster opts out of the global 36px touch minimum.

The first-prompt establishing draft joins the main chat and hydrating overlay-foot contract. The idle draft keeps the in-flow Composer contract.

## Assistant unread color calibration

`--assistant-unread-fill` is fixed sRGB `#F95252` in both modes, targeting
raw screenshot RGB `#CF6A58` under the same `Rec2020 Gamut with sRGB Transfer`
profile used for voice calibration. `--assistant-unread-foreground` is opaque
white. Desktop navigation, contact lists, pinned contacts and mobile badges
share these tokens without accent-derived fills, translucency or inset shading.
The mobile dock retains its outside background ring, not inverse badge colors.
Native iOS uses the same sRGB fill through `UITabBarItem.badgeColor` and white
badge text; this native part requires a new iOS build. Screenshot-profile RGB
is not a portable CSS hex value; do not add a compensating CSS filter.

## `isMobile` vs `mobile-pointer` (do not confuse)

Yuri has **two independent mobile signals**. Layout bugs that "look fine in DevTools inspect but wrong on device" almost always come from mixing them.

| Signal | Source | What it controls |
|---|---|---|
| `useUIStore.isMobile` / React `isMobile` branches | Layout shell, Capacitor `renderMobileApp` (`setIsMobile(true)`), width-based device type | React className branches (compact queue chips, mobile composer, sheets) |
| **`html.mobile-pointer`** | `packages/ui/src/lib/device.ts` → `getDeviceInfo()` / `setRootDeviceAttributes()` | **Global CSS** in `mobile.css` gated on `:root.mobile-pointer:not(.desktop-runtime)` |

`mobile-pointer` is set when any of these is true (and the runtime is not desktop shell / VS Code / `?surface=desktop`):

- `matchMedia('(pointer: coarse)')`
- `matchMedia('(hover: none)')`
- `navigator.maxTouchPoints > 0`

Capacitor forces `deviceType = 'mobile'` (so React `isMobile` stays true on tablets), but **`mobile-pointer` still follows real pointer capability**. Desktop Electron / VS Code add `desktop-runtime` and strip `mobile-pointer`.

`useDeviceInfo()` subscribes only to device/pointer classification and breakpoint
changes. Pixel-width consumers explicitly use `useDeviceInfo({ includeScreenWidth:
true })`; the default snapshot does not expose `screenWidth`. Both groups share
one resize/media-query source, with a stable layout snapshot and no layout-subscriber
notifications for width-only changes. Root classes and device CSS properties are
written only when their values change. `getDeviceInfo()` still returns the current
pixel width for imperative callers. `lib/device.test.tsx` guards repeated resizes,
pointer transitions, runtime overrides and last-subscriber cleanup.

The desktop left sidebar writes live widths directly to its outer and content
elements; its width is not an inherited custom property that invalidates the whole
session list on every pointer move. Width persistence remains pointer-end-only.
The conversation header publishes its observed border-box height only when it
changes, without a second geometry read on width-only ResizeObserver deliveries.

### Symptom that means you hit this

- `isMobile === true` in both states.
- Spacing / button size looks **normal with DevTools inspect open**, then **abnormally large** when inspect closes (or the reverse on some emulators).
- Root cause: DevTools device mode / docking often flips `(pointer: coarse)` / `(hover: none)`, so `html` gains or loses `mobile-pointer` while React mobile branches stay on.

Quick check in the WebView console:

```js
document.documentElement.classList.contains('mobile-pointer')
matchMedia('(pointer: coarse)').matches
matchMedia('(hover: none)').matches
navigator.maxTouchPoints
```

## Global touch-target rule

Under `:root.mobile-pointer:not(.desktop-runtime)`, `mobile.css` raises generic interactive targets:

```css
button:not([role="radio"]):not([role="checkbox"]):not([role="switch"]),
.btn,
[role="button"],
[data-slot="button"] {
  min-height: 36px;
  min-width: 36px;
}
```

`[data-slot="button"]` covers shared `Button asChild` anchors so link-styled
actions keep the same 36px floor as native `<button>` siblings.

Also note nearby spacing overrides such as `.py-2` padding inflation under the same gate.
Composer textareas (`data-chat-input`) and their paint-only highlight layers
(`data-composer-highlight`) are excluded: both must retain their shared text-layout
padding, including the height handle's top inset. Overriding only the textarea moves
the caret away from the visible text and attachment chips on touch devices.

Dense UI that intentionally uses sub-36px controls **must opt out**. Tailwind `h-6` / `w-3` alone does **not** win against this min size: the button still expands, gaps look huge, and row height jumps.

### Existing opt-outs (copy this pattern)

| Surface | Selector | File |
|---|---|---|
| Tool expandable rows | `.yuri-tool-row[role="button"]` | `mobile.css` |
| Composer pending changes summary | `button.yuri-pending-changes-trigger` (28px minimum height) | `mobile.css` |
| Tool move-to-background action | `.yuri-tool-row button[data-component="session-background-move"]` (content-height, no extra row height) | `mobile.css` |
| Composer footer mobile actions | `.composer-mobile-actions button` | `mobile.css` |
| Composer send + stop controls | `button[data-composer-send="true"]` / `button[data-composer-stop="true"]` | `mobile.css` |
| Composer agent + model chips | `.composer-mobile-model-controls button` (locked to 26px so the revealed agent name stays vertically centered with the model chip) | `mobile.css` |
| Message action / footer icons | `[data-message-action-group="true"] button` | `mobile.css` |
| Composer queued-message chips | `.yuri-composer-queue button` / `[role="button"]` | `mobile.css` |
| Usage card provider logo drag handle | `button[data-usage-drag-handle="true"]` / `[data-usage-drag-handle="true"][role="button"]` | `mobile.css` |
| Usage & Limits page (heatmap cells, filter chips; controls size themselves) | `.yuri-usage button` | `mobile.css` |
| Transcript bottom / speech-follow circles | `.yuri-transcript-scroll-controls button` | `mobile.css` |
| Conversation quote chips | `[data-composer-quote-list] button` (1.25rem close control) | `mobile.css` |
| Mobile load-older hint | `button[data-chat-load-older="true"]` | `mobile.css` |
| Composer attachment thumbs | `[data-attachment-preview="true"] button` | `mobile.css` |

Typical opt-out:

```css
:root.mobile-pointer:not(.desktop-runtime)
  .your-dense-surface
  button,
:root.mobile-pointer:not(.desktop-runtime)
  .your-dense-surface
  [role="button"] {
  min-height: 0 !important;
  min-width: 0 !important;
}
```

Then let the component own the real compact size via Tailwind (`h-7 w-3`, etc.).

### When adding a new dense control cluster

1. Prefer a stable surface class or `data-*` marker on the cluster root (for example `yuri-composer-queue`).
2. Add an opt-out next to the other exceptions in `mobile.css` — do not only shrink utility classes on the button.
3. Validate with **`mobile-pointer` present** (real phone or DevTools coarse pointer). Inspect-only desktop pointer is not sufficient.
4. Do not remove the global 36px rule for ordinary primary actions; only exempt intentional dense clusters.

## Floating glass (mobile)

Shared classes (`.yuri-mobile-floating-surface`, `.yuri-mobile-glass-control`, dock, `.yuri-composer-autocomplete-surface`, etc.) use translucent fills plus `backdrop-filter` on **all** mobile shells, including Capacitor Android. Do **not** reintroduce an Android-only “opaque fill + no blur” blanket; that is a full-platform downgrade, not progressive enhancement. Composer `/` `@` `#` catalogs on web/Android mobile reuse overlay glass blur inside a body-portaled `fixed inset-0` host (`ComposerAutocompleteLayer`). CSS `bottom` is measured from the layout viewport (`window.innerHeight`), not the visual-viewport bottom — when the IME shrinks `visualViewport`, the latter parks the panel under the keyboard on small Android screens. `.yuri-composer-autocomplete-surface` drops the fill to a 22% elevated mix so the frost can read through. iOS WebKit cannot backdrop-filter the transcript from an `absolute` child of the composer card. Rows still use `.yuri-composer-autocomplete-row:active` press fill — not a persisted selected slab.

Projects and Assistant cards, glass controls, and the web bottom dock share a
paint-only directional reflection and thin inset highlight rim in both themes.
The existing container owns backdrop blur/saturation; no extra blur layer or
per-row filter is added. Reduced-transparency mode clears the reflection with
its opaque background shorthand. Projects and Assistant root-header add buttons
use the same `Button mobileGlass` material as search/back controls.
`yuri-mobile-inverse-action` only inverts fill/icon surface colors; it introduces
no separate shadow, reflection, or blur tokens and retains the shared effects.

The Schedule filter's add action uses that same `mobileGlass` / `mobileIcon` /
inverse-action recipe with an explicitly round segmented-action radius.
Its header Bot shortcut has a zero-height anchor in the existing trailing row;
the absolute capsule changes only clipping, face/background transforms and copy
opacity. After a short entrance it moves left, reveals localized text for five
seconds, then retracts right without changing header/spacer/content geometry.
The copy uses smaller, vertically centered multiline text within the same fixed
capsule height; English explicitly breaks into two complete lines without ellipsis.
The capsule's size/travel token uses the avatar's `40px * --dpt-n` geometry,
including native iOS scaling, so its clip never uses a smaller fixed-rem height.
This remains absolute inside the zero-height anchor and does not resize the header.
Width is intrinsic to those lines plus the 8px avatar gap and 12px end padding
(at the default scale), not a fixed 180px track. The moving face owns a full-width
transform wrapper with a start-aligned avatar; capsule overflow is clipped so the
translated wrapper cannot introduce horizontal page overflow.
The closed clip excludes the invisible text from hit testing. Reduced motion
uses discrete states rather than travel. Shared avatar visibility/motion gates
own live eye animation; no per-frame React state or new animation clock is added.

Legitimate glass fallbacks:

| Gate | Behavior |
|---|---|
| `@media (prefers-reduced-transparency: reduce)` | Opaque elevated fill, `backdrop-filter: none` |
| Unsupported WebView / no filter | Shared overlays, pickers and toasts use an opaque elevated fill |
| Settings detail canvas | `.yuri-mobile-settings-detail-card` stays transparent (group cards own material) |

Android System WebView should be Chromium **111+** for `color-mix()` and reliable translucency (`packages/mobile/HANDOFF.md`).

Phone conversation headers (session chat and Assistant) share `--yuri-mobile-header-fade` for the overlay/collapsing gradient (`color-mix` of `--surface-background` at 85%). Change that token when the fade strength should shift; do not restyle one surface with a local mix.

## Anchored popup glass

`yuri-mobile-overlay-surface yuri-popup-surface` reuses the global overlay blur
and saturation on every runtime. Desktop pickers/composer catalogs retain
`--yuri-overlay-translucent-fill` at 22%; anchored popups instead use
`--yuri-popup-fill` at 50% of the theme elevated surface to suppress background
text interference while retaining frost. Electron windows marked with
`data-yuri-vibrancy` use the solid theme elevated fill for every popup surface:
the sidebar behind an anchored menu must not show through as competing text.
That native material marker alone owns the override, without an additional
`desktop-runtime` device-class gate. Blur, rim and shadow are preserved.
Popup-only
`--yuri-popup-edge` and `--yuri-popup-shadow` provide a fine theme-foreground rim
and short contact elevation instead of the large overlay's 48px shadow. Light
and dark values live in `mobile.css`, not duplicated component utility strings.
Internal header/row/menu lines use `--yuri-popup-divider` (6% light / 8% dark
theme foreground) at `--yuri-popup-divider-width` (0.5px), softer than the rim.
Virtual rows paint that same hairline as an inset shadow to preserve measurement.
See `components/ui/DOCUMENTATION.md#anchored-popup-surfaces` for consumers and
boundaries. The shared fill and filter tokens enable translucency together when
the browser supports backdrop filtering and the system allows transparency.
Pickers, composer catalogs, anchored popups and their sticky headers, and both
front and stacked toasts resolve to opaque fills without blur otherwise.

Model-picker section headers and the search input (including hover) stay
transparent inside anchored popups, so the outer popup is their only material
owner. Search rings and interactive row highlights remain intact. Inline and
mobile-sheet model pickers retain their existing header/input backgrounds.

## Shared notifications

The shared notification section in `mobile.css` applies to all roots, including desktop Web, Electron, Mini Chat and VS Code. It reuses the globally available glass tokens; it must not be gated by mobile device classes or exclude `desktop-runtime`. `sonner.tsx` defaults to bottom-right; the mobile entrypoint explicitly selects top-center with safe-area spacing. VS Code uses the shared default. All toasts — including custom/unstyled undo toasts (`data-styled=false`) — use the shared glass fill, blur and saturation, with elevation through `--yuri-toast-shadow`, which `sonner.tsx` pins inline. Do not gate the fill or `backdrop-filter` on `[data-styled="true"]`. WebKit will not backdrop-filter through a transformed ancestor or a transformed element, so centered toasters use `left` / negative margin instead of Sonner's `translateX(-50%)`, and a mounted front toast rests at `transform: none`. Swipe and removal keep Sonner's transforms. Collapsed rear cards keep the glass fill and a shorter contact shadow; Sonner's native 5% scale / `0.5rem` offset separates the stack.

Width is capped at 320px with at least 16px viewport gutters; styled notifications use a 48px minimum height, 14px title and 12px description on desktop and mobile. Status glyphs consistently use the existing Lucide sprite mappings: Circle X (error), Circle Check (success), Triangle Alert (warning), Info and Loader Circle. They use `Icon`'s medium stroke, no filled background, and a shared 18px size. Loading uses the same family instead of Sonner's default spinner and respects reduced motion. Each notification type explicitly supplies its semantic status color through `--yuri-toast-status-color`; error, warning, success and info remain distinct.

The front glass fill mixes the shared glass token at 70% strength (preserving its alpha), with a translucent directional highlight, fine inset edges and short two-level elevation; no additional icon badge is painted. This material also applies to custom toasts. Text actions use ordinary foreground on a transparent resting background, with neutral hover/press states and the 36px touch floor; they are not accent-colored links. The shared notification CSS owns these background states for both action and cancel buttons, while cancel text remains muted. Session undo actions use the shared `Button` ghost variant. Padding, gap and radius flow through toast-specific CSS variables so important utility classes cannot restore desktop spacing. Titles and descriptions each occupy one ellipsized line, with 22px/20px line heights, a 4px content gap and 10px vertical padding; there is no nested text scroller. Error/warning Copy actions retain the complete original text. The undo countdown is an SVG inside `Button`; `index.css` excludes `.yuri-undo-countdown-svg` from the button SVG `translateZ(0)` workaround and locks the ring to `--yuri-undo-countdown-size`. `.session-mutation-undo-action` opts out of the 36px touch floor. Reduced-transparency mode uses the opaque elevated surface for every toast, not only styled ones.

Shared notifications default to 3500ms; the `toast.ts` wrapper gives errors and warnings 5000ms and preserves copying their complete text. Explicit caller durations still win, including loading/update notices and undo windows. Sonner owns timeout pausing during interaction and swipe dismissal.

## macOS sidebar and embedded browser

`index.css` uses an opaque `--sidebar` fill while a native Electron browser is
visible: compositing a `<webview>` alongside the translucent vibrancy surface
can cause sidebar flicker and ghosting. `ContextPanel` derives
`data-native-browser-visible` from its open state, active browser tab, and native
browser implementation. The single MainLayout-owned ContextPanel mirrors that
boolean to `html[data-yuri-native-browser-visible]` in a layout effect, changing
the root only on visibility transitions and removing it on cleanup. CSS uses
the explicit root marker, never `html:has(descendant)`: that selector caused
each controlled input edit to invalidate the entire retained DOM (21k elements
in the typing regression fixture). Closing the panel, switching away from the
browser tab, or unmounting it restores the usual vibrancy background. Retained hidden browser
tabs and Relay iframe browsers do not activate this fallback. The rule is gated
by `data-yuri-vibrancy`, so other runtimes keep their existing appearance.

`desktopTyping.chrome.test.ts` compiles production CSS and replays controlled
textarea edits in Chromium, asserting bounded style invalidation and preserved
opaque/translucent sidebar transitions. Mounted ContextPanel coverage checks
browser-to-file switching, closing, and unmount cleanup.

## Layout chrome dividers

Desktop shell edges (left/right sidebars, header/content split, context panel) use one token pair in `design-system.css`:

| Token / class | Role |
|---|---|
| `--layout-chrome-divider-width` | Hairline width (`0.5px`) |
| `--layout-chrome-divider` | `color-mix` of `--border` at 30% |
| `.yuri-layout-divider-{t,r,b,l}` | Side-specific border using those tokens |

Do not reintroduce ad-hoc `border-border/40` / `border-border/50` on layout chrome; change the tokens when the whole family should shift.

## Segmented selected pill

Shared class `.yuri-segmented-selected-pill` in `design-system.css` owns light/dark chrome for selected segments on muted tracks (scheduled Tasks/History, filter chips, `SortableTabsStrip` active-pill). Do not reintroduce `bg-[var(--surface-elevated)] shadow-sm dark:shadow-none` for that pattern — dark themes often collapse elevated into muted, so selection tokens carry contrast.

Mobile phone tracks also share:

| Class | Role |
|---|---|
| `.yuri-mobile-segmented-track` | Outer floating track — shared CSS vars for pad `0.25rem`, gap `0.25rem`, item height `2.5rem` |
| `.yuri-mobile-segmented-group` | Flex group of items (filters) that shares track gap |
| `.yuri-mobile-segmented-item` | Hit target — fixed item height, concentric radius, centered label, press scale |
| `.yuri-mobile-segmented-action` | Trailing control (create +) sized to the same item height / radius |
| `.yuri-segmented-selected-pill` | Selected fill + soft shadow (no border ring) |

Radius family (one source of truth):

- `--yuri-mobile-segmented-track-radius` → `var(--yuri-mobile-surface-radius)`
- `--yuri-mobile-segmented-item-radius` → `track-radius − pad` (concentric inner corners)

Do not hardcode `rounded-[var(--yuri-mobile-inset-radius)]` on segmented pills in TSX; let the track CSS vars own both outer and inner radii.

Track total height may differ when a trailing action is present; pad/gap/item height stay identical so selected pills center the same way.

## Composer clip shells vs the overflow-hidden rewrite

Under `mobile-pointer`, `mobile.css` rewrites generic `.overflow-hidden` to `overflow-y: auto` so ordinary page columns can pan. Composer clip shells are not page columns:

| Surface | Why it must stay `overflow: hidden` |
|---|---|
| `[data-composer-content="true"] .overflow-hidden` | Input column clipper |
| `[data-composer-input-shell="true"]` and its `.overflow-hidden` child | Highlight overlay + textarea host |
| `[data-attachment-preview="true"]` | 40px image chip above the composer; must not become a scrollport |
| `[data-message-image-slot="true"]` | Square photo in a user/assistant bubble; must clip to `rounded-lg` |
| `[data-user-message-bubble="true"]` | Mobile-only radius clip; desktop inline actions use `translate-x-5` and must not be clipped |
| `[data-user-message-clamp="true"]` | Truncated long user text wrapper; hides sibling file thumbs so they cannot sit under the clamp |
| `[data-user-message-collapse="true"]` | `line-clamp-10` box with a 10-line max-height so WebKit cannot grow past the clamp |
| `[data-agent-avatar]` / `[data-assistant-working-avatar] .overflow-hidden` / `.yuri-mobile-assistant-avatar .overflow-hidden` | Assistant/agent faces stay clippers; the generic rewrite painted a scrollbar thumb on the 40px circle |

Transcript code/result cards use `overflow-clip`. The compatibility opt-out targets only `[data-component="markdown-code"].overflow-hidden` and `[data-component="generated-json-result"].overflow-hidden`, with both axes set to `clip`. Descendant scroll surfaces retain their own overflow contract. `[data-md-code-body]` uses `overflow-y: hidden`; its wrap-state utility owns X (`auto` for unwrapped code, `hidden` for wrapped code). Legacy `[data-markdown="code-block-body"]` retains `auto/hidden`, and table scroll surfaces remain independent. Markdown loading overlays and the bounded subagent-notification preview also use `overflow-clip`.

The iOS Safari CSS/gesture evidence and its application-level limits are recorded in [ios-overflow-validation.md](./ios-overflow-validation.md).

If those become scrollports, a short mention shows **two** scrollbars (parent + textarea) instead of growing the card. The expanded `.yuri-mobile-composer-surface` uses `min-height: min-content`. Its motion viewport and reveal keep popup overflow available. New in-transcript clip shells should prefer Tailwind `overflow-clip` (see LatticeOrb / ProgressiveGroup / decorate code cards) so they never match the rewrite.

The main chat and hydrating branches attach `.yuri-chat-composer-swap-scope` and an overlay Composer foot only while React `isMobile` is true. Draft, empty, history-error, desktop, and disabled surfaces keep the in-flow expanded Composer. In-flow feet pin `--yuri-mobile-composer-swap: 0` and hide `.yuri-mobile-composer-compact-layer`, because opening a new chat from a session reuses ChatContainer's root node and can leak the session's inline compact swap onto the draft page — the pill then paints "Tap to type" with `pointer-events: none` and the real textarea is gone. Native iOS in-flow feet add `padding-bottom: calc(var(--yuri-native-composer-height) - 8px)` so project / branch stay above the pill (overlay pages already reserve that hole via absolute docking). The hook also `clearComposerSwap`s the previous scope when it unmounts or detaches. The Hook publishes `--yuri-mobile-composer-swap` (and `--yuri-native-composer-dock`) on the overlay foot — not the scope, so tracking frames do not restyle the transcript — plus phase and rest attributes on the scope; the snap transition is declared on both. Follow is relative to scroll travel (80px = full range) from any resting distance; release commits in the last deliberate travel direction, else at the 0.5 midpoint; a fling frame snaps over 240ms. A brief post-compact settle suppresses return-follow for momentum only; it is not a permanent latch, and snaps are interruptible so repeat cycles keep working. The complete card and queue / changes / todos descend as one expanded layer while an independent 80% glass preview rises from below; the real textarea remains in the expanded layer. Layers are staggered so progress 0.5 never paints both at once. The root `--yuri-chat-foot-inset` resolves `var(--yuri-mobile-composer-occupancy, calc(8rem + safe-area))`: ChatInput measures the web Composer form (card + Changes / TODO / queue) and publishes the occupancy only when its height changes, so the transcript reserves exactly that chrome; motion still uses only transforms and opacity and never changes the inset. Capacitor iOS primary chat can replace the web textarea/pill with `YuriComposer` (process-owned: conceal immediately on leave, teardown after the remount window, do not rebuild across phone-page remounts); `:root.yuri-native-ios-composer` hides those layers and legacy web scroll-to-bottom controls, but keeps the primary `TranscriptScrollControls` row visible. It keeps swap tracking for fade-only motion and retargets `--yuri-chat-foot-inset` at collapsed `--yuri-native-composer-height` plus `--yuri-native-composer-accessory` without writing `--yuri-chat-foot-inset` from JS. **Both foot-inset declarations live on the root and differ only by `.yuri-native-ios-composer`.** The web default used to be scope-qualified (`:root.mobile-pointer:not(.desktop-runtime) .yuri-chat-composer-swap-scope`, 0-4-0) while the native override is a plain root-class selector (0-3-0), so the default out-specified it and native iOS silently kept the 8rem web reservation — the transcript reserved less than the pill plus its queued-message accessory actually occupied, and the newest message sat under the queue card. A root declaration also means no consumer resolves an undefined inset when React `isMobile` disagrees with `mobile-pointer`. `mobileComposerOverflow.test.ts` resolves the property through `getComputedStyle` on both class shapes rather than asserting selector text, so a re-qualified selector fails on the value it produces. Changes / TODO / queue stay absolutely docked to the overlay just above the pill (8px settle toward the pill) and fade with `--yuri-native-composer-dock` (distance from the live edge; default hidden until published; approaching stays hidden until the true bottom). The queue card hides `data-yuri-queue-composer-overlap` and uses matching vertical padding because the native pill no longer covers that tail. Swap rest is not the fade source: toward-bottom travel can expand the composer hundreds of px from the bottom, and those rows have no background veil. The primary bottom/follow row stays above the overlay inset, aligns to `.chat-input-column`, and is excluded from published occupancy; primary ChatInput does not request a duplicate native or compact scroll control. Native height is the collapsed pill occupancy (not the keyboard-raised frame) so CSS must not add safe-area again. Keyboard hide still clears leftover `--yuri-kb-layout` / `yuri-keyboard-open` even while composer FLIP is skipped. A tap on the compact preview restores expansion and focuses the textarea. The compact layer reuses the mobile glass control recipe (`--yuri-mobile-glass-fill`, `--yuri-mobile-glass-shadow` with its top inset highlight, and glass blur/saturate) shared with the bottom Tab dock and settings search field. Focus, dictation, and native keyboard pin expansion; reduced motion makes snapping immediate, and reduced transparency keeps an opaque elevated fill while preserving the glass shadow.

## Design pt (`--dpt`)

The compact composer preview uses 14dpt text and native horizontal scrolling.
Touch panning reads the draft without expanding the composer; a tap still expands
and focuses it. During dictation it follows the latest text until the reader touches
the preview, and resumes following when the reader scrolls back to the end.

`--dpt` is `1px` everywhere except Capacitor native shells, where
`packages/ui/src/lib/designPtScale.ts` overwrites it.

- iOS: `(10/9) × 1.05 ≈ 1.1667`.
- Android: physical `xdpi/ydpi` so `1dpt ≈ 1/163in`, then × `1.029/0.9`
  and cap at `1.029`. Typical math already sits at ~0.9, so a cap-only
  change stays 0.9; the multiply is what actually moves those phones.
  Both platforms are 5% larger than the previous iOS `10/9` and Android
  `0.98` scales, including Android values below the cap. Desktop, VS Code
  and hosted mobile keep their existing scale; native iOS controls are separate.

Cache key `yuri.designPtScale.v9` drops v8 (`0.98` cap). Missing or invalid
Android cache values use the new cap until native calibration completes;
valid calibrated values still restore unchanged. iOS always restores its
current fixed scale. User font-size and density settings remain unchanged.

`scripts/postcss-dpt-font-size.mjs` rewrites compiled `font-size`,
`line-height`, and `--text-*` px/rem values to `calc(N * var(--dpt))`.
It does not touch `1px` hairlines, media queries, safe-area, or keyboard
insets. Bare rem geometry and Tailwind spacing utilities ride
`--padding-scale = --user-padding-scale × --dpt-n`; fixed px geometry and
geometry custom properties do not automatically scale. This is not page zoom.

Tailwind `text-xs` … `text-9xl` are owned in `@theme inline`
(`design-system.css`) as `calc(N * var(--dpt))`, same pattern as the
spacing scale and `--padding-scale`. Arbitrary `text-[13px]` still
depends on the PostCSS `font-size` rewrite.

The composer highlight overlay (`[data-composer-highlight="true"]`) must
use the same `calc(16 * var(--dpt))` as the textarea. Attachment chips
turn the overlay on (textarea becomes `text-transparent`); a fixed-px
overlay against a `--dpt`-scaled field looks like the font suddenly grew
and puts the caret in the wrong place.

## File preview edge-to-edge

Sheet surfaces reserve bottom safe padding by default (`MobileWindowMotionRecipe` + Capacitor `.pwa-overlay-panel`). File and plugin previews paint to the physical bottom without a child negative margin (overflow-hidden body clips it into a light band).

| Marker | Owner | Effect |
|---|---|---|
| `data-mobile-edge-to-edge-preview="true"` | Mobile file detail (all file types and source), inline plugin preview/preparation, standalone plugin panels | Active non-inert sheet zeros bottom padding and hides `body::after` |
| `data-mobile-html-preview="true"` | `MobileFilesSurface` sheet HTML viewer (preview mode only) | Active non-inert `[data-yuri-motion-id]:has(...)` zeros `padding-bottom` |
| `data-mobile-html-fullscreen="true"` | Fullscreen HTML preview portal | Hides home-indicator `body::after` via `:has` |

`body::after` opacity uses structural `:has` with the active non-inert overlay and preview markers — not a root class toggle — so closing or covering a preview restores the default automatically. File detail remains edge-to-edge when switching to source. Other sheets retain their default safe padding.

## Related owners

- Detection / root classes: `packages/ui/src/lib/device.ts`
- Design pt scale: `packages/ui/src/lib/designPtScale.ts`
- Touch CSS: `packages/ui/src/styles/mobile.css`
- Design-system components: `packages/ui/src/styles/design-system.css` (`.yuri-segmented-selected-pill`)
- Queued message chip layout: `packages/ui/src/components/chat/QueuedMessageChips.tsx` (root class `yuri-composer-queue`)
- Mobile shell early `isMobile`: `packages/ui/src/apps/renderMobileApp.tsx`
- HTML preview markers / sheet overscroll: `packages/ui/src/apps/MobileFilesSurface.tsx`, `packages/ui/src/components/ui/iframeSheetOverscroll.ts`
