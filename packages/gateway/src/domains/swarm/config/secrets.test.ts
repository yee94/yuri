import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Context, Handler, Identity, Offer } from '../contracts.ts';
import { createConfig, type ConfigChangeEvent } from './index.ts';
import { createTestReplica } from './test-helpers.ts';

function makeIdentity(deviceId: string): Identity {
  return {
    issuerId: 'issuer-test',
    accountId: 'acc-1',
    networkId: 'net-1',
    appId: 'yuri',
    deviceId,
    instanceId: `inst-${deviceId}`,
  };
}

class MultiNodeTestNetwork {
  private readonly offers = new Map<string, { offer: Offer; handler: Handler; owner: Identity }>();
  private counter = 0;
  blockedInboundDevices = new Set<string>();

  forNode(self: Identity) {
    const listService = (service: string): readonly Offer[] =>
      [...this.offers.values()].filter((e) => e.offer.service === service).map((e) => e.offer);
    return {
      self,
      list: listService,
      syncService: async (service: string) => listService(service),
      publish: (service: string, metadata: Record<string, unknown>, handler: Handler) => {
        this.counter += 1;
        const id = `${self.instanceId}:${service}:${this.counter}`;
        const offer: Offer = {
          id,
          service,
          instanceId: self.instanceId,
          deviceId: self.deviceId,
          revision: String(this.counter),
          expiresAt: Date.now() + 60_000,
          metadata,
        };
        this.offers.set(id, { offer, handler, owner: self });
        return () => {
          this.offers.delete(id);
        };
      },
      request: async (eligible: readonly Offer[], request: Request) => {
        const target = eligible[0];
        if (!target) return Response.json({ error: 'No eligible offers' }, { status: 503 });
        if (this.blockedInboundDevices.has(target.deviceId)) {
          return Response.json({ error: 'Target offline' }, { status: 503 });
        }
        const entry = this.offers.get(target.id);
        if (!entry) return Response.json({ error: 'Unavailable' }, { status: 503 });
        // Transport-verified caller principal is ALWAYS the caller's own verified Identity!
        return entry.handler(request, { principal: self, signal: request.signal });
      },
    };
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function mkDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('Y4 purpose-isolated credentials, grants, mobile restrictions, and binding invalidation', () => {
  it('stores secrets encrypted at rest, never leaks plaintext in yuri.jsonc/replica/HTTP, and resolves only for matching binding & origin', async () => {
    const net = new MultiNodeTestNetwork();
    const replica = createTestReplica();
    const dir = mkDir('yuri-sec-a-');
    const ctx: Context = { network: net.forNode(makeIdentity('dev-a')), replica, dataDir: dir };
    const cfg = createConfig(ctx, { watchFile: false });
    cleanups.push(() => cfg.close());

    await cfg.patch({
      scope: 'shared',
      operationId: 'setup-provider',
      changes: {
        providers: {
          work: {
            baseURL: 'http://127.0.0.1:3425/v1',
            apiKey: { secretRef: 'provider/work' },
            serviceIdentity: 'magpie-work',
          },
        },
      },
    });

    const rawSecret = 'sk-work-ultra-secret-42';
    const meta = await cfg.putSecret({
      secretRef: 'provider/work',
      value: rawSecret,
      providerId: 'work',
    });
    expect(meta.secretRef).toBe('provider/work');
    expect(meta.credentialVersion).toBe(1);
    expect(meta.hasLocalValue).toBe(true);
    expect(JSON.stringify(meta)).not.toContain(rawSecret);

    // Ensure plaintext never appears in yuri.jsonc, replica, secrets store file, or HTTP API!
    const configFile = path.join(dir, 'spaces', 'acc-1', 'yuri', 'yuri.jsonc');
    expect(fs.readFileSync(configFile, 'utf8')).not.toContain(rawSecret);
    for (const [, values] of replica.scan('config:acc-1:yuri', '')) {
      expect(JSON.stringify(values)).not.toContain(rawSecret);
    }
    const secretsDir = path.join(dir, 'spaces', 'acc-1', 'yuri', 'secrets');
    for (const name of fs.readdirSync(secretsDir)) {
      const content = fs.readFileSync(path.join(secretsDir, name), 'utf8');
      expect(content).not.toContain(rawSecret);
    }

    const caller = { principal: ctx.network.self, signal: new AbortController().signal };
    const listRes = await cfg.handle(new Request('http://local/api/yuri/swarm/config/secrets'), caller);
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(rawSecret);
    expect(JSON.parse(listText).secrets[0]).toMatchObject({ secretRef: 'provider/work', credentialVersion: 1 });

    // Authorized local resolution succeeds when bindingRevision & targetUrl match.
    const provider = cfg.getProvider('work')!;
    expect(provider.credentialVersion).toBe(1);
    const resolved = await cfg.resolveProviderSecret('work', {
      expectedBindingRevision: provider.bindingRevision,
      targetUrl: 'http://127.0.0.1:3425/v1/chat/completions',
    });
    expect(resolved).toMatchObject({
      providerId: 'work',
      secretRef: 'provider/work',
      credentialVersion: 1,
      bindingRevision: provider.bindingRevision,
      value: rawSecret,
    });

    // Rejects mismatched origin or unknown port (prevents leaking secret to unknown process / cross-origin redirect).
    expect(
      await cfg.resolveProviderSecret('work', {
        expectedBindingRevision: provider.bindingRevision,
        targetUrl: 'http://127.0.0.1:9999/v1/chat/completions',
      }),
    ).toBeNull();
    expect(
      await cfg.resolveProviderSecret('work', {
        expectedBindingRevision: provider.bindingRevision,
        targetUrl: 'https://evil.example/v1/chat/completions',
      }),
    ).toBeNull();

    // Rejects stale bindingRevision.
    expect(
      await cfg.resolveProviderSecret('work', {
        expectedBindingRevision: 'stale-rev',
      }),
    ).toBeNull();
  });

  it('grants encrypted credentials only to approved full devices, denies mobile & revoked devices, and invalidates on address/identity change', async () => {
    const net = new MultiNodeTestNetwork();
    const replica = createTestReplica();
    const sharedMaster = Buffer.alloc(32, 7);

    const ctxA: Context = { network: net.forNode(makeIdentity('dev-a')), replica, dataDir: mkDir('yuri-sec-a-') };
    const ctxB: Context = { network: net.forNode(makeIdentity('dev-b')), replica, dataDir: mkDir('yuri-sec-b-') };
    const ctxM: Context = { network: net.forNode(makeIdentity('mob-m')), replica, dataDir: mkDir('yuri-sec-m-') };

    const cfgA = createConfig(ctxA, { watchFile: false, masterKey: sharedMaster });
    const cfgB = createConfig(ctxB, { watchFile: false, masterKey: sharedMaster });
    const cfgM = createConfig(ctxM, { watchFile: false, role: 'mobile', masterKey: sharedMaster });
    cleanups.push(() => cfgA.close(), () => cfgB.close(), () => cfgM.close());

    await cfgA.patch({
      scope: 'shared',
      operationId: 'p-1',
      changes: {
        providers: {
          work: {
            baseURL: 'http://127.0.0.1:3425',
            apiKey: { secretRef: 'provider/work' },
            serviceIdentity: 'magpie-v1',
          },
        },
      },
    });
    await cfgA.putSecret({ secretRef: 'provider/work', value: 'sk-shared-1', providerId: 'work' });

    // Unapproved device B cannot export grant.
    expect(await cfgA.exportEncryptedSecretGrant('provider/work', 'dev-b')).toBeNull();

    // Approve device B -> export encrypted envelope -> import on B -> B resolves identical secret & version!
    const grantRec = await cfgA.approveSecretDevice({ secretRef: 'provider/work', deviceId: 'dev-b' });
    expect(grantRec.revoked).toBe(false);
    const envelope = await cfgA.exportEncryptedSecretGrant('provider/work', 'dev-b');
    expect(envelope).not.toBeNull();
    expect(JSON.stringify(envelope)).not.toContain('sk-shared-1');

    await cfgB.importEncryptedSecretGrant(envelope!);
    const resolvedB = await cfgB.resolveProviderSecret('work');
    expect(resolvedB?.value).toBe('sk-shared-1');
    expect(resolvedB?.credentialVersion).toBe(1);

    // Mobile device only holds secretRef and CANNOT import or extract raw secret.
    expect(cfgM.getProvider('work')?.secretRef).toBe('provider/work');
    expect(cfgM.getProvider('work')?.localAuthorized).toBe(false);
    expect(await cfgM.resolveProviderSecret('work')).toBeNull();
    await expect(cfgM.importEncryptedSecretGrant({ ...envelope!, targetDeviceId: 'mob-m' })).rejects.toThrow();

    // Changing provider baseURL invalidates old bindingRevision & device grants!
    const events: ConfigChangeEvent[] = [];
    const unsub = cfgA.subscribe((ev) => events.push(ev));
    const oldRev = cfgA.getProvider('work')!.bindingRevision;

    await cfgA.patch({
      scope: 'shared',
      operationId: 'p-addr-change',
      changes: {
        providers: {
          work: {
            baseURL: 'http://127.0.0.1:4444',
            apiKey: { secretRef: 'provider/work' },
            serviceIdentity: 'magpie-v1',
          },
        },
      },
    });
    unsub();

    expect(events.some((e) => e.invalidatedBindings.some((b) => b.providerId === 'work' && b.reason === 'address_changed'))).toBe(true);
    // Old bindingRevision is rejected and old device grant tied to previous bindingHash is invalidated.
    expect(await cfgA.resolveProviderSecret('work', { expectedBindingRevision: oldRev })).toBeNull();
    expect(await cfgA.exportEncryptedSecretGrant('provider/work', 'dev-b')).toBeNull();

    // Revoking device B also blocks subsequent export.
    await cfgA.approveSecretDevice({ secretRef: 'provider/work', deviceId: 'dev-b' });
    expect(await cfgA.exportEncryptedSecretGrant('provider/work', 'dev-b')).not.toBeNull();
    expect(await cfgA.revokeSecretDevice('provider/work', 'dev-b')).toBe(true);
    expect(await cfgA.exportEncryptedSecretGrant('provider/work', 'dev-b')).toBeNull();
  });

  it('keeps credential access and project execution permissions strictly separate', async () => {
    const net = new MultiNodeTestNetwork();
    const replica = createTestReplica();

    const ctxCredOnly: Context = { network: net.forNode(makeIdentity('dev-cred')), replica, dataDir: mkDir('yuri-cred-') };
    const ctxProjOnly: Context = { network: net.forNode(makeIdentity('dev-proj')), replica, dataDir: mkDir('yuri-proj-') };

    const cfgCred = createConfig(ctxCredOnly, {
      watchFile: false,
      localPolicy: () => ({ allowedSecrets: ['provider/work'], allowedProjects: [] }),
    });
    const cfgProj = createConfig(ctxProjOnly, {
      watchFile: false,
      localPolicy: () => ({ allowedSecrets: [], allowedProjects: ['proj-secret'] }),
    });
    cleanups.push(() => cfgCred.close(), () => cfgProj.close());

    await cfgCred.patch({
      scope: 'shared',
      operationId: 'p-sep',
      changes: {
        providers: { work: { baseURL: 'http://127.0.0.1:3425', apiKey: { secretRef: 'provider/work' } } },
      },
    });
    await cfgCred.putSecret({ secretRef: 'provider/work', value: 'sk-sep-1', providerId: 'work' });

    // Cred-only node can resolve secret, CANNOT execute project.
    expect((await cfgCred.resolveProviderSecret('work'))?.value).toBe('sk-sep-1');
    expect(cfgCred.checkAuthorization({ action: 'execute_project', projectId: 'proj-secret' }).allowed).toBe(false);
    // Project-only node can execute project, CANNOT resolve secret.
    expect(cfgProj.checkAuthorization({ action: 'execute_project', projectId: 'proj-secret' }).allowed).toBe(true);
    expect(cfgProj.checkAuthorization({ action: 'use_secret', secretRef: 'provider/work' }).allowed).toBe(false);
    expect(await cfgProj.resolveProviderSecret('work')).toBeNull();
  });

  it('enforces transport-verified caller identity on Tandem config-secret-grant service', async () => {
    const net = new MultiNodeTestNetwork();
    const replica = createTestReplica();
    const sharedMaster = Buffer.alloc(32, 9);

    const ctxA: Context = { network: net.forNode(makeIdentity('dev-a')), replica, dataDir: mkDir('yuri-grant-a-') };
    const ctxB: Context = { network: net.forNode(makeIdentity('dev-b')), replica, dataDir: mkDir('yuri-grant-b-') };
    const ctxC: Context = { network: net.forNode(makeIdentity('dev-c')), replica, dataDir: mkDir('yuri-grant-c-') };

    const cfgA = createConfig(ctxA, { watchFile: false, masterKey: sharedMaster });
    const cfgB = createConfig(ctxB, { watchFile: false, masterKey: sharedMaster });
    const cfgC = createConfig(ctxC, { watchFile: false, masterKey: sharedMaster });
    cleanups.push(() => cfgA.close(), () => cfgB.close(), () => cfgC.close());

    await cfgA.patch({
      scope: 'shared',
      operationId: 'svc-p',
      changes: { providers: { work: { baseURL: 'http://127.0.0.1:3425', apiKey: { secretRef: 'provider/work' } } } },
    });
    await cfgA.putSecret({ secretRef: 'provider/work', value: 'sk-tandem-grant', providerId: 'work' });
    await cfgA.approveSecretDevice({ secretRef: 'provider/work', deviceId: 'dev-b' });

    const bindingHash = cfgA.getProvider('work')!.bindingHash;
    const offersFromB = ctxB.network.list('config-secret-grant').filter((o) => o.deviceId === 'dev-a');
    expect(offersFromB).toHaveLength(1);

    // Approved device B fetches encrypted grant over Tandem and decrypts locally.
    const okRes = await ctxB.network.request(
      offersFromB,
      new Request('http://swarm.local/secret-grant/fetch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ secretRef: 'provider/work', bindingHash }),
      }),
    );
    expect(okRes.status).toBe(200);
    const { grant } = (await okRes.json()) as { grant: import('./types.ts').EncryptedSecretGrant };
    await cfgB.importEncryptedSecretGrant(grant);
    expect((await cfgB.resolveProviderSecret('work'))?.value).toBe('sk-tandem-grant');

    // Unapproved device C is rejected with 403 by transport principal check!
    const deniedRes = await ctxC.network.request(
      offersFromB,
      new Request('http://swarm.local/secret-grant/fetch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ secretRef: 'provider/work', bindingHash }),
      }),
    );
    expect(deniedRes.status).toBe(403);
  });

  it('binds grants to per-device X25519 keys without sharedMaster, rejects UI self-reported keys, delivers push/pull closed loop, and purges on revocation', async () => {
    const net = new MultiNodeTestNetwork();
    const replica = createTestReplica();

    // Completely independent local master keys & dataDirs (NO sharedMaster!).
    const ctxA: Context = { network: net.forNode(makeIdentity('dev-a')), replica, dataDir: mkDir('yuri-x25519-a-') };
    const ctxB: Context = { network: net.forNode(makeIdentity('dev-b')), replica, dataDir: mkDir('yuri-x25519-b-') };
    const ctxC: Context = { network: net.forNode(makeIdentity('dev-c')), replica, dataDir: mkDir('yuri-x25519-c-') };

    const cfgA = createConfig(ctxA, { watchFile: false });
    const cfgB = createConfig(ctxB, { watchFile: false });
    const cfgC = createConfig(ctxC, { watchFile: false });
    cleanups.push(() => cfgA.close(), () => cfgB.close(), () => cfgC.close());

    await cfgA.patch({
      scope: 'shared',
      operationId: 'x25519-p',
      changes: {
        providers: {
          work: {
            baseURL: 'http://127.0.0.1:3425/v1',
            apiKey: { secretRef: 'provider/work' },
          },
        },
      },
    });
    await cfgA.putSecret({ secretRef: 'provider/work', value: 'sk-x25519-closed-loop', providerId: 'work' });

    // Before approval, neither B nor C can resolve the secret.
    expect(await cfgB.resolveProviderSecret('work')).toBeNull();
    expect(await cfgC.resolveProviderSecret('work')).toBeNull();

    // UI MUST NOT be allowed to self-report another device's public key!
    const callerA = { principal: ctxA.network.self, signal: new AbortController().signal };
    const spoofKeyRes = await cfgA.handle(
      new Request('http://local/api/yuri/swarm/config/secrets/grants', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          secretRef: 'provider/work',
          deviceId: 'dev-b',
          devicePublicKey: 'attacker-supplied-key',
        }),
      }),
      callerA,
    );
    expect(spoofKeyRes.status).toBe(400);
    expect(((await spoofKeyRes.json()) as { code?: string }).code).toBe('DEVICE_KEY_SELF_REPORT_FORBIDDEN');

