import { record, type Attachment, type ChatTarget, type CompiledFile, type ContactAttachment, type ContactAttachmentDescriptor } from './model';
import { wrapSystemReminder } from '../ui/src/lib/systemReminder';

export const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_INLINE_HOST_FILE_BYTES = 1_000_000;
export const MAX_DRAFT_ATTACHMENTS = 10;
const IMAGE_FILENAME_PATTERN = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp|heic|heif|tiff?)$/i;

export const remainingAttachmentSlots = (currentCount: number): number =>
  Math.max(0, MAX_DRAFT_ATTACHMENTS - Math.max(0, Math.floor(currentCount)));

export function clampAttachmentsToLimit<T>(existingCount: number, incoming: readonly T[]): { accepted: T[]; dropped: T[]; truncated: boolean } {
  const remaining = remainingAttachmentSlots(existingCount);
  if (incoming.length <= remaining) return { accepted: [...incoming], dropped: [], truncated: false };
  return { accepted: incoming.slice(0, remaining), dropped: incoming.slice(remaining), truncated: true };
}

export function extractPickedAttachmentBatch(raw: unknown): { items: unknown; truncated: boolean; incomplete: boolean } {
  const envelope = record(raw);
  if (Array.isArray(envelope.attachments) && (envelope.truncated === true || envelope.incomplete === true)) {
    return { items: envelope.attachments, truncated: envelope.truncated === true, incomplete: envelope.incomplete === true };
  }
  return { items: raw, truncated: false, incomplete: false };
}

export type AttachmentOwner = Readonly<{ hostID: string; target: Pick<ChatTarget, 'kind' | 'id'>; contactGeneration?: number }>;
const mimePattern = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const validName = (n: unknown): n is string => typeof n === 'string' && !!n && n.trim() === n && n.length <= 512 && !/[\x00-\x1f\x7f/\\]|\.\./.test(n);
export const localAttachmentURI = (uri: string) => /^local-attachment:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(uri);
export const inlineDataURI = (uri: string) => uri.length <= 28_000_000 && /^data:[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:;[a-z0-9=.+-]+)*;base64,[A-Za-z0-9+/]+=*$/i.test(uri);
export const discardLocalAttachments = (files: readonly CompiledFile[], discard: (uri: string) => Promise<unknown>) => {
  for (const uri of new Set(files.filter(f => f.kind !== 'contact' && localAttachmentURI(f.uri)).map(f => (f as { uri: string }).uri))) void discard(uri).catch(() => {});
};

export function contactDescriptorFrom(value: unknown): ContactAttachmentDescriptor {
  const r = record(value);
  if (r.generation !== undefined && (typeof r.generation !== 'number' || !Number.isSafeInteger(r.generation) || r.generation < 0)) throw new Error('invalid_contact_attachment_generation');
  if (r.type !== 'file' || typeof r.attachmentID !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(r.attachmentID)
    || typeof r.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(r.sha256) || !Number.isSafeInteger(r.size) || Number(r.size) <= 0 || Number(r.size) > 25 * 1024 * 1024
    || typeof r.mime !== 'string' || !mimePattern.test(r.mime) || (r.filename !== undefined && !validName(r.filename)) || r.uri !== undefined || r.url !== undefined || r.path !== undefined) throw new Error('invalid_contact_attachment');
  return { type: 'file', attachmentID: r.attachmentID, sha256: r.sha256, size: Number(r.size), mime: r.mime, ...(r.filename === undefined ? {} : { filename: r.filename }), ...(r.generation === undefined ? {} : { generation: r.generation }) };
}
export const contactDescriptor = (file: ContactAttachment): ContactAttachmentDescriptor => contactDescriptorFrom(file);

