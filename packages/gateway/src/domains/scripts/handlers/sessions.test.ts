import { describe, expect, it, vi } from 'vitest';
import { ScriptCallError, type JsonValue, type ScriptCallContext } from '../contract.ts';
import { makeSessionsHandlers, type SessionsHandlerDeps } from './sessions.ts';

const target = { hubId: 'hub', hostId: 'host', instanceId: 'inst' };

const makeCtx = (over: Partial<ScriptCallContext> = {}, signal = new AbortController().signal): ScriptCallContext => ({
  runId: 'run_1',
  trigger: 'adhoc',
  caller: { kind: 'user' },
  task: null,
  signal,
  ...over,
});

function makeDeps(over: Partial<SessionsHandlerDeps> = {}) {
  const deps = {
    resolveDirectory: vi.fn(async (input: { project?: string; directory?: string }) => {
      if (input.project === 'missing') throw new ScriptCallError('project_not_found', 'no project');
      return input.directory ?? `/work/${input.project}`;
    }),
    listSessions: vi.fn(async () => ({
      items: [
        { sessionID: 's1', title: 'T', directory: '/work/p', updatedAt: 5, status: 'idle' as const, settled: false, pinned: true, archivedAt: null },
      ],
      nextCursor: 'c2',
    })),
    listActiveSessions: vi.fn(async () => []),
    readSession: vi.fn(async () => ({ messages: [] })),
    sessionChanges: vi.fn(async () => ({ files: [] })),
    createSession: vi.fn(async (input: { directory?: string; reuse?: string; title?: string }) => ({
      sessionID: input.reuse ?? 'new_1',
      directory: input.directory ?? '/work/existing',
      messageID: 'msg_1',
      ...(input.title ? { title: input.title } : {}),
    })),
    promptSession: vi.fn(async (input: { sessionID: string }) => ({ sessionID: input.sessionID, messageID: 'msg_p' })),
    getSessionState: vi.fn(async () => ({ settled: true, status: 'succeeded' as const })),
    stopSession: vi.fn(async () => ({ aborted: true })),
    forkSession: vi.fn(async () => ({ sessionID: 'f1' })),
    updateSession: vi.fn(async () => ({ updated: true })),
    archiveSession: vi.fn(async () => ({ archived: true })),
    setSettled: vi.fn(async () => ({ settled: true })),
    removeSession: vi.fn(async () => ({ deleted: true })),
    importSession: vi.fn(async () => ({ sessionID: 'imp' })),
    resolveAssistant: vi.fn(async () => ({ assistantID: 'ast_1', name: 'Bot' })),
    watchSession: vi.fn(async () => ({ watched: true })),
    configureProjectWatch: vi.fn(async () => ({ configured: true })),
    waitPollMs: 1,
    sleep: vi.fn(async () => {}),
    ...over,
  };
  return { deps: deps as Record<string, any>, handlers: makeSessionsHandlers(deps as unknown as SessionsHandlerDeps) };
}

const call = (handlers: ReturnType<typeof makeDeps>['handlers'], name: string, args: JsonValue[], ctx = makeCtx()) =>
  handlers[name]!(args, ctx);

