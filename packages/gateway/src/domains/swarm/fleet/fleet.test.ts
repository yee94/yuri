import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { openSqliteDb, type SqliteDb } from '../../../core/sqlite.ts';
import { GatewayRouter } from '../../../core/router.ts';
import { FLEET_SKILL_PATH, registerFleetSkill, type FleetSkillCaller } from '../../gui-customization/fleet.ts';
import type { AgentHostAccess, FleetHostNode, MachineProfile } from '../../remote-hosts/fleet-types.ts';
import { createRemoteDelegationService } from '../../remote-delegation/index.ts';
import type { LocalOpenCodeClientLike, RemoteDelegationRecord } from '../../remote-delegation/types.ts';
import type { Caller, Handler, Identity, Network, Offer } from '../contracts.ts';
import { openDevicePolicies } from '../permissions.ts';
import { createFleet, type FleetLocalSelfProfile } from './index.ts';

function makeIdentity(deviceId: string, overrides: Partial<Identity> = {}): Identity {
  return {
    issuerId: 'issuer-main',
    accountId: 'account-main',
    networkId: 'net-main',
    appId: 'yuri',
    deviceId,
    instanceId: `inst-${deviceId}`,
    ...overrides,
  };
}

function makeMachine(hostname: string): MachineProfile {
  return {
    os: 'linux',
    osVersion: '6.8',
    arch: 'arm64',
    hostname,
    kind: 'linux-server',
    cpuCores: 8,
    memoryGB: 32,
    probedAt: 1_700_000_000_000,
  };
}

function makeSelfProfile(
  name: string,
  access: AgentHostAccess = 'full',
  overrides: Partial<FleetLocalSelfProfile> = {},
): FleetLocalSelfProfile {
  return {
    name,
    version: '0.5.0',
    machine: makeMachine(name),
    fleetCapabilities: { hostExec: true, hostFiles: true, sessionWait: true },
    annotations: {
      tags: ['local'],
      description: `${name} host`,
      agentAccess: access,
      updatedAt: 1_700_000_000_000,
    },
    projects: [],
    ...overrides,
  };
}

interface MeshHub {
  connect(self: Identity, opts?: { now?: () => number; onRequest?: (offers: readonly Offer[], req: Request) => void }): Network;
  addRawOffer(offer: Offer, handler?: Handler): void;
  removeOffer(offerId: string): void;
  getPublishedOffers(service?: string): Offer[];
  callRaw(service: string, targetDeviceId: string, req: Request, caller: Caller): Promise<Response>;
}

function createTestMesh(): MeshHub {
  const published = new Map<string, { offer: Offer; handler: Handler }>();
  let seq = 1;

  return {
    connect(self, opts) {
      const now = opts?.now ?? Date.now;
      return {
        self,
        list(service) {
          return [...published.values()]
            .map((entry) => entry.offer)
            .filter((offer) => offer.service === service);
        },
        publish(service, metadata, handler) {
          const id = `offer-${seq++}`;
          const offer: Offer = {
            id,
            service,
            instanceId: self.instanceId,
            deviceId: self.deviceId,
            revision: `rev-${seq}`,
            expiresAt: now() + 60_000,
            metadata: { ...metadata },
          };
          published.set(id, { offer, handler });
          return () => {
            published.delete(id);
          };
        },
        async request(eligible, request) {
          opts?.onRequest?.(eligible, request);
          for (const candidate of eligible) {
            const entry = published.get(candidate.id);
            if (!entry) continue;
            const controller = new AbortController();
            const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
            return entry.handler(new Request(request, { signal }), { principal: self, signal });
          }
          throw Object.assign(new Error('No eligible route available'), { code: 'unavailable' });
        },
      };
    },
    addRawOffer(offer, handler) {
      published.set(offer.id, {
        offer,
        handler: handler ?? (async () => Response.json({ code: 'unavailable' }, { status: 503 })),
      });
    },
    removeOffer(offerId) {
      published.delete(offerId);
    },
    getPublishedOffers(service) {
      return [...published.values()]
        .map((entry) => entry.offer)
        .filter((offer) => !service || offer.service === service);
    },
    async callRaw(service, targetDeviceId, req, caller) {
      for (const entry of published.values()) {
        if (entry.offer.service === service && entry.offer.deviceId === targetDeviceId) {
          return entry.handler(req, caller);
        }
      }
      return Response.json({ code: 'not_found' }, { status: 404 });
    },
  };
}

