import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  canTriggerDesktopSidebarEnterRename,
  collectDesktopSidebarNavigableSessions,
  isRowFullyVisibleInViewport,
  type DesktopSidebarEnterRenameGuardInput,
  resolveDesktopAdjacentSession,
  resolveDesktopSidebarFocusPlan,
  resolveDesktopSidebarSessionReorderTarget,
  resolveRemoteSidebarFocusPlan,
  resolveSidebarEdgeMargin,
  resolveSidebarRowEdgeScroll,
  scrollDesktopSidebarListRowIntoView,
  scrollDesktopSidebarScrollRowIntoView,
  SIDEBAR_FOCUS_EDGE_MARGIN_PX,
} from './desktop-sidebar-focus';
import { PINNED_SESSION_ORDER_SCOPE, TASK_SESSION_ORDER_SCOPE } from './session-order';

const root = path.dirname(fileURLToPath(import.meta.url));

describe('isRowFullyVisibleInViewport & resolveSidebarRowEdgeScroll', () => {
  it('checks viewport containment rules and clamps edge margin for compact viewports', () => {
    const viewport = { top: 100, height: 300 };
    expect(isRowFullyVisibleInViewport(viewport, { top: 100, height: 30 })).toBe(true);
    expect(isRowFullyVisibleInViewport(viewport, { top: 240, height: 30 })).toBe(true);
    expect(isRowFullyVisibleInViewport(viewport, { top: 370, height: 30 })).toBe(true);
    // Clipped top / bottom or completely outside
    expect(isRowFullyVisibleInViewport(viewport, { top: 90, height: 30 })).toBe(false);
    expect(isRowFullyVisibleInViewport(viewport, { top: 380, height: 30 })).toBe(false);
    expect(isRowFullyVisibleInViewport(viewport, { top: 20, height: 30 })).toBe(false);
    expect(isRowFullyVisibleInViewport(viewport, { top: 450, height: 30 })).toBe(false);
    expect(isRowFullyVisibleInViewport({ top: 100, height: 0 }, { top: 100, height: 30 })).toBe(false);

    // Edge margin clamping prevents top/bottom threshold overlap in small viewports
    expect(resolveSidebarEdgeMargin(300, 32)).toBe(SIDEBAR_FOCUS_EDGE_MARGIN_PX);
    expect(resolveSidebarEdgeMargin(60, 30)).toBe(15);
    expect(resolveSidebarEdgeMargin(30, 30)).toBe(0);
    expect(resolveSidebarEdgeMargin(20, 32)).toBe(0);
  });

  it('leaves interior rows untouched and nudges only rows approaching or crossing an edge', () => {
    const viewport = { top: 100, height: 300 }; // [100, 400], safe interior [124, 376]
    // Comfortably inside viewport -> no scroll
    expect(resolveSidebarRowEdgeScroll(viewport, { top: 124, height: 32 })).toBeNull();
    expect(resolveSidebarRowEdgeScroll(viewport, { top: 220, height: 32 })).toBeNull();
    expect(resolveSidebarRowEdgeScroll(viewport, { top: 344, height: 32 })).toBeNull();

    // Near top edge (within 24px margin) or clipped top -> nudge minimally to top edge + margin
    expect(resolveSidebarRowEdgeScroll(viewport, { top: 110, height: 32 })).toEqual({
      edge: 'top',
      viewPosition: 0,
      viewOffset: SIDEBAR_FOCUS_EDGE_MARGIN_PX,
      delta: -14,
    });
    expect(resolveSidebarRowEdgeScroll(viewport, { top: 90, height: 32 })).toEqual({
      edge: 'top',
      viewPosition: 0,
      viewOffset: SIDEBAR_FOCUS_EDGE_MARGIN_PX,
      delta: -34,
    });

    // Near bottom edge (within 24px margin) or clipped bottom -> nudge minimally to bottom edge - margin
    expect(resolveSidebarRowEdgeScroll(viewport, { top: 360, height: 32 })).toEqual({
      edge: 'bottom',
      viewPosition: 1,
      viewOffset: -SIDEBAR_FOCUS_EDGE_MARGIN_PX,
      delta: 16,
    });
    expect(resolveSidebarRowEdgeScroll(viewport, { top: 385, height: 32 })).toEqual({
      edge: 'bottom',
      viewPosition: 1,
      viewOffset: -SIDEBAR_FOCUS_EDGE_MARGIN_PX,
      delta: 41,
    });
  });
});

