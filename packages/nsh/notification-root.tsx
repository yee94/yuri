import { cleanup, effect, host, lifecycle, signal, untracked } from 'nsh';
import { bindNativeNotificationRoot, currentNotificationLanguage, nativeNotificationAuthorization, nativeNotificationSettings, notificationScopedRequest, type NotificationRequest } from './notification-runtime';
import { createNotificationRootController, type NotificationRootInput, type NotificationRootState } from './notification-root-core';
import { notificationSessionLookup } from './notification-session-live';
import { native } from './runtime';
export { nativeNotificationScope } from './notification-runtime';

/** One root. Runtime events come only from observeRuntime's existing parsed-global callback. */
export function createNativeNotificationRoot<Destination>(input: Omit<NotificationRootInput<Destination>, 'transport' | 'changed'> & {
  captureRequest?: () => NotificationRequest;
  /** Legacy application prop, not a safe sender. Remove it when supplying captureRequest. */
  settingsRead?: () => Promise<unknown>;
}) {
  const unbind = bindNativeNotificationRoot(input);
  const state = signal<NotificationRootState>({ ready: false, refreshing: false, error: null, recovery: 'waitingReady' });
  const controller = createNotificationRootController({ ...input, transport: nativeNotificationSettings,
    authorizationID: input.authorizationID ?? nativeNotificationAuthorization,
    lookup: input.lookup ?? ((id, directory, current) => notificationSessionLookup(notificationScopedRequest())(id, directory, current)),
    call: input.call ?? native, changed: next => state.set(next),
  });
  effect(() => {
    const scope = input.scope(), language = currentNotificationLanguage(), active = lifecycle() === 'active';
    (input.authorizationID ?? nativeNotificationAuthorization)();
    untracked(() => controller.bind(scope, language, active));
  });
  const stopRoutes = host.on('notification.route', value => { void controller.route(value); });
  const stopLaunchHints = host.on('notification.launch.available', () => { void controller.recover(); });
  cleanup(() => { stopRoutes(); stopLaunchHints(); controller.dispose(); unbind(); });
  return { onEvent: controller.onEvent, refresh: controller.refresh, recover: controller.recover, state };
}
