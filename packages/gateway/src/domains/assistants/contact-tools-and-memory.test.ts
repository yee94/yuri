import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openSqliteDb, type SqliteDb } from '../../core/sqlite.ts';
import { AssignError, assignSession, executionSessionKey } from './assign.ts';
import { createSessionCardPart } from './cards.ts';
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
import { createContactTools, createNotifyUserTool, createStaySilentTool } from './contact-tools.ts';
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
    expect(window.startOrdinal).toBeGreaterThanOrEqual(CONTACT_LLM_ALIGN_STEP);
    expect(window.startOrdinal! % CONTACT_LLM_ALIGN_STEP).toBeLessThanOrEqual(1);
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
      'read_session', 'reference_resource', 'schedule_task', 'search_memory', 'stay_silent', 'steer_session',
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
  it('groups yuri tools and adds a remote project through the exact target', async () => {
    const remoteHostGateway = {
      supported: true,
      list: async () => ({ supported: true, hubId: 'hub', hosts: [], projects: [] }),
      acquireTask: async () => ({}),
      registerProject: vi.fn(async () => ({ project: { id: 'p', path: '/srv/app' }, created: true })),
    };
    const tools = createYuriContactTools({ registerProject: async () => ({}), remoteHostGateway });
    expect(createYuriContactToolGroups(tools).map((group) => group.id)).toEqual(['yuri.projects']);
    const add = tools.find((tool) => tool.name === 'register_remote_project')!;
    expect((await add.execute('call', { target, path: '/srv/app' })).details).toMatchObject({ created: true, target });
    expect((await add.execute('call', { target: { ...target, hubId: 'other' }, path: '/srv/app' })).details)
      .toEqual(expect.objectContaining({ error: 'remote_target_mismatch' }));
    expect(remoteHostGateway.registerProject).toHaveBeenCalledTimes(1);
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
