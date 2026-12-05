import { cleanup, effect, safeArea, Scroll, signal, Text, untracked, View, windowSize, type GestureResponderEvent } from 'nsh';
import { NativeSheet } from './native-sheet';
import { NavPage } from './navigation-page';
import { t } from './i18n';
import { Icon } from './Icon';
import type { ChatTarget, Project } from './model';
import { app } from './state';
import { createProjectsController, createProjectsScroll, ProjectsTaskList, type TaskListViewport } from './projects';
import { OuterHeaderAction } from './outer-header';
import { createSessionSwitcherSelection, isSessionSwitcherTarget } from './session-switcher-actions';
import { createRemoteProjectsList, RemoteProjectCard } from './projects-remote-list';
import type { RemoteProjectDraftTarget, RemoteProjectSessionTarget } from './projects-remote-catalog';

interface SessionSwitcherActions {
  onOpenChat: (target: ChatTarget) => void;
  onNewSession?: (project?: Project, directory?: string, remote?: RemoteProjectDraftTarget) => void;
}

interface NativeSessionSwitcherProps extends SessionSwitcherActions {
  currentTarget?: ChatTarget;
  active: boolean;
  /** Pop this route only, never popToRoot/replace the retained Chat. */
  onClose: () => void;
}

export function NativeSessionSwitcherPage(props: NativeSessionSwitcherProps) {
  const controller = createProjectsController(() => props.active, true);
  effect(() => { if (controller.current()) untracked(() => { void controller.refresh(false); }); });
  return <NavPage title={t('mobile.sessions.sheet.title')} headerBackTitle="" hidesBottomBarWhenPushed class="flex-1 bg-background">
    <SessionSwitcherTasks {...props} controller={controller} close={next => { props.onClose(); next?.(); }} />
  </NavPage>;
}

const swipeIdleLimit = 1600;

export function createSessionSwitcherSheet(available: () => boolean, feedback?: (armed: boolean) => void) {
  const phase = signal<'closed' | 'tracking' | 'open' | 'closing'>('closed');
  const tracking = () => phase() === 'tracking';
  const open = () => phase() === 'open';
  const modal = () => open() || phase() === 'closing';
  let afterClose: (() => void) | undefined;
  let recovery: ReturnType<typeof setTimeout> | undefined;
  let lastSwipeMove = 0;
  let swipe: { finger: number; x: number; y: number; threshold: number; armed: boolean } | undefined;

  function close(next?: () => void) {
    if (!open()) return;
    afterClose = available() ? next : undefined;
    phase.set('closing');
  }

  function closed() {
    const next = afterClose;
    afterClose = undefined;
    phase.set('closed');
    if (available()) next?.();
  }

  function finish(event?: GestureResponderEvent) {
    const captured = swipe;
    if (!captured) return;
    const wasTracking = tracking();
    if (wasTracking && event) updateSwipe(event);
    const commit = wasTracking && !!event && captured.finger === event.identifier && captured.armed && available();
    if (captured.armed && !commit) feedback?.(false);
    swipe = undefined;
    clearTimeout(recovery);
    if (wasTracking) phase.set(commit ? 'open' : 'closed');
  }

  function updateSwipe(event: GestureResponderEvent) {
    if (!swipe || event.identifier !== swipe.finger) return;
    const distance = Math.max(0, swipe.x - event.pageX);
    const armed = swipe.armed;
    swipe.armed = armed ? distance >= swipe.threshold * .65
      : distance >= swipe.threshold && Math.abs(event.pageY - swipe.y) <= distance * .85;
    if (armed !== swipe.armed) feedback?.(swipe.armed);
  }

  function recoverSwipe() {
    const remaining = swipeIdleLimit - (performance.now() - lastSwipeMove);
    if (remaining > 0) recovery = setTimeout(recoverSwipe, remaining);
    else finish();
  }

  effect(() => {
    if (available()) return;
    untracked(() => { afterClose = undefined; finish(); close(); });
  });
  cleanup(() => { clearTimeout(recovery); swipe = undefined; afterClose = undefined; });

  return { open, tracking, modal, close, closed,
    transcript: {
      onTouchStart: (event: GestureResponderEvent) => {
        if (event.touches.length !== 1) { finish(); return; }
        if (!available() || phase() !== 'closed' || event.pointerType !== 'touch') return;
        swipe = { finger: event.identifier, x: event.pageX, y: event.pageY, threshold: Math.min(48, Math.max(32, windowSize().width * .12)), armed: false };
      },
      onMoveShouldSetResponder: (event: GestureResponderEvent) => {
        if (!swipe || !available() || event.identifier !== swipe.finger || event.touches.length !== 1) return false;
        const distance = swipe.x - event.pageX;
        const vertical = Math.abs(event.pageY - swipe.y);
        if (Math.max(Math.abs(distance), vertical) < 8) return false;
        if (distance >= 8 && vertical <= distance * .85) return true;
        swipe = undefined;
        return false;
      },
      onResponderGrant: (event: GestureResponderEvent) => {
        if (!swipe || !available() || phase() !== 'closed' || event.identifier !== swipe.finger) return false;
        phase.set('tracking');
        lastSwipeMove = performance.now();
        recovery = setTimeout(recoverSwipe, swipeIdleLimit);
        updateSwipe(event);
        return true;
      },
      onResponderMove: (event: GestureResponderEvent) => {
        if (!available() || event.touches.length !== 1) finish();
        else if (tracking()) {
          lastSwipeMove = performance.now();
          updateSwipe(event);
        }
      },
      onResponderRelease: finish,
      onResponderTerminate: () => finish(),
      onTouchCancel: () => finish(),
      onTouchEnd: (event: GestureResponderEvent) => {
        if (event.identifier === swipe?.finger && event.touches.length === 0) finish(event);
      },
    },
  };
}

