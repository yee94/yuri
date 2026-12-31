import { clamp } from 'radashi';
import path from 'node:path';
import { providerLabel, type AnalyticsOptions } from '../../ops/usage-analytics.ts';
import {
  DAY_MS,
  HOUR_MS,
  localDayKey,
  localDayStartUtc,
  microsToUsd,
  round4,
} from './normalize.ts';
import type {
  CoverageCheckpoint,
  SwarmUsageAnalyticsResponse,
  TurnRecord,
  UsageBucketRecord,
} from './types.ts';

const HEATMAP_DAYS = 371;

const defaultProjectLabel = (dir: string) => path.basename(dir.replace(/[\\/]+$/, '')) || 'Unknown Workspace';

export interface AggregateAnalyticsInput {
  options: AnalyticsOptions & {
    ledgerSet?: readonly string[];
    coveredThroughByLedger?: Readonly<Record<string, number>>;
  };
  buckets: readonly UsageBucketRecord[];
  turns: readonly TurnRecord[];
  checkpoint: CoverageCheckpoint;
  exchangeRates: Readonly<Record<string, number>>;
  now: number;
  mode: 'full' | 'light';
  ledgerId: string;
  defaultTzOffsetMinutes: number;
  resolveProjectLabel?: (projectId: string) => string | undefined;
  lastSyncedAt: number | null;
}

interface Filter {
  startTs?: number;
  endTs?: number;
  provider?: string;
  model?: string;
  project?: string;
}

