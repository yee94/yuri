import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Effect, Layer, Scope } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { GatewayConfig } from '../../../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive } from '../../../core/event-bus.ts';
import { openSqliteDb, SqliteManagerLive } from '../../../core/sqlite.ts';
import type { CanonicalEvent } from '../../../core/types.ts';
import { createHostUpdateService } from '../../ops/host-update.ts';
import { createSessionIndex } from '../../sessions/session-index.ts';
import type { Caller, Handler, Identity, Mutation, Network, Offer, Replica } from '../contracts.ts';
import { openDevicePolicies } from '../permissions.ts';
import { createSwarmService } from '../service.ts';
import {
  createHostUpdateTaskSource,
  createSessionIndexTaskSource,
  createSwarmTasks,
  type AutomationBackfillBatch,
  type AutomationTaskSource,
  type Task,
  type TasksEventBus,
} from './index.ts';
import type { MemoryRun } from '../automation/contracts.ts';

function makeIdentity(deviceId: string, instanceId: string, accountId = 'acc-1'): Identity {
  return {
    issuerId: 'issuer-1',
    accountId,
    networkId: 'net-1',
    appId: 'yuri',
    deviceId,
    instanceId,
  };
}

function makeFakeReplica() {
  const scopes = new Map<string, Map<string, (string | null)[]>>();
  const listeners = new Set<(scope: string, keys: readonly string[]) => void>();
  const writes: Array<{ scope: string; changes: readonly Mutation[] }> = [];

  const replica: Replica & {
    writes: typeof writes;
    injectRemote(scope: string, key: string, value: string | null): void;
  } = {
    writes,
    scopes: () => [...scopes.keys()],
    get(scope, key) {
      return scopes.get(scope)?.get(key) ?? [];
    },
    *scan(scope, prefix) {
      const map = scopes.get(scope);
      if (!map) return;
      for (const [k, v] of map.entries()) {
        if (k.startsWith(prefix)) yield [k, v];
      }
    },
    async write(scope, changes) {
      writes.push({ scope, changes });
      let map = scopes.get(scope);
      if (!map) {
        map = new Map();
        scopes.set(scope, map);
      }
      const keys: string[] = [];
      for (const c of changes) {
        map.set(c.key, [c.value]);
        keys.push(c.key);
      }
      for (const l of listeners) l(scope, keys);
    },
    vector(scope) {
      return { local: scopes.get(scope)?.size ?? 0 };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    injectRemote(scope, key, value) {
      let map = scopes.get(scope);
      if (!map) {
        map = new Map();
        scopes.set(scope, map);
      }
      map.set(key, [value]);
      for (const l of listeners) l(scope, [key]);
    },
  };
  return replica;
}

function makeEventBus(): TasksEventBus & { published: Array<{ type: string; properties?: Record<string, unknown> }> } {
  const published: Array<{ type: string; properties?: Record<string, unknown> }> = [];
  const listeners = new Set<(event: { type: string; properties?: Record<string, unknown> }) => void>();
  return {
    published,
    publish(event) {
      published.push(event);
      for (const l of listeners) l(event);
      return Effect.void;
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

describe('Swarm tasks service', () => {
  it('runs in local-only mode without Swarm login, enforces strict local sanitization and avoids redundant change tips', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'swarm-tasks-local-'));
    const bus = makeEventBus();
    const indexState = {
      active: true,
      completed: 3,
      total: 10,
      pendingDirectories: ['/secret/path/a', '/secret/path/b'],
      failedDirectories: ['/secret/path/c'],
    };
    const indexSource = createSessionIndexTaskSource({
      readSyncState: () => indexState,
      eventBus: bus,
    });
    const hostRetryCalls: Array<Record<string, unknown>> = [];
    const failedOp = {
      id: 'op-1',
      status: 'failed',
      version: '0.5.0',
      channel: 'stable',
      updatedAt: 1700000001000,
    };
    const hostSource = createHostUpdateTaskSource({
      readCachedState: () => ({ channel: 'stable', operation: failedOp }),
      hostUpdate: {
        get: async (channel) => ({
          supported: true,
          currentVersion: '0.4.0',
          channel: channel ?? 'stable',
          update: { version: '0.5.0', planId: 'plan-050' },
          operation: failedOp,
        }),
        start: async (plan) => {
          hostRetryCalls.push(plan);
          return { status: 'checking' };
        },
      },
    });

    const service = createSwarmService(
      root,
      {
        ready: async () => {},
        getNetwork: () => null,
        status: async () => ({ available: true, connected: false, devices: [] }),
        onIdentityChange: () => () => {},
        handleHttp: async () => Response.json({ ok: true }),
        close: async () => {},
      },
      async () => ({ handle: async () => new Response(), close() {} }),
      undefined,
      {
        eventBus: bus,
        deviceName: 'My Mac',
        localSources: [indexSource, hostSource],
      },
    );

    const send = (sub: string, method = 'GET', body?: unknown) =>
      service.handle(
        new Request(`http://local/api/yuri/swarm/${sub}`, {
          method,
          ...(body !== undefined
            ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
            : {}),
        }),
      );

    try {
      // Works locally even when Swarm is signed out (never 503!)
      const initial = await send('tasks');
      expect(initial.status).toBe(200);
      const initialJson = (await initial.json()) as { tasks: Task[]; partial: boolean; selfInstanceId: string };
      expect(initialJson.partial).toBe(false);
      expect(initialJson.selfInstanceId).toBe('local');
      expect(initialJson.tasks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'session-index',
            sourceInstance: 'local',
            state: 'running',
            progress: { completed: 3, total: 10, unit: 'directories' },
            detail: { pendingDirectories: 2, failedDirectories: 1 },
          }),
          expect.objectContaining({
            id: 'host-update:0.5.0',
            kind: 'host-update',
            sourceInstance: 'local',
            state: 'failed',
            actions: ['retry'],
          }),
        ]),
      );
      // Must never leak raw filesystem paths!
      expect(JSON.stringify(initialJson)).not.toContain('/secret/path');

      // Reject forged remote sourceInstance on POST /tasks/local
      const forged = await send('tasks/local', 'POST', {
        tasks: [
          {
            id: 'dl-1',
            sourceInstance: 'other-machine-inst',
            kind: 'client-update',
            state: 'running',
            updatedAt: 1700000002000,
            revision: 1,
            actions: [],
          },
        ],
      });
      expect(forged.status).toBe(403);

      // Reject Gateway-authoritative kinds (memory, session-index, host-update) on POST /tasks/local
      for (const disallowed of ['memory', 'session-index', 'host-update']) {
        const badKind = await send('tasks/local', 'POST', {
          tasks: [
            {
              id: `fake-${disallowed}`,
              sourceInstance: 'local',
              kind: disallowed,
              state: 'failed',
              updatedAt: 1700000002000,
              revision: 1,
              actions: ['retry'],
            },
          ],
        });
        expect(badKind.status).toBe(400);
      }

      // Valid local push: strips actions, sensitive fields (sessionTitle, sid, modelID, deviceName spoof) and binds real source
      const pushed = await send('tasks/local', 'POST', {
        tasks: [
          {
            id: 'voice-1',
            sourceInstance: 'local',
            deviceName: 'Spoofed Device',
            kind: 'voice-download',
            state: 'running',
            phase: 'downloading',
            updatedAt: 1700000003000,
            revision: 2,
            actions: ['retry'],
            progress: { completed: 42, total: 100, unit: 'percent' },
            detail: {
              sessionTitle: 'TOP SECRET TITLE',
              sid: 'secret-sid',
              modelID: 'secret-model',
              missingSources: ['x'],
            },
          },
        ],
      });
      expect(pushed.status).toBe(200);
      expect(await pushed.json()).toMatchObject({ accepted: true, count: 1, sourceInstance: 'local' });
      const afterPush = (await (await send('tasks')).json()) as { tasks: Task[]; partial: boolean };
      const voiceTask = afterPush.tasks.find((t) => t.id === 'voice-1');
      expect(voiceTask).toEqual({
        id: 'voice-1',
        sourceInstance: 'local',
        deviceName: 'My Mac',
        kind: 'voice-download',
        state: 'running',
        phase: 'downloading',
        updatedAt: 1700000003000,
        revision: 2,
        actions: [],
        progress: { completed: 42, total: 100, unit: 'percent' },
      });
      expect(JSON.stringify(voiceTask)).not.toContain('TOP SECRET TITLE');
      expect(JSON.stringify(voiceTask)).not.toContain('Spoofed Device');

      const tipsAfterFirst = bus.published.filter((e) => e.type === 'yuri:tasks-changed').length;
      expect(tipsAfterFirst).toBeGreaterThanOrEqual(1);

      // Identical re-push must NOT emit another yuri:tasks-changed event
      await send('tasks/local', 'POST', {
        tasks: [
          {
            id: 'voice-1',
            sourceInstance: 'local',
            kind: 'voice-download',
            state: 'running',
            phase: 'downloading',
            updatedAt: 1700000003000,
            revision: 2,
            actions: ['retry'],
            progress: { completed: 42, total: 100, unit: 'percent' },
          },
        ],
      });
      expect(bus.published.filter((e) => e.type === 'yuri:tasks-changed').length).toBe(tipsAfterFirst);

      // Command local host-update retry with revision check & commandId dedup
      const hostTask = afterPush.tasks.find((t) => t.kind === 'host-update')!;
      const staleCmd = await send('tasks/command', 'POST', {
        id: hostTask.id,
        sourceInstance: 'local',
        revision: hostTask.revision + 99,
        action: 'retry',
        commandId: 'cmd-stale',
      });
      expect(await staleCmd.json()).toMatchObject({ accepted: false });
      expect(hostRetryCalls).toHaveLength(0);

      const okCmd = await send('tasks/command', 'POST', {
        id: hostTask.id,
        sourceInstance: 'local',
        revision: hostTask.revision,
        action: 'retry',
        commandId: 'cmd-host-1',
      });
      expect(await okCmd.json()).toMatchObject({ accepted: true });
      expect(hostRetryCalls).toHaveLength(1);

      // Duplicate commandId is idempotent and does NOT re-execute
      const dupCmd = await send('tasks/command', 'POST', {
        id: hostTask.id,
        sourceInstance: 'local',
        revision: hostTask.revision,
        action: 'retry',
        commandId: 'cmd-host-1',
      });
      expect(await dupCmd.json()).toMatchObject({ accepted: true });
      expect(hostRetryCalls).toHaveLength(1);
    } finally {
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('enforces strict caller permissions on Tandem catalog /tasks and /tasks/command without granting sensitive access by default', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'swarm-tasks-perms-'));
    const self = makeIdentity('dev-mac', 'inst-mac');
    const published = new Map<string, Handler>();
    const rawNetwork: Network = {
      self,
      list: () => [],
      publish(name, _meta, handler) {
        published.set(name, handler);
        return () => {
          published.delete(name);
        };
      },
      request: async () => {
        throw new Error('no peers');
      },
    };
    const policies = await openDevicePolicies(root, rawNetwork);
    const replica = makeFakeReplica();
    const bus = makeEventBus();

    const backfillCommands: Array<{ id: string; action: string; deviceId: string }> = [];
    let backfillBatch: AutomationBackfillBatch = {
      id: 'bf-1',
      revision: 3,
      days: 30,
      state: 'running',
      completed: 12,
      total: 40,
      updatedAt: 1700000010000,
      modelID: 'gpt-5-mini',
    };
    const memoryRun: MemoryRun = {
      jobId: 'job-1',
      consumer: 'memory',
      state: 'leased',
      stage: 'model_dispatched',
      createdAt: 1700000000000,
      updatedAt: 1700000005000,
      attempt: 1,
      retryCount: 0,
      projectId: 'proj-1',
      sid: 'native-sid-1',
      catalogSid: 'cat-sid-1',
      modelID: 'gpt-5-mini',
    };
    const automation: AutomationTaskSource = {
      memoryRuns: async () => ({ items: [memoryRun], total: 1 }),
      listBackfills: async () => [backfillBatch],
      commandBackfill: async (caller, id, action) => {
        backfillCommands.push({ id, action, deviceId: caller.principal.deviceId });
        if (action === 'pause') {
          backfillBatch = { ...backfillBatch, state: 'paused', revision: backfillBatch.revision + 1 };
        }
        return true;
      },
    };
    const hostOp = { id: 'up-1', status: 'failed', version: '0.6.0', channel: 'beta', updatedAt: 1700000009000 };
    const hostRetry = vi.fn(async () => ({ status: 'checking' }));
    const hostSource = createHostUpdateTaskSource({
      readCachedState: () => ({ channel: 'beta', operation: hostOp }),
      hostUpdate: {
        get: async (channel) => ({
          supported: true,
          currentVersion: '0.5.0',
          channel: channel ?? 'beta',
          update: { version: '0.6.0', planId: 'plan-060' },
          operation: hostOp,
        }),
        start: hostRetry,
      },
    });

    let mirrorReady = false;
    const tasks = await createSwarmTasks({
      context: { network: policies.network, replica, dataDir: root },
      policies,
      isMirrorReady: () => mirrorReady,
      deviceName: 'Mac Studio',
      eventBus: bus,
      automation,
      catalog: {
        handle: async () => Response.json({ data: { items: [{ sid: 'cat-sid-1', title: 'Private Design Chat' }] } }),
        close() {},
      },
      localSources: [hostSource],
    });

    // Simulate features.ts wrapping the catalog Tandem service
    const unpub = policies.network.publish('catalog', { mirrorReady: true }, async (request, caller) => {
      const p = new URL(request.url).pathname;
      if (p === '/tasks' || p === '/tasks/command') {
        return tasks.handlePeerRequest(request, caller);
      }
      return Response.json({ code: 'not_found' }, { status: 404 });
    });

    const callAs = (deviceId: string, pathname: string, method = 'GET', body?: unknown) => {
      const handler = published.get('catalog')!;
      const caller: Caller = {
        principal: makeIdentity(deviceId, `inst-${deviceId}`),
        signal: new AbortController().signal,
      };
      return handler(
        new Request(`http://catalog.internal${pathname}`, {
          method,
          ...(body !== undefined
            ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
            : {}),
        }),
        caller,
      );
    };

    try {
      // 1. Not mirrorReady -> remote phone gets 503 mirror_not_ready
      expect((await callAs('phone-default', '/tasks')).status).toBe(503);

      mirrorReady = true;

      // Ready nodes keep replicating without a task for routine sync.
      const defaultRes = await callAs('phone-default', '/tasks');
      expect(defaultRes.status).toBe(200);
      const defaultBody = (await defaultRes.json()) as { tasks: Task[]; partial: boolean };
      expect(defaultBody.tasks).toEqual([]);

      //    - Default member CANNOT call /tasks/command at all (403 at permissions.ts!)
      const defaultCmd = await callAs('phone-default', '/tasks/command', 'POST', {
        id: 'memory-backfill:bf-1',
        sourceInstance: self.instanceId,
        revision: 3,
        action: 'pause',
        commandId: 'cmd-default-1',
      });
      expect(defaultCmd.status).toBe(403);

      // 3. Explicit ['catalog'] only (policyRevision = 1): still NO sensitive tasks and 403 on sensitive commands
      policies.update({ deviceId: 'phone-cat', access: 'off', allowedServices: ['catalog'], expectedRevision: 0 });
      const catOnlyRes = await callAs('phone-cat', '/tasks');
      expect(catOnlyRes.status).toBe(200);
      const catOnlyBody = (await catOnlyRes.json()) as { tasks: Task[] };
      expect(catOnlyBody.tasks.map((t) => t.kind)).toEqual([]);
      expect(
        (
          await callAs('phone-cat', '/tasks/command', 'POST', {
            id: 'memory-backfill:bf-1',
            sourceInstance: self.instanceId,
            revision: 3,
            action: 'pause',
            commandId: 'cmd-cat-1',
          })
        ).status,
      ).toBe(403);

      // 4. Explicit ['catalog', 'knowledge']: sees memory + memory-backfill (with title via catalog lookup!), NOT host-update
      policies.update({
        deviceId: 'phone-know',
        access: 'off',
        allowedServices: ['catalog', 'knowledge'],
        expectedRevision: 0,
      });
      const knowRes = await callAs('phone-know', '/tasks');
      expect(knowRes.status).toBe(200);
      const knowBody = (await knowRes.json()) as { tasks: Task[] };
      expect(knowBody.tasks.map((t) => t.kind).sort()).toEqual(['memory', 'memory-backfill']);
      const memTask = knowBody.tasks.find((t) => t.kind === 'memory')!;
      expect(memTask.phase).toBe('model_dispatched');
      expect(memTask.detail).toMatchObject({
        sid: 'cat-sid-1',
        sessionTitle: 'Private Design Chat',
        modelID: 'gpt-5-mini',
        retryCount: 0,
      });
      const bfTask = knowBody.tasks.find((t) => t.kind === 'memory-backfill')!;
      expect(bfTask.actions).toEqual(['pause', 'cancel']);
      expect(bfTask.progress).toEqual({ completed: 12, total: 40, unit: 'sessions' });

      // Can command memory-backfill on self
      const knowCmd = await callAs('phone-know', '/tasks/command', 'POST', {
        id: bfTask.id,
        sourceInstance: self.instanceId,
        revision: 3,
        action: 'pause',
        commandId: 'cmd-know-1',
      });
      expect(knowCmd.status).toBe(200);
      expect(await knowCmd.json()).toMatchObject({ accepted: true });
      expect(backfillCommands).toEqual([{ id: 'bf-1', action: 'pause', deviceId: 'phone-know' }]);

      // Cannot command host-update (403!)
      const knowHostCmd = await callAs('phone-know', '/tasks/command', 'POST', {
        id: 'host-update:0.6.0',
        sourceInstance: self.instanceId,
        revision: 1,
        action: 'retry',
        commandId: 'cmd-know-host',
      });
      expect(knowHostCmd.status).toBe(403);
      expect(hostRetry).not.toHaveBeenCalled();

      // Cannot trigger 3rd-hop forwarding to another instance!
      const hopCmd = await callAs('phone-know', '/tasks/command', 'POST', {
        id: bfTask.id,
        sourceInstance: 'some-third-node',
        revision: 4,
        action: 'resume',
        commandId: 'cmd-hop-1',
      });
      expect(hopCmd.status).toBe(409);
      expect(await hopCmd.json()).toMatchObject({ accepted: false });

      // 5. Explicit ['catalog', 'node-update']: sees host-update & can retry, NOT memory/memory-backfill
      policies.update({
        deviceId: 'phone-upd',
        access: 'off',
        allowedServices: ['catalog', 'node-update'],
        expectedRevision: 0,
      });
      const updBody = (await (await callAs('phone-upd', '/tasks')).json()) as { tasks: Task[] };
      expect(updBody.tasks.map((t) => t.kind).sort()).toEqual(['host-update']);
      const huTask = updBody.tasks.find((t) => t.kind === 'host-update')!;
      expect(huTask.actions).toEqual(['retry']);
      const updCmd = await callAs('phone-upd', '/tasks/command', 'POST', {
        id: huTask.id,
        sourceInstance: self.instanceId,
        revision: huTask.revision,
        action: 'retry',
        commandId: 'cmd-upd-1',
      });
      expect(updCmd.status).toBe(200);
      expect(await updCmd.json()).toMatchObject({ accepted: true });
      expect(hostRetry).toHaveBeenCalledTimes(1);

      // 6. Revoking knowledge immediately hides memory & memory-backfill from phone-know
      policies.update({
        deviceId: 'phone-know',
        access: 'off',
        allowedServices: ['catalog'],
        expectedRevision: 1,
      });
      const afterRevoke = (await (await callAs('phone-know', '/tasks')).json()) as { tasks: Task[] };
      expect(afterRevoke.tasks.map((t) => t.kind)).toEqual([]);

      // 7. Verify Folio never contains swarm-sync or sessionTitle!
      const allFolioValues = replica.writes.flatMap((w) => w.changes.map((c) => `${w.scope}:${c.key}:${c.value}`));
      expect(allFolioValues.some((s) => s.includes('swarm-sync'))).toBe(false);
      expect(allFolioValues.some((s) => s.includes('Private Design Chat'))).toBe(false);
    } finally {
      unpub();
      await tasks.close();
      policies.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('aggregates peers, marks offline non-terminal tasks unknown while preserving terminal states, hides revoked peers, and never loops Folio writes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'swarm-tasks-agg-'));
    const self = makeIdentity('dev-a', 'inst-a');
    const peerB = makeIdentity('dev-b', 'inst-b');
    const peerC = makeIdentity('dev-c', 'inst-c');
    let peerBOnline = true;
    let peerCRevoked = false;
    const forwardedCommands: Array<{ instanceId: string; body: Record<string, unknown> }> = [];

    const peerBOffer: Offer = {
      id: 'offer-b',
      service: 'catalog',
      deviceId: peerB.deviceId,
      instanceId: peerB.instanceId,
      revision: '1',
      expiresAt: Date.now() + 60_000,
      metadata: { mirrorReady: true, deviceName: 'MacBook Pro' },
    };
    const peerCOffer: Offer = {
      id: 'offer-c',
      service: 'catalog',
      deviceId: peerC.deviceId,
      instanceId: peerC.instanceId,
      revision: '1',
      expiresAt: Date.now() + 60_000,
      metadata: { mirrorReady: true, deviceName: 'Linux Box' },
    };

    const rawNetwork: Network = {
      self,
      list: (service) => {
        if (service !== 'catalog') return [];
        const out: Offer[] = [];
        if (peerBOnline) out.push(peerBOffer);
        out.push(peerCOffer);
        return out;
      },
      publish: () => () => {},
      async request(eligible, req) {
        const target = eligible[0]!;
        const pathname = new URL(req.url).pathname;
        if (target.instanceId === peerC.instanceId) {
          if (peerCRevoked) return Response.json({ code: 'forbidden' }, { status: 403 });
          return Response.json({
            partial: false,
            tasks: [
              {
                id: 'host-update',
                sourceInstance: peerC.instanceId,
                deviceName: 'Linux Box',
                kind: 'host-update',
                state: 'failed',
                updatedAt: 1700000020000,
                revision: 2,
                actions: ['retry'],
              },
            ],
          });
        }
        if (target.instanceId === peerB.instanceId) {
          if (pathname === '/tasks') {
            return Response.json({
              partial: false,
              tasks: [
                {
                  id: 'memory-backfill:b-run',
                  sourceInstance: peerB.instanceId,
                  deviceName: 'MacBook Pro',
                  kind: 'memory-backfill',
                  state: 'running',
                  updatedAt: 1700000025000,
                  revision: 5,
                  actions: ['pause', 'cancel'],
                  progress: { completed: 8, total: 20, unit: 'sessions' },
                },
                {
                  id: 'client-update',
                  sourceInstance: peerB.instanceId,
                  deviceName: 'MacBook Pro',
                  kind: 'client-update',
                  state: 'completed',
                  updatedAt: 1700000015000,
                  revision: 2,
                  actions: [],
                },
              ],
            });
          }
          if (pathname === '/tasks/command') {
            const body = (await req.json()) as Record<string, unknown>;
            forwardedCommands.push({ instanceId: target.instanceId, body });
            return Response.json({ accepted: true, revision: 6 });
          }
        }
        return Response.json({ code: 'not_found' }, { status: 404 });
      },
    };

    const policies = await openDevicePolicies(root, rawNetwork);
    const replica = makeFakeReplica();
    const bus = makeEventBus();
    const tasks = await createSwarmTasks({
      context: { network: policies.network, replica, dataDir: root },
      policies,
      isMirrorReady: () => true,
      deviceName: 'Mac mini',
      eventBus: bus,
      peerCacheTtlMs: 0,
    });

    const ownerCaller: Caller = { principal: self, signal: new AbortController().signal };
    const getTasks = async () =>
      (await (await tasks.handle(new Request('http://local/api/yuri/swarm/tasks'), ownerCaller)).json()) as {
        tasks: Task[];
        partial: boolean;
      };

    try {
      // Inject peer B summaries into Folio (one running, one completed) + tampered kind in catalog scope
      const spacePrefix = tasks.scopePrefix;
      const writesBefore = replica.writes.length;
      replica.injectRemote(
        `${spacePrefix}knowledge`,
        `task/${encodeURIComponent(peerB.instanceId)}/${encodeURIComponent('memory-backfill:b-run')}`,
        JSON.stringify({
          id: 'memory-backfill:b-run',
          sourceInstance: peerB.instanceId,
          deviceId: peerB.deviceId,
          deviceName: 'MacBook Pro',
          kind: 'memory-backfill',
          state: 'running',
          updatedAt: 1700000024000,
          revision: 4,
          actions: ['cancel'], // malicious external partition trying to inject actions -> must be ignored!
        }),
      );
      replica.injectRemote(
        `${spacePrefix}catalog`,
        `task/${encodeURIComponent(peerB.instanceId)}/${encodeURIComponent('client-update')}`,
        JSON.stringify({
          id: 'client-update',
          sourceInstance: peerB.instanceId,
          deviceId: peerB.deviceId,
          deviceName: 'MacBook Pro',
          kind: 'client-update',
          state: 'completed',
          updatedAt: 1700000015000,
          revision: 2,
        }),
      );
      // Tampered: memory-backfill stuffed into public catalog scope -> MUST be ignored!
      replica.injectRemote(
        `${spacePrefix}catalog`,
        `task/${encodeURIComponent(peerB.instanceId)}/${encodeURIComponent('tampered-mem')}`,
        JSON.stringify({
          id: 'tampered-mem',
          sourceInstance: peerB.instanceId,
          deviceId: peerB.deviceId,
          kind: 'memory-backfill',
          state: 'running',
          updatedAt: 1700000030000,
          revision: 1,
        }),
      );

      // Anti-loop invariant: receiving remote Folio ops MUST NEVER trigger any replica.write!
      expect(replica.writes.length).toBe(writesBefore);

      // 1. Both peers online -> live tasks shown with live actions, tampered task absent
      const onlineView = await getTasks();
      expect(onlineView.partial).toBe(false);
      expect(onlineView.tasks.find((t) => t.id === 'tampered-mem')).toBeUndefined();
      expect(onlineView.tasks.find((t) => t.id === 'memory-backfill:b-run')).toMatchObject({
        state: 'running',
        revision: 5,
        actions: ['pause', 'cancel'],
      });

      // 2. Forward command 1 hop to online peer B
      const cmdRes = await tasks.handle(
        new Request('http://local/api/yuri/swarm/tasks/command', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id: 'memory-backfill:b-run',
            sourceInstance: peerB.instanceId,
            revision: 5,
            action: 'pause',
            commandId: 'fwd-1',
          }),
        }),
        ownerCaller,
      );
      expect(await cmdRes.json()).toMatchObject({ accepted: true, revision: 6 });
      expect(forwardedCommands).toHaveLength(1);

      // 3. Peer B goes offline -> partial: true, running task becomes 'unknown' with actions: [], completed task stays 'completed' with actions: []
      peerBOnline = false;
      const offlineView = await getTasks();
      expect(offlineView.partial).toBe(true);
      expect(offlineView.tasks.find((t) => t.id === 'memory-backfill:b-run')).toMatchObject({
        state: 'unknown',
        actions: [],
      });
      expect(offlineView.tasks.find((t) => t.id === 'client-update')).toMatchObject({
        state: 'completed',
        actions: [],
      });
      // Offline command returns accepted: false
      const offlineCmd = await tasks.handle(
        new Request('http://local/api/yuri/swarm/tasks/command', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id: 'memory-backfill:b-run',
            sourceInstance: peerB.instanceId,
            revision: 4,
            action: 'pause',
            commandId: 'fwd-offline',
          }),
        }),
        ownerCaller,
      );
      expect(await offlineCmd.json()).toMatchObject({ accepted: false });

      // 4. Peer C revokes us (403) -> Peer C's tasks disappear without affecting Peer B's retained summaries
      peerCRevoked = true;
      const revokedView = await getTasks();
      expect(revokedView.tasks.find((t) => t.sourceInstance === peerC.instanceId)).toBeUndefined();
      expect(revokedView.tasks.find((t) => t.id === 'client-update')).toMatchObject({ state: 'completed' });

      // Anti-loop invariant: reading/aggregating peer tasks NEVER writes peer tasks back to Folio!
      expect(replica.writes.length).toBe(writesBefore);
    } finally {
      await tasks.close();
      policies.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps pre-join local-only tasks private on join and skips Folio writes for high-frequency progress ticks', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'swarm-tasks-privacy-'));
    const self = makeIdentity('dev-mac', 'inst-mac');
    const replica = makeFakeReplica();
    const rawNetwork: Network = {
      self,
      list: () => [],
      publish: () => () => {},
      request: async () => new Response(),
    };
    const policies = await openDevicePolicies(root, rawNetwork);
    const bus = makeEventBus();

    // Simulate local-only push before join via createSwarmService
    let network: Network | null = null;
    let notify!: (event: { network: Network | null }) => void;
    let activeTasks: Awaited<ReturnType<typeof createSwarmTasks>> | null = null;

    const service = createSwarmService(
      root,
      {
        ready: async () => {},
        getNetwork: () => network,
        status: async () => ({ available: true, connected: !!network, self: network?.self, devices: [] }),
        onIdentityChange: (l) => {
          notify = l;
          return () => {};
        },
        handleHttp: async () => Response.json({ ok: true }),
        close: async () => {},
      },
      async (net, dir, _signal, grants) => {
        activeTasks = await createSwarmTasks({
          context: { network: net, replica, dataDir: dir },
          policies: grants,
          isMirrorReady: () => true,
          deviceName: 'My Mac',
          eventBus: bus,
          localBridge: service.localTasksBridge,
        });
        return {
          isMirrorReady: () => true,
          handle: (req, caller) => activeTasks!.handle(req, caller),
          close: () => activeTasks!.close(),
        };
      },
      undefined,
      { eventBus: bus, deviceName: 'My Mac' },
    );

    const postLocal = (tasksPayload: unknown[]) =>
      service.handle(
        new Request('http://local/api/yuri/swarm/tasks/local', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tasks: tasksPayload }),
        }),
      );

    try {
      // Push a task while signed OUT (local-only)
      expect(
        (
          await postLocal([
            {
              id: 'pre-join-dl',
              sourceInstance: 'local',
              kind: 'voice-download',
              state: 'running',
              phase: 'downloading',
              updatedAt: 1700000001000,
              revision: 1,
              actions: [],
              progress: { completed: 10, total: 100, unit: 'percent' },
            },
          ])
        ).status,
      ).toBe(200);

      // Now join Swarm!
      network = policies.network;
      notify({ network });
      const afterJoin = (await (await service.handle(new Request('http://local/api/yuri/swarm/tasks'))).json()) as {
        tasks: Task[];
      };
      // Owner still sees pre-join local task locally
      expect(afterJoin.tasks.some((t) => t.id === 'pre-join-dl')).toBe(true);
      // Pre-join local task MUST NOT be published to Folio!
      expect(replica.writes).toHaveLength(0);
      const privateTask = afterJoin.tasks.find(t => t.id === 'pre-join-dl')!;
      expect((await postLocal([{ ...privateTask, revision: 2, state: 'completed', phase: 'ready' }])).status).toBe(200);
      await service.handle(new Request('http://local/api/yuri/swarm/tasks'));
      expect(replica.writes).toHaveLength(0);

      // Now push a workspace-active task -> published ONCE on creation
      expect(
        (
          await postLocal([
            {
              id: 'post-join-dl',
              sourceInstance: 'local',
              kind: 'client-update',
              state: 'running',
              phase: 'downloading',
              updatedAt: 1700000002000,
              revision: 1,
              actions: [],
              progress: { completed: 10, total: 100, unit: 'percent' },
            },
          ])
        ).status,
      ).toBe(200);
      await service.handle(new Request('http://local/api/yuri/swarm/tasks'));
      const writesAfterCreate = replica.writes.length;
      expect(writesAfterCreate).toBe(1);

      // High-frequency progress tick (same state & phase, only completed 10 -> 25 -> 50) MUST NOT write to Folio!
      for (const pct of [25, 50, 75]) {
        await postLocal([
          {
            id: 'post-join-dl',
            sourceInstance: 'local',
            kind: 'client-update',
            state: 'running',
            phase: 'downloading',
            updatedAt: 1700000002000 + pct,
            revision: 1,
            actions: [],
            progress: { completed: pct, total: 100, unit: 'percent' },
          },
        ]);
        await service.handle(new Request('http://local/api/yuri/swarm/tasks'));
      }
      expect(replica.writes.length).toBe(writesAfterCreate);

      // Terminal transition (running -> completed) DOES write to Folio!
      await postLocal([
        {
          id: 'post-join-dl',
          sourceInstance: 'local',
          kind: 'client-update',
          state: 'completed',
          phase: 'ready',
          updatedAt: 1700000009000,
          revision: 2,
          actions: [],
          progress: { completed: 100, total: 100, unit: 'percent' },
        },
      ]);
      await service.handle(new Request('http://local/api/yuri/swarm/tasks'));
      expect(replica.writes.length).toBe(writesAfterCreate + 1);

      // Stale non-terminal event with older revision CANNOT overwrite terminal state!
      await postLocal([
        {
          id: 'post-join-dl',
          sourceInstance: 'local',
          kind: 'client-update',
          state: 'running',
          phase: 'downloading',
          updatedAt: 1700000003000,
          revision: 1,
          actions: [],
          progress: { completed: 30, total: 100, unit: 'percent' },
        },
      ]);
      const finalView = (await (await service.handle(new Request('http://local/api/yuri/swarm/tasks'))).json()) as {
        tasks: Task[];
      };
      expect(finalView.tasks.find((t) => t.id === 'post-join-dl')).toMatchObject({
        state: 'completed',
        revision: 2,
      });
    } finally {
      await service.close();
      policies.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('publishes every milestone transition once across two live nodes with zero write-back loops and propagates local tombstones', async () => {
    const rootA = await mkdtemp(path.join(tmpdir(), 'swarm-tasks-nodeA-'));
    const rootB = await mkdtemp(path.join(tmpdir(), 'swarm-tasks-nodeB-'));
    const idA = makeIdentity('dev-a', 'inst-a');
    const idB = makeIdentity('dev-b', 'inst-b');

    // Bidirectional Folio bus between Node A and Node B (forwards each node's writes without echoing injected ops)
    const replicaA = makeFakeReplica();
    const replicaB = makeFakeReplica();
    let forwarding = false;
    const unsubAtoB = replicaA.subscribe((scope, keys) => {
      if (forwarding) return;
      forwarding = true;
      try {
        for (const k of keys) {
          const vals = replicaA.get(scope, k);
          replicaB.injectRemote(scope, k, vals[0] ?? null);
        }
      } finally {
        forwarding = false;
      }
    });
    const unsubBtoA = replicaB.subscribe((scope, keys) => {
      if (forwarding) return;
      forwarding = true;
      try {
        for (const k of keys) {
          const vals = replicaB.get(scope, k);
          replicaA.injectRemote(scope, k, vals[0] ?? null);
        }
      } finally {
        forwarding = false;
      }
    });

    const netA: Network = { self: idA, list: () => [], publish: () => () => {}, request: async () => new Response() };
    const netB: Network = { self: idB, list: () => [], publish: () => () => {}, request: async () => new Response() };
    const polA = await openDevicePolicies(rootA, netA);
    const polB = await openDevicePolicies(rootB, netB);

    let run: MemoryRun = {
      jobId: 'job-sync-1',
      consumer: 'memory',
      state: 'leased',
      stage: 'assigned',
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      attempt: 1,
      retryCount: 0,
      projectId: 'p1',
      sid: 's1',
      catalogSid: 'cs1',
    };
    const automationA: AutomationTaskSource = {
      memoryRuns: async () => ({ items: [run], total: 1 }),
    };

    const tasksA = await createSwarmTasks({
      context: { network: polA.network, replica: replicaA, dataDir: rootA },
      policies: polA,
      isMirrorReady: () => true,
      deviceName: 'Mac A',
      automation: automationA,
    });
    const tasksB = await createSwarmTasks({
      context: { network: polB.network, replica: replicaB, dataDir: rootB },
      policies: polB,
      isMirrorReady: () => true,
      deviceName: 'Mac B',
    });

    const callerA: Caller = { principal: idA, signal: new AbortController().signal };
    const callerB: Caller = { principal: idB, signal: new AbortController().signal };

    try {
      // A failed first publish must be retried even though the SQLite revision did not change.
      const publish = replicaA.write.bind(replicaA);
      let unavailable = true;
      replicaA.write = async (scope, changes) => {
        if (unavailable) throw new Error('offline');
        return publish(scope, changes);
      };
      await tasksA.handle(new Request('http://local/api/yuri/swarm/tasks'), callerA);
      expect(replicaA.writes).toHaveLength(0);
      unavailable = false;
      // 1. Initial memory run milestone -> published to Folio once
      const v1 = (await (await tasksA.handle(new Request('http://local/api/yuri/swarm/tasks'), callerA)).json()) as { tasks: Task[] };
      expect(v1.tasks.find((t) => t.id === 'memory:job-sync-1')).toMatchObject({ state: 'running', phase: 'assigned' });
      expect(replicaA.writes).toHaveLength(1);
      expect(replicaB.writes).toHaveLength(0);

      // Re-reading unchanged state MUST NOT write to Folio again!
      await tasksA.handle(new Request('http://local/api/yuri/swarm/tasks'), callerA);
      expect(replicaA.writes).toHaveLength(1);

      // 2. Stage transition (assigned -> model_dispatched) -> publishes milestone #2
      run = { ...run, stage: 'model_dispatched', updatedAt: 1700000002000 };
      await tasksA.handle(new Request('http://local/api/yuri/swarm/tasks'), callerA);
      expect(replicaA.writes).toHaveLength(2);
      expect(replicaB.writes).toHaveLength(0);

      // 3. Terminal transition (committed/accepted) -> publishes milestone #3
      run = { ...run, state: 'committed', stage: 'accepted', updatedAt: 1700000003000, modelID: 'gpt-5-mini' };
      const v3 = (await (await tasksA.handle(new Request('http://local/api/yuri/swarm/tasks'), callerA)).json()) as { tasks: Task[] };
      expect(v3.tasks.find((t) => t.id === 'memory:job-sync-1')).toMatchObject({ state: 'completed', phase: 'accepted' });
      expect(replicaA.writes).toHaveLength(3);
      expect(replicaB.writes).toHaveLength(0);

      // Node B reads aggregated tasks (with Node A offline in netB.list) -> sees Node A's confirmed completed task, ZERO write-backs!
      const bView = (await (await tasksB.handle(new Request('http://local/api/yuri/swarm/tasks'), callerB)).json()) as { tasks: Task[]; partial: boolean };
      expect(bView.partial).toBe(true);
      expect(bView.tasks.find((t) => t.id === 'memory:job-sync-1')).toMatchObject({
        sourceInstance: idA.instanceId,
        state: 'completed',
        phase: 'accepted',
        actions: [],
        detail: { consumer: 'memory', modelID: 'gpt-5-mini', retryCount: 0 },
      });
      expect(bView.tasks.find(t => t.id === 'memory:job-sync-1')?.detail?.sid).toBeUndefined();
      expect(replicaB.writes).toHaveLength(0);
    } finally {
      unsubAtoB();
      unsubBtoA();
      await tasksA.close();
      await tasksB.close();
      polA.close();
      polB.close();
      await rm(rootA, { recursive: true, force: true });
      await rm(rootB, { recursive: true, force: true });
    }
  });

  it('propagates tombstones when a non-terminal workspace-pushed local task is cleared', async () => {
    const rootA = await mkdtemp(path.join(tmpdir(), 'swarm-tasks-tombA-'));
    const rootB = await mkdtemp(path.join(tmpdir(), 'swarm-tasks-tombB-'));
    const idA = makeIdentity('dev-a', 'inst-a');
    const idB = makeIdentity('dev-b', 'inst-b');
    const replicaA = makeFakeReplica();
    const replicaB = makeFakeReplica();
    const unsub = replicaA.subscribe((scope, keys) => {
      for (const k of keys) {
        replicaB.injectRemote(scope, k, replicaA.get(scope, k)[0] ?? null);
      }
    });
    const netA: Network = { self: idA, list: () => [], publish: () => () => {}, request: async () => new Response() };
    const netB: Network = { self: idB, list: () => [], publish: () => () => {}, request: async () => new Response() };
    const polA = await openDevicePolicies(rootA, netA);
    const polB = await openDevicePolicies(rootB, netB);

    const { createLocalTasksHost } = await import('./local.ts');
    const localHostA = createLocalTasksHost({ deviceName: 'Mac A' });
    localHostA.onWorkspaceChanged(idA.instanceId);
    const tasksA = await createSwarmTasks({
      context: { network: polA.network, replica: replicaA, dataDir: rootA },
      policies: polA,
      isMirrorReady: () => true,
      deviceName: 'Mac A',
      localBridge: localHostA.bridge,
    });
    const tasksB = await createSwarmTasks({
      context: { network: polB.network, replica: replicaB, dataDir: rootB },
      policies: polB,
      isMirrorReady: () => true,
      deviceName: 'Mac B',
    });
    const callerA: Caller = { principal: idA, signal: new AbortController().signal };
    const callerB: Caller = { principal: idB, signal: new AbortController().signal };

    try {
      await tasksA.handle(
        new Request('http://local/api/yuri/swarm/tasks/local', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tasks: [
              {
                id: 'temp-dl',
                sourceInstance: 'local',
                kind: 'voice-download',
                state: 'running',
                phase: 'downloading',
                updatedAt: 1700000001000,
                revision: 1,
                actions: [],
              },
            ],
          }),
        }),
        callerA,
      );
      const beforeClear = (await (await tasksB.handle(new Request('http://local/api/yuri/swarm/tasks'), callerB)).json()) as { tasks: Task[] };
      expect(beforeClear.tasks.some((t) => t.id === 'temp-dl' && t.state === 'unknown')).toBe(true);

      // Clear active local tasks -> publishes tombstone -> disappears from Node B
      await tasksA.handle(
        new Request('http://local/api/yuri/swarm/tasks/local', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tasks: [] }),
        }),
        callerA,
      );
      const afterClear = (await (await tasksB.handle(new Request('http://local/api/yuri/swarm/tasks'), callerB)).json()) as { tasks: Task[] };
      expect(afterClear.tasks.some((t) => t.id === 'temp-dl')).toBe(false);
      expect(replicaB.writes).toHaveLength(0);
    } finally {
      unsub();
      localHostA.close();
      await tasksA.close();
      await tasksB.close();
      polA.close();
      polB.close();
      await rm(rootA, { recursive: true, force: true });
      await rm(rootB, { recursive: true, force: true });
    }
  });

  it('emits real yuri:tasks-changed on Gateway CanonicalEventBus, exposes subscribeChanged, and returns selfInstanceId/sourceInstance', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'swarm-tasks-bus-'));
    const scope = Effect.runSync(Scope.make());
    const configLayer = Layer.succeed(GatewayConfig, {
      eventLogDbPath: path.join(root, 'events.sqlite'),
    } as never);
    const busLayer = CanonicalEventBusLive.pipe(Layer.provide(Layer.mergeAll(configLayer, SqliteManagerLive)));
    const realBus = await Effect.runPromise(
      Scope.provide(
        Effect.gen(function* () {
          return yield* CanonicalEventBus;
        }).pipe(Effect.provide(busLayer)),
        scope,
      ),
    );

    const busEvents: CanonicalEvent[] = [];
    const unsubBus = realBus.onEvent!((ev) => {
      if (ev.type === 'yuri:tasks-changed') busEvents.push(ev);
    });

    const self = makeIdentity('dev-real', 'inst-real');
    const replica = makeFakeReplica();
    const rawNet: Network = { self, list: () => [], publish: () => () => {}, request: async () => new Response() };
    const policies = await openDevicePolicies(root, rawNet);
    const { createLocalTasksHost } = await import('./local.ts');
    const localHost = createLocalTasksHost({ eventBus: realBus, deviceName: 'Real Mac' });
    localHost.onWorkspaceChanged(self.instanceId);

    const tasks = await createSwarmTasks({
      context: { network: policies.network, replica, dataDir: root },
      policies,
      isMirrorReady: () => true,
      deviceName: 'Real Mac',
      eventBus: realBus,
      localBridge: localHost.bridge,
    });

    let changedCount = 0;
    const unsubChanged = tasks.subscribeChanged(() => {
      changedCount += 1;
    });
    const caller: Caller = { principal: self, signal: new AbortController().signal };

    try {
      // 1. GET /tasks returns selfInstanceId
      const getRes = (await (await tasks.handle(new Request('http://local/api/yuri/swarm/tasks'), caller)).json()) as {
        tasks: Task[];
        partial: boolean;
        selfInstanceId: string;
      };
      expect(getRes.selfInstanceId).toBe(self.instanceId);

      // 2. Peer GET /tasks also returns selfInstanceId
      const peerRes = (await (
        await tasks.handlePeerRequest(new Request('http://catalog.internal/tasks'), {
          principal: makeIdentity('phone-1', 'inst-phone'),
          signal: new AbortController().signal,
        })
      ).json()) as { selfInstanceId: string };
      expect(peerRes.selfInstanceId).toBe(self.instanceId);

      // 3. POST /tasks/local returns bound sourceInstance and fires BOTH CanonicalEventBus yuri:tasks-changed AND subscribeChanged ONCE
      const beforeBus = busEvents.length;
      const beforeChanged = changedCount;
      const postRes = await tasks.handle(
        new Request('http://local/api/yuri/swarm/tasks/local', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tasks: [
              {
                id: 'real-dl',
                sourceInstance: 'local',
                kind: 'client-update',
                state: 'running',
                phase: 'downloading',
                updatedAt: 1700000050000,
                revision: 1,
                actions: [],
              },
            ],
          }),
        }),
        caller,
      );
      expect(postRes.status).toBe(200);
      expect(await postRes.json()).toEqual({ accepted: true, count: 1, sourceInstance: self.instanceId });
      expect(busEvents.length).toBe(beforeBus + 1);
      expect(changedCount).toBe(beforeChanged + 1);

      // 4. notifySyncChanged fires BOTH bus & subscribeChanged
      tasks.notifySyncChanged();
      expect(busEvents.length).toBe(beforeBus + 2);
      expect(changedCount).toBe(beforeChanged + 2);

      // 5. Remote Folio update fires BOTH bus & subscribeChanged
      replica.injectRemote(
        `${tasks.scopePrefix}catalog`,
        `task/${encodeURIComponent('inst-peer')}/${encodeURIComponent('peer-dl')}`,
        JSON.stringify({
          id: 'peer-dl',
          sourceInstance: 'inst-peer',
          deviceId: 'dev-peer',
          kind: 'client-update',
          state: 'completed',
          updatedAt: 1700000051000,
          revision: 1,
        }),
      );
      expect(busEvents.length).toBe(beforeBus + 3);
      expect(changedCount).toBe(beforeChanged + 3);

      // 6. Unsubscribing stops subscribeChanged callbacks
      unsubChanged();
      tasks.notifySyncChanged();
      expect(busEvents.length).toBe(beforeBus + 4);
      expect(changedCount).toBe(beforeChanged + 3);
    } finally {
      unsubChanged();
      unsubBus();
      localHost.close();
      await tasks.close();
      policies.close();
      await Effect.runPromise(Scope.close(scope, Effect.succeed(undefined) as never)).catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  });

  it('integrates real HostUpdateService with zero-network cached reads, subscribe notifications, and strict same-op/version/channel retry', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'swarm-tasks-hostupd-'));
    const stateFile = path.join(root, 'host-update-state.json');
    const fs = await import('node:fs/promises');
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        channel: 'stable',
        operation: {
          id: 'op-fail-1',
          planId: 'old-plan',
          serverId: 'srv-1',
          version: '0.5.0',
          channel: 'stable',
          status: 'failed',
          progress: 40,
          error: 'download_failed',
          updatedAt: 1700000001000,
        },
      }),
    );

    let inspectCalls = 0;
    let advertisedVersion = '0.6.0';
    let executeCalls = 0;
    const hostUpdate = createHostUpdateService({
      config: {
        hostUpdateStateFile: stateFile,
        hostUpdateAdapter: {
          supported: true,
          host: 'cli',
          inspect: async () => {
            inspectCalls += 1;
            return { version: advertisedVersion, kind: 'cli' };
          },
          execute: async () => {
            executeCalls += 1;
          },
        },
      } as never,
      currentVersion: '0.4.0',
      serverId: () => 'srv-1',
    });

    const subEvents: number[] = [];
    const unsubHost = hostUpdate.subscribe(() => subEvents.push(Date.now()));

    const bus = makeEventBus();
    const self = makeIdentity('dev-host', 'inst-host');
    const replica = makeFakeReplica();
    const published = new Map<string, Handler>();
    const rawNet: Network = {
      self,
      list: () => [],
      publish(name, _m, handler) {
        published.set(name, handler);
        return () => published.delete(name);
      },
      request: async () => new Response(),
    };
    const policies = await openDevicePolicies(root, rawNet);
    const hostSource = createHostUpdateTaskSource({
      readCachedState: () => hostUpdate.getCachedState(),
      subscribe: hostUpdate.subscribe,
      hostUpdate,
    });
    const tasks = await createSwarmTasks({
      context: { network: policies.network, replica, dataDir: root },
      policies,
      isMirrorReady: () => true,
      deviceName: 'Prod Host',
      eventBus: bus,
      localSources: [hostSource],
    });
    const unpub = policies.network.publish('catalog', { mirrorReady: true }, (req, caller) =>
      tasks.handlePeerRequest(req, caller),
    );
    const ownerCaller: Caller = { principal: self, signal: new AbortController().signal };

    try {
      // 1. GET /tasks reads cached failed operation with ZERO adapter.inspect() calls and unified id host-update:<version>
      const listRes = (await (await tasks.handle(new Request('http://local/api/yuri/swarm/tasks'), ownerCaller)).json()) as {
        tasks: Task[];
      };
      expect(inspectCalls).toBe(0);
      const huTask = listRes.tasks.find((t) => t.kind === 'host-update');
      expect(huTask).toMatchObject({
        id: 'host-update:0.5.0',
        kind: 'host-update',
        state: 'failed',
        actions: ['retry'],
        progress: { completed: 40, total: 100, unit: 'percent' },
      });

      // 2. Forged /local push of host-update is rejected (400) and cannot trigger upgrade
      const spoofRes = await tasks.handle(
        new Request('http://local/api/yuri/swarm/tasks/local', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tasks: [
              {
                id: 'host-update:9.9.9',
                sourceInstance: 'local',
                kind: 'host-update',
                state: 'failed',
                updatedAt: 1700000002000,
                revision: 1,
                actions: ['retry'],
              },
            ],
          }),
        }),
        ownerCaller,
      );
      expect(spoofRes.status).toBe(400);

      // 3. Remote peer without node-update grant gets 403 on retry command
      policies.update({ deviceId: 'phone-ro', access: 'off', allowedServices: ['catalog'], expectedRevision: 0 });
      const deniedPeer = await published.get('catalog')!(
        new Request('http://catalog.internal/tasks/command', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id: 'host-update:0.5.0',
            sourceInstance: self.instanceId,
            revision: huTask!.revision,
            action: 'retry',
            commandId: 'cmd-denied-peer',
          }),
        }),
        { principal: makeIdentity('phone-ro', 'inst-ro'), signal: new AbortController().signal },
      );
      expect(deniedPeer.status).toBe(403);
      expect(inspectCalls).toBe(0);

      // 4. Retry refused when upstream advertises a DIFFERENT version (0.6.0 !== 0.5.0)!
      const mismatchRes = await tasks.handle(
        new Request('http://local/api/yuri/swarm/tasks/command', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id: 'host-update:0.5.0',
            sourceInstance: self.instanceId,
            revision: huTask!.revision,
            action: 'retry',
            commandId: 'cmd-version-mismatch',
          }),
        }),
        ownerCaller,
      );
      expect(await mismatchRes.json()).toMatchObject({ accepted: false });
      expect(inspectCalls).toBe(1);
      expect(executeCalls).toBe(0);

      // 5. Retry succeeds ONLY when same failed op, same channel (stable), and exact same version (0.5.0) match
      advertisedVersion = '0.5.0';
      const subBefore = subEvents.length;
      const okRes = await tasks.handle(
        new Request('http://local/api/yuri/swarm/tasks/command', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id: 'host-update:0.5.0',
            sourceInstance: self.instanceId,
            revision: huTask!.revision,
            action: 'retry',
            commandId: 'cmd-same-version',
          }),
        }),
        ownerCaller,
      );
      expect(await okRes.json()).toMatchObject({ accepted: true });
      // start() notified subscribers
      expect(subEvents.length).toBeGreaterThan(subBefore);

      // Integer progress change notifies once; same integer percent does NOT spam notifications
      const subAfterStart = subEvents.length;
      hostUpdate.progress(55.2);
      expect(subEvents.length).toBe(subAfterStart + 1);
      hostUpdate.progress(55.4);
      expect(subEvents.length).toBe(subAfterStart + 1);
    } finally {
      unpub();
      unsubHost();
      await tasks.close();
      policies.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('uses SessionIndex.syncState() without full snapshot() and ignores chat-time index tips when syncState is unchanged', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'swarm-tasks-idx-'));
    const db = await openSqliteDb(path.join(root, 'session-index.sqlite'));
    const bus = makeEventBus();
    const index = createSessionIndex({
      db,
      upstream: {
        apiBaseUrl: () => null,
        fetch: (async () => Response.json([])) as typeof globalThis.fetch,
      },
      getSettleAfterDays: () => 7,
      publishTipCoalesceMs: 0,
      publishTip: (revision) => {
        bus.publish!({
          type: 'yuri:session-index-changed',
          properties: { revision, occurredAt: Date.now() },
          persist: false,
        });
      },
    });

    const snapshotSpy = vi.spyOn(index, 'snapshot');
    const source = createSessionIndexTaskSource({
      readSyncState: () => index.syncState(),
      eventBus: bus,
    });
    let notified = 0;
    const unsub = source.subscribe!(() => {
      notified += 1;
    });

    try {
      // Reading task list uses syncState() directly and NEVER triggers full snapshot()
      const idleTasks = await source.list({ sourceInstance: 'local', deviceName: 'Mac', signal: new AbortController().signal });
      expect(idleTasks).toEqual([]);
      expect(snapshotSpy).not.toHaveBeenCalled();

      // Ordinary chat-time yuri:session-index-changed (syncState unchanged) emits 0 task change tips!
      index.publishChange();
      index.publishChange();
      expect(notified).toBe(0);
      expect(snapshotSpy).not.toHaveBeenCalled();

      // Enqueueing a directory changes syncState() -> notifies task listeners without calling snapshot()
      index.enqueue(['/tmp/fake-dir-for-syncstate']);
      await index.whenIdle();
      expect(notified).toBeGreaterThanOrEqual(1);
      expect(snapshotSpy).not.toHaveBeenCalled();
    } finally {
      unsub();
      await index.stop();
      db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retries a failed local sync through its owner once and refreshes the task without publishing it', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'swarm-retry-'));
    const self = makeIdentity('local', 'inst-local');
    const policies = await openDevicePolicies(root, { self, list: () => [], publish: () => () => {}, request: async () => Response.error() });
    const replica = makeFakeReplica();
    let calls = 0;
    let ready = false;
    const tasks = await createSwarmTasks({ context: { network: policies.network, replica, dataDir: root }, policies,
      isMirrorReady: () => ready,
      catalog: { close() {}, handle: async () => Response.error(),
        getInitialJoinProgress: () => ready ? null : { phase: 'preparing_local', lastError: calls ? undefined : 'local_scan_partial',
          mirrorReady: false, localScanComplete: false, partialDirectories: [], syncedScopes: 1, totalScopes: 2, updatedAt: 123 },
        retryInitialJoin: () => { calls++; return true; },
      },
    });
    const caller = { principal: self, signal: new AbortController().signal };
    const url = 'http://local/api/yuri/swarm/tasks';
    const read = async () => (await (await tasks.handle(new Request(url), caller)).json()).tasks[0];
    try {
      const task = await read();
      expect(task).toMatchObject({ state: 'failed', actions: ['retry'] });
      const command = { id: task.id, sourceInstance: self.instanceId, revision: task.revision, action: 'retry', commandId: 'retry-1' };
      for (let i = 0; i < 2; i++) {
        const res = await tasks.handle(new Request(`${url}/command`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command) }), caller);
        expect(await res.json()).toMatchObject({ accepted: true });
      }
      expect(calls).toBe(1);
      expect(await read()).toMatchObject({ state: 'running', actions: [] });
      ready = true;
      expect(await read()).toBeUndefined();
      expect(replica.writes).toHaveLength(0);
    } finally { await tasks.close(); policies.close(); await rm(root, { recursive: true, force: true }); }
  });

  it('coalesces concurrent and burst GET /tasks calls to prevent network amplification and Folio write loops', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'swarm-tasks-burst-'));
    const self = makeIdentity('dev-self', 'inst-self');
    const peerOffer: Offer = {
      id: 'offer-peer',
      service: 'catalog',
      deviceId: 'dev-peer',
      instanceId: 'inst-peer',
      revision: '1',
      expiresAt: Date.now() + 60_000,
      metadata: { mirrorReady: true, deviceName: 'Peer Mac' },
    };

    let peerRequests = 0;
    const rawNet: Network = {
      self,
      list: (svc) => (svc === 'catalog' ? [peerOffer] : []),
      publish: () => () => {},
      async request() {
        peerRequests += 1;
        await new Promise((r) => setTimeout(r, 15));
        return Response.json({
          partial: false,
          tasks: [
            {
              id: 'client-update',
              sourceInstance: 'inst-peer',
              deviceName: 'Peer Mac',
              kind: 'client-update',
              state: 'running',
              phase: 'downloading',
              updatedAt: 1700000001000,
              revision: 1,
              actions: [],
              progress: { completed: 50, total: 100, unit: 'percent' },
            },
            { id: 'swarm-sync', kind: 'swarm-sync', sourceInstance: 'inst-peer', state: 'failed',
              updatedAt: 1700000001000, revision: 1, actions: [], detail: { mirrorReady: true } },
          ],
        });
      },
    };
    const policies = await openDevicePolicies(root, rawNet);
    const replica = makeFakeReplica();
    const tasks = await createSwarmTasks({
      context: { network: policies.network, replica, dataDir: root },
      policies,
      isMirrorReady: () => true,
      deviceName: 'Self Mac',
      peerCacheTtlMs: 2_000,
    });
    const caller: Caller = { principal: self, signal: new AbortController().signal };

    try {
      // 5 concurrent GET /tasks -> singleflight coalesces to 1 peer call
      await Promise.all(
        Array.from({ length: 5 }, () => tasks.handle(new Request('http://local/api/yuri/swarm/tasks'), caller)),
      );
      expect(peerRequests).toBe(1);

      // 5 sequential burst GET /tasks within TTL -> still 1 peer call, 0 Folio writes!
      for (let i = 0; i < 5; i += 1) {
        const response = await tasks.handle(new Request('http://local/api/yuri/swarm/tasks'), caller);
        expect((await response.json()).tasks).toMatchObject([{ kind: 'client-update' }]);
      }
      expect(peerRequests).toBe(1);
      expect(replica.writes).toHaveLength(0);
    } finally {
      await tasks.close();
      policies.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
