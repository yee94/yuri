import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message } from './model';
import { nativeBodyRows } from './transcript-body-model';
import * as transcriptSearch from './transcript-search';
import * as transcriptSearchDoc from './transcript-search-document';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname));
const compiledFindSource = ts.transpileModule(
  readFileSync(path.join(root, 'desktop-transcript-find.tsx'), 'utf8'),
  {
    fileName: path.join(root, 'desktop-transcript-find.tsx'),
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'h',
      jsxFragmentFactory: 'Fragment',
    },
  },
).outputText;

type VNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function makeMessage(id: string, role: Message['role'], text: string): Message {
  return {
    id,
    role,
    text,
    content: [{ id: `${id}:p0`, type: 'text', text }],
    tools: [],
    cards: [],
    files: [],
    time: { created: 1 },
  };
}

function loadDesktopTranscriptFind() {
  const cleanups: Array<() => void> = [];
  const effects: Array<() => void> = [];
  const bindings: Array<{ key: string; handler: () => void; opts?: Record<string, unknown> }> = [];
  const blockerReleases: Array<() => void> = [];
  let blockerCount = 0;

  const makeSignal = <T,>(initial: T) => {
    let value = initial;
    const fn = (() => value) as { (): T; set(next: T): void; update(u: (v: T) => T): void };
    fn.set = (next: T) => {
      value = next;
    };
    fn.update = (updater: (v: T) => T) => {
      value = updater(value);
    };
    return fn;
  };

  const h = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
    type,
    props: props ?? {},
    children,
  });

  const nshMock = {
    batch: (fn: () => void) => fn(),
    cleanup: (fn: () => void) => cleanups.push(fn),
    computed: <T,>(fn: () => T) => fn,
    effect: (fn: () => void) => {
      effects.push(fn);
      fn();
    },
    keymap: {
      bind: (key: string, handler: () => void, opts?: Record<string, unknown>) => {
        const entry = { key, handler, opts };
        bindings.push(entry);
        return () => {
          const idx = bindings.indexOf(entry);
          if (idx >= 0) bindings.splice(idx, 1);
        };
      },
    },
    reduceMotion: () => false,
    signal: makeSignal,
    Text: 'Text',
    untracked: <T,>(fn: () => T) => fn(),
    View: 'View',
  };

  const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
  const requireFn = (id: string): unknown => {
    if (id === 'nsh') return nshMock;
    if (id === 'nsh/base') return { Button: 'Button', Input: 'Input' };
    if (id === './desktop-abort-escape') {
      return {
        bindDesktopEscapeBlocker: (_winId: () => string, active: () => boolean) => {
          if (active()) {
            blockerCount++;
            const release = () => {
              blockerCount = Math.max(0, blockerCount - 1);
            };
            blockerReleases.push(release);
            cleanups.push(release);
          }
        },
      };
    }
    if (id === './desktop-motion') {
      return { DESKTOP_BTN_TRANSITION: {}, DESKTOP_ICON_SPRING_ACTIVE_STYLE: {} };
    }
    if (id === './desktop-theme') {
      return {
        DESKTOP_GLASS_POPOVER_TRANSITION: {},
        desktopColorWithAlpha: (c: string) => c,
        desktopGlassDividerColor: () => '#333',
        desktopGlassHoverFill: () => '#444',
        desktopGlassPillStyle: (r: number) => ({ borderRadius: r }),
        desktopPalette: () => ({
          foreground: '#fff',
          mutedForeground: '#aaa',
          error: '#ef4444',
        }),
      };
    }
    if (id === './desktop-window-keyboard') {
      return { desktopWindowAcceptsKeys: () => true };
    }
    if (id === './Icon') return { Icon: 'Icon' };
    if (id === './i18n') {
      return {
        t: (key: string, params?: Record<string, unknown>) =>
          key === 'chat.find.count' ? `${params?.current} / ${params?.total}` : key,
      };
    }
    if (id === './message-text') {
      return { parseNativeMessageMarkdown: () => null };
    }
    if (id === './transcript-search') return transcriptSearch;
    if (id === './transcript-search-document') return transcriptSearchDoc;
    throw new Error(`Unexpected require: ${id}`);
  };

  const wrapped = `(function(exports, require, module, h, Fragment, If, Each) { ${compiledFindSource} })`;
  const fn = vm.runInThisContext(wrapped, { filename: 'desktop-transcript-find.tsx' });
  const If = (p: { when: unknown; children?: unknown }) => (p.when ? p.children : null);
  const Each = () => null;
  fn(moduleObj.exports, requireFn, moduleObj, h, 'Fragment', If, Each);

  return {
    exports: moduleObj.exports as typeof import('./desktop-transcript-find'),
    bindings,
    cleanups,
    getBlockerCount: () => blockerCount,
    flushCleanups: () => {
      while (cleanups.length) cleanups.pop()?.();
    },
  };
}

