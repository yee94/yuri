import { batch, signal, untracked, type GestureResponderEvent, type ListRef, type ScrollEvent, type ViewRef } from 'nsh';
import {
  createProjectsSessionDrag,
  type ProjectsOrderScroll,
  type ProjectsSessionDragProjection,
  type ProjectsSessionGeometry,
} from './projects-order-touch';

export type DesktopDragScopeConfig = {
  readonly ids: () => readonly string[];
  readonly computeShifts?: boolean;
  readonly onCommit: (activeKey: string, overKey: string, visibleKeys: readonly string[]) => void;
};

export type DesktopDragDropEdge = 'before' | 'after' | null;

type DragTouch = Parameters<ReturnType<typeof createProjectsSessionDrag>['start']>[1];

/**
 * Multi-scope drag coordinator for the desktop sidebar `<List>`.
 * Reuses `createProjectsSessionDrag` (mouse 8pt distance / touch 350ms hold, variable-height
 * measurement, lazy virtualized-list measurement, and edge auto-scrolling) while isolating
 * collision and commit handling to the row's owning scope (pinned, project, task, or projects).
 */
export function createDesktopSidebarDrag(options: {
  zoom: () => number;
  resolveScope: (scopeKey: string) => DesktopDragScopeConfig | null;
  current: () => boolean;
  generation: () => number;
  onBeforeCommit?: (scope: { computeShifts: boolean }) => void;
}) {
  const geometry: ProjectsSessionGeometry = new Map();
  const dragging = signal(false);
  const overlay = signal<ProjectsSessionDragProjection | null>(null);
  const activeScopeKey = signal<string | null>(null);
  const draggedKey = signal<string | null>(null);
  const overKey = signal<string | null>(null);
  const shifts = signal<ReadonlyMap<string, number>>(new Map());
  const activeOrderIds = signal<readonly string[]>([]);

  let listNode: ListRef | null = null;
  let scrollOffset = 0;
  let scrollMax = 0;
  // NSH reports page positions in window points but bounds and list offsets in local points.
  let scale = 1;
  let activeScope: { key: string; config: DesktopDragScopeConfig } | null = null;

  const scroll: ProjectsOrderScroll = {
    async viewport() {
      const m = await listNode?.measure();
      return m ? { top: m.pagePosition.y, height: m.bounds.size.height * scale } : null;
    },
    offset: () => scrollOffset * scale,
    max: () => scrollMax * scale,
    scrollTo: y => listNode?.scrollTo({ y: y / scale, animated: false }),
    claim() {
      if (untracked(dragging)) return null;
      dragging.set(true);
      let released = false;
      return () => {
        if (!released) {
          released = true;
          dragging.set(false);
        }
      };
    },
  };

  const engine = createProjectsSessionDrag({
    ids: () => (activeScope ? [...activeScope.config.ids()] : []),
    geometry,
    current: () => options.current() && activeScope !== null && options.zoom() === scale,
    pageScale: () => scale,
    generation: options.generation,
    scroll,
    batch,
    activation: 'auto',
    distancePx: 8,
    allowPartialGeometry: true,
    computeShifts: () => activeScope?.config.computeShifts !== false,
    changed(proj) {
      batch(() => {
        overlay.set(proj);
        const nextId = proj?.id ?? null;
        if (untracked(draggedKey) !== nextId) draggedKey.set(nextId);
        const nextOver = proj?.over ?? null;
        if (untracked(overKey) !== nextOver) overKey.set(nextOver);
        const nextShifts = proj?.shifts ?? new Map<string, number>();
        if (untracked(shifts) !== nextShifts) shifts.set(nextShifts);
        if (!proj) {
          activeScopeKey.set(null);
          activeOrderIds.set([]);
        } else if (activeScope) {
          activeScopeKey.set(activeScope.key);
          activeOrderIds.set(activeScope.config.ids());
        }
      });
    },
    commit(activeId, overId, visibleIDs) {
      const scope = activeScope;
      activeScope = null;
      if (!scope) return;
      options.onBeforeCommit?.({ computeShifts: scope.config.computeShifts !== false });
      scope.config.onCommit(activeId, overId, visibleIDs);
    },
  });

  function start(scopeKey: string, rowKey: string, e: DragTouch) {
    const config = options.resolveScope(scopeKey);
    if (!config) {
      activeScope = null;
      engine.cancel();
      return;
    }
    scale = options.zoom();
    activeScope = { key: scopeKey, config };
    engine.start(rowKey, e);
  }

  function cancel() {
    activeScope = null;
    engine.cancel();
  }

  function reconcile() {
    if (!activeScope) return;
    const config = options.resolveScope(activeScope.key);
    if (!config) {
      cancel();
      return;
    }
    activeScope = { key: activeScope.key, config };
    engine.reconcile([...config.ids()]);
  }

  function bindRowNode(key: string, node: ViewRef | null) {
    if (node) geometry.set(key, node);
    else geometry.delete(key);
  }

  function unbindRowNode(key: string, node: ViewRef | null) {
    if (!node) return;
    if (geometry.get(key) === node) geometry.delete(key);
  }

  function finish(rowKey: string, e: GestureResponderEvent) {
    engine.finish(rowKey, e);
    if (!engine.claimed(rowKey)) activeScope = null;
  }

  function rowHandlers(scopeKey: () => string | null, rowKey: () => string) {
    return {
      onTouchStartCapture: (e: GestureResponderEvent) => {
        const scope = scopeKey();
        if (!scope) return;
        start(scope, rowKey(), e);
      },
      onTouchMoveCapture: (e: GestureResponderEvent) => engine.move(rowKey(), e),
      onTouchEndCapture: (e: GestureResponderEvent) => finish(rowKey(), e),
      onTouchCancelCapture: () => cancel(),
      onMoveShouldSetResponderCapture: () => engine.claimed(rowKey()),
      onResponderGrant: () => engine.claimed(rowKey()),
      onResponderMove: (e: GestureResponderEvent) => engine.move(rowKey(), e),
      onResponderRelease: (e: GestureResponderEvent) => finish(rowKey(), e),
      onResponderTerminate: () => cancel(),
      onResponderTerminationRequest: () => !engine.claimed(rowKey()),
    };
  }

  function dropEdgeFor(rowKey: string): DesktopDragDropEdge {
    const currentDragged = draggedKey();
    const currentOver = overKey();
    if (!currentDragged || !currentOver || currentOver !== rowKey || currentDragged === rowKey) return null;
    if (activeScope?.config.computeShifts !== false) return null;
    const ids = activeOrderIds();
    const from = ids.indexOf(currentDragged);
    const to = ids.indexOf(currentOver);
    if (from < 0 || to < 0 || from === to) return null;
    return from < to ? 'after' : 'before';
  }

  return {
    dragging,
    overlay,
    activeScopeKey,
    draggedKey,
    overKey,
    shifts,
    bindRowNode,
    unbindRowNode,
    rowHandlers,
    dropEdgeFor,
    consumeClick: (rowKey: string) => engine.consumeClick(rowKey),
    reconcile,
    cancel,
    dispose() {
      activeScope = null;
      engine.dispose();
      geometry.clear();
      listNode = null;
    },
    listRef: (node: ListRef | null) => {
      listNode = node;
    },
    onScroll: (e: ScrollEvent) => {
      scrollOffset = Math.max(0, e.offset.y);
      scrollMax = Math.max(0, e.contentSize.height - e.size.height);
    },
    scrollOffset: () => scrollOffset,
    onScrollDragStart: () => {
      if (!untracked(dragging)) cancel();
    },
    onListTouchStartCapture: (e: GestureResponderEvent) => {
      if (e.touches.length > 1) cancel();
    },
  };
}
