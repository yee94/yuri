import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as scopeModule from './runtime-scope';

const root = path.dirname(fileURLToPath(import.meta.url));
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const scope = (hostID = 'A', suffix = '1') => ({
  hostID,
  lease: `00000000-0000-4000-8000-${suffix.padStart(12, '0')}`,
});

type VNode = { type: string; props: Record<string, unknown>; children: unknown[] };

function findByTestID(node: unknown, testID: string): VNode | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findByTestID(item, testID);
      if (hit) return hit;
    }
    return null;
  }
  const vnode = node as VNode;
  if (vnode.props?.testID === testID) return vnode;
  return findByTestID(vnode.children, testID);
}

function findByType(node: unknown, type: string): VNode | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findByType(item, type);
      if (hit) return hit;
    }
    return null;
  }
  const vnode = node as VNode;
  if (vnode.type === type) return vnode;
  return findByType(vnode.children, type);
}

function createSheetHarness(options: { os?: 'ios' | 'android'; clipboardReject?: boolean } = {}) {
  let serial = 0;
  const cleanups: Array<() => void> = [];
  const effects: Array<() => void> = [];
  const native = vi.fn(async (_name: string, _body?: Record<string, unknown>) => true);
  const writeText = vi.fn(async (_text: string) => {
    if (options.clipboardReject) throw new Error('clipboard denied');
  });
  const dismissKeyboard = vi.fn();

  const makeSignal = <T,>(initial: T) => {
    let value = initial;
    const read = () => value;
    read.set = (next: T) => { value = next; };
    return read;
  };

  const source = readFileSync(path.join(root, 'mobile-loopback-preview-sheet.tsx'), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'h',
      jsxFragmentFactory: 'Fragment',
    },
  }).outputText;

  const modules: Record<string, unknown> = {
    nsh: {
      signal: makeSignal,
      cleanup: (fn: () => void) => cleanups.push(fn),
      effect: (fn: () => void) => { effects.push(fn); fn(); },
      untracked: (fn: () => unknown) => fn(),
      Clipboard: { writeText },
      Keyboard: { dismiss: dismissKeyboard },
      platform: { os: options.os ?? 'ios' },
      Text: 'Text',
      View: 'View',
    },
    'nsh/base': { Button: 'Button' },
    './appearance': { nativeChatTextStyle: () => ({ fontSize: 15 }) },
    './file-preview-unavailable': { NativeFilePreviewUnavailable: 'NativeFilePreviewUnavailable' },
    './Icon': { Icon: 'Icon' },
    './i18n': { t: (key: string) => key },
    './model': { id: () => `id-${++serial}` },
    './native-sheet': { NativeSheet: 'NativeSheet' },
    './navigation-actions': { navigationIconActionClass: () => 'sheet-icon-btn' },
    './resource-html-native': { ResourceHTMLView: 'ResourceHTMLView' },
    './runtime': { native },
    './runtime-scope': scopeModule,
    './wide-layout': { wideLayout: () => false },
  };

  const If = (props: { when: unknown; children: unknown[] }) => {
    if (!props.when) return null;
    const flat = props.children.flat();
    return { type: 'If', props: {}, children: flat };
  };

  const Each = (props: { of: unknown[]; children: unknown[] }) => {
    const renderer = props.children.flat().find(c => typeof c === 'function') as ((item: () => unknown) => unknown) | undefined;
    if (!renderer) return null;
    return { type: 'Each', props: {}, children: props.of.map(item => renderer(() => item)) };
  };

  const h = (type: string | ((props: Record<string, unknown>) => unknown), props: Record<string, unknown> | null, ...children: unknown[]): unknown => {
    if (typeof type === 'function') return type({ ...(props ?? {}), children });
    return { type, props: props ?? {}, children };
  };

  const exports: Record<string, (props: Record<string, unknown>) => VNode> = {};
  vm.runInNewContext(compiled, {
    exports,
    require: (name: string) => {
      if (!(name in modules)) throw new Error(`Unexpected import ${name}`);
      return modules[name];
    },
    h,
    Fragment: 'Fragment',
    If,
    Each,
    setTimeout,
    clearTimeout,
  });

  // Return a reactive-like wrapper where invoking MobileLoopbackPreviewSheet produces a tree
  // bound to closures; because this component uses direct signal reads inside JSX, we wrap
  // the component body via a render helper when we need fresh snapshots by extracting signals.
  return {
    mount: (props: Record<string, unknown>) => exports.MobileLoopbackPreviewSheet!(props),
    native,
    writeText,
    dismissKeyboard,
    runEffects: () => effects.forEach(fn => fn()),
    dispose: () => cleanups.splice(0).reverse().forEach(fn => fn()),
  };
}

