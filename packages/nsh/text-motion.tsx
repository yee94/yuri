import { cleanup, createAnimatedValue, createMotion, effect, lifecycle, platform, reduceMotion, ShaderEffect, signal, Text, untracked, View, type TextStyle } from 'nsh';
import { token } from './appearance-colors';
import { androidMotionInFlight } from './glass-surface';
import { CHARACTER_FADE_DURATION, SHIMMER_DURATION, SHIMMER_SOURCE, characterFadeDelay, characterFadePlan, characterFadeTotal, flipPlan, FLIP_DURATION, opaqueGlyphColor } from './text-motion-model';

/** Motions only while the app is visible on screen and the user allows motion.
 * On desktop (macOS/Windows), an unfocused but visible window (`inactive`) still animates
 * like Electron; only `background` pauses motion. */
const isVisible = () =>
  platform.os === 'macos' || platform.os === 'windows'
    ? lifecycle() !== 'background'
    : lifecycle() === 'active';
const active = () => isVisible() && !reduceMotion();
const isLive = (current?: () => boolean) => active() && (current?.() ?? true);
const fadeInKeyframes = [{ offset: 0, opacity: 0 }, { offset: 1, opacity: 1 }];
/** Web's mobile flip viewport is exactly one `leading-5`/`h-5` line (20px). */
const FLIP_VIEWPORT_HEIGHT = 20;
const lineHeight = (style: TextStyle | undefined) => Math.max(FLIP_VIEWPORT_HEIGHT, style?.lineHeight ?? 0);

/**
 * Web renders live labels with a highlight sweeping across the glyphs
 * (`animate-text-shimmer`, 1.7s linear infinite, `background-clip: text`).
 * The original Text supplies the glyph alpha, layout and accessibility. Only
 * the gradient position moves on the native animation graph; text updates do
 * not restart the sweep. Settled labels do not mount a shader source.
 */
type NativeShimmerTextProps = {
  text: string;
  active: boolean;
  class?: string;
  /** Typography of the label; its colour stays the one the call site already uses. */
  style?: TextStyle;
  /** Optional base colour used while shimmering (falls back to style.color / muted-foreground). */
  shimmerBaseColor?: TextStyle['color'];
  /** Optional highlight colour for the sweeping light band (falls back to foreground). */
  highlightColor?: TextStyle['color'];
  testID?: string;
  /** Host generation / chat fence, so a retired row never animates. */
  current?: () => boolean;
};

const FLEX_ITEM_CLASS_RE = /^(?:flex-(?:1|auto|initial|none)|grow(?:-0)?|shrink(?:-0)?|min-w-0)$/;
const SHIMMER_BAND_MIN = 44;
const SHIMMER_BAND_MAX = 220;
const shimmerBandWidth = (width: number) =>
  Math.min(SHIMMER_BAND_MAX, Math.max(SHIMMER_BAND_MIN, Math.round(width * 0.56)));

type SplitShimmerClass = {
  innerClass: string | undefined;
  flex1: boolean;
  shrink0: boolean;
  minW0: boolean;
};

const EMPTY_SPLIT_CLASS: SplitShimmerClass = {
  innerClass: undefined,
  flex1: false,
  shrink0: false,
  minW0: false,
};

const splitShimmerClassCache = new Map<string, SplitShimmerClass>();

function splitShimmerClass(className: string | undefined): SplitShimmerClass {
  if (!className) return EMPTY_SPLIT_CLASS;
  const cached = splitShimmerClassCache.get(className);
  if (cached) return cached;
  const tokens = className.trim().split(/\s+/);
  let flex1 = false;
  let shrink0 = false;
  let minW0 = false;
  const kept: string[] = [];
  for (const item of tokens) {
    if (!item) continue;
    if (item === 'flex-1') flex1 = true;
    else if (item === 'shrink-0') shrink0 = true;
    else if (item === 'min-w-0') minW0 = true;
    if (!FLEX_ITEM_CLASS_RE.test(item)) kept.push(item);
  }
  const result: SplitShimmerClass = {
    innerClass: kept.length > 0 ? kept.join(' ') : undefined,
    flex1,
    shrink0,
    minW0,
  };
  if (splitShimmerClassCache.size >= 64) splitShimmerClassCache.clear();
  splitShimmerClassCache.set(className, result);
  return result;
}

function shimmerContainerStyle(s: TextStyle | undefined, cls: SplitShimmerClass, sweep: boolean) {
  return {
    ...(sweep ? { position: 'relative' as const, overflow: 'hidden' as const } : {}),
    ...(s?.flex !== undefined ? { flex: s.flex } : cls.flex1 ? { flex: 1 } : {}),
    ...(s?.flexGrow !== undefined ? { flexGrow: s.flexGrow } : {}),
    ...(s?.width !== undefined ? { width: s.width } : {}),
    ...(s?.height !== undefined ? { height: s.height, justifyContent: 'center' as const } : {}),
    ...(s?.minWidth !== undefined ? { minWidth: s.minWidth } : cls.minW0 ? { minWidth: 0 } : {}),
    ...(s?.maxWidth !== undefined ? { maxWidth: s.maxWidth } : {}),
    flexShrink: s?.flexShrink ?? (cls.shrink0 ? 0 : 1),
  };
}

