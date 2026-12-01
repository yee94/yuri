import { computed, effect, Scroll, signal, Text, untracked, View, type ScrollRef } from 'nsh';
import { Button } from 'nsh/base';
import { resolveMobileSessionIndicator } from '../ui/src/mobile/projects/mobileSessionIndicator';
import { formatRelativeShort } from '../ui/src/lib/time-format-core';
import { getWorkspacePaths } from '../ui/src/lib/workspacePaths';
import { Icon } from './Icon';
import { t } from './i18n';
import { nameOf, type ChatTarget, type Project } from './model';
import { createProjectsController } from './projects';
import { readProjectsBlocking } from './projects-attention-blocking';
import { createRemoteProjectsList } from './projects-remote-list';
import { ProjectsTaskCard } from './projects-task-card';
import { createSessionSwitcherSelection, isSessionSwitcherTarget } from './session-switcher-actions';
import { app, sessionWork } from './state';

export interface SessionSwitcherActions {
  onOpenChat: (target: ChatTarget) => void;
  onOpenSearch?: () => void;
  onNewSession?: (project?: Project, directory?: string) => void;
}

const all = 'all', pinned = 'pinned', pageSize = 30;
const localKey = (id: string) => `local:${id}`;
const remoteKey = (key: string) => `remote:${key}`;
const directoryName = (directory: string) => nameOf(directory.replace(/\\/g, '/'));

