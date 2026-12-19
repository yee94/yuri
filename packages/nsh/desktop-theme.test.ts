import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';
import { withBaseTextFloor } from '../ui/src/lib/theme/baseTextColors';
import { getThemeById, themes } from '../ui/src/lib/theme/themes';
import cursorDarkRaw from '../ui/src/lib/theme/themes/cursor-dark.json';
import carbonfoxLightRaw from '../ui/src/lib/theme/themes/carbonfox-light.json';
import vitesseDarkRaw from '../ui/src/lib/theme/themes/vitesse-dark-dark.json';
import type { Theme } from '../ui/src/types/theme';

const root = path.dirname(fileURLToPath(import.meta.url));
const compiledSource = ts.transpileModule(
  readFileSync(path.join(root, 'desktop-theme.ts'), 'utf8'),
  {
    fileName: path.join(root, 'desktop-theme.ts'),
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
    },
  },
).outputText;

function loadDesktopTheme(options: {
  inWindowOverlays?: boolean;
  scheme?: 'light' | 'dark';
  os?: 'macos' | 'windows';
  version?: string;
  systemScheme?: 'light' | 'dark';
  mode?: 'light' | 'dark' | 'system';
  themeIDs?: { light: string; dark: string };
  webTheme?: { light?: Theme; dark?: Theme } | null;
  desktop?: { mode(): string; scheme(): string; saveMode(next: string): Promise<void> };
}) {
  let currentScheme: 'light' | 'dark' = options.scheme ?? 'dark';
  const systemScheme: 'light' | 'dark' = options.systemScheme ?? currentScheme;
  const appliedSchemes: Array<'light' | 'dark' | 'system'> = [];
  let currentAppearance: {
    mode?: 'light' | 'dark' | 'system';
    themeIDs?: { light: string; dark: string };
    webTheme?: { light?: Theme; dark?: Theme };
  } | null =
    options.webTheme || options.mode || options.themeIDs
      ? {
          ...(options.mode ? { mode: options.mode } : {}),
          ...(options.themeIDs ? { themeIDs: options.themeIDs } : {}),
          ...(options.webTheme ? { webTheme: options.webTheme } : {}),
        }
      : null;

  const mod = { exports: {} as Record<string, any> };
  const stubs: Record<string, unknown> = {
    nsh: {
      host: { params: { inWindowOverlays: options.inWindowOverlays } },
      colorScheme: () => currentScheme,
      computed: <T,>(fn: () => T) => fn,
      platform: { os: options.os ?? 'macos', version: options.version ?? '26.5', desktop: true },
      setColorScheme: (next: 'light' | 'dark' | 'system') => {
        appliedSchemes.push(next);
        currentScheme = next === 'system' ? systemScheme : next;
      },
      token: () => '',
    },
    './glass-surface': {
      hasMacGlass: () =>
        (options.os ?? 'macos') === 'macos' &&
        !(Number.parseInt(options.version ?? '26.5', 10) < 26),
    },
    '../ui/src/lib/theme/baseTextColors': { withBaseTextFloor },
    './appearance': {
      nativeAgentPaletteTokens: () => ({}),
      nativeAppearance: { current: () => currentAppearance, desktop: () => options.desktop },
      resolveBuiltInNativeTheme: (id: string | undefined, variant: 'light' | 'dark') => {
        const theme = id ? getThemeById(id) : undefined;
        return theme && theme.metadata.variant === variant ? theme : undefined;
      },
    },
    './chrome-decorations-catalog': {
      activeChromeRim: () => undefined,
    },
  };

  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: (id: string) => {
      if (id in stubs) return stubs[id];
      throw new Error(`Unexpected require in desktop-theme.test.ts: ${id}`);
    },
  };
  vm.runInNewContext(compiledSource, sandbox, { filename: 'desktop-theme.ts' });
  return {
    api: mod.exports,
    appliedSchemes,
    getScheme: () => currentScheme,
    setScheme: (next: 'light' | 'dark') => {
      currentScheme = next;
    },
    setAppearance: (
      next: {
        mode?: 'light' | 'dark' | 'system';
        themeIDs?: { light: string; dark: string };
        webTheme?: { light?: Theme; dark?: Theme };
      } | null,
    ) => {
      currentAppearance = next;
    },
    setWebTheme: (next: { light?: Theme; dark?: Theme } | null) => {
      currentAppearance = next ? { webTheme: next } : null;
    },
  };
}

