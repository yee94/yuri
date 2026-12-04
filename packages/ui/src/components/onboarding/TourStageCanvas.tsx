import React from 'react';
import { useDocumentVisibility, useEvent, useMediaQuery, useResizeObserver } from '@reactuses/core';
import { useOptionalThemeSystem } from '@/contexts/useThemeSystem';
import { cn } from '@/lib/utils';

export interface TourStageCanvasHandle {
  gather: (target?: Element | null) => void;
  burst: (rx?: number, ry?: number, count?: number) => void;
  confetti: () => void;
}

interface Particle {
  kind: 'ambient' | 'gather' | 'burst' | 'confetti';
  x: number;
  y: number;
  px: number;
  py: number;
  tx?: number;
  ty?: number;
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
  shape: 'dot' | 'streak' | 'ring';
}

const FX_VARS = [
  '--yt-fx-1',
  '--yt-fx-2',
  '--yt-fx-3',
  '--yt-fx-4',
  '--yt-fx-5',
] as const;

const ASSEMBLE_COLORS = ['#22e1c9', '#38bdf8', '#3e7bff', '#818cf8', '#c084fc', '#ffffff'] as const;

const FALLBACK_VARS = [
  '--surface-foreground',
  '--status-info',
  '--primary-base',
  '--status-success',
] as const;

const DEFAULT_WIDTH = 740;
const DEFAULT_HEIGHT = 720;

function resolvePalette(canvas: HTMLCanvasElement): string[] {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return [];
  }
  const styles = window.getComputedStyle(canvas);
  const dedicated = FX_VARS
    .map((name) => styles.getPropertyValue(name).trim())
    .filter(Boolean);
  if (dedicated.length > 0) {
    return dedicated;
  }
  const colors = FALLBACK_VARS
    .map((name) => styles.getPropertyValue(name).trim())
    .filter(Boolean);
  if (colors.length > 0) {
    return colors;
  }
  const fallback = styles.color?.trim();
  return fallback ? [fallback] : [];
}

function readCanvasSize(canvas: HTMLCanvasElement): { w: number; h: number } {
  return {
    w: canvas.clientWidth || DEFAULT_WIDTH,
    h: canvas.clientHeight || DEFAULT_HEIGHT,
  };
}

