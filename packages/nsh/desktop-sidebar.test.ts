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
