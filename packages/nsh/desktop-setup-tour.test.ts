import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as radashi from 'radashi';
import ts from 'typescript';
import { describe, expect, test, vi } from 'vitest';

const root = path.dirname(fileURLToPath(import.meta.url));

function loadPureSetupTourHelpers() {
  const exports: Record<string, unknown> = {};
  const source = readFileSync(path.join(root, 'desktop-setup-tour.tsx'), 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'h',
      jsxFragmentFactory: 'Fragment',
    },
  }).outputText;

  const noop = () => () => null;
  const mocks: Record<string, unknown> = {
    nsh: {
      Canvas: noop,
      cleanup: () => {},
      Clipboard: { writeText: async () => {} },
      computed: (fn: () => unknown) => fn,
      createMotion: () => ({ style: {}, play: async () => {}, reset: () => {} }),
      effect: () => {},
      Image: noop,
      lifecycle: () => 'active',
      openUrl: async () => ({ opened: true }),
      platform: { os: 'macos', desktop: true },
      reduceMotion: () => false,
      Scroll: noop,
      signal: <T,>(v: T) => Object.assign(() => v, { set: () => {} }),
      Storage: { getItem: async () => null, setItem: async () => {} },
      Text: noop,
      untracked: <T,>(fn: () => T) => fn(),
      View: noop,
    },
    'nsh/base': { Button: noop, Switch: noop, Tab: noop, Tabs: noop },
    '../ui/src/lib/connectionPayload': { buildPairingConnectionPayload: () => ({}), encodePairingConnectionPayload: () => '' },
    '../ui/src/lib/voice/speechSettings': { parseSpeechSettings: () => ({ configured: false }) },
    '../ui/src/lib/voice/volcengine-catalog': { VOLCENGINE_TTS_RESOURCES: [], VOLCENGINE_TTS_VOICES: [] },
    './assets/model-icons/doubao.svg': 'doubao.svg',
    './assets/provider-logos/magpie.svg': 'magpie.svg',
    './assistants-qr': { assistantQRMatrix: () => [[true]] },
    './branding': { YuriWordmark: noop },
    './Icon': { Icon: noop },
    './i18n': { t: (k: string) => k },
    './kit': { createScopeLane: () => ({ lane: () => null, current: () => false }), createStore: (v: unknown) => [v, () => {}] },
    './model': { record: (v: unknown) => (v && typeof v === 'object' ? v : {}), text: (v: unknown) => (typeof v === 'string' ? v : '') },
    './navigation-page': { DesktopNavPageProvider: noop },
    './provider-logo': { NativeProviderLogo: noop },
    './settings-basics': { SettingsBasics: noop },
    './settings-controls': {
      SettingsCompactPaneProvider: noop,
      SettingsGroup: noop,
      SettingsRow: noop,
      SettingsSelect: noop,
      SettingsTextInput: noop,
    },
    './settings-integration': { SettingsIntegration: noop },
    './settings-providers': { SettingsProviders: noop },
    './settings-protocol': { scopedSettingsPath: (p: string) => p, settingsMutation: () => ({}), settingsObject: () => ({}), settingsRows: () => [] },
    './setup-tour-voice': { setupTourASRResources: [], createSetupTourDoubao: () => ({ load: async () => {}, save: async () => {}, update: () => {}, configured: () => false }) },
    './state': { app: { connection: () => null, projects: () => [] } },
    './desktop-motion': {
      DESKTOP_GLASS_PILL_ACTIVE_STYLE: {},
      DesktopConfirmPop: noop,
      DesktopSpinner: noop,
      DesktopSpringRefreshIcon: noop,
      desktopGlassPillHoverStyle: () => ({}),
      desktopSpringTransition: () => ({}),
    },
    './desktop-state': {
      desktopCurrentDirectory: () => '',
      desktopOpenNewSession: () => {},
      desktopState: { setupTourOpen: Object.assign(() => false, { set: () => {} }) },
    },
    './glass-surface': { hasMacGlass: () => true },
    './desktop-theme': {
      desktopGlassActiveFill: () => '',
      desktopGlassDividerColor: () => '',
      desktopGlassInsetFill: () => '',
      desktopPalette: () => ({ dark: true, foreground: '#fff', mutedForeground: '#aaa' }),
    },
    './desktop-titlebar': {
      DesktopWindowsWindowControls: noop,
    },
    './desktop-tour-stage': {
      createDesktopTourStageFx: () => ({ fx: { gather: () => {}, burst: () => {}, confetti: () => {}, stepPulse: () => {} }, bind: () => {} }),
      DesktopTourCapabilitiesTheater: noop,
      DesktopTourConnectTopology: noop,
      DesktopTourEmblem: noop,
      DesktopTourGhostCta: noop,
      DesktopTourMagpieConstellation: noop,
      DesktopTourPrimaryCta: noop,
      DesktopTourRise: noop,
      DesktopTourStageCanvas: noop,
      desktopTourGlassCapsuleStyle: () => ({}),
      desktopTourGlassCardHoverStyle: () => ({}),
      desktopTourGlassCardStyle: () => ({}),
      desktopTourPalette: () => ({}),
      desktopTourWindowSurfaceStyle: () => ({}),
    },
  };

  vm.runInNewContext(transpiled, {
    exports,
    require(name: string) {
      if (name === 'radashi') return radashi;
      if (!(name in mocks)) throw new Error(`Unmocked dep: ${name}`);
      return mocks[name];
    },
    h: () => null,
    Fragment: () => null,
  });

  return exports as Pick<
    typeof import('./desktop-setup-tour'),
    'readDesktopSetupTourProgress' | 'saveDesktopSetupTourProgress' | 'shouldAutoOpenDesktopSetupTour'
  >;
}