function SweepShimmerTextActive(p: { source: NativeShimmerTextProps; running: () => boolean }) {
  // True left-to-right sweeping highlight band matching Electron `.animate-text-shimmer` (1.7s linear)
  // using a GPU-composited `maskImage` + counter-translated highlight copy on macOS and Android.
  // Layer 1 stays in normal flow so glyphs are never hidden by ShaderEffect frame readback.
  const props = p.source;
  const measuredWidth = signal(0);
  const sweepWidth = signal(0);
  const sweepX = createAnimatedValue(0);
  const counterX = createAnimatedValue(0);
  effect(() => {
    const running = p.running();
    const width = sweepWidth();
    if (!running || width <= 0) {
      sweepX.set(0);
      counterX.set(0);
      return;
    }
    const band = shimmerBandWidth(width);
    sweepX.set(-band);
    counterX.set(band);
    void sweepX.keyframes([-band, width], {
      duration: SHIMMER_DURATION,
      easing: 'linear',
      iterations: 'infinite',
    });
    void counterX.keyframes([band, -width], {
      duration: SHIMMER_DURATION,
      easing: 'linear',
      iterations: 'infinite',
    });
    return () => {
      void sweepX.stop();
      void counterX.stop();
    };
  });

  const innerTextStyle = (overrideColor?: TextStyle['color']): TextStyle => {
    const s = props.style;
    const cls = splitShimmerClass(props.class);
    const fillsWidth = s?.flex !== undefined || s?.width !== undefined || cls.flex1;
    const { flex: _f, flexGrow: _fg, flexShrink: _fs, minWidth: _mw, maxWidth: _mxw, width: _w, height: _h, ...rest } = s ?? {};
    return {
      ...rest,
      ...(fillsWidth ? { width: '100%' } : {}),
      ...(overrideColor ? { color: overrideColor } : {}),
    };
  };

  return (
    <View
      style={shimmerContainerStyle(props.style, splitShimmerClass(props.class), true)}
      onLayout={event => {
        const w = Math.ceil(event.bounds.size.width);
        if (w <= 0) return;
        if (Math.abs(w - untracked(measuredWidth)) >= 1) {
          measuredWidth.set(w);
        }
        const prevSweep = untracked(sweepWidth);
        if (prevSweep <= 0 || (w > prevSweep ? w - prevSweep >= 8 : prevSweep - w >= 16)) {
          sweepWidth.set(w);
        }
      }}
    >
      <Text
        testID={props.testID}
        class={splitShimmerClass(props.class).innerClass}
        style={innerTextStyle(p.running() ? props.shimmerBaseColor : undefined)}
      >
        {props.text}
      </Text>
      <If when={p.running() && sweepWidth() > 0}>
        <View
          accessible={false}
          accessibilityElementsHidden
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            bottom: 0,
            width: shimmerBandWidth(sweepWidth()),
            overflow: 'hidden',
            pointerEvents: 'none',
            ...(props.style?.height !== undefined ? { justifyContent: 'center' as const } : {}),
            maskImage: 'linear-gradient(to right, #00000000 0%, #000000ff 50%, #00000000 100%)',
            transform: [{ translateX: sweepX }],
          }}
        >
          <View
            style={{
              width: measuredWidth(),
              transform: [{ translateX: counterX }],
            }}
          >
            <Text
              class={splitShimmerClass(props.class).innerClass}
              style={innerTextStyle(props.highlightColor ?? token('foreground'))}
            >
              {props.text}
            </Text>
          </View>
        </View>
      </If>
    </View>
  );
}

