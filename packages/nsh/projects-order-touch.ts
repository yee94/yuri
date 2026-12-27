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

export function orderEdgeSpeed(top: number, height: number, y: number, backward: boolean, forward: boolean) {
  const threshold = height * .2, bottom = top + height;
  if (height <= 0) return 0;
  if (backward && y < top + threshold) return -32 * Math.min(1, (top + threshold - y) / threshold);
  if (forward && y > bottom - threshold) return 32 * Math.min(1, (y - bottom + threshold) / threshold);
  return 0;
}
export type ProjectsSessionDragProjection = { id: string; over: string; x: number; y: number; width: number; height: number; shifts: ReadonlyMap<string, number> };

export const sessionDragHandlers = (drag: ReturnType<typeof createProjectsSessionDrag> | undefined, key: string, beforeStart?: () => void) => ({
  onTouchStartCapture: (e: Touch) => { beforeStart?.(); drag?.start(key, e); }, onTouchMoveCapture: (e: Touch) => drag?.move(key, e),
  onTouchEndCapture: (e: Touch) => drag?.finish(key, e), onTouchCancelCapture: () => drag?.cancel(),
  onMoveShouldSetResponderCapture: () => drag?.claimed(key) ?? false, onResponderGrant: () => drag?.claimed(key) ?? false,
  onResponderMove: (e: Touch) => drag?.move(key, e), onResponderRelease: (e: Touch) => drag?.finish(key, e),
  onResponderTerminate: () => drag?.cancel(), onResponderTerminationRequest: () => !drag?.claimed(key),
});

// NSH parks recycled/unbound virtualized <List> cells at y = -1e6 while Core::measure()
// still returns their parked frame. Filter any cell parked that far above content origin.
const PARKED_CELL_CONTENT_Y = -1e5;

function frameMetricsValid(f: Frame): boolean {
  return [f.x, f.y, f.width, f.height].every(Number.isFinite) && f.width > 0 && f.height > 0;
}

function framesOrdered(prev: Frame, next: Frame): boolean {
  return next.y > prev.y && prev.y + prev.height - next.y <= .01;
}

function framesValid(frames: readonly Frame[]): boolean {
  return frames.length >= 2 && frames.every((f, i) => frameMetricsValid(f) && (i === 0 || framesOrdered(frames[i - 1]!, f)));
}

function isParkedCell(f: Frame, viewportTop: number, originOffset: number, scale: number): boolean {
  return f.y - viewportTop + originOffset <= PARKED_CELL_CONTENT_Y * scale;
}

function selectPartialFrames(
  frames: readonly Frame[],
  anchorId: string,
  viewportTop: number,
  originOffset: number,
  scale: number,
): Frame[] {
  const live = frames.filter(f => frameMetricsValid(f) && !isParkedCell(f, viewportTop, originOffset, scale));
  const anchorIdx = live.findIndex(f => f.id === anchorId);
  if (anchorIdx < 0) return [];
  const own = live[anchorIdx]!;
  const before: Frame[] = [];
  let next = own;
  for (let i = anchorIdx - 1; i >= 0; i--) {
    const candidate = live[i]!;
    if (framesOrdered(candidate, next)) {
      before.push(candidate);
      next = candidate;
    }
  }
  before.reverse();
  const after: Frame[] = [];
  let prev = own;
  for (let i = anchorIdx + 1; i < live.length; i++) {
    const candidate = live[i]!;
    if (framesOrdered(prev, candidate)) {
      after.push(candidate);
      prev = candidate;
    }
  }
  return [...before, own, ...after];
}

