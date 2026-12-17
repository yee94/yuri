import { colorScheme, host, platform, token, type ViewStyle } from 'nsh';
import { hasMacGlass } from './glass-surface';
import { withBaseTextFloor } from '../ui/src/lib/theme/baseTextColors';
import type { Theme } from '../ui/src/types/theme';
import * as appearanceModule from './appearance';
import { nativeAgentPaletteTokens, nativeAppearance } from './appearance';
import { activeChromeRim } from './chrome-decorations-catalog';

export type DesktopPalette = Readonly<{
  dark: boolean;
  background: string;
  foreground: string;
  sidebar: string;
  sidebarInk: string;
  sidebarMutedForeground: string;
  card: string;
  elevated: string;
  muted: string;
  mutedForeground: string;
  border: string;
  divider: string;
  hover: string;
  selection: string;
  selectionForeground: string;
  primary: string;
  primaryForeground: string;
  focusRing: string;
  userBubble: string;
  composerSurface: string;
  composerSurfaceHover: string;
  composerBorder: string;
  composerFrost?: string;
  workspaceSurface: string;
  workspaceRing: string;
  buttonSolid: string;
  buttonSolidHover: string;
  success: string;
  successForeground: string;
  warning: string;
  error: string;
  info: string;
  voiceActive: string;
  /** Task/session unread indicator blue (`--session-unread-fill: oklch(0.62 0.2 255)` in Electron). */
  sessionUnread: string;
  /** Numeric unread counter pill red (used for assistant unread count badge). */
  unreadBadge: string;
}>;

/** Exact Electron `--session-unread-fill: oklch(0.62 0.2 255)` converted to sRGB. */
const ELECTRON_SESSION_UNREAD_FILL = '#2E7CF6';

function parseColorRgba(color: string | undefined | null): [number, number, number, number] | null {
  if (!color || typeof color !== 'string') return null;
  const trimmed = color.trim();
  if (trimmed.startsWith('#')) {
    const raw = trimmed.slice(1);
    if (raw.length === 3 || raw.length === 4) {
      const r = parseInt(raw[0] + raw[0], 16);
      const g = parseInt(raw[1] + raw[1], 16);
      const b = parseInt(raw[2] + raw[2], 16);
      const a = raw.length === 4 ? parseInt(raw[3] + raw[3], 16) / 255 : 1;
      if ([r, g, b].some(Number.isNaN) || Number.isNaN(a)) return null;
      return [r, g, b, a];
    }
    if (raw.length === 6 || raw.length === 8) {
      const r = parseInt(raw.slice(0, 2), 16);
      const g = parseInt(raw.slice(2, 4), 16);
      const b = parseInt(raw.slice(4, 6), 16);
      const a = raw.length === 8 ? parseInt(raw.slice(6, 8), 16) / 255 : 1;
      if ([r, g, b].some(Number.isNaN) || Number.isNaN(a)) return null;
      return [r, g, b, a];
    }
    return null;
  }
  const match = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(trimmed);
  if (!match) return null;
  const r = Number(match[1]);
  const g = Number(match[2]);
  const b = Number(match[3]);
  const a = match[4] === undefined ? 1 : Number(match[4]);
  if ([r, g, b, a].some(v => !Number.isFinite(v))) return null;
  return [
    Math.max(0, Math.min(255, Math.round(r))),
    Math.max(0, Math.min(255, Math.round(g))),
    Math.max(0, Math.min(255, Math.round(b))),
    Math.max(0, Math.min(1, a)),
  ];
}

function formatRgba(r: number, g: number, b: number, a: number): string {
  const alpha = Math.max(0, Math.min(1, a));
  const rounded = Math.round(alpha * 1000) / 1000;
  return `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${rounded})`;
}

/** Normalizes 8-digit hex theme tokens (`#ffffff1d`) to CSS `rgba(...)` for consistent native rendering. */
function normalizeDesktopColor(color: string | undefined | null, fallback: string): string {
  if (!color || typeof color !== 'string' || !color.trim()) return fallback;
  const trimmed = color.trim();
  const parsed = parseColorRgba(trimmed);
  if (!parsed) return trimmed;
  const [r, g, b, a] = parsed;
  if (a < 0.999) return formatRgba(r, g, b, a);
  return trimmed;
}

/** Applies an explicit alpha to a hex or rgb(a) theme color (matching Electron `rgb(r g b / alpha)`). */
export function desktopColorWithAlpha(color: string, alpha: number): string {
  const parsed = parseColorRgba(color);
  if (!parsed) return color;
  return formatRgba(parsed[0], parsed[1], parsed[2], alpha);
}

/** Mixes two colors by `weightA` (0..1) — mirrors Electron `.dark .yuri-session-sidebar` white lift. */
function mixDesktopColor(colorA: string, colorB: string, weightA: number): string {
  const a = parseColorRgba(colorA);
  const b = parseColorRgba(colorB);
  if (!a || !b) return colorA;
  const w = Math.max(0, Math.min(1, weightA));
  const toHex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  const r = a[0] * w + b[0] * (1 - w);
  const g = a[1] * w + b[1] * (1 - w);
  const bl = a[2] * w + b[2] * (1 - w);
  return `#${toHex(r)}${toHex(g)}${toHex(bl)}`.toUpperCase();
}

