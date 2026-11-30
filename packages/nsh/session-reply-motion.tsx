import { batch, cleanup, createAnimatedValue, effect, reduceMotion, signal, untracked, View, type AnimatedNode, type JSX } from 'nsh';

const replyMotion = { duration: 280, easing: 'easeInOut' } as const;

/** The inverted List applies the final footprint. Native translation bridges its visual displacement. */
export function createSessionReplyMotion(enabled: () => boolean, indexOf: (key: string) => number | undefined) {
  const active = () => enabled() && !reduceMotion();
  const offsets = signal(new Map<string, { value: ReturnType<typeof createAnimatedValue>; bias: number }>());
  let frame: number | undefined;
  const pending = new Map<string, () => void>();

  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    pending.clear();
    const current = offsets();
    if (!current.size) return;
    offsets.set(new Map());
    for (const { value } of current.values()) void value.stop().catch(() => {});
  }
  effect(() => { if (!active()) untracked(cancel); });
  cleanup(cancel);

  return {
    active,
    offset(key: string): AnimatedNode | undefined {
      if (!active()) return undefined;
      const current = offsets();
      if (!current.size) return undefined;
      const index = indexOf(key);
      if (index === undefined) return undefined;
      let result: AnimatedNode | undefined;
      for (const [source, { value }] of current) {
        const start = indexOf(source);
        if (start !== undefined && start <= index) result = result ? result.add(value) : value;
      }
      return result;
    },
    schedule(key: string, delta: number, apply: () => void) {
      pending.set(key, () => {
        apply();
        if (!active() || Math.abs(delta) < .5 || indexOf(key) === undefined) return;
        const running = offsets().get(key);
        const value = running?.value ?? createAnimatedValue(0);
        // Add the new displacement to the in-flight position without resetting its sampled value.
        const next = { value, bias: (running?.bias ?? 0) + delta };
        value.setOffset(next.bias);
        offsets.set(new Map(offsets()).set(key, next));
        const finish = () => {
          if (offsets().get(key) !== next) return;
          const settled = new Map(offsets());
          settled.delete(key);
          offsets.set(settled);
        };
        void value.timing(-next.bias, replyMotion).then(finish, finish);
      });
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        const updates = [...pending.values()];
        pending.clear();
        batch(() => updates.forEach(commit => commit()));
      });
    },
    remove(key: string) { pending.delete(key); },
  };
}

export function SessionReplyMotionRow(props: { motion: ReturnType<typeof createSessionReplyMotion>; rowKey: string; track: boolean; entering: boolean; gap: number; children?: JSX.Element }) {
  const height = signal<number | undefined>(props.entering && props.motion.active() ? 1 : undefined);
  let natural: { width: number; height: number } | undefined;
  effect(() => {
    if (props.track && props.motion.active()) { if (natural) height.set(natural.height); }
    else { props.motion.remove(props.rowKey); height.set(undefined); }
  });
  cleanup(() => props.motion.remove(props.rowKey));
  const style = () => {
    const shown = height(), offset = props.motion.offset(props.rowKey);
    return { height: shown, overflow: shown === undefined ? 'visible' as const : 'hidden' as const,
      transform: offset ? [{ translateY: offset }] : undefined };
  };
  return <View style={style()}>
    <View style={{ flexShrink: 0, paddingBottom: props.gap }} onLayout={props.track ? event => {
      const { width: nextWidth, height: next } = event.bounds.size;
      if (nextWidth <= 0) return;
      const shown = height();
      const resized = natural !== undefined && natural.width !== nextWidth;
      natural = { width: nextWidth, height: next };
      if (!props.motion.active()) return;
      if (resized || shown === undefined) {
        props.motion.remove(props.rowKey);
        height.set(next);
      } else if (next !== shown) {
        props.motion.schedule(props.rowKey, next - shown, () => height.set(next));
      } else props.motion.remove(props.rowKey);
    } : undefined}>{props.children}</View>
  </View>;
}
