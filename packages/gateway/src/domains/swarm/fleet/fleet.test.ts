import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { openSqliteDb, type SqliteDb } from '../../../core/sqlite.ts';
import { GatewayRouter } from '../../../core/router.ts';
import { FLEET_SKILL_PATH, registerFleetSkill, type FleetSkillAdapter, type FleetSkillCaller } from '../../gui-customization/fleet.ts';
import type { AgentHostAccess, FleetHostNode, FleetSnapshot, MachineProfile } from '../../remote-hosts/fleet-types.ts';
import { createRemoteDelegationService } from '../../remote-delegation/index.ts';
import type { LocalOpenCodeClientLike, RemoteDelegationRecord } from '../../remote-delegation/types.ts';
import type { Caller, Handler, Identity, Network, Offer } from '../contracts.ts';
import { openDevicePolicies } from '../permissions.ts';
import { createFleet } from './index.ts';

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

function makeSelfNode(id: string, name: string, access: AgentHostAccess = 'full', overrides: Partial<FleetHostNode> = {}): FleetHostNode {
  return {
    id: 'self',
    role: 'hub',
    name,
    source: 'local',
    state: 'connected',
    available: true,
    instanceId: id,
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
  connect(self: Identity, opts?: { now?: () => number }): Network;
  addRawOffer(offer: Offer, handler?: Handler): void;
  removeOffer(offerId: string): void;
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

function makeBaseAdapter(snapshot: FleetSnapshot): FleetSkillAdapter & { readonly formatFleetContext: () => Promise<string> } {
  return {
    listFleet: vi.fn(async (opts) => {
      if (opts?.host) {
        const needle = opts.host.trim();
        const nodes = [snapshot.self, ...snapshot.hosts];
        const found = nodes.find(
          (n) => n.id === needle || n.annotations.alias?.toLowerCase() === needle.toLowerCase() || n.name === needle,
        );
        if (!found) throw Object.assign(new Error('Host not found'), { code: 'host_not_found', status: 404 });
        return { host: found, models: ['base/model-a'], defaultModel: found.annotations.defaultModel };
      }
      return {
        ...snapshot,
        self: snapshot.self.annotations.agentAccess === 'off' ? undefined : snapshot.self,
        hosts: snapshot.hosts.filter((h) => h.annotations.agentAccess !== 'off'),
      };
    }),
    fileOnHost: vi.fn(async () => ({ text: 'base-file', truncated: false })),
    execOnHost: vi.fn(async () => ({
      ok: true,
      exitCode: 0,
      signal: null,
      stdout: 'base-exec',
      stderr: '',
      truncated: false,
      timedOut: false,
      durationMs: 1,
      cwd: '/tmp',
    })),
    delegate: vi.fn(async () => ({ id: 'base-dlg', status: 'completed' })),
    getStatus: vi.fn(async (input) => (input.delegationId ? { delegation: { id: input.delegationId } } : { delegations: [] })),
    cancel: vi.fn(async (id) => ({ delegation: { id, status: 'cancelled' } })),
    formatFleetContext: vi.fn(async () => ''),
  };
}

describe('swarm fleet discovery, deduplication, profile and lifecycle', () => {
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

  it('publishes fleet service, discovers authorized peers, excludes unauthorized/self/expired/duplicate peers, and cleans up on close', async () => {
    const mesh = createTestMesh();
    const dirA = await mkDir('yuri-yf-a-');
    const dirB = await mkDir('yuri-yf-b-');
    const dirC = await mkDir('yuri-yf-c-');

    const idA = makeIdentity('dev-a');
    const idB = makeIdentity('dev-b');
    const idC = makeIdentity('dev-c');

    let accessB: AgentHostAccess = 'read-only';
    const policyA = await openDevicePolicies(dirA, mesh.connect(idA), async () => 'full');
    const policyB = await openDevicePolicies(dirB, mesh.connect(idB), async () => accessB);
    const policyC = await openDevicePolicies(dirC, mesh.connect(idC), async () => 'full');
    cleanups.push(() => policyA.close(), () => policyB.close(), () => policyC.close());

    // B grants A read-only; C does NOT grant A anything (remains off)
    policyB.update({ deviceId: 'dev-a', access: 'read-only', allowedServices: [], expectedRevision: 0 });

    const snapA: FleetSnapshot = {
      supported: true,
      hubId: 'hub-a',
      self: makeSelfNode('hub-a', 'MacBook-A', 'full'),
      hosts: [
        {
          id: 'ssh-existing',
          role: 'remote',
          name: 'Existing-SSH',
          source: 'ssh',
          state: 'connected',
          available: true,
          instanceId: 'hub-existing',
          annotations: { alias: 'ssh-box', tags: ['ssh'], description: 'configured', agentAccess: 'delegate', updatedAt: 1 },
          projects: [],
        },
        {
          id: 'ssh-disabled',
          role: 'remote',
          name: 'Disabled-SSH',
          source: 'ssh',
          state: 'connected',
          available: true,
          instanceId: 'hub-disabled',
          annotations: { tags: [], description: 'disabled', agentAccess: 'off', updatedAt: 1 },
          projects: [],
        },
      ],
    };

    const snapB: FleetSnapshot = {
      supported: true,
      hubId: 'hub-b',
      self: makeSelfNode('hub-b', 'Linux-GPU-B', 'read-only', {
        annotations: { alias: 'gpu-b', tags: ['gpu', 'cuda'], description: 'GPU Worker B', agentAccess: 'read-only', defaultModel: 'openai/gpt-5', updatedAt: 1 },
        projects: [{ id: 'proj-b', path: '/srv/app', label: 'App' }],
      }),
      hosts: [],
    };

    const snapC: FleetSnapshot = {
      supported: true,
      hubId: 'hub-c',
      self: makeSelfNode('hub-c', 'Secret-C', 'full'),
      hosts: [],
    };

    const baseA = makeBaseAdapter(snapA);
    const fleetA = createFleet(policyA.network, {
      base: baseA,
      hubId: 'hub-a',
      getLocalFleet: async () => snapA,
      getSelfAccess: () => 'full',
      listLocalModels: async () => ['openai/local-a'],
    });
    const fleetB = createFleet(policyB.network, {
      hubId: 'hub-b',
      getLocalFleet: async () => snapB,
      getSelfAccess: async () => accessB,
      listLocalModels: async () => ['openai/gpt-5', 'anthropic/claude-4'],
    });
    const fleetC = createFleet(policyC.network, {
      hubId: 'hub-c',
      getLocalFleet: async () => snapC,
      getSelfAccess: () => 'full',
    });
    cleanups.push(() => fleetA.close(), () => fleetB.close(), () => fleetC.close());

    // Add duplicate offer for existing SSH host (same hubId), disabled host (same hubId), expired offer, and duplicate offer for dev-b
    mesh.addRawOffer({
      id: 'offer-dup-existing',
      service: 'fleet',
      deviceId: 'dev-existing',
      instanceId: 'inst-existing',
      revision: 'rev-1',
      expiresAt: Date.now() + 60_000,
      metadata: { hubId: 'hub-existing', name: 'Existing-SSH' },
    });
    mesh.addRawOffer({
      id: 'offer-dup-disabled',
      service: 'fleet',
      deviceId: 'dev-disabled',
      instanceId: 'inst-disabled',
      revision: 'rev-1',
      expiresAt: Date.now() + 60_000,
      metadata: { hubId: 'hub-disabled', name: 'Disabled-SSH' },
    });
    mesh.addRawOffer({
      id: 'offer-expired',
      service: 'fleet',
      deviceId: 'dev-expired',
      instanceId: 'inst-expired',
      revision: 'rev-1',
      expiresAt: Date.now() - 1_000,
      metadata: { hubId: 'hub-expired', name: 'Expired' },
    });

    const listed = (await fleetA.listFleet()) as { self?: FleetHostNode; hosts: FleetHostNode[] };
    expect(listed.self?.id).toBe('self');
    // Should contain ssh-existing (from base) + swarm:dev-b (authorized), NOT dev-a (self), NOT dev-c (403), NOT dup-existing, NOT dup-disabled, NOT expired
    const hostIds = listed.hosts.map((h) => h.id);
    expect(hostIds).toEqual(['ssh-existing', 'swarm:dev-b']);
    const peerB = listed.hosts.find((h) => h.id === 'swarm:dev-b')!;
    expect(peerB.name).toBe('Linux-GPU-B');
    expect(peerB.annotations.alias).toBe('gpu-b');
    expect(peerB.annotations.tags).toEqual(['gpu', 'cuda']);
    expect(peerB.projects).toEqual([{ id: 'proj-b', path: '/srv/app', label: 'App' }]);

    // Resolve by alias, id, deviceId, and name via listFleet({ host })
    const detail = (await fleetA.listFleet({ host: 'gpu-b' })) as {
      host: FleetHostNode;
      models: string[];
      defaultModel?: string;
    };
    expect(detail.host.id).toBe('swarm:dev-b');
    expect(detail.models).toEqual(['openai/gpt-5', 'anthropic/claude-4']);
    expect(detail.defaultModel).toBe('openai/gpt-5');

    // formatFleetContext includes both ssh-existing and swarm:dev-b
    const xml = await fleetA.formatFleetContext();
    expect(xml).toContain('id="self"');
    expect(xml).toContain('id="ssh-existing"');
    expect(xml).toContain('id="swarm:dev-b"');
    expect(xml).toContain('alias="gpu-b"');
    expect(xml).not.toContain('Secret-C');

    // Cross-tenant direct call to B's handler must be rejected with 403
    const crossTenant = await mesh.callRaw(
      'fleet',
      'dev-b',
      new Request('http://fleet.swarm/api/yuri/host/profile'),
      { principal: makeIdentity('dev-a', { accountId: 'other-account' }), signal: new AbortController().signal },
    );
    expect(crossTenant.status).toBe(403);

    // Tightening B host self access to 'off' immediately hides B and denies profile
    accessB = 'off';
    const listedAfterOff = (await fleetA.listFleet()) as { hosts: FleetHostNode[] };
    expect(listedAfterOff.hosts.map((h) => h.id)).toEqual(['ssh-existing']);

    // Closing fleetB withdraws publication and rejects direct inbound with 503
    await fleetB.close();
    expect(policyA.network.list('fleet').some((o) => o.deviceId === 'dev-b')).toBe(false);
    const closedRes = await fleetB.handle(
      new Request('http://fleet.swarm/api/yuri/host/profile'),
      { principal: idA, signal: new AbortController().signal },
    );
    expect(closedRes.status).toBe(503);

    // Closing fleetA degrades gracefully to base adapter
    await fleetA.close();
    const afterCloseA = (await fleetA.listFleet()) as { hosts: FleetHostNode[] };
    expect(afterCloseA.hosts.map((h) => h.id)).toEqual(['ssh-existing']);
  });

  it('deduplicates multiple offers from the same device and reports 409 host_ambiguous on name collision', async () => {
    const mesh = createTestMesh();
    const dirA = await mkDir('yuri-yf-amb-a-');
    const dirB = await mkDir('yuri-yf-amb-b-');
    const dirC = await mkDir('yuri-yf-amb-c-');

    const policyA = await openDevicePolicies(dirA, mesh.connect(makeIdentity('dev-a')), async () => 'full');
    const policyB = await openDevicePolicies(dirB, mesh.connect(makeIdentity('dev-b')), async () => 'read-only');
    const policyC = await openDevicePolicies(dirC, mesh.connect(makeIdentity('dev-c')), async () => 'read-only');
    cleanups.push(() => policyA.close(), () => policyB.close(), () => policyC.close());

    policyB.update({ deviceId: 'dev-a', access: 'read-only', allowedServices: [], expectedRevision: 0 });
    policyC.update({ deviceId: 'dev-a', access: 'read-only', allowedServices: [], expectedRevision: 0 });

    const snapB: FleetSnapshot = { supported: true, hubId: 'hub-b', self: makeSelfNode('hub-b', 'SharedName', 'read-only'), hosts: [] };
    const snapC: FleetSnapshot = { supported: true, hubId: 'hub-c', self: makeSelfNode('hub-c', 'SharedName', 'read-only'), hosts: [] };

    const fleetA = createFleet(policyA.network, { hubId: 'hub-a', getSelfAccess: () => 'full' });
    const fleetB = createFleet(policyB.network, { hubId: 'hub-b', getLocalFleet: async () => snapB, getSelfAccess: () => 'read-only' });
    const fleetC = createFleet(policyC.network, { hubId: 'hub-c', getLocalFleet: async () => snapC, getSelfAccess: () => 'read-only' });
    cleanups.push(() => fleetA.close(), () => fleetB.close(), () => fleetC.close());

    // Add a second older offer for dev-b with an older instanceId -> must deduplicate to a single dev-b node
    mesh.addRawOffer({
      id: 'offer-dev-b-stale-instance',
      service: 'fleet',
      deviceId: 'dev-b',
      instanceId: 'inst-dev-b-old',
      revision: 'rev-0',
      expiresAt: Date.now() + 10_000,
      metadata: { hubId: 'hub-b', name: 'SharedName' },
    });

    const listed = (await fleetA.listFleet()) as { hosts: FleetHostNode[] };
    expect(listed.hosts.map((h) => h.id).sort()).toEqual(['swarm:dev-b', 'swarm:dev-c']);

    await expect(fleetA.listFleet({ host: 'SharedName' })).rejects.toMatchObject({
      status: 409,
      code: 'host_ambiguous',
    });
  });

  it('enforces intersection of device and host access for file/exec tools, executes real remote ops, aborts on downgrade, and delegates base hosts', async () => {
    const mesh = createTestMesh();
    const dirA = await mkDir('yuri-yf-ops-a-');
    const dirB = await mkDir('yuri-yf-ops-b-');

    let hostAccessB: AgentHostAccess = 'full';
    const policyA = await openDevicePolicies(dirA, mesh.connect(makeIdentity('dev-a')), async () => 'full');
    const policyB = await openDevicePolicies(dirB, mesh.connect(makeIdentity('dev-b')), async () => hostAccessB);
    cleanups.push(() => policyA.close(), () => policyB.close());

    const snapA: FleetSnapshot = {
      supported: true,
      hubId: 'hub-a',
      self: makeSelfNode('hub-a', 'Hub-A', 'full'),
      hosts: [
        {
          id: 'legacy-ssh',
          role: 'remote',
          name: 'Legacy-SSH',
          source: 'ssh',
          state: 'connected',
          available: true,
          annotations: { alias: 'legacy', tags: [], description: 'legacy', agentAccess: 'full', updatedAt: 1 },
          projects: [],
        },
      ],
    };
    const snapB: FleetSnapshot = {
      supported: true,
      hubId: 'hub-b',
      self: makeSelfNode('hub-b', 'Worker-B', 'full', {
        annotations: {
          alias: 'worker-b',
          tags: ['linux'],
          description: 'Worker B',
          agentAccess: 'full',
          defaultWorkdir: dirB,
          updatedAt: 1,
        },
      }),
      hosts: [],
    };

    const baseA = makeBaseAdapter(snapA);
    const fleetA = createFleet(policyA.network, {
      base: baseA,
      hubId: 'hub-a',
      getLocalFleet: async () => snapA,
      getSelfAccess: () => 'full',
    });
    const fleetB = createFleet(policyB.network, {
      hubId: 'hub-b',
      getLocalFleet: async () => ({
        ...snapB,
        self: { ...snapB.self, annotations: { ...snapB.self.annotations, agentAccess: hostAccessB } },
      }),
      getSelfAccess: async () => hostAccessB,
    });
    cleanups.push(() => fleetA.close(), () => fleetB.close());

    const caller: FleetSkillCaller = { parentKind: 'session', parentId: 'ses-a1' };

    // 1. Device policy = delegate, host = full -> intersection is delegate -> file & exec denied
    policyB.update({ deviceId: 'dev-a', access: 'delegate', allowedServices: [], expectedRevision: 0 });
    await expect(
      fleetA.fileOnHost('write', { host: 'worker-b', path: 'blocked.txt', content: 'nope' }, caller),
    ).rejects.toMatchObject({ status: 403, code: 'host_access_denied' });
    await expect(
      fleetA.execOnHost({ host: 'worker-b', command: 'echo blocked' }, caller),
    ).rejects.toMatchObject({ status: 403, code: 'host_access_denied' });
    expect(existsSync(path.join(dirB, 'blocked.txt'))).toBe(false);

    // 2. Device policy = full, host = delegate -> intersection is still delegate -> denied
    policyB.update({ deviceId: 'dev-a', access: 'full', allowedServices: [], expectedRevision: 1 });
    hostAccessB = 'delegate';
    await expect(
      fleetA.fileOnHost('write', { host: 'worker-b', path: 'blocked2.txt', content: 'nope' }, caller),
    ).rejects.toMatchObject({ status: 403, code: 'host_access_denied' });
    await expect(
      fleetA.execOnHost({ host: 'worker-b', command: 'echo blocked' }, caller),
    ).rejects.toMatchObject({ status: 403, code: 'host_access_denied' });
    expect(existsSync(path.join(dirB, 'blocked2.txt'))).toBe(false);

    // 3. Both full -> write, edit, grep, read, exec succeed on real dirB (using remote defaultWorkdir) without touching dirA
    hostAccessB = 'full';
    const written = await fleetA.fileOnHost('write', { host: 'worker-b', path: 'sub/note.txt', content: 'alpha\nbeta\n' }, caller);
    expect(written).toEqual({ bytes: 11 });
    const edited = await fleetA.fileOnHost('edit', { host: 'worker-b', path: 'sub/note.txt', edits: [{ oldText: 'alpha', newText: 'ALPHA' }] }, caller);
    expect(edited).toEqual({ replacements: 1 });
    const grepped = await fleetA.fileOnHost('grep', { host: 'worker-b', path: 'sub', pattern: 'ALPHA' }, caller);
    expect(grepped).toMatchObject({ text: expect.stringContaining('note.txt:1:ALPHA'), truncated: false });
    const readRes = await fleetA.fileOnHost('read', { host: 'worker-b', path: 'sub/note.txt', offset: 2 }, caller);
    expect(readRes).toEqual({ text: 'beta\n', truncated: false });
    expect(await readFile(path.join(dirB, 'sub/note.txt'), 'utf8')).toBe('ALPHA\nbeta\n');
    expect(existsSync(path.join(dirA, 'sub/note.txt'))).toBe(false);

    const execRes = await fleetA.execOnHost({ host: 'worker-b', command: 'printf "swarm-exec-ok"', cwd: dirB }, caller);
    expect(execRes).toMatchObject({ ok: true, exitCode: 0, stdout: 'swarm-exec-ok', cwd: dirB });

    // 4. Live policy downgrade aborts running exec and returns 403
    const slowExec = fleetA.execOnHost({ host: 'worker-b', command: 'sleep 5', cwd: dirB }, caller);
    await new Promise((resolve) => setTimeout(resolve, 60));
    policyB.update({ deviceId: 'dev-a', access: 'delegate', allowedServices: [], expectedRevision: 2 });
    await expect(slowExec).rejects.toMatchObject({ status: 403, code: 'host_access_denied' });

    // 5. Base hosts ('self' and 'legacy-ssh') still pass through to base adapter
    await fleetA.fileOnHost('read', { host: 'self', path: 'a.txt' }, caller);
    expect(baseA.fileOnHost).toHaveBeenCalledTimes(1);
    await fleetA.execOnHost({ host: 'legacy', command: 'echo hi' }, caller);
    expect(baseA.execOnHost).toHaveBeenCalledTimes(1);
  });

  it('supports end-to-end swarm delegation (sync, async wake-up, follow-up, cancel, launchKey idempotency, model suggestions, SQLite persistence)', async () => {
    const mesh = createTestMesh();
    const dirA = await mkDir('yuri-yf-dlg-a-');
    const dirB = await mkDir('yuri-yf-dlg-b-');

    const dbA = await openSqliteDb(path.join(dirA, 'client.sqlite'));
    const dbB = await openSqliteDb(path.join(dirB, 'host.sqlite'));
    dbs.push(dbA, dbB);

    const policyA = await openDevicePolicies(dirA, mesh.connect(makeIdentity('dev-a')), async () => 'full');
    const policyB = await openDevicePolicies(dirB, mesh.connect(makeIdentity('dev-b')), async () => 'delegate');
    cleanups.push(() => policyA.close(), () => policyB.close());

    // Start with read-only to confirm delegate is blocked before granting delegate
    policyB.update({ deviceId: 'dev-a', access: 'read-only', allowedServices: [], expectedRevision: 0 });

    // In-process stub OpenCode client on host B for real createRemoteDelegationService
    let sessionSeq = 0;
    const sessions = new Map<string, {
      id: string;
      metadata: Record<string, unknown>;
      active: boolean;
      messages: Array<Record<string, unknown>>;
      interrupted: boolean;
      model?: string;
    }>();
    let deferCompletion = false;
    const deferredCompleters: Array<() => void> = [];

    const localClientB: LocalOpenCodeClientLike = {
      session: {
        create: async (input: { metadata?: Record<string, unknown> }) => {
          const id = `ses-b-${++sessionSeq}`;
          sessions.set(id, { id, metadata: input.metadata ?? {}, active: false, messages: [], interrupted: false });
          return { id };
        },
        switchModel: async (input: { sessionID: string; model: { providerID: string; id: string } }) => {
          const s = sessions.get(input.sessionID);
          if (s) s.model = `${input.model.providerID}/${input.model.id}`;
        },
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

    const snapB: FleetSnapshot = {
      supported: true,
      hubId: 'hub-b',
      self: makeSelfNode('hub-b', 'Worker-B', 'delegate', {
        annotations: { alias: 'worker-b', tags: [], description: 'Worker B', agentAccess: 'delegate', defaultWorkdir: dirB, updatedAt: 1 },
      }),
      hosts: [],
    };

    const remoteDelegationB = createRemoteDelegationService({
      db: dbB,
      pollIntervalMs: 25,
      catalog: async () => new Map([['openai/gpt-5', ['high']], ['anthropic/claude-4', []]]),
      getFleet: async () => snapB,
      resolveHost: async (ref) => {
        if (ref === 'self') return snapB.self;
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
    const baseA = makeBaseAdapter({
      supported: true,
      hubId: 'hub-a',
      self: makeSelfNode('hub-a', 'Hub-A', 'full'),
      hosts: [],
    });

    const fleetA = createFleet(policyA.network, {
      base: baseA,
      hubId: 'hub-a',
      getSelfAccess: () => 'full',
      db: dbA,
      pollIntervalMs: 25,
      onDelegationSettled: (record) => {
        settledWakeups.push(record);
      },
    });
    const fleetB = createFleet(policyB.network, {
      hubId: 'hub-b',
      getLocalFleet: async () => snapB,
      getSelfAccess: () => 'delegate',
      localDelegation: remoteDelegationB,
    });
    cleanups.push(() => fleetA.close(), () => fleetB.close());

    const caller: FleetSkillCaller = { parentKind: 'session', parentId: 'ses-a-main' };

    // 1. Blocked when device only has read-only
    await expect(
      fleetA.delegate({ host: 'worker-b', task: 'hello', wait: 'sync' }, caller),
    ).rejects.toMatchObject({ status: 403, code: 'host_access_denied' });

    // 2. Grant delegate -> sync delegation completes and sets delegatedFrom metadata on host B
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

    // 3. Idempotent launchKey replay returns the exact same delegation without creating a second session
    const replayed = (await fleetA.delegate(
      { host: 'worker-b', task: 'compute 2+2', wait: 'sync', launchKey: 'k-sync-1', model: 'openai/gpt-5' },
      caller,
    )) as RemoteDelegationRecord;
    expect(replayed.id).toBe(dlg.id);
    expect(sessionSeq).toBe(1);

    // 4. getStatus single & list
    const singleStatus = (await fleetA.getStatus({ delegationId: dlg.id }, caller)) as { delegation: RemoteDelegationRecord };
    expect(singleStatus.delegation.id).toBe(dlg.id);
    expect(singleStatus.delegation.hostId).toBe('swarm:dev-b');
    const listedStatus = (await fleetA.getStatus({ limit: 10 }, caller)) as { delegations: RemoteDelegationRecord[] };
    expect(listedStatus.delegations.some((item) => item.id === dlg.id)).toBe(true);

    // 5. Follow-up continues the same remote session
    const followUp = (await fleetA.delegate(
      { host: 'worker-b', delegationId: dlg.id, task: 'now multiply by 3', wait: 'sync' },
      caller,
    )) as RemoteDelegationRecord;
    expect(followUp.id).toBe(dlg.id);
    expect(followUp.status).toBe('completed');
    expect(followUp.report?.reply).toBe('reply:now multiply by 3');
    expect(sessionSeq).toBe(1);

    // 6. Model mismatch preserves 409 delegation_model_unavailable + details.suggestions
    await expect(
      fleetA.delegate({ host: 'worker-b', task: 'bad model', model: 'openai/gpt-99', wait: 'sync' }, caller),
    ).rejects.toMatchObject({
      status: 409,
      code: 'delegation_model_unavailable',
      details: expect.objectContaining({ suggestions: expect.arrayContaining(['openai/gpt-5']) }),
    });

    // 7. Async delegation + cancel interrupts remote session
    deferCompletion = true;
    const runningDlg = (await fleetA.delegate(
      { host: 'worker-b', task: 'long running task', wait: 'async', model: 'openai/gpt-5' },
      caller,
    )) as RemoteDelegationRecord;
    expect(runningDlg.status).toBe('running');
    const cancelled = (await fleetA.cancel(runningDlg.id, caller)) as { delegation: RemoteDelegationRecord };
    expect(cancelled.delegation.status).toBe('cancelled');
    expect(sessions.get(runningDlg.remoteSessionId!)?.interrupted).toBe(true);

    // 8. Async delegation settles and invokes onDelegationSettled wake-up
    const asyncWakeDlg = (await fleetA.delegate(
      { host: 'worker-b', task: 'wake me up', wait: 'async', model: 'openai/gpt-5' },
      caller,
    )) as RemoteDelegationRecord;
    expect(asyncWakeDlg.status).toBe('running');
    const finishAsync = deferredCompleters.pop()!;
    finishAsync();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(settledWakeups.some((r) => r.id === asyncWakeDlg.id && r.status === 'completed')).toBe(true);

    // 9. Restart persistence: a new createFleet using the same SQLite dbA still resolves status/cancel for prior delegation
    await fleetA.close();
    const fleetARestored = createFleet(policyA.network, {
      base: baseA,
      hubId: 'hub-a',
      getSelfAccess: () => 'full',
      db: dbA,
    });
    cleanups.push(() => fleetARestored.close());
    const restoredStatus = (await fleetARestored.getStatus({ delegationId: dlg.id }, caller)) as { delegation: RemoteDelegationRecord };
    expect(restoredStatus.delegation.id).toBe(dlg.id);
    expect(restoredStatus.delegation.status).toBe('completed');
  });

  it('blocks caller forgery, cross-device/cross-session delegation theft, and multi-hop forwarding (A -> B -> C)', async () => {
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

    // B allows both A and C full access; C allows B full access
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

    const snapB: FleetSnapshot = {
      supported: true,
      hubId: 'hub-b',
      self: makeSelfNode('hub-b', 'Host-B', 'full', {
        annotations: { alias: 'host-b', tags: [], description: 'B', agentAccess: 'full', defaultWorkdir: dirB, updatedAt: 1 },
      }),
      hosts: [],
    };
    const snapC: FleetSnapshot = {
      supported: true,
      hubId: 'hub-c',
      self: makeSelfNode('hub-c', 'Host-C', 'full', {
        annotations: { alias: 'host-c', tags: [], description: 'C', agentAccess: 'full', defaultWorkdir: dirC, updatedAt: 1 },
      }),
      hosts: [],
    };

    const delegationB = createRemoteDelegationService({
      db: dbB,
      pollIntervalMs: 20,
      catalog: async () => new Map([['openai/gpt-5', []]]),
      getFleet: async () => snapB,
      resolveHost: async (ref) => {
        if (ref === 'self') return snapB.self;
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
      hubId: 'hub-a',
      getSelfAccess: () => 'full',
      resolveCallerModel: async (caller) => (caller.parentId === 'ses-a-1' ? { providerID: 'openai', modelID: 'gpt-5' } : undefined),
    });
    const fleetB = createFleet(policyB.network, {
      hubId: 'hub-b',
      getLocalFleet: async () => snapB,
      getSelfAccess: () => 'full',
      localDelegation: delegationB,
      isDelegatedSession: async (sessionID) => {
        const meta = bSessions.get(sessionID)?.metadata as { yuri?: { delegatedFrom?: unknown } } | undefined;
        return Boolean(meta?.yuri?.delegatedFrom);
      },
    });
    const fleetC = createFleet(policyC.network, {
      hubId: 'hub-c',
      getLocalFleet: async () => snapC,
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

    // 1. Caller forgery fields must be rejected on every inbound host endpoint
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

    // 2. Direct multi-hop attempts (passing host != 'self') on B's inbound endpoints must be denied 403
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

    // Unknown extra field on exec is rejected with 400
    const badExec = await mesh.callRaw(
      'fleet',
      'dev-b',
      new Request('http://fleet.swarm/api/yuri/host/exec', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'echo ok', unexpectedField: 123 }),
      }),
      { principal: idA, signal: new AbortController().signal },
    );
    expect(badExec.status).toBe(400);

    // 3. A (ses-a-1) delegates to B (inherits model via resolveCallerModel) -> creates delegated session ses-b-1
    const callerA1: FleetSkillCaller = { parentKind: 'session', parentId: 'ses-a-1' };
    const callerA2: FleetSkillCaller = { parentKind: 'session', parentId: 'ses-a-2' };
    const dlgA = (await fleetA.delegate(
      { host: 'host-b', task: 'run on B', wait: 'sync', launchKey: 'shared-lk' },
      callerA1,
    )) as RemoteDelegationRecord;
    expect(dlgA.status).toBe('completed');
    expect(dlgA.remoteSessionId).toBe('ses-b-1');

    // 4. Cross-session isolation on same device A: ses-a-2 cannot read, cancel, follow-up, or hijack launchKey of ses-a-1
    await expect(fleetA.getStatus({ delegationId: dlgA.id }, callerA2)).rejects.toMatchObject({
      status: 404,
      code: 'delegation_not_found',
    });
    const listA2 = (await fleetA.getStatus({ parentId: 'ses-a-1', limit: 10 }, callerA2)) as { delegations: RemoteDelegationRecord[] };
    expect(listA2.delegations).toEqual([]);
    await expect(fleetA.cancel(dlgA.id, callerA2)).rejects.toMatchObject({
      status: 404,
      code: 'delegation_not_found',
    });
    await expect(
      fleetA.delegate({ host: 'host-b', delegationId: dlgA.id, task: 'hijack' }, callerA2),
    ).rejects.toMatchObject({ status: 403, code: 'delegation_forbidden' });
    await expect(
      fleetA.delegate({ host: 'host-b', task: 'collide', launchKey: 'shared-lk' }, callerA2),
    ).rejects.toMatchObject({ status: 409, code: 'launch_key_conflict' });

    // 5. Cross-device isolation on host B: device C (even with full access on B) cannot read, list, cancel, or follow-up device A's delegation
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
    const cList = await mesh.callRaw(
      'fleet',
      'dev-b',
      new Request('http://fleet.swarm/api/yuri/host/status', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ limit: 10 }),
      }),
      { principal: idC, signal: new AbortController().signal },
    );
    expect(cList.status).toBe(200);
    expect(await cList.json()).toEqual({ delegations: [] });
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
    const cFollowUpA = await mesh.callRaw(
      'fleet',
      'dev-b',
      new Request('http://fleet.swarm/api/yuri/host/delegate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ delegationId: dlgA.id, prompt: 'hijack from C' }),
      }),
      { principal: idC, signal: new AbortController().signal },
    );
    expect(cFollowUpA.status).toBe(403);

    // 6. Delegated session ses-b-1 running on B MUST NOT hop to C via delegate, execOnHost, or fileOnHost
    const delegatedCallerOnB: FleetSkillCaller = { parentKind: 'session', parentId: 'ses-b-1' };
    await expect(
      fleetB.delegate({ host: 'host-c', task: 'second hop' }, delegatedCallerOnB),
    ).rejects.toMatchObject({ status: 403, code: 'delegation_recursion_denied' });
    await expect(
      fleetB.execOnHost({ host: 'host-c', command: 'whoami' }, delegatedCallerOnB),
    ).rejects.toMatchObject({ status: 403, code: 'delegation_recursion_denied' });
    await expect(
      fleetB.fileOnHost('read', { host: 'host-c', path: 'secret.txt' }, delegatedCallerOnB),
    ).rejects.toMatchObject({ status: 403, code: 'delegation_recursion_denied' });
    expect(cExecSpy).not.toHaveBeenCalled();
    expect(cFileSpy).not.toHaveBeenCalled();
    expect(cDelegateSpy).not.toHaveBeenCalled();

    // 7. A normal non-delegated session on B CAN still reach C
    const normalCallerOnB: FleetSkillCaller = { parentKind: 'session', parentId: 'ses-b-local-normal' };
    const normalRes = await fleetB.execOnHost({ host: 'host-c', command: 'whoami' }, normalCallerOnB);
    expect(normalRes).toMatchObject({ ok: true, stdout: 'on-c' });
    expect(cExecSpy).toHaveBeenCalledTimes(1);
  });

  it('isolates broken peers during discovery and integrates end-to-end with registerFleetSkill HTTP routes', async () => {
    const mesh = createTestMesh();
    const dirA = await mkDir('yuri-yf-e2e-a-');
    const dirB = await mkDir('yuri-yf-e2e-b-');

    const policyA = await openDevicePolicies(dirA, mesh.connect(makeIdentity('dev-a')), async () => 'full');
    const policyB = await openDevicePolicies(dirB, mesh.connect(makeIdentity('dev-b')), async () => 'full');
    cleanups.push(() => policyA.close(), () => policyB.close());

    policyB.update({ deviceId: 'dev-a', access: 'full', allowedServices: [], expectedRevision: 0 });

    const snapB: FleetSnapshot = {
      supported: true,
      hubId: 'hub-b',
      self: makeSelfNode('hub-b', 'Skill-Target-B', 'full', {
        annotations: { alias: 'skill-b', tags: ['gpu'], description: 'Target B', agentAccess: 'full', defaultWorkdir: dirB, updatedAt: 1 },
      }),
      hosts: [],
    };

    const fleetA = createFleet(policyA.network, {
      hubId: 'hub-a',
      getSelfAccess: () => 'full',
      listLocalModels: async () => ['openai/gpt-5'],
    });
    const fleetB = createFleet(policyB.network, {
      hubId: 'hub-b',
      getLocalFleet: async () => snapB,
      getSelfAccess: () => 'full',
      listLocalModels: async () => ['openai/gpt-5'],
    });
    cleanups.push(() => fleetA.close(), () => fleetB.close());

    // Inject a broken peer whose handler throws -> must not block healthy dev-b
    mesh.addRawOffer(
      {
        id: 'offer-broken',
        service: 'fleet',
        deviceId: 'dev-broken',
        instanceId: 'inst-broken',
        revision: 'rev-1',
        expiresAt: Date.now() + 60_000,
        metadata: { hubId: 'hub-broken', name: 'Broken' },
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

    const callSkill = async (operation: string, input: Record<string, unknown>) => {
      const req = new Request(`http://127.0.0.1:8080${FLEET_SKILL_PATH}`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-bridge-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          operation,
          input,
          sessionID: 'ses-skill-1',
        }),
      });
      return Effect.runPromise(router.handle(req));
    };

    const listRes = await callSkill('fleet-list', {});
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { hosts: FleetHostNode[] };
    expect(listBody.hosts.map((h) => h.id)).toEqual(['swarm:dev-b']);

    const writeRes = await callSkill('host-write', { host: 'skill-b', path: 'hello.txt', content: 'from-skill\n' });
    expect(writeRes.status).toBe(200);
    expect(await writeRes.json()).toEqual({ bytes: 11 });

    const readRes = await callSkill('host-read', { host: 'skill-b', path: 'hello.txt' });
    expect(readRes.status).toBe(200);
    expect(await readRes.json()).toEqual({ text: 'from-skill\n', truncated: false });

    const execRes = await callSkill('host-exec', { host: 'skill-b', command: 'printf "via-skill"', cwd: dirB });
    expect(execRes.status).toBe(200);
    expect(await execRes.json()).toMatchObject({ ok: true, stdout: 'via-skill' });
  });
});
