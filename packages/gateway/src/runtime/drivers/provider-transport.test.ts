import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayConfigLive } from '../../core/config.ts';
import { CanonicalEventBusLive } from '../../core/event-bus.ts';
import { GatewayRouter } from '../../core/router.ts';
import { openSqliteDb, SqliteManagerLive } from '../../core/sqlite.ts';
import { createProvider, createProviderSlot } from '../../domains/swarm/provider/index.ts';
import { makeRuntimeSupervisorLive, registerRuntimeRoutes, RuntimeSupervisor } from '../supervisor.ts';
import { AcpRuntimeDriver } from './acp.ts';
import { createBuiltinEngine } from './builtin-engine.ts';
import { OpenCodeBuiltinDriver } from './opencode-builtin.ts';
import { OpenCodeSharedServiceDriver } from './opencode-shared-service.ts';
import { startIsolatedProviderLoopbackBridge } from './shared.ts';

const noopBus = {
  publish: () => Effect.succeed({}),
  subscribe: () => ({}) as never,
} as never;

function makeTwoNodeMesh() {
  const published = new Map<string, { offer: any; handler: any }>();
  const makeNet = (deviceId: string, instanceId: string) => ({
    self: { issuerId: 'i', accountId: 'a', networkId: 'n', appId: 'yuri', deviceId, instanceId },
    list: (service: string) =>
      [...published.values()].filter((entry) => entry.offer.service === service).map((entry) => entry.offer),
    publish: (service: string, metadata: Record<string, unknown>, handler: any) => {
      const key = `${instanceId}:${service}`;
      published.set(key, {
        offer: { id: key, service, instanceId, deviceId, revision: 'r1', expiresAt: Date.now() + 60_000, metadata },
        handler,
      });
      return () => {
        published.delete(key);
      };
    },
    request: async (eligible: readonly any[], request: Request) => {
      const target = published.get(`${eligible[0].instanceId}:${eligible[0].service}`);
      if (!target) throw Object.assign(new Error('no route'), { transportFailedBeforeDispatch: true });
      return target.handler(request, {
        principal: { issuerId: 'i', accountId: 'a', networkId: 'n', appId: 'yuri', deviceId, instanceId },
        signal: request.signal,
      });
    },
  });
  const replica = {
    get: () => [],
    scan: () => [][Symbol.iterator](),
    write: async () => {},
    vector: () => ({}),
    subscribe: () => () => {},
  };
  return {
    nodeA: { network: makeNet('dev-a', 'inst-a'), replica, dataDir: '/tmp/drv-a' },
    nodeB: { network: makeNet('dev-b', 'inst-b'), replica, dataDir: '/tmp/drv-b' },
  };
}

