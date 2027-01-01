import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import * as core from './usage-memory-core';
import { modelSelectionIssue } from './chat-models-helpers';

const localeState = vi.hoisted(() => ({ current: 'en' }));

vi.mock('./i18n', () => ({
  effectiveLocale: () => localeState.current,
}));

import { MEMORY_I18N_DICT, memoryT, type MemoryI18nKey } from './settings-memory-i18n';

const directory = path.dirname(fileURLToPath(import.meta.url));
const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type VNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function findByTestID(root: unknown, testID: string): VNode | null {
  if (!root || typeof root !== 'object') return null;
  if (Array.isArray(root)) {
    for (const item of root) {
      const hit = findByTestID(item, testID);
      if (hit) return hit;
    }
    return null;
  }
  const node = root as VNode;
  if (node.props?.testID === testID) return node;
  for (const child of node.children ?? []) {
    const hit = findByTestID(child, testID);
    if (hit) return hit;
  }
  return null;
}

function createReactiveRuntime() {
  let tracking: Set<() => void> | null = null;
  const cleanups: Array<() => void> = [];

  function signal<T>(initial: T) {
    let value = initial;
    const subs = new Set<() => void>();
    const read = () => {
      if (tracking) {
        for (const fn of tracking) subs.add(fn);
      }
      return value;
    };
    const set = (next: T) => {
      if (Object.is(value, next)) return;
      value = next;
      for (const fn of [...subs]) fn();
    };
    return Object.assign(read, { set });
  }

  function computed<T>(fn: () => T) {
    return fn;
  }

  function untracked<T>(fn: () => T): T {
    const prev = tracking;
    tracking = null;
    try {
      return fn();
    } finally {
      tracking = prev;
    }
  }

  function effect(fn: () => void) {
    const effectCleanups: Array<() => void> = [];
    let disposed = false;
    const run = () => {
      if (disposed) return;
      while (effectCleanups.length) effectCleanups.pop()!();
      const prev = tracking;
      const prevCleanupPush = currentCleanupPush;
      tracking = new Set([run]);
      currentCleanupPush = (c: () => void) => effectCleanups.push(c);
      try {
        fn();
      } finally {
        tracking = prev;
        currentCleanupPush = prevCleanupPush;
      }
    };
    cleanups.push(() => {
      disposed = true;
      while (effectCleanups.length) effectCleanups.pop()!();
    });
    run();
  }

  let currentCleanupPush: (fn: () => void) => void = fn => cleanups.push(fn);
  const cleanup = (fn: () => void) => currentCleanupPush(fn);

  const createStore = <T extends Record<string, unknown>>(initial: T) => {
    const sigs = Object.fromEntries(
      Object.entries(initial).map(([k, v]) => [k, signal(v)]),
    ) as Record<string, ReturnType<typeof signal>>;
    const getters = Object.fromEntries(Object.keys(initial).map(k => [k, () => sigs[k]!()]));
    const set = (keyOrPatch: string | Partial<T>, value?: unknown) => {
      if (typeof keyOrPatch === 'string') {
        sigs[keyOrPatch]!.set(value);
      } else {
        for (const [k, v] of Object.entries(keyOrPatch)) {
          if (k in sigs) sigs[k]!.set(v);
        }
      }
    };
    return [getters, set] as const;
  };

  return {
    signal,
    computed,
    effect,
    untracked,
    cleanup,
    createStore,
    dispose: () => {
      while (cleanups.length) cleanups.pop()!();
    },
  };
}