describe('resolveDesktopSidebarFocusPlan', () => {
  const projectGroups = [
    {
      project: { id: 'p1' },
      allSessions: Array.from({ length: 8 }, (_, idx) => ({ id: `s${idx + 1}` })),
    },
    {
      project: { id: 'p2' },
      allSessions: [{ id: 's_other' }],
    },
  ];

  it('targets the live non-exiting row index in Projects view', () => {
    const plan = resolveDesktopSidebarFocusPlan({
      view: 'projects',
      activeSessionId: 's2',
      draftProjectId: null,
      allowAncestorExpand: true,
      entries: [
        { key: 'proj:p1' },
        { key: 'ses:s1', exiting: true },
        { key: 'ses:s2' },
      ],
      settledShelfOpen: false,
      settledEntries: [],
      projectGroups,
      collapsedProjects: new Set(),
      projectVisibleLimits: {},
    });
    expect(plan).toEqual({ kind: 'scroll-main', key: 'ses:s2', index: 2 });
  });

  it('requests a one-shot ancestor expand when the focused session belongs to a collapsed project', () => {
    const plan = resolveDesktopSidebarFocusPlan({
      view: 'projects',
      activeSessionId: 's2',
      draftProjectId: null,
      allowAncestorExpand: true,
      entries: [{ key: 'proj:p1' }, { key: 'proj:p2' }],
      settledShelfOpen: false,
      settledEntries: [],
      projectGroups,
      collapsedProjects: new Set(['p1']),
      projectVisibleLimits: {},
    });
    expect(plan).toEqual({ kind: 'expand-project', projectId: 'p1', requiredVisibleCount: 5 });

    // Respects subsequent manual collapse once ancestor expand was already consumed
    const blocked = resolveDesktopSidebarFocusPlan({
      view: 'projects',
      activeSessionId: 's2',
      draftProjectId: null,
      allowAncestorExpand: false,
      entries: [{ key: 'proj:p1' }, { key: 'proj:p2' }],
      settledShelfOpen: false,
      settledEntries: [],
      projectGroups,
      collapsedProjects: new Set(['p1']),
      projectVisibleLimits: {},
    });
    expect(blocked).toEqual({ kind: 'none' });
  });

  it('raises the project visible limit past the default 5-row boundary when focusing an older session', () => {
    const plan = resolveDesktopSidebarFocusPlan({
      view: 'projects',
      activeSessionId: 's7',
      draftProjectId: null,
      allowAncestorExpand: true,
      entries: [
        { key: 'proj:p1' },
        { key: 'ses:s1' },
        { key: 'ses:s2' },
        { key: 'ses:s3' },
        { key: 'ses:s4' },
        { key: 'ses:s5' },
        { key: 'more:p1' },
      ],
      settledShelfOpen: false,
      settledEntries: [],
      projectGroups,
      collapsedProjects: new Set(),
      projectVisibleLimits: {},
    });
    expect(plan).toEqual({ kind: 'expand-project', projectId: 'p1', requiredVisibleCount: 7 });
  });

  it('prefers the top pinned row by default without expanding collapsed projects, and honors explicit project scope', () => {
    // Default / shortcut navigation (e.g. Mod+1..9, Mod+Up/Down) without preferredScope targets the pinned row
    // even when the session also exists in an expanded or collapsed project below.
    const defaultPinnedOverExpandedProject = resolveDesktopSidebarFocusPlan({
      view: 'projects',
      activeSessionId: 's1',
      draftProjectId: null,
      allowAncestorExpand: true,
      entries: [{ key: 'hdr:pinned' }, { key: 'pin:s1' }, { key: 'proj:p1' }, { key: 'ses:s1' }],
      settledShelfOpen: false,
      settledEntries: [],
      projectGroups,
      collapsedProjects: new Set(),
      projectVisibleLimits: {},
    });
    expect(defaultPinnedOverExpandedProject).toEqual({ kind: 'scroll-main', key: 'pin:s1', index: 1 });

    const defaultPinnedOverCollapsedProject = resolveDesktopSidebarFocusPlan({
      view: 'projects',
      activeSessionId: 's1',
      draftProjectId: null,
      allowAncestorExpand: true,
      entries: [{ key: 'hdr:pinned' }, { key: 'pin:s1' }, { key: 'proj:p1' }],
      settledShelfOpen: false,
      settledEntries: [],
      projectGroups,
      collapsedProjects: new Set(['p1']),
      projectVisibleLimits: {},
    });
    expect(defaultPinnedOverCollapsedProject).toEqual({ kind: 'scroll-main', key: 'pin:s1', index: 1 });

    const pinnedExplicit = resolveDesktopSidebarFocusPlan({
      view: 'projects',
      activeSessionId: 's1',
      draftProjectId: null,
      preferredScope: 'pinned',
      allowAncestorExpand: true,
      entries: [{ key: 'hdr:pinned' }, { key: 'pin:s1' }, { key: 'proj:p1' }],
      settledShelfOpen: false,
      settledEntries: [],
      projectGroups,
      collapsedProjects: new Set(['p1']),
      projectVisibleLimits: {},
    });
    expect(pinnedExplicit).toEqual({ kind: 'scroll-main', key: 'pin:s1', index: 1 });

    // Explicit click on the project tree copy stays anchored to the project row instead of jumping to pinned.
    const projectExplicit = resolveDesktopSidebarFocusPlan({
      view: 'projects',
      activeSessionId: 's1',
      draftProjectId: null,
      preferredScope: 'project',
      allowAncestorExpand: true,
      entries: [{ key: 'hdr:pinned' }, { key: 'pin:s1' }, { key: 'proj:p1' }, { key: 'ses:s1' }],
      settledShelfOpen: false,
      settledEntries: [],
      projectGroups,
      collapsedProjects: new Set(),
      projectVisibleLimits: {},
    });
    expect(projectExplicit).toEqual({ kind: 'scroll-main', key: 'ses:s1', index: 3 });

    const pinnedFallback = resolveDesktopSidebarFocusPlan({
      view: 'projects',
      activeSessionId: 's_orphan',
      draftProjectId: null,
      preferredScope: 'project',
      allowAncestorExpand: true,
      entries: [{ key: 'hdr:pinned' }, { key: 'pin:s_orphan' }, { key: 'proj:p1' }],
      settledShelfOpen: false,
      settledEntries: [],
      projectGroups,
      collapsedProjects: new Set(),
      projectVisibleLimits: {},
    });
    expect(pinnedFallback).toEqual({ kind: 'scroll-main', key: 'pin:s_orphan', index: 1 });
  });

  it('resolves Tasks view rows (active task, pinned task, or open settled shelf) without opening a closed settled shelf', () => {
    expect(
      resolveDesktopSidebarFocusPlan({
        view: 'tasks',
        activeSessionId: 's2',
        draftProjectId: null,
        allowAncestorExpand: true,
        entries: [{ key: 'pin:s1' }, { key: 'task:s2' }],
        settledShelfOpen: false,
        settledEntries: [],
        projectGroups,
        collapsedProjects: new Set(),
        projectVisibleLimits: {},
      }),
    ).toEqual({ kind: 'scroll-main', key: 'task:s2', index: 1 });

    expect(
      resolveDesktopSidebarFocusPlan({
        view: 'tasks',
        activeSessionId: 's1',
        draftProjectId: null,
        allowAncestorExpand: true,
        entries: [{ key: 'pin:s1' }, { key: 'task:s2' }],
        settledShelfOpen: false,
        settledEntries: [],
        projectGroups,
        collapsedProjects: new Set(),
        projectVisibleLimits: {},
      }),
    ).toEqual({ kind: 'scroll-main', key: 'pin:s1', index: 0 });

    // Closed settled shelf stays closed
    expect(
      resolveDesktopSidebarFocusPlan({
        view: 'tasks',
        activeSessionId: 's_done',
        draftProjectId: null,
        allowAncestorExpand: true,
        entries: [{ key: 'task:s2' }],
        settledShelfOpen: false,
        settledEntries: [{ key: 'settled:s_done' }],
        projectGroups,
        collapsedProjects: new Set(),
        projectVisibleLimits: {},
      }),
    ).toEqual({ kind: 'none' });

    // Already-open settled shelf scrolls its own list
    expect(
      resolveDesktopSidebarFocusPlan({
        view: 'tasks',
        activeSessionId: 's_done',
        draftProjectId: null,
        allowAncestorExpand: true,
        entries: [{ key: 'task:s2' }],
        settledShelfOpen: true,
        settledEntries: [{ key: 'settled:s_other' }, { key: 'settled:s_done' }],
        projectGroups,
        collapsedProjects: new Set(),
        projectVisibleLimits: {},
      }),
    ).toEqual({ kind: 'scroll-settled', key: 'settled:s_done', index: 1 });
  });

  it('reveals a draft project header in Projects view without expanding it, and ignores it in Tasks view', () => {
    expect(
      resolveDesktopSidebarFocusPlan({
        view: 'projects',
        activeSessionId: null,
        draftProjectId: 'p2',
        allowAncestorExpand: true,
        entries: [{ key: 'proj:p1' }, { key: 'proj:p2' }],
        settledShelfOpen: false,
        settledEntries: [],
        projectGroups,
        collapsedProjects: new Set(['p2']),
        projectVisibleLimits: {},
      }),
    ).toEqual({ kind: 'scroll-main', key: 'proj:p2', index: 1 });

    expect(
      resolveDesktopSidebarFocusPlan({
        view: 'tasks',
        activeSessionId: null,
        draftProjectId: 'p2',
        allowAncestorExpand: true,
        entries: [{ key: 'task:s1' }],
        settledShelfOpen: false,
        settledEntries: [],
        projectGroups,
        collapsedProjects: new Set(['p2']),
        projectVisibleLimits: {},
      }),
    ).toEqual({ kind: 'none' });
  });
});

