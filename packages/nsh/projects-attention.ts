import { createSessionStatusEventFence, eventBusy, eventSessionID, record, type RuntimeEvent, type Session } from './model';
import { createProjectsBlocking, isProjectsBlockingEvent, isProjectsBlockingRefreshEvent, projectsBlockingSessionID, type ProjectsAttentionRequest, type ProjectsBlockingSnapshot } from './projects-attention-blocking';
import { createProjectsUnread } from './projects-unread';
import { hasForkSource } from '../ui/src/lib/session-retention-policy';

type UnreadRequest = Parameters<typeof createProjectsUnread>[0]['request'];
type AttentionSession = Pick<Session, 'id' | 'parentID' | 'directory'>;
export type ProjectsAttentionSnapshot = { unseenBySession: Readonly<Record<string, number>>; scheduledBySession?: Readonly<Record<string, string>>; currentSessionID: string | null; blockingByDirectory: ProjectsBlockingSnapshot };

const emptySnapshot: ProjectsAttentionSnapshot = { unseenBySession: {}, currentSessionID: null, blockingByDirectory: {} };
const attentionEvents = new Set(['session.execution.started', 'session.retry.scheduled', 'session.status', 'session.execution.succeeded', 'session.idle', 'session.execution.failed', 'session.error', 'session.execution.interrupted']);
const unreadRefreshEvents = new Set(['yuri:session-unread-changed', 'yuri:event-stream-ready', 'yuri:session-work-ready', 'reconnected']);
const terminalEvents = new Set(['session.execution.succeeded', 'session.idle', 'session.execution.failed', 'session.error']);
export const isProjectsAttentionEvent = (e: RuntimeEvent) => e.key === 'global' && (attentionEvents.has(e.type) || unreadRefreshEvents.has(e.type) || isProjectsBlockingEvent(e) || isProjectsBlockingRefreshEvent(e));

/** Root owner must set the actually viewed Chat, including cover/background/back. */
export function createProjectsAttention(showScheduled = true) {
  type Scope = { snapshot: ProjectsAttentionSnapshot; settled: Set<string>; events: Set<string>; acceptStatus: ReturnType<typeof createSessionStatusEventFence>; listeners: Set<() => void>; retired: boolean; blocking: ReturnType<typeof createProjectsBlocking>; unread?: ReturnType<typeof createProjectsUnread>; unreadRequest?: UnreadRequest; unreadCurrent?: () => boolean; viewedBySlot: Map<string, string> };
  let activeKey: string | null = null;
  const scopes = new Map<string, Scope>(), notify = (v: Scope, p: Partial<ProjectsAttentionSnapshot>) => { v.snapshot = { ...v.snapshot, ...p }; v.listeners.forEach(fn => fn()); };
  const isSessionViewed = (v: Scope, id: string) => { for (const viewed of v.viewedBySlot.values()) if (viewed === id) return true; return false; };
  const currentViewedID = (v: Scope) => v.viewedBySlot.get('default') ?? [...v.viewedBySlot.values()].at(-1) ?? null;
  const scope = (key: string) => scopes.get(key) ?? (() => {
    const blocking = createProjectsBlocking(blockingByDirectory => { const live = scopes.get(key); if (live && !live.retired) notify(live, { blockingByDirectory }); });
    const v: Scope = { snapshot: emptySnapshot, settled: new Set(), events: new Set(), acceptStatus: createSessionStatusEventFence(), listeners: new Set(), retired: false, blocking, viewedBySlot: new Map() };
    scopes.set(key, v); return v;
  })();
  const retire = (key: string) => {
    if (activeKey === key) activeKey = null;
    const v = scopes.get(key); if (!v || v.retired) return;
    v.unread?.dispose(); v.unread = undefined; v.unreadRequest = undefined; v.unreadCurrent = undefined; v.retired = true; v.blocking.dispose(); v.settled.clear(); v.events.clear(); v.viewedBySlot.clear();
    notify(v, { ...emptySnapshot, scheduledBySession: undefined }); if (!v.listeners.size) scopes.delete(key);
  };
  const markSessionViewed = (key: string, id: string) => {
    if (activeKey !== key) return;
    const v = scope(key); if (v.unread) return v.unread.read(id);
    if (v.snapshot.unseenBySession[id]) { const u = { ...v.snapshot.unseenBySession }; delete u[id]; notify(v, { unseenBySession: u }); }
  };
  return {
    snapshot: (key: string) => scopes.get(key)?.snapshot ?? emptySnapshot,
    observe(key: string, fn: () => void) { const v = scope(key); v.listeners.add(fn); return () => { v.listeners.delete(fn); if (!v.listeners.size && (v.retired || activeKey !== key) && scopes.get(key) === v) scopes.delete(key); }; },
    activate(key: string) { if (activeKey !== key) { if (activeKey) retire(activeKey); activeKey = key; scope(key).retired = false; } },
    retire, markSessionViewed,
    setScheduledVisible(visible: boolean) {
      showScheduled = visible;
      if (activeKey) scopes.get(activeKey)?.unread?.setScheduledVisible(visible);
    },
    markSessionUnread(key: string, id: string) { if (activeKey !== key || !id) return; const v = scope(key); if (v.unread) { void v.unread.markUnread(id); return; } if (!v.snapshot.unseenBySession[id]) notify(v, { unseenBySession: { ...v.snapshot.unseenBySession, [id]: 1 } }); },
    setViewedSession(key: string, id: string | null, viewer = 'default') {
      if (activeKey !== key) return;
      const v = scope(key), prev = v.viewedBySlot.get(viewer) ?? null;
      if (prev === id) return;
      if (id) v.viewedBySlot.set(viewer, id); else v.viewedBySlot.delete(viewer);
      const nextCurrent = currentViewedID(v);
      if (v.snapshot.currentSessionID !== nextCurrent) notify(v, { currentSessionID: nextCurrent });
      if (id) markSessionViewed(key, id);
    },
    ingest(key: string, event: RuntimeEvent, session: Pick<Session, 'id' | 'parentID'> | undefined, awaitClassification = false) {
      if (activeKey !== key || !isProjectsAttentionEvent(event) || !session || session.parentID || eventSessionID(event) !== session.id) return;
      const v = scope(key), id = session.id, busy = eventBusy(event); if (busy === undefined) return;
      if (event.id) { if (v.events.has(event.id)) return; v.events.add(event.id); if (v.events.size > 1000) v.events.delete(v.events.values().next().value!); }
      if (!v.acceptStatus(id, event)) return;
      if (busy && event.type !== 'session.execution.interrupted') { v.settled.delete(id); return; }
      if (!terminalEvents.has(event.type) || v.settled.has(id)) return;
      v.settled.add(id); if (isSessionViewed(v, id)) return;
      if (v.unread) return v.unread.complete(id, awaitClassification);
      notify(v, { unseenBySession: { ...v.snapshot.unseenBySession, [id]: (v.snapshot.unseenBySession[id] ?? 0) + 1 } });
    },
    refreshUnread(key: string, request: UnreadRequest, current: () => boolean, onWriteFailure?: (e: unknown) => void) {
      if (activeKey !== key) return;
      const v = scope(key);
      if (v.unread && (v.unreadRequest !== request || !v.unreadCurrent?.())) {
        v.unread.dispose();
        v.unread = undefined;
      }
      if (!v.unread) {
        v.unreadRequest = request;
        v.unreadCurrent = current;
        v.unread = createProjectsUnread({
          request, current, onWriteFailure, viewed: () => v.snapshot.currentSessionID, isViewed: id => isSessionViewed(v, id),
          initialCounts: v.snapshot.unseenBySession, initialScheduled: v.snapshot.scheduledBySession,
          publish: (unseenBySession, scheduledBySession) => notify(v, { unseenBySession, scheduledBySession }),
        }, showScheduled);
      }
      void v.unread.refresh();
    },
    ingestBlocking(key: string, event: RuntimeEvent, directory?: string) { if (activeKey === key) scopes.get(key)?.blocking.accept(event, directory); },
    refreshBlocking(key: string, send: ProjectsAttentionRequest, current: () => boolean) { const v = activeKey === key ? scopes.get(key) : undefined; return v?.blocking.refresh(send, () => activeKey === key && scopes.get(key) === v && !v.retired && current()) ?? Promise.resolve(); },
    pauseBlocking: (key: string) => scopes.get(key)?.blocking.pause(), retainedScopeCount: () => scopes.size,
  };
}
export const projectsAttention = createProjectsAttention();

