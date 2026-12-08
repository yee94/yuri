import {
  Canvas,
  cleanup,
  colorScheme,
  effect,
  Image,
  lifecycle,
  platform,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
  type CanvasRenderingContext2D,
  type JSX,
  type ViewStyle,
} from 'nsh';
import { Button, Tab, Tabs } from 'nsh/base';
import claudeIcon from './assets/model-icons/claude.svg';
import deepseekIcon from './assets/model-icons/deepseek.svg';
import geminiIcon from './assets/model-icons/gemini.svg';
import gptIcon from './assets/model-icons/gpt.svg';
import kimiIcon from './assets/model-icons/kimi.svg';
import qwenIcon from './assets/model-icons/qwen.svg';
import magpieLogo from './assets/provider-logos/magpie.svg';
import { YuriMark } from './branding';
import { Icon } from './Icon';
import { t } from './i18n';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import {
  DESKTOP_GLASS_PILL_ACTIVE_STYLE,
  DesktopSpinner,
  desktopGlassPillHoverStyle,
  desktopIconSpringHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import {
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassInsetFill,
  desktopPalette,
} from './desktop-theme';

type TourIconName = Parameters<typeof Icon>[0]['name'];

/**
 * Sampled vector contour of `assets/brand/yuri-b-mark-white.svg` (0..100 viewBox).
 * Drives both particle-to-contour gathering and the luminous aurora outline trace.
 */
const YURI_CONTOUR_SUBPATHS: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  [
    [48.3, 6], [44.2, 6.6], [40.3, 7.7], [36.5, 9.4], [33, 11.7], [29.9, 14.4], [27.2, 17.5], [25.1, 21],
    [23.6, 24.9], [22.9, 29], [23, 33.1], [23.9, 37.1], [25.6, 40.9], [27.6, 44.5], [29.1, 48.4], [29.2, 52.5],
    [28.5, 56.6], [27.1, 60.4], [24.9, 64], [22.4, 67.3], [23.4, 68.6], [27.5, 68.8], [31.5, 69.8], [35.3, 71.4],
    [38.8, 73.7], [42, 76.3], [44.7, 79.4], [42.9, 78.3], [39.6, 75.8], [36.1, 73.7], [32.3, 72], [28.3, 70.9],
    [24.2, 70.6], [20.1, 71.2], [16.4, 73], [13.4, 75.8], [12.7, 78.4], [16.8, 77.7], [21, 77.6], [25.1, 78],
    [29.1, 78.8], [33.1, 79.9], [37, 81.4], [40.8, 83], [44.6, 84.7], [48.3, 86.5], [52, 88.4], [55.7, 90.1],
    [59.6, 91.7], [63.5, 93], [67.5, 93.8], [69.1, 93.4], [65.5, 91.4], [62.1, 89], [59.1, 86.2], [56.3, 83.1],
    [54, 79.7], [52.2, 76], [51.2, 72], [50, 68], [47.4, 64.8], [44.4, 62], [42.4, 58.4], [44.5, 60.3],
    [47.7, 62.8], [51.4, 64.7], [55.3, 66.1], [59.3, 67.2], [62.9, 69.2], [65.2, 72.6], [68.3, 74.8], [66.8, 70.9],
    [67.4, 66.9], [68.6, 65], [68, 69.1], [69, 73], [70.6, 76.8], [72.1, 80.7], [74.4, 84.1], [74.4, 82.5],
    [73.5, 78.4], [73.4, 74.3], [74, 70.2], [74, 66.1], [72.5, 62.3], [74, 58.7], [70.3, 58.4], [69.9, 57.8],
    [73.9, 56.9], [74.7, 53.4], [76.6, 52.6], [79.5, 50.9], [78.4, 46.9], [77.2, 42.9], [76.3, 38.9], [74, 35.6],
    [70.3, 33.8], [68.4, 32.8], [72.5, 33.7], [76.2, 35.4], [78.3, 34.2], [77.7, 30.2], [77, 26.1], [75.6, 22.2],
    [73.5, 18.6], [70.9, 15.4], [67.8, 12.7], [64.4, 10.3], [60.7, 8.4], [56.8, 7], [52.8, 6.2], [48.7, 6],
  ],
  [
    [84.8, 23.8], [83.6, 24.2], [82.7, 25], [82.2, 26.2], [82.2, 27.4], [82.7, 28.5], [83.6, 29.4], [84.8, 29.7],
    [86, 29.6], [87.1, 29], [87.9, 28], [88.2, 26.8], [87.9, 25.6], [87.2, 24.6], [86.1, 24], [84.9, 23.8],
  ],
  [
    [63.9, 37.8], [65.2, 38.6], [66.5, 39.4], [68, 40], [69.5, 40.4], [71, 40.6], [72.5, 40.6], [71.7, 41.3],
    [70.2, 41.7], [68.7, 41.6], [67.2, 41], [66, 40.1], [64.8, 39.1], [63.9, 37.9],
  ],
];

const YURI_CONTOUR_FLAT: ReadonlyArray<readonly [number, number]> = YURI_CONTOUR_SUBPATHS.flat();

/** Adaptive Liquid Glass aurora palette shared across all onboarding scenes. */
export function desktopTourPalette() {
  const dark = colorScheme() === 'dark';
  const p = desktopPalette();
  return {
    dark,
    cyan: dark ? '#38bdf8' : '#0284c7',
    cyanSoft: dark ? '#7dd3fc' : '#38bdf8',
    aqua: dark ? '#22e1c9' : '#0d9488',
    indigo: dark ? '#818cf8' : '#4f46e5',
    violet: dark ? '#c084fc' : '#9333ea',
    pink: dark ? '#f472b6' : '#db2777',
    emerald: dark ? '#34d399' : '#059669',
    emeraldSoft: dark ? '#6ee7b7' : '#10b981',
    rose: dark ? '#fb7185' : '#e11d48',
    deepseek: '#4d6bfe',
    fg: p.foreground,
    fgMuted: p.mutedForeground,
    fgSubtle: dark ? 'rgba(255, 255, 255, 0.44)' : 'rgba(15, 23, 42, 0.46)',
    border: dark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(15, 23, 42, 0.09)',
    borderStrong: dark ? 'rgba(125, 211, 252, 0.36)' : 'rgba(2, 132, 199, 0.34)',
    cardBg: dark ? 'rgba(22, 25, 36, 0.56)' : 'rgba(255, 255, 255, 0.68)',
    cardBgHover: dark ? 'rgba(30, 35, 50, 0.72)' : 'rgba(255, 255, 255, 0.86)',
    cardBgSelected: dark ? 'rgba(24, 38, 56, 0.68)' : 'rgba(240, 249, 255, 0.84)',
    cardSheen: dark
      ? 'linear-gradient(155deg, rgba(255, 255, 255, 0.09) 0%, rgba(255, 255, 255, 0.02) 44%, rgba(56, 189, 248, 0.03) 100%)'
      : 'linear-gradient(155deg, rgba(255, 255, 255, 0.92) 0%, rgba(255, 255, 255, 0.58) 52%, rgba(224, 242, 254, 0.35) 100%)',
    cardSelectedSheen: dark
      ? 'linear-gradient(155deg, rgba(56, 189, 248, 0.16) 0%, rgba(129, 140, 248, 0.08) 54%, rgba(15, 23, 42, 0.16) 100%)'
      : 'linear-gradient(155deg, rgba(224, 242, 254, 0.88) 0%, rgba(255, 255, 255, 0.80) 56%, rgba(238, 242, 255, 0.76) 100%)',
    cardShadow: dark
      ? '0 10px 30px rgba(0, 0, 0, 0.30), inset 0 0.5px 0 rgba(255, 255, 255, 0.16)'
      : '0 8px 24px rgba(15, 23, 42, 0.06), inset 0 0.5px 0 rgba(255, 255, 255, 0.92)',
    cardSelectedShadow: dark
      ? '0 14px 36px rgba(0, 0, 0, 0.36), 0 0 26px rgba(56, 189, 248, 0.14), inset 0 0.5px 0 rgba(186, 230, 253, 0.28)'
      : '0 12px 28px rgba(2, 132, 199, 0.10), 0 0 0 1px rgba(14, 165, 233, 0.18), inset 0 0.5px 0 rgba(255, 255, 255, 0.96)',
    ctaBg: dark ? '#FFFFFF' : '#0F172A',
    ctaFg: dark ? '#050810' : '#FFFFFF',
    ctaHoverBg: dark ? '#E2F2FF' : '#1E293B',
    fxColors: dark
      ? ['#FFFFFF', '#38BDF8', '#818CF8', '#22E1C9', '#C084FC', '#F472B6']
      : ['#0284C7', '#4F46E5', '#0D9488', '#9333EA', '#EC4899', '#38BDF8'],
  };
}

/** Shared tactile Liquid Glass card surface used across all onboarding acts. */
export function desktopTourGlassCardStyle(options?: {
  selected?: boolean;
  radius?: number;
  accent?: 'cyan' | 'emerald' | 'indigo' | 'none';
}): ViewStyle {
  const tp = desktopTourPalette();
  const radius = options?.radius ?? 18;
  const selected = options?.selected === true;
  const accentBorder =
    options?.accent === 'emerald'
      ? (tp.dark ? 'rgba(52, 211, 153, 0.36)' : 'rgba(5, 150, 105, 0.30)')
      : options?.accent === 'indigo'
        ? (tp.dark ? 'rgba(129, 140, 248, 0.36)' : 'rgba(79, 70, 229, 0.26)')
        : selected
          ? tp.borderStrong
          : tp.border;

  return {
    borderRadius: radius,
    ...(platform.os === 'macos' ? { borderCurve: 'continuous' as const } : {}),
    borderWidth: 0.75,
    borderColor: accentBorder,
    backgroundColor: selected ? tp.cardBgSelected : tp.cardBg,
    backgroundImage: selected ? tp.cardSelectedSheen : tp.cardSheen,
    ...(platform.os !== 'android'
      ? { boxShadow: selected ? tp.cardSelectedShadow : tp.cardShadow }
      : {}),
  };
}

/** Hover elevation for interactive Liquid Glass tour cards. */
export function desktopTourGlassCardHoverStyle(selected = false): ViewStyle {
  const tp = desktopTourPalette();
  return {
    backgroundColor: selected ? tp.cardBgSelected : tp.cardBgHover,
    borderColor: selected
      ? (tp.dark ? 'rgba(125, 211, 252, 0.50)' : 'rgba(2, 132, 199, 0.44)')
      : (tp.dark ? 'rgba(255, 255, 255, 0.20)' : 'rgba(15, 23, 42, 0.16)'),
    ...(reduceMotion() ? {} : { transform: [{ translateY: -2 }, { scale: 1.008 }] }),
  };
}