describe('resolveRemoteSidebarFocusPlan', () => {
  it('reveals collapsed remote section/project and raises visible limit before scrolling', () => {
    expect(
      resolveRemoteSidebarFocusPlan({
        view: 'projects',
        sectionOpen: false,
        allowAncestorExpand: true,
        activeSessionKey: 'remote-ses:rp1:/repo\0rs6',
        activeProjectKey: 'rp1',
        sessionIndexInProject: 5,
        projectCollapsed: true,
        currentVisibleLimit: 5,
        hasTaskRow: false,
      }),
    ).toEqual({
      kind: 'reveal-ancestors',
      openSection: true,
      expandProjectKey: 'rp1',
      requiredVisibleCount: 6,
    });

    expect(
      resolveRemoteSidebarFocusPlan({
        view: 'projects',
        sectionOpen: true,
        allowAncestorExpand: true,
        activeSessionKey: 'remote-ses:rp1:/repo\0rs6',
        activeProjectKey: 'rp1',
        sessionIndexInProject: 5,
        projectCollapsed: false,
        currentVisibleLimit: 6,
        hasTaskRow: false,
      }),
    ).toEqual({ kind: 'scroll', rowKey: 'remote-ses:rp1:/repo\0rs6' });
  });

  it('reveals remote tasks when section is collapsed and scrolls when open', () => {
    expect(
      resolveRemoteSidebarFocusPlan({
        view: 'tasks',
        sectionOpen: false,
        allowAncestorExpand: true,
        activeSessionKey: 'remote-task:h1:rs1',
        activeProjectKey: null,
        sessionIndexInProject: -1,
        projectCollapsed: false,
        currentVisibleLimit: 5,
        hasTaskRow: true,
      }),
    ).toEqual({
      kind: 'reveal-ancestors',
      openSection: true,
      expandProjectKey: null,
      requiredVisibleCount: null,
    });

    expect(
      resolveRemoteSidebarFocusPlan({
        view: 'tasks',
        sectionOpen: true,
        allowAncestorExpand: false,
        activeSessionKey: 'remote-task:h1:rs1',
        activeProjectKey: null,
        sessionIndexInProject: -1,
        projectCollapsed: false,
        currentVisibleLimit: 5,
        hasTaskRow: true,
      }),
    ).toEqual({ kind: 'scroll', rowKey: 'remote-task:h1:rs1' });
  });
});