/** One root event consumer; token/draft paths cannot read or rebuild this identity index. */
export function createProjectsAttentionSource(input: { attention: ReturnType<typeof createProjectsAttention>; sessions: () => readonly Session[]; workSession?: (id: string) => AttentionSession | undefined; request?: UnreadRequest; current?: (key: string) => boolean; syncUnread?: boolean; onUnreadWriteFailure?: (e: unknown) => void }) {
  let indexedScope: string | undefined, rows: readonly Session[] | undefined, activeScope: string | undefined;
  const identities = new Map<string, Session>(), isCurrent = (k: string) => () => activeScope === k && (input.current?.(k) ?? true);
  const refresh = (k: string) => { if (input.request && activeScope === k) void input.attention.refreshBlocking(k, input.request, isCurrent(k)); };
  const refreshUnread = (k: string) => { if (input.syncUnread && input.request && activeScope === k) input.attention.refreshUnread(k, input.request, isCurrent(k), input.onUnreadWriteFailure); };
  return {
    refreshUnread,
    setActive(key: string | undefined, active: boolean) { const next = active ? key : undefined; if (activeScope === next) return; if (activeScope) input.attention.pauseBlocking(activeScope); activeScope = next; if (next) { refresh(next); refreshUnread(next); } },
    accept(key: string, event: RuntimeEvent) {
      if (!isProjectsAttentionEvent(event) || (input.request && activeScope !== key)) return;
      if (unreadRefreshEvents.has(event.type)) { refreshUnread(key); if (!isProjectsBlockingRefreshEvent(event)) return; }
      if (isProjectsBlockingRefreshEvent(event)) return refresh(key);
      const blocking = isProjectsBlockingEvent(event), id = blocking ? projectsBlockingSessionID(event) : eventSessionID(event);
      if (!id) { if (blocking) input.attention.ingestBlocking(key, event); return; }
      const next = input.sessions();
      if (indexedScope !== key || rows !== next) { identities.clear(); for (const r of next) identities.set(r.id, r); indexedScope = key; rows = next; }
      const indexed = identities.get(id);
      const session = indexed ?? input.workSession?.(id);
      if (blocking) input.attention.ingestBlocking(key, event, session?.directory);
      else if (session) {
        const scheduledMeta = record(record(indexed?.metadata?.yuri).scheduledTask);
        const hiddenScheduled = Boolean(scheduledMeta.taskID) && scheduledMeta.visible !== true;
        const awaitClassification = terminalEvents.has(event.type) && (!indexed || (!hasForkSource(indexed) && (indexed.title?.startsWith('[Scheduled] ') || hiddenScheduled)));
        input.attention.ingest(key, event, session, awaitClassification);
      }
    },
    dispose() { if (activeScope) input.attention.pauseBlocking(activeScope); activeScope = indexedScope = rows = undefined; identities.clear(); },
  };
}
