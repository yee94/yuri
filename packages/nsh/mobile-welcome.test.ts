import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Connection } from './model';
import * as model from './mobile-init-model';
import * as tandemLogin from '../ui/src/lib/tandemLogin';
import * as heightSnapPhysics from '../ui/src/components/ui/heightSnapPhysics';
import { getDefaultTheme } from '../ui/src/lib/theme/themes';
import { nativeThemeTokens } from './appearance-core';

type TreeNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: TreeNode[];
};

const mocks = {
  clipboardRead: vi.fn<() => Promise<string>>(),
  clipboardWrite: vi.fn<(value: string) => Promise<void>>(async () => {}),
  keyframes: vi.fn(async (_frames: number[], _options: Record<string, unknown>) => ({ finished: true })),
  timing: vi.fn(async (_value: number, _options: Record<string, unknown>) => ({ finished: true })),
  colorScheme: 'light' as 'light' | 'dark',
  reduceMotion: false,
  lifecycle: 'active',
  keyboardHeight: 0,
};

function makeSignal<T>(initial: T) {
  let value = initial;
  return Object.assign(() => value, {
    set(next: T) {
      value = next;
    },
  });
}

function loadWelcome() {
  const component = (name: string) => (props: Record<string, unknown>) => ({ __kind: name, ...props });
  const nsh = {
    batch: <T>(work: () => T) => work(),
    cleanup: () => {},
    createAnimatedValue: (initial: number) => Object.assign(makeSignal(initial), {
      keyframes: mocks.keyframes, timing: mocks.timing, interpolate: () => initial, stop: async () => ({ value: initial }),
    }),
    effect: (run: () => void) => run(),
    lifecycle: () => mocks.lifecycle,
    keyboardFrame: () => ({ height: mocks.keyboardHeight, duration: 0 }),
    platform: { os: 'ios' },
    nativeComponent: component,
    reduceMotion: () => mocks.reduceMotion,
    colorScheme: () => mocks.colorScheme,
    safeArea: () => ({ top: 62, bottom: 34, left: 0, right: 0 }),
    setAccessibilityFocus: () => {},
    windowSize: () => ({ width: 402, height: 874 }),
    token: (name: string) => `#tok-${name}`,
    signal: makeSignal,
    computed: <T>(read: () => T) => read,
    untracked: <T>(work: () => T) => work(),
    Clipboard: { readText: mocks.clipboardRead, writeText: mocks.clipboardWrite },
    View: component('View'),
    Text: component('Text'),
    Scroll: component('Scroll'),
    Shader: component('Shader'),
    Overlay: component('Overlay'),
  };
  const imports: Record<string, unknown> = {
    nsh,
    'nsh/base': { Button: component('Button'), Input: component('Input'), MenuButton: component('MenuButton'), NavPage: component('NavPage') },
    './navigation-page': { NavPage: component('NavPage'), hasUIKitNavigation: () => false },
    './Icon': { Icon: component('Icon') },
    './native-sheet': { NativeSheet: component('NativeSheet') },
    './branding': { YuriMark: component('YuriMark'), YuriWordmark: component('YuriWordmark') },
    './confirm-dialog': { NativeConfirmDialogHost: component('NativeConfirmDialogHost') },
    './i18n': { t: (key: string, params?: Record<string, string | number>) => params ? `${key}:${JSON.stringify(params)}` : key },
    './mobile-init-model': model,
    '../ui/src/lib/tandemLogin': tandemLogin,
    '../ui/src/lib/theme/themes': { getDefaultTheme },
    '../ui/src/components/ui/heightSnapPhysics': heightSnapPhysics,
    './appearance-core': { nativeThemeTokens },
  };
  function load(file: string) {
    const exports = {};
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    const output = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'Fragment' },
    }).outputText;
    vm.runInNewContext(output, {
      exports,
      queueMicrotask,
      Fragment: (props: { children?: unknown }) => props.children,
      require(name: string) {
        if (!(name in imports)) throw new Error(`Unmocked welcome dependency ${name}`);
        return imports[name];
      },
      h: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
        type,
        props: { ...props, ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}) },
      }),
      If: (props: { when: boolean; children?: unknown }) => props.when ? props.children ?? null : null,
      Each: (props: { of: readonly unknown[]; children: (item: () => unknown) => unknown }) =>
        props.of.map(entry => props.children(() => entry)),
    }, { filename: file });
    return exports;
  }
  const kitStore = load('./kit/store.ts') as { createStore: unknown };
  imports['./kit'] = {
    ...kitStore,
    createInterval: vi.fn(),
    createActive: (active: () => boolean = () => true, requireLifecycle = true) => {
      let alive = true;
      nsh.cleanup();
      return () => alive && active() && (!requireLifecycle || nsh.lifecycle() === 'active');
    },
  };
  imports['./mobile-welcome-art'] = load('./mobile-welcome-art.tsx');
  imports['./native-input-metadata'] = load('./native-input-metadata.tsx');
  imports['./subview-navigation'] = load('./subview-navigation.tsx');
  return load('./mobile-welcome.tsx') as typeof import('./mobile-welcome');
}

