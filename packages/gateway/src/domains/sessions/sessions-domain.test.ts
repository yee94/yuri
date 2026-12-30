import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Effect, Layer, ManagedRuntime, Stream } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayConfigLive } from '../../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive } from '../../core/event-bus.ts';
import { GatewayRouter } from '../../core/router.ts';
import { SqliteManagerLive, openSqliteDb, type SqliteDb } from '../../core/sqlite.ts';
import { registerSessionIndexRoutes } from './session-index.ts';
import { projectSessionWithMetadata } from './metadata-and-folders.ts';
import {
  QUEUE_LIMITS, SessionUpstreamLive, SessionsDomainLive, createContentSearch, createConversations, createMessageQueueService,
  createSessionFolders, createSessionIndex, createSessionMetadata, createSessionTitles, createTranscriptCache, registerSessionRoutes, resolveTranscriptCacheDbPath,
  sessionDomainServices, type SessionUpstreamService, type TitleGenerator,
} from './index.ts';

type Json = Record<string, any>;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const tempDir = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-sessions-')));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const memoryDb = async (): Promise<SqliteDb> => {
  const db = await openSqliteDb(':memory:');
  cleanups.push(() => db.close());
  return db;
};
const upstreamOf = (handler: (url: URL, init?: RequestInit) => Response | Promise<Response>): SessionUpstreamService => ({
  apiBaseUrl: () => null,
  fetch: (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : null;
    return handler(new URL(request ? request.url : String(input)), init ?? request ?? undefined);
  }) as typeof globalThis.fetch,
});
const codeOf = (action: () => unknown): string | undefined => {
  try {
    action();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
};

describe('session index', () => {
  it('recovers scheduled forks from history and preserves them after completion, rename and restart', async () => {
    const db = await memoryDb();
    const source = { id: 'job', directory: '/repo', title: '[Scheduled] Review', time: { updated: 100 }, metadata: { yuri: { scheduledTask: { taskID: 't', runId: 'r' } } } };
    const fork = { ...source, id: 'chat', title: '[Scheduled] Review (fork #1)', fork: { sessionID: source.id } };
    const upstream = upstreamOf(() => Response.json({ data: [source, fork] }));
    const options = { db, upstream, now: () => 200 };
    const index = createSessionIndex(options);
    db.prepare('INSERT INTO session_index_meta(key, value) VALUES (?, ?)').run(
      `history_backfill:model_project_ref_v2:${index.runtimeKey()}`, JSON.stringify({ complete: true, cursor: null, cutoff: 0 }));
    index.upsert({ id: 'recent', directory: '/other', time: { updated: 90_000 } });
    index.enqueue([], { startup: true });
    await index.whenIdle();
    const repo = (owner: typeof index) => owner.snapshot().directories.find((d: Json) => d.directory === '/repo')?.sessions;
    expect(repo(index)).toMatchObject([{ id: 'chat', fork: { sessionID: 'job' } }]);
    index.setSettled('chat');
    index.upsert({ ...fork, fork: undefined, time: { updated: 201 } });
    index.rename('chat', '[Scheduled] Review (fork #2)', 201);
    await index.ingestEvent({ id: 'e', seq: 1, instanceId: 'local', sessionId: 'chat', type: 'turn.completed', timestamp: 202, properties: {} });
    await index.stop();
    const restarted = createSessionIndex(options);
    expect(repo(restarted)).toMatchObject([{ id: 'chat', time: { settled: 200 }, fork: { sessionID: 'job' } }]);
    expect((await restarted.archivePage(null, true)).data.map(r => r.id)).toEqual(['chat']);
    await restarted.stop();
  });
  it('applies a user message sharing an in-flight completion lookup', async () => {
    const fetch = vi.fn(() => Response.json({ data: { id: 'job', directory: '/repo', time: { updated: 101 } } }));
    const index = createSessionIndex({ db: await memoryDb(), upstream: upstreamOf(fetch), now: () => 100 });
    index.setSettled('job');
    await Promise.all([index.adopt('job'), index.adopt('job', 130)]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(index.findBySessionId('job')?.activityUpdatedAt).toBe(130);
    expect(index.snapshot().directories[0].sessions[0].time.settled).toBeUndefined();
    await index.stop();
  });
  it('keeps a scheduled task settled through completion, but reopens it on a new user message', async () => {
    const task = { id: 'job', directory: '/repo', time: { updated: 101 }, metadata: { yuri: { scheduledTask: { taskID: 'task', visible: true } } } };
    const index = createSessionIndex({ db: await memoryDb(), upstream: upstreamOf(() => Response.json({ data: task })), now: () => 100 });
    const base = { seq: 1, id: 'event', instanceId: 'local', sessionId: task.id, properties: {} };
    index.setSettled(task.id);
    for (const type of ['session.execution.started', 'session.execution.succeeded', 'turn.completed']) {
      await index.ingestEvent({ ...base, type, timestamp: 120 });
      expect(index.snapshot().directories[0].sessions[0].time.settled).toBe(100);
      expect(index.findBySessionId(task.id)?.activityUpdatedAt).toBe(120);
    }
    await index.ingestEvent({ ...base, type: 'message.updated', timestamp: 130, properties: { info: { role: 'user', time: { created: 130 } } } });
    expect(index.snapshot().directories[0].sessions[0].time.settled).toBeUndefined();
    await index.stop();
  });
  it('restores an evicted task without forging activity or losing its override on a failed read', async () => {
    let fail = true;
    const upstream = upstreamOf(() => fail ? new Response(null, { status: 503 }) : Response.json({ data: {
      id: 'older', directory: '/repo', time: { updated: 2 }, metadata: { yuri: { scheduledTask: { taskID: 'job', visible: true } } },
    } }));
    const index = createSessionIndex({ db: await memoryDb(), upstream });
    index.setSettled('older');
    for (let i = 0; i < 21; i++) index.upsert({ id: `new-${i}`, directory: '/repo', time: { updated: 100 + i } });
    const router = new GatewayRouter();
    registerSessionIndexRoutes(router, index, upstream);
    const restore = () => Effect.runPromise(router.handle(new Request('http://gateway/api/yuri/session-index/session/older/settle', { method: 'DELETE' })));
    expect((await restore()).status).toBe(503);
    fail = false;
    expect((await restore()).status).toBe(204);
    index.upsert({ id: 'latest', directory: '/repo', time: { updated: 200 } });
    const row = index.snapshot().directories[0].sessions.find((s: Json) => s.id === 'older');
    expect(row.time.updated).toBe(2);
    expect(row.time.settled).toBeUndefined();
    await index.stop();
  });
  it('finds Host archives and manually settled scheduled tasks beyond the directory head', async () => {
    const scheduled = { yuri: { scheduledTask: { taskID: 'job', visible: true } } };
    const upstream = upstreamOf(url => {
      expect(url.searchParams.has('archived')).toBe(false);
      if (url.searchParams.has('cursor')) return Response.json({ data: [], cursor: {} });
      return Response.json({ data: [
        { id: 'task', metadata: scheduled },
        { id: 'host', metadata: { yuri: { ...scheduled.yuri, archive: { archivedAt: 42 } } } },
        { id: 'native', time: { archived: 21 } },
        { id: 'restored', time: { archived: 21 }, metadata: { yuri: { archive: { archivedAt: 0 } } } },
        { id: 'hidden', metadata: { yuri: { scheduledTask: { taskID: 'job' } } } },
        { id: 'child', parentID: 'host', time: { archived: 22 } },
      ].map(row => ({ directory: '/repo', ...row })), cursor: { next: 'later' } });
    });
    const index = createSessionIndex({ db: await memoryDb(), upstream, now: () => 90,
      projectSession: row => projectSessionWithMetadata(row, undefined) });
    index.setSettled('task');
    index.setSettled('hidden');
    const router = new GatewayRouter();
    registerSessionIndexRoutes(router, index, upstream);
    const read = async () => (await Effect.runPromise(router.handle(new Request('http://gateway/api/yuri/session-index/archives?tasks=true')))).json();
    expect((await read()).data).toMatchObject([{ id: 'task', time: { settled: 90 } }, { id: 'host', time: { archived: 42 } }, { id: 'native' }]);
    index.clearSettled('task');
    expect((await read()).data.map((r: Json) => r.id)).toEqual(['host', 'native']);
    await index.stop();
  });
  it('streams directory heads once with independent activity order, settlement and empty directories', async () => {
    const db = await memoryDb();
    const index = createSessionIndex({ db, upstream: upstreamOf(() => Response.json({})), now: () => 100 });
    const root = tempDir();
    for (let i = 0; i < 100; i++) {
      const directory = path.join(root, String(i));
      for (const id of ['b', 'a']) index.upsert({ id: `${id}${i}`, directory, time: { created: 101, updated: 200 } });
    }
    index.setSettled('a1');
    index.setPinned('b1');
    db.prepare('DELETE FROM session_summary WHERE directory=?').run(path.join(root, '2'));
    const prepare = vi.spyOn(db, 'prepare');
    const { directories } = index.snapshot();
    expect(prepare.mock.calls.filter(([sql]) => /FROM session_summary\b/.test(sql))).toHaveLength(1);
    expect(directories).toHaveLength(100);
    expect(directories[1].sessions).toMatchObject([{ id: 'b1', time: { pinned: 100 } }, { id: 'a1', time: { settled: 100 } }]);
    expect(directories.find((d: Json) => d.directory === path.join(root, '2')).sessions).toEqual([]);
    await index.stop();
  });

  it('shares one catalog read per concurrent runtime and revision, then releases it', async () => {
    let origin = 'https://first.example';
    const upstream = { ...upstreamOf(() => Response.json({})), apiBaseUrl: () => origin };
    const index = createSessionIndex({ db: await memoryDb(), upstream });
    const snapshot = vi.spyOn(index, 'snapshot');
    const router = new GatewayRouter();
    registerSessionIndexRoutes(router, index, upstream);
    const read = async () => (await Effect.runPromise(router.handle(new Request('http://gateway/api/yuri/session-index')))).json();
    index.setPinned('ses_first');
    const first = Array.from({ length: 20 }, read);
    index.setPinned('ses_second');
    index.publishChange();
    const changed = read();
    origin = 'https://second.example';
    const switched = read();
    for (const body of await Promise.all(first)) expect(body.pinnedSessionIds).toEqual(['ses_first']);
    expect((await changed).pinnedSessionIds).toHaveLength(2);
    expect((await switched).pinnedSessionIds).toEqual([]);
    expect(snapshot).toHaveBeenCalledTimes(3);
    await read();
    expect(snapshot).toHaveBeenCalledTimes(4);
    await index.stop();
  });

  it('pins, settles, adopts, and keeps the previous snapshot when a sync fails', async () => {
    const directory = tempDir();
    const session = (id: string): Json => ({
      id, title: id, location: { directory }, time: { created: Date.now(), updated: Date.now() + 1_000 },
    });
    let failing = false;
    const index = createSessionIndex({
      db: await memoryDb(),
      upstream: upstreamOf((url) => {
        if (failing) return new Response('boom', { status: 500 });
        if (url.pathname === '/api/session') return Response.json({ data: [session('ses_a')], cursor: {} });
        return Response.json({ data: session('ses_old') });
      }),
    });
    const entry = () => index.snapshot().directories[0];

    index.enqueue([directory]);
    await index.whenIdle();
    expect(entry().sessions.map((item: Json) => item.id)).toEqual(['ses_a']);

    index.setPinned('ses_a');
    index.setSettled('ses_a');
    expect(index.snapshot().pinnedSessionIds).toEqual(['ses_a']);
    expect(entry().sessions[0].time.settled).toBeGreaterThan(0);
    index.setSettled('ses_a', { unpin: true });
    expect(index.snapshot().pinnedSessionIds).toEqual([]);
    index.clearSettled('ses_a');
    expect(entry().sessions[0].time.settled).toBeUndefined();

    expect(await index.adopt('ses_old')).toBe(true);
    expect(index.findBySessionId('ses_old')?.id).toBe('ses_old');

    const before = entry().sessions.map((item: Json) => item.id).sort();
    failing = true;
    index.enqueue([directory]);
    await index.whenIdle();
    expect(entry().sessions.map((item: Json) => item.id).sort()).toEqual(before);
    expect(entry().partial).toBe(true);
    expect(index.snapshot().sync.failedDirectories).toEqual([directory]);
  });

  it('keeps unmarked assistant workspace sessions out, including rows indexed earlier', async () => {
    const root = tempDir();
    const workspace = path.join(root, 'asst_a');
    fs.mkdirSync(workspace);
    const db = await memoryDb();
    const upstream = upstreamOf(() => Response.json({ data: [], cursor: {} }));
    const contact: Json = { id: 'ses_contact', title: 'Contact A', location: { directory: workspace }, time: { created: 1, updated: 2 } };
    expect(createSessionIndex({ db, upstream }).upsert(contact)).toBe(true);

    const index = createSessionIndex({ db, upstream, assistantWorkspaceRoot: root });
    expect(index.snapshot().directories).toEqual([]);
    expect(index.upsert({ ...contact, id: 'ses_contact_2' })).toBe(false);
  });

  it('moves an indexed session on session.moved, clears stale worktree metadata, and fences stale source refreshes', async () => {
    const sourceDir = tempDir();
    const targetDir = tempDir();
    const published: number[] = [];
    const created = Date.now() - 10_000;
    const staleUpdated = created + 1_000;
    const moveAt = created + 5_000;
    const staleSourceSession: Json = {
      id: 'ses_move',
      title: 'Liquid Glass',
      location: { directory: sourceDir },
      time: { created, updated: staleUpdated },
      metadata: { yuri: { worktree: { path: sourceDir, branch: 'main' } } },
    };
    const index = createSessionIndex({
      db: await memoryDb(),
      upstream: upstreamOf((url) => {
        if (url.pathname === '/api/session') {
          const dir = url.searchParams.get('directory');
          if (dir === sourceDir) return Response.json({ data: [staleSourceSession], cursor: {} });
          return Response.json({ data: [], cursor: {} });
        }
        return Response.json({ data: { ...staleSourceSession, location: { directory: targetDir }, time: { created, updated: moveAt } } });
      }),
      publishTip: (rev) => published.push(rev),
    });

    expect(index.upsert(staleSourceSession)).toBe(true);
    expect(index.findBySessionId('ses_move')?.directory).toBe(sourceDir);
    expect(index.findBySessionId('ses_move')?.metadata?.yuri?.worktree).toEqual({ path: sourceDir, branch: 'main' });

    await index.ingestEvent({
      seq: 1,
      id: 'evt_move',
      type: 'session.moved',
      timestamp: moveAt,
      instanceId: 'shared',
      directory: targetDir,
      sessionId: 'ses_move',
      properties: { sessionID: 'ses_move', location: { directory: targetDir }, projectID: 'proj_new' },
    });

    expect(published.length).toBeGreaterThan(0);
    const moved = index.findBySessionId('ses_move');
    expect(moved?.directory).toBe(targetDir);
    expect(moved?.projectID).toBe('proj_new');
    expect(moved?.metadata?.yuri?.worktree).toBeUndefined();

    // A stale refresh of the old source directory must not resurrect the moved session in sourceDir.
    index.enqueue([sourceDir]);
    await index.whenIdle();
    const afterStaleRefresh = index.snapshot().directories;
    expect(afterStaleRefresh.find((d: Json) => d.directory === sourceDir)?.sessions ?? []).toEqual([]);
    expect(afterStaleRefresh.find((d: Json) => d.directory === targetDir)?.sessions.map((s: Json) => s.id)).toEqual(['ses_move']);

    // Rebinding workspaceId on the same directory commits immediately and can later be cleared.
    expect(index.move('ses_move', targetDir, moveAt + 1_000, { workspaceId: 'ws_combo' })).toBe(true);
    expect(index.findBySessionId('ses_move')?.metadata?.yuri?.workspaceId).toBe('ws_combo');
    expect(index.move('ses_move', targetDir, moveAt + 1_000, { workspaceId: 'ws_combo' })).toBe(false);
    expect(index.move('ses_move', targetDir, moveAt + 2_000, { workspaceId: null })).toBe(true);
    expect(index.findBySessionId('ses_move')?.metadata?.yuri?.workspaceId).toBeUndefined();
  });

  it('adopts OpenCode 2 flat session.created and session.forked events and publishes index tips', async () => {
    const directory = tempDir();
    const nowMs = Date.now();
    const upstreamSessions: Record<string, Json> = {
      ses_created: {
        id: 'ses_created',
        title: 'Fresh chat',
        location: { directory },
        time: { created: nowMs, updated: nowMs },
      },
      ses_forked: {
        id: 'ses_forked',
        title: 'Source (fork #1)',
        location: { directory },
        fork: { sessionID: 'ses_source', boundary: { type: 'before', messageID: 'msg_1' } },
        time: { created: nowMs - 60_000, updated: nowMs - 60_000 },
      },
    };
    const dataDir = tempDir();
    const base = Layer.mergeAll(
      CanonicalEventBusLive,
      SessionUpstreamLive(upstreamOf((url) => {
        const match = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
        if (match && upstreamSessions[match[1]!]) return Response.json({ data: upstreamSessions[match[1]!] });
        return Response.json({ data: [], cursor: {} });
      })),
    ).pipe(Layer.provideMerge(SqliteManagerLive), Layer.provideMerge(GatewayConfigLive({ dataDir })));

    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const bus = yield* CanonicalEventBus;
      const { index } = yield* sessionDomainServices;
      const tips: number[] = [];
      if (bus.onEvent) {
        const stop = bus.onEvent((event) => {
          if (event.type === 'yuri:session-index-changed') tips.push(Number((event.properties as Json).revision));
        });
        yield* Effect.addFinalizer(() => Effect.sync(stop));
      }

      // OpenCode 2 flat session.created carries `sessionID`, not `id` or `info`.
      yield* bus.publish({
        type: 'session.created',
        instanceId: 'shared',
        directory,
        sessionId: 'ses_created',
        properties: { sessionID: 'ses_created', location: { directory }, title: 'Fresh chat', created: nowMs + 10 },
      });
      // OpenCode 2 session.forked carries `sessionID` and source `parentID` (not a subagent parent).
      yield* bus.publish({
        type: 'session.forked',
        instanceId: 'shared',
        directory,
        sessionId: 'ses_forked',
        properties: { sessionID: 'ses_forked', parentID: 'ses_source', boundary: { type: 'before', messageID: 'msg_1' }, created: nowMs + 20 },
      });

      yield* Effect.promise(() => vi.waitFor(() => {
        expect(index.findBySessionId('ses_created')?.title).toBe('Fresh chat');
        const forked = index.findBySessionId('ses_forked');
        expect(forked?.title).toBe('Source (fork #1)');
        expect(forked?.parentID).toBeNull();
        expect(forked?.activityUpdatedAt).toBeGreaterThanOrEqual(nowMs + 20);
        expect(tips.length).toBeGreaterThan(0);
      }));
    })).pipe(Effect.provide(SessionsDomainLive.pipe(Layer.provideMerge(base)))));
  });
  it('catches up offline sessions across new directories on startup even after initial backfill completed', async () => {
    const dirA = tempDir();
    const dirWorktree = tempDir();
    let clock = 1_750_000_000_000;
    const db = await memoryDb();
    const sessions: Json[] = [
      { id: 'ses_init', title: 'Initial', location: { directory: dirA }, time: { created: clock, updated: clock } },
    ];
    const upstream = upstreamOf((url) => {
      if (url.pathname === '/api/session') {
        const dir = url.searchParams.get('directory');
        const rows = dir ? sessions.filter((s) => s.location.directory === dir) : [...sessions].sort((a, b) => b.time.updated - a.time.updated);
        return Response.json({ data: rows, cursor: {} });
      }
      return new Response('not found', { status: 404 });
    });

    const first = createSessionIndex({ db, upstream, now: () => clock });
    first.enqueue([], { startup: true });
    await first.whenIdle();
    expect(first.findBySessionId('ses_init')?.id).toBe('ses_init');
    await first.stop();

    // New session appears in an unregistered worktree while Gateway is offline.
    clock += 120_000;
    sessions.push({ id: 'ses_wt_offline', title: 'Worktree Offline', location: { directory: dirWorktree }, time: { created: clock, updated: clock } });

    const restarted = createSessionIndex({ db, upstream, now: () => clock });
    restarted.enqueue([], { startup: true });
    await restarted.whenIdle();
    expect(restarted.findBySessionId('ses_wt_offline')?.title).toBe('Worktree Offline');
    await restarted.stop();
  });

  it('preserves pinned sessions across trim and paginated directory reconciliation, and adopts old sessions on inbox/message user activity', async () => {
    const directory = tempDir();
    const base = 1_750_000_000_000;
    const allSessions = Array.from({ length: 25 }, (_, i) => ({
      id: `ses_${i}`,
      title: `Session ${i}`,
      location: { directory },
      time: { created: base + i * 1_000, updated: base + i * 1_000 },
    }));
    const oldSearchSession = {
      id: 'ses_ancient',
      title: 'Very old conversation',
      location: { directory },
      time: { created: base - 10_000_000, updated: base - 10_000_000 },
    };
    const db = await memoryDb();
    const upstream = upstreamOf((url) => {
      if (url.pathname === '/api/session') {
        const sorted = [...allSessions].sort((a, b) => b.time.updated - a.time.updated);
        return Response.json({ data: sorted.slice(0, 20), cursor: { next: 'page-2' } });
      }
      if (url.pathname === '/api/session/ses_ancient') {
        return Response.json({ data: oldSearchSession });
      }
      const hit = allSessions.find((s) => url.pathname === `/api/session/${s.id}`);
      return hit ? Response.json({ data: hit }) : new Response('not found', { status: 404 });
    });

    const index = createSessionIndex({ db, upstream, now: () => base + 50_000 });
    // Seed an older session (outside the newest 20) and pin it.
    index.upsert(allSessions[0]!);
    index.setPinned('ses_0');
    // Upsert 24 newer sessions so trim() runs repeatedly; pinned ses_0 must survive.
    for (let i = 1; i < allSessions.length; i += 1) index.upsert(allSessions[i]!);
    const afterTrimIds = index.snapshot().directories[0].sessions.map((s: Json) => s.id);
    expect(afterTrimIds).toContain('ses_0');
    expect(index.snapshot().pinnedSessionIds).toContain('ses_0');

    // Full paginated directory reconcile (hasMore=true) must also retain pinned ses_0.
    index.enqueue([directory]);
    await index.whenIdle();
    const afterReconcileIds = index.snapshot().directories[0].sessions.map((s: Json) => s.id);
    expect(afterReconcileIds).toContain('ses_0');

    // Sending a prompt in an ancient session found via search emits session.inbox.enqueued.
    const promptAt = base + 100_000;
    await index.ingestEvent({
      seq: 1,
      id: 'evt_1',
      instanceId: 'shared',
      type: 'session.inbox.enqueued',
      sessionId: 'ses_ancient',
      directory,
      timestamp: promptAt,
      properties: { sessionID: 'ses_ancient', item: { type: 'user', createdAt: promptAt } },
    });
    const adopted = index.findBySessionId('ses_ancient');
    expect(adopted?.id).toBe('ses_ancient');
    expect(adopted?.activityUpdatedAt).toBeGreaterThanOrEqual(promptAt);
    expect(index.snapshot().directories[0].sessions[0].id).toBe('ses_ancient');

    // Builtin-engine message.updated shape ({ message: { type: 'user' } }) also advances activity.
    const nextMsgAt = promptAt + 5_000;
    await index.ingestEvent({
      seq: 2,
      id: 'evt_2',
      instanceId: 'shared',
      type: 'message.updated',
      sessionId: 'ses_0',
      directory,
      timestamp: nextMsgAt,
      properties: { sessionID: 'ses_0', message: { type: 'user', createdAt: nextMsgAt } },
    });
    expect(index.findBySessionId('ses_0')?.activityUpdatedAt).toBe(nextMsgAt);
    expect(index.snapshot().directories[0].sessions[0].id).toBe('ses_0');
    await index.stop();
  });

  it('hydrates missing pinned sessions during startup backfill and on-demand GET without falsifying timestamps', async () => {
    const directory = tempDir();
    const oldCreated = 1_700_000_000_000;
    const oldUpdated = 1_700_000_500_000;
    const nowAt = 1_760_000_000_000;
    const oldPinned: Json = {
      id: 'ses_old_pin',
      title: 'Old Pinned',
      location: { directory },
      time: { created: oldCreated, updated: oldUpdated },
    };
    const onDemandPinned: Json = {
      id: 'ses_ondemand_pin',
      title: 'On-Demand Pinned',
      location: { directory },
      time: { created: oldCreated - 10_000, updated: oldUpdated - 10_000 },
    };
    const onDemandUnpinned: Json = {
      id: 'ses_ondemand_old',
      title: 'Unindexed Unpinned',
      location: { directory },
      time: { created: oldCreated - 20_000, updated: oldUpdated - 20_000 },
    };
    const byId = new Map<string, Json>([
      [oldPinned.id, oldPinned],
      [onDemandPinned.id, onDemandPinned],
      [onDemandUnpinned.id, onDemandUnpinned],
    ]);
    let upstreamOutage = false;
    const upstream = upstreamOf((url) => {
      if (upstreamOutage) return new Response('down', { status: 503 });
      if (url.pathname === '/api/session') return Response.json({ data: [], cursor: {} });
      const id = decodeURIComponent(url.pathname.replace(/^\/api\/session\//, ''));
      const hit = byId.get(id);
      return hit ? Response.json({ data: hit }) : new Response('not found', { status: 404 });
    });

    const db = await memoryDb();
    const index = createSessionIndex({ db, upstream, now: () => nowAt });
    // Pin exists in session_pin without any session_summary row (e.g., after schema rebuild or >30d cutoff).
    index.setPinned(oldPinned.id);
    expect(index.findBySessionId(oldPinned.id)).toBeNull();

    // Startup backfill must hydrate missing pinned sessions and keep their original timestamps.
    index.enqueue([], { startup: true });
    await index.whenIdle();
    const hydrated = index.findBySessionId(oldPinned.id);
    expect(hydrated?.title).toBe('Old Pinned');
    expect(hydrated?.updatedAt).toBe(oldUpdated);
    expect(hydrated?.activityUpdatedAt).toBe(oldUpdated);

    // Second startup (progress.complete === true incremental catch-up) also hydrates newly missing pins.
    index.setPinned(onDemandPinned.id);
    db.prepare('DELETE FROM session_summary WHERE session_id = ?').run(onDemandPinned.id);
    const router = new GatewayRouter();
    registerSessionIndexRoutes(router, index, upstream);

    // On-demand GET /api/yuri/session-index/session/:id recovers a missing pinned session and persists it.
    const pinResp = await Effect.runPromise(
      router.handle(new Request(`http://gateway/api/yuri/session-index/session/${onDemandPinned.id}`)),
    );
    expect(pinResp.status).toBe(200);
    const pinBody = (await pinResp.json()) as Json;
    expect(pinBody.session.id).toBe(onDemandPinned.id);
    expect(index.findBySessionId(onDemandPinned.id)?.updatedAt).toBe(oldUpdated - 10_000);

    // On-demand GET for an unindexed non-pinned session falls back to upstream without polluting session_summary.
    const unpinnedResp = await Effect.runPromise(
      router.handle(new Request(`http://gateway/api/yuri/session-index/session/${onDemandUnpinned.id}`)),
    );
    expect(unpinnedResp.status).toBe(200);
    expect(((await unpinnedResp.json()) as Json).session.id).toBe(onDemandUnpinned.id);
    expect(index.findBySessionId(onDemandUnpinned.id)).toBeNull();

    // Missing upstream returns 404; upstream outage returns 502 instead of masquerading as 404.
    const missingResp = await Effect.runPromise(
      router.handle(new Request('http://gateway/api/yuri/session-index/session/ses_missing')),
    );
    expect(missingResp.status).toBe(404);
    upstreamOutage = true;
    const outageResp = await Effect.runPromise(
      router.handle(new Request('http://gateway/api/yuri/session-index/session/ses_outage')),
    );
    expect(outageResp.status).toBe(502);
    await index.stop();
  });

  it('persists nextCursor for exact 20-row pages and flips hasMore while clearing stale nextCursor on trim', async () => {
    const dirExact = tempDir();
    const dirTruncated = tempDir();
    const base = 1_750_000_000_000;
    const makeSession = (prefix: string, directory: string, idx: number): Json => ({
      id: `${prefix}_${idx}`,
      title: `Chat ${idx}`,
      location: { directory },
      time: { created: base + idx * 1_000, updated: base + idx * 1_000 },
    });
    const exactPage = Array.from({ length: 20 }, (_, i) => makeSession('ses_exact', dirExact, 20 - i));
    const truncatedPage1 = [
      ...Array.from({ length: 19 }, (_, i) => makeSession('ses_trunc', dirTruncated, 30 - i)),
      { id: 'ses_child_skip', parentID: 'ses_trunc_30', title: 'Subagent', location: { directory: dirTruncated }, time: { created: base, updated: base } },
    ];
    const truncatedPage2 = Array.from({ length: 5 }, (_, i) => makeSession('ses_trunc', dirTruncated, 10 - i));

    const index = createSessionIndex({
      db: await memoryDb(),
      upstream: upstreamOf((url) => {
        if (url.pathname !== '/api/session') return new Response('not found', { status: 404 });
        const dir = url.searchParams.get('directory');
        const cursor = url.searchParams.get('cursor');
        if (dir === dirExact) {
          return Response.json({ data: exactPage, cursor: { next: 'cur_page_2' } });
        }
        if (dir === dirTruncated) {
          if (!cursor) return Response.json({ data: truncatedPage1, cursor: { next: 'cur_trunc_2' } });
          return Response.json({ data: truncatedPage2, cursor: { next: 'cur_trunc_3' } });
        }
        return Response.json({ data: [], cursor: {} });
      }),
    });

    index.enqueue([dirExact, dirTruncated]);
    await index.whenIdle();
    const dirs = index.snapshot().directories as Json[];
    const exactEntry = dirs.find((d) => d.directory === dirExact);
    const truncEntry = dirs.find((d) => d.directory === dirTruncated);
    expect(exactEntry).toMatchObject({ hasMore: true, nextCursor: 'cur_page_2' });
    expect(exactEntry!.sessions).toHaveLength(20);
    // Page 2 yielded 24 active roots total so 4 were trimmed; nextCursor stays null to avoid skipping them.
    expect(truncEntry).toMatchObject({ hasMore: true, nextCursor: null });
    expect(truncEntry!.sessions).toHaveLength(20);

    // Upserting a 21st session triggers trim, flipping hasMore=true and clearing stale nextCursor.
    expect(index.upsert(makeSession('ses_exact', dirExact, 99))).toBe(true);
    const afterTrim = (index.snapshot().directories as Json[]).find((d) => d.directory === dirExact);
    expect(afterTrim).toMatchObject({ hasMore: true, nextCursor: null });
    expect(afterTrim!.sessions).toHaveLength(20);
    await index.stop();
  });

  it('marks hasMore=true when live upsert trims an initially complete 20-session directory', async () => {
    const dir = tempDir();
    const base = 1_750_000_000_000;
    const makeSession = (idx: number): Json => ({
      id: `ses_full_${idx}`,
      title: `Full ${idx}`,
      location: { directory: dir },
      time: { created: base + idx * 1_000, updated: base + idx * 1_000 },
    });
    const initial20 = Array.from({ length: 20 }, (_, i) => makeSession(20 - i));
    const index = createSessionIndex({
      db: await memoryDb(),
      upstream: upstreamOf((url) => {
        if (url.pathname === '/api/session') return Response.json({ data: initial20, cursor: {} });
        return new Response('not found', { status: 404 });
      }),
    });

    index.enqueue([dir]);
    await index.whenIdle();
    const before = (index.snapshot().directories as Json[]).find((d) => d.directory === dir);
    expect(before).toMatchObject({ hasMore: false, nextCursor: null });

    expect(index.upsert(makeSession(21))).toBe(true);
    const after = (index.snapshot().directories as Json[]).find((d) => d.directory === dir);
    expect(after).toMatchObject({ hasMore: true, nextCursor: null });
    expect(after!.sessions).toHaveLength(20);
    await index.stop();
  });
});

