import { assignImageAttachmentFilenames, findAttachmentCitationRanges } from '../ui/src/components/chat/attachmentCitations';
import { attachmentCitationDisplay, COMPOSER_TRIGGER_ICON_SLOT, stripComposerTriggerIconSlot } from '../ui/src/composer/inline-visual';
import { countUnicodeCodePoints } from '../ui/src/lib/unicodeMetrics';
import { DRAFT_COMPOSER_REFERENCE_LIMITS, draftComposerSkillIdTokenPattern } from '../ui/src/sync/input-draft-types';
import { attachmentCitationRanges } from './composer-attachments';
import { replaceNativeReferenceText, type NativeReference } from './composer-references';
import type { Attachment } from './model';

export type CopiedComposerPayload = {
  text: string;
  references: NativeReference[];
  files: Attachment[];
};

export type ComposerPasteResult = {
  text: string;
  references: NativeReference[];
  files: Attachment[];
  caret: number;
};

export type ComposerPasteOptions = {
  sessions?: readonly { id: string; title?: string }[];
  includeIconSlot?: boolean;
  /** Provides the chip label for long plain-text pastes; omitted means long pastes stay inline. */
  pastedTextLabel?: (index: number, count: number) => string;
};

/** Plain-text pastes longer than this collapse into a single `paste` chip. */
const PASTED_TEXT_CHIP_MIN_CHARS = 2000;

type StoredEntry = {
  matchText: string;
  payload: CopiedComposerPayload;
};

const MAX_RECENT_SNAPSHOTS = 12;
const REFERENCE_LIMIT = 64;

let explicitCopy: StoredEntry | null = null;
const recentSnapshots = new Map<string, StoredEntry>();

const normalizeLineEndings = (value: string): string => value.replace(/\r\n?/g, '\n');
const filenameKey = (name: string): string => name.trim().toLowerCase();
const stripScope = (ref: NativeReference): NativeReference => {
  const { scope: _scope, ...rest } = ref;
  return { ...rest };
};

/**
 * Strips reserved `\u2003` icon slots after `[` / `@` / `/` while shifting
 * reference offsets so `text.slice(r.start, r.end) === r.display` stays valid.
 */
function normalizePayloadSlots(
  rawText: string,
  rawReferences: readonly NativeReference[],
  rawFiles: readonly Attachment[],
): CopiedComposerPayload {
  const normalized = normalizeLineEndings(rawText);
  const refs = rawReferences
    .filter(r => r.start >= 0 && r.end <= rawText.length && r.end > r.start && rawText.slice(r.start, r.end) === r.display)
    .map(stripScope)
    .sort((a, b) => a.start - b.start);

  // Map UTF-16 offsets from rawText -> normalized (CRLF -> LF).
  const crlfMap = new Int32Array(rawText.length + 1);
  let outPos = 0;
  for (let i = 0; i < rawText.length; i++) {
    crlfMap[i] = outPos;
    if (rawText[i] === '\r' && rawText[i + 1] === '\n') continue;
    outPos++;
  }
  crlfMap[rawText.length] = outPos;

  const lfRefs = refs.map(r => {
    const start = crlfMap[r.start]!;
    const end = crlfMap[r.end]!;
    const display = normalized.slice(start, end);
    return { ...r, start, end, display };
  });

  // Strip `\u2003` slots immediately following `[`, `@`, `/` and build index map.
  const slotMap = new Int32Array(normalized.length + 1);
  let cleanText = '';
  for (let i = 0; i < normalized.length; i++) {
    slotMap[i] = cleanText.length;
    const ch = normalized[i]!;
    if (ch === COMPOSER_TRIGGER_ICON_SLOT && i > 0 && (normalized[i - 1] === '[' || normalized[i - 1] === '@' || normalized[i - 1] === '/')) {
      continue;
    }
    cleanText += ch;
  }
  slotMap[normalized.length] = cleanText.length;

  const cleanRefs = lfRefs
    .map(r => {
      const start = slotMap[r.start]!;
      const end = slotMap[r.end]!;
      const display = cleanText.slice(start, end);
      return { ...r, start, end, display };
    })
    .filter(r => r.end > r.start && (r.kind === 'paste' ? r.display.startsWith('[') : r.display.startsWith('@')));

  return {
    text: cleanText,
    references: cleanRefs,
    files: rawFiles.map(f => ({ ...f })),
  };
}

function stripSlotsForMatch(value: string): string {
  return normalizeLineEndings(value)
    .replaceAll(`[${COMPOSER_TRIGGER_ICON_SLOT}`, '[')
    .replaceAll(`@${COMPOSER_TRIGGER_ICON_SLOT}`, '@')
    .replaceAll(`/${COMPOSER_TRIGGER_ICON_SLOT}`, '/');
}

