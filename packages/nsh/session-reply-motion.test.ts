import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bottomScrollDelta } from './send-flight-plan';

const native = {
  batch: (apply: () => void) => apply(),
  cleanup: () => {},
  effect: (apply: () => void) => apply(),
  reduceMotion: () => false,
  untracked: (read: () => unknown) => read(),
  View: () => null,
  createAnimatedValue: () => {
    let bias = 0;
    let value = 0;
    return {
      getValue: async () => bias + value,
      set: (next: number) => { value = next; },
      setOffset: vi.fn((next: number) => { bias = next; }),
      spring: vi.fn(async (next: number) => { value = next; }),
      stop: async () => {},
    };
  },
};

// The standalone Vitest config preserves NSH JSX. Lower it to load the real controller with test ports.
const source = readFileSync(new URL('./session-reply-motion.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React,
} }).outputText;
const exports: typeof import('./session-reply-motion') = new Function('require', 'exports', `${compiled}\nreturn exports;`)(
  (id: string) => {
    if (id === 'nsh') return native;
    if (id === './send-flight-plan') return { bottomScrollDelta };
    throw new Error(`Unexpected import ${id}`);
  }, {},
);
const { createSessionReplyMotion, REPLY_MOTION_SPRING } = exports;

const tail = '\u0000session-reply-tail';
const positions = new Map([['old', 0], ['reply', 1], ['later', 2]]);
const viewportHeight = 720;
let frames: Map<number, FrameRequestCallback>;

function tick() {
  const queued = [...frames.values()];
  frames.clear();
  queued.forEach(callback => callback(0));
}

function setup(contentHeight: number) {
  const viewport = { contentHeight, viewportHeight };
  const motion = createSessionReplyMotion(() => true, key => positions.get(key), () => viewport);
  const rows = [motion.register('old'), motion.register('reply'), motion.register('later'), motion.register(tail)];
  const offsets = () => Promise.all(['old', 'reply', 'later', tail].map(key => motion.displacement(key)));
  return { motion, rows, offsets, viewport };
}

beforeEach(() => {
  let frame = 0;
  frames = new Map();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frame, callback); return frame; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
});

afterEach(() => vi.unstubAllGlobals());

