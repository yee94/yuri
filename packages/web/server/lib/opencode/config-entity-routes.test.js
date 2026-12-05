import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

vi.mock('@opencode/client', () => ({ OpenCode: { make: vi.fn() } }));

const { OpenCode } = await import('@opencode/client');
const { registerConfigEntityRoutes } = await import('./config-entity-routes.js');
const createOpencodeClient = OpenCode.make;

beforeEach(() => {
  createOpencodeClient.mockReset();
});

afterEach(() => {
  createOpencodeClient.mockReset();
});

const createDependencies = (getCommandSources, configDirectory, getAgentSources = vi.fn()) => ({
  resolveProjectDirectory: async () => ({ directory: '/repo' }),
  resolveOptionalProjectDirectory: async () => ({ directory: '/repo' }),
  refreshOpenCodeAfterConfigChange: vi.fn(async () => ({})),
  clientReloadDelayMs: 0,
  getAgentSources,
  getAgentConfig: vi.fn(),
  createAgent: vi.fn(),
  updateAgent: vi.fn(),
  deleteAgent: vi.fn(),
  getCommandSources,
  createCommand: vi.fn(),
  updateCommand: vi.fn(),
  deleteCommand: vi.fn(),
  listMcpConfigs: vi.fn(),
  getMcpConfig: vi.fn(),
  createMcpConfig: vi.fn(),
  updateMcpConfig: vi.fn(),
  deleteMcpConfig: vi.fn(),
  configDirectory,
  buildOpenCodeUrl: () => 'http://opencode-upstream:4096/',
  getOpenCodeAuthHeaders: () => ({ Authorization: 'Basic example' }),
  getOpenCodePort: () => 4096,
});

describe('V2 configuration persistence', () => {
  it.each(['agents', 'commands', 'mcp'])('%s CRUD never restarts or reloads OpenCode', async (entity) => {
    const dependencies = createDependencies(vi.fn());
    dependencies.refreshOpenCodeAfterConfigChange.mockRejectedValue(new Error('must not manage the service'));
    const app = express();
    app.use(express.json());
    registerConfigEntityRoutes(app, dependencies);
    for (const method of ['post', 'patch', 'delete']) {
      const response = await request(app)[method](`/api/config/${entity}/example?directory=%2Frepo`)
        .send({ name: 'example', scope: 'project', type: 'local', command: ['example'] });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ success: true, requiresReload: false, application: 'watch' });
      expect(response.body.requiresManualRestart).not.toBe(true);
    }
    expect(dependencies.refreshOpenCodeAfterConfigChange).not.toHaveBeenCalled();
  });
});

