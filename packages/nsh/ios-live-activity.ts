import { cleanup, effect, host, lifecycle, platform, signal, untracked } from 'nsh';
import {
  buildNativeLiveActivityCatalog, createInitialNativeLiveActivityState, NATIVE_LIVE_ACTIVITY_ID,
  runNativeLiveActivityStep, type NativeLiveActivityPlugin,
} from '../ui/src/lib/live-activity-state';
import { isVisibleGlobalSession } from '../ui/src/lib/session-retention-policy';
import { createSessionStatusEventFence, eventSessionID, record, sessionWorkLifecycleEvent, text, unwrap, type RuntimeEvent, type Session } from './model';
import { nativeNotificationAuthorization, nativeNotificationScope } from './notification-runtime';
import { notificationIdentifier } from './notification-core';
import { native } from './runtime';
import { app, awaitNotificationCatalogReady, captureHostRequest, epoch, sessionWork } from './state';
import { projectsAttention } from './projects-attention';
import { readProjectsBlocking, type ProjectsBlockingSnapshot } from './projects-attention-blocking';

type ExternalDestination = { kind: 'session'; session: Session } | { kind: 'assistant' | 'schedule'; id: string };

export function installIosLiveActivity(open: (target: ExternalDestination) => void) {
  if (platform.os !== 'ios') return { onEvent: (_event: RuntimeEvent) => {} };

  let disposed = false, revision = 0, owner: string | null = null;
  let state = createInitialNativeLiveActivityState();
  let pending = Promise.resolve();
  let retryCount = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const terminalErrors = new Map<string, true>();
  const retrying = new Set<string>();
  let acceptStatus = createSessionStatusEventFence();
  const blocking = signal<ProjectsBlockingSnapshot>({});
  const invoke = (scope: NonNullable<ReturnType<typeof app.runtimeScope>>): Pick<NativeLiveActivityPlugin, 'start' | 'update' | 'end'> => ({
    start: payload => native('liveActivity.command', { ...payload, command: 'start', expectedHost: scope }),
    update: payload => native('liveActivity.command', { ...payload, command: 'update', expectedHost: scope }),
    end: payload => native('liveActivity.command', { ...payload, command: 'end', expectedHost: scope }),
  });
  let supported: boolean | undefined;

  const evaluate = () => {
    const ticket = ++revision;
    clearTimeout(timer);
    pending = pending.then(async () => {
      if (disposed || ticket !== revision || lifecycle() !== 'active') return;
      const selected = app.connection()?.id, authorization = nativeNotificationAuthorization();
      const identity = selected && authorization ? JSON.stringify([selected, authorization]) : null;
      if (owner !== identity) {
        owner = identity; state = createInitialNativeLiveActivityState(); retryCount = 0;
        terminalErrors.clear(); retrying.clear(); acceptStatus = createSessionStatusEventFence();
      }
      const scope = app.runtimeScope(), snapshot = sessionWork();
      if (!identity || !scope || !nativeNotificationScope() || !snapshot.authoritative) return;
      if (!snapshot.running.size && !state.items.length) return;
      const plugin = invoke(scope);
      supported ??= (await native<{ supported: boolean }>('liveActivity.command', { command: 'supported' })).supported;
      if (!supported || ticket !== revision) return;

      const indexed = app.sessions();
      const sessions = new Map(indexed.map(session => [session.id, session]));
      for (const [id, session] of snapshot.identities) if (!sessions.has(id)) sessions.set(id, { ...session, updated: 0 });
      const rootSessionIds = new Set([...sessions.values()].filter(session => isVisibleGlobalSession(session)).map(session => session.id));
      const sessionTitles = Object.fromEntries([...sessions.values()].map(session => [session.id, session.title]));
      const statuses = Object.fromEntries([...retrying].map(id => [id, { type: 'retry' }]));
      const catalog = buildNativeLiveActivityCatalog({ runningIds: snapshot.running, statuses, sessions: [...sessions.values()] })
        .map(item => {
          const pending = readProjectsBlocking(blocking(), sessions.get(item.sessionId)!.directory, item.sessionId);
          return { ...item, hasPendingPermissions: pending.hasPendingPermission, hasPendingQuestions: pending.hasPendingQuestion,
            startedAt: snapshot.runStartedAt.get(item.sessionId) };
        });
      const result = await runNativeLiveActivityStep({
        available: true, plugin, state, epoch: ticket, getCurrentEpoch: () => disposed ? -1 : ticket, retryCount,
        observation: { sessionId: NATIVE_LIVE_ACTIVITY_ID, statusType: undefined, hasPendingPermissions: false,
          hasPendingQuestions: false, hasSessionError: false, connected: true, now: Date.now(), catalog, rootSessionIds,
          sessionTitles, sessionErrors: Object.fromEntries(terminalErrors) },
      });
      if (result.superseded || disposed) return;
      state = result.state;
      retryCount = result.retry ? retryCount + 1 : 0;
      if (ticket === revision && result.delayMs !== null) timer = setTimeout(evaluate, result.delayMs);
    }).catch(() => {});
  };

  let opening = false, newerTap = false;
  async function recover() {
    const scope = nativeNotificationScope();
    if (!scope || opening || disposed) return;
    const current = () => {
      const next = nativeNotificationScope();
      return !disposed && next?.hostID === scope.hostID && next.generation === scope.generation;
    };
    opening = true;
    try {
      const request = captureHostRequest();
      const target = record(await native('notification.external.peek'));
      if (!notificationIdentifier(target.id) || typeof target.receipt !== 'string' || (target.kind !== 'session' && target.kind !== 'assistant' && target.kind !== 'schedule')) return;
      await awaitNotificationCatalogReady(scope, current);
      if (!current()) return;
      let destination: ExternalDestination;
      if (target.kind === 'session') {
        const matches = app.sessions().filter(item => item.id === target.id);
        if (matches.length > 1) return;
        let session = matches[0];
        if (!session) {
          const identity = record(unwrap(await request(`/api/session/${encodeURIComponent(target.id)}`)));
          const directory = text(identity.directory) || text(record(identity.location).directory);
          if (identity.id !== target.id || !directory) return;
          session = { id: target.id, directory, title: text(identity.title), parentID: text(identity.parentID) || undefined, updated: 0 };
        }
        destination = { kind: 'session', session };
      } else {
        if (target.kind === 'assistant' && app.bots().filter(item => item.id === target.id).length !== 1) return;
        if (target.kind === 'schedule') {
          const matches = app.tasks().filter(item => record(item.task).id === target.id);
          if (matches.length !== 1 || matches[0].projectId !== target.projectID) return;
        }
        destination = { kind: target.kind, id: target.id };
      }
      if (current() && await native<boolean>('notification.external.take', { receipt: target.receipt }) && current()) open(destination);
    } catch {
      // The OS intent stays pending until the current catalog can resolve it.
    } finally {
      opening = false;
      if (newerTap) { newerTap = false; void recover(); }
    }
  }

  effect(() => {
    const key = JSON.stringify([epoch(), app.connection()?.id]);
    const update = () => blocking.set(projectsAttention.snapshot(key).blockingByDirectory);
    const stop = projectsAttention.observe(key, update);
    untracked(update);
    cleanup(stop);
  });
  effect(() => {
    const active = lifecycle() === 'active';
    app.connection(); app.runtimeScope(); app.sessions(); sessionWork(); blocking();
    if (!active) supported = undefined;
    untracked(evaluate);
  });
  effect(() => { nativeNotificationScope(); app.notificationCatalog(); untracked(() => { void recover(); }); });
  cleanup(host.on('notification.external.available', () => {
    if (opening) newerTap = true;
    else void recover();
  }));
  cleanup(() => { disposed = true; clearTimeout(timer); });
  return { onEvent(raw: RuntimeEvent) {
    const event = sessionWorkLifecycleEvent(raw);
    if (!['session.execution.failed', 'session.error', 'session.execution.started', 'session.retry.scheduled',
      'session.execution.succeeded', 'session.execution.interrupted', 'session.idle'].includes(event.type)) return;
    const id = eventSessionID(event);
    if (!notificationIdentifier(id) || !acceptStatus(id, event)) return;
    if (event.type === 'session.execution.failed' || event.type === 'session.error') {
      terminalErrors.set(id, true);
      if (terminalErrors.size > 256) terminalErrors.delete(terminalErrors.keys().next().value!);
    } else if (event.type === 'session.execution.started') terminalErrors.delete(id);
    if (event.type === 'session.retry.scheduled') retrying.add(id);
    else retrying.delete(id);
    evaluate();
  } };
}