describe('session index recovery', () => {
  it('keeps partial state when the very first sync of a directory fails', async () => {
    const directory = tempDir();
    const index = createSessionIndex({ db: await memoryDb(), upstream: upstreamOf(() => new Response('boom', { status: 500 })) });
    index.enqueue([directory]);
    await index.whenIdle();
    expect(index.snapshot()).toMatchObject({ partial: true, directories: [{ directory, partial: true, hasMore: true, sessions: [] }] });
  });
});

describe('transcript cache', () => {
  const scope = { transport: 'local', generation: 1, directory: '/repo', sessionID: 'ses_a' };
  const info = (id: string, created = 1) => ({ id, role: 'user', time: { created } });

  it('rejects colliding paths and remote scopes', async () => {
    expect(resolveTranscriptCacheDbPath('/data/session-index.sqlite')).toBeNull();
    expect(resolveTranscriptCacheDbPath('/data/message-queue.sqlite')).toBeNull();
    expect(resolveTranscriptCacheDbPath('/data/cache.db')).toBeNull();
    expect(resolveTranscriptCacheDbPath('/data/search.sqlite', ['/data/search.sqlite'])).toBeNull();
    expect(resolveTranscriptCacheDbPath('/data/cache.sqlite')).toBe(path.resolve('/data/cache.sqlite'));

    const cache = createTranscriptCache(await memoryDb());
    for (const remote of [
      { ...scope, transport: 'remote:host' },
      { ...scope, directory: 'yuri-remote-location:abc' },
      { ...scope, sessionID: 'yuri-remote-session:abc' },
    ]) {
      expect(codeOf(() => cache.upsertSettled(remote, info('msg_1'), []))).toBe('remote_content_not_persistable');
    }
  });

  it('never downgrades full to slim and evicts least recently used first', async () => {
    const cache = createTranscriptCache(await memoryDb());
    const text = (value: string) => [{ type: 'text', text: value }];
    cache.upsertSettled(scope, info('msg_1'), text('full body'));
    expect(cache.upsertSettled(scope, info('msg_1'), [{ type: 'tool', slim: true }])).toMatchObject({ reason: 'slim-downgrade' });
    expect(cache.readMessage(scope, 'msg_1')?.completeness).toBe('full');

    cache.upsertSettled(scope, info('msg_2', 2), text('second'));
    cache.readMessage(scope, 'msg_1');
    const total = cache.readSession(scope).byteSize;
    cache.readMessage(scope, 'msg_1');
    expect(cache.evictToBytes(total - 1).evicted).toBe(1);
    expect(cache.readSession(scope).records.map((record) => record.messageID)).toEqual(['msg_1']);
  });
});

