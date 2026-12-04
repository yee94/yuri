import { Shader, View, colorScheme, lifecycle, reduceMotion, token } from 'nsh';
import { getDefaultTheme } from '../ui/src/lib/theme/themes';
import { nativeThemeTokens } from './appearance-core';
import { YuriMark } from './branding';

/** Shared Web fallback palette (`carbonfox-light` / `cursor-dark`) before a Host overrides native tokens. */
export function welcomePalette(override?: Readonly<Record<string, string>> | null): Record<string, string> {
  if (override) return { ...override };
  return nativeThemeTokens(getDefaultTheme(colorScheme() === 'dark'));
}

// The four quarters are from image-loading.css; mobile-welcome.css sets
// the two mask gradients, the outer ellipse and the slower opacity cycle.
const welcomeDots = `
struct Uniforms { foreground: vec4f, logoSize: f32, reduced: f32 }

fn fade(start: f32, end: f32, value: f32) -> f32 {
  return 1.0 - clamp((value - start) / (end - start), 0.0, 1.0);
}

// CSS ease-in-out = cubic-bezier(.42, 0, .58, 1). Invert its x before reading y.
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

fn mask(uv: vec2f, frame: vec4f, stops: vec2f) -> f32 {
  let origin = (vec2f(1.0) - frame.xy) * frame.zw;
  let local = uv - origin;
  if (any(local < vec2f(0.0)) || any(local > frame.xy)) { return 0.0; }
  let size = frame.xy * nsh.size;
  let center = (local - frame.xy * 0.5) * nsh.size;
  return fade(stops.x, stops.y, length(center) / length(size * 0.5));
}

fn shade(uv: vec2f) -> vec4f {
  let center = (uv - vec2f(0.5)) * nsh.size;
  // Sample the CSS grid/masks before their -18 degree rotation and 0.94 scale.
  let angle = 0.3141592654;
  let grid = vec2f(center.x * cos(angle) - center.y * sin(angle),
                  center.x * sin(angle) + center.y * cos(angle)) / 0.94 + nsh.size * 0.5;
  let point = grid / nsh.size;
  let outer = fade(0.28, 1.0, length((point - vec2f(0.5)) / vec2f(0.47, 0.46)));
  let dot = length(fract(grid / 14.0) * 14.0 - vec2f(7.0));
  let base = 0.24 * fade(0.9, 1.5, dot);

  let first = array<vec4f, 5>(vec4f(.74,.64,.16,.20), vec4f(.64,.82,.84,.16),
      vec4f(.83,.62,.82,.84), vec4f(.67,.75,.14,.82), vec4f(.74,.64,.16,.20));
  let second = array<vec4f, 5>(vec4f(.54,.54,.30,.32), vec4f(.59,.51,.66,.30),
      vec4f(.51,.62,.62,.68), vec4f(.62,.54,.34,.66), vec4f(.54,.54,.30,.32));
  let drift = select(fract(nsh.time / 4.2) * 4.0, 0.0, uniforms.reduced > 0.5);
  let quarter = u32(floor(drift));
  let amount = easeInOut(fract(drift));
  let a = mask(point, mix(first[quarter], first[quarter + 1u], amount), vec2f(.16,.72));
  let b = mask(point, mix(second[quarter], second[quarter + 1u], amount), vec2f(.12,.74));
  let breath = 1.0 - abs(2.0 * fract(nsh.time / 2.4) - 1.0);
  let opacity = select(mix(0.6, 1.0, easeInOut(breath)), 1.0, uniforms.reduced > 0.5);
  let glow = fade(1.1, 1.6, dot) * (a + b * (1.0 - a)) * opacity;

  // The logo's stationary background halo uses a square 136% of the mark.
  let haloRadius = uniforms.logoSize * .68 * sqrt(2.0);
  let throughHalo = 1.0 - fade(.48, .72, length(center) / haloRadius);
  return vec4f(uniforms.foreground.rgb, (base + glow * (1.0 - base)) * outer * throughHalo);
}`;

/** Rotated dot-field halo and centered brand mark matching Web `yuri-welcome-art`. */
export function MobileWelcomeArt(props: { compact?: boolean; palette?: Record<string, string>; active: boolean }) {
  const colors = () => props.palette ?? welcomePalette();
  const logoSize = () => props.compact ? 112 : 144;

  return (
    <View
      testID="welcome-art"
      accessible={false}
      style={{
        flexGrow: 1,
        flexShrink: 1,
        minHeight: props.compact ? 200 : 280,
        maxHeight: 520,
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
      }}
    >
      <Shader
        testID="welcome-dots"
        source={welcomeDots}
        paused={!props.active || lifecycle() !== 'active' || reduceMotion()}
        uniforms={{ foreground: colors().foreground || token('foreground'), logoSize: logoSize(), reduced: reduceMotion() ? 1 : 0 }}
        accessible={false}
        style={{
          position: 'absolute',
          left: -20,
          right: -20,
          top: 0,
          bottom: 0,
          pointerEvents: 'none',
        }}
      />
      <YuriMark pixelSize={logoSize()} decorative testID="welcome-logo" />
    </View>
  );
}
