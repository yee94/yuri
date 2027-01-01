import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { Network } from './contracts.ts';
import { createSwarmService } from './service.ts';

it('re-reads status when background approval activates the first workspace during an anonymous read', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'swarm-approval-'));
  const network: Network = {
    self: { issuerId: 'issuer', networkId: 'n', accountId: 'a', appId: 'yuri', deviceId: 'local', instanceId: 'server' },
    list: () => [], publish: () => () => {}, request: async () => new Response(),
  };
  let notify!: (event: { network: Network | null }) => void;
  let reads = 0;
  const service = createSwarmService(root, {
    ready: async () => {}, getNetwork: () => null,
    async status() {
      if (++reads === 1) {
        notify({ network });
        return { connected: false, available: true, devices: [] };
      }
      return { connected: true, available: true, self: network.self, devices: [] };
    },
    onIdentityChange(listener) { notify = listener; return () => {}; },
    handleHttp: async () => new Response(), close: async () => {},
  }, async () => ({ handle: async () => new Response(), close() {} }));
  try {
    const response = await service.handle(new Request('http://local/api/yuri/swarm/status'));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ connected: true, workspaceReady: true, mirrorReady: false, self: network.self });
    expect(reads).toBe(2);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('restores the verified device, restricts grants to members and closes the workspace on logout', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'swarm-restore-'));
  const self = { issuerId: 'issuer', networkId: 'n', accountId: 'a', appId: 'yuri', deviceId: 'local', instanceId: 'server' };
  let servingInstance = 'other';
  let merged = false;
  let peer: { deviceId: string; services: string[]; online: boolean } = { deviceId: 'mobile', services: [], online: true };
  let network: Network | null = { self, list: service => service === 'catalog' ? [{
    service, id: 'mirror', deviceId: self.deviceId, instanceId: servingInstance, revision: '1',
    expiresAt: Date.now() + 10000, metadata: { mirrorReady: true },
  }] : [], publish: () => () => {}, request: async () => new Response() };
  const closed: string[] = [];
  let offline = false;
  let notify!: (event: { network: Network | null }) => void;
  const service = createSwarmService(root, {
    ready: async () => {}, getNetwork: () => network,
    status: async () => ({ available: true, connected: !!network, self: network?.self, reason: offline ? 'offline_direct' : undefined,
      devices: network ? [peer] : [] }),
    onIdentityChange(listener) { notify = listener; return () => closed.push('subscription'); },
    async handleHttp() { network = null; notify({ network }); return Response.json({ signedOut: true }); },
    async close() { closed.push('network'); },
  }, async () => ({ isMirrorReady: () => merged, handle: async () => Response.json({ available: true }), close() { closed.push('features'); } }));
  const send = (name: string, method = 'GET', data?: unknown) => service.handle(new Request(`http://local/api/yuri/swarm/${name}`, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  }));
  try {
    expect(await (await send('status')).json()).toMatchObject({ connected: true, workspaceReady: true, mirrorReady: false });
    servingInstance = self.instanceId;
    expect(await (await send('status')).json()).toMatchObject({ workspaceReady: true, mirrorReady: false });
    merged = true;
    expect(await (await send('status')).json()).toMatchObject({ workspaceReady: true, mirrorReady: true });
    expect((await (await send('status')).json()).devices[0]).not.toHaveProperty('mirrorReady');
    peer = { deviceId: 'peer', services: ['folio', 'session'], online: true };
    expect((await (await send('status')).json()).devices[0].mirrorReady).toBe(false);
    peer = { deviceId: self.deviceId, services: ['folio'], online: true };
    expect((await (await send('status')).json()).devices[0].mirrorReady).toBe(true);
    peer = { deviceId: 'mobile', services: [], online: true };
    const update = (deviceId: string) => send('permissions', 'PATCH', { deviceId, access: 'off', allowedServices: ['catalog'], expectedRevision: 0 });
    expect((await update('unknown')).status).toBe(403);
    offline = true;
    expect((await update('mobile')).status).toBe(403);
    offline = false;
    expect((await update('mobile')).status).toBe(200);
    const profile = { deviceId: 'mobile', name: 'GPU 机器', description: '双卡 4090', expectedRevision: 0 };
    expect((await send('device-profile', 'PATCH', { ...profile, deviceId: 'unknown' })).status).toBe(403);
    expect(await (await send('device-profile', 'PATCH', profile)).json()).toEqual({ name: profile.name, description: profile.description, revision: 1 });
    await expect(send('device-profile', 'PATCH', profile)).rejects.toMatchObject({ status: 409 });
    expect(await (await send('status')).json()).toMatchObject({ devices: [{ fleetProfile: { name: profile.name, description: profile.description } }] });
    expect(await (await send('status')).json()).toMatchObject({ devices: [{ deviceId: 'mobile', allowedServices: ['catalog'], policyRevision: 1 }] });
    expect((await send('catalog/page')).status).toBe(200);
    expect((await send('account/signOut', 'POST', {})).status).toBe(200);
    expect(closed).toEqual(['features']);
    expect((await send('catalog/page')).status).toBe(503);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
  expect(closed).toEqual(['features', 'subscription', 'network']);
});

it('reports a confirmed revocation during status refresh without returning the retired device list', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'swarm-revoke-'));
  const network: Network = {
    self: { issuerId: 'issuer', networkId: 'n', accountId: 'a', appId: 'yuri', deviceId: 'local', instanceId: 'server' },
    list: () => [], publish: () => () => {}, request: async () => new Response(),
  };
  let notify!: (event: { network: Network | null }) => void;
  const service = createSwarmService(root, {
    ready: async () => {}, getNetwork: () => network,
    async status() {
      notify({ network: null });
      return { connected: false, available: true, reason: 'revoked', devices: [] };
    },
    onIdentityChange(listener) { notify = listener; return () => {}; },
    handleHttp: async () => new Response(), close: async () => {},
  }, async () => ({ handle: async () => new Response(), close() {} }));
  try {
    const response = await service.handle(new Request('http://local/api/yuri/swarm/status'));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ connected: false, reason: 'revoked', workspaceReady: false, mirrorReady: false, devices: [] });
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});
