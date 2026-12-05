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

function parseHexLuma(hex: string): number {
  expect(hex).toMatch(/^#[\da-f]{8}$/i);
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

describe('resolveSettingsPalette', () => {
  test('follows the active Yuri theme canvas, primary accent, and status tokens instead of hardcoded iOS neutrals', () => {
    const auraDark = getThemeById('aura-dark');
    expect(auraDark).toBeDefined();
    const palette = resolveSettingsPalette({ dark: true, theme: auraDark });
    expect(palette.canvas).toBe('#15141bff');
    expect(palette.accent).toBe('#a277ffff');
    expect(palette.onlineDot).toBe('#61ffcaff');
    expect(palette.label).toBe('#edeceeff');
    expect(palette.card).not.toBe('#1c1c1eff');
    expect(parseHexLuma(palette.card) - parseHexLuma(palette.canvas)).toBeGreaterThanOrEqual(6);

    const catppuccinDark = getThemeById('catppuccin-dark');
    expect(catppuccinDark).toBeDefined();
    const catPalette = resolveSettingsPalette({ dark: true, theme: catppuccinDark });
    expect(catPalette.canvas).toBe('#1e1e2eff');
    expect(catPalette.accent).toBe('#7d8fffff');
    expect(catPalette.label).toBe('#cdd6f4ff');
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
      expect(palette.accent).toMatch(/^#[\da-f]{8}$/i);
      expect(palette.accentForeground).toMatch(/^#[\da-f]{8}$/i);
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
        ring: '#054dfd',
        success: '#1e8e3e',
        destructive: '#fc533a',
      },
    });
    expect(light.canvas).toBe('#f8f8f8ff');
    expect(light.accent).toBe('#054dfdff');
    expect(light.onlineDot).toBe('#1e8e3eff');
    expect(light.badgeDot).toBe('#fc533aff');
    expect(light.card).not.toBe(light.canvas);

    const dark = resolveSettingsPalette({
      dark: true,
      theme: null,
      tokens: {
        background: '#121212',
        foreground: '#f1ece8',
        card: '#151414',
        secondary: '#1b1b1a',
        mutedForeground: '#cdc8c5',
        ring: '#1456f7',
        success: '#30d158',
        destructive: '#fc533a',
      },
    });
    expect(dark.canvas).toBe('#121212ff');
    expect(dark.accent).toBe('#1456f7ff');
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
