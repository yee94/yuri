import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import { GatewayRouter, type RouteContext } from '../../core/router.ts';
import type { AgentAccess, AgentPlugin, AgentPluginScope, PluginMethod } from '../../plugins/agent-contract.ts';
import {
  SCHEDULED_TASKS_SKILL_PATH,
  type RegisterScheduledTaskSkillRoutesOptions,
  type ScheduledTaskSessionSkill,
} from '../automation/scheduled-tasks-session-skill.ts';
import {
  FLEET_SKILL_PATH, PROJECTS_SKILL_PATH, REMOTE_CONNECTIONS_SKILL_PATH,
  registerGuiCustomizationRoutes, type RegisterGuiCustomizationRoutesOptions,
} from './index.ts';
import { resolveHostOrigin } from './skill-caller.ts';
import { buildWorkspaceInstruction } from './projects-lifecycle.ts';
import { PRIVATE_SKILLS, readPrivateSkill, readYuriGuiSkillDefinition, readYuriSkillDefinition } from './session-skill.ts';

export { readPrivateSkill };

const routes = new Map([
  ['projects', PROJECTS_SKILL_PATH],
  ['fleet', FLEET_SKILL_PATH],
  ['remote-connections', REMOTE_CONNECTIONS_SKILL_PATH],
  ['scheduled-tasks', SCHEDULED_TASKS_SKILL_PATH],
]);

interface PrivateSkillOptions {
  readonly instanceID: string;
  readonly gui: RegisterGuiCustomizationRoutesOptions;
  readonly scheduled: RegisterScheduledTaskSkillRoutesOptions;
  readonly scheduledSkill: ScheduledTaskSessionSkill;
  readonly isPrivateSessionBound?: (scope: AgentPluginScope) => Promise<boolean>;
  /** Trusted UI delivery only. Pairing links must never enter tool results. */
  readonly deliverPairing?: (scope: AgentPluginScope, result: unknown) => Promise<void>;
}

const privateUsage = [
  'For this private turn the bound helpers are the listed Yuri tools. Ignore shell, stdin, session pointer and command discovery steps in legacy references.',
  'Use operation describe on the matching read tool. For commands.X pass {"operation":"X","input":{...}} to the tool listing X. Supply inline script or source. Never locate or execute a helper file.',
  'Use fleet-list for the live roster. A project move updates workspace ownership without changing shared instructions. Pairing links go directly to the user when pair is available.',
].join('\n');

function visibleResult(helper: string, operation: string, result: unknown): unknown {
  if (operation === 'describe') return result;
  if (helper === 'remote-connections') {
    const snapshot = (item: unknown) => {
      const { id, nickname, destination, phase, running, sync, magpie, errorCode, warnings } = item as Record<string, unknown>;
      return { id, nickname, destination, phase, running, sync, magpie: typeof magpie === 'string' ? magpie : undefined,
        errorCode, warnings: Array.isArray(warnings) ? warnings.filter(value => typeof value === 'string') : [] };
    };
    if (operation === 'list') return { instances: (result as { instances: unknown[] }).instances.map(snapshot) };
    return snapshot(result);
  }
  if (helper === 'scheduled-tasks') {
    const summary = (item: unknown) => {
      const { id, projectId, own, currentProject, name, enabled, schedule, state, execution } = item as Record<string, unknown>;
      return { id, projectId, own, currentProject, name, enabled, schedule,
        ...((execution as { kind?: string } | undefined)?.kind === 'script' ? { kind: 'script' } : {}),
        nextRunAt: (state as { nextRunAt?: number } | undefined)?.nextRunAt ?? null };
    };
    const data = result as Record<string, unknown>;
    if (operation === 'list') return { tasks: (data.tasks as unknown[]).map(summary), failedProjectIds: data.failedProjectIds };
    if (['create', 'update', 'pause', 'resume'].includes(operation)) {
      return { projectId: data.projectId, task: summary(data.task), created: data.created, schedulerSynced: data.schedulerSynced };
    }
  }
  return result;
}

