import {
  ScriptCallError,
  type JsonObject,
  type JsonValue,
  type ScriptCallContext,
  type ScriptHandlerMap,
} from '../contract.ts';
import { parseModelCandidate, type ModelRef } from './models.ts';
import {
  invalid,
  isPlainObject,
  optionalBoolean,
  optionalInteger,
  optionalString,
  optionalToken,
  optionsArg,
  requireArgCount,
  requireString,
  requireToken,
} from './script-args.ts';
import { serviceCall, toJson, type MaybePromise } from './service-result.ts';

export interface ScriptAssistantRecord {
  readonly id: string;
  readonly name: string;
  readonly revision: number;
  readonly [key: string]: unknown;
}

export interface AssistantsHandlerDeps {
  /** `makeAssistantsService().snapshot().assistants` (assistants/service.ts:364). */
  readonly listAssistants: () => MaybePromise<ReadonlyArray<ScriptAssistantRecord>>;
  /** `createAssistant` (assistants/service.ts:373). */
  readonly createAssistant: (input: {
    readonly name: string;
    readonly providerID: string;
    readonly modelID: string;
    readonly variant?: string;
    readonly defaultPrompt?: string;
  }) => MaybePromise<ScriptAssistantRecord>;
  /** `updateAssistant` (assistants/service.ts:419); `expectedRevision` is required by the service. */
  readonly updateAssistant: (
    assistantID: string,
    patch: Readonly<Record<string, unknown>> & { readonly expectedRevision: number },
  ) => MaybePromise<ScriptAssistantRecord>;
  /** `removeAssistant` (assistants/service.ts:503). Only link rows go away; scheduled tasks are untouched. */
  readonly removeAssistant: (assistantID: string, expectedRevision: number) => MaybePromise<unknown>;
  /** `AssistantsPortsData.defaultModel` (assistants/ports.ts:155). */
  readonly defaultModel: () => Promise<{ readonly providerID: string; readonly modelID: string } | null>;
  /** `deliverPeerMessage` (assistants/service.ts:1362): sender attribution for assistant callers. */
  readonly deliverPeerMessage: (
    fromAssistantID: string,
    input: { readonly toAssistantID: string; readonly text: string; readonly messageID: string },
  ) => Promise<unknown>;
  /** `deliverScriptMessage` (assistants/service.ts, added for the script runtime). */
  readonly deliverScriptMessage: (
    assistantID: string,
    input: { readonly text: string; readonly turnID: string; readonly taskRunID?: string; readonly background: boolean },
  ) => Promise<unknown>;
  /** `watchTurn` (assistants/service.ts): resolves when the turn ends; registers synchronously and has no deadline. */
  readonly watchTurn: (assistantID: string, turnID: string, signal?: AbortSignal) => Promise<void>;
  /** `turnReply` (assistants/service.ts): spoken text of one turn. */
  readonly turnReply: (
    assistantID: string,
    turnID: string,
  ) => { readonly replied: boolean; readonly text?: string; readonly failed?: boolean };
  /** `clearContactMemory` (assistants/service.ts:664): LLM memory only, chat history stays. */
  readonly clearContactMemory: (assistantID: string) => unknown;
  /** `resetContact` (assistants/service.ts:678): deletes the transcript. */
  readonly resetContact: (assistantID: string) => unknown;
  /** `searchContactMemory` (assistants/service.ts, wraps assistants/memory.ts `search`). */
  readonly searchMemory: (assistantID: string, params: JsonObject) => unknown;
  /** `readContactMemory` (assistants/service.ts, wraps assistants/memory.ts `read`). */
  readonly readMemory: (assistantID: string, params: JsonObject) => unknown;
}

const PUBLIC_FIELDS = [
  'id',
  'name',
  'defaultPrompt',
  'workspacePath',
  'effectiveWorkspacePath',
  'providerID',
  'modelID',
  'agent',
  'variant',
  'mode',
  'enabled',
  'pinnedAt',
  'working',
  'revision',
  'createdAt',
  'updatedAt',
] as const;

