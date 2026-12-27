import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import type { GatewayConfigData } from '../../core/config.ts';
import { GatewayRouter, isSessionGenerateRequest } from '../../core/router.ts';
import { openSqliteDb } from '../../core/sqlite.ts';
import { createRemoteHostsService, isAllowedRemoteRoute } from './service.ts';

it('allows remote speech execution without granting voice configuration access', () => {
  for (const path of ['/api/voice/settings', '/api/voice/asr-plugins/plugin%3Aexample/driver']) {
    expect(isAllowedRemoteRoute(path, 'GET')).toBe(true);
    expect(isAllowedRemoteRoute(path, 'PUT')).toBe(false);
    expect(isAllowedRemoteRoute(path, 'POST')).toBe(false);
  }
  for (const path of ['/api/voice/session', '/api/tts/speak', '/api/tts/say/speak', '/api/dictation/tts/speak', '/api/stt/transcribe']) {
    expect(isAllowedRemoteRoute(path, 'POST')).toBe(true);
    expect(isAllowedRemoteRoute(path, 'GET')).toBe(false);
  }
  expect(isAllowedRemoteRoute('/api/voice/asr-plugins/plugin%3Aexample/config', 'GET')).toBe(false);
  expect(isAllowedRemoteRoute('/api/voice/asr-plugins/reload', 'POST')).toBe(false);
});

function makeRouter() {
  const router = new GatewayRouter();
  router.use((ctx, next) =>
    next(
      ctx.headers.has('x-test-client')
        ? { ...ctx, auth: { authenticated: true, method: 'bearer' as const, clientId: ctx.headers.get('x-test-client')! } }
        : ctx,
    ),
  );
  return router;
}

