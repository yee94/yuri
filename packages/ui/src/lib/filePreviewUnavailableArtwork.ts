/** SVG geometry shared by Web and native preview states. */
export const filePreviewUnavailableArtwork = [
  ['rect', { x: 24, y: 16, width: 192, height: 128, rx: 14, fill: 'var(--surface-muted)' }],
  ['rect', { x: 40, y: 32, width: 160, height: 96, rx: 8, stroke: 'currentColor', strokeOpacity: 0.3, strokeDasharray: '4 5' }],
  ['circle', { cx: 86, cy: 62, r: 10, fill: 'currentColor', opacity: 0.15 }],
  ['path', { d: 'm52 116 42-39 26 24 25-31 43 46', stroke: 'currentColor', strokeOpacity: 0.3, strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }],
  ['circle', { cx: 177, cy: 119, r: 21, fill: 'var(--surface-elevated)', stroke: 'var(--interactive-border)' }],
  ['path', { d: 'M177 109v12m0 6v1', stroke: 'var(--status-error)', strokeWidth: 2.5, strokeLinecap: 'round' }],
] as const;

export type FileNonPreviewableBadge = 'download' | 'external';

/**
 * Geometric line-art illustration (160×132) for files that cannot be previewed
 * inline (installers, archives, media containers, etc.). Unlike the error
 * artwork above, this uses calm neutral geometry with an actionable seal badge.
 */
export const fileNonPreviewableArtwork = {
  width: 160,
  height: 132,
  backdrop: [
    ['circle', { cx: 80, cy: 68, r: 48, fill: 'var(--surface-muted)', opacity: 0.84 }],
    ['circle', { cx: 80, cy: 68, r: 58, stroke: 'currentColor', strokeOpacity: 0.12, strokeWidth: 1.2, strokeDasharray: '4 6' }],
  ],
  backCardTransform: 'rotate(7 86 68)',
  backCard: [
    ['rect', { x: 54, y: 24, width: 58, height: 74, rx: 11, fill: 'var(--surface-elevated)', fillOpacity: 0.58, stroke: 'var(--interactive-border)', strokeWidth: 1.4 }],
  ],
  frontCardTransform: 'rotate(-4 75 66)',
  frontCard: [
    ['path', { d: 'M49 23h39l16 16v51a10 10 0 0 1-10 10H49a10 10 0 0 1-10-10V33a10 10 0 0 1 10-10Z', fill: 'var(--surface-elevated)', stroke: 'var(--interactive-border)', strokeWidth: 1.6 }],
    ['path', { d: 'M88 23v11a5 5 0 0 0 5 5h11', stroke: 'var(--interactive-border)', strokeWidth: 1.5, strokeLinejoin: 'round' }],
    // Isometric package cube suggesting an opaque / packaged file
    ['path', { d: 'M71 48 84 55 71 62 58 55 71 48Z', fill: 'currentColor', fillOpacity: 0.09, stroke: 'currentColor', strokeOpacity: 0.44, strokeWidth: 1.6, strokeLinejoin: 'round' }],
    ['path', { d: 'M58 55v13l13 7 13-7V55', stroke: 'currentColor', strokeOpacity: 0.44, strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }],
    ['path', { d: 'M71 62v13', stroke: 'currentColor', strokeOpacity: 0.34, strokeWidth: 1.5, strokeLinecap: 'round' }],
    ['rect', { x: 56, y: 82, width: 30, height: 4.5, rx: 2.25, fill: 'currentColor', opacity: 0.18 }],
    ['rect', { x: 61, y: 90, width: 20, height: 4, rx: 2, fill: 'currentColor', opacity: 0.11 }],
  ],
  seal: [
    ['circle', { cx: 108, cy: 92, r: 20, fill: 'var(--surface-muted)', opacity: 0.72 }],
    ['circle', { cx: 108, cy: 92, r: 16, fill: 'var(--surface-elevated)', stroke: 'var(--interactive-border)', strokeWidth: 1.6 }],
  ],
  badges: {
    download: [
      ['path', { d: 'M108 85v10', stroke: 'var(--surface-foreground)', strokeOpacity: 0.86, strokeWidth: 1.9, strokeLinecap: 'round' }],
      ['path', { d: 'M104 91.5 108 95.5 112 91.5', stroke: 'var(--surface-foreground)', strokeOpacity: 0.86, strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round' }],
      ['path', { d: 'M102.5 98.8h11', stroke: 'var(--surface-foreground)', strokeOpacity: 0.62, strokeWidth: 1.8, strokeLinecap: 'round' }],
    ],
    external: [
      ['path', { d: 'M107.5 86.5h-4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2v-4', stroke: 'var(--surface-foreground)', strokeOpacity: 0.68, strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round' }],
      ['path', { d: 'M108.5 85.5h5v5', stroke: 'var(--surface-foreground)', strokeOpacity: 0.88, strokeWidth: 1.85, strokeLinecap: 'round', strokeLinejoin: 'round' }],
      ['path', { d: 'M113.5 85.5 106.5 92.5', stroke: 'var(--surface-foreground)', strokeOpacity: 0.88, strokeWidth: 1.85, strokeLinecap: 'round' }],
    ],
  },
  accents: [
    ['path', { d: 'M27 32q0 4.5-4.5 4.5q4.5 0 4.5 4.5q0-4.5 4.5-4.5q-4.5 0-4.5-4.5z', fill: 'currentColor', fillOpacity: 0.44 }],
    ['path', { d: 'M133 34q0 3.2-3.2 3.2q3.2 0 3.2 3.2q0-3.2 3.2-3.2q-3.2 0-3.2-3.2z', fill: 'currentColor', fillOpacity: 0.32 }],
    ['circle', { cx: 22, cy: 84, r: 2.2, fill: 'currentColor', fillOpacity: 0.28 }],
    ['circle', { cx: 136, cy: 70, r: 1.9, fill: 'currentColor', fillOpacity: 0.24 }],
  ],
} as const;
