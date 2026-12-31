import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openSqliteDb } from '../../../core/sqlite.ts';
import {
  detectOpenCodeKinds,
  readOpenCodeTurns,
  resolveOpenCodeDbSources,
} from '../../ops/usage-analytics.ts';
import {
  computeUtcInterval,
  formatBucketKey,
  normalizeCostMicros,
  normalizeDimensions,
  normalizeTokenParts,
  usdToMicros,
} from './normalize.ts';
import type { createReplicaSync } from './replica-sync.ts';
import type { LegacyClaimRecord, UsageLedgerStore } from './store.ts';
import type {
  BucketKeyFields,
  LedgerManifest,
  LegacyImportOptions,
  LegacyMigrationReport,
  LegacyRecordInput,
  ReconciliationItem,
  TurnRecord,
  UsageBucketRecord,
} from './types.ts';

export interface MigrationRuntime {
  store: UsageLedgerStore;
  sync: ReturnType<typeof createReplicaSync>;
  getLedgerId: () => string;
  deviceId: string;
  tzOffsetMinutes: number;
  defaultPriceVersion: string;
  now: () => number;
  resolveLegacySources?: () => string[];
  ensureOwnedManifest: (coveredThrough: number) => Promise<LedgerManifest>;
}

/**
 * 批量把一组历史明细（或旧 OpenCode 消息）导入本账本的独立桶：
 * - 单一导入者检查（先同步 Replica，若已有其他账本声明同一 sourceId 则立即拒绝）
 * - 严格切点（observedAt >= cutoverTs 跳过，由受管运行时负责）
 * - 排除已关联受管回执的消息
 * - 同一 sourceId + recordId 幂等去重
 * - 仅汇总来源且与现有历史/受管时间桶重叠无法核实归因时，写入待核对表而非直接相加
 */
