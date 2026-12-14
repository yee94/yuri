import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { BUILT_IN_CHROME_DECORATIONS } from '../ui/src/lib/gui-plugins/builtin-christmas-skin';
import { readGuiChromeDecorations } from '../ui/src/lib/gui-plugins/chrome-decorations';
import { isValidTheme } from '../ui/src/contexts/theme-validation';
import { getThemeById } from '../ui/src/lib/theme/themes';
import type { RuntimeScope } from './runtime-scope';
import { sameRuntimeScope } from './runtime-scope';

const root = path.dirname(fileURLToPath(import.meta.url));

type TestNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };
function jsx(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): TestNode {
  return { type, props: props ?? {}, children: children.flat(Infinity) };
}
function collectNodes(value: unknown): TestNode[] {
  if (Array.isArray(value)) return value.flatMap(collectNodes);
  if (!value || typeof value !== 'object' || !('type' in value)) return [];
  const node = value as TestNode;
  if (typeof node.type === 'function') {
    return collectNodes((node.type as (p: Record<string, unknown>) => unknown)({ ...node.props, children: node.children }));
  }
  if (node.type === 'If') {
    if (!node.props.when) return [];
    const when = node.props.when;
    return node.children.flatMap(c => (typeof c === 'function' ? collectNodes(c(() => when)) : collectNodes(c)));
  }
  if (node.type === 'Each') {
    const items = (node.props.of as unknown[]) ?? [];
    return items.flatMap(item => node.children.flatMap(c => (typeof c === 'function' ? collectNodes(c(() => item)) : collectNodes(c))));
  }
  return [node, ...node.children.flatMap(collectNodes)];
}

function loadChromeSlotRuntime(options: { themeId?: string; reduceMotion?: boolean; hostID?: string }) {
  const storage = new Map<string, string>();
  const motions: unknown[] = [];
  const reduced = options.reduceMotion ?? false;
  let activeThemeId = options.themeId ?? 'christmas-dark';

  const makeSignal = <T,>(initial: T) => {
    let val = initial;
    const fn = (() => val) as (() => T) & { set: (next: T) => void };
    fn.set = (next: T) => { val = next; };
    return fn;
  };

  const nshStub = {
    signal: makeSignal,
    untracked: <T,>(fn: () => T) => fn(),
    Storage: {
      getItem: async (k: string) => storage.get(k) ?? null,
      setItem: async (k: string, v: string) => { storage.set(k, v); },
      removeItem: async (k: string) => { storage.delete(k); },
    },
    createMotion: () => ({ style: {}, play: (frames: unknown) => motions.push(frames), stop: () => {} }),
    effect: (fn: () => void) => fn(),
    Image: 'Image',
    lifecycle: () => 'active',
    reduceMotion: () => reduced,
    View: 'View',
  };

  const modules: Record<string, unknown> = {
    nsh: nshStub,
    '../ui/src/lib/gui-plugins/builtin-christmas-skin': { BUILT_IN_CHROME_DECORATIONS },
    '../ui/src/contexts/theme-validation': { isValidTheme },
    './runtime-scope': { sameRuntimeScope },
    './appearance': {
      nativeAppearance: {
        current: () => ({
          sourceHost: { hostID: options.hostID ?? 'local' },
          themeIDs: { dark: activeThemeId, light: activeThemeId },
        }),
      },
    },
    './desktop-theme': {
      desktopPalette: () => ({ dark: true }),
    },
  };

  const loadTs = (file: string) => {
    const out: Record<string, unknown> = {};
    const code = ts.transpileModule(readFileSync(path.join(root, file), 'utf8'), {
      fileName: file,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx' },
    }).outputText;
    vm.runInNewContext(code, {
      exports: out,
      jsx,
      If: 'If',
      Each: 'Each',
      require: (id: string) => {
        if (!(id in modules)) throw new Error(`Unexpected import in ${file}: ${id}`);
        return modules[id];
      },
    });
    return out;
  };

  const catalog = loadTs('chrome-decorations-catalog.ts') as typeof import('./chrome-decorations-catalog');
  modules['./chrome-decorations-catalog'] = catalog;
  const slotMod = loadTs('desktop-chrome-slot.tsx') as typeof import('./desktop-chrome-slot');
  return {
    catalog,
    slotMod,
    motions,
    setThemeId: (id: string) => { activeThemeId = id; },
  };
}

