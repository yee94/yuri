import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openSqliteDb } from '../../../core/sqlite.ts';
import type { Caller, Context, Handler, Identity, Mutation, Network, Offer, Replica } from '../contracts.ts';
import { createUsage } from './index.ts';

function makeIdentity(deviceId: string, overrides: Partial<Identity> = {}): Identity {
  return {
    issuerId: 'issuer-1',
    accountId: 'acc-1',
    networkId: 'net-1',
    appId: 'yuri',
    deviceId,
    instanceId: `inst-${deviceId}`,
    ...overrides,
  };
}

/** 轻量内存多节点 Replica 交换总线，用于验证真实跨机 Replica 契约（含版本分支与订阅通知） */
function createTestReplicaHub() {
  const scopes = new Map<string, Map<string, (string | null)[]>>();
  const vectors = new Map<string, Record<string, number>>();
  const listeners = new Set<(scope: string, keys: readonly string[]) => void>();

  const ensureScope = (scope: string) => {
    let table = scopes.get(scope);
    if (!table) {
      table = new Map();
      scopes.set(scope, table);
    }
    return table;
  };

  const attach = (actor: string): Replica => ({
    get(scope, key) {
      return ensureScope(scope).get(key) ?? [];
    },
    *scan(scope, prefix) {
      const table = ensureScope(scope);
      for (const [key, values] of table.entries()) {
        if (key.startsWith(prefix)) yield [key, values];
      }
    },
    async write(scope, changes: readonly Mutation[]) {
      const table = ensureScope(scope);
      const changedKeys: string[] = [];
      for (const change of changes) {
        table.set(change.key, [change.value]);
        changedKeys.push(change.key);
      }
      const vec = vectors.get(scope) ?? {};
      vec[actor] = (vec[actor] ?? 0) + 1;
      vectors.set(scope, vec);
      for (const listener of listeners) {
        listener(scope, changedKeys);
      }
    },
    vector(scope) {
      return { ...(vectors.get(scope) ?? {}) };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });

  /** 模拟 Folio 离线重放旧包或并发多版本分支 */
  const injectConcurrent = (scope: string, key: string, values: (string | null)[]) => {
    ensureScope(scope).set(key, values);
    for (const listener of listeners) {
      listener(scope, [key]);
    }
  };

  return { attach, injectConcurrent };
}

function createTestNetworkHub() {
  const offers = new Map<string, { offer: Offer; handler: Handler }>();
  let seq = 0;

  const attach = (self: Identity): Network => ({
    self,
    list(service) {
      const now = Date.now();
      return [...offers.values()]
        .map((entry) => entry.offer)
        .filter((offer) => offer.service === service && offer.expiresAt > now);
    },
    publish(service, metadata, handler) {
      const id = `offer-${++seq}`;
      const offer: Offer = {
        id,
        service,
        instanceId: self.instanceId,
        deviceId: self.deviceId,
        revision: String(seq),
        expiresAt: Date.now() + 60_000,
        metadata,
      };
      offers.set(id, { offer, handler });
      return () => {
        offers.delete(id);
      };
    },
    async request(eligible, request) {
      for (const offer of eligible) {
        const entry = offers.get(offer.id);
        if (!entry) continue;
        const caller: Caller = { principal: self, signal: request.signal };
        return entry.handler(request, caller);
      }
      return new Response(JSON.stringify({ error: 'no_eligible_offer' }), { status: 503 });
    },
  });

  return { attach };
}

const tempDirs: string[] = [];
function makeDataDir(prefix = 'yuri-usage-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('swarm usage · Slice 1: local call ledger, dedupe, normalization, privacy', () => {
  it('records calls before dispatch, settles with normalization, deduplicates providerRequestId, keeps two real charges, separates unresolved, and strips prompts', async () => {
    const replicaHub = createTestReplicaHub();
    const networkHub = createTestNetworkHub();
    const self = makeIdentity('dev-a');
    const ctx: Context = {
      network: networkHub.attach(self),
      replica: replicaHub.attach(self.instanceId),
      dataDir: makeDataDir(),
    };
    const baseTs = Date.UTC(2026, 11, 31, 10, 15, 0);
    const usage = await createUsage(ctx, { now: () => baseTs });

    try {
      // 1. 发出前登记（含敏感 prompt 字段，必须被剥离不落盘）
      const begun = await usage.beginCall({
        requestId: 'req-1',
        attemptId: 'att-1',
        projectId: 'proj-alpha',
        sid: 'sess-1',
        turnId: 'turn-1',
        provider: 'openai',
        model: 'o3-mini',
        agent: 'coder',
        purpose: 'chat',
        exitDeviceId: 'dev-b',
        observedAt: baseTs,
        priceVersion: 'pv-2026-12',
        // @ts-expect-error 验证运行时会忽略未声明敏感字段
        prompt: 'TOP_SECRET_PROMPT_CONTENT',
      });
      expect(begun.status).toBe('pending');

      // 重复 beginCall 幂等
      const begunAgain = await usage.beginCall({
        requestId: 'req-1',
        attemptId: 'att-1',
        projectId: 'proj-alpha',
        sid: 'sess-1',
        turnId: 'turn-1',
        provider: 'openai',
        model: 'o3-mini',
        agent: 'coder',
        purpose: 'chat',
        exitDeviceId: 'dev-b',
        observedAt: baseTs,
      });
      expect(begunAgain.requestId).toBe('req-1');

      // OpenAI 口径：output=120 包含 reasoning=40，input=200 包含 cacheRead=50 -> 规范化后 input=150, output=80, reasoning=40, cacheRead=50 (总计 320，不重复相加)
      await usage.settleCall({
        requestId: 'req-1',
        attemptId: 'att-1',
        providerRequestId: 'prov-req-1',
        status: 'settled',
        costMicros: 1_500_000, // $1.50
        tokens: { input: 200, output: 120, reasoning: 40, cacheRead: 50, cacheWrite: 0 },
        tokenAccounting: 'openai',
      });

      // 同一 providerRequestId 经不同 attempt 重报 -> 必须去重不重复计费
      await usage.beginCall({
        requestId: 'req-1',
        attemptId: 'att-1-dup',
        projectId: 'proj-alpha',
        sid: 'sess-1',
        turnId: 'turn-1',
        provider: 'openai',
        model: 'o3-mini',
        agent: 'coder',
        purpose: 'chat',
        observedAt: baseTs + 1000,
      });
      const dupSettled = await usage.settleCall({
        requestId: 'req-1',
        attemptId: 'att-1-dup',
        providerRequestId: 'prov-req-1',
        status: 'settled',
        costMicros: 1_500_000,
        tokens: { input: 200, output: 120, reasoning: 40, cacheRead: 50, cacheWrite: 0 },
        tokenAccounting: 'openai',
      });
      expect(dupSettled.deduplicated).toBe(true);

      // 同一 requestId 下真实发生第二笔扣费（不同 attemptId + 不同 providerRequestId）-> 记两笔
      await usage.beginCall({
        requestId: 'req-1',
        attemptId: 'att-2',
        projectId: 'proj-alpha',
        sid: 'sess-1',
        turnId: 'turn-1',
        provider: 'openai',
        model: 'o3-mini',
        agent: 'coder',
        purpose: 'chat',
        observedAt: baseTs + 2000,
      });
      await usage.settleCall({
        requestId: 'req-1',
        attemptId: 'att-2',
        providerRequestId: 'prov-req-2',
        status: 'settled',
        costMicros: 500_000, // $0.50
        tokens: { input: 100, output: 50, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        tokenAccounting: 'separate',
      });

      // 明确从未送达的失败 -> 不计费，不计 unresolved
      await usage.beginCall({
        requestId: 'req-unsent',
        attemptId: 'att-1',
        projectId: 'proj-alpha',
        sid: 'sess-1',
        turnId: 'turn-2',
        provider: 'openai',
        model: 'o3-mini',
        agent: 'coder',
        purpose: 'chat',
        observedAt: baseTs + 3000,
      });
      await usage.settleCall({
        requestId: 'req-unsent',
        attemptId: 'att-1',
        status: 'failed_unsent',
        costMicros: 999_999,
      });

      // 未确认回执（断流/未知费用）-> 单列 unresolved，不混入已确认费用
      await usage.beginCall({
        requestId: 'req-unknown',
        attemptId: 'att-1',
        projectId: 'proj-alpha',
        sid: 'sess-1',
        turnId: 'turn-3',
        provider: 'openai',
        model: 'o3-mini',
        agent: 'coder',
        purpose: 'chat',
        observedAt: baseTs + 4000,
      });
      await usage.settleCall({
        requestId: 'req-unknown',
        attemptId: 'att-1',
        status: 'unresolved',
      });

      const summary = await usage.getSummary({ startTs: baseTs - 3600_000, endTs: baseTs + 3600_000 });
      expect(summary.totals.costMicros).toBe(2_000_000); // $1.50 + $0.50
      expect(summary.totals.costUsd).toBe(2);
      expect(summary.totals.inputTokens).toBe(250); // 150 + 100
      expect(summary.totals.outputTokens).toBe(130); // 80 + 50
      expect(summary.totals.reasoningTokens).toBe(40);
      expect(summary.totals.cacheReadTokens).toBe(50);
      expect(summary.totals.totalTokens).toBe(470); // 320 + 150
      expect(summary.totals.calls).toBe(2);
      expect(summary.totals.unresolved).toBe(1);
      expect(summary.checkpoint.unresolved.calls).toBe(1);

      // 确认明细不包含提示词且磁盘 SQLite 也不包含提示词
      const calls = await usage.listCalls({});
      expect(JSON.stringify(calls)).not.toContain('TOP_SECRET_PROMPT_CONTENT');
      const dbFiles = fs.readdirSync(ctx.dataDir).filter((f) => f.includes('swarm-usage'));
      expect(dbFiles.length).toBeGreaterThan(0);
      for (const f of dbFiles) {
        const buf = fs.readFileSync(path.join(ctx.dataDir, f));
        expect(buf.includes(Buffer.from('TOP_SECRET_PROMPT_CONTENT'))).toBe(false);
      }
    } finally {
      await usage.close();
    }
  });
});

describe('swarm usage · Slice 2: cross-device sync, revision replacement & S14 replay/correction', () => {
  it('sums 100 + 40 = 140 across two ledgers, ignores rev=1 replay, corrects to 95 -> 135, and resolves concurrent branches', async () => {
    const replicaHub = createTestReplicaHub();
    const networkHub = createTestNetworkHub();
    const baseTs = Date.UTC(2026, 11, 31, 12, 0, 0);

    const idA = makeIdentity('dev-a');
    const idB = makeIdentity('dev-b');
    const replicaA = replicaHub.attach(idA.instanceId);
    const replicaB = replicaHub.attach(idB.instanceId);

    const usageA = await createUsage({ network: networkHub.attach(idA), replica: replicaA, dataDir: makeDataDir('usage-a-') }, { now: () => baseTs });
    const usageB = await createUsage({ network: networkHub.attach(idB), replica: replicaB, dataDir: makeDataDir('usage-b-') }, { now: () => baseTs });

    try {
      // 甲上报 100
      await usageA.beginCall({ requestId: 'a-1', attemptId: '1', projectId: 'p1', sid: 's-a', turnId: 't-a', provider: 'anthropic', model: 'claude-sonnet-4.5', observedAt: baseTs });
      const resA1 = await usageA.settleCall({ requestId: 'a-1', attemptId: '1', status: 'settled', costUsd: 100, tokens: { input: 1000, output: 500 } });
      expect(resA1.bucket?.revision).toBe(1);
      const rev1Snapshot = JSON.stringify(resA1.bucket);
      const bucketKeyA = `bucket/${resA1.bucket!.bucketKey}`;

      // 乙上报 40
      await usageB.beginCall({ requestId: 'b-1', attemptId: '1', projectId: 'p1', sid: 's-b', turnId: 't-b', provider: 'anthropic', model: 'claude-sonnet-4.5', observedAt: baseTs + 1000 });
      await usageB.settleCall({ requestId: 'b-1', attemptId: '1', status: 'settled', costUsd: 40, tokens: { input: 400, output: 200 } });

      // 两端均汇总为 140
      const sumA1 = await usageA.getSummary({ startTs: baseTs - 3600_000, endTs: baseTs + 3600_000 });
      const sumB1 = await usageB.getSummary({ startTs: baseTs - 3600_000, endTs: baseTs + 3600_000 });
      expect(sumA1.totals.costUsd).toBe(140);
      expect(sumB1.totals.costUsd).toBe(140);

      // 重放第一桶 rev=1 -> 总额仍为 140
      replicaHub.injectConcurrent('usage', bucketKeyA, [rev1Snapshot]);
      expect((await usageB.getSummary({ startTs: baseTs - 3600_000, endTs: baseTs + 3600_000 })).totals.costUsd).toBe(140);

      // 甲核账修正为 95 -> rev=2 整桶替换 -> 两端均变为 135
      const resA2 = await usageA.settleCall({ requestId: 'a-1', attemptId: '1', status: 'settled', costUsd: 95, tokens: { input: 950, output: 450 } });
      expect(resA2.bucket?.revision).toBe(2);
      const rev2Snapshot = JSON.stringify(resA2.bucket);

      expect((await usageA.getSummary({ startTs: baseTs - 3600_000, endTs: baseTs + 3600_000 })).totals.costUsd).toBe(135);
      expect((await usageB.getSummary({ startTs: baseTs - 3600_000, endTs: baseTs + 3600_000 })).totals.costUsd).toBe(135);

      // 再次重放旧 rev=1 及并发多分支 [rev1, rev2] -> 忽略旧版，仍为 135
      replicaHub.injectConcurrent('usage', bucketKeyA, [rev1Snapshot]);
      expect((await usageB.getSummary({ startTs: baseTs - 3600_000, endTs: baseTs + 3600_000 })).totals.costUsd).toBe(135);
      replicaHub.injectConcurrent('usage', bucketKeyA, [rev1Snapshot, rev2Snapshot]);
      expect((await usageA.getSummary({ startTs: baseTs - 3600_000, endTs: baseTs + 3600_000 })).totals.costUsd).toBe(135);
      expect((await usageB.getSummary({ startTs: baseTs - 3600_000, endTs: baseTs + 3600_000 })).totals.costUsd).toBe(135);
    } finally {
      await usageA.close();
      await usageB.close();
    }
  });
});

describe('swarm usage · Slice 3: distinct turns/sessions across hours & non-integer timezone splitting', () => {
  it('deduplicates turns and sessions across hours/models/exits and splits UTC+5:30 day boundary accurately', async () => {
    const replicaHub = createTestReplicaHub();
    const networkHub = createTestNetworkHub();
    const id = makeIdentity('dev-tz');
    // 印度 UTC+5:30 -> tzOffsetMinutes = -330
    // 2026-12-31T18:20:00Z = 2026-12-31 23:50+05:30
    // 2026-12-31T18:40:00Z = 2027-01-01 00:10+05:30
    const beforeMidnight = Date.UTC(2026, 11, 31, 18, 20, 0);
    const afterMidnight = Date.UTC(2026, 11, 31, 18, 40, 0);
    const nextHour = Date.UTC(2026, 11, 31, 19, 10, 0);
    const nowTs = Date.UTC(2026, 11, 31, 19, 30, 0);

    const usage = await createUsage(
      { network: networkHub.attach(id), replica: replicaHub.attach(id.instanceId), dataDir: makeDataDir('usage-tz-') },
      { tzOffsetMinutes: -330, accountTimezone: 'Asia/Kolkata', now: () => nowTs },
    );

    try {
      // 同一个回合 (s1, turn-1) 跨两次推理与不同出口，只算 1 回合、1 会话
      await usage.beginCall({ requestId: 'r1', attemptId: '1', projectId: '/repo/app', sid: 's1', turnId: 'turn-1', provider: 'anthropic', model: 'claude-sonnet-4.5', exitDeviceId: 'dev-exit-1', observedAt: beforeMidnight });
      await usage.settleCall({ requestId: 'r1', attemptId: '1', status: 'settled', costUsd: 1.25, tokens: { input: 100, output: 50 } });

      await usage.beginCall({ requestId: 'r2', attemptId: '1', projectId: '/repo/app', sid: 's1', turnId: 'turn-1', provider: 'openai', model: 'gpt-5', exitDeviceId: 'dev-exit-2', observedAt: beforeMidnight + 5000 });
      await usage.settleCall({ requestId: 'r2', attemptId: '1', status: 'settled', costUsd: 0.75, tokens: { input: 50, output: 25 } });

      // 同一会话 s1 跨过本地午夜（同一 UTC 小时 18:40Z）的第二个回合
      await usage.beginCall({ requestId: 'r3', attemptId: '1', projectId: '/repo/app', sid: 's1', turnId: 'turn-2', provider: 'anthropic', model: 'claude-sonnet-4.5', observedAt: afterMidnight });
      await usage.settleCall({ requestId: 'r3', attemptId: '1', status: 'settled', costUsd: 3.0, tokens: { input: 300, output: 100 } });

      // 同一会话 s1 再跨下一个 UTC 小时（19:10Z）的后台总结
      await usage.beginCall({ requestId: 'r4', attemptId: '1', projectId: '/repo/app', sid: 's1', turnId: 'turn-sum', provider: 'anthropic', model: 'claude-haiku-4.5', purpose: 'summary', observedAt: nextHour });
      await usage.settleCall({ requestId: 'r4', attemptId: '1', status: 'settled', costUsd: 0.5, tokens: { input: 80, output: 20 } });

      const summary = await usage.getSummary({ startTs: beforeMidnight - 3600_000, endTs: nowTs + 3600_000 });
      expect(summary.totals.calls).toBe(4);
      expect(summary.totals.turns).toBe(3); // turn-1 只计 1 次
      expect(summary.totals.sessions).toBe(1); // 跨 3 个桶仍只计 1 个会话
      expect(summary.totals.costUsd).toBe(5.5);

      // 按原 UI 兼容格式查询 7d，按 UTC+5:30 精确跨日：12/31 = $2.00，1/1 = $3.50
      const analytics = await usage.getAnalytics({ range: '7d', groupBy: 'provider', tzOffsetMinutes: -330 });
      expect(analytics.summary.sessions).toBe(1);
      expect(analytics.summary.turns).toBe(3);
      expect(analytics.summary.costUsd).toBe(5.5);
      const dec31 = analytics.buckets.find((b) => b.label === '12/31');
      const jan01 = analytics.buckets.find((b) => b.label === '1/1');
      expect(dec31?.totalCostUsd).toBe(2);
      expect(jan01?.totalCostUsd).toBe(3.5);
      // 跨小时的 1/1 桶内会话数也必须去重为 1（不能是 2）
      expect(jan01?.sessions).toBe(1);
    } finally {
      await usage.close();
    }
  });
});

describe('swarm usage · Slice 4: checkpoint parity, missing offline ledgers, light mobile client & auth boundary', () => {
  it('returns identical results for same checkpoint, reports offline ledgers, serves light mobile via network without storing details, and blocks cross-account callers', async () => {
    const replicaHub = createTestReplicaHub();
    const networkHub = createTestNetworkHub();
    const baseTs = Date.UTC(2026, 11, 31, 14, 0, 0);

    const idA = makeIdentity('dev-a');
    const idB = makeIdentity('dev-b');
    const idMobile = makeIdentity('dev-mobile');
    const idIntruder = makeIdentity('dev-x', { accountId: 'acc-other' });

    const usageA = await createUsage(
      { network: networkHub.attach(idA), replica: replicaHub.attach(idA.instanceId), dataDir: makeDataDir('usage-s4-a-') },
      { now: () => baseTs, knownLedgers: () => [idA.instanceId, idB.instanceId, 'inst-offline-c'] },
    );
    const usageB = await createUsage(
      { network: networkHub.attach(idB), replica: replicaHub.attach(idB.instanceId), dataDir: makeDataDir('usage-s4-b-') },
      { now: () => baseTs, knownLedgers: () => [idA.instanceId, idB.instanceId, 'inst-offline-c'] },
    );
    const mobileDir = makeDataDir('usage-s4-mobile-');
    const mobile = await createUsage(
      { network: networkHub.attach(idMobile), replica: replicaHub.attach(idMobile.instanceId), dataDir: mobileDir },
      { mode: 'light', now: () => baseTs },
    );

    try {
      await usageA.beginCall({ requestId: 'a1', attemptId: '1', projectId: 'p1', sid: 's1', turnId: 't1', provider: 'anthropic', model: 'claude-sonnet-4.5', observedAt: baseTs });
      await usageA.settleCall({ requestId: 'a1', attemptId: '1', status: 'settled', costUsd: 12.5, tokens: { input: 500, output: 200 } });

      await usageB.beginCall({ requestId: 'b1', attemptId: '1', projectId: 'p1', sid: 's2', turnId: 't2', provider: 'openai', model: 'gpt-5', observedAt: baseTs + 1000 });
      await usageB.settleCall({ requestId: 'b1', attemptId: '1', status: 'settled', costUsd: 7.5, tokens: { input: 300, output: 100 } });

      const query = {
        startTs: baseTs - 3600_000,
        endTs: baseTs + 3600_000,
        ledgerSet: [idA.instanceId, idB.instanceId, 'inst-offline-c'],
        coveredThroughByLedger: { [idA.instanceId]: baseTs + 1000, [idB.instanceId]: baseTs + 1000 },
        tzOffsetMinutes: -480,
      };
      const sumA = await usageA.getSummary(query);
      const sumB = await usageB.getSummary(query);
      expect(sumA.totals).toEqual(sumB.totals);
      expect(sumA.totals.costUsd).toBe(20);
      expect(sumA.checkpoint.missingLedgers).toEqual(['inst-offline-c']);
      expect(sumA.checkpoint.complete).toBe(false);

      // 手机轻客户端不落明细库，经 Network 读完整节点的聚合与切点
      expect(fs.existsSync(path.join(mobileDir, 'swarm-usage.sqlite'))).toBe(false);
      const mobileAnalytics = await mobile.getAnalytics({ range: '7d', groupBy: 'provider', tzOffsetMinutes: -480 });
      expect(mobileAnalytics.summary.costUsd).toBe(20);
      expect(mobileAnalytics.meta.swarm.checkpoint.missingLedgers).toEqual(['inst-offline-c']);
      expect(mobileAnalytics.meta.swarm.remoteServedBy).toBeTruthy();

      // 本地 UI HTTP handle 路由验收
      const localCaller: Caller = { principal: idA, signal: new AbortController().signal };
      const analyticsResp = await usageA.handle(new Request('http://local/api/yuri/swarm/usage/analytics?range=7d&groupBy=provider'), localCaller);
      expect(analyticsResp.status).toBe(200);
      const analyticsJson = await analyticsResp.json();
      expect(analyticsJson.summary.costUsd).toBe(20);

      // 跨账号访问网络发布的 usage 服务必须被 403 拒绝
      const intruderNet = networkHub.attach(idIntruder);
      const offers = intruderNet.list('usage');
      expect(offers.length).toBeGreaterThan(0);
      const denied = await intruderNet.request(offers, new Request('http://swarm/usage/analytics?range=7d'));
      expect(denied.status).toBe(403);

      // 同账号跨机尝试调用写入口必须被拒绝（只有来源运行时能记账）
      const mobileNet = networkHub.attach(idMobile);
      const writeAttempt = await mobileNet.request(
        offers,
        new Request('http://swarm/usage/calls/begin', { method: 'POST', body: JSON.stringify({ requestId: 'x', attemptId: '1', provider: 'openai', model: 'gpt-5' }) }),
      );
      expect([403, 405]).toContain(writeAttempt.status);
    } finally {
      await mobile.close();
      await usageA.close();
      await usageB.close();
    }
  });
});

describe('swarm usage · Slice 5: ledger handoff across machines without double-publishing history', () => {
  it('hands off ledger identity, bucket revision baseline, and dedupe watermark to new machine without doubling historical spend', async () => {
    const replicaHub = createTestReplicaHub();
    const networkHub = createTestNetworkHub();
    const baseTs = Date.UTC(2026, 11, 31, 15, 0, 0);

    const idA = makeIdentity('dev-old');
    const idB = makeIdentity('dev-new');

    const usageA = await createUsage({ network: networkHub.attach(idA), replica: replicaHub.attach(idA.instanceId), dataDir: makeDataDir('handoff-a-') }, { now: () => baseTs });
    const usageB = await createUsage({ network: networkHub.attach(idB), replica: replicaHub.attach(idB.instanceId), dataDir: makeDataDir('handoff-b-') }, { now: () => baseTs + 60_000 });

    try {
      await usageA.beginCall({ requestId: 'old-1', attemptId: '1', projectId: 'p1', sid: 's1', turnId: 't1', provider: 'anthropic', model: 'claude-sonnet-4.5', observedAt: baseTs });
      await usageA.settleCall({ requestId: 'old-1', attemptId: '1', providerRequestId: 'prid-old-1', status: 'settled', costUsd: 50, tokens: { input: 1000, output: 500 } });

      // 导出交接包，旧机退役
      const bundle = await usageA.exportHandoff();
      expect(bundle.ledgerId).toBe(idA.instanceId);
      await expect(
        usageA.beginCall({ requestId: 'after-retire', attemptId: '1', provider: 'anthropic', model: 'claude-sonnet-4.5' }),
      ).rejects.toThrow(/retired/i);

      // 新机接收交接，沿用原 ledgerId
      await usageB.acceptHandoff(bundle);
      expect(usageB.ledgerId).toBe(idA.instanceId);

      // 在新机上重报已交接的 providerRequestId -> 必须去重不重复计费
      await usageB.beginCall({ requestId: 'replayed-old', attemptId: '1', projectId: 'p1', sid: 's1', turnId: 't1', provider: 'anthropic', model: 'claude-sonnet-4.5', observedAt: baseTs + 1000 });
      const dup = await usageB.settleCall({ requestId: 'replayed-old', attemptId: '1', providerRequestId: 'prid-old-1', status: 'settled', costUsd: 50, tokens: { input: 1000, output: 500 } });
      expect(dup.deduplicated).toBe(true);

      // 新机在下一个小时新增 $25 消费
      await usageB.beginCall({ requestId: 'new-1', attemptId: '1', projectId: 'p1', sid: 's2', turnId: 't2', provider: 'anthropic', model: 'claude-sonnet-4.5', observedAt: baseTs + 3600_000 });
      await usageB.settleCall({ requestId: 'new-1', attemptId: '1', providerRequestId: 'prid-new-1', status: 'settled', costUsd: 25, tokens: { input: 500, output: 250 } });

      const summary = await usageB.getSummary({ startTs: baseTs - 3600_000, endTs: baseTs + 7200_000 });
      // 50 (历史保留) + 25 (新消费) = 75，绝不翻倍成 125
      expect(summary.totals.costUsd).toBe(75);
      expect(summary.checkpoint.ledgerSet).toEqual([idA.instanceId]);
    } finally {
      await usageA.close();
      await usageB.close();
    }
  });
});

describe('swarm usage · Slice 6: legacy OpenCode migration, single importer, cutover, managed exclusion & reconciliation', () => {
  it('migrates legacy v1/v2 OpenCode DB once with cutover and managed-receipt exclusion, blocks second importer, and quarantines unattributable summary conflicts', async () => {
    const replicaHub = createTestReplicaHub();
    const networkHub = createTestNetworkHub();
    const baseTs = Date.UTC(2026, 11, 31, 10, 0, 0);
    const cutoverTs = baseTs + 30 * 60_000; // 10:30 UTC 为切换点

    // 构造真实旧 OpenCode SQLite（同时包含 v1 与 v2 表）
    const legacyDir = makeDataDir('legacy-oc-');
    const legacyDbPath = path.join(legacyDir, 'opencode.db');
    const db = await openSqliteDb(legacyDbPath, { wal: false });
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT)');
    db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)');
    db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT)');
    db.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT)');

    db.prepare('INSERT INTO session VALUES (?, ?)').run('s-legacy-1', '/repo/legacy');
    db.prepare('INSERT INTO session_v2 VALUES (?, ?)').run('s-legacy-2', '/repo/legacy');

    // v1 历史消息（切换点前，$10）
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
      'msg-v1-old',
      's-legacy-1',
      baseTs + 5 * 60_000,
      JSON.stringify({
        role: 'assistant',
        providerID: 'anthropic',
        modelID: 'claude-sonnet-4-5-20250929',
        cost: 10,
        tokens: { input: 100, output: 50 },
        time: { created: baseTs + 5 * 60_000, completed: baseTs + 5 * 60_000 + 500 },
      }),
    );

    // v2 历史消息（切换点前，$20）
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run(
      'msg-v2-old',
      's-legacy-2',
      'assistant',
      baseTs + 10 * 60_000,
      JSON.stringify({
        type: 'assistant',
        model: { providerID: 'openai', id: 'gpt-5' },
        cost: 20,
        tokens: { input: 200, output: 100 },
        time: { created: baseTs + 10 * 60_000, completed: baseTs + 10 * 60_000 + 500 },
      }),
    );

    // 已经存在受管回执的消息（切换点前，$5）-> 必须被排除，不重复计费
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
      'msg-already-managed',
      's-legacy-1',
      baseTs + 15 * 60_000,
      JSON.stringify({
        role: 'assistant',
        providerID: 'anthropic',
        modelID: 'claude-sonnet-4-5-20250929',
        cost: 5,
        tokens: { input: 50, output: 25 },
        time: { created: baseTs + 15 * 60_000, completed: baseTs + 15 * 60_000 + 500 },
      }),
    );

    // 切换点之后的消息（$99）-> 必须跳过，由受管运行时负责
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
      'msg-after-cutover',
      's-legacy-1',
      cutoverTs + 60_000,
      JSON.stringify({
        role: 'assistant',
        providerID: 'anthropic',
        modelID: 'claude-sonnet-4-5-20250929',
        cost: 99,
        tokens: { input: 999, output: 999 },
        time: { created: cutoverTs + 60_000, completed: cutoverTs + 61_000 },
      }),
    );
    db.close();

    const idA = makeIdentity('dev-a');
    const idB = makeIdentity('dev-b');
    const usageA = await createUsage(
      { network: networkHub.attach(idA), replica: replicaHub.attach(idA.instanceId), dataDir: makeDataDir('mig-a-') },
      { now: () => cutoverTs + 120_000, resolveLegacySources: () => [legacyDbPath] },
    );
    const usageB = await createUsage(
      { network: networkHub.attach(idB), replica: replicaHub.attach(idB.instanceId), dataDir: makeDataDir('mig-b-') },
      { now: () => cutoverTs + 120_000, resolveLegacySources: () => [legacyDbPath] },
    );

    try {
      // 先在受管账本中记录 msg-already-managed ($5)
      await usageA.beginCall({
        requestId: 'msg-already-managed',
        attemptId: '1',
        projectId: '/repo/legacy',
        sid: 's-legacy-1',
        turnId: 'msg-already-managed',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5-20250929',
        observedAt: baseTs + 15 * 60_000,
      });
      await usageA.settleCall({
        requestId: 'msg-already-managed',
        attemptId: '1',
        status: 'settled',
        costUsd: 5,
        tokens: { input: 50, output: 25 },
      });

      // 设备 A 执行旧库迁移
      const report1 = await usageA.migrateLegacyOpenCode({ sourceId: 'legacy-oc-main', cutoverTs });
      expect(report1.status).toBe('completed');
      expect(report1.importedCount).toBe(2);
      expect(report1.skippedManagedCount).toBe(1);
      expect(report1.skippedAfterCutoverCount).toBe(1);

      const sum1 = await usageA.getSummary({ startTs: baseTs - 3600_000, endTs: cutoverTs + 3600_000 });
      expect(sum1.totals.costUsd).toBe(35); // 5 + 10 + 20

      // 重复导入同一旧库 -> 无副作用，总额仍为 35（S14）
      const report2 = await usageA.migrateLegacyOpenCode({ sourceId: 'legacy-oc-main', cutoverTs });
      expect(report2.status).toBe('completed');
      expect(report2.importedCount).toBe(0);
      expect(report2.skippedDuplicateCount).toBe(2);
      expect((await usageA.getSummary({ startTs: baseTs - 3600_000, endTs: cutoverTs + 3600_000 })).totals.costUsd).toBe(35);

      // 第二台机器尝试导入同一 sourceId -> 被单一导入者护栏拦截
      const reportB = await usageB.migrateLegacyOpenCode({ sourceId: 'legacy-oc-main', cutoverTs });
      expect(reportB.status).toBe('already_claimed_by_other');
      expect((await usageB.getSummary({ startTs: baseTs - 3600_000, endTs: cutoverTs + 3600_000 })).totals.costUsd).toBe(35);

      // 导入仅汇总且与已有时间桶重叠的外部历史 -> 不直接相加，进入待核对
      const recReport = await usageA.migrateLegacyRecords(
        'runmark-summary-export',
        [
          {
            projectId: '/repo/legacy',
            provider: 'anthropic',
            model: 'claude-sonnet-4.5',
            observedAt: baseTs + 20 * 60_000,
            costUsd: 8,
            tokens: { input: 80, output: 40 },
            summaryOnly: true,
          },
          {
            projectId: '/repo/legacy',
            provider: 'anthropic',
            model: 'claude-sonnet-4.5',
            observedAt: baseTs + 25 * 60_000,
            costUsd: 12,
            tokens: { input: 120, output: 60 },
            summaryOnly: true,
          },
        ],
        { cutoverTs },
      );
      expect(recReport.conflictCount).toBe(2);
      expect((await usageA.getSummary({ startTs: baseTs - 3600_000, endTs: cutoverTs + 3600_000 })).totals.costUsd).toBe(35);
      const pending = usageA.listReconciliation();
      expect(pending).toHaveLength(2);
      expect((await usageA.getCheckpoint()).pendingReconciliation).toBe(2);

      // 人工丢弃第一条（$8），接受第二条（$12）-> 总额变为 47 且同步到 B
      await usageA.resolveReconciliation(pending[0]!.id, 'discard');
      expect((await usageA.getSummary({ startTs: baseTs - 3600_000, endTs: cutoverTs + 3600_000 })).totals.costUsd).toBe(35);

      await usageA.resolveReconciliation(pending[1]!.id, 'accept');
      expect((await usageA.getSummary({ startTs: baseTs - 3600_000, endTs: cutoverTs + 3600_000 })).totals.costUsd).toBe(47);
      expect((await usageB.getSummary({ startTs: baseTs - 3600_000, endTs: cutoverTs + 3600_000 })).totals.costUsd).toBe(47);
      expect((await usageA.getCheckpoint()).pendingReconciliation).toBe(0);
    } finally {
      await usageA.close();
      await usageB.close();
    }
  });
});

