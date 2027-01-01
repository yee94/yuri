import { mount, signal, Text, View } from 'nsh';
import {
  DesktopUnifiedProjectHeaderRow,
  DesktopUnifiedSessionRow,
  DesktopUnifiedTaskCardRow,
  type DesktopSidebarRowEnv,
} from './desktop-sidebar-rows';
import { toLocalSessionRecord, toRemoteSessionRecord, type UnifiedProjectRecord } from './desktop-sidebar-model';
import { PINNED_SESSION_ORDER_SCOPE, TASK_SESSION_ORDER_SCOPE } from './session-order';

const remoteEntry = {
  key: 'hub:h1:rp1',
  online: true,
  host: { id: 'h1', name: 'dev@build-box', source: 'ssh' as const, state: 'connected' as const, instanceId: 'i1', available: true },
  target: { hubId: 'hub', hostId: 'h1', instanceId: 'i1' },
  project: { id: 'rp1', remoteProjectId: 'p1', hostId: 'h1', instanceId: 'i1', path: '/srv/app', label: 'Agent', remoteState: 'ok' as const },
};

const plainTask = toLocalSessionRecord({ id: 'local_plain', title: 'Local task', directory: '/local/repo', updated: 1000 });
const swarmTask = toLocalSessionRecord(
  Object.assign({ id: 'swarm_task', title: 'Swarm task', directory: '/local/repo', updated: 950 }, { sourceDeviceName: 'Mac Studio' }),
);
const remoteTask = toRemoteSessionRecord({
  entry: remoteEntry,
  row: { id: 'rem_task', title: 'Remote task', directory: '/srv/app', updated: 900, activity: 900, created: 800, workspaceId: null, archived: false, archivedAt: 0 },
  hostName: 'dev@build-box',
  projectLabel: 'Agent',
  online: true,
});

const plainPinned = toLocalSessionRecord({ id: 'pin_plain', title: 'Pinned local', directory: '/local/repo', updated: 1000 });
const remotePinned = toRemoteSessionRecord({
  entry: remoteEntry,
  row: { id: 'pin_rem', title: 'Pinned remote', directory: '/srv/app', updated: 900, activity: 900, created: 800, workspaceId: null, archived: false, archivedAt: 0 },
  hostName: 'dev@build-box',
  projectLabel: 'Agent',
  online: true,
  branch: 'feat/sync',
});

const localPlainProject: UnifiedProjectRecord = {
  id: 'proj_plain',
  label: 'Local Solo Repo',
  path: '/local/solo',
  sessionCount: 1,
  origin: { kind: 'local', project: { id: 'proj_plain', name: 'Local Solo Repo', path: '/local/solo' } },
};
const localSwarmProject: UnifiedProjectRecord = {
  id: 'proj_swarm_local',
  label: 'ai-works',
  path: '/local/ai-works',
  sessionCount: 3,
  origin: { kind: 'local', project: { id: 'proj_swarm_local', name: 'ai-works', path: '/local/ai-works' } },
};
const remoteHeaderProject: UnifiedProjectRecord = {
  id: 'proj_remote',
  label: 'Agent',
  path: '/srv/app',
  sessionCount: 1,
  origin: {
    kind: 'remote',
    entry: remoteEntry,
    hostName: 'dev@build-box',
    isSshHost: true,
    online: true,
    loading: false,
    hasMore: false,
    complete: true,
    status: {
      state: 'connected',
      tone: 'online',
      labelKey: 'remoteProjects.state.connected',
      online: true,
      unauthorized: false,
      unavailable: false,
      canRetry: false,
    },
  },
};

const plainTree = toLocalSessionRecord({ id: 'tree_plain', title: 'Tree local', directory: '/local/repo', updated: 1000 });
const swarmTree = toLocalSessionRecord(
  Object.assign({ id: 'tree_swarm', title: 'Tree swarm', directory: '/local/repo', updated: 950 }, { sourceDeviceName: 'Mac Studio' }),
);
const swarmTreeBranch = toLocalSessionRecord(
  Object.assign({ id: 'tree_swarm_branch', title: 'Tree swarm branch', directory: '/local/repo', updated: 900 }, { sourceDeviceName: 'Linux Dev' }),
);

