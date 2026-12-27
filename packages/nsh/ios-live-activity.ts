import { cleanup, effect, host, lifecycle, platform, signal, untracked } from 'nsh';
import { buildNativeLiveActivityCatalog, createInitialNativeLiveActivityState, NATIVE_LIVE_ACTIVITY_ID, runNativeLiveActivityStep, type NativeLiveActivityPlugin } from '../ui/src/lib/live-activity-state';
import { isVisibleGlobalSession } from '../ui/src/lib/session-retention-policy';
import { createActive, createTimeout } from './kit';
import { createSessionStatusEventFence, eventSessionID, record, sessionWorkLifecycleEvent, text, unwrap, type RuntimeEvent, type Session } from './model';
import { nativeNotificationAuthorization, nativeNotificationScope } from './notification-runtime';
import { boundedSet, notificationIdentifier, sameNotificationScope } from './notification-core';
import { native } from './runtime';
import { app, awaitNotificationCatalogReady, captureHostRequest, epoch, sessionWork } from './state';
import { projectsAttention } from './projects-attention';
import { readProjectsBlocking, type ProjectsBlockingSnapshot } from './projects-attention-blocking';

type ExternalDestination = { kind: 'session'; session: Session } | { kind: 'assistant' | 'schedule'; id: string };
const lifecycleTypes = new Set(['session.execution.failed', 'session.error', 'session.execution.started', 'session.retry.scheduled', 'session.execution.succeeded', 'session.execution.interrupted', 'session.idle']);

