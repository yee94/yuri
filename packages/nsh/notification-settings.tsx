import { cleanup, effect, lifecycle, Scroll, signal, Text, untracked, type ScrollRef } from 'nsh';
import { Button } from 'nsh/base';
import { NativeToast, type ToastMessage } from './error-notice';
import { t } from './i18n';
import { SettingsConfirmButton, SettingsGroup, SettingsPageActions, SettingsToggleRow, settingsAction, settingsPageContent, settingsPageLifetime, type SettingsHeaderRegistration } from './settings-controls';
import { SettingsTarget } from './settings-target';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { createSettingsTargetNavigation } from './settings-search-core';
import { SettingsNativeNotifications } from './notification';
import { nativeNotificationScope, nativeNotificationSettings } from './notification-runtime';
import { createNotificationPreferencesController, notificationEventFields } from './notification-preferences-core';

/** Device permission never rewrites a Host preference. Only acknowledged writes + read-back configure native. */
export function SettingsNotifications(props: { target?: string; active?: boolean; registerHeader?: SettingsHeaderRegistration }) {
  const lifetime = settingsPageLifetime(() => props.active !== false), permissionBusy = signal(false);
  let scroll!: ScrollRef;
  const navigation = createSettingsTargetNavigation(() => scroll, lifetime.current, undefined, androidNavigationHeaderTopInset);
  const current = () => lifetime.current() && nativeNotificationScope() !== null;
  const controller = createNotificationPreferencesController({
    read: nativeNotificationSettings.read, write: nativeNotificationSettings.write, synchronize: nativeNotificationSettings.synchronize,
    current, changed: next => state.set(next),
  });
  const state = signal(controller.state());
  const toast = signal<ToastMessage | null>(null);
  async function update(action: () => Promise<void>) {
    toast.set(null);
    await action();
    if (!current() || props.active === false) return;
    if (state().error) toast.set({ kind: 'error', title: t(state().error === 'saveUnconfirmed'
      ? 'filesView.toast.saveFailed' : 'settings.notifications.page.toast.notificationsApiUnavailable') });
    else if (state().saved) toast.set({ kind: 'success', title: t('filesView.editor.saved') });
  }
  const blocked = () => props.active === false || state().busy || state().pending !== null || state().snapshot === null;
  const confirmed = nativeNotificationSettings.confirmed();
  if (confirmed && current()) controller.adopt(confirmed.preferences);
  const stop = nativeNotificationSettings.onConfirmed(value => { if (current()) controller.adopt(value.preferences); });
  cleanup(stop);
  cleanup(lifetime.observeOperation(next => {
    permissionBusy.set(false);
    if (next && current() && controller.resume()) void controller.refresh();
  }));
  let initialLoadStarted = state().snapshot !== null;
  effect(() => {
    const ready = current();
    const active = props.active !== false && lifecycle() === 'active';
    if (!active || !ready || initialLoadStarted || state().snapshot !== null || state().busy) return;
    initialLoadStarted = true;
    untracked(() => { void controller.refresh(); });
  });
  return <Scroll ref={scroll} onScroll={navigation.onScroll} class="flex-1" contentStyle={settingsPageContent()}>
    <SettingsPageActions register={props.registerHeader}>
      <SettingsConfirmButton inNavigationBar={!!props.registerHeader} testID="settings-notifications-save" label={t('settings.plugins.page.action.save')}
        disabled={blocked() || permissionBusy() || state().syncPending || !Object.keys(state().draft).length} onPress={() => { void update(controller.save); }} />
    </SettingsPageActions>
    <NativeToast testID="notification-preferences-toast" active={props.active !== false && current()} message={toast()} />
    <If when={!!state().error}><Button testID="notification-preferences-retry" class={settingsAction} disabled={state().busy || permissionBusy() || props.active === false} onPress={() => { void update(controller.refresh); }}><Text class="text-sm font-medium text-foreground">{t('chat.history.retry')}</Text></Button></If>
    <SettingsTarget id="notifications.nativeNotificationsEnabled" target={props.target} onReveal={navigation.reveal}>
      <SettingsNativeNotifications hostID={nativeNotificationScope()?.hostID ?? ''} enabled={state().snapshot ? controller.value('nativeNotificationsEnabled') : undefined} active={props.active} current={current} disabled={blocked()} onBusyChange={value => permissionBusy.set(value)} onEnabledChange={value => controller.edit('nativeNotificationsEnabled', value)} />
    </SettingsTarget>
    <SettingsTarget id="notifications.notificationMode" target={props.target} onReveal={navigation.reveal}><Text testID="notification-native-policy" class="text-xs text-muted-foreground">{t('settings.notifications.native.policy')}</Text></SettingsTarget>
    <If when={!!state().snapshot && controller.value('nativeNotificationsEnabled')}><SettingsGroup label={t('settings.notifications.page.events.title')}>
      <Each of={notificationEventFields}>{(field, index) => <SettingsTarget id={`notifications.${field().key}`} target={props.target} onReveal={navigation.reveal}>
        <SettingsToggleRow separated={index() > 0} testID={`notification-event-${field().key}`} label={t(field().title)} checked={controller.value(field().key)} disabled={blocked() || permissionBusy()} onChange={value => controller.edit(field().key, value)} />
      </SettingsTarget>}</Each>
    </SettingsGroup></If>
  </Scroll>;
}
