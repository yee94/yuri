import { runRemoteProjectOperation, validRemoteProjectInput } from '../gui-customization/projects-remote.ts';
import { fileTools, validHostFile } from '../remote-hosts/host-files.ts';
import { isDelegationEngine } from '../remote-delegation/types.ts';
import { imageMimes, maxImages, validImages } from '../remote-delegation/images.ts';
import type { ContactToolDefinition, ContactToolGroup } from './harness-types.ts';
import { executionTargetSchema } from './assign.ts';
import { TOOL_DOMAINS } from './progressive-tools.ts';

/** Dynamic payloads (tool arguments, SDK rows, injected ports) are validated at runtime. */
type Loose = any;

export function createYuriContactToolGroups(tools: ReadonlyArray<ContactToolDefinition>): ContactToolGroup[] {
  return [
    { id: 'yuri.projects', description: 'Register an existing local workspace or discover and add a project/multi-path workspace on an authorized saved Host to this Hub’s Remote Projects sidebar.', names: ['register_project', 'list_remote_hosts', 'list_remote_host_projects', 'register_remote_project'] },
    { id: 'yuri.assistants', description: 'Create or delete another Bot.', names: ['create_assistant', 'delete_assistant'] },
    { id: 'yuri.tasks', description: TOOL_DOMAINS['yuri.tasks'], names: ['schedule_task', 'update_scheduled_task', 'run_script', 'list_assistant_triggers', 'create_assistant_trigger', 'update_assistant_trigger', 'delete_assistant_trigger'] },
  ].map(({ id, description, names }: Loose) => ({ id, description, tools: tools.filter((tool: Loose) => names.includes(tool.name)) }))
    .filter((group: Loose) => group.tools.length > 0);
}

const result = (details: Loose, isError: Loose = false) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(details) }], details, isError, terminate: false,
});

