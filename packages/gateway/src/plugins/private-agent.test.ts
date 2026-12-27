import { chmodSync, existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawnAgentProcess } from '../runtime/drivers/acp.ts';
import { privateAgentEnv, privateCredentialsAvailable, sweepPrivateAgents, withPrivateAgent } from './private-agent.ts';

const fileVariable = 'YURI_PRIVATE_CREDENTIALS_FILE';
beforeEach(() => { vi.stubEnv(fileVariable, undefined); });
afterEach(() => vi.unstubAllEnvs());

async function fixture(run: (dir: string, file: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'private-fixture-'));
  const file = join(dir, 'yuri.json');
  vi.stubEnv(fileVariable, file);
  try { await run(dir, file); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const inspect = (engine: string) => withPrivateAgent(engine, new AbortController().signal, async env => env);

it.runIf(process.env.YURI_TEST_PRIVATE_PI === '1' && process.platform !== 'win32')(
  'runs real Pi with file credentials, an isolated model and a loopback tool round trip', () => fixture(async (dir, file) => {
    const { runPi } = await import('../runtime/drivers/pi.ts');
    const apiKey = crypto.randomUUID();
    const probe = crypto.randomUUID();
    const requests: boolean[] = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const input = JSON.parse(body);
      const answer = requests.length === 1;
      const valid = req.url === '/v1/chat/completions' && req.headers.authorization === `Bearer ${apiKey}` &&
        !body.includes(apiKey) && input.model === 'local' && input.messages[0].role === 'system' &&
        input.messages[0].content.includes('private instruction') && input.tools.some((t: { function: { name: string } }) => t.function.name === 'yuri_probe') &&
        (!answer || (input.messages.at(-1).role === 'tool' && input.messages.at(-1).content === probe));
      requests.push(valid);
      if (!valid || requests.length > 2) return void res.writeHead(400).end();
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const delta = answer ? { role: 'assistant', content: probe } : { role: 'assistant', tool_calls: [
        { index: 0, id: 'probe_id', type: 'function', function: { name: 'yuri_probe', arguments: '{}' } },
      ] };
      for (const choice of [{ delta, finish_reason: null }, { delta: {}, finish_reason: answer ? 'stop' : 'tool_calls' }]) {
        res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'local', choices: [{ index: 0, ...choice }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture port');
      const pi = { apiKey, baseURL: `http://127.0.0.1:${address.port}/v1`, model: 'local' };
      writeFileSync(file, JSON.stringify({ version: 1, engines: { pi } }), { mode: 0o600 });
      const directory = mkdtempSync(join(dir, 'project-'));
      const signal = AbortSignal.timeout(15000);
      for (const model of ['__default__', 'yuri/local']) {
        requests.length = 0;
        let output = '';
        const call = vi.fn(async () => probe);
        const result = await runPi({ directory, signal, prompt: 'probe', images: [], model, resume: 'ignored',
          onText: text => { output += text; }, onTool() {}, approve: async () => false,
          extensions: { signal, system: 'private instruction', developer: '', context: '', call,
            tools: [{ name: 'yuri_probe', description: 'probe', inputSchema: { type: 'object', properties: {} } }] },
        });
        expect(result).toEqual({});
        expect(requests).toEqual([true, true]);
        expect(call).toHaveBeenCalledTimes(1);
        expect(output === probe).toBe(true);
      }
      expect(readdirSync(directory)).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }), 20000);

for (const engine of ['codex', 'claude-code']) {
  it.runIf(process.env.YURI_TEST_PRIVATE_AUTH === '1' && process.platform !== 'win32')(
    `authenticates real ${engine} against a loopback-only fake provider`, () => fixture(async (dir, file) => {
      const codex = engine === 'codex';
      const driver = codex ? (await import('../runtime/drivers/codex.ts')).runCodex
        : (await import('../runtime/drivers/claude-code.ts')).runClaudeCode;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
      const apiKey = crypto.randomUUID();
      let authenticated = false;
      const server = createServer((req, res) => {
        req.resume();
        if (req.url?.split('?')[0] === (codex ? '/v1/responses' : '/v1/messages')) {
          authenticated = codex ? req.headers.authorization === `Bearer ${apiKey}` : req.headers['x-api-key'] === apiKey;
          controller.abort();
        }
        res.writeHead(401).end();
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing fixture port');
        const baseURL = `http://127.0.0.1:${address.port}${codex ? '/v1' : ''}`;
        writeFileSync(file, JSON.stringify({ version: 1, engines: { [engine]: { apiKey, baseURL } } }), { mode: 0o600 });
        const directory = mkdtempSync(join(dir, 'project-'));
        await driver({ signal, directory, prompt: 'auth probe', images: [], model: codex ? 'gpt-5.4' : 'claude-sonnet-4-6',
          onText() {}, onTool() {}, approve: async () => false,
          extensions: { signal, tools: [], system: '', developer: '', context: '', call: async () => null },
        }).catch(() => undefined);
        expect(authenticated).toBe(true);
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }), 20000);
}

it.skipIf(process.platform === 'win32')('validates Pi without a profile and writes only the isolated provider with a key reference', () => fixture(async (dir, file) => {
  const apiKey = crypto.randomUUID();
  const pi = { baseURL: 'https://example.org/v1', model: 'local-1.2', apiKey };
  vi.stubEnv('TMPDIR', dir);
  vi.stubEnv('PI_CODING_AGENT_DIR', dir);
  vi.stubEnv('OPENAI_API_KEY', 'ambient');
  expect(await privateCredentialsAvailable('pi')).toBe(false);
  writeFileSync(file, JSON.stringify({ version: 1, engines: { pi } }), { mode: 0o600 });
  expect(await privateCredentialsAvailable('pi')).toBe(true);
  expect(await privateCredentialsAvailable('constructor')).toBe(false);
  expect(await privateCredentialsAvailable('codex')).toBe(false);
  expect(readdirSync(dir)).toEqual(['yuri.json']);
  const home = await withPrivateAgent('pi', new AbortController().signal, async env => {
    expect(env.PI_CODING_AGENT_DIR).toBe(join(env.HOME!, '.pi', 'agent'));
    const config = join(env.PI_CODING_AGENT_DIR!, 'models.json');
    expect(statSync(config).mode & 0o777).toBe(0o600);
    const raw = readFileSync(config, 'utf8');
    expect(raw.includes(apiKey)).toBe(false);
    expect(JSON.parse(raw)).toEqual({ providers: { yuri: { api: 'openai-completions', baseUrl: pi.baseURL,
      apiKey: '$YURI_PI_API_KEY', models: [{ id: pi.model, name: pi.model }] } } });
    expect(env.YURI_PI_API_KEY === apiKey).toBe(true);
    expect(env.YURI_PI_MODEL).toBe('yuri/local-1.2');
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env[fileVariable]).toBeUndefined();
    return env.HOME!;
  });
  expect(existsSync(home)).toBe(false);
  for (const patch of [{ model: undefined }, { model: 'other/name' }, { model: 'local:high' }, { model: '--flag' },
    { provider: 'openai' }, { apiKey: '' }, { baseURL: 'http://example.org' }]) {
    writeFileSync(file, JSON.stringify({ version: 1, engines: { pi: { ...pi, ...patch } } }));
    expect(await privateCredentialsAvailable('pi')).toBe(false);
    await expect(inspect('pi')).rejects.toThrow(/^Invalid Yuri private agent credentials$/);
  }
}));

it.skipIf(process.platform === 'win32')('scopes OpenCode credentials to its private profile and validates model identity', () => fixture(async (_dir, file) => {
  const opencode = { apiKey: crypto.randomUUID(), baseURL: 'https://example.org/v1/', model: 'fixture/test' };
  const save = (patch: object) => writeFileSync(file, JSON.stringify({ version: 1, engines: { opencode: { ...opencode, ...patch } } }), { mode: 0o600 });
  save({});
  expect(await privateCredentialsAvailable('opencode')).toBe(true);
  const env = await inspect('opencode');
  expect(env.YURI_OPENCODE_API_KEY === opencode.apiKey).toBe(true);
  expect(env.YURI_OPENCODE_BASE_URL).toBe('https://example.org/v1');
  expect(env.YURI_OPENCODE_MODEL).toBe('fixture/test');
  expect(env.YURI_PRIVATE_CREDENTIALS_FILE).toBeUndefined();
  expect(env.YURI_PI_API_KEY).toBeUndefined();
  expect(Object.values(await inspect('pi')).includes(opencode.apiKey)).toBe(false);
  expect(Object.values(await inspect('codex')).includes(opencode.apiKey)).toBe(false);
  save({ model: 'test' });
  expect((await inspect('opencode')).YURI_OPENCODE_MODEL).toBe('yuri/test');
  chmodSync(file, 0o644);
  expect(await privateCredentialsAvailable('opencode')).toBe(false);
  chmodSync(file, 0o600);
  for (const patch of [{ model: undefined }, { model: 'fixture/' }, { model: '../other' }, { model: 'foo/bar#v' },
    { apiKey: '' }, { baseURL: 'http://example.org/v1' }, { baseURL: 'https://example.org/?key=x' }, { plugins: [] }]) {
    save(patch);
    expect(await privateCredentialsAvailable('opencode')).toBe(false);
    await expect(inspect('opencode')).rejects.toThrow(/^Invalid Yuri private agent credentials$/);
  }
}));

it('ignores plaintext credentials and native endpoints without a dedicated file', async () => {
  vi.stubEnv(fileVariable, undefined);
  for (const key of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'YURI_PRIVATE_CODEX_API_KEY', 'YURI_PRIVATE_OPENAI_API_KEY']) {
    vi.stubEnv(key, 'ignored');
  }
  const env = await inspect('codex');
  expect(await privateCredentialsAvailable('codex')).toBe(false);
  expect(env.OPENAI_API_KEY).toBeUndefined();
  expect(env.OPENAI_BASE_URL).toBeUndefined();
});

it.skipIf(process.platform === 'win32')('provisions only the exact engine and validated endpoint', () => fixture(async (_, file) => {
  const engines = {
    codex: { apiKey: crypto.randomUUID(), baseURL: 'https://example.org/v1' },
    'claude-code': { apiKey: crypto.randomUUID(), baseURL: 'http://[::1]:8080' },
    gemini: { apiKey: crypto.randomUUID(), baseURL: 'http://localhost:8080' },
  };
  writeFileSync(file, JSON.stringify({ version: 1, engines }), { mode: 0o600 });
  for (const [id, key, url] of [['codex', 'OPENAI_API_KEY', 'OPENAI_BASE_URL'],
    ['claude-code', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'], ['gemini', 'GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL']] as const) {
    expect(await privateCredentialsAvailable(id)).toBe(true);
    await withPrivateAgent(id, new AbortController().signal, async env => {
      expect(env[key] === engines[id].apiKey).toBe(true);
      expect(env[url]).toBe(engines[id].baseURL);
      expect(Object.keys(env).filter(k => /API_KEY|BASE_URL|^YURI_/.test(k))).toEqual([key, url]);
      if (id === 'codex') {
        const config = readFileSync(join(env.CODEX_HOME!, 'config.toml'), 'utf8');
        expect(config.includes(engines.codex.apiKey)).toBe(false);
        expect(config).toContain('env_key = "OPENAI_API_KEY"');
      }
    });
  }
  expect(Object.keys(await inspect('constructor')).some(k => k.endsWith('_API_KEY'))).toBe(false);
}));

it.skipIf(process.platform === 'win32')('rejects unsafe files, malformed credentials and untrusted URLs without echoing input', () => fixture(async (dir, file) => {
  const invalid = async () => {
    expect(await privateCredentialsAvailable('codex')).toBe(false);
    await expect(inspect('codex')).rejects.toThrow(/^Invalid Yuri private agent credentials$/);
  };
  await invalid();
  writeFileSync(file, '{bad', { mode: 0o600 });
  await invalid();
  for (const baseURL of ['http://example.org', 'http://127.0.0.1.example.org', 'http://localhost.evil', 'http://[::]',
    'https://user:pass@example.org', 'https://@example.org', 'https://example.org?api_key=x', 'file:///tmp', 'https://[bad']) {
    writeFileSync(file, JSON.stringify({ version: 1, engines: { codex: { baseURL, apiKey: crypto.randomUUID() } } }));
    await invalid();
  }
  writeFileSync(file, JSON.stringify({ version: 1, engines: {} }));
  chmodSync(file, 0o644);
  await invalid();
  chmodSync(file, 0o600);
  const alias = join(dir, 'link');
  symlinkSync(file, alias);
  vi.stubEnv(fileVariable, alias);
  await invalid();
  vi.stubEnv(fileVariable, file);
  linkSync(file, join(dir, 'hardlink'));
  await invalid();
}));

it.skipIf(process.platform === 'win32')('reclaims only old, owned profiles with a dead Host', () => fixture(async root => {
  const stale = Date.now() - 48 * 3600_000;
  const make = (patch: Record<string, unknown> | null) => {
    const home = mkdtempSync(join(root, 'yuri-agent-'));
    const { dev, ino } = statSync(home);
    if (patch) writeFileSync(join(home, '.yuri-private-owner.json'), JSON.stringify({ version: 1,
      home, dev, ino, uid: process.getuid?.(), pid: 0x7ffffffe, created: stale, ...patch }), { mode: 0o600 });
    return home;
  };
  const expired = make({});
  const retained = [make(null), make({ pid: process.pid }), make({ uid: -1 }), make({ home: root }),
    make({ created: Date.now() }), make({ pid: -1 }), make({ ino: -1 })];
  const unsafe = make({});
  chmodSync(join(unsafe, '.yuri-private-owner.json'), 0o644);
  retained.push(unsafe);
  const link = join(root, 'yuri-agent-abcdef');
  symlinkSync(retained[0]!, link);
  await sweepPrivateAgents(root);
  expect(existsSync(expired)).toBe(false);
  expect([...retained, link].every(home => existsSync(home))).toBe(true);
}));

const ambient = {
  SSH_AUTH_SOCK: 'ambient', DBUS_SESSION_BUS_ADDRESS: 'ambient', OPENCODE_SERVER_URL: 'ambient',
  OPENAI_API_KEY: 'ambient', NODE_OPTIONS: 'ambient', HTTP_PROXY: 'ambient', HOME: 'ambient',
  CODEX_HOME: 'ambient', USERPROFILE: 'ambient', APPDATA: 'ambient', XDG_CONFIG_HOME: 'ambient',
};

it('builds independent Windows and Unix environments without relative executable search or ambient state', () => {
  const home = 'D:\\Temp\\private';
  const windows = privateAgentEnv('codex', home, {
    ...ambient, Path: '"C:\\Tools";.;D:relative;;\\relative', SYSTEMROOT: 'C:\\Windows',
  }, true);
  expect(windows).toMatchObject({ HOME: home, USERPROFILE: home, HOMEDRIVE: 'D:', HOMEPATH: '\\Temp\\private',
    PATH: 'C:\\Tools', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    APPDATA: home + '\\AppData\\Roaming', LOCALAPPDATA: home + '\\AppData\\Local',
    CODEX_HOME: home + '\\.codex', TEMP: home + '\\tmp', XDG_RUNTIME_DIR: home + '\\run' });
  const unix = privateAgentEnv('claude-code', '/private', { ...ambient, PATH: '.::/bin:relative:/usr/bin' }, false);
  expect(unix).toMatchObject({ HOME: '/private', PATH: '/bin:/usr/bin', CLAUDE_CONFIG_DIR: '/private/.claude' });
  expect(unix.CODEX_HOME).toBeUndefined();
  for (const env of [windows, unix]) expect(Object.values(env)).not.toContain('ambient');
});

const probe = `
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  const env = process.env;
  if (os.homedir() !== env.HOME || os.tmpdir() !== env.TMPDIR || env.EXTRA || env.YURI_PRIVATE_PROBE) process.exit(2);
  for (const dir of [env.HOME, env.XDG_RUNTIME_DIR, env.XDG_STATE_HOME, env.XDG_CONFIG_HOME,
    env.XDG_CACHE_HOME, env.XDG_DATA_HOME, env.TMPDIR, env.CODEX_HOME, path.join(env.HOME,'logs'),
    ...(process.platform === 'win32' ? [env.APPDATA, env.LOCALAPPDATA] : [])]) {
    if (dir !== env.HOME && !dir.startsWith(env.HOME + path.sep)) process.exit(3);
    fs.writeFileSync(path.join(dir, 'probe'), 'ok', { flag: 'wx' });
  }
  console.log('ok');`;

it('runs parallel real processes with replacement environments, private state and cleanup', async () => {
  const previous = process.env.YURI_PRIVATE_PROBE;
  process.env.YURI_PRIVATE_PROBE = 'ambient';
  try {
    const homes = await Promise.all([1, 2].map(() => withPrivateAgent('codex', new AbortController().signal, async isolatedEnv => {
      const home = isolatedEnv.HOME!;
      if (process.platform !== 'win32') expect(statSync(home).mode & 0o777).toBe(0o700);
      const { child, close } = spawnAgentProcess({ command: process.execPath, args: ['-e', probe],
        env: { EXTRA: 'ambient' }, isolatedEnv: { ...isolatedEnv } }, home);
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      await close();
      expect(output.trim()).toBe('ok');
      expect(existsSync(join(home, 'logs', 'probe'))).toBe(true);
      return home;
    })));
    expect(new Set(homes).size).toBe(2);
    for (const home of homes) expect(existsSync(home)).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.YURI_PRIVATE_PROBE;
    else process.env.YURI_PRIVATE_PROBE = previous;
  }
});

it('rejects pre-cancelled runs and accidental native launches, and removes failed profiles', async () => {
  const controller = new AbortController();
  let home = '';
  await expect(withPrivateAgent('../untrusted', controller.signal, async env => {
    home = env.HOME!;
    spawnAgentProcess({ command: process.execPath, args: ['-e', ''] }, home);
  })).rejects.toThrow('Invalid private agent scope');
  expect(home).toBeTruthy();
  expect(existsSync(home)).toBe(false);
  controller.abort(new Error('cancelled'));
  await expect(withPrivateAgent('codex', controller.signal, async () => 'unexpected')).rejects.toThrow('cancelled');
});

it('rejects delayed work that outlives the driver callback', async () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const { late } = await withPrivateAgent('probe', new AbortController().signal, async isolatedEnv => ({
    late: wait.then(() => spawnAgentProcess({ command: process.execPath, args: ['-e', ''], isolatedEnv }, undefined)),
  }));
  release();
  await expect(late).rejects.toThrow('Invalid private agent scope');
});

it.skipIf(process.platform === 'win32')('kills a tool in the private process group when its leader exits first', async () => {
  const controller = new AbortController();
  await withPrivateAgent('control', controller.signal, async control => {
    const marker = join(control.HOME!, 'late');
    await withPrivateAgent('probe', controller.signal, async isolatedEnv => {
      const tool = `console.log('ready'); setTimeout(() => require('node:fs').writeFileSync(process.env.MARKER, 'late'), 300)`;
      const leader = `
        const tool = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(tool)}]);
        tool.stdout.once('data', () => { console.log('started'); process.exit(0); });`;
      const { child, close } = spawnAgentProcess({ command: process.execPath, args: ['-e', leader],
        isolatedEnv: { ...isolatedEnv, MARKER: marker } }, isolatedEnv.HOME);
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      await close();
      expect(output.trim()).toBe('started');
    });
    await new Promise(resolve => setTimeout(resolve, 450));
    expect(existsSync(marker)).toBe(false);
  });
});

for (const mode of ['abort', 'return', 'throw']) {
  it(`reaps an outstanding process before profile cleanup on ${mode}`, async () => {
    const controller = new AbortController();
    let home = '';
    let closed = false;
    const run = withPrivateAgent('probe', controller.signal, async isolatedEnv => {
      home = isolatedEnv.HOME!;
      const { child } = spawnAgentProcess({ command: process.execPath, isolatedEnv,
        args: ['-e', `console.log('ready'); setTimeout(() => {}, 15000)`] }, home);
      const done = new Promise<void>(resolve => child.once('close', () => { closed = existsSync(home); resolve(); }));
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.stdout.once('data', () => resolve());
      });
      if (mode === 'throw') throw new Error('failed');
      if (mode === 'abort') {
        controller.abort(new Error('cancelled'));
        await done;
      }
      return 'ok';
    });
    if (mode === 'return') expect(await run).toBe('ok');
    else await expect(run).rejects.toThrow(mode === 'throw' ? 'failed' : 'cancelled');
    expect(closed).toBe(true);
    expect(existsSync(home)).toBe(false);
  });
}