/** Smooth 60fps animation clock that pauses automatically when inactive, backgrounded, or reduced-motion. */
function createAnimationClock(active: () => boolean) {
  const tick = signal(0);
  let rafId: number | undefined;
  let startedAt = Date.now();
  let lastFrameAt = startedAt;
  let elapsedMs = 0;

  const stop = () => {
    if (rafId !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = undefined;
  };

  effect(() => {
    const running = active() && lifecycle() === 'active' && !reduceMotion();
    stop();
    if (!running || typeof requestAnimationFrame !== 'function') return;
    lastFrameAt = Date.now();
    const step = () => {
      const now = Date.now();
      const dt = Math.min(48, Math.max(4, now - lastFrameAt));
      lastFrameAt = now;
      elapsedMs += dt;
      tick.set(elapsedMs);
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
    return stop;
  });

  cleanup(stop);
  return {
    elapsed: () => tick(),
    reset() {
      elapsedMs = 0;
      startedAt = Date.now();
      lastFrameAt = startedAt;
      tick.set(0);
    },
    startedAt: () => startedAt,
  };
}

/** Cubic Bezier evaluation helper for photon packet animation along curves. */
function cubicPoint(
  tNorm: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
): [number, number] {
  const u = 1 - tNorm;
  const tt = tNorm * tNorm;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * tNorm;
  return [
    uuu * x0 + 3 * uu * tNorm * x1 + 3 * u * tt * x2 + ttt * x3,
    uuu * y0 + 3 * uu * tNorm * y1 + 3 * u * tt * y2 + ttt * y3,
  ];
}

// ============================================================================
// 1. DesktopTourStageCanvas — Full-Stage Aurora, Silk Ribbons & Particle Engine
// ============================================================================

export interface DesktopTourStageFx {
  gather: (rx?: number, ry?: number, emblemSize?: number) => void;
  burst: (rx?: number, ry?: number, count?: number, emerald?: boolean) => void;
  confetti: () => void;
  stepPulse: (stepRatio: number) => void;
}

interface StageParticle {
  kind: 'ambient' | 'gather' | 'burst' | 'confetti';
  x: number;
  y: number;
  px: number;
  py: number;
  tx: number;
  ty: number;
  vx: number;
  vy: number;
  r: number;
  len: number;
  rot: number;
  vrot: number;
  age: number;
  life: number;
  delay: number;
  colorIndex: number;
  emerald?: boolean;
  shape: 'dot' | 'streak' | 'ring';
}

interface Shockwave {
  x: number;
  y: number;
  radius: number;
  maxRadius: number;
  alpha: number;
  color: string;
}

export function createDesktopTourStageFx(): {
  fx: DesktopTourStageFx;
  bind: (impl: DesktopTourStageFx | null) => void;
} {
  let current: DesktopTourStageFx | null = null;
  let queued: Array<() => void> = [];
  const dispatch = (fn: (impl: DesktopTourStageFx) => void) => {
    if (current) fn(current);
    else queued.push(() => { if (current) fn(current); });
  };
  return {
    fx: {
      gather: (rx, ry, emblemSize) => dispatch(i => i.gather(rx, ry, emblemSize)),
      burst: (rx, ry, count, emerald) => dispatch(i => i.burst(rx, ry, count, emerald)),
      confetti: () => dispatch(i => i.confetti()),
      stepPulse: ratio => dispatch(i => i.stepPulse(ratio)),
    },
    bind(impl) {
      current = impl;
      if (impl && queued.length > 0) {
        const pending = queued;
        queued = [];
        for (const run of pending) run();
      }
    },
  };
}

export function DesktopTourStageCanvas(props: {
  active: () => boolean;
  showRibbons?: () => boolean;
  bindFx?: (impl: DesktopTourStageFx | null) => void;
}) {
  const clock = createAnimationClock(props.active);
  const particles: StageParticle[] = [];
  const waves: Shockwave[] = [];
  let lastSize = { width: 820, height: 680 };
  let seeded = false;
  let lastTick = 0;
  let gatherBurstTimer: ReturnType<typeof setTimeout> | undefined;

  const clearGatherTimer = () => {
    if (gatherBurstTimer !== undefined) {
      clearTimeout(gatherBurstTimer);
      gatherBurstTimer = undefined;
    }
  };
  cleanup(clearGatherTimer);

  const seedAmbient = (w: number, h: number) => {
    for (let i = particles.length - 1; i >= 0; i--) {
      if (particles[i]!.kind === 'ambient') particles.splice(i, 1);
    }
    for (let i = 0; i < 36; i++) {
      const x = Math.random() * w;
      const y = Math.random() * h;
      particles.push({
        kind: 'ambient',
        x,
        y,
        px: x,
        py: y,
        tx: x,
        ty: y,
        vx: (Math.random() - 0.5) * 0.28,
        vy: -0.14 - Math.random() * 0.26,
        r: 1.0 + Math.random() * 1.6,
        len: 4,
        rot: Math.random() * Math.PI * 2,
        vrot: 0.01,
        age: Math.random() * 200,
        life: 99999,
        delay: 0,
        colorIndex: i % 6,
        shape: 'dot',
      });
    }
    seeded = true;
  };

  const impl: DesktopTourStageFx = {
    gather(rx = 0.5, ry = 0.34, emblemSize = 112) {
      if (reduceMotion()) return;
      clearGatherTimer();
      const { width: w, height: h } = lastSize;
      const cx = w * rx;
      const cy = h * ry;
      const scale = (emblemSize * 0.8) / 100;
      const count = 98;
      for (let i = 0; i < count; i++) {
        const pt = YURI_CONTOUR_FLAT[Math.floor((i / count) * YURI_CONTOUR_FLAT.length)]!;
        const tx = cx + (pt[0] - 50) * scale;
        const ty = cy + (pt[1] - 50) * scale;
        const angle = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.45;
        const dist = Math.max(w, h) * (0.28 + Math.random() * 0.26);
        const sx = cx + Math.cos(angle) * dist;
        const sy = cy + Math.sin(angle) * dist;
        particles.push({
          kind: 'gather',
          x: sx,
          y: sy,
          px: sx,
          py: sy,
          tx,
          ty,
          vx: Math.cos(angle + 1.35) * (2.2 + Math.random() * 2.0),
          vy: Math.sin(angle + 1.35) * (2.2 + Math.random() * 2.0),
          r: 1.2 + Math.random() * 1.4,
          len: 7 + Math.random() * 6,
          rot: angle,
          vrot: 0.08,
          age: 0,
          life: 62 + Math.floor(Math.random() * 18),
          delay: Math.floor(Math.random() * 14),
          colorIndex: i % 6,
          shape: i % 3 === 0 ? 'streak' : 'dot',
        });
      }
      gatherBurstTimer = setTimeout(() => {
        if (!untracked(props.active) || reduceMotion()) return;
        impl.burst(rx, ry, 44);
      }, 860);
    },
    burst(rx = 0.5, ry = 0.38, count = 54, emerald = false) {
      if (reduceMotion()) return;
      const { width: w, height: h } = lastSize;
      const cx = w * rx;
      const cy = h * ry;
      waves.push({
        x: cx,
        y: cy,
        radius: 16,
        maxRadius: Math.min(w, h) * 0.34,
        alpha: 0.52,
        color: emerald ? '#34d399' : '#38bdf8',
      });
      for (let i = 0; i < count; i++) {
        const angle = Math.random() * Math.PI * 2;
        const speed = 2.4 + Math.random() * 5.2;
        particles.push({
          kind: 'burst',
          x: cx,
          y: cy,
          px: cx,
          py: cy,
          tx: cx,
          ty: cy,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          r: 1.4 + Math.random() * 1.5,
          len: 8 + Math.random() * 8,
          rot: angle,
          vrot: (Math.random() - 0.5) * 0.14,
          age: 0,
          life: 44 + Math.floor(Math.random() * 32),
          delay: Math.floor(Math.random() * 4),
          colorIndex: i % 6,
          emerald,
          shape: i % 4 === 0 ? 'ring' : i % 2 === 0 ? 'streak' : 'dot',
        });
      }
    },
    confetti() {
      if (reduceMotion()) return;
      const { width: w, height: h } = lastSize;
      for (const side of [0, 1]) {
        for (let i = 0; i < 58; i++) {
          const deg = 48 + Math.random() * 32;
          const rad = (deg * Math.PI) / 180;
          const speed = 8.5 + Math.random() * 7.5;
          const sx = side === 0 ? 6 : w - 6;
          const sy = h - 24;
          particles.push({
            kind: 'confetti',
            x: sx,
            y: sy,
            px: sx,
            py: sy,
            tx: sx,
            ty: sy,
            vx: (side === 0 ? 1 : -1) * Math.cos(rad) * speed,
            vy: -Math.sin(rad) * speed,
            r: 1.8 + Math.random() * 1.6,
            len: 9 + Math.random() * 8,
            rot: Math.random() * Math.PI * 2,
            vrot: (Math.random() - 0.5) * 0.24,
            age: 0,
            life: 102 + Math.floor(Math.random() * 44),
            delay: Math.floor(Math.random() * 14),
            colorIndex: i % 6,
            shape: i % 2 === 0 ? 'streak' : i % 4 === 1 ? 'ring' : 'dot',
          });
        }
      }
    },
    stepPulse(stepRatio: number) {
      if (reduceMotion()) return;
      const { width: w } = lastSize;
      waves.push({
        x: w * Math.max(0.1, Math.min(0.9, stepRatio)),
        y: 34,
        radius: 8,
        maxRadius: 210,
        alpha: 0.34,
        color: '#38bdf8',
      });
    },
  };

  props.bindFx?.(impl);
  cleanup(() => props.bindFx?.(null));

  return (
    <Canvas
      accessible={false}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        pointerEvents: 'none',
      }}
      draw={(cx, { width: w, height: h }) => {
        if (w <= 0 || h <= 0) return;
        const elapsed = clock.elapsed();
        const tp = desktopTourPalette();
        const dark = tp.dark;
        const reduced = reduceMotion();

        if (!seeded || Math.abs(lastSize.width - w) > 80 || Math.abs(lastSize.height - h) > 80) {
          lastSize = { width: w, height: h };
          seedAmbient(w, h);
        } else {
          lastSize = { width: w, height: h };
        }

        const dtScale = reduced ? 0 : Math.min(2.2, Math.max(0.25, (elapsed - lastTick) / 16.67 || 1));
        lastTick = elapsed;
        const sec = elapsed / 1000;

        cx.clearRect(0, 0, w, h);

        // 1. Drifting Liquid Glass Aurora Orbs (breathe smoothly behind glass cards)
        const orb1x = w * (0.26 + Math.sin(sec * 0.34) * 0.08);
        const orb1y = h * (0.14 + Math.cos(sec * 0.27) * 0.06);
        const orb1r = Math.max(w, h) * 0.44;
        const g1 = cx.createRadialGradient(orb1x, orb1y, 0, orb1x, orb1y, orb1r);
        g1.addColorStop(0, dark ? 'rgba(56, 189, 248, 0.19)' : 'rgba(14, 165, 233, 0.14)');
        g1.addColorStop(0.5, dark ? 'rgba(129, 140, 248, 0.08)' : 'rgba(99, 102, 241, 0.06)');
        g1.addColorStop(1, 'rgba(56, 189, 248, 0)');
        cx.fillStyle = g1;
        cx.fillRect(0, 0, w, h);

        const orb2x = w * (0.76 + Math.cos(sec * 0.29) * 0.09);
        const orb2y = h * (0.78 + Math.sin(sec * 0.23) * 0.07);
        const orb2r = Math.max(w, h) * 0.42;
        const g2 = cx.createRadialGradient(orb2x, orb2y, 0, orb2x, orb2y, orb2r);
        g2.addColorStop(0, dark ? 'rgba(192, 132, 252, 0.16)' : 'rgba(168, 85, 247, 0.11)');
        g2.addColorStop(0.52, dark ? 'rgba(244, 114, 182, 0.06)' : 'rgba(236, 72, 153, 0.05)');
        g2.addColorStop(1, 'rgba(192, 132, 252, 0)');
        cx.fillStyle = g2;
        cx.fillRect(0, 0, w, h);

        // 2. Flowing Optical Fiber Silk Ribbons
        if (props.showRibbons?.() !== false) {
          const swayA = Math.sin(sec * 0.55) * 26;
          const swayB = Math.cos(sec * 0.44) * 24;
          const ribGradA = cx.createLinearGradient(0, 0, w, 0);
          ribGradA.addColorStop(0, 'rgba(56, 189, 248, 0)');
          ribGradA.addColorStop(0.28, dark ? 'rgba(56, 189, 248, 0.34)' : 'rgba(2, 132, 199, 0.22)');
          ribGradA.addColorStop(0.68, dark ? 'rgba(129, 140, 248, 0.30)' : 'rgba(79, 70, 229, 0.20)');
          ribGradA.addColorStop(1, 'rgba(192, 132, 252, 0)');

          cx.save();
          cx.beginPath();
          cx.moveTo(-20, h * 0.26 + swayA * 0.4);
          cx.bezierCurveTo(
            w * 0.28,
            h * 0.11 - swayA,
            w * 0.66,
            h * 0.42 + swayA,
            w + 20,
            h * 0.22 - swayA * 0.4,
          );
          cx.strokeStyle = ribGradA;
          cx.lineWidth = 1.5;
          cx.stroke();

          // Soft halo ribbon shadow
          cx.lineWidth = 7;
          cx.globalAlpha = dark ? 0.16 : 0.10;
          cx.stroke();
          cx.restore();

          // Fiber bead gliding along ribbon A
          if (!reduced) {
            const pNorm = (sec * 0.14) % 1;
            const [bx, by] = cubicPoint(
              pNorm,
              -20,
              h * 0.26 + swayA * 0.4,
              w * 0.28,
              h * 0.11 - swayA,
              w * 0.66,
              h * 0.42 + swayA,
              w + 20,
              h * 0.22 - swayA * 0.4,
            );
            const fade = Math.sin(pNorm * Math.PI);
            cx.save();
            cx.globalAlpha = fade * (dark ? 0.85 : 0.62);
            cx.fillStyle = tp.cyanSoft;
            cx.beginPath();
            cx.arc(bx, by, 2.6, 0, Math.PI * 2);
            cx.fill();
            cx.globalAlpha = fade * 0.25;
            cx.beginPath();
            cx.arc(bx, by, 7.5, 0, Math.PI * 2);
            cx.fill();
            cx.restore();
          }

          const ribGradB = cx.createLinearGradient(0, h, w, 0);
          ribGradB.addColorStop(0, 'rgba(129, 140, 248, 0)');
          ribGradB.addColorStop(0.45, dark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(99, 102, 241, 0.18)');
          ribGradB.addColorStop(0.75, dark ? 'rgba(34, 225, 201, 0.24)' : 'rgba(13, 148, 136, 0.18)');
          ribGradB.addColorStop(1, 'rgba(56, 189, 248, 0)');
          cx.save();
          cx.beginPath();
          cx.moveTo(-20, h * 0.78 - swayB * 0.5);
          cx.bezierCurveTo(
            w * 0.34,
            h * 0.88 + swayB,
            w * 0.68,
            h * 0.64 - swayB,
            w + 20,
            h * 0.74 + swayB * 0.5,
          );
          cx.strokeStyle = ribGradB;
          cx.lineWidth = 1.25;
          cx.stroke();
          cx.restore();
        }

        // 3. Expanding Aurora Shockwaves
        for (let i = waves.length - 1; i >= 0; i--) {
          const wave = waves[i]!;
          wave.radius += (wave.maxRadius - wave.radius) * 0.08 * dtScale;
          wave.alpha *= Math.pow(0.92, dtScale);
          if (wave.alpha < 0.015) {
            waves.splice(i, 1);
            continue;
          }
          cx.save();
          cx.beginPath();
          cx.arc(wave.x, wave.y, wave.radius, 0, Math.PI * 2);
          cx.strokeStyle = wave.color;
          cx.globalAlpha = wave.alpha * (dark ? 0.85 : 0.6);
          cx.lineWidth = 1.6;
          cx.stroke();
          cx.restore();
        }

        // 4. Particles (Ambient Stardust + Gather + Burst + Confetti)
        const colors = tp.fxColors;
        for (let i = particles.length - 1; i >= 0; i--) {
          const pt = particles[i]!;
          if (pt.delay > 0) {
            pt.delay -= dtScale;
            continue;
          }
          pt.px = pt.x;
          pt.py = pt.y;
          pt.age += dtScale;

          if (pt.kind === 'ambient') {
            pt.x += pt.vx * dtScale;
            pt.y += pt.vy * dtScale;
            if (pt.y < -12) {
              pt.y = h + 10;
              pt.x = Math.random() * w;
            }
            if (pt.x < -12) pt.x = w + 10;
            if (pt.x > w + 12) pt.x = -10;
            const twinkle = 0.24 + 0.36 * (0.5 + 0.5 * Math.sin(sec * 1.8 + pt.age * 0.07));
            cx.save();
            cx.globalAlpha = twinkle * (dark ? 0.72 : 0.45);
            cx.fillStyle = colors[pt.colorIndex % colors.length]!;
            cx.beginPath();
            cx.arc(pt.x, pt.y, pt.r, 0, Math.PI * 2);
            cx.fill();
            cx.restore();
            continue;
          }

          if (pt.age >= pt.life) {
            particles.splice(i, 1);
            continue;
          }

          const progress = pt.age / pt.life;
          let alpha = 1 - progress;

          if (pt.kind === 'gather') {
            const dx = pt.tx - pt.x;
            const dy = pt.ty - pt.y;
            pt.vx = pt.vx * Math.pow(0.87, dtScale) + dx * 0.075 * dtScale;
            pt.vy = pt.vy * Math.pow(0.87, dtScale) + dy * 0.075 * dtScale;
            pt.x += pt.vx * dtScale;
            pt.y += pt.vy * dtScale;
            alpha = progress < 0.16 ? progress / 0.16 : progress > 0.76 ? (1 - progress) / 0.24 : 1;
          } else if (pt.kind === 'burst') {
            pt.vx *= Math.pow(0.955, dtScale);
            pt.vy *= Math.pow(0.955, dtScale);
            pt.x += pt.vx * dtScale;
            pt.y += pt.vy * dtScale;
            pt.rot += pt.vrot * dtScale;
          } else if (pt.kind === 'confetti') {
            pt.vx *= Math.pow(0.985, dtScale);
            pt.vy = pt.vy * Math.pow(0.985, dtScale) + 0.23 * dtScale;
            pt.x += pt.vx * dtScale;
            pt.y += pt.vy * dtScale;
            pt.rot += pt.vrot * dtScale;
          }

          const fillColor = pt.emerald
            ? (pt.colorIndex % 2 === 0 ? tp.emerald : tp.emeraldSoft)
            : colors[pt.colorIndex % colors.length]!;

          cx.save();
          cx.globalAlpha = Math.max(0, Math.min(1, alpha)) * (dark ? 0.92 : 0.78);
          if (pt.shape === 'ring') {
            cx.strokeStyle = fillColor;
            cx.lineWidth = 1.3;
            cx.beginPath();
            cx.arc(pt.x, pt.y, pt.r * 1.8, 0, Math.PI * 2);
            cx.stroke();
          } else if (pt.shape === 'streak') {
            cx.strokeStyle = fillColor;
            cx.lineWidth = pt.r * 1.15;
            cx.lineCap = 'round';
            cx.beginPath();
            cx.moveTo(pt.x, pt.y);
            cx.lineTo(pt.x - pt.vx * 2.1, pt.y - pt.vy * 2.1);
            cx.stroke();
          } else {
            cx.fillStyle = fillColor;
            cx.beginPath();
            cx.arc(pt.x, pt.y, pt.r, 0, Math.PI * 2);
            cx.fill();
          }
          cx.restore();
        }
      }}
    />
  );
}

// ============================================================================
// 2. DesktopTourEmblem — Liquid Glass Orb, Dual 3D Orbits & Aurora Contour Trace
// ============================================================================

export function DesktopTourEmblem(props: {
  size?: number;
  orbit?: boolean;
  pulse?: boolean;
  assemble?: boolean;
  emeraldReady?: boolean;
  active?: () => boolean;
}) {
  const size = props.size ?? 108;
  const logoSize = Math.round(size * 0.72);
  const canvasW = Math.round(size * 2.12);
  const canvasH = Math.round(size * 1.68);
  const isActive = () => props.active?.() ?? true;
  const clock = createAnimationClock(isActive);

  // Guaranteed-visible spring ignition state (never gets stuck at opacity 0)
  const ignited = signal(!props.assemble || reduceMotion());
  let igniteTimer: ReturnType<typeof setTimeout> | undefined;
  if (props.assemble && !reduceMotion()) {
    igniteTimer = setTimeout(() => {
      igniteTimer = undefined;
      ignited.set(true);
    }, 820);
  }
  cleanup(() => {
    if (igniteTimer !== undefined) {
      clearTimeout(igniteTimer);
      igniteTimer = undefined;
    }
  });

  return (
    <View
      style={{
        width: canvasW,
        height: canvasH,
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
        flexShrink: 0,
      }}
    >
      {/* Orbit rings, traveling photon beads, ripples, contour trace, and emerald checkmark */}
      <Canvas
        accessible={false}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width: canvasW,
          height: canvasH,
          pointerEvents: 'none',
        }}
        draw={(cx, { width: w, height: h }) => {
          const elapsed = clock.elapsed();
          const sec = elapsed / 1000;
          const tp = desktopTourPalette();
          const reduced = reduceMotion();
          const midX = w / 2;
          const midY = h / 2;

          cx.clearRect(0, 0, w, h);

          // Soft luminous halo behind glass lens
          const haloR = size * 0.82;
          const halo = cx.createRadialGradient(midX, midY, size * 0.14, midX, midY, haloR);
          if (props.emeraldReady) {
            halo.addColorStop(0, tp.dark ? 'rgba(52, 211, 153, 0.32)' : 'rgba(16, 185, 129, 0.22)');
            halo.addColorStop(0.55, tp.dark ? 'rgba(56, 189, 248, 0.10)' : 'rgba(14, 165, 233, 0.08)');
            halo.addColorStop(1, 'rgba(52, 211, 153, 0)');
          } else {
            halo.addColorStop(0, tp.dark ? 'rgba(56, 189, 248, 0.26)' : 'rgba(14, 165, 233, 0.16)');
            halo.addColorStop(0.48, tp.dark ? 'rgba(129, 140, 248, 0.12)' : 'rgba(99, 102, 241, 0.08)');
            halo.addColorStop(1, 'rgba(56, 189, 248, 0)');
          }
          cx.fillStyle = halo;
          cx.fillRect(0, 0, w, h);

          // Orbit reveal alpha (ramps in right as contour completes during assemble)
          const orbitReveal = props.assemble && !reduced
            ? Math.max(0, Math.min(1, (elapsed - 720) / 520))
            : 1;

          // Dual tilted 3D elliptical orbits + dashed inner track + traveling optical beads
          if (props.orbit && orbitReveal > 0.01) {
            const rx = size * 0.88;
            const ry = size * 0.42;

            // Inner dashed tracking circle
            cx.save();
            cx.translate(midX, midY);
            cx.rotate(-sec * 0.18);
            cx.globalAlpha = orbitReveal * (tp.dark ? 0.16 : 0.18);
            cx.setLineDash([3, 6]);
            cx.strokeStyle = tp.dark ? '#FFFFFF' : tp.indigo;
            cx.lineWidth = 1;
            cx.beginPath();
            cx.arc(0, 0, size * 0.68, 0, Math.PI * 2);
            cx.stroke();
            cx.restore();

            // Orbit 1
            const tilt1 = -0.32 + sec * 0.34;
            cx.save();
            cx.translate(midX, midY);
            cx.rotate(tilt1);
            cx.globalAlpha = orbitReveal;
            const grad1 = cx.createLinearGradient(-rx, -ry, rx, ry);
            grad1.addColorStop(0, tp.cyan);
            grad1.addColorStop(0.5, tp.dark ? 'rgba(129, 140, 248, 0.22)' : 'rgba(99, 102, 241, 0.20)');
            grad1.addColorStop(1, tp.pink);
            cx.strokeStyle = grad1;
            cx.lineWidth = 1.3;
            cx.beginPath();
            cx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
            cx.stroke();

            if (!reduced) {
              // Traveling photon bead 1 + fading tail
              for (let k = 5; k >= 0; k--) {
                const a = sec * 1.45 - k * 0.09;
                const px = Math.cos(a) * rx;
                const py = Math.sin(a) * ry;
                cx.fillStyle = tp.cyanSoft;
                cx.globalAlpha = orbitReveal * (k === 0 ? 0.96 : (0.36 * (6 - k)) / 6);
                cx.beginPath();
                cx.arc(px, py, k === 0 ? 3.2 : 2.1, 0, Math.PI * 2);
                cx.fill();
              }
            }
            cx.restore();

            // Orbit 2 (counter-rotating tilted ring)
            const tilt2 = 0.86 - sec * 0.25;
            cx.save();
            cx.translate(midX, midY);
            cx.rotate(tilt2);
            cx.globalAlpha = orbitReveal * 0.85;
            const grad2 = cx.createLinearGradient(rx, -ry, -rx, ry);
            grad2.addColorStop(0, tp.violet);
            grad2.addColorStop(0.5, tp.dark ? 'rgba(56, 189, 248, 0.16)' : 'rgba(14, 165, 233, 0.16)');
            grad2.addColorStop(1, tp.aqua);
            cx.strokeStyle = grad2;
            cx.lineWidth = 1.1;
            cx.beginPath();
            cx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
            cx.stroke();

            if (!reduced) {
              const a2 = -sec * 1.1 + 1.8;
              const px2 = Math.cos(a2) * rx;
              const py2 = Math.sin(a2) * ry;
              cx.fillStyle = tp.violet;
              cx.globalAlpha = orbitReveal * 0.88;
              cx.beginPath();
              cx.arc(px2, py2, 2.5, 0, Math.PI * 2);
              cx.fill();
            }
            cx.restore();
          }

          // Expanding pulse ripples (Assemble ignition / Awake / OpenCode Ready)
          if ((props.pulse || props.assemble || props.emeraldReady) && !reduced) {
            const rippleStart = props.assemble ? 820 : 80;
            const period = props.emeraldReady ? 1400 : 2100;
            for (const offset of [0, 420]) {
              const local = elapsed - rippleStart - offset;
              if (local < 0) continue;
              const tNorm = props.assemble && !props.pulse && !props.emeraldReady
                ? Math.min(1, local / 1450)
                : (local % period) / period;
              if (props.assemble && !props.pulse && !props.emeraldReady && local > 1450) continue;
              const ease = 1 - Math.pow(1 - tNorm, 3);
              const rad = size * (0.44 + ease * 0.72);
              const alpha = (1 - tNorm) * 0.58;
              cx.save();
              cx.beginPath();
              cx.arc(midX, midY, rad, 0, Math.PI * 2);
              cx.strokeStyle = props.emeraldReady
                ? tp.emerald
                : offset === 0
                  ? tp.cyanSoft
                  : tp.violet;
              cx.globalAlpha = alpha;
              cx.lineWidth = 1.6;
              cx.stroke();
              cx.restore();
            }
          }

          // Welcome Aurora Luminous Contour Trace along actual Yuri B path (240ms..1360ms)
          if (props.assemble && !reduced && elapsed >= 220 && elapsed <= 1480) {
            const drawProgress = Math.max(0, Math.min(1, (elapsed - 240) / 760));
            const fadeOut = elapsed > 960 ? Math.max(0, 1 - (elapsed - 960) / 460) : 1;
            const s = logoSize / 100;
            const ox = midX - logoSize / 2;
            const oy = midY - logoSize / 2;
            const traceGrad = cx.createLinearGradient(ox, oy, ox + logoSize, oy + logoSize);
            traceGrad.addColorStop(0, tp.aqua);
            traceGrad.addColorStop(0.45, tp.cyan);
            traceGrad.addColorStop(0.78, tp.indigo);
            traceGrad.addColorStop(1, tp.violet);

            cx.save();
            cx.strokeStyle = traceGrad;
            cx.lineCap = 'round';
            cx.lineJoin = 'round';
            cx.globalAlpha = fadeOut * 0.96;

            for (const sub of YURI_CONTOUR_SUBPATHS) {
              const limit = Math.max(2, Math.floor(sub.length * drawProgress));
              cx.beginPath();
              cx.moveTo(ox + sub[0]![0] * s, oy + sub[0]![1] * s);
              for (let k = 1; k < limit; k++) {
                cx.lineTo(ox + sub[k]![0] * s, oy + sub[k]![1] * s);
              }
              cx.lineWidth = 2.1;
              cx.stroke();
              // Soft bloom
              cx.globalAlpha = fadeOut * 0.28;
              cx.lineWidth = 6.5;
              cx.stroke();
              cx.globalAlpha = fadeOut * 0.96;

              // Bright moving pen tip spark
              if (drawProgress < 0.99 && limit < sub.length) {
                const tip = sub[limit - 1]!;
                cx.fillStyle = '#FFFFFF';
                cx.beginPath();
                cx.arc(ox + tip[0] * s, oy + tip[1] * s, 2.8, 0, Math.PI * 2);
                cx.fill();
              }
            }
            cx.restore();
          }
        }}
      />

      {/* Frosted Liquid Glass Lens Core holding YuriMark (always intact after ignition) */}
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          borderWidth: 0.75,
          borderColor: props.emeraldReady
            ? (desktopTourPalette().dark ? 'rgba(52, 211, 153, 0.45)' : 'rgba(5, 150, 105, 0.34)')
            : (desktopTourPalette().dark ? 'rgba(186, 230, 253, 0.28)' : 'rgba(255, 255, 255, 0.85)'),
          backgroundColor: desktopTourPalette().dark
            ? 'rgba(18, 24, 38, 0.52)'
            : 'rgba(255, 255, 255, 0.72)',
          backgroundImage: desktopTourPalette().dark
            ? 'linear-gradient(145deg, rgba(255, 255, 255, 0.16) 0%, rgba(56, 189, 248, 0.08) 46%, rgba(15, 23, 42, 0.28) 100%)'
            : 'linear-gradient(145deg, rgba(255, 255, 255, 0.96) 0%, rgba(224, 242, 254, 0.56) 55%, rgba(238, 242, 255, 0.70) 100%)',
          ...(platform.os !== 'android'
            ? {
                boxShadow: desktopTourPalette().dark
                  ? '0 16px 42px rgba(0, 0, 0, 0.42), 0 0 32px rgba(56, 189, 248, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.30)'
                  : '0 14px 36px rgba(14, 165, 233, 0.16), 0 2px 8px rgba(15, 23, 42, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.98)',
              }
            : {}),
          alignItems: 'center',
          justifyContent: 'center',
          position: 'relative',
          opacity: ignited() ? 1 : 0.45,
          transform: [{ scale: ignited() ? 1 : 0.90 }],
          ...(reduceMotion()
            ? {}
            : {
                transitionProperty: 'opacity, transform',
                transitionTimingFunction: 'spring(290, 21)',
              }),
        }}
      >
        <View
          testID="desktop-tour-emblem-logo"
          style={{
            opacity: ignited() ? 1 : 0,
            transform: [{ scale: ignited() ? 1 : 0.72 }],
            ...(reduceMotion()
              ? {}
              : {
                  transitionProperty: 'opacity, transform',
                  transitionTimingFunction: 'spring(280, 20)',
                }),
          }}
        >
          <YuriMark pixelSize={logoSize} decorative />
        </View>
        <If when={props.emeraldReady === true}>
          <View
            style={{
              position: 'absolute',
              right: 2,
              bottom: 2,
              width: 28,
              height: 28,
              borderRadius: 14,
              backgroundColor: desktopTourPalette().emerald,
              borderWidth: 2,
              borderColor: desktopTourPalette().dark ? '#0B101C' : '#FFFFFF',
              alignItems: 'center',
              justifyContent: 'center',
              boxShadow: '0 4px 14px rgba(16, 185, 129, 0.45)',
            }}
          >
            <Icon name="check" size={14} color="#FFFFFF" />
          </View>
        </If>
      </View>
    </View>
  );
}