function loadTourStageFx() {
  const exports: Record<string, unknown> = {};
  const source = readFileSync(path.join(root, 'desktop-tour-stage.tsx'), 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'h',
      jsxFragmentFactory: 'Fragment',
    },
  }).outputText;

  const noop = () => () => null;
  let dark = true;
  const mocks: Record<string, unknown> = {
    nsh: {
      Canvas: noop,
      cleanup: () => {},
      colorScheme: () => (dark ? 'dark' : 'light'),
      createMotion: () => ({ style: {}, play: async () => {}, reset: () => {} }),
      effect: () => {},
      Image: noop,
      lifecycle: () => 'active',
      platform: { os: 'macos', desktop: true },
      reduceMotion: () => false,
      signal: <T,>(v: T) => Object.assign(() => v, { set: () => {} }),
      Text: noop,
      untracked: <T,>(fn: () => T) => fn(),
      View: noop,
    },
    'nsh/base': { Button: noop, Tab: noop, Tabs: noop },
    './assets/model-icons/claude.svg': 'claude.svg',
    './assets/model-icons/deepseek.svg': 'deepseek.svg',
    './assets/model-icons/gemini.svg': 'gemini.svg',
    './assets/model-icons/gpt.svg': 'gpt.svg',
    './assets/model-icons/kimi.svg': 'kimi.svg',
    './assets/model-icons/qwen.svg': 'qwen.svg',
    './assets/provider-logos/magpie.svg': 'magpie.svg',
    './branding': { YuriMark: noop },
    './Icon': { Icon: noop },
    './i18n': { t: (k: string) => k },
    './desktop-motion': {
      DESKTOP_GLASS_PILL_ACTIVE_STYLE: {},
      DesktopSpinner: noop,
      desktopGlassPillHoverStyle: () => ({}),
      desktopIconSpringHoverStyle: () => ({}),
      desktopSpringTransition: () => ({}),
    },
    './glass-surface': { hasMacGlass: () => true },
    './desktop-theme': {
      desktopGlassActiveFill: () => '',
      desktopGlassDividerColor: () => '',
      desktopGlassInsetFill: () => '',
      desktopPalette: () => ({
        dark,
        foreground: dark ? '#DEDEDE' : '#212121',
        mutedForeground: dark ? '#8A8A8A' : '#666666',
      }),
    },
  };

  vm.runInNewContext(transpiled, {
    exports,
    require(name: string) {
      if (name === 'radashi') return radashi;
      if (!(name in mocks)) throw new Error(`Unmocked dep: ${name}`);
      return mocks[name];
    },
    h: () => null,
    Fragment: () => null,
  });

  return {
    setDark: (next: boolean) => { dark = next; },
    mod: exports as Pick<
      typeof import('./desktop-tour-stage'),
      | 'createDesktopTourStageFx'
      | 'DESKTOP_ONBOARDING_WINDOW_SIZE'
      | 'desktopTourGlassCapsuleStyle'
      | 'desktopTourGlassCardStyle'
      | 'desktopTourPalette'
      | 'desktopTourWindowSurfaceStyle'
    >,
  };
}

