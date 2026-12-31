import os from 'node:os';
import { GatewayHttpError } from '../../../core/errors.ts';
import type { DelegateInput, DelegationCaller, DelegationMode, DelegationWaitMode } from '../../remote-delegation/types.ts';
import { defaultHostAnnotations, type AgentHostAccess, type FleetHostNode } from '../../remote-hosts/fleet-types.ts';
import { runHostExec, type HostExecInput } from '../../remote-hosts/host-exec.ts';
import { fileTools, runHostFile, type FileTool, type HostFileInput } from '../../remote-hosts/host-files.ts';
import { probeLocalMachineProfile } from '../../remote-hosts/machine-profile.ts';
import type { Caller, Handler, Identity } from '../contracts.ts';
import {
  assertSafeInboundBody,
  errorResponse,
  FLEET_OPERATION_ACCESS,
  isSameTenant,
  jsonResponse,
  LOCAL_FLEET_CAPABILITIES,
  parseFleetOperation,
  permitsAccess,
  readBoundedJsonObject,
  swarmPeerParentId,
} from './protocol.ts';
import type { FleetOperation, SwarmFleetOptions } from './types.ts';

export interface HostHandlerDeps {
  readonly self: Identity;
  readonly options: SwarmFleetOptions;
  readonly isClosed: () => boolean;
  readonly shutdownSignal: AbortSignal;
}

