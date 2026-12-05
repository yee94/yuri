import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Effect, Schema, Stream } from 'effect';
import { ModelResolver } from '@opencode/core/model-resolver';
import { PluginHooks } from '@opencode/core/plugin/hooks';
import * as compatible from '@opencode/ai/providers/openai-compatible';
import sourceBridge, { generateBridgeResponse as sourceGenerate } from './bridge-plugin.js';

const servers = [];
let bundled;
let bundleDirectory;
beforeAll(async () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  execFileSync('bun', ['run', 'build:llm-bridge'], {
    cwd: path.resolve(directory, '../../..'), stdio: 'pipe',
  });
  bundleDirectory = await mkdtemp(path.join(os.tmpdir(), 'yuri-bridge-test-'));
  const target = path.join(bundleDirectory, 'bridge.mjs');
  await copyFile(path.join(directory, 'bridge-plugin.bundle.js'), target);
  // The plugin must also load in the external Bun service without Yuri's node_modules.
  execFileSync('bun', ['-e', `await import(${JSON.stringify(pathToFileURL(target).href)})`], { cwd: bundleDirectory, stdio: 'pipe' });
  // Newer hosts supply their own Effect module when decoding host protocol schemas.
  const hostModules = path.join(bundleDirectory, 'node_modules');
  const hostEffect = fileURLToPath(import.meta.resolve('effect/package.json'));
  await mkdir(hostModules);
  await symlink(path.dirname(hostEffect), path.join(hostModules, 'effect'), 'junction');
  bundled = await import(/* @vite-ignore */ pathToFileURL(target).href);
}, 30_000);
afterAll(async () => { if (bundleDirectory) await rm(bundleDirectory, { recursive: true, force: true }); });
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } });

async function createFixture(reply, generateBridgeResponse) {
  const requests = [];
  const headers = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    headers.push(req.headers);
    res.setHeader('content-type', 'text/event-stream');
    const delta = { ...reply, ...(reply.tool_calls ? { tool_calls: reply.tool_calls.map((call, index) => ({ ...call, index })) } : {}) };
    res.end(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason: reply.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 80 } } })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const model = { id: 'fixture', providerID: 'fixture', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: `http://127.0.0.1:${server.address().port}/v1` }, capabilities: { input: ['text'], output: ['text'], tools: true }, headers: {}, body: {}, variants: [] };
  const credential = { type: 'key', key: 'fixture-only' };
  const resolve = vi.fn(ref => ModelResolver.withVariant(model, ref.variant).pipe(
    Effect.flatMap(selected => ModelResolver.fromCatalogModel(selected, credential, { loadPackage: () => Effect.succeed(compatible) })),
    Effect.map(runtime => ({ model: runtime, ref })),
  ));
  const trigger = vi.fn((_domain, _name, event) => Effect.succeed(event));
  const runEffect = effect => Effect.runPromise(effect.pipe(
    Effect.provideService(ModelResolver.Service, { resolve }),
    Effect.provideService(PluginHooks.Service, { trigger }),
  ));
  const run = input => runEffect(generateBridgeResponse(input));
  const input = { providerID: 'fixture', modelID: 'fixture', cacheKey: 'lane-a', messages: [{ role: 'system', content: 'Only this system' }, { role: 'user', content: 'Only this user' }] };
  return { input, requests, headers, model, credential, resolve, trigger, run, runEffect };
}

