import { referenceKinds, type NativeReference, type ReferenceKind } from './composer-references';
import { getDefaultTheme } from '../ui/src/lib/theme/themes';
import type { Theme } from '../ui/src/types/theme';
import { attachmentCitationRanges } from './composer-attachments';
import { nativeAttachmentImage } from './attachment-presentation';
import { stripComposerTriggerIconSlot, stripComposerTriggerIconSlotsForPlainText } from '../ui/src/composer/inline-visual';
import type { Attachment } from './model';

/** The Web composer's inline reference icons, drawn inside the trigger run. */
export type InlineChipIcon = 'file' | 'folder' | 'ai-agent' | 'book-open' | 'chat-thread' | 'file-image' | 'attachment-2';
export type InlineChipColors = { primary: string; skill: string };
export type NativeInlineChip = {
  /** UTF-16 offset of the reference trigger (`@`). The native bridge replaces it with the icon. */ start: number;
  /** UTF-16 end of the reference display. The label starts at `start + 1`. */ end: number;
  kind: ReferenceKind | 'attachment'; icon: InlineChipIcon;
  /** Opaque `#rrggbb`; the bridge never parses theme rules itself. */ color: string;
  /** Optional bounded cache key (`agent:<seed>:<#rrggbb>`) for full-color native avatars. */ avatarKey?: string;
};
export type NativeInlineChipConfig = { ownerID: string; inputID: string; textLength: number; chips: NativeInlineChip[] };
export type InlineChipAvatarCache = { signature: string; avatars: Readonly<Record<string, string>> };

