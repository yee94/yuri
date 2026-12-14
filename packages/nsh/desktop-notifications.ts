import { cleanup, effect, host, lifecycle, Notifications, platform, signal, Storage, untracked } from 'nsh';
import { focusedWindow, isAvailable as isDesktopAvailable } from 'nsh/desktop';
import {
  createDesktopNotificationController,
  desktopTestNotificationCopy,
  mapDesktopPermissionStatus,
  type DesktopHostNotificationSettings,
  type DesktopNotificationRoute,
} from './desktop-notifications-core';
import { desktopHostPool, runWithHostRuntime, type HostRuntimeInstance } from './desktop-host-pool';
import {
  desktopOpenMainTab,
  desktopOpenSession,
  desktopRequestComposerFocus,
  getDesktopWindowState,
  listDesktopWindowIds,
  runWithDesktopWindowState,
} from './desktop-state';
import { getDesktopWindowRef } from './desktop-window-manager';
import { record, text, type RuntimeEvent } from './model';
import { createNotificationOnboarding, notificationLanguage, notificationObject, type NotificationCall } from './notification-core';
import { registerNotificationCallOverride } from './notification-runtime';
import { native } from './runtime';

type DesktopController = ReturnType<typeof createDesktopNotificationController>;

interface ObservedHostEntry {
  runtime: HostRuntimeInstance;
  refCount: number;
  stopEvents: () => void;
  stopAttention: (() => void) | null;
  attentionScopeKey: string;
  badgeSessions?: ReturnType<HostRuntimeInstance['sessions']>;
  badgeSessionIds?: ReadonlySet<string>;
}

let activeDesktopController: DesktopController | null = null;
const observedHosts = new Map<string, ObservedHostEntry>();
const observedHostsVersion = signal(0);
let testSequence = 0;

function isAnyDesktopWindowFocused(): boolean {
  if (!isDesktopAvailable) return false;
  if (focusedWindow()) return true;
  for (const windowId of listDesktopWindowIds()) {
    const winState = getDesktopWindowState(windowId);
    if (winState && untracked(winState.windowFocused)) return true;
  }
  return false;
}

function findDesktopOwnerWindow(connectionId: string, options: { localOnly: boolean }): string | null {
  for (const windowId of listDesktopWindowIds()) {
    const winState = getDesktopWindowState(windowId);
    if (!winState) continue;
    const bound = untracked(winState.boundConnectionId) ?? desktopHostPool.selectedConnectionId();
    if (options.localOnly && bound !== 'local') continue;
    if (bound === connectionId) return windowId;
  }
  return null;
}

function openDesktopNotificationRoute(route: DesktopNotificationRoute): void {
  const targetWindowId = route.windowId;
  if (!targetWindowId) return;
  const winState = getDesktopWindowState(targetWindowId);
  if (!winState) return;
  // Never redirect a notification to another host instance if the window was rebound.
  const bound = untracked(winState.boundConnectionId) ?? desktopHostPool.selectedConnectionId();
  if (bound !== route.connectionId) return;

  const ref = getDesktopWindowRef(targetWindowId);
  if (ref) {
    try {
      ref.focus();
    } catch {
      // Window may be transitioning or unavailable in headless tests.
    }
  }

  const runtime = desktopHostPool.get(route.connectionId) ?? null;
  runWithDesktopWindowState(winState, () => {
    runWithHostRuntime(runtime, () => {
      if (route.assistantID) {
        winState.setState('selectedAssistantId', route.assistantID);
        desktopOpenMainTab('assistant');
        desktopRequestComposerFocus(`assistant:${route.assistantID}`);
        return;
      }
      if (route.sessionId) {
        const sessions = runtime ? untracked(runtime.sessions) : [];
        const matched = sessions.find(item => item.id === route.sessionId);
        if (matched) {
          desktopOpenSession(matched);
          return;
        }
        if (route.directory) {
          desktopOpenSession({
            id: route.sessionId,
            directory: route.directory,
            title: '',
            updated: 0,
          });
        }
      }
    });
  });
}

function attentionScopeKeyFor(runtime: HostRuntimeInstance): string {
  return JSON.stringify([untracked(runtime.epoch), untracked(runtime.connection)?.id ?? runtime.connectionId]);
}

