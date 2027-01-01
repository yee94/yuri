import { describe, expect, it } from 'vitest';
import {
  LOCAL_SOURCE_INSTANCE,
  buildTaskCommandPayload,
  canDispatchTaskAction,
  filterTasks,
  groupTasksByDay,
  hasTaskExtraDetail,
  listTaskDevices,
  localTasksPayloadSignature,
  markRemoteTasksOffline,
  mergeTaskSnapshots,
  parseTask,
  parseTaskCommandResponse,
  parseTasksResponse,
  reconcileTaskRevision,
  sanitizeLocalTaskForGateway,
  sanitizeLocalTasksForGateway,
  selectQuickTasks,
  shouldRevealTask,
  sortTasks,
  summarizeTasks,
  taskCategory,
  taskKey,
  type Task,
} from './task-center-core';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    sourceInstance: 'inst-a',
    deviceName: 'MacBook',
    kind: 'memory',
    state: 'running',
    updatedAt: 1_700_000_000_000,
    revision: 1,
    actions: [],
    ...overrides,
  };
}

describe('task-center-core parsing and validation', () => {
  it('parses valid tasks, preserves known phases, drops unknown phases and missing totals', () => {
    const parsed = parseTask({
      id: 'mem-1',
      sourceInstance: 'gw-1',
      deviceName: 'Mac mini',
      kind: 'memory',
      state: 'running',
      updatedAt: 1_700_000_001_000,
      revision: 3,
      actions: ['pause', 'invalid-action', 'pause'],
      progress: { completed: 12, unit: 'sessions' },
      phase: 'model_dispatched',
      detail: {
        modelID: 'gpt-5-mini',
        sid: 's1',
        sessionTitle: '侧栏任务交互',
        retryCount: 1,
        days: 30,
      },
    });
    expect(parsed).toEqual({
      id: 'mem-1',
      sourceInstance: 'gw-1',
      deviceName: 'Mac mini',
      kind: 'memory',
      state: 'running',
      updatedAt: 1_700_000_001_000,
      revision: 3,
      actions: ['pause'],
      progress: { completed: 12, unit: 'sessions' },
      phase: 'model_dispatched',
      detail: {
        modelID: 'gpt-5-mini',
        sid: 's1',
        sessionTitle: '侧栏任务交互',
        retryCount: 1,
        days: 30,
      },
    });

    const unknownPhase = parseTask({
      id: 'u-1',
      sourceInstance: 'gw-1',
      kind: 'client-update',
      state: 'failed',
      updatedAt: 100,
      revision: 1,
      actions: ['retry'],
      phase: 'ECONNREFUSED: raw stack trace',
      progress: { completed: 50, total: 0, unit: 'percent' },
    });
    expect(unknownPhase?.phase).toBeUndefined();
    expect(unknownPhase?.progress).toEqual({ completed: 50, unit: 'percent' });

    const unknownState = parseTask({
      id: 'u-2',
      sourceInstance: 'gw-1',
      kind: 'voice-download',
      state: 'unknown',
      updatedAt: 100,
      revision: 1,
      actions: ['retry'],
    });
    expect(unknownState?.actions).toEqual([]);
  });

  it('rejects malformed payloads rather than treating failures as empty success', () => {
    expect(parseTasksResponse(null)).toBeNull();
    expect(parseTasksResponse({})).toBeNull();
    expect(parseTasksResponse({ error: 'unavailable' })).toBeNull();
    expect(parseTaskCommandResponse({})).toBeNull();
    expect(parseTaskCommandResponse({ accepted: 'yes' })).toBeNull();
    expect(parseTaskCommandResponse({ accepted: true })).toEqual({ accepted: true });

    const res = parseTasksResponse({
      partial: true,
      tasks: [
        { id: 'bad-kind', sourceInstance: 'gw-1', kind: 'unknown-kind', state: 'running', updatedAt: 1, revision: 1, actions: [] },
        { id: 'ok-1', sourceInstance: 'gw-1', kind: 'swarm-sync', state: 'running', updatedAt: 10, revision: 2, actions: [], detail: { syncedScopes: 1, totalScopes: 2, gaps: 5, mirrorReady: false, missingSources: ['Mac mini'] } },
      ],
    });
    expect(res?.partial).toBe(true);
    expect(res?.tasks).toHaveLength(1);
    expect(res?.tasks[0]?.id).toBe('ok-1');
  });
});