describe('config entity command metadata route', () => {
  it('preserves real SDK authentication and request options when fetching the catalog', async () => {
    const { OpenCode: realOpenCode } = await vi.importActual('@opencode/client');
    createOpencodeClient.mockImplementation(realOpenCode.make);
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (new Headers(init?.headers).get('Authorization') !== 'Basic example') {
        return new Response('Unauthorized', { status: 401 });
      }
      return Response.json({ data: [{ name: 'review', description: 'Review changes' }] });
    });
    try {
      const app = express();
      app.use(express.json());
      registerConfigEntityRoutes(app, createDependencies(() => ({ md: { exists: false }, json: { exists: false } })));
      const response = await request(app).post('/api/config/commands/metadata').send({ catalog: true });
      expect(response.status).toBe(200);
      expect(response.body.commands).toEqual([expect.objectContaining({ name: 'review' })]);
      const [url, init] = upstream.mock.calls[0];
      expect(new URL(url).pathname).toBe('/api/command');
      expect(init.method).toBe('GET');
      expect(init.signal).toBeInstanceOf(AbortSignal);
    } finally {
      upstream.mockRestore();
    }
  });

  it('returns metadata for many commands through one request', async () => {
    const app = express();
    app.use(express.json());
    const getCommandSources = vi.fn((name) => ({
      md: { exists: name === 'project-command', scope: name === 'project-command' ? 'project' : null },
      json: { exists: name === 'user-command', scope: name === 'user-command' ? 'user' : null },
    }));
    registerConfigEntityRoutes(app, createDependencies(getCommandSources));

    const response = await request(app)
      .post('/api/config/commands/metadata?directory=%2Frepo')
      .send({ names: ['project-command', 'user-command', 'built-in', 'project-command'] })
      .expect(200);

    expect(getCommandSources).toHaveBeenCalledTimes(3);
    expect(response.body).toEqual({
      commands: {
        'project-command': { scope: 'project', isBuiltIn: false },
        'user-command': { scope: 'user', isBuiltIn: false },
        'built-in': { scope: null, isBuiltIn: true },
      },
    });
  });

  it('returns a compact SDK command catalog without templates', async () => {
    const app = express();
    app.use(express.json());
    const markdownPath = '/repo/.opencode/commands/markdown.md';
    const getCommandSources = vi.fn((name) => ({
      md: { exists: name === 'markdown', scope: name === 'markdown' ? 'project' : null, path: name === 'markdown' ? markdownPath : null },
      json: { exists: name === 'json', scope: name === 'json' ? 'project' : null },
    }));
    createOpencodeClient.mockReturnValue({
      command: {
        list: vi.fn(async () => ({ data: [
          { name: 'markdown', description: ` ${'😀'.repeat(161)}\nvalue `, template: 'secret markdown template', source: 'command' },
          { name: 'json', description: ' JSON\n command ', template: 'secret JSON template', source: 'command' },
          { name: 'skill-command', description: 'hidden', template: 'secret skill template', source: 'skill' },
        ] })),
      },
    });
    registerConfigEntityRoutes(app, createDependencies(getCommandSources));

    const response = await request(app)
      .post('/api/config/commands/metadata?directory=%2Frepo')
      .send({ catalog: true })
      .expect(200);

    expect(createOpencodeClient).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: 'http://opencode-upstream:4096',
      headers: { Authorization: 'Basic example' },
    }));
    expect(createOpencodeClient.mock.calls[0][0].directory).toBeUndefined();
    expect(response.body.commands).toEqual([
      expect.objectContaining({ name: 'markdown', reference: markdownPath, description: `${'😀'.repeat(160)}…`, scope: 'project', isBuiltIn: false }),
      expect.objectContaining({ name: 'json', reference: 'json', description: 'JSON command', scope: 'project', isBuiltIn: false }),
    ]);
    expect(response.body.commands[0]).not.toHaveProperty('template');
  });

  it('bounds command tag references and excludes unsafe command names', async () => {
    const app = express();
    app.use(express.json());
    const getCommandSources = vi.fn((name) => ({
      md: {
        exists: ['safe-path', 'unsafe-path', 'long-path'].includes(name),
        scope: 'project',
        path: name === 'safe-path'
          ? '/repo/.opencode/commands/safe-path.md'
          : (name === 'unsafe-path' ? '/repo/commands/bad].md' : 'x'.repeat(8_193)),
      },
      json: { exists: false, scope: null },
    }));
    createOpencodeClient.mockReturnValue({
      command: {
        list: vi.fn(async () => ({ data: [
          { name: 'safe-path', source: 'command' },
          { name: 'unsafe-path', source: 'command' },
          { name: 'long-path', source: 'command' },
          { name: 'bad]name', source: 'command' },
          { name: 'bad\rname', source: 'command' },
          { name: 'bad\nname', source: 'command' },
          { name: '   ', source: 'command' },
        ] })),
      },
    });
    registerConfigEntityRoutes(app, createDependencies(getCommandSources));

    const response = await request(app)
      .post('/api/config/commands/metadata?directory=%2Frepo')
      .send({ catalog: true })
      .expect(200);

    expect(response.body.commands.map(({ name, reference }) => ({ name, reference }))).toEqual([
      { name: 'safe-path', reference: '/repo/.opencode/commands/safe-path.md' },
      { name: 'unsafe-path', reference: 'unsafe-path' },
      { name: 'long-path', reference: 'long-path' },
    ]);
  });

  it('returns 502 when the command catalog is not an array instead of an empty success', async () => {
    const app = express();
    app.use(express.json());
    createOpencodeClient.mockReturnValue({
      command: { list: vi.fn(async () => ({ data: { commands: [] } })) },
    });
    registerConfigEntityRoutes(app, createDependencies(vi.fn()));

    const response = await request(app)
      .post('/api/config/commands/metadata?directory=%2Frepo')
      .send({ catalog: true })
      .expect(502);
    expect(response.body).toEqual({ error: 'Command catalog is unavailable' });
  });
});