function ShaderShimmerTextActive(p: { source: NativeShimmerTextProps; running: () => boolean }) {
  const props = p.source;
  const progress = createAnimatedValue(0);
  effect(() => {
    if (!p.running()) { progress.set(0); return; }
    void progress.keyframes([0, 1], { duration: SHIMMER_DURATION, easing: 'linear', iterations: 'infinite' });
    return () => { void progress.stop(); };
  });
  const glyphStyle = () => {
    const s = props.style;
    if (!s) return s;
    const cls = splitShimmerClass(props.class);
    const { flex: _f, flexGrow: _fg, flexShrink: _fs, minWidth: _mw, maxWidth: _mxw, width: _w, height: _h, ...rest } = s;
    const fillsWidth = s.flex !== undefined || s.width !== undefined || cls.flex1;
    const base: TextStyle = {
      ...rest,
      ...(fillsWidth ? { width: '100%' } : {}),
    };
    if (!p.running() || typeof base.color !== 'string') return base;
    const opaque = opaqueGlyphColor(base.color);
    return opaque === base.color ? base : { ...base, color: opaque };
  };
  return (
    <ShaderEffect
      source={p.running() ? SHIMMER_SOURCE : undefined}
      progress={progress}
      uniforms={{
        base: props.shimmerBaseColor ?? props.style?.color ?? token('muted-foreground'),
        highlight: props.highlightColor ?? token('foreground'),
      }}
      style={shimmerContainerStyle(props.style, splitShimmerClass(props.class), false)}
    >
      <Text testID={props.testID} class={splitShimmerClass(props.class).innerClass} style={glyphStyle()}>
        {props.text}
      </Text>
    </ShaderEffect>
  );
}

export function NativeShimmerText(props: NativeShimmerTextProps) {
  // Structural mount gate: settled rows (`active === false`), retired rows, and reduced-motion
  // render a single bare Text with zero AnimatedValues, wrappers, onLayout listeners, or
  // lifecycle/scroll subscriptions — including rows that mounted active and later settled.
  const mounted = () => props.active && (props.current?.() ?? true) && !reduceMotion();
  // Runtime playback gate: pauses animation on background or Android scroll/navigation without
  // tearing down and remounting the native view subtree.
  const running = () => mounted() && isVisible() && !androidMotionInFlight();
  const settled = () => (
    <Text testID={props.testID} class={props.class} style={props.style}>
      {props.text}
    </Text>
  );
  if (platform.os === 'android') {
    return (
      <If when={mounted()} else={settled()}>
        <SweepShimmerTextActive source={props} running={running} />
      </If>
    );
  }
  if (platform.os === 'macos') {
    return (
      <If when={mounted()} else={settled()}>
        <SweepShimmerTextActive source={props} running={running} />
      </If>
    );
  }
  // iOS (Metal) and Windows (Direct3D 12/11 shared texture) render the sweeping highlight via ShaderEffect;
  // settled labels skip creating AnimatedValues and ShaderEffect wrappers until active.
  return (
    <If when={mounted()} else={settled()}>
      <ShaderShimmerTextActive source={props} running={running} />
    </If>
  );
}

/**
 * Web FlipUpText (components/chat/message/parts/FlipUpText.tsx): the previous
 * summary slides up and fades out while the new one slides in from below
 * (280ms ease-out). Streamed summaries change faster than 280ms, so a running
 * flip is never restarted: it keeps both moving layers stable and coalesces
 * pending updates to one latest target for the next transition.
 */
export function NativeFlipUpText(props: { text: string; active: boolean; /** Layout classes of the viewport (Web: flex-1 min-w-0 for a summary cell). */ class?: string; /** Typography of both layers (fontSize/lineHeight decide the viewport height). */ style?: TextStyle; current?: () => boolean }) {
  const state = signal<{ shown: string; outgoing: string | null }>({ shown: props.text, outgoing: null });
  let out: ReturnType<typeof createMotion> | null = null;
  let incoming: ReturnType<typeof createMotion> | null = null;
  const ensureMotions = () => {
    if (!out) out = createMotion({ initial: { opacity: 1 } });
    if (!incoming) incoming = createMotion({ initial: { opacity: 0 } });
    return { out, incoming };
  };
  const enabled = () => props.active && isLive(props.current);
  let generation = 0, latest = props.text;
  function update(next: string, animate: boolean) {
    latest = next;
    const value = state(), plan = flipPlan(value.shown, next, animate, value.outgoing !== null);
    if (plan === 'hold' || plan === 'defer') return;
    if (plan === 'replace') { generation++; out?.stop(); incoming?.stop(); state.set({ shown: next, outgoing: null }); return; }
    const h = lineHeight(props.style);
    const motions = ensureMotions();
    // Backwards-fill values are committed with the layers, avoiding a stale
    // end frame from the preceding flip when the same cells are reused.
    motions.out.opacity.set(1); motions.out.translateY.set(0); motions.incoming.opacity.set(0); motions.incoming.translateY.set(h);
    state.set({ shown: next, outgoing: value.shown });
    const id = ++generation;
    void Promise.all([
      motions.out.play({ keyframes: [{ offset: 0, translateY: 0, opacity: 1 }, { offset: 1, translateY: -h, opacity: 0 }], duration: FLIP_DURATION, easing: 'easeOut' }),
      motions.incoming.play({ keyframes: [{ offset: 0, translateY: h, opacity: 0 }, { offset: 1, translateY: 0, opacity: 1 }], duration: FLIP_DURATION, easing: 'easeOut' }),
    ]).then(results => {
      if (id !== generation || results.some(r => !r.finished)) return;
      untracked(() => { state.set({ shown: state().shown, outgoing: null }); update(latest, enabled()); });
    });
  }
  effect(() => { const next = props.text, animate = enabled(); untracked(() => update(next, animate)); });
  cleanup(() => { generation++; out?.stop(); incoming?.stop(); });
  const layer = () => ({ position: 'absolute' as const, top: 0, left: 0, right: 0, pointerEvents: 'none' as const, overflow: 'hidden' as const, height: lineHeight(props.style) });
  const text = () => ({ ...props.style, lineHeight: lineHeight(props.style) });
  return <View class={props.class} style={{ position: 'relative', height: lineHeight(props.style), overflow: 'hidden' }}>
    <Text style={{ ...text(), opacity: state().outgoing === null ? 1 : 0 }}>{state().shown}</Text>
    <If when={state().outgoing !== null}>{() => {
      const motions = ensureMotions();
      return <>
        <View style={{ ...layer(), opacity: motions.out.opacity, transform: [{ translateY: motions.out.translateY }] }} accessibilityElementsHidden><Text style={text()}>{state().outgoing}</Text></View>
        <View style={{ ...layer(), opacity: motions.incoming.opacity, transform: [{ translateY: motions.incoming.translateY }] }} accessibilityElementsHidden><Text style={text()}>{state().shown}</Text></View>
      </>;
    }}</If>
  </View>;
}

