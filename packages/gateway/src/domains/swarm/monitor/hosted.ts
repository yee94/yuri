import crypto from 'node:crypto';
import type { Identity } from '../contracts.ts';
import type { FolioCheckpointBundle, FolioCheckpointManifest } from '../replica/index.ts';
import {
  HostedCryptoError,
  buildHostedAad,
  decryptHostedBlock,
  decryptOpaqueCut,
  deriveSpaceHostedKey,
  encryptHostedBlock,
  encryptOpaqueCut,
  hasHostedKeyMaterial,
  isSmallDataHostableScope,
  zeroizeKey,
} from './crypto.ts';
import { sanitizeReason } from './sanitize.ts';
import type {
  HostedCheckpointDownloadResult,
  HostedCheckpointListItem,
  HostedCheckpointPublishResult,
  HostedFolioConfig,
  HostedRecoverySource,
  HostedSpaceStatus,
  HostedSyncAdapter,
} from './types.ts';

export class HostedFolioError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HostedFolioError';
    this.status = status;
    this.code = code;
  }
}

interface EncryptedManifestEnvelope {
  readonly v: 1;
  readonly space: string;
  readonly binding: {
    readonly issuerId: string;
    readonly accountId: string;
    readonly networkId: string;
    readonly appId: string;
  };
  readonly nativeManifest: FolioCheckpointManifest;
  readonly partBindings: ReadonlyArray<{
    readonly nativePartId: string;
    readonly cipherBlockId: string;
    readonly cipherByteLength: number;
  }>;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function optNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalizeMode(value: unknown): 'hosted' | 'journal' | 'peer' | undefined {
  return value === 'hosted' || value === 'journal' || value === 'peer' ? value : undefined;
}

function buildTimeoutSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return external ? AbortSignal.any([external, timeout]) : timeout;
}

async function parseJsonSafe(res: Response): Promise<Record<string, unknown>> {
  try {
    const text = await res.text();
    if (!text.trim()) return {};
    return asRecord(JSON.parse(text));
  } catch {
    return {};
  }
}

function sanitizeServerIdent(value: string, fallback: string): string {
  const clean = value.replace(/[^0-9A-Za-z._:-]/g, '_').slice(0, 128);
  if (!clean || clean === 'latest') return fallback;
  return clean;
}