describe('task-center-core local sanitization and dedup signature', () => {
  it('strips sensitive fields and device names before pushing to GW /local and rejects non-local tasks', () => {
    expect(sanitizeLocalTaskForGateway(makeTask({ sourceInstance: 'remote-1' }))).toBeNull();
    expect(sanitizeLocalTaskForGateway(makeTask({ sourceInstance: LOCAL_SOURCE_INSTANCE, state: 'unknown' }))).toBeNull();

    const sanitized = sanitizeLocalTaskForGateway(makeTask({
      id: 'voice-download:whisper-base-int8',
      sourceInstance: LOCAL_SOURCE_INSTANCE,
      deviceName: 'My Private Mac',
      kind: 'voice-download',
      state: 'running',
      revision: 5,
      phase: 'downloading',
      progress: { completed: 42, total: 100, unit: 'percent' },
      detail: {
        modelID: 'whisper-base-int8',
        sid: 'secret-sid',
        sessionTitle: 'Top Secret Financial Report',
        missingSources: ['/Users/private/secret'],
        retryCount: 1,
      },
    }));

    expect(sanitized).toEqual({
      id: 'voice-download:whisper-base-int8',
      sourceInstance: LOCAL_SOURCE_INSTANCE,
      kind: 'voice-download',
      state: 'running',
      updatedAt: 1_700_000_000_000,
      revision: 5,
      actions: [],
      phase: 'downloading',
      progress: { completed: 42, total: 100, unit: 'percent' },
      detail: {
        modelID: 'whisper-base-int8',
        retryCount: 1,
      },
    });
    expect(JSON.stringify(sanitized)).not.toContain('Top Secret');
    expect(JSON.stringify(sanitized)).not.toContain('secret-sid');
    expect(JSON.stringify(sanitized)).not.toContain('/Users/private');
    expect(JSON.stringify(sanitized)).not.toContain('My Private Mac');
  });

  it('produces identical payload signature when only updatedAt ticks without semantic changes', () => {
    const a = sanitizeLocalTasksForGateway([
      makeTask({ id: 'client-update:1.0', sourceInstance: LOCAL_SOURCE_INSTANCE, kind: 'client-update', updatedAt: 1000, revision: 1, progress: { completed: 20, total: 100, unit: 'percent' } }),
    ]);
    const b = sanitizeLocalTasksForGateway([
      makeTask({ id: 'client-update:1.0', sourceInstance: LOCAL_SOURCE_INSTANCE, kind: 'client-update', updatedAt: 2000, revision: 1, progress: { completed: 20, total: 100, unit: 'percent' } }),
    ]);
    const c = sanitizeLocalTasksForGateway([
      makeTask({ id: 'client-update:1.0', sourceInstance: LOCAL_SOURCE_INSTANCE, kind: 'client-update', updatedAt: 2000, revision: 2, progress: { completed: 35, total: 100, unit: 'percent' } }),
    ]);
    expect(localTasksPayloadSignature(a)).toBe(localTasksPayloadSignature(b));
    expect(localTasksPayloadSignature(a)).not.toBe(localTasksPayloadSignature(c));
  });
});

