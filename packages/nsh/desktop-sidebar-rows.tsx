import { cleanup, computed, effect, Text, View, type JSX, type Point, type PressEvent, type ViewStyle } from 'nsh';
import { Button } from 'nsh/base';
import {
  DESKTOP_BTN_TRANSITION,
  DesktopBusyRing,
} from './desktop-motion';
import type { DesktopSessionHoverModel } from './desktop-session-hover-core';
import { createSessionHoverCardController, DesktopSessionHoverCard } from './desktop-session-hover';
import type { DesktopDragDropEdge } from './desktop-sidebar-drag';
import {
  compactRemoteHostName,
  type DesktopSidebarSessionSubtitle,
  type UnifiedProjectRecord,
  type UnifiedSessionRecord,
} from './desktop-sidebar-model';
import {
  desktopColorWithAlpha,
  desktopGlassTaskCardHoverBg,
  desktopGlassTaskCardStyle,
  desktopPalette,
} from './desktop-theme';
import { Icon } from './Icon';
import { SidebarTaskHostIcon } from './sidebar-task-host-icon';
import { t } from './i18n';
import { createStore } from './kit';
import { projectChevronStyle } from './projects-collapsible';
import { PINNED_SESSION_ORDER_SCOPE } from './session-order';
import { normalizeSourceDeviceName } from './session-source-device';
import { createSessionTitleGeneratingSignal } from './session-title-generation';
import { NativeShimmerText } from './text-motion';

function smallActionBtnStyle(): ViewStyle {
  return {
    width: 20,
    height: 20,
    borderRadius: 4,
    alignItems: 'center',
    justifyContent: 'center',
    ...DESKTOP_BTN_TRANSITION,
  };
}

function createRowHover(key: () => string) {
  const [st, setSt] = createStore({ hovered: false });
  effect(() => {
    key();
    setSt('hovered', false);
  });
  return [st.hovered, (next: boolean) => setSt('hovered', next)] as const;
}

function formatShortDirectory(directory: string): string {
  const trimmed = directory.trim();
  if (!trimmed || trimmed.startsWith('wsref_') || trimmed.startsWith('swarm://')) return '';
  if (!trimmed.includes('/') && !trimmed.includes('\\')) return '';
  const norm = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  return norm ? norm.replace(/^\/(?:Users|home|data\/home)\/[^/]+(?=\/|$)/, '~') : '/';
}

/**
 * Strategy / Adapter seam between Layer 3 unified presentation rows and Layer 4
 * composition (`DesktopSidebar`). Every status accessor reads O(1) leaf signals
 * keyed by `entityKey` / `projectId` so unrelated updates never fan out across rows.
 */
export type DesktopSidebarRowEnv = Readonly<{
  alive: () => boolean;
  sidebarOpen: () => boolean;
  dragging: () => boolean;
  modHintsVisible: () => boolean;
  supportsHoverMask: boolean;
  canDragProjects: () => boolean;
  isProjectCollapsed: (projectId: string) => boolean;
  isLocalProjectLoadingMore?: (projectId: string) => boolean;
  localProjectHostBadge?: () => Readonly<{ label: string; tooltip: string }> | null;
  isActive: (entityKey: string) => boolean;
  isBusy: (entityKey: string) => boolean;
  isUnread: (entityKey: string) => boolean;
  isPinned: (entityKey: string) => boolean;
  isRenaming: (item: UnifiedSessionRecord) => boolean;
  slotNumber: (item: UnifiedSessionRecord) => number | null;
  blockingState: (item: UnifiedSessionRecord) => Readonly<{ hasPendingQuestion: boolean; hasPendingPermission: boolean }>;
  runStartedAt: (item: UnifiedSessionRecord) => number | undefined;
  resolveTaskProjectLabel: (item: UnifiedSessionRecord) => string;
  resolveTaskSubtitle: (item: UnifiedSessionRecord) => DesktopSidebarSessionSubtitle | null;
  resolveTreeSubtitle: (item: UnifiedSessionRecord) => DesktopSidebarSessionSubtitle | null;
  acquireDirBranchProbe: (item: UnifiedSessionRecord, mode: 'task' | 'tree') => (() => void) | undefined;
  formatTime: (ms: number) => string;
  hoverActionMask: (active: boolean, actionCount: number, rowPadRight: number) => ViewStyle;
  sessionOverlayMask: (
    hoverActive: boolean,
    slotActive: boolean,
    actionCount: number,
    rowPadRight: number,
    badgeRight: number,
  ) => ViewStyle;
  rowDragHandlers: (scopeKey: () => string | null, rowKey: () => string) => Record<string, unknown>;
  dropEdgeFor: (rowKey: string) => DesktopDragDropEdge;
  cancelDrag: () => void;
  consumeDragClick: (rowKey: string) => boolean;
  onToggleProject: (project: UnifiedProjectRecord) => void;
  onNewProjectSession: (project: UnifiedProjectRecord) => void;
  onReconnectProject: (project: UnifiedProjectRecord) => void;
  onShowProjectMenu: (project: UnifiedProjectRecord, at?: Point) => void;
  onShowMoreProject: (project: UnifiedProjectRecord) => void;
  onShowFewerProject: (project: UnifiedProjectRecord) => void;
  onOpenSession: (item: UnifiedSessionRecord, event: PressEvent, options: { rowKey: string; allowDoubleClick?: boolean }) => void;
  onPrefetchSession?: (item: UnifiedSessionRecord | null) => void;
  onToggleSessionPin: (item: UnifiedSessionRecord, pinned: boolean) => void;
  onArchiveSession: (item: UnifiedSessionRecord, options: { taskView: boolean }) => void;
  onShowSessionMenu: (item: UnifiedSessionRecord, pinned: boolean, at?: Point, options?: { taskView?: boolean }) => void;
  resolveHoverDetails: (item: UnifiedSessionRecord, options: { projectLabel: string; time: string; branch?: string }) => DesktopSessionHoverModel;
  renderProjectIcon: (project: () => UnifiedProjectRecord, size: number) => JSX.Element;
  renderSessionProjectBadge: (item: () => UnifiedSessionRecord, size: number) => JSX.Element;
  renderHoverProjectBadge: (item: () => UnifiedSessionRecord, details: DesktopSessionHoverModel) => JSX.Element;
  renderInlineRename: (item: () => UnifiedSessionRecord, fullWidth?: boolean) => JSX.Element;
  renderSlotBadge: (slot: () => number | null, options: { right: number; top?: number; centered?: boolean }) => JSX.Element;
  renderRunElapsed: (startedAt: () => number | undefined, active: () => boolean) => JSX.Element;
}>;

