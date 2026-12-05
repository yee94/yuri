import { notificationAdmission } from '../web/server/lib/notifications/admission-event.js';

const notificationKinds = ['completion', 'subtask', 'error', 'question', 'permission', 'schedule', 'assistant', 'goal'] as const;
export type NotificationKind = typeof notificationKinds[number];
export type NotificationLanguage = 'en' | 'zh-CN' | 'zh-TW' | 'ja' | 'ko' | 'fr' | 'es' | 'pl' | 'pt-BR' | 'uk';
export type NotificationTarget = { kind: 'session' | 'assistant' | 'schedule'; id: string };
export type NotificationScope = { hostID: string; generation: number };
export type NotificationStatus = {
  authorization: 'notDetermined' | 'denied' | 'authorized' | 'provisional' | 'ephemeral' | 'unknown';
  alert: 'enabled' | 'disabled' | 'unsupported' | 'unknown';
  sound: 'enabled' | 'disabled' | 'unsupported' | 'unknown';
  badge: 'enabled' | 'disabled' | 'unsupported' | 'unknown';
  backgroundPush: boolean;
};
export type NotificationConfiguration = { hostID: string; enabled: boolean; mode: 'always' | 'hidden-only'; events: NotificationKind[]; language: NotificationLanguage };
export type NotificationCall = (name: string, body?: Record<string, unknown>, options?: { timeout: number }) => Promise<unknown>;
export const notificationIdentifier = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
/** A typed namespace plus two bounded domain IDs; target/Host/lease identifiers remain limited to 128. */
export const notificationEventIdentifier = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,384}$/.test(value);
const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

export function notificationStatus(value: unknown): NotificationStatus {
  const data = object(value);
  if (!data || !['notDetermined', 'denied', 'authorized', 'provisional', 'ephemeral', 'unknown'].includes(String(data.authorization)) || typeof data.backgroundPush !== 'boolean'
    || !['alert', 'sound', 'badge'].every(key => ['enabled', 'disabled', 'unsupported', 'unknown'].includes(String(data[key])))) throw new Error('notification_invalid_status');
  return { authorization: data.authorization as NotificationStatus['authorization'], alert: data.alert as NotificationStatus['alert'], sound: data.sound as NotificationStatus['sound'], badge: data.badge as NotificationStatus['badge'], backgroundPush: data.backgroundPush };
}
export const notificationAuthorized = (status: NotificationStatus) => ['authorized', 'provisional', 'ephemeral'].includes(status.authorization);
export function notificationLanguage(value: string): NotificationLanguage {
  if (value.startsWith('zh')) return /TW|HK|Hant/.test(value) ? 'zh-TW' : 'zh-CN';
  if (value.startsWith('pt')) return 'pt-BR';
  const language = value.split(/[-_]/)[0];
  return ['ja', 'ko', 'fr', 'es', 'pl', 'uk'].includes(language) ? language as NotificationLanguage : 'en';
}
export function notificationTarget(value: unknown): NotificationTarget | null {
  const data = object(value);
  if (!data || Object.keys(data).sort().join(',') !== 'id,kind' || !['session', 'assistant', 'schedule'].includes(String(data.kind)) || !notificationIdentifier(data.id)) return null;
  return { kind: data.kind as NotificationTarget['kind'], id: data.id };
}

const eventSettings: Record<NotificationKind, string> = {
  completion: 'notifyOnCompletion', subtask: 'notifyOnSubtasks', error: 'notifyOnError', question: 'notifyOnQuestion',
  permission: 'notifyOnPermission', schedule: 'notifyOnScheduledTasks', assistant: 'notifyOnAssistants', goal: 'notifyOnGoals',
};
/** Only a successful authoritative settings snapshot may enter this projection. Unknown is not disabled. */
export function notificationConfiguration(hostID: string, value: unknown, language: NotificationLanguage): NotificationConfiguration {
  const data = object(value);
  if (!notificationIdentifier(hostID) || !data) throw new Error('notification_invalid_configuration');
  if (['nativeNotificationsEnabled', ...Object.values(eventSettings)].some(key => key in data && typeof data[key] !== 'boolean')
    || ('notificationMode' in data && data.notificationMode !== 'always' && data.notificationMode !== 'hidden-only')) throw new Error('notification_invalid_configuration');
  return {
    hostID, enabled: data.nativeNotificationsEnabled === true, mode: data.notificationMode === 'always' ? 'always' : 'hidden-only', language,
    events: notificationKinds.filter(kind => typeof data[eventSettings[kind]] === 'boolean' ? data[eventSettings[kind]] === true : kind !== 'subtask'),
  };
}

