import type { Attachment } from './model';
import { nativeAttachmentImage } from './attachment-presentation';
import { replaceNativeReferenceText, type ReferenceDocument } from './composer-references';
import {
  assignImageAttachmentFilenames, buildAttachmentCitationText, collectDetachedAttachmentFilenames,
  expandImageAttachmentCitations, findAttachmentCitationRanges, reconcileComposerAttachmentTextDeletion, stripAttachmentCitationSlotsForDelivery,
} from '../ui/src/components/chat/attachmentCitations';
import { insertTokenWithReferenceBoundaries } from '../ui/src/components/chat/insertionBoundaries';
import { attachmentCitationDisplay, stripComposerTriggerIconSlot } from '../ui/src/composer/inline-visual';

const filenameKey = (name: string) => name.trim().toLowerCase();

export function attachmentCitationRanges(text: string, files: readonly Attachment[]) {
  if (!files.length || !text.includes('[')) return [];
  const icons = new Map(files.filter(file => file.kind !== 'contact').map(file => [filenameKey(file.name), nativeAttachmentImage(file) ? 'file-image' as const : 'attachment-2' as const]));
  return findAttachmentCitationRanges(text, [...icons.keys()]).map(range => ({
    ...range, kind: 'attachment' as const, icon: icons.get(filenameKey(stripComposerTriggerIconSlot(text.slice(range.start + 1, range.end - 1))))!,
  }));
}

export function insertAttachmentCitations(document: ReferenceDocument, existing: Attachment[], picked: Attachment[], selection?: { start: number; end: number }) {
  const names = new Set(existing.map(file => filenameKey(file.name)));
  const renamed = picked.map(file => {
    if (file.kind === 'contact') return file;
    const original = file.name.replace(/[\[\]\u2003]/g, '-').trim() || 'attachment';
    let name = original;
    if (file.mime.startsWith('image/')) name = assignImageAttachmentFilenames([{ name: original, type: file.mime }], [...names])[0]!;
    else if (names.has(filenameKey(name))) {
      const dot = original.lastIndexOf('.'), split = dot > 0 ? dot : original.length;
      for (let suffix = 2; names.has(filenameKey(name)); suffix++) name = `${original.slice(0, split)}-${suffix}${original.slice(split)}`;
    }
    names.add(filenameKey(name));
    return { ...file, name };
  });
  const { text } = document;
  let { start, end } = selection && Number.isInteger(selection.start) && Number.isInteger(selection.end)
    && selection.start >= 0 && selection.end >= selection.start && selection.end <= text.length
    ? selection : { start: text.length, end: text.length };
  for (const range of [...document.references, ...attachmentCitationRanges(text, existing)]) {
    if (start < range.end && end > range.start || start === end && start > range.start && start < range.end) {
      start = Math.min(start, range.start); end = Math.max(end, range.end);
    }
  }
  const inserted = insertTokenWithReferenceBoundaries(text, start, end, buildAttachmentCitationText(renamed.map(file => file.name)));
  const detached = new Set(collectDetachedAttachmentFilenames(existing.map(file => file.name), text, inserted.text).map(filenameKey));
  return { document: replaceNativeReferenceText(document, start, end, inserted.text.slice(start, inserted.caret)), caret: inserted.caret,
    files: [...existing.filter(file => !detached.has(filenameKey(file.name))), ...renamed] };
}

export function removeAttachmentCitation(document: ReferenceDocument, name: string): ReferenceDocument {
  const ranges = findAttachmentCitationRanges(document.text, [name]);
  let next = document;
  for (const range of ranges.reverse()) {
    let { start, end } = range;
    if (/\s/.test(next.text[end] ?? '')) end++;
    else if (/\s/.test(next.text[start - 1] ?? '')) start--;
    next = replaceNativeReferenceText(next, start, end, '');
  }
  return next;
}

export function reconcileAttachmentCitations(document: ReferenceDocument, next: string, files: Attachment[]) {
  if (!files.length || !document.text.includes('[')) return null;
  const edit = reconcileComposerAttachmentTextDeletion(document.text, next, files.map(file => file.name));
  if (!edit) return null;
  const removed = new Set(edit.removedFilenames.map(filenameKey));
  return { ...edit, files: files.filter(file => !removed.has(filenameKey(file.name))) };
}

export function deliverAttachmentCitations(text: string, files: Attachment[]): string {
  return mapAttachmentCitations(text, files, false);
}

export function restoreAttachmentCitations(text: string, files: Attachment[]): string {
  return mapAttachmentCitations(text, files, true);
}

function attachmentFilePath(uri: string): string | undefined {
  if (!/^file:[/]{3}/.test(uri)) return undefined;
  try {
    const path = decodeURIComponent(uri.slice('file://'.length)).replace(/^\/(?=[A-Za-z]:\/)/, '');
    if (!/[\[\]\r\n]/.test(path)) return path;
  } catch { /* The file part still carries the original URI. */ }
}

function mapAttachmentCitations(text: string, files: Attachment[], restore: boolean): string {
  if (!files.length || !(restore ? text.includes('[') : text.includes('[\u2003'))) return text;
  const byName = new Map(files.flatMap(file => file.kind === 'contact' ? [] : [[filenameKey(file.name), file] as const]));
  if (restore) for (const file of [...byName.values()]) {
    const path = attachmentFilePath(file.uri);
    if (path) byName.set(filenameKey(path), file);
  }
  let delivered = text;
  if (restore) {
    // Messages projected via data: URLs carry sent temp paths like `[/tmp/yuri-prompt-.../shot.jpg]`;
    // collapse path citations whose basename uniquely matches a restored attachment back to `[ shot.jpg]`.
    delivered = delivered.replace(/\[([^\[\]\r\n]+)\]/g, (match, rawInner: string) => {
      const inner = stripComposerTriggerIconSlot(rawInner).trim();
      if (!inner || byName.has(filenameKey(inner))) return match;
      const slash = Math.max(inner.lastIndexOf('/'), inner.lastIndexOf('\\'));
      if (slash < 0) return match;
      const base = inner.slice(slash + 1);
      const file = base ? byName.get(filenameKey(base)) : undefined;
      if (!file || /[\[\]\r\n]/.test(file.name)) return match;
      return attachmentCitationDisplay(file.name);
    });
  }
  for (const range of findAttachmentCitationRanges(delivered, [...byName.keys()]).reverse()) {
    const token = delivered.slice(range.start, range.end);
    const file = byName.get(filenameKey(stripComposerTriggerIconSlot(token.slice(1, -1))));
    if (!file || /[\[\]\r\n]/.test(file.name)) continue;
    const path = !restore && nativeAttachmentImage(file) ? attachmentFilePath(file.uri) : undefined;
    const replacement = restore ? attachmentCitationDisplay(file.name)
      : path ? stripAttachmentCitationSlotsForDelivery(expandImageAttachmentCitations(token, [{ filename: file.name, path }]))
      : stripAttachmentCitationSlotsForDelivery(token);
    delivered = delivered.slice(0, range.start) + replacement + delivered.slice(range.end);
  }
  return delivered;
}