/**
 * Shared hover actions bar (`Pin`, `Archive`, `More`) used by both local and remote rows
 * in Projects and Tasks views.
 */
function UnifiedSessionHoverActions(props: {
  item: () => UnifiedSessionRecord;
  pinned: () => boolean;
  visible: () => boolean;
  taskView?: boolean;
  top?: number;
  bottom?: number;
  height?: number;
  onAction: () => void;
  env: DesktopSidebarRowEnv;
}) {
  const p = () => desktopPalette();
  const canArchive = () => {
    const origin = props.item().origin;
    return origin.kind === 'local' || origin.online;
  };
  return (
    <If when={props.visible()}>
      <View
        style={{
          position: 'absolute',
          right: 4,
          top: props.top ?? 0,
          ...(props.height !== undefined ? { height: props.height } : { bottom: props.bottom ?? 0 }),
          zIndex: 2,
          backgroundColor: 'transparent',
          borderWidth: 0,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 2,
        }}
      >
        <Button
          accessibilityLabel={
            props.pinned() ? t('sessions.sidebar.session.menu.unpin') : t('sessions.sidebar.session.menu.pin')
          }
          style={smallActionBtnStyle()}
          hoverStyle={{ backgroundColor: p().selection }}
          onPress={() => {
            props.onAction();
            props.env.onToggleSessionPin(props.item(), props.pinned());
          }}
        >
          <Icon
            name={props.pinned() ? 'pushpin-2-fill' : 'pushpin'}
            size={12}
            color={props.pinned() ? p().foreground : p().mutedForeground}
          />
        </Button>
        <If when={canArchive()}>
          <Button
            accessibilityLabel={t('sessions.sidebar.bulkActions.archive')}
            style={smallActionBtnStyle()}
            hoverStyle={{ backgroundColor: p().selection }}
            onPress={() => {
              props.onAction();
              props.env.onArchiveSession(props.item(), { taskView: props.taskView === true });
            }}
          >
            <Icon name="inbox-archive" size={12} color={p().mutedForeground} />
          </Button>
        </If>
        <Button
          accessibilityLabel={t('sessions.sidebar.session.menu.label')}
          style={smallActionBtnStyle()}
          hoverStyle={{ backgroundColor: p().selection }}
          onPress={() => {
            props.onAction();
            props.env.onShowSessionMenu(props.item(), props.pinned(), undefined, { taskView: props.taskView });
          }}
        >
          <Icon name="more-2" size={12} color={p().mutedForeground} />
        </Button>
      </View>
    </If>
  );
}

/**
 * Layer 3 Unified Project Header Row — renders BOTH local and remote projects identically,
 * matching Electron `SortableProjectItem` + `RemoteHostIndicator`.
 */
