// @ts-nocheck -- ported from the untyped legacy `lib/llm` suites; source files are type-checked.
import http from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Effect, Schema, Stream } from 'effect';
import { ModelResolver } from '@opencode/core/model-resolver';
import { PluginHooks } from '@opencode/core/plugin/hooks';
import * as compatible from '@opencode/ai/providers/openai-compatible';
import sourceBridge, { generateBridgeResponse as sourceGenerate } from './bridge-plugin.ts';
import {
  CONNECTED_CATALOG_TIMEOUT_MS,
  LLM_BRIDGE_VERSION,
  LlmError,
  MAX_ATTACHMENT_BYTES,
  createChatCompletion,
  LlmGateway,
  createGatewayLlmDelegate,
  createLlmBridgeRuntime,
  ensureLlmBridgeDirectory,
  generateCleanCompletion,
  generateOpenCodeText,
  loadConnectedCatalog,
  makeLlmGatewayFromDelegate,
  makeLlmGatewayLive,
  modelAcceptsImages,
  parseDataUrl,
  parseModelRef,
  prepareLlmBridgeDirectory,
  projectConnectedModels,
  resolveLlmModel,
  runChatCompletion,
  stopLlmBridgeDirectory,
} from './index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY = path.resolve(HERE, '../../..');

