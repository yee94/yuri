import { expect, test } from 'vitest';
import { androidChatHeaderLayout, chatHeaderLayout } from './chat-header-layout';
import { detailBackVisible, detailColumnInset, detailEdgeInsets, detailHeaderHeight } from './detail-chat-column';

test('a pane narrower than the column cap keeps the full width', () => {
  expect(detailColumnInset(540, false)).toBe(0);
  expect(detailColumnInset(800, false)).toBe(0);
  expect(detailColumnInset(0, false)).toBe(0);
  expect(detailColumnInset(Number.NaN, false)).toBe(0);
});

test('a wide pane centers the 800 session column and the narrower assistant column', () => {
  expect(detailColumnInset(986, false)).toBe(93);
  expect(detailColumnInset(986, true)).toBe(129);
  expect(detailColumnInset(1700, false)).toBe(370);
});

test('the pane back button only shows for stacked sub-agent conversations', () => {
  expect(detailBackVisible(0)).toBe(false);
  expect(detailBackVisible(1)).toBe(false);
  expect(detailBackVisible(2)).toBe(true);
});

test('the detail pane leaves the left safe area to the sidebar', () => {
  expect(detailEdgeInsets({ left: 44, right: 12 }, true)).toEqual({ left: 0, right: 12 });
  expect(detailEdgeInsets({ left: 44, right: 12 }, false)).toEqual({ left: 44, right: 12 });
  // When the left sidebar closes and the right side pane opens, the main pane touches the left edge and leaves the right edge to the side pane.
  expect(detailEdgeInsets({ left: 44, right: 12 }, true, { hasLeftNeighbor: false, hasRightNeighbor: true })).toEqual({ left: 44, right: 0 });
  expect(detailEdgeInsets({ left: 44, right: 12 }, true, { hasLeftNeighbor: false, hasRightNeighbor: false })).toEqual({ left: 44, right: 12 });
  expect(detailEdgeInsets({ left: 44, right: 12 }, true, { hasLeftNeighbor: true, hasRightNeighbor: false })).toEqual({ left: 0, right: 12 });
});

test('the page-drawn header height matches the system header it replaces', () => {
  expect(detailHeaderHeight('ios', 47)).toBeCloseTo(47 + chatHeaderLayout.top + chatHeaderLayout.contentHeight, 5);
  expect(detailHeaderHeight('android', 30)).toBeCloseTo(30 + androidChatHeaderLayout.contentHeight, 5);
});
