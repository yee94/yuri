import { assignImageAttachmentFilenames, collectDetachedAttachmentFilenames, findAttachmentCitationRanges } from '../ui/src/components/chat/attachmentCitations';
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
  seq: number;
};

const MAX_RECENT_SNAPSHOTS = 12;
const MAX_ARCHIVED_SNAPSHOTS = 16;
const MAX_KNOWN_ATTACHMENT_PATHS = 64;
const REFERENCE_LIMIT = 64;
const PROMPT_ATTACHMENT_IMAGE_PATH = /(?:^|[\\/])(?:yuri-)?prompt-attachments[\\/](?:[0-9a-f]{2}[\\/])?([^\\/]+)\.(png|jpe?g|gif|webp|avif|bmp|heic|heif|tiff?)$/i;
const HASH_BASENAME = /^[0-9a-f]{64}$/i;
const PRIVATE_VAR_PREFIX = /^\/private(?=\/var\/)/i;
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  webp: 'image/webp',
};

let nextSeq = 0;
let explicitCopy: StoredEntry | null = null;
const recentSnapshots = new Map<string, StoredEntry>();
const archivedSnapshots: StoredEntry[] = [];
const knownAttachmentPaths = new Map<string, Attachment>();

const normalizeLineEndings = (value: string): string => value.replace(/\r\n?/g, '\n');
const filenameKey = (name: string): string => name.trim().normalize('NFC').toLowerCase();
const normalizePathKey = (value: string): string => value.trim().replaceAll('\\', '/').toLowerCase();
const pathLookupKeys = (rawPath: string): string[] => {
  const normalized = normalizePathKey(rawPath);
  if (!normalized) return [];
  if (PRIVATE_VAR_PREFIX.test(normalized)) return [normalized, normalized.slice('/private'.length)];
  if (normalized.startsWith('/var/')) return [normalized, `/private${normalized}`];
  return [normalized];
};
const isAbsolutePath = (value: string): boolean =>
  value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
const hasUnsafePathSegments = (rawPath: string): boolean =>
  /[\x00-\x1f\x7f]/.test(rawPath) || rawPath.replaceAll('\\', '/').split('/').includes('..');
