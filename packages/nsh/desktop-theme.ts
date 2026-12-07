import { colorScheme, computed, platform, setColorScheme, token, type ViewStyle } from 'nsh';
import { nativeAgentPaletteTokens } from './appearance';

export type DesktopPalette = Readonly<{
  dark: boolean;
  background: string;
  foreground: string;
  sidebar: string;
  sidebarInk: string;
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
  workspaceSurface: string;
  workspaceRing: string;
  buttonSolid: string;
  buttonSolidHover: string;
  success: string;
  warning: string;
  error: string;
  info: string;
  voiceActive: string;
  unreadBadge: string;
}>;

/** Exact Electron defaults: `carbonfox-light` and `cursor-dark`. */
export const ELECTRON_LIGHT_PALETTE: DesktopPalette = Object.freeze({
  dark: false,
  background: '#FFFFFF',
  foreground: '#212121',
  sidebar: '#F4F4F4',
  sidebarInk: '#212121',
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
  warning: '#F1C21B',
  error: '#DA1E28',
  info: '#0043CE',
  voiceActive: '#38CD80',
  unreadBadge: '#F95252',
});

export const ELECTRON_DARK_PALETTE: DesktopPalette = Object.freeze({
  dark: true,
  background: '#1A1A1A',
  foreground: '#DEDEDE',
  sidebar: '#141414',
  sidebarInk: '#EDEDED',
  card: '#202020',
  elevated: '#242424',
  muted: '#262626',
  mutedForeground: '#8A8A8A',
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
  warning: '#EBCB8B',
  error: '#BF616A',
  info: '#81A1C1',
  voiceActive: '#3BCC80',
  unreadBadge: '#F95252',
});

const memoizedDesktopPalette = computed<DesktopPalette>(() => {
  const dark = colorScheme() === 'dark';
  const base = dark ? ELECTRON_DARK_PALETTE : ELECTRON_LIGHT_PALETTE;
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
});

export function desktopPalette(): DesktopPalette {
  return memoizedDesktopPalette();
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
 * Native macOS 26 Liquid Glass (`NSGlassEffectView`) floating popover surface,
 * with graceful frosted vibrancy fallback on older macOS and Windows.
 * Deliberately omits opaque 1px wireframe borders so the native refracted rim shines.
 */
export function desktopGlassPopoverStyle(radius = 16): ViewStyle {
  const dark = colorScheme() === 'dark';
  return platform.os === 'android'
    ? { borderRadius: radius }
    : isMacDesktop()
      ? {
          borderRadius: radius,
          borderWidth: 0,
          backgroundColor: 'transparent',
          glassEffect: 'regular',
          backdropFilter: 'blur(28px) saturate(1.5)',
          boxShadow: dark
            ? '0 18px 44px rgba(0, 0, 0, 0.36), 0 2px 10px rgba(0, 0, 0, 0.18)'
            : '0 14px 36px rgba(0, 0, 0, 0.12), 0 2px 6px rgba(0, 0, 0, 0.05)',
        }
      : {
          borderRadius: radius,
          borderWidth: 1,
          borderColor: dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.07)',
          backgroundColor: dark ? 'rgba(28, 28, 32, 0.88)' : 'rgba(255, 255, 255, 0.90)',
          backdropFilter: 'blur(24px) saturate(1.4)',
          boxShadow: dark
            ? '0 16px 40px rgba(0, 0, 0, 0.42)'
            : '0 12px 32px rgba(0, 0, 0, 0.12)',
        };
}

/**
 * Native macOS 26 Liquid Glass modal surface (Command Palette, Settings, Connections, Dialogs).
 * Slightly higher tint density than popovers so dense text remains effortlessly legible.
 */
export function desktopGlassModalStyle(radius = 20): ViewStyle {
  const dark = colorScheme() === 'dark';
  return platform.os === 'android'
    ? { borderRadius: radius }
    : isMacDesktop()
      ? {
          borderRadius: radius,
          borderWidth: 0,
          backgroundColor: 'transparent',
          glassEffect: 'regular',
          backdropFilter: 'blur(36px) saturate(1.5)',
          boxShadow: dark
            ? '0 26px 68px rgba(0, 0, 0, 0.44), 0 4px 16px rgba(0, 0, 0, 0.22)'
            : '0 22px 58px rgba(0, 0, 0, 0.16), 0 3px 10px rgba(0, 0, 0, 0.06)',
        }
      : {
          borderRadius: radius,
          borderWidth: 1,
          borderColor: dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.07)',
          backgroundColor: dark ? 'rgba(24, 24, 28, 0.92)' : 'rgba(252, 252, 254, 0.94)',
          backdropFilter: 'blur(32px) saturate(1.4)',
          boxShadow: dark
            ? '0 24px 60px rgba(0, 0, 0, 0.48)'
            : '0 20px 52px rgba(0, 0, 0, 0.16)',
        };
}

/**
 * Native macOS 26 Liquid Glass pill surface (Toasts, Floating Bot Header/Composer, Jump-to-Bottom).
 */
export function desktopGlassPillStyle(radius = 999): ViewStyle {
  const dark = colorScheme() === 'dark';
  return platform.os === 'android'
    ? { borderRadius: radius }
    : isMacDesktop()
      ? {
          borderRadius: radius,
          borderWidth: 0,
          backgroundColor: 'transparent',
          glassEffect: 'regular',
          backdropFilter: 'blur(22px) saturate(1.45)',
          boxShadow: dark
            ? '0 10px 28px rgba(0, 0, 0, 0.30), 0 1px 4px rgba(0, 0, 0, 0.16)'
            : '0 8px 24px rgba(0, 0, 0, 0.10), 0 1px 4px rgba(0, 0, 0, 0.04)',
        }
      : {
          borderRadius: radius,
          borderWidth: 1,
          borderColor: dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.07)',
          backgroundColor: dark ? 'rgba(30, 30, 34, 0.88)' : 'rgba(255, 255, 255, 0.92)',
          backdropFilter: 'blur(20px)',
          boxShadow: dark
            ? '0 8px 24px rgba(0, 0, 0, 0.34)'
            : '0 6px 20px rgba(0, 0, 0, 0.10)',
        };
}