export async function importLegacyRecords(
  rt: MigrationRuntime,
  sourceId: string,
  records: readonly LegacyRecordInput[],
  options: { cutoverTs?: number } = {},
): Promise<LegacyMigrationReport> {
  rt.sync.syncAll();
  const ledgerId = rt.getLedgerId();
  const cutoverTs = options.cutoverTs ?? rt.now();

  const existingClaim = rt.store.getLegacyClaim(sourceId);
  if (existingClaim && existingClaim.importerLedgerId !== ledgerId) {
    return {
      sourceId,
      importerLedgerId: existingClaim.importerLedgerId,
      cutoverTs: existingClaim.cutoverTs,
      status: 'already_claimed_by_other',
      importedCount: 0,
      skippedManagedCount: 0,
      skippedDuplicateCount: 0,
      skippedAfterCutoverCount: 0,
      conflictCount: 0,
      bucketCount: 0,
    };
  }

  let importedCount = 0;
  let skippedManagedCount = 0;
  let skippedDuplicateCount = 0;
  let skippedAfterCutoverCount = 0;
  let conflictCount = 0;
  let maxObservedAt = 0;

  const touchedBuckets = new Map<string, BucketKeyFields>();
  const newTurns: TurnRecord[] = [];
  const current = rt.now();

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    if (rec.observedAt >= cutoverTs) {
      skippedAfterCutoverCount += 1;
      continue;
    }

    const dims = normalizeDimensions({
      provider: rec.provider,
      model: rec.model,
      projectId: rec.projectId,
      agent: rec.agent,
      purpose: rec.purpose ?? 'legacy_import',
      currency: rec.currency,
      priceVersion: rec.priceVersion ?? rt.defaultPriceVersion,
    });
    const { intervalStartUtc, intervalEndUtc } = computeUtcInterval(rec.observedAt, rt.tzOffsetMinutes);
    const tokens = normalizeTokenParts(rec.tokens, { accounting: rec.tokenAccounting });
    const costMicros = normalizeCostMicros({ costMicros: rec.costMicros, costUsd: rec.costUsd });

    // 仅汇总、无原始可核验消息 ID 的来源：检测是否存在重叠时间段+相同维度的既有桶（跨任何账本或用途）
    if (rec.summaryOnly) {
      const overlapping = rt.store
        .listBuckets({ startTs: intervalStartUtc, endTs: intervalEndUtc })
        .some(
          (b) =>
            b.intervalStartUtc === intervalStartUtc &&
            b.intervalEndUtc === intervalEndUtc &&
            b.projectId === dims.projectId &&
            b.provider === dims.provider &&
            b.model === dims.model &&
            (b.costMicros > 0 || b.calls > 0),
        );
      if (overlapping) {
        const keyFields: BucketKeyFields = {
          ledgerId,
          intervalStartUtc,
          intervalEndUtc,
          projectId: dims.projectId,
          provider: dims.provider,
          model: dims.model,
          agent: dims.agent,
          purpose: dims.purpose,
          currency: dims.currency,
          priceVersion: dims.priceVersion,
        };
        const bucketKey = formatBucketKey(keyFields);
        const fingerprint = crypto
          .createHash('sha256')
          .update(`${sourceId}|${bucketKey}|${rec.observedAt}|${costMicros}|${tokens.input}|${tokens.output}|${i}`)
          .digest('hex')
          .slice(0, 16);
        const inserted = rt.store.insertReconciliation({
          id: `rec_${fingerprint}`,
          sourceId,
          bucketKey,
          intervalStartUtc,
          intervalEndUtc,
          projectId: dims.projectId,
          provider: dims.provider,
          model: dims.model,
          agent: dims.agent,
          purpose: dims.purpose,
          currency: dims.currency,
          priceVersion: dims.priceVersion,
          inputTokens: tokens.input,
          outputTokens: tokens.output,
          reasoningTokens: tokens.reasoning,
          cacheReadTokens: tokens.cacheRead,
          cacheWriteTokens: tokens.cacheWrite,
          costMicros,
          calls: 1,
          errors: rec.errors ?? 0,
          reason: 'overlapping_summary_only_source',
          status: 'pending_review',
          createdAt: current,
          resolvedAt: null,
        });
        if (inserted) conflictCount += 1;
        else skippedDuplicateCount += 1;
        continue;
      }
    }

    const recordId =
      rec.recordId ??
      `rec:${crypto
        .createHash('sha256')
        .update(`${rec.observedAt}|${rec.sid ?? ''}|${rec.turnId ?? ''}|${dims.provider}|${dims.model}|${costMicros}|${i}`)
        .digest('hex')
        .slice(0, 20)}`;

    // 已导入过同一 sourceId + recordId：幂等跳过
    if (rt.store.hasLegacyRecord(sourceId, recordId)) {
      skippedDuplicateCount += 1;
      continue;
    }

    // 排除已关联受管回执的消息
    if (
      rt.store.hasManagedReceipt({
        msgId: rec.turnId ?? rec.recordId,
        sessionId: rec.sid,
        providerRequestId: rec.providerRequestId,
      })
    ) {
      skippedManagedCount += 1;
      continue;
    }

    if (!rt.store.rememberLegacyRecord(sourceId, recordId, current)) {
      skippedDuplicateCount += 1;
      continue;
    }

    const requestId = `legacy:${sourceId}:${recordId}`;
    rt.store.insertPendingCall({
      ledgerId,
      requestId,
      attemptId: 'import',
      projectId: dims.projectId,
      sid: rec.sid ?? '',
      turnId: rec.turnId ?? recordId,
      provider: dims.provider,
      model: dims.model,
      agent: dims.agent,
      purpose: dims.purpose,
      executorDeviceId: rt.deviceId,
      exitDeviceId: rt.deviceId,
      observedAt: rec.observedAt,
      intervalStartUtc,
      intervalEndUtc,
      status: 'pending',
      currency: dims.currency,
      priceVersion: dims.priceVersion,
    });
    rt.store.updateSettledCall({
      ledgerId,
      requestId,
      attemptId: 'import',
      providerRequestId: rec.providerRequestId ?? null,
      status: (rec.errors ?? 0) > 0 && costMicros === 0 && tokens.input === 0 && tokens.output === 0 ? 'failed_error' : 'settled',
      deduplicatedOf: null,
      currency: dims.currency,
      priceVersion: dims.priceVersion,
      costMicros,
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      reasoningTokens: tokens.reasoning,
      cacheReadTokens: tokens.cacheRead,
      cacheWriteTokens: tokens.cacheWrite,
      settledAt: rec.observedAt,
      errorCode: (rec.errors ?? 0) > 0 ? 'legacy_error' : null,
    });

    const keyFields: BucketKeyFields = {
      ledgerId,
      intervalStartUtc,
      intervalEndUtc,
      projectId: dims.projectId,
      provider: dims.provider,
      model: dims.model,
      agent: dims.agent,
      purpose: dims.purpose,
      currency: dims.currency,
      priceVersion: dims.priceVersion,
    };
    touchedBuckets.set(formatBucketKey(keyFields), keyFields);

    const turnId = rec.turnId ?? recordId;
    if (rec.sid && turnId) {
      const turn: TurnRecord = {
        sid: rec.sid,
        turnId,
        ledgerId,
        writerEpoch: 1,
        projectId: dims.projectId,
        provider: dims.provider,
        model: dims.model,
        agent: dims.agent,
        purpose: dims.purpose,
        observedAt: rec.observedAt,
        intervalStartUtc,
        intervalEndUtc,
        revision: 1,
      };
      if (rt.store.upsertTurn(turn).changed) {
        newTurns.push(turn);
      }
    }

    importedCount += 1;
    if (rec.observedAt > maxObservedAt) maxObservedAt = rec.observedAt;
  }

  const manifest = await rt.ensureOwnedManifest(Math.max(maxObservedAt, existingClaim?.cutoverTs ?? 0));
  const publishedBuckets: UsageBucketRecord[] = [];
  for (const fields of touchedBuckets.values()) {
    const bucket = rt.store.recomputeOwnedBucket(fields, manifest.coveredThrough, current);
    publishedBuckets.push(bucket);
  }

  const mutations = [
    ...publishedBuckets.map((b) => ({ key: `bucket/${b.bucketKey}`, value: JSON.stringify(b) })),
    ...newTurns.map((t) => ({
      key: `turn/${encodeURIComponent(t.sid)}/${encodeURIComponent(t.turnId)}`,
      value: JSON.stringify(t),
    })),
  ];
  await rt.sync.publishMutations(mutations);

  const claim: LegacyClaimRecord = {
    sourceId,
    importerLedgerId: ledgerId,
    cutoverTs,
    status: 'completed',
    importedCount: (existingClaim?.importedCount ?? 0) + importedCount,
    skippedManagedCount: (existingClaim?.skippedManagedCount ?? 0) + skippedManagedCount,
    conflictCount: (existingClaim?.conflictCount ?? 0) + conflictCount,
    revision: (existingClaim?.revision ?? 0) + 1,
    updatedAt: current,
  };
  rt.store.upsertLegacyClaim(claim);
  await rt.sync.publishLegacyClaim(claim);

  return {
    sourceId,
    importerLedgerId: ledgerId,
    cutoverTs,
    status: 'completed',
    importedCount,
    skippedManagedCount,
    skippedDuplicateCount,
    skippedAfterCutoverCount,
    conflictCount,
    bucketCount: publishedBuckets.length,
  };
}