function slicePayload(payload: CopiedComposerPayload, start: number, end: number): CopiedComposerPayload {
  const from = Math.max(0, Math.min(payload.text.length, start));
  const to = Math.max(from, Math.min(payload.text.length, end));
  const text = payload.text.slice(from, to);
  const references = payload.references
    .filter(r => r.start >= from && r.end <= to)
    .map(r => ({ ...stripScope(r), start: r.start - from, end: r.end - from }));
  const citedRanges = attachmentCitationRanges(text, payload.files);
  const citedNames = new Set(
    citedRanges.map(r => filenameKey(stripComposerTriggerIconSlot(text.slice(r.start + 1, r.end - 1)))),
  );
  const files = payload.files.filter(f => f.kind !== 'contact' && citedNames.has(filenameKey(f.name))).map(f => ({ ...f }));
  return { text, references, files };
}

function clonePayload(payload: CopiedComposerPayload): CopiedComposerPayload {
  return {
    text: payload.text,
    references: payload.references.map(stripScope),
    files: payload.files.map(f => ({ ...f })),
  };
}

/**
 * Stashes the selected slice of a composer on explicit Copy/Cut (`Cmd+C`/`Cmd+X`)
 * so pasting into another dialog restores durable references and cited attachments.
 */
export function stashComposerCopy(
  text: string,
  references: readonly NativeReference[],
  files: readonly Attachment[],
  selection?: { start: number; end: number },
): void {
  const start = selection ? Math.max(0, Math.min(text.length, selection.start)) : 0;
  const end = selection ? Math.max(start, Math.min(text.length, selection.end)) : text.length;
  if (end <= start) {
    explicitCopy = null;
    return;
  }
  const rawSlice = text.slice(start, end);
  const sliceRefs = references
    .filter(r => r.start >= start && r.end <= end)
    .map(r => ({ ...stripScope(r), start: r.start - start, end: r.end - start }));
  const normalized = normalizePayloadSlots(rawSlice, sliceRefs, files);
  const sliced = slicePayload(normalized, 0, normalized.text.length);
  explicitCopy = sliced.references.length > 0 || sliced.files.length > 0
    ? { matchText: sliced.text, payload: sliced }
    : null;
}

/**
 * Stashes a copied sent user message whose clipboard text (`copiedText`) may keep
 * canonical `[skill:]` syntax while `restored` carries the structured composer chips.
 */
export function stashCopiedMessageForComposer(
  copiedText: string,
  restored: CopiedComposerPayload,
): void {
  const matchText = stripSlotsForMatch(copiedText);
  if (!matchText) {
    explicitCopy = null;
    return;
  }
  const normalized = normalizePayloadSlots(restored.text, restored.references, restored.files);
  const payload = slicePayload(normalized, 0, normalized.text.length);
  explicitCopy = payload.references.length > 0 || payload.files.length > 0
    ? { matchText, payload }
    : null;
}

/**
 * Tracks recent composer snapshots with chips/attachments so even menu-bar
 * `Edit -> Copy` (which does not emit `onKeyPress`) preserves chips on paste.
 */
export function rememberComposerSnapshot(
  ownerKey: string,
  text: string,
  references: readonly NativeReference[],
  files: readonly Attachment[],
): void {
  if (!ownerKey) return;
  if (!references.length && !files.length) {
    recentSnapshots.delete(ownerKey);
    return;
  }
  const normalized = normalizePayloadSlots(text, references, files);
  const cited = slicePayload(normalized, 0, normalized.text.length);
  if (!cited.references.length && !cited.files.length) {
    recentSnapshots.delete(ownerKey);
    return;
  }
  recentSnapshots.delete(ownerKey);
  recentSnapshots.set(ownerKey, { matchText: normalized.text, payload: { text: normalized.text, references: normalized.references, files: cited.files } });
  while (recentSnapshots.size > MAX_RECENT_SNAPSHOTS) {
    const oldest = recentSnapshots.keys().next().value;
    if (oldest === undefined) break;
    recentSnapshots.delete(oldest);
  }
}

/** Test-only reset for isolated unit tests. */
export function clearComposerClipboardForTest(): void {
  explicitCopy = null;
  recentSnapshots.clear();
}