export const TourStageCanvas = React.forwardRef<TourStageCanvasHandle, { className?: string }>(
  function TourStageCanvas({ className }, ref) {
    const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
    const particlesRef = React.useRef<Particle[]>([]);
    const paletteRef = React.useRef<string[]>([]);
    const rafRef = React.useRef<number | null>(null);
    const sizeRef = React.useRef({ w: DEFAULT_WIDTH, h: DEFAULT_HEIGHT });
    const gatherHostRef = React.useRef<{ el: Element; x: number; y: number } | null>(null);
    const gatherTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

    const theme = useOptionalThemeSystem();
    const isDark = theme
      ? theme.currentTheme.metadata.variant !== 'light'
      : typeof document !== 'undefined' && document.documentElement.classList.contains('dark');
    const isDarkRef = React.useRef(isDark);
    isDarkRef.current = isDark;

    const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)', false);
    const animate = useDocumentVisibility('visible') !== 'hidden' && !reducedMotion;
    useResizeObserver(canvasRef, ([entry]) => {
      if (!entry) return;
      sizeRef.current = { w: entry.contentRect.width, h: entry.contentRect.height };
    });

    const refreshPalette = useEvent(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const inDarkTourStage = Boolean(canvas.closest('.yuri-setup-tour'));
      isDarkRef.current = inDarkTourStage
        || (theme
          ? theme.currentTheme.metadata.variant !== 'light'
          : typeof document !== 'undefined' && document.documentElement.classList.contains('dark'));
      paletteRef.current = resolvePalette(canvas);
    });

    React.useEffect(() => {
      refreshPalette();
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return undefined;
      const observer = new MutationObserver(() => refreshPalette());
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
      return () => observer.disconnect();
    }, [theme?.currentTheme.metadata.id, isDark, refreshPalette]);

    const seedAmbient = useEvent((w: number, h: number) => {
      const next = particlesRef.current.filter((p) => p.kind !== 'ambient');
      for (let i = 0; i < 30; i += 1) {
        const x = Math.random() * w;
        const y = Math.random() * h;
        next.push({
          kind: 'ambient',
          x,
          y,
          px: x,
          py: y,
          vx: (Math.random() - 0.5) * 0.14,
          vy: -(0.09 + Math.random() * 0.2),
          r: 0.7 + Math.random() * 1.15,
          len: 0,
          rot: Math.random() * Math.PI * 2,
          vrot: 0.022,
          age: 0,
          life: 999_999,
          delay: 0,
          colorIndex: i % 3 === 0 ? 1 : i % 5 === 0 ? 2 : 0,
          shape: 'dot',
        });
      }
      particlesRef.current = next;
    });

    const gather = useEvent((target?: Element | null) => {
      const canvas = canvasRef.current;
      if (!canvas || !animate) return;
      refreshPalette();
      if (gatherTimerRef.current !== null) {
        clearTimeout(gatherTimerRef.current);
        gatherTimerRef.current = null;
      }
      const { w, h } = readCanvasSize(canvas);
      const canvasRect = canvas.getBoundingClientRect();
      const host = target ?? null;
      const hostRect = host?.getBoundingClientRect();
      const cx = hostRect && hostRect.width > 0
        ? hostRect.left - canvasRect.left + hostRect.width / 2
        : w * 0.5;
      const cy = hostRect && hostRect.height > 0
        ? hostRect.top - canvasRect.top + hostRect.height / 2
        : h * 0.36;
      gatherHostRef.current = host ? { el: host, x: cx, y: cy } : null;

      // Sample exact contour coordinates along Yuri's SVG logo path (Hermesh-style particle assembly).
      const targets: Array<{ tx: number; ty: number; colorIndex: number }> = [];
      const svg = host?.querySelector<SVGSVGElement>('svg[data-yuri-logo]') ?? null;
      const path = svg?.querySelector<SVGPathElement>('path') ?? null;
      if (svg && path && typeof path.getTotalLength === 'function' && typeof path.getPointAtLength === 'function') {
        try {
          const totalLen = path.getTotalLength();
          const ctm = typeof svg.getScreenCTM === 'function' ? svg.getScreenCTM() : null;
          if (totalLen > 0 && ctm) {
            const count = 148;
            for (let i = 0; i < count; i += 1) {
              const u = i / count;
              const pt = path.getPointAtLength(totalLen * u);
              const tx = ctm.a * pt.x + ctm.c * pt.y + ctm.e - canvasRect.left;
              const ty = ctm.b * pt.x + ctm.d * pt.y + ctm.f - canvasRect.top;
              targets.push({ tx, ty, colorIndex: i % ASSEMBLE_COLORS.length });
            }
          }
        } catch {
          // Fall back to radial assembly if SVG geometry is unavailable
        }
      }

      if (targets.length === 0) {
        const count = 112;
        for (let i = 0; i < count; i += 1) {
          const angle = (i / count) * Math.PI * 2;
          const r = 18 + (i % 5) * 7;
          targets.push({
            tx: cx + Math.cos(angle) * r,
            ty: cy + Math.sin(angle) * r,
            colorIndex: i % ASSEMBLE_COLORS.length,
          });
        }
      }

      const list = particlesRef.current.filter((p) => p.kind !== 'gather');
      for (let i = 0; i < targets.length; i += 1) {
        const { tx, ty, colorIndex } = targets[i];
        const angle = Math.random() * Math.PI * 2;
        const dist = 230 + Math.random() * 230;
        const x = cx + Math.cos(angle) * dist;
        const y = cy + Math.sin(angle) * dist;
        list.push({
          kind: 'gather',
          x,
          y,
          px: x,
          py: y,
          tx: tx + (Math.random() - 0.5) * 2.2,
          ty: ty + (Math.random() - 0.5) * 2.2,
          vx: 0,
          vy: 0,
          r: 1.05 + Math.random() * 1.25,
          len: 10,
          rot: angle,
          vrot: 0,
          age: 0,
          life: 84 + Math.floor(Math.random() * 30),
          delay: Math.floor(Math.random() * 20),
          colorIndex,
          shape: 'dot',
        });
      }
      particlesRef.current = list;

      // Ignite a crisp radial shimmer right as the drawn contour locks into solid white.
      gatherTimerRef.current = setTimeout(() => {
        gatherTimerRef.current = null;
        const currentCanvas = canvasRef.current;
        if (!currentCanvas) return;
        const currentRect = currentCanvas.getBoundingClientRect();
        const activeHost = gatherHostRef.current;
        let bx = cx;
        let by = cy;
        if (activeHost && activeHost.el.isConnected) {
          const r = activeHost.el.getBoundingClientRect();
          if (r.width > 0) {
            bx = r.left - currentRect.left + r.width / 2;
            by = r.top - currentRect.top + r.height / 2;
          }
        }
        const currentList = particlesRef.current;
        for (let i = 0; i < 34; i += 1) {
          const angle = (i / 34) * Math.PI * 2 + (Math.random() - 0.5) * 0.2;
          const speed = 2.0 + Math.random() * 3.8;
          currentList.push({
            kind: 'burst',
            x: bx,
            y: by,
            px: bx,
            py: by,
            vx: Math.cos(angle) * speed,
            vy: Math.sin(angle) * speed,
            r: 1.1 + Math.random() * 1.1,
            len: 7 + Math.random() * 6,
            rot: angle,
            vrot: (Math.random() - 0.5) * 0.1,
            age: 0,
            life: 40 + Math.floor(Math.random() * 26),
            delay: Math.floor(Math.random() * 4),
            colorIndex: i % ASSEMBLE_COLORS.length,
            shape: i % 5 === 0 ? 'ring' : i % 2 === 0 ? 'streak' : 'dot',
          });
        }
      }, 1360);
    });

    const burst = useEvent((rx = 0.5, ry = 0.36, count = 56) => {
      const canvas = canvasRef.current;
      if (!canvas || !animate) return;
      refreshPalette();
      const { w, h } = readCanvasSize(canvas);
      const cx = w * rx;
      const cy = h * ry;
      const list = particlesRef.current;
      for (let i = 0; i < count; i += 1) {
        const angle = Math.random() * Math.PI * 2;
        const speed = 2.6 + Math.random() * 5.2;
        list.push({
          kind: 'burst',
          x: cx,
          y: cy,
          px: cx,
          py: cy,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          r: 1.5 + Math.random() * 1.4,
          len: 9 + Math.random() * 8,
          rot: angle,
          vrot: (Math.random() - 0.5) * 0.12,
          age: 0,
          life: 48 + Math.floor(Math.random() * 34),
          delay: Math.floor(Math.random() * 5),
          colorIndex: i % 5,
          shape: i % 4 === 0 ? 'ring' : 'streak',
        });
      }
    });

    const confetti = useEvent(() => {
      const canvas = canvasRef.current;
      if (!canvas || !animate) return;
      refreshPalette();
      const { w, h } = readCanvasSize(canvas);
      const list = particlesRef.current;
      for (const side of [0, 1]) {
        for (let i = 0; i < 64; i += 1) {
          const deg = 50 + Math.random() * 30;
          const rad = (deg * Math.PI) / 180;
          const speed = 9 + Math.random() * 8;
          const sx = side === 0 ? -4 : w + 4;
          const sy = h - 22;
          list.push({
            kind: 'confetti',
            x: sx,
            y: sy,
            px: sx,
            py: sy,
            vx: (side === 0 ? 1 : -1) * Math.cos(rad) * speed,
            vy: -Math.sin(rad) * speed,
            r: 1.7 + Math.random() * 1.5,
            len: 10 + Math.random() * 8,
            rot: Math.random() * Math.PI * 2,
            vrot: (Math.random() - 0.5) * 0.24,
            age: 0,
            life: 108 + Math.floor(Math.random() * 48),
            delay: Math.floor(Math.random() * 16),
            colorIndex: i % 5,
            shape: i % 2 === 0 ? 'streak' : i % 4 === 1 ? 'ring' : 'dot',
          });
        }
      }
    });

    React.useImperativeHandle(
      ref,
      () => ({
        gather,
        burst,
        confetti,
      }),
      [gather, burst, confetti],
    );

    React.useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return undefined;

      const cancelLoop = () => {
        if (rafRef.current !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(rafRef.current);
        }
        rafRef.current = null;
      };

      let ctx: CanvasRenderingContext2D | null = null;
      try {
        ctx = canvas.getContext('2d');
      } catch {
        ctx = null;
      }

      if (!ctx) {
        return cancelLoop;
      }

      if (!animate || typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
        cancelLoop();
        particlesRef.current = [];
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        return cancelLoop;
      }

      refreshPalette();
      const initial = readCanvasSize(canvas);
      sizeRef.current = initial;
      seedAmbient(initial.w, initial.h);

      let active = true;

      const tick = () => {
        if (!active || !ctx) return;
        const currentCanvas = canvasRef.current;
        if (!currentCanvas) return;

        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const { w, h } = sizeRef.current;
        const targetW = Math.round(w * dpr);
        const targetH = Math.round(h * dpr);
        if (currentCanvas.width !== targetW || currentCanvas.height !== targetH) {
          currentCanvas.width = targetW;
          currentCanvas.height = targetH;
        }

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        ctx.globalCompositeOperation = isDarkRef.current ? 'lighter' : 'source-over';

        const palette = paletteRef.current;
        const alive: Particle[] = [];

        // Keep assembling particles locked onto the emblem even if the window resizes mid-flight.
        const tracked = gatherHostRef.current;
        if (tracked) {
          if (!tracked.el.isConnected) {
            gatherHostRef.current = null;
          } else {
            const cRect = currentCanvas.getBoundingClientRect();
            const hRect = tracked.el.getBoundingClientRect();
            const hx = hRect.left - cRect.left + hRect.width / 2;
            const hy = hRect.top - cRect.top + hRect.height / 2;
            const dx = hx - tracked.x;
            const dy = hy - tracked.y;
            if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
              for (const p of particlesRef.current) {
                if (p.kind !== 'gather' || p.tx === undefined || p.ty === undefined) continue;
                p.x += dx;
                p.y += dy;
                p.px += dx;
                p.py += dy;
                p.tx += dx;
                p.ty += dy;
              }
              tracked.x = hx;
              tracked.y = hy;
            }
          }
        }

        for (const p of particlesRef.current) {
          if (p.delay > 0) {
            p.delay -= 1;
            alive.push(p);
            continue;
          }
          p.age += 1;
          p.px = p.x;
          p.py = p.y;

          const color = p.kind === 'gather'
            ? ASSEMBLE_COLORS[p.colorIndex % ASSEMBLE_COLORS.length]
            : palette.length > 0
              ? palette[p.colorIndex % palette.length]
              : 'currentColor';

          if (p.kind === 'ambient') {
            p.x += p.vx;
            p.y += p.vy;
            p.rot += p.vrot;
            if (p.y < -6) {
              p.y = h + 6;
              p.x = Math.random() * w;
            }
            const baseAlpha = isDarkRef.current ? 0.24 : 0.16;
            ctx.globalAlpha = baseAlpha * (0.45 + 0.55 * Math.sin(p.rot));
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
            ctx.fill();
            alive.push(p);
            continue;
          }

          if (p.age > p.life) continue;
          const progress = p.age / p.life;
          const alpha = progress < 0.14
            ? progress / 0.14
            : progress > 0.68
              ? (1 - progress) / 0.32
              : 1;

          if (p.kind === 'gather' && p.tx !== undefined && p.ty !== undefined) {
            p.x += (p.tx - p.x) * 0.088;
            p.y += (p.ty - p.y) * 0.088;
          } else if (p.kind === 'burst') {
            p.x += p.vx;
            p.y += p.vy;
            p.vx *= 0.945;
            p.vy = p.vy * 0.945 + 0.03;
            p.rot += p.vrot;
          } else if (p.kind === 'confetti') {
            p.x += p.vx;
            p.y += p.vy;
            p.vx *= 0.985;
            p.vy = p.vy * 0.985 + 0.19;
            p.rot += p.vrot;
          }

          ctx.save();
          const peakAlpha = p.kind === 'confetti' ? (isDarkRef.current ? 0.7 : 0.55) : (isDarkRef.current ? 0.88 : 0.65);
          ctx.globalAlpha = Math.max(0, Math.min(1, alpha * peakAlpha));
          if (p.kind === 'gather') {
            const dx = p.x - p.px;
            const dy = p.y - p.py;
            const speedSq = dx * dx + dy * dy;
            if (speedSq > 2.2) {
              ctx.strokeStyle = color;
              ctx.lineWidth = Math.max(1.2, p.r);
              ctx.lineCap = 'round';
              ctx.beginPath();
              ctx.moveTo(p.px, p.py);
              ctx.lineTo(p.x, p.y);
              ctx.stroke();
            }
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
            ctx.fill();
          } else if (p.shape === 'streak') {
            ctx.translate(p.x, p.y);
            ctx.rotate(p.rot);
            ctx.strokeStyle = color;
            ctx.lineWidth = 2;
            ctx.lineCap = 'round';
            ctx.beginPath();
            ctx.moveTo(-p.len / 2, 0);
            ctx.lineTo(p.len / 2, 0);
            ctx.stroke();
          } else if (p.shape === 'ring') {
            ctx.strokeStyle = color;
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.arc(p.x, p.y, p.r + 1.1, 0, Math.PI * 2);
            ctx.stroke();
          } else {
            ctx.fillStyle = color;
            ctx.beginPath();
            ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
          alive.push(p);
        }

        particlesRef.current = alive;
        rafRef.current = window.requestAnimationFrame(tick);
      };

      rafRef.current = window.requestAnimationFrame(tick);

      return () => {
        active = false;
        if (gatherTimerRef.current !== null) {
          clearTimeout(gatherTimerRef.current);
          gatherTimerRef.current = null;
        }
        gatherHostRef.current = null;
        cancelLoop();
        particlesRef.current = [];
      };
    }, [animate, refreshPalette, seedAmbient]);

    return (
      <canvas
        ref={canvasRef}
        className={cn('yuri-tour-fx-canvas', className)}
        aria-hidden="true"
      />
    );
  },
);

TourStageCanvas.displayName = 'TourStageCanvas';
