import { Context as EffectContext, Effect, Layer } from 'effect';
import path from 'node:path';
import type { AnalyticsOptions } from '../../ops/usage-analytics.ts';
import type { Caller, Context, Handler, Identity } from '../contracts.ts';
import { buildSwarmUsageAnalytics } from './aggregator.ts';
import {
  canonicalLegacyPath,
  importLegacyOpenCode,
  importLegacyRecords,
  resolveReconciliationItem,
  type MigrationRuntime,
} from './migration.ts';
import {
  computeUtcInterval,
  DEFAULT_EXCHANGE_RATE_VERSION,
  DEFAULT_EXCHANGE_RATES,
  DEFAULT_PRICE_VERSION,
  formatTimezoneLabel,
  microsToUsd,
  normalizeCostMicros,
  normalizeDimensions,
  normalizeTokenParts,
  round4,
} from './normalize.ts';
import { createReplicaSync } from './replica-sync.ts';
import { createUsageLedgerStore } from './store.ts';
import type {
  BeginCallInput,
  CoverageCheckpoint,
  HandoffBundle,
  LedgerManifest,
  LegacyImportOptions,
  LegacyRecordInput,
  ListCallsQuery,
  LocalCallRecord,
  SettleCallInput,
  SummaryQuery,
  SwarmUsageAnalyticsResponse,
  SwarmUsageFeature,
  TurnRecord,
  TurnRecordInput,
  UsageBucketRecord,
  UsageOptions,
  UsageSummaryResult,
} from './types.ts';

export * from './types.ts';
export { computeUtcInterval, formatBucketKey, normalizeTokenParts } from './normalize.ts';

