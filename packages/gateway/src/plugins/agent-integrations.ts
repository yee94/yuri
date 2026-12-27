import { isRecord } from '../core/values.ts';
import type { AgentPlugin, AgentPluginScope, PluginMethod } from './agent-contract.ts';
import { assertPluginValue } from './agent-package.ts';

type Context = Pick<AgentPluginScope, 'directory' | 'signal'>;
type EficyTool = (input: Record<string, unknown>, context: Context) => Promise<{ content: string }>;
type BoardRequest = { method: 'GET'; path: '/api/board' | '/api/export/markdown' }
  | { method: 'PATCH'; path: string; payload: Record<string, string> };

/** Host-only bindings. Pin the provider and data target per instance and bump version on change.
 * Bind only trusted locations with an existing board (the provider can initialize storage on GET).
 * The registry owns project grants, per-call approval and replay protection. */
export interface AgentIntegrations {
  engines: readonly string[];
  eficy?: { version: string; template: EficyTool; validate: EficyTool };
  taptable?: {
    version: string;
    allowWrites?: boolean;
    rpc: {
      call(request: { rpcID: 'taptable'; method: 'request'; location: { directory: string }; input: BoardRequest },
        options: { signal: AbortSignal }): Promise<{ output?: unknown }>;
    };
  };
}

const text = { type: 'string' };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false });
const array = (items: Record<string, unknown>) => ({ type: 'array', items });
const status = { type: 'string', enum: ['todo', 'doing', 'verifying', 'done'] };
const entry = { id: text, title: text, note: text, order: { type: 'number' } };
const requirement = object({ ...entry, stage: text, docs: array(object({ label: text, url: text })) });
const task = object({ ...entry, reqId: text, status, updatedAt: text });
const board = object({ title: text, updatedAt: text, requirements: array(requirement), tasks: array(task) });
const valid = object({ valid: { type: 'boolean', enum: [true] }, bytes: { type: 'integer', minimum: 0 }, imports: array(text) });
const invalid = object({ valid: { type: 'boolean', enum: [false] }, code: text, error: text });

function decode(value: unknown): unknown {
  if (typeof value !== 'string' || value.length > 262144) throw new Error('PLUGIN_RESPONSE_INVALID');
  try { return JSON.parse(value); } catch { throw new Error('PLUGIN_RESPONSE_INVALID'); }
}

function eficyPlugin(engines: readonly string[], binding: NonNullable<AgentIntegrations['eficy']>): AgentPlugin {
  const { version, template, validate } = binding;
  return {
    id: 'yuri-eficy', name: 'Eficy', version, engines,
    tools: [
      { name: 'eficy_template', method: 'template', description: '获取 .eficy 报告模板和示例数据。' },
      { name: 'eficy_validate', method: 'validate', description: '静态校验完整 .eficy TSX 源码，路径仅用于标识文件。' },
    ],
    methods: [{
      id: 'template', access: 'read', inputSchema: object({ preset: { type: 'string', enum: ['analytics', 'operations'] } }),
      outputSchema: object({ path: text, source: { type: 'string', minLength: 1 }, validator: { type: 'string', enum: ['eficy_validate'] }, demoData: { type: 'boolean', enum: [true] } }),
      async execute(input, { directory, signal }) {
        const result = decode((await template(input, { directory, signal })).content);
        if (!isRecord(result) || result.path !== `${input.preset}.eficy`) throw new Error('PLUGIN_RESPONSE_INVALID');
        return result;
      },
    }, {
      id: 'validate', access: 'read', inputSchema: object({ path: text, source: text }),
      async execute(input, { directory, signal }) {
        const result = decode((await validate(input, { directory, signal })).content);
        assertPluginValue(isRecord(result) && result.valid === true ? valid : invalid, result);
        return result;
      },
    }],
  };
}

function boardPlugins(engines: readonly string[], binding: NonNullable<AgentIntegrations['taptable']>): AgentPlugin[] {
  const { version, rpc } = binding;
  async function request(input: BoardRequest, { directory, signal }: Context) {
    signal.throwIfAborted();
    const { output } = await rpc.call({ rpcID: 'taptable', method: 'request', location: { directory }, input }, { signal });
    if (!isRecord(output) || output.status !== 200 || typeof output.text !== 'string') throw new Error('TAPTABLE_REQUEST_FAILED');
    return input.path === '/api/export/markdown' ? output.text : decode(output.text);
  }
  const plugins: AgentPlugin[] = [{
    id: 'yuri-taptable', name: 'TapTable', version, engines,
    tools: [
      { name: 'taptable_list', method: 'board.list', description: '读取 TapTable 看板上的需求和任务。' },
      { name: 'taptable_markdown', method: 'board.markdown', description: '读取 TapTable 看板的 Markdown 简报。' },
    ],
    methods: [
      { id: 'board.list', access: 'read', inputSchema: object({}), outputSchema: board,
        execute: (_, scope) => request({ method: 'GET', path: '/api/board' }, scope) },
      { id: 'board.markdown', access: 'read', inputSchema: object({}), outputSchema: text,
        execute: (_, scope) => request({ method: 'GET', path: '/api/export/markdown' }, scope) },
    ],
  }];
  if (binding.allowWrites !== true) return plugins;

  function update(kind: 'task' | 'requirement', field: 'status' | 'stage' | 'note'): PluginMethod {
    return {
      id: `${kind}.${field}`, access: 'write',
      inputSchema: object({ id: { type: 'string', minLength: 1, maxLength: 128 }, [field]: field === 'status' ? status : text }),
      outputSchema: kind === 'task' ? task : requirement,
      async execute(input, scope) {
        const id = input.id;
        const value = input[field];
        if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id) || typeof value !== 'string') throw new Error('TAPTABLE_INPUT_INVALID');
        const result = await request({ method: 'PATCH', path: `/api/${kind}s/${id}`, payload: { [field]: value } }, scope);
        const changed = isRecord(result) ? result[kind] : undefined;
        if (!isRecord(changed) || changed.id !== id || changed[field] !== value) throw new Error('TAPTABLE_UPDATE_UNCONFIRMED');
        return changed;
      },
    };
  }
  plugins.push({
    id: 'yuri-taptable-write', name: 'TapTable 更新', version, engines,
    methods: [update('task', 'status'), update('task', 'note'), update('requirement', 'stage'), update('requirement', 'note')],
    tools: [
      { name: 'taptable_task_status', method: 'task.status', description: '经确认后更新指定任务的状态。' },
      { name: 'taptable_task_note', method: 'task.note', description: '经确认后替换指定任务的备注。' },
      { name: 'taptable_requirement_stage', method: 'requirement.stage', description: '经确认后更新指定需求的阶段。' },
      { name: 'taptable_requirement_note', method: 'requirement.note', description: '经确认后替换指定需求的备注。' },
    ],
  });
  return plugins;
}

export function createAgentIntegrations({ engines, eficy, taptable }: AgentIntegrations = { engines: [] }): AgentPlugin[] {
  if (!engines.length) return [];
  return [
    ...(eficy ? [eficyPlugin(engines, eficy)] : []),
    ...(taptable ? boardPlugins(engines, taptable) : []),
  ];
}