describe('scrollDesktopSidebarListRowIntoView', () => {
  const box = (y: number, height: number) => ({
    bounds: { origin: { x: 0, y: 0 }, size: { width: 240, height } },
    pagePosition: { x: 0, y },
  });

  it('preserves scroll position when the focused row is comfortably inside the viewport', async () => {
    const scrollToIndex = vi.fn();
    const moved = await scrollDesktopSidebarListRowIntoView({
      list: { measure: vi.fn().mockResolvedValue(box(100, 300)), scrollToIndex },
      key: 'ses:s2',
      getRowNode: () => ({ measure: vi.fn().mockResolvedValue(box(180, 32)) }),
      resolveIndex: () => 2,
      animated: true,
      isCurrent: () => true,
    });

    expect(moved).toBe(false);
    expect(scrollToIndex).not.toHaveBeenCalled();
  });

  it('skips redundant top-edge scroll when list is already at the very top and row is unclipped', async () => {
    const scrollToIndex = vi.fn();
    const moved = await scrollDesktopSidebarListRowIntoView({
      list: { measure: vi.fn().mockResolvedValue(box(100, 300)), scrollToIndex },
      key: 'task:s1',
      getRowNode: () => ({ measure: vi.fn().mockResolvedValue(box(100, 56)) }),
      resolveIndex: () => 0,
      getScrollOffset: () => 0,
      animated: true,
      isCurrent: () => true,
    });

    expect(moved).toBe(false);
    expect(scrollToIndex).not.toHaveBeenCalled();
  });

  it('nudges near-edge or clipped rows minimally to the nearer edge instead of jumping to center', async () => {
    const scrollToIndex = vi.fn();
    // Near/clipped bottom edge -> align to bottom edge with breathing margin (viewPosition: 1, viewOffset: -24)
    const movedBottom = await scrollDesktopSidebarListRowIntoView({
      list: { measure: vi.fn().mockResolvedValue(box(100, 300)), scrollToIndex },
      key: 'ses:s8',
      getRowNode: () => ({ measure: vi.fn().mockResolvedValue(box(385, 32)) }),
      resolveIndex: () => 8,
      getScrollOffset: () => 120,
      animated: true,
      isCurrent: () => true,
    });

    expect(movedBottom).toBe(true);
    expect(scrollToIndex).toHaveBeenCalledExactlyOnceWith({
      index: 8,
      viewPosition: 1,
      viewOffset: -SIDEBAR_FOCUS_EDGE_MARGIN_PX,
      animated: true,
    });

    scrollToIndex.mockClear();
    // Near top edge (while scrolled down) -> align to top edge with breathing margin (viewPosition: 0, viewOffset: +24)
    const movedTop = await scrollDesktopSidebarListRowIntoView({
      list: { measure: vi.fn().mockResolvedValue(box(100, 300)), scrollToIndex },
      key: 'ses:s3',
      getRowNode: () => ({ measure: vi.fn().mockResolvedValue(box(106, 32)) }),
      resolveIndex: () => 3,
      getScrollOffset: () => 120,
      animated: true,
      isCurrent: () => true,
    });

    expect(movedTop).toBe(true);
    expect(scrollToIndex).toHaveBeenCalledExactlyOnceWith({
      index: 3,
      viewPosition: 0,
      viewOffset: SIDEBAR_FOCUS_EDGE_MARGIN_PX,
      animated: true,
    });

    scrollToIndex.mockClear();
    // Unmounted virtualized row below current scroll anchor -> reveal at bottom edge
    const movedVirtualBelow = await scrollDesktopSidebarListRowIntoView({
      list: {
        measure: vi.fn().mockResolvedValue(box(100, 300)),
        measureScrollPosition: vi.fn().mockResolvedValue({ index: 5, offset: 0 }),
        scrollToIndex,
      },
      key: 'ses:s40',
      getRowNode: () => null,
      resolveIndex: () => 40,
      animated: false,
      isCurrent: () => true,
    });
    expect(movedVirtualBelow).toBe(true);
    expect(scrollToIndex).toHaveBeenCalledExactlyOnceWith({
      index: 40,
      viewPosition: 1,
      viewOffset: -SIDEBAR_FOCUS_EDGE_MARGIN_PX,
      animated: false,
    });

    scrollToIndex.mockClear();
    // Unmounted virtualized row above current scroll anchor -> reveal at top edge
    const movedVirtualAbove = await scrollDesktopSidebarListRowIntoView({
      list: {
        measure: vi.fn().mockResolvedValue(box(100, 300)),
        measureScrollPosition: vi.fn().mockResolvedValue({ index: 20, offset: 0 }),
        scrollToIndex,
      },
      key: 'ses:s2',
      getRowNode: () => null,
      resolveIndex: () => 2,
      animated: true,
      isCurrent: () => true,
    });
    expect(movedVirtualAbove).toBe(true);
    expect(scrollToIndex).toHaveBeenCalledExactlyOnceWith({
      index: 2,
      viewPosition: 0,
      viewOffset: SIDEBAR_FOCUS_EDGE_MARGIN_PX,
      animated: true,
    });
  });

  it('aborts cleanly if superseded during async layout measurement', async () => {
    let current = true;
    const scrollToIndex = vi.fn();
    const moved = await scrollDesktopSidebarListRowIntoView({
      list: {
        measure: vi.fn().mockImplementation(async () => {
          current = false;
          return box(100, 300);
        }),
        scrollToIndex,
      },
      key: 'ses:s10',
      getRowNode: () => null,
      resolveIndex: () => 10,
      animated: true,
      isCurrent: () => current,
    });

    expect(moved).toBe(false);
    expect(scrollToIndex).not.toHaveBeenCalled();
  });
});