export function canonicalLegacyPath(dbPath: string): string {
  try {
    return fs.realpathSync(dbPath);
  } catch {
    return path.resolve(dbPath);
  }
}

export async function importLegacyOpenCode(
  rt: MigrationRuntime,
  options: LegacyImportOptions = {},
): Promise<LegacyMigrationReport> {
  const dbPaths = options.dbPaths?.length
    ? [...options.dbPaths]
    : rt.resolveLegacySources
      ? rt.resolveLegacySources()
      : resolveOpenCodeDbSources();
  const sourceId = options.sourceId ?? (dbPaths.length ? `opencode:${dbPaths.slice().sort().join(',')}` : 'opencode:default');
  const cutoverTs = options.cutoverTs ?? rt.now();

  if (!dbPaths.length) {
    return {
      sourceId,
      importerLedgerId: rt.getLedgerId(),
      cutoverTs,
      status: 'no_sources',
      importedCount: 0,
      skippedManagedCount: 0,
      skippedDuplicateCount: 0,
      skippedAfterCutoverCount: 0,
      conflictCount: 0,
      bucketCount: 0,
    };
  }

  const collected: LegacyRecordInput[] = [];
  const current = rt.now();
  for (const dbPath of dbPaths) {
    const src = await openSqliteDb(dbPath, { readonly: true, busyTimeoutMs: 2000, foreignKeys: false });
    try {
      const kinds = detectOpenCodeKinds(src);
      for (const kind of kinds) {
        for (const turn of readOpenCodeTurns(src, kind, 0, current + 3600_000, current)) {
          collected.push({
            recordId: turn.id,
            sid: turn.sessionId,
            turnId: turn.rawId,
            projectId: turn.project,
            provider: turn.provider,
            model: turn.model,
            agent: turn.agent,
            purpose: options.purpose ?? 'legacy_import',
            observedAt: turn.created,
            costMicros: usdToMicros(turn.cost),
            tokens: {
              input: turn.tokens[0],
              output: turn.tokens[1],
              reasoning: turn.tokens[2],
              cacheRead: turn.tokens[3],
              cacheWrite: turn.tokens[4],
            },
            tokenAccounting: 'separate',
            errors: turn.errors,
          });
        }
      }
    } finally {
      src.close();
    }
  }

  const report = await importLegacyRecords(rt, sourceId, collected, { cutoverTs });
  if (report.status === 'completed') {
    const completedAt = rt.now();
    for (const dbPath of dbPaths) {
      rt.store.markLegacySourceMigrated(canonicalLegacyPath(dbPath), sourceId, cutoverTs, completedAt);
    }
  }
  return report;
}