describe('task-center-core merge, revision guards, and offline degradation', () => {
  it('uses the Host installation state over the download fallback and never uploads gateway-owned tasks', () => {
    const local = makeTask({ id: 'host-update:1.2', kind: 'host-update', sourceInstance: 'local', state: 'completed' });
    const host = makeTask({ ...local, state: 'running', phase: 'installing', sourceInstance: 'gw-self' });
    expect(sanitizeLocalTasksForGateway([local, makeTask({ sourceInstance: 'local', kind: 'session-index' })])).toEqual([]);
    expect(mergeTaskSnapshots({ localTasks: [local], remoteTasks: [host], selfInstanceId: 'gw-self' })).toEqual([host]);
  });

  it('deduplicates local tasks echoed back from GW under selfInstanceId while keeping local authority', () => {
    const localClient = makeTask({
      id: 'client-update:1.2.0',
      sourceInstance: LOCAL_SOURCE_INSTANCE,
      deviceName: undefined,
      kind: 'client-update',
      state: 'running',
      revision: 10,
      progress: { completed: 64, total: 100, unit: 'percent' },
      actions: [],
    });
    const gwEcho = makeTask({
      id: 'client-update:1.2.0',
      sourceInstance: 'gw-self',
      deviceName: 'Mac mini',
      kind: 'client-update',
      state: 'running',
      revision: 9,
      progress: { completed: 50, total: 100, unit: 'percent' },
      actions: [],
    });
    const gwMemory = makeTask({
      id: 'mem-job-1',
      sourceInstance: 'gw-self',
      deviceName: 'Mac mini',
      kind: 'memory',
      state: 'running',
      revision: 2,
    });
    const remoteSync = makeTask({
      id: 'sync-1',
      sourceInstance: 'gw-remote',
      deviceName: 'MacBook',
      kind: 'swarm-sync',
      state: 'running',
      revision: 4,
    });

    const merged = mergeTaskSnapshots({
      localTasks: [localClient],
      remoteTasks: [gwEcho, gwMemory, remoteSync],
      selfInstanceId: 'gw-self',
      localDeviceName: 'Mac mini',
    });

    expect(merged.map(t => `${t.sourceInstance}:${t.id}`)).toEqual([
      'local:client-update:1.2.0',
      'gw-self:mem-job-1',
      'gw-remote:sync-1',
    ]);
    expect(merged[0]?.deviceName).toBe('Mac mini');
    expect(merged[0]?.progress?.completed).toBe(64);
  });

  it('rejects stale revisions and refuses to revert terminal state on same revision', () => {
    const newer = makeTask({ id: 't1', revision: 5, state: 'running', progress: { completed: 80, total: 100, unit: 'percent' } });
    const older = makeTask({ id: 't1', revision: 4, state: 'running', progress: { completed: 10, total: 100, unit: 'percent' } });
    expect(reconcileTaskRevision(newer, older)).toBe(newer);

    const terminal = makeTask({ id: 't1', revision: 5, state: 'completed', actions: [] });
    const lateRunning = makeTask({ id: 't1', revision: 5, state: 'running', actions: ['pause'] });
    expect(reconcileTaskRevision(terminal, lateRunning)).toBe(terminal);

    const reopened = makeTask({ id: 't1', revision: 6, state: 'running', actions: ['pause'] });
    expect(reconcileTaskRevision(terminal, reopened)).toBe(reopened);
  });

  it('preserves confirmed terminal remote tasks on disconnect and marks unfinished remote tasks unknown with actions cleared', () => {
    const remoteRunning = makeTask({ id: 'r1', sourceInstance: 'gw-2', state: 'running', actions: ['pause'], updatedAt: 1234 });
    const remoteFailed = makeTask({ id: 'r2', sourceInstance: 'gw-2', state: 'failed', actions: ['retry'], updatedAt: 1235 });
    const remoteCompleted = makeTask({ id: 'r3', sourceInstance: 'gw-2', state: 'completed', actions: [], updatedAt: 1236 });
    const localRunning = makeTask({ id: 'l1', sourceInstance: LOCAL_SOURCE_INSTANCE, kind: 'client-update', state: 'running', actions: [], updatedAt: 1237 });

    const degraded = markRemoteTasksOffline([remoteRunning, remoteFailed, remoteCompleted, localRunning]);
    expect(degraded[0]).toMatchObject({ id: 'r1', state: 'unknown', actions: [], updatedAt: 1234 });
    expect(degraded[1]).toMatchObject({ id: 'r2', state: 'failed', actions: [], updatedAt: 1235 });
    expect(degraded[2]).toMatchObject({ id: 'r3', state: 'completed', actions: [], updatedAt: 1236 });
    expect(degraded[3]).toMatchObject({ id: 'l1', state: 'running', updatedAt: 1237 });
    expect(hasTaskExtraDetail(degraded[0]!)).toBe(false);
    expect(canDispatchTaskAction(degraded[1]!, 'retry')).toBe(false);
  });
});