export function DesktopUnifiedProjectHeaderRow(props: {
  project: () => UnifiedProjectRecord;
  rowKey: () => string;
  env: DesktopSidebarRowEnv;
}) {
  const p = () => desktopPalette();
  const projectId = computed(() => props.project().id);
  const isRemote = computed(() => props.project().origin.kind === 'remote');
  const [hovered, setHovered] = createRowHover(projectId);
  const collapsed = computed(() => props.env.isProjectCollapsed(projectId()));
  let lastChevronProjectId: string | null = null;
  const chevronStyle = () => {
    const id = projectId();
    const animate = lastChevronProjectId === id;
    lastChevronProjectId = id;
    return { flexShrink: 0, ...projectChevronStyle(!collapsed(), animate) };
  };
  const showHoverActions = () => hovered() && !props.env.dragging();
  const dropEdge = () => props.env.dropEdgeFor(props.rowKey());
  const dragHandlers = props.env.rowDragHandlers(
    () => (props.env.canDragProjects() ? '__projects__' : null),
    props.rowKey,
  );
  const remoteOrigin = () => {
    const origin = props.project().origin;
    return origin.kind === 'remote' ? origin : null;
  };
  const localHostBadge = () => (isRemote() ? null : (props.env.localProjectHostBadge?.() ?? null));
  const hasHostBadge = () => isRemote() || localHostBadge() !== null;
  const online = () => {
    const remote = remoteOrigin();
    return remote ? remote.online : true;
  };
  const canRetry = () => Boolean(remoteOrigin()?.status.canRetry);
  const actionCount = () => (online() || canRetry() ? 2 : 1);

  return (
    <View
      testID={isRemote() ? `desktop-remote-project-header-${projectId()}` : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onContextMenu={e => {
        props.env.cancelDrag();
        setHovered(false);
        props.env.onShowProjectMenu(props.project(), e.pagePosition);
      }}
      style={{
        position: 'relative',
        width: '100%',
        minWidth: 0,
        height: 30,
        flexShrink: 0,
        overflow: 'hidden',
        marginTop: 2,
        flexDirection: 'row',
        alignItems: 'center',
        borderRadius: 8,
        paddingHorizontal: 6,
        gap: 6,
        backgroundColor: 'transparent',
      }}
      hoverStyle={{ backgroundColor: p().hover }}
    >
      <If when={dropEdge() === 'before'}>
        <View
          style={{
            position: 'absolute',
            left: 6,
            right: 6,
            top: 0,
            height: 2,
            borderRadius: 1,
            backgroundColor: p().primary,
            pointerEvents: 'none',
            zIndex: 4,
          }}
        />
      </If>
      <If when={dropEdge() === 'after'}>
        <View
          style={{
            position: 'absolute',
            left: 6,
            right: 6,
            bottom: 0,
            height: 2,
            borderRadius: 1,
            backgroundColor: p().primary,
            pointerEvents: 'none',
            zIndex: 4,
          }}
        />
      </If>
      <View
        {...dragHandlers}
        style={{
          flex: 1,
          height: '100%',
          minWidth: 0,
          overflow: 'hidden',
          flexDirection: 'row',
          alignItems: 'center',
          ...props.env.hoverActionMask(showHoverActions(), actionCount(), 6),
        }}
      >
        <Button
          testID={isRemote() ? `desktop-remote-project-${projectId()}` : `desktop-project-row-${projectId()}`}
          style={{
            flex: 1,
            height: '100%',
            minWidth: 0,
            overflow: 'hidden',
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
          }}
          onPress={() => {
            if (props.env.consumeDragClick(props.rowKey())) return;
            props.env.onToggleProject(props.project());
          }}
        >
          <View style={chevronStyle()}>
            <Icon name="arrow-down-s" size={14} color={p().mutedForeground} />
          </View>
          <View style={{ flexShrink: 0 }}>{props.env.renderProjectIcon(props.project, 15)}</View>
          <Text
            style={{
              ...(hasHostBadge() ? { flexShrink: 1, maxWidth: '60%' } : { flex: 1 }),
              minWidth: 0,
              fontSize: 13,
              fontWeight: '500',
              color: online() ? p().sidebarInk : p().mutedForeground,
              numberOfLines: 1,
              textOverflow: 'ellipsis',
            }}
          >
            {props.project().label}
          </Text>
          <If when={remoteOrigin()}>
            {remote => {
              const compactLabel = () => compactRemoteHostName(remote().hostName, remote().isSshHost);
              const tip = () => `${remote().hostName} · ${t(remote().status.labelKey)}`;
              return (
                <View
                  testID={`desktop-remote-project-host-${projectId()}`}
                  tooltip={tip()}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 3,
                    minWidth: 0,
                    flexShrink: 1,
                  }}
                >
                  <Icon
                    name="computer"
                    size={12}
                    color={
                      remote().status.online
                        ? desktopColorWithAlpha(p().sidebarInk, 0.55)
                        : remote().status.tone === 'warning' || remote().status.tone === 'connecting'
                          ? p().warning
                          : p().mutedForeground
                    }
                  />
                  <Text
                    style={{
                      fontSize: 11,
                      color: remote().status.online
                        ? desktopColorWithAlpha(p().sidebarInk, 0.65)
                        : p().mutedForeground,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                      flexShrink: 1,
                    }}
                  >
                    {compactLabel()}
                  </Text>
                  <If when={remote().status.state === 'offline'}>
                    <Text style={{ fontSize: 11, color: p().warning, flexShrink: 0 }}>{t('remoteProjects.state.offline')}</Text>
                  </If>
                  <If when={!remote().status.online && remote().status.state !== 'offline'}>
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor:
                          remote().status.tone === 'warning' || remote().status.tone === 'connecting'
                            ? p().warning
                            : p().mutedForeground,
                        flexShrink: 0,
                      }}
                    />
                  </If>
                </View>
              );
            }}
          </If>
          <If when={localHostBadge()}>
            {badge => (
              <View
                testID={`desktop-local-project-host-${projectId()}`}
                tooltip={badge().tooltip}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 3,
                  minWidth: 0,
                  flexShrink: 1,
                }}
              >
                <Icon
                  name="computer"
                  size={12}
                  color={desktopColorWithAlpha(p().sidebarInk, 0.55)}
                />
                <Text
                  style={{
                    fontSize: 11,
                    color: desktopColorWithAlpha(p().sidebarInk, 0.65),
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                    flexShrink: 1,
                  }}
                >
                  {badge().label}
                </Text>
              </View>
            )}
          </If>
        </Button>
      </View>
      <If when={showHoverActions()}>
        <View
          style={{
            position: 'absolute',
            right: 4,
            top: 0,
            bottom: 0,
            zIndex: 2,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 2,
            backgroundColor: 'transparent',
          }}
        >
          <If when={online()}>
            <Button
              testID={isRemote() ? `desktop-remote-project-new-${projectId()}` : undefined}
              accessibilityLabel={t('sessions.sidebar.header.actions.newSession')}
              style={smallActionBtnStyle()}
              hoverStyle={{ backgroundColor: p().selection }}
              onPress={() => {
                setHovered(false);
                props.env.onNewProjectSession(props.project());
              }}
            >
              <Icon name="add" size={14} color={p().mutedForeground} />
            </Button>
          </If>
          <If when={!online() && canRetry()}>
            <Button
              testID={`desktop-remote-project-retry-${projectId()}`}
              accessibilityLabel={t('remoteProjects.retry')}
              style={smallActionBtnStyle()}
              hoverStyle={{ backgroundColor: p().selection }}
              onPress={() => {
                setHovered(false);
                props.env.onReconnectProject(props.project());
              }}
            >
              <Icon name="refresh" size={13} color={p().mutedForeground} />
            </Button>
          </If>
          <Button
            testID={isRemote() ? `desktop-remote-project-menu-${projectId()}` : undefined}
            accessibilityLabel={t('sessions.sidebar.project.actions.projectMenu')}
            style={smallActionBtnStyle()}
            hoverStyle={{ backgroundColor: p().selection }}
            onPress={() => {
              setHovered(false);
              props.env.onShowProjectMenu(props.project());
            }}
          >
            <Icon name="more-2" size={13} color={p().mutedForeground} />
          </Button>
        </View>
      </If>
    </View>
  );
}

/**
 * Layer 3 Unified Session Row (Projects view pinned + tree rows) — renders BOTH local
 * and remote sessions identically via O(1) leaf signals.
 */
