import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message } from './model';
import type { NativeBodyRow } from './transcript-body-model';

const mockNsh = vi.hoisted(() => {
  type Reaction = { run: () => void; dependencies: Set<Set<Reaction>>; stop?: () => void; disposed: boolean };
  let tracking: Reaction | undefined;
  let depth = 0;
  let flushing = false;
  const queue = new Set<Reaction>();
  const cleanups: Array<() => void> = [];

  const flush = () => {
    if (depth || flushing) return;
    flushing = true;
    try {
      while (queue.size) {
        const reaction = queue.values().next().value!;
        queue.delete(reaction);
        if (!reaction.disposed) reaction.run();
      }
    } finally {
      flushing = false;
    }
  };

  const untracked = <T>(work: () => T): T => {
    const before = tracking;
    tracking = undefined;
    try {
      return work();
    } finally {
      tracking = before;
    }
  };

  function signal<T>(initial: T) {
    let value = initial;
    const dependencies = new Set<Reaction>();
    const read = () => {
      if (tracking) {
        dependencies.add(tracking);
        tracking.dependencies.add(dependencies);
      }
      return value;
    };
    const set = (next: T) => {
      if (Object.is(next, value)) return;
      value = next;
      for (const reaction of dependencies) queue.add(reaction);
      flush();
    };
    return Object.assign(read, { set });
  }

  function computed<T>(read: () => T) {
    return () => read();
  }

  function batch<T>(work: () => T): T {
    depth += 1;
    try {
      return work();
    } finally {
      depth -= 1;
      if (depth === 0) flush();
    }
  }

  return {
    signal,
    computed,
    batch,
    untracked,
    Storage: undefined,
    cleanup: (fn: () => void) => { cleanups.push(fn); },
    runCleanups: () => { while (cleanups.length) cleanups.pop()?.(); },
  };
});

vi.mock('nsh', () => mockNsh);

import {
  buildTurnAnchorIndex,
  createChatTurnHandleController,
  resolvePreviousTurnTarget,
  TURN_HANDLE_DWELL_MS,
  TURN_HANDLE_HIGHLIGHT_MS,
  TURN_HANDLE_HINT_EXIT_MS,
  TURN_HANDLE_HINT_MS,
  TURN_HANDLE_HINT_STORAGE_KEY,
  type ChatTurnHandleController,
} from './chat-turn-handle-model';

const root = path.dirname(fileURLToPath(import.meta.url));
type MockNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };
const componentSource = readFileSync(path.join(root, 'chat-turn-handle.tsx'), 'utf8');
const componentTranspiled = ts.transpileModule(componentSource, {
  fileName: 'chat-turn-handle.tsx',
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2023,
    jsx: ts.JsxEmit.React,
    jsxFactory: 'jsx',
    jsxFragmentFactory: 'Fragment',
  },
}).outputText;

function loadTurnHandle(options: { os?: 'ios' | 'android' | 'macos'; desktop?: boolean; scheme?: 'dark' | 'light'; reduced?: boolean } = {}) {
  const platform = {
    os: options.os ?? 'ios',
    version: '26.0',
    desktop: options.desktop ?? options.os === 'macos',
  };
  const scheme = options.scheme ?? 'dark';
  const reduced = options.reduced ?? false;
  const jsx = (type: unknown, props: MockNode['props'], ...children: unknown[]): MockNode => ({ type, props: props ?? {}, children });
  const exports = {} as { NativeChatTurnHandle: (props: { controller: ChatTurnHandleController; bottom: number }) => MockNode | null };

  vm.runInNewContext(componentTranspiled, {
    exports,
    jsx,
    Fragment: 'Fragment',
    If: 'If',
    require(id: string) {
      if (id === 'nsh') {
        return {
          colorScheme: () => scheme,
          platform,
          reduceMotion: () => reduced,
          safeArea: () => ({ top: 54, bottom: 34, left: 0, right: 0 }),
          Text: 'Text',
          token: (name: string) => `var(--${name})`,
          View: 'View',
        };
      }
      if (id === 'nsh/base') return { Button: 'Button' };
      if (id === './glass-surface') {
        return {
          androidFloatingSurface: (fill?: string) => platform.os === 'android'
            ? { backgroundColor: fill ?? '#1e1e1e', borderWidth: 0.5, glassEffect: 'none', backdropFilter: 'none' }
            : {},
        };
      }
      if (id === './Icon') return { Icon: 'Icon' };
      if (id === './i18n') return { t: (key: string) => key };
      if (id === './mobile-press-motion') {
        return {
          mobilePressTransition: () => reduced
            ? { transitionProperty: 'opacity', transitionDuration: 100, transitionTimingFunction: 'ease-out' }
            : { transitionProperty: 'transform, opacity', transitionTimingFunction: 'spring(500, 25)' },
          mobilePressActiveStyle: () => reduced
            ? { opacity: 0.7 }
            : { transform: [{ scale: 0.94 }], opacity: 0.76 },
        };
      }
      throw new Error(`Unexpected require: ${id}`);
    },
  });

  return exports.NativeChatTurnHandle;
}

