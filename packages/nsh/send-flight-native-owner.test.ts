import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as plan from './send-flight-plan';

function animated(value: (progress: number) => number) {
  return {
    value,
    interpolate({ inputRange: [start, end], outputRange: [from, to] }: { inputRange: number[]; outputRange: Array<number | string> }) {
      if (typeof from === 'string' || typeof to === 'string') {
        return animated(progress => (value(progress) - start) / (end - start));
      }
      return animated(progress => from + (to - from) * Math.max(0, Math.min(1, (value(progress) - start) / (end - start))));
    },
    add(offset: ReturnType<typeof animated>) { return animated(progress => value(progress) + offset.value(progress)); },
  };
}

type RenderedView = { style?: { transform?: { translateY: ReturnType<typeof animated> }[] } };

let mockKeyboardHeight = 0;

const native = {
  batch: (apply: () => void) => apply(),
  cleanup: () => {},
  computed: (read: () => unknown) => read,
  effect: (apply: () => void) => apply(),
  untracked: <T>(read: () => T) => read(),
  nativeComponent: () => () => null,
  platform: { os: 'ios', desktop: false } as { os: string; desktop?: boolean },
  reduceMotion: () => false,
  windowSize: () => ({ width: 390, height: 800 }),
  keyboardFrame: () => ({ x: 0, y: 800 - mockKeyboardHeight, width: 390, height: mockKeyboardHeight }),
  signal<T>(initial: T) {
    let value = initial;
    return Object.assign(() => value, { set(next: T) { value = next; } });
  },
  createAnimatedValue: () => animated(progress => progress),
  Animated: {
    timing: () => ({ start: () => new Promise(() => {}), stop: () => {} }),
    spring: () => ({ start: () => new Promise(() => {}), stop: () => {} }),
    parallel: () => ({ start: () => new Promise(() => {}), stop: () => {} }),
  },
};

const kit = {
  createStore<T extends Record<string, unknown>>(initial: T) {
    const keys = Object.keys(initial) as Array<keyof T>, defaults = { ...initial };
    const signals = {} as Record<string, ReturnType<typeof native.signal>>;
    for (const key of keys) signals[key as string] = native.signal(initial[key]);
    const setSingle = (key: string, next: unknown) => {
      const entry = signals[key];
      if (!entry) return;
      const prev = entry(), value = typeof next === 'function' ? (next as (p: unknown) => unknown)(prev) : next;
      if (!Object.is(prev, value)) entry.set(value);
    };
    const setState = Object.assign((keyOrPartial: string | Record<string, unknown> | ((p: T) => Partial<T>), value?: unknown) => {
      if (typeof keyOrPartial === 'string') { setSingle(keyOrPartial, value); return; }
      const patch = typeof keyOrPartial === 'function' ? keyOrPartial(setState.peek()) : keyOrPartial;
      if (!patch || typeof patch !== 'object') return;
      for (const k of Object.keys(patch)) setSingle(k, (patch as Record<string, unknown>)[k]);
    }, {
      reset(next?: Partial<T>) { const merged = next ? { ...defaults, ...next } : defaults; for (const k of keys) setSingle(k as string, merged[k]); },
      peek() { const snap = {} as Record<string, unknown>; for (const k of keys) snap[k as string] = signals[k as string](); return snap as T; },
    });
    return [signals, setState] as const;
  },
  createTimeout() {
    let handle: ReturnType<typeof setTimeout> | undefined;
    const clear = () => { if (handle !== undefined) { clearTimeout(handle); handle = undefined; } };
    const schedule = (fn: () => void, delayMs: number) => { clear(); handle = setTimeout(() => { handle = undefined; fn(); }, Math.max(0, delayMs)); };
    return { schedule, clear };
  },
};

