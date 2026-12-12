import { batch, cleanup, createAnimatedValue, effect, reduceMotion, signal, untracked, View, type JSX } from 'nsh';
import { bottomScrollDelta, type TranscriptViewport } from './send-flight-plan';

/** Every compensation springs from where it is shown, keeping its speed when another layout change interrupts it. */
export const REPLY_MOTION_SPRING = { stiffness: 185, damping: 28, mass: 1 } as const;
const replySpring = REPLY_MOTION_SPRING;
/** The reply status is in the footer, after every transcript row. */
const tailKey = '\u0000session-reply-tail';

type Row = { key: string; value: ReturnType<typeof createAnimatedValue>; bias: number; moved: boolean; translationPaused?: () => boolean };
type LayoutChange = { netDelta: number; scrollDelta: number };
export type TranscriptScrollFrame = { offset: number; contentHeight: number; viewportHeight: number };
/** A tracked box that keeps a footprint for a reader away from the latest end. */
type Holder = { relax: () => void; release: (animated: boolean) => void };

/**
 * The List applies the final footprint in reading order. Native translation bridges its visual displacement.
 * Whole rows and the status scroll together visually, using their full height.
 * Metrics describe the last measured List layout before the pending batch commits.
 * `hold` reports a reader away from the latest end: while motion is off for them, tracked boxes keep their footprint.
 */