describe('provider catalog route', () => {
  it('keeps the model catalog available when the optional default request fails', async () => {
    const app = express();
    createOpencodeClient.mockReturnValue({
      provider: { list: vi.fn(async () => ({ data: [{ id: 'openai', name: 'OpenAI' }] })) },
      model: {
        list: vi.fn(async () => ({ data: [{ id: 'model', providerID: 'openai', name: 'Model' }] })),
        default: vi.fn(async () => { throw new Error('default unavailable'); }),
      },
    });
    registerConfigEntityRoutes(app, createDependencies(vi.fn()));
    const response = await request(app).get('/api/config/catalog/providers').expect(200);
    expect(response.body.providers[0].models.model).toEqual({ id: 'model', name: 'Model' });
    expect(response.body.default).toEqual({});
    expect(response.body.partial).toBe(false);
  });

  it('uses the resolved directory, OpenCode auth, SDK providers call, and explicit catalog route', async () => {
    const app = express();
    const resolveProjectDirectory = vi.fn(async () => ({ directory: '/project/from-header' }));
    const location = { directory: '/project/from-header' };
    const providers = vi.fn(async () => ({ data: [] }));
    const models = vi.fn(async () => ({ data: [] }));
    const modelDefault = vi.fn(async () => ({ data: null }));
    createOpencodeClient.mockReturnValue({
      provider: { list: providers },
      model: { list: models, default: modelDefault },
    });
    registerConfigEntityRoutes(app, {
      ...createDependencies(vi.fn()),
      resolveProjectDirectory,
    });
    app.use('/api', (_req, res) => res.status(599).json({ proxy: true }));

    const response = await request(app)
      .get('/api/config/catalog/providers?directory=%2Frepo')
      .set('x-opencode-directory', '/project/from-header')
      .expect(200);

    expect(resolveProjectDirectory).toHaveBeenCalledWith(expect.objectContaining({ query: { directory: '/repo' } }));
    expect(createOpencodeClient).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: 'http://opencode-upstream:4096',
      headers: { Authorization: 'Basic example' },
      fetch: expect.any(Function),
    }));
    expect(createOpencodeClient.mock.calls[0][0].directory).toBeUndefined();
    expect(providers).toHaveBeenCalledWith({ location });
    expect(models).toHaveBeenCalledWith({ location });
    expect(modelDefault).toHaveBeenCalledWith({ location });
    expect(response.body).toEqual({ schemaVersion: 1, providers: [], default: {}, partial: false });
  });

  it('projects ModelInfo.id as the catalog model id and default', async () => {
    const app = express();
    createOpencodeClient.mockReturnValue({
      provider: { list: vi.fn(async () => ({ data: [{ id: 'openai', name: 'OpenAI' }] })) },
      model: {
        list: vi.fn(async () => ({
          data: [{
            id: 'gpt-5.4-mini',
            modelID: 'internal-pack',
            providerID: 'openai',
            name: 'GPT-5.4 Mini',
          }],
        })),
        default: vi.fn(async () => ({
          data: { id: 'gpt-5.4-mini', modelID: 'internal-pack', providerID: 'openai', name: 'GPT-5.4 Mini' },
        })),
      },
    });
    registerConfigEntityRoutes(app, createDependencies(vi.fn()));

    const response = await request(app).get('/api/config/catalog/providers').expect(200);
    expect(response.body.providers).toEqual([{
      id: 'openai',
      name: 'OpenAI',
      models: { 'gpt-5.4-mini': { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' } },
    }]);
    expect(response.body.default).toEqual({ openai: 'gpt-5.4-mini' });
    expect(JSON.stringify(response.body)).not.toContain('internal-pack');
  });

  it('projects v2 thinking variants into the provider catalog and strips request payloads', async () => {
    const app = express();
    createOpencodeClient.mockReturnValue({
      provider: { list: vi.fn(async () => ({ data: [{ id: 'openai', name: 'OpenAI' }] })) },
      model: {
        list: vi.fn(async () => ({
          data: [{
            id: 'gpt-5.4',
            modelID: 'internal-pack',
            providerID: 'openai',
            name: 'GPT 5.4',
            capabilities: { tools: true, input: ['text', 'image'], output: ['text'] },
            variants: [
              { id: 'low', settings: { reasoningEffort: 'low', apiKey: 'variant-settings-sentinel' } },
              { id: 'high', headers: { Authorization: 'variant-headers-sentinel' }, body: { store: false } },
            ],
          }],
        })),
        default: vi.fn(async () => ({ data: null })),
      },
    });
    registerConfigEntityRoutes(app, createDependencies(vi.fn()));

    const response = await request(app).get('/api/config/catalog/providers').expect(200);
    expect(response.body.providers[0].models['gpt-5.4'].variants).toEqual({ low: {}, high: {} });
    expect(response.body.providers[0].models['gpt-5.4'].capabilities).toEqual({
      reasoning: true,
      toolcall: true,
      input: { text: true, image: true },
      output: { text: true },
    });
    expect(JSON.stringify(response.body)).not.toContain('sentinel');
    expect(JSON.stringify(response.body)).not.toContain('internal-pack');
  });

  it('returns 502 for SDK failure and malformed catalog responses', async () => {
    const app = express();
    createOpencodeClient.mockReturnValue({
      provider: { list: vi.fn(async () => ({ data: {} })) },
      model: { list: vi.fn(async () => ({ data: [] })), default: vi.fn(async () => ({ data: null })) },
    });
    registerConfigEntityRoutes(app, createDependencies(vi.fn()));
    await request(app).get('/api/config/catalog/providers').expect(502);

    const failingApp = express();
    createOpencodeClient.mockReturnValue({
      provider: { list: vi.fn(async () => { throw new Error('upstream unavailable'); }) },
      model: { list: vi.fn(async () => ({ data: [] })), default: vi.fn(async () => ({ data: null })) },
    });
    registerConfigEntityRoutes(failingApp, createDependencies(vi.fn()));
    await request(failingApp).get('/api/config/catalog/providers').expect(502);
  });

  it('retries model.list while location plugins are still activating', async () => {
    const app = express();
    const list = vi.fn()
      .mockRejectedValueOnce(new Error('Location plugins did not finish activating'))
      .mockResolvedValueOnce({ data: [{ id: 'gpt-5.4', providerID: 'openai', name: 'GPT 5.4' }] });
    const wait = vi.fn(async () => undefined);
    createOpencodeClient.mockReturnValue({
      provider: { list: vi.fn(async () => ({ data: [{ id: 'openai', name: 'OpenAI' }] })) },
      model: { list, default: vi.fn(async () => ({ data: null })) },
    });
    registerConfigEntityRoutes(app, {
      ...createDependencies(vi.fn()),
      waitForPluginActivation: wait,
    });

    const response = await request(app).get('/api/config/catalog/providers').expect(200);

    expect(list).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledWith(1000);
    expect(response.body.providers[0].models['gpt-5.4'].id).toBe('gpt-5.4');
  });

  it('does not retry unrelated provider catalog failures', async () => {
    const app = express();
    const list = vi.fn(async () => { throw new Error('upstream unavailable'); });
    const wait = vi.fn(async () => undefined);
    createOpencodeClient.mockReturnValue({
      provider: { list: list },
      model: { list: vi.fn(async () => ({ data: [] })), default: vi.fn(async () => ({ data: null })) },
    });
    registerConfigEntityRoutes(app, {
      ...createDependencies(vi.fn()),
      waitForPluginActivation: wait,
    });

    await request(app).get('/api/config/catalog/providers').expect(502);
    expect(list).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
  });

  it('returns 502 for SDK error envelopes that include data', async () => {
    const app = express();
    createOpencodeClient.mockReturnValue({
      provider: { list: vi.fn(async () => { throw new Error('upstream sentinel'); }) },
      model: { list: vi.fn(async () => ({ data: [] })), default: vi.fn(async () => ({ data: null })) },
    });
    registerConfigEntityRoutes(app, createDependencies(vi.fn()));

    const response = await request(app).get('/api/config/catalog/providers').expect(502);
    expect(JSON.stringify(response.body)).not.toContain('sentinel');
  });

  it('falls back to the global provider catalog when a deleted worktree directory is not found', async () => {
    const app = express();
    const providers = vi.fn(async () => ({ data: [{ id: 'openai', name: 'OpenAI' }] }));
    const models = vi.fn(async () => ({ data: [{ id: 'gpt-5.4', providerID: 'openai', name: 'GPT 5.4' }] }));
    const modelDefault = vi.fn(async () => ({ data: { id: 'gpt-5.4', providerID: 'openai', name: 'GPT 5.4' } }));
    createOpencodeClient.mockReturnValue({
      provider: { list: providers },
      model: { list: models, default: modelDefault },
    });
    registerConfigEntityRoutes(app, {
      ...createDependencies(vi.fn()),
      resolveProjectDirectory: async () => ({ directory: null, error: 'Directory not found' }),
    });

    const response = await request(app)
      .get('/api/config/catalog/providers?directory=%2Fdeleted%2Fworktree')
      .expect(200);

    expect(providers).toHaveBeenCalledWith(undefined);
    expect(models).toHaveBeenCalledWith(undefined);
    expect(modelDefault).toHaveBeenCalledWith(undefined);
    expect(response.body.providers[0].models['gpt-5.4'].id).toBe('gpt-5.4');
  });

  it('keeps HTTP 400 for non-directory or denied paths and retries globally on upstream LocationNotFoundError', async () => {
    const invalidApp = express();
    registerConfigEntityRoutes(invalidApp, {
      ...createDependencies(vi.fn()),
      resolveProjectDirectory: async () => ({ directory: null, error: 'Specified path is not a directory' }),
    });
    await request(invalidApp).get('/api/config/catalog/providers?directory=%2Fetc%2Fhosts').expect(400);

    const raceApp = express();
    const providers = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Location not found'), { _tag: 'LocationNotFoundError' }))
      .mockResolvedValueOnce({ data: [{ id: 'openai', name: 'OpenAI' }] });
    const models = vi.fn(async () => ({ data: [{ id: 'gpt-5.4', providerID: 'openai', name: 'GPT 5.4' }] }));
    createOpencodeClient.mockReturnValue({
      provider: { list: providers },
      model: { list: models, default: vi.fn(async () => ({ data: null })) },
    });
    registerConfigEntityRoutes(raceApp, createDependencies(vi.fn()));

    const response = await request(raceApp).get('/api/config/catalog/providers?directory=%2Frace').expect(200);
    expect(providers).toHaveBeenNthCalledWith(1, { location: { directory: '/repo' } });
    expect(providers).toHaveBeenNthCalledWith(2, undefined);
    expect(response.body.providers[0].models['gpt-5.4'].id).toBe('gpt-5.4');
  });
});

