import { expect, test, vi } from 'vitest';
import { androidFusionFill, androidHeaderBlur, observeAndroidGlassMotion } from './glass-surface';

const state = vi.hoisted(() => ({ update: () => {}, scroll: (_value: boolean) => {} }));
vi.mock('nsh', () => ({
  platform: { os: 'android' },
  host: { params: { androidGlass: true, headerBlur: true }, on: (_key: string, fn: typeof state.scroll) => { state.scroll = fn; return () => {}; } },
  signal: (value: boolean) => Object.assign(() => value, { set: (next: boolean) => { value = next; } }),
  effect: (run: () => void) => { state.update = run; run(); },
  token: (key: string) => key,
}));

test('header keeps its fallback through consecutive route slides but not ordinary scrolling', () => {
  vi.useFakeTimers();
  let route = {};
  const stop = observeAndroidGlassMotion(() => route);
  try {
    expect(androidHeaderBlur()).toBe(true);
    route = {}; state.update();
    expect(androidHeaderBlur()).toBe(false);
    expect(androidFusionFill().backgroundColor).toBe('card');
    vi.advanceTimersByTime(250);
    route = {}; state.update();
    vi.advanceTimersByTime(200);
    expect(androidHeaderBlur()).toBe(false);
    vi.advanceTimersByTime(150);
    state.scroll(true);
    expect(androidHeaderBlur()).toBe(true);
    expect(androidFusionFill().backgroundColor).toContain('transparent');
  } finally { stop(); vi.useRealTimers(); }
});