/** Dispatch only after the Host approves the exact operation and input for this turn. */
export function createPrivateSkillHelpers(options: PrivateSkillOptions) {
  const router = new GatewayRouter();
  const callers = new WeakMap<Request, AgentPluginScope>();
  const auth = {
    getClientIp: undefined,
    getAuthHeaders: undefined,
    verifyCallerAuth: ({ request }: RouteContext) => callers.has(request) && !request.signal.aborted,
    privateBinding: async (request: Request, id: string) => {
      const scope = callers.get(request);
      return Boolean(scope && scope.sessionID === id && await options.isPrivateSessionBound?.(scope) && !scope.signal.aborted);
    },
  };
  registerGuiCustomizationRoutes(router, { ...options.gui, ...auth });
  options.scheduledSkill.registerRoutes(router, { ...options.scheduled, ...auth });

  return async (scope: AgentPluginScope, helper: string, operation: string, input: unknown = {}): Promise<unknown> => {
    scope.signal.throwIfAborted();
    const route = routes.get(helper);
    if (!route || !options.instanceID || scope.instanceID !== options.instanceID || !scope.sessionID || !scope.messageID) {
      throw new Error('Invalid Yuri helper scope');
    }
    const pairing = helper === 'remote-connections' && operation === 'pair';
    if (pairing && !options.deliverPairing) throw new Error('Pairing requires private UI delivery');
    const { hostOrigin, createClient } = helper === 'scheduled-tasks' ? options.scheduled : options.gui;
    if (!hostOrigin) throw new Error('Missing Yuri Host binding');
    const request = new Request(`http://127.0.0.1${route}`, {
      method: 'POST', signal: scope.signal,
      body: JSON.stringify({ sessionID: scope.sessionID, operation, input,
        ...(helper === 'scheduled-tasks' && operation === 'create' ? { taskID: randomUUID() } : {}),
      }),
    });
    if (!resolveHostOrigin(request, hostOrigin)) throw new Error('Invalid Yuri Host binding');
    if (helper === 'fleet') {
      const session = await createClient().session.get({ sessionID: scope.sessionID }, { signal: scope.signal })
        .catch(() => null);
      const metadata = session?.metadata as { yuri?: { delegatedFrom?: unknown } } | undefined;
      if (!session || metadata?.yuri?.delegatedFrom) throw new Error('Fleet unavailable for this caller');
    }
    scope.signal.throwIfAborted();
    callers.set(request, scope);
    try {
      const response = await Effect.runPromise(router.handle(request), { signal: scope.signal });
      if (!response.ok) {
        if (helper === 'fleet' && response.status === 409) {
          const error = await response.json() as { code?: string; details?: { suggestions?: unknown } };
          if (error.code === 'delegation_model_unavailable' || error.code === 'delegation_model_required') {
            const values = error.details?.suggestions;
            const suggestions = Array.isArray(values) ? values.filter(value => typeof value === 'string').slice(0, 5) : [];
            return { error: error.code, details: { suggestions } };
          }
        }
        throw new Error(`Yuri helper failed (${response.status})`);
      }
      const result: unknown = await response.json();
      scope.signal.throwIfAborted();
      if (pairing) {
        await options.deliverPairing!(scope, result).catch(() => { throw new Error('Pairing delivery unconfirmed'); });
        return { delivered: true };
      }
      if (helper === 'projects' && operation === 'move-session') {
        const moved = result as { project: { id: string; path: string; paths?: string[] }; directory: string };
        const context = buildWorkspaceInstruction(moved.project, moved.project.paths ?? [moved.project.path], moved.directory);
        if (context) return { ...moved, workspaceContext: context };
      }
      return visibleResult(helper, operation, result);
    } finally {
      callers.delete(request);
    }
  };
}

/** Only explicit operation lists can be exposed. New route operations do not inherit a grant. */
export async function createPrivateSkillPlugins(options: PrivateSkillOptions & { engines: readonly string[] }): Promise<AgentPlugin[]> {
  if (!options.engines.length) return [];
  const call = createPrivateSkillHelpers(options);
  const definitions = await Promise.all([readYuriSkillDefinition(), readYuriGuiSkillDefinition()]);
  return definitions.map(({ id, content, description }) => {
    const operations = id === 'yuri';
    const reference = operations ? 'yuri_reference' : 'change_yuri_reference';
    const resources = PRIVATE_SKILLS.find(skill => skill.id === id)!.documents.filter(file => file !== 'SKILL.md');
    const methods: PluginMethod[] = [{
      id: reference, access: 'read',
      inputSchema: { type: 'object', required: ['resource'], additionalProperties: false,
        properties: { resource: { type: 'string', enum: resources } } },
      execute: async (input, scope) => {
        scope.signal.throwIfAborted();
        const text = await readPrivateSkill(id, String(input.resource));
        return operations ? `${privateUsage}\n\n${text}` : text;
      },
    }];
    const tools = [{ name: reference, method: reference, description: `Read a bundled ${id} reference by relative name.` }];
    function expose(helper: string, access: AgentAccess, allowed: string[]) {
      const name = `yuri_${helper.replaceAll('-', '_')}_${access}`;
      methods.push({
        id: name, access,
        inputSchema: { type: 'object', required: ['operation'], additionalProperties: false, properties: {
          operation: { type: 'string', enum: allowed }, input: { type: 'object', additionalProperties: true },
        } },
        execute: async ({ operation, input }, scope) => {
          if (typeof operation !== 'string' || !allowed.includes(operation)) throw new Error('Unknown Yuri operation');
          return call(scope, helper, operation, input);
        },
      });
      tools.push({ name, method: name, description: `Yuri ${helper} ${access}. Use ${helper} read operation describe for inputs.` });
    }
    if (operations) {
      expose('projects', 'read', ['describe', 'list', 'task-view', 'task-sessions', 'session-state']);
      expose('projects', 'write', ['add', 'update', 'remove', 'settle-session', 'unsettle-session', 'archive-session',
        'unarchive-session', 'move-session', 'import-session']);
      if (options.gui.remoteHostGateway?.supported) {
        expose('projects', 'external', ['remote-hosts', 'remote-host-projects', 'add-remote', 'remote-projects', 'sessions',
          'read-session', 'create-session', 'prompt-session', 'archive-remote-session', 'unarchive-remote-session']);
      }
      expose('scheduled-tasks', 'read', ['describe', 'list', 'get', 'list-runs']);
      expose('scheduled-tasks', 'write', ['create', 'update', 'pause', 'resume', 'delete']);
      expose('scheduled-tasks', 'external', ['run-now', 'run-script']);
      if (options.gui.fleet) {
        expose('fleet', 'read', ['describe', 'fleet-list', 'delegation-status']);
        expose('fleet', 'external', ['host-read', 'host-write', 'host-edit', 'host-grep', 'host-exec', 'delegate', 'delegation-cancel']);
      }
      if (options.gui.adapter) {
        expose('remote-connections', 'read', ['describe', 'list']);
        expose('remote-connections', 'external', options.deliverPairing ? ['setup', 'pair'] : ['setup']);
      }
    }
    const hint = `Use ${reference} for references.` + (operations ? `\n${privateUsage}` : '');
    return {
      id: operations ? 'yuri-operations' : 'yuri-gui', name: operations ? 'Yuri' : 'Change Yuri',
      version: '1.0.0', engines: options.engines, methods, tools,
      skills: [{ id, summary: `${description} ${hint}`, content: `${content}\n\n${hint}` }],
    };
  });
}
