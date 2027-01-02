import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = await vi.hoisted(async () => {
  const { createTestNshRuntime } = await import('./kit/test-signals');
  const storageMap = new Map<string, string>();
  const platformState = { os: 'macos' as 'macos' | 'windows' | 'linux' | 'ios' | 'android' };
  const requests: Array<{ path: string; method: string; body: unknown }> = [];
  const runtimeScopeRef = {
    current: { hostID: 'host-local', lease: 'lease-1' } as { hostID: string; lease: string } | null,
  };
  const rt = createTestNshRuntime();

  return {
    rt,
    platformState,
    requests,
    runtimeScopeRef,
    storageMap,
    reset() {
      rt.disposeAll();
      storageMap.clear();
      requests.length = 0;
      platformState.os = 'macos';
      runtimeScopeRef.current = { hostID: 'host-local', lease: 'lease-1' };
    },
  };
});

vi.mock('nsh', () => ({
  signal: <T,>(initial: T) => hoisted.rt.signal(initial),
  computed: <T,>(fn: () => T) => hoisted.rt.computed(fn),
  effect: (fn: () => void) => hoisted.rt.effect(fn),
  batch: <T,>(fn: () => T) => hoisted.rt.batch(fn),
  untracked: <T,>(fn: () => T) => hoisted.rt.untracked(fn),
  cleanup: (fn: () => void) => hoisted.rt.cleanup(fn),
  createContext: <T,>(defaultValue: T) => {
    const stack: T[] = [];
    const read = (() => (stack.length > 0 ? stack[stack.length - 1]! : defaultValue)) as {
      (): T;
      Provider: (props: { value: T; children?: unknown }) => unknown;
    };
    read.Provider = props => {
      stack.push(props.value);
      try {
        return typeof props.children === 'function'
          ? (props.children as () => unknown)()
          : props.children;
      } finally {
        stack.pop();
      }
    };
    return read;
  },
  platform: new Proxy(hoisted.platformState, {
    get(target, prop) {
      return target[prop as keyof typeof target];
    },
  }),
  reduceMotion: () => true,
  createMotion: () => ({ style: {}, reset() {}, stop() {} }),
  keymap: { bind: () => () => {} },
  Clipboard: { writeText: vi.fn(async () => {}) },
  openUrl: vi.fn(async () => {}),
  Overlay: 'Overlay',
  Scroll: 'Scroll',
  Text: 'Text',
  View: 'View',
  Storage: {
    getItem: async (key: string) => hoisted.storageMap.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      hoisted.storageMap.set(key, value);
    },
    removeItem: async (key: string) => {
      hoisted.storageMap.delete(key);
    },
  },
}));

vi.mock('nsh/base', () => ({
  Button: 'Button',
  Input: 'Input',
}));

vi.mock('./i18n', () => ({
  t: (key: string) => key,
}));

vi.mock('./runtime', () => ({
  bindRemoteRequest: (_scope: unknown, target: { scopeGeneration: string }) => async (path: string, method: string, body: unknown) => {
    hoisted.requests.push({ path, method, body });
    return { data: { text: `Answer from ${target.scopeGeneration}` } };
  },
  bindRequest: () => async (path: string, method = 'GET', body?: unknown) => {
    hoisted.requests.push({ path, method, body });
    return { data: { text: 'Quick side answer' } };
  },
}));

vi.mock('./state', () => ({
  resolveActiveHostRuntime: () => null,
  app: {
    runtimeScope: () => hoisted.runtimeScopeRef.current,
    connection: () => ({ id: 'local', url: 'http://127.0.0.1:3456' }),
  },
}));

vi.mock('./chat-btw', () => ({
  NativeConversationQuoteChips: 'NativeConversationQuoteChips',
}));

vi.mock('./message-text', () => ({
  NativeConversationMessageText: 'NativeConversationMessageText',
  NativeMessageText: 'NativeMessageText',
}));

vi.mock('./chat-identity', () => ({
  NativeModelLogo: 'NativeModelLogo',
}));

vi.mock('./transcript-body-markdown', () => ({
  nativeTranscriptMarkdownStyles: () => ({}),
}));

vi.mock('./transcript-tools-turn', () => ({
  NativeTurnMetrics: 'NativeTurnMetrics',
}));

vi.mock('./assistants-send-flight', () => ({
  nativeSessionUserBubbleStyle: () => ({}),
}));

