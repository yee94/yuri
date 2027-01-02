import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Handler, Network } from './contracts.ts';
import { openDevicePolicies } from './permissions.ts';
import { testAccess } from './test-policies.ts';
import { isAllowedKnowledgeRoute, startFeatures } from './features.ts';
import { swarmRollout } from './rollout.ts';
import type { SwarmUsageFeature } from './usage/index.ts';

describe('YR11 independent rollout controls', () => {
  it('keeps default relay eligibility independent of route ranking and replica planning', () => {
    expect(swarmRollout({})).toEqual({ routingMode: 'observe', multiSource: true });
    expect(swarmRollout({ YURI_SWARM_ROUTING_MODE: 'adaptive', YURI_SWARM_MULTI_SOURCE: '0' }))
      .toEqual({ routingMode: 'adaptive', multiSource: false });
    expect(swarmRollout({ YURI_SWARM_ROUTING_MODE: 'off', YURI_SWARM_MULTI_SOURCE: '1' }))
      .toEqual({ routingMode: 'off', multiSource: true });
    expect(swarmRollout({ YURI_SWARM_ROUTING_MODE: 'unsupported' }).routingMode).toBe('observe');
  });
});

describe('knowledge service route whitelist', () => {
  it('allows existing knowledge endpoints plus mobile initialize and backfill routes', () => {
    expect(isAllowedKnowledgeRoute('GET', '/api/yuri/swarm/automation/knowledge/policy')).toBe(true);
    expect(isAllowedKnowledgeRoute('GET', '/api/yuri/swarm/automation/knowledge/model')).toBe(true);
    expect(isAllowedKnowledgeRoute('GET', '/api/yuri/swarm/automation/knowledge/runs')).toBe(true);
    expect(isAllowedKnowledgeRoute('GET', '/api/yuri/swarm/automation/knowledge/timeline')).toBe(true);
    expect(isAllowedKnowledgeRoute('GET', '/api/yuri/swarm/automation/knowledge/graph')).toBe(true);
    expect(isAllowedKnowledgeRoute('GET', '/api/yuri/swarm/automation/knowledge/memory/mem-1')).toBe(true);
    expect(isAllowedKnowledgeRoute('GET', '/api/yuri/swarm/automation/knowledge/matter/mat-1')).toBe(true);
    expect(isAllowedKnowledgeRoute('GET', '/api/yuri/swarm/automation/knowledge/summary/sum-1')).toBe(true);
    expect(isAllowedKnowledgeRoute('GET', '/api/yuri/swarm/automation/knowledge/backfills')).toBe(true);

    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/knowledge/policy')).toBe(true);
    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/knowledge/model')).toBe(true);
    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/knowledge/mutate')).toBe(true);
    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/knowledge/memory/mem-1/forget')).toBe(true);
    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/knowledge/memory/mem-1/restore')).toBe(true);
    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/knowledge/initialize')).toBe(true);
    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/knowledge/backfills/batch-1/pause')).toBe(true);
    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/knowledge/backfills/batch-1/resume')).toBe(true);
    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/knowledge/backfills/batch-1/cancel')).toBe(true);
  });

  it('rejects disallowed methods, unknown backfill actions, traversal segments, and non-knowledge paths', () => {
    expect(isAllowedKnowledgeRoute('GET', '/api/yuri/swarm/automation/knowledge/initialize')).toBe(false);
    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/knowledge/backfills')).toBe(false);
    expect(isAllowedKnowledgeRoute('GET', '/api/yuri/swarm/automation/knowledge/backfills/batch-1/pause')).toBe(false);
    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/knowledge/backfills/batch-1/delete')).toBe(false);
    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/knowledge/backfills//pause')).toBe(false);
    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/knowledge/backfills/../pause')).toBe(false);
    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/knowledge/backfills/%2e%2e/pause')).toBe(false);
    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/knowledge/backfills/a%2fb/pause')).toBe(false);
    expect(isAllowedKnowledgeRoute('DELETE', '/api/yuri/swarm/automation/knowledge/backfills/batch-1/cancel')).toBe(false);
    expect(isAllowedKnowledgeRoute('GET', '/api/yuri/swarm/automation/jobs')).toBe(false);
    expect(isAllowedKnowledgeRoute('POST', '/api/yuri/swarm/automation/jobs/backfill')).toBe(false);
  });
});