beforeAll(async () => {
  // Also proves the build works with the test runner's Node first on PATH.
  await promisify(execFile)('bun', ['scripts/build-llm-bridge.mjs'], {
    cwd: GATEWAY,
    env: { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}` },
    timeout: 30_000,
  });
}, 45_000);

describe('bridge client', () => {
  describe('external OpenCode inference bridge', () => {
    it('uses only isolated plugin discovery and authenticated RPC, never Session APIs or config writes', async () => {
      const ready = vi.fn(async () => ({ version: LLM_BRIDGE_VERSION }));
      const generate = vi.fn(async () => ({ text: 'summary', toolCalls: [], finishReason: 'stop' }));
      const client = { plugin: { list: vi.fn(async () => []) }, rpc: vi.fn(() => ({ ready, generate })), session: new Proxy({}, { get() { throw new Error('Session API is forbidden'); } }) };
      const signal = new AbortController().signal;
      await expect(generateCleanCompletion({ providerID: 'p', modelID: 'm', messages: [{ role: 'user', content: 'summarize' }], cacheKey: 'conversation-a', clientFactory: () => client, ensureBridgeDirectory: async () => '/isolated/bridge', signal })).resolves.toMatchObject({ text: 'summary', source: 'opencode.llm.bridge' });
      expect(generate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cacheKey: 'conversation-a' }), { location: { directory: '/isolated/bridge' }, signal });
      expect(client.plugin.list).toHaveBeenCalledWith({ location: { directory: '/isolated/bridge' } }, { signal });
    });

    it('fails closed on incompatible bridge protocol', async () => {
      const generate = vi.fn();
      await expect(generateCleanCompletion({ clientFactory: () => ({ plugin: { list: async () => [] }, rpc: () => ({ ready: async () => ({ version: -1 }), generate }) }), ensureBridgeDirectory: async () => '/isolated' })).rejects.toThrow('Incompatible');
      expect(generate).not.toHaveBeenCalled();
    });

    it('retries plugin readiness but never repeats an ambiguous generation failure', async () => {
      vi.useFakeTimers();
      try {
        const ready = vi.fn().mockRejectedValueOnce({ type: 'rpc.unavailable' }).mockResolvedValue({ version: LLM_BRIDGE_VERSION });
        const generate = vi.fn().mockRejectedValue(new Error('connection lost'));
        const result = generateCleanCompletion({ clientFactory: () => ({ plugin: { list: async () => [] }, rpc: () => ({ ready, generate }) }), ensureBridgeDirectory: async () => '/isolated' }).catch(error => error);
        await vi.advanceTimersByTimeAsync(250);
        expect(await result).toMatchObject({ message: 'connection lost' });
        expect(ready).toHaveBeenCalledTimes(2);
        expect(generate).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally { vi.useRealTimers(); }
    });

    it('passes the current client to the injected directory preparation', async () => {
      const client = { plugin: { list: async () => [] }, rpc: () => ({ ready: async () => ({ version: LLM_BRIDGE_VERSION }), generate: async () => ({ text: '', toolCalls: [] }) }) };
      const ensureBridgeDirectory = vi.fn(async () => '/isolated');
      await generateCleanCompletion({ clientFactory: () => client, ensureBridgeDirectory });
      expect(ensureBridgeDirectory).toHaveBeenCalledWith({ client });
    });

    it('reloads only the isolated Location when a recreated plugin is absent from the loaded runtime', async () => {
      vi.useFakeTimers();
      try {
        let loaded = false;
        const ready = vi.fn(async () => {
          if (!loaded) throw { type: 'rpc.unavailable' };
          return { version: LLM_BRIDGE_VERSION };
        });
        const generate = vi.fn(async () => ({ text: 'recovered', toolCalls: [] }));
        const evict = vi.fn(async () => { loaded = true; });
        const client = {
          plugin: { list: vi.fn(async () => ({ data: [] })) },
          debug: { location: { evict } },
          rpc: () => ({ ready, generate }),
        };
        const ensureBridgeDirectory = vi.fn(async () => '/isolated/bridge');
        const result = generateCleanCompletion({ clientFactory: () => client, ensureBridgeDirectory }).catch(error => error);
        await vi.runAllTimersAsync();
        expect(await result).toMatchObject({ text: 'recovered' });
        expect(evict).toHaveBeenCalledExactlyOnceWith({ location: { directory: '/isolated/bridge' } });
        expect(ensureBridgeDirectory).toHaveBeenCalledTimes(2);
        expect(generate).toHaveBeenCalledTimes(1);
      } finally { vi.useRealTimers(); }
    });

    it('bounds readiness recovery and never generates while RPC remains unavailable', async () => {
      vi.useFakeTimers();
      try {
        const ready = vi.fn(async () => { throw { type: 'rpc.unavailable' }; });
        const generate = vi.fn();
        const evict = vi.fn(async () => {});
        const client = { plugin: { list: async () => [] }, debug: { location: { evict } }, rpc: () => ({ ready, generate }) };
        const result = generateCleanCompletion({ clientFactory: () => client, ensureBridgeDirectory: async () => '/isolated' }).catch(error => error);
        await vi.runAllTimersAsync();
        expect(await result).toMatchObject({ type: 'rpc.unavailable' });
        expect(ready).toHaveBeenCalledTimes(42);
        expect(evict).toHaveBeenCalledTimes(1);
        expect(generate).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally { vi.useRealTimers(); }
    });

    it('shares recovery without letting a cancelled caller abort its peer or generate late', async () => {
      vi.useFakeTimers();
      try {
        let loaded = false;
        let release;
        const ready = vi.fn(async () => {
          if (!loaded) throw { type: 'rpc.unavailable' };
          return { version: LLM_BRIDGE_VERSION };
        });
        const generate = vi.fn(async () => ({ text: 'recovered' }));
        const evict = vi.fn(() => new Promise(resolve => { release = () => { loaded = true; resolve(); }; }));
        const client = { plugin: { list: async () => [] }, debug: { location: { evict } }, rpc: () => ({ ready, generate }) };
        const controller = new AbortController();
        const input = { clientFactory: () => client, ensureBridgeDirectory: async () => '/isolated' };
        const first = generateCleanCompletion({ ...input, signal: controller.signal }).catch(error => error);
        const second = generateCleanCompletion(input);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(evict).toHaveBeenCalledTimes(1);
        const reason = new Error('user cancelled');
        controller.abort(reason);
        expect(await first).toBe(reason);
        release();
        expect(await second).toMatchObject({ text: 'recovered' });
        expect(generate).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally { vi.useRealTimers(); }
    });

    it.each(['authentication_required', 'transport'])('does not reload a Location for %s readiness errors', async (type) => {
      const error = { type };
      const evict = vi.fn();
      const generate = vi.fn();
      const client = { plugin: { list: async () => [] }, debug: { location: { evict } }, rpc: () => ({ ready: async () => { throw error; }, generate }) };
      await expect(generateCleanCompletion({ clientFactory: () => client, ensureBridgeDirectory: async () => '/isolated' })).rejects.toBe(error);
      expect(evict).not.toHaveBeenCalled();
      expect(generate).not.toHaveBeenCalled();
    });

    it('never replays generation even when it returns rpc.unavailable after readiness', async () => {
      const error = { type: 'rpc.unavailable' };
      const evict = vi.fn();
      const generate = vi.fn(async () => { throw error; });
      const client = { plugin: { list: async () => [] }, debug: { location: { evict } }, rpc: () => ({ ready: async () => ({ version: LLM_BRIDGE_VERSION }), generate }) };
      await expect(generateCleanCompletion({ clientFactory: () => client, ensureBridgeDirectory: async () => '/isolated' })).rejects.toBe(error);
      expect(generate).toHaveBeenCalledTimes(1);
      expect(evict).not.toHaveBeenCalled();
    });

    it('logs sanitized diagnostic metadata without prompts or credentials on generation failure', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const error = { type: 'model_not_found', message: 'Model p/m could not be resolved', data: { providerID: 'p', modelID: 'm' } };
        const client = {
          plugin: { list: async () => [] },
          rpc: () => ({
            ready: async () => ({ version: LLM_BRIDGE_VERSION }),
            generate: async () => { throw error; },
          }),
        };
        await expect(generateCleanCompletion({
          providerID: 'p',
          modelID: 'm',
          messages: [{ role: 'user', content: 'TOP_SECRET_PROMPT' }],
          clientFactory: () => client,
          ensureBridgeDirectory: async () => '/isolated',
        })).rejects.toBe(error);
        expect(warn).toHaveBeenCalledWith('[yuri.llm] clean inference failed', {
          providerID: 'p',
          modelID: 'm',
          errorType: 'model_not_found',
        });
        expect(JSON.stringify(warn.mock.calls)).not.toContain('TOP_SECRET_PROMPT');
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('bridge directory lifecycle', () => {
    const roots = [];
    const makeRoot = async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-root-'));
      roots.push(root);
      return root;
    };
    afterEach(async () => {
      await stopLlmBridgeDirectory();
      vi.restoreAllMocks();
      await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
    });

    it('reuses one content-addressed directory across restarts and rewrites only changed plugins', async () => {
      const root = await makeRoot();
      const pluginPath = path.join(root, 'bundle.js');
      await fs.writeFile(pluginPath, 'v1');
      const first = await prepareLlmBridgeDirectory({ pluginPath, root });
      const target = path.join(first, '.opencode', 'plugins', 'yuri-llm.js');
      const { mtimeMs } = await fs.stat(target);
      expect(await prepareLlmBridgeDirectory({ pluginPath, root })).toBe(first);
      expect((await fs.stat(target)).mtimeMs).toBe(mtimeMs);
      expect(await fs.readFile(target, 'utf8')).toBe('v1');

      await fs.writeFile(pluginPath, 'v2');
      const second = await prepareLlmBridgeDirectory({ pluginPath, root });
      expect(second).not.toBe(first);
      expect(path.basename(second)).toMatch(/^yuri-inference-[0-9a-f]{16}$/);
      expect(await fs.readFile(path.join(second, '.opencode', 'plugins', 'yuri-llm.js'), 'utf8')).toBe('v2');
      expect((await fs.readdir(path.join(second, '.opencode', 'plugins')))).toEqual(['yuri-llm.js']);
    });

    it('never deletes another upstream service\'s bridge directory', async () => {
      const root = await makeRoot();
      vi.spyOn(os, 'tmpdir').mockReturnValue(root);
      const peer = path.join(root, 'yuri-inference-other-service');
      await fs.mkdir(peer);
      const list = vi.fn(async () => []);
      await ensureLlmBridgeDirectory({ client: { debug: { location: { list } } } });
      expect(list).not.toHaveBeenCalled();
      expect(await fs.stat(peer)).toBeDefined();
    });

    it('restages a deleted plugin instead of trusting a cached directory path', async () => {
      const root = await makeRoot();
      vi.spyOn(os, 'tmpdir').mockReturnValue(root);
      const directory = await ensureLlmBridgeDirectory();
      const target = path.join(directory, '.opencode', 'plugins', 'yuri-llm.js');
      const code = await fs.readFile(target);
      await fs.rm(directory, { recursive: true });
      expect(await ensureLlmBridgeDirectory()).toBe(directory);
      expect(await fs.readFile(target)).toEqual(code);
    });

    it('checks warm staged assets without rereading the bundle or rewriting files', async () => {
      const root = await makeRoot();
      vi.spyOn(os, 'tmpdir').mockReturnValue(root);
      const directory = await ensureLlmBridgeDirectory();
      const read = vi.spyOn(fs, 'readFile');
      const write = vi.spyOn(fs, 'writeFile');
      const access = vi.spyOn(fs, 'access');
      for (let index = 0; index < 50; index++) expect(await ensureLlmBridgeDirectory()).toBe(directory);
      expect(access).toHaveBeenCalledTimes(50);
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    });
  });
});

describe('bridge plugin', () => {
  const servers = [];
  let bundled;
  let bundleDirectory;
  beforeAll(async () => {
    bundleDirectory = await mkdtemp(path.join(os.tmpdir(), 'yuri-bridge-test-'));
    const target = path.join(bundleDirectory, 'bridge.mjs');
    await copyFile(path.join(HERE, 'bridge-plugin.bundle.js'), target);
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
      expect(await run(input)).toMatchObject({ text: 'summary', firstTextMs: expect.any(Number), toolCalls: [], usage: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 80 } });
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

    it.each([
      ['key', { type: 'key', key: new (class FixtureSecret { static value() { return 'fixture-key'; } })() }],
      ['custom', { type: 'custom', [Symbol('opencode.ai.auth')]: { apply: () => Effect.succeed({}) } }],
    ])('unwraps a 2.5 API view and carries its %s model auth', async (_type, auth) => {
      const { input, resolve, trigger, run } = await fixture({ role: 'assistant', content: 'unused' });
      const events = [{ type: 'text-end', id: 'text', text: 'host view' }, { type: 'finish', reason: 'stop' }];
      const record = {
        name: 'fixture', kind: 'language', baseURL: 'https://fixture.example/v1', path: '/chat/completions',
        protocol: {
          id: 'openai-compatible',
          body: { schema: Schema.Unknown, from: vi.fn(() => Effect.succeed({ fixture: true })) },
          stream: { event: Schema.Number, initial: () => 0, step: (state, frame) => Effect.succeed([state + 1, [events[frame]]]) },
        },
        transport: {
          id: 'fixture', prepare: vi.fn(args => Effect.succeed(args)),
          execute: () => Effect.succeed({ frames: Stream.fromIterable(events.keys()) }),
        },
      };
      const view = { name: record.name, kind: record.kind, baseURL: record.baseURL, with() {}, [Symbol('opencode.ai.api')]: record };
      resolve.mockImplementation(ref => Effect.succeed({ ref, model: { id: 'fixture', provider: 'fixture', api: view, auth } }));
      trigger.mockImplementation((_domain, name, event) => Effect.succeed(name === 'model.request'
        ? { ...event, baseURL: 'https://alternate.example/v1' }
        : event));
      expect(await run(input)).toMatchObject({ text: 'host view', finishReason: 'stop' });
      expect(record.transport.prepare).toHaveBeenCalledWith(expect.objectContaining({
        endpoint: expect.objectContaining({ baseURL: 'https://alternate.example/v1' }),
        auth: expect.objectContaining({ apply: expect.any(Function) }),
      }));
    });

    it('normalizes a 2.5.1 object usage.cost before decoding the host API stream', async () => {
      const { input, resolve, trigger, run } = await fixture({ role: 'assistant', content: 'unused' });
      const events = [
        { type: 'text-end', id: 'text', text: 'host 2.5.1' },
        { type: 'finish', reason: 'stop', usage: { inputTokens: 12, outputTokens: 3, cacheReadInputTokens: 4, cost: { usd: 0.0025, source: 'provider' } } },
      ];
      const record = {
        name: 'fixture', kind: 'language', baseURL: 'https://fixture.example/v1', path: '/chat/completions',
        protocol: {
          id: 'openai-compatible',
          body: { schema: Schema.Unknown, from: vi.fn(() => Effect.succeed({ fixture: true })) },
          stream: { event: Schema.Number, initial: () => 0, step: (state, frame) => Effect.succeed([state + 1, [events[frame]]]) },
        },
        transport: {
          id: 'fixture', prepare: vi.fn(args => Effect.succeed(args)),
          execute: () => Effect.succeed({ frames: Stream.fromIterable(events.keys()) }),
        },
      };
      const view = { name: record.name, kind: record.kind, baseURL: record.baseURL, with() {}, [Symbol('opencode.ai.api')]: record };
      resolve.mockImplementation(ref => Effect.succeed({ ref, model: { id: 'fixture', provider: 'fixture', api: view, auth: { type: 'none' } } }));
      trigger.mockImplementation((_domain, _name, event) => Effect.succeed(event));
      expect(await run(input)).toMatchObject({ text: 'host 2.5.1', finishReason: 'stop', usage: { inputTokens: 12, outputTokens: 3, cacheReadInputTokens: 4 } });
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
});

describe('catalog', () => {
  describe('parseModelRef', () => {
    it('splits provider/model refs', () => {
      expect(parseModelRef('openai/gpt-5.2')).toEqual({
        providerID: 'openai',
        modelID: 'gpt-5.2',
      })
    })

    it('prefers explicit providerID/modelID', () => {
      expect(parseModelRef('ignored', 'anthropic', 'claude-sonnet-4')).toEqual({
        providerID: 'anthropic',
        modelID: 'claude-sonnet-4',
      })
    })

    it('returns null for invalid refs', () => {
      expect(parseModelRef('')).toBeNull()
      expect(parseModelRef('openai')).toBeNull()
    })
  })

  describe('modelAcceptsImages', () => {
    it('prefers authoritative SDK capabilities.input.image (Grok-shaped)', () => {
      // Real OpenCode Model shape from types.gen Model.capabilities
      expect(modelAcceptsImages({
        id: 'grok-4.6',
        name: 'Grok 4.6',
        capabilities: {
          temperature: true,
          reasoning: true,
          attachment: true,
          toolcall: true,
          input: { text: true, audio: false, image: true, video: false, pdf: false },
          output: { text: true, audio: false, image: false, video: false, pdf: false },
          interleaved: false,
        },
      })).toBe(true)

      expect(modelAcceptsImages({
        id: 'deepseek-v4-flash',
        capabilities: {
          temperature: false,
          reasoning: false,
          attachment: false,
          toolcall: true,
          input: { text: true, audio: false, image: false, video: false, pdf: false },
          output: { text: true, audio: false, image: false, video: false, pdf: false },
          interleaved: false,
        },
      })).toBe(false)
    })

    it('does not let legacy attachment override explicit capabilities.input.image=false', () => {
      expect(modelAcceptsImages({
        attachment: true,
        modalities: { input: ['text', 'image'] },
        capabilities: {
          attachment: false,
          input: { text: true, image: false },
        },
      })).toBe(false)
    })

    it('falls back to legacy modalities/attachment when capabilities are absent', () => {
      expect(modelAcceptsImages({ modalities: { input: ['text', 'image'] } })).toBe(true)
      expect(modelAcceptsImages({ input: ['image'] })).toBe(true)
      expect(modelAcceptsImages({ attachment: true })).toBe(true)
      expect(modelAcceptsImages({ id: 'plain' })).toBe(false)
    })

    it('accepts v2 list-shaped capabilities.input containing image', () => {
      expect(modelAcceptsImages({
        capabilities: { tools: true, input: ['text', 'image'], output: ['text'] },
      })).toBe(true)
      expect(modelAcceptsImages({
        capabilities: { tools: true, input: ['text'], output: ['text'] },
      })).toBe(false)
    })
  })

  describe('projectConnectedModels', () => {
    it('projects models from provider.list + model.list using ModelInfo.id as modelID', () => {
      const catalog = projectConnectedModels({
        providers: [
          { id: 'openai', name: 'OpenAI' },
          { id: 'anthropic', name: 'Anthropic' },
        ],
        models: [
          {
            id: 'gpt-5.2',
            modelID: 'internal-gpt-pack',
            providerID: 'openai',
            name: 'GPT-5.2',
            capabilities: { tools: true, input: ['text'], output: ['text'] },
          },
          {
            id: 'claude-sonnet-4',
            modelID: 'internal-claude',
            providerID: 'anthropic',
            name: 'Claude',
            capabilities: { tools: true, input: ['text'], output: ['text'] },
          },
        ],
      })
      expect(catalog.models).toEqual([
        { providerID: 'openai', modelID: 'gpt-5.2', name: 'GPT-5.2', acceptsImages: false },
        { providerID: 'anthropic', modelID: 'claude-sonnet-4', name: 'Claude', acceptsImages: false },
      ])
      expect(catalog.connected).toEqual(['openai', 'anthropic'])
    })

    it('marks vision from SDK capabilities, v2 list input, and legacy modalities', () => {
      const catalog = projectConnectedModels({
        providers: [
          { id: 'openai', name: 'OpenAI' },
          { id: 'xai', name: 'xAI' },
        ],
        models: [
          {
            id: 'gpt-4o',
            modelID: 'pack-4o',
            providerID: 'openai',
            name: 'GPT-4o',
            capabilities: { tools: true, input: ['text', 'image'], output: ['text'] },
          },
          {
            id: 'deepseek-v4-flash',
            modelID: 'pack-ds',
            providerID: 'openai',
            name: 'deepseek-v4-flash',
            capabilities: { tools: true, input: ['text'], output: ['text'] },
          },
          {
            id: 'grok-4.6',
            modelID: 'pack-grok',
            providerID: 'xai',
            name: 'Grok 4.6',
            capabilities: {
              temperature: true,
              reasoning: true,
              attachment: true,
              toolcall: true,
              input: { text: true, audio: false, image: true, video: false, pdf: false },
              output: { text: true, audio: false, image: false, video: false, pdf: false },
              interleaved: false,
            },
          },
        ],
      })
      expect(catalog.models.find((model) => model.modelID === 'gpt-4o')?.acceptsImages).toBe(true)
      expect(catalog.models.find((model) => model.modelID === 'grok-4.6')?.acceptsImages).toBe(true)
      expect(catalog.models.find((model) => model.modelID === 'deepseek-v4-flash')?.acceptsImages).toBe(false)
      expect(catalog.connected).toEqual(['openai', 'xai'])
    })

    it('ignores models whose provider is not in provider.list when providers are present', () => {
      const catalog = projectConnectedModels({
        providers: [{ id: 'openai', name: 'OpenAI' }],
        models: [
          { id: 'gpt-5.2', providerID: 'openai', name: 'GPT-5.2', capabilities: { input: ['text'], output: ['text'], tools: false } },
          { id: 'other', providerID: 'missing', name: 'Other', capabilities: { input: ['text'], output: ['text'], tools: false } },
        ],
      })
      expect(catalog.models.map((m) => m.modelID)).toEqual(['gpt-5.2'])
    })
  })

  describe('loadConnectedCatalog', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('requires provider.list and model.list data arrays', async () => {
      await expect(loadConnectedCatalog({
        provider: { list: async () => ({ location: {}, data: [{ id: 'openai', name: 'OpenAI' }] }) },
        model: { list: async () => ({ location: {}, data: null }) },
      })).rejects.toThrow(/provider catalog/)
    })

    it('composes real client-shaped catalog responses', async () => {
      const catalog = await loadConnectedCatalog({
        provider: {
          list: async () => ({
            location: { directory: '/tmp' },
            data: [{ id: 'openai', name: 'OpenAI' }],
          }),
        },
        model: {
          list: async () => ({
            location: { directory: '/tmp' },
            data: [{
              id: 'gpt-4o',
              modelID: 'internal',
              providerID: 'openai',
              name: 'GPT-4o',
              capabilities: { tools: true, input: ['text', 'image'], output: ['text'] },
            }],
          }),
        },
      })
      expect(catalog.models).toEqual([
        { providerID: 'openai', modelID: 'gpt-4o', name: 'GPT-4o', acceptsImages: true },
      ])
    })

    it('surfaces thrown client errors as upstream_error', async () => {
      await expect(loadConnectedCatalog({
        provider: { list: async () => { throw new Error('boom') } },
        model: { list: async () => ({ data: [] }) },
      })).rejects.toMatchObject({ code: 'upstream_error', message: 'boom' })
    })

    it('passes AbortSignal to provider.list and model.list', async () => {
      const signals = []
      const catalog = await loadConnectedCatalog({
        provider: {
          list: async (_params, options) => {
            signals.push(options?.signal)
            return {
              location: {},
              data: [{ id: 'xai', name: 'xAI' }],
            }
          },
        },
        model: {
          list: async (_params, options) => {
            signals.push(options?.signal)
            return {
              location: {},
              data: [{
                id: 'grok-4.6',
                modelID: 'internal',
                providerID: 'xai',
                name: 'Grok 4.6',
                capabilities: {
                  input: { text: true, image: true },
                  attachment: true,
                },
              }],
            }
          },
        },
      })
      expect(signals).toHaveLength(2)
      expect(signals[0]).toBeInstanceOf(AbortSignal)
      expect(signals[1]).toBe(signals[0])
      expect(catalog.models).toEqual([
        expect.objectContaining({
          providerID: 'xai',
          modelID: 'grok-4.6',
          acceptsImages: true,
        }),
      ])
    })

    it('fails closed when the catalog load exceeds the deadline', async () => {
      await expect(loadConnectedCatalog({
        provider: {
          list: async (_params, options) => new Promise((resolve, reject) => {
            const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            if (options?.signal?.aborted) onAbort()
            else options?.signal?.addEventListener('abort', onAbort, { once: true })
          }),
        },
        model: { list: async () => ({ data: [] }) },
      }, { timeoutMs: 30 })).rejects.toMatchObject({
        code: 'upstream_error',
        message: expect.stringMatching(/timed out|aborted/i),
      })
      expect(CONNECTED_CATALOG_TIMEOUT_MS).toBeGreaterThan(0)
    })
  })
});

describe('generation', () => {
  const request = { providerID: 'test', modelID: 'model', messages: [{ role: 'system', content: 'Only our system' }, { role: 'user', content: 'hello' }] };
  describe('clean generation', () => {
    it('preserves structured messages and tool definitions without a session envelope', async () => {
      const generateCompletion = vi.fn(async () => ({ text: '', toolCalls: [{ id: 'call1', name: 'read', arguments: { path: 'a' } }], finishReason: 'tool-calls' }));
      const tools = [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }];
      const result = await generateOpenCodeText({ ...request, tools, generateCompletion });
      expect(result.toolCalls).toHaveLength(1);
      expect(generateCompletion.mock.calls[0][0]).toMatchObject({ messages: request.messages, tools });
      expect(JSON.stringify(generateCompletion.mock.calls[0][0].messages)).not.toContain('Transport requirement');
    });

    it('retries only empty responses and does not replay the caller tools', async () => {
      vi.useFakeTimers();
      try {
        const generateCompletion = vi.fn().mockResolvedValueOnce({ text: '', toolCalls: [] }).mockResolvedValueOnce({ text: 'done', toolCalls: [] });
        const result = generateOpenCodeText({ ...request, generateCompletion });
        await vi.advanceTimersByTimeAsync(500);
        await expect(result).resolves.toMatchObject({ text: 'done' });
        expect(generateCompletion).toHaveBeenCalledTimes(2);
      } finally { vi.useRealTimers(); }
    });

    it('keeps long inference alive without a default deadline and stops on cancellation', async () => {
      vi.useFakeTimers();
      try {
        const controller = new AbortController();
        const generateCompletion = vi.fn(async ({ signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
        const result = generateOpenCodeText({ ...request, signal: controller.signal, generateCompletion }).then(value => ({ value }), error => ({ error }));
        await vi.advanceTimersByTimeAsync(600_000);
        expect(generateCompletion).toHaveBeenCalledTimes(1);
        controller.abort();
        expect(await result).toMatchObject({ error: { name: 'AbortError' } });
        expect(vi.getTimerCount()).toBe(0);
      } finally { vi.useRealTimers(); }
    });

    it('does not retry authentication or bridge errors', async () => {
      const generateCompletion = vi.fn(async () => { throw new Error('unavailable'); });
      await expect(generateOpenCodeText({ ...request, retryEmptyTextUntilCancelled: true, generateCompletion })).rejects.toThrow('unavailable');
      expect(generateCompletion).toHaveBeenCalledTimes(1);
    });

    it('does not accept output truncation as a successful task', async () => {
      await expect(generateOpenCodeText({ ...request, generateCompletion: async () => ({ text: 'partial', finishReason: 'length' }) })).rejects.toThrow('length');
    });

    it('inlines text files but forwards supported images as bytes without session.prompt', async () => {
      const generateCompletion = vi.fn(async () => ({ text: 'ok' }));
      await generateOpenCodeText({ ...request, forwardImageParts: true, messages: [{ role: 'user', content: 'look', parts: [
        { type: 'file', mime: 'text/plain', filename: 'note.txt', url: 'data:text/plain;base64,aGVsbG8=' },
        { type: 'file', mime: 'image/png', url: 'data:image/png;base64,YQ==' },
      ] }], generateCompletion });
      expect(generateCompletion.mock.calls[0][0].messages[0]).toMatchObject({ content: 'look\n[file: note.txt (text/plain)]\nhello', parts: [{ mime: 'image/png' }] });
    });

    it('rejects malformed and oversized data URLs', () => {
      expect(parseDataUrl('https://example.com/file')).toBe(null);
      expect(parseDataUrl('data:text/plain;base64,')).toBe(null);
      expect(() => parseDataUrl(`data:text/plain;base64,${Buffer.alloc(MAX_ATTACHMENT_BYTES + 1).toString('base64')}`)).toThrow('Attachment exceeds');
    });
  });
});

describe('completions', () => {
  describe('runChatCompletion', () => {
    it('keeps tool-name checks strict for HTTP input while allowing internal harness correction', async () => {
      const input = {
        body: { model: 'p/m', messages: [{ role: 'user', content: 'lookup' }], validateToolCalls: false },
        loadCatalog: async () => ({ models: [{ providerID: 'p', modelID: 'm' }] }),
        generateText: async () => ({ text: '', toolCalls: [{ id: 'bad', name: 'unknown', arguments: {} }] }),
      };
      await expect(runChatCompletion(input)).rejects.toMatchObject({ code: 'upstream_error' });
      await expect(runChatCompletion({ ...input, validateToolCalls: false })).resolves.toMatchObject({ completion: { choices: [{ message: { tool_calls: [{ id: 'bad' }] } }] } });
    });
    it('includes allowlisted provider failure category and status in the error message', async () => {
      const error = Object.assign(new Error('LLM provider generation failed'), {
        type: 'generation_failed',
        data: { reason: 'Authentication', status: 403 },
      });
      await expect(runChatCompletion({
        body: { model: 'p/m', messages: [{ role: 'user', content: 'hi' }] },
        loadCatalog: async () => ({ models: [{ providerID: 'p', modelID: 'm' }] }),
        generateText: async () => { throw error; },
      })).rejects.toMatchObject({
        code: 'upstream_error',
        message: 'LLM provider generation failed (Authentication, HTTP 403)',
        providerFailure: { reason: 'Authentication', status: 403 },
      });
    });
    it.each([{}, [{ id: 1, function: { name: 'read', arguments: '{}' } }]])('rejects malformed native tool calls before inference: %j', async (tool_calls) => {
      const generateText = vi.fn();
      await expect(runChatCompletion({ generateText, body: { model: 'p/m', messages: [{ role: 'assistant', content: '', tool_calls }] } })).rejects.toMatchObject({ code: 'validation_error', statusCode: 400 });
      expect(generateText).not.toHaveBeenCalled();
    });
    it('forwards internal long-running generation options without accepting them from HTTP bodies', async () => {
      const generateText = vi.fn(async () => ({ text: 'done' }))
      const base = {
        generateText,
        loadCatalog: async () => ({ models: [{ providerID: 'p', modelID: 'm' }] }),
        body: { model: 'p/m', messages: [{ role: 'user', content: 'hi' }], timeoutMs: 0, retryEmptyTextUntilCancelled: true },
      }
      await runChatCompletion(base)
      expect(generateText.mock.calls[0][0].timeoutMs).toBeUndefined()
      expect(generateText.mock.calls[0][0].retryEmptyTextUntilCancelled).not.toBe(true)
      await runChatCompletion({ ...base, timeoutMs: 0, retryEmptyTextUntilCancelled: true })
      expect(generateText.mock.calls[1][0]).toMatchObject({ timeoutMs: 0, retryEmptyTextUntilCancelled: true })
    })
    it.each(['high', 'medium', null, ''])('forwards variant %s with default compatibility', async (variant) => {
      const generateText = vi.fn(async () => ({ text: 'done' }));
      await runChatCompletion({
        generateText,
        loadCatalog: async () => ({ models: [{ providerID: 'p', modelID: 'm' }] }),
        body: { model: 'p/m', variant, messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(generateText.mock.calls[0][0].variant).toBe(variant || undefined);
    });

    it('rejects malformed variants before a model call', async () => {
      const generateText = vi.fn();
      await expect(runChatCompletion({
        generateText,
        body: { model: 'p/m', variant: { high: true }, messages: [{ role: 'user', content: 'hi' }] },
      })).rejects.toMatchObject({ code: 'validation_error', statusCode: 400 });
      expect(generateText).not.toHaveBeenCalled();
    });

    it('rejects when the requested model is not connected', async () => {
      const generateText = vi.fn()
      await expect(runChatCompletion({
        generateText,
        loadCatalog: async () => ({
          models: [{ providerID: 'openai', modelID: 'gpt-5.2' }],
          connected: ['openai'],
        }),
        body: { model: 'anthropic/claude-sonnet-4', messages: [{ role: 'user', content: 'hi' }] },
      })).rejects.toMatchObject({ code: 'no_provider' })
      expect(generateText).not.toHaveBeenCalled()
    })

    it('rejects stream:true instead of faking SSE after a full generate', async () => {
      const generateText = vi.fn()
      await expect(runChatCompletion({
        generateText,
        loadCatalog: async () => ({
          models: [{ providerID: 'openai', modelID: 'gpt-5.2' }],
          connected: ['openai'],
        }),
        body: {
          model: 'openai/gpt-5.2',
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        },
      })).rejects.toMatchObject({ code: 'validation_error', statusCode: 400 })
      expect(generateText).not.toHaveBeenCalled()
    })

    it('returns a non-stream completion from generateText', async () => {
      const generateText = vi.fn(async () => ({ text: 'done', source: 'session.generate' }))
      const result = await runChatCompletion({
        generateText,
        loadCatalog: async () => ({
          models: [{ providerID: 'openai', modelID: 'gpt-5.2' }],
          connected: ['openai'],
        }),
        body: { model: 'openai/gpt-5.2', messages: [{ role: 'user', content: 'hi' }] },
      })
      expect(result.completion.choices[0].message.content).toBe('done')
      expect(result.providerID).toBe('openai')
      expect(result.modelID).toBe('gpt-5.2')
      expect(result.source).toBe('session.generate')
    })

    it('forwards the in-process cancellation signal to generateText', async () => {
      const generateText = vi.fn(async () => ({ text: 'streamed', source: 'attachment-session' }))
      const signal = new AbortController().signal
      await runChatCompletion({
        generateText,
        loadCatalog: async () => ({
          models: [{ providerID: 'openai', modelID: 'gpt-5.2' }],
          connected: ['openai'],
        }),
        body: { model: 'openai/gpt-5.2', messages: [{ role: 'user', content: 'hi' }] },
        signal,
      })
      expect(generateText.mock.calls[0][0].signal).toBe(signal)
    })

    it('forwards optional file parts on user messages', async () => {
      const generateText = vi.fn(async () => ({ text: 'saw it', source: 'attachment-session' }))
      const image = { type: 'file', mime: 'image/png', url: 'data:image/png;base64,aa', filename: 'shot.png' }
      await runChatCompletion({
        generateText,
        loadCatalog: async () => ({
          models: [{ providerID: 'openai', modelID: 'gpt-5.2', acceptsImages: true }],
          connected: ['openai'],
        }),
        body: {
          model: 'openai/gpt-5.2',
          messages: [{ role: 'user', content: 'look', parts: [image] }],
        },
      })
      expect(generateText.mock.calls[0][0].messages).toEqual([
        { role: 'user', content: 'look', parts: [image] },
      ])
      expect(generateText.mock.calls[0][0].forwardImageParts).toBe(true)
    })

    it('asks generate to skip image bytes when the catalog model is not vision-capable', async () => {
      const generateText = vi.fn(async () => ({ text: 'ok', source: 'session.generate' }))
      await runChatCompletion({
        generateText,
        loadCatalog: async () => ({
          models: [{ providerID: 'opencode-go', modelID: 'deepseek-v4-flash', acceptsImages: false }],
          connected: ['opencode-go'],
        }),
        body: { model: 'opencode-go/deepseek-v4-flash', messages: [{ role: 'user', content: 'look' }] },
      })
      expect(generateText.mock.calls[0][0].forwardImageParts).toBe(false)
    })

    it('rejects malformed data URL file parts', async () => {
      const generateText = vi.fn()
      await expect(runChatCompletion({
        generateText,
        loadCatalog: async () => ({
          models: [{ providerID: 'openai', modelID: 'gpt-5.2', acceptsImages: true }],
          connected: ['openai'],
        }),
        body: {
          model: 'openai/gpt-5.2',
          messages: [{
            role: 'user',
            content: 'look',
            parts: [{ type: 'file', mime: 'image/png', url: 'https://example.com/x.png' }],
          }],
        },
      })).rejects.toMatchObject({ code: 'validation_error', statusCode: 400 })
      expect(generateText).not.toHaveBeenCalled()
    })

    it('LlmError carries a stable code', () => {
      expect(new LlmError('no_provider', 400, 'missing')).toMatchObject({
        code: 'no_provider',
        statusCode: 400,
      })
    })

    it('wraps generate failures as 502 with the OpenCode error message', async () => {
      const generateText = vi.fn(async () => {
        const error = new Error('model refused the request')
        error.code = 'upstream_error'
        throw error
      })
      await expect(runChatCompletion({
        generateText,
        loadCatalog: async () => ({
          models: [{ providerID: 'opencode-go', modelID: 'gpt-5-nano' }],
          connected: ['opencode-go'],
        }),
        body: { model: 'opencode-go/gpt-5-nano', messages: [{ role: 'user', content: 'hi' }] },
      })).rejects.toMatchObject({
        code: 'upstream_error',
        statusCode: 502,
        message: 'model refused the request',
      })
    })

    it('maps llm_attachment_generation_unavailable before treating it as generic upstream', async () => {
      const generateText = vi.fn(async () => {
        const error = new Error('deny-all missing')
        error.code = 'llm_attachment_generation_unavailable'
        throw error
      })
      await expect(runChatCompletion({
        generateText,
        loadCatalog: async () => ({
          models: [{ providerID: 'openai', modelID: 'gpt-4o', acceptsImages: true }],
          connected: ['openai'],
        }),
        body: { model: 'openai/gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
      })).rejects.toMatchObject({
        code: 'llm_attachment_generation_unavailable',
        statusCode: 502,
        message: 'deny-all missing',
      })
    })
  })
});

describe('gateway instance ownership and Effect service', () => {
  const connected = async () => ({ models: [{ providerID: 'p', modelID: 'm' }] });
  const body = { model: 'p/m', messages: [{ role: 'user', content: 'hi' }] };
  const pendingList = (signals) => (_request, { signal }) => {
    signals.push(signal);
    return new Promise(() => {});
  };

  it('does not share Location repairs between bridge runtimes', async () => {
    const releases = [];
    const client = { plugin: { list: async () => [] }, debug: { location: { evict: () => new Promise(resolve => releases.push(resolve)) } } };
    const input = { key: 'same-upstream', client, directory: '/isolated', ensureBridgeDirectory: async () => '/isolated' };
    const first = createLlmBridgeRuntime();
    const second = createLlmBridgeRuntime();
    const shared = first.reloadLocation(input);
    expect(first.reloadLocation(input)).toBe(shared);
    const other = second.reloadLocation(input);
    expect(other).not.toBe(shared);
    await second.stop();
    expect(first.reloadLocation(input)).toBe(shared);
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases.forEach(release => release());
    await Promise.all([shared, other]);
  });

  it('gives each delegate its own bridge runtime and stops only that one', async () => {
    const runtimes = [];
    const make = () => createGatewayLlmDelegate({
      loadCatalog: connected,
      generateText: async ({ runtime }) => { runtimes.push(runtime); return { text: 'ok' }; },
    });
    const first = make();
    const second = make();
    await first.complete(body, new AbortController().signal);
    await second.complete(body, new AbortController().signal);
    expect(runtimes[0]).not.toBe(runtimes[1]);
    const stopFirst = vi.spyOn(runtimes[0], 'stop');
    const stopSecond = vi.spyOn(runtimes[1], 'stop');
    await first.stop();
    expect(stopFirst).toHaveBeenCalledTimes(1);
    expect(stopSecond).not.toHaveBeenCalled();
  });

  it('passes maxOutputTokens only through the in-process options', async () => {
    const generateText = vi.fn(async () => ({ text: 'ok' }));
    const delegate = createGatewayLlmDelegate({ loadCatalog: connected, generateText });
    const { signal } = new AbortController();
    await delegate.complete({ ...body, maxOutputTokens: 9 }, signal);
    await delegate.complete(body, signal, { maxOutputTokens: 64 });
    expect(generateText.mock.calls[0][0].maxOutputTokens).toBeUndefined();
    expect(generateText.mock.calls[1][0].maxOutputTokens).toBe(64);
  });

  it('cancels both catalog requests when the delegate caller aborts', async () => {
    const signals = [];
    const delegate = createGatewayLlmDelegate({ clientFactory: () => ({ provider: { list: pendingList(signals) }, model: { list: pendingList(signals) } }) });
    const controller = new AbortController();
    const result = delegate.catalog(controller.signal).catch(error => error);
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    controller.abort();
    expect(await result).toMatchObject({ code: 'upstream_error', status: 502, message: 'Connected catalog request was aborted' });
    expect(signals.every(signal => signal.aborted)).toBe(true);
  });

  it('interrupting the service catalog aborts the delegate signal', async () => {
    let received;
    const layer = makeLlmGatewayFromDelegate({
      catalog: (signal) => { received = signal; return new Promise(() => {}); },
      stop: async () => {},
    });
    const controller = new AbortController();
    const result = Effect.runPromise(
      Effect.gen(function* () { return yield* (yield* LlmGateway).catalog(); }).pipe(Effect.provide(layer)),
      { signal: controller.signal },
    ).catch(error => error);
    await vi.waitFor(() => expect(received).toBeInstanceOf(AbortSignal));
    controller.abort();
    await result;
    expect(received.aborted).toBe(true);
  });

  it('stops the delegate once when the layer Scope closes', async () => {
    const stop = vi.fn(async () => {});
    await Effect.runPromise(Effect.gen(function* () {
      yield* LlmGateway;
      expect(stop).not.toHaveBeenCalled();
    }).pipe(Effect.provide(makeLlmGatewayFromDelegate({ stop }))));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('exposes only tagged LlmError on the service error channel', async () => {
    const known = new LlmError('no_provider', 400, 'missing');
    const cause = new Error('socket closed');
    const layer = makeLlmGatewayFromDelegate({
      catalog: async () => { throw cause; },
      complete: async () => { throw known; },
      stop: async () => {},
    });
    const [unknown, passed] = await Effect.runPromise(Effect.gen(function* () {
      const gateway = yield* LlmGateway;
      return [
        yield* gateway.catalog().pipe(Effect.catchTag('LlmError', Effect.succeed)),
        yield* gateway.complete({}).pipe(Effect.catchTag('LlmError', Effect.succeed)),
      ];
    }).pipe(Effect.provide(layer)));
    expect(unknown).toBeInstanceOf(LlmError);
    expect(unknown).toMatchObject({ _tag: 'LlmError', code: 'upstream_error', status: 502, message: 'socket closed', cause });
    expect(passed).toBe(known);
  });

  it('forwards optional directory through delegate.catalog, catalog(), and listConnectedCatalog()', async () => {
    const providerList = vi.fn(async () => ({ data: [{ id: 'openai', name: 'OpenAI' }] }));
    const modelList = vi.fn(async () => ({ data: [{ id: 'gpt-5', providerID: 'openai', name: 'GPT-5' }] }));
    const layer = makeLlmGatewayLive({
      clientFactory: () => ({ provider: { list: providerList }, model: { list: modelList } }),
    });
    const [scopedViaEffect, scopedViaDelegate, defaultCatalog] = await Effect.runPromise(Effect.gen(function* () {
      const gateway = yield* LlmGateway;
      const a = yield* gateway.listConnectedCatalog('/workspace/project-a');
      const b = yield* Effect.promise(() => gateway.delegate.catalog(undefined, '/workspace/project-b'));
      const c = yield* gateway.catalog();
      return [a, b, c];
    }).pipe(Effect.provide(layer)));

    expect(scopedViaEffect.models).toHaveLength(1);
    expect(scopedViaDelegate.models).toHaveLength(1);
    expect(defaultCatalog.models).toHaveLength(1);
    expect(providerList).toHaveBeenNthCalledWith(1, { location: { directory: '/workspace/project-a' } }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(modelList).toHaveBeenNthCalledWith(1, { location: { directory: '/workspace/project-a' } }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(providerList).toHaveBeenNthCalledWith(2, { location: { directory: '/workspace/project-b' } }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(modelList).toHaveBeenNthCalledWith(2, { location: { directory: '/workspace/project-b' } }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(providerList).toHaveBeenNthCalledWith(3, undefined, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(modelList).toHaveBeenNthCalledWith(3, undefined, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });
});

describe('bridge bundle', () => {
  it('loads in an isolated directory on the current Node runtime', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'yuri-bridge-build-'));
    try {
      const target = path.join(directory, 'plugin.mjs');
      await copyFile(path.join(HERE, 'bridge-plugin.bundle.js'), target);
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
        const plugin = await import(${JSON.stringify(pathToFileURL(target).href)});
        console.log(JSON.stringify([typeof plugin.default.effect, typeof plugin.generateBridgeResponse]));
      `], { cwd: directory, timeout: 10_000 });
      expect(JSON.parse(stdout)).toEqual(['function', 'function']);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 20_000);

  it('falls back to the dist-gateway root when no bundle sits beside the module', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-root-'));
    try {
      const reads = [];
      const missing = Object.assign(new Error('missing'), { code: 'ENOENT' });
      const fsLike = { ...fs, readFile: async (file) => {
        reads.push(file);
        if (reads.length === 1) throw missing;
        return reads.length === 2 ? Buffer.from('chunked') : fs.readFile(file);
      } };
      const directory = await prepareLlmBridgeDirectory({ root, fsLike });
      expect(reads.slice(0, 2)).toEqual([
        path.join(HERE, 'bridge-plugin.bundle.js'),
        path.join(HERE, '..', 'bridge-plugin.bundle.js'),
      ]);
      expect(await fs.readFile(path.join(directory, '.opencode', 'plugins', 'yuri-llm.js'), 'utf8')).toBe('chunked');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('gateway adapters', () => {
  const loadCatalog = async () => ({ connected: ['p'], providers: [], models: [{ providerID: 'p', modelID: 'm', acceptsImages: false }] });
  const messages = [{ role: 'user', content: 'hi' }];

  it('resolves only connected, non-blocked models', () => {
    const catalog = projectConnectedModels({ models: [{ id: 'm', providerID: 'p' }, { id: 'm', providerID: 'opencode' }, { id: 'm', providerID: 'opencode-go' }] });
    expect(resolveLlmModel(catalog, { model: 'p/m' })).toMatchObject({ providerID: 'p', modelID: 'm' });
    expect(resolveLlmModel(catalog, { providerID: 'opencode-go', modelID: 'm' })).toMatchObject({ providerID: 'opencode-go' });
    expect(resolveLlmModel(catalog, { model: 'opencode/m' })).toBeNull();
    expect(resolveLlmModel(catalog, { model: 'p/other' })).toBeNull();
  });

  it('maps flat in-process options and returns an OpenAI-shaped response', async () => {
    const generateText = vi.fn(async () => ({
      text: '', toolCalls: [{ id: 'c', name: 'unknown', arguments: { a: 1 } }], source: 'opencode.llm.bridge',
      usage: { inputTokens: 3, outputTokens: 2, cacheReadInputTokens: 1 },
    }));
    const signal = new AbortController().signal;
    const result = await createChatCompletion({
      providerID: 'p', modelID: 'm', messages, signal, timeoutMs: 0, retryEmptyForever: true,
      cacheKey: 'contact', max_tokens: 64, validateToolCalls: false, jsonTextEnvelope: true,
    }, { loadCatalog, generateText });
    expect(generateText.mock.calls[0][0]).toMatchObject({
      signal, timeoutMs: 0, retryEmptyTextUntilCancelled: true, cacheKey: 'contact', maxOutputTokens: 64, messages,
    });
    expect(result).toMatchObject({
      model: 'p/m', source: 'opencode.llm.bridge',
      choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'c', function: { name: 'unknown', arguments: '{"a":1}' } }] } }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5, cache_read_tokens: 1 },
    });
    await expect(createChatCompletion({ model: 'p/m', messages }, { loadCatalog, generateText }))
      .rejects.toMatchObject({ code: 'upstream_error', status: 502 });
  });

  it('never lets an HTTP body set internal options through the ops delegate', async () => {
    const generateText = vi.fn(async () => ({ text: 'done' }));
    const delegate = createGatewayLlmDelegate({ clientFactory: () => ({}), loadCatalog, generateText });
    const completion = await delegate.complete({
      model: 'p/m', messages, cacheKey: 'forged', maxOutputTokens: 1, max_tokens: 1, timeoutMs: 1, retryEmptyForever: true,
    }, new AbortController().signal);
    expect(completion).toMatchObject({ object: 'chat.completion', choices: [{ message: { content: 'done' } }] });
    const [sent] = generateText.mock.calls[0];
    expect(sent.cacheKey).toBeUndefined();
    expect(sent.maxOutputTokens).toBeUndefined();
    expect(sent.timeoutMs).toBeUndefined();
    expect(sent.retryEmptyTextUntilCancelled).toBe(false);
    await expect(delegate.complete({ model: 'p/m', messages, stream: true }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'validation_error', status: 400 });
    await delegate.stop();
  });

  it('loads the catalog through the upstream fetch port and reports failures as 502', async () => {
    const paths = [];
    let healthy = true;
    const delegate = createGatewayLlmDelegate({ upstream: {
      apiBaseUrl: () => null,
      fetch: async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        paths.push(url.pathname);
        if (!healthy) throw new Error('offline');
        const data = url.pathname === '/api/provider' ? [{ id: 'p', name: 'P' }] : [{ id: 'm', providerID: 'p', name: 'M' }];
        return Response.json({ location: { directory: '/x' }, data });
      },
    } });
    await expect(delegate.catalog()).resolves.toMatchObject({ connected: ['p'], models: [{ providerID: 'p', modelID: 'm' }] });
    expect(paths.sort()).toEqual(['/api/model', '/api/provider']);
    healthy = false;
    await expect(delegate.catalog()).rejects.toMatchObject({ code: 'upstream_error', status: 502 });
  });

  it('backs off empty replies exponentially up to 30s until cancelled', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const times = [];
      const generateCompletion = vi.fn(async () => { times.push(Date.now()); return { text: '', toolCalls: [] }; });
      const result = generateOpenCodeText({ messages, signal: controller.signal, retryEmptyTextUntilCancelled: true, generateCompletion }).catch(error => error);
      await vi.advanceTimersByTimeAsync(121_500);
      expect(times.slice(1).map((time, index) => time - times[index])).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
      controller.abort();
      expect(await result).toMatchObject({ name: 'AbortError' });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('stops utility callers after two empty retries', async () => {
    vi.useFakeTimers();
    try {
      const generateCompletion = vi.fn(async () => ({ text: '' }));
      const result = generateOpenCodeText({ messages, generateCompletion }).catch(error => error);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(await result).toMatchObject({ code: 'upstream_error' });
      expect(generateCompletion).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
  });
});
