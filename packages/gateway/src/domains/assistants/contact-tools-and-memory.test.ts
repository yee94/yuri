import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Exit, Scope } from 'effect';
import { createEffectSummaryScheduler } from './contact-runner.ts';
import { openSqliteDb, type SqliteDb } from '../../core/sqlite.ts';
import { AssignError, assignSession, executionSessionKey } from './assign.ts';
import { contactCardIdentity, createScheduleCardPart, createSessionCardPart } from './cards.ts';
import {
  CONTACT_LLM_ALIGN_STEP,
  CONTACT_SUMMARY_PREFIX,
  bumpContactGeneration,
  clearContactMemory,
  contactHistoryForLlm,
  contactLlmWindow,
  contactPartsFingerprint,
  countContactUnread,
  ensureContactSchema,
  getContactSummary,
  getLatestContactMessagePreview,
  insertContactMessage,
  listContactMessages,
  listWatchesBySession,
  nextContactOrdinal,
  upsertContactWatch,
} from './contact-store.ts';
import { createContactTools, createNotifyUserTool, createStaySilentTool, summarizeScheduledTask } from './contact-tools.ts';
import { createContactMemoryReader } from './memory.ts';
import { createOpenCodeContactToolGroups, createOpenCodeContactTools } from './opencode-tools.ts';
import { createProjectSessionWatchStore } from './project-session-watch.ts';
import { createRemoteWatchReconciler } from './remote-watch-reconciler.ts';
import { ensureContactSummary } from './summary.ts';
import { createYuriContactToolGroups, createYuriContactTools } from './yuri-tools.ts';

const target = { hubId: 'hub', hostId: 'host', instanceId: 'instance' };

let db: SqliteDb;
beforeEach(async () => {
  db = await openSqliteDb(':memory:');
  ensureContactSchema(db);
});
afterEach(() => db.close());

let sequence = 0;
const add = (role: string, text: string, extra: Record<string, unknown> = {}) => {
  const ordinal = nextContactOrdinal(db, 'a');
  const messageID = `m${String(++sequence).padStart(5, '0')}`;
  insertContactMessage(db, {
    messageID, assistantID: 'a', role, turnID: `t${sequence}`, createdAt: Date.now(),
    ordinal, parts: [{ type: 'text', text }], ...extra,
  });
  return { messageID, ordinal };
};
const fill = (turns: number) => {
  for (let index = 0; index < turns; index += 1) {
    add('user', `user-${index}`);
    add('assistant', `assistant-${index}`);
  }
};

describe('contact store', () => {
  it('excludes error rows from preview, unread and the model window, then replaces them atomically', () => {
    add('user', 'question');
    add('assistant', 'upstream exploded', { status: 'error' });
    expect(getLatestContactMessagePreview(db, 'a')?.text).toBe('question');
    expect(countContactUnread(db, 'a')).toBe(0);
    expect(contactHistoryForLlm(db, 'a').map((item) => item.content)).toEqual(['question']);
    add('user', 'again');
    expect(listContactMessages(db, 'a').messages.map((message: { text: string }) => message.text)).toEqual(['question', 'again']);
  });

  it('keeps settle markers out of preview and unread', () => {
    add('assistant', 'real reply');
    add('assistant', 'oc.settle.complete');
    expect(getLatestContactMessagePreview(db, 'a')?.text).toBe('real reply');
    expect(countContactUnread(db, 'a')).toBe(1);
  });

  it('clears memory without deleting the transcript', () => {
    fill(2);
    clearContactMemory(db, 'a');
    expect(contactHistoryForLlm(db, 'a')).toEqual([]);
    expect(listContactMessages(db, 'a').messages).toHaveLength(4);
  });

  it('starts a truncated window on the alignment step', () => {
    fill(40);
    const window = contactLlmWindow(db, 'a');
    expect(window.truncated).toBe(true);
    expect(window.items.filter(item => item.role === 'user').length).toBeLessThanOrEqual(16);
    expect(window.startOrdinal).toBeGreaterThanOrEqual(CONTACT_LLM_ALIGN_STEP);
    expect(window.startOrdinal! % CONTACT_LLM_ALIGN_STEP).toBeLessThanOrEqual(1);
  });

  it('drops whole turns at the character budget and retains an oversized newest turn', () => {
    add('user', 'a'.repeat(9000));
    add('user', 'b'.repeat(8000));
    expect(contactLlmWindow(db, 'a').includedOrdinals).toEqual([2]);
    add('assistant', 'c'.repeat(9000));
    expect(contactLlmWindow(db, 'a').includedOrdinals).toEqual([2, 3]);
  });

  it('stores remote watches under the legacy persisted key', () => {
    upsertContactWatch(db, { assistantID: 'a', sessionID: 'ses_1', directory: '/work', status: 'busy', updatedAt: 1, target });
    expect(db.prepare('SELECT session_id FROM assistant_contact_watch').get()?.session_id)
      .toBe(`remote:${JSON.stringify(target)}:ses_1`);
    expect(executionSessionKey('ses_1', target)).toBe(`remote:${JSON.stringify(target)}:ses_1`);
    expect(listWatchesBySession(db, 'ses_1', target)).toMatchObject([{ sessionID: 'ses_1', target, active: true }]);
    expect(listWatchesBySession(db, 'ses_1')).toEqual([]);
  });

  it('fingerprints a data URL by decoded content', () => {
    expect(contactPartsFingerprint([{ type: 'file', mime: 'text/plain', url: 'data:text/plain;base64,aGk=' }]))
      .toBe(contactPartsFingerprint([{ type: 'file', mime: 'text/plain', url: 'data:text/plain,hi' }]));
  });
});

