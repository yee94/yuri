import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as radashi from 'radashi';
import ts from 'typescript';
import { describe, expect, test, vi } from 'vitest';
import { runSettingsEngineFixture } from './tests/settings-engine-fixture-runner.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));

function runProviderTour(steps: string[]) {
  const result = runSettingsEngineFixture(root, 'desktop-tour-provider-fixture.tsx', 'tests/desktop-tour-provider-host.js', [
    'await app.waitFor("id:desktop-tour-provider-deepseek");',
    ...steps,
  ], 40000, [], 'windows');
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

const engineTest = test.skipIf(!process.env.NSH_BIN);
engineTest('copying the account credential dismisses the one-time dialog and advances the tour', () => {
  const result = runSettingsEngineFixture(root, 'desktop-tour-provider-fixture.tsx', 'tests/settings-swarm-host.js', [
    'await app.setViewport(680, 588);',
    'await app.waitFor("id:desktop-tour-step-tab-3");',
    'await app.press("id:desktop-tour-step-tab-3");',
    'await app.press("id:desktop-tour-sync-login");',
    'await app.waitFor("id:swarm-sync-trial");',
    'await app.press("id:swarm-sync-trial");',
    'await app.waitFor("id:swarm-copy-enrollment");',
    'expect(app.shows("id:desktop-tour-act-ready")).toBe(false);',
    'await app.press("id:swarm-copy-enrollment");',
    'await app.waitFor("id:desktop-tour-act-ready");',
  ], 40000, ['camera.canScan'], 'windows');
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 45000);
engineTest('sync is optional and login can be completed without leaving onboarding', () => {
  const result = runSettingsEngineFixture(root, 'desktop-tour-provider-fixture.tsx', 'tests/settings-swarm-host.js', [
    'await app.setViewport(680, 588);',
    'await app.waitFor("id:desktop-tour-step-tab-3");',
    'await app.press("id:desktop-tour-step-tab-3");',
    'await app.waitFor("id:desktop-tour-connect-skip");',
    'expect(app.shows("id:swarm-sync-art")).toBe(true);',
    'expect(app.shows("id:swarm-sync-security")).toBe(true);',
    'expect(app.shows("id:settings-swarm-auth-invite")).toBe(false);',
    'await app.press("id:desktop-tour-connect-skip");',
    'await app.waitFor("id:desktop-tour-act-ready");',
    'await app.press("id:desktop-tour-step-tab-3");',
    'await app.press("id:desktop-tour-sync-login");',
    'await app.waitFor("id:settings-swarm-auth-invite");',
    `await app.type("id:settings-swarm-auth-invite", "yuri://login?issuer=${'a'.repeat(64)}&ticket=${'c'.repeat(64)}");`,
    'await app.press("id:settings-swarm-auth-submit");',
    'await app.waitFor("id:desktop-tour-act-ready");',
  ], 40000, ['camera.canScan'], 'windows');
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 45000);
engineTest('Windows OpenCode celebration fills the original chooser window', () => {
  const result = runSettingsEngineFixture(root, 'desktop-onboarding-fixture.tsx', 'tests/desktop-tour-provider-host.js', [
    'await app.waitFor("id:desktop-onboarding-chooser");',
    'const before = app.layout("id:desktop-onboarding-chooser");',
    'await app.waitFor("id:desktop-tour-opencode-ready");',
    'const ready = app.layout("id:desktop-tour-opencode-ready");',
    'expect([ready.x, ready.y, ready.width, ready.height]).toEqual([before.x, before.y, before.width, before.height]);',
  ], 40000, ['desktop.localServer.checkOpenCode'], 'windows');
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 45000);

engineTest('desktop tour retries a failed provider catalog and opens a new provider', () => {
  runProviderTour([
    'await app.press("id:desktop-tour-provider-catalog");',
    'await app.waitFor("id:settings-provider-list-retry");',
    'expect(app.texts()).toContain("OpenCode was not found. Check the installation path.");',
    'await app.press("id:settings-provider-list-retry");',
    'await app.waitFor("id:settings-provider-choice-example");',
    'await app.press("id:settings-provider-choice-example");',
    'await app.waitFor("id:integration-api-key");',
  ]);
}, 45000);

engineTest('desktop tour retains drafts on retry and clears them on provider switch', () => {
  runProviderTour([
    'await app.press("id:desktop-tour-provider-deepseek");',
    'await app.waitFor("id:integration-api-key");',
    'await app.waitFor("id:integration-retry");',
    'expect(app.texts()).toContain("OpenCode is not reachable");',
    'await app.type("id:integration-api-key", "discard");',
    'expect(app.shows("id:settings-feedback")).toBe(false);',
    'await app.press("id:integration-retry");',
    'await app.waitFor("id:integration-retry", {state:"gone"});',
    'expect(app.value("id:integration-api-key")).toBe("discard");',
    'await app.press("id:desktop-tour-provider-openai");',
    'await app.waitFor("id:integration-start-openai");',
    'expect(app.value("id:integration-api-key")).toBe("");',
    'await app.press("id:desktop-tour-provider-github-copilot");',
    'await app.waitFor("id:integration-start-github-copilot");',
    'expect(app.shows("id:integration-api-key")).toBe(false);',
  ]);
}, 45000);

engineTest('desktop tour key providers hide environment variables and save to the selected provider', () => {
  runProviderTour([
    ...['google', 'openrouter', 'ollama-cloud', 'anthropic'].flatMap(id => [
      `await app.press("id:desktop-tour-provider-${id}");`,
      'await app.waitFor("id:integration-api-key");',
      'expect(app.texts().join(" ")).not.toContain("FIXTURE_KEY");',
    ]),
    'await app.type("id:integration-api-key", "fixture");',
    'await app.press("id:integration-save-key");',
    'await app.waitFor("id:desktop-tour-awake");',
  ]);
}, 45000);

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
    'nsh/base': { Button: noop, Tab: noop, Tabs: noop },
    '../ui/src/lib/voice/speechSettings': { parseSpeechSettings: () => ({ configured: false }) },
    '../ui/src/lib/voice/volcengine-catalog': { VOLCENGINE_TTS_RESOURCES: [], VOLCENGINE_TTS_VOICES: [] },
    './assets/model-icons/doubao.svg': 'doubao.svg',
    './assets/provider-logos/magpie.svg': 'magpie.svg',
    './assistants-qr': { assistantQRMatrix: () => [[true]] },
    './branding': { YuriWordmark: noop },
    './Icon': { Icon: noop },
    './i18n': { t: (k: string) => k },
    './kit': { createInterval: () => {}, createScopeLane: () => ({ lane: () => null, current: () => false }), createStore: (v: unknown) => [v, () => {}] },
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
    './settings-swarm': { SettingsSwarm: noop },
    './settings-swarm-intro': { SyncIntro: noop, SyncLoginHelp: noop, SyncSecurity: noop },
    './settings-swarm-core': {
      classifySwarmLoginError: () => 'other',
      createSwarmSettingsController: () => ({
        state: () => ({ statusPhase: 'idle', status: null, loginTicket: null, pendingRequests: [], busyAction: null }),
        refreshStatus: async () => {},
        createLoginTicket: async () => ({ ticket: '', issuerId: '', expiresAt: 0 }),
        clearLoginTicket: () => {},
        approveJoinRequest: async () => {},
        rejectJoinRequest: async () => {},
        replaceLane: () => {},
        dispose: () => {},
      }),
      formatSwarmLoginLink: () => '',
      formatSwarmLoginRemaining: () => '0:00',
      isSwarmLoginTicketExpired: () => false,
      sanitizeSwarmLoginErrorMessage: () => '',
    },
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
      useDesktopWindowActions: () => mocks['./desktop-state'],
      desktopCurrentDirectory: () => '',
      desktopOpenNewSession: () => {},
      desktopOpenSettings: () => {},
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
      titleBarRightInset: () => 0,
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
    './assets/model-icons/gemini.png': 'gemini.png',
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
