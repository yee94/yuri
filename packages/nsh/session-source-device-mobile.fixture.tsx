import { mount, signal, Text, View } from 'nsh';
import { ProjectsTaskCard } from './projects-task-card';
import { ProjectsPinnedSubtitle } from './projects-task-presentation';
import { t } from './i18n';
import { RemoteProjectCard } from './projects-remote-list';

const entry = {
  key: 'hub:h1:rp1',
  online: true,
  host: { id: 'h1', name: 'dev@build-box', source: 'ssh' as const, state: 'connected' as const, instanceId: 'i1', available: true },
  target: { hubId: 'hub', hostId: 'h1', instanceId: 'i1' },
  project: { id: 'rp1', remoteProjectId: 'p1', hostId: 'h1', instanceId: 'i1', path: '/srv/app', label: 'Agent', remoteState: 'ok' as const },
};

const remotePinnedRow = {
  id: 'rem_pin_1',
  title: 'Remote pinned',
  directory: '/srv/app',
  updated: 1000,
  activity: 1000,
  created: 900,
  workspaceId: null,
  archived: false,
  archivedAt: 0,
  branch: 'feat/sync',
};

const remoteTreeRows = [
  {
    id: 'rem_tree_same',
    title: 'Same host session',
    directory: '/srv/app',
    updated: 1000,
    activity: 1000,
    created: 900,
    workspaceId: null,
    archived: false,
    archivedAt: 0,
    hasChildren: false,
  },
  {
    id: 'rem_tree_diff',
    title: 'Other device session',
    directory: '/srv/app',
    updated: 950,
    activity: 950,
    created: 850,
    workspaceId: null,
    archived: false,
    archivedAt: 0,
    hasChildren: false,
    sourceDeviceName: 'GPU Box',
  },
];

const remoteState = {
  rows: remoteTreeRows,
  taskRows: [remotePinnedRow],
  summary: {
    hubId: 'hub',
    hostId: 'h1',
    stale: false,
    revision: 1,
    pinnedSessionIds: ['rem_pin_1'],
    unread: { revision: 1, sessions: {} },
    directories: [{ directory: '/srv/app', lastSyncedAt: 1, sessions: [] }],
  },
  paths: ['/srv/app'],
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
  checkout: () => ({ projectDirectory: '/srv/app', directory: '/srv/app', path: '/srv/app', branch: 'feat/sync', linked: false }),
  draft: () => undefined,
  search: async () => [],
  ready: () => true,
  open: () => undefined,
  reconnect: async () => {},
  captureProjectClose: () => async () => {},
};

mount(() => {
  const picked = signal('');
  return (
    <View class="flex-1 bg-background" style={{ width: 390, padding: 8 }}>
      <Text testID="picked-mobile">{picked()}</Text>
      <View testID="wrap-mob-plain">
        <ProjectsTaskCard
          id="mob_plain"
          identity="active:mob_plain:false"
          title="Plain mobile task"
          project="Yuri"
          activity="2m"
          indicator="idle"
          unread={false}
          pinned={false}
          current
          onSelect={() => picked.set('mob_plain')}
        />
      </View>
      <View testID="wrap-mob-swarm">
        <ProjectsTaskCard
          id="mob_swarm"
          identity="active:mob_swarm:false"
          title="Swarm mobile task"
          project="Yuri"
          sourceDeviceName="Mac Studio"
          activity="2m"
          indicator="idle"
          unread={false}
          pinned={false}
          current
          onSelect={() => picked.set('mob_swarm')}
        />
      </View>
      <View testID="wrap-mob-rem">
        <ProjectsTaskCard
          id="mob_rem"
          identity="active:mob_rem:false"
          title="Remote mobile task"
          project="Agent"
          remoteHostName="Svrkit C++"
          sourceDeviceName="Svrkit C++"
          activity="2m"
          indicator="idle"
          unread={false}
          pinned={false}
          current
          onSelect={() => picked.set('mob_rem')}
        />
      </View>
      <View testID="wrap-mob-dedup">
        <ProjectsTaskCard
          id="mob_dedup"
          identity="active:mob_dedup:false"
          title="Legacy remote label task"
          project="Agent · Svrkit C++"
          remoteHostName="Svrkit C++"
          sourceDeviceName="Svrkit C++"
          activity="2m"
          indicator="idle"
          unread={false}
          pinned={false}
          current
          onSelect={() => picked.set('mob_dedup')}
        />
      </View>
      <View style={{ width: 268 }}>
        <View testID="wrap-wide-plain">
          <ProjectsTaskCard
            sidebar
            id="wide_plain"
            identity="active:wide_plain:false"
            title="Wide plain"
            project="Yuri"
            activity="2m"
            indicator="idle"
            unread={false}
            pinned={false}
            current
            onSelect={() => {}}
          />
        </View>
        <View testID="wrap-wide-swarm">
          <ProjectsTaskCard
            sidebar
            id="wide_swarm"
            identity="active:wide_swarm:false"
            title="Wide swarm"
            project="Yuri"
            sourceDeviceName="Linux Dev"
            activity="2m"
            indicator="idle"
            unread={false}
            pinned={false}
            current
            onSelect={() => {}}
          />
        </View>
      </View>
      <View testID="wrap-pin-sub-plain">
        <ProjectsPinnedSubtitle sessionID="pin_loc" projectLabel="Yuri" checkout={{ kind: 'branch', label: 'main' }} sourceDeviceName={t('settings.swarm.devices.thisDevice')} />
      </View>
      <View testID="wrap-pin-sub-swarm">
        <ProjectsPinnedSubtitle
          sessionID="pin_swarm"
          projectLabel="Yuri"
          checkout={{ kind: 'branch', label: 'main' }}
          sourceDeviceName={t('settings.swarm.devices.thisDevice')}
        />
      </View>
      <View testID="wrap-rem-pinned">
        <RemoteProjectCard
          entry={entry as never}
          list={remoteList as never}
          taskRow={remotePinnedRow}
          compact
          first
          divider={false}
          onOpenRemoteSession={() => {}}
        />
      </View>
      <View testID="wrap-rem-tree">
        <RemoteProjectCard
          entry={entry as never}
          list={remoteList as never}
          onOpenRemoteSession={() => {}}
        />
      </View>
    </View>
  );
});
