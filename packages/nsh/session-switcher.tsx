import { cleanup, effect, safeArea, Scroll, signal, Text, untracked, View, windowSize, type GestureResponderEvent } from 'nsh';
import { NativeSheet } from './native-sheet';
import { NavPage } from './navigation-page';
import { t } from './i18n';
import { Icon } from './Icon';
import { createTimeout } from './kit';
import type { ChatTarget, Project, Session } from './model';
import { app, swarmStatus } from './state';
import { createProjectsController, createProjectsScroll, ProjectsTaskList, type TaskListViewport } from './projects';
import type { SessionSourceDisplayContext } from './session-source-device';
import { OuterHeaderAction } from './outer-header';
import { createSessionSwitcherSelection, isSessionSwitcherTarget } from './session-switcher-actions';
import { createRemoteProjectsList, RemoteProjectCard } from './projects-remote-list';
import type { RemoteProjectDraftTarget, RemoteProjectSessionTarget } from './projects-remote-catalog';
import { isSwarmRemoteTarget } from './swarm-catalog-client';
import { isMobileSwarmSelected } from './mobile-swarm-home';

interface SessionSwitcherActions {
  onOpenChat: (target: ChatTarget) => void;
  onNewSession?: (project?: Project, directory?: string, remote?: RemoteProjectDraftTarget) => void;
  sourceDeviceContext?: () => SessionSourceDisplayContext | undefined;
  verifiedDeviceNames?: () => ReadonlyMap<string, string> | null | undefined;
  resolveSourceDeviceName?: (session: Session) => string | undefined;
}
interface NativeSessionSwitcherProps extends SessionSwitcherActions { currentTarget?: ChatTarget; active: boolean; /** Pop this route only, never popToRoot/replace the retained Chat. */ onClose: () => void }

function useSwitcherController(active: () => boolean) {
  const swarmSelected = () => isMobileSwarmSelected(typeof swarmStatus === 'function' ? swarmStatus() : null);
  const controller = createProjectsController(() => active() && !swarmSelected(), true);
  effect(() => { if (controller.current()) untracked(() => { void controller.refresh(false); }); });
  return controller;
}

export function NativeSessionSwitcherPage(props: NativeSessionSwitcherProps) {
  const controller = useSwitcherController(() => props.active);
  return <NavPage title={t('mobile.sessions.sheet.title')} headerBackTitle="" hidesBottomBarWhenPushed class="flex-1 bg-background"><SessionSwitcherTasks {...props} controller={controller} close={next => { props.onClose(); next?.(); }} /></NavPage>;
}

