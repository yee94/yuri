import { expect, test, vi } from 'vitest';
import { createGlassFusion } from './android-glass/fusion';

const state = vi.hoisted(() => ({ scheme: 'dark', active: true, update: () => {} }));
vi.mock('nsh', () => ({
  platform: { os: 'android' }, host: { params: { androidGlass: true, glassFusion: true } },
  colorScheme: () => state.scheme, lifecycle: () => state.active ? 'active' : 'background',
  reduceMotion: () => false, nativeComponent: () => null,
  signal: (value: boolean) => Object.assign(() => value, { set: (next: boolean) => { value = next; } }),
  effect: (run: () => void) => { state.update = run; run(); },
}));

test('dark controls own their glass until a press and recover it after separation or interruption', () => {
  const row = createGlassFusion();
  expect(row.enabled()).toBe(false);
  row.touch.onTouchStartCapture();
  expect(row.enabled()).toBe(true);
  row.touch.onTouchEndCapture();
  expect(row.enabled()).toBe(true);
  row.touch.onTouchStartCapture();
  row.separated();
  expect(row.enabled()).toBe(true);
  row.touch.onTouchCancelCapture();
  row.separated();
  expect(row.enabled()).toBe(false);
  row.touch.onTouchStartCapture();
  state.active = false; state.update();
  expect(row.enabled()).toBe(false);
  state.active = true; state.scheme = 'light'; state.update();
  expect(row.enabled()).toBe(true);
  row.reject(); state.update();
  expect(row.enabled()).toBe(false);
});
