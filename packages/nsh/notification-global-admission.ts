import { notificationAdmission, type NotificationAdmission } from '../web/server/lib/notifications/admission-event.js';
import { notificationPreferenceValue, type NotificationPreferences } from './notification-preferences-core';
import { boundedAdd, createCoalescedFlight, notificationEventMap, sameNotificationScope, type NotificationLanguage, type NotificationScope, type NotificationTarget, type NotificationLiveEvent } from './notification-core';
import type { RuntimeEvent } from './model';

const isKindEnabled = (settings: NotificationPreferences, kind: NotificationAdmission['kind']) =>
  notificationPreferenceValue(settings, 'nativeNotificationsEnabled') && notificationPreferenceValue(settings, notificationEventMap[kind]);

/** One existing observer supplies admitted events. Never projects raw execution, history, token or status traffic. */
export function createNotificationGlobalAdmission(input: {
  scope: () => NotificationScope | null; language: () => NotificationLanguage; active: () => boolean;
  settings: () => NotificationPreferences | null;
  resolve: (admission: NotificationAdmission, current: () => boolean) => readonly NotificationTarget[] | Promise<readonly NotificationTarget[]>;
  deliver: (event: NotificationLiveEvent, admission: NotificationAdmission) => Promise<'scheduled' | 'suppressed' | 'duplicate' | 'stale'>;
  error: (error: 'readFailed' | 'unavailable', eventID: string) => void;
  resolved?: (eventID: string) => void;
}) {
  let alive = true, bound: NotificationScope | null = null, revision = 0;
  const pending = new Map<string, { admission: NotificationAdmission; scope: NotificationScope; language: NotificationLanguage }>(), seen = new Set<string>();
  const bind = () => {
    const next = input.scope();
    if (sameNotificationScope(next, bound) || (!next && !bound)) return;
    revision++; bound = next ? { ...next } : null; pending.clear(); seen.clear(); flight.reset();
  };
  const finish = (id: string) => { boundedAdd(seen, id); pending.delete(id); input.resolved?.(id); };
  const flight = createCoalescedFlight(async () => {
    const turn = revision, batch = [...pending.values()]; let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(2, batch.length) }, async () => {
      while (cursor < batch.length && alive && turn === revision && input.active()) {
        const entry = batch[cursor++], { admission } = entry;
        const valid = () => alive && turn === revision && sameNotificationScope(entry.scope, input.scope()) && entry.language === input.language() && input.active() && pending.get(admission.eventID) === entry;
        const settings = valid() ? input.settings() : null;
        if (!settings) continue;
        if (!isKindEnabled(settings, admission.kind)) { finish(admission.eventID); continue; }
        try {
          const matches = await input.resolve(admission, valid); if (!valid()) continue;
          if (matches.length !== 1 || matches[0].kind !== admission.target.kind || matches[0].id !== admission.target.id) { input.error('unavailable', admission.eventID); continue; }
          const confirmed = input.settings();
          if (!confirmed || !isKindEnabled(confirmed, admission.kind)) continue;
          const result = await input.deliver({ origin: 'live', scope: entry.scope, eventID: admission.eventID, kind: admission.kind, target: { ...admission.target } }, admission);
          if (valid() && result !== 'stale') finish(admission.eventID);
        } catch (error) {
          if (valid() && !(error instanceof Error && error.message === 'notification_catalog_incomplete')) input.error('readFailed', admission.eventID);
        }
      }
    }));
  }, () => alive && input.active());
  async function retry() {
    bind();
    if (!alive || !bound || !input.active()) return;
    for (const [id, entry] of pending) if (entry.language !== input.language()) pending.set(id, { ...entry, language: input.language() });
    return flight.trigger();
  }
  return {
    retry,
    retire(clear = false) { revision++; flight.reset(); if (clear) { pending.clear(); seen.clear(); bound = null; } },
    onEvent(event: RuntimeEvent, scope: NotificationScope) {
      if (!alive || event.key !== 'global' || !input.active() || !sameNotificationScope(scope, input.scope())) return;
      bind();
      if (event.type === 'reconnected' || event.type === 'server.connected') { void retry(); return; }
      if (event.type !== 'yuri:notification-admitted') return;
      const admission = notificationAdmission(event.body);
      if (!admission || seen.has(admission.eventID) || pending.has(admission.eventID)) return;
      pending.set(admission.eventID, { admission, scope: { ...scope }, language: input.language() });
      if (pending.size > 256) pending.delete(pending.keys().next().value!);
      void retry();
    },
    dispose() { alive = false; revision++; pending.clear(); seen.clear(); },
  };
}
