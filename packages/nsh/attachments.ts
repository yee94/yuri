import { record, type Attachment, type ChatTarget, type CompiledFile, type ContactAttachment, type ContactAttachmentDescriptor } from './model';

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
  if (owner.target.kind !== 'session' || (r.kind !== undefined && r.kind !== 'session') || ['attachmentID', 'sha256', 'size', 'assistantID', 'hostID', 'type'].some(k => Object.hasOwn(r, k))
    || typeof r.uri !== 'string' || !r.uri || /^data:/i.test(r.uri) || typeof r.name !== 'string' || typeof r.mime !== 'string') throw new Error('invalid_session_attachment');
  return { ...(r.kind === 'session' ? { kind: 'session' as const } : {}), uri: r.uri, name: r.name, mime: r.mime };
}

export function pickedAttachmentFrom(value: unknown, owner: AttachmentOwner): Attachment {
  if (owner.target.kind === 'session') return attachmentFrom(value, owner);
  const d = contactDescriptorFrom(value);
  if (d.generation === undefined) throw new Error('contact_attachment_generation_required');
  if (owner.contactGeneration !== undefined && d.generation !== owner.contactGeneration) throw new Error('contact_attachment_generation_conflict');
  return { ...d, kind: 'contact', hostID: owner.hostID, assistantID: owner.target.id, name: d.filename ?? d.attachmentID };
}
export function pickedAttachmentsFrom(value: unknown, owner: AttachmentOwner): Attachment[] {
  if (!Array.isArray(value)) return [pickedAttachmentFrom(value, owner)];
  if (owner.target.kind !== 'session' || !value.length || value.length > 10) throw new Error('invalid_attachment_batch');
  return value.map(file => pickedAttachmentFrom(file, owner));
}
export const sessionFiles = (files: readonly CompiledFile[]): Array<{ uri: string; name?: string }> => files.map(file => {
  if (file.kind === 'contact' || typeof file.uri !== 'string' || !file.uri || /^local-attachment:/i.test(file.uri) || (/^data:/i.test(file.uri) && !inlineDataURI(file.uri))) throw new Error('invalid_session_attachment');
  return { uri: file.uri, ...(file.name === undefined ? {} : { name: file.name }) };
});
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
