import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { openSqliteDb } from '../../core/sqlite.ts';
import { openDevicePolicies } from './permissions.ts';
import { testAccess } from './test-policies.ts';
import type { Handler, Network } from './contracts.ts';

function channel() {
  const services = new Map<string, Handler>();
  const self = { issuerId: 'office', networkId: 'space', appId: 'yuri', accountId: 'A', instanceId: 'host', deviceId: 'workstation' };
  const network: Network = {
    self,
    list: () => [],
    request: () => { throw new Error('unexpected external request'); },
    publish(service, _metadata, handler) {
      services.set(service, handler);
      return () => { services.delete(service); };
    },
  };
  const call = (service: string, deviceId: string, accountId = 'A', operation = '/') => services.get(service)!(new Request(`http://service${operation}`), {
    principal: { ...self, deviceId, accountId, instanceId: `instance-${deviceId}` }, signal: new AbortController().signal,
  });
  return { network, call };
}

it('persists device profiles separately from grants and rejects invalid or stale writes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yuri-profiles-'));
  const { network } = channel();
  let store = await openDevicePolicies(root, network);
  try {
    const input = { deviceId: 'node', name: ' GPU Lab ', description: 'CUDA\r\nDocker', expectedRevision: 0 };
    expect(() => store.updateProfile({ ...input, name: 'x\ny' })).toThrow();
    expect(() => store.updateProfile({ ...input, description: 'x'.repeat(1001) })).toThrow();
    store.updateProfile({ ...input, access: 'full', allowedServices: ['desktop'] });
    store.close();
    store = await openDevicePolicies(root, network);
    expect(store.deviceProfile('node')).toEqual({ name: 'GPU Lab', description: 'CUDA\nDocker', revision: 1 });
    expect(store.read()).toBe('full');
    expect(() => store.updateProfile(input)).toThrow();
    expect(store.updateProfile({ ...input, name: '', description: '', expectedRevision: 1 })).toEqual({ name: '', description: '', revision: 2 });
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('preserves on-demand service discovery through the device policy boundary', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yuri-discovery-'));
  const { network } = channel();
  const requested: string[] = [];
  network.request = async (_eligible, _request, onRoute) => {
    onRoute?.('relay');
    return new Response(null, { headers: { 'x-transport': 'direct' } });
  };
  const policy = await openDevicePolicies(root, Object.assign(network, {
    async syncService(service: string) { requested.push(service); return []; },
  }));
  try {
    await policy.network.syncService?.('session');
    expect(requested).toEqual(['session']);
    const paths: string[] = [];
    await policy.network.request([], new Request('http://service/'), route => paths.push(route));
    expect(paths).toEqual(['relay']);
  } finally {
    policy.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('ignores obsolete peer grants across restarts and retains the saved host tier', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yuri-legacy-grants-'));
  const { network, call } = channel();
  const db = await openSqliteDb(path.join(root, 'permissions.sqlite'));
  db.exec(`CREATE TABLE grants(device_id TEXT PRIMARY KEY, access TEXT, services TEXT, revision INTEGER);
    INSERT INTO grants VALUES ('phone','off','[]',1),('laptop','full','["desktop"]',1)`);
  db.close();
  try {
    for (const tier of ['full', 'off'] as const) {
      const policy = await openDevicePolicies(root, network, testAccess(tier));
      try {
        for (const service of ['desktop', 'folio']) policy.network.publish(service, {}, async () => new Response());
        for (const id of ['phone', 'laptop']) {
          expect((await call('folio', id)).status).toBe(200);
          expect((await call('desktop', id)).status).toBe(tier === 'full' ? 200 : 403);
        }
      } finally { policy.close(); }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('applies the local tier to every peer while keeping replication and history available', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yuri-local-access-'));
  const { network, call } = channel();
  const access = testAccess();
  const policy = await openDevicePolicies(root, network, access);
  try {
    const services = ['catalog', 'folio', 'usage', 'knowledge', 'config', 'session', 'workspace', 'plugin', 'provider', 'worker', 'desktop', 'clipboard', 'node-update'];
    for (const name of [...services, 'fleet', 'unknown']) policy.network.publish(name, {}, async () => new Response('ok'));
    for (const name of services) expect((await call(name, 'phone')).status).toBe(200);
    expect((await call('unknown', 'phone')).status).toBe(403);
    expect((await call('folio', 'phone', 'B')).status).toBe(403);
    for (const tier of ['full', 'off', 'read-only', 'delegate', 'full'] as const) {
      access.set(tier);
      for (const peer of ['phone', 'other']) {
        const invoke = async (op: string) => (await call('fleet', peer, 'A', `/api/yuri/host/${op}`)).status;
        for (const name of ['catalog', 'folio', 'config', 'knowledge', 'usage']) expect((await call(name, peer, 'A', '/page')).status).toBe(200);
        expect((await call('session', peer, 'A', '/open')).status).toBe(200);
        for (const op of ['read', 'grep', 'profile']) expect(await invoke(op)).toBe(tier === 'off' ? 403 : 200);
        for (const op of ['write', 'edit', 'exec']) expect(await invoke(op)).toBe(tier === 'full' ? 200 : 403);
        expect(await invoke('unexpected')).toBe(403);
        const delegate = tier === 'delegate' || tier === 'full';
        expect(await invoke('delegate')).toBe(delegate ? 200 : 403);
        expect((await call('session', peer, 'A', '/command')).status).toBe(delegate ? 200 : 403);
        expect((await call('session', peer, 'A', '/attachment/sample')).status).toBe(delegate ? 200 : 403);
        expect((await call('catalog', peer, 'A', '/mutate')).status).toBe(tier === 'full' ? 200 : 403);
        expect((await call('desktop', peer)).status).toBe(tier === 'full' ? 200 : 403);
        expect((await call('workspace', peer, 'A', '/preview/channel')).status).toBe(tier === 'full' ? 200 : 403);
        expect((await call('workspace', peer, 'A', '/api/terminal/create')).status).toBe(tier === 'full' ? 200 : 403);
        expect((await call('workspace', peer, 'A', '/api/terminal/ws')).status).toBe(tier === 'full' ? 200 : 403);
        for (const route of ['/api/fs/write','/api/fs/rename','/api/fs/mkdir','/api/fs/delete','/api/voice/session',
          '/api/stt/transcribe','/api/tts/speak','/api/tts/say/speak','/api/dictation/tts/speak','/api/shell']) {
          expect((await call('workspace', peer, 'A', route)).status).toBe(tier === 'full' ? 200 : 403);
        }
        expect((await call('workspace', peer, 'A', '/api/fs/raw')).status).toBe(tier === 'off' ? 403 : 200);
      }
    }
  } finally {
    policy.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('revokes remote desktop streams on all peers without interrupting active synchronization', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yuri-revoke-'));
  const { network, call } = channel();
  const access = testAccess();
  const policy = await openDevicePolicies(root, network, access);
  try {
    let release!: () => void;
    const block = new Promise<void>(resolve => { release = resolve; });
    const calls: AbortSignal[] = [];
    policy.network.publish('folio', {}, async request => { calls.push(request.signal); await block; return new Response('data'); });
    policy.network.publish('desktop', {}, async request => {
      calls.push(request.signal);
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1])); } }));
    });
    const sync = call('folio', 'phone');
    const readers = await Promise.all(['phone', 'other'].map(async id => (await call('desktop', id)).body!.getReader()));
    for (const reader of readers) await reader.read();
    access.set('off');
    release();
    expect(calls.map(signal => signal.aborted)).toEqual([false, true, true]);
    for (const reader of readers) await expect(reader.read()).rejects.toThrow();
    expect(await (await sync).text()).toBe('data');
  } finally {
    policy.close();
    await rm(root, { recursive: true, force: true });
  }
});