describe('content search', () => {
  it('indexes through FTS5 trigram and shares one flight', async () => {
    let listCalls = 0;
    const search = createContentSearch({
      db: await memoryDb(),
      upstream: upstreamOf((url) => {
        if (url.pathname === '/api/session') {
          listCalls += 1;
          return Response.json({
            data: [{ id: 'ses_a', title: 'Gateway', location: { directory: '/repo' }, time: { created: Date.now(), updated: Date.now() } }],
            cursor: {},
          });
        }
        return Response.json({ data: [{ id: 'msg_1', type: 'user', text: '重构网关 transcript pipeline', time: { created: Date.now() } }], cursor: {} });
      }),
    });
    cleanups.push(() => void search.stop());

    const first = search.sync();
    const resumed = search.sync({ resume: true });
    expect(resumed).toBe(first);
    await first;
    expect(listCalls).toBe(1);
    expect(search.status()).toMatchObject({ phase: 'ready', messages: 1, initializationRequired: false });
    expect(search.search('pipeline')).toMatchObject([{ sessionID: 'ses_a', messageID: 'msg_1' }]);
    expect(search.search('网关')).toHaveLength(1);
    expect(search.search('Gateway pipeline')).toMatchObject([{ sessionID: 'ses_a', messageID: 'msg_1' }]);
    expect(search.search('absent')).toHaveLength(0);
  });

  it('flushes buffered dirty IDs on stop, catches up offline sessions on restart, updates renamed titles, and auto-initializes on non-empty search', async () => {
    const db = await memoryDb();
    let clock = 1_750_000_000_000;
    const now = () => clock;
    const messageFetches: string[] = [];
    const sessions: Json[] = [
      { id: 'ses_old', title: 'Initial Title', location: { directory: '/repo' }, time: { created: clock - 120_000, updated: clock - 120_000 } },
    ];
    const messagesBySession: Record<string, Json[]> = {
      ses_old: [{ id: 'msg_old', type: 'user', text: 'baseline historical token', time: { created: clock - 120_000 } }],
    };
    const upstream = upstreamOf((url) => {
      if (url.pathname === '/api/session') {
        return Response.json({ data: [...sessions].sort((a, b) => b.time.updated - a.time.updated), cursor: {} });
      }
      const match = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname);
      if (match) {
        messageFetches.push(match[1]!);
        return Response.json({ data: messagesBySession[match[1]!] ?? [], cursor: {} });
      }
      const getMatch = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
      if (getMatch) {
        const found = sessions.find((s) => s.id === getMatch[1]);
        return found ? Response.json(found) : new Response('not found', { status: 404 });
      }
      return Response.json({ data: [], cursor: {} });
    });

    // 1. Auto-initializes only on non-empty GET /api/yuri/content-search?q=...
    const router = new GatewayRouter();
    const { registerTranscriptRoutes, createTurnPages } = await import('./turn-pages-and-cache.ts');
    const firstInstance = createContentSearch({ db, upstream, now });
    cleanups.push(() => void firstInstance.stop());
    registerTranscriptRoutes(router, { turnPages: createTurnPages({ upstream }), transcriptCache: null, contentSearch: firstInstance });

    const emptyPoll = await Effect.runPromise(router.handle(new Request('http://127.0.0.1/api/yuri/content-search?q=&limit=10')));
    expect(emptyPoll.status).toBe(200);
    expect(messageFetches).toHaveLength(0);

    const searchTrigger = await Effect.runPromise(router.handle(new Request('http://127.0.0.1/api/yuri/content-search?q=baseline&limit=10')));
    expect(searchTrigger.status).toBe(200);
    await vi.waitFor(() => {
      expect(firstInstance.status().initializationRequired).toBe(false);
    });
    expect(firstInstance.search('baseline')).toMatchObject([{ sessionID: 'ses_old', messageID: 'msg_old' }]);

    // 2. renameSession updates title in-place without refetching messages
    const fetchesBeforeRename = messageFetches.length;
    firstInstance.renameSession('ses_old', 'Renamed Historical Title');
    expect(firstInstance.search('Renamed baseline')).toMatchObject([{ sessionID: 'ses_old', title: 'Renamed Historical Title' }]);
    expect(messageFetches.length).toBe(fetchesBeforeRename);

    // 3. stop() durably flushes pendingDirtyIds buffered within the 2s window
    clock += 300_000;
    sessions.push({ id: 'ses_shutdown', title: 'Shutdown Session', location: { directory: '/repo' }, time: { created: clock, updated: clock } });
    messagesBySession.ses_shutdown = [{ id: 'msg_shut', type: 'user', text: 'saved right before exit', time: { created: clock } }];
    firstInstance.markDirty('ses_shutdown');
    await firstInstance.stop();
    const dirtyRows = db.prepare('SELECT id FROM search_dirty').all<{ id: string }>();
    expect(dirtyRows.map((row) => row.id)).toEqual(['ses_shutdown']);

    // 4. Restart catches up an offline session not in search_dirty without rescanning unchanged ses_old
    clock += 300_000;
    sessions.push({ id: 'ses_offline', title: 'Offline Session', location: { directory: '/repo' }, time: { created: clock, updated: clock } });
    messagesBySession.ses_offline = [{ id: 'msg_off', type: 'user', text: 'created while gateway stopped', time: { created: clock } }];
    const restarted = createContentSearch({ db, upstream, now });
    cleanups.push(() => void restarted.stop());
    const fetchesBeforeCatchUp = messageFetches.length;
    await restarted.sync({ incremental: true, catchUp: true });
    expect(restarted.search('saved right before exit')).toMatchObject([{ sessionID: 'ses_shutdown', messageID: 'msg_shut' }]);
    expect(restarted.search('created while gateway stopped')).toMatchObject([{ sessionID: 'ses_offline', messageID: 'msg_off' }]);
    // ses_old was unchanged since verifiedAt and must not have been refetched.
    expect(messageFetches.slice(fetchesBeforeCatchUp).sort()).toEqual(['ses_offline', 'ses_shutdown']);
  });
});

