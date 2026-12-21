import { describe, expect, it } from 'vitest';
import { resolveWideLayout, resolveWideSidebarWidth, resolveWideSidePaneWidth, wideSheetFrame, wideSidebarBounds, wideSidebarLeadingInsets, wideSidebarWidth, wideSidePaneBounds, wideSidePaneWidth } from './wide-layout';

describe('wideSidebarLeadingInsets', () => {
  it('moves only the header beside iPad windowed-app controls instead of the whole column', () => {
    expect(wideSidebarLeadingInsets(62, 'pad')).toEqual({ column: 0, header: 62 });
    expect(wideSidebarLeadingInsets(0, 'pad')).toEqual({ column: 0, header: 0 });
  });

  it('keeps a full-height cutout inset on the whole column elsewhere', () => {
    expect(wideSidebarLeadingInsets(47, 'phone')).toEqual({ column: 47, header: 0 });
    expect(wideSidebarLeadingInsets(24, 'phone')).toEqual({ column: 24, header: 0 });
  });
});

describe('resolveWideLayout', () => {
  it('enters the two-pane layout on unfolded foldables in landscape and full-size iPads in both orientations', () => {
    expect(resolveWideLayout({ width: 841, height: 673 }, false)).toBe(true);
    expect(resolveWideLayout({ width: 960, height: 720 }, false)).toBe(true);
    expect(resolveWideLayout({ width: 1133, height: 744 }, false)).toBe(true);
    expect(resolveWideLayout({ width: 820, height: 1180 }, false)).toBe(true);
    expect(resolveWideLayout({ width: 834, height: 1194 }, false)).toBe(true);
    expect(resolveWideLayout({ width: 1024, height: 1366 }, false)).toBe(true);
  });

  it('returns to the normal single-pane layout on unfolded wide foldables and iPad mini in portrait', () => {
    // Galaxy Z Fold / Duo / iPad mini portrait: stay single-pane on launch and exit wide mode when rotated from landscape.
    for (const size of [
      { width: 673, height: 841 },
      { width: 720, height: 960 },
      { width: 744, height: 1133 },
    ]) {
      expect(resolveWideLayout(size, false)).toBe(false);
      expect(resolveWideLayout(size, true)).toBe(false);
    }
  });

  it('keeps phones single-pane, including a large phone in landscape and a folded cover screen', () => {
    expect(resolveWideLayout({ width: 430, height: 932 }, false)).toBe(false);
    expect(resolveWideLayout({ width: 932, height: 430 }, false)).toBe(false);
    expect(resolveWideLayout({ width: 412, height: 915 }, false)).toBe(false);
  });

  it('holds the current mode inside both landscape and portrait hysteresis bands so resizing near the threshold does not flap', () => {
    // Landscape/square hysteresis band: enter 600, exit 580.
    expect(resolveWideLayout({ width: 800, height: 590 }, false)).toBe(false);
    expect(resolveWideLayout({ width: 800, height: 590 }, true)).toBe(true);
    expect(resolveWideLayout({ width: 800, height: 570 }, true)).toBe(false);
    expect(resolveWideLayout({ width: 590, height: 590 }, false)).toBe(false);
    expect(resolveWideLayout({ width: 590, height: 590 }, true)).toBe(true);
    expect(resolveWideLayout({ width: 570, height: 570 }, true)).toBe(false);

    // Portrait hysteresis band: enter 820, exit 800.
    expect(resolveWideLayout({ width: 810, height: 1100 }, false)).toBe(false);
    expect(resolveWideLayout({ width: 810, height: 1100 }, true)).toBe(true);
    expect(resolveWideLayout({ width: 790, height: 1100 }, true)).toBe(false);
    expect(resolveWideLayout({ width: 820, height: 1100 }, false)).toBe(true);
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

  it('gives expanded GUI and preview sheets an extra-large centered width across foldables and iPads', () => {
    expect(wideSheetFrame(673, 'expanded')).toEqual({ width: 617, sideMargin: 28 });
    expect(wideSheetFrame(834, 'expanded')).toEqual({ width: 778, sideMargin: 28 });
    expect(wideSheetFrame(1194, 'expanded')).toEqual({ width: 1138, sideMargin: 28 });
    expect(wideSheetFrame(1366, 'expanded')).toEqual({ width: 1200, sideMargin: 83 });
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

describe('wide drag-resize bounds', () => {
  it('uses default proportions when no drag override is set and clamps dragged widths to protect the main pane', () => {
    expect(resolveWideSidebarWidth(1194, null)).toBe(wideSidebarWidth(1194));
    expect(resolveWideSidePaneWidth(1194, null)).toBe(wideSidePaneWidth(1194));

    const leftBounds = wideSidebarBounds(1194);
    expect(resolveWideSidebarWidth(1194, 100)).toBe(leftBounds.min);
    expect(resolveWideSidebarWidth(1194, 800)).toBe(leftBounds.max);
    expect(1194 - leftBounds.max).toBeGreaterThanOrEqual(340);

    const rightBounds = wideSidePaneBounds(1194);
    expect(resolveWideSidePaneWidth(1194, 120)).toBe(rightBounds.min);
    expect(resolveWideSidePaneWidth(1194, 900)).toBe(rightBounds.max);
    expect(1194 - rightBounds.max).toBeGreaterThanOrEqual(320);

    // Narrow unfolded foldables still keep a safe minimum detail width.
    expect(673 - wideSidebarBounds(673).max).toBeGreaterThanOrEqual(340);
    expect(673 - wideSidePaneBounds(673).max).toBeGreaterThanOrEqual(320);
  });
});