describe('chrome-decorations-catalog and DesktopChromeSlot', () => {
  it('activates built-in Christmas plugin slots only for matching themes and supports external plugin overrides', () => {
    const { catalog, slotMod, setThemeId } = loadChromeSlotRuntime({ themeId: 'cursor-dark' });
    expect(slotMod.hasActiveChromeSlot('composer.frame')).toBe(false);
    expect(collectNodes(slotMod.DesktopChromeSlot({ slot: 'composer.frame' }))).toHaveLength(0);

    setThemeId('christmas-dark');
    expect(slotMod.hasActiveChromeSlot('composer.frame')).toBe(true);
    expect(catalog.activeChromeRim('local', 'christmas-dark', 'composerRim')?.dark).toBe('#D6D1C9');

    // External GUI plugin overrides titlebar.leading and registers a custom theme
    const scope: RuntimeScope = { hostID: 'local', lease: 'lease-1' };
    const customSvg = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="5" fill="#fff"/></svg>');
    const override = readGuiChromeDecorations([{
      pluginId: 'acme.skin',
      id: 'override',
      title: 'Override',
      whenThemeIds: ['christmas-dark'],
      slots: {
        'titlebar.leading': {
          layers: [{ id: 'custom-star', asset: customSvg, anchor: 'inline', width: 16, height: 16 }],
        },
      },
    }]);
    const sampleTheme = getThemeById('christmas-dark')!;
    catalog.setChromeDecorationsCatalog(scope, () => scope, override, [sampleTheme]);
    expect(catalog.activeChromeSlot('local', 'christmas-dark', 'titlebar.leading')?.layers[0].id).toBe('custom-star');
    expect(catalog.guiPluginThemesForHost('local')).toHaveLength(1);

    // Clearing external plugin cleanly restores built-in slot
    catalog.setChromeDecorationsCatalog(scope, () => scope, [], []);
    expect(catalog.activeChromeSlot('local', 'christmas-dark', 'titlebar.leading')?.layers[0].id).toBe('title-bell');
  });

  it('scales compact mobile slots and fires interactive click motions unless reduceMotion is enabled', () => {
    for (const reduceMotion of [false, true]) {
      const { slotMod, motions } = loadChromeSlotRuntime({ themeId: 'christmas-dark', reduceMotion });
      const composerNodes = collectNodes(slotMod.DesktopChromeSlot({ slot: 'composer.frame', active: () => true }));
      const compactNodes = collectNodes(slotMod.DesktopChromeSlot({ slot: 'composer.frame', active: () => true, compact: true }));
      const normalSnow = composerNodes.find(n => n.props.testID === 'chrome-layer-left-snow');
      const compactSnow = compactNodes.find(n => n.props.testID === 'chrome-layer-left-snow');
      expect((normalSnow?.props.style as Record<string, unknown>)?.width).toBe(124);
      expect((compactSnow?.props.style as Record<string, unknown>)?.width).toBe(Math.round(124 * 0.78));

      const garlandNodes = collectNodes(slotMod.DesktopChromeSlot({ slot: 'sidebar.top-canopy', active: () => true }));
      const garlandRoot = garlandNodes.find(n => n.props.testID === 'chrome-slot-sidebar.top-canopy');
      const bellLayer = composerNodes.find(n => n.props.testID === 'chrome-layer-holly-sprig');
      const before = motions.length;
      (normalSnow?.props.onPress as (() => void) | undefined)?.();
      (bellLayer?.props.onPress as (() => void) | undefined)?.();
      (garlandRoot?.props.onPress as (() => void) | undefined)?.();
      expect(motions.length > before).toBe(!reduceMotion);
    }
  });
});
