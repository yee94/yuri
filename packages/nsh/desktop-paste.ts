import type { PasteEvent } from 'nsh';
import { extractPickedAttachmentBatch, filePathFromUri, localAttachmentURI, MAX_DRAFT_ATTACHMENTS, MAX_INLINE_IMAGE_BYTES } from './attachments';
import { record, text } from './model';
import type { RuntimeScope } from './runtime-scope';
import { native } from './runtime';

/** Matches the host's attachment batch and binary upload limits. */
const MAX_PASTED_FILES = MAX_DRAFT_ATTACHMENTS;
/** Raster images up to 20 MiB auto-attach on paste; larger local files fall back to path references. */
export const DESKTOP_PASTE_IMAGE_ATTACHMENT_MAX_BYTES = MAX_INLINE_IMAGE_BYTES;
export const DESKTOP_PASTE_MAX_BYTES = 25 * 1024 * 1024;
/** Remote session file URI staging/upload limit (2 GiB; streamed over HTTP/SSH without full-file buffering). */
export const DESKTOP_REMOTE_FILE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_NATIVE_REFERENCES = 64;

export type PasteSelectionRange = { start: number; end: number };
export type PasteAssistantContext = { assistantID: string; contactGeneration: number };
export type PastedPathEntry = { path: string; isDirectory: boolean };
export type DesktopPastePlan = {
  hasFiles: boolean;
  hasTooLarge: boolean;
  truncated: boolean;
  textToInsert: string;
  pathsToInsert: PastedPathEntry[];
  attachFiles: File[];
  candidateImageUris: string[];
  candidateFileUris: string[];
  remote: boolean;
};
export type StagedPasteResult = {
  staged: unknown[];
  fallbackPaths: PastedPathEntry[];
  truncated?: boolean;
};

const RASTER_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|heic|heif|tiff?)$/i;
const TEMP_CLIPBOARD_DIR_RE =
  /(?:^|\/)(?:tmp|temp|var\/folders|private\/var\/folders|temporaryitems|caches|appdata\/local\/temp)(?:\/|$)/i;

export const hasPastedFiles = (event: PasteEvent) =>
  event.files.length > 0 || event.uris.length > 0;

export const hasTooLargePastedFiles = (event: PasteEvent) =>
  Array.isArray(event.tooLarge) && event.tooLarge.length > 0;

function stripSurroundingQuotes(value: string): string {
  return value.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
}

function normalizeNameKey(value: string): string {
  return value.trim().normalize('NFC').toLowerCase();
}

