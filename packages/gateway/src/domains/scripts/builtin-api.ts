import type { ScriptApiMethod } from './api-registry.ts';

type Declaration = [signature: string, description: string, remote?: true];

const builtin = (namespace: string, methods: Declaration[]): ScriptApiMethod[] => methods.map(([signature, description, remote]) => ({
  name: `yuri.${namespace}.${signature.slice(0, signature.indexOf('('))}`,
  signature, description, remote: remote ?? false, source: 'builtin',
}));

export const builtinScriptApi = [
  ...builtin('projects', [
    ['list({ target?, query? }?)', 'List registered projects.', true],
    ['add({ path | paths, primaryPath?, label?, target? })', 'Register a project directory.', true],
    ['update(projectId, { label?, paths?, addPath?, removePath?, primaryPath? })', 'Update a registered project.'],
    ['remove(projectId)', 'Remove a project registration.'],
  ]),
  ...builtin('sessions', [
    ['list({ project?, directory?, query?, status?, settled?, limit?, cursor?, target? }?)', 'List visible sessions.', true],
    ['active({ directory?, target? }?)', 'List running sessions.', true],
    ['read(sessionID, { limit?, before?, target? }?)', 'Read a page of session messages.', true],
    ['changes(sessionID, { target? }?)', 'Read session file changes.', true],
    ['create({ project | directory, prompt?, title?, model?, agent?, variant?, branch?, reuse?, reuseFallback?, reportTo?, wait?, failOnError?, visible?, target? })', 'Create or reuse a session and optionally send a prompt. Sessions are hidden from the outer session list and task view by default; pass visible: true to show them. Throws session_failed when wait is true and the session fails.', true],
    ['prompt(sessionID, text, { wait?, failOnError?, target?, model?, agent? }?)', 'Send a prompt to a session. Throws session_failed when wait is true and the session fails.', true],
    ['command(sessionID, { name, arguments? }, { wait?, failOnError?, target? }?)', 'Run a session command. Throws session_failed when wait is true and the command fails.', true],
    ['wait(sessionID, { failOnError?, target? }?)', 'Wait for a session to settle. Throws session_failed if the session fails.', true],
    ['stop(sessionID, { target? }?)', 'Stop a running session.', true],
    ['fork(sessionID, { messageID?, target? }?)', 'Fork a session.', true],
    ['update(sessionID, { title?, pinned?, target? })', 'Update a session title or pinned state.', true],
    ['archive(sessionID, { target? }?)', 'Archive a session.', true],
    ['unarchive(sessionID, { target? }?)', 'Restore an archived session.', true],
    ['settle(sessionID, { target? }?)', 'Mark a session as handled.', true],
    ['unsettle(sessionID, { target? }?)', 'Clear a session’s handled state.', true],
    ['remove(sessionID, { target? }?)', 'Permanently delete a session.', true],
    ['import({ directory, messages | events, title?, source?, sourceId?, registerProject? }, { target? }?)', 'Import conversation history.', true],
    ['watch(sessionID, assistant, { target? }?)', 'Have an assistant watch a session.', true],
    ['watchProject(projectId, assistant, { enabled, instructions?, qaModel?, fixerModel? })', 'Configure assistant review for a project.'],
  ]),
  ...builtin('assistants', [
    ['list()', 'List assistants.'], ['get(assistant)', 'Read assistant settings.'],
    ['create({ name, model?, defaultPrompt? })', 'Create an assistant.'],
    ['update(assistant, { name?, defaultPrompt?, model?, agent?, variant?, mode?, workspacePath?, pinned? })', 'Update assistant settings.'],
    ['remove(assistant)', 'Remove an assistant.'],
    ['send(assistant, message, { wait? }?)', 'Send a message to an assistant.'],
    ['resetMemory(assistant)', 'Reset assistant memory.'], ['clearHistory(assistant)', 'Clear assistant conversation history.'],
    ['searchMemory(assistant, { query?, from?, to?, limit?, cursor? }?)', 'Search assistant memory.'],
    ['readMemory(assistant, messageID, { offset?, maxChars? }?)', 'Read an assistant memory entry.'],
  ]),
  ...builtin('tasks', [
    ['list({ project?, query? }?)', 'List saved tasks.'], ['get(taskId)', 'Read a saved task.'],
    ['create({ name, schedule, script | execution, project?, enabled? })', 'Create a task.'],
    ['update(taskId, { name?, schedule?, script | execution, enabled? })', 'Update a saved task.'],
    ['pause(taskId)', 'Pause a task.'], ['resume(taskId)', 'Resume a task.'], ['remove(taskId)', 'Remove a task.'],
    ['runNow(taskId)', 'Run a saved task now.'], ['runs({ taskId?, limit?, cursor? }?)', 'List task runs.'],
  ]),
  ...builtin('triggers', [
    ['list(assistant)', 'List an assistant’s Code Mode event triggers.'],
    ['get(assistant, triggerId)', 'Read one assistant trigger.'],
    ['create(assistant, { name, kind?, config?, source, enabled?, once?, overlap? })', 'Create an assistant event trigger.'],
    ['update(assistant, triggerId, patch)', 'Update an assistant trigger.'],
    ['remove(assistant, triggerId)', 'Delete an assistant trigger.'],
    ['runs(assistant, triggerId, { limit? }?)', 'List recent runs of an assistant trigger.'],
  ]),
  ...builtin('models', [
    ['list({ target?, directory? }?)', 'List connected models and preferences.', true],
    ['match(query, { target? }?)', 'Fuzzy-match the best available model by keywords (string or fallback array), e.g. "auto deepseek flash".', true],
    ['pick(candidates, { target? }?)', 'Select the first available model from exact "provider/model" candidates.', true],
  ]),
  ...builtin('hosts', [['list()', 'List authorized machines.']]),
  ...builtin('fleet', [
    ['list({ host?, directory? }?)', 'List accessible Fleet machines. Specify host and optional directory to discover target engines and models.', true],
    ['exec({ host, command, cwd?, timeoutMs?, maxOutputBytes? })', 'Run a command on a full-access machine.', true],
    ['read({ host, path, cwd?, offset?, limit? })', 'Read text on a full-access machine. Lines start at 1.', true],
    ['write({ host, path, cwd?, content })', 'Create or overwrite a UTF-8 file on a full-access machine.', true],
    ['edit({ host, path, cwd?, edits: [{ oldText, newText }] })', 'Replace unique, non-overlapping text on a full-access machine.', true],
    ['grep({ host, path, cwd?, pattern, include?, literal?, ignoreCase? })', 'Search a file or directory on a full-access machine. Returns text and truncated.', true],
    ['delegate({ host, task, mode?, engine?, images?, directory?, title?, model?, assistantId?, wait?, delegationId?, launchKey? })', 'Defaults to sync. Select an available CLI engine from fleet.list and omit model for its default, or use the full model key. Without either use host default then parent model. Assistant mode uses its own model. Pass up to 8 caller-supplied {mime,data} images (Base64, 8 MiB total). Read output locators in report.artifacts.', true],
    ['status({ delegationId?, limit? }?)', 'Read one or list recent delegations owned by this script caller.'],
    ['cancel(delegationId)', 'Cancel a delegation owned by this script caller.', true],
  ]),
  ...builtin('git', [
    ['status({ project | directory, target? })', 'Read repository status.', true],
    ['diff({ project | directory, path, staged?, context?, target? })', 'Read file diff.', true],
    ['diffSummary({ project | directory, staged?, target? })', 'Read repository diff summary.', true],
  ]),
  ...builtin('github.issues', [
    ['list({ project | directory, page?, target? })', 'List open issues in a project repository.', true],
    ['get({ project | directory, number, target? })', 'Read a repository issue.', true],
    ['comments({ project | directory, number, target? })', 'Read an issue’s comments.', true],
  ]),
  ...builtin('github.pulls', [['list({ project | directory, page?, target? })', 'List open pull requests.', true]]),
  ...builtin('web', [
    ['search(query, { providerID?, limit?, target?, directory? }?)', 'Search the web.', true],
    ['providers({ target?, directory? }?)', 'List web search providers.', true],
  ]),
  ...builtin('opencode', [
    ['list(resource, { query?, limit?, offset?, target?, directory? }?)', 'List capabilities configured in OpenCode.', true],
    ['readSkill(id, { offset?, maxChars?, target?, directory? }?)', 'Read an OpenCode skill.', true],
  ]),
  ...builtin('links', [
    ['session(sessionID, { directory? }?)', 'Build a session deep link.'],
    ['newSession({ directory?, prompt?, project?, agent?, model? }?)', 'Build a new-session deep link.'],
    ['project(dirOrOpts)', 'Build a project deep link.'],
    ['host(hostId)', 'Build a host deep link.'], ['settings(section)', 'Build a settings deep link.'],
  ]),
];