describe('scrollDesktopSidebarScrollRowIntoView', () => {
  const box = (y: number, height: number) => ({
    bounds: { origin: { x: 0, y: 0 }, size: { width: 240, height } },
    pagePosition: { x: 0, y },
  });

  it('preserves scroll offset for interior rows and nudges near-edge/clipped rows minimally', async () => {
    const scrollTo = vi.fn();
    const visible = await scrollDesktopSidebarScrollRowIntoView({
      scroll: { measure: vi.fn().mockResolvedValue(box(100, 300)), scrollTo },
      row: { measure: vi.fn().mockResolvedValue(box(200, 30)) },
      getScrollOffset: () => 50,
      getScrollMax: () => 700,
      animated: true,
      isCurrent: () => true,
    });
    expect(visible).toBe(false);
    expect(scrollTo).not.toHaveBeenCalled();

    // Below bottom edge: viewport [100, 400], bottomThreshold = 376, rowBottom = 480 => delta +104 => 200 + 104 = 304
    const clippedBottom = await scrollDesktopSidebarScrollRowIntoView({
      scroll: { measure: vi.fn().mockResolvedValue(box(100, 300)), scrollTo },
      row: { measure: vi.fn().mockResolvedValue(box(450, 30)) },
      getScrollOffset: () => 200,
      getScrollMax: () => 700,
      animated: true,
      isCurrent: () => true,
    });
    expect(clippedBottom).toBe(true);
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ y: 304, animated: true });

    scrollTo.mockClear();
    // Near top edge: viewport [100, 400], topThreshold = 124, rowTop = 108 => delta -16 => 200 - 16 = 184
    const nearTop = await scrollDesktopSidebarScrollRowIntoView({
      scroll: { measure: vi.fn().mockResolvedValue(box(100, 300)), scrollTo },
      row: { measure: vi.fn().mockResolvedValue(box(108, 30)) },
      getScrollOffset: () => 200,
      getScrollMax: () => 700,
      animated: true,
      isCurrent: () => true,
    });
    expect(nearTop).toBe(true);
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ y: 184, animated: true });
  });
});

describe('desktop sidebar focus wiring alignment', () => {
  it('opens the sidebar when toggling sidebar view via Mod+E and bumps focus revision on session/project navigation', () => {
    const appSource = readFileSync(path.join(root, 'desktop-application.tsx'), 'utf8');
    const stateSource = readFileSync(path.join(root, 'desktop-state.ts'), 'utf8');
    const sidebarSource = readFileSync(path.join(root, 'desktop-sidebar.tsx'), 'utf8');
    const remoteSource = readFileSync(path.join(root, 'desktop-sidebar-remote.tsx'), 'utf8');

    const toggleIdx = appSource.indexOf("bindConnected('toggle_sidebar_view'");
    expect(toggleIdx).toBeGreaterThan(-1);
    const toggleBlock = appSource.slice(toggleIdx, toggleIdx + 300);
    expect(toggleBlock).toContain('sidebarOpen: true');
    expect(toggleBlock).toContain("sidebarView: untracked(desktopState.sidebarView) === 'projects' ? 'tasks' : 'projects'");

    expect(stateSource).toContain('sidebarFocusRevision: ++sidebarFocusSeq');
    expect(stateSource).toContain('patch.sidebarFocusProjectId = project.id');

    expect(sidebarSource).toContain("from './desktop-sidebar-focus'");
    expect(sidebarSource).toContain('resolveDesktopSidebarFocusPlan(');
    expect(sidebarSource).toContain('scrollDesktopSidebarListRowIntoView(');
    expect(sidebarSource).toContain('pendingFocusScope = { sessionId: session.id, scope: clickedScope }');
    expect(sidebarSource).toContain('pendingFocusScope = { sessionId: item.orderId, scope: clickedScope }');
    expect(sidebarSource).toContain('if (chat?.kind === \'session\' && chat.remote)');
    expect(sidebarSource).toContain('remoteSidebar.bumpVisibleLimit(pid, idx + 1)');
  });

  it('wires Mod+Shift+Up/Down session reorder across app shortcuts, local sidebar, remote sidebar, and help dialog', () => {
    const appSource = readFileSync(path.join(root, 'desktop-application.tsx'), 'utf8');
    const sidebarSource = readFileSync(path.join(root, 'desktop-sidebar.tsx'), 'utf8');
    const remoteSource = readFileSync(path.join(root, 'desktop-sidebar-remote.tsx'), 'utf8');
    const paletteSource = readFileSync(path.join(root, 'desktop-command-palette.tsx'), 'utf8');

    expect(appSource).toContain("['move_session_up', 'move-session-up']");
    expect(appSource).toContain("['move_session_down', 'move-session-down']");
    expect(appSource).toContain('canMoveFocusedSession');
    expect(appSource).toContain("{ when: 'always', overFocused: true, repeat: true }");
    expect(appSource).toContain("{ when: 'always', overFocused: true, repeat: true, scope: 'window' }");
    expect(appSource).toContain('readDesktopNavigableSessions(props.windowId)');
    expect(appSource).toContain('resolveDesktopAdjacentSession(sessions, activeKey, delta, desktopSessionSlotKey)');

    expect(sidebarSource).toContain('collectDesktopSidebarNavigableSessions<DesktopNavigableSession>(');
    expect(sidebarSource).toContain('keyOf: desktopSessionSlotKey');
    expect(sidebarSource).toContain('registerDesktopNavigableSessions(desktopWindow.windowId');
    expect(sidebarSource).toContain('pendingSessionOrderWrites === 0 && seqAtStart === sessionOrderWriteSeq');
    expect(sidebarSource).toContain('resolveDesktopSidebarSessionReorderTarget(');
    expect(sidebarSource).toContain("cmd !== 'move-session-up' && cmd !== 'move-session-down'");
    expect(sidebarSource).toContain('resolveAdjacentSessionReorder(');
    expect(sidebarSource).toContain('remoteSidebar.commitProjectSessionOrder(');

    expect(remoteSource).toContain('if (!op.current() || mySeq !== remoteOrderWriteSeq) return;');

    expect(paletteSource).toContain("actionCombos('move_session_up')");
    expect(paletteSource).toContain("actionCombos('move_session_down')");
  });

  it('coalesces rapid Cmd+Up/Down navigation and debounces rapid Cmd+Shift+Up/Down reorders with modifier-release flush', () => {
    const appSource = readFileSync(path.join(root, 'desktop-application.tsx'), 'utf8');
    const sidebarSource = readFileSync(path.join(root, 'desktop-sidebar.tsx'), 'utf8');
    const stateSource = readFileSync(path.join(root, 'desktop-state.ts'), 'utf8');

    expect(stateSource).toContain('navPreviewChat: null as ChatTarget | null');
    expect(stateSource).toContain('export function desktopSetNavPreviewChat(');
    expect(appSource).toContain('desktopSetNavPreviewChat(target)');
    expect(appSource).toContain('subscribeDesktopPrimaryModifier(');
    expect(appSource).toContain('flushPendingSessionStep');

    expect(sidebarSource).toContain('desktopState.navPreviewChat() ?? desktopState.activeChat()');
    expect(sidebarSource).toContain('KEYBOARD_SESSION_ORDER_DEBOUNCE_MS');
    expect(sidebarSource).toContain('if (isRapid) sidebarListMotion.suppressNext();');
    expect(sidebarSource).toContain('flushPendingSessionOrderWrites');
  });
});