describe.each(['source', 'prebundled'])('external runtime provider bridge (%s)', (mode) => {
  let bridge;
  let generateBridgeResponse;
  beforeAll(() => {
    bridge = mode === 'source' ? sourceBridge : bundled.default;
    generateBridgeResponse = mode === 'source' ? sourceGenerate : bundled.generateBridgeResponse;
  });
  const fixture = reply => createFixture(reply, generateBridgeResponse);
  it('sends only caller context and returns measured usage through the host resolver', async () => {
    const { input, requests, resolve, trigger, run } = await fixture({ role: 'assistant', content: 'summary' });
    expect(await run(input)).toMatchObject({ text: 'summary', toolCalls: [], usage: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 80 } });
    expect(requests[0].messages).toEqual(input.messages);
    expect(resolve).toHaveBeenCalledExactlyOnceWith({ providerID: 'fixture', id: 'fixture' });
    expect(trigger.mock.calls.map(([, name]) => name)).toEqual(['model.request', 'http.request', 'http.response']);
  });

  it('retains native tool calls when the provider has no assistant text', async () => {
    const { input, requests, run } = await fixture({ role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"id":1}' } }] });
    input.tools = [{ name: 'lookup', description: 'Lookup', inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] } }];
    expect(await run(input)).toMatchObject({ text: '', toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { id: 1 } }], finishReason: 'tool-calls' });
    expect(requests[0].tools[0].function.name).toBe('lookup');
  });

  it('rejects model overrides that could inject context', async () => {
    const { input, model, requests, run } = await fixture({ role: 'assistant', content: 'unused' });
    model.body = { messages: [{ role: 'system', content: 'foreign' }] };
    await expect(run(input)).rejects.toMatchObject({ code: 'invalid_model_options' });
    expect(requests).toHaveLength(0);
  });

  it('round-trips native assistant calls and tool results without flattening roles', async () => {
    const { input, requests, run } = await fixture({ role: 'assistant', content: 'verified' });
    input.messages.push(
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', function: { name: 'lookup', arguments: '{"id":1}' } }] },
      { role: 'tool', name: 'lookup', tool_call_id: 'call_1', content: '{"value":"found"}' },
    );
    await run(input);
    expect(requests[0].messages[2]).toMatchObject({ role: 'assistant', tool_calls: [{ id: 'call_1', function: { name: 'lookup', arguments: '{"id":1}' } }] });
    expect(requests[0].messages[3]).toMatchObject({ role: 'tool', tool_call_id: 'call_1', content: '{"value":"found"}' });
  });

  it('accepts host-resolved OAuth and applies refreshed authorization through transport hooks', async () => {
    const { input, credential, trigger, headers, run } = await fixture({ role: 'assistant', content: 'authorized' });
    Object.assign(credential, { type: 'oauth', access: 'fixture-oauth-token' });
    trigger.mockImplementation((_domain, name, event) => Effect.sync(() => {
      if (name === 'model.request') event.headers['session-id'] = event.sessionID;
      if (name === 'http.request') event.request.headers.set('authorization', 'Bearer fixture-refreshed-token');
      return event;
    }));
    expect(await run(input)).toMatchObject({ text: 'authorized' });
    expect(headers[0]).toMatchObject({ authorization: 'Bearer fixture-refreshed-token', 'session-id': expect.stringMatching(/^ses_[0-9a-f]{64}$/) });
  });

  it('forwards provider and variant selection without a Yuri package allowlist', async () => {
    const { input, model, resolve, run } = await fixture({ role: 'assistant', content: 'variant' });
    model.variants = [{ id: 'custom', body: { temperature: 0.2 } }];
    await run({ ...input, providerID: 'custom-provider', variant: 'custom' });
    expect(resolve).toHaveBeenCalledExactlyOnceWith({ providerID: 'custom-provider', id: 'fixture', variant: 'custom' });
  });

  it('preserves replacement HTTP request bodies from provider hooks', async () => {
    const { input, trigger, requests, run } = await fixture({ role: 'assistant', content: 'adapted' });
    trigger.mockImplementation((_domain, name, event) => name === 'http.request'
      ? Effect.tryPromise(async () => { const body = await event.request.clone().json(); event.request = new Request(event.request, { body: JSON.stringify({ ...body, provider_marker: true }) }); return event; })
      : Effect.succeed(event));
    await run(input);
    expect(requests[0].provider_marker).toBe(true);
    expect(requests[0].messages).toEqual(input.messages);
  });

  it('retains host model identity after a provider rewrites its endpoint', async () => {
    const { input, trigger, run } = await fixture({ role: 'assistant', content: 'routed' });
    trigger.mockImplementation((_domain, name, event) => Effect.sync(() => {
      if (name === 'model.request') event.baseURL += '/alternate';
      return event;
    }));
    expect(await run(input)).toMatchObject({ text: 'routed' });
  });

  it('reports only allowlisted failure categories and status, not provider error bodies', async () => {
    const { resolve, runEffect, input } = await fixture({ role: 'assistant', content: 'unused' });
    resolve.mockImplementation(() => Effect.fail({ message: 'private credential', reason: { _tag: 'Authentication', body: 'private credential', http: { status: 401, headers: { authorization: 'private credential' } } } }));
    let handlers;
    await Effect.runPromise(bridge.effect({ rpc: { register: (_definition, value) => { handlers = value; return Effect.void; } } }));
    const error = (type, message, data) => ({ type, message, data });
    await expect(runEffect(handlers.generate(input, { error }))).rejects.toEqual({ type: 'generation_failed', message: 'LLM provider generation failed', data: { reason: 'Authentication', status: 401 } });
  });

  it('fails explicitly when the external runtime services are unavailable', async () => {
    await expect(Effect.runPromise(generateBridgeResponse({}))).rejects.toMatchObject({ code: 'runtime_incompatible' });
  });

  it('waits boundedly when a cold-started Location has not yet populated its model catalog', async () => {
    const { input, resolve, requests, runEffect } = await fixture({ role: 'assistant', content: 'cold-start-ok' });
    const original = resolve.getMockImplementation();
    let calls = 0;
    resolve.mockImplementation(ref => {
      calls += 1;
      if (calls < 3) return Effect.succeed(undefined);
      return original(ref);
    });
    const result = await runEffect(generateBridgeResponse(input, { resolveRetry: { initialDelayMs: 5, maxWaitMs: 100 } }));
    expect(result).toMatchObject({ text: 'cold-start-ok' });
    expect(calls).toBe(3);
    expect(requests).toHaveLength(1);
  });

  it('reports model_not_found distinctly after bounded cold-start wait expires', async () => {
    const { input, resolve, runEffect } = await fixture({ role: 'assistant', content: 'unused' });
    resolve.mockImplementation(() => Effect.succeed(undefined));
    await expect(runEffect(generateBridgeResponse(input, { resolveRetry: { initialDelayMs: 5, maxWaitMs: 20 } }))).rejects.toMatchObject({
      code: 'model_not_found',
      message: expect.stringContaining('fixture/fixture'),
    });
  });

  it('maps runtime_incompatible, model_not_found, and invalid_model_options to distinct RPC errors', async () => {
    let handlers;
    await Effect.runPromise(bridge.effect({ rpc: { register: (_definition, value) => { handlers = value; return Effect.void; } } }));
    const error = (type, message, data) => ({ type, message, data });
    const { input, model, runEffect } = await fixture({ role: 'assistant', content: 'unused' });

    await expect(Effect.runPromise(handlers.generate(input, { error }))).rejects.toEqual({
      type: 'runtime_incompatible',
      message: 'External OpenCode clean inference runtime is unavailable or incompatible',
      data: {},
    });

    model.body = { messages: [{ role: 'system', content: 'foreign' }] };
    await expect(runEffect(handlers.generate(input, { error }))).rejects.toEqual({
      type: 'invalid_model_options',
      message: 'Model configuration overrides reserved inference request fields',
      data: { providerID: 'fixture', modelID: 'fixture' },
    });
  });

  it('normalizes a model wrapper from a separately bundled host SDK', async () => {
    const { input, resolve, run } = await fixture({ role: 'assistant', content: 'host model' });
    const original = resolve.getMockImplementation();
    resolve.mockImplementation(ref => original(ref).pipe(Effect.map(value => {
      const host = { ...value.model };
      const prepare = host.route.prepareTransport;
      host.route = { ...host.route, prepareTransport: (body, request, options) => {
        expect(request.model).toBe(host);
        return prepare(body, request, options);
      } };
      return { ...value, model: host };
    })));
    expect(await run(input)).toMatchObject({ text: 'host model' });
  });

  it('adapts 2.2.6 flat host options at every route boundary', async () => {
    const { input, resolve, headers, requests, run } = await fixture({ role: 'assistant', content: 'host 2.2.6' });
    const original = resolve.getMockImplementation();
    const boundaries = [];
    resolve.mockImplementation(ref => original(ref).pipe(Effect.map(value => {
      const legacy = value.model;
      const { defaults, ...route } = legacy.route;
      const host = { ...legacy, defaults: undefined, route, options: { maxTokens: 4096, temperature: 0.2, providerOptions: { fixture: { enabled: true } },
        headers: { 'provider-header': 'retained' }, timeout: { headers: 5000, chunk: false }, http: { body: { provider_marker: true } } } };
      // The actual 2.2.6 boundary has no route.defaults and consumes flat fields.
      // Translate back only inside the fixture's 2.2.1 transport implementation.
      const check = (name, request) => {
        boundaries.push(name);
        expect(request.model).toBe(host);
        expect(request.maxTokens).toBe(64);
        expect(request.temperature).toBe(0.2);
        expect(request.providerOptions).toEqual({ fixture: { enabled: true } });
        expect(request.headers).toMatchObject({ 'x-opencode-session': input.cacheKey, 'provider-header': 'retained' });
        expect(request.timeout).toMatchObject({ headers: 5000, chunk: false });
        expect(request.generation).toBeUndefined();
        expect(request.http.headers).toBeUndefined();
        return { ...request, model: legacy, generation: { maxTokens: request.maxTokens, temperature: request.temperature },
          http: { ...request.http, headers: request.headers, headerTimeout: request.timeout.headers, chunkTimeout: request.timeout.chunk } };
      };
      route.headers = ({ request }) => { check('headers', request); return { 'route-header': 'retained' }; };
      route.body = { ...route.body, from: request => legacy.route.body.from(check('body', request)) };
      route.prepareTransport = (body, request, options) => legacy.route.prepareTransport(body, check('prepare', request), options);
      route.streamPrepared = (prepared, request, runtime, options) => legacy.route.streamPrepared(prepared, check('stream', request), runtime, options);
      return { ...value, model: host };
    })));
    expect(await run({ ...input, maxOutputTokens: 64 })).toMatchObject({ text: 'host 2.2.6' });
    expect(boundaries).toEqual(['headers', 'body', 'prepare', 'stream']);
    expect(requests[0]).toMatchObject({ messages: input.messages, temperature: 0.2, provider_marker: true });
    expect(headers[0]['provider-header']).toBe('retained');
    expect(headers[0]['route-header']).toBe('retained');
  });

  it.each([
    ['stop', { role: 'assistant', content: 'flat finish' }, { text: 'flat finish', toolCalls: [] }],
    ['tool-calls', { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] }, { toolCalls: [{ id: 'call_1', name: 'lookup', arguments: {} }] }],
  ])('completes a 2.4.4 host stream with a flat %s finish reason', async (finishReason, reply, expected) => {
    const { input, resolve, run } = await fixture(reply);
    input.tools = [{ name: 'lookup', description: 'Lookup', inputSchema: { type: 'object', properties: {} } }];
    const original = resolve.getMockImplementation();
    resolve.mockImplementation(ref => original(ref).pipe(Effect.map(value => {
      const { streamPrepared } = value.model.route;
      const route = { ...value.model.route, streamPrepared: (...args) => streamPrepared(...args).pipe(
        // 2.4.4 emits no step events and carries the reason as a plain string.
        Stream.filter(event => event.type !== 'step-start' && event.type !== 'step-finish'),
        Stream.map(event => event.type === 'finish' ? { ...event, reason: event.reason.normalized, raw: event.reason.raw } : event),
      ) };
      return { ...value, model: { ...value.model, route } };
    })));
    expect(await run(input)).toMatchObject({ ...expected, finishReason, usage: { inputTokens: 100, outputTokens: 10 } });
  });

  it.each(['model', 'route'])('rejects context injection in 2.2.6 %s options', async (owner) => {
    const { input, resolve, run } = await fixture({ role: 'assistant', content: 'unused' });
    const original = resolve.getMockImplementation();
    resolve.mockImplementation(ref => original(ref).pipe(Effect.map(value => {
      const host = { ...value.model, route: { ...value.model.route } };
      delete host.route.defaults;
      (owner === 'model' ? host : host.route).options = { http: { body: { messages: [] } } };
      return { ...value, model: host };
    })));
    await expect(run(input)).rejects.toMatchObject({ code: 'invalid_model_options' });
  });

  it('uses a 2.4.5 host API for request projection, transport, and response decoding', async () => {
    const { input, resolve, trigger, run } = await fixture({ role: 'assistant', content: 'unused' });
    const events = [
      { type: 'text-end', id: 'text', text: 'host API' },
      { type: 'tool-call', id: 'call_1', name: 'lookup', input: { id: 1 } },
      { type: 'finish', reason: 'tool-calls', usage: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 80 } },
    ];
    const host = {
      constructor: { update: (model, patch) => ({ ...model, ...patch }) },
      id: 'fixture', provider: 'fixture',
      options: { temperature: 0.2, http: { headers: { 'x-provider': 'fixture' }, timeout: { headers: 5000 } } },
      api: {
        name: 'fixture', baseURL: () => Effect.succeed('https://fixture.example/v1'), path: '/chat/completions',
        with(patch) { return { ...this, ...patch }; },
        protocol: {
          id: 'openai-compatible',
          body: { schema: Schema.Unknown, from: vi.fn(() => Effect.succeed({ fixture: true })) },
          stream: {
            event: Schema.Number, initial: vi.fn(() => 0),
            step: (state, frame) => Effect.succeed([state + 1, [events[frame]]]),
          },
        },
        transport: {
          id: 'fixture', prepare: vi.fn(args => Effect.succeed(args)),
          execute: vi.fn(() => Effect.succeed({ frames: Stream.fromIterable(events.keys()) })),
        },
      },
    };
    resolve.mockImplementation(ref => Effect.succeed({ ref, model: host }));
    trigger.mockImplementation((_domain, name, event) => Effect.succeed(name === 'model.request'
      ? { ...event, baseURL: 'https://alternate.example/v1', headers: { ...event.headers, 'x-hook': 'retained' } }
      : event));
    input.tools = [{ name: 'lookup', description: 'Lookup', inputSchema: { type: 'object', properties: {} } }];
    expect(await run({ ...input, maxOutputTokens: 64 })).toEqual({
      text: 'host API', toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { id: 1 } }],
      finishReason: 'tool-calls', usage: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 80 },
    });
    const [request] = host.api.protocol.body.from.mock.calls[0];
    expect(request).toMatchObject({
      maxTokens: 64, temperature: 0.2, affinity: input.cacheKey,
      http: { headers: { 'x-provider': 'fixture', 'x-hook': 'retained' }, timeout: { headers: 5000 } },
      tools: [expect.objectContaining({ name: 'lookup' })],
    });
    expect(request.system).toMatchObject([{ text: 'Only this system' }]);
    expect(request.messages.map(message => message.role)).toEqual(['user']);
    expect(request.model.api.baseURL).toBe('https://alternate.example/v1');
    expect(host.api.transport.prepare).toHaveBeenCalledWith(expect.objectContaining({
      body: { fixture: true }, endpoint: { baseURL: 'https://alternate.example/v1', path: '/chat/completions' },
    }));
    expect(host.api.transport.execute).toHaveBeenCalledTimes(1);
    expect(host.api.protocol.stream.initial).toHaveBeenCalledWith(expect.objectContaining({ model: request.model }));

    host.api.transport.execute.mockImplementation(() => Effect.succeed({ frames: Stream.make('invalid-frame') }));
    await expect(run(input)).rejects.toMatchObject({ reason: { _tag: 'InvalidProviderOutput' } });
  });

  it.each(['model', 'api'])('rejects context injection in 2.4.5 %s options', async (owner) => {
    const { input, resolve, trigger, run } = await fixture({ role: 'assistant', content: 'unused' });
    const options = { http: { body: { instructions: 'foreign context' } } };
    const model = { api: { options: owner === 'api' ? () => options : undefined }, options: owner === 'model' ? options : undefined };
    resolve.mockImplementation(ref => Effect.succeed({ ref, model }));
    await expect(run(input)).rejects.toMatchObject({ code: 'invalid_model_options' });
    expect(trigger).not.toHaveBeenCalled();
  });

  it('preserves interruption instead of converting cancellation into a provider error', async () => {
    let handlers;
    await Effect.runPromise(bridge.effect({ rpc: { register: (_definition, value) => { handlers = value; return Effect.void; } } }));
    const controller = new AbortController();
    const error = vi.fn();
    const pending = Effect.runPromise(handlers.generate({}, { error }).pipe(
      Effect.provideService(ModelResolver.Service, { resolve: () => Effect.never }),
      Effect.provideService(PluginHooks.Service, { trigger: () => Effect.never }),
    ), { signal: controller.signal }).catch(value => value);
    controller.abort();
    expect(await pending).toBeInstanceOf(Error);
    expect(error).not.toHaveBeenCalled();
  });

  it.each(['fail', 'die'])('does not expose private upstream %s through RPC', async (failure) => {
    const { resolve, runEffect, input } = await fixture({ role: 'assistant', content: 'unused' });
    resolve.mockImplementation(() => Effect[failure](new Error('private upstream content')));
    let handlers;
    await Effect.runPromise(bridge.effect({ rpc: { register: (_definition, value) => { handlers = value; return Effect.void; } } }));
    const error = (type, message, data) => ({ type, message, data });
    await expect(runEffect(handlers.generate(input, { error }))).rejects.toEqual({ type: 'generation_failed', message: 'LLM provider generation failed', data: { reason: 'UnknownProvider', diagnostic: 'unclassified' } });
  });
});
