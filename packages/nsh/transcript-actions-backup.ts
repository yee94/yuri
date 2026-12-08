import { record, type Attachment } from './model';
import { sameAttachmentValue } from './attachments';
import { nativeEditFiles } from './transcript-actions-core';
import { referenceKinds, sameReferenceScope, validateNativeReferences, type NativeReference, type ReferenceScope, type ScopedReferenceDocument } from './composer-references';

export type HistoryDraftSnapshot = { text: string; files: Attachment[]; references: ScopedReferenceDocument };
export type HistoryDraftOwner = { attachments: { (): Attachment[]; set(files: Attachment[]): void }; referenceDocument: () => ScopedReferenceDocument; setReferenceDocument: (next: ScopedReferenceDocument, expected?: ScopedReferenceDocument) => boolean };
export function historyDraftSnapshot(owner: HistoryDraftOwner): HistoryDraftSnapshot {
  const doc = owner.referenceDocument();
  return {
    text: doc.text, files: owner.attachments().map(f => ({ ...f })),
    references: { text: doc.text, scope: { ...doc.scope }, references: doc.references.map(({ kind, value, label, display, start, end, directory, description, scope }) => ({ kind, value, label, display, start, end, ...(directory !== undefined ? { directory } : {}), ...(description !== undefined ? { description } : {}), ...(scope ? { scope: { ...scope } } : {}) })) },
  };
}
const scopeMatches = (stored: Record<string, unknown>, scope: ReferenceScope) => stored.host === scope.host && stored.draft === scope.draft && stored.directory === scope.directory;
function snapshotFrom(value: unknown, scope: ReferenceScope): HistoryDraftSnapshot {
  const input = record(value); if (typeof input.text !== 'string' || !Array.isArray(input.files) || input.files.length > 100) throw new Error('Invalid saved history draft');
  let references: NativeReference[] = [];
  if (input.references !== undefined) {
    const doc = record(input.references);
    if (doc.text !== input.text || !scopeMatches(record(doc.scope), scope) || !Array.isArray(doc.references)) throw new Error('native-reference-scope-mismatch');
    references = doc.references.map(item => {
      const ref = record(item), kind = referenceKinds.find(k => k === ref.kind), refScope = ref.scope === undefined ? undefined : record(ref.scope);
      if (!kind || typeof ref.value !== 'string' || typeof ref.label !== 'string' || typeof ref.display !== 'string' || typeof ref.start !== 'number' || typeof ref.end !== 'number') throw new Error('native-reference-invalid');
      if (refScope && !scopeMatches(refScope, scope)) throw new Error('native-reference-scope-mismatch');
      return { kind, value: ref.value, label: ref.label, display: ref.display, start: ref.start, end: ref.end, ...(typeof ref.directory === 'string' ? { directory: ref.directory } : {}), ...(typeof ref.description === 'string' ? { description: ref.description } : {}), ...(refScope ? { scope: { ...scope } } : {}) };
    });
  }
  const document = { text: input.text, references, scope: { ...scope } }; validateNativeReferences(document);
  return { text: input.text, files: nativeEditFiles(input.files.map(record)), references: document };
}
/** v1 backups lacked sidecars: restore plain text, never infer semantics from @ text. */
export function historyDraftBackupFrom(raw: string | null, scope: ReferenceScope): HistoryDraftSnapshot[] {
  const input: unknown = raw === null ? null : JSON.parse(raw); if (input === null) return [];
  const root = record(input); if (root.version === undefined) return [snapshotFrom(root, scope)];
  if (root.version !== 2 || !Array.isArray(root.snapshots) || root.snapshots.length > 16) throw new Error('Invalid history recovery journal');
  return root.snapshots.map(value => snapshotFrom(value, scope));
}
export function historyDraftBackupJSON(snapshots: HistoryDraftSnapshot[]) {
  if (snapshots.length > 16) throw new Error('History recovery journal is full');
  const value = JSON.stringify({ version: 2, snapshots }); if (value.length > 750_000) throw new Error('History recovery journal is too large');
  return value;
}
export const sameHistoryDraft = (a: HistoryDraftSnapshot, b: HistoryDraftSnapshot) =>
  a.text === b.text && a.files.length === b.files.length && a.files.every((f, i) => sameAttachmentValue(f, b.files[i]!))
  && a.references.references.length === b.references.references.length && a.references.references.every((r, i) => { const o = b.references.references[i]!; return r.kind === o.kind && r.value === o.value && r.start === o.start && r.end === o.end; });
/** Existing durable document CAS owns text/reference replacement; files follow synchronously. */
export function replaceHistoryDraft(owner: HistoryDraftOwner, next: HistoryDraftSnapshot, expected: HistoryDraftSnapshot) {
  const files = owner.attachments();
  if (!sameReferenceScope(next.references.scope, expected.references.scope) || files.length !== expected.files.length || files.some((f, i) => !expected.files[i] || !sameAttachmentValue(f, expected.files[i])) || !owner.setReferenceDocument(next.references, expected.references)) return false;
  owner.attachments.set(next.files.map(f => ({ ...f }))); return true;
}