const source = readFileSync(new URL('./assistants-send-flight.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React,
} }).outputText;
const { createNativeSendFlight, NativeSendFlightRow }: typeof import('./assistants-send-flight') = new Function('require', 'exports', 'React', 'If', `${compiled}\nreturn exports;`)(
  (id: string) => {
    if (id === 'nsh') return native;
    if (id === './kit') return kit;
    if (id === './send-flight-plan') return plan;
    if (id === './appearance') return { nativeChatTextStyle: () => ({ fontSize: 15, lineHeight: 22 }) };
    throw new Error(`Unexpected import ${id}`);
  }, {}, { createElement: (_type: unknown, props: unknown) => props }, undefined,
);
const replySource = readFileSync(new URL('./session-reply-motion.tsx', import.meta.url), 'utf8');
const compiledReply = ts.transpileModule(replySource, { compilerOptions: {
  target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React,
} }).outputText;
const { SessionReplyMotionRow }: typeof import('./session-reply-motion') = new Function('require', 'exports', 'React', `${compiledReply}\nreturn exports;`)(
  (id: string) => id === 'nsh' ? native : plan, {}, {
    createElement: (type: unknown, props: unknown) => typeof type === 'function' ? type(props) : props,
  },
);

type View = Parameters<ReturnType<typeof createNativeSendFlight>['destination']>[1];
type Measurement = NonNullable<Awaited<ReturnType<View['measure']>>>;
const rect = (x: number, y: number, width: number, height: number): Measurement => ({
  pagePosition: { x, y }, bounds: { origin: { x, y }, size: { width, height } },
});
const view = (measure: View['measure']): View => ({ measure, focus() {}, blur() {}, clearSelection() {}, selectAll() {}, reveal() {}, animateLayout() {} });
const id = 'outgoing';
const held = { id, text: 'sent draft' };

