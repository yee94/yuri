import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionUpstreamService } from '../../sessions/shared.ts';
import type { Handler, Identity, Mutation, Network, Offer, Replica } from '../contracts.ts';
import { createCatalog, createGatewaySessionSource } from './index.ts';
import type { LocalProjectInput } from './types.ts';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix = 'yuri-swarm-merge-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeIdentity(overrides: Partial<Identity> = {}): Identity {
  return {
    issuerId: 'tandem.example',
    accountId: 'acc-alice',
    networkId: 'net-main',
    appId: 'app.yuri',
    deviceId: 'dev-a',
    instanceId: 'inst-a',
    ...overrides,
  };
}

class SyncReplica implements Replica {
  readonly store = new Map<string, Map<string, (string | null)[]>>();
  readonly vectors = new Map<string, Record<string, number>>();
  private readonly listeners = new Set<(scope: string, keys: readonly string[]) => void>();
  readonly writtenBatches: Array<{ scope: string; changes: readonly Mutation[] }> = [];
  onBeforeWrite?: (scope: string, changes: readonly Mutation[]) => Promise<void> | void;

  constructor(readonly actorId: string) {}

  scopes(): readonly string[] {
    return [...new Set([...this.store.keys(), ...this.vectors.keys()])].sort();
  }

  get(scope: string, key: string): readonly (string | null)[] {
    return this.store.get(scope)?.get(key) ?? [];
  }

  *scan(scope: string, prefix: string): Iterable<[string, readonly (string | null)[]]> {
    const bucket = this.store.get(scope);
    if (!bucket) return;
    for (const [key, values] of bucket.entries()) {
      if (key.startsWith(prefix)) yield [key, values];
    }
  }

  async write(scope: string, changes: readonly Mutation[]): Promise<void> {
    await this.onBeforeWrite?.(scope, changes);
    this.writtenBatches.push({ scope, changes: [...changes] });
    let bucket = this.store.get(scope);
    if (!bucket) {
      bucket = new Map();
      this.store.set(scope, bucket);
    }
    const vec = { ...(this.vectors.get(scope) ?? {}) };
    const keys: string[] = [];
    for (const change of changes) {
      bucket.set(change.key, [change.value]);
      keys.push(change.key);
      vec[this.actorId] = (vec[this.actorId] ?? 0) + 1;
    }
    this.vectors.set(scope, vec);
    for (const listener of [...this.listeners]) {
      listener(scope, keys);
    }
  }

  /** Simulate receiving remote multi-head / merged ops from another peer via Folio sync. */
  injectRemote(
    scope: string,
    entries: ReadonlyArray<{ readonly key: string; readonly values: readonly (string | null)[] }>,
    remoteVector: Record<string, number>,
  ): void {
    let bucket = this.store.get(scope);
    if (!bucket) {
      bucket = new Map();
      this.store.set(scope, bucket);
    }
    const keys: string[] = [];
    for (const entry of entries) {
      bucket.set(entry.key, [...entry.values]);
      keys.push(entry.key);
    }
    const merged = { ...(this.vectors.get(scope) ?? {}) };
    for (const [actor, seq] of Object.entries(remoteVector)) {
      merged[actor] = Math.max(merged[actor] ?? 0, seq);
    }
    this.vectors.set(scope, merged);
    for (const listener of [...this.listeners]) {
      listener(scope, keys);
    }
  }

  vector(scope: string): Record<string, number> {
    return { ...(this.vectors.get(scope) ?? {}) };
  }