/** Flattens translucent theme ink over its opaque backdrop so lifts and alpha helpers match CSS compositing. */
function compositeOverOpaque(color: string, backdrop: string): string {
  const fg = parseColorRgba(color);
  if (!fg || fg[3] >= 0.999) return color;
  const bg = parseColorRgba(backdrop);
  if (!bg) return color;
  const a = fg[3];
  const toHex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  const r = fg[0] * a + bg[0] * (1 - a);
  const g = fg[1] * a + bg[1] * (1 - a);
  const b = fg[2] * a + bg[2] * (1 - a);
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`.toUpperCase();
}

function relativeLuminance(color: string, backdrop?: string): number | null {
  const resolved = backdrop ? compositeOverOpaque(color, backdrop) : color;
  const rgba = parseColorRgba(resolved);
  if (!rgba) return null;
  const toLinear = (channel: number) => {
    const v = channel / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(rgba[0]) + 0.7152 * toLinear(rgba[1]) + 0.0722 * toLinear(rgba[2]);
}

/** Exact Electron defaults: `carbonfox-light` and `cursor-dark`. */
export const ELECTRON_LIGHT_PALETTE: DesktopPalette = Object.freeze({
  dark: false,
  background: '#FFFFFF',
  foreground: '#212121',
  sidebar: '#F4F4F4',
  sidebarInk: '#212121',
  sidebarMutedForeground: '#868585',
  card: '#F4F4F7',
  elevated: '#FFFFFF',
  muted: '#F4F4F4',
  mutedForeground: '#868585',
  border: 'rgba(0, 0, 0, 0.08)',
  divider: 'rgba(0, 0, 0, 0.055)',
  hover: 'rgba(33, 33, 33, 0.04)',
  selection: 'rgba(33, 33, 33, 0.075)',
  selectionForeground: '#212121',
  primary: '#0072C3',
  primaryForeground: '#FFFFFF',
  focusRing: 'rgba(15, 98, 254, 0.25)',
  userBubble: '#F4F4F7',
  composerSurface: '#FFFFFF',
  composerSurfaceHover: '#FFFFFF',
  composerBorder: 'rgba(0, 0, 0, 0.07)',
  workspaceSurface: '#FFFFFF',
  workspaceRing: 'rgba(0, 0, 0, 0.07)',
  buttonSolid: '#F4F4F4',
  buttonSolidHover: '#E8E8E8',
  success: '#198038',
  successForeground: '#FFFFFF',
  warning: '#F1C21B',
  error: '#DA1E28',
  info: '#0043CE',
  voiceActive: '#38CD80',
  sessionUnread: ELECTRON_SESSION_UNREAD_FILL,
  unreadBadge: '#F95252',
});

export const ELECTRON_DARK_PALETTE: DesktopPalette = Object.freeze({
  dark: true,
  background: '#1A1A1A',
  foreground: '#DEDEDE',
  sidebar: '#141414',
  sidebarInk: '#F1F1F1',
  sidebarMutedForeground: '#A9A9A9',
  card: '#202020',
  elevated: '#242424',
  muted: '#262626',
  mutedForeground: '#848484',
  border: 'rgba(255, 255, 255, 0.075)',
  divider: 'rgba(255, 255, 255, 0.055)',
  hover: 'rgba(255, 255, 255, 0.06)',
  selection: 'rgba(255, 255, 255, 0.11)',
  selectionForeground: '#FFFFFF',
  primary: '#4C9DF3',
  primaryForeground: '#191C22',
  focusRing: 'rgba(76, 157, 243, 0.6)',
  userBubble: '#242424',
  composerSurface: '#262626',
  composerSurfaceHover: '#2C2C2C',
  composerBorder: 'rgba(255, 255, 255, 0.065)',
  workspaceSurface: '#222222',
  workspaceRing: 'rgba(255, 255, 255, 0.07)',
  buttonSolid: '#2E2E2E',
  buttonSolidHover: '#383838',
  success: '#A3BE8C',
  successForeground: '#000000',
  warning: '#EBCB8B',
  error: '#BF616A',
  info: '#81A1C1',
  voiceActive: '#3BCC80',
  sessionUnread: ELECTRON_SESSION_UNREAD_FILL,
  unreadBadge: '#F95252',
});

/**
 * Projects a canonical Web/Electron `Theme` snapshot into the desktop palette,
 * matching `packages/ui/src/lib/theme/cssGenerator.ts` and `.dark .yuri-session-sidebar`.
 */
function resolveDesktopPaletteFromTheme(
  rawTheme: Theme,
  base: DesktopPalette,
): DesktopPalette {
  const theme = withBaseTextFloor(rawTheme);
  const dark = theme.metadata.variant === 'dark';
  const surface = theme.colors.surface;
  const interactive = theme.colors.interactive;
  const primary = theme.colors.primary;
  const status = theme.colors.status;
  const chat = theme.colors.chat;

  const background = normalizeDesktopColor(surface.background, base.background);
  const foreground = normalizeDesktopColor(surface.foreground, base.foreground);
  const sidebar = normalizeDesktopColor(surface.muted, base.sidebar);
  const mutedForeground = normalizeDesktopColor(surface.mutedForeground, base.mutedForeground);
  const elevated = normalizeDesktopColor(surface.elevated, base.elevated);
  const subtle = normalizeDesktopColor(surface.subtle, elevated);
  // Mirror Electron `.dark .yuri-session-sidebar`: lift ink toward white so labels
  // stay crisp over dark charcoal / macOS vibrancy while preserving custom theme hues.
  const opaqueSidebarMutedBase = compositeOverOpaque(mutedForeground, sidebar);
  const sidebarInk = dark ? mixDesktopColor(foreground, '#FFFFFF', 0.42) : foreground;
  const sidebarMutedForeground = dark
    ? mixDesktopColor(opaqueSidebarMutedBase, '#FFFFFF', 0.70)
    : opaqueSidebarMutedBase;

  const border = normalizeDesktopColor(interactive.border, base.border);
  const divider = desktopColorWithAlpha(
    foreground,
    dark ? 0.06 : 0.07,
  );
  // Mirror Electron cssGenerator & ELECTRON_LIGHT_PALETTE in light mode: neutral translucent
  // foreground tints stay harmonious across warm/cool light themes (e.g. Ayu, Cursor, Gruvbox)
  // instead of leaking raw editor hover/selection hues onto UI rows and sidebars.
  const hover = !dark
    ? desktopColorWithAlpha(foreground, 0.045)
    : normalizeDesktopColor(
        interactive.hover,
        desktopColorWithAlpha(foreground, 0.06),
      );
  const selection = !dark
    ? desktopColorWithAlpha(foreground, 0.075)
    : normalizeDesktopColor(
        interactive.selection,
        desktopColorWithAlpha(foreground, 0.11),
      );
  const rawSelectionForeground = normalizeDesktopColor(
    interactive.selectionForeground,
    dark ? '#FFFFFF' : foreground,
  );
  const fgLuminance = dark ? relativeLuminance(foreground, background) : null;
  const selectionLuminance = dark ? relativeLuminance(rawSelectionForeground, background) : null;
  // Mirror Electron cssGenerator light selection foreground and keep dark selection
  // ink at least as bright as the floored primary foreground (e.g. Vitesse Dark #dbd7caee).
  const selectionForeground = !dark
    ? foreground
    : fgLuminance !== null && selectionLuminance !== null && selectionLuminance + 1e-9 < fgLuminance
      ? foreground
      : rawSelectionForeground;
  const cardSurface =
    elevated.toLowerCase() === sidebar.toLowerCase()
      ? mixDesktopColor(background, foreground, dark ? 0.96 : 0.97)
      : elevated;
  const composerSurface =
    dark
      ? mixDesktopColor(background, foreground, 0.93)
      : background;
  const composerSurfaceHover =
    dark
      ? mixDesktopColor(background, foreground, 0.90)
      : background;
  const buttonSolid = mixDesktopColor(background, foreground, dark ? 0.90 : 0.95);
  const buttonSolidHover = mixDesktopColor(background, foreground, dark ? 0.85 : 0.90);

  const primaryColor = normalizeDesktopColor(primary.base, base.primary);

  return {
    dark,
    background,
    foreground,
    sidebar,
    sidebarInk,
    sidebarMutedForeground,
    card: cardSurface,
    elevated,
    muted: sidebar,
    mutedForeground,
    border,
    divider,
    hover,
    selection,
    selectionForeground,
    primary: primaryColor,
    primaryForeground: normalizeDesktopColor(primary.foreground, base.primaryForeground),
    focusRing: normalizeDesktopColor(interactive.focusRing, base.focusRing),
    userBubble: normalizeDesktopColor(
      chat?.userMessageBackground,
      dark ? mixDesktopColor(background, foreground, 0.94) : subtle,
    ),
    composerSurface,
    composerSurfaceHover,
    composerBorder: border,
    composerFrost: parseColorRgba(chat?.composerFrost) ? chat?.composerFrost : undefined,
    workspaceSurface: dark ? mixDesktopColor(background, foreground, 0.96) : background,
    workspaceRing: border,
    buttonSolid,
    buttonSolidHover,
    success: normalizeDesktopColor(status.success, base.success),
    successForeground: normalizeDesktopColor(status.successForeground, base.successForeground),
    warning: normalizeDesktopColor(status.warning, base.warning),
    error: normalizeDesktopColor(status.error, base.error),
    info: normalizeDesktopColor(status.info, base.info),
    voiceActive: base.voiceActive,
    sessionUnread: normalizeDesktopColor(chat?.sessionUnread, ELECTRON_SESSION_UNREAD_FILL),
    unreadBadge: base.unreadBadge,
  };
}

const desktopScheme = () => nativeAppearance.desktop?.()?.scheme() ?? colorScheme();
const palettes = new WeakMap<Theme, DesktopPalette>();
export function desktopPalette(): DesktopPalette {
  const dark = desktopScheme() === 'dark';
  const expectedVariant = dark ? 'dark' : 'light';
  const base = dark ? ELECTRON_DARK_PALETTE : ELECTRON_LIGHT_PALETTE;
  const appearance = nativeAppearance.current();
  const webTheme = appearance?.webTheme?.[expectedVariant];
  if (webTheme && webTheme.metadata?.variant === expectedVariant) {
    const cached = palettes.get(webTheme);
    if (cached) return cached;
    const palette = resolveDesktopPaletteFromTheme(webTheme, base);
    palettes.set(webTheme, palette);
    return palette;
  }
  const builtInTheme = tryResolveBuiltInNativeTheme(
    appearance?.themeIDs?.[expectedVariant],
    expectedVariant,
  );
  if (builtInTheme) {
    return resolveDesktopPaletteFromTheme(builtInTheme, base);
  }
  const hostBg = token('background');
  const hostFg = token('foreground');
  const agentTokens = nativeAgentPaletteTokens();
  const syncedInfo = agentTokens['--status-info'] || base.info;
  const syncedWarning = agentTokens['--status-warning'] || base.warning;
  // Preserve Host appearance overrides when customized, falling back to Electron's exact defaults.
  const isDefaultNshTheme =
    hostBg === '#f8f8f8' || hostBg === '#121212' || !hostBg;
  if (isDefaultNshTheme) {
    if (syncedInfo === base.info && syncedWarning === base.warning) return base;
    return {
      ...base,
      info: syncedInfo,
      warning: syncedWarning,
    };
  }
  return {
    ...base,
    background: hostBg,
    foreground: hostFg || base.foreground,
    card: token('card') || base.card,
    border: token('border') || base.border,
    info: syncedInfo,
    warning: syncedWarning,
  };
}

const isMacDesktop = () => platform?.os === 'macos';

/**
 * Strips Tailwind surface/border/radius/shadow utilities from caller-provided `popupClass`
 * so opaque classes like `bg-background`, `bg-popover`, `border-border`, or `rounded-xl`
 * never mask native macOS Liquid Glass (`glassEffect: 'regular'`).
 */
export function stripDesktopSurfaceClasses(value?: string | null): string | undefined {
  if (!value) return undefined;
  const kept = value
    .split(/\s+/)
    .filter(
      name =>
        name &&
        !/^(?:rounded|border|shadow)(?:-|$)/.test(name) &&
        !/^bg-(?:background|card|popover|muted|secondary)(?:\/|$)/.test(name),
    );
  return kept.length > 0 ? kept.join(' ') : undefined;
}

/**
 * Primary desktop stage canvas surface.
 * Keeps a single unified canvas color (`p.background`) across both the sidebar outer margin
 * and the main stage (matching Apple Notes on macOS 26, never splitting left/right backdrops).
 */
export function desktopStageSurfaceColor(): string {
  return desktopPalette().background;
}

export function desktopStageOpaqueColor(): string {
  const { background, dark } = desktopPalette();
  const base = dark ? ELECTRON_DARK_PALETTE.background : ELECTRON_LIGHT_PALETTE.background;
  return background === 'transparent' ? base : compositeOverOpaque(background, base);
}

const windowsGlassOpacity = { popover: 0.84, toolbar: 0.8, pill: 0.82, modal: 0.88, inspector: 0.88 };

function windowsGlassFill(surface: keyof typeof windowsGlassOpacity, state: 'rest' | 'hover' | 'active' = 'rest'): string {
  const p = desktopPalette();
  const stage = desktopStageOpaqueColor();
  const base = parseColorRgba(p.elevated) ? compositeOverOpaque(p.elevated, stage) : stage;
  const fill = state === 'rest' ? base : compositeOverOpaque(
    state === 'active' ? desktopGlassActiveFill() : desktopGlassHoverFill(), base,
  );
  // Older hosts draw menus in separate windows without the underlying pixels.
  return desktopColorWithAlpha(fill, host.params.inWindowOverlays === true ? windowsGlassOpacity[surface] : 0.98);
}

/**
 * The glass material shared by every desktop glass surface (sidebar parameters): `regular` glass
 * with no painted fill, tinted by the theme's `sidebar` color (dark mode: mixed 10% toward black), and a wide blur that lets the desktop colour spread. No `saturate`: it shifts the hue of what is blurred.
 */
export function desktopGlassMaterial(): Pick<ViewStyle, 'backgroundColor' | 'glassEffect' | 'glassTintColor' | 'backdropFilter'> {
  const p = desktopPalette();
  return {
    backgroundColor: 'transparent',
    glassEffect: 'regular',
    glassTintColor: p.dark
      ? desktopColorWithAlpha(mixDesktopColor(p.sidebar, '#000000', 0.9), 0.35)
      : desktopColorWithAlpha(p.sidebar, 0.12),
    backdropFilter: 'blur(56px)',
  };
}

/**
 * Small floating controls (capsules, pills, icon buttons) use `clear` glass over a denser `background` wash:
 * the wash keeps the glass rim from reading too bright at their size. Hover and press change the fill.
 */
export function desktopSmallGlassFill(state: 'rest' | 'hover' | 'active' = 'rest'): string {
  const p = desktopPalette();
  const lift = state === 'rest' ? 0 : state === 'hover' ? 0.07 : 0.12;
  return desktopColorWithAlpha(mixDesktopColor(p.background, p.foreground, 1 - lift), p.dark ? 0.8 : 0.78);
}

export function desktopSmallGlassMaterial(): Pick<ViewStyle, 'backgroundColor' | 'glassEffect'> {
  return { backgroundColor: desktopSmallGlassFill(), glassEffect: 'clear' };
}

/**
 * Large floating panels (popovers, modals, inspector) sit over text and cards, so the blur averages them into a lighter
 * grey than small controls over empty canvas get. A thin dark `background` wash in dark mode brings them back in line.
 */
export function desktopGlassPanelMaterial(): ReturnType<typeof desktopGlassMaterial> {
  const p = desktopPalette();
  return {
    ...desktopGlassMaterial(),
    ...(p.dark ? { backgroundColor: desktopColorWithAlpha(p.background, 0.6) } : {}),
  };
}

/**
 * Native macOS 26 Liquid Glass (`NSGlassEffectView`) floating popover surface,
 * with graceful frosted vibrancy fallback on older macOS and Windows.
 * The panel can span both images and text. Paint a contrast layer above the
 * glass, independent of the system tint AppKit applies behind the panel.
 */
export function desktopGlassPopoverStyle(radius = 16): ViewStyle {
  const palette = desktopPalette();
  const dark = palette.dark;
  return platform.os === 'android'
    ? { borderRadius: radius }
    : hasMacGlass()
      ? {
          borderRadius: radius,
          borderCurve: 'continuous' as const,
          borderWidth: dark ? 0 : 0.5,
          ...(!dark ? { borderColor: desktopColorWithAlpha(palette.foreground, 0.12) } : {}),
          ...desktopGlassPanelMaterial(),
          boxShadow: dark
            ? '0 18px 44px rgba(0, 0, 0, 0.36), 0 2px 10px rgba(0, 0, 0, 0.18)'
            : '0 12px 32px rgba(0, 0, 0, 0.085), 0 1px 4px rgba(0, 0, 0, 0.045)',
        }
      : {
          borderRadius: radius,
          borderWidth: 1,
          borderColor: dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.07)',
          backgroundColor: platform.os === 'windows' ? windowsGlassFill('popover')
            : dark ? 'rgba(28, 28, 32, 0.88)' : 'rgba(255, 255, 255, 0.86)',
          backdropFilter: platform.os === 'windows' ? 'blur(24px)' : 'blur(24px) saturate(1.4)',
          boxShadow: dark
            ? '0 16px 40px rgba(0, 0, 0, 0.42)'
            : '0 12px 32px rgba(0, 0, 0, 0.12)',
        };
}

/**
 * Compositor-only opacity transition for desktop Liquid Glass popovers, selects, and tooltips.
 * Never animate `transform` (`scale-*` / `translateY`) on `NSGlassEffectView`: scaling a glass
 * surface forces per-frame SwiftUI/CoreAnimation glass & shadow re-compositing (~20x heavier per frame).
 */
export const DESKTOP_GLASS_POPOVER_TRANSITION: ViewStyle = Object.freeze({
  transitionProperty: 'opacity',
  transitionDuration: '120ms',
  transitionTimingFunction: 'ease-out',
});

export const DESKTOP_GLASS_POPOVER_FADE_STYLE: ViewStyle = Object.freeze({
  opacity: 0,
});

export const DESKTOP_GLASS_POPOVER_FADE_CLASS = 'opacity-0' as const;

/**
 * Native macOS 26 Liquid Glass modal surface (Command Palette, Settings, Connections, Dialogs).
 * Slightly higher tint density than popovers so dense text remains effortlessly legible.
 */
export function desktopGlassModalStyle(radius = 20): ViewStyle {
  const palette = desktopPalette();
  const dark = palette.dark;
  return platform.os === 'android'
    ? { borderRadius: radius }
    : hasMacGlass()
      ? {
          borderRadius: radius,
          borderCurve: 'continuous' as const,
          borderWidth: dark ? 0 : 0.5,
          ...(!dark ? { borderColor: 'rgba(0, 0, 0, 0.065)' } : {}),
          ...desktopGlassPanelMaterial(),
          boxShadow: dark
            ? '0 26px 68px rgba(0, 0, 0, 0.44), 0 4px 16px rgba(0, 0, 0, 0.22)'
            : '0 20px 52px rgba(0, 0, 0, 0.11), 0 2px 8px rgba(0, 0, 0, 0.05)',
        }
      : {
          borderRadius: radius,
          borderWidth: 1,
          borderColor: dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.07)',
          backgroundColor: platform.os === 'windows' ? windowsGlassFill('modal')
            : dark ? 'rgba(24, 24, 28, 0.92)' : 'rgba(252, 252, 254, 0.94)',
          backdropFilter: platform.os === 'windows' ? 'none' : 'blur(32px) saturate(1.4)',
          boxShadow: dark
            ? '0 24px 60px rgba(0, 0, 0, 0.48)'
            : '0 20px 52px rgba(0, 0, 0, 0.16)',
        };
}

// Sample the workspace before the animated card subtree, once per modal.
export function desktopModalBackdropStyle(dark: boolean): ViewStyle {
  return {
    backgroundColor: dark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(0, 0, 0, 0.20)',
    ...(platform.os === 'windows' ? { backdropFilter: 'blur(12px)' } : {}),
  };
}

/**
 * Native macOS 26 Liquid Glass pill surface (Toasts, Floating Bot Header/Composer, Jump-to-Bottom).
 */
export function desktopGlassPillStyle(radius = 999): ViewStyle {
  const dark = desktopScheme() === 'dark';
  return platform.os === 'android'
    ? { borderRadius: radius }
    : hasMacGlass()
      ? {
          borderRadius: radius,
          borderWidth: dark ? 0 : 0.5,
          ...(!dark ? { borderColor: 'rgba(0, 0, 0, 0.055)' } : {}),
          ...desktopSmallGlassMaterial(),
          boxShadow: dark
            ? '0 10px 28px rgba(0, 0, 0, 0.30), 0 1px 4px rgba(0, 0, 0, 0.16)'
            : '0 2px 10px rgba(0, 0, 0, 0.06), 0 0.5px 2px rgba(0, 0, 0, 0.04)',
        }
      : {
          borderRadius: radius,
          borderWidth: 1,
          borderColor: dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.07)',
          backgroundColor: platform.os === 'windows' ? windowsGlassFill('pill')
            : dark ? 'rgba(30, 30, 34, 0.88)' : 'rgba(255, 255, 255, 0.74)',
          backdropFilter: platform.os === 'windows' ? 'blur(24px)' : 'blur(20px)',
          boxShadow: dark
            ? '0 8px 24px rgba(0, 0, 0, 0.34)'
            : '0 6px 20px rgba(0, 0, 0, 0.10)',
        };
}

/** Whisper-thin hairline divider color for inside glass containers (never harsh 1px wireframe grey). */
export function desktopGlassDividerColor(): string {
  return desktopScheme() === 'dark' ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.06)';
}

/** Borderless frosted inset surface for search inputs and nested pills inside glass overlays. */
export function desktopGlassInsetFill(): string {
  return desktopScheme() === 'dark' ? 'rgba(255, 255, 255, 0.065)' : 'rgba(0, 0, 0, 0.045)';
}

/** Borderless luminous selection/highlight fill inside glass lists (no boxed border around active rows). */
export function desktopGlassActiveFill(): string {
  return desktopScheme() === 'dark' ? 'rgba(255, 255, 255, 0.11)' : 'rgba(0, 0, 0, 0.075)';
}

/** Subtle hover fill inside glass lists. */
export function desktopGlassHoverFill(): string {
  return desktopScheme() === 'dark' ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.045)';
}

/** Borderless frosted keyboard shortcut pill (replaces harsh 1px boxed kbd chips). */
export function desktopGlassKbdStyle(): ViewStyle {
  const dark = desktopScheme() === 'dark';
  return {
    borderWidth: 0,
    borderRadius: 5,
    backgroundColor: dark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(0, 0, 0, 0.06)',
    alignItems: 'center',
    justifyContent: 'center',
  };
}

/**
 * Minimalist Apple macOS 26 Liquid Glass surface for desktop dashboard cards (Usage & Limits).
 * Uses native `glassEffect: 'clear'` on macOS so the real optical refractive rim replaces
 * wireframe borders, with a crisp frosted glass fallback on Windows and zero blur on Android.
 */
export function desktopGlassCardStyle(radius = 22): ViewStyle {
  const dark = desktopScheme() === 'dark';
  return platform.os === 'android'
    ? {
        borderRadius: radius,
        borderWidth: 0.5,
        borderColor: dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.07)',
        backgroundColor: dark ? '#202024' : '#FFFFFF',
      }
    : {
        borderRadius: radius,
        ...(platform.os === 'macos' ? { borderCurve: 'continuous' as const } : {}),
        borderWidth: 0.5,
        borderColor: dark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(15, 23, 42, 0.07)',
        backgroundColor: dark ? 'rgba(30, 32, 38, 0.72)' : 'rgba(255, 255, 255, 0.82)',
        backgroundImage: dark
          ? 'linear-gradient(180deg, rgba(255, 255, 255, 0.08) 0%, rgba(255, 255, 255, 0.015) 42%, rgba(0, 0, 0, 0.06) 100%)'
          : 'linear-gradient(180deg, rgba(255, 255, 255, 0.92) 0%, rgba(255, 255, 255, 0.62) 50%, rgba(255, 255, 255, 0.76) 100%)',
        boxShadow: dark
          ? '0 10px 28px rgba(0, 0, 0, 0.28)'
          : '0 8px 22px rgba(15, 23, 42, 0.055)',
      };
}

/**
 * Floating translucent capsule track for desktop Liquid Glass segmented controls.
 */
export function desktopGlassSegmentTrackStyle(radius = 999): ViewStyle {
  const dark = desktopScheme() === 'dark';
  return {
    borderRadius: radius,
    borderWidth: 0.5,
    borderColor: dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(15, 23, 42, 0.06)',
    backgroundColor: dark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(15, 23, 42, 0.045)',
    padding: 3,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  };
}

/**
 * Elevated active translucent lens pill inside a `desktopGlassSegmentTrackStyle` container.
 * Deliberately avoids nesting `NSGlassEffectView` inside glass cards so contrast stays razor-sharp.
 */
export function desktopGlassSegmentThumbStyle(radius = 999): ViewStyle {
  const dark = desktopScheme() === 'dark';
  return {
    borderRadius: radius,
    borderWidth: 0.5,
    borderColor: dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(15, 23, 42, 0.06)',
    backgroundColor: dark ? 'rgba(255, 255, 255, 0.15)' : 'rgba(255, 255, 255, 0.92)',
    ...(platform.os !== 'android'
      ? {
          boxShadow: dark
            ? '0 2px 10px rgba(0, 0, 0, 0.28)'
            : '0 2px 8px rgba(15, 23, 42, 0.08), 0 0.5px 1px rgba(15, 23, 42, 0.05)',
        }
      : {}),
  };
}

/**
 * Sidebar translucent vibrancy overlay matching Electron's `--sidebar-vibrancy-overlay`
 * (`0.42` dark / `0.52` light) derived from the active theme's `sidebar` (`surface.muted`)
 * over macOS's native `NSVisualEffectView` (`sidebar` material).
 */
export function desktopSidebarSurfaceStyle(): ViewStyle {
  const p = desktopPalette();
  if (isMacDesktop()) {
    return {
      backgroundColor: desktopColorWithAlpha(p.sidebar, p.dark ? 0.42 : 0.52),
    };
  }
  return {
    backgroundColor: p.sidebar,
  };
}

function resolveActiveChromeRim(kind: 'composerRim' | 'sidebarRim') {
  const appearance = nativeAppearance.current();
  const dark = desktopScheme() === 'dark';
  const variant = dark ? 'dark' : 'light';
  const activeTheme = appearance?.webTheme?.[variant];
  const themeId = activeTheme?.metadata?.id ?? appearance?.themeIDs?.[variant];
  const hostID = appearance?.sourceHost?.hostID;
  return activeChromeRim(hostID, themeId, kind, activeTheme);
}

/**
 * Floating inset macOS 26 Liquid Glass sidebar card (`NSGlassEffectView`),
 * with a subtle tint and contact shadow to separate it from the workspace.
 */
export function desktopGlassSidebarStyle(radius = 16): ViewStyle {
  const p = desktopPalette();
  const rim = resolveActiveChromeRim('sidebarRim');
  const frostBorder = rim
    ? {
        borderWidth: 1,
        borderColor: desktopColorWithAlpha(
          p.dark ? rim.dark : rim.light,
          p.dark ? (rim.darkBorderAlpha ?? 0.16) : (rim.lightBorderAlpha ?? 0.28),
        ),
      }
    : { borderWidth: 0 };
  if (hasMacGlass()) {
    return {
      borderRadius: radius,
      borderCurve: 'continuous' as const,
      ...frostBorder,
      ...desktopGlassMaterial(),
      // The split panel clips the light shadow 10pt from the right edge.
      boxShadow: p.dark
        ? '0 6px 22px rgba(0, 0, 0, 0.22), 0 1px 3px rgba(0, 0, 0, 0.14)'
        : '0 2px 8px rgba(0, 0, 0, 0.065), 0 1px 2px rgba(0, 0, 0, 0.055)',
    };
  }
  return {
    borderRadius: radius,
    ...frostBorder,
    backgroundColor: p.sidebar,
    ...(platform.os === 'android'
      ? {}
      : {
          boxShadow: p.dark
            ? '0 6px 20px rgba(0, 0, 0, 0.24)'
            : '0 4px 16px rgba(15, 23, 42, 0.06)',
        }),
  };
}

/**
 * Floating macOS 26 Liquid Glass toolbar capsule for header title pills,
 * grouped header actions, and collapsed titlebar controls.
 * Never paints an opaque `backgroundColor` over `NSGlassEffectView`; selected/open
 * states tint the same glass. AppKit resolves the material from the window appearance.
 */
export function desktopGlassToolbarCapsuleStyle(
  radius = 999,
  options?: { active?: boolean },
): ViewStyle {
  const p = desktopPalette();
  const active = options?.active === true;
  if (hasMacGlass()) {
    return {
      borderRadius: radius,
      borderCurve: 'continuous' as const,
      borderWidth: p.dark ? 0 : 0.5,
      ...(!p.dark ? { borderColor: desktopColorWithAlpha(p.foreground, 0.14) } : {}),
      ...desktopSmallGlassMaterial(),
      ...(active ? { backgroundColor: desktopSmallGlassFill('active') } : {}),
      boxShadow: p.dark
        ? '0 4px 16px rgba(0, 0, 0, 0.24), 0 1px 3px rgba(0, 0, 0, 0.14)'
        : active
          ? '0 2px 12px rgba(0, 0, 0, 0.08), 0 0.5px 2px rgba(0, 0, 0, 0.05)'
          : '0 2px 10px rgba(0, 0, 0, 0.055), 0 0.5px 2px rgba(0, 0, 0, 0.04)',
    };
  }
  return {
    borderRadius: radius,
    borderWidth: 0,
    backgroundColor: platform.os === 'windows' ? windowsGlassFill('toolbar', active ? 'active' : 'rest') : active
      ? desktopGlassActiveFill()
      : p.dark
        ? 'rgba(34, 34, 38, 0.86)'
        : 'rgba(255, 255, 255, 0.88)',
    backdropFilter: platform.os === 'windows' ? 'blur(24px)' : 'blur(20px)',
    ...(platform.os === 'android'
      ? {}
      : {
          boxShadow: p.dark
            ? '0 4px 14px rgba(0, 0, 0, 0.26)'
            : '0 2px 10px rgba(15, 23, 42, 0.07)',
        }),
  };
}

/** Hover style for native Liquid Glass capsules (modulates `glassTintColor` on macOS without painting flat gray). */
export function desktopGlassToolbarCapsuleHoverStyle(active = false): ViewStyle {
  if (platform.os === 'windows') return { backgroundColor: windowsGlassFill('toolbar', active ? 'active' : 'hover') };
  if (hasMacGlass()) return { backgroundColor: desktopSmallGlassFill(active ? 'active' : 'hover') };
  return { backgroundColor: active ? desktopGlassActiveFill() : desktopGlassHoverFill() };
}

/** Press/active style for native Liquid Glass capsules (keeps native `NSGlassEffectView` intact). */
export function desktopGlassToolbarCapsuleActiveStyle(): ViewStyle {
  if (platform.os === 'windows') return { backgroundColor: windowsGlassFill('toolbar', 'active'), transform: [{ scale: 0.97 }] };
  if (hasMacGlass()) {
    return {
      backgroundColor: desktopSmallGlassFill('active'),
      transform: [{ scale: 0.97 }],
    };
  }
  return { backgroundColor: desktopGlassActiveFill(), transform: [{ scale: 0.97 }] };
}

/**
 * Native macOS 26 Liquid Glass selection lens for selected rows inside glass popovers
 * and engaged controls inside glass toolbar capsules (replaces flat gray `backgroundColor` blocks).
 */
export function desktopGlassSelectionStyle(selected: boolean, radius = 10): ViewStyle {
  if (!selected) {
    return {
      borderRadius: radius,
      ...(isMacDesktop() ? { borderCurve: 'continuous' as const } : {}),
      backgroundColor: 'transparent',
    };
  }
  if (hasMacGlass()) {
    const p = desktopPalette();
    return {
      borderRadius: radius,
      borderCurve: 'continuous' as const,
      borderWidth: 0,
      backgroundColor: 'transparent',
      glassEffect: 'clear',
      glassTintColor: p.dark ? 'rgba(255, 255, 255, 0.12)' : desktopColorWithAlpha(p.buttonSolidHover, 0.84),
      backdropFilter: 'blur(18px) saturate(1.4)',
    };
  }
  return {
    borderRadius: radius,
    backgroundColor: desktopGlassActiveFill(),
  };
}

/**
 * Frost hairline border for mobile (iOS Liquid Glass / Android flat) composers when the
 * active theme sets `colors.chat.composerFrost`, leaving glass/opaque materials intact.
 */
export function mobileComposerFrostBorderStyle(radius: number): ViewStyle {
  const p = desktopPalette();
  const rim = resolveActiveChromeRim('composerRim');
  const ice = rim ? (p.dark ? rim.dark : rim.light) : p.composerFrost;
  if (!ice) return {};
  const alpha = p.dark ? (rim?.darkBorderAlpha ?? 0.34) : (rim?.lightBorderAlpha ?? 0.5);
  return {
    borderRadius: radius,
    borderWidth: 1,
    borderColor: desktopColorWithAlpha(ice, alpha),
  };
}

/**
 * Floating macOS 26 Liquid Glass composer card for active chat and new-session draft.
 */
export function desktopGlassComposerStyle(radius: number = DESKTOP_GEOMETRY.composerRadius): ViewStyle {
  const p = desktopPalette();
  const rim = resolveActiveChromeRim('composerRim');
  const ice = rim ? (p.dark ? rim.dark : rim.light) : p.composerFrost;
  if (ice) {
    const snow = mixDesktopColor(ice, p.dark ? p.foreground : p.elevated, 0.28);
    const alpha = p.dark ? (rim?.darkBorderAlpha ?? 0.34) : (rim?.lightBorderAlpha ?? 0.5);
    return {
      borderRadius: radius,
      borderWidth: 1,
      borderColor: desktopColorWithAlpha(ice, alpha),
      boxShadow: p.dark
        ? `0 -1px 12px ${desktopColorWithAlpha(snow, 0.22)}, 0 12px 34px rgba(0, 0, 0, 0.40), 0 2px 8px rgba(0, 0, 0, 0.22)`
        : `0 -1px 10px ${desktopColorWithAlpha(ice, 0.24)}, 0 6px 24px rgba(0, 0, 0, 0.065), 0 1px 3px rgba(0, 0, 0, 0.04)`,
      ...(hasMacGlass() ? {
        borderCurve: 'continuous' as const,
        ...desktopGlassMaterial(),
      } : { backgroundColor: mixDesktopColor(p.composerSurface, ice, 0.95) }),
    };
  }
  if (hasMacGlass()) {
    return {
      borderRadius: radius,
      borderCurve: 'continuous' as const,
      borderWidth: p.dark ? 0 : 0.5,
      ...(!p.dark ? { borderColor: desktopColorWithAlpha(p.foreground, 0.12) } : {}),
      ...desktopGlassMaterial(),
      boxShadow: p.dark
        ? '0 12px 36px rgba(0, 0, 0, 0.36), 0 2px 8px rgba(0, 0, 0, 0.20)'
        : '0 6px 24px rgba(0, 0, 0, 0.065), 0 1px 3px rgba(0, 0, 0, 0.04)',
    };
  }
  return {
    borderRadius: radius,
    borderWidth: 0,
    backgroundColor: p.composerSurface,
    ...(platform.os === 'android'
      ? {}
      : {
          boxShadow: p.dark
            ? '0 6px 24px rgba(0, 0, 0, 0.30), 0 1px 4px rgba(0, 0, 0, 0.16)'
            : '0 4px 20px rgba(0, 0, 0, 0.06), 0 1px 3px rgba(0, 0, 0, 0.04)',
        }),
  };
}

/**
 * Borderless elevated continuous card for content-heavy desktop panes
 * (Right Workbench, Bottom Terminal Dock) so code/PTY stay crisp without wireframe borders.
 */
export function desktopElevatedPaneStyle(radius = 16): ViewStyle {
  const p = desktopPalette();
  return {
    borderRadius: radius,
    ...(isMacDesktop() ? { borderCurve: 'continuous' as const } : {}),
    borderWidth: p.dark ? 0 : 0.5,
    ...(!p.dark ? { borderColor: 'rgba(0, 0, 0, 0.055)' } : {}),
    backgroundColor: p.dark ? p.card : p.workspaceSurface,
    ...(platform.os === 'android'
      ? {}
      : {
          boxShadow: p.dark
            ? '0 6px 24px rgba(0, 0, 0, 0.24), 0 1px 3px rgba(0, 0, 0, 0.14)'
            : '0 3px 16px rgba(0, 0, 0, 0.055), 0 0.5px 2px rgba(0, 0, 0, 0.035)',
        }),
  };
}

/**
 * Clean flat neutral pill for desktop sidebar task cards (idle vs active), matching
 * Apple Notes' subtle neutral selection row inside its bright `#F9F9F9` floating sidebar.
 */
export function desktopGlassTaskCardStyle(active: boolean, radius = 8): ViewStyle {
  const p = desktopPalette();
  const curve =
    platform.os === 'android'
      ? {}
      : platform.os === 'macos'
        ? { borderCurve: 'continuous' as const }
        : {};
  if (!active) {
    return {
      borderRadius: radius,
      ...curve,
      borderWidth: 0,
      backgroundColor: 'transparent',
    };
  }
  return {
    borderRadius: radius,
    ...curve,
    borderWidth: 0,
    backgroundColor: desktopColorWithAlpha(p.sidebarInk, !p.dark && hasMacGlass() ? 0.09 : 0.06),
  };
}

/** Subtle neutral hover fill for desktop sidebar task cards. */
export function desktopGlassTaskCardHoverBg(active: boolean): string {
  const p = desktopPalette();
  if (active) {
    return desktopColorWithAlpha(p.sidebarInk, p.dark ? 0.08 : hasMacGlass() ? 0.11 : 0.075);
  }
  return desktopColorWithAlpha(p.sidebarInk, 0.04);
}

export type DesktopButtonVariant = 'solid' | 'secondary' | 'ghost' | 'destructive';
export type DesktopButtonSize = 'sm' | 'md';

const DESKTOP_CONTROL_TRANSITION: ViewStyle = Object.freeze({
  transitionProperty: 'background-color, border-color, color, opacity, transform',
  transitionDuration: '150ms',
  transitionTimingFunction: 'ease-out',
});

/**
 * Unified native macOS 26 / NSH desktop button style grammar.
 * Primary actions follow Yuri's neutral solid standard with crisp hairline rim and specular top highlight.
 */
export function desktopButtonStyle(
  variant: DesktopButtonVariant = 'secondary',
  size: DesktopButtonSize = 'sm',
): ViewStyle {
  const p = desktopPalette();
  const dark = p.dark;
  const height = size === 'md' ? 30 : 28;
  const paddingHorizontal = size === 'md' ? 12 : 10;
  const curve =
    platform.os === 'android'
      ? {}
      : isMacDesktop()
        ? { borderCurve: 'continuous' as const }
        : {};
  const base: ViewStyle = {
    alignSelf: 'flex-start',
    height,
    paddingHorizontal,
    borderRadius: 8,
    ...curve,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    ...DESKTOP_CONTROL_TRANSITION,
  };
  if (variant === 'solid') {
    return {
      ...base,
      borderWidth: 0.5,
      borderColor: dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(15, 23, 42, 0.11)',
      backgroundColor: dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.08)',
      ...(platform.os === 'android'
        ? {}
        : {
            boxShadow: dark
              ? 'inset 0 0.5px 0 rgba(255, 255, 255, 0.18), 0 1px 2px rgba(0, 0, 0, 0.22)'
              : 'inset 0 0.5px 0 rgba(255, 255, 255, 0.85), 0 1px 2px rgba(15, 23, 42, 0.05)',
          }),
    };
  }
  if (variant === 'destructive') {
    return {
      ...base,
      borderWidth: 0.5,
      borderColor: desktopColorWithAlpha(p.error, dark ? 0.30 : 0.24),
      backgroundColor: desktopColorWithAlpha(p.error, dark ? 0.14 : 0.09),
    };
  }
  if (variant === 'ghost') {
    return {
      ...base,
      borderWidth: 0,
      backgroundColor: 'transparent',
    };
  }
  return {
    ...base,
    borderWidth: 0.5,
    borderColor: desktopGlassDividerColor(),
    backgroundColor: desktopGlassInsetFill(),
  };
}