function makeMessage(id: string, role: Message['role'], extra?: Partial<Message>): Message {
  return {
    id,
    role,
    text: `${role}:${id}`,
    tools: [],
    files: [],
    cards: [],
    ...extra,
  };
}

function makeRow(id: string, role: Message['role'], extra?: Partial<Message>): NativeBodyRow {
  const msg = makeMessage(id, role, extra);
  return { key: id, head: msg, tail: msg, messages: [msg], isLastTurn: false };
}

function findByTestID(node: unknown, testID: string): MockNode | undefined {
  if (!node || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findByTestID(child, testID);
      if (hit) return hit;
    }
    return undefined;
  }
  const el = node as MockNode;
  if (el.props?.testID === testID) return el;
  return findByTestID(el.children, testID);
}

describe('chat-turn-handle-model', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    mockNsh.runCleanups();
    vi.useRealTimers();
  });

  it('builds turn anchors skipping compaction and peer rows', () => {
    const sessionRows: NativeBodyRow[] = [
      makeRow('u1', 'user'),
      makeRow('a1', 'assistant'),
      makeRow('c1', 'compaction'),
      makeRow('u2', 'user'),
      makeRow('a2', 'assistant'),
    ];
    const sessionIndex = buildTurnAnchorIndex(sessionRows, false);
    expect(sessionIndex.anchors).toEqual([
      { rowIndex: 0, rowKey: 'u1', turnOrdinal: 0 },
      { rowIndex: 3, rowKey: 'u2', turnOrdinal: 1 },
    ]);
    expect(sessionIndex.rowIndexToAnchorPos).toEqual([0, 0, 0, 1, 1]);

    const assistantRows: NativeBodyRow[] = [
      makeRow('u1', 'user'),
      makeRow('p1', 'user', { contextRaw: { role: 'peer', fromAssistantID: 'bot-2' } }),
      makeRow('a1', 'assistant'),
      makeRow('u2', 'user'),
    ];
    const assistantIndex = buildTurnAnchorIndex(assistantRows, true);
    expect(assistantIndex.anchors).toEqual([
      { rowIndex: 0, rowKey: 'u1', turnOrdinal: 0 },
      { rowIndex: 3, rowKey: 'u2', turnOrdinal: 1 },
    ]);
    expect(assistantIndex.rowIndexToAnchorPos).toEqual([0, 0, 0, 1]);
  });

  it('resolves smart previous-turn target from reply body, tall prompt, prompt top, and rapid chain', () => {
    const rows: NativeBodyRow[] = [
      makeRow('u1', 'user'),
      makeRow('a1', 'assistant'),
      makeRow('u2', 'user'),
      makeRow('a2', 'assistant'),
      makeRow('u3', 'user'),
      makeRow('a3', 'assistant'),
    ];
    const index = buildTurnAnchorIndex(rows, false);

    // Deep inside Turn 3 assistant reply -> jumps to Turn 3 user prompt first.
    expect(resolvePreviousTurnTarget(index, { rowIndex: 5, offset: 480 }, null)).toEqual({
      anchorPos: 2,
      anchor: { rowIndex: 4, rowKey: 'u3', turnOrdinal: 2 },
      sameTurnStart: true,
    });

    // Already at Turn 3 user prompt top -> jumps to Turn 2 user prompt.
    expect(resolvePreviousTurnTarget(index, { rowIndex: 4, offset: 18 }, null)).toEqual({
      anchorPos: 1,
      anchor: { rowIndex: 2, rowKey: 'u2', turnOrdinal: 1 },
      sameTurnStart: false,
    });

    // Deep inside a tall Turn 2 user prompt -> aligns Turn 2 prompt top first.
    expect(resolvePreviousTurnTarget(index, { rowIndex: 2, offset: 220 }, null)).toEqual({
      anchorPos: 1,
      anchor: { rowIndex: 2, rowKey: 'u2', turnOrdinal: 1 },
      sameTurnStart: true,
    });

    // Chained rapid taps walk deterministically 2 -> 1 -> 0 -> null.
    expect(resolvePreviousTurnTarget(index, { rowIndex: 5, offset: 0 }, 2)?.anchor.rowKey).toBe('u2');
    expect(resolvePreviousTurnTarget(index, { rowIndex: 5, offset: 0 }, 1)?.anchor.rowKey).toBe('u1');
    expect(resolvePreviousTurnTarget(index, { rowIndex: 5, offset: 0 }, 0)).toBeNull();
  });

  it('wakes on deliberate upward scroll inside long reply, dwells, chains jumps, and flips on downward scroll', async () => {
    const rows: NativeBodyRow[] = [
      makeRow('u1', 'user'),
      makeRow('a1', 'assistant'),
      makeRow('u2', 'user'),
      makeRow('a2', 'assistant'),
      makeRow('u3', 'user'),
      makeRow('a3', 'assistant'),
    ];
    const keyToIndex = new Map(rows.map((r, i) => [r.key, i]));
    const scrollToIndex = vi.fn();
    const measureScrollPosition = vi.fn(async () => ({ index: 5, offset: 600 }));
    const resumeLatest = vi.fn();
    const beforeJumpUp = vi.fn();
    const onPressFeedback = vi.fn();
    let clock = 1000;

    const controller = createChatTurnHandleController({
      enabled: () => true,
      isAssistant: false,
      rows: () => rows,
      indexOfRow: key => keyToIndex.get(key),
      listRef: () => ({ scrollToIndex, measureScrollPosition }),
      headerTopInset: () => 88,
      reduceMotion: () => false,
      resumeLatest,
      beforeJumpUp,
      onPressFeedback,
      now: () => clock,
    });

    // Seed baseline geometry (long transcript: 3200pt tall in 700pt viewport, viewing bottom of Turn 3 reply)
    controller.onViewableItemsChange(['a3']);
    controller.onScroll({ offset: { y: 2500 }, size: { height: 700 }, contentSize: { height: 3200 } });
    expect(controller.visible()).toBe(false);

    // Micro upward nudge (< 88px) stays quiet.
    controller.onDragStart({ offset: { y: 2500 } });
    controller.onScroll({ offset: { y: 2440 }, size: { height: 700 }, contentSize: { height: 3200 } });
    expect(controller.visible()).toBe(false);

    // Deliberate upward drag (>= 88px) wakes the handle + initial hint.
    controller.onScroll({ offset: { y: 2390 }, size: { height: 700 }, contentSize: { height: 3200 } });
    expect(controller.visible()).toBe(true);
    expect(controller.direction()).toBe('up');
    expect(controller.hintVisible()).toBe(true);
    expect(controller.displayTurn()).toBe(3);
    expect(controller.totalTurns()).toBe(3);

    // Hint fades after 1150ms while ear remains visible until 2600ms dwell expires.
    vi.advanceTimersByTime(TURN_HANDLE_HINT_MS);
    expect(controller.hintVisible()).toBe(false);
    expect(controller.visible()).toBe(true);

    // First tap: jumps to Turn 3 user prompt (row 4) with header offset + 12 and highlights row.
    expect(await controller.press()).toBe(true);
    expect(scrollToIndex).toHaveBeenLastCalledWith({ index: 4, viewPosition: 0, viewOffset: 100, animated: true });
    expect(beforeJumpUp).toHaveBeenCalledTimes(1);
    expect(onPressFeedback).toHaveBeenCalledTimes(1);
    expect(controller.highlightedRowKey()).toBe('u3');

    // Second rapid tap chains directly to Turn 2 user prompt (row 2) without re-measuring.
    expect(await controller.press()).toBe(true);
    expect(measureScrollPosition).toHaveBeenCalledTimes(1);
    expect(scrollToIndex).toHaveBeenLastCalledWith({ index: 2, viewPosition: 0, viewOffset: 100, animated: true });
    expect(controller.highlightedRowKey()).toBe('u2');
    expect(controller.displayTurn()).toBe(2);
    expect(controller.visible()).toBe(true);

    // Third rapid tap lands on Turn 1 (topmost turn) -> highlights Turn 1 and immediately hides handle.
    expect(await controller.press()).toBe(true);
    expect(scrollToIndex).toHaveBeenLastCalledWith({ index: 0, viewPosition: 0, viewOffset: 100, animated: true });
    expect(controller.highlightedRowKey()).toBe('u1');
    expect(controller.visible()).toBe(false);

    // Arrival highlight clears after 900ms.
    vi.advanceTimersByTime(TURN_HANDLE_HIGHLIGHT_MS);
    expect(controller.highlightedRowKey()).toBeNull();

    // Scrolling downward away from bottom flips to down ('latest') mode.
    clock += 1000;
    controller.onDragStart({ offset: { y: 1200 } });
    controller.onScroll({ offset: { y: 1340 }, size: { height: 700 }, contentSize: { height: 3200 } });
    expect(controller.visible()).toBe(true);
    expect(controller.direction()).toBe('down');

    // Tapping in down mode calls resumeLatest and immediately hides.
    expect(await controller.press()).toBe(true);
    expect(resumeLatest).toHaveBeenCalledTimes(1);
    expect(controller.visible()).toBe(false);
  });

  it('hides immediately when scrolling to top or when Turn 1 reaches the top viewport', () => {
    const rows: NativeBodyRow[] = [
      makeRow('u1', 'user'),
      makeRow('a1', 'assistant'),
      makeRow('u2', 'user'),
      makeRow('a2', 'assistant'),
    ];
    const keyToIndex = new Map(rows.map((r, i) => [r.key, i]));
    const controller = createChatTurnHandleController({
      enabled: () => true,
      isAssistant: false,
      rows: () => rows,
      indexOfRow: key => keyToIndex.get(key),
      listRef: () => ({ scrollToIndex: vi.fn() }),
      headerTopInset: () => 88,
      reduceMotion: () => false,
      resumeLatest: vi.fn(),
    });

    // Wake handle while scrolling up inside Turn 2 reply.
    controller.onViewableItemsChange(['a2']);
    controller.onScroll({ offset: { y: 1800 }, size: { height: 700 }, contentSize: { height: 2500 } });
    controller.onDragStart({ offset: { y: 1800 } });
    controller.onScroll({ offset: { y: 1680 }, size: { height: 700 }, contentSize: { height: 2500 } });
    expect(controller.visible()).toBe(true);

    // Reaching top scroll offset (<= 44pt) hides immediately.
    controller.onScroll({ offset: { y: 20 }, size: { height: 700 }, contentSize: { height: 2500 } });
    expect(controller.visible()).toBe(false);

    // Wake again mid-list, then have Turn 1 prompt enter viewport top -> hides immediately.
    controller.onScroll({ offset: { y: 1500 }, size: { height: 700 }, contentSize: { height: 2500 } });
    controller.onDragStart({ offset: { y: 1500 } });
    controller.onScroll({ offset: { y: 1380 }, size: { height: 700 }, contentSize: { height: 2500 } });
    expect(controller.visible()).toBe(true);
    controller.onViewableItemsChange(['u1', 'a1']);
    expect(controller.visible()).toBe(false);
  });

  it('ignores short chats and layout resize deltas without false wake', () => {
    const rows: NativeBodyRow[] = [makeRow('u1', 'user'), makeRow('a1', 'assistant')];
    const controller = createChatTurnHandleController({
      enabled: () => true,
      isAssistant: false,
      rows: () => rows,
      indexOfRow: key => rows.findIndex(r => r.key === key),
      listRef: () => ({ scrollToIndex: vi.fn() }),
      headerTopInset: () => 80,
      reduceMotion: () => false,
      resumeLatest: vi.fn(),
    });

    controller.onViewableItemsChange(['a1']);
    controller.onScroll({ offset: { y: 180 }, size: { height: 700 }, contentSize: { height: 880 } });
    controller.onDragStart({ offset: { y: 180 } });
    controller.onScroll({ offset: { y: 40 }, size: { height: 700 }, contentSize: { height: 880 } });
    expect(controller.visible()).toBe(false);

    // Layout growth on a long chat must not count as user upward travel.
    controller.onScroll({ offset: { y: 1500 }, size: { height: 700 }, contentSize: { height: 2400 } });
    controller.onScroll({ offset: { y: 1200 }, size: { height: 700 }, contentSize: { height: 2600 } });
    expect(controller.visible()).toBe(false);
  });

  it('shows the hint message at most 3 times and persists the count across reloads', async () => {
    const rows: NativeBodyRow[] = [
      makeRow('u1', 'user'),
      makeRow('a1', 'assistant'),
      makeRow('u2', 'user'),
      makeRow('a2', 'assistant'),
    ];
    const keyToIndex = new Map(rows.map((r, i) => [r.key, i]));
    const store = new Map<string, string>();
    const hintStorage = {
      getItem: vi.fn(async (key: string) => store.get(key) ?? null),
      setItem: vi.fn(async (key: string, value: string) => { store.set(key, value); }),
    };

    const makeController = () =>
      createChatTurnHandleController({
        enabled: () => true,
        isAssistant: false,
        rows: () => rows,
        indexOfRow: key => keyToIndex.get(key),
        listRef: () => ({ scrollToIndex: vi.fn() }),
        headerTopInset: () => 88,
        reduceMotion: () => false,
        resumeLatest: vi.fn(),
        hintStorage,
      });

    const first = makeController();
    await Promise.resolve();
    first.onViewableItemsChange(['a2']);
    first.onScroll({ offset: { y: 1800 }, size: { height: 700 }, contentSize: { height: 2500 } });

    for (let attempt = 1; attempt <= 3; attempt++) {
      first.onDragStart({ offset: { y: 1800 } });
      first.onScroll({ offset: { y: 1680 }, size: { height: 700 }, contentSize: { height: 2500 } });
      expect(first.visible()).toBe(true);
      expect(first.hintVisible()).toBe(true);
      expect(first.hintMounted()).toBe(true);
      vi.advanceTimersByTime(TURN_HANDLE_HINT_MS);
      expect(first.hintVisible()).toBe(false);
      vi.advanceTimersByTime(TURN_HANDLE_HINT_EXIT_MS);
      expect(first.hintMounted()).toBe(false);
      vi.advanceTimersByTime(TURN_HANDLE_DWELL_MS);
      expect(first.visible()).toBe(false);
      first.onScroll({ offset: { y: 1800 }, size: { height: 700 }, contentSize: { height: 2500 } });
    }

    expect(store.get(TURN_HANDLE_HINT_STORAGE_KEY)).toBe('3');

    // 4th wake on the same controller shows the ear only, never the hint.
    first.onDragStart({ offset: { y: 1800 } });
    first.onScroll({ offset: { y: 1680 }, size: { height: 700 }, contentSize: { height: 2500 } });
    expect(first.visible()).toBe(true);
    expect(first.hintVisible()).toBe(false);
    expect(first.hintMounted()).toBe(false);

    // Reloaded controller reads persisted count = 3 and never shows the hint again.
    const second = makeController();
    await Promise.resolve();
    second.onViewableItemsChange(['a2']);
    second.onScroll({ offset: { y: 1800 }, size: { height: 700 }, contentSize: { height: 2500 } });
    second.onDragStart({ offset: { y: 1800 } });
    second.onScroll({ offset: { y: 1680 }, size: { height: 700 }, contentSize: { height: 2500 } });
    expect(second.visible()).toBe(true);
    expect(second.hintVisible()).toBe(false);
    expect(second.hintMounted()).toBe(false);
  });
});

