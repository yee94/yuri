import { expect, test, vi } from 'vitest';
import { androidFusionFill, androidHeaderBlur, androidMotionInFlight, observeAndroidGlassMotion } from './glass-surface';

const state = vi.hoisted(() => ({ update: () => {}, scroll: (_value: boolean) => {} }));
vi.mock('nsh', () => ({
  platform: { os: 'android' },
  host: { params: { androidGlass: true, headerBlur: true }, on: (_key: string, fn: typeof state.scroll) => { state.scroll = fn; return () => {}; } },
  signal: (value: boolean) => Object.assign(() => value, { set: (next: boolean) => { value = next; } }),
  effect: (run: () => void) => { state.update = run; run(); },
  token: (key: string) => key,
}));

test('header blur and translucent fusion fill stay active through route slides while motion-in-flight pauses idle animations', () => {
  vi.useFakeTimers();
  let route = {};
  const stop = observeAndroidGlassMotion(() => route);
  try {
    expect(androidHeaderBlur()).toBe(true);
    expect(androidFusionFill().backgroundColor).toContain('transparent');
    expect(androidMotionInFlight()).toBe(false);
    route = {}; state.update();
    expect(androidHeaderBlur()).toBe(true);
    expect(androidFusionFill().backgroundColor).toContain('transparent');
    expect(androidMotionInFlight()).toBe(true);
    vi.advanceTimersByTime(250);
    route = {}; state.update();
    vi.advanceTimersByTime(200);
    expect(androidHeaderBlur()).toBe(true);
    expect(androidMotionInFlight()).toBe(true);
    vi.advanceTimersByTime(150);
    expect(androidMotionInFlight()).toBe(false);
    state.scroll(true);
    expect(androidHeaderBlur()).toBe(true);
    expect(androidFusionFill().backgroundColor).toContain('transparent');
    expect(androidMotionInFlight()).toBe(true);
  } finally { stop(); vi.useRealTimers(); }
});