export function installIosLiveActivity(open: (target: ExternalDestination) => void) {
  const isIOS = platform.os === 'ios';
  const isMobile = isIOS || platform.os === 'android';
  if (!isMobile) return { onEvent: (_event: RuntimeEvent) => {} };
  const alive = createActive(undefined, false), timer = createTimeout(), blocking = signal<ProjectsBlockingSnapshot>({}), terminalErrors = new Map<string, true>(), retrying = new Set<string>();
  let revision = 0, owner: string | null = null, retryCount = 0, supported: boolean | undefined, state = createInitialNativeLiveActivityState(), pending = Promise.resolve(), acceptStatus = createSessionStatusEventFence();
  const invoke = (scope: NonNullable<ReturnType<typeof app.runtimeScope>>): Pick<NativeLiveActivityPlugin, 'start' | 'update' | 'end'> => ({
    start: p => native('liveActivity.command', { ...p, command: 'start', expectedHost: scope }),
    update: p => native('liveActivity.command', { ...p, command: 'update', expectedHost: scope }),
    end: p => native('liveActivity.command', { ...p, command: 'end', expectedHost: scope }),
  });

  const evaluate = () => {
    if (!isIOS) return;
    const ticket = ++revision; timer.clear();
    pending = pending.then(async () => {
      if (!alive() || ticket !== revision || lifecycle() !== 'active') return;
      const selected = app.connection()?.id, authorization = nativeNotificationAuthorization(), identity = selected && authorization ? JSON.stringify([selected, authorization]) : null;
      if (owner !== identity) { owner = identity; state = createInitialNativeLiveActivityState(); retryCount = 0; terminalErrors.clear(); retrying.clear(); acceptStatus = createSessionStatusEventFence(); }
      const scope = app.runtimeScope(), snapshot = sessionWork();
      if (!identity || !scope || !nativeNotificationScope() || !snapshot.authoritative || (!snapshot.running.size && !state.items.length)) return;
      supported ??= (await native<{ supported: boolean }>('liveActivity.command', { command: 'supported' })).supported;
      if (!supported || ticket !== revision) return;

      const sessions = new Map(app.sessions().map(s => [s.id, s]));
      for (const [id, s] of snapshot.identities) if (!sessions.has(id)) sessions.set(id, { ...s, updated: 0 });
      const allSessions = [...sessions.values()];
      const catalog = buildNativeLiveActivityCatalog({ runningIds: snapshot.running, statuses: Object.fromEntries([...retrying].map(id => [id, { type: 'retry' }])), sessions: allSessions }).map(item => {
        const blocker = readProjectsBlocking(blocking(), sessions.get(item.sessionId)!.directory, item.sessionId);
        return { ...item, hasPendingPermissions: blocker.hasPendingPermission, hasPendingQuestions: blocker.hasPendingQuestion, startedAt: snapshot.runStartedAt.get(item.sessionId) };
      });
      const result = await runNativeLiveActivityStep({
        available: true, plugin: invoke(scope), state, epoch: ticket, getCurrentEpoch: () => alive() ? ticket : -1, retryCount,
        observation: {
          sessionId: NATIVE_LIVE_ACTIVITY_ID, statusType: undefined, hasPendingPermissions: false, hasPendingQuestions: false, hasSessionError: false, connected: true, now: Date.now(), catalog,
          rootSessionIds: new Set(allSessions.filter(s => isVisibleGlobalSession(s)).map(s => s.id)),
          sessionTitles: Object.fromEntries(allSessions.map(s => [s.id, s.title])), sessionErrors: Object.fromEntries(terminalErrors),
        },
      });
      if (result.superseded || !alive()) return;
      state = result.state; retryCount = result.retry ? retryCount + 1 : 0;
      if (ticket === revision && result.delayMs !== null) timer.schedule(evaluate, result.delayMs);
    }).catch(() => {});
  };

  let opening = false, queued = false, retryPending = false;
  let lastScopeKey: string | null = null;
  let lastCatalog: ReturnType<typeof app.notificationCatalog> | null = null;
  let lastOnline = false;
  let lastSessions: ReturnType<typeof app.sessions> | null = null;

  const scheduleRecover = () => {
    if (!alive() || lifecycle() !== 'active' || !nativeNotificationScope()) return;
    if (opening) { queued = true; return; }
    void recover();
  };

  async function resolveSession(
    targetId: string,
    request: ReturnType<typeof captureHostRequest>,
    current: () => boolean,
  ): Promise<Session | null> {
    const matches = app.sessions().filter(i => i.id === targetId && Boolean(i.directory));
    if (matches.length === 1) return matches[0]!;
    const fetched = record(unwrap(await request(`/api/session/${encodeURIComponent(targetId)}`)));
    if (!current()) return null;
    const dir = text(fetched.directory) || text(record(fetched.location).directory);
    if (fetched.id !== targetId || !dir) return null;
    return { id: targetId, directory: dir, title: text(fetched.title), parentID: text(fetched.parentID) || undefined, updated: 0 };
  }

  async function ensureCatalogDomain(
    domain: 'bots' | 'tasks',
    scope: NonNullable<ReturnType<typeof nativeNotificationScope>>,
    current: () => boolean,
  ): Promise<boolean> {
    if (app.notificationCatalog().domains[domain] === 'complete') return true;
    try {
      await awaitNotificationCatalogReady(scope, current);
    } catch (error) {
      if (!(error instanceof Error && error.message === 'notification_catalog_incomplete')) throw error;
    }
    return current() && app.notificationCatalog().domains[domain] === 'complete';
  }

  async function recover() {
    const scope = nativeNotificationScope(), lease = app.runtimeScope()?.lease;
    if (!scope || !lease || opening || !alive() || lifecycle() !== 'active') return;
    const current = () => alive() && lifecycle() === 'active' && sameNotificationScope(nativeNotificationScope(), scope) && app.runtimeScope()?.lease === lease;
    opening = true;
    try {
      const request = captureHostRequest(), target = record(await native('notification.external.peek'));
      if (!notificationIdentifier(target.id) || typeof target.receipt !== 'string' || !['session', 'assistant', 'schedule'].includes(String(target.kind))) {
        retryPending = false;
        return;
      }
      retryPending = true;
      let destination: ExternalDestination;
      if (target.kind === 'session') {
        const session = await resolveSession(target.id, request, current);
        if (!current() || !session) return;
        destination = { kind: 'session', session };
      } else if (target.kind === 'assistant') {
        if (!await ensureCatalogDomain('bots', scope, current)) return;
        if (app.bots().filter(i => i.id === target.id).length !== 1) return;
        destination = { kind: 'assistant', id: target.id };
      } else {
        if (!await ensureCatalogDomain('tasks', scope, current)) return;
        const m = app.tasks().filter(i => record(i.task).id === target.id);
        if (m.length !== 1 || m[0].projectId !== target.projectID) return;
        destination = { kind: 'schedule', id: target.id };
      }
      if (current() && await native<boolean>('notification.external.take', { receipt: target.receipt }) && current()) {
        retryPending = false;
        open(destination);
      }
    } catch { /* The OS intent stays pending until the current scope or catalog can resolve it. */ }
    finally { opening = false; if (queued) { queued = false; void recover(); } }
  }

  if (isIOS) {
    effect(() => { const key = JSON.stringify([epoch(), app.connection()?.id]), update = () => blocking.set(projectsAttention.snapshot(key).blockingByDirectory); cleanup(projectsAttention.observe(key, update)); untracked(update); });
    effect(() => { const active = lifecycle() === 'active'; app.connection(); app.runtimeScope(); app.sessions(); sessionWork(); blocking(); if (!active) supported = undefined; untracked(evaluate); });
  }
  effect(() => {
    const active = lifecycle() === 'active';
    const scope = nativeNotificationScope();
    const lease = app.runtimeScope()?.lease;
    const scopeKey = active && scope && lease ? `${scope.hostID}:${scope.generation}:${lease}` : null;
    const catalog = app.notificationCatalog();
    const online = app.online();
    const sessions = app.sessions();
    untracked(() => {
      const scopeChanged = scopeKey !== lastScopeKey;
      const becameOnline = online && !lastOnline;
      const sessionsChanged = sessions !== lastSessions;
      const catalogProgressed = lastCatalog !== catalog && (
        catalog.complete ||
        (catalog.domains.bots === 'complete' && lastCatalog?.domains.bots !== 'complete') ||
        (catalog.domains.tasks === 'complete' && lastCatalog?.domains.tasks !== 'complete') ||
        (catalog.domains.sessions === 'complete' && lastCatalog?.domains.sessions !== 'complete')
      );
      lastScopeKey = scopeKey;
      lastOnline = online;
      lastSessions = sessions;
      lastCatalog = catalog;
      if (!active || !scope || !lease) return;
      if (scopeChanged || (retryPending && (catalogProgressed || becameOnline || sessionsChanged))) {
        scheduleRecover();
      }
    });
  });
  cleanup(host.on('notification.external.available', () => { scheduleRecover(); }));

  return {
    onEvent(raw: RuntimeEvent) {
      if (!isIOS) return;
      const event = sessionWorkLifecycleEvent(raw), id = eventSessionID(event);
      if (!lifecycleTypes.has(event.type) || !notificationIdentifier(id) || !acceptStatus(id, event)) return;
      if (event.type === 'session.execution.failed' || event.type === 'session.error') boundedSet(terminalErrors, id, true);
      else if (event.type === 'session.execution.started') terminalErrors.delete(id);
      if (event.type === 'session.retry.scheduled') retrying.add(id); else retrying.delete(id);
      evaluate();
    },
  };
}