describe('collectDesktopSidebarNavigableSessions & resolveDesktopAdjacentSession', () => {
  it('collects all logically visible sessions past the 9-slot shortcut cap in visual order with deduplication', () => {
    const sessions = Array.from({ length: 15 }, (_, idx) => ({ id: `ses-${idx + 1}` }));
    const items = [
      { kind: 'section-header' },
      { kind: 'project-session', session: sessions[0] },
      { kind: 'project-session', session: sessions[1] },
      { kind: 'project-header' },
      // Duplicate of pinned ses-1 should not appear twice
      { kind: 'project-session', session: sessions[0] },
      ...sessions.slice(2).map(session => ({ kind: 'project-session', session })),
      { kind: 'show-more' },
    ];

    const collected = collectDesktopSidebarNavigableSessions({
      items,
      view: 'projects',
      settledShelfOpen: true,
      settledSessions: [{ id: 'settled-ignored-in-projects' }],
    });

    expect(collected.map(s => s.id)).toEqual(sessions.map(s => s.id));
    expect(collected).toHaveLength(15);
  });

  it('appends open settled task sessions beyond the 9th row in tasks view and omits them when closed', () => {
    const active = Array.from({ length: 10 }, (_, idx) => ({ id: `task-${idx + 1}` }));
    const settled = [{ id: 'settled-1' }, { id: 'settled-2' }];
    const items = active.map(session => ({ kind: 'task-card', session }));

    expect(
      collectDesktopSidebarNavigableSessions({
        items,
        view: 'tasks',
        settledShelfOpen: false,
        settledSessions: settled,
      }).map(s => s.id),
    ).toEqual(active.map(s => s.id));

    expect(
      collectDesktopSidebarNavigableSessions({
        items,
        view: 'tasks',
        settledShelfOpen: true,
        settledSessions: settled,
      }).map(s => s.id),
    ).toEqual([...active, ...settled].map(s => s.id));
  });

  it('steps past the 9th and 10th sessions without wrapping early and wraps only at true list bounds', () => {
    const sessions = Array.from({ length: 14 }, (_, idx) => ({ id: `ses-${idx + 1}` }));

    // Stepping down from 9th lands on 10th (never wraps back to 1st)
    expect(resolveDesktopAdjacentSession(sessions, 'ses-9', 1)?.id).toBe('ses-10');
    expect(resolveDesktopAdjacentSession(sessions, 'ses-10', 1)?.id).toBe('ses-11');
    expect(resolveDesktopAdjacentSession(sessions, 'ses-10', -1)?.id).toBe('ses-9');
    expect(resolveDesktopAdjacentSession(sessions, 'ses-13', 1)?.id).toBe('ses-14');

    // Wraps only at true list boundaries
    expect(resolveDesktopAdjacentSession(sessions, 'ses-14', 1)?.id).toBe('ses-1');
    expect(resolveDesktopAdjacentSession(sessions, 'ses-1', -1)?.id).toBe('ses-14');

    // Unknown or missing active session starts from head (+1) or tail (-1)
    expect(resolveDesktopAdjacentSession(sessions, null, 1)?.id).toBe('ses-1');
    expect(resolveDesktopAdjacentSession(sessions, null, -1)?.id).toBe('ses-14');
    expect(resolveDesktopAdjacentSession(sessions, 'unlisted', 1)?.id).toBe('ses-1');
    expect(resolveDesktopAdjacentSession([], 'ses-1', 1)).toBeNull();
  });

  it('collects and steps across mixed local and remote sessions using custom slot keys without colliding on raw id', () => {
    type NavItem = { id: string; key: string; host?: string };
    const localA: NavItem = { id: 'ses-1', key: 'ses-1' };
    const remoteA: NavItem = { id: 'ses-1', key: 'remote:hub:h1:inst1:/srv/a:ses-1', host: 'h1' };
    const remoteB: NavItem = { id: 'ses-2', key: 'remote:hub:h1:inst1:/srv/a:ses-2', host: 'h1' };
    const localB: NavItem = { id: 'ses-2', key: 'ses-2' };
    const keyOf = (item: NavItem) => item.key;

    const collected = collectDesktopSidebarNavigableSessions({
      items: [
        { kind: 'task-card', session: localA },
        { kind: 'task-card', session: remoteA },
        // Duplicate of remoteA should dedupe by keyOf, NOT suppress localA
        { kind: 'task-card', session: remoteA },
        { kind: 'task-card', session: remoteB },
        { kind: 'task-card', session: localB },
      ],
      view: 'tasks',
      settledShelfOpen: false,
      settledSessions: [],
      keyOf,
    });

    expect(collected.map(keyOf)).toEqual([localA.key, remoteA.key, remoteB.key, localB.key]);
    expect(resolveDesktopAdjacentSession(collected, localA.key, 1, keyOf)).toBe(remoteA);
    expect(resolveDesktopAdjacentSession(collected, remoteA.key, 1, keyOf)).toBe(remoteB);
    expect(resolveDesktopAdjacentSession(collected, remoteB.key, 1, keyOf)).toBe(localB);
    expect(resolveDesktopAdjacentSession(collected, localB.key, 1, keyOf)).toBe(localA);
    expect(resolveDesktopAdjacentSession(collected, remoteA.key, -1, keyOf)).toBe(localA);
  });
});

