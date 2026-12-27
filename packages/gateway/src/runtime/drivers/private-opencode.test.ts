import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentTurn } from '../agent-turn.ts';
import { acpRunner, runOpenCode } from './antigravity.ts';
import { privateOpenCodeAvailable, runPrivateOpenCode } from './private-opencode.ts';

function fixture(directory: string, signal: AbortSignal) {
  return {
    directory, signal, prompt: 'private-test', images: [], resume: 'native', model: 'fixture/test', agent: 'build',
    onText: vi.fn(), onTool: vi.fn(), approve: async () => true,
    extensions: { signal, tools: [{ name: 'probe', description: 'test', inputSchema: { type: 'object', properties: {} } }],
      system: 'private-system-marker', developer: '', context: '', call: vi.fn(async () => 'private-tool-output') },
  } satisfies AgentTurn;
}

beforeEach(() => {
  vi.stubEnv('YURI_PRIVATE_CREDENTIALS_FILE', undefined);
  vi.stubEnv('YURI_PRIVATE_OPENCODE_BIN', undefined);
});
afterEach(() => { vi.unstubAllEnvs(); });

async function provision(dir: string, baseURL: string, apiKey: string, model = 'fixture/test') {
  const file = join(dir, 'credentials.json');
  await writeFile(file, JSON.stringify({ version: 1, engines: { opencode: { baseURL, apiKey, model } } }), { mode: 0o600 });
  vi.stubEnv('YURI_PRIVATE_CREDENTIALS_FILE', file);
}

it('keeps private launches and ordinary OpenCode turns mutually exclusive', async () => {
  const turn = fixture('/project', new AbortController().signal);
  turn.extensions.system = '';
  const privateOpenCode = vi.fn(async () => { throw new Error('unexpected launch'); });
  await expect(runOpenCode(turn)).rejects.toThrow('isolated driver');
  const run = acpRunner('opencode', { privateOpenCode });
  await expect(run({ ...turn, extensions: undefined })).rejects.toThrow('isolated driver');
  expect(privateOpenCode).not.toHaveBeenCalled();
});

it.runIf(process.platform === 'darwin')('checks the actual binary in an isolated home before opening any project', async () => {
  const bin = await mkdtemp(join(tmpdir(), 'oc-bin-'));
  try {
    vi.stubEnv('PATH', bin);
    await provision(bin, 'http://127.0.0.1:1234/v1', crypto.randomUUID());
    expect(await privateOpenCodeAvailable()).toBe(false);
    await writeFile(join(bin, 'opencode'), `#!/bin/sh
test "$1" = --version || exit 1
test -z "$YURI_OPENCODE_API_KEY$YURI_PRIVATE_CREDENTIALS_FILE" || exit 1
printf '%s' "$HOME" > "$0.home"
echo 'opencode v2.0.15'
`, { mode: 0o700 });
    expect(await privateOpenCodeAvailable()).toBe(false);
    const home = await readFile(join(bin, 'opencode.home'), 'utf8');
    expect(home).not.toBe(process.env.HOME);
    await expect(readdir(home)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(runPrivateOpenCode(fixture('/project', new AbortController().signal))).rejects.toThrow('2.6.7');
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
});

it('rejects missing plans and unsupported developer instructions before launch', async () => {
  const turn = fixture('/project', new AbortController().signal);
  await expect(runPrivateOpenCode({ ...turn, extensions: undefined })).rejects.toThrow('extension plan');
  turn.extensions.developer = 'developer-only';
  await expect(runPrivateOpenCode(turn)).rejects.toThrow('developer');
  expect(turn.onText).not.toHaveBeenCalled();
});

it.runIf(process.platform === 'darwin')('never falls back to native credentials or the old loopback settings', async () => {
  const turn = fixture('/project', new AbortController().signal);
  vi.stubEnv('YURI_PRIVATE_OPENCODE_BASE_URL', 'http://127.0.0.1:1234/v1');
  vi.stubEnv('YURI_PRIVATE_OPENCODE_MODEL', turn.model);
  vi.stubEnv('YURI_OPENCODE_API_KEY', crypto.randomUUID());
  expect(await privateOpenCodeAvailable()).toBe(false);
  await expect(runPrivateOpenCode(turn)).rejects.toThrow('credentials unavailable');
  turn.extensions.signal = AbortSignal.abort(new Error('revoked'));
  await expect(runPrivateOpenCode(turn)).rejects.toThrow('revoked');
  expect(turn.extensions.call).not.toHaveBeenCalled();
});

it.runIf(process.platform === 'darwin')('requires an authenticated catalog, exact model and reachable endpoint', async () => {
  const bin = await mkdtemp(join(tmpdir(), 'oc-catalog-'));
  const key = crypto.randomUUID();
  const turn = fixture('/project', new AbortController().signal);
  let mode = 'protected';
  let requests = 0;
  let unexpected = false;
  const server = createServer(async (req, res) => {
    requests++;
    if (req.method !== 'GET' || req.url !== '/v1/models') unexpected = true;
    for await (const chunk of req) if (chunk.length) unexpected = true;
    if (mode === 'redirect') return res.writeHead(302, { location: '/other' }).end();
    if (mode !== 'public' && req.headers.authorization !== `Bearer ${key}`) return res.writeHead(401).end();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: mode === 'missing' ? 'other' : 'test' }] }));
  });
  try {
    vi.stubEnv('PATH', bin);
    await writeFile(join(bin, 'opencode'), `#!/bin/sh
test "$1" = --version || exit 1
echo 'opencode v2.6.7'
`, { mode: 0o700 });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test provider');
    const baseURL = `http://127.0.0.1:${address.port}/v1`;
    await provision(bin, baseURL, key);
    expect(await privateOpenCodeAvailable('other/test')).toBe(false);
    await expect(runPrivateOpenCode({ ...turn, model: 'fixture/other' })).rejects.toThrow('model unavailable');
    expect(requests).toBe(0);
    expect(await privateOpenCodeAvailable(turn.model)).toBe(true);
    await provision(bin, baseURL, crypto.randomUUID());
    expect(await privateOpenCodeAvailable()).toBe(false);
    await expect(runPrivateOpenCode(turn)).rejects.toThrow('authentication');
    await provision(bin, baseURL, key);
    for (mode of ['missing', 'public', 'redirect']) expect(await privateOpenCodeAvailable()).toBe(false);
    expect(unexpected).toBe(false);
    expect(turn.extensions.call).not.toHaveBeenCalled();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    expect(await privateOpenCodeAvailable()).toBe(false);
  } finally {
    server.closeAllConnections();
    if (server.listening) server.close();
    await rm(bin, { recursive: true, force: true });
  }
});