describe('NativeChatTurnHandle', () => {
  function stubController(overrides?: Partial<{ visible: boolean; direction: 'up' | 'down'; hintVisible: boolean; hintMounted: boolean; displayTurn: number; totalTurns: number }>): ChatTurnHandleController {
    return {
      visible: () => overrides?.visible ?? true,
      direction: () => overrides?.direction ?? 'up',
      hintVisible: () => overrides?.hintVisible ?? true,
      hintMounted: () => overrides?.hintMounted ?? (overrides?.hintVisible ?? true),
      highlightedRowKey: () => null,
      displayTurn: () => overrides?.displayTurn ?? 3,
      totalTurns: () => overrides?.totalTurns ?? 5,
      canJumpUp: () => true,
      onDragStart: () => {},
      onScroll: () => {},
      onScrollEnd: () => {},
      onMomentumEnd: () => {},
      onViewableItemsChange: () => {},
      press: vi.fn(async () => true),
      hide: () => {},
      reset: () => {},
      dispose: () => {},
    };
  }

  it('anchors press scale transformOrigin to right center and tucks iOS glass right corners offscreen', () => {
    const NativeChatTurnHandle = loadTurnHandle({ os: 'ios', scheme: 'dark' });
    const tree = NativeChatTurnHandle({ controller: stubController(), bottom: 96 });
    const container = findByTestID(tree, 'chat-turn-handle');
    const button = findByTestID(tree, 'chat-turn-handle-button');

    expect(container?.props.style).toMatchObject({
      right: 0,
      bottom: 96,
      transformOrigin: 'right center',
    });
    expect(button?.props.style).toMatchObject({
      transformOrigin: 'right center',
      glassEffect: 'regular',
      borderCurve: 'continuous',
      borderRadius: 24,
      width: 74,
      marginRight: -24,
      paddingRight: 28,
    });
    expect(button?.props.activeStyle).toMatchObject({
      transform: [{ scale: 0.94 }],
    });
  });

  it('uses solid zero-blur floating surface on Android with asymmetric corners and right-center transformOrigin', () => {
    const NativeChatTurnHandle = loadTurnHandle({ os: 'android', scheme: 'dark' });
    const tree = NativeChatTurnHandle({ controller: stubController(), bottom: 96 });
    const button = findByTestID(tree, 'chat-turn-handle-button');
    const style = button?.props.style as Record<string, unknown>;

    expect(style).toMatchObject({
      transformOrigin: 'right center',
      glassEffect: 'none',
      backdropFilter: 'none',
      borderTopLeftRadius: 24,
      borderBottomLeftRadius: 24,
      borderTopRightRadius: 0,
      borderBottomRightRadius: 0,
      borderRightWidth: 0,
      width: 50,
      marginRight: 0,
    });
    expect(style.borderCurve).toBeUndefined();
  });

  it('omits the hint bubble completely when hintMounted is false', () => {
    const NativeChatTurnHandle = loadTurnHandle({ os: 'ios', scheme: 'dark' });
    const tree = NativeChatTurnHandle({ controller: stubController({ hintVisible: false, hintMounted: false }), bottom: 96 });
    const ifNodes = (tree?.children ?? []) as MockNode[];
    const hintBranch = ifNodes.find(node => node.type === 'If' && node.props.when === false);
    expect(hintBranch).toBeDefined();
    expect(findByTestID(tree, 'chat-turn-handle-button')).toBeDefined();
  });

  it('renders nothing on desktop', () => {
    const NativeChatTurnHandle = loadTurnHandle({ os: 'macos', desktop: true });
    expect(NativeChatTurnHandle({ controller: stubController(), bottom: 96 })).toBeNull();
  });
});
