import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGatewayConfig } from '../../core/config.ts';
import { GatewayRouter, type RouteContext } from '../../core/router.ts';
import { openSqliteDb } from '../../core/sqlite.ts';
import { createRemoteClientStore } from '../auth/client-auth.ts';
import { createSettingsStore } from '../config/settings-store.ts';
import type { Caller, Handler, Identity, Mutation, Network, Offer, Replica } from '../swarm/contracts.ts';
import { createUsage, type SwarmAnalyticsMetaExtension } from '../swarm/usage/index.ts';
import { createOpsService } from './service.ts';
import { createUsageAnalyticsStore, type UsageAnalyticsProvider } from './usage-analytics.ts';
import type { WorkspaceConfigOpsRegistration } from '../workspace/index.ts';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createMinimalHub() {
  const scopes = new Map<string, Map<string, (string | null)[]>>();
  const vectors = new Map<string, Record<string, number>>();
  const listeners = new Set<(scope: string, keys: readonly string[]) => void>();
  const offers = new Map<string, { offer: Offer; handler: Handler }>();
  let seq = 0;

  const ensureScope = (scope: string) => {
    let table = scopes.get(scope);
    if (!table) {
      table = new Map();
      scopes.set(scope, table);
    }
    return table;
  };

  const replica = (actor: string): Replica => ({
    get: (scope, key) => ensureScope(scope).get(key) ?? [],
    *scan(scope, prefix) {
      for (const [k, v] of ensureScope(scope).entries()) {
        if (k.startsWith(prefix)) yield [k, v];
      }
    },
    async write(scope, changes: readonly Mutation[]) {
      const table = ensureScope(scope);
      const keys: string[] = [];
      for (const c of changes) {
        table.set(c.key, [c.value]);
        keys.push(c.key);
      }
      const vec = vectors.get(scope) ?? {};
      vec[actor] = (vec[actor] ?? 0) + 1;
      vectors.set(scope, vec);
      for (const l of listeners) l(scope, keys);
    },
    vector: (scope) => ({ ...(vectors.get(scope) ?? {}) }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });

  const network = (self: Identity): Network => ({
    self,
    list: (service) => [...offers.values()].map((o) => o.offer).filter((o) => o.service === service && o.expiresAt > Date.now()),
    publish(service, metadata, handler) {
      const id = `offer-${++seq}`;
      offers.set(id, {
        offer: { id, service, instanceId: self.instanceId, deviceId: self.deviceId, revision: String(seq), expiresAt: Date.now() + 60_000, metadata },
        handler,
      });
      return () => offers.delete(id);
    },
    async request(eligible, req) {
      for (const o of eligible) {
        const entry = offers.get(o.id);
        if (entry) {
          const caller: Caller = { principal: self, signal: req.signal };
          return entry.handler(req, caller);
        }
      }
      return new Response(null, { status: 503 });
    },
  });

  return { replica, network };
}

describe('ops usage-analytics · Slice 7: injected swarm source & standalone local analytics', () => {
  it('keeps standalone local OpenCode DB analytics working when no swarm source is bound', async () => {
    const dir = makeTempDir('ops-usage-local-');
    const opencodeDb = path.join(dir, 'opencode.db');
    const cacheDb = path.join(dir, 'cache.sqlite');
    const nowTs = Date.UTC(2026, 11, 31, 12, 0, 0);

    const db = await openSqliteDb(opencodeDb, { wal: false });
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT)');
    db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)');
    db.prepare('INSERT INTO session VALUES (?, ?)').run('s1', '/repo/work');
    const addMsg = (id: string, cost: number, ts: number) =>
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
        id,
        's1',
        ts,
        JSON.stringify({
          role: 'assistant',
          providerID: 'anthropic',
          modelID: 'claude-sonnet-4-5-20250929',
          cost,
          tokens: { input: 100, output: 50 },
          time: { created: ts, completed: ts + 10 },
        }),
      );
    addMsg('m-local-1', 3, nowTs - 1800_000);
    addMsg('m-local-2', 7, nowTs - 1200_000);
    db.close();

    const store = await createUsageAnalyticsStore({
      cacheDbPath: cacheDb,
      resolveSources: () => [opencodeDb],
      now: () => nowTs,
    });

    try {
      const data = await store.getAnalytics({ range: '7d', refresh: true });
      expect(data.summary.turns).toBe(2);
      expect(data.summary.costUsd).toBe(10);
      expect((data.meta as Record<string, unknown>).swarm).toBeUndefined();
      expect((data.meta as Record<string, unknown>).legacyMigrationPending).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('delegates to injected swarmUsage (initial or via setSwarmUsage) and returns UI-compatible UsageAnalyticsResponse', async () => {
    const hub = createMinimalHub();
    const nowTs = Date.UTC(2026, 11, 31, 16, 0, 0);
    const idA: Identity = { issuerId: 'i', accountId: 'acc', networkId: 'net', appId: 'yuri', deviceId: 'd-a', instanceId: 'inst-a' };
    const idB: Identity = { issuerId: 'i', accountId: 'acc', networkId: 'net', appId: 'yuri', deviceId: 'd-b', instanceId: 'inst-b' };

    const usageA = await createUsage(
      { network: hub.network(idA), replica: hub.replica(idA.instanceId), dataDir: makeTempDir('ops-swarm-a-') },
      { now: () => nowTs, tzOffsetMinutes: -480 },
    );
    const usageB = await createUsage(
      { network: hub.network(idB), replica: hub.replica(idB.instanceId), dataDir: makeTempDir('ops-swarm-b-') },
      { now: () => nowTs, tzOffsetMinutes: -480 },
    );

    const store = await createUsageAnalyticsStore({
      cacheDbPath: path.join(makeTempDir('ops-cache-'), 'cache.sqlite'),
      resolveSources: () => [],
      now: () => nowTs,
    });

    try {
      // 昨天同期有一笔消费（验证 24h previousPeriod.hourly）
      await usageA.beginCall({ requestId: 'prev-1', attemptId: '1', projectId: '/repo/a', sid: 's-prev', turnId: 't-prev', provider: 'anthropic', model: 'claude-sonnet-4.5', observedAt: nowTs - 30 * 3600_000 });
      await usageA.settleCall({ requestId: 'prev-1', attemptId: '1', status: 'settled', costUsd: 4, tokens: { input: 100, output: 50 } });

      // 今天两台设备各有一笔消费
      await usageA.beginCall({ requestId: 'cur-a', attemptId: '1', projectId: '/repo/a', sid: 's-a', turnId: 't-a', provider: 'anthropic', model: 'claude-sonnet-4.5', observedAt: nowTs - 1800_000 });
      await usageA.settleCall({ requestId: 'cur-a', attemptId: '1', status: 'settled', costUsd: 10, tokens: { input: 200, output: 100 } });

      await usageB.beginCall({ requestId: 'cur-b', attemptId: '1', projectId: '/repo/b', sid: 's-b', turnId: 't-b', provider: 'openai', model: 'gpt-5', observedAt: nowTs - 1200_000 });
      await usageB.settleCall({ requestId: 'cur-b', attemptId: '1', status: 'settled', costUsd: 6, tokens: { input: 150, output: 50 } });

      // 动态注入真实 swarmUsage 数据源
      store.setSwarmUsage(usageA);

      const analytics = await store.getAnalytics({ range: '24h', groupBy: 'provider', tzOffsetMinutes: -480 });
      // 验证原 UI UsageAnalyticsResponse 全部关键字段
      expect(analytics.summary).toMatchObject({
        costUsd: 16,
        totalTokens: 500,
        sessions: 2,
        turns: 2,
        errors: 0,
      });
      expect(analytics.previousPeriod?.hourly).toHaveLength(24);
      expect(analytics.previousPeriod?.costUsd).toBe(4);
      expect(analytics.providers.map((p) => p.id).sort()).toEqual(['claude', 'openai']);
      expect(analytics.models).toHaveLength(2);
      expect(analytics.projects).toHaveLength(2);
      expect(analytics.heatmap.length).toBeGreaterThan(300);
      expect(analytics.availableFilters.providers).toHaveLength(2);
      const swarmMeta = (analytics.meta as { swarm?: SwarmAnalyticsMetaExtension }).swarm;
      expect(swarmMeta?.checkpoint.ledgerSet).toEqual(['inst-a', 'inst-b']);
      expect(swarmMeta?.checkpoint.complete).toBe(true);
    } finally {
      store.close();
      await usageA.close();
      await usageB.close();
    }
  });
});

describe('ops/service.ts · /api/usage/analytics owner gating, in-flight account change guard & authoritative swarm ledger', () => {
  async function createHarness(options: { nowTs: number; legacyMessages?: Array<{ id: string; cost: number; ts: number }> }) {
    const root = makeTempDir('ops-svc-usage-');
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const opencodeDb = path.join(root, 'opencode.db');
    const hasLegacy = Boolean(options.legacyMessages?.length);
    if (hasLegacy) {
      const db = await openSqliteDb(opencodeDb, { wal: false });
      db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT)');
      db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)');
      db.prepare('INSERT INTO session VALUES (?, ?)').run('s-local', '/repo/local');
      for (const m of options.legacyMessages!) {
        db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(
          m.id,
          's-local',
          m.ts,
          JSON.stringify({
            role: 'assistant',
            providerID: 'anthropic',
            modelID: 'claude-sonnet-4-5-20250929',
            cost: m.cost,
            tokens: { input: 100, output: 50 },
            time: { created: m.ts, completed: m.ts + 10 },
          }),
        );
      }
      db.close();
    }

    const config = buildGatewayConfig({ dataDir, host: '127.0.0.1', port: 0, runtime: 'desktop' });
    const settings = createSettingsStore(config);
    const ops = createOpsService({
      config,
      settings,
      usageSources: () => (hasLegacy ? [opencodeDb] : []),
    });

    const router = new GatewayRouter();
    let currentAuth: RouteContext['auth'] | undefined;
    router.use((ctx, next) => next({ ...ctx, auth: currentAuth }));
    ops.register(router);

    const request = async (
      urlPath: string,
      auth: RouteContext['auth'] | undefined,
      headers?: Record<string, string>,
    ) => {
      currentAuth = auth;
      const req = new Request(`http://127.0.0.1${urlPath}`, { method: 'GET', headers });
      const res = await Effect.runPromise(router.handle(req));
      const data = await res.json();
      return { status: res.status, headers: res.headers, data };
    };

    return { root, dataDir, opencodeDb, ops, request };
  }

  it('exposes synchronous ops.setSwarmUsage, allows only local owner to read account analytics, and never leaks to legacy pairing/relay/mobile clients', async () => {
    const nowTs = Date.now();
    const harness = await createHarness({
      nowTs,
      legacyMessages: [{ id: 'local-1', cost: 4, ts: nowTs - 600_000 }],
    });
    const hub = createMinimalHub();
    const idA: Identity = { issuerId: 'i', accountId: 'acc-1', networkId: 'net-1', appId: 'yuri', deviceId: 'dev-a', instanceId: 'inst-a' };
    const idB: Identity = { issuerId: 'i', accountId: 'acc-1', networkId: 'net-1', appId: 'yuri', deviceId: 'dev-b', instanceId: 'inst-b' };

    const usageA = await createUsage(
      { network: hub.network(idA), replica: hub.replica(idA.instanceId), dataDir: makeTempDir('svc-swarm-a-') },
      { now: () => nowTs },
    );
    const usageB = await createUsage(
      { network: hub.network(idB), replica: hub.replica(idB.instanceId), dataDir: makeTempDir('svc-swarm-b-') },
      { now: () => nowTs },
    );

    try {
      // 准备客户端凭据表（验证 desktop-local / password desktop owner vs revoked / mobile / pairing 非 owner）
      const clientStore = createRemoteClientStore(path.join(harness.dataDir, 'remote-clients.json'));
      const desktopOwner = await clientStore.createClient({ label: 'Mac Desktop', clientKind: 'desktop-local', authMethod: 'password', usesRelay: false });
      const sshDesktopOwner = await clientStore.createClient({ label: 'SSH Desktop', clientKind: 'desktop', authMethod: 'password', usesRelay: false });
      const revokedDesktop = await clientStore.createClient({ label: 'Revoked Desktop', clientKind: 'desktop-local', authMethod: 'password', usesRelay: false });
      await clientStore.revoke(revokedDesktop.client.id);
      const mobileClient = await clientStore.createClient({ label: 'Phone', clientKind: 'mobile', authMethod: 'password', usesRelay: false });
      const pairedClient = await clientStore.createClient({ label: 'Old Paired', clientKind: 'mobile', authMethod: 'pairing', usesRelay: true });

      // 验证 workspaceReg.ops.setSwarmUsage 静态契约签名存在且为同步方法
      const setterCheck: WorkspaceConfigOpsRegistration['ops']['setSwarmUsage'] = harness.ops.setSwarmUsage;
      expect(typeof setterCheck).toBe('function');

      // 新账本在设备 A 产生 $4 实时消费、设备 B 产生 $20 账户消费 -> 蜂群账户总计 $24
      await usageA.beginCall({ requestId: 'a-1', attemptId: '1', projectId: '/repo/a', sid: 's-a', turnId: 't-a', provider: 'anthropic', model: 'claude-sonnet-4.5', observedAt: nowTs - 400_000 });
      await usageA.settleCall({ requestId: 'a-1', attemptId: '1', status: 'settled', costUsd: 4, tokens: { input: 100, output: 50 } });
      await usageB.beginCall({ requestId: 'b-1', attemptId: '1', projectId: '/repo/b', sid: 's-b', turnId: 't-b', provider: 'openai', model: 'gpt-5', observedAt: nowTs - 300_000 });
      await usageB.settleCall({ requestId: 'b-1', attemptId: '1', status: 'settled', costUsd: 20, tokens: { input: 200, output: 100 } });

      // 同步绑定（返回值非 Promise）
      const bindRet = harness.ops.setSwarmUsage(usageA);
      expect(bindRet).toBeUndefined();

      // 1. 本机 loopback owner -> 看到账户统计 $24
      const loopbackRes = await harness.request('/api/usage/analytics?range=7d&refresh=1', { authenticated: true, method: 'loopback' });
      expect(loopbackRes.status).toBe(200);
      expect(loopbackRes.data.summary.costUsd).toBe(24);
      expect(loopbackRes.data.meta.swarm.checkpoint.ledgerSet).toEqual(['inst-a', 'inst-b']);

      // 2. cookie UI owner -> 看到账户统计 $24
      const cookieRes = await harness.request('/api/usage/analytics?range=7d', { authenticated: true, method: 'cookie' });
      expect(cookieRes.data.summary.costUsd).toBe(24);

      // 3. desktop-local 与 password desktop bearer owner -> 看到账户统计 $24；已撤销 desktop-local -> 拒绝账户统计
      const desktopRes = await harness.request('/api/usage/analytics?range=7d', {
        authenticated: true,
        method: 'bearer',
        clientId: desktopOwner.client.id,
        usesRelay: false,
      });
      expect(desktopRes.data.summary.costUsd).toBe(24);

      const sshDesktopRes = await harness.request('/api/usage/analytics?range=7d', {
        authenticated: true,
        method: 'bearer',
        clientId: sshDesktopOwner.client.id,
        usesRelay: false,
      });
      expect(sshDesktopRes.data.summary.costUsd).toBe(24);

      const revokedRes = await harness.request('/api/usage/analytics?range=7d', {
        authenticated: true,
        method: 'bearer',
        clientId: revokedDesktop.client.id,
        usesRelay: false,
      });
      expect(revokedRes.data.summary.costUsd).toBe(4);
      expect(revokedRes.data.meta.swarm).toBeUndefined();

      // 4. 旧配对 (method: 'pairing') -> 绝不泄露跨机账户统计，只能看本机 $4 且无 meta.swarm
      const pairingRes = await harness.request('/api/usage/analytics?range=7d', {
        authenticated: true,
        method: 'pairing',
        clientId: pairedClient.client.id,
        usesRelay: true,
      });
      expect(pairingRes.status).toBe(200);
      expect(pairingRes.data.summary.costUsd).toBe(4);
      expect(pairingRes.data.meta.swarm).toBeUndefined();

      // 5. 经旧 Relay 转发（即使 cookie/loopback 也带 x-yuri-relay-connection 头）-> 绝不泄露账户统计
      const relayRes = await harness.request(
        '/api/usage/analytics?range=7d',
        { authenticated: true, method: 'cookie' },
        { 'x-yuri-relay-connection': 'conn_old_relay' },
      );
      expect(relayRes.data.summary.costUsd).toBe(4);
      expect(relayRes.data.meta.swarm).toBeUndefined();

      // 6. 非 desktop 的 mobile bearer / url-token / none -> 不泄露账户统计
      const mobileRes = await harness.request('/api/usage/analytics?range=7d', {
        authenticated: true,
        method: 'bearer',
        clientId: mobileClient.client.id,
        usesRelay: false,
      });
      expect(mobileRes.data.summary.costUsd).toBe(4);
      expect(mobileRes.data.meta.swarm).toBeUndefined();

      const urlTokenRes = await harness.request('/api/usage/analytics?range=7d', { authenticated: true, method: 'url-token' });
      expect(urlTokenRes.data.summary.costUsd).toBe(4);
      expect(urlTokenRes.data.meta.swarm).toBeUndefined();

      // 7. 同步清理 setSwarmUsage(null) 后，本机 owner 回到纯本机统计 $4 且无 meta.swarm
      harness.ops.setSwarmUsage(null);
      const afterClear = await harness.request('/api/usage/analytics?range=7d&refresh=1', { authenticated: true, method: 'loopback' });
      expect(afterClear.data.summary.costUsd).toBe(4);
      expect(afterClear.data.meta.swarm).toBeUndefined();
    } finally {
      await harness.ops.close();
      await usageA.close();
      await usageB.close();
    }
  });

  it('aborts and rejects in-flight owner analytics read when account binding changes or clears', async () => {
    const nowTs = Date.now();
    const harness = await createHarness({ nowTs });

    let releaseSlowRead!: () => void;
    let enteredSlowRead!: () => void;
    const slowEntered = new Promise<void>((resolve) => { enteredSlowRead = resolve; });

    const slowProviderA: UsageAnalyticsProvider = {
      async getAnalytics() {
        enteredSlowRead();
        await new Promise<void>((resolve) => { releaseSlowRead = resolve; });
        return {
          summary: {
            costUsd: 999, totalTokens: 1000, inputTokens: 600, outputTokens: 400, reasoningTokens: 0,
            cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0, sessions: 1, turns: 1, errors: 0,
            avgTokensPerTurn: 1000, avgCostPerSession: 999, activeDays: 1, currentStreakDays: 1, longestStreakDays: 1,
          },
          previousPeriod: null,
          series: [],
          buckets: [],
          providers: [],
          models: [],
          projects: [],
          heatmap: [],
          availableFilters: { providers: [], models: [], projects: [] },
          meta: {
            range: '7d', groupBy: 'provider', bucketGranularity: 'day', startTs: nowTs - 86400_000, endTs: nowTs,
            sourcesCount: 1, lastSyncedAt: nowTs, backfilling: false, backfillEarliestTs: null, emptyReason: null,
            generatedAt: nowTs,
          },
        };
      },
    };

    const fastProviderB: UsageAnalyticsProvider = {
      async getAnalytics() {
        return {
          summary: {
            costUsd: 42, totalTokens: 100, inputTokens: 60, outputTokens: 40, reasoningTokens: 0,
            cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0, sessions: 1, turns: 1, errors: 0,
            avgTokensPerTurn: 100, avgCostPerSession: 42, activeDays: 1, currentStreakDays: 1, longestStreakDays: 1,
          },
          previousPeriod: null,
          series: [],
          buckets: [],
          providers: [],
          models: [],
          projects: [],
          heatmap: [],
          availableFilters: { providers: [], models: [], projects: [] },
          meta: {
            range: '7d', groupBy: 'provider', bucketGranularity: 'day', startTs: nowTs - 86400_000, endTs: nowTs,
            sourcesCount: 1, lastSyncedAt: nowTs, backfilling: false, backfillEarliestTs: null, emptyReason: null,
            generatedAt: nowTs,
          },
        };
      },
    };

    try {
      harness.ops.setSwarmUsage(slowProviderA);

      // 发起在途读
      const inFlight = harness.request('/api/usage/analytics?range=7d', { authenticated: true, method: 'loopback' });
      await slowEntered;

      // 在途期间切换账号到 B -> 旧在途读必须立刻被阻止（409），绝不返回旧账号的 999
      harness.ops.setSwarmUsage(fastProviderB);
      const blocked = await inFlight;
      expect(blocked.status).toBe(409);
      expect(blocked.data.code).toBe('account_changed');
      expect(JSON.stringify(blocked.data)).not.toContain('999');

      // 释放旧 promise 确认无未捕获异常
      releaseSlowRead();

      // 新请求正常读到账号 B 的 42
      const nextRead = await harness.request('/api/usage/analytics?range=7d', { authenticated: true, method: 'loopback' });
      expect(nextRead.status).toBe(200);
      expect(nextRead.data.summary.costUsd).toBe(42);

      // 再次发起在途读，期间登出清理 setSwarmUsage(null) -> 同样立刻阻止返回 409
      let releaseSlow2!: () => void;
      let enteredSlow2!: () => void;
      const slow2Entered = new Promise<void>((resolve) => { enteredSlow2 = resolve; });
      const slowProvider2: UsageAnalyticsProvider = {
        async getAnalytics() {
          enteredSlow2();
          await new Promise<void>((resolve) => { releaseSlow2 = resolve; });
          return fastProviderB.getAnalytics();
        },
      };
      harness.ops.setSwarmUsage(slowProvider2);
      const inFlightLogout = harness.request('/api/usage/analytics?range=7d', { authenticated: true, method: 'loopback' });
      await slow2Entered;
      harness.ops.setSwarmUsage(null);
      const blockedLogout = await inFlightLogout;
      expect(blockedLogout.status).toBe(409);
      expect(blockedLogout.data.code).toBe('account_changed');
      releaseSlow2();
    } finally {
      await harness.ops.close();
    }
  });

  it('treats the new swarm ledger as authoritative without falling back to legacy OpenCode DB or setting legacyMigrationPending, while standalone local analytics stays intact', async () => {
    const nowTs = Date.now();
    const harness = await createHarness({
      nowTs,
      legacyMessages: [
        { id: 'hist-1', cost: 18, ts: nowTs - 3600_000 },
        { id: 'hist-2', cost: 12, ts: nowTs - 1800_000 },
      ],
    });
    const hub = createMinimalHub();
    const idA: Identity = { issuerId: 'i', accountId: 'acc-1', networkId: 'net-1', appId: 'yuri', deviceId: 'dev-a', instanceId: 'inst-a' };
    const idB: Identity = { issuerId: 'i', accountId: 'acc-1', networkId: 'net-1', appId: 'yuri', deviceId: 'dev-b', instanceId: 'inst-b' };

    const usageA = await createUsage(
      { network: hub.network(idA), replica: hub.replica(idA.instanceId), dataDir: makeTempDir('auth-new-a-') },
      { now: () => nowTs },
    );
    const usageB = await createUsage(
      { network: hub.network(idB), replica: hub.replica(idB.instanceId), dataDir: makeTempDir('auth-new-b-') },
      { now: () => nowTs },
    );

    try {
      // 未绑定蜂群时，独立本机统计正常返回 $30
      const standalone = await harness.request('/api/usage/analytics?range=7d&refresh=1', { authenticated: true, method: 'loopback' });
      expect(standalone.status).toBe(200);
      expect(standalone.data.summary.costUsd).toBe(30);
      expect(standalone.data.summary.turns).toBe(2);

      // 绑定全新的空蜂群新账本 -> 以新账本为权威，绝不回退旧 OpenCode DB，不设置 legacyMigrationPending
      harness.ops.setSwarmUsage(usageA);
      const emptySwarm = await harness.request('/api/usage/analytics?range=7d&refresh=1', { authenticated: true, method: 'loopback' });
      expect(emptySwarm.status).toBe(200);
      expect(emptySwarm.data.summary.costUsd).toBe(0);
      expect(emptySwarm.data.summary.turns).toBe(0);
      expect(emptySwarm.data.meta.emptyReason).toBe('no_usage_in_range');
      expect(emptySwarm.data.meta.legacyMigrationPending).toBeUndefined();
      expect(emptySwarm.data.meta.swarm.sourceKind).toBe('swarm_managed');

      // 远端设备 B 在新账本产生 $15 实时消费 -> 直接反映新账本 $15（不混入旧库 $30）
      await usageB.beginCall({ requestId: 'b-live', attemptId: '1', projectId: '/repo/b', sid: 's-b', turnId: 't-b', provider: 'openai', model: 'gpt-5', observedAt: nowTs - 60_000 });
      await usageB.settleCall({ requestId: 'b-live', attemptId: '1', status: 'settled', costUsd: 15, tokens: { input: 100, output: 50 } });

      const liveSwarm = await harness.request('/api/usage/analytics?range=7d&refresh=1', { authenticated: true, method: 'loopback' });
      expect(liveSwarm.status).toBe(200);
      expect(liveSwarm.data.summary.costUsd).toBe(15);
      expect(liveSwarm.data.meta.legacyMigrationPending).toBeUndefined();
      expect(liveSwarm.data.meta.swarm.checkpoint.ledgerSet).toEqual(['inst-b']);

      // 解绑蜂群后，独立本机统计仍完整保留 $30（真实旧数据从未被删除或篡改）
      harness.ops.setSwarmUsage(null);
      const backToLocal = await harness.request('/api/usage/analytics?range=7d&refresh=1', { authenticated: true, method: 'loopback' });
      expect(backToLocal.status).toBe(200);
      expect(backToLocal.data.summary.costUsd).toBe(30);
      expect(backToLocal.data.meta.swarm).toBeUndefined();
    } finally {
      await harness.ops.close();
      await usageA.close();
      await usageB.close();
    }
  });
});
