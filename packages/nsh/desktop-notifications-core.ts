import { shake } from 'radashi';
import type { NotificationLanguage, NotificationStatus } from './notification-core';

export type DesktopNotificationPermission = 'default' | 'granted' | 'denied' | 'unavailable';

export interface DesktopNotificationPayload {
  title: string;
  body: string;
  tag?: string;
  kind?: string;
  sessionId?: string;
  assistantID?: string;
  directory?: string;
  requireHidden?: boolean;
  desktopNotificationDelivered?: boolean;
}

export interface DesktopNotificationRoute {
  connectionId: string;
  windowId: string | null;
  sessionId?: string;
  assistantID?: string;
  directory?: string;
}

export interface DesktopHostNotificationSettings {
  enabled: boolean;
  mode: 'always' | 'hidden-only';
}

export interface DesktopNotificationShowOptions {
  id: string;
  title: string;
  body?: string;
  silent?: boolean;
}

export interface DesktopNotificationControllerDeps {
  isAnyWindowFocused: () => boolean;
  findOwnerWindow: (connectionId: string, options: { localOnly: boolean }) => string | null;
  show: (options: DesktopNotificationShowOptions) => Promise<boolean>;
  openTarget: (route: DesktopNotificationRoute) => void;
  onEnabled?: () => void;
  setBadge?: (count: number) => Promise<void> | void;
  now?: () => number;
}

const NATIVE_NOTIFICATION_DEDUPE_TTL_MS = 5_000;
const MAX_STORED_ROUTES = 256;

const TEST_NOTIFICATION_COPY: Record<NotificationLanguage, readonly [string, string]> = {
  en: ['Test Notification', 'This is a test notification from Yuri.'],
  'zh-CN': ['测试通知', '这是一条来自 Yuri 的测试通知。'],
  'zh-TW': ['測試通知', '這是一則來自 Yuri 的測試通知。'],
  ja: ['テスト通知', 'これは Yuri からのテスト通知です。'],
  ko: ['테스트 알림', 'Yuri에서 보낸 테스트 알림입니다.'],
  fr: ['Notification de test', 'Ceci est une notification de test de Yuri.'],
  es: ['Notificación de prueba', 'Esta es una notificación de prueba de Yuri.'],
  pl: ['Powiadomienie testowe', 'To jest powiadomienie testowe z Yuri.'],
  'pt-BR': ['Notificação de teste', 'Esta é uma notificação de teste do Yuri.'],
  uk: ['Тестове сповіщення', 'Це тестове сповіщення від Yuri.'],
};

export function desktopTestNotificationCopy(language: NotificationLanguage): readonly [string, string] {
  return TEST_NOTIFICATION_COPY[language] ?? TEST_NOTIFICATION_COPY.en;
}

export function mapDesktopPermissionStatus(permission: DesktopNotificationPermission): NotificationStatus {
  if (permission === 'granted') {
    return { authorization: 'authorized', alert: 'enabled', sound: 'enabled', badge: 'enabled', backgroundPush: false };
  }
  if (permission === 'denied') {
    return { authorization: 'denied', alert: 'disabled', sound: 'disabled', badge: 'disabled', backgroundPush: false };
  }
  if (permission === 'default') {
    return { authorization: 'notDetermined', alert: 'disabled', sound: 'disabled', badge: 'disabled', backgroundPush: false };
  }
  return { authorization: 'unknown', alert: 'unsupported', sound: 'unsupported', badge: 'unsupported', backgroundPush: false };
}

const trimString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

export function normalizeDesktopNotificationPayload(raw: unknown): DesktopNotificationPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  const nested =
    source.payload && typeof source.payload === 'object' && !Array.isArray(source.payload)
      ? { ...source, ...(source.payload as Record<string, unknown>) }
      : source;

  const title = trimString(nested.title) ?? 'Yuri';
  const body = typeof nested.body === 'string' ? nested.body : '';
  const tag = trimString(nested.tag);
  const kind = trimString(nested.kind);
  const sessionId = trimString(nested.sessionId) ?? trimString(nested.sessionID);
  const assistantID = trimString(nested.assistantID) ?? trimString(nested.assistantId);
  const directory = trimString(nested.directory);
  const requireHiddenRaw = nested.requireHidden ?? nested.require_hidden;
  const requireHidden = typeof requireHiddenRaw === 'boolean' ? requireHiddenRaw : undefined;
  const desktopNotificationDelivered = nested.desktopNotificationDelivered === true;

  return shake({
    title,
    body,
    tag: tag || undefined,
    kind: kind || undefined,
    sessionId: sessionId || undefined,
    assistantID: assistantID || undefined,
    directory: directory || undefined,
    requireHidden,
    desktopNotificationDelivered: desktopNotificationDelivered || undefined,
  });
}