const swipeIdleLimit = 1600;
export function createSessionSwitcherSheet(available: () => boolean, feedback?: (armed: boolean) => void) {
  const phase = signal<'closed' | 'tracking' | 'open' | 'closing'>('closed'), recovery = createTimeout();
  const tracking = () => phase() === 'tracking', open = () => phase() === 'open', modal = () => open() || phase() === 'closing';
  let afterClose: (() => void) | undefined, lastSwipeMove = 0, swipe: { finger: number; x: number; y: number; threshold: number; armed: boolean } | undefined;

  const close = (next?: () => void) => { if (!open()) return; afterClose = available() ? next : undefined; phase.set('closing'); };
  const closed = () => { const next = afterClose; afterClose = undefined; phase.set('closed'); if (available()) next?.(); };
  const updateSwipe = (e: GestureResponderEvent) => {
    if (!swipe || e.identifier !== swipe.finger) return;
    const dist = Math.max(0, swipe.x - e.pageX), armed = swipe.armed;
    swipe.armed = armed ? dist >= swipe.threshold * .65 : dist >= swipe.threshold && Math.abs(e.pageY - swipe.y) <= dist * .85;
    if (armed !== swipe.armed) feedback?.(swipe.armed);
  };
  const finish = (e?: GestureResponderEvent) => {
    const captured = swipe; if (!captured) return;
    const wasTracking = tracking();
    if (wasTracking && e) updateSwipe(e);
    const commit = wasTracking && !!e && captured.finger === e.identifier && captured.armed && available();
    if (captured.armed && !commit) feedback?.(false);
    swipe = undefined; recovery.clear();
    if (wasTracking) phase.set(commit ? 'open' : 'closed');
  };
  const recoverSwipe = () => { const rem = swipeIdleLimit - (performance.now() - lastSwipeMove); if (rem > 0) recovery.schedule(recoverSwipe, rem); else finish(); };

  effect(() => { if (!available()) untracked(() => { afterClose = undefined; finish(); close(); }); });
  cleanup(() => { swipe = undefined; afterClose = undefined; });

  return {
    open, tracking, modal, close, closed,
    transcript: {
      onTouchStart(e: GestureResponderEvent) {
        if (e.touches.length !== 1) { finish(); return; }
        if (available() && phase() === 'closed' && e.pointerType === 'touch') swipe = { finger: e.identifier, x: e.pageX, y: e.pageY, threshold: Math.min(48, Math.max(32, windowSize().width * .12)), armed: false };
      },
      onMoveShouldSetResponder(e: GestureResponderEvent) {
        if (!swipe || !available() || e.identifier !== swipe.finger || e.touches.length !== 1) return false;
        const dist = swipe.x - e.pageX, vert = Math.abs(e.pageY - swipe.y);
        if (Math.max(Math.abs(dist), vert) < 8) return false;
        if (dist >= 8 && vert <= dist * .85) return true;
        swipe = undefined; return false;
      },
      onResponderGrant(e: GestureResponderEvent) {
        if (!swipe || !available() || phase() !== 'closed' || e.identifier !== swipe.finger) return false;
        phase.set('tracking'); lastSwipeMove = performance.now(); recovery.schedule(recoverSwipe, swipeIdleLimit); updateSwipe(e); return true;
      },
      onResponderMove(e: GestureResponderEvent) { if (!available() || e.touches.length !== 1) finish(); else if (tracking()) { lastSwipeMove = performance.now(); updateSwipe(e); } },
      onResponderRelease: finish, onResponderTerminate: () => finish(), onTouchCancel: () => finish(),
      onTouchEnd: (e: GestureResponderEvent) => { if (e.identifier === swipe?.finger && e.touches.length === 0) finish(e); },
    },
  };
}

export function NativeSessionSwitcherSheet(props: SessionSwitcherActions & { sheet: ReturnType<typeof createSessionSwitcherSheet>; currentTarget: ChatTarget }) {
  const visited = signal(false);
  effect(() => { if (props.sheet.open()) visited.set(true); });
  return <If when={visited()}>{() => {
    const controller = useSwitcherController(props.sheet.open);
    return <NativeSheet testID="session-switcher-sheet" open={props.sheet.open()} detents={[.72, .98]} viewportDetents closeOnSwipe accessibilityLabel={t('mobile.sessions.sheet.title')} popupClass="bg-background rounded-t-3xl" onOpenChange={e => { if (!e.open) props.sheet.close(); }} onClose={props.sheet.closed}>
      <SessionSwitcherTasks {...props} controller={controller} active={props.sheet.open()} close={props.sheet.close} sheet />
    </NativeSheet>;
  }}</If>;
}

