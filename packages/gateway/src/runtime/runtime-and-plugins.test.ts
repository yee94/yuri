import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Effect, Layer, ManagedRuntime, Stream } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayConfigLive } from '../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive } from '../core/event-bus.ts';
import { GatewayRouter, RouteTier } from '../core/router.ts';
import { SqliteManagerLive } from '../core/sqlite.ts';
import type { CanonicalEvent } from '../core/types.ts';
import { makeYuriPluginHostLive, YuriPluginHost, type YuriPlugin } from '../plugins/plugin-host.ts';
import type { AcpTransport } from './drivers/acp.ts';
import type { TurnExecutor } from './drivers/builtin-engine.ts';
import {
  makeRuntimeSupervisorLive,
  registerRuntimeRoutes,
  RuntimeSupervisor,
  type RuntimeSupervisorOptions,
} from './supervisor.ts';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn,
}));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  spawn.mockReset();
});

async function setup(options: RuntimeSupervisorOptions = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-runtime-')));
  const configDir = path.join(dir, 'config');
  const layer = makeYuriPluginHostLive({
    configLocations: () => ({ configDir, customPath: null }),
    getNpmInfo: async () => ({ ok: true, latest: '2.0.0', versions: ['1.0.0', '2.0.0'] }),
  }).pipe(
    Layer.provideMerge(makeRuntimeSupervisorLive({ reapIntervalMs: 0, ...options })),
    Layer.provideMerge(CanonicalEventBusLive),
    Layer.provideMerge(
      Layer.mergeAll(
        GatewayConfigLive({ dataDir: dir, opencodeWorkspaceDir: dir, runtime: 'test' }),
        SqliteManagerLive,
      ),
    ),
  );
  const runtime = ManagedRuntime.make(layer);
  cleanups.push(async () => {
    await runtime.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const supervisor = await runtime.runPromise(Effect.service(RuntimeSupervisor));
  const host = await runtime.runPromise(Effect.service(YuriPluginHost));
  const bus = await runtime.runPromise(Effect.service(CanonicalEventBus));
  const router = new GatewayRouter();
  registerRuntimeRoutes(router, supervisor);
  host.attach(router);

  const call = (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
    runtime.runPromise(
      router.handle(
        new Request(`http://gateway.test${url}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      ),
    );
  const json = async (method: string, url: string, body?: unknown) => (await call(method, url, body)).json() as any;
  const events = () => runtime.runPromise(bus.replaySince(0, { limit: 2000 }));
  const waitFor = async (predicate: (event: CanonicalEvent) => boolean) => {
    await vi.waitFor(async () => expect((await events()).some(predicate)).toBe(true));
    return (await events()).find(predicate)!;
  };

  return { dir, configDir, runtime, supervisor, host, bus, router, call, json, events, waitFor };
}

const echo: TurnExecutor = async (turn) => {
  await turn.emitText(`echo:${turn.prompt.text}`);
};

const hang: TurnExecutor = () => new Promise(() => {});

describe('built-in OpenCode runtime', () => {
  it('runs sessions, prompts and fork in-process without a child process or listening port', async () => {
    const listen = vi.spyOn(net.Server.prototype, 'listen');
    const gateway = await setup({ turnExecutor: echo });

    const { data: session } = await gateway.json('POST', '/api/session', { title: 'demo' });
    const prompt = await gateway.json('POST', `/api/session/${session.id}/prompt`, { id: 'msg_1', text: 'hi' });
    expect(prompt.data.id).toBe('msg_1');
    await gateway.waitFor((event) => event.type === 'turn.completed' && event.sessionId === session.id);
    await gateway.json('POST', `/api/session/${session.id}/prompt`, { id: 'msg_1', text: 'hi' });

    const messages = await gateway.json('GET', `/api/session/${session.id}/message`);
    expect(messages.data.map((message: any) => message.type)).toEqual(['user', 'assistant']);
    expect(messages.data[1].content[0].text).toBe('echo:hi');

    const forked = await gateway.json('POST', `/api/session/${session.id}/fork`, {});
    expect(forked.data.fork.sessionID).toBe(session.id);
    expect((await gateway.json('GET', `/api/session/${forked.data.id}/message`)).data).toHaveLength(2);
    expect((await gateway.json('GET', '/api/session')).data).toHaveLength(2);
    expect((await gateway.json('GET', `/api/session/${session.id}/diff`)).data).toEqual([]);
    expect(await gateway.json('GET', '/health')).toEqual({ error: 'Not Found', path: '/health' });

    const types = (await gateway.events()).map((event) => event.type);
    expect(types).toEqual(expect.arrayContaining(['session.created', 'turn.started', 'message.part.delta']));
    expect(spawn).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
  });

  it('preserves desc order across cursor pages even when cursor requests omit order=desc and new messages arrive', async () => {
    const gateway = await setup({ turnExecutor: echo });
    const { data: session } = await gateway.json('POST', '/api/session', { title: 'paged' });
    const completed = (count: number) =>
      vi.waitFor(async () => {
        expect((await gateway.events()).filter((event) => event.type === 'turn.completed' && event.sessionId === session.id)).toHaveLength(count);
      });

    for (let i = 1; i <= 3; i += 1) {
      await gateway.json('POST', `/api/session/${session.id}/prompt`, { id: `u_${i}`, text: `turn ${i}` });
      await completed(i);
    }

    const full = await gateway.json('GET', `/api/session/${session.id}/message`);
    const chronologicalIds = full.data.map((m: any) => m.id);
    expect(chronologicalIds).toHaveLength(6);

    // Page 1: newest 2 in desc order.
    const p1 = await gateway.json('GET', `/api/session/${session.id}/message?limit=2&order=desc`);
    expect(p1.data.map((m: any) => m.id)).toEqual(chronologicalIds.slice(4, 6).reverse());
    expect(typeof p1.cursor?.next).toBe('string');

    // Append another turn while the client holds page 1's cursor.
    await gateway.json('POST', `/api/session/${session.id}/prompt`, { id: 'u_4', text: 'turn 4' });
    await completed(4);

    // Page 2 & 3: omit order=desc (matching OpenCode v2 / NSH client contract).
    const p2 = await gateway.json(
      'GET',
      `/api/session/${session.id}/message?limit=2&cursor=${encodeURIComponent(p1.cursor.next)}`,
    );
    expect(p2.data.map((m: any) => m.id)).toEqual(chronologicalIds.slice(2, 4).reverse());
    expect(typeof p2.cursor?.next).toBe('string');

    const p3 = await gateway.json(
      'GET',
      `/api/session/${session.id}/message?limit=2&cursor=${encodeURIComponent(p2.cursor.next)}`,
    );
    expect(p3.data.map((m: any) => m.id)).toEqual(chronologicalIds.slice(0, 2).reverse());
    expect(p3.cursor?.next).toBeNull();
  });

  it('interrupts a running turn and reports it as active until then', async () => {
    const gateway = await setup({ turnExecutor: hang });
    const { data: session } = await gateway.json('POST', '/api/session', {});
    await gateway.json('POST', `/api/session/${session.id}/prompt`, { text: 'wait' });
    expect((await gateway.json('GET', '/api/session/active')).data[session.id]).toEqual({ type: 'running' });

    expect(await gateway.json('POST', `/api/session/${session.id}/abort`, {})).toEqual({ interrupted: true });
    await gateway.waitFor((event) => event.type === 'turn.interrupted');
    expect((await gateway.json('GET', '/api/session/active')).data).toEqual({});
  });

  it('fails the turn instead of inventing output when no model executor exists', async () => {
    const gateway = await setup();
    const { data: session } = await gateway.json('POST', '/api/session', {});
    await gateway.json('POST', `/api/session/${session.id}/prompt`, { text: 'hi' });
    const failed = await gateway.waitFor((event) => event.type === 'turn.failed');
    expect((failed.properties.error as any).type).toBe('MODEL_EXECUTOR_UNAVAILABLE');
  });

  it('answers a permission request through the session handle', async () => {
    let answer: unknown;
    const gateway = await setup({
      turnExecutor: async (turn) => {
        answer = await turn.ask('permission', { tool: 'shell' });
      },
    });
    await gateway.runtime.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* gateway.supervisor.openSession('opencode:builtin', { directory: gateway.dir });
          yield* handle.sendPrompt({ parts: [{ type: 'text', text: 'go' }] });
          const request = yield* Effect.promise(() =>
            gateway.waitFor((event) => event.type === 'runtime.request.created'),
          );
          yield* handle.respondToRequest(request.properties.requestID as string, { reply: 'once' });
        }),
      ),
    );
    await gateway.waitFor((event) => event.type === 'turn.completed');
    expect(answer).toEqual({ reply: 'once' });
  });

  it('boots an injected server with native automations disabled and never falls back when it fails', async () => {
    const seen: unknown[] = [];
    let released = false;
    const gateway = await setup({
      bootstrap: (options) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            seen.push(options);
            return { fetch: async () => Response.json({ from: 'injected' }) };
          }),
          () => Effect.sync(() => void (released = true)),
        ),
    });
    expect(await gateway.json('GET', '/api/session')).toEqual({ from: 'injected' });
    expect(seen[0]).toMatchObject({ disableOpenCodeNativeAutomations: true, version: '2.2.1' });
    await gateway.runtime.dispose();
    expect(released).toBe(true);

    const broken = await setup({ bootstrap: () => Effect.fail(new Error('boom')) });
    expect((await broken.call('GET', '/api/session')).status).toBe(502);
    expect((await broken.json('GET', '/api/instances/opencode%3Abuiltin/probe')).ready).toBe(false);
  });

  it('preserves injected server roles and stores terminal model sessions locally', async () => {
    const gateway = await setup({
      bootstrap: () => Effect.succeed({ fetch: async request => {
        if (new URL(request.url).pathname === '/api/agent') return Response.json({ data: [{ id: 'build' }] });
        return new Response(null, { status: 404 });
      } }),
    });
    expect((await gateway.json('GET', '/api/agent')).data).toEqual([{ id: 'build' }]);
    const model = { providerID: 'yuri-cli-codex', id: '__default__' };
    const { data } = await gateway.json('POST', '/api/session', { agent: 'build', model });
    expect((await gateway.json('GET', `/api/session/${data.id}`)).data).toMatchObject({ agent: 'build', model });
  });
});

describe('built-in OpenCode contract', () => {
  const catalog = { providers: [{ id: 'p', name: 'P', models: { m: { name: 'M' } } }] };
  const jsonHeaders = { 'content-type': 'application/json' };

  it('serves info, models and write-only credentials', async () => {
    const gateway = await setup({ catalog });
    expect(await gateway.json('GET', '/api/info')).toEqual({
      version: '2.2.1',
      mode: 'builtin',
      automationsDisabled: true,
      ready: true,
    });
    expect((await gateway.json('GET', '/api/model')).data).toEqual([{ id: 'm', name: 'M', providerID: 'p' }]);

    const body = { integrationID: 'p', label: 'Key', value: { type: 'key', key: 'sk-secret' }, activate: true };
    expect((await gateway.call('POST', '/api/credential', body)).status).toBe(400);
    const created = (await (await gateway.call('POST', '/api/credential', body, jsonHeaders)).json()) as any;
    const url = `/api/credential/${created.data.id}`;
    expect((await gateway.call('PUT', url, { label: 'Renamed' }, jsonHeaders)).status).toBe(200);
    const listed = await (await gateway.call('GET', '/api/credential')).text();
    expect(listed).not.toContain('sk-secret');
    expect(JSON.parse(listed).data).toMatchObject([{ integrationID: 'p', label: 'Renamed', type: 'key', active: true }]);
    expect((await gateway.call('DELETE', url)).status).toBe(204);
    expect((await gateway.json('GET', '/api/credential')).data).toEqual([]);
  });

  it('accepts a parts prompt and compacts the model context', async () => {
    const histories: string[][] = [];
    const gateway = await setup({
      turnExecutor: async (turn) => {
        histories.push(turn.history.map((message) => message.type));
        await turn.emitText(`echo:${turn.prompt.text}`);
      },
    });
    const { data: session } = await gateway.json('POST', '/api/session', {});
    const base = `/api/session/${session.id}`;
    const completed = (count: number) =>
      vi.waitFor(async () => {
        expect((await gateway.events()).filter((event) => event.type === 'turn.completed')).toHaveLength(count);
        expect((await gateway.json('GET', '/api/session/active')).data).toEqual({});
      });

    expect((await gateway.call('POST', `${base}/prompt`, { parts: [] })).status).toBe(400);
    const prompt = { messageID: 'msg_p', parts: [{ type: 'text', text: 'from parts' }] };
    expect((await gateway.json('POST', `${base}/prompt`, prompt)).data.id).toBe('msg_p');
    await completed(1);
    expect((await gateway.json('GET', `${base}/message`)).data[0].text).toBe('from parts');

    expect((await gateway.call('POST', `${base}/compact`, {})).status).toBe(204);
    await completed(2);
    await gateway.json('POST', `${base}/prompt`, { text: 'next' });
    await completed(3);
    expect(histories.at(-1)).toEqual(['assistant', 'user']);
    expect((await gateway.json('GET', `${base}/message`)).data).toHaveLength(6);
  });

  it('resolves linked Git worktree sessions to canonical main repo roots in /api/project', async () => {
    const gateway = await setup();
    const repoRoot = path.join(gateway.dir, 'main-repo');
    const gitCommonDir = path.join(repoRoot, '.git');
    const wtGitDir = path.join(gitCommonDir, 'worktrees', 'wt-feature');
    const worktreeDir = path.join(gateway.dir, 'worktrees', 'wt-feature');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.mkdirSync(worktreeDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');
    fs.writeFileSync(path.join(worktreeDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');

    const { data: created } = await gateway.json('POST', '/api/session', {
      title: 'worktree session',
      directory: worktreeDir,
    });
    const { data: imported } = await gateway.json('POST', '/api/session', {
      title: 'imported worktree session',
      directory: worktreeDir,
      projectID: 'oc_real_project_id',
    });

    const projects = (await gateway.json('GET', '/api/project')) as Array<{ id: string; canonical: string }>;
    const normalizedRoot = repoRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    expect(projects.find((p) => p.id === created.projectID)?.canonical).toBe(normalizedRoot);
    expect(projects.find((p) => p.id === imported.projectID)?.canonical).toBe(normalizedRoot);
  });

  it('serves session inbox, pending permission/form requests, delivery, wait, and revert cancel without 404', async () => {
    let releaseTurn: (() => void) | null = null;
    const answers: Array<Record<string, unknown>> = [];
    const gateway = await setup({
      turnExecutor: async (turn) => {
        const perm = await turn.ask('permission', { permission: 'bash', patterns: ['ls'] });
        answers.push(perm);
        const form = await turn.ask('question', { fields: [{ id: 'f1', label: 'Confirm' }] });
        answers.push(form);
        await new Promise<void>((resolve) => {
          releaseTurn = resolve;
          turn.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    });
    const { data: session } = await gateway.json('POST', '/api/session', {});
    const base = `/api/session/${session.id}`;
    const dir = encodeURIComponent(session.location.directory);

    expect((await gateway.json('GET', `${base}/inbox?directory=${dir}`)).data).toEqual([]);
    expect((await gateway.json('GET', `/api/permission/request?directory=${dir}`)).data).toEqual([]);
    expect((await gateway.json('GET', `${base}/form?directory=${dir}`)).data).toEqual([]);
    expect((await gateway.json('GET', `/api/sessions/${session.id}/delivery?directory=${dir}`))).toEqual({
      compactionRunning: false,
      data: [],
    });

    await gateway.json('POST', `${base}/prompt`, { id: 'msg_1', text: 'first' });
    await gateway.json('POST', `${base}/prompt`, { id: 'msg_2', text: 'queued-later', delivery: 'queue' });
    expect((await gateway.json('GET', `${base}/inbox?directory=${dir}`)).data).toMatchObject([
      { id: 'msg_2', sessionID: session.id, text: 'queued-later', delivery: 'queue' },
    ]);
    expect((await gateway.call('PATCH', `${base}/inbox/msg_2`, { delivery: 'steer' })).status).toBe(204);
    expect((await gateway.json('GET', `${base}/inbox?directory=${dir}`)).data).toMatchObject([
      { id: 'msg_2', delivery: 'steer' },
    ]);
    expect((await gateway.call('DELETE', `${base}/inbox/msg_2`)).status).toBe(204);
    expect((await gateway.json('GET', `${base}/inbox?directory=${dir}`)).data).toEqual([]);

    let permId = '';
    await vi.waitFor(async () => {
      const perms = (await gateway.json('GET', `/api/permission/request?directory=${dir}`)).data;
      expect(perms).toHaveLength(1);
      permId = perms[0].id;
    });
    expect((await gateway.call('POST', `${base}/permission/${permId}/reply`, { decision: 'once' })).status).toBe(204);

    let formId = '';
    await vi.waitFor(async () => {
      const forms = (await gateway.json('GET', `${base}/form?directory=${dir}`)).data;
      expect(forms).toHaveLength(1);
      formId = forms[0].id;
    });
    expect((await gateway.json('GET', `${base}/form/${formId}?directory=${dir}`)).data.id).toBe(formId);
    expect((await gateway.call('POST', `${base}/form/${formId}/cancel`)).status).toBe(204);

    await vi.waitFor(() => expect(releaseTurn).not.toBeNull());
    const waitPromise = gateway.call('POST', `/api/experimental/session/${session.id}/wait?directory=${dir}`);
    releaseTurn!();
    expect((await waitPromise).status).toBe(204);
    expect(answers).toEqual([{ decision: 'once' }, { cancelled: true }]);

    expect((await gateway.call('POST', `${base}/revert/stage`, { messageID: 'msg_1' })).status).toBe(204);
    expect((await gateway.call('DELETE', `${base}/revert`)).status).toBe(204);
    expect((await gateway.json('GET', base)).data.revert).toBeUndefined();
  });

  it('restarts the built-in instance, settling running turns and keeping sessions', async () => {
    const gateway = await setup({ turnExecutor: hang });
    const { data: session } = await gateway.json('POST', '/api/session', {});
    await gateway.json('POST', `/api/session/${session.id}/prompt`, { text: 'wait' });

    const probe = await gateway.runtime.runPromise(gateway.supervisor.restartInstance('opencode:builtin'));
    expect(probe.ready).toBe(true);
    await gateway.waitFor((event) => event.type === 'turn.interrupted');
    expect((await gateway.json('GET', '/api/session')).data).toHaveLength(1);
    expect((await gateway.json('GET', '/api/session/active')).data).toEqual({});
  });

  it('releases and reboots an injected server, and recovers from a failed boot', async () => {
    const log: string[] = [];
    let boots = 0;
    const gateway = await setup({
      bootstrap: () =>
        Effect.suspend(() => {
          boots += 1;
          const boot = boots;
          if (boot === 1) return Effect.fail(new Error('boom'));
          return Effect.acquireRelease(
            Effect.sync(() => {
              log.push(`boot:${boot}`);
              return { fetch: async () => Response.json({ boot }) };
            }),
            () => Effect.sync(() => void log.push(`release:${boot}`)),
          );
        }),
    });
    const restart = () => gateway.runtime.runPromise(gateway.supervisor.restartInstance('opencode:builtin'));
    expect((await gateway.call('GET', '/api/info')).status).toBe(502);
    await restart();
    await restart();
    expect(await gateway.json('GET', '/api/info')).toEqual({ boot: 3 });
    await gateway.runtime.dispose();
    expect(log).toEqual(['boot:2', 'release:2', 'boot:3', 'release:3']);
  });

  it('boots a ServerFetch entry from the environment only with automations replaced', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-entry-'));
    cleanups.push(() => {
      vi.unstubAllEnvs();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const server = `export const ServerFetch = { make: (options, config) => Effect.succeed({
      fetch: async () => Response.json({ options, overrides: config.overrides }) }) };`;
    const effectUrl = import.meta.resolve('effect');
    const write = (name: string, extra: string) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, `import { Effect } from ${JSON.stringify(effectUrl)};\n${server}\n${extra}`);
      return file;
    };

    vi.stubEnv('YURI_OPENCODE_SERVER_ENTRY', write('ok.mjs', `export const automationReplacements = ['no-scheduler'];`));
    const booted = await setup();
    expect(await booted.json('GET', '/api/info')).toMatchObject({
      options: { disableOpenCodeNativeAutomations: true },
      overrides: ['no-scheduler'],
    });

    vi.stubEnv('YURI_OPENCODE_SERVER_ENTRY', write('unsafe.mjs', ''));
    const refused = await setup();
    expect((await refused.call('GET', '/api/info')).status).toBe(502);
  });
});

function fakeAcp() {
  let emit: (chunk: string) => void = () => {};
  let exit: () => void = () => {};
  let promptId: number | null = null;
  const written: any[] = [];
  const send = (message: object) => emit(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const transport: AcpTransport = {
    write: (line) => {
      const message = JSON.parse(line);
      written.push(message);
      queueMicrotask(() => {
        if (message.method === 'initialize') send({ id: message.id, result: { protocolVersion: 1 } });
        if (message.method === 'session/new') send({ id: message.id, result: { sessionId: 'acp_1' } });
        if (message.method === 'session/prompt') {
          promptId = message.id;
          send({
            method: 'session/update',
            params: { sessionId: 'acp_1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'yo' } } },
          });
        }
        if (message.method === 'session/cancel') send({ id: promptId, result: { stopReason: 'cancelled' } });
      });
    },
    onData: (listener) => void (emit = listener),
    onClose: (listener) => void (exit = listener),
    close: vi.fn(() => exit()),
  };
  return { transport, written, send };
}

describe('multi-runtime tenancy', () => {
  it('isolates builtin, ACP and remote tenants and reclaims only idle ones', async () => {
    const acp = fakeAcp();
    const remoteCalls: Array<{ url: string; headers: Headers }> = [];
    let remoteBusy = true;
    const gateway = await setup({
      acp: { connect: () => acp.transport },
      remoteFetch: (async (url: URL, init: RequestInit) => {
        remoteCalls.push({ url: String(url), headers: init.headers as Headers });
        return Response.json(
          { data: remoteBusy ? { ses_r: { type: 'running' } } : {} },
          { headers: { 'set-cookie': 'secret=1' } },
        );
      }) as typeof fetch,
    });

    const registered = await gateway.call('POST', '/api/instances', {
      id: 'opencode:remote',
      driverKind: 'opencode-remote',
      idleTtlMs: 10,
      scope: { kind: 'remote', endpointUrl: 'https://remote.example/base', headers: { authorization: 'Bearer up' } },
    });
    expect(registered.status).toBe(201);
    expect(await registered.text()).not.toContain('Bearer up');
    await gateway.json('POST', '/api/instances', {
      id: 'acp:claude',
      driverKind: 'acp',
      idleTtlMs: 10,
      scope: { kind: 'subprocess' },
    });
    expect((await gateway.json('GET', '/api/instances')).instances.map((item: any) => item.id)).toEqual([
      'opencode:builtin',
      'opencode:remote',
      'acp:claude',
    ]);
    expect((await gateway.json('GET', '/api/instances/acp%3Aclaude/capabilities')).capabilities).toMatchObject({
      fork: false,
      guiPlugins: false,
      builtinInProcess: false,
    });
    expect((await gateway.call('GET', '/api/instances/acp%3Aclaude/ext/api/x')).status).toBe(501);

    const proxied = await gateway.call('GET', '/api/instances/opencode%3Aremote/ext/api/deep/a/b?q=1&yuri_url_token=t', undefined, {
      authorization: 'Bearer client',
      cookie: 'ui=1',
      'x-yuri-target': 'x',
      connection: 'x-hop',
      'x-hop': '1',
    });
    expect(proxied.headers.get('set-cookie')).toBeNull();
    await proxied.text();
    const upstream = remoteCalls.at(-1)!;
    expect(upstream.url).toBe('https://remote.example/base/api/deep/a/b?q=1');
    expect(upstream.headers.get('authorization')).toBe('Bearer up');
    for (const name of ['cookie', 'x-yuri-target', 'x-hop']) expect(upstream.headers.get(name)).toBeNull();

    await gateway.runtime.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* gateway.supervisor.openSession('acp:claude', { directory: gateway.dir });
          expect(handle.fork).toBeUndefined();
          yield* handle.sendPrompt({ parts: [{ type: 'text', text: 'hi' }] });
        }),
      ),
    );
    const delta = await gateway.waitFor((event) => event.type === 'message.part.delta');
    expect(delta).toMatchObject({ instanceId: 'acp:claude', sessionId: 'acp_1', properties: { delta: 'yo' } });
    expect((await gateway.json('GET', '/api/session')).data).toEqual([]);

    const later = Date.now() + 60_000;
    expect(await gateway.runtime.runPromise(gateway.supervisor.reapIdleInstances(later))).toEqual([]);

    acp.send({
      id: 99,
      method: 'session/request_permission',
      params: { sessionId: 'acp_1', options: [{ optionId: 'ok', kind: 'allow_once' }] },
    });
    await gateway.waitFor((event) => event.type === 'runtime.request.created');
    await gateway.call('POST', '/api/instances/nope/ext/x');
    await gateway.runtime.runPromise(
      gateway.supervisor.handleRuntimeRequest(
        'acp:claude',
        new Request('http://x/', { method: 'POST', body: '{}' }),
        '/api/session/acp_1/interrupt',
      ).pipe(Effect.flatMap((response) => Effect.promise(() => response.text()))),
    );
    await gateway.waitFor((event) => event.type === 'turn.interrupted');
    expect(acp.written).toContainEqual({ jsonrpc: '2.0', id: 99, result: { outcome: { outcome: 'cancelled' } } });

    remoteBusy = false;
    const reclaimed = await gateway.runtime.runPromise(gateway.supervisor.reapIdleInstances(later + 60_000));
    expect([...reclaimed].sort()).toEqual(['acp:claude', 'opencode:remote']);
    expect(acp.transport.close).toHaveBeenCalled();
    expect((await gateway.json('GET', '/api/instances')).instances).toHaveLength(1);
  });

  it('keeps leased or unreachable instances and protects the builtin one', async () => {
    const gateway = await setup({
      remoteFetch: (async () => {
        throw new Error('https://user:secret@remote');
      }) as unknown as typeof fetch,
    });
    await gateway.json('POST', '/api/instances', {
      id: 'remote',
      driverKind: 'opencode-remote',
      idleTtlMs: 1,
      scope: { kind: 'remote', endpointUrl: 'https://remote.example' },
    });
    const later = Date.now() + 60_000;
    expect(await gateway.runtime.runPromise(gateway.supervisor.reapIdleInstances(later))).toEqual([]);
    const failed = await gateway.call('GET', '/api/instances/remote/ext/api/session');
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain('secret');
    expect((await gateway.call('DELETE', '/api/instances/opencode%3Abuiltin')).status).toBe(400);
    const rejected = await gateway.call('POST', '/api/instances', {
      id: 'bad',
      driverKind: 'opencode-remote',
      scope: { kind: 'remote', endpointUrl: 'https://user:pass@remote.example' },
    });
    expect(rejected.status).toBe(400);
  });
});

const REVISION = createHash('sha256').update('r1').digest('hex');
const wecom = { code: 'export default 1', revision: 'r1', options: { a: 1 } };
const gui = (id: string) => (id === 'wecom' ? wecom : null);

describe('/api/plugin/gui', () => {
  it('matches scoped npm sources by active version and rechecks authorization on direct reads', async () => {
    const name = '@demo/views';
    const row = { id: 'dashboard', source: { type: 'package', target: name, version: '1.0.0' }, features: {}, state: { status: 'active' } };
    const gateway = await setup({ catalog: { plugins: [row, { ...row, id: 'failed', state: { status: 'failed' } }] } });
    vi.stubEnv('XDG_CACHE_HOME', gateway.dir);
    cleanups.push(() => { vi.unstubAllEnvs(); });
    fs.mkdirSync(gateway.configDir, { recursive: true });
    const config = path.join(gateway.configDir, 'opencode.json');
    fs.writeFileSync(config, JSON.stringify({ plugins: [name] }));
    for (const id of ['1', '2']) {
      const root = path.join(gateway.dir, 'opencode', 'npm', `${name}@latest`, id, 'node_modules', name);
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, version: `${id}.0.0`, exports: { './gui-experimental': './view.cjs' } }));
      fs.writeFileSync(path.join(root, 'view.cjs'), `module.exports = ${id}`);
    }
    expect((await gateway.json('GET', '/api/plugin')).data).toEqual([{ ...row, features: { gui: true } }, expect.objectContaining({ id: 'failed', features: {} })]);
    const url = '/api/plugin/gui?id=dashboard';
    expect(await gateway.json('GET', url)).toMatchObject({ data: { code: 'module.exports = 1' } });
    expect(await gateway.json('GET', '/api/plugin/gui?id=failed')).toMatchObject({ degraded: true });
    fs.writeFileSync(config, '{}');
    expect(await gateway.json('GET', url)).toMatchObject({ degraded: true });
  });

  it('serves active global CJS exports independently and refreshes after local edits', async () => {
    const source = { type: 'local', path: '' };
    const row = { id: 'demo', source, features: { server: true }, state: { status: 'active' } };
    const gateway = await setup({ catalog: { plugins: [row] } });
    source.path = path.join(gateway.configDir, 'demo');
    fs.mkdirSync(source.path, { recursive: true });
    fs.writeFileSync(path.join(source.path, 'package.json'), JSON.stringify({ exports: { './gui-experimental': './gui.cjs' } }));
    const file = path.join(source.path, 'gui.cjs');
    fs.writeFileSync(file, 'module.exports = 1');
    const inventory = async () => (await gateway.json('GET', '/api/plugin')).data[0].features.gui;
    expect(await inventory()).toBeUndefined();
    fs.writeFileSync(path.join(gateway.configDir, 'opencode.jsonc'), JSON.stringify({ plugins: [{ package: './demo', options: { mode: 1 } }] }));
    expect(await inventory()).toBe(true);
    const url = '/api/plugin/gui?id=demo';
    const first = await gateway.call('GET', url);
    expect(await first.json()).toMatchObject({ data: { code: 'module.exports = 1', options: { mode: 1 } } });
    const headers = { 'x-yuri-gui-revision': first.headers.get('x-yuri-gui-revision')! };
    expect((await gateway.call('GET', url, undefined, headers)).headers.get('x-yuri-gui-code')).toBe('cached');
    const changed = vi.fn();
    const stop = gateway.bus.onEvent?.(event => { if (event.type === 'yuri:plugins-changed') changed(); });
    fs.writeFileSync(file, 'module.exports = 2');
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    stop?.();
    expect(await (await gateway.call('GET', url, undefined, headers)).json()).toMatchObject({ data: { code: 'module.exports = 2' } });
    fs.unlinkSync(file);
    fs.writeFileSync(path.join(gateway.dir, 'outside.cjs'), 'private');
    fs.symlinkSync(path.join(gateway.dir, 'outside.cjs'), file);
    expect(await inventory()).toBeUndefined();
    expect(await gateway.json('GET', url)).not.toHaveProperty('data.code');
  });

  it('preserves the exact revision reuse contract', async () => {
    const gateway = await setup({ catalog: { guiBundle: gui } });
    const first = await gateway.call('GET', '/api/plugin/gui?id=wecom');
    expect(first.headers.get('x-yuri-gui-revision')).toBe(REVISION);
    expect(first.headers.get('cache-control')).toBe('private, no-store');
    expect(first.headers.get('x-yuri-gui-code')).toBeNull();
    expect(((await first.json()) as any).data).toEqual(wecom);

    const cached = await gateway.call('GET', '/api/plugin/gui?id=wecom', undefined, {
      'x-yuri-gui-revision': REVISION,
      'if-none-match': '*',
      range: 'bytes=0-1',
    });
    expect(cached.status).toBe(200);
    expect(cached.headers.get('x-yuri-gui-code')).toBe('cached');
    expect(cached.headers.get('cache-control')).toBe('private, no-store');
    expect(((await cached.json()) as any).data).toEqual({ ...wecom, code: '' });
  });

  it('publishes yuri:plugins-changed only when an already-observed plugin GUI revision changes', async () => {
    let currentBundle = { ...wecom };
    const gateway = await setup({ catalog: { guiBundle: (id) => (id === 'wecom' ? currentBundle : null) } });
    const events: CanonicalEvent[] = [];
    const unsubscribe = gateway.bus.onEvent?.((event) => {
      if (event.type === 'yuri:plugins-changed') events.push(event);
    });
    try {
      // First observation establishes baseline without emitting.
      const first = await gateway.call('GET', '/api/plugin/gui?id=wecom');
      expect(first.status).toBe(200);
      expect(events).toHaveLength(0);

      // Same revision (full or cached) emits nothing.
      const second = await gateway.call('GET', '/api/plugin/gui?id=wecom', undefined, {
        'x-yuri-gui-revision': REVISION,
      });
      expect(second.status).toBe(200);
      expect(events).toHaveLength(0);

      // Updated local bundle revision emits one yuri:plugins-changed notification.
      currentBundle = { ...wecom, code: 'export default 2', revision: 'r2' };
      const updated = await gateway.call('GET', '/api/plugin/gui?id=wecom', undefined, {
        'x-yuri-gui-revision': REVISION,
      });
      expect(updated.status).toBe(200);
      expect(events).toHaveLength(1);
      expect(events[0]?.properties).toMatchObject({ source: 'gui.revision', pluginId: 'wecom' });

      // Subsequent reads at r2 do not re-emit.
      const settled = await gateway.call('GET', '/api/plugin/gui?id=wecom');
      expect(settled.status).toBe(200);
      expect(events).toHaveLength(1);
    } finally {
      unsubscribe?.();
    }
  });

  it('strips conditional headers before the upstream handler', async () => {
    let seen: Headers | undefined;
    const gateway = await setup({
      bootstrap: () =>
        Effect.succeed({
          fetch: async (request: Request) => {
            seen = request.headers;
            return Response.json({ location: {}, data: wecom });
          },
        }),
    });
    await gateway.call('GET', '/api/plugin/gui?id=wecom', undefined, {
      'x-yuri-gui-revision': REVISION,
      'if-none-match': '*',
      'if-modified-since': 'x',
      range: 'bytes=0-1',
    });
    for (const name of ['x-yuri-gui-revision', 'if-none-match', 'if-modified-since', 'range']) {
      expect(seen!.get(name)).toBeNull();
    }
    expect(seen!.get('accept-encoding')).toBe('identity');
  });

  it('rejects bad ids and untrusted sources', async () => {
    const gateway = await setup({ catalog: { guiBundle: gui } });
    for (const query of ['', '?id=', '?id=a&id=b']) {
      expect((await gateway.call('GET', `/api/plugin/gui${query}`)).status).toBe(400);
    }
    await gateway.json('POST', '/api/instances', {
      id: 'opencode:remote',
      driverKind: 'opencode-remote',
      scope: { kind: 'remote', endpointUrl: 'http://127.0.0.1:1' },
    });
    for (const response of [
      await gateway.call('GET', '/api/plugin/gui?id=wecom', undefined, { 'x-yuri-runtime-instance': 'opencode:remote' }),
      await gateway.call('GET', '/api/instances/opencode%3Aremote/ext/api/plugin/gui?id=wecom'),
    ]) {
      expect(response.status).toBe(403);
      expect(((await response.json()) as any).code).toBe('GUI_PLUGIN_UNTRUSTED_SOURCE');
    }
  });

  it('degrades silently for a missing bundle and never allows caching', async () => {
    const gateway = await setup({ catalog: { guiBundle: gui } });
    const missing = await gateway.call('GET', '/api/plugin/gui?id=wecom-skill');
    expect(missing.status).toBe(200);
    expect(missing.headers.get('cache-control')).toBe('private, no-store');
    expect(await missing.json()).toEqual({
      degraded: true,
      level: 'L1_SILENT_DEGRADED',
      pluginId: 'wecom-skill',
      skillToolsAvailable: true,
      silent: true,
      reason: 'gui_bundle_unavailable',
    });
    for (const [url, headers, status] of [
      ['/api/plugin/gui', {}, 400],
      ['/api/plugin/gui?id=wecom', { 'x-yuri-runtime-instance': 'nope' }, 404],
    ] as Array<[string, Record<string, string>, number]>) {
      const response = await gateway.call('GET', url, undefined, headers);
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
    }

    for (const status of [501, 503, 500]) {
      const upstream = await setup({
        bootstrap: () => Effect.succeed({ fetch: async () => new Response('x', { status }) }),
      });
      const response = await upstream.call('GET', '/api/plugin/gui?id=wecom');
      expect(response.status).toBe(status === 500 ? 500 : 200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
    }
  });

  it('degrades silently for headless clients and runtimes without GUI support', async () => {
    const gateway = await setup({ catalog: { guiBundle: gui } });
    await gateway.json('POST', '/api/instances', { id: 'acp:claude', driverKind: 'acp', scope: { kind: 'subprocess' } });
    for (const headers of [{ 'x-yuri-gui-capable': '0' }, { 'x-yuri-runtime-instance': 'acp:claude' }] as Array<
      Record<string, string>
    >) {
      const response = await gateway.call('GET', '/api/plugin/gui?id=wecom', undefined, headers);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toMatchObject({
        degraded: true,
        level: 'L1_SILENT_DEGRADED',
        pluginId: 'wecom',
        skillToolsAvailable: true,
        silent: true,
      });
    }
  });
});

describe('YuriPluginHost', () => {
  const native = (gateway: { host: { effect: unknown } }): YuriPlugin => ({
    manifest: { id: 'yuri.demo', version: '1.0.0', name: 'Demo', kind: 'yuri-native', hasGuiBundle: true },
    effect: gateway.host.effect,
    gui: { code: 'native', revision: 'r1' },
    routes: [
      { method: 'GET', pattern: '/api/demo/hello', handler: () => Effect.succeed(Response.json({ from: 'plugin' })) },
      { method: 'GET', pattern: '/api/instances', handler: () => Effect.succeed(Response.json({ hijacked: true })) },
    ],
    tools: [{ name: 'demo', description: 'demo', execute: () => Effect.succeed(null) }],
  });

  it('forwards upstream /api/plugin inventory, merges native plugins, and preserves errors', async () => {
    const upstreamPlugins = [
      {
        id: 'eficy',
        source: { type: 'package', target: '@eficy/opencode2-plugin', version: '0.5.10' },
        features: { server: true, gui: true },
        state: { status: 'active' },
      },
      {
        id: 'taptable',
        source: { type: 'package', target: 'opencode-plugin-taptable', version: '0.1.1' },
        features: { server: true, gui: true },
        state: { status: 'active' },
      },
    ];
    let seenUrl = '';
    const gateway = await setup({
      bootstrap: () =>
        Effect.succeed({
          fetch: async (request: Request) => {
            seenUrl = request.url;
            const url = new URL(request.url);
            if (url.pathname === '/api/plugin') {
              return Response.json({
                location: { directory: url.searchParams.get('location[directory]') ?? '/work' },
                data: upstreamPlugins,
              });
            }
            return new Response('not found', { status: 404 });
          },
        }),
    });

    const first = await gateway.call('GET', '/api/plugin?location%5Bdirectory%5D=%2Fproj');
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('private, no-store');
    expect(seenUrl).toContain('/api/plugin?location%5Bdirectory%5D=%2Fproj');
    expect(await first.json()).toEqual({ location: { directory: '/proj' }, data: upstreamPlugins });

    // Registering a Yuri-native plugin merges it into the upstream envelope without hiding OpenCode plugins.
    await gateway.runtime.runPromise(gateway.host.register(native(gateway)));
    const merged = (await gateway.json('GET', '/api/plugin')) as {
      location: { directory: string };
      data: Array<{ id: string; features?: { gui?: boolean }; source?: { type: string }; state?: { status: string } }>;
    };
    expect(merged.location).toEqual({ directory: '/work' });
    expect(merged.data.map((item) => item.id)).toEqual(['eficy', 'taptable', 'yuri.demo']);
    expect(merged.data[2]).toMatchObject({
      id: 'yuri.demo',
      source: { type: 'builtin' },
      features: { server: true, gui: true },
      state: { status: 'active' },
    });

    // Upstream 404/501 (e.g. runtime without /api/plugin) falls back to native-only envelope.
    const noPluginRuntime = await setup({
      bootstrap: () => Effect.succeed({ fetch: async () => new Response('missing', { status: 404 }) }),
    });
    await noPluginRuntime.runtime.runPromise(noPluginRuntime.host.register(native(noPluginRuntime)));
    const fallback = (await noPluginRuntime.json('GET', '/api/plugin')) as { data: Array<{ id: string }> };
    expect(fallback.data.map((item) => item.id)).toEqual(['yuri.demo']);

    // Upstream 500 must NOT masquerade as an empty inventory.
    const failing = await setup({
      bootstrap: () => Effect.succeed({ fetch: async () => new Response('boom', { status: 500 }) }),
    });
    const failedRes = await failing.call('GET', '/api/plugin');
    expect(failedRes.status).toBe(500);
    expect(failedRes.headers.get('cache-control')).toBe('private, no-store');
  });

  it('mounts native plugins ahead of the runtime fallback but behind core Yuri routes', async () => {
    const gateway = await setup();
    await gateway.runtime.runPromise(gateway.host.register(native(gateway)));
    expect(await gateway.json('GET', '/api/demo/hello')).toEqual({ from: 'plugin' });
    expect(await gateway.json('GET', '/api/instances')).toHaveProperty('instances');
    expect(gateway.host.tools()).toHaveLength(1);
    const bundle = await gateway.call('GET', '/api/plugin/gui?id=yuri.demo');
    expect(bundle.headers.get('x-yuri-gui-revision')).toBe(REVISION);

    const tiers = gateway.router.listRoutes().map((route) => route.tier);
    expect(tiers.indexOf(RouteTier.RUNTIME_FALLBACK)).toBeGreaterThan(tiers.lastIndexOf(RouteTier.YURI_PLUGINS));
  });

  it('rejects a second effect instance and contributions from compat plugins', async () => {
    const gateway = await setup();
    const register = (plugin: YuriPlugin) =>
      gateway.runtime.runPromise(Effect.flip(gateway.host.register(plugin)));
    expect(await register({ ...native(gateway), effect: {} })).toMatchObject({ code: 'EFFECT_INSTANCE_MISMATCH' });
    expect(
      await register({ ...native(gateway), manifest: { ...native(gateway).manifest, kind: 'opencode-compat' } }),
    ).toMatchObject({ code: 'PLUGIN_CONTRIBUTION_REJECTED' });
    expect(gateway.host.list()).toEqual([]);
  });

  it('keeps the plugin configuration routes and preserves JSONC comments', async () => {
    const gateway = await setup();
    const configPath = path.join(gateway.configDir, 'opencode.jsonc');
    fs.mkdirSync(gateway.configDir, { recursive: true });
    fs.writeFileSync(configPath, '{\n  // keep me\n  "plugins": []\n}\n');

    expect((await gateway.call('PUT', '/api/config/plugins', { specs: ['alpha'] })).status).toBe(204);
    expect((await gateway.call('POST', '/api/config/plugins/entry', { spec: 'alpha' })).status).toBe(409);
    const listed = await gateway.json('GET', '/api/config/plugins');
    const { id } = listed.entries[0];
    await gateway.json('PATCH', `/api/config/plugins/entry/${id}`, { options: { a: 1 } });
    expect((await gateway.json('GET', `/api/config/plugins/entry?id=${id}`)).options).toEqual({ a: 1 });
    expect(fs.readFileSync(configPath, 'utf8')).toContain('// keep me');
    expect((await gateway.json('DELETE', `/api/config/plugins/entry/${id}`)).success).toBe(true);

    await gateway.json('POST', '/api/config/plugins/file', { fileName: 'a.js', content: '1' });
    const file = (await gateway.json('GET', '/api/config/plugins')).files[0];
    await gateway.json('PUT', `/api/config/plugins/file/${file.id}`, { content: '2' });
    expect((await gateway.json('GET', `/api/config/plugins/file/${file.id}`)).content).toBe('2');
    expect((await gateway.call('POST', '/api/config/plugins/file', { fileName: '../x.js' })).status).toBe(400);

    const registry = await gateway.json('GET', '/api/config/plugins/registry?specs=alpha%401.0.0');
    expect(registry.results[0]).toMatchObject({ kind: 'npm-ok', hasUpdate: true, latestVersion: '2.0.0' });
  });

  it('keeps remote event streams scoped to one session', async () => {
    const gateway = await setup({
      remoteFetch: (async (url: URL) => {
        if (url.pathname === '/api/event') {
          return new Response(
            'data: {"type":"session.execution.succeeded","data":{"sessionID":"other"}}\n\n' +
              'data: {"type":"session.execution.succeeded","data":{"sessionID":"s1"}}\n\n',
          );
        }
        return Response.json({ data: { id: 's1' } });
      }) as typeof fetch,
    });
    await gateway.json('POST', '/api/instances', {
      id: 'remote',
      driverKind: 'opencode-remote',
      scope: { kind: 'remote', endpointUrl: 'https://remote.example' },
    });
    const events = await gateway.runtime.runPromise(
      Effect.scoped(
        Effect.flatMap(gateway.supervisor.openSession('remote', { directory: '/p' }), (handle) =>
          Stream.runCollect(handle.events),
        ),
      ),
    );
    expect(Array.from(events).map((event) => [event.type, event.sessionId])).toEqual([['turn.completed', 's1']]);
  });
});
