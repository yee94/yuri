import { batch, cleanup, createAnimatedValue, effect, reduceMotion, signal, untracked, View, type JSX } from 'nsh';
import { bottomScrollDelta, type TranscriptViewport } from './send-flight-plan';

/** Every compensation springs from where it is shown, keeping its speed when another layout change interrupts it. */
export const REPLY_MOTION_SPRING = { stiffness: 121, damping: 22, mass: 1 } as const;
const replySpring = REPLY_MOTION_SPRING;
/** The reply status is in the footer, after every transcript row. */
const tailKey = '\u0000session-reply-tail';

type Row = { key: string; value: ReturnType<typeof createAnimatedValue>; bias: number; moved: boolean; translationPaused?: () => boolean };
type LayoutChange = { netDelta: number; scrollDelta: number };
/** Large stream batches and folds can move the virtualized window beyond the mounted rows. */
const MAX_REPLY_COMPENSATION = 240;

/**
 * The List applies the final footprint in reading order. Native translation bridges its visual displacement.
 * Whole rows and the status scroll together visually, using their full height.
 * Metrics describe the last measured List layout before the pending batch commits.
 */
export function createSessionReplyMotion(enabled: () => boolean, indexOf: (key: string) => number | undefined, metrics?: () => TranscriptViewport | null, retainBindings?: () => boolean) {
  const active = () => enabled() && !reduceMotion();
  // Warm-retained desktop chats paused in background stay bound to their translation so
  // resuming never tears down and re-creates dozens of native AnimatedValues in a single switch frame.
  const bindable = () => active() || retainBindings?.() === true && !reduceMotion(), position = (key: string) => key === tailKey ? Infinity : indexOf(key);
  const rows = new Map<string, Row>(), launching = new Set<Row>(), pending = new Map<string, { delta: number; apply: () => void }>(), observers = new Set<{ key: string; listener: (delta: number, change: LayoutChange) => void }>(), directShrinkRows = new Set<string>();
  let measuredViewport: TranscriptViewport | undefined, estimatedViewport: TranscriptViewport | undefined, frame: number | undefined, launch: number | undefined;

  function resetRow(row: Row) {
    if (!row.moved && row.bias === 0) return;
    launching.delete(row);
    row.bias = 0; row.moved = false; row.value.setOffset(0); row.value.set(0);
  }
  function resetTranslations() {
    if (launch !== undefined) cancelAnimationFrame(launch);
    launch = undefined; launching.clear();
    for (const row of rows.values()) resetRow(row);
  }
  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined; pending.clear(); measuredViewport = estimatedViewport = undefined;
    resetTranslations();
  }
  effect(() => { if (!active()) untracked(cancel); }); cleanup(cancel);
  function flush() {
    if (frame !== undefined) cancelAnimationFrame(frame); frame = undefined; if (!pending.size) return;
    const updates = [...pending.entries()], changes: { position: number; delta: number }[] = []; pending.clear(); let netDelta = 0;
    if (active()) for (const [key, { delta }] of updates) { const pos = position(key); if (pos !== undefined && delta !== 0) { changes.push({ position: pos, delta }); netDelta += delta; } }
    if (changes.length) { const m = metrics?.(); if (m && (m.contentHeight !== measuredViewport?.contentHeight || m.viewportHeight !== measuredViewport.viewportHeight)) measuredViewport = estimatedViewport = { ...m }; }
    const compensate = changes.length > 0 && (!metrics || !!estimatedViewport), scrollDelta = bottomScrollDelta(netDelta, estimatedViewport);
    const maxCompensation = estimatedViewport ? Math.min(MAX_REPLY_COMPENSATION, estimatedViewport.viewportHeight * 0.35) : MAX_REPLY_COMPENSATION;
    // Native scroll metrics can arrive after the next height commit has already been queued.
    if (estimatedViewport) estimatedViewport = { ...estimatedViewport, contentHeight: Math.max(0, estimatedViewport.contentHeight + netDelta) };
    const upward = (key: string) => { const idx = position(key); return idx === undefined ? 0 : scrollDelta - changes.reduce((p, c) => c.position < idx ? p + c.delta : p, 0); };
    batch(() => {
      for (const [, { apply }] of updates) apply();
      if (!compensate) return;
      if (Math.abs(scrollDelta) > maxCompensation) {
        resetTranslations();
      } else {
        for (const row of rows.values()) {
          if (row.translationPaused?.()) continue;
          const delta = upward(row.key);
          // Opposing height changes can cancel in scrollDelta while moving a row between them by screens.
          if (Math.abs(delta) > maxCompensation) { resetRow(row); continue; }
          // Adds the displacement to the shown position without resetting its sampled value or speed.
          if (Math.abs(delta) < .5) continue;
          row.bias += delta;
          row.moved = true;
          row.value.setOffset(row.bias);
          launching.add(row);
        }
      }
      const change = { netDelta, scrollDelta };
      for (const { key, listener } of observers) if (position(key) !== undefined) listener(upward(key), change);
      if (launching.size) launch ??= requestAnimationFrame(start);
    });
  }
  // Changes committed in neighbouring frames (rows and the List footer lay out separately) start moving together,
  // so opposite changes cancel on every box instead of nudging it.
  function start() {
    if (pending.size) flush(); if (launch !== undefined) cancelAnimationFrame(launch); launch = undefined;
    for (const target of launching) void target.value.spring(-target.bias, replySpring).catch(() => {});
    launching.clear();
  }
  return {
    active, bindable,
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
    /** Allows a row running its own smooth collapse animation to shrink layout directly without opposing translateY compensation. */
    setDirectShrink(key: string, active: boolean) { if (active) directShrinkRows.add(key); else directShrinkRows.delete(key); },
    isDirectShrink: (key: string) => directShrinkRows.has(key),
  };
}
/**
 * First transcript index whose footprint changes the reply motion compensates: the latest turn and the row
 * before it. A queued prompt can land while the previous reply still hands its status to the footer, drops its
 * streaming floor and later gains its action footer; those changes glide with the footer instead of jumping.
 */
