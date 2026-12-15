import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { BUILT_IN_CHROME_DECORATIONS } from '../ui/src/lib/gui-plugins/builtin-christmas-skin';
import * as chromeDecorationsMod from '../ui/src/lib/gui-plugins/chrome-decorations';
import { readGuiBranding, readGuiChromeDecorations } from '../ui/src/lib/gui-plugins/chrome-decorations';
import { isValidTheme } from '../ui/src/contexts/theme-validation';
import { getThemeById } from '../ui/src/lib/theme/themes';
import type { Theme } from '../ui/src/types/theme';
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

function loadChromeSlotRuntime(options: { themeId?: string; activeTheme?: Theme; reduceMotion?: boolean; hostID?: string }) {
  const storage = new Map<string, string>();
  const motions: unknown[] = [];
  const reduced = options.reduceMotion ?? false;
  let activeThemeId = options.themeId ?? 'christmas-dark';
  let activeTheme: Theme | undefined = options.activeTheme;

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
    platform: { os: 'macos' },
    reduceMotion: () => reduced,
    View: 'View',
    windowSize: () => ({ width: 500, height: 400 }),
  };

  const modules: Record<string, unknown> = {
    nsh: nshStub,
    '../ui/src/lib/gui-plugins/builtin-christmas-skin': { BUILT_IN_CHROME_DECORATIONS },
    '../ui/src/lib/gui-plugins/chrome-decorations': chromeDecorationsMod,
    '../ui/src/contexts/theme-validation': { isValidTheme },
    './runtime-scope': { sameRuntimeScope },
    './appearance-colors': { colorScheme: () => 'dark' },
    './assets/brand/yuri-b-mark-black.svg': { default: 'builtin-mark-black' },
    './assets/brand/yuri-b-mark-white.svg': { default: 'builtin-mark-white' },
    './assets/brand/yuri-wordmark-black.svg': { default: { src: 'builtin-wordmark-black', size: { width: 100, height: 40 } } },
    './assets/brand/yuri-wordmark-white.svg': { default: { src: 'builtin-wordmark-white', size: { width: 100, height: 40 } } },
    './appearance': {
      nativeAppearance: {
        current: () => ({
          sourceHost: { hostID: options.hostID ?? 'local' },
          themeIDs: { dark: activeThemeId, light: activeThemeId },
          ...(activeTheme ? { webTheme: { dark: activeTheme, light: activeTheme } } : {}),
        }),
      },
    },
    './desktop-theme': {
      desktopPalette: () => ({
        dark: true,
        background: '#1A1A1A',
        foreground: '#DEDEDE',
        mutedForeground: '#848484',
        primary: '#4C9DF3',
        border: 'rgba(255, 255, 255, 0.08)',
      }),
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
  catalog.registerBrandThemeScopeReader(() => ({
    hostID: options.hostID ?? 'local',
    themeId: activeThemeId,
    activeTheme,
  }));
  modules['./chrome-decorations-catalog'] = catalog;
  const slotMod = loadTs('desktop-chrome-slot.tsx') as typeof import('./desktop-chrome-slot');
  const brandingMod = loadTs('branding.tsx') as typeof import('./branding');
  return {
    catalog,
    slotMod,
    brandingMod,
    motions,
    setThemeId: (id: string) => { activeThemeId = id; },
    setActiveTheme: (theme: Theme | undefined) => { activeTheme = theme; },
  };
}

describe('chrome-decorations-catalog and DesktopChromeSlot', () => {
  it('activates built-in Christmas plugin slots only for matching themes and supports external plugin overrides', () => {
    const { catalog, slotMod, setThemeId } = loadChromeSlotRuntime({ themeId: 'cursor-dark' });
    expect(slotMod.hasActiveChromeSlot('composer.frame')).toBe(false);
    expect(collectNodes(slotMod.DesktopChromeSlot({ slot: 'composer.frame' }))).toHaveLength(0);

    setThemeId('christmas-dark');
    expect(slotMod.hasActiveChromeSlot('window.backdrop')).toBe(true);
    expect(slotMod.hasActiveChromeSlot('composer.backdrop')).toBe(true);
    expect(slotMod.hasActiveChromeSlot('composer.frame')).toBe(true);
    expect(slotMod.hasActiveChromeSlot('sidebar.top-canopy')).toBe(true);
    expect(slotMod.hasActiveChromeSlot('sidebar.backdrop')).toBe(true);
    expect(slotMod.hasActiveChromeSlot('sidebar.footer-corner')).toBe(true);
    expect(slotMod.hasActiveChromeSlot('titlebar.leading')).toBe(true);
    expect(slotMod.hasActiveChromeSlot('workspace.backdrop')).toBe(true);
    expect(slotMod.hasActiveChromeSlot('welcome.hero')).toBe(true);
    expect(slotMod.hasActiveChromeSlot('empty.tasks')).toBe(true);
    expect(catalog.activeChromeRim('local', 'christmas-dark', 'composerRim')?.dark).toBe('#D6D1C9');
    expect(catalog.activeChromeRim('local', 'christmas-dark', 'sidebarRim')?.dark).toBe('#D6D1C9');
    const christmasWindowNodes = collectNodes(slotMod.DesktopChromeSlot({ slot: 'window.backdrop', active: () => true }));
    expect(christmasWindowNodes.some(n => typeof (n.props.style as Record<string, unknown>)?.backgroundImage === 'string')).toBe(true);
    expect(christmasWindowNodes.filter(n => n.type === 'Image').length).toBeGreaterThanOrEqual(4);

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

  it('replaces YuriMark and YuriWordmark holistically across built-in skin, Host Theme JSON, decorations, and yuri.branding while keeping builtIn splash intact', () => {
    const { catalog, brandingMod, setThemeId, setActiveTheme } = loadChromeSlotRuntime({ themeId: 'cursor-dark' });
    const renderMark = (builtIn = false) =>
      collectNodes(brandingMod.YuriMark({ pixelSize: 24, builtIn })).find(n => n.type === 'Image');
    const renderWordmark = () =>
      collectNodes(brandingMod.YuriWordmark({ pixelWidth: 80 })).find(n => n.type === 'Image');

    // Default theme renders built-in mark
    expect(renderMark()?.props.src).toBe('builtin-mark-white');

    // Christmas theme replaces full YuriMark (not an overlay badge), while builtIn splash stays built-in
    setThemeId('christmas-dark');
    expect(String(renderMark()?.props.src)).toMatch(/^data:image\/svg\+xml,/);
    expect(renderMark(true)?.props.src).toBe('builtin-mark-white');

    // Host Theme JSON inline chrome.brand replaces mark & wordmark without any plugin
    const pngMark = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const svgWordmark = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="24"><rect width="80" height="24" fill="#fff"/></svg>');
    const customTheme: Theme = {
      ...structuredClone(getThemeById('cursor-dark')!),
      metadata: { ...getThemeById('cursor-dark')!.metadata, id: 'studio-paper-dark', name: 'Studio Paper' },
      chrome: {
        brand: {
          mark: pngMark,
          wordmark: svgWordmark,
        },
      },
    };
    setThemeId('studio-paper-dark');
    setActiveTheme(customTheme);
    expect(renderMark()?.props.src).toBe(pngMark);
    expect(renderWordmark()?.props.src).toBe(svgWordmark);

    // External yuri.branding takes highest priority and cleanly withdraws when cleared
    const scope: RuntimeScope = { hostID: 'local', lease: 'lease-1' };
    const pluginLogo = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10" fill="#4C9DF3"/></svg>');
    const branding = readGuiBranding([{
      key: '["acme","brand"]',
      pluginId: 'acme',
      title: 'Acme',
      logo: { dark: pluginLogo, light: pluginLogo },
    }]);
    catalog.setChromeDecorationsCatalog(scope, () => scope, [], [], branding);
    expect(renderMark()?.props.src).toBe(pluginLogo);

    catalog.setChromeDecorationsCatalog(scope, () => scope, [], [], []);
    expect(renderMark()?.props.src).toBe(pngMark);
  });

  it('renders generic overall window.backdrop texture tiling, semantic tintColor, gradient wash, cover fit, and fill veil from Host Theme JSON', () => {
    const grainSvg = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><circle cx="50" cy="50" r="2" fill="#fff"/></svg>');
    const paperTheme: Theme = {
      ...structuredClone(getThemeById('cursor-dark')!),
      metadata: { ...getThemeById('cursor-dark')!.metadata, id: 'linen-dark', name: 'Linen Dark' },
      chrome: {
        slots: {
          'window.backdrop': {
            layers: [
              {
                id: 'ambient-gradient',
                anchor: 'fill',
                gradient: 'linear-gradient(180deg, rgba(76, 157, 243, 0.12), rgba(0, 0, 0, 0))',
              },
              {
                id: 'linen-tile',
                asset: grainSvg,
                anchor: 'fill',
                fit: 'tile',
                tileWidth: 250,
                tileHeight: 200,
                tintColor: 'foreground',
                opacity: 0.08,
                mask: 'linear-gradient(to bottom, #000000, #00000000)',
              },
            ],
          },
          'workspace.backdrop': {
            layers: [
              {
                id: 'wallpaper-cover',
                asset: grainSvg,
                anchor: 'fill',
                fit: 'cover',
                opacity: 0.2,
                quietOpacity: 0.5,
              },
              {
                id: 'readability-veil',
                anchor: 'fill',
                fill: 'background',
                opacity: 0.4,
              },
            ],
          },
        },
      },
    };
    const { slotMod } = loadChromeSlotRuntime({ themeId: 'linen-dark', activeTheme: paperTheme });
    expect(slotMod.hasActiveChromeSlot('window.backdrop')).toBe(true);
    const windowNodes = collectNodes(slotMod.DesktopChromeSlot({ slot: 'window.backdrop' }));
    const gradientView = windowNodes.find(n => n.type === 'View' && typeof (n.props.style as Record<string, unknown>)?.backgroundImage === 'string');
    expect((gradientView?.props.style as Record<string, unknown>)?.backgroundImage).toContain('linear-gradient');
    const maskView = windowNodes.find(n => n.type === 'View' && typeof (n.props.style as Record<string, unknown>)?.maskImage === 'string');
    expect((maskView?.props.style as Record<string, unknown>)?.maskImage).toContain('linear-gradient');
    // 500x400 viewport / 250x200 tile = 2x2 = 4 tiles with resolved semantic foreground tintColor
    const tileImages = windowNodes.filter(n => n.type === 'Image');
    expect(tileImages).toHaveLength(4);
    expect((tileImages[0].props.style as Record<string, unknown>)?.tintColor).toBe('#DEDEDE');

    // Workspace backdrop renders cover image + quietOpacity + semantic background fill veil
    const workspaceNodes = collectNodes(slotMod.DesktopChromeSlot({ slot: 'workspace.backdrop', quiet: true }));
    const coverImg = workspaceNodes.find(n => n.type === 'Image');
    expect((coverImg?.props.style as Record<string, unknown>)?.objectFit).toBe('cover');
    const veilView = workspaceNodes.find(n => n.type === 'View' && (n.props.style as Record<string, unknown>)?.backgroundColor === '#1A1A1A');
    expect(veilView).toBeDefined();
  });
});
