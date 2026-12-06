import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('./magpie-local.js', () => ({ discoverLocalMagpie: async () => ({ urls: [], incomplete: false }) }));
import { configureOpenCodeCredentials } from '../opencode/auth.js';
import { registerQuotaRoutes } from './routes.js';

const servers = [];
async function serve(app) {
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}
afterEach(async () => {
  configureOpenCodeCredentials(null);
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

describe('Magpie host HTTP boundary', () => {
  it('discovers a renamed authenticated gateway on a custom port with a proxy prefix and projects multiple providers', async () => {
    const paths = [];
    const gateway = express();
    gateway.use((req, res, next) => {
      expect(req.headers.authorization).toBe('Bearer test-gateway-key');
      paths.push(req.url); next();
    });
    gateway.get('/proxy/v1', (_req, res) => res.json({ name: 'magpie', apis: ['/v1/magpie/quotas'] }));
    gateway.get('/proxy/v1/magpie/quotas', (_req, res) => res.json({ object: 'list', data: ['claude', 'codex'].map((provider) => ({ provider, name: provider, kind: 'subscription', user: 'account', windows: [{ name: 'daily', used: 40, remaining: 60, resetsAt: '2026-10-19T00:00:00Z' }] })) }));
    const baseURL = `${await serve(gateway)}/proxy/v1`;
    configureOpenCodeCredentials(() => ({
      config: { get: async (input) => {
        expect(input.location.directory).toBe('/project');
        return [{ type: 'document', info: { providers: { renamed: { settings: { baseURL } } } } }];
      } },
      credential: { list: async () => [{ id: 'key', integrationID: 'renamed', active: true, value: { type: 'key', key: 'test-gateway-key' } }] },
    }));
    const app = express(); registerQuotaRoutes(app, { getQuotaProviders: async () => ({}) });
    const response = await fetch(`${await serve(app)}/api/quota/magpie?directory=%2Fproject`);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.sources[0].results.map((r) => r.upstreamProviderId)).toEqual(['claude', 'codex']);
    expect(paths).toEqual(['/proxy/v1', '/proxy/v1/magpie/quotas?kept=1']);
    expect(JSON.stringify(data)).not.toContain('test-gateway-key');
    expect(Object.values(data.sources[0].results[0].usage.windows)[0].resetAt).toBe(Date.parse('2026-10-19T00:00:00Z'));
  });

  it('refreshes a single Magpie provider/account via POST /api/quota/magpie/refresh', async () => {
    const requests = [];
    let agyUsed = 40;
    const gateway = express();
    gateway.use((req, _res, next) => {
      expect(req.headers.authorization).toBe('Bearer test-gateway-key');
      requests.push(`${req.method} ${req.url}`);
      next();
    });
    gateway.get('/proxy/v1', (_req, res) => res.json({ name: 'magpie', apis: ['/v1/magpie/quotas'] }));
    gateway.post('/proxy/v1/magpie/quotas/refresh', (req, res) => {
      if (req.query.provider === 'agy-tui' && req.query.user === 'alice@example.com') agyUsed = 12;
      res.json({ object: 'list', data: [] });
    });
    gateway.get('/proxy/v1/magpie/quotas', (_req, res) => res.json({
      object: 'list',
      data: [
        { provider: 'agy-tui', name: 'Antigravity (agy TUI)', kind: 'subscription', user: 'alice@example.com', windows: [{ name: '5h', used: agyUsed, remaining: 100 - agyUsed }] },
        { provider: 'agy-tui', name: 'Antigravity (agy TUI)', kind: 'subscription', user: 'bob@example.com', windows: [{ name: '5h', used: 70, remaining: 30 }] },
      ],
    }));
    const baseURL = `${await serve(gateway)}/proxy/v1`;
    configureOpenCodeCredentials(() => ({
      config: { get: async () => [{ type: 'document', info: { providers: { renamed: { settings: { baseURL } } } } }] },
      credential: { list: async () => [{ id: 'key', integrationID: 'renamed', active: true, value: { type: 'key', key: 'test-gateway-key' } }] },
    }));
    const app = express();
    registerQuotaRoutes(app, { getQuotaProviders: async () => ({}) });
    const hostUrl = await serve(app);

    const discovered = await (await fetch(`${hostUrl}/api/quota/magpie?directory=%2Fproject`)).json();
    const sourceId = discovered.sources[0].id;
    requests.length = 0;

    const bad = await fetch(`${hostUrl}/api/quota/magpie/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId }),
    });
    expect(bad.status).toBe(400);

    const refreshed = await fetch(`${hostUrl}/api/quota/magpie/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directory: '/project', sourceId, provider: 'agy-tui', user: 'alice@example.com' }),
    });
    expect(refreshed.status).toBe(200);
    const body = await refreshed.json();
    expect(requests).toEqual([
      'GET /proxy/v1',
      'POST /proxy/v1/magpie/quotas/refresh?provider=agy-tui&user=alice%40example.com',
      'GET /proxy/v1/magpie/quotas?kept=1',
    ]);
    expect(body.result.usage.accounts).toHaveLength(1);
    expect(body.result.usage.accounts[0]).toMatchObject({ user: 'alice@example.com' });
    expect(Object.values(body.result.usage.accounts[0].windows)[0].usedPercent).toBe(12);
    expect(JSON.stringify(body)).not.toContain('test-gateway-key');
  });
});