describe('resolveDesktopSidebarSessionReorderTarget', () => {
  it('reorders within the owning project scope by default in projects view', () => {
    const items = [
      { kind: 'project-header', key: 'proj:p1' },
      { kind: 'project-session', key: 'ses:s1', sessionId: 's1', dragScope: 'project:p1' },
      { kind: 'project-session', key: 'ses:s2', sessionId: 's2', dragScope: 'project:p1' },
      { kind: 'project-session', key: 'ses:s3', sessionId: 's3', dragScope: 'project:p1' },
    ];
    expect(
      resolveDesktopSidebarSessionReorderTarget({
        view: 'projects',
        activeSessionId: 's2',
        items,
        delta: -1,
      }),
    ).toEqual({
      scopeKind: 'project',
      projectId: 'p1',
      rowKey: 'ses:s2',
      visibleIds: ['s1', 's2', 's3'],
      activeId: 's2',
      overId: 's1',
    });
    expect(
      resolveDesktopSidebarSessionReorderTarget({
        view: 'projects',
        activeSessionId: 's3',
        items,
        delta: 1,
      }),
    ).toBeNull();
  });

  it('respects pinned preferredScope in projects view and stops at pinned boundary without falling through to project scope', () => {
    const items = [
      { kind: 'section-header', key: 'hdr:pinned' },
      { kind: 'project-session', key: 'pin:s2', sessionId: 's2', dragScope: PINNED_SESSION_ORDER_SCOPE },
      { kind: 'project-session', key: 'pin:s3', sessionId: 's3', dragScope: PINNED_SESSION_ORDER_SCOPE },
      { kind: 'project-header', key: 'proj:p1' },
      { kind: 'project-session', key: 'ses:s1', sessionId: 's1', dragScope: 'project:p1' },
      { kind: 'project-session', key: 'ses:s2', sessionId: 's2', dragScope: 'project:p1' },
      { kind: 'project-session', key: 'ses:s3', sessionId: 's3', dragScope: 'project:p1' },
    ];

    // Shortcut / default navigation (no preferredScope) matches focus plan precedence -> moves in pinned scope
    expect(
      resolveDesktopSidebarSessionReorderTarget({
        view: 'projects',
        activeSessionId: 's2',
        items,
        delta: 1,
      }),
    ).toEqual({
      scopeKind: 'pinned',
      rowKey: 'pin:s2',
      visibleIds: ['s2', 's3'],
      activeId: 's2',
      overId: 's3',
    });

    // Clicked pinned row -> moves down in pinned scope
    expect(
      resolveDesktopSidebarSessionReorderTarget({
        view: 'projects',
        activeSessionId: 's2',
        preferredScope: 'pinned',
        items,
        delta: 1,
      }),
    ).toEqual({
      scopeKind: 'pinned',
      rowKey: 'pin:s2',
      visibleIds: ['s2', 's3'],
      activeId: 's2',
      overId: 's3',
    });

    // At top boundary of pinned scope -> stops instead of falling through to project:p1
    expect(
      resolveDesktopSidebarSessionReorderTarget({
        view: 'projects',
        activeSessionId: 's2',
        preferredScope: 'pinned',
        items,
        delta: -1,
      }),
    ).toBeNull();

    // Clicked project row -> moves up in project scope
    expect(
      resolveDesktopSidebarSessionReorderTarget({
        view: 'projects',
        activeSessionId: 's2',
        preferredScope: 'project',
        items,
        delta: -1,
      }),
    ).toEqual({
      scopeKind: 'project',
      projectId: 'p1',
      rowKey: 'ses:s2',
      visibleIds: ['s1', 's2', 's3'],
      activeId: 's2',
      overId: 's1',
    });
  });

  it('reorders pinned and active task rows independently in tasks view and ignores settled sessions', () => {
    const items = [
      { kind: 'task-card', key: 'pin:p1', sessionId: 'p1', dragScope: PINNED_SESSION_ORDER_SCOPE },
      { kind: 'task-card', key: 'pin:p2', sessionId: 'p2', dragScope: PINNED_SESSION_ORDER_SCOPE },
      { kind: 'task-card', key: 'task:t1', sessionId: 't1', dragScope: TASK_SESSION_ORDER_SCOPE },
      { kind: 'task-card', key: 'task:t2', sessionId: 't2', dragScope: TASK_SESSION_ORDER_SCOPE },
    ];

    expect(
      resolveDesktopSidebarSessionReorderTarget({
        view: 'tasks',
        activeSessionId: 'p2',
        items,
        delta: -1,
      }),
    ).toEqual({
      scopeKind: 'pinned',
      rowKey: 'pin:p2',
      visibleIds: ['p1', 'p2'],
      activeId: 'p2',
      overId: 'p1',
    });

    expect(
      resolveDesktopSidebarSessionReorderTarget({
        view: 'tasks',
        activeSessionId: 't1',
        items,
        delta: 1,
      }),
    ).toEqual({
      scopeKind: 'tasks',
      rowKey: 'task:t1',
      visibleIds: ['t1', 't2'],
      activeId: 't1',
      overId: 't2',
    });

    // Settled session is not in active task items
    expect(
      resolveDesktopSidebarSessionReorderTarget({
        view: 'tasks',
        activeSessionId: 'settled-1',
        items,
        delta: -1,
      }),
    ).toBeNull();
  });
});

