import type { PasteEvent } from 'nsh';
import { localAttachmentURI } from './attachments';
import { record, text } from './model';
import type { RuntimeScope } from './runtime-scope';
import { native } from './runtime';

/** Matches the host's attachment batch and binary upload limits. */
const MAX_PASTED_FILES = 10;
export const DESKTOP_PASTE_MAX_BYTES = 25 * 1024 * 1024;

export type PasteSelectionRange = { start: number; end: number };
export type PasteAssistantContext = { assistantID: string; contactGeneration: number };
export type DesktopPastePlan = {
  hasFiles: boolean;
  hasTooLarge: boolean;
  textToInsert: string;
};

const IMAGE_URI_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|heic|heif|tiff?|svg)$/i;

export const hasPastedFiles = (event: PasteEvent) =>
  event.files.length > 0 || event.uris.length > 0;

export const hasTooLargePastedFiles = (event: PasteEvent) =>
  Array.isArray(event.tooLarge) && event.tooLarge.length > 0;

function stripSurroundingQuotes(value: string): string {
  return value.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
}

function basenameFromUri(uri: string): string {
  const cleaned = uri.split(/[?#]/, 1)[0] ?? '';
  const tail = cleaned.split('/').pop() ?? '';
  try {
    return decodeURIComponent(tail).trim().toLowerCase();
  } catch {
    return tail.trim().toLowerCase();
  }
}

function isImageUri(uri: string): boolean {
  return IMAGE_URI_EXT_RE.test(basenameFromUri(uri));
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
    const name = file.name.trim().toLowerCase();
    if (name) knownNames.add(name);
  }
  for (const uri of event.uris) {
    const base = basenameFromUri(uri);
    if (base) knownNames.add(base);
  }
  for (const oversized of event.tooLarge ?? []) {
    const name = oversized.name.trim().toLowerCase();
    if (name) knownNames.add(name);
  }
  const lines = trimmed
    .split(/\r?\n/)
    .map(line => stripSurroundingQuotes(line))
    .filter(Boolean);
  if (lines.length === 0) return false;
  return lines.every(line => isFilePathLine(line) || knownNames.has(line.toLowerCase()));
}

/**
 * Decides what text (if any) should be inserted when `<Input pasteBehavior="report">`
 * delegates clipboard handling to JS. Preventing default native paste stops macOS AppKit
 * `NSTextView` from inserting POSIX absolute paths for `public.file-url` / image items
 * whose `event.text` is empty.
 */
export function planDesktopPaste(event: PasteEvent): DesktopPastePlan {
  const hasFiles = hasPastedFiles(event);
  const hasTooLarge = hasTooLargePastedFiles(event);
  const rawText = event.text ?? '';
  if (!hasFiles && !hasTooLarge) {
    return { hasFiles: false, hasTooLarge: false, textToInsert: rawText };
  }
  const textToInsert =
    rawText && !shouldReplaceAccompanyingPasteText(rawText, event) ? rawText : '';
  return { hasFiles, hasTooLarge, textToInsert };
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

/** Stages pasted images and copied local files in the desktop host (or uploads contact attachments). */
export async function stagePastedAttachments(
  event: PasteEvent,
  expectedHost: RuntimeScope,
  assistant?: PasteAssistantContext,
): Promise<unknown> {
  const files: Array<{ name: string; mime: string; base64: string }> = [];
  const fileNames = new Set<string>();
  let hasImageBytes = false;
  for (const file of event.files.slice(0, MAX_PASTED_FILES)) {
    if (file.type.startsWith('image/')) hasImageBytes = true;
    const lowerName = file.name.trim().toLowerCase();
    if (lowerName) fileNames.add(lowerName);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 12288) {
      chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 12288))));
    }
    files.push({ name: file.name, mime: file.type, base64: chunks.join('') });
  }
  // Matches Electron ChatInput precedence: when clipboard already provides image bytes,
  // drop redundant accompanying image file URIs (e.g. Raycast/Windows CF_DIB + CF_HDROP)
  // while keeping distinct non-image file URIs intact.
  const filteredUris = hasImageBytes
    ? event.uris.filter(uri => {
        const base = basenameFromUri(uri);
        return !(isImageUri(uri) || (base && fileNames.has(base)));
      })
    : event.uris;
  const uris = filteredUris.slice(0, Math.max(0, MAX_PASTED_FILES - files.length));
  if (files.length === 0 && uris.length === 0) return null;
  return native('runtime.stagePastedAttachments', {
    expectedHost,
    files,
    uris,
    ...(assistant
      ? { assistantID: assistant.assistantID, contactGeneration: assistant.contactGeneration }
      : {}),
  });
}

/** Releases staged local-attachment handles returned by native when adoption is aborted. */
export function discardStagedResults(staged: unknown, expectedHost: RuntimeScope) {
  const items = Array.isArray(staged) ? staged : staged ? [staged] : [];
  for (const item of items) {
    const uri = text(record(item).uri);
    if (uri && localAttachmentURI(uri)) {
      void native('runtime.discardStagedAttachment', { uri, expectedHost }).catch(() => {});
    }
  }
}
