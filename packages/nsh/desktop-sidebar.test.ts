import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { createSessionOwnershipIndex } from '../ui/src/components/session/sidebar/sessionOwnership';
import {
  createDesktopDoubleClickDetector,
  recordDesktopPressDoubleClick,
} from './desktop-double-click-core';
import { record, sessionActivityAt, text, type Session } from './model';

const root = path.dirname(fileURLToPath(import.meta.url));
const sidebarSource = readFileSync(path.join(root, 'desktop-sidebar.tsx'), 'utf8');
const rowsSource = readFileSync(path.join(root, 'desktop-sidebar-rows.tsx'), 'utf8');

function extractPartitionHelpers(): {
  partitionDesktopTaskSessions: (input: {
    sessions: readonly Session[];
    pinnedSessionIds: ReadonlySet<string>;
    runningSessionIds: ReadonlySet<string>;
    pendingRequestSessionIds: ReadonlySet<string>;
  }) => { pinned: Session[]; active: Session[]; settled: Session[] };
  selectVisibleProjectSessions: <T extends { id: string }>(
    sessions: readonly T[],
    visibleLimit: number,
    alwaysVisibleIds: ReadonlySet<string>,
  ) => T[];
} {
  const start = sidebarSource.indexOf('export function partitionDesktopTaskSessions');
  const end = sidebarSource.indexOf('\nfunction desktopProjectIconColor', start);
  if (start < 0 || end < 0) throw new Error('partitionDesktopTaskSessions not found');
  const snippet = sidebarSource.slice(start, end);
  const compiled = ts.transpileModule(snippet, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  vm.runInNewContext(compiled, { exports: mod.exports, module: mod, sessionActivityAt });
  return mod.exports as ReturnType<typeof extractPartitionHelpers>;
}

const { partitionDesktopTaskSessions, selectVisibleProjectSessions } = extractPartitionHelpers();

describe('desktop sidebar task partitioning and worktree ownership', () => {
  it('orders active tasks by pending requests then activityUpdatedAt, keeps live tasks active even when settledAt is set, and moves archived/settled tasks to settled shelf', () => {
    const sessions: Session[] = [
      {
        id: 's_running_older_updated',
        title: 'Running task with newer activityUpdatedAt',
        directory: '/worktrees/wt1',
        updated: 100,
        settledAt: 150,
        metadata: { yuri: { titleRefresh: { activityUpdatedAt: 900 } } },
      },
      {
        id: 's_idle_newer_updated',
        title: 'Idle task',
        directory: '/repo/yuri',
        updated: 500,
      },
      {
        id: 's_pending',
        title: 'Waiting for user',
        directory: '/repo/yuri',
        updated: 50,
        settledAt: 60,
      },
      {
        id: 's_settled_old',
        title: 'Settled old',
        directory: '/repo/yuri',
        updated: 400,
        settledAt: 700,
      },
      {
        id: 's_archived',
        title: 'Archived pinned',
        directory: '/repo/yuri',
        updated: 950,
        archivedAt: 800,
      },
      {
        id: 's_pinned',
        title: 'Pinned task',
        directory: '/repo/yuri',
        updated: 300,
      },
      {
        id: 's_subtask',
        title: 'Subtask',
        directory: '/repo/yuri',
        updated: 999,
        parentID: 's_running_older_updated',
      },
    ];

    const result = partitionDesktopTaskSessions({
      sessions,
      pinnedSessionIds: new Set(['s_pinned', 's_archived']),
      runningSessionIds: new Set(['s_running_older_updated']),
      pendingRequestSessionIds: new Set(['s_pending']),
    });

    expect(result.pinned.map(s => s.id)).toEqual(['s_pinned']);
    expect(result.active.map(s => s.id)).toEqual([
      's_pending',
      's_running_older_updated',
      's_idle_newer_updated',
    ]);
    expect(result.settled.map(s => s.id)).toEqual(['s_archived', 's_settled_old']);
  });

  it('resolves Hermesh worktree sessions to the registered project via workspaceId and canonical OpenCode project root', () => {
    const projects = [{ id: 'path_yuri', normalizedPath: '/Users/dev/Code/github/yuri' }];
    const wtWithWorkspaceId: Session = {
      id: 's_ws',
      title: 'With workspaceId',
      directory: '/Users/dev/Library/Application Support/Hermesh/worktrees/s_rpmi64k3',
      updated: 100,
      projectID: '0424873c',
      metadata: { yuri: { workspaceId: 'path_yuri' } },
    };
    const wtWithCanonicalOnly: Session = {
      id: 's_canon',
      title: 'With canonical projectID only',
      directory: '/Users/dev/Library/Application Support/Hermesh/worktrees/s_other',
      updated: 200,
      projectID: '0424873c',
    };

    const base = createSessionOwnershipIndex([wtWithWorkspaceId, wtWithCanonicalOnly], projects, new Map(), false);
    expect(base.bySessionId.get('s_ws')?.projectId).toBe('path_yuri');
    expect(base.unresolvedOpenCodeProjectIds).toEqual(['0424873c']);

    const resolved = createSessionOwnershipIndex(
      [wtWithWorkspaceId, wtWithCanonicalOnly],
      projects,
      new Map(),
      false,
      [],
      new Map([['0424873c', '/Users/dev/Code/github/yuri']]),
    );
    expect(resolved.bySessionId.get('s_ws')?.projectId).toBe('path_yuri');
    expect(resolved.bySessionId.get('s_canon')?.projectId).toBe('path_yuri');
    expect(resolved.sessionsByProject.get('path_yuri')?.map(s => s.id)).toEqual(['s_ws', 's_canon']);
  });
});

function extractDesktopSidebarBrandHelpers(): {
  parseStoredSidebarBrandName: (raw: string | null | undefined) => string;
  resolveDesktopSidebarBrand: (sidebarBrandName: string) => {
    label: string;
    visible: boolean;
    showPortrait: boolean;
    tokens: ReadonlyArray<
      | Readonly<{ id: string; kind: 'wordmark'; text: 'Yuri' }>
      | Readonly<{ id: string; kind: 'text'; text: string; accent: boolean }>
    >;
  };
} {
  const titlebarSource = readFileSync(path.join(root, 'desktop-titlebar.tsx'), 'utf8');
  const start = titlebarSource.indexOf("const SIDEBAR_BRAND_STORAGE_PREFIX =");
  const end = titlebarSource.indexOf('\nexport function DesktopSidebarTopBar()', start);
  if (start < 0 || end < 0) throw new Error('Desktop sidebar brand helpers not found');
  const snippet = `${titlebarSource.slice(start, end)}\nexports.parseStoredSidebarBrandName = parseStoredSidebarBrandName;\nexports.resolveDesktopSidebarBrand = resolveDesktopSidebarBrand;`;
  const compiled = ts.transpileModule(snippet, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  vm.runInNewContext(compiled, { exports: mod.exports, module: mod });
  return mod.exports as ReturnType<typeof extractDesktopSidebarBrandHelpers>;
}

const { parseStoredSidebarBrandName, resolveDesktopSidebarBrand } = extractDesktopSidebarBrandHelpers();

describe('desktop sidebar brand parity with Electron SidebarBrandMark', () => {
  it('decodes persisted brand JSON while preserving explicit empty/whitespace configs and 64-char slice', () => {
    expect(parseStoredSidebarBrandName(null)).toBe('Yuri');
    expect(parseStoredSidebarBrandName(undefined)).toBe('Yuri');
    expect(parseStoredSidebarBrandName('{}')).toBe('Yuri');
    expect(parseStoredSidebarBrandName('not-json')).toBe('Yuri');
    expect(parseStoredSidebarBrandName('{"sidebarBrandName":123}')).toBe('Yuri');
    expect(parseStoredSidebarBrandName('{"sidebarBrandName":""}')).toBe('');
    expect(parseStoredSidebarBrandName('{"sidebarBrandName":"   "}')).toBe('   ');
    expect(parseStoredSidebarBrandName(`{"sidebarBrandName":"${'a'.repeat(80)}"}`)).toBe('a'.repeat(64));
  });

  it('uses SVG wordmark and portrait for exact Yuri words, accents trailing custom words only without Yuri wordmark, and hides empty brand', () => {
    expect(resolveDesktopSidebarBrand('Yuri')).toEqual({
      label: 'Yuri',
      visible: true,
      showPortrait: true,
      tokens: [{ id: '0:wordmark', kind: 'wordmark', text: 'Yuri' }],
    });
    expect(resolveDesktopSidebarBrand(' Yuri ')).toEqual({
      label: 'Yuri',
      visible: true,
      showPortrait: true,
      tokens: [{ id: '0:wordmark', kind: 'wordmark', text: 'Yuri' }],
    });
    expect(resolveDesktopSidebarBrand('   ')).toEqual({
      label: '',
      visible: false,
      showPortrait: false,
      tokens: [],
    });
    expect(resolveDesktopSidebarBrand('My Studio')).toEqual({
      label: 'My Studio',
      visible: true,
      showPortrait: false,
      tokens: [
        { id: '0:text:My', kind: 'text', text: 'My', accent: false },
        { id: '1:text:Studio', kind: 'text', text: 'Studio', accent: true },
      ],
    });
    expect(resolveDesktopSidebarBrand('Yee Yuri')).toEqual({
      label: 'Yee Yuri',
      visible: true,
      showPortrait: true,
      tokens: [
        { id: '0:text:Yee', kind: 'text', text: 'Yee', accent: false },
        { id: '1:wordmark', kind: 'wordmark', text: 'Yuri' },
      ],
    });
    expect(resolveDesktopSidebarBrand('Yuri Lab')).toEqual({
      label: 'Yuri Lab',
      visible: true,
      showPortrait: true,
      tokens: [
        { id: '0:wordmark', kind: 'wordmark', text: 'Yuri' },
        { id: '1:text:Lab', kind: 'text', text: 'Lab', accent: false },
      ],
    });
    for (const variant of ['yuri', 'YURI'] as const) {
      expect(resolveDesktopSidebarBrand(variant)).toEqual({
        label: variant,
        visible: true,
        showPortrait: false,
        tokens: [{ id: `0:text:${variant}`, kind: 'text', text: variant, accent: false }],
      });
    }
    expect(resolveDesktopSidebarBrand('Yuris')).toEqual({
      label: 'Yuris',
      visible: true,
      showPortrait: true,
      tokens: [{ id: '0:text:Yuris', kind: 'text', text: 'Yuris', accent: false }],
    });
  });
});

function extractDesktopTitleBarInsetHelpers(): {
  resolveTitleBarLeftInset: (params: {
    isMac: boolean;
    isDesktopAvailable: boolean;
    zoomFactor: number;
    titleBarLeft: number;
    windowMode?: string | null;
  }) => number;
  resolveSidebarTopBarPaddingLeft: (params: {
    isMac: boolean;
    leftInset: number;
  }) => number;
} {
  const titlebarSource = readFileSync(path.join(root, 'desktop-titlebar.tsx'), 'utf8');
  const start = titlebarSource.indexOf('const DESKTOP_DEFAULT_LEFT_INSET =');
  const end = titlebarSource.indexOf('\nfunction titleBarLeftInset(): number {', start);
  if (start < 0 || end < 0) throw new Error('Desktop titlebar inset helpers not found');
  const snippet = `${titlebarSource.slice(start, end)}\nexports.resolveTitleBarLeftInset = resolveTitleBarLeftInset;\nexports.resolveSidebarTopBarPaddingLeft = resolveSidebarTopBarPaddingLeft;`;
  const compiled = ts.transpileModule(snippet, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  vm.runInNewContext(compiled, { exports: mod.exports, module: mod });
  return mod.exports as ReturnType<typeof extractDesktopTitleBarInsetHelpers>;
}

const { resolveTitleBarLeftInset, resolveSidebarTopBarPaddingLeft } = extractDesktopTitleBarInsetHelpers();

describe('desktop sidebar topbar fullscreen left alignment', () => {
  it('clears macOS traffic lights when windowed or when fullscreen temporarily reveals them, and aligns flush left in fullscreen', () => {
    // Windowed macOS with native traffic lights reported
    const windowedInset = resolveTitleBarLeftInset({
      isMac: true,
      isDesktopAvailable: true,
      zoomFactor: 1,
      titleBarLeft: 76,
      windowMode: 'normal',
    });
    expect(windowedInset).toBe(84);
    expect(resolveSidebarTopBarPaddingLeft({ isMac: true, leftInset: windowedInset })).toBe(68);

    // Initial macOS windowed frame before AppKit reports titleBar/windowState
    const initialInset = resolveTitleBarLeftInset({
      isMac: true,
      isDesktopAvailable: true,
      zoomFactor: 1,
      titleBarLeft: 0,
      windowMode: null,
    });
    expect(initialInset).toBe(78);
    expect(resolveSidebarTopBarPaddingLeft({ isMac: true, leftInset: initialInset })).toBe(62);

    // macOS fullscreen without traffic lights: flush left aligned with sidebar nav icons (16 + 4 === 12 + 8 === 20)
    const fullscreenInset = resolveTitleBarLeftInset({
      isMac: true,
      isDesktopAvailable: true,
      zoomFactor: 1,
      titleBarLeft: 0,
      windowMode: 'fullScreen',
    });
    expect(fullscreenInset).toBe(12);
    expect(resolveSidebarTopBarPaddingLeft({ isMac: true, leftInset: fullscreenInset })).toBe(16);

    // macOS fullscreen when pointer reveals notch traffic lights in app title bar
    const fullscreenRevealedInset = resolveTitleBarLeftInset({
      isMac: true,
      isDesktopAvailable: true,
      zoomFactor: 1,
      titleBarLeft: 76,
      windowMode: 'fullScreen',
    });
    expect(fullscreenRevealedInset).toBe(84);
    expect(resolveSidebarTopBarPaddingLeft({ isMac: true, leftInset: fullscreenRevealedInset })).toBe(68);

    // Windows keeps compact left inset in both windowed and fullscreen modes
    const winInset = resolveTitleBarLeftInset({
      isMac: false,
      isDesktopAvailable: true,
      zoomFactor: 1,
      titleBarLeft: 0,
      windowMode: 'fullScreen',
    });
    expect(winInset).toBe(12);
    expect(resolveSidebarTopBarPaddingLeft({ isMac: false, leftInset: winInset })).toBe(8);
  });
});

function extractConnectedDeviceHelpers(): {
  probeDesktopTargets: (targets: { id: string; label: string }[], check: (id: string) => Promise<boolean>, publish: (rows: { id: string }[]) => void) => () => void;
  parseDesktopConnectedDevices: (raw: unknown) => Array<{ id: string; label: string; devicePlatform?: string }>;
  desktopConnectedDeviceIcon: (devicePlatform?: string) => 'device-ios' | 'device-android' | 'device-desktop';
} {
  const start = sidebarSource.indexOf('export type DesktopConnectedDevice');
  const end = sidebarSource.indexOf('\nfunction desktopFooterButtonStyle', start);
  if (start < 0 || end < 0) throw new Error('Desktop connected device helpers not found');
  const snippet = `${sidebarSource.slice(start, end)}\nexports.probeDesktopTargets = probeDesktopTargets;`;
  const compiled = ts.transpileModule(snippet, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  vm.runInNewContext(compiled, { exports: mod.exports, module: mod, record, text });
  return mod.exports as ReturnType<typeof extractConnectedDeviceHelpers>;
}

const { parseDesktopConnectedDevices, desktopConnectedDeviceIcon, probeDesktopTargets } = extractConnectedDeviceHelpers();

describe('desktop sidebar footer parity with Electron SidebarFooter & DeviceConnections', () => {
  it('exposes only confirmed remote hosts without waiting for offline peers or publishing after close', async () => {
    const checked: string[] = [], snapshots: string[][] = [];
    let resolveLate!: (enabled: boolean) => void;
    const late = new Promise<boolean>(resolve => { resolveLate = resolve; });
    const stop = probeDesktopTargets(['local', 'slow', 'offline', 'disabled', 'ready'].map(id => ({ id, label: id })), id => {
      checked.push(id);
      if (id === 'slow') return late;
      if (id === 'offline') return Promise.reject(new Error('offline'));
      return Promise.resolve(id === 'ready');
    }, rows => snapshots.push(rows.map(row => row.id)));
    await Promise.resolve();
    expect(checked).toEqual(['slow', 'offline', 'disabled', 'ready']);
    expect(snapshots).toEqual([['ready']]);
    stop();
    resolveLate(true);
    await Promise.resolve();
    expect(snapshots).toEqual([['ready']]);
  });
  it('filters connected remote devices identically to Electron DeviceConnections', () => {
    const parsed = parseDesktopConnectedDevices({
      currentClientId: 'self-client',
      clients: [
        { id: 'self-client', label: 'Current Mac', connected: true, clientKind: 'desktop' },
        { id: 'local-desktop', label: 'Local Desktop', connected: true, clientKind: 'desktop-local' },
        { id: 'revoked-phone', label: 'Old iPhone', connected: true, revokedAt: '2026-01-01T00:00:00Z', devicePlatform: 'ios' },
        { id: 'offline-pad', label: 'Offline iPad', connected: false, devicePlatform: 'ios' },
        { id: 'live-ios', label: 'Yee iPhone', connected: true, clientKind: 'mobile', devicePlatform: 'iOS' },
        { id: 'live-android', deviceName: 'Pixel 9', connected: true, clientKind: 'mobile', devicePlatform: 'android' },
      ],
    });
    expect(parsed).toEqual([
      { id: 'live-ios', label: 'Yee iPhone', devicePlatform: 'iOS' },
      { id: 'live-android', label: 'Pixel 9', devicePlatform: 'android' },
    ]);
    expect(() => parseDesktopConnectedDevices({})).toThrow('Invalid device list');
    expect(() => parseDesktopConnectedDevices({ clients: [{ id: 'missing-presence' }] })).toThrow('Presence unavailable');
  });

  it('maps connected device platforms to matching Electron sprite icons', () => {
    expect(desktopConnectedDeviceIcon('iOS')).toBe('device-ios');
    expect(desktopConnectedDeviceIcon('android')).toBe('device-android');
    expect(desktopConnectedDeviceIcon('macos')).toBe('device-desktop');
    expect(desktopConnectedDeviceIcon(undefined)).toBe('device-desktop');
  });

  it('uses Electron footer icon set, 1.5px stroke width, and 18px devices-connected trigger instead of server', () => {
    expect(sidebarSource).toContain('const DESKTOP_FOOTER_ICON_STROKE = 1.5;');
    expect(sidebarSource).toContain('name="devices-connected"');
    expect(sidebarSource).toContain('size={18}');
    expect(sidebarSource).toContain('icon="settings-3"');
    expect(sidebarSource).toContain('icon="bar-chart-2"');
    expect(sidebarSource).toContain('icon="question"');
    const footerStart = sidebarSource.indexOf('function DesktopDeviceConnectionsButton');
    const footerEnd = sidebarSource.indexOf('\nexport function DesktopSidebar', footerStart);
    const footerSlice = sidebarSource.slice(footerStart, footerEnd);
    expect(footerSlice).not.toContain("'server'");
    expect(footerSlice).not.toContain('"server"');
  });
});

function extractHoverActionMaskHelpers(): {
  buildDesktopHoverActionMaskStyle: (input: {
    active: boolean;
    actionCount: number;
    rowPadRight: number;
    supportsMask: boolean;
  }) => { maskImage?: string; clipPath?: string; paddingRight?: number };
  buildDesktopSlotBadgeMaskStyle: (input: {
    active: boolean;
    badgeRight: number;
    rowPadRight: number;
    supportsMask: boolean;
    isMacOS?: boolean;
  }) => { maskImage?: string; clipPath?: string; paddingRight?: number };
} {
  const start = sidebarSource.indexOf('const DESKTOP_HOVER_ACTION_BTN_SIZE = 20;');
  const end = sidebarSource.indexOf('\nconst DESKTOP_FOOTER_ICON_STROKE = 1.5;', start);
  if (start < 0 || end < 0) throw new Error('Hover action mask helper not found');
  const snippet = sidebarSource.slice(start, end);
  const compiled = ts.transpileModule(snippet, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  vm.runInNewContext(compiled, { exports: mod.exports, module: mod, platform: { os: 'macos' } });
  return {
    buildDesktopHoverActionMaskStyle: mod.exports.buildDesktopHoverActionMaskStyle as ReturnType<
      typeof extractHoverActionMaskHelpers
    >['buildDesktopHoverActionMaskStyle'],
    buildDesktopSlotBadgeMaskStyle: mod.exports.buildDesktopSlotBadgeMaskStyle as ReturnType<
      typeof extractHoverActionMaskHelpers
    >['buildDesktopSlotBadgeMaskStyle'],
  };
}

const { buildDesktopHoverActionMaskStyle, buildDesktopSlotBadgeMaskStyle } = extractHoverActionMaskHelpers();

describe('desktop sidebar hover action alpha fade mask', () => {
  it('returns an empty style when idle or when no hover actions are present', () => {
    expect(
      buildDesktopHoverActionMaskStyle({
        active: false,
        actionCount: 3,
        rowPadRight: 8,
        supportsMask: true,
      }),
    ).toEqual({});
    expect(
      buildDesktopHoverActionMaskStyle({
        active: true,
        actionCount: 0,
        rowPadRight: 8,
        supportsMask: true,
      }),
    ).toEqual({});
  });

  it('produces a native px-stop to-left GPU alpha mask and matching clipPath without altering layout padding', () => {
    // 3 session actions: 4 right inset + (3*20 + 2*2) + 4 breathing gap - 8 rowPadRight = 64px clip
    const sessionMask = buildDesktopHoverActionMaskStyle({
      active: true,
      actionCount: 3,
      rowPadRight: 8,
      supportsMask: true,
    });
    expect(sessionMask.paddingRight).toBeUndefined();
    expect(sessionMask).toEqual({
      maskImage: 'linear-gradient(to left, #00000000 0px, #00000000 64px, #000000ff 84px, #000000ff 100%)',
      clipPath: 'inset(0 64px 0 0)',
    });

    // 2 project header actions: 4 right inset + (2*20 + 1*2) + 4 breathing gap - 6 rowPadRight = 44px clip
    const projectMask = buildDesktopHoverActionMaskStyle({
      active: true,
      actionCount: 2,
      rowPadRight: 6,
      supportsMask: true,
    });
    expect(projectMask.paddingRight).toBeUndefined();
    expect(projectMask).toEqual({
      maskImage: 'linear-gradient(to left, #00000000 0px, #00000000 44px, #000000ff 64px, #000000ff 100%)',
      clipPath: 'inset(0 44px 0 0)',
    });
  });

  it('produces the same alpha fade mask and clipPath when Cmd-hold slot badge is shown', () => {
    expect(
      buildDesktopSlotBadgeMaskStyle({
        active: false,
        badgeRight: 8,
        rowPadRight: 8,
        supportsMask: true,
        isMacOS: true,
      }),
    ).toEqual({});

    // Project session row (macOS): 8 badgeRight + 54 badgeWidth + 4 breathing gap - 8 rowPadRight = 58px clip
    expect(
      buildDesktopSlotBadgeMaskStyle({
        active: true,
        badgeRight: 8,
        rowPadRight: 8,
        supportsMask: true,
        isMacOS: true,
      }),
    ).toEqual({
      maskImage: 'linear-gradient(to left, #00000000 0px, #00000000 58px, #000000ff 78px, #000000ff 100%)',
      clipPath: 'inset(0 58px 0 0)',
    });

    // Task card row (macOS): 6 badgeRight + 54 badgeWidth + 4 breathing gap - 8 rowPadRight = 56px clip
    expect(
      buildDesktopSlotBadgeMaskStyle({
        active: true,
        badgeRight: 6,
        rowPadRight: 8,
        supportsMask: true,
        isMacOS: true,
      }),
    ).toEqual({
      maskImage: 'linear-gradient(to left, #00000000 0px, #00000000 56px, #000000ff 76px, #000000ff 100%)',
      clipPath: 'inset(0 56px 0 0)',
    });

    // Settled row (macOS): 6 badgeRight + 54 badgeWidth + 4 breathing gap - 10 rowPadRight = 54px clip
    expect(
      buildDesktopSlotBadgeMaskStyle({
        active: true,
        badgeRight: 6,
        rowPadRight: 10,
        supportsMask: true,
        isMacOS: true,
      }),
    ).toEqual({
      maskImage: 'linear-gradient(to left, #00000000 0px, #00000000 54px, #000000ff 74px, #000000ff 100%)',
      clipPath: 'inset(0 54px 0 0)',
    });

    // Non-macOS fallback without maskImage: 8 badgeRight + 66 ("Ctrl + N") + 4 breathing gap - 8 rowPadRight = 70px
    expect(
      buildDesktopSlotBadgeMaskStyle({
        active: true,
        badgeRight: 8,
        rowPadRight: 8,
        supportsMask: false,
        isMacOS: false,
      }),
    ).toEqual({ paddingRight: 70 });
  });

  it('falls back to right padding without maskImage support', () => {
    expect(
      buildDesktopHoverActionMaskStyle({
        active: true,
        actionCount: 3,
        rowPadRight: 8,
        supportsMask: false,
      }),
    ).toEqual({ paddingRight: 64 });

    expect(
      buildDesktopHoverActionMaskStyle({
        active: true,
        actionCount: 3,
        rowPadRight: 10,
        supportsMask: false,
      }),
    ).toEqual({ paddingRight: 62 });
  });

  it('wires hoverActionMask and slot badge mask across all rows and avoids opaque sidebar paint overlays', () => {
    expect(sidebarSource).not.toContain('compositeOverSidebar');
    expect(rowsSource).not.toContain('compositeOverSidebar');
    expect(rowsSource).toContain('...props.env.sessionOverlayMask(showHoverActions(), slot() !== null, actionCount(), 8, 8)');
    expect(rowsSource).toContain('...props.env.sessionOverlayMask(showHoverActions(), slot() !== null, actionCount(), 8, 6)');
    expect(rowsSource).toContain('...props.env.hoverActionMask(showHoverActions(), actionCount(), 6)');
    expect(sidebarSource).toContain('...sessionOverlayMask(showHoverActions(), slot() !== null, 3, 10, 6)');
  });
});

describe('desktop sidebar session unread dot alignment with Electron', () => {
  it('uses Electron blue sessionUnread (8x8) for local and remote task/session rows instead of red assistant unreadBadge', () => {
    const remoteSource = readFileSync(path.join(root, 'desktop-sidebar-remote.tsx'), 'utf8');

    // Unified rows (local + remote) live in desktop-sidebar-rows.tsx and use p().sessionUnread (8x8 blue dot)
    for (const marker of [
      'desktop-task-unread-dot-${sessionId()}',
      'desktop-remote-task-unread-dot-${sessionId()}',
      'desktop-session-unread-dot-${sessionId()}',
      'desktop-remote-session-unread-dot-${sessionId()}',
    ]) {
      const idx = rowsSource.indexOf(marker);
      expect(idx).toBeGreaterThan(-1);
      const block = rowsSource.slice(idx, idx + 400);
      expect(block).toContain('width: 8, height: 8, borderRadius: 4, backgroundColor: p().sessionUnread');
      expect(block).not.toContain('unreadBadge');
    }
    expect(rowsSource).not.toContain('unreadBadge');
    expect(remoteSource).not.toContain('unreadBadge');

    // Only the assistant footer counter pill should still reference p().unreadBadge in desktop-sidebar.tsx
    expect(sidebarSource.match(/p\(\)\.unreadBadge/g)).toHaveLength(1);

    // Task unread dot sits before projectLabel in line 1, matching Electron RemoteProjectRows
    const taskDotIdx = rowsSource.indexOf('desktop-remote-task-unread-dot-${sessionId()}');
    const projectLabelIdx = rowsSource.indexOf('{projectLabel()}', taskDotIdx);
    expect(projectLabelIdx).toBeGreaterThan(taskDotIdx);
  });

  it('keeps running rows on the window Host when a native callback falls back to another window', () => {
    const start = sidebarSource.indexOf('let prevRunningSet =');
    const end = sidebarSource.indexOf('let prevPinnedSet =', start);
    const compiled = ts.transpileModule(sidebarSource.slice(start, end), {
      compilerOptions: { target: ts.ScriptTarget.ES2023 },
    }).outputText;
    const idle = { executing: new Set<string>(), running: new Set<string>() };
    let relay = idle;
    const running = vm.runInNewContext(`${compiled}\nrunningSessionIds;`, {
      computed: (read: () => unknown) => read,
      sessionWork: () => idle,
      props: { sessionWork: () => relay },
    }) as () => ReadonlySet<string>;
    expect(running().size).toBe(0);
    relay = { executing: new Set(['child']), running: new Set(['child', 'parent']) };
    expect([...running()]).toEqual(['child', 'parent']);
    relay = idle;
    expect(running().size).toBe(0);
  });

  it('pins attentionStore, attentionScopeKey, and context-menu read/unread toggles to the owning window', () => {
    expect(sidebarSource).toContain('const attentionStore = () => runInWindow(() => resolveActiveProjectsAttention());');
    expect(sidebarSource).toMatch(/const attentionScopeKey = computed\(\(\) =>\s*runInWindow\(\(\) => \{/);
    expect(sidebarSource).toContain('if (unread) liveAtt.markSessionViewed(liveScopeKey, session.id);');
    expect(sidebarSource).toContain('else liveAtt.markSessionUnread(liveScopeKey, session.id);');
  });

  it('refreshes sidebar relative timestamps via a foreground-gated 30s leaf clock signal', () => {
    const start = sidebarSource.indexOf('function formatRelativeCompact(');
    const end = sidebarSource.indexOf('\nfunction readSessionBranch(', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const snippet = sidebarSource.slice(start, end);
    const compiled = ts.transpileModule(snippet, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    }).outputText;
    const t = (key: string, params?: Record<string, unknown>) =>
      params?.count !== undefined ? `${key}:${String(params.count)}` : key;
    const formatRelativeCompact = vm.runInNewContext(`${compiled}\nformatRelativeCompact;`, { t }) as (
      updatedMs: number,
      nowMs?: number,
    ) => string;

    const base = 1_700_000_000_000;
    expect(formatRelativeCompact(base, base + 30_000)).toBe('common.relative.justNow');
    expect(formatRelativeCompact(base, base + 60_000)).toBe('common.relative.minutesAgoCompact:1');
    expect(formatRelativeCompact(base, base + 25 * 60_000)).toBe('common.relative.minutesAgoCompact:25');
    expect(formatRelativeCompact(base, base + 2 * 3_600_000)).toBe('common.relative.hoursAgoCompact:2');

    expect(sidebarSource).toContain('const relativeTimeNow = signal(Date.now());');
    expect(sidebarSource).toContain("const relativeTimeActive = () => alive() && desktopState.sidebarOpen() && lifecycle() === 'active';");
    expect(sidebarSource).toContain('const formatSidebarRelativeTime = (updatedMs: number) => formatRelativeCompact(updatedMs, relativeTimeNow());');
    expect(sidebarSource).toContain('formatTime: formatSidebarRelativeTime,');
    expect(sidebarSource).toContain('{formatSidebarRelativeTime(activityAt())}');
    expect(sidebarSource).not.toContain('formatTime: formatRelativeCompact');
  });
});

describe('desktop double-click detector to open Mini Chat window', () => {
  it('triggers on native clickCount=2, ignores keyboard/modifier/triple clicks, and rejects shifted rows', () => {
    const detector = createDesktopDoubleClickDetector();

    // Native single click followed by native double click on the same item
    expect(detector.record({ id: 's1', clickCount: 1, x: 40, y: 120, now: 1000 })).toBe(false);
    expect(detector.record({ id: 's1', clickCount: 2, x: 41, y: 121, now: 1180 })).toBe(true);
    // Triple click does not immediately re-trigger
    expect(detector.record({ id: 's1', clickCount: 3, x: 41, y: 121, now: 1300 })).toBe(false);
    // Fourth click (second pair) triggers again
    expect(detector.record({ id: 's1', clickCount: 4, x: 41, y: 121, now: 1420 })).toBe(true);

    // Keyboard or assistive activation (clickCount=0) never triggers double-click
    expect(detector.record({ id: 's1', clickCount: 0, x: 0, y: 0, now: 2000 })).toBe(false);
    expect(detector.record({ id: 's1', clickCount: 0, x: 0, y: 0, now: 2050 })).toBe(false);

    // Modified clicks never trigger double-click and clear prior click
    expect(detector.record({ id: 's1', clickCount: 1, x: 40, y: 120, now: 3000 })).toBe(false);
    expect(detector.record({ id: 's1', clickCount: 2, x: 40, y: 120, hasModifiers: true, now: 3100 })).toBe(false);

    // List shift between click 1 (s1) and click 2 (s2) must not open s2 in Mini Chat
    expect(detector.record({ id: 's1', clickCount: 1, x: 40, y: 120, now: 4000 })).toBe(false);
    expect(detector.record({ id: 's2', clickCount: 2, x: 40, y: 120, now: 4120 })).toBe(false);
  });

  it('supports bounded time and distance fallback when runtime reports clickCount=1', () => {
    const detector = createDesktopDoubleClickDetector();

    // Two clicks on same item within 400ms and <= 8px
    expect(detector.record({ id: 's1', clickCount: 1, x: 50, y: 80, now: 1000 })).toBe(false);
    expect(detector.record({ id: 's1', clickCount: 1, x: 54, y: 83, now: 1250 })).toBe(true);
    // Immediate third click starts fresh
    expect(detector.record({ id: 's1', clickCount: 1, x: 54, y: 83, now: 1320 })).toBe(false);

    // Too far apart (> 8px)
    detector.reset();
    expect(detector.record({ id: 's1', clickCount: 1, x: 50, y: 80, now: 2000 })).toBe(false);
    expect(detector.record({ id: 's1', clickCount: 1, x: 70, y: 80, now: 2150 })).toBe(false);

    // Too slow (> 400ms)
    detector.reset();
    expect(detector.record({ id: 's1', clickCount: 1, x: 50, y: 80, now: 3000 })).toBe(false);
    expect(detector.record({ id: 's1', clickCount: 1, x: 50, y: 80, now: 3500 })).toBe(false);

    // Different item
    detector.reset();
    expect(detector.record({ id: 's1', clickCount: 1, x: 50, y: 80, now: 4000 })).toBe(false);
    expect(detector.record({ id: 's2', clickCount: 1, x: 50, y: 80, now: 4100 })).toBe(false);

    // Explicit reset cancels pending first click
    detector.reset();
    expect(detector.record({ id: 's1', clickCount: 1, x: 50, y: 80, now: 5000 })).toBe(false);
    detector.reset();
    expect(detector.record({ id: 's1', clickCount: 1, x: 50, y: 80, now: 5100 })).toBe(false);
  });

  it('extracts press event coordinates, clickCount, and modifiers consistently via recordDesktopPressDoubleClick', () => {
    const detector = createDesktopDoubleClickDetector();
    expect(
      recordDesktopPressDoubleClick(
        detector,
        'bot_1',
        { clickCount: 1, pagePosition: { x: 24, y: 48 }, modifiers: {} },
        1000,
      ),
    ).toBe(false);
    expect(
      recordDesktopPressDoubleClick(
        detector,
        'bot_1',
        { clickCount: 2, pagePosition: { x: 25, y: 49 }, modifiers: { platform: true } },
        1100,
      ),
    ).toBe(false);
    expect(
      recordDesktopPressDoubleClick(
        detector,
        'bot_1',
        { clickCount: 1, pagePosition: { x: 24, y: 48 }, modifiers: {} },
        2000,
      ),
    ).toBe(false);
    expect(
      recordDesktopPressDoubleClick(
        detector,
        'bot_1',
        { clickCount: 2, pagePosition: { x: 24, y: 48 }, modifiers: {} },
        2120,
      ),
    ).toBe(true);
  });
});

describe('desktop sidebar project tree always-visible fold boundary', () => {
  it('keeps in-progress, pending-request, and active sessions visible past the Show-more limit without duplicating rows', () => {
    const sessions = Array.from({ length: 8 }, (_, idx) => ({ id: `s${idx + 1}` }));
    const alwaysVisible = new Set(['s2', 's6', 's8']);

    const visible = selectVisibleProjectSessions(sessions, 5, alwaysVisible);
    expect(visible.map(s => s.id)).toEqual(['s1', 's2', 's3', 's4', 's5', 's6', 's8']);

    // When all sessions beyond the limit are always-visible, remaining count drops to 0.
    const allShown = selectVisibleProjectSessions(sessions.slice(0, 6), 5, new Set(['s6']));
    expect(allShown.map(s => s.id)).toEqual(['s1', 's2', 's3', 's4', 's5', 's6']);

    // Expanding the limit reveals everything in canonical order with no duplicates.
    const expanded = selectVisibleProjectSessions(sessions, 15, alwaysVisible);
    expect(expanded.map(s => s.id)).toEqual(['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8']);

    // Zero or negative limit still surfaces always-visible entries in order.
    const zeroLimit = selectVisibleProjectSessions(sessions, 0, new Set(['s6', 's8']));
    expect(zeroLimit.map(s => s.id)).toEqual(['s6', 's8']);
  });

  it('wires selectVisibleProjectSessions into sidebarItems with running, pending-request, and active session ids', () => {
    const modelSource = readFileSync(path.join(root, 'desktop-sidebar-model.ts'), 'utf8');
    expect(sidebarSource).toContain('alwaysVisibleProjectSessionIds');
    expect(sidebarSource).toContain('for (const id of runningSessionIds()) set.add(id);');
    expect(sidebarSource).toContain('for (const id of pendingRequestSessionIds()) set.add(id);');
    expect(sidebarSource).toContain('alwaysVisibleLocalIds: q ? null : alwaysVisibleProjectSessionIds()');
    expect(modelSource).toContain('alwaysVisibleLocalIds');
    expect(modelSource).toContain('input.alwaysVisibleLocalIds?.has(s.id)');
  });
});

it('shares the desktop remote host icon with phone and wide task rows', () => {
  const mobileCard = readFileSync(path.join(root, 'projects-task-card.tsx'), 'utf8');
  const remoteList = readFileSync(path.join(root, 'projects-remote-list.tsx'), 'utf8');
  const hostIcon = readFileSync(path.join(root, 'sidebar-task-host-icon.tsx'), 'utf8');

  expect(rowsSource).toMatch(/<If when=\{isRemote\(\)\}>\s*<SidebarTaskHostIcon[^>]*\/>\s*<\/If>\s*<View[^>]*>\{props\.env\.renderSessionProjectBadge/);
  expect(mobileCard).toMatch(/<If when=\{props\.remoteHostName !== undefined\}>\s*<SidebarTaskHostIcon[^>]*\/>\s*<\/If>\s*<If when=\{compact\(\)\}>[^\n]*<NativeProjectIcon/);
  expect(remoteList).toMatch(/<ProjectsTaskCard[^\n]*remoteHostName=\{hostLabel\(\)\}/);
  expect(hostIcon).toContain('<Icon name="computer" size={12}');
});

describe('smart-title generation shimmer parity across NSH desktop, mobile, and remote surfaces', () => {
  it('uses shared createSessionTitleGeneratingSignal and NativeShimmerText with high-contrast highlight on settled rows and remote/mobile surfaces', () => {
    const remoteSource = readFileSync(path.join(root, 'desktop-sidebar-remote.tsx'), 'utf8');
    const titlebarSource = readFileSync(path.join(root, 'desktop-titlebar.tsx'), 'utf8');
    const taskCardSource = readFileSync(path.join(root, 'projects-task-card.tsx'), 'utf8');
    const projectsSource = readFileSync(path.join(root, 'projects.tsx'), 'utf8');
    const remoteListSource = readFileSync(path.join(root, 'projects-remote-list.tsx'), 'utf8');

    // Desktop sidebar reuses shared helper and settled rows highlight with sidebarInk (not muted titleColor).
    expect(sidebarSource).toContain("from './session-title-generation'");
    const settledIdx = sidebarSource.indexOf('testID={`desktop-settled-session-${sessionId()}`}');
    expect(settledIdx).toBeGreaterThan(-1);
    const settledBlock = sidebarSource.slice(settledIdx, settledIdx + 1000);
    expect(settledBlock).toContain('shimmerBaseColor={p().sidebarMutedForeground}');
    expect(settledBlock).toContain('highlightColor={p().sidebarInk}');

    // Desktop titlebar & remote sidebar reuse shared helper and NativeShimmerText.
    expect(titlebarSource).toContain("from './session-title-generation'");
    expect(rowsSource).toContain("from './session-title-generation'");
    expect(rowsSource).toContain('<NativeShimmerText');
    expect(remoteSource).not.toContain('unreadBadge');

    // Mobile task card, local projects, and remote projects all wire title shimmer.
    expect(taskCardSource).toContain('titleGenerating?: boolean');
    expect(taskCardSource).toContain('<NativeShimmerText');
    expect(projectsSource).toContain("from './session-title-generation'");
    expect(projectsSource).toContain('<NativeShimmerText');
    expect(projectsSource).toContain('titleGenerating={titleGenerating()}');
    expect(remoteListSource).toContain("from './session-title-generation'");
    expect(remoteListSource).toContain('<NativeShimmerText');
  });
});

describe('cross-device task session order persistence and desktop pool sync', () => {
  it('persists __tasks__ drag reorder via commitSessionOrder and keys reset on connectionIdentity', () => {
    expect(readFileSync(path.join(root, 'desktop-sidebar-model.ts'), 'utf8')).toContain('orderTaskSessions(combined, input.sessionOrder');
    expect(sidebarSource).toContain('sessionOrder: sidebar.sessionOrder()');
    expect(sidebarSource).toMatch(/commitSessionOrder\(\s+TASK_SESSION_ORDER_SCOPE,/);
    expect(sidebarSource).not.toContain('taskTransientOrder');
    expect(sidebarSource).toContain('const connectionIdentity = computed(');
    expect(sidebarSource).toContain('connectionIdentity();');
  });
});

describe('project context menu and Liquid Glass project settings parity', () => {
  it('aligns local and remote project context menus with session Menu.popup and opens the selected project entity in Liquid Glass settings', () => {
    const projectMenuStart = sidebarSource.indexOf('function showProjectContextMenu(');
    expect(projectMenuStart).toBeGreaterThan(-1);
    const projectMenuBlock = sidebarSource.slice(projectMenuStart, projectMenuStart + 1800);
    expect(projectMenuBlock).toContain('Menu.popup([');
    expect(projectMenuBlock).toContain("t('sessions.sidebar.project.actions.newSession')");
    expect(projectMenuBlock).toContain("t('sessions.sidebar.project.actions.syncSessions')");
    expect(projectMenuBlock).toContain('syncProjectSessions(project)');
    expect(projectMenuBlock).toContain("t('settings.projects.page.title.default')");
    expect(projectMenuBlock).toContain("desktopOpenSettings({ page: 'projects', entity: project.id, directory: project.path })");
    expect(projectMenuBlock).toContain("t('sessions.sidebar.project.actions.closeProject')");
    expect(projectMenuBlock).toContain('destructive: true');
    expect(projectMenuBlock).toContain('closeProject(project)');

    const remoteSource = readFileSync(path.join(root, 'desktop-sidebar-remote.tsx'), 'utf8');
    expect(remoteSource).toContain('function showRemoteProjectContextMenu(');
    expect(remoteSource).toContain('showProjectContextMenu: showRemoteProjectContextMenu');
    expect(sidebarSource).toContain('remoteSidebar.showProjectContextMenu(origin.entry, origin.status, at)');
    expect(rowsSource).toContain('testID={isRemote() ? `desktop-remote-project-menu-${projectId()}` : undefined}');
    expect(remoteSource).toContain('closeRemoteProject(entry)');

    const settingsWindowSource = readFileSync(path.join(root, 'desktop-settings-window.tsx'), 'utf8');
    expect(settingsWindowSource).toContain("page() === 'plugins' || page() === 'projects' ? undefined : props.route().directory");

    const projectSettingsSource = readFileSync(path.join(root, 'settings-projects.tsx'), 'utf8');
    expect(projectSettingsSource).toContain('committed: !isDesktop()');
    expect(projectSettingsSource).toContain('testID={`settings-project-color-${colorKey()}`}');
    expect(projectSettingsSource).toContain('testID="settings-project-upload-icon"');
    expect(projectSettingsSource).toContain('testID="settings-project-discover-icon"');
    expect(projectSettingsSource).toContain('testID="settings-project-remove-icon"');
    expect(projectSettingsSource).toContain('testID="settings-workspace-edit-btn"');
    expect(projectSettingsSource).toContain('testID="settings-workspace-cancel"');
  });
});

function extractDirBranchProbeQueue(): {
  DESKTOP_DIR_BRANCH_MAX_CONCURRENCY: number;
  createDesktopDirBranchProbeQueue: (options: {
    maxConcurrency?: number;
    probe: (directory: string) => Promise<string | null>;
    onResolved: (key: string, branch: string | null) => void;
    normalizeKey?: (directory: string) => string;
  }) => {
    acquire: (directory: string) => () => void;
    hasLoaded: (key: string) => boolean;
    hasFailed: (key: string) => boolean;
    inFlightCount: () => number;
    queuedCount: () => number;
    retryFailures: () => void;
    reset: () => void;
  };
} {
  const start = sidebarSource.indexOf('export const DESKTOP_DIR_BRANCH_MAX_CONCURRENCY =');
  const end = sidebarSource.indexOf('\n/** Partitions sessions into pinned', start);
  if (start < 0 || end < 0) throw new Error('createDesktopDirBranchProbeQueue not found');
  const snippet = sidebarSource.slice(start, end);
  const compiled = ts.transpileModule(snippet, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  vm.runInNewContext(compiled, { exports: mod.exports, module: mod });
  return mod.exports as ReturnType<typeof extractDirBranchProbeQueue>;
}

const { DESKTOP_DIR_BRANCH_MAX_CONCURRENCY, createDesktopDirBranchProbeQueue } = extractDirBranchProbeQueue();

describe('desktop sidebar directory branch probe queue', () => {
  it('bounds concurrent git status probes, drops unmounted queued dirs, caches failures until reconnect, and ignores stale completions after reset', async () => {
    type Deferred = { resolve: (branch: string | null) => void; reject: (err: Error) => void };
    const pending = new Map<string, Deferred>();
    const started: string[] = [];
    const resolved = new Map<string, string | null>();
    let activeNow = 0;
    let peakInFlight = 0;

    const queue = createDesktopDirBranchProbeQueue({
      maxConcurrency: DESKTOP_DIR_BRANCH_MAX_CONCURRENCY,
      probe: directory => {
        started.push(directory);
        activeNow += 1;
        peakInFlight = Math.max(peakInFlight, activeNow);
        return new Promise<string | null>((resolve, reject) => {
          pending.set(directory, {
            resolve: value => {
              activeNow -= 1;
              resolve(value);
            },
            reject: err => {
              activeNow -= 1;
              reject(err);
            },
          });
        });
      },
      onResolved: (key, branch) => {
        resolved.set(key, branch);
      },
    });

    // Simulate 20 visible/mounted rows requesting probes at once: concurrency stays bounded to 2.
    const releases = Array.from({ length: 20 }, (_, i) => queue.acquire(`/wt/dir-${i}`));
    expect(DESKTOP_DIR_BRANCH_MAX_CONCURRENCY).toBe(2);
    expect(queue.inFlightCount()).toBe(2);
    expect(queue.queuedCount()).toBe(18);
    expect(started).toEqual(['/wt/dir-0', '/wt/dir-1']);

    // Simulate fast scrolling past rows 3..19 before they start: their queued work is cancelled.
    for (let i = 3; i < 20; i += 1) releases[i]!();
    expect(queue.queuedCount()).toBe(1);

    // Duplicate demand on dir-2 keeps it alive when only one consumer releases.
    const extraDir2 = queue.acquire('/wt/dir-2');
    releases[2]!();
    expect(queue.queuedCount()).toBe(1);

    // dir-0 succeeds, dir-1 fails (e.g. deleted worktree 500 on legacy gateway).
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));
    pending.get('/wt/dir-0')!.resolve('feat/main');
    pending.get('/wt/dir-1')!.reject(new Error('HTTP 500'));
    await flush();

    expect(resolved.get('/wt/dir-0')).toBe('feat/main');
    expect(queue.hasLoaded('/wt/dir-0')).toBe(true);
    expect(queue.hasFailed('/wt/dir-1')).toBe(true);
    expect(started).toEqual(['/wt/dir-0', '/wt/dir-1', '/wt/dir-2']);
    expect(queue.inFlightCount()).toBe(1);

    // Re-acquiring failed dir-1 (simulating SSE reactive updates) must NOT re-fire a probe storm.
    const retryRelease = queue.acquire('/wt/dir-1');
    expect(started).toEqual(['/wt/dir-0', '/wt/dir-1', '/wt/dir-2']);

    // Explicit reconnect retries demanded failures cleanly.
    queue.retryFailures();
    expect(started).toEqual(['/wt/dir-0', '/wt/dir-1', '/wt/dir-2', '/wt/dir-1']);

    // Reset invalidates any in-flight probes from a previous host connection.
    const staleDir2 = pending.get('/wt/dir-2')!;
    queue.reset();
    staleDir2.resolve('stale-branch');
    await flush();
    expect(resolved.has('/wt/dir-2')).toBe(false);

    extraDir2();
    retryRelease();
    releases[0]!();
    releases[1]!();
    expect(peakInFlight).toBe(2);
  });

  it('probes branches on demand from mounted virtualized rows instead of fanning out across all sidebarItems()', () => {
    expect(sidebarSource).toContain('const dirBranchProbes = createDesktopDirBranchProbeQueue(');
    expect(sidebarSource).toContain('dirBranchProbes.acquire(rawDir)');
    expect(sidebarSource).not.toContain('inFlightDirBranches');
    expect(sidebarSource).not.toContain('loadedDirBranches');
  });
});

function extractUpdateRingHelper(): {
  desktopUpdateProgressRingSvgDataUri: (percent: number, trackColor: string, arcColor: string) => string;
} {
  const start = sidebarSource.indexOf('const UPDATE_RING_SIZE =');
  const end = sidebarSource.indexOf('\nfunction DesktopSidebarUpdateButton(', start);
  if (start < 0 || end < 0) throw new Error('desktopUpdateProgressRingSvgDataUri not found');
  const snippet = sidebarSource.slice(start, end);
  const compiled = ts.transpileModule(snippet, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  vm.runInNewContext(compiled, { exports: mod.exports, module: mod });
  return mod.exports as ReturnType<typeof extractUpdateRingHelper>;
}

describe('desktop sidebar footer Liquid Glass update icon button', () => {
  it('generates clamped SVG progress ring data URIs for downloading state', () => {
    const { desktopUpdateProgressRingSvgDataUri } = extractUpdateRingHelper();
    const zero = decodeURIComponent(desktopUpdateProgressRingSvgDataUri(-10, 'rgba(255,255,255,0.2)', '#fff'));
    expect(zero).toMatch(/^data:image\/svg\+xml,<svg/);
    expect(zero).not.toContain('stroke-dasharray');

    const half = decodeURIComponent(desktopUpdateProgressRingSvgDataUri(50, 'rgba(255,255,255,0.2)', '#fff'));
    expect(half).toContain('stroke-dasharray=');
    expect(half).toContain('stroke="#fff"');

    const full = decodeURIComponent(desktopUpdateProgressRingSvgDataUri(140, 'rgba(255,255,255,0.2)', '#fff'));
    const exact100 = decodeURIComponent(desktopUpdateProgressRingSvgDataUri(100, 'rgba(255,255,255,0.2)', '#fff'));
    expect(full).toBe(exact100);
  });

  it('mounts a right-aligned Liquid Glass circular update icon button gated by hasClientUpdateOffer', () => {
    const btnStart = sidebarSource.indexOf('function DesktopSidebarUpdateButton(');
    const footerEnd = sidebarSource.indexOf('\nexport function DesktopSidebar(', btnStart);
    expect(btnStart).toBeGreaterThan(-1);
    expect(footerEnd).toBeGreaterThan(btnStart);
    const block = sidebarSource.slice(btnStart, footerEnd);

    expect(block).toContain('testID="desktop-footer-update"');
    expect(block).toContain('...desktopGlassPillStyle(999)');
    expect(block).toContain('hoverStyle={desktopFloatingPillHoverStyle()}');
    expect(block).toContain('testID="desktop-footer-update-progress"');
    expect(block).toContain('name="restart"');
    expect(block).toContain('void client.restart();');
    expect(block).toContain('<ClientDialog />');
    expect(block).toContain('<If when={hasClientUpdateOffer()}>');
    expect(block).toContain("marginLeft: 'auto'");
  });
});
