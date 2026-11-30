/** SVG geometry shared by Web and native preview states. */
export const filePreviewUnavailableArtwork = [
  ['rect', { x: 24, y: 16, width: 192, height: 128, rx: 14, fill: 'var(--surface-muted)' }],
  ['rect', { x: 40, y: 32, width: 160, height: 96, rx: 8, stroke: 'currentColor', strokeOpacity: 0.3, strokeDasharray: '4 5' }],
  ['circle', { cx: 86, cy: 62, r: 10, fill: 'currentColor', opacity: 0.15 }],
  ['path', { d: 'm52 116 42-39 26 24 25-31 43 46', stroke: 'currentColor', strokeOpacity: 0.3, strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }],
  ['circle', { cx: 177, cy: 119, r: 21, fill: 'var(--surface-elevated)', stroke: 'var(--interactive-border)' }],
  ['path', { d: 'M177 109v12m0 6v1', stroke: 'var(--status-error)', strokeWidth: 2.5, strokeLinecap: 'round' }],
] as const;
