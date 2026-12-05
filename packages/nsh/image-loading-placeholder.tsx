import { Image, lifecycle, platform, reduceMotion, Shader, token, View } from 'nsh';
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

function androidDotPattern() {
  const dot = String(token('muted-foreground'));
  return 'data:image/svg+xml,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="88" height="88" viewBox="0 0 88 88"><defs><pattern id="d" width="11" height="11" patternUnits="userSpaceOnUse"><circle cx="5.5" cy="5.5" r="1.05" fill="${dot}" fill-opacity="0.28"/></pattern></defs><rect width="88" height="88" fill="url(#d)"/></svg>`,
  );
}

export function NativeImageLoadingPlaceholder() {
  if (platform.os === 'android') {
    // Avoid per-frame wgpu shader CPU readback and Bitmap texture upload on Android.
    return <View testID="image-loading-placeholder" role="progressbar" accessible accessibilityLabel={t('chat.fileAttachment.image.loading')}
      class="absolute inset-0 bg-muted overflow-hidden" style={{ pointerEvents: 'none' }}>
      <Image accessible={false} src={androidDotPattern()} fadeDuration={0} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
    </View>;
  }
  return <Shader testID="image-loading-placeholder" role="progressbar" accessible accessibilityLabel={t('chat.fileAttachment.image.loading')}
    source={dots} paused={lifecycle() !== 'active' || reduceMotion()}
    uniforms={{ foreground: token('foreground'), mutedForeground: token('muted-foreground'), reduced: reduceMotion() ? 1 : 0 }}
    class="absolute inset-0 bg-muted" style={{ pointerEvents: 'none' }} />;
}