describe('swarm fleet clean architecture', () => {
  const dirs: string[] = [];
  const dbs: SqliteDb[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
    while (dbs.length) dbs.pop()!.close();
    while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
  });

  async function mkDir(prefix: string) {
    const dir = await mkdtemp(path.join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  it('publishes and discovers strictly by Tandem deviceId/instanceId without legacy hubId announcement or base.listFleet dependency', async () => {
    const mesh = createTestMesh();
    const dirA = await mkDir('yuri-yf-clean-a-');
    const dirB = await mkDir('yuri-yf-clean-b-');
    const dirC = await mkDir('yuri-yf-clean-c-');

    const idA = makeIdentity('dev-a', { instanceId: 'inst-a-1' });
    const idB = makeIdentity('dev-b', { instanceId: 'inst-b-1' });
    const idC = makeIdentity('dev-c', { instanceId: 'inst-c-1' });

    let accessB: AgentHostAccess = 'read-only';
    const policyA = await openDevicePolicies(dirA, mesh.connect(idA), async () => 'full');
    const policyB = await openDevicePolicies(dirB, mesh.connect(idB), async () => accessB);
    const policyC = await openDevicePolicies(dirC, mesh.connect(idC), async () => 'full');
    cleanups.push(() => policyA.close(), () => policyB.close(), () => policyC.close());

    // B grants A read-only; C grants A nothing
    policyB.update({ deviceId: 'dev-a', access: 'read-only', allowedServices: [], expectedRevision: 0 });

    const fleetA = createFleet(policyA.network, {
      getSelfProfile: () => makeSelfProfile('MacBook-A', 'full'),
      getSelfAccess: () => 'full',
      listLocalModels: async () => ['openai/local-a'],
    });
    const fleetB = createFleet(policyB.network, {
      deviceProfile: policyB.deviceProfile,
      getSelfProfile: () =>
        makeSelfProfile('Linux-GPU-B', accessB, {
          annotations: {
            alias: 'gpu-b',
            tags: ['gpu', 'cuda'],
            description: 'GPU Worker B',
            agentAccess: accessB,
            defaultModel: 'openai/gpt-5',
            updatedAt: 1,
          },
          projects: [{ id: 'proj-b', path: '/srv/app', label: 'App' }],
        }),
      getSelfAccess: () => accessB,
      listLocalModels: async () => ['openai/gpt-5', 'anthropic/claude-4'],
    });
    const fleetC = createFleet(policyC.network, {
      getSelfProfile: () => makeSelfProfile('Secret-C', 'full'),
      getSelfAccess: () => 'full',
    });
    cleanups.push(() => fleetA.close(), () => fleetB.close(), () => fleetC.close());

    // 1. Published metadata MUST carry Tandem deviceId/instanceId and MUST NOT advertise legacy hubId
    const publishedA = mesh.getPublishedOffers('fleet').find((o) => o.deviceId === 'dev-a')!;
    expect(publishedA.metadata.deviceId).toBe('dev-a');
    expect(publishedA.metadata.instanceId).toBe('inst-a-1');
    expect('hubId' in publishedA.metadata).toBe(false);

    // 2. Host /api/yuri/host/profile MUST carry Tandem deviceId/instanceId and MUST NOT carry legacy hubId
    const rawProfileRes = await mesh.callRaw(
      'fleet',
      'dev-b',
      new Request('http://fleet.swarm/api/yuri/host/profile'),
      { principal: idA, signal: new AbortController().signal },
    );
    expect(rawProfileRes.status).toBe(200);
    const rawProfile = (await rawProfileRes.json()) as Record<string, unknown>;
    expect(rawProfile.deviceId).toBe('dev-b');
    expect(rawProfile.instanceId).toBe('inst-b-1');
    expect('hubId' in rawProfile).toBe(false);

    // 3. Inject spoofed profile (claims different deviceId/instanceId), expired offer, and stale instance for dev-b
    mesh.addRawOffer(
      {
        id: 'offer-spoof',
        service: 'fleet',
        deviceId: 'dev-spoof',
        instanceId: 'inst-spoof',
        revision: 'rev-1',
        expiresAt: Date.now() + 60_000,
        metadata: { name: 'Spoofer' },
      },
      async () =>
        Response.json({
          deviceId: 'dev-b',
          instanceId: 'inst-b-1',
          name: 'Impersonated-B',
          annotations: { tags: [], description: '', agentAccess: 'full', updatedAt: 1 },
          projects: [],
        }),
    );
    mesh.addRawOffer({
      id: 'offer-expired',
      service: 'fleet',
      deviceId: 'dev-expired',
      instanceId: 'inst-expired',
      revision: 'rev-1',
      expiresAt: Date.now() - 1_000,
      metadata: { name: 'Expired' },
    });
    mesh.addRawOffer({
      id: 'offer-dev-b-stale-instance',
      service: 'fleet',
      deviceId: 'dev-b',
      instanceId: 'inst-b-old',
      revision: 'rev-0',
      expiresAt: Date.now() + 10_000,
      metadata: { name: 'Old-B' },
    });

    // 4. Discovery adapts external FleetSnapshot DTO at boundary (hubId = self.instanceId) and excludes unauthorized/spoofed/expired/stale peers
    const listed = (await fleetA.listFleet()) as {
      supported: boolean;
      hubId: string;
      self?: FleetHostNode;
      hosts: FleetHostNode[];
    };
    expect(listed.supported).toBe(true);
    expect(listed.hubId).toBe('inst-a-1');
    expect(listed.self?.id).toBe('self');
    expect(listed.self?.instanceId).toBe('inst-a-1');
    expect(listed.hosts.map((h) => h.id)).toEqual(['swarm:dev-b']);
    expect(listed.hosts[0]!.instanceId).toBe('inst-b-1');
    expect(listed.hosts[0]!.name).toBe('Linux-GPU-B');
    expect(listed.hosts[0]!.annotations.alias).toBe('gpu-b');
    expect(listed.hosts[0]!.projects).toEqual([{ id: 'proj-b', path: '/srv/app', label: 'App' }]);

    // 5. Resolution works by swarm:<deviceId>, raw deviceId, Tandem instanceId, alias, and name
    for (const ref of ['swarm:dev-b', 'dev-b', 'inst-b-1', 'gpu-b', 'Linux-GPU-B']) {
      const detail = (await fleetA.listFleet({ host: ref })) as {
        host: FleetHostNode;
        models: string[];
        defaultModel?: string;
      };
      expect(detail.host.id).toBe('swarm:dev-b');
      expect(detail.host.instanceId).toBe('inst-b-1');
      expect(detail.models).toEqual(['openai/gpt-5', 'anthropic/claude-4']);
      expect(detail.defaultModel).toBe('openai/gpt-5');
    }

    // 6. formatFleetContext adapts boundary XML without leaking unauthorized peers
    const xml = await fleetA.formatFleetContext();
    expect(xml).toContain('id="self"');
    expect(xml).toContain('id="swarm:dev-b"');
    expect(xml).toContain('alias="gpu-b"');
    expect(xml).not.toContain('Secret-C');
    expect(xml).not.toContain('Impersonated-B');
    policyB.updateProfile({ deviceId: 'dev-b', name: 'Render Mac', description: 'Local GPU', expectedRevision: 0 });
    expect(await fleetA.formatFleetContext()).toContain('name="Render Mac"');
    expect(await fleetA.listFleet({ host: 'Render Mac' })).toMatchObject({ host: { annotations: { description: 'Local GPU' } } });
    expect(await fleetB.formatFleetContext()).toContain('Local GPU');

    // 7. Tightening B self access to 'off' immediately hides B
    accessB = 'off';
    const listedAfterOff = (await fleetA.listFleet()) as { hosts: FleetHostNode[] };
    expect(listedAfterOff.hosts).toEqual([]);

    // 8. Closing fleetB withdraws publication & rejects inbound 503; closing fleetA stops discovering swarm peers
    await fleetB.close();
    expect(policyA.network.list('fleet').some((o) => o.instanceId === 'inst-b-1')).toBe(false);
    const closedRes = await fleetB.handle(
      new Request('http://fleet.swarm/api/yuri/host/profile'),
      { principal: idA, signal: new AbortController().signal },
    );
    expect(closedRes.status).toBe(503);

    await fleetA.close();
    const afterCloseA = (await fleetA.listFleet()) as { hosts: FleetHostNode[]; self?: FleetHostNode };
    expect(afterCloseA.self?.id).toBe('self');
    expect(afterCloseA.hosts).toEqual([]);
  });

  it('uses only self and authenticated Swarm peers', async () => {
    const mesh = createTestMesh();
    const dirA = await mkDir('yuri-yf-ssh-a-');
    const dirB = await mkDir('yuri-yf-ssh-b-');

    const dbA = await openSqliteDb(path.join(dirA, 'local-a.sqlite'));
    dbs.push(dbA);

    const idA = makeIdentity('dev-a', { instanceId: 'inst-a-1' });
    const idB = makeIdentity('dev-b', { instanceId: 'inst-b-1' });
    const policyA = await openDevicePolicies(dirA, mesh.connect(idA), async () => 'full');
    const policyB = await openDevicePolicies(dirB, mesh.connect(idB), async () => 'read-only');
    cleanups.push(() => policyA.close(), () => policyB.close());

    policyB.update({ deviceId: 'dev-a', access: 'read-only', allowedServices: [], expectedRevision: 0 });

    let selfAccessA: AgentHostAccess = 'full';
    const localSessions = new Map<string, { messages: Array<Record<string, unknown>> }>();
    let localSeq = 0;
    const localClientA: LocalOpenCodeClientLike = {
      session: {
        create: async () => {
          const id = `local-ses-${++localSeq}`;
          localSessions.set(id, { messages: [] });
          return { id };
        },
        switchModel: async () => {},
        prompt: async (input: { sessionID: string; id: string; text: string }) => {
          localSessions.get(input.sessionID)!.messages.push({
            info: { id: `${input.id}_r`, role: 'assistant', time: { completed: Date.now() } },
            parts: [{ type: 'text', text: `local-reply:${input.text.split('\n\n').pop() ?? ''}` }],
          });
        },
        interrupt: async () => {},
        active: async () => [],
      },
      message: {
        list: async (input: { sessionID: string }) => ({ messages: localSessions.get(input.sessionID)?.messages ?? [] }),
      },
    };

    const selfNodeA = (): FleetHostNode => ({
      id: 'self',
      role: 'hub',
      name: 'Local-A',
      source: 'local',
      state: 'connected',
      available: true,
      instanceId: 'inst-a-1',
      annotations: {
        alias: 'my-mac',
        tags: ['local'],
        description: 'Local Mac',
        agentAccess: selfAccessA,
        defaultWorkdir: dirA,
        updatedAt: 1,
      },
      projects: [],
    });

    const localDelegationA = createRemoteDelegationService({
      db: dbA,
      pollIntervalMs: 20,
      catalog: async () => new Map([['openai/local-a', []]]),
      getFleet: async () => ({ supported: true, hubId: 'inst-a-1', self: selfNodeA(), hosts: [] }),
      resolveHost: async (ref) => {
        if (ref === 'self') return selfNodeA();
        throw Object.assign(new Error('Host not found'), { code: 'host_not_found', status: 404 });
      },
      acquireTask: async () => {
        throw new Error('localDelegation must not acquire legacy relay tasks');
      },
      runLocalExec: async () => {
        throw new Error('not used');
      },
      localOpenCodeClient: () => localClientA,
    });
    cleanups.push(() => localDelegationA.close());

    const fleetA = createFleet(policyA.network, {
      getSelfProfile: () => ({
        name: 'Local-A',
        version: '0.5.0',
        machine: makeMachine('Local-A'),
        annotations: {
          alias: 'my-mac',
          tags: ['local'],
          description: 'Local Mac',
          agentAccess: selfAccessA,
          defaultWorkdir: dirA,
          updatedAt: 1,
        },
        projects: [],
      }),
      getSelfAccess: () => selfAccessA,
      listLocalModels: async () => ['openai/local-a'],
      localDelegation: localDelegationA,
    });
    const fleetB = createFleet(policyB.network, {
      getSelfProfile: () => makeSelfProfile('Swarm-B', 'read-only', {
        annotations: { alias: 'swarm-b', tags: [], description: 'Swarm B', agentAccess: 'read-only', updatedAt: 1 },
      }),
      getSelfAccess: () => 'read-only',
    });
    cleanups.push(() => fleetA.close(), () => fleetB.close());

    const listed = (await fleetA.listFleet()) as { self?: FleetHostNode; hosts: FleetHostNode[] };
    expect(listed.self?.id).toBe('self');
    expect(listed.hosts.map((h) => h.id)).toEqual(['swarm:dev-b']);

    const xml = await fleetA.formatFleetContext();
    expect(xml).toContain('id="self"');
    expect(xml).not.toContain('id="ssh-build"');
    expect(xml).toContain('id="swarm:dev-b"');
    expect(xml).not.toContain('relay-legacy-1');
    expect(xml).not.toContain('direct-legacy-1');
    expect(xml).not.toContain('ssh-dup-of-b');

    const caller: FleetSkillCaller = { parentKind: 'session', parentId: 'ses-a-1' };

    for (const legacyRef of ['ssh-build', 'relay-legacy-1', 'old-relay', 'Legacy-Relay-Box', 'direct-legacy-1', 'old-direct']) {
      await expect(fleetA.listFleet({ host: legacyRef })).rejects.toMatchObject({ status: 404, code: 'host_not_found' });
      await expect(fleetA.execOnHost({ host: legacyRef, command: 'whoami' }, caller)).rejects.toMatchObject({
        status: 404,
        code: 'host_not_found',
      });
      await expect(fleetA.fileOnHost('read', { host: legacyRef, path: 'a.txt' }, caller)).rejects.toMatchObject({
        status: 404,
        code: 'host_not_found',
      });
      await expect(fleetA.delegate({ host: legacyRef, task: 'run' }, caller)).rejects.toMatchObject({
        status: 404,
        code: 'host_not_found',
      });
    }
    // 6. Local self operations work directly without base adapter and enforce self agentAccess
    const selfDetail = (await fleetA.listFleet({ host: 'self' })) as { host: FleetHostNode; models: string[] };
    expect(selfDetail.host.id).toBe('self');
    expect(selfDetail.models).toEqual(['openai/local-a']);

    expect(await fleetA.fileOnHost('write', { host: 'self', path: 'local.txt', content: 'hi-self' }, caller)).toEqual({
      bytes: 7,
    });
    expect(await readFile(path.join(dirA, 'local.txt'), 'utf8')).toBe('hi-self');
    expect(await fleetA.execOnHost({ host: 'self', command: 'printf "self-ok"', cwd: dirA }, caller)).toMatchObject({
      ok: true,
      stdout: 'self-ok',
    });

    const localDlg = (await fleetA.delegate(
      { host: 'self', task: 'local task', wait: 'sync', model: 'openai/local-a' },
      caller,
    )) as RemoteDelegationRecord;
    expect(localDlg.hostId).toBe('self');
    expect(localDlg.status).toBe('completed');
    expect(localDlg.report?.reply).toBe('local-reply:local task');

    const statusList = (await fleetA.getStatus({ limit: 20 }, caller)) as { delegations: RemoteDelegationRecord[] };
    expect(statusList.delegations.map((d) => d.id)).toContain(localDlg.id);
    // Self access enforcement: delegate blocks exec/file with suggestedOperation='delegate', off blocks listFleet({ host: 'self' })
    selfAccessA = 'delegate';
    await expect(fleetA.execOnHost({ host: 'self', command: 'echo no' }, caller)).rejects.toMatchObject({
      status: 403,
      code: 'host_access_denied',
      details: expect.objectContaining({ suggestedOperation: 'delegate' }),
    });
    selfAccessA = 'off';
    await expect(fleetA.listFleet({ host: 'self' })).rejects.toMatchObject({
      status: 403,
      code: 'host_access_denied',
    });
  });

  it('deduplicates multiple offers per deviceId, detects 409 host_ambiguous, and enforces device ∩ host access with live abort on downgrade', async () => {
    const mesh = createTestMesh();
    const dirA = await mkDir('yuri-yf-ops-a-');
    const dirB = await mkDir('yuri-yf-ops-b-');
    const dirC = await mkDir('yuri-yf-ops-c-');

    let hostAccessB: AgentHostAccess = 'full';
    const policyA = await openDevicePolicies(dirA, mesh.connect(makeIdentity('dev-a')), async () => 'full');
    const policyB = await openDevicePolicies(dirB, mesh.connect(makeIdentity('dev-b', { instanceId: 'inst-b-live' })), async () => hostAccessB);
    const policyC = await openDevicePolicies(dirC, mesh.connect(makeIdentity('dev-c', { instanceId: 'inst-c-live' })), async () => 'read-only');
    cleanups.push(() => policyA.close(), () => policyB.close(), () => policyC.close());

    policyC.update({ deviceId: 'dev-a', access: 'read-only', allowedServices: [], expectedRevision: 0 });

    const fleetA = createFleet(policyA.network, {
      getSelfProfile: () => makeSelfProfile('Hub-A', 'full'),
      deviceProfile: policyA.deviceProfile,
      getSelfAccess: () => 'full',
    });
    const fleetB = createFleet(policyB.network, {
      getSelfProfile: () =>
        makeSelfProfile('SharedWorker', hostAccessB, {
          annotations: {
            alias: 'worker-b',
            tags: ['linux'],
            description: 'Worker B',
            agentAccess: hostAccessB,
            defaultWorkdir: dirB,
            updatedAt: 1,
          },
        }),
      getSelfAccess: () => hostAccessB,
    });
    const fleetC = createFleet(policyC.network, {
      getSelfProfile: () => makeSelfProfile('SharedWorker', 'read-only'),
      getSelfAccess: () => 'read-only',
    });
    cleanups.push(() => fleetA.close(), () => fleetB.close(), () => fleetC.close());

    // Duplicate older offer for dev-b + duplicate route for same instanceId -> still deduplicates to 1 node per device
    mesh.addRawOffer({
      id: 'offer-dev-b-old',
      service: 'fleet',
      deviceId: 'dev-b',
      instanceId: 'inst-b-old',
      revision: 'rev-0',
      expiresAt: Date.now() + 10_000,
      metadata: { name: 'SharedWorker' },
    });

    const caller: FleetSkillCaller = { parentKind: 'session', parentId: 'ses-a1' };

    // 1. Device policy = delegate, host = full -> intersection is delegate -> file & exec denied
    policyB.update({ deviceId: 'dev-a', access: 'delegate', allowedServices: [], expectedRevision: 0 });
    const listed = (await fleetA.listFleet()) as { hosts: FleetHostNode[] };
    expect(listed.hosts.map((h) => h.id).sort()).toEqual(['swarm:dev-b', 'swarm:dev-c']);
    await expect(fleetA.listFleet({ host: 'SharedWorker' })).rejects.toMatchObject({
      status: 409,
      code: 'host_ambiguous',
    });

    await expect(
      fleetA.fileOnHost('write', { host: 'worker-b', path: 'blocked.txt', content: 'nope' }, caller),
    ).rejects.toMatchObject({ status: 403, code: 'host_access_denied' });
    await expect(
      fleetA.execOnHost({ host: 'dev-b', command: 'echo blocked' }, caller),
    ).rejects.toMatchObject({ status: 403, code: 'host_access_denied' });
    expect(existsSync(path.join(dirB, 'blocked.txt'))).toBe(false);

    // 2. Device policy = full, host = delegate -> intersection is delegate -> denied with suggestedOperation='delegate'
    policyB.update({ deviceId: 'dev-a', access: 'full', allowedServices: [], expectedRevision: 1 });
    hostAccessB = 'delegate';
    await expect(
      fleetA.fileOnHost('write', { host: 'inst-b-live', path: 'blocked2.txt', content: 'nope' }, caller),
    ).rejects.toMatchObject({ status: 403, code: 'host_access_denied' });
    await expect(
      fleetA.execOnHost({ host: 'worker-b', command: 'echo blocked' }, caller),
    ).rejects.toMatchObject({ status: 403, code: 'host_access_denied' });
    expect(existsSync(path.join(dirB, 'blocked2.txt'))).toBe(false);

    // 3. Both full -> write, edit, grep, read, exec succeed on real dirB (targeting by alias, deviceId, instanceId) without touching dirA
    hostAccessB = 'full';
    policyA.updateProfile({ deviceId: 'dev-b', name: 'GPU & 编译机', description: 'CUDA <12>', expectedRevision: 0 });
    expect(await fleetA.listFleet({ host: 'GPU & 编译机' })).toMatchObject({ host: {
      id: 'swarm:dev-b', name: 'GPU & 编译机', annotations: { description: 'CUDA <12>', alias: 'worker-b' },
    } });
    const context = await fleetA.formatFleetContext();
    expect(context).toContain('name="GPU &amp; 编译机"');
    expect(context).toContain('CUDA &lt;12&gt;');
    const written = await fleetA.fileOnHost('write', { host: 'worker-b', path: 'sub/note.txt', content: 'alpha\nbeta\n' }, caller);
    expect(written).toEqual({ hostId: 'swarm:dev-b', hostName: 'GPU & 编译机', bytes: 11 });
    const edited = await fleetA.fileOnHost('edit', { host: 'dev-b', path: 'sub/note.txt', edits: [{ oldText: 'alpha', newText: 'ALPHA' }] }, caller);
    expect(edited).toMatchObject({ replacements: 1, hostId: 'swarm:dev-b' });
    const grepped = await fleetA.fileOnHost('grep', { host: 'inst-b-live', path: 'sub', pattern: 'ALPHA' }, caller);
    expect(grepped).toMatchObject({ text: expect.stringContaining('note.txt:1:ALPHA'), truncated: false });
    const readRes = await fleetA.fileOnHost('read', { host: 'swarm:dev-b', path: 'sub/note.txt', offset: 2 }, caller);
    expect(readRes).toMatchObject({ text: 'beta\n', truncated: false, hostName: 'GPU & 编译机' });
    expect(await readFile(path.join(dirB, 'sub/note.txt'), 'utf8')).toBe('ALPHA\nbeta\n');
    expect(existsSync(path.join(dirA, 'sub/note.txt'))).toBe(false);

    const execRes = await fleetA.execOnHost({ host: 'inst-b-live', command: 'printf "swarm-exec-ok"', cwd: dirB }, caller);
    expect(execRes).toMatchObject({ ok: true, exitCode: 0, stdout: 'swarm-exec-ok', cwd: dirB });

    // 4. Live policy downgrade aborts running exec and returns 403
    const slowExec = fleetA.execOnHost({ host: 'worker-b', command: 'sleep 5', cwd: dirB }, caller);
    await new Promise((resolve) => setTimeout(resolve, 60));
    policyB.update({ deviceId: 'dev-a', access: 'delegate', allowedServices: [], expectedRevision: 2 });
    await expect(slowExec).rejects.toMatchObject({ status: 403, code: 'host_access_denied' });
  });

  it('supports swarm delegation with instanceId pinning, concurrent/sequential launchKey deduplication, cross-device launchKey isolation, async wake-up, and SQLite persistence', async () => {
    const mesh = createTestMesh();
    const dirA = await mkDir('yuri-yf-dlg-a-');
    const dirB = await mkDir('yuri-yf-dlg-b-');
    const dirC = await mkDir('yuri-yf-dlg-c-');

    const dbA = await openSqliteDb(path.join(dirA, 'client.sqlite'));
    const dbB = await openSqliteDb(path.join(dirB, 'host.sqlite'));
    dbs.push(dbA, dbB);

    let delegateRequestsFromA = 0;
    const netA = mesh.connect(makeIdentity('dev-a', { instanceId: 'inst-a-1' }), {
      onRequest: (_offers, req) => {
        if (new URL(req.url).pathname === '/api/yuri/host/delegate') delegateRequestsFromA += 1;
      },
    });
    const policyA = await openDevicePolicies(dirA, netA, async () => 'full');
    const policyB = await openDevicePolicies(dirB, mesh.connect(makeIdentity('dev-b', { instanceId: 'inst-b-1' })), async () => 'delegate');
    const policyC = await openDevicePolicies(dirC, mesh.connect(makeIdentity('dev-c', { instanceId: 'inst-c-1' })), async () => 'delegate');
    cleanups.push(() => policyA.close(), () => policyB.close(), () => policyC.close());

    // Start B with read-only for A; also allow C to delegate to B later
    policyB.update({ deviceId: 'dev-a', access: 'read-only', allowedServices: [], expectedRevision: 0 });
    policyB.update({ deviceId: 'dev-c', access: 'delegate', allowedServices: [], expectedRevision: 0 });
    policyC.update({ deviceId: 'dev-a', access: 'delegate', allowedServices: [], expectedRevision: 0 });

    let sessionSeq = 0;
    const sessions = new Map<string, {
      id: string;
      metadata: Record<string, unknown>;
      active: boolean;
      messages: Array<Record<string, unknown>>;
      interrupted: boolean;
    }>();
    let deferCompletion = false;
    let promptDelayMs = 0;
    const deferredCompleters: Array<() => void> = [];

    const localClientB: LocalOpenCodeClientLike = {
      session: {
        create: async (input: { metadata?: Record<string, unknown> }) => {
          if (promptDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, promptDelayMs));
          const id = `ses-b-${++sessionSeq}`;
          sessions.set(id, { id, metadata: input.metadata ?? {}, active: false, messages: [], interrupted: false });
          return { id };
        },
        switchModel: async () => {},
        prompt: async (input: { sessionID: string; id: string; text: string }) => {
          const s = sessions.get(input.sessionID)!;
          s.active = true;
          const replyId = `${input.id}_reply`;
          const finish = () => {
            if (!s.active) return;
            s.active = false;
            s.messages.push({
              info: { id: replyId, role: 'assistant', time: { completed: Date.now() } },
              parts: [{ type: 'text', text: `reply:${input.text.split('\n\n').pop() ?? ''}` }],
            });
          };
          if (deferCompletion) {
            deferredCompleters.push(finish);
          } else {
            finish();
          }
        },
        interrupt: async (input: { sessionID: string }) => {
          const s = sessions.get(input.sessionID);
          if (s) {
            s.active = false;
            s.interrupted = true;
          }
        },
        active: async () => [...sessions.values()].filter((s) => s.active).map((s) => s.id),
      },
      message: {
        list: async (input: { sessionID: string }) => ({ messages: sessions.get(input.sessionID)?.messages ?? [] }),
      },
    };

    const selfNodeB: FleetHostNode = {
      id: 'self',
      role: 'hub',
      name: 'Worker-B',
      source: 'local',
      state: 'connected',
      available: true,
      instanceId: 'inst-b-1',
      annotations: { alias: 'worker-b', tags: [], description: 'Worker B', agentAccess: 'delegate', defaultWorkdir: dirB, updatedAt: 1 },
      projects: [],
    };

    const remoteDelegationB = createRemoteDelegationService({
      db: dbB,
      pollIntervalMs: 25,
      catalog: async () => new Map([['openai/gpt-5', ['high']], ['anthropic/claude-4', []]]),
      getFleet: async () => ({ supported: true, hubId: 'inst-b-1', self: selfNodeB, hosts: [] }),
      resolveHost: async (ref) => {
        if (ref === 'self') return selfNodeB;
        throw Object.assign(new Error('Host not found'), { code: 'host_not_found', status: 404 });
      },
      acquireTask: async () => {
        throw new Error('host B must never acquire external tasks for swarm requests');
      },
      runLocalExec: async () => {
        throw new Error('not used');
      },
      localOpenCodeClient: () => localClientB,
    });
    cleanups.push(() => remoteDelegationB.close());

    const settledWakeups: RemoteDelegationRecord[] = [];
    const fleetA = createFleet(policyA.network, {
      getSelfProfile: () => makeSelfProfile('Hub-A', 'full'),
      getSelfAccess: () => 'full',
      db: dbA,
      pollIntervalMs: 25,
      onDelegationSettled: (record) => {
        settledWakeups.push(record);
      },
    });
    const fleetB = createFleet(policyB.network, {
      getSelfProfile: () =>
        makeSelfProfile('Worker-B', 'delegate', {
          annotations: { alias: 'worker-b', tags: [], description: 'Worker B', agentAccess: 'delegate', defaultWorkdir: dirB, updatedAt: 1 },
        }),
      getSelfAccess: () => 'delegate',
      localDelegation: remoteDelegationB,
    });
    const cDelegateSpy = vi.fn(async () => {
      throw new Error('must not be called when launchKey conflicts');
    });
    const fleetC = createFleet(policyC.network, {
      getSelfProfile: () =>
        makeSelfProfile('Worker-C', 'delegate', {
          annotations: { alias: 'worker-c', tags: [], description: 'Worker C', agentAccess: 'delegate', defaultWorkdir: dirC, updatedAt: 1 },
        }),
      getSelfAccess: () => 'delegate',
      localDelegation: {
        delegate: cDelegateSpy,
        get: () => undefined,
        list: () => [],
        cancel: async () => {
          throw new Error('not used');
        },
      },
    });
    cleanups.push(() => fleetA.close(), () => fleetB.close(), () => fleetC.close());

    const caller: FleetSkillCaller = { parentKind: 'session', parentId: 'ses-a-main' };

    // 1. Blocked when device only has read-only
    await expect(
      fleetA.delegate({ host: 'worker-b', task: 'hello', wait: 'sync' }, caller),
    ).rejects.toMatchObject({ status: 403, code: 'host_access_denied' });

    // 2. Grant delegate -> sync delegation completes & stamps delegatedFrom
    policyB.update({ deviceId: 'dev-a', access: 'delegate', allowedServices: [], expectedRevision: 1 });
    const dlg = (await fleetA.delegate(
      { host: 'worker-b', task: 'compute 2+2', wait: 'sync', launchKey: 'k-sync-1', model: 'openai/gpt-5' },
      caller,
    )) as RemoteDelegationRecord;
    expect(dlg.status).toBe('completed');
    expect(dlg.hostId).toBe('swarm:dev-b');
    expect(dlg.report?.reply).toBe('reply:compute 2+2');
    expect(dlg.remoteSessionId).toBe('ses-b-1');
    const createdMeta = sessions.get('ses-b-1')?.metadata as { yuri?: { delegatedFrom?: Record<string, unknown> } };
    expect(createdMeta?.yuri?.delegatedFrom).toMatchObject({ delegationId: dlg.id });

    // 3. Sequential launchKey replay returns exact same terminal record without extra network request or session
    const requestsBeforeReplay = delegateRequestsFromA;
    const replayed = (await fleetA.delegate(
      { host: 'worker-b', task: 'compute 2+2', wait: 'sync', launchKey: 'k-sync-1', model: 'openai/gpt-5' },
      caller,
    )) as RemoteDelegationRecord;
    expect(replayed.id).toBe(dlg.id);
    expect(sessionSeq).toBe(1);
    expect(delegateRequestsFromA).toBe(requestsBeforeReplay);

    // 4. Reusing launchKey against a DIFFERENT target host (worker-c) throws 409 launch_key_conflict
    await expect(
      fleetA.delegate({ host: 'worker-c', task: 'duplicate on other host', launchKey: 'k-sync-1', wait: 'sync' }, caller),
    ).rejects.toMatchObject({ status: 409, code: 'launch_key_conflict' });
    expect(cDelegateSpy).not.toHaveBeenCalled();

    // 5. Concurrent calls with the SAME launchKey coalesce into a SINGLE remote delegate POST;
    //    and a concurrent call with the SAME launchKey to a DIFFERENT target rejects with 409 launch_key_conflict
    promptDelayMs = 40;
    const reqBeforeConcurrent = delegateRequestsFromA;
    const launch1 = fleetA.delegate(
      { host: 'worker-b', task: 'concurrent work', launchKey: 'k-concurrent', wait: 'sync', model: 'openai/gpt-5' },
      caller,
    );
    const launch2 = fleetA.delegate(
      { host: 'worker-b', task: 'concurrent work', launchKey: 'k-concurrent', wait: 'sync', model: 'openai/gpt-5' },
      caller,
    );
    const launchConflictTarget = fleetA.delegate(
      { host: 'worker-c', task: 'conflict target', launchKey: 'k-concurrent', wait: 'sync', model: 'openai/gpt-5' },
      caller,
    );
    const [res1, res2, conflictErr] = await Promise.all([
      launch1 as Promise<RemoteDelegationRecord>,
      launch2 as Promise<RemoteDelegationRecord>,
      launchConflictTarget.then(
        () => null,
        (error: unknown) => error,
      ),
    ]);
    promptDelayMs = 0;
    expect(conflictErr).toMatchObject({ status: 409, code: 'launch_key_conflict' });
    expect(res1.id).toBe(res2.id);
    expect(delegateRequestsFromA).toBe(reqBeforeConcurrent + 1);
    expect(cDelegateSpy).not.toHaveBeenCalled();

    // 6. Cross-device launchKey isolation on host B: device C sending the SAME raw launchKey does NOT collide with device A
    const cSameKey = (await fleetC.delegate(
      { host: 'worker-b', task: 'from device C', launchKey: 'k-sync-1', wait: 'sync', model: 'openai/gpt-5' },
      { parentKind: 'session', parentId: 'ses-c-1' },
    )) as RemoteDelegationRecord;
    expect(cSameKey.status).toBe('completed');
    expect(cSameKey.id).not.toBe(dlg.id);
    expect(cSameKey.report?.reply).toBe('reply:from device C');

    // 7. Follow-up, model mismatch 409 + suggestions, async cancel, async wake-up
    const followUp = (await fleetA.delegate(
      { host: 'worker-b', delegationId: dlg.id, task: 'now multiply by 3', wait: 'sync' },
      caller,
    )) as RemoteDelegationRecord;
    expect(followUp.id).toBe(dlg.id);
    expect(followUp.report?.reply).toBe('reply:now multiply by 3');

    await expect(
      fleetA.delegate({ host: 'worker-b', task: 'bad model', model: 'openai/gpt-99', wait: 'sync' }, caller),
    ).rejects.toMatchObject({
      status: 409,
      code: 'delegation_model_unavailable',
      details: expect.objectContaining({ suggestions: expect.arrayContaining(['openai/gpt-5']) }),
    });

    deferCompletion = true;
    const runningDlg = (await fleetA.delegate(
      { host: 'worker-b', task: 'long task', wait: 'async', model: 'openai/gpt-5' },
      caller,
    )) as RemoteDelegationRecord;
    expect(runningDlg.status).toBe('running');
    const cancelled = (await fleetA.cancel(runningDlg.id, caller)) as { delegation: RemoteDelegationRecord };
    expect(cancelled.delegation.status).toBe('cancelled');
    expect(sessions.get(runningDlg.remoteSessionId!)?.interrupted).toBe(true);

    const asyncWakeDlg = (await fleetA.delegate(
      { host: 'worker-b', task: 'wake me up', wait: 'async', model: 'openai/gpt-5' },
      caller,
    )) as RemoteDelegationRecord;
    expect(asyncWakeDlg.status).toBe('running');
    deferredCompleters.pop()!();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(settledWakeups.some((r) => r.id === asyncWakeDlg.id && r.status === 'completed')).toBe(true);

    // 8. Restart persistence & strict Tandem instanceId pinning:
    //    Reopening fleetA with dbA resolves status while B keeps inst-b-1,
    //    and rejects with 409 remote_instance_mismatch if dev-b swaps to a new instanceId (inst-b-2)
    await fleetA.close();
    const fleetARestored = createFleet(policyA.network, {
      getSelfProfile: () => makeSelfProfile('Hub-A', 'full'),
      getSelfAccess: () => 'full',
      db: dbA,
    });
    cleanups.push(() => fleetARestored.close());
    const restoredStatus = (await fleetARestored.getStatus({ delegationId: dlg.id }, caller)) as { delegation: RemoteDelegationRecord };
    expect(restoredStatus.delegation.id).toBe(dlg.id);
    expect(restoredStatus.delegation.status).toBe('completed');

    // Simulate dev-b re-registering with a brand-new Tandem instanceId
    await fleetB.close();
    mesh.addRawOffer({
      id: 'offer-dev-b-new-inst',
      service: 'fleet',
      deviceId: 'dev-b',
      instanceId: 'inst-b-2',
      revision: 'rev-99',
      expiresAt: Date.now() + 60_000,
      metadata: { deviceId: 'dev-b', instanceId: 'inst-b-2', name: 'Worker-B' },
    });
    await expect(fleetARestored.getStatus({ delegationId: dlg.id }, caller)).rejects.toMatchObject({
      status: 409,
      code: 'remote_instance_mismatch',
    });
    await expect(fleetARestored.cancel(dlg.id, caller)).rejects.toMatchObject({
      status: 409,
      code: 'remote_instance_mismatch',
    });
    await expect(
      fleetARestored.delegate({ delegationId: dlg.id, host: 'dev-b', task: 'continue' }, caller),
    ).rejects.toMatchObject({
      status: 409,
      code: 'remote_instance_mismatch',
    });
  });

  it('blocks caller forgery, cross-device/cross-session delegation theft, multi-hop forwarding (A -> B -> C), and integrates with registerFleetSkill', async () => {
    const mesh = createTestMesh();
    const dirA = await mkDir('yuri-yf-sec-a-');
    const dirB = await mkDir('yuri-yf-sec-b-');
    const dirC = await mkDir('yuri-yf-sec-c-');

    const dbB = await openSqliteDb(path.join(dirB, 'b.sqlite'));
    dbs.push(dbB);

    const idA = makeIdentity('dev-a');
    const idB = makeIdentity('dev-b');
    const idC = makeIdentity('dev-c');

    const policyA = await openDevicePolicies(dirA, mesh.connect(idA), async () => 'full');
    const policyB = await openDevicePolicies(dirB, mesh.connect(idB), async () => 'full');
    const policyC = await openDevicePolicies(dirC, mesh.connect(idC), async () => 'full');
    cleanups.push(() => policyA.close(), () => policyB.close(), () => policyC.close());

    policyB.update({ deviceId: 'dev-a', access: 'full', allowedServices: [], expectedRevision: 0 });
    policyB.update({ deviceId: 'dev-c', access: 'full', allowedServices: [], expectedRevision: 0 });
    policyC.update({ deviceId: 'dev-b', access: 'full', allowedServices: [], expectedRevision: 0 });

    const bSessions = new Map<string, { id: string; metadata: Record<string, unknown>; messages: Array<Record<string, unknown>> }>();
    let bSessionSeq = 0;
    const localClientB: LocalOpenCodeClientLike = {
      session: {
        create: async (input: { metadata?: Record<string, unknown> }) => {
          const id = `ses-b-${++bSessionSeq}`;
          bSessions.set(id, { id, metadata: input.metadata ?? {}, messages: [] });
          return { id };
        },
        switchModel: async () => {},
        prompt: async (input: { sessionID: string; id: string; text: string }) => {
          const s = bSessions.get(input.sessionID)!;
          s.messages.push({
            info: { id: `${input.id}_r`, role: 'assistant', time: { completed: Date.now() } },
            parts: [{ type: 'text', text: 'done-on-b' }],
          });
        },
        interrupt: async () => {},
        active: async () => [],
      },
      message: {
        list: async (input: { sessionID: string }) => ({ messages: bSessions.get(input.sessionID)?.messages ?? [] }),
      },
    };

    const selfNodeB: FleetHostNode = {
      id: 'self',
      role: 'hub',
      name: 'Host-B',
      source: 'local',
      state: 'connected',
      available: true,
      instanceId: idB.instanceId,
      annotations: { alias: 'host-b', tags: [], description: 'B', agentAccess: 'full', defaultWorkdir: dirB, updatedAt: 1 },
      projects: [],
    };
    const delegationB = createRemoteDelegationService({
      db: dbB,
      pollIntervalMs: 20,
      catalog: async () => new Map([['openai/gpt-5', []]]),
      getFleet: async () => ({ supported: true, hubId: idB.instanceId, self: selfNodeB, hosts: [] }),
      resolveHost: async (ref) => {
        if (ref === 'self') return selfNodeB;
        throw Object.assign(new Error('Host not found'), { code: 'host_not_found', status: 404 });
      },
      acquireTask: async () => {
        throw new Error('must not hop');
      },
      runLocalExec: async () => {
        throw new Error('not used');
      },
      localOpenCodeClient: () => localClientB,
    });
    cleanups.push(() => delegationB.close());

    const cExecSpy = vi.fn(async () => ({
      ok: true,
      exitCode: 0,
      signal: null,
      stdout: 'on-c',
      stderr: '',
      truncated: false,
      timedOut: false,
      durationMs: 1,
      cwd: dirC,
    }));
    const cFileSpy = vi.fn(async () => ({ text: 'secret-c', truncated: false }));
    const cDelegateSpy = vi.fn(async () => {
      throw new Error('C delegate must not be reached via multi-hop');
    });

    const fleetA = createFleet(policyA.network, {
      getSelfProfile: () => makeSelfProfile('Host-A', 'full'),
      deviceProfile: policyA.deviceProfile,
      getSelfAccess: () => 'full',
      resolveCallerModel: async (caller) => (caller.parentId === 'ses-a-1' ? { providerID: 'openai', modelID: 'gpt-5' } : undefined),
    });
    const fleetB = createFleet(policyB.network, {
      getSelfProfile: () =>
        makeSelfProfile('Host-B', 'full', {
          annotations: { alias: 'host-b', tags: [], description: 'B', agentAccess: 'full', defaultWorkdir: dirB, updatedAt: 1 },
        }),
      getSelfAccess: () => 'full',
      localDelegation: delegationB,
      isDelegatedSession: async (sessionID) => {
        const meta = bSessions.get(sessionID)?.metadata as { yuri?: { delegatedFrom?: unknown } } | undefined;
        return Boolean(meta?.yuri?.delegatedFrom);
      },
    });
    const fleetC = createFleet(policyC.network, {
      getSelfProfile: () =>
        makeSelfProfile('Host-C', 'full', {
          annotations: { alias: 'host-c', tags: [], description: 'C', agentAccess: 'full', defaultWorkdir: dirC, updatedAt: 1 },
        }),
      getSelfAccess: () => 'full',
      runLocalExec: cExecSpy,
      runLocalFile: cFileSpy,
      localDelegation: {
        delegate: cDelegateSpy,
        get: () => undefined,
        list: () => [],
        cancel: async () => {
          throw new Error('not used');
        },
      },
    });
    cleanups.push(() => fleetA.close(), () => fleetB.close(), () => fleetC.close());

    // 1. Cross-tenant direct call rejected with 403
    const crossTenant = await mesh.callRaw(
      'fleet',
      'dev-b',
      new Request('http://fleet.swarm/api/yuri/host/profile'),
      { principal: makeIdentity('dev-a', { accountId: 'other-account' }), signal: new AbortController().signal },
    );
    expect(crossTenant.status).toBe(403);

    // 2. Caller forgery fields rejected on every inbound host endpoint
    const forgeryFields: Array<Record<string, unknown>> = [
      { parentKind: 'session' },
      { parentId: 'forged-parent' },
      { parentDirectory: '/tmp' },
      { caller: { parentKind: 'session', parentId: 'x' } },
      { principal: idC },
      { deviceId: 'dev-c' },
    ];
    for (const op of ['delegate', 'status', 'cancel', 'exec', 'read', 'write', 'edit', 'grep'] as const) {
      for (const forged of forgeryFields) {
        const res = await mesh.callRaw(
          'fleet',
          'dev-b',
          new Request(`http://fleet.swarm/api/yuri/host/${op}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(forged),
          }),
          { principal: idA, signal: new AbortController().signal },
        );
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'validation_error' });
      }
    }

    // 3. Direct multi-hop attempts (host != 'self') denied 403
    for (const op of ['delegate', 'status', 'cancel', 'exec', 'read', 'write', 'edit', 'grep'] as const) {
      const res = await mesh.callRaw(
        'fleet',
        'dev-b',
        new Request(`http://fleet.swarm/api/yuri/host/${op}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ host: 'host-c', command: 'whoami', prompt: 'hop', path: 'x' }),
        }),
        { principal: idA, signal: new AbortController().signal },
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'delegation_recursion_denied' });
    }
    const profileHop = await mesh.callRaw(
      'fleet',
      'dev-b',
      new Request('http://fleet.swarm/api/yuri/host/profile?host=host-c', { method: 'GET' }),
      { principal: idA, signal: new AbortController().signal },
    );
    expect(profileHop.status).toBe(403);
    expect(await profileHop.json()).toMatchObject({ code: 'delegation_recursion_denied' });

    // 4. A delegates to B -> cross-session & cross-device isolation + delegated session anti-hop
    const callerA1: FleetSkillCaller = { parentKind: 'session', parentId: 'ses-a-1' };
    const callerA2: FleetSkillCaller = { parentKind: 'session', parentId: 'ses-a-2' };
    const dlgA = (await fleetA.delegate(
      { host: 'host-b', task: 'run on B', wait: 'sync', launchKey: 'shared-lk' },
      callerA1,
    )) as RemoteDelegationRecord;
    expect(dlgA.status).toBe('completed');
    expect(dlgA.remoteSessionId).toBe('ses-b-1');

    await expect(fleetA.getStatus({ delegationId: dlgA.id }, callerA2)).rejects.toMatchObject({ status: 404, code: 'delegation_not_found' });
    expect(((await fleetA.getStatus({ parentId: 'ses-a-1', limit: 10 }, callerA2)) as { delegations: unknown[] }).delegations).toEqual([]);
    await expect(fleetA.cancel(dlgA.id, callerA2)).rejects.toMatchObject({ status: 404, code: 'delegation_not_found' });
    await expect(fleetA.delegate({ host: 'host-b', delegationId: dlgA.id, task: 'hijack' }, callerA2)).rejects.toMatchObject({
      status: 403,
      code: 'delegation_forbidden',
    });
    await expect(fleetA.delegate({ host: 'host-b', task: 'collide', launchKey: 'shared-lk' }, callerA2)).rejects.toMatchObject({
      status: 409,
      code: 'launch_key_conflict',
    });

    const cReadA = await mesh.callRaw(
      'fleet',
      'dev-b',
      new Request('http://fleet.swarm/api/yuri/host/status', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ delegationId: dlgA.id }),
      }),
      { principal: idC, signal: new AbortController().signal },
    );
    expect(cReadA.status).toBe(404);
    const cCancelA = await mesh.callRaw(
      'fleet',
      'dev-b',
      new Request('http://fleet.swarm/api/yuri/host/cancel', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ delegationId: dlgA.id }),
      }),
      { principal: idC, signal: new AbortController().signal },
    );
    expect(cCancelA.status).toBe(404);

    // Delegated session ses-b-1 on B MUST NOT hop to C
    const delegatedCallerOnB: FleetSkillCaller = { parentKind: 'session', parentId: 'ses-b-1' };
    await expect(fleetB.delegate({ host: 'host-c', task: 'hop' }, delegatedCallerOnB)).rejects.toMatchObject({
      status: 403,
      code: 'delegation_recursion_denied',
    });
    await expect(fleetB.execOnHost({ host: 'host-c', command: 'whoami' }, delegatedCallerOnB)).rejects.toMatchObject({
      status: 403,
      code: 'delegation_recursion_denied',
    });
    await expect(fleetB.fileOnHost('read', { host: 'host-c', path: 'secret.txt' }, delegatedCallerOnB)).rejects.toMatchObject({
      status: 403,
      code: 'delegation_recursion_denied',
    });
    expect(cExecSpy).not.toHaveBeenCalled();
    expect(cFileSpy).not.toHaveBeenCalled();
    expect(cDelegateSpy).not.toHaveBeenCalled();

    // Normal session on B CAN reach C
    const normalRes = await fleetB.execOnHost({ host: 'host-c', command: 'whoami' }, { parentKind: 'session', parentId: 'ses-b-normal' });
    expect(normalRes).toMatchObject({ ok: true, stdout: 'on-c' });
    expect(cExecSpy).toHaveBeenCalledTimes(1);

    // 5. Broken peer isolation + registerFleetSkill HTTP route integration
    mesh.addRawOffer(
      {
        id: 'offer-broken',
        service: 'fleet',
        deviceId: 'dev-broken',
        instanceId: 'inst-broken',
        revision: 'rev-1',
        expiresAt: Date.now() + 60_000,
        metadata: { name: 'Broken' },
      },
      async () => {
        throw new Error('simulated transport outage');
      },
    );

    const router = new GatewayRouter();
    registerFleetSkill(router, {
      fleet: fleetA,
      getAuthHeaders: () => ({ authorization: 'Bearer test-bridge-token' }),
      getClientIp: () => '127.0.0.1',
      createClient: () => ({
        session: {
          get: async ({ sessionID }) => ({
            id: sessionID,
            metadata: { yuri: { scheduledTaskSkill: { hostOrigin: 'http://127.0.0.1:8080' } } },
          }),
        },
      }),
      hostOrigin: 'http://127.0.0.1:8080',
    });

    const callSkill = async (operation: string, input: Record<string, unknown>) =>
      Effect.runPromise(
        router.handle(
          new Request(`http://127.0.0.1:8080${FLEET_SKILL_PATH}`, {
            method: 'POST',
            headers: {
              authorization: 'Bearer test-bridge-token',
              'content-type': 'application/json',
            },
            body: JSON.stringify({ operation, input, sessionID: 'ses-skill-1' }),
          }),
        ),
      );

    policyA.updateProfile({ deviceId: 'dev-b', name: 'GPU Station', description: 'CUDA & Docker', expectedRevision: 0 });
    const listRes = await callSkill('fleet-list', {});
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({ hosts: [{ id: 'swarm:dev-b', name: 'GPU Station', annotations: { description: 'CUDA & Docker' } }] });
    expect(await fleetA.formatFleetContext()).toContain('name="GPU Station"');

    const writeRes = await callSkill('host-write', { host: 'host-b', path: 'hello.txt', content: 'from-skill\n' });
    expect(writeRes.status).toBe(200);
    expect(await writeRes.json()).toMatchObject({ bytes: 11, hostId: 'swarm:dev-b' });

    const execRes = await callSkill('host-exec', { host: 'GPU Station', command: 'printf "via-skill"', cwd: dirB });
    expect(execRes.status).toBe(200);
    expect(await execRes.json()).toMatchObject({ ok: true, stdout: 'via-skill', hostId: 'swarm:dev-b', hostName: 'GPU Station' });
  });
});
