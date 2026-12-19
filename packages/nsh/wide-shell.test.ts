import { describe, expect, it } from 'vitest';
import { wideSidebarWidth, wideSidePaneWidth } from './wide-layout';
import {
  detailPaneFallbackSize,
  leftPaneSize,
  protectedSessionIDs,
  selectedSessionKey,
  sessionSelectionKey,
  sidePaneFallbackSize,
  tabBarFrame,
  tabForWideOnlyDetailRoute,
  usesSystemTabBar,
  viewedLocalSessionID,
  WIDE_DIVIDER_WIDTH,
  wideColumnsLayout,
  wideDividerColor,
  type ShellRoute,
} from './wide-shell';

const session = (id: string, remote?: { hubId: string; hostId: string; instanceId: string }): ShellRoute => ({ kind: 'chat', target: { kind: 'session', id, directory: '/repo', ...(remote ? { remote } : {}) } });
const assistant: ShellRoute = { kind: 'chat', target: { kind: 'assistant', id: 'bot', directory: '/bot' } };

describe('pane sizes', () => {
  const window = { width: 900, height: 700 };

  it('keeps the window size for the left pane on phones', () => {
    expect(leftPaneSize(false, window)).toBe(window);
  });

  it('gives the left pane the sidebar width and the full height while wide', () => {
    expect(leftPaneSize(true, window)).toEqual({ width: wideSidebarWidth(900), height: 700 });
  });

  it('seeds the detail pane with what the sidebar and divider leave over', () => {
    expect(detailPaneFallbackSize(window)).toEqual({ width: 900 - wideSidebarWidth(900) - WIDE_DIVIDER_WIDTH, height: 700 });
    expect(detailPaneFallbackSize({ width: 100, height: 50 }).width).toBe(0);
    expect(detailPaneFallbackSize(window, { showLeft: false, showSide: true })).toEqual({ width: 900 - wideSidePaneWidth(900) - WIDE_DIVIDER_WIDTH, height: 700 });
    expect(detailPaneFallbackSize(window, { showLeft: false, showSide: false })).toEqual({ width: 900, height: 700 });
  });

  it('sizes the right side pane fallback from wideSidePaneWidth', () => {
    expect(sidePaneFallbackSize(window)).toEqual({ width: wideSidePaneWidth(900), height: 700 });
  });

  it('derives a hairline soft divider from the active theme foreground', () => {
    expect(WIDE_DIVIDER_WIDTH).toBe(0.5);
    expect(wideDividerColor('#dedede', true)).toBe('color-mix(in srgb, #dedede 6%, transparent)');
    expect(wideDividerColor('#212121', false)).toBe('color-mix(in srgb, #212121 8%, transparent)');
  });
});

describe('wideColumnsLayout', () => {
  it('stays single-column on phones regardless of side/hidden flags', () => {
    expect(wideColumnsLayout(false, { hasDetail: true, hasSide: true, sidebarHidden: true })).toEqual({ showLeft: true, showDetail: false, showSide: false });
  });

  it('always shows the left list when no conversation is open', () => {
    expect(wideColumnsLayout(true, { hasDetail: false, hasSide: false, sidebarHidden: true })).toEqual({ showLeft: true, showDetail: true, showSide: false });
  });

  it('hides the left session list whenever the right side pane is open (sidechat / subagent)', () => {
    expect(wideColumnsLayout(true, { hasDetail: true, hasSide: true, sidebarHidden: false })).toEqual({ showLeft: false, showDetail: true, showSide: true });
  });

  it('restores the left session list when the right side pane closes, unless the user hid it', () => {
    expect(wideColumnsLayout(true, { hasDetail: true, hasSide: false, sidebarHidden: false })).toEqual({ showLeft: true, showDetail: true, showSide: false });
    expect(wideColumnsLayout(true, { hasDetail: true, hasSide: false, sidebarHidden: true })).toEqual({ showLeft: false, showDetail: true, showSide: false });
  });
});

describe('wideDetailTabMapping', () => {
  it('maps non-chat wide detail views back to their phone Home tab on fold', () => {
    expect(tabForWideOnlyDetailRoute({ kind: 'assistant-home' })).toBe(1);
    expect(tabForWideOnlyDetailRoute({ kind: 'scheduled-home' })).toBe(2);
    expect(tabForWideOnlyDetailRoute({ kind: 'usage-insights' })).toBe(4);
    expect(tabForWideOnlyDetailRoute({ kind: 'chat' })).toBeNull();
    expect(tabForWideOnlyDetailRoute(undefined)).toBeNull();
  });
});

describe('tabBarFrame', () => {
  it('spans the whole screen without a width', () => {
    expect(tabBarFrame()).toEqual({ position: 'absolute', left: 0, right: 0, bottom: 0 });
  });

  it('is limited to the left column when given its width', () => {
    expect(tabBarFrame(320)).toEqual({ position: 'absolute', left: 0, bottom: 0, width: 320 });
  });
});

describe('usesSystemTabBar', () => {
  it('keeps the UIKit tab bar on full-width iOS screens', () => {
    expect(usesSystemTabBar('ios')).toBe(true);
  });

  it('uses the floating pill inside the iOS list column, where regular-width UIKit would lay titles inline and truncate them', () => {
    expect(usesSystemTabBar('ios', 375)).toBe(false);
  });

  it('never uses the UIKit tab bar outside iOS', () => {
    expect(usesSystemTabBar('android')).toBe(false);
    expect(usesSystemTabBar('android', 375)).toBe(false);
  });
});

describe('viewed session', () => {
  it('reports the local session the user is looking at', () => {
    expect(viewedLocalSessionID(session('a'))).toBe('a');
  });

  it('ignores remote sessions, assistants and other pages', () => {
    expect(viewedLocalSessionID(session('a', { hubId: 'h', hostId: 'x', instanceId: 'i' }))).toBeNull();
    expect(viewedLocalSessionID(assistant)).toBeNull();
    expect(viewedLocalSessionID({ kind: 'settings' })).toBeNull();
    expect(viewedLocalSessionID(undefined)).toBeNull();
  });
});

describe('protectedSessionIDs', () => {
  it('collects local sessions from every stack that keeps conversations mounted', () => {
    const ids = protectedSessionIDs([{ kind: 'root' }, session('main'), undefined, assistant, session('pane')]);
    expect([...ids].sort()).toEqual(['main', 'pane']);
  });
});

describe('selection keys', () => {
  it('keys local sessions by id and remote sessions by their host and directory', () => {
    expect(sessionSelectionKey({ kind: 'session', id: 'a', directory: '/repo' })).toBe('session:a');
    const remote = { hubId: 'h', hostId: 'x', instanceId: 'i' };
    expect(sessionSelectionKey({ kind: 'session', id: 'a', directory: '/repo', remote })).toBe(JSON.stringify(['h', 'x', 'i', '/repo', 'a']));
    expect(sessionSelectionKey({ kind: 'assistant', id: 'bot', directory: '/bot' })).toBe('assistant:bot');
  });

  it('selects only conversations', () => {
    expect(selectedSessionKey(session('a'))).toBe('session:a');
    expect(selectedSessionKey(assistant)).toBe('assistant:bot');
    expect(selectedSessionKey({ kind: 'new-session' })).toBeNull();
    expect(selectedSessionKey(undefined)).toBeNull();
  });
});
