import { RouteTier, type GatewayRouter, type RouteContext } from '../../core/router.ts';
import { readBytes, route } from '../assistants/support.ts';
import { isDelegationEngine, type DelegationEngine } from '../remote-delegation/types.ts';
import { maxDelegationBody, validImages, type InlineImage } from '../remote-delegation/images.ts';
import { fileTools, validHostFile, type FileTool, type HostFileInput } from '../remote-hosts/host-files.ts';
import {
  authorizeSkillRequest,
  isBoundSkillCaller,
  parseSkillCaller,
  type SkillAuthOptions,
  type SkillSessionClient,
} from './skill-caller.ts';

export const FLEET_SKILL_PATH = '/api/yuri/session-skills/fleet';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const;
const MAX_BODY_BYTES = 64 * 1024;

const noStoreJson = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: NO_STORE_HEADERS });

export interface FleetSkillCaller {
  readonly parentKind: 'session' | 'assistant' | 'api';
  readonly model?: { readonly providerID: string; readonly modelID: string; readonly variant?: string };
  readonly parentId: string;
}

export interface FleetSkillAdapter {
  readonly fileOnHost: (tool: FileTool, input: HostFileInput, caller: FleetSkillCaller, signal?: AbortSignal) => Promise<unknown>;
  readonly listFleet: (options?: { readonly host?: string; readonly directory?: string }) => Promise<unknown>;
  readonly execOnHost: (
    input: {
      readonly host: string;
      readonly command: string;
      readonly cwd?: string;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
    },
    caller: FleetSkillCaller,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly delegate: (
    input: {
      readonly host: string;
      readonly task: string;
      readonly mode?: 'coding-agent' | 'assistant';
      readonly engine?: DelegationEngine;
      readonly images?: readonly InlineImage[];
      readonly directory?: string;
      readonly title?: string;
      readonly model?: string | { readonly providerID: string; readonly modelID: string; readonly variant?: string };
      readonly assistantId?: string;
      readonly wait?: 'async' | 'sync';
      readonly delegationId?: string;
      readonly launchKey?: string;
    },
    caller: FleetSkillCaller,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly getStatus: (input: {
    readonly delegationId?: string;
    readonly parentId?: string;
    readonly limit?: number;
  }, caller: FleetSkillCaller) => Promise<unknown>;
  readonly cancel: (delegationId: string, caller: FleetSkillCaller) => Promise<unknown>;
}

export interface RegisterFleetSkillOptions extends SkillAuthOptions {
  readonly fleet?: FleetSkillAdapter | null;
  readonly createClient: () => SkillSessionClient;
  readonly hostOrigin?: string | ((req: Request) => string | null | undefined);
  readonly hasAssistant?: (assistantID: string) => boolean | Promise<boolean>;
}

const ALL_OPERATIONS = new Set([
  'describe',
  'fleet-list',
  'host-exec',
  ...fileTools.map(tool => `host-${tool}`),
  'delegate',
  'delegation-status',
  'delegation-cancel',
]);

const isNonEmptyString = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !value.includes('\0');

function validInput(operation: string, input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const rec = input as Record<string, unknown>;

  if (operation === 'describe') return Object.keys(rec).length === 0;
  const tool = fileTools.find(name => operation === `host-${name}`);
  if (tool) return validHostFile(tool, input);

  if (operation === 'fleet-list') {
    const allowed = ['host', 'directory'];
    if (rec.directory !== undefined && (!rec.host || !isNonEmptyString(rec.directory, 4096))) return false;
    if (Object.keys(rec).some((k) => !allowed.includes(k))) return false;
    if (rec.host !== undefined && !isNonEmptyString(rec.host, 256)) return false;
    return true;
  }

  if (operation === 'host-exec') {
    const allowed = ['host', 'command', 'cwd', 'timeoutMs', 'maxOutputBytes'];
    if (Object.keys(rec).some((k) => !allowed.includes(k))) return false;
    if (!isNonEmptyString(rec.host, 256)) return false;
    if (!isNonEmptyString(rec.command, 8192)) return false;
    if (rec.cwd !== undefined && !isNonEmptyString(rec.cwd, 4096)) return false;
    if (rec.timeoutMs !== undefined && (typeof rec.timeoutMs !== 'number' || !Number.isFinite(rec.timeoutMs))) return false;
    if (rec.maxOutputBytes !== undefined && (typeof rec.maxOutputBytes !== 'number' || !Number.isFinite(rec.maxOutputBytes))) return false;
    return true;
  }

  if (operation === 'delegate') {
    const allowed = ['host', 'task', 'mode', 'engine', 'images', 'directory', 'title', 'model', 'assistantId', 'wait', 'delegationId', 'launchKey'];
    if (rec.images !== undefined && !validImages(rec.images)) return false;
    if (rec.engine !== undefined && (!isDelegationEngine(rec.engine) || rec.mode === 'assistant')) return false;
    if (Object.keys(rec).some((k) => !allowed.includes(k))) return false;
    if (!isNonEmptyString(rec.host, 256)) return false;
    if (!isNonEmptyString(rec.task, 32_000)) return false;
    if (rec.mode !== undefined && rec.mode !== 'coding-agent' && rec.mode !== 'assistant') return false;
    if (rec.directory !== undefined && !isNonEmptyString(rec.directory, 4096)) return false;
    if (rec.title !== undefined && !isNonEmptyString(rec.title, 256)) return false;
    if (rec.assistantId !== undefined && !isNonEmptyString(rec.assistantId, 256)) return false;
    if (rec.wait !== undefined && rec.wait !== 'async' && rec.wait !== 'sync') return false;
    if (rec.delegationId !== undefined && !isNonEmptyString(rec.delegationId, 256)) return false;
    if (rec.launchKey !== undefined && !isNonEmptyString(rec.launchKey, 256)) return false;
    if (rec.model !== undefined) {
      if (typeof rec.model === 'string') {
        if (!isNonEmptyString(rec.model, 512)) return false;
      } else if (rec.model && typeof rec.model === 'object' && !Array.isArray(rec.model)) {
        const m = rec.model as Record<string, unknown>;
        if (!isNonEmptyString(m.providerID, 256) || !isNonEmptyString(m.modelID, 256)) return false;
      } else {
        return false;
      }
    }
    return true;
  }

  if (operation === 'delegation-status') {
    const allowed = ['delegationId', 'limit'];
    if (Object.keys(rec).some((k) => !allowed.includes(k))) return false;
    if (rec.delegationId !== undefined && !isNonEmptyString(rec.delegationId, 256)) return false;
    if (rec.limit !== undefined && (typeof rec.limit !== 'number' || !Number.isFinite(rec.limit))) return false;
    return true;
  }

  if (operation === 'delegation-cancel') {
    const allowed = ['delegationId'];
    if (Object.keys(rec).some((k) => !allowed.includes(k))) return false;
    return isNonEmptyString(rec.delegationId, 256);
  }

  return false;
}

const KNOWN_ERROR_STATUS: Record<string, number> = {
  validation_error: 400,
  directory_required: 400,
  host_access_denied: 403,
  delegation_recursion_denied: 403,
  host_not_found: 404,
  delegation_not_found: 404,
  host_ambiguous: 409,
  remote_incompatible: 409,
  remote_instance_mismatch: 409,
  remote_authorization_required: 401,
  remote_exec_unsupported: 501,
  host_unavailable: 503,
};

export function registerFleetSkill(
  router: GatewayRouter,
  options: RegisterFleetSkillOptions,
): GatewayRouter {
  const { fleet = null, createClient, hostOrigin, hasAssistant } = options;

  router.post(
    FLEET_SKILL_PATH,
    route(async (ctx: RouteContext) => {
      if (!(await authorizeSkillRequest(ctx, options))) {
        return noStoreJson({ error: 'Forbidden' }, 403);
      }
      if (!fleet) {
        return noStoreJson({ code: 'fleet_unsupported', error: 'Fleet orchestration is unavailable on this Host' }, 501);
      }

      let rawBytes: Uint8Array;
      try {
        rawBytes = await readBytes(ctx.request, maxDelegationBody);
      } catch {
        return noStoreJson({ code: 'payload_too_large', error: 'Request payload too large' }, 413);
      }

      let body: Record<string, unknown>;
      try {
        const text = Buffer.from(rawBytes).toString('utf8');
        const parsed: unknown = text.trim() ? JSON.parse(text) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return noStoreJson({ code: 'invalid_input', error: 'Invalid fleet input' }, 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return noStoreJson({ code: 'invalid_input', error: 'Invalid fleet input' }, 400);
      }

      const operation = typeof body.operation === 'string' ? body.operation : '';
      const input = (body.input === undefined ? {} : body.input) as Record<string, unknown>;
      const caller = parseSkillCaller(body);
      if (rawBytes.length > MAX_BODY_BYTES && (operation !== 'delegate' || !Array.isArray(input?.images) || !input.images.length)) {
        return noStoreJson({ code: 'payload_too_large', error: 'Fleet request too large' }, 413);
      }

      if (!caller || !ALL_OPERATIONS.has(operation) || !validInput(operation, input)) {
        return noStoreJson({ code: 'invalid_input', error: 'Invalid fleet input' }, 400);
      }

      try {
        if (!(await isBoundSkillCaller(ctx.request, caller, { createClient, hasAssistant, hostOrigin, scope: 'host' }))) {
          return noStoreJson({ error: 'Caller is not bound to this Host' }, 403);
        }

        const fleetCaller: FleetSkillCaller = {
          parentKind: caller.kind === 'assistant' ? 'assistant' : 'session',
          parentId: caller.id,
        };

        if (operation === 'describe') {
          return noStoreJson({
            supported: true,
            inputs: {
              'fleet-list': '{host?: hostId|alias|name, directory?: absolutePath} lists machines. Specify host to discover its terminals, availability, models and defaultModel in the target directory.',
              'host-read': '{host,path,cwd?,offset?,limit?} read text, 1-based lines',
              'host-write': '{host,path,cwd?,content} create or replace a UTF-8 file',
              'host-edit': '{host,path,cwd?,edits:[{oldText,newText}]} replace unique non-overlapping text',
              'host-grep': '{host,path,cwd?,pattern,include?,literal?,ignoreCase?} search by regex or literal and return matching lines',
              'host-exec': '{host: hostId|alias|name, command: string, cwd?: absolutePath, timeoutMs?: number} runs a non-interactive shell command on a machine with agentAccess="full"',
              delegate: '{host: hostId|alias|name, task: string, mode?: "coding-agent"|"assistant", engine?: terminalId, images?: {mime,data}[], directory?: absolutePath, title?: string, model?: string|{providerID,modelID,variant?}, wait?: "async"|"sync", delegationId?: string, launchKey?: string} starts or continues a task. Select a terminal from fleet-list and pass its exact model ID or omit model for the CLI default. Images require caller-supplied Base64 (8 images, 8 MiB total).',
              'delegation-status': '{delegationId?: string, limit?: number} checks status and report of one delegation or lists recent delegations for this caller',
              'delegation-cancel': '{delegationId: string} requests cancellation of a running remote delegation',
            },
            completion:
              'Use the returned id as delegationId. Async wakes the parent on a pending request, failure or completion. Sync returns on a block, timeout or completion. Without engine, a coding agent inherits the parent model unless a host override is set. On model mismatch use details.suggestions to select an explicit model and a fresh launchKey.',
          });
        }

        if (operation === 'fleet-list') {
          const data = await fleet.listFleet({
            ...(typeof input.host === 'string' ? { host: input.host } : {}),
            ...(typeof input.directory === 'string' ? { directory: input.directory } : {}),
          });
          return noStoreJson(data);
        }

        const tool = fileTools.find(name => operation === `host-${name}`);
        if (tool && validHostFile(tool, input)) return noStoreJson(await fleet.fileOnHost(tool, input, fleetCaller, ctx.request.signal));
        if (operation === 'host-exec') {
          const data = await fleet.execOnHost(
            {
              host: String(input.host),
              command: String(input.command),
              ...(typeof input.cwd === 'string' ? { cwd: input.cwd } : {}),
              ...(typeof input.timeoutMs === 'number' ? { timeoutMs: input.timeoutMs } : {}),
              ...(typeof input.maxOutputBytes === 'number' ? { maxOutputBytes: input.maxOutputBytes } : {}),
            },
            fleetCaller,
            ctx.request.signal,
          );
          return noStoreJson(data);
        }

        if (operation === 'delegate') {
          const data = await fleet.delegate(
            {
              host: String(input.host),
              task: String(input.task),
              ...(isDelegationEngine(input.engine) ? { engine: input.engine } : {}),
              ...(input.images !== undefined ? { images: input.images as readonly InlineImage[] } : {}),
              ...(input.mode === 'coding-agent' || input.mode === 'assistant' ? { mode: input.mode } : {}),
              ...(typeof input.directory === 'string' ? { directory: input.directory } : {}),
              ...(typeof input.title === 'string' ? { title: input.title } : {}),
              ...(input.model !== undefined
                ? {
                    model: input.model as
                      | string
                      | { readonly providerID: string; readonly modelID: string; readonly variant?: string },
                  }
                : {}),
              ...(typeof input.assistantId === 'string' ? { assistantId: input.assistantId } : {}),
              ...(input.wait === 'async' || input.wait === 'sync' ? { wait: input.wait } : {}),
              ...(typeof input.delegationId === 'string' ? { delegationId: input.delegationId } : {}),
              ...(typeof input.launchKey === 'string' ? { launchKey: input.launchKey } : {}),
            },
            fleetCaller,
            ctx.request.signal,
          );
          return noStoreJson(data);
        }

        if (operation === 'delegation-status') {
          const data = await fleet.getStatus({
            ...(typeof input.delegationId === 'string' ? { delegationId: input.delegationId } : {}),
            parentId: fleetCaller.parentId,
            ...(typeof input.limit === 'number' ? { limit: input.limit } : {}),
          }, fleetCaller);
          return noStoreJson(data);
        }

        const data = await fleet.cancel(String(input.delegationId), fleetCaller);
        return noStoreJson(data);
      } catch (error) {
        const err = error as { code?: string; status?: number; message?: string } | null;
        const code = typeof err?.code === 'string' ? err.code : 'fleet_operation_failed';
        const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600
          ? err.status
          : (KNOWN_ERROR_STATUS[code] ?? 503);
        const message = typeof err?.message === 'string' && err.message.trim()
          ? err.message
          : 'Fleet operation failed';
        const details = error instanceof Error && 'details' in error && code.startsWith('delegation_model_') ? error.details : undefined;
        return noStoreJson({ code, error: message, details }, status);
      }
    }),
    RouteTier.YURI_DOMAINS,
  );

  return router;
}
