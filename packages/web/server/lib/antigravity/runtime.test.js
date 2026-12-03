import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerAntigravityRoutes } from './routes.js';
import { antigravitySummaryCursor, createAntigravityRuntime, isAntigravitySessionId } from './runtime.js';

const MODULE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/agy.mjs', import.meta.url));
const API = '/api/yuri/antigravity';
const Database = createRequire(import.meta.url)('better-sqlite3');
const MODELS = {
  currentModelId: 'fixture-fast',
  models: [{ id: 'fixture-fast', name: 'Fixture Fast' }, { id: 'fixture-pro', name: 'Fixture Pro' }],
};
const COMMANDS = [
  { name: 'compact', description: 'Compact fixture history' },
  { name: 'fixture-help', description: 'Show the active fixture model' },
];
const runtimes = [];
const directories = [];

function workspace() {
  const directory = mkdtempSync(path.join(MODULE, '.acp-test-'));
  directories.push(directory);
  return directory;
}

function host(directory = workspace(), overrides = {}, profile = 'resume') {
  const allowed = new Set([directory]);
  const dbPath = path.join(directory, 'antigravity.test.sqlite');
  const spawnAgent = vi.fn((_binary, args, options) => spawn(process.execPath, [FIXTURE, ...args, profile], options));
  const tips = vi.fn();
  const indexTips = vi.fn();
  const runtime = createAntigravityRuntime({
    dbPath,
    authorizeDirectory: async (input) => allowed.has(input) ? input : null,
    resolveBinary: () => FIXTURE,
    spawnAgent,
    shellConfig: {
      candidates: () => [process.platform === 'win32' ? process.env.ComSpec : '/bin/sh'],
      environment: () => process.env,
    },
    onSessionChanged: tips,
    onIndexChanged: indexTips,
    setupTimeout: 1500,
    cancelTimeout: 300,
    streamInterval: 20,
    ...overrides,
  });
  runtimes.push(runtime);
  const app = express();
  app.use(API, (req, res, next) => req.get('x-test-owner') === 'owner' ? next() : res.sendStatus(401));
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true }));
  registerAntigravityRoutes(app, runtime);
  const client = request(app);
  const api = (method, suffix) => client[method](`${API}${suffix}`).set('x-test-owner', 'owner');
  async function create(target = directory) {
    const { body } = await api('post', '/sessions').send({ directory: target }).expect(201);
    return body.session;
  }
  return { allowed, api, client, create, directory, runtime, spawnAgent, tips, indexTips };
}

function prompt(api, id, messageId, text) {
  return api('post', `/sessions/${id}/prompt`).send({ messageId, text });
}

function shell(api, id, messageId, command) {
  return api('post', `/sessions/${id}/shell`).send({ messageId, command });
}

function selectModel(api, id, modelId) {
  return api('patch', `/sessions/${id}/model`).send({ modelId });
}

