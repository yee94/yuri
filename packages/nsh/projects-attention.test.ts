import { describe, expect, it } from 'vitest';
import { createProjectsAttention, createProjectsAttentionSource } from './projects-attention';
import type { RuntimeEvent } from './model';

const event = (type: string, id?: string, sessionID = 'root'): RuntimeEvent => ({ key: 'global', type, body: { sessionID }, directory: '/repo', id });
describe('authoritative Projects attention', () => {
  it('retains unread completions and clears only the opened session', () => {
    const source = createProjectsAttention();
    source.activate('host');
    expect(source.snapshot('host').unseenBySession).toEqual({});
    source.ingest('host', event('session.execution.succeeded', 'a-done', 'a'), { id: 'a' });
    source.ingest('host', event('session.execution.succeeded', 'b-done', 'b'), { id: 'b' });
    expect(source.snapshot('host').unseenBySession).toEqual({ a: 1, b: 1 });
    source.markSessionViewed('host', 'a');
    expect(source.snapshot('host').unseenBySession).toEqual({ b: 1 });
  });
  it('deduplicates succeeded plus idle, fences Host scopes and excludes child/unknown identities', () => {
    const source = createProjectsAttention(), root = { id: 'root' };
    source.activate('A');
    source.ingest('A', event('session.execution.succeeded', 'done'), root);
    source.ingest('A', event('session.execution.succeeded', 'done'), root);
    source.ingest('A', event('session.idle'), root);
    source.ingest('A', event('session.execution.failed'), { id: 'child', parentID: 'root' });
    source.ingest('A', event('session.execution.failed'), undefined);
    source.ingest('A', event('session.execution.failed', 'mismatch', 'different-session'), root);
    expect(source.snapshot('A').unseenBySession).toEqual({ root: 1 }); expect(source.snapshot('B').unseenBySession).toEqual({});
    source.ingest('A', event('session.execution.started'), root);
    source.ingest('A', event('session.execution.succeeded', 'second-done'), root);
    expect(source.snapshot('A').unseenBySession.root).toBe(2);
  });
  it('uses explicit foreground Chat authority and receives later unread after leaving', () => {
    const source = createProjectsAttention(), root = { id: 'root' };
    source.activate('A');
    source.setViewedSession('A', 'root');
    source.ingest('A', event('session.execution.succeeded'), root);
    expect(source.snapshot('A')).toEqual({ currentSessionID: 'root', unseenBySession: {}, blockingByDirectory: {} });
    source.setViewedSession('A', null);
    source.ingest('A', event('session.execution.started'), root);
    source.ingest('A', event('session.execution.failed'), root);
    expect(source.snapshot('A').unseenBySession).toEqual({ root: 1 });
    source.setViewedSession('A', 'root'); expect(source.snapshot('A').unseenBySession).toEqual({});
  });
  it('deduplicates failed/error/idle without event IDs within a run, including an already viewed terminal', () => {
    const source = createProjectsAttention(), root = { id: 'root' }; source.activate('A');
    source.ingest('A', event('session.execution.failed'), root);
    source.ingest('A', event('session.error'), root); source.ingest('A', event('session.execution.failed'), root); source.ingest('A', event('session.idle'), root);
    expect(source.snapshot('A').unseenBySession).toEqual({ root: 1 });
    source.setViewedSession('A', 'root'); source.ingest('A', event('session.execution.started'), root); source.ingest('A', event('session.execution.failed'), root);
    source.setViewedSession('A', null); source.ingest('A', event('session.error'), root);
    expect(source.snapshot('A').unseenBySession).toEqual({});
    source.ingest('A', { ...event('session.status'), body: { sessionID: 'root', status: { type: 'busy' } } }, root);
    source.ingest('A', event('session.execution.failed'), root); expect(source.snapshot('A').unseenBySession).toEqual({ root: 1 });
  });
  it('retires generations without LRU eviction and releases records only after their final listener detaches', () => {
    const source = createProjectsAttention(), root = { id: 'root' }; source.activate('A');
    const listener = () => {}, off = source.observe('A', listener), finalOff = source.observe('A', () => {});
    source.ingest('A', event('session.execution.succeeded'), root);
    for (let i = 0; i < 200; i++) expect(source.snapshot(`unknown-${i}`).unseenBySession).toEqual({});
    expect(source.retainedScopeCount()).toBe(1); expect(source.snapshot('A').unseenBySession).toEqual({ root: 1 });
    source.activate('B'); expect(source.retainedScopeCount()).toBe(2); expect(source.snapshot('A').unseenBySession).toEqual({});
    source.ingest('A', event('session.execution.failed'), root); source.setViewedSession('A', 'root');
    expect(source.snapshot('A').currentSessionID).toBeNull();
    off(); expect(source.retainedScopeCount()).toBe(2); finalOff(); expect(source.retainedScopeCount()).toBe(1);
    source.retire('B'); expect(source.retainedScopeCount()).toBe(0);
    source.ingest('B', event('session.execution.failed'), root); source.markSessionViewed('B', 'root');
    expect(source.retainedScopeCount()).toBe(0);
    for (let i = 0; i < 200; i++) { const key = `generation-${i}`; source.activate(key); const stop = source.observe(key, listener); source.retire(key); stop(); }
    expect(source.retainedScopeCount()).toBe(0);
  });
  it('allows subscribers before activation without accepting events and removes abandoned pending subscribers', () => {
    const source = createProjectsAttention(), root = { id: 'root' };
    const off = source.observe('pending', () => {});
    source.ingest('pending', event('session.execution.failed'), root); expect(source.snapshot('pending').unseenBySession).toEqual({});
    source.activate('pending'); source.ingest('pending', event('session.execution.failed'), root); off();
    expect(source.retainedScopeCount()).toBe(1); expect(source.snapshot('pending').unseenBySession).toEqual({ root: 1 });
    source.retire('pending'); expect(source.retainedScopeCount()).toBe(0);
    const abandoned = source.observe('never-active', () => {}); abandoned(); expect(source.retainedScopeCount()).toBe(0);
  });
  it('the root source ignores chat/token events before reading the catalog and invalidates its identity map by array and scope', () => {
    const attention = createProjectsAttention(); attention.activate('A');
    let reads = 0, iterations = 0;
    let rows = new Proxy([{ id: 'root', title: 'Root', directory: '/repo', updated: 1 }], { get(target, key, receiver) { if (key === Symbol.iterator) iterations++; return Reflect.get(target, key, receiver); } });
    const source = createProjectsAttentionSource({ attention, sessions: () => { reads++; return rows; } });
    for (let i = 0; i < 50; i++) source.accept('A', event('session.text.delta'));
    source.accept('A', { ...event('session.execution.failed'), key: 'chat' }); expect(reads).toBe(0);
    source.accept('A', event('session.execution.failed')); expect(reads).toBe(1); expect(iterations).toBe(1);
    source.accept('A', event('session.execution.started')); source.accept('A', event('session.error')); expect(iterations).toBe(1);
    rows = [{ id: 'other', title: 'Other', directory: '/repo', updated: 2 }]; source.accept('A', event('session.execution.failed')); expect(attention.snapshot('A').unseenBySession.root).toBe(2);
    attention.activate('B'); source.accept('B', event('session.execution.failed')); expect(attention.snapshot('B').unseenBySession).toEqual({});
    source.dispose();
  });
  it('rebinds unread sync when a new source replaces a disposed source on the same scope, preserves prior state until fresh fetch, and blocks stale bridge completions', async () => {
    const attention = createProjectsAttention();
    attention.activate('ssh');
    let snapshot: { revision: number; sessions: Record<string, { directory: string; unreadCount: number; hasError: boolean; manual: boolean; revision: number }> } = {
      revision: 1,
      sessions: { root: { directory: '/repo', unreadCount: 1, hasError: false, manual: false, revision: 1 } },
    };
    const puts: Array<{ path: string; body: unknown }> = [];
    const makeRequest = () => async (path: string, method = 'GET', body?: unknown) => {
      if (method === 'PUT') {
        puts.push({ path, body });
        snapshot = { revision: 2, sessions: { root: { directory: '/repo', unreadCount: 0, hasError: false, manual: false, revision: 2 } } };
      }
      return snapshot;
    };

    const source1 = createProjectsAttentionSource({ attention, sessions: () => [{ id: 'root', title: 'Root', directory: '/repo', updated: 1 }], request: makeRequest(), syncUnread: true });
    source1.setActive('ssh', true);
    await Promise.resolve(); await Promise.resolve();
    expect(attention.snapshot('ssh').unseenBySession).toEqual({ root: 1 });

    // Dispose source1 (simulating transport restart on the same scope): stale complete() must not fabricate zombie bridge dots.
    source1.dispose();
    attention.ingest('ssh', event('session.execution.succeeded', 'stale-done', 'other'), { id: 'other' });
    expect(attention.snapshot('ssh').unseenBySession).toEqual({ root: 1 });

    // Mount source2 on the same active scope: prior unread stays visible during fetch, then markSessionViewed writes PUT cleanly.
    const source2 = createProjectsAttentionSource({ attention, sessions: () => [{ id: 'root', title: 'Root', directory: '/repo', updated: 1 }], request: makeRequest(), syncUnread: true });
    source2.setActive('ssh', true);
    expect(attention.snapshot('ssh').unseenBySession).toEqual({ root: 1 });
    await Promise.resolve(); await Promise.resolve();
    attention.markSessionViewed('ssh', 'root');
    await Promise.resolve(); await Promise.resolve();
    expect(puts).toEqual([{ path: '/api/yuri/session-unread/root', body: { unread: false, expectedRevision: 1 } }]);
    expect(attention.snapshot('ssh').unseenBySession).toEqual({});

    // Rebinding again when the server already cleared everything must still publish the empty state and clear prior dots.
    attention.markSessionUnread('ssh', 'root');
    await Promise.resolve(); await Promise.resolve();
    source2.dispose();
    snapshot = { revision: 3, sessions: { root: { directory: '/repo', unreadCount: 0, hasError: false, manual: false, revision: 3 } } };
    const source3 = createProjectsAttentionSource({ attention, sessions: () => [{ id: 'root', title: 'Root', directory: '/repo', updated: 1 }], request: makeRequest(), syncUnread: true });
    source3.setActive('ssh', true);
    await Promise.resolve(); await Promise.resolve();
    expect(attention.snapshot('ssh').unseenBySession).toEqual({});
    source3.dispose();
  });
});