export function DesktopUnifiedSessionRow(props: {
  item: () => UnifiedSessionRecord;
  depth: () => number;
  rowKey: () => string;
  dragScope: () => string;
  env: DesktopSidebarRowEnv;
}) {
  const p = () => desktopPalette();
  const entityKey = computed(() => props.item().entityKey);
  const sessionId = computed(() => props.item().sessionId);
  const isRemote = computed(() => props.item().origin.kind === 'remote');
  const [hovered, setHovered] = createRowHover(entityKey);
  const isActive = computed(() => props.env.isActive(entityKey()));
  const busy = computed(() => props.env.isBusy(entityKey()));
  const unread = computed(() => props.env.isUnread(entityKey()));
  const pinned = computed(() => props.env.isPinned(entityKey()));
  const inPinnedSection = () => props.dragScope() === PINNED_SESSION_ORDER_SCOPE;
  // A pinned session renders in both the pinned section and its project tree; only the pinned row
  // hosts the rename input, otherwise two autoFocus inputs steal focus and the blur commits instantly.
  const isRenaming = computed(() => props.env.isRenaming(props.item()) && (inPinnedSection() || !pinned()));
  const isTitleGenerating = createSessionTitleGeneratingSignal(() => props.item().metadata);
  const slot = computed(() => (props.env.modHintsVisible() ? props.env.slotNumber(props.item()) : null));
  const subtitle = computed(() =>
    inPinnedSection() ? props.env.resolveTaskSubtitle(props.item()) : props.env.resolveTreeSubtitle(props.item()),
  );
  const projectLabel = computed(() => props.env.resolveTaskProjectLabel(props.item()));
  const sourceDeviceLabel = computed(() => normalizeSourceDeviceName(props.item().sourceDeviceName));
  const pinnedMetaTextStyle = () => ({
    flexShrink: 1,
    minWidth: 0,
    fontSize: 11,
    color: p().mutedForeground,
    numberOfLines: 1,
    textOverflow: 'ellipsis' as const,
  });
  const activityAt = computed(() => props.item().activityAt);

  effect(() => {
    const release = props.env.acquireDirBranchProbe(props.item(), inPinnedSection() ? 'task' : 'tree');
    if (release) cleanup(release);
  });

  const padLeft = () => {
    const depth = props.depth();
    return depth === 0 ? 8 : depth === 1 ? 28 : 28 + (depth - 1) * 14;
  };
  const showHoverActions = () => hovered() && !isRenaming() && !props.env.modHintsVisible() && !props.env.dragging();
  const hoverDisabled = () =>
    isRenaming() || props.env.dragging() || props.env.modHintsVisible() || !props.env.sidebarOpen() || !props.env.alive();
  const hoverCard = createSessionHoverCardController(entityKey, hoverDisabled);
  const canDrag = () => {
    if (isRenaming()) return null;
    const origin = props.item().origin;
    if (origin.kind === 'remote' && !origin.online && props.depth() > 0) return null;
    return props.dragScope();
  };
  const dragHandlers = props.env.rowDragHandlers(canDrag, props.rowKey);
  const actionCount = () => {
    const origin = props.item().origin;
    return origin.kind === 'local' || origin.online ? 3 : 2;
  };
  const testID = () => {
    const origin = props.item().origin;
    return origin.kind === 'remote'
      ? `desktop-remote-session-${origin.entry.project.id}-${origin.row.id}`
      : `desktop-session-row-${sessionId()}`;
  };

  const trigger = () => (
    <View
      onMouseEnter={() => {
        setHovered(true);
        if (!isActive() && !props.env.dragging()) props.env.onPrefetchSession?.(props.item());
      }}
      onMouseLeave={() => {
        setHovered(false);
        props.env.onPrefetchSession?.(null);
      }}
      onContextMenu={e => {
        props.env.cancelDrag();
        setHovered(false);
        hoverCard.close();
        props.env.onShowSessionMenu(props.item(), pinned(), e.pagePosition);
      }}
      style={{
        position: 'relative',
        width: '100%',
        minWidth: 0,
        height: inPinnedSection() || subtitle() ? 46 : 32,
        flexShrink: 0,
        overflow: 'hidden',
        marginVertical: 1.5,
        paddingLeft: padLeft(),
        paddingRight: 8,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        ...desktopGlassTaskCardStyle(isActive(), 9),
      }}
      hoverStyle={{ backgroundColor: desktopGlassTaskCardHoverBg(isActive()) }}
    >
      <If
        when={!isRenaming()}
        else={() => props.env.renderInlineRename(props.item)}
      >
        <View
          {...dragHandlers}
          style={{
            flex: 1,
            height: '100%',
            minWidth: 0,
            overflow: 'hidden',
            flexDirection: 'row',
            alignItems: 'center',
            ...props.env.sessionOverlayMask(showHoverActions(), slot() !== null, actionCount(), 8, 8),
          }}
        >
          <View
            role="button"
            accessible
            focusable
            testID={testID()}
            style={{
              flex: 1,
              height: '100%',
              minWidth: 0,
              overflow: 'hidden',
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
            }}
            onPress={e => {
              hoverCard.close();
              if (props.env.consumeDragClick(props.rowKey())) return;
              props.env.onOpenSession(props.item(), e, { rowKey: props.rowKey() });
            }}
          >
            <View style={{ flex: 1, minWidth: 0, flexDirection: 'column', justifyContent: 'center', gap: 2 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <If when={isRemote() && props.depth() === 0}>
                  <View style={{ flexShrink: 0 }}>
                    <Icon name="computer" size={12} color={p().mutedForeground} />
                  </View>
                </If>
                <If when={!busy() && unread()}>
                  <View
                    testID={
                      isRemote()
                        ? `desktop-remote-session-unread-dot-${sessionId()}`
                        : `desktop-session-unread-dot-${sessionId()}`
                    }
                    accessibilityLabel={t('sessions.sidebar.session.status.unread')}
                    style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: p().sessionUnread, flexShrink: 0 }}
                  />
                </If>
                <If when={inPinnedSection() || (!busy() && pinned())}>
                  <View
                    testID={inPinnedSection() ? `desktop-session-pin-${sessionId()}` : undefined}
                    accessibilityLabel={t('sessions.sidebar.session.status.pinned')}
                    style={{ flexShrink: 0 }}
                  >
                    <Icon name="pushpin" size={12} color={p().mutedForeground} />
                  </View>
                </If>
                <NativeShimmerText
                  active={isTitleGenerating()}
                  text={props.item().title || t('sessions.switcher.draftTitle')}
                  shimmerBaseColor={p().sidebarMutedForeground}
                  highlightColor={p().sidebarInk}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 13,
                    fontWeight: isActive() ? '500' : '400',
                    color: p().sidebarInk,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                />
                <If when={!inPinnedSection() && !subtitle() ? sourceDeviceLabel() : undefined}>
                  {device => (
                    <View
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 2,
                        minWidth: 0,
                        flexShrink: 1,
                        maxWidth: '38%',
                      }}
                    >
                      <Icon
                        name="computer"
                        size={10}
                        color={desktopColorWithAlpha(p().sidebarMutedForeground, 0.72)}
                        style={{ flexShrink: 0 }}
                      />
                      <Text
                        testID={`desktop-session-source-device-${sessionId()}`}
                        style={{
                          minWidth: 0,
                          flexShrink: 1,
                          fontSize: 10,
                          lineHeight: 14,
                          color: desktopColorWithAlpha(p().sidebarMutedForeground, 0.80),
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {device()}
                      </Text>
                    </View>
                  )}
                </If>
              </View>
              <If when={inPinnedSection()}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 4,
                      minWidth: 0,
                      maxWidth: sourceDeviceLabel()
                        ? (subtitle() ? '38%' : '55%')
                        : (subtitle() ? '55%' : '100%'),
                    }}
                  >
                    <Icon name="folder" size={11} color={p().mutedForeground} style={{ flexShrink: 0 }} />
                    <Text testID={`desktop-pinned-session-project-${sessionId()}`} style={pinnedMetaTextStyle()}>
                      {projectLabel().trim() || t('sessions.sidebar.task.unassigned')}
                    </Text>
                  </View>
                  <If when={sourceDeviceLabel()}>
                    {device => (
                      <View
                        style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 3,
                          minWidth: 0,
                          flexShrink: 1,
                          maxWidth: subtitle() ? '34%' : '45%',
                        }}
                      >
                        <Icon name="computer" size={10} color={p().mutedForeground} style={{ flexShrink: 0 }} />
                        <Text testID={`desktop-session-source-device-${sessionId()}`} style={pinnedMetaTextStyle()}>
                          {device()}
                        </Text>
                      </View>
                    )}
                  </If>
                  <If when={subtitle()}>
                    {sub => (
                      <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 4, minWidth: 0 }}>
                        <Icon name={sub().kind === 'branch' ? 'git-branch' : 'node-tree'} size={11} color={p().mutedForeground} style={{ flexShrink: 0 }} />
                        <Text testID={`desktop-pinned-session-checkout-${sessionId()}`} style={pinnedMetaTextStyle()}>
                          {sub().label}
                        </Text>
                      </View>
                    )}
                  </If>
                </View>
              </If>
              <If when={inPinnedSection() ? null : subtitle()}>
                {sub => (
                  <If
                    when={sub().kind === 'worktree'}
                    else={() => (
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, minWidth: 0 }}>
                        <Icon name="git-branch" size={11} color={p().mutedForeground} />
                        <Text
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontSize: 11,
                            color: p().mutedForeground,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {sub().label}
                        </Text>
                        <If when={sourceDeviceLabel()}>
                          {device => (
                            <View
                              style={{
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 2,
                                minWidth: 0,
                                flexShrink: 1,
                                maxWidth: '42%',
                              }}
                            >
                              <Icon
                                name="computer"
                                size={10}
                                color={desktopColorWithAlpha(p().sidebarMutedForeground, 0.72)}
                                style={{ flexShrink: 0 }}
                              />
                              <Text
                                testID={`desktop-session-source-device-${sessionId()}`}
                                style={{
                                  minWidth: 0,
                                  flexShrink: 1,
                                  fontSize: 10,
                                  lineHeight: 14,
                                  color: desktopColorWithAlpha(p().sidebarMutedForeground, 0.80),
                                  numberOfLines: 1,
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {device()}
                              </Text>
                            </View>
                          )}
                        </If>
                      </View>
                    )}
                  >
                    <View
                      testID={`desktop-session-worktree-subtitle-${sessionId()}`}
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 4, minWidth: 0 }}
                    >
                      <Icon
                        name="node-tree"
                        size={11}
                        color={isActive() ? desktopColorWithAlpha(p().sidebarInk, 0.72) : p().sidebarMutedForeground}
                      />
                      <View
                        style={{
                          flexShrink: 0,
                          height: 14,
                          paddingHorizontal: 4,
                          borderRadius: 3.5,
                          backgroundColor: desktopColorWithAlpha(p().sidebarInk, p().dark ? 0.09 : 0.07),
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 9.5,
                            lineHeight: 11,
                            fontWeight: '500',
                            color: isActive()
                              ? desktopColorWithAlpha(p().sidebarInk, 0.78)
                              : p().sidebarMutedForeground,
                          }}
                        >
                          {t('sessions.sidebar.sessionDialogs.worktree.label')}
                        </Text>
                      </View>
                      <Text
                        style={{
                          flex: 1,
                          minWidth: 0,
                          fontSize: 11,
                          color: isActive() ? desktopColorWithAlpha(p().sidebarInk, 0.72) : p().mutedForeground,
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {sub().label}
                      </Text>
                      <If when={sourceDeviceLabel()}>
                        {device => (
                          <View
                            style={{
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 2,
                              minWidth: 0,
                              flexShrink: 1,
                              maxWidth: '40%',
                            }}
                          >
                            <Icon
                              name="computer"
                              size={10}
                              color={desktopColorWithAlpha(p().sidebarMutedForeground, 0.72)}
                              style={{ flexShrink: 0 }}
                            />
                            <Text
                              testID={`desktop-session-source-device-${sessionId()}`}
                              style={{
                                minWidth: 0,
                                flexShrink: 1,
                                fontSize: 10,
                                lineHeight: 14,
                                color: desktopColorWithAlpha(p().sidebarMutedForeground, 0.80),
                                numberOfLines: 1,
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {device()}
                            </Text>
                          </View>
                        )}
                      </If>
                    </View>
                  </If>
                )}
              </If>
            </View>
            <If when={props.env.supportsHoverMask || (!showHoverActions() && slot() === null)}>
              <View
                style={{
                  flexShrink: 0,
                  flexDirection: 'row',
                  alignItems: 'center',
                  opacity: hovered() || slot() !== null ? 0 : 1,
                  transitionDuration: '0ms',
                }}
              >
                <If
                  when={busy()}
                  else={() => (
                    <If when={activityAt() > 0}>
                      <Text style={{ fontSize: 11, color: p().mutedForeground, fontVariant: ['tabular-nums'] }}>
                        {props.env.formatTime(activityAt())}
                      </Text>
                    </If>
                  )}
                >
                  <DesktopBusyRing
                    size={14}
                    color={p().primary}
                    active={!hovered() && slot() === null && props.env.sidebarOpen() && props.env.alive()}
                  />
                </If>
              </View>
            </If>
          </View>
        </View>
      </If>

      {props.env.renderSlotBadge(slot, { right: 8, centered: true })}

      <UnifiedSessionHoverActions
        item={props.item}
        pinned={pinned}
        visible={showHoverActions}
        env={props.env}
        onAction={() => {
          setHovered(false);
          hoverCard.close();
        }}
      />
    </View>
  );

  return (
    <DesktopSessionHoverCard
      controller={hoverCard}
      trigger={trigger()}
      details={() =>
        props.env.resolveHoverDetails(props.item(), {
          projectLabel: projectLabel(),
          time: activityAt() > 0 ? props.env.formatTime(activityAt()) : '',
        })
      }
      projectBadge={details => props.env.renderHoverProjectBadge(props.item, details)}
    />
  );
}