// ============================================================================
// 3. DesktopTourRise — Staggered Spring Entrance Wrapper
// ============================================================================

export function DesktopTourRise(props: {
  delay?: number;
  distance?: number;
  style?: ViewStyle;
  children: JSX.Element | JSX.Element[];
}) {
  const dist = props.distance ?? 14;
  const shown = signal(reduceMotion());
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (!reduceMotion()) {
    const wait = Math.max(16, props.delay ?? 0);
    timer = setTimeout(() => {
      timer = undefined;
      shown.set(true);
    }, wait);
  }
  cleanup(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  });

  return (
    <View
      style={{
        ...props.style,
        opacity: shown() ? 1 : 0,
        transform: shown()
          ? [{ translateY: 0 }, { scale: 1 }]
          : [{ translateY: dist }, { scale: 0.985 }],
        ...(reduceMotion()
          ? {}
          : {
              transitionProperty: 'opacity, transform',
              transitionTimingFunction: 'spring(310, 26)',
            }),
      }}
    >
      {props.children}
    </View>
  );
}

// ============================================================================
// 4. DesktopTourMagpieConstellation — Live Model Constellation Hub
// ============================================================================

const CONSTELLATION_SATELLITES = [
  { id: 'claude', x: 36, y: 26, color: '#D97757', icon: claudeIcon, tintDark: false },
  { id: 'gpt', x: 22, y: 66, color: '#38BDF8', icon: gptIcon, tintDark: true },
  { id: 'deepseek', x: 42, y: 106, color: '#4D6BFE', icon: deepseekIcon, tintDark: false },
  { id: 'gemini', x: 192, y: 26, color: '#818CF8', icon: geminiIcon, tintDark: false },
  { id: 'qwen', x: 206, y: 66, color: '#8B5CF6', icon: qwenIcon, tintDark: false },
  { id: 'kimi', x: 186, y: 106, color: '#22D3EE', icon: kimiIcon, tintDark: true },
] as const;

