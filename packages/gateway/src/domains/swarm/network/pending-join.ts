import type { TandemKeyStore } from './sdk-types.ts';

export const PENDING_JOIN_KEY = 'yuri.swarm.pending_join.v1';

export interface PersistedPendingJoin {
  readonly version: 1;
  readonly requestId: string;
  readonly issuerId: string;
  readonly accountId: string;
  readonly networkId: string;
  readonly displayName?: string;
  readonly expiresAt?: number;
  readonly createdAt: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function sdkSessionKey(appId: string, issuerId: string, instanceId: string): string {
  return `tandem:session:${appId}:${issuerId}:${instanceId}`;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optionalFinitePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function parsePersistedPendingJoin(raw: Uint8Array | null): PersistedPendingJoin | null {
  if (!raw || raw.byteLength === 0) return null;
  try {
    const parsed: unknown = JSON.parse(decoder.decode(raw));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== 1) return null;
    const requestId = nonEmptyString(obj.requestId);
    const issuerId = nonEmptyString(obj.issuerId);
    const accountId = nonEmptyString(obj.accountId);
    const networkId = nonEmptyString(obj.networkId);
    if (!requestId || !issuerId || !accountId || !networkId) return null;
    const displayName = nonEmptyString(obj.displayName);
    const expiresAt = optionalFinitePositive(obj.expiresAt);
    const createdAt = optionalFinitePositive(obj.createdAt) ?? 0;
    return {
      version: 1,
      requestId,
      issuerId,
      accountId,
      networkId,
      ...(displayName ? { displayName } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      createdAt,
    };
  } catch {
    return null;
  }
}

export async function readPersistedPendingJoin(keyStore: TandemKeyStore): Promise<PersistedPendingJoin | null> {
  try {
    const raw = await keyStore.get(PENDING_JOIN_KEY);
    if (!raw) return null;
    const parsed = parsePersistedPendingJoin(raw);
    if (!parsed) {
      await Promise.resolve(keyStore.delete(PENDING_JOIN_KEY)).catch(() => {});
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function readSdkSessionRecord(
  keyStore: TandemKeyStore,
  appId: string,
  issuerId: string,
  instanceId: string,
): Promise<{ exists: boolean; hasGrant: boolean }> {
  try {
    const raw = await keyStore.get(sdkSessionKey(appId, issuerId, instanceId));
    if (!raw || raw.byteLength === 0) return { exists: false, hasGrant: false };
    const parsed = JSON.parse(decoder.decode(raw)) as { appGrant?: unknown };
    const hasGrant = typeof parsed?.appGrant === 'string' && parsed.appGrant.trim().length > 0;
    return { exists: true, hasGrant };
  } catch {
    return { exists: true, hasGrant: false };
  }
}

/**
 * Ensures the Tandem SDK session entry carries the pending accountId/networkId (with an empty
 * appGrant) so that `sdkHandle.account.claimDecision(joinRequestId)` succeeds after a Gateway
 * restart. Never overwrites an existing authenticated session that holds a non-empty appGrant.
 */
export async function syncPendingSdkSessionIdentity(
  keyStore: TandemKeyStore,
  params: {
    readonly appId: string;
    readonly issuerId: string;
    readonly instanceId: string;
    readonly accountId: string;
    readonly networkId: string;
  },
): Promise<void> {
  if (!params.issuerId || !params.instanceId || !params.accountId || !params.networkId) return;
  const existing = await readSdkSessionRecord(keyStore, params.appId, params.issuerId, params.instanceId);
  if (existing.hasGrant) return;
  const payload = encoder.encode(
    JSON.stringify({
      accountId: params.accountId,
      networkId: params.networkId,
      membershipEpoch: 0,
      membershipExpiresAt: 0,
      offlineExpiresAt: 0,
      appGrant: '',
    }),
  );
  await Promise.resolve(keyStore.set(sdkSessionKey(params.appId, params.issuerId, params.instanceId), payload));
}

/**
 * Removes the unauthenticated SDK session placeholder written for pending restart recovery.
 * Never removes a session entry that holds a non-empty appGrant.
 */
export async function clearUnauthenticatedSdkSessionIdentity(
  keyStore: TandemKeyStore,
  params: {
    readonly appId: string;
    readonly issuerId: string;
    readonly instanceId: string;
  },
): Promise<void> {
  if (!params.issuerId || !params.instanceId) return;
  const existing = await readSdkSessionRecord(keyStore, params.appId, params.issuerId, params.instanceId);
  if (!existing.exists || existing.hasGrant) return;
  await Promise.resolve(keyStore.delete(sdkSessionKey(params.appId, params.issuerId, params.instanceId))).catch(() => {});
}

export async function writePersistedPendingJoin(
  keyStore: TandemKeyStore,
  record: PersistedPendingJoin,
  sdkScope?: { readonly appId: string; readonly instanceId: string },
): Promise<void> {
  // Never store credentials, tickets, recovery keys, or grants in the pending join record.
  const sanitized: PersistedPendingJoin = {
    version: 1,
    requestId: record.requestId.trim(),
    issuerId: record.issuerId.trim(),
    accountId: record.accountId.trim(),
    networkId: record.networkId.trim(),
    ...(record.displayName?.trim() ? { displayName: record.displayName.trim() } : {}),
    ...(optionalFinitePositive(record.expiresAt) !== undefined ? { expiresAt: record.expiresAt } : {}),
    createdAt: optionalFinitePositive(record.createdAt) ?? Date.now(),
  };
  await Promise.resolve(keyStore.set(PENDING_JOIN_KEY, encoder.encode(JSON.stringify(sanitized))));
  if (sdkScope && sanitized.issuerId && sdkScope.instanceId) {
    await syncPendingSdkSessionIdentity(keyStore, {
      appId: sdkScope.appId,
      issuerId: sanitized.issuerId,
      instanceId: sdkScope.instanceId,
      accountId: sanitized.accountId,
      networkId: sanitized.networkId,
    }).catch(() => {});
  }
}

export async function deletePersistedPendingJoin(
  keyStore: TandemKeyStore,
  options?: {
    readonly removeUnauthenticatedSdkSession?: boolean;
    readonly appId?: string;
    readonly issuerId?: string;
    readonly instanceId?: string;
  },
): Promise<void> {
  await Promise.resolve(keyStore.delete(PENDING_JOIN_KEY)).catch(() => {});
  if (
    options?.removeUnauthenticatedSdkSession &&
    options.appId &&
    options.issuerId &&
    options.instanceId
  ) {
    await clearUnauthenticatedSdkSessionIdentity(keyStore, {
      appId: options.appId,
      issuerId: options.issuerId,
      instanceId: options.instanceId,
    });
  }
}
