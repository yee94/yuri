import { notificationAdmission } from '../web/server/lib/notifications/admission-event.js';

export const notificationEventMap = {
  completion: 'notifyOnCompletion', subtask: 'notifyOnSubtasks', error: 'notifyOnError', question: 'notifyOnQuestion',
  permission: 'notifyOnPermission', schedule: 'notifyOnScheduledTasks', assistant: 'notifyOnAssistants', goal: 'notifyOnGoals',
} as const;
const notificationKinds = Object.keys(notificationEventMap) as NotificationKind[];
export type NotificationKind = keyof typeof notificationEventMap;
export type NotificationLanguage = 'en' | 'zh-CN' | 'zh-TW' | 'ja' | 'ko' | 'fr' | 'es' | 'pl' | 'pt-BR' | 'uk';
export type NotificationTarget = { kind: 'session' | 'assistant' | 'schedule'; id: string };
export type NotificationScope = { hostID: string; generation: number };
export type NotificationStatus = { authorization: 'notDetermined' | 'denied' | 'authorized' | 'provisional' | 'ephemeral' | 'unknown'; alert: 'enabled' | 'disabled' | 'unsupported' | 'unknown'; sound: 'enabled' | 'disabled' | 'unsupported' | 'unknown'; badge: 'enabled' | 'disabled' | 'unsupported' | 'unknown'; backgroundPush: boolean };
export type NotificationConfiguration = { hostID: string; enabled: boolean; mode: 'always' | 'hidden-only'; events: NotificationKind[]; language: NotificationLanguage };
export type NotificationCall = (name: string, body?: Record<string, unknown>, options?: { timeout: number }) => Promise<unknown>;
export type NotificationOnboardingStorage = { getItem: (key: string) => Promise<string | null>; setItem: (key: string, value: string) => Promise<void> };
export type NotificationLiveEvent = { origin: 'live'; scope: NotificationScope; eventID: string; kind: NotificationKind; target?: NotificationTarget };

export const notificationIdentifier = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
/** A typed namespace plus two bounded domain IDs; target/Host/lease identifiers remain limited to 128. */
export const notificationEventIdentifier = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,384}$/.test(value);
export const isNotificationAuthID = (value: unknown): value is string => notificationIdentifier(value) && value !== 'legacy';
export const notificationObject = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
export const hasExactKeys = (value: Record<string, unknown>, sortedKeys: string) => Object.keys(value).sort().join(',') === sortedKeys;
export const sameNotificationScope = (a: NotificationScope | null, b: NotificationScope | null) => !!a && !!b && a.hostID === b.hostID && a.generation === b.generation;
export const boundedSet = <K, V>(map: Map<K, V>, key: K, value: V, limit = 256) => { map.set(key, value); if (map.size > limit) map.delete(map.keys().next().value!); };
export const boundedAdd = <K>(set: Set<K>, key: K, limit = 256) => { set.add(key); if (set.size > limit) set.delete(set.values().next().value!); };

export function createCoalescedFlight(run: () => Promise<void>, canContinue: () => boolean) {
  let flight: Promise<void> | null = null, dirty = false;
  return {
    active: () => !!flight,
    reset() { flight = null; dirty = false; },
    trigger(): Promise<void> {
      if (flight) { dirty = true; return flight; }
      let work!: Promise<void>;
      work = (async () => { try { do { dirty = false; await run(); } while (dirty && canContinue()); } finally { if (flight === work) flight = null; } })();
      return (flight = work);
    },
  };
}