function SessionSwitcherTasks(props: SessionSwitcherActions & { controller: ReturnType<typeof createProjectsController>; currentTarget?: ChatTarget; active: boolean; close: (next?: () => void) => void; sheet?: boolean }) {
  const { controller } = props;
  const remote = createRemoteProjectsList(() => props.active), scroll = createProjectsScroll(), viewport: TaskListViewport = { measure: scroll.measure };
  const current = () => props.active && (controller.current() || remote.current());
  const select = createSessionSwitcherSelection({ currentTarget: props.currentTarget, current, close: props.close, openChat: props.onOpenChat });
  const remoteActive = () => props.currentTarget?.kind === 'session' && props.currentTarget.remote ? { id: props.currentTarget.id, directory: props.currentTarget.directory, remote: props.currentTarget.remote } : undefined;
  const newRemote = (draft: RemoteProjectDraftTarget) => { if (current()) props.close(() => props.onNewSession?.(draft.project, draft.directory, draft)); };

  function add() {
    if (!current()) return;
    const src = props.currentTarget;
    if (src?.remote) {
      const swarmSrc = isSwarmRemoteTarget(src.remote);
      const entry = remote.entries().find(({ target, project }) =>
        target?.hubId === src.remote?.hubId &&
        target?.hostId === src.remote?.hostId &&
        target?.instanceId === src.remote?.instanceId &&
        (swarmSrc || target?.scopeGeneration === src.remote?.scopeGeneration) &&
        (!src.remoteProject?.project.id || project.remoteProjectId === src.remoteProject.project.id || project.id === src.remoteProject.project.id),
      );
      const draft = entry && remote.draft(entry.key, src.directory);
      if (draft) newRemote(draft);
      return;
    }
    if (remote.swarmOnly?.()) {
      const firstEntry = remote.orderedEntries()[0];
      const draft = firstEntry && remote.draft(firstEntry.key);
      if (draft) newRemote(draft);
      return;
    }
    const local = src?.kind === 'session' && !src.remote ? src : undefined, owner = local && controller.projectOwnership().bySessionId.get(local.id);
    props.close(() => props.onNewSession?.(owner && app.projects().find(p => p.id === owner.projectId), local?.directory));
  }

  return <View testID="session-switcher-content" class="flex-1">
    <View class="min-h-11 flex-row items-center px-4">
      <View class="flex-1"><If when={props.sheet}><Text role="header" class="text-base font-semibold text-foreground" style={{ numberOfLines: 1 }}>{t('mobile.sessions.sheet.title')}</Text></If></View>
      <If when={props.onNewSession}><OuterHeaderAction testID="session-switcher-new" accessibilityLabel={t('mobile.sessions.newChat')} onPress={add}><Icon name="add" size={20} /></OuterHeaderAction></If>
    </View>
    <Scroll testID="session-switcher-tasks" class="flex-1" ref={scroll.ref} onScroll={e => { scroll.onScroll(e); viewport.onScroll?.(e); }} onScrollDragStart={scroll.onScrollDragStart} onTouchStartCapture={scroll.onTouchStartCapture} scrollEventThrottle={16} scrollable={!scroll.dragging()} contentStyle={{ paddingBottom: safeArea().bottom + 12 }}>
      <View ref={scroll.contentRef} onLayout={scroll.onContentLayout}>
        <If when={remote.swarmOnly?.() !== true}><ProjectsTaskList controller={controller} active={props.active} filter="active" inset={0} viewport={viewport} scroll={scroll} hideEmpty={remote.entries().length > 0 || !remote.ready()} selected={target => isSessionSwitcherTarget(props.currentTarget, target)} onOpen={select} sourceDeviceContext={props.sourceDeviceContext} verifiedDeviceNames={props.verifiedDeviceNames} resolveSourceDeviceName={props.resolveSourceDeviceName} /></If>
        <If when={remote.swarmOnly?.() === true && remote.orderedEntries().length === 0 && (remote.swarmPhase?.() === 'loading' || remote.swarmPhase?.() === 'syncing')}>
          <View testID="session-switcher-swarm-syncing" class="items-center justify-center px-6 py-12">
            <Text role="header" class="text-center text-sm font-semibold text-foreground">{t('settings.swarm.sync.joinLoading')}</Text>
          </View>
        </If>
        <If when={remote.swarmOnly?.() === true && remote.orderedEntries().length === 0 && remote.swarmPhase?.() === 'offline'}>
          <View testID="session-switcher-swarm-offline" class="items-center justify-center px-6 py-12">
            <Text role="header" class="text-center text-sm font-semibold text-foreground">{t('remoteProjects.state.offline')}</Text>
            <Text class="mt-1.5 text-center text-xs text-muted-foreground">{t('settings.swarm.sync.joinWaiting')}</Text>
          </View>
        </If>
        <Each of={remote.orderedEntries()} key={e => e.key}>{entry => <RemoteProjectCard entry={entry()} list={remote} scroll={scroll} activeSession={remoteActive()} onNewRemoteSession={props.onNewSession ? newRemote : undefined} onOpenRemoteSession={(target: RemoteProjectSessionTarget, remoteProject?: RemoteProjectDraftTarget) => { if (remoteProject) select({ kind: 'session', id: target.sessionId, title: target.title, directory: target.directory, remote: target, remoteProject }); }} />}</Each>
      </View>
    </Scroll>
  </View>;
}