/** Turning a preference on is not permission. Denial must never optimistically turn the toggle on. */
export async function requestNotificationEnable(call: NotificationCall): Promise<NotificationStatus> {
  let status = notificationStatus(await call('notification.status'));
  if (status.authorization === 'notDetermined') status = notificationStatus(await call('notification.request', undefined, { timeout: 0 }));
  return status;
}

export type NotificationOnboardingStorage = {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
};

export const notificationOnboardingStorageKey = (os: 'ios' | 'android') => `yuri.${os}PushOnboardingAttempted`;

/** Request system notification permission at most once per install after entering a connected instance. */
export function createNotificationOnboarding(input: {
  os: string;
  call: NotificationCall;
  storage: NotificationOnboardingStorage;
  active: () => boolean;
  onAuthorized?: () => void;
}) {
  let attempted = false;
  let pending: Promise<boolean> | null = null;
  return () => {
    if (attempted || (input.os !== 'ios' && input.os !== 'android') || !input.active()) return pending ?? Promise.resolve(false);
    if (pending) return pending;
    const key = notificationOnboardingStorageKey(input.os);
    const work = (async () => {
      try {
        if (await input.storage.getItem(key) === '1') { attempted = true; return false; }
        if (!input.active()) return false;
        const current = notificationStatus(await input.call('notification.status'));
        if (current.authorization !== 'notDetermined') {
          attempted = true;
          await input.storage.setItem(key, '1').catch(() => {});
          return false;
        }
        if (!input.active()) return false;
        const next = notificationStatus(await input.call('notification.request', undefined, { timeout: 0 }));
        attempted = true;
        await input.storage.setItem(key, '1').catch(() => {});
        if (notificationAuthorized(next)) input.onAuthorized?.();
        return true;
      } catch {
        return false;
      }
    })();
    pending = work;
    void work.finally(() => { if (pending === work) pending = null; });
    return work;
  };
}

/**
 * After onboarding permission is granted, enable `nativeNotificationsEnabled` on the
 * same connected Host if it is still off, then refresh native configuration so APNs
 * registers immediately. Survives the brief authority retirement while iOS dismisses
 * the system permission alert and returns to active.
 */
export function createNotificationOnboardingEnable(input: {
  read: () => Promise<Readonly<{ nativeNotificationsEnabled?: boolean }>>;
  write: (changes: { nativeNotificationsEnabled: boolean }) => Promise<unknown>;
  refresh: () => Promise<unknown>;
  scope: () => NotificationScope | null;
  active: () => boolean;
}) {
  let pendingHostID: string | null = null;
  let flight: Promise<boolean> | null = null;
  const isTransient = (error: unknown) => !input.active() || !input.scope()
    || (error instanceof Error && (
      error.message === 'notification_stale'
      || error.message === 'settings_operation_stale'
      || error.message === 'host_operation_stale'
      || error.message === 'runtime_host_scope_stale'
      || error.message === 'Connection changed'
    ));
  return {
    arm(hostID: string) {
      if (notificationIdentifier(hostID)) pendingHostID = hostID;
    },
    clear() { pendingHostID = null; },
    pending: () => pendingHostID,
    run(): Promise<boolean> {
      const targetHostID = pendingHostID;
      if (!targetHostID || !input.active()) return flight ?? Promise.resolve(false);
      const currentScope = input.scope();
      if (!currentScope) return flight ?? Promise.resolve(false);
      if (currentScope.hostID !== targetHostID) {
        pendingHostID = null;
        return Promise.resolve(false);
      }
      if (flight) return flight;
      const work = (async () => {
        try {
          const snapshot = await input.read();
          if (pendingHostID !== targetHostID) return false;
          if (snapshot.nativeNotificationsEnabled !== true) {
            await input.write({ nativeNotificationsEnabled: true });
          }
          if (pendingHostID !== targetHostID) return false;
          await input.refresh();
          if (pendingHostID === targetHostID) pendingHostID = null;
          return true;
        } catch (error) {
          if (pendingHostID === targetHostID && !isTransient(error)) pendingHostID = null;
          return false;
        }
      })();
      flight = work;
      void work.finally(() => { if (flight === work) flight = null; });
      return work;
    },
  };
}

