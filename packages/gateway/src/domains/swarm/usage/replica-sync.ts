import type { Mutation, Replica } from '../contracts.ts';
import type { LegacyClaimRecord, UsageLedgerStore } from './store.ts';
import type { LedgerManifest, TurnRecord, UsageBucketRecord } from './types.ts';

export const BUCKET_PREFIX = 'bucket/';
export const TURN_PREFIX = 'turn/';
export const LEDGER_PREFIX = 'ledger/';
export const MIGRATION_PREFIX = 'migration/';

function parseJson<T>(raw: string | null): T | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
}

/**
 * Folio 并发版本分支收敛：
 * 对于同一键可能返回多个并发版本 `readonly (string | null)[]`，
 * 取最高 revision；相同 revision 时取 updatedAt/writerEpoch 更高者，再以确定性字典序兜底，保证多机收敛一致。
 */
export function resolveConcurrentVersion<T extends { revision: number; updatedAt?: number; writerEpoch?: number }>(
  values: readonly (string | null)[],
): T | null {
  let winner: { value: T; raw: string } | null = null;
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const parsed = parseJson<T>(raw);
    if (!parsed || typeof parsed.revision !== 'number' || !Number.isFinite(parsed.revision)) continue;
    if (!winner) {
      winner = { value: parsed, raw };
      continue;
    }
    const cur = winner.value;
    const epochA = parsed.writerEpoch ?? 0;
    const epochB = cur.writerEpoch ?? 0;
    if (epochA !== epochB) {
      if (epochA > epochB) winner = { value: parsed, raw };
      continue;
    }
    if (parsed.revision !== cur.revision) {
      if (parsed.revision > cur.revision) winner = { value: parsed, raw };
      continue;
    }
    const tsA = parsed.updatedAt ?? 0;
    const tsB = cur.updatedAt ?? 0;
    if (tsA !== tsB) {
      if (tsA > tsB) winner = { value: parsed, raw };
      continue;
    }
    if (raw > winner.raw) {
      winner = { value: parsed, raw };
    }
  }
  return winner?.value ?? null;
}

export function createReplicaSync(replica: Replica, scope: string, store: UsageLedgerStore) {
  const publishMutations = async (changes: readonly Mutation[]): Promise<void> => {
    if (!changes.length) return;
    await replica.write(scope, changes);
  };

  const publishBucket = (bucket: UsageBucketRecord) =>
    publishMutations([{ key: `${BUCKET_PREFIX}${bucket.bucketKey}`, value: JSON.stringify(bucket) }]);

  const publishTurn = (turn: TurnRecord) =>
    publishMutations([{ key: `${TURN_PREFIX}${encodeURIComponent(turn.sid)}/${encodeURIComponent(turn.turnId)}`, value: JSON.stringify(turn) }]);

  const publishManifest = (manifest: LedgerManifest) =>
    publishMutations([{ key: `${LEDGER_PREFIX}${encodeURIComponent(manifest.ledgerId)}`, value: JSON.stringify(manifest) }]);

  const publishLegacyClaim = (claim: LegacyClaimRecord) =>
    publishMutations([{ key: `${MIGRATION_PREFIX}${encodeURIComponent(claim.sourceId)}`, value: JSON.stringify(claim) }]);

  const applyKey = (key: string, values: readonly (string | null)[]): boolean => {
    if (key.startsWith(BUCKET_PREFIX)) {
      const bucket = resolveConcurrentVersion<UsageBucketRecord>(values);
      if (!bucket || typeof bucket.bucketKey !== 'string' || typeof bucket.ledgerId !== 'string') return false;
      return store.applySyncedBucket(bucket);
    }
    if (key.startsWith(TURN_PREFIX)) {
      const turn = resolveConcurrentVersion<TurnRecord>(values);
      if (!turn || typeof turn.sid !== 'string' || typeof turn.turnId !== 'string') return false;
      return store.upsertTurn(turn).changed;
    }
    if (key.startsWith(LEDGER_PREFIX)) {
      const manifest = resolveConcurrentVersion<LedgerManifest>(values);
      if (!manifest || typeof manifest.ledgerId !== 'string') return false;
      return store.upsertManifest(manifest);
    }
    if (key.startsWith(MIGRATION_PREFIX)) {
      const claim = resolveConcurrentVersion<LegacyClaimRecord>(values);
      if (!claim || typeof claim.sourceId !== 'string') return false;
      return store.upsertLegacyClaim(claim);
    }
    return false;
  };

  const syncAll = (): number => {
    let applied = 0;
    for (const prefix of [LEDGER_PREFIX, BUCKET_PREFIX, TURN_PREFIX, MIGRATION_PREFIX]) {
      for (const [key, values] of replica.scan(scope, prefix)) {
        if (applyKey(key, values)) applied += 1;
      }
    }
    return applied;
  };

  const syncKeys = (keys: readonly string[]): number => {
    let applied = 0;
    for (const key of keys) {
      const values = replica.get(scope, key);
      if (applyKey(key, values)) applied += 1;
    }
    return applied;
  };

  const unsubscribe = replica.subscribe((changedScope, keys) => {
    if (changedScope !== scope) return;
    syncKeys(keys);
  });

  return {
    publishMutations,
    publishBucket,
    publishTurn,
    publishManifest,
    publishLegacyClaim,
    syncAll,
    syncKeys,
    vector: () => replica.vector(scope),
    close: unsubscribe,
  };
}
