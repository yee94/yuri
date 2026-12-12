// Minimal sequential agent loop for contact turns: stream one assistant message,
// run its tool calls in order, refresh tools and system prompt, repeat.
import { errorMessage } from '../../core/values.ts';
import type { ContactToolDefinition, ContactToolResult } from './harness-types.ts';

export interface AgentContentPart {
  readonly type: string;
  readonly text?: string;
  readonly id?: string;
  readonly name?: string;
  readonly arguments?: Record<string, unknown>;
}

export interface AgentMessage {
  role: 'user' | 'assistant' | 'toolResult';
  content: string | AgentContentPart[];
  parts?: ReadonlyArray<Record<string, unknown>>;
  stopReason?: string;
  errorMessage?: string;
  contactPublicText?: boolean;
  toolCallId?: string;
  toolName?: string;
  details?: any;
  isError?: boolean;
  timestamp?: number;
  [key: string]: unknown;
}

export interface AgentModel {
  id: string;
  name: string;
  api: string;
  provider: string;
  [key: string]: unknown;
}

export interface AgentContext {
  systemPrompt: string;
  messages: AgentMessage[];
  tools?: ContactToolDefinition[];
}

export interface AgentEventStream {
  result(): Promise<AgentMessage>;
}

export type AgentStreamFn = (model: AgentModel, context: AgentContext) => AgentEventStream | Promise<AgentEventStream>;

export interface AgentState {
  systemPrompt: string;
  model: AgentModel;
  thinkingLevel: string;
  tools: ContactToolDefinition[];
  messages: AgentMessage[];
  errorMessage?: string;
}

export interface AgentOptions {
  /** Tool calls always run one at a time, in the order supplied. */
  toolExecution?: 'sequential';
  afterToolCall?: (input: {
    toolCall: AgentContentPart;
    args: Record<string, unknown>;
    result: ContactToolResult;
    isError: boolean;
  }) => Promise<Partial<ContactToolResult> | undefined>;
  initialState: {
    systemPrompt?: string;
    model: AgentModel;
    thinkingLevel?: string;
    tools?: ContactToolDefinition[];
    messages?: AgentMessage[];
  };
  prepareNextTurnWithContext?: (input: { context: AgentContext }) =>
    { context?: AgentContext } | undefined | Promise<{ context?: AgentContext } | undefined>;
  streamFn: AgentStreamFn;
}

type Schema = Record<string, any>;

const typesOf = (schema: Schema): string[] =>
  Array.isArray(schema.type) ? schema.type : typeof schema.type === 'string' ? [schema.type] : [];

const isType = (value: unknown, type: string) => {
  switch (type) {
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'null': return value === null;
    case 'array': return Array.isArray(value);
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
    default: return typeof value === type;
  }
};

const coercePrimitive = (value: unknown, type: string): unknown => {
  if (type === 'number' || type === 'integer') {
    if (value === null || typeof value === 'boolean') return Number(value);
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number(value);
      if (type === 'integer' ? Number.isInteger(parsed) : Number.isFinite(parsed)) return parsed;
    }
  }
  if (type === 'boolean') {
    if (value === null || value === 'false' || value === 0) return false;
    if (value === 'true' || value === 1) return true;
  }
  if (type === 'string') {
    if (value === null) return '';
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  }
  if (type === 'null' && (value === '' || value === 0 || value === false)) return null;
  return value;
};

/** Models often send "5" for 5 or null for an omitted optional; repair those before validating. */
const coerce = (value: unknown, schema: Schema): unknown => {
  let next = value;
  const union: Schema[] | undefined = schema.anyOf ?? schema.oneOf;
  if (union && !union.some((member) => violations(next, member, '').length === 0)) {
    next = union.map((member) => coerce(structuredClone(value), member))
      .find((candidate, index) => violations(candidate, union[index]!, '').length === 0) ?? next;
  }
  const types = typesOf(schema);
  if (types.length > 0 && !types.some((type) => isType(next, type))) {
    for (const type of types) {
      const candidate = coercePrimitive(next, type);
      if (candidate !== next) {
        next = candidate;
        break;
      }
    }
  }
  if (isType(next, 'object') && schema.properties) {
    const record = next as Record<string, unknown>;
    for (const [key, property] of Object.entries<Schema>(schema.properties)) {
      if (!(key in record)) continue;
      if (record[key] === null && !schema.required?.includes(key) && violations(null, property, '').length > 0) delete record[key];
      else record[key] = coerce(record[key], property);
    }
  }
  if (Array.isArray(next) && schema.items) return next.map((item) => coerce(item, schema.items));
  return next;
};

