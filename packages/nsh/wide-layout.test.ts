import { describe, expect, it } from 'vitest';
import { resolveWideLayout, wideSheetFrame, wideSidebarWidth, wideSidePaneWidth } from './wide-layout';

describe('resolveWideLayout', () => {
  it('enters the two-pane layout on an unfolded foldable in both orientations', () => {
    expect(resolveWideLayout({ width: 673, height: 841 }, false)).toBe(true);
    expect(resolveWideLayout({ width: 841, height: 673 }, false)).toBe(true);
    expect(resolveWideLayout({ width: 744, height: 1133 }, false)).toBe(true);
  });

  it('keeps phones single-pane, including a large phone in landscape and a folded cover screen', () => {
    expect(resolveWideLayout({ width: 430, height: 932 }, false)).toBe(false);
    expect(resolveWideLayout({ width: 932, height: 430 }, false)).toBe(false);
    expect(resolveWideLayout({ width: 412, height: 915 }, false)).toBe(false);
  });

  it('holds the current mode inside the hysteresis band so resizing near the threshold does not flap', () => {
    expect(resolveWideLayout({ width: 590, height: 800 }, false)).toBe(false);
    expect(resolveWideLayout({ width: 590, height: 800 }, true)).toBe(true);
    expect(resolveWideLayout({ width: 570, height: 800 }, true)).toBe(false);
    expect(resolveWideLayout({ width: 800, height: 570 }, true)).toBe(false);
  });

  it('keeps the previous mode while the window has not been measured yet', () => {
    expect(resolveWideLayout({ width: 0, height: 0 }, true)).toBe(true);
    expect(resolveWideLayout({ width: 0, height: 0 }, false)).toBe(false);
  });
});

describe('wideSidebarWidth', () => {
  it('keeps the left PC-style sidebar the narrowest column across foldables and tablets', () => {
    expect(wideSidebarWidth(673)).toBe(252);
    expect(wideSidebarWidth(744)).toBe(252);
    expect(wideSidebarWidth(834)).toBe(252);
    expect(wideSidebarWidth(852)).toBe(252);
    expect(wideSidebarWidth(1000)).toBe(280);
    expect(wideSidebarWidth(1194)).toBe(296);
    expect(wideSidebarWidth(1366)).toBe(296);
  });
});

describe('wideSheetFrame', () => {
  it('centers a bounded sheet on a wide window', () => {
    expect(wideSheetFrame(900)).toEqual({ width: 600, sideMargin: 150 });
  });

  it('keeps a gutter on each side when the window is only slightly wider than a phone', () => {
    expect(wideSheetFrame(640)).toEqual({ width: 576, sideMargin: 32 });
  });
});

describe('wideSidePaneWidth', () => {
  it('keeps a strict visual hierarchy: main workspace > right side pane > left sidebar (never a 50/50 split)', () => {
    for (const width of [673, 744, 834, 852, 1024, 1194, 1366]) {
      const left = wideSidebarWidth(width);
      const right = wideSidePaneWidth(width);
      const mainWithLeft = width - left - 1;
      const mainWithRight = width - right - 1;
      expect(right).toBeGreaterThan(left);
      expect(mainWithLeft).toBeGreaterThan(left * 1.5);
      expect(mainWithRight).toBeGreaterThan(right * 1.25);
    }
    expect(wideSidePaneWidth(673)).toBe(288);
    expect(wideSidePaneWidth(834)).toBe(309);
    expect(wideSidePaneWidth(852)).toBe(315);
    expect(wideSidePaneWidth(1194)).toBe(420);
    expect(wideSidePaneWidth(1366)).toBe(420);
  });
});