export function SessionSwitcherList(props: SessionSwitcherActions & {
  currentTarget?: ChatTarget;
  active: boolean;
  interactive: boolean;
  bottomInset: number;
  onClose: () => void;
  onDismiss?: () => void;
}) {
  const controller = createProjectsController(() => props.active);
  const remote = createRemoteProjectsList(() => props.active);
  effect(() => { if (controller.current()) untracked(() => { void controller.refresh(false); }); });
  const current = () => props.interactive && controller.current();
  const select = createSessionSwitcherSelection({ currentTarget: props.currentTarget, current, close: props.onClose, openChat: props.onOpenChat });
  const projectByID = computed(() => new Map(app.projects().map(project => [project.id, project])));
  const projectForSession = (id: string) => projectByID().get(controller.projectOwnership().bySessionId.get(id)?.projectId ?? '');
  const pins = computed(() => new Set(controller.pins()));
  const remoteProjects = computed(() => remote.entries().map(entry => ({
    key: remoteKey(entry.key), entry,
    label: `${entry.project.label || directoryName(entry.project.path)} · ${entry.host?.name ?? entry.project.hostId}`,
  })));
  const tabs = computed(() => [
    { key: all, label: t('chat.modelControls.modeValue.all') },
    ...(pins().size ? [{ key: pinned, label: t('sessions.sidebar.session.actions.pinned') }] : []),
    ...app.projects().map(project => ({ key: localKey(project.id), label: project.name })),
    ...remoteProjects(),
  ]);
  const filter = signal(all), limit = signal(pageSize);
  const selected = computed(() => tabs().some(tab => tab.key === filter()) ? filter() : all);
  const selectedRemote = computed(() => remoteProjects().find(project => project.key === selected()));
  const remoteState = computed(() => { const project = selectedRemote(); return project && remote.state(project.entry.key); });
  let scroll: ScrollRef | undefined;
  function selectTab(key: string) {
    if (!props.interactive || key === selected()) return;
    filter.set(key);
    limit.set(pageSize);
    scroll?.scrollTo({ y: 0, animated: false });
  }

  const unreadBySession = computed(() => controller.attention().unseenBySession);
  const blockingByDirectory = computed(() => controller.attention().blockingByDirectory);
  const running = computed(() => new Set([...controller.running(), ...sessionWork().running]));
  const localRows = computed(() => controller.sessions().map(row => {
    const project = projectForSession(row.id);
    const blocking = readProjectsBlocking(blockingByDirectory(), row.directory, row.id);
    const unread = (unreadBySession()[row.id] ?? 0) > 0, isRunning = running().has(row.id);
    const target: ChatTarget = { kind: 'session', id: row.id, title: row.title, directory: row.directory };
    return { kind: 'local' as const, key: JSON.stringify([row.id, row.directory]), row, target, project, unread,
      pinned: pins().has(row.id), updated: row.activity ?? row.updated,
      priority: blocking.hasPendingQuestion || blocking.hasPendingPermission ? 2 : Number(isRunning || unread),
      indicator: resolveMobileSessionIndicator({ ...blocking, running: isRunning, unread }) };
  }));
  const rows = computed(() => {
    const key = selected();
    const local = key === all ? localRows() : key === pinned ? localRows().filter(row => row.pinned)
      : selectedRemote() ? [] : localRows().filter(row => row.project && localKey(row.project.id) === key);
    const remoteRows = remoteProjects().filter(project => key === all || project.key === key).flatMap(({ entry, label }) => {
      const state = remote.state(entry.key);
      return state.rows.map(row => ({ kind: 'remote' as const, key: JSON.stringify([entry.key, row.id, row.directory]), entry, label, row,
        target: { kind: 'session', id: row.id, title: row.title, directory: row.directory, remote: entry.target } satisfies ChatTarget,
        updated: row.updated, priority: 0, online: state.online }));
    });
    return [...local, ...remoteRows].sort((a, b) => b.priority - a.priority || b.updated - a.updated);
  });
  const visible = computed(() => rows().slice(0, limit()));
  const showMore = () => rows().length > limit() || (remoteState()?.online && remoteState()?.hasMore);
  function more() {
    if (!current()) return;
    if (rows().length > limit()) { limit.set(limit() + pageSize); return; }
    const project = selectedRemote();
    if (project && remoteState()?.hasMore) void remote.more(project.entry.key);
  }
  function startDraft() {
    if (!current() || selectedRemote()) return;
    const source = props.currentTarget;
    const filtered = app.projects().find(project => localKey(project.id) === selected());
    const localSource = source?.kind === 'session' && !source.remote ? source : undefined;
    const sourceProject = localSource && projectForSession(localSource.id);
    const project = filtered ?? sourceProject;
    const directory = filtered && filtered.id !== sourceProject?.id ? undefined : localSource?.directory;
    props.onClose();
    props.onNewSession?.(project, directory);
  }
  function open(item: ReturnType<typeof rows>[number]) {
    if (!current()) return;
    if (item.kind === 'local') {
      controller.markViewed(item.row.id);
      select(item.target);
      return;
    }
    const target = remote.open(item.entry.key, item.row);
    if (target) {
      const { sessionId, title, directory, hubId, hostId, instanceId, scopeGeneration } = target;
      select({ kind: 'session', id: sessionId, title, directory, remote: { hubId, hostId, instanceId, scopeGeneration } });
    }
  }

  return <View testID="session-switcher-content" class="flex-1 bg-background">
    <View class="min-h-11 flex-row items-center px-4">
      <View class="flex-1"><If when={props.onDismiss}><Text role="header" class="text-base font-semibold text-foreground" style={{ numberOfLines: 1 }}>{t('mobile.sessions.sheet.title')}</Text></If></View>
      <If when={props.onOpenSearch}><Button testID="session-switcher-search" class="size-11 items-center justify-center rounded-full active:bg-accent"
        accessibilityLabel={t('mobile.sessions.searchAria')} onPress={() => { if (current()) props.onOpenSearch?.(); }}><Icon name="search" size={18} /></Button></If>
      <If when={props.onNewSession && !selectedRemote()}><Button testID="session-switcher-new" class="size-11 items-center justify-center rounded-full active:bg-accent"
        accessibilityLabel={t('mobile.sessions.newChat')} onPress={startDraft}><Icon name="add" size={20} /></Button></If>
      <If when={props.onDismiss}><Button testID="session-switcher-close" class="size-11 items-center justify-center rounded-full active:bg-accent"
        accessibilityLabel={t('mobile.surface.closeAria')} onPress={props.onDismiss}><Icon name="close" size={20} /></Button></If>
    </View>
    <If when={tabs().length > 1}><Scroll horizontal testID="session-switcher-tabs" class="h-12 shrink-0" scrollbar={false}
      contentStyle={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16 }}>
      <Each of={tabs()} key={tab => tab.key}>{tab => <Button testID={`session-switcher-tab-${tab().key}`} selected={selected() === tab().key}
        accessibilityLabel={tab().label} class={`min-h-9 shrink-0 justify-center rounded-full border px-3 active:bg-accent ${selected() === tab().key ? 'border-transparent bg-accent' : 'border-border'}`}
        onPress={() => selectTab(tab().key)}>
        <Text class={`text-sm ${selected() === tab().key ? 'font-medium text-foreground' : 'text-muted-foreground'}`} style={{ maxWidth: 240, numberOfLines: 1 }}>{tab().label}</Text>
      </Button>}</Each>
    </Scroll></If>
    <Scroll testID="session-switcher-tasks" class="flex-1" ref={view => { scroll = view; }} contentStyle={{ paddingBottom: props.bottomInset + 12 }}>
      <If when={!!remoteState() && !remoteState()?.online}>
        <Text class="px-4 py-3 text-sm text-muted-foreground">{t('remoteProjects.host-unavailable')}</Text>
      </If>
      <Each of={visible()} key={item => item.key}>{item => {
        const local = () => { const value = item(); return value.kind === 'local' ? value : undefined; };
        const project = () => local()?.project;
        const branch = () => { const value = local(); return value ? controller.branchLabel(value.row) ?? undefined : undefined; };
        const pathLabel = () => project()?.path === item().row.directory ? undefined : directoryName(item().row.directory);
        const label = () => { const value = item(); return value.kind === 'remote' ? value.label : value.project?.name || t('sessions.sidebar.task.unassigned'); };
        const enabled = () => { const value = item(); return current() && (value.kind === 'local' || value.online); };
        return <ProjectsTaskCard id={item().kind === 'local' ? item().row.id : item().key} identity={item().key}
          title={item().row.title || t('mobile.sessions.untitled')} project={label()} projectMark={project()} projectIcon={project()?.icon} projectColor={project()?.color}
          multiPath={getWorkspacePaths(project()).length > 1} branch={branch()} pathLabel={pathLabel()} activity={item().updated > 0 ? formatRelativeShort(item().updated) : ''}
          startedAt={local() ? sessionWork().runStartedAt.get(item().row.id) : undefined} indicator={local()?.indicator ?? 'idle'}
          unread={!!local()?.unread} pinned={!!local()?.pinned} current={enabled()} selected={isSessionSwitcherTarget(props.currentTarget, item().target)} onSelect={() => open(item())} />;
      }}</Each>
      <If when={!selectedRemote() && !!controller.error() || remoteState()?.online && !remoteState()?.loading && !remoteState()?.complete && !remoteState()?.hasMore}>
        <Button testID="session-switcher-retry" class="min-h-11 items-center justify-center" disabled={!current() || controller.loading()}
          onPress={() => { if (current()) void (selectedRemote() ? remote.refresh() : controller.refresh()); }}><Text class="text-sm text-foreground">{t('layout.browserProvider.retry')}</Text></Button>
      </If>
      <If when={rows().length === 0}>
        <If when={selectedRemote() ? remoteState()?.loading : controller.loading() || (!controller.indexReady() && !controller.error()) || selected() === all && !remote.ready()}
          else={<If when={selectedRemote() ? remoteState()?.online && remoteState()?.complete : controller.indexReady() && !controller.error()}>
            <Text class="px-4 py-6 text-center text-sm text-muted-foreground">{t(selected() === all || selected() === pinned ? 'mobile.sessions.empty' : 'chat.mobileStatus.noSessionsInProject')}</Text>
          </If>}><Text class="px-4 py-6 text-center text-sm text-muted-foreground">{t('common.loading')}</Text></If>
      </If>
      <If when={showMore()}><Button testID="session-switcher-more" class="min-h-11 items-center justify-center" disabled={!current() || !!remoteState()?.loading} onPress={more}>
        <Text class="text-sm text-foreground">{t('sessions.sidebar.group.showMore')}</Text>
      </Button></If>
    </Scroll>
  </View>;
}
