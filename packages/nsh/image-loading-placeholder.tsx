import { cleanup, computed, createMotion, effect, Image, lifecycle, platform, reduceMotion, Shader, signal, token, View } from 'nsh';
import { androidMotionInFlight } from './glass-surface';
import { t } from './i18n';

// Match the two drifting radial masks and the 11pt grid in Web's image-loading.css.
const dots = `
struct Uniforms { foreground: vec4f, mutedForeground: vec4f, reduced: f32 }

fn easeInOut(x: f32) -> f32 {
  var t = x;
  for (var step = 0; step < 4; step = step + 1) {
    let u = 1.0 - t;
    let bx = 3.0 * u * t * (0.42 * u + 0.58 * t) + t * t * t;
    let dx = 3.0 * (0.42 * u * u + 0.32 * u * t + 0.42 * t * t);
    t = clamp(t - (bx - x) / dx, 0.0, 1.0);
  }
  return t * t * (3.0 - 2.0 * t);
}

fn mask(uv: vec2f, frame: vec4f, stop: f32) -> f32 {
  let origin = (vec2f(1.0) - frame.xy) * frame.zw;
  let local = (uv - origin) / frame.xy;
  if (any(local < vec2f(0.0)) || any(local > vec2f(1.0))) { return 0.0; }
  let size = frame.xy * nsh.size;
  return 1.0 - clamp(length((local - vec2f(0.5)) * size) / (length(size * 0.5) * stop), 0.0, 1.0);
}

fn shade(uv: vec2f) -> vec4f {
  let distance = length(fract(uv * nsh.size / 11.0) * 11.0 - vec2f(5.5));
  let base = 0.22 * uniforms.mutedForeground.a * (1.0 - clamp((distance - 0.7) / 0.6, 0.0, 1.0));
  let first = array<vec4f, 5>(vec4f(.74,.64,.16,.20), vec4f(.64,.82,.84,.16),
    vec4f(.83,.62,.82,.84), vec4f(.67,.75,.14,.82), vec4f(.74,.64,.16,.20));
  let second = array<vec4f, 5>(vec4f(.54,.54,.30,.32), vec4f(.59,.51,.66,.30),
    vec4f(.51,.62,.62,.68), vec4f(.62,.54,.34,.66), vec4f(.54,.54,.30,.32));
  let drift = select(fract(nsh.time / 4.2) * 4.0, 0.0, uniforms.reduced > 0.5);
  let quarter = u32(floor(drift));
  let amount = easeInOut(fract(drift));
  let a = mask(uv, mix(first[quarter], first[quarter + 1u], amount), 0.60);
  let b = mask(uv, mix(second[quarter], second[quarter + 1u], amount), 0.62);
  let breath = 1.0 - abs(2.0 * fract(nsh.time / 1.9) - 1.0);
  let opacity = select(mix(0.55, 1.0, easeInOut(breath)), 1.0, uniforms.reduced > 0.5);
  let glow = uniforms.foreground.a * (1.0 - clamp((distance - 1.1) / 0.5, 0.0, 1.0)) * (a + b * (1.0 - a)) * opacity;
  let alpha = base * (1.0 - glow) + glow;
  let color = (uniforms.mutedForeground.rgb * base * (1.0 - glow) + uniforms.foreground.rgb * glow) / max(alpha, 0.00001);
  return vec4f(color, alpha);
}`;

function androidDotPattern(width: number, height: number) {
  const dot = String(token('muted-foreground'));
  return 'data:image/svg+xml,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><pattern id="d" width="11" height="11" patternUnits="userSpaceOnUse"><circle cx="5.5" cy="5.5" r="1.05" fill="${dot}" fill-opacity="0.28"/></pattern></defs><rect width="${width}" height="${height}" fill="url(#d)"/></svg>`,
  );
}

