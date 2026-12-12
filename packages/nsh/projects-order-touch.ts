type Touch = {
  identifier: number;
  pageX: number;
  pageY: number;
  touches: readonly { identifier: number }[];
  pointerType?: 'mouse' | 'touch' | 'pen';
  modifiers?: { control?: boolean; alt?: boolean; shift?: boolean; platform?: boolean };
};
type Frame = { id: string; x: number; y: number; width: number; height: number };
export type ProjectsSessionGeometry = Map<string, { measure(): Promise<{ pagePosition: { x: number; y: number }; bounds: { size: { width: number; height: number } } } | null> }>;
export type ProjectsOrderScroll = { viewport(): Promise<{ top: number; height: number } | null>; offset(): number; max(): number; scrollTo(y: number): void; claim(): (() => void) | null };
export type ProjectsSessionDragProjection = { id: string; over: string; x: number; y: number; width: number; height: number; shifts: ReadonlyMap<string, number> };

export const sessionDragHandlers = (drag: ReturnType<typeof createProjectsSessionDrag> | undefined, key: string, beforeStart?: () => void) => ({
  onTouchStartCapture: (e: Touch) => { beforeStart?.(); drag?.start(key, e); }, onTouchMoveCapture: (e: Touch) => drag?.move(key, e),
  onTouchEndCapture: (e: Touch) => drag?.finish(key, e), onTouchCancelCapture: () => drag?.cancel(),
  onMoveShouldSetResponderCapture: () => drag?.claimed(key) ?? false, onResponderGrant: () => drag?.claimed(key) ?? false,
  onResponderMove: (e: Touch) => drag?.move(key, e), onResponderRelease: (e: Touch) => drag?.finish(key, e),
  onResponderTerminate: () => drag?.cancel(), onResponderTerminationRequest: () => !drag?.claimed(key),
});

function framesValid(frames: readonly Frame[]): boolean {
  return frames.length >= 2 && !frames.some((f, i) => {
    const p = frames[i - 1];
    return ![f.x, f.y, f.width, f.height].every(Number.isFinite) || f.width <= 0 || f.height <= 0 || (!!p && (f.y <= p.y || p.y + p.height - f.y > .01));
  });
}

/**
 * Shared session drag engine for NSH mobile and desktop:
 * - Touch (`hold`): Web TouchSensor contract (350ms hold, 6pt tolerance).
 * - Mouse (`distance` / `auto` with `pointerType === 'mouse'`): Web MouseSensor contract (8pt distance, zero hold delay).
 */
