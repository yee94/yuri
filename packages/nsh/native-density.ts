/** Web applyPadding uses sqrt(percent / 100); fonts, px and environment geometry
 * are separate owners. These are explicit layout consumers, never a style walker. */
export function nativePadding(value: unknown): number {
  if (value === undefined) return 100;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 50 || value > 200) throw new Error('Invalid Host padding scale');
  return Math.round(value);
}

export const nativeControlScale = 1.06;
/** Android spacing reads looser than iOS at the same values; its explicit layout spacing is tightened. */
export const nativeAndroidSpacingScale = 0.98;
/** Compact Android floating bottom tab bar & detached usage orb geometry (dp). */
export const androidFloatingTabBar = {
  height: 54, padding: 4, tabHeight: 46, iconSize: 18, avatarSize: 19, labelSize: 10, labelLineHeight: 12,
  horizontalInset: 16, topPadding: 4, bottomGap: 4, minBottomPadding: 10, trailingGap: 8,
  orbBarHeights: [6.5, 12, 9] as const, orbBarWidth: 3, orbBarGap: 2, orbBarTrackHeight: 13, orbLabelSize: 9.5, orbLabelLineHeight: 11.5,
} as const;

export const nativeDensityScale = (padding = 100, os?: string): number =>
  Math.sqrt(padding / 100) * (os === 'ios' ? nativeControlScale : os === 'android' ? nativeAndroidSpacingScale : 1);