function resolveTree(node: unknown): TreeNode[] {
  if (node == null || typeof node === 'boolean') return [];
  if (typeof node === 'string' || typeof node === 'number') {
    return [{ type: '#text', props: { text: String(node) }, children: [] }];
  }
  if (Array.isArray(node)) return node.flatMap(resolveTree);
  if (typeof node !== 'object') return [];
  const rec = node as Record<string, unknown>;
  if ('type' in rec && 'props' in rec) {
    const t = rec.type;
    const rawProps = (rec.props as Record<string, unknown>) ?? {};
    const children = rawProps.children;
    if (typeof rawProps.ref === 'function') rawProps.ref({ fixtureAnchor: true });
    if (typeof t === 'function') {
      return resolveTree(t(rawProps));
    }
    return [{
      type: t,
      props: rawProps,
      children: resolveTree(children),
    }];
  }
  if ('__kind' in rec) {
    return [{
      type: rec.__kind,
      props: rec,
      children: resolveTree(rec.children),
    }];
  }
  return [];
}

function walk(nodes: TreeNode[], predicate: (node: TreeNode) => boolean, out: TreeNode[] = []): TreeNode[] {
  for (const node of nodes) {
    if (predicate(node)) out.push(node);
    walk(node.children, predicate, out);
  }
  return out;
}

function findByTestId(nodes: TreeNode[], testID: string): TreeNode | undefined {
  return walk(nodes, node => node.props.testID === testID)[0];
}

function collectText(node: TreeNode | undefined): string {
  if (!node) return '';
  if (node.type === '#text') return String(node.props.text ?? '');
  return node.children.map(collectText).join(' ');
}

const savedConnections: Connection[] = [
  { id: 'z', label: 'Recent device', url: 'https://recent.example', lastUsedAt: 200 },
  { id: 'a', label: 'Older device', url: 'https://older.example', lastUsedAt: 100, transport: 'relay' },
];

