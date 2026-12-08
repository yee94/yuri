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
export function insertAttachmentCitations(document: ReferenceDocument, existing: Attachment[], picked: Attachment[], selection?: { start: number; end: number }, options?: { includeIconSlot?: boolean }) {
  const includeIconSlot = options?.includeIconSlot !== false;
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
  const citationText = includeIconSlot ? buildAttachmentCitationText(renamed.map(f => f.name)) : renamed.map(f => `[${f.name}]`).join(' ');
  const inserted = insertTokenWithReferenceBoundaries(text, start, end, citationText), detached = new Set(collectDetachedAttachmentFilenames(existing.map(f => f.name), text, inserted.text).map(filenameKey));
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
const PROMPT_ATTACHMENT_IMAGE_PATH = /(?:^|[\\/])yuri-prompt(?:-attachments|-[^\\/]+)[\\/][^\\/]+\.(?:png|jpe?g|gif|webp|avif|bmp|heic|heif|tiff?|svg)$/i;
function pathExtension(value: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(value.trim());
  return m ? m[1]!.toLowerCase() : '';
}
function attachmentFilePath(uri: string): string | undefined {
  if (/^file:[/]{3}/i.test(uri)) {
    try { const p = decodeURIComponent(uri.slice('file://'.length)).replace(/^\/(?=[A-Za-z]:\/)/, ''); if (!/[\[\]\r\n]/.test(p)) return p; }
    catch { /* The file part still carries the original URI. */ }
    return undefined;
  }
  const serveMatch = /(?:^|\/)api\/fs\/serve\?([^#]+)/i.exec(uri);
  if (serveMatch) {
    for (const entry of serveMatch[1]!.split('&')) {
      const eq = entry.indexOf('=');
      if (eq < 0 || entry.slice(0, eq) !== 'path') continue;
      try { const p = decodeURIComponent(entry.slice(eq + 1).replace(/\+/g, ' ')); if (p && !/[\[\]\r\n]/.test(p)) return p; }
      catch { /* Keep original URI when malformed. */ }
    }
  }
}
const PRIVATE_VAR_ALIAS_RE = /^\/private(?=\/var\/)/;
function registerPathAliases(map: Map<string, Attachment>, file: Attachment, rawPath: string) {
  map.set(filenameKey(rawPath), file);
  if (PRIVATE_VAR_ALIAS_RE.test(rawPath)) map.set(filenameKey(rawPath.slice('/private'.length)), file);
  else if (rawPath.startsWith('/var/')) map.set(filenameKey(`/private${rawPath}`), file);
}
function mapAttachmentCitations(text: string, files: Attachment[], restore: boolean): string {
  if (!files.length || !text.includes('[')) return text;
  const nonContact = files.filter(f => f.kind !== 'contact');
  const byName = new Map(nonContact.map(f => [filenameKey(f.name), f] as const));
  if (restore) for (const file of nonContact) { const p = attachmentFilePath(file.uri); if (p) registerPathAliases(byName, file, p); }
  const matchedFiles = new Set<Attachment>();
  // Pass 1: collapse exact path and basename matches (including `/private/var` <-> `/var` and fs/serve URIs).
  let delivered = restore ? text.replace(/\[([^\[\]\r\n]+)\]/g, (match, rawInner: string) => {
    const inner = stripComposerTriggerIconSlot(rawInner).trim();
    if (!inner) return match;
    const exact = byName.get(filenameKey(inner));
    if (exact) {
      matchedFiles.add(exact);
      return !/[\[\]\r\n]/.test(exact.name) ? attachmentCitationDisplay(exact.name) : match;
    }
    const slash = Math.max(inner.lastIndexOf('/'), inner.lastIndexOf('\\'));
    const byBase = slash >= 0 ? byName.get(filenameKey(inner.slice(slash + 1))) : undefined;
    if (byBase) {
      matchedFiles.add(byBase);
      return !/[\[\]\r\n]/.test(byBase.name) ? attachmentCitationDisplay(byBase.name) : match;
    }
    return match;
  }) : text;
  // Pass 2: OpenCode 2 often projects pasted image parts as `data:` URIs with friendly `image-1.png`
  // names while authored text holds the temp upload hash path (`[/.../yuri-prompt-attachments/<sha>.png]`).
  // Collapse remaining Yuri prompt-attachment image paths in order against uncited restored image attachments.
  if (restore) {
    const uncitedImages = nonContact.filter(f => nativeAttachmentImage(f) && !matchedFiles.has(f) && !/[\[\]\r\n]/.test(f.name));
    if (uncitedImages.length) {
      delivered = delivered.replace(/\[([^\[\]\r\n]+)\]/g, (match, rawInner: string) => {
        const inner = stripComposerTriggerIconSlot(rawInner).trim();
        if (!inner || !PROMPT_ATTACHMENT_IMAGE_PATH.test(inner)) return match;
        const ext = pathExtension(inner);
        let idx = ext ? uncitedImages.findIndex(f => pathExtension(f.name) === ext) : -1;
        if (idx < 0) idx = 0;
        const chosen = uncitedImages.splice(idx, 1)[0];
        return chosen ? attachmentCitationDisplay(chosen.name) : match;
      });
    }
  }
  for (const r of findAttachmentCitationRanges(delivered, [...byName.keys()]).reverse()) {
    const token = delivered.slice(r.start, r.end), file = byName.get(filenameKey(stripComposerTriggerIconSlot(token.slice(1, -1))));
    if (!file || /[\[\]\r\n]/.test(file.name)) continue;
    const path = !restore && nativeAttachmentImage(file) ? attachmentFilePath(file.uri) : undefined;
    const rep = restore ? attachmentCitationDisplay(file.name) : path ? stripAttachmentCitationSlotsForDelivery(expandImageAttachmentCitations(token, [{ filename: file.name, path }])) : stripAttachmentCitationSlotsForDelivery(token);
    delivered = delivered.slice(0, r.start) + rep + delivered.slice(r.end);
  }
  return delivered;
}