describe('summary and memory', () => {
  it('folds a fetch-only overflow even when a single turn fills the page', async () => {
    add('user', 'remember me');
    for (let i = 0; i < 100; i++) add('assistant', `reply ${i}`);
    const complete = vi.fn(async ({ user }: { user: string }) => {
      expect(user).toContain('remember me');
      expect(user).not.toContain('reply 0');
      return 'remembered';
    });
    expect(await ensureContactSummary(db, 'a', { complete })).toBe(true);
    expect(contactLlmWindow(db, 'a').summary?.text).toBe('remembered');
    expect(await ensureContactSummary(db, 'a', { complete })).toBe(false);
    clearContactMemory(db, 'a');
    expect(contactHistoryForLlm(db, 'a')).toEqual([]);
  });

  it('advances only over delivered lines across both row and character limits', async () => {
    for (let i = 0; i < 310; i++) add('assistant', `line-${i} ${'x'.repeat(i < 20 ? 1900 : 1)}`);
    const seen: number[] = [];
    const complete = async ({ user }: { user: string }) => {
      expect(user.length).toBeLessThanOrEqual(32000);
      seen.push(...Array.from(user.matchAll(/line-(\d+)/g), match => Number(match[1])));
      return 'summary';
    };
    for (let i = 0; i < 5; i++) {
      if (!await ensureContactSummary(db, 'a', { complete })) break;
      expect(getContactSummary(db, 'a')?.coversThroughOrdinal).toBe(seen.length);
      if (i === 0) {
        const fail = async () => { throw new Error('offline'); };
        await expect(ensureContactSummary(db, 'a', { complete: fail })).rejects.toThrow('offline');
        expect(getContactSummary(db, 'a')?.coversThroughOrdinal).toBe(seen.length);
      }
    }
    expect(seen).toEqual(Array.from({ length: 210 }, (_, i) => i));
  });

  it('waits for idle and drains a multi-page gap without another user message', async () => {
    for (let i = 0; i < 310; i++) add('assistant', `note ${i}`);
    const scope = Effect.runSync(Scope.make());
    const isBusy = vi.fn(() => true);
    const complete = vi.fn(async () => ({ choices: [{ message: { content: 'summary' } }] }));
    const scheduler = createEffectSummaryScheduler({
      db, scope, debounceMs: 5, clock: Date.now, isClosed: () => false, isBusy,
      getAssistantSnapshot: () => ({ id: 'a', name: 'a', defaultPrompt: '', workspacePath: null, providerID: 'p', modelID: 'm' }),
      getCreateChatCompletion: () => complete,
    });
    try {
      scheduler.schedule('a');
      await vi.waitFor(() => expect(isBusy).toHaveBeenCalled());
      expect(complete).not.toHaveBeenCalled();
      isBusy.mockReturnValue(false);
      await vi.waitFor(() => expect(getContactSummary(db, 'a')?.coversThroughOrdinal).toBe(210));
      expect(complete).toHaveBeenCalledTimes(2);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it('coalesces reschedules during inference and cancels explicitly on reset', async () => {
    fill(20);
    const scope = Effect.runSync(Scope.make());
    const signals: AbortSignal[] = [];
    let finish!: () => void;
    const scheduler = createEffectSummaryScheduler({
      db, scope, debounceMs: 1, clock: Date.now, isClosed: () => false,
      getAssistantSnapshot: () => ({ id: 'a', name: 'a', defaultPrompt: '', workspacePath: null, providerID: 'p', modelID: 'm' }),
      getCreateChatCompletion: () => async ({ signal }) => {
        signals.push(signal!);
        await new Promise<void>(resolve => { finish = resolve; });
        return { choices: [{ message: { content: 'merged' } }] };
      },
    });
    try {
      scheduler.schedule('a');
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      fill(10);
      scheduler.schedule('a');
      scheduler.schedule('a');
      finish();
      await vi.waitFor(() => expect(signals).toHaveLength(2));
      expect(signals[0]!.aborted).toBe(false);
      expect(getContactSummary(db, 'a')?.text).toBe('merged');
      await Effect.runPromise(scheduler.cancel('a'));
      expect(signals[1]!.aborted).toBe(true);
      finish();
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it('writes a rolling summary and drops it after memory is cleared', async () => {
    fill(40);
    const complete = vi.fn(async () => 'rolled up');
    expect(await ensureContactSummary(db, 'a', { complete })).toBe(true);
    expect(contactHistoryForLlm(db, 'a')[0].content).toBe(`${CONTACT_SUMMARY_PREFIX}rolled up`);
    clearContactMemory(db, 'a');
    expect(getContactSummary(db, 'a')).toBeNull();
  });

  it('discards a summary when memory is cleared during the model call', async () => {
    fill(40);
    const complete = async () => {
      clearContactMemory(db, 'a');
      return 'stale';
    };
    expect(await ensureContactSummary(db, 'a', { complete })).toBe(false);
    expect(getContactSummary(db, 'a')).toBeNull();
  });

  it('fences search and read by boundary and generation', () => {
    const old = add('user', 'secret plan');
    clearContactMemory(db, 'a');
    const fresh = add('user', 'public plan');
    const reader = createContactMemoryReader(db, 'a');
    expect(reader.search({ query: 'plan' }).matches.map((match: { messageID: string }) => match.messageID)).toEqual([fresh.messageID]);
    expect(() => reader.read({ messageID: old.messageID })).toThrow('memory_not_found');
    expect(reader.read({ messageID: fresh.messageID }).text).toBe('public plan');
    bumpContactGeneration(db, 'a');
    expect(() => reader.search({ query: 'plan' })).toThrow('memory_scope_changed');
  });
});

describe('contact tools', () => {
  const execute = (tools: ReturnType<typeof createContactTools>, name: string, params: Record<string, unknown> = {}) =>
    tools.find((tool) => tool.name === name)!.execute('call', params);

  it('offers every contact tool, with destructive ones only when granted', () => {
    const names = createContactTools({ configureProjectWatch: async () => ({}), deleteAssistant: async () => {} }).map((tool) => tool.name);
    expect([...names, createNotifyUserTool().name, createStaySilentTool().name].sort()).toEqual([
      'archive_session', 'assign_session', 'clear_chat_history', 'configure_project_session_watch', 'create_assistant',
      'delete_assistant', 'delete_session', 'get_assistant_settings', 'list_models', 'list_projects',
      'list_scheduled_tasks', 'list_sessions', 'message_assistant', 'new_conversation', 'notify_user', 'read_memory',
      'read_session', 'reference_resource', 'run_script', 'schedule_task', 'search_memory', 'stay_silent', 'steer_session',
      'stop_session', 'update_assistant_settings', 'update_scheduled_task', 'watch_session',
    ]);
    expect(createContactTools().map((tool) => tool.name)).not.toContain('delete_assistant');
  });

  it('assigns once per turn and preserves the remote target', async () => {
    const assignWork = vi.fn(async (input: Record<string, unknown>) => ({ sessionID: 'ses_1', target: input.target }));
    const tools = createContactTools({ assignWork });
    const first = await execute(tools, 'assign_session', { prompt: 'fix', target });
    expect(await execute(tools, 'assign_session', { prompt: 'fix', target })).toBe(first);
    expect((await execute(tools, 'assign_session', { prompt: 'fix' })).details).toMatchObject({ error: 'validation_error' });
    expect(assignWork).toHaveBeenCalledTimes(1);
    expect(first.details).toMatchObject({ assigned: { target } });
  });

  it('rejects a malformed target without falling back to the local Hub', async () => {
    const stopSession = vi.fn();
    const result = await execute(createContactTools({ stopSession }), 'stop_session', { sessionID: 'ses_1', target: { hubId: 'hub' } });
    expect(result.details).toMatchObject({ error: 'validation_error' });
    expect(stopSession).not.toHaveBeenCalled();
  });

  describe('script tools', () => {
    const outcome = (over: Record<string, unknown> = {}) => ({
      runId: 'run_1', status: 'success', result: { ok: true }, logs: '[log] hi', startedAt: 1, finishedAt: 2,
      trace: Array.from({ length: 8 }, (_, i) => ({ seq: i + 1, line: i + 1, name: 'projects.list', args: '[]', ok: true, startedAt: 1, durationMs: 1 })),
      ...over,
    });

    it('run_script waits by default and returns a compact summary', async () => {
      const runScript = vi.fn(async () => ({ runId: 'run_1', outcome: outcome() }));
      const result = await execute(createContactTools({ runScript }), 'run_script', { source: 'return 1', name: 'probe' });
      expect(runScript).toHaveBeenCalledWith({ source: 'return 1', name: 'probe', wait: true });
      expect(result.details).toMatchObject({ runId: 'run_1', status: 'success', result: { ok: true }, calls: 8, logs: '[log] hi' });
      expect((result.details as { trace: unknown[] }).trace).toHaveLength(5);
    });

    it('run_script truncates long logs from the head, reports errors and supports wait=false', async () => {
      const long = `${'a'.repeat(10_000)}END`;
      const failed = vi.fn(async () => ({ runId: 'run_2', outcome: outcome({ status: 'error', result: undefined, logs: long, error: { code: 'script_error', message: 'boom', line: 3 } }) }));
      const result = await execute(createContactTools({ runScript: failed }), 'run_script', { source: 'x' });
      const details = result.details as { logs: string; error: unknown };
      expect(details.error).toEqual({ code: 'script_error', message: 'boom', line: 3 });
      expect(details.logs.length).toBeLessThan(4_100);
      expect(details.logs.endsWith('END')).toBe(true);
      const started = vi.fn(async () => ({ runId: 'run_3' }));
      const detached = await execute(createContactTools({ runScript: started }), 'run_script', { source: 'x', wait: false });
      expect(started).toHaveBeenCalledWith(expect.objectContaining({ wait: false }));
      expect(detached.details).toEqual({ runId: 'run_3', status: 'running' });
    });

    it('run_script fails clearly without the port, with empty source, and forwards the abort signal', async () => {
      expect((await execute(createContactTools(), 'run_script', { source: 'x' })).details).toMatchObject({ error: 'upstream_error' });
      const runScript = vi.fn();
      expect((await execute(createContactTools({ runScript }), 'run_script', { source: '  ' })).details).toMatchObject({ error: 'validation_error' });
      expect(runScript).not.toHaveBeenCalled();
      const controller = new AbortController();
      const seen = vi.fn(async (_input: { signal?: AbortSignal }) => ({ runId: 'run_4', outcome: outcome() }));
      await createContactTools({ runScript: seen }).find((tool) => tool.name === 'run_script')!.execute('call', { source: 'x' }, controller.signal);
      expect(seen.mock.calls[0]![0].signal).toBe(controller.signal);
    });

    it('schedule_task maps script to a script task and rejects mixing forms', async () => {
      const scheduleTask = vi.fn(async (input: Record<string, unknown>) => ({
        taskID: 't1', projectID: 'p1', task: { id: 't1', name: input.name, execution: { kind: 'script', source: input.script } },
      }));
      const tools = createContactTools({ scheduleTask, currentAssistant: { providerID: 'openai', modelID: 'gpt-5' } });
      const ok = await execute(tools, 'schedule_task', { name: 'Nightly', script: '// check\nreturn 1', kind: 'daily', time: '09:00' });
      expect(scheduleTask).toHaveBeenCalledWith(expect.objectContaining({ name: 'Nightly', script: '// check\nreturn 1' }));
      expect(scheduleTask.mock.calls[0]![0]).not.toHaveProperty('providerID');
      expect(JSON.parse(ok.content[0]!.text).task).toMatchObject({ kind: 'script', sourcePreview: '// check…' });
      const mixed = await execute(tools, 'schedule_task', { name: 'x', script: 'return 1', prompt: 'also' });
      expect(mixed.details).toMatchObject({ error: 'validation_error' });
      expect((await execute(tools, 'schedule_task', { name: 'x' })).details).toMatchObject({ error: 'validation_error' });
      expect(scheduleTask).toHaveBeenCalledTimes(1);
    });

    it('update_scheduled_task passes script through and rejects mixing forms', async () => {
      const updateScheduledTask = vi.fn(async () => ({ task: { id: 't1', name: 'N', execution: { kind: 'script', source: 'return 2' } } }));
      const tools = createContactTools({ updateScheduledTask });
      const ok = await execute(tools, 'update_scheduled_task', { taskID: 't1', projectID: 'p1', script: 'return 2' });
      expect(updateScheduledTask).toHaveBeenCalledWith(expect.objectContaining({ script: 'return 2' }));
      expect(JSON.parse(ok.content[0]!.text).task).toMatchObject({ kind: 'script', sourcePreview: 'return 2' });
      const mixed = await execute(tools, 'update_scheduled_task', { taskID: 't1', projectID: 'p1', script: 'return 2', modelID: 'm' });
      expect(mixed.details).toMatchObject({ error: 'validation_error' });
    });

    it('global script tasks carry a card reference with projectID "" and update accepts projectID ""', async () => {
      const scheduleTask = vi.fn(async (input: Record<string, unknown>) => ({
        taskID: 'g1', projectID: '', task: { id: 'g1', name: input.name, execution: { kind: 'script', source: input.script } },
      }));
      const updateScheduledTask = vi.fn(async () => ({ task: { id: 'g1', name: 'G', execution: { kind: 'script', source: 'return 2' } } }));
      const tools = createContactTools({ scheduleTask, updateScheduledTask });
      const created = JSON.parse((await execute(tools, 'schedule_task', { name: 'G', script: 'return 1' })).content[0]!.text);
      expect(created.reference).toEqual({ cardType: 'schedule', taskID: 'g1', projectID: '' });
      expect(created.task).toMatchObject({ projectID: '', scope: 'global', kind: 'script' });
      expect(created.guidance).toContain('projectID ""');
      const updated = await execute(tools, 'update_scheduled_task', { taskID: 'g1', projectID: '', script: 'return 2' });
      expect(updateScheduledTask).toHaveBeenCalledWith(expect.objectContaining({ taskID: 'g1', projectID: '' }));
      const body = JSON.parse(updated.content[0]!.text);
      expect(body.reference).toEqual({ cardType: 'schedule', projectID: '', taskID: 'g1' });
      expect(body.task).toMatchObject({ projectID: '', scope: 'global' });
      expect((await execute(tools, 'update_scheduled_task', { taskID: 'g1', script: 'return 2' })).details).toMatchObject({ error: 'validation_error' });
    });

    it('reference_resource publishes a schedule card for a global task (projectID "") and still rejects empty ids elsewhere', async () => {
      const resolveResource = vi.fn(async (input: Record<string, unknown>) => createScheduleCardPart({ ...input, name: 'G', kind: 'daily', time: '08:00', timezone: 'UTC' }));
      const onCard = vi.fn(async (card: unknown) => card);
      const tools = createContactTools({ resolveResource, onCard });
      const sent = await execute(tools, 'reference_resource', { cardType: 'schedule', taskID: 'g1', projectID: '' });
      expect(sent.isError).toBeUndefined();
      expect(resolveResource).toHaveBeenCalledWith({ cardType: 'schedule', taskID: 'g1', projectID: '' }, undefined);
      expect(JSON.parse(sent.content[0]!.text).card).toMatchObject({ cardType: 'schedule', taskID: 'g1', projectID: '' });
      expect((await execute(tools, 'reference_resource', { cardType: 'schedule', taskID: '', projectID: '' })).isError).toBe(true);
      expect((await execute(tools, 'reference_resource', { cardType: 'schedule', taskID: 'g1', projectID: ' ' })).isError).toBe(true);
      expect((await execute(tools, 'reference_resource', { cardType: 'session', sessionID: '' })).isError).toBe(true);
      expect(createScheduleCardPart({ taskID: 'g1', projectID: '', name: 'G' })).toMatchObject({ projectID: '' });
      expect(() => createScheduleCardPart({ taskID: 'g1', name: 'G' })).toThrow();
      expect(contactCardIdentity(createScheduleCardPart({ taskID: 'g1', projectID: '', name: 'G' }))).toBe('schedule::g1');
    });

    it('summarizes session-form tasks unchanged and script tasks with a source preview', () => {
      const session = summarizeScheduledTask({ id: 't', name: 'S', execution: { prompt: 'do it', providerID: 'p', modelID: 'm' } }, 'prj');
      expect(session).toMatchObject({ providerID: 'p', modelID: 'm', promptPreview: 'do it' });
      expect(session).not.toHaveProperty('kind');
      const script = summarizeScheduledTask({ id: 't', name: 'S', execution: { kind: 'script', source: `\n${'x'.repeat(300)}\nmore` } }, 'prj');
      expect(script).toMatchObject({ kind: 'script' });
      expect(script).not.toHaveProperty('providerID');
      expect((script as { sourcePreview: string }).sourcePreview).toHaveLength(201);
    });
  });

  it('publishes a reference card only after the host confirms it', async () => {
    const card = createSessionCardPart({ sessionID: 'ses_1', directory: '/work' });
    const tools = createContactTools({ resolveResource: async () => card, onCard: async () => null });
    expect((await execute(tools, 'reference_resource', { cardType: 'session', sessionID: 'ses_1' })).isError).toBe(true);
  });
});

describe('assign', () => {
  const base = {
    prompt: 'do it',
    resolveDirectory: () => '/remote/project',
    useTargetDefaults: true,
    createSession: async () => ({ id: 'ses_new' }),
  };

  it('leaves the model to a remote target', async () => {
    const promptExisting = vi.fn(async () => ({ data: {} }));
    await expect(assignSession({ ...base, promptExisting })).resolves.toMatchObject({ sessionID: 'ses_new', model: null, reused: false });
  });

  it('writes the default assistant metadata unless the caller supplies its own', async () => {
    const promptExisting = vi.fn(async () => ({ data: {} }));
    const createSession = vi.fn(async (_created: Record<string, unknown>) => ({ id: 'ses_new' }));
    await assignSession({ ...base, assistant: { id: 'ast_1', name: 'Ada' }, createSession, promptExisting });
    expect(createSession.mock.calls[0]![0]).toMatchObject({
      metadata: { yuri: { assigned: { from: 'contact', assistantID: 'ast_1', name: 'Ada' } } },
    });
    const metadata = { yuri: { scheduledTask: { taskID: 't', projectId: '', runId: 'r' } } };
    await assignSession({ ...base, assistant: { id: 'ast_1' }, metadata, createSession, promptExisting });
    expect((createSession.mock.calls[1]![0] as { metadata: unknown }).metadata).toEqual(metadata);
  });

  it('keeps the session identity when admission is unknown', async () => {
    const deleteSession = vi.fn();
    const error = await assignSession({
      ...base, deleteSession, messageID: 'msg_1', promptExisting: async () => { throw new TypeError('fetch failed'); },
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(AssignError);
    expect(error).toMatchObject({ code: 'prompt_ambiguous', sessionID: 'ses_new', messageID: 'msg_1' });
    expect(deleteSession).not.toHaveBeenCalled();
  });
});

describe('progressive groups', () => {
  it('groups yuri tools and discovers/attaches remote projects through the exact target', async () => {
    const remoteHostGateway = {
      supported: true,
      list: async () => ({ supported: true, hubId: 'hub', hosts: [], projects: [] }),
      acquireTask: async () => ({}),
      listRemoteProjects: vi.fn(async () => ({
        projects: [{ remoteProjectId: 'ws_1', path: '/srv/app', paths: ['/srv/app', '/srv/lib'], label: 'WS', alreadyAdded: false }],
      })),
      registerProject: vi.fn(async (_hostId: string, input: any) => (
        'remoteProjectId' in input
          ? { project: { id: 'rp_ws', path: '/srv/app', paths: ['/srv/app', '/srv/lib'], remoteProjectId: input.remoteProjectId, label: 'WS' }, created: true }
          : { project: { id: 'p', path: input.path }, created: true }
      )),
    };
    const tools = createYuriContactTools({ registerProject: async () => ({}), remoteHostGateway });
    const groups = createYuriContactToolGroups(tools);
    expect(groups.map((group) => group.id)).toEqual(['yuri.projects']);
    expect(groups[0]!.tools.map((tool) => tool.name)).toContain('list_remote_host_projects');

    const listRemote = tools.find((tool) => tool.name === 'list_remote_host_projects')!;
    expect((await listRemote.execute('call', { target })).details).toMatchObject({
      target,
      projects: [{ remoteProjectId: 'ws_1', paths: ['/srv/app', '/srv/lib'], label: 'WS', alreadyAdded: false }],
    });

    const add = tools.find((tool) => tool.name === 'register_remote_project')!;
    expect((await add.execute('call', { target, remoteProjectId: 'ws_1' })).details).toMatchObject({
      created: true,
      target,
      project: { id: 'rp_ws', path: '/srv/app', paths: ['/srv/app', '/srv/lib'], remoteProjectId: 'ws_1', label: 'WS' },
    });
    expect((await add.execute('call', { target, path: '/srv/app' })).details).toMatchObject({ created: true, target });
    expect((await add.execute('call', { target: { ...target, hubId: 'other' }, path: '/srv/app' })).details)
      .toEqual(expect.objectContaining({ error: 'remote_target_mismatch' }));
    expect(remoteHostGateway.registerProject).toHaveBeenCalledTimes(2);
  });

  it('groups opencode tools and reports an auth failure as an error', async () => {
    const tools = createOpenCodeContactTools({
      resolveClient: () => ({ session: { active: async () => { throw Object.assign(new Error('private'), { status: 401 }); } } }),
    });
    expect(createOpenCodeContactToolGroups(tools).map((group) => group.id))
      .toEqual(['opencode.web', 'opencode.activity', 'opencode.catalog']);
    const result = await tools.find((tool) => tool.name === 'list_active_sessions')!.execute('call', {});
    expect(result).toMatchObject({ isError: true, details: { error: 'authentication_required', status: 401 } });
    expect(result.content[0].text).not.toContain('private');
  });
});

describe('watches', () => {
  it('queues, claims and settles a project watch delivery once', () => {
    const store = createProjectSessionWatchStore(db, () => 100);
    const config = {
      id: 'w', assistantID: 'a', projectID: 'p', directory: '/work', instructions: 'check',
      qaModel: { providerID: 'x', modelID: 'y' }, fixerModel: null, reuseSource: false, enabled: true,
    };
    store.configure(config);
    store.enqueue('w', 'ses_source', 'msg_source', 200);
    store.enqueue('w', 'ses_source', 'msg_source', 200);
    const jobs = store.claimQueued();
    expect(jobs).toHaveLength(1);
    expect(store.claimQueued()).toEqual([]);
    expect(store.attachWorker(jobs[0], 'qa', 'ses_qa', 'msg_qa')).toBe(true);
    expect(store.hasWorker('a', 'ses_qa')).toBe(true);
    expect(store.settleWorker('msg_qa', 'complete', false)).toBe(true);
    store.configure({ ...config, enabled: false });
    expect(store.any()).toBe(false);
  });

  it('coalesces remote watch reads per machine', async () => {
    const read = vi.fn(async () => {});
    const reconciler = createRemoteWatchReconciler(read);
    await Promise.all([reconciler.reconcile({ sessionID: 'one', target }), reconciler.reconcile({ sessionID: 'two', target })]);
    expect(read).toHaveBeenCalledTimes(1);
    reconciler.close();
  });
});