    // Approve B via HTTP UI route -> A resolves B's authentic Tandem offer key, wraps with X25519 ECDH, pushes to B!
    const approveRes = await cfgA.handle(
      new Request('http://local/api/yuri/swarm/config/secrets/grants', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ secretRef: 'provider/work', deviceId: 'dev-b' }),
      }),
      callerA,
    );
    expect(approveRes.status).toBe(200);
    const { grant: grantRec } = (await approveRes.json()) as { grant: import('./types.ts').SecretGrantRecord };
    expect(grantRec.delivered).toBe(true);
    expect(grantRec.targetKeyFingerprint).toMatch(/^[a-f0-9]{32}$/);

    // B immediately resolves the identical secret with ZERO manual import!
    expect((await cfgB.resolveProviderSecret('work'))?.value).toBe('sk-x25519-closed-loop');

    // Capture an encrypted envelope issued for B: C CANNOT decrypt it even if tampered!
    const envForB = await cfgA.exportEncryptedSecretGrant('provider/work', 'dev-b');
    expect(envForB).not.toBeNull();
    expect(envForB?.version).toBe(2);
    await expect(cfgC.importEncryptedSecretGrant(envForB!)).rejects.toThrow();
    await expect(cfgC.importEncryptedSecretGrant({ ...envForB!, targetDeviceId: 'dev-c' })).rejects.toThrow();
    expect(await cfgC.resolveProviderSecret('work')).toBeNull();

    // Revoke B via HTTP UI route -> B immediately loses access and CANNOT replay old envelope or re-fetch!
    const revokeRes = await cfgA.handle(
      new Request('http://local/api/yuri/swarm/config/secrets/grants', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'revoke', secretRef: 'provider/work', deviceId: 'dev-b' }),
      }),
      callerA,
    );
    expect(revokeRes.status).toBe(200);
    expect((await revokeRes.json()) as { revoked: boolean }).toMatchObject({ revoked: true });

    expect(await cfgB.resolveProviderSecret('work')).toBeNull();
    await expect(cfgB.importEncryptedSecretGrant(envForB!)).rejects.toThrow();
    const syncAfterRevoke = await cfgB.syncSecretGrant('provider/work');
    expect(syncAfterRevoke.synced).toEqual([]);
    expect(await cfgB.resolveProviderSecret('work')).toBeNull();

    // Offline approval + later pull: block inbound delivery to B during re-approval, then unblock and sync/resolve!
    net.blockedInboundDevices.add('dev-b');
    const offlineApprove = await cfgA.approveSecretDevice({ secretRef: 'provider/work', deviceId: 'dev-b' });
    expect(offlineApprove.delivered).toBe(false);
    expect(offlineApprove.deliveryState).toBe('pending_peer');
    net.blockedInboundDevices.delete('dev-b');

    // Old revoked envelope STILL rejected even after re-approval with new grantId!
    await expect(cfgB.importEncryptedSecretGrant(envForB!)).rejects.toThrow();

    // Pulling via HTTP /api/yuri/swarm/config/secrets/sync fetches the new grant and unlocks resolution!
    const callerB = { principal: ctxB.network.self, signal: new AbortController().signal };
    const syncRes = await cfgB.handle(
      new Request('http://local/api/yuri/swarm/config/secrets/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ secretRef: 'provider/work' }),
      }),
      callerB,
    );
    expect(syncRes.status).toBe(200);
    const syncBody = (await syncRes.json()) as { ok: boolean; synced: Array<{ secretRef: string }> };
    expect(syncBody.ok).toBe(true);
    expect(syncBody.synced.map((s) => s.secretRef)).toEqual(['provider/work']);
    expect((await cfgB.resolveProviderSecret('work'))?.value).toBe('sk-x25519-closed-loop');
  });
});
