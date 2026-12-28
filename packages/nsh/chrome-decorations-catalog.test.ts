import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { BUILT_IN_CHROME_DECORATIONS, getBuiltInChromeDecorations } from '../ui/src/lib/gui-plugins/builtin-christmas-skin';
import * as chromeDecorationsMod from '../ui/src/lib/gui-plugins/chrome-decorations';
import { readGuiBranding, readGuiChromeDecorations } from '../ui/src/lib/gui-plugins/chrome-decorations';
import { isValidTheme } from '../ui/src/contexts/theme-validation';
import { getThemeById } from '../ui/src/lib/theme/themes';
import type { Theme } from '../ui/src/types/theme';
import type { RuntimeScope } from './runtime-scope';
import { sameRuntimeScope } from './runtime-scope';
import { BUILTIN_FLUID_GLOW } from './builtin-fluid-glow';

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

function loadChromeSlotRuntime(options: { themeId?: string; activeTheme?: Theme; reduceMotion?: boolean; hostID?: string; os?: 'macos' | 'windows' | 'ios' | 'android'; lifecycleState?: 'active' | 'inactive' | 'background' }) {
  const storage = new Map<string, string>();
  const motions: unknown[] = [];
  const effects: Array<() => void> = [];
  const counters = {
    createMotion: 0,
    effect: 0,
    desktopPalette: 0,
    storageSet: 0,
    storageRemove: 0,
    signalSets: 0,
    motionStops: 0,
    motionResets: 0,
  };
  let reduced = options.reduceMotion ?? false;
  let appLifecycle: 'active' | 'inactive' | 'background' = options.lifecycleState ?? 'active';
  let activeThemeId = options.themeId ?? 'christmas-dark';
  let activeTheme: Theme | undefined = options.activeTheme;
  let ambientEnabled = false;
  const os = options.os ?? 'macos';

  const makeSignal = <T,>(initial: T) => {
    let val = initial;
    const fn = (() => val) as (() => T) & { set: (next: T) => void };
    fn.set = (next: T) => {
      counters.signalSets += 1;
      val = next;
    };
    return fn;
  };

  const nshStub = {
    signal: makeSignal,
    computed: <T,>(fn: () => T) => fn,
    untracked: <T,>(fn: () => T) => fn(),
    Storage: {
      getItem: async (k: string) => storage.get(k) ?? null,
      setItem: async (k: string, v: string) => { counters.storageSet += 1; storage.set(k, v); },
      removeItem: async (k: string) => { counters.storageRemove += 1; storage.delete(k); },
    },
    createMotion: () => {
      counters.createMotion += 1;
      const idx = counters.createMotion;
      return {
        style: { __chromeMotion: idx },
        play: (frames: unknown) => motions.push(frames),
        stop: () => { counters.motionStops += 1; },
        reset: () => { counters.motionResets += 1; },
      };
    },
    effect: (fn: () => void) => {
      counters.effect += 1;
      effects.push(fn);
      fn();
    },
    token: (name: string) => ({
      foreground: '#DEDEDE',
      'muted-foreground': '#848484',
      primary: '#4C9DF3',
      border: 'rgba(255, 255, 255, 0.08)',
      background: '#1A1A1A',
    }[name] ?? '#DEDEDE'),
    Image: 'Image',
    Shader: 'Shader',
    shadersAvailable: () => true,
    lifecycle: () => appLifecycle,
    platform: { os, desktop: os === 'macos' || os === 'windows' },
    reduceMotion: () => reduced,
    View: 'View',
    windowSize: () => ({ width: 500, height: 400 }),
  };

  const modules: Record<string, unknown> = {
    nsh: nshStub,
    '../ui/src/lib/gui-plugins/builtin-christmas-skin': { BUILT_IN_CHROME_DECORATIONS, getBuiltInChromeDecorations },
    '../ui/src/lib/gui-plugins/chrome-decorations': chromeDecorationsMod,
    '../ui/src/contexts/theme-validation': { isValidTheme },
    './runtime-scope': { sameRuntimeScope },
    './appearance-colors': { colorScheme: () => 'dark' },
    './builtin-fluid-glow': { BUILTIN_FLUID_GLOW },
    './assets/brand/yuri-b-mark-black.svg': { default: 'builtin-mark-black' },
    './assets/brand/yuri-b-mark-white.svg': { default: 'builtin-mark-white' },
    './assets/brand/yuri-wordmark-black.svg': { default: { src: 'builtin-wordmark-black', size: { width: 100, height: 40 } } },
    './assets/brand/yuri-wordmark-white.svg': { default: { src: 'builtin-wordmark-white', size: { width: 100, height: 40 } } },
    './appearance': {
      nativeAppearance: {
        desktop: () => ({ current: () => ({ chatAmbientBackdropEnabled: ambientEnabled }), scheme: () => 'dark' }),
        current: () => ({
          sourceHost: { hostID: options.hostID ?? 'local' },
          themeIDs: { dark: activeThemeId, light: activeThemeId },
          ...(activeTheme ? { webTheme: { dark: activeTheme, light: activeTheme } } : {}),
        }),
      },
    },
    './desktop-theme': {
      desktopPalette: () => {
        counters.desktopPalette += 1;
        return {
          dark: true,
          background: '#1A1A1A',
          foreground: '#DEDEDE',
          mutedForeground: '#848484',
          primary: '#4C9DF3',
          border: 'rgba(255, 255, 255, 0.08)',
        };
      },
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
      Date,
      setInterval,
      clearInterval,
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
    counters,
    setThemeId: (id: string) => { activeThemeId = id; },
    setActiveTheme: (theme: Theme | undefined) => { activeTheme = theme; },
    setLifecycle: (next: 'active' | 'inactive' | 'background') => { appLifecycle = next; },
    setReduced: (next: boolean) => { reduced = next; },
    setAmbientEnabled: (next: boolean) => { ambientEnabled = next; },
    runEffects: () => { for (const fn of effects) fn(); },
  };
}

describe('chrome-decorations-catalog and DesktopChromeSlot', () => {
  it('links the built-in desktop glow and titlebar to the ambient switch without drawing an installed copy', () => {
    const { catalog, slotMod, setAmbientEnabled } = loadChromeSlotRuntime({ themeId: 'cursor-dark' });
    const scope: RuntimeScope = { hostID: 'local', lease: 'lease-glow' };
    const makeDecoration = (pluginId: string, slot: 'window.backdrop' | 'workspace.backdrop') => readGuiChromeDecorations([{
      id: 'glow', pluginId, chrome: { headerScrim: 'subtle' },
      slots: { [slot]: { layers: [{ id: 'external', fill: 'background' }] } },
    }]);
    const legacy = makeDecoration('yuri-fluid-glow', 'window.backdrop');
    catalog.setChromeDecorationsCatalog(scope, () => scope, legacy);
    const nodes = () => collectNodes(slotMod.DesktopChromeSlot({ slot: 'window.backdrop' }));
    setAmbientEnabled(true);
    expect(nodes().filter(node => node.type === 'Shader').map(node => node.props.source)).toEqual([
      BUILTIN_FLUID_GLOW.layers[0].shader?.wgsl,
    ]);
    expect(slotMod.activeChromeHeaderScrimMode()).toBe('none');
    expect(slotMod.replacesChatAmbientBackdrop()).toBe(false);
    setAmbientEnabled(false);
    expect(nodes()).toHaveLength(0);
    expect(slotMod.activeChromeHeaderScrimMode()).toBeUndefined();
    setAmbientEnabled(true);
    catalog.setChromeDecorationsCatalog(scope, () => scope, makeDecoration('custom', 'workspace.backdrop'));
    expect(nodes()).toHaveLength(0);
    expect(slotMod.activeChromeHeaderScrimMode()).toBe('subtle');
    expect(slotMod.replacesChatAmbientBackdrop()).toBe(true);

    const mobile = loadChromeSlotRuntime({ os: 'ios', themeId: 'cursor-dark' });
    mobile.setAmbientEnabled(true);
    expect(mobile.slotMod.hasActiveChromeSlot('window.backdrop')).toBe(false);
  });

  it('activates built-in Christmas plugin slots only for matching themes and supports external plugin overrides', () => {
    const { catalog, slotMod, setThemeId } = loadChromeSlotRuntime({ themeId: 'cursor-dark' });
    expect(slotMod.hasActiveChromeSlot('composer.frame')).toBe(false);
    expect(collectNodes(slotMod.DesktopChromeSlot({ slot: 'composer.frame' }))).toHaveLength(0);

    setThemeId('christmas-dark');
    expect(slotMod.hasActiveChromeSlot('window.backdrop')).toBe(true);
    expect(slotMod.replacesChatAmbientBackdrop()).toBe(true);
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

  it('keeps mobile chrome steady without continuous ambient loops, uses fadeDuration={0}, and attenuates unmasked layers on Android', () => {
    const androidRt = loadChromeSlotRuntime({ themeId: 'christmas-dark', os: 'android' });
    const composerNodes = collectNodes(androidRt.slotMod.DesktopChromeSlot({ slot: 'composer.frame', active: () => true, scale: 0.72 }));
    // Ambient animations never start on mobile, avoiding reload/blink jitter.
    expect(androidRt.motions).toHaveLength(0);
    // Purely ambient opacity-0 snowfall layers are omitted on mobile; visible artwork uses fadeDuration={0}.
    const images = composerNodes.filter(n => n.type === 'Image');
    expect(images.length).toBeGreaterThan(0);
    expect(images.every(n => n.props.fadeDuration === 0)).toBe(true);
    // Tap-triggered feedback still works on mobile when explicitly pressed.
    const holly = composerNodes.find(n => n.props.testID === 'chrome-layer-holly-sprig');
    expect(holly).toBeDefined();
    (holly!.props.onPress as () => void)();
    expect(androidRt.motions.length).toBeGreaterThan(0);

    // Android skips unsupported maskImage and attenuates masked tile opacity cleanly.
    const windowNodes = collectNodes(androidRt.slotMod.DesktopChromeSlot({ slot: 'window.backdrop', active: () => true }));
    const maskedViews = windowNodes.filter(n => n.type === 'View' && (n.props.style as Record<string, unknown>)?.maskImage !== undefined);
    expect(maskedViews).toHaveLength(0);
    const tileWrapper = windowNodes.find(n => n.type === 'View' && typeof (n.props.style as Record<string, unknown>)?.opacity === 'number');
    expect((tileWrapper?.props.style as Record<string, unknown>)?.opacity).toBeCloseTo(0.045 * 0.65, 5);
    expect(windowNodes.filter(n => n.type === 'Image').every(n => n.props.fadeDuration === 0)).toBe(true);

    // iOS keeps maskImage while also suppressing continuous ambient motion loops.
    const iosRt = loadChromeSlotRuntime({ themeId: 'christmas-dark', os: 'ios' });
    const iosWindowNodes = collectNodes(iosRt.slotMod.DesktopChromeSlot({ slot: 'window.backdrop', active: () => true }));
    expect(iosRt.motions).toHaveLength(0);
    expect(iosWindowNodes.some(n => n.type === 'View' && typeof (n.props.style as Record<string, unknown>)?.maskImage === 'string')).toBe(true);

    // BrandImage passes fadeDuration={0} so Logo swaps never fade/flicker.
    const brandNodes = collectNodes(androidRt.brandingMod.YuriMark({ pixelSize: 15, testID: 'brand-mark' }));
    const brandImg = brandNodes.find(n => n.type === 'Image');
    expect(brandImg?.props.fadeDuration).toBe(0);
  });

  it('avoids desktopPalette calls, unused motions/effects, no-op catalog churn, tile remounts, and hidden lazy mounts on mobile', () => {
    const rt = loadChromeSlotRuntime({ themeId: 'christmas-dark', os: 'android' });
    const scope: RuntimeScope = { hostID: 'local', lease: 'lease-1' };

    // No-op empty catalog publish performs zero signal writes and zero storage I/O.
    const beforeSignalSets = rt.counters.signalSets;
    rt.catalog.setChromeDecorationsCatalog(scope, () => scope, [], [], []);
    expect(rt.counters.signalSets).toBe(beforeSignalSets);
    expect(rt.counters.storageSet).toBe(0);
    expect(rt.counters.storageRemove).toBe(0);

    // Repeated catalog slot/decoration lookups return cached stable references.
    const d1 = rt.catalog.activeChromeDecorations('local', 'christmas-dark');
    const d2 = rt.catalog.activeChromeDecorations('local', 'christmas-dark');
    expect(d1).toBe(d2);
    expect(rt.catalog.activeChromeSlot('local', 'christmas-dark', 'window.backdrop')).toBe(
      rt.catalog.activeChromeSlot('local', 'christmas-dark', 'window.backdrop'),
    );

    // Non-interactive mobile slots allocate zero motions, zero effects, and zero desktopPalette calls.
    for (const slot of ['window.backdrop', 'workspace.backdrop', 'composer.backdrop', 'titlebar.leading', 'empty.tasks'] as const) {
      collectNodes(rt.slotMod.DesktopChromeSlot({ slot, active: () => true }));
    }
    expect(rt.counters.createMotion).toBe(0);
    expect(rt.counters.effect).toBe(0);
    expect(rt.counters.desktopPalette).toBe(0);

    // Lazy slots stay unmounted while hidden (e.g. switching theme while on Settings tab),
    // then mount once when first visible and stay mounted without reloading afterward.
    let visible = false;
    const lazySlot = rt.slotMod.DesktopChromeSlot({ slot: 'workspace.backdrop', active: () => visible, lazy: true });
    expect(collectNodes(lazySlot)).toHaveLength(0);
    visible = true;
    const shownNodes = collectNodes(rt.slotMod.DesktopChromeSlot({ slot: 'workspace.backdrop', active: () => visible, lazy: true }));
    expect(shownNodes.filter(n => n.type === 'Image').length).toBeGreaterThan(0);

    // Tiled window.backdrop uses stable row,col keys across container width shifts so tiles never remount.
    const tree = rt.slotMod.DesktopChromeSlot({ slot: 'window.backdrop', active: () => true });
    const windowNodes = collectNodes(tree);
    const rootView = windowNodes.find(n => n.props.testID === 'chrome-slot-window.backdrop');
    expect(typeof rootView?.props.onLayout).toBe('function');
    const initialTileCount = windowNodes.filter(n => n.type === 'Image').length;
    expect(initialTileCount).toBeGreaterThanOrEqual(4);
    // Simulate a keyboard shrink on Android: height shrinks from 800 to 420 at same width -> max height preserved.
    const onLayout = rootView!.props.onLayout as (e: { bounds: { size: { width: number; height: number } } }) => void;
    const setsBeforeLayout = rt.counters.signalSets;
    onLayout({ bounds: { size: { width: 390, height: 800 } } });
    expect(rt.counters.signalSets).toBe(setsBeforeLayout + 1);
    onLayout({ bounds: { size: { width: 390, height: 420 } } });
    expect(rt.counters.signalSets).toBe(setsBeforeLayout + 1);
  });

  it('keeps desktop backdrop chrome ambient motion continuous across blur/focus (active <-> inactive) and pauses in place on background', () => {
    const rt = loadChromeSlotRuntime({ themeId: 'christmas-dark', os: 'macos', lifecycleState: 'active' });
    collectNodes(rt.slotMod.DesktopChromeSlot({ slot: 'workspace.backdrop', active: () => true }));
    const initialPlays = rt.motions.length;
    const initialStops = rt.counters.motionStops;
    expect(initialPlays).toBeGreaterThan(0);

    rt.setLifecycle('inactive');
    rt.runEffects();
    expect(rt.motions).toHaveLength(initialPlays);
    expect(rt.counters.motionStops).toBe(initialStops);
    expect(rt.counters.motionResets).toBe(0);

    rt.setLifecycle('active');
    rt.runEffects();
    expect(rt.motions).toHaveLength(initialPlays);
    expect(rt.counters.motionStops).toBe(initialStops);

    rt.setLifecycle('background');
    rt.runEffects();
    expect(rt.counters.motionStops).toBeGreaterThan(initialStops);
    expect(rt.counters.motionResets).toBe(0);

    rt.setReduced(true);
    rt.runEffects();
    expect(rt.counters.motionResets).toBeGreaterThan(0);
  });

  it('renders controlled WGSL shader layers on macOS with resolved uniforms, skips fallback gradient, preserves percentage box sizing, resolves headerScrim, and falls back to gradient on Android or Shader error', () => {
    const wgsl = `
      struct Uniforms { intensity: f32, reduced: f32, time: f32 }
      fn shade(uv: vec2f) -> vec4f {
        return vec4f(0.35, 0.61, 0.89, (1.0 - uv.y) * 0.5 * uniforms.intensity);
      }
    `;
    const scope: RuntimeScope = { hostID: 'local', lease: 'lease-shader' };
    const decorations = readGuiChromeDecorations([{
      pluginId: 'acme.fluid',
      id: 'fluid-glow',
      title: 'Fluid Glow',
      chrome: { headerScrim: 'none' },
      slots: {
        'window.backdrop': {
          overlay: true,
          layers: [{
            id: 'top-fluid',
            anchor: 'top-left',
            width: '100%',
            height: '33%',
            shader: {
              wgsl,
              timeUniform: 'time',
              reducedUniform: 'reduced',
              fps: 12,
              renderScale: 0.5,
              uniforms: {
                intensity: { dark: 1, light: 0.55 },
                tint: { dark: 'primary', light: '#5A9CE4' },
              },
            },
            gradient: {
              dark: 'linear-gradient(to bottom, rgba(90, 156, 228, 0.56) 0%, transparent 100%)',
              light: 'linear-gradient(to bottom, rgba(90, 156, 228, 0.28) 0%, transparent 100%)',
            },
          }],
        },
      },
    }]);

    // macOS: mounts Shader with resolved uniforms, keeps inner height at 100% (no double percentage shrink), hides fallback gradient, exposes headerScrim
    const macRt = loadChromeSlotRuntime({ themeId: 'cursor-dark', os: 'macos', lifecycleState: 'active' });
    macRt.catalog.setChromeDecorationsCatalog(scope, () => scope, decorations, []);
    expect(macRt.slotMod.activeChromeHeaderScrimMode()).toBe('none');
    expect(macRt.slotMod.replacesChatAmbientBackdrop()).toBe(false);
    const glow = decorations[0].slots['window.backdrop'];
    const workspace = { ...decorations[0], slots: { 'workspace.backdrop': glow } };
    macRt.catalog.setChromeDecorationsCatalog(scope, () => scope, [workspace]);
    expect(macRt.slotMod.replacesChatAmbientBackdrop()).toBe(false);
    macRt.setThemeId('christmas-dark');
    expect(macRt.slotMod.replacesChatAmbientBackdrop()).toBe(true);
    macRt.setThemeId('cursor-dark');
    macRt.catalog.setChromeDecorationsCatalog(scope, () => scope, decorations);
    const macNodes = collectNodes(macRt.slotMod.DesktopChromeSlot({ slot: 'window.backdrop', active: () => true }));
    const shaderNode = macNodes.find(n => n.type === 'Shader');
    expect(shaderNode).toBeDefined();
    expect(shaderNode?.props.source).toBe(wgsl);
    expect(shaderNode?.props.renderScale).toBe(0.5);
    expect(shaderNode?.props.paused).toBe(false);
    expect(shaderNode?.props.uniforms).toEqual({
      intensity: 1,
      tint: '#4C9DF3',
      reduced: 0,
      time: 0,
    });
    // Outer frame owns 33% height; inner container fills 100% of outer frame and omits fallback gradient while Shader is active.
    expect(macNodes.some(n => (n.props.style as Record<string, unknown>)?.height === '33%')).toBe(true);
    expect(macNodes.some(n => (n.props.style as Record<string, unknown>)?.height === '100%' && (n.props.style as Record<string, unknown>)?.position === 'relative')).toBe(true);
    expect(macNodes.some(n => typeof (n.props.style as Record<string, unknown>)?.backgroundImage === 'string')).toBe(false);

    // Android: never mounts Shader and renders fallback gradient directly
    const androidRt = loadChromeSlotRuntime({ themeId: 'cursor-dark', os: 'android', lifecycleState: 'active' });
    androidRt.catalog.setChromeDecorationsCatalog(scope, () => scope, decorations, []);
    const androidNodes = collectNodes(androidRt.slotMod.DesktopChromeSlot({ slot: 'window.backdrop', active: () => true }));
    expect(androidNodes.some(n => n.type === 'Shader')).toBe(false);
    expect(androidNodes.some(n => String((n.props.style as Record<string, unknown>)?.backgroundImage ?? '').includes('rgba(90, 156, 228, 0.56)'))).toBe(true);
  });
});