export function NativeSessionSwitcherSheet(props: SessionSwitcherActions & {
  sheet: ReturnType<typeof createSessionSwitcherSheet>;
  currentTarget: ChatTarget;
}) {
  const { sheet } = props;
  const visited = signal(false);
  effect(() => { if (sheet.open()) visited.set(true); });
  return <If when={visited()}><SessionSwitcherPresentation {...props} /></If>;
}

function SessionSwitcherPresentation(props: Parameters<typeof NativeSessionSwitcherSheet>[0]) {
  const { sheet } = props;
  const controller = createProjectsController(sheet.open, true);
  effect(() => { if (controller.current()) untracked(() => { void controller.refresh(false); }); });
  return <NativeSheet testID="session-switcher-sheet" open={sheet.open()} detents={[.72, .98]} viewportDetents closeOnSwipe
    accessibilityLabel={t('mobile.sessions.sheet.title')} popupClass="bg-background rounded-t-3xl"
    onOpenChange={event => { if (!event.open) sheet.close(); }} onClose={sheet.closed}>
    <SessionSwitcherTasks {...props} controller={controller} active={sheet.open()} close={sheet.close} sheet />
  </NativeSheet>;
}

function SessionSwitcherTasks(props: SessionSwitcherActions & {
  controller: ReturnType<typeof createProjectsController>;
  currentTarget?: ChatTarget;
  active: boolean;
  close: (next?: () => void) => void;
  sheet?: boolean;
}) {
  const controller = props.controller;
  const current = () => props.active && controller.current();
  const remote = createRemoteProjectsList(() => props.active);
  const select = createSessionSwitcherSelection({ currentTarget: props.currentTarget, current, close: props.close, openChat: props.onOpenChat });
  const remoteActiveSession = () => {
    const target = props.currentTarget;
    return target?.kind === 'session' && target.remote ? { id: target.id, directory: target.directory, remote: target.remote } : undefined;
  };
  const remoteChatTarget = (target: RemoteProjectSessionTarget, remoteProject?: RemoteProjectDraftTarget): ChatTarget => ({
    kind: 'session', id: target.sessionId, title: target.title, directory: target.directory, remote: target, remoteProject,
  });
  const newRemoteSession = (draft: RemoteProjectDraftTarget) => {
    if (current()) props.close(() => props.onNewSession?.(draft.project, draft.directory, draft));
  };
  const scroll = createProjectsScroll();
  const viewport: TaskListViewport = { measure: scroll.measure };
  function add() {
    if (!current()) return;
    const source = props.currentTarget;
    if (source?.remote) {
      const entry = remote.entries().find(({ target, project }) => target?.hubId === source.remote?.hubId && target?.hostId === source.remote?.hostId
        && target?.instanceId === source.remote?.instanceId && target?.scopeGeneration === source.remote?.scopeGeneration && project.remoteProjectId === source.remoteProject?.project.id);
      const draft = entry && remote.draft(entry.key, source.directory);
      if (draft) newRemoteSession(draft);
      return;
    }
    const local = source?.kind === 'session' && !source.remote ? source : undefined;
    const owner = local && controller.projectOwnership().bySessionId.get(local.id);
    const project = owner && app.projects().find(project => project.id === owner.projectId);
    props.close(() => props.onNewSession?.(project, local?.directory));
  }
  return <View testID="session-switcher-content" class="flex-1">
    <View class="min-h-11 flex-row items-center px-4">
      <View class="flex-1"><If when={props.sheet}><Text role="header" class="text-base font-semibold text-foreground" style={{ numberOfLines: 1 }}>{t('mobile.sessions.sheet.title')}</Text></If></View>
      <If when={props.onNewSession}><OuterHeaderAction testID="session-switcher-new"
        accessibilityLabel={t('mobile.sessions.newChat')} onPress={add}><Icon name="add" size={20} /></OuterHeaderAction></If>
    </View>
    <Scroll testID="session-switcher-tasks" class="flex-1" ref={scroll.ref}
      onScroll={event => { scroll.onScroll(event); viewport.onScroll?.(event); }} onScrollDragStart={scroll.onScrollDragStart}
      onTouchStartCapture={scroll.onTouchStartCapture} scrollEventThrottle={16} scrollable={!scroll.dragging()}
      contentStyle={{ paddingBottom: safeArea().bottom + 12 }}>
      <View ref={scroll.contentRef} onLayout={scroll.onContentLayout}>
        <ProjectsTaskList controller={controller} active={props.active} filter="active" inset={0} viewport={viewport}
          hideEmpty={remote.entries().length > 0 || !remote.ready()} selected={target => isSessionSwitcherTarget(props.currentTarget, target)} onOpen={select} />
        <Each of={remote.orderedEntries()} key={entry => entry.key}>{entry => <RemoteProjectCard entry={entry()} list={remote} scroll={scroll}
          activeSession={remoteActiveSession()}
          onNewRemoteSession={props.onNewSession ? newRemoteSession : undefined}
          onOpenRemoteSession={(target, remoteProject) => {
            if (remoteProject) select(remoteChatTarget(target, remoteProject));
          }} />}</Each>
      </View>
    </Scroll>
  </View>;
}
