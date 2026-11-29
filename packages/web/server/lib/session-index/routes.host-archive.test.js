import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSessionMetadataStore } from '../session-metadata/session-metadata-store.js';
import { createSessionArchiveService } from '../session-metadata/session-archive.js';
import { createGlobalMessageStreamHub } from '../event-stream/global-hub.js';
import { createSessionIndexService } from './service.js';
import { registerSessionIndexRoutes } from './routes.js';
import { applySessionIndexEvent } from './event-ingest.js';

const tempDirs = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

const makeDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-index-host-'));
  tempDirs.push(dir);
  return dir;
};

const registry = () => {
  const routes = new Map();
  return {
    app: {
      get: (pathValue, handler) => routes.set(`GET ${pathValue}`, handler),
      put: (pathValue, handler) => routes.set(`PUT ${pathValue}`, handler),
      post: (pathValue, handler) => routes.set(`POST ${pathValue}`, handler),
      delete: (pathValue, handler) => routes.set(`DELETE ${pathValue}`, handler),
    },
    route: (method, pathValue) => routes.get(`${method} ${pathValue}`),
  };
};

const response = () => ({
  statusCode: 200,
  body: undefined,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
  end() { return this; },
});

describe('session-index routes + Host archive (production path)', () => {
  it('recovers out-of-window user activity into the bounded snapshot, with or without a true archive', async () => {
    const dataDir = makeDir();
    const dbPath = path.join(dataDir, 'index.sqlite');
    let now = 100;
    const openIndex = () => createSessionIndexService({ dbPath, now: () => now });
    let index = openIndex();
    const sessions = new Map();
    const recordReader = vi.fn(async (id) => sessions.get(id));
    const recordWriter = vi.fn(async (id, metadata) => {
      sessions.set(id, { ...sessions.get(id), metadata });
    });
    const store = createSessionMetadataStore({ dataDir, recordReader, recordWriter });
    const broadcast = vi.fn();
    const onIndexChanged = vi.fn();
    const fetchUpstreamSession = vi.fn(({ sessionID }) => recordReader(sessionID));
    const archive = createSessionArchiveService({
      sessionMetadataStore: store, sessionIndexService: index, fetchUpstreamSession,
      broadcastSessionEvent: broadcast, onIndexChanged,
    });
    const msg = { type: 'message.updated', properties: { info: { role: 'user', id: 'msg-new',
      sessionID: 'old-active', time: { created: 105 } } } };
    const inbox = { type: 'session.inbox.enqueued', created: 130, location: { directory: '/repo' }, data: {
      sessionID: 'old-archived', inboxID: 'inbox-new', item: { type: 'user' },
    } };
    const frames = [{ directory: '/repo', payload: msg }, { directory: '/repo', payload: msg }, inbox];
    const hub = createGlobalMessageStreamHub({
      buildOpenCodeUrl: (resource) => `http://fixture.test${resource}`,
      getOpenCodeAuthHeaders: () => ({}),
      getRuntimeIdentity: () => ({ runtimeKey: index.getRuntimeKey() }),
      fetchImpl: async () => new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')),
    });
    const unsubscribe = hub.subscribeEvent((event) => {
      const changed = applySessionIndexEvent(index, event, 900, {
        onUserActivity: (activity) => archive.observeUserActivity({
          ...activity, isCurrent: () => event.runtimeIdentity?.runtimeKey === index.getRuntimeKey(),
        }),
      });
      if (changed) onIndexChanged();
    });
    try {
      await store.load();
      const session = (id, updated) => ({ id, title: id, directory: '/repo', time: { created: 1, updated } });
      index.replaceDirectory({ directory: '/repo',
        sessions: Array.from({ length: 20 }, (_, n) => session(`new-${n}`, 20 + n)) });
      sessions.set('old-active', session('old-active', 2));
      sessions.set('old-archived', { ...session('old-archived', 3), time: { created: 1, updated: 3, archived: 110 } });
      index.setSettled('old-active');
      now = 150;
      index.setSettled('old-archived'); // A task action newer than the message must survive the archive restore.
      expect(index.findBySessionId('old-active')).toBeNull();
      expect(index.findBySessionId('old-archived')).toBeNull();

      hub.start();
      await vi.waitFor(() => expect(onIndexChanged).toHaveBeenCalledTimes(2));
      unsubscribe();
      hub.stop();
      expect(fetchUpstreamSession).toHaveBeenCalledTimes(2);
      expect(recordWriter).toHaveBeenCalledExactlyOnceWith('old-archived',
        { yuri: { archive: { archivedAt: 0 } } }, '/repo');
      expect(broadcast).toHaveBeenCalledTimes(1);
      const [event] = broadcast.mock.calls[0];
      expect(event).toMatchObject({ type: 'session.updated', properties: { info: {
        id: 'old-archived', time: { created: 1, updated: 3 }, metadata: { yuri: { archive: { archivedAt: 0 } } },
      } } });
      expect(event.properties.info.time).not.toHaveProperty('archived');

      index.close();
      index = openIndex();
      const reopened = createSessionMetadataStore({ dataDir, recordReader, recordWriter });
      expect((await reopened.getAll())['old-archived'].yuri.archive.archivedAt).toBe(0);
      const { app, route } = registry();
      registerSessionIndexRoutes(app, { sessionIndexService: index, getCommittedHostMetadata: () => reopened.getAll() });
      const res = response();
      await route('GET', '/api/yuri/session-index')({}, res);
      const rows = res.body.directories[0].sessions;
      expect(rows).toHaveLength(20);
      expect(rows.slice(0, 2).map((row) => row.id)).toEqual(['old-archived', 'old-active']);
      expect(rows[0].time).toEqual({ created: 1, updated: 3, settled: 150 });
      expect(rows[1].time).toEqual({ created: 1, updated: 2 });
    } finally {
      unsubscribe();
      hub.stop();
      archive.stop();
      index.close();
    }
  });

  it('keeps true archives and out-of-window settles on stale evidence, rejected reads and failed writes', async () => {
    const dataDir = makeDir();
    const index = createSessionIndexService({ dbPath: path.join(dataDir, 'index.sqlite'), now: () => 125 });
    const session = { id: 'old', directory: '/repo', time: { created: 1, updated: 2, archived: 100 } };
    let upstream = session;
    const recordReader = vi.fn(async () => upstream);
    const recordWriter = vi.fn(async () => { throw new Error('fixture write failure'); });
    const store = createSessionMetadataStore({ dataDir, recordReader, recordWriter });
    const fetchUpstreamSession = vi.fn(async () => session);
    const broadcast = vi.fn();
    const onIndexChanged = vi.fn();
    const archive = createSessionArchiveService({ sessionMetadataStore: store, sessionIndexService: index,
      fetchUpstreamSession, broadcastSessionEvent: broadcast, onIndexChanged });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let isCurrent = true;
    const emit = (payload, directory = '/repo') => applySessionIndexEvent(index, { directory, payload }, 999, {
      onUserActivity: (activity) => archive.observeUserActivity({ ...activity, isCurrent: () => isCurrent }),
    });
    const message = (role, created) => ({ type: 'message.updated', properties: { info: {
      id: 'msg', role, sessionID: 'old', time: { created },
    } } });
    const drain = () => new Promise((resolve) => setImmediate(resolve));
    try {
      await store.load();
      index.setSettled('old');
      emit(message('assistant', 200));
      emit(message('user', undefined));
      emit({ type: 'session.execution.failed', created: 200, data: { sessionID: 'old' } });
      expect(fetchUpstreamSession).not.toHaveBeenCalled();

      emit(message('user', 100));
      await drain();
      emit(message('user', 200), '/wrong');
      await drain();
      fetchUpstreamSession.mockResolvedValueOnce({ ...session, id: 'other' });
      emit(message('user', 200));
      await drain();
      fetchUpstreamSession.mockRejectedValueOnce(new Error('fixture fetch failure'));
      emit(message('user', 200));
      await drain();
      fetchUpstreamSession.mockImplementationOnce(async () => {
        isCurrent = false;
        return session;
      });
      emit(message('user', 200));
      await drain();
      isCurrent = true;
      expect(recordReader).not.toHaveBeenCalled();

      upstream = { ...session, metadata: { yuri: { archive: { archivedAt: 250 } } } };
      emit(message('user', 200)); // The locked re-read sees an archive newer than the first GET.
      await drain();
      expect(recordReader).toHaveBeenCalledTimes(1);
      expect(recordWriter).not.toHaveBeenCalled();
      upstream = session;
      recordReader.mockRejectedValueOnce(new Error('fixture commit read failure'));
      emit(message('user', 200));
      await drain();
      expect(recordWriter).not.toHaveBeenCalled();
      emit(message('user', 200));
      await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(3));
      expect(recordWriter).toHaveBeenCalledTimes(1);
      expect((await store.getAll()).old).toBeUndefined();
      expect(onIndexChanged).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
      expect(index.findBySessionId('old')).toBeNull();
      index.upsert({ ...session, time: { created: 1, updated: 150 } });
      expect(index.snapshot().directories[0].sessions[0].time.settled).toBe(125);
    } finally {
      archive.stop();
      index.close();
    }
  });

  it('keeps newly sent user activity ahead of older Host title metadata', async () => {
    const dataDir = makeDir();
    const store = createSessionMetadataStore({ dataDir });
    const index = createSessionIndexService({
      dbPath: path.join(dataDir, 'index.sqlite'),
      getRuntimeConfig: () => ({ apiBaseUrl: 'http://runtime-test' }),
    });
    try {
      index.replaceDirectory({ directory: '/repo', sessions: [
        { id: 'ses_sent', title: 'Sent', directory: '/repo', time: { created: 1, updated: 10 } },
        { id: 'ses_other', title: 'Other', directory: '/repo', time: { created: 1, updated: 20 } },
      ], cursor: null, hasMore: false });
      await store.setSessionMetadata('ses_sent', {
        yuri: { titleRefresh: { activityUpdatedAt: 10, lastAutoTitle: 'Sent' } },
      });
      const event = { payload: { type: 'session.inbox.enqueued', created: 30,
        data: { sessionID: 'ses_sent', item: { type: 'user', payload: { text: 'Hello' } } },
      } };
      expect(applySessionIndexEvent(index, event, 40)).toBe(true);
      expect(applySessionIndexEvent(index, event, 50)).toBe(false);
      const { app, route } = registry();
      registerSessionIndexRoutes(app, {
        sessionIndexService: index, getCommittedHostMetadata: () => store.getAll(),
      });
      const res = response();
      await route('GET', '/api/yuri/session-index')({}, res);
      const sessions = res.body.directories[0].sessions;
      expect(sessions.map((session) => session.id)).toEqual(['ses_sent', 'ses_other']);
      expect(sessions[0].metadata.yuri.titleRefresh).toMatchObject({ activityUpdatedAt: 30, lastAutoTitle: 'Sent' });
      expect([...sessions].sort((a, b) => b.metadata.yuri.titleRefresh.activityUpdatedAt
        - a.metadata.yuri.titleRefresh.activityUpdatedAt).map((session) => session.id))
        .toEqual(['ses_sent', 'ses_other']);
      expect(sessions[0].time.updated).toBe(10);
    } finally {
      index.close();
    }
  });

  it('snapshot/lookup filter Host-archived rows and pins; 503 when metadata unavailable', async () => {
    const dataDir = makeDir();
    const store = createSessionMetadataStore({ dataDir });
    const index = createSessionIndexService({
      dbPath: path.join(dataDir, 'index.sqlite'),
      getRuntimeConfig: () => ({ apiBaseUrl: 'http://runtime-test' }),
    });
    index.replaceDirectory({
      directory: '/repo',
      sessions: [
        { id: 'ses_live', title: 'Live', directory: '/repo', time: { created: 1, updated: 10 } },
        { id: 'ses_arch', title: 'Arch', directory: '/repo', time: { created: 1, updated: 9 } },
      ],
      cursor: null,
      hasMore: false,
    });
    index.setPinned('ses_arch', 50);
    index.setPinned('ses_live', 51);

    await store.setSessionMetadata('ses_arch', {
      yuri: { archive: { archivedAt: 99 } },
    }, { allowArchive: true });

    const { app, route } = registry();
    registerSessionIndexRoutes(app, {
      sessionIndexService: index,
      getCommittedHostMetadata: () => store.getAll(),
    });

    const snapRes = response();
    await route('GET', '/api/yuri/session-index')({}, snapRes);
    expect(snapRes.statusCode).toBe(200);
    expect(snapRes.body.directories[0].sessions.map((s) => s.id)).toEqual(['ses_live']);
    expect(snapRes.body.pinnedSessionIds).toEqual(['ses_live']);

    const lookupArch = response();
    await route('GET', '/api/yuri/session-index/session/:sessionId')(
      { params: { sessionId: 'ses_arch' } },
      lookupArch,
    );
    expect(lookupArch.statusCode).toBe(404);

    const lookupLive = response();
    await route('GET', '/api/yuri/session-index/session/:sessionId')(
      { params: { sessionId: 'ses_live' } },
      lookupLive,
    );
    expect(lookupLive.statusCode).toBe(200);
    expect(lookupLive.body.session.id).toBe('ses_live');

    // Metadata unavailable → 503 retryable (production gate).
    const { app: app2, route: route2 } = registry();
    registerSessionIndexRoutes(app2, {
      sessionIndexService: index,
      getCommittedHostMetadata: async () => {
        throw new Error('session metadata is unavailable: EACCES');
      },
    });
    const failRes = response();
    await route2('GET', '/api/yuri/session-index')({}, failRes);
    expect(failRes.statusCode).toBe(503);
    expect(failRes.body).toMatchObject({ retryable: true, code: 'session_metadata_unavailable' });

    index.close();
  });

  it('index write failure after archive schedules repair; rebuild re-projects from store', async () => {
    const dataDir = makeDir();
    const store = createSessionMetadataStore({ dataDir });
    const timers = [];
    const setTimer = (fn, ms) => {
      const handle = { fn, ms, cleared: false };
      timers.push(handle);
      return handle;
    };
    const clearTimer = (handle) => { if (handle) handle.cleared = true; };

    let upsertFails = true;
    const upserts = [];
    const archive = createSessionArchiveService({
      sessionMetadataStore: store,
      fetchUpstreamSession: async ({ sessionID }) => ({
        id: sessionID,
        directory: '/repo',
        title: 'S',
        time: { created: 1, updated: 2 },
      }),
      sessionIndexService: {
        upsertAndReportChange: (session) => {
          upserts.push(session);
          if (upsertFails) throw new Error('sqlite locked');
          return true;
        },
      },
      setTimer,
      clearTimer,
      now: () => 1_000,
    });

    const result = await archive.setArchive({ sessionID: 'ses_1', archivedAt: 77 });
    expect(result.index).toMatchObject({ ok: false, retryable: true });
    await expect(store.get('ses_1')).resolves.toMatchObject({
      yuri: { archive: { archivedAt: 77 } },
    });
    expect(archive.getIndexRepairStatus('ses_1')).toMatchObject({ pending: true, retryable: true });
    expect(timers).toHaveLength(1);
    expect(timers[0].cleared).toBe(false);

    // Repair run: re-project from committed store (not stale blob).
    upsertFails = false;
    await timers[0].fn();
    expect(upserts.at(-1)?.time?.archived).toBe(77);
    expect(archive.getIndexRepairStatus('ses_1')).toMatchObject({ ok: true, pending: false });

    // stop() clears any remaining scheduled timers (none left after success).
    archive.stop();
    expect(archive.getIndexRepairStatus('ses_1').pending).toBe(false);
  });

  it('restart: fresh store+index routes hide Host-archived without pending repair state', async () => {
    const dataDir = makeDir();
    const store1 = createSessionMetadataStore({ dataDir });
    await store1.setSessionMetadata('ses_x', {
      yuri: { archive: { archivedAt: 5 } },
    }, { allowArchive: true });

    // Simulate crash after metadata commit: index still has the row.
    const index = createSessionIndexService({
      dbPath: path.join(dataDir, 'index.sqlite'),
      getRuntimeConfig: () => ({ apiBaseUrl: 'http://runtime-restart' }),
    });
    index.replaceDirectory({
      directory: '/repo',
      sessions: [
        { id: 'ses_x', title: 'X', directory: '/repo', time: { created: 1, updated: 2 } },
        { id: 'ses_y', title: 'Y', directory: '/repo', time: { created: 1, updated: 3 } },
      ],
      cursor: null,
      hasMore: false,
    });

    // Process restart: new store loads committed archive.
    const store2 = createSessionMetadataStore({ dataDir });
    const { app, route } = registry();
    registerSessionIndexRoutes(app, {
      sessionIndexService: index,
      getCommittedHostMetadata: () => store2.getAll(),
    });
    const res = response();
    await route('GET', '/api/yuri/session-index')({}, res);
    expect(res.body.directories[0].sessions.map((s) => s.id)).toEqual(['ses_y']);
    index.close();
  });

  it('list snapshots drop unread Host metadata; lookup keeps the full projection', async () => {
    const dataDir = makeDir();
    const store = createSessionMetadataStore({ dataDir });
    const index = createSessionIndexService({
      dbPath: path.join(dataDir, 'index.sqlite'),
      getRuntimeConfig: () => ({ apiBaseUrl: 'http://runtime-test' }),
    });
    index.replaceDirectory({
      directory: '/repo',
      sessions: [{ id: 'ses_a', title: 'A', directory: '/repo', time: { created: 1, updated: 10 } }],
      cursor: null,
      hasMore: false,
    });
    await store.setSessionMetadata('ses_a', {
      yuri: {
        titleAuthority: { sessionID: 'ses_a', title: 'A', revision: 'rev-1', source: 'manual' },
        scheduledTaskSkill: { hostOrigin: 'http://127.0.0.1:1' },
        scheduledTask: { taskID: 'task-1' },
        goal: { objective: 'ship' },
        titleRefresh: {
          activityUpdatedAt: 20,
          isGenerating: true,
          lastError: 'boom',
          failedAt: 30,
          lastAutoTitle: 'Auto',
          requestedAt: 40,
          forMessageID: 'msg_1',
          generatedAt: 50,
          forkFirstSendSessionID: 'ses_parent',
        },
      },
    });

    const { app, route } = registry();
    registerSessionIndexRoutes(app, {
      sessionIndexService: index,
      getCommittedHostMetadata: () => store.getAll(),
    });

    const snapRes = response();
    await route('GET', '/api/yuri/session-index')({}, snapRes);
    const listed = snapRes.body.directories[0].sessions[0].metadata.yuri;
    expect(listed.titleAuthority).toBeUndefined();
    expect(listed.scheduledTaskSkill).toBeUndefined();
    expect(listed.scheduledTask).toEqual({ taskID: 'task-1' });
    expect(listed.goal).toEqual({ objective: 'ship' });
    expect(listed.titleRefresh).toEqual({
      activityUpdatedAt: 20,
      isGenerating: true,
      lastError: 'boom',
      failedAt: 30,
      lastAutoTitle: 'Auto',
      requestedAt: 40,
    });
    expect(listed.sessionStatus).toMatchObject({ type: 'idle' });

    const lookupRes = response();
    await route('GET', '/api/yuri/session-index/session/:sessionId')(
      { params: { sessionId: 'ses_a' } },
      lookupRes,
    );
    expect(lookupRes.body.session.metadata.yuri.titleAuthority).toMatchObject({ revision: 'rev-1' });
    expect(lookupRes.body.session.metadata.yuri.titleRefresh.forMessageID).toBe('msg_1');
    index.close();
  });

  it('POST /sync applies the same Host archive gate as GET', async () => {
    const dataDir = makeDir();
    const store = createSessionMetadataStore({ dataDir });
    const index = createSessionIndexService({
      dbPath: path.join(dataDir, 'index.sqlite'),
      getRuntimeConfig: () => ({ apiBaseUrl: 'http://runtime-test' }),
    });
    index.replaceDirectory({
      directory: '/repo',
      sessions: [
        { id: 'ses_live', title: 'Live', directory: '/repo', time: { created: 1, updated: 10 } },
        { id: 'ses_arch', title: 'Arch', directory: '/repo', time: { created: 1, updated: 9 } },
      ],
      cursor: null,
      hasMore: false,
    });
    index.setPinned('ses_arch', 50);
    await store.setSessionMetadata('ses_arch', {
      yuri: { archive: { archivedAt: 99 } },
    }, { allowArchive: true });
    const enqueue = vi.fn(() => ({ revision: 3, sync: { active: true }, ...index.snapshot() }));
    const syncRuntime = { enqueue, snapshot: () => ({ revision: 3, ...index.snapshot() }) };

    const { app, route } = registry();
    registerSessionIndexRoutes(app, {
      sessionIndexService: index,
      sessionIndexSyncRuntime: syncRuntime,
      getCommittedHostMetadata: () => store.getAll(),
    });
    const res = response();
    await route('POST', '/api/yuri/session-index/sync')({ body: { directories: ['/repo'] } }, res);
    expect(res.statusCode).toBe(202);
    expect(enqueue).toHaveBeenCalledWith(['/repo']);
    expect(res.body).toMatchObject({ revision: 3, sync: { active: true } });
    expect(res.body.directories[0].sessions.map((s) => s.id)).toEqual(['ses_live']);
    expect(res.body.pinnedSessionIds).toEqual([]);

    const { app: app2, route: route2 } = registry();
    registerSessionIndexRoutes(app2, {
      sessionIndexService: index,
      sessionIndexSyncRuntime: syncRuntime,
      getCommittedHostMetadata: async () => {
        throw new Error('session metadata is unavailable: EACCES');
      },
    });
    const failRes = response();
    await route2('POST', '/api/yuri/session-index/sync')({ body: { directories: ['/repo'] } }, failRes);
    expect(failRes.statusCode).toBe(503);
    expect(failRes.body).toMatchObject({ retryable: true, code: 'session_metadata_unavailable' });
    index.close();
  });
});