const violations = (value: unknown, schema: Schema, at: string): string[] => {
  const here = at || 'root';
  const errors: string[] = [];
  const types = typesOf(schema);
  if (types.length > 0 && !types.some((type) => isType(value, type))) return [`${here}: must be ${types.join(' or ')}`];
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) errors.push(`${here}: must be equal to one of the allowed values`);
  if ('const' in schema && value !== schema.const) errors.push(`${here}: must be equal to constant`);
  for (const member of schema.allOf ?? []) errors.push(...violations(value, member, at));
  const union: Schema[] | undefined = schema.anyOf ?? schema.oneOf;
  if (union && !union.some((member) => violations(value, member, at).length === 0)) errors.push(`${here}: must match a schema in anyOf`);
  if (typeof value === 'string') {
    const length = [...value].length;
    if (length < schema.minLength) errors.push(`${here}: must not have fewer than ${schema.minLength} characters`);
    if (length > schema.maxLength) errors.push(`${here}: must not have more than ${schema.maxLength} characters`);
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(value)) errors.push(`${here}: must match pattern "${schema.pattern}"`);
  }
  if (typeof value === 'number') {
    if (value < schema.minimum) errors.push(`${here}: must be >= ${schema.minimum}`);
    if (value > schema.maximum) errors.push(`${here}: must be <= ${schema.maximum}`);
    if (value <= schema.exclusiveMinimum) errors.push(`${here}: must be > ${schema.exclusiveMinimum}`);
    if (value >= schema.exclusiveMaximum) errors.push(`${here}: must be < ${schema.exclusiveMaximum}`);
  }
  if (Array.isArray(value)) {
    if (value.length < schema.minItems) errors.push(`${here}: must not have fewer than ${schema.minItems} items`);
    if (value.length > schema.maxItems) errors.push(`${here}: must not have more than ${schema.maxItems} items`);
    if (schema.items) value.forEach((item, index) => errors.push(...violations(item, schema.items, at ? `${at}.${index}` : String(index))));
  } else if (isType(value, 'object')) {
    const record = value as Record<string, unknown>;
    const join = (key: string) => (at ? `${at}.${key}` : key);
    const count = Object.keys(record).length;
    if (count < schema.minProperties) errors.push(`${here}: must not have fewer than ${schema.minProperties} properties`);
    if (count > schema.maxProperties) errors.push(`${here}: must not have more than ${schema.maxProperties} properties`);
    for (const key of schema.required ?? []) {
      if (!(key in record)) errors.push(`${join(key)}: must have required property ${key}`);
    }
    for (const [key, item] of Object.entries(record)) {
      const property = schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
      if (property) errors.push(...violations(item, property, join(key)));
      else if (schema.additionalProperties === false) errors.push(`${here}: must not have additional properties`);
      else if (typeof schema.additionalProperties === 'object') errors.push(...violations(item, schema.additionalProperties, join(key)));
    }
  }
  return errors;
};

export function validateToolArguments(
  tool: Pick<ContactToolDefinition, 'name' | 'parameters'>,
  args: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const schema = (tool.parameters ?? {}) as Schema;
  const next = coerce(structuredClone(args ?? {}), schema) as Record<string, unknown>;
  const errors = violations(next, schema, '');
  if (errors.length === 0) return next;
  throw new Error(`Validation failed for tool "${tool.name}":\n${errors.map((error) => `  - ${error}`).join('\n')}\n\nReceived arguments:\n${JSON.stringify(args, null, 2)}`);
}

const errorResult = (message: string): ContactToolResult => ({ content: [{ type: 'text', text: message }], details: {} });

const messageOf = (error: unknown) => (errorMessage(error));

export class Agent {
  readonly state: AgentState;
  private readonly options: AgentOptions;
  private controller: AbortController | null = null;

