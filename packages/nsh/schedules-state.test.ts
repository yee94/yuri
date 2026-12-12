import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, Row } from './model';

const harness = vi.hoisted(() => {
  const signal = <T>(initial: T) => { let value = initial; return Object.assign(() => value, { set: (next: T) => { value = next; } }); };
  return {
    signal, cleanups: [] as Array<() => void>, request: vi.fn(),
    app: { connection: signal<Connection | null>(null), tasks: signal<Row[]>([]), projects: signal([{ id: 'p /', name: 'Project', path: '/workspace/project' }]) },
  };
});
vi.mock('nsh', () => ({
  signal: harness.signal, cleanup: (work: () => void) => harness.cleanups.push(work),
  batch: <T>(work: () => T) => work(), untracked: <T>(work: () => T) => work(), lifecycle: () => 'active',
  effect: (work: () => unknown) => { const stop = work(); if (typeof stop === 'function') harness.cleanups.push(stop as () => void); },
  Storage: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
  host: {
    available: () => true,
    on: () => () => {},
    call: async (name: string, input: Row) => {
      if (name === 'connection.list') return {
        selected: 'host', connections: [{ id: 'host', url: 'https://fixture.example', authorizationID: 'fixture-authorization' }],
        runtimeScope: { hostID: 'host', lease: 'fixture-lease' },
      };
      if (name !== 'runtime.request') throw new Error(`unexpected_native_call:${name}`);
      expect(input.expectedHost).toEqual({ hostID: 'host', lease: 'fixture-lease' });
      const body = await (input.method === 'GET' ? harness.request(input.path) : harness.request(input.path, input.method, input.body));
      return { status: 200, body };
    },
  },
}));
vi.mock('./i18n', () => ({ t: (key: string) => key }));
vi.mock('./confirm-dialog', () => ({ showNativeConfirm: vi.fn() }));
const deferred = () => { let resolve!: (value: unknown) => void; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const task = (id = 't /', projectId = 'p /', enabled = true) => ({ projectId, task: { id, name: id, enabled, schedule: { kind: 'daily', time: '09:00' }, execution: { prompt: 'Review', providerID: 'test', modelID: 'test' }, state: {} } });
const run = (id = 'newest') => ({ id, projectId: 'p /', taskId: 't /', taskName: 'Daily', trigger: 'manual', status: 'success', sessionId: 'session', directory: '/old-worktree', error: null, startedAt: 1000, finishedAt: 2000, durationMs: 1000 });
it('describes assistant, session, plugin, model, github and truncated trace entries for at-a-glance cards', async () => {
  const { describeRunTrace } = await import('./schedules-script');
  const data = {
    ...run(),
    trigger: 'manual' as const,
    status: 'success' as const,
    trace: [
      { seq: 1, line: 1, name: 'models.match', ok: true, args: '["auto deepseek flash"]', result: '{"providerID":"magpie","modelID":"auto-deepseek-flash"}', startedAt: 1000, durationMs: 12 },
      { seq: 2, line: 2, name: 'sessions.create', ok: true, args: '[{"project":"p /","prompt":"Check CI logs","model":{"providerID":"magpie","modelID":"auto-deepseek-flash"}}]', result: '{"sessionID":"ses_1","directory":"/workspace/project","reused":false,"status":"idle","outputSummary":"All tests green"}', startedAt: 1012, durationMs: 420 },
      { seq: 3, line: 3, name: 'sessions.prompt', ok: true, args: '["ses_1","Follow up very long prompt without closing quote', result: '{"status":"idle"}', startedAt: 1432, durationMs: 120 },
      { seq: 4, line: 4, name: 'assistants.send', ok: true, args: '["ast_1","Say hi every morning"]', result: '{"replied":true,"text":"Hi there!"}', startedAt: 1552, durationMs: 80 },
      { seq: 5, line: 5, name: 'assistants.send', ok: true, args: '["ast_1","Background check"]', result: '{"replied":false}', startedAt: 1632, durationMs: 60 },
      { seq: 6, line: 6, name: 'plugins.wecom.send', ok: true, args: '[{"chatId":"ops","text":"CI fixed"}]', result: '[redacted]', startedAt: 1692, durationMs: 45 },
      { seq: 7, line: 7, name: 'github.issues.list', ok: true, args: '[{"project":"p /"}]', result: '{"items":[{"title":"Fix startup crash"},{"title":"Add docs"}]}', startedAt: 1737, durationMs: 90 },
    ],
  };
  const steps = describeRunTrace(data, {
    projects: [{ id: 'p /', name: 'Yuri Repo', path: '/workspace/project' }],
    assistants: [{ id: 'ast_1', name: 'Morning Bot', effectiveWorkspacePath: '/bot' }],
  });
  expect(steps[0]?.summary).toMatchObject({ kind: 'model', icon: 'sparkling', target: 'auto-deepseek-flash' });
  expect(steps[0]?.summary.details[0]?.value).toBe('auto deepseek flash → magpie/auto-deepseek-flash');
  expect(steps[1]?.summary).toMatchObject({ kind: 'session', icon: 'chat-new', target: 'Yuri Repo', meta: 'magpie/auto-deepseek-flash' });
  expect(steps[1]?.summary.details.map(d => d.value)).toEqual(['Check CI logs', 'All tests green']);
  expect(steps[1]?.summary.action?.target).toMatchObject({ kind: 'session', id: 'ses_1', directory: '/workspace/project' });
  expect(steps[2]?.summary).toMatchObject({ kind: 'session', target: 'Yuri Repo' });
  expect(steps[2]?.summary.details[0]?.value).toBe('Follow up very long prompt without closing quote…');
  expect(steps[2]?.summary.action).toBeUndefined();
  expect(steps[3]?.summary).toMatchObject({ kind: 'assistant', icon: 'ai-agent', target: 'Morning Bot' });
  expect(steps[3]?.summary.details.map(d => d.value)).toEqual(['Say hi every morning', 'Hi there!']);
  expect(steps[3]?.summary.action?.target).toEqual({ kind: 'assistant', id: 'ast_1', title: 'Morning Bot', directory: '/bot' });
  expect(steps[4]?.summary.details[1]?.value).toBe('sessions.scheduledTasks.script.run.outcome.silent');
  expect(steps[5]?.summary).toMatchObject({ kind: 'plugin', icon: 'plug', target: 'wecom · send' });
  expect(steps[5]?.summary.details.map(d => d.value)).toEqual(['text: CI fixed · chatId: ops', 'sessions.scheduledTasks.script.run.outcome.redacted']);
  expect(steps[6]?.summary).toMatchObject({ kind: 'github', icon: 'github', target: 'Yuri Repo' });
  expect(steps[6]?.summary.details[0]?.value).toContain('Fix startup crash');
});

it('plots concurrent calls on the same clock and omits bars when legacy timestamps are missing', async () => {
  const { runTimeline } = await import('./schedules-script');
  const first = { seq: 1, line: 1, name: 'sessions.create', ok: true, args: '[]', startedAt: 1100, durationMs: 500 };
  const second = { ...first, seq: 2, startedAt: 1200, durationMs: 300 };
  const data = { ...run(), trigger: 'manual' as const, status: 'success' as const };
  expect(runTimeline({ ...data, trace: [first, second] }).map(step => step.bar)).toEqual([
    { left: '10%', width: '50%' }, { left: '20%', width: '30%' },
  ]);
  expect(runTimeline({ ...data, trace: [{ ...first, startedAt: NaN }] })[0]?.bar).toBeNull();
});

beforeEach(async () => {
  vi.resetModules(); harness.request.mockReset(); harness.cleanups = [];
  const state = await import('./state');
  await state.loadConnections();
  harness.app = state.app;
  harness.app.tasks.set([task()]);
  harness.app.projects.set([{ id: 'p /', name: 'Project', path: '/workspace/project' }]);
});
afterEach(() => { harness.cleanups.forEach(stop => stop()); });

describe('scheduled task catalog native authority', () => {
  it('opens a global task by the full identity and scopes its mutation to the empty project', async () => {
    const { createScheduledCatalog, findScheduledTask } = await import('./schedules-state');
    const global = { projectId: '', task: { ...task().task, execution: { kind: 'script', source: 'return 1' } } };
    const catalog = createScheduledCatalog();
    harness.request.mockResolvedValueOnce({ tasks: [task(), global], failedProjectIds: [] });
    await catalog.load();
    expect(findScheduledTask({ projectId: '', taskId: 't /' })).toEqual(global);
    harness.request.mockResolvedValueOnce({ tasks: [{ ...global.task, enabled: false }] });
    await catalog.mutate(global, 'toggle');
    expect(harness.request).toHaveBeenLastCalledWith('/api/yuri/scheduled-tasks/t%20%2F?projectId=', 'PATCH', { task: { id: 't /', enabled: false } });
    expect(harness.app.tasks().find(row => row.projectId === 'p /')).toEqual(task());
  });

  it('shares an in-flight catalog read between list and detail', async () => {
    const { createScheduledCatalog } = await import('./schedules-state');
    const pending = deferred();
    harness.request.mockReturnValueOnce(pending.promise);
    const reads = [createScheduledCatalog().revalidate(), createScheduledCatalog().revalidate()];
    pending.resolve({ tasks: [task('live')], failedProjectIds: [] });
    await Promise.all(reads);
    expect(harness.request).toHaveBeenCalledTimes(1);
    expect(harness.app.tasks()).toEqual([task('live')]);
  });
  it('uses the Web enabled-first/name order without mutating authority or ordering by task id', async () => {
    const { sortScheduledTasks } = await import('./schedules-state');
    const source = [task('z', 'p /', false), task('later-id'), task('earlier-id')];
    source[1]!.task.name = 'Alpha'; source[2]!.task.name = 'Zulu'; source[0]!.task.name = 'A paused';
    expect(sortScheduledTasks(source).map(row => row.task)).toEqual([source[1]!.task, source[2]!.task, source[0]!.task]);
    expect(source.map(row => row.task.id)).toEqual(['z', 'later-id', 'earlier-id']);
  });
  it('preserves failed projects and replaces complete projects including authoritative empty', async () => {
    const { createScheduledCatalog } = await import('./schedules-state');
    harness.app.tasks.set([task(), task('other', 'failed')]);
    const catalog = createScheduledCatalog();
    harness.request.mockResolvedValueOnce({ tasks: [], failedProjectIds: ['failed'] });
    await catalog.load(); expect(harness.app.tasks()).toEqual([task('other', 'failed')]); expect(catalog.partial()).toEqual(['failed']);
    harness.request.mockResolvedValueOnce({ tasks: [], failedProjectIds: [] });
    await catalog.load(); expect(harness.app.tasks()).toEqual([]); expect(catalog.loaded()).toBe(true);
  });
  it('does not turn malformed response or refresh failure into an empty catalog', async () => {
    const { createScheduledCatalog } = await import('./schedules-state'); const catalog = createScheduledCatalog();
    for (const value of [{ tasks: null }, { tasks: [{}] }, { tasks: [], failedProjectIds: [1] }]) {
      harness.request.mockResolvedValueOnce(value); await catalog.load(); expect(harness.app.tasks()).toEqual([task()]); expect(catalog.error()).not.toBe('');
    }
    harness.request.mockRejectedValueOnce(new Error('offline')); await catalog.load(); expect(catalog.error()).toBe('offline'); expect(harness.app.tasks()).toEqual([task()]);
  });
  it('rejects logical failure and duplicate identities without destroying known tasks', async () => {
    const { createScheduledCatalog } = await import('./schedules-state'); const catalog = createScheduledCatalog();
    for (const response of [{ ok: false, tasks: [] }, { failed: true, tasks: [] }, { tasks: [task(), task()] }]) {
      harness.request.mockResolvedValueOnce(response); await catalog.load();
      expect(harness.app.tasks()).toEqual([task()]); expect(catalog.error()).not.toBe('');
    }
  });
  it('keeps one prior failed-project snapshot even when the response includes incomplete rows for it', async () => {
    const { createScheduledCatalog } = await import('./schedules-state'); const catalog = createScheduledCatalog();
    harness.app.tasks.set([task(), task('prior', 'failed')]);
    harness.request.mockResolvedValueOnce({ tasks: [task('fresh'), task('incomplete', 'failed')], failedProjectIds: ['failed'] });
    await catalog.load(); expect(harness.app.tasks()).toEqual([task('fresh'), task('prior', 'failed')]);
  });
  it('uses a minimal PATCH envelope and preserves committed writes with scheduler sync failure', async () => {
    const { createScheduledCatalog } = await import('./schedules-state'); const catalog = createScheduledCatalog();
    harness.request.mockResolvedValueOnce({ tasks: [task('t /', 'p /', false).task], schedulerSynced: false });
    await catalog.mutate(task(), 'toggle');
    expect(harness.request).toHaveBeenCalledWith('/api/projects/p%20%2F/scheduled-tasks', 'PATCH', { task: { id: 't /', enabled: false } });
    expect(harness.app.tasks()).toEqual([task('t /', 'p /', false)]); expect(catalog.error()).toBe(''); expect(catalog.notice()).toContain('saved'); expect(catalog.notice()).toContain('error');
  });
  it('deletes only its project after confirmation response and leaves other projects intact', async () => {
    const { createScheduledCatalog } = await import('./schedules-state'); const catalog = createScheduledCatalog();
    harness.app.tasks.set([task(), task('other', 'second')]); harness.request.mockResolvedValueOnce({ tasks: [], schedulerSynced: true });
    await catalog.mutate(task(), 'delete'); expect(harness.app.tasks()).toEqual([task('other', 'second')]);
    expect(harness.request).toHaveBeenCalledWith('/api/projects/p%20%2F/scheduled-tasks/t%20%2F', 'DELETE', undefined);
  });
  it('returns new sessions with captured project directory rather than guessing from task fields', async () => {
    const { createScheduledCatalog } = await import('./schedules-state'); const catalog = createScheduledCatalog();
    harness.request.mockResolvedValueOnce({ ok: true, task: task().task, sessionId: 'new-session' });
    expect(await catalog.mutate(task(), 'run')).toEqual({ kind: 'session', id: 'new-session', title: 't /', directory: '/workspace/project' });
    expect(harness.request).toHaveBeenCalledWith('/api/projects/p%20%2F/scheduled-tasks/t%20%2F/run', 'POST', undefined);
  });
  it('preserves state after failed or malformed mutations', async () => {
    const { createScheduledCatalog } = await import('./schedules-state'); const catalog = createScheduledCatalog();
    harness.request.mockRejectedValueOnce(new Error('conflict')); await catalog.mutate(task(), 'toggle');
    expect(catalog.error()).toBe('conflict'); expect(harness.app.tasks()).toEqual([task()]); expect(catalog.busy(task())).toBe(false);
    harness.request.mockResolvedValueOnce({ tasks: null }); await catalog.mutate(task(), 'delete'); expect(harness.app.tasks()).toEqual([task()]);
    harness.request.mockResolvedValueOnce({ ok: true, task: { id: 'wrong' } }); expect(await catalog.mutate(task(), 'run')).toBeUndefined(); expect(harness.app.tasks()).toEqual([task()]);
  });
  it('retains prior authority after an unknown write result and refreshes without replaying the mutation', async () => {
    const { createScheduledCatalog } = await import('./schedules-state'); const catalog = createScheduledCatalog();
    harness.request.mockRejectedValueOnce(new Error('response_lost'));
    await catalog.mutate(task(), 'toggle');
    expect(harness.app.tasks()).toEqual([task()]); expect(catalog.error()).toBe('response_lost'); expect(catalog.notice()).toBe('');
    harness.request.mockResolvedValueOnce({ tasks: [task('t /', 'p /', false)], failedProjectIds: [] });
    await catalog.load();
    expect(harness.app.tasks()).toEqual([task('t /', 'p /', false)]);
    expect(harness.request.mock.calls).toEqual([
      ['/api/projects/p%20%2F/scheduled-tasks', 'PATCH', { task: { id: 't /', enabled: false } }],
      ['/api/yuri/scheduled-tasks'],
    ]);
  });
  it('revokes an in-flight catalog write when explicitly disposed', async () => {
    const { createScheduledCatalog } = await import('./schedules-state'); const catalog = createScheduledCatalog(), pending = deferred();
    harness.request.mockReturnValueOnce(pending.promise); const write = catalog.mutate(task(), 'toggle');
    catalog.dispose();
    pending.resolve({ tasks: [task('t /', 'p /', false).task] }); await write;
    expect(harness.app.tasks()).toEqual([task()]); expect(catalog.notice()).toBe(''); expect(catalog.current()).toBe(false);
  });
  it.each([false, true])('core rejects an unavailable immediate run before making HTTP calls (running=%s)', async running => {
    const { createScheduledCatalog } = await import('./schedules-state'); const catalog = createScheduledCatalog();
    const entry = task('t /', 'p /', running); entry.task.state = running ? { lastStatus: 'running' } : {};
    harness.app.tasks.set([entry]);
    expect(await catalog.mutate(entry, 'run')).toBeUndefined();
    expect(harness.request).not.toHaveBeenCalled(); expect(catalog.error()).toContain('runFailed');
  });
  it('does not accept a failed write envelope with an apparently empty tasks array', async () => {
    const { createScheduledCatalog } = await import('./schedules-state'); const catalog = createScheduledCatalog();
    harness.request.mockResolvedValueOnce({ ok: false, error: 'not_saved', tasks: [] });
    await catalog.mutate(task(), 'delete');
    expect(harness.app.tasks()).toEqual([task()]); expect(catalog.error()).toBe('not_saved');
  });
  it('fences old reads across separate page controllers after a committed write', async () => {
    const { createScheduledCatalog } = await import('./schedules-state'); const old = createScheduledCatalog(), editor = createScheduledCatalog(), pending = deferred();
    harness.request.mockReturnValueOnce(pending.promise); const read = old.load();
    harness.request.mockResolvedValueOnce({ tasks: [task('t /', 'p /', false).task] }); await editor.mutate(task(), 'toggle');
    pending.resolve({ tasks: [task()], failedProjectIds: [] }); await read; expect(harness.app.tasks()).toEqual([task('t /', 'p /', false)]); expect(old.loading()).toBe(false);
  });
  it('lets the owning editor invalidate older catalog reads without issuing another mutation', async () => {
    const { createScheduledCatalog, noteScheduledCatalogWrite } = await import('./schedules-state');
    const catalog = createScheduledCatalog(), pending = deferred();
    harness.request.mockReturnValueOnce(pending.promise); const read = catalog.load();
    noteScheduledCatalogWrite(); harness.app.tasks.set([task('saved-by-editor')]);
    pending.resolve({ tasks: [task()], failedProjectIds: [] }); await read;
    expect(harness.app.tasks()).toEqual([task('saved-by-editor')]); expect(harness.request).toHaveBeenCalledTimes(1);
  });
  it('suspends a hidden page read and reloads on explicit foreground demand', async () => {
    const { createScheduledCatalog } = await import('./schedules-state'); const catalog = createScheduledCatalog(), pending = deferred();
    harness.request.mockReturnValueOnce(pending.promise); const read = catalog.load();
    catalog.suspend(); expect(catalog.loading()).toBe(false);
    pending.resolve({ tasks: [], failedProjectIds: [] }); await read; expect(harness.app.tasks()).toEqual([task()]);
    harness.request.mockResolvedValueOnce({ tasks: [task('foreground')], failedProjectIds: [] }); await catalog.load();
    expect(harness.app.tasks()).toEqual([task('foreground')]);
  });
  it('serializes project writes across controllers but allows independent projects', async () => {
    const { createScheduledCatalog } = await import('./schedules-state'); const one = createScheduledCatalog(), two = createScheduledCatalog(), pending = deferred();
    harness.app.tasks.set([task(), task('second'), task('independent', 'other')]);
    harness.request.mockReturnValueOnce(pending.promise); const write = one.mutate(task(), 'toggle');
    expect(two.busy(task('second'))).toBe(true); await two.mutate(task('second'), 'delete'); expect(harness.request).toHaveBeenCalledTimes(1);
    harness.request.mockResolvedValueOnce({ tasks: [] }); await two.mutate(task('independent', 'other'), 'delete'); expect(harness.request).toHaveBeenCalledTimes(2);
    pending.resolve({ tasks: [task('t /', 'p /', false).task, task('second').task] }); await write; expect(two.busy(task())).toBe(false);
  });
  it.each(['host', 'generation', 'unmount'] as const)('drops stale catalog reads and writes after %s changes', async mode => {
    const { createScheduledCatalog } = await import('./schedules-state'); const catalog = createScheduledCatalog(), pending = deferred();
    harness.request.mockReturnValueOnce(pending.promise); const write = catalog.mutate(task(), 'run');
    if (mode === 'host') harness.app.connection.set({ ...harness.app.connection()!, id: 'new' });
    if (mode === 'generation') await (await import('./state')).loadConnections({ forceReconnect: true });
    if (mode === 'unmount') harness.cleanups.forEach(stop => stop());
    pending.resolve({ ok: true, task: { ...task().task, enabled: false }, sessionId: 'late' });
    expect(await write).toBeUndefined(); expect(harness.app.tasks()).toEqual([task()]); expect(catalog.notice()).toBe('');
    harness.request.mockClear(); await catalog.load(); expect(harness.request).not.toHaveBeenCalled();
  });
});

describe('scheduled run history native paging', () => {
  it('accepts global script runs and folds only adjacent skips of the same task and reason', async () => {
    const { createScheduledHistory } = await import('./schedules-state');
    const { foldRuns } = await import('./schedules-script');
    const history = createScheduledHistory({ projectId: '', taskId: 't /' });
    const script = (id: string, status: string, skipReason: string | null) => ({ ...run(id), projectId: '', status, skipReason });
    harness.request.mockResolvedValueOnce({ runs: [script('one', 'skipped', 'quiet'), script('two', 'skipped', 'quiet'), script('three', 'cancelled', null), script('four', 'skipped', 'quiet')], nextCursor: null, complete: true });
    await history.load();
    expect(harness.request).toHaveBeenCalledWith('/api/yuri/scheduled-task-runs?limit=20&projectId=&taskId=t%20%2F');
    expect(foldRuns(history.runs()).map(g => g.runs.map(r => r.id))).toEqual([['one', 'two'], ['three'], ['four']]);
  });

  it('maps structured run errors to designed copy and keeps the useful message', async () => {
    const { scriptErrorInfo } = await import('./schedules-script');
    const failed = (errorCode: string, error: string, errorLine: number | null = null) =>
      ({ ...run(), projectId: '', status: 'error', caller: { kind: 'user' }, errorCode, errorLine, error }) as never;
    expect(scriptErrorInfo(failed('session_failed', 'tool crashed'))).toMatchObject({ code: 'session_failed', detail: 'tool crashed' });
    expect(scriptErrorInfo(failed('script_error', 'boom (line 7)', 7))).toMatchObject({ code: 'script_error', line: 7, detail: 'boom' });
    const start = scriptErrorInfo(failed('start_failed', 'raw upstream text'));
    expect(start).toMatchObject({ code: 'upstream_error' });
    expect(start).not.toHaveProperty('detail');
    expect(scriptErrorInfo(failed('timeout', 'schedule run timed out'))).toMatchObject({ code: 'timeout' });
  });

  it('runs unsaved source once, cancels by id, and reads the final outcome', async () => {
    const { createScriptDryRun } = await import('./schedules-script');
    const live = { ...run(), projectId: '', taskId: '', status: 'running', trigger: 'adhoc', finishedAt: null, durationMs: null };
    const done = { ...live, status: 'cancelled', finishedAt: 2000, durationMs: 1000, logs: 'done', sourceSnapshot: 'return 1' };
    const pending = deferred();
    harness.request.mockResolvedValueOnce({ run: live }).mockResolvedValueOnce({ cancelled: true }).mockReturnValueOnce(pending.promise);
    let visible = true;
    const test = createScriptDryRun({ request: harness.request, current: () => true, active: () => visible });
    await test.start('return 1', 'Test');
    await test.start('do not submit twice');
    visible = false;
    await test.refresh();
    expect(harness.request).toHaveBeenCalledExactlyOnceWith('/api/yuri/scripts/run', 'POST', { source: 'return 1', name: 'Test' });
    visible = true;
    await test.cancel();
    expect(harness.request).toHaveBeenLastCalledWith('/api/yuri/scripts/runs/newest/cancel', 'POST');
    const reads = [test.refresh(), test.refresh()];
    pending.resolve({ run: done });
    await Promise.all(reads);
    await test.refresh();
    expect(harness.request).toHaveBeenCalledTimes(3);
    expect(test.run()).toEqual(done);
    expect(test.phase()).toBe('done');
  });

  it('generates readable templates using models.match, avoiding @default/PROJECT_ID and status===failed boilerplate', async () => {
    const { newScriptTemplate } = await import('./schedules-script');
    const projectTpl = newScriptTemplate('prj_1', '', '', 'Yuri Repo');
    expect(projectTpl).toContain('modelMatchComment');
    expect(projectTpl).toContain('"prj_1", // Yuri Repo');
    expect(projectTpl).not.toContain('models.pick');
    expect(projectTpl).not.toContain('@default');
    expect(projectTpl).not.toContain("status === 'failed'");

    const withModel = newScriptTemplate('prj_1', '', 'auto deepseek flash', 'Yuri Repo');
    expect(withModel).toContain('yuri.models.match("auto deepseek flash")');
    expect(withModel).toContain('  model,');

    const globalTpl = newScriptTemplate('');
    expect(globalTpl).toContain('globalHint');
    expect(globalTpl).toContain('modelMatchComment');
    expect(globalTpl).toContain('yuri.projects.list()');
    expect(globalTpl).not.toContain('PROJECT_ID');
    expect(globalTpl).not.toContain('models.pick');
    expect(globalTpl).not.toContain("status === 'failed'");
  });

  it('paginates global history with opaque encoded cursor, stable order and deduplication', async () => {
    const { createScheduledHistory } = await import('./schedules-state'); const history = createScheduledHistory();
    harness.request.mockResolvedValueOnce({ runs: [run()], nextCursor: 'opaque+/=', complete: false }); await history.load();
    harness.request.mockResolvedValueOnce({ runs: [run(), run('older')], nextCursor: null, complete: true }); await history.load(true);
    expect(harness.request).toHaveBeenLastCalledWith('/api/yuri/scheduled-task-runs?limit=20&before=opaque%2B%2F%3D');
    expect(history.runs().map(value => value.id)).toEqual(['newest', 'older']); expect(history.complete()).toBe(true);
  });
  it('scopes single-task history by both projectId and taskId', async () => {
    const { createScheduledHistory } = await import('./schedules-state'); const history = createScheduledHistory({ projectId: 'p /', taskId: 't /' });
    harness.request.mockResolvedValueOnce({ runs: [run()], nextCursor: null, complete: true }); await history.load();
    expect(harness.request).toHaveBeenCalledWith('/api/yuri/scheduled-task-runs?limit=20&projectId=p%20%2F&taskId=t%20%2F');
    harness.request.mockResolvedValueOnce({ runs: [{ ...run(), projectId: 'other' }], nextCursor: null, complete: true }); await history.load();
    expect(history.runs()).toEqual([run()]); expect(history.error()).not.toBe('');
  });
  it('preserves previous history after failed load-more and retries the same cursor', async () => {
    const { createScheduledHistory } = await import('./schedules-state'); const history = createScheduledHistory();
    harness.request.mockResolvedValueOnce({ runs: [run()], nextCursor: 'older', complete: false }); await history.load();
    harness.request.mockRejectedValueOnce(new Error('offline')); await history.load(true); expect(history.runs()).toEqual([run()]); expect(history.error()).toBe('offline');
    harness.request.mockResolvedValueOnce({ runs: [run('older')], nextCursor: null, complete: true }); await history.load(true);
    expect(harness.request.mock.calls.slice(-2).map(call => call[0])).toEqual(Array(2).fill('/api/yuri/scheduled-task-runs?limit=20&before=older'));
  });
  it('rejects inconsistent cursor, malformed DTO and invalid timestamps without clearing history', async () => {
    const { createScheduledHistory } = await import('./schedules-state'); const history = createScheduledHistory();
    harness.request.mockResolvedValueOnce({ runs: [run()], nextCursor: null, complete: true }); await history.load();
    for (const value of [
      { runs: [], nextCursor: 'more', complete: true }, { runs: [], nextCursor: '', complete: false },
      { runs: [{ ...run(), startedAt: -1 }], nextCursor: null, complete: true },
      { runs: [{ ...run(), directory: undefined }], nextCursor: null, complete: true },
    ]) { harness.request.mockResolvedValueOnce(value); await history.load(); expect(history.error()).not.toBe(''); expect(history.runs()).toEqual([run()]); }
  });
  it('refresh supersedes in-flight pagination and successful empty clears old history', async () => {
    const { createScheduledHistory } = await import('./schedules-state'); const history = createScheduledHistory(), pending = deferred();
    harness.request.mockResolvedValueOnce({ runs: [run()], nextCursor: 'more', complete: false }); await history.load();
    harness.request.mockReturnValueOnce(pending.promise); const older = history.load(true);
    harness.request.mockResolvedValueOnce({ runs: [], nextCursor: null, complete: true }); await history.load();
    pending.resolve({ runs: [run('old')], nextCursor: null, complete: true }); await older;
    expect(history.runs()).toEqual([]); expect(history.complete()).toBe(true);
  });
  it('keeps loaded older pages and their opaque continuation when a live first-page refresh overlaps', async () => {
    const { createScheduledHistory } = await import('./schedules-state'); const history = createScheduledHistory();
    harness.request.mockResolvedValueOnce({ runs: [run()], nextCursor: 'page-2', complete: false }); await history.load();
    harness.request.mockResolvedValueOnce({ runs: [run('older')], nextCursor: 'page-3', complete: false }); await history.load(true);
    harness.request.mockResolvedValueOnce({ runs: [run('latest'), { ...run(), status: 'error', error: 'updated' }], nextCursor: 'page-2-new', complete: false }); await history.load();
    expect(history.runs().map(value => value.id)).toEqual(['latest', 'newest', 'older']);
    expect(history.runs()[1]?.error).toBe('updated');
    harness.request.mockResolvedValueOnce({ runs: [run('oldest')], nextCursor: null, complete: true }); await history.load(true);
    expect(harness.request).toHaveBeenLastCalledWith('/api/yuri/scheduled-task-runs?limit=20&before=page-3');
    expect(history.runs().map(value => value.id)).toEqual(['latest', 'newest', 'older', 'oldest']);
  });
  it('does not silently bridge a missing refresh gap or revive history after an explicit logical failure', async () => {
    const { createScheduledHistory } = await import('./schedules-state'); const history = createScheduledHistory();
    harness.request.mockResolvedValueOnce({ runs: [run()], nextCursor: null, complete: true }); await history.load();
    harness.request.mockResolvedValueOnce({ ok: false, runs: [], nextCursor: null, complete: true }); await history.load();
    expect(history.runs()).toEqual([run()]); expect(history.error()).not.toBe('');
    harness.request.mockResolvedValueOnce({ runs: [run('replacement')], nextCursor: 'gap', complete: false }); await history.load();
    expect(history.runs().map(value => value.id)).toEqual(['replacement']); expect(history.complete()).toBe(false);
  });
  it.each(['host', 'generation', 'unmount'] as const)('drops history responses after %s', async mode => {
    const { createScheduledHistory } = await import('./schedules-state'); const history = createScheduledHistory(), pending = deferred();
    harness.request.mockReturnValueOnce(pending.promise); const read = history.load();
    if (mode === 'host') harness.app.connection.set({ ...harness.app.connection()!, id: 'new' });
    if (mode === 'generation') await (await import('./state')).loadConnections({ forceReconnect: true });
    if (mode === 'unmount') history.dispose();
    pending.resolve({ runs: [run()], nextCursor: null, complete: true }); await read;
    expect(history.runs()).toEqual([]); expect(history.error()).toBe('');
  });
  it('suspends hidden history without discarding its loaded rows or opaque cursor', async () => {
    const { createScheduledHistory } = await import('./schedules-state'); const history = createScheduledHistory(), pending = deferred();
    harness.request.mockResolvedValueOnce({ runs: [run()], nextCursor: 'opaque', complete: false }); await history.load();
    harness.request.mockReturnValueOnce(pending.promise); const read = history.load(); history.suspend();
    pending.resolve({ runs: [], nextCursor: null, complete: true }); await read;
    expect(history.runs()).toEqual([run()]); expect(history.loading()).toBe(false); expect(history.complete()).toBe(false);
    harness.request.mockResolvedValueOnce({ runs: [run('older')], nextCursor: null, complete: true }); await history.load(true);
    expect(harness.request).toHaveBeenLastCalledWith('/api/yuri/scheduled-task-runs?limit=20&before=opaque');
  });
  it('opens historical sessions using recorded directory first and never invents missing sessions', async () => {
    const { scheduledRunTarget } = await import('./schedules-state');
    expect(scheduledRunTarget(run())).toEqual({ kind: 'session', id: 'session', title: 'Daily', directory: '/old-worktree' });
    expect(scheduledRunTarget({ ...run(), directory: null })).toBeUndefined();
    expect(scheduledRunTarget({ ...run(), sessionId: null })).toBeUndefined();
    expect(scheduledRunTarget({ ...run(), directory: null, projectId: 'removed' })).toBeUndefined();
  });
});
