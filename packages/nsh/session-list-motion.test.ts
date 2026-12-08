import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestNshRuntime } from './kit/test-signals';
import type {
  AnimatedListEntry,
  RowMotionCue,
  SessionListMotionController,
  SessionListMotionOptions,
} from './session-list-motion';

function transpile(file: string): string {
  const full = path.join(path.dirname(fileURLToPath(import.meta.url)), file);
  return ts.transpileModule(readFileSync(full, 'utf8'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.React,
      jsxFactory: 'h',
      jsxFragmentFactory: 'Fragment',
    },
  }).outputText;
}

type MotionSpy = {
  opacity: { value: number; set: (v: number) => void };
  translateX: { value: number; set: (v: number) => void };
  translateY: { value: number; set: (v: number) => void };
  scale: { value: number; set: (v: number) => void };
  play: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  reset: ReturnType<typeof vi.fn>;
};

type VNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function loadSessionListMotion(reduced: () => boolean) {
  const rt = createTestNshRuntime();
  const motions: MotionSpy[] = [];
  const nsh = {
    ...rt,
    View: 'View',
    reduceMotion: reduced,
    createMotion: () => {
      const opacity = { value: 1, set(v: number) { this.value = v; } };
      const translateX = { value: 0, set(v: number) { this.value = v; } };
      const translateY = { value: 0, set(v: number) { this.value = v; } };
      const scale = { value: 1, set(v: number) { this.value = v; } };
      const play = vi.fn(() => Promise.resolve({ finished: true }));
      const stop = vi.fn();
      const reset = vi.fn(() => {
        opacity.value = 1;
        translateX.value = 0;
        translateY.value = 0;
        scale.value = 1;
      });
      const rec: MotionSpy = { opacity, translateX, translateY, scale, play, stop, reset };
      motions.push(rec);
      return {
        style: { opacity, transform: [{ translateX }, { translateY }, { scale }] },
        opacity,
        translateX,
        translateY,
        scale,
        play,
        stop,
        reset,
      };
    },
  };

  const exports: Record<string, unknown> = {};
  vm.runInNewContext(transpile('session-list-motion.tsx'), {
    exports,
    h: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
      type,
      props: props ?? {},
      children,
    }),
    Fragment: 'Fragment',
    require: (id: string) => {
      if (id === 'nsh') return nsh;
      throw new Error(`Unexpected require: ${id}`);
    },
    setTimeout,
    clearTimeout,
    Date,
  });

  return {
    rt,
    motions,
    createSessionListMotion: exports.createSessionListMotion as <T>(
      options: SessionListMotionOptions<T>,
    ) => SessionListMotionController<T>,
    SessionListAnimatedRow: exports.SessionListAnimatedRow as (props: {
      controller: SessionListMotionController<unknown>;
      itemKey: () => string;
      exiting: () => boolean;
      slotRef?: (node: unknown) => void;
      style?: () => Record<string, unknown> | undefined;
      children: unknown;
    }) => VNode,
    SESSION_LIST_EXIT_COMPOSITOR_MS: 120,
    SESSION_LIST_EXIT_LAYOUT_MS: 200,
  };
}

type Row = { id: string; title?: string };
const row = (id: string, title = id): Row => ({ id, title });