/**
 * Layer 3 Unified Task Card Row — renders BOTH local and remote task cards identically
 * inside the single `<List>`, matching Electron `SessionNodeItem` / `RemoteSummaryRow` (`card`).
 */
export function DesktopUnifiedTaskCardRow(props: {
  item: () => UnifiedSessionRecord;
  rowKey: () => string;
  dragScope: () => string;
  env: DesktopSidebarRowEnv;
}) {
  const p = () => desktopPalette();
  const entityKey = computed(() => props.item().entityKey);
  const sessionId = computed(() => props.item().sessionId);
  const isRemote = computed(() => props.item().origin.kind === 'remote');
  const [hovered, setHovered] = createRowHover(entityKey);
  const isActive = computed(() => props.env.isActive(entityKey()));
  const isRenaming = computed(() => props.env.isRenaming(props.item()));
  const busy = computed(() => props.env.isBusy(entityKey()));
  const unread = computed(() => props.env.isUnread(entityKey()));
  const pinned = computed(() => props.env.isPinned(entityKey()));
  const runStartedAt = computed(() => props.env.runStartedAt(props.item()));
  const isTitleGenerating = createSessionTitleGeneratingSignal(() => props.item().metadata);
  const slot = computed(() => (props.env.modHintsVisible() ? props.env.slotNumber(props.item()) : null));
  const projectLabel = computed(() => props.env.resolveTaskProjectLabel(props.item()));
  const blocking = computed(() => props.env.blockingState(props.item()));
  const hasPendingQuestion = () => blocking().hasPendingQuestion;
  const hasPendingPermission = () => blocking().hasPendingPermission;
  const activityAt = computed(() => props.item().activityAt);
  const subtitle = computed(() => props.env.resolveTaskSubtitle(props.item()));
  const shortPath = computed(() => formatShortDirectory(props.item().directory));

  effect(() => {
    const release = props.env.acquireDirBranchProbe(props.item(), 'task');
    if (release) cleanup(release);
  });

  const showHoverActions = () => hovered() && !isRenaming() && !props.env.modHintsVisible() && !props.env.dragging();
  const hoverDisabled = () =>
    isRenaming() || props.env.dragging() || props.env.modHintsVisible() || !props.env.sidebarOpen() || !props.env.alive();
  const hoverCard = createSessionHoverCardController(entityKey, hoverDisabled);
  const dragHandlers = props.env.rowDragHandlers(() => (isRenaming() ? null : props.dragScope()), props.rowKey);
  const actionCount = () => {
    const origin = props.item().origin;
    return origin.kind === 'local' || origin.online ? 3 : 2;
  };
  const footerMutedColor = () =>
    isActive()
      ? desktopColorWithAlpha(p().sidebarInk, 0.60)
      : desktopColorWithAlpha(p().sidebarMutedForeground, 0.60);
  const remoteHostName = () => {
    const origin = props.item().origin;
    return origin.kind === 'remote' ? origin.hostName : '';
  };
  const sourceDeviceLabel = computed(() => normalizeSourceDeviceName(props.item().sourceDeviceName));
  const cardTestID = () => {
    const origin = props.item().origin;
    return origin.kind === 'remote'
      ? `desktop-remote-task-${origin.entry.project.id}-${origin.row.id}`
      : undefined;
  };

  const trigger = () => (
    <View
      testID={cardTestID()}
      onMouseEnter={() => {
        setHovered(true);
        if (!isActive() && !props.env.dragging()) props.env.onPrefetchSession?.(props.item());
      }}
      onMouseLeave={() => {
        setHovered(false);
        props.env.onPrefetchSession?.(null);
      }}
      onContextMenu={e => {
        props.env.cancelDrag();
        setHovered(false);
        hoverCard.close();
        props.env.onShowSessionMenu(props.item(), pinned(), e.pagePosition, { taskView: true });
      }}
      style={{
        position: 'relative',
        width: '100%',
        minWidth: 0,
        minHeight: 54,
        flexShrink: 0,
        overflow: 'hidden',
        marginVertical: 1,
        paddingHorizontal: 8,
        paddingVertical: 4,
        flexDirection: 'column',
        gap: 1,
        ...desktopGlassTaskCardStyle(isActive()),
        transitionProperty: 'background-color',
        transitionDuration: '120ms',
        transitionTimingFunction: 'ease-out',
      }}
      hoverStyle={{ backgroundColor: desktopGlassTaskCardHoverBg(isActive()) }}
    >
      <View style={{ width: '100%', minWidth: 0, flexDirection: 'column', gap: 1 }} {...dragHandlers}>
        {/* Line 1: [computer 12px if remote] [ProjectIcon 13px] [UnreadDot?] project-name | [Status / relative time] */}
        <View
          style={{
            height: 17,
            width: '100%',
            minWidth: 0,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 4,
            ...props.env.sessionOverlayMask(showHoverActions(), slot() !== null, actionCount(), 8, 6),
          }}
        >
          <View
            role="button"
            accessible
            focusable
            style={{ flex: 1, minWidth: 0, overflow: 'hidden', flexDirection: 'row', alignItems: 'center', gap: 4 }}
            onPress={e => {
              hoverCard.close();
              if (props.env.consumeDragClick(props.rowKey())) return;
              props.env.onOpenSession(props.item(), e, {
                rowKey: props.rowKey(),
                allowDoubleClick: !isRenaming(),
              });
            }}
          >
            <If when={isRemote()}>
              <SidebarTaskHostIcon hostName={remoteHostName()} color={p().sidebarMutedForeground} />
            </If>
            <View style={{ flexShrink: 0 }}>{props.env.renderSessionProjectBadge(props.item, 13)}</View>
            <If when={unread() && !busy() && !hasPendingQuestion() && !hasPendingPermission()}>
              <View
                testID={
                  isRemote()
                    ? `desktop-remote-task-unread-dot-${sessionId()}`
                    : `desktop-task-unread-dot-${sessionId()}`
                }
                accessibilityLabel={t('sessions.sidebar.session.status.unread')}
                style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: p().sessionUnread, flexShrink: 0 }}
              />
            </If>
            <Text
              style={{
                ...(sourceDeviceLabel() ? { flexShrink: 1 } : { flex: 1 }),
                minWidth: 0,
                fontSize: 11,
                lineHeight: 15,
                color: isActive()
                  ? desktopColorWithAlpha(p().sidebarInk, 0.80)
                  : p().sidebarMutedForeground,
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            >
              {projectLabel()}
            </Text>
            <If when={sourceDeviceLabel()}>
              {device => (
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 2,
                    minWidth: 0,
                    flexShrink: 1,
                    maxWidth: '48%',
                  }}
                >
                  <If
                    when={isRemote()}
                    else={() => (
                      <Icon
                        name="computer"
                        size={10}
                        color={
                          isActive()
                            ? desktopColorWithAlpha(p().sidebarInk, 0.58)
                            : desktopColorWithAlpha(p().sidebarMutedForeground, 0.72)
                        }
                        style={{ flexShrink: 0 }}
                      />
                    )}
                  >
                    <Text
                      style={{
                        fontSize: 10,
                        lineHeight: 14,
                        color: desktopColorWithAlpha(p().sidebarMutedForeground, 0.55),
                        flexShrink: 0,
                      }}
                    >
                      ·
                    </Text>
                  </If>
                  <Text
                    testID={`desktop-task-source-device-${sessionId()}`}
                    style={{
                      minWidth: 0,
                      flexShrink: 1,
                      fontSize: 10,
                      lineHeight: 14,
                      color: isActive()
                        ? desktopColorWithAlpha(p().sidebarInk, 0.65)
                        : desktopColorWithAlpha(p().sidebarMutedForeground, 0.80),
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {device()}
                  </Text>
                </View>
              )}
            </If>
          </View>

          <If when={props.env.supportsHoverMask || (!showHoverActions() && slot() === null)}>
            <View
              style={{
                flexShrink: 0,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 4,
                opacity: hovered() || slot() !== null ? 0 : 1,
                transitionDuration: '0ms',
              }}
            >
              <If
                when={hasPendingQuestion() || hasPendingPermission()}
                else={() => (
                  <If
                    when={busy()}
                    else={() => (
                      <If when={activityAt() > 0}>
                        <Text
                          style={{
                            fontSize: 10,
                            color: isActive()
                              ? desktopColorWithAlpha(p().sidebarInk, 0.70)
                              : desktopColorWithAlpha(p().sidebarMutedForeground, 0.70),
                            fontVariant: ['tabular-nums'],
                          }}
                        >
                          {props.env.formatTime(activityAt())}
                        </Text>
                      </If>
                    )}
                  >
                    {props.env.renderRunElapsed(
                      runStartedAt,
                      () => !hovered() && slot() === null && props.env.sidebarOpen() && props.env.alive(),
                    )}
                  </If>
                )}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3, flexShrink: 0 }}>
                  <Icon name={hasPendingQuestion() ? 'question' : 'shield'} size={10} color={p().warning} />
                  <Text style={{ fontSize: 10, fontWeight: '500', color: p().warning, flexShrink: 0 }}>
                    {t(
                      hasPendingQuestion()
                        ? 'sessions.sidebar.session.status.questionRequired'
                        : 'sessions.sidebar.session.status.permissionRequired',
                    )}
                  </Text>
                </View>
              </If>
            </View>
          </If>
        </View>

        {/* Line 2 & 3: Session title (or inline rename) + Branch/path footer */}
        <If
          when={!isRenaming()}
          else={() => props.env.renderInlineRename(props.item, true)}
        >
          <View
            role="button"
            accessible
            focusable
            testID={isRemote() ? undefined : `desktop-session-row-${sessionId()}`}
            style={{ width: '100%', minWidth: 0, flexDirection: 'column', gap: 1 }}
            onPress={e => {
              hoverCard.close();
              if (props.env.consumeDragClick(props.rowKey())) return;
              props.env.onOpenSession(props.item(), e, { rowKey: props.rowKey() });
            }}
          >
            <NativeShimmerText
              active={isTitleGenerating()}
              text={props.item().title || t('sessions.switcher.draftTitle')}
              shimmerBaseColor={p().sidebarMutedForeground}
              highlightColor={p().sidebarInk}
              style={{
                width: '100%',
                fontSize: 13,
                lineHeight: 17,
                fontWeight: unread() && !busy() ? '500' : '400',
                color: p().sidebarInk,
                numberOfLines: 1,
                textOverflow: 'ellipsis',
              }}
            />

            <View style={{ height: 14, width: '100%', minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <If
                when={subtitle()?.kind === 'worktree'}
                else={() => (
                  <>
                    <Icon
                      name={subtitle() ? 'git-branch' : 'folder-open'}
                      size={10}
                      color={footerMutedColor()}
                    />
                    <Text
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: 10,
                        lineHeight: 14,
                        color: footerMutedColor(),
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {subtitle()?.label || shortPath()}
                    </Text>
                  </>
                )}
              >
                <>
                  <Icon
                    name="node-tree"
                    size={10}
                    color={footerMutedColor()}
                  />
                  <View
                    style={{
                      flexShrink: 0,
                      height: 13,
                      paddingHorizontal: 3.5,
                      borderRadius: 3,
                      backgroundColor: desktopColorWithAlpha(p().sidebarInk, p().dark ? 0.09 : 0.07),
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 9,
                        lineHeight: 11,
                        fontWeight: '500',
                        color: footerMutedColor(),
                      }}
                    >
                      {t('sessions.sidebar.sessionDialogs.worktree.label')}
                    </Text>
                  </View>
                  <Text
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 10,
                      lineHeight: 14,
                      color: footerMutedColor(),
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {subtitle()?.label ?? ''}
                  </Text>
                </>
              </If>
              <If when={pinned()}>
                <Icon name="pushpin-2-fill" size={10} color={footerMutedColor()} />
              </If>
            </View>
          </View>
        </If>
      </View>

      {props.env.renderSlotBadge(slot, { right: 6, top: 4 })}

      <UnifiedSessionHoverActions
        item={props.item}
        pinned={pinned}
        visible={showHoverActions}
        taskView
        top={2}
        height={20}
        env={props.env}
        onAction={() => {
          setHovered(false);
          hoverCard.close();
        }}
      />
    </View>
  );

  return (
    <DesktopSessionHoverCard
      controller={hoverCard}
      trigger={trigger()}
      details={() => {
        const sub = subtitle();
        return props.env.resolveHoverDetails(props.item(), {
          projectLabel: projectLabel(),
          time: activityAt() > 0 ? props.env.formatTime(activityAt()) : '',
          branch: sub?.kind === 'branch' ? sub.label : undefined,
        });
      }}
      projectBadge={details => props.env.renderHoverProjectBadge(props.item, details)}
    />
  );
}