describe('desktop-theme Electron theme projection', () => {
  test('composer frost follows the window variant and ignores invalid colors', () => {
    const light = {
      ...carbonfoxLightRaw,
      colors: { ...carbonfoxLightRaw.colors, primary: { ...carbonfoxLightRaw.colors.primary, base: '#C8233B' }, chat: { composerFrost: '#589EBB', sessionUnread: '#C8233B' } },
    } as Theme;
    const dark = { ...cursorDarkRaw, colors: { ...cursorDarkRaw.colors, chat: { composerFrost: 'invalid' } } } as Theme;
    const { api, setScheme } = loadDesktopTheme({ scheme: 'light', webTheme: { light, dark } });
    expect(api.desktopGlassComposerStyle()).toMatchObject({ glassEffect: 'regular', borderWidth: 1, borderColor: 'rgba(88, 158, 187, 0.5)' });
    expect(api.mobileComposerFrostBorderStyle(24)).toEqual({ borderRadius: 24, borderWidth: 1, borderColor: 'rgba(88, 158, 187, 0.5)' });
    expect(api.desktopPalette().sessionUnread).toBe('#C8233B');
    setScheme('dark');
    expect(api.desktopGlassComposerStyle().borderWidth).toBe(0);
    expect(api.mobileComposerFrostBorderStyle(24)).toEqual({});
    expect(api.desktopPalette().sessionUnread).toBe('#2E7CF6');
  });

  test('selected services rows, tabs and toolbar controls keep the window glass material through presses', () => {
    let mode: 'light' | 'dark' = 'light';
    const { api } = loadDesktopTheme({ scheme: 'dark', desktop: {
      mode: () => mode, scheme: () => mode, saveMode: async () => {},
    } });
    for (const variant of ['light', 'dark', 'light'] as const) {
      mode = variant;
      const material = {
        glassEffect: 'regular',
        backgroundColor: 'transparent',
        glassTintColor: expect.stringMatching(variant === 'dark' ? /^rgba\(\d+, \d+, \d+, 0\.35\)$/ : /^rgba\(\d+, \d+, \d+, 0\.12\)$/),
        backdropFilter: 'blur(56px)',
      };
      for (const style of [api.desktopGlassSidebarStyle(), api.desktopGlassComposerStyle()]) {
        expect(style).toMatchObject(material);
      }
      for (const style of [api.desktopGlassPillStyle(), api.desktopGlassToolbarCapsuleStyle(), api.desktopIconButtonStyle('glass')]) {
        expect(style).toMatchObject({ glassEffect: 'clear', backgroundColor: api.desktopSmallGlassFill() });
        expect(style.glassTintColor).toBeUndefined();
      }
      const panelMaterial = { ...material, backgroundColor: variant === 'dark'
        ? api.desktopColorWithAlpha(api.desktopPalette().background, 0.6) : 'transparent' };
      for (const style of [api.desktopGlassPopoverStyle(), api.desktopGlassModalStyle(), api.desktopInspectorPanelStyle()]) {
        expect(style).toMatchObject(panelMaterial);
      }
      expect(api.desktopGlassSelectionStyle(true).glassEffect).toBe('clear');
      expect(api.desktopGlassSelectionStyle(true).glassTintColor).toBe(
        variant === 'light' ? 'rgba(232, 232, 232, 0.84)' : 'rgba(255, 255, 255, 0.12)',
      );
      if (variant === 'light') {
        expect(api.desktopGlassTaskCardStyle(true).backgroundColor).toBe(api.desktopColorWithAlpha(api.desktopPalette().sidebarInk, 0.09));
        expect(api.desktopGlassTaskCardHoverBg(true)).toBe(api.desktopColorWithAlpha(api.desktopPalette().sidebarInk, 0.11));
      }
      for (const style of [api.desktopGlassToolbarCapsuleStyle(14, { active: true }),
        api.desktopGlassToolbarCapsuleActiveStyle(), api.desktopIconButtonStyle('glass', 'md', { active: true })]) {
        expect(style.glassEffect).not.toBe('regular');
        expect(style.backgroundColor).toBe(api.desktopSmallGlassFill('active'));
      }
      expect(api.desktopSmallGlassFill('hover')).not.toBe(api.desktopSmallGlassFill());
      expect(api.desktopGlassSelectionStyle(false).glassEffect).toBeUndefined();
    }
  });
  test.each(['light', 'dark'] as const)('Windows %s in-window surfaces keep blur and stable toolbar opacity', scheme => {
    const { api } = loadDesktopTheme({ os: 'windows', scheme, inWindowOverlays: true });
    for (const [surface, alpha] of [
      [api.desktopGlassPopoverStyle(), 0.84], [api.desktopGlassToolbarCapsuleStyle(), 0.8],
      [api.desktopIconButtonStyle('glass'), 0.8], [api.desktopGlassPillStyle(), 0.82],
      [api.desktopInspectorPanelStyle(), 0.88],
    ] as const) {
      expect(surface.backdropFilter).toMatch(/blur\((24|28|32)px\)/);
      expect(surface.backgroundColor).toContain(`, ${alpha})`);
    }
    expect(api.desktopModalBackdropStyle(scheme === 'dark').backdropFilter).toBe('blur(12px)');
    expect(api.desktopGlassModalStyle()).toMatchObject({ backdropFilter: 'none', backgroundColor: expect.stringContaining(', 0.88)') });
    for (const state of [api.desktopGlassToolbarCapsuleHoverStyle(), api.desktopGlassToolbarCapsuleActiveStyle(),
      api.desktopGlassToolbarCapsuleStyle(14, { active: true }), api.desktopIconButtonHoverStyle('glass')]) {
      expect(state.backgroundColor).toMatch(/, 0\.8\)$/);
    }
  });

  test.each(['light', 'dark'] as const)('Windows %s floating surfaces stay readable without native blur', scheme => {
    const { api } = loadDesktopTheme({ os: 'windows', scheme });
    const popup = api.desktopGlassPopoverStyle();
    expect(popup.backdropFilter).toContain('blur(');
    const toolbar = api.desktopGlassToolbarCapsuleStyle();
    const hover = api.desktopGlassToolbarCapsuleHoverStyle();
    const pressed = api.desktopGlassToolbarCapsuleActiveStyle();
    expect(new Set([toolbar, hover, pressed].map(style => style.backgroundColor)).size).toBe(3);
    for (const surface of [
      popup, api.desktopGlassModalStyle(), api.desktopGlassPillStyle(), api.desktopInspectorPanelStyle(),
      toolbar, hover, pressed, api.desktopGlassToolbarCapsuleStyle(14, { active: true }),
      api.desktopIconButtonStyle('glass'), api.desktopIconButtonHoverStyle('glass'),
    ]) {
      const alpha = Number(/, ([\d.]+)\)$/.exec(surface.backgroundColor)?.[1]);
      expect(alpha).toBeGreaterThanOrEqual(0.98);
    }
  });

  test('composites a translucent Host background into an opaque workspace canvas', () => {
    const theme = cursorDarkRaw as unknown as Theme;
    const dark: Theme = {
      ...theme,
      colors: { ...theme.colors, surface: { ...theme.colors.surface, background: '#3A3A3A80' } },
    };
    const { api } = loadDesktopTheme({ webTheme: { dark } });

    expect(api.desktopStageOpaqueColor()).toBe('#2A2A2A');
  });

  test('uses Electron blue sessionUnread distinct from red assistant unreadBadge and lifts dark sidebar ink', () => {
    const { api } = loadDesktopTheme({
      scheme: 'dark',
      webTheme: {
        light: carbonfoxLightRaw as unknown as Theme,
        dark: cursorDarkRaw as unknown as Theme,
      },
    });

    const palette = api.desktopPalette();
    expect(palette.dark).toBe(true);
    expect(palette.background).toBe('#1a1a1a');
    expect(palette.sidebar).toBe('#141414');
    expect(palette.sidebarInk).toBe('#F1F1F1');
    expect(palette.sidebarMutedForeground).toBe('#A9A9A9');
    expect(palette.sessionUnread).toBe('#2E7CF6');
    expect(palette.unreadBadge).toBe('#F95252');
    expect(palette.sessionUnread).not.toBe(palette.unreadBadge);
    expect(palette.selection).toBe('rgba(255, 255, 255, 0.114)');
  });

  test('projects custom Host themes dynamically into desktopPalette and macOS sidebar vibrancy overlay', () => {
    const customDark: Theme = {
      ...(cursorDarkRaw as unknown as Theme),
      metadata: {
        ...(cursorDarkRaw.metadata as Theme['metadata']),
        id: 'nord-custom',
        name: 'Nord Custom',
        variant: 'dark',
      },
      colors: {
        ...(cursorDarkRaw.colors as Theme['colors']),
        primary: {
          ...(cursorDarkRaw.colors.primary as Theme['colors']['primary']),
          base: '#88C0D0',
          foreground: '#2E3440',
        },
        surface: {
          ...(cursorDarkRaw.colors.surface as Theme['colors']['surface']),
          background: '#2E3440',
          foreground: '#ECEFF4',
          muted: '#242933',
          mutedForeground: '#81A1C1',
        },
        status: {
          ...(cursorDarkRaw.colors.status as Theme['colors']['status']),
          info: '#5E81AC',
        },
      },
    };

    const { api, setScheme } = loadDesktopTheme({
      scheme: 'dark',
      os: 'macos',
      webTheme: {
        light: carbonfoxLightRaw as unknown as Theme,
        dark: customDark,
      },
    });

    const darkPalette = api.desktopPalette();
    expect(darkPalette.background).toBe('#2E3440');
    expect(darkPalette.sidebar).toBe('#242933');
    expect(darkPalette.primary).toBe('#88C0D0');
    expect(darkPalette.info).toBe('#5E81AC');
    expect(api.desktopSidebarSurfaceStyle()).toEqual({
      backgroundColor: 'rgba(36, 41, 51, 0.42)',
    });

    setScheme('light');
    const lightPalette = api.desktopPalette();
    expect(lightPalette.dark).toBe(false);
    expect(lightPalette.background).toBe('#FFFFFF');
    expect(lightPalette.sidebar).toBe('#F4F4F4');
    expect(api.desktopSidebarSurfaceStyle()).toEqual({
      backgroundColor: 'rgba(244, 244, 244, 0.52)',
    });
  });

  test('normalizes hex and rgba colors cleanly in desktopColorWithAlpha', () => {
    const { api } = loadDesktopTheme({ scheme: 'dark' });
    expect(api.desktopColorWithAlpha('#141414', 0.42)).toBe('rgba(20, 20, 20, 0.42)');
    expect(api.desktopColorWithAlpha('#ffffff1d', 0.6)).toBe('rgba(255, 255, 255, 0.6)');
    expect(api.desktopColorWithAlpha('rgba(10, 20, 30, 0.9)', 0.5)).toBe('rgba(10, 20, 30, 0.5)');
  });

  test('provides unified desktop button, icon button, header bar, and Liquid Glass inspector primitives', () => {
    const macDark = loadDesktopTheme({ scheme: 'dark', os: 'macos' }).api;
    const winLight = loadDesktopTheme({ scheme: 'light', os: 'windows' }).api;

    expect(macDark.desktopButtonStyle('solid', 'md')).toMatchObject({
      height: 30,
      borderRadius: 8,
      borderCurve: 'continuous',
      borderWidth: 0,
    });
    expect(macDark.desktopButtonStyle('secondary', 'sm')).toMatchObject({
      height: 28,
      borderRadius: 8,
      borderWidth: 0.5,
    });
    expect(macDark.desktopButtonStyle('ghost', 'sm')).toMatchObject({
      height: 28,
      borderWidth: 0,
      backgroundColor: 'transparent',
    });
    expect(macDark.desktopButtonStyle('destructive', 'md')).toMatchObject({
      height: 30,
      borderWidth: 0.5,
    });
    expect(macDark.desktopIconButtonStyle('solid', 'sm')).toMatchObject({
      width: 26,
      height: 26,
      borderRadius: 8,
    });
    for (const api of [macDark, winLight]) {
      const { buttonSolid, buttonSolidHover } = api.desktopPalette();
      expect(buttonSolid).toMatch(/^#[\da-f]{6}$/i);
      expect(buttonSolidHover).toMatch(/^#[\da-f]{6}$/i);
      expect(api.desktopButtonStyle('solid')).toMatchObject({ backgroundColor: buttonSolid, borderWidth: 0 });
      expect(api.desktopIconButtonStyle('solid')).toMatchObject({ backgroundColor: buttonSolid, borderWidth: 0 });
      expect(api.desktopButtonHoverStyle('solid')).toEqual({ backgroundColor: buttonSolidHover });
      expect(api.desktopIconButtonHoverStyle('solid')).toEqual({ backgroundColor: buttonSolidHover });
    }
    expect(macDark.desktopIconButtonStyle('ghost', 'md')).toMatchObject({
      width: 28,
      height: 28,
      backgroundColor: 'transparent',
    });
    expect(macDark.desktopIconButtonStyle('glass', 'md')).toMatchObject({
      width: 28,
      height: 28,
      borderRadius: 999,
      borderWidth: 0,
      glassEffect: 'clear',
    });
    expect(macDark.desktopIconButtonHoverStyle('glass')).toMatchObject({
      backgroundColor: macDark.desktopSmallGlassFill('hover'),
    });
    expect(winLight.desktopIconButtonStyle('glass', 'md')).toMatchObject({
      width: 28,
      height: 28,
      borderRadius: 999,
      borderWidth: 0.5,
    });
    expect(macDark.desktopHeaderBarStyle(44)).toMatchObject({
      height: 44,
      borderBottomWidth: 0.5,
    });
    expect(macDark.desktopInspectorPanelStyle(20)).toMatchObject({
      borderRadius: 20,
      borderCurve: 'continuous',
      glassEffect: 'regular',
      borderWidth: 0,
    });
    expect(winLight.desktopInspectorPanelStyle(20)).toMatchObject({
      borderRadius: 20,
      borderWidth: 0.5,
    });
    expect(macDark.desktopGlassSidebarStyle()).toMatchObject({
      borderRadius: 16,
      borderCurve: 'continuous',
      borderWidth: 0,
      backgroundColor: 'transparent',
      glassEffect: 'regular',
    });
    expect(macDark.desktopGlassToolbarCapsuleStyle()).toMatchObject({
      borderRadius: 999,
      borderCurve: 'continuous',
      borderWidth: 0,
      backgroundColor: macDark.desktopSmallGlassFill(),
      glassEffect: 'clear',
    });
    expect(macDark.desktopGlassComposerStyle()).toMatchObject({
      borderRadius: 24,
      borderCurve: 'continuous',
      borderWidth: 0,
      backgroundColor: 'transparent',
      glassEffect: 'regular',
    });
    expect(macDark.desktopElevatedPaneStyle()).toMatchObject({
      borderRadius: 16,
      borderCurve: 'continuous',
      borderWidth: 0,
    });
    expect(winLight.desktopGlassComposerStyle()).toMatchObject({
      borderRadius: 24,
      borderWidth: 0,
    });
    expect(macDark.DESKTOP_GEOMETRY.scheduleInspectorWidth).toBe(460);
  });

  test('does not lock desktopPalette to dark/light when fixed-mode Host webTheme repeats one variant', () => {
    const cursorDark = cursorDarkRaw as unknown as Theme;
    const carbonfoxLight = carbonfoxLightRaw as unknown as Theme;
    // Mirrors appearance-core fixed dark mode where webTheme.light === webTheme.dark === cursorDark.
    const { api, setScheme } = loadDesktopTheme({
      scheme: 'dark',
      mode: 'dark',
      themeIDs: { light: 'carbonfox-light', dark: 'cursor-dark' },
      webTheme: { light: cursorDark, dark: cursorDark },
    });

    expect(api.desktopPalette().dark).toBe(true);
    expect(api.desktopPalette().background).toBe('#1a1a1a');

    // Immediately after Cmd+/ flips colorScheme to light, palette must switch to light instead of staying dark.
    setScheme('light');
    expect(api.desktopPalette().dark).toBe(false);
    expect(api.desktopPalette().background).toBe('#FFFFFF');

    // Mirror fixed light mode where webTheme.dark === carbonfoxLight.
    const lightFixed = loadDesktopTheme({
      scheme: 'light',
      mode: 'light',
      themeIDs: { light: 'carbonfox-light', dark: 'cursor-dark' },
      webTheme: { light: carbonfoxLight, dark: carbonfoxLight },
    });
    lightFixed.setScheme('dark');
    expect(lightFixed.api.desktopPalette().dark).toBe(true);
    expect(lightFixed.api.desktopPalette().background).toBe('#1a1a1a');
  });

  test('cycles the owning window without changing the application scheme', () => {
    let mode = 'system';
    const { api, appliedSchemes } = loadDesktopTheme({ scheme: 'dark', desktop: {
      mode: () => mode, scheme: () => mode === 'system' ? 'dark' : mode,
      saveMode: async next => { mode = next; },
    } });
    expect(api.cycleDesktopTheme()).toBe('light');
    expect(api.desktopPalette().dark).toBe(false);
    expect(api.cycleDesktopTheme()).toBe('dark');
    expect(api.desktopPalette().dark).toBe(true);
    expect(api.cycleDesktopTheme()).toBe('system');
    expect(appliedSchemes).toEqual([]);
  });

  test('floors dark selectionForeground and composites translucent sidebarMutedForeground (e.g. Vitesse Dark)', () => {
    const { api, setScheme } = loadDesktopTheme({
      scheme: 'dark',
      webTheme: {
        light: carbonfoxLightRaw as unknown as Theme,
        dark: vitesseDarkRaw as unknown as Theme,
      },
    });

    const darkPalette = api.desktopPalette();
    expect(darkPalette.foreground).toBe('#DEDEDE');
    expect(darkPalette.sidebarInk).toBe('#F1F1F1');
    // Translucent #dbd7caee must not stay dimmer/warmer than floored foreground.
    expect(darkPalette.selectionForeground).toBe('#DEDEDE');
    // Translucent #c0beb99c composites over sidebar #171717 before the 70% white lift.
    expect(darkPalette.sidebarMutedForeground).toBe('#A5A4A2');

    setScheme('light');
    const lightPalette = api.desktopPalette();
    expect(lightPalette.selectionForeground).toBe(lightPalette.foreground);

    // Verify no built-in theme produces a selectionForeground dimmer than foreground in dark mode
    // or diverges from foreground in light mode.
    const toLum = (hex: string): number => {
      const m = /^#([\da-f]{6})$/i.exec(hex);
      if (!m) throw new Error(`Expected opaque 6-digit hex, got ${hex}`);
      const [r, g, b] = [0, 2, 4].map(i => Number.parseInt(m[1]!.slice(i, i + 2), 16) / 255);
      const lin = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * lin(r!) + 0.7152 * lin(g!) + 0.0722 * lin(b!);
    };
    for (const theme of themes) {
      const variant = theme.metadata.variant;
      const { api: themeApi } = loadDesktopTheme({
        scheme: variant,
        webTheme: variant === 'dark' ? { dark: theme } : { light: theme },
      });
      const pal = themeApi.desktopPalette();
      if (variant === 'light') {
        expect(pal.selectionForeground, theme.metadata.id).toBe(pal.foreground);
        expect(pal.hover, theme.metadata.id).toBe(themeApi.desktopColorWithAlpha(pal.foreground, 0.045));
        expect(pal.selection, theme.metadata.id).toBe(themeApi.desktopColorWithAlpha(pal.foreground, 0.075));
      } else {
        expect(toLum(pal.selectionForeground), theme.metadata.id).toBeGreaterThanOrEqual(
          toLum(pal.foreground) - 1e-6,
        );
      }
    }
  });
});