export function DesktopTourMagpieConstellation(props: {
  active: () => boolean;
  running?: () => boolean;
}) {
  const clock = createAnimationClock(() => props.running?.() ?? true);
  const W = 228;
  const H = 132;
  const cxCenter = W / 2;
  const cyCenter = H / 2;

  return (
    <View
      style={{
        width: W,
        height: H,
        position: 'relative',
        flexShrink: 0,
        opacity: props.active() ? 1 : 0.62,
        ...desktopSpringTransition(340, 26),
      }}
    >
      <Canvas
        accessible={false}
        style={{ position: 'absolute', top: 0, left: 0, width: W, height: H, pointerEvents: 'none' }}
        draw={(cx) => {
          const sec = clock.elapsed() / 1000;
          const tp = desktopTourPalette();
          const isOn = props.active();
          const reduced = reduceMotion();

          cx.clearRect(0, 0, W, H);

          // Concentric glass orbital rings
          cx.save();
          cx.strokeStyle = tp.dark ? 'rgba(125, 211, 252, 0.16)' : 'rgba(2, 132, 199, 0.16)';
          cx.lineWidth = 1;
          cx.beginPath();
          cx.arc(cxCenter, cyCenter, 42, 0, Math.PI * 2);
          cx.stroke();
          cx.strokeStyle = tp.dark ? 'rgba(129, 140, 248, 0.14)' : 'rgba(79, 70, 229, 0.12)';
          cx.setLineDash([3, 5]);
          cx.beginPath();
          cx.arc(cxCenter, cyCenter, 62, 0, Math.PI * 2);
          cx.stroke();
          cx.restore();

          // Luminous fibers & traveling pulses between Magpie core and each satellite
          CONSTELLATION_SATELLITES.forEach((sat, idx) => {
            const ctrlX = (sat.x + cxCenter) / 2;
            const ctrlY = idx % 2 === 0 ? sat.y : cyCenter;

            cx.save();
            const g = cx.createLinearGradient(sat.x, sat.y, cxCenter, cyCenter);
            g.addColorStop(0, sat.color);
            g.addColorStop(1, tp.cyan);
            cx.strokeStyle = g;
            cx.globalAlpha = isOn ? 0.65 : 0.28;
            cx.lineWidth = isOn ? 1.35 : 1;
            cx.beginPath();
            cx.moveTo(sat.x, sat.y);
            cx.quadraticCurveTo(ctrlX, ctrlY, cxCenter, cyCenter);
            cx.stroke();

            if (isOn && !reduced) {
              const tNorm = ((sec * 0.58 + idx * 0.17) % 1);
              const u = 1 - tNorm;
              const px = u * u * sat.x + 2 * u * tNorm * ctrlX + tNorm * tNorm * cxCenter;
              const py = u * u * sat.y + 2 * u * tNorm * ctrlY + tNorm * tNorm * cyCenter;
              cx.fillStyle = sat.color;
              cx.globalAlpha = 0.95;
              cx.beginPath();
              cx.arc(px, py, 2.4, 0, Math.PI * 2);
              cx.fill();
              cx.globalAlpha = 0.28;
              cx.beginPath();
              cx.arc(px, py, 5.5, 0, Math.PI * 2);
              cx.fill();
            }
            cx.restore();
          });

          // Breathing halo behind center Magpie core
          const pulse = reduced ? 1 : 0.92 + 0.14 * Math.sin(sec * 2.4);
          const halo = cx.createRadialGradient(cxCenter, cyCenter, 4, cxCenter, cyCenter, 34 * pulse);
          halo.addColorStop(0, tp.dark ? 'rgba(56, 189, 248, 0.38)' : 'rgba(14, 165, 233, 0.24)');
          halo.addColorStop(1, 'rgba(56, 189, 248, 0)');
          cx.fillStyle = halo;
          cx.beginPath();
          cx.arc(cxCenter, cyCenter, 34 * pulse, 0, Math.PI * 2);
          cx.fill();
        }}
      />

      {/* Central Magpie Core Glass Tile */}
      <View
        style={{
          position: 'absolute',
          left: cxCenter - 21,
          top: cyCenter - 21,
          width: 42,
          height: 42,
          borderRadius: 14,
          borderWidth: 1,
          borderColor: desktopTourPalette().dark ? 'rgba(125, 211, 252, 0.48)' : 'rgba(2, 132, 199, 0.36)',
          backgroundColor: desktopTourPalette().dark ? 'rgba(14, 30, 52, 0.88)' : 'rgba(240, 249, 255, 0.94)',
          boxShadow: desktopTourPalette().dark
            ? '0 0 22px rgba(56, 189, 248, 0.34), inset 0 1px 0 rgba(224, 242, 254, 0.32)'
            : '0 6px 16px rgba(2, 132, 199, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.98)',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Image
          src={magpieLogo}
          accessible={false}
          style={{
            width: 22,
            height: 22,
            objectFit: 'contain',
            tintColor: desktopTourPalette().dark ? '#E0F2FE' : '#0369A1',
          }}
        />
      </View>

      {/* Six Satellite Model Glass Micro-Badges */}
      {CONSTELLATION_SATELLITES.map(sat => {
        const tp = () => desktopTourPalette();
        return (
          <View
            style={{
              position: 'absolute',
              left: sat.x - 14,
              top: sat.y - 14,
              width: 28,
              height: 28,
              borderRadius: 9,
              borderWidth: 0.75,
              borderColor: tp().dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(15, 23, 42, 0.10)',
              backgroundColor: tp().dark ? 'rgba(13, 17, 28, 0.88)' : 'rgba(255, 255, 255, 0.92)',
              boxShadow: tp().dark
                ? '0 6px 14px rgba(0, 0, 0, 0.44)'
                : '0 4px 12px rgba(15, 23, 42, 0.08)',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Image
              src={sat.icon}
              accessible={false}
              style={{
                width: 15,
                height: 15,
                objectFit: 'contain',
                ...(sat.tintDark ? { tintColor: tp().fg } : {}),
              }}
            />
          </View>
        );
      })}
    </View>
  );
}

// ============================================================================
// 5. DesktopTourCapabilitiesTheater — Live 3-Act Fiber Optics Theater
// ============================================================================

type TheaterCardState = 'idle' | 'run' | 'done';
interface TheaterFrame {
  act: 0 | 1 | 2;
  captionKey: I18nKey;
  pulse: 'a' | 'b' | 'c' | 'bc';
  cards: readonly [
    { state: TheaterCardState; taskKey: I18nKey },
    { state: TheaterCardState; taskKey: I18nKey },
    { state: TheaterCardState; taskKey: I18nKey },
  ];
}

const THEATER_ACTS: ReadonlyArray<{ act: 0 | 1 | 2; labelKey: I18nKey; startIdx: number }> = [
  { act: 0, labelKey: 'tour.theaterActMessages', startIdx: 0 },
  { act: 1, labelKey: 'tour.theaterActBrowser', startIdx: 2 },
  { act: 2, labelKey: 'tour.theaterActVoice', startIdx: 3 },
];

const THEATER_FRAMES: readonly TheaterFrame[] = [
  {
    act: 0,
    captionKey: 'tour.theaterCaption0',
    pulse: 'b',
    cards: [
      { state: 'done', taskKey: 'tour.connectNodeChannelsSub' },
      { state: 'run', taskKey: 'tour.profileDesc' },
      { state: 'idle', taskKey: 'tour.egoLiteDesc' },
    ],
  },
  {
    act: 0,
    captionKey: 'tour.theaterCaption1',
    pulse: 'a',
    cards: [
      { state: 'done', taskKey: 'tour.cueDesc' },
      { state: 'done', taskKey: 'tour.eficyDesc' },
      { state: 'idle', taskKey: 'tour.egoLiteDesc' },
    ],
  },
  {
    act: 1,
    captionKey: 'tour.theaterCaption2',
    pulse: 'c',
    cards: [
      { state: 'done', taskKey: 'tour.connectNodeChannels' },
      { state: 'run', taskKey: 'tour.connectNodeLocal' },
      { state: 'run', taskKey: 'tour.egoLiteDesc' },
    ],
  },
  {
    act: 2,
    captionKey: 'tour.theaterCaption3',
    pulse: 'bc',
    cards: [
      { state: 'done', taskKey: 'tour.voiceCardTitle' },
      { state: 'done', taskKey: 'tour.connectNodeLocal' },
      { state: 'run', taskKey: 'tour.voiceCardDesc' },
    ],
  },
];

const THEATER_CARD_SLOTS: ReadonlyArray<{ icon: TourIconName; titleKey: I18nKey }> = [
  { icon: 'chat-4', titleKey: 'tour.theaterActMessages' },
  { icon: 'folder', titleKey: 'tour.connectNodeLocal' },
  { icon: 'compass-3', titleKey: 'tour.theaterActBrowser' },
];

export function DesktopTourCapabilitiesTheater(props: { active: () => boolean }) {
  const frameIdx = signal(0);
  const userPaused = signal(false);
  const shouldTick = () => props.active() && !userPaused() && !reduceMotion() && lifecycle() === 'active';
  const clock = createAnimationClock(shouldTick);

  effect(() => {
    if (!shouldTick()) return;
    const timer = setInterval(() => {
      frameIdx.set((untracked(frameIdx) + 1) % THEATER_FRAMES.length);
    }, 2600);
    return () => clearInterval(timer);
  });

  const frame = () => THEATER_FRAMES[frameIdx() % THEATER_FRAMES.length]!;
  const tp = () => desktopTourPalette();

  return (
    <View
      testID="desktop-tour-capabilities-theater"
      style={{
        ...desktopTourGlassCardStyle({ radius: 18 }),
        padding: 14,
        gap: 8,
        overflow: 'hidden',
      }}
    >
      {/* Top Act Switcher + Live Demo Pause Control */}
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <Tabs
          orientation="horizontal"
          style={{
            flexDirection: 'row',
            backgroundColor: desktopGlassInsetFill(),
            borderRadius: 999,
            padding: 2.5,
            gap: 2,
          }}
          indicatorClass="inset-y-[2.5px]"
          indicatorStyle={{
            borderRadius: 999,
            backgroundColor: desktopGlassActiveFill(),
          }}
        >
          {THEATER_ACTS.map(item => {
            const isSelected = () => frame().act === item.act;
            return (
              <Tab
                selected={isSelected()}
                style={{
                  height: 24,
                  paddingHorizontal: 10,
                  borderRadius: 999,
                  alignItems: 'center',
                  justifyContent: 'center',
                  backgroundColor: 'transparent',
                  ...desktopSpringTransition(),
                }}
                onPress={() => frameIdx.set(item.startIdx)}
              >
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: isSelected() ? '600' : '500',
                    color: isSelected() ? tp().fg : tp().fgMuted,
                  }}
                >
                  {t(item.labelKey)}
                </Text>
              </Tab>
            );
          })}
        </Tabs>

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: userPaused() ? tp().fgSubtle : tp().cyan,
            }}
          />
          <Text style={{ fontSize: 11, color: tp().fgSubtle }}>{t('tour.theaterDemo')}</Text>
          <Button
            testID="desktop-tour-theater-pause"
            accessibilityLabel={t(userPaused() ? 'chat.goal.action.resume' : 'chat.goal.action.pause')}
            style={{
              width: 24,
              height: 24,
              borderRadius: 12,
              backgroundColor: desktopGlassInsetFill(),
              alignItems: 'center',
              justifyContent: 'center',
              ...desktopSpringTransition(440, 26),
            }}
            hoverStyle={desktopIconSpringHoverStyle(desktopGlassActiveFill(), 1.08)}
            activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
            onPress={() => userPaused.set(!userPaused())}
          >
            <Icon name={userPaused() ? 'play' : 'pause'} size={11} color={tp().fgMuted} />
          </Button>
        </View>
      </View>

      {/* Yuri Hub Caption Capsule */}
      <View
        style={{
          alignSelf: 'center',
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: 6,
          borderRadius: 999,
          borderWidth: 0.75,
          borderColor: tp().dark ? 'rgba(125, 211, 252, 0.24)' : 'rgba(2, 132, 199, 0.20)',
          backgroundColor: tp().dark ? 'rgba(56, 189, 248, 0.09)' : 'rgba(224, 242, 254, 0.65)',
        }}
      >
        <YuriMark pixelSize={15} decorative />
        <Text style={{ fontSize: 12, fontWeight: '500', color: tp().fg }}>
          {t(frame().captionKey)}
        </Text>
      </View>

      {/* Animated 3-Way Optical Fiber Conduits */}
      <Canvas
        accessible={false}
        style={{ width: '100%', height: 34, pointerEvents: 'none' }}
        draw={(cx, { width: w, height: h }) => {
          if (w <= 0 || h <= 0) return;
          const sec = clock.elapsed() / 1000;
          const cur = frame();
          const p = tp();
          const mid = w / 2;
          const leftEnd = w * 0.165;
          const rightEnd = w * 0.835;
          const hotA = cur.pulse === 'a';
          const hotB = cur.pulse === 'b' || cur.pulse === 'bc';
          const hotC = cur.pulse === 'c' || cur.pulse === 'bc';

          cx.clearRect(0, 0, w, h);

          const drawWire = (
            x0: number,
            y0: number,
            x1: number,
            y1: number,
            x2: number,
            y2: number,
            x3: number,
            y3: number,
            hot: boolean,
            color: string,
            speed: number,
          ) => {
            cx.save();
            cx.beginPath();
            cx.moveTo(x0, y0);
            cx.bezierCurveTo(x1, y1, x2, y2, x3, y3);
            if (hot) {
              const g = cx.createLinearGradient(mid, 0, x3, h);
              g.addColorStop(0, p.cyan);
              g.addColorStop(0.6, p.indigo);
              g.addColorStop(1, color);
              cx.strokeStyle = g;
              cx.lineWidth = 2;
              cx.stroke();
              cx.globalAlpha = 0.22;
              cx.lineWidth = 6;
              cx.stroke();
            } else {
              cx.strokeStyle = p.dark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(15, 23, 42, 0.12)';
              cx.lineWidth = 1.1;
              cx.stroke();
            }
            cx.restore();

            if (hot && shouldTick()) {
              const tNorm = (sec * speed) % 1;
              const [px, py] = cubicPoint(tNorm, x0, y0, x1, y1, x2, y2, x3, y3);
              cx.save();
              cx.fillStyle = color;
              cx.beginPath();
              cx.arc(px, py, 3.1, 0, Math.PI * 2);
              cx.fill();
              cx.globalAlpha = 0.32;
              cx.beginPath();
              cx.arc(px, py, 7, 0, Math.PI * 2);
              cx.fill();
              cx.restore();
            }
          };

          drawWire(mid - 14, 2, mid - 46, h * 0.56, leftEnd + 36, h * 0.44, leftEnd, h - 2, hotA, p.cyan, 1.05);
          drawWire(mid, 2, mid, h * 0.45, mid, h * 0.65, mid, h - 2, hotB, p.cyanSoft, 1.18);
          drawWire(mid + 14, 2, mid + 46, h * 0.56, rightEnd - 36, h * 0.44, rightEnd, h - 2, hotC, p.violet, 1.02);
        }}
      />

      {/* 3 Live Status Mini-Cards with Running Scan Beam */}
      <View style={{ flexDirection: 'row', gap: 10 }}>
        {[0, 1, 2].map(idx => {
          const card = () => frame().cards[idx]!;
          const slot = THEATER_CARD_SLOTS[idx]!;
          const iconName = (): TourIconName => (idx === 2 && frame().act === 2 ? 'mic' : slot.icon);
          const titleKey = (): I18nKey =>
            idx === 2 && frame().act === 2 ? 'tour.theaterActVoice' : slot.titleKey;
          const isRun = () => card().state === 'run';
          const isDone = () => card().state === 'done';
          const statusLabel = () =>
            isRun()
              ? t('sessions.scheduledTasks.dialog.status.running')
              : isDone()
                ? t('gitView.common.done')
                : t('sessions.scheduledTasks.dialog.status.idle');

          return (
            <View
              style={{
                flex: 1,
                minWidth: 0,
                borderRadius: 12,
                paddingHorizontal: 10,
                paddingVertical: 9,
                gap: 5,
                position: 'relative',
                overflow: 'hidden',
                borderWidth: 0.75,
                borderColor: isRun()
                  ? (tp().dark ? 'rgba(56, 189, 248, 0.40)' : 'rgba(2, 132, 199, 0.34)')
                  : isDone()
                    ? (tp().dark ? 'rgba(52, 211, 153, 0.28)' : 'rgba(5, 150, 105, 0.22)')
                    : tp().border,
                backgroundColor: isRun()
                  ? (tp().dark ? 'rgba(56, 189, 248, 0.10)' : 'rgba(224, 242, 254, 0.62)')
                  : isDone()
                    ? (tp().dark ? 'rgba(52, 211, 153, 0.07)' : 'rgba(236, 253, 245, 0.66)')
                    : desktopGlassInsetFill(),
                ...(reduceMotion() ? {} : { transform: [{ translateY: isRun() ? -1.5 : 0 }] }),
                ...desktopSpringTransition(360, 26),
              }}
            >
              {/* Animated horizontal scan beam inside Running cards */}
              <If when={isRun() && shouldTick()}>
                <Canvas
                  accessible={false}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    right: 0,
                    bottom: 0,
                    pointerEvents: 'none',
                  }}
                  draw={(cx, { width: w, height: h }) => {
                    if (w <= 0 || h <= 0) return;
                    const sec = clock.elapsed() / 1000;
                    const xPos = ((sec * 0.72) % 1.4 - 0.2) * w;
                    cx.clearRect(0, 0, w, h);
                    const beam = cx.createLinearGradient(xPos - 36, 0, xPos + 36, 0);
                    beam.addColorStop(0, 'rgba(56, 189, 248, 0)');
                    beam.addColorStop(0.5, tp().dark ? 'rgba(125, 211, 252, 0.18)' : 'rgba(14, 165, 233, 0.14)');
                    beam.addColorStop(1, 'rgba(56, 189, 248, 0)');
                    cx.fillStyle = beam;
                    cx.fillRect(0, 0, w, h);
                  }}
                />
              </If>

              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, minWidth: 0, flex: 1 }}>
                  <Icon
                    name={iconName()}
                    size={13}
                    color={isRun() ? tp().cyan : isDone() ? tp().emerald : tp().fgMuted}
                  />
                  <Text
                    style={{
                      fontSize: 11.5,
                      fontWeight: '600',
                      color: tp().fg,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {t(titleKey())}
                  </Text>
                </View>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3, flexShrink: 0 }}>
                  <If when={isRun()}>
                    <DesktopSpinner size={10} color={tp().cyan} />
                  </If>
                  <If when={isDone()}>
                    <Icon name="check" size={10} color={tp().emerald} />
                  </If>
                  <Text
                    style={{
                      fontSize: 10,
                      fontWeight: '500',
                      color: isRun() ? tp().cyan : isDone() ? tp().emerald : tp().fgSubtle,
                    }}
                  >
                    {statusLabel()}
                  </Text>
                </View>
              </View>
              <Text
                style={{
                  fontSize: 11,
                  lineHeight: 15,
                  color: tp().fgMuted,
                  numberOfLines: 2,
                  textOverflow: 'ellipsis',
                }}
              >
                {t(card().taskKey)}
              </Text>
            </View>
          );
        })}
      </View>
    </View>
  );
}

