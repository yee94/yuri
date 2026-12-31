import { Shader, View, colorScheme, lifecycle, reduceMotion, windowSize } from 'nsh';
import { getDefaultTheme } from '../ui/src/lib/theme/themes';
import { nativeThemeTokens } from './appearance-core';
import { YuriMark } from './branding';

/** Shared Web fallback palette (`carbonfox-light` / `cursor-dark`) before a Host overrides native tokens. */
export function welcomePalette(override?: Readonly<Record<string, string>> | null): Record<string, string> {
  return override ? { ...override } : nativeThemeTokens(getDefaultTheme(colorScheme() === 'dark'));
}

// Material colors sampled from the approved relief artwork.
export function reliefPalette() {
  const dark = colorScheme() === 'dark';
  return { ...welcomePalette(), background: dark ? 'rgb(28,28,30)' : 'rgb(238,234,227)',
    foreground: dark ? 'rgb(239,236,228)' : 'rgb(36,36,34)',
    'muted-foreground': dark ? 'rgb(182,178,171)' : 'rgb(103,102,97)' } as Record<string, string>;
}

// The two sides of each crease share a phase. Only the paper moves.
const relief = `
struct Uniforms { dark: f32, reduced: f32 }
fn cubic(v: vec4f, t: f32) -> f32 {
  let u = 1.0-t;
  return dot(v,vec4f(u*u*u,3.0*u*u*t,3.0*u*t*t,t*t*t));
}
fn slope(v: vec4f, t: f32) -> f32 {
  let u = 1.0-t;
  return 3.0*dot(v.yzw-v.xyz,vec3f(u*u,2.0*u*t,t*t));
}
fn shade(uv: vec2f) -> vec4f {
  let dark = uniforms.dark > 0.5;
  let time = select(nsh.time, 0.0, uniforms.reduced > 0.5);
  let centered = uv - vec2f(.5);
  let edge = length(centered / vec2f(select(.52,.59,dark),.49));
  let mask = 1.0 - smoothstep(.40, 1.0, edge);
  let point = centered * nsh.size / nsh.size.x * 100.0;
  var crease = 0.0;
  var lip = 0.0;
  if (dark) {
    let radius = length(point);
    let angle = atan2(point.y,point.x);
    // Include both neighbors on each side to cover the largest displacement.
    let nearest = round((radius - 33.0) / 4.05);
    for (var j = -2; j <= 2; j++) {
      let i = nearest + f32(j);
      if (i >= 0.0 && i < 8.0) {
        let phase = (time + 1.05 + i*.41)*.523599;
        let a = angle + .30*cos(phase);
        let r = 33.0 + 4.05*i + (.36+i*.09)*(3.6*sin(3.0*a+.16*i)+1.7*sin(2.0*a-.19*i)+.65*cos(5.0*a+.07*i));
        let d = radius - r - 1.35*sin(phase+angle);
        crease += 1.0-smoothstep(.05,.24,abs(d));
        lip += 1.0-smoothstep(.05,.24,abs(d-.14*cos(angle)-.26*sin(angle)));
      }
    }
  } else {
    // Project onto the two monotonic Beziers of the paper engraving.
    let right = point.x + point.y*.5 > 0.0;
    for (var j = 0; j < 10; j++) {
        let i = f32(j);
        let a = i*1.72;
        let x = select(vec4f(-10.0-a,44.0-a*.5,8.0-a,86.0+a),vec4f(26.0-a,107.0+a*.75,64.0+a,139.0+a),right);
        let y = select(vec4f(105.0,76.0,33.0-a,-5.0-a),vec4f(134.0+a,88.0+a,61.0+a,23.0-a),right);
        let phase = (time+i*.29)*.571199;
        let angle = .096*cos(phase)-.009;
        let pos = mat2x2f(cos(angle),sin(angle),-sin(angle),cos(angle))*point + vec2f(60.0) + vec2f(.8*cos(phase),1.3*sin(phase));
        if (pos.y < y.w || pos.y > y.x) { continue; }
        var t = (pos.y-y.x)/(y.w-y.x);
        for (var k = 0; k < 2; k++) { t -= (cubic(y,t)-pos.y)/slope(y,t); }
        let normal = normalize(vec2f(-slope(y,t),slope(x,t)));
        let d = (pos.x-cubic(x,t))*normal.x;
        let weight = 1.0-i*.056;
        crease += weight*(1.0-smoothstep(.04,.24,abs(d)));
        lip += weight*(1.0-smoothstep(.04,.24,abs(d-.22*(normal.x+normal.y))));
    }
  }
  let bg = select(vec3f(.93333,.91765,.89020),vec3f(.10980,.10980,.11765),dark);
  let paper = mix(bg,vec3f(.216,.212,.22),select(0.0,.8*(1.0-min(edge,1.0)),dark));
  let shadeColor = select(vec3f(.596,.545,.467),vec3f(.02,.02,.027),dark);
  let groove = mix(paper,shadeColor,crease*select(.44,.68,dark));
  return vec4f(mix(groove,vec3f(1.0),lip*select(.95,.157,dark)),mask);
}`;

export function MobileWelcomeArt(props: { compact?: boolean; active: boolean }) {
  const size = () => Math.min(456, windowSize().width || 390) * .8;
  return <View testID="welcome-art" accessible={false} style={{ flexGrow: 1, flexShrink: 1, minHeight: props.compact ? 160 : 248, maxHeight: 520, alignItems: 'center', justifyContent: 'center', position: 'relative', overflow: 'hidden', marginHorizontal: -28 }}>
    <Shader testID="welcome-grain" source={relief} paused={!props.active || lifecycle() !== 'active' || reduceMotion()}
      uniforms={{ dark: colorScheme() === 'dark' ? 1 : 0, reduced: reduceMotion() ? 1 : 0 }}
      accessible={false} style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, pointerEvents: 'none' }} />
    <View style={{ position: 'absolute', width: size(), height: size(), alignItems: 'center', justifyContent: 'center' }}>
      <YuriMark pixelSize={size()*.47} reliefSize={size()} decorative testID="welcome-logo" />
    </View>
  </View>;
}
