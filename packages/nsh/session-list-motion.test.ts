import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestNshRuntime } from './kit/test-signals';
import type {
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

type FakeAnimatedValue = {
  value: number;
  offset: number;
  shown: () => number;
  set: ReturnType<typeof vi.fn>;
  setOffset: ReturnType<typeof vi.fn>;
  timing: ReturnType<typeof vi.fn>;
  spring: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  resolvePending: (finished?: boolean) => void;
};

type VNode = { type: unknown; props: Record<string, unknown>; children: unknown[] };

function createFakeAnimatedValue(initial: number): FakeAnimatedValue {
  let pendingResolvers: Array<(res: { finished: boolean }) => void> = [];
  const av: FakeAnimatedValue = {
    value: initial,
    offset: 0,
    shown: () => av.value + av.offset,
    set: vi.fn((v: number) => {
      av.value = v;
    }),
    setOffset: vi.fn((v: number) => {
      av.offset = v;
    }),
    timing: vi.fn((to: number) => new Promise<{ finished: boolean }>(resolve => {
      pendingResolvers.push(res => {
        if (res.finished) av.value = to;
        resolve(res);
      });
    })),
    spring: vi.fn((to: number) => new Promise<{ finished: boolean }>(resolve => {
      pendingResolvers.push(res => {
        if (res.finished) av.value = to;
        resolve(res);
      });
    })),
    stop: vi.fn(() => {
      const prev = pendingResolvers;
      pendingResolvers = [];
      for (const resolve of prev) resolve({ finished: false });
      return Promise.resolve({ value: av.value });
    }),
    resolvePending(finished = true) {
      const prev = pendingResolvers;
      pendingResolvers = [];
      for (const resolve of prev) resolve({ finished });
    },
  };
  return av;
}

function loadSessionListMotion(reduced: () => boolean) {
  const rt = createTestNshRuntime();
  const values: FakeAnimatedValue[] = [];
  const nsh = {
    ...rt,
    View: 'View',
    reduceMotion: reduced,
    createAnimatedValue: (initial = 0) => {
      const av = createFakeAnimatedValue(initial);
      values.push(av);
      return av;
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

  const createSessionListMotion = exports.createSessionListMotion as <T>(
    options: SessionListMotionOptions<T>,
  ) => SessionListMotionController<T>;
  const SessionListAnimatedRow = exports.SessionListAnimatedRow as (props: {
    controller: SessionListMotionController<unknown>;
    itemKey: () => string;
    exiting: () => boolean;
    slotRef?: (node: unknown) => void;
    style?: () => Record<string, unknown> | undefined;
    children: unknown;
  }) => VNode;

  function mountRow<T>(
    controller: SessionListMotionController<T>,
    keyOrSignal: string | (() => string),
    exiting: () => boolean = () => false,
    height?: number,
  ) {
    const startIdx = values.length;
    const animateLayout = vi.fn();
    const itemKey = typeof keyOrSignal === 'function' ? keyOrSignal : () => keyOrSignal;
    const node = SessionListAnimatedRow({
      controller: controller as SessionListMotionController<unknown>,
      itemKey,
      exiting,
      children: 'row',
    });
    const refFn = node.props.ref as ((ref: unknown) => void) | undefined;
    refFn?.({ animateLayout });
    if (height !== undefined) {
      const onLayout = node.props.onLayout as ((e: { bounds: { size: { height: number } } }) => void) | undefined;
      onLayout?.({ bounds: { size: { height } } });
    }
    const translateY = values[startIdx];
    const opacity = values[startIdx + 1];
    const scale = values[startIdx + 2];
    const innerView = node.children[0] as VNode;
    return { node, innerView, animateLayout, translateY, opacity, scale };
  }

  return {
    rt,
    values,
    createSessionListMotion,
    SessionListAnimatedRow,
    mountRow,
  };
}

type Row = { id: string; title?: string };
const row = (id: string, title = id): Row => ({ id, title });

describe('createSessionListMotion (single-phase zero-flash native FLIP)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not animate initial mount or same-order refreshes, and keeps in-flight springs untouched', () => {
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    const items = rt.signal<readonly Row[]>([row('a'), row('b'), row('c')]);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 40, exitMode: 'compositor' });

    const rA = mountRow(ctrl, 'a', () => false, 40);
    const rB = mountRow(ctrl, 'b', () => false, 40);
    const rC = mountRow(ctrl, 'c', () => false, 40);

    expect(ctrl.entries().map(e => e.key)).toEqual(['a', 'b', 'c']);
    expect(rA.translateY.spring).not.toHaveBeenCalled();
    expect(rB.translateY.spring).not.toHaveBeenCalled();
    expect(rC.translateY.spring).not.toHaveBeenCalled();

    // Unrelated reference update with identical item instances preserves display reference.
    const beforeRef = ctrl.entries();
    items.set([...items()]);
    expect(ctrl.entries()).toBe(beforeRef);

    // Archive `b`: `c` starts springing from +40 -> 0.
    items.set([items()[0], items()[2]]);
    expect(rC.translateY.offset).toBe(40);
    expect(rC.translateY.spring).toHaveBeenCalledTimes(1);

    // Follow-up refresh returns same order with fresh object payloads -> in-flight spring must NOT reset/restart.
    items.set([row('a', 'Refreshed A'), row('c', 'Refreshed C')]);
    expect(ctrl.entries()[1].item.title).toBe('Refreshed C');
    expect(rC.translateY.offset).toBe(40);
    expect(rC.translateY.spring).toHaveBeenCalledTimes(1);
  });

  it('uses passive onLayout heights for pixel-accurate compositor archive without two-phase gap or replacement bounce', async () => {
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    // Project 1 has 3 visible rows (35px, 49px worktree row, 35px), show-more (28px), Project 2 header (30px).
    const initial = [row('p1'), row('s1'), row('s2_wt'), row('s3'), row('more'), row('p2')];
    const items = rt.signal<readonly Row[]>(initial);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 35, exitMode: 'compositor' });

    const mP1 = mountRow(ctrl, 'p1', () => false, 30);
    const mS1 = mountRow(ctrl, 's1', () => false, 35);
    mountRow(ctrl, 's2_wt', () => false, 49);
    const mS3 = mountRow(ctrl, 's3', () => false, 35);
    const mMore = mountRow(ctrl, 'more', () => false, 28);
    const mP2 = mountRow(ctrl, 'p2', () => false, 30);

    // Archive `s2_wt` (49px) in a single commit (no replacement): rows below shift by exact +49px immediately.
    items.set([initial[0], initial[1], initial[3], initial[4], initial[5]]);

    // Single-phase: `s2_wt` leaves immediately — no blank placeholder lingering in the list.
    expect(ctrl.entries().map(e => e.key)).toEqual(['p1', 's1', 's3', 'more', 'p2']);
    expect(mP1.translateY.spring).not.toHaveBeenCalled();
    expect(mS1.translateY.spring).not.toHaveBeenCalled();
    expect(mS3.translateY.offset).toBe(49);
    expect(mS3.translateY.spring).toHaveBeenCalledWith(-49, expect.objectContaining({ stiffness: 420, damping: 38 }));
    expect(mMore.translateY.offset).toBe(49);
    expect(mP2.translateY.offset).toBe(49);

    // Settle springs -> offset & value flatten cleanly back to 0.
    mS3.translateY.resolvePending(true);
    mMore.translateY.resolvePending(true);
    mP2.translateY.resolvePending(true);
    await Promise.resolve();
    expect(mS3.translateY.offset).toBe(0);
    expect(mS3.translateY.value).toBe(0);

    // Now archive `s1` (35px) while replacement `s4` (35px fallback) enters before `more`:
    // `s3` glides up +35px, `s4` fades in, while `more` and `p2` have 0 delta and stay rock steady!
    mMore.translateY.spring.mockClear();
    mP2.translateY.spring.mockClear();
    items.set([initial[0], initial[3], row('s4'), initial[4], initial[5]]);

    expect(mS3.translateY.offset).toBe(35);
    expect(mMore.translateY.spring).not.toHaveBeenCalled();
    expect(mP2.translateY.spring).not.toHaveBeenCalled();

    // New row `s4` mounts with opacity synchronously preset to 0 (no frame-0 flash).
    const mS4 = mountRow(ctrl, 's4', () => false, 35);
    expect(mS4.opacity.value).toBe(0);
    expect(mS4.opacity.timing).toHaveBeenCalledWith(1, expect.any(Object));
  });

  it('accumulates offsets smoothly across rapid consecutive archives without snapping velocity', async () => {
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    const initial = [row('a'), row('b'), row('c'), row('d')];
    const items = rt.signal<readonly Row[]>(initial);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 60, exitMode: 'compositor' });

    mountRow(ctrl, 'a', () => false, 64);
    mountRow(ctrl, 'b', () => false, 72);
    mountRow(ctrl, 'c', () => false, 60);
    const mD = mountRow(ctrl, 'd', () => false, 60);

    // 1st archive: delete `b` (72px). `d` offsets by +72 and springs toward -72.
    items.set([initial[0], initial[2], initial[3]]);
    expect(mD.translateY.offset).toBe(72);
    expect(mD.translateY.spring).toHaveBeenLastCalledWith(-72, expect.any(Object));

    // Mid-flight (simulate spring at value -20, shown = +52), user rapidly archives `c` (60px).
    mD.translateY.value = -20;
    items.set([initial[0], initial[3]]);
    expect(mD.translateY.offset).toBe(132);
    expect(mD.translateY.shown()).toBe(112); // +52 + 60 = +112, exact visual continuity!
    expect(mD.translateY.spring).toHaveBeenLastCalledWith(-132, expect.any(Object));

    // When final spring completes, bias flattens back to 0 cleanly.
    mD.translateY.resolvePending(true);
    await Promise.resolve();
    expect(mD.translateY.offset).toBe(0);
    expect(mD.translateY.value).toBe(0);
  });

  it('computes exact asymmetric FLIP offsets for reordered rows of different heights', () => {
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    const initial = [row('a'), row('b'), row('c')];
    const items = rt.signal<readonly Row[]>(initial);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 40, exitMode: 'compositor' });

    const mA = mountRow(ctrl, 'a', () => false, 56);
    const mB = mountRow(ctrl, 'b', () => false, 78);
    const mC = mountRow(ctrl, 'c', () => false, 60);

    // Swap `a` (56px) and `b` (78px): `b` moves from y=56 -> y=0 (+56), `a` moves from y=0 -> y=78 (-78), `c` stays at y=134 (0).
    items.set([initial[1], initial[0], initial[2]]);
    expect(mB.translateY.offset).toBe(56);
    expect(mA.translateY.offset).toBe(-78);
    expect(mC.translateY.spring).not.toHaveBeenCalled();
  });

  it('keeps native AnimatedValue transforms on a dedicated static inner View separate from outer dynamic props', () => {
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    const items = rt.signal<readonly Row[]>([row('a')]);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, exitMode: 'compositor' });

    const mounted = mountRow(ctrl, 'a', () => false, 40);
    expect(mounted.node.props.style).not.toHaveProperty('opacity');
    expect(mounted.innerView.props.style).toMatchObject({
      opacity: mounted.opacity,
      transform: [{ translateY: mounted.translateY }, { scale: mounted.scale }],
    });
  });

  it('animates single delete in layout mode via scoped animateLayout without stacking conflicting translateY on siblings', () => {
    vi.useFakeTimers();
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    const initial = [row('a'), row('b'), row('c')];
    const items = rt.signal<readonly Row[]>(initial);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 48, exitMode: 'layout' });

    mountRow(ctrl, 'a', () => false, 48);
    const exitingB = () => ctrl.entries().find(e => e.key === 'b')?.exiting === true;
    const mB = mountRow(ctrl, 'b', exitingB, 48);
    const mC = mountRow(ctrl, 'c', () => false, 48);

    items.set([initial[0], initial[2]]);

    expect(ctrl.entries().map(e => `${e.key}:${e.exiting}`)).toEqual(['a:false', 'b:true', 'c:false']);
    expect(mB.animateLayout).toHaveBeenCalledTimes(1);
    expect(mB.opacity.timing).toHaveBeenCalledWith(0, expect.objectContaining({ easing: 'easeOut' }));
    // Sibling `c` is moved natively by `animateLayout`, not double-translated by JS FLIP.
    expect(mC.translateY.spring).not.toHaveBeenCalled();

    vi.advanceTimersByTime(220);
    expect(ctrl.entries().map(e => e.key)).toEqual(['a', 'c']);
    expect(mC.translateY.spring).not.toHaveBeenCalled();
  });

  it('cancels layout exit and smoothly restores when undone before unmount', () => {
    vi.useFakeTimers();
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    const initial = [row('a'), row('b'), row('c')];
    const items = rt.signal<readonly Row[]>(initial);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, exitMode: 'layout' });

    const exitingB = () => ctrl.entries().find(e => e.key === 'b')?.exiting === true;
    const mB = mountRow(ctrl, 'b', exitingB, 48);

    items.set([initial[0], initial[2]]);
    expect(exitingB()).toBe(true);
    expect(mB.animateLayout).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60);
    items.set([initial[0], initial[1], initial[2]]);
    expect(exitingB()).toBe(false);
    expect(mB.animateLayout).toHaveBeenCalledTimes(2);
    expect(mB.opacity.timing).toHaveBeenLastCalledWith(1, expect.any(Object));

    vi.advanceTimersByTime(400);
    expect(ctrl.entries().map(e => e.key)).toEqual(['a', 'b', 'c']);
  });

  it('resets immediately on resetKey change, suppressNext, disabled, bulk change, or reduceMotion', () => {
    const reduced = { current: false };
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => reduced.current);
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
    const mA = mountRow(ctrl, 'a', () => false, 40);
    const mB = mountRow(ctrl, 'b', () => false, 40);
    const mC = mountRow(ctrl, 'c', () => false, 40);

    // Suppress next commit (project fold/unfold, show-more).
    ctrl.suppressNext();
    items.set([items()[0]]);
    expect(mA.translateY.spring).not.toHaveBeenCalled();

    // Dragging suppresses reorder motion.
    items.set([row('a'), row('b'), row('c')]);
    mB.translateY.spring.mockClear();
    mC.translateY.spring.mockClear();
    dragging.set(true);
    items.set([items()[2], items()[1], items()[0]]);
    expect(mC.translateY.spring).not.toHaveBeenCalled();
    dragging.set(false);

    // Bulk append (>3) commits silently.
    items.set([...items(), row('d'), row('e'), row('f'), row('g')]);
    expect(mC.translateY.spring).not.toHaveBeenCalled();

    // View switch resets immediately.
    view.set('tasks');
    expect(mA.translateY.offset).toBe(0);

    // reduceMotion disables all animations.
    reduced.current = true;
    items.set([items()[1], items()[0], ...items().slice(2)]);
    expect(mB.translateY.spring).not.toHaveBeenCalled();
  });

  it('keeps on-screen rows moving in a long virtualized tree and caps enters on a large expand', () => {
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    const rows = Array.from({ length: 120 }, (_, index) => row(`r${index}`));
    const items = rt.signal<readonly Row[]>(rows);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 30, exitMode: 'compositor' });
    const first = mountRow(ctrl, 'r0', () => false, 30);
    const below = mountRow(ctrl, 'r1', () => false, 30);

    const children = Array.from({ length: 60 }, (_, index) => row(`c${index}`));
    items.set([rows[0], ...children, ...rows.slice(1)]);
    expect(first.translateY.spring).not.toHaveBeenCalled();
    expect(below.translateY.offset).toBe(-420);
    expect(below.translateY.spring).toHaveBeenCalledTimes(1);
    expect(mountRow(ctrl, 'c0', () => false, 30).opacity.timing).toHaveBeenCalled();
    expect(mountRow(ctrl, 'c59', () => false, 30).opacity.timing).not.toHaveBeenCalled();
  });

  it.each([6, 10])('animates a %i-row fold, unfold or show-more', count => {
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    const head = row('head');
    const tail = row('tail');
    const children = Array.from({ length: count }, (_, index) => row(`c${index}`));
    const items = rt.signal<readonly Row[]>([head, tail]);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 30, exitMode: 'collapse' });
    mountRow(ctrl, 'head', () => false, 30);
    const below = mountRow(ctrl, 'tail', () => false, 30);

    items.set([head, ...children, tail]);
    expect(below.translateY.offset).toBe(-30 * count);
    const entered = mountRow(ctrl, 'c0', () => false, 30);
    expect(entered.opacity.timing).toHaveBeenCalled();

    below.translateY.spring.mockClear();
    items.set([head, tail]);
    expect(below.translateY.spring).toHaveBeenCalledTimes(1);
    expect(ctrl.entries().map(e => e.key)).toEqual(['head', 'tail']);
  });

  it('plays an enter motion when an archived row is restored by undo', () => {
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    const rows = [row('a'), row('b')];
    const items = rt.signal<readonly Row[]>(rows);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 30, exitMode: 'compositor' });
    items.set([rows[1]]);
    items.set(rows);
    expect(mountRow(ctrl, 'a', () => false, 30).opacity.timing).toHaveBeenCalled();
  });

  it('resets motion cleanly when a recycled <List> cell switches key and ignores stale offscreen moves', () => {
    vi.useFakeTimers();
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    const initial = [row('a'), row('b'), row('c'), row('d')];
    const items = rt.signal<readonly Row[]>(initial);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 36, exitMode: 'compositor' });

    const boundKey = rt.signal('b');
    const cell = mountRow(ctrl, boundKey, () => false, 36);

    // Delete `a`: `b` starts springing, `c` and `d` are offscreen (stored in pendingMoves).
    items.set([initial[1], initial[2], initial[3]]);
    expect(cell.translateY.offset).toBe(36);
    expect(cell.translateY.spring).toHaveBeenCalledTimes(1);

    // Within 20ms, cell recycles to newly-revealed `c`: old `b` motion stops/resets, fresh `c` move runs immediately.
    vi.advanceTimersByTime(20);
    boundKey.set('c');
    expect(cell.translateY.stop).toHaveBeenCalled();
    expect(cell.translateY.offset).toBe(36);
    expect(cell.translateY.spring).toHaveBeenCalledTimes(2);

    // 250ms later, cell recycles to `d`: `d`'s pendingMove is now stale -> drops silently at rest (offset 0).
    vi.advanceTimersByTime(250);
    boundKey.set('d');
    expect(cell.translateY.offset).toBe(0);
    expect(cell.translateY.spring).toHaveBeenCalledTimes(2);
  });

  it('compensates scrolled <List> anchor shifts so visible rows do not flash-jump when offscreen rows above change', () => {
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    const initial = [row('a'), row('b'), row('c'), row('d'), row('e')];
    const items = rt.signal<readonly Row[]>(initial);
    let scrollY = 80;
    const ctrl = createSessionListMotion({
      items,
      keyOf: r => r.id,
      rowStep: 40,
      scrollOffset: () => scrollY,
      exitMode: 'compositor',
    });

    // Only rows c, d, e are mounted in the scrolled viewport (`a` and `b` are above viewport).
    const mC = mountRow(ctrl, 'c', () => false, 40);
    const mD = mountRow(ctrl, 'd', () => false, 40);
    const mE = mountRow(ctrl, 'e', () => false, 40);

    // Delete `a` above viewport: native ListState shifts scrollY by -40 so c, d, e stay stationary on screen.
    items.set([initial[1], initial[2], initial[3], initial[4]]);
    expect(mC.translateY.spring).not.toHaveBeenCalled();
    expect(mD.translateY.spring).not.toHaveBeenCalled();
    expect(mE.translateY.spring).not.toHaveBeenCalled();

    // Swapping `d` and `e` inside the scrolled viewport still animates exact ±40px while anchor `c` stays put.
    scrollY = 40;
    items.set([initial[1], initial[2], initial[4], initial[3]]);
    expect(mC.translateY.spring).not.toHaveBeenCalled();
    expect(mD.translateY.offset).toBe(-40);
    expect(mE.translateY.offset).toBe(40);
    expect(mD.translateY.spring).toHaveBeenCalledTimes(1);
    expect(mE.translateY.spring).toHaveBeenCalledTimes(1);

    // When scrollY clamps at 0 (scrollY = 15 < removed height 40), visible rows slide by the remaining +25px only.
    mC.translateY.spring.mockClear();
    mD.translateY.spring.mockClear();
    mE.translateY.spring.mockClear();
    scrollY = 15;
    items.set([initial[2], initial[4], initial[3]]);
    expect(mC.translateY.offset).toBe(25);
    expect(mC.translateY.spring).toHaveBeenCalledTimes(1);
  });

  it('fades in far-offscreen rows promoted to the top instead of teleporting them +420px across mounted rows', () => {
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    const rows = Array.from({ length: 40 }, (_, i) => row(`r${i}`));
    const items = rt.signal<readonly Row[]>(rows);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 40, exitMode: 'compositor' });

    const m0 = mountRow(ctrl, 'r0', () => false, 40);
    const m1 = mountRow(ctrl, 'r1', () => false, 40);

    // Offscreen row r35 jumps to index 0.
    items.set([rows[35], ...rows.slice(0, 35), ...rows.slice(36)]);
    // Mounted rows slide down smoothly by -40px.
    expect(m0.translateY.offset).toBe(-40);
    expect(m1.translateY.offset).toBe(-40);

    // Next turn: r35 mounts in a newly bound cell -> subtle enter fade/slide, NOT a +420px offset flash.
    const promoted = mountRow(ctrl, 'r35', () => false, 40);
    expect(promoted.translateY.offset).toBe(0);
    expect(promoted.opacity.timing).toHaveBeenCalledWith(1, expect.any(Object));
    expect(Math.abs(promoted.translateY.value)).toBeLessThanOrEqual(12);
  });

  it('falls back to single-phase compositor FLIP in collapse mode when a commit both removes and reorders rows', () => {
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    const initial = [row('a'), row('b'), row('c'), row('d')];
    const items = rt.signal<readonly Row[]>(initial);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 40, exitMode: 'collapse' });

    const mA = mountRow(ctrl, 'a', () => false, 40);
    const mB = mountRow(ctrl, 'b', () => false, 40);
    const mC = mountRow(ctrl, 'c', () => false, 40);
    const mD = mountRow(ctrl, 'd', () => false, 40);

    // Simultaneously remove `b` and reorder `d` before `c`.
    items.set([initial[0], initial[3], initial[2]]);
    expect(ctrl.entries().map(e => e.key)).toEqual(['a', 'd', 'c']);
    expect(mB.animateLayout).not.toHaveBeenCalled();
    expect(mA.translateY.spring).not.toHaveBeenCalled();
    expect(mD.translateY.offset).toBe(80);
    expect(mD.translateY.spring).toHaveBeenCalledTimes(1);
    expect(mC.translateY.spring).not.toHaveBeenCalled();
  });

  it('keeps suppressNext armed across a disabled true->false toggle before the drag-drop order commits', () => {
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    const initial = [row('a'), row('b'), row('c')];
    const items = rt.signal<readonly Row[]>(initial);
    const dragging = rt.signal(false);
    const ctrl = createSessionListMotion({
      items,
      keyOf: r => r.id,
      disabled: dragging,
      rowStep: 40,
      exitMode: 'compositor',
    });

    const mA = mountRow(ctrl, 'a', () => false, 40);
    const mB = mountRow(ctrl, 'b', () => false, 40);

    dragging.set(true);
    ctrl.suppressNext();
    // Drag releases (disabled flips true -> false) while order has not yet changed.
    dragging.set(false);
    // Order commits next: suppressNext must still suppress the reorder without flashing.
    items.set([initial[1], initial[0], initial[2]]);
    expect(mA.translateY.spring).not.toHaveBeenCalled();
    expect(mB.translateY.spring).not.toHaveBeenCalled();

    // Subsequent normal reorder animates again.
    items.set([initial[0], initial[1], initial[2]]);
    expect(mA.translateY.spring).toHaveBeenCalledTimes(1);
    expect(mB.translateY.spring).toHaveBeenCalledTimes(1);
  });

  it('includes rowGap and estimateHeight for pixel-accurate FLIP before onLayout fires', () => {
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    type Sized = Row & { h: number };
    const a: Sized = { id: 'a', h: 32 };
    const b: Sized = { id: 'b', h: 49 };
    const c: Sized = { id: 'c', h: 35 };
    const items = rt.signal<readonly Sized[]>([a, b, c]);
    const ctrl = createSessionListMotion({
      items,
      keyOf: r => r.id,
      rowGap: 4,
      estimateHeight: r => r.h,
      exitMode: 'compositor',
    });

    // Mount without firing onLayout (`height` omitted).
    const mA = mountRow(ctrl, 'a');
    const mB = mountRow(ctrl, 'b');
    const mC = mountRow(ctrl, 'c');

    // Move `c` (oldY = 32 + 4 + 49 + 4 = 89) to index 0 (newY = 0) -> deltaY = +89.
    // `a` shifts from 0 to 35 + 4 = 39 -> deltaY = -39.
    items.set([c, a, b]);
    expect(mC.translateY.offset).toBe(89);
    expect(mA.translateY.offset).toBe(-39);
    expect(mB.translateY.offset).toBe(-39);
  });

  it('performs zero native AnimatedValue ops when recycling an idle <List> cell across many keys', () => {
    const { rt, createSessionListMotion, mountRow } = loadSessionListMotion(() => false);
    const rows = Array.from({ length: 60 }, (_, i) => row(`s${i}`));
    const items = rt.signal<readonly Row[]>(rows);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 35, exitMode: 'compositor' });

    const boundKey = rt.signal('s0');
    const cell = mountRow(ctrl, boundKey, () => false, 35);

    for (let i = 1; i < 50; i += 1) {
      boundKey.set(`s${i}`);
    }
    expect(cell.translateY.stop).not.toHaveBeenCalled();
    expect(cell.translateY.setOffset).not.toHaveBeenCalled();
    expect(cell.translateY.set).not.toHaveBeenCalled();
    expect(cell.opacity.stop).not.toHaveBeenCalled();
    expect(cell.scale.stop).not.toHaveBeenCalled();
  });

  it('stays reference-stable and fast under 500-row same-order refreshes', () => {
    const { rt, createSessionListMotion } = loadSessionListMotion(() => false);
    const rows = Array.from({ length: 500 }, (_, i) => row(`s${i}`));
    const items = rt.signal<readonly Row[]>(rows);
    const ctrl = createSessionListMotion({ items, keyOf: r => r.id, rowStep: 35, exitMode: 'collapse' });

    const initialEntries = ctrl.entries();
    const start = performance.now();
    for (let i = 0; i < 100; i += 1) {
      items.set(rows.slice());
    }
    const elapsed = performance.now() - start;
    expect(ctrl.entries()).toBe(initialEntries);
    expect(elapsed).toBeLessThan(150);
  });
});
