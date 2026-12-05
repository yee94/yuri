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
  height: 54,
  padding: 4,
  tabHeight: 46,
  iconSize: 18,
  avatarSize: 19,
  labelSize: 10,
  labelLineHeight: 12,
  horizontalInset: 16,
  topPadding: 4,
  bottomGap: 4,
  minBottomPadding: 10,
  trailingGap: 8,
  orbBarHeights: [6.5, 12, 9] as const,
  orbBarWidth: 3,
  orbBarGap: 2,
  orbBarTrackHeight: 13,
  orbLabelSize: 9.5,
  orbLabelLineHeight: 11.5,
} as const;

export function nativeDensityScale(padding = 100, os?: string): number {
  const platformScale = os === 'ios' ? nativeControlScale : os === 'android' ? nativeAndroidSpacingScale : 1;
  return Math.sqrt(padding / 100) * platformScale;
}

export function nativeLayoutDensity(padding = 100, os?: string) {
  const scale = nativeDensityScale(padding, os);
  const controlScale = os === 'ios' || os === 'android' ? nativeControlScale : 1;
  const settingsPageGap = 20 * controlScale;
  // iOS 26 inset-grouped Settings geometry; row minimum scales with Host padding.
  const settingsPage = { paddingHorizontal: 16, paddingTop: 12 * scale, paddingBottom: 24, gap: settingsPageGap };
  return {
    scale,
    pages: {
      settings: settingsPage,
      settingsEntity: { paddingHorizontal: 16 + 12 * scale, paddingTop: 12 * scale, paddingBottom: 12 * scale, gap: settingsPageGap },
      settingsHome: { paddingHorizontal: 16, paddingTop: 14, gap: settingsPageGap },
      editor: { paddingHorizontal: 18, paddingTop: 16 * scale, paddingBottom: 24, gap: settingsPageGap },
      sheetEditor: { padding: 20 * scale, paddingBottom: 40 * scale, gap: 16 * scale },
      sheetPicker: { padding: 20 * scale, gap: 12 * scale },
      sheetSimple: { padding: 20 * scale, gap: 16 * scale },
      projectDetail: { padding: 16 * scale, gap: 16 * scale },
      channels: { gap: 16 * scale, paddingBottom: 32 * scale },
      assistantCatalog: { paddingHorizontal: 18, gap: 14 * scale },
      scheduledHistory: { paddingHorizontal: 18, paddingTop: 16 * scale, gap: 16 * scale },
      scheduledTasks: { paddingHorizontal: 18, paddingTop: 20 * scale, gap: 16 * scale },
      taskHistory: { paddingHorizontal: 12 * scale, paddingBottom: 24 * scale, gap: 12 * scale },
      modelPicker: { paddingHorizontal: 8 * scale, paddingBottom: 24 * scale, gap: 8 * scale },
      voiceTest: { padding: 20 * scale, gap: 20 * scale },
    },
    forms: {
      group: { gap: 8 }, groupLabel: { paddingHorizontal: 8 },
      card: { padding: 12 * scale, gap: 8 * scale },
      stack: { gap: 12 * scale }, compact: { gap: 8 * scale }, inline: { gap: 8 * scale },
      action: { minHeight: Math.max(44, 44 * scale), paddingHorizontal: 16 * scale, paddingVertical: 12 * scale },
      quiet: { minHeight: Math.max(44, 44 * scale), paddingHorizontal: 12 * scale, paddingVertical: 8 * scale },
      worktree: { minHeight: Math.max(44, 56 * scale) },
      session: { minHeight: Math.max(36, 48 * scale), paddingHorizontal: 12 * scale, paddingVertical: 12 * scale, gap: 8 * scale },
      rowGap: { gap: 4 * scale },
      historyCard: { padding: 16 * scale, gap: 8 * scale },
      readAction: { minHeight: 44, padding: 12 * scale, gap: 8 * scale },
      taskRow: { minHeight: Math.max(44, 56 * scale), paddingVertical: 8 * scale, gap: 4 * scale },
      optionRow: { minHeight: Math.max(44, 56 * scale), paddingHorizontal: 12 * scale, paddingVertical: 12 * scale, gap: 12 * scale },
    },
    select: {
      content: { padding: 16 * scale, gap: 12 * scale }, header: { gap: 8 * scale },
      group: { paddingHorizontal: 12 * scale, paddingVertical: 8 * scale },
      item: { minHeight: Math.max(36, 48 * scale), paddingHorizontal: 12 * scale },
      compactItem: { minHeight: Math.max(44, 44 * scale) },
      label: { gap: 8 * scale },
    },
    sheetSpacing: {
      'p-2': { padding: 8 * scale }, 'p-3': { padding: 12 * scale },
      'p-4': { padding: 16 * scale }, 'p-5': { padding: 20 * scale },
      'px-3': { paddingHorizontal: 12 * scale }, 'px-5': { paddingHorizontal: 20 * scale },
      'py-2': { paddingVertical: 8 * scale }, 'py-3': { paddingVertical: 12 * scale },
      'pb-4': { paddingBottom: 16 * scale },
      'gap-1': { gap: 4 * scale }, 'gap-2': { gap: 8 * scale },
      'gap-3': { gap: 12 * scale }, 'gap-4': { gap: 16 * scale },
    },
    settings: {
      page: { ...settingsPage, paddingTop: 12 },
      group: { gap: 7 * controlScale },
      groupCaption: { paddingHorizontal: 16 },
      groupMaterial: { borderRadius: 26, borderWidth: 0.5 },
      actionHeader: { gap: 12, paddingVertical: 12 },
      actionCluster: { gap: 8, maxWidth: '70%' as const },
      row: { minHeight: Math.max(36, 52 * scale), paddingHorizontal: 15, paddingVertical: 11 * controlScale, gap: 10 * controlScale },
      rowColumns: { gap: 12 },
      rowCopy: { gap: 2, maxWidth: 320 },
      rowValue: { gap: 8 },
      rowValueLimit: 320,
      dividerWidth: 0.5,
      dividerInset: 16,
      navigationDividerInset: 58,
      control: { minHeight: 36 * controlScale, paddingHorizontal: 8 * controlScale, borderRadius: 10, gap: 8 * controlScale },
      inputWidth: 160,
      multiline: { minHeight: 160, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 14 },
      switchTrack: { padding: 3, gap: 2, borderRadius: 12 },
      switchOption: { minWidth: 44 * controlScale, minHeight: 36 * controlScale, paddingHorizontal: 8, borderRadius: 9 },
      section: { gap: 8 * scale }, label: { paddingHorizontal: 4 * scale },
      card: { padding: 16 * scale, gap: 12 * scale },
      field: { minHeight: Math.max(44, 48 * scale), paddingHorizontal: 12 * scale, paddingVertical: 12 * scale },
      popup: { padding: 12 * scale },
      toggle: { minHeight: Math.max(44, 48 * scale), gap: 12 * scale },
      choiceLabel: { paddingHorizontal: 8 * scale }, options: { gap: 12 * scale },
      option: { paddingHorizontal: 15, paddingVertical: 12 * controlScale, gap: 10 * controlScale, minHeight: 44 },
      transport: { paddingHorizontal: 14 * scale, paddingVertical: 12 * scale, gap: 8 * scale },
      chips: { gap: 4 * scale }, chip: { minHeight: Math.max(36, 36 * scale), paddingHorizontal: 8 * scale },
      radio: { minHeight: Math.max(36, 52 * scale), paddingHorizontal: 14 * scale, paddingVertical: 12 * scale, gap: 8 * scale },
      preview: { padding: 12, gap: 8, borderRadius: 14 },
    },
    chat: {
      transcript: { paddingHorizontal: 12 * scale, paddingTop: 26, gap: 20 * scale },
      composerOuter: { paddingHorizontal: 12 * scale, paddingTop: 8 * scale },
      composerSurface: { paddingHorizontal: 12 * scale, paddingTop: 4 * scale, paddingBottom: 4 * scale },
      status: { gap: 8 * scale, paddingHorizontal: 12 * scale, paddingVertical: 2 * scale },
      actions: { minHeight: Math.max(36, 40 * scale), gap: 6 * scale },
      composerActionMargin: -2 * scale,
      input: { minHeight: 52 * controlScale, maxHeight: 104 * nativeDensityScale(padding) * controlScale },
      welcome: { paddingHorizontal: 24 * scale, paddingVertical: 16 * scale, gap: 16 * scale },
      compact: { paddingHorizontal: 10 * scale, gap: 12 * scale, height: 44 * controlScale },
      send: { target: 32 * scale, disc: 24 * scale, ghost: 16 * scale, hitSlop: Math.max(6, (44 - 32 * scale) / 2) },
    },
  };
}

/** Finite Web spacing-token map for existing Sheet/Select class contracts.
 * Never inspects inline styles, parses numeric values, expands custom properties,
 * or touches system geometry, radii, fonts and arbitrary px classes. */
export function nativeSheetSpacing(classes: string | null | undefined, density: ReturnType<typeof nativeLayoutDensity>) {
  const tokens = density.sheetSpacing;
  const known = (key: string): key is keyof typeof tokens => Object.prototype.hasOwnProperty.call(tokens, key);
  return (classes ?? '').split(/\s+/).filter(known).map(key => tokens[key]);
}
