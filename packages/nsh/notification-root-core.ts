import { type RuntimeEvent } from './model';
import { createCoalescedFlight, isNotificationAuthID, sameNotificationScope, type NotificationCall, type NotificationLanguage, type NotificationScope } from './notification-core';
import { createNotificationGlobalAdmission } from './notification-global-admission';
import { createNotificationIdentityResolver, type NotificationIdentityInput, type NotificationCatalogIdentity } from './notification-session-live';
import { createNotificationRecovery, notificationRecoveryFingerprint, notificationRecoveryTap, type NotificationRecoveryRecord } from './notification-global-recovery';
import type { createNotificationSettingsTransport } from './notification-preferences-core';
import type { NotificationAdmission } from '../web/server/lib/notifications/admission-event.js';
import { createNotificationLaunchTransport } from './notification-launch-transport';

export type { NotificationCatalogIdentity } from './notification-session-live';
export type NotificationRootState = { ready: boolean; refreshing: boolean; error: 'readFailed' | 'unavailable' | 'unsupported' | null; recovery: 'idle' | 'waitingReady' | 'unsupported' | 'resolving' | 'opened' | 'unavailable' };
type Transport = ReturnType<typeof createNotificationSettingsTransport>;
const unsupported = () => { throw new Error('notification_unsupported'); };

export type NotificationRootInput<Destination> = {
  transport: Transport; scope: () => NotificationScope | null; sessions: NotificationIdentityInput['sessions'];
  lookup?: NotificationIdentityInput['lookup']; catalog?: NotificationIdentityInput['catalog'];
  catalogReady?: (current: () => boolean) => Promise<void>; authorizationID?: () => string | null; call?: NotificationCall; now?: () => number;
  resolve: (identity: NotificationCatalogIdentity, current: () => boolean) => readonly Destination[] | Promise<readonly Destination[]>;
  open: (destination: Destination, current: () => boolean) => boolean | void | Promise<boolean | void>;
  changed: (state: NotificationRootState) => void;
};