function basenameFromUri(uri: string): string {
  const cleaned = (uri.split(/[?#]/, 1)[0] ?? '').replace(/\/+$/, '');
  const tail = cleaned.split('/').pop() ?? '';
  try {
    return normalizeNameKey(decodeURIComponent(tail));
  } catch {
    return normalizeNameKey(tail);
  }
}

export function pastedFilePathFromUri(uri: string): string {
  const trimmed = uri.trim();
  if (!/^file:\/\//i.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    let pathname = decodeURIComponent(url.pathname || '');
    if (url.hostname && url.hostname.toLowerCase() !== 'localhost') {
      pathname = `//${url.hostname}${pathname}`;
    }
    if (/^\/[A-Za-z]:\//.test(pathname)) {
      pathname = pathname.slice(1);
    }
    return pathname || filePathFromUri(trimmed);
  } catch {
    return filePathFromUri(trimmed);
  }
}

function uriToPathEntry(uri: string): PastedPathEntry {
  const localPath = pastedFilePathFromUri(uri);
  const isDirectory = localPath.endsWith('/') && localPath !== '/' && !/^[A-Za-z]:\/$/.test(localPath);
  return { path: localPath, isDirectory };
}

function isRasterImageName(name: string): boolean {
  return RASTER_IMAGE_EXT_RE.test(name.trim());
}

function isRasterImageUri(uri: string): boolean {
  return isRasterImageName(basenameFromUri(uri));
}

function isRasterImageFile(file: Pick<File, 'name' | 'type'>): boolean {
  const mime = file.type.trim().toLowerCase();
  if (mime.startsWith('image/')) return mime !== 'image/svg+xml';
  return !mime && isRasterImageName(file.name);
}

/**
 * Clipboard managers occasionally write extensionless temp PNG/JPEG blobs into a temp directory.
 * Only those temp-dir extensionless URIs are probed for image headers; regular extensionless files
 * (e.g. `Makefile`) and folders go straight to path references.
 */
function isTempClipboardBlobUri(uri: string): boolean {
  const localPath = pastedFilePathFromUri(uri).replace(/\\/g, '/');
  if (!localPath || localPath.endsWith('/')) return false;
  const slash = localPath.lastIndexOf('/');
  const base = slash >= 0 ? localPath.slice(slash + 1) : localPath;
  if (!base || base.includes('.')) return false;
  const dir = slash >= 0 ? localPath.slice(0, slash + 1) : '';
  return TEMP_CLIPBOARD_DIR_RE.test(dir);
}

function isFilePathLine(line: string): boolean {
  const trimmed = stripSurroundingQuotes(line);
  if (!trimmed) return false;
  if (/^file:\/\//i.test(trimmed)) return true;
  if (/^~[/\\]/.test(trimmed)) return true;
  if (/^\/[^\s]/.test(trimmed) || /^\/.+\/.+/.test(trimmed)) return true;
  if (/^[A-Za-z]:[/\\]/.test(trimmed) || /^\\\\[^\\]/.test(trimmed)) return true;
  return false;
}

/**
 * Matches Web/Electron ChatInput paste rules: when clipboard carries image/file bytes
 * (or local file URIs / oversized files) alongside path-only or Finder-filename plain text,
 * omit/replace that path text instead of inserting it; keep accompanying human prose intact.
 */
export function shouldReplaceAccompanyingPasteText(
  pastedText: string,
  event: Pick<PasteEvent, 'files' | 'uris'> & Partial<Pick<PasteEvent, 'tooLarge'>>,
): boolean {
  const trimmed = pastedText.trim();
  if (!trimmed) return false;
  const knownNames = new Set<string>();
  for (const file of event.files) {
    const name = normalizeNameKey(file.name);
    if (name) knownNames.add(name);
  }
  for (const uri of event.uris) {
    const base = basenameFromUri(uri);
    if (base) knownNames.add(base);
  }
  for (const oversized of event.tooLarge ?? []) {
    const name = normalizeNameKey(oversized.name);
    if (name) knownNames.add(name);
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map(line => stripSurroundingQuotes(line))
    .filter(Boolean);
  if (lines.length === 0) return false;
  return lines.every(line => isFilePathLine(line) || knownNames.has(normalizeNameKey(line)));
}

function appendUniquePathEntry(list: PastedPathEntry[], seen: Set<string>, entry: PastedPathEntry) {
  const trimmed = entry.path.trim();
  if (!trimmed) return;
  const key = trimmed.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  if (seen.has(key)) return;
  seen.add(key);
  list.push({ path: trimmed, isDirectory: entry.isDirectory });
}

export type DesktopPasteOptions = {
  /** When true, pasted local files (bytes or file:// URIs) are staged for upload instead of downgraded to unreachable local paths. */
  remote?: boolean;
  /** Remaining draft attachment slots (0..MAX_DRAFT_ATTACHMENTS). Defaults to MAX_DRAFT_ATTACHMENTS. */
  maxAttachments?: number;
};

function isLoopbackHostUrl(rawUrl?: string): boolean {
  if (!rawUrl) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function isRemoteDesktopPasteTarget(
  connection: { id?: string; url?: string; transport?: string; sshHostId?: string } | null | undefined,
  remote?: unknown,
): boolean {
  if (Boolean(remote)) return true;
  if (!connection) return false;
  if (connection.transport === 'ssh' || connection.transport === 'relay' || Boolean(connection.sshHostId)) {
    return true;
  }
  return Boolean(connection.id && connection.id !== 'local' && connection.url && !isLoopbackHostUrl(connection.url));
}

/**
 * Decides what text, file/directory paths, and image attachments should result when
 * `<Input pasteBehavior="report">` delegates clipboard handling to JS. Preventing default
 * native paste stops macOS AppKit `NSTextView` from inserting POSIX absolute paths for
 * `public.file-url` / image items whose `event.text` is empty.
 *
 * Local files copied from Finder / Explorer default to path references; only raster images
 * within `DESKTOP_PASTE_IMAGE_ATTACHMENT_MAX_BYTES` (20 MiB) auto-attach as image attachments,
 * and oversized local files fall back to path references instead of showing an error toast.
 * For remote targets, local file URIs and clipboard file bytes are staged for upload (up to
 * `DESKTOP_REMOTE_FILE_MAX_BYTES` for streamed file URIs) instead of inserting unreachable local paths.
 */
export function planDesktopPaste(event: PasteEvent, options?: DesktopPasteOptions): DesktopPastePlan {
  const remote = options?.remote === true;
  const maxAttachments =
    options?.maxAttachments !== undefined && Number.isFinite(options.maxAttachments)
      ? Math.max(0, Math.min(MAX_PASTED_FILES, Math.floor(options.maxAttachments)))
      : MAX_PASTED_FILES;
  const rawText = event.text ?? '';
  const validUris = (event.uris ?? []).filter((uri): uri is string => typeof uri === 'string' && uri.trim().length > 0);
  const rawFiles = event.files ?? [];
  const rawTooLarge = Array.isArray(event.tooLarge) ? event.tooLarge : [];

  if (rawFiles.length === 0 && validUris.length === 0 && rawTooLarge.length === 0) {
    return {
      hasFiles: false,
      hasTooLarge: false,
      truncated: false,
      textToInsert: rawText,
      pathsToInsert: [],
      attachFiles: [],
      candidateImageUris: [],
      candidateFileUris: [],
      remote,
    };
  }

  const uriByBase = new Map<string, string[]>();
  for (const uri of validUris) {
    const base = basenameFromUri(uri);
    if (!base) continue;
    const bucket = uriByBase.get(base);
    if (bucket) bucket.push(uri);
    else uriByBase.set(base, [uri]);
  }

  const findMatchingUri = (name: string, totalCount: number, isRaster: boolean): string | undefined => {
    const base = normalizeNameKey(name);
    const byName = base ? uriByBase.get(base)?.[0] : undefined;
    if (byName) return byName;
    if (totalCount === 1 && validUris.length === 1) {
      if (!isRaster || isRasterImageUri(validUris[0]!) || isTempClipboardBlobUri(validUris[0]!)) {
        return validUris[0];
      }
    }
    return undefined;
  };

  // Oversized files that have a local file:// URI fall back to path references on local targets;
  // on remote targets, files within DESKTOP_REMOTE_FILE_MAX_BYTES stage from disk via their URI.
  const forcedPathUris = new Set<string>();
  const attachedUris = new Set<string>();
  let hasUnmatchedTooLarge = false;
  for (const oversized of rawTooLarge) {
    const matchedUri = findMatchingUri(
      oversized.name,
      rawTooLarge.length,
      oversized.type.trim().toLowerCase().startsWith('image/'),
    );
    if (matchedUri) {
      if (remote) {
        const size = typeof oversized.size === 'number' && Number.isFinite(oversized.size) ? oversized.size : 0;
        if (size > DESKTOP_REMOTE_FILE_MAX_BYTES) {
          hasUnmatchedTooLarge = true;
          attachedUris.add(matchedUri);
        }
        // Otherwise keep matchedUri eligible for streamed URI staging below.
      } else {
        forcedPathUris.add(matchedUri);
      }
    } else {
      hasUnmatchedTooLarge = true;
    }
  }

  const attachFiles: File[] = [];
  const attachedFileNames = new Set<string>();
  let hasAttachedRasterImageBytes = false;
  let truncated = false;

  for (const file of rawFiles) {
    const isRaster = isRasterImageFile(file);
    const matchedUri = findMatchingUri(file.name, rawFiles.length, isRaster);
    const size = typeof file.size === 'number' && Number.isFinite(file.size) ? file.size : 0;

    if (isRaster) {
      if (size > 0 && size <= DESKTOP_PASTE_IMAGE_ATTACHMENT_MAX_BYTES) {
        if (attachFiles.length < maxAttachments) {
          attachFiles.push(file);
          hasAttachedRasterImageBytes = true;
          const base = normalizeNameKey(file.name);
          if (base) attachedFileNames.add(base);
          if (remote && matchedUri) attachedUris.add(matchedUri);
        } else {
          truncated = true;
          if (matchedUri) attachedUris.add(matchedUri);
        }
      } else if (matchedUri) {
        if (remote) {
          if (size > DESKTOP_REMOTE_FILE_MAX_BYTES) {
            hasUnmatchedTooLarge = true;
            attachedUris.add(matchedUri);
          }
          // Otherwise let validUris stage the large image from disk via URI.
        } else {
          // Local raster image exceeds the inline attachment threshold -> fall back to path.
          forcedPathUris.add(matchedUri);
        }
      } else if (size > 0 && size <= DESKTOP_PASTE_MAX_BYTES) {
        // Pure in-memory image (20-25 MiB) with no local path on disk; state.ts handles >20 MiB on send.
        if (attachFiles.length < maxAttachments) {
          attachFiles.push(file);
          hasAttachedRasterImageBytes = true;
          const base = normalizeNameKey(file.name);
          if (base) attachedFileNames.add(base);
        } else {
          truncated = true;
        }
      } else {
        hasUnmatchedTooLarge = true;
      }
      continue;
    }

    // Remote targets cannot read local file paths; keep substantive clipboard bytes for upload,
    // or stage oversized files that have a local file:// URI from disk up to DESKTOP_REMOTE_FILE_MAX_BYTES.
    if (remote) {
      if (size > 0 && size <= DESKTOP_PASTE_MAX_BYTES) {
        if (attachFiles.length < maxAttachments) {
          attachFiles.push(file);
          const base = normalizeNameKey(file.name);
          if (base) attachedFileNames.add(base);
          if (matchedUri) attachedUris.add(matchedUri);
          continue;
        }
        truncated = true;
        if (matchedUri) attachedUris.add(matchedUri);
        continue;
      } else if (matchedUri && size > 0 && size <= DESKTOP_REMOTE_FILE_MAX_BYTES) {
        // Stream from disk via URI instead of encoding >25 MiB through JS base64.
        continue;
      } else {
        hasUnmatchedTooLarge = true;
        if (matchedUri) attachedUris.add(matchedUri);
        continue;
      }
    }

    // Non-raster file bytes: prefer the local file path whenever a URI is available.
    if (matchedUri) {
      forcedPathUris.add(matchedUri);
      continue;
    }
    if (validUris.length === 0) {
      if (size > 0 && size <= DESKTOP_PASTE_MAX_BYTES) {
        if (attachFiles.length < maxAttachments) {
          attachFiles.push(file);
          const base = normalizeNameKey(file.name);
          if (base) attachedFileNames.add(base);
        } else {
          truncated = true;
        }
      } else {
        hasUnmatchedTooLarge = true;
      }
    }
  }

  const pathsToInsert: PastedPathEntry[] = [];
  const seenPaths = new Set<string>();
  const candidateImageUris: string[] = [];
  const candidateFileUris: string[] = [];

  for (const uri of validUris) {
    if (attachedUris.has(uri)) {
      continue;
    }
    const base = basenameFromUri(uri);
    // Matches Electron ChatInput precedence: when clipboard already provides raster image bytes,
    // drop redundant accompanying image file URIs (e.g. Raycast/Windows CF_DIB + CF_HDROP)
    // while keeping distinct non-image file URIs as path references (or remote uploads).
    if (
      hasAttachedRasterImageBytes &&
      !forcedPathUris.has(uri) &&
      (isRasterImageUri(uri) || (base && attachedFileNames.has(base)))
    ) {
      continue;
    }

    const entry = uriToPathEntry(uri);
    const totalStaged = attachFiles.length + candidateImageUris.length + candidateFileUris.length;
    const eligibleForImageAttachment =
      !forcedPathUris.has(uri) &&
      !entry.isDirectory &&
      (isRasterImageUri(uri) || isTempClipboardBlobUri(uri));

    if (eligibleForImageAttachment) {
      if (totalStaged < maxAttachments) {
        candidateImageUris.push(uri);
      } else {
        truncated = true;
      }
    } else if (remote && !entry.isDirectory && !forcedPathUris.has(uri)) {
      if (totalStaged < maxAttachments) {
        candidateFileUris.push(uri);
      } else {
        truncated = true;
      }
    } else {
      appendUniquePathEntry(pathsToInsert, seenPaths, entry);
    }
  }

  const hasFiles = attachFiles.length > 0 || candidateImageUris.length > 0 || candidateFileUris.length > 0;
  const textToInsert =
    rawText && !shouldReplaceAccompanyingPasteText(rawText, event) ? rawText : '';

  return {
    hasFiles,
    hasTooLarge: hasUnmatchedTooLarge,
    truncated,
    textToInsert,
    pathsToInsert,
    attachFiles,
    candidateImageUris,
    candidateFileUris,
    remote,
  };
}

export function clampPasteSelection(
  currentDraft: string,
  selection?: PasteSelectionRange,
): PasteSelectionRange | undefined {
  if (!selection) return undefined;
  const clampedStart = Math.max(0, Math.min(selection.start, currentDraft.length));
  const clampedEnd = Math.max(clampedStart, Math.min(selection.end, currentDraft.length));
  return { start: clampedStart, end: clampedEnd };
}

export function splicePastedText(
  currentDraft: string,
  textToInsert: string,
  selection?: PasteSelectionRange,
): { text: string; selection: PasteSelectionRange } {
  const range = clampPasteSelection(currentDraft, selection) ?? {
    start: currentDraft.length,
    end: currentDraft.length,
  };
  const nextText = `${currentDraft.slice(0, range.start)}${textToInsert}${currentDraft.slice(range.end)}`;
  const caret = range.start + textToInsert.length;
  return { text: nextText, selection: { start: caret, end: caret } };
}

export function formatPastedPathForComposer(
  entry: PastedPathEntry,
  workspaceDirectory?: string,
): { kind: 'file' | 'directory'; value: string; label: string } {
  const raw = entry.path.replace(/\\/g, '/').trim();
  const isRoot = raw === '/' || /^[A-Za-z]:\/?$/.test(raw);
  const clean = isRoot ? raw : raw.replace(/\/+$/, '');
  const root = workspaceDirectory?.replace(/\\/g, '/').trim().replace(/\/+$/, '') ?? '';
  let displayPath = clean;
  if (root && clean.startsWith(`${root}/`)) {
    displayPath = clean.slice(root.length + 1);
  }
  const value =
    entry.isDirectory && !isRoot && !displayPath.endsWith('/') ? `${displayPath}/` : displayPath;
  return {
    kind: entry.isDirectory ? 'directory' : 'file',
    value,
    label: value,
  };
}

export function formatPastedPathsAsPlainText(
  entries: readonly PastedPathEntry[],
  options?: { shell?: boolean; workspaceDirectory?: string },
): string {
  return entries
    .map(entry => {
      const formatted = formatPastedPathForComposer(entry, options?.workspaceDirectory).value;
      if (!options?.shell) return formatted;
      if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(formatted)) return formatted;
      return `'${formatted.replace(/'/g, "'\\''")}'`;
    })
    .filter(Boolean)
    .join(' ');
}

export type InsertPastedPathsOptions = {
  entries: readonly PastedPathEntry[];
  selection?: PasteSelectionRange;
  workspaceDirectory?: string;
  shellMode?: boolean;
  insertReference?: (
    candidate: { kind: 'file' | 'directory'; value: string; label: string },
    start?: number,
    end?: number,
  ) => boolean;
  getDraft: () => string;
  getReferenceCount?: () => number;
  setDraftText: (next: string) => void;
};

function splicePlainTokenWithBoundaries(
  currentDraft: string,
  token: string,
  selection?: PasteSelectionRange,
): { text: string; selection: PasteSelectionRange } {
  const range = clampPasteSelection(currentDraft, selection) ?? {
    start: currentDraft.length,
    end: currentDraft.length,
  };
  const lead = range.start > 0 && !/\s/.test(currentDraft[range.start - 1] ?? '') ? ' ' : '';
  const trail =
    range.end === currentDraft.length || !/\s/.test(currentDraft[range.end] ?? '') ? ' ' : '';
  return splicePastedText(currentDraft, `${lead}${token}${trail}`, range);
}

/**
 * Inserts pasted local file/directory paths into a desktop composer:
 * - Session / New Session normal mode: confirmed `@path` file/directory references.
 * - Shell mode (`!`): shell-safe path text.
 * - Assistant chat or fallback when reference limit/scope rejects: plain path text.
 */
export function insertPastedPaths(options: InsertPastedPathsOptions): PasteSelectionRange | undefined {
  const unique: PastedPathEntry[] = [];
  const seen = new Set<string>();
  for (const entry of options.entries) appendUniquePathEntry(unique, seen, entry);
  if (unique.length === 0) return undefined;

  const initialDraft = options.getDraft();
  const initialRange = clampPasteSelection(initialDraft, options.selection) ?? {
    start: initialDraft.length,
    end: initialDraft.length,
  };

  if (options.insertReference && !options.shellMode) {
    let start = initialRange.start;
    let end = initialRange.end;
    let caret = start;
    for (const entry of unique) {
      const candidate = formatPastedPathForComposer(entry, options.workspaceDirectory);
      const before = options.getDraft();
      const clampedStart = Math.max(0, Math.min(start, before.length));
      const clampedEnd = Math.max(clampedStart, Math.min(end, before.length));
      const canInsertRef =
        Boolean(candidate.value) &&
        !/[\u0000-\u001f]/.test(candidate.value) &&
        (options.getReferenceCount?.() ?? 0) < MAX_NATIVE_REFERENCES;
      let inserted = false;
      if (canInsertRef) {
        try {
          inserted = options.insertReference(candidate, clampedStart, clampedEnd);
        } catch {
          inserted = false;
        }
      }
      if (inserted) {
        const after = options.getDraft();
        const delta = after.length - before.length;
        caret = Math.max(0, Math.min(clampedEnd + delta, after.length));
      } else {
        const spliced = splicePlainTokenWithBoundaries(before, candidate.value, {
          start: clampedStart,
          end: clampedEnd,
        });
        options.setDraftText(spliced.text);
        caret = spliced.selection.start;
      }
      start = caret;
      end = caret;
    }
    return { start: caret, end: caret };
  }

  const formatted = formatPastedPathsAsPlainText(unique, {
    shell: options.shellMode,
    workspaceDirectory: options.shellMode ? options.workspaceDirectory : undefined,
  });
  if (!formatted) return undefined;
  const spliced = splicePlainTokenWithBoundaries(initialDraft, formatted, initialRange);
  options.setDraftText(spliced.text);
  return spliced.selection;
}

/**
 * Computes the insertion/replacement selection inside `currentDraft` after the
 * native Input has already applied default text paste (`pasteBehavior="insert"`),
 * or after `pasteBehavior="report"` inserted accompanying prose.
 */
export function resolvePastedSelection(
  currentDraft: string,
  event: Pick<PasteEvent, 'text' | 'files' | 'uris'>,
  selectionBeforePaste?: PasteSelectionRange,
): PasteSelectionRange | undefined {
  const pastedText = event.text ?? '';
  if (!pastedText) {
    return clampPasteSelection(currentDraft, selectionBeforePaste);
  }

  let insertStart: number | undefined;
  if (
    selectionBeforePaste &&
    selectionBeforePaste.start >= 0 &&
    currentDraft.startsWith(pastedText, selectionBeforePaste.start)
  ) {
    insertStart = selectionBeforePaste.start;
  } else if (currentDraft.endsWith(pastedText)) {
    insertStart = currentDraft.length - pastedText.length;
  }

  if (insertStart === undefined) {
    if (!selectionBeforePaste) return undefined;
    const clamped = Math.max(0, Math.min(selectionBeforePaste.start, currentDraft.length));
    return { start: clamped, end: clamped };
  }

  const insertEnd = insertStart + pastedText.length;
  if (shouldReplaceAccompanyingPasteText(pastedText, event)) {
    return { start: insertStart, end: insertEnd };
  }
  return { start: insertEnd, end: insertEnd };
}

async function encodePastedFiles(
  sourceFiles: readonly File[],
): Promise<Array<{ name: string; mime: string; base64: string }>> {
  const files: Array<{ name: string; mime: string; base64: string }> = [];
  for (const file of sourceFiles.slice(0, MAX_PASTED_FILES)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 12288) {
      chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 12288))));
    }
    files.push({ name: file.name, mime: file.type, base64: chunks.join('') });
  }
  return files;
}