describe('message queue', () => {
  const setup = async () => {
    const db = await memoryDb();
    let clock = 1_000_000;
    const queue = createMessageQueueService({ db, now: () => clock });
    let sequence = 0;
    const input = (overrides: Json = {}): Json => {
      sequence += 1;
      return {
        requestID: `req_${sequence}`,
        scope: { directory: '/repo', sessionID: 'ses_a' },
        item: {
          queueItemID: `item_${sequence}`, operationID: `op_${sequence}`, messageID: `msg_${sequence}`, content: 'hello',
          attachments: [], attachmentIssues: [], createdAt: clock,
        },
        ...overrides,
      };
    };
    return { db, queue, input, advance: (ms: number) => { clock += ms; } };
  };

  it('fences authority transitions by generation', async () => {
    const { queue } = await setup();
    expect(queue.getAuthority()).toMatchObject({ authority: 'shadow', generation: 0 });
    expect(queue.setAuthority('active', 0)).toMatchObject({ authority: 'active', generation: 1 });
    expect(codeOf(() => queue.setAuthority('paused', 0))).toBe('generation_conflict');
    expect(queue.pauseAuthority({ expectedGeneration: 1 })).toMatchObject({ authority: 'paused', generation: 2 });
    expect(queue.resumeAuthority({ expectedGeneration: 2 })).toMatchObject({ authority: 'active', generation: 3 });
  });

  it('keeps a single sending slot per scope and rejects stale leases', async () => {
    const { queue, input } = await setup();
    queue.admit(input());
    queue.admit(input());
    queue.setAuthority('active', 0);

    const claim = queue.claimNext({ owner: 'worker' })!;
    expect(claim.item).toMatchObject({ queueItemID: 'item_1', status: 'sending' });
    expect(queue.claimNext({ owner: 'worker' })).toBeNull();

    const ref = { queueItemID: 'item_1', leaseToken: claim.leaseToken, fenceGeneration: claim.fenceGeneration };
    queue.pauseAuthority({ expectedGeneration: 1 });
    expect(codeOf(() => queue.renewLease(ref))).toBe('lease_lost');
    queue.resumeAuthority({ expectedGeneration: 2 });
    expect(queue.getScope(queue.snapshot().scopes[0]!.scopeID).items[0]!.status).toBe('reconciling');
  });

  it('reconciles an expired send instead of resending it', async () => {
    const { queue, input, advance } = await setup();
    queue.admit(input());
    queue.setAuthority('active', 0);
    queue.claimNext({ owner: 'worker', leaseMs: 1_000 });
    advance(2_000);
    expect(queue.recoverExpiredSending()).toEqual({ recovered: 1 });
    expect(queue.claimNext({ owner: 'worker' })).toBeNull();
    expect(queue.confirmByMessage({ directory: '/repo', sessionID: 'ses_a', messageID: 'msg_1' })).toMatchObject({ completed: true });
    expect(queue.admit(input({ item: { ...input().item, queueItemID: 'item_1', operationID: 'op_1', messageID: 'msg_1' } })))
      .toMatchObject({ completed: true, duplicate: true });
  });

  it('runs the edit reservation lifecycle', async () => {
    const { queue, input, advance } = await setup();
    const admitted = queue.admit(input());
    const versions = { queueItemID: 'item_1', expectedRevision: admitted.revision };
    const reservation = queue.reserveForEdit({ ...versions, requestID: 'reserve', rowVersion: 1, owner: 'client', ttlMs: 5_000 });
    expect(codeOf(() => queue.remove({ ...versions, requestID: 'remove', expectedRowVersion: 1 }))).toBe('reserved');

    const renew = { queueItemID: 'item_1', token: reservation.token, generation: reservation.generation, ttlMs: 5_000 };
    advance(1_000);
    expect(queue.renewEditReservation(renew).expiresAt).toBeGreaterThan(reservation.expiresAt);
    advance(6_000);
    expect(codeOf(() => queue.renewEditReservation(renew))).toBe('reservation_expired');
    expect(queue.releaseEditReservation(renew)).toMatchObject({ released: true });

    const next = queue.reserveForEdit({ ...versions, requestID: 'reserve-2', rowVersion: 1, owner: 'client', ttlMs: 5_000 });
    expect(queue.reservedRemove({ ...versions, requestID: 'reserved-remove', expectedRowVersion: 1, token: next.token, generation: next.generation }))
      .toMatchObject({ removedQueueItemID: 'item_1' });
  });

  it('deduplicates by receipt, bounds receipts, and caps items per scope', async () => {
    const { queue, input, db, advance } = await setup();
    const request = input();
    const first = queue.admit(request);
    expect(queue.admit(request)).toEqual(first);
    expect(codeOf(() => queue.admit({ ...request, item: { ...request.item, content: 'changed' } }))).toBe('idempotency_conflict');
    for (let index = 1; index < QUEUE_LIMITS.itemsPerScope; index += 1) queue.admit(input());
    expect(codeOf(() => queue.admit(input()))).toBe('scope_item_limit');

    advance(QUEUE_LIMITS.receiptRetentionMs + 1);
    queue.setWorktreeOrder({ requestID: 'order', projectDirectory: '/repo', expectedRevision: 0, orderedPaths: ['/repo/a'] });
    expect(db.prepare('SELECT COUNT(*) AS count FROM operation_receipt').get()).toMatchObject({ count: 1 });

    const boundedDb = await memoryDb();
    const bounded = createMessageQueueService({ db: boundedDb, maxReceiptsPerRuntime: 2 });
    for (let index = 0; index < 4; index += 1) {
      bounded.setWorktreeOrder({ requestID: `order_${index}`, projectDirectory: `/p${index}`, expectedRevision: 0, orderedPaths: [] });
    }
    expect(boundedDb.prepare('SELECT request_id FROM operation_receipt ORDER BY request_id').all().map((row) => row.request_id))
      .toEqual(['order_2', 'order_3']);
  });

  it('seals and activates an import exactly once', async () => {
    const { queue, input } = await setup();
    const created = queue.createImport({
      requestID: 'create', kind: 'activation', clientID: 'client', snapshotHash: 'a'.repeat(64), itemCount: 1, protocol: 4, expectedGeneration: 0,
    });
    const { scope, item } = input();
    const importID = created.importID;
    expect(codeOf(() => queue.sealImport({ requestID: 'early', importID }))).toBe('validation_error');
    queue.stageImport({ requestID: 'stage', importID, scopeOrdinal: 0, itemOrdinal: 0, payload: { scope, item: { ...item, migrationImport: true, migrationState: { status: 'sending' } } } });
    const sealed = queue.sealImport({ requestID: 'seal', importID });
    const activate = { requestID: 'activate', importID, expectedGeneration: 0, manifestHash: sealed.manifestHash, protocol: 4 };
    const committed = queue.activateImport(activate);
    expect(committed).toMatchObject({ added: 1, generation: 1, activationEpoch: 1 });
    expect(queue.activateImport(activate)).toEqual(committed);
    expect(queue.getImportDetails(importID).state).toBe('committed');
    expect(queue.getAuthority().authority).toBe('active');
    expect(queue.getScope(queue.snapshot().scopes[0]!.scopeID).items[0]!.status).toBe('reconciling');
  });

  it('fails explicitly on malformed and stale assistant targets', async () => {
    const { queue, input } = await setup();
    const assistantItem = (parts: unknown) => ({
      ...input().item, deliveryTarget: { kind: 'assistant', assistantID: 'asst' }, deliveryParts: parts,
    });
    expect(codeOf(() => queue.admit(input({ item: assistantItem([]) })))).toBe('malformed_target');
    const parts = [{ type: 'text', text: 'hi' }];
    expect(codeOf(() => queue.admit(input({ item: assistantItem(parts) })))).toBe('stale_target');

    queue.setAssistantDelivery({
      captureQueueDeliveryTarget: ({ assistantID }) => ({ kind: 'assistant', assistantID }),
      sendWithCapturedConfig: async () => { throw Object.assign(new Error('stale'), { code: 'stale_target' }); },
    });
    queue.admit(input({ item: assistantItem(parts) }));
    queue.setAuthority('active', 0);
    await queue.dispatchNext({
      owner: 'worker', createMessageID: () => 'msg_dispatch', materialize: async (item) => item.deliveryParts,
      send: async () => ({ ok: true }),
    });
    expect(queue.getScope(queue.snapshot().scopes[0]!.scopeID).items[0]).toMatchObject({ status: 'failed', lastErrorCode: 'stale_target' });
  });

  it('enforces attachment size limits', async () => {
    const { queue, input } = await setup();
    const attachment = (id: string, size: number, uploadID: string) => ({
      attachmentID: id, occurrenceRefID: ['root', id], filename: `${id}.bin`, mimeType: 'application/octet-stream', size,
      source: 'local', locator: { kind: 'upload', uploadID },
    });
    const admit = (attachments: unknown[]) => () => queue.admit(input({ item: { ...input().item, attachments } }));
    expect(codeOf(admit([attachment('big', QUEUE_LIMITS.attachmentBytes + 1, 'u')]))).toBe('attachment_store_max_bytes');

    const size = 20 * 1024 * 1024;
    const uploads = ['a', 'b', 'c'].map((id) => {
      const upload = queue.createAttachmentUpload();
      queue.markAttachmentReady({ ...upload, storageKey: crypto.createHash('sha256').update(id).digest('hex'), sizeBytes: size });
      return attachment(id, size, upload.uploadID);
    });
    expect(codeOf(admit(uploads))).toBe('attachment_total_limit');
    expect(queue.snapshot().scopes).toEqual([]);
    expect(admit(uploads.slice(0, 2))).not.toThrow();
  });

  it('refuses unmarked and newer schemas', async () => {
    const unmarked = await memoryDb();
    unmarked.exec('CREATE TABLE queue_item (id TEXT)');
    expect(codeOf(() => createMessageQueueService({ db: unmarked }))).toBe('message_queue_invalid_schema');
    const { db } = await setup();
    db.exec("UPDATE queue_meta SET value='6' WHERE key='schema_version'");
    expect(codeOf(() => createMessageQueueService({ db }))).toBe('message_queue_unsupported_schema');
  });
});