/** One production root controller; the outer root owns the only event and tap subscriptions. */
export function createNotificationRootController<Destination>(input: NotificationRootInput<Destination>) {
  let alive = true, active = false, bound: NotificationScope | null = null, language: NotificationLanguage = 'en', generation = 0;
  let authorization: string | null = null, launchEpoch = 0, pendingTap: string | null = null, peeked: NotificationRecoveryRecord | null = null;
  let state: NotificationRootState = { ready: false, refreshing: false, error: null, recovery: 'waitingReady' };
  const failures = new Map<string, NonNullable<NotificationRootState['error']>>(), dismissed = new Set<string>();
  const set = (change: Partial<NotificationRootState>) => {
    if (!alive) return;
    const next = { ...state, ...change, error: [...failures].find(([src]) => !dismissed.has(src))?.[1] ?? null };
    if ((Object.keys(next) as (keyof NotificationRootState)[]).every(k => next[k] === state[k])) return;
    state = next; input.changed(state);
  };
  const failure = (src: string, err: NonNullable<NotificationRootState['error']>) => { failures.set(src, err); dismissed.delete(src); set({}); };
  const resolved = (src: string) => { failures.delete(src); dismissed.delete(src); set({}); };
  const current = (scope: NotificationScope, turn = generation) => alive && active && turn === generation && sameNotificationScope(scope, bound) && sameNotificationScope(scope, input.scope());
  const ready = () => !!bound && current(bound) && state.ready && input.transport.delivery.ready() && sameNotificationScope(input.transport.confirmed()?.scope ?? null, bound);
  const currentAuth = () => { const v = input.authorizationID?.(); return isNotificationAuthID(v) ? v : null; };
  const resolveIdentity = createNotificationIdentityResolver({ sessions: input.sessions, lookup: input.lookup ?? unsupported, catalog: input.catalog ?? unsupported });
  const identity = async (admission: NotificationAdmission, valid: () => boolean) => { if (!input.catalogReady) return unsupported(); await input.catalogReady(valid); return valid() ? resolveIdentity(admission, valid) : null; };
  const resetLaunch = () => { launchEpoch++; launch.invalidate(); peeked = null; };

  const admitted = createNotificationGlobalAdmission({
    scope: input.scope, language: () => language, active: () => alive && active, settings: () => input.transport.confirmed()?.preferences ?? null,
    resolve: async (admission, valid) => await identity(admission, valid) ? [{ ...admission.target }] : [],
    deliver: async (event, admission) => {
      if (!bound || !current(bound)) return 'stale';
      if (!authorization || authorization !== currentAuth()) { failure(`live:${event.eventID}`, 'unsupported'); return 'stale'; }
      return input.transport.delivery.acceptLive(event, admission);
    },
    error: (err, id) => failure(`live:${id}`, err), resolved: id => resolved(`live:${id}`),
  });
  const recoveryScope = () => ready() && bound && authorization && authorization === currentAuth() ? { connectionID: bound.hostID, generation: bound.generation, authorizationID: authorization } : null;
  const launch = createNotificationLaunchTransport({ call: input.call ?? unsupported, scope: recoveryScope, validateRoute: input.transport.delivery.route });
  const recovery = createNotificationRecovery<Destination>({
    scope: recoveryScope, now: input.now ?? Date.now, valid: record => launch.isCurrent(record.receipt), consume: launch.consume, open: input.open,
    read: async receipt => {
      if (!peeked || peeked.receipt !== receipt) throw new Error('notification_stale');
      const record = await launch.read(receipt);
      if (notificationRecoveryFingerprint(record) !== notificationRecoveryFingerprint(peeked)) throw new Error('notification_invalid_claim');
      return record;
    },
    resolve: async (admission, valid) => { const target = await identity(admission, valid); return valid() && target ? input.resolve(target, valid) : []; },
  });

  const launchFlight = createCoalescedFlight(async () => {
    if (!ready() || !authorization || authorization !== currentAuth() || !input.call || !input.catalogReady) return;
    const captured = { ...bound! }, turn = generation, binding = authorization, launchTurn = launchEpoch;
    const valid = () => current(captured, turn) && ready() && binding === currentAuth() && launchTurn === launchEpoch;
    let source = pendingTap ? `launch:${pendingTap}` : 'launch:read';
    try {
      // Readiness is awaited before claim. A partial/failed catalog is never empty success.
      await input.catalogReady!(valid); if (!valid()) return;
      const record = await launch.peek(); if (!valid()) return;
      resolved('launch:read'); resolved('launch:authorization');
      if (record === null) { pendingTap = null; set({ recovery: 'idle' }); return; }
      source = `launch:${record.receipt}`;
      const now = (input.now ?? Date.now)();
      if (record.connectionID !== captured.hostID || record.authorizationID !== binding || record.createdAt > now || record.expiresAt <= now || (pendingTap && record.receipt !== pendingTap)) { set({ recovery: 'unavailable' }); failure(source, 'unavailable'); return; }
      peeked = record; set({ recovery: 'resolving' });
      const result = await recovery.route({ v: 1, receipt: record.receipt }); if (!valid()) return;
      if (result === 'opened') { pendingTap = null; resolved(source); set({ recovery: 'opened' }); }
      else if (result === 'unavailable') { set({ recovery: 'unavailable' }); failure(source, 'unavailable'); }
      else set({ recovery: 'waitingReady' });
    } catch (error) {
      if (!valid()) return;
      if (error instanceof Error && error.message === 'notification_catalog_incomplete') set({ recovery: 'waitingReady' });
      else { failure(source, 'readFailed'); set({ recovery: 'unavailable' }); }
    }
  }, () => ready());

  const recoverLaunch = async (explicit = false) => {
    if (!ready()) { set({ recovery: 'waitingReady' }); return; }
    if (!authorization || authorization !== currentAuth() || !input.call || !input.catalogReady) { set({ recovery: 'unsupported' }); if (explicit) failure('launch:authorization', 'unsupported'); return; }
    return launchFlight.trigger();
  };
  const retryReady = async () => { if (ready()) { await admitted.retry(); if (ready()) await recoverLaunch(); } };
  const refreshFlight = createCoalescedFlight(async () => {
    if (!bound || !current(bound)) return;
    const captured = { ...bound }, turn = generation;
    set({ refreshing: true });
    try { await input.transport.refresh(); if (current(captured, turn)) { resolved('settings'); set({ ready: true }); await retryReady(); } }
    catch (error) { if (current(captured, turn) && !(error instanceof Error && error.message === 'notification_stale')) failure('settings', 'readFailed'); }
    if (current(captured, turn)) set({ refreshing: false });
  }, () => !!bound && current(bound));
  const refresh = () => bound && current(bound) ? refreshFlight.trigger() : Promise.resolve();
  const off = input.transport.onConfirmed(v => { if (bound && current(bound) && sameNotificationScope(v.scope, bound)) { resolved('settings'); set({ ready: true }); if (!refreshFlight.active()) void retryReady(); } });

  return {
    state: () => state, refresh,
    async recover() { pendingTap = null; resetLaunch(); if (ready()) await admitted.retry(); return recoverLaunch(true); },
    async route(value: unknown) {
      const receipt = notificationRecoveryTap(value);
      if (!receipt) { failure('launch:tap', 'unavailable'); return; }
      resolved('launch:tap');
      if (pendingTap !== receipt) resetLaunch();
      pendingTap = receipt; await recoverLaunch(true);
    },
    dismissUnavailable() { for (const src of failures.keys()) dismissed.add(src); set({}); },
    bind(scope: NotificationScope | null, nextLanguage: NotificationLanguage, foreground: boolean) {
      if (!alive) return;
      const hostChanged = !sameNotificationScope(scope, bound) && (scope !== null || bound !== null);
      const nextAuth = currentAuth(), authChanged = nextAuth !== authorization, changed = hostChanged || authChanged || language !== nextLanguage;
      const resumed = foreground && !active, paused = !foreground && active;
      active = foreground;
      if (changed || paused || resumed) {
        generation++; bound = scope ? { ...scope } : null; language = nextLanguage; authorization = nextAuth;
        refreshFlight.reset(); launchFlight.reset(); peeked = null; launch.invalidate(); admitted.retire(hostChanged || authChanged);
        if (hostChanged || authChanged) { failures.clear(); dismissed.clear(); input.transport.invalidate(); }
        else if (changed) input.transport.retireReads();
        set({ ready: !!input.transport.confirmed() && input.transport.delivery.ready(), refreshing: false, error: null, recovery: 'waitingReady' });
      }
      if (active && bound && (changed || resumed)) void refresh();
    },
    onEvent(event: RuntimeEvent, scope: NotificationScope) {
      if (!bound || !current(bound) || event.key !== 'global' || !sameNotificationScope(scope, bound)) return;
      // The Host has no general settings revision tip today. Do not invent yuri:settings-changed.
      if (event.type === 'reconnected' || event.type === 'server.connected') { void refresh(); return; }
      admitted.onEvent(event, scope);
    },
    dispose() { alive = false; generation++; off(); admitted.dispose(); recovery.dispose(); launch.dispose(); input.transport.invalidate(); },
  };
}