export function notificationStatus(value: unknown): NotificationStatus {
  const d = notificationObject(value);
  if (!d || !['notDetermined', 'denied', 'authorized', 'provisional', 'ephemeral', 'unknown'].includes(String(d.authorization)) || typeof d.backgroundPush !== 'boolean'
    || !['alert', 'sound', 'badge'].every(k => ['enabled', 'disabled', 'unsupported', 'unknown'].includes(String(d[k])))) throw new Error('notification_invalid_status');
  return { authorization: d.authorization as NotificationStatus['authorization'], alert: d.alert as NotificationStatus['alert'], sound: d.sound as NotificationStatus['sound'], badge: d.badge as NotificationStatus['badge'], backgroundPush: d.backgroundPush };
}
export const notificationAuthorized = (status: NotificationStatus) => ['authorized', 'provisional', 'ephemeral'].includes(status.authorization);
export function notificationLanguage(value: string): NotificationLanguage {
  if (value.startsWith('zh')) return /TW|HK|Hant/.test(value) ? 'zh-TW' : 'zh-CN';
  if (value.startsWith('pt')) return 'pt-BR';
  const lang = value.split(/[-_]/)[0];
  return ['ja', 'ko', 'fr', 'es', 'pl', 'uk'].includes(lang) ? lang as NotificationLanguage : 'en';
}
export function notificationTarget(value: unknown): NotificationTarget | null {
  const d = notificationObject(value);
  return d && hasExactKeys(d, 'id,kind') && ['session', 'assistant', 'schedule'].includes(String(d.kind)) && notificationIdentifier(d.id) ? { kind: d.kind as NotificationTarget['kind'], id: d.id } : null;
}
/** Only a successful authoritative settings snapshot may enter this projection. Unknown is not disabled. */
export function notificationConfiguration(hostID: string, value: unknown, language: NotificationLanguage): NotificationConfiguration {
  const d = notificationObject(value);
  if (!notificationIdentifier(hostID) || !d || ['nativeNotificationsEnabled', ...Object.values(notificationEventMap)].some(k => k in d && typeof d[k] !== 'boolean')
    || ('notificationMode' in d && d.notificationMode !== 'always' && d.notificationMode !== 'hidden-only')) throw new Error('notification_invalid_configuration');
  return {
    hostID, enabled: d.nativeNotificationsEnabled === true, mode: d.notificationMode === 'always' ? 'always' : 'hidden-only', language,
    events: notificationKinds.filter(kind => typeof d[notificationEventMap[kind]] === 'boolean' ? d[notificationEventMap[kind]] === true : kind !== 'subtask'),
  };
}
/** Turning a preference on is not permission. Denial must never optimistically turn the toggle on. */
export async function requestNotificationEnable(call: NotificationCall): Promise<NotificationStatus> {
  const status = notificationStatus(await call('notification.status'));
  return status.authorization === 'notDetermined' ? notificationStatus(await call('notification.request', undefined, { timeout: 0 })) : status;
}
export const notificationOnboardingStorageKey = (os: 'ios' | 'android') => `yuri.${os}PushOnboardingAttempted`;

/** Request system notification permission at most once per install after entering a connected instance. */
export function createNotificationOnboarding(input: { os: string; call: NotificationCall; storage: NotificationOnboardingStorage; active: () => boolean; onAuthorized?: () => void }) {
  let attempted = false, pending: Promise<boolean> | null = null;
  return () => {
    if (attempted || (input.os !== 'ios' && input.os !== 'android') || !input.active()) return pending ?? Promise.resolve(false);
    if (pending) return pending;
    const key = notificationOnboardingStorageKey(input.os), mark = () => { attempted = true; return input.storage.setItem(key, '1').catch(() => {}); };
    let work!: Promise<boolean>;
    work = (async () => {
      try {
        if (await input.storage.getItem(key) === '1') { attempted = true; return false; }
        if (!input.active()) return false;
        if (notificationStatus(await input.call('notification.status')).authorization !== 'notDetermined') { await mark(); return false; }
        if (!input.active()) return false;
        const next = notificationStatus(await input.call('notification.request', undefined, { timeout: 0 }));
        await mark();
        if (notificationAuthorized(next)) input.onAuthorized?.();
        return true;
      } catch { return false; }
      finally { if (pending === work) pending = null; }
    })();
    return (pending = work);
  };
}

const transientErrors = new Set(['notification_stale', 'settings_operation_stale', 'host_operation_stale', 'runtime_host_scope_stale', 'Connection changed']);
/**
 * After onboarding permission is granted, enable `nativeNotificationsEnabled` on the
 * same connected Host if it is still off, then refresh native configuration so APNs
 * registers immediately. Survives the brief authority retirement while iOS dismisses
 * the system permission alert and returns to active.
 */