describe('message queue worker', () => {
  it('dispatches a queued item once the session is idle and confirms it from the event bus', async () => {
    const dataDir = tempDir();
    const base = Layer.mergeAll(
      CanonicalEventBusLive,
      SessionUpstreamLive(upstreamOf(() => Response.json({ data: [], cursor: {} }))),
    ).pipe(Layer.provideMerge(SqliteManagerLive), Layer.provideMerge(GatewayConfigLive({ dataDir })));
    const runtime = ManagedRuntime.make(SessionsDomainLive.pipe(Layer.provideMerge(base)));
    cleanups.push(() => void runtime.dispose());
    const { messageQueue: { queue } } = await runtime.runPromise(sessionDomainServices);
    const bus = await runtime.runPromise(Effect.gen(function* () { return yield* CanonicalEventBus; }));

    const published: string[] = [];
    runtime.runFork(bus.subscribe().pipe(Stream.runForEach((event) => Effect.sync(() => void published.push(event.type)))));

    queue.admit({
      requestID: 'req', scope: { directory: '/repo', sessionID: 'ses_a' },
      item: { queueItemID: 'item', operationID: 'op', messageID: 'msg_admitted', content: 'hello', attachments: [], attachmentIssues: [], createdAt: 1 },
    });
    queue.setAuthority('active', 0);
    const sent: Array<{ item: Json; messageID: string }> = [];
    let busy = true;
    const deps = {
      isSessionBusy: () => busy,
      deliverPrompt: async (message: { item: Json; messageID: string }) => { sent.push(message); return { ok: true }; },
    };
    expect(await queue.runDispatchCycle(deps)).toMatchObject({ dispatched: 0 });
    busy = false;
    expect(await queue.runDispatchCycle(deps)).toMatchObject({ dispatched: 1 });
    expect(sent[0]!.item).toMatchObject({ sessionID: 'ses_a', parts: [{ type: 'text', text: 'hello' }] });
    expect(queue.snapshot().scopes[0]!.itemCount).toBe(1);

    await runtime.runPromise(bus.publish({
      type: 'message.updated', sessionId: 'ses_a', directory: '/repo',
      properties: { sessionID: 'ses_a', message: { id: sent[0]!.messageID, type: 'user' } },
    }));
    await vi.waitFor(() => expect(queue.snapshot().scopes[0]!.itemCount).toBe(0));
    await queue.runDispatchCycle(deps);
    expect(sent).toHaveLength(1);
    const replayed = await runtime.runPromise(bus.replaySince(0));
    expect(replayed.map((event) => event.type)).toEqual(['message.updated']);
    expect(published).toContain('yuri:message-queue-changed');
  });

  it('confirms through reconciliation lookup', async () => {
    const queue = createMessageQueueService({ db: await memoryDb() });
    queue.admit({
      requestID: 'req', scope: { directory: '/repo', sessionID: 'ses_a' },
      item: { queueItemID: 'item', operationID: 'op', messageID: 'msg_1', content: 'hello', attachments: [], attachmentIssues: [], createdAt: 1 },
    });
    queue.setAuthority('active', 0);
    expect(await queue.runDispatchCycle({ deliverPrompt: async () => ({ ok: true }), findMessage: async () => true }))
      .toEqual({ recovered: 0, dispatched: 1, confirmed: 1 });
    expect(queue.snapshot().scopes[0]!.itemCount).toBe(0);
  });
});

describe('conversations and folders', () => {
  it('creates one session per messageID and conflicts on a different payload', async () => {
    const calls: string[] = [];
    const conversations = createConversations({
      upstream: upstreamOf((url) => {
        calls.push(url.pathname);
        return Response.json({ data: url.pathname === '/api/session' ? { id: 'ses_new' } : { id: 'inbox' } });
      }),
    });
    const body = {
      input: { type: 'prompt' }, directory: '/repo', messageID: 'msg_1',
      model: { providerID: 'p', modelID: 'm' }, parts: [{ type: 'text', text: 'hi' }],
    };
    const [first, second] = await Promise.all([conversations.run(body), conversations.run(body)]);
    expect(first.status).toBe(201);
    expect(second).toEqual(first);
    expect(calls).toEqual(['/api/session', '/api/session/ses_new/prompt']);
    expect((await conversations.run({ ...body, title: 'other' })).status).toBe(409);
  });

  it('advances the session order revision monotonically', async () => {
    const published: string[] = [];
    const folders = createSessionFolders({ dataDir: tempDir(), publish: (type) => published.push(type) });
    const write = (order: string[], onlyIfAbsent = false) => folders.writeOrder({ scopeKey: 'repo', order, activity: {}, onlyIfAbsent });
    const results = await Promise.all([write(['a']), write(['b', 'a', 'b'])]);
    expect(results.map((result) => result.revision)).toEqual([1, 2]);
    expect((await write(['c'], true)).revision).toBe(2);
    expect((await folders.readOrder()).sessionOrderByScope.repo).toEqual(['b', 'a']);
    expect(published).toHaveLength(2);
  });
});

