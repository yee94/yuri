import type { Attachment } from './model';
import { nativeAttachmentImage } from './attachment-presentation';
import { replaceNativeReferenceText, type ReferenceDocument } from './composer-references';
import { assignImageAttachmentFilenames, buildAttachmentCitationText, collectDetachedAttachmentFilenames, expandImageAttachmentCitations, findAttachmentCitationRanges, reconcileComposerAttachmentTextDeletion, stripAttachmentCitationSlotsForDelivery } from '../ui/src/components/chat/attachmentCitations';
import { insertTokenWithReferenceBoundaries } from '../ui/src/components/chat/insertionBoundaries';
import { attachmentCitationDisplay, stripComposerTriggerIconSlot } from '../ui/src/composer/inline-visual';

const filenameKey = (name: string) => name.trim().toLowerCase();
export function attachmentCitationRanges(text: string, files: readonly Attachment[]) {
  if (!files.length || !text.includes('[')) return [];
  const icons = new Map(files.filter(f => f.kind !== 'contact').map(f => [filenameKey(f.name), nativeAttachmentImage(f) ? 'file-image' as const : 'attachment-2' as const]));
  return findAttachmentCitationRanges(text, [...icons.keys()]).map(r => ({ ...r, kind: 'attachment' as const, icon: icons.get(filenameKey(stripComposerTriggerIconSlot(text.slice(r.start + 1, r.end - 1))))! }));
}
export function insertAttachmentCitations(document: ReferenceDocument, existing: Attachment[], picked: Attachment[], selection?: { start: number; end: number }) {
  const names = new Set(existing.map(f => filenameKey(f.name)));
  const renamed = picked.map(file => {
    if (file.kind === 'contact') return file;
    const original = file.name.replace(/[\[\]\u2003]/g, '-').trim() || 'attachment';
    let name = original;
    if (file.mime.startsWith('image/')) name = assignImageAttachmentFilenames([{ name: original, type: file.mime }], [...names])[0]!;
    else if (names.has(filenameKey(name))) { const dot = original.lastIndexOf('.'), split = dot > 0 ? dot : original.length; for (let suffix = 2; names.has(filenameKey(name)); suffix++) name = `${original.slice(0, split)}-${suffix}${original.slice(split)}`; }
    names.add(filenameKey(name)); return { ...file, name };
  });
  const { text } = document;
  let { start, end } = selection && Number.isInteger(selection.start) && Number.isInteger(selection.end) && selection.start >= 0 && selection.end >= selection.start && selection.end <= text.length ? selection : { start: text.length, end: text.length };
  for (const r of [...document.references, ...attachmentCitationRanges(text, existing)]) if (start < r.end && end > r.start || start === end && start > r.start && start < r.end) { start = Math.min(start, r.start); end = Math.max(end, r.end); }
  const inserted = insertTokenWithReferenceBoundaries(text, start, end, buildAttachmentCitationText(renamed.map(f => f.name))), detached = new Set(collectDetachedAttachmentFilenames(existing.map(f => f.name), text, inserted.text).map(filenameKey));
  return { document: replaceNativeReferenceText(document, start, end, inserted.text.slice(start, inserted.caret)), caret: inserted.caret, files: [...existing.filter(f => !detached.has(filenameKey(f.name))), ...renamed] };
}
export function removeAttachmentCitation(document: ReferenceDocument, name: string): ReferenceDocument {
  let next = document;
  for (let { start, end } of findAttachmentCitationRanges(document.text, [name]).reverse()) {
    if (/\s/.test(next.text[end] ?? '')) end++; else if (/\s/.test(next.text[start - 1] ?? '')) start--;
    next = replaceNativeReferenceText(next, start, end, '');
  }
  return next;
}
export function reconcileAttachmentCitations(document: ReferenceDocument, next: string, files: Attachment[], options?: { expandDeletion?: boolean }) {
  if (!files.length || !document.text.includes('[')) return null;
  const names = files.map(f => f.name);
  if (options?.expandDeletion === false) {
    const removedFilenames = collectDetachedAttachmentFilenames(names, document.text, next);
    if (!removedFilenames.length) return null;
    const removed = new Set(removedFilenames.map(filenameKey));
    return { text: next, caret: next.length, removedFilenames, files: files.filter(f => !removed.has(filenameKey(f.name))) };
  }
  const edit = reconcileComposerAttachmentTextDeletion(document.text, next, names);
  if (!edit) return null;
  const removed = new Set(edit.removedFilenames.map(filenameKey));
  return { ...edit, files: files.filter(f => !removed.has(filenameKey(f.name))) };
}
export const deliverAttachmentCitations = (text: string, files: Attachment[]): string => mapAttachmentCitations(text, files, false);
export const restoreAttachmentCitations = (text: string, files: Attachment[]): string => mapAttachmentCitations(text, files, true);
function attachmentFilePath(uri: string): string | undefined {
  if (!/^file:[/]{3}/.test(uri)) return undefined;
  try { const p = decodeURIComponent(uri.slice('file://'.length)).replace(/^\/(?=[A-Za-z]:\/)/, ''); if (!/[\[\]\r\n]/.test(p)) return p; }
  catch { /* The file part still carries the original URI. */ }
}
function mapAttachmentCitations(text: string, files: Attachment[], restore: boolean): string {
  if (!files.length || !(restore ? text.includes('[') : text.includes('[\u2003'))) return text;
  const byName = new Map(files.flatMap(f => f.kind === 'contact' ? [] : [[filenameKey(f.name), f] as const]));
  if (restore) for (const file of [...byName.values()]) { const p = attachmentFilePath(file.uri); if (p) byName.set(filenameKey(p), file); }
  // Messages projected via data: URLs carry sent temp paths like `[/tmp/yuri-prompt-.../shot.jpg]`;
  // collapse path citations whose basename uniquely matches a restored attachment back to `[ shot.jpg]`.
  let delivered = restore ? text.replace(/\[([^\[\]\r\n]+)\]/g, (match, rawInner: string) => {
    const inner = stripComposerTriggerIconSlot(rawInner).trim(), slash = Math.max(inner.lastIndexOf('/'), inner.lastIndexOf('\\')), file = inner && slash >= 0 && !byName.has(filenameKey(inner)) ? byName.get(filenameKey(inner.slice(slash + 1))) : undefined;
    return file && !/[\[\]\r\n]/.test(file.name) ? attachmentCitationDisplay(file.name) : match;
  }) : text;
  for (const r of findAttachmentCitationRanges(delivered, [...byName.keys()]).reverse()) {
    const token = delivered.slice(r.start, r.end), file = byName.get(filenameKey(stripComposerTriggerIconSlot(token.slice(1, -1))));
    if (!file || /[\[\]\r\n]/.test(file.name)) continue;
    const path = !restore && nativeAttachmentImage(file) ? attachmentFilePath(file.uri) : undefined;
    const rep = restore ? attachmentCitationDisplay(file.name) : path ? stripAttachmentCitationSlotsForDelivery(expandImageAttachmentCitations(token, [{ filename: file.name, path }])) : stripAttachmentCitationSlotsForDelivery(token);
    delivered = delivered.slice(0, r.start) + rep + delivered.slice(r.end);
  }
  return delivered;
}
