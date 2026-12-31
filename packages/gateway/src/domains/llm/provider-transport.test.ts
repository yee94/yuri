import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { ModelResolver } from '@opencode/core/model-resolver';
import { PluginHooks } from '@opencode/core/plugin/hooks';
import * as compatible from '@opencode/ai/providers/openai-compatible';
import { createProvider, createProviderSlot } from '../swarm/provider/index.ts';
import { startIsolatedProviderLoopbackBridge } from '../../runtime/drivers/shared.ts';
import { generateBridgeResponse } from './bridge-plugin.ts';
import {
  createBridgeHttpTransport,
  createGatewayLlmDelegate,
  createLlmBridgeRuntime,
  generateCleanCompletion,
  LLM_BRIDGE_VERSION,
  LlmGateway,
  makeLlmGatewayLive,
} from './index.ts';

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
    nodeA: { network: makeNet('dev-a', 'inst-a'), replica, dataDir: '/tmp/llm-a' },
    nodeB: { network: makeNet('dev-b', 'inst-b'), replica, dataDir: '/tmp/llm-b' },
  };
}

describe('Y6 ProviderTransport integration in domains/llm', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('intercepts bridge-plugin LLM.generate HTTP transport and streams SSE through Tandem exit', async () => {
    const seen: Array<{ url: string; auth: string | undefined; body: string }> = [];
    const srv = http.createServer((req, res) => {
      if (req.url?.endsWith('/health')) {
        res.writeHead(200);
        res.end('{}');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({
          url: req.url ?? '',
          auth: req.headers.authorization,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'synth-1',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello ' }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'synth-1',
            choices: [{ index: 0, delta: { content: 'from Tandem!' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const { port } = srv.address() as AddressInfo;
    const remoteBase = `http://127.0.0.1:${port}/v1`;

    const { nodeA, nodeB } = makeTwoNodeMesh();
    const provA = createProvider(nodeA, {
      bindings: [
        {
          providerId: 'work',
          baseURL: remoteBase,
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health' },
          resolveAuth: () => ({ secret: 'exit-llm-secret' }),
        },
      ],
    });
    await provA.probe('work');
    const provB = createProvider(nodeB, {
      bindings: [
        {
          providerId: 'work',
          baseURL: 'http://127.0.0.1:1/v1',
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health', timeoutMs: 200 },
        },
      ],
    });
    cleanups.push(() => provA.close(), () => provB.close());

    // Build an official @opencode/ai openai-compatible model pointing at unreachable local address
    const hostModel = compatible.model('synth-1', {
      baseURL: 'http://127.0.0.1:1/v1',
      apiKey: 'local-placeholder',
      provider: 'work',
    });

    const httpTransport = createBridgeHttpTransport(provB);
    const effect = generateBridgeResponse(
      {
        providerID: 'work',
        modelID: 'synth-1',
        messages: [{ role: 'user', content: 'ping' }],
        cacheKey: 'cache-1',
      },
      { httpTransport },
    ).pipe(
      Effect.provideService(ModelResolver.Service, {
        resolve: () => Effect.succeed({ ref: { providerID: 'work', id: 'synth-1' }, model: hostModel }),
      } as any),
      Effect.provideService(PluginHooks.Service, {
        trigger: (_scope: string, _name: string, payload: any) => Effect.succeed(payload),
      } as any),
    ) as Effect.Effect<Awaited<ReturnType<typeof generateBridgeResponse>> extends Effect.Effect<infer A, any, any> ? A : never, any, never>;
    const result = await Effect.runPromise(effect);

    expect(result.text).toBe('Hello from Tandem!');
    expect(result.finishReason).toBe('stop');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('/v1/chat/completions');
    expect(seen[0]!.auth).toBe('Bearer exit-llm-secret');
    expect(provB.traffic()).toHaveLength(1);
    expect(provB.traffic()[0]!.targetInstanceId).toBe('inst-a');
  });

  it('forwards raw streaming SSE provider requests through LlmGateway.forwardProviderRequest without one-shot conversion', async () => {
    const srv = http.createServer((req, res) => {
      if (req.url?.endsWith('/health')) {
        res.writeHead(200);
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"delta":"stream-1"}\n\n');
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
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health' },
        },
      ],
    });
    await provA.probe('work');
    const provB = createProvider(nodeB, {
      bindings: [
        {
          providerId: 'work',
          baseURL: 'http://127.0.0.1:1/v1',
          bindingRevision: 'rev-1',
          credentialVersion: 'cred-1',
          probe: { path: '/health', timeoutMs: 200 },
        },
      ],
    });
    cleanups.push(() => provA.close(), () => provB.close());

    const delegate = createGatewayLlmDelegate({ providerTransport: provB });
    cleanups.push(() => delegate.stop());

    const req = new Request('http://127.0.0.1:1/v1/chat/completions?stream=1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'synth-1', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    const res = await delegate.forwardProviderRequest!('work', req, { purpose: 'chat-stream' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(await res.text()).toContain('stream-1');

    // Also verify LlmGateway Effect service exposes forwardProviderRequest
    const liveLayer = makeLlmGatewayLive({ providerTransport: provB });
    const effectText = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const gw = yield* LlmGateway;
          const r = yield* gw.forwardProviderRequest(
            'work',
            new Request('http://127.0.0.1:1/v1/chat/completions', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ model: 'synth-1', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
            }),
          );
          return yield* Effect.promise(() => r.text());
        }).pipe(Effect.provide(liveLayer)),
      ),
    );
    expect(effectText).toContain('stream-1');
  });

  it('consumes input.providerBridge and YURI_PROVIDER_BRIDGE_URL/TOKEN in bridge-plugin via isolated loopback bridge and falls back cleanly when unmapped', async () => {
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    const remoteSrv = http.createServer((req, res) => {
      if (req.url?.endsWith('/health')) {
        res.writeHead(200);
        res.end('{}');
        return;
      }
      seen.push({ url: req.url ?? '', auth: req.headers.authorization });
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-loopback',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'synth-1',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Via loopback bridge!' }, finish_reason: 'stop' }],
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((resolve) => remoteSrv.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => remoteSrv.close(() => resolve())));
    const { port } = remoteSrv.address() as AddressInfo;

    const { nodeA, nodeB } = makeTwoNodeMesh();
    const provA = createProvider(nodeA, {
      bindings: [
        {
          providerId: 'work',
          baseURL: `http://127.0.0.1:${port}/v1`,
          bindingRevision: 'r1',
          credentialVersion: 'c1',
          probe: { path: '/health' },
          resolveAuth: () => ({ secret: 'loopback-exit-secret' }),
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
    slot.setProvider(provB);

    const hostModel = compatible.model('synth-1', {
      baseURL: 'http://127.0.0.1:1/v1',
      apiKey: 'local-placeholder',
      provider: 'work',
    });

    // 1. End-to-end: generateCleanCompletion (Gateway) -> lazy loopback bridge -> rpc.generate -> bridge-plugin -> Tandem exit A
    const runtime = createLlmBridgeRuntime();
    cleanups.push(() => runtime.stop());
    const rpcClient = {
      plugin: { list: async () => [] },
      rpc: () => ({
        ready: async () => ({ version: LLM_BRIDGE_VERSION }),
        generate: async (rpcInput: any) =>
          Effect.runPromise(
            generateBridgeResponse(rpcInput).pipe(
              Effect.provideService(ModelResolver.Service, {
                resolve: () => Effect.succeed({ ref: { providerID: 'work', id: 'synth-1' }, model: hostModel }),
              } as any),
              Effect.provideService(PluginHooks.Service, {
                trigger: (_scope: string, _name: string, payload: any) => Effect.succeed(payload),
              } as any),
            ) as Effect.Effect<any, any, never>,
          ),
      }),
    };

    const viaRpc = await generateCleanCompletion({
      providerID: 'work',
      modelID: 'synth-1',
      messages: [{ role: 'user', content: 'hello rpc' }],
      cacheKey: 'ck-rpc',
      clientFactory: () => rpcClient,
      ensureBridgeDirectory: async () => '/isolated',
      runtime,
      providerTransport: slot.transport,
    });
    expect(viaRpc.text).toBe('Via loopback bridge!');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('/v1/chat/completions');
    expect(seen[0]!.auth).toBe('Bearer loopback-exit-secret');

    // 2. Managed subprocess env consumer: YURI_PROVIDER_BRIDGE_URL + YURI_PROVIDER_BRIDGE_TOKEN consumed directly by bridge-plugin
    const bridge = await startIsolatedProviderLoopbackBridge(slot.transport);
    cleanups.push(() => bridge.close());
    const prevUrl = process.env.YURI_PROVIDER_BRIDGE_URL;
    const prevToken = process.env.YURI_PROVIDER_BRIDGE_TOKEN;
    process.env.YURI_PROVIDER_BRIDGE_URL = bridge.url;
    process.env.YURI_PROVIDER_BRIDGE_TOKEN = bridge.token;
    try {
      const viaEnv = await Effect.runPromise(
        generateBridgeResponse({
          providerID: 'work',
          modelID: 'synth-1',
          messages: [{ role: 'user', content: 'hello env' }],
          cacheKey: 'ck-env',
        }).pipe(
          Effect.provideService(ModelResolver.Service, {
            resolve: () => Effect.succeed({ ref: { providerID: 'work', id: 'synth-1' }, model: hostModel }),
          } as any),
          Effect.provideService(PluginHooks.Service, {
            trigger: (_scope: string, _name: string, payload: any) => Effect.succeed(payload),
          } as any),
        ) as Effect.Effect<any, any, never>,
      );
      expect(viaEnv.text).toBe('Via loopback bridge!');
      expect(seen).toHaveLength(2);

      // 3. When slot is detached (unmapped), loopback bridge returns 404 x-yuri-provider-bridge: unmapped so native providers fall back cleanly
      slot.setProvider(null);
      const unmappedRes = await fetch(`${bridge.providerBaseUrl('work')}/chat/completions`, {
        method: 'POST',
        headers: { 'x-yuri-bridge-token': bridge.token },
        body: '{}',
      });
      expect(unmappedRes.status).toBe(404);
      expect(unmappedRes.headers.get('x-yuri-provider-bridge')).toBe('unmapped');
    } finally {
      if (prevUrl === undefined) delete process.env.YURI_PROVIDER_BRIDGE_URL;
      else process.env.YURI_PROVIDER_BRIDGE_URL = prevUrl;
      if (prevToken === undefined) delete process.env.YURI_PROVIDER_BRIDGE_TOKEN;
      else process.env.YURI_PROVIDER_BRIDGE_TOKEN = prevToken;
    }
  });
});