export function attachmentFrom(value: unknown, owner: AttachmentOwner): Attachment {
  const r = record(value);
  if (r.kind === 'contact') {
    if (owner.target.kind !== 'assistant' || r.hostID !== owner.hostID || r.assistantID !== owner.target.id || typeof r.name !== 'string') throw new Error('contact_attachment_owner_mismatch');
    const d = contactDescriptorFrom(r);
    if (owner.contactGeneration !== undefined && d.generation !== owner.contactGeneration) throw new Error('contact_attachment_generation_conflict');
    if (r.name !== (d.filename ?? d.attachmentID)) throw new Error('invalid_contact_attachment_name');
    return { ...d, kind: 'contact', hostID: owner.hostID, assistantID: owner.target.id, name: r.name };
  }
  // Reject hybrid or malformed new records rather than treating them as legacy URI drafts.
  if ((r.kind !== undefined && r.kind !== 'session') || ['attachmentID', 'sha256', 'size', 'assistantID', 'hostID', 'type'].some(k => Object.hasOwn(r, k))
    || typeof r.uri !== 'string' || !r.uri || /^data:/i.test(r.uri) || typeof r.name !== 'string' || typeof r.mime !== 'string') throw new Error('invalid_session_attachment');
  if (owner.target.kind === 'assistant') {
    // Assistant drafts may hold staged local device copies (`local-attachment:<uuid>`) uploaded lazily on send,
    // never arbitrary filesystem/network URIs.
    if (!localAttachmentURI(r.uri)) throw new Error('invalid_session_attachment');
    return { ...(r.kind === 'session' ? { kind: 'session' as const } : {}), uri: r.uri, name: r.name, mime: r.mime };
  }
  if (owner.target.kind !== 'session') throw new Error('invalid_session_attachment');
  return { ...(r.kind === 'session' ? { kind: 'session' as const } : {}), uri: r.uri, name: r.name, mime: r.mime };
}

export function pickedAttachmentFrom(value: unknown, owner: AttachmentOwner): Attachment {
  if (owner.target.kind === 'session') return attachmentFrom(value, owner);
  const r = record(value);
  if (typeof r.uri === 'string' && localAttachmentURI(r.uri)) return attachmentFrom(value, owner);
  const d = contactDescriptorFrom(value);
  if (d.generation === undefined) throw new Error('contact_attachment_generation_required');
  if (owner.contactGeneration !== undefined && d.generation !== owner.contactGeneration) throw new Error('contact_attachment_generation_conflict');
  return { ...d, kind: 'contact', hostID: owner.hostID, assistantID: owner.target.id, name: d.filename ?? d.attachmentID };
}
export function pickedAttachmentsFrom(value: unknown, owner: AttachmentOwner): Attachment[] {
  if (!Array.isArray(value)) return [pickedAttachmentFrom(value, owner)];
  if (!value.length || value.length > MAX_DRAFT_ATTACHMENTS) throw new Error('invalid_attachment_batch');
  if (owner.target.kind !== 'session' && !value.every(file => typeof record(file).uri === 'string' && localAttachmentURI(record(file).uri as string))) {
    throw new Error('invalid_attachment_batch');
  }
  return value.map(file => pickedAttachmentFrom(file, owner));
}
export const sessionFiles = (files: readonly CompiledFile[]): Array<{ uri: string; name?: string }> => files.map(file => {
  if (file.kind === 'contact' || typeof file.uri !== 'string' || !file.uri || /^local-attachment:/i.test(file.uri) || (/^data:/i.test(file.uri) && !inlineDataURI(file.uri))) throw new Error('invalid_session_attachment');
  return { uri: file.uri, ...(file.name === undefined ? {} : { name: file.name }) };
});

/** Mirrors `packages/ui/src/lib/prompt-attachment-upload.ts` (`pathFromPromptAttachmentFileUrl`). */
export function filePathFromUri(uri: string): string {
  const trimmed = uri.trim();
  if (!trimmed.toLowerCase().startsWith('file://')) return trimmed;
  let rest = trimmed.slice('file://'.length);
  if (rest.toLowerCase().startsWith('localhost/')) rest = rest.slice('localhost'.length);
  const decoded = rest
    .split('/')
    .map(segment => {
      if (/^[A-Za-z]:$/.test(segment)) return segment;
      try { return decodeURIComponent(segment); } catch { return segment; }
    })
    .join('/');
  return /^\/[A-Za-z]:/.test(decoded) ? decoded.slice(1) : decoded;
}