// ============================================================================
// 6. DesktopTourConnectTopology — Multi-Device E2EE Fiber Optics Topology
// ============================================================================

type TopologyNodeId = 'phone' | 'channels' | 'local' | 'ssh';
const TOPOLOGY_ROUTES: ReadonlyArray<readonly [TopologyNodeId, TopologyNodeId]> = [
  ['phone', 'local'],
  ['local', 'ssh'],
  ['channels', 'local'],
];

export function DesktopTourConnectTopology(props: {
  active: () => boolean;
  pairedDevice: () => string | null;
  onOpenPairing: () => void;
}) {
  const routeIdx = signal(0);
  const hoveredRoute = signal<number | null>(null);
  const shouldTick = () => props.active() && !reduceMotion() && lifecycle() === 'active';
  const clock = createAnimationClock(shouldTick);

  effect(() => {
    if (!shouldTick() || hoveredRoute() !== null) return;
    const timer = setInterval(() => {
      routeIdx.set((untracked(routeIdx) + 1) % TOPOLOGY_ROUTES.length);
    }, 3200);
    return () => clearInterval(timer);
  });

  const activeRouteIndex = () => hoveredRoute() ?? routeIdx();
  const activeRoute = () => TOPOLOGY_ROUTES[activeRouteIndex()]!;
  const isNodeLit = (node: TopologyNodeId) => {
    const [a, b] = activeRoute();
    return a === node || b === node;
  };
  const tp = () => desktopTourPalette();

  return (
    <View
      testID="desktop-tour-connect-topology"
      style={{
        ...desktopTourGlassCardStyle({ radius: 20 }),
        height: 224,
        position: 'relative',
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 18,
        overflow: 'hidden',
      }}
    >
      {/* Animated Waveguide Fiber Paths + Bidirectional Encrypted Light Packets + Core Rings */}
      <Canvas
        accessible={false}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          pointerEvents: 'none',
        }}
        draw={(cx, { width: w, height: h }) => {
          if (w <= 0 || h <= 0) return;
          const sec = clock.elapsed() / 1000;
          const p = tp();
          const midX = w / 2;
          const midY = h / 2;
          const leftPortX = 196;
          const rightPortX = w - 196;
          const topY = h * 0.30;
          const botY = h * 0.70;

          const ports: Record<TopologyNodeId, { x: number; y: number; side: 'left' | 'right' }> = {
            phone: { x: leftPortX, y: topY, side: 'left' },
            channels: { x: leftPortX, y: botY, side: 'left' },
            local: { x: rightPortX, y: topY, side: 'right' },
            ssh: { x: rightPortX, y: botY, side: 'right' },
          };

          const drawBranch = (node: TopologyNodeId, lit: boolean) => {
            const pt = ports[node];
            const c1x = pt.side === 'left' ? pt.x + 42 : pt.x - 42;
            const c2x = pt.side === 'left' ? midX - 54 : midX + 54;
            cx.save();
            cx.beginPath();
            cx.moveTo(pt.x, pt.y);
            cx.bezierCurveTo(c1x, pt.y, c2x, midY, midX, midY);
            if (lit) {
              const g = cx.createLinearGradient(pt.x, pt.y, midX, midY);
              g.addColorStop(0, p.cyan);
              g.addColorStop(0.55, p.indigo);
              g.addColorStop(1, p.emerald);
              cx.strokeStyle = g;
              cx.lineWidth = 2;
              cx.stroke();
              cx.globalAlpha = 0.22;
              cx.lineWidth = 7.5;
              cx.stroke();
            } else {
              cx.strokeStyle = p.dark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(15, 23, 42, 0.10)';
              cx.lineWidth = 1.2;
              cx.stroke();
            }
            cx.restore();

            // Endpoint port anchor
            cx.save();
            if (lit) {
              cx.strokeStyle = p.cyan;
              cx.globalAlpha = 0.42;
              cx.lineWidth = 1.2;
              cx.beginPath();
              cx.arc(pt.x, pt.y, 6.5, 0, Math.PI * 2);
              cx.stroke();
            }
            cx.globalAlpha = 1;
            cx.fillStyle = lit ? p.cyanSoft : (p.dark ? '#232A3E' : '#CBD5E1');
            cx.beginPath();
            cx.arc(pt.x, pt.y, lit ? 3.5 : 2.5, 0, Math.PI * 2);
            cx.fill();
            cx.restore();
          };

          cx.clearRect(0, 0, w, h);

          const [fromId, toId] = activeRoute();
          (['phone', 'channels', 'local', 'ssh'] as const).forEach(id => {
            drawBranch(id, id === fromId || id === toId);
          });

          // Bidirectional encrypted packets flowing from -> E2EE core -> to and back
          if (shouldTick()) {
            const evalRoute = (a: TopologyNodeId, b: TopologyNodeId, progress: number): [number, number] => {
              const pa = ports[a];
              const pb = ports[b];
              if (progress < 0.5) {
                const tHalf = progress * 2;
                const c1x = pa.side === 'left' ? pa.x + 42 : pa.x - 42;
                const c2x = pa.side === 'left' ? midX - 54 : midX + 54;
                return cubicPoint(tHalf, pa.x, pa.y, c1x, pa.y, c2x, midY, midX, midY);
              }
              const tHalf = (progress - 0.5) * 2;
              const c1x = pb.side === 'left' ? midX - 54 : midX + 54;
              const c2x = pb.side === 'left' ? pb.x + 42 : pb.x - 42;
              return cubicPoint(tHalf, midX, midY, c1x, midY, c2x, pb.y, pb.x, pb.y);
            };

            const drawPacket = (progress: number, color: string, radius: number, reverse: boolean) => {
              const from = reverse ? toId : fromId;
              const to = reverse ? fromId : toId;
              for (let tail = 4; tail >= 0; tail--) {
                const pVal = (progress - tail * 0.018 + 1) % 1;
                const [px, py] = evalRoute(from, to, pVal);
                cx.save();
                cx.fillStyle = color;
                cx.globalAlpha = tail === 0 ? 0.96 : (0.34 * (5 - tail)) / 5;
                cx.beginPath();
                cx.arc(px, py, tail === 0 ? radius : radius * 0.65, 0, Math.PI * 2);
                cx.fill();
                cx.restore();
              }
            };

            drawPacket((sec * 0.56) % 1, p.cyanSoft, 3.6, false);
            drawPacket((sec * 0.42 + 0.38) % 1, p.emeraldSoft, 2.9, true);
          }

          // Central E2EE Core Rotating Dual Halo Rings
          cx.save();
          cx.translate(midX, midY);
          const glow = cx.createRadialGradient(0, 0, 8, 0, 0, 56);
          glow.addColorStop(0, p.dark ? 'rgba(56, 189, 248, 0.28)' : 'rgba(14, 165, 233, 0.18)');
          glow.addColorStop(0.6, p.dark ? 'rgba(52, 211, 153, 0.10)' : 'rgba(16, 185, 129, 0.08)');
          glow.addColorStop(1, 'rgba(56, 189, 248, 0)');
          cx.fillStyle = glow;
          cx.beginPath();
          cx.arc(0, 0, 56, 0, Math.PI * 2);
          cx.fill();

          cx.rotate(sec * 0.45);
          cx.strokeStyle = p.dark ? 'rgba(125, 211, 252, 0.34)' : 'rgba(2, 132, 199, 0.30)';
          cx.lineWidth = 1.2;
          cx.setLineDash([12, 10]);
          cx.beginPath();
          cx.arc(0, 0, 38, 0, Math.PI * 2);
          cx.stroke();

          cx.rotate(-sec * 0.85);
          cx.strokeStyle = p.dark ? 'rgba(52, 211, 153, 0.34)' : 'rgba(5, 150, 105, 0.28)';
          cx.setLineDash([6, 12]);
          cx.beginPath();
          cx.arc(0, 0, 46, 0, Math.PI * 2);
          cx.stroke();
          cx.restore();
        }}
      />

      {/* Left Column: Phone & Channels */}
      <View style={{ width: 178, gap: 18, zIndex: 2 }}>
        <Button
          testID="desktop-tour-node-phone"
          style={{
            ...desktopTourGlassCardStyle({ selected: isNodeLit('phone') || Boolean(props.pairedDevice()), radius: 14 }),
            paddingHorizontal: 11,
            paddingVertical: 10,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 9,
            ...desktopSpringTransition(400, 26),
          }}
          hoverStyle={desktopTourGlassCardHoverStyle(true)}
          activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
          onHoverIn={() => hoveredRoute.set(0)}
          onHoverOut={() => hoveredRoute.set(null)}
          onPress={() => props.onOpenPairing()}
        >
          {/* Mini Phone Bezel */}
          <View
            style={{
              width: 24,
              height: 36,
              borderRadius: 6,
              borderWidth: 1.2,
              borderColor: props.pairedDevice()
                ? tp().emerald
                : (tp().dark ? 'rgba(125, 211, 252, 0.46)' : 'rgba(2, 132, 199, 0.38)'),
              backgroundColor: tp().dark ? 'rgba(15, 23, 42, 0.88)' : 'rgba(240, 249, 255, 0.92)',
              alignItems: 'center',
              justifyContent: 'center',
              position: 'relative',
              flexShrink: 0,
            }}
          >
            <View
              style={{
                position: 'absolute',
                top: 3,
                width: 8,
                height: 2,
                borderRadius: 1,
                backgroundColor: tp().dark ? 'rgba(255, 255, 255, 0.32)' : 'rgba(15, 23, 42, 0.24)',
              }}
            />
            <Icon
              name={props.pairedDevice() ? 'check' : 'scan-2'}
              size={11}
              color={props.pairedDevice() ? tp().emerald : tp().cyan}
            />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ fontSize: 12, fontWeight: '600', color: tp().fg, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {props.pairedDevice() ?? t('tour.connectNodePhone')}
            </Text>
            <Text style={{ fontSize: 10.5, color: tp().fgMuted, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {props.pairedDevice() ? t('tour.connectNodePairedSub') : t('tour.connectNodePhoneSub')}
            </Text>
          </View>
          <Icon name="arrow-right-s" size={14} color={tp().fgSubtle} />
        </Button>

        <Button
          testID="desktop-tour-node-channels"
          style={{
            ...desktopTourGlassCardStyle({ selected: isNodeLit('channels'), radius: 14 }),
            paddingHorizontal: 11,
            paddingVertical: 10,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 9,
            ...desktopSpringTransition(400, 26),
          }}
          hoverStyle={desktopTourGlassCardHoverStyle(isNodeLit('channels'))}
          activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
          onHoverIn={() => hoveredRoute.set(2)}
          onHoverOut={() => hoveredRoute.set(null)}
          onPress={() => routeIdx.set(2)}
        >
          <View
            style={{
              width: 30,
              height: 30,
              borderRadius: 9,
              backgroundColor: tp().dark ? 'rgba(192, 132, 252, 0.16)' : 'rgba(147, 51, 234, 0.10)',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <Icon name="chat-4" size={15} color={tp().violet} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ fontSize: 12, fontWeight: '600', color: tp().fg, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {t('tour.connectNodeChannels')}
            </Text>
            <Text style={{ fontSize: 10.5, color: tp().fgMuted, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {t('tour.connectNodeChannelsSub')}
            </Text>
          </View>
        </Button>
      </View>

      {/* Center E2EE Core Glass Lens */}
      <View style={{ alignItems: 'center', gap: 6, zIndex: 2 }}>
        <View
          style={{
            width: 56,
            height: 56,
            borderRadius: 28,
            borderWidth: 1,
            borderColor: tp().dark ? 'rgba(125, 211, 252, 0.42)' : 'rgba(2, 132, 199, 0.34)',
            backgroundColor: tp().dark ? 'rgba(14, 24, 40, 0.86)' : 'rgba(255, 255, 255, 0.92)',
            boxShadow: tp().dark
              ? '0 0 28px rgba(56, 189, 248, 0.30), inset 0 1px 0 rgba(255, 255, 255, 0.32)'
              : '0 8px 24px rgba(14, 165, 233, 0.18), inset 0 1px 0 rgba(255, 255, 255, 0.98)',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <YuriMark pixelSize={32} decorative />
        </View>
        <View
          style={{
            paddingHorizontal: 8,
            paddingVertical: 2.5,
            borderRadius: 999,
            backgroundColor: tp().dark ? 'rgba(52, 211, 153, 0.14)' : 'rgba(16, 185, 129, 0.12)',
            borderWidth: 0.5,
            borderColor: tp().dark ? 'rgba(52, 211, 153, 0.34)' : 'rgba(5, 150, 105, 0.28)',
            flexDirection: 'row',
            alignItems: 'center',
            gap: 4,
          }}
        >
          <Icon name="shield-check" size={10} color={tp().emerald} />
          <Text style={{ fontSize: 10, fontWeight: '600', color: tp().emerald }}>
            {t('tour.connectTunnelLabel')}
          </Text>
        </View>
      </View>

      {/* Right Column: Local Host & SSH Hosts */}
      <View style={{ width: 178, gap: 18, zIndex: 2 }}>
        <Button
          testID="desktop-tour-node-local"
          style={{
            ...desktopTourGlassCardStyle({ selected: isNodeLit('local'), radius: 14 }),
            paddingHorizontal: 11,
            paddingVertical: 10,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 9,
            ...desktopSpringTransition(400, 26),
          }}
          hoverStyle={desktopTourGlassCardHoverStyle(isNodeLit('local'))}
          activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
          onHoverIn={() => hoveredRoute.set(0)}
          onHoverOut={() => hoveredRoute.set(null)}
          onPress={() => routeIdx.set(0)}
        >
          <View
            style={{
              width: 30,
              height: 30,
              borderRadius: 9,
              backgroundColor: tp().dark ? 'rgba(56, 189, 248, 0.16)' : 'rgba(14, 165, 233, 0.12)',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <Icon name="computer" size={15} color={tp().cyan} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ fontSize: 12, fontWeight: '600', color: tp().fg, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {t('tour.connectNodeLocal')}
            </Text>
            <Text style={{ fontSize: 10.5, color: tp().fgMuted, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              Host · LAN / Relay
            </Text>
          </View>
        </Button>

        <Button
          testID="desktop-tour-node-ssh"
          style={{
            ...desktopTourGlassCardStyle({ selected: isNodeLit('ssh'), radius: 14 }),
            paddingHorizontal: 11,
            paddingVertical: 10,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 9,
            ...desktopSpringTransition(400, 26),
          }}
          hoverStyle={desktopTourGlassCardHoverStyle(isNodeLit('ssh'))}
          activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
          onHoverIn={() => hoveredRoute.set(1)}
          onHoverOut={() => hoveredRoute.set(null)}
          onPress={() => routeIdx.set(1)}
        >
          <View
            style={{
              width: 30,
              height: 30,
              borderRadius: 9,
              backgroundColor: tp().dark ? 'rgba(52, 211, 153, 0.16)' : 'rgba(16, 185, 129, 0.12)',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <Icon name="server" size={15} color={tp().emerald} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ fontSize: 12, fontWeight: '600', color: tp().fg, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {t('tour.connectNodeSsh')}
            </Text>
            <Text style={{ fontSize: 10.5, color: tp().fgMuted, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              SSH · Remote
            </Text>
          </View>
        </Button>
      </View>
    </View>
  );
}

/** Shared Liquid Glass primary pill CTA button with tactile spring hover & press. */
export function DesktopTourPrimaryCta(props: {
  testID?: string;
  label: string;
  icon?: TourIconName;
  trailingIcon?: TourIconName;
  large?: boolean;
  busy?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const tp = () => desktopTourPalette();
  const isDisabled = () => Boolean(props.disabled || props.busy);
  return (
    <Button
      testID={props.testID}
      disabled={isDisabled()}
      style={{
        height: props.large ? 42 : 34,
        minWidth: props.large ? 132 : 84,
        paddingHorizontal: props.large ? 24 : 18,
        borderRadius: 999,
        backgroundColor: tp().ctaBg,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 7,
        flexShrink: 0,
        opacity: isDisabled() ? 0.56 : 1,
        ...(platform.os !== 'android'
          ? {
              boxShadow: tp().dark
                ? '0 8px 24px rgba(56, 189, 248, 0.20), 0 2px 6px rgba(0, 0, 0, 0.28)'
                : '0 8px 22px rgba(15, 23, 42, 0.18), 0 2px 5px rgba(15, 23, 42, 0.08)',
            }
          : {}),
        ...desktopSpringTransition(440, 26),
      }}
      hoverStyle={
        isDisabled()
          ? undefined
          : {
              backgroundColor: tp().ctaHoverBg,
              ...(reduceMotion() ? {} : { transform: [{ translateY: -1.5 }, { scale: 1.03 }] }),
            }
      }
      activeStyle={isDisabled() ? undefined : DESKTOP_GLASS_PILL_ACTIVE_STYLE}
      onPress={props.onPress}
    >
      <If when={props.busy === true}>
        <DesktopSpinner size={13} color={tp().ctaFg} />
      </If>
      <If when={!props.busy && Boolean(props.icon)}>
        <Icon name={props.icon!} size={props.large ? 16 : 14} color={tp().ctaFg} />
      </If>
      <Text
        style={{
          fontSize: props.large ? 14 : 12.5,
          fontWeight: '600',
          color: tp().ctaFg,
          flexShrink: 0,
        }}
      >
        {props.label}
      </Text>
      <If when={!props.busy && Boolean(props.trailingIcon)}>
        <Icon name={props.trailingIcon!} size={props.large ? 16 : 14} color={tp().ctaFg} />
      </If>
    </Button>
  );
}

/** Shared Liquid Glass secondary / ghost pill button for tour navigation & actions. */
export function DesktopTourGhostCta(props: {
  testID?: string;
  label: string;
  icon?: TourIconName;
  bordered?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const tp = () => desktopTourPalette();
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      style={{
        height: 34,
        paddingHorizontal: 14,
        borderRadius: 999,
        borderWidth: props.bordered ? 0.75 : 0,
        borderColor: desktopGlassDividerColor(),
        backgroundColor: props.bordered ? desktopGlassInsetFill() : 'transparent',
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 5,
        flexShrink: 0,
        opacity: props.disabled ? 0.45 : 1,
        ...desktopSpringTransition(420, 26),
      }}
      hoverStyle={props.disabled ? undefined : desktopGlassPillHoverStyle({ prominent: props.bordered })}
      activeStyle={props.disabled ? undefined : DESKTOP_GLASS_PILL_ACTIVE_STYLE}
      onPress={props.onPress}
    >
      <If when={Boolean(props.icon)}>
        <Icon name={props.icon!} size={14} color={tp().fgMuted} />
      </If>
      <Text style={{ fontSize: 12.5, fontWeight: '500', color: props.bordered ? tp().fg : tp().fgMuted, flexShrink: 0 }}>
        {props.label}
      </Text>
    </Button>
  );
}
