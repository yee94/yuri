import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';
import { getThemeById, themes } from '../ui/src/lib/theme/themes';
import type { SettingsPalette, SettingsPaletteTokenInput } from './settings-controls';
import type { Theme } from '../ui/src/types/theme';

const root = path.dirname(fileURLToPath(import.meta.url));

function loadResolveSettingsPalette(): (input: {
  dark: boolean;
  theme?: Theme | null;
  tokens?: SettingsPaletteTokenInput;
}) => SettingsPalette {
  const source = ts.transpileModule(readFileSync(path.join(root, 'settings-controls.tsx'), 'utf8'), {
    fileName: 'settings-controls.tsx',
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React },
  }).outputText;
  const exports: Record<string, unknown> = {};
  const stub = new Proxy({}, { get: () => () => ({}) });
  vm.runInNewContext(source, {
    exports,
    require: () => stub,
  });
  return exports.resolveSettingsPalette as ReturnType<typeof loadResolveSettingsPalette>;
}

const resolveSettingsPalette = loadResolveSettingsPalette();

function parseColorRgba(color: string): readonly [number, number, number, number] {
  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(color.trim());
  if (rgba) return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), rgba[4] == null ? 1 : Number(rgba[4])];
  const hex = color.trim().replace(/^#/, '');
  expect(hex).toMatch(/^(?:[\da-f]{6}|[\da-f]{8})$/i);
  return [
    parseInt(hex.slice(0, 2), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16),
    hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
  ];
}

function compositeRgb(fg: readonly [number, number, number, number], bg: readonly [number, number, number, number]): readonly [number, number, number, number] {
  const a = fg[3];
  return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
}

function rgbLuma([r, g, b]: readonly [number, number, number, number]): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function parseHexLuma(hex: string): number {
  expect(hex).toMatch(/^#[\da-f]{8}$/i);
  return rgbLuma(parseColorRgba(hex));
}

describe('resolveSettingsPalette', () => {
  test('keeps inline feedback legible on settings cards and the canvas', () => {
    const luminance = (color: string) => {
      const [r, g, b] = parseColorRgba(color).map(channel => {
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    for (const theme of themes) {
      const palette = resolveSettingsPalette({ dark: theme.metadata.variant === 'dark', theme });
      for (const background of [palette.canvas, palette.card]) {
        const bg = luminance(background);
        for (const [key, minimum] of [['attentionIcon', 3], ['attentionText', 4.5]] as const) {
          const fg = luminance(palette[key]);
          expect((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05), `${theme.metadata.id} ${key}`).toBeGreaterThanOrEqual(minimum);
        }
      }
    }
  });

  test('follows the active Yuri theme on the page and grouped cards', () => {
    const auraDark = getThemeById('aura-dark');
    expect(auraDark).toBeDefined();
    const palette = resolveSettingsPalette({ dark: true, theme: auraDark });
    expect(palette.canvas).toBe('#15141bff');
    expect(palette.label).toBe('#edeceeff');
    expect(palette.card).not.toBe('#1c1c1eff');
    expect(parseHexLuma(palette.card) - parseHexLuma(palette.canvas)).toBeGreaterThanOrEqual(6);

    const catppuccinDark = getThemeById('catppuccin-dark');
    expect(catppuccinDark).toBeDefined();
    const catPalette = resolveSettingsPalette({ dark: true, theme: catppuccinDark });
    expect(catPalette.canvas).toBe('#1e1e2eff');
    expect(catPalette.label).toBe('#cdd6f4ff');
  });

  test('preserves compact control colors across different themes of the same mode', () => {
    for (const [dark, ids, switchThumb, accent] of [
      [false, ['carbonfox-light', 'yuri-light'], '#FFFFFF', '#007AFF'],
      [true, ['tokyonight-dark', 'catppuccin-dark'], 'rgba(255, 255, 255, 0.18)', '#0A84FF'],
    ] as const) {
      const [first, second] = ids.map(id => resolveSettingsPalette({ dark, theme: getThemeById(id) }));
      expect(first.canvas).not.toBe(second.canvas);
      expect(first.card).not.toBe(second.card);
      expect(first).toMatchObject({ switchThumb, accent });
      expect(second).toMatchObject({
        switchThumb,
        accent,
        switchTrack: first.switchTrack,
        androidSearchFill: first.androidSearchFill,
        onlineBg: first.onlineBg,
      });
    }
  });

  test('maintains readable canvas/card separation and valid hex colors across every built-in theme', () => {
    expect(themes.length).toBeGreaterThan(20);
    for (const theme of themes) {
      const dark = theme.metadata.variant === 'dark';
      const palette = resolveSettingsPalette({ dark, theme });
      const canvasLuma = parseHexLuma(palette.canvas);
      const cardLuma = parseHexLuma(palette.card);
      const labelLuma = parseHexLuma(palette.label);
      const mutedLuma = parseHexLuma(palette.secondaryLabel);

      expect(Math.abs(cardLuma - canvasLuma), `${theme.metadata.id} canvas/card separation`).toBeGreaterThanOrEqual(5);
      expect(Math.abs(labelLuma - cardLuma), `${theme.metadata.id} label contrast`).toBeGreaterThanOrEqual(100);
      expect(Math.abs(mutedLuma - cardLuma), `${theme.metadata.id} secondary label contrast`).toBeGreaterThanOrEqual(45);
      expect(palette.canvas).toMatch(/^#[\da-f]{8}$/i);
      expect(palette.card).toMatch(/^#[\da-f]{8}$/i);

      const cardRgb = parseColorRgba(palette.card);
      const trackRgb = compositeRgb(parseColorRgba(palette.switchTrack), cardRgb);
      const thumbRgb = compositeRgb(parseColorRgba(palette.switchThumb), trackRgb);
      expect(rgbLuma(trackRgb), `${theme.metadata.id} recessed switch track`).toBeLessThanOrEqual(cardLuma - 5);
      expect(rgbLuma(thumbRgb) - rgbLuma(trackRgb), `${theme.metadata.id} raised switch thumb vs track`).toBeGreaterThanOrEqual(20);
      expect(rgbLuma(thumbRgb), `${theme.metadata.id} raised switch thumb vs card`).toBeGreaterThanOrEqual(cardLuma);
    }
  });

  test('falls back to NSH semantic tokens when no Host webTheme snapshot is loaded yet', () => {
    const light = resolveSettingsPalette({
      dark: false,
      theme: null,
      tokens: {
        background: '#f8f8f8',
        foreground: '#212121',
        card: '#f1f1f1',
        mutedForeground: '#302c2a',
      },
    });
    expect(light.canvas).toBe('#f8f8f8ff');
    expect(light.card).not.toBe(light.canvas);

    const dark = resolveSettingsPalette({
      dark: true,
      theme: null,
      tokens: {
        background: '#121212',
        foreground: '#f1ece8',
        card: '#151414',
        muted: '#1b1b1a',
        mutedForeground: '#cdc8c5',
      },
    });
    expect(dark.canvas).toBe('#121212ff');
    expect(parseHexLuma(dark.card) - parseHexLuma(dark.canvas)).toBeGreaterThanOrEqual(6);
  });

  test('keeps dark themes whose elevated surface is darker than background (e.g. cursor-dark) visibly lifted', () => {
    const cursorDark = getThemeById('cursor-dark');
    expect(cursorDark).toBeDefined();
    const palette = resolveSettingsPalette({ dark: true, theme: cursorDark });
    expect(palette.canvas).toBe('#1a1a1aff');
    expect(parseHexLuma(palette.card) - parseHexLuma(palette.canvas)).toBeGreaterThanOrEqual(8);
  });
});
