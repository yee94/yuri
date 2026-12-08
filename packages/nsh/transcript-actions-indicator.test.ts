import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import theme from './theme.json';
import { messageFrom } from './model';

const root = path.dirname(fileURLToPath(import.meta.url));
type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function compileTsx(filename: string) {
  return ts.transpileModule(readFileSync(path.join(root, filename), 'utf8'), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.React, jsxFactory: 'jsx', jsxFragmentFactory: 'Fragment' },
  }).outputText;
}

const errorNoticeCode = compileTsx('error-notice.tsx');
const transcriptActionsCode = compileTsx('transcript-actions.tsx');

function loadTranscriptActions(options: { os?: string; version?: string; scheme?: 'light' | 'dark' } = {}) {
  const platform = { os: options.os ?? 'ios', version: options.version ?? '26.0' };
  const scheme = options.scheme ?? 'dark';
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const jsx = (type: unknown, props: Node['props'], ...children: unknown[]): Node => ({ type, props: props ?? {}, children });
  const createAnimatedValue = (initial: number) => {
    let current = initial;
    return {
      set(next: number) { current = next; },
      timing(to: number) { current = to; return Promise.resolve(); },
      stop() { return Promise.resolve(); },
      interpolate() { return `${current}deg`; },
    };
  };
  const nshMock = {
    cleanup: () => {},
    Clipboard: { writeText: async () => {} },
    colorScheme: () => scheme,
    computed: <T>(fn: () => T) => fn,
    createAnimatedValue,
    effect: (fn: () => void | (() => void)) => { fn(); },
    Image: 'Image',
    lifecycle: () => 'active',
    Overlay: 'Overlay',
    PanResponder: { create: (handlers: Record<string, unknown>) => ({ panHandlers: handlers }) },
    platform,
    reduceMotion: () => false,
    safeArea: () => ({ top: 59, bottom: 34, left: 0, right: 0 }),
    Scroll: 'Scroll',
    signal: <T>(value: T) => Object.assign(() => value, { set(next: T) { value = next; } }),
    Storage: { getItem: async () => null, setItem: async () => {} },
    Text: 'Text',
    token: (name: string) => `token:${name}`,
    View: 'View',
    windowSize: () => ({ width: 393, height: 852 }),
  };
  const setTimeoutMock = (fn: () => void, ms = 0) => {
    const entry = { fn, ms, cleared: false };
    timers.push(entry);
    return entry;
  };
  const clearTimeoutMock = (entry?: { cleared: boolean }) => { if (entry) entry.cleared = true; };

  const noticeExports = {} as Record<string, unknown>;
  vm.runInNewContext(errorNoticeCode, {
    exports: noticeExports, jsx, Fragment: 'Fragment', If: 'If', Each: 'Each', setTimeout: setTimeoutMock, clearTimeout: clearTimeoutMock,
    require(id: string) {
      if (id === 'nsh') return nshMock;
      if (id === 'nsh/base') return { Button: 'Button' };
      if (id === './error-feedback') return { feedbackGeometry: () => ({ top: 0, left: 0, right: 0, maxHeight: 400 }) };
      if (id === './glass-surface') return {
        androidMenuSurface: () => platform.os === 'android'
          ? { backgroundColor: '#1e1e1e', borderWidth: 0.5, glassEffect: 'none', backdropFilter: 'none' }
          : {},
      };
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './i18n') return { t: (key: string) => key };
      if (id === './runtime') return { native: async () => ({ top: 59 }) };
      if (id === './desktop-theme') return { desktopGlassPillStyle: () => ({}) };
      if (id === './theme.json') return theme;
      throw new Error(`Unexpected import in error-notice: ${id}`);
    },
  });

  const exports = {} as typeof import('./transcript-actions');
  vm.runInNewContext(transcriptActionsCode, {
    exports, jsx, Fragment: 'Fragment', If: 'If', Each: 'Each', setTimeout: setTimeoutMock, clearTimeout: clearTimeoutMock,
    require(id: string) {
      if (id === 'nsh') return nshMock;
      if (id === 'nsh/base') return { Button: 'Button' };
      if (id === './kit') return {
        createActive: (active = () => true) => active,
        createTimeout: () => {
          let handle: { cleared: boolean } | undefined;
          const clear = () => { clearTimeoutMock(handle); handle = undefined; };
          return { clear, schedule: (fn: () => void, ms: number) => { clear(); handle = setTimeoutMock(() => { handle = undefined; fn(); }, ms); }, active: () => handle !== undefined };
        },
      };
      if (id === './error-feedback') return { feedbackErrorKey: () => 'native.feedback.operation' };
      if (id === './error-notice') return noticeExports;
      if (id === './i18n') return { t: (key: string) => key };
      if (id === './model') return { record: (v: unknown) => (v && typeof v === 'object' ? v : {}) };
      if (id === './runtime') return { query: () => '' };
      if (id === './state') return { app: { sessions: () => [] }, captureHostRequest: () => async () => ({}) };
      if (id === './transcript-body-model') return { nativeUserCopyText: (message: { text: string }) => message.text };
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './transcript-tools-turn') return { NativeTurnMetrics: 'NativeTurnMetrics' };
      if (id === './transcript-time') return { NativeUserTimestamp: 'NativeUserTimestamp' };
      if (id === './transcript-actions-core') return { createTranscriptActions: () => ({}), nativeRevertFrom: (v: unknown) => v };
      if (id === './transcript-actions-backup') return { historyDraftSnapshot: () => ({}), replaceHistoryDraft: () => true, sameHistoryDraft: () => true };
      if (id === './speech') return { NativeSpeechAction: 'NativeSpeechAction' };
      if (id === './appearance') return { nativeAppearance: { current: () => null } };
      if (id === './chat-preferences-core') return { nativeAssistantTps: () => undefined };
      if (id === './transcript-actions-storage') return { inNativeSessionActionStorageLane: (_: string, fn: () => unknown) => fn() };
      if (id === './desktop-motion') return {
        DESKTOP_BTN_TRANSITION: {},
        DESKTOP_ICON_SPRING_ACTIVE_STYLE: {},
        DesktopConfirmPop: 'DesktopConfirmPop',
        DesktopSpinner: 'DesktopSpinner',
        desktopIconSpringHoverStyle: () => ({}),
        desktopSpringTransition: () => ({}),
      };
      if (id === './desktop-theme') return { desktopPalette: () => ({ success: '#198038' }) };
      if (id === './composer-clipboard') return { stashCopiedMessageForComposer: () => {} };
      if (id === './composer-restoration') return { composerSourceFromMessage: () => ({ text: '' }), restoreNativeComposer: () => ({ text: '', references: [], files: [] }) };
      if (id === '../ui/src/components/chat/message/partUtils') return { hasVisibleText: () => true };
      throw new Error(`Unexpected import in transcript-actions: ${id}`);
    },
  });
  return { ...exports, timers };
}

