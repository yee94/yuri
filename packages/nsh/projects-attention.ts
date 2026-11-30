import { createSessionStatusEventFence, eventBusy, eventSessionID, type RuntimeEvent, type Session } from './model';
import { createProjectsBlocking, isProjectsBlockingEvent, isProjectsBlockingRefreshEvent, projectsBlockingSessionID, type ProjectsAttentionRequest, type ProjectsBlockingSnapshot } from './projects-attention-blocking';
import { createProjectsUnread } from './projects-unread';

type UnreadRequest = Parameters<typeof createProjectsUnread>[0]['request'];
type AttentionSession = Pick<Session, 'id' | 'parentID' | 'directory'>;

export type ProjectsAttentionSnapshot = { unseenBySession: Readonly<Record<string, number>>; currentSessionID: string | null; blockingByDirectory: ProjectsBlockingSnapshot };
const emptySnapshot: ProjectsAttentionSnapshot = { unseenBySession: {}, currentSessionID: null, blockingByDirectory: {} };
const attentionEventTypes = new Set(['session.execution.started', 'session.retry.scheduled', 'session.status', 'session.execution.succeeded', 'session.idle', 'session.execution.failed', 'session.error', 'session.execution.interrupted']);
const unreadRefreshEvents = new Set(['yuri:session-unread-changed', 'yuri:event-stream-ready', 'yuri:session-work-ready', 'reconnected']);
export function isProjectsAttentionEvent(event: RuntimeEvent) {
  return event.key === 'global' && (attentionEventTypes.has(event.type) || unreadRefreshEvents.has(event.type) || isProjectsBlockingEvent(event) || isProjectsBlockingRefreshEvent(event));
}
/** Root owner must set the actually viewed Chat, including cover/background/back. */
export function createProjectsAttention() {
  let activeKey: string | null = null;
  type Scope = { snapshot: ProjectsAttentionSnapshot; settled: Set<string>; events: Set<string>; acceptStatus: ReturnType<typeof createSessionStatusEventFence>; listeners: Set<() => void>; retired: boolean; blocking: ReturnType<typeof createProjectsBlocking>; unread?: ReturnType<typeof createProjectsUnread> };
  const scopes = new Map<string, Scope>();
  function scope(key: string) {
    let value = scopes.get(key);
    if (!value) {
      const blocking = createProjectsBlocking(blockingByDirectory => {
        const live = scopes.get(key); if (!live || live.retired) return;
        live.snapshot = { ...live.snapshot, blockingByDirectory }; live.listeners.forEach(listener => listener());
      });
      value = { snapshot: emptySnapshot, settled: new Set(), events: new Set(), acceptStatus: createSessionStatusEventFence(), listeners: new Set(), retired: false, blocking }; scopes.set(key, value);
    }
    return value;
  }
  function retire(key: string) {
    if (activeKey === key) activeKey = null;
    const value = scopes.get(key); if (!value || value.retired) return;
    value.unread?.dispose(); value.unread = undefined;
    value.retired = true; value.blocking.dispose(); value.snapshot = emptySnapshot; value.settled.clear(); value.events.clear();
    value.listeners.forEach(listener => listener());
    if (!value.listeners.size) scopes.delete(key);
  }
  function activate(key: string) {
    if (activeKey === key) return;
    if (activeKey) retire(activeKey);
    activeKey = key;
    const value = scope(key); value.retired = false;
  }
  function markSessionViewed(key: string, id: string) {
    if (activeKey !== key) return;
    const value = scope(key);
    if (value.unread) { value.unread.read(id); return; }
    if (!value.snapshot.unseenBySession[id]) return;
    const unseenBySession = { ...value.snapshot.unseenBySession }; delete unseenBySession[id];
    value.snapshot = { ...value.snapshot, unseenBySession }; value.listeners.forEach(listener => listener());
  }
  function markSessionUnread(key: string, id: string) {
    if (activeKey !== key || !id) return;
    const value = scope(key);
    if (value.unread) { void value.unread.markUnread(id); return; }
    if (value.snapshot.unseenBySession[id]) return;
    value.snapshot = { ...value.snapshot, unseenBySession: { ...value.snapshot.unseenBySession, [id]: 1 } };
    value.listeners.forEach(listener => listener());
  }
  function setViewedSession(key: string, id: string | null) {
    if (activeKey !== key) return;
    const value = scope(key);
    if (value.snapshot.currentSessionID === id) return;
    value.snapshot = { ...value.snapshot, currentSessionID: id }; value.listeners.forEach(listener => listener());
    if (id) markSessionViewed(key, id);
  }
  function ingest(key: string, event: RuntimeEvent, session: Pick<Session, 'id' | 'parentID'> | undefined) {
    if (activeKey !== key || !isProjectsAttentionEvent(event) || !session || session.parentID || eventSessionID(event) !== session.id) return;
    const value = scope(key), id = session.id;
    const busy = eventBusy(event);
    if (busy === undefined) return;
    if (event.id) {
      if (value.events.has(event.id)) return;
      value.events.add(event.id); if (value.events.size > 1000) value.events.delete(value.events.values().next().value!);
    }
    if (!value.acceptStatus(id, event)) return;
    if (busy && event.type !== 'session.execution.interrupted') { value.settled.delete(id); return; }
    if (!['session.execution.succeeded', 'session.idle', 'session.execution.failed', 'session.error'].includes(event.type)) return;
    // Native failed + legacy error/idle (including events without IDs) are one terminal turn.
    if (value.settled.has(id)) return;
    value.settled.add(id);
    if (value.snapshot.currentSessionID === id) return;
    if (value.unread) { value.unread.complete(id); return; }
    value.snapshot = { ...value.snapshot, unseenBySession: { ...value.snapshot.unseenBySession, [id]: (value.snapshot.unseenBySession[id] ?? 0) + 1 } };
    value.listeners.forEach(listener => listener());
  }
  return {
    snapshot: (key: string) => scopes.get(key)?.snapshot ?? emptySnapshot,
    observe(key: string, listener: () => void) {
      const value = scope(key); value.listeners.add(listener);
      return () => { value.listeners.delete(listener); if (!value.listeners.size && (value.retired || activeKey !== key) && scopes.get(key) === value) scopes.delete(key); };
    },
    activate, retire, markSessionViewed, markSessionUnread, setViewedSession, ingest,
    refreshUnread(key: string, request: UnreadRequest, current: () => boolean, onWriteFailure?: (error: unknown) => void) {
      if (activeKey !== key) return;
      const value = scope(key);
      value.unread ??= createProjectsUnread({ request, current, onWriteFailure, viewed: () => value.snapshot.currentSessionID, publish: unseenBySession => {
        value.snapshot = { ...value.snapshot, unseenBySession }; value.listeners.forEach(listener => listener());
      } });
      void value.unread.refresh();
    },
    ingestBlocking(key: string, event: RuntimeEvent, directory?: string) { if (activeKey === key) scopes.get(key)?.blocking.accept(event, directory); },
    refreshBlocking(key: string, send: ProjectsAttentionRequest, current: () => boolean) {
      if (activeKey !== key) return Promise.resolve();
      const value = scopes.get(key);
      return value?.blocking.refresh(send, () => activeKey === key && scopes.get(key) === value && !value.retired && current()) ?? Promise.resolve();
    },
    pauseBlocking(key: string) { scopes.get(key)?.blocking.pause(); },
    retainedScopeCount: () => scopes.size,
  };
}
export const projectsAttention = createProjectsAttention();