beforeEach(() => {
  mockKeyboardHeight = 0;
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function stage(contact: boolean, followToEnd = false) {
  const flight = createNativeSendFlight(contact, () => 280, undefined, () => ({ contentHeight: 860, viewportHeight: 800 }), () => 60);
  flight.transcriptRef(view(async () => rect(0, 0, 390, 800)));
  flight.begin(id, Promise.resolve(rect(20, 535, 320, 140)), { reserveRow: true, followToEnd });
  return flight;
}

describe('the native send handoff', () => {
  it.each([false, true])('flies an oversized bubble instead of revealing it in place (contact=%s)', async (contact) => {
    const flight = stage(contact);
    expect(flight.composerSnapshot(held.text, true, held)).toBe(held.text);
    expect(flight.composerSnapshot('', false, held)).toBe(held.text); // Host acknowledgment before native paint.
    expect(flight.hidesBubble(id)).toBe(true);
    expect(flight.rowHeight(id)).toBe(1);
    const measure = vi.fn(async () => rect(65, 390, 300, 680));
    flight.measureRow(id, 700);
    flight.destination(id, view(measure));
    await vi.advanceTimersByTimeAsync(0);
    // Measured again once the List adopts the committed footprint.
    expect(measure).toHaveBeenCalledTimes(2);
    expect(flight.rowHeight(id)).toBeUndefined();
    expect(flight.naturalRevealed(id)).toBe(false);
    expect(flight.moving()).toBe(true);
    expect(flight.hidesBubble(id)).toBe(false);
    expect(flight.composerSnapshot('', false, held)).toBe(held.text);
    const transforms = flight.textTranslation(id) as Array<{ scaleX?: ReturnType<typeof animated>; scaleY?: ReturnType<typeof animated> }> | undefined;
    expect(transforms?.find(item => item.scaleX || item.scaleY)).toBeUndefined();
  });

  it('holds the draft across the List commit and clears only when the laid-out bubble is visible', async () => {
    const flight = stage(false);
    let finishMeasurement!: (value: Measurement) => void;
    const measure = vi.fn<View['measure']>()
      .mockResolvedValueOnce(rect(65, 380, 300, 66))
      .mockImplementationOnce(() => new Promise(resolve => { finishMeasurement = resolve; }));
    flight.measureRow(id, 90);
    flight.destination(id, view(measure));
    await vi.advanceTimersByTimeAsync(0);
    expect(flight.rowHeight(id)).toBeUndefined();
    expect(flight.hidesBubble(id)).toBe(true);
    expect(flight.composerSnapshot('', false, held)).toBe(held.text);
    expect(flight.composerSnapshot('new draft', false, held)).toBe('');
    finishMeasurement(rect(65, 291, 300, 66));
    await vi.advanceTimersByTimeAsync(0);
    expect(flight.moving()).toBe(true);
    expect(flight.hidesBubble(id)).toBe(false);
    expect(flight.composerSnapshot(held.text, true, held)).toBe(held.text);
    flight.confirmReveal(id, view(measure));
    await vi.advanceTimersByTimeAsync(16);
    expect(flight.composerSnapshot(held.text, true, held)).toBe('');
  });

  it('reveals the row and clears the held draft at the layout deadline when no child layout is reported', async () => {
    const flight = stage(false);
    flight.measureRow(id, 176);
    await vi.advanceTimersByTimeAsync(plan.sendFlightLayoutDeadline - 1);
    expect(flight.hidesBubble(id)).toBe(true);
    expect(flight.composerSnapshot('', false, held)).toBe(held.text);
    await vi.advanceTimersByTimeAsync(1);
    expect(flight.hidesBubble(id)).toBe(false);
    expect(flight.rowHeight(id)).toBeUndefined();
    flight.confirmReveal(id, view(async () => null));
    await vi.advanceTimersByTimeAsync(16);
    expect(flight.composerSnapshot('', false, held)).toBe('');
  });

  it('finishes the handoff even if the List does not report the reveal layout', async () => {
    const flight = stage(true);
    await vi.advanceTimersByTimeAsync(plan.sendFlightLayoutDeadline);
    expect(flight.hidesBubble(id)).toBe(false);
    await vi.advanceTimersByTimeAsync(48);
    expect(flight.pending()).toBeNull();
    expect(flight.composerSnapshot('', false, held)).toBe('');
  });

  it('keeps the draft while the revealed row is still below the viewport and anchors the followed list', async () => {
    const flight = stage(true, true);
    const scrollToEnd = vi.fn();
    const list = { ...view(async () => rect(0, 0, 390, 800)), scrollToEnd };
    flight.transcriptRef(list);
    flight.measureRow(id, 700);
    // No destination layout arrives before the deadline, so the row is revealed in place.
    await vi.advanceTimersByTimeAsync(plan.sendFlightLayoutDeadline);
    expect(flight.naturalRevealed(id)).toBe(true);
    const marker = vi.fn<View['measure']>()
      .mockResolvedValueOnce(rect(0, 620, 1, 1))
      .mockResolvedValue(rect(0, 490, 1, 1));
    flight.confirmReveal(id, view(marker));
    await vi.advanceTimersByTimeAsync(16);
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: false });
    expect(flight.composerSnapshot('', false, held)).toBe(held.text);
    await vi.advanceTimersByTimeAsync(32);
    expect(flight.composerSnapshot('', false, held)).toBe('');
  });

  it('reuses the decoded part layout when a same-ID echo changes only the Markdown link target', async () => {
    const flight = stage(false);
    const gate = plan.createSendFlightLayoutGate();
    const original = { id, key: 'outgoing:text:0', markdown: '[Click here](https://example.com/old)' };
    const echo = { ...original, markdown: '[Click here](https://example.com/new)' };
    gate.markReady(original.key);
    expect(gate.ready(echo.key, true)).toBe(true);
    const destination = view(async () => rect(65, 290, 125, 36));
    flight.measureRow(echo.id, 70);
    if (gate.ready(echo.key, true)) flight.destination(echo.id, destination);
    await vi.advanceTimersByTimeAsync(0);
    expect(flight.moving()).toBe(true);
    expect(flight.hidesBubble(id)).toBe(false);
  });

  it('launches a text bubble from the editor position above the keyboard and clears the held draft on the first presented frame', async () => {
    mockKeyboardHeight = 300;
    const flight = createNativeSendFlight(false, () => 410, undefined, () => ({ contentHeight: 860, viewportHeight: 800 }), () => 60);
    flight.transcriptRef(view(async () => rect(0, 0, 390, 800)));
    flight.begin(id, Promise.resolve(rect(24, 415, 342, 52)), { sourceInset: 10, reserveRow: true, followToEnd: true });
    const target = rect(240, 210, 126, 34);
    flight.measureRow(id, 60);
    flight.destination(id, view(async () => target));
    await vi.advanceTimersByTimeAsync(0);
    expect(flight.moving()).toBe(true);
    const transforms = flight.textTranslation(id) as Array<{ translateX?: ReturnType<typeof animated>; translateY?: ReturnType<typeof animated>; scaleX?: ReturnType<typeof animated>; scaleY?: ReturnType<typeof animated> }> | undefined;
    const startX = transforms?.find(item => item.translateX)?.translateX?.value(0);
    const startY = transforms?.find(item => item.translateY)?.translateY?.value(0);
    const startScaleX = transforms?.find(item => item.scaleX)?.scaleX?.value(0);
    const startScaleY = transforms?.find(item => item.scaleY)?.scaleY?.value(0);
    const endScaleX = transforms?.find(item => item.scaleX)?.scaleX?.value(1);
    const endScaleY = transforms?.find(item => item.scaleY)?.scaleY?.value(1);
    // Launches horizontally centered on the editor and vertically aligned with its text origin, staying above the keyboard (500).
    expect(startX).toBe(24 + 342 / 2 - (240 + 126 / 2));
    expect(startY).toBe(415 + 10 - 210 - 6);
    expect(startScaleX).toBe(plan.sendFlightStartScaleX);
    expect(startScaleY).toBe(plan.sendFlightStartScaleY);
    expect(endScaleX).toBe(1);
    expect(endScaleY).toBe(1);
    expect(flight.textOpacity(id)).toBeDefined();
    expect(flight.hidesPostFlightChrome()).toBe(true);
    expect(target.pagePosition.y + target.bounds.size.height + startY!).toBeLessThanOrEqual(500);
    // Once posed inside the viewport, confirmReveal clears the held composer snapshot on the next frame instead of waiting for extra followToEnd polls.
    flight.confirmReveal(id, view(async () => rect(0, 246, 1, 1)));
    await vi.advanceTimersByTimeAsync(16);
    expect(flight.composerSnapshot('', false, held)).toBe('');
    await vi.advanceTimersByTimeAsync(plan.sendFlightStatusLeadMs);
    expect(flight.hidesPostFlightChrome()).toBe(false);
  });

  it('uses native physical Animated.spring + Animated.parallel by default and falls back to Animated.timing for custom durations', async () => {
    const timingSpy = vi.spyOn(native.Animated, 'timing');
    const springSpy = vi.spyOn(native.Animated, 'spring');
    const parallelSpy = vi.spyOn(native.Animated, 'parallel');
    try {
      const defaultFlight = createNativeSendFlight(false, () => 80);
      defaultFlight.transcriptRef(view(async () => rect(0, 0, 390, 800)));
      defaultFlight.begin(id, Promise.resolve(rect(24, 640, 342, 44)), { reserveRow: true });
      defaultFlight.measureRow(id, 60);
      defaultFlight.destination(id, view(async () => rect(240, 210, 126, 34)));
      await vi.advanceTimersByTimeAsync(0);
      expect(parallelSpy).toHaveBeenCalledTimes(1);
      expect(springSpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ toValue: 1, stiffness: plan.sendFlightSpringX.stiffness }));
      expect(springSpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ toValue: 1, stiffness: plan.sendFlightSpringBloom.stiffness }));

      const customFlight = createNativeSendFlight(false, () => 80);
      customFlight.transcriptRef(view(async () => rect(0, 0, 390, 800)));
      customFlight.begin(id, Promise.resolve(rect(24, 640, 342, 44)), { reserveRow: true, duration: 320 });
      customFlight.measureRow(id, 60);
      customFlight.destination(id, view(async () => rect(240, 210, 126, 34)));
      await vi.advanceTimersByTimeAsync(0);
      expect(timingSpy).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ duration: 320 }));
    } finally {
      timingSpy.mockRestore();
      springSpy.mockRestore();
      parallelSpy.mockRestore();
    }
  });
});