/** Assistant-local business capability; never registered with OpenCode or its skills catalog. */
export function createYuriContactTools({ registerProject, remoteHostGateway, fleet, assistantID, model }: Loose = {}): ContactToolDefinition[] {
  const tools: ContactToolDefinition[] = [];
  if (fleet && typeof fleet.listFleet === 'function') {
    const caller = { parentKind: 'assistant' as const, parentId: String(assistantID ?? ''), model };
    const formatErr = (error: Loose, fallbackCode = 'fleet_operation_failed') => {
      const code = typeof error?.code === 'string' ? error.code : fallbackCode;
      const message = typeof error?.message === 'string' && error.message.trim() ? error.message : 'Fleet operation failed.';
      return result({ error: code, message, details: code.startsWith('delegation_model_') ? error.details : undefined }, true);
    };
    const schemas = {
      read: { description: 'Read UTF-8 text by line (offset starts at 1).', required: [], properties: { offset: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1 } } },
      write: { description: 'Create or overwrite a UTF-8 file, creating missing parent directories.', required: ['content'], properties: { content: { type: 'string' } } },
      edit: { description: 'Replace unique non-overlapping text blocks in one file.', required: ['edits'], properties: { edits: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', additionalProperties: false, required: ['oldText', 'newText'], properties: { oldText: { type: 'string', minLength: 1 }, newText: { type: 'string' } } } } } },
      grep: { description: 'Search a file or directory by regex or literal. Optional include is a filename glob.', required: ['pattern'], properties: { pattern: { type: 'string' }, include: { type: 'string' }, literal: { type: 'boolean' }, ignoreCase: { type: 'boolean' } } },
    };
    for (const tool of fileTools) {
      const schema = schemas[tool];
      tools.push({
        name: `host_${tool}`, label: `Host ${tool}`,
        description: `${schema.description} Requires a full-access host from fleet_list.`,
        parameters: {
          type: 'object', additionalProperties: false, required: ['host', 'path', ...schema.required],
          properties: { host: { type: 'string' }, path: { type: 'string' }, cwd: { type: 'string' }, ...schema.properties },
        },
        execute: async (_id, params, signal) => {
          signal?.throwIfAborted();
          if (!validHostFile(tool, params)) return result({ error: 'validation_error' }, true);
          try { return result(await fleet.fileOnHost(tool, params, caller, signal)); }
          catch (error) { signal?.throwIfAborted(); return formatErr(error); }
        },
      });
    }
    tools.push(
      {
        name: 'fleet_list',
        label: 'List connected machines',
        description: 'List this Hub machine ("self") and all connected/configured remote machines (SSH, Relay, Direct) with OS, arch, GPU, tags, description, agentAccess level, live state, and registered projects.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            host: { type: 'string', minLength: 1, maxLength: 256, description: 'Host ID, alias or exact name to discover its available terminals and models.' },
            directory: { type: 'string', minLength: 1, maxLength: 4096, description: 'Target directory for the specified host.' },
          },
        },
        execute: async (_id: Loose, params: Loose, signal: Loose) => {
          signal?.throwIfAborted();
          try {
            if (params?.directory !== undefined && (typeof params.host !== 'string' || !params.host.trim() || typeof params.directory !== 'string' || !params.directory.trim())) {
              return result({ error: 'validation_error', message: 'Specify a host and target directory.' }, true);
            }
            const data = await fleet.listFleet({
              ...(typeof params?.host === 'string' && params.host.trim() ? { host: params.host.trim() } : {}),
              ...(params?.directory !== undefined ? { directory: params.directory } : {}),
            });
            return result(data);
          } catch (error: Loose) {
            signal?.throwIfAborted();
            return formatErr(error);
          }
        },
      },
      {
        name: 'host_exec',
        label: 'Execute command on machine',
         description: 'Run a single non-interactive shell command on a machine with agentAccess="full" (works across local, SSH, Direct, and Relay). Use for quick checks (nvidia-smi, uname, docker ps, tests). If the target has agentAccess="delegate", use remote_delegate for the task.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['host', 'command'],
          properties: {
            host: { type: 'string', minLength: 1, maxLength: 256, description: 'Target machine: "self", hostId, alias, or exact name from fleet_list.' },
            command: { type: 'string', minLength: 1, maxLength: 8192, description: 'Shell command to execute.' },
            cwd: { type: 'string', minLength: 1, maxLength: 4096, description: 'Optional absolute working directory on that machine.' },
            timeoutMs: { type: 'number', minimum: 1000, maximum: 120000, description: 'Timeout in ms (default 30000).' },
          },
        },
        execute: async (_id: Loose, params: Loose, signal: Loose) => {
          signal?.throwIfAborted();
          if (typeof params?.host !== 'string' || !params.host.trim() || typeof params?.command !== 'string' || !params.command.trim()) {
            return result({ error: 'validation_error', message: 'host and command are required.' }, true);
          }
          try {
            const data = await fleet.execOnHost(
              {
                host: params.host.trim(),
                command: params.command,
                ...(typeof params.cwd === 'string' && params.cwd.trim() ? { cwd: params.cwd.trim() } : {}),
                ...(typeof params.timeoutMs === 'number' ? { timeoutMs: params.timeoutMs } : {}),
              },
              caller,
              signal,
            );
            return result(data);
          } catch (error: Loose) {
            signal?.throwIfAborted();
            return formatErr(error);
          }
        },
      },
      {
        name: 'remote_delegate',
        label: 'Delegate task to machine',
        description: 'Drive another machine as a subagent / A2A worker (coding-agent session or remote assistant). Defaults to async: returns delegationId immediately and wakes you automatically with the final report when complete. Pass delegationId to send a follow-up to the same remote worker.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['host', 'task'],
          properties: {
            host: { type: 'string', minLength: 1, maxLength: 256, description: 'Target machine: "self", hostId, alias, or exact name.' },
            task: { type: 'string', minLength: 1, maxLength: 32000, description: 'Clear task prompt and expected report for the remote agent.' },
            mode: { type: 'string', enum: ['coding-agent', 'assistant'], description: 'Target runtime mode. Defaults to "coding-agent".' },
            engine: { type: 'string', description: 'Coding-agent only. Choose an available terminal ID from fleet_list for this host and directory, including configured acp-* IDs. Omit model for the CLI default.' },
            images: { type: 'array', maxItems: maxImages, description: 'Explicit caller-supplied Base64 images only, 8 MiB total. No paths or URLs.',
              items: { type: 'object', additionalProperties: false, required: ['mime', 'data'], properties: {
                mime: { type: 'string', enum: [...imageMimes] }, data: { type: 'string', minLength: 1 },
              } } },
            directory: { type: 'string', minLength: 1, maxLength: 4096, description: 'Optional absolute working directory on the target machine.' },
            title: { type: 'string', minLength: 1, maxLength: 256, description: 'Optional title for the remote session.' },
            model: { type: 'string', minLength: 1, maxLength: 512, description: 'Use the full model key from fleet_list or, with a CLI engine, its exact native model ID including any prefix. Omit both to inherit host default or parent model.' },
            assistantId: { type: 'string', minLength: 1, maxLength: 256 },
            wait: { type: 'string', enum: ['async', 'sync'], description: '"async" (default) returns immediately and reports back on completion; "sync" waits for completion in this tool call.' },
            delegationId: { type: 'string', minLength: 1, maxLength: 256, description: 'Existing delegationId to continue the same remote subagent session.' },
            launchKey: { type: 'string', minLength: 1, maxLength: 256, description: 'Optional idempotency key for safe retries.' },
          },
        },
        execute: async (_id: Loose, params: Loose, signal: Loose) => {
          signal?.throwIfAborted();
          if (typeof params?.host !== 'string' || !params.host.trim() || typeof params?.task !== 'string' || !params.task.trim()) {
            return result({ error: 'validation_error', message: 'host and task are required.' }, true);
          }
          if (params.engine !== undefined && (!isDelegationEngine(params.engine) || params.mode === 'assistant')) {
            return result({ error: 'validation_error', message: 'Invalid coding-agent engine.' }, true);
          }
          if (params.images !== undefined && !validImages(params.images)) {
            return result({ error: 'validation_error', message: 'Invalid inline images.' }, true);
          }
          try {
            const data = await fleet.delegate(
              {
                host: params.host.trim(),
                task: params.task,
                ...(params.engine !== undefined ? { engine: params.engine } : {}),
                ...(params.images !== undefined ? { images: params.images } : {}),
                ...(params.assistantId ? { assistantId: params.assistantId } : {}),
                ...(params.mode === 'coding-agent' || params.mode === 'assistant' ? { mode: params.mode } : {}),
                ...(typeof params.directory === 'string' && params.directory.trim() ? { directory: params.directory.trim() } : {}),
                ...(typeof params.title === 'string' && params.title.trim() ? { title: params.title.trim() } : {}),
                ...(typeof params.model === 'string' && params.model.trim() ? { model: params.model.trim() } : {}),
                ...(params.wait === 'async' || params.wait === 'sync' ? { wait: params.wait } : {}),
                ...(typeof params.delegationId === 'string' && params.delegationId.trim() ? { delegationId: params.delegationId.trim() } : {}),
                ...(typeof params.launchKey === 'string' && params.launchKey.trim() ? { launchKey: params.launchKey.trim() } : {}),
              },
              caller,
              signal,
            );
            return result(data);
          } catch (error: Loose) {
            signal?.throwIfAborted();
            return formatErr(error);
          }
        },
      },
      {
        name: 'remote_delegation_status',
        label: 'Check remote delegation status',
        description: 'Inspect the status and report of a specific delegationId, or list recent remote delegations started by this assistant.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            delegationId: { type: 'string', minLength: 1, maxLength: 256, description: 'Optional delegationId to inspect.' },
            limit: { type: 'number', minimum: 1, maximum: 50, description: 'Max recent delegations to list when delegationId is omitted.' },
          },
        },
        execute: async (_id: Loose, params: Loose, signal: Loose) => {
          signal?.throwIfAborted();
          try {
            const data = await fleet.getStatus({
              ...(typeof params?.delegationId === 'string' && params.delegationId.trim() ? { delegationId: params.delegationId.trim() } : {}),
              parentId: caller.parentId,
              ...(typeof params?.limit === 'number' ? { limit: params.limit } : {}),
            }, caller);
            return result(data);
          } catch (error: Loose) {
            signal?.throwIfAborted();
            return formatErr(error);
          }
        },
      },
      {
        name: 'remote_delegation_cancel',
        label: 'Cancel remote delegation',
        description: 'Stop a running remote delegated subagent task with idempotent remote cancellation.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['delegationId'],
          properties: {
            delegationId: { type: 'string', minLength: 1, maxLength: 256, description: 'Delegation ID to cancel.' },
          },
        },
        execute: async (_id: Loose, params: Loose, signal: Loose) => {
          signal?.throwIfAborted();
          if (typeof params?.delegationId !== 'string' || !params.delegationId.trim()) {
            return result({ error: 'validation_error', message: 'delegationId is required.' }, true);
          }
          try {
            const data = await fleet.cancel(params.delegationId.trim(), caller);
            return result(data);
          } catch (error: Loose) {
            signal?.throwIfAborted();
            return formatErr(error);
          }
        },
      },
    );
  }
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
        const value = await runRemoteProjectOperation(remoteHostGateway, operation, input, signal) as Loose;
        if (operation === 'remote-hosts' || operation === 'remote-host-projects') return result(value);
        const { project, created, target } = value;
        return result({
          project: {
            id: project.id,
            path: project.path,
            ...(Array.isArray(project.paths) ? { paths: project.paths } : {}),
            ...(project.remoteProjectId ? { remoteProjectId: project.remoteProjectId } : {}),
            ...(project.label ? { label: project.label } : {}),
          },
          created,
          target,
        });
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
      name: 'list_remote_host_projects', label: 'List projects on a remote host',
      description: 'List existing single-directory projects and multi-path workspaces already registered on an authorized remote Host (with remoteProjectId, path, paths, label, alreadyAdded). Always call this before register_remote_project when attaching an existing remote project or workspace.',
      parameters: { type: 'object', additionalProperties: false, required: ['target'], properties: {
        target: { ...executionTargetSchema, description: 'Exact hubId, hostId and instanceId from list_remote_hosts.' },
      } },
      execute: execute('remote-host-projects'),
    }, {
      name: 'register_remote_project', label: 'Add remote project to this Hub',
      description: 'Add a remote project or multi-path workspace to this Hub’s Remote Projects sidebar. Prefer passing remoteProjectId from list_remote_host_projects to attach an existing remote project/workspace without creating duplicates. Otherwise supply path (single directory) or paths + label (new multi-path workspace). Use the exact target from list_projects or list_remote_hosts. Success returns the saved Hub reference; created=false means it already existed.',
      parameters: { type: 'object', additionalProperties: false, required: ['target'], properties: {
        target: { ...executionTargetSchema, description: 'Exact hubId, hostId and instanceId from authorized remote discovery.' },
        remoteProjectId: { type: 'string', minLength: 1, maxLength: 512, description: 'Existing remote project or ws_* workspace ID from list_remote_host_projects (preferred).' },
        path: { type: 'string', minLength: 1, maxLength: 4096, description: 'Existing absolute directory on the selected remote Host (for a single-path project).' },
        paths: { type: 'array', minItems: 1, maxItems: 24, items: { type: 'string', minLength: 1, maxLength: 4096 }, description: '1..24 existing absolute directories on the remote Host to create a multi-path workspace (requires label).' },
        primaryPath: { type: 'string', minLength: 1, maxLength: 4096, description: 'Optional primary directory from paths.' },
        label: { type: 'string', minLength: 1, maxLength: 80, description: 'Project or workspace display name (required when paths is provided).' },
      } },
      execute: execute('add-remote'),
    });
  }
  return tools;
}
