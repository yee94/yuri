import { batch, cleanup, createAnimatedValue, effect, reduceMotion, signal, untracked, View, type JSX } from 'nsh';

/** Every compensation springs from where it is shown, keeping its speed when another layout change interrupts it. */
const replySpring = { stiffness: 320, damping: 34, mass: 1 } as const;
/** The source key of the content below every row (the reply status), placed before the newest row. */
const tailKey = '\u0000session-reply-tail';

type Row = { key: string; value: ReturnType<typeof createAnimatedValue>; bias: number };

/**
 * The inverted List applies the final footprint. Native translation bridges its visual displacement.
 * Whole rows and the status scroll together visually, using their full height.
 */
export function createSessionReplyMotion(enabled: () => boolean, indexOf: (key: string) => number | undefined) {
  const active = () => enabled() && !reduceMotion();
  const position = (key: string) => key === tailKey ? -1 : indexOf(key);
  const rows = new Map<string, Row>();
  let frame: number | undefined, launch: number | undefined;
  const pending = new Map<string, () => void>();
  const launching = new Set<Row>();
  const observers = new Set<{ key: string; listener: (delta: number) => void }>();

  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    if (launch !== undefined) cancelAnimationFrame(launch);
    frame = launch = undefined;
    pending.clear();
    launching.clear();
    for (const row of rows.values()) { row.bias = 0; row.value.setOffset(0); row.value.set(0); }
  }
  effect(() => { if (!active()) untracked(cancel); });
  cleanup(cancel);

  function flush() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    const updates = [...pending.values()];
    pending.clear();
    batch(() => updates.forEach(commit => commit()));
  }
  // Changes committed in neighbouring frames (rows and the List header lay out separately) start moving together,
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

  return {
    active,
    /** The displacement of `key`'s content: its own change and every change below it. */
    offset(key: string) {
      return active() ? rows.get(key)?.value : undefined;
    },
    /** Reads the displacement shown for `key`'s content, for diagnostics and fixtures. */
    async displacement(key: string): Promise<number> {
      const row = rows.get(key);
      return row && active() ? row.value.getValue() : 0;
    },
    /** Registers a mounted box; its values stay bound for its lifetime. */
    register(key: string) {
      const row = { key, value: createAnimatedValue(0), bias: 0 };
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
    /** Reports each displacement applied at or below `key`'s row, in the commit that applies it. */
    observe(key: string, listener: (delta: number) => void) {
      const entry = { key, listener };
      observers.add(entry);
      return () => { observers.delete(entry); };
    },
    schedule(key: string, delta: number, apply: () => void) {
      pending.set(key, () => {
        apply();
        const source = position(key);
        if (!active() || Math.abs(delta) < .5 || source === undefined) return;
        for (const row of rows.values()) {
          if (row.key === tailKey) {
            if (key !== tailKey) shift(row, delta);
            continue;
          }
          const index = position(row.key);
          if (index === undefined || index < source) continue;
          shift(row, delta);
        }
        for (const { key: observed, listener } of observers) {
          const index = position(observed);
          if (index !== undefined && source <= index) listener(delta);
        }
        launch ??= requestAnimationFrame(start);
      });
      frame ??= requestAnimationFrame(flush);
    },
    remove(key: string) { pending.delete(key); },
  };
}

type SessionReplyMotion = ReturnType<typeof createSessionReplyMotion>;

/** Commits the measured footprint once, with no per-frame height or clipping on the content. */
function MotionBox(props: { motion: SessionReplyMotion; rowKey: string; track: boolean; entering: boolean; gap: number; children?: JSX.Element; testID?: string }) {
  // A recycled List cell needs a nonzero footprint to mount and measure its contents.
  const height = signal<number | undefined>(props.entering && props.motion.active() ? 1 : undefined);
  let natural: { width: number; height: number } | undefined;
  const row = props.motion.register(props.rowKey);
  effect(() => {
    if (props.track && props.motion.active()) { if (natural) height.set(natural.height); }
    else { props.motion.remove(props.rowKey); height.set(undefined); }
  });
  cleanup(() => { props.motion.remove(props.rowKey); row.dispose(); });
  // Translations sit on views whose style never follows the height lock: restyling a view rebinds its translation a frame late.
  return <View style={{ transform: props.motion.active() ? [{ translateY: row.translateY }] : undefined }}>
    <View testID={props.testID} style={{ height: height(), opacity: height() === 1 && props.entering ? 0 : undefined }}>
      <View style={{ flexShrink: 0, paddingBottom: props.gap }} onLayout={event => {
        const { width: nextWidth, height: next } = event.bounds.size;
        if (nextWidth <= 0) return;
        const shown = height();
        const resized = natural !== undefined && natural.width !== nextWidth;
        natural = { width: nextWidth, height: next };
        // An untracked row still records its size, so tracking resumes from its current height.
        if (!props.track || !props.motion.active()) return;
        if (resized || shown === undefined) {
          props.motion.remove(props.rowKey);
          height.set(next);
        } else if (next !== shown) {
          props.motion.schedule(props.rowKey, next - shown, () => height.set(next));
        } else props.motion.remove(props.rowKey);
      }}>{props.children}</View>
    </View>
  </View>;
}

export function SessionReplyMotionRow(props: { motion: SessionReplyMotion; rowKey: string; track: boolean; entering: boolean; gap: number; children?: JSX.Element; testID?: string }) {
  return <MotionBox {...props} />;
}

/** Content below every row (the List header of the inverted transcript): it stays put while rows above move around its changes. */
export function SessionReplyMotionTail(props: { motion: SessionReplyMotion; enabled: boolean; gap: number; children?: JSX.Element }) {
  return <MotionBox motion={props.motion} rowKey={tailKey} track={props.enabled} entering={false} gap={props.gap}>{props.children}</MotionBox>;
}