function parseStageResult(raw: unknown, candidateImageUris: readonly string[], hasAttachedFiles: boolean): StagedPasteResult {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = record(raw);
    if (Array.isArray(obj.staged) || Array.isArray(obj.fallbackPaths)) {
      const staged = Array.isArray(obj.staged) ? obj.staged : [];
      const fallbackPaths: PastedPathEntry[] = [];
      if (Array.isArray(obj.fallbackPaths)) {
        for (const item of obj.fallbackPaths) {
          const row = record(item);
          const p = text(row.path);
          if (p) fallbackPaths.push({ path: p, isDirectory: row.isDirectory === true });
        }
      }
      return { staged, fallbackPaths, ...(obj.truncated === true ? { truncated: true } : {}) };
    }
    // Single contact attachment descriptor returned by native.
    return { staged: [raw], fallbackPaths: [] };
  }
  if (Array.isArray(raw)) {
    return { staged: raw, fallbackPaths: [] };
  }
  // Legacy desktop hosts return null when candidate URIs were directories or non-files.
  if (candidateImageUris.length > 0 && !hasAttachedFiles) {
    return { staged: [], fallbackPaths: candidateImageUris.map(uriToPathEntry) };
  }
  return { staged: [], fallbackPaths: [] };
}

/**
 * Stages pasted images/files in the desktop host (or uploads contact attachments).
 * On local targets, oversized or non-image local URIs are returned as `fallbackPaths` instead of
 * failing with `attachment_too_large`. On remote targets, local file URIs stage up to
 * `DESKTOP_REMOTE_FILE_MAX_BYTES` (2 GiB) for streamed upload.
 */