async function call(router: GatewayRouter, method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) {
  const response = await Effect.runPromise(
    router.handle(
      new Request(`http://gateway.test${url}`, {
        method,
        headers: { ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      }),
    ),
  );
  const raw = await response.text();
  let data: any = raw;
  try {
    data = JSON.parse(raw);
  } catch {
    // non-JSON body
  }
  return { status: response.status, data };
}

const AUTH = { 'x-test-client': 'client-1' };

describe('remote host catalog discovery and remoteProjectId attachment', () => {
  async function createHarness(read?: (url: URL) => Response | undefined, publishEvent?: Parameters<typeof createRemoteHostsService>[0]['publishEvent']) {
    const db = await openSqliteDb(':memory:');
    const remoteProjects: Array<Record<string, unknown>> = [
      {
        id: 'ws_b052a297109a06270b8f0263b9f010a2',
        path: '/remote/apps/main-app',
        paths: ['/remote/apps/main-app', '/remote/worktrees/exp', '/remote/miniapp/plaza'],
        label: 'Multi Workspace',
      },
      {
        id: 'path_L3JlbW90ZS9yZXBv',
        path: '/remote/repo',
        label: 'Single Repo',
      },
    ];
    const requests: Array<{ method: string; pathname: string; body?: unknown }> = [];
    const fetchImpl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? JSON.parse(init.body)
        : init?.body instanceof ArrayBuffer && init.body.byteLength ? JSON.parse(new TextDecoder().decode(init.body)) : undefined;
      requests.push({ method, pathname: url.pathname, body });
      const override = read?.(url);
      if (override) return override;

      if (url.pathname === '/api/hosts/capabilities') {
        return new Response(
          JSON.stringify({ protocol: 1, remoteProjects: true, instanceId: 'inst-remote-1', version: '0.4.6' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/projects' && method === 'GET') {
        return new Response(JSON.stringify({ projects: remoteProjects }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === '/api/projects' && method === 'POST') {
        const created = Array.isArray(body?.paths)
          ? { id: `ws_${body.workspaceRequestId ?? 'generated1234567890abcdef12345678'}`, path: body.paths[0], paths: body.paths, label: body.label }
          : { id: `path_${Buffer.from(String(body?.path ?? '')).toString('base64url')}`, path: body?.path, ...(body?.label ? { label: body.label } : {}) };
        remoteProjects.push(created);
        return new Response(JSON.stringify({ project: created, created: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === '/api/event') {
        return new Response('', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const service = createRemoteHostsService({
      config: {
        runtime: 'test',
        remoteHostsAdapter: {
          listHosts: () => [{ id: 'h1', name: 'Remote Mac', source: 'relay', baseUrl: 'http://remote.test', token: 'tok' }],
        },
      } as unknown as GatewayConfigData,
      db,
      fetchImpl,
      publishEvent,
    });
    const router = makeRouter();
    service.register(router);
    return { db, service, router, requests };
  }

  it('refreshes linked project artwork on remote events, retaining it through failed reads and respecting removal', async () => {
    let events!: ReadableStreamDefaultController<Uint8Array>;
    const id = 'path_L3JlbW90ZS9yZXBv';
    const project = { id, path: '/remote/repo', label: 'Repo' };
    const image = { mime: 'image/png', updatedAt: 42, source: 'custom' };
    let appearance: Record<string, unknown> | null = {};
    const { service, db, requests } = await createHarness(url => {
      if (url.pathname === '/api/yuri/events') return new Response(new ReadableStream<Uint8Array>({ start(c) { events = c; } }));
      if (url.pathname === '/api/projects') return appearance ? Response.json({ projects: [{ ...project, ...appearance }] }) : new Response(null, { status: 503 });
    }, () => {});
    const tip = () => events.enqueue(new TextEncoder().encode('data: {"type":"yuri:project-order-changed"}\n\n'));
    try {
      const linked = await service.registerProject('h1', { remoteProjectId: id });
      await vi.waitFor(() => expect(events).toBeDefined());
      appearance = { iconImage: image, color: 'primary', icon: 'rocket', iconBackground: '#123456' };
      tip();
      await vi.waitFor(async () => expect((await service.list()).projects[0]).toMatchObject({ ...appearance, id: linked.project.id }));
      const reads = () => requests.filter(r => r.pathname === '/api/projects').length;
      const before = reads();
      appearance = null;
      tip();
      await vi.waitFor(() => expect(reads()).toBeGreaterThan(before));
      expect((await service.list()).projects[0]).toMatchObject({ iconImage: image });
      appearance = {};
      tip();
      await vi.waitFor(async () => expect((await service.list()).projects[0]).not.toHaveProperty('iconImage'));
      expect((await service.list()).projects[0]).toMatchObject({ id: linked.project.id, label: 'Repo', remoteProjectId: id });
    } finally { events?.close(); service.close(); db.close(); }
  });

  it('forwards BTW to the pinned session once and rejects retired scope generations', async () => {
    const path = '/api/session/s/generate', endpoint = `/api/hosts/h1${path}`;
    expect(isSessionGenerateRequest('POST', endpoint)).toBe(true);
    expect(isSessionGenerateRequest('GET', endpoint)).toBe(false);
    expect(isSessionGenerateRequest('POST', `/api/hosts/h2${endpoint}`)).toBe(false);
    const { db, service, router, requests } = await createHarness(url => {
      if (url.pathname === path) return Response.json({ data: { text: 'Remote answer' } });
    });
    try {
      const { data } = await call(router, 'POST', '/api/hosts/h1/connect', undefined, AUTH);
      const headers = { ...AUTH, 'x-yuri-target-instance': data.host.instanceId, 'x-yuri-target-scope-generation': data.host.scopeGeneration };
      const body = { prompt: 'Question' };
      expect(await call(router, 'POST', endpoint, body, headers)).toMatchObject({ status: 200, data: { data: { text: 'Remote answer' } } });
      expect((await call(router, 'POST', endpoint, body, { ...headers, 'x-yuri-target-scope-generation': 'retired' })).status).toBe(409);
      expect(requests.filter(r => r.pathname === path)).toEqual([{ pathname: path, method: 'POST', body }]);
    } finally { service.close(); db.close(); }
  });

  it('forwards search and speech to the pinned instance and rejects retired voice scopes before dispatch', async () => {
    const { db, service, router, requests } = await createHarness(url => {
      if (url.pathname === '/api/voice/settings') return Response.json({ dictationEnabled: true });
      if (url.pathname === '/api/voice/session') return Response.json({ kind: 'tts' });
      if (url.pathname === '/api/yuri/content-search') return Response.json({ query: url.searchParams.get('q') });
    });
    try {
      const { data } = await call(router, 'POST', '/api/hosts/h1/connect', undefined, AUTH);
      const headers = { ...AUTH, 'x-yuri-target-instance': data.host.instanceId, 'x-yuri-target-scope-generation': data.host.scopeGeneration };
      expect(await call(router, 'GET', '/api/hosts/h1/api/yuri/content-search?q=needle', undefined, headers)).toMatchObject({ status: 200, data: { query: 'needle' } });
      expect(await call(router, 'GET', '/api/hosts/h1/api/voice/settings', undefined, headers)).toMatchObject({ status: 200, data: { dictationEnabled: true } });
      expect((await call(router, 'POST', '/api/hosts/h1/api/voice/session', { kind: 'tts' }, headers)).status).toBe(200);
      expect((await call(router, 'POST', '/api/hosts/h1/api/voice/session', { kind: 'tts' }, { ...headers, 'x-yuri-target-scope-generation': 'retired' })).status).toBe(409);
      expect((await call(router, 'PUT', '/api/hosts/h1/api/voice/settings', {}, headers)).status).toBe(403);
      for (const path of ['plugin', 'plugin/gui', 'fs/read', 'fs/list', 'fs/find', 'rpc/preview/read']) {
        const method = path.startsWith('rpc/') ? 'POST' : 'GET';
        expect((await call(router, method, `/api/hosts/h1/api/${path}`, undefined, { ...headers, 'x-yuri-target-scope-generation': 'retired' })).status).toBe(409);
      }
      expect(requests.filter(r => r.pathname.startsWith('/api/voice/'))).toHaveLength(2);
    } finally { service.close(); db.close(); }
  });

  it('keeps a live generation on failed summary reads and revalidates index and organization separately', async () => {
    const tag = 'a'.repeat(32);
    let failed = true, unread = 1;
    const tags: (string | null)[] = [];
    const { db, service, router, requests } = await createHarness(url => {
      if (url.pathname === '/api/yuri/session-index') {
        if (failed) throw new Error('temporary failure');
        tags.push(url.searchParams.get('contentTag'));
        return Response.json({ available: true, contentTag: tag, ...(tags.at(-1) === tag ? { unchanged: true } : {
          directories: [{ directory: '/a', sessions: [{ id: 's' }] }], pinnedSessionIds: ['s'], revision: 2,
        }) });
      }
      if (url.pathname.endsWith('/session-unread')) return Response.json({ sessions: { s: { unreadCount: unread } } });
      if (url.pathname.endsWith('/order')) return Response.json({ sessionOrderByScope: {}, sessionOrderActivityByScope: {} });
      if (url.pathname.endsWith('/session-folders')) return Response.json({ foldersMap: {}, collapsedFolderIds: [] });
    });
    const summary = async (suffix = '') => (await call(router, 'GET', `/api/hosts/h1/summaries${suffix}`, undefined, AUTH)).data;
    const now = vi.spyOn(Date, 'now');
    try {
      const start = Date.now();
      const { data } = await call(router, 'POST', '/api/hosts/h1/connect', undefined, AUTH);
      for (let i = 0; i < 4; i++) expect((await summary()).directories).toBeUndefined();
      expect((await service.list()).hosts[0]?.generation).toBe(data.host.generation);
      failed = false;
      const first = await summary();
      expect(first.summaryTag).toMatch(/^[a-f0-9]{32}$/);
      const query = `?summaryTag=${first.summaryTag}`;
      now.mockReturnValue(start + 3000);
      expect(await summary(query)).toMatchObject({ unchanged: true, summaryTag: first.summaryTag });
      now.mockReturnValue(start + 6000);
      unread++;
      const updated = await summary(query);
      expect(updated.directories).toEqual(first.directories);
      expect(updated.unread.sessions.s.unreadCount).toBe(2);
      expect(tags).toEqual([null, tag, tag]);
      expect(requests.filter(r => r.pathname.endsWith('/capabilities'))).toHaveLength(1);
    } finally { now.mockRestore(); service.close(); db.close(); }
  });

  it('does not auto-connect again when capabilities succeed but the host event stream rejects authorization', async () => {
    let rejected = true;
    const { db, service, router, requests } = await createHarness(url => {
      if (url.pathname === '/api/yuri/events') return rejected ? new Response(null, { status: 403 }) : new Response('');
    }, () => {});
    const connect = () => call(router, 'POST', '/api/hosts/h1/connect', undefined, AUTH);
    try {
      await service.registerProject('h1', { remoteProjectId: 'path_L3JlbW90ZS9yZXBv' }, { instanceId: 'inst-remote-1' });
      await vi.waitFor(async () => expect((await service.list()).hosts[0]?.state).toBe('unauthorized'));
      for (let i = 0; i < 4; i++) {
        if ((await service.list()).hosts[0]?.state === 'idle') await connect();
      }
      expect(requests.filter(r => r.pathname === '/api/hosts/capabilities')).toHaveLength(1);
      rejected = false;
      expect((await connect()).data.host.state).toBe('connected');
      expect(requests.filter(r => r.pathname === '/api/yuri/events')).toHaveLength(2);
    } finally { service.close(); db.close(); }
  });

  it('retires an unauthorized generation even when the failing request is a background read', async () => {
    const { db, service, router } = await createHarness(url => {
      if (url.pathname === '/api/yuri/session-index') return new Response(null, { status: 401 });
    });
    try {
      const { data } = await call(router, 'POST', '/api/hosts/h1/connect', undefined, AUTH);
      expect(data.host.generation).toBeTruthy();
      const response = await call(router, 'GET', '/api/hosts/h1/summaries', undefined, AUTH);
      expect(response.data.stale).toBe(true);
      expect(response.data.directories).toBeUndefined();
      expect((await service.list()).hosts[0]?.generation).toBeUndefined();
      expect((await service.list()).hosts[0]?.state).toBe('unauthorized');
    } finally { service.close(); db.close(); }
  });

  it('lists existing remote host projects and attaches a multi-path workspace by remoteProjectId without POSTing to the remote Host', async () => {
    const { service, router, requests } = await createHarness();

    const before = await call(router, 'GET', '/api/hosts/h1/remote-projects', undefined, AUTH);
    expect(before.status).toBe(200);
    expect(before.data.target).toEqual({ hubId: service.hubId, hostId: 'h1', instanceId: 'inst-remote-1' });
    expect(before.data.projects).toEqual([
      {
        remoteProjectId: 'ws_b052a297109a06270b8f0263b9f010a2',
        path: '/remote/apps/main-app',
        paths: ['/remote/apps/main-app', '/remote/worktrees/exp', '/remote/miniapp/plaza'],
        label: 'Multi Workspace',
        alreadyAdded: false,
      },
      {
        remoteProjectId: 'path_L3JlbW90ZS9yZXBv',
        path: '/remote/repo',
        label: 'Single Repo',
        alreadyAdded: false,
      },
    ]);

    const attached = await call(
      router,
      'POST',
      '/api/hosts/h1/projects',
      { remoteProjectId: 'ws_b052a297109a06270b8f0263b9f010a2' },
      { ...AUTH, 'x-yuri-target-instance': 'inst-remote-1' },
    );
    expect(attached.status).toBe(200);
    expect(attached.data.created).toBe(true);
    expect(attached.data.project).toMatchObject({
      hostId: 'h1',
      remoteProjectId: 'ws_b052a297109a06270b8f0263b9f010a2',
      path: '/remote/apps/main-app',
      paths: ['/remote/apps/main-app', '/remote/worktrees/exp', '/remote/miniapp/plaza'],
      label: 'Multi Workspace',
      remoteState: 'ok',
    });

    // Never created a duplicate project on the remote Host
    expect(requests.filter((req) => req.pathname === '/api/projects' && req.method === 'POST')).toHaveLength(0);

    // Idempotent re-attach preserves Hub project ID and returns created=false
    const reattached = await service.registerProject(
      'h1',
      { remoteProjectId: 'ws_b052a297109a06270b8f0263b9f010a2' },
      { instanceId: 'inst-remote-1' },
    );
    expect(reattached.created).toBe(false);
    expect(reattached.project.id).toBe(attached.data.project.id);

    const after = await service.listRemoteProjects('h1', { instanceId: 'inst-remote-1' });
    expect(after.projects[0]).toMatchObject({
      remoteProjectId: 'ws_b052a297109a06270b8f0263b9f010a2',
      alreadyAdded: true,
      hubProjectId: attached.data.project.id,
    });
    expect(after.projects[1]?.alreadyAdded).toBe(false);

    service.close();
  });

  it('returns 404 project_not_found for an unknown remoteProjectId and 400 validation_error for conflicting inputs', async () => {
    const { service, router, requests } = await createHarness();

    const missing = await call(
      router,
      'POST',
      '/api/hosts/h1/projects',
      { remoteProjectId: 'ws_does_not_exist' },
      AUTH,
    );
    expect(missing.status).toBe(404);
    expect(missing.data.code).toBe('project_not_found');

    const conflict = await call(
      router,
      'POST',
      '/api/hosts/h1/projects',
      { remoteProjectId: 'ws_b052a297109a06270b8f0263b9f010a2', path: '/remote/apps/main-app' },
      AUTH,
    );
    expect(conflict.status).toBe(400);
    expect(conflict.data.code).toBe('validation_error');
    expect(requests.filter((req) => req.pathname === '/api/projects' && req.method === 'POST')).toHaveLength(0);

    service.close();
  });

  it('supports creating a new multi-path workspace via service.registerProject({ paths, label })', async () => {
    const { service, requests } = await createHarness();

    const created = await service.registerProject(
      'h1',
      { paths: ['/remote/a', '/remote/b'], label: 'New Remote WS' },
      { instanceId: 'inst-remote-1' },
    );
    expect(created.created).toBe(true);
    expect(created.project).toMatchObject({
      path: '/remote/a',
      paths: ['/remote/a', '/remote/b'],
      label: 'New Remote WS',
    });
    expect(requests.filter((req) => req.pathname === '/api/projects' && req.method === 'POST')).toHaveLength(1);

    service.close();
  });
});