/** Mirrors `packages/ui/src/lib/opencode/client.ts` (`isImagePromptFile`). */
export function isImagePromptAttachment(file: { mime?: string; name?: string; uri?: string }): boolean {
  if (typeof file.mime === 'string' && file.mime.trim().toLowerCase().startsWith('image/')) return true;
  if (typeof file.name === 'string' && IMAGE_FILENAME_PATTERN.test(file.name.trim())) return true;
  if (typeof file.uri === 'string' && IMAGE_FILENAME_PATTERN.test(filePathFromUri(file.uri).split(/[?#]/, 1)[0] ?? '')) return true;
  return false;
}

/** Oversized images (> 20 MiB) or invalid reported byte sizes fall back to path references, matching Electron. */
export function isOversizedImageAttachment(file: { mime?: string; name?: string; uri?: string; size?: number }): boolean {
  if (!isImagePromptAttachment(file)) return false;
  if (file.size === undefined) return false;
  return !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_INLINE_IMAGE_BYTES;
}

/** Large host file:// references (> 20 MiB for images, > 1 MB for non-images) fall back to path <system-reminder> references. */
export function isOversizedHostFileReference(file: { mime?: string; name?: string; uri?: string; size?: number }): boolean {
  if (file.size === undefined) return false;
  if (isImagePromptAttachment(file)) return isOversizedImageAttachment(file);
  return !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_INLINE_HOST_FILE_BYTES;
}

/** Exact `<system-reminder>` format used by `packages/ui/src/lib/opencode/client.ts` (`promptFilePart`). */
export function promptAttachmentReferenceReminder(file: { uri: string; name?: string }): string {
  return wrapSystemReminder(
    `Attachment ${JSON.stringify(file.name || 'file')}: ${JSON.stringify(filePathFromUri(file.uri))}\nRead or process this file with tools as needed; its contents are not included in the message.`.replace(/</g, '\\u003c'),
  );
}

/**
 * Splits validated session prompt files into inline `body.files` entries and
 * `<system-reminder>` path references (e.g. for images exceeding 20 MiB).
 */
export function partitionSessionPromptFiles(files: readonly CompiledFile[]): {
  files: Array<{ uri: string; name?: string }>;
  reminders: string[];
} {
  const inline: Array<{ uri: string; name?: string }> = [];
  const reminders: string[] = [];
  const validated = sessionFiles(files);
  for (let i = 0; i < files.length; i++) {
    const raw = files[i]!;
    const entry = validated[i]!;
    if (raw.kind !== 'contact' && raw.referenceOnly) {
      reminders.push(promptAttachmentReferenceReminder(entry));
    } else {
      inline.push(entry);
    }
  }
  return { files: inline, reminders };
}

export function appendPromptAttachmentReminders(text: string, reminders: readonly string[]): string {
  if (!reminders.length) return text;
  return text ? `${text}\n${reminders.join('\n')}` : reminders.join('\n');
}
export const validateSessionDraftFiles = (files: readonly CompiledFile[]) => { sessionFiles(files.filter(f => f.kind === 'contact' || !localAttachmentURI(f.uri))); };
export const sameAttachmentValue = (a: Attachment, b: Attachment): boolean =>
  a.kind === 'contact' || b.kind === 'contact'
    ? a.kind === 'contact' && b.kind === 'contact' && a.hostID === b.hostID && a.assistantID === b.assistantID && a.attachmentID === b.attachmentID && a.sha256 === b.sha256 && a.size === b.size && a.filename === b.filename && a.mime === b.mime && a.name === b.name && a.generation === b.generation
    : a.uri === b.uri && a.name === b.name && a.mime === b.mime;
export function contactSendParts(files: readonly CompiledFile[], owner: AttachmentOwner): ContactAttachmentDescriptor[] {
  let total = 0;
  return files.map(file => {
    const v = attachmentFrom(file, owner);
    if (v.kind !== 'contact') throw new Error('invalid_contact_attachment');
    if ((total += v.size) > 50 * 1024 * 1024) throw new Error('contact_attachment_budget_exceeded');
    return contactDescriptor(v);
  });
}