export function createFolioHostedClient(config: HostedFolioConfig): HostedSyncAdapter {
  const baseUrl = stripTrailingSlash(config.baseUrl);
  const adminBaseUrl = stripTrailingSlash(config.adminBaseUrl ?? config.baseUrl);
  const encodedSpace = encodeURIComponent(config.space);
  const fetchImpl = config.fetchFn ?? fetch;
  const timeoutMs = Math.max(1000, config.timeoutMs ?? 8000);
  const chunkBytes = Math.max(64, config.chunkBytes ?? 65536);

  // Copy raw key material so zeroize() can scrub local buffers without mutating caller buffers
  let rawEncryptionKey: Uint8Array | string | undefined =
    config.encryptionKey instanceof Uint8Array
      ? new Uint8Array(config.encryptionKey)
      : config.encryptionKey;
  let rawRecoveryKey: string | undefined = config.recoveryKey;
  const derivedKeys = new Map<string, Uint8Array>();
  let zeroized = false;

  function ensureActive(): void {
    if (zeroized) {
      throw new HostedFolioError(403, 'hosted_credentials_cleared', 'Hosted credentials have been revoked or cleared');
    }
  }

  function hasValidKey(): boolean {
    if (zeroized) return false;
    return hasHostedKeyMaterial({ encryptionKey: rawEncryptionKey, recoveryKey: rawRecoveryKey });
  }

  function getOrDeriveKey(identity: Identity): Uint8Array {
    ensureActive();
    const cacheKey = `${identity.issuerId}|${identity.accountId}|${identity.networkId}|${identity.appId}|${config.space}`;
    let key = derivedKeys.get(cacheKey);
    if (!key) {
      try {
        key = deriveSpaceHostedKey({
          encryptionKey: rawEncryptionKey,
          recoveryKey: rawRecoveryKey,
          identity,
          space: config.space,
        });
      } catch (err) {
        if (err instanceof HostedCryptoError) {
          throw new HostedFolioError(err.status, err.code, err.message);
        }
        throw err;
      }
      derivedKeys.set(cacheKey, key);
    }
    return key;
  }

  async function queryStatusRaw(signal?: AbortSignal): Promise<{
    readonly httpStatus: number;
    readonly data: Record<string, unknown>;
  }> {
    ensureActive();
    const res = await fetchImpl(`${baseUrl}/v2/spaces/${encodedSpace}/status`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${config.deviceToken}`,
        'x-folio-protocol-version': '2',
      },
      signal: buildTimeoutSignal(timeoutMs, signal),
    });
    const data = await parseJsonSafe(res);
    return { httpStatus: res.status, data };
  }

  function toHostedSpaceStatus(httpStatus: number, data: Record<string, unknown>): HostedSpaceStatus {
    if (httpStatus < 200 || httpStatus >= 300) {
      const code = typeof data.error === 'string' && data.error ? data.error : `http_${httpStatus}`;
      return {
        reachable: false,
        reason: sanitizeReason(code) ?? `http_${httpStatus}`,
      };
    }

    const journalRange = asRecord(data.journalRange);
    const mode = normalizeMode(data.mode);
    const v2Enabled = data.v2Enabled === true;

    return {
      reachable: true,
      ...(mode ? { mode } : {}),
      v2Enabled,
      ...(typeof data.status === 'string' ? { status: data.status } : {}),
      ...(optNumber(data.policyEpoch) !== undefined ? { policyEpoch: optNumber(data.policyEpoch) } : {}),
      ...(optNumber(data.usedBytes) !== undefined ? { usedBytes: optNumber(data.usedBytes) } : {}),
      ...(optNumber(data.maxBytes) !== undefined ? { maxBytes: optNumber(data.maxBytes) } : {}),
      ...(optNumber(data.blockCount) !== undefined ? { blockCount: optNumber(data.blockCount) } : {}),
      ...(typeof data.overQuota === 'boolean' ? { overQuota: data.overQuota } : {}),
      ...(optNumber(data.checkpointRevision) !== undefined
        ? { checkpointRevision: optNumber(data.checkpointRevision) }
        : {}),
      ...(typeof data.independentlyRecoverable === 'boolean'
        ? { independentlyRecoverable: data.independentlyRecoverable }
        : {}),
      ...(typeof journalRange.hasGap === 'boolean' ? { hasJournalGap: journalRange.hasGap } : {}),
    };
  }

  async function putCipherBlock(
    blockId: string,
    wireBytes: Uint8Array,
    policyEpoch: number,
    signal?: AbortSignal,
  ): Promise<void> {
    ensureActive();
    const res = await fetchImpl(`${baseUrl}/v2/spaces/${encodedSpace}/blocks/${encodeURIComponent(blockId)}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${config.deviceToken}`,
        'x-folio-protocol-version': '2',
        'x-folio-kind': 'snapshot',
        'x-folio-policy-epoch': String(policyEpoch),
        'content-type': 'application/octet-stream',
      },
      body: new Uint8Array(wireBytes),
      signal: buildTimeoutSignal(timeoutMs, signal),
    });
    if (res.status !== 200 && res.status !== 201) {
      const errData = await parseJsonSafe(res);
      const code = typeof errData.error === 'string' && errData.error ? errData.error : `http_${res.status}`;
      throw new HostedFolioError(res.status, code, `Hosted block upload rejected (${code})`);
    }
  }

  async function getCipherBlock(
    blockId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly status: number; readonly code: string }> {
    ensureActive();
    const res = await fetchImpl(`${baseUrl}/v2/spaces/${encodedSpace}/blocks/${encodeURIComponent(blockId)}`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${config.deviceToken}`,
        'x-folio-protocol-version': '2',
      },
      signal: buildTimeoutSignal(timeoutMs, signal),
    });
    if (res.status !== 200) {
      const errData = await parseJsonSafe(res);
      const code = typeof errData.error === 'string' && errData.error ? errData.error : `http_${res.status}`;
      return { ok: false, status: res.status, code };
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    return { ok: true, bytes: buf };
  }

  async function listCheckpoints(signal?: AbortSignal): Promise<readonly HostedCheckpointListItem[]> {
    ensureActive();
    const res = await fetchImpl(`${baseUrl}/v2/spaces/${encodedSpace}/checkpoints`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${config.deviceToken}`,
        'x-folio-protocol-version': '2',
      },
      signal: buildTimeoutSignal(timeoutMs, signal),
    });
    const data = await parseJsonSafe(res);
    if (res.status < 200 || res.status >= 300) {
      const code = typeof data.error === 'string' && data.error ? data.error : `http_${res.status}`;
      throw new HostedFolioError(res.status, code, `Failed to list hosted checkpoints (${code})`);
    }
    const rawList = Array.isArray(data.checkpoints) ? data.checkpoints : [];
    const items: HostedCheckpointListItem[] = [];
    for (const raw of rawList) {
      const row = asRecord(raw);
      const checkpointId = typeof row.checkpointId === 'string' ? row.checkpointId : '';
      const scope = typeof row.scope === 'string' ? row.scope : '';
      if (!checkpointId || !scope) continue;
      const missingBlocks = Array.isArray(row.missingBlocks)
        ? row.missingBlocks.filter((x): x is string => typeof x === 'string')
        : [];
      items.push({
        checkpointId,
        revision: optNumber(row.revision) ?? 0,
        scope,
        formatEpoch: optNumber(row.formatEpoch) ?? 1,
        policyEpoch: optNumber(row.policyEpoch) ?? 1,
        complete: row.complete === true && missingBlocks.length === 0,
        missingBlocks,
        createdAt: optNumber(row.createdAt) ?? 0,
      });
    }
    items.sort((a, b) => b.revision - a.revision);
    return items;
  }

  return {
    ...(config.scopes ? { scopes: [...config.scopes] } : {}),
    chunkBytes,
    get hasEncryptionKey() {
      return hasValidKey();
    },

    async getStatus(signal?: AbortSignal): Promise<HostedSpaceStatus> {
      if (zeroized) {
        return { reachable: false, reason: 'hosted_credentials_cleared' };
      }
      try {
        const { httpStatus, data } = await queryStatusRaw(signal);
        return toHostedSpaceStatus(httpStatus, data);
      } catch (error) {
        return {
          reachable: false,
          reason:
            sanitizeReason(error instanceof Error ? error.message : 'hosted_unreachable') ?? 'hosted_unreachable',
        };
      }
    },

    async enableHosted(signal?: AbortSignal): Promise<HostedSpaceStatus> {
      ensureActive();
      // Fail-closed: never allow enabling hosted storage without valid client encryption key material
      if (!hasValidKey()) {
        throw new HostedFolioError(
          400,
          'hosted_key_required',
          'Hosted Folio storage requires encryptionKey or recoveryKey; plaintext hosting is prohibited',
        );
      }

      const initial = await queryStatusRaw(signal);
      if (initial.httpStatus === 401 || initial.httpStatus === 403) {
        const errCode = typeof initial.data.error === 'string' ? initial.data.error : 'unauthorized';
        throw new HostedFolioError(initial.httpStatus, errCode, `Hosted device grant rejected (${errCode})`);
      }
      const initialStatus = toHostedSpaceStatus(initial.httpStatus, initial.data);
      if (!initialStatus.reachable) {
        throw new HostedFolioError(
          initial.httpStatus >= 400 ? initial.httpStatus : 502,
          initialStatus.reason ?? 'hosted_unreachable',
          `Hosted Folio server unavailable (${initialStatus.reason ?? 'unreachable'})`,
        );
      }
      if (!initialStatus.v2Enabled) {
        throw new HostedFolioError(409, 'v2_not_enabled', 'Hosted Folio space does not have v2 protocol enabled');
      }
      if (initialStatus.mode === 'hosted') {
        return initialStatus;
      }

      if (!config.adminToken) {
        throw new HostedFolioError(
          409,
          'hosted_mode_disabled',
          `Hosted Folio space is in '${initialStatus.mode ?? 'unknown'}' mode and cannot be switched without admin authorization`,
        );
      }

      const patchRes = await fetchImpl(`${adminBaseUrl}/v2/spaces/${encodedSpace}`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${config.adminToken}`,
          'content-type': 'application/json',
          'x-folio-protocol-version': '2',
          'idempotency-key': `yuri-hosted-enable-${crypto.randomUUID()}`,
        },
        body: JSON.stringify({
          mode: 'hosted',
          ...(initialStatus.policyEpoch !== undefined ? { expectedPolicyEpoch: initialStatus.policyEpoch } : {}),
        }),
        signal: buildTimeoutSignal(timeoutMs, signal),
      });
      const patchData = await parseJsonSafe(patchRes);
      if (patchRes.status < 200 || patchRes.status >= 300) {
        const errCode = typeof patchData.error === 'string' ? patchData.error : `http_${patchRes.status}`;
        throw new HostedFolioError(patchRes.status, errCode, `Failed to switch Folio space to hosted (${errCode})`);
      }

      const verified = await queryStatusRaw(signal);
      if (verified.httpStatus === 401 || verified.httpStatus === 403) {
        const errCode = typeof verified.data.error === 'string' ? verified.data.error : 'unauthorized';
        throw new HostedFolioError(verified.httpStatus, errCode, `Hosted device grant rejected (${errCode})`);
      }
      return toHostedSpaceStatus(verified.httpStatus, verified.data);
    },

    async disableHosted(
      recoverySource: HostedRecoverySource,
      signal?: AbortSignal,
    ): Promise<{ readonly mode: 'peer' | 'journal' | 'hosted'; readonly remoteWritesStopped?: boolean }> {
      ensureActive();
      if (!config.adminToken) {
        return { mode: 'peer', remoteWritesStopped: false };
      }

      const current = await queryStatusRaw(signal);
      const currentStatus = toHostedSpaceStatus(current.httpStatus, current.data);
      if (currentStatus.reachable && currentStatus.mode === 'peer') {
        return { mode: 'peer', remoteWritesStopped: true };
      }

      const patchRes = await fetchImpl(`${adminBaseUrl}/v2/spaces/${encodedSpace}`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${config.adminToken}`,
          'content-type': 'application/json',
          'x-folio-protocol-version': '2',
          'idempotency-key': `yuri-hosted-disable-${crypto.randomUUID()}`,
        },
        body: JSON.stringify({
          mode: 'peer',
          ...(currentStatus.policyEpoch !== undefined ? { expectedPolicyEpoch: currentStatus.policyEpoch } : {}),
          recoverySources: [
            {
              sourceId: recoverySource.sourceId,
              kind: recoverySource.kind,
              verified: recoverySource.verified,
            },
          ],
        }),
        signal: buildTimeoutSignal(timeoutMs, signal),
      });
      const patchData = await parseJsonSafe(patchRes);
      if (patchRes.status < 200 || patchRes.status >= 300) {
        const errCode = typeof patchData.error === 'string' ? patchData.error : `http_${patchRes.status}`;
        throw new HostedFolioError(patchRes.status, errCode, `Failed to disable hosted mode (${errCode})`);
      }

      return {
        mode: normalizeMode(patchData.mode) ?? 'peer',
        remoteWritesStopped: patchData.remoteWritesStopped === true || true,
      };
    },

    async uploadCheckpoint(params: {
      readonly scope: string;
      readonly identity: Identity;
      readonly bundle: FolioCheckpointBundle;
      readonly signal?: AbortSignal;
    }): Promise<HostedCheckpointPublishResult> {
      ensureActive();
      const { scope, identity, bundle, signal } = params;
      if (!isSmallDataHostableScope(scope)) {
        throw new HostedFolioError(400, 'scope_not_hostable', `Scope '${scope}' is excluded from small-data hosting`);
      }

      const key = getOrDeriveKey(identity);
      const statusRaw = await queryStatusRaw(signal);
      if (statusRaw.httpStatus === 401 || statusRaw.httpStatus === 403) {
        const errCode = typeof statusRaw.data.error === 'string' ? statusRaw.data.error : 'unauthorized';
        throw new HostedFolioError(statusRaw.httpStatus, errCode, `Hosted device grant rejected (${errCode})`);
      }
      const spaceStatus = toHostedSpaceStatus(statusRaw.httpStatus, statusRaw.data);
      if (!spaceStatus.reachable || !spaceStatus.v2Enabled || spaceStatus.mode !== 'hosted') {
        throw new HostedFolioError(
          spaceStatus.reachable ? 409 : 503,
          spaceStatus.reason ?? 'hosted_not_ready',
          'Hosted Folio space is not active in v2 hosted mode',
        );
      }

      const policyEpoch = spaceStatus.policyEpoch ?? 1;
      const partAad = buildHostedAad({ identity, space: config.space, scope, purpose: 'part' });
      const manifestAad = buildHostedAad({ identity, space: config.space, scope, purpose: 'manifest' });
      const cutAad = buildHostedAad({ identity, space: config.space, scope, purpose: 'cut' });

      // 1. Encrypt & upload every native checkpoint part as an immutable ciphertext block
      const encryptedParts: Array<{ partId: string; byteLength: number; digest: string }> = [];
      const partBindings: Array<{ nativePartId: string; cipherBlockId: string; cipherByteLength: number }> = [];
      let bytesUploaded = 0;

      for (const meta of bundle.manifest.parts) {
        const plainPart = bundle.parts.get(meta.partId);
        if (!plainPart) {
          throw new HostedFolioError(400, 'missing_local_part', `Local checkpoint missing part '${meta.partId}'`);
        }
        const { blockId, wireBytes } = encryptHostedBlock(key, plainPart, partAad);
        await putCipherBlock(blockId, wireBytes, policyEpoch, signal);
        bytesUploaded += wireBytes.byteLength;
        encryptedParts.push({ partId: blockId, byteLength: wireBytes.byteLength, digest: blockId });
        partBindings.push({
          nativePartId: meta.partId,
          cipherBlockId: blockId,
          cipherByteLength: wireBytes.byteLength,
        });
      }

      // 2. Encrypt the full signed native manifest (keeping semantic vector & actor IDs opaque to server)
      const envelope: EncryptedManifestEnvelope = {
        v: 1,
        space: config.space,
        binding: {
          issuerId: identity.issuerId,
          accountId: identity.accountId,
          networkId: identity.networkId,
          appId: identity.appId,
        },
        nativeManifest: bundle.manifest,
        partBindings,
      };
      const envPlain = Buffer.from(JSON.stringify(envelope), 'utf8');
      const { blockId: envelopeBlockId, wireBytes: envWire } = encryptHostedBlock(key, envPlain, manifestAad);
      await putCipherBlock(envelopeBlockId, envWire, policyEpoch, signal);
      bytesUploaded += envWire.byteLength;

      // 3. Atomically publish checkpoint manifest to F6 with opaque encrypted cut
      const serverCheckpointId = sanitizeServerIdent(
        `cp-${bundle.manifest.checkpointId.slice(0, 48)}-${crypto.randomBytes(4).toString('hex')}`,
        `cp-${crypto.randomUUID()}`,
      );
      const opaqueCut = encryptOpaqueCut(
        key,
        {
          v: 1,
          scope,
          formatEpoch: bundle.manifest.formatEpoch,
          envelopeBlockId,
          nativeCheckpointId: bundle.manifest.checkpointId,
        },
        cutAad,
      );
      const serverSigner = sanitizeServerIdent(identity.deviceId, 'device');
      const serverProof = bundle.manifest.proof || crypto.createHmac('sha256', key).update(opaqueCut).digest('hex');

      let expectedRevision = spaceStatus.checkpointRevision ?? 0;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const requestId = `yuri-cp-${crypto.randomUUID()}`;
        const postRes = await fetchImpl(`${baseUrl}/v2/spaces/${encodedSpace}/checkpoints`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${config.deviceToken}`,
            'content-type': 'application/json',
            'x-folio-protocol-version': '2',
            'x-folio-policy-epoch': String(policyEpoch),
            'idempotency-key': requestId,
          },
          body: JSON.stringify({
            checkpointId: serverCheckpointId,
            scope,
            formatEpoch: bundle.manifest.formatEpoch,
            policyEpoch,
            expectedRevision,
            requestId,
            cut: opaqueCut,
            parts: encryptedParts,
            requiredBlocks: [envelopeBlockId],
            signer: serverSigner,
            proof: serverProof,
          }),
          signal: buildTimeoutSignal(timeoutMs, signal),
        });
        const postData = await parseJsonSafe(postRes);

        if (postRes.status === 200 || postRes.status === 201) {
          return {
            checkpointId: serverCheckpointId,
            revision: optNumber(postData.revision) ?? expectedRevision + 1,
            scope,
            policyEpoch,
            blockCount: encryptedParts.length + 1,
            bytesUploaded,
          };
        }

        if (postRes.status === 409 && postData.error === 'revision_conflict' && typeof postData.currentRevision === 'number') {
          expectedRevision = postData.currentRevision;
          continue;
        }

        const errCode = typeof postData.error === 'string' && postData.error ? postData.error : `http_${postRes.status}`;
        throw new HostedFolioError(postRes.status, errCode, `Hosted checkpoint publish failed (${errCode})`);
      }

      throw new HostedFolioError(409, 'revision_conflict', 'Hosted checkpoint publish exceeded revision retry budget');
    },

    listCheckpoints,

    async downloadCheckpoint(params: {
      readonly scope: string;
      readonly identity: Identity;
      readonly checkpointId?: string;
      readonly signal?: AbortSignal;
    }): Promise<HostedCheckpointDownloadResult> {
      const { scope, identity, signal } = params;
      if (zeroized) {
        return {
          ok: false,
          status: 403,
          code: 'hosted_credentials_cleared',
          scope,
          reason: 'Hosted credentials have been revoked or cleared',
        };
      }

      let key: Uint8Array;
      try {
        key = getOrDeriveKey(identity);
      } catch (err) {
        const status = err instanceof HostedFolioError ? err.status : 400;
        const code = err instanceof HostedFolioError ? err.code : 'hosted_key_required';
        return { ok: false, status, code, scope, reason: err instanceof Error ? err.message : code };
      }

      let targetCheckpointId = params.checkpointId;
      if (!targetCheckpointId) {
        try {
          const all = await listCheckpoints(signal);
          const match = all.find((item) => item.scope === scope);
          if (!match) {
            return {
              ok: false,
              status: 404,
              code: 'checkpoint_not_found',
              scope,
              reason: `No hosted checkpoint available for scope '${scope}'`,
            };
          }
          targetCheckpointId = match.checkpointId;
        } catch (err) {
          const status = err instanceof HostedFolioError ? err.status : 503;
          const code = err instanceof HostedFolioError ? err.code : 'hosted_unreachable';
          return {
            ok: false,
            status,
            code,
            scope,
            reason: sanitizeReason(err instanceof Error ? err.message : code) ?? code,
          };
        }
      }

      const cpRes = await fetchImpl(
        `${baseUrl}/v2/spaces/${encodedSpace}/checkpoints/${encodeURIComponent(targetCheckpointId)}`,
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${config.deviceToken}`,
            'x-folio-protocol-version': '2',
          },
          signal: buildTimeoutSignal(timeoutMs, signal),
        },
      );
      const cpData = await parseJsonSafe(cpRes);
      if (cpRes.status < 200 || cpRes.status >= 300) {
        const errCode = typeof cpData.error === 'string' && cpData.error ? cpData.error : `http_${cpRes.status}`;
        return {
          ok: false,
          status: cpRes.status,
          code: errCode,
          scope,
          checkpointId: targetCheckpointId,
          reason: `Hosted checkpoint fetch failed (${errCode})`,
        };
      }

      const integrity = asRecord(cpData.integrity);
      const serverMissing = Array.isArray(integrity.missingBlocks)
        ? integrity.missingBlocks.filter((x): x is string => typeof x === 'string')
        : [];
      if (integrity.complete !== true || serverMissing.length > 0) {
        return {
          ok: false,
          status: 409,
          code: 'missing_blocks',
          scope,
          checkpointId: targetCheckpointId,
          missingBlocks: serverMissing,
          reason: `Hosted checkpoint is incomplete (${serverMissing.length} missing blocks)`,
        };
      }

      const serverManifest = asRecord(cpData.manifest);
      const cutAad = buildHostedAad({ identity, space: config.space, scope, purpose: 'cut' });
      const manifestAad = buildHostedAad({ identity, space: config.space, scope, purpose: 'manifest' });
      const partAad = buildHostedAad({ identity, space: config.space, scope, purpose: 'part' });

      let cutInfo: Record<string, unknown>;
      try {
        cutInfo = decryptOpaqueCut(key, serverManifest.cut, cutAad);
      } catch (err) {
        return {
          ok: false,
          status: 422,
          code: err instanceof HostedCryptoError ? err.code : 'corrupt_checkpoint',
          scope,
          checkpointId: targetCheckpointId,
          reason: err instanceof Error ? err.message : 'Failed to decrypt hosted checkpoint cut',
        };
      }

      const envelopeBlockId = typeof cutInfo.envelopeBlockId === 'string' ? cutInfo.envelopeBlockId : '';
      if (!envelopeBlockId) {
        return {
          ok: false,
          status: 422,
          code: 'corrupt_checkpoint',
          scope,
          checkpointId: targetCheckpointId,
          reason: 'Decrypted checkpoint cut missing envelopeBlockId',
        };
      }

      let bytesDownloaded = 0;
      const envFetch = await getCipherBlock(envelopeBlockId, signal);
      if (!envFetch.ok) {
        const isMissing = envFetch.status === 404 || envFetch.code === 'block_not_found';
        return {
          ok: false,
          status: envFetch.status,
          code: isMissing ? 'missing_blocks' : envFetch.code,
          scope,
          checkpointId: targetCheckpointId,
          ...(isMissing ? { missingBlocks: [envelopeBlockId] } : {}),
          reason: `Failed to fetch checkpoint manifest block (${envFetch.code})`,
        };
      }
      bytesDownloaded += envFetch.bytes.byteLength;

      let envelope: EncryptedManifestEnvelope;
      try {
        const plainEnv = decryptHostedBlock(key, envelopeBlockId, envFetch.bytes, manifestAad);
        envelope = JSON.parse(Buffer.from(plainEnv).toString('utf8')) as EncryptedManifestEnvelope;
      } catch (err) {
        return {
          ok: false,
          status: 422,
          code: err instanceof HostedCryptoError ? err.code : 'corrupt_block',
          scope,
          checkpointId: targetCheckpointId,
          reason: err instanceof Error ? err.message : 'Failed to decrypt checkpoint manifest envelope',
        };
      }

      if (
        envelope.v !== 1 ||
        envelope.space !== config.space ||
        envelope.binding.issuerId !== identity.issuerId ||
        envelope.binding.accountId !== identity.accountId ||
        envelope.binding.networkId !== identity.networkId ||
        envelope.binding.appId !== identity.appId ||
        envelope.nativeManifest.scope !== scope
      ) {
        return {
          ok: false,
          status: 403,
          code: 'binding_mismatch',
          scope,
          checkpointId: targetCheckpointId,
          reason: 'Hosted checkpoint binding does not match active workspace identity',
        };
      }

      const decryptedParts = new Map<string, Uint8Array>();
      for (const binding of envelope.partBindings) {
        const partFetch = await getCipherBlock(binding.cipherBlockId, signal);
        if (!partFetch.ok) {
          const isMissing = partFetch.status === 404 || partFetch.code === 'block_not_found';
          return {
            ok: false,
            status: partFetch.status,
            code: isMissing ? 'missing_blocks' : partFetch.code,
            scope,
            checkpointId: targetCheckpointId,
            ...(isMissing ? { missingBlocks: [binding.cipherBlockId] } : {}),
            reason: `Failed to fetch checkpoint part block (${partFetch.code})`,
          };
        }
        bytesDownloaded += partFetch.bytes.byteLength;
        if (partFetch.bytes.byteLength !== binding.cipherByteLength) {
          return {
            ok: false,
            status: 422,
            code: 'corrupt_block',
            scope,
            checkpointId: targetCheckpointId,
            reason: 'Downloaded ciphertext part length does not match signed manifest',
          };
        }
        try {
          const plainPart = decryptHostedBlock(key, binding.cipherBlockId, partFetch.bytes, partAad);
          decryptedParts.set(binding.nativePartId, plainPart);
        } catch (err) {
          return {
            ok: false,
            status: 422,
            code: err instanceof HostedCryptoError ? err.code : 'corrupt_block',
            scope,
            checkpointId: targetCheckpointId,
            reason: err instanceof Error ? err.message : 'Failed to decrypt checkpoint part block',
          };
        }
      }

      return {
        ok: true,
        checkpointId: targetCheckpointId,
        revision: optNumber(cpData.revision) ?? 0,
        scope,
        policyEpoch: optNumber(cpData.policyEpoch) ?? 1,
        manifest: envelope.nativeManifest,
        parts: decryptedParts,
        bytesDownloaded,
      };
    },

    zeroize(): void {
      if (zeroized) return;
      zeroized = true;
      if (rawEncryptionKey instanceof Uint8Array) {
        zeroizeKey(rawEncryptionKey);
      }
      rawEncryptionKey = undefined;
      rawRecoveryKey = undefined;
      for (const k of derivedKeys.values()) {
        zeroizeKey(k);
      }
      derivedKeys.clear();
    },
  };
}

export function resolveHostedAdapterFromEnv(): HostedSyncAdapter | null {
  const baseUrl = process.env.YURI_FOLIO_HOSTED_URL?.trim();
  const space = process.env.YURI_FOLIO_HOSTED_SPACE?.trim();
  const deviceToken = process.env.YURI_FOLIO_HOSTED_TOKEN?.trim();
  if (!baseUrl || !space || !deviceToken) {
    return null;
  }
  const adminBaseUrl = process.env.YURI_FOLIO_HOSTED_ADMIN_URL?.trim();
  const adminToken = process.env.YURI_FOLIO_HOSTED_ADMIN_TOKEN?.trim();
  const hostedKey = process.env.YURI_FOLIO_HOSTED_KEY?.trim();
  const recoveryKey = process.env.YURI_FOLIO_HOSTED_RECOVERY_KEY?.trim();
  return createFolioHostedClient({
    baseUrl,
    space,
    deviceToken,
    ...(hostedKey ? { encryptionKey: hostedKey } : {}),
    ...(recoveryKey ? { recoveryKey } : {}),
    ...(adminBaseUrl ? { adminBaseUrl } : {}),
    ...(adminToken ? { adminToken } : {}),
  });
}