describe('DesktopSetupTour persistence and auto-open eligibility', () => {
  test('partitions saved step and dismissal per Host and tolerates malformed storage', async () => {
    const mod = loadPureSetupTourHelpers();
    const map = new Map<string, string>();
    const storage = {
      getItem: async (k: string) => map.get(k) ?? null,
      setItem: async (k: string, v: string) => { map.set(k, v); },
    };

    expect(await mod.readDesktopSetupTourProgress('local:http://127.0.0.1:3456', storage)).toEqual({
      step: 0,
      dismissed: false,
    });

    await mod.saveDesktopSetupTourProgress('local:http://127.0.0.1:3456', { step: 2, dismissed: true }, storage);
    await mod.saveDesktopSetupTourProgress('remote:https://box.test', { step: 4, dismissed: false }, storage);

    expect(await mod.readDesktopSetupTourProgress('local:http://127.0.0.1:3456', storage)).toEqual({
      step: 2,
      dismissed: true,
    });
    expect(await mod.readDesktopSetupTourProgress('remote:https://box.test', storage)).toEqual({
      step: 4,
      dismissed: false,
    });

    map.set('yuri.nsh.desktop.setupTour.v2', '{corrupt-json');
    expect(await mod.readDesktopSetupTourProgress('local:http://127.0.0.1:3456', storage)).toEqual({
      step: 0,
      dismissed: false,
    });
  });

  test('only auto-opens on connected fresh empty workspaces that have not been dismissed', () => {
    const mod = loadPureSetupTourHelpers();
    expect(mod.shouldAutoOpenDesktopSetupTour({ connected: true, projectsLoaded: true, projectCount: 0, dismissed: false })).toBe(true);
    expect(mod.shouldAutoOpenDesktopSetupTour({ connected: true, projectsLoaded: false, projectCount: 0, dismissed: false })).toBe(false);
    expect(mod.shouldAutoOpenDesktopSetupTour({ connected: true, projectsLoaded: true, projectCount: 1, dismissed: false })).toBe(false);
    expect(mod.shouldAutoOpenDesktopSetupTour({ connected: true, projectsLoaded: true, projectCount: 0, dismissed: true })).toBe(false);
    expect(mod.shouldAutoOpenDesktopSetupTour({ connected: false, projectsLoaded: true, projectCount: 0, dismissed: false })).toBe(false);
  });
});

describe('DesktopTourStageFx and adaptive Liquid Glass tokens', () => {
  test('queues early gather/confetti impulses until Canvas binds and flushes them in order', () => {
    const { mod } = loadTourStageFx();
    const bridge = mod.createDesktopTourStageFx();
    const gather = vi.fn();
    const burst = vi.fn();
    const confetti = vi.fn();
    const stepPulse = vi.fn();

    bridge.fx.gather(0.5, 0.34, 112);
    bridge.fx.confetti();
    expect(gather).not.toHaveBeenCalled();

    bridge.bind({ gather, burst, confetti, stepPulse });
    expect(gather).toHaveBeenCalledWith(0.5, 0.34, 112);
    expect(confetti).toHaveBeenCalledOnce();

    bridge.fx.stepPulse(0.6);
    expect(stepPulse).toHaveBeenCalledWith(0.6);

    bridge.bind(null);
    bridge.fx.burst(0.5, 0.5, 24, true);
    expect(burst).not.toHaveBeenCalled();
  });

  test('uses native macOS 26 Liquid Glass surfaces and compact golden bounds across dark and light schemes', () => {
    const { mod, setDark } = loadTourStageFx();
    expect(mod.DESKTOP_ONBOARDING_WINDOW_SIZE).toEqual({ width: 680, height: 588 });

    setDark(true);
    const darkPalette = mod.desktopTourPalette();
    const darkCard = mod.desktopTourGlassCardStyle({ selected: true });
    const darkCapsule = mod.desktopTourGlassCapsuleStyle({ variant: 'regular' });
    const darkStage = mod.desktopTourWindowSurfaceStyle();
    expect(darkPalette.dark).toBe(true);
    expect(darkCard).toMatchObject({
      borderCurve: 'continuous',
      borderWidth: 0,
      backgroundColor: 'transparent',
      glassEffect: 'regular',
    });
    expect(darkCard.glassTintColor).toContain('rgba(56, 189, 248');
    expect(darkCapsule).toMatchObject({
      borderRadius: 999,
      borderWidth: 0,
      backgroundColor: 'transparent',
      glassEffect: 'regular',
    });
    expect(darkStage.backgroundColor).toContain('rgba(8, 11, 19');

    setDark(false);
    const lightPalette = mod.desktopTourPalette();
    const lightCard = mod.desktopTourGlassCardStyle({ selected: false });
    expect(lightPalette.dark).toBe(false);
    expect(lightPalette.ctaBg).toBe('#0F172A');
    expect(lightCard).toMatchObject({
      borderCurve: 'continuous',
      borderWidth: 0,
      backgroundColor: 'transparent',
      glassEffect: 'clear',
    });
  });
});
