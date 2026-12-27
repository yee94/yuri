import type { AgentExtensions } from './agent-contract.ts';
import { assertPluginValue } from './agent-package.ts';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
type Id = string | number;
const validId = (id: unknown): id is Id => typeof id === 'string' ? id.length <= 128 : Number.isSafeInteger(id);
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const content = (text: string) => ({ content: [{ type: 'text', text }] });
const toolError = (text: string) => ({ ...content(text), isError: true });

export function mcpProtocol(extensions: AgentExtensions, send: (response: object) => void, onList: () => void) {
  const tools = extensions.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema: structuredClone(inputSchema) }));
  const catalog = new Map(tools.map(tool => [tool.name, tool]));
  if (catalog.size !== tools.length || tools.length > 256 || Buffer.byteLength(JSON.stringify(tools)) > 512 * 1024 ||
    tools.some(tool => !/^[a-zA-Z0-9_.-]{1,128}$/.test(tool.name) || tool.inputSchema.type !== 'object')) {
    throw new Error('Invalid MCP tool catalog');
  }
  const requests = new Set<Id>();
  const calls = new Map<Id, AbortController>();
  let state: 'new' | 'initializing' | 'ready' | 'closed' = 'new';
  const error = (id: Id | null, code: number, message: string) => send({ jsonrpc: '2.0', id, error: { code, message } });
  const result = (id: Id, value: unknown) => send({ jsonrpc: '2.0', id, result: value });

  async function invoke(id: Id, name: string, input: Record<string, unknown>) {
    const controller = new AbortController();
    calls.set(id, controller);
    const { signal } = controller;
    try {
      const call: (key: string, name: string, args: unknown, signal: AbortSignal) => Promise<unknown> = extensions.call;
      const output = await call(`mcp:${JSON.stringify(id)}`, name, input, signal);
      if (signal.aborted) return;
      const text = typeof output === 'string' ? output : JSON.stringify(output);
      result(id, typeof text === 'string' && Buffer.byteLength(text) <= 512 * 1024
        ? content(text) : toolError('Tool result unavailable or too large'));
    } catch {
      // Host exceptions may contain private paths, arguments, or credentials.
      if (!signal.aborted) result(id, toolError('Tool denied or execution failed'));
    } finally {
      calls.delete(id);
    }
  }

  function receive(line: string) {
    if (state === 'closed' || extensions.signal.aborted) return;
    let request: unknown;
    try { request = JSON.parse(line); } catch { return error(null, -32700, 'Parse error'); }
    if (!record(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return error(null, -32600, 'Invalid request');
    }
    const { method, id, params = {} } = request;
    if (id === undefined) {
      if (!record(params)) return;
      if (method === 'notifications/initialized' && state === 'initializing') state = 'ready';
      if (method === 'notifications/cancelled' && validId(params.requestId)) calls.get(params.requestId)?.abort();
      return;
    }
    if (!validId(id)) return error(null, -32600, 'Invalid request ID');
    if (requests.has(id)) return error(id, -32600, 'Duplicate request ID');
    if (requests.size >= 4096) return error(id, -32000, 'Request limit exceeded');
    requests.add(id);
    if (!record(params)) return error(id, -32602, 'Invalid params');
    if (method === 'ping') return result(id, {});
    if (method === 'initialize' && state === 'new') {
      if (typeof params.protocolVersion !== 'string') return error(id, -32602, 'Invalid protocol version');
      state = 'initializing';
      return result(id, {
        protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: 'yuri', version: '1.0.0' },
      });
    }
    if (state !== 'ready') return error(id, -32002, 'Server not initialized');
    if (method === 'tools/list') {
      result(id, { tools });
      return onList();
    }
    if (method !== 'tools/call') return error(id, -32601, 'Method not found');
    const { name, arguments: input = {} } = params;
    const tool = typeof name === 'string' ? catalog.get(name) : undefined;
    if (!tool || !record(input)) return error(id, -32602, 'Invalid tool or arguments');
    try { assertPluginValue(tool.inputSchema, input); } catch { return error(id, -32602, 'Invalid tool arguments'); }
    if (calls.size >= 8) return error(id, -32000, 'Concurrent call limit exceeded');
    void invoke(id, tool.name, input);
  }

  return { receive, close() {
    state = 'closed';
    for (const controller of calls.values()) controller.abort();
    calls.clear();
  } };
}