describe('swarm usage · edge cases: same-hour handoff, unresolved settlement transition, multi-currency & HTTP routes', () => {
  it('preserves baseline on same-hour handoff, transitions unresolved -> settled with revision bump, converts currency deterministically, and serves HTTP control plane', async () => {
    const replicaHub = createTestReplicaHub();
    const networkHub = createTestNetworkHub();
    const baseTs = Date.UTC(2026, 11, 31, 16, 10, 0);

    const idA = makeIdentity('edge-a');
    const idB = makeIdentity('edge-b');
    const usageA = await createUsage(
      { network: networkHub.attach(idA), replica: replicaHub.attach(idA.instanceId), dataDir: makeDataDir('edge-a-') },
      { now: () => baseTs },
    );
    const usageB = await createUsage(
      { network: networkHub.attach(idB), replica: replicaHub.attach(idB.instanceId), dataDir: makeDataDir('edge-b-') },
      { now: () => baseTs + 10_000 },
    );

    try {
      const callerA: Caller = { principal: idA, signal: new AbortController().signal };

      // HTTP begin + unresolved -> 后续核账转 settled（CNY 7.25 = USD 1.00）
      const rBegin = await usageA.handle(
        new Request('http://local/api/yuri/swarm/usage/calls/begin', {
          method: 'POST',
          body: JSON.stringify({ requestId: 'cny-1', attemptId: '1', projectId: 'p1', sid: 's1', turnId: 't1', provider: 'deepseek', model: 'deepseek-r1', currency: 'CNY', observedAt: baseTs }),
        }),
        callerA,
      );
      expect(rBegin.status).toBe(200);

      const rUnres = await usageA.handle(
        new Request('http://local/api/yuri/swarm/usage/calls/settle', {
          method: 'POST',
          body: JSON.stringify({ requestId: 'cny-1', attemptId: '1', status: 'unresolved' }),
        }),
        callerA,
      );
      expect(rUnres.status).toBe(200);
      expect((await usageA.getSummary({ startTs: baseTs - 3600_000, endTs: baseTs + 3600_000 })).totals.unresolved).toBe(1);

      await usageA.settleCall({ requestId: 'cny-1', attemptId: '1', status: 'settled', costMicros: 7_250_000, currency: 'CNY', tokens: { input: 100, output: 50 } });
      const afterSettle = await usageA.getSummary({ startTs: baseTs - 3600_000, endTs: baseTs + 3600_000 });
      expect(afterSettle.totals.unresolved).toBe(0);
      expect(afterSettle.totals.costUsd).toBe(1);

      // 在同一个小时交接给 B，B 在同一小时同一维度再产生 CNY 14.50（$2.00）-> 合计精确 $3.00
      const bundle = await usageA.exportHandoff();
      await usageB.acceptHandoff(bundle);
      await usageB.beginCall({ requestId: 'cny-2', attemptId: '1', projectId: 'p1', sid: 's1', turnId: 't2', provider: 'deepseek', model: 'deepseek-r1', currency: 'CNY', observedAt: baseTs + 60_000 });
      const bSettled = await usageB.settleCall({ requestId: 'cny-2', attemptId: '1', status: 'settled', costMicros: 14_500_000, currency: 'CNY', tokens: { input: 200, output: 100 } });
      expect(bSettled.bucket?.revision).toBeGreaterThanOrEqual(3);

      const finalSum = await usageB.getSummary({ startTs: baseTs - 3600_000, endTs: baseTs + 3600_000 });
      expect(finalSum.totals.costUsd).toBe(3);
      expect(finalSum.totals.calls).toBe(2);
    } finally {
      await usageA.close();
      await usageB.close();
    }
  });

  it('F4: updates exitDeviceId on pending re-begin and settleCall after pre-dispatch failover without duplicate metering', async () => {
    const replicaHub = createTestReplicaHub();
    const networkHub = createTestNetworkHub();
    const baseTs = Date.UTC(2026, 11, 31, 17, 0, 0);
    const idB = makeIdentity('dev-b');
    const usageB = await createUsage(
      { network: networkHub.attach(idB), replica: replicaHub.attach(idB.instanceId), dataDir: makeDataDir('f4-b-') },
      { now: () => baseTs },
    );
    try {
      // Initial attempt starts targeting dev-a (which fails pre-dispatch)
      await usageB.beginCall({
        requestId: 'req-failover-1',
        attemptId: 'att-1',
        projectId: 'proj-f4',
        provider: 'work',
        model: 'work/synth-1',
        executorDeviceId: 'dev-b',
        exitDeviceId: 'dev-a',
        observedAt: baseTs,
      });

      // Pre-dispatch re-begin while still pending updates exitDeviceId without adding a duplicate row
      const pendingUpdated = await usageB.beginCall({
        requestId: 'req-failover-1',
        attemptId: 'att-1',
        projectId: 'proj-f4',
        provider: 'work',
        model: 'work/synth-1',
        executorDeviceId: 'dev-b',
        exitDeviceId: 'dev-c',
        observedAt: baseTs + 50,
      });
      expect(pendingUpdated.exitDeviceId).toBe('dev-c');

      // Settle with actual exitDeviceId dev-d (e.g. if switched inside remote tier) -> updates exitDeviceId, counts exactly once
      const settled = await usageB.settleCall({
        requestId: 'req-failover-1',
        attemptId: 'att-1',
        providerRequestId: 'prov-d-1',
        status: 'settled',
        exitDeviceId: 'dev-d',
        costMicros: 250,
        tokens: { input: 20, output: 10 },
        settledAt: baseTs + 100,
      });
      expect(settled.record.exitDeviceId).toBe('dev-d');
      expect(settled.deduplicated).toBe(false);

      // Re-settling with identical values must not duplicate calls or bump cost
      const resettled = await usageB.settleCall({
        requestId: 'req-failover-1',
        attemptId: 'att-1',
        providerRequestId: 'prov-d-1',
        status: 'settled',
        exitDeviceId: 'dev-d',
        costMicros: 250,
        tokens: { input: 20, output: 10 },
        settledAt: baseTs + 120,
      });
      expect(resettled.bucket).toBeNull();

      const calls = await usageB.listCalls({ projectId: 'proj-f4' });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        requestId: 'req-failover-1',
        attemptId: 'att-1',
        executorDeviceId: 'dev-b',
        exitDeviceId: 'dev-d',
        providerRequestId: 'prov-d-1',
        status: 'settled',
        costMicros: 250,
      });
      const summary = await usageB.getSummary({ startTs: baseTs - 3600_000, endTs: baseTs + 3600_000 });
      expect(summary.totals.calls).toBe(1);
      expect(summary.totals.costMicros).toBe(250);
    } finally {
      await usageB.close();
    }
  });
});
