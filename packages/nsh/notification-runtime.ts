import { host, locale, platform } from 'nsh';
import { language } from './i18n';
import { native } from './runtime';
import { app, captureHostRequest, epoch, isCurrentHostScope } from './state';
import { record } from './model';
import { isNotificationAuthID, notificationLanguage, sameNotificationScope, type NotificationCall, type NotificationScope } from './notification-core';
import { createNotificationSettingsTransport } from './notification-preferences-core';

export const currentNotificationLanguage = () => notificationLanguage(language() === 'system' ? locale() : language());
export function nativeNotificationScope(): NotificationScope | null {
  const hostID = app.connection()?.id, generation = epoch();
  return hostID && app.runtimeScope()?.hostID === hostID && isCurrentHostScope(generation, hostID) ? { hostID, generation } : null;
}
export const nativeNotificationAuthorization = (): string | null => {
  const v = record(app.connection()).authorizationID;
  return isNotificationAuthID(v) ? v : null;
};
export type NotificationRequest = (path: string, method?: string, body?: unknown) => Promise<unknown>;
// Root live/tap delivery and Basic read-back share this lease. Importing does not fetch or request permission.
type RootBinding = { scope: () => NotificationScope | null; captureRequest?: () => NotificationRequest; call?: NotificationCall };
let root: RootBinding | null = null, sender: { scope: NotificationScope; root: RootBinding | null; send: NotificationRequest } | null = null;
let callOverride: NotificationCall | null = null;
const currentScope = () => root ? root.scope() : nativeNotificationScope();

export function registerNotificationCallOverride(call: NotificationCall | null) {
  callOverride = call;
}

export const defaultNotificationCall: NotificationCall = (name, body, options) =>
  callOverride ? callOverride(name, body, options) : native(name, body, options);

export function notificationScopedRequest(): NotificationRequest {
  const selected = currentScope();
  if (!selected) throw new Error('notification_stale');
  const captured = { ...selected }, owner = root;
  if (!sender || !sameNotificationScope(sender.scope, captured) || sender.root !== owner) {
    // Capture once per Host/generation. Never resolve a newer native request lease on an old sender.
    if (!owner?.captureRequest && app.runtimeScope()?.hostID !== captured.hostID) throw new Error('notification_unsupported');
    sender = { scope: captured, root: owner, send: owner?.captureRequest ? owner.captureRequest() : captureHostRequest() };
  }
  const send = sender.send, valid = () => root === owner && sameNotificationScope(captured, currentScope());
  return async (path, method, body) => {
    if (!valid()) throw new Error('notification_stale');
    const value = await send(path, method, body);
    if (!valid()) throw new Error('notification_stale');
    return value;
  };
}
export function bindNativeNotificationRoot(input: NonNullable<typeof root>) {
  if (root) throw new Error('Native notification root already mounted');
  root = input; sender = null;
  return () => { if (root === input) { nativeNotificationSettings.invalidate(); root = null; sender = null; } };
}
const isDesktopRuntime = () => {
  try { if (platform?.desktop === true) return true; } catch { /* partial mock */ }
  try { return (host as { params?: { desktop?: boolean } })?.params?.desktop === true; } catch { return false; }
};
export const nativeNotificationSettings = createNotificationSettingsTransport({
  scope: currentScope, language: currentNotificationLanguage,
  call: (name, body, options) => {
    if (root?.call) return root.call(name, body, options);
    if (isDesktopRuntime() && !callOverride && name === 'notification.configure') return Promise.resolve({ lease: 'desktop-host' });
    return defaultNotificationCall(name, body, options);
  },
  read: () => notificationScopedRequest()('/api/config/settings'),
  write: changes => notificationScopedRequest()('/api/config/settings', 'PUT', changes),
});
