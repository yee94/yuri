import { describe, expect, it, vi } from 'vitest';

import { registerSessionIndexRoutes } from './routes.js';

const registry = () => {
  const routes = new Map();
  return {
    app: {
      get: (path, handler) => routes.set(`GET ${path}`, handler),
      put: (path, handler) => routes.set(`PUT ${path}`, handler),
      post: (path, handler) => routes.set(`POST ${path}`, handler),
      delete: (path, handler) => routes.set(`DELETE ${path}`, handler),
    },
    route: (method, path) => routes.get(`${method} ${path}`),
  };
};

const response = () => ({
  statusCode: 200,
  body: undefined,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
  end() { return this; },
});

describe('session index routes', () => {
  it('projects Antigravity rows on startup and exact lookup while keeping the OpenCode cursor', async () => {
    const { app, route } = registry();
    const agy = { id: `agy_${'a'.repeat(32)}`, directory: '/repo', title: 'Antigravity', time: { updated: 40 } };
    const standalone = { ...agy, id: `agy_${'b'.repeat(32)}`, directory: '/other' };
    const existing = { directory: '/repo', sessions: [{ id: 'ses_open' }], cursor: 5, hasMore: true };
    const snapshot = { revision: 10, directories: [existing] };
    const findBySessionId = vi.fn();
    const replaceDirectory = vi.fn();
    const older = Array.from({ length: 20 }, (_, index) => ({
      ...agy, id: `agy_${index.toString(16).padStart(32, '0')}`, time: { updated: 39 - index },
    }));
    const runtime = {
      listSummaries: vi.fn(() => [agy, ...older, standalone]),
      getIndexRevision: () => 2,
      getSummary: (id) => id === agy.id ? agy : null,
    };
    registerSessionIndexRoutes(app, {
      sessionIndexService: { snapshot: () => snapshot, findBySessionId, replaceDirectory },
      sessionIndexSyncRuntime: { enqueue: () => snapshot, snapshot: () => snapshot },
      antigravityRuntime: runtime,
    });

    for (const [method, suffix] of [['GET', ''], ['POST', '/sync']]) {
      const res = response();
      await route(method, `/api/yuri/session-index${suffix}`)({}, res);
      expect(res.body.antigravityIndex).toBe(true);
      expect(res.body.antigravityRevision).toBe(2);
      expect(res.body.directories).toEqual([
        { ...existing, sessions: [existing.sessions[0], agy, ...older.slice(0, 19)], antigravityCursor: expect.any(String) },
        expect.objectContaining({ directory: '/other', cursor: null, hasMore: false, sessions: [standalone] }),
      ]);
    }
    const hit = response();
    await route('GET', '/api/yuri/session-index/session/:sessionId')({ params: { sessionId: agy.id } }, hit);
    expect(hit.body.session).toEqual(agy);
    expect(findBySessionId).not.toHaveBeenCalled();

    const write = response();
    route('PUT', '/api/yuri/session-index/directory')({ body: { ...existing, sessions: [agy, ...existing.sessions] } }, write);
    expect(replaceDirectory).toHaveBeenCalledWith(existing);
    expect(write.statusCode).toBe(204);

    runtime.listSummaries.mockImplementationOnce(() => { throw new Error('ACP DB unavailable'); });
    const partial = response();
    await route('GET', '/api/yuri/session-index')({}, partial);
    expect(partial.body).toEqual({ available: true, ...snapshot });
  });

  it('returns deterministic unsupported state outside Electron', async () => {
    const { app, route } = registry();
    registerSessionIndexRoutes(app, { sessionIndexService: null });
    const res = response();

    await route('GET', '/api/yuri/session-index')({}, res);

    expect(res.statusCode).toBe(501);
    expect(res.body).toMatchObject({ error: expect.stringContaining('unavailable') });
  });

  it('returns an Electron snapshot through the Yuri route', async () => {
    const { app, route } = registry();
    const sessionIndexService = { snapshot: () => ({ directories: [{ directory: '/repo', sessions: [] }] }) };
    registerSessionIndexRoutes(app, { sessionIndexService });
    const res = response();

    await route('GET', '/api/yuri/session-index')({}, res);

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ available: true, directories: [{ directory: '/repo', sessions: [] }] });
  });

  it('writes a batch of directory snapshots in one request', () => {
    const { app, route } = registry();
    const replaceDirectories = vi.fn();
    registerSessionIndexRoutes(app, {
      sessionIndexService: {
        snapshot: () => ({ directories: [] }),
        replaceDirectories,
      },
    });
    const res = response();
    const directories = [{ directory: '/repo', sessions: [], cursor: null, hasMore: false }];

    route('PUT', '/api/yuri/session-index/snapshot')({ body: { directories } }, res);

    expect(res.statusCode).toBe(204);
    expect(replaceDirectories).toHaveBeenCalledWith(directories);
  });

  it('starts server-side sync without issuing project requests from the UI', () => {
    const { app, route } = registry();
    const enqueue = vi.fn(() => ({ revision: 1, sync: { active: true }, directories: [] }));
    registerSessionIndexRoutes(app, {
      sessionIndexService: { snapshot: () => ({ directories: [] }) },
      sessionIndexSyncRuntime: { enqueue, snapshot: () => ({ revision: 0, directories: [] }) },
    });
    const res = response();

    route('POST', '/api/yuri/session-index/sync')({ body: { directories: ['/repo/a', '/repo/b'] } }, res);

    expect(res.statusCode).toBe(202);
    expect(enqueue).toHaveBeenCalledWith(['/repo/a', '/repo/b']);
    expect(res.body).toMatchObject({ revision: 1, sync: { active: true } });
    route('POST', '/api/yuri/session-index/sync')({ body: { startup: true, directories: ['/ignored'] } }, res);
    expect(enqueue).toHaveBeenLastCalledWith([], { startup: true });
  });

  it('does not register a long-poll changes route', () => {
    const { app, route } = registry();
    registerSessionIndexRoutes(app, {
      sessionIndexService: { snapshot: () => ({ directories: [] }) },
      sessionIndexSyncRuntime: { snapshot: () => ({ revision: 2, directories: [] }) },
    });

    expect(route('GET', '/api/yuri/session-index/changes')).toBeUndefined();
  });

  it('looks up a session by id for deep links', async () => {
    const { app, route } = registry();
    const findBySessionId = vi.fn(() => ({
      id: 'ses_abc',
      directory: '/repo/work',
      title: 'Hello',
    }));
    registerSessionIndexRoutes(app, {
      sessionIndexService: {
        snapshot: () => ({ directories: [] }),
        findBySessionId,
      },
    });
    const res = response();

    await route('GET', '/api/yuri/session-index/session/:sessionId')(
      { params: { sessionId: 'ses_abc' } },
      res,
    );

    expect(findBySessionId).toHaveBeenCalledWith('ses_abc');
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      available: true,
      session: { id: 'ses_abc', directory: '/repo/work', title: 'Hello' },
    });
  });

  it('returns 404 when session id is unknown', async () => {
    const { app, route } = registry();
    registerSessionIndexRoutes(app, {
      sessionIndexService: {
        snapshot: () => ({ directories: [] }),
        findBySessionId: () => null,
      },
    });
    const res = response();

    await route('GET', '/api/yuri/session-index/session/:sessionId')(
      { params: { sessionId: 'ses_missing' } },
      res,
    );

    expect(res.statusCode).toBe(404);
    expect(res.body).toMatchObject({ error: 'session_not_found' });
  });

  it('pins a session and publishes a session-index change', () => {
    const { app, route } = registry();
    const setPinned = vi.fn(() => true);
    const publishChange = vi.fn();
    registerSessionIndexRoutes(app, {
      sessionIndexService: {
        snapshot: () => ({ directories: [] }),
        setPinned,
      },
      sessionIndexSyncRuntime: { publishChange },
    });
    const res = response();

    route('POST', '/api/yuri/session-index/session/:id/pin')(
      { params: { id: 'ses_abc' } },
      res,
    );

    expect(setPinned).toHaveBeenCalledWith('ses_abc');
    expect(publishChange).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(204);
  });

  it('unpins a session and publishes a session-index change', () => {
    const { app, route } = registry();
    const clearPinned = vi.fn(() => true);
    const publishChange = vi.fn();
    registerSessionIndexRoutes(app, {
      sessionIndexService: {
        snapshot: () => ({ directories: [] }),
        clearPinned,
      },
      sessionIndexSyncRuntime: { publishChange },
    });
    const res = response();

    route('DELETE', '/api/yuri/session-index/session/:id/pin')(
      { params: { id: 'ses_abc' } },
      res,
    );

    expect(clearPinned).toHaveBeenCalledWith('ses_abc');
    expect(publishChange).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(204);
  });

  it('settles and un-settles a session and publishes a session-index change', () => {
    const { app, route } = registry();
    const setSettled = vi.fn(() => true);
    const clearSettled = vi.fn(() => true);
    const publishChange = vi.fn();
    registerSessionIndexRoutes(app, {
      sessionIndexService: { snapshot: () => ({ directories: [] }), setSettled, clearSettled },
      sessionIndexSyncRuntime: { publishChange },
    });

    const settleRes = response();
    route('POST', '/api/yuri/session-index/session/:id/settle')({ params: { id: 'ses_abc' } }, settleRes);
    const unsettleRes = response();
    route('DELETE', '/api/yuri/session-index/session/:id/settle')({ params: { id: 'ses_abc' } }, unsettleRes);

    expect(setSettled).toHaveBeenCalledWith('ses_abc');
    expect(clearSettled).toHaveBeenCalledWith('ses_abc');
    expect(publishChange).toHaveBeenCalledTimes(2);
    expect(settleRes.statusCode).toBe(204);
    expect(unsettleRes.statusCode).toBe(204);
  });

  it('reports settle write failures without publishing a change', () => {
    const { app, route } = registry();
    const publishChange = vi.fn();
    registerSessionIndexRoutes(app, {
      sessionIndexService: {
        snapshot: () => ({ directories: [] }),
        setSettled: () => { throw new Error('disk full'); },
        clearSettled: () => false,
      },
      sessionIndexSyncRuntime: { publishChange },
    });

    const failed = response();
    route('POST', '/api/yuri/session-index/session/:id/settle')({ params: { id: 'ses_abc' } }, failed);
    const missing = response();
    route('DELETE', '/api/yuri/session-index/session/:id/settle')({ params: { id: 'ses_abc' } }, missing);

    expect(failed.statusCode).toBe(500);
    expect(failed.body).toMatchObject({ error: 'disk full' });
    expect(missing.statusCode).toBe(404);
    expect(publishChange).not.toHaveBeenCalled();
  });

  it('returns unsupported settle routes when the index is unavailable', () => {
    const { app, route } = registry();
    registerSessionIndexRoutes(app, { sessionIndexService: null });
    const res = response();
    route('POST', '/api/yuri/session-index/session/:id/settle')({ params: { id: 'ses_abc' } }, res);
    expect(res.statusCode).toBe(501);
  });

  it('returns 404 for pin and unpin when the session is missing', () => {
    const { app, route } = registry();
    const publishChange = vi.fn();
    registerSessionIndexRoutes(app, {
      sessionIndexService: {
        snapshot: () => ({ directories: [] }),
        setPinned: () => false,
        clearPinned: () => false,
      },
      sessionIndexSyncRuntime: { publishChange },
    });

    const pinRes = response();
    route('POST', '/api/yuri/session-index/session/:id/pin')(
      { params: { id: 'ses_missing' } },
      pinRes,
    );
    expect(pinRes.statusCode).toBe(404);
    expect(pinRes.body).toMatchObject({ error: 'session_not_found' });

    const unpinRes = response();
    route('DELETE', '/api/yuri/session-index/session/:id/pin')(
      { params: { id: 'ses_missing' } },
      unpinRes,
    );
    expect(unpinRes.statusCode).toBe(404);
    expect(unpinRes.body).toMatchObject({ error: 'session_not_found' });
    expect(publishChange).not.toHaveBeenCalled();
  });
});