/** Matching hover surface for `desktopButtonStyle`. */
export function desktopButtonHoverStyle(variant: DesktopButtonVariant = 'secondary'): ViewStyle {
  const p = desktopPalette();
  const dark = p.dark;
  if (variant === 'solid') {
    return {
      backgroundColor: dark ? 'rgba(255, 255, 255, 0.20)' : 'rgba(15, 23, 42, 0.13)',
      borderColor: dark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(15, 23, 42, 0.15)',
    };
  }
  if (variant === 'destructive') {
    return {
      backgroundColor: desktopColorWithAlpha(p.error, dark ? 0.22 : 0.15),
      borderColor: desktopColorWithAlpha(p.error, dark ? 0.42 : 0.32),
    };
  }
  if (variant === 'ghost') {
    return {
      backgroundColor: desktopGlassHoverFill(),
    };
  }
  return {
    backgroundColor: desktopGlassHoverFill(),
    borderColor: dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.10)',
  };
}

/** Unified press compression for desktop controls. */
export const DESKTOP_BUTTON_ACTIVE_STYLE: ViewStyle = Object.freeze({
  transform: [{ scale: 0.98 }],
});

/** Unified desktop icon button (square 8px radius for ghost/secondary/solid, or circular Liquid Glass for `glass`). */
export function desktopIconButtonStyle(
  variant: 'ghost' | 'secondary' | 'solid' | 'glass' = 'ghost',
  size: DesktopButtonSize = 'md',
  options?: { active?: boolean },
): ViewStyle {
  const p = desktopPalette();
  const dark = p.dark;
  const dim = size === 'sm' ? 26 : 28;
  const active = options?.active === true;
  if (variant === 'glass') {
    const circleBase: ViewStyle = {
      width: dim,
      height: dim,
      borderRadius: 999,
      flexShrink: 0,
      alignItems: 'center',
      justifyContent: 'center',
    };
    if (hasMacGlass()) {
      return {
        ...circleBase,
        borderWidth: dark ? 0 : 0.5,
        ...(!dark ? { borderColor: desktopColorWithAlpha(p.foreground, 0.14) } : {}),
        ...desktopSmallGlassMaterial(),
        ...(active ? { backgroundColor: desktopSmallGlassFill('active') } : {}),
        boxShadow: dark
          ? '0 2px 8px rgba(0, 0, 0, 0.24), 0 0.5px 2px rgba(0, 0, 0, 0.14)'
          : active
            ? '0 2px 10px rgba(0, 0, 0, 0.09), 0 0.5px 2px rgba(0, 0, 0, 0.05)'
            : '0 2px 8px rgba(0, 0, 0, 0.06), 0 0.5px 2px rgba(0, 0, 0, 0.04)',
      };
    }
    return {
      ...circleBase,
      ...DESKTOP_CONTROL_TRANSITION,
      borderWidth: 0.5,
      borderColor: dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.09)',
      backgroundColor: platform.os === 'windows' ? windowsGlassFill('toolbar', active ? 'active' : 'rest') : active
        ? desktopGlassActiveFill()
        : dark
          ? 'rgba(255, 255, 255, 0.08)'
          : 'rgba(255, 255, 255, 0.88)',
      ...(isMacDesktop() ? {} : { backdropFilter: platform.os === 'windows' ? 'blur(24px)' : 'blur(20px)' }),
      ...(platform.os === 'android'
        ? {}
        : {
            boxShadow: dark
              ? '0 2px 8px rgba(0, 0, 0, 0.26)'
              : '0 2px 8px rgba(15, 23, 42, 0.07)',
          }),
    };
  }
  const curve =
    platform.os === 'android'
      ? {}
      : isMacDesktop()
        ? { borderCurve: 'continuous' as const }
        : {};
  const base: ViewStyle = {
    width: dim,
    height: dim,
    borderRadius: 8,
    ...curve,
    alignItems: 'center',
    justifyContent: 'center',
    ...DESKTOP_CONTROL_TRANSITION,
  };
  if (variant === 'solid') {
    return {
      ...base,
      borderWidth: 0.5,
      borderColor: dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(15, 23, 42, 0.11)',
      backgroundColor: dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(15, 23, 42, 0.08)',
    };
  }
  if (variant === 'secondary') {
    return {
      ...base,
      borderWidth: 0.5,
      borderColor: desktopGlassDividerColor(),
      backgroundColor: desktopGlassInsetFill(),
    };
  }
  return {
    ...base,
    borderWidth: 0,
    backgroundColor: 'transparent',
  };
}