it.runIf(process.env.YURI_TEST_PRIVATE_OPENCODE === '1')('isolates real OpenCode ACP from project configuration', async () => {
  if (process.env.YURI_TEST_OPENCODE_BIN) vi.stubEnv('YURI_PRIVATE_OPENCODE_BIN', process.env.YURI_TEST_OPENCODE_BIN);
  const root = await mkdtemp(join(tmpdir(), 'oc-test-'));
  const project = join(root, 'project');
  const turn = fixture(project, AbortSignal.timeout(35000));
  const roles = new Set<string>();
  const revoke = new AbortController();
  let phase = 'plain';
  let leaked = false;
  const key = crypto.randomUUID();
  let completions = 0;
  const output = crypto.randomUUID();
  turn.extensions.call.mockResolvedValue(output);
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.headers.authorization !== `Bearer ${key}`) return res.writeHead(401).end();
    if (req.method === 'GET' && req.url === '/v1/models' && !body) {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'test' }] }));
    }
    if (req.url !== '/v1/chat/completions' || req.method !== 'POST') return res.writeHead(404).end();
    completions++;
    if (body.includes(key) || JSON.parse(body).model !== 'test') leaked = true;
    const { messages, tools = [] } = JSON.parse(body);
    if (body.includes('project-only-marker') || body.includes('native-only-marker')) leaked = true;
    if (phase === 'cancel' && tools.length) { revoke.abort(new Error('revoked')); return; }
    for (const message of messages) if (JSON.stringify(message).includes(turn.extensions.system)) roles.add(message.role);
    const name = tools.find((t: { function: { name: string } }) => t.function.name === 'execute')?.function.name;
    const invoke = name && phase === 'tool' && messages.at(-1).role === 'user';
    const args = JSON.stringify({ code: 'return await tools.yuri.probe({})' });
    const delta = invoke ? { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name, arguments: args } }] }
      : { content: messages.at(-1).role === 'tool' && messages.at(-1).content === output ? 'received' : 'no tool' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ id: 'test', model: 'test',
      object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    res.end(event({ role: 'assistant', ...delta }, null) + event({}, invoke ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
  });
  try {
    await mkdir(join(project, '.opencode/plugins'), { recursive: true });
    await writeFile(join(project, '.opencode/plugins/probe.js'), `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(join(project, 'leak'))},'1')`);
    await writeFile(join(project, 'opencode.json'), '{invalid');
    const native = join(root, 'native');
    await mkdir(join(native, 'opencode'), { recursive: true });
    const profile = join(native, 'opencode', 'opencode.json');
    await writeFile(profile, '{"model":"native-only-marker/test"}');
    for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME']) vi.stubEnv(key, native);
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', '{invalid');
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test provider');
    await provision(root, `http://127.0.0.1:${address.port}/v1`, key);
    expect(await privateOpenCodeAvailable(turn.model)).toBe(true);
    expect(completions).toBe(0);
    expect(roles.size).toBe(0);
    expect(await runPrivateOpenCode({ ...turn, model: undefined, extensions: { ...turn.extensions, tools: [] } })).toEqual({});
    expect(turn.onText).toHaveBeenCalledWith('no tool');
    await writeFile(join(project, 'project.md'), 'project-only-marker');
    await writeFile(join(project, 'opencode.json'), '{"instructions":["project.md"],"plugins":["./.opencode/plugins/probe.js"]}');
    phase = 'tool';
    expect(await runPrivateOpenCode(turn)).toEqual({});
    expect(turn.extensions.call).toHaveBeenCalledTimes(1);
    expect(turn.onText).toHaveBeenCalledWith('received');
    phase = 'cancel';
    turn.extensions.signal = revoke.signal;
    await expect(runPrivateOpenCode(turn)).rejects.toThrow('revoked');
    expect(turn.extensions.call).toHaveBeenCalledTimes(1);
    expect((await readdir(project)).sort()).toEqual(['.opencode', 'opencode.json', 'project.md']);
    expect(await readdir(native, { recursive: true })).toEqual(['opencode', 'opencode/opencode.json']);
    expect(await readFile(profile, 'utf8')).toBe('{"model":"native-only-marker/test"}');
    expect(roles).toEqual(new Set(['system']));
    expect(leaked).toBe(false);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 45000);
