import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

const root = path.dirname(fileURLToPath(import.meta.url));

type Node = {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
};

function makeSignal<T>(initial: T) {
  let value = initial;
  const read = () => value;
  read.set = (next: T) => { value = next; };
  return read;
}

function compileTsx(filename: string, append = '') {
  const source = readFileSync(path.join(root, filename), 'utf8') + append;
  const lazy: ts.TransformerFactory<ts.SourceFile> = context => file => {
    const visit: ts.Visitor = node => {
      const next = ts.visitEachChild(node, visit, context);
      if (!ts.isCallExpression(next) || !ts.isIdentifier(next.expression) || next.expression.text !== 'h') return next;
      const [type, props, ...children] = next.arguments;
      const getters = props && ts.isObjectLiteralExpression(props)
        ? ts.factory.updateObjectLiteralExpression(props, props.properties.map(property => (
          ts.isPropertyAssignment(property)
            ? ts.factory.createGetAccessorDeclaration(undefined, property.name, [], undefined, ts.factory.createBlock([ts.factory.createReturnStatement(property.initializer)]))
            : property
        )))
        : props;
      return ts.factory.updateCallExpression(next, next.expression, next.typeArguments, [type, getters, ...children]);
    };
    return ts.visitNode(file, visit) as ts.SourceFile;
  };
  return ts.transpileModule(source, {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'h',
      jsxFragmentFactory: 'Fragment',
      target: ts.ScriptTarget.ES2023,
    },
    transformers: { after: [lazy] },
  }).outputText;
}

function createRuntime(modules: Record<string, unknown>) {
  const Fragment = 'Fragment';
  const If = (props: Record<string, unknown>) => props.when ? (typeof props.children === 'function' ? props.children(() => props.when) : props.children) : props.else;
  const Each = (props: Record<string, unknown>) => {
    const items = (props.of as unknown[]) ?? [];
    const render = props.children as (item: () => unknown, index: () => number) => unknown;
    return {
      type: Fragment,
      props: {},
      children: items.map((value, index) => render(() => value, () => index)),
    };
  };
  const h = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Node => {
    const bag = props ?? {};
    if (!Object.prototype.hasOwnProperty.call(bag, 'children')) {
      Object.defineProperty(bag, 'children', {
        enumerable: true,
        configurable: true,
        value: children.length === 1 ? children[0] : children,
      });
    }
    return { type, props: bag, children };
  };
  const collect = (value: unknown): Node[] => {
    if (!value || typeof value !== 'object') return [];
    if (Array.isArray(value)) return value.flatMap(collect);
    const node = value as Node;
    if (typeof node.type === 'function') {
      return collect((node.type as (props: Record<string, unknown>) => unknown)(node.props));
    }
    return [node, ...node.children.flatMap(collect)];
  };
  const run = <T extends Record<string, unknown>>(filename: string, append = ''): T => {
    const exports: Record<string, unknown> = {};
    vm.runInNewContext(compileTsx(filename, append), {
      exports,
      h,
      Fragment,
      If,
      Each,
      require(id: string) {
        if (id === './appearance-colors') return modules.nsh;
        if (id === './wide-layout') return { paneSize: () => ({ width: 390, height: 844 }) };
        if (id === './usage-quota-grid') return run('usage-quota-grid.tsx');
        if (id in modules) return modules[id];
        if (id === './kit' || id === './kit/store' || id === './kit/primitives' || id === './kit/scope') {
          const nshMod = modules.nsh as Record<string, unknown> | undefined;
          const sig = (nshMod?.signal as typeof makeSignal) ?? makeSignal;
          const lc = (nshMod?.lifecycle as (() => string) | undefined) ?? (() => 'active');
          const createStore = <T extends Record<string, unknown>>(init: T) => {
            const st: Record<string, ReturnType<typeof makeSignal>> = {};
            for (const k of Object.keys(init)) st[k] = sig(init[k]);
            const set = (k: string | Partial<T>, v?: unknown) => {
              if (typeof k === 'string') { const cur = st[k](); st[k].set(typeof v === 'function' ? (v as (p: unknown) => unknown)(cur) : v); }
              else if (k && typeof k === 'object') for (const [p, val] of Object.entries(k)) st[p]?.set(val);
            };
            return [st, Object.assign(set, { reset: () => {}, peek: () => init })] as const;
          };
          return {
            createStore,
            createKeySet: () => { const s = new Set<string>(); return { has: (k: string) => s.has(k), peekHas: (k: string) => s.has(k), values: () => [...s], size: () => s.size, add: (k: string) => s.add(k), delete: (k: string) => s.delete(k), toggle: (k: string) => (s.has(k) ? (s.delete(k), false) : (s.add(k), true)), clear: () => s.clear() }; },
            createActive: (fn: () => boolean = () => true) => () => fn() && lc() === 'active',
            createTimeout: () => ({ schedule: () => {}, clear: () => {}, active: () => false }),
            createInterval: () => {},
            createRuntimeEvent: () => {},
            createPullToRefresh: () => ({ refreshing: () => false, trigger: async () => {}, onScrollDragEnd: () => {} }),
            createToastSignal: (fn: () => unknown) => fn,
            createScopeLane: () => ({ lane: () => null, current: () => modules.laneCurrent === true, displayCurrent: () => true, active: () => false, identityKey: '', capture: () => { throw new Error('stale'); }, onRetire: () => () => {}, onLane: () => () => {} }),
            queryClient: { invalidateQueries: () => {}, subscribe: () => () => {} },
          };
        }
        if (id === './assets/assistant-wallpaper/telegram-pattern.png') return 'telegram-pattern.png';
        if (id === '../ui/src/lib/usage/seriesColors') return { USAGE_BRAND_SERIES_COLORS: ['#2563eb'], usageSeriesColor: () => '#2563eb' };
        if (id === './glass-surface') return { hasMacGlass: () => false, androidGlass: () => false, androidHeaderBlur: () => false, androidGlassFinish: () => ({}), androidGlassSelectionFill: () => '' };
        if (id === './desktop-theme') return {
          desktopPalette: () => ({ foreground: '#111', mutedForeground: '#666', border: '#ddd', accent: '#eee', primary: '#2563eb', background: '#fff', card: '#fff', destructive: '#dc2626', success: '#16a34a', warning: '#ca8a04' }),
          desktopGlassHoverFill: () => 'rgba(0,0,0,0.05)',
          desktopGlassActiveFill: () => 'rgba(0,0,0,0.1)',
          desktopGlassDividerColor: () => 'rgba(0,0,0,0.1)',
          desktopGlassInsetFill: () => 'rgba(0,0,0,0.03)',
          desktopGlassPopoverStyle: () => ({}),
          desktopColorWithAlpha: (c: string) => c,
        };
        throw new Error(`Unexpected import "${id}" in ${filename}`);
      },
    });
    return exports as T;
  };
  return { run, collect };
}

