import { Effect } from 'effect';
import { OpenCode } from '@opencode/client';
import { readFleetCatalog } from './models.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayHttpError } from '../../core/errors.ts';
import { GatewayRouter } from '../../core/router.ts';
import { engines, engineProvider } from '../../runtime/agent-turn.ts';
import { openSqliteDb, type SqliteDb } from '../../core/sqlite.ts';
import { createRemoteDelegationService, createRemoteDelegationStore } from './index.ts';
import type {
  AgentHostAccessLike,
  DelegationCaller,
  FleetHostNodeLike,
  HostExecResultLike,
  RemoteDelegationEvent,
  RemoteDelegationPorts,
  RemoteDelegationRecord,
  RemoteDelegationService,
  RemoteTaskLeaseLike,
} from './index.ts';

type Json = Record<string, any>;

const caller: DelegationCaller = { parentKind: 'session', parentId: 'ses_parent', parentDirectory: '/hub/project', model: 'test/alpha' };
const image = { mime: 'image/gif', data: 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' };

const node = (id: string, access: AgentHostAccessLike, over: Partial<FleetHostNodeLike> = {}): FleetHostNodeLike => ({
  id,
  role: id === 'self' ? 'hub' : 'remote',
  name: `${id}-name`,
  instanceId: `inst-${id}`,
  annotations: { alias: `${id}-alias`, tags: [], description: '', agentAccess: access, defaultWorkdir: '/work' },
  projects: [],
  ...over,
});

const execResult = (over: Partial<HostExecResultLike> = {}): HostExecResultLike => ({
  ok: true,
  exitCode: 0,
  signal: null,
  stdout: '',
  stderr: '',
  truncated: false,
  timedOut: false,
  durationMs: 1,
  cwd: '/',
  ...over,
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface FakeSession {
  id: string;
  model?: { providerID: string; id: string };
  directory: string;
  metadata: Json;
  messages: Json[];
  active: boolean;
  waitingInput: boolean;
}

/** Minimal remote Yuri gateway speaking the routes the delegation service uses. */
function createFakeRemote() {
  const sessions = new Map<string, FakeSession>();
  const calls: string[] = [];
  const creates: Json[] = [];
  const switched: Json[] = [];
  const prompts: Array<{ sessionId: string; body: Json }> = [];
  const interrupts: string[] = [];
  const waitQueries: URLSearchParams[] = [];
  const execBodies: Json[] = [];
  const assistantSends: Array<{ assistantId: string; body: Json }> = [];
  const assistantRows: Json[] = [];
  const remote = {
    mode: 'modern' as 'modern' | 'legacy',
    execMode: 'ok' as 'ok' | '404',
    autoReply: undefined as string | undefined,
    failCreate: false,
    ignoreEngine: false,
    rejectFile: false,
    uploads: [] as string[],
    engines: [...engines, 'acp-remote-only'] as string[],
    engineDirectories: [] as Array<string | null>,
    engineStatus: 200,
    unavailable: new Set<string>(),
    failInterrupt: 0,
    releases: 0,
    leases: 0,
    onCreate: undefined as undefined | (() => void),
    sessions,
    calls,
    creates,
    switched,
    prompts,
    interrupts,
    waitQueries,
    execBodies,
    assistantSends,
    assistantRows,

    finish(sessionId: string, text: string, error?: string) {
      const session = sessions.get(sessionId)!;
      const lastUser = [...session.messages].reverse().find((message) => message.type === 'user');
      const id = `${lastUser?.id ?? 'msg_seed'}_reply`;
      session.messages.push({
        id,
        type: 'assistant',
        time: { created: Date.now(), completed: Date.now() },
        content: [{ type: 'text', text }],
        ...(error ? { error: { name: 'UnknownError', data: { message: error } } } : {}),
      });
      session.active = false;
      session.waitingInput = false;
    },

    lease(hostId: string): RemoteTaskLeaseLike {
      remote.leases += 1;
      const request = async (path: string, init: RequestInit = {}): Promise<Response> => {
        const url = new URL(path, 'http://remote.invalid');
        const method = (init.method ?? 'GET').toUpperCase();
        const body: Json | undefined = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push(`${method} ${url.pathname}`);
        const signal = init.signal ?? undefined;
        let match: RegExpMatchArray | null;

        if (method === 'GET' && url.pathname === '/api/engines') {
          remote.engineDirectories.push(url.searchParams.get('directory'));
          if (remote.engineStatus !== 200) return new Response(null, { status: remote.engineStatus });
          return Response.json({ data: remote.engines.map(id => ({ id, name: id, available: !remote.unavailable.has(id),
            models: ['__default__', 'test-model', 'provider/native-v1'].map(id => ({ id, name: id })) })) });
        }
        if (method === 'GET' && (match = url.pathname.match(/^\/api\/session\/(ses_[^/]+)$/))) {
          return Response.json({ data: sessions.get(match[1]!) });
        }
        if (method === 'POST' && url.pathname === '/api/session') {
          remote.onCreate?.();
          if (remote.failCreate) return Response.json({ error: 'boom', code: 'remote_boom' }, { status: 500 });
          const id = `ses_${sessions.size + 1}`;
          creates.push({ hostId, body });
          sessions.set(id, {
            id,
            model: remote.ignoreEngine ? undefined : body!.model,
            directory: body!.location.directory,
            metadata: body!.metadata,
            messages: [],
            active: false,
            waitingInput: false,
          });
          return Response.json({ id, model: sessions.get(id)?.model, location: { directory: body!.location.directory } });
        }
        if (url.pathname.endsWith('/model') && method === 'POST') {
          switched.push(body!.model);
          const session = sessions.get(url.pathname.split('/')[3]!);
          if (session && !remote.ignoreEngine) session.model = body!.model;
          return new Response(null, { status: 204 });
        }
        if ((match = url.pathname.match(/^\/api\/session\/([^/]+)\/prompt$/)) && method === 'POST') {
          const session = sessions.get(match[1]!);
          if (!session) return Response.json({ error: 'missing' }, { status: 404 });
          prompts.push({ sessionId: session.id, body: body! });
          if (remote.rejectFile) return Response.json({ error: `Invalid ${body?.files[0].uri}` }, { status: 400 });
          session.messages.push({ id: body!.id, type: 'user', text: body!.text });
          session.active = true;
          if (remote.autoReply !== undefined) {
            const reply = remote.autoReply;
            setTimeout(() => remote.finish(session.id, reply), 30);
          }
          return Response.json({ id: body!.id });
        }
        if ((match = url.pathname.match(/^\/api\/session\/([^/]+)\/interrupt$/)) && method === 'POST') {
          interrupts.push(match[1]!);
          if (remote.failInterrupt > 0) {
            remote.failInterrupt -= 1;
            return Response.json({ error: 'busy' }, { status: 503 });
          }
          const session = sessions.get(match[1]!);
          if (session) session.active = false;
          return Response.json({});
        }
        if (method === 'GET' && url.pathname === '/api/session/active') {
          return Response.json(
            Object.fromEntries([...sessions.values()].filter((s) => s.active).map((s) => [s.id, { type: 'running' }])),
          );
        }
        if ((match = url.pathname.match(/^\/api\/session\/([^/]+)\/message\/([^/]+)$/)) && method === 'GET') {
          const entry = sessions.get(match[1]!)?.messages.find(row => row.id === match![2]);
          return Response.json({ info: { id: entry?.id, role: entry?.type }, parts: entry?.content });
        }
        if ((match = url.pathname.match(/^\/api\/session\/([^/]+)\/message$/)) && method === 'GET') {
          const session = sessions.get(match[1]!);
          if (!session) return Response.json({ error: 'missing' }, { status: 404 });
          return Response.json({ data: [...session.messages].reverse() });
        }
        if ((match = url.pathname.match(/^\/api\/yuri\/sessions\/([^/]+)\/wait$/)) && method === 'GET') {
          if (remote.mode === 'legacy') return Response.json({ error: 'Not Found' }, { status: 404 });
          waitQueries.push(url.searchParams);
          const since = url.searchParams.get('sinceMessageID') ?? '';
          const deadline = Date.now() + Math.min(Number(url.searchParams.get('timeoutMs') ?? 200), 200);
          for (;;) {
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            const session = sessions.get(match[1]!);
            if (!session) return Response.json({ error: 'missing' }, { status: 404 });
            const reply = session.messages.find(
              (m) => m.type === 'assistant' && m.id > since && (m.time?.completed || m.error),
            );
            if (reply && !session.active) {
              return Response.json({
                sessionID: session.id,
                status: reply.error ? 'failed' : 'completed',
                settled: true,
                messageID: reply.id,
                lastReply: reply.content[0].text,
                ...(reply.error ? { error: reply.error.data.message } : {}),
                updatedAt: Date.now(),
              });
            }
            if (session.waitingInput) {
              return Response.json({ sessionID: session.id, status: 'waiting_input', settled: false });
            }
            if (Date.now() >= deadline) {
              return Response.json({ sessionID: session.id, status: session.active ? 'running' : 'idle', settled: false });
            }
            await sleep(10);
          }
        }
        if (method === 'POST' && url.pathname === '/api/yuri/host/read') return Response.json({}, { status: 404 });
        if (method === 'POST' && url.pathname === '/api/yuri/host/exec') {
          execBodies.push(body!);
          if (remote.execMode === '404') return Response.json({ error: 'Not Found' }, { status: 404 });
          return Response.json(execResult({ stdout: `remote:${body!.command}`, cwd: body!.cwd ?? '/home/remote' }));
        }
        if (method === 'GET' && url.pathname === '/api/fs/home') return Response.json({ home: '/home/remote' });
        if (method === 'GET' && url.pathname === '/api/yuri/assistants/snapshot') {
          return Response.json({ assistants: [{ id: 'ast_1', name: 'first' }, { id: 'ast_2', name: 'pinned', pinned: true }] });
        }
        if (url.pathname.includes('/contact/attachments/uploads/') && method === 'PUT') {
          remote.uploads.push(Buffer.from(await new Response(init.body).arrayBuffer()).toString('base64'));
          return Response.json({ attachmentID: `attachment_${remote.uploads.length}`, mime: new Headers(init.headers).get('content-type') });
        }
        if ((match = url.pathname.match(/^\/api\/yuri\/assistants\/([^/]+)\/messages$/)) && method === 'POST') {
          assistantSends.push({ assistantId: match[1]!, body: body! });
          assistantRows.push({
            messageID: body!.messageID,
            role: 'user',
            turnID: 'turn_1',
            ordinal: 1,
            bubbleIndex: 0,
            status: 'complete',
            parts: [{ type: 'text', text: body!.text }],
          });
          return Response.json({ accepted: true }, { status: 202 });
        }
        if (/^\/api\/yuri\/assistants\/[^/]+\/contact\/messages$/.test(url.pathname) && method === 'GET') {
          return Response.json({ messages: assistantRows });
        }
        return Response.json({ error: 'Not Found' }, { status: 404 });
      };
      return {
        target: { hubId: 'hub-1', hostId, instanceId: `inst-${hostId}` },
        request: (path, init) => request(path, init),
        json: async <T,>(path: string, init?: RequestInit) => (await (await request(path, init)).json()) as T,
        release: () => {
          remote.releases += 1;
        },
      };
    },
  };
  return remote;
}

interface Harness {
  waiting: ReturnType<typeof vi.fn>;
  db: SqliteDb;
  remote: ReturnType<typeof createFakeRemote>;
  service: RemoteDelegationService;
  createService(): RemoteDelegationService;
  settled: RemoteDelegationRecord[];
  events: RemoteDelegationEvent[];
  delegated: Set<string>;
  acquireCalls: string[];
  nodes: Map<string, FleetHostNodeLike>;
  runLocalExec: ReturnType<typeof vi.fn>;
  state: { acquireError?: Error };
  store: ReturnType<typeof createRemoteDelegationStore>;
}

const open: Array<{ db: SqliteDb; services: RemoteDelegationService[] }> = [];

async function harness(localOpenCodeClient?: RemoteDelegationPorts['localOpenCodeClient'], localEngines?: RemoteDelegationPorts['localEngines']): Promise<Harness> {
  const db = await openSqliteDb(':memory:');
  const remote = createFakeRemote();
  const nodes = new Map<string, FleetHostNodeLike>([
    ['self', node('self', 'full')],
    ['remote-1', node('remote-1', 'delegate')],
    ['remote-off', node('remote-off', 'off')],
    ['remote-ro', node('remote-ro', 'read-only')],
    ['remote-full', node('remote-full', 'full')],
    ['remote-nodir', node('remote-nodir', 'delegate', { annotations: { tags: [], description: '', agentAccess: 'delegate' } })],
  ]);
  const settled: RemoteDelegationRecord[] = [];
  const events: RemoteDelegationEvent[] = [];
  const delegated = new Set<string>();
  const acquireCalls: string[] = [];
  const state: { acquireError?: Error } = {};
  const runLocalExec = vi.fn(async (input: { command: string; cwd?: string }) =>
    execResult({ stdout: `local:${input.command}`, cwd: input.cwd ?? '/home/hub' }),
  );
  const waiting = vi.fn(async (_record: RemoteDelegationRecord) => {});
  const ports: RemoteDelegationPorts = {
    localOpenCodeClient,
    localEngines,
    catalog: async () => new Map([['test/alpha', ['high']], ['other/beta', []]]),
    onWaitingInput: waiting,
    db,
    getFleet: async () => ({
      supported: true,
      hubId: 'hub-1',
      self: nodes.get('self')!,
      hosts: [...nodes.values()].filter((entry) => entry.id !== 'self'),
    }),
    resolveHost: async (ref) => {
      const found = [...nodes.values()].find((entry) => entry.id === ref || entry.annotations.alias === ref || entry.name === ref);
      if (!found) throw new GatewayHttpError({ status: 404, code: 'host_not_found', message: `Unknown host ${ref}` });
      return found;
    },
    acquireTask: async (hostId) => {
      acquireCalls.push(hostId);
      if (state.acquireError) throw state.acquireError;
      return remote.lease(hostId);
    },
    runLocalExec,
    isDelegatedSession: async (sessionID) => delegated.has(sessionID),
    publishEvent: (event) => {
      events.push(event);
    },
    onDelegationSettled: async (record) => {
      settled.push(record);
    },
    pollIntervalMs: 20,
    waitChunkMs: 200,
    syncTimeoutMs: 5_000,
  };
  const entry = { db, services: [] as RemoteDelegationService[] };
  open.push(entry);
  const createService = () => {
    const created = createRemoteDelegationService(ports);
    entry.services.push(created);
    return created;
  };
  return {
    db,
    remote,
    service: createService(),
    waiting,
    createService,
    settled,
    events,
    delegated,
    acquireCalls,
    nodes,
    runLocalExec,
    state,
    store: createRemoteDelegationStore(db),
  };
}

afterEach(async () => {
  for (const entry of open.splice(0)) {
    await Promise.all(entry.services.map((service) => service.close()));
    entry.db.close();
  }
});

const settledAs = (h: Harness, id: string, status: string) =>
  vi.waitFor(() => expect(h.service.get(id)?.status).toBe(status), { timeout: 3_000, interval: 10 });

describe('Fleet inline images', () => {
  it('rejects paths, URLs, malformed data, mismatched types and excessive count or combined size before launch', async () => {
    const h = await harness();
    const large = { ...image, data: Buffer.concat([Buffer.from(image.data, 'base64').subarray(0, -1), Buffer.alloc(4 * 1024 * 1024), Buffer.of(0x3b)]).toString('base64') };
    for (const images of [[{ ...image, path: '/outside' }], [{ ...image, uri: 'file:///outside' }],
      [{ ...image, data: 'https://example.org/image' }], [{ ...image, data: image.data + '!' }], [{ ...image, data: 'YQ==' }],
      [{ ...image, mime: 'image/png' }], [{ ...image, mime: 'image/svg+xml' }], Array(9).fill(image), [large, large]]) {
      await expect(h.service.delegate({ host: 'remote-1', prompt: 'inspect', images }, caller)).rejects.toMatchObject({ code: 'validation_error' });
    }
    expect(h.acquireCalls).toEqual([]);
    expect(h.service.list()).toEqual([]);
  });

  it('keeps bytes out of the ledger and events even when the target echoes a rejected data URI', async () => {
    const h = await harness();
    h.remote.rejectFile = true;
    await expect(h.service.delegate({ host: 'remote-1', prompt: 'test', images: [image] }, caller)).rejects.toThrow();
    expect(JSON.stringify(h.db.prepare('SELECT * FROM remote_delegation').all())).not.toContain(image.data);
    expect(JSON.stringify(h.events)).not.toContain(image.data);
  });

  it('uploads assistant images to the selected host and stores only output locators', async () => {
    const h = await harness();
    const record = await h.service.delegate({ host: 'remote-1', prompt: 'inspect', mode: 'assistant', images: [image] }, caller);
    expect(h.remote.uploads).toEqual([image.data]);
    expect(h.remote.assistantSends[0]?.body.parts).toEqual([expect.objectContaining({ type: 'text' }), { type: 'file', attachmentID: 'attachment_1' }]);
    h.remote.assistantRows.push({ role: 'assistant', messageID: 'reply', turnID: 'turn_1', status: 'complete',
      parts: [{ type: 'file', ...image, attachmentID: 'output' }] });
    await settledAs(h, record.id, 'completed');
    expect(h.service.get(record.id)?.report?.artifacts).toEqual([{ messageID: 'reply', mime: image.mime, fileIndex: 0, attachmentID: 'output' }]);
    expect(JSON.stringify(h.db.prepare('SELECT * FROM remote_delegation').all())).not.toContain(image.data);
  });
});

describe('Fleet engine selection', () => {
  it('keeps OpenCode variants from both the built-in dictionary and upstream list', async () => {
    const client = OpenCode.make({ baseUrl: 'http://target.invalid', fetch: (async request => {
      const data = new URL(new Request(request).url).pathname === '/api/provider' ? [{ id: 'p' }] : [
        { providerID: 'p', id: 'builtin', variants: { high: {}, low: {} } },
        { providerID: 'p', id: 'upstream', variants: [{ id: 'medium' }] },
      ];
      return Response.json({ data });
    }) as typeof fetch });
    expect(await readFleetCatalog(client, '/project')).toEqual(new Map([['p/builtin', ['high', 'low']], ['p/upstream', ['medium']]]));
  });

  it('resolves every terminal on the target Host, preserving directory and native model prefixes', async () => {
    const local = vi.fn(async () => { throw new Error('unexpected Hub lookup'); });
    const h = await harness(undefined, local);
    const directory = '/remote/project + #1';
    for (const engine of [...engines, 'acp-remote-only'] as const) {
      const job = await h.service.delegate({ host: 'remote-1', directory, engine, model: 'provider/native-v1', prompt: '/delegate unchanged' }, caller);
      expect(job.engine).toBe(engine);
      const body = h.remote.creates.at(-1)!.body;
      expect(body.model).toEqual({ providerID: engineProvider(engine), id: 'provider/native-v1' });
      expect(body).not.toHaveProperty('agent');
      expect(h.remote.prompts.at(-1)!.body.text).toContain('/delegate unchanged');
      await h.service.cancel(job.id);
    }
    expect(h.remote.engineDirectories).toEqual(Array(engines.length + 1).fill(directory));
    expect(local).not.toHaveBeenCalled();
    expect(h.remote.switched).toEqual([]);
  });

  it('uses the selected directory for discovery and refuses unavailable, missing or legacy CLI targets', async () => {
    const local = vi.fn(async () => ({ data: [{ id: 'pi', available: true, models: [{ id: 'local-only' }] }] }));
    const h = await harness(undefined, local);
    h.remote.unavailable.add('pi');
    const listed = await h.service.listModels('remote-1', '/chosen');
    expect(listed.models).toContain('yuri-cli-acp-remote-only/provider/native-v1');
    expect(listed.models.some(id => id.startsWith('yuri-cli-pi/'))).toBe(false);
    expect(listed.engines.find(row => row.id === 'pi')?.available).toBe(false);
    expect(h.remote.engineDirectories).toEqual(['/chosen']);
    const task = { host: 'remote-1', prompt: 'inspect' };
    await expect(h.service.delegate({ ...task, engine: 'pi' }, caller)).rejects.toMatchObject({ code: 'delegation_engine_unavailable' });
    await expect(h.service.delegate({ ...task, engine: 'acp-other' }, caller)).rejects.toMatchObject({ code: 'delegation_engine_unavailable' });
    await expect(h.service.delegate({ ...task, model: 'yuri-cli-codex/missing' }, caller)).rejects.toMatchObject({ code: 'delegation_model_unavailable' });
    await expect(h.service.delegate({ ...task, model: 'yuri-cli-unknown/native' }, caller)).rejects.toMatchObject({ code: 'validation_error' });
    await expect(h.service.delegate({ ...task, engine: 'pi', model: 'yuri-cli-codex/test-model' }, caller)).rejects.toMatchObject({ code: 'validation_error' });
    await expect(h.service.delegate({ ...task, model: { providerID: 'yuri-cli-pi', modelID: 'test-model', variant: 'high' } }, caller)).rejects.toMatchObject({ code: 'validation_error' });
    h.remote.engineStatus = 404;
    expect((await h.service.listModels('remote-1')).models).toEqual(['test/alpha', 'other/beta']);
    h.remote.engineStatus = 503;
    await expect(h.service.listModels('remote-1')).rejects.toMatchObject({ code: 'engine_catalog_unavailable' });
    expect(h.remote.creates).toEqual([]);
    expect(local).not.toHaveBeenCalled();
    expect((await h.service.listModels('self', '/local')).models).toContain('yuri-cli-pi/local-only');
    expect(local).toHaveBeenCalledWith('/local', undefined, undefined);
    await expect(h.service.listModels('remote-off')).rejects.toMatchObject({ status: 403 });
    expect(h.remote.leases).toBe(h.remote.releases);
  });

  it('keeps the current terminal on follow-up, switches by model and verifies before prompting', async () => {
    const h = await harness();
    h.remote.autoReply = 'done';
    const first = await h.service.delegate({ host: 'remote-1', model: 'yuri-cli-acp-remote-only/provider/native-v1', wait: 'sync', prompt: 'start' }, caller);
    expect(first.engine).toBe('acp-remote-only');
    const input = { delegationId: first.id, prompt: 'continue', wait: 'sync' } as const;
    await h.service.delegate(input, caller);
    expect(h.remote.switched).toEqual([]);
    const next = await h.service.delegate({ ...input, model: 'yuri-cli-codex/test-model' }, caller);
    expect(next.engine).toBe('codex');
    const original = await h.service.delegate({ ...input, model: 'test/alpha' }, caller);
    expect(original.engine).toBe('opencode');
    expect(h.remote.switched).toEqual([{ providerID: 'yuri-cli-codex', id: 'test-model' }, { providerID: 'test', id: 'alpha' }]);
    h.remote.ignoreEngine = true;
    await expect(h.service.delegate({ ...input, model: 'yuri-cli-omp/__default__' }, caller)).rejects.toMatchObject({ code: 'delegation_engine_mismatch' });
    expect(h.remote.prompts).toHaveLength(4);
    expect(h.remote.creates).toHaveLength(1);
  });

  it('creates a local session with the target model and preserves the local authorization boundary', async () => {
    const create = vi.fn(async (input: Json) => ({ id: 'ses_local', model: input.model }));
    const prompt = vi.fn(async () => ({}));
    const interrupt = vi.fn(async () => ({}));
    const local = vi.fn(async () => Response.json({ data: [{ id: 'pi', available: true, models: [{ id: '__default__' }] }] }));
    const h = await harness(() => ({
      session: { create, prompt, interrupt, active: async () => ({}) }, message: { list: async () => [] },
    }), local);
    const record = await h.service.delegate({ host: 'self', engine: 'pi', prompt: 'inspect', images: [image] }, caller);
    expect(prompt).toHaveBeenCalledWith(expect.objectContaining({ files: [{ uri: `data:${image.mime};base64,${image.data}` }] }), undefined);
    expect(local).toHaveBeenCalledWith('/work', undefined, 'pi');
    expect(create.mock.calls[0]![0]).toMatchObject({ model: { providerID: 'yuri-cli-pi', id: '__default__' }, location: { directory: '/work' } });
    expect(create.mock.calls[0]![0]).not.toHaveProperty('agent');
    expect(record).toMatchObject({ engine: 'pi', remoteSessionId: 'ses_local' });
    expect(prompt).toHaveBeenCalledTimes(1);
    await h.service.cancel(record.id);
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(h.acquireCalls).toEqual([]);
  });

  it('persists engine through restart, retry and follow-up, rejecting changes and target drift', async () => {
    const h = await harness();
    h.remote.autoReply = 'done';
    const input = { host: 'remote-1', prompt: 'inspect', launchKey: 'worker', wait: 'sync' } as const;
    const first = await h.service.delegate({ ...input, engine: 'codex' }, caller);
    expect(h.remote.creates[0]!.body).toMatchObject({ model: { providerID: 'yuri-cli-codex', id: '__default__' }, metadata: { yuri: { delegatedFrom: { delegationId: first.id } } } });
    expect(h.remote.switched).toEqual([]);
    await h.service.close();
    const service = h.createService();
    expect(await service.delegate(input, caller)).toMatchObject({ id: first.id, engine: 'codex' });
    await expect(service.delegate({ ...input, engine: 'omp' }, caller)).rejects.toMatchObject({ code: 'launch_key_conflict' });
    const follow = { delegationId: first.id, prompt: 'continue', wait: 'sync' } as const;
    await expect(service.delegate({ ...follow, engine: 'antigravity' }, caller)).rejects.toMatchObject({ code: 'delegation_engine_mismatch' });
    expect(await service.delegate(follow, caller)).toMatchObject({ id: first.id, engine: 'codex', status: 'completed' });
    h.remote.sessions.get(first.remoteSessionId!)!.model = { providerID: 'test', id: 'alpha' };
    await expect(service.delegate(follow, caller)).rejects.toMatchObject({ code: 'delegation_engine_mismatch' });
    expect(h.remote.creates).toHaveLength(1);
    expect(h.remote.prompts).toHaveLength(2);
  });

  it('blocks unauthorised targets, assistant overrides, legacy hosts and ignored model fields before prompting', async () => {
    const h = await harness();
    const input = { host: 'remote-1', prompt: 'inspect', engine: 'claude-code' } as const;
    await expect(h.service.delegate({ ...input, host: 'remote-ro' }, caller)).rejects.toMatchObject({ status: 403 });
    await expect(h.service.delegate({ ...input, mode: 'assistant' }, caller)).rejects.toMatchObject({ status: 400 });
    expect(h.acquireCalls).toEqual([]);
    h.remote.engineStatus = 404;
    await expect(h.service.delegate(input, caller)).rejects.toMatchObject({ code: 'delegation_engine_unavailable' });
    expect(h.remote.creates).toHaveLength(0);
    h.remote.engineStatus = 200;
    h.remote.ignoreEngine = true;
    await expect(h.service.delegate(input, caller)).rejects.toMatchObject({ code: 'delegation_engine_mismatch' });
    expect(h.remote.prompts).toEqual([]);
    expect(h.remote.leases).toBe(h.remote.releases);
  });

  it('migrates existing ledger rows without assigning them an engine', async () => {
    const h = await harness();
    h.store.insertPending({ ...caller, id: 'old', launchKey: 'old-key', hostId: 'remote-1', hostName: 'old', mode: 'coding-agent', prompt: 'old' });
    h.db.exec('ALTER TABLE remote_delegation DROP COLUMN engine');
    const store = createRemoteDelegationStore(h.db);
    expect(store.getById('old')?.prompt).toBe('old');
    expect(store.getById('old')?.engine).toBeUndefined();
    expect((await h.service.delegate({ host: 'remote-1', engine: 'antigravity', prompt: 'new' }, caller)).engine).toBe('antigravity');
  });

  it('resumes a pending launch with its stored engine and only creates a matching model', async () => {
    const h = await harness();
    h.store.insertPending({ ...caller, id: 'pending', launchKey: 'retry', hostId: 'remote-1', hostName: 'worker',
      mode: 'coding-agent', engine: 'codex', directory: '/work', prompt: 'inspect' });
    const retry = { host: 'remote-1', launchKey: 'retry', prompt: 'inspect' };
    await expect(h.service.delegate({ ...retry, model: 'test/alpha' }, caller)).rejects.toMatchObject({ status: 409 });
    expect(h.remote.creates).toHaveLength(0);
    const record = await h.service.delegate({ ...retry, model: 'yuri-cli-codex/test-model' }, caller);
    expect(record.id).toBe('pending');
    expect(h.remote.creates[0]?.body.model).toEqual({ providerID: 'yuri-cli-codex', id: 'test-model' });
    expect(h.remote.switched).toEqual([]);
    expect(h.remote.prompts).toHaveLength(1);
  });
});

describe('Record-Before-Launch and launchKey idempotency', () => {
  it('persists pending before contacting the remote and replays by launchKey', async () => {
    const h = await harness();
    let observed: string | undefined;
    h.remote.onCreate = () => {
      observed = h.store.getByLaunchKey('lk-1')?.status;
    };
    const first = await h.service.delegate({ host: 'remote-1', prompt: 'build it', launchKey: 'lk-1' }, caller);
    expect(observed).toBe('pending');
    expect(first.status).toBe('running');
    expect(first.remoteSessionId).toBe('ses_1');
    expect(first.target).toEqual({ hubId: 'hub-1', hostId: 'remote-1', instanceId: 'inst-remote-1' });

    const replay = await h.service.delegate({ host: 'remote-1', prompt: 'build it', launchKey: 'lk-1' }, caller);
    expect(replay.id).toBe(first.id);
    expect(h.remote.creates).toHaveLength(1);
    expect(h.remote.prompts).toHaveLength(1);
  });

  it('marks the record failed (never dangling) when the remote launch fails', async () => {
    const h = await harness();
    h.remote.failCreate = true;
    await expect(
      h.service.delegate({ host: 'remote-1', prompt: 'build it', launchKey: 'lk-fail' }, caller),
    ).rejects.toMatchObject({ status: 502, code: 'remote_boom' });

    const rows = h.service.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'failed', errorCode: 'remote_boom', launchKey: 'lk-fail' });
    expect(rows.some((row) => row.status === 'pending')).toBe(false);

    h.remote.failCreate = false;
    const replay = await h.service.delegate({ host: 'remote-1', prompt: 'build it', launchKey: 'lk-fail' }, caller);
    expect(replay.status).toBe('failed');
    expect(h.remote.creates).toHaveLength(0);
  });

  it('resumes a launch that is still pending without a remote session', async () => {
    const h = await harness();
    h.store.insertPending({
      id: 'dlg_stale',
      launchKey: 'lk-resume',
      parentKind: caller.parentKind,
      parentId: caller.parentId,
      hostId: 'remote-1',
      hostName: 'remote-1-name',
      mode: 'coding-agent',
      directory: '/work',
      prompt: 'resume me',
    });
    const resumed = await h.service.delegate({ host: 'remote-1', prompt: 'resume me', launchKey: 'lk-resume' }, caller);
    expect(resumed.id).toBe('dlg_stale');
    expect(resumed.status).toBe('running');
    expect(h.remote.creates).toHaveLength(1);
  });

  it('rejects a launchKey owned by another caller', async () => {
    const h = await harness();
    await h.service.delegate({ host: 'remote-1', prompt: 'a', launchKey: 'lk-shared' }, caller);
    await expect(
      h.service.delegate({ host: 'remote-1', prompt: 'a', launchKey: 'lk-shared' }, { parentKind: 'session', parentId: 'other' }),
    ).rejects.toMatchObject({ status: 409, code: 'launch_key_conflict' });
  });

  it('falls back to the remote home directory when no workdir or project is known', async () => {
    const h = await harness();
    const record = await h.service.delegate({ host: 'remote-nodir', prompt: 'x' }, caller);
    expect(record.directory).toBe('/home/remote');
    expect(h.remote.creates[0]!.body.location.directory).toBe('/home/remote');
  });
});

describe('agentAccess boundaries', () => {
  it.each(['remote-off', 'remote-ro', 'remote-1'])('blocks file access on %s before acquiring a lease', async host => {
    const h = await harness();
    await expect(h.service.fileOnHost('read', { host, path: 'a' }, caller)).rejects.toMatchObject({ code: 'host_access_denied' });
    await expect(h.service.fileOnHost('write', { host, path: 'a', content: '' }, caller)).rejects.toMatchObject({ code: 'host_access_denied' });
    expect(h.acquireCalls).toEqual([]);
  });

  it('never reads a local file for a legacy remote', async () => {
    const h = await harness();
    await expect(h.service.fileOnHost('read', { host: 'remote-full', path: 'package.json' }, caller)).rejects.toMatchObject({ code: 'remote_read_unsupported' });
    expect(h.remote.releases).toBe(h.remote.leases);
  });
  it.each(['remote-off', 'remote-ro'])('%s refuses delegation and host_exec', async (host) => {
    const h = await harness();
    await expect(h.service.delegate({ host, prompt: 'x' }, caller)).rejects.toMatchObject({
      status: 403,
      code: 'host_access_denied',
    });
    await expect(h.service.execOnHost({ host, command: 'ls' }, caller)).rejects.toMatchObject({
      status: 403,
      code: 'host_access_denied',
    });
    expect(h.acquireCalls).toEqual([]);
    expect(h.service.list()).toHaveLength(0);
  });

  it('delegate access allows delegation but not host_exec', async () => {
    const h = await harness();
    await expect(h.service.delegate({ host: 'remote-1', prompt: 'x' }, caller)).resolves.toMatchObject({ status: 'running' });
    await expect(h.service.execOnHost({ host: 'remote-1', command: 'ls' }, caller)).rejects.toMatchObject({
      code: 'host_access_denied',
      details: { access: 'delegate', requested: 'exec', suggestedOperation: 'delegate' },
    });
  });

  it('full access allows both', async () => {
    const h = await harness();
    await expect(h.service.delegate({ host: 'remote-full', prompt: 'x' }, caller)).resolves.toMatchObject({ status: 'running' });
    await expect(h.service.execOnHost({ host: 'remote-full', command: 'ls' }, caller)).resolves.toMatchObject({ ok: true });
  });

  it('listFleet hides off nodes and narrows by capability', async () => {
    const h = await harness();
    const ids = (await h.service.listFleet()).map((entry) => entry.id);
    expect(ids).toContain('self');
    expect(ids).not.toContain('remote-off');
    expect(ids).toContain('remote-ro');
    expect((await h.service.listFleet({ capability: 'delegate' })).map((entry) => entry.id)).not.toContain('remote-ro');
    expect((await h.service.listFleet({ capability: 'exec', includeSelf: false })).map((entry) => entry.id)).toEqual(['remote-full']);
  });
});

describe('Anti-Loop', () => {
  it('denies delegate and host_exec from a delegated session before touching any host', async () => {
    const h = await harness();
    h.delegated.add('ses_child');
    const child: DelegationCaller = { parentKind: 'session', parentId: 'ses_child' };
    await expect(h.service.fileOnHost('grep', { host: 'remote-full', path: '.', pattern: 'x' }, child)).rejects.toMatchObject({ code: 'delegation_recursion_denied' });
    await expect(h.service.delegate({ host: 'remote-1', prompt: 'x' }, child)).rejects.toMatchObject({
      status: 403,
      code: 'delegation_recursion_denied',
    });
    await expect(h.service.execOnHost({ host: 'remote-full', command: 'ls' }, child)).rejects.toMatchObject({
      status: 403,
      code: 'delegation_recursion_denied',
    });
    expect(h.acquireCalls).toEqual([]);
    expect(h.service.list()).toHaveLength(0);
    await expect(
      h.service.delegate({ host: 'remote-1', prompt: 'x' }, { parentKind: 'assistant', parentId: 'ast_local', model: caller.model }),
    ).resolves.toMatchObject({ status: 'running' });
  });
});

describe('async delegation', () => {
  it('prefers explicit choices then host settings then the real parent model, with no silent variant change', async () => {
    const h = await harness();
    const input = { host: 'remote-1', prompt: 'check' };
    const parent = { ...caller, model: { providerID: 'test', modelID: 'alpha', variant: 'high' } };
    await expect(h.service.delegate(input, { ...parent, model: { ...parent.model, variant: 'unsupported' } }))
      .rejects.toMatchObject({ code: 'delegation_model_unavailable', details: { variants: ['high'] } });
    const script = { parentKind: 'api' as const, parentId: 'script:task1' };
    await expect(h.service.delegate(input, script)).rejects.toMatchObject({ code: 'delegation_model_required' });
    expect(h.remote.creates).toHaveLength(0);
    await h.service.delegate(input, parent);
    const host = h.nodes.get(input.host)!;
    h.nodes.set(input.host, { ...host, annotations: { ...host.annotations, defaultModel: 'other/beta' } });
    await h.service.delegate(input, parent);
    await h.service.delegate(input, script);
    await h.service.delegate({ ...input, model: { ...parent.model, variant: 'default' } }, parent);
    expect(h.remote.switched).toEqual([
      { providerID: 'test', id: 'alpha', variant: 'high' },
      { providerID: 'other', id: 'beta' },
      { providerID: 'other', id: 'beta' },
      { providerID: 'test', id: 'alpha' },
    ]);
  });

  it('refuses unavailable inheritance before creation and lets the host choose the retry', async () => {
    const h = await harness();
    const parent = { ...caller, model: 'absent/beta' };
    await expect(h.service.delegate({ host: 'remote-1', prompt: 'check' }, parent)).rejects.toMatchObject({
      code: 'delegation_model_unavailable', details: { suggestions: ['other/beta'] },
    });
    await expect(h.service.delegate({ host: 'remote-1', prompt: 'x', model: 'broken' }, caller)).rejects.toMatchObject({ code: 'validation_error' });
    expect(h.remote.creates).toHaveLength(0);
    expect(h.remote.prompts).toHaveLength(0);
    await h.service.delegate({ host: 'remote-1', prompt: 'check', model: 'other/beta' }, parent);
    expect(h.remote.prompts).toHaveLength(1);
  });
  it('follows /wait chunks to a settled report and wakes the parent', async () => {
    const h = await harness();
    const record = await h.service.delegate({ host: 'remote-1-alias', prompt: 'run the suite' }, caller);
    expect(record).toMatchObject({ status: 'running', directory: '/work', mode: 'coding-agent', hostAlias: 'remote-1-alias' });

    expect(h.remote.creates[0]!.body.metadata).toEqual({
      yuri: {
        delegatedFrom: {
          hubId: 'hub-1',
          hubName: 'self-name',
          parentKind: 'session',
          parentId: 'ses_parent',
          delegationId: record.id,
        },
      },
    });
    const prompt = h.remote.prompts[0]!.body;
    expect(prompt.id).toBe(record.remoteMessageId);
    expect(prompt.text.startsWith(`[Yuri Remote Delegation from "self-name" | delegationId=${record.id}]\n`)).toBe(true);
    expect(prompt.text.endsWith('run the suite')).toBe(true);

    await vi.waitFor(() => expect(h.remote.waitQueries.length).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
    expect(h.remote.waitQueries[0]!.get('sinceMessageID')).toBe(record.remoteMessageId);
    expect(h.settled).toHaveLength(0);

    h.remote.finish('ses_1', 'All 42 tests passed.');
    await vi.waitFor(() => expect(h.settled).toHaveLength(1), { timeout: 3_000 });
    const final = h.service.get(record.id)!;
    expect(final.status).toBe('completed');
    expect(final.report).toMatchObject({ reply: 'All 42 tests passed.', messageID: `${record.remoteMessageId}_reply` });
    expect(final.completedAt).toBeTypeOf('number');
    expect(h.settled[0]!.id).toBe(record.id);
    expect(h.events.some((event) => event.type === 'yuri:remote-delegation-updated')).toBe(true);
    expect(h.remote.releases).toBe(h.remote.leases);
  });

  it('records a failed remote turn and wakes the parent', async () => {
    const h = await harness();
    const record = await h.service.delegate({ host: 'remote-1', prompt: 'x' }, caller);
    h.remote.finish('ses_1', 'partial', 'model exploded');
    await vi.waitFor(() => expect(h.settled).toHaveLength(1), { timeout: 3_000 });
    expect(h.service.get(record.id)).toMatchObject({
      status: 'failed',
      errorCode: 'remote_session_failed',
      errorMessage: 'model exploded',
    });
  });

  it('truncates oversized replies at 16000 characters', async () => {
    const h = await harness();
    const record = await h.service.delegate({ host: 'remote-1', prompt: 'x' }, caller);
    h.remote.finish('ses_1', 'x'.repeat(20_000));
    await settledAs(h, record.id, 'completed');
    const report = h.service.get(record.id)!.report!;
    expect(report.reply).toHaveLength(16_000);
    expect(report.truncated).toBe(true);
  });

  it('mirrors a remote waiting_input state and recovers to running', async () => {
    const h = await harness();
    const record = await h.service.delegate({ host: 'remote-1', prompt: 'x' }, caller);
    h.remote.sessions.get('ses_1')!.waitingInput = true;
    await settledAs(h, record.id, 'waiting_input');
    await sleep(65);
    expect(h.waiting).toHaveBeenCalledTimes(1);
    expect(h.settled).toHaveLength(0);
    h.remote.sessions.get('ses_1')!.waitingInput = false;
    await settledAs(h, record.id, 'running');
    expect(h.service.get(record.id)?.report).toBeUndefined();
    h.remote.finish('ses_1', 'done');
    await vi.waitFor(() => expect(h.settled).toHaveLength(1));
  });

  it('returns blocked sync calls promptly and delivers completion later', async () => {
    const h = await harness();
    const pending = h.service.delegate({ host: 'remote-1', prompt: 'check', wait: 'sync' }, caller);
    await vi.waitFor(() => expect(h.remote.prompts).toHaveLength(1));
    h.remote.sessions.get('ses_1')!.waitingInput = true;
    expect((await pending).status).toBe('waiting_input');
    expect(h.waiting).not.toHaveBeenCalled();
    h.remote.finish('ses_1', 'done');
    await vi.waitFor(() => expect(h.settled).toHaveLength(1));
  });

  it('fails immediately on a terminal authority error', async () => {
    const h = await harness();
    const record = await h.service.delegate({ host: 'remote-1', prompt: 'x' }, caller);
    h.state.acquireError = Object.assign(new Error('instance changed'), { code: 'remote_instance_mismatch' });
    await vi.waitFor(() => expect(h.settled).toHaveLength(1), { timeout: 3_000 });
    expect(h.service.get(record.id)).toMatchObject({ status: 'failed', errorCode: 'remote_instance_mismatch' });
  });
});

describe('older remote without /wait', () => {
  it('falls back to session.active + session.messages polling', async () => {
    const h = await harness();
    h.remote.mode = 'legacy';
    const record = await h.service.delegate({ host: 'remote-1', prompt: 'legacy job' }, caller);
    await sleep(80);
    expect(h.service.get(record.id)!.status).toBe('running');
    expect(h.remote.calls).toContain('GET /api/session/active');

    h.remote.finish('ses_1', 'legacy done');
    await vi.waitFor(() => expect(h.settled).toHaveLength(1), { timeout: 3_000 });
    expect(h.service.get(record.id)).toMatchObject({ status: 'completed', report: { reply: 'legacy done' } });
    expect(h.remote.calls.filter((call) => call === 'GET /api/yuri/sessions/ses_1/wait')).toHaveLength(1);
    expect(h.remote.calls).toContain('GET /api/session/ses_1/message');
  });

  it('does not settle on a completed assistant message while the session is still active', async () => {
    const h = await harness();
    h.remote.mode = 'legacy';
    const record = await h.service.delegate({ host: 'remote-1', prompt: 'x' }, caller);
    h.remote.finish('ses_1', 'intermediate step');
    h.remote.sessions.get('ses_1')!.active = true;
    await sleep(100);
    expect(h.service.get(record.id)!.status).toBe('running');
    h.remote.sessions.get('ses_1')!.active = false;
    await settledAs(h, record.id, 'completed');
  });
});

describe('sync delegation', () => {
  it('returns the report directly without firing the async parent wake-up', async () => {
    const h = await harness();
    h.remote.autoReply = 'sync result';
    const record = await h.service.delegate({ host: 'remote-1', prompt: 'quick', wait: 'sync' }, caller);
    expect(record.status).toBe('completed');
    expect(record.report?.reply).toBe('sync result');
    await sleep(100);
    expect(h.settled).toHaveLength(0);
  });

  it('stops waiting on abort but still wakes the parent later', async () => {
    const h = await harness();
    const controller = new AbortController();
    const pending = h.service.delegate({ host: 'remote-1', prompt: 'slow', wait: 'sync' }, caller, controller.signal);
    await vi.waitFor(() => expect(h.remote.prompts).toHaveLength(1), { timeout: 2_000 });
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    h.remote.finish('ses_1', 'late');
    await vi.waitFor(() => expect(h.settled).toHaveLength(1), { timeout: 3_000 });
  });
});

describe('follow-up', () => {
  it('reuses the same remote session and refreshes the report', async () => {
    const h = await harness();
    h.remote.autoReply = 'first answer';
    const first = await h.service.delegate({ host: 'remote-1', prompt: 'step one', wait: 'sync' }, caller);
    expect(first.status).toBe('completed');

    h.remote.autoReply = 'second answer';
    const second = await h.service.delegate({ delegationId: first.id, prompt: 'step two', wait: 'sync' }, caller);
    expect(second.id).toBe(first.id);
    expect(second.remoteSessionId).toBe(first.remoteSessionId);
    expect(second.status).toBe('completed');
    expect(second.report?.reply).toBe('second answer');
    expect(second.prompt).toBe('step two');
    expect(h.remote.creates).toHaveLength(1);
    expect(h.remote.prompts).toHaveLength(2);
    expect(h.remote.prompts[1]!.sessionId).toBe(first.remoteSessionId);
    expect(h.remote.prompts[1]!.body.id).not.toBe(h.remote.prompts[0]!.body.id);
    expect(h.remote.prompts[1]!.body.id > h.remote.prompts[0]!.body.id).toBe(true);
  });

  it('refuses a follow-up while the delegation is still running or belongs to another parent', async () => {
    const h = await harness();
    const record = await h.service.delegate({ host: 'remote-1', prompt: 'x' }, caller);
    await expect(h.service.delegate({ delegationId: record.id, prompt: 'more' }, caller)).rejects.toMatchObject({
      status: 409,
      code: 'delegation_busy',
    });
    await expect(
      h.service.delegate({ delegationId: record.id, prompt: 'more' }, { parentKind: 'session', parentId: 'someone-else' }),
    ).rejects.toMatchObject({ status: 403, code: 'delegation_forbidden' });
    await expect(h.service.delegate({ delegationId: 'dlg_missing', prompt: 'more' }, caller)).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe('two-way cancel reconciliation', () => {
  it('records stop_owed, aborts the remote and confirms cancelled', async () => {
    const h = await harness();
    const record = await h.service.delegate({ host: 'remote-1', prompt: 'long task' }, caller);
    const cancelled = await h.service.cancel(record.id);
    expect(h.remote.interrupts).toEqual(['ses_1']);
    expect(cancelled).toMatchObject({ status: 'cancelled', stopOwed: false, stopCount: 1 });
    await sleep(60);
    expect(h.settled).toHaveLength(0);
    expect((await h.service.cancel(record.id)).status).toBe('cancelled');
    expect(h.remote.interrupts).toHaveLength(1);
  });

  it('keeps the stop owed until the remote abort succeeds', async () => {
    const h = await harness();
    const record = await h.service.delegate({ host: 'remote-1', prompt: 'long task' }, caller);
    h.remote.failInterrupt = 2;
    const cancelled = await h.service.cancel(record.id);
    expect(h.remote.interrupts).toHaveLength(3);
    expect(cancelled).toMatchObject({ status: 'cancelled', stopOwed: false });
  });

  it('cancels a pending delegation that never reached the remote', async () => {
    const h = await harness();
    h.store.insertPending({
      id: 'dlg_pending',
      launchKey: 'lk-pending',
      parentKind: 'api',
      parentId: 'x',
      hostId: 'remote-1',
      hostName: 'remote-1-name',
      mode: 'coding-agent',
      prompt: 'x',
    });
    await expect(h.service.cancel('dlg_pending')).resolves.toMatchObject({ status: 'cancelled' });
    expect(h.acquireCalls).toEqual([]);
  });
});

describe('restart recovery', () => {
  it('re-attaches followers for running delegations', async () => {
    const h = await harness();
    const record = await h.service.delegate({ host: 'remote-1', prompt: 'long' }, caller);
    await h.service.close();

    const restarted = h.createService();
    h.remote.finish('ses_1', 'finished after restart');
    await vi.waitFor(() => expect(h.settled).toHaveLength(1), { timeout: 3_000 });
    expect(restarted.get(record.id)).toMatchObject({ status: 'completed', report: { reply: 'finished after restart' } });
  });

  it('pays an owed stop after restart', async () => {
    const h = await harness();
    const record = await h.service.delegate({ host: 'remote-1', prompt: 'long' }, caller);
    await h.service.close();
    h.store.requestStop(record.id);

    const restarted = h.createService();
    await vi.waitFor(() => expect(restarted.get(record.id)?.status).toBe('cancelled'), { timeout: 3_000 });
    expect(restarted.get(record.id)!.stopOwed).toBe(false);
    expect(h.remote.interrupts).toEqual(['ses_1']);
  });

  it('fails dangling pending launches instead of leaving them open', async () => {
    const h = await harness();
    h.store.insertPending({
      id: 'dlg_dangling',
      launchKey: 'lk-dangling',
      parentKind: 'api',
      parentId: 'x',
      hostId: 'remote-1',
      hostName: 'remote-1-name',
      mode: 'coding-agent',
      prompt: 'x',
    });
    const restarted = h.createService();
    expect(restarted.get('dlg_dangling')).toMatchObject({ status: 'failed', errorCode: 'launch_interrupted' });
  });
});

describe('assistant mode', () => {
  it('delegates to the pinned remote assistant and reads the settled contact reply', async () => {
    const h = await harness();
    const record = await h.service.delegate({ host: 'remote-1', prompt: 'summarize inbox', mode: 'assistant' }, caller);
    expect(record).toMatchObject({ status: 'running', mode: 'assistant', remoteAssistantId: 'ast_2' });
    expect(h.remote.assistantSends[0]!.assistantId).toBe('ast_2');
    expect(h.remote.assistantSends[0]!.body.messageID).toBe(record.remoteMessageId);
    expect(h.remote.assistantSends[0]!.body.text).toContain('delegationId=');
    expect(h.remote.creates).toHaveLength(0);

    h.remote.assistantRows.push({
      messageID: 'msg_assistant_reply',
      role: 'assistant',
      turnID: 'turn_1',
      ordinal: 2,
      bubbleIndex: 0,
      status: 'complete',
      parts: [{ type: 'text', text: 'Inbox is clear.' }],
    });
    await vi.waitFor(() => expect(h.settled).toHaveLength(1), { timeout: 3_000 });
    expect(h.service.get(record.id)).toMatchObject({
      status: 'completed',
      report: { reply: 'Inbox is clear.', messageID: 'msg_assistant_reply' },
    });
  });

  it('refuses assistant delegation to the local host', async () => {
    const h = await harness();
    await expect(h.service.delegate({ host: 'self', prompt: 'x', mode: 'assistant' }, caller)).rejects.toMatchObject({
      status: 400,
    });
  });
});

describe('host_exec', () => {
  it('runs locally for self', async () => {
    const h = await harness();
    const result = await h.service.execOnHost({ host: 'self', command: 'uname -a', cwd: '/tmp', timeoutMs: 5_000 }, caller);
    expect(h.runLocalExec).toHaveBeenCalledWith({ command: 'uname -a', cwd: '/tmp', timeoutMs: 5_000 }, undefined);
    expect(result.stdout).toBe('local:uname -a');
    expect(h.acquireCalls).toEqual([]);
  });

  it('forwards to the remote gateway and releases the lease', async () => {
    const h = await harness();
    const result = await h.service.execOnHost({ host: 'remote-full', command: 'nproc', maxOutputBytes: 2048 }, caller);
    expect(result.stdout).toBe('remote:nproc');
    expect(h.remote.execBodies[0]).toEqual({ command: 'nproc', maxOutputBytes: 2048 });
    expect(h.remote.releases).toBe(h.remote.leases);
  });

  it('reports remote_exec_unsupported for an older remote gateway', async () => {
    const h = await harness();
    h.remote.execMode = '404';
    await expect(h.service.execOnHost({ host: 'remote-full', command: 'ls' }, caller)).rejects.toMatchObject({
      status: 501,
      code: 'remote_exec_unsupported',
      message: 'Remote host gateway does not support direct host_exec yet; upgrade the remote host or use remote_delegate.',
    });
    expect(h.remote.releases).toBe(h.remote.leases);
  });

  it('validates the command', async () => {
    const h = await harness();
    await expect(h.service.execOnHost({ host: 'self', command: '   ' }, caller)).rejects.toMatchObject({ status: 400 });
    await expect(h.service.execOnHost({ host: 'self', command: 'a\0b' }, caller)).rejects.toMatchObject({ status: 400 });
    await expect(h.service.execOnHost({ host: 'self', command: 'x'.repeat(8_193) }, caller)).rejects.toMatchObject({
      status: 400,
    });
  });
});

describe('HTTP routes', () => {
  const call = async (router: GatewayRouter, path: string, init?: RequestInit) =>
    Effect.runPromise(router.handle(new Request(`http://gateway.test${path}`, init)));

  it('requires authentication and serves list / get / cancel / exec', async () => {
    const h = await harness();
    const router = new GatewayRouter();
    router.use((ctx, next) =>
      next(
        ctx.headers.get('x-test-auth')
          ? { ...ctx, auth: { authenticated: true, method: 'loopback', clientId: 'client-1' } }
          : ctx,
      ),
    );
    h.service.register(router);

    expect((await call(router, '/api/yuri/delegations')).status).toBe(401);
    const headers = { 'x-test-auth': '1', 'content-type': 'application/json' };
    const privateRun = await h.service.delegate({ host: 'remote-1', prompt: 'private' }, caller);
    expect((await call(router, `/api/yuri/delegations/${privateRun.id}`, { headers })).status).toBe(404);
    expect((await call(router, `/api/yuri/delegations/${privateRun.id}/cancel`, { method: 'POST', headers })).status).toBe(404);
    expect((await call(router, '/api/yuri/delegations', { method: 'POST', headers,
      body: JSON.stringify({ host: 'remote-1', prompt: 'spoof', parentId: caller.parentId, parentKind: 'session' }),
    })).status).toBe(400);

    for (const engine of ['unknown', '', null, 1]) {
      expect((await call(router, '/api/yuri/delegations', { method: 'POST', headers,
        body: JSON.stringify({ host: 'remote-1', prompt: 'invalid', engine }),
      })).status).toBe(400);
    }
    const created = await call(router, '/api/yuri/delegations', {
      method: 'POST',
      headers,
      body: JSON.stringify({ host: 'remote-1', prompt: 'via http', engine: 'codex' }),
    });
    expect(created.status).toBe(200);
    const { delegation } = (await created.json()) as { delegation: RemoteDelegationRecord };
    expect(delegation).toMatchObject({ status: 'running', parentKind: 'api', parentId: 'client-1', engine: 'codex' });

    const listed = (await (await call(router, '/api/yuri/delegations?status=running', { headers })).json()) as {
      delegations: RemoteDelegationRecord[];
    };
    expect(listed.delegations.map((entry) => entry.id)).toEqual([delegation.id]);
    expect((await call(router, `/api/yuri/delegations/${delegation.id}`, { headers })).status).toBe(200);
    expect((await call(router, '/api/yuri/delegations/dlg_nope', { headers })).status).toBe(404);

    const cancelled = (await (
      await call(router, `/api/yuri/delegations/${delegation.id}/cancel`, { method: 'POST', headers, body: '{}' })
    ).json()) as { delegation: RemoteDelegationRecord };
    expect(cancelled.delegation.status).toBe('cancelled');

    const denied = await call(router, '/api/hosts/remote-1/exec', {
      method: 'POST',
      headers,
      body: JSON.stringify({ command: 'ls' }),
    });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { code: string }).code).toBe('host_access_denied');

    const allowed = await call(router, '/api/hosts/remote-full/exec', {
      method: 'POST',
      headers,
      body: JSON.stringify({ command: 'ls' }),
    });
    expect(allowed.status).toBe(200);
    expect(((await allowed.json()) as HostExecResultLike).stdout).toBe('remote:ls');
  });
});