export function createNotificationOnboardingEnable(input: {
  read: () => Promise<Readonly<{ nativeNotificationsEnabled?: boolean }>>;
  write: (changes: { nativeNotificationsEnabled: boolean }) => Promise<unknown>;
  refresh: () => Promise<unknown>; scope: () => NotificationScope | null; active: () => boolean;
}) {
  let pendingHostID: string | null = null, flight: Promise<boolean> | null = null;
  return {
    arm(hostID: string) { if (notificationIdentifier(hostID)) pendingHostID = hostID; },
    clear() { pendingHostID = null; },
    pending: () => pendingHostID,
    run(): Promise<boolean> {
      const target = pendingHostID, scope = input.scope();
      if (!target || !input.active() || !scope) return flight ?? Promise.resolve(false);
      if (scope.hostID !== target) { pendingHostID = null; return Promise.resolve(false); }
      if (flight) return flight;
      let work!: Promise<boolean>;
      work = (async () => {
        try {
          const snapshot = await input.read(); if (pendingHostID !== target) return false;
          if (snapshot.nativeNotificationsEnabled !== true) await input.write({ nativeNotificationsEnabled: true });
          if (pendingHostID !== target) return false;
          await input.refresh();
          if (pendingHostID === target) pendingHostID = null;
          return true;
        } catch (error) {
          if (pendingHostID === target && input.active() && input.scope() && !(error instanceof Error && transientErrors.has(error.message))) pendingHostID = null;
          return false;
        } finally { if (flight === work) flight = null; }
      })();
      return (flight = work);
    },
  };
}

/** No status/busy observer, history reader, timer, background task or connection of its own. */
export function createNotificationDelivery(input: { call: NotificationCall; scope: () => NotificationScope | null }) {
  let revision = 0, lease: { id: string; scope: NotificationScope; revision: number } | null = null;
  const leaseValid = (entry = lease) => !!entry && sameNotificationScope(entry.scope, input.scope());
  return {
    async configure(config: NotificationConfiguration) {
      const captured = input.scope(), turn = ++revision, previous = lease;
      if (!captured || config.hostID !== captured.hostID) { lease = null; throw new Error('notification_stale'); }
      if (lease && !sameNotificationScope(lease.scope, captured)) lease = null;
      let response: Record<string, unknown> | null;
      try { response = notificationObject(await input.call('notification.configure', { ...config })); }
      catch (error) {
        if (turn === revision && sameNotificationScope(captured, input.scope()) && previous && sameNotificationScope(previous.scope, captured)) lease = { ...previous, revision: turn };
        throw error;
      }
      if (turn !== revision || !sameNotificationScope(captured, input.scope())) return;
      if (!response || !notificationIdentifier(response.lease)) throw new Error('notification_invalid_lease');
      lease = { id: response.lease, scope: { ...captured }, revision: turn };
    },
    invalidate() { revision++; lease = null; },
    ready: () => leaseValid(),
    leaseCurrent: (id: unknown) => leaseValid() && id === lease!.id,
    route: (value: unknown): NotificationTarget | null => {
      const d = notificationObject(value), c = lease;
      return d && hasExactKeys(d, 'hostID,lease,target') && leaseValid(c) && d.hostID === c!.scope.hostID && d.lease === c!.id ? notificationTarget(d.target) : null;
    },
    async acceptLive(event: NotificationLiveEvent, proof?: unknown): Promise<'scheduled' | 'suppressed' | 'duplicate' | 'stale'> {
      const c = lease;
      if (!leaseValid(c) || !sameNotificationScope(c!.scope, event.scope)) return 'stale';
      if (event.origin !== 'live' || !notificationEventIdentifier(event.eventID) || !notificationKinds.includes(event.kind) || (event.target !== undefined && !notificationTarget(event.target))) throw new Error('notification_invalid_event');
      const admission = notificationAdmission(proof);
      if (!admission || admission.kind !== event.kind || admission.eventID !== event.eventID || admission.target.kind !== event.target?.kind || admission.target.id !== event.target.id) throw new Error('notification_invalid_admission');
      // Explicit allowlist: never forward a spread of an upstream event (text, URLs, credentials, error details).
      const result = notificationObject(await input.call('notification.live', { lease: c!.id, eventID: event.eventID, kind: event.kind, target: admission.target, admission }));
      if (revision !== c!.revision || !leaseValid(c)) return 'stale';
      if (!result || !['scheduled', 'suppressed', 'duplicate'].includes(String(result.result))) throw new Error('notification_invalid_result');
      return result.result as 'scheduled' | 'suppressed' | 'duplicate';
    },
  };
}