function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!value || typeof value !== 'object' || !('props' in value)) return [];
  const node = value as Node;
  if (node.type === 'If') {
    if (!node.props.when) return nodes(node.props.else);
    const whenValue = node.props.when;
    return node.children.flatMap(child => nodes(typeof child === 'function' ? child(() => whenValue) : child));
  }
  if (node.type === 'Each') {
    const items = (node.props.of as unknown[]) ?? [];
    const render = node.children[0] as (item: () => unknown, index: () => number) => unknown;
    return items.flatMap((value, index) => nodes(render(() => value, () => index)));
  }
  if (node.type === 'Fragment') return node.children.flatMap(nodes);
  if (typeof node.type === 'function') return nodes((node.type as (p: Record<string, unknown>) => unknown)(node.props));
  return [node, ...node.children.flatMap(nodes)];
}

describe('NativeRevertIndicator Liquid Glass and countdown ring', () => {
  it('renders a Liquid Glass pill on iOS 26 with an UndoCountdown ring inside the redo button and switches to a card when expanded', () => {
    const mod = loadTranscriptActions({ os: 'ios', version: '26.0', scheme: 'dark' });
    const message = messageFrom({ id: 'm1', type: 'user', text: 'Reverted prompt' })!;
    const items = [{ id: 'm1', message, text: 'Reverted prompt' }];

    const collapsedTree = nodes(mod.NativeRevertIndicator({
      revert: () => ({ messageID: 'm1', files: ['a.ts'] }),
      items: () => items,
      fileSummary: () => 'a.ts',
      busy: () => false,
      collapsed: () => true,
      onToggleCollapsed: vi.fn(),
      onRedo: vi.fn(),
      onFork: vi.fn(),
      onRestore: vi.fn(),
    }));
    const surface = collapsedTree.find(node => node.props.testID === 'history-revert-indicator')!;
    expect(surface.props.style).toMatchObject({ borderRadius: 999, glassEffect: 'regular' });
    // Countdown ring renders two clipped SVG arc Images inside the primary redo pill.
    const images = collapsedTree.filter(node => node.type === 'Image');
    expect(images).toHaveLength(2);
    expect(String(images[0]?.props.src)).toContain('data:image/svg+xml,');
    // Expanded items are hidden while collapsed.
    expect(collapsedTree.find(node => node.props.testID === 'history-revert-restore-m1')).toBeUndefined();

    const expandedTree = nodes(mod.NativeRevertIndicator({
      revert: () => ({ messageID: 'm1', files: ['a.ts'] }),
      items: () => items,
      fileSummary: () => 'a.ts',
      busy: () => false,
      collapsed: () => false,
      onToggleCollapsed: vi.fn(),
      onRedo: vi.fn(),
      onFork: vi.fn(),
      onRestore: vi.fn(),
    }));
    const card = expandedTree.find(node => node.props.testID === 'history-revert-indicator')!;
    expect(card.props.style).toMatchObject({ borderRadius: 22, glassEffect: 'regular', borderCurve: 'continuous' });
    expect(expandedTree.find(node => node.props.testID === 'history-revert-fork-m1')).toBeDefined();
    expect(expandedTree.find(node => node.props.testID === 'history-revert-restore-m1')).toBeDefined();
  });

  it('uses the solid Android surface without blur or glassEffect on Android', () => {
    const mod = loadTranscriptActions({ os: 'android', version: '15', scheme: 'dark' });
    const tree = nodes(mod.NativeRevertIndicator({
      revert: () => ({ messageID: 'm1', files: [] }),
      items: () => [],
      fileSummary: () => '',
      busy: () => false,
      collapsed: () => true,
      onToggleCollapsed: vi.fn(),
      onRedo: vi.fn(),
      onFork: vi.fn(),
      onRestore: vi.fn(),
    }));
    const surface = tree.find(node => node.props.testID === 'history-revert-indicator')!;
    expect(surface.props.style).toMatchObject({ borderRadius: 999, glassEffect: 'none', backdropFilter: 'none' });
  });

  it('hides the revert indicator while an edit commit is in flight', () => {
    const mod = loadTranscriptActions({ os: 'ios', version: '26.0', scheme: 'dark' });
    const history = mod.createNativeTranscriptHistory({
      chat: {
        draft: Object.assign(() => '', { set() {} }) as never,
        attachments: Object.assign(() => [], { set() {} }) as never,
        messages: () => [],
        active: () => true,
        busy: () => false,
        sending: () => false,
        pendingSend: () => null,
        queueEdit: () => null,
        draftStatus: () => 'ready',
        load: async () => {},
        revert: Object.assign(() => ({ messageID: 'm1', files: [] }), { set() {} }) as never,
        committingEdit: () => 'm1',
        referenceDocument: () => ({ text: '', references: [], scope: { host: 'h', draft: 's', directory: '/repo' } }),
        referenceScope: { host: 'h', draft: 's', directory: '/repo' },
        setReferenceDocument: () => true,
        flushDraft: async () => {},
      },
      target: { kind: 'session', id: 's', title: 't', directory: '/repo' },
      current: () => true,
      key: 'k',
      storageKey: 'sk',
      onOpenChat: vi.fn(),
    });
    const tree = nodes(history.Indicator());
    expect(tree.find(node => node.props.testID === 'history-revert-indicator')).toBeUndefined();
  });
});
