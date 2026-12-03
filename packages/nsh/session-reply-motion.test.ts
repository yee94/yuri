import { readFileSync } from 'node:fs';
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
const { createSessionReplyMotion } = exports;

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