function mergePartialFrames(
  existing: readonly Frame[],
  added: readonly Frame[],
  indexById: ReadonlyMap<string, number>,
  anchorId: string,
): Frame[] {
  const anchorIndex = indexById.get(anchorId) ?? 0;
  const candidates = [...added].sort(
    (a, b) => Math.abs((indexById.get(a.id) ?? 0) - anchorIndex) - Math.abs((indexById.get(b.id) ?? 0) - anchorIndex),
  );
  const merged = [...existing];
  for (const candidate of candidates) {
    const idx = indexById.get(candidate.id);
    if (idx === undefined) continue;
    let lo = 0, hi = merged.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((indexById.get(merged[mid]!.id) ?? 0) < idx) lo = mid + 1;
      else hi = mid;
    }
    if (merged[lo]?.id === candidate.id) continue;
    const prev = merged[lo - 1];
    const next = merged[lo];
    if ((!prev || framesOrdered(prev, candidate)) && (!next || framesOrdered(candidate, next))) {
      merged.splice(lo, 0, candidate);
    }
  }
  return merged;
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
  type Active = { serial: number; generation: number; id: string; finger: number; x: number; y: number; latestY: number; ids: string[]; mode: 'hold' | 'distance'; claimed: boolean; release?: () => void; frames?: Frame[]; measuredIds: Set<string>; skippedAt: Map<string, { offset: number; ref: unknown }>; measuringMissing: boolean; own?: Frame; viewport?: { top: number; height: number }; originOffset: number; over?: string; shifts: ReadonlyMap<string, number>; pendingScroll?: number; forward: boolean; backward: boolean };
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
    if (!allowPartial || !v.frames || !v.viewport || v.measuringMissing) return;
    const currentOffset = options.scroll.offset();
    const pending: Array<{ id: string; ref: unknown }> = [];
    for (const id of v.ids) {
      if (v.measuredIds.has(id)) continue;
      const ref = options.geometry.get(id);
      if (!ref) continue;
      const skipped = v.skippedAt.get(id);
      if (skipped && skipped.offset === currentOffset && skipped.ref === ref) continue;
      pending.push({ id, ref });
    }
    if (pending.length === 0) return;
    v.measuringMissing = true;
    try {
      const measured = await Promise.all(pending.map(entry => measureFrame(entry.id, v)));
      if (!valid(v) || !v.frames || !v.viewport) return;
      const scale = options.pageScale?.() ?? 1;
      const added = measured.filter(
        (f): f is Frame => !!f && frameMetricsValid(f) && !isParkedCell(f, v.viewport!.top, v.originOffset, scale),
      );
      if (added.length === 0) {
        for (const entry of pending) v.skippedAt.set(entry.id, { offset: currentOffset, ref: entry.ref });
        return;
      }
      const indexById = new Map(v.ids.map((id, i) => [id, i]));
      const merged = mergePartialFrames(v.frames, added, indexById, v.id);
      const acceptedIds = new Set(merged.map(f => f.id));
      for (const entry of pending) {
        if (acceptedIds.has(entry.id)) v.skippedAt.delete(entry.id);
        else v.skippedAt.set(entry.id, { offset: currentOffset, ref: entry.ref });
      }
      if (merged.length === v.frames.length || !framesValid(merged)) return;
      v.frames = merged;
      v.measuredIds = acceptedIds;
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
    const { top, height } = v.viewport, off = options.scroll.offset();
    if (v.pendingScroll !== undefined && Math.abs(v.pendingScroll - off) < .5) v.pendingScroll = undefined;
    const speed = orderEdgeSpeed(top, height, v.latestY, v.backward && off > 0, v.forward && off < options.scroll.max());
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
      const targetRefs = allowPartial ? targetIds.map(id => options.geometry.get(id)) : undefined;
      const [rawFrames, viewport] = await Promise.all([
        Promise.all(targetIds.map(id => measureFrame(id))),
        options.scroll.viewport(),
      ]);
      if (!valid(v)) { if (active === v) cancel(); return; }
      if (!viewport || viewport.height <= 0 || options.scroll.offset() !== v.originOffset) return cancel();
      const nonNull = rawFrames.filter((f): f is Frame => f !== null);
      const scale = options.pageScale?.() ?? 1;
      const frames = allowPartial
        ? selectPartialFrames(nonNull, v.id, viewport.top, v.originOffset, scale)
        : nonNull;
      if (!allowPartial && frames.length !== targetIds.length) return cancel();
      if (!framesValid(frames)) return cancel();
      v.frames = frames;
      v.measuredIds = new Set(frames.map(f => f.id));
      if (allowPartial && targetRefs) {
        for (let i = 0; i < targetIds.length; i++) {
          const id = targetIds[i]!;
          if (!v.measuredIds.has(id)) {
            v.skippedAt.set(id, { offset: v.originOffset, ref: targetRefs[i] });
          }
        }
      }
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
      const v: Active = active = { serial, generation: options.generation(), id, finger: e.identifier, x: e.pageX, y: e.pageY, latestY: e.pageY, ids, mode, claimed: false, measuredIds: new Set(), skippedAt: new Map(), measuringMissing: false, originOffset: options.scroll.offset(), shifts: new Map(), forward: false, backward: false };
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