export function nativeLayoutDensity(padding = 100, os?: string) {
  const desktop = os === 'macos' || os === 'windows' || os === 'linux';
  const s = nativeDensityScale(padding, os), c = os === 'ios' || os === 'android' ? nativeControlScale : 1;
  const gap = desktop ? 16 : 20 * c;
  const g = (n: number) => ({ gap: n * s }), p = (n: number) => ({ padding: n * s }), pg = (n: number, gp = n) => ({ padding: n * s, gap: gp * s });
  const hv = (h: number, v: number) => ({ paddingHorizontal: h * s, paddingVertical: v * s });
  const hvg = (h: number, v: number, gp: number) => ({ paddingHorizontal: h * s, paddingVertical: v * s, gap: gp * s });
  const mh = (floor: number, base: number) => Math.max(floor, base * s);
  // iOS 26 inset-grouped Settings geometry; row minimum scales with Host padding.
  const settingsPage = desktop
    ? { paddingHorizontal: 24, paddingTop: 14, paddingBottom: 24, gap }
    : { paddingHorizontal: 16, paddingTop: 12 * s, paddingBottom: 24, gap };
  return {
    scale: s,
    pages: {
      settings: settingsPage,
      settingsEntity: { paddingHorizontal: 16 + 12 * s, paddingTop: 12 * s, paddingBottom: 12 * s, gap },
      settingsHome: { paddingHorizontal: 16, paddingTop: 14, gap },
      editor: { paddingHorizontal: 18, paddingTop: 16 * s, paddingBottom: 24, gap },
      sheetEditor: { ...pg(20, 16), paddingBottom: 40 * s },
      sheetPicker: pg(20, 12), sheetSimple: pg(20, 16), projectDetail: pg(16), channels: { gap: 16 * s, paddingBottom: 32 * s },
      assistantCatalog: { paddingHorizontal: 18, gap: 14 * s },
      scheduledHistory: { paddingHorizontal: 18, paddingTop: 16 * s, gap: 16 * s },
      scheduledTasks: { paddingHorizontal: 18, paddingTop: 20 * s, gap: 16 * s },
      taskHistory: { paddingHorizontal: 12 * s, paddingBottom: 24 * s, gap: 12 * s },
      modelPicker: { paddingHorizontal: 8 * s, paddingBottom: 24 * s, gap: 8 * s },
      voiceTest: pg(20),
    },
    forms: {
      group: { gap: 8 }, groupLabel: { paddingHorizontal: 8 }, card: pg(12, 8), stack: g(12), compact: g(8), inline: g(8), rowGap: g(4),
      action: desktop
        ? { minHeight: 32, paddingHorizontal: 12, paddingVertical: 6 }
        : { minHeight: mh(44, 44), ...hv(16, 12) },
      quiet: desktop
        ? { minHeight: 30, paddingHorizontal: 10, paddingVertical: 5 }
        : { minHeight: mh(44, 44), ...hv(12, 8) },
      worktree: desktop ? { minHeight: 34 } : { minHeight: mh(44, 56) },
      session: desktop
        ? { minHeight: 32, paddingHorizontal: 10, paddingVertical: 6, gap: 6 }
        : { minHeight: mh(36, 48), ...hvg(12, 12, 8) },
      historyCard: pg(16, 8),
      readAction: desktop ? { minHeight: 32, padding: 8, gap: 6 } : { minHeight: 44, ...pg(12, 8) },
      taskRow: desktop
        ? { minHeight: 34, paddingVertical: 6, gap: 4 }
        : { minHeight: mh(44, 56), paddingVertical: 8 * s, gap: 4 * s },
      optionRow: desktop
        ? { minHeight: 36, paddingHorizontal: 10, paddingVertical: 8, gap: 8 }
        : { minHeight: mh(44, 56), ...hvg(12, 12, 12) },
    },
    select: desktop
      ? {
          content: { padding: 6, gap: 4 }, header: { gap: 4 }, group: { paddingHorizontal: 8, paddingVertical: 4 },
          item: { minHeight: 30, paddingHorizontal: 8 }, compactItem: { minHeight: 28 }, label: { gap: 6 },
        }
      : {
          content: pg(16, 12), header: g(8), group: hv(12, 8),
          item: { minHeight: mh(36, 48), paddingHorizontal: 12 * s }, compactItem: { minHeight: mh(44, 44) }, label: g(8),
        },
    sheetSpacing: {
      'p-2': p(8), 'p-3': p(12), 'p-4': p(16), 'p-5': p(20),
      'px-3': { paddingHorizontal: 12 * s }, 'px-5': { paddingHorizontal: 20 * s },
      'py-2': { paddingVertical: 8 * s }, 'py-3': { paddingVertical: 12 * s },
      'pb-4': { paddingBottom: 16 * s }, 'gap-1': g(4), 'gap-2': g(8), 'gap-3': g(12), 'gap-4': g(16),
    },
    settings: {
      page: { ...settingsPage, paddingTop: desktop ? 14 : 12 },
      group: { gap: desktop ? 6 : 7 * c },
      groupCaption: { paddingHorizontal: desktop ? 4 : 16 },
      groupMaterial: { borderRadius: desktop ? 10 : 26, borderWidth: desktop ? 1 : 0.5 },
      actionHeader: { gap: desktop ? 8 : 12, paddingVertical: desktop ? 8 : 12 },
      actionCluster: { gap: desktop ? 6 : 8, maxWidth: '70%' as const },
      row: desktop
        ? { minHeight: 40, paddingHorizontal: 14, paddingVertical: 8, gap: 6 }
        : { minHeight: mh(36, 52), paddingHorizontal: 15, paddingVertical: 11 * c, gap: 10 * c },
      rowColumns: { gap: desktop ? 8 : 12 },
      rowCopy: { gap: 2, maxWidth: desktop ? 360 : 320 },
      rowValue: { gap: desktop ? 6 : 8 },
      rowValueLimit: 320,
      dividerWidth: desktop ? 1 : 0.5,
      dividerInset: 16,
      navigationDividerInset: 58,
      inputWidth: 160,
      control: desktop
        ? { minHeight: 28, paddingHorizontal: 8, borderRadius: 6, gap: 6 }
        : { minHeight: 36 * c, paddingHorizontal: 8 * c, borderRadius: 10, gap: 8 * c },
      multiline: { minHeight: desktop ? 120 : 160, paddingHorizontal: desktop ? 10 : 12, paddingVertical: 8, borderRadius: desktop ? 8 : 14 },
      switchTrack: { padding: desktop ? 2 : 3, gap: 2, borderRadius: desktop ? 8 : 12 },
      switchOption: desktop
        ? { minWidth: 38, minHeight: 24, paddingHorizontal: 8, borderRadius: 6 }
        : { minWidth: 44 * c, minHeight: 36 * c, paddingHorizontal: 8, borderRadius: 9 },
      section: { gap: desktop ? 6 : 8 * s },
      label: { paddingHorizontal: 4 * s },
      card: { padding: desktop ? 12 : 16 * s, gap: desktop ? 8 : 12 * s },
      field: desktop ? { minHeight: 32, paddingHorizontal: 10, paddingVertical: 6 } : { minHeight: mh(44, 48), ...hv(12, 12) },
      popup: { padding: desktop ? 6 : 12 * s },
      toggle: desktop ? { minHeight: 32, gap: 10 } : { minHeight: mh(44, 48), gap: 12 * s },
      choiceLabel: { paddingHorizontal: desktop ? 4 : 8 * s },
      options: { gap: desktop ? 8 : 12 * s },
      option: desktop
        ? { paddingHorizontal: 8, paddingVertical: 8, gap: 4 * s, minHeight: 30 }
        : { paddingHorizontal: 15, paddingVertical: 12 * c, gap: 10 * c, minHeight: 44 },
      transport: { paddingHorizontal: desktop ? 12 : 14 * s, paddingVertical: desktop ? 8 : 12 * s, gap: 8 * s },
      chips: g(4),
      chip: { minHeight: desktop ? 26 : mh(36, 36), paddingHorizontal: 8 * s },
      radio: desktop
        ? { minHeight: 36, paddingHorizontal: 12, paddingVertical: 8, gap: 6 }
        : { minHeight: mh(36, 52), ...hvg(14, 12, 8) },
      preview: { padding: 12, gap: 8, borderRadius: 14 },
    },
    chat: {
      transcript: { paddingHorizontal: 12 * s, paddingTop: 26, gap: 20 * s },
      composerOuter: { paddingHorizontal: 12 * s, paddingTop: 8 * s },
      composerSurface: { paddingHorizontal: 12 * s, paddingTop: 4 * s, paddingBottom: 4 * s },
      status: hvg(12, 2, 8),
      actions: desktop ? { minHeight: 30, gap: 6 } : { minHeight: mh(36, 40), gap: 6 * s },
      composerActionMargin: -2 * s,
      input: { minHeight: 52 * c, maxHeight: 104 * nativeDensityScale(padding) * c },
      welcome: hvg(24, 16, 16), compact: { paddingHorizontal: 10 * s, gap: 12 * s, height: 44 * c },
      send: { target: 32 * s, disc: 24 * s, ghost: 16 * s, hitSlop: Math.max(6, (44 - 32 * s) / 2) },
    },
  };
}

/** Finite Web spacing-token map for existing Sheet/Select class contracts.
 * Never inspects inline styles, parses numeric values, expands custom properties,
 * or touches system geometry, radii, fonts and arbitrary px classes. */
export function nativeSheetSpacing(classes: string | null | undefined, density: ReturnType<typeof nativeLayoutDensity>) {
  const tokens = density.sheetSpacing;
  return (classes ?? '').split(/\s+/).filter((k): k is keyof typeof tokens => Object.prototype.hasOwnProperty.call(tokens, k)).map(k => tokens[k]);
}
