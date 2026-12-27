import { createHash } from 'node:crypto';
import type { FleetSkillAdapter, FleetSkillCaller } from '../../gui-customization/fleet.ts';
import { HOST_EXEC_LIMITS } from '../../remote-hosts/host-exec.ts';
import { isDelegationEngine } from '../../remote-delegation/types.ts';
import { validImages } from '../../remote-delegation/images.ts';
import { validHostFile, type FileTool } from '../../remote-hosts/host-files.ts';
import { ScriptCallError, type JsonValue, type ScriptCallContext, type ScriptHandlerMap } from '../contract.ts';
import { parseModelCandidate, type ModelRef } from './models.ts';
import {
  invalid, optionalInteger, optionalToken, optionsArg, requireArgCount, requireString, requireToken,
} from './script-args.ts';
import { serviceCall, toJson } from './service-result.ts';

interface FleetDeps {
  readonly fleet: () => FleetSkillAdapter | undefined;
  readonly resolveParent: (ctx: ScriptCallContext) => Promise<ModelRef | undefined>;
}

// A saved task keeps its delegations between runs. Ad hoc user runs have no durable owner.
function scriptCaller(ctx: ScriptCallContext): FleetSkillCaller {
  const { task, assistantTrigger, caller } = ctx;
  const owner = task ? ['task', task.projectId, task.taskId]
    : assistantTrigger ? ['trigger', assistantTrigger.assistantId, assistantTrigger.triggerId]
    : caller.kind === 'session' ? ['session', caller.sessionID]
    : caller.kind === 'assistant' ? ['assistant', caller.assistantID]
    : ['run', ctx.runId];
  return { parentKind: 'api', parentId: `script:${JSON.stringify(owner)}` };
}

function explicitModel(value: JsonValue | undefined) {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    const model = requireToken(value, 'model', 512);
    if (!parseModelCandidate(model)) throw invalid('model must be provider/model.');
    return model;
  }
  const model = optionsArg(value, ['providerID', 'modelID', 'variant', 'name', 'providerName'], 'model');
  const variant = optionalToken(model.variant, 'model.variant', 256);
  return {
    providerID: requireToken(model.providerID, 'model.providerID', 256),
    modelID: requireToken(model.modelID, 'model.modelID', 256),
    ...(variant ? { variant } : {}),
  };
}

