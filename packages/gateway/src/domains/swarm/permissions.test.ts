import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { openDevicePolicies } from './permissions.ts';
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
    expect(store.read('node')).toEqual({ access: 'off', allowedServices: ['catalog', 'folio'], policyRevision: 0 });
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

it('checks the fleet operation against both device and host policy, independently of catalog access', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yuri-fleet-'));
  const { network, call } = channel();
  let ceiling: 'full' | 'read-only' = 'full';
  const policy = await openDevicePolicies(root, network, async () => ceiling);
  try {
    policy.network.publish('fleet', {}, async () => new Response('allowed'));
    const invoke = async (op: string) => (await call('fleet', 'phone', 'A', `/api/yuri/host/${op}`)).status;
    expect(await invoke('profile')).toBe(403);
    const grant = { deviceId: 'phone', allowedServices: [] };
    policy.update({ ...grant, access: 'delegate', expectedRevision: 0 });
    expect(await invoke('profile')).toBe(200);
    expect(await invoke('delegate')).toBe(200);
    expect(await invoke('exec')).toBe(403);
    expect(await invoke('read')).toBe(403);
    policy.update({ ...grant, access: 'full', expectedRevision: 1 });
    expect(await invoke('exec')).toBe(200);
    expect(await invoke('unexpected')).toBe(403);
    ceiling = 'read-only';
    expect(await invoke('delegate')).toBe(403);
    expect(await invoke('profile')).toBe(200);
  } finally {
    policy.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('enforces receiver-owned grants on published services and persists only explicitly approved changes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yuri-device-policy-'));
  const { network, call } = channel();
  const policy = await openDevicePolicies(root, network);
  try {
    const serve = async () => new Response('available');
    policy.network.publish('catalog', {}, serve);
    policy.network.publish('provider', {}, serve);
    policy.network.publish('folio', {}, serve);
    policy.network.publish('session', {}, serve);
    expect((await call('catalog', 'phone', 'A', '/page')).status).toBe(200);
    expect((await call('catalog', 'phone', 'A', '/tasks')).status).toBe(200);
    expect((await call('catalog', 'phone', 'A', '/tasks/command')).status).toBe(403);
    expect((await call('catalog', 'phone', 'A', '/mutate')).status).toBe(403);
    expect((await call('folio', 'phone')).status).toBe(200);
    expect((await call('session', 'phone')).status).toBe(403);
    policy.update({ deviceId: 'blocked', expectedRevision: 0, access: 'off', allowedServices: [] });
    expect((await call('catalog', 'phone', 'B')).status).toBe(403);
    expect((await call('provider', 'phone')).status).toBe(403);
    const grant = { deviceId: 'phone', expectedRevision: 0, access: 'off', allowedServices: ['catalog', 'provider'] };
    const changes: string[] = [];
    const unsubscribe = policy.onChange((id, previous, next) => changes.push(`${id}:${previous.policyRevision}:${next.policyRevision}`));
    expect(policy.update(grant)).toMatchObject({ policyRevision: 1 });
    expect((await call('provider', 'phone')).status).toBe(200);
    expect((await call('provider', 'other')).status).toBe(403);
    expect(() => policy.update(grant)).toThrow();
    expect(changes).toEqual(['phone:0:1']);
    unsubscribe();
    policy.close();
    const restored = await openDevicePolicies(root, network);
    try {
      expect(restored.read('phone')).toEqual({ access: 'off', allowedServices: ['catalog', 'provider'], policyRevision: 1 });
      expect(restored.read('blocked').allowedServices).toEqual([]);
      expect(() => restored.update({ ...grant, expectedRevision: 1, allowedServices: ['arbitrary'] })).toThrow();
      expect(() => restored.update({ ...grant, expectedRevision: 1, allowedServices: ['clipboard'] })).toThrow();
      restored.update({ ...grant, expectedRevision: 1, allowedServices: ['desktop', 'clipboard'] });
      restored.update({ ...grant, expectedRevision: 2, allowedServices: [] });
      expect(restored.update({ ...grant, expectedRevision: 3, allowedServices: ['desktop'] }).allowedServices).toEqual(['desktop']);
    } finally { restored.close(); }
  } finally {
    policy.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('interrupts running calls on a downgrade and rejects the late result without affecting other devices', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yuri-revoke-'));
  const { network, call } = channel();
  const policy = await openDevicePolicies(root, network);
  try {
    let release!: () => void;
    const block = new Promise<void>(resolve => { release = resolve; });
    const calls = new Map<string, AbortSignal>();
    policy.network.publish('catalog', {}, async (request, { principal }) => {
      calls.set(principal.deviceId, request.signal);
      await block;
      return new Response('private');
    });
    for (const deviceId of ['phone', 'other']) {
      policy.update({ deviceId, expectedRevision: 0, access: 'off', allowedServices: ['catalog'] });
    }
    const phone = call('catalog', 'phone');
    const other = call('catalog', 'other');
    policy.update({ deviceId: 'phone', expectedRevision: 1, access: 'off', allowedServices: [] });
    release();
    expect(calls.get('phone')?.aborted).toBe(true);
    expect(calls.get('other')?.aborted).toBe(false);
    expect((await phone).status).toBe(403);
    expect((await other).status).toBe(200);
  } finally {
    policy.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('cancels an already open body only when its service grant is removed', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'yuri-stream-'));
  const { network, call } = channel();
  const policy = await openDevicePolicies(root, network);
  try {
    let cancelled = false;
    policy.network.publish('session', {}, async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
      cancel() { cancelled = true; },
    })));
    const grant = { deviceId: 'phone', access: 'off', allowedServices: ['session'] };
    policy.update({ ...grant, expectedRevision: 0 });
    const reader = (await call('session', 'phone')).body!.getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([1]));
    policy.update({ ...grant, expectedRevision: 1, access: 'full' });
    expect(cancelled).toBe(false);
    policy.update({ ...grant, expectedRevision: 2, allowedServices: [] });
    expect(cancelled).toBe(true);
    await expect(reader.read()).rejects.toThrow();
  } finally {
    policy.close();
    await rm(root, { recursive: true, force: true });
  }
});
