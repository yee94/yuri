import type { TextStyle } from 'nsh';
import { getDefaultTheme, getThemeById } from '../ui/src/lib/theme/themes';

// FileMentionAutocomplete: mx-1.5, px-3, gap-2, size-5 icon well, size-3.5 glyph,
// py-1.5 and mobile min-h-11. iOS mobile.css fixes labels at 14px and micro at 13px.
export const referenceRowDensity = { marginHorizontal: 6, paddingHorizontal: 12, paddingVertical: 6, gap: 8, iconWell: 20, icon: 14, minHeight: 44, panelPadding: 4, panelBorder: 1, maxPanelHeight: 320, viewportRatio: 0.4, softMinHeight: 120 } as const;
export const referenceTitleStyle = { fontSize: 14, lineHeight: 21, fontWeight: '600' } as const;
export const referenceDescriptionStyle = { fontSize: 13, lineHeight: 19.5, fontWeight: '400' } as const;
export const referenceRowClass = (selected: boolean): string => selected ? 'rounded-lg active:bg-accent bg-foreground/12' : 'rounded-lg active:bg-accent';
export type ReferenceQuerySpan = { text: string; matched: boolean };

/** Literal, case-insensitive, non-overlapping matches, matching autocompleteQueryHighlight.tsx. */
export function referenceQuerySpans(value: string, query: string): ReferenceQuerySpan[] {
  const needle = query.trim().toLowerCase(), normalized = value.toLowerCase();
  if (!needle || !normalized.includes(needle)) return [{ text: value, matched: false }];
  const spans: ReferenceQuerySpan[] = [];
  for (let cursor = 0, match = normalized.indexOf(needle); ; match = normalized.indexOf(needle, cursor)) {
    if (match === -1) { if (cursor < value.length) spans.push({ text: value.slice(cursor), matched: false }); return spans; }
    if (match > cursor) spans.push({ text: value.slice(cursor, match), matched: false });
    spans.push({ text: value.slice(match, cursor = match + needle.length), matched: true });
  }
}

/** Highlight is color only; title/description weight and paragraph metrics remain inherited. */
export const referenceQuerySpanStyle = (matched: boolean, color: string): TextStyle | undefined => matched ? { color } : undefined;

/** The canonical Web palette, not NSH's deliberately neutral primary button token. */
export const referenceHighlightColor = (variables: Readonly<Record<string, string>> | undefined, themeID: string | undefined, dark: boolean): string =>
  variables?.['primary-base'] || (themeID ? getThemeById(themeID)?.colors.primary.base : undefined) || getDefaultTheme(dark).colors.primary.base;

export function referencePanelMetrics(rows: readonly { presentation: { subtitle?: string } }[], viewportHeight: number, availableHeight: number = referenceRowDensity.maxPanelHeight) {
  if (!rows.length) return { panelHeight: 0, listHeight: 0 };
  const d = referenceRowDensity, viewportCap = Math.floor((Number.isFinite(viewportHeight) ? Math.max(0, viewportHeight) : 0) * d.viewportRatio);
  const available = Number.isFinite(availableHeight) ? Math.max(0, Math.min(d.maxPanelHeight, availableHeight)) : 0;
  // Same soft floor as computeMobileAutocompleteMaxHeight: never exceed the owner budget.
  const cap = available >= d.softMinHeight ? Math.min(available, Math.max(d.softMinHeight, viewportCap)) : Math.min(available, viewportCap);
  const chrome = 2 * (d.panelPadding + d.panelBorder);
  const content = rows.reduce((h, row) => h + Math.max(d.minHeight, 2 * d.paddingVertical + referenceTitleStyle.lineHeight + (row.presentation.subtitle ? referenceDescriptionStyle.lineHeight : 0)), 0);
  const panelHeight = Math.min(cap, content + chrome);
  return { panelHeight, listHeight: Math.max(0, panelHeight - chrome) };
}