describe('session titles', () => {
  const DEFAULT_TITLE = 'New session - 2026-01-01T00:00:00.000Z';

  const setup = async (initial: Json = {}) => {
    const session: Json = {
      id: 'ses_t', title: DEFAULT_TITLE, location: { directory: '/repo' }, time: { created: 1, updated: 1 }, ...initial,
    };
    const upstream = upstreamOf(async (url, init) => {
      if (url.pathname.endsWith('/message')) {
        return Response.json({ data: [
          { id: 'msg_2', type: 'assistant', content: [{ type: 'text', text: 'Working on it' }], time: { created: 2 } },
          { id: 'msg_1', type: 'user', text: 'Fix the relay <system-reminder>hidden</system-reminder>', time: { created: 1 } },
        ], cursor: {} });
      }
      const method = init?.method ?? 'GET';
      if (method === 'GET') return Response.json({ data: session });
      const raw = init instanceof Request ? await init.text() : String(init?.body ?? '{}');
      const patch = JSON.parse(raw || '{}') as Json;
      if (patch.title !== undefined) session.title = patch.title;
      if (patch.metadata !== undefined) session.metadata = patch.metadata;
      return new Response(null, { status: 204 });
    });
    const metadata = createSessionMetadata({ dataDir: tempDir(), upstream, db: await memoryDb() });
    const events: Array<{ type: string; properties: Json }> = [];
    const indexed: Json[] = [];
    const titles = createSessionTitles({
      upstream, metadata, publish: (type, properties) => events.push({ type, properties }),
      retryDelaysMs: [1, 1], attemptTimeoutMs: 200,
    });
    titles.setSessionIndex({ upsert: (info: Json) => indexed.push(info) > 0, publishChange: () => {} });
    cleanups.push(() => titles.stop());
    const refreshState = async () => (await metadata.get('ses_t'))?.yuri?.titleRefresh ?? {};
    const enqueue = (item: Json = { type: 'user', payload: { text: 'Fix the relay' } }) =>
      titles.observe({ type: 'session.inbox.enqueued', sessionId: 'ses_t', properties: { sessionID: 'ses_t', inboxID: 'in_1', item } });
    const create = (info: Json = {}) =>
      titles.observe({ type: 'session.created', sessionId: 'ses_t', properties: { sessionID: 'ses_t', info: { ...session, ...info } } });
    return { session, titles, events, indexed, refreshState, enqueue, create };
  };

  const deferred = () => {
    let resolve!: (value: string) => void;
    const promise = new Promise<string>((done) => { resolve = done; });
    return { promise, resolve };
  };

  it('titles a new session from its first admitted message only', async () => {
    const { session, titles, events, indexed, enqueue, create, refreshState } = await setup();
    const generator = vi.fn<TitleGenerator>(async () => '<think>x</think>"Relay fix"\nextra');
    titles.setGenerator(generator);
    create();
    enqueue({ type: 'synthetic', payload: { text: 'noise' } });
    expect(generator).not.toHaveBeenCalled();
    enqueue();
    await titles.whenIdle();
    expect(session.title).toBe('Relay fix');
    expect(generator.mock.calls[0]![0]).toMatchObject({ sessionID: 'ses_t', directory: '/repo' });
    expect(generator.mock.calls[0]![0].text).toContain('Fix the relay');
    expect(generator.mock.calls[0]![0].system).toContain('title generator');
    expect(await refreshState()).toMatchObject({ lastAutoTitle: 'Relay fix' });
    expect((await refreshState()).isGenerating).toBeUndefined();
    expect(events.map((event) => event.type)).toContain('yuri:session-metadata');
    expect(events.findLast((event) => event.type === 'session.updated')?.properties.info.title).toBe('Relay fix');
    expect(indexed.at(-1)?.title).toBe('Relay fix');

    create();
    enqueue();
    await titles.whenIdle();
    expect(generator).toHaveBeenCalledTimes(1);
  });

  it('titles from a message.updated admission', async () => {
    const { session, titles } = await setup();
    titles.setGenerator(async () => 'From message');
    titles.arm('ses_t');
    titles.observe({
      type: 'message.updated', sessionId: 'ses_t',
      properties: { sessionID: 'ses_t', message: { id: 'msg_1', type: 'user', text: 'hello' } },
    });
    await titles.whenIdle();
    expect(session.title).toBe('From message');
  });

  it('recovers an untitled session whose creation event was missed, never a titled one', async () => {
    const missed = await setup();
    missed.titles.setGenerator(async () => 'Recovered');
    missed.enqueue();
    await missed.titles.whenIdle();
    expect(missed.session.title).toBe('Recovered');

    const named = await setup({ title: 'Kept' });
    const generator = vi.fn(async () => 'Nope');
    named.titles.setGenerator(generator);
    named.enqueue();
    await named.titles.whenIdle();
    expect(generator).not.toHaveBeenCalled();
  });

  it.each([
    ['subagent', { parentID: 'ses_parent' }],
    ['assistant', { metadata: { yuri: { assistant: { assistantID: 'asst' } } } }],
    ['scheduled task', { metadata: { yuri: { scheduledTask: { taskID: 'task' } } } }],
    ['hidden script', { metadata: { yuri: { script: { runId: 'run_1', visible: false } } } }],
    ['worker', { metadata: { yuri: { worker: { parentSessionID: 'ses_parent' } } } }],
    ['system', { metadata: { yuri: { llm: { purpose: 'gateway' } } } }],
  ])('skips %s sessions', async (_name, initial) => {
    const { titles, enqueue } = await setup(initial);
    const generator = vi.fn(async () => 'Nope');
    titles.setGenerator(generator);
    titles.arm('ses_t');
    enqueue();
    await titles.whenIdle();
    await titles.requestManual('ses_t', 1);
    expect(generator).not.toHaveBeenCalled();
  });

  it('preserves script-provided titles on visible scheduled sessions during auto refresh while allowing manual refresh', async () => {
    const { session, titles, enqueue } = await setup({
      title: 'CNB Issue #13: Fix login',
      metadata: { yuri: { scheduledTask: { taskID: 'task_1', projectId: 'ws_1', runId: 'run_1', visible: true } } },
    });
    const generator = vi.fn(async () => 'Renamed');
    titles.setGenerator(generator);
    titles.observe({
      type: 'session.created',
      sessionId: 'ses_t',
      properties: { info: session },
    });
    enqueue();
    await titles.whenIdle();
    expect(generator).not.toHaveBeenCalled();
    expect(session.title).toBe('CNB Issue #13: Fix login');

    expect(await titles.requestManual('ses_t', 10)).toBe(true);
    expect(session.title).toBe('Renamed');
  });

  it('refreshes a fork once on its first send', async () => {
    const { session, titles, enqueue, refreshState } = await setup({ title: 'Parent (fork #1)', fork: { sessionID: 'ses_parent' }, metadata: { yuri: { scheduledTask: { taskID: 't' } } } });
    const generator = vi.fn(async () => 'Parent (fork #1)');
    titles.setGenerator(generator);
    enqueue();
    await titles.whenIdle();
    enqueue();
    await titles.whenIdle();
    expect(generator).toHaveBeenCalledTimes(1);
    expect(session.title).toBe('Parent (fork #1)');
    expect(await refreshState()).toMatchObject({ forkFirstSendSessionID: 'ses_t' });
  });

  it('honors the disabled setting for background titles but not manual requests', async () => {
    const { session, titles, enqueue } = await setup();
    titles.setGenerator(async () => 'Manual');
    titles.setConfigReader(async () => ({ sessionTitleRefreshEnabled: false }));
    titles.arm('ses_t');
    enqueue();
    await titles.whenIdle();
    expect(session.title).toBe(DEFAULT_TITLE);
    expect(await titles.requestManual('ses_t', 10)).toBe(true);
    expect(session.title).toBe('Manual');
    expect(await titles.requestManual('ses_t', 10)).toBe(false);
  });

  it('retries twice with a visible deadline, using the recent transcript', async () => {
    const { session, titles, refreshState } = await setup({ title: 'Old' });
    const states: Json[] = [];
    let attempt = 0;
    const generator = vi.fn<TitleGenerator>(async () => {
      states.push(await refreshState());
      attempt += 1;
      if (attempt === 1) throw new Error('boom');
      return attempt === 2 ? '  ' : 'Third';
    });
    titles.setGenerator(generator);
    expect(await titles.requestManual('ses_t', 10)).toBe(true);
    expect(generator).toHaveBeenCalledTimes(3);
    expect(states.every((state) => state.isGenerating === true && state.generationExpiresAt > Date.now())).toBe(true);
    const prompt = generator.mock.calls[0]![0].text;
    expect(prompt.indexOf('Fix the relay')).toBeLessThan(prompt.indexOf('Working on it'));
    expect(prompt).not.toContain('hidden');
    expect(prompt).toContain('Current title');
    expect(session.title).toBe('Third');
    expect((await refreshState()).lastGeneratedAt).toBeGreaterThan(0);
  });

  it('clears loading and keeps the title when every attempt times out', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { session, titles, refreshState } = await setup({ title: 'Old' });
    const generator = vi.fn(() => new Promise<string>(() => {}));
    titles.setGenerator(generator);
    expect(await titles.requestManual('ses_t', 10)).toBe(false);
    expect(generator).toHaveBeenCalledTimes(3);
    expect(session.title).toBe('Old');
    const state = await refreshState();
    expect(state.isGenerating).toBeUndefined();
    expect(state.generationExpiresAt).toBeUndefined();
    expect(state.lastError).toBeTruthy();
    warn.mockRestore();
  });

  it('never lets a superseded or renamed attempt overwrite the title', async () => {
    const { session, titles, refreshState } = await setup({ title: 'Old' });
    const slow = deferred();
    let calls = 0;
    titles.setGenerator(() => ((calls += 1) === 1 ? slow.promise : Promise.resolve('Newer')));
    const first = titles.requestManual('ses_t', 10);
    await vi.waitFor(() => expect(calls).toBe(1));
    expect(await titles.requestManual('ses_t', 20)).toBe(true);
    slow.resolve('Stale');
    expect(await first).toBe(false);
    expect(session.title).toBe('Newer');

    const late = deferred();
    const generator = vi.fn(() => late.promise);
    titles.setGenerator(generator);
    const third = titles.requestManual('ses_t', 30);
    await vi.waitFor(() => expect(generator).toHaveBeenCalled());
    session.title = 'Renamed by user';
    late.resolve('Late');
    expect(await third).toBe(false);
    expect(session.title).toBe('Renamed by user');
    expect((await refreshState()).isGenerating).toBeUndefined();
  });

  it('is wired to the bus and to the metadata route', async () => {
    const dataDir = tempDir();
    const session: Json = { id: 'ses_t', title: 'Old', location: { directory: '/repo' }, time: { created: 1, updated: 1 } };
    const base = Layer.mergeAll(
      CanonicalEventBusLive,
      SessionUpstreamLive(upstreamOf(async (url, init) => {
        if (url.pathname.endsWith('/message')) return Response.json({ data: [{ id: 'msg_1', type: 'user', text: 'hello', time: { created: 1 } }], cursor: {} });
        if ((init?.method ?? 'GET') === 'GET') return Response.json({ data: url.pathname === '/api/session' ? [] : session, cursor: {} });
        const patch = JSON.parse((init instanceof Request ? await init.text() : String(init?.body ?? '')) || '{}') as Json;
        if (patch.title !== undefined) session.title = patch.title;
        return new Response(null, { status: 204 });
      })),
    ).pipe(Layer.provideMerge(SqliteManagerLive), Layer.provideMerge(GatewayConfigLive({ dataDir })));
    const runtime = ManagedRuntime.make(SessionsDomainLive.pipe(Layer.provideMerge(base)));
    cleanups.push(() => void runtime.dispose());
    const services = await runtime.runPromise(sessionDomainServices);
    const bus = await runtime.runPromise(Effect.gen(function* () { return yield* CanonicalEventBus; }));
    const router = new GatewayRouter();
    registerSessionRoutes(router, services);
    let generated = 0;
    services.metadata.titles.setGenerator(async () => `Title ${(generated += 1)}`);

    const response = await runtime.runPromise(router.handle(new Request('http://gateway/api/yuri/sessions/ses_t/metadata', {
      method: 'PUT', body: JSON.stringify({ patch: { yuri: { titleRefresh: { requestedAt: 5 } } } }),
    })));
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(session.title).toBe('Title 1'));

    await runtime.runPromise(bus.publish({
      type: 'session.created', sessionId: 'ses_u', properties: { sessionID: 'ses_u', info: { id: 'ses_u', title: '' } },
    }));
    session.title = '';
    await runtime.runPromise(bus.publish({
      type: 'session.inbox.enqueued', sessionId: 'ses_u',
      properties: { sessionID: 'ses_u', inboxID: 'in', item: { type: 'user', payload: { text: 'hello' } } },
    }));
    await vi.waitFor(() => expect(session.title).toBe('Title 2'));
  });
});

