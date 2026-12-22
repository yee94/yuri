import http from 'node:http';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayConfigLive } from '../../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive } from '../../core/event-bus.ts';
import { SqliteManagerLive } from '../../core/sqlite.ts';
import {
  buildSharedServiceEnv,
  normalizeServiceEndpoint,
  normalizeUpstreamOpenCodeEvent,
  OpenCodeSharedServiceDriver,
  resolveOpenCodeCommand,
  SHARED_SERVICE_INSTANCE_ID,
  sharedServiceRequestHeaders,
} from './opencode-shared-service.ts';

describe('OpenCodeSharedServiceDriver helpers', () => {
  it('lets a fresh desktop service bind an ephemeral port when another profile owns the default', async () => {
    const server = net.createServer();
    const create = vi.spyOn(net, 'createServer').mockReturnValue(server);
    const listen = vi.spyOn(server, 'listen').mockImplementation(() => {
      queueMicrotask(() => server.emit('error', Object.assign(new Error('busy'), { code: 'EADDRINUSE' })));
      return server;
    });
    const configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-service-'));
    vi.stubEnv('XDG_CONFIG_HOME', configHome);
    vi.stubEnv('YURI_RUNTIME', 'desktop');
    try {
      expect(await resolveOpenCodeCommand('cli')).toEqual(['cli', 'serve', '--service', '--port', '0']);
      expect(listen).toHaveBeenCalledWith(28894, '127.0.0.1', expect.any(Function));
      fs.mkdirSync(path.join(configHome, 'opencode'));
      const config = path.join(configHome, 'opencode', 'service.json');
      fs.writeFileSync(config, '{}');
      expect(await resolveOpenCodeCommand('cli')).toEqual(['cli', 'serve', '--service', '--port', '0']);
      fs.writeFileSync(config, JSON.stringify({ port: 40123 }));
      expect(await resolveOpenCodeCommand('cli')).toEqual(['cli', 'serve', '--service']);
      vi.stubEnv('YURI_RUNTIME', 'web');
      expect(await resolveOpenCodeCommand('cli')).toEqual(['cli', 'serve', '--service']);
      expect(create).toHaveBeenCalledTimes(2);
    } finally {
      fs.rmSync(configHome, { recursive: true, force: true });
      create.mockRestore();
      listen.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('normalizes 0.0.0.0 and rejects non-loopback or credentialed registration URLs', () => {
    const local = normalizeServiceEndpoint({
      url: 'http://0.0.0.0:4096',
      auth: { type: 'basic', username: 'opencode', password: 'secret' },
    });
    expect(local).toEqual({
      origin: 'http://127.0.0.1:4096',
      port: 4096,
      endpoint: {
        url: 'http://127.0.0.1:4096',
        auth: { type: 'basic', username: 'opencode', password: 'secret' },
      },
      loopback: true,
    });

    expect(normalizeServiceEndpoint({ url: 'http://10.0.0.5:4096' })).toBeNull();
    expect(normalizeServiceEndpoint({ url: 'http://user:pass@127.0.0.1:4096' })).toBeNull();
    expect(normalizeServiceEndpoint({ url: 'http://10.0.0.5:4096' }, { allowNonLoopback: true })?.loopback).toBe(false);
  });

  it('strips Yuri and private OpenCode secrets from shared-service spawn env', () => {
    const env = buildSharedServiceEnv({
      PATH: '/usr/bin',
      YURI_UI_PASSWORD: 'secret',
      YURI_DEV: '1',
      OPENCODE_SERVER_PASSWORD: 'managed-password',
      OPENCODE_PASSWORD: 'legacy-password',
      HOME: '/Users/tester',
    });
    expect(env.YURI_UI_PASSWORD).toBeUndefined();
    expect(env.YURI_DEV).toBeUndefined();
    expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined();
    expect(env.OPENCODE_PASSWORD).toBeUndefined();
    expect(env.PATH).toContain('/usr/bin');
    expect(env.PATH).toContain('.opencode');
  });

  it('strips client auth and fetch metadata while preserving x-opencode-* headers and injecting Basic auth', () => {
    const headers = sharedServiceRequestHeaders(
      new Headers({
        authorization: 'Bearer yuri-client-token',
        cookie: 'yuri_session=abc',
        'x-yuri-gui-revision': 'rev1',
        'x-forwarded-for': '1.2.3.4',
        'sec-fetch-site': 'cross-site',
        'x-opencode-directory': '/repo/demo',
        'content-type': 'application/json',
      }),
      {
        url: 'http://127.0.0.1:4096',
        auth: { type: 'basic', username: 'opencode', password: 'pw' },
      },
    );
    expect(headers.get('authorization')).toBe(`Basic ${Buffer.from('opencode:pw').toString('base64')}`);
    expect(headers.get('cookie')).toBeNull();
    expect(headers.get('x-yuri-gui-revision')).toBeNull();
    expect(headers.get('x-forwarded-for')).toBeNull();
    expect(headers.get('sec-fetch-site')).toBeNull();
    expect(headers.get('x-opencode-directory')).toBe('/repo/demo');
    expect(headers.get('content-type')).toBe('application/json');
  });

  it('preserves native OpenCode event types and marks high-frequency deltas as non-persistent', () => {
    expect(normalizeUpstreamOpenCodeEvent({ type: 'server.connected', data: {} })).toBeNull();

    const cache = new Map<string, string>();
    expect(normalizeUpstreamOpenCodeEvent({ id: 'evt_checkpoint', type: 'session.compaction.started.1', data: { sessionID: 's', reason: 'auto' } })?.id).toBe('evt_checkpoint');
    expect(normalizeUpstreamOpenCodeEvent({ id: 'evt_shell_01', type: 'session.shell.started.1', data: { sessionID: 's', shell: { id: 'sh_1', command: 'git pull', status: 'running' } } })?.id).toBe('evt_shell_01');
    expect(normalizeUpstreamOpenCodeEvent({ id: 'evt_synth_01', type: 'session.synthetic.1', data: { sessionID: 's', text: 'ctx' } })?.id).toBe('evt_synth_01');
    const started = normalizeUpstreamOpenCodeEvent({
      id: 'evt_1',
      type: 'session.execution.started.1',
      created: 1700000000000,
      location: { directory: '/repo/a' },
      durable: { aggregateID: 'ses_1', seq: 3, version: 1 },
      data: { sessionID: 'ses_1' },
    }, cache);
    expect(started).toMatchObject({
      type: 'session.execution.started',
      instanceId: SHARED_SERVICE_INSTANCE_ID,
      directory: '/repo/a',
      sessionId: 'ses_1',
      persist: true,
      properties: {
        sessionID: 'ses_1',
        location: { directory: '/repo/a' },
        durable: { aggregateID: 'ses_1', seq: 3, version: 1 },
        created: 1700000000000,
      },
    });

    const delta = normalizeUpstreamOpenCodeEvent({
      type: 'session.text.delta.1',
      data: { sessionID: 'ses_1', messageID: 'msg_1', partID: 'p_1', delta: 'hi' },
    }, cache);
    expect(delta?.persist).toBe(false);
    expect(delta?.type).toBe('session.text.delta');
    expect(delta?.directory).toBe('/repo/a');

    const moved = normalizeUpstreamOpenCodeEvent({
      type: 'session.moved.1',
      location: { directory: '/repo/a' },
      data: { sessionID: 'ses_1', location: { directory: '/worktrees/feat' }, projectID: 'proj_1' },
    }, cache);
    expect(moved).toMatchObject({
      type: 'session.moved',
      sessionId: 'ses_1',
      directory: '/worktrees/feat',
      properties: { sessionID: 'ses_1', location: { directory: '/worktrees/feat' }, projectID: 'proj_1' },
    });
    expect(cache.get('ses_1')).toBe('/worktrees/feat');
  });
});

describe('OpenCodeSharedServiceDriver lifecycle', () => {
  const servers: http.Server[] = [];
  const runtimes: Array<{ dispose: () => Promise<void> }> = [];

  afterEach(async () => {
    while (runtimes.length > 0) await runtimes.pop()!.dispose();
    while (servers.length > 0) {
      await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
    }
    vi.restoreAllMocks();
  });

  async function startMockOpenCode(password: string) {
    const sseClients = new Set<http.ServerResponse>();
    const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== expectedAuth) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/api/info') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ version: '2.4.5', pid: process.pid }));
        return;
      }
      if (url.pathname === '/api/event') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'server.connected', data: { stream: 's1' } })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
      if (url.pathname === '/api/session') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: [{ id: 'ses_shared_1' }] }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    servers.push(server);
    const port = (server.address() as { port: number }).port;
    return {
      url: `http://127.0.0.1:${port}`,
      port,
      server,
      emitEvent: (payload: Record<string, unknown>) => {
        const frame = `data: ${JSON.stringify(payload)}\n\n`;
        for (const client of sseClients) client.write(frame);
      },
      sseCount: () => sseClients.size,
      close: () => {
        for (const client of sseClients) client.end();
        sseClients.clear();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  it.each([
    ['ENOENT', 'SHARED_SERVICE_BINARY_NOT_FOUND'],
    ['EACCES', 'SHARED_SERVICE_BINARY_DENIED'],
    ['EPERM', 'SHARED_SERVICE_BINARY_DENIED'],
    ['EINVAL', 'SHARED_SERVICE_UNAVAILABLE'],
  ])('reports startup failure %s without exposing the executable path', async (code, expected) => {
    const runtime = ManagedRuntime.make(CanonicalEventBusLive.pipe(
      Layer.provideMerge(Layer.mergeAll(GatewayConfigLive({ runtime: 'test', eventLogDbPath: ':memory:' }), SqliteManagerLive)),
    ));
    runtimes.push(runtime);
    const error = await runtime.runPromise(Effect.scoped(Effect.gen(function* () {
      const driver = yield* OpenCodeSharedServiceDriver.make({
        bus: yield* Effect.service(CanonicalEventBus), command: ['example'], bridgeEvents: false,
        ensureService: async () => {
          const cause = Object.assign(new Error('private-path'), { code, syscall: 'spawn example' });
          throw new Error('Failed to start server', { cause });
        },
      });
      return yield* Effect.flip(driver.handleRequest({
        id: SHARED_SERVICE_INSTANCE_ID, label: 'OpenCode', driverKind: 'opencode-shared-service',
        scope: { kind: 'local' }, capabilities: driver.capabilities(), idleTtlMs: 0, createdAt: Date.now(),
      }, new Request('http://localhost/api/integration/deepseek'), '/api/integration/deepseek'));
    })));
    expect(error).toMatchObject({ code: expected });
    expect(error.message).not.toContain('private-path');
  });

  it('retries a local managed service bind conflict once and uses the registered port', async () => {
    const runtime = ManagedRuntime.make(CanonicalEventBusLive.pipe(
      Layer.provideMerge(Layer.mergeAll(GatewayConfigLive({ runtime: 'test', eventLogDbPath: ':memory:' }), SqliteManagerLive)),
    ));
    runtimes.push(runtime);
    const commands: (readonly string[] | undefined)[] = [];
    const endpoint = await runtime.runPromise(Effect.scoped(Effect.gen(function* () {
      const driver = yield* OpenCodeSharedServiceDriver.make({
        bus: yield* Effect.service(CanonicalEventBus), bridgeEvents: false,
        resolveBinary: () => 'opencode',
        ensureService: async options => {
          commands.push(options?.command);
          if (commands.length === 1) throw new Error('Server process exited with code 1\nError: Managed service port 49374 on 127.0.0.1 is already in use by another process.');
          return { url: 'http://127.0.0.1:52001' };
        },
      });
      return driver.currentEndpoint();
    })));
    expect(commands).toEqual([['opencode', 'serve', '--service'], ['opencode', 'serve', '--service', '--port', '0']]);
    expect(endpoint?.port).toBe(52001);
  });

  it('bridges upstream SSE events, re-attaches when credentials rotate, and never stops the daemon on dispose', async () => {
    const first = await startMockOpenCode('pw-1');
    const second = await startMockOpenCode('pw-2');
    let active = { url: first.url, auth: { type: 'basic' as const, username: 'opencode', password: 'pw-1' } };

    const core = CanonicalEventBusLive.pipe(
      Layer.provideMerge(Layer.mergeAll(GatewayConfigLive({ runtime: 'test', eventLogDbPath: ':memory:' }), SqliteManagerLive)),
    );
    const runtime = ManagedRuntime.make(core);
    runtimes.push(runtime);
    const bus = await runtime.runPromise(Effect.service(CanonicalEventBus));

    const driver = await runtime.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const d = yield* OpenCodeSharedServiceDriver.make({
            bus,
            discoverService: async () => active,
            ensureService: async () => active,
            reconnectBackoffMs: [20, 50],
          });

          const instance = {
            id: SHARED_SERVICE_INSTANCE_ID,
            label: 'OpenCode',
            driverKind: 'opencode-shared-service' as const,
            scope: { kind: 'local' as const },
            capabilities: d.capabilities(),
            idleTtlMs: 0,
            createdAt: Date.now(),
          };

          const probe = yield* d.probe(instance);
          expect(probe).toEqual({ available: true, ready: true, version: '2.4.5', mode: 'shared-service' });
          expect(d.currentEndpoint()).toEqual({ url: first.url, port: first.port });

          // Wait for SSE bridge subscription on `first`
          yield* Effect.promise(() => vi.waitFor(() => expect(first.sseCount()).toBe(1)));
          first.emitEvent({
            type: 'session.execution.started',
            location: { directory: '/repo/demo' },
            data: { sessionID: 'ses_shared_1' },
          });
          yield* Effect.promise(() =>
            vi.waitFor(async () => {
              const events = await runtime.runPromise(bus.replaySince(0, { limit: 100 }));
              expect(events.some((e) => e.type === 'session.execution.started' && e.sessionId === 'ses_shared_1')).toBe(true);
            }),
          );

          // Simulate external `opencode service restart` rotating port & password:
          active = { url: second.url, auth: { type: 'basic', username: 'opencode', password: 'pw-2' } };
          yield* Effect.promise(() => first.close());

          // Idempotent GET transparently re-ensures and succeeds against `second`.
          const res = yield* d.handleRequest(
            instance,
            new Request('http://gateway.test/api/session'),
            '/api/session',
          );
          expect(res.status).toBe(200);
          expect(d.currentEndpoint()).toEqual({ url: second.url, port: second.port });
          return d;
        }),
      ),
    );

    // Scope closed (simulating Yuri Gateway shutdown): driver detached, but `second` daemon is still alive!
    expect(driver.currentEndpoint()).toBeNull();
    const stillAlive = await fetch(`${second.url}/api/info`, {
      headers: { authorization: `Basic ${Buffer.from('opencode:pw-2').toString('base64')}` },
    });
    expect(stillAlive.status).toBe(200);
  });
});