  constructor(options: AgentOptions) {
    this.options = options;
    const initial = options.initialState;
    let tools = initial.tools?.slice() ?? [];
    let messages = initial.messages?.slice() ?? [];
    this.state = {
      systemPrompt: initial.systemPrompt ?? '',
      model: initial.model,
      thinkingLevel: initial.thinkingLevel ?? 'off',
      get tools() { return tools; },
      set tools(next) { tools = next.slice(); },
      get messages() { return messages; },
      set messages(next) { messages = next.slice(); },
      errorMessage: undefined,
    };
  }

  abort(): void {
    this.controller?.abort();
  }

  /** Runs until a response has no tool calls, every result terminates, or the model fails. */
  async prompt(text: string): Promise<void> {
    if (this.controller) throw new Error('Agent is already processing a prompt.');
    const controller = new AbortController();
    this.controller = controller;
    this.state.errorMessage = undefined;
    try {
      await this.run({ role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() }, controller.signal);
    } catch (error) {
      const { model } = this.state;
      this.state.errorMessage = messageOf(error);
      this.state.messages.push({
        role: 'assistant',
        content: [{ type: 'text', text: '' }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: controller.signal.aborted ? 'aborted' : 'error',
        errorMessage: this.state.errorMessage,
        timestamp: Date.now(),
      });
    } finally {
      this.controller = null;
    }
  }

  private async run(prompt: AgentMessage, signal: AbortSignal): Promise<void> {
    let context: AgentContext = {
      systemPrompt: this.state.systemPrompt,
      messages: [...this.state.messages, prompt],
      tools: this.state.tools.slice(),
    };
    this.state.messages.push(prompt);
    const append = (message: AgentMessage) => {
      context.messages.push(message);
      this.state.messages.push(message);
    };
    for (;;) {
      const stream = await this.options.streamFn(this.state.model, context);
      const message = await stream.result();
      append(message);
      if (message.errorMessage) this.state.errorMessage = message.errorMessage;
      if (message.stopReason === 'error' || message.stopReason === 'aborted') return;
      const calls = Array.isArray(message.content) ? message.content.filter((part) => part.type === 'toolCall') : [];
      if (calls.length === 0) return;
      let terminate = true;
      for (const call of calls) {
        // A truncated response may carry incomplete arguments; never execute those.
        const result = message.stopReason === 'length'
          ? { ...errorResult(`Tool call "${call.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`), isError: true }
          : await this.executeToolCall(context, call, signal);
        terminate &&= result.terminate === true;
        append({
          role: 'toolResult',
          toolCallId: call.id,
          toolName: call.name,
          content: [...(result.content ?? [])],
          details: result.details,
          isError: result.isError,
          timestamp: Date.now(),
        });
        if (signal.aborted) break;
      }
      if (terminate && message.stopReason !== 'length') return;
      const next = await this.options.prepareNextTurnWithContext?.({ context });
      context = next?.context ?? context;
    }
  }

  private async executeToolCall(context: AgentContext, call: AgentContentPart, signal: AbortSignal): Promise<ContactToolResult & { isError: boolean }> {
    const tool = context.tools?.find((candidate) => candidate.name === call.name);
    if (!tool) return { ...errorResult(`Tool ${call.name} not found`), isError: true };
    let args: Record<string, unknown>;
    try {
      args = validateToolArguments(tool, call.arguments);
    } catch (error) {
      return { ...errorResult(messageOf(error)), isError: true };
    }
    if (signal.aborted) return { ...errorResult('Operation aborted'), isError: true };
    let result: ContactToolResult;
    let isError = false;
    try {
      result = await tool.execute(call.id ?? '', args, signal);
    } catch (error) {
      result = errorResult(messageOf(error));
      isError = true;
    }
    try {
      const after = await this.options.afterToolCall?.({ toolCall: call, args, result, isError });
      if (after) {
        result = {
          ...result,
          content: after.content ?? result.content,
          details: after.details ?? result.details,
          terminate: after.terminate ?? result.terminate,
        };
        isError = after.isError ?? isError;
      }
    } catch (error) {
      result = errorResult(messageOf(error));
      isError = true;
    }
    return { ...result, isError };
  }
}