describe('reply motion in reading order', () => {
  it.each([
    { name: 'short', contentHeight: 500, scrollDelta: 0 },
    { name: 'crossing', contentHeight: 695, scrollDelta: 15 },
    { name: 'long', contentHeight: 900, scrollDelta: 40 },
  ])('compensates the changed screen positions in a $name conversation', async ({ contentHeight, scrollDelta }) => {
    const { motion, rows, offsets } = setup(contentHeight);
    const observeReply = vi.fn(), observeTail = vi.fn();
    motion.observe('reply', observeReply);
    motion.observe(tail, observeTail);
    const commit = vi.fn();
    motion.schedule('reply', 40, commit);
    tick();
    expect(commit).toHaveBeenCalledOnce();
    expect(await offsets()).toEqual([scrollDelta, scrollDelta, scrollDelta - 40, scrollDelta - 40]);
    const footprint = { netDelta: 40, scrollDelta };
    expect(observeReply).toHaveBeenCalledExactlyOnceWith(scrollDelta, footprint);
    expect(observeTail).toHaveBeenCalledExactlyOnceWith(scrollDelta - 40, footprint);
    if (scrollDelta === 0) expect(rows[1].translateY.setOffset).not.toHaveBeenCalled();
    if (scrollDelta === 40) expect(rows[3].translateY.setOffset).not.toHaveBeenCalled();
    tick();
    expect(await offsets()).toEqual([0, 0, 0, 0]);
  });

  it.each([500, 700, 900])('batches the pending footer and first reply at content height %d', async contentHeight => {
    const { motion, rows, offsets } = setup(contentHeight);
    const commitReply = vi.fn(), commitTail = vi.fn();
    motion.schedule(tail, -40, commitTail);
    motion.schedule('reply', 40, commitReply);
    tick();
    expect(commitReply).toHaveBeenCalledOnce();
    expect(commitTail).toHaveBeenCalledOnce();
    expect(await offsets()).toEqual([0, 0, -40, -40]);
    expect(rows[0].translateY.setOffset).not.toHaveBeenCalled();
    expect(rows[1].translateY.setOffset).not.toHaveBeenCalled();
  });

  it('uses the estimated footprint for the next batch until native metrics catch up', async () => {
    const { motion, viewport } = setup(680);
    const observe = vi.fn();
    motion.observe('reply', observe);
    motion.schedule('reply', 25, () => {});
    tick();
    motion.schedule('reply', 25, () => {});
    tick();
    viewport.contentHeight = 730;
    motion.schedule(tail, -20, () => {});
    tick();
    expect(observe.mock.calls).toEqual([
      [0, { netDelta: 25, scrollDelta: 0 }],
      [10, { netDelta: 25, scrollDelta: 10 }],
      [-10, { netDelta: -20, scrollDelta: -10 }],
    ]);
  });

  it('commits the full footprint before the first viewport measurement', async () => {
    let viewport: { contentHeight: number; viewportHeight: number } | null = null;
    const motion = createSessionReplyMotion(() => true, key => positions.get(key), () => viewport);
    motion.register('reply');
    const commit = vi.fn();
    motion.schedule('reply', 40, commit);
    tick();
    expect(commit).toHaveBeenCalledOnce();
    expect(await motion.displacement('reply')).toBe(0);
    viewport = { contentHeight: 700, viewportHeight };
    motion.schedule('reply', 40, commit);
    tick();
    expect(await motion.displacement('reply')).toBe(20);
  });

  it('holds only for a released reader whose motion is off', () => {
    let following = true, reduced = false;
    const motion = createSessionReplyMotion(() => following, key => positions.get(key), undefined, () => !following);
    expect(motion.holding()).toBe(false);
    following = false;
    expect(motion.holding()).toBe(true);
    native.reduceMotion = () => reduced;
    reduced = true; following = true;
    expect(motion.holding()).toBe(false);
    native.reduceMotion = () => false;
    expect(createSessionReplyMotion(() => false, key => positions.get(key)).holding()).toBe(false);
  });

  it('keeps the media row free of reply displacement while applying it to earlier rows', async () => {
    const { motion } = setup(900);
    let paused = true;
    motion.register('reply', () => paused);
    motion.schedule('later', 10, () => {});
    tick();
    expect(await motion.displacement('old')).toBe(10);
    expect(await motion.displacement('reply')).toBe(0);
    tick();
    paused = false;
    motion.schedule('later', 10, () => {});
    tick();
    expect(await motion.displacement('reply')).toBe(10);
  });
});

type Element = { type: unknown; props: Record<string, unknown>; children: unknown[] };

/** Renders the real motion box with tracked signals; NSH JSX is lowered to plain element records. */
function reactiveMotionBox(options: { session: boolean }) {
  let listener: (() => void) | undefined;
  const created: Array<() => unknown> = [];
  const signal = <T,>(initial: T) => {
    let value = initial;
    const listeners = new Set<() => void>();
    const read = () => { if (listener) listeners.add(listener); return value; };
    created.push(read);
    return Object.assign(read, { set(next: T) { if (Object.is(value, next)) return; value = next; for (const callback of [...listeners]) callback(); } });
  };
  const untracked = <T,>(read: () => T) => { const saved = listener; listener = undefined; try { return read(); } finally { listener = saved; } };
  const effect = (apply: () => void) => {
    const run = () => { const saved = listener; listener = run; try { apply(); } finally { listener = saved; } };
    run();
  };
  const exports: Partial<typeof import('./session-reply-motion')> = {};
  const values: ReturnType<typeof native.createAnimatedValue>[] = [];
  const code = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: 'jsx',
  } }).outputText;
  runInNewContext(code, {
    exports,
    jsx: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Element => ({ type, props: props ?? {}, children }),
    requestAnimationFrame: (callback: FrameRequestCallback) => requestAnimationFrame(callback),
    cancelAnimationFrame: (id: number) => cancelAnimationFrame(id),
    require(id: string) {
      if (id === 'nsh') return { ...native, createAnimatedValue: () => { const value = native.createAnimatedValue(); values.push(value); return value; }, signal, untracked, effect, View: 'View' };
      if (id === './send-flight-plan') return { bottomScrollDelta };
      throw new Error(`Unexpected import ${id}`);
    },
  });
  const following = signal(true);
  const motion = exports.createSessionReplyMotion!(
    () => following(), key => positions.get(key), () => ({ contentHeight: 2_000, viewportHeight }),
    options.session ? () => !following() : undefined,
  );
  const row = exports.SessionReplyMotionRow!({ motion, rowKey: 'reply', track: true, entering: false, gap: 0 }) as unknown as Element;
  const first = created.length;
  const box = (row.type as (props: Record<string, unknown>) => Element)(row.props);
  const height = created[first] as () => number | undefined;
  const content = (box.children[0] as Element).children[0] as Element;
  const layout = (next: number) => (content.props.onLayout as (event: { bounds: { size: { width: number; height: number } } }) => void)({ bounds: { size: { width: 390, height: next } } });
  return { following, height, layout, motion, values };
}