export function createSessionReplyMotion(enabled: () => boolean, indexOf: (key: string) => number | undefined, metrics?: () => TranscriptViewport | null, hold?: () => boolean, retainBindings?: () => boolean) {
  const active = () => enabled() && !reduceMotion();
  // A tail that shrinks under a released reader (a reasoning block or Activity folding, the streaming floor or reply
  // status going away) would let the List clamp them to the end. Its footprint stays until they follow again.
  const holding = () => !enabled() && hold?.() === true;
  // A held reader's rows (or warm-retained desktop chats paused in background) stay bound to their translation so
  // resuming never tears down and re-creates dozens of native AnimatedValues in a single switch frame.
  const bindable = () => active() || (holding() || retainBindings?.() === true) && !reduceMotion(), position = (key: string) => key === tailKey ? Infinity : indexOf(key);
  const rows = new Map<string, Row>(), holders = new Set<Holder>(), launching = new Set<Row>(), pending = new Map<string, { delta: number; apply: () => void }>(), observers = new Set<{ key: string; listener: (delta: number, change: LayoutChange) => void }>();
  let scrollFrame: TranscriptScrollFrame | undefined, measuredViewport: TranscriptViewport | undefined, estimatedViewport: TranscriptViewport | undefined, dragging = false, dragMoved = false, releasing = false, frame: number | undefined, launch: number | undefined;

  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame); if (launch !== undefined) cancelAnimationFrame(launch);
    frame = launch = undefined; pending.clear(); launching.clear(); measuredViewport = estimatedViewport = undefined;
    for (const row of rows.values()) {
      if (!row.moved && row.bias === 0) continue;
      row.bias = 0; row.moved = false; row.value.setOffset(0); row.value.set(0);
    }
  }
  effect(() => { if (!active()) untracked(cancel); }); cleanup(cancel);
  function flush() {
    if (frame !== undefined) cancelAnimationFrame(frame); frame = undefined; if (!pending.size) return;
    const updates = [...pending.entries()], changes: { position: number; delta: number }[] = []; pending.clear(); let netDelta = 0;
    // A release compensates the List's clamp like a following reader's shrink, though the reader is not following.
    if (active() || releasing) for (const [key, { delta }] of updates) { const pos = position(key); if (pos !== undefined && delta !== 0) { changes.push({ position: pos, delta }); netDelta += delta; } }
    if (changes.length) { const m = metrics?.(); if (m && (m.contentHeight !== measuredViewport?.contentHeight || m.viewportHeight !== measuredViewport.viewportHeight)) measuredViewport = estimatedViewport = { ...m }; }
    const compensate = changes.length > 0 && (!metrics || !!estimatedViewport), scrollDelta = bottomScrollDelta(netDelta, estimatedViewport);
    // Native scroll metrics can arrive after the next height commit has already been queued.
    if (estimatedViewport) estimatedViewport = { ...estimatedViewport, contentHeight: estimatedViewport.contentHeight + netDelta };
    const upward = (key: string) => { const idx = position(key); return idx === undefined ? 0 : scrollDelta - changes.reduce((p, c) => c.position < idx ? p + c.delta : p, 0); };
    batch(() => {
      for (const [, { apply }] of updates) apply();
      if (!compensate) return;
      for (const row of rows.values()) {
        if (row.translationPaused?.()) continue;
        const delta = upward(row.key);
        // Adds the displacement to the shown position without resetting its sampled value or speed.
        if (Math.abs(delta) >= .5) { row.bias += delta; row.moved = true; row.value.setOffset(row.bias); launching.add(row); }
      }
      const change = { netDelta, scrollDelta };
      for (const { key, listener } of observers) if (position(key) !== undefined) listener(upward(key), change);
      if (launching.size) launch ??= requestAnimationFrame(start);
    });
    releasing = false;
  }
  // Changes committed in neighbouring frames (rows and the List footer lay out separately) start moving together,
  // so opposite changes cancel on every box instead of nudging it.
  function start() {
    if (pending.size) flush(); if (launch !== undefined) cancelAnimationFrame(launch); launch = undefined;
    for (const target of launching) void target.value.spring(-target.bias, replySpring).catch(() => {}); launching.clear();
  }
  /** Drops every footprint kept for the reader, springing the rows from where they are shown. */
  function release() { const animated = !reduceMotion(); releasing = animated; for (const h of holders) h.release(animated); if (!pending.size) releasing = false; }
  return {
    active, bindable,
    /** Tracked boxes grow at once and shrink only by what lies below the reader: they are away from the latest end. */ holding,
    /** Distance the reader still has below the viewport, from the last scroll frame; zero until one arrives. */
    distance: () => scrollFrame ? Math.max(0, scrollFrame.contentHeight - scrollFrame.viewportHeight - scrollFrame.offset) : 0,
    /** A box that dropped `amount` of footprint spends it from the room below the reader, so boxes never spend it twice. */
    claim(amount: number) { if (scrollFrame) scrollFrame = { ...scrollFrame, contentHeight: scrollFrame.contentHeight - amount }; },
    hold(holder: Holder) { holders.add(holder); return () => { holders.delete(holder); }; },
    /**
     * The transcript scrolled. A held reader moving away from the end gives back the footprint that is now below
     * the viewport, unseen. Pushing toward the end (overscroll past the held end or a later offset) releases it.
     */
    scrolled(f: TranscriptScrollFrame | null) {
      const prev = scrollFrame; scrollFrame = f ?? undefined; if (!f) return;
      if (dragging && prev && f.offset !== prev.offset) dragMoved = true;
      if (!holding() || !holders.size) return;
      if ((prev !== undefined && f.offset - prev.offset > 1) || f.offset - (f.contentHeight - f.viewportHeight) > 1) release(); else for (const h of holders) h.relax();
    },
    /** A drag that never moves the transcript is a push against the end: where no overscroll is reported, it releases on lift. */
    dragStart() { dragging = true; dragMoved = false; },
    dragEnd() { const pushed = dragging && !dragMoved; dragging = false; if (pushed && holding()) release(); },
    /** The native translation compensating the row's latest screen displacement. */
    offset: (key: string) => active() ? rows.get(key)?.value : undefined,
    /** Reads the displacement shown for `key`'s content, for diagnostics and fixtures. */
    displacement: async (key: string) => { const r = rows.get(key); return r && active() ? r.value.getValue() : 0; },
    /** Registers a mounted box; its values stay bound for its lifetime. */
    register(key: string, translationPaused?: () => boolean) { const row: Row = { key, value: createAnimatedValue(0), bias: 0, moved: false, translationPaused }; rows.set(key, row); return { translateY: row.value, dispose() { if (rows.get(key) === row) rows.delete(key); launching.delete(row); void row.value.stop().catch(() => {}); } }; },
    /** Reports the signed upward movement of the untransformed row top, even when only its surrounding footprint changes. */
    observe(key: string, listener: (delta: number, change: LayoutChange) => void) { const e = { key, listener }; observers.add(e); return () => { observers.delete(e); }; },
    schedule(key: string, delta: number, apply: () => void) { pending.set(key, { delta, apply }); frame ??= requestAnimationFrame(flush); },
    remove(key: string) { pending.delete(key); },
  };
}
type SessionReplyMotion = ReturnType<typeof createSessionReplyMotion>;
/** Commits the measured footprint once, with no per-frame height or clipping on the content. */
type MotionBoxProps = { motion: SessionReplyMotion; rowKey: string; track: boolean; entering: boolean; gap: number; translationPaused?: boolean; children?: JSX.Element; testID?: string };
function MotionBox(props: MotionBoxProps) {
  // A recycled List cell needs a nonzero footprint to mount and measure its contents.
  const height = signal<number | undefined>(props.entering && props.motion.active() ? 1 : undefined), registered = signal(false);
  let natural: { width: number; height: number } | undefined, bound: ReturnType<SessionReplyMotion['register']> | undefined, boundKey: string | undefined, previousKey: string | undefined, held = false, unhold: (() => void) | undefined;
  const detachBound = () => { if (bound) { const old = bound; bound = boundKey = undefined; old.dispose(); } }, detachHold = () => { if (unhold) { const fn = unhold; unhold = undefined; fn(); } }, keptAbove = () => { const shown = height(); return held && natural && shown !== undefined && shown > natural.height ? { shown, natural: natural.height } : undefined; };
  const ensureHold = () => {
    if (unhold) return;
    unhold = props.motion.hold({
      relax() { const k = keptAbove(); if (!k) return; const next = Math.max(k.natural, k.shown - props.motion.distance()); if (next < k.shown) { props.motion.claim(k.shown - next); height.set(next); } },
      release(animated) { const k = keptAbove(); if (!k) return; if (animated) props.motion.schedule(props.rowKey, k.natural - k.shown, () => height.set(k.natural)); else { props.motion.remove(props.rowKey); height.set(k.natural); } },
    });
  };
  effect(() => {
    const active = props.motion.active(), holding = props.motion.holding(), bindable = props.motion.bindable(), key = props.rowKey;
    untracked(() => {
      if (previousKey !== undefined && previousKey !== key) { props.motion.remove(previousKey); natural = undefined; held = false; height.set(props.entering && active ? 1 : undefined); }
      previousKey = key;
      if (bindable) { if (bound && boundKey !== key) detachBound(); if (!bound) { boundKey = key; bound = props.motion.register(key, () => props.translationPaused === true); } registered.set(true); }
      else { props.motion.remove(key); detachBound(); registered.set(false); }
      const released = held; held = props.track && holding;
      if (held) ensureHold();
      else detachHold();
      if (props.track && active) { /* The reader followed again: a held footprint settles like any reply change, from where it is shown. */ if (natural) { const next = natural.height, shown = height(); if (released && shown !== undefined && shown !== next) props.motion.schedule(key, next - shown, () => height.set(next)); else height.set(next); } }
      else if (held) { const shown = height(); if (natural && (shown === undefined || natural.height > shown)) height.set(natural.height); }
      else { props.motion.remove(key); height.set(undefined); }
    });
  });
  cleanup(() => { detachHold(); props.motion.remove(boundKey ?? props.rowKey); detachBound(); });
  // Translations sit on views whose style never follows the height lock: restyling a view rebinds its translation a frame late.
  const activeTransform = () => registered() && props.motion.bindable() && !props.translationPaused && bound ? [{ translateY: bound.translateY }] : undefined;
  return <View style={{ transform: activeTransform() }}><View testID={props.testID} style={{ height: height(), opacity: height() === 1 && props.entering ? 0 : undefined }}>
    <View style={{ flexShrink: 0, paddingBottom: props.gap }} onLayout={props.motion.active() || props.track || props.entering ? event => {
      const { width: nextWidth, height: next } = event.bounds.size; if (nextWidth <= 0) return;
      const shown = height(), resized = natural !== undefined && natural.width !== nextWidth; natural = { width: nextWidth, height: next };
      if (props.track && props.motion.holding()) {
        // Growth lands below the released reader at once. A shrink gives back only what lies below the viewport,
        // so the reader's position holds; the rest stays until they push toward the end or follow again.
        if (resized || shown === undefined || next > shown) height.set(next);
        else if (next < shown) { const kept = Math.max(next, shown - props.motion.distance()); if (kept < shown) { props.motion.claim(shown - kept); height.set(kept); } }
        return;
      }
      // An untracked row still records its size, so tracking resumes from its current height.
      if (!props.track || !props.motion.active()) return;
      if (resized || shown === undefined) { props.motion.remove(props.rowKey); height.set(next); }
      else if (Math.abs(next - shown) >= 0.5) props.motion.schedule(props.rowKey, next - shown, () => height.set(next)); else props.motion.remove(props.rowKey);
    } : undefined}>{props.children}</View>
  </View></View>;
}
export const SessionReplyMotionRow = (props: MotionBoxProps) => <MotionBox {...props} />;
/** Reply status in the List footer, after the last transcript row. */
export const SessionReplyMotionTail = (props: { motion: SessionReplyMotion; enabled: boolean; gap: number; children?: JSX.Element }) => <MotionBox motion={props.motion} rowKey={tailKey} track={props.enabled} entering={false} gap={props.gap}>{props.children}</MotionBox>;
