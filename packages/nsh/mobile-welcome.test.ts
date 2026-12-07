import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Connection } from './model';
import * as model from './mobile-init-model';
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
    Clipboard: { readText: mocks.clipboardRead },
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
    './i18n': { t: (key: string, params?: Record<string, string | number>) => params ? `${key}:${JSON.stringify(params)}` : key },
    './mobile-init-model': model,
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

describe('MobileConnectionWelcome & WelcomeHistoryPage parity', () => {
  beforeEach(() => {
    mocks.clipboardRead.mockReset();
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

  test('first launch has an 88pt wordmark, 144pt art mark, no inputs, and opens shared More options sheet', () => {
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
    expect(findByTestId(initialTree, 'welcome-logo')?.props.pixelSize).toBe(144);
    const initialDots = findByTestId(initialTree, 'welcome-dots');
    expect(initialDots?.type).toBe('Shader');
    expect(initialDots?.props.paused).toBe(false);
    expect(initialDots?.props.uniforms).toMatchObject({ logoSize: 144, reduced: 0 });
    expect(collectText(findByTestId(initialTree, 'welcome-heading'))).toContain('mobile.connect.welcome.heading');
    expect(findByTestId(initialTree, 'welcome-scan-qr')?.props.style).toMatchObject({ minHeight: 56, borderRadius: 999 });
    expect(findByTestId(initialTree, 'welcome-pairing-link')).toBeUndefined();
    expect(findByTestId(initialTree, 'welcome-options-sheet')).toBeUndefined();

    (findByTestId(initialTree, 'welcome-more-options')?.props.onPress as () => void)();
    const sheetTree = resolveTree(MobileConnectionWelcome(props));
    expect(findByTestId(sheetTree, 'welcome-options-sheet')?.props.role).toBe('dialog');
    expect(findByTestId(sheetTree, 'welcome-pairing-link')).toBeDefined();
    expect(findByTestId(sheetTree, 'welcome-pairing-submit')?.props.disabled).toBe(true);
    const dots = () => findByTestId(resolveTree(MobileConnectionWelcome(props)), 'welcome-dots')!.props;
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
    (findByTestId(sheetTree, 'welcome-open-history')?.props.onPress as () => void)();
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
    expect(collectText(useLink)).toContain('mobile.connect.link.useLink');
    (useLink?.props.onPress as () => void)();
    expect(findByTestId(withoutCamera(), 'welcome-pairing-link')).toBeDefined();
  });

  test('explicit paste validates without auto-connecting, retains draft across sheet reopen, and handles clipboard denial', async () => {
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
    mocks.clipboardRead.mockResolvedValueOnce('not-a-pairing-link');
    let tree = resolveTree(MobileConnectionWelcome(props));
    (findByTestId(tree, 'welcome-pairing-paste')?.props.onPress as () => void)();
    await vi.waitFor(() => expect(controller.isPasting()).toBe(false));
    expect(onRedeemPairing).not.toHaveBeenCalled();
    expect(controller.pairingLink()).toBe('not-a-pairing-link');
    expect(error()).toBe('mobile.connect.link.invalid');

    tree = resolveTree(MobileConnectionWelcome(props));
    (findByTestId(tree, 'welcome-sheet-close')?.props.onPress as () => void)();
    expect(controller.panel()).toBeNull();
    controller.panel.set('more');
    tree = resolveTree(MobileConnectionWelcome(props));
    expect(findByTestId(tree, 'welcome-pairing-link')?.props.value).toBe('not-a-pairing-link');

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
    const link = 'yuri://connect?v=2&p=fixture';
    (input.props.onChange as (event: { value: string }) => void)({ value: link });
    submit();
    expect(onRedeemPairing).toHaveBeenCalledOnce();
    expect(onRedeemPairing).toHaveBeenCalledWith(link);
  });

  test('returning Welcome Back shows latest device card without online badge and connects latest on primary press', async () => {
    const { MobileConnectionWelcome, createWelcomeUiController } = loadWelcome();
    const controller = createWelcomeUiController();
    const onConnectSaved = vi.fn(async () => {});
    const error = makeSignal<string | null>(null);
    const props = {
      controller,
      connections: () => savedConnections,
      isBusy: () => false,
      error,
      setError: (m: string | null) => error.set(m),
      pendingConnection: () => null,
      onCancelPending: vi.fn(),
      onScanQr: vi.fn(async () => {}),
      onRedeemPairing: vi.fn(async () => {}),
      onConnectSaved,
      onSubmitPassword: vi.fn(async () => {}),
      onRenameConnection: vi.fn(async () => true),
      onRemoveConnection: vi.fn(async () => true),
    };

    const tree = resolveTree(MobileConnectionWelcome(props));
    const cardText = collectText(findByTestId(tree, 'welcome-saved-device'));
    expect(cardText).toContain('Recent device');
    expect(cardText).toContain('mobile.connect.history.lastUsed');
    expect(cardText).not.toContain('mobile.instances.status.connected');
    expect(collectText(findByTestId(tree, 'welcome-heading'))).toContain('mobile.connect.history.welcomeBack');

    (findByTestId(tree, 'welcome-continue')?.props.onPress as () => void)();
    expect(onConnectSaved).toHaveBeenCalledWith(savedConnections[0]);

    mocks.reduceMotion = true;
    (findByTestId(tree, 'welcome-saved-device')?.props.onPress as () => void)();
    expect(controller.historyPhase()).toBe('open');
    const history = resolveTree(MobileConnectionWelcome(props));
    expect(findByTestId(history, 'welcome-history-motion')?.props.role).toBe('dialog');
    expect(findByTestId(history, 'welcome-continue')?.props.disabled).toBe(true);
    (findByTestId(history, 'welcome-history-back')?.props.onPress as () => void)();
    expect(controller.historyPhase()).toBe('closed');
    expect(mocks.timing).not.toHaveBeenCalled();
  });

  test('Connection History marks only tapped row busy or failed, opens rename/remove sheets cleanly, and supports pairing/password pending sheets', async () => {
    const { MobileConnectionWelcome, createWelcomeUiController } = loadWelcome();
    const controller = createWelcomeUiController();
    const isBusy = makeSignal(false);
    const error = makeSignal<string | null>(null);
    const pendingConnection = makeSignal<{ id: string; label: string; reason: 'pairing' | 'password' } | null>(null);
    let finishConnection!: (message?: string) => void;
    const onConnectSaved = vi.fn(() => new Promise<string | undefined>(resolve => { finishConnection = resolve; }));
    const onCancelPending = vi.fn(() => pendingConnection.set(null));
    const onRenameConnection = vi.fn(async () => true);
    const onRemoveConnection = vi.fn(async () => true);

    const props = {
      controller,
      connections: () => savedConnections,
      isBusy,
      error,
      setError: (m: string | null) => error.set(m),
      pendingConnection,
      onCancelPending,
      onScanQr: vi.fn(async () => {}),
      onRedeemPairing: vi.fn(async () => {}),
      onConnectSaved,
      onSubmitPassword: vi.fn(async () => {}),
      onRenameConnection,
      onRemoveConnection,
    };

    const render = () => resolveTree(MobileConnectionWelcome(props));
    controller.historyPhase.set('open');
    let tree = render();
    (findByTestId(tree, 'welcome-history-row-a')?.props.onPress as () => void)();
    expect(onConnectSaved).toHaveBeenCalledWith(savedConnections[1]);

    isBusy.set(true);
    tree = render();
    expect(collectText(findByTestId(tree, 'welcome-history-row-a'))).toContain('mobile.connect.connecting');
    expect(collectText(findByTestId(tree, 'welcome-history-row-z'))).not.toContain('mobile.connect.connecting');

    isBusy.set(false);
    finishConnection('offline');
    await vi.waitFor(() => expect(controller.connectionErrors().get('a')).toBe('offline'));
    tree = render();
    const errorButton = findByTestId(tree, 'welcome-history-error-a');
    expect(errorButton).toBeDefined();
    expect(walk(errorButton?.children ?? [], node => node.props.name === 'error-warning-fill')).toHaveLength(1);
    expect(findByTestId(tree, 'welcome-history-error-z')).toBeUndefined();
    expect(collectText(findByTestId(tree, 'welcome-history'))).not.toContain('offline');

    // Open actions menu on row a and pick Rename
    (findByTestId(tree, 'welcome-history-actions-a')?.props.onPress as () => void)();
    tree = render();
    expect(findByTestId(tree, 'welcome-history-menu')).toBeDefined();
    (findByTestId(tree, 'welcome-history-menu-rename')?.props.onPress as () => void)();
    tree = render();
    expect(findByTestId(tree, 'welcome-rename-input')?.props.value).toBe('Older device');
    expect(findByTestId(tree, 'welcome-rename-save')?.props.disabled).toBe(false);
    expect(findByTestId(tree, 'welcome-rename-save')?.props.onPress).toBe(findByTestId(tree, 'welcome-rename-input')?.props.onSubmit);
    (findByTestId(tree, 'welcome-rename-input')?.props.onSubmit as () => void)();
    expect(onRenameConnection).toHaveBeenCalledWith('a', 'Older device');
    await vi.waitFor(() => expect(controller.panel()).toBeNull());

    // Open actions menu on row a and pick Remove
    tree = render();
    (findByTestId(tree, 'welcome-history-actions-a')?.props.onPress as () => void)();
    tree = render();
    (findByTestId(tree, 'welcome-history-menu-remove')?.props.onPress as () => void)();
    tree = render();
    expect(findByTestId(tree, 'welcome-remove-confirm')).toBeDefined();
    await (findByTestId(tree, 'welcome-remove-confirm')?.props.onPress as () => void)();
    expect(onRemoveConnection).toHaveBeenCalledWith('a');

    // Pairing expired sheet offers Scan QR & Use link without password field
    pendingConnection.set({ id: 'z', label: 'Recent device', reason: 'pairing' });
    tree = render();
    expect(findByTestId(tree, 'welcome-pairing-scan')).toBeDefined();
    expect(findByTestId(tree, 'welcome-pairing-use-link')).toBeDefined();
    expect(findByTestId(tree, 'welcome-password-input')).toBeUndefined();
    (findByTestId(tree, 'welcome-pairing-use-link')?.props.onPress as () => void)();
    expect(onCancelPending).toHaveBeenCalledTimes(1);

    // Password sheet calls cancel cleanly
    pendingConnection.set({ id: 'z', label: 'Recent device', reason: 'password' });
    tree = render();
    const password = findByTestId(tree, 'welcome-password-input');
    expect(password?.props.autoComplete).toBe('current-password');
    (password?.props.onSubmit as () => void)();
    expect(props.onSubmitPassword).not.toHaveBeenCalled();
    (password?.props.onChange as (event: { value: string }) => void)({ value: 'fixture' });
    (password?.props.onSubmit as () => void)();
    expect(props.onSubmitPassword).toHaveBeenCalledWith('fixture');
    (findByTestId(tree, 'welcome-password-cancel')?.props.onPress as () => void)();
    expect(onCancelPending).toHaveBeenCalledTimes(2);
    expect(controller.password()).toBe('');
  });
});