/**
 * Layer 3 Unified Project Footer Row — renders `Show more` (local & remote) or
 * compact remote offline/loading/empty status notice with retry action.
 */
export function DesktopUnifiedProjectFooterRow(props: {
  project: () => UnifiedProjectRecord;
  mode: () => 'show-more' | 'show-fewer' | 'notice';
  env: DesktopSidebarRowEnv;
}) {
  const p = () => desktopPalette();
  const projectId = () => props.project().id;
  const remoteOrigin = () => {
    const origin = props.project().origin;
    return origin.kind === 'remote' ? origin : null;
  };
  const isRemote = () => remoteOrigin() !== null;
  const isShowFewer = () => props.mode() === 'show-fewer';

  return (
    <If
      when={props.mode() !== 'notice'}
      else={() => (
        <If when={remoteOrigin()}>
          {remote => (
            <View
              testID={`desktop-remote-project-notice-${projectId()}`}
              style={{
                width: '100%',
                height: 26,
                paddingLeft: 28,
                paddingRight: 8,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
              }}
            >
              <Text
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: 11,
                  color: p().mutedForeground,
                  numberOfLines: 1,
                  textOverflow: 'ellipsis',
                }}
              >
                {remote().online
                  ? remote().loading
                    ? t('sessions.sidebar.project.loadingSessions')
                    : t('mobile.sessions.empty.noSessionsTitle')
                  : t(remote().status.labelKey)}
              </Text>
              <If when={!remote().online && remote().status.canRetry}>
                <Button
                  testID={`desktop-remote-project-notice-retry-${projectId()}`}
                  style={{
                    height: 20,
                    paddingHorizontal: 6,
                    borderRadius: 4,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                  hoverStyle={{ backgroundColor: p().hover }}
                  onPress={() => props.env.onReconnectProject(props.project())}
                >
                  <Text style={{ fontSize: 11, color: p().foreground }}>{t('remoteProjects.retry')}</Text>
                </Button>
              </If>
            </View>
          )}
        </If>
      )}
    >
      <Button
        testID={
          isShowFewer()
            ? (isRemote() ? `desktop-remote-project-fewer-${projectId()}` : `desktop-project-show-fewer-${projectId()}`)
            : (isRemote() ? `desktop-remote-project-more-${projectId()}` : `desktop-project-show-more-${projectId()}`)
        }
        disabled={
          !isShowFewer() &&
          Boolean(remoteOrigin()?.loading || (!isRemote() && props.env.isLocalProjectLoadingMore?.(projectId())))
        }
        style={{
          width: '100%',
          height: 28,
          flexShrink: 0,
          paddingLeft: 28,
          paddingRight: 8,
          borderRadius: 8,
          flexDirection: 'row',
          alignItems: 'center',
        }}
        hoverStyle={{ backgroundColor: p().hover }}
        onPress={() => {
          if (isShowFewer()) props.env.onShowFewerProject(props.project());
          else props.env.onShowMoreProject(props.project());
        }}
      >
        <Text style={{ fontSize: 12, color: p().mutedForeground }}>
          {t(
            isShowFewer()
              ? 'sessions.sidebar.group.showFewer'
              : (isRemote() ? 'remoteProjects.showMore' : 'sessions.sidebar.group.showMore'),
          )}
        </Text>
      </Button>
    </If>
  );
}