// One highlight blob baked into a static bitmap; motion only cross-fades layers on the native thread.
function androidLitDots(width: number, height: number, cx: number, cy: number) {
  const lit = String(token('foreground'));
  const radius = Math.hypot(width * .7, height * .6) * .3;
  return 'data:image/svg+xml,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><defs><pattern id="d" width="11" height="11" patternUnits="userSpaceOnUse"><circle cx="5.5" cy="5.5" r="1.1" fill="${lit}"/></pattern><radialGradient id="g" gradientUnits="userSpaceOnUse" cx="${cx * width}" cy="${cy * height}" r="${radius}"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient><mask id="m"><rect width="${width}" height="${height}" fill="url(#g)"/></mask></defs><rect width="${width}" height="${height}" fill="url(#d)" mask="url(#m)"/></svg>`,
  );
}

function AndroidLoadingDots(props: { active?: boolean }) {
  const size = signal({ width: 0, height: 0 });
  const breath = createMotion({ initial: { opacity: 1 } });
  const first = createMotion({ initial: { opacity: 1 } });
  const second = createMotion({ initial: { opacity: 0 } });
  effect(() => {
    if (props.active === false || lifecycle() !== 'active' || reduceMotion() || androidMotionInFlight() || size().width <= 0) {
      breath.stop(); first.stop(); second.stop();
      breath.opacity.set(1); first.opacity.set(1); second.opacity.set(0);
      return;
    }
    void breath.play({ keyframes: [{ offset: 0, opacity: .55 }, { offset: .5, opacity: 1 }, { offset: 1, opacity: .55 }], duration: 1900, iterations: 'infinite', easing: 'easeInOut' });
    void first.play({ keyframes: [{ offset: 0, opacity: 1 }, { offset: .5, opacity: 0 }, { offset: 1, opacity: 1 }], duration: 4200, iterations: 'infinite', easing: 'easeInOut' });
    void second.play({ keyframes: [{ offset: 0, opacity: 0 }, { offset: .5, opacity: 1 }, { offset: 1, opacity: 0 }], duration: 4200, iterations: 'infinite', easing: 'easeInOut' });
    return () => { breath.stop(); first.stop(); second.stop(); };
  });
  cleanup(() => { breath.stop(); first.stop(); second.stop(); });
  const dots = computed(() => {
    const { width, height } = size();
    return width > 0 && height > 0 ? { base: androidDotPattern(width, height), first: androidLitDots(width, height, .41, .4), second: androidLitDots(width, height, .6, .6) } : null;
  });
  const fill = { position: 'absolute' as const, left: 0, top: 0, width: '100%' as const, height: '100%' as const };
  return <View testID="image-loading-placeholder" role="progressbar" accessible accessibilityLabel={t('chat.fileAttachment.image.loading')}
    class="absolute inset-0 bg-muted overflow-hidden" style={{ pointerEvents: 'none' }}
    onLayout={event => {
      const width = Math.round(event.bounds.size.width), height = Math.round(event.bounds.size.height);
      if (width !== size().width || height !== size().height) size.set({ width, height });
    }}>
    <If when={dots()}>{value => <>
      <Image accessible={false} src={value().base} fadeDuration={0} style={fill} />
      <View style={{ ...fill, opacity: breath.opacity }}>
        <View style={{ ...fill, opacity: first.opacity }}><Image accessible={false} src={value().first} fadeDuration={0} style={fill} /></View>
        <View style={{ ...fill, opacity: second.opacity }}><Image accessible={false} src={value().second} fadeDuration={0} style={fill} /></View>
      </View>
    </>}</If>
  </View>;
}

export function NativeImageLoadingPlaceholder(props: { active?: boolean } = {}) {
  // Avoid per-frame wgpu shader CPU readback and Bitmap texture upload on Android.
  if (platform.os === 'android') return <AndroidLoadingDots active={props.active} />;
  return <Shader testID="image-loading-placeholder" role="progressbar" accessible accessibilityLabel={t('chat.fileAttachment.image.loading')}
    source={dots} paused={props.active === false || lifecycle() !== 'active' || reduceMotion()}
    uniforms={{ foreground: token('foreground'), mutedForeground: token('muted-foreground'), reduced: reduceMotion() ? 1 : 0 }}
    class="absolute inset-0 bg-muted" style={{ pointerEvents: 'none' }} />;
}
