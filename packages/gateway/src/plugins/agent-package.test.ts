import { describe, expect, it } from 'vitest';
import example from '../../examples/agent-package.json' with { type: 'json' };
import type { AgentPlugin, AgentPluginScope } from './agent-contract.ts';
import { assertAgentPlugin, assertPluginValue, parseAgentPackage } from './agent-package.ts';

const scope: AgentPluginScope = {
  engine: 'codex', directory: '.', instanceID: 'sample', sessionID: 'session', messageID: 'message',
  signal: new AbortController().signal, approve: async () => { throw Error('Unexpected approval'); },
};

describe('agent package v1', () => {
  it('round trips the SDK example and isolates the installed data and every result', async () => {
    const raw = JSON.parse(JSON.stringify(example));
    const plugin = parseAgentPackage(raw);
    const method = plugin.methods![0];
    expect(plugin.tools![0].method).toBe(method.id);
    raw.methods[0].result.length = 0;
    raw.skills[0].content = 'changed';
    expect(plugin.skills).toEqual(example.skills);
    expect(plugin.instructions).toEqual(example.instructions);
    const result = await method.execute({}, scope);
    if (Array.isArray(result)) result.length = 0;
    expect(await method.execute({}, scope)).toEqual(example.methods[0].result);
    await expect(method.execute({ extra: true }, scope)).rejects.toThrow();
  });

  it('rejects unsupported APIs, missing versions and non-static implementations', () => {
    const { apiVersion, ...unversioned } = example;
    expect(() => parseAgentPackage(unversioned)).toThrow();
    for (const patch of [{ apiVersion: '1' }, { apiVersion: 2 }, { hooks: {} }, { setup: './module' },
      { instructions: [{ channel: 'shell', content: 'x', required: true }] }, { skills: [{ ...example.skills[0], resource: 'file' }] }]) {
      expect(() => parseAgentPackage({ ...example, ...patch })).toThrow();
    }
    for (const patch of [{ execute: 'x' }, { execute: () => 1 }, { access: 'external' }, { access: 'write' },
      { command: 'x' }, { result: [] }, { result: [1] }, { outputSchema: null }, { inputSchema: { type: 'null' } }]) {
      expect(() => parseAgentPackage({ ...example, methods: [{ ...example.methods[0], ...patch }] })).toThrow();
    }
  });

  it('checks trusted functions without executing them', () => {
    let calls = 0;
    const plugin: AgentPlugin = {
      ...parseAgentPackage(example), hooks: { 'turn.before': async () => { calls++; } },
      methods: [{ id: 'checklist.read', access: 'write', inputSchema: { type: 'object' }, execute: async () => ++calls }],
    };
    assertAgentPlugin(plugin);
    assertAgentPlugin({ ...plugin, tools: undefined, instructions: undefined, skills: undefined });
    for (const patch of [{ engines: [] }, { engines: ['pi', 'pi'] }, { engines: ['*'] }, { id: '../path' }, { id: 'a.constructor' },
      { hooks: { 'native.tool.before': async () => {} } }, { hooks: { 'turn.before': 'x' } }, { setup: () => {} },
      { skills: [...example.skills, ...example.skills] }, { tools: [...example.tools, ...example.tools] },
      { methods: [...plugin.methods!, ...plugin.methods!] }, { tools: [{ ...example.tools[0], method: 'missing' }] },
      { methods: [{ ...plugin.methods![0], outputSchema: { type: 'string', pattern: '.' } }] },
      { skills: [{ ...example.skills[0], content: 'x'.repeat(65537) }] }]) {
      expect(() => assertAgentPlugin({ ...plugin, ...patch } as AgentPlugin)).toThrow();
    }
    expect(calls).toBe(0);
  });
});

describe('plugin values', () => {
  it('enforces nested object, array, scalar and code point constraints', () => {
    const schema = { type: 'object', properties: {
      name: { type: 'string', minLength: 1, maxLength: 1 },
      tags: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 2 }, minItems: 1, maxItems: 2 },
      flag: { type: 'boolean', enum: [false] }, empty: { type: 'null' }, ratio: { type: 'number' },
    }, required: ['tags'], additionalProperties: false };
    assertPluginValue(schema, { name: '🌿', tags: [0, 2], flag: false, empty: null, ratio: 0.5 });
    for (const tags of [[], [1, 2, 1], [-1], [3], [1.5], ['1'], null]) {
      expect(() => assertPluginValue(schema, { tags })).toThrow();
    }
    for (const patch of [{ name: '' }, { name: 'xx' }, { flag: true }, { empty: false }, { extra: 1 }]) {
      expect(() => assertPluginValue(schema, { tags: [1], ...patch })).toThrow();
    }
    expect(() => assertPluginValue(schema, {})).toThrow();
    expect(() => assertPluginValue({ type: 'object', properties: { toString: { type: 'string' } }, required: ['toString'] }, {})).toThrow();
  });

  it('rejects malformed schemas even in unused branches', () => {
    for (const child of [{}, { type: 'array' }, { type: 'string', minLength: -1 }, { type: 'number', minimum: 2, maximum: 1 },
      { type: 'number', enum: [1, 1] }, { type: 'string', pattern: 'x' }, { type: 'object', required: ['missing'] },
      { type: 'object', additionalProperties: {} }, { type: 'object', $ref: 'x' }, { type: 'boolean', enum: [1] }]) {
      expect(() => assertPluginValue({ type: 'object', properties: { optional: child } }, {})).toThrow();
    }
  });

  it('rejects non-JSON data and oversized values even in open objects, without invoking code', () => {
    let calls = 0;
    const proxy = new Proxy({}, { ownKeys() { calls++; return []; } });
    const getter = { get id() { calls++; return 'sample'; } };
    const cycle: unknown[] = [];
    cycle.push(cycle);
    for (const value of [getter, proxy, cycle, NaN, Infinity, new Date(), new Array(2), 1n, undefined, Symbol(),
      JSON.parse('{"__proto__":{}}'), { constructor: 1 }, { toJSON() { calls++; } }, '界'.repeat(90000), Array(17000).fill(0)]) {
      expect(() => assertPluginValue({ type: 'object' }, { value })).toThrow();
      expect(() => parseAgentPackage({ ...example, methods: [{ ...example.methods[0], outputSchema: { type: 'object' }, result: { value } }] })).toThrow();
    }
    expect(calls).toBe(0);
  });
});