const HEX = /^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i, RGB = /^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})(?:\s*[,/]\s*[\d.]+%?)?\s*\)$/i;
const AVATAR_KEY = /^[a-zA-Z0-9:#._-]{1,80}$/;
const MAX_AVATAR_SVG_BYTES = 65_536;
export const EMPTY_INLINE_CHIP_AVATARS: Readonly<Record<string, string>> = Object.freeze({});
const isValidInlineChipAvatarKey = (value: unknown): value is string => typeof value === 'string' && AVATAR_KEY.test(value);
const ICONS: Record<ReferenceKind, InlineChipIcon> = { skill: 'book-open', session: 'chat-thread', agent: 'ai-agent', directory: 'folder', file: 'file', paste: 'file' };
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
export function buildInlineChips(input: {
  references: readonly NativeReference[];
  textLength: number;
  colors: InlineChipColors;
  text?: string;
  attachments?: readonly Attachment[];
  agentAvatarKey?: (name: string) => string | undefined;
}): NativeInlineChip[] {
  const length = input.textLength; if (!Number.isInteger(length) || length < 0) return [];
  const primary = inlineChipColor(input.colors.primary, '#000000'), skill = inlineChipColor(input.colors.skill, primary), chips: NativeInlineChip[] = [];
  for (const r of [...input.references].sort((a, b) => a.start - b.start)) {
    if (chips.length === 64) break;
    if (!referenceKinds.includes(r.kind) || !Number.isInteger(r.start) || !Number.isInteger(r.end) || r.start < 0 || r.end <= r.start || r.end > length || r.display.length !== r.end - r.start || !r.display.startsWith(r.kind === 'paste' ? '[' : '@') || (chips.length && r.start < chips.at(-1)!.end)) continue;
    const rawAvatarKey = r.kind === 'agent' && input.agentAvatarKey ? input.agentAvatarKey(r.value || r.label) : undefined;
    const avatarKey = isValidInlineChipAvatarKey(rawAvatarKey) ? rawAvatarKey : undefined;
    // Paste chips are tint-only on the native hosts: the whole `[...]` keeps its brackets and draws no icon.
    chips.push(r.kind === 'paste'
      ? { start: r.start, end: r.end, kind: 'paste', icon: 'file', color: primary }
      : { start: r.start, end: r.end, kind: r.kind, icon: inlineChipIcon(r.kind), color: r.kind === 'skill' ? skill : primary, ...(avatarKey ? { avatarKey } : {}) });
  }
  if (!input.text || !input.attachments?.length) return chips;
  return [...chips, ...attachmentCitationRanges(input.text, input.attachments).filter(r => r.end <= length && !chips.some(c => c.start < r.end && c.end > r.start)).map(r => ({ ...r, color: primary }))].sort((a, b) => a.start - b.start).slice(0, 64);
}
type PreviewPart = { label: string; icon?: InlineChipIcon; color?: string; quote?: boolean; overflow?: boolean };

/** Preserve UTF-16 ranges until after slicing. Only the collapsed row limits visible chips. */
export function compactComposerParts(text: string, references: readonly NativeReference[], attachments: readonly Attachment[], quotes: readonly string[], colors: InlineChipColors): PreviewPart[] {
  const chips = buildInlineChips({ text, textLength: text.length, references, attachments, colors });
  const label = (chip: NativeInlineChip) => chip.kind === 'paste' ? text.slice(chip.start, chip.end)
    : stripComposerTriggerIconSlot(text.slice(chip.start + 1, chip.kind === 'attachment' ? chip.end - 1 : chip.end));
  const cited = new Set(chips.filter(c => c.kind === 'attachment').map(c => label(c).trim().toLowerCase()));
  const detached = attachments.filter(file => !cited.has(file.name.trim().toLowerCase()));
  const parts: PreviewPart[] = [];
  const total = quotes.length + detached.length + chips.length;
  let shown = 0, cursor = 0;
  const addText = (end: number) => {
    const value = text.slice(cursor, end).trim();
    if (value) parts.push({ label: stripComposerTriggerIconSlotsForPlainText(value).replace(/[\r\n]+/g, ' ') });
  };
  for (const quote of quotes) {
    if (shown === 3) break;
    parts.push({ label: quote.replace(/\s+/g, ' '), quote: true });
    shown++;
  }
  for (const file of detached) {
    if (shown === 3) break;
    parts.push({ label: file.name, icon: nativeAttachmentImage(file) ? 'file-image' : 'attachment-2', color: colors.primary });
    shown++;
  }
  for (const chip of chips) {
    if (shown === 3) break;
    addText(chip.start);
    parts.push({ label: label(chip), icon: chip.kind === 'paste' ? undefined : chip.icon, color: chip.color });
    cursor = chip.end;
    shown++;
  }
  if (shown < total) parts.push({ label: `+${total - shown}`, overflow: true });
  else addText(text.length);
  return parts;
}

export const buildInlineChipConfig = (input: {
  ownerID: string;
  inputID: string;
  textLength: number;
  references: readonly NativeReference[];
  colors: InlineChipColors;
  text?: string;
  attachments?: readonly Attachment[];
  agentAvatarKey?: (name: string) => string | undefined;
}): NativeInlineChipConfig => ({ ownerID: input.ownerID, inputID: input.inputID, textLength: Number.isInteger(input.textLength) ? input.textLength : 0, chips: buildInlineChips(input) });

/**
 * Reconciles the SVG avatar map for desktop inline chips with reference stability.
 * When the set of active agent avatar keys has not changed across keystrokes,
 * the previous object reference is returned without invoking `resolveSvg`.
 */
export function reconcileInlineChipAvatars(
  previous: InlineChipAvatarCache,
  references: readonly NativeReference[],
  resolveKey: (name: string) => string | undefined,
  resolveSvg: (name: string) => string | undefined,
): InlineChipAvatarCache {
  const byKey = new Map<string, string>();
  for (const r of references) {
    if (r.kind !== 'agent') continue;
    const name = r.value || r.label;
    const key = resolveKey(name);
    if (!isValidInlineChipAvatarKey(key) || byKey.has(key)) continue;
    byKey.set(key, name);
    if (byKey.size === 64) break;
  }
  if (!byKey.size) {
    return previous.signature === '' ? previous : { signature: '', avatars: EMPTY_INLINE_CHIP_AVATARS };
  }
  const keys = [...byKey.keys()].sort();
  const signature = keys.join('\0');
  if (signature === previous.signature) return previous;
  const next: Record<string, string> = {};
  for (const key of keys) {
    const svg = previous.avatars[key] ?? resolveSvg(byKey.get(key)!);
    if (typeof svg === 'string' && svg.length > 0 && svg.length <= MAX_AVATAR_SVG_BYTES) next[key] = svg;
  }
  return { signature, avatars: next };
}