vi.mock('./appearance', () => ({
  nativeChatTextStyle: () => ({}),
}));

vi.mock('./desktop-theme', () => ({
  DESKTOP_GEOMETRY: {
    sidebarDefaultWidth: 264,
    sidebarMinWidth: 220,
    sidebarMaxWidth: 420,
    contextPanelDefaultWidth: 460,
    contextPanelMinWidth: 320,
    contextPanelMaxWidth: 960,
    rightSidebarDefaultWidth: 240,
    rightSidebarMinWidth: 200,
    rightSidebarMaxWidth: 420,
    bottomTerminalDefaultHeight: 240,
    bottomTerminalMinHeight: 140,
    bottomTerminalMaxHeight: 540,
  },
  desktopPalette: () => ({
    dark: true,
    background: '#111',
    elevated: '#1a1a1a',
    composerSurface: '#1e1e1e',
    border: '#333',
    hover: '#2a2a2a',
    muted: '#222',
    foreground: '#fff',
    mutedForeground: '#999',
  }),
}));

vi.mock('./desktop-motion', () => ({
  DESKTOP_BTN_TRANSITION: {},
  DESKTOP_SEND_ACTIVE_STYLE: {},
  DESKTOP_SOLID_ACTIVE_STYLE: {},
  DesktopSpinner: 'DesktopSpinner',
  desktopConfigureDisclosureLayout: () => {},
  desktopSendButtonHoverStyle: () => ({}),
}));

vi.mock('./desktop-shortcuts', () => ({
  emitDesktopShortcutCommand: vi.fn(),
}));

import { emitDesktopShortcutCommand } from './desktop-shortcuts';
import {
  createDesktopWindowState,
  desktopCloseContextTab,
  desktopResetForHostSwitch,
  desktopState,
  disposeDesktopWindowState,
  runWithDesktopWindowState,
  setDesktopState,
} from './desktop-state';
import {
  anchorBoundsFromEditorRange,
  consumeDesktopSelectionShortcut,
  createDesktopDiffSelectionController,
  createDesktopTextSelectionController,
  DESKTOP_DIFF_SELECTION_OUTSIDE_GRACE_MS,
  DESKTOP_SELECTION_CLEAR_DELAY_MS,
  DESKTOP_SELECTION_MENU_RELEASE_DELAY_MS,
  desktopAddConversationQuote,
  desktopClearAdmittedConversationQuotes,
  desktopConversationQuoteKey,
  desktopConversationQuotes,
  desktopRemoveConversationQuote,
  desktopResetSelectionState,
  formatCodeSelectionQuote,
  formatDesktopSelectionShortcut,
  isAnchorYInsideViewport,
  isPointInsideMeasuredRect,
  normalizeEditorSelectionRange,
  normalizeZoomedPageBounds,
  registerDesktopSelection,
  unregisterDesktopSelection,
} from './desktop-selection-core';
import {
  desktopBtwTabId,
  desktopCanOpenBtw,
  desktopOpenBtw,
  desktopResetBtwState,
  desktopSyncBtwModel,
  getDesktopBtwEntry,
} from './desktop-btw-core';