describe('sessions.create model selection', () => {
  const picked = { providerID: 'p1', modelID: 'm-a', variant: 'high' };

  it('accepts a models.pick result and uses its variant', async () => {
    const { handlers, deps } = makeDeps();
    await call(handlers, 'sessions.create', [{ directory: '/work/p', prompt: 'go', model: picked }]);
    expect(deps.createSession.mock.calls[0]![0]).toMatchObject({ model: picked, variant: 'high' });
  });

  it('lets an explicit variant option win over model.variant', async () => {
    const { handlers, deps } = makeDeps();
    await call(handlers, 'sessions.create', [{ directory: '/work/p', prompt: 'go', model: picked, variant: 'low' }]);
    expect(deps.createSession.mock.calls[0]![0]).toMatchObject({ variant: 'low' });
  });

  it('adds no variant for a model without one and still rejects unknown model keys', async () => {
    const { handlers, deps } = makeDeps();
    await call(handlers, 'sessions.create', [{ directory: '/work/p', prompt: 'go', model: { providerID: 'p1', modelID: 'm-a' } }]);
    expect(deps.createSession.mock.calls[0]![0]).not.toHaveProperty('variant');
    await expect(
      call(handlers, 'sessions.create', [{ directory: '/work/p', prompt: 'go', model: { providerID: 'p1', modelID: 'm-a', extra: 1 } }]),
    ).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('passes a picked qaModel variant to watchProject', async () => {
    const { handlers, deps } = makeDeps();
    await call(handlers, 'sessions.watchProject', ['prj_1', 'Bot', { enabled: true, instructions: 'Watch it', qaModel: picked, fixerModel: 'p1/m-a' }]);
    expect(deps.configureProjectWatch.mock.calls[0]![0]).toMatchObject({ qaModel: picked, fixerModel: 'p1/m-a' });
  });
});

describe('sessions.list', () => {
  it('returns the union fields with a cursor page', async () => {
    const { handlers, deps } = makeDeps();
    const out = (await call(handlers, 'sessions.list', [{ project: 'p', limit: 5 }])) as { items: unknown[]; nextCursor: string };
    expect(out.nextCursor).toBe('c2');
    expect(out.items[0]).toEqual({
      sessionID: 's1', title: 'T', directory: '/work/p', updatedAt: 5, status: 'idle', settled: false, pinned: true, archivedAt: null,
    });
    expect(deps.listSessions.mock.calls[0]![0]).toMatchObject({ directory: '/work/p', limit: 5 });
  });

  it('rejects bad status and unknown keys', async () => {
    const { handlers } = makeDeps();
    await expect(call(handlers, 'sessions.list', [{ status: 'bogus' }])).rejects.toMatchObject({ code: 'validation_error' });
    await expect(call(handlers, 'sessions.list', [{ traget: target }])).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('propagates project_not_found', async () => {
    const { handlers } = makeDeps();
    await expect(call(handlers, 'sessions.list', [{ project: 'missing' }])).rejects.toMatchObject({ code: 'project_not_found' });
  });

  it('fails closed on a malformed target and never calls deps', async () => {
    const { handlers, deps } = makeDeps();
    await expect(call(handlers, 'sessions.list', [{ target: { hubId: 'hub' } }])).rejects.toMatchObject({ code: 'validation_error' });
    await expect(call(handlers, 'sessions.list', [{ target: null }])).rejects.toMatchObject({ code: 'validation_error' });
    expect(deps.listSessions).not.toHaveBeenCalled();
  });

  it('passes a valid remote target through', async () => {
    const { handlers, deps } = makeDeps();
    await call(handlers, 'sessions.list', [{ target }]);
    expect(deps.listSessions.mock.calls[0]![0]).toMatchObject({ target });
  });
});

describe('sessions.read / stop', () => {
  it('reads with bounded limit and remote target', async () => {
    const { handlers, deps } = makeDeps();
    await call(handlers, 'sessions.read', ['s1', { limit: 10, target }]);
    expect(deps.readSession.mock.calls[0]![0]).toMatchObject({ sessionID: 's1', limit: 10, target });
    await expect(call(handlers, 'sessions.read', ['s1', { limit: 99 }])).rejects.toMatchObject({ code: 'validation_error' });
    await expect(call(handlers, 'sessions.read', [''])).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('stop rejects a malformed target', async () => {
    const { handlers, deps } = makeDeps();
    await expect(call(handlers, 'sessions.stop', ['s1', { target: { hubId: 'h', hostId: 'x' } }])).rejects.toMatchObject({ code: 'validation_error' });
    expect(deps.stopSession).not.toHaveBeenCalled();
  });
});

describe('sessions.create provenance', () => {
  const createInput = (deps: ReturnType<typeof makeDeps>['deps']) => deps.createSession.mock.calls[0]![0] as Record<string, unknown>;

  it('scheduled task run writes scheduledTask metadata and a task title', async () => {
    const { handlers, deps } = makeDeps();
    const ctx = makeCtx({ trigger: 'scheduled', task: { taskId: 't1', projectId: 'p1', name: 'Nightly' } });
    await call(handlers, 'sessions.create', [{ project: 'p', prompt: 'go' }], ctx);
    const input = createInput(deps);
    expect(input.metadata).toEqual({ yuri: { scheduledTask: { taskID: 't1', projectId: 'p1', runId: 'run_1' } } });
    expect(String(input.title)).toContain('Nightly');
  });

  it('manual task run is marked like a scheduled run', async () => {
    const { handlers, deps } = makeDeps();
    const ctx = makeCtx({ trigger: 'manual', task: { taskId: 't1', projectId: '', name: 'Manual' } });
    await call(handlers, 'sessions.create', [{ directory: '/w', prompt: 'go' }], ctx);
    expect(createInput(deps).metadata).toEqual({ yuri: { scheduledTask: { taskID: 't1', projectId: '', runId: 'run_1' } } });
  });

  it('an explicit title overrides the default task title but keeps metadata', async () => {
    const { handlers, deps } = makeDeps();
    const ctx = makeCtx({ trigger: 'scheduled', task: { taskId: 't1', projectId: 'p1', name: 'Nightly' } });
    await call(handlers, 'sessions.create', [{ project: 'p', prompt: 'go', title: 'Mine' }], ctx);
    expect(createInput(deps).title).toBe('Mine');
    expect(createInput(deps).metadata).toBeDefined();
  });

  it('scheduled and trigger runs opt into outer visibility via visible: true without [Scheduled] title prefix', async () => {
    const sched = makeDeps();
    const schedCtx = makeCtx({ trigger: 'scheduled', task: { taskId: 't1', projectId: 'p1', name: 'CNB Issue 自动修复' } });
    await call(sched.handlers, 'sessions.create', [{ project: 'p', prompt: 'go', visible: true }], schedCtx);
    expect(createInput(sched.deps).metadata).toEqual({
      yuri: { scheduledTask: { taskID: 't1', projectId: 'p1', runId: 'run_1', visible: true } },
    });
    expect(createInput(sched.deps).title).toBe('CNB Issue 自动修复');

    const named = makeDeps();
    await call(named.handlers, 'sessions.create', [{ project: 'p', prompt: 'go', title: 'CNB Issue #13: Fix', visible: true }], schedCtx);
    expect(createInput(named.deps).title).toBe('CNB Issue #13: Fix');
    expect(createInput(named.deps).metadata).toEqual({
      yuri: { scheduledTask: { taskID: 't1', projectId: 'p1', runId: 'run_1', visible: true } },
    });

    const trig = makeDeps();
    const trigCtx = makeCtx({
      trigger: 'event',
      assistantTrigger: { triggerId: 'trg_1', assistantId: 'ast_1', name: 'Follow up', causalDepth: 1 },
    });
    await call(trig.handlers, 'sessions.create', [{ project: 'p', prompt: 'go', visible: true }], trigCtx);
    expect(createInput(trig.deps).metadata).toEqual({
      yuri: {
        assistantTrigger: { triggerId: 'trg_1', assistantId: 'ast_1', runId: 'run_1', causalDepth: 2, visible: true },
        assistant: { assistantID: 'ast_1' },
      },
    });
    expect(createInput(trig.deps).title).toBe('Follow up');
  });

  it('adhoc runs default to hidden and opt into outer visibility with visible: true', async () => {
    const hiddenAssistant = makeDeps();
    await call(
      hiddenAssistant.handlers,
      'sessions.create',
      [{ project: 'p', prompt: 'go' }],
      makeCtx({ caller: { kind: 'assistant', assistantID: 'ast_9' } }),
    );
    expect(createInput(hiddenAssistant.deps).metadata).toEqual({ yuri: { assistant: { assistantID: 'ast_9' } } });
    expect(createInput(hiddenAssistant.deps).title).toBeUndefined();

    const visibleAssistant = makeDeps();
    await call(
      visibleAssistant.handlers,
      'sessions.create',
      [{ project: 'p', prompt: 'go', visible: true }],
      makeCtx({ caller: { kind: 'assistant', assistantID: 'ast_9' } }),
    );
    expect(createInput(visibleAssistant.deps).metadata).toEqual({
      yuri: { assistant: { assistantID: 'ast_9' }, assigned: { from: 'contact', assistantID: 'ast_9' } },
    });

    for (const caller of [{ kind: 'user' }, { kind: 'session', sessionID: 'sx' }] as const) {
      const hidden = makeDeps();
      await call(hidden.handlers, 'sessions.create', [{ project: 'p', prompt: 'go' }], makeCtx({ caller }));
      expect(createInput(hidden.deps).metadata).toEqual({ yuri: { script: { runId: 'run_1', visible: false } } });

      const visible = makeDeps();
      await call(visible.handlers, 'sessions.create', [{ project: 'p', prompt: 'go', visible: true }], makeCtx({ caller }));
      expect(createInput(visible.deps).metadata).toBeUndefined();
    }

    const invalidRun = makeDeps();
    await expect(
      call(invalidRun.handlers, 'sessions.create', [{ project: 'p', prompt: 'go', visible: 'yes' as unknown as boolean }]),
    ).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('script arguments cannot inject metadata', async () => {
    const { handlers } = makeDeps();
    await expect(
      call(handlers, 'sessions.create', [{ project: 'p', prompt: 'go', metadata: { yuri: {} } }]),
    ).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('reuse never rewrites metadata or title', async () => {
    const { handlers, deps } = makeDeps();
    const ctx = makeCtx({ trigger: 'scheduled', task: { taskId: 't1', projectId: 'p1', name: 'Nightly' } });
    await call(handlers, 'sessions.create', [{ reuse: 's_old', prompt: 'more' }], ctx);
    const input = createInput(deps);
    expect(input.reuse).toBe('s_old');
    expect(input.metadata).toBeUndefined();
    expect(input.title).toBeUndefined();
  });
});

describe('sessions.create behavior', () => {
  it('requires a project or directory unless reusing', async () => {
    const { handlers } = makeDeps();
    await expect(call(handlers, 'sessions.create', [{ prompt: 'go' }])).rejects.toMatchObject({ code: 'validation_error' });
    await expect(call(handlers, 'sessions.create', [{ project: 'p', directory: '/x', prompt: 'go' }])).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('wait without a prompt is rejected', async () => {
    const { handlers } = makeDeps();
    await expect(call(handlers, 'sessions.create', [{ project: 'p', wait: true }])).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('wait polls until settled and throws session_failed on failure by default (opt out with failOnError: false)', async () => {
    const states = [{ settled: false }, null, { settled: true, status: 'failed' as const, error: 'boom' }];
    const getSessionState = vi.fn(async () => states.shift() ?? null);
    const { handlers, deps } = makeDeps({ getSessionState } as Partial<SessionsHandlerDeps>);
    await expect(
      call(handlers, 'sessions.create', [{ project: 'p', prompt: 'go', wait: true }]),
    ).rejects.toMatchObject({ code: 'session_failed', message: 'boom' });
    expect(getSessionState).toHaveBeenCalledTimes(3);
    expect(deps.sleep).toHaveBeenCalledTimes(2);
    expect((getSessionState.mock.calls[0] as unknown[])[0]).toMatchObject({ sinceMessageID: 'msg_1' });

    const optOut = makeDeps({ getSessionState: vi.fn(async () => ({ settled: true, status: 'failed' as const, error: 'boom' })) } as Partial<SessionsHandlerDeps>);
    const out = (await call(optOut.handlers, 'sessions.create', [{ project: 'p', prompt: 'go', wait: true, failOnError: false }])) as Record<string, unknown>;
    expect(out).toMatchObject({ sessionID: 'new_1', status: 'failed', error: 'boom' });
  });

  it('wait honors the run signal without a deadline', async () => {
    const controller = new AbortController();
    const { handlers } = makeDeps({
      getSessionState: vi.fn(async () => ({ settled: false })),
      sleep: vi.fn(async (_ms: number, signal: AbortSignal) => {
        controller.abort(new Error('cancelled'));
        signal.throwIfAborted();
      }),
    } as Partial<SessionsHandlerDeps>);
    await expect(
      call(handlers, 'sessions.create', [{ project: 'p', prompt: 'go', wait: true }], makeCtx({}, controller.signal)),
    ).rejects.toThrow('cancelled');
  });

  it('remote target is forwarded; malformed target fails before any side effect', async () => {
    const { handlers, deps } = makeDeps();
    await call(handlers, 'sessions.create', [{ directory: '/r', prompt: 'go', target }]);
    expect(deps.createSession.mock.calls[0]![0]).toMatchObject({ target });
    const bad = makeDeps();
    await expect(call(bad.handlers, 'sessions.create', [{ directory: '/r', prompt: 'go', target: { hubId: 'h', hostId: 'x', instanceId: '' } }])).rejects.toMatchObject({ code: 'validation_error' });
    expect(bad.deps.createSession).not.toHaveBeenCalled();
  });

  it('reportTo registers a watch and reports a watch failure without losing the session', async () => {
    const ok = makeDeps();
    const out = (await call(ok.handlers, 'sessions.create', [{ project: 'p', prompt: 'go', reportTo: 'Bot' }])) as Record<string, unknown>;
    expect(out.reportTo).toMatchObject({ assistantID: 'ast_1' });
    expect(ok.deps.watchSession).toHaveBeenCalled();

    const failing = makeDeps({ watchSession: vi.fn(async () => { throw new ScriptCallError('upstream_error', 'x'); }) } as Partial<SessionsHandlerDeps>);
    const res = (await call(failing.handlers, 'sessions.create', [{ project: 'p', prompt: 'go', reportTo: 'Bot' }])) as Record<string, unknown>;
    expect(res.sessionID).toBe('new_1');
    expect(res.watchError).toMatchObject({ code: 'upstream_error' });
  });

  it('maps service errors onto ScriptCallError codes', async () => {
    const { handlers } = makeDeps({
      createSession: vi.fn(async () => { throw Object.assign(new Error('nope'), { code: 'remote_unavailable' }); }),
    } as Partial<SessionsHandlerDeps>);
    await expect(call(handlers, 'sessions.create', [{ project: 'p', prompt: 'go' }])).rejects.toMatchObject({ code: 'remote_unavailable' });
  });
});

describe('sessions.wait / prompt / misc', () => {
  it('wait returns idle for a succeeded session and not_found for a missing one', async () => {
    const { handlers } = makeDeps();
    expect(await call(handlers, 'sessions.wait', ['s1'])).toMatchObject({ sessionID: 's1', status: 'idle' });
    const missing = makeDeps({ getSessionState: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'not_found' }); }) } as Partial<SessionsHandlerDeps>);
    await expect(call(missing.handlers, 'sessions.wait', ['s1'])).rejects.toMatchObject({ code: 'not_found' });
  });

  it('wait ignores sessions with active children', async () => {
    const states = [{ settled: true, hasActiveChildren: true }, { settled: true, status: 'succeeded' as const }];
    const { handlers, deps } = makeDeps({ getSessionState: vi.fn(async () => states.shift() ?? null) } as Partial<SessionsHandlerDeps>);
    await call(handlers, 'sessions.wait', ['s1']);
    expect(deps.sleep).toHaveBeenCalledTimes(1);
  });

  it('prompt waits only after admission and passes sinceMessageID', async () => {
    const { handlers, deps } = makeDeps();
    const out = await call(handlers, 'sessions.prompt', ['s1', 'hello', { wait: true }]);
    expect(out).toMatchObject({ sessionID: 's1', messageID: 'msg_p', status: 'idle' });
    expect((deps.getSessionState.mock.calls[0] as unknown[])[0]).toMatchObject({ sinceMessageID: 'msg_p' });
    await expect(call(handlers, 'sessions.prompt', ['s1', '  '])).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('wait and prompt throw session_failed on failure by default and respect failOnError: false', async () => {
    const failedState = () => vi.fn(async () => ({ settled: true, status: 'failed' as const, error: 'tool crashed' }));
    const { handlers: h1 } = makeDeps({ getSessionState: failedState() } as Partial<SessionsHandlerDeps>);
    await expect(call(h1, 'sessions.wait', ['s1'])).rejects.toMatchObject({ code: 'session_failed', message: 'tool crashed' });
    await expect(call(h1, 'sessions.wait', ['s1', { failOnError: false }])).resolves.toMatchObject({ sessionID: 's1', status: 'failed', error: 'tool crashed' });

    const { handlers: h2 } = makeDeps({ getSessionState: failedState() } as Partial<SessionsHandlerDeps>);
    await expect(call(h2, 'sessions.prompt', ['s1', 'hello', { wait: true }])).rejects.toMatchObject({ code: 'session_failed', message: 'tool crashed' });
    await expect(call(h2, 'sessions.prompt', ['s1', 'hello', { wait: true, failOnError: false }])).resolves.toMatchObject({ sessionID: 's1', status: 'failed', error: 'tool crashed' });
  });

  it('archive/unarchive/settle/update/import validate and delegate', async () => {
    const { handlers, deps } = makeDeps();
    await call(handlers, 'sessions.archive', ['s1']);
    await call(handlers, 'sessions.unarchive', ['s1', { target }]);
    expect(deps.archiveSession.mock.calls.map((c: unknown) => (c as unknown[])[0])).toMatchObject([{ archived: true }, { archived: false, target }]);
    await call(handlers, 'sessions.settle', ['s1']);
    await call(handlers, 'sessions.unsettle', ['s1']);
    expect(deps.setSettled.mock.calls.map((c: unknown) => (c as unknown[])[0])).toMatchObject([{ settled: true }, { settled: false }]);
    await expect(call(handlers, 'sessions.update', ['s1', {}])).rejects.toMatchObject({ code: 'validation_error' });
    await call(handlers, 'sessions.update', ['s1', { pinned: true }]);
    await expect(call(handlers, 'sessions.import', [{ directory: 'relative', messages: [] }])).rejects.toMatchObject({ code: 'validation_error' });
  });

  it('watchProject requires enabled and instructions when enabling', async () => {
    const { handlers, deps } = makeDeps();
    await expect(call(handlers, 'sessions.watchProject', ['p1', 'Bot', {}])).rejects.toMatchObject({ code: 'validation_error' });
    await expect(call(handlers, 'sessions.watchProject', ['p1', 'Bot', { enabled: true }])).rejects.toMatchObject({ code: 'validation_error' });
    await call(handlers, 'sessions.watchProject', ['p1', 'Bot', { enabled: true, instructions: 'check' }]);
    expect(deps.configureProjectWatch.mock.calls[0]![0]).toMatchObject({ projectId: 'p1', assistantID: 'ast_1', enabled: true });
  });
});