export function makeFleetHandlers(deps: FleetDeps): ScriptHandlerMap {
  const invoke = (ctx: ScriptCallContext, work: (fleet: FleetSkillAdapter, caller: FleetSkillCaller) => Promise<unknown>) =>
    serviceCall(async () => {
      ctx.signal.throwIfAborted();
      const fleet = deps.fleet();
      if (!fleet) throw new ScriptCallError('unavailable', 'Fleet is unavailable.');
      const model = await deps.resolveParent(ctx);
      ctx.signal.throwIfAborted();
      return toJson(await work(fleet, { ...scriptCaller(ctx), ...(model ? { model } : {}) }));
    });

  const fileHandler = (tool: FileTool): ScriptHandlerMap[string] => async (args, ctx) => {
    requireArgCount(args, 1, 1, `fleet.${tool}({ host, path, ... })`);
    const input = args[0];
    if (!validHostFile(tool, input)) throw invalid(`Invalid fleet.${tool} input.`);
    return invoke(ctx, (fleet, caller) => fleet.fileOnHost(tool, input, caller, ctx.signal));
  };
  return {
    'fleet.read': fileHandler('read'),
    'fleet.write': fileHandler('write'),
    'fleet.edit': fileHandler('edit'),
    'fleet.grep': fileHandler('grep'),
    'fleet.list': async (args, ctx) => {
      requireArgCount(args, 0, 1, 'fleet.list({ host?, directory? }?)');
      const opts = optionsArg(args[0], ['host', 'directory'], 'fleet.list');
      const host = optionalToken(opts.host, 'host', 256);
      const directory = optionalToken(opts.directory, 'directory');
      if (directory && !host) throw invalid('directory requires host.');
      return invoke(ctx, (fleet) => fleet.listFleet(host ? { host, ...(directory ? { directory } : {}) } : {}));
    },
    'fleet.exec': async (args, ctx) => {
      requireArgCount(args, 1, 1, 'fleet.exec({ host, command, cwd?, timeoutMs?, maxOutputBytes? })');
      const opts = optionsArg(args[0], ['host', 'command', 'cwd', 'timeoutMs', 'maxOutputBytes'], 'fleet.exec');
      const { command } = opts;
      if (typeof command !== 'string' || !command.trim() || command.includes('\0') || command.length > HOST_EXEC_LIMITS.commandMax) {
        throw invalid('Invalid Fleet command.');
      }
      const input = {
        host: requireToken(opts.host, 'host', 256),
        command,
        cwd: optionalToken(opts.cwd, 'cwd'),
        timeoutMs: optionalInteger(opts.timeoutMs, 'timeoutMs', HOST_EXEC_LIMITS.timeoutMin, HOST_EXEC_LIMITS.timeoutMax),
        maxOutputBytes: optionalInteger(opts.maxOutputBytes, 'maxOutputBytes', HOST_EXEC_LIMITS.outputMin, HOST_EXEC_LIMITS.outputMax),
      };
      return invoke(ctx, (fleet, caller) => fleet.execOnHost(input, caller, ctx.signal));
    },
    'fleet.delegate': async (args, ctx) => {
      requireArgCount(args, 1, 1, 'fleet.delegate({ host, task, ... })');
      const opts = optionsArg(args[0], [
        'host', 'task', 'mode', 'engine', 'images', 'directory', 'title', 'model', 'assistantId', 'wait', 'delegationId', 'launchKey',
      ], 'fleet.delegate');
      const { mode, wait, engine, images } = opts;
      if (images !== undefined && !validImages(images)) throw invalid('Invalid inline images.');
      if (engine !== undefined && (!isDelegationEngine(engine) || mode === 'assistant')) throw invalid('Invalid coding-agent engine.');
      if (mode !== undefined && mode !== 'coding-agent' && mode !== 'assistant') throw invalid('Invalid delegation mode.');
      if (wait !== undefined && wait !== 'sync' && wait !== 'async') throw invalid('wait must be sync or async.');
      const input: Parameters<FleetSkillAdapter['delegate']>[0] = {
        host: requireToken(opts.host, 'host', 256),
        task: requireString(opts.task, 'task', 32000),
        mode, engine, images, wait: wait ?? 'sync',
        directory: optionalToken(opts.directory, 'directory'),
        title: optionalToken(opts.title, 'title', 256),
        model: engine && engine !== 'opencode' && typeof opts.model === 'string'
          ? requireToken(opts.model, 'model', 512) : explicitModel(opts.model),
        assistantId: optionalToken(opts.assistantId, 'assistantId', 256),
        delegationId: optionalToken(opts.delegationId, 'delegationId', 256),
        launchKey: optionalToken(opts.launchKey, 'launchKey', 256),
      };
      return invoke(ctx, (fleet, caller) => {
        // The delegation ledger indexes launch keys globally, even across unrelated tasks.
        const launchKey = input.launchKey && createHash('sha256').update(JSON.stringify([caller.parentId, input.launchKey])).digest('hex');
        return fleet.delegate({ ...input, launchKey }, caller, ctx.signal);
      });
    },
    'fleet.status': async (args, ctx) => {
      requireArgCount(args, 0, 1, 'fleet.status({ delegationId?, limit? }?)');
      const opts = optionsArg(args[0], ['delegationId', 'limit'], 'fleet.status');
      const delegationId = optionalToken(opts.delegationId, 'delegationId', 256);
      const limit = optionalInteger(opts.limit, 'limit', 1, 100);
      return invoke(ctx, (fleet, caller) => fleet.getStatus(delegationId ? { delegationId } : { parentId: caller.parentId, limit }, caller));
    },
    'fleet.cancel': async (args, ctx) => {
      requireArgCount(args, 1, 1, 'fleet.cancel(delegationId)');
      const id = requireToken(args[0], 'delegationId', 256);
      return invoke(ctx, (fleet, caller) => fleet.cancel(id, caller));
    },
  };
}