describe('attachment flight row', () => {
  const rowTransform = (flight: ReturnType<typeof createNativeSendFlight>) => {
    const row = NativeSendFlightRow({ flight, id, hasAttachments: true, render: () => null }) as unknown as RenderedView;
    return row.style?.transform?.[0]?.translateY;
  };

  async function mediaFlight({ captured = true, committedBottom = 520, replyOffset = 0, height = 180 } = {}) {
    const follow = { offset: () => animated(() => replyOffset), observe: () => () => {} };
    const flight = createNativeSendFlight(false, () => 280, follow, () => ({ contentHeight: 100, viewportHeight: 800 }), () => 60);
    const list = view(async () => rect(0, 0, 390, 800));
    flight.transcriptRef(list);
    flight.begin(id, Promise.resolve(rect(20, 535, 320, 36)), { reserveRow: true, media: true });
    flight.measureRow(id, height);
    const target = rect(50, 200, 290, height);
    flight.destination(id, view(async () => target));
    await vi.advanceTimersByTimeAsync(16);
    expect(flight.capture()).not.toBeNull();
    list.measure = async () => rect(0, 0, 390, flight.rowHeight(id) === 1 ? 800 : committedBottom + 280);
    flight.captured(flight.capture()!, captured ? { width: 290, height } : undefined);
    await vi.advanceTimersByTimeAsync(32);
    return { flight, transform: rowTransform(flight), bottom: 200 + height };
  }

  it('keeps the rendered snapshot above the Composer when reply motion adds 10pt', async () => {
    const { flight, transform, bottom } = await mediaFlight({ replyOffset: 10 });
    const motion = {
      active: () => true, bindable: () => true, register: () => ({ translateY: animated(() => 10) }), remove: () => {},
    } as unknown as Parameters<typeof SessionReplyMotionRow>[0]['motion'];
    const rowProps = { motion, rowKey: id, entering: false, track: false, gap: 0 };
    const replyRow = (translationPaused: boolean) => SessionReplyMotionRow({ ...rowProps, translationPaused }) as unknown as RenderedView;
    expect(flight.pose()?.snapshot).toBe(true);
    expect(replyRow(false).style?.transform?.[0].translateY.value(0)).toBe(10);
    expect(replyRow(flight.media(id)).style?.transform).toBeUndefined();
    expect(bottom + transform!.value(0)).toBe(520);
    for (const progress of [0.25, 0.5, 0.75, 1]) expect(bottom + transform!.value(progress)).toBeLessThanOrEqual(520);
  });

  it.each([true, false])('remeasures the List after committing the media footprint (captured=%s)', async captured => {
    const { flight, transform, bottom } = await mediaFlight({ captured, committedBottom: 490 });
    expect(flight.pose()?.snapshot).toBe(captured);
    expect(bottom + transform!.value(0)).toBe(490);
  });

  it.each([true, false])('reveals the row when committed bounds leave no room to fly (captured=%s)', async captured => {
    // The first row extends beyond the new bottom. The second fits exactly and has zero travel.
    for (const height of [300, 290]) {
      const { flight, transform } = await mediaFlight({ captured, committedBottom: 490, height });
      expect(flight.naturalRevealed(id)).toBe(true);
      expect(flight.moving()).toBe(false);
      expect(transform).toBeUndefined();
    }
  });
});