/** A scroll frame for a reader `distance` away from the end of a 2000pt transcript; a negative distance is overscroll. */
const frame = (distance: number, contentHeight = 2_000) => ({ offset: contentHeight - viewportHeight - distance, contentHeight, viewportHeight });

describe('reply footprint for a reader away from the latest end', () => {
  it('keeps a released reader in place when the tail folds, and settles once they follow again', () => {
    const box = reactiveMotionBox({ session: true });
    box.layout(500);
    expect(box.height()).toBe(500);

    box.following.set(false);
    expect(box.height()).toBe(500);
    box.layout(700);
    expect(box.height()).toBe(700);
    // The reasoning block or Activity folds, or the streaming floor is released: the footprint stays.
    box.layout(300);
    expect(box.height()).toBe(700);

    box.following.set(true);
    expect(box.height()).toBe(700);
    tick();
    expect(box.height()).toBe(300);
  });

  it('gives back only the footprint below the reader when the tail folds', () => {
    const box = reactiveMotionBox({ session: true });
    box.layout(500);
    box.following.set(false);
    box.layout(700);
    box.motion.scrolled(frame(0));
    expect(box.motion.distance()).toBe(0);
    box.motion.scrolled(frame(100));
    expect(box.motion.distance()).toBe(100);
    box.layout(300);
    // 400 folds away; only 100 lies below the viewport, so the other 300 stays under the reader.
    expect(box.height()).toBe(600);
    expect(box.motion.distance()).toBe(0);
  });

  it('spends the room below the reader once across boxes', () => {
    const box = reactiveMotionBox({ session: true });
    box.layout(500);
    box.following.set(false);
    box.layout(700);
    box.motion.scrolled(frame(100));
    box.motion.claim(60);
    box.layout(300);
    expect(box.height()).toBe(660);
  });

  it('trims the footprint unseen as the reader moves away from the end', () => {
    const box = reactiveMotionBox({ session: true });
    box.layout(500);
    box.following.set(false);
    box.layout(700);
    box.layout(300);
    expect(box.height()).toBe(700);
    box.motion.scrolled(frame(0));
    expect(box.height()).toBe(700);
    box.motion.scrolled(frame(100));
    expect(box.height()).toBe(600);
    box.motion.scrolled(frame(500));
    expect(box.height()).toBe(300);
  });

  it('releases the held footprint when the reader pushes toward the end, compensating the rows', () => {
    const box = reactiveMotionBox({ session: true });
    box.layout(500);
    box.following.set(false);
    box.layout(700);
    box.layout(300);
    box.motion.scrolled(frame(0));
    tick();
    expect(box.height()).toBe(700);
    // Overscroll past the held end.
    box.motion.scrolled(frame(-40));
    expect(box.height()).toBe(700);
    tick();
    expect(box.height()).toBe(300);
    const reply = box.values[0];
    expect(reply.setOffset).toHaveBeenLastCalledWith(-400);
    tick();
    expect(reply.spring).toHaveBeenLastCalledWith(400, expect.anything());
  });

  it('releases on lift when a drag never moved the transcript, and not after a moving drag', () => {
    const idle = reactiveMotionBox({ session: true });
    idle.layout(500);
    idle.following.set(false);
    idle.layout(700);
    idle.layout(300);
    idle.motion.scrolled(frame(0));
    idle.motion.dragStart();
    idle.motion.scrolled(frame(0));
    idle.motion.dragEnd();
    tick();
    expect(idle.height()).toBe(300);

    const moved = reactiveMotionBox({ session: true });
    moved.layout(500);
    moved.following.set(false);
    moved.layout(700);
    moved.layout(300);
    moved.motion.scrolled(frame(0));
    moved.motion.dragStart();
    moved.motion.scrolled(frame(100));
    moved.motion.dragEnd();
    tick();
    expect(moved.height()).toBe(600);
  });

  it('does not release for a reader who follows the end', () => {
    const box = reactiveMotionBox({ session: true });
    box.layout(500);
    box.motion.scrolled(frame(0));
    box.motion.scrolled(frame(-40));
    box.motion.dragStart();
    box.motion.dragEnd();
    tick();
    expect(box.height()).toBe(500);
  });

  it('leaves contact transcripts without a hold', () => {
    const box = reactiveMotionBox({ session: false });
    box.layout(500);
    box.following.set(false);
    expect(box.height()).toBeUndefined();
  });

  it('uses an overdamped gentle compositor spring with zero overshoot', () => {
    const critical = 2 * Math.sqrt(REPLY_MOTION_SPRING.stiffness * REPLY_MOTION_SPRING.mass);
    expect(REPLY_MOTION_SPRING.damping).toBeGreaterThanOrEqual(critical);

    const { motion, rows } = setup(900);
    motion.schedule('reply', 24, () => {});
    tick();
    tick();
    expect(rows[0].translateY.spring).toHaveBeenCalledWith(-24, REPLY_MOTION_SPRING);
  });

  it('ignores subpixel layout fluctuations under 0.5px without scheduling spring motion', () => {
    const box = reactiveMotionBox({ session: true });
    box.layout(96);
    expect(box.height()).toBe(96);
    box.layout(96.3);
    tick();
    expect(box.height()).toBe(96);
    expect(box.values[0].setOffset).not.toHaveBeenCalled();
  });

  it('enables compositor reply motion and streaming height floor on desktop during streaming', () => {
    const desktopChat = readFileSync(new URL('./desktop-chat.tsx', import.meta.url), 'utf8');
    expect(desktopChat).not.toContain('desktopStreamingLock');
    expect(desktopChat).toContain('nextStreamingHeightFloor');
    expect(desktopChat).toContain('replyMotion.scrolled(');
    expect(desktopChat).toContain('replyMotion.dragStart()');
    expect(desktopChat).toContain('replyMotion.dragEnd()');
  });

  it('keeps bindings warm under retainBindings and skips zeroing rows that never moved', () => {
    let retainBindings = true;
    const positions = new Map([['reply', 0]]);
    const created: Array<() => unknown> = [];
    let listener: (() => void) | undefined;
    const signal = <T,>(initial: T) => {
      let value = initial;
      const subscribers = new Set<() => void>();
      const read = () => { if (listener) subscribers.add(listener); return value; };
      created.push(read);
      return Object.assign(read, {
        set(next: T) { if (Object.is(value, next)) return; value = next; for (const run of [...subscribers]) run(); },
      });
    };
    const untracked = <T,>(read: () => T) => { const saved = listener; listener = undefined; try { return read(); } finally { listener = saved; } };
    const effect = (apply: () => void) => {
      const run = () => { const saved = listener; listener = run; try { apply(); } finally { listener = saved; } };
      run();
    };
    const localExports: Partial<typeof import('./session-reply-motion')> = {};
    const setSpy = vi.fn();
    const setOffsetSpy = vi.fn();
    runInNewContext(compiled, {
      exports: localExports,
      requestAnimationFrame: (callback: FrameRequestCallback) => requestAnimationFrame(callback),
      cancelAnimationFrame: (id: number) => cancelAnimationFrame(id),
      require(id: string) {
        if (id === 'nsh') return {
          ...native,
          signal,
          untracked,
          effect,
          createAnimatedValue: () => ({
            getValue: async () => 0,
            set: setSpy,
            setOffset: setOffsetSpy,
            spring: vi.fn(async () => {}),
            stop: async () => {},
          }),
        };
        if (id === './send-flight-plan') return { bottomScrollDelta };
        throw new Error(`Unexpected import ${id}`);
      },
    });

    const active = signal(true);
    const motion = localExports.createSessionReplyMotion!(
      () => active(),
      key => positions.get(key),
      undefined,
      undefined,
      () => retainBindings,
    );
    motion.register('reply');
    expect(motion.bindable()).toBe(true);

    // Going inactive while retainBindings stays true keeps bindable() true and triggers cancel(),
    // which skips setOffset(0)/set(0) for rows that never moved.
    active.set(false);
    expect(motion.active()).toBe(false);
    expect(motion.bindable()).toBe(true);
    expect(setOffsetSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();

    retainBindings = false;
    expect(motion.bindable()).toBe(false);
  });
});