export function createProjectsSessionDrag(options: {
  ids(): string[]; geometry: ProjectsSessionGeometry; current(): boolean; generation(): number;
  scroll: ProjectsOrderScroll; changed(value: ProjectsSessionDragProjection | null): void; commit(active: string, over: string, visibleIDs: readonly string[]): void;
  batch?: (fn: () => void) => void;
  pageScale?: () => number;
  /** On tappable session rows a hold only arms sorting. Measure movement from that point. */
  holdMovePx?: number;
  onLift?: () => void;
  activation?: 'hold' | 'distance' | 'auto'; distancePx?: number; holdMs?: number; allowPartialGeometry?: boolean; computeShifts?: boolean | (() => boolean);
}) {
  type Active = { serial: number; generation: number; id: string; finger: number; x: number; y: number; latestY: number; ids: string[]; mode: 'hold' | 'distance'; claimed: boolean; release?: () => void; frames?: Frame[]; measuredIds: Set<string>; measuringMissing: boolean; own?: Frame; viewport?: { top: number; height: number }; originOffset: number; over?: string; shifts: ReadonlyMap<string, number>; pendingScroll?: number; forward: boolean; backward: boolean };
  const activationMode = options.activation ?? 'hold', distancePx = options.distancePx ?? 8, holdMs = options.holdMs ?? 350, allowPartial = options.allowPartialGeometry === true;
  const shouldComputeShifts = () => typeof options.computeShifts === 'function' ? options.computeShifts() : (options.computeShifts ?? true);
  const runBatch = (fn: () => void) => (options.batch ? options.batch(fn) : fn());
  let serial = 0, disposed = false, suppressed: string | undefined, hold: ReturnType<typeof setTimeout> | undefined, tick: ReturnType<typeof setTimeout> | undefined, prevProj: ProjectsSessionDragProjection | null = null, active: Active | undefined;
  const valid = (v: Active) => !disposed && v === active && v.serial === serial && v.generation === options.generation() && options.current();
  const sameIDs = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i]);
  let pendingDrop = false;
  let armedY: number | undefined;
  function cancel(suppress = true) {
    armedY = undefined;
    pendingDrop = false;
    if (active && suppress) suppressed = active.id;
    serial++; clearTimeout(hold); clearTimeout(tick); hold = tick = undefined;
    active?.release?.(); active = undefined;
    if (prevProj) { prevProj = null; options.changed(null); }
  }
  function targetAt(v: Active) {
    const { frames, own } = v; if (!frames || !own) return;
    const dy = v.latestY - v.y, center = own.y + own.height / 2 + dy + options.scroll.offset() - v.originOffset;
    let lo = 0, hi = frames.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1, f = frames[mid]!; if (f.y + f.height / 2 < center) lo = mid + 1; else hi = mid; }
    const before = frames[Math.max(0, lo - 1)]!, after = frames[Math.min(frames.length - 1, lo)]!;
    return Math.abs(before.y + before.height / 2 - center) <= Math.abs(after.y + after.height / 2 - center) ? before : after;
  }
  function project(v: Active) {
    const { frames, own } = v;
    const target = targetAt(v);
    if (!frames || !own || !target) return;
    const dy = v.latestY - v.y;
    if (v.over !== target.id) {
      v.over = target.id;
      if (shouldComputeShifts()) {
        const ordered = [...frames], from = ordered.indexOf(own), to = ordered.indexOf(target), shifts = new Map<string, number>();
        ordered.splice(from, 1); ordered.splice(to, 0, own);
        let top = frames[0]!.y;
        const scale = options.pageScale?.() ?? 1;
        ordered.forEach((f, i) => { if (f !== own && top !== f.y) shifts.set(f.id, (top - f.y) / scale); top += f.height + (i + 1 < frames.length ? frames[i + 1]!.y - (frames[i]!.y + frames[i]!.height) : 0); });
        v.shifts = shifts;
      } else if (v.shifts.size > 0) {
        v.shifts = new Map();
      }
    }
    if (prevProj?.id === v.id && prevProj.over === target.id && prevProj.y === own.y + dy) return;
    const lifting = !prevProj;
    options.changed(prevProj = { id: v.id, over: target.id, x: own.x, y: own.y + dy, width: own.width, height: own.height, shifts: v.shifts });
    if (lifting) options.onLift?.();
  }
  async function measureFrame(id: string, scrolling?: Active): Promise<Frame | null> {
    const f = await options.geometry.get(id)?.measure();
    if (!f) return null;
    const scale = options.pageScale?.() ?? 1;
    const delta = scrolling ? options.scroll.offset() - scrolling.originOffset : 0;
    return { id, x: f.pagePosition.x, y: f.pagePosition.y + delta, width: f.bounds.size.width * scale, height: f.bounds.size.height * scale };
  }
  async function measureMissing(v: Active) {
    if (!allowPartial || !v.frames || v.measuringMissing) return;
    const pending = v.ids.filter(id => !v.measuredIds.has(id) && options.geometry.has(id));
    if (pending.length === 0) return;
    v.measuringMissing = true;
    try {
      const measured = await Promise.all(pending.map(id => measureFrame(id, v)));
      if (!valid(v) || !v.frames) return;
      const added = measured.filter((f): f is Frame => !!f && [f.x, f.y, f.width, f.height].every(Number.isFinite) && f.width > 0 && f.height > 0);
      if (added.length === 0) return;
      const indexById = new Map(v.ids.map((id, i) => [id, i]));
      const byId = new Map(v.frames.map(f => [f.id, f]));
      for (const f of added) if (!byId.has(f.id)) byId.set(f.id, f);
      const merged = [...byId.values()].sort((a, b) => (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0));
      if (!framesValid(merged)) return;
      v.frames = merged;
      for (const f of added) v.measuredIds.add(f.id);
      v.own = merged.find(f => f.id === v.id) ?? v.own;
      v.over = undefined;
      project(v);
    } catch {
      // Ignore transient unmount during virtualized scroll; already-measured frames remain valid.
    } finally {
      v.measuringMissing = false;
    }
  }
  function autoScroll() {
    tick = undefined; const v = active;
    if (!v || !valid(v)) return cancel();
    if (!v.frames || !v.viewport) return;
    if (allowPartial) void measureMissing(v);
    project(v);
    const { top, height } = v.viewport, thr = height * .2, bottom = top + height, off = options.scroll.offset();
    if (v.pendingScroll !== undefined && Math.abs(v.pendingScroll - off) < .5) v.pendingScroll = undefined;
    const speed = v.backward && v.latestY <= top + thr && off > 0 ? -32 * Math.min(1, (top + thr - v.latestY) / thr) : v.forward && v.latestY >= bottom - thr && off < options.scroll.max() ? 32 * Math.min(1, (v.latestY - bottom + thr) / thr) : 0;
    if (speed && (v.pendingScroll === undefined || Math.abs(v.pendingScroll - off) < .5)) {
      const next = Math.max(0, Math.min(options.scroll.max(), off + speed));
      if (next !== off) { v.pendingScroll = next; options.scroll.scrollTo(next); }
    }
    if (speed || v.pendingScroll !== undefined) tick = setTimeout(autoScroll, 16);
  }
  function drop(v: Active) {
    const over = targetAt(v)?.id;
    const commit = valid(v) && over && over !== v.id && sameIDs(options.ids(), v.ids);
    runBatch(() => { cancel(v.claimed); if (commit && over) options.commit(v.id, over, v.ids); });
  }
  async function activate(v: Active) {
    hold = undefined; const release = valid(v) ? options.scroll.claim() : null;
    if (!release) return cancel();
    v.release = release; v.claimed = true; suppressed = v.id; v.originOffset = options.scroll.offset();
    try {
      const targetIds = allowPartial ? v.ids.filter(id => options.geometry.has(id)) : v.ids;
      if (allowPartial && (!targetIds.includes(v.id) || targetIds.length < 2)) return cancel();
      const [rawFrames, viewport] = await Promise.all([
        Promise.all(targetIds.map(id => measureFrame(id))),
        options.scroll.viewport(),
      ]);
      if (!valid(v)) { if (active === v) cancel(); return; }
      const frames = rawFrames.filter((f): f is Frame => f !== null);
      if (!allowPartial && frames.length !== targetIds.length) return cancel();
      if (!viewport || viewport.height <= 0 || options.scroll.offset() !== v.originOffset || !framesValid(frames)) return cancel();
      v.frames = frames;
      v.measuredIds = new Set(frames.map(f => f.id));
      v.own = frames.find(f => f.id === v.id);
      if (!v.own) return cancel();
      if (pendingDrop) return drop(v);
      v.viewport = viewport; project(v); tick = setTimeout(autoScroll, 16);
    } catch { if (active === v) cancel(); }
  }
  return {
    start(id: string, e: Touch, modeOverride?: 'hold' | 'distance') {
      cancel(false); suppressed = undefined; const ids = options.ids();
      if (disposed || !options.current() || ids.length < 2 || !ids.includes(id) || e.touches.length !== 1) return;
      if (e.pointerType === 'mouse' && e.modifiers?.control) return;
      const mode: 'hold' | 'distance' =
        modeOverride
          ? modeOverride
          : activationMode === 'distance'
            ? 'distance'
            : activationMode === 'auto'
              ? e.pointerType === 'touch' ? 'hold' : 'distance'
              : e.pointerType === 'mouse' ? 'distance' : 'hold';
      const v: Active = active = { serial, generation: options.generation(), id, finger: e.identifier, x: e.pageX, y: e.pageY, latestY: e.pageY, ids, mode, claimed: false, measuredIds: new Set(), measuringMissing: false, originOffset: options.scroll.offset(), shifts: new Map(), forward: false, backward: false };
      if (mode === 'hold') hold = setTimeout(() => {
        if (!valid(v)) { if (active === v) cancel(); return; }
        if (options.holdMovePx) armedY = v.latestY;
        else void activate(v);
      }, holdMs);
    },
    move(id: string, e: Touch) {
      const v = active; if (!v || id !== v.id || pendingDrop) return;
      if (!valid(v) || e.touches.length !== 1 || e.identifier !== v.finger) return cancel();
      const prevY = v.latestY; v.latestY = e.pageY;
      if (!v.claimed) {
        if (armedY !== undefined && options.holdMovePx) {
          const dy = v.latestY - armedY;
          if (Math.abs(dy) >= options.holdMovePx) {
            v.forward = dy > 0; v.backward = dy < 0;
            void activate(v);
          }
          return;
        }
        const dist = Math.hypot(e.pageX - v.x, e.pageY - v.y);
        if (v.mode === 'distance') {
          if (dist >= distancePx) {
            v.forward ||= v.latestY > prevY; v.backward ||= v.latestY < prevY;
            void activate(v);
          }
          return;
        }
        // Losing eligibility for sorting alone must not eat a native press.
        if (dist > 6) cancel(!options.holdMovePx || dist > 10);
        return;
      }
      v.forward ||= v.latestY > prevY; v.backward ||= v.latestY < prevY;
      if (allowPartial) void measureMissing(v);
      project(v);
      if (!tick && v.frames) tick = setTimeout(autoScroll, 16);
    },
    finish(id: string, e?: Pick<Touch, 'identifier' | 'touches'> & Partial<Pick<Touch, 'pageY'>>) {
      const v = active; if (!v || id !== v.id || pendingDrop) return;
      if (e && (e.identifier !== v.finger || e.touches.length > 0)) return cancel();
      if (!valid(v)) return cancel(v.claimed);
      if (typeof e?.pageY === 'number' && Number.isFinite(e.pageY)) v.latestY = e.pageY;
      // A pointer can cross the threshold and release within one native layout turn.
      if ((v.mode === 'distance' || options.holdMovePx) && v.claimed && !v.frames) {
        pendingDrop = true;
        return;
      }
      drop(v);
    },
    claimed: (id: string) => !!active && active.id === id && active.claimed && valid(active),
    moved: (id: string) => !!active && active.id === id && active.claimed && (active.forward || active.backward) && valid(active),
    consumeClick(id: string) { if (suppressed !== id) return false; suppressed = undefined; return true; },
    reconcile(ids: string[]) { if (active && (!valid(active) || !sameIDs(ids, active.ids))) cancel(); },
    cancel: () => cancel(), dispose() { disposed = true; cancel(); },
  };
}