describe('desktop send flight', () => {
  afterEach(() => {
    native.platform.os = 'ios';
    native.platform.desktop = false;
  });

  it.each([0.8, 1, 1.2])('keeps the first glyph aligned with the editor at desktop zoom %s', async zoom => {
    native.platform.os = 'macos';
    native.platform.desktop = true;
    const flight = createNativeSendFlight(false, () => 124, undefined, () => ({ contentHeight: 188, viewportHeight: 800 }), () => 0, () => zoom);
    flight.transcriptRef(view(async () => rect(240, 48, 1040, 752)));
    const editorX = 240 + 40 * zoom;
    flight.begin(id, Promise.resolve(rect(editorX, 48 + 680 * zoom, 960, 44)), { reserveRow: true, followToEnd: true });
    flight.measureRow(id, 62);
    const targetX = 240 + 728 * zoom;
    // A right-aligned row near the bottom must still be inside the List at zoom > 1.
    flight.destination(id, view(async () => rect(targetX, 48 + 580 * zoom, 272, 34)));
    await vi.advanceTimersByTimeAsync(0);
    expect(flight.moving()).toBe(true);
    const transforms = flight.textTranslation(id) as Array<{ translateX?: ReturnType<typeof animated>; translateY?: ReturnType<typeof animated> }>;
    const dx = transforms.find(item => item.translateX)!.translateX!;
    const dy = transforms.find(item => item.translateY)!.translateY!;
    expect(targetX + (dx.value(0) + 12) * zoom).toBeCloseTo(editorX);
    expect(580 + dy.value(0) + 34).toBeCloseTo(752 - 124 + plan.sendFlightDesktopLaunchTuck);
    expect(dx.value(1)).toBe(0);
    expect(dy.value(1)).toBe(0);
  });

  it.each([false, true])('launches wide desktop text bubbles from composer top-left text origin and flies media without mobile snapshot capture (contact=%s)', async (contact) => {
    native.platform.os = 'macos';
    native.platform.desktop = true;
    const flight = createNativeSendFlight(contact, () => 124, undefined, () => ({ contentHeight: 188, viewportHeight: 800 }), () => 0);
    flight.transcriptRef(view(async () => rect(240, 48, 1040, 752)));
    flight.begin(id, Promise.resolve(rect(376, 690, 768, 44)), { sourceInset: contact ? 5 : 0, reserveRow: true, followToEnd: true });
    const target = rect(1080, 260, 56, 34);
    flight.measureRow(id, 62);
    flight.destination(id, view(async () => target));
    await vi.advanceTimersByTimeAsync(0);
    expect(flight.moving()).toBe(true);
    const transforms = flight.textTranslation(id) as Array<{ translateX?: ReturnType<typeof animated>; translateY?: ReturnType<typeof animated> }> | undefined;
    const startX = transforms?.find(item => item.translateX)?.translateX?.value(0);
    const startY = transforms?.find(item => item.translateY)?.translateY?.value(0);
    expect(startX).toBe(376 - (1080 + 12));
    expect(startY).toBe(48 + 752 - 124 + plan.sendFlightDesktopLaunchTuck - (260 + 34));
    expect((transforms as Array<{ scaleX?: unknown; scaleY?: unknown }>)?.find(item => item.scaleX)).toBeDefined();

    // Media sends on desktop skip mobile native snapshot capture and animate directly once stable.
    flight.begin('media-desktop', Promise.resolve(rect(376, 640, 200, 32)), { reserveRow: true, media: true, followToEnd: true });
    flight.measureRow('media-desktop', 160);
    flight.destination('media-desktop', view(async () => rect(820, 200, 280, 140)));
    await vi.advanceTimersByTimeAsync(32);
    expect(flight.capture()).toBeNull();
    expect(flight.moving()).toBe(true);
  });

  it('waits for detached instant-scroll rows to enter and settle in the visible surface, survives pre-commit remounts, refreshes bottom previousRows, and launches full spring flight', async () => {
    const flight = createNativeSendFlight(false, () => 124, undefined, () => ({ contentHeight: 1600, viewportHeight: 800 }), () => 0);
    const scrollToEnd = vi.fn();
    flight.transcriptRef(Object.assign(view(async () => rect(240, 48, 1040, 752)), { scrollToEnd }));
    // Old history row mounted while detached; outgoing row briefly remounts during virtualized jump.
    const untrackOld = flight.trackRow('old-history-row');
    flight.begin(id, Promise.resolve(rect(376, 690, 768, 44)), { reserveRow: true, followToEnd: true, fromDetached: true });
    untrackOld();
    const untrackTransient = flight.trackRow(id);
    const transientView = view(async () => rect(1080, 900, 56, 34));
    flight.measureRow(id, 62);
    flight.destination(id, transientView);
    flight.detach(transientView);
    untrackTransient();
    expect(flight.pending()?.id).toBe(id);

    // Bottom row + remounted outgoing row arrive at the bottom.
    flight.trackRow('bottom-row');
    flight.trackRow(id);
    // Call 1: still offscreen below surface (y=900); Calls 2-5: inside surface settling (y=680 before commit);
    // Call 6: post-commit before follow_end settles (y=660 -> bottom 694 > surface bottom 676);
    // Call 7: post-commit settled inside surface (y=620 -> bottom 654 <= 676).
    let calls = 0;
    const measure = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return rect(1080, 900, 56, 34);
      if (calls <= 5) return rect(1080, 680, 56, 34);
      if (calls === 6) return rect(1080, 660, 56, 34);
      return rect(1080, 620, 56, 34);
    });
    flight.destination(id, view(measure));
    await vi.advanceTimersByTimeAsync(120);
    expect(flight.moving()).toBe(true);
    expect(flight.textTranslation(id)).toBeDefined();
    expect(flight.rowOffset('bottom-row')).toBeDefined();
    expect(flight.rowOffset('old-history-row')).toBeUndefined();
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: false });
  });
});
