import { describe, expect, it } from 'vitest';
import { createNotificationDelivery, createNotificationOnboarding, createNotificationOnboardingEnable, notificationAuthorized, notificationConfiguration, notificationLanguage, notificationOnboardingStorageKey, notificationStatus, notificationTarget, requestNotificationEnable, type NotificationLiveEvent, type NotificationScope } from './notification-core';
import { notificationMessageKeys } from './notification-messages';
import { createNotificationAdmission } from '../web/server/lib/notifications/admission-event.js';
import { dict as en } from '../ui/src/lib/i18n/messages/en';
import { dict as zhCN } from '../ui/src/lib/i18n/messages/zh-CN';
import { dict as zhTW } from '../ui/src/lib/i18n/messages/zh-TW';
import { dict as ja } from '../ui/src/lib/i18n/messages/ja';
import { dict as ko } from '../ui/src/lib/i18n/messages/ko';
import { dict as fr } from '../ui/src/lib/i18n/messages/fr';
import { dict as es } from '../ui/src/lib/i18n/messages/es';
import { dict as pl } from '../ui/src/lib/i18n/messages/pl';
import { dict as ptBR } from '../ui/src/lib/i18n/messages/pt-BR';
import { dict as uk } from '../ui/src/lib/i18n/messages/uk';
const notificationMessages: Record<string, Record<string, string>> = { en, 'zh-CN': zhCN, 'zh-TW': zhTW, ja, ko, fr, es, pl, 'pt-BR': ptBR, uk };

const status = (authorization: string) => ({ authorization, alert: 'enabled', sound: 'disabled', badge: 'unsupported', backgroundPush: false });
const scope = { hostID: 'host-a', generation: 4 };
const config = notificationConfiguration(scope.hostID, { nativeNotificationsEnabled: true }, 'en');
const admission = createNotificationAdmission('completion', { kind: 'session', id: 'session_1' }, { type: 'session', sessionID: 'session_1', directory: '/project', parentID: null, boundaryID: 'event-1' })!;
const event: NotificationLiveEvent = { origin: 'live', scope, eventID: admission.eventID, kind: 'completion', target: admission.target };

