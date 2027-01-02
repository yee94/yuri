import { createHash } from 'node:crypto';
import type { FolioCheckpointManifest } from './types.ts';

export const PART_READ = 'partRead/1';
export const CHECKPOINT_MAX_BYTES = 64 * 1024 * 1024;

export interface PartRequest {
  checkpointId: string;
  manifestDigest: string;
  partId: string;
  offset: number;
  byteBudget: number;
}
export type PartLease = PartRequest & { sourceRef: string };
export interface RecoveryOptions {
  scope: string;
  formatEpoch: number;
  policyEpoch: number;
  trustedSigners: string[];
  maxBytes: number;
  cache: Map<string, Uint8Array>;
}
export interface Recovery {
  next(sources: readonly { ref: string; partIds: readonly string[] }[], limit: number): PartLease | null;
  receive(request: PartLease, bytes: Uint8Array): void;
  close(): void;
}
export interface CheckpointParts {
  checkpointDigest(manifest: FolioCheckpointManifest): string;
  readCheckpointPart(manifest: FolioCheckpointManifest, request: PartRequest, data: Uint8Array): Uint8Array;
  openCheckpointRecovery(manifest: FolioCheckpointManifest, options: RecoveryOptions): Recovery;
}

/** The packaged C ABI has F5 streams but no TypeScript recovery object. Match the SDK's
 * manifest identity and range contract, delegating signature and part verification to F5. */
export function nativeCheckpointParts(open: (manifest: FolioCheckpointManifest, options: RecoveryOptions) => {
  addPart(index: number, id: string, data: Uint8Array): void;
  close(): void;
}): CheckpointParts {
  const checkpointDigest = (m: FolioCheckpointManifest) => createHash('sha256').update(JSON.stringify(m)).digest('hex');
  return {
    checkpointDigest,
    readCheckpointPart(manifest, request, bytes) {
      const part = manifest.parts.find(p => p.partId === request.partId);
      if (!part || part.byteLength !== bytes.length || request.checkpointId !== manifest.checkpointId ||
          checkpointDigest(manifest) !== request.manifestDigest || !Number.isSafeInteger(request.offset) ||
          request.offset < 0 || request.offset >= bytes.length || !Number.isSafeInteger(request.byteBudget) ||
          request.byteBudget <= 0) throw new Error('invalid_part');
      return bytes.subarray(request.offset, request.offset + request.byteBudget);
    },
    openCheckpointRecovery(manifest, options) {
      const digest = checkpointDigest(manifest);
      const verifier = open(manifest, options);
      const pending = new Map<string, PartLease>();
      const partial = new Map<string, { data: Uint8Array; offset: number }>();
      const { cache } = options;
      for (const [index, part] of manifest.parts.entries()) {
        const key = `${digest}:${part.partId}`;
        const data = cache.get(key);
        if (data) {
          try { verifier.addPart(index, part.partId, data); } catch { cache.delete(key); }
        }
      }
      return {
        next(sources, limit) {
          for (const [id, lease] of pending) {
            if (!sources.some(s => s.ref === lease.sourceRef && s.partIds.includes(id))) pending.delete(id);
          }
          const busy = new Set([...pending.values()].map(l => l.sourceRef));
          for (const part of manifest.parts) {
            const id = part.partId;
            if (pending.has(id) || cache.has(`${digest}:${id}`)) continue;
            const source = sources.find(s => !busy.has(s.ref) && s.partIds.includes(id));
            if (!source) continue;
            const offset = partial.get(id)?.offset ?? 0;
            const lease = { sourceRef: source.ref, checkpointId: manifest.checkpointId, manifestDigest: digest,
              partId: id, offset, byteBudget: Math.min(limit, part.byteLength - offset) };
            pending.set(id, lease);
            return lease;
          }
          return null;
        },
        receive(lease, bytes) {
          const id = lease.partId;
          if (pending.get(id) !== lease || !bytes.length || bytes.length > lease.byteBudget) throw new Error('invalid_part');
          const i = manifest.parts.findIndex(p => p.partId === id);
          const current = partial.get(id) ?? { data: new Uint8Array(manifest.parts[i]!.byteLength), offset: 0 };
          current.data.set(bytes, lease.offset);
          current.offset += bytes.length;
          pending.delete(id);
          if (current.offset < current.data.length) { partial.set(id, current); return; }
          partial.delete(id);
          verifier.addPart(i, id, current.data);
          cache.set(`${digest}:${id}`, current.data);
        },
        close: () => verifier.close(),
      };
    },
  };
}
