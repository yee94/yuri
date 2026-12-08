import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { createSessionOwnershipIndex } from '../ui/src/components/session/sidebar/sessionOwnership';
import { record, sessionActivityAt, text, type Session } from './model';

const root = path.dirname(fileURLToPath(import.meta.url));
const sidebarSource = readFileSync(path.join(root, 'desktop-sidebar.tsx'), 'utf8');

function extractPartitionFunction(): (input: {
  sessions: readonly Session[];
  pinnedSessionIds: ReadonlySet<string>;
  runningSessionIds: ReadonlySet<string>;
  pendingRequestSessionIds: ReadonlySet<string>;
}) => { pinned: Session[]; active: Session[]; settled: Session[] } {
  const start = sidebarSource.indexOf('export function partitionDesktopTaskSessions');
  const end = sidebarSource.indexOf('\nfunction desktopProjectIconColor', start);
  if (start < 0 || end < 0) throw new Error('partitionDesktopTaskSessions not found');
  const snippet = sidebarSource.slice(start, end);
  const compiled = ts.transpileModule(snippet, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  vm.runInNewContext(compiled, { exports: mod.exports, module: mod, sessionActivityAt });
  return mod.exports.partitionDesktopTaskSessions as ReturnType<typeof extractPartitionFunction>;
}

const partitionDesktopTaskSessions = extractPartitionFunction();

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

function extractConnectedDeviceHelpers(): {
  parseDesktopConnectedDevices: (raw: unknown) => Array<{ id: string; label: string; devicePlatform?: string }>;
  desktopConnectedDeviceIcon: (devicePlatform?: string) => 'device-ios' | 'device-android' | 'device-desktop';
} {
  const start = sidebarSource.indexOf('export type DesktopConnectedDevice');
  const end = sidebarSource.indexOf('\nfunction desktopFooterButtonStyle', start);
  if (start < 0 || end < 0) throw new Error('Desktop connected device helpers not found');
  const snippet = sidebarSource.slice(start, end);
  const compiled = ts.transpileModule(snippet, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  vm.runInNewContext(compiled, { exports: mod.exports, module: mod, record, text });
  return mod.exports as ReturnType<typeof extractConnectedDeviceHelpers>;
}

const { parseDesktopConnectedDevices, desktopConnectedDeviceIcon } = extractConnectedDeviceHelpers();

describe('desktop sidebar footer parity with Electron SidebarFooter & DeviceConnections', () => {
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

function extractHoverActionMaskHelper(): (input: {
  active: boolean;
  actionCount: number;
  rowPadRight: number;
  supportsMask: boolean;
}) => { maskImage?: string; clipPath?: string; paddingRight?: number } {
  const start = sidebarSource.indexOf('const DESKTOP_HOVER_ACTION_BTN_SIZE = 20;');
  const end = sidebarSource.indexOf('\nconst DESKTOP_FOOTER_ICON_STROKE = 1.5;', start);
  if (start < 0 || end < 0) throw new Error('Hover action mask helper not found');
  const snippet = sidebarSource.slice(start, end);
  const compiled = ts.transpileModule(snippet, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  vm.runInNewContext(compiled, { exports: mod.exports, module: mod, platform: { os: 'macos' } });
  return mod.exports.buildDesktopHoverActionMaskStyle as ReturnType<typeof extractHoverActionMaskHelper>;
}

const buildDesktopHoverActionMaskStyle = extractHoverActionMaskHelper();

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

  it('wires hoverActionMask across all hover-action rows and avoids opaque sidebar paint overlays', () => {
    expect(sidebarSource).not.toContain('compositeOverSidebar');
    expect(sidebarSource).toContain('...hoverActionMask(showHoverActions(), 3, 8)');
    expect(sidebarSource).toContain('...hoverActionMask(showHoverActions(), 3, 10)');
    expect(sidebarSource).toContain('...hoverActionMask(hovered(), 2, 6)');
  });
});