describe('native notification boundary', () => {
  it('reads every iOS authorization state without conflating permission, alert settings or APNs', () => {
    for (const value of ['notDetermined', 'denied', 'authorized', 'provisional', 'ephemeral', 'unknown']) {
      const result = notificationStatus(status(value));
      expect(notificationAuthorized(result)).toBe(['authorized', 'provisional', 'ephemeral'].includes(value));
      expect(result.backgroundPush).toBe(false);
    }
    expect(notificationStatus({ ...status('authorized'), backgroundPush: true }).backgroundPush).toBe(true);
    for (const invalid of [null, {}, { ...status('authorized'), backgroundPush: 'true' }, { ...status('allowed') }, { ...status('authorized'), alert: true }]) expect(() => notificationStatus(invalid)).toThrow();
  });
  it('requests only notDetermined and never claims denied permission was enabled', async () => {
    for (const value of ['denied', 'authorized', 'provisional', 'ephemeral', 'unknown']) {
      const calls: string[] = [];
      const result = await requestNotificationEnable(async name => { calls.push(name); return status(value); });
      expect(result.authorization).toBe(value); expect(calls).toEqual(['notification.status']);
    }
    const calls: string[] = [];
    const options: Array<{ timeout: number } | undefined> = [];
    expect((await requestNotificationEnable(async (name, _body, opts) => { calls.push(name); options.push(opts); return status(name === 'notification.status' ? 'notDetermined' : 'denied'); })).authorization).toBe('denied');
    expect(calls).toEqual(['notification.status', 'notification.request']);
    expect(options).toEqual([undefined, { timeout: 0 }]);
    await expect(requestNotificationEnable(async () => { throw new Error('offline'); })).rejects.toThrow('offline');
  });
  it('requests mobile notification permission at most once per install after connecting, notifies on grant, and retries only after transient failure', async () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: async (key: string) => store.get(key) ?? null,
      setItem: async (key: string, value: string) => { store.set(key, value); },
    };
    const desktopCalls: string[] = [];
    const desktop = createNotificationOnboarding({ os: 'darwin', call: async name => { desktopCalls.push(name); return status('notDetermined'); }, storage, active: () => true });
    expect(await desktop()).toBe(false);
    expect(desktopCalls).toEqual([]);

    let active = false, authorized = 0, failRequest = true;
    const calls: string[] = [];
    const ios = createNotificationOnboarding({
      os: 'ios',
      storage,
      active: () => active,
      onAuthorized: () => { authorized++; },
      call: async name => {
        calls.push(name);
        if (name === 'notification.status') return status('notDetermined');
        if (failRequest) throw new Error('notification_unavailable');
        return status('authorized');
      },
    });
    expect(await ios()).toBe(false);
    expect(calls).toEqual([]);

    active = true;
    expect(await ios()).toBe(false);
    expect(calls).toEqual(['notification.status', 'notification.request']);
    expect(store.has(notificationOnboardingStorageKey('ios'))).toBe(false);
    expect(authorized).toBe(0);

    failRequest = false;
    expect(await ios()).toBe(true);
    expect(store.get(notificationOnboardingStorageKey('ios'))).toBe('1');
    expect(authorized).toBe(1);

    const beforeRepeat = calls.length;
    expect(await ios()).toBe(false);
    expect(calls).toHaveLength(beforeRepeat);

    const freshAttemptCalls: string[] = [];
    const secondLaunch = createNotificationOnboarding({
      os: 'ios',
      storage,
      active: () => true,
      call: async name => { freshAttemptCalls.push(name); return status('notDetermined'); },
    });
    expect(await secondLaunch()).toBe(false);
    expect(freshAttemptCalls).toEqual([]);

    const alreadyDecidedStore = new Map<string, string>();
    const decidedCalls: string[] = [];
    const alreadyDenied = createNotificationOnboarding({
      os: 'ios',
      storage: {
        getItem: async key => alreadyDecidedStore.get(key) ?? null,
        setItem: async (key, value) => { alreadyDecidedStore.set(key, value); },
      },
      active: () => true,
      call: async name => { decidedCalls.push(name); return status('denied'); },
    });
    expect(await alreadyDenied()).toBe(false);
    expect(decidedCalls).toEqual(['notification.status']);
    expect(alreadyDecidedStore.get(notificationOnboardingStorageKey('ios'))).toBe('1');
  });
  it('enables nativeNotificationsEnabled after onboarding grant, survives transient stale scope, and never writes to a different Host', async () => {
    let currentScope: NotificationScope | null = null;
    let active = true;
    let hostEnabled = false;
    let failStale = true;
    const writes: Array<{ nativeNotificationsEnabled: boolean }> = [];
    let refreshes = 0;
    const enabler = createNotificationOnboardingEnable({
      scope: () => currentScope,
      active: () => active,
      read: async () => {
        if (failStale) throw new Error('notification_stale');
        return { nativeNotificationsEnabled: hostEnabled };
      },
      write: async changes => { writes.push(changes); hostEnabled = changes.nativeNotificationsEnabled; },
      refresh: async () => { refreshes++; },
    });

    enabler.arm('host-a');
    expect(await enabler.run()).toBe(false);
    expect(enabler.pending()).toBe('host-a');

    currentScope = { hostID: 'host-a', generation: 1 };
    expect(await enabler.run()).toBe(false);
    expect(enabler.pending()).toBe('host-a');
    expect(writes).toEqual([]);

    failStale = false;
    currentScope = { hostID: 'host-a', generation: 2 };
    expect(await enabler.run()).toBe(true);
    expect(enabler.pending()).toBeNull();
    expect(writes).toEqual([{ nativeNotificationsEnabled: true }]);
    expect(refreshes).toBe(1);

    // Already enabled on Host: refreshes without issuing a redundant PUT.
    enabler.arm('host-a');
    expect(await enabler.run()).toBe(true);
    expect(writes).toHaveLength(1);
    expect(refreshes).toBe(2);

    // Switching to another Host drops the armed enable instead of writing to the wrong Host.
    enabler.arm('host-a');
    currentScope = { hostID: 'host-b', generation: 3 };
    expect(await enabler.run()).toBe(false);
    expect(enabler.pending()).toBeNull();
    expect(writes).toHaveLength(1);
  });
  it('preserves Web defaults and event toggles but never forwards settings text or secrets', () => {
    expect(config).toEqual({ hostID: 'host-a', enabled: true, mode: 'hidden-only', language: 'en', events: ['completion', 'error', 'question', 'permission', 'schedule', 'assistant', 'goal'] });
    const result = notificationConfiguration('host-a', { nativeNotificationsEnabled: false, notificationMode: 'always', notifyOnSubtasks: true, notifyOnError: false, notificationTemplates: { title: 'private' }, token: 'excluded' }, 'ja');
    expect(result.events).toContain('subtask'); expect(result.events).not.toContain('error'); expect(result.enabled).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/private|excluded|token/);
    expect(() => notificationConfiguration('https://host.invalid', {}, 'en')).toThrow();
    expect(() => notificationConfiguration('host-a', null, 'en')).toThrow();
    expect(() => notificationConfiguration('host-a', { notifyOnError: 'false' }, 'en')).toThrow();
    expect(() => notificationConfiguration('host-a', { notificationMode: 'sometimes' }, 'en')).toThrow();
  });
  it('only admits explicitly live, same Host AND generation events using an allowlist', async () => {
    let current: NotificationScope | null = scope;
    const calls: [string, Record<string, unknown> | undefined][] = [];
    const delivery = createNotificationDelivery({ scope: () => current, call: async (name, body) => { calls.push([name, body]); return name === 'notification.configure' ? { lease: 'lease-1' } : { result: 'scheduled' }; } });
    expect(await delivery.acceptLive(event, admission)).toBe('stale');
    await delivery.configure(config);
    expect(await delivery.acceptLive({ ...event, body: 'excluded', token: 'excluded' } as NotificationLiveEvent, admission)).toBe('scheduled');
    expect(calls.at(-1)).toEqual(['notification.live', { lease: 'lease-1', eventID: admission.eventID, kind: 'completion', target: event.target, admission }]);
    await expect(delivery.acceptLive(event)).rejects.toThrow('notification_invalid_admission');
    await expect(delivery.acceptLive(event, { ...admission, token: 'excluded' })).rejects.toThrow('notification_invalid_admission');
    await expect(delivery.acceptLive({ ...event, kind: 'error' }, admission)).rejects.toThrow('notification_invalid_admission');
    await expect(delivery.acceptLive({ ...event, origin: 'history' } as unknown as NotificationLiveEvent, admission)).rejects.toThrow();
    await expect(delivery.acceptLive({ ...event, eventID: 'https://outside.invalid' }, admission)).rejects.toThrow();
    const long = createNotificationAdmission('completion', { kind: 'session', id: 'a'.repeat(128) }, { type: 'session', sessionID: 'a'.repeat(128), directory: '/project', parentID: null, boundaryID: 'b'.repeat(128) })!;
    expect(await delivery.acceptLive({ ...event, eventID: long.eventID, target: long.target }, long)).toBe('scheduled');
    await expect(delivery.acceptLive({ ...event, eventID: 'a'.repeat(385) }, admission)).rejects.toThrow();
    await expect(delivery.acceptLive({ ...event, target: { kind: 'assistant', id: 'a'.repeat(129) } }, admission)).rejects.toThrow();
    expect(await delivery.acceptLive({ ...event, scope: { ...scope, generation: 3 } }, admission)).toBe('stale');
    current = { ...scope, generation: 5 };
    expect(await delivery.acceptLive(event, admission)).toBe('stale');
    current = null; delivery.invalidate(); expect(await delivery.acceptLive(event, admission)).toBe('stale');
  });
  it('drops late configure/live replies and old tap routes after same-Host reconnect or configuration replacement', async () => {
    let finish!: (value: unknown) => void;
    let current = scope;
    const delivery = createNotificationDelivery({ scope: () => current, call: async () => new Promise(resolve => { finish = resolve; }) });
    const pending = delivery.configure(config);
    current = { ...scope, generation: 5 }; finish({ lease: 'old-lease' }); await pending;
    expect(await delivery.acceptLive({ ...event, scope: current }, admission)).toBe('stale');
    const next = delivery.configure(config); finish({ lease: 'new-lease' }); await next;
    const tap = { hostID: scope.hostID, lease: 'new-lease', target: event.target };
    expect(delivery.route(tap)).toEqual(event.target);
    expect(delivery.route({ ...tap, lease: 'old-lease' })).toBeNull();
    expect(delivery.route({ ...tap, hostID: 'host-b' })).toBeNull();
    expect(delivery.route({ ...tap, url: 'https://outside.invalid' })).toBeNull();
    const flight = delivery.acceptLive({ ...event, scope: current }, admission);
    delivery.invalidate(); finish({ result: 'scheduled' });
    expect(await flight).toBe('stale'); expect(delivery.route(tap)).toBeNull();
  });
  it('signals failed configuration/delivery and never turns an unknown result into success', async () => {
    const delivery = createNotificationDelivery({ scope: () => scope, call: async name => name === 'notification.configure' ? { lease: 'valid-lease' } : {} });
    await delivery.configure(config); await expect(delivery.acceptLive(event, admission)).rejects.toThrow('notification_invalid_result');
    const failed = createNotificationDelivery({ scope: () => scope, call: async () => { throw new Error('denied'); } });
    await expect(failed.configure(config)).rejects.toThrow('denied'); expect(await failed.acceptLive(event, admission)).toBe('stale');
  });
  it('preserves a same-scope authoritative lease after a rejected reconfiguration', async () => {
    let fail = false;
    const delivery = createNotificationDelivery({ scope: () => scope, call: async name => {
      if (name === 'notification.configure') { if (fail) throw new Error('native'); return { lease: 'confirmed-lease' }; }
      return { result: 'suppressed' };
    } });
    await delivery.configure(config); fail = true;
    await expect(delivery.configure(config)).rejects.toThrow('native');
    expect(delivery.route({ hostID: scope.hostID, lease: 'confirmed-lease', target: event.target })).toEqual(event.target);
    expect(await delivery.acceptLive(event, admission)).toBe('suppressed');
  });
  it('rejects URLs, path traversal, extra credentials and incomplete route objects', () => {
    for (const invalid of [null, {}, { kind: 'url', id: 'valid' }, { kind: 'session', id: '../../private' }, { kind: 'session', id: 'https://outside.invalid' }, { kind: 'session', id: 'valid', token: 'excluded' }]) expect(notificationTarget(invalid)).toBeNull();
    expect(notificationTarget({ kind: 'assistant', id: 'bot-123' })).toEqual({ kind: 'assistant', id: 'bot-123' });
  });
  it('ships complete real translations in all ten languages and normalizes system locales', () => {
    expect(Object.keys(notificationMessages)).toHaveLength(10);
    const keys = notificationMessageKeys;
    for (const [language, messages] of Object.entries(notificationMessages)) {
      for (const key of keys) { const value = messages[key]; expect(value?.trim().length).toBeGreaterThan(0); if (language !== 'en') expect(value).not.toBe(notificationMessages.en[key]); }
    }
    for (const [input, result] of [['zh-Hant-HK', 'zh-TW'], ['zh-Hans-CN', 'zh-CN'], ['pt-PT', 'pt-BR'], ['uk-UA', 'uk'], ['ko_KR', 'ko'], ['de-DE', 'en']]) expect(notificationLanguage(input)).toBe(result);
  });
});