function createSetupHarness() {
  const rt = createReactiveRuntime();
  const notifyMemoryPolicyChanged = vi.fn();
  const jsx = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity),
  });

  const modules: Record<string, unknown> = {
    nsh: {
      cleanup: rt.cleanup,
      computed: rt.computed,
      effect: rt.effect,
      untracked: rt.untracked,
      Scroll: 'Scroll',
      Text: 'Text',
      View: 'View',
    },
    'nsh/base': { Button: 'Button' },
    './desktop-motion': { DesktopModalOverlay: 'DesktopModalOverlay' },
    './desktop-theme': {
      DESKTOP_BUTTON_ACTIVE_STYLE: {},
      desktopGlassDividerColor: () => '#333',
      desktopGlassModalStyle: () => ({}),
      desktopHeaderBarStyle: () => ({}),
      desktopIconButtonHoverStyle: () => ({}),
      desktopIconButtonStyle: () => ({}),
    },
    './Icon': { Icon: 'Icon' },
    './i18n': { t: (key: string) => key },
    './native-sheet': { NativeSheet: 'NativeSheet' },
    './settings-controls': {
      createStore: rt.createStore,
      SettingsActionButton: 'SettingsActionButton',
      SettingsGroup: 'SettingsGroup',
      SettingsRow: 'SettingsRow',
      SettingsSelectRow: 'SettingsSelectRow',
      settingsCanvasStyle: () => ({}),
      settingsPalette: () => ({
        label: '#fff',
        secondaryLabel: '#aaa',
        divider: '#333',
        inset: '#222',
        offlineBg: '#442',
        offlineText: '#fa0',
        badgeDot: '#f33',
      }),
      settingsType: () => ({}),
      settingsWideSurface: () => false,
      settingsRowGeometry: () => ({ paddingHorizontal: 15 }),
    },
    './settings-memory-i18n': { memoryT },
    './settings-memory-intro': { MemoryIntro: 'MemoryIntro' },
    './chat-models-helpers': { modelSelectionIssue },
    './settings-memory-model': { SettingsMemoryModelDraftPicker: 'SettingsMemoryModelDraftPicker' },
    './model-picker': { ModelPickerValidation: 'ModelPickerValidation' },
    './usage-memory-core': core,
    './usage-memory-runtime': { notifyMemoryPolicyChanged },
  };

  const output = ts.transpileModule(readFileSync(path.join(directory, 'settings-memory-setup.tsx'), 'utf8'), {
    fileName: 'settings-memory-setup.tsx',
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'jsx',
      jsxFragmentFactory: 'Fragment',
    },
  }).outputText;
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(output, {
    exports,
    jsx,
    If: 'If',
    Each: 'Each',
    Fragment: 'Fragment',
    require: (id: string) => {
      if (!(id in modules)) throw new Error(`Unexpected dependency: ${id}`);
      return modules[id];
    },
  });

  return {
    rt,
    MemorySetupFields: exports.MemorySetupFields as (props: Record<string, unknown>) => VNode,
    notifyMemoryPolicyChanged,
    dispose: rt.dispose,
  };
}