export function buildSwarmUsageAnalytics(args: AggregateAnalyticsInput): SwarmUsageAnalyticsResponse {
  const { options, exchangeRates, now: current, checkpoint } = args;
  const range = ['today', '24h', '7d', '30d', '90d', 'all'].includes(options.range ?? '') ? options.range! : '7d';
  const groupBy = ['total', 'provider', 'model', 'project'].includes(options.groupBy ?? '') ? options.groupBy! : 'provider';
  const tz = Number.isFinite(options.tzOffsetMinutes)
    ? clamp(Math.round(options.tzOffsetMinutes!), -840, 840)
    : args.defaultTzOffsetMinutes;

  const allowedLedgers = new Set(checkpoint.ledgerSet);
  const projectLabel = (id: string) => args.resolveProjectLabel?.(id) ?? defaultProjectLabel(id);

  // 按切点过滤有效桶与回合，确保同切点跨端结果完全一致
  const validBuckets = args.buckets.filter((b) => {
    if (!allowedLedgers.has(b.ledgerId)) return false;
    if (options.coveredThroughByLedger) {
      const cap = checkpoint.coveredThroughByLedger[b.ledgerId];
      if (cap !== undefined && b.intervalStartUtc > cap) return false;
    }
    return true;
  });
  const validTurns = args.turns.filter((t) => {
    if (!allowedLedgers.has(t.ledgerId)) return false;
    if (options.coveredThroughByLedger) {
      const cap = checkpoint.coveredThroughByLedger[t.ledgerId];
      if (cap !== undefined && t.intervalStartUtc > cap) return false;
    }
    return true;
  });

  // 按本地整小时计算当前窗口终点（兼容非整点时区）
  const localHourStart = (ts: number) => {
    const shifted = ts - tz * 60_000;
    return Math.floor(shifted / HOUR_MS) * HOUR_MS + tz * 60_000;
  };
  const endTs = localHourStart(current) + HOUR_MS;
  const days = ({ '7d': 7, '30d': 30, '90d': 90 } as Record<string, number>)[range];

  let startTs: number;
  let duration: number | null = null;
  let granularity: 'hour' | 'day' | 'week' = 'day';
  if (range === '24h') {
    duration = DAY_MS;
    startTs = endTs - DAY_MS;
    granularity = 'hour';
  } else if (range === 'today') {
    duration = DAY_MS;
    startTs = localDayStartUtc(current, tz);
    granularity = 'hour';
  } else if (days) {
    duration = days * DAY_MS;
    startTs = localDayStartUtc(current, tz) - (days - 1) * DAY_MS;
  } else {
    let minTs = Infinity;
    for (const b of validBuckets) {
      if (b.intervalStartUtc < minTs) minTs = b.intervalStartUtc;
    }
    startTs = Number.isFinite(minTs) ? localDayStartUtc(minTs, tz) : localDayStartUtc(current, tz) - 29 * DAY_MS;
    granularity = endTs - startTs > 95 * DAY_MS ? 'week' : 'day';
  }

  const matchesBucket = (b: UsageBucketRecord, f: Filter) => {
    if (f.startTs !== undefined && b.intervalStartUtc < f.startTs) return false;
    if (f.endTs !== undefined && b.intervalStartUtc >= f.endTs) return false;
    if (f.provider && b.provider !== f.provider) return false;
    if (f.model && b.model !== f.model) return false;
    if (f.project && b.projectId !== f.project) return false;
    return true;
  };

  const matchesTurn = (t: TurnRecord, f: Filter) => {
    if (f.startTs !== undefined && t.intervalStartUtc < f.startTs) return false;
    if (f.endTs !== undefined && t.intervalStartUtc >= f.endTs) return false;
    if (f.provider && t.provider !== f.provider) return false;
    if (f.model && t.model !== f.model) return false;
    if (f.project && t.projectId !== f.project) return false;
    return true;
  };

  const computeSummary = (f: Filter) => {
    let costExact = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let calls = 0;
    let errors = 0;
    for (const b of validBuckets) {
      if (!matchesBucket(b, f)) continue;
      costExact += microsToUsd(b.costMicros, b.currency, exchangeRates);
      inputTokens += b.inputTokens;
      outputTokens += b.outputTokens;
      reasoningTokens += b.reasoningTokens;
      cacheReadTokens += b.cacheReadTokens;
      cacheWriteTokens += b.cacheWriteTokens;
      calls += b.calls;
      errors += b.errors;
    }
    const turnSet = new Set<string>();
    const sessionSet = new Set<string>();
    for (const t of validTurns) {
      if (!matchesTurn(t, f)) continue;
      turnSet.add(`${t.sid}\u0000${t.turnId}`);
      if (t.sid) sessionSet.add(t.sid);
    }
    // 独立调用未关联回合时回退到 calls；有回合记录的桶仍以精确回合去重为准
    const turns = turnSet.size || calls;
    const sessions = sessionSet.size;
    const totalTokens = inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens;
    const costUsd = round4(costExact);
    return {
      costUsd,
      totalTokens,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheHitRate: inputTokens + cacheReadTokens > 0 ? round4(cacheReadTokens / (inputTokens + cacheReadTokens)) : 0,
      sessions,
      turns,
      errors,
      avgTokensPerTurn: turns ? Math.round(totalTokens / turns) : 0,
      avgCostPerSession: sessions ? round4(costUsd / sessions) : 0,
    };
  };

  const dimensions = { provider: options.provider, model: options.model, project: options.project };
  const filter: Filter = { ...dimensions, startTs, endTs };
  const totals = computeSummary(filter);

  let previousPeriod: SwarmUsageAnalyticsResponse['previousPeriod'] = null;
  if (duration !== null) {
    const prev = computeSummary({ ...dimensions, startTs: startTs - duration, endTs: startTs });
    const delta = (a: number, b: number) => (b > 0 ? Number((((a - b) / b) * 100).toFixed(1)) : a > 0 ? null : 0);
    previousPeriod = {
      costUsd: prev.costUsd,
      totalTokens: prev.totalTokens,
      sessions: prev.sessions,
      turns: prev.turns,
      costDeltaPct: delta(totals.costUsd, prev.costUsd),
      tokensDeltaPct: delta(totals.totalTokens, prev.totalTokens),
      sessionsDeltaPct: delta(totals.sessions, prev.sessions),
      turnsDeltaPct: delta(totals.turns, prev.turns),
    };
  }

  // 构建图表分桶（支持 hour/day/week + 非整点时区 + 严格 session/turn 去重）
  const keyOf = (ts: number) => {
    if (granularity === 'hour') return localHourStart(ts);
    const day = localDayStartUtc(ts, tz);
    if (granularity !== 'week') return day;
    return day - ((new Date(day - tz * 60_000).getUTCDay() + 6) % 7) * DAY_MS;
  };
  const labelOf = (ts: number) => {
    const d = new Date(ts - tz * 60_000);
    return granularity === 'hour' ? `${String(d.getUTCHours()).padStart(2, '0')}:00` : `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
  };
  const groupOf = (item: { provider: string; model: string; projectId: string }) =>
    groupBy === 'total'
      ? 'total'
      : groupBy === 'model'
        ? item.model
        : groupBy === 'project'
          ? item.projectId || '__unknown__'
          : item.provider;

  type PartAcc = { costExact: number; tokens: number; calls: number; turns: Set<string>; sessions: Set<string> };
  type BucketAcc = {
    sums: [number, number, number, number, number];
    costExact: number;
    calls: number;
    turns: Set<string>;
    sessions: Set<string>;
    parts: Map<string, PartAcc>;
  };

  const bucketMap = new Map<number, BucketAcc>();
  const ensureBucket = (ts: number): BucketAcc => {
    let b = bucketMap.get(ts);
    if (!b) {
      b = { sums: [0, 0, 0, 0, 0], costExact: 0, calls: 0, turns: new Set(), sessions: new Set(), parts: new Map() };
      bucketMap.set(ts, b);
    }
    return b;
  };
  const step = granularity === 'hour' ? HOUR_MS : granularity === 'week' ? 7 * DAY_MS : DAY_MS;
  for (let ts = keyOf(startTs); ts <= keyOf(Math.max(startTs, endTs - 1)); ts += step) {
    ensureBucket(ts);
  }

  const seriesTotals = new Map<string, number>();
  const agents = new Map<string, { label: string; totalTokens: number; costUsd: number }>();
  for (const b of validBuckets) {
    if (!matchesBucket(b, filter)) continue;
    const acc = ensureBucket(keyOf(b.intervalStartUtc));
    const cost = microsToUsd(b.costMicros, b.currency, exchangeRates);
    const tokens = b.inputTokens + b.outputTokens + b.reasoningTokens + b.cacheReadTokens + b.cacheWriteTokens;
    acc.sums[0] += b.inputTokens;
    acc.sums[1] += b.outputTokens;
    acc.sums[2] += b.reasoningTokens;
    acc.sums[3] += b.cacheReadTokens;
    acc.sums[4] += b.cacheWriteTokens;
    acc.costExact += cost;
    const agent = agents.get(b.agent) ?? { label: b.agent, totalTokens: 0, costUsd: 0 };
    agent.totalTokens += tokens;
    agent.costUsd += cost;
    agents.set(b.agent, agent);
    acc.calls += b.calls;
    const gKey = groupOf(b);
    let part = acc.parts.get(gKey);
    if (!part) {
      part = { costExact: 0, tokens: 0, calls: 0, turns: new Set(), sessions: new Set() };
      acc.parts.set(gKey, part);
    }
    part.costExact += cost;
    part.tokens += tokens;
    part.calls += b.calls;
    seriesTotals.set(gKey, (seriesTotals.get(gKey) ?? 0) + (cost > 0 ? cost : tokens * 1e-9));
  }
  for (const t of validTurns) {
    if (!matchesTurn(t, filter)) continue;
    const acc = bucketMap.get(keyOf(t.intervalStartUtc));
    if (!acc) continue;
    const turnKey = `${t.sid}\u0000${t.turnId}`;
    acc.turns.add(turnKey);
    if (t.sid) acc.sessions.add(t.sid);
    const gKey = groupOf(t);
    const part = acc.parts.get(gKey);
    if (part) {
      part.turns.add(turnKey);
      if (t.sid) part.sessions.add(t.sid);
    }
  }

  const sortedSeries = [...seriesTotals].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  const topSeries = new Set(groupBy === 'total' ? ['total'] : sortedSeries.slice(0, 5));
  const hasOther = groupBy !== 'total' && sortedSeries.length > 5;
  const series = [...topSeries, ...(hasOther ? ['__other__'] : [])].map((key) => ({
    key,
    label:
      key === 'total'
        ? 'Total'
        : key === '__other__'
          ? 'Other'
          : groupBy === 'provider'
            ? providerLabel(key)
            : groupBy === 'project'
              ? key === '__unknown__'
                ? 'Unknown Workspace'
                : projectLabel(key)
              : key,
  }));

  const chartBuckets = [...bucketMap]
    .sort((a, b) => a[0] - b[0])
    .map(([ts, acc]) => {
      const grouped = new Map<string, { costExact: number; tokens: number; calls: number; turns: Set<string>; sessions: Set<string> }>();
      for (const [key, part] of acc.parts) {
        const target = topSeries.has(key) ? key : '__other__';
        let entry = grouped.get(target);
        if (!entry) {
          entry = { costExact: 0, tokens: 0, calls: 0, turns: new Set(), sessions: new Set() };
          grouped.set(target, entry);
        }
        entry.costExact += part.costExact;
        entry.tokens += part.tokens;
        entry.calls += part.calls;
        for (const tk of part.turns) entry.turns.add(tk);
        for (const sk of part.sessions) entry.sessions.add(sk);
      }
      const breakdown: Record<string, { costUsd: number; tokens: number; turns: number; sessions: number }> = {};
      for (const [target, entry] of grouped) {
        breakdown[target] = {
          costUsd: round4(entry.costExact),
          tokens: entry.tokens,
          turns: entry.turns.size || entry.calls,
          sessions: entry.sessions.size,
        };
      }
      const [inputTokens, outputTokens, reasoningTokens, cacheReadTokens, cacheWriteTokens] = acc.sums;
      return {
        ts,
        label: labelOf(ts),
        totalCostUsd: round4(acc.costExact),
        totalTokens: inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens,
        inputTokens,
        outputTokens,
        reasoningTokens,
        cacheReadTokens,
        cacheWriteTokens,
        sessions: acc.sessions.size,
        turns: acc.turns.size || acc.calls,
        breakdown,
      };
    });

  // 排行榜
  function buildLeaderboard<K extends string>(
    keyFn: (item: { provider: string; model: string; projectId: string }) => K,
    f: Filter,
    limit: number,
  ) {
    const map = new Map<
      K,
      {
        provider: string;
        model: string;
        projectId: string;
        costExact: number;
        inputTokens: number;
        outputTokens: number;
        reasoningTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        calls: number;
        turns: Set<string>;
        sessions: Set<string>;
      }
    >();
    for (const b of validBuckets) {
      if (!matchesBucket(b, f)) continue;
      const k = keyFn(b);
      let entry = map.get(k);
      if (!entry) {
        entry = {
          provider: b.provider,
          model: b.model,
          projectId: b.projectId,
          costExact: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          calls: 0,
          turns: new Set(),
          sessions: new Set(),
        };
        map.set(k, entry);
      }
      entry.costExact += microsToUsd(b.costMicros, b.currency, exchangeRates);
      entry.inputTokens += b.inputTokens;
      entry.outputTokens += b.outputTokens;
      entry.reasoningTokens += b.reasoningTokens;
      entry.cacheReadTokens += b.cacheReadTokens;
      entry.cacheWriteTokens += b.cacheWriteTokens;
      entry.calls += b.calls;
    }
    for (const t of validTurns) {
      if (!matchesTurn(t, f)) continue;
      const entry = map.get(keyFn(t));
      if (!entry) continue;
      entry.turns.add(`${t.sid}\u0000${t.turnId}`);
      if (t.sid) entry.sessions.add(t.sid);
    }
    const items = [...map.values()].sort((a, b) => {
      if (b.costExact !== a.costExact) return b.costExact - a.costExact;
      const tokA = a.inputTokens + a.outputTokens + a.reasoningTokens + a.cacheReadTokens + a.cacheWriteTokens;
      const tokB = b.inputTokens + b.outputTokens + b.reasoningTokens + b.cacheReadTokens + b.cacheWriteTokens;
      return tokB - tokA;
    });
    const sliced = limit > 0 ? items.slice(0, limit) : items;
    return sliced.map((entry) => {
      const totalTokens =
        entry.inputTokens + entry.outputTokens + entry.reasoningTokens + entry.cacheReadTokens + entry.cacheWriteTokens;
      const costUsd = round4(entry.costExact);
      return {
        provider: entry.provider,
        model: entry.model,
        projectId: entry.projectId,
        stats: {
          costUsd,
          totalTokens,
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
          reasoningTokens: entry.reasoningTokens,
          cacheReadTokens: entry.cacheReadTokens,
          cacheWriteTokens: entry.cacheWriteTokens,
          sessions: entry.sessions.size,
          turns: entry.turns.size || entry.calls,
          share:
            totals.costUsd > 0
              ? round4(costUsd / totals.costUsd)
              : totals.totalTokens > 0
                ? round4(totalTokens / totals.totalTokens)
                : 0,
        },
      };
    });
  }

  const providers = buildLeaderboard((x) => x.provider, filter, 100).map(({ provider, stats }) => ({
    id: provider,
    label: providerLabel(provider),
    ...stats,
  }));
  const models = buildLeaderboard((x) => `${x.provider}\u0000${x.model}`, filter, dimensions.provider ? -1 : 25).map(
    ({ provider, model, stats }) => ({
      id: model,
      label: model,
      providerId: provider,
      providerLabel: providerLabel(provider),
      ...stats,
    }),
  );
  const projects = buildLeaderboard((x) => x.projectId, filter, 25).map(({ projectId, stats }) => ({
    dir: projectId,
    label: projectLabel(projectId),
    costUsd: stats.costUsd,
    totalTokens: stats.totalTokens,
    sessions: stats.sessions,
    turns: stats.turns,
    share: stats.share,
  }));

  const unfiltered: Filter = { startTs, endTs };
  const availableFilters = {
    providers: buildLeaderboard((x) => x.provider, unfiltered, 100).map(({ provider }) => ({
      id: provider,
      label: providerLabel(provider),
    })),
    models: buildLeaderboard((x) => `${x.provider}\u0000${x.model}`, unfiltered, 40).map(({ provider, model }) => ({
      id: model,
      label: model,
      providerId: provider,
      providerLabel: providerLabel(provider),
    })),
    projects: buildLeaderboard((x) => x.projectId, unfiltered, 40)
      .filter(({ projectId }) => Boolean(projectId))
      .map(({ projectId }) => ({ dir: projectId, label: projectLabel(projectId) })),
  };

  // 热力图 + today/24h 的 previousPeriod.hourly
  const todayStart = localDayStartUtc(current, tz);
  const heatStart = todayStart - (HEATMAP_DAYS - 1) * DAY_MS;
  const heatEnd = todayStart + DAY_MS;
  const previousStart = granularity === 'hour' ? startTs - DAY_MS : undefined;
  const hourly =
    previousStart === undefined
      ? undefined
      : Array.from({ length: 24 }, () => ({ costExact: 0, totalTokens: 0, calls: 0, turns: new Set<string>(), ids: new Set<string>() }));
  const priorHour = (ts: number) =>
    previousStart === undefined || ts < previousStart || ts >= previousStart + DAY_MS
      ? undefined
      : hourly?.[Math.floor((ts - previousStart) / HOUR_MS)];

  const cells = new Map(
    Array.from({ length: HEATMAP_DAYS }, (_, i) => {
      const ts = heatStart + i * DAY_MS;
      const date = localDayKey(ts, tz);
      return [date, { date, ts, costExact: 0, totalTokens: 0, calls: 0, turns: new Set<string>(), ids: new Set<string>() }];
    }),
  );

  const heatFilter: Filter = { ...dimensions, startTs: heatStart, endTs: heatEnd };
  for (const b of validBuckets) {
    if (!matchesBucket(b, heatFilter)) continue;
    const cost = microsToUsd(b.costMicros, b.currency, exchangeRates);
    const tokens = b.inputTokens + b.outputTokens + b.reasoningTokens + b.cacheReadTokens + b.cacheWriteTokens;
    const cell = cells.get(localDayKey(b.intervalStartUtc, tz));
    if (cell) {
      cell.costExact += cost;
      cell.totalTokens += tokens;
      cell.calls += b.calls;
    }
    const prior = priorHour(b.intervalStartUtc);
    if (prior) {
      prior.costExact += cost;
      prior.totalTokens += tokens;
      prior.calls += b.calls;
    }
  }
  for (const t of validTurns) {
    if (!matchesTurn(t, heatFilter)) continue;
    const tk = `${t.sid}\u0000${t.turnId}`;
    const cell = cells.get(localDayKey(t.intervalStartUtc, tz));
    if (cell) {
      cell.turns.add(tk);
      if (t.sid) cell.ids.add(t.sid);
    }
    const prior = priorHour(t.intervalStartUtc);
    if (prior) {
      prior.turns.add(tk);
      if (t.sid) prior.ids.add(t.sid);
    }
  }

  const sortedTokens = [...cells.values()].map((c) => c.totalTokens).filter((v) => v > 0).sort((a, b) => a - b);
  const quantile = (q: number) => sortedTokens[Math.floor(sortedTokens.length * q)] ?? 0;
  let activeDays = 0;
  let longestStreakDays = 0;
  let streak = 0;
  const heatmap = [...cells.values()].map((cell) => {
    const turns = cell.turns.size || cell.calls;
    let level = 0;
    if (cell.totalTokens > 0 || turns > 0) {
      activeDays += 1;
      longestStreakDays = Math.max(longestStreakDays, ++streak);
      level = cell.totalTokens <= quantile(0.25) ? 1 : cell.totalTokens <= quantile(0.5) ? 2 : cell.totalTokens <= quantile(0.78) ? 3 : 4;
    } else {
      streak = 0;
    }
    return {
      date: cell.date,
      ts: cell.ts,
      costUsd: round4(cell.costExact),
      totalTokens: cell.totalTokens,
      turns,
      sessions: cell.ids.size,
      level,
    };
  });
  let currentStreakDays = 0;
  let idx = heatmap.length - 1;
  if (heatmap[idx]?.level === 0) idx -= 1;
  while (idx >= 0 && heatmap[idx]!.level > 0) {
    currentStreakDays += 1;
    idx -= 1;
  }

  const projectedHourly = hourly?.map((h) => ({
    sessions: h.ids.size,
    costUsd: round4(h.costExact),
    totalTokens: h.totalTokens,
    turns: h.turns.size || h.calls,
  }));

  return {
    summary: { ...totals, activeDays, currentStreakDays, longestStreakDays },
    previousPeriod: projectedHourly && previousPeriod ? { ...previousPeriod, hourly: projectedHourly } : previousPeriod,
    buckets: chartBuckets,
    agents: [...agents.values()].sort((a, b) => b.totalTokens - a.totalTokens),
    series,
    providers,
    models,
    projects,
    heatmap,
    availableFilters,
    meta: {
      range,
      groupBy,
      bucketGranularity: granularity,
      startTs,
      endTs,
      sourcesCount: checkpoint.ledgerSet.length,
      lastSyncedAt: args.lastSyncedAt,
      backfilling: false,
      backfillEarliestTs: validBuckets.length ? validBuckets[0]!.intervalStartUtc : null,
      emptyReason: totals.turns
        ? null
        : options.provider || options.model || options.project
          ? 'filtered_empty'
          : 'no_usage_in_range',
      generatedAt: current,
      swarm: {
        checkpoint,
        mode: args.mode,
        ledgerId: args.ledgerId,
        sourceKind: 'swarm_managed',
      },
    },
  };
}
