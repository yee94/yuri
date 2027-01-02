import { describe, expect, it, vi } from 'vitest';
import type { Project, Session } from './model';
import {
  SWARM_REMOTE_HUB_ID,
  buildSwarmDraftHostKey,
  buildSwarmProjectDraftTarget,
  buildSwarmSessionChatTarget,
  linkedSessionTarget,
  createSwarmSession,
  encodeSwarmScopeGeneration,
  fetchSwarmCatalogSnapshot,
  fileUriFromRemotePath,
  isSwarmChatTarget,
  isSwarmRemoteTarget,
  openSwarmSessionPage,
  parseSwarmCatalogWatchFrame,
  parseSwarmScopeGeneration,
  parseSwarmSessionWatchFrame,
  projectSwarmCatalogForDesktop,
  readGatewaySwarmStatus,
  reconcileSwarmSessionReceipt,
  sendSwarmSessionCommand,
  sha256Hex,
  swarmAccountScopeKey,
  uploadSwarmSessionAttachment,
} from './swarm-catalog-client';
import { desktopChatMountKey } from './desktop-session-pool';

describe('swarm-catalog-client', () => {
  const seedCount = process.env.YURI_SWARM_NIGHTLY === '1' ? 1000 : 32;
  for (let seed = 0; seed < seedCount; seed++) {
    const mismatch = ['commandId', 'resourceId', 'writerEpoch', 'target'][seed & 3]!;
    const pending = Boolean(seed & 4), completed = Boolean(seed & 8), sameTick = Boolean(seed & 16);
    const writerEpoch = seed === 0 ? 3 : 1 + (seed * 101) % 65537;
    const wrongEpoch = (seed & 32) || writerEpoch === 1 ? writerEpoch + 1 : writerEpoch - 1;
    it(`YR09 seed ${seed} epoch ${writerEpoch} ${pending ? 'pending' : 'lost'} receipt, ${mismatch} mismatch, ${completed ? 'completed' : 'accepted'} ${sameTick ? 'same' : 'next'} tick`, async () => {
      const calls: string[] = [];
      const key = { commandId: `once-${seed}`, sid: `s-${seed % 17}` };
      const payloads: unknown[] = [];
      let tick = 0, late = false;
      const request = async (path: string, _method?: string, payload?: unknown) => {
        payloads.push(payload);
        calls.push(`${tick}/${path.split('/').pop()}`);
        if (path.endsWith('/command')) {
          if (pending) return { data: { status: 'pending' } };
          throw new Error('delivery_unknown');
        }
        const target = { deviceId: `owner-${seed % 11}`, gatewayId: `gateway-${seed % 7}` };
        const receipt = { commandId: key.commandId, resourceId: key.sid, writerEpoch, target };
        return { servingInstance: target, data: { status: completed ? 'completed' : 'accepted', receipt: late ? receipt : {
          ...receipt, [mismatch]: mismatch === 'target' ? { ...target, [seed & 32 ? 'deviceId' : 'gatewayId']: 'peer' } : mismatch === 'writerEpoch' ? wrongEpoch : 'unrelated',
        } } };
      };
      const result = await sendSwarmSessionCommand(request, { ...key, kind: 'prompt', writerEpoch, body: {} });
      expect(result.status).toBe(pending ? 'pending' : 'unknown');
      if (!sameTick) tick++;
      late = true;
      expect((await reconcileSwarmSessionReceipt(request, key, writerEpoch)).status).toBe(completed ? 'completed' : 'accepted');
      expect(payloads).toEqual([expect.objectContaining({ ...key, writerEpoch }), key, key]);
      expect(calls).toEqual(['0/command', '0/receipt', `${tick}/receipt`]);
    });
  }
  it('YR07 exposes the gap independently of execution and never adopts live state from a replica', async () => {
    const bodyCoverage = { writerEpoch: 2, coveredThroughTurn: 't6', targetTurn: 't6', missingBefore: 'older', complete: false, waiting: true };
    const page = await openSwarmSessionPage(async () => ({ data: { sid: 's', readOnly: true, writerEpoch: 2, bodyCoverage,
      executionAvailable: true, liveState: { status: 'running' }, eventCut: 100, page: [{ id: 'm', role: 'assistant', text: 'settled' }] } }),
      { sid: 's', allowReplica: true });
    expect(page).toMatchObject({ readOnly: true, executionAvailable: false, bodyCoverage, eventCut: null, messages: [{ text: 'settled' }] });
    expect(page.liveState).toBeUndefined();
  });
  it('YR09 ignores an unrelated late receipt after a route switch and resolves the original command without replay', async () => {
    const key = { commandId: 'original', sid: 's' };
    let writes = 0, late = 'unrelated';
    const request = async (path: string, _method?: string, body?: unknown) => {
      if (path.endsWith('/command')) {
        writes++;
        throw new Error('delivery_unknown');
      }
      expect(path).toBe('/api/yuri/swarm/catalog/session/receipt');
      expect(body).toEqual(key);
      return { data: { status: 'completed', receipt: { commandId: late, resourceId: 's', writerEpoch: 3 } } };
    };
    const result = await sendSwarmSessionCommand(request, { ...key, kind: 'prompt', writerEpoch: 3, body: { text: 'one' } });
    expect(result.status).toBe('unknown');
    late = 'original';
    expect((await reconcileSwarmSessionReceipt(request, key)).status).toBe('completed');
    expect(writes).toBe(1);
  });
  it('YR08 keeps position 6 when a faster mirror serves position 4 on just one collection and switches at 6 with zero body requests', async () => {
    const status = { available: true, connected: true, devices: [] };
    let mirror = 'a', position = 6;
    const calls: string[] = [], minimums: unknown[] = [];
    const request = async (path: string, _method?: string, body?: unknown) => {
      const { collection, minimumCoverage } = body as { collection: string; minimumCoverage?: unknown };
      calls.push(path);
      minimums.push(minimumCoverage);
      return { servingInstance: mirror, complete: true, coverage: { main: { a: collection === 'projects' ? position : 6 } },
        data: { items: collection === 'projects' ? [{ projectId: 'p', name: mirror }] : [] } };
    };
    let view = await fetchSwarmCatalogSnapshot(request, status);
    expect(view.projects[0]?.name).toBe('a');
    mirror = 'b';
    for (position of [4, 5, 6, 7]) {
      const next = await fetchSwarmCatalogSnapshot(request, status, undefined, { minimumCoverage: view.coverage });
      expect(next.complete).toBe(position >= 6);
      if (next.complete) view = next;
      expect(view.projects[0]?.name).toBe(position < 6 ? 'a' : 'b');
      expect(view.coverage.main?.a).toBe(Math.max(6, position));
    }
    expect(minimums.slice(3)).toEqual(Array(12).fill({ main: { a: 6 } }));
    expect(calls).toEqual(Array(15).fill('/api/yuri/swarm/catalog/page'));
  });
  it('reads real /api/yuri/swarm/status without fabricating connectivity and builds verified device map', async () => {
    const offline = await readGatewaySwarmStatus(async () => ({
      available: false,
      connected: true,
      devices: [{ deviceId: 'dev-a', name: 'Work Mac', online: true, services: ['catalog'] }],
    }));
    expect(offline.status.available).toBe(false);
    expect(offline.status.connected).toBe(false);
    expect(offline.sourceDeviceContext).toBeUndefined();

    const online = await readGatewaySwarmStatus(async () => ({
      available: true,
      connected: true,
      self: {
        issuerId: 'iss',
        accountId: 'acc',
        networkId: 'net',
        appId: 'yuri',
        deviceId: 'dev-local',
        instanceId: 'gw-local',
      },
      devices: [
        { deviceId: 'dev-local', name: 'MacBook Pro', online: true, services: ['catalog', 'session'] },
        { deviceId: 'dev-peer', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
      ],
    }));
    expect(online.status.connected).toBe(true);
    expect(online.verifiedDeviceNames.get('dev-local')).toBe('MacBook Pro');
    expect(online.verifiedDeviceNames.get('dev-peer')).toBe('Mac Studio');
    expect(online.sourceDeviceContext).toEqual({
      localDeviceId: 'dev-local',
      localDeviceName: 'MacBook Pro',
    });
  });

  it('fetches paginated YC catalog projects/sessions/tasks and never falls back to raw unverified deviceId', async () => {
    const calls: Array<{ path: string; method?: string; body?: unknown }> = [];
    const req = async (path: string, method?: string, body?: unknown) => {
      calls.push({ path, method, body });
      const reqBody = (body ?? {}) as { collection?: string; afterAnchor?: string };
      if (reqBody.collection === 'projects') {
        return {
          requestId: 'r-p',
          servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
          revision: 12,
          coverage: { 'catalog:projects': { 'gw-local': 4, 'gw-peer': 2 } },
          complete: true,
          missingScopes: [],
          data: {
            items: [
              {
                projectId: 'proj-peer',
                spaceId: 'sp-1',
                name: 'Peer Repo',
                locationIds: ['loc-1'],
                locations: [
                  {
                    locationId: 'loc-1',
                    spaceId: 'sp-1',
                    projectId: 'proj-peer',
                    instance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
                    sourceDeviceName: 'Mac Studio',
                    workspaceRef: 'ws://peer-repo',
                    createdAt: 100,
                    updatedAt: 200,
                  },
                ],
                createdAt: 100,
                updatedAt: 200,
                archivedAt: 0,
                revision: 2,
                anchor: 'p-1',
              },
            ],
          },
        };
      }
      if (reqBody.collection === 'sessions' && !reqBody.afterAnchor) {
        return {
          requestId: 'r-s1',
          servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
          revision: 12,
          coverage: {},
          complete: true,
          missingScopes: [],
          data: {
            items: [
              {
                sid: 'sid-peer-1',
                spaceId: 'sp-1',
                projectId: 'proj-peer',
                locationId: 'loc-1',
                title: 'Remote Swarm Chat',
                sourceDeviceName: 'Mac Studio',
                writer: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default', epoch: 3 },
                contentRevision: 5,
                activityUpdatedAt: 5000,
                createdAt: 1000,
                updatedAt: 5000,
                archivedAt: 0,
                pinnedAt: 4000,
                readWatermark: 3000,
                manualUnread: false,
                hasReplica: true,
                replicaRefs: ['replica:dev-local:gw-local'],
                partitionScope: 'catalog:sessions:p0',
                anchor: 'a-1',
              },
            ],
            nextAnchor: 'a-1',
          },
        };
      }
      if (reqBody.collection === 'sessions' && reqBody.afterAnchor === 'a-1') {
        return {
          requestId: 'r-s2',
          servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
          revision: 12,
          coverage: {},
          complete: true,
          missingScopes: [],
          data: {
            items: [
              {
                sid: 'sid-unknown-dev',
                spaceId: 'sp-1',
                projectId: 'proj-peer',
                locationId: 'loc-1',
                title: 'Unverified Device Chat',
                writer: { deviceId: 'dev-unverified-raw', gatewayId: 'gw-unknown', runtimeId: 'default', epoch: 1 },
                contentRevision: 1,
                activityUpdatedAt: 2000,
                createdAt: 1000,
                updatedAt: 2000,
                archivedAt: 0,
                readWatermark: 2000,
                manualUnread: false,
                hasReplica: false,
                replicaRefs: [],
                partitionScope: 'catalog:sessions:p0',
                anchor: 'a-2',
              },
            ],
          },
        };
      }
      return {
        requestId: 'r-t',
        servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
        revision: 12,
        coverage: {},
        complete: true,
        missingScopes: [],
        data: { items: [] },
      };
    };

    const status = {
      available: true,
      connected: true,
      self: {
        issuerId: 'iss',
        accountId: 'acc',
        networkId: 'net',
        appId: 'yuri',
        deviceId: 'dev-local',
        instanceId: 'gw-local',
      },
      devices: [
        { deviceId: 'dev-local', name: 'MacBook Pro', online: true, services: ['catalog', 'session'] },
        { deviceId: 'dev-peer', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
      ],
    } as const;

    const snap = await fetchSwarmCatalogSnapshot(req, status, new Map([
      ['dev-local', 'MacBook Pro'],
      ['dev-peer', 'Mac Studio'],
    ]));
    expect(snap.active).toBe(true);
    expect(snap.revision).toBe(12);
    expect(snap.projects).toHaveLength(1);
    expect(snap.sessions).toHaveLength(2);
    expect(snap.sessions[0]?.sourceDeviceName).toBe('Mac Studio');
    expect(snap.sessions[1]?.sourceDeviceName).toBeUndefined();
    const session = { ...snap.sessions[0]!, archivedAt: 50, parentSid: 'parent' };
    const data = { session, project: snap.projects[0], local: { id: 'wrong', directory: '/wrong' } };
    const linked = linkedSessionTarget({ data }, session.sid, status);
    expect(linked).toMatchObject({ kind: 'session', id: session.sid, remote: { hostId: session.writer.deviceId, instanceId: session.writer.gatewayId } });
    expect(linkedSessionTarget({ data }, 'another', status)).toBeUndefined();
    const local = { ...data, session: { ...session, writer: { ...session.writer, deviceId: 'dev-local', gatewayId: 'gw-local' } }, local: { id: 'native', directory: '/repo' } };
    expect(linkedSessionTarget({ data: local }, session.sid, status)).toMatchObject({ id: 'native', directory: '/repo' });
    expect(calls.some(c => c.path === '/api/yuri/swarm/catalog/page' && (c.body as { afterAnchor?: string }).afterAnchor === 'a-1')).toBe(true);
  });

  it('projects cross-device swarm projects/sessions into unified remote sidebar inputs without duplicating local sessions', () => {
    const localProjects: Project[] = [{ id: 'p-local', name: 'Local Repo', path: '/Users/dev/local' }];
    const localSessions: Session[] = [
      { id: 's-local-1', title: 'Local Session', directory: '/Users/dev/local', updated: 6000 },
    ];
    const status = {
      available: true,
      connected: true,
      self: {
        issuerId: 'iss',
        accountId: 'acc',
        networkId: 'net',
        appId: 'yuri',
        deviceId: 'dev-local',
        instanceId: 'gw-local',
      },
      devices: [
        { deviceId: 'dev-local', name: 'MacBook Pro', online: true, services: ['catalog', 'session'] },
        { deviceId: 'dev-peer', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
      ],
    } as const;

    const projection = projectSwarmCatalogForDesktop({
      status,
      verifiedDeviceNames: new Map([
        ['dev-local', 'MacBook Pro'],
        ['dev-peer', 'Mac Studio'],
      ]),
      projects: [
        {
          projectId: 'proj-local',
          spaceId: 'sp-1',
          name: 'Local Repo',
          locationIds: ['loc-l'],
          locations: [
            {
              locationId: 'loc-l',
              spaceId: 'sp-1',
              projectId: 'proj-local',
              instance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
              sourceDeviceName: 'MacBook Pro',
              workspaceRef: '/Users/dev/local',
              createdAt: 100,
              updatedAt: 100,
            },
          ],
          createdAt: 100,
          updatedAt: 100,
          archivedAt: 0,
          revision: 1,
          anchor: 'pl',
        },
        {
          projectId: 'proj-peer',
          spaceId: 'sp-1',
          name: 'Peer Repo',
          locationIds: ['loc-p'],
          locations: [
            {
              locationId: 'loc-p',
              spaceId: 'sp-1',
              projectId: 'proj-peer',
              instance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
              sourceDeviceName: 'Mac Studio',
              workspaceRef: 'ws://peer-repo',
              createdAt: 100,
              updatedAt: 200,
            },
          ],
          createdAt: 100,
          updatedAt: 200,
          archivedAt: 0,
          revision: 2,
          anchor: 'pp',
        },
      ],
      sessions: [
        {
          sid: 's-local-1',
          spaceId: 'sp-1',
          projectId: 'proj-local',
          locationId: 'loc-l',
          title: 'Local Session',
          sourceDeviceName: 'MacBook Pro',
          writer: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default', epoch: 1 },
          contentRevision: 1,
          activityUpdatedAt: 6000,
          createdAt: 1000,
          updatedAt: 6000,
          archivedAt: 0,
          readWatermark: 6000,
          manualUnread: false,
          hasReplica: false,
          replicaRefs: [],
          partitionScope: 'catalog:sessions:p0',
          anchor: 'sl1',
        },
        {
          sid: 'sid-peer-1',
          spaceId: 'sp-1',
          projectId: 'proj-peer',
          locationId: 'loc-p',
          title: 'Peer Swarm Session',
          sourceDeviceName: 'Mac Studio',
          writer: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default', epoch: 2 },
          contentRevision: 4,
          activityUpdatedAt: 7000,
          createdAt: 1000,
          updatedAt: 7000,
          archivedAt: 0,
          pinnedAt: 6500,
          readWatermark: 5000,
          manualUnread: false,
          hasReplica: true,
          replicaRefs: ['replica:dev-local'],
          partitionScope: 'catalog:sessions:p0',
          anchor: 'sp1',
        },
      ],
      tasks: [],
      localProjects,
      localSessions,
      searchQuery: '',
    });

    expect(projection.sourceDeviceContext).toEqual({
      localDeviceId: 'dev-local',
      localDeviceName: 'MacBook Pro',
      hasMultipleDevices: true,
    });
    expect(projection.sourceDeviceNameByLocalSessionId.get('s-local-1')).toBe('MacBook Pro');
    expect(projection.remoteProjects).toHaveLength(1);
    const peerProj = projection.remoteProjects[0]!;
    expect(peerProj.entry.target?.hubId).toBe(SWARM_REMOTE_HUB_ID);
    expect(isSwarmRemoteTarget(peerProj.entry.target)).toBe(true);
    expect(peerProj.hostName).toBe('Mac Studio');
    expect(peerProj.orderedRows.map(r => r.id)).toEqual(['sid-peer-1']);
    expect(peerProj.orderedRows[0]?.sourceDeviceName).toBe('Mac Studio');
    expect(projection.statusProjection.pinnedEntityKeys.size).toBe(1);
    expect(projection.statusProjection.unreadEntityKeys.size).toBe(1);
    expect(projection.remoteTasks).toHaveLength(1);
    expect(projection.remoteTasks[0]?.pinned).toBe(true);
    expect(projection.remoteTasks[0]?.session.sourceDeviceName).toBe('Mac Studio');

    const chatTarget = buildSwarmSessionChatTarget({
      entry: peerProj.entry,
      row: peerProj.orderedRows[0]!,
    });
    expect(isSwarmChatTarget(chatTarget)).toBe(true);
    expect(chatTarget.id).toBe('sid-peer-1');
  });

  it('opens a single-source Swarm session page and reconciles uncertain command delivery via receipt without blind resend', async () => {
    const openRes = await openSwarmSessionPage(
      async (path, method, body) => {
        expect(path).toBe('/api/yuri/swarm/catalog/session/open');
        expect(method).toBe('POST');
        expect(body).toEqual({ sid: 'sid-peer-1', limit: 20 });
        return {
          requestId: 'req-open',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          revision: 9,
          data: {
            sid: 'sid-peer-1',
            page: [
              { id: 'm1', role: 'user', text: 'Hello peer' },
              { id: 'm2', role: 'assistant', text: 'Hi from Mac Studio' },
            ],
            next: 'cursor-older',
            writerEpoch: 2,
            contentRevision: 5,
            eventCut: 42,
            liveState: { status: 'running', updatedAt: 1000 },
            readOnly: false,
            sourceDeviceName: 'Mac Studio',
          },
        };
      },
      { sid: 'sid-peer-1', limit: 20 },
    );

    expect(openRes.messages.map(m => m.text)).toEqual(['Hello peer', 'Hi from Mac Studio']);
    expect(openRes.next).toBe('cursor-older');
    expect(openRes.writerEpoch).toBe(2);
    expect(openRes.eventCut).toBe(42);
    expect(openRes.liveState?.status).toBe('running');
    expect(openRes.readOnly).toBe(false);
    expect(openRes.sourceDeviceName).toBe('Mac Studio');

    const commandReq = vi.fn(async (path: string) => {
      if (path === '/api/yuri/swarm/catalog/session/command') {
        throw new Error('network_reset_after_write');
      }
      if (path === '/api/yuri/swarm/catalog/session/receipt') {
        return {
          requestId: 'req-rec',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: { status: 'accepted', receipt: { commandId: 'cmd-1', status: 'accepted' } },
        };
      }
      throw new Error(`unexpected ${path}`);
    });

    const cmdResult = await sendSwarmSessionCommand(commandReq, {
      sid: 'sid-peer-1',
      commandId: 'cmd-1',
      writerEpoch: 2,
      kind: 'prompt',
      body: { text: 'Continue work' },
    });
    expect(cmdResult.status).toBe('admitted');
    expect(cmdResult.reconciled).toBe(true);
    expect(commandReq).toHaveBeenCalledTimes(2);
  });

  it('parses YC catalog/watch and session/watch SSE data frames with or without event headers', () => {
    expect(parseSwarmCatalogWatchFrame(JSON.stringify({ revision: 5, coverage: {} }))).toEqual({
      event: 'ready',
      revision: 5,
      coverage: {},
    });
    expect(
      parseSwarmCatalogWatchFrame(
        JSON.stringify({ scope: 'catalog:sessions:p0', revision: 6, keys: ['s1'], vector: { gw: 6 } }),
      ),
    ).toEqual({
      event: 'changed',
      scope: 'catalog:sessions:p0',
      revision: 6,
      keys: ['s1'],
      vector: { gw: 6 },
    });
    expect(
      parseSwarmCatalogWatchFrame(
        JSON.stringify({ reason: 'revision_gap', sinceRevision: 4, currentRevision: 9 }),
      ),
    ).toEqual({
      event: 'resync_required',
      reason: 'revision_gap',
      sinceRevision: 4,
      currentRevision: 9,
    });

    expect(
      parseSwarmSessionWatchFrame(JSON.stringify({ sid: 's1', writerEpoch: 2, eventCut: 10 })),
    ).toEqual({
      event: 'ready',
      sid: 's1',
      writerEpoch: 2,
      eventCut: 10,
    });
    expect(
      parseSwarmSessionWatchFrame(
        JSON.stringify({
          sid: 's1',
          writerEpoch: 2,
          source: 'gw:default',
          seq: 11,
          type: 'session.text.delta',
          timestamp: 1234,
          properties: { assistantMessageID: 'm2', delta: 'hi' },
        }),
      ),
    ).toEqual({
      event: 'session_event',
      sid: 's1',
      writerEpoch: 2,
      source: 'gw:default',
      seq: 11,
      type: 'session.text.delta',
      timestamp: 1234,
      properties: { assistantMessageID: 'm2', delta: 'hi' },
    });
    expect(
      parseSwarmSessionWatchFrame(
        JSON.stringify({ sid: 's1', previousEpoch: 2, currentEpoch: 3, liveState: { status: 'unknown' } }),
      ),
    ).toEqual({
      event: 'epoch_changed',
      sid: 's1',
      previousEpoch: 2,
      currentEpoch: 3,
      liveState: { status: 'unknown' },
    });
  });

  it('creates a cross-device Swarm session via kind=create with top-level locationId and reconciles uncertain delivery via projectId+locationId+createId receipt', async () => {
    const calls: Array<{ path: string; body?: unknown }> = [];
    const req = async (path: string, _method?: string, body?: unknown) => {
      calls.push({ path, body });
      if (path === '/api/yuri/swarm/catalog/session/command') {
        throw new Error('connection_dropped_after_send');
      }
      if (path === '/api/yuri/swarm/catalog/session/receipt') {
        return {
          requestId: 'rec-create',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: {
            status: 'completed',
            receipt: {
              commandId: 'create-cmd-1',
              status: 'completed',
              writerEpoch: 1,
              result: {
                sid: 'sid-created-peer',
                title: 'New Peer Session',
                directory: 'ws://peer-repo',
                sourceDeviceName: 'Mac Studio',
              },
            },
          },
        };
      }
      throw new Error(`unexpected ${path}`);
    };

    const created = await createSwarmSession(req, {
      projectId: 'proj-peer',
      locationId: 'loc-peer',
      directory: 'ws://peer-repo',
      commandId: 'create-cmd-1',
      agent: 'build',
      model: { providerID: 'anthropic', id: 'claude-4' },
    });

    expect(created).toMatchObject({
      sid: 'sid-created-peer',
      title: 'New Peer Session',
      writerEpoch: 1,
      directory: 'ws://peer-repo',
      sourceDeviceName: 'Mac Studio',
      reconciled: true,
    });
    expect(calls[0]).toEqual({
      path: '/api/yuri/swarm/catalog/session/command',
      body: {
        projectId: 'proj-peer',
        locationId: 'loc-peer',
        commandId: 'create-cmd-1',
        kind: 'create',
        body: {
          directory: 'ws://peer-repo',
          agent: 'build',
          model: { providerID: 'anthropic', id: 'claude-4' },
        },
      },
    });
    expect(calls[1]).toEqual({
      path: '/api/yuri/swarm/catalog/session/receipt',
      body: { projectId: 'proj-peer', locationId: 'loc-peer', createId: 'create-cmd-1' },
    });

    const scopeGen = encodeSwarmScopeGeneration('default', 2, 'loc-peer');
    expect(parseSwarmScopeGeneration(scopeGen)).toEqual({
      runtimeId: 'default',
      writerEpoch: 2,
      locationId: 'loc-peer',
    });
    expect(typeof buildSwarmProjectDraftTarget).toBe('function');
  });

  it('uploads staged cross-device attachments via binary PUT /api/yuri/swarm/catalog/session/attachment/:id with SHA-256 verification', async () => {
    const expectedHash = sha256Hex(new Uint8Array([1, 2, 3]));
    expect(expectedHash).toBe('039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81');

    const binaryPut = vi.fn(async (reqPath: string, init: { headers: Record<string, string>; body: Uint8Array }) => {
      expect(reqPath).toBe('/api/yuri/swarm/catalog/session/attachment/att_1?sid=sid-peer-1&storage=temporary');
      expect(init.headers['content-type']).toBe('image/png');
      expect(init.headers['x-yuri-mime']).toBe('image/png');
      expect(init.headers['x-yuri-filename']).toBe(encodeURIComponent('shot 1.png'));
      expect(init.headers['x-yuri-content-length']).toBe('3');
      expect(init.headers['x-yuri-sha256']).toBe(expectedHash);
      expect(Array.from(init.body)).toEqual([1, 2, 3]);
      return {
        status: 200,
        body: {
          requestId: 'att-1',
          servingInstance: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default' },
          data: {
            success: true,
            attachmentId: 'att_1',
            path: '/remote/tmp/yuri-prompt-attachments/shot.png',
            mime: 'image/png',
            size: 3,
            sha256: expectedHash,
          },
        },
      };
    });

    const uploaded = await uploadSwarmSessionAttachment(binaryPut, {
      attachmentId: 'att_1',
      sid: 'sid-peer-1',
      name: 'shot 1.png',
      mime: 'image/png',
      dataUri: 'data:image/png;base64,AQID',
      temporary: true,
    });

    expect(uploaded).toEqual({
      attachmentId: 'att_1',
      uri: 'file:///remote/tmp/yuri-prompt-attachments/shot.png',
      path: '/remote/tmp/yuri-prompt-attachments/shot.png',
      name: 'shot 1.png',
      mime: 'image/png',
      size: 3,
      sha256: expectedHash,
    });

    // Verify URI formatting for POSIX, Windows drive, special chars (#, ?, %, space), and existing file URIs
    expect(fileUriFromRemotePath('/tmp/my shot #1?x=%20.txt')).toBe('file:///tmp/my%20shot%20%231%3Fx%3D%2520.txt');
    expect(fileUriFromRemotePath('C:\\Users\\demo\\clip 1.txt')).toBe('file:///C:/Users/demo/clip%201.txt');
    expect(fileUriFromRemotePath('file:///already/escaped%20file.png')).toBe('file:///already/escaped%20file.png');
  });

  it('isolates Swarm draftHost, scopeGeneration, and desktopChatMountKey by full account identity including issuerId', () => {
    const scopeA = swarmAccountScopeKey({
      issuerId: 'https://issuer-a.example',
      accountId: 'alice',
      networkId: 'net-shared',
    });
    const scopeB = swarmAccountScopeKey({
      issuerId: 'https://issuer-b.example',
      accountId: 'alice',
      networkId: 'net-shared',
    });
    expect(scopeA).not.toBe(scopeB);
    expect(scopeA).toContain(encodeURIComponent('https://issuer-a.example'));
    expect(scopeB).toContain(encodeURIComponent('https://issuer-b.example'));

    const genA = encodeSwarmScopeGeneration('default', 2, 'loc-1', scopeA);
    const genB = encodeSwarmScopeGeneration('default', 2, 'loc-1', scopeB);
    expect(genA).not.toBe(genB);
    expect(parseSwarmScopeGeneration(genA)).toEqual({
      runtimeId: 'default',
      writerEpoch: 2,
      locationId: 'loc-1',
      accountScope: scopeA,
    });
    expect(parseSwarmScopeGeneration(genB)).toEqual({
      runtimeId: 'default',
      writerEpoch: 2,
      locationId: 'loc-1',
      accountScope: scopeB,
    });

    const draftHostA = buildSwarmDraftHostKey({
      connectionId: 'local',
      accountScope: scopeA,
      deviceId: 'dev-peer',
      instanceId: 'gw-peer',
    });
    const draftHostB = buildSwarmDraftHostKey({
      connectionId: 'local',
      accountScope: scopeB,
      deviceId: 'dev-peer',
      instanceId: 'gw-peer',
    });
    expect(draftHostA).not.toBe(draftHostB);

    // Identical sid, writer deviceId/instanceId, directory, accountId, and networkId — ONLY issuerId differs!
    const mkTarget = (gen: string) => ({
      kind: 'session' as const,
      id: 'sid-same-1',
      directory: 'ws://same',
      remote: {
        hubId: SWARM_REMOTE_HUB_ID,
        hostId: 'dev-peer',
        instanceId: 'gw-peer',
        scopeGeneration: gen,
      },
    });
    expect(desktopChatMountKey(mkTarget(genA), 0, 'local:lease-1')).not.toBe(
      desktopChatMountKey(mkTarget(genB), 0, 'local:lease-1'),
    );
  });

  it('fetches >500 desktop catalog sessions without truncation and marks cursor loops, stalled cursors, preserved responses, and truncated limits incomplete', async () => {
    const status = {
      available: true,
      connected: true,
      self: {
        issuerId: 'iss',
        accountId: 'acc',
        networkId: 'net',
        appId: 'yuri',
        deviceId: 'dev-local',
        instanceId: 'gw-local',
      },
      devices: [
        { deviceId: 'dev-local', name: 'MacBook Pro', online: true, services: ['catalog', 'session'] },
        { deviceId: 'dev-peer', name: 'Mac Studio', online: true, services: ['catalog', 'session'] },
      ],
    } as const;

    const totalSessions = 650;
    const makeSession = (i: number) => ({
      sid: `sid-${i}`,
      spaceId: 'sp-1',
      projectId: 'proj-peer',
      locationId: 'loc-1',
      title: `Session ${i}`,
      sourceDeviceName: 'Mac Studio',
      writer: { deviceId: 'dev-peer', gatewayId: 'gw-peer', runtimeId: 'default', epoch: 1 },
      contentRevision: 1,
      activityUpdatedAt: 10_000 - i,
      createdAt: 1000,
      updatedAt: 10_000 - i,
      archivedAt: 0,
      readWatermark: 1000,
      manualUnread: false,
      hasReplica: false,
      replicaRefs: [],
      partitionScope: 'catalog:sessions:p0',
      anchor: `a-${i}`,
    });

    // 1. >500 sessions across 7 pages (default options)
    const fullSnap = await fetchSwarmCatalogSnapshot(async (_path, _method, body) => {
      const reqBody = (body ?? {}) as { collection?: string; afterAnchor?: string; limit?: number };
      if (reqBody.collection === 'sessions') {
        const limit = reqBody.limit ?? 100;
        const start = reqBody.afterAnchor ? Number(reqBody.afterAnchor.replace('a-', '')) : 0;
        const items = Array.from({ length: Math.min(limit, totalSessions - start) }, (_, idx) => makeSession(start + idx + 1));
        const nextAnchor = start + items.length < totalSessions ? items[items.length - 1]!.anchor : undefined;
        return {
          requestId: `s-${start}`,
          servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
          revision: 7,
          coverage: { 'catalog:sessions': start === 0 ? { 'gw-a': 5 } : { 'gw-b': 3 } },
          complete: true,
          missingScopes: [],
          data: { items, ...(nextAnchor ? { nextAnchor } : {}) },
        };
      }
      return {
        requestId: 'empty',
        servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
        revision: 7,
        coverage: { 'catalog:projects': { 'gw-a': 2 } },
        complete: true,
        missingScopes: [],
        data: { items: [] },
      };
    }, status);

    expect(fullSnap.complete).toBe(true);
    expect(fullSnap.sessions).toHaveLength(650);
    expect(fullSnap.coverage).toEqual({
      'catalog:projects': { 'gw-a': 2 },
      'catalog:sessions': { 'gw-a': 5, 'gw-b': 3 },
    });

    // 2. Multi-step cursor loop (loop-1 -> loop-2 -> loop-1) must terminate boundedly and mark complete: false
    let loopCalls = 0;
    const loopSnap = await fetchSwarmCatalogSnapshot(async (_path, _method, body) => {
      const reqBody = (body ?? {}) as { collection?: string; afterAnchor?: string };
      if (reqBody.collection === 'sessions') {
        loopCalls += 1;
        const nextAnchor = reqBody.afterAnchor === 'loop-1' ? 'loop-2' : 'loop-1';
        return {
          requestId: 'loop',
          servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
          revision: 8,
          coverage: {},
          complete: true,
          missingScopes: [],
          data: { items: [makeSession(1)], nextAnchor },
        };
      }
      return {
        requestId: 'empty',
        servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
        revision: 8,
        coverage: {},
        complete: true,
        missingScopes: [],
        data: { items: [] },
      };
    }, status);
    expect(loopCalls).toBeLessThanOrEqual(4);
    expect(loopSnap.complete).toBe(false);
    expect(loopSnap.missingScopes.some(s => s.includes('cursor_loop'))).toBe(true);

    // 3. Empty page with non-empty nextAnchor (stalled cursor) -> complete: false
    let stallCalls = 0;
    const stallSnap = await fetchSwarmCatalogSnapshot(async (_path, _method, body) => {
      const reqBody = (body ?? {}) as { collection?: string };
      if (reqBody.collection === 'sessions') {
        stallCalls += 1;
        return {
          requestId: 'stall',
          servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
          revision: 9,
          coverage: {},
          complete: true,
          missingScopes: [],
          data: { items: [], nextAnchor: 'stuck' },
        };
      }
      return {
        requestId: 'empty',
        servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
        revision: 9,
        coverage: {},
        complete: true,
        missingScopes: [],
        data: { items: [] },
      };
    }, status);
    expect(stallCalls).toBe(1);
    expect(stallSnap.complete).toBe(false);

    // 4. Explicit maxPages limit stopping while nextAnchor remains -> complete: false
    const truncatedSnap = await fetchSwarmCatalogSnapshot(async (_path, _method, body) => {
      const reqBody = (body ?? {}) as { collection?: string; afterAnchor?: string };
      if (reqBody.collection === 'sessions') {
        const start = reqBody.afterAnchor ? Number(reqBody.afterAnchor.replace('a-', '')) : 0;
        return {
          requestId: 'trunc',
          servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
          revision: 10,
          coverage: {},
          complete: true,
          missingScopes: [],
          data: { items: [makeSession(start + 1)], nextAnchor: `a-${start + 1}` },
        };
      }
      return {
        requestId: 'empty',
        servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
        revision: 10,
        coverage: {},
        complete: true,
        missingScopes: [],
        data: { items: [] },
      };
    }, status, undefined, { maxPages: 2, limit: 1 });
    expect(truncatedSnap.complete).toBe(false);
    expect(truncatedSnap.missingScopes.some(s => s.includes('truncated'))).toBe(true);

    // 5. Preserved fallback page from server -> complete: false
    const preservedSnap = await fetchSwarmCatalogSnapshot(async () => ({
      requestId: 'pres',
      servingInstance: { deviceId: 'dev-local', gatewayId: 'gw-local', runtimeId: 'default' },
      revision: 11,
      coverage: {},
      complete: true,
      missingScopes: [],
      data: { items: [], preserved: true },
    }), status);
    expect(preservedSnap.complete).toBe(false);
  });

  it('forwards localOnly, knownWriterEpoch, and knownPageDigest on session/open and exposes pageDigest only for full latest writer pages', async () => {
    const payloads: Array<Record<string, unknown>> = [];
    const digest = 'a'.repeat(64);

    // 1. Full latest writer page -> parses pageDigest and forwards known* fields
    const full = await openSwarmSessionPage(
      async (_path, _method, body) => {
        payloads.push((body ?? {}) as Record<string, unknown>);
        return {
          requestId: 'open-full',
          data: {
            sid: 'sid-1',
            page: [{ id: 'm1', role: 'assistant', text: 'Full' }],
            pageDigest: digest,
            unchanged: false,
            next: 'cur-1',
            writerEpoch: 3,
            contentRevision: 7,
            eventCut: 12,
            readOnly: false,
          },
        };
      },
      {
        sid: 'sid-1',
        limit: 20,
        knownContentRevision: 6,
        knownWriterEpoch: 3,
        knownPageDigest: 'b'.repeat(64),
      },
    );
    expect(payloads[0]).toEqual({
      sid: 'sid-1',
      limit: 20,
      knownContentRevision: 6,
      knownWriterEpoch: 3,
      knownPageDigest: 'b'.repeat(64),
    });
    expect(full.pageDigest).toBe(digest);

    // 2. Local-only replica seed -> forwards localOnly & allowReplica, NEVER exposes pageDigest
    const localSeed = await openSwarmSessionPage(
      async (_path, _method, body) => {
        payloads.push((body ?? {}) as Record<string, unknown>);
        return {
          requestId: 'open-local',
          data: {
            sid: 'sid-1',
            page: [{ id: 'm1', role: 'assistant', text: 'Plain replica' }],
            pageDigest: digest,
            readOnly: true,
            writerEpoch: 3,
            contentRevision: 7,
            eventCut: null,
          },
        };
      },
      { sid: 'sid-1', limit: 20, localOnly: true, allowReplica: true },
    );
    expect(payloads[1]).toEqual({ sid: 'sid-1', limit: 20, localOnly: true, allowReplica: true });
    expect(localSeed.readOnly).toBe(true);
    expect(localSeed.pageDigest).toBeUndefined();

    // 3. Paginated older page (`before`) -> NEVER exposes pageDigest
    const older = await openSwarmSessionPage(
      async () => ({
        requestId: 'open-older',
        data: {
          sid: 'sid-1',
          page: [{ id: 'm0', role: 'user', text: 'Older' }],
          pageDigest: digest,
          readOnly: false,
          writerEpoch: 3,
          contentRevision: 7,
        },
      }),
      { sid: 'sid-1', before: 'cur-1', limit: 20 },
    );
    expect(older.pageDigest).toBeUndefined();
  });

  it('encodes row.swarmWriterEpoch into buildSwarmSessionChatTarget scopeGeneration so desktop prefetch and open hit the exact epoch cache partition', () => {
    const target = buildSwarmSessionChatTarget({
      entry: {
        key: `${SWARM_REMOTE_HUB_ID}:dev-peer:proj-1`,
        project: {
          id: 'swarm:dev-peer:proj-1',
          hostId: 'dev-peer',
          remoteProjectId: 'proj-1',
          path: 'ws://repo',
          paths: ['ws://repo'],
          label: 'Repo',
          remoteState: 'ok',
        },
        host: {
          id: 'dev-peer',
          name: 'Mac Peer',
          state: 'connected',
          available: true,
          source: 'relay',
          instanceId: 'gw-peer',
        },
        target: {
          hubId: SWARM_REMOTE_HUB_ID,
          hostId: 'dev-peer',
          instanceId: 'gw-peer',
          scopeGeneration: encodeSwarmScopeGeneration('default', undefined, 'loc-1', 'iss:acc:net'),
        },
        online: true,
      },
      row: {
        id: 'sid-epoch-4',
        title: 'Epoch 4 Session',
        directory: 'ws://repo',
        updated: 1000,
        activity: 1000,
        created: 900,
        workspaceId: null,
        archived: false,
        archivedAt: 0,
        swarmWriterEpoch: 4,
      },
    });
    expect(parseSwarmScopeGeneration(target.remote?.scopeGeneration)).toEqual({
      runtimeId: 'default',
      writerEpoch: 4,
      locationId: 'loc-1',
      accountScope: 'iss:acc:net',
    });
  });
});