/** Matching hover surface for `desktopIconButtonStyle`. */
export function desktopIconButtonHoverStyle(
  variant: 'ghost' | 'secondary' | 'solid' | 'glass' = 'ghost',
  options?: { active?: boolean },
): ViewStyle {
  const dark = desktopScheme() === 'dark';
  const active = options?.active === true;
  if (variant === 'glass') {
    if (platform.os === 'windows') return { backgroundColor: windowsGlassFill('toolbar', active ? 'active' : 'hover') };
    if (hasMacGlass()) return { backgroundColor: desktopSmallGlassFill(active ? 'active' : 'hover') };
    return {
      backgroundColor: active ? desktopGlassActiveFill() : desktopGlassHoverFill(),
    };
  }
  if (variant === 'solid') {
    return {
      backgroundColor: dark ? 'rgba(255, 255, 255, 0.20)' : 'rgba(15, 23, 42, 0.13)',
    };
  }
  return {
    backgroundColor: desktopGlassHoverFill(),
  };
}

/**
 * Floating macOS 26 Liquid Glass inspector/drawer panel (e.g. Schedules detail & editor),
 * matching `DesktopSettingsWindow` and `DesktopAssistantsView` floating panels.
 */
export function desktopInspectorPanelStyle(radius = 20): ViewStyle {
  const palette = desktopPalette();
  const dark = palette.dark;
  return platform.os === 'android'
    ? {
        borderRadius: radius,
        borderWidth: 0.5,
        borderColor: dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.07)',
        backgroundColor: dark ? '#202024' : '#FFFFFF',
      }
    : hasMacGlass()
      ? {
          borderRadius: radius,
          borderCurve: 'continuous' as const,
          borderWidth: 0,
          ...desktopGlassPanelMaterial(),
          boxShadow: dark
            ? '0 20px 52px rgba(0, 0, 0, 0.40), 0 2px 10px rgba(0, 0, 0, 0.20)'
            : '0 16px 42px rgba(15, 23, 42, 0.12), 0 2px 8px rgba(15, 23, 42, 0.05)',
        }
      : {
          borderRadius: radius,
          borderWidth: 0.5,
          borderColor: dark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(15, 23, 42, 0.08)',
          backgroundColor: platform.os === 'windows' ? windowsGlassFill('inspector')
            : dark ? 'rgba(26, 26, 30, 0.94)' : 'rgba(252, 252, 254, 0.95)',
          backdropFilter: 'blur(28px) saturate(1.4)',
          boxShadow: dark
            ? '0 18px 44px rgba(0, 0, 0, 0.42)'
            : '0 14px 36px rgba(15, 23, 42, 0.12)',
        };
}

