import { batch, cleanup, createAnimatedValue, effect, reduceMotion, signal, untracked, View, type AnimatedNode, type AnimatedValue, type JSX } from 'nsh';

/** Every compensation springs from where it is shown, keeping its speed when another layout change interrupts it. */
const replySpring = { stiffness: 320, damping: 34, mass: 1 } as const;
/** The source key of the content below every row (the reply status), placed before the newest row. */
const tailKey = '\u0000session-reply-tail';

type Channel = { value: AnimatedValue; bias: number };
type Box = { key: string; frame: Channel; growth: Channel; content: AnimatedNode; clipped: () => boolean;
  /** Changes since the last spring launch: an opposite frame and growth leave the content where it is. */
  launched: { frame: number; growth: number } };

function channel(): Channel { return { value: createAnimatedValue(0), bias: 0 }; }

/**
 * The inverted List applies the final footprint. Native translation bridges its visual displacement.
 * Each mounted box owns persistent values bound once, so a change only retargets springs and never rebinds a view mid-motion.
 */
export function createSessionReplyMotion(enabled: () => boolean, indexOf: (key: string) => number | undefined) {
  const active = () => enabled() && !reduceMotion();
  const position = (key: string) => key === tailKey ? -1 : indexOf(key);
  const boxes = new Map<string, Box>();
  let frame: number | undefined, launch: number | undefined;
  const pending = new Map<string, () => void>();
  const launching = new Set<Channel>();
  const observers = new Set<{ key: string; listener: (delta: number) => void }>();

  function rest(target: Channel) {
    target.bias = 0;
    target.value.setOffset(0);
    target.value.set(0);
  }
  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    if (launch !== undefined) cancelAnimationFrame(launch);
    frame = launch = undefined;
    pending.clear();
    launching.clear();
    for (const box of boxes.values()) { rest(box.frame); rest(box.growth); box.launched = { frame: 0, growth: 0 }; }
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
    for (const box of boxes.values()) box.launched = { frame: 0, growth: 0 };
  }
  function shift(target: Channel, delta: number) {
    if (Math.abs(delta) < .01) return;
    target.bias += delta;
    // Adds the displacement to the shown position without resetting its sampled value or speed.
    target.value.setOffset(target.bias);
    launching.add(target);
  }

  // The box moves up as its own growth reveals downward content at the same moment: those parts cancel instead of
  // racing two springs, so only the remainder of each moves.
  function move(box: Box, frameDelta: number, growthDelta: number) {
    const { launched } = box;
    if (growthDelta > 0 && launched.frame < 0) {
      const cancel = Math.min(growthDelta, -launched.frame);
      shift(box.frame, cancel); launched.frame += cancel; growthDelta -= cancel;
    }
    if (frameDelta < 0 && launched.growth > 0) {
      const cancel = Math.min(-frameDelta, launched.growth);
      shift(box.growth, -cancel); launched.growth -= cancel; frameDelta += cancel;
    }
    shift(box.frame, frameDelta); launched.frame += frameDelta;
    shift(box.growth, growthDelta); launched.growth += growthDelta;
  }

  return {
    active,
    /** The displacement of `key`'s content: its own change and every change below it. */
    offset(key: string): AnimatedNode | undefined {
      return active() ? boxes.get(key)?.content : undefined;
    },
    /** Reads the displacement shown for `key`'s content, for diagnostics and fixtures. */
    async displacement(key: string): Promise<number> {
      const box = boxes.get(key);
      if (!box || !active()) return 0;
      const [frameValue, growthValue] = await Promise.all([box.frame.value.getValue(), box.growth.value.getValue()]);
      return frameValue + growthValue;
    },
    /** Registers a mounted box; its values stay bound for its lifetime. */
    register(key: string, clipped: () => boolean) {
      const frameChannel = channel(), growthChannel = channel();
      const box: Box = { key, frame: frameChannel, growth: growthChannel, content: frameChannel.value.add(growthChannel.value), clipped, launched: { frame: 0, growth: 0 } };
      boxes.set(key, box);
      return {
        frame: frameChannel.value,
        growth: growthChannel.value,
        dispose() {
          if (boxes.get(key) === box) boxes.delete(key);
          launching.delete(frameChannel);
          launching.delete(growthChannel);
          void frameChannel.value.stop().catch(() => {});
          void growthChannel.value.stop().catch(() => {});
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
        for (const box of boxes.values()) {
          const index = position(box.key);
          if (index === undefined || index < source) continue;
          // A clipped box reveals its own growth upward instead of pushing the content below it down.
          if (box.key === key && delta > 0 && box.clipped()) move(box, 0, delta);
          else move(box, delta, 0);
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

/** Locks the measured box until the motion commits its new height together with the matching translation. */
function MotionBox(props: { motion: SessionReplyMotion; rowKey: string; track: boolean; entering: boolean; gap: number; children?: JSX.Element }) {
  const height = signal<number | undefined>(props.entering && props.motion.active() ? 1 : undefined);
  let natural: { width: number; height: number } | undefined;
  const values = props.motion.register(props.rowKey, () => untracked(height) !== undefined);
  effect(() => {
    if (props.track && props.motion.active()) { if (natural) height.set(natural.height); }
    else { props.motion.remove(props.rowKey); height.set(undefined); }
  });
  cleanup(() => { props.motion.remove(props.rowKey); values.dispose(); });
  const moving = () => props.motion.active();
  // Translations sit on views whose style never follows the height lock: restyling a view rebinds its translation a frame late.
  return <View style={{ transform: moving() ? [{ translateY: values.frame }] : undefined }}><View style={{ height: height(), overflow: height() === undefined ? 'visible' : 'hidden' }}>
    <View style={{ flexShrink: 0, transform: moving() ? [{ translateY: values.growth }] : undefined }} onLayout={event => {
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
    }}><View style={{ paddingBottom: props.gap }}>{props.children}</View></View>
  </View></View>;
}

export function SessionReplyMotionRow(props: { motion: SessionReplyMotion; rowKey: string; track: boolean; entering: boolean; gap: number; children?: JSX.Element }) {
  return <MotionBox motion={props.motion} rowKey={props.rowKey} track={props.track} entering={props.entering} gap={props.gap}>{props.children}</MotionBox>;
}

/** Content below every row (the List header of the inverted transcript): it stays put while rows above move around its changes. */
export function SessionReplyMotionTail(props: { motion: SessionReplyMotion; enabled: boolean; gap: number; children?: JSX.Element }) {
  return <MotionBox motion={props.motion} rowKey={tailKey} track={props.enabled} entering={false} gap={props.gap}>{props.children}</MotionBox>;
}
