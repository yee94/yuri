import { expect, test, vi } from 'vitest';
import { createGlassFusion } from './android-glass/fusion';

const state = vi.hoisted(() => ({ scheme: 'dark', active: true, update: () => {} }));
vi.mock('nsh', () => ({
  platform: { os: 'android' }, host: { params: { androidGlass: true, glassFusion: true } },
  colorScheme: () => state.scheme, lifecycle: () => state.active ? 'active' : 'background',
  reduceMotion: () => false, nativeComponent: () => null, token: (key: string) => key,
  signal: (value: boolean) => Object.assign(() => value, { set: (next: boolean) => { value = next; } }),
  effect: (run: () => void) => { state.update = run; run(); },
}));

test('dark controls own their glass until a press and recover it after separation or interruption', () => {
  const row = createGlassFusion();
  expect(row.enabled()).toBe(false);
  expect(row.fill()).toBeUndefined();
  row.touch.onTouchStartCapture();
  expect(row.enabled()).toBe(true);
  expect(row.fill()?.backgroundColor).toBe('transparent');
  row.touch.onTouchEndCapture();
  expect(row.enabled()).toBe(true);
  expect(row.fill()?.backgroundColor).toBe('transparent');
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
  const idle = row.fill()?.backgroundColor;
  expect(idle).toContain('card');
  row.touch.onTouchStartCapture();
  expect(row.fill()?.backgroundColor).toBe('transparent');
  row.touch.onTouchCancelCapture();
  expect(row.fill()?.backgroundColor).toBe('transparent');
  row.separated();
  expect(row.fill()?.backgroundColor).toBe(idle);
  row.reject(); state.update();
  expect(row.enabled()).toBe(false);
});
