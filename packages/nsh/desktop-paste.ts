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

export const hasPastedFiles = (event: PasteEvent) =>
  event.files.length > 0 || event.uris.length > 0;

export const hasTooLargePastedFiles = (event: PasteEvent) =>
  Array.isArray(event.tooLarge) && event.tooLarge.length > 0;

function basenameFromUri(uri: string): string {
  const cleaned = uri.split(/[?#]/, 1)[0] ?? '';
  const tail = cleaned.split('/').pop() ?? '';
  try {
    return decodeURIComponent(tail).trim().toLowerCase();
  } catch {
    return tail.trim().toLowerCase();
  }
}

function isFilePathLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^file:\/\//i.test(trimmed)) return true;
  if (/^~[/\\]/.test(trimmed)) return true;
  if (/^\/[^\s]/.test(trimmed) || /^\/.+\/.+/.test(trimmed)) return true;
  if (/^[A-Za-z]:[/\\]/.test(trimmed) || /^\\\\[^\\]/.test(trimmed)) return true;
  return false;
}

/**
 * Matches Web ChatInput paste rules: when clipboard carries image/file bytes
 * alongside path-only or Finder-filename plain text, replace that text with
 * the attachment citation; keep accompanying human prose intact.
 */
export function shouldReplaceAccompanyingPasteText(
  pastedText: string,
  event: Pick<PasteEvent, 'files' | 'uris'>,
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
  const lines = trimmed
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  return lines.every(line => isFilePathLine(line) || knownNames.has(line.toLowerCase()));
}

/**
 * Computes the insertion/replacement selection inside `currentDraft` after the
 * native Input has already applied default text paste (`pasteBehavior="insert"`).
 */
export function resolvePastedSelection(
  currentDraft: string,
  event: Pick<PasteEvent, 'text' | 'files' | 'uris'>,
  selectionBeforePaste?: PasteSelectionRange,
): PasteSelectionRange | undefined {
  const pastedText = event.text ?? '';
  if (!pastedText) {
    if (!selectionBeforePaste) return undefined;
    const clampedStart = Math.max(0, Math.min(selectionBeforePaste.start, currentDraft.length));
    const clampedEnd = Math.max(clampedStart, Math.min(selectionBeforePaste.end, currentDraft.length));
    return { start: clampedStart, end: clampedEnd };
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
  for (const file of event.files.slice(0, MAX_PASTED_FILES)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += 12288) {
      chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 12288))));
    }
    files.push({ name: file.name, mime: file.type, base64: chunks.join('') });
  }
  const uris = event.uris.slice(0, Math.max(0, MAX_PASTED_FILES - files.length));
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
