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
const { createSessionReplyMotion, REPLY_MOTION_SPRING, replyMotionTrackStart } = exports;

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

  it('settles large reasoning/Activity collapses directly without shifting rows off-screen while keeping small shrinks animated', async () => {
    const { motion, rows, offsets } = setup(5_000);
    // Start a prior streaming spring so we also verify stale bias is cleared on a large fold.
    motion.schedule('reply', 40, () => {});
    tick();
    expect(await offsets()).toEqual([40, 40, 0, 0]);

    const commitFold = vi.fn();
    motion.schedule('reply', -3_750, commitFold);
    tick();
    expect(commitFold).toHaveBeenCalledOnce();
    expect(await offsets()).toEqual([0, 0, 0, 0]);
    expect(rows[0].translateY.setOffset).toHaveBeenLastCalledWith(0);
    expect(rows[1].translateY.setOffset).toHaveBeenLastCalledWith(0);

    // Small shrinks (such as reply status footer disappearing) still spring smoothly.
    const commitStatus = vi.fn();
    motion.schedule(tail, -38, commitStatus);
    tick();
    expect(commitStatus).toHaveBeenCalledOnce();
    expect(await offsets()).toEqual([-38, -38, -38, -38]);
  });

  it('settles a multi-screen first batch without translating the newly visible reply out of view', async () => {
    const { motion, offsets, rows } = setup(5_000);
    const commit = vi.fn();
    motion.schedule('reply', 2_320, commit);
    motion.schedule(tail, -38, () => {});
    tick();
    expect(commit).toHaveBeenCalledOnce();
    expect(await offsets()).toEqual([0, 0, 0, 0]);
    tick();
    expect(rows[1].translateY.spring).not.toHaveBeenCalled();
    motion.schedule('reply', 22, () => {});
    tick();
    expect(await offsets()).toEqual([22, 22, 0, 0]);
  });

  it('checks individual row displacement when simultaneous changes cancel in the list total', async () => {
    const { motion, offsets } = setup(5_000);
    motion.schedule('reply', 1_500, () => {});
    motion.schedule('later', -1_480, () => {});
    tick();
    expect(await offsets()).toEqual([20, 20, 0, 0]);
  });

  it('cancels an unlaunched spring on a small viewport when streaming crosses its compensation limit', async () => {
    const { motion, offsets, rows, viewport } = setup(900);
    viewport.viewportHeight = 400;
    motion.schedule('reply', 24, () => {});
    tick();
    expect(await offsets()).toEqual([24, 24, 0, 0]);
    motion.schedule('reply', 150, () => {});
    tick();
    expect(await offsets()).toEqual([0, 0, 0, 0]);
    expect(rows[1].translateY.spring).not.toHaveBeenCalled();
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
function reactiveMotionBox(options: { contentHeight?: number; track?: boolean; entering?: boolean } = {}) {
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
  const contentHeight = options.contentHeight ?? 5_000;
  const motion = exports.createSessionReplyMotion!(
    () => following(), key => positions.get(key), () => ({ contentHeight, viewportHeight }),
  );
  const track = signal(options.track ?? true);
  const row = exports.SessionReplyMotionRow!({ motion, rowKey: 'reply', track: true, entering: options.entering ?? false, gap: 0 }) as unknown as Element;
  const first = created.length;
  const box = (row.type as (props: Record<string, unknown>) => Element)({ ...row.props, get track() { return track(); } });
  const height = created[first] as () => number | undefined;
  const slot = box.children[0] as Element;
  const content = slot.children[0] as Element;
  const layout = (next: number) => (content.props.onLayout as (event: { bounds: { size: { width: number; height: number } } }) => void)({ bounds: { size: { width: 390, height: next } } });
  return { following, track, height, layout, motion, values, slot };
}

describe('reply footprint automatic settlement on collapse', () => {
  it('leaves free-space growth unshifted and compensates only overflow without clipping content', () => {
    const box = reactiveMotionBox({ contentHeight: 420 });
    expect((box.slot.props.style as Record<string, unknown>).overflow).toBeUndefined();
    box.layout(100);
    box.layout(220);
    tick();
    expect(box.values[0].setOffset).not.toHaveBeenCalled();
    box.layout(500);
    tick();
    expect(box.values[0].setOffset).toHaveBeenCalled();
  });
  it('animates the first growth after the measured row becomes the live tail', async () => {
    const box = reactiveMotionBox({ track: false });
    box.layout(4000);
    box.track.set(true);
    box.layout(4024);
    tick();
    expect(await box.motion.displacement('reply')).toBe(24);
    box.track.set(false);
    expect(box.height()).toBeUndefined();
  });
  it('releases locked height immediately when a reader detaches so a long reasoning fold never leaves a blank screen', () => {
    const box = reactiveMotionBox();
    box.layout(4_000);
    expect(box.height()).toBe(4_000);

    box.following.set(false);
    expect(box.height()).toBeUndefined();

    // Long reasoning grows further and then folds at turn end: height stays natural (undefined), never held at 4000+.
    box.layout(4_500);
    expect(box.height()).toBeUndefined();
    box.layout(250);
    expect(box.height()).toBeUndefined();

    // Resuming follow picks up the collapsed natural height directly without reverting to pre-fold height.
    box.following.set(true);
    expect(box.height()).toBe(250);
  });

  it('commits a large collapse while following without throwing the collapsed reply off-screen', () => {
    const box = reactiveMotionBox({ contentHeight: 5_000 });
    box.layout(4_000);
    expect(box.height()).toBe(4_000);

    box.layout(250);
    tick();
    expect(box.height()).toBe(250);
    expect(box.values[0].setOffset).not.toHaveBeenCalled();
    expect(box.values[0].spring).not.toHaveBeenCalled();
  });

  it('keeps a gentle spring on both sides of the multi-line threshold', () => {
    const { motion, rows } = setup(900);
    for (let i = 0; i < 2; i++) {
      motion.schedule('reply', 120, () => {});
      tick();
    }
    tick();
    const spring = vi.mocked(rows[1].translateY.spring).mock.calls.at(-1)?.[1]!;
    expect(spring).toEqual(REPLY_MOTION_SPRING);
    expect(spring.damping).toBeGreaterThanOrEqual(2 * Math.sqrt(spring.stiffness! * spring.mass!));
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
    const box = reactiveMotionBox();
    box.layout(96);
    expect(box.height()).toBe(96);
    box.layout(96.3);
    tick();
    expect(box.height()).toBe(96);
    expect(box.values[0].setOffset).not.toHaveBeenCalled();
  });

  it('enables compositor reply motion and streaming height floor on desktop without scroll-deferred footprint hold', () => {
    const desktopChat = readFileSync(new URL('./desktop-chat.tsx', import.meta.url), 'utf8');
    expect(desktopChat).not.toContain('desktopStreamingLock');
    expect(desktopChat).toContain('createStreamingHeightFloor');
    expect(desktopChat).toContain('createSessionReplyMotion');
    expect(desktopChat).not.toContain('replyMotion.scrolled(');
    expect(desktopChat).not.toContain('replyMotion.dragStart()');
    expect(desktopChat).not.toContain('replyMotion.dragEnd()');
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

  it('commits shrinks directly without opposing translateY while setDirectShrink is active for a row', async () => {
    const box = reactiveMotionBox({ contentHeight: 2000 });
    box.layout(400);
    expect(box.height()).toBe(400);

    box.motion.setDirectShrink('reply', true);
    box.layout(320);
    expect(box.height()).toBe(320);
    expect(await box.motion.displacement('reply')).toBe(0);
    box.layout(240);
    expect(box.height()).toBe(240);
    expect(await box.motion.displacement('reply')).toBe(0);

    // Growth still springs normally even if directShrink was enabled, and disabling restores normal shrink scheduling.
    box.layout(280);
    tick();
    expect(box.height()).toBe(280);
    expect(await box.motion.displacement('reply')).toBe(40);
    box.motion.setDirectShrink('reply', false);
    box.layout(240);
    tick();
    expect(box.height()).toBe(240);
    expect(await box.motion.displacement('reply')).toBe(0);
  });

  it('wires mobile chat-page with onContentSizeChange, mutual status/footer ownership, streamFadeInitial, and Activity direct-shrink handoff', () => {
    const mobileChat = readFileSync(new URL('./chat-page.tsx', import.meta.url), 'utf8');
    expect(mobileChat).toContain('onContentSizeChange={e => scroll.onContentSizeChange(e.size.height)}');
    expect(mobileChat).toContain('onContentHeightChange: () => replyStatusPresentation?.heightChanged()');
    expect(mobileChat).toContain('followedByStatus = () => latestIsReply() && latestRowKey() === row().key && statusBelowRows() && !hasReplyFooter()');
    expect(mobileChat).toContain('current={() => statusCurrent() && !hidesPostFlightChrome() && !replyStatusPresentation?.hidden()}');
    expect(mobileChat).toContain('streamFadeInitial={transcriptListReady() && !chat.initialHistoryPending()}');
    expect(mobileChat).toContain('onActivityCollapsingChange={collapsing => replyMotion.setDirectShrink(rowID(), collapsing)}');
  });
});

describe('queued prompt landing after a reply', () => {
  const rows = (...roles: string[]) => roles.map(role => ({ head: { role } }));

  it('keeps tracking the previous reply once a queued prompt becomes the tail', () => {
    expect(replyMotionTrackStart(rows())).toBe(0);
    expect(replyMotionTrackStart(rows('user', 'assistant'))).toBe(0);
    // Queued prompt delivered: the reply before it still hands off its status and gains its footer.
    expect(replyMotionTrackStart(rows('user', 'assistant', 'user'))).toBe(1);
    expect(replyMotionTrackStart(rows('user', 'assistant', 'user', 'assistant'))).toBe(1);
    expect(replyMotionTrackStart(rows('user', 'assistant', 'assistant', 'user'))).toBe(1);
    expect(replyMotionTrackStart(rows('user', 'assistant', 'user', 'assistant', 'user'))).toBe(3);
    expect(replyMotionTrackStart(rows('assistant', 'assistant', 'assistant'))).toBe(1);
  });

  it('moves the status from the reply into the footer without shifting earlier rows', async () => {
    const { motion, offsets } = setup(900);
    const commits = [vi.fn(), vi.fn()];
    // The reply drops its trailing status while the footer shows it under the queued prompt.
    motion.schedule('reply', -38, commits[0]!);
    motion.schedule(tail, 38, commits[1]!);
    tick();
    commits.forEach(commit => expect(commit).toHaveBeenCalledOnce());
    // Only the queued prompt and the footer glide into the freed space; the conversation above stays put.
    expect(await offsets()).toEqual([0, 0, 38, 38]);
  });

  it('grows a delivered prompt in with compensation, and leaves a flight-reserved prompt to the flight', async () => {
    const delivered = reactiveMotionBox({ entering: true });
    expect(delivered.height()).toBe(1);
    delivered.layout(80);
    expect(delivered.height()).toBe(1);
    tick();
    expect(delivered.height()).toBe(80);
    expect(await delivered.motion.displacement('reply')).toBe(79);

    const reserved = reactiveMotionBox({ entering: true, track: false });
    expect(reserved.height()).toBeUndefined();
  });

  it('wires desktop and mobile row tracking through the shared window', () => {
    for (const file of ['./desktop-chat.tsx', './chat-page.tsx']) {
      const page = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(page).toContain('replyTrackStart = computed(() => replyMotionTrackStart(coldOpeningRows()))');
      expect(page).toContain('(historyList.indexOf(id) ?? -1) >= replyTrackStart()');
      expect(page).not.toContain('historyList.indexOf(id) === count - 2');
      // A delivered prompt without a send flight grows in through the reply motion instead of popping in.
      expect(page).toMatch(/nextEntering =\s+tail &&\s+\(tail\.head\.role === 'user' \|\|/);
    }
  });
});
