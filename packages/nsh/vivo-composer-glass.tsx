import { colorScheme, lifecycle, platform, reduceMotion, ShaderEffect } from 'nsh';
import { androidMotionInFlight, vivoGlass } from './glass-surface';

// The optical surface is a sibling behind the controls. Never capture text, selection or caret.
const optics = `
struct Uniforms { dark: f32 }
fn shade(uv: vec2f) -> vec4f {
  let halfSize = nsh.size * 0.5;
  let radius = min(24.0, min(halfSize.x, halfSize.y));
  let p = (uv - vec2f(0.5)) * nsh.size;
  let q = max(abs(p) - halfSize + vec2f(radius), vec2f(0.0));
  let depth = radius - length(q);
  let normal = sign(p) * q / max(length(q), 0.001);
  let light = dot(normal, vec2f(-0.54, -0.84));
  let bevel = 1.0 - smoothstep(0.0, 7.0, depth);
  let rim = 1.0 - smoothstep(0.35, 1.65, depth);
  let glint = pow(abs(light), 5.0);
  let strength = rim * (0.1 + 0.56 * glint) + bevel * (0.04 + 0.12 * max(light, 0.0));
  let mask = smoothstep(0.0, 0.65, depth);
`;
const lens = `${optics}
  return vec4f(vec3f(1.0), strength * mask * (1.0 - 0.28 * uniforms.dark));
}`;

// Only the compact preview samples the app's own view tree. Editors use the fixed optical rim.
const compactLens = `${optics}
  let center = uv - normal * (5.0 * bevel) / nsh.size;
  let stepUV = vec2f(3.5) / nsh.size;
  let diagonal = stepUV * vec2f(1.0, -1.0);
  let frost = (sample_backdrop(center + stepUV) + sample_backdrop(center - stepUV)
    + sample_backdrop(center + diagonal) + sample_backdrop(center - diagonal)) * 0.25;
  let shine = mix(frost.rgb, vec3f(1.0), clamp(strength * 1.7, 0.0, 1.0));
  return vec4f(shine, (0.44 + 0.45 * strength) * mask * (1.0 - 0.28 * uniforms.dark));
}`;

export function VivoComposerGlass(props: { visible: boolean; compact?: boolean }) {
  if (platform.os === 'android') {
    return <If when={vivoGlass() && props.visible && lifecycle() === 'active'}>
      <ShaderEffect testID="vivo-composer-lens" accessible={false} accessibilityElementsHidden class="absolute inset-0"
        style={{ pointerEvents: 'none' }} uniforms={{ dark: colorScheme() === 'dark' ? 1 : 0 }}
        source={props.compact && !reduceMotion() && !androidMotionInFlight() ? compactLens : lens} />
    </If>;
  }
  return null;
}