/** Matches Electron's `nativeNotificationIdentity` for cross-window & dual-channel dedupe. */
export function desktopNotificationIdentity(payload: DesktopNotificationPayload, ownerId = 'local'): string {
  const tag = payload.tag ?? '';
  const fallback = [payload.title, payload.body].filter(Boolean).join(':');
  const eventKey = payload.sessionId
    ? [payload.sessionId, payload.kind || tag || payload.title || 'notification'].join(':')
    : payload.assistantID
      ? ['assistant', payload.assistantID, payload.kind || tag || payload.title || 'notification'].join(':')
      : tag || fallback;
  return eventKey ? `${ownerId}:${eventKey}` : '';
}

export function createDesktopNotificationController(deps: DesktopNotificationControllerDeps) {
  const now = deps.now ?? Date.now;
  const claims = new Map<string, number>();
  const routes = new Map<string, DesktopNotificationRoute>();
  const hostSettings = new Map<string, DesktopHostNotificationSettings>();
  let sequence = 0;
  let lastBadgeCount: number | null = null;

  const claim = (payload: DesktopNotificationPayload, ownerId: string): boolean => {
    const key = desktopNotificationIdentity(payload, ownerId);
    if (!key) return true;
    const current = now();
    for (const [claimKey, claimedAt] of claims) {
      if (current - claimedAt > NATIVE_NOTIFICATION_DEDUPE_TTL_MS) {
        claims.delete(claimKey);
      }
    }
    const previous = claims.get(key);
    if (previous !== undefined && current - previous < NATIVE_NOTIFICATION_DEDUPE_TTL_MS) {
      return false;
    }
    claims.set(key, current);
    return true;
  };

  const rememberRoute = (id: string, route: DesktopNotificationRoute) => {
    routes.set(id, route);
    if (routes.size > MAX_STORED_ROUTES) {
      const oldest = routes.keys().next().value;
      if (oldest !== undefined) routes.delete(oldest);
    }
  };

  const deliver = async (
    connectionId: string,
    rawPayload: unknown,
    options: { fromLocalServer: boolean },
  ): Promise<boolean> => {
    const payload = normalizeDesktopNotificationPayload(rawPayload);
    if (!payload) return false;

    const settings = hostSettings.get(connectionId);
    if (!options.fromLocalServer) {
      // Gateway's `onDesktopNotification` already checked `nativeNotificationsEnabled` for local server.
      // For SSE `yuri:notification`, require confirmed host setting unless local server already admitted it.
      if (!payload.desktopNotificationDelivered && settings?.enabled !== true) {
        return false;
      }
    }

    const requireHidden = payload.requireHidden ?? (settings ? settings.mode !== 'always' : true);
    if (requireHidden && deps.isAnyWindowFocused()) {
      return false;
    }

    const ownerWindowId = deps.findOwnerWindow(connectionId, { localOnly: options.fromLocalServer });
    const dedupeOwner = ownerWindowId ? `${connectionId}:${ownerWindowId}` : connectionId;
    if (!claim(payload, dedupeOwner)) {
      return false;
    }

    sequence += 1;
    const id = `yuri-desktop:${connectionId}:${sequence}`;
    if (payload.sessionId || payload.assistantID) {
      rememberRoute(id, {
        connectionId,
        windowId: ownerWindowId,
        ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
        ...(payload.assistantID ? { assistantID: payload.assistantID } : {}),
        ...(payload.directory ? { directory: payload.directory } : {}),
      });
    }

    try {
      const accepted = await deps.show({
        id,
        title: payload.title,
        body: payload.body,
        silent: false,
      });
      if (!accepted) {
        routes.delete(id);
      }
      return accepted;
    } catch {
      routes.delete(id);
      return false;
    }
  };

  return {
    setHostSettings(connectionId: string, next: DesktopHostNotificationSettings) {
      hostSettings.set(connectionId, { enabled: next.enabled, mode: next.mode });
      if (next.enabled) deps.onEnabled?.();
    },
    getHostSettings(connectionId: string): DesktopHostNotificationSettings | undefined {
      return hostSettings.get(connectionId);
    },
    clearHostSettings(connectionId: string) {
      hostSettings.delete(connectionId);
    },
    handleLocalServerNotification(rawPayload: unknown): Promise<boolean> {
      return deliver('local', rawPayload, { fromLocalServer: true });
    },
    handleHostNotification(connectionId: string, rawPayload: unknown): Promise<boolean> {
      return deliver(connectionId, rawPayload, { fromLocalServer: false });
    },
    handlePress(id: string): boolean {
      const route = routes.get(id);
      if (!route) return false;
      routes.delete(id);
      deps.openTarget(route);
      return true;
    },
    syncBadge(rawCount: number): void {
      if (!deps.setBadge) return;
      const next = Number.isFinite(rawCount) ? Math.max(0, Math.floor(rawCount)) : 0;
      if (next === lastBadgeCount) return;
      lastBadgeCount = next;
      try {
        void Promise.resolve(deps.setBadge(next)).catch(() => {});
      } catch {
        // Best-effort badge update; never disrupt desktop UI.
      }
    },
    dispose() {
      claims.clear();
      routes.clear();
      hostSettings.clear();
      lastBadgeCount = null;
    },
  };
}