const FILE_URI_PREFIX = 'file://';
const fileUriFromAbsolutePath = (rawPath: string): string => {
  const normalized = rawPath.replaceAll('\\', '/');
  const encoded = normalized.split('/').map(segment => (/^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment))).join('/');
  return /^[A-Za-z]:/.test(normalized) ? `${FILE_URI_PREFIX}/${encoded}` : `${FILE_URI_PREFIX}${encoded}`;
};
const extractPathFromAttachmentUri = (uri: string): string | undefined => {
  const trimmed = uri.trim();
  if (/^file:[/]{2}/i.test(trimmed)) {
    try {
      let rest = trimmed.slice('file://'.length);
      if (/^localhost\//i.test(rest)) rest = rest.slice('localhost'.length);
      const decoded = decodeURIComponent(rest).replace(/^\/(?=[A-Za-z]:\/)/, '');
      if (decoded && !/[[\]\r\n]/.test(decoded)) return decoded;
    } catch {
      return undefined;
    }
    return undefined;
  }
  const serveMatch = /(?:^|\/)api\/fs\/serve\?([^#]+)/i.exec(trimmed);
  if (serveMatch) {
    for (const entry of serveMatch[1]!.split('&')) {
      const eq = entry.indexOf('=');
      if (eq < 0 || entry.slice(0, eq) !== 'path') continue;
      try {
        const decoded = decodeURIComponent(entry.slice(eq + 1).replace(/\+/g, ' '));
        if (decoded && !/[[\]\r\n]/.test(decoded)) return decoded;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
};
const registerKnownAttachmentPath = (rawPath: string, file: Attachment): void => {
  if (file.kind === 'contact') return;
  for (const key of pathLookupKeys(rawPath)) {
    knownAttachmentPaths.delete(key);
    knownAttachmentPaths.set(key, { ...file });
  }
  while (knownAttachmentPaths.size > MAX_KNOWN_ATTACHMENT_PATHS) {
    const oldest = knownAttachmentPaths.keys().next().value;
    if (oldest === undefined) break;
    knownAttachmentPaths.delete(oldest);
  }
};
const lookupKnownAttachmentPath = (rawPath: string): Attachment | undefined => {
  for (const key of pathLookupKeys(rawPath)) {
    const found = knownAttachmentPaths.get(key);
    if (found) return found;
  }
  return undefined;
};
const rememberAttachmentPathHints = (rawText: string, files: readonly Attachment[]): void => {
  const nonContact = files.filter(f => f.kind !== 'contact');
  if (!nonContact.length) return;
  const matched = new Set<Attachment>();
  for (const file of nonContact) {
    const filePath = extractPathFromAttachmentUri(file.uri);
    if (filePath) {
      registerKnownAttachmentPath(filePath, file);
      matched.add(file);
    }
  }
  if (!rawText.includes('[')) return;
  const uncitedImages = nonContact.filter(f => !matched.has(f) && f.mime.startsWith('image/'));
  if (!uncitedImages.length) return;
  let cursor = 0;
  while (cursor < rawText.length && uncitedImages.length > 0) {
    const start = rawText.indexOf('[', cursor);
    if (start < 0) break;
    const end = rawText.indexOf(']', start + 1);
    if (end < 0) break;
    cursor = end + 1;
    if (rawText[end + 1] === '(') continue;
    const inner = stripComposerTriggerIconSlot(rawText.slice(start + 1, end)).trim();
    if (!inner || !PROMPT_ATTACHMENT_IMAGE_PATH.test(inner) || lookupKnownAttachmentPath(inner)) continue;
    const ext = PROMPT_ATTACHMENT_IMAGE_PATH.exec(inner)?.[2]?.toLowerCase() ?? '';
    let idx = ext ? uncitedImages.findIndex(f => f.name.toLowerCase().endsWith(`.${ext}`)) : -1;
    if (idx < 0) idx = 0;
    const chosen = uncitedImages.splice(idx, 1)[0];
    if (chosen) registerKnownAttachmentPath(inner, chosen);
  }
};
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
    ? { matchText: sliced.text, payload: sliced, seq: ++nextSeq }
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
  rememberAttachmentPathHints(matchText, payload.files);
  if (payload.references.length > 0 || payload.files.length > 0) {
    explicitCopy = { matchText, payload, seq: ++nextSeq };
    rememberComposerSnapshot(`copied:${matchText.slice(0, 64)}`, payload.text, payload.references, payload.files);
  } else {
    explicitCopy = null;
  }
}

/**
 * Remembers a sent user message's restored chips and attachment path hints on
 * text selection so native `Cmd+C` -> `Cmd+V` (full or partial) restores image
 * chips, attachments, and `@` references without requiring the Copy button.
 */
export function rememberSentMessageSnapshot(
  ownerKey: string,
  rawText: string,
  restored: CopiedComposerPayload,
): void {
  if (!ownerKey) return;
  const normalized = normalizePayloadSlots(restored.text, restored.references, restored.files);
  const payload = slicePayload(normalized, 0, normalized.text.length);
  rememberAttachmentPathHints(stripSlotsForMatch(rawText), payload.files);
  if (payload.references.length > 0 || payload.files.length > 0) {
    rememberComposerSnapshot(ownerKey, payload.text, payload.references, payload.files);
  }
}

const entryHasAttachmentUri = (entry: StoredEntry, uri: string): boolean =>
  entry.payload.files.some(file => file.kind !== 'contact' && file.uri === uri);

/**
 * Whether the active explicit Copy/Cut payload or a recently cut/cleared composer
 * snapshot still references a staged attachment URI.
 */
export function isAttachmentUriInComposerClipboard(uri: string): boolean {
  if (!uri) return false;
  if (explicitCopy && entryHasAttachmentUri(explicitCopy, uri)) return true;
  return archivedSnapshots.some(entry => entryHasAttachmentUri(entry, uri));
}

/**
 * Drops a staged attachment URI from archived cut/clear snapshots when the user
 * explicitly removes the attachment card (so uncopied temp files can still be
 * reclaimed without disturbing an active explicit `Cmd+C`/`Cmd+X` copy).
 */
export function forgetAttachmentUriFromComposerClipboard(uri: string): void {
  if (!uri) return;
  for (let i = archivedSnapshots.length - 1; i >= 0; i--) {
    const entry = archivedSnapshots[i]!;
    if (!entryHasAttachmentUri(entry, uri)) continue;
    const remainingFiles = entry.payload.files.filter(f => f.kind === 'contact' || f.uri !== uri);
    if (remainingFiles.length === 0 && entry.payload.references.length === 0) {
      archivedSnapshots.splice(i, 1);
    } else {
      archivedSnapshots[i] = {
        ...entry,
        payload: { ...entry.payload, files: remainingFiles },
      };
    }
  }
}

function snapshotSignature(entry: StoredEntry): string {
  const files = entry.payload.files
    .map(f => (f.kind === 'contact' ? `c:${f.attachmentID}` : `f:${f.name}:${f.uri}`))
    .join('\0');
  const refs = entry.payload.references
    .map(r => `${r.kind}:${r.value}:${r.start}:${r.end}`)
    .join('\0');
  return `${entry.matchText}\x01${files}\x01${refs}`;
}

function snapshotCoveredBy(prev: StoredEntry, next: StoredEntry): boolean {
  if (!next.matchText.includes(prev.matchText)) return false;
  for (const file of prev.payload.files) {
    if (file.kind === 'contact') continue;
    if (!next.payload.files.some(other => other.kind !== 'contact' && other.uri === file.uri && filenameKey(other.name) === filenameKey(file.name))) {
      return false;
    }
  }
  for (const ref of prev.payload.references) {
    if (!next.payload.references.some(other => other.kind === ref.kind && other.value === ref.value && other.display === ref.display)) {
      return false;
    }
  }
  return true;
}

function archiveSnapshot(entry: StoredEntry): void {
  if (entry.payload.references.length === 0 && entry.payload.files.length === 0) return;
  const sig = snapshotSignature(entry);
  for (let i = archivedSnapshots.length - 1; i >= 0; i--) {
    if (snapshotSignature(archivedSnapshots[i]!) === sig) {
      archivedSnapshots.splice(i, 1);
    }
  }
  archivedSnapshots.push({
    matchText: entry.matchText,
    payload: clonePayload(entry.payload),
    seq: entry.seq,
  });
  while (archivedSnapshots.length > MAX_ARCHIVED_SNAPSHOTS) {
    archivedSnapshots.shift();
  }
}

/**
 * Tracks recent composer snapshots with chips/attachments so even menu-bar
 * `Edit -> Copy` / `Edit -> Cut` (which do not emit `onKeyPress` on macOS)
 * preserve chips and staged attachments on paste into another dialog.
 */
export function rememberComposerSnapshot(
  ownerKey: string,
  text: string,
  references: readonly NativeReference[],
  files: readonly Attachment[],
  options?: { archivePrevious?: boolean },
): void {
  if (!ownerKey) return;
  const prev = recentSnapshots.get(ownerKey);
  const archivePrevious = options?.archivePrevious !== false;
  if (!references.length && !files.length) {
    if (prev && archivePrevious) archiveSnapshot(prev);
    recentSnapshots.delete(ownerKey);
    return;
  }
  const normalized = normalizePayloadSlots(text, references, files);
  const cited = slicePayload(normalized, 0, normalized.text.length);
  if (!cited.references.length && !cited.files.length) {
    if (prev && archivePrevious) archiveSnapshot(prev);
    recentSnapshots.delete(ownerKey);
    return;
  }
  const next: StoredEntry = {
    matchText: normalized.text,
    payload: { text: normalized.text, references: normalized.references, files: cited.files },
    seq: ++nextSeq,
  };
  if (prev && archivePrevious && !snapshotCoveredBy(prev, next)) {
    archiveSnapshot(prev);
  }
  recentSnapshots.delete(ownerKey);
  recentSnapshots.set(ownerKey, next);
  while (recentSnapshots.size > MAX_RECENT_SNAPSHOTS) {
    const oldest = recentSnapshots.keys().next().value;
    if (oldest === undefined) break;
    recentSnapshots.delete(oldest);
  }
}

/** Test-only reset for isolated unit tests. */
export function clearComposerClipboardForTest(): void {
  nextSeq = 0;
  explicitCopy = null;
  recentSnapshots.clear();
  archivedSnapshots.length = 0;
  knownAttachmentPaths.clear();
}

function materializeCanonicalPaste(
  rawText: string,
  sessions?: readonly { id: string; title?: string }[],
): CopiedComposerPayload | null {
  const source = normalizeLineEndings(rawText);
  type Replacement =
    | { start: number; end: number; kind: 'reference'; reference: Omit<NativeReference, 'start' | 'end' | 'display'> }
    | { start: number; end: number; kind: 'attachment'; display: string };
  const replacements: Replacement[] = [];
  const files: Attachment[] = [];
  const fileByPathKey = new Map<string, Attachment>();
  const usedNames = new Set<string>();

  if (source.includes('[')) {
    let cursor = 0;
    while (cursor < source.length) {
      const start = source.indexOf('[', cursor);
      if (start < 0) break;
      const end = source.indexOf(']', start + 1);
      if (end < 0) break;
      cursor = end + 1;
      // Skip markdown links: [label](url)
      if (source[end + 1] === '(') continue;
      const inner = stripComposerTriggerIconSlot(source.slice(start + 1, end)).trim();
      if (!inner || !isAbsolutePath(inner) || hasUnsafePathSegments(inner)) continue;

      const lookupKey = normalizePathKey(inner);
      let attachment = fileByPathKey.get(lookupKey);
      if (!attachment) {
        const known = lookupKnownAttachmentPath(inner);
        if (known && known.kind !== 'contact') {
          const cleanName = uniqueAttachmentName(known, usedNames);
          usedNames.add(filenameKey(cleanName));
          attachment = { ...known, name: cleanName };
        } else {
          const hashMatch = PROMPT_ATTACHMENT_IMAGE_PATH.exec(inner);
          if (!hashMatch) continue;
          const stem = hashMatch[1]!;
          const ext = hashMatch[2]!.toLowerCase();
          const mime = IMAGE_MIME_BY_EXT[ext] ?? 'image/png';
          const candidateName = HASH_BASENAME.test(stem) ? `image.${ext}` : `${stem}.${ext}`;
          const assigned = assignImageAttachmentFilenames([{ name: candidateName, type: mime }], [...usedNames])[0]!;
          usedNames.add(filenameKey(assigned));
          attachment = { uri: fileUriFromAbsolutePath(inner), name: assigned, mime };
        }
        fileByPathKey.set(lookupKey, attachment);
        files.push(attachment);
      }
      replacements.push({ start, end: end + 1, kind: 'attachment', display: `[${attachment.name}]` });
    }
  }

  for (const match of source.matchAll(draftComposerSkillIdTokenPattern())) {
    const start = match.index;
    const end = start + match[0].length;
    if (replacements.some(r => r.start < end && r.end > start)) continue;
    const skill = match[1]!;
    replacements.push({
      start,
      end,
      kind: 'reference',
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
      kind: 'reference',
      reference: { kind: 'session', value: id, label },
    });
  }
  if (!replacements.length) return null;
  replacements.sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  const references: NativeReference[] = [];
  for (const item of replacements) {
    if (item.start < cursor) continue;
    if (item.kind === 'attachment') {
      out += source.slice(cursor, item.start) + item.display;
      cursor = item.end;
      continue;
    }
    if (references.length >= REFERENCE_LIMIT) continue;
    const display = `@${item.reference.label}`;
    out += source.slice(cursor, item.start);
    references.push({ ...item.reference, start: out.length, end: out.length + display.length, display });
    out += display;
    cursor = item.end;
  }
  out += source.slice(cursor);
  return references.length > 0 || files.length > 0 ? { text: out, references, files } : null;
}

function collapseKnownPathsForSnapshotMatch(needle: string): string | null {
  if (!needle.includes('[') || knownAttachmentPaths.size === 0) return null;
  let changed = false;
  const collapsed = needle.replace(/\[([^[\]\r\n]+)\]/g, (match, rawInner: string) => {
    const inner = stripComposerTriggerIconSlot(rawInner).trim();
    if (!inner || !isAbsolutePath(inner)) return match;
    const known = lookupKnownAttachmentPath(inner);
    if (!known || known.kind === 'contact' || /[[\\\]\r\n]/.test(known.name)) return match;
    changed = true;
    return `[${known.name}]`;
  });
  return changed ? collapsed : null;
}

function matchEntriesExactOrSubstring(entries: readonly StoredEntry[], needle: string): CopiedComposerPayload | null {
  // Prefer exact full-draft match before substring match (entries are newest-first by `seq`).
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
  return null;
}

function matchRecentSnapshots(entries: readonly StoredEntry[], needle: string): CopiedComposerPayload | null {
  const direct = matchEntriesExactOrSubstring(entries, needle);
  if (direct) return direct;
  const trimmed = needle.trim();
  if (!trimmed || trimmed === needle) return null;
  const matched = matchEntriesExactOrSubstring(entries, trimmed);
  if (!matched) return null;
  const leadEnd = needle.indexOf(trimmed);
  const lead = needle.slice(0, leadEnd);
  const trail = needle.slice(leadEnd + trimmed.length);
  return {
    text: `${lead}${matched.text}${trail}`,
    references: matched.references.map(r => ({ ...r, start: r.start + lead.length, end: r.end + lead.length })),
    files: matched.files,
  };
}

function resolveComposerPaste(
  pastedText: string,
  options?: Pick<ComposerPasteOptions, 'sessions'>,
): CopiedComposerPayload | null {
  const needle = stripSlotsForMatch(pastedText);
  if (!needle) return null;

  const entries: StoredEntry[] = [
    ...(explicitCopy ? [explicitCopy] : []),
    ...recentSnapshots.values(),
    ...archivedSnapshots,
  ].sort((a, b) => b.seq - a.seq);

  const direct = matchRecentSnapshots(entries, needle);
  if (direct) return direct;

  const collapsed = collapseKnownPathsForSnapshotMatch(needle);
  if (collapsed) {
    const fromSentSelection = matchRecentSnapshots(entries, collapsed);
    if (fromSentSelection) return fromSentSelection;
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

  const start = Math.max(0, Math.min(target.text.length, target.selection.start));
  const end = Math.max(start, Math.min(target.text.length, target.selection.end));
  const remainingTargetText = start < end ? `${target.text.slice(0, start)}${target.text.slice(end)}` : target.text;
  const detachedNames = start < end && target.files.length > 0
    ? new Set(
        collectDetachedAttachmentFilenames(
          target.files.filter(f => f.kind !== 'contact').map(f => f.name),
          target.text,
          remainingTargetText,
        ).map(filenameKey),
      )
    : undefined;

  const includeIconSlot = options?.includeIconSlot === true;
  const mergedFiles = target.files
    .filter(f => f.kind === 'contact' || !detachedNames?.has(filenameKey(f.name)))
    .map(f => ({ ...f }));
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
