import { describe, expect, it, vi } from 'vitest';
import { createStreamingHeightFloor, nextStreamingHeightFloor } from './streaming-height-floor';

vi.mock('nsh', () => ({
  computed: <T>(read: (previous?: T) => T) => {
    let previous: T | undefined;
    return () => (previous = read(previous));
  },
  signal: <T>(value: T) => Object.assign(() => value, { set: (next: T) => { value = next; } }),
  untracked: <T>(read: () => T) => read(),
}));

describe('grouped transcript row height', () => {
  it('restarts without the previous floor even when no layout fires between text parts', () => {
    let streaming = true;
    const floor = createStreamingHeightFloor(() => streaming, () => 'row', () => 'reply');
    floor.measure(1200);
    floor.measure(150);
    expect(floor.minHeight()).toBe(1200);
    streaming = false;
    expect(floor.minHeight()).toBeUndefined();
    streaming = true;
    expect(floor.minHeight()).toBeUndefined();
    floor.measure(150);
    expect(floor.minHeight()).toBe(150);
  });

  it('drops the old floor on a new tail or recycled cell while streaming stays true', () => {
    let key = 'row', tail = 'a';
    const floor = createStreamingHeightFloor(() => true, () => key, () => tail);
    floor.measure(1200);
    for (let i = 0; i < 40; i++) floor.measure(100 + i);
    expect(floor.minHeight()).toBe(1200);
    tail = 'b';
    expect(floor.minHeight()).toBeUndefined();
    floor.measure(150);
    expect(floor.minHeight()).toBe(150);
    key = 'another';
    expect(floor.minHeight()).toBeUndefined();
  });
});

describe('nextStreamingHeightFloor', () => {
  it('only rises while streaming, whatever the intermediate layouts measure', () => {
    let floor = 0;
    for (const measured of [40, 120, 90, 150, 100, 149.6]) floor = nextStreamingHeightFloor(floor, measured, true);
    expect(floor).toBe(150);
  });
  it('ignores unusable measurements', () => {
    expect(nextStreamingHeightFloor(80, 0, true)).toBe(80);
    expect(nextStreamingHeightFloor(80, Number.NaN, true)).toBe(80);
  });
  it('is released once the row settles', () => {
    expect(nextStreamingHeightFloor(150, 90, false)).toBe(0);
  });
});
