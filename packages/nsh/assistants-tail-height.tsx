import { cleanup, effect, reduceMotion, signal, untracked, View, type JSX } from 'nsh';

/** Ease the footprint the inverted List sees, keeping it in charge of scroll offset. */
export function AssistantTailHeight(props: { enabled: boolean; entering?: boolean; paused?: boolean; children?: JSX.Element; testID?: string }) {
  const enabled = () => props.enabled && !reduceMotion();
  const height = signal<number | undefined>(props.entering && enabled() ? 1 : undefined);
  let natural: number | undefined;
  let frame: number | undefined;
  let hold: ReturnType<typeof setTimeout> | undefined;
  let bypassed = false;
  let last = 0;
  function stop() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  }
  function clearHold() {
    clearTimeout(hold);
    hold = undefined;
  }
  function guardHold() {
    if (hold !== undefined || bypassed || height() === undefined) return;
    hold = setTimeout(() => {
      hold = undefined;
      bypassed = true;
      stop();
      height.set(undefined);
    }, 600);
  }
  function tick(now: number) {
    frame = undefined;
    if (!enabled() || props.paused || natural === undefined) return;
    const shown = height() ?? natural;
    const remaining = natural - shown;
    if (Math.abs(remaining) < .75) { height.set(natural); return; }
    const elapsed = Math.min(34, Math.max(1, now - last));
    last = now;
    const distance = Math.min(Math.abs(remaining) * (1 - Math.exp(-elapsed / 46)), elapsed * 1.05);
    height.set(shown + Math.sign(remaining) * distance);
    frame = requestAnimationFrame(tick);
  }
  function schedule() {
    if (bypassed) return;
    if (natural === undefined || props.paused && height() !== natural) { guardHold(); return; }
    clearHold();
    if (height() === undefined) { height.set(natural); return; }
    if (frame !== undefined || props.paused || height() === natural) return;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  }
  effect(() => {
    const active = enabled(), paused = props.paused;
    untracked(() => {
      if (!active) { stop(); clearHold(); height.set(undefined); return; }
      if (paused) stop();
      schedule();
    });
  });
  cleanup(() => { stop(); clearHold(); });
  return <View testID={props.testID} style={{ height: height(), overflow: height() === undefined ? 'visible' : 'hidden' }}>
    <View style={{ flexShrink: 0 }} onLayout={event => {
      const next = event.bounds.size.height;
      if (next === natural) return;
      natural = next;
      if (enabled()) schedule();
    }}>{props.children}</View>
  </View>;
}