describe('canTriggerDesktopSidebarEnterRename', () => {
  const baseInput = (): DesktopSidebarEnterRenameGuardInput => ({
    target: { entityKey: 'local:ses-1', rowKey: 'ses:ses-1', view: 'projects' },
    alive: true,
    windowFocused: true,
    lifecycleActive: true,
    windowAcceptsKeys: true,
    sidebarOpen: true,
    sidebarView: 'projects',
    activeMainTab: 'chat',
    newSessionDraftOpen: false,
    activeChatEntityKey: 'local:ses-1',
    renamingSessionId: null,
    sidebarSearchOpen: false,
    dragging: false,
    newFolderOpen: false,
    hasOpenModal: false,
    sessionSwitcherOpen: false,
    servicesMenuOpen: false,
    workStatusOverlayOpen: false,
    promptNavigatorPanelOpen: false,
    setupTourOpen: false,
    leaderPending: false,
    shortcutCaptureActive: false,
    hasNativeConfirmation: false,
    hasEscapeBlocker: false,
    terminalFocused: false,
    sessionVisible: true,
  });

  it('allows Enter rename for a freshly single-clicked local or remote session in both projects and tasks views', () => {
    expect(canTriggerDesktopSidebarEnterRename(baseInput())).toBe(true);
    expect(
      canTriggerDesktopSidebarEnterRename({
        ...baseInput(),
        target: { entityKey: 'local:ses-1', rowKey: 'task:ses-1', view: 'tasks' },
        sidebarView: 'tasks',
      }),
    ).toBe(true);
    expect(
      canTriggerDesktopSidebarEnterRename({
        ...baseInput(),
        target: { entityKey: 'remote:hub-1:host-1:/srv/repo:ses-r1', rowKey: 'task:hub-1:host-1:/srv/repo:ses-r1', view: 'tasks' },
        sidebarView: 'tasks',
        activeChatEntityKey: 'remote:hub-1:host-1:/srv/repo:ses-r1',
      }),
    ).toBe(true);
    expect(
      canTriggerDesktopSidebarEnterRename({
        ...baseInput(),
        target: { entityKey: 'remote:hub-1:host-1:/srv/repo:ses-r1', rowKey: 'pin:hub-1:host-1:/srv/repo:ses-r1', view: 'projects' },
        sidebarView: 'projects',
        activeChatEntityKey: 'remote:hub-1:host-1:/srv/repo:ses-r1',
      }),
    ).toBe(true);
  });

  it('blocks Enter rename across window, view, focus, modal, search, drag, terminal, and session mismatch boundaries', () => {
    const cases: Array<Partial<DesktopSidebarEnterRenameGuardInput>> = [
      { target: null },
      { alive: false },
      { windowFocused: false },
      { lifecycleActive: false },
      { windowAcceptsKeys: false },
      { sidebarOpen: false },
      { sidebarView: 'tasks' },
      { activeMainTab: 'assistant' },
      { newSessionDraftOpen: true },
      { activeChatEntityKey: null },
      { activeChatEntityKey: 'local:ses-2' },
      { activeChatEntityKey: 'remote:hub-1:host-1:/srv/repo:ses-1' },
      { renamingSessionId: 'local:ses-1' },
      { sidebarSearchOpen: true },
      { dragging: true },
      { newFolderOpen: true },
      { hasOpenModal: true },
      { sessionSwitcherOpen: true },
      { servicesMenuOpen: true },
      { workStatusOverlayOpen: true },
      { promptNavigatorPanelOpen: true },
      { setupTourOpen: true },
      { leaderPending: true },
      { shortcutCaptureActive: true },
      { hasNativeConfirmation: true },
      { hasEscapeBlocker: true },
      { terminalFocused: true },
      { sessionVisible: false },
    ];

    for (const override of cases) {
      expect(canTriggerDesktopSidebarEnterRename({ ...baseInput(), ...override })).toBe(false);
    }
  });
});