describe('agent and command mutation logging', () => {
  it('keeps request bodies and error stacks out of agent and command logs', async () => {
    const app = express();
    app.use(express.json());
    const bodySentinel = 'body-secret-sentinel';
    const stackSentinel = 'stack-secret-sentinel';
    const updateFailure = () => {
      const error = new Error('Update failed');
      error.stack = stackSentinel;
      throw error;
    };
    const dependencies = {
      ...createDependencies(vi.fn()),
      resolveProjectDirectory: async () => ({ directory: '/directory-secret-sentinel' }),
      createAgent: vi.fn(),
      updateAgent: vi.fn(updateFailure),
      createCommand: vi.fn(),
      updateCommand: vi.fn(updateFailure),
    };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    registerConfigEntityRoutes(app, dependencies);

    try {
      const agentCreate = await request(app).post('/api/config/agents/safe-agent').send({ prompt: bodySentinel }).expect(200);
      const commandCreate = await request(app).post('/api/config/commands/safe-command').send({ template: bodySentinel }).expect(200);
      const agentUpdate = await request(app).patch('/api/config/agents/safe-agent').send({ prompt: bodySentinel }).expect(500);
      const commandUpdate = await request(app).patch('/api/config/commands/safe-command').send({ template: bodySentinel }).expect(500);
      const output = JSON.stringify([agentCreate.body, commandCreate.body, agentUpdate.body, commandUpdate.body]);
      const logs = `${log.mock.calls.flat().join(' ')} ${error.mock.calls.flat().join(' ')}`;

      expect(dependencies.createAgent).toHaveBeenCalledTimes(1);
      expect(dependencies.createCommand).toHaveBeenCalledTimes(1);
      expect(dependencies.updateAgent).toHaveBeenCalledTimes(1);
      expect(dependencies.updateCommand).toHaveBeenCalledTimes(1);
      expect(output).not.toContain('sentinel');
      expect(logs).not.toContain(bodySentinel);
      expect(logs).not.toContain(stackSentinel);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });
});

describe('config entity agent metadata route', () => {
  it('normalizes, deduplicates, bounds, and returns agent metadata in one batch', async () => {
    const app = express();
    app.use(express.json());
    const getAgentSources = vi.fn((name) => ({
      md: { exists: name === 'project-agent', scope: name === 'project-agent' ? 'project' : null, path: name === 'project-agent' ? '/repo/.opencode/agents/group/project-agent.md' : null },
      json: { exists: name === 'user-agent', scope: name === 'user-agent' ? 'user' : null },
    }));
    registerConfigEntityRoutes(app, createDependencies(vi.fn(), undefined, getAgentSources));

    const response = await request(app)
      .post('/api/config/agents/metadata?directory=%2Frepo')
      .send({ names: [' project-agent ', 'user-agent', 'project-agent', '', 42] })
      .expect(200);

    expect(getAgentSources).toHaveBeenCalledTimes(2);
    expect(response.body).toEqual({
      agents: {
        'project-agent': {
          scope: 'project',
          isBuiltIn: false,
          sources: {
            md: { exists: true, scope: 'project', path: '/repo/.opencode/agents/group/project-agent.md' },
            json: { exists: false, scope: null },
          },
        },
        'user-agent': {
          scope: 'user',
          isBuiltIn: false,
          sources: {
            md: { exists: false, scope: null, path: null },
            json: { exists: true, scope: 'user' },
          },
        },
      },
    });
  });

  it('bounds agent metadata batches at 500 names', async () => {
    const app = express();
    app.use(express.json());
    const getAgentSources = vi.fn(() => ({
      md: { exists: false, scope: null, path: null },
      json: { exists: false, scope: null },
    }));
    registerConfigEntityRoutes(app, createDependencies(vi.fn(), undefined, getAgentSources));

    await request(app)
      .post('/api/config/agents/metadata?directory=%2Frepo')
      .send({ names: Array.from({ length: 501 }, (_, index) => `agent-${index}`) })
      .expect(200);

    expect(getAgentSources).toHaveBeenCalledTimes(500);
  });
});

describe('global raw configuration routes', () => {
  beforeEach(() => vi.stubEnv('OPENCODE_CONFIG', ''));
  afterEach(() => vi.unstubAllEnvs());
  it('offers an editable JSONC template on a fresh machine and creates it only on save', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yuri-global-config-'));
    const configDirectory = path.join(root, 'opencode');
    const app = express();
    app.use(express.json());
    registerConfigEntityRoutes(app, createDependencies(vi.fn(), configDirectory));
    try {
      const available = await request(app).get('/api/config/global').expect(200);
      expect(available.body.targets).toEqual([{ target: 'opencode', fileName: 'opencode.jsonc' }]);
      const template = await request(app).get('/api/config/global/opencode').expect(200);
      expect(JSON.parse(template.body.content)).toEqual({ $schema: 'https://opencode.ai/config.json' });
      await expect(fs.stat(configDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
      const content = '{\n  // first configuration\n  "model": "provider/model"\n}\n';
      await request(app).put('/api/config/global/opencode').send({ content }).expect(200);
      expect(await fs.readFile(path.join(configDirectory, 'opencode.jsonc'), 'utf8')).toBe(content);
      const loaded = await request(app).get('/api/config/global/opencode').expect(200);
      expect(loaded.body.content).toBe(content);
      await request(app).get('/api/config/global/oh-my-openagent').expect(404);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reads and validates the configured OpenCode file', async () => {
    const app = express();
    app.use(express.json());
    const configDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'yuri-global-config-'));
    await fs.writeFile(path.join(configDirectory, 'opencode.jsonc'), `{
  "$schema": "https://opencode.ai/config.json",
  "model": "imate/deepseek-v4-pro",
  "plugins": ["example-plugin"],
  // Existing comments must round-trip unchanged.
}`, 'utf8');

    registerConfigEntityRoutes(app, createDependencies(vi.fn(), configDirectory));

    const openCode = await request(app).get('/api/config/global/opencode').expect(200);
    expect(openCode.body).toMatchObject({
      target: 'opencode',
      fileName: 'opencode.jsonc',
      content: expect.stringContaining('// Existing comments must round-trip unchanged.'),
    });

    const invalid = await request(app)
      .put('/api/config/global/opencode')
      .send({ content: '{ "model": }' })
      .expect(400);
    expect(invalid.body.error).toContain('Invalid JSONC');

    const saved = await request(app)
      .put('/api/config/global/opencode')
      .send({ content: '{\n  "model": "imate/deepseek-v4-pro",\n  // preserved JSONC syntax\n}' })
      .expect(200);
    expect(saved.body.content).toContain('// preserved JSONC syntax');
    expect(saved.body).toMatchObject({ requiresManualRestart: false, application: 'watch' });
    expect(await fs.readFile(path.join(configDirectory, 'opencode.jsonc'), 'utf8')).toBe(saved.body.content);

    await fs.rm(configDirectory, { recursive: true, force: true });
  });

  it('ignores plugin-specific targets and edits the winning global JSONC document', async () => {
    const app = express();
    app.use(express.json());
    const configDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'yuri-global-config-'));
    await fs.writeFile(path.join(configDirectory, 'opencode.json'), '{ "model": "json-model" }', 'utf8');
    await fs.writeFile(path.join(configDirectory, 'opencode.jsonc'), '{ "model": "jsonc-model" }', 'utf8');
    const pluginTargets = ['oh-my-opencode', 'oh-my-opencode-slim', 'oh-my-openagent'];
    const pluginContent = '{\n  // JSONC configuration\n}';
    for (const target of pluginTargets) {
      await fs.writeFile(path.join(configDirectory, `${target}.jsonc`), pluginContent, 'utf8');
    }

    registerConfigEntityRoutes(app, createDependencies(vi.fn(), configDirectory));

    const available = await request(app).get('/api/config/global').expect(200);
    expect(available.body).toEqual({
      targets: [
        { target: 'opencode', fileName: 'opencode.jsonc' },
      ],
    });

    for (const target of pluginTargets) {
      await request(app).get(`/api/config/global/${target}`).expect(404);
      await request(app).put(`/api/config/global/${target}`).send({ content: '{}' }).expect(404);
      expect(await fs.readFile(path.join(configDirectory, `${target}.jsonc`), 'utf8')).toBe(pluginContent);
    }

    const openCode = await request(app).get('/api/config/global/opencode').expect(200);
    expect(openCode.body).toMatchObject({ fileName: 'opencode.jsonc', content: '{ "model": "jsonc-model" }' });

    await request(app)
      .put('/api/config/global/opencode')
      .send({ content: '{ "model": "updated-json-model" }' })
      .expect(200);
    expect(await fs.readFile(path.join(configDirectory, 'opencode.json'), 'utf8')).toContain('json-model');
    expect(await fs.readFile(path.join(configDirectory, 'opencode.jsonc'), 'utf8')).toContain('updated-json-model');

    await fs.rm(configDirectory, { recursive: true, force: true });
  });
});
