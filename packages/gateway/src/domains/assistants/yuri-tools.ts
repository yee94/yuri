import path from 'node:path';
import type { ContactToolDefinition, ContactToolGroup } from './harness-types.ts';
import { executionTargetSchema } from './assign.ts';

/** Dynamic payloads (tool arguments, SDK rows, injected ports) are validated at runtime. */
type Loose = any;

const isObject = (value: Loose) => value && typeof value === 'object' && !Array.isArray(value);
const boundedText = (value: Loose, limit: Loose = 4096) => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= limit && !/[\x00-\x1f]/.test(value);
const targetValid = (value: Loose) => isObject(value) && Object.keys(value).length === 3
  && ['hubId', 'hostId', 'instanceId'].every((key: Loose) => boundedText(value[key], 512));
const fail = (code: Loose) => { throw Object.assign(new Error(code), { code }); };

function validRemoteProjectInput(operation: Loose, input: Loose) {
  if (!isObject(input)) return false;
  if (operation === 'remote-hosts') return Object.keys(input).length === 0;
  return Object.keys(input).every((key: Loose) => ['target', 'path', 'label'].includes(key))
    && targetValid(input.target) && boundedText(input.path) && (path.posix.isAbsolute(input.path) || path.win32.isAbsolute(input.path))
    && (input.label === undefined || boundedText(input.label, 80));
}

/** Only the admitted Hub's existing connections; no desktop configuration capability. */
async function runRemoteProjectOperation(gateway: Loose, operation: Loose, input: Loose, signal: Loose) {
  signal?.throwIfAborted();
  if (!gateway?.acquireTask) fail('remote_unavailable');
  const catalog = await gateway.list();
  signal?.throwIfAborted();
  if (!catalog.supported) fail('remote_unavailable');
  if (operation === 'remote-hosts') {
    const hosts = [], failed = [];
    for (const host of catalog.hosts) {
      let lease;
      try {
        if (host.available === false) fail('remote_unavailable');
        lease = await gateway.acquireTask(host.id, { signal });
        hosts.push({ name: host.name, source: host.source, target: lease.target });
      } catch { signal?.throwIfAborted(); failed.push({ hostId: host.id, code: 'remote_unavailable' }); }
      finally { lease?.release(); }
    }
    return { hosts, failed, complete: failed.length === 0 };
  }
  if (input.target.hubId !== catalog.hubId) fail('remote_target_mismatch');
  const registered = await gateway.registerProject(input.target.hostId, { path: input.path, ...(input.label ? { label: input.label } : {}) },
    { instanceId: input.target.instanceId, signal });
  return { ...registered, target: input.target };
}

export function createYuriContactToolGroups(tools: ReadonlyArray<ContactToolDefinition>): ContactToolGroup[] {
  return [
    { id: 'yuri.projects', description: 'Register an existing local workspace or add a directory on an authorized saved Host to this Hub’s Remote Projects sidebar.', names: ['register_project', 'list_remote_hosts', 'register_remote_project'] },
    { id: 'yuri.assistants', description: 'Create or delete another Bot.', names: ['create_assistant', 'delete_assistant'] },
    { id: 'yuri.tasks', description: 'Manage this contact’s automation: create/update scheduled tasks (session or script form), manage event-driven Code Mode triggers (e.g. session.settled), or run a sandboxed script once with run_script. Delegate another contact\'s automation with message_assistant.', names: ['schedule_task', 'update_scheduled_task', 'run_script', 'list_assistant_triggers', 'create_assistant_trigger', 'update_assistant_trigger', 'delete_assistant_trigger'] },
  ].map(({ id, description, names }: Loose) => ({ id, description, tools: tools.filter((tool: Loose) => names.includes(tool.name)) }))
    .filter((group: Loose) => group.tools.length > 0);
}

const result = (details: Loose, isError: Loose = false) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(details) }], details, isError, terminate: false,
});

