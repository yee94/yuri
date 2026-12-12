import { describe, expect, it } from 'vitest';
import { listIndexedSessions, type SessionIndexSnapshotLike } from './session-list.ts';
import { probeSessionState } from './session-state.ts';

type Loose = any;

const session = (id: string, updated: number, extra: Loose = {}) => ({
  id,
  title: extra.title ?? `Title ${id}`,
  directory: extra.directory,
  parentID: extra.parentID,
  time: { updated, ...(extra.settled ? { settled: extra.settled } : {}), ...(extra.pinned ? { pinned: extra.pinned } : {}), ...(extra.archived ? { archived: extra.archived } : {}) },
  metadata: { yuri: { sessionStatus: { type: extra.status ?? 'idle' } } },
});

const snapshot: SessionIndexSnapshotLike = {
  directories: [
    { directory: '/work/a', sessions: [session('ses_b', 100, { status: 'busy' }), session('ses_a', 100, { settled: 5 }), session('ses_c', 300), session('ses_child', 400, { parentID: 'ses_c' })] },
    { directory: '/work/a/nested', sessions: [session('ses_n', 200, { pinned: 9, archived: 50 })] },
    { directory: '/work/other', sessions: [session('ses_o', 50, { title: 'Release notes' })] },
  ],
};

describe('listIndexedSessions', () => {
  it('orders by updatedAt desc with a stable session ID tiebreak and skips child sessions', () => {
    const { items } = listIndexedSessions(snapshot, { limit: 10 });
    expect(items.map((row) => row.sessionID)).toEqual(['ses_c', 'ses_n', 'ses_b', 'ses_a', 'ses_o']);
  });

  it('maps the union fields', () => {
    const { items } = listIndexedSessions(snapshot, { limit: 10, directory: '/work/a/nested' });
    expect(items).toEqual([
      { sessionID: 'ses_n', title: 'Title ses_n', directory: '/work/a/nested', updatedAt: 200, status: 'idle', settled: false, pinned: true, archivedAt: 50 },
    ]);
  });

  it('filters by directory subtree, status, settled and query', () => {
    expect(listIndexedSessions(snapshot, { limit: 10, directory: '/work/a' }).items.map((row) => row.sessionID)).toEqual(['ses_c', 'ses_n', 'ses_b', 'ses_a']);
    expect(listIndexedSessions(snapshot, { limit: 10, status: 'running' }).items.map((row) => row.sessionID)).toEqual(['ses_b']);
    expect(listIndexedSessions(snapshot, { limit: 10, settled: true }).items.map((row) => row.sessionID)).toEqual(['ses_a']);
    expect(listIndexedSessions(snapshot, { limit: 10, query: 'RELEASE' }).items.map((row) => row.sessionID)).toEqual(['ses_o']);
  });

  it('pages with a cursor without skipping or repeating rows that share updatedAt', () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const result = listIndexedSessions(snapshot, { limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...result.items.map((row) => row.sessionID));
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    expect(seen).toEqual(['ses_c', 'ses_n', 'ses_b', 'ses_a', 'ses_o']);
  });

  it('fails instead of answering empty when the answer is unknown', () => {
    expect(() => listIndexedSessions(snapshot, { limit: 5, status: 'failed' })).toThrow(/does not track failed/);
    expect(() => listIndexedSessions(snapshot, { limit: 5, directory: '/work/unsynced' })).toThrow(/not synced/);
    expect(() => listIndexedSessions(snapshot, { limit: 5, cursor: 'not-a-cursor' })).toThrow(/cursor is not valid/);
  });
});

const message = (id: string, info: Loose) => ({ info: { id, ...info } });

const fakeApi = (messages: Loose[], options: { active?: string[]; nextCursor?: string } = {}) => ({
  session: { active: async () => Object.fromEntries((options.active ?? []).map((id) => [id, { type: 'running' }])) },
  message: {
    // newest first, like the real `order: 'desc'` page
    list: async () => ({ data: [...messages].reverse(), ...(options.nextCursor ? { cursor: { next: options.nextCursor } } : {}) }),
  },
});

describe('probeSessionState sinceMessageID', () => {
  const previousTurn = [
    message('m1', { type: 'user', time: { created: 1 } }),
    message('m2', { type: 'assistant', time: { created: 2, completed: 3 }, finish: 'stop' }),
    message('m3', { type: 'idle', outcome: 'succeeded', time: { created: 4 } }),
  ];

  it('is not settled by the previous turn before the prompt turn started', async () => {
    expect(await probeSessionState(fakeApi(previousTurn), { sessionID: 's' })).toMatchObject({ settled: true, status: 'succeeded' });
    // Prompt not visible yet.
    expect(await probeSessionState(fakeApi(previousTurn), { sessionID: 's', sinceMessageID: 'm_new' })).toEqual({ settled: false });
    // Prompt visible, no output yet.
    const queued = [...previousTurn, message('m_new', { type: 'user', time: { created: 5 } })];
    expect(await probeSessionState(fakeApi(queued), { sessionID: 's', sinceMessageID: 'm_new' })).toEqual({ settled: false });
  });

  it('settles on the output that follows the prompt', async () => {
    const running = [...previousTurn, message('m_new', { type: 'user' }), message('m5', { type: 'assistant', finish: 'tool-calls', time: { created: 6 } })];
    expect(await probeSessionState(fakeApi(running), { sessionID: 's', sinceMessageID: 'm_new' })).toEqual({ settled: false });
    const done = [...running, message('m6', { type: 'assistant', finish: 'stop', time: { created: 7, completed: 8 } })];
    expect(await probeSessionState(fakeApi(done), { sessionID: 's', sinceMessageID: 'm_new' })).toMatchObject({ settled: true, status: 'succeeded' });
    const failed = [...running, message('m6', { type: 'idle', outcome: 'failed' })];
    expect(await probeSessionState(fakeApi(failed), { sessionID: 's', sinceMessageID: 'm_new' })).toMatchObject({ settled: true, status: 'failed' });
  });

  it('stays unsettled while the session is active and treats a window that ended before the prompt as started', async () => {
    expect(await probeSessionState(fakeApi(previousTurn, { active: ['s'] }), { sessionID: 's' })).toEqual({ settled: false });
    const longTurn = [message('m5', { type: 'assistant', finish: 'stop', time: { created: 6, completed: 7 } })];
    expect(await probeSessionState(fakeApi(longTurn, { nextCursor: 'more' }), { sessionID: 's', sinceMessageID: 'older' })).toMatchObject({ settled: true });
  });
});