function findNode(node: unknown, predicate: (v: VNode) => boolean): VNode | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findNode(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const v = node as VNode;
  if (typeof v.type === 'function') {
    const rendered = (v.type as (p: Record<string, unknown>) => unknown)({ ...v.props, children: v.children });
    return findNode(rendered, predicate);
  }
  if (predicate(v)) return v;
  for (const child of v.children ?? []) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return null;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createDesktopTranscriptFind', () => {
  it('skips scanning while closed, reveals hits with window expansion, aligns anchor, and restores composer focus on close', async () => {
    vi.useFakeTimers();
    const { exports, flushCleanups } = loadDesktopTranscriptFind();

    const rows = nativeBodyRows([
      makeMessage('u1', 'user', 'First needle in older turn'),
      makeMessage('a1', 'assistant', 'No match here'),
      makeMessage('u2', 'user', 'Second needle and third NEEDLE here'),
    ]);
    let rowsReads = 0;
    const scrollTo = vi.fn();
    const scrollToIndex = vi.fn();
    const ensureMessageWindowed = vi.fn();
    const onBeforeScroll = vi.fn();
    const restoreComposerFocus = vi.fn();
    let composerFocused = true;

    const listRef = {
      measure: vi.fn().mockResolvedValue({
        bounds: { origin: { x: 0, y: 0 }, size: { width: 800, height: 600 } },
        pagePosition: { x: 0, y: 0 },
      }),
      scrollTo,
      scrollToIndex,
    };

    const ctrl = exports.createDesktopTranscriptFind({
      rows: () => {
        rowsReads++;
        return rows;
      },
      isContact: () => false,
      listRef: () => listRef,
      indexOf: key => rows.findIndex(r => r.key === key),
      topInset: () => 96,
      bottomInset: () => 120,
      ensureMessageWindowed,
      onBeforeScroll,
      isComposerFocused: () => composerFocused,
      restoreComposerFocus,
      parseMarkdown: () => null,
    });

    // Closed find never scans rows.
    expect(ctrl.open()).toBe(false);
    expect(ctrl.hits()).toEqual([]);
    expect(ctrl.rowHighlight('u1')).toBeUndefined();
    expect(rowsReads).toBe(0);

    // Opening captures prior focus; repeating openFind increments focusTick without closing.
    ctrl.openFind();
    expect(ctrl.open()).toBe(true);
    const tick1 = ctrl.focusTick();
    ctrl.openFind();
    expect(ctrl.open()).toBe(true);
    expect(ctrl.focusTick()).toBe(tick1 + 1);

    // Typing query scans rows, reveals hit 0, and populates sparse highlights.
    ctrl.setQuery('needle');
    expect(ctrl.hits()).toHaveLength(3);
    expect(ctrl.activeIndex()).toBe(0);
    expect(ensureMessageWindowed).toHaveBeenCalledWith('u1');
    expect(onBeforeScroll).toHaveBeenCalled();
    expect(scrollToIndex).toHaveBeenCalledWith({ index: 0, animated: false, viewPosition: 0.5 });
    expect(ctrl.rowHighlight('a1')).toBeUndefined();
    expect(ctrl.rowHighlight('u1')).toMatchObject({ query: 'needle', isActiveRow: true, activePartOccurrence: 0 });
    expect(ctrl.rowHighlight('u2')).toEqual({ query: 'needle', isActiveRow: false });

    // Simulate list scroll commit + active anchor reporting -> stage-2 exact alignment.
    ctrl.onScroll({
      offset: { x: 0, y: 200 },
      contentSize: { width: 800, height: 2400 },
      size: { width: 800, height: 600 },
    });
    const activeRow = ctrl.rowHighlight('u1')!;
    const anchorView = {
      measure: vi.fn().mockResolvedValue({
        bounds: { origin: { x: 0, y: 0 }, size: { width: 0, height: 0 } },
        pagePosition: { x: 100, y: 460 },
      }),
    };
    activeRow.onAnchor?.(anchorView as never, activeRow.anchorKey!);
    await vi.runAllTimersAsync();
    // desiredTop = 96 + (600 - 96 - 120) * 0.4 = 249.6; delta = 460 - 249.6 = 210.4; nextY = 410.4
    expect(scrollTo).toHaveBeenCalledWith({ y: expect.closeTo(410.4, 1), animated: false });

    // Stepping wraps backward to hit #2 and forward back to hit #0.
    ctrl.step(-1);
    expect(ctrl.activeIndex()).toBe(2);
    expect(ctrl.activeHit()?.rowKey).toBe('u2');
    expect(ctrl.activeHit()?.partOccurrence).toBe(1);

    ctrl.step(1);
    expect(ctrl.activeIndex()).toBe(0);

    // User scroll cancels any pending alignment immediately.
    scrollTo.mockClear();
    ctrl.step(1);
    ctrl.onUserScroll();
    await vi.runAllTimersAsync();
    expect(scrollTo).not.toHaveBeenCalled();

    // Closing restores composer focus and clears query/highlights.
    composerFocused = false;
    ctrl.closeFind(true);
    expect(ctrl.open()).toBe(false);
    expect(ctrl.query()).toBe('');
    expect(ctrl.rowHighlight('u1')).toBeUndefined();
    expect(restoreComposerFocus).toHaveBeenCalledTimes(1);

    flushCleanups();
  });

  it('renders compact DesktopTranscriptFindBar and binds Escape / Shift+Enter / Mod+G / Mod+Shift+G', () => {
    const { exports, bindings, getBlockerCount, flushCleanups } = loadDesktopTranscriptFind();
    const rows = nativeBodyRows([makeMessage('u1', 'user', 'alpha beta alpha')]);
    const ctrl = exports.createDesktopTranscriptFind({
      rows: () => rows,
      isContact: () => false,
      listRef: () => null,
      indexOf: () => 0,
      topInset: () => 96,
      bottomInset: () => 120,
      parseMarkdown: () => null,
    });
    ctrl.openFind();
    ctrl.setQuery('alpha');

    const tree = exports.DesktopTranscriptFindBar({
      controller: ctrl,
      windowId: 'main',
      active: () => true,
      topOffset: () => 56,
      rightReserve: () => 0,
      viewportWidth: () => 900,
    });

    const bar = findNode(tree, n => n.props.testID === 'desktop-transcript-find-bar');
    expect(bar).not.toBeNull();
    expect(bar?.props.style).toMatchObject({ height: 36, width: 316, top: 56, right: 16 });

    const countNode = findNode(tree, n => n.props.testID === 'desktop-transcript-find-count');
    expect(countNode?.children).toEqual(['1 / 2']);

    expect(getBlockerCount()).toBe(1);
    const keyNames = bindings.map(b => b.key);
    expect(keyNames).toEqual(expect.arrayContaining(['escape', 'shift+enter', 'mod+g', 'mod+shift+g']));

    // Mod+G steps forward; Shift+Enter steps backward; Escape closes find.
    bindings.find(b => b.key === 'mod+g')!.handler();
    expect(ctrl.activeIndex()).toBe(1);
    bindings.find(b => b.key === 'shift+enter')!.handler();
    expect(ctrl.activeIndex()).toBe(0);
    bindings.find(b => b.key === 'escape')!.handler();
    expect(ctrl.open()).toBe(false);

    flushCleanups();
    expect(getBlockerCount()).toBe(0);
  });
});
