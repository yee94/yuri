import { types } from 'node:util';
import type { AgentPlugin, PluginMethod } from './agent-contract.ts';

type Row = Record<string, unknown>;
type Check = (value: unknown) => void;
const unsafe = new Set(['__proto__', 'constructor', 'prototype']);

function ensure(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(`Invalid agent plugin ${reason}`);
}

// Inspect descriptors before reading fields. Bound work even for cycles, shared
// subtrees and sparse arrays. Never call a supplied getter or toJSON method.
function checkData(root: unknown, trusted = false) {
  let bytes = 256 * 1024;
  let nodes = 16384;
  function charge(text: string) {
    ensure(text.length <= bytes, 'size');
    bytes -= Buffer.byteLength(JSON.stringify(text));
  }
  function visit(value: unknown, depth: number, keyName?: string) {
    ensure(--nodes >= 0 && depth <= 32 && bytes >= 0, 'size or depth');
    if (typeof value === 'string') return charge(value);
    if (value === null || typeof value === 'boolean' || Number.isFinite(value)) {
      bytes -= JSON.stringify(value).length;
      return;
    }
    ensure(!types.isProxy(value), 'proxy');
    if (trusted && typeof value === 'function') return;
    // SDK contributions may explicitly assign undefined to optional fields.
    if (trusted && value === undefined && (depth === 1 || (depth === 3 && keyName === 'outputSchema'))) return;
    ensure(typeof value === 'object' && value !== null, 'JSON value');
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    ensure(array ? proto === Array.prototype : proto === Object.prototype || proto === null, 'prototype');
    const keys = Reflect.ownKeys(value);
    const count = keys.length - Number(array);
    ensure(count <= nodes && (!array || count === value.length), 'collection size');
    bytes -= 2 + Math.max(0, count - 1);
    for (const key of keys) {
      if (array && key === 'length') continue;
      ensure(typeof key === 'string' && !unsafe.has(key), 'field');
      if (array) ensure(/^(0|[1-9]\d*)$/.test(key) && Number(key) < value.length, 'array index');
      else {
        charge(key);
        bytes--;
      }
      const field = Object.getOwnPropertyDescriptor(value, key);
      ensure(field?.enumerable && Object.hasOwn(field, 'value'), 'data property');
      visit(field.value, depth + 1, key);
    }
  }
  visit(root, 0);
  ensure(bytes >= 0, 'size');
}

