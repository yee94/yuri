import { settingsEngineFixtureScope } from './settings-engine-fixture-scope.js';
import { fixtureRequest } from './new-session-request.js';
/** Scheduled-task native engine fixture; never loaded by the production Host. */
export function createHost({ unpinned = false } = {}) {
  const scope = settingsEngineFixtureScope('schedule-host');
  let retryID;
  let requests = 0, toggles = 0, runs = 0, deletes = 0, auditReads = 0, scriptApiReads = 0;
  const makeTask = (id, name, enabled) => ({
    id, name, enabled,
    schedule: { kind: 'daily', times: ['09:00'], timezone: 'UTC' },
    execution: { kind: 'script', source: 'return "Inspect native scheduled task history";' },
    ...(id === 'daily' ? { missingDependencies: [{ kind: 'plugin', pluginId: 'team.tools', tool: 'read' }] } : {}),
    state: { lastStatus: 'success', lastRunAt: 1700000000000, nextRunAt: Date.now() + 7200000 },
  });
  let tasks = [makeTask('daily', 'Native daily schedule', true), makeTask('paused', 'Native paused schedule', false)];
  const run = id => ({ id, projectId: 'project', taskId: 'daily', taskName: `Native history ${id}`, trigger: 'manual', status: 'success', sessionId: `session-${id}`, directory: '/workspace/recorded-worktree', error: null, startedAt: 1700000000000, finishedAt: 1700000005000, durationMs: 5000 });
  return { call(name, input) {
    if (name === 'connection.list') return scope.connection(input);
    if (name === 'settings.fixture.scope') return scope.control(input);
    if (name === 'settings.fixture.scopeAudit') return scope.audit(input);
    if (name !== 'runtime.request') throw new Error(`Unexpected native call: ${name}`);
    scope.admit(input);
    const route = fixtureRequest(input), { path, method, params } = route, { body } = input;
    if ((method === 'GET' || method === 'DELETE') && body !== undefined) throw new Error('Unexpected scheduled fixture body');
    if (path === '/fixture/schedules/audit') { route.expect('GET'); return { status: 200, body: { requests, toggles, runs, deletes, scriptApiReads, auditReads: ++auditReads } }; }
    requests++;
    if (path === '/api/config/settings') { route.expect('GET'); return { status: 200, body: {} }; }
    if (path === '/api/yuri/scripts/api') {
      route.expect('GET'); scriptApiReads++;
      return { status: 200, body: { methods: [{ name: 'yuri.plugins.demo.readItem', signature: 'readItem(input)', description: 'Read one item.' }] } };
    }
    if (path === '/api/yuri/assistants/snapshot') {
      route.expect('GET');
      return { status: 200, body: { enabled: true, revision: 2, assistants: [
        { id: 'other', name: 'Other', revision: 1 },
        { id: 'pinned', name: 'Morning Bot', revision: 1, pinnedAt: unpinned ? null : 5, effectiveWorkspacePath: '/morning' },
        { id: 'recent', name: 'Recent Bot', revision: 1, latestMessagePreview: { text: 'Hello', createdAt: 9 } },
      ] } };
    }
    if (path === `/api/yuri/assistants/${unpinned ? 'recent' : 'pinned'}/messages`) {
      route.expect('POST');
      const content = body.parts[0].text;
      if (!body.messageID) throw new Error('Missing message ID');
      if (content.endsWith('改成每天早上八点')) {
        const [request, ref] = content.split('\n');
        const target = JSON.parse(ref);
        if (request !== 'Please update the existing scheduled task “Native daily schedule”.' || target.taskID !== 'daily' || target.projectID !== 'project') throw new Error('Wrong edit target');
      } else if (!content.startsWith('Please create a scheduled task for me.\n')) throw new Error('Missing creation request');
      if (content.endsWith('每天早上助手给我打招呼')) {
        if (!retryID) { retryID = body.messageID; return { status: 503, body: { error: 'offline' } }; }
        if (retryID !== body.messageID) throw new Error('Duplicate request');
      }
      return { status: 200, body: { admitted: true, messageID: body.messageID } };
    }
    if (path === '/api/yuri/scripts/run') {
      route.expect('POST');
      if (!body?.source?.includes('yuri.models.match') || !body.source.includes('wait: true') || body.source.includes("status === 'failed'") || body.source.includes('@default')) throw new Error('Unexpected script template');
      return { status: 200, body: { run: { ...run('test'), projectId: '', taskId: '', trigger: 'adhoc', sessionId: null, directory: null, caller: { kind: 'user' }, sourceSnapshot: body.source, result: 'Dry run result', logs: '[info] test log', trace: [] } } };
    }
    if (path === '/api/yuri/scheduled-tasks') { route.expect('GET'); return { status: 200, body: { tasks: tasks.map(task => ({ projectId: 'project', task })), failedProjectIds: [] } }; }
    if (path === '/api/yuri/scripts/runs/older') {
      route.expect('GET');
      return { status: 200, body: { run: {
        ...run('older'), caller: { kind: 'user' }, logs: 'Script detail log\n[warn] delayed response',
        result: { outputSummary: '## Daily report\n\n**2** new items', sessionID: 'session-older' },
        sourceSnapshot: 'await yuri.sessions.create({ project: "project" });',
        trace: [
          { seq: 1, line: 2, name: 'sessions.create', args: '[{"project":"project"}]', ok: true, startedAt: 1700000000000, durationMs: 13, result: '{"reused":true,"sessionID":"session-older","directory":"/workspace/recorded-worktree"}' },
          { seq: 2, line: 11, name: 'sessions.prompt', args: JSON.stringify(['session-older', 'Long instruction '.repeat(150)]), ok: true, startedAt: 1700000000013, durationMs: 4900, result: '{"status":"idle"}' },
          { seq: 3, line: 15, name: 'assistants.send', args: JSON.stringify(['pinned', 'Say hi to user']), ok: true, startedAt: 1700000004913, durationMs: 85, result: '{"replied":true,"text":"Hi there!"}' },
        ],
      } } };
    }
    if (path === '/api/yuri/scheduled-task-runs') {
      route.expect('GET', ['limit', 'before', 'projectId', 'taskId'], ['limit']);
      if (params.get('limit') !== '20' || params.has('before') && params.get('before') !== 'opaque+/='
        || params.has('projectId') !== params.has('taskId') || params.has('projectId') && (params.get('projectId') !== 'project' || params.get('taskId') !== 'daily')) throw new Error('Invalid scheduled history scope/cursor');
      const older = params.has('before');
      return { status: 200, body: { runs: [older ? { ...run('older'), caller: { kind: 'user' } } : run('newest')], nextCursor: older ? null : 'opaque+/=', complete: older } };
    }
    if (path === '/api/projects/project/scheduled-tasks' && method === 'PATCH') {
      route.expect('PATCH');
      if (!body || Object.keys(body).join(',') !== 'task' || !body.task || Object.keys(body.task).sort().join(',') !== 'enabled,id'
        || body.task.id !== 'daily' || typeof body.task.enabled !== 'boolean' || !tasks.some(task => task.id === body.task.id && task.enabled !== body.task.enabled)) throw new Error('Invalid scheduled toggle payload');
      toggles++;
      tasks = tasks.map(task => task.id === body.task.id ? { ...task, enabled: body.task.enabled } : task);
      return { status: 200, body: { tasks, task: tasks.find(task => task.id === body.task.id), schedulerSynced: true } };
    }
    if (path === '/api/projects/project/scheduled-tasks/daily/run' && method === 'POST') {
      route.expect('POST'); if (body !== undefined || !tasks.some(task => task.id === 'daily' && task.enabled)) throw new Error('Invalid scheduled run payload');
      runs++; return { status: 200, body: { ok: true, task: tasks.find(task => task.id === 'daily'), sessionId: 'newly-started' } };
    }
    if (path === '/api/projects/project/scheduled-tasks/daily' && method === 'DELETE') {
      route.expect('DELETE'); if (!tasks.some(task => task.id === 'daily')) throw new Error('Repeated scheduled deletion'); deletes++;
      tasks = tasks.filter(task => task.id !== 'daily');
      return { status: 200, body: { tasks, schedulerSynced: true } };
    }
    throw new Error(`Unexpected scheduled request: ${method} ${path}`);
  } };
}