describe('createSessionListMotion', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not animate initial mount or same-order item payload updates', () => {
    const { rt, createSessionListMotion } = loadSessionListMotion(() => false);
    const items = rt.signal<readonly Row[]>([row('a'), row('b'), row('c')]);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 40 });

    expect(ctrl.entries().map(e => e.key)).toEqual(['a', 'b', 'c']);
    expect(ctrl.cueFor('a')).toBeNull();
    expect(ctrl.cueFor('b')).toBeNull();
    expect(ctrl.cueFor('c')).toBeNull();

    // Unrelated reference update with identical item instances preserves display reference.
    const beforeRef = ctrl.entries();
    items.set([...items()]);
    expect(ctrl.entries()).toBe(beforeRef);

    // Renaming a row updates payload with zero motion cues.
    items.set([row('a', 'Renamed'), items()[1], items()[2]]);
    expect(ctrl.entries()[0].item.title).toBe('Renamed');
    expect(ctrl.cueFor('a')).toBeNull();
    expect(ctrl.cueFor('b')).toBeNull();
  });

  it('emits zero-layout directional reorder cues only for rows whose index moved', () => {
    const { rt, createSessionListMotion } = loadSessionListMotion(() => false);
    const items = rt.signal<readonly Row[]>([row('a'), row('b'), row('c'), row('d')]);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 36 });

    // Promote `c` from index 2 to index 0; `d` stays at index 3.
    const wakes = { a: 0, b: 0, c: 0, d: 0 };
    rt.effect(() => { ctrl.cueFor('a'); wakes.a += 1; });
    rt.effect(() => { ctrl.cueFor('b'); wakes.b += 1; });
    rt.effect(() => { ctrl.cueFor('c'); wakes.c += 1; });
    rt.effect(() => { ctrl.cueFor('d'); wakes.d += 1; });
    wakes.a = wakes.b = wakes.c = wakes.d = 0;

    items.set([items()[2], items()[0], items()[1], items()[3]]);

    expect(ctrl.entries().map(e => e.key)).toEqual(['c', 'a', 'b', 'd']);
    expect(ctrl.cueFor('c')).toMatchObject({ kind: 'reorder', offsetY: 72 });
    expect(ctrl.cueFor('a')).toMatchObject({ kind: 'reorder', offsetY: -36 });
    expect(ctrl.cueFor('b')).toMatchObject({ kind: 'reorder', offsetY: -36 });
    expect(ctrl.cueFor('d')).toBeNull();
    // O(1) key isolation: untouched row `d` never woke up.
    expect(wakes).toEqual({ a: 1, b: 1, c: 1, d: 0 });
  });

  it('animates single delete in compositor mode: fades out first, then glides remaining rows up', () => {
    vi.useFakeTimers();
    const { rt, createSessionListMotion, SESSION_LIST_EXIT_COMPOSITOR_MS } = loadSessionListMotion(() => false);
    const items = rt.signal<readonly Row[]>([row('a'), row('b'), row('c'), row('d')]);
    const ctrl = createSessionListMotion({
      items,
      keyOf: r => r.id,
      rowStep: 34,
      exitMode: 'compositor',
    });

    items.set([items()[0], items()[2], items()[3]]);

    // Phase 1: `b` stays briefly as an exiting placeholder in its original slot.
    expect(ctrl.entries().map(e => `${e.key}:${e.exiting ? 'exit' : 'live'}`)).toEqual([
      'a:live', 'b:exit', 'c:live', 'd:live',
    ]);
    expect(ctrl.cueFor('b')).toMatchObject({ kind: 'exit', mode: 'compositor' });
    expect(ctrl.cueFor('c')).toBeNull();
    expect(ctrl.cueFor('d')).toBeNull();

    // Phase 2: after exit timer finishes, `b` unmounts and `c`/`d` glide up smoothly.
    vi.advanceTimersByTime(SESSION_LIST_EXIT_COMPOSITOR_MS);
    expect(ctrl.entries().map(e => e.key)).toEqual(['a', 'c', 'd']);
    expect(ctrl.cueFor('a')).toBeNull();
    expect(ctrl.cueFor('c')).toMatchObject({ kind: 'reorder', offsetY: 34 });
    expect(ctrl.cueFor('d')).toMatchObject({ kind: 'reorder', offsetY: 34 });
  });

  it('animates single delete in layout mode via scoped animateLayout without double-sliding siblings on unmount', () => {
    vi.useFakeTimers();
    const {
      rt,
      motions,
      createSessionListMotion,
      SessionListAnimatedRow,
      SESSION_LIST_EXIT_LAYOUT_MS,
    } = loadSessionListMotion(() => false);
    const items = rt.signal<readonly Row[]>([row('a'), row('b'), row('c')]);
    const ctrl = createSessionListMotion({
      items,
      keyOf: r => r.id,
      rowStep: 48,
      exitMode: 'layout',
    });

    const animateLayout = vi.fn();
    const exitingB = () => ctrl.entries().find(e => e.key === 'b')?.exiting === true;
    const node = SessionListAnimatedRow({
      controller: ctrl as SessionListMotionController<unknown>,
      itemKey: () => 'b',
      exiting: exitingB,
      children: 'row-b',
    });
    (node.props.ref as (ref: unknown) => void)({ animateLayout });

    items.set([items()[0], items()[2]]);

    expect(ctrl.entries().map(e => `${e.key}:${e.exiting}`)).toEqual(['a:false', 'b:true', 'c:false']);
    expect(animateLayout).toHaveBeenCalledTimes(1);
    expect(motions[0].play).toHaveBeenCalledWith(
      { keyframes: [{ opacity: 1, scale: 1 }, { opacity: 0, scale: 0.98 }] },
      expect.objectContaining({ easing: 'easeOut' }),
    );

    vi.advanceTimersByTime(SESSION_LIST_EXIT_LAYOUT_MS);
    expect(ctrl.entries().map(e => e.key)).toEqual(['a', 'c']);
    // Layout mode already moved `c` via animateLayout; no extra reorder cue is emitted on unmount.
    expect(ctrl.cueFor('c')).toBeNull();
  });

  it('cancels exit and plays enter when a deleted row is restored (undo delete)', () => {
    vi.useFakeTimers();
    const { rt, createSessionListMotion, SESSION_LIST_EXIT_LAYOUT_MS } = loadSessionListMotion(() => false);
    const initial = [row('a'), row('b'), row('c')];
    const items = rt.signal<readonly Row[]>(initial);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, exitMode: 'layout' });

    items.set([initial[0], initial[2]]);
    expect(ctrl.entries().find(e => e.key === 'b')?.exiting).toBe(true);

    // Undo before exit timer settles.
    vi.advanceTimersByTime(60);
    items.set([initial[0], initial[1], initial[2]]);
    expect(ctrl.entries().find(e => e.key === 'b')?.exiting).toBe(false);
    expect(ctrl.cueFor('b')).toMatchObject({ kind: 'enter' });

    // Original timer must have been cleared.
    vi.advanceTimersByTime(SESSION_LIST_EXIT_LAYOUT_MS * 2);
    expect(ctrl.entries().map(e => e.key)).toEqual(['a', 'b', 'c']);
  });

  it('animates new row enter and shifts siblings down smoothly, while skipping bulk mutations', () => {
    const { rt, createSessionListMotion } = loadSessionListMotion(() => false);
    const items = rt.signal<readonly Row[]>([row('a'), row('b')]);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 40 });

    items.set([row('new'), ...items()]);
    expect(ctrl.cueFor('new')).toMatchObject({ kind: 'enter' });
    expect(ctrl.cueFor('a')).toMatchObject({ kind: 'reorder', offsetY: -40 });
    expect(ctrl.cueFor('b')).toMatchObject({ kind: 'reorder', offsetY: -40 });

    // Bulk append (> 3 additions) commits immediately with zero cues.
    items.set([...items(), row('d'), row('e'), row('f'), row('g')]);
    expect(ctrl.entries().map(e => e.key)).toEqual(['new', 'a', 'b', 'd', 'e', 'f', 'g']);
    expect(ctrl.cueFor('d')).toBeNull();
    expect(ctrl.cueFor('g')).toBeNull();
  });

  it('resets immediately on resetKey change, suppressNext, disabled, or reduceMotion', () => {
    vi.useFakeTimers();
    const reduced = { current: false };
    const { rt, createSessionListMotion } = loadSessionListMotion(() => reduced.current);
    const items = rt.signal<readonly Row[]>([row('a'), row('b'), row('c')]);
    const view = rt.signal('projects');
    const dragging = rt.signal(false);
    const ctrl = createSessionListMotion({
      items,
      keyOf: r => r.id,
      resetKey: view,
      disabled: dragging,
      exitMode: 'compositor',
    });

    // Suppress next commit (e.g. project collapse/expand).
    ctrl.suppressNext();
    items.set([items()[0]]);
    expect(ctrl.entries().map(e => e.key)).toEqual(['a']);
    expect(ctrl.cueFor('b')).toBeNull();

    // Dragging suppresses reorder cues.
    items.set([row('a'), row('b'), row('c')]);
    dragging.set(true);
    items.set([items()[2], items()[1], items()[0]]);
    expect(ctrl.cueFor('c')).toBeNull();
    dragging.set(false);

    // Start exit, then switch view (resetKey): exiting placeholder clears immediately.
    items.set([items()[0], items()[1]]);
    expect(ctrl.entries().some(e => e.exiting)).toBe(true);
    view.set('tasks');
    expect(ctrl.entries().some(e => e.exiting)).toBe(false);

    // reduceMotion disables animations.
    reduced.current = true;
    items.set([items()[1], items()[0]]);
    expect(ctrl.cueFor('b')).toBeNull();
  });

  it('resets motion cleanly when a recycled <List> cell switches to another item key and never replays consumed cues', () => {
    const { rt, motions, createSessionListMotion, SessionListAnimatedRow } = loadSessionListMotion(() => false);
    const items = rt.signal<readonly Row[]>([row('a'), row('b'), row('c')]);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 34, exitMode: 'compositor' });

    const boundKey = rt.signal('a');
    SessionListAnimatedRow({
      controller: ctrl as SessionListMotionController<unknown>,
      itemKey: boundKey,
      exiting: () => false,
      children: 'cell',
    });

    // Trigger reorder for `a`.
    items.set([items()[1], items()[0], items()[2]]);
    expect(motions[0].play).toHaveBeenCalledTimes(1);

    // Cell is recycled to `c` (no cue): prior animation is stopped and reset.
    boundKey.set('c');
    expect(motions[0].stop).toHaveBeenCalled();
    expect(motions[0].reset).toHaveBeenCalled();

    // Cell is recycled back to `a`: already-consumed cue must NOT replay.
    boundKey.set('a');
    expect(motions[0].play).toHaveBeenCalledTimes(1);
  });

  it('suppresses reorder cues cleanly when a cue is stale (e.g. offscreen virtualized row scrolled into view later)', () => {
    vi.useFakeTimers();
    const { rt, motions, createSessionListMotion, SessionListAnimatedRow } = loadSessionListMotion(() => false);
    const items = rt.signal<readonly Row[]>([row('a'), row('b')]);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 34, exitMode: 'compositor' });

    // Reorder happens while row `b` is offscreen (no mounted cell).
    items.set([items()[1], items()[0]]);
    const cue = ctrl.cueFor('b') as RowMotionCue | null;
    expect(cue?.kind).toBe('reorder');

    // 500ms later user scrolls `b` into view and a cell binds to it -> stale cue is dropped.
    vi.advanceTimersByTime(500);
    SessionListAnimatedRow({
      controller: ctrl as SessionListMotionController<unknown>,
      itemKey: () => 'b',
      exiting: () => false,
      children: 'cell-b',
    });
    expect(motions[0].play).not.toHaveBeenCalled();
  });
});