export async function stagePastedAttachments(
  event: PasteEvent,
  expectedHost: RuntimeScope,
  assistant?: PasteAssistantContext,
  planInput?: DesktopPastePlan,
): Promise<StagedPasteResult> {
  const plan = planInput ?? planDesktopPaste(event);
  const remoteFileUris = !assistant && (plan.remote || (plan.candidateFileUris?.length ?? 0) > 0);
  const files = await encodePastedFiles(plan.attachFiles);
  const combinedUris = remoteFileUris
    ? [...plan.candidateImageUris, ...(plan.candidateFileUris ?? [])]
    : plan.candidateImageUris;
  const uris = combinedUris.slice(0, Math.max(0, MAX_PASTED_FILES - files.length));
  if (files.length === 0 && uris.length === 0) {
    return { staged: [], fallbackPaths: [] };
  }

  const basePayload = remoteFileUris
    ? {
        expectedHost,
        imageOnlyUris: false,
        fileMaxBytes: DESKTOP_REMOTE_FILE_MAX_BYTES,
        classifyUris: true,
      }
    : {
        expectedHost,
        imageOnlyUris: true,
        imageMaxBytes: DESKTOP_PASTE_IMAGE_ATTACHMENT_MAX_BYTES,
        ...(assistant
          ? { assistantID: assistant.assistantID, contactGeneration: assistant.contactGeneration }
          : { classifyUris: true }),
      };

  try {
    const raw = await native('runtime.stagePastedAttachments', {
      ...basePayload,
      files,
      uris,
    });
    return parseStageResult(raw, uris, files.length > 0);
  } catch (failure) {
    const msg = failure instanceof Error ? failure.message : String(failure);
    // Compatibility fallback for older native desktop shells running newer JS via OTA:
    // on local targets, if an oversized local URI caused `attachment_too_large`, convert URIs to
    // path fallbacks while preserving any accompanying in-memory image bytes.
    // On remote targets, surface `attachment_too_large` instead of inserting unreachable local paths.
    if (!remoteFileUris && uris.length > 0 && msg.includes('attachment_too_large')) {
      const fallbackPaths = uris.map(uriToPathEntry);
      if (files.length === 0) {
        return { staged: [], fallbackPaths };
      }
      const retryRaw = await native('runtime.stagePastedAttachments', {
        ...basePayload,
        files,
        uris: [],
      });
      const retryParsed = parseStageResult(retryRaw, [], true);
      return {
        staged: retryParsed.staged,
        fallbackPaths: [...retryParsed.fallbackPaths, ...fallbackPaths],
      };
    }
    throw failure;
  }
}

/** Releases staged local-attachment handles returned by native when adoption is aborted. */
export function discardStagedResults(staged: unknown, expectedHost: RuntimeScope) {
  const unpacked = extractPickedAttachmentBatch(staged).items;
  const items = Array.isArray(unpacked) ? unpacked : unpacked ? [unpacked] : [];
  for (const item of items) {
    const uri = text(record(item).uri);
    if (uri && localAttachmentURI(uri)) {
      void native('runtime.discardStagedAttachment', { uri, expectedHost }).catch(() => {});
    }
  }
}