function createSettingsMemoryHarness(options: { desktop?: boolean } = {}) {
  const rt = createReactiveRuntime();
  const isDesktop = options.desktop ?? true;
  const policyVersion = rt.signal(0);
  const lifecycleSig = rt.signal<'active' | 'background'>('active');
  const runtimeEventHandlers: Array<{
    options: { events?: readonly string[]; active?: () => boolean; match?: (e: unknown) => boolean };
    handler: (events: readonly unknown[]) => void;
  }> = [];
  const intervals: Array<{
    fn: () => void;
    delay: number | (() => number | false | null | undefined);
    active?: () => boolean;
  }> = [];

  let requestImpl: (path: string, method?: string, body?: unknown) => Promise<unknown> = async () => ({});
  let opAlive = true;
  const opSig = rt.signal<{
    current: () => boolean;
    request: (path: string, method?: string, body?: unknown) => Promise<unknown>;
  } | null>({
    current: () => opAlive,
    request: (p, m, b) => requestImpl(p, m, b),
  });

  const jsx = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity),
  });

  const modules: Record<string, unknown> = {
    nsh: {
      cleanup: rt.cleanup,
      computed: rt.computed,
      effect: rt.effect,
      lifecycle: () => lifecycleSig(),
      platform: { desktop: isDesktop, os: isDesktop ? 'macos' : 'ios' },
      Scroll: 'Scroll',
      signal: rt.signal,
      Text: 'Text',
      untracked: rt.untracked,
      View: 'View',
      windowSize: () => ({ width: 1000, height: 700 }),
    },
    './confirm-dialog': { showNativeConfirm: vi.fn(async () => ({ action: 'confirm' })) },
    './Icon': { Icon: 'Icon' },
    './i18n': { t: (key: string) => key },
    './kit': {
      createRuntimeEvent: (opts: { events?: readonly string[]; active?: () => boolean; match?: (e: unknown) => boolean }, handler: (events: readonly unknown[]) => void) => {
        runtimeEventHandlers.push({ options: opts, handler });
      },
      createInterval: (fn: () => void, delay: number | (() => number | false | null | undefined), opts: { active?: () => boolean } = {}) => {
        intervals.push({ fn, delay, active: opts.active });
      },
    },
    './mobile-swarm-client': { inspectMobileSwarmCatalogRoutes: () => ({ readyRoutes: [] }) },
    './mobile-swarm-home': { isMobileSwarmConnected: () => false },
    './settings-controls': {
      createStore: rt.createStore,
      SettingsActionButton: 'SettingsActionButton',
      SettingsActionRow: 'SettingsActionRow',
      SettingsFeedback: 'SettingsFeedback',
      SettingsGroup: 'SettingsGroup',
      SettingsHeaderIconButton: 'SettingsHeaderIconButton',
      SettingsPageActions: 'SettingsPageActions',
      SettingsRow: 'SettingsRow',
      SettingsSheetLoading: 'SettingsSheetLoading',
      SettingsToggleRow: 'SettingsToggleRow',
      settingsCanvasStyle: () => ({}),
      settingsPageContent: () => ({}),
      settingsPageLifetime: () => ({
        current: () => opAlive,
        operation: opSig,
        ready: rt.signal(false),
        error: rt.signal(''),
        notice: rt.signal(''),
        busy: () => false,
      }),
      settingsPalette: () => ({
        accent: '#08f',
        onlineText: '#0a0',
        offlineText: '#fa0',
        badgeDot: '#f33',
        secondaryLabel: '#888',
      }),
      settingsPullToRefresh: (fn: () => void) => fn,
      settingsType: () => ({}),
      settingsWideSurface: () => false,
    },
    './settings-memory-i18n': { memoryT },
    './settings-memory-intro': { MemoryIntro: 'MemoryIntro' },
    './settings-memory-model': { SettingsMemoryModel: 'SettingsMemoryModel' },
    './settings-memory-setup': {
      MemorySetupDialog: 'MemorySetupDialog',
      MemoryOnboarding: 'MemoryOnboarding',
      memoryDaysLabel: (d: number | 'all') => String(d),
    },
    './settings-search-core': { createSettingsTargetNavigation: () => ({ onScroll: () => {}, reveal: () => {} }) },
    './settings-target': { SettingsTarget: 'SettingsTarget' },
    './navigation-inset': { androidNavigationHeaderTopInset: () => 0 },
    './state': {
      getNativeSwarmTransport: () => null,
      getSwarmServiceRouter: () => null,
      swarmStatus: () => null,
    },
    './usage-memory-core': core,
    './usage-memory-console': { MemoryRunConsole: 'MemoryRunConsole' },
    './usage-memory-host': {
      createDesktopMemorySourceBridge: () => ({ projectName: (id: string) => id, sourceTitle: () => '', openSource: async () => false }),
      createMobileMemorySourceBridge: () => ({ projectName: (id: string) => id, sourceTitle: () => '', openSource: async () => false }),
      mobileMemoryAccountKey: () => null,
    },
    './usage-memory-runtime': {
      memoryPolicyVersion: policyVersion,
      mobileMemoryRequest: () => (p: string, m?: string, b?: unknown) => requestImpl(p, m, b),
      notifyMemoryPolicyChanged: () => policyVersion.set(policyVersion() + 1),
    },
  };

  const output = ts.transpileModule(readFileSync(path.join(directory, 'settings-memory.tsx'), 'utf8'), {
    fileName: 'settings-memory.tsx',
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'jsx',
      jsxFragmentFactory: 'Fragment',
    },
  }).outputText;
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(output, {
    exports,
    jsx,
    If: 'If',
    Each: 'Each',
    Fragment: 'Fragment',
    require: (id: string) => {
      if (!(id in modules)) throw new Error(`Unexpected dependency: ${id}`);
      return modules[id];
    },
  });

  return {
    rt,
    SettingsMemory: exports.SettingsMemory as (props: Record<string, unknown>) => VNode,
    setRequestImpl: (fn: (path: string, method?: string, body?: unknown) => Promise<unknown>) => {
      requestImpl = fn;
    },
    emitTaskEvent: (type = 'yuri:tasks-changed') => {
      for (const sub of runtimeEventHandlers) {
        if (sub.options.active && !sub.options.active()) continue;
        const event = { key: 'global', type, directory: '', body: {} };
        if (sub.options.events && !sub.options.events.includes(type)) continue;
        if (sub.options.match && !sub.options.match(event)) continue;
        sub.handler([event]);
      }
    },
    intervalActive: () =>
      intervals.some(entry => {
        const ms = typeof entry.delay === 'function' ? entry.delay() : entry.delay;
        return (!entry.active || entry.active()) && typeof ms === 'number' && ms > 0;
      }),
    tickIntervals: () => {
      for (const entry of intervals) {
        const ms = typeof entry.delay === 'function' ? entry.delay() : entry.delay;
        if ((!entry.active || entry.active()) && typeof ms === 'number' && ms > 0) {
          entry.fn();
        }
      }
    },
    setLifecycle: (next: 'active' | 'background') => lifecycleSig.set(next),
    dispose: () => {
      opAlive = false;
      rt.dispose();
    },
  };
}