/** Unified 44px desktop pane header bar with hairline bottom separator. */
export function desktopHeaderBarStyle(height = 44): ViewStyle {
  return {
    height,
    paddingLeft: 18,
    paddingRight: 14,
    borderBottomWidth: 0.5,
    borderBottomColor: desktopGlassDividerColor(),
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    flexShrink: 0,
  };
}

type DesktopThemeMode = 'light' | 'dark' | 'system';

function tryResolveBuiltInNativeTheme(
  id: string | undefined,
  variant: 'light' | 'dark',
): Theme | undefined {
  try {
    const fn = (appearanceModule as {
      resolveBuiltInNativeTheme?: (
        themeId: string | undefined,
        expected: 'light' | 'dark',
      ) => Theme | undefined;
    }).resolveBuiltInNativeTheme;
    return typeof fn === 'function' ? fn(id, variant) : undefined;
  } catch {
    return undefined;
  }
}

export function cycleDesktopTheme(): DesktopThemeMode {
  const owner = nativeAppearance.desktop?.();
  const current = owner?.mode() ?? 'system';
  const next = current === 'light' ? 'dark' : current === 'dark' ? 'system' : 'light';
  if (owner) void owner.saveMode(next, () => true).catch(() => owner.error.set('Desktop appearance update failed'));
  return next;
}

export const DESKTOP_GEOMETRY = Object.freeze({
  headerHeight: 48,
  sidebarDefaultWidth: 260,
  sidebarMinWidth: 260,
  sidebarMaxWidth: 500,
  primaryChatMinWidth: 350,
  contextPanelDefaultWidth: 600,
  contextPanelMinWidth: 300,
  contextPanelMaxWidth: 1400,
  rightSidebarDefaultWidth: 256,
  rightSidebarMinWidth: 200,
  rightSidebarMaxWidth: 860,
  bottomTerminalDefaultHeight: 300,
  bottomTerminalMinHeight: 180,
  bottomTerminalMaxHeight: 640,
  chatMaxWidth: 800,
  chatLargeMaxWidth: 960,
  chatWideMaxWidth: 1024,
  chatLargeWideMaxWidth: 1152,
  composerRadius: 24,
  controlRadius: 10,
  workspaceCardRadius: 12,
  settingsCardRadius: 16,
  assistantPanelRadius: 28,
  scheduleInspectorWidth: 460,
});