/**
 * Whole-text fallback for the generate-effect on text that is too long to split
 * per character (Web's `animateTailText` sits on file paths and tool tails).
 * One opacity motion, same 140ms, only when this text appears where nothing was
 * shown before, so a recycled row never replays it.
 */
export function NativeFadeInText(props: { text: string; class?: string; style?: TextStyle; current?: () => boolean }) {
  let motion: ReturnType<typeof createMotion> | null = null;
  const fading = signal(false);
  const ensureMotion = () => {
    if (!motion) motion = createMotion({ initial: { opacity: 1 } });
    return motion;
  };
  let previous = '';
  effect(() => {
    const next = props.text;
    untracked(() => {
      if (next === previous) return;
      const entered = previous.length === 0 && next.length > 0 && isLive(props.current);
      previous = next;
      if (!entered) {
        if (motion) { motion.stop(); motion.opacity.set(1); }
        fading.set(false);
        return;
      }
      const m = ensureMotion();
      fading.set(true);
      void m.play({ keyframes: fadeInKeyframes, duration: CHARACTER_FADE_DURATION, easing: 'easeOut' }).then(() => {
        fading.set(false);
      });
    });
  });
  cleanup(() => { motion?.stop(); });
  return <Text class={props.class} style={{ ...props.style, ...(fading() ? { opacity: ensureMotion().opacity } : undefined) }}>{props.text}</Text>;
}

/**
 * Web `<Text variant="generate-effect">` (components/ui/text.tsx): every
 * character starts at opacity 0 and fades in over 140ms, staggered by
 * `min(index * 4.5, 140)`ms. Native splits only short, newly appeared text:
 * a longer title or a tail text stays one Text, and the node count drops back
 * to one as soon as the entrance is over.
 */
export function NativeCharacterFadeText(props: { text: string; class?: string; style?: TextStyle; /** Long text falls back to a plain Text. */ limit?: number; current?: () => boolean }) {
  const characters = signal<string[] | null>(null);
  let previous = '';
  effect(() => {
    const next = props.text;
    untracked(() => {
      if (next === previous) return;
      const plan = isLive(props.current) ? characterFadePlan(previous, next, props.limit) : null;
      previous = next; characters.set(plan);
    });
  });
  effect(() => {
    const plan = characters(); if (!plan) return;
    previous = props.text;
    const timer = setTimeout(() => { if (characters() === plan) characters.set(null); }, characterFadeTotal(plan.length) + 40);
    return () => clearTimeout(timer);
  });
  return <Text class={props.class} style={props.style} accessibilityLabel={props.text}>
    <If when={!!characters()} else={<Text style={{ opacity: 1 }}>{props.text}</Text>}>
      <Each of={(characters() ?? []).map((value, index) => ({ value, index }))} key={c => String(c.index)}>{c => {
        const motion = createMotion({ initial: { opacity: 0 } });
        effect(() => {
          if (!active()) { motion.stop(); motion.opacity.set(1); return; }
          void motion.play({ keyframes: fadeInKeyframes, duration: CHARACTER_FADE_DURATION, delay: characterFadeDelay(c().index), easing: 'easeOut' });
          return motion.stop;
        });
        cleanup(motion.stop);
        return <Text style={{ opacity: motion.opacity }}>{c().value === ' ' ? '\u00A0' : c().value}</Text>;
      }}</Each>
    </If>
  </Text>;
}
