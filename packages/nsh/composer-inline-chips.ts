import { referenceKinds, type NativeReference, type ReferenceKind } from './composer-references';
import { getDefaultTheme } from '../ui/src/lib/theme/themes';
import type { Theme } from '../ui/src/types/theme';
import { attachmentCitationRanges } from './composer-attachments';
import type { Attachment } from './model';

/** The Web composer's inline reference icons, drawn inside the trigger run. */
export type InlineChipIcon = 'file' | 'folder' | 'ai-agent' | 'book-open' | 'chat-thread' | 'file-image' | 'attachment-2';
export type InlineChipColors = { primary: string; skill: string };
export type NativeInlineChip = {
  /** UTF-16 offset of the reference trigger (`@`). The native bridge replaces it with the icon. */ start: number;
  /** UTF-16 end of the reference display. The label starts at `start + 1`. */ end: number;
  kind: ReferenceKind | 'attachment'; icon: InlineChipIcon;
  /** Opaque `#rrggbb`; the bridge never parses theme rules itself. */ color: string;
};
export type NativeInlineChipConfig = { ownerID: string; inputID: string; textLength: number; chips: NativeInlineChip[] };

const HEX = /^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i, RGB = /^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})(?:\s*[,/]\s*[\d.]+%?)?\s*\)$/i;
const ICONS: Record<ReferenceKind, InlineChipIcon> = { skill: 'book-open', session: 'chat-thread', agent: 'ai-agent', directory: 'folder', file: 'file' };
const channel = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
/** The native bridges take platform-neutral `#rrggbb`; CSS-only color functions fall back. */
export function inlineChipColor(value: unknown, fallback: string): string {
  const s = typeof value === 'string' ? value.trim() : '';
  if (HEX.test(s)) { const d = s.slice(1); return `#${d.length <= 4 ? d.slice(0, 3).replace(/./g, c => c + c) : d.slice(0, 6)}`.toLowerCase(); }
  const m = RGB.exec(s); return m ? `#${channel(+m[1])}${channel(+m[2])}${channel(+m[3])}` : inlineChipColor(fallback, '#000000');
}
const lighten = (color: string, percent: number) => { const base = inlineChipColor(color, '#000000').slice(1), step = Math.round(2.55 * percent); return `#${[0, 2, 4].map(i => channel(parseInt(base.slice(i, i + 2), 16) + step)).join('')}`; };
type ThemeShape = { metadata?: { variant?: string }; colors?: { chat?: { composerSkill?: string }; status?: { warning?: string } } };
/** Web `cssGenerator`'s Composer Skill color: the theme's value, else its warning (lit in dark). */
export function composerSkillColor(theme: ThemeShape | undefined, dark: boolean, fallback: string): string {
  const configured = theme?.colors?.chat?.composerSkill, warning = theme?.colors?.status?.warning;
  return typeof configured === 'string' && configured.trim() ? inlineChipColor(configured, fallback) : warning ? inlineChipColor(dark ? lighten(warning, 25) : warning, fallback) : inlineChipColor(fallback, '#000000');
}
/** Reference highlights use the Web palette; NSH primary is the neutral action-button color. */
export const referenceChipColors = (theme: Theme | undefined, dark: boolean): InlineChipColors => { const palette = theme ?? getDefaultTheme(dark), primary = palette.colors.primary.base; return { primary, skill: composerSkillColor(palette, dark, primary) }; };
export const inlineChipIcon = (kind: ReferenceKind): InlineChipIcon => ICONS[kind] ?? 'file';
/**
 * Projects durable sidecars into the only thing the native Input bridge needs:
 * the trigger and display ranges already stored in the logical draft. It never
 * changes text, selection, or reference ranges, so no visual placeholder can
 * leak into sends, drafts, or the reference keyboard.
 */
export function buildInlineChips(input: { references: readonly NativeReference[]; textLength: number; colors: InlineChipColors; text?: string; attachments?: readonly Attachment[] }): NativeInlineChip[] {
  const length = input.textLength; if (!Number.isInteger(length) || length < 0) return [];
  const primary = inlineChipColor(input.colors.primary, '#000000'), skill = inlineChipColor(input.colors.skill, primary), chips: NativeInlineChip[] = [];
  for (const r of [...input.references].sort((a, b) => a.start - b.start)) {
    if (chips.length === 64) break;
    if (!referenceKinds.includes(r.kind) || !Number.isInteger(r.start) || !Number.isInteger(r.end) || r.start < 0 || r.end <= r.start || r.end > length || r.display.length !== r.end - r.start || !r.display.startsWith('@') || (chips.length && r.start < chips.at(-1)!.end)) continue;
    chips.push({ start: r.start, end: r.end, kind: r.kind, icon: inlineChipIcon(r.kind), color: r.kind === 'skill' ? skill : primary });
  }
  if (!input.text || !input.attachments?.length) return chips;
  return [...chips, ...attachmentCitationRanges(input.text, input.attachments).filter(r => r.end <= length && !chips.some(c => c.start < r.end && c.end > r.start)).map(r => ({ ...r, color: primary }))].sort((a, b) => a.start - b.start).slice(0, 64);
}
export const buildInlineChipConfig = (input: { ownerID: string; inputID: string; textLength: number; references: readonly NativeReference[]; colors: InlineChipColors; text?: string; attachments?: readonly Attachment[] }): NativeInlineChipConfig => ({ ownerID: input.ownerID, inputID: input.inputID, textLength: Number.isInteger(input.textLength) ? input.textLength : 0, chips: buildInlineChips(input) });
