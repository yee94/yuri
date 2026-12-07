/** Web applyPadding uses sqrt(percent / 100); fonts, px and environment geometry
 * are separate owners. These are explicit layout consumers, never a style walker. */
export function nativePadding(value: unknown): number {
  if (value === undefined) return 100;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 50 || value > 200) throw new Error('Invalid Host padding scale');
  return Math.round(value);
}

export const nativeControlScale = 1.06;

export function nativeDensityScale(padding = 100, os?: string): number {
  return Math.sqrt(padding / 100) * (os === 'ios' ? nativeControlScale : 1);
}

export function nativeLayoutDensity(padding = 100, os?: string) {
  const desktop = os === 'macos' || os === 'windows' || os === 'linux';
  const scale = nativeDensityScale(padding, os);
  const controlScale = os === 'ios' || os === 'android' ? nativeControlScale : 1;
  const settingsPageGap = desktop ? 16 : 20 * controlScale;
  // Mobile Settings uses literal rem tokens except the row minimum, which opts into --padding-scale.
  const settingsPage = desktop
    ? { paddingHorizontal: 24, paddingTop: 14, paddingBottom: 24, gap: settingsPageGap }
    : { paddingHorizontal: 18, paddingTop: 12 * scale, paddingBottom: 24, gap: settingsPageGap };
  return {
    scale,
    pages: {
      settings: settingsPage,
      settingsEntity: { paddingHorizontal: 18 + 12 * scale, paddingTop: 12 * scale, paddingBottom: 12 * scale, gap: settingsPageGap },
      settingsHome: { paddingHorizontal: 18, paddingTop: 16, gap: settingsPageGap },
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
      action: desktop
        ? { minHeight: 32, paddingHorizontal: 12, paddingVertical: 6 }
        : { minHeight: Math.max(44, 44 * scale), paddingHorizontal: 16 * scale, paddingVertical: 12 * scale },
      quiet: desktop
        ? { minHeight: 30, paddingHorizontal: 10, paddingVertical: 5 }
        : { minHeight: Math.max(44, 44 * scale), paddingHorizontal: 12 * scale, paddingVertical: 8 * scale },
      worktree: desktop
        ? { minHeight: 34 }
        : { minHeight: Math.max(44, 56 * scale) },
      session: desktop
        ? { minHeight: 32, paddingHorizontal: 10, paddingVertical: 6, gap: 6 }
        : { minHeight: Math.max(36, 48 * scale), paddingHorizontal: 12 * scale, paddingVertical: 12 * scale, gap: 8 * scale },
      rowGap: { gap: 4 * scale },
      historyCard: { padding: 16 * scale, gap: 8 * scale },
      readAction: desktop
        ? { minHeight: 32, padding: 8, gap: 6 }
        : { minHeight: 44, padding: 12 * scale, gap: 8 * scale },
      taskRow: desktop
        ? { minHeight: 34, paddingVertical: 6, gap: 4 }
        : { minHeight: Math.max(44, 56 * scale), paddingVertical: 8 * scale, gap: 4 * scale },
      optionRow: desktop
        ? { minHeight: 36, paddingHorizontal: 10, paddingVertical: 8, gap: 8 }
        : { minHeight: Math.max(44, 56 * scale), paddingHorizontal: 12 * scale, paddingVertical: 12 * scale, gap: 12 * scale },
    },
    select: desktop
      ? {
          content: { padding: 6, gap: 4 }, header: { gap: 4 },
          group: { paddingHorizontal: 8, paddingVertical: 4 },
          item: { minHeight: 30, paddingHorizontal: 8 },
          compactItem: { minHeight: 28 },
          label: { gap: 6 },
        }
      : {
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
      page: { ...settingsPage, paddingTop: desktop ? 14 : 12 },
      group: { gap: desktop ? 6 : 8 * controlScale },
      groupCaption: { paddingHorizontal: desktop ? 4 : 8 },
      groupMaterial: { borderRadius: desktop ? 10 : 16, borderWidth: 1 },
      actionHeader: { gap: desktop ? 8 : 12, paddingVertical: desktop ? 8 : 12 },
      actionCluster: { gap: desktop ? 6 : 8, maxWidth: '70%' as const },
      row: desktop
        ? { minHeight: 40, paddingHorizontal: 14, paddingVertical: 8, gap: 6 }
        : { minHeight: Math.max(36, 52 * scale), paddingHorizontal: 14, paddingVertical: 11 * controlScale, gap: 8 * controlScale },
      rowColumns: { gap: desktop ? 8 : 10 },
      rowCopy: { gap: 2, maxWidth: 360 },
      rowValue: { gap: desktop ? 6 : 8 },
      rowValueLimit: 320,
      dividerWidth: 1,
      control: desktop
        ? { minHeight: 28, paddingHorizontal: 8, borderRadius: 6, gap: 6 }
        : { minHeight: 36 * controlScale, paddingHorizontal: 8 * controlScale, borderRadius: 10, gap: 8 * controlScale },
      inputWidth: 160,
      multiline: { minHeight: desktop ? 120 : 160, paddingHorizontal: 10, paddingVertical: 8, borderRadius: desktop ? 8 : 10 },
      switchTrack: { padding: desktop ? 2 : 3, gap: 2, borderRadius: desktop ? 8 : 10 },
      switchOption: desktop
        ? { minWidth: 38, minHeight: 24, paddingHorizontal: 8, borderRadius: 6 }
        : { minWidth: 44 * controlScale, minHeight: 36 * controlScale, paddingHorizontal: 8, borderRadius: 7 },
      section: { gap: desktop ? 6 : 8 * scale }, label: { paddingHorizontal: 4 * scale },
      card: { padding: desktop ? 12 : 16 * scale, gap: desktop ? 8 : 12 * scale },
      field: desktop
        ? { minHeight: 32, paddingHorizontal: 10, paddingVertical: 6 }
        : { minHeight: Math.max(44, 48 * scale), paddingHorizontal: 12 * scale, paddingVertical: 12 * scale },
      popup: { padding: desktop ? 6 : 12 * scale },
      toggle: desktop
        ? { minHeight: 32, gap: 10 }
        : { minHeight: Math.max(44, 48 * scale), gap: 12 * scale },
      choiceLabel: { paddingHorizontal: desktop ? 4 : 8 * scale }, options: { gap: desktop ? 8 : 12 * scale },
      option: { padding: desktop ? 8 : 12 * scale, gap: 4 * scale, minHeight: desktop ? 30 : 36 },
      transport: { paddingHorizontal: desktop ? 12 : 14 * scale, paddingVertical: desktop ? 8 : 12 * scale, gap: 8 * scale },
      chips: { gap: 4 * scale }, chip: { minHeight: desktop ? 26 : Math.max(36, 36 * scale), paddingHorizontal: 8 * scale },
      radio: desktop
        ? { minHeight: 36, paddingHorizontal: 12, paddingVertical: 8, gap: 6 }
        : { minHeight: Math.max(36, 52 * scale), paddingHorizontal: 14 * scale, paddingVertical: 12 * scale, gap: 8 * scale },
      preview: { marginTop: 8 * scale, padding: 8 * scale, gap: 6 * scale },
    },
    chat: {
      transcript: { paddingHorizontal: 12 * scale, paddingTop: 26, gap: 20 * scale },
      composerOuter: { paddingHorizontal: 12 * scale, paddingTop: 8 * scale },
      composerSurface: { paddingHorizontal: 12 * scale, paddingTop: 4 * scale, paddingBottom: 4 * scale },
      status: { gap: 8 * scale, paddingHorizontal: 12 * scale, paddingVertical: 2 * scale },
      actions: desktop
        ? { minHeight: 30, gap: 6 }
        : { minHeight: Math.max(36, 40 * scale), gap: 6 * scale },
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