export function replyMotionTrackStart(rows: readonly { head: { role: string } }[]): number {
  let lastUser = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i]!.head.role !== 'user') continue;
    if (lastUser < 0) {
      lastUser = i;
      continue;
    }
    return i + 1;
  }
  return lastUser >= 0 ? lastUser : Math.max(0, rows.length - 2);
}
type SessionReplyMotion = ReturnType<typeof createSessionReplyMotion>;
/** Commits the measured footprint once, with no per-frame height or clipping on the content. */
type MotionBoxProps = { motion: SessionReplyMotion; rowKey: string; track: boolean; entering: boolean; gap: number; translationPaused?: boolean; children?: JSX.Element; testID?: string };
function MotionBox(props: MotionBoxProps) {
  // A recycled List cell needs a nonzero footprint to mount and measure its contents.
  const height = signal<number | undefined>(props.entering && props.motion.active() ? 1 : undefined), registered = signal(false);
  let natural: { width: number; height: number } | undefined, bound: ReturnType<SessionReplyMotion['register']> | undefined, boundKey: string | undefined, previousKey: string | undefined;
  const detachBound = () => { if (bound) { const old = bound; bound = boundKey = undefined; old.dispose(); } };
  effect(() => {
    const active = props.motion.active(), bindable = props.motion.bindable(), key = props.rowKey, track = props.track;
    untracked(() => {
      if (previousKey !== undefined && previousKey !== key) { props.motion.remove(previousKey); natural = undefined; height.set(props.entering && active ? 1 : undefined); }
      previousKey = key;
      if (bindable) { if (bound && boundKey !== key) detachBound(); if (!bound) { boundKey = key; bound = props.motion.register(key, () => props.translationPaused === true); } registered.set(true); }
      else { props.motion.remove(key); detachBound(); registered.set(false); }
      if (track && active) { if (natural) height.set(natural.height); }
      else { props.motion.remove(key); height.set(undefined); }
    });
  });
  cleanup(() => { props.motion.remove(boundKey ?? props.rowKey); detachBound(); });
  // Translations sit on views whose style never follows the height lock: restyling a view rebinds its translation a frame late.
  const activeTransform = () => registered() && props.motion.bindable() && !props.translationPaused && bound ? [{ translateY: bound.translateY }] : undefined;
  return <View style={{ transform: activeTransform() }}><View testID={props.testID} style={{ height: height(), opacity: height() === 1 && props.entering ? 0 : undefined }}>
    <View style={{ flexShrink: 0, paddingBottom: props.gap }} onLayout={props.motion.active() || props.track || props.entering ? event => {
      const { width: nextWidth, height: next } = event.bounds.size; if (nextWidth <= 0) return;
      const shown = height(), resized = natural !== undefined && natural.width !== nextWidth; natural = { width: nextWidth, height: next };
      // An untracked row still records its size, so tracking resumes from its current height.
      if (!props.track || !props.motion.active()) return;
      if (resized || shown === undefined || (next < shown && props.motion.isDirectShrink(props.rowKey))) { props.motion.remove(props.rowKey); height.set(next); }
      else if (Math.abs(next - shown) >= 0.5) props.motion.schedule(props.rowKey, next - shown, () => height.set(next)); else props.motion.remove(props.rowKey);
    } : undefined}>{props.children}</View>
  </View></View>;
}
export const SessionReplyMotionRow = (props: MotionBoxProps) => <MotionBox {...props} />;
/** Reply status in the List footer, after the last transcript row. */
export const SessionReplyMotionTail = (props: { motion: SessionReplyMotion; enabled: boolean; gap: number; children?: JSX.Element }) => <MotionBox motion={props.motion} rowKey={tailKey} track={props.enabled} entering={false} gap={props.gap}>{props.children}</MotionBox>;