async function until(runtime, id, check) {
  return vi.waitFor(() => {
    const snapshot = runtime.getSnapshot(id);
    check(snapshot);
    return snapshot;
  }, { timeout: 2500, interval: 15 });
}

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.stop()));
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('Antigravity Host stdio integration', () => {
  it('coalesces authorized catalog probes without inserting sessions and retries after RPC errors', async () => {
    const { api, client, directory, runtime, spawnAgent } = host();
    await client.post(`${API}/models`).send({ directory }).expect(401);
    await api('post', '/models').send({ directory: path.dirname(directory) }).expect(403);
    const catalogs = await Promise.all([runtime.discoverModels(directory), runtime.discoverModels(directory)]);
    expect(catalogs).toEqual([MODELS, MODELS]);
    expect(spawnAgent).toHaveBeenCalledTimes(1);
    await api('post', '/models').send({ directory }).expect('Cache-Control', 'private, no-store').expect(200, { catalog: MODELS });
    expect(runtime.listSummaries()).toEqual([]);

    const retry = host(undefined, {}, 'logged-out');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failure = await retry.api('post', '/models').send({ directory: retry.directory }).expect(412);
      expect(failure.body.code).toBe('authentication_required');
    }
    expect(retry.spawnAgent).toHaveBeenCalledTimes(2);
    const noModels = host(undefined, {}, 'no-models');
    await noModels.api('post', '/models').send({ directory: noModels.directory }).expect(200, { catalog: null });
  });

  it('applies the creation and PATCH model choices to ACP and preserves turn model metadata after reconnect', async () => {
    const first = host();
    const { body: { session: { id } } } = await first.api('post', '/sessions')
      .send({ directory: first.directory, modelId: 'fixture-pro' }).expect(201);
    expect(first.runtime.getSnapshot(id).models).toEqual({ ...MODELS, currentModelId: 'fixture-pro' });
    await prompt(first.api, id, 'one', '/fixture-help').expect(202);
    const original = await until(first.runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    expect(original.turns[0]).toMatchObject({
      modelId: 'fixture-pro', created: expect.any(Number), completed: expect.any(Number),
      blocks: [{ text: 'Active fixture model: fixture-pro' }],
    });
    await first.runtime.stop();

    const second = host(first.directory, {}, 'resume-without-models');
    await prompt(second.api, id, 'two', 'fixture model').expect(202);
    const resumed = await until(second.runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    expect(resumed.turns[0]).toEqual(original.turns[0]);
    expect(resumed.turns[1]).toMatchObject({ modelId: 'fixture-pro', blocks: [{ text: 'Active fixture model: fixture-pro' }] });
    const stdio = vi.spyOn(second.spawnAgent.mock.results[0].value.stdin, 'write');
    await selectModel(second.api, id, 'fixture-fast').expect(200, MODELS);
    await selectModel(second.api, id, 'fixture-fast').expect(200, MODELS);
    await prompt(second.api, id, 'three', 'fixture model').expect(202);
    const switched = await until(second.runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    expect(switched.turns[2]).toMatchObject({ modelId: 'fixture-fast', blocks: [{ text: 'Active fixture model: fixture-fast' }] });
    expect(second.spawnAgent).toHaveBeenCalledTimes(1);
    expect(stdio.mock.calls.filter(([chunk]) => JSON.parse(chunk).method === 'session/set_model')).toHaveLength(1);
  });

  it('hydrates old sessions without catalogs and never forces a previously observed default on resume', async () => {
    const old = host(undefined, {}, 'no-models');
    const { id: legacyId } = await old.create();
    expect(old.runtime.getSnapshot(legacyId).models).toBeUndefined();
    await old.runtime.stop();
    const db = new Database(path.join(old.directory, 'antigravity.test.sqlite'));
    try {
      db.exec('ALTER TABLE sessions DROP COLUMN models; ALTER TABLE sessions DROP COLUMN model_id;');
    } finally {
      db.close();
    }

    const restored = host(old.directory, {}, 'resume-without-models');
    await selectModel(restored.api, legacyId, 'fixture-pro').expect(200, { ...MODELS, currentModelId: 'fixture-pro' });
    expect(restored.spawnAgent).toHaveBeenCalledTimes(2); // One native resume and one catalog probe.
    await prompt(restored.api, legacyId, 'legacy', 'fixture model').expect(202);
    const legacy = await until(restored.runtime, legacyId, (snapshot) => expect(snapshot.phase).toBe('idle'));
    expect(legacy.turns[0]).toMatchObject({ modelId: 'fixture-pro', blocks: [{ text: 'Active fixture model: fixture-pro' }] });
    const { id: defaultId } = await restored.create();
    await restored.runtime.stop();

    const changed = host(old.directory, {}, 'changed-models');
    await prompt(changed.api, defaultId, 'defaulted', 'fixture model').expect(202);
    const defaults = await until(changed.runtime, defaultId, (snapshot) => expect(snapshot.phase).toBe('idle'));
    expect(defaults.models).toEqual({ models: [MODELS.models[1]], currentModelId: 'fixture-pro' });
    expect(defaults.turns[0]).toMatchObject({ modelId: 'fixture-pro', blocks: [{ text: 'Active fixture model: fixture-pro' }] });
    await selectModel(changed.api, defaultId, 'fixture-fast').expect(400);
  });

  it('blocks dispatch after an explicitly selected model disappears and permits choosing an available replacement', async () => {
    const first = host();
    const { id } = await first.create();
    await selectModel(first.api, id, 'fixture-fast').expect(200, MODELS);
    await first.runtime.stop();

    const next = host(first.directory, {}, 'changed-models');
    await prompt(next.api, id, 'removed', 'fixture model').expect(202);
    const blocked = await until(next.runtime, id, (snapshot) => expect(snapshot.error).toBe('invalid_model'));
    expect(blocked.models).toEqual({ models: [MODELS.models[1]], currentModelId: null });
    expect(blocked.turns[0]).toMatchObject({ status: 'failed', blocks: [] });
    expect(blocked.turns[0]).not.toHaveProperty('modelId');
    await selectModel(next.api, id, 'fixture-pro').expect(200, { ...blocked.models, currentModelId: 'fixture-pro' });
    await prompt(next.api, id, 'replacement', 'fixture model').expect(202);
    const recovered = await until(next.runtime, id, (snapshot) => expect(snapshot.stopReason).toBe('end_turn'));
    expect(recovered.turns[1]).toMatchObject({ modelId: 'fixture-pro', blocks: [{ text: 'Active fixture model: fixture-pro' }] });
  });

  it('keeps the selected model on rejected PATCH or failed storage writes and permits a safe retry', async () => {
    const rejected = host(undefined, {}, 'reject-model');
    await rejected.api('post', '/sessions').send({ directory: rejected.directory, modelId: 'fixture-pro' }).expect(502);
    expect(rejected.runtime.listSummaries()).toEqual([]);
    const { id } = await rejected.create();
    const failure = await selectModel(rejected.api, id, 'fixture-pro').expect(502);
    expect(failure.body).toEqual({ code: 'agent_failed', error: 'The Antigravity CLI could not complete the request.' });
    expect(rejected.runtime.getSnapshot(id).models).toEqual(MODELS);
    await rejected.runtime.stop();

    const next = host(rejected.directory);
    const spawnFixture = next.spawnAgent.getMockImplementation();
    let childWrite;
    next.spawnAgent.mockImplementationOnce((...args) => {
      const child = spawnFixture(...args);
      childWrite = vi.spyOn(child.stdin, 'write');
      return child;
    });
    const db = new Database(path.join(next.directory, 'antigravity.test.sqlite'));
    try {
      db.exec("CREATE TRIGGER reject_model BEFORE UPDATE OF model_id ON sessions BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END");
      await selectModel(next.api, id, 'fixture-pro').expect(500);
      expect(next.runtime.getSnapshot(id).models).toEqual(MODELS);
      const requests = childWrite.mock.calls.map(([chunk]) => JSON.parse(chunk));
      expect(requests.filter(({ method }) => method === 'session/set_model').map(({ params }) => params.modelId))
        .toEqual(['fixture-pro', 'fixture-fast']);
      db.exec('DROP TRIGGER reject_model');
      db.prepare('UPDATE sessions SET owner = ?, owner_pid = ? WHERE id = ?').run('dead-model-owner', process.pid, id);
      expect(next.runtime.getSnapshot(id)).toMatchObject({ phase: 'idle', models: MODELS, turns: [] });
    } finally {
      db.close();
    }
    await selectModel(next.api, id, 'fixture-pro').expect(200, { ...MODELS, currentModelId: 'fixture-pro' });
  });

  it('serializes selection against other Host mutations and releases its lock on shutdown', async () => {
    const first = host(undefined, {}, 'pending-model');
    const { id } = await first.create();
    const second = host(first.directory);
    const stdio = vi.spyOn(first.spawnAgent.mock.results[0].value.stdin, 'write');
    const selection = first.runtime.selectModel(id, 'fixture-pro');
    const result = expect(selection).rejects.toMatchObject({ code: 'agent_disconnected' });
    await vi.waitFor(() => expect(stdio.mock.calls.some(([chunk]) => chunk.includes('session/set_model'))).toBe(true));
    expect(second.runtime.getSnapshot(id)).toMatchObject({ phase: 'idle', models: MODELS, turns: [] });
    await Promise.all([
      selectModel(second.api, id, 'fixture-fast').expect(409),
      prompt(second.api, id, 'racing-prompt', 'fixture model').expect(409),
      second.api('delete', `/sessions/${id}`).expect(409),
    ]);
    await first.runtime.stop();
    await result;
    await selectModel(second.api, id, 'fixture-pro').expect(200, { ...MODELS, currentModelId: 'fixture-pro' });
    await prompt(second.api, id, 'busy', 'fixture permissions').expect(202);
    await until(second.runtime, id, (snapshot) => expect(snapshot.permissions).toHaveLength(2));
    await selectModel(second.api, id, 'fixture-fast').expect(409);
  });

  it('runs a direct shell turn once, preserves the exit result and resumes the existing conversation', async () => {
    const { api, client, create, directory, runtime, spawnAgent } = host();
    const { id } = await create();
    await prompt(api, id, 'before', 'Before the shell').expect(202);
    await until(runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    const command = process.platform === 'win32'
      ? 'echo tick>>receipt.txt & echo @literal /literal & echo fixture-error 1>&2 & exit /b 7'
      : "printf '%s\n' tick >> receipt.txt; printf '%s\n' '@literal /literal'; printf '%s\n' fixture-error >&2; exit 7";
    const shellHost = host(directory, { resolveBinary: () => null });
    await client.post(`${API}/sessions/${id}/shell`).send({ messageId: 'local', command }).expect(401);
    await Promise.all([
      shell(shellHost.api, id, 'local', command).expect(202),
      shell(shellHost.api, id, 'local', command).expect(202),
    ]);
    await prompt(api, id, 'local', command).expect(409);
    const result = await until(runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    const [, executed] = result.turns;
    expect(executed).toMatchObject({ id: 'local', mode: 'shell', status: 'failed', prompt: command });
    const [block] = executed.blocks;
    expect(block).toMatchObject({ kind: 'shell', exitCode: 7 });
    expect(block.text).toContain('@literal /literal');
    expect(block.text).toContain('fixture-error');
    expect(readFileSync(path.join(directory, 'receipt.txt'), 'utf8').trim()).toBe('tick');
    expect(result.permissions).toEqual([]);
    expect(result.stopReason).toBeUndefined();
    expect(result.session.title).toBe('Before the shell');
    expect(shellHost.spawnAgent).not.toHaveBeenCalled();
    await prompt(api, id, 'after', 'After the shell').expect(202);
    await until(runtime, id, (snapshot) => expect(snapshot.turns.at(-1)).toMatchObject({ status: 'completed', blocks: [{ text: 'Antigravity fixture: After the shell' }] }));
    expect(spawnAgent).toHaveBeenCalledTimes(1);
    await shellHost.runtime.stop();
    await runtime.stop();
    const reopened = host(directory);
    await shell(reopened.api, id, 'local', command).expect(202);
    expect(reopened.runtime.getSnapshot(id).turns).toHaveLength(3);
    expect(reopened.runtime.getSnapshot(id).turns[1]).toEqual(executed);
  });

  it.skipIf(process.platform === 'win32')('authorizes each shell execution and stops a live command and its children', async () => {
    const { allowed, api, create, directory, runtime } = host();
    const { id } = await create();
    const command = 'sleep 60 & child=$!; printf "child=%s\\n" "$child"; wait "$child"';
    await shell(api, id, 'nul', 'printf\0test').expect(400);
    allowed.delete(directory);
    await shell(api, id, 'cancel', command).expect(403);
    expect(runtime.getSnapshot(id).turns).toEqual([]);
    allowed.add(directory);
    await shell(api, id, 'cancel', command).expect(202);
    const active = await until(runtime, id, (snapshot) => {
      expect(snapshot.phase).toBe('running');
      expect(snapshot.turns[0].blocks[0].text).toMatch(/^child=\d+\n$/);
    });
    await prompt(api, id, 'busy', 'Must wait').expect(409);
    await shell(api, id, 'busy', 'Must wait').expect(409);
    await api('post', `/sessions/${id}/cancel`).send({}).expect(202);
    const settled = await until(runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    expect(settled.turns[0]).toMatchObject({ status: 'cancelled', blocks: [{ text: active.turns[0].blocks[0].text }] });
    const pid = Number(active.turns[0].blocks[0].text.slice('child='.length));
    await vi.waitFor(() => {
      let state;
      try {
        state = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim();
      } catch (error) {
        if (error.status !== 1) throw error;
      }
      // A minimal Linux init may leave exited children as zombies until it reaps them.
      expect(!state || state.startsWith('Z')).toBe(true);
    }, { timeout: 2000 });
  });

  it.skipIf(process.platform === 'win32')('bounds shell output and saves an interrupted command on Host stop', async () => {
    const { api, create, directory, runtime } = host();
    const { id } = await create();
    await shell(api, id, 'large', 'head -c 70000 /dev/zero | tr "\\000" x').expect(202);
    const snapshot = await until(runtime, id, (value) => expect(value.phase).toBe('idle'));
    expect(snapshot.turns[0].blocks[0]).toMatchObject({ exitCode: 0, truncated: true });
    expect(snapshot.turns[0].blocks[0].text).toHaveLength(64 * 1024);
    await shell(api, id, 'shutdown', 'printf beforeShutdown; sleep 60').expect(202);
    await until(runtime, id, (value) => expect(value.turns.at(-1).blocks[0].text).toBe('beforeShutdown'));
    await runtime.stop();
    const reopened = host(directory);
    expect(reopened.runtime.getSnapshot(id)).toMatchObject({
      phase: 'interrupted', error: 'shell_interrupted', turns: [snapshot.turns[0], {
        id: 'shutdown', status: 'interrupted', blocks: [{ text: 'beforeShutdown' }],
      }],
    });
  });

  it('persists advertised slash commands and sends only in-workspace file references', async () => {
    const { api, create, runtime, directory } = host();
    const outside = path.join(workspace(), 'outside.txt');
    const reference = path.join(directory, 'with space.txt');
    writeFileSync(outside, 'outside');
    writeFileSync(reference, 'inside');
    if (process.platform !== 'win32') symlinkSync(outside, path.join(directory, 'escape.txt'));
    const { id } = await create();
    expect(runtime.getSnapshot(id).commands).toEqual(COMMANDS);
    await prompt(api, id, 'references', `fixture references @"with space.txt" @escape.txt @${outside}`).expect(202);
    const current = await until(runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    expect(JSON.parse(current.turns[0].blocks[0].text)).toEqual([
      { type: 'resource_link', name: 'with space.txt', uri: pathToFileURL(reference).href },
    ]);
    await runtime.stop();
    expect(host(directory).runtime.getSnapshot(id).commands).toEqual(current.commands);
  });
  it.skipIf(process.platform === 'win32')('starts the executable fixture through administrator discovery', async () => {
    vi.stubEnv('YURI_ANTIGRAVITY_BINARY', 'relative-agy');
    const { api, create, runtime, directory } = host(undefined, { resolveBinary: undefined, spawnAgent: undefined });
    await api('get', '/capability').expect(200, { available: false });
    await api('post', '/sessions').send({ directory }).expect(503);
    vi.stubEnv('YURI_ANTIGRAVITY_BINARY', FIXTURE);
    await api('get', '/capability').expect(200, { available: true });
    const { id } = await create();
    await prompt(api, id, 'hello', 'Hello').expect(202);
    const snapshot = await until(runtime, id, (current) => expect(current.phase).toBe('idle'));
    expect(snapshot.turns[0].blocks).toMatchObject([{ text: 'Antigravity fixture: Hello' }]);
  });

  it('authorizes canonical projects, keeps snapshots private and rejects request overrides', async () => {
    vi.stubEnv('YURI_ACP_FIXTURE_UNRELATED_ENV', 'fixture-only');
    const directory = workspace();
    const { api, client, create, runtime, spawnAgent } = host(directory, {}, 'title');
    expect(runtime.listSummaries()).toEqual([]);
    await client.get(`${API}/capability`).expect(401);
    await api('get', '/capability').expect(200, { available: true });
    await api('post', '/sessions').send({ directory: 'relative' }).expect(400);
    const denied = await api('post', '/sessions').send({ directory: path.dirname(directory) }).expect(403);
    expect(denied.body).toMatchObject({ code: 'directory_forbidden' });
    await api('post', '/sessions').send({ directory, binary: 'override' }).expect(400);
    await api('post', '/sessions').type('form').send({ directory }).expect(415, {
      code: 'json_required', error: 'Antigravity requests require a JSON body.',
    });
    await api('post', '/sessions').type('application/json').send('{ malformed fixture').expect(400, {
      code: 'invalid_request', error: 'Invalid Antigravity request.',
    });
    await api('post', '/sessions').send({ directory: 'x'.repeat(1024 * 1024) }).expect(413, {
      code: 'body_too_large', error: 'Antigravity request body is too large.',
    });
    expect(spawnAgent).not.toHaveBeenCalled();
    const session = await create();
    expect(isAntigravitySessionId(session.id)).toBe(true);
    expect(session).toMatchObject({
      directory, title: 'Fixture title', metadata: { yuri: { backend: 'antigravity', sessionStatus: { type: 'idle' } } },
    });
    expect(runtime.getSummary(session.id)).toEqual(session);
    expect(runtime.listSummaries()).toEqual([session]);
    await client.get(`${API}/sessions/${session.id}`).expect(401);
    await api('get', '/sessions/fixture-native-id').expect(404);
    await api('get', `/sessions/${session.id}?before=foo`).expect(400);
    await api('get', `/sessions/${session.id}`).expect('Cache-Control', 'private, no-store').expect(200, {
      session, phase: 'idle', turns: [], permissions: [], nextCursor: null,
      commands: COMMANDS, models: MODELS,
    });
    await api('post', `/sessions/${session.id}/prompt`).send({ messageId: 'm1', text: 'ignored', cwd: directory }).expect(400);
    expect(spawnAgent).toHaveBeenCalledExactlyOnceWith(FIXTURE, ['acp', '--sandbox'], expect.objectContaining({
      cwd: directory, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    }));
  });

  it('durably serializes prompts and maps text, thought, tools, diffs and per-request permissions', async () => {
    const { api, create, runtime, tips, indexTips } = host();
    const { id } = await create();
    const other = await create();
    const submissions = await Promise.all([
      prompt(api, id, 'm1', 'fixture permissions').expect(202),
      prompt(api, id, 'm1', 'fixture permissions').expect(202),
    ]);
    expect(submissions.map(({ body }) => body)).toEqual([{ accepted: true }, { accepted: true }]);
    const active = await until(runtime, id, (snapshot) => expect(snapshot.permissions).toHaveLength(2));
    expect(active.session.title).toBe('fixture permissions');
    expect(active.session.metadata.yuri.sessionStatus.type).toBe('busy');
    expect(active.turns[0].blocks).toMatchObject([
      { kind: 'thought', text: 'Checking\n' }, { kind: 'text', text: 'Starting 测试 🌈' },
      { kind: 'tool', title: 'Edit fixture file' }, { kind: 'tool', title: 'Run fixture checks' },
    ]);
    const [first, second] = active.permissions;
    expect(first.options).toEqual([
      { id: 'yes', label: 'Allow once', kind: 'allow_once' },
      { id: 'no', label: 'Reject once', kind: 'reject_once' },
    ]);
    await prompt(api, id, 'm1', 'changed content').expect(409);
    await prompt(api, id, 'm2', 'second turn').expect(409);
    await api('post', `/sessions/${other.id}/permissions/${first.id}`).send({ optionId: 'yes' }).expect(409);
    await api('post', `/sessions/${id}/permissions/${first.id}`).send({ optionId: 'always' }).expect(400);
    await api('delete', `/sessions/${id}`).expect(409);
    await api('post', `/sessions/${id}/permissions/${first.id}`).send({ optionId: 'yes' }).expect(204);
    await api('post', `/sessions/${id}/permissions/${first.id}`).send({ optionId: 'yes' }).expect(409);
    await api('post', `/sessions/${id}/permissions/${second.id}`).send({ optionId: 'no' }).expect(204);
    const done = await until(runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    expect(done.session.title).toBe('Agent title');
    expect(done.turns).toHaveLength(1);
    expect(done.turns[0]).toMatchObject({ id: 'm1', status: 'completed' });
    expect(done.turns[0].blocks[2]).toEqual({ ...active.turns[0].blocks[2], status: 'completed', content: [
      { type: 'text', text: 'yes' }, { type: 'diff', path: '/workspace/file.js', oldText: 'a\n', newText: 'b\n' },
    ] });
    expect(JSON.stringify(done)).not.toContain('Fixture private');
    expect(done.permissions).toEqual([]);
    expect(done.stopReason).toBe('end_turn');
    expect(runtime.getSnapshot(other.id).turns).toEqual([]);
    expect(tips.mock.calls.every(([tip]) => Object.keys(tip).length === 1 && isAntigravitySessionId(tip.sessionId))).toBe(true);
    expect(indexTips).toHaveBeenCalledTimes(5); // Two creations, begin, Agent title, settlement.
    await prompt(api, id, 'm1', 'fixture permissions').expect(202);
    expect(runtime.getSnapshot(id)).toEqual(done);
    await api('patch', `/sessions/${id}`).send({ title: 'Local title' }).expect(200);
    await prompt(api, id, 'm2', 'fixture late tool').expect(202);
    const next = await until(runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    expect(next.session.title).toBe('Local title');
    expect(next.turns[0]).toEqual(done.turns[0]);
    expect(next.turns[1].blocks).toMatchObject([{ kind: 'text', text: 'Current turn' }]);
  });

  it('cancels the original prompt after cancelling outstanding permissions and receiving final output', async () => {
    const { api, create, runtime } = host();
    const { id } = await create();
    await prompt(api, id, 'cancel-me', 'fixture cancel').expect(202);
    const pending = await until(runtime, id, (snapshot) => expect(snapshot.permissions).toHaveLength(1));
    await api('post', `/sessions/${id}/cancel`).send({}).expect(202);
    const done = await until(runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    expect(done.stopReason).toBe('cancelled');
    expect(done.turns[0].status).toBe('cancelled');
    expect(done.turns[0].blocks.at(-1)).toMatchObject({ text: 'stopped' });
    expect(done.permissions).toEqual([]);
    await api('post', `/sessions/${id}/permissions/${pending.permissions[0].id}`).send({ optionId: 'yes' }).expect(409);
    await prompt(api, id, 'revoke', 'fixture revoke').expect(202);
    const revoked = await until(runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    expect(revoked.permissions).toEqual([]);
  });

  it('persists committed deltas and distinguishes disconnect, timeout, RPC failure and protocol refusal', async () => {
    const { api, create, runtime } = host();
    const { id } = await create();
    await prompt(api, id, 'disconnected', 'fixture disconnect').expect(202);
    const disconnected = await until(runtime, id, (snapshot) => expect(snapshot.phase).toBe('interrupted'));
    expect(disconnected.error).toBe('agent_disconnected');
    expect(disconnected.turns[0]).toMatchObject({ status: 'interrupted', blocks: [{ text: 'before disconnect' }] });
    await prompt(api, id, 'stuck', 'fixture hang').expect(202);
    await until(runtime, id, (snapshot) => expect(snapshot.turns.at(-1).blocks).toMatchObject([{ text: 'started' }]));
    await api('post', `/sessions/${id}/cancel`).send({}).expect(202);
    const timedOut = await until(runtime, id, (snapshot) => expect(snapshot.phase).toBe('interrupted'));
    expect(timedOut.error).toBe('cancel_timeout');
    await prompt(api, id, 'failed', 'fixture error').expect(202);
    const failed = await until(runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    expect(failed.error).toBe('agent_failed');
    expect(failed.turns.at(-1).status).toBe('failed');
    await prompt(api, id, 'refused', 'fixture refusal').expect(202);
    const refused = await until(runtime, id, (snapshot) => expect(snapshot.stopReason).toBe('refusal'));
    expect(refused.error).toBeUndefined();
    expect(refused.turns.at(-1).status).toBe('completed');
    await prompt(api, id, 'too-large', 'fixture output limit').expect(202);
    const oversized = await until(runtime, id, (snapshot) => expect(snapshot.phase).toBe('interrupted'));
    expect(oversized.error).toBe('agent_protocol_error');
  });

  it.each(['resume', 'load'])('restores the same native ID with %s and keeps the local transcript', async (profile) => {
    const first = host();
    const { id } = await first.create();
    const nativeId = `fixture-${first.spawnAgent.mock.results[0].value.pid}`;
    await prompt(first.api, id, 'first', 'first message').expect(202);
    await until(first.runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    await first.runtime.stop();

    const second = host(first.directory, {}, profile);
    expect(second.runtime.getSnapshot(id).turns[0].prompt).toBe('first message');
    expect(second.spawnAgent).not.toHaveBeenCalled();
    await prompt(second.api, id, 'first', 'first message').expect(202);
    expect(second.spawnAgent).not.toHaveBeenCalled();
    second.allowed.clear();
    await prompt(second.api, id, 'second', 'second message').expect(403);
    expect(second.spawnAgent).not.toHaveBeenCalled();
    second.allowed.add(first.directory);
    await prompt(second.api, id, 'second', 'second message').expect(202);
    const done = await until(second.runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    expect(done.turns.map((turn) => turn.prompt)).toEqual(['first message', 'second message']);
    expect(done.turns[1].blocks).toMatchObject([{ text: `Antigravity fixture: second message (session/${profile}, ${nativeId})` }]);
    expect(done.turns[1].blocks.some((block) => block.text?.includes('historical replay'))).toBe(false);
    second.allowed.clear();
    await prompt(second.api, id, 'third', 'even with an open connection').expect(403);
    const renamed = await second.api('patch', `/sessions/${id}`).send({ title: ' Local  name ' }).expect(200);
    expect(renamed.body.session.title).toBe('Local name');
    await second.api('delete', `/sessions/${id}`).expect(204);
    expect(second.runtime.getSummary(id)).toBeNull();
    expect(second.runtime.listSummaries()).toEqual([]);
  });

  it('cleans up failed create handshakes and reports unavailable resumes without clearing cached turns', async () => {
    const loggedOut = host(undefined, {}, 'logged-out');
    const failure = await loggedOut.api('post', '/sessions').send({ directory: loggedOut.directory }).expect(412);
    expect(failure.body).toEqual({ code: 'authentication_required', error: 'Sign in to Antigravity on the Host.' });
    expect(loggedOut.runtime.listSummaries()).toEqual([]);
    const incompatible = host(undefined, {}, 'wrong-protocol');
    const wrong = await incompatible.api('post', '/sessions').send({ directory: incompatible.directory }).expect(502);
    expect(wrong.body.code).toBe('unsupported_protocol');
    const first = host();
    const { id } = await first.create();
    await prompt(first.api, id, 'first', 'first message').expect(202);
    await until(first.runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    await first.runtime.stop();
    for (const [profile, code] of [['unsupported', 'resume_unsupported'], ['missing', 'native_session_unavailable']]) {
      const next = host(first.directory, {}, profile);
      await prompt(next.api, id, profile, 'restore this session').expect(202);
      const failed = await until(next.runtime, id, (snapshot) => expect(snapshot.error).toBe(code));
      expect(failed.turns[0]).toMatchObject({ id: 'first', status: 'completed' });
      expect(failed.turns.at(-1)).toMatchObject({ id: profile, status: 'failed' });
      await next.runtime.stop();
    }
  });

  it('keeps one owner across shared Host instances and preserves an interrupted turn on shutdown', async () => {
    const first = host();
    const { id } = await first.create();
    await prompt(first.api, id, 'active', 'fixture permissions').expect(202);
    const live = await until(first.runtime, id, (snapshot) => expect(snapshot.permissions).toHaveLength(2));
    const second = host(first.directory);
    expect(second.runtime.getSnapshot(id).phase).toBe('running');
    expect(second.runtime.getSnapshot(id).permissions).toEqual([]);
    expect(second.runtime.listSummaries()[0].metadata.yuri.sessionStatus.type).toBe('busy');
    await prompt(second.api, id, 'active', 'fixture permissions').expect(202);
    await prompt(second.api, id, 'different', 'would conflict').expect(409);
    await second.api('post', `/sessions/${id}/cancel`).send({}).expect(409);
    expect(second.spawnAgent).not.toHaveBeenCalled();
    await first.runtime.stop();
    expect(second.runtime.getSnapshot(id)).toMatchObject({
      phase: 'interrupted', permissions: [], turns: [{ status: 'interrupted', blocks: live.turns[0].blocks }],
    });
    await prompt(second.api, id, 'active', 'fixture permissions').expect(202);
    expect(second.spawnAgent).not.toHaveBeenCalled();
    await prompt(second.api, id, 'new', 'new work').expect(202);
    await until(second.runtime, id, (snapshot) => expect(snapshot.stopReason).toBe('end_turn'));
  });

  it('recovers a dead Host owner on the latest read without touching a paginated read', async () => {
    const directory = workspace();
    const runtimeModule = new URL('./runtime.js', import.meta.url).href;
    const source = `
      import { spawn } from 'node:child_process';
      import path from 'node:path';
      import { createAntigravityRuntime } from ${JSON.stringify(runtimeModule)};
      const [directory, fixture] = process.argv.slice(1);
      const runtime = createAntigravityRuntime({
        dbPath: path.join(directory, 'antigravity.test.sqlite'),
        authorizeDirectory: () => directory, resolveBinary: () => fixture, streamInterval: 1,
        spawnAgent: (binary, args, options) => spawn(process.execPath, [binary, ...args], options),
      });
      const session = await runtime.createSession(directory);
      await runtime.prompt(session.id, 'active', 'fixture hang');
      const timer = setInterval(() => {
        if (!runtime.getSnapshot(session.id).turns[0].blocks.length) return;
        clearInterval(timer);
        process.stdout.write(session.id, () => process.kill(process.pid, 'SIGKILL'));
      }, 10);
    `;
    const worker = spawn(process.execPath, ['--input-type=module', '-e', source, directory, FIXTURE], { stdio: ['ignore', 'pipe', 'ignore'] });
    const closed = once(worker, 'close');
    const timer = setTimeout(() => worker.kill('SIGKILL'), 2500);
    let id = '';
    try {
      for await (const chunk of worker.stdout) id += chunk;
      expect(await closed).toEqual([null, 'SIGKILL']);
    } finally {
      clearTimeout(timer);
    }
    expect(isAntigravitySessionId(id)).toBe(true);
    const { runtime, spawnAgent } = host(directory);
    expect(runtime.getSnapshot(id, 1)).toMatchObject({ phase: 'running', turns: [] });
    expect(runtime.getIndexRevision()).toBe(0);
    expect(runtime.getSnapshot(id)).toMatchObject({
      phase: 'interrupted', error: 'agent_disconnected', turns: [{ status: 'interrupted', blocks: [{ text: 'started' }] }],
    });
    expect(runtime.getIndexRevision()).toBe(1);
    await runtime.prompt(id, 'active', 'fixture hang');
    expect(spawnAgent).not.toHaveBeenCalled();
  });

  it('coalesces a burst and pages stable chronological history while the latest turn runs', async () => {
    const { api, create, runtime, tips, indexTips } = host(undefined, { streamInterval: 250 });
    const { id } = await create();
    const other = await create();
    tips.mockClear();
    indexTips.mockClear();
    const initialRevision = runtime.getIndexRevision();
    await prompt(api, id, '0', 'fixture burst').expect(202);
    const burst = await until(runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    expect(burst.turns[0].blocks).toMatchObject([{ text: 'word '.repeat(1_000) }]);
    expect(indexTips).toHaveBeenCalledTimes(2);
    expect(runtime.getIndexRevision()).toBe(initialRevision + 2);
    expect(tips.mock.calls.length).toBeLessThanOrEqual(3);
    for (let message = 1; message < 13; message += 1) {
      await prompt(api, id, String(message), `Fixture turn ${message}`).expect(202);
      await until(runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
    }
    await prompt(api, id, '13', 'fixture permissions').expect(202);
    const latest = await until(runtime, id, (snapshot) => expect(snapshot.permissions).toHaveLength(2));
    expect(latest.turns.map((turn) => turn.id)).toEqual(Array.from({ length: 12 }, (_, index) => String(index + 2)));
    await api('get', `/sessions/${other.id}?before=${latest.nextCursor}`).expect(400);
    const older = await api('get', `/sessions/${id}?before=${latest.nextCursor}`).expect(200);
    expect(older.body.turns.map((turn) => turn.id)).toEqual(['0', '1']);
    expect(older.body.nextCursor).toBeNull();
    expect(older.body.phase).toBe('running');
    expect(older.body.permissions).toEqual(latest.permissions);
    expect(runtime.getSnapshot(id)).toEqual(latest);
    await api('post', `/sessions/${id}/cancel`).send({}).expect(202);
    await until(runtime, id, (snapshot) => expect(snapshot.phase).toBe('idle'));
  });

  it('pages older directory summaries by timestamp and ID without spawning', async () => {
    const { allowed, api, client, create, directory, runtime, spawnAgent } = host(undefined, { now: () => 100 });
    const otherDirectory = workspace();
    allowed.add(otherDirectory);
    const ids = [];
    for (let count = 0; count < 23; count += 1) ids.push((await create()).id);
    const other = await create(otherDirectory);
    spawnAgent.mockClear();
    const sorted = ids.sort().reverse();
    expect(runtime.listSummaries().filter((row) => row.directory === directory).map(({ id }) => id)).toEqual(sorted.slice(0, 21));
    const head = runtime.listDirectorySummaries(directory);
    const params = new URLSearchParams({ directory, cursor: head.nextCursor });
    await client.get(`${API}/sessions?${params}`).expect(401);
    const older = await api('get', `/sessions?${params}`).expect(200);
    expect(head.sessions.map(({ id }) => id)).toEqual(sorted.slice(0, 20));
    expect(head.nextCursor).toBe(antigravitySummaryCursor(head.sessions.at(-1)));
    expect(runtime.listDirectorySummaries(directory, head.nextCursor)).toMatchObject({
      sessions: sorted.slice(20).map((id) => ({ id })), nextCursor: null,
    });
    expect(older.body).toEqual(runtime.listDirectorySummaries(directory, head.nextCursor));
    expect(runtime.getSummary(sorted.at(-1)).id).toBe(sorted.at(-1));
    expect(runtime.listDirectorySummaries(otherDirectory).sessions).toEqual([other]);
    expect(() => runtime.listDirectorySummaries(otherDirectory, head.nextCursor)).toThrow('invalid_cursor');
    expect(() => runtime.listDirectorySummaries(directory, 'corrupted')).toThrow('invalid_cursor');
    expect(() => runtime.listDirectorySummaries('relative')).toThrow('invalid_request');
    expect(spawnAgent).not.toHaveBeenCalled();
  }, 15000);
});