/** One root event consumer; token/draft paths cannot read or rebuild this identity index. */
export function createProjectsAttentionSource(input: { attention: ReturnType<typeof createProjectsAttention>; sessions: () => readonly Session[]; workSession?: (id: string) => AttentionSession | undefined; request?: UnreadRequest; current?: (key: string) => boolean; syncUnread?: boolean; onUnreadWriteFailure?: (error: unknown) => void }) {
  let indexedScope: string | undefined, rows: readonly Session[] | undefined;
  let activeScope: string | undefined;
  const identities = new Map<string, Session>();
  function dispose() { if (activeScope) input.attention.pauseBlocking(activeScope); activeScope = undefined; indexedScope = undefined; rows = undefined; identities.clear(); }
  function refresh(key: string) { if (input.request && activeScope === key) void input.attention.refreshBlocking(key, input.request, () => activeScope === key && (input.current?.(key) ?? true)); }
  function refreshUnread(key: string) {
    if (input.syncUnread && input.request && activeScope === key) input.attention.refreshUnread(key, input.request,
      () => activeScope === key && (input.current?.(key) ?? true), input.onUnreadWriteFailure);
  }
  return {
    setActive(key: string | undefined, active: boolean) {
      const next = active ? key : undefined;
      if (activeScope === next) return;
      if (activeScope) input.attention.pauseBlocking(activeScope);
      activeScope = next;
      if (next) { refresh(next); refreshUnread(next); }
    },
    accept(key: string, event: RuntimeEvent) {
      if (!isProjectsAttentionEvent(event)) return;
      if (input.request && activeScope !== key) return;
      if (unreadRefreshEvents.has(event.type)) {
        refreshUnread(key);
        if (!isProjectsBlockingRefreshEvent(event)) return;
      }
      if (isProjectsBlockingRefreshEvent(event)) { refresh(key); return; }
      const blocking = isProjectsBlockingEvent(event);
      const id = blocking ? projectsBlockingSessionID(event) : eventSessionID(event);
      if (!id) { if (blocking) input.attention.ingestBlocking(key, event); return; }
      const next = input.sessions();
      if (indexedScope !== key || rows !== next) {
        identities.clear(); for (const row of next) identities.set(row.id, row);
        indexedScope = key; rows = next;
      }
      const session = identities.get(id) ?? input.workSession?.(id);
      if (isProjectsBlockingEvent(event)) { input.attention.ingestBlocking(key, event, session?.directory); return; }
      if (session) input.attention.ingest(key, event, session);
    },
    dispose,
  };
}
