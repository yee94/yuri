import { cleanup, effect, host, lifecycle, platform, signal, Text, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { AppSettings } from 'nsh/mobile';
import { NativeToast, type ToastMessage } from './error-notice';
import { t } from './i18n';
import { SettingsGroup, SettingsRow, SettingsToggleRow, SettingsValue, settingsAction } from './settings-controls';
import { notificationAuthorized, notificationStatus, requestNotificationEnable, type NotificationCall, type NotificationStatus } from './notification-core';
import { currentNotificationLanguage, defaultNotificationCall } from './notification-runtime';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';

export { currentNotificationLanguage } from './notification-runtime';

const isDesktop = () => platform?.desktop === true;

/** Replaces Basic's raw enable row. The native parent hides browser-only focused/template controls. */
export function SettingsNativeNotifications(props: {
  hostID: string; enabled: boolean | undefined; active?: boolean; current: () => boolean;
  onEnabledChange: (enabled: boolean) => void | Promise<void>;
  disabled?: boolean; onBusyChange?: (busy: boolean) => void; call?: NotificationCall;
}) {
  const call: NotificationCall = props.call ?? defaultNotificationCall;
  const status = signal<NotificationStatus | null>(null), busy = signal(false), toast = signal<ToastMessage | null>(null);
  let alive = true, refreshRevision = 0, actionTurn = 0;
  const current = () => alive && props.current(), disabled = () => busy() || props.disabled === true || props.active === false;
  cleanup(() => { alive = false; ++refreshRevision; ++actionTurn; });
  async function refresh() {
    const turn = ++refreshRevision;
    try { const next = notificationStatus(await call('notification.status')); if (alive && turn === refreshRevision) status.set(next); }
    catch { /* Keep the last confirmed permission state during a background read failure. */ }
  }
  async function perform(work: () => Promise<void>, failureKey: I18nKey = 'settings.notifications.page.toast.testNotificationFailed') {
    if (!current() || disabled()) return;
    const turn = ++actionTurn; busy.set(true); props.onBusyChange?.(true); toast.set(null);
    try { await work(); }
    catch { if (current() && turn === actionTurn) toast.set({ kind: 'error', title: t(failureKey) }); }
    finally { if (alive && turn === actionTurn) { busy.set(false); props.onBusyChange?.(false); } }
  }
  const enable = (next: boolean) => perform(async () => {
    if (!next || isDesktop()) { await props.onEnabledChange(next); return; }
    const nextStatus = await requestNotificationEnable(call); if (!alive) return;
    ++refreshRevision; status.set(nextStatus); if (!current()) return;
    if (notificationAuthorized(nextStatus)) await props.onEnabledChange(true);
    else toast.set({ kind: 'error', title: t(nextStatus.authorization === 'denied' ? 'settings.notifications.page.toast.permissionDenied.title' : 'settings.notifications.page.toast.requestPermissionFailed') });
  }, 'settings.notifications.page.toast.requestPermissionFailed');
  const test = () => perform(async () => {
    const result = await call('notification.test', { hostID: props.hostID, language: currentNotificationLanguage() });
    if (!result || typeof result !== 'object' || (result as Record<string, unknown>).result !== 'scheduled') throw new Error('notification_not_scheduled');
    if (current()) toast.set({ kind: 'success', title: t('settings.notifications.page.toast.testNotificationSent') });
  });
  const openSettings = () => perform(async () => {
    try { await call('notification.openSettings'); } catch (failure) { if (await AppSettings.available()) { await AppSettings.open(); return; } throw failure; }
  }, 'settings.notifications.page.toast.notificationsApiUnavailable');
  effect(() => { if (!isDesktop() && props.active !== false && lifecycle() === 'active') untracked(() => { void refresh(); }); });
  cleanup(host.on('notification.status', () => { if (!isDesktop() && alive && props.active !== false && lifecycle() === 'active') void refresh(); }));
  const enableLabel = () => t('settings.notifications.page.delivery.enableLabel');
  const actionBtn = (testID: string, label: I18nKey, onPress: () => void, isDisabled = disabled()) =>
    <Button testID={testID} class={settingsAction} disabled={isDisabled} onPress={onPress}><Text class="text-sm font-medium text-foreground">{t(label)}</Text></Button>;
  return <>
    <SettingsGroup label={t('settings.notifications.page.delivery.title')}>
      <If when={props.enabled !== undefined} else={() => <SettingsRow label={enableLabel()} />}>
        <SettingsToggleRow testID="notification-enable" label={enableLabel()} accessibilityLabel={t('settings.notifications.page.delivery.enableAria')}
          checked={props.enabled === true} disabled={disabled() || (!isDesktop() && !status() && !props.enabled)} onChange={next => { void enable(next); }} />
      </If>
      <If when={platform.os === 'ios'}>
        <SettingsRow separated testID="notification-status" label={t('settings.notifications.native.status')}>
          <SettingsValue>{t(`settings.notifications.native.${status()?.authorization ?? 'unknown'}`)}</SettingsValue>
        </SettingsRow>
        <If when={status()?.authorization === 'notDetermined'}>
          <SettingsRow separated layout="stacked"><View class="flex-row flex-wrap justify-end gap-2">{actionBtn('notification-request', 'settings.notifications.native.request', () => { void enable(true); })}</View></SettingsRow>
        </If>
        <SettingsRow separated layout="stacked"><View class="flex-row flex-wrap justify-end gap-2">
          {actionBtn('notification-settings', 'settings.notifications.native.openSettings', () => { void openSettings(); })}
          {actionBtn('notification-test', 'settings.notifications.page.delivery.testAction', () => { void test(); }, disabled() || !status() || !notificationAuthorized(status()!))}
        </View></SettingsRow>
      </If>
    </SettingsGroup>
    <NativeToast testID={toast()?.kind === 'error' ? 'notification-error' : 'notification-notice'} active={props.active !== false && current()} message={toast()} />
  </>;
}
