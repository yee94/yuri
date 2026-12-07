import React from 'react';
import { useMediaQuery } from '@reactuses/core';
import { YuriLogo } from '@/components/ui/YuriLogo';
import { cn } from '@/lib/utils';

export function TourEmblem({
  size = 104,
  orbit = false,
  pulse = false,
  zoomIn = false,
  assemble = false,
}: {
  size?: number;
  orbit?: boolean;
  pulse?: boolean;
  zoomIn?: boolean;
  assemble?: boolean;
}): React.ReactElement {
  const idBase = React.useId();
  const arcPrimaryId = `${idBase}-arc-1`;
  const arcSecondaryId = `${idBase}-arc-2`;
  const drawGradId = `${idBase}-draw-grad`;
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)', false);
  const coreRef = React.useRef<HTMLDivElement | null>(null);
  const [tracePath, setTracePath] = React.useState<string | null>(null);

  const logoSize = Math.round(size * 0.8);
  const useAssemble = assemble && !reducedMotion;

  React.useLayoutEffect(() => {
    if (!useAssemble) {
      setTracePath(null);
      return;
    }
    const d = coreRef.current?.querySelector('svg[data-yuri-logo] path')?.getAttribute('d') ?? null;
    setTracePath(d);
  }, [useAssemble]);

  return (
    <div
      className={cn(
        'yuri-tour-emblem',
        zoomIn && !useAssemble && 'yuri-tour-emblem-zoom',
        useAssemble && 'is-assembling',
      )}
      style={{ width: size, height: size }}
    >
      {orbit && (
        <svg className="yuri-tour-orbit-svg" viewBox="0 0 220 220" aria-hidden="true">
          <defs>
            <linearGradient id={arcPrimaryId} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="var(--yt-orbit-a, var(--status-info))" stopOpacity="0.92" />
              <stop offset="50%" stopColor="var(--yt-orbit-b, var(--primary-base))" stopOpacity="0.24" />
              <stop offset="100%" stopColor="var(--yt-orbit-c, var(--surface-foreground))" stopOpacity="0.68" />
            </linearGradient>
            <linearGradient id={arcSecondaryId} x1="100%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="var(--yt-orbit-c, var(--surface-foreground))" stopOpacity="0.62" />
              <stop offset="50%" stopColor="var(--yt-orbit-a, var(--status-info))" stopOpacity="0.14" />
              <stop offset="100%" stopColor="var(--yt-orbit-b, var(--primary-base))" stopOpacity="0.72" />
            </linearGradient>
          </defs>
          <g className="yuri-tour-orbit-1">
            <ellipse
              cx="110"
              cy="110"
              rx="96"
              ry="46"
              fill="none"
              stroke={`url(#${arcPrimaryId})`}
              strokeWidth="1.25"
            />
            {!reducedMotion && (
              <circle r="2.8" fill="var(--yt-orbit-dot, var(--status-info))" className="yuri-tour-fiber-dot">
                <animateMotion
                  dur="7s"
                  repeatCount="indefinite"
                  path="M 14 110 A 96 46 0 1 1 206 110 A 96 46 0 1 1 14 110"
                />
              </circle>
            )}
          </g>
          <g className="yuri-tour-orbit-2">
            <ellipse
              cx="110"
              cy="110"
              rx="96"
              ry="46"
              fill="none"
              stroke={`url(#${arcSecondaryId})`}
              strokeWidth="1"
            />
          </g>
          <circle
            cx="110"
            cy="110"
            r="76"
            fill="none"
            className="yuri-tour-orbit-dash"
            strokeWidth="1"
            strokeDasharray="3 6"
          />
        </svg>
      )}
      {(pulse || useAssemble) && (
        <>
          <span
            className={cn('yuri-tour-ripple', useAssemble && 'is-assemble-ripple')}
            aria-hidden="true"
          />
          <span
            className={cn('yuri-tour-ripple yuri-tour-ripple-2', useAssemble && 'is-assemble-ripple')}
            aria-hidden="true"
          />
        </>
      )}
      {orbit && <span className="yuri-tour-emblem-halo" aria-hidden="true" />}
      <div ref={coreRef} className="yuri-tour-emblem-core">
        <YuriLogo width={logoSize} height={logoSize} />
        {useAssemble && tracePath && (
          <svg
            className="yuri-tour-emblem-trace"
            width={logoSize}
            height={logoSize}
            viewBox="0 0 100 100"
            fill="none"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id={drawGradId} x1="12%" y1="6%" x2="88%" y2="94%">
                <stop offset="0%" stopColor="#22e1c9" />
                <stop offset="45%" stopColor="#38bdf8" />
                <stop offset="78%" stopColor="#818cf8" />
                <stop offset="100%" stopColor="#c084fc" />
              </linearGradient>
            </defs>
            <path
              d={tracePath}
              pathLength={100}
              stroke={`url(#${drawGradId})`}
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="yuri-tour-emblem-trace-path"
            />
          </svg>
        )}
      </div>
    </div>
  );
}