function materializeCanonicalPaste(
  rawText: string,
  sessions?: readonly { id: string; title?: string }[],
): CopiedComposerPayload | null {
  const source = normalizeLineEndings(rawText);
  type Replacement = { start: number; end: number; reference: Omit<NativeReference, 'start' | 'end' | 'display'> };
  const replacements: Replacement[] = [];
  for (const match of source.matchAll(draftComposerSkillIdTokenPattern())) {
    const skill = match[1]!;
    replacements.push({
      start: match.index,
      end: match.index + match[0].length,
      reference: { kind: 'skill', value: skill, label: skill },
    });
  }
  const titleOf = (id: string) => sessions?.find(s => s.id === id)?.title?.trim() || id;
  for (const match of source.matchAll(/(^|[\s([{])@session:([A-Za-z0-9_-]+)(?=$|[\s)\]},.!?;:])/g)) {
    const lead = match[1] ?? '';
    const id = match[2]!;
    const start = match.index + lead.length;
    const end = start + `@session:${id}`.length;
    if (replacements.some(r => r.start < end && r.end > start)) continue;
    const label = titleOf(id);
    replacements.push({
      start,
      end,
      reference: { kind: 'session', value: id, label },
    });
  }
  if (!replacements.length) return null;
  replacements.sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  const references: NativeReference[] = [];
  for (const item of replacements) {
    if (item.start < cursor || references.length >= REFERENCE_LIMIT) continue;
    const display = `@${item.reference.label}`;
    out += source.slice(cursor, item.start);
    references.push({ ...item.reference, start: out.length, end: out.length + display.length, display });
    out += display;
    cursor = item.end;
  }
  out += source.slice(cursor);
  return references.length ? { text: out, references, files: [] } : null;
}

function resolveComposerPaste(
  pastedText: string,
  options?: Pick<ComposerPasteOptions, 'sessions'>,
): CopiedComposerPayload | null {
  const needle = stripSlotsForMatch(pastedText);
  if (!needle) return null;

  if (explicitCopy && explicitCopy.matchText === needle) {
    return clonePayload(explicitCopy.payload);
  }

  const entries = [...recentSnapshots.values()].reverse();
  // Prefer exact full-draft match before substring match.
  for (const entry of entries) {
    if (entry.matchText === needle) return clonePayload(entry.payload);
  }
  for (const entry of entries) {
    let from = 0;
    while (from < entry.matchText.length) {
      const idx = entry.matchText.indexOf(needle, from);
      if (idx < 0) break;
      const sliced = slicePayload(entry.payload, idx, idx + needle.length);
      if (sliced.references.length > 0 || sliced.files.length > 0) return sliced;
      from = idx + 1;
    }
  }

  return materializeCanonicalPaste(pastedText, options?.sessions);
}

function collapseLongPaste(
  pastedText: string,
  target: { text: string; references: readonly NativeReference[]; selection: { start: number; end: number } },
  options?: ComposerPasteOptions,
): CopiedComposerPayload | null {
  if (!options?.pastedTextLabel || pastedText.length <= PASTED_TEXT_CHIP_MIN_CHARS) return null;
  const value = normalizeLineEndings(pastedText);
  const limits = DRAFT_COMPOSER_REFERENCE_LIMITS;
  const existing = target.references.filter(r => r.kind === 'paste');
  const total = existing.reduce((sum, r) => sum + r.value.length, 0);
  if (value.length > limits.pastePayloadLength || total + value.length > limits.totalPastePayloadLength || target.references.length >= REFERENCE_LIMIT) return null;
  const start = Math.max(0, Math.min(target.text.length, target.selection.start));
  const end = Math.max(start, Math.min(target.text.length, target.selection.end));
  const label = options.pastedTextLabel(existing.length + 1, countUnicodeCodePoints(value));
  const display = `[${label}]`;
  const lead = start > 0 && !/\s/.test(target.text[start - 1] ?? '') ? ' ' : '';
  const trail = end === target.text.length || !/\s/.test(target.text[end] ?? '') ? ' ' : '';
  const refStart = lead.length;
  return {
    text: `${lead}${display}${trail}`,
    references: [{ kind: 'paste', value, label, display, start: refStart, end: refStart + display.length }],
    files: [],
  };
}

function uniqueAttachmentName(file: Attachment, existingNames: Set<string>): string {
  const original = file.name.replace(/[\[\]\u2003]/g, '-').trim() || 'attachment';
  if (!existingNames.has(filenameKey(original))) return original;
  if (file.mime.startsWith('image/')) {
    return assignImageAttachmentFilenames([{ name: original, type: file.mime }], [...existingNames])[0]!;
  }
  const dot = original.lastIndexOf('.');
  const split = dot > 0 ? dot : original.length;
  for (let suffix = 2; ; suffix++) {
    const candidate = `${original.slice(0, split)}-${suffix}${original.slice(split)}`;
    if (!existingNames.has(filenameKey(candidate))) return candidate;
  }
}

