const { Plugin, Registry } = require('@opencode/plugin/gui');
const decorations = Registry.define('yuri.chrome-decorations');

const source = `
struct Uniforms { intensity: f32, speed: f32, time: f32 }

fn mod289v3(x: vec3f) -> vec3f {
  return x - floor(x * (1.0 / 289.0)) * 289.0;
}

fn mod289v4(x: vec4f) -> vec4f {
  return x - floor(x * (1.0 / 289.0)) * 289.0;
}

fn permute4(x: vec4f) -> vec4f {
  return mod289v4(((x * 34.0) + vec4f(1.0)) * x);
}

fn taylorInvSqrt4(r: vec4f) -> vec4f {
  return vec4f(1.79284291400159) - r * 0.85373472095314;
}

fn snoise(v: vec3f) -> f32 {
  let C = vec2f(1.0 / 6.0, 1.0 / 3.0);
  let D = vec4f(0.0, 0.5, 1.0, 2.0);
  let i0 = floor(v + vec3f(dot(v, C.yyy)));
  let x0 = v - i0 + vec3f(dot(i0, C.xxx));
  let g = step(x0.yzx, x0.xyz);
  let l = vec3f(1.0) - g;
  let i1 = min(g.xyz, l.zxy);
  let i2 = max(g.xyz, l.zxy);
  let x1 = x0 - i1 + C.xxx;
  let x2 = x0 - i2 + C.yyy;
  let x3 = x0 - D.yyy;
  let i = mod289v3(i0);
  let p = permute4(permute4(permute4(
    i.z + vec4f(0.0, i1.z, i2.z, 1.0))
    + i.y + vec4f(0.0, i1.y, i2.y, 1.0))
    + i.x + vec4f(0.0, i1.x, i2.x, 1.0));
  let n_ = 0.142857142857;
  let ns = n_ * D.wyz - D.xzx;
  let j = p - 49.0 * floor(p * ns.z * ns.z);
  let x_ = floor(j * ns.z);
  let y_ = floor(j - 7.0 * x_);
  let x = x_ * ns.x + ns.yyyy;
  let y = y_ * ns.x + ns.yyyy;
  let h = vec4f(1.0) - abs(x) - abs(y);
  let b0 = vec4f(x.xy, y.xy);
  let b1 = vec4f(x.zw, y.zw);
  let s0 = floor(b0) * 2.0 + vec4f(1.0);
  let s1 = floor(b1) * 2.0 + vec4f(1.0);
  let sh = -step(h, vec4f(0.0));
  let a0 = b0.xzyw + s0.xzyw * sh.xxyy;
  let a1 = b1.xzyw + s1.xzyw * sh.zzww;
  let p0 = vec3f(a0.xy, h.x);
  let p1 = vec3f(a0.zw, h.y);
  let p2 = vec3f(a1.xy, h.z);
  let p3 = vec3f(a1.zw, h.w);
  let norm = taylorInvSqrt4(vec4f(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
  let p0n = p0 * norm.x;
  let p1n = p1 * norm.y;
  let p2n = p2 * norm.z;
  let p3n = p3 * norm.w;
  let m0 = max(vec4f(0.6) - vec4f(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), vec4f(0.0));
  let m = m0 * m0;
  return 42.0 * dot(m * m, vec4f(dot(p0n, x0), dot(p1n, x1), dot(p2n, x2), dot(p3n, x3)));
}

fn fbm(p: vec3f) -> f32 {
  return 0.6 * snoise(p);
}

fn fluidNoise(uv: vec2f, l1: vec2f, l2: vec2f, l3: vec2f) -> f32 {
  let n1 = fbm(vec3f(uv * 0.6, 0.0) + vec3f(l1.y, 0.0, l1.x));
  let n2 = fbm(vec3f(uv * 0.6 + vec2f(5.2, 5.2), 1.3) + vec3f(0.0, l1.y, l1.x));
  let w1 = vec2f(n1, n2) * 0.6;
  let n3 = fbm(vec3f((uv + w1) * 0.7 + vec2f(1.7, 1.7), 3.1) + vec3f(l2.y, 0.0, l2.x));
  let n4 = fbm(vec3f((uv + w1) * 0.7 + vec2f(9.2, 9.2), 5.7) + vec3f(0.0, l2.y, l2.x));
  let w2 = vec2f(n3, n4) * 0.5;
  return fbm(vec3f((uv + w1 + w2) * 0.5, 0.0) + vec3f(l3.y, 0.0, l3.x));
}

fn curlish(uv: vec2f, l: vec2f) -> vec2f {
  let eps = 0.02;
  let base = vec3f(0.0, l.y, l.x);
  let n = snoise(vec3f(uv * 0.8, 0.0) + base);
  let nx = snoise(vec3f((uv + vec2f(eps, 0.0)) * 0.8, 0.0) + base);
  let ny = snoise(vec3f((uv + vec2f(0.0, eps)) * 0.8, 0.0) + base);
  return vec2f(-(ny - n) / eps, (nx - n) / eps) * 0.003;
}

fn shade(uv: vec2f) -> vec4f {
  let time = uniforms.time * uniforms.speed;
  let l1 = vec2f(sin(time * 0.11), cos(time * 0.09));
  let l2 = vec2f(sin(time * 0.17 + 1.3), cos(time * 0.14 + 0.7));
  let l3 = vec2f(sin(time * 0.21 + 2.1), cos(time * 0.13 + 1.7));
  let l4 = vec2f(sin(time * 0.24 + 0.5), cos(time * 0.19 + 2.4));
  let aspect = nsh.size.x / max(nsh.size.y, 1.0);
  let suv = vec2f(uv.x * aspect, uv.y) * 0.72 + vec2f(-0.18, -0.22);
  let curl = curlish(suv, l3);
  let uvD = suv + curl * 2.4;
  let f = fluidNoise(uvD, l1, l2, l3);
  let swirl = snoise(vec3f(uvD * 0.55, 0.0) + vec3f(l4.y, 0.0, l4.x)) * 0.5 + 0.5;
  let n = f * 0.5 + 0.5;
  let deep = vec3f(34.0, 74.0, 138.0) / 255.0;
  let blue = vec3f(90.0, 156.0, 228.0) / 255.0;
  let mist = vec3f(206.0, 224.0, 242.0) / 255.0;
  var col = mix(deep, blue, smoothstep(0.16, 0.78, n));
  col = mix(col, mist, smoothstep(0.38, 0.92, swirl) * 0.32);
  let ld = length((uv - vec2f(0.86, 0.02)) * vec2f(aspect * 0.55, 1.15));
  col = col + vec3f(0.82, 0.90, 1.0) * exp(-ld * 1.08) * 0.32;
  let yfade = 1.0 - smoothstep(0.20, 0.94, uv.y);
  let xfade = smoothstep(0.0, 0.08, uv.x) * (1.0 - smoothstep(0.92, 1.0, uv.x));
  let alpha = smoothstep(0.24, 0.82, n) * 0.64 * yfade * xfade * uniforms.intensity;
  return vec4f(col, clamp(alpha, 0.0, 0.78));
}
`;

function bounded(value, fallback, min, max) {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

module.exports = Plugin.define({
  setup(ctx) {
    const options = ctx.options ?? {};
    const speed = bounded(options.speed, 0.27, 0, 2);
    const intensity = bounded(options.intensity, 1, 0, 1.5);
    if (!intensity) return;
    const height = bounded(options.height, 33, 10, 100);
    const fallback = strength => `linear-gradient(to bottom, rgba(90,156,228,${(strength * intensity).toFixed(3)}) 0%, transparent 100%)`;
    ctx.add(decorations, {
      id: 'glow', title: 'Fluid Glow',
      chrome: { headerScrim: 'none' },
      slots: {
        'window.backdrop': {
          overlay: true,
          layers: [{
            id: 'sky', anchor: 'top-left', width: '100%', height: `${height}%`,
            gradient: { dark: fallback(0.56), light: fallback(0.28) },
            shader: {
              wgsl: source, fps: 12, renderScale: 0.5,
              ...(speed ? { timeUniform: 'time' } : {}),
              uniforms: {
                intensity: { dark: intensity, light: intensity * 0.55 },
                speed, ...(!speed ? { time: 0 } : {}),
              },
            },
          }],
        },
      },
    });
  },
});