export async function resolveReconciliationItem(
  rt: MigrationRuntime,
  id: string,
  decision: 'accept' | 'discard',
): Promise<ReconciliationItem> {
  const item = rt.store.getReconciliation(id);
  if (!item) {
    throw new Error(`Reconciliation item not found: ${id}`);
  }
  if (item.status !== 'pending_review') {
    return item;
  }
  const current = rt.now();
  if (decision === 'discard') {
    return rt.store.updateReconciliationStatus(id, 'discarded', current);
  }

  const ledgerId = rt.getLedgerId();
  const requestId = `reconciled:${item.id}`;
  rt.store.insertPendingCall({
    ledgerId,
    requestId,
    attemptId: 'accept',
    projectId: item.projectId,
    sid: '',
    turnId: '',
    provider: item.provider,
    model: item.model,
    agent: item.agent,
    purpose: item.purpose,
    executorDeviceId: rt.deviceId,
    exitDeviceId: rt.deviceId,
    observedAt: item.intervalStartUtc,
    intervalStartUtc: item.intervalStartUtc,
    intervalEndUtc: item.intervalEndUtc,
    status: 'pending',
    currency: item.currency,
    priceVersion: item.priceVersion,
  });
  rt.store.updateSettledCall({
    ledgerId,
    requestId,
    attemptId: 'accept',
    providerRequestId: null,
    status: 'settled',
    deduplicatedOf: null,
    currency: item.currency,
    priceVersion: item.priceVersion,
    costMicros: item.costMicros,
    inputTokens: item.inputTokens,
    outputTokens: item.outputTokens,
    reasoningTokens: item.reasoningTokens,
    cacheReadTokens: item.cacheReadTokens,
    cacheWriteTokens: item.cacheWriteTokens,
    settledAt: current,
    errorCode: null,
  });

  const manifest = await rt.ensureOwnedManifest(item.intervalEndUtc);
  const bucket = rt.store.recomputeOwnedBucket(
    {
      ledgerId,
      intervalStartUtc: item.intervalStartUtc,
      intervalEndUtc: item.intervalEndUtc,
      projectId: item.projectId,
      provider: item.provider,
      model: item.model,
      agent: item.agent,
      purpose: item.purpose,
      currency: item.currency,
      priceVersion: item.priceVersion,
    },
    manifest.coveredThrough,
    current,
  );
  await rt.sync.publishBucket(bucket);

  return rt.store.updateReconciliationStatus(id, 'accepted', current);
}
