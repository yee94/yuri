import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSessionIndexService } from './service.js';
import { applySessionIndexEvent } from './event-ingest.js';
import { createSessionIndexSyncRuntime } from './sync-runtime.js';
import { registerSessionIndexRoutes } from './routes.js';

const tempDirectories = [];

const createService = (runtimeRef, options = {}) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-session-index-'));
  tempDirectories.push(directory);
  return createSessionIndexService({
    dbPath: path.join(directory, 'session-index.sqlite'),
    getRuntimeConfig: () => ({ apiBaseUrl: runtimeRef.value }),
    now: () => 0,
    ...options,
  });
};

const DAY = 24 * 60 * 60 * 1000;

const session = (id, updated, directory = '/repo') => ({
  id,
  title: `Session ${id}`,
  directory,
  time: { created: updated - 1, updated },
});

afterEach(() => {
  while (tempDirectories.length > 0) {
    fs.rmSync(tempDirectories.pop(), { recursive: true, force: true });
  }
});

describe('Electron session index', () => {
  it('upgrades a legacy index, commits task settlement and revision tips atomically, and recovers on authored activity', async () => {
    const runtime = { value: 'http://runtime-a.test' }, clock = { value: 100 };
    let service = createService(runtime);
    service.upsert(session('legacy', 90));
    service.setPinned('legacy', 91);
    service.close();
    const dbPath = path.join(tempDirectories.at(-1), 'session-index.sqlite');
    const Database = createRequire(import.meta.url)('better-sqlite3');
    const db = new Database(dbPath);
    db.exec('DROP TABLE session_settle; DROP TABLE session_settle_baseline');
    const open = () => createSessionIndexService({ dbPath, getRuntimeConfig: () => ({ apiBaseUrl: runtime.value }), now: () => clock.value });
    service = open();
    let sync;
    try {
      const row = (id) => service.snapshot().directories.flatMap(directory => directory.sessions).find(item => item.id === id);
      expect(row('legacy').time).toMatchObject({ settled: 100, pinned: 91 });
      service.upsert(session('task', 110));
      service.setPinned('task', 111);
      clock.value = 120;
      const tips = vi.fn();
      sync = createSessionIndexSyncRuntime({ sessionIndexService: service, onRevisionTip: tips });
      const routes = new Map();
      const app = Object.fromEntries(['get', 'post', 'put', 'delete'].map(method => [method, (path, handler) => routes.set(`${method} ${path}`, handler)]));
      registerSessionIndexRoutes(app, { sessionIndexService: service, sessionIndexSyncRuntime: sync });
      const invoke = async (method, path, req = {}) => {
        const res = { code: 200, status(code) { this.code = code; return this; }, end() {}, json(value) { this.body = value; } };
        await routes.get(`${method} ${path}`)(req, res);
        return res;
      };
      const path = '/api/yuri/session-index/session/:id/settle';
      const request = { params: { id: 'task' }, query: { unpin: 'true' } };
      db.exec(`CREATE TRIGGER fail_unpin BEFORE DELETE ON session_pin BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END`);
      expect((await invoke('post', path, request)).code).toBe(500);
      expect(row('task').time).toEqual({ created: 109, updated: 110, pinned: 111 });
      expect(tips).not.toHaveBeenCalled();
      db.exec('DROP TRIGGER fail_unpin');
      expect((await invoke('post', path, request)).code).toBe(204);
      expect(tips).toHaveBeenLastCalledWith(expect.objectContaining({ cause: 'change' }));
      const received = await invoke('get', '/api/yuri/session-index');
      expect(received.body.supportsTaskSettle).toBe(true);
      expect(received.body.directories[0].sessions.find(item => item.id === 'task').time).toEqual({ created: 109, updated: 110, settled: 120 });
      expect(applySessionIndexEvent(service, { type: 'message.updated', properties: { info: { role: 'user', sessionID: 'task', time: { created: 119 } } } })).toBe(true);
      expect(row('task').time.settled).toBe(120);
      clock.value = 130;
      expect((await invoke('delete', path, request)).code).toBe(204);
      expect(row('task').time.settled).toBeUndefined();
      clock.value += 8 * 24 * 60 * 60 * 1000;
      expect(row('task').time.settled).toBeUndefined();
      expect(applySessionIndexEvent(service, { type: 'session.inbox.enqueued', data: { sessionID: 'task', item: { type: 'user', time: { created: 140 } } } })).toBe(true);
      expect(row('task').time.settled).toBe(140 + 7 * 24 * 60 * 60 * 1000);
      service.setSettled('task');
      sync.stop(); sync = undefined;
      service.close(); service = open();
      expect(row('task').time.settled).toBe(clock.value);
      expect(row('legacy').time.settled).toBe(100);
      runtime.value = 'http://runtime-b.test';
      service.upsert(session('task', clock.value));
      expect(row('task').time.settled).toBeUndefined();
      runtime.value = 'http://runtime-a.test';
      service.remove('task');
      service.upsert(session('task', clock.value));
      expect(row('task').time.settled).toBeUndefined();
    } finally { sync?.stop(); service.close(); db.close(); }
  });
  it('uses the existing global startup sync to enrich cached models once without per-session reads', async () => {
    const service = createService({ value: 'http://runtime-a.test' });
    const now = Date.now();
    service.upsert(session('cached', now));
    const fetchFn = vi.fn(async (url) => {
      expect(url.pathname).toBe('/session');
      expect(url.searchParams.get('limit')).toBe('100');
      expect(url.searchParams.has('directory')).toBe(false);
      return Response.json({ data: [{ ...session('cached', now - 1), model: { providerID: 'p', id: 'backfilled' } }] });
    });
    const runtime = createSessionIndexSyncRuntime({ sessionIndexService: service, fetchFn,
      buildOpenCodeUrl: (route) => `http://opencode.test${route}`,
      getOpenCodeAuthHeaders: () => ({}), waitForOpenCodeReady: async () => true });
    try {
      runtime.enqueue([], { startup: true });
      await vi.waitFor(() => expect(service.getHistoryBackfill()?.complete).toBe(true));
      expect(runtime.snapshot().directories[0].sessions[0].model).toEqual({ providerID: 'p', id: 'backfilled' });
      runtime.enqueue([], { startup: true });
      expect(fetchFn).toHaveBeenCalledTimes(1);
    } finally { runtime.stop(); service.close(); }
  });

  it('round-trips only the bounded model reference and preserves it through light refreshes and reopen', () => {
    const service = createService({ value: 'http://runtime-a.test' });
    const model = { providerID: 'openai', id: 'gpt-6.1-sol', variant: 'high' };
    service.upsert({ ...session('model', 10), model: { ...model, credentials: 'not-a-model-field' } });
    expect(service.snapshot().directories[0].sessions[0].model).toEqual(model);
    expect(service.findBySessionId('model').model).toEqual(model);
    expect(service.upsertAndReportChange({ ...session('model', 10), model })).toBe(false);
    service.upsert(session('model', 20));
    service.replaceDirectory({ directory: '/repo', sessions: [session('model', 30)] });
    expect(service.snapshot().directories[0].sessions[0].model).toEqual(model);
    const next = { providerID: 'provider', id: 'other' };
    expect(service.upsertAndReportChange({ ...session('model', 40), model: next })).toBe(true);
    service.close();
    const reopened = createSessionIndexService({ dbPath: path.join(tempDirectories.at(-1), 'session-index.sqlite'),
      getRuntimeConfig: () => ({ apiBaseUrl: 'http://runtime-a.test' }) });
    try { expect(reopened.findBySessionId('model').model).toEqual(next); } finally { reopened.close(); }
  });

  it('updates models from ordered native events without changing activity and rejects stale refreshes', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    try {
      service.upsert(session('model', 10));
      service.upsert(session('other', 20));
      const before = service.snapshot();
      const emit = (id, created, seq) => applySessionIndexEvent(service, {
        type: 'session.model.selected', created, durable: { seq },
        data: { sessionID: 'model', model: { providerID: 'p', id } },
      });
      expect(emit('new', 30, 5)).toBe(true);
      expect(emit('new', 30, 5)).toBe(false);
      expect(emit('old', 40, 4)).toBe(false);
      expect(service.snapshot().directories[0].sessions.map((row) => [row.id, row.metadata.yuri.titleRefresh]))
        .toEqual(before.directories[0].sessions.map((row) => [row.id, row.metadata.yuri.titleRefresh]));
      service.replaceDirectory({ directory: '/repo', sessions: [session('other', 20),
        { ...session('model', 25), model: { providerID: 'p', id: 'stale' } }] });
      expect(service.findBySessionId('model').model).toEqual({ providerID: 'p', id: 'new' });
      runtimeRef.value = 'http://runtime-b.test';
      expect(emit('wrong-runtime', 50, 6)).toBe(false);
      runtimeRef.value = 'http://runtime-a.test';
      expect(service.findBySessionId('model').model.id).toBe('new');
    } finally { service.close(); }
  });

  it('retains model event fences after reopening and merges alias models independently of title recency', () => {
    const service = createService({ value: 'http://runtime-a.test' });
    service.upsert(session('model', 10, '/alias'));
    service.updateModel('model', { providerID: 'p', id: 'new' }, 40, 5);
    service.upsert({ ...session('model', 50, '/real'), title: 'New title' });
    service.close();
    const reopened = createSessionIndexService({ dbPath: path.join(tempDirectories.at(-1), 'session-index.sqlite'),
      getRuntimeConfig: () => ({ apiBaseUrl: 'http://runtime-a.test' }),
      resolveDirectory: (directory) => directory === '/alias' ? '/real' : directory });
    try {
      expect(reopened.findBySessionId('model')).toMatchObject({ title: 'New title', model: { providerID: 'p', id: 'new' } });
      expect(reopened.updateModel('model', { providerID: 'p', id: 'stale' }, 60, 4)).toBe(false);
      expect(reopened.updateModel('model', { providerID: 'p', id: 'latest' }, 60, 6)).toBe(true);
    } finally { reopened.close(); }
  });

  it('reports pure model changes, ignores malformed references and keeps duplicate model events write-free', () => {
    const service = createService({ value: 'http://runtime-a.test' });
    try {
      const row = session('model', 10);
      service.upsert(row);
      for (const model of [null, {}, { providerID: 'p' }, { providerID: 'p', id: 'x'.repeat(513) }]) {
        expect(service.upsertAndReportChange({ ...row, model })).toBe(false);
      }
      expect(service.upsertAndReportChange({ ...row, model: { providerID: 'p', id: 'm' } })).toBe(true);
      service.updateModel('model', { providerID: 'p', id: 'm' }, 20, 5);
      const db = new (createRequire(import.meta.url)('better-sqlite3'))(path.join(tempDirectories.at(-1), 'session-index.sqlite'));
      db.exec("CREATE TRIGGER reject_duplicate_model BEFORE UPDATE ON session_summary BEGIN SELECT RAISE(ABORT, 'duplicate write'); END");
      try {
        for (let i = 0; i < 50; i++) expect(service.updateModel('model', { providerID: 'p', id: 'm' }, 20, 5)).toBe(false);
      } finally { db.close(); }
    } finally { service.close(); }
  });

  it('upgrades old rows without clearing history or pins and backfills only missing models atomically', () => {
    const service = createService({ value: 'http://runtime-a.test' });
    const key = service.getRuntimeKey();
    service.upsert(session('missing', 10));
    service.upsert({ ...session('live', 20), model: { providerID: 'p', id: 'live' } });
    service.setPinned('missing', 5);
    service.close();
    const dbPath = path.join(tempDirectories.at(-1), 'session-index.sqlite');
    const Database = createRequire(import.meta.url)('better-sqlite3');
    const db = new Database(dbPath);
    for (const column of ['model_json', 'model_updated_at', 'model_sequence']) {
      if (db.prepare("SELECT name FROM pragma_table_info('session_summary') WHERE name = ?").get(column)) {
        db.exec(`ALTER TABLE session_summary DROP COLUMN ${column}`);
      }
    }
    db.prepare('INSERT OR REPLACE INTO session_index_meta VALUES (?, ?)')
      .run(`history_backfill:${key}`, JSON.stringify({ complete: true }));
    db.close();
    const reopened = createSessionIndexService({ dbPath, getRuntimeConfig: () => ({ apiBaseUrl: 'http://runtime-a.test' }) });
    try {
      expect(reopened.snapshot().pinnedSessionIds).toEqual(['missing']);
      expect(reopened.findBySessionId('missing').title).toBe('Session missing');
      expect(reopened.getHistoryBackfill()).toBeNull();
      reopened.upsert({ ...session('live', 20), model: { providerID: 'p', id: 'live' } });
      const page = { expectedRuntimeKey: key, progress: { complete: true }, sessions: [
        { ...session('missing', 1), title: 'stale title', model: { providerID: 'p', id: 'history' } },
        { ...session('live', 1), model: { providerID: 'p', id: 'stale' } },
      ] };
      const writer = new Database(dbPath);
      writer.exec("CREATE TRIGGER reject_model BEFORE UPDATE ON session_summary BEGIN SELECT RAISE(ABORT, 'injected model failure'); END");
      expect(() => reopened.commitHistoryPage(page)).toThrow('injected model failure');
      expect(reopened.findBySessionId('missing').model).toBeUndefined();
      expect(reopened.getHistoryBackfill()).toBeNull();
      writer.exec('DROP TRIGGER reject_model');
      writer.close();
      expect(reopened.commitHistoryPage(page)).toBe(true);
      expect(reopened.findBySessionId('missing')).toMatchObject({ title: 'Session missing', model: { providerID: 'p', id: 'history' } });
      expect(reopened.findBySessionId('live').model.id).toBe('live');
      expect(reopened.getHistoryBackfill()).toEqual({ complete: true });
    } finally { reopened.close(); }
  });

  it('merges duplicate aliases by freshness, keeps the newest twenty and preserves independent pins', () => {
    const service = createService({ value: 'http://runtime-a.test' });
    service.replaceDirectory({ directory: '/alias', sessions: Array.from({ length: 20 }, (_, i) => session(`alias-${i}`, i + 1, '/alias')) });
    service.upsert(session('duplicate', 50, '/alias'));
    service.setPinned('alias-1', 1);
    service.upsert({ ...session('duplicate', 60, '/real'), title: 'Newer title' });
    service.updateStatus('duplicate', 'busy', 70);
    service.touchActivity('duplicate', 80);
    service.upsert({ ...session('child', 65, '/alias'), parentID: 'duplicate' });
    service.close();
    const dbPath = path.join(tempDirectories.at(-1), 'session-index.sqlite');
    const reopened = createSessionIndexService({ dbPath, getRuntimeConfig: () => ({ apiBaseUrl: 'http://runtime-a.test' }),
      resolveDirectory: (directory) => directory === '/alias' ? '/real' : directory });
    try {
      const snapshot = reopened.snapshot();
      expect(snapshot.directories).toHaveLength(1);
      expect(snapshot.directories[0].sessions).toHaveLength(20);
      expect(snapshot.directories[0].sessions[0]).toMatchObject({ id: 'duplicate', title: 'Newer title', hasChildren: true,
        metadata: { yuri: { titleRefresh: { activityUpdatedAt: 80 }, sessionStatus: { type: 'busy' } } } });
      expect(snapshot.pinnedSessionIds).toContain('alias-1');
      reopened.remove('child');
      expect(reopened.findBySessionId('duplicate').hasChildren).toBe(false);
    } finally { reopened.close(); }
  });

  it('rolls back alias reconciliation after a SQLite write failure', () => {
    const service = createService({ value: 'http://runtime-a.test' });
    service.upsert(session('alias-session', 10, '/alias'));
    service.upsert(session('real-session', 20, '/real'));
    service.close();
    const dbPath = path.join(tempDirectories.at(-1), 'session-index.sqlite');
    const Database = createRequire(import.meta.url)('better-sqlite3');
    const db = new Database(dbPath);
    db.exec("CREATE TRIGGER reject_alias_delete BEFORE DELETE ON runtime_directory WHEN OLD.directory = '/alias' BEGIN SELECT RAISE(ABORT, 'injected write failure'); END");
    expect(() => createSessionIndexService({ dbPath, getRuntimeConfig: () => ({ apiBaseUrl: 'http://runtime-a.test' }),
      resolveDirectory: (directory) => directory === '/alias' ? '/real' : directory })).toThrow('injected write failure');
    expect(db.prepare('SELECT session_id, directory FROM session_summary ORDER BY session_id').all()).toEqual([
      { session_id: 'alias-session', directory: '/alias' }, { session_id: 'real-session', directory: '/real' },
    ]);
    db.close();
  });

  it('reconciles persisted symlink directories and live events into the physical project without losing pins or activity', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-symlink-'));
    tempDirectories.push(root);
    const real = path.join(fs.realpathSync(root), 'project');
    const alias = path.join(fs.realpathSync(root), 'alias');
    fs.mkdirSync(real);
    fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const dbPath = path.join(root, 'index.sqlite');
    const legacy = createSessionIndexService({ dbPath });
    legacy.upsert(session('ses_alias', 10, alias));
    legacy.upsert(session('ses_real', 20, real));
    legacy.setPinned('ses_alias', 5);
    legacy.updateStatus('ses_alias', 'busy', 30);
    legacy.touchActivity('ses_alias', 40);
    legacy.close();
    const service = createSessionIndexService({ dbPath, resolveDirectory: (value) => fs.realpathSync(value) });
    try {
      expect(service.snapshot().directories).toHaveLength(1);
      expect(service.snapshot().directories[0].sessions.find((row) => row.id === 'ses_alias')).toMatchObject({
        directory: real,
        time: { pinned: 5 },
        metadata: { yuri: { titleRefresh: { activityUpdatedAt: 40 }, sessionStatus: { type: 'busy' } } },
      });
      applySessionIndexEvent(service, { type: 'session.updated', properties: { info: session('ses_live', 50, alias) } });
      expect(service.snapshot().directories[0]).toMatchObject({ directory: real });
      expect(service.snapshot().directories[0].sessions.map((row) => row.id)).toContain('ses_live');
    } finally {
      service.close();
    }
  });

  it('excludes tagged background runs before retention and ignores their activity/status events', () => {
    const service = createService({ value: 'http://runtime-a.test' });
    const ordinary = Array.from({ length: 20 }, (_, i) => session(`ses_visible_${i}`, 100 - i));
    const background = ['[Scheduled]', '[Assistant]', '[yuri-llm]'].map((tag, i) => ({
      ...session(`ses_background_${i}`, 200 + i), title: `${tag} Background run`,
    }));
    service.replaceDirectory({ directory: '/repo', sessions: [...background, ...ordinary], now: 500 });
    const before = service.snapshot();
    expect(before.directories[0].sessions.map((row) => row.id)).toEqual(ordinary.map((row) => row.id));
    for (const row of background) {
      expect(service.upsertAndReportChange(row, 600)).toBe(false);
      expect(applySessionIndexEvent(service, { type: 'session.idle', properties: { sessionID: row.id } }, 700)).toBe(false);
    }
    expect(service.snapshot()).toEqual(before);
    service.setPinned(ordinary[0].id, 1);
    expect(service.rename(ordinary[0].id, '[Scheduled] Renamed', 1000)).toBe(true);
    expect(service.snapshot().pinnedSessionIds).not.toContain(ordinary[0].id);
    expect(service.findBySessionId(ordinary[0].id)).toBeNull();
    service.close();
  });

  it('purges persisted tagged summaries and their pins on reopen without changing directory recency', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.upsert(session('ses_background', 100), 500);
    service.upsert(session('ses_visible', 90), 500);
    service.setPinned('ses_background', 1);
    service.setPinned('ses_visible', 2);
    const before = service.snapshot().directories[0];
    runtimeRef.value = 'http://runtime-b.test';
    service.upsert(session('ses_background', 100), 500);
    service.setPinned('ses_background', 1);
    service.close();
    const dbPath = path.join(tempDirectories.at(-1), 'session-index.sqlite');
    const Database = createRequire(import.meta.url)('better-sqlite3');
    const db = new Database(dbPath);
    db.prepare('UPDATE session_summary SET title = ? WHERE session_id = ?').run('[Scheduled] Legacy run', 'ses_background');
    db.close();
    runtimeRef.value = 'http://runtime-a.test';
    const reopened = createSessionIndexService({ dbPath, getRuntimeConfig: () => ({ apiBaseUrl: runtimeRef.value }) });
    expect(reopened.findBySessionId('ses_background')).toBeNull();
    expect(reopened.snapshot().pinnedSessionIds).toEqual(['ses_visible']);
    expect(reopened.snapshot().directories[0]).toMatchObject({
      lastAccessedAt: before.lastAccessedAt,
      sessions: [expect.objectContaining({ id: 'ses_visible' })],
    });
    runtimeRef.value = 'http://runtime-b.test';
    expect(reopened.findBySessionId('ses_background')).toBeNull();
    expect(reopened.snapshot().pinnedSessionIds).toEqual([]);
    reopened.close();
  });

  it('ingests native renames without changing activity, status, pins or unrelated sessions', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.upsert(session('ses_title', 10));
    service.upsert(session('ses_other', 15));
    service.setPinned('ses_title', 12);
    service.updateStatus('ses_title', 'busy', 13);
    const before = service.snapshot();
    const rename = (title, created, sessionID = 'ses_title') => applySessionIndexEvent(service, {
      payload: { type: 'session.renamed', created, data: { sessionID, title } },
    });
    expect(rename('Generated title', 20)).toBe(true);
    const after = service.snapshot();
    expect(after.directories[0].sessions.map((row) => row.id)).toEqual(before.directories[0].sessions.map((row) => row.id));
    expect(service.findBySessionId('ses_title')).toMatchObject({ title: 'Generated title' });
    expect(after.pinnedSessionIds).toEqual(before.pinnedSessionIds);
    expect(after.directories[0].sessions.find((row) => row.id === 'ses_title').metadata).toEqual(
      before.directories[0].sessions.find((row) => row.id === 'ses_title').metadata,
    );
    expect(rename('Generated title', 20)).toBe(false);
    expect(rename('Stale title', 19)).toBe(false);
    expect(rename('Unknown', 30, 'ses_missing')).toBe(false);
    runtimeRef.value = 'http://runtime-b.test';
    expect(rename('Other runtime', 30)).toBe(false);
    service.close();
  });
  it('moves one authoritative identity, preserving pin/status and fencing delayed old-directory pages', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.upsert(session('ses_move', 10, '/old'));
    service.setPinned('ses_move', 12);
    service.updateStatus('ses_move', 'retry', 15);
    expect(service.move('ses_move', '/new', 20)).toBe(true);
    expect(service.move('ses_move', '/new', 20)).toBe(false);
    expect(service.move('ses_move', '/old', 19)).toBe(false);
    service.replaceDirectory({ directory: '/old', sessions: [session('ses_move', 10, '/old')], now: 30 });
    expect(service.upsertAndReportChange(session('ses_move', 10, '/old'), 40)).toBe(false);
    const rows = service.snapshot().directories.flatMap((item) => item.sessions);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'ses_move', directory: '/new', metadata: { yuri: { sessionStatus: { type: 'retry' } } } });
    expect(service.snapshot().pinnedSessionIds).toContain('ses_move');
    runtimeRef.value = 'http://runtime-b.test';
    expect(service.upsert(session('ses_move', 1, '/old'))).toBe(true);
    expect(service.findBySessionId('ses_move').directory).toBe('/old');
    service.close();
  });
  it('stores one bounded root-session page transactionally', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    const sessions = Array.from({ length: 24 }, (_, index) => session(`ses_${index}`, 100 - index));

    service.replaceDirectory({ directory: '/repo', sessions, cursor: 80, hasMore: true, now: 1000 });

    const snapshot = service.snapshot();
    expect(snapshot.directories).toHaveLength(1);
    expect(snapshot.directories[0]).toMatchObject({
      directory: '/repo',
      cursor: 80,
      hasMore: true,
      lastSyncedAt: 1000,
      lastFullSyncedAt: 1000,
    });
    expect(snapshot.directories[0].sessions).toHaveLength(20);
    expect(snapshot.directories[0].sessions[0].id).toBe('ses_0');
    service.close();
  });

  it('retains an empty synced directory for cross-client worktree discovery', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);

    service.replaceDirectory({ directory: '/repo/empty-worktree', sessions: [], cursor: null, hasMore: false, now: 1000 });

    expect(service.snapshot().directories).toEqual([
      expect.objectContaining({
        directory: '/repo/empty-worktree',
        sessions: [],
        lastSyncedAt: 1000,
      }),
    ]);
    service.close();
  });

  it('excludes Assistant, Scheduled, smallModel, and llm system sessions from ordinary sidebar summaries', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    const assistantSession = {
      ...session('ses_assistant', 100),
      metadata: { yuri: { assistant: { assistantID: 'assistant_1', name: 'A' } } },
    };
    const scheduledSession = {
      ...session('ses_scheduled', 99),
      metadata: { yuri: { scheduledTask: { taskID: 'task_1' } } },
    };
    const smallModelSession = {
      ...session('ses_small_model', 97),
      metadata: { yuri: { smallModel: { purpose: 'session-title' } } },
    };
    const llmSession = {
      ...session('ses_llm', 96),
      metadata: { yuri: { llm: { purpose: 'chat-completions' } } },
    };
    const ordinary = session('ses_ordinary', 98);

    service.replaceDirectory({
      directory: '/repo',
      sessions: [assistantSession, scheduledSession, smallModelSession, llmSession,
        { ...session('ses_cli_worker', 95), metadata: { yuri: { worker: { parentSessionID: 'root' } } } }, ordinary],
      cursor: null,
      hasMore: false,
    });
    expect(service.snapshot().directories[0].sessions.map((item) => item.id)).toEqual(['ses_ordinary']);

    service.upsert(assistantSession);
    service.upsert(scheduledSession);
    service.upsert(smallModelSession);
    service.upsert(llmSession);
    service.upsert({ ...session('ses_cli_worker', 95), metadata: { yuri: { worker: { parentSessionID: 'root' } } } });
    expect(service.snapshot().directories[0].sessions.map((item) => item.id)).toEqual(['ses_ordinary']);
    service.close();
  });

  it('keeps contact-assigned worker sessions visible in ordinary sidebar summaries', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    const worker = {
      ...session('ses_worker', 100),
      metadata: {
        yuri: {
          assigned: { from: 'contact', assistantID: 'assistant_1', name: 'A' },
        },
      },
    };
    const legacyWorker = {
      ...session('ses_legacy_worker', 99),
      metadata: {
        yuri: {
          assistant: { assistantID: 'assistant_1', name: 'A' },
          assigned: { from: 'contact' },
        },
      },
    };
    const hiddenBinding = {
      ...session('ses_binding', 98),
      metadata: { yuri: { assistant: { assistantID: 'assistant_1', name: 'A' } } },
    };
    service.replaceDirectory({
      directory: '/repo',
      sessions: [worker, legacyWorker, hiddenBinding],
      cursor: null,
      hasMore: false,
    });
    expect(service.snapshot().directories[0].sessions.map((item) => item.id)).toEqual([
      'ses_worker',
      'ses_legacy_worker',
    ]);
    service.close();
  });

  it('keeps runtime targets isolated in one Electron database', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({ directory: '/repo', sessions: [session('ses_a', 10)], cursor: null, hasMore: false });

    runtimeRef.value = 'http://runtime-b.test';
    expect(service.snapshot().directories).toEqual([]);
    service.replaceDirectory({ directory: '/repo', sessions: [session('ses_b', 11)], cursor: null, hasMore: false });
    expect(service.snapshot().directories[0].sessions[0].id).toBe('ses_b');

    runtimeRef.value = 'http://runtime-a.test';
    expect(service.snapshot().directories[0].sessions[0].id).toBe('ses_a');
    service.close();
  });

  it('replaces multiple directories in one transaction', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);

    service.replaceDirectories([
      { directory: '/repo/a', sessions: [session('ses_a', 10, '/repo/a')], cursor: null, hasMore: false },
      { directory: '/repo/b', sessions: [session('ses_b', 11, '/repo/b')], cursor: 9, hasMore: true },
    ], 1000);

    expect(service.snapshot().directories).toEqual(expect.arrayContaining([
      expect.objectContaining({ directory: '/repo/a', lastSyncedAt: 1000 }),
      expect.objectContaining({ directory: '/repo/b', cursor: 9, hasMore: true, lastSyncedAt: 1000 }),
    ]));
    service.close();
  });

  it('merges an SSE update without resetting page metadata', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({ directory: '/repo', sessions: [session('ses_a', 10)], cursor: 8, hasMore: true, now: 1000 });

    service.upsert(session('ses_b', 11));

    expect(service.snapshot().directories[0]).toMatchObject({ cursor: 8, hasMore: true });
    expect(service.snapshot().directories[0].sessions.map((item) => item.id)).toEqual(['ses_b', 'ses_a']);
    service.close();
  });

  it('excludes SmartFetch secondary sessions and clears existing summaries', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    const temporary = { ...session('ses_temporary', 11), title: 'smartfetch-secondary' };

    service.replaceDirectory({
      directory: '/repo',
      sessions: [session('ses_visible', 12), temporary],
      cursor: null,
      hasMore: false,
    });
    expect(service.snapshot().directories[0].sessions.map((item) => item.id)).toEqual(['ses_visible']);

    service.upsert(session('ses_existing', 10));
    service.upsert({ ...temporary, id: 'ses_existing' });
    expect(service.snapshot().directories[0].sessions.map((item) => item.id)).toEqual(['ses_visible']);
    service.close();
  });

  it('orders by user activity without changing the OpenCode updated time', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({
      directory: '/repo',
      sessions: [session('ses_newer', 20), session('ses_active', 10)],
      cursor: null,
      hasMore: false,
    });

    service.touchActivity('ses_active', 30);

    const sessions = service.snapshot().directories[0].sessions;
    expect(sessions.map((item) => item.id)).toEqual(['ses_active', 'ses_newer']);
    expect(sessions[0].time.updated).toBe(10);
    expect(sessions[0].metadata.yuri.titleRefresh.activityUpdatedAt).toBe(30);
    service.close();
  });

  it('keeps event summary updates from advancing user activity ordering', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({ directory: '/repo', sessions: [session('ses_a', 10)], cursor: null, hasMore: false });

    service.upsert(session('ses_a', 20), 20, { preserveActivity: true });

    const stored = service.snapshot().directories[0].sessions[0];
    expect(stored.time.updated).toBe(20);
    expect(stored.metadata.yuri.titleRefresh.activityUpdatedAt).toBe(10);
    service.close();
  });

  it('reports exact event-summary repeats as unchanged without touching directory recency', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({ directory: '/repo', sessions: [session('ses_a', 10)], cursor: null, hasMore: false, now: 1000 });

    expect(service.upsertAndReportChange(session('ses_a', 10), 2000, { preserveActivity: true })).toBe(false);
    expect(service.upsert(session('ses_a', 10), 2500, { preserveActivity: true })).toBe(true);
    expect(service.snapshot().directories[0].lastAccessedAt).toBe(1000);

    expect(service.upsertAndReportChange({ ...session('ses_a', 10), title: 'Renamed' }, 3000, { preserveActivity: true })).toBe(true);
    expect(service.snapshot().directories[0]).toMatchObject({
      lastAccessedAt: 3000,
      sessions: [expect.objectContaining({ id: 'ses_a', title: 'Renamed' })],
    });
    service.close();
  });

  it('ignores event summaries that remain outside the bounded root page', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    const sessions = Array.from({ length: 20 }, (_, index) => session(`ses_${index}`, 100 - index));
    service.replaceDirectory({ directory: '/repo', sessions, cursor: 80, hasMore: true, now: 1000 });

    expect(service.upsertAndReportChange(session('ses_old', 1), 2000, { preserveActivity: true })).toBe(false);

    const snapshot = service.snapshot().directories[0];
    expect(snapshot.lastAccessedAt).toBe(1000);
    expect(snapshot.sessions).toHaveLength(20);
    expect(snapshot.sessions.some((item) => item.id === 'ses_old')).toBe(false);
    service.close();
  });

  it('stores the latest session status transition independently from ordering', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({ directory: '/repo', sessions: [session('ses_a', 10)], cursor: null, hasMore: false });

    expect(service.updateStatus('ses_a', 'busy', 20)).toBe(true);
    expect(service.updateStatus('ses_a', 'idle', 10)).toBe(false);

    const stored = service.snapshot().directories[0].sessions[0];
    expect(stored.metadata.yuri.sessionStatus).toEqual({ type: 'busy', changedAt: 20 });
    expect(stored.metadata.yuri.titleRefresh.activityUpdatedAt).toBe(10);
    service.close();
  });

  it('persists child-session membership and clears the parent flag when the final child is removed', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({ directory: '/repo', sessions: [session('ses_parent', 10)], cursor: null, hasMore: false });

    service.upsert({ ...session('ses_child', 11), parentID: 'ses_parent' });
    expect(service.snapshot().directories[0].sessions[0]).toMatchObject({ id: 'ses_parent', hasChildren: true });

    service.remove('ses_child');
    expect(service.snapshot().directories[0].sessions[0]).not.toHaveProperty('hasChildren');
    service.close();
  });

  it('reports repeated child membership as unchanged', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({ directory: '/repo', sessions: [session('ses_parent', 10)], cursor: null, hasMore: false, now: 1000 });
    const child = { ...session('ses_child', 11), parentID: 'ses_parent' };

    expect(service.upsertAndReportChange(child, 2000, { preserveActivity: true })).toBe(true);
    expect(service.upsertAndReportChange(child, 3000, { preserveActivity: true })).toBe(false);
    expect(service.snapshot().directories[0].lastAccessedAt).toBe(2000);
    service.close();
  });

  it('reconciles persisted child membership from an authoritative child list', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({ directory: '/repo', sessions: [session('ses_parent', 10)], cursor: null, hasMore: false });

    service.replaceChildSessions('/repo', 'ses_parent', [session('ses_child', 11)]);
    expect(service.snapshot().directories[0].sessions[0]).toMatchObject({ id: 'ses_parent', hasChildren: true });

    service.replaceChildSessions('/repo', 'ses_parent', []);
    expect(service.snapshot().directories[0].sessions[0]).not.toHaveProperty('hasChildren');
    service.close();
  });

  it('tracks incremental writes without advancing the last full reconciliation', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({
      directory: '/repo',
      sessions: [session('ses_a', 10)],
      cursor: 8,
      hasMore: true,
      now: 1000,
    });
    service.replaceDirectory({
      directory: '/repo',
      sessions: [session('ses_a', 10), session('ses_b', 11)],
      cursor: 8,
      hasMore: true,
      fullSync: false,
      now: 2000,
    });

    expect(service.snapshot().directories[0]).toMatchObject({
      lastSyncedAt: 2000,
      lastFullSyncedAt: 1000,
    });
    service.close();
  });

  it('rebuilds an incompatible cache schema instead of migrating it', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({ directory: '/repo', sessions: [session('ses_a', 10)] });
    service.close();

    const dbPath = path.join(tempDirectories[tempDirectories.length - 1], 'session-index.sqlite');
    const Database = createRequire(import.meta.url)('better-sqlite3');
    const db = new Database(dbPath);
    db.prepare("UPDATE session_index_meta SET value = '1' WHERE key = 'schema_version'").run();
    db.close();

    const rebuilt = createSessionIndexService({
      dbPath,
      getRuntimeConfig: () => ({ apiBaseUrl: runtimeRef.value }),
    });
    expect(rebuilt.snapshot().directories).toEqual([]);
    rebuilt.close();
  });

  it('exposes time.pinned in snapshots and clears it on unpin', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({ directory: '/repo', sessions: [session('ses_a', 10)], cursor: null, hasMore: false });

    expect(service.setPinned('ses_a', 55)).toBe(true);
    expect(service.snapshot().directories[0].sessions[0].time).toMatchObject({
      created: 9,
      updated: 10,
      pinned: 55,
    });

    expect(service.clearPinned('ses_a')).toBe(true);
    const { time } = service.snapshot().directories[0].sessions[0];
    expect(time).toMatchObject({
      created: 9,
      updated: 10,
    });
    expect(time.pinned).toBeUndefined();
    service.close();
  });

  describe('settle projection', () => {
    const setup = () => {
      const clock = { value: 1000 * DAY };
      const service = createService({ value: 'http://runtime-a.test' }, { now: () => clock.value });
      return { clock, service };
    };
    const settledOf = (service, id) => service.snapshot().directories
      .flatMap((directory) => directory.sessions).find((item) => item.id === id)?.time.settled;

    it('settles sessions older than the baseline and keeps later ones active until the cooldown', () => {
      const { clock, service } = setup();
      service.replaceDirectory({ directory: '/repo', sessions: [session('old', clock.value - DAY)], cursor: null, hasMore: false });
      expect(settledOf(service, 'old')).toBe(clock.value);

      clock.value += DAY;
      service.upsert(session('fresh', clock.value));
      expect(settledOf(service, 'fresh')).toBeUndefined();

      clock.value += 6 * DAY;
      expect(settledOf(service, 'fresh')).toBeUndefined();
      clock.value += DAY;
      expect(settledOf(service, 'fresh')).toBe(clock.value);
      service.close();
    });

    it('brings an old session back to active when it gets new activity', () => {
      const { clock, service } = setup();
      service.replaceDirectory({ directory: '/repo', sessions: [session('old', clock.value - DAY)], cursor: null, hasMore: false });
      expect(settledOf(service, 'old')).toBeDefined();
      clock.value += DAY;
      service.touchActivity('old', clock.value);
      expect(settledOf(service, 'old')).toBeUndefined();
      service.close();
    });

    it('honors manual settle and un-settle, and clears them on user activity', () => {
      const { clock, service } = setup();
      service.replaceDirectory({ directory: '/repo', sessions: [session('a', clock.value + 10)], cursor: null, hasMore: false });
      expect(settledOf(service, 'a')).toBeUndefined();

      expect(service.setSettled('a')).toBe(true);
      expect(settledOf(service, 'a')).toBe(clock.value);

      clock.value += 30 * DAY;
      expect(service.clearSettled('a')).toBe(true);
      expect(settledOf(service, 'a')).toBeUndefined();
      clock.value += 30 * DAY;
      expect(settledOf(service, 'a')).toBeUndefined();

      expect(service.clearSettleOverride('a')).toBe(true);
      expect(settledOf(service, 'a')).toBeDefined();
      expect(service.clearSettleOverride('a')).toBe(false);
      service.close();
    });

    it('clamps the configured cooldown to 1..90 days', () => {
      const clock = { value: 1000 * DAY };
      let days = 0;
      const service = createService({ value: 'http://runtime-a.test' }, { now: () => clock.value, getSettleAfterDays: () => days });
      service.replaceDirectory({ directory: '/repo', sessions: [session('a', clock.value + 1)], cursor: null, hasMore: false });
      clock.value += 2 * DAY;
      expect(settledOf(service, 'a')).toBeDefined();
      days = 1000;
      expect(settledOf(service, 'a')).toBeUndefined();
      clock.value += 90 * DAY;
      expect(settledOf(service, 'a')).toBeDefined();
      service.close();
    });

    it('never archives, unpins or fabricates archive state, and survives newest-20 eviction', () => {
      const { clock, service } = setup();
      service.replaceDirectory({ directory: '/repo', sessions: [session('a', clock.value + 1)], cursor: null, hasMore: false });
      service.setPinned('a', 5);
      service.setSettled('a');
      const row = service.snapshot().directories[0].sessions[0];
      expect(row.time).toMatchObject({ pinned: 5, settled: clock.value });
      expect(row.time.archived).toBeUndefined();

      const newer = Array.from({ length: 20 }, (_, index) => session(`n${index}`, clock.value + 100 - index));
      service.replaceDirectory({ directory: '/repo', sessions: newer, cursor: null, hasMore: true, now: 3000 });
      expect(service.snapshot().directories[0].sessions.some((item) => item.id === 'a')).toBe(false);
      expect(service.snapshot().pinnedSessionIds).toEqual(['a']);
      service.upsert(session('a', clock.value + 2000));
      const restored = service.snapshot().directories[0].sessions.find((item) => item.id === 'a');
      expect(restored?.time.settled).toBe(clock.value);
      service.close();
    });

    it('drops the override when the session is removed', () => {
      const { clock, service } = setup();
      service.replaceDirectory({ directory: '/repo', sessions: [session('a', clock.value + 1)], cursor: null, hasMore: false });
      service.setSettled('a');
      service.remove('a');
      service.upsert(session('a', clock.value + 5));
      expect(settledOf(service, 'a')).toBeUndefined();
      service.close();
    });

    it('keeps the baseline across reopen so old sessions do not reset', () => {
      const clock = { value: 1000 * DAY };
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-session-index-'));
      tempDirectories.push(directory);
      const open = () => createSessionIndexService({
        dbPath: path.join(directory, 'session-index.sqlite'),
        getRuntimeConfig: () => ({ apiBaseUrl: 'http://runtime-a.test' }),
        now: () => clock.value,
      });
      const first = open();
      first.replaceDirectory({ directory: '/repo', sessions: [session('a', clock.value - 1)], cursor: null, hasMore: false });
      first.snapshot();
      first.close();
      clock.value += DAY;
      const second = open();
      second.upsert(session('b', clock.value));
      expect(settledOf(second, 'a')).toBe(1000 * DAY);
      expect(settledOf(second, 'b')).toBeUndefined();
      second.close();
    });
  });

  it('rescues pinned_at across replaceDirectory rebuilds', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({ directory: '/repo', sessions: [session('ses_a', 10)], cursor: null, hasMore: false });
    expect(service.setPinned('ses_a', 77)).toBe(true);

    service.replaceDirectory({
      directory: '/repo',
      sessions: [session('ses_a', 20)],
      cursor: null,
      hasMore: false,
      now: 2000,
    });

    expect(service.snapshot().directories[0].sessions[0].time).toMatchObject({
      updated: 20,
      pinned: 77,
    });
    service.close();
  });

  it('does not let live upsert overwrite pinned_at', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({ directory: '/repo', sessions: [session('ses_a', 10)], cursor: null, hasMore: false });
    expect(service.setPinned('ses_a', 88)).toBe(true);

    service.upsert(session('ses_a', 30));

    expect(service.snapshot().directories[0].sessions[0].time.pinned).toBe(88);
    service.close();
  });

  it('removes pinned rows when an archived upsert deletes the session', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({ directory: '/repo', sessions: [session('ses_a', 10)], cursor: null, hasMore: false });
    expect(service.setPinned('ses_a', 99)).toBe(true);

    expect(service.upsert({ ...session('ses_a', 11), time: { created: 9, updated: 11, archived: 12 } })).toBe(true);
    expect(service.snapshot().directories[0].sessions).toEqual([]);
    expect(service.snapshot().pinnedSessionIds ?? []).not.toContain('ses_a');
    expect(service.clearPinned('ses_a')).toBe(false);
    service.close();
  });

  it('keeps a pin after the session falls outside the newest-20 rebuild window', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({
      directory: '/repo',
      sessions: [session('ses_pinned', 10)],
      cursor: null,
      hasMore: false,
    });
    expect(service.setPinned('ses_pinned', 42)).toBe(true);

    const newer = Array.from({ length: 20 }, (_, index) => session(`ses_new_${index}`, 200 - index));
    service.replaceDirectory({ directory: '/repo', sessions: newer, cursor: null, hasMore: true, now: 3000 });

    const snapshot = service.snapshot();
    expect(snapshot.directories[0].sessions).toHaveLength(20);
    expect(snapshot.directories[0].sessions.some((item) => item.id === 'ses_pinned')).toBe(false);
    expect(snapshot.pinnedSessionIds).toEqual(['ses_pinned']);
    service.close();
  });

  it('keeps a pin after live upserts evict the pinned summary row', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({
      directory: '/repo',
      sessions: [session('ses_pinned', 10)],
      cursor: null,
      hasMore: false,
    });
    expect(service.setPinned('ses_pinned', 43)).toBe(true);

    for (let index = 0; index < 20; index += 1) {
      service.upsert(session(`ses_new_${index}`, 200 - index));
    }

    const snapshot = service.snapshot();
    expect(snapshot.directories[0].sessions).toHaveLength(20);
    expect(snapshot.directories[0].sessions.some((item) => item.id === 'ses_pinned')).toBe(false);
    expect(snapshot.pinnedSessionIds).toEqual(['ses_pinned']);
    service.close();
  });

  it('backfills session_pin from existing summary pinned_at on open', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    service.replaceDirectory({ directory: '/repo', sessions: [session('ses_a', 10)], cursor: null, hasMore: false });
    expect(service.setPinned('ses_a', 66)).toBe(true);
    service.close();

    const dbPath = path.join(tempDirectories[tempDirectories.length - 1], 'session-index.sqlite');
    const Database = createRequire(import.meta.url)('better-sqlite3');
    const db = new Database(dbPath);
    db.exec('DELETE FROM session_pin');
    db.close();

    const reopened = createSessionIndexService({
      dbPath,
      getRuntimeConfig: () => ({ apiBaseUrl: runtimeRef.value }),
    });
    expect(reopened.snapshot().pinnedSessionIds).toEqual(['ses_a']);
    expect(reopened.snapshot().directories[0].sessions[0].time.pinned).toBe(66);
    reopened.close();
  });

  it('pins a session that is not in the newest-20 index', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    const newest = Array.from({ length: 20 }, (_, index) => session(`ses_${index}`, 100 - index));
    service.replaceDirectory({ directory: '/repo', sessions: newest, cursor: 80, hasMore: true, now: 1000 });

    expect(service.setPinned('ses_old', 55)).toBe(true);
    expect(service.snapshot().pinnedSessionIds).toEqual(['ses_old']);
    expect(service.snapshot().directories[0].sessions.some((item) => item.id === 'ses_old')).toBe(false);

    expect(service.clearPinned('ses_old')).toBe(true);
    expect(service.snapshot().pinnedSessionIds ?? []).toEqual([]);
    service.close();
  });

  it('persists metadata.yuri.worktree across refreshes and projects it in snapshot and lookup', () => {
    const runtimeRef = { value: 'http://runtime-a.test' };
    const service = createService(runtimeRef);
    const worktree = {
      projectId: 'proj-web',
      projectDirectory: '/monorepo/packages/web',
      worktreeRoot: '/worktrees/feat-sidebar',
      path: '/worktrees/feat-sidebar/packages/web',
      branch: 'feat/flat-sidebar',
      name: 'feat-sidebar',
      relativePath: 'packages/web',
    };

    expect(service.upsert({
      id: 'ses_wt',
      directory: '/worktrees/feat-sidebar/packages/web',
      title: 'Worktree session',
      time: { created: 100, updated: 200 },
      metadata: { yuri: { worktree } },
    })).toBe(true);

    // Subsequent light refresh without metadata.yuri.worktree must preserve stored worktree binding.
    service.replaceDirectory({
      directory: '/worktrees/feat-sidebar/packages/web',
      sessions: [{ id: 'ses_wt', title: 'Worktree session updated', time: { created: 100, updated: 300 } }],
      cursor: null,
      hasMore: false,
      now: 1000,
    });

    const snap = service.snapshot();
    const indexedSession = snap.directories[0].sessions[0];
    expect(indexedSession.metadata?.yuri?.worktree).toEqual(worktree);

    const hit = service.findBySessionId('ses_wt');
    expect(hit?.metadata?.yuri?.worktree).toEqual(worktree);
    service.close();
  });

  it('persists metadata.yuri.workspaceId across light directory refreshes and findBySessionId', () => {
    const runtimeRef = { value: 'http://runtime-ws.test' };
    const service = createService(runtimeRef);

    expect(service.upsert({
      id: 'ses_ws',
      directory: '/code/yuri',
      title: 'Workspace session',
      time: { created: 100, updated: 200 },
      metadata: { yuri: { workspaceId: 'ws_combo' } },
    })).toBe(true);

    service.replaceDirectory({
      directory: '/code/yuri',
      sessions: [{ id: 'ses_ws', title: 'Workspace session updated', time: { created: 100, updated: 300 } }],
      cursor: null,
      hasMore: false,
      now: 1000,
    });

    const snap = service.snapshot();
    expect(snap.directories[0].sessions[0].metadata?.yuri?.workspaceId).toBe('ws_combo');
    expect(service.findBySessionId('ses_ws')?.metadata?.yuri?.workspaceId).toBe('ws_combo');
    service.close();
  });

  it('keeps the OpenCode projectID across refreshes and moves, and backfills it for indexed rows', () => {
    const runtimeRef = { value: 'http://runtime-project.test' };
    const service = createService(runtimeRef);

    service.upsert({ id: 'ses_p', projectID: 'oc_tap', directory: '/code/tap', title: 'P', time: { created: 100, updated: 200 } });
    service.replaceDirectory({
      directory: '/code/tap',
      sessions: [{ id: 'ses_p', title: 'P2', time: { created: 100, updated: 300 } }],
      cursor: null, hasMore: false, now: 1000,
    });
    expect(service.snapshot().directories[0].sessions[0].projectID).toBe('oc_tap');

    service.move('ses_p', '/wt/feature', 400, undefined, 'oc_tap');
    const moved = service.snapshot().directories.find((entry) => entry.directory === '/wt/feature');
    expect(moved?.sessions[0]).toMatchObject({ id: 'ses_p', projectID: 'oc_tap' });
    expect(service.findBySessionId('ses_p')?.projectID).toBe('oc_tap');

    service.upsert({ id: 'ses_legacy', directory: '/code/tap', title: 'Legacy', time: { created: 100, updated: 200 } });
    expect(service.commitHistoryPage({
      sessions: [{ id: 'ses_legacy', projectID: 'oc_tap', directory: '/code/tap', title: 'Legacy', time: { created: 100, updated: 200 } }],
      progress: { done: true },
      expectedRuntimeKey: service.getRuntimeKey(),
    })).toBe(true);
    expect(service.findBySessionId('ses_legacy')?.projectID).toBe('oc_tap');
    service.close();
  });
});