/** Assistant-local business capability; never registered with OpenCode or its skills catalog. */
export function createYuriContactTools({ registerProject, remoteHostGateway }: Loose = {}): ContactToolDefinition[] {
  const tools: ContactToolDefinition[] = [];
  if (typeof registerProject === 'function') tools.push({
    name: 'register_project', label: 'Register project',
    description: 'Register an existing user-requested directory on this local Hub as a Yuri project. Only call assign_session afterward if the user also requested a session. Does not clone/create files or switch the active project. Never register a guessed directory or assistant-workspaces.',
    parameters: { type: 'object', additionalProperties: false, required: ['path'], properties: {
      path: { type: 'string', minLength: 1, maxLength: 4096, description: 'Existing absolute Host directory resolved from the user request or filesystem discovery.' },
      label: { type: 'string', minLength: 1, maxLength: 80, description: 'Optional project display name.' },
    } },
    execute: async (_id: Loose, params: Loose, signal: Loose) => {
      signal?.throwIfAborted();
      if (!params || Array.isArray(params) || typeof params !== 'object'
        || Object.keys(params).some((key: Loose) => !['path', 'label'].includes(key))
        || typeof params.path !== 'string' || !params.path.trim() || params.path.length > 4096
        || (params.label !== undefined && (typeof params.label !== 'string' || !params.label.trim() || params.label.length > 80))) {
        return result({ error: 'validation_error' }, true);
      }
      try {
        const { project, created } = await registerProject(params, signal);
        return result({ project: { id: project.id, path: project.path, ...(project.label ? { label: project.label } : {}) }, created });
      } catch (error: Loose) {
        signal?.throwIfAborted();
        const code = ['validation_error', 'workspace_forbidden', 'project_unavailable'].includes(error?.code) ? error.code : 'yuri_operation_failed';
        return result({ error: code, message: 'Registration failed. Check the project catalog before retrying; do not claim success.' }, true);
      }
    },
  });
  if (remoteHostGateway?.supported && typeof remoteHostGateway.registerProject === 'function') {
    const execute = (operation: Loose) => async (_id: Loose, input: Loose, signal: Loose) => {
      signal?.throwIfAborted();
      if (!validRemoteProjectInput(operation, input)) return result({ error: 'validation_error' }, true);
      try {
        const value = await runRemoteProjectOperation(remoteHostGateway, operation, input, signal);
        if (operation === 'remote-hosts') return result(value);
        const { project, created, target } = value;
        return result({ project: { id: project.id, path: project.path, ...(project.label ? { label: project.label } : {}) }, created, target });
      } catch (error: Loose) {
        signal?.throwIfAborted();
        const code = ['remote_unavailable', 'remote_target_mismatch', 'remote_instance_mismatch', 'host_unavailable', 'project_not_found', 'validation_error'].includes(error?.code)
          ? error.code : 'yuri_operation_failed';
        return result({ error: code, message: 'No confirmed result. Never substitute another Host or claim the Hub saved a reference.' }, true);
      }
    };
    tools.push({
      name: 'list_remote_hosts', label: 'List authorized remote hosts',
      description: 'Discover authorized saved Hosts and their exact targets, including Hosts with no projects. Check complete/failed before reporting no matches.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      execute: execute('remote-hosts'),
    }, {
      name: 'register_remote_project', label: 'Add remote project to this Hub',
      description: 'Add the user-requested existing remote directory to this Hub’s Remote Projects sidebar. Use the exact target from list_projects or list_remote_hosts. An entry in the remote Host’s own catalog is not a Hub sidebar reference. Success returns the saved Hub reference; created=false means it already existed. No new connection, file creation, or session.',
      parameters: { type: 'object', additionalProperties: false, required: ['target', 'path'], properties: {
        target: { ...executionTargetSchema, description: 'Exact hubId, hostId and instanceId from authorized remote discovery.' },
        path: { type: 'string', minLength: 1, maxLength: 4096, description: 'Existing absolute directory on the selected remote Host.' },
        label: { type: 'string', minLength: 1, maxLength: 80, description: 'Optional project display name.' },
      } },
      execute: execute('add-remote'),
    });
  }
  return tools;
}