function record(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fields(value: unknown, allowed: string[]): asserts value is Row {
  ensure(record(value) && Object.keys(value).every(key => allowed.includes(key)), 'or unsupported API field');
}

function text(value: unknown, max: number) {
  ensure(typeof value === 'string' && value.length <= max && value.trim() && !value.includes('\0'), 'text');
}

function bounds(schema: Row, low: string, high: string, length = false) {
  const min = schema[low] ?? -Infinity;
  const max = schema[high] ?? Infinity;
  for (const limit of [schema[low], schema[high]]) {
    if (limit === undefined) continue;
    ensure(typeof limit === 'number' && Number.isFinite(limit) && (!length || (Number.isSafeInteger(limit) && limit >= 0)), 'schema limit');
  }
  ensure(typeof min === 'number' && typeof max === 'number' && min <= max, 'schema range');
  return (n: number) => n >= min && n <= max;
}

// Compile the entire declaration, including branches absent in this value.
function validator(schema: unknown): Check {
  ensure(record(schema), 'schema');
  if (schema.description !== undefined) text(schema.description, 4096);
  const common = ['type', 'description'];
  const mismatch = 'value does not match schema';
  if (schema.type === 'object') {
    fields(schema, [...common, 'properties', 'required', 'additionalProperties']);
    ensure(schema.properties === undefined || record(schema.properties), 'schema properties');
    ensure(schema.additionalProperties === undefined || typeof schema.additionalProperties === 'boolean', 'additionalProperties');
    const checks = new Map(Object.entries(schema.properties ?? {}).map(([key, child]) => [key, validator(child)]));
    const required = schema.required === undefined ? [] : schema.required;
    ensure(Array.isArray(required) && required.every(key => checks.has(key)) && new Set(required).size === required.length, 'required fields');
    return value => {
      ensure(record(value) && required.every(key => Object.hasOwn(value, key)), mismatch);
      for (const [key, child] of Object.entries(value)) {
        const check = checks.get(key);
        if (check) check(child);
        else ensure(schema.additionalProperties !== false, mismatch);
      }
    };
  }
  if (schema.type === 'array') {
    fields(schema, [...common, 'items', 'minItems', 'maxItems']);
    const check = validator(schema.items);
    const within = bounds(schema, 'minItems', 'maxItems', true);
    return value => {
      ensure(Array.isArray(value) && within(value.length), mismatch);
      value.forEach(check);
    };
  }
  let matches: (value: unknown) => boolean;
  switch (schema.type) {
    case 'string': {
      common.push('minLength', 'maxLength');
      const within = bounds(schema, 'minLength', 'maxLength', true);
      matches = value => typeof value === 'string' && within([...value].length);
      break;
    }
    case 'number':
    case 'integer': {
      common.push('minimum', 'maximum');
      const within = bounds(schema, 'minimum', 'maximum');
      matches = value => typeof value === 'number' && (schema.type === 'number' || Number.isSafeInteger(value)) && within(value);
      break;
    }
    case 'boolean': matches = value => typeof value === 'boolean'; break;
    case 'null': matches = value => value === null; break;
    default: throw new Error('Unsupported agent plugin schema type');
  }
  fields(schema, [...common, 'enum']);
  const choices = schema.enum;
  if (choices === undefined) return value => ensure(matches(value), mismatch);
  ensure(Array.isArray(choices) && choices.length && choices.every(matches), 'schema enum');
  const values = new Set(choices);
  ensure(values.size === choices.length, 'duplicate enum value');
  return value => ensure(values.has(value), mismatch);
}

export function assertPluginValue(schema: Row, value: unknown): void {
  checkData(schema);
  checkData(value);
  validator(schema)(value);
}

function uniqueID(ids: Set<string>, id: unknown, tool = false) {
  ensure(typeof id === 'string' && id.length <= 64 && /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(id)
    && !id.split('.').some(part => unsafe.has(part)) && (!tool || !id.includes('.')), 'identifier');
  ensure(!ids.has(id), 'duplicate identifier');
  ids.add(id);
}

function list(value: unknown): readonly unknown[] {
  if (value === undefined) return [];
  ensure(Array.isArray(value) && value.length <= 128, 'list');
  return value;
}

const methodKeys = ['id', 'access', 'inputSchema', 'outputSchema'];

function validatePlugin(plugin: unknown): asserts plugin is AgentPlugin {
  checkData(plugin, true);
  fields(plugin, ['id', 'name', 'version', 'engines', 'skills', 'methods', 'tools', 'instructions', 'hooks']);
  uniqueID(new Set(), plugin.id);
  text(plugin.name, 128);
  ensure(typeof plugin.version === 'string' && /^[\w][\w.+-]{0,63}$/.test(plugin.version), 'version');
  const engines = new Set<string>();
  for (const engine of list(plugin.engines)) uniqueID(engines, engine);
  ensure(engines.size, 'engines');
  const skills = new Set<string>();
  for (const skill of list(plugin.skills)) {
    fields(skill, ['id', 'summary', 'content']);
    uniqueID(skills, skill.id);
    text(skill.summary, 2048);
    text(skill.content, 65536);
  }
  const methods = new Set<string>();
  for (const method of list(plugin.methods)) {
    fields(method, [...methodKeys, 'execute']);
    uniqueID(methods, method.id);
    ensure(typeof method.access === 'string' && ['read', 'write', 'external'].includes(method.access) && typeof method.execute === 'function', 'method');
    ensure(record(method.inputSchema) && method.inputSchema.type === 'object', 'method input schema');
    validator(method.inputSchema);
    if (method.outputSchema !== undefined) validator(method.outputSchema);
  }
  const names = new Set<string>();
  for (const tool of list(plugin.tools)) {
    fields(tool, ['name', 'description', 'method']);
    uniqueID(names, tool.name, true);
    text(tool.description, 4096);
    ensure(typeof tool.method === 'string' && methods.has(tool.method), 'tool method reference');
  }
  for (const instruction of list(plugin.instructions)) {
    fields(instruction, ['channel', 'content', 'required']);
    ensure(typeof instruction.channel === 'string' && ['system', 'developer', 'context'].includes(instruction.channel) && typeof instruction.required === 'boolean', 'instruction');
    if (typeof instruction.content !== 'function') text(instruction.content, 16384);
  }
  if (plugin.hooks !== undefined) {
    fields(plugin.hooks, ['turn.before', 'tool.before', 'tool.after', 'turn.completed', 'turn.failed', 'turn.cancelled']);
    for (const hook of Object.values(plugin.hooks)) ensure(typeof hook === 'function', 'hook');
  }
}

export function assertAgentPlugin(plugin: AgentPlugin): void {
  validatePlugin(plugin);
}

function staticMethod(raw: unknown): PluginMethod {
  fields(raw, [...methodKeys, 'result']);
  const { id, access, inputSchema, outputSchema, result } = raw;
  ensure(typeof id === 'string' && access === 'read' && record(inputSchema) && record(outputSchema), 'static method');
  validator(outputSchema)(result);
  const check = validator(inputSchema);
  return { id, access, inputSchema, outputSchema, execute: async input => {
    checkData(input);
    check(input);
    return structuredClone(result);
  } };
}

export function parseAgentPackage(raw: unknown): AgentPlugin {
  checkData(raw);
  ensure(record(raw) && Object.hasOwn(raw, 'apiVersion') && raw.apiVersion === 1 && !Object.hasOwn(raw, 'hooks'), 'apiVersion or hooks');
  const { apiVersion, methods, ...metadata } = structuredClone(raw);
  const plugin = { ...metadata, methods: list(methods).map(staticMethod) };
  validatePlugin(plugin);
  return plugin;
}