function recomputeDesktopBadge(): void {
  const controller = activeDesktopController;
  if (!controller) return;
  let totalUnread = 0;
  for (const entry of observedHosts.values()) {
    const settings = controller.getHostSettings(entry.runtime.connectionId);
    if (settings?.enabled === false) continue;
    const scopeKey = attentionScopeKeyFor(entry.runtime);
    const snapshot = entry.runtime.attention.snapshot(scopeKey);
    const sessions = untracked(entry.runtime.sessions);
    if (entry.badgeSessions !== sessions) {
      entry.badgeSessions = sessions;
      const ids = new Set<string>();
      for (const session of sessions) {
        if (!session.parentID && !(session.archivedAt && session.archivedAt > 0)) ids.add(session.id);
      }
      entry.badgeSessionIds = ids;
    }
    for (const id of Object.keys(snapshot.unseenBySession)) {
      if (!entry.badgeSessionIds?.has(id) || snapshot.scheduledBySession?.[id]) continue;
      if (snapshot.unseenBySession[id] > 0) totalUnread += 1;
    }
  }
  controller.syncBadge(totalUnread);
}

function ensureAttentionSubscription(entry: ObservedHostEntry): void {
  const nextScopeKey = attentionScopeKeyFor(entry.runtime);
  if (entry.attentionScopeKey === nextScopeKey && entry.stopAttention) return;
  entry.stopAttention?.();
  entry.attentionScopeKey = nextScopeKey;
  entry.stopAttention = entry.runtime.attention.observe(nextScopeKey, recomputeDesktopBadge);
}

function applyDesktopSettings(connectionId: string, settings: DesktopHostNotificationSettings): void {
  activeDesktopController?.setHostSettings(connectionId, settings);
  observedHosts.get(connectionId)?.runtime.attention.setScheduledVisible(settings.enabled && settings.schedule === true);
  recomputeDesktopBadge();
}

function notifyDesktopHostSettingsLoaded(connectionId: string, rawSettings: unknown): void {
  if (!activeDesktopController) return;
  const data = notificationObject(rawSettings);
  if (!data || data.ok === false || data.success === false) return;
  applyDesktopSettings(connectionId, {
    enabled: data.nativeNotificationsEnabled === undefined || data.nativeNotificationsEnabled === true,
    schedule: data.notifyOnScheduledTasks !== false,
    mode: data.notificationMode === 'always' ? 'always' : 'hidden-only',
  });
}

async function syncDesktopHostNotificationSettings(runtime: HostRuntimeInstance): Promise<void> {
  const controller = activeDesktopController;
  if (!controller) return;
  const epoch = untracked(runtime.epoch);
  const previous = controller.getHostSettings(runtime.connectionId);
  try {
    const req = runtime.captureHostRequest();
    const res = await req('/api/config/settings');
    if (activeDesktopController !== controller || observedHosts.get(runtime.connectionId)?.runtime !== runtime || untracked(runtime.epoch) !== epoch) return;
    if (controller.getHostSettings(runtime.connectionId) !== previous) return;
    notifyDesktopHostSettingsLoaded(runtime.connectionId, res);
  } catch {
    // Keep prior confirmed settings on transient failure.
  }
}

function createDesktopNotificationAdapter(): NotificationCall {
  return async (name, body, options) => {
    if (name === 'notification.status') {
      const permission = await Notifications.permission().catch(() => 'unavailable' as const);
      return mapDesktopPermissionStatus(permission);
    }
    if (name === 'notification.request') {
      const permission = await Notifications.requestPermission().catch(() => 'unavailable' as const);
      return mapDesktopPermissionStatus(permission);
    }
    if (name === 'notification.openSettings') {
      return native('notification.openSettings', body, options);
    }
    if (name === 'notification.configure') {
      const payload = record(body);
      const hostID = text(payload.hostID);
      if (hostID && activeDesktopController) {
        const existing = activeDesktopController.getHostSettings(hostID);
        applyDesktopSettings(hostID, {
          enabled: payload.enabled === true,
          schedule: Array.isArray(payload.events) ? payload.events.includes('schedule') : existing?.schedule,
          mode: payload.mode === 'always' ? 'always' : (existing?.mode ?? 'hidden-only'),
        });
      }
      return native('notification.configure', body, options);
    }
    if (name === 'notification.test') {
      const payload = record(body);
      const permission = await Notifications.permission().catch(() => 'unavailable' as const);
      if (permission !== 'granted') throw new Error('notification_denied');
      const lang = notificationLanguage(text(payload.language) || 'en');
      const [title, textBody] = desktopTestNotificationCopy(lang);
      const id = `yuri-desktop-test:${++testSequence}`;
      const accepted = await Notifications.show({ id, title, body: textBody, silent: false });
      if (!accepted) throw new Error('notification_unavailable');
      return { result: 'scheduled' };
    }
    return native(name, body, options);
  };
}