describe('NSH infinite animation and shader lifecycle gating', () => {
  it('gates AssistantProcessing pulse dots on active, lifecycle, and reduceMotion, and resumes when visible', () => {
    let appLifecycle = 'active';
    let reduced = false;
    const { run, collect } = createRuntime({
      nsh: {
        colorScheme: () => 'dark',
        computed: (fn: () => unknown) => fn,
        Image: 'Image',
        lifecycle: () => appLifecycle,
        locale: () => 'en',
        platform: { os: 'ios' },
        reduceMotion: () => reduced,
        safeArea: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
        signal: makeSignal,
        Text: 'Text',
        token: () => '#888888',
        View: 'View',
        windowSize: () => ({ width: 390, height: 844 }),
      },
      './assets/assistant-wallpaper/telegram-pattern.svg': 'pattern.svg',
      './appearance': { nativeAgentPaletteTokens: () => ({}), nativeChatTextStyle: () => ({}) },
      './assistants-presentation': { assistantPanelColor: () => '#111111' },
      './assistants-avatar-live': { AssistantAvatar: 'AssistantAvatar', StaticAssistantAvatar: 'StaticAssistantAvatar' },
      './i18n': { language: () => 'en', t: (key: string) => key },
      './model': { text: (v: unknown) => String(v ?? '') },
      './transcript-time-core': { createNativeContactDateFormatter: () => () => '' },
      './chat-header': { ChatHeaderBack: 'ChatHeaderBack' },
      './chat-header-layout': { androidChatHeaderLayout: { edge: 0, button: 0 }, chatHeaderLayout: { edge: 0, button: 0 } },
    });
    const mod = run<{ AssistantProcessing: (props: { bot: Record<string, unknown>; active: boolean }) => Node }>('assistants-workspace.tsx');
    const dotAnimations = (active: boolean) =>
      collect(mod.AssistantProcessing({ bot: { id: 'b1' }, active }))
        .map(node => (node.props.style as Record<string, unknown> | undefined)?.animationName)
        .filter(Boolean);

    expect(dotAnimations(true)).toEqual(['pulse', 'pulse', 'pulse']);
    expect(dotAnimations(false)).toEqual(['none', 'none', 'none']);

    appLifecycle = 'background';
    expect(dotAnimations(true)).toEqual(['none', 'none', 'none']);

    appLifecycle = 'active';
    reduced = true;
    expect(dotAnimations(true)).toEqual(['none', 'none', 'none']);

    reduced = false;
    expect(dotAnimations(true)).toEqual(['pulse', 'pulse', 'pulse']);
  });

  it('gates schedules RunCard, LoadingIcon, and History loadingMore animations on active/current and lifecycle', () => {
    let appLifecycle = 'active';
    let reduced = false;
    let historyCurrent = true;
    let historyLoadingMore = true;
    const { run, collect } = createRuntime({
      nsh: {
        cleanup: () => {},
        colorScheme: () => 'dark',
        computed: (fn: () => unknown) => fn,
        effect: () => {},
        host: { on: () => () => {} },
        lifecycle: () => appLifecycle,
        List: 'List',
        locale: () => 'en',
        platform: { os: 'ios' },
        reduceMotion: () => reduced,
        Scroll: 'Scroll',
        signal: makeSignal,
        Text: 'Text',
        token: () => '#888888',
        untracked: <T>(fn: () => T) => fn(),
        View: 'View',
      },
      'nsh/base': { AlertDialog: {}, Button: 'Button', TextView: 'TextView' },
      './navigation-page': { NavPage: 'NavPage' },
      './Icon': { Icon: 'Icon' },
      './navigation-actions': { navigationIconActionClass: () => '' },
      './outer-header': { createOuterHeaderCollapse: () => ({ onScroll: () => {}, reset: () => {} }), OuterHeader: 'OuterHeader', outerHeaderOverlap: () => ({}) },
      './outer-header-core': { outerHeaderContentTop: () => 0 },
      '../ui/src/mobile/mobileTabHeaderGeometry': { mobileTabHeader: { actionSize: 36 } },
      './i18n': { language: () => 'en', t: (key: string) => key },
      './appearance': {
        nativeAgentPaletteTokens: () => ({}),
        nativeCodeTextViewStyles: () => ({}),
        nativeDensity: () => ({ scale: 1, settings: { row: {}, rowValue: {}, rowColumns: {}, rowCopy: {}, groupCaption: {} }, pages: { scheduledHistory: { paddingTop: 0 }, scheduledTasks: {} } }),
      },
      './model': { record: (v: unknown) => (v && typeof v === 'object' ? v : {}), runtimeEventFrom: () => null, text: (v: unknown) => String(v ?? '') },
      './state': { app: { projects: () => [], tasks: () => [], connection: () => null }, epoch: () => 1 },
      './page-operations': { createPageOperations: () => ({ current: () => true, capture: () => ({ current: () => true }), onRetire: () => {} }) },
      './read-swr': { createReadSWR: () => ({ load: async () => {}, invalidate: () => {}, suspend: () => {} }) },
      './schedules-script': { foldRuns: (runs: unknown[]) => runs.map(head => ({ head, runs: [head] })), runStatusLabel: () => 'running', skipReasonText: () => '' },
      './schedules-script-ui': { ScheduleRunGroupDetail: 'ScheduleRunGroupDetail' },
      './schedules-state': {
        isScriptRun: () => false,
        createScheduledCatalog: () => ({}),
        createScheduledHistory: () => ({
          current: () => historyCurrent,
          runs: () => [{ id: 'r1', taskName: 'Daily', status: 'running', projectId: 'p1', startedAt: 1000, trigger: 'schedule' }],
          loaded: () => true,
          complete: () => false,
          loading: () => false,
          loadingMore: () => historyLoadingMore,
          error: () => '',
          revalidate: async () => {},
          load: async () => {},
          retry: async () => {},
          invalidate: () => {},
        }),
        scheduledRunTarget: () => null,
        scheduledStatusLabel: (status: string) => status,
        scheduleSummary: () => '',
        sortScheduledTasks: (v: unknown[]) => v,
        taskIdentity: () => ({}),
        taskKey: () => 'k',
      },
      './features-history': { ScheduledHistoryEmpty: 'ScheduledHistoryEmpty' },
      './assistants-avatar-live': { AssistantAvatar: 'AssistantAvatar' },
      './assistants-core': { assistantContacts: () => ({}), readAssistantSnapshot: async () => ({}), snapshotBots: () => [] },
      '../ui/src/lib/scheduledTaskRunDuration': { formatCompactRunDuration: () => '5s', resolveRunDurationMs: () => 5000 },
      './projects-icon': { NativeProjectIcon: 'NativeProjectIcon' },
      './projects-presentation': { configuredProjectIcon: () => undefined },
      './mobile-press-motion': { mobilePressClass: () => '', mobilePressTransition: () => ({}), mobilePressActiveStyle: () => ({}) },
      './native-action-menu': { NativeActionMenuButton: 'NativeActionMenuButton' },
      './settings-controls': {
        SettingsFeedback: 'SettingsFeedback',
        SettingsGroup: 'SettingsGroup',
        SettingsRow: 'SettingsRow',
        SettingsValue: 'SettingsValue',
        settingsActionCompact: '',
        settingsCanvasStyle: () => ({}),
        settingsCardStyle: () => ({}),
        settingsPageContent: () => ({ gap: 0 }),
        settingsPalette: () => ({ canvas: '#000', secondaryLabel: '#999' }),
        settingsSegmentedOption: () => ({}),
        settingsSegmentedText: () => ({}),
        settingsSegmentedTrack: () => ({}),
        settingsType: () => ({}),
      },
      '../ui/src/lib/theme/themes/yuri-2-dark.json': { default: { colors: { status: { success: '#0f0', error: '#f00', warning: '#ff0' } } } },
      '../ui/src/lib/theme/themes/yuri-2-light.json': { default: { colors: { status: { success: '#0f0', error: '#f00', warning: '#ff0' } } } },
      './confirm-dialog': { showNativeConfirm: () => {} },
    });

    const mod = run<{
      RunCard: (props: Record<string, unknown>) => Node;
      LoadingIcon: (props: { name: 'calendar-schedule' | 'history'; busy: boolean; active?: boolean }) => Node;
      History: (props: Record<string, unknown>) => Node;
    }>('schedules.tsx', '\nexport { RunCard, LoadingIcon, History };');

    const taskRun = { id: 'r1', taskName: 'Daily', status: 'running', projectId: 'p1', startedAt: 1000, trigger: 'schedule' };
    const hasSpin = (nodes: Node[]) => nodes.some(node => node.props.class === 'animate-spin');

    expect(hasSpin(collect(mod.RunCard({ run: taskRun, started: '10:00', now: 2000, current: () => true, onOpenSession: () => {} })))).toBe(true);
    expect(hasSpin(collect(mod.RunCard({ run: taskRun, started: '10:00', now: 2000, current: () => false, onOpenSession: () => {} })))).toBe(false);
    reduced = true;
    expect(hasSpin(collect(mod.RunCard({ run: taskRun, started: '10:00', now: 2000, current: () => true, onOpenSession: () => {} })))).toBe(false);
    reduced = false;

    const loadingStyle = (props: { busy: boolean; active?: boolean }) =>
      collect(mod.LoadingIcon({ name: 'calendar-schedule', ...props }))[0]?.props.style as Record<string, unknown>;
    expect(loadingStyle({ busy: true, active: true }).animationName).toBe('pulse');
    expect(loadingStyle({ busy: true, active: false }).animationName).toBe('none');
    appLifecycle = 'background';
    expect(loadingStyle({ busy: true, active: true }).animationName).toBe('none');
    appLifecycle = 'active';
    expect(loadingStyle({ busy: true, active: true }).animationName).toBe('pulse');

    const footerSpin = (active: boolean) => {
      const listNode = collect(mod.History({ active, onOpenSession: () => {} })).find(node => node.type === 'List')!;
      const footerFn = listNode.props.footer as () => Node;
      return hasSpin(collect(footerFn()));
    };
    expect(footerSpin(true)).toBe(true);
    expect(footerSpin(false)).toBe(false);
    appLifecycle = 'background';
    expect(footerSpin(true)).toBe(false);
    appLifecycle = 'active';
    expect(footerSpin(true)).toBe(true);
    historyCurrent = false;
    expect(footerSpin(true)).toBe(false);
    historyCurrent = true;
    historyLoadingMore = false;
    expect(footerSpin(true)).toBe(false);
  });

  it('gates UsageRingGrid and ChatSessionUsage spinners on active, lifecycle, and reduceMotion', () => {
    let appLifecycle = 'active';
    let reduced = false;
    const baseNsh = {
      colorScheme: () => 'dark',
      computed: (fn: () => unknown) => fn,
      Image: 'Image',
      lifecycle: () => appLifecycle,
      locale: () => 'en',
      reduceMotion: () => reduced,
      signal: makeSignal,
      Text: 'Text',
      token: () => '#888888',
      View: 'View',
    };
    const ringRuntime = createRuntime({
      nsh: baseNsh,
      'nsh/base': { Button: 'Button' },
      '../ui/src/lib/theme/themes/yuri-2-dark.json': { default: { colors: { status: { warning: '#ff0' } } } },
      '../ui/src/lib/theme/themes/yuri-2-light.json': { default: { colors: { status: { warning: '#ff0' } } } },
      './Icon': { Icon: 'Icon' },
      './usage-ring-core': {
        buildUsageRingSections: () => [{
          heading: 'Account A',
          refreshKey: 'k1',
          rings: [],
          overflowRows: [],
          stale: false,
        }],
        MOBILE_MAX_RINGS: 3,
        RING_SIZE: 40,
        usageRingResetSummary: () => '',
        usageRingSvgDataUri: () => 'data:image/svg+xml,',
      },
    });
    const ringMod = ringRuntime.run<{ UsageRingGrid: (props: Record<string, unknown>) => Node }>('usage-ring-grid.tsx');

    const ringSpins = (active?: boolean) => ringRuntime.collect(ringMod.UsageRingGrid({
      items: [],
      displayMode: 'usage',
      formatReset: () => '',
      resetsAt: (w: string) => w,
      staleLabel: 'stale',
      canRefreshSection: () => true,
      isSectionRefreshing: () => true,
      onRefreshSection: () => {},
      active,
    })).some(node => node.props.class === 'animate-spin');

    expect(ringSpins(undefined)).toBe(true);
    expect(ringSpins(true)).toBe(true);
    expect(ringSpins(false)).toBe(false);
    appLifecycle = 'background';
    expect(ringSpins(true)).toBe(false);
    appLifecycle = 'active';
    reduced = true;
    expect(ringSpins(true)).toBe(false);
    reduced = false;
    expect(ringSpins(true)).toBe(true);

    const sessionRuntime = createRuntime({
      './mobile-press-motion': { mobilePressClass: () => '' },
      nsh: baseNsh,
      'nsh/base': { Button: 'Button' },
      '../ui/src/lib/time-format-core': { formatTimeForLocale: () => '' },
      './chat-header-quota': { headerQuotaReset: () => '' },
      './chat-header-provider-logo': { HeaderProviderLogo: 'HeaderProviderLogo' },
      './Icon': { Icon: 'Icon' },
      './i18n': { language: () => 'en', t: (key: string) => key },
      './settings-controls': { SettingsErrorToast: 'SettingsErrorToast' },
      './settings-usage-quota': { createUsageQuotaHelpers: () => ({ formatWindowLabel: (v: string) => v, isUnlimitedOnly: () => false }) },
      './usage-ring-grid': { UsageRingGrid: ringMod.UsageRingGrid },
      './error-notice': { NativeToast: 'NativeToast' },
    });
    const sessionMod = sessionRuntime.run<{ ChatSessionUsage: (props: Record<string, unknown>) => Node }>('chat-session-usage.tsx');

    const countSpins = (active: boolean) => sessionRuntime.collect(sessionMod.ChatSessionUsage({
      active,
      onRefresh: async () => {},
      onRefreshMagpieItem: async () => true,
      snapshot: {
        loading: true,
        loaded: false,
        displayMode: 'usage',
        timeFormat: 'auto',
        errors: [],
        refreshingKeys: ['g1', 'k1'],
        groups: [{
          id: 'p1',
          name: 'Provider',
          refreshKey: 'g1',
          rows: [{ key: 'w1', label: '5h', window: {} }],
        }],
      },
    })).filter(node => node.props.class === 'animate-spin').length;

    expect(countSpins(true)).toBe(2);
    expect(countSpins(false)).toBe(0);
    appLifecycle = 'background';
    expect(countSpins(true)).toBe(0);
    appLifecycle = 'active';
    expect(countSpins(true)).toBe(2);
  });

  it('gates UsageInsightsPage refreshIcon, itemRefreshButton, and SettingsSheetLoading on active and lifecycle', () => {
    let appLifecycle = 'active';
    let reduced = false;
    let refreshingItems: Record<string, boolean> = { 'src1\0openai\0': true };
    const { run, collect } = createRuntime({
      laneCurrent: true,
      './usage-dashboard': { UsageDashboard: 'UsageDashboard' },
      './usage-memory-host': { MobileMemory: 'MobileMemory', mobileMemoryAccountKey: () => null },
      './native-select': { NativeSelect: 'NativeSelect' },
      './usage-dashboard-core': { compactQuotaTitle: () => 'OpenAI', quotaSummaries: () => [], quotaCardWidth: () => '100%', quotaAccountSubtitle: () => ({ identity: '', extra: '' }) },
      './usage-order': { createUsageOrderScroll: () => ({ dragging: () => false }), createUsageOrder: () => ({ Item: ({children}: {children: (handle: null) => Node}) => children(null) }) },
      './usage-ring-core': {},
      '../ui/src/lib/quota/magpieRefresh': { isMagpieTargetRefreshing: () => !!refreshingItems['src1\0openai\0'] },
      nsh: {
        token: () => '#333',
        Canvas: 'Canvas',
        cleanup: () => {},
        colorScheme: () => 'dark',
        computed: (fn: () => unknown) => fn,
        createAnimatedValue: (value = 0) => ({
          set: () => {},
          interpolate: () => value,
        }),
        effect: () => {},
        lifecycle: () => appLifecycle,
        locale: () => 'en',
        PanResponder: { create: () => ({ panHandlers: {} }) },
        platform: { os: 'ios', version: '26' },
        reduceMotion: () => reduced,
        Scroll: 'Scroll',
        signal: makeSignal,
        Text: 'Text',
        untracked: <T>(fn: () => T) => fn(),
        View: 'View',
        windowSize: () => ({ width: 390, height: 844 }),
      },
      'nsh/base': { Button: 'Button' },
      './i18n': { language: () => 'en', t: (key: string) => key },
      './appearance': { nativeTimeFormat: () => 'auto' },
      './chat-haptics': { chatPressFeedback: () => {} },
      './Icon': { Icon: 'Icon' },
      './usage-brand-mark': { UsageBrandTile: 'UsageBrandTile' },
      './usage-currency': { loadUsageCurrencyPreference: async () => {}, setUsageDisplayCurrency: () => {}, usageDisplayCurrency: () => 'USD' },
      './usage-insights-cache': { createHostUsageQuotaCache: () => null, loadUsageInsightsCache: async () => {}, readCachedUsageAnalytics: () => null, readCachedUsageQuota: () => null, usageHostCacheKeyFromLane: () => 'id', writeCachedUsageAnalytics: () => {}, writeCachedUsageQuota: () => {} },
      './native-sheet': { NativeSheet: 'NativeSheet' },
      './navigation-actions': { navigationIconActionClass: () => '' },
      './outer-header': { createOuterHeaderCollapse: () => ({ progress: () => 0, onScroll: () => {}, reset: () => {} }), hasNativeOuterHeaderEdge: () => false, OuterHeader: 'OuterHeader', OuterHeaderAction: 'OuterHeaderAction', outerHeaderOverlap: () => ({}) },
      './outer-header-core': { outerHeaderContentTop: () => 0, outerHeaderHeight: () => 0 },
      '../ui/src/mobile/mobileTabHeaderGeometry': { mobileTabHeader: { expandedShift: 10 }, mobileTabHeaderMotion: () => ({ progress: 0, translateY: 10, titleScale: 1, actionsScale: 1 }) },
      '../ui/src/lib/time-format-core': { formatTimeForLocale: () => '' },
      './settings-controls': {
        SettingsErrorToast: 'SettingsErrorToast',
        SettingsPageActions: 'SettingsPageActions',
        SettingsSheetLoading: (props: { active?: boolean }) => ({
          type: 'View',
          props: { testID: 'usage-sheet-loading', class: props.active !== false && appLifecycle === 'active' && !reduced ? 'animate-spin' : undefined },
          children: [],
        }),
        settingsPageContent: () => ({ paddingTop: 0, paddingBottom: 0 }),
        settingsPageLifetime: (active: () => boolean) => ({
          identityKey: 'id',
          current: () => active(),
          operation: () => ({ current: () => active(), request: async () => ({}) }),
          observeOperation: () => () => {},
        }),
        settingsPullToRefresh: () => () => {},
      },
      './settings-usage-quota': { createUsageQuotaHelpers: () => ({ formatWindowLabel: (v: string) => v, formatQuotaResetLabel: () => '' }) },
      './settings-usage-core': { usageValueLabel: () => '', lowQuotaPercent: () => 20 },
      '../ui/src/lib/quota/compactValueLabel': { formatCompactQuotaValueLabel: () => '' },
      './usage-insights-core': {
        createUsageInsightsController: () => ({
          state: () => ({
            segment: 'limits',
            range: '7d',
            groupBy: 'provider',
            currency: 'USD',
            provider: null,
            model: null,
            project: null,
            analytics: null,
            analyticsLoading: false,
            analyticsError: null,
            limitsMode: 'remaining',
            limitsFilter: 'all',
            usage: { refreshing: true, settingsFailed: false, errors: {}, refreshingItems },
            quotaCards: [{
              id: 'openai',
              providerName: 'OpenAI',
              isMagpie: true,
              hasLowQuota: false,
              models: [],
              result: { providerId: 'openai', providerName: 'OpenAI', source: 'magpie', sourceId: 'src1', ok: true, usage: { accounts: [] } },
              rows: [{ id: 'w1', label: '5h', account: false, windows: [], remainingPercent: 50, usedPercent: 50, window: {}, stale: false }],
            }],
          }),
          get store() {
            const read = () => this.state();
            return new Proxy({}, { get: (_t, key) => () => (read() as Record<string, unknown>)[String(key)] });
          },
          seedFromCache: () => {},
          setCurrency: () => {},
          replaceLane: () => {},
          setActive: () => {},
          dispose: () => {},
          refreshQuota: async () => {},
          refreshMagpieItem: async () => true,
        }),
        formatInsightsCompact: () => '',
        formatInsightsCompactOrbCurrency: () => '',
        formatInsightsCurrency: () => '',
        formatInsightsDelta: () => '',
        formatInsightsShare: () => '',
        interpolateUsageHeaderScrollY: () => 0,
        magpieRefreshKey: (target: { sourceId: string; provider: string; user: string }) => `${target.sourceId}\0${target.provider}\0${target.user}`,
        resolveHeatmapGridCell: () => null,
        resolveHeatmapWeekDay: () => null,
        resolveMagpieRefreshTarget: () => ({ sourceId: 'src1', provider: 'openai', user: '' }),
        resolveScrubSlotIndex: () => null,
        resolveUsageSegmentFromOffset: () => 'overview',
        summarizeSeriesShares: () => [],
        usageSegmentOffsetX: (segment: string, width: number) => (segment === 'limits' ? width : 0),
      },
    });
    const mod = run<{ UsageInsightsPage: (props: Record<string, unknown>) => Node }>('usage-insights.tsx');
    const spinCount = (active: boolean) => collect(mod.UsageInsightsPage({
      page: 'usage-insights',
      showTitle: true,
      active,
      onOpen: () => {},
      onBack: () => {},
    })).filter(node => node.props.class === 'animate-spin').length;

    // Both top refreshIcon and Magpie provider itemRefreshButton spin when active & foreground.
    expect(spinCount(true)).toBe(2);
    expect(spinCount(false)).toBe(0);
    appLifecycle = 'background';
    expect(spinCount(true)).toBe(0);
    appLifecycle = 'active';
    reduced = true;
    expect(spinCount(true)).toBe(0);
    reduced = false;
    expect(spinCount(true)).toBe(2);
    refreshingItems = {};
    expect(spinCount(true)).toBe(1);
  });

  it('gates NativeImageLoadingPlaceholder iOS Shader and Android motion dots on active and lifecycle', () => {
    let appLifecycle = 'active';
    let reduced = false;
    let os: 'ios' | 'android' = 'ios';
    const playCalls: unknown[][] = [];
    const stopCalls: number[] = [];
    const effects: Array<() => void> = [];

    const createPlaceholderModule = () => {
      effects.length = 0;
      const runtime = createRuntime({
        nsh: {
          cleanup: () => {},
          computed: (fn: () => unknown) => fn,
          createMotion: () => ({
            opacity: makeSignal(1),
            play: (...args: unknown[]) => { playCalls.push(args); },
            stop: () => { stopCalls.push(1); },
          }),
          effect: (fn: () => void) => { effects.push(fn); fn(); },
          Image: 'Image',
          lifecycle: () => appLifecycle,
          platform: { get os() { return os; } },
          reduceMotion: () => reduced,
          Shader: 'Shader',
          signal: makeSignal,
          token: () => '#888888',
          View: 'View',
        },
        './glass-surface': { androidMotionInFlight: () => false },
        './i18n': { t: (key: string) => key },
      });
      return {
        ...runtime,
        mod: runtime.run<{ NativeImageLoadingPlaceholder: (props?: { active?: boolean }) => Node }>('image-loading-placeholder.tsx'),
      };
    };

    const ios = createPlaceholderModule();
    const shaderPaused = (active?: boolean) =>
      ios.collect(ios.mod.NativeImageLoadingPlaceholder(active === undefined ? undefined : { active }))
        .find(node => node.type === 'Shader')!.props.paused;

    expect(shaderPaused(undefined)).toBe(false);
    expect(shaderPaused(true)).toBe(false);
    expect(shaderPaused(false)).toBe(true);
    appLifecycle = 'background';
    expect(shaderPaused(true)).toBe(true);
    appLifecycle = 'active';
    reduced = true;
    expect(shaderPaused(true)).toBe(true);
    reduced = false;
    expect(shaderPaused(true)).toBe(false);

    os = 'android';
    const android = createPlaceholderModule();
    let androidActive = true;
    playCalls.length = 0;
    stopCalls.length = 0;
    const rootNode = android.collect(android.mod.NativeImageLoadingPlaceholder({
      get active() { return androidActive; },
    }))[0];
    (rootNode.props.onLayout as (e: { bounds: { size: { width: number; height: number } } }) => void)({
      bounds: { size: { width: 120, height: 120 } },
    });
    effects.forEach(fn => fn());
    expect(playCalls.length).toBe(3);

    playCalls.length = 0;
    stopCalls.length = 0;
    androidActive = false;
    effects.forEach(fn => fn());
    expect(playCalls.length).toBe(0);
    expect(stopCalls.length).toBeGreaterThanOrEqual(3);

    playCalls.length = 0;
    androidActive = true;
    appLifecycle = 'background';
    effects.forEach(fn => fn());
    expect(playCalls.length).toBe(0);

    appLifecycle = 'active';
    effects.forEach(fn => fn());
    expect(playCalls.length).toBe(3);
  });

  it('gates NativeVoiceActivityIcon, NativeHistoryLoading, NativeComposerSend, and Settings controls on active/visible and lifecycle', () => {
    let appLifecycle = 'active';
    let reduced = false;
    const nshMock = {
      cleanup: () => {},
      colorScheme: () => 'dark',
      computed: (fn: () => unknown) => fn,
      effect: () => {},
      lifecycle: () => appLifecycle,
      platform: { os: 'ios', version: '26', desktop: false },
      reduceMotion: () => reduced,
      safeArea: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
      signal: makeSignal,
      Text: 'Text',
      token: () => '#888888',
      untracked: <T>(fn: () => T) => fn(),
      View: 'View',
    };

    const voiceRuntime = createRuntime({
      nsh: nshMock,
      './Icon': { Icon: 'Icon' },
      './appearance': { nativeAppearance: { current: () => null } },
    });
    const voiceMod = voiceRuntime.run<{ NativeVoiceActivityIcon: (props: Record<string, unknown>) => Node }>('voice-activity-icon.tsx');
    const haloNames = (visible?: boolean) => voiceRuntime.collect(voiceMod.NativeVoiceActivityIcon({ kind: 'speaker', active: true, visible, size: 16 }))
      .map(node => (node.props.style as Record<string, unknown> | undefined)?.animationName)
      .filter(Boolean);
    expect(haloNames(true)).toEqual(['pulse', 'pulse']);
    expect(haloNames(false)).toEqual(['none', 'none']);
    appLifecycle = 'background';
    expect(haloNames(true)).toEqual(['none', 'none']);
    appLifecycle = 'active';

    const historyRuntime = createRuntime({
      nsh: nshMock,
      './Icon': { Icon: 'Icon' },
      './i18n': { t: (key: string) => key },
    });
    const historyMod = historyRuntime.run<{ NativeHistoryLoading: (props: { topInset?: number; active?: boolean }) => Node }>('history-loading.tsx');
    const historySpins = (active?: boolean) => historyRuntime.collect(historyMod.NativeHistoryLoading({ active })).some(n => n.props.class === 'animate-spin');
    expect(historySpins(true)).toBe(true);
    expect(historySpins(false)).toBe(false);
    appLifecycle = 'background';
    expect(historySpins(true)).toBe(false);
    appLifecycle = 'active';

    const sendRuntime = createRuntime({
      './mobile-press-motion': { mobilePressClass: () => '' },
      nsh: nshMock,
      'nsh/base': { Button: 'Button' },
      './Icon': { Icon: 'Icon' },
      './i18n': { t: (key: string) => key },
      './appearance': { nativeDensity: () => ({ chat: { send: { target: 32, disc: 24, ghost: 16, hitSlop: 6 } } }) },
      './chat-haptics': { chatPressFeedback: vi.fn() },
      './native-density': { nativeControlScale: 1 },
      './voice-activity-icon': { NativeVoiceActivityIcon: voiceMod.NativeVoiceActivityIcon },
    });
    const sendMod = sendRuntime.run<{ NativeComposerSend: (props: Record<string, unknown>) => Node }>('composer-send.tsx');
    const sendSpins = (active?: boolean) => sendRuntime.collect(sendMod.NativeComposerSend({
      disabled: false, inFlight: true, active, onPress: () => {},
    })).some(n => n.props.class === 'animate-spin');
    expect(sendSpins(true)).toBe(true);
    expect(sendSpins(false)).toBe(false);
    appLifecycle = 'background';
    expect(sendSpins(true)).toBe(false);
    appLifecycle = 'active';

    const controlsRuntime = createRuntime({
      nsh: nshMock,
      'nsh/base': { Button: 'Button', Input: 'Input', Radio: 'Radio', RadioGroup: 'RadioGroup' },
      './native-select': { NativeSelect: 'NativeSelect' },
      './i18n': { t: (key: string) => key },
      './state': { app: {}, captureHostOperation: () => null, captureHostRequest: () => null, epoch: () => 1 },
      './settings-protocol': { createSettingsTransaction: () => ({}) },
      './appearance': { nativeAppearance: { current: () => null }, nativeChatTextStyle: () => ({}), nativeDensity: () => ({ settings: { page: {} } }) },
      './Icon': { Icon: 'Icon' },
      './error-notice': { NativeToast: 'NativeToast' },
      './navigation-actions': { navigationIconActionClass: () => '' },
      './navigation-inset': { androidNavigationHeaderTopInset: () => 0 },
    });
    const controlsMod = controlsRuntime.run<{
      SettingsSheetLoading: (props?: { active?: boolean }) => Node;
      SettingsConfirmButton: (props: Record<string, unknown>) => Node;
    }>('settings-controls.tsx');
    expect(controlsRuntime.collect(controlsMod.SettingsSheetLoading()).some(n => n.props.class === 'animate-spin')).toBe(true);
    expect(controlsRuntime.collect(controlsMod.SettingsSheetLoading({ active: false })).some(n => n.props.class === 'animate-spin')).toBe(false);
    appLifecycle = 'background';
    expect(controlsRuntime.collect(controlsMod.SettingsSheetLoading({ active: true })).some(n => n.props.class === 'animate-spin')).toBe(false);
    expect(controlsRuntime.collect(controlsMod.SettingsConfirmButton({ label: 'Save', status: 'saving', onPress: () => {} })).some(n => n.props.class === 'animate-spin')).toBe(false);
    appLifecycle = 'active';
    expect(controlsRuntime.collect(controlsMod.SettingsConfirmButton({ label: 'Save', status: 'saving', active: true, onPress: () => {} })).some(n => n.props.class === 'animate-spin')).toBe(true);
    expect(controlsRuntime.collect(controlsMod.SettingsConfirmButton({ label: 'Save', status: 'saving', active: false, onPress: () => {} })).some(n => n.props.class === 'animate-spin')).toBe(false);
  });

  it('keeps zero ungated static animate-spin/animate-pulse classes across packages/nsh/*.tsx', () => {
    const files = readdirSync(root).filter(file => file.endsWith('.tsx'));
    const ungated: string[] = [];
    for (const file of files) {
      const content = readFileSync(path.join(root, file), 'utf8');
      if (/class="[^"]*\b(?:motion-safe:)?animate-(?:spin|pulse|bounce|ping)\b/.test(content)) {
        ungated.push(file);
      }
    }
    expect(ungated).toEqual([]);
  });
});