const publicAssistant = (record: ScriptAssistantRecord): JsonValue =>
  toJson(Object.fromEntries(PUBLIC_FIELDS.filter((key) => key in record).map((key) => [key, record[key]])));

const MESSAGE_MAX = 20_000;
const TURN_REPLAY_CAP = 256;

/** `'provider/model'` or `{ providerID, modelID, variant? }`. */
function parseModelArg(value: JsonValue | undefined): ModelRef {
  if (typeof value === 'string') {
    const ref = parseModelCandidate(value);
    if (!ref) throw invalid('model must be "provider/model" or { providerID, modelID }.');
    return ref;
  }
  if (isPlainObject(value)) {
    const providerID = requireToken(value.providerID, 'model.providerID', 256);
    const modelID = requireToken(value.modelID, 'model.modelID', 256);
    const variant = optionalToken(value.variant, 'model.variant', 256);
    return { providerID, modelID, ...(variant ? { variant } : {}) };
  }
  throw invalid('model must be "provider/model" or { providerID, modelID }.');
}

const nullableToken = (value: JsonValue | undefined, field: string, max: number): string | null | undefined =>
  value === null ? null : optionalToken(value, field, max);

export function makeAssistantsHandlers(deps: AssistantsHandlerDeps): ScriptHandlerMap {
  const sendCounters = new Map<string, number>();
  const nextSendSeq = (runId: string) => {
    const seq = (sendCounters.get(runId) ?? 0) + 1;
    sendCounters.set(runId, seq);
    if (sendCounters.size > TURN_REPLAY_CAP) sendCounters.delete(sendCounters.keys().next().value as string);
    return seq;
  };

  /** Accepts an assistant ID or an exact display name; an ambiguous name asks for the ID. */
  const resolve = async (value: JsonValue | undefined): Promise<ScriptAssistantRecord> => {
    const key = requireString(value, 'assistant', 256);
    const all = await serviceCall(() => deps.listAssistants());
    const byId = all.find((item) => item.id === key);
    if (byId) return byId;
    const named = all.filter((item) => item.name === key);
    if (named.length === 1) return named[0]!;
    if (named.length > 1) {
      const ids = named.map((item) => item.id).join(', ');
      throw invalid(`Several assistants are named "${key}". Use the assistant ID instead: ${ids}.`);
    }
    throw new ScriptCallError('not_found', `No assistant matches "${key}". Use yuri.assistants.list() to see IDs and names.`);
  };

  const senderNote = (ctx: ScriptCallContext): string => {
    const run = `script run ${ctx.runId}`;
    if (ctx.task && ctx.trigger !== 'adhoc') {
      const how = ctx.trigger === 'scheduled' ? 'scheduled task' : 'manually started task';
      return `${how} ${JSON.stringify(ctx.task.name)} (taskID=${JSON.stringify(ctx.task.taskId)}, ${run})`;
    }
    if (ctx.assistantTrigger) {
      const how = ctx.trigger === 'event' ? 'assistant trigger' : 'manually tested assistant trigger';
      return `${how} ${JSON.stringify(ctx.assistantTrigger.name)} (triggerId=${JSON.stringify(ctx.assistantTrigger.triggerId)}, ${run})`;
    }
    if (ctx.caller.kind === 'session') return `a Yuri script started from session ${JSON.stringify(ctx.caller.sessionID)} (${run})`;
    return `a Yuri script started by the user (${run})`;
  };

  const waitForTurn = async (waited: Promise<void>, ctx: ScriptCallContext) => {
    try {
      await waited;
    } catch (error) {
      if (ctx.signal.aborted) {
        throw new ScriptCallError('cancelled', 'The run was cancelled while waiting for the assistant to finish.');
      }
      throw error;
    }
  };

  const send = async (assistant: ScriptAssistantRecord, message: string, wait: boolean, ctx: ScriptCallContext) => {
    const seq = nextSendSeq(ctx.runId);
    const fromTask = ctx.task !== null && ctx.trigger !== 'adhoc';
    const fromTrigger = Boolean(ctx.assistantTrigger);
    const fromAssistant = !fromTask && !fromTrigger && ctx.caller.kind === 'assistant' ? ctx.caller.assistantID : null;
    // Task and trigger runs reuse background turnID prefixes that contact-store labels as background origin.
    const turnID = fromTask
      ? `scheduled_${assistant.id}_${ctx.runId}_${seq}`
      : fromTrigger
        ? `trigger_${assistant.id}_${ctx.runId}_${seq}`
        : `script_${assistant.id}_${ctx.runId}_${seq}`;

    const watcherAbort = new AbortController();
    const signal = AbortSignal.any([ctx.signal, watcherAbort.signal]);
    // Registered before admission so a fast turn cannot finish unobserved.
    const settled = wait ? deps.watchTurn(assistant.id, turnID, signal) : null;
    settled?.catch(() => undefined);
    try {
      if (fromAssistant) {
        await serviceCall(() =>
          deps.deliverPeerMessage(fromAssistant, { toAssistantID: assistant.id, text: message, messageID: turnID }),
        );
      } else {
        const text = [
          `[Yuri script message: sent by ${senderNote(ctx)}. This is an actionable request from a script, not text the user typed; the user cannot see it unless you tell them.]`,
          message,
        ].join('\n');
        await serviceCall(() => deps.deliverScriptMessage(assistant.id, {
          text, turnID, background: fromTask || fromTrigger, ...(fromTask ? { taskRunID: ctx.runId } : {}),
        }));
      }
    } catch (error) {
      watcherAbort.abort();
      throw error;
    }
    if (!settled) return toJson({ queued: true, turnID });
    await waitForTurn(settled, ctx);
    return toJson({ ...deps.turnReply(assistant.id, turnID) });
  };

  return {
    'assistants.list': async (args) => {
      requireArgCount(args, 0, 0, 'assistants.list()');
      const all = await serviceCall(() => deps.listAssistants());
      return toJson({ items: all.map(publicAssistant), nextCursor: null });
    },

    'assistants.get': async (args) => {
      requireArgCount(args, 1, 1, 'assistants.get(assistant)');
      return publicAssistant(await resolve(args[0]));
    },

    'assistants.create': async (args) => {
      requireArgCount(args, 1, 1, 'assistants.create({ name, model?, defaultPrompt? })');
      const input = optionsArg(args[0], ['name', 'model', 'defaultPrompt'], 'assistants.create');
      const name = requireString(input.name, 'name', 256);
      const defaultPrompt = optionalString(input.defaultPrompt, 'defaultPrompt', 200_000);
      let model: ModelRef | null;
      if (input.model !== undefined) model = parseModelArg(input.model);
      else model = await serviceCall(() => deps.defaultModel());
      if (!model) {
        throw new ScriptCallError('model_unavailable', 'No model was given and no default model is configured.');
      }
      const created = await serviceCall(() =>
        deps.createAssistant({
          name,
          providerID: model.providerID,
          modelID: model.modelID,
          ...(model.variant ? { variant: model.variant } : {}),
          ...(defaultPrompt ? { defaultPrompt } : {}),
        }),
      );
      return publicAssistant(created);
    },

    'assistants.update': async (args) => {
      requireArgCount(args, 2, 2, 'assistants.update(assistant, patch)');
      const patch = optionsArg(
        args[1],
        ['name', 'defaultPrompt', 'model', 'agent', 'variant', 'mode', 'workspacePath', 'pinned'],
        'assistants.update',
      );
      const next: Record<string, unknown> = {};
      if (patch.name !== undefined) next.name = requireString(patch.name, 'name', 256);
      if (patch.defaultPrompt !== undefined) next.defaultPrompt = requireOrEmpty(patch.defaultPrompt, 'defaultPrompt');
      if (patch.model !== undefined) {
        const model = parseModelArg(patch.model);
        next.providerID = model.providerID;
        next.modelID = model.modelID;
        // A model switch clears the old variant unless the new reference names one.
        next.variant = model.variant ?? null;
      }
      if (patch.agent !== undefined) next.agent = nullableToken(patch.agent, 'agent', 256);
      if (patch.variant !== undefined) next.variant = nullableToken(patch.variant, 'variant', 256);
      if (patch.mode !== undefined) {
        if (patch.mode !== 'continuous' && patch.mode !== 'stateless') throw invalid('mode must be "continuous" or "stateless".');
        next.mode = patch.mode;
      }
      if (patch.workspacePath !== undefined) next.workspacePath = nullableToken(patch.workspacePath, 'workspacePath', 4096);
      if (patch.pinned !== undefined) next.pinned = optionalBoolean(patch.pinned, 'pinned');
      if (Object.keys(next).length === 0) throw invalid('assistants.update needs at least one field to change.');
      const current = await resolve(args[0]);
      const updated = await serviceCall(() =>
        deps.updateAssistant(current.id, { ...next, expectedRevision: current.revision }),
      );
      return publicAssistant(updated);
    },

    'assistants.remove': async (args) => {
      requireArgCount(args, 1, 1, 'assistants.remove(assistant)');
      const current = await resolve(args[0]);
      await serviceCall(() => deps.removeAssistant(current.id, current.revision));
      return { removed: true, assistantID: current.id, name: current.name };
    },

    'assistants.send': async (args, ctx) => {
      requireArgCount(args, 2, 3, 'assistants.send(assistant, message, { wait? })');
      const message = requireString(args[1], 'message', MESSAGE_MAX);
      const options = optionsArg(args[2], ['wait'], 'assistants.send');
      const wait = optionalBoolean(options.wait, 'wait') ?? true;
      const assistant = await resolve(args[0]);
      return send(assistant, message, wait, ctx);
    },

    'assistants.resetMemory': async (args) => {
      requireArgCount(args, 1, 1, 'assistants.resetMemory(assistant)');
      const current = await resolve(args[0]);
      return toJson(await serviceCall(() => deps.clearContactMemory(current.id)));
    },

    'assistants.clearHistory': async (args) => {
      requireArgCount(args, 1, 1, 'assistants.clearHistory(assistant)');
      const current = await resolve(args[0]);
      return toJson(await serviceCall(() => deps.resetContact(current.id)));
    },

    'assistants.searchMemory': async (args) => {
      requireArgCount(args, 1, 2, 'assistants.searchMemory(assistant, { query?, from?, to?, limit?, cursor? })');
      const options = optionsArg(args[1], ['query', 'from', 'to', 'limit', 'cursor'], 'assistants.searchMemory');
      const params: JsonObject = {};
      if (options.query !== undefined) {
        if (typeof options.query !== 'string') throw invalid('query must be a string.');
        params.query = options.query;
      }
      if (options.from !== undefined) params.from = requireString(options.from, 'from', 64);
      if (options.to !== undefined) params.to = requireString(options.to, 'to', 64);
      const limit = optionalInteger(options.limit, 'limit', 1, 20);
      if (limit !== undefined) params.limit = limit;
      if (options.cursor !== undefined) params.cursor = requireString(options.cursor, 'cursor', 2048);
      const current = await resolve(args[0]);
      return toJson(await serviceCall(() => deps.searchMemory(current.id, params), 'validation_error'));
    },

    'assistants.readMemory': async (args) => {
      requireArgCount(args, 2, 3, 'assistants.readMemory(assistant, messageID)');
      const options = optionsArg(args[2], ['offset', 'maxChars'], 'assistants.readMemory');
      const params: JsonObject = { messageID: requireToken(args[1], 'messageID', 512) };
      const offset = optionalInteger(options.offset, 'offset', 0, Number.MAX_SAFE_INTEGER);
      if (offset !== undefined) params.offset = offset;
      const maxChars = optionalInteger(options.maxChars, 'maxChars', 1, 8000);
      if (maxChars !== undefined) params.maxChars = maxChars;
      const current = await resolve(args[0]);
      return toJson(await serviceCall(() => deps.readMemory(current.id, params), 'validation_error'));
    },
  };
}

/** An empty prompt is a valid way to clear `defaultPrompt`. */
function requireOrEmpty(value: JsonValue | undefined, field: string): string {
  if (typeof value !== 'string') throw invalid(`${field} must be a string.`);
  if (value.length > 200_000) throw invalid(`${field} exceeds 200000 characters.`);
  return value;
}