/**
 * Reactive harness: compiles JSX with lazy child evaluation so signal updates
 * can be re-evaluated into a fresh VNode snapshot without remounting the component.
 */
function createReactiveSheetHarness(options: { os?: 'ios' | 'android'; clipboardReject?: boolean } = {}) {
  let serial = 0;
  const cleanups: Array<() => void> = [];
  const effects: Array<() => void> = [];
  const native = vi.fn(async (_name: string, _body?: Record<string, unknown>) => true);
  const writeText = vi.fn(async (_text: string) => {
    if (options.clipboardReject) throw new Error('clipboard denied');
  });
  const dismissKeyboard = vi.fn();

  const makeSignal = <T,>(initial: T) => {
    let value = initial;
    const read = () => value;
    read.set = (next: T) => { value = next; };
    return read;
  };

  // Transform return JSX into a thunk `() => (<NativeSheet ...>)` so we can re-render with live signals.
  const source = readFileSync(path.join(root, 'mobile-loopback-preview-sheet.tsx'), 'utf8')
    .replace('return (\n    <NativeSheet', 'return () => (\n    <NativeSheet');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'h',
      jsxFragmentFactory: 'Fragment',
    },
  }).outputText;

  const modules: Record<string, unknown> = {
    nsh: {
      signal: makeSignal,
      cleanup: (fn: () => void) => cleanups.push(fn),
      effect: (fn: () => void) => { effects.push(fn); fn(); },
      untracked: (fn: () => unknown) => fn(),
      Clipboard: { writeText },
      Keyboard: { dismiss: dismissKeyboard },
      platform: { os: options.os ?? 'ios' },
      Text: 'Text',
      View: 'View',
    },
    'nsh/base': { Button: 'Button' },
    './appearance': { nativeChatTextStyle: () => ({ fontSize: 15 }) },
    './file-preview-unavailable': { NativeFilePreviewUnavailable: 'NativeFilePreviewUnavailable' },
    './Icon': { Icon: 'Icon' },
    './i18n': { t: (key: string) => key },
    './model': { id: () => `id-${++serial}` },
    './native-sheet': { NativeSheet: 'NativeSheet' },
    './navigation-actions': { navigationIconActionClass: () => 'sheet-icon-btn' },
    './resource-html-native': { ResourceHTMLView: 'ResourceHTMLView' },
    './runtime': { native },
    './runtime-scope': scopeModule,
    './wide-layout': { wideLayout: () => false },
  };

  const If = (props: { when: unknown; children: unknown[] }) => {
    if (!props.when) return null;
    return { type: 'If', props: {}, children: props.children.flat() };
  };
  const Each = (props: { of: unknown[]; children: unknown[] }) => {
    const renderer = props.children.flat().find(c => typeof c === 'function') as ((item: () => unknown) => unknown) | undefined;
    if (!renderer) return null;
    return { type: 'Each', props: {}, children: props.of.map(item => renderer(() => item)) };
  };
  const h = (type: string | ((props: Record<string, unknown>) => unknown), props: Record<string, unknown> | null, ...children: unknown[]): unknown => {
    if (typeof type === 'function') return type({ ...(props ?? {}), children });
    return { type, props: props ?? {}, children };
  };

  const exports: Record<string, (props: Record<string, unknown>) => () => VNode> = {};
  vm.runInNewContext(compiled, {
    exports,
    require: (name: string) => {
      if (!(name in modules)) throw new Error(`Unexpected import ${name}`);
      return modules[name];
    },
    h,
    Fragment: 'Fragment',
    If,
    Each,
    setTimeout,
    clearTimeout,
  });

  return {
    mount: (props: Record<string, unknown>) => exports.MobileLoopbackPreviewSheet!(props),
    native,
    writeText,
    dismissKeyboard,
    runEffects: () => effects.forEach(fn => fn()),
    dispose: () => cleanups.splice(0).reverse().forEach(fn => fn()),
  };
}

