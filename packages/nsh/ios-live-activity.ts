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

  let opening = false, newerTap = false;
  async function recover() {
    const scope = nativeNotificationScope();
    if (!scope || opening || !alive()) return;
    const current = () => alive() && sameNotificationScope(nativeNotificationScope(), scope);
    opening = true;
    try {
      const request = captureHostRequest(), target = record(await native('notification.external.peek'));
      if (!notificationIdentifier(target.id) || typeof target.receipt !== 'string' || !['session', 'assistant', 'schedule'].includes(String(target.kind))) return;
      await awaitNotificationCatalogReady(scope, current);
      if (!current()) return;
      let destination: ExternalDestination;
      if (target.kind === 'session') {
        const matches = app.sessions().filter(i => i.id === target.id);
        if (matches.length > 1) return;
        let session = matches[0];
        if (!session) {
          const id = record(unwrap(await request(`/api/session/${encodeURIComponent(target.id)}`))), dir = text(id.directory) || text(record(id.location).directory);
          if (id.id !== target.id || !dir) return;
          session = { id: target.id, directory: dir, title: text(id.title), parentID: text(id.parentID) || undefined, updated: 0 };
        }
        destination = { kind: 'session', session };
      } else {
        if (target.kind === 'assistant' && app.bots().filter(i => i.id === target.id).length !== 1) return;
        if (target.kind === 'schedule') { const m = app.tasks().filter(i => record(i.task).id === target.id); if (m.length !== 1 || m[0].projectId !== target.projectID) return; }
        destination = { kind: target.kind as 'assistant' | 'schedule', id: target.id };
      }
      if (current() && await native<boolean>('notification.external.take', { receipt: target.receipt }) && current()) open(destination);
    } catch { /* The OS intent stays pending until the current catalog can resolve it. */ }
    finally { opening = false; if (newerTap) { newerTap = false; void recover(); } }
  }

  if (isIOS) {
    effect(() => { const key = JSON.stringify([epoch(), app.connection()?.id]), update = () => blocking.set(projectsAttention.snapshot(key).blockingByDirectory); cleanup(projectsAttention.observe(key, update)); untracked(update); });
    effect(() => { const active = lifecycle() === 'active'; app.connection(); app.runtimeScope(); app.sessions(); sessionWork(); blocking(); if (!active) supported = undefined; untracked(evaluate); });
  }
  effect(() => { nativeNotificationScope(); app.notificationCatalog(); untracked(() => { void recover(); }); });
  cleanup(host.on('notification.external.available', () => { if (opening) newerTap = true; else void recover(); }));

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
