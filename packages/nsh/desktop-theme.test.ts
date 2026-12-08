import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';
import { withBaseTextFloor } from '../ui/src/lib/theme/baseTextColors';
import cursorDarkRaw from '../ui/src/lib/theme/themes/cursor-dark.json';
import carbonfoxLightRaw from '../ui/src/lib/theme/themes/carbonfox-light.json';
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
  scheme?: 'light' | 'dark';
  os?: 'macos' | 'windows';
  webTheme?: { light?: Theme; dark?: Theme } | null;
}) {
  let currentScheme: 'light' | 'dark' = options.scheme ?? 'dark';
  let currentAppearance = options.webTheme ? { webTheme: options.webTheme } : null;

  const mod = { exports: {} as Record<string, any> };
  const stubs: Record<string, unknown> = {
    nsh: {
      colorScheme: () => currentScheme,
      computed: <T,>(fn: () => T) => fn,
      platform: { os: options.os ?? 'macos', desktop: true },
      setColorScheme: (next: 'light' | 'dark' | 'system') => {
        if (next === 'light' || next === 'dark') currentScheme = next;
      },
      token: () => '',
    },
    '../ui/src/lib/theme/baseTextColors': { withBaseTextFloor },
    './appearance': {
      nativeAgentPaletteTokens: () => ({}),
      nativeAppearance: { current: () => currentAppearance },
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
    setScheme: (next: 'light' | 'dark') => {
      currentScheme = next;
    },
    setWebTheme: (next: { light?: Theme; dark?: Theme } | null) => {
      currentAppearance = next ? { webTheme: next } : null;
    },
  };
}

describe('desktop-theme Electron theme projection', () => {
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
      borderWidth: 0.5,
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
    expect(macDark.desktopIconButtonStyle('ghost', 'md')).toMatchObject({
      width: 28,
      height: 28,
      backgroundColor: 'transparent',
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
    expect(macDark.DESKTOP_GEOMETRY.scheduleInspectorWidth).toBe(460);
  });
});