export async function createUsage(context: Context, options: UsageOptions = {}): Promise<SwarmUsageFeature> {
  const mode = options.mode ?? 'full';
  const now = options.now ?? Date.now;
  const replicaScope = options.replicaScope ?? 'usage';
  const defaultTz = options.tzOffsetMinutes ?? 0;
  const defaultTzLabel = options.accountTimezone;
  const defaultPriceVersion = options.priceVersion ?? DEFAULT_PRICE_VERSION;
  const defaultExchangeRateVersion = options.exchangeRateVersion ?? DEFAULT_EXCHANGE_RATE_VERSION;
  const exchangeRates = { ...DEFAULT_EXCHANGE_RATES, ...(options.exchangeRates ?? {}) };

  const store = mode === 'full' ? await createUsageLedgerStore(path.join(context.dataDir, 'swarm-usage.sqlite')) : null;
  let activeLedgerId = store?.getMeta('active_ledger_id') ?? options.ledgerId ?? context.network.self.instanceId;
  if (store && !store.getMeta('active_ledger_id')) {
    store.setMeta('active_ledger_id', activeLedgerId);
  }

  const sync = store ? createReplicaSync(context.replica, replicaScope, store) : null;
  sync?.syncAll();

  const ensureOwnedManifest = async (coveredThrough: number): Promise<LedgerManifest> => {
    if (!store || !sync) throw new Error('Light mode does not own a local usage ledger');
    const existing = store.getManifest(activeLedgerId);
    if (existing?.retired) {
      throw new Error(`Ledger ${activeLedgerId} has been retired after handoff`);
    }
    const manifest: LedgerManifest = {
      ledgerId: activeLedgerId,
      deviceId: context.network.self.deviceId,
      instanceId: context.network.self.instanceId,
      coveredThrough: Math.max(existing?.coveredThrough ?? 0, coveredThrough),
      lastPublishedAt: now(),
      revision: (existing?.revision ?? 0) + 1,
      retired: false,
      handedOffTo: null,
      handedOffFrom: existing?.handedOffFrom ?? null,
      priceVersion: defaultPriceVersion,
      exchangeRateVersion: defaultExchangeRateVersion,
    };
    store.upsertManifest(manifest);
    await sync.publishManifest(manifest);
    return manifest;
  };

  async function beginCall(input: BeginCallInput): Promise<LocalCallRecord> {
    if (!store) throw new Error('Light client cannot record local provider calls');
    const existingManifest = store.getManifest(activeLedgerId);
    if (existingManifest?.retired) {
      throw new Error(`Ledger ${activeLedgerId} is retired and cannot accept new calls`);
    }
    const dims = normalizeDimensions({
      provider: input.provider,
      model: input.model,
      projectId: input.projectId,
      agent: input.agent,
      purpose: input.purpose,
      currency: input.currency,
      priceVersion: input.priceVersion ?? defaultPriceVersion,
    });
    const observedAt = input.observedAt ?? now();
    const { intervalStartUtc, intervalEndUtc } = computeUtcInterval(observedAt, defaultTz);
    // 严格白名单构造，绝不持久化 prompt / 回复正文 / 密钥
    return store.insertPendingCall({
      ledgerId: activeLedgerId,
      requestId: String(input.requestId),
      attemptId: String(input.attemptId),
      projectId: dims.projectId,
      sid: String(input.sid ?? ''),
      turnId: String(input.turnId ?? ''),
      provider: dims.provider,
      model: dims.model,
      agent: dims.agent,
      purpose: dims.purpose,
      executorDeviceId: String(input.executorDeviceId ?? context.network.self.deviceId),
      exitDeviceId: String(input.exitDeviceId ?? context.network.self.deviceId),
      observedAt,
      intervalStartUtc,
      intervalEndUtc,
      status: 'pending',
      currency: dims.currency,
      priceVersion: dims.priceVersion,
    });
  }

  async function settleCall(
    input: SettleCallInput,
  ): Promise<{ record: LocalCallRecord; deduplicated: boolean; bucket: UsageBucketRecord | null }> {
    if (!store || !sync) throw new Error('Light client cannot settle local provider calls');
    const existing = store.getCall(activeLedgerId, input.requestId, input.attemptId);
    if (!existing) {
      throw new Error(`Call not registered before settle: ${input.requestId}/${input.attemptId}`);
    }

    const providerRequestId = input.providerRequestId?.trim() || null;
    let deduplicatedOf: string | null = null;
    if (providerRequestId && (input.status === 'settled' || input.status === 'unresolved')) {
      const prior = store.findCallByProviderRequestId(activeLedgerId, providerRequestId);
      if (prior && (prior.requestId !== input.requestId || prior.attemptId !== input.attemptId)) {
        deduplicatedOf = `${prior.requestId}:${prior.attemptId}`;
      }
    }

    const isBillable = input.status === 'settled' && !deduplicatedOf;
    const tokens = isBillable
      ? normalizeTokenParts(input.tokens, {
          accounting: input.tokenAccounting,
          reasoningIncludedInOutput: input.reasoningIncludedInOutput,
          cacheReadIncludedInInput: input.cacheReadIncludedInInput,
        })
      : { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
    const costMicros = isBillable ? normalizeCostMicros({ costMicros: input.costMicros, costUsd: input.costUsd }) : 0;
    const currency = (input.currency?.trim().toUpperCase() || existing.currency) || 'USD';
    const priceVersion = (input.priceVersion?.trim() || existing.priceVersion) || defaultPriceVersion;
    const settledAt = input.settledAt ?? now();

    const { record, intervalStartUtc, intervalEndUtc, changed } = store.updateSettledCall({
      ledgerId: activeLedgerId,
      requestId: input.requestId,
      attemptId: input.attemptId,
      providerRequestId,
      status: input.status,
      ...(input.exitDeviceId?.trim() ? { exitDeviceId: input.exitDeviceId.trim() } : {}),
      deduplicatedOf,
      currency,
      priceVersion,
      costMicros,
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      reasoningTokens: tokens.reasoning,
      cacheReadTokens: tokens.cacheRead,
      cacheWriteTokens: tokens.cacheWrite,
      settledAt,
      errorCode: input.errorCode ?? null,
    });

    const manifest = await ensureOwnedManifest(Math.max(record.observedAt, settledAt));

    let bucket: UsageBucketRecord | null = null;
    if (changed) {
      bucket = store.recomputeOwnedBucket(
        {
          ledgerId: activeLedgerId,
          intervalStartUtc,
          intervalEndUtc,
          projectId: record.projectId,
          provider: record.provider,
          model: record.model,
          agent: record.agent,
          purpose: record.purpose,
          currency: record.currency,
          priceVersion: record.priceVersion,
        },
        manifest.coveredThrough,
        now(),
      );
      await sync.publishBucket(bucket);

      // 若 settled 且携带 sid + turnId，自动为独立回合表登记（幂等去重）
      if (record.status === 'settled' && !deduplicatedOf && record.sid && record.turnId) {
        const turn: TurnRecord = {
          sid: record.sid,
          turnId: record.turnId,
          ledgerId: activeLedgerId,
          writerEpoch: 1,
          projectId: record.projectId,
          provider: record.provider,
          model: record.model,
          agent: record.agent,
          purpose: record.purpose,
          observedAt: record.observedAt,
          intervalStartUtc,
          intervalEndUtc,
          revision: 1,
        };
        const { changed: turnChanged } = store.upsertTurn(turn);
        if (turnChanged) {
          await sync.publishTurn(turn);
        }
      }
    }

    return { record, deduplicated: Boolean(deduplicatedOf), bucket };
  }

  async function recordTurn(input: TurnRecordInput): Promise<TurnRecord> {
    if (!store || !sync) throw new Error('Light client cannot record turns');
    const dims = normalizeDimensions({
      provider: input.provider,
      model: input.model,
      projectId: input.projectId,
      agent: input.agent,
      purpose: input.purpose,
    });
    const observedAt = input.observedAt ?? now();
    const { intervalStartUtc, intervalEndUtc } = computeUtcInterval(observedAt, defaultTz);
    const turn: TurnRecord = {
      sid: input.sid,
      turnId: input.turnId,
      ledgerId: activeLedgerId,
      writerEpoch: input.writerEpoch ?? 1,
      projectId: dims.projectId,
      provider: dims.provider,
      model: dims.model,
      agent: dims.agent,
      purpose: dims.purpose,
      observedAt,
      intervalStartUtc,
      intervalEndUtc,
      revision: 1,
    };
    const { record, changed } = store.upsertTurn(turn);
    if (changed) {
      await sync.publishTurn(record);
    }
    return record;
  }

  const isAuthorizedPrincipal = async (principal: Identity, pathname: string): Promise<boolean> => {
    const self = context.network.self;
    if (
      principal.accountId !== self.accountId ||
      principal.networkId !== self.networkId ||
      principal.appId !== self.appId
    ) {
      return false;
    }
    if (options.authorizeCaller) {
      return Boolean(await options.authorizeCaller(principal, pathname));
    }
    return true;
  };

  async function requestRemoteUsage<T>(pathname: string, params?: URLSearchParams): Promise<{ data: T; servedBy: string } | null> {
    const self = context.network.self;
    const wallNow = Date.now();
    const eligible = context.network
      .list('usage')
      .filter((offer) => offer.instanceId !== self.instanceId && offer.expiresAt > wallNow);
    if (!eligible.length) return null;
    const qs = params && [...params.keys()].length ? `?${params.toString()}` : '';
    const req = new Request(`http://swarm${pathname}${qs}`, { method: 'GET' });
    const res = await context.network.request(eligible, req);
    if (!res.ok) return null;
    const data = (await res.json()) as T;
    return { data, servedBy: res.headers.get('x-yuri-usage-served-by') ?? eligible[0]!.instanceId };
  }

  async function listCalls(query?: ListCallsQuery): Promise<LocalCallRecord[]> {
    if (mode === 'light') {
      const params = new URLSearchParams();
      if (query?.sid) params.set('sid', query.sid);
      if (query?.projectId) params.set('projectId', query.projectId);
      if (query?.status) params.set('status', query.status);
      if (query?.limit !== undefined) params.set('limit', String(query.limit));
      if (query?.offset !== undefined) params.set('offset', String(query.offset));
      const remote = await requestRemoteUsage<{ calls: LocalCallRecord[] }>('/usage/calls', params);
      return remote?.data.calls ?? [];
    }
    return store?.listCalls(query) ?? [];
  }

  function buildCheckpoint(query: SummaryQuery = {}): CoverageCheckpoint {
    const tz = query.tzOffsetMinutes ?? defaultTz;
    const manifests = store ? store.listManifests() : [];
    const buckets = store ? store.listBuckets({ startTs: query.startTs, endTs: query.endTs }) : [];

    const ledgerMap = new Map<string, number>();
    for (const m of manifests) {
      ledgerMap.set(m.ledgerId, m.coveredThrough);
    }
    for (const b of buckets) {
      const prev = ledgerMap.get(b.ledgerId) ?? 0;
      if (b.coveredThrough > prev) ledgerMap.set(b.ledgerId, b.coveredThrough);
    }

    const expectedLedgers = new Set<string>(query.ledgerSet ?? [...ledgerMap.keys(), ...(options.knownLedgers?.() ?? [])]);
    const ledgerSet = [...expectedLedgers].filter((id) => ledgerMap.has(id)).sort();
    const missingLedgers = [...expectedLedgers].filter((id) => !ledgerMap.has(id)).sort();

    const coveredThroughByLedger: Record<string, number> = {};
    const staleLedgers: Array<{ ledgerId: string; coveredThrough: number; expectedThrough: number }> = [];
    for (const id of ledgerSet) {
      const actual = ledgerMap.get(id) ?? 0;
      const capped = query.coveredThroughByLedger?.[id];
      const effective = capped !== undefined ? Math.min(actual, capped) : actual;
      coveredThroughByLedger[id] = effective;
      if (query.endTs !== undefined && effective < query.endTs && !manifests.find((m) => m.ledgerId === id)?.retired) {
        staleLedgers.push({ ledgerId: id, coveredThrough: effective, expectedThrough: query.endTs });
      }
    }

    const byLedger: Record<string, number> = {};
    let unresolvedCalls = 0;
    const allowedLedgers = new Set(ledgerSet);
    for (const b of buckets) {
      if (!allowedLedgers.has(b.ledgerId)) continue;
      if (b.unresolved > 0) {
        byLedger[b.ledgerId] = (byLedger[b.ledgerId] ?? 0) + b.unresolved;
        unresolvedCalls += b.unresolved;
      }
    }

    return {
      ledgerSet,
      coveredThroughByLedger,
      missingLedgers,
      staleLedgers,
      complete: missingLedgers.length === 0 && staleLedgers.length === 0,
      accountTimezone: formatTimezoneLabel(tz, query.accountTimezone ?? defaultTzLabel),
      tzOffsetMinutes: tz,
      priceVersion: query.priceVersion ?? defaultPriceVersion,
      exchangeRateVersion: query.exchangeRateVersion ?? defaultExchangeRateVersion,
      unresolved: { calls: unresolvedCalls, byLedger },
      pendingReconciliation: store ? store.countPendingReconciliation() : 0,
      vector: sync ? sync.vector() : {},
    };
  }

  async function getSummary(query: SummaryQuery = {}): Promise<UsageSummaryResult> {
    if (mode === 'light') {
      const params = new URLSearchParams();
      if (query.startTs !== undefined) params.set('startTs', String(query.startTs));
      if (query.endTs !== undefined) params.set('endTs', String(query.endTs));
      if (query.provider) params.set('provider', query.provider);
      if (query.model) params.set('model', query.model);
      if (query.projectId) params.set('projectId', query.projectId);
      if (query.purpose) params.set('purpose', query.purpose);
      if (query.tzOffsetMinutes !== undefined) params.set('tzOffsetMinutes', String(query.tzOffsetMinutes));
      if (query.ledgerSet?.length) params.set('ledgerSet', query.ledgerSet.join(','));
      const remote = await requestRemoteUsage<UsageSummaryResult>('/usage/summary', params);
      if (remote) return remote.data;
    }
    sync?.syncAll();
    const checkpoint = buildCheckpoint(query);
    const allowedLedgers = new Set(checkpoint.ledgerSet);
    const buckets = store ? store.listBuckets({ startTs: query.startTs, endTs: query.endTs }) : [];
    const turns = store ? store.listTurns({ startTs: query.startTs, endTs: query.endTs }) : [];

    let costMicros = 0;
    let costUsdExact = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let calls = 0;
    let errors = 0;
    let unresolved = 0;

    for (const b of buckets) {
      if (!allowedLedgers.has(b.ledgerId)) continue;
      if (query.provider && b.provider !== query.provider) continue;
      if (query.model && b.model !== query.model) continue;
      if (query.projectId && b.projectId !== query.projectId) continue;
      if (query.purpose && b.purpose !== query.purpose) continue;
      const cap = checkpoint.coveredThroughByLedger[b.ledgerId];
      if (query.coveredThroughByLedger && cap !== undefined && b.intervalStartUtc > cap) continue;

      costMicros += b.costMicros;
      costUsdExact += microsToUsd(b.costMicros, b.currency, exchangeRates);
      inputTokens += b.inputTokens;
      outputTokens += b.outputTokens;
      reasoningTokens += b.reasoningTokens;
      cacheReadTokens += b.cacheReadTokens;
      cacheWriteTokens += b.cacheWriteTokens;
      calls += b.calls;
      errors += b.errors;
      unresolved += b.unresolved;
    }

    const distinctTurns = new Set<string>();
    const distinctSessions = new Set<string>();
    for (const t of turns) {
      if (!allowedLedgers.has(t.ledgerId)) continue;
      if (query.provider && t.provider !== query.provider) continue;
      if (query.model && t.model !== query.model) continue;
      if (query.projectId && t.projectId !== query.projectId) continue;
      if (query.purpose && t.purpose !== query.purpose) continue;
      distinctTurns.add(`${t.sid}\u0000${t.turnId}`);
      if (t.sid) distinctSessions.add(t.sid);
    }

    const totalTokens = inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens;
    return {
      totals: {
        costMicros,
        costUsd: round4(costUsdExact),
        totalTokens,
        inputTokens,
        outputTokens,
        reasoningTokens,
        cacheReadTokens,
        cacheWriteTokens,
        cacheHitRate: inputTokens + cacheReadTokens > 0 ? round4(cacheReadTokens / (inputTokens + cacheReadTokens)) : 0,
        calls,
        turns: distinctTurns.size,
        sessions: distinctSessions.size,
        errors,
        unresolved,
      },
      checkpoint,
    };
  }

  async function getCheckpoint(query: SummaryQuery = {}): Promise<CoverageCheckpoint> {
    if (mode === 'light') {
      const params = new URLSearchParams();
      if (query.startTs !== undefined) params.set('startTs', String(query.startTs));
      if (query.endTs !== undefined) params.set('endTs', String(query.endTs));
      if (query.tzOffsetMinutes !== undefined) params.set('tzOffsetMinutes', String(query.tzOffsetMinutes));
      if (query.ledgerSet?.length) params.set('ledgerSet', query.ledgerSet.join(','));
      const remote = await requestRemoteUsage<CoverageCheckpoint>('/usage/checkpoint', params);
      if (remote) return remote.data;
    }
    sync?.syncAll();
    return buildCheckpoint(query);
  }

  async function getAnalytics(
    input: AnalyticsOptions & { ledgerSet?: readonly string[]; coveredThroughByLedger?: Readonly<Record<string, number>> } = {},
  ): Promise<SwarmUsageAnalyticsResponse> {
    if (mode === 'light') {
      const params = new URLSearchParams();
      if (input.range) params.set('range', input.range);
      if (input.groupBy) params.set('groupBy', input.groupBy);
      if (input.provider) params.set('provider', input.provider);
      if (input.model) params.set('model', input.model);
      if (input.project) params.set('project', input.project);
      if (input.tzOffsetMinutes !== undefined) params.set('tzOffsetMinutes', String(input.tzOffsetMinutes));
      if (input.ledgerSet?.length) params.set('ledgerSet', input.ledgerSet.join(','));
      const remote = await requestRemoteUsage<SwarmUsageAnalyticsResponse>('/usage/analytics', params);
      if (remote) {
        return {
          ...remote.data,
          meta: {
            ...remote.data.meta,
            swarm: {
              ...remote.data.meta.swarm,
              mode: 'light',
              remoteServedBy: remote.servedBy,
            },
          },
        };
      }
    }
    sync?.syncAll();
    const checkpoint = buildCheckpoint({
      ledgerSet: input.ledgerSet,
      coveredThroughByLedger: input.coveredThroughByLedger,
      tzOffsetMinutes: input.tzOffsetMinutes,
    });
    const manifests = store ? store.listManifests() : [];
    const lastSyncedAt = manifests.reduce((acc, m) => Math.max(acc, m.lastPublishedAt), 0) || null;
    return buildSwarmUsageAnalytics({
      options: input,
      buckets: store ? store.listBuckets() : [],
      turns: store ? store.listTurns() : [],
      checkpoint,
      exchangeRates,
      now: now(),
      mode,
      ledgerId: activeLedgerId,
      defaultTzOffsetMinutes: defaultTz,
      resolveProjectLabel: options.resolveProjectLabel,
      lastSyncedAt,
    });
  }

  async function exportHandoff(): Promise<HandoffBundle> {
    if (!store || !sync) throw new Error('Light client cannot export ledger handoff');
    sync.syncAll();
    const existing = store.getManifest(activeLedgerId);
    const ownedBuckets = store.listBuckets({ ledgerId: activeLedgerId });
    const bucketRevisions: Record<string, number> = {};
    for (const b of ownedBuckets) {
      bucketRevisions[b.bucketKey] = b.revision;
    }
    const dedupe = store.listDedupeKeys(activeLedgerId);
    const retiredRevision = (existing?.revision ?? 0) + 1;
    const retiredManifest: LedgerManifest = {
      ledgerId: activeLedgerId,
      deviceId: context.network.self.deviceId,
      instanceId: context.network.self.instanceId,
      coveredThrough: existing?.coveredThrough ?? 0,
      lastPublishedAt: now(),
      revision: retiredRevision,
      retired: true,
      handedOffTo: null,
      handedOffFrom: existing?.handedOffFrom ?? null,
      priceVersion: defaultPriceVersion,
      exchangeRateVersion: defaultExchangeRateVersion,
    };
    store.upsertManifest(retiredManifest);
    await sync.publishManifest(retiredManifest);

    return {
      version: 1,
      ledgerId: activeLedgerId,
      fromDeviceId: context.network.self.deviceId,
      fromInstanceId: context.network.self.instanceId,
      coveredThrough: retiredManifest.coveredThrough,
      dedupeRequestKeys: dedupe.requestKeys,
      dedupeProviderRequestIds: dedupe.providerRequestIds,
      bucketRevisions,
      manifestRevision: retiredRevision,
      exportedAt: now(),
    };
  }

  async function acceptHandoff(bundle: HandoffBundle): Promise<LedgerManifest> {
    if (!store || !sync) throw new Error('Light client cannot accept ledger handoff');
    if (bundle.version !== 1 || !bundle.ledgerId) {
      throw new Error('Invalid handoff bundle');
    }
    sync.syncAll();
    activeLedgerId = bundle.ledgerId;
    store.setMeta('active_ledger_id', activeLedgerId);
    store.seedDedupeTombstones(activeLedgerId, bundle.dedupeRequestKeys, bundle.dedupeProviderRequestIds, now());

    // 将已有历史桶固化为基线（绝不重发旧桶；若同桶再有新消费则在其基线上累加并递增 revision）
    const existingBuckets = store.listBuckets({ ledgerId: activeLedgerId });
    for (const bucket of existingBuckets) {
      const targetRev = Math.max(bucket.revision, bundle.bucketRevisions[bucket.bucketKey] ?? 0);
      store.saveBucketBaseline({ ...bucket, revision: targetRev });
    }

    const existingManifest = store.getManifest(activeLedgerId);
    const nextManifest: LedgerManifest = {
      ledgerId: activeLedgerId,
      deviceId: context.network.self.deviceId,
      instanceId: context.network.self.instanceId,
      coveredThrough: Math.max(existingManifest?.coveredThrough ?? 0, bundle.coveredThrough),
      lastPublishedAt: now(),
      revision: Math.max(existingManifest?.revision ?? 0, bundle.manifestRevision) + 1,
      retired: false,
      handedOffTo: null,
      handedOffFrom: bundle.fromInstanceId,
      priceVersion: defaultPriceVersion,
      exchangeRateVersion: defaultExchangeRateVersion,
    };
    store.upsertManifest(nextManifest);
    await sync.publishManifest(nextManifest);
    return nextManifest;
  }

  const migrationRuntime = (): MigrationRuntime => {
    if (!store || !sync) throw new Error('Light client cannot run legacy migration or reconciliation');
    return {
      store,
      sync,
      getLedgerId: () => activeLedgerId,
      deviceId: context.network.self.deviceId,
      tzOffsetMinutes: defaultTz,
      defaultPriceVersion,
      now,
      resolveLegacySources: options.resolveLegacySources,
      ensureOwnedManifest,
    };
  };

  const migrateLegacyOpenCode = (opts?: LegacyImportOptions) => importLegacyOpenCode(migrationRuntime(), opts);
  const migrateLegacyRecords = (sourceId: string, records: readonly LegacyRecordInput[], opts?: { cutoverTs?: number }) =>
    importLegacyRecords(migrationRuntime(), sourceId, records, opts);
  const resolveReconciliation = (id: string, decision: 'accept' | 'discard') =>
    resolveReconciliationItem(migrationRuntime(), id, decision);

  const parseQueryNumber = (raw: string | null): number | undefined => {
    if (raw === null || !raw.trim()) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };

  const parseSummaryQuery = (url: URL): SummaryQuery => ({
    startTs: parseQueryNumber(url.searchParams.get('startTs')),
    endTs: parseQueryNumber(url.searchParams.get('endTs')),
    provider: url.searchParams.get('provider') || undefined,
    model: url.searchParams.get('model') || undefined,
    projectId: url.searchParams.get('projectId') || url.searchParams.get('project') || undefined,
    purpose: url.searchParams.get('purpose') || undefined,
    tzOffsetMinutes: parseQueryNumber(url.searchParams.get('tzOffsetMinutes')),
    ledgerSet: url.searchParams.get('ledgerSet')?.split(',').map((s) => s.trim()).filter(Boolean) || undefined,
  });

  const parseAnalyticsQuery = (url: URL): AnalyticsOptions & { ledgerSet?: readonly string[] } => ({
    range: url.searchParams.get('range') || undefined,
    groupBy: url.searchParams.get('groupBy') || undefined,
    provider: url.searchParams.get('provider') || undefined,
    model: url.searchParams.get('model') || undefined,
    project: url.searchParams.get('project') || undefined,
    refresh: ['1', 'true'].includes(url.searchParams.get('refresh') ?? ''),
    tzOffsetMinutes: parseQueryNumber(url.searchParams.get('tzOffsetMinutes')),
    ledgerSet: url.searchParams.get('ledgerSet')?.split(',').map((s) => s.trim()).filter(Boolean) || undefined,
  });

  const readJson = async (request: Request): Promise<Record<string, unknown>> => {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Request body must be a JSON object');
    }
    return parsed as Record<string, unknown>;
  };

  const stripPrefix = (pathname: string): string => {
    const prefixes = ['/api/yuri/swarm/usage', '/usage'];
    for (const prefix of prefixes) {
      if (pathname === prefix) return '/';
      if (pathname.startsWith(`${prefix}/`)) return pathname.slice(prefix.length);
    }
    return pathname;
  };

  const handleReadRoute = async (subpath: string, url: URL): Promise<Response | null> => {
    const headers = { 'Cache-Control': 'no-store', 'X-Yuri-Usage-Served-By': context.network.self.instanceId };
    if (subpath === '/analytics') {
      return Response.json(await getAnalytics(parseAnalyticsQuery(url)), { status: 200, headers });
    }
    if (subpath === '/summary') {
      return Response.json(await getSummary(parseSummaryQuery(url)), { status: 200, headers });
    }
    if (subpath === '/checkpoint') {
      return Response.json(await getCheckpoint(parseSummaryQuery(url)), { status: 200, headers });
    }
    if (subpath === '/calls') {
      const calls = await listCalls({
        sid: url.searchParams.get('sid') || undefined,
        projectId: url.searchParams.get('projectId') || undefined,
        status: (url.searchParams.get('status') as ListCallsQuery['status']) || undefined,
        limit: parseQueryNumber(url.searchParams.get('limit')),
        offset: parseQueryNumber(url.searchParams.get('offset')),
      });
      return Response.json({ calls }, { status: 200, headers });
    }
    return null;
  };

  /** 跨机只读服务 handler（发布到 Network 'usage' 服务）：强制校验调用者身份且禁止任何跨机写账本 */
  const remoteHandler: Handler = async (request: Request, caller: Caller) => {
    const url = new URL(request.url);
    if (!(await isAuthorizedPrincipal(caller.principal, url.pathname))) {
      return Response.json({ error: 'forbidden' }, { status: 403 });
    }
    if (request.method !== 'GET') {
      return Response.json({ error: 'method_not_allowed' }, { status: 405 });
    }
    const subpath = stripPrefix(url.pathname);
    const response = await handleReadRoute(subpath, url);
    return response ?? Response.json({ error: 'not_found' }, { status: 404 });
  };

  const unpublish =
    mode === 'full'
      ? context.network.publish(
          'usage',
          {
            version: 1,
            ledgerId: activeLedgerId,
            mode: 'full',
            capabilities: ['analytics', 'summary', 'checkpoint', 'calls'],
          },
          remoteHandler,
        )
      : null;

  /** 本地 UI / 控制面 handler：挂载在 /api/yuri/swarm/usage/... */
  const handle: Handler = async (request: Request, caller: Caller) => {
    const url = new URL(request.url);
    if (!(await isAuthorizedPrincipal(caller.principal, url.pathname))) {
      return Response.json({ error: 'forbidden' }, { status: 403 });
    }
    const subpath = stripPrefix(url.pathname);
    try {
      if (request.method === 'GET') {
        const readRes = await handleReadRoute(subpath, url);
        if (readRes) return readRes;
        if (subpath === '/reconciliation') {
          return Response.json({ items: store?.listReconciliation() ?? [] }, { status: 200 });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      }
      if (request.method === 'POST') {
        if (subpath === '/calls/begin') {
          const body = (await readJson(request)) as unknown as BeginCallInput;
          return Response.json(await beginCall(body), { status: 200 });
        }
        if (subpath === '/calls/settle') {
          const body = (await readJson(request)) as unknown as SettleCallInput;
          return Response.json(await settleCall(body), { status: 200 });
        }
        if (subpath === '/turns') {
          const body = (await readJson(request)) as unknown as TurnRecordInput;
          return Response.json(await recordTurn(body), { status: 200 });
        }
        if (subpath === '/handoff/export') {
          return Response.json(await exportHandoff(), { status: 200 });
        }
        if (subpath === '/handoff/accept') {
          const body = (await readJson(request)) as unknown as HandoffBundle;
          return Response.json(await acceptHandoff(body), { status: 200 });
        }
        if (subpath === '/migrate/opencode') {
          const body = (await readJson(request)) as unknown as LegacyImportOptions;
          return Response.json(await migrateLegacyOpenCode(body), { status: 200 });
        }
        if (subpath === '/migrate/records') {
          const body = (await readJson(request)) as { sourceId?: string; records?: LegacyRecordInput[]; cutoverTs?: number };
          if (!body.sourceId || !Array.isArray(body.records)) {
            return Response.json({ error: 'validation_error', message: 'sourceId and records are required' }, { status: 400 });
          }
          return Response.json(await migrateLegacyRecords(body.sourceId, body.records, { cutoverTs: body.cutoverTs }), { status: 200 });
        }
        if (subpath.startsWith('/reconciliation/')) {
          const id = decodeURIComponent(subpath.slice('/reconciliation/'.length));
          const body = (await readJson(request)) as { decision?: 'accept' | 'discard' };
          if (body.decision !== 'accept' && body.decision !== 'discard') {
            return Response.json({ error: 'validation_error', message: 'decision must be accept or discard' }, { status: 400 });
          }
          return Response.json(await resolveReconciliation(id, body.decision), { status: 200 });
        }
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return Response.json({ error: 'bad_request', message }, { status: 400 });
    }
  };

  return {
    get ledgerId() {
      return activeLedgerId;
    },
    mode,
    beginCall,
    settleCall,
    recordTurn,
    listCalls,
    getSummary,
    getCheckpoint,
    getAnalytics,
    isManagedMessage: (msg) => store?.hasManagedReceipt(msg) ?? false,
    isLegacyMigrationComplete: (dbPaths?: readonly string[]) => {
      if (mode === 'light' || !store) return true;
      const targets = dbPaths ?? options.resolveLegacySources?.() ?? [];
      if (!targets.length) return true;
      return targets.every((p) => store.isLegacySourceMigrated(canonicalLegacyPath(p)));
    },
    syncFromReplica: () => sync?.syncAll() ?? 0,
    exportHandoff,
    acceptHandoff,
    migrateLegacyOpenCode,
    migrateLegacyRecords,
    listReconciliation: () => store?.listReconciliation() ?? [],
    resolveReconciliation,
    handle,
    close() {
      unpublish?.();
      sync?.close();
      store?.close();
    },
  };
}

export class SwarmUsage extends EffectContext.Service<SwarmUsage, SwarmUsageFeature>()('@yuriai/gateway/SwarmUsage') {}

export const makeSwarmUsageLayer = (context: Context, options?: UsageOptions) =>
  Layer.effect(
    SwarmUsage,
    Effect.acquireRelease(
      Effect.tryPromise({
        try: () => createUsage(context, options),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }),
      (service) => Effect.promise(async () => service.close()),
    ),
  );
