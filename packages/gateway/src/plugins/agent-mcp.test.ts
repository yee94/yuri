import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it } from 'vitest';
import { openSqliteDb } from '../core/sqlite.ts';
import { AgentRegistry } from './agent-registry.ts';
import type { AgentExtensions } from './agent-contract.ts';
import { withAgentMcp as sourceBridge } from './agent-mcp.ts';

// Run the same subprocess suite against the emitted gateway chunk after build:gateway.
const withAgentMcp: typeof sourceBridge = process.env.YURI_TEST_MCP_DIST
  ? (await import(process.env.YURI_TEST_MCP_DIST)).withAgentMcp : sourceBridge;

const tool = { name: 'probe', description: 'Read a value', inputSchema: {
  type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false,
} };
const fixture = (call: AgentExtensions['call'], signal = new AbortController().signal): AgentExtensions => ({
  tools: [tool], signal, call, system: '', developer: '', context: '',
});
const invoke = (value: unknown) => ({ name: 'probe', arguments: { value } });
type Config = Parameters<Parameters<typeof withAgentMcp>[1]>[0];

function connect(config: Config) {
  const child = spawn(config.command, config.args, { env: config.env, stdio: 'pipe' });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const read = async () => {
    const line = await lines.next();
    if (line.done) throw new Error('MCP closed before reply');
    return JSON.parse(line.value);
  };
  function send(id: number | string | undefined, method: string, params: object = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  }
  async function initialize() {
    send(0, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect((await read()).result.protocolVersion).toBe('2025-06-18');
    send(undefined, 'notifications/initialized');
  }
  return { child, send, read, initialize, closed, stderr: () => stderr };
}

it('authenticates once, negotiates stdio, checks schema and rejects replays before execution', async () => {
  const calls: string[] = [];
  const config = await withAgentMcp(fixture(async (id, _, input) => {
    calls.push(id);
    if (id === 'mcp:6') throw new Error('private exception');
    return input;
  }), async server => {
    expect(path.isAbsolute(server.command)).toBe(true);
    if (process.env.YURI_TEST_MCP_DIST) {
      expect(server.args[0]).toBe(path.resolve(path.dirname(process.env.YURI_TEST_MCP_DIST), '..', 'agent-mcp-stdio.mjs'));
    }
    expect(server.args.join(' ')).not.toContain(server.env.YURI_MCP_KEY);
    if (process.platform !== 'win32') expect(statSync(path.dirname(server.env.YURI_MCP_ENDPOINT)).mode & 0o077).toBe(0);
    const denied = connect({ ...server, env: { ...server.env, YURI_MCP_KEY: '0'.repeat(64) } });
    expect((await denied.closed)[0]).toBe(1);
    expect(denied.stderr()).toBe('');
    const c = connect(server);
    c.send(-1, 'tools/call', invoke('too early'));
    expect((await c.read()).error.code).toBe(-32002);
    await c.initialize();
    const pending = server.waitForTools(new AbortController().signal);
    c.send(1, 'tools/list');
    await pending;
    expect((await c.read()).result.tools).toEqual([tool]);
    const replay = connect(server);
    expect((await replay.closed)[0]).toBe(1);
    c.send(2, 'tools/call', invoke(3));
    c.send(3, 'tools/call', { name: 'hidden' });
    expect((await c.read()).error.code).toBe(-32602);
    expect((await c.read()).error.code).toBe(-32602);
    c.send(4, 'tools/call', invoke('测试'));
    expect((await c.read()).result.content[0].text).toBe('{"value":"测试"}');
    c.send(4, 'tools/call', invoke('again'));
    expect((await c.read()).error.code).toBe(-32600);
    c.send(6, 'tools/call', invoke('denied'));
    const response = await c.read();
    expect(response.result.isError).toBe(true);
    expect(JSON.stringify(response)).not.toContain('private exception');
    expect(calls).toEqual(['mcp:4', 'mcp:6']);
    c.child.stdin.end();
    await c.closed;
    expect(c.stderr()).toBe('');
    return server;
  });
  expect(existsSync(config.env.YURI_MCP_ENDPOINT)).toBe(false);
});

it('revokes the real registry lease during approval without executing the write or accepting reconnect', async () => {
  const db = await openSqliteDb(':memory:');
  const registry = new AgentRegistry(db, 'local');
  const directory = process.cwd();
  let writes = 0;
  let approvals = 0;
  let disconnected = false;
  try {
    registry.register({
      id: 'probe', name: 'Probe', version: '1.0.0', engines: ['claude-code'],
      methods: [{ id: 'update', inputSchema: tool.inputSchema, access: 'write', execute: async () => ++writes }],
      tools: [{ name: tool.name, description: tool.description, method: 'update' }],
    }, 'native');
    const { id, revision } = registry.list(directory).find(row => row.id === 'probe')!;
    registry.enable(directory, id, revision, true);
    await expect(registry.run({
      instanceID: 'local', directory, engine: 'claude-code', sessionID: 'session', messageID: 'message',
      signal: new AbortController().signal, approve: async () => {
        approvals++;
        registry.enable(directory, id, revision, false);
        return true;
      },
    }, registry.revision(directory, 'claude-code'), extensions => withAgentMcp(extensions, async server => {
      const c = connect(server);
      await c.initialize();
      c.send(1, 'tools/call', invoke('write'));
      await c.closed;
      disconnected = (await connect(server).closed)[0] === 1;
    }))).rejects.toThrow();
    expect(disconnected).toBe(true);
    expect(approvals).toBe(1);
    expect(writes).toBe(0);
  } finally {
    registry.close();
    db.close();
  }
});

it('cancels one request without leaking a late response and aborts all pending work on revocation', async () => {
  const turn = new AbortController();
  const stopped: string[] = [];
  const wait = async (id: string, _name: string, _input: unknown, signal?: AbortSignal) => {
    if (!signal) throw new Error('missing cancellation');
    await once(signal, 'abort');
    stopped.push(id);
    return 'late';
  };
  await expect(withAgentMcp(fixture(wait, turn.signal), async server => {
    const c = connect(server);
    await c.initialize();
    c.send('a', 'tools/call', invoke('a'));
    c.send(undefined, 'notifications/cancelled', { requestId: 'a' });
    c.send(1, 'ping');
    expect((await c.read()).id).toBe(1);
    for (let id = 2; id <= 10; id++) c.send(id, 'tools/call', invoke('b'));
    expect((await c.read()).error.code).toBe(-32000);
    expect(stopped).toEqual(['mcp:"a"']);
    turn.abort(new Error('revoked'));
    await c.closed;
    expect(stopped).toHaveLength(9);
  })).rejects.toThrow('revoked');
});

it('closes on oversized unterminated frames and cleans up after driver failure', async () => {
  let endpoint = '';
  await expect(withAgentMcp(fixture(async () => 'unused'), async server => {
    endpoint = server.env.YURI_MCP_ENDPOINT;
    const c = connect(server);
    await c.initialize();
    c.child.stdin.write('x'.repeat(256 * 1024 + 1));
    await c.closed;
    throw new Error('driver failed');
  })).rejects.toThrow('driver failed');
  expect(existsSync(endpoint)).toBe(false);
});

it('rejects discovery when cancelled and revokes pending work when the helper dies', async () => {
  const wait = async (_id: string, _name: string, _input: unknown, signal?: AbortSignal) => {
    if (!signal) throw new Error('missing cancellation');
    await once(signal, 'abort');
    done();
  };
  let done!: () => void;
  const cancelled = new Promise<void>(resolve => { done = resolve; });
  await withAgentMcp(fixture(wait), async server => {
    const c = connect(server);
    await c.initialize();
    const cancel = new AbortController();
    const pending = server.waitForTools(cancel.signal);
    cancel.abort(new Error('stop waiting'));
    await expect(pending).rejects.toThrow('stop waiting');
    c.send(1, 'tools/call', invoke('pending'));
    c.send(2, 'ping');
    expect((await c.read()).id).toBe(2);
    c.child.kill();
    await c.closed;
    await cancelled;
    await expect(server.waitForTools(new AbortController().signal)).rejects.toThrow('unavailable');
  });
});

it('keeps malformed requests recoverable and returns bounded errors for unserializable or oversized output', async () => {
  await withAgentMcp(fixture(async id => id === 'mcp:2' ? 1n : 'x'.repeat(512 * 1024 + 1)), async server => {
    const c = connect(server);
    await c.initialize();
    c.child.stdin.write('{\n');
    expect((await c.read()).error.code).toBe(-32700);
    c.send(1, 'methods/invoke');
    expect((await c.read()).error.code).toBe(-32601);
    for (const id of [2, 3]) {
      c.send(id, 'tools/call', invoke('output'));
      const response = await c.read();
      expect(response.result.isError).toBe(true);
      expect(JSON.stringify(response).length).toBeLessThan(256);
    }
    c.child.stdin.end();
    await c.closed;
  });
});