  subscribe(listener: (scope: string, keys: readonly string[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

class LocalNetwork implements Network {
  readonly published = new Map<string, { offer: Offer; handler: Handler }>();

  constructor(readonly self: Identity) {}

  list(service: string): readonly Offer[] {
    const entry = this.published.get(service);
    return entry ? [entry.offer] : [];
  }

  publish(service: string, metadata: Record<string, unknown>, handler: Handler): () => void {
    const offer: Offer = {
      id: `offer:${this.self.instanceId}:${service}`,
      service,
      instanceId: this.self.instanceId,
      deviceId: this.self.deviceId,
      revision: '1',
      expiresAt: Date.now() + 60_000,
      metadata,
    };
    this.published.set(service, { offer, handler });
    return () => {
      if (this.published.get(service)?.handler === handler) {
        this.published.delete(service);
      }
    };
  }

  async request(): Promise<Response> {
    return Response.json({ error: 'no_peers' }, { status: 503 });
  }
}

function jsonPost(pathname: string, body: unknown): Request {
  return new Request(`http://yuri.internal${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('Initial historical merge slice 1: complete local pagination into Folio', () => {
  it('projects host metadata, forwards includeChildren=false & truncated flag, and syncs multi-path workspace history into Folio partitions without redundant rewrites', async () => {
    const self = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const replica = new SyncReplica('actor-a');
    const seenRequests: Array<{ dir: string | null; cursor: string | null; order: string | null; parentID: string | null }> = [];
    let unarchived = false;
    let simulateTruncated = false;

    const dirMainSessions = [
      {
        id: 'ses-child-1',
        directory: '/repo/ws-main',
        parentID: 'ses-root-2',
        title: 'Child on Page 1',
        time: { created: 1000, updated: 4000 },
      },
      {
        id: 'ses-root-1',
        directory: '/repo/ws-main',
        title: 'Archived by Host Metadata',
        time: { created: 1100, updated: 3000 },
      },
    ];
    const dirMainPage2 = [
      {
        id: 'ses-root-2',
        directory: '/repo/ws-main',
        title: 'Parent on Page 2',
        time: { created: 900, updated: 2000 },
      },
      {
        id: 'ses-no-time',
        directory: '/repo/ws-main',
        title: 'Legacy No Timestamp',
      },
    ];
    const dirSubSessions = [
      {
        id: 'ses-sub-1',
        directory: '/repo/ws-sub',
        title: 'Sub Workspace Session',
        time: { created: 1200, updated: 3500 },
      },
    ];

    const upstream: SessionUpstreamService = {
      apiBaseUrl: () => null,
      fetch: (async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname === '/api/session') {
          const dir = url.searchParams.get('directory');
          const cursor = url.searchParams.get('cursor');
          const order = url.searchParams.get('order');
          const parentID = url.searchParams.get('parentID');
          seenRequests.push({ dir, cursor, order, parentID });

          if (dir === '/repo/ws-main') {
            if (!cursor) {
              return Response.json({
                data: dirMainSessions,
                cursor: { next: 'cur-main-2' },
              });
            }
            return Response.json({
              data: dirMainPage2,
              cursor: { next: null },
              ...(simulateTruncated ? { truncated: true } : {}),
            });
          }
          if (dir === '/repo/ws-sub') {
            return Response.json({
              data: dirSubSessions,
              cursor: { next: null },
            });
          }
          return Response.json({ data: [], cursor: { next: null } });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      }) as typeof globalThis.fetch,
    };

    const sessionSource = createGatewaySessionSource({
      upstream,
      sessionIndex: {
        snapshot: () => ({ available: true, runtime: 'default', revision: 1, directories: [], sessions: [] }) as never,
        archivePage: async () => ({ data: [], cursor: { next: null } }),
        runtimeKey: () => 'default',
        projectMany: async (sessions: Record<string, unknown>[]) =>
          sessions.map((s) =>
            s.id === 'ses-root-1'
              ? {
                  ...s,
                  title: 'Projected Host Title',
                  time: {
                    ...((s.time as Record<string, unknown> | undefined) ?? {}),
                    ...(unarchived ? {} : { archived: 8888 }),
                  },
                }
              : s,
          ),
      } as never,
    });

    // Verify includeChildren=false passes parentID=null and truncated flag is propagated
    simulateTruncated = true;
    const truncatedCheck = await sessionSource.listSessionsPage!({
      directory: '/repo/ws-main',
      cursor: 'cur-main-2',
      includeChildren: false,
    });
    expect(truncatedCheck.truncated).toBe(true);
    expect(seenRequests.at(-1)).toMatchObject({
      dir: '/repo/ws-main',
      cursor: 'cur-main-2',
      order: null,
      parentID: 'null',
    });
    simulateTruncated = false;

    const multiPathProject: LocalProjectInput & { paths: string[] } = {
      id: 'ws_demo',
      path: '/repo/ws-main',
      paths: ['/repo/ws-main', '/repo/ws-sub'],
      label: 'Demo Workspace',
    };

    let clock = 50_000;
    const catalog = createCatalog(
      { network: new LocalNetwork(self), replica, dataDir: makeTempDir() },
      {
        deviceName: 'Mac A',
        partitionCapacity: 2,
        now: () => (clock += 100),
        autoSyncOnStart: false,
        listLocalProjects: async () => [multiPathProject],
        sessionSource,
      },
    );
    cleanups.push(() => catalog.close());
    await catalog.ready();

    const first = await catalog.syncFromLocal();
    expect(first.complete).toBe(true);
    expect(first.syncedSessions).toBe(5);

    // Project should have BOTH locations under the same workspace project and enter Folio
    const projectsRes = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'projects', limit: 20 }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ projectId: string; name: string; locationIds: string[] }> } };
    expect(projectsRes.data.items).toHaveLength(1);
    expect(projectsRes.data.items[0]!.name).toBe('Demo Workspace');
    expect(projectsRes.data.items[0]!.locationIds).toHaveLength(2);

    // Archived session from Host metadata projection is in archives collection
    const archivesRes = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'archives', limit: 20 }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ sid: string; title: string; archivedAt: number }> } };
    expect(archivesRes.data.items.map((i) => i.title)).toEqual(['Projected Host Title']);
    expect(archivesRes.data.items[0]!.archivedAt).toBe(8888);

    // Cross-page child linked to parent on page 2, and sub-workspace session present
    const allRes = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', {
        collection: 'sessions',
        filter: { includeChildren: true, includeArchived: true },
        limit: 50,
      }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ sid: string; title: string; parentSid?: string }> } };
    const parent = allRes.data.items.find((i) => i.title === 'Parent on Page 2')!;
    const child = allRes.data.items.find((i) => i.title === 'Child on Page 1')!;
    const subSess = allRes.data.items.find((i) => i.title === 'Sub Workspace Session')!;
    expect(parent).toBeTruthy();
    expect(child.parentSid).toBe(parent.sid);
    expect(subSess).toBeTruthy();

    // All 5 sessions must exist in Folio across partitions (:sessions:0, :sessions:1, :sessions:2)
    const sessionScopes = replica.scopes().filter((s) => s.includes(':sessions:'));
    expect(sessionScopes.length).toBe(3);
    const folioSessionCount = sessionScopes.reduce((sum, sc) => sum + [...replica.scan(sc, 'session/')].length, 0);
    expect(folioSessionCount).toBe(5);

    // Re-running sync with advancing clock & no upstream changes MUST NOT rewrite Replica (even for ses-no-time)
    const batchesAfterFirst = replica.writtenBatches.length;
    const second = await catalog.syncFromLocal();
    expect(second.complete).toBe(true);
    expect(replica.writtenBatches.length).toBe(batchesAfterFirst);

    // Unarchiving a session clears archivedAt cleanly
    unarchived = true;
    const third = await catalog.syncFromLocal();
    expect(third.complete).toBe(true);
    const archivesAfterUnarchive = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'archives', limit: 20 }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ sid: string }> } };
    expect(archivesAfterUnarchive.data.items).toHaveLength(0);
  });
});

describe('Initial historical merge slice 2: failure never fakes success and retry never misses Folio writes', () => {
  it('does not admit a filtered scan and follows a long cursor chain through the last page', async () => {
    const self = makeIdentity({ deviceId: 'long', instanceId: 'long-instance' });
    const replica = new SyncReplica('long');
    const catalog = createCatalog({ network: new LocalNetwork(self), replica, dataDir: makeTempDir() }, {
      autoSyncOnStart: false, isFirstDevice: () => true,
      listLocalProjects: async () => [{ id: 'p', path: '/repo' }],
      sessionSource: { listSessionsPage: async ({ cursor, includeChildren }) => {
        if (!includeChildren) return { items: [], nextCursor: null };
        const page = Number(cursor ?? 0);
        return { items: [{ id: `s${page}`, directory: '/repo', title: `History ${page}` }], nextCursor: page < 500 ? String(page + 1) : null };
      } },
    });
    cleanups.push(() => catalog.close());
    await catalog.syncFromLocal({ includeChildren: false });
    expect(catalog.isMirrorReady()).toBe(false);
    expect(await catalog.syncFromLocal()).toMatchObject({ complete: true, syncedSessions: 501 });
    expect(catalog.isMirrorReady()).toBe(true);
  });

  it('marks incomplete when listLocalProjects fails and recovers completely on retry', async () => {
    const self = makeIdentity({ deviceId: 'dev-fail1', instanceId: 'inst-fail1' });
    const replica = new SyncReplica('actor-f1');
    let failProjects = true;

    const catalog = createCatalog(
      { network: new LocalNetwork(self), replica, dataDir: makeTempDir() },
      {
        deviceName: 'Mac Fail1',
        autoSyncOnStart: false,
        listLocalProjects: async () => {
          if (failProjects) throw new Error('settings read EBUSY');
          return [{ id: 'p1', path: '/repo/alpha', label: 'Alpha' }];
        },
        sessionSource: {
          listSessionsPage: async () => ({
            items: [{ id: 's1', directory: '/repo/alpha', title: 'Alpha S1', time: { created: 100, updated: 200 } }],
            nextCursor: null,
          }),
        },
      },
    );
    cleanups.push(() => catalog.close());
    await catalog.ready();

    const failed = await catalog.syncFromLocal();
    expect(failed.complete).toBe(false);
    expect(failed.partialDirectories.length).toBeGreaterThan(0);

    const pageWhileFailed = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'projects' }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { complete: boolean };
    expect(pageWhileFailed.complete).toBe(false);

    failProjects = false;
    const recovered = await catalog.syncFromLocal();
    expect(recovered.complete).toBe(true);
    expect(recovered.partialDirectories).toEqual([]);
    expect([...replica.scan(`catalog:${catalog.spaceId}:projects`, 'project/')]).toHaveLength(1);
    expect([...replica.scan(`catalog:${catalog.spaceId}:sessions:0`, 'session/')]).toHaveLength(1);
  });

  it('does not fake success or drop Folio writes on retry when project/session/parent-link replica writes fail mid-sync', async () => {
    const self = makeIdentity({ deviceId: 'dev-fail2', instanceId: 'inst-fail2' });
    const replica = new SyncReplica('actor-f2');

    let failProjectAlphaOnce = true;
    let failSessionTwoOnce = true;
    let failChildParentPatchOnce = true;

    replica.onBeforeWrite = (scope, changes) => {
      for (const ch of changes) {
        if (scope.endsWith(':projects') && ch.value?.includes('"Alpha"') && failProjectAlphaOnce) {
          failProjectAlphaOnce = false;
          throw new Error('transient folio project write error');
        }
        if (scope.includes(':sessions:') && ch.value?.includes('"Session 2"') && failSessionTwoOnce) {
          failSessionTwoOnce = false;
          throw new Error('transient folio session write error');
        }
        if (
          scope.includes(':sessions:') &&
          ch.value?.includes('"Child S3"') &&
          ch.value?.includes('"parentSid"') &&
          failChildParentPatchOnce
        ) {
          failChildParentPatchOnce = false;
          throw new Error('transient folio parent link write error');
        }
      }
    };

    const catalog = createCatalog(
      { network: new LocalNetwork(self), replica, dataDir: makeTempDir() },
      {
        deviceName: 'Mac Fail2',
        autoSyncOnStart: false,
        listLocalProjects: async () => [
          { id: 'p-alpha', path: '/repo/alpha', label: 'Alpha' },
          { id: 'p-beta', path: '/repo/beta', label: 'Beta' },
        ],
        sessionSource: {
          listSessionsPage: async ({ directory, cursor }) => {
            if (directory === '/repo/alpha') {
              if (!cursor) {
                return {
                  items: [
                    { id: 's1', directory: '/repo/alpha', title: 'Session 1', time: { created: 100, updated: 200 } },
                    { id: 's2', directory: '/repo/alpha', title: 'Session 2', time: { created: 110, updated: 210 } },
                    {
                      id: 's3-child',
                      directory: '/repo/alpha',
                      parentID: 's4-parent',
                      title: 'Child S3',
                      time: { created: 120, updated: 220 },
                    },
                  ],
                  nextCursor: 'alpha-p2',
                };
              }
              return {
                items: [{ id: 's4-parent', directory: '/repo/alpha', title: 'Parent S4', time: { created: 90, updated: 190 } }],
                nextCursor: null,
              };
            }
            if (directory === '/repo/beta') {
              return {
                items: [{ id: 'sb1', directory: '/repo/beta', title: 'Beta S1', time: { created: 150, updated: 250 } }],
                nextCursor: null,
              };
            }
            return { items: [], nextCursor: null };
          },
        },
      },
    );
    cleanups.push(() => catalog.close());
    await catalog.ready();

    // Attempt 1: Alpha project publish fails, Beta still succeeds (isolation!), Alpha Session 2 publish fails -> incomplete
    const attempt1 = await catalog.syncFromLocal();
    expect(attempt1.complete).toBe(false);
    expect(attempt1.partialDirectories).toContain('/repo/alpha');
    expect(attempt1.partialDirectories).not.toContain('/repo/beta');

    // Beta project & session MUST already be in Folio despite Alpha failing
    const projEntries1 = [...replica.scan(`catalog:${catalog.spaceId}:projects`, 'project/')];
    expect(projEntries1.some(([, vals]) => vals[0]?.includes('"Beta"'))).toBe(true);
    expect(projEntries1.some(([, vals]) => vals[0]?.includes('"Alpha"'))).toBe(false);

    // Attempt 2: Alpha project & Session 2 now enter Folio, but parent-link patch for Child S3 fails -> still incomplete!
    const attempt2 = await catalog.syncFromLocal();
    expect(attempt2.complete).toBe(false);
    expect(attempt2.partialDirectories).toContain('/repo/alpha');

    // Alpha project & Session 2 MUST have been published on retry even though SQLite already had them!
    const projEntries2 = [...replica.scan(`catalog:${catalog.spaceId}:projects`, 'project/')];
    expect(projEntries2.some(([, vals]) => vals[0]?.includes('"Alpha"'))).toBe(true);
    const sessEntries2 = [...replica.scan(`catalog:${catalog.spaceId}:sessions:0`, 'session/')];
    expect(sessEntries2.some(([, vals]) => vals[0]?.includes('"Session 2"'))).toBe(true);

    // Attempt 3: Parent-link patch succeeds -> complete: true and Child S3 in Folio now carries parentSid!
    const attempt3 = await catalog.syncFromLocal();
    expect(attempt3.complete).toBe(true);
    expect(attempt3.partialDirectories).toEqual([]);

    const sessEntries3 = [...replica.scan(`catalog:${catalog.spaceId}:sessions:0`, 'session/')];
    expect(sessEntries3).toHaveLength(5);
    const childEntry = sessEntries3.find(([, vals]) => vals[0]?.includes('"Child S3"'));
    expect(childEntry?.[1][0]).toContain('"parentSid"');

    // Attempt 4: Clean no-op retry writes 0 batches to Folio
    const batchesBeforeNoop = replica.writtenBatches.length;
    const attempt4 = await catalog.syncFromLocal();
    expect(attempt4.complete).toBe(true);
    expect(replica.writtenBatches.length).toBe(batchesBeforeNoop);
  });
});

describe('Initial historical merge slice 3: repeated merges preserve distinct device sources and never collide on sanitized paths', () => {
  it('hydrates own sanitized project from Folio before local sync without PRIMARY KEY crash and preserves real local path against replays', async () => {
    const self = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const replica = new SyncReplica('actor-a');

    // Step 1: First node instance syncs local project /repo/orders into Folio (sanitized as wsref_*)
    const cat1 = createCatalog(
      { network: new LocalNetwork(self), replica, dataDir: makeTempDir() },
      {
        deviceName: 'Mac A',
        autoSyncOnStart: false,
        listLocalProjects: async () => [{ id: 'p1', path: '/repo/orders', label: 'Orders' }],
        sessionSource: {
          listSessionsPage: async () => ({
            items: [{ id: 's1', directory: '/repo/orders', title: 'Order Chat', time: { created: 1000, updated: 2000 } }],
            nextCursor: null,
          }),
        },
      },
    );
    cleanups.push(() => cat1.close());
    await cat1.ready();
    expect((await cat1.syncFromLocal()).complete).toBe(true);
    await cat1.close();

    // Step 2: Fresh local catalog DB starts against the SAME existing Folio replica (contains sanitized wsref_*)
    const cat2 = createCatalog(
      { network: new LocalNetwork(self), replica, dataDir: makeTempDir() },
      {
        deviceName: 'Mac A',
        autoSyncOnStart: false,
        listLocalProjects: async () => [{ id: 'p1', path: '/repo/orders', label: 'Orders' }],
        sessionSource: {
          listSessionsPage: async () => ({
            items: [{ id: 's1', directory: '/repo/orders', title: 'Order Chat', time: { created: 1000, updated: 2000 } }],
            nextCursor: null,
          }),
        },
      },
    );
    cleanups.push(() => cat2.close());
    await cat2.ready();

    // Even before local sync, hydrated project and session from Folio are queryable
    const preSyncProjects = (await (await cat2.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'projects' }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ projectId: string; locations: Array<{ workspaceRef: string }> }> } };
    expect(preSyncProjects.data.items).toHaveLength(1);
    expect(preSyncProjects.data.items[0]!.locations[0]!.workspaceRef).toMatch(/^wsref_/);

    // Local sync with real path /repo/orders MUST NOT crash on PRIMARY KEY and MUST restore real local path
    const sync2 = await cat2.syncFromLocal();
    expect(sync2.complete).toBe(true);

    const postSyncProjects = (await (await cat2.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'projects' }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ projectId: string; locations: Array<{ workspaceRef: string }> }> } };
    expect(postSyncProjects.data.items).toHaveLength(1);
    expect(postSyncProjects.data.items[0]!.locations[0]!.workspaceRef).toBe('/repo/orders');

    // Replaying the sanitized Folio entry MUST NOT downgrade local real path back to wsref_*
    const projectScope = `catalog:${cat2.spaceId}:projects`;
    const [[projKey, projVals]] = [...replica.scan(projectScope, 'project/')];
    replica.injectRemote(projectScope, [{ key: projKey, values: projVals }], { 'actor-peer': 1 });

    const afterReplay = (await (await cat2.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'projects' }),
      { principal: self, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ projectId: string; locations: Array<{ workspaceRef: string }> }> } };
    expect(afterReplay.data.items[0]!.locations[0]!.workspaceRef).toBe('/repo/orders');
  });

  it('merges concurrent multi-head shared projects preserving all device locations, higher revision metadata, and tombstone dominance', async () => {
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const replica = new SyncReplica('actor-a');
    const catalog = createCatalog(
      { network: new LocalNetwork(idA), replica, dataDir: makeTempDir() },
      { deviceName: 'Mac A', autoSyncOnStart: false },
    );
    cleanups.push(() => catalog.close());
    await catalog.ready();

    const projectScope = `catalog:${catalog.spaceId}:projects`;
    const sessionScope = `catalog:${catalog.spaceId}:sessions:0`;

    // Concurrent multi-head on shared project: higher revision (rev 2, Linux B) appears BEFORE lower revision (rev 1, Mac A)
    const headRev2B = JSON.stringify({
      kind: 'project',
      projectId: 'proj_shared_1',
      name: 'Orders Renamed on B',
      color: '#22cc88',
      createdAt: 2000,
      updatedAt: 9000,
      archivedAt: 0,
      revision: 2,
      locations: [
        {
          locationId: 'loc_b',
          instance: { deviceId: 'dev-b', gatewayId: 'inst-b', runtimeId: 'default' },
          sourceDeviceName: 'Linux B',
          workspaceRef: 'wsref_bbbb',
        },
      ],
    });
    const headRev1A = JSON.stringify({
      kind: 'project',
      projectId: 'proj_shared_1',
      name: 'Orders Old Name',
      createdAt: 1000,
      updatedAt: 5000,
      archivedAt: 0,
      revision: 1,
      locations: [
        {
          locationId: 'loc_a',
          instance: { deviceId: 'dev-a', gatewayId: 'inst-a', runtimeId: 'default' },
          sourceDeviceName: 'Mac A',
          workspaceRef: 'wsref_aaaa',
        },
      ],
    });

    replica.injectRemote(
      projectScope,
      [{ key: 'project/proj_shared_1', values: [headRev2B, headRev1A] }],
      { 'actor-b': 2, 'actor-a': 1 },
    );

    const pPage1 = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'projects' }),
      { principal: idA, signal: new AbortController().signal },
    )).json()) as {
      revision: number;
      data: {
        items: Array<{
          projectId: string;
          name: string;
          createdAt: number;
          updatedAt: number;
          revision: number;
          locations: Array<{ locationId: string; sourceDeviceName?: string; instance: { deviceId: string } }>;
        }>;
      };
    };
    expect(pPage1.data.items).toHaveLength(1);
    const shared = pPage1.data.items[0]!;
    expect(shared.name).toBe('Orders Renamed on B');
    expect(shared.createdAt).toBe(1000);
    expect(shared.updatedAt).toBe(9000);
    expect(shared.locations.map((l) => `${l.instance.deviceId}:${l.sourceDeviceName}`).sort()).toEqual([
      'dev-a:Mac A',
      'dev-b:Linux B',
    ]);

    // Repeating the exact same merge is idempotent (no revision bump, both device sources intact)
    const revBeforeRepeat = pPage1.revision;
    replica.injectRemote(
      projectScope,
      [{ key: 'project/proj_shared_1', values: [headRev1A, headRev2B] }],
      { 'actor-b': 2, 'actor-a': 1 },
    );
    const pPage2 = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'projects' }),
      { principal: idA, signal: new AbortController().signal },
    )).json()) as { revision: number; data: { items: Array<{ locations: unknown[]; name: string }> } };
    expect(pPage2.revision).toBe(revBeforeRepeat);
    expect(pPage2.data.items[0]!.name).toBe('Orders Renamed on B');
    expect(pPage2.data.items[0]!.locations).toHaveLength(2);

    // Multi-head session with tombstone BEFORE live head MUST NOT resurrect deleted session
    const tombstoneHead = JSON.stringify({
      kind: 'session',
      sid: 'sid_deleted_race',
      projectId: 'proj_shared_1',
      locationId: 'loc_b',
      title: 'Deleted Chat',
      sourceDeviceName: 'Linux B',
      writer: { deviceId: 'dev-b', gatewayId: 'inst-b', runtimeId: 'default', epoch: 1 },
      contentRevision: 2,
      activityUpdatedAt: 5000,
      createdAt: 4000,
      updatedAt: 5000,
      archivedAt: 0,
      partitionScope: sessionScope,
      replicaRefs: [],
      deletedAt: 6000,
    });
    const liveHead = JSON.stringify({
      kind: 'session',
      sid: 'sid_deleted_race',
      projectId: 'proj_shared_1',
      locationId: 'loc_b',
      title: 'Zombie Live Head',
      sourceDeviceName: 'Linux B',
      writer: { deviceId: 'dev-b', gatewayId: 'inst-b', runtimeId: 'default', epoch: 1 },
      contentRevision: 1,
      activityUpdatedAt: 4500,
      createdAt: 4000,
      updatedAt: 4500,
      archivedAt: 0,
      partitionScope: sessionScope,
      replicaRefs: [],
    });
    replica.injectRemote(
      sessionScope,
      [{ key: 'session/sid_deleted_race', values: [tombstoneHead, liveHead] }],
      { 'actor-b': 3 },
    );
    const sPage = (await (await catalog.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions' }),
      { principal: idA, signal: new AbortController().signal },
    )).json()) as { data: { items: Array<{ sid: string }> } };
    expect(sPage.data.items.some((s) => s.sid === 'sid_deleted_race')).toBe(false);
  });
});

describe('Initial historical merge slice 4: concurrent remote receive is queryable locally and partition vectors stay complete', () => {
  it('never drops remote projects/sessions or vector updates arriving while local replica.write is in flight, and refreshes published coverage on vector-only updates', async () => {
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const replicaA = new SyncReplica('actor-a');
    const netA = new LocalNetwork(idA);

    const catalogA = createCatalog(
      { network: netA, replica: replicaA, dataDir: makeTempDir() },
      {
        deviceName: 'Mac A',
        isFirstDevice: () => true,
        autoSyncOnStart: false,
        listLocalProjects: async () => [{ id: 'pa', path: '/repo/orders', label: 'Orders A' }],
        sessionSource: {
          listSessionsPage: async () => ({
            items: [{ id: 'ses-a1', directory: '/repo/orders', title: 'Session A1', time: { created: 1000, updated: 2000 } }],
            nextCursor: null,
          }),
        },
      },
    );
    cleanups.push(() => catalogA.close());
    await catalogA.ready();

    const projectScope = `catalog:${catalogA.spaceId}:projects`;
    const sessScope0 = `catalog:${catalogA.spaceId}:sessions:0`;
    const sessScope1 = `catalog:${catalogA.spaceId}:sessions:1`;

    // Inject remote B data right in the middle of A's async replica.write (while local write is in flight!)
    let injectedDuringWrite = false;
    replicaA.onBeforeWrite = async (scope) => {
      if (scope === sessScope0 && !injectedDuringWrite) {
        injectedDuringWrite = true;
        await Promise.resolve();
        replicaA.injectRemote(
          projectScope,
          [
            {
              key: 'project/proj_remote_b',
              values: [
                JSON.stringify({
                  kind: 'project',
                  projectId: 'proj_remote_b',
                  name: 'Orders B',
                  createdAt: 1500,
                  updatedAt: 2500,
                  archivedAt: 0,
                  revision: 1,
                  locations: [
                    {
                      locationId: 'loc_remote_b',
                      instance: { deviceId: 'dev-b', gatewayId: 'inst-b', runtimeId: 'default' },
                      sourceDeviceName: 'Linux B',
                      workspaceRef: 'wsref_remote_b',
                    },
                  ],
                }),
              ],
            },
          ],
          { 'actor-b': 1 },
        );
        replicaA.injectRemote(
          sessScope0,
          [
            {
              key: 'session/sid_remote_b0',
              values: [
                JSON.stringify({
                  kind: 'session',
                  sid: 'sid_remote_b0',
                  projectId: 'proj_remote_b',
                  locationId: 'loc_remote_b',
                  title: 'Remote Session B0',
                  sourceDeviceName: 'Linux B',
                  writer: { deviceId: 'dev-b', gatewayId: 'inst-b', runtimeId: 'default', epoch: 1 },
                  contentRevision: 1,
                  activityUpdatedAt: 3000,
                  createdAt: 2000,
                  updatedAt: 3000,
                  archivedAt: 0,
                  partitionScope: sessScope0,
                  replicaRefs: [],
                }),
              ],
            },
          ],
          { 'actor-b': 1 },
        );
        replicaA.injectRemote(
          sessScope1,
          [
            {
              key: 'session/sid_remote_b1',
              values: [
                JSON.stringify({
                  kind: 'session',
                  sid: 'sid_remote_b1',
                  projectId: 'proj_remote_b',
                  locationId: 'loc_remote_b',
                  title: 'Remote Session B1',
                  sourceDeviceName: 'Linux B',
                  writer: { deviceId: 'dev-b', gatewayId: 'inst-b', runtimeId: 'default', epoch: 1 },
                  contentRevision: 1,
                  activityUpdatedAt: 3100,
                  createdAt: 2100,
                  updatedAt: 3100,
                  archivedAt: 0,
                  partitionScope: sessScope1,
                  replicaRefs: [],
                }),
              ],
            },
          ],
          { 'actor-b': 1 },
        );
      }
    };

    const syncRes = await catalogA.syncFromLocal();
    expect(syncRes.complete).toBe(true);
    expect(injectedDuringWrite).toBe(true);

    // Local query on A MUST return both A and B projects and all 3 sessions (A1, B0, B1)
    const projPage = (await (await catalogA.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'projects', limit: 20 }),
      { principal: idA, signal: new AbortController().signal },
    )).json()) as {
      coverage: Record<string, Record<string, number>>;
      data: { items: Array<{ name: string; locations: Array<{ sourceDeviceName?: string }> }> };
    };
    expect(projPage.data.items.map((p) => p.name).sort()).toEqual(['Orders A', 'Orders B']);

    const sessPage = (await (await catalogA.handle(
      jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions', limit: 20 }),
      { principal: idA, signal: new AbortController().signal },
    )).json()) as {
      coverage: Record<string, Record<string, number>>;
      data: { items: Array<{ title: string; sourceDeviceName?: string }> };
    };
    expect(sessPage.data.items.map((s) => `${s.title}@${s.sourceDeviceName}`).sort()).toEqual([
      'Remote Session B0@Linux B',
      'Remote Session B1@Linux B',
      'Session A1@Mac A',
    ]);

    // Partition coverage must include projects, sessions:0, sessions:1 with BOTH actors!
    expect(sessPage.coverage[projectScope]).toEqual({ 'actor-a': 1, 'actor-b': 1 });
    expect(sessPage.coverage[sessScope0]).toEqual({ 'actor-a': 1, 'actor-b': 1 });
    expect(sessPage.coverage[sessScope1]).toEqual({ 'actor-b': 1 });

    // Vector-only remote update (identical payload, higher actor-b seq) MUST refresh published offer metadata coverage
    const existingB1 = replicaA.get(sessScope1, 'session/sid_remote_b1');
    replicaA.injectRemote(sessScope1, [{ key: 'session/sid_remote_b1', values: existingB1 }], { 'actor-b': 4 });
    const publishedMeta = netA.list('catalog')[0]!.metadata as { coverage: Record<string, Record<string, number>> };
    expect(publishedMeta.coverage[sessScope1]).toEqual({ 'actor-b': 4 });
  });

  it('converges bidirectional first-time historical merge between two gateways and hydrates cleanly onto a third reader node', async () => {
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const idC = makeIdentity({ deviceId: 'dev-c', instanceId: 'inst-c' });
    const repA = new SyncReplica('actor-a');
    const repB = new SyncReplica('actor-b');
    const repC = new SyncReplica('actor-c');

    const syncReplicasBidirectional = (left: SyncReplica, right: SyncReplica) => {
      const push = (from: SyncReplica, to: SyncReplica) => {
        for (const scope of from.scopes()) {
          const entries: Array<{ key: string; values: readonly (string | null)[] }> = [];
          for (const [key, values] of from.scan(scope, '')) {
            const existing = to.get(scope, key);
            const merged = [...new Set([...existing, ...values])];
            entries.push({ key, values: merged });
          }
          if (entries.length > 0 || Object.keys(from.vector(scope)).length > 0) {
            to.injectRemote(scope, entries, from.vector(scope));
          }
        }
      };
      push(left, right);
      push(right, left);
    };

    const catA = createCatalog(
      { network: new LocalNetwork(idA), replica: repA, dataDir: makeTempDir() },
      {
        deviceName: 'Mac A',
        partitionCapacity: 2,
        autoSyncOnStart: false,
        listLocalProjects: async () => [
          { id: 'pa-1', path: '/repo/orders', label: 'Orders' },
          { id: 'pa-2', path: '/repo/billing', label: 'Billing' },
        ],
        sessionSource: {
          listSessionsPage: async ({ directory, cursor }) => {
            if (directory === '/repo/orders') {
              if (!cursor) {
                return {
                  items: [
                    { id: 'shared-native-1', directory: '/repo/orders', title: 'A Orders #1', time: { created: 1000, updated: 4000 } },
                    { id: 'a-ord-2', directory: '/repo/orders', title: 'A Orders #2', time: { created: 1010, updated: 3900 } },
                  ],
                  nextCursor: 'a-p2',
                };
              }
              return {
                items: [{ id: 'a-ord-3', directory: '/repo/orders', title: 'A Orders #3', time: { created: 1020, updated: 3800 } }],
                nextCursor: null,
              };
            }
            if (directory === '/repo/billing') {
              return {
                items: [{ id: 'a-bill-1', directory: '/repo/billing', title: 'A Billing #1', time: { created: 1030, updated: 3700 } }],
                nextCursor: null,
              };
            }
            return { items: [], nextCursor: null };
          },
        },
      },
    );

    const catB = createCatalog(
      { network: new LocalNetwork(idB), replica: repB, dataDir: makeTempDir() },
      {
        deviceName: 'Linux B',
        partitionCapacity: 2,
        autoSyncOnStart: false,
        listLocalProjects: async () => [
          { id: 'pb-1', path: '/repo/orders', label: 'Orders' },
          { id: 'pb-2', path: '/repo/infra', label: 'Infra' },
        ],
        sessionSource: {
          listSessionsPage: async ({ directory, cursor }) => {
            if (directory === '/repo/orders') {
              if (!cursor) {
                return {
                  items: [
                    { id: 'shared-native-1', directory: '/repo/orders', title: 'B Orders #1', time: { created: 2000, updated: 5000 } },
                    { id: 'b-ord-2', directory: '/repo/orders', title: 'B Orders #2', time: { created: 2010, updated: 4900 } },
                  ],
                  nextCursor: 'b-p2',
                };
              }
              return {
                items: [
                  { id: 'b-ord-arch', directory: '/repo/orders', title: 'B Archived', time: { created: 1500, updated: 1600, archived: 1700 } },
                ],
                nextCursor: null,
              };
            }
            if (directory === '/repo/infra') {
              return {
                items: [{ id: 'b-inf-1', directory: '/repo/infra', title: 'B Infra #1', time: { created: 2020, updated: 4800 } }],
                nextCursor: null,
              };
            }
            return { items: [], nextCursor: null };
          },
        },
      },
    );
    cleanups.push(() => catA.close(), () => catB.close());
    await Promise.all([catA.ready(), catB.ready()]);

    // Both nodes ingest their own full local history into Folio
    expect((await catA.syncFromLocal()).complete).toBe(true);
    expect((await catB.syncFromLocal()).complete).toBe(true);

    // Bidirectional Folio merge + repeated local sync + repeated bidirectional merge
    syncReplicasBidirectional(repA, repB);
    expect((await catA.syncFromLocal()).complete).toBe(true);
    expect((await catB.syncFromLocal()).complete).toBe(true);
    syncReplicasBidirectional(repA, repB);

    const readSummary = async (cat: typeof catA, principal: Identity) => {
      const projects = (await (await cat.handle(
        jsonPost('/api/yuri/swarm/catalog/page', { collection: 'projects', limit: 20 }),
        { principal, signal: new AbortController().signal },
      )).json()) as {
        complete: boolean;
        coverage: Record<string, Record<string, number>>;
        data: { items: Array<{ projectId: string; name: string; locations: Array<{ sourceDeviceName?: string }> }> };
      };
      const sessions = (await (await cat.handle(
        jsonPost('/api/yuri/swarm/catalog/page', { collection: 'sessions', limit: 50 }),
        { principal, signal: new AbortController().signal },
      )).json()) as {
        complete: boolean;
        coverage: Record<string, Record<string, number>>;
        data: { items: Array<{ sid: string; title: string; sourceDeviceName?: string }> };
      };
      const archives = (await (await cat.handle(
        jsonPost('/api/yuri/swarm/catalog/page', { collection: 'archives', limit: 50 }),
        { principal, signal: new AbortController().signal },
      )).json()) as { data: { items: Array<{ sid: string; title: string; sourceDeviceName?: string }> } };
      return { projects, sessions, archives };
    };

    const sumA = await readSummary(catA, idA);
    const sumB = await readSummary(catB, idB);

    // Both A and B have 4 distinct projects (2 from Mac A, 2 from Linux B), 7 active sessions, 1 archive
    expect(sumA.projects.data.items).toHaveLength(4);
    expect(sumB.projects.data.items).toHaveLength(4);
    expect(sumA.projects.data.items.map((p) => `${p.name}@${p.locations[0]?.sourceDeviceName}`).sort()).toEqual([
      'Billing@Mac A',
      'Infra@Linux B',
      'Orders@Linux B',
      'Orders@Mac A',
    ]);
    expect(sumB.projects.data.items.map((p) => `${p.name}@${p.locations[0]?.sourceDeviceName}`).sort()).toEqual([
      'Billing@Mac A',
      'Infra@Linux B',
      'Orders@Linux B',
      'Orders@Mac A',
    ]);

    const expectedActive = [
      'A Billing #1@Mac A',
      'A Orders #1@Mac A',
      'A Orders #2@Mac A',
      'A Orders #3@Mac A',
      'B Infra #1@Linux B',
      'B Orders #1@Linux B',
      'B Orders #2@Linux B',
    ];
    expect(sumA.sessions.data.items.map((s) => `${s.title}@${s.sourceDeviceName}`).sort()).toEqual(expectedActive);
    expect(sumB.sessions.data.items.map((s) => `${s.title}@${s.sourceDeviceName}`).sort()).toEqual(expectedActive);
    expect(sumA.archives.data.items.map((s) => `${s.title}@${s.sourceDeviceName}`)).toEqual(['B Archived@Linux B']);
    expect(sumB.archives.data.items.map((s) => `${s.title}@${s.sourceDeviceName}`)).toEqual(['B Archived@Linux B']);

    // Partition vectors on A and B are identical and cover both actors across projects and all session partitions
    expect(sumA.sessions.coverage).toEqual(sumB.sessions.coverage);
    const projectScope = `catalog:${catA.spaceId}:projects`;
    const sess0 = `catalog:${catA.spaceId}:sessions:0`;
    const sess1 = `catalog:${catA.spaceId}:sessions:1`;
    expect(sumA.sessions.coverage[projectScope]).toEqual({ 'actor-a': 2, 'actor-b': 2 });
    expect(sumA.sessions.coverage[sess0]).toEqual({ 'actor-a': 2, 'actor-b': 2 });
    expect(sumA.sessions.coverage[sess1]).toEqual({ 'actor-a': 2, 'actor-b': 2 });

    // Third node C joins with pre-synced Folio BEFORE creating Catalog -> hydrates everything immediately on ready()
    syncReplicasBidirectional(repA, repC);
    const catC = createCatalog(
      { network: new LocalNetwork(idC), replica: repC, dataDir: makeTempDir() },
      { deviceName: 'Reader C', autoSyncOnStart: false },
    );
    cleanups.push(() => catC.close());
    await catC.ready();

    const sumC = await readSummary(catC, idC);
    expect(sumC.projects.data.items).toHaveLength(4);
    expect(sumC.sessions.data.items.map((s) => `${s.title}@${s.sourceDeviceName}`).sort()).toEqual(expectedActive);
    expect(sumC.archives.data.items.map((s) => `${s.title}@${s.sourceDeviceName}`)).toEqual(['B Archived@Linux B']);
    expect(sumC.sessions.coverage).toEqual(sumA.sessions.coverage);
  });
});
