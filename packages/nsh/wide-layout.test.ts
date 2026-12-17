import { describe, expect, it } from 'vitest';
import { resolveWideLayout, wideSheetFrame, wideSidebarWidth } from './wide-layout';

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
  it('sizes the list column proportionally within its bounds', () => {
    expect(wideSidebarWidth(673)).toBe(320);
    expect(wideSidebarWidth(900)).toBe(396);
    expect(wideSidebarWidth(1366)).toBe(400);
  });
  it('gives an unfolded foldable a phone-wide list so the tab header title is not truncated', () => {
    // Pixel 9 Pro Fold inner display: 2076 px at 390 dpi ≈ 852 pt. The header title plus three actions needs ~375 pt.
    expect(wideSidebarWidth(852)).toBeGreaterThanOrEqual(375);
    expect(852 - wideSidebarWidth(852)).toBeGreaterThanOrEqual(440);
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