describe('desktop selection & btw alignment', () => {
  beforeEach(() => {
    hoisted.reset();
    vi.clearAllMocks();
    vi.useFakeTimers();
    createDesktopWindowState('main');
    setDesktopState({
      activeMainTab: 'chat',
      activeChat: {
        kind: 'session',
        id: 'ses_1',
        title: 'Main Session',
        directory: '/workspace/yuri',
      },
      contextTabs: [],
      activeContextTabId: null,
      contextPanelOpen: false,
    });
  });

  afterEach(() => {
    desktopResetSelectionState('main');
    desktopResetBtwState('main');
    disposeDesktopWindowState('win-2');
    vi.useRealTimers();
  });

  it('formats compact selection shortcuts for macOS and non-macOS', () => {
    hoisted.platformState.os = 'macos';
    expect(formatDesktopSelectionShortcut('mod+l')).toBe('⌘L');
    expect(formatDesktopSelectionShortcut('mod+shift+s')).toBe('⇧⌘S');

    hoisted.platformState.os = 'windows';
    expect(formatDesktopSelectionShortcut('mod+l')).toBe('Ctrl+L');
    expect(formatDesktopSelectionShortcut('mod+shift+s')).toBe('Ctrl+Shift+S');
  });

  it('normalizes editor selections and excludes trailing column-0 line', () => {
    expect(normalizeEditorSelectionRange({ anchor: { line: 2, column: 4 }, head: { line: 2, column: 4 } })).toBeNull();

    // Forward single-line selection
    expect(
      normalizeEditorSelectionRange({ anchor: { line: 4, column: 2 }, head: { line: 4, column: 10 } }),
    ).toEqual({
      start: { line: 4, column: 2 },
      end: { line: 4, column: 10 },
      startLine: 5,
      endLine: 5,
    });

    // Reverse multi-line selection ending at column 0 of line 8 => lines 6-8 (1-based: 6..8)
    expect(
      normalizeEditorSelectionRange({ anchor: { line: 8, column: 0 }, head: { line: 5, column: 0 } }),
    ).toEqual({
      start: { line: 5, column: 0 },
      end: { line: 8, column: 0 },
      startLine: 6,
      endLine: 8,
    });
  });

  it('picks the first visible non-empty editor range pageBounds for menu anchoring', () => {
    const offscreenLocal = { origin: { x: 10, y: -40 }, size: { width: 90, height: 20 } };
    const offscreenPage = { origin: { x: 120, y: 20 }, size: { width: 90, height: 20 } };
    const first = { origin: { x: 120, y: 80 }, size: { width: 90, height: 20 } };
    const second = { origin: { x: 120, y: 100 }, size: { width: 140, height: 20 } };
    expect(
      anchorBoundsFromEditorRange([
        { bounds: first, pageBounds: { origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } } },
        { bounds: offscreenLocal, pageBounds: offscreenPage },
        { bounds: first, pageBounds: first },
        { bounds: second, pageBounds: second },
      ]),
    ).toEqual(first);
    // Falls back to the first valid pageBounds if all rows report above the viewport
    expect(anchorBoundsFromEditorRange([{ bounds: offscreenLocal, pageBounds: offscreenPage }])).toEqual(offscreenPage);
    expect(anchorBoundsFromEditorRange([])).toBeNull();
  });

  it('evaluates measured view rect containment and viewport anchor visibility', () => {
    const rect = {
      pagePosition: { x: 100, y: 200 },
      bounds: { origin: { x: 0, y: 0 }, size: { width: 400, height: 300 } },
    };
    expect(isPointInsideMeasuredRect({ x: 150, y: 250 }, rect)).toBe(true);
    expect(isPointInsideMeasuredRect({ x: 99, y: 250 }, rect)).toBe(false);
    expect(isPointInsideMeasuredRect({ x: 150, y: 501 }, rect)).toBe(false);
    expect(isPointInsideMeasuredRect({ x: 150, y: 250 }, null)).toBe(false);

    expect(isAnchorYInsideViewport(200, rect)).toBe(true);
    expect(isAnchorYInsideViewport(500, rect)).toBe(true);
    expect(isAnchorYInsideViewport(195, rect)).toBe(false);
    expect(isAnchorYInsideViewport(505, rect)).toBe(false);

    // Zoomed viewport scales local bounds sizes into root coordinates.
    expect(isPointInsideMeasuredRect({ x: 550, y: 540 }, rect, 1.2)).toBe(true);
    expect(isPointInsideMeasuredRect({ x: 581, y: 540 }, rect, 1.2)).toBe(false);
    expect(isAnchorYInsideViewport(555, rect, 2, 1.2)).toBe(true);
    expect(isAnchorYInsideViewport(565, rect, 2, 1.2)).toBe(false);
  });

  it('normalizes zoomed TextView selection pageBounds idempotently across unpatched and patched native cores', () => {
    const local = { origin: { x: 89.65, y: 3324.5 }, size: { width: 55.56, height: 22 } };
    // Unpatched nsh-core: page = tv.page + local.origin, size = local.size (zoom=1.1 -> shifted up by 332.45pt)
    const unpatched = { origin: { x: 90.65, y: 41.9 }, size: { width: 55.56, height: 22 } };
    const fixed = normalizeZoomedPageBounds(unpatched, local, 1.1)!;
    expect(fixed.origin.x).toBeCloseTo(90.65 + 89.65 * 0.1, 3);
    expect(fixed.origin.y).toBeCloseTo(41.9 + 3324.5 * 0.1, 3);
    expect(fixed.size.width).toBeCloseTo(55.56 * 1.1, 3);
    expect(fixed.size.height).toBeCloseTo(22 * 1.1, 3);

    // Patched nsh-core already scales local origin and size: must never double-scale.
    expect(normalizeZoomedPageBounds(fixed, local, 1.1)).toEqual(fixed);

    // Zoomed out (< 1): shifts downward offset back up to exact root position, idempotent too.
    const unpatchedZoomOut = { origin: { x: 100, y: 800 }, size: { width: 60, height: 20 } };
    const localZoomOut = { origin: { x: 50, y: 2000 }, size: { width: 60, height: 20 } };
    const fixedZoomOut = normalizeZoomedPageBounds(unpatchedZoomOut, localZoomOut, 0.85)!;
    expect(fixedZoomOut.origin.x).toBeCloseTo(100 - 50 * 0.15, 3);
    expect(fixedZoomOut.origin.y).toBeCloseTo(800 - 2000 * 0.15, 3);
    expect(fixedZoomOut.size.width).toBeCloseTo(60 * 0.85, 3);
    expect(fixedZoomOut.size.height).toBeCloseTo(20 * 0.85, 3);
    expect(normalizeZoomedPageBounds(fixedZoomOut, localZoomOut, 0.85)).toEqual(fixedZoomOut);

    // Zoom === 1 returns the original reference untouched.
    expect(normalizeZoomedPageBounds(unpatched, local, 1)).toBe(unpatched);
  });

  it('applies per-window zoom normalization in text selection controller for tall tables', async () => {
    setDesktopState({ zoomFactor: 1.1 });
    const tv = {
      node: {
        clearSelection: vi.fn(),
        measure: vi.fn(async () => ({
          pagePosition: { x: 40, y: -3282.6 },
          bounds: { origin: { x: 0, y: 0 }, size: { width: 620, height: 3400 } },
        })),
      } as any,
      selectedText: vi.fn(async () => '存储策略'),
    };
    const controller = createDesktopTextSelectionController({
      allowed: () => true,
      canAddToChat: () => true,
      canAddToSideChat: () => true,
      onAddToChat: vi.fn(),
      onAddToSideChat: vi.fn(),
    });

    const local = { origin: { x: 90, y: 3324.5 }, size: { width: 56, height: 22 } };
    const unpatchedPage = { origin: { x: 130, y: 41.9 }, size: { width: 56, height: 22 } };
    controller.onQuoteSelection(tv as any, '存储策略', {
      text: '存储策略',
      bounds: local,
      pageBounds: unpatchedPage,
    });
    const anchor = controller.anchor() as { origin: { x: number; y: number }; size: { width: number; height: number } };
    expect(anchor.origin.x).toBeCloseTo(139, 3);
    expect(anchor.origin.y).toBeCloseTo(374.35, 3);
    expect(anchor.size.width).toBeCloseTo(61.6, 3);
    expect(anchor.size.height).toBeCloseTo(24.2, 3);

    // Click inside zoomed right edge (40 + 620 * 1.1 = 722 > 660) does not clear native highlight.
    controller.handlePressOutside({ pagePosition: { x: 700, y: 380 } });
    await Promise.resolve();
    expect(tv.node.clearSelection).not.toHaveBeenCalled();
  });

  it('formats code selection quotes with file/line header and safe markdown fence', () => {
    expect(
      formatCodeSelectionQuote({
        path: '/workspace/yuri/src/index.ts',
        startLine: 10,
        endLine: 12,
        language: 'ts',
        code: '  const x = 1;\n  return x;\n',
      }),
    ).toBe('`index.ts:10-12`\n```ts\n  const x = 1;\n  return x;\n```');

    expect(
      formatCodeSelectionQuote({
        path: 'README.md',
        startLine: 5,
        endLine: 5,
        language: 'markdown',
        code: '```ts\nhello();\n```',
      }),
    ).toBe('`README.md:5`\n````markdown\n```ts\nhello();\n```\n````');

    expect(formatCodeSelectionQuote({ path: 'empty.ts', code: '   \n\n' })).toBe('');
  });

  it('keeps single active selection per window and isolates shortcuts across windows', () => {
    createDesktopWindowState('win-2');
    const dismissA = vi.fn();
    const chatA = vi.fn();
    const btwA = vi.fn();
    const dismissB = vi.fn();
    const chatB = vi.fn();
    const btwB = vi.fn();
    const ownerA = {};
    const ownerB = {};
    const ownerWin2 = {};
    const chatWin2 = vi.fn();

    registerDesktopSelection(ownerA, { addToChat: chatA, addToSideChat: btwA, dismiss: dismissA }, 'main');
    registerDesktopSelection(ownerB, { addToChat: chatB, addToSideChat: btwB, dismiss: dismissB }, 'main');
    registerDesktopSelection(ownerWin2, { addToChat: chatWin2, dismiss: vi.fn() }, 'win-2');

    expect(dismissA).toHaveBeenCalledTimes(1);
    expect(dismissB).not.toHaveBeenCalled();

    expect(consumeDesktopSelectionShortcut('chat', 'main')).toBe(true);
    expect(chatB).toHaveBeenCalledTimes(1);
    expect(chatA).not.toHaveBeenCalled();
    expect(chatWin2).not.toHaveBeenCalled();

    expect(consumeDesktopSelectionShortcut('btw', 'main')).toBe(true);
    expect(btwB).toHaveBeenCalledTimes(1);

    // win-2 has no side-chat handler => shortcut is not consumed
    expect(consumeDesktopSelectionShortcut('btw', 'win-2')).toBe(false);
    expect(consumeDesktopSelectionShortcut('chat', 'win-2')).toBe(true);
    expect(chatWin2).toHaveBeenCalledTimes(1);

    unregisterDesktopSelection(ownerB, 'main');
    expect(consumeDesktopSelectionShortcut('chat', 'main')).toBe(false);
  });

  it('stages, deduplicates, focuses composer, and selectively clears admitted conversation quotes', () => {
    const target = desktopState.activeChat()!;
    const key = desktopConversationQuoteKey(target);

    setDesktopState('activeMainTab', 'usage');
    expect(desktopAddConversationQuote('First quote', target)).toBe(true);
    expect(desktopAddConversationQuote('First quote', target)).toBe(true);
    expect(desktopAddConversationQuote('Second quote', target)).toBe(true);

    expect(desktopState.activeMainTab()).toBe('chat');
    expect(emitDesktopShortcutCommand).toHaveBeenCalledWith('focus-input', 'main');
    expect(desktopConversationQuotes(key)).toEqual(['First quote', 'Second quote']);

    // Simulate quote added while first batch is in flight
    desktopClearAdmittedConversationQuotes(key, ['First quote']);
    expect(desktopConversationQuotes(key)).toEqual(['Second quote']);

    desktopRemoveConversationQuote(key, 0);
    expect(desktopConversationQuotes(key)).toEqual([]);
  });

  it('handles TextView selection press-clear race and dispatches markdown to chat or BTW', async () => {
    const addToChat = vi.fn();
    const addToSideChat = vi.fn();
    const clearA = vi.fn();
    const clearB = vi.fn();
    const tvA = {
      node: { clearSelection: clearA } as any,
      selectedText: vi.fn(async () => '**Quoted markdown**'),
    };
    const tvB = {
      node: { clearSelection: clearB } as any,
      selectedText: vi.fn(async () => '`code snippet`'),
    };
    const bounds = { origin: { x: 40, y: 120 }, size: { width: 200, height: 24 } };

    const controller = createDesktopTextSelectionController({
      allowed: () => true,
      canAddToChat: () => true,
      canAddToSideChat: () => true,
      onAddToChat: addToChat,
      onAddToSideChat: addToSideChat,
    });

    controller.onQuoteSelection(tvA as any, 'Quoted markdown', { text: 'Quoted markdown', pageBounds: bounds });
    await Promise.resolve();
    expect(controller.open()).toBe(true);
    expect(controller.anchor()).toEqual(bounds);

    // Simulate hovering/pressing menu pill while native view transiently clears selection
    controller.holdMenuPress();
    controller.onQuoteSelection(tvA as any, '');
    vi.advanceTimersByTime(DESKTOP_SELECTION_CLEAR_DELAY_MS + 20);
    expect(controller.open()).toBe(true);

    // Triggering action uses cached markdown even if live selectedText now returns empty
    tvA.selectedText.mockResolvedValueOnce('');
    await controller.addToChat();

    expect(addToChat).toHaveBeenCalledWith('**Quoted markdown**');
    expect(clearA).toHaveBeenCalledTimes(1);
    expect(controller.open()).toBe(false);

    // Switching selection to another TextView clears the previous one and dispatches to BTW
    controller.onQuoteSelection(tvA as any, 'Old text', { text: 'Old text', pageBounds: bounds });
    controller.onQuoteSelection(tvB as any, 'code snippet', { text: 'code snippet', pageBounds: bounds });
    expect(clearA).toHaveBeenCalledTimes(2);
    await Promise.resolve();

    await controller.addToSideChat();
    expect(addToSideChat).toHaveBeenCalledWith('`code snippet`');
    expect(clearB).toHaveBeenCalledTimes(1);

    // Releasing press after transient clear drops the selection cleanly
    controller.onQuoteSelection(tvB as any, 'Another', { text: 'Another', pageBounds: bounds });
    controller.holdMenuPress();
    controller.onQuoteSelection(tvB as any, '');
    controller.releaseMenuPress();
    vi.advanceTimersByTime(DESKTOP_SELECTION_MENU_RELEASE_DELAY_MS + 10);
    expect(controller.open()).toBe(false);

    // Clicking outside the TextView clears native highlight; clicking inside hides menu without clearing native drag
    const measureB = vi.fn(async () => ({
      pagePosition: { x: 10, y: 100 },
      bounds: { origin: { x: 0, y: 0 }, size: { width: 300, height: 80 } },
    }));
    (tvB.node as any).measure = measureB;
    controller.onQuoteSelection(tvB as any, 'Inside press', { text: 'Inside press', pageBounds: bounds });
    await Promise.resolve();
    const clearCountBeforeInside = clearB.mock.calls.length;
    controller.handlePressOutside({ pagePosition: { x: 50, y: 140 } });
    await Promise.resolve();
    expect(controller.open()).toBe(false);
    expect(clearB).toHaveBeenCalledTimes(clearCountBeforeInside);

    controller.onQuoteSelection(tvB as any, 'Outside press', { text: 'Outside press', pageBounds: bounds });
    await Promise.resolve();
    controller.handlePressOutside({ pagePosition: { x: 400, y: 140 } });
    await Promise.resolve();
    expect(controller.open()).toBe(false);
    expect(clearB).toHaveBeenCalledTimes(clearCountBeforeInside + 1);
  });

  it('anchors DiffView line selection to its end line, follows scroll visibility, and clears native selection on blur', async () => {
    const addToChat = vi.fn();
    const addToSideChat = vi.fn();
    const setSelectedLines = vi.fn();
    const diffRect = {
      pagePosition: { x: 500, y: 100 },
      bounds: { origin: { x: 0, y: 0 }, size: { width: 500, height: 400 } },
    };
    let anchorY = 260;
    const makeAnchorNode = () =>
      ({
        measure: vi.fn(async () => ({
          pagePosition: { x: 500, y: anchorY },
          bounds: { origin: { x: 0, y: 0 }, size: { width: 500, height: 0 } },
        })),
      }) as any;

    const diffView = {
      node: {
        measure: vi.fn(async () => diffRect),
      },
      selectedText: vi.fn(async () => 'if (ready) {\n  run();\n}'),
      setSelectedLines,
    };

    const controller = createDesktopDiffSelectionController({
      getRef: () => diffView as any,
      allowed: () => true,
      canAddToChat: () => true,
      canAddToSideChat: () => true,
      formatQuote: ({ range, text }) =>
        formatCodeSelectionQuote({
          path: 'packages/nsh/desktop-sidebar-remote.tsx',
          startLine: range.start + 1,
          endLine: range.end + 1,
          language: 'tsx',
          code: text,
        }),
      onAddToChat: addToChat,
      onAddToSideChat: addToSideChat,
    });

    // Selecting lines 937-938 (0-based 936..937) emits a zero-height annotation at end line 937
    controller.onLineSelectionChange({ side: 'new', start: 936, end: 937 });
    await Promise.resolve();

    const firstAnnotations = controller.annotations();
    expect(firstAnnotations).toHaveLength(1);
    expect(firstAnnotations[0]!.side).toBe('new');
    expect(firstAnnotations[0]!.line).toBe(937);
    const firstAnchorId = firstAnnotations[0]!.id;

    const anchorA = makeAnchorNode();
    controller.attachAnchorNode(firstAnchorId, anchorA);
    expect(controller.anchor()).toBe(anchorA);
    expect(controller.open()).toBe(true);

    // Extending upward to line 935 keeps the same end line (937) and preserves the anchor node without flicker
    controller.onLineSelectionChange({ side: 'new', start: 935, end: 937 });
    await Promise.resolve();
    expect(controller.annotations()[0]!.id).toBe(firstAnchorId);
    expect(controller.anchor()).toBe(anchorA);

    // Scrolling the anchor above the DiffView viewport hides the overlay; scrolling back shows it again
    anchorY = 60;
    controller.syncAnchorVisibility();
    await vi.waitFor(() => {
      expect(controller.anchorInView()).toBe(false);
    });
    expect(controller.open()).toBe(false);

    anchorY = 240;
    controller.syncAnchorVisibility();
    await vi.waitFor(() => {
      expect(controller.anchorInView()).toBe(true);
    });
    expect(controller.open()).toBe(true);

    // Clicking another line in the gutter fires onPressOutside then onLineSelectionChange in the same turn:
    // the pending outside-blur timer must be cancelled and must NOT clear the new selection
    controller.handlePressOutside();
    controller.onLineSelectionChange({ side: 'new', start: 939, end: 940 });
    await Promise.resolve();
    vi.advanceTimersByTime(DESKTOP_DIFF_SELECTION_OUTSIDE_GRACE_MS + 10);
    expect(setSelectedLines).not.toHaveBeenCalled();
    const secondAnnotations = controller.annotations();
    expect(secondAnnotations[0]!.line).toBe(940);
    expect(secondAnnotations[0]!.id).not.toBe(firstAnchorId);

    const anchorB = makeAnchorNode();
    controller.attachAnchorNode(secondAnnotations[0]!.id, anchorB);
    expect(controller.anchor()).toBe(anchorB);
    expect(controller.open()).toBe(true);

    // Clicking outside DiffView (or on code text) blurs and clears native DiffView selection
    controller.handlePressOutside();
    vi.advanceTimersByTime(DESKTOP_DIFF_SELECTION_OUTSIDE_GRACE_MS + 10);
    expect(setSelectedLines).toHaveBeenCalledWith(null);
    expect(controller.open()).toBe(false);
    expect(controller.annotations()).toEqual([]);

    // Re-select and dispatch via shortcut -> clears native selection and forwards formatted quote
    controller.onLineSelectionChange({ side: 'new', start: 936, end: 937 });
    await Promise.resolve();
    expect(consumeDesktopSelectionShortcut('btw', 'main')).toBe(true);
    expect(setSelectedLines).toHaveBeenCalledTimes(2);
    expect(addToSideChat).toHaveBeenCalledWith(
      '`desktop-sidebar-remote.tsx:937-938`\n```tsx\nif (ready) {\n  run();\n}\n```',
    );
  });

  it('isolates matching session IDs by instance and drops late answers after a remote reconnect', async () => {
    const target = desktopState.activeChat()!;
    const remote = { hubId: 'hub', hostId: 'peer', instanceId: 'one', scopeGeneration: 'first' };
    const second = { ...remote, instanceId: 'two' };
    const renewed = { ...remote, scopeGeneration: 'renewed' };
    desktopOpenBtw({ target, quote: 'Local' });
    desktopOpenBtw({ target: { ...target, remote: second }, quote: 'Other instance' });
    desktopOpenBtw({ target: { ...target, remote }, question: 'First question' });
    expect(desktopState.contextTabs()).toHaveLength(3);
    const entry = getDesktopBtwEntry(target.id, 'main', remote)!;
    entry.owner.edit('Keep this draft');
    expect(desktopOpenBtw({ target: { ...target, remote }, question: 'Busy' })).toBe(false);
    desktopOpenBtw({ target: { ...target, remote: renewed } });
    await Promise.resolve(); await Promise.resolve();
    expect(entry.owner.snapshot()).toMatchObject({ draft: 'Keep this draft', turns: [{ status: 'cancelled', answer: '' }] });
    expect(entry.owner.submit()).toBe(true);
    await Promise.resolve(); await Promise.resolve();
    expect(entry.owner.snapshot().turns.at(-1)?.answer).toBe('Answer from renewed');
    expect(hoisted.requests).toHaveLength(2);
    desktopCloseContextTab(desktopBtwTabId(target.id, renewed));
    expect(entry.hasTurns()).toBe(true);
    expect(desktopOpenBtw({ target: { ...target, remote: renewed } })).toBe(true);
    expect(getDesktopBtwEntry(target.id, 'main', renewed)).toBe(entry);
    expect(entry.owner.snapshot().turns.at(-1)?.answer).toBe('Answer from renewed');
    expect(hoisted.requests).toHaveLength(2);
    expect(getDesktopBtwEntry(target.id, 'main')?.owner.snapshot().quotes).toEqual(['Local']);
    expect(getDesktopBtwEntry(target.id, 'main', second)?.owner.snapshot().quotes).toEqual(['Other instance']);
    desktopResetForHostSwitch();
    expect(entry.owner.isCurrent()).toBe(false);
    expect(getDesktopBtwEntry(target.id, 'main', renewed)).toBeNull();
  });

  it('resumes a swarm side conversation only for the same account and writer', async () => {
    const remote = { hubId: '__yuri_swarm__', hostId: 'peer', instanceId: 'writer', scopeGeneration: 'swarm:default:e3@loc#i%3Aa%3An' };
    const target = { ...desktopState.activeChat()!, id: 'sid_swarm', remote };
    desktopOpenBtw({ target, question: 'Question' });
    await Promise.resolve(); await Promise.resolve();
    expect(hoisted.requests.at(-1)).toMatchObject({ path: '/api/yuri/swarm/catalog/session/generate', method: 'POST',
      body: { sid: 'sid_swarm', accountScope: 'i:a:n', deviceId: 'peer', gatewayId: 'writer', writerEpoch: 3 } });
    desktopCloseContextTab(desktopBtwTabId(target.id, remote));
    expect(getDesktopBtwEntry(target.id, 'main', remote)?.hasTurns()).toBe(true);
    expect(getDesktopBtwEntry(target.id, 'main', { ...remote, scopeGeneration: 'swarm:default:e3@loc#other' })).toBeNull();
  });

  it('opens desktop BTW tab with quotes and retires it when tab closes or host resets', () => {
    expect(desktopCanOpenBtw()).toBe(true);
    const target = desktopState.activeChat()!;

    expect(
      desktopOpenBtw({
        target,
        quote: '`app.ts:1-2`\n```ts\nconst a = 1;\n```',
        model: { providerID: 'anthropic', modelID: 'claude-4', label: 'Claude 4' },
      }),
    ).toBe(true);

    const tabId = desktopBtwTabId('ses_1');
    expect(desktopState.contextPanelOpen()).toBe(true);
    expect(desktopState.activeContextTabId()).toBe(tabId);
    expect(desktopState.contextTabs().some(tab => tab.id === tabId && tab.kind === 'btw')).toBe(true);

    const entry = getDesktopBtwEntry('ses_1', 'main');
    expect(entry).not.toBeNull();
    expect(entry!.hasTurns()).toBe(false);
    expect(entry!.owner.snapshot().quotes).toEqual(['`app.ts:1-2`\n```ts\nconst a = 1;\n```']);
    expect(entry!.model()?.label).toBe('Claude 4');

    desktopSyncBtwModel(target, { providerID: 'openai', modelID: 'gpt-5', label: 'GPT-5' }, 'main');
    expect(entry!.model()?.label).toBe('GPT-5');

    // Second quote appends to the same open BTW owner
    expect(
      desktopOpenBtw({
        target,
        quote: 'Second excerpt',
      }),
    ).toBe(true);
    expect(entry!.owner.snapshot().quotes).toEqual([
      '`app.ts:1-2`\n```ts\nconst a = 1;\n```',
      'Second excerpt',
    ]);

    // Closing the BTW context tab clears & retires its owner via lifecycle hooks
    desktopCloseContextTab(tabId);
    expect(getDesktopBtwEntry('ses_1', 'main')).toBeNull();
    expect(entry!.owner.isCurrent()).toBe(false);

    // Reopen and verify host switch clears both quotes and BTW entries
    desktopAddConversationQuote('Pending quote');
    desktopOpenBtw({ target, quote: 'BTW quote' });
    desktopResetForHostSwitch();
    expect(getDesktopBtwEntry('ses_1', 'main')).toBeNull();
    expect(desktopConversationQuotes('session:/workspace/yuri:ses_1', 'main')).toEqual([]);

    // Window disposal cleans up isolated window entries
    createDesktopWindowState('win-2');
    runWithDesktopWindowState('win-2', () => {
      desktopOpenBtw({ target: { ...target, id: 'ses_w2' }, quote: 'Win2 quote' });
    });
    expect(getDesktopBtwEntry('ses_w2', 'win-2')).not.toBeNull();
    disposeDesktopWindowState('win-2');
    expect(getDesktopBtwEntry('ses_w2', 'win-2')).toBeNull();
  });
});