describe('Y6 ProviderTransport integration in runtime/drivers', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('injects ProviderTransport into builtin-engine TurnContext and routes real SSE streams through Tandem', async () => {
    const srv = http.createServer((req, res) => {
      if (req.url?.endsWith('/health')) {
        res.writeHead(200);
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: hello-builtin\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const { port } = srv.address() as AddressInfo;

    const { nodeA, nodeB } = makeTwoNodeMesh();
    const provA = createProvider(nodeA, {
      bindings: [
        {
          providerId: 'work',
          baseURL: `http://127.0.0.1:${port}/v1`,
          bindingRevision: 'r1',
          credentialVersion: 'c1',
          probe: { path: '/health' },
          resolveAuth: () => ({ secret: 'builtin-exit-key' }),
        },
      ],
    });
    await provA.probe('work');
    const provB = createProvider(nodeB, {
      bindings: [
        {
          providerId: 'work',
          baseURL: 'http://127.0.0.1:1/v1',
          bindingRevision: 'r1',
          credentialVersion: 'c1',
          probe: { path: '/health', timeoutMs: 200 },
        },
      ],
    });
    cleanups.push(() => provA.close(), () => provB.close());

    const db = await openSqliteDb(':memory:');
    let turnResult = '';
    const engine = createBuiltinEngine({
      db,
      bus: noopBus,
      instanceId: 'opencode:builtin',
      version: '2.2.1',
      directory: '/work/demo',
      providerTransport: provB,
      turnExecutor: async (turn) => {
        expect(turn.providerTransport).toBe(provB);
        const res = await turn.providerTransport!.fetch('work', '/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'm', stream: true }),
          signal: turn.signal,
        });
        turnResult = await res.text();
        await turn.emitText(turnResult);
      },
    });
    cleanups.push(async () => {
      await engine.close();
      db.close();
    });

    const created = (await (
      await engine.fetch(
        new Request('http://opencode.internal/api/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ location: { directory: '/work/demo' }, title: 't' }),
        }),
      )
    ).json()) as { data: { id: string } };

    await engine.fetch(
      new Request(`http://opencode.internal/api/session/${created.data.id}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'run' }),
      }),
    );

    // Wait briefly for async turn execution to finish
    await new Promise((r) => setTimeout(r, 80));
    expect(turnResult).toContain('hello-builtin');
    expect(provB.traffic()).toHaveLength(1);
    expect(provB.traffic()[0]!.targetInstanceId).toBe('inst-a');
  });

  it('starts an authenticated loopback-only bridge for isolated managed runtimes and streams SSE without global proxy', async () => {
    let seenAuth: string | undefined;
    const srv = http.createServer((req, res) => {
      if (req.url?.endsWith('/health')) {
        res.writeHead(200);
        res.end('{}');
        return;
      }
      seenAuth = req.headers.authorization;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"chunk":"loopback-sse"}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const { port } = srv.address() as AddressInfo;

    const { nodeA, nodeB } = makeTwoNodeMesh();
    const provA = createProvider(nodeA, {
      bindings: [
        {
          providerId: 'work',
          baseURL: `http://127.0.0.1:${port}/v1`,
          bindingRevision: 'r1',
          credentialVersion: 'c1',
          probe: { path: '/health' },
          resolveAuth: () => ({ secret: 'managed-exit-secret' }),
        },
      ],
    });
    await provA.probe('work');
    const provB = createProvider(nodeB, {
      bindings: [
        {
          providerId: 'work',
          baseURL: 'http://127.0.0.1:1/v1',
          bindingRevision: 'r1',
          credentialVersion: 'c1',
          probe: { path: '/health', timeoutMs: 200 },
        },
      ],
    });
    cleanups.push(() => provA.close(), () => provB.close());

    const bridge = await startIsolatedProviderLoopbackBridge(provB);
    cleanups.push(() => bridge.close());

    expect(bridge.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // Unauthenticated call is rejected with 401
    const unauth = await fetch(`${bridge.providerBaseUrl('work')}/chat/completions`, { method: 'POST', body: '{}' });
    expect(unauth.status).toBe(401);

    // Authenticated call streams SSE through Y6 -> Tandem exit A with A's local secret
    const ok = await fetch(`${bridge.providerBaseUrl('work')}/chat/completions?foo=bar`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bridge.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'm', stream: true }),
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toContain('text/event-stream');
    expect(await ok.text()).toContain('loopback-sse');
    expect(seenAuth).toBe('Bearer managed-exit-secret');
  });

  it('reports explicit capability gaps on non-isolatable shared-service and ACP drivers instead of silently bypassing Y6', async () => {
    const { nodeB } = makeTwoNodeMesh();
    const provB = createProvider(nodeB, { bindings: [] });
    cleanups.push(() => provB.close());

    const db = await openSqliteDb(':memory:');
    cleanups.push(() => db.close());

    const builtinDriver = await Effect.runPromise(
      Effect.scoped(
        OpenCodeBuiltinDriver.make({
          bus: noopBus,
          db,
          version: '2.2.1',
          directory: '/work',
          disableOpenCodeNativeAutomations: true,
          providerTransport: provB,
        }),
      ),
    );
    expect(builtinDriver.providerTransportCapability()).toEqual({
      supported: true,
      mode: 'in-process',
      isolated: true,
    });

    const sharedDriver = await Effect.runPromise(
      Effect.scoped(
        OpenCodeSharedServiceDriver.make({
          bus: noopBus,
          bridgeEvents: false,
          discoverService: async () => undefined,
          ensureService: async () => {
            throw new Error('offline');
          },
          providerTransport: provB,
        }),
      ),
    );
    expect(sharedDriver.providerTransportCapability()).toMatchObject({
      supported: false,
      mode: 'unsupported',
      isolated: false,
      reason: 'shared_external_runtime_not_isolatable',
    });

    const acpDriver = new AcpRuntimeDriver({
      bus: noopBus,
      providerTransport: provB,
    });
    expect(acpDriver.providerTransportCapability()).toMatchObject({
      supported: false,
      mode: 'unsupported',
      isolated: false,
      reason: 'external_cli_transport_not_isolatable',
    });

    const status = await provB.status();
    expect(status.capabilityGaps.map((g) => g.runtimeKind)).toEqual(
      expect.arrayContaining(['opencode-shared-service', 'acp']),
    );
  });

  it('threads RuntimeSupervisorOptions.providerTransport (via ProviderSlot) end-to-end through supervisor routes to builtin TurnExecutor and driver capabilities', async () => {
    const srv = http.createServer((req, res) => {
      if (req.url?.endsWith('/health')) {
        res.writeHead(200);
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: supervisor-routed-sse\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const { port } = srv.address() as AddressInfo;

    const { nodeA, nodeB } = makeTwoNodeMesh();
    const provA = createProvider(nodeA, {
      bindings: [
        {
          providerId: 'work',
          baseURL: `http://127.0.0.1:${port}/v1`,
          bindingRevision: 'r1',
          credentialVersion: 'c1',
          probe: { path: '/health' },
          resolveAuth: () => ({ secret: 'sup-exit-secret' }),
        },
      ],
    });
    await provA.probe('work');
    const provB = createProvider(nodeB, {
      bindings: [
        {
          providerId: 'work',
          baseURL: 'http://127.0.0.1:1/v1',
          bindingRevision: 'r1',
          credentialVersion: 'c1',
          probe: { path: '/health', timeoutMs: 200 },
        },
      ],
    });
    cleanups.push(() => provA.close(), () => provB.close());

    const slot = createProviderSlot();
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yp-supervisor-'));
    cleanups.push(() => fs.rm(tempDir, { recursive: true, force: true }));

    let turnOutput = '';
    const layer = makeRuntimeSupervisorLive({
      reapIntervalMs: 0,
      providerTransport: slot.transport,
      turnExecutor: async (turn) => {
        if (await turn.providerTransport?.hasBinding('work')) {
          const res = await turn.providerTransport!.fetch('work', '/chat/completions', {
            method: 'POST',
            body: JSON.stringify({ model: 'm', stream: true }),
            signal: turn.signal,
          });
          turnOutput = await res.text();
          await turn.emitText(turnOutput);
        } else {
          turnOutput = 'fallback-detached';
          await turn.emitText(turnOutput);
        }
      },
    }).pipe(
      Layer.provideMerge(CanonicalEventBusLive),
      Layer.provideMerge(
        Layer.mergeAll(
          GatewayConfigLive({ dataDir: tempDir, opencodeWorkspaceDir: tempDir, runtime: 'test', opencodeMode: 'builtin' }),
          SqliteManagerLive,
        ),
      ),
    );
    const rt = ManagedRuntime.make(layer);
    cleanups.push(() => rt.dispose());

    const supervisor = await rt.runPromise(Effect.service(RuntimeSupervisor));
    const router = new GatewayRouter();
    registerRuntimeRoutes(router, supervisor);

    // 1. Capabilities endpoint exposes providerTransport capability
    const capRes = await rt.runPromise(
      router.handle(new Request('http://gw.test/api/instances/opencode%3Abuiltin/capabilities')),
    );
    const capBody = (await capRes.json()) as { providerTransport?: { supported: boolean; mode: string } };
    expect(capBody.providerTransport).toEqual({ supported: true, mode: 'in-process', isolated: true });

    // 2. While slot is detached, prompt keeps original fallback behavior
    const created = (await (
      await rt.runPromise(
        router.handle(
          new Request('http://gw.test/api/session', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ location: { directory: tempDir }, title: 'sup' }),
          }),
        ),
      )
    ).json()) as { data: { id: string } };

    await rt.runPromise(
      router.handle(
        new Request(`http://gw.test/api/session/${created.data.id}/prompt`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'before-attach' }),
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 60));
    expect(turnOutput).toBe('fallback-detached');

    // 3. Attach provider -> ACP capability gap buffered at supervisor startup is replayed, and next prompt routes through Tandem exit A!
    slot.setProvider(provB);
    expect((await provB.status()).capabilityGaps.map((g) => g.runtimeKind)).toContain('acp');

    await rt.runPromise(
      router.handle(
        new Request(`http://gw.test/api/session/${created.data.id}/prompt`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'after-attach' }),
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(turnOutput).toContain('supervisor-routed-sse');
    expect(provB.traffic()).toHaveLength(1);
    expect(provB.traffic()[0]!.targetInstanceId).toBe('inst-a');
  });
});