it.skipIf(!process.env.YURI_FOLIO_LIB_PATH)('serves a real local usage checkpoint and releases published services on shutdown', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'swarm-features-'));
  const published = new Set<string>();
  let knowledge!: Handler;
  const network: Network = {
    self: { issuerId: 'issuer', networkId: 'n', accountId: 'a', appId: 'yuri', deviceId: 'local', instanceId: 'server' },
    list: () => [],
    publish(name, _metadata, handler) {
      if (name === 'knowledge') knowledge = handler;
      if (published.has(name)) throw new Error('duplicate service');
      published.add(name);
      return () => { published.delete(name); };
    },
    request: async () => { throw new Error('no peers'); },
  };
  const access = testAccess('off');
  const policy = await openDevicePolicies(root, network, access);
  const signal = new AbortController().signal;
  try {
    let ledger!: SwarmUsageFeature | null;
    const features = await startFeatures(policy.network, root, signal, policy, {
      catalog: { isFirstDevice: () => true },
      setUsage: usage => { ledger = usage; },
    });
    try {
      expect(published.has('folio')).toBe(true);
      expect(published.has('usage')).toBe(true);
      const peer = { principal: { ...network.self, deviceId: 'phone', instanceId: 'mobile' }, signal };
      const send = (path: string) => knowledge(new Request(`http://local/api/yuri/swarm/automation/${path}`), peer);
      const switchMemory = (enabled: boolean) => knowledge(new Request('http://local/api/yuri/swarm/automation/knowledge/policy', {
        method: 'POST', body: JSON.stringify({ enabled }),
      }), peer);
      expect((await send('knowledge/policy')).status).toBe(200);
      expect((await switchMemory(true)).status).toBe(403);
      access.set('full');
      expect(await (await send('knowledge/policy')).json()).toEqual({ configured: false, enabled: false });
      expect(await (await switchMemory(true)).json()).toEqual({ configured: true, enabled: true });
      expect(await (await switchMemory(false)).json()).toEqual({ configured: true, enabled: false });
      expect((await send('jobs')).status).toBe(404);
      expect(await (await send('knowledge/runs')).json()).toMatchObject({ items: [], total: 0 });
      expect(await (await send('knowledge/model')).json()).toMatchObject({ selected: null, models: [] });
      expect(await (await send('knowledge/graph')).json()).toMatchObject({ items: [], edges: [], terms: [] });
      expect(await (await send('knowledge/timeline?type=all')).json()).toMatchObject({ items: [], total: 0 });
      access.set('off');
      expect((await switchMemory(true)).status).toBe(403);
      const localPolicy = await features.handle(new Request('http://local/api/yuri/swarm/automation/knowledge/policy'), { principal: network.self, signal });
      expect(await localPolicy.json()).toEqual({ configured: true, enabled: false });
      expect((await send('knowledge/timeline?type=all')).status).toBe(200);
      expect((await send('knowledge/graph')).status).toBe(200);
      expect((await send('knowledge/runs')).status).toBe(200);
      expect((await send('knowledge/model')).status).toBe(200);
      for (const name of ['catalog', 'workspace', 'session']) expect(published.has(name)).toBe(true);
      const page = await features.handle(new Request('http://local/api/yuri/swarm/catalog/page?collection=projects'), { principal: network.self, signal });
      expect(page.status).toBe(200);
      for (const name of ['config', 'provider', 'automation']) {
        const status = await features.handle(new Request(`http://local/api/yuri/swarm/${name}/status`), { principal: network.self, signal });
        expect(status.status).toBe(200);
      }
      const id = { requestId: 'request-1', attemptId: 'one' };
      await ledger!.beginCall({ ...id, provider: 'test', model: 'test-model' });
      await ledger!.settleCall({ ...id, status: 'settled', costMicros: 100 });
      const response = await features.handle(new Request('http://local/api/yuri/swarm/usage/checkpoint'), { principal: network.self, signal });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ledgerSet: expect.arrayContaining(['server']) });
      const trigger = await features.handle(new Request('http://local/api/yuri/swarm/sync/trigger', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      }), { principal: network.self, signal });
      expect(await trigger.json()).toMatchObject({ peersAttempted: 0, peersSucceeded: 0, state: 'offline' });
    } finally { await features.close(); }
    expect(published.size).toBe(0);
    expect(ledger).toBeNull();
  } finally {
    policy.close();
    await rm(root, { recursive: true, force: true });
  }
});
