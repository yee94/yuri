export const mobileTabHeader = {
  collapseDistance: 48,
  topPadding: 12,
  expandedShift: 10,
  inlinePadding: 22,
  actionSize: 40,
  titleSize: 32,
  titleLineHeight: 1.2,
  titleTracking: -.04,
  titleGap: 16,
  actionGap: 14,
  contentGap: 24,
  fadeHeight: 84,
  compactTitleScale: .625,
  compactActionsScale: .8,
} as const;

export function mobileTabHeaderProgress(offset: number) {
  return Math.min(1, Math.max(0, (Number.isFinite(offset) ? offset : 0) / mobileTabHeader.collapseDistance));
}

export function mobileTabHeaderMotion(progress: number, reduceMotion: boolean) {
  const position = reduceMotion ? Number(progress >= .5) : progress;
  return {
    progress: position,
    translateY: mobileTabHeader.expandedShift * (1 - position),
    titleScale: 1 + (mobileTabHeader.compactTitleScale - 1) * position,
    actionsScale: 1 + (mobileTabHeader.compactActionsScale - 1) * position,
  };
}