describe('task-center-core sorting, quick view, filtering, summary, day grouping, and reveal delay', () => {
  it('orders by attention -> running -> waiting/paused -> completed and stays stable within a group as progress changes', () => {
    const a = makeTask({ id: 'a', state: 'running', updatedAt: 100, progress: { completed: 10, total: 100, unit: 'percent' } });
    const b = makeTask({ id: 'b', state: 'running', updatedAt: 200, progress: { completed: 90, total: 100, unit: 'percent' } });
    const f = makeTask({ id: 'f', state: 'failed', actions: ['retry'], updatedAt: 50 });
    const w = makeTask({ id: 'w', state: 'paused', actions: ['resume'], updatedAt: 300 });
    const d1 = makeTask({ id: 'd1', state: 'completed', updatedAt: 400 });
    const d2 = makeTask({ id: 'd2', state: 'completed', updatedAt: 500 });

    const stableOrder = new Map<string, number>([
      [taskKey(b), 1],
      [taskKey(a), 2],
    ]);

    const first = sortTasks([a, b, f, w, d1, d2], stableOrder);
    expect(first.map(t => t.id)).toEqual(['f', 'b', 'a', 'w', 'd2', 'd1']);

    // Progress and updatedAt advance on 'a' — same-group order must NOT jump!
    const aAdvanced = makeTask({ ...a, updatedAt: 999, progress: { completed: 95, total: 100, unit: 'percent' } });
    const second = sortTasks([aAdvanced, b, f, w, d1, d2], stableOrder);
    expect(second.map(t => t.id)).toEqual(['f', 'b', 'a', 'w', 'd2', 'd1']);

    // Quick view takes at most 3 items, attention first
    expect(selectQuickTasks([a, b, f, w, d1, d2], 3, stableOrder).map(t => t.id)).toEqual(['f', 'b', 'a']);
  });

  it('computes badge summary: progress ring only for single running measured task, never averages multiple tasks', () => {
    const single = summarizeTasks([
      makeTask({ id: 'u1', kind: 'client-update', state: 'running', progress: { completed: 64, total: 100, unit: 'percent' } }),
      makeTask({ id: 'done', kind: 'memory', state: 'completed' }),
    ]);
    expect(single).toEqual({
      total: 2,
      unfinished: 1,
      active: 1,
      failed: 0,
      singleMeasuredPercent: 64,
      visibleInBadge: true,
    });

    const singleDirs = summarizeTasks([
      makeTask({ id: 'idx', kind: 'session-index', state: 'running', progress: { completed: 3, total: 12, unit: 'directories' } }),
    ]);
    expect(singleDirs.singleMeasuredPercent).toBe(25);

    const multi = summarizeTasks([
      makeTask({ id: 'u1', kind: 'client-update', state: 'running', progress: { completed: 64, total: 100, unit: 'percent' } }),
      makeTask({ id: 'u2', kind: 'memory-backfill', state: 'running', progress: { completed: 10, total: 100, unit: 'sessions' } }),
    ]);
    expect(multi.unfinished).toBe(2);
    expect(multi.singleMeasuredPercent).toBeNull();

    const unmeasured = summarizeTasks([
      makeTask({ id: 'sync', kind: 'swarm-sync', state: 'running', progress: { completed: 5, unit: 'sessions' } }),
    ]);
    expect(unmeasured.singleMeasuredPercent).toBeNull();

    const idle = summarizeTasks([makeTask({ id: 'done', state: 'completed' })]);
    expect(idle.unfinished).toBe(0);
    expect(idle.visibleInBadge).toBe(false);
  });

  it('filters by category, device, and search query, groups by calendar day, and delays transient incremental tasks', () => {
    const now = new Date(2027, 0, 5, 15, 0, 0).getTime();
    const todayTs = new Date(2027, 0, 5, 14, 12, 0).getTime();
    const yesterdayTs = new Date(2027, 0, 4, 19, 4, 0).getTime();

    const tasks: Task[] = [
      makeTask({ id: 'dl-1', kind: 'client-update', deviceName: 'Mac mini', updatedAt: todayTs }),
      makeTask({ id: 'mem-1', kind: 'memory-backfill', deviceName: 'MacBook', updatedAt: todayTs - 60_000, detail: { modelID: 'gpt-5-mini', days: 30 } }),
      makeTask({ id: 'sync-1', kind: 'swarm-sync', deviceName: 'MacBook', updatedAt: yesterdayTs, detail: { syncedScopes: 1, totalScopes: 2 } }),
      makeTask({ id: 'host-1', kind: 'host-update', deviceName: 'Linux Dev', updatedAt: yesterdayTs - 10_000 }),
    ];

    expect(taskCategory('voice-download')).toBe('downloads');
    expect(taskCategory('memory-backfill')).toBe('memory');
    expect(taskCategory('host-update')).toBe('devices');

    expect(filterTasks(tasks, { category: 'memory' }).map(t => t.id)).toEqual(['mem-1']);
    expect(filterTasks(tasks, { device: 'MacBook' }).map(t => t.id)).toEqual(['mem-1', 'sync-1']);
    expect(filterTasks(tasks, { query: 'gpt-5' }).map(t => t.id)).toEqual(['mem-1']);
    expect(listTaskDevices(tasks).map(d => d.label)).toEqual(['Mac mini', 'MacBook', 'Linux Dev']);

    const groups = groupTasksByDay(tasks, now);
    expect(groups.map(g => g.kind)).toEqual(['today', 'yesterday']);
    expect(groups[0]?.tasks.map(t => t.id)).toEqual(['dl-1', 'mem-1']);
    expect(groups[1]?.tasks.map(t => t.id)).toEqual(['sync-1', 'host-1']);

    // Transient reveal delay
    const shortSync = makeTask({ id: 's', kind: 'swarm-sync', state: 'running' });
    expect(shouldRevealTask(shortSync, 1000, 1200, false, 600)).toBe(false);
    expect(shouldRevealTask(shortSync, 1000, 1700, false, 600)).toBe(true);
    expect(shouldRevealTask(shortSync, 1000, 1100, true, 600)).toBe(true);
    expect(shouldRevealTask(makeTask({ id: 'f', kind: 'swarm-sync', state: 'failed' }), 1000, 1100, false, 600)).toBe(true);
    expect(shouldRevealTask(makeTask({ id: 'dl', kind: 'client-update', state: 'running' }), 1000, 1100, false, 600)).toBe(true);

    expect(buildTaskCommandPayload(tasks[1]!, 'pause', 'cmd-1')).toEqual({
      id: 'mem-1',
      sourceInstance: 'inst-a',
      revision: 1,
      action: 'pause',
      commandId: 'cmd-1',
    });
  });
});