describe('sessions domain composition', () => {
  it('builds the layer and serves routes', async () => {
    const dataDir = tempDir();
    const base = Layer.mergeAll(
      CanonicalEventBusLive,
      SessionUpstreamLive(upstreamOf(() => Response.json({ data: [], cursor: {} }))),
    ).pipe(Layer.provideMerge(SqliteManagerLive), Layer.provideMerge(GatewayConfigLive({ dataDir })));

    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const router = new GatewayRouter();
      registerSessionRoutes(router, yield* sessionDomainServices);
      const call = (url: string, init?: RequestInit) => router.handle(new Request(`http://gateway${url}`, init));

      const status = yield* call('/api/yuri/message-queue/status');
      expect(yield* Effect.promise(() => status.json())).toMatchObject({ authority: 'shadow', generation: 0 });
      expect((yield* call('/api/yuri/message-queue/authority/pause', { method: 'POST', body: '{"expectedGeneration":0}' })).status).toBe(409);
      const readIndex = (query = '') => Effect.gen(function* () {
        const response = yield* call(`/api/yuri/session-index${query}`);
        expect(response.status).toBe(200);
        return (yield* Effect.promise(() => response.json())) as Json;
      });
      const full = yield* readIndex();
      expect(full).toMatchObject({ available: true, directories: expect.any(Array) });
      expect(full.contentTag).toMatch(/^[0-9a-f]{32}$/);
      expect(yield* readIndex(`?contentTag=${full.contentTag}`)).toEqual({ available: true, unchanged: true, contentTag: full.contentTag });
      expect(yield* readIndex('?contentTag=0')).toEqual(full);
      expect((yield* call('/api/session-folders/order')).status).toBe(200);

      const upload = yield* call('/api/yuri/message-queue/attachments/uploads', { method: 'POST', body: '{}' });
      const { uploadID, uploadToken } = (yield* Effect.promise(() => upload.json())) as Json;
      const stored = yield* call(`/api/yuri/message-queue/attachments/uploads/${uploadID}`, {
        method: 'PUT', body: 'bytes', headers: { 'x-message-queue-upload-token': uploadToken, 'x-message-queue-content-length': '5' },
      });
      expect(yield* Effect.promise(() => stored.json())).toMatchObject({ state: 'ready', sizeBytes: 5 });
    })).pipe(Effect.provide(SessionsDomainLive.pipe(Layer.provideMerge(base)))));
  });

  it('deduplicates concurrent metadata loads and batches session projection', async () => {
    const dataDir = tempDir();
    fs.writeFileSync(
      path.join(dataDir, 'sessions-metadata.json'),
      JSON.stringify({
        ses_a: { yuri: { archive: { archivedAt: 1234 } } },
        ses_b: { yuri: { note: 'kept' } },
      }),
    );
    const readSpy = vi.spyOn(fs.promises, 'readFile');
    try {
      const metadata = createSessionMetadata({ dataDir, upstream: upstreamOf(() => Response.json({})), db: await memoryDb() });
      const sessions = Array.from({ length: 40 }, (_, i) => ({
        id: i === 0 ? 'ses_a' : i === 1 ? 'ses_b' : `ses_${i}`,
        time: { created: 1, updated: 1 },
      }));
      const projectedParallel = await Promise.all(sessions.map((s) => metadata.project(s)));
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(projectedParallel[0]!.time.archived).toBe(1234);
      expect(projectedParallel[1]!.metadata?.yuri?.note).toBe('kept');

      const projectedBatch = await metadata.projectMany(sessions);
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(projectedBatch).toEqual(projectedParallel);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('validates metadata boundaries, rolls back a truncated suffix and preserves batch order', async () => {
    const dataDir = tempDir(), file = path.join(dataDir, 'sessions-metadata.json');
    const catalog = {
      ses_a: { note: 'a'.repeat(140_000) },
      ses_b: { nested: { large: { note: '甲'.repeat(50_000) }, ses_nested: { value: true } } },
      ses_c: { note: 'quotes " and newline\n' },
    };
    const store = createSessionMetadata({ dataDir, db: await memoryDb(), upstream: upstreamOf(() => Response.json({})) });
    const raw = JSON.stringify(catalog);
    fs.writeFileSync(file, raw.slice(0, -1));
    await expect(store.get('ses_a')).rejects.toThrow('could not be read');
    fs.writeFileSync(file, raw);
    const ids = ['ses_c', 'ses_a', 'ses_unknown', 'ses_b', 'ses_c'];
    const result = await store.projectMany(ids.map(id => ({ id })));
    expect(result.map(row => row.id)).toEqual(ids);
    expect(result.map(row => row.metadata)).toEqual([catalog.ses_c, catalog.ses_a, undefined, catalog.ses_b, catalog.ses_c]);
    expect(await store.get('ses_nested')).toBeUndefined();
  });

  it('keeps metadata readable across rejected writes, restart, unarchive and removal', async () => {
    const dataDir = tempDir(), file = path.join(dataDir, 'sessions-metadata.json');
    const peer = { yuri: { note: '引号"\\\n', nested: [true, null, { x: 2 }] } };
    const original = { yuri: { archive: { archivedAt: 123 }, note: 'before' } };
    const upstream = upstreamOf((url, init) => init?.method === 'PATCH' ? new Response(null, { status: 204 }) : Response.json({ data: { id: 'ses_a' } }));
    const store = createSessionMetadata({ dataDir, db: await memoryDb(), upstream });
    fs.writeFileSync(file, '{bad');
    await expect(store.get('ses_a')).rejects.toThrow('could not be read');
    expect(fs.readFileSync(file, 'utf8')).toBe('{bad');
    fs.writeFileSync(file, JSON.stringify({ ses_a: original, ses_b: peer }));
    expect(await store.get('ses_a')).toEqual(original);
    const fail = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('disk full'));
    try {
      await expect(store.set('ses_a', { yuri: { note: 'lost' } })).rejects.toThrow('disk full');
      expect(await store.get('ses_a')).toEqual(original);
    } finally { fail.mockRestore(); }
    await store.set('ses_a', { yuri: { archive: null, note: 'after' } });
    expect((await store.project({ id: 'ses_a' })).time.archived).toBe(123);
    await store.set('ses_a', { yuri: { archive: { archivedAt: 0 } } }, { allowArchive: true });
    const reopened = createSessionMetadata({ dataDir, db: await memoryDb(), upstream });
    expect((await reopened.project({ id: 'ses_a', time: { archived: 123 } })).time.archived).toBeUndefined();
    expect((await reopened.get('ses_a'))?.yuri.note).toBe('after');
    await reopened.forget('ses_a');
    expect(await reopened.get('ses_a')).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ ses_b: peer });
  });

  it('coalesces high-frequency session-index tips when publishTipCoalesceMs is set', async () => {
    const db = await openSqliteDb(':memory:');
    cleanups.push(() => db.close());
    const tips: number[] = [];
    const index = createSessionIndex({
      db,
      upstream: upstreamOf(() => Response.json({ data: [], cursor: {} })),
      publishTipCoalesceMs: 30,
      publishTip: (rev) => tips.push(rev),
    });
    cleanups.push(() => void index.stop());
    const nowMs = Date.now();
    for (let i = 0; i < 8; i += 1) {
      await index.ingestEvent({
        id: String(i + 1),
        seq: i + 1,
        instanceId: 'local',
        type: 'session.created',
        timestamp: nowMs + i,
        sessionId: `ses_burst_${i}`,
        properties: {
          info: {
            id: `ses_burst_${i}`,
            title: `Burst ${i}`,
            location: { directory: '/tmp/burst-repo' },
            time: { created: nowMs + i, updated: nowMs + i },
          },
        },
      });
    }
    expect(tips.length).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(tips).toEqual([8]);
  });

  it('caches checkout projections beyond 512 directories without evicting active working sets', async () => {
    const { createCheckoutProjector } = await import('./session-index.ts');
    let nowMs = 10_000;
    const project = createCheckoutProjector(() => true, () => nowMs);
    const root = tempDir();
    const directories = Array.from({ length: 660 }, (_, i) => ({
      directory: path.join(root, `missing-${i}`),
      sessions: [{ id: `ses_${i}` }],
    }));

    const statSpy = vi.spyOn(fs.promises, 'stat');
    try {
      await project({ directories });
      const firstPassStats = statSpy.mock.calls.length;
      expect(firstPassStats).toBeGreaterThanOrEqual(660);
      expect(statSpy.mock.calls.filter(([file]) => file === path.join(root, '.git'))).toHaveLength(1);

      statSpy.mockClear();
      nowMs += 1_000;
      await project({ directories });
      // All 660 directories remain cached within the 15s TTL; zero redundant fs.stat scans.
      expect(statSpy).toHaveBeenCalledTimes(0);
    } finally {
      statSpy.mockRestore();
    }
  });
});

