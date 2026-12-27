import { orderEdgeSpeed, type ProjectsOrderScroll } from './projects-order-touch';

export type ProjectsOrderGeometry = Map<string, { measure(): Promise<{ pagePosition: { y: number; x?: number }; bounds: { size: { height: number; width?: number } } } | null> }>;
export type ProjectsOrderGesturePhase = 'start' | 'claim' | 'grant' | 'move' | 'activate' | 'release' | 'terminate' | 'cancel' | 'measured' | 'unmeasured' | 'drop' | 'stale';
type Touch = { identifier: number; pageX: number; pageY: number; touches: readonly { identifier: number }[] };

/** One geometry read per row at touch down; move frames never read layout or write order. */
export function createProjectsOrderGesture(options: {
  id: string; ids(): string[]; geometry: ProjectsOrderGeometry; current(): boolean; generation(): number;
  offset(value: number): void; horizontal?(value: number): void; claim(): (() => void) | null;
  commit(over: string): void; started?(): void; audit?(phase: ProjectsOrderGesturePhase): void; grid?: boolean;
  scroll?: Omit<ProjectsOrderScroll, 'claim'> & { follow(listener: () => void): () => void };
}) {
  type Gesture = { serial: number; generation: number; ids: string[]; finger: number; x: number; y: number; granted: boolean; activated: boolean; release(): void; measured: Promise<Array<{ id: string; center: number; centerX: number }> | null> };
  let serial = 0, disposed = false, gesture: Gesture | undefined, settling: Gesture | undefined;
  const scroll = options.scroll;
  let tick: ReturnType<typeof setTimeout> | undefined;
  let viewport: { top: number; height: number } | null = null;
  let originOffset = 0, latestY = 0, direction = 0, initialMax = 0, grabInset = 0;
  let stopFollowing: (() => void) | undefined;
  const displacement = (v: Gesture, y: number) => y - v.y + (scroll?.offset() ?? 0) - originOffset;
  const project = (v: Gesture) => {
    const y = viewport ? Math.max(viewport.top + grabInset, Math.min(latestY, viewport.top + viewport.height - 18)) : latestY;
    options.offset(displacement(v, y));
  };
  const reset = () => {
    stopFollowing?.(); stopFollowing = undefined;
    clearTimeout(tick); tick = undefined; viewport = null; direction = 0;
    gesture?.release(); gesture = undefined; options.offset(0); options.horizontal?.(0);
  };
  const cancel = () => { serial++; if (gesture || settling) options.audit?.('cancel'); settling = undefined; reset(); };
  const valid = (v: Gesture) => !disposed && v.serial === serial && options.current() && v.generation === options.generation();
  const member = (v: Gesture) => { const ids = options.ids(); return ids.length === v.ids.length && ids.every((id, i) => id === v.ids[i]); };
  const activeValid = () => !!gesture && valid(gesture);
  function followEdge() {
    tick = undefined;
    const v = gesture;
    if (!scroll || !viewport || !v?.activated || !v.granted) return;
    if (!valid(v)) return cancel();
    const off = scroll.offset();
    const speed = orderEdgeSpeed(viewport.top, viewport.height, latestY, direction < 0, direction > 0);
    // Settings may have non-sortable services below the last drop target.
    const limit = Math.min(scroll.max() || initialMax, initialMax);
    const next = Math.max(0, Math.min(Math.max(off, limit), off + speed * .45));
    if (!speed || Math.abs(next - off) < .5) return;
    // Continue from the actual native offset even when the finger stops moving.
    scroll.scrollTo(next);
  }
  function schedule() {
    if (viewport && gesture?.activated && gesture.granted && tick === undefined) tick = setTimeout(followEdge, 8);
  }
  function start(e: Touch) {
    cancel(); options.audit?.('start');
    if (disposed || !options.current() || e.touches.length !== 1 || ![e.pageX, e.pageY].every(Number.isFinite)) return;
    const ids = [...options.ids()], release = ids.length > 1 && ids.includes(options.id) ? options.claim() : null;
    if (!release) return;
    options.audit?.('claim');
    const measured = Promise.all(ids.map(async id => {
      const f = await options.geometry.get(id)?.measure();
      if (!f || !Number.isFinite(f.pagePosition.y) || !Number.isFinite(f.bounds.size.height) || f.bounds.size.height <= 0) throw new Error('Unmeasured order row');
      return { id, bottom: f.pagePosition.y + f.bounds.size.height, center: f.pagePosition.y + f.bounds.size.height / 2, centerX: (f.pagePosition.x ?? 0) + (f.bounds.size.width ?? 0) / 2 };
    })).catch(() => null);
    const v: Gesture = gesture = { serial, generation: options.generation(), ids, finger: e.identifier, x: e.pageX, y: e.pageY, granted: false, activated: false, release, measured };
    latestY = e.pageY;
    originOffset = scroll?.offset() ?? 0;
    if (scroll) void Promise.all([scroll.viewport(), measured]).then(([frame, rows]) => {
      if (!frame || !rows || gesture !== v || !valid(v)) return;
      // Scroll reports its content size only after the first scroll event.
      initialMax = Math.max(0, originOffset + Math.max(...rows.map(row => row.bottom)) - frame.top - frame.height);
      const own = rows.find(row => row.id === options.id);
      grabInset = own ? Math.max(0, v.y - (2 * own.center - own.bottom)) : 0;
      viewport = frame;
      stopFollowing = scroll.follow(() => {
        if (!valid(v)) return cancel();
        if (!v.activated) return;
        project(v);
        schedule();
      });
      if (v.activated) project(v);
      schedule();
    }).catch(() => {});
    void measured.then(frames => { if (valid(v)) options.audit?.(frames ? 'measured' : 'unmeasured'); });
  }
  function move(e: Touch) {
    const v = gesture; if (!v) return;
    if (!valid(v) || e.touches.length !== 1 || e.identifier !== v.finger || ![e.pageX, e.pageY].every(Number.isFinite)) return cancel();
    options.audit?.('move');
    const dx = e.pageX - v.x, dy = e.pageY - v.y;
    if (Math.abs(e.pageY - latestY) > 1 || (!direction && Math.abs(dy) > 8)) direction = Math.sign(e.pageY - latestY || dy);
    latestY = e.pageY;
    if (!v.activated && Math.hypot(dx, dy) > 8) { v.activated = true; options.started?.(); options.audit?.('activate'); }
    if (v.activated) { project(v); options.horizontal?.(dx); schedule(); }
  }
  function finish(e: Touch) {
    const v = gesture; if (!v) return;
    if (e.identifier !== v.finger || e.touches.length !== 0 || !Number.isFinite(e.pageY)) return cancel();
    options.audit?.('release');
    const dy = displacement(v, e.pageY); reset();
    if (!v.granted || !v.activated) return;
    settling = v;
    void v.measured.then(frames => {
      if (settling === v) settling = undefined;
      if (!frames || !valid(v) || !member(v)) return options.audit?.('stale');
      const origin = frames.find(f => f.id === options.id); if (!origin) return;
      const distance = (f: typeof origin) => options.grid ? Math.hypot(f.centerX - origin.centerX - (e.pageX - v.x), f.center - origin.center - dy) : Math.abs(f.center - origin.center - dy);
      const over = frames.reduce((best, f) => distance(f) < distance(best) ? f : best, origin);
      if (over.id !== options.id) { options.audit?.('drop'); options.commit(over.id); }
    });
  }
  return {
    cancel, reconcile() { const v = gesture ?? settling; if (v && (!valid(v) || !member(v))) cancel(); }, dispose() { disposed = true; cancel(); },
    handlers: {
      onTouchStartCapture: start, onTouchMoveCapture: move, onTouchEndCapture: finish, onTouchCancelCapture: cancel,
      onStartShouldSetResponder: activeValid, onMoveShouldSetResponderCapture: activeValid, onResponderMove: move, onResponderRelease: finish,
      onResponderGrant: () => { if (!activeValid()) return false; gesture!.granted = true; options.audit?.('grant'); return true; },
      onResponderTerminationRequest: () => !activeValid(), onResponderTerminate: () => { options.audit?.('terminate'); cancel(); },
    },
  };
}
