import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  formatPinnedBranchLabel,
  mergePinnedHomeEntries,
  projectHomeGeometry,
  resolvePinnedSessionCheckout,
} from './projects-presentation';
import { createRemoteProjectCatalog } from './projects-remote-catalog';
import { withProjectsNativeFixture } from './tests/projects-native-runner.js';

describe('pinned session subtitle and order parity with PC', () => {
  it('formats branch labels identically to desktop rules', () => {
    expect(formatPinnedBranchLabel('refs/heads/feat/pinned', 'yuri')).toBe('feat/pinned');
    expect(formatPinnedBranchLabel('heads/main', 'yuri')).toBe('main');
    expect(formatPinnedBranchLabel('HEAD', 'yuri')).toBe('');
    expect(formatPinnedBranchLabel('yuri', 'yuri')).toBe('');
    expect(formatPinnedBranchLabel('  ', 'yuri')).toBe('');
  });

  it('resolves branch and branchless worktree subtitles across local and remote inputs', () => {
    expect(resolvePinnedSessionCheckout({
      session: { directory: '/repo' },
      projectPath: '/repo',
      projectLabel: 'yuri',
      indexedCheckout: { path: '/repo', linked: false, branch: 'main' },
    })).toEqual({ kind: 'branch', label: 'main' });

    expect(resolvePinnedSessionCheckout({
      session: { directory: '/worktrees/wt-1/apps/api' },
      projectPath: '/repo',
      projectLabel: 'yuri',
      indexedCheckout: { path: '/worktrees/wt-1', linked: true, branch: null },
    })).toEqual({ kind: 'worktree', label: 'wt-1/apps/api' });

    expect(resolvePinnedSessionCheckout({
      session: { directory: '/repo', metadata: { branch: 'feat/fallback' } },
      projectPath: '/repo',
      projectLabel: 'yuri',
    })).toEqual({ kind: 'branch', label: 'feat/fallback' });

    expect(resolvePinnedSessionCheckout({
      session: { directory: '/repo' },
      projectPath: '/repo',
      projectLabel: 'yuri',
      liveBranch: 'develop',
    })).toEqual({ kind: 'branch', label: 'develop' });

    expect(resolvePinnedSessionCheckout({
      session: { directory: '/repo' },
      projectPath: '/repo',
      projectLabel: 'yuri',
      indexedCheckout: { path: '/repo', linked: false, branch: null },
    })).toBeNull();
  });

  it('interleaves local and remote pinned sessions under shared __pinned__ manual order and activity fallback', () => {
    const merged = mergePinnedHomeEntries(
      [
        { item: 'local-1', id: 'l1', created: 100, activity: 500 },
        { item: 'local-2', id: 'l2', created: 300, activity: 150 },
      ],
      [
        { item: 'remote-1', key: 'r1', created: 200, activity: 400 },
        { item: 'remote-2', key: 'r2', created: 50, activity: 50 },
      ],
      ['r1', 'l1', 'r2'],
    );
    expect(merged.map(entry => entry.orderId)).toEqual(['r1', 'l1', 'r2', 'l2']);

    const byActivity = mergePinnedHomeEntries(
      [
        { item: 'local-1', id: 'l1', created: 100, activity: 500 },
        { item: 'local-2', id: 'l2', created: 300, activity: 150 },
      ],
      [
        { item: 'remote-1', key: 'r1', created: 200, activity: 400 },
      ],
    );
    expect(byActivity.map(entry => entry.orderId)).toEqual(['l1', 'r1', 'l2']);
  });

  it('exposes primary and linked checkout info on remote catalog without extra requests', async () => {
    const catalog = createRemoteProjectCatalog(() => {});
    catalog.bind({
      cacheKey: 'checkout-lookup',
      current: () => true,
      readCatalog: async () => ({
        hubId: 'hub-1',
        supported: true,
        hosts: [{ id: 'host-1', name: 'Linux Box', source: 'ssh', state: 'connected', instanceId: 'inst-1', available: true }],
        projects: [{ id: 'rp-1', remoteProjectId: 'p-1', hostId: 'host-1', instanceId: 'inst-1', path: '/srv/agent', label: 'Agent', remoteState: 'ok' }],
      }),
      readPage: async (_target, reqPath: string) => {
        if (reqPath.startsWith('/api/git/worktrees')) {
          return [
            { path: '/srv/agent', branch: 'main' },
            { path: '/srv/agent-wt', branch: 'HEAD' },
          ];
        }
        return { data: [], cursor: { next: null } };
      },
    });
    await catalog.refresh(false);
    const [entry] = catalog.entries();
    expect(catalog.checkout(entry!.key, '/srv/agent')).toMatchObject({ path: '/srv/agent', branch: 'main', linked: false });
    expect(catalog.checkout(entry!.key, '/srv/agent-wt')).toMatchObject({ path: '/srv/agent-wt', branch: 'HEAD', linked: true });
  });

  it('renders local and remote pinned rows with identical typography, indicator alignment, menu button geometry, and PC-aligned subtitles', () => {
    const directory = path.dirname(fileURLToPath(import.meta.url));
    withProjectsNativeFixture(directory, 'home', fixture => {
      writeFileSync(path.join(fixture.directory, fixture.entry), `
import { mount, platform, Text, token, View } from 'nsh';
import { Button } from 'nsh/base';
import { nativeAppearance, nativeDensity } from ${JSON.stringify(path.join(directory, 'appearance'))};
import { ProjectsSessionIndicator } from ${JSON.stringify(path.join(directory, 'projects-attention-indicator'))};
import { projectHomeDensityGeometry, projectHomeDivider, projectHomeGeometry } from ${JSON.stringify(path.join(directory, 'projects-presentation'))};
import { ProjectsPinnedSubtitle } from ${JSON.stringify(path.join(directory, 'projects-task-presentation'))};
import { RemoteProjectCard } from ${JSON.stringify(path.join(directory, 'projects-remote-list'))};
import { Icon } from ${JSON.stringify(path.join(directory, 'Icon'))};
import { NativeShimmerText } from ${JSON.stringify(path.join(directory, 'text-motion'))};

const entry = {
  key: 'hub:host-1:rp-1',
  online: true,
  host: { id: 'host-1', name: 'Svrkit C++', source: 'ssh' as const, state: 'connected' as const, instanceId: 'inst-1', available: true },
  target: { hubId: 'hub-1', hostId: 'host-1', instanceId: 'inst-1' },
  project: { id: 'rp-1', remoteProjectId: 'p-1', hostId: 'host-1', instanceId: 'inst-1', path: '/srv/agent', label: 'Agent Project', remoteState: 'ok' as const },
};
const remoteRow = {
  id: 'rem_pin_1',
  title: 'Scheduled compensation',
  directory: '/srv/agent',
  updated: Date.now() - 3600_000,
  activity: Date.now() - 3600_000,
  created: Date.now() - 7200_000,
  workspaceId: null,
  archived: false,
  archivedAt: 0,
  branch: 'feat/remote-sync',
};
const remoteState = {
  rows: [remoteRow],
  taskRows: [remoteRow],
  summary: {
    hubId: 'hub-1',
    hostId: 'host-1',
    stale: false,
    revision: 1,
    pinnedSessionIds: ['rem_pin_1'],
    unread: { revision: 1, sessions: { rem_pin_1: { unreadCount: 1, revision: 1 } } },
    directories: [{ directory: '/srv/agent', lastSyncedAt: 1, sessions: [] }],
  },
  paths: ['/srv/agent'],
  moreDirectories: new Set<string>(),
  hasMore: false,
  online: true,
  loading: false,
  complete: true,
};
const remoteList = {
  entries: () => [entry],
  orderedEntries: () => [entry],
  orderProjects: <T,>(ps: T[]) => ps,
  layout: () => null,
  layoutError: () => null,
  taskRows: () => [],
  state: () => remoteState,
  capture: () => ({ current: () => true, request: async () => ({}) }),
  current: () => true,
  promote: async () => {},
  collapsed: () => false,
  canOrder: () => false,
  saveOrder: () => false,
  setCollapsed: () => false,
  refresh: async () => {},
  more: async () => {},
  worktree: () => undefined,
  checkout: () => ({ projectDirectory: '/srv/agent', directory: '/srv/agent', path: '/srv/agent', branch: 'feat/remote-sync', linked: false }),
  draft: () => undefined,
  search: async () => [],
  ready: () => true,
  open: () => undefined,
  reconnect: async () => {},
  captureProjectClose: () => async () => {},
};
const geo = projectHomeDensityGeometry(nativeAppearance.current()?.padding, platform.os);

mount(() => <View class="flex-1 bg-background p-4">
  <View style={{ borderWidth: 1, borderColor: projectHomeDivider(token('foreground'), true), borderRadius: geo.groupRadius, overflow: 'hidden' }}>
    <View testID="fixture-local-pinned-row" class="overflow-hidden">
      <View class="flex-row items-center bg-transparent" style={{ minHeight: geo.rowHeight }}>
        <Button testID="project-session-loc_pin_1" class="flex-1 flex-row items-center bg-transparent" style={{ minHeight: geo.rowHeight, ...geo.sessionMain }} onPress={() => {}}>
          <ProjectsSessionIndicator indicator="idle" sessionID="loc_pin_1" active pinned />
          <View class="flex-1 min-w-0" style={{ gap: 2 * nativeDensity().scale }}>
            <View class="flex-row items-center" style={{ gap: 6 * nativeDensity().scale }}>
              <NativeShimmerText active={false} text="Local pinned title" class="text-foreground font-medium" shimmerBaseColor={String(token('muted-foreground'))} highlightColor={String(token('foreground'))} style={{ numberOfLines: 1, flexShrink: 1, color: token('foreground'), ...projectHomeGeometry.sessionTitle }} current={() => true} />
            </View>
            <ProjectsPinnedSubtitle sessionID="loc_pin_1" projectLabel="WeChat App" checkout={{ kind: 'branch', label: 'main' }} />
          </View>
          <Text testID="fixture-local-time" class="shrink-0 text-muted-foreground" style={projectHomeGeometry.sessionMeta}>1h</Text>
        </Button>
        <Button testID="project-session-menu-loc_pin_1" class="shrink-0 rounded-full items-center justify-center" style={{ width: 36, height: 36, marginRight: 4 * nativeDensity().scale }} onPress={() => {}}>
          <Icon name="more-2" size={14} color={String(token('muted-foreground'))} />
        </Button>
      </View>
      <View style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 1, pointerEvents: 'none', backgroundColor: projectHomeDivider(token('foreground'), true, 'row') }} />
    </View>
    <RemoteProjectCard entry={entry as never} list={remoteList as never} taskRow={remoteRow} compact first={false} divider={false} onOpenRemoteSession={() => {}} />
  </View>
</View>);
`);
      const steps = [
        'await app.waitFor("id:projects-pinned-session-project-loc_pin_1");',
        'await app.waitFor("id:projects-pinned-session-checkout-loc_pin_1");',
        'await app.waitFor("id:projects-pinned-session-project-rem_pin_1");',
        'await app.waitFor("id:projects-pinned-session-checkout-rem_pin_1");',
        'await app.waitFor("id:projects-indicator-loc_pin_1-idle");',
        'await app.waitFor("id:projects-unread-dot-rem_pin_1");',
        'expect(app.shows("id:projects-unread-dot-loc_pin_1")).toBe(false);',
        'await app.waitFor("id:project-session-menu-loc_pin_1");',
        'await app.waitFor("id:projects-remote-pinned-menu-rp-1-rem_pin_1");',
        'expect(app.texts()).toContain("WeChat App");',
        'expect(app.texts()).toContain("main");',
        'expect(app.texts()).toContain("Agent Project");',
        'expect(app.texts()).toContain("feat/remote-sync");',
        'const localRow = app.layout("id:project-session-loc_pin_1");',
        'const remoteRowBox = app.layout("id:projects-remote-pinned-session-rp-1-rem_pin_1");',
        'expect(Math.abs(remoteRowBox.height - localRow.height)).toBeLessThanOrEqual(1);',
        'const pin = app.layout("id:projects-indicator-rem_pin_1-completed-unread"), dot = app.layout("id:projects-unread-dot-rem_pin_1");',
        'expect(Math.abs(pin.x - app.layout("id:projects-indicator-loc_pin_1-idle").x) <= 1).toBe(true);',
        'expect(dot.x).toBeGreaterThan(remoteRowBox.x);',
        'expect(dot.x + dot.width).toBeLessThan(pin.x);',
        'const localMenu = app.layout("id:project-session-menu-loc_pin_1");',
        'const remoteMenu = app.layout("id:projects-remote-pinned-menu-rp-1-rem_pin_1");',
        'expect(Math.abs(remoteMenu.x - localMenu.x) <= 1).toBe(true);',
        'expect(remoteMenu.width).toBe(localMenu.width);',
        'expect(remoteMenu.height).toBe(localMenu.height);',
        'const localTitle = app.layout("text:Local pinned title");',
        'const remoteTitle = app.layout("text:Scheduled compensation");',
        'expect(remoteTitle.height).toBe(localTitle.height);',
        `expect(remoteTitle.height).toBe(${projectHomeGeometry.sessionTitle.lineHeight});`,
        'const localProject = app.layout("id:projects-pinned-session-project-loc_pin_1");',
        'const remoteProject = app.layout("id:projects-pinned-session-project-rem_pin_1");',
        'const localCheckout = app.layout("id:projects-pinned-session-checkout-loc_pin_1");',
        'const remoteCheckout = app.layout("id:projects-pinned-session-checkout-rem_pin_1");',
        'expect(remoteProject.height).toBe(localProject.height);',
        'expect(remoteCheckout.height).toBe(localCheckout.height);',
        `expect(localProject.height).toBe(${projectHomeGeometry.sessionMeta.lineHeight});`,
      ].join('\n');
      const result = spawnSync(process.env.NSH_BIN || 'nsh', ['test', fixture.entry], {
        cwd: fixture.directory,
        input: steps,
        encoding: 'utf8',
        timeout: 45000,
      });
      expect(result.error, result.stdout + result.stderr).toBeUndefined();
      const output = result.stdout + result.stderr;
      expect(result.status, output.slice(-8000)).toBe(0);
    });
  }, 60000);
});