describe('relay session message page slimming', () => {
  it('automatically slims settled bulky tools, reasoning, and diffs on Relay requests while keeping direct and single-message reads full', async () => {
    const zlib = await import('node:zlib');
    const dataDir = tempDir();
    const bigFileBody = Array.from({ length: 400 }, (_, i) => `const line_${i} = "payload_${(i * 7919) % 100000}_src_segment";`).join('\n');
    const bigReasoning = Array.from({ length: 120 }, (_, i) => `Reasoning step ${i}: analyzing relay transport framing and batching.`).join('\n');
    const bigPatch = `*** Begin Patch\n*** Update File: src/app.ts\n${'+'.repeat(4000)}\n*** End Patch`;
    const bigTodoList = Array.from({ length: 40 }, (_, i) => ({ id: `t_${i}`, content: `Task item ${i} with details`, status: 'completed' }));

    const settledAssistant: Json = {
      id: 'msg_settled',
      type: 'assistant',
      finish: 'stop',
      time: { created: 10, completed: 20 },
      summary: {
        diffs: [{ file: 'src/app.ts', status: 'modified', additions: 12, deletions: 3, before: 'a'.repeat(5000), after: 'b'.repeat(5000), patch: bigPatch }],
      },
      content: [
        { type: 'reasoning', text: bigReasoning, time: { start: 10, end: 11 } },
        {
          type: 'tool',
          id: 'call_read',
          name: 'read',
          state: {
            status: 'completed',
            input: { filePath: 'src/app.ts', offset: 1, limit: 400, extraBlob: 'x'.repeat(2000) },
            output: bigFileBody,
            metadata: {
              preview: 'y'.repeat(4000),
              files: [{ filePath: 'src/app.ts', additions: 12, deletions: 3, diff: bigPatch }],
            },
          },
        },
        {
          type: 'tool',
          id: 'call_todo',
          name: 'todowrite',
          state: {
            status: 'completed',
            input: { todos: bigTodoList },
            output: JSON.stringify(bigTodoList),
          },
        },
        {
          type: 'tool',
          id: 'call_small',
          name: 'bash',
          state: { status: 'completed', input: { command: 'echo ok' }, output: 'ok\n' },
        },
        { type: 'text', text: 'Done inspecting src/app.ts.' },
      ],
    };

    const runningAssistant: Json = {
      id: 'msg_running',
      type: 'assistant',
      time: { created: 30 },
      content: [
        { type: 'reasoning', text: 'Still thinking live...' },
        {
          type: 'tool',
          id: 'call_live',
          name: 'read',
          state: { status: 'running', input: { filePath: 'src/live.ts' }, output: bigFileBody },
        },
      ],
    };

    const pagePayload = {
      data: [runningAssistant, settledAssistant, { id: 'msg_user', type: 'user', text: 'Inspect src/app.ts', time: { created: 1 } }],
      cursor: { next: 'cur_prev' },
    };

    const base = Layer.mergeAll(
      CanonicalEventBusLive,
      SessionUpstreamLive(upstreamOf((url) => {
        if (url.pathname === '/api/session/ses_relay/message') return Response.json(pagePayload);
        if (url.pathname === '/api/session/ses_relay/message/msg_settled') return Response.json({ data: settledAssistant });
        return new Response('not found', { status: 404 });
      })),
    ).pipe(Layer.provideMerge(SqliteManagerLive), Layer.provideMerge(GatewayConfigLive({ dataDir })));

    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const router = new GatewayRouter();
      registerSessionRoutes(router, yield* sessionDomainServices);
      const call = (url: string, headers?: Record<string, string>) =>
        router.handle(new Request(`http://gateway${url}`, headers ? { headers } : undefined));

      // 1. Relay request automatically slims settled heavy parts without altering URL query contract.
      const relayRes = yield* call('/api/session/ses_relay/message?limit=20&order=desc', { 'x-yuri-relay-connection': 'conn_1' });
      expect(relayRes.status).toBe(200);
      const relayBody = (yield* Effect.promise(() => relayRes.json())) as Json;
      expect(relayBody.cursor).toEqual({ next: 'cur_prev' });

      const slimSettled = relayBody.data.find((m: Json) => m.id === 'msg_settled');
      expect(slimSettled.summary.diffs).toEqual([{ file: 'src/app.ts', status: 'modified', additions: 12, deletions: 3 }]);
      expect(slimSettled.content[0]).toMatchObject({ type: 'reasoning', slim: true });
      expect(slimSettled.content[0].text).toBeUndefined();
      expect(slimSettled.content[1]).toMatchObject({
        type: 'tool',
        id: 'call_read',
        slim: true,
        state: {
          status: 'completed',
          input: { filePath: 'src/app.ts', offset: 1, limit: 400 },
          metadata: { files: [{ filePath: 'src/app.ts', additions: 12, deletions: 3 }] },
        },
      });
      expect(slimSettled.content[1].state.output).toBeUndefined();
      expect(slimSettled.content[1].state.input.extraBlob).toBeUndefined();
      expect(slimSettled.content[1].state.metadata.preview).toBeUndefined();
      expect(slimSettled.content[2]).toMatchObject({
        type: 'tool',
        id: 'call_todo',
        slim: true,
        state: { status: 'completed', input: { todos: bigTodoList } },
      });
      expect(slimSettled.content[2].state.output).toBeUndefined();
      // Small tool (<= 2KB) stays untouched and un-slimmed.
      expect(slimSettled.content[3]).toEqual(settledAssistant.content[3]);
      expect(slimSettled.content[4]).toEqual({ type: 'text', text: 'Done inspecting src/app.ts.' });

      // Running/unsettled assistant message is never slimmed.
      const relayRunning = relayBody.data.find((m: Json) => m.id === 'msg_running');
      expect(relayRunning).toEqual(runningAssistant);

      // 2. Direct non-relay request passes through untouched.
      const directRes = yield* call('/api/session/ses_relay/message?limit=20&order=desc');
      const directBody = (yield* Effect.promise(() => directRes.json())) as Json;
      expect(directBody).toEqual(pagePayload);

      // 3. Explicit ?slim=0 disables Relay slimming; ?slim=1 or X-Yuri-Message-Projection enables it on direct/SSH requests.
      const relayBypassRes = yield* call('/api/session/ses_relay/message?limit=20&order=desc&slim=0', { 'x-yuri-relay-connection': 'conn_1' });
      const relayBypass = (yield* Effect.promise(() => relayBypassRes.json())) as Json;
      expect(relayBypass).toEqual(pagePayload);
      const directOptInRes = yield* call('/api/session/ses_relay/message?limit=20&order=desc&slim=1');
      const directOptIn = (yield* Effect.promise(() => directOptInRes.json())) as Json;
      expect(directOptIn).toEqual(relayBody);
      const headerOptInRes = yield* call('/api/session/ses_relay/message?limit=20&order=desc', { 'X-Yuri-Message-Projection': 'compact-tool-output-v1' });
      const headerOptIn = (yield* Effect.promise(() => headerOptInRes.json())) as Json;
      expect(headerOptIn).toEqual(relayBody);

      // 4. includeReasoning=false drops reasoning parts, including the running turn, on direct and Relay pages.
      const noReasoning = (body: Json) => body.data.flatMap((m: Json) => m.content ?? []).filter((p: Json) => p.type === 'reasoning');
      const hiddenDirectRes = yield* call('/api/session/ses_relay/message?limit=20&order=desc&includeReasoning=false');
      const hiddenDirect = (yield* Effect.promise(() => hiddenDirectRes.json())) as Json;
      expect(noReasoning(hiddenDirect)).toEqual([]);
      expect(hiddenDirect.data.find((m: Json) => m.id === 'msg_running').content).toEqual([runningAssistant.content[1]]);
      const hiddenRelayRes = yield* call('/api/session/ses_relay/message?limit=20&order=desc&includeReasoning=false', { 'x-yuri-relay-connection': 'conn_1' });
      const hiddenRelay = (yield* Effect.promise(() => hiddenRelayRes.json())) as Json;
      expect(noReasoning(hiddenRelay)).toEqual([]);
      expect(hiddenRelay.data.find((m: Json) => m.id === 'msg_settled').content).toEqual(slimSettled.content.slice(1));
      const headerBypassRes = yield* call('/api/session/ses_relay/message?limit=20&order=desc&slim=0', { 'X-Yuri-Message-Projection': 'compact-tool-output-v1' });
      const headerBypass = (yield* Effect.promise(() => headerBypassRes.json())) as Json;
      expect(headerBypass).toEqual(pagePayload);

      // 4. Exact single-message read returns full un-slimmed content for on-demand materialization.
      const exactRes = yield* call('/api/session/ses_relay/message/msg_settled', { 'x-yuri-relay-connection': 'conn_1' });
      const exactBody = (yield* Effect.promise(() => exactRes.json())) as Json;
      expect(exactBody.parts[1].state.output).toBe(bigFileBody);
      expect(exactBody.parts[0].text).toBe(bigReasoning);

      // 5. Realistic tool-heavy 20-message page payload reduction benchmark.
      const rawFullBytes = Buffer.byteLength(JSON.stringify(pagePayload));
      const rawSlimBytes = Buffer.byteLength(JSON.stringify(relayBody));
      const gzipFullBytes = zlib.gzipSync(JSON.stringify(pagePayload)).byteLength;
      const gzipSlimBytes = zlib.gzipSync(JSON.stringify(relayBody)).byteLength;
      expect(rawSlimBytes).toBeLessThan(rawFullBytes * 0.55);
      expect(gzipSlimBytes).toBeLessThan(gzipFullBytes * 0.75);
    })).pipe(Effect.provide(SessionsDomainLive.pipe(Layer.provideMerge(base)))));
  });

  it('reduces a 20-message settled tool-heavy page by >90% raw and >80% gzipped on Relay', async () => {
    const zlib = await import('node:zlib');
    const { slimRelayMessagePage } = await import('./message-projection.ts');
    const realisticMessages = Array.from({ length: 20 }, (_, i) => i === 0
      ? { id: 'msg_u0', type: 'user', text: 'Refactor the relay transport and inspect all callers.', time: { created: 1 } }
      : {
          id: `msg_a${i}`,
          type: 'assistant',
          finish: 'tool-calls',
          time: { created: i * 10, completed: i * 10 + 5 },
          content: [
            {
              type: 'reasoning',
              text: Array.from({ length: 40 }, (_, k) => `Step ${i}.${k}: trace tunnel frame ${k * 37} and buffer watermark ${i * 19}.`).join('\n'),
            },
            {
              type: 'tool',
              id: `call_${i}_1`,
              name: i % 2 === 0 ? 'read' : 'grep',
              state: {
                status: 'completed',
                input: { filePath: `packages/nsh/src/file_${i}.ts`, pattern: `symbol_${i}` },
                output: Array.from({ length: 300 }, (_, line) => `${line + 1}: export function fn_${i}_${line}(v: number) { return v ^ ${(i * 97 + line * 31) % 65535}; }`).join('\n'),
              },
            },
            { type: 'text', text: `Checked file_${i}.ts.` },
          ],
        });
    const full = { data: realisticMessages, cursor: { next: 'c1' } };
    const slim = slimRelayMessagePage(full);
    const fullJson = JSON.stringify(full);
    const slimJson = JSON.stringify(slim);
    const fullGzip = zlib.gzipSync(fullJson).byteLength;
    const slimGzip = zlib.gzipSync(slimJson).byteLength;
    expect(Buffer.byteLength(slimJson)).toBeLessThan(Buffer.byteLength(fullJson) * 0.1);
    expect(slimGzip).toBeLessThan(fullGzip * 0.2);
  });

  it('slims oversized snapshot.files, flat user inline base64 files, and tool base64 attachments', async () => {
    const { RELAY_SLIM_SNAPSHOT_FILES_LIMIT, slimRelayMessagePage } = await import('./message-projection.ts');
    const hugeFiles = Array.from({ length: 24853 }, (_, i) => `src/dir_${Math.floor(i / 500)}/file_${i}.ts`);
    const hugeBase64 = 'A'.repeat(240_000);
    const screenshotDataUrl = `data:image/jpeg;base64,${'B'.repeat(180_000)}`;
    const page = {
      data: [
        {
          id: 'msg_a_huge',
          type: 'assistant',
          finish: 'stop',
          time: { created: 20, completed: 30 },
          snapshot: { start: 'sha_start', end: 'sha_end', files: hugeFiles },
          content: [
            {
              type: 'tool',
              id: 'call_shot',
              name: 'browser_screenshot',
              state: {
                status: 'completed',
                input: { url: 'https://example.invalid' },
                output: 'captured',
                attachments: [{ type: 'file', mime: 'image/jpeg', filename: 'shot.jpg', url: screenshotDataUrl }],
              },
            },
            { type: 'text', text: 'Done.' },
          ],
        },
        {
          id: 'msg_u_huge',
          type: 'user',
          text: 'Check this PDF',
          time: { created: 10 },
          files: [
            { name: 'report.pdf', mime: 'application/pdf', data: hugeBase64 },
            { name: 'tiny.txt', mime: 'text/plain', data: 'aGVsbG8=' },
          ],
        },
      ],
    };

    const slim = slimRelayMessagePage(page) as Json;
    const slimAssistant = slim.data[0];
    expect(slimAssistant.snapshot.start).toBe('sha_start');
    expect(slimAssistant.snapshot.end).toBe('sha_end');
    expect(slimAssistant.snapshot.files).toHaveLength(RELAY_SLIM_SNAPSHOT_FILES_LIMIT);
    expect(slimAssistant.snapshot.fileCount).toBe(24853);
    expect(slimAssistant.snapshot.filesTruncated).toBe(true);
    expect(slimAssistant.content[0].slim).toBe(true);
    expect(slimAssistant.content[0].state.attachments).toEqual([
      expect.objectContaining({ type: 'file', mime: 'image/jpeg', filename: 'shot.jpg', slim: true }),
    ]);
    expect(slimAssistant.content[0].state.attachments[0].url).toBeUndefined();

    const slimUser = slim.data[1];
    expect(slimUser.files[0]).toMatchObject({ name: 'report.pdf', mime: 'application/pdf', slim: true });
    expect(slimUser.files[0].data).toBeUndefined();
    expect(slimUser.files[0].byteSize).toBeGreaterThan(100_000);
    // Small inline attachment remains untouched.
    expect(slimUser.files[1]).toEqual({ name: 'tiny.txt', mime: 'text/plain', data: 'aGVsbG8=' });
  });
});