/** Whisper-thin hairline divider color for inside glass containers (never harsh 1px wireframe grey). */
export function desktopGlassDividerColor(): string {
  return colorScheme() === 'dark' ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.06)';
}

/** Borderless frosted inset surface for search inputs and nested pills inside glass overlays. */
export function desktopGlassInsetFill(): string {
  return colorScheme() === 'dark' ? 'rgba(255, 255, 255, 0.065)' : 'rgba(0, 0, 0, 0.045)';
}

/** Borderless luminous selection/highlight fill inside glass lists (no boxed border around active rows). */
export function desktopGlassActiveFill(): string {
  return colorScheme() === 'dark' ? 'rgba(255, 255, 255, 0.11)' : 'rgba(0, 0, 0, 0.075)';
}

/** Subtle hover fill inside glass lists. */
export function desktopGlassHoverFill(): string {
  return colorScheme() === 'dark' ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.045)';
}

/** Borderless frosted keyboard shortcut pill (replaces harsh 1px boxed kbd chips). */
export function desktopGlassKbdStyle(): ViewStyle {
  const dark = colorScheme() === 'dark';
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
  const dark = colorScheme() === 'dark';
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
        borderColor: dark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(15, 23, 42, 0.07)',
        backgroundColor: dark ? 'rgba(30, 32, 38, 0.64)' : 'rgba(255, 255, 255, 0.72)',
        backgroundImage: dark
          ? 'linear-gradient(180deg, rgba(255, 255, 255, 0.07) 0%, rgba(255, 255, 255, 0.015) 42%, rgba(0, 0, 0, 0.06) 100%)'
          : 'linear-gradient(180deg, rgba(255, 255, 255, 0.88) 0%, rgba(255, 255, 255, 0.54) 50%, rgba(255, 255, 255, 0.68) 100%)',
        backdropFilter: 'blur(28px) saturate(1.6)',
        boxShadow: dark
          ? '0 14px 36px rgba(0, 0, 0, 0.34), inset 0 0.5px 0 rgba(255, 255, 255, 0.14)'
          : '0 10px 28px rgba(15, 23, 42, 0.065), 0 1px 3px rgba(15, 23, 42, 0.04), inset 0 0.5px 0 rgba(255, 255, 255, 0.92)',
      };
}

/**
 * Floating translucent capsule track for desktop Liquid Glass segmented controls.
 */
export function desktopGlassSegmentTrackStyle(radius = 999): ViewStyle {
  const dark = colorScheme() === 'dark';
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
  const dark = colorScheme() === 'dark';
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
 * (`0.42` dark / `0.52` light) over macOS's native `NSVisualEffectView` (`backdrop: 'sidebar'`).
 */
export function desktopSidebarSurfaceStyle(): ViewStyle {
  const p = desktopPalette();
  if (isMacDesktop()) {
    return {
      backgroundColor: p.dark ? 'rgba(20, 20, 20, 0.42)' : 'rgba(244, 244, 244, 0.52)',
    };
  }
  return {
    backgroundColor: p.sidebar,
  };
}

/**
 * Borderless Liquid Glass surface for desktop sidebar task cards (idle vs active).
 * Deliberately avoids harsh wireframe borders and skips blur/shadows on Android.
 */
export function desktopGlassTaskCardStyle(active: boolean, radius = 12): ViewStyle {
  const dark = colorScheme() === 'dark';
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
  return platform.os === 'android'
    ? {
        borderRadius: radius,
        borderWidth: 0,
        backgroundColor: dark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(33, 33, 33, 0.075)',
      }
    : {
        borderRadius: radius,
        ...curve,
        borderWidth: 0,
        backgroundColor: dark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(255, 255, 255, 0.68)',
        backgroundImage: dark
          ? 'linear-gradient(180deg, rgba(255, 255, 255, 0.065) 0%, rgba(255, 255, 255, 0.012) 100%)'
          : 'linear-gradient(180deg, rgba(255, 255, 255, 0.88) 0%, rgba(255, 255, 255, 0.54) 100%)',
        boxShadow: dark
          ? 'inset 0 0.5px 0 rgba(255, 255, 255, 0.14), 0 2px 10px rgba(0, 0, 0, 0.18)'
          : 'inset 0 0.5px 0 rgba(255, 255, 255, 0.94), 0 2px 8px rgba(15, 23, 42, 0.065)',
      };
}

/** Subtle translucent hover fill for desktop sidebar task cards over vibrant glass. */
export function desktopGlassTaskCardHoverBg(active: boolean): string {
  const dark = colorScheme() === 'dark';
  if (active) {
    return dark ? 'rgba(255, 255, 255, 0.115)' : 'rgba(255, 255, 255, 0.78)';
  }
  return dark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.38)';
}

export function cycleDesktopTheme() {
  const current = colorScheme();
  setColorScheme(current === 'dark' ? 'light' : 'dark');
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
  chatWideMaxWidth: 1024,
  composerRadius: 24,
  controlRadius: 10,
  workspaceCardRadius: 12,
  settingsCardRadius: 16,
  assistantPanelRadius: 28,
});