export type NotificationLiveEvent = {
  origin: 'live'; scope: NotificationScope; eventID: string; kind: NotificationKind; target?: NotificationTarget;
};
/** No status/busy observer, history reader, timer, background task or connection of its own. */
export function createNotificationDelivery(input: { call: NotificationCall; scope: () => NotificationScope | null }) {
  let revision = 0;
  let lease: { id: string; scope: NotificationScope; revision: number } | null = null;
  const same = (a: NotificationScope, b: NotificationScope | null) => !!b && a.hostID === b.hostID && a.generation === b.generation;
  return {
    async configure(config: NotificationConfiguration) {
      const captured = input.scope(), turn = ++revision;
      const previous = lease;
      if (!captured || config.hostID !== captured.hostID) { lease = null; throw new Error('notification_stale'); }
      if (lease && !same(lease.scope, captured)) lease = null;
      let response: Record<string, unknown> | null;
      try { response = object(await input.call('notification.configure', { ...config })); }
      catch (error) {
        if (turn === revision && same(captured, input.scope()) && previous && same(previous.scope, captured)) lease = { ...previous, revision: turn };
        throw error;
      }
      if (turn !== revision || !same(captured, input.scope())) return;
      if (!response || !notificationIdentifier(response.lease)) throw new Error('notification_invalid_lease');
      lease = { id: response.lease, scope: { ...captured }, revision: turn };
    },
    invalidate() { revision++; lease = null; },
    ready(): boolean { return !!lease && same(lease.scope, input.scope()); },
    leaseCurrent(id: unknown): boolean { return !!lease && id === lease.id && same(lease.scope, input.scope()); },
    route(value: unknown): NotificationTarget | null {
      const data = object(value), captured = lease;
      if (!data || Object.keys(data).sort().join(',') !== 'hostID,lease,target' || !captured || !same(captured.scope, input.scope())
        || data.hostID !== captured.scope.hostID || data.lease !== captured.id) return null;
      return notificationTarget(data.target);
    },
    async acceptLive(event: NotificationLiveEvent, proof?: unknown): Promise<'scheduled' | 'suppressed' | 'duplicate' | 'stale'> {
      const captured = lease;
      if (!captured || !same(captured.scope, input.scope()) || !same(captured.scope, event.scope)) return 'stale';
      if (event.origin !== 'live' || !notificationEventIdentifier(event.eventID) || !notificationKinds.includes(event.kind)
        || (event.target !== undefined && !notificationTarget(event.target))) throw new Error('notification_invalid_event');
      const admission = notificationAdmission(proof);
      if (!admission || admission.kind !== event.kind || admission.eventID !== event.eventID
        || admission.target.kind !== event.target?.kind || admission.target.id !== event.target.id) throw new Error('notification_invalid_admission');
      // Explicit allowlist: never forward a spread of an upstream event (text, URLs, credentials, error details).
      const result = object(await input.call('notification.live', { lease: captured.id, eventID: event.eventID, kind: event.kind, target: admission.target, admission }));
      if (revision !== captured.revision || !same(captured.scope, input.scope())) return 'stale';
      if (!result || !['scheduled', 'suppressed', 'duplicate'].includes(String(result.result))) throw new Error('notification_invalid_result');
      return result.result as 'scheduled' | 'suppressed' | 'duplicate';
    },
  };
}