export function createHostHandler(deps: HostHandlerDeps): Handler {
  const { self, options, isClosed, shutdownSignal } = deps;

  const resolveSelfNode = async (): Promise<{ hubId: string; node: FleetHostNode }> => {
    if (options.getLocalFleet) {
      const snapshot = await options.getLocalFleet();
      return { hubId: snapshot.hubId, node: snapshot.self };
    }
    const machine = await probeLocalMachineProfile();
    const hubId = options.hubId ?? self.instanceId;
    const access = options.getSelfAccess ? await options.getSelfAccess() : 'off';
    return {
      hubId,
      node: {
        id: 'self',
        role: 'hub',
        name: options.selfName?.trim() || machine.hostname || os.hostname() || self.deviceId,
        source: 'local',
        state: 'connected',
        available: true,
        instanceId: hubId,
        ...(options.version ? { version: options.version } : {}),
        machine,
        fleetCapabilities: LOCAL_FLEET_CAPABILITIES,
        annotations: { ...defaultHostAnnotations('self'), agentAccess: access },
        projects: [],
      },
    };
  };

  const resolveSelfAccess = async (): Promise<AgentHostAccess> => {
    if (options.getSelfAccess) return await options.getSelfAccess();
    if (options.getLocalFleet) return (await options.getLocalFleet()).self.annotations.agentAccess;
    return 'off';
  };

  const assertSelfPermits = async (op: FleetOperation): Promise<AgentHostAccess> => {
    const actual = await resolveSelfAccess();
    const required = FLEET_OPERATION_ACCESS.get(op)!;
    if (!permitsAccess(actual, required)) {
      const suggestedOperation = required === 'full' && actual === 'delegate' ? 'delegate' : undefined;
      throw new GatewayHttpError({
        status: 403,
        code: 'host_access_denied',
        message: suggestedOperation
          ? 'Host allows delegation but not direct execution. Use remote delegation for this task.'
          : `Host does not allow "${op}" (access: ${actual}).`,
        ...(suggestedOperation ? { details: { access: actual, requested: op, suggestedOperation } } : {}),
      });
    }
    return actual;
  };

  return async (request: Request, caller: Caller): Promise<Response> => {
    if (isClosed() || shutdownSignal.aborted) {
      return jsonResponse({ code: 'fleet_closed', error: 'Swarm fleet service is closed' }, 503);
    }

    if (!isSameTenant(caller.principal, self)) {
      return jsonResponse({ code: 'forbidden', error: 'Cross-tenant fleet request rejected' }, 403);
    }

    const op = parseFleetOperation(request.url);
    if (!op) {
      return jsonResponse({ code: 'not_found', error: 'Unknown fleet host operation' }, 404);
    }

    const signal = AbortSignal.any([shutdownSignal, caller.signal, request.signal]);

    try {
      await assertSelfPermits(op);

      if (op === 'profile') {
        if (request.method !== 'GET' && request.method !== 'POST') {
          return jsonResponse({ code: 'method_not_allowed', error: 'Method not allowed' }, 405);
        }
        const url = new URL(request.url);
        const queryHost = url.searchParams.get('host');
        if (queryHost !== null && queryHost.trim().toLowerCase() !== 'self') {
          throw new GatewayHttpError({
            status: 403,
            code: 'delegation_recursion_denied',
            message: 'Cross-host forwarding from a swarm fleet endpoint is not permitted; this host operates only on itself.',
          });
        }
        let bodyIncludeModels = false;
        if (request.method === 'POST') {
          const body = await readBoundedJsonObject(request);
          assertSafeInboundBody(body);
          for (const key of Object.keys(body)) {
            if (key !== 'host' && key !== 'includeModels') {
              throw new GatewayHttpError({ status: 400, code: 'validation_error', message: `Unknown field "${key}".` });
            }
          }
          bodyIncludeModels = body.includeModels === true;
        }
        const includeModels =
          bodyIncludeModels ||
          url.searchParams.get('includeModels') === '1' ||
          url.searchParams.get('includeModels') === 'true';
        const { hubId, node } = await resolveSelfNode();
        const models = includeModels && options.listLocalModels
          ? [...(await options.listLocalModels(node.annotations.defaultWorkdir, signal))]
          : undefined;
        return jsonResponse({
          deviceId: self.deviceId,
          instanceId: self.instanceId,
          hubId,
          name: node.name,
          ...(node.version ? { version: node.version } : {}),
          ...(node.machine ? { machine: node.machine } : {}),
          fleetCapabilities: node.fleetCapabilities ?? LOCAL_FLEET_CAPABILITIES,
          annotations: node.annotations,
          projects: node.projects,
          ...(includeModels ? { models: models ?? [], defaultModel: node.annotations.defaultModel } : {}),
        });
      }

      if (op === 'exec') {
        if (request.method !== 'POST') {
          return jsonResponse({ code: 'method_not_allowed', error: 'Method not allowed' }, 405);
        }
        const body = await readBoundedJsonObject(request);
        assertSafeInboundBody(body);
        const allowedKeys = new Set(['host', 'command', 'cwd', 'timeoutMs', 'maxOutputBytes']);
        for (const key of Object.keys(body)) {
          if (!allowedKeys.has(key)) {
            throw new GatewayHttpError({ status: 400, code: 'validation_error', message: `Unknown field "${key}".` });
          }
        }
        const execRunner = options.runLocalExec ?? ((input, sig) => runHostExec(input as HostExecInput, sig));
        const { host: _ignoredHost, ...rest } = body;
        const result = await execRunner(rest as unknown as HostExecInput, signal);
        return jsonResponse(result);
      }

      if ((fileTools as readonly string[]).includes(op)) {
        if (request.method !== 'POST') {
          return jsonResponse({ code: 'method_not_allowed', error: 'Method not allowed' }, 405);
        }
        const tool = op as FileTool;
        const body = await readBoundedJsonObject(request);
        assertSafeInboundBody(body);
        const { node } = await resolveSelfNode();
        const filePayload: Record<string, unknown> = { ...body, host: 'self' };
        if (filePayload.cwd === undefined && node.annotations.defaultWorkdir) {
          filePayload.cwd = node.annotations.defaultWorkdir;
        }
        const fileRunner = options.runLocalFile ?? ((t, input, sig) => runHostFile(t, input, sig));
        const result = await fileRunner(tool, filePayload as unknown as HostFileInput, signal);
        return jsonResponse(result);
      }

      if (op === 'delegate') {
        if (request.method !== 'POST') {
          return jsonResponse({ code: 'method_not_allowed', error: 'Method not allowed' }, 405);
        }
        if (!options.localDelegation) {
          return jsonResponse({ code: 'fleet_unsupported', error: 'Local delegation is unavailable on this host.' }, 501);
        }
        const body = await readBoundedJsonObject(request);
        assertSafeInboundBody(body);

        const allowedKeys = new Set([
          'host',
          'prompt',
          'task',
          'mode',
          'directory',
          'title',
          'model',
          'inheritedModel',
          'assistantId',
          'wait',
          'delegationId',
          'launchKey',
        ]);
        for (const key of Object.keys(body)) {
          if (!allowedKeys.has(key)) {
            throw new GatewayHttpError({ status: 400, code: 'validation_error', message: `Unknown field "${key}".` });
          }
        }

        const prompt = typeof body.prompt === 'string' ? body.prompt : typeof body.task === 'string' ? body.task : '';
        const peerCaller: DelegationCaller = {
          parentKind: 'api',
          parentId: swarmPeerParentId(caller.principal),
          ...(body.inheritedModel !== undefined ? { model: body.inheritedModel as DelegateInput['model'] } : {}),
        };

        const delegateInput: DelegateInput = {
          host: 'self',
          prompt,
          ...(typeof body.mode === 'string' ? { mode: body.mode as DelegationMode } : {}),
          ...(typeof body.wait === 'string' ? { wait: body.wait as DelegationWaitMode } : {}),
          ...(typeof body.directory === 'string' ? { directory: body.directory } : {}),
          ...(typeof body.title === 'string' ? { title: body.title } : {}),
          ...(body.model !== undefined ? { model: body.model as DelegateInput['model'] } : {}),
          ...(typeof body.assistantId === 'string' ? { assistantId: body.assistantId } : {}),
          ...(typeof body.delegationId === 'string' ? { delegationId: body.delegationId } : {}),
          ...(typeof body.launchKey === 'string' ? { launchKey: body.launchKey } : {}),
        };

        const delegation = await options.localDelegation.delegate(delegateInput, peerCaller, signal);
        return jsonResponse({ delegation });
      }

      if (op === 'status') {
        if (request.method !== 'POST') {
          return jsonResponse({ code: 'method_not_allowed', error: 'Method not allowed' }, 405);
        }
        if (!options.localDelegation) {
          return jsonResponse({ code: 'fleet_unsupported', error: 'Local delegation is unavailable on this host.' }, 501);
        }
        const body = await readBoundedJsonObject(request);
        assertSafeInboundBody(body);

        const allowedKeys = new Set(['host', 'delegationId', 'limit']);
        for (const key of Object.keys(body)) {
          if (!allowedKeys.has(key)) {
            throw new GatewayHttpError({ status: 400, code: 'validation_error', message: `Unknown field "${key}".` });
          }
        }

        const peerParentId = swarmPeerParentId(caller.principal);
        if (body.delegationId !== undefined) {
          if (typeof body.delegationId !== 'string' || !body.delegationId.trim() || body.delegationId.length > 256) {
            throw new GatewayHttpError({ status: 400, code: 'validation_error', message: 'Invalid delegationId.' });
          }
          const record = options.localDelegation.get(body.delegationId.trim());
          if (!record || record.parentKind !== 'api' || record.parentId !== peerParentId) {
            throw new GatewayHttpError({ status: 404, code: 'delegation_not_found', message: 'Delegation not found.' });
          }
          return jsonResponse({ delegation: record });
        }

        let limit = 20;
        if (body.limit !== undefined) {
          if (typeof body.limit !== 'number' || !Number.isFinite(body.limit) || body.limit < 1) {
            throw new GatewayHttpError({ status: 400, code: 'validation_error', message: 'limit must be a positive number.' });
          }
          limit = Math.min(Math.trunc(body.limit), 100);
        }
        const delegations = options.localDelegation.list({
          parentKind: 'api',
          parentId: peerParentId,
          hostId: 'self',
          limit,
        });
        return jsonResponse({ delegations });
      }

      if (op === 'cancel') {
        if (request.method !== 'POST') {
          return jsonResponse({ code: 'method_not_allowed', error: 'Method not allowed' }, 405);
        }
        if (!options.localDelegation) {
          return jsonResponse({ code: 'fleet_unsupported', error: 'Local delegation is unavailable on this host.' }, 501);
        }
        const body = await readBoundedJsonObject(request);
        assertSafeInboundBody(body);

        const allowedKeys = new Set(['host', 'delegationId']);
        for (const key of Object.keys(body)) {
          if (!allowedKeys.has(key)) {
            throw new GatewayHttpError({ status: 400, code: 'validation_error', message: `Unknown field "${key}".` });
          }
        }

        if (typeof body.delegationId !== 'string' || !body.delegationId.trim() || body.delegationId.length > 256) {
          throw new GatewayHttpError({ status: 400, code: 'validation_error', message: 'delegationId is required.' });
        }
        const peerParentId = swarmPeerParentId(caller.principal);
        const record = options.localDelegation.get(body.delegationId.trim());
        if (!record || record.parentKind !== 'api' || record.parentId !== peerParentId) {
          throw new GatewayHttpError({ status: 404, code: 'delegation_not_found', message: 'Delegation not found.' });
        }
        const delegation = await options.localDelegation.cancel(record.id);
        return jsonResponse({ delegation });
      }

      return jsonResponse({ code: 'not_found', error: 'Unknown fleet host operation' }, 404);
    } catch (error) {
      return errorResponse(error);
    }
  };
}