describe('MobileConnectionWelcome & PendingDevicePage parity', () => {
  beforeEach(() => {
    mocks.clipboardRead.mockReset();
    mocks.clipboardWrite.mockReset().mockResolvedValue(undefined);
    mocks.keyframes.mockClear();
    mocks.timing.mockClear();
    mocks.colorScheme = 'light';
    mocks.reduceMotion = false;
    mocks.lifecycle = 'active';
  });

  test('cold start uses the same mark with and without a saved label; recovery stops loading motion and offers Cancel', () => {
    const { StartupConnectionSplash } = loadWelcome();
    const onCancel = vi.fn();
    let tree = resolveTree(StartupConnectionSplash({ onCancel }));
    expect(findByTestId(tree, 'startup-splash-logo')?.props.pixelSize).toBe(120);
    expect(findByTestId(tree, 'startup-splash-status')).toBeUndefined();
    expect(mocks.keyframes).toHaveBeenCalledWith([1, 0.65, 1], expect.objectContaining({ duration: 1800, iterations: 'infinite' }));

    tree = resolveTree(StartupConnectionSplash({ surface: { phase: 'splash', recovery: 'none', connectingLabel: 'Saved host' }, onCancel }));
    const status = findByTestId(tree, 'startup-splash-status');
    expect(status?.props.style).toMatchObject({ position: 'absolute', top: '50%', marginTop: 84 });
    expect(collectText(status)).toContain('Saved host');
    expect(mocks.keyframes.mock.calls.slice(-3)).toEqual([0, 200, 400].map(delay =>
      [[0.2, 1, 0.2], expect.objectContaining({ delay, duration: 1200 })]));

    mocks.keyframes.mockClear();
    tree = resolveTree(StartupConnectionSplash({ surface: { phase: 'splash', recovery: 'network', connectingLabel: 'Saved host' }, onCancel }));
    expect(findByTestId(tree, 'startup-splash-status')).toBeUndefined();
    expect(findByTestId(tree, 'startup-splash-logo')?.props.pixelSize).toBe(120);
    expect(findByTestId(tree, 'startup-recovery')?.props.style).toMatchObject({ position: 'absolute', top: '50%', marginTop: 84 });
    expect(findByTestId(findByTestId(tree, 'startup-recovery')!.children, 'startup-splash-logo')).toBeUndefined();
    expect(collectText(findByTestId(tree, 'startup-recovery'))).toContain('sessionAuth.error.networkTitle');
    (findByTestId(tree, 'startup-recovery-switch')?.props.onPress as () => void)();
    expect(onCancel).toHaveBeenCalledOnce();
    expect(mocks.keyframes).not.toHaveBeenCalled();
    mocks.reduceMotion = true;
    resolveTree(StartupConnectionSplash({ surface: { phase: 'splash', recovery: 'none', connectingLabel: 'Saved host' } }));
    expect(mocks.keyframes).not.toHaveBeenCalled();

    mocks.reduceMotion = false;
    tree = resolveTree(StartupConnectionSplash({ connecting: true, surface: { phase: 'splash', recovery: 'none', connectingLabel: null } }));
    const genericStatus = findByTestId(tree, 'startup-splash-status');
    expect(genericStatus).toBeDefined();
    expect(collectText(genericStatus)).toContain('mobile.connect.connecting');
  });

  test('first launch has an 88pt wordmark, responsive relief, no inputs, and opens shared More options sheet', () => {
    const { MobileConnectionWelcome, createWelcomeUiController } = loadWelcome();
    const controller = createWelcomeUiController();
    const error = makeSignal<string | null>(null);
    const visible = makeSignal(true);
    const props = {
      controller,
      visible,
      connections: () => [],
      isBusy: () => false,
      error,
      setError: (m: string | null) => error.set(m),
      pendingConnection: () => null,
      onCancelPending: vi.fn(),
      onScanQr: vi.fn(async () => {}),
      onRedeemPairing: vi.fn(async () => {}),
      onConnectSaved: vi.fn(async () => {}),
      onSubmitPassword: vi.fn(async () => {}),
      onRenameConnection: vi.fn(async () => true),
      onRemoveConnection: vi.fn(async () => true),
    };

    const initialTree = resolveTree(MobileConnectionWelcome(props));
    expect(findByTestId(initialTree, 'welcome-wordmark')?.props.pixelWidth).toBe(88);
    expect(findByTestId(initialTree, 'welcome-logo')?.props.reliefSize).toBeCloseTo(321.6);
    const initialDots = findByTestId(initialTree, 'welcome-grain');
    expect(initialDots?.type).toBe('Shader');
    expect(initialDots?.props.paused).toBe(false);
    expect(initialDots?.props.uniforms).toMatchObject({ reduced: 0 });
    expect(collectText(findByTestId(initialTree, 'welcome-heading'))).toContain('mobile.connect.welcome.heading');
    expect(findByTestId(initialTree, 'welcome-scan-qr')?.props.style).toMatchObject({ minHeight: 56, borderRadius: 999 });
    expect(findByTestId(initialTree, 'welcome-pairing-link')).toBeUndefined();
    expect(findByTestId(initialTree, 'welcome-options-sheet')).toBeUndefined();

    (findByTestId(initialTree, 'welcome-more-options')?.props.onPress as () => void)();
    const sheetTree = resolveTree(MobileConnectionWelcome(props));
    expect(findByTestId(sheetTree, 'welcome-options-sheet')?.props.role).toBe('dialog');
    expect(findByTestId(sheetTree, 'welcome-pairing-link')).toBeDefined();
    expect(findByTestId(sheetTree, 'welcome-pairing-submit')).toBeUndefined();
    const dots = () => findByTestId(resolveTree(MobileConnectionWelcome(props)), 'welcome-grain')!.props;
    expect(dots().paused).toBe(true);
    expect(findByTestId(sheetTree, 'welcome-sheet-viewport')?.props.style).toMatchObject({
      paddingTop: 62, paddingBottom: 'env(keyboard-inset-height)',
    });
    const input = findByTestId(sheetTree, 'welcome-pairing-link')!;
    const inputRow = findByTestId(sheetTree, 'welcome-pairing-input-row')!;
    expect(inputRow.children).toContain(input);
    expect(inputRow.children.find(child => child.type === 'yuri.input.metadata')?.props.config).toMatchObject({
      ownerID: 'welcome-pairing-input-row', inputID: 'welcome-pairing-link', expectedKind: 'singleline',
      label: input.props.accessibilityLabel, active: true, editorAXID: expect.stringMatching(/^yuri-input-editor-\d+$/),
    });
    const scroll = findByTestId(sheetTree, 'welcome-sheet-scroll')!;
    expect(scroll.props.keyboardShouldPersistTaps).toBe('always');
    const reveal = vi.fn();
    (input.props.ref as (view: unknown) => void)({ reveal });
    (input.props.onFocus as () => void)();
    const layout = scroll.props.onLayout as (event: { bounds: { size: { height: number } } }) => void;
    layout({ bounds: { size: { height: 400 } } });
    try {
      mocks.keyboardHeight = 320;
      layout({ bounds: { size: { height: 240 } } });
      expect(reveal).toHaveBeenCalledExactlyOnceWith({ vertical: 'nearest', animated: false });
      (input.props.onBlur as () => void)();
      layout({ bounds: { size: { height: 200 } } });
      expect(reveal).toHaveBeenCalledOnce();
    } finally {
      mocks.keyboardHeight = 0;
    }
    expect(findByTestId(sheetTree, 'welcome-open-history')).toBeDefined();
    (findByTestId(sheetTree, 'welcome-sheet-backdrop')?.props.onPress as () => void)();
    expect(controller.panel()).toBeNull();
    expect(controller.historyPhase()).toBe('closed');
    expect(dots().paused).toBe(false);
    visible.set(false);
    expect(dots().paused).toBe(true);
    visible.set(true);
    controller.isScanning.set(true);
    expect(dots().paused).toBe(true);
    const busyProps = { ...props, isBusy: () => true };
    const busyScanTree = resolveTree(MobileConnectionWelcome(busyProps));
    const scanButton = findByTestId(busyScanTree, 'welcome-scan-qr');
    expect(collectText(scanButton)).toContain('mobile.connect.connecting');
    expect(walk(scanButton?.children ?? [], node => node.props.class === 'animate-spin')).toHaveLength(1);
    controller.isScanning.set(false);
    mocks.lifecycle = 'background';
    expect(dots().paused).toBe(true);
    mocks.lifecycle = 'active';
    expect(dots().paused).toBe(false);
    mocks.reduceMotion = true;
    expect(dots()).toMatchObject({ paused: true, uniforms: { reduced: 1 } });
    expect(dots().source).toBe(initialDots?.props.source);

    const withoutCamera = () => resolveTree(MobileConnectionWelcome({ ...props, canScanQr: () => false }));
    const noCamera = withoutCamera();
    expect(findByTestId(noCamera, 'welcome-scan-qr')).toBeUndefined();
    const useLink = findByTestId(noCamera, 'welcome-use-link');
    expect(useLink?.props.style).toMatchObject({ minHeight: 48, borderRadius: 999 });
    expect(collectText(useLink)).toContain('settings.swarm.login.paste');
    (useLink?.props.onPress as () => void)();
    expect(findByTestId(withoutCamera(), 'welcome-pairing-link')).toBeDefined();
  });

  test('explicit paste validates without auto-connecting, wipes valid tickets on close/reset, and handles clipboard denial', async () => {
    const { MobileConnectionWelcome, createWelcomeUiController } = loadWelcome();
    const controller = createWelcomeUiController();
    const error = makeSignal<string | null>(null);
    const onRedeemPairing = vi.fn(async () => {});
    const props = {
      controller,
      connections: () => [],
      isBusy: () => false,
      error,
      setError: (m: string | null) => error.set(m),
      pendingConnection: () => null,
      onCancelPending: vi.fn(),
      onScanQr: vi.fn(async () => {}),
      onRedeemPairing,
      onConnectSaved: vi.fn(async () => {}),
      onSubmitPassword: vi.fn(async () => {}),
      onRenameConnection: vi.fn(async () => true),
      onRemoveConnection: vi.fn(async () => true),
    };

    controller.panel.set('more');
    mocks.clipboardRead.mockResolvedValueOnce('yuri://connect?v=2&p=legacy-rejected');
    let tree = resolveTree(MobileConnectionWelcome(props));
    (findByTestId(tree, 'welcome-pairing-paste')?.props.onPress as () => void)();
    await vi.waitFor(() => expect(controller.isPasting()).toBe(false));
    expect(onRedeemPairing).not.toHaveBeenCalled();
    expect(controller.pairingLink()).toBe('yuri://connect?v=2&p=legacy-rejected');
    expect(error()).toBe('settings.swarm.login.invalid');

    tree = resolveTree(MobileConnectionWelcome(props));
    (findByTestId(tree, 'welcome-sheet-backdrop')?.props.onPress as () => void)();
    expect(controller.panel()).toBeNull();
    controller.panel.set('more');
    tree = resolveTree(MobileConnectionWelcome(props));
    expect(findByTestId(tree, 'welcome-pairing-link')?.props.value).toBe('');

    mocks.clipboardRead.mockRejectedValueOnce(new Error('denied'));
    (findByTestId(tree, 'welcome-pairing-paste')?.props.onPress as () => void)();
    await vi.waitFor(() => expect(controller.isPasting()).toBe(false));
    tree = resolveTree(MobileConnectionWelcome(props));
    expect(collectText(findByTestId(tree, 'welcome-sheet-error'))).toContain('mobile.connect.link.pasteFallback');
    expect(findByTestId(tree, 'welcome-pairing-link')?.props.disabled).toBe(false);
    expect(onRedeemPairing).not.toHaveBeenCalled();

    const input = findByTestId(tree, 'welcome-pairing-link')!;
    const submit = input.props.onSubmit as () => void;
    submit();
    expect(onRedeemPairing).not.toHaveBeenCalled();
    const link = `yuri://login?issuer=${'a'.repeat(64)}&ticket=${'b'.repeat(64)}`;
    (input.props.onChange as (event: { value: string }) => void)({ value: link });
    // Closing the sheet wipes valid login tickets from memory instead of retaining them.
    tree = resolveTree(MobileConnectionWelcome(props));
    (findByTestId(tree, 'welcome-sheet-backdrop')?.props.onPress as () => void)();
    expect(controller.pairingLink()).toBe('');

    controller.panel.set('more');
    tree = resolveTree(MobileConnectionWelcome(props));
    const input2 = findByTestId(tree, 'welcome-pairing-link')!;
    (input2.props.onChange as (event: { value: string }) => void)({ value: link });
    (input2.props.onSubmit as () => void)();
    expect(onRedeemPairing).toHaveBeenCalledOnce();
    expect(onRedeemPairing).toHaveBeenCalledWith(link);
    await vi.waitFor(() => expect(controller.pairingLink()).toBe(''));
  });

  test('Swarm welcome keeps its original introduction and direct scan, with approvals in the device list', async () => {
    const { MobileConnectionWelcome, createWelcomeUiController } = loadWelcome();
    const controller = createWelcomeUiController();
    const error = makeSignal<string | null>(null);
    const swPending = makeSignal<string | null>(null);
    const swStatus = makeSignal({
      available: true,
      connected: false,
      accountState: 'signed_out' as const,
      hasBuiltInProfile: true,
      usingBuiltInProfile: true,
      directoryUrl: 'https://tandem.example.test',
      issuerId: 'a'.repeat(64),
      devices: [],
      vpnFree: true,
    });
    const props = {
      controller,
      connections: () => [],
      isBusy: () => false,
      error,
      setError: (m: string | null) => error.set(m),
      pendingConnection: () => null,
      onCancelPending: vi.fn(),
      onScanQr: vi.fn(async () => {}),
      onRedeemPairing: vi.fn(async () => {}),
      onConnectSaved: vi.fn(async () => {}),
      onSubmitPassword: vi.fn(async () => {}),
      onRenameConnection: vi.fn(async () => true),
      onRemoveConnection: vi.fn(async () => true),
      swarm: {
        status: swStatus,
        scope: () => null,
        connect: vi.fn(async () => false),
        pendingJoinRequestId: swPending,
        onClaimDecision: vi.fn(async () => {}),
        onCancelPending: () => swPending.set(null),
      },
    };

    const render = () => resolveTree(MobileConnectionWelcome(props));

    let tree = render();
    const hint = findByTestId(tree, 'welcome-hint');
    expect(collectText(hint)).toBe('mobile.connect.welcome.pairingHint');
    expect(hint?.props.style).toMatchObject({ marginTop: 12, fontSize: 19, lineHeight: 31 });
    expect(findByTestId(tree, 'welcome-scan-qr')).toBeDefined();
    expect(findByTestId(tree, 'welcome-tandem-login')).toBeUndefined();
    expect(findByTestId(tree, 'welcome-more-options')).toBeDefined();

    (findByTestId(tree, 'welcome-more-options')?.props.onPress as () => void)();
    tree = render();
    expect(findByTestId(tree, 'welcome-open-history')).toBeDefined();
    expect(findByTestId(tree, 'welcome-pairing-link')).toBeDefined();
    expect(findByTestId(tree, 'welcome-open-swarm-directory')).toBeUndefined();
    expect(findByTestId(tree, 'welcome-more-scan-qr')).toBeUndefined();
    expect(findByTestId(tree, 'swarm-mode-register')).toBeUndefined();
    expect(findByTestId(tree, 'swarm-mode-recover')).toBeUndefined();
    controller.historyPhase.set('open');
    swPending.set('ios-signIn-secret-req-id');
    controller.panel.set(null);
    tree = render();
    expect(findByTestId(tree, 'swarm-pending-view')).toBeDefined();
    expect(collectText(findByTestId(tree, 'swarm-pending-view'))).toContain('settings.swarm.joinPending.section');
    for (const scheme of ['light', 'dark'] as const) {
      mocks.colorScheme = scheme;
      const screen = render();
      const pill = findByTestId(screen, 'welcome-cancel-pill')!;
      expect(collectText(pill)).toBe('mobile.instances.cancelEdit');
      expect(pill.props.style).toMatchObject({ borderRadius: 999, backgroundColor: findByTestId(screen, 'welcome-heading')!.props.style.color });
      expect(pill.children[0].props.style.color).toBe(findByTestId(screen, 'welcome-screen')!.props.style.backgroundColor);
    }
    expect(findByTestId(tree, 'welcome-history-scan')).toBeDefined();
    expect(findByTestId(tree, 'welcome-history-back')).toBeDefined();
    for (const id of ['swarm-claim-btn','swarm-pending-cancel','swarm-invite-input']) {
      expect(findByTestId(tree, id)).toBeUndefined();
    }
    swPending.set(null);
    controller.panel.set('more');
    swStatus.set({ ...swStatus(), available: false, hasBuiltInProfile: false, usingBuiltInProfile: false });
    tree = render();
    expect(findByTestId(tree, 'swarm-directory-view')).toBeUndefined();
  });
});