/**
 * Registers one active `HostRuntimeInstance` with the process-wide Desktop notification controller.
 * Reference-counted per host so multiple windows sharing a host register a single event/badge observer.
 */
export function observeDesktopNotificationHost(runtime: HostRuntimeInstance): () => void {
  const connectionId = runtime.connectionId;
  let entry = observedHosts.get(connectionId);
  if (!entry || entry.runtime !== runtime) {
    if (entry) {
      entry.stopEvents();
      entry.stopAttention?.();
      observedHosts.delete(connectionId);
    }
    const stopEvents = runtime.subscribeEvents((event: RuntimeEvent) => {
      if (event.key !== 'global') return;
      if (event.type === 'reconnected' || event.type === 'server.connected') {
        const current = observedHosts.get(connectionId);
        if (current) ensureAttentionSubscription(current);
        void syncDesktopHostNotificationSettings(runtime);
        return;
      }
      if (event.type === 'yuri:notification' && activeDesktopController) {
        void activeDesktopController.handleHostNotification(connectionId, event.body);
      }
    });
    entry = {
      runtime,
      refCount: 0,
      stopEvents,
      stopAttention: null,
      attentionScopeKey: '',
    };
    observedHosts.set(connectionId, entry);
    observedHostsVersion.set(untracked(observedHostsVersion) + 1);
  }
  entry.refCount += 1;
  ensureAttentionSubscription(entry);
  if (untracked(runtime.online)) {
    void syncDesktopHostNotificationSettings(runtime);
  }
  recomputeDesktopBadge();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = observedHosts.get(connectionId);
    if (!current || current.runtime !== runtime) return;
    current.refCount -= 1;
    if (current.refCount <= 0) {
      current.stopEvents();
      current.stopAttention?.();
      observedHosts.delete(connectionId);
      observedHostsVersion.set(untracked(observedHostsVersion) + 1);
      activeDesktopController?.clearHostSettings(connectionId);
      recomputeDesktopBadge();
    }
  };
}

/**
 * Mounts the single process-wide Desktop OS notification owner inside `YuriDesktopApp`.
 * Uses NSH's native `Notifications` module (macOS UserNotifications / Windows WinRT Toast)
 * and aligns deduplication, focus suppression, window-scoped click routing, and badge sync with Electron.
 */
export function installDesktopNotifications(): () => void {
  const call = createDesktopNotificationAdapter();
  const requestPermission = createNotificationOnboarding({
    os: platform.os, call, storage: Storage,
    active: (): boolean => activeDesktopController === controller && lifecycle() === 'active' &&
      [...observedHosts.values()].some(({ runtime }) => untracked(runtime.online) && controller.getHostSettings(runtime.connectionId)?.enabled),
  });
  const controller = createDesktopNotificationController({
    isAnyWindowFocused: isAnyDesktopWindowFocused,
    findOwnerWindow: findDesktopOwnerWindow,
    show: options => Notifications.show(options),
    openTarget: openDesktopNotificationRoute,
    onEnabled: () => { void requestPermission(); },
    setBadge: count => Notifications.setBadge(count),
  });

  activeDesktopController = controller;
  registerNotificationCallOverride(call);
  effect(() => { if (lifecycle() === 'active') untracked(() => { void requestPermission(); }); });

  let offPress: (() => void) | null = null;
  try {
    offPress = Notifications.on('press', press => {
      controller.handlePress(press.id);
    });
  } catch {
    // Headless or capability-restricted environment without native notification events.
  }

  const offLocal = host.on('desktop.localServer.notification', payload => {
    void controller.handleLocalServerNotification(payload);
  });

  // Re-sync host settings whenever an observed host finishes connecting or rotates epoch.
  effect(() => {
    observedHostsVersion();
    for (const entry of observedHosts.values()) {
      entry.runtime.epoch();
      entry.runtime.connection();
      const online = entry.runtime.online();
      untracked(() => {
        ensureAttentionSubscription(entry);
        if (online) void syncDesktopHostNotificationSettings(entry.runtime);
      });
    }
    untracked(recomputeDesktopBadge);
  });

  effect(() => {
    observedHostsVersion();
    for (const { runtime } of observedHosts.values()) runtime.sessions();
    untracked(recomputeDesktopBadge);
  });

  const dispose = () => {
    offPress?.();
    offLocal();
    for (const entry of observedHosts.values()) {
      entry.stopEvents();
      entry.stopAttention?.();
    }
    observedHosts.clear();
    controller.syncBadge(0);
    controller.dispose();
    if (activeDesktopController === controller) {
      activeDesktopController = null;
      registerNotificationCallOverride(null);
    }
  };
  cleanup(dispose);
  return dispose;
}