describe('settings-memory i18n and UI wiring contracts', () => {
  it('provides complete, non-placeholder translations for all 10 locales with matching placeholders', () => {
    const locales = ['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'fr', 'es', 'pl', 'pt-BR', 'uk'] as const;
    const enDict = MEMORY_I18N_DICT.en;
    const keys = Object.keys(enDict) as MemoryI18nKey[];
    expect(keys.length).toBeGreaterThan(15);

    for (const loc of locales) {
      const dict = MEMORY_I18N_DICT[loc];
      expect(dict, loc).toBeDefined();
      for (const key of keys) {
        expect(dict[key], `${loc}:${key}`).toBeTruthy();
        if (loc !== 'en') {
          expect(dict[key], `${loc}:${key} must be translated`).not.toBe(enDict[key]);
        }
        expect(dict[key].match(/\{\w+\}/g) ?? [], `${loc}:${key} placeholders`).toEqual(
          enDict[key].match(/\{\w+\}/g) ?? [],
        );
      }
    }

    localeState.current = 'zh-CN';
    expect(memoryT('days.30')).toBe('最近 30 天');
    expect(memoryT('setup.estimate.sessions', { count: 12 })).toContain('12');
    localeState.current = 'en';
    expect(memoryT('days.30')).toBe('Last 30 days');
  });

  it('wires SettingsMemory, SettingsMemorySetup, SettingsMemoryModel, and UsageMemory cleanly', () => {
    const settingsMemory = readFileSync(path.join(directory, 'settings-memory.tsx'), 'utf8');
    const settingsSetup = readFileSync(path.join(directory, 'settings-memory-setup.tsx'), 'utf8');
    const settingsModel = readFileSync(path.join(directory, 'settings-memory-model.tsx'), 'utf8');
    const usageMemory = readFileSync(path.join(directory, 'usage-memory.tsx'), 'utf8');

    expect(settingsMemory).toContain('id="memory.model"');
    expect(settingsMemory).toContain('<SettingsMemoryModel');
    expect(settingsModel).toContain('<ModelPicker');
    expect(settingsModel).toContain('testID="settings-memory-model"');
    expect(usageMemory).not.toMatch(/ModelPicker|memory-model-open/);

    expect(settingsSetup).toContain('SettingsMemoryModelDraftPicker');
    expect(settingsSetup).toContain('initializeMemory');
    expect(settingsSetup).toContain('DEFAULT_INITIAL_MEMORY_DAYS');
    expect(settingsSetup).toContain('DEFAULT_REENABLE_MEMORY_DAYS');

    expect(settingsMemory).toContain('<MemoryOnboarding');
    expect(usageMemory).toContain('<MemoryOnboarding');
    expect(usageMemory).not.toContain('memory-onboarding-settings');
    expect(settingsSetup).toContain('<SettingsGroup>');
    expect(settingsMemory).toContain('MemorySetupDialog');
    expect(settingsMemory).toContain('backfillsPath');
    expect(settingsMemory).toContain('commandMemoryBackfill');
    expect(settingsMemory).toContain('policyPath');
    expect(settingsMemory).toContain('yuri:tasks-changed');

    expect(usageMemory).toContain('MemorySetupDialog');
  });

  it('preserves requestId on retry for the same payload, rotates requestId when payload changes, and never submits on cancel', async () => {
    const harness = createSetupHarness();
    const initBodies: Array<{ days: unknown; selected: unknown; requestId: string }> = [];
    let failCount = 2;
    const onSuccess = vi.fn();
    const onCancel = vi.fn();

    const send = async (reqPath: string, _method?: string, body?: unknown) => {
      if (reqPath === core.modelPath) {
        return {
          selected: null,
          models: [
            { providerID: 'openai', modelID: 'gpt-5-mini', label: 'GPT-5 mini' },
            { providerID: 'anthropic', modelID: 'claude-haiku', label: 'Claude Haiku' },
          ],
        };
      }
      if (reqPath === core.initializePath) {
        initBodies.push(body as { days: unknown; selected: unknown; requestId: string });
        if (failCount-- > 0) throw new Error('transient_network');
        return { enabled: true, configured: true };
      }
      throw new Error(`Unexpected path: ${reqPath}`);
    };

    const tree = harness.MemorySetupFields({
      mode: 'initial',
      inline: true,
      desktop: true,
      send,
      onSuccess,
      onCancel,
    });
    await flush();

    expect(findByTestID(tree, 'settings-memory-setup-confirm')!.props.icon).toBe('memory');
    expect(findByTestID(tree, 'settings-memory-setup-confirm')!.props.desktopLarge).toBe(true);
    expect(findByTestID(tree, 'settings-memory-setup-days')!.props.description).toBe(memoryT('setup.field.rangeDescription'));

    // Cancel writes no policy
    (findByTestID(tree, 'settings-memory-setup-cancel')!.props.onPress as () => void)();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(initBodies).toHaveLength(0);

    // An untouched empty model must not silently opt into the summary model.
    const confirm = findByTestID(tree, 'settings-memory-setup-confirm')!.props.onPress as () => void;
    confirm();
    await flush();
    expect(initBodies).toHaveLength(0);

    // Pick model and submit twice with failure -> identical requestId reused
    (findByTestID(tree, 'settings-memory-setup-model')!.props.onChange as (next: core.ModelRef | null) => void)({
      providerID: 'openai',
      modelID: 'gpt-5-mini',
    });
    confirm();
    await flush();
    confirm();
    await flush();
    expect(initBodies).toHaveLength(2);
    expect(initBodies[0]!.requestId).toBe(initBodies[1]!.requestId);
    expect(initBodies[0]!.days).toBe(30);
    expect(onSuccess).not.toHaveBeenCalled();

    // Changing days generates a fresh requestId
    (findByTestID(tree, 'settings-memory-setup-days')!.props.onChange as (v: string) => void)('90');
    confirm();
    await flush();
    expect(initBodies).toHaveLength(3);
    expect(initBodies[2]!.days).toBe(90);
    expect(initBodies[2]!.requestId).not.toBe(initBodies[1]!.requestId);
    expect(onSuccess).toHaveBeenCalledWith({ enabled: true, configured: true });
    expect(harness.notifyMemoryPolicyChanged).toHaveBeenCalledTimes(1);
    harness.dispose();
  });

  it('blocks submission when model load fails (including initial) or when selected model is unavailable', async () => {
    // 1. Initial mode with failed GET /knowledge/model must NOT submit null silently
    const h1 = createSetupHarness();
    const initialCalls: Array<{ path: string; method?: string }> = [];
    const tree1 = h1.MemorySetupFields({
      mode: 'initial',
      desktop: true,
      send: async (reqPath: string, method?: string) => {
        initialCalls.push({ path: reqPath, method });
        if (reqPath === core.modelPath) throw new Error('offline');
        return { enabled: true, configured: true };
      },
      onSuccess: vi.fn(),
    });
    await flush();
    (findByTestID(tree1, 'settings-memory-setup-confirm')!.props.onPress as () => void)();
    await flush();
    expect(initialCalls.filter(c => c.method === 'POST')).toHaveLength(0);
    h1.dispose();

    // 2. Unavailable selected model must stay selected and block submit until cleared or replaced
    const h2 = createSetupHarness();
    const initPosts: unknown[] = [];
    const unavailable = { providerID: 'openai', modelID: 'removed-model' };
    const tree2 = h2.MemorySetupFields({
      mode: 'reenable',
      desktop: true,
      send: async (reqPath: string, method?: string, body?: unknown) => {
        if (reqPath === core.modelPath) {
          return {
            selected: unavailable,
            models: [{ providerID: 'openai', modelID: 'gpt-5-mini', label: 'GPT-5 mini' }],
          };
        }
        if (method === 'POST') initPosts.push(body);
        return { enabled: true, configured: true };
      },
      onSuccess: vi.fn(),
    });
    await flush();

    // Attempt submit while selected model is unavailable -> blocked
    (findByTestID(tree2, 'settings-memory-setup-confirm')!.props.onPress as () => void)();
    await flush();
    expect(initPosts).toHaveLength(0);

    // Clear selection to follow summary (null) -> now allowed with default reenable days=0
    (findByTestID(tree2, 'settings-memory-setup-model')!.props.onChange as (next: core.ModelRef | null) => void)(null);
    (findByTestID(tree2, 'settings-memory-setup-confirm')!.props.onPress as () => void)();
    await flush();
    expect(initPosts).toHaveLength(1);
    expect(initPosts[0]).toMatchObject({ days: 0, selected: null });
    h2.dispose();
  });

  it('recovers loading/submitting after temporary inactivity and ignores stale fetches/submits on mode or source switch', async () => {
    const h = createSetupHarness();
    const active = h.rt.signal(true);
    const sourceKey = h.rt.signal('source-A');
    const mode = h.rt.signal<'initial' | 'reenable'>('initial');
    const modelA = deferred<unknown>();
    const submit1 = deferred<unknown>();
    const submit2 = deferred<unknown>();
    const onSuccess = vi.fn();
    const postCalls: Array<{ source: string; body: { requestId: string; days: unknown } }> = [];

    let submitCount = 0;
    const send = async (reqPath: string, _method?: string, body?: unknown) => {
      const src = sourceKey();
      if (reqPath === core.modelPath) {
        if (src === 'source-A') return modelA.promise;
        return { selected: null, models: [{ providerID: 'openai', modelID: 'gpt-5-mini', label: 'GPT-5 mini' }] };
      }
      postCalls.push({ source: src, body: body as { requestId: string; days: unknown } });
      submitCount += 1;
      if (submitCount === 1) return submit1.promise;
      if (submitCount === 2) return submit2.promise;
      return { enabled: true, configured: true };
    };

    const tree = h.MemorySetupFields({
      get mode() {
        return mode();
      },
      desktop: true,
      send,
      active: () => active(),
      sourceKey: () => sourceKey(),
      onSuccess,
    });
    await flush();

    // 1. Temporarily inactive while GET /knowledge/model is in flight -> must not get stuck in modelsLoading
    active.set(false);
    modelA.resolve({ selected: null, models: [{ providerID: 'openai', modelID: 'gpt-5-mini', label: 'GPT-5 mini' }] });
    await flush();

    active.set(true);
    await flush();
    const confirm = findByTestID(tree, 'settings-memory-setup-confirm')!.props.onPress as () => void;
    // Explicitly opt into the summary model.
    (findByTestID(tree, 'settings-memory-setup-model')!.props.onChange as (next: core.ModelRef | null) => void)(null);
    confirm();
    await flush();
    expect(postCalls).toHaveLength(1);

    // 2. Temporarily inactive while POST /knowledge/initialize rejects -> must not get stuck in submitting, and retry reuses requestId
    active.set(false);
    submit1.reject(new Error('network_blip'));
    await flush();

    active.set(true);
    await flush();
    confirm();
    await flush();
    expect(postCalls).toHaveLength(2);
    expect(postCalls[1]!.body.requestId).toBe(postCalls[0]!.body.requestId);

    // 3. Switch source while submit2 is still in flight -> stale submit2 resolution is ignored and source-B works cleanly
    sourceKey.set('source-B');
    await flush();
    submit2.resolve({ enabled: true, configured: true });
    await flush();
    expect(onSuccess).not.toHaveBeenCalled();

    // Switch mode on source-B -> resets days to 0 and submits with a new requestId
    mode.set('reenable');
    await flush();
    confirm();
    await flush();
    expect(postCalls).toHaveLength(3);
    expect(postCalls[2]!.body.days).toBe(0);
    expect(postCalls[2]!.body.requestId).not.toBe(postCalls[1]!.body.requestId);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    h.dispose();
  });

  it('refreshes active backfills via events and fallback interval without overlapping requests and stops on completion or leave', async () => {
    const h = createSettingsMemoryHarness({ desktop: true });
    const active = h.rt.signal(true);
    let backfillCalls = 0;
    let firstBackfill: ReturnType<typeof deferred<unknown>> | null = null;
    let batchState: core.MemoryBackfillState = 'running';
    let completed = 3;

    h.setRequestImpl(async reqPath => {
      if (reqPath === core.policyPath) return { enabled: true, configured: true };
      if (reqPath === core.backfillsPath) {
        backfillCalls += 1;
        if (backfillCalls === 2 && firstBackfill) return firstBackfill.promise;
        return {
          batches: [
            {
              id: 'b1',
              revision: backfillCalls,
              days: 30,
              state: batchState,
              completed,
              total: 10,
              updatedAt: 1000 + backfillCalls,
            },
          ],
        };
      }
      return {};
    });

    h.SettingsMemory({
      page: 'memory',
      get active() {
        return active();
      },
      onOpen: vi.fn(),
    });
    await flush();
    expect(backfillCalls).toBe(1);
    expect(h.intervalActive()).toBe(true);

    // Trigger event while an in-flight backfill load is running -> coalesce without overlapping concurrent GETs
    firstBackfill = deferred<unknown>();
    h.emitTaskEvent('yuri:tasks-changed');
    expect(backfillCalls).toBe(2);
    h.emitTaskEvent('yuri:tasks-changed');
    h.tickIntervals();
    expect(backfillCalls).toBe(2);

    // Resolve in-flight load -> queued event performs one trailing refresh, now returning completed
    batchState = 'completed';
    completed = 10;
    firstBackfill.resolve({
      batches: [{ id: 'b1', revision: 2, days: 30, state: 'running', completed: 7, total: 10, updatedAt: 2000 }],
    });
    await flush();
    expect(backfillCalls).toBe(3);

    // Once completed, fallback interval must stop immediately
    expect(h.intervalActive()).toBe(false);

    // Leaving page stops active refresh completely
    active.set(false);
    h.emitTaskEvent('yuri:tasks-changed');
    await flush();
    expect(backfillCalls).toBe(3);
    h.dispose();
  });
});
