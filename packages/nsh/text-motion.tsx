import { cleanup, computed, createAnimatedValue, createMotion, effect, lifecycle, platform, reduceMotion, ShaderEffect, signal, Text, token, untracked, View, type TextStyle } from 'nsh';
import { androidMotionInFlight } from './glass-surface';
import { CHARACTER_FADE_DURATION, SHIMMER_DURATION, SHIMMER_SOURCE, characterFadeDelay, characterFadePlan, characterFadeTotal, flipPlan, FLIP_DURATION, numberCells } from './text-motion-model';

/** Motions only while the app is visible on screen and the user allows motion.
 * On desktop (macOS/Windows), an unfocused but visible window (`inactive`) still animates
 * like Electron; only `background` pauses motion. */
const active = () =>
  (platform.os === 'macos' || platform.os === 'windows'
    ? lifecycle() !== 'background'
    : lifecycle() === 'active') && !reduceMotion();

/**
 * Web renders live labels with a highlight sweeping across the glyphs
 * (`animate-text-shimmer`, 1.7s linear infinite, `background-clip: text`).
 * The original Text supplies the glyph alpha, layout and accessibility. Only
 * the gradient position moves on the native animation graph; text updates do
 * not restart the sweep. Settled labels do not mount a shader source.
 */
export function NativeShimmerText(props: {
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
}) {
  const on = () => props.active && active() && !androidMotionInFlight() && (props.current?.() ?? true);
  if (platform.os === 'macos') {
    // True left-to-right sweeping highlight band matching Electron `.animate-text-shimmer` (1.7s linear)
    // using a GPU-composited CAGradientLayer `maskImage` + counter-translated highlight copy.
    // Layer 1 stays in normal flow so glyphs are never hidden by AppKit ShaderEffect readback.
    const measuredWidth = signal(0);
    const sweepX = createAnimatedValue(0);
    const counterX = createAnimatedValue(0);
    const bandWidth = () => Math.max(44, Math.round(measuredWidth() * 0.56));
    effect(() => {
      const running = on();
      const width = measuredWidth();
      if (!running || width <= 0) {
        sweepX.set(0);
        counterX.set(0);
        return;
      }
      const band = Math.max(44, Math.round(width * 0.56));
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
    cleanup(() => {
      void sweepX.stop();
      void counterX.stop();
    });

    const outerStyle = () => {
      const s = props.style;
      const hasMinW0 = typeof props.class === 'string' && props.class.includes('min-w-0');
      return {
        position: 'relative' as const,
        overflow: 'hidden' as const,
        ...(s?.flex !== undefined ? { flex: s.flex } : {}),
        ...(s?.flexGrow !== undefined ? { flexGrow: s.flexGrow } : {}),
        ...(s?.width !== undefined ? { width: s.width } : {}),
        ...(s?.minWidth !== undefined ? { minWidth: s.minWidth } : hasMinW0 ? { minWidth: 0 } : {}),
        ...(s?.maxWidth !== undefined ? { maxWidth: s.maxWidth } : {}),
        flexShrink: s?.flexShrink ?? 1,
      };
    };

    const innerTextStyle = (overrideColor?: TextStyle['color']): TextStyle => {
      const s = props.style;
      const fillsWidth = s?.flex !== undefined || s?.width !== undefined;
      const { flex: _f, flexGrow: _fg, flexShrink: _fs, minWidth: _mw, maxWidth: _mxw, width: _w, ...rest } = s ?? {};
      return {
        ...rest,
        ...(fillsWidth ? { width: '100%' } : {}),
        ...(overrideColor ? { color: overrideColor } : {}),
      };
    };

    return (
      <View
        style={outerStyle()}
        onLayout={event => {
          const w = Math.ceil(event.bounds.size.width);
          if (w > 0 && Math.abs(w - untracked(measuredWidth)) >= 1) {
            measuredWidth.set(w);
          }
        }}
      >
        <Text
          testID={props.testID}
          class={props.class}
          style={innerTextStyle(on() ? props.shimmerBaseColor : undefined)}
        >
          {props.text}
        </Text>
        <If when={on() && measuredWidth() > 0}>
          <View
            accessible={false}
            accessibilityElementsHidden
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              bottom: 0,
              width: bandWidth(),
              overflow: 'hidden',
              pointerEvents: 'none',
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
                class={props.class}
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
  if (platform.os === 'android' || platform.os === 'windows') {
    // A native opacity pulse keeps live labels crisp and legible without per-frame shader readback.
    const opacity = createAnimatedValue(1);
    effect(() => {
      if (!on()) { opacity.set(1); return; }
      const base = typeof props.style?.opacity === 'number' ? props.style.opacity : 1;
      void opacity.keyframes([base, base * .54, base], {
        duration: SHIMMER_DURATION, easing: 'easeInOut', iterations: 'infinite',
      });
      return () => { void opacity.stop(); };
    });
    cleanup(() => { void opacity.stop(); });
    return <Text testID={props.testID} class={props.class} style={{ flexShrink: 1, ...props.style, ...(on() && props.shimmerBaseColor ? { color: props.shimmerBaseColor } : {}), ...(on() ? { opacity } : {}) }}>{props.text}</Text>;
  }
  const progress = createAnimatedValue(0);
  effect(() => {
    if (!on()) {
      progress.set(0);
      return;
    }
    void progress.keyframes([0, 1], {
      duration: SHIMMER_DURATION,
      easing: 'linear',
      iterations: 'infinite',
    });
    return () => { void progress.stop(); };
  });
  cleanup(() => { void progress.stop(); });
  return <ShaderEffect source={on() ? SHIMMER_SOURCE : undefined} progress={progress}
    uniforms={{ base: props.style?.color ?? token('muted-foreground'), highlight: token('foreground') }}
    style={{ minWidth: props.style?.minWidth, maxWidth: props.style?.maxWidth, flexShrink: props.style?.flexShrink ?? 1 }}>
    <Text testID={props.testID} class={props.class} style={props.style}>{props.text}</Text>
  </ShaderEffect>;
}

/** Stable place-value cells: 9→10 retains the units cell instead of remounting it. */
export function NativeAnimatedNumber(props: {
  text: string;
  active: boolean;
  class?: string;
  style?: TextStyle;
  testID?: string;
  current?: () => boolean;
}) {
  const cells = computed(() => numberCells(props.text));
  return <View testID={props.testID} class={props.class} accessibilityLabel={props.text} accessible
    style={{ position: 'relative', overflow: 'hidden', flexShrink: 0, opacity: props.style?.opacity }}>
    <Text accessibilityElementsHidden style={{ ...props.style, opacity: 0, fontVariant: ['tabular-nums'], lineHeight: lineHeight(props.style) }}>{props.text}</Text>
    <View accessibilityElementsHidden style={{ position: 'absolute', top: 0, left: 0, flexDirection: 'row', alignItems: 'center' }}>
      <Each of={cells()} key={cell => cell.key}>{cell => <NumberCell text={cell().text} digit={cell().digit}
        active={props.active} style={props.style} current={props.current} />}</Each>
    </View>
  </View>;
}

function NumberCell(props: { text: string; digit: boolean; active: boolean; style?: TextStyle; current?: () => boolean }) {
  const enter = createMotion();
  const x = createAnimatedValue(0);
  let position: number | undefined;
  const on = () => props.active && active() && (props.current?.() ?? true);
  effect(() => {
    if (!on()) { enter.reset(); x.set(0); }
  });
  cleanup(() => { enter.stop(); void x.stop(); });
  return <View accessibilityElementsHidden style={{ position: 'relative', opacity: enter.opacity, transform: [{ translateX: x }, { translateY: enter.translateY }] }}
    onLayout={event => {
      const next = event.bounds.origin.x;
      if (position !== undefined && next !== position && on()) {
        x.set(position - next);
        void x.timing(0, { duration: FLIP_DURATION, easing: 'easeOut' });
      } else if (position === undefined && on()) {
        void enter.play({ keyframes: [{ opacity: 0, translateY: props.digit ? lineHeight(props.style) : 0 }, { opacity: 1, translateY: 0 }], duration: FLIP_DURATION, easing: 'easeOut' });
      }
      position = next;
    }}>
    <If when={props.digit} else={<Text style={{ ...props.style, opacity: 1, lineHeight: lineHeight(props.style) }}>{props.text}</Text>}>
      <NativeFlipUpText text={props.text} active={on()} style={{ ...props.style, opacity: 1, fontVariant: ['tabular-nums'] }} current={props.current} />
    </If>
  </View>;
}

/**
 * Web FlipUpText (components/chat/message/parts/FlipUpText.tsx): the previous
 * summary slides up and fades out while the new one slides in from below
 * (280ms ease-out). Streamed summaries change faster than 280ms, so a running
 * flip is never restarted: it keeps both moving layers stable and coalesces
 * pending updates to one latest target for the next transition.
 */
export function NativeFlipUpText(props: {
  text: string;
  active: boolean;
  /** Layout classes of the viewport (Web: flex-1 min-w-0 for a summary cell). */
  class?: string;
  /** Typography of both layers (fontSize/lineHeight decide the viewport height). */
  style?: TextStyle;
  current?: () => boolean;
}) {
  const state = signal<{ shown: string; outgoing: string | null }>({ shown: props.text, outgoing: null });
  const out = createMotion({ initial: { opacity: 1 } }), incoming = createMotion({ initial: { opacity: 0 } });
  let generation = 0;
  let latest = props.text;
  const enabled = () => props.active && active() && (props.current?.() ?? true);
  function update(next: string, animate: boolean) {
    latest = next;
    const value = state();
    const plan = flipPlan(value.shown, next, animate, value.outgoing !== null);
    if (plan === 'hold' || plan === 'defer') return;
    if (plan === 'replace') {
      generation++;
      out.stop();
      incoming.stop();
      state.set({ shown: next, outgoing: null });
      return;
    }
    const height = lineHeight(props.style);
    // Backwards-fill values are committed with the layers, avoiding a stale
    // end frame from the preceding flip when the same cells are reused.
    out.opacity.set(1); out.translateY.set(0);
    incoming.opacity.set(0); incoming.translateY.set(height);
    state.set({ shown: next, outgoing: value.shown });
    const id = ++generation;
    void Promise.all([
      out.play({ keyframes: [{ offset: 0, translateY: 0, opacity: 1 }, { offset: 1, translateY: -height, opacity: 0 }], duration: FLIP_DURATION, easing: 'easeOut' }),
      incoming.play({ keyframes: [{ offset: 0, translateY: height, opacity: 0 }, { offset: 1, translateY: 0, opacity: 1 }], duration: FLIP_DURATION, easing: 'easeOut' }),
    ]).then(results => {
      if (id !== generation || results.some(result => !result.finished)) return;
      untracked(() => {
        state.set({ shown: state().shown, outgoing: null });
        update(latest, enabled());
      });
    });
  }
  effect(() => {
    const next = props.text;
    const animate = enabled();
    untracked(() => update(next, animate));
  });
  cleanup(() => {
    generation++;
    out.stop();
    incoming.stop();
  });
  const layer = () => ({ position: 'absolute' as const, top: 0, left: 0, right: 0, pointerEvents: 'none' as const, overflow: 'hidden' as const, height: lineHeight(props.style) });
  const text = () => ({ ...props.style, lineHeight: lineHeight(props.style) });
  return (
    <View class={props.class} style={{ position: 'relative', height: lineHeight(props.style), overflow: 'hidden' }}>
      <Text style={{ ...text(), opacity: state().outgoing === null ? 1 : 0 }}>{state().shown}</Text>
      <If when={state().outgoing !== null}>
        <View style={{ ...layer(), opacity: out.opacity, transform: [{ translateY: out.translateY }] }} accessibilityElementsHidden>
          <Text style={text()}>{state().outgoing}</Text>
        </View>
        <View style={{ ...layer(), opacity: incoming.opacity, transform: [{ translateY: incoming.translateY }] }} accessibilityElementsHidden>
          <Text style={text()}>{state().shown}</Text>
        </View>
      </If>
    </View>
  );
}

/**
 * Whole-text fallback for the generate-effect on text that is too long to split
 * per character (Web's `animateTailText` sits on file paths and tool tails).
 * One opacity motion, same 140ms, only when this text appears where nothing was
 * shown before, so a recycled row never replays it.
 */
export function NativeFadeInText(props: {
  text: string;
  class?: string;
  style?: TextStyle;
  current?: () => boolean;
}) {
  const motion = createMotion({ initial: { opacity: 1 } });
  let previous = '';
  effect(() => {
    const next = props.text;
    untracked(() => {
      if (next === previous) return;
      const entered = previous.length === 0 && next.length > 0 && active() && (props.current?.() ?? true);
      previous = next;
      if (!entered) {
        motion.stop();
        motion.opacity.set(1);
        return;
      }
      void motion.play({ keyframes: [{ offset: 0, opacity: 0 }, { offset: 1, opacity: 1 }], duration: CHARACTER_FADE_DURATION, easing: 'easeOut' });
    });
  });
  cleanup(motion.stop);
  return <Text class={props.class} style={{ ...props.style, opacity: motion.opacity }}>{props.text}</Text>;
}

/** Web's mobile flip viewport is exactly one `leading-5`/`h-5` line (20px). */
const FLIP_VIEWPORT_HEIGHT = 20;
function lineHeight(style: TextStyle | undefined): number {
  return Math.max(FLIP_VIEWPORT_HEIGHT, style?.lineHeight ?? 0);
}

/**
 * Web `<Text variant="generate-effect">` (components/ui/text.tsx): every
 * character starts at opacity 0 and fades in over 140ms, staggered by
 * `min(index * 4.5, 140)`ms. Native splits only short, newly appeared text:
 * a longer title or a tail text stays one Text, and the node count drops back
 * to one as soon as the entrance is over.
 */
export function NativeCharacterFadeText(props: {
  text: string;
  class?: string;
  style?: TextStyle;
  /** Long text falls back to a plain Text. */
  limit?: number;
  current?: () => boolean;
}) {
  const characters = signal<string[] | null>(null);
  let previous = '';
  effect(() => {
    const next = props.text;
    untracked(() => {
      if (next === previous) return;
      const animate = active() && (props.current?.() ?? true);
      const plan = animate ? characterFadePlan(previous, next, props.limit) : null;
      previous = next;
      characters.set(plan);
    });
  });
  effect(() => {
    const plan = characters();
    if (!plan) return;
    previous = props.text;
    const timer = setTimeout(() => { if (characters() === plan) characters.set(null); }, characterFadeTotal(plan.length) + 40);
    return () => clearTimeout(timer);
  });
  return (
    <Text class={props.class} style={props.style} accessibilityLabel={props.text}>
      <If when={!!characters()} else={<Text style={{ opacity: 1 }}>{props.text}</Text>}>
        <Each of={(characters() ?? []).map((value, index) => ({ value, index }))} key={character => String(character.index)}>{character => {
          const motion = createMotion({ initial: { opacity: 0 } });
          effect(() => {
            if (!active()) {
              motion.stop();
              motion.opacity.set(1);
              return;
            }
            void motion.play({ keyframes: [{ offset: 0, opacity: 0 }, { offset: 1, opacity: 1 }], duration: CHARACTER_FADE_DURATION, delay: characterFadeDelay(character().index), easing: 'easeOut' });
            return motion.stop;
          });
          cleanup(motion.stop);
          return <Text style={{ opacity: motion.opacity }}>{character().value === ' ' ? '\u00A0' : character().value}</Text>;
        }}</Each>
      </If>
    </Text>
  );
}
