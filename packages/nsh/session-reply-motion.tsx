import { batch, cleanup, createAnimatedValue, effect, reduceMotion, signal, untracked, View, type JSX } from 'nsh';
import { bottomScrollDelta, type TranscriptViewport } from './send-flight-plan';

/** Every compensation springs from where it is shown, keeping its speed when another layout change interrupts it. */
const replySpring = { stiffness: 320, damping: 34, mass: 1 } as const;
/** The reply status is in the footer, after every transcript row. */
const tailKey = '\u0000session-reply-tail';

type Row = { key: string; value: ReturnType<typeof createAnimatedValue>; bias: number; translationPaused?: () => boolean };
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
export function createSessionReplyMotion(enabled: () => boolean, indexOf: (key: string) => number | undefined, metrics?: () => TranscriptViewport | null, hold?: () => boolean) {
  const active = () => enabled() && !reduceMotion();
  // A tail that shrinks under a released reader (a reasoning block or Activity folding, the streaming floor or reply
  // status going away) would let the List clamp them to the end. Its footprint stays until they follow again.
  const holding = () => !enabled() && hold?.() === true;
  // A held reader's rows stay bound to their translation so a release can compensate the List's clamp without a late rebind.
  const bindable = () => active() || holding() && !reduceMotion();
  const position = (key: string) => key === tailKey ? Infinity : indexOf(key);
  const rows = new Map<string, Row>();
  const holders = new Set<Holder>();
  let scrollFrame: TranscriptScrollFrame | undefined;
  let dragging = false, dragMoved = false, releasing = false;
  let frame: number | undefined, launch: number | undefined;
  let measuredViewport: TranscriptViewport | undefined;
  let estimatedViewport: TranscriptViewport | undefined;
  const pending = new Map<string, { delta: number; apply: () => void }>();
  const launching = new Set<Row>();
  const observers = new Set<{ key: string; listener: (delta: number, change: LayoutChange) => void }>();

  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    if (launch !== undefined) cancelAnimationFrame(launch);
    frame = launch = undefined;
    pending.clear();
    launching.clear();
    measuredViewport = estimatedViewport = undefined;
    for (const row of rows.values()) { row.bias = 0; row.value.setOffset(0); row.value.set(0); }
  }
  effect(() => { if (!active()) untracked(cancel); });
  cleanup(cancel);

  function flush() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    if (!pending.size) return;
    const updates = [...pending.entries()];
    pending.clear();
    const changes: { position: number; delta: number }[] = [];
    let netDelta = 0;
    // A release compensates the List's clamp like a following reader's shrink, though the reader is not following.
    if (active() || releasing) {
      for (const [key, { delta }] of updates) {
        const source = position(key);
        if (source === undefined || delta === 0) continue;
        changes.push({ position: source, delta });
        netDelta += delta;
      }
    }
    if (changes.length) {
      const measured = metrics?.();
      if (measured && (measured.contentHeight !== measuredViewport?.contentHeight || measured.viewportHeight !== measuredViewport.viewportHeight)) {
        measuredViewport = estimatedViewport = { ...measured };
      }
    }
    const compensate = changes.length > 0 && (!metrics || !!estimatedViewport);
    const scrollDelta = bottomScrollDelta(netDelta, estimatedViewport);
    // Native scroll metrics can arrive after the next height commit has already been queued.
    if (estimatedViewport) estimatedViewport = { ...estimatedViewport, contentHeight: estimatedViewport.contentHeight + netDelta };
    const upward = (key: string) => {
      const index = position(key);
      if (index === undefined) return 0;
      let prefixDelta = 0;
      for (const change of changes) if (change.position < index) prefixDelta += change.delta;
      return scrollDelta - prefixDelta;
    };
    batch(() => {
      for (const [, { apply }] of updates) apply();
      if (!compensate) return;
      for (const row of rows.values()) {
        if (row.translationPaused?.()) continue;
        const delta = upward(row.key);
        if (Math.abs(delta) >= .5) shift(row, delta);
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
    if (pending.size) flush();
    if (launch !== undefined) cancelAnimationFrame(launch);
    launch = undefined;
    for (const target of launching) void target.value.spring(-target.bias, replySpring).catch(() => {});
    launching.clear();
  }
  function shift(target: Row, delta: number) {
    if (Math.abs(delta) < .01) return;
    target.bias += delta;
    // Adds the displacement to the shown position without resetting its sampled value or speed.
    target.value.setOffset(target.bias);
    launching.add(target);
  }

  /** Drops every footprint kept for the reader, springing the rows from where they are shown. */
  function release() {
    const animated = !reduceMotion();
    releasing = animated;
    for (const holder of holders) holder.release(animated);
    if (!pending.size) releasing = false;
  }

  return {
    active,
    bindable,
    /** Tracked boxes grow at once and shrink only by what lies below the reader: they are away from the latest end. */
    holding,
    /** Distance the reader still has below the viewport, from the last scroll frame; zero until one arrives. */
    distance() {
      return scrollFrame ? Math.max(0, scrollFrame.contentHeight - scrollFrame.viewportHeight - scrollFrame.offset) : 0;
    },
    /** A box that dropped `amount` of footprint spends it from the room below the reader, so boxes never spend it twice. */
    claim(amount: number) {
      if (scrollFrame) scrollFrame = { ...scrollFrame, contentHeight: scrollFrame.contentHeight - amount };
    },
    hold(holder: Holder) {
      holders.add(holder);
      return () => { holders.delete(holder); };
    },
    /**
     * The transcript scrolled. A held reader moving away from the end gives back the footprint that is now below
     * the viewport, unseen. Pushing toward the end (overscroll past the held end or a later offset) releases it.
     */
    scrolled(frame: TranscriptScrollFrame | null) {
      const previous = scrollFrame;
      scrollFrame = frame ?? undefined;
      if (!frame) return;
      if (dragging && previous && frame.offset !== previous.offset) dragMoved = true;
      if (!holding() || !holders.size) return;
      const towardEnd = previous !== undefined && frame.offset - previous.offset > 1;
      const overscroll = frame.offset - (frame.contentHeight - frame.viewportHeight) > 1;
      if (towardEnd || overscroll) release();
      else for (const holder of holders) holder.relax();
    },
    /** A drag that never moves the transcript is a push against the end: where no overscroll is reported, it releases on lift. */
    dragStart() { dragging = true; dragMoved = false; },
    dragEnd() {
      const pushed = dragging && !dragMoved;
      dragging = false;
      if (pushed && holding()) release();
    },
    /** The native translation compensating the row's latest screen displacement. */
    offset(key: string) {
      return active() ? rows.get(key)?.value : undefined;
    },
    /** Reads the displacement shown for `key`'s content, for diagnostics and fixtures. */
    async displacement(key: string): Promise<number> {
      const row = rows.get(key);
      return row && active() ? row.value.getValue() : 0;
    },
    /** Registers a mounted box; its values stay bound for its lifetime. */
    register(key: string, translationPaused?: () => boolean) {
      const row = { key, value: createAnimatedValue(0), bias: 0, translationPaused };
      rows.set(key, row);
      return {
        translateY: row.value,
        dispose() {
          if (rows.get(key) === row) rows.delete(key);
          launching.delete(row);
          void row.value.stop().catch(() => {});
        },
      };
    },
    /** Reports the signed upward movement of the untransformed row top, even when only its surrounding footprint changes. */
    observe(key: string, listener: (delta: number, change: LayoutChange) => void) {
      const entry = { key, listener };
      observers.add(entry);
      return () => { observers.delete(entry); };
    },
    schedule(key: string, delta: number, apply: () => void) {
      pending.set(key, { delta, apply });
      frame ??= requestAnimationFrame(flush);
    },
    remove(key: string) { pending.delete(key); },
  };
}

type SessionReplyMotion = ReturnType<typeof createSessionReplyMotion>;

/** Commits the measured footprint once, with no per-frame height or clipping on the content. */
type MotionBoxProps = { motion: SessionReplyMotion; rowKey: string; track: boolean; entering: boolean; gap: number; translationPaused?: boolean; children?: JSX.Element; testID?: string };

function MotionBox(props: MotionBoxProps) {
  // A recycled List cell needs a nonzero footprint to mount and measure its contents.
  const height = signal<number | undefined>(props.entering && props.motion.active() ? 1 : undefined);
  let natural: { width: number; height: number } | undefined;
  let bound: ReturnType<SessionReplyMotion['register']> | undefined;
  let boundKey: string | undefined;
  const ensureBound = (key: string) => {
    if (bound && boundKey !== key) {
      bound.dispose();
      bound = undefined;
    }
    if (!bound) {
      boundKey = key;
      bound = props.motion.register(key, () => props.translationPaused === true);
    }
    return bound;
  };
  const detachBound = () => {
    if (!bound) return;
    const old = bound;
    bound = undefined;
    boundKey = undefined;
    old.dispose();
  };
  const registered = signal(false);
  let previousKey: string | undefined;
  let held = false;
  const keptAbove = () => {
    const shown = height();
    return natural && shown !== undefined && shown > natural.height ? { shown, natural: natural.height } : undefined;
  };
  const unhold = props.motion.hold({
    relax() {
      const kept = held ? keptAbove() : undefined;
      if (!kept) return;
      const next = Math.max(kept.natural, kept.shown - props.motion.distance());
      if (next >= kept.shown) return;
      props.motion.claim(kept.shown - next);
      height.set(next);
    },
    release(animated) {
      const kept = held ? keptAbove() : undefined;
      if (!kept) return;
      if (animated) props.motion.schedule(props.rowKey, kept.natural - kept.shown, () => height.set(kept.natural));
      else { props.motion.remove(props.rowKey); height.set(kept.natural); }
    },
  });
  effect(() => {
    const active = props.motion.active();
    const holding = props.motion.holding();
    const bindable = props.motion.bindable();
    const key = props.rowKey;
    if (previousKey !== undefined && previousKey !== key) {
      untracked(() => {
        props.motion.remove(previousKey!);
        natural = undefined;
        held = false;
        height.set(props.entering && active ? 1 : undefined);
      });
    }
    previousKey = key;
    if (bindable) {
      untracked(() => {
        ensureBound(key);
        registered.set(true);
      });
    } else {
      untracked(() => {
        props.motion.remove(key);
        detachBound();
        registered.set(false);
      });
    }
    const released = held;
    held = props.track && holding;
    if (props.track && active) {
      if (natural) {
        const next = natural.height;
        untracked(() => {
          const shown = height();
          // The reader followed again: a held footprint settles like any reply change, from where it is shown.
          if (released && shown !== undefined && shown !== next) props.motion.schedule(key, next - shown, () => height.set(next));
          else height.set(next);
        });
      }
    } else if (held) {
      untracked(() => {
        const shown = height();
        if (natural && (shown === undefined || natural.height > shown)) height.set(natural.height);
      });
    } else { props.motion.remove(key); height.set(undefined); }
  });
  cleanup(() => { unhold(); props.motion.remove(boundKey ?? props.rowKey); detachBound(); });
  // Translations sit on views whose style never follows the height lock: restyling a view rebinds its translation a frame late.
  const activeTransform = () => registered() && props.motion.bindable() && !props.translationPaused && bound
    ? [{ translateY: bound.translateY }]
    : undefined;
  const needsLayout = () => props.motion.active() || props.track || props.entering;
  return <View style={{ transform: activeTransform() }}>
    <View testID={props.testID} style={{ height: height(), opacity: height() === 1 && props.entering ? 0 : undefined }}>
      <View style={{ flexShrink: 0, paddingBottom: props.gap }} onLayout={needsLayout() ? event => {
        const { width: nextWidth, height: next } = event.bounds.size;
        if (nextWidth <= 0) return;
        const shown = height();
        const resized = natural !== undefined && natural.width !== nextWidth;
        natural = { width: nextWidth, height: next };
        if (props.track && props.motion.holding()) {
          // Growth lands below the released reader at once. A shrink gives back only what lies below the viewport,
          // so the reader's position holds; the rest stays until they push toward the end or follow again.
          if (resized || shown === undefined || next > shown) height.set(next);
          else if (next < shown) {
            const kept = Math.max(next, shown - props.motion.distance());
            if (kept < shown) {
              props.motion.claim(shown - kept);
              height.set(kept);
            }
          }
          return;
        }
        // An untracked row still records its size, so tracking resumes from its current height.
        if (!props.track || !props.motion.active()) return;
        if (resized || shown === undefined) {
          props.motion.remove(props.rowKey);
          height.set(next);
        } else if (next !== shown) {
          props.motion.schedule(props.rowKey, next - shown, () => height.set(next));
        } else props.motion.remove(props.rowKey);
      } : undefined}>{props.children}</View>
    </View>
  </View>;
}

export function SessionReplyMotionRow(props: MotionBoxProps) {
  return <MotionBox {...props} />;
}

/** Reply status in the List footer, after the last transcript row. */
export function SessionReplyMotionTail(props: { motion: SessionReplyMotion; enabled: boolean; gap: number; children?: JSX.Element }) {
  return <MotionBox motion={props.motion} rowKey={tailKey} track={props.enabled} entering={false} gap={props.gap}>{props.children}</MotionBox>;
}