function rewriteCitationTokens(
  payload: CopiedComposerPayload,
  renameMap: ReadonlyMap<string, string>,
  includeIconSlot: boolean,
): CopiedComposerPayload {
  const names = [...renameMap.keys()];
  if (!names.length || !payload.text.includes('[')) return payload;
  const ranges = findAttachmentCitationRanges(payload.text, names);
  if (!ranges.length) return payload;
  let out = '';
  let cursor = 0;
  let refs = payload.references.map(stripScope);
  let delta = 0;
  for (const range of ranges) {
    const rawInner = stripComposerTriggerIconSlot(payload.text.slice(range.start + 1, range.end - 1));
    const nextName = renameMap.get(filenameKey(rawInner));
    if (!nextName) continue;
    const replacement = includeIconSlot ? attachmentCitationDisplay(nextName) : `[${nextName}]`;
    const shiftedStart = range.start + delta;
    const shiftedEnd = range.end + delta;
    out += payload.text.slice(cursor, range.start) + replacement;
    const stepDelta = replacement.length - (range.end - range.start);
    if (stepDelta !== 0) {
      refs = refs.flatMap(r => {
        if (r.end <= shiftedStart) return [r];
        if (r.start >= shiftedEnd) return [{ ...r, start: r.start + stepDelta, end: r.end + stepDelta }];
        return [];
      });
      delta += stepDelta;
    }
    cursor = range.end;
  }
  out += payload.text.slice(cursor);
  return { ...payload, text: out, references: refs };
}

/**
 * Applies a pasted text string onto a target composer state, restoring copied
 * chips (`@agent`, `@session`, `@skill`, `@file`, `@directory`, `[attachment]`)
 * or canonical tokens (`[skill:x]`, `@session:id`). Returns `null` for plain text.
 */
export function applyComposerPaste(
  target: {
    text: string;
    references: readonly NativeReference[];
    files: readonly Attachment[];
    selection: { start: number; end: number };
  },
  pastedText: string,
  options?: ComposerPasteOptions,
): ComposerPasteResult | null {
  let payload = resolveComposerPaste(pastedText, options) ?? collapseLongPaste(pastedText, target, options);
  if (!payload) return null;

  const includeIconSlot = options?.includeIconSlot === true;
  const mergedFiles = target.files.map(f => ({ ...f }));
  const existingNames = new Set(mergedFiles.filter(f => f.kind !== 'contact').map(f => filenameKey(f.name)));
  const renameMap = new Map<string, string>();

  for (const file of payload.files) {
    if (file.kind === 'contact') continue;
    const sameExisting = mergedFiles.find(existing => existing.kind !== 'contact' && existing.uri === file.uri);
    if (sameExisting) {
      renameMap.set(filenameKey(file.name), sameExisting.name);
      continue;
    }
    const assigned = uniqueAttachmentName(file, existingNames);
    existingNames.add(filenameKey(assigned));
    renameMap.set(filenameKey(file.name), assigned);
    mergedFiles.push({ ...file, name: assigned });
  }

  payload = rewriteCitationTokens(payload, renameMap, includeIconSlot);

  const start = Math.max(0, Math.min(target.text.length, target.selection.start));
  const end = Math.max(start, Math.min(target.text.length, target.selection.end));
  const rebased = replaceNativeReferenceText(
    { text: target.text, references: target.references.map(stripScope) },
    start,
    end,
    payload.text,
  );
  const shiftedPasted = payload.references
    .map(r => ({ ...stripScope(r), start: r.start + start, end: r.end + start }))
    .filter(r => r.start >= 0 && r.end <= rebased.text.length && rebased.text.slice(r.start, r.end) === r.display);

  const combined: NativeReference[] = [];
  for (const ref of [...rebased.references, ...shiftedPasted].sort((a, b) => a.start - b.start)) {
    if (combined.length >= REFERENCE_LIMIT) break;
    if (combined.length && ref.start < combined.at(-1)!.end) continue;
    combined.push(ref);
  }

  return {
    text: rebased.text,
    references: combined,
    files: mergedFiles,
    caret: start + payload.text.length,
  };
}

/**
 * Fallback paste detector for `onChange`-only inputs (mobile iOS/Android) where
 * native paste does not emit a separate `onPaste` event. Bails out in O(1) on
 * single-character typing so keystroke latency is unaffected.
 */
export function applyComposerPasteFromChange(
  previous: {
    text: string;
    references: readonly NativeReference[];
    files: readonly Attachment[];
  },
  nextText: string,
  options?: ComposerPasteOptions,
): ComposerPasteResult | null {
  if (nextText.length - previous.text.length < 2) return null;
  let start = 0;
  let oldEnd = previous.text.length;
  let newEnd = nextText.length;
  while (start < oldEnd && start < newEnd && previous.text[start] === nextText[start]) start++;
  while (oldEnd > start && newEnd > start && previous.text[oldEnd - 1] === nextText[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const inserted = nextText.slice(start, newEnd);
  if (inserted.length < 2) return null;
  return applyComposerPaste(
    { ...previous, selection: { start, end: oldEnd } },
    inserted,
    options,
  );
}