mount(() => {
  const opened = signal('');
  const env: DesktopSidebarRowEnv = {
    alive: () => true,
    sidebarOpen: () => true,
    dragging: () => false,
    modHintsVisible: () => false,
    supportsHoverMask: false,
    canDragProjects: () => false,
    isProjectCollapsed: () => false,
    isActive: () => false,
    isBusy: () => false,
    isUnread: () => false,
    isPinned: key => key.includes('pin_'),
    isRenaming: () => false,
    slotNumber: () => null,
    blockingState: () => ({ hasPendingQuestion: false, hasPendingPermission: false }),
    runStartedAt: () => undefined,
    resolveTaskProjectLabel: item => item.projectLabel ?? 'Yuri',
    resolveTaskSubtitle: item => (item.branch ? { kind: 'branch', label: item.branch } : null),
    resolveTreeSubtitle: item => (item.sessionId === 'tree_swarm_branch' ? { kind: 'branch', label: 'main' } : null),
    acquireDirBranchProbe: () => undefined,
    formatTime: () => '2m',
    hoverActionMask: () => ({}),
    sessionOverlayMask: () => ({}),
    rowDragHandlers: () => ({}),
    dropEdgeFor: () => null,
    cancelDrag: () => {},
    consumeDragClick: () => false,
    onToggleProject: () => {},
    onNewProjectSession: () => {},
    onReconnectProject: () => {},
    onShowProjectMenu: () => {},
    onShowMoreProject: () => {},
    onShowFewerProject: () => {},
    onOpenSession: item => opened.set(item.sessionId),
    onToggleSessionPin: () => {},
    onArchiveSession: () => {},
    onShowSessionMenu: () => {},
    resolveHoverDetails: (item, opts) => ({
      sessionId: item.sessionId,
      title: item.title,
      time: opts.time,
      project: undefined,
      projectLabel: opts.projectLabel,
      isMultiPathWorkspace: false,
      branchDisplay: opts.branch ?? null,
      pathLines: [item.directory],
      hostLabel: item.sourceDeviceName ?? null,
      model: null,
    }),
    renderProjectIcon: () => <View style={{ width: 14, height: 14 }} />,
    renderSessionProjectBadge: () => <View style={{ width: 13, height: 13 }} />,
    renderHoverProjectBadge: () => <View style={{ width: 14, height: 14 }} />,
    renderInlineRename: () => <View />,
    renderSlotBadge: () => <View />,
    renderRunElapsed: () => <View />,
  };

  const swarmEnv: DesktopSidebarRowEnv = {
    ...env,
    localProjectHostBadge: () => ({ label: '本机', tooltip: 'MacBook Pro · 本机' }),
  };

  return (
    <View class="flex-1 bg-background" style={{ width: 272, padding: 8 }}>
      <Text testID="opened-session">{opened()}</Text>
      <View testID="wrap-proj-plain"><DesktopUnifiedProjectHeaderRow project={() => localPlainProject} rowKey={() => 'proj:proj_plain'} env={env} /></View>
      <View testID="wrap-proj-local-swarm"><DesktopUnifiedProjectHeaderRow project={() => localSwarmProject} rowKey={() => 'proj:proj_swarm_local'} env={swarmEnv} /></View>
      <View testID="wrap-proj-remote"><DesktopUnifiedProjectHeaderRow project={() => remoteHeaderProject} rowKey={() => 'proj:proj_remote'} env={swarmEnv} /></View>
      <View testID="wrap-task-local"><DesktopUnifiedTaskCardRow item={() => plainTask} rowKey={() => 'task:local_plain'} dragScope={() => TASK_SESSION_ORDER_SCOPE} env={env} /></View>
      <View testID="wrap-task-swarm"><DesktopUnifiedTaskCardRow item={() => swarmTask} rowKey={() => 'task:swarm_task'} dragScope={() => TASK_SESSION_ORDER_SCOPE} env={env} /></View>
      <View testID="wrap-task-remote"><DesktopUnifiedTaskCardRow item={() => remoteTask} rowKey={() => 'task:rem_task'} dragScope={() => TASK_SESSION_ORDER_SCOPE} env={env} /></View>
      <View testID="wrap-pin-local"><DesktopUnifiedSessionRow item={() => plainPinned} depth={() => 0} rowKey={() => 'pin:pin_plain'} dragScope={() => PINNED_SESSION_ORDER_SCOPE} env={env} /></View>
      <View testID="wrap-pin-remote"><DesktopUnifiedSessionRow item={() => remotePinned} depth={() => 0} rowKey={() => 'pin:pin_rem'} dragScope={() => PINNED_SESSION_ORDER_SCOPE} env={env} /></View>
      <View testID="wrap-tree-local"><DesktopUnifiedSessionRow item={() => plainTree} depth={() => 1} rowKey={() => 'ses:tree_plain'} dragScope={() => 'project:p1'} env={env} /></View>
      <View testID="wrap-tree-swarm"><DesktopUnifiedSessionRow item={() => swarmTree} depth={() => 1} rowKey={() => 'ses:tree_swarm'} dragScope={() => 'project:p1'} env={env} /></View>
      <View testID="wrap-tree-swarm-branch"><DesktopUnifiedSessionRow item={() => swarmTreeBranch} depth={() => 1} rowKey={() => 'ses:tree_swarm_branch'} dragScope={() => 'project:p1'} env={env} /></View>
    </View>
  );
});
