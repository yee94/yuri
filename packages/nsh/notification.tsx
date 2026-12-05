import { cleanup, effect, host, lifecycle, signal, Text, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { AppSettings } from 'nsh/mobile';
import { NativeToast, type ToastMessage } from './error-notice';
import { t } from './i18n';
import { native } from './runtime';
import { SettingsGroup, SettingsRow, SettingsToggleRow, SettingsValue, settingsAction } from './settings-controls';
import { notificationAuthorized, notificationStatus, requestNotificationEnable, type NotificationCall, type NotificationStatus } from './notification-core';
import { currentNotificationLanguage } from './notification-runtime';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';

export { currentNotificationLanguage } from './notification-runtime';

/** Replaces Basic's raw enable row. The native parent hides browser-only focused/template controls. */
export function SettingsNativeNotifications(props: {
  hostID: string; enabled: boolean | undefined; active?: boolean; current: () => boolean;
  onEnabledChange: (enabled: boolean) => void | Promise<void>;
  disabled?: boolean; onBusyChange?: (busy: boolean) => void;
  call?: NotificationCall;
}) {
  const call: NotificationCall = props.call ?? native;
  const status = signal<NotificationStatus | null>(null), busy = signal(false), toast = signal<ToastMessage | null>(null);
  let alive = true, refreshRevision = 0, actionTurn = 0;
  const current = () => alive && props.current();
  const disabled = () => busy() || props.disabled === true || props.active === false;
  cleanup(() => { alive = false; ++refreshRevision; ++actionTurn; });
  async function refresh() {
    const turn = ++refreshRevision;
    try { const next = notificationStatus(await call('notification.status')); if (alive && turn === refreshRevision) status.set(next); }
    catch { /* Keep the last confirmed permission state during a background read failure. */ }
  }
  async function perform(work: () => Promise<void>, failureKey: I18nKey = 'settings.notifications.page.toast.testNotificationFailed') {
    if (!current() || disabled()) return;
    const turn = ++actionTurn;
    busy.set(true); props.onBusyChange?.(true); toast.set(null);
    try { await work(); }
    catch { if (current() && turn === actionTurn) toast.set({ kind: 'error', title: t(failureKey) }); }
    finally { if (alive && turn === actionTurn) { busy.set(false); props.onBusyChange?.(false); } }
  }
  async function enable(next: boolean) {
    await perform(async () => {
      if (!next) { await props.onEnabledChange(false); return; }
      const nextStatus = await requestNotificationEnable(call);
      if (!alive) return;
      ++refreshRevision;
      status.set(nextStatus);
      if (!current()) return;
      if (notificationAuthorized(nextStatus)) await props.onEnabledChange(true);
      else toast.set({ kind: 'error', title: t(nextStatus.authorization === 'denied'
        ? 'settings.notifications.page.toast.permissionDenied.title' : 'settings.notifications.page.toast.requestPermissionFailed') });
    }, 'settings.notifications.page.toast.requestPermissionFailed');
  }
  async function test() {
    await perform(async () => {
      const result = await call('notification.test', { hostID: props.hostID, language: currentNotificationLanguage() });
      if (!result || typeof result !== 'object' || (result as Record<string, unknown>).result !== 'scheduled') throw new Error('notification_not_scheduled');
      if (current()) toast.set({ kind: 'success', title: t('settings.notifications.page.toast.testNotificationSent') });
    });
  }
  effect(() => {
    if (props.active === false || lifecycle() !== 'active') return;
    untracked(() => { void refresh(); });
  });
  const off = host.on('notification.status', () => { if (alive && props.active !== false && lifecycle() === 'active') void refresh(); });
  cleanup(off);
  const enableLabel = () => t('settings.notifications.page.delivery.enableLabel');
  return <>
    <SettingsGroup label={t('settings.notifications.page.delivery.title')}>
      <If when={props.enabled !== undefined} else={() => <SettingsRow label={enableLabel()} />}>
        <SettingsToggleRow testID="notification-enable" label={enableLabel()} accessibilityLabel={t('settings.notifications.page.delivery.enableAria')}
          checked={props.enabled === true} disabled={disabled() || (!status() && !props.enabled)} onChange={next => { void enable(next); }} />
      </If>
      <SettingsRow separated testID="notification-status" label={t('settings.notifications.native.status')}>
        <SettingsValue>{t(`settings.notifications.native.${status()?.authorization ?? 'unknown'}`)}</SettingsValue>
      </SettingsRow>
      <If when={status()?.authorization === 'notDetermined'}>
        <SettingsRow separated layout="stacked">
          <View class="flex-row flex-wrap justify-end gap-2">
            <Button testID="notification-request" class={settingsAction} disabled={disabled()} onPress={() => { void enable(true); }}><Text class="text-sm font-medium text-foreground">{t('settings.notifications.native.request')}</Text></Button>
          </View>
        </SettingsRow>
      </If>
      <SettingsRow separated layout="stacked">
        <View class="flex-row flex-wrap justify-end gap-2">
          <Button testID="notification-settings" class={settingsAction} disabled={disabled()} onPress={() => { void perform(async () => { try { await call('notification.openSettings'); } catch (failure) { if (await AppSettings.available()) { await AppSettings.open(); return; } throw failure; } }, 'settings.notifications.page.toast.notificationsApiUnavailable'); }}><Text class="text-sm font-medium text-foreground">{t('settings.notifications.native.openSettings')}</Text></Button>
          <Button testID="notification-test" class={settingsAction} disabled={disabled() || !status() || !notificationAuthorized(status()!)} onPress={() => { void test(); }}><Text class="text-sm font-medium text-foreground">{t('settings.notifications.page.delivery.testAction')}</Text></Button>
        </View>
      </SettingsRow>
    </SettingsGroup>
    <NativeToast testID={toast()?.kind === 'error' ? 'notification-error' : 'notification-notice'} active={props.active !== false && current()} message={toast()} />
  </>;
}
