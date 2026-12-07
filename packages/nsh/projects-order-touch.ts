type Touch = { identifier: number; pageX: number; pageY: number; touches: readonly { identifier: number }[] };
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

/** Mobile Projects uses the Web TouchSensor contract: 350ms hold, 6pt tolerance. */
export function createProjectsSessionDrag(options: {
  ids(): string[]; geometry: ProjectsSessionGeometry; current(): boolean; generation(): number;
  scroll: ProjectsOrderScroll; changed(value: ProjectsSessionDragProjection | null): void; commit(active: string, over: string, visibleIDs: readonly string[]): void;
}) {
  type Active = { serial: number; generation: number; id: string; finger: number; x: number; y: number; latestY: number; ids: string[]; claimed: boolean; release?: () => void; frames?: Frame[]; own?: Frame; viewport?: { top: number; height: number }; originOffset: number; over?: string; shifts: ReadonlyMap<string, number>; pendingScroll?: number; forward: boolean; backward: boolean };
  let serial = 0, disposed = false, suppressed: string | undefined, hold: ReturnType<typeof setTimeout> | undefined, tick: ReturnType<typeof setTimeout> | undefined, prevProj: ProjectsSessionDragProjection | null = null, active: Active | undefined;
  const valid = (v: Active) => !disposed && v === active && v.serial === serial && v.generation === options.generation() && options.current();
  const sameIDs = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i]);
  function cancel(suppress = true) {
    if (active && suppress) suppressed = active.id;
    serial++; clearTimeout(hold); clearTimeout(tick); hold = tick = undefined;
    active?.release?.(); active = undefined;
    if (prevProj) { prevProj = null; options.changed(null); }
  }
  function project(v: Active) {
    const { frames, own } = v; if (!frames || !own) return;
    const dy = v.latestY - v.y, center = own.y + own.height / 2 + dy + options.scroll.offset() - v.originOffset;
    let lo = 0, hi = frames.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1, f = frames[mid]!; if (f.y + f.height / 2 < center) lo = mid + 1; else hi = mid; }
    const before = frames[Math.max(0, lo - 1)]!, after = frames[Math.min(frames.length - 1, lo)]!;
    const target = Math.abs(before.y + before.height / 2 - center) <= Math.abs(after.y + after.height / 2 - center) ? before : after;
    if (v.over !== target.id) {
      v.over = target.id;
      const ordered = [...frames], from = ordered.indexOf(own), to = ordered.indexOf(target), shifts = new Map<string, number>();
      ordered.splice(from, 1); ordered.splice(to, 0, own);
      let top = frames[0]!.y;
      ordered.forEach((f, i) => { if (f !== own && top !== f.y) shifts.set(f.id, top - f.y); top += f.height + (i + 1 < frames.length ? frames[i + 1]!.y - (frames[i]!.y + frames[i]!.height) : 0); });
      v.shifts = shifts;
    }
    if (prevProj?.id === v.id && prevProj.over === target.id && prevProj.y === own.y + dy) return;
    options.changed(prevProj = { id: v.id, over: target.id, x: own.x, y: own.y + dy, width: own.width, height: own.height, shifts: v.shifts });
  }
  function autoScroll() {
    tick = undefined; const v = active;
    if (!v || !valid(v)) return cancel();
    if (!v.frames || !v.viewport) return;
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
  async function activate(v: Active) {
    hold = undefined; const release = valid(v) ? options.scroll.claim() : null;
    if (!release) return cancel();
    v.release = release; v.claimed = true; suppressed = v.id; v.originOffset = options.scroll.offset();
    try {
      const [frames, viewport] = await Promise.all([
        Promise.all(v.ids.map(async id => { const f = await options.geometry.get(id)?.measure(); if (!f) throw new Error('Unmeasured session row'); return { id, x: f.pagePosition.x, y: f.pagePosition.y, width: f.bounds.size.width, height: f.bounds.size.height }; })),
        options.scroll.viewport(),
      ]);
      if (!valid(v)) return;
      const invalid = frames.some((f, i) => { const p = frames[i - 1]; return ![f.x, f.y, f.width, f.height].every(Number.isFinite) || f.width <= 0 || f.height <= 0 || (!!p && (f.y <= p.y || p.y + p.height - f.y > .01)); });
      if (!viewport || viewport.height <= 0 || options.scroll.offset() !== v.originOffset || invalid) return cancel();
      v.frames = frames; v.own = frames.find(f => f.id === v.id); v.viewport = viewport; project(v); tick = setTimeout(autoScroll, 16);
    } catch { if (active === v) cancel(); }
  }
  return {
    start(id: string, e: Touch) {
      cancel(false); suppressed = undefined; const ids = options.ids();
      if (disposed || !options.current() || ids.length < 2 || !ids.includes(id) || e.touches.length !== 1) return;
      const v: Active = active = { serial, generation: options.generation(), id, finger: e.identifier, x: e.pageX, y: e.pageY, latestY: e.pageY, ids, claimed: false, originOffset: options.scroll.offset(), shifts: new Map(), forward: false, backward: false };
      hold = setTimeout(() => { void activate(v); }, 350);
    },
    move(id: string, e: Touch) {
      const v = active; if (!v || id !== v.id) return;
      if (!valid(v) || e.touches.length !== 1 || e.identifier !== v.finger) return cancel();
      const prevY = v.latestY; v.latestY = e.pageY;
      if (!v.claimed) { if (Math.hypot(e.pageX - v.x, e.pageY - v.y) > 6) cancel(); return; }
      v.forward ||= v.latestY > prevY; v.backward ||= v.latestY < prevY; project(v);
      if (!tick && v.frames) tick = setTimeout(autoScroll, 16);
    },
    finish(id: string, e?: Pick<Touch, 'identifier' | 'touches'> & Partial<Pick<Touch, 'pageY'>>) {
      const v = active; if (!v || id !== v.id) return;
      if (e && (e.identifier !== v.finger || e.touches.length > 0)) return cancel();
      if (valid(v)) { if (typeof e?.pageY === 'number' && Number.isFinite(e.pageY)) v.latestY = e.pageY; project(v); }
      const over = v.over, commit = valid(v) && v.frames && over && over !== v.id && sameIDs(options.ids(), v.ids);
      cancel(v.claimed); if (commit && over) options.commit(v.id, over, v.ids);
    },
    claimed: (id: string) => !!active && active.id === id && active.claimed && valid(active),
    consumeClick(id: string) { if (suppressed !== id) return false; suppressed = undefined; return true; },
    reconcile(ids: string[]) { if (active && (!valid(active) || !sameIDs(ids, active.ids))) cancel(); },
    cancel: () => cancel(), dispose() { disposed = true; cancel(); },
  };
}