describe('MobileLoopbackPreviewSheet', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('mounts a half-sheet with URL header, copy/reload/close actions, and embedded loopback ResourceHTMLView', () => {
    const harness = createSheetHarness();
    const expectedHost = scope('host-1', '1');
    const remote = { hostID: 'remote-1', targetInstanceID: 'inst-1', targetScopeGeneration: 3 };
    const tree = harness.mount({
      url: 'http://127.0.0.1:4173/docs',
      expectedHost,
      remote,
      onClose: vi.fn(),
    });

    expect(harness.dismissKeyboard).toHaveBeenCalledTimes(1);
    const sheet = findByTestID(tree, 'mobile-loopback-preview-sheet');
    expect(sheet?.type).toBe('NativeSheet');
    expect(sheet?.props.open).toBe(true);
    expect(sheet?.props.detents).toEqual([0.85, 0.98]);
    expect(sheet?.props.viewportDetents).toBe(true);
    expect(sheet?.props.closeOnSwipe).toBe(true);

    const urlText = findByTestID(tree, 'mobile-loopback-preview-url');
    expect(urlText?.children).toEqual(['http://127.0.0.1:4173/docs']);

    const webview = findByTestID(tree, 'mobile-loopback-preview-webview');
    expect(webview?.type).toBe('ResourceHTMLView');
    expect(webview?.props.config).toEqual({
      kind: 'loopback',
      owner: 'loopback-id-1',
      expectedHost,
      url: 'http://127.0.0.1:4173/docs',
      remote,
    });
    expect(Object.isFrozen(webview?.props.config)).toBe(true);
  });

  it('copies the URL with icon feedback and surfaces copy errors via onError', async () => {
    vi.useFakeTimers();
    const harness = createReactiveSheetHarness();
    const render = harness.mount({
      url: 'http://localhost:3000/preview',
      expectedHost: scope('host-2', '2'),
      onClose: vi.fn(),
    });

    let tree = render();
    const copyBtn = findByTestID(tree, 'loopback-preview-copy-url');
    expect(findByType(copyBtn, 'Icon')?.props.name).toBe('file-copy');

    (copyBtn?.props.onPress as () => void)();
    await flush();
    expect(harness.writeText).toHaveBeenCalledWith('http://localhost:3000/preview');

    tree = render();
    expect(findByType(findByTestID(tree, 'loopback-preview-copy-url'), 'Icon')?.props.name).toBe('check');

    vi.advanceTimersByTime(1500);
    tree = render();
    expect(findByType(findByTestID(tree, 'loopback-preview-copy-url'), 'Icon')?.props.name).toBe('file-copy');

    const failHarness = createReactiveSheetHarness({ clipboardReject: true });
    const onError = vi.fn();
    const failRender = failHarness.mount({
      url: 'http://localhost:3000/preview',
      expectedHost: scope('host-2', '2'),
      onClose: vi.fn(),
      onError,
    });
    (findByTestID(failRender(), 'loopback-preview-copy-url')?.props.onPress as () => void)();
    await flush();
    expect(onError).toHaveBeenCalledWith('sessions.sidebar.session.share.copyUrlError');
  });

  it('reloads by closing the previous native owner and mounting a fresh loopback owner', () => {
    const harness = createReactiveSheetHarness();
    const expectedHost = scope('host-3', '3');
    const render = harness.mount({
      url: 'http://127.0.0.1:4173/',
      expectedHost,
      onClose: vi.fn(),
    });

    let tree = render();
    expect(findByTestID(tree, 'mobile-loopback-preview-webview')?.props.config).toMatchObject({ owner: 'loopback-id-1' });

    (findByTestID(tree, 'loopback-preview-reload')?.props.onPress as () => void)();
    expect(harness.native).toHaveBeenCalledWith('resources.web.close', { owner: 'loopback-id-1', expectedHost });

    tree = render();
    expect(findByTestID(tree, 'mobile-loopback-preview-webview')?.props.config).toMatchObject({ owner: 'loopback-id-2' });
  });

  it('shows unavailable fallback on matching owner failure, ignores stale owners, and recovers on retry', () => {
    const harness = createReactiveSheetHarness({ os: 'android' });
    const expectedHost = scope('host-4', '4');
    const render = harness.mount({
      url: 'http://127.0.0.1:4173/',
      expectedHost,
      onClose: vi.fn(),
    });

    let tree = render();
    const onFailed = findByTestID(tree, 'mobile-loopback-preview-webview')?.props.onFailed as (e: { owner: string }) => void;

    // Stale owner failure is ignored.
    onFailed({ owner: 'loopback-stale' });
    expect(findByTestID(render(), 'mobile-loopback-preview-error')).toBeNull();

    // Matching owner failure renders unavailable fallback while keeping header actions intact.
    onFailed({ owner: 'loopback-id-1' });
    tree = render();
    const fallback = findByTestID(tree, 'mobile-loopback-preview-error');
    expect(fallback?.type).toBe('NativeFilePreviewUnavailable');
    expect(fallback?.props.alignTop).toBe(true);
    expect(findByTestID(tree, 'loopback-preview-copy-url')).not.toBeNull();
    expect(findByTestID(tree, 'mobile-loopback-preview-webview')).toBeNull();

    // Retry closes failed owner and remounts webview with a new owner.
    (fallback?.props.retry as () => void)();
    expect(harness.native).toHaveBeenCalledWith('resources.web.close', { owner: 'loopback-id-1', expectedHost });
    tree = render();
    expect(findByTestID(tree, 'mobile-loopback-preview-error')).toBeNull();
    expect(findByTestID(tree, 'mobile-loopback-preview-webview')?.props.config).toMatchObject({ owner: 'loopback-id-2' });
  });

  it('closes native owner once across close button, sheet dismiss, and unmount cleanup', () => {
    const harness = createReactiveSheetHarness();
    const expectedHost = scope('host-5', '5');
    const onClose = vi.fn();
    const render = harness.mount({
      url: 'http://127.0.0.1:4173/',
      expectedHost,
      onClose,
    });

    let tree = render();
    (findByTestID(tree, 'loopback-preview-close')?.props.onPress as () => void)();
    expect(harness.native).toHaveBeenCalledTimes(1);
    expect(harness.native).toHaveBeenCalledWith('resources.web.close', { owner: 'loopback-id-1', expectedHost });
    expect(onClose).not.toHaveBeenCalled();

    // Sheet open becomes false; native dismiss callback finishes closing.
    tree = render();
    const sheet = findByTestID(tree, 'mobile-loopback-preview-sheet');
    expect(sheet?.props.open).toBe(false);
    (sheet?.props.onClose as () => void)();
    expect(onClose).toHaveBeenCalledTimes(1);

    // Subsequent unmount cleanup does not send duplicate close or duplicate onClose.
    harness.dispose();
    expect(harness.native).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
