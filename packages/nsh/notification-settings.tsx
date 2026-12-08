import { cleanup, effect, lifecycle, platform, Scroll, signal, Text, untracked, type ScrollRef } from 'nsh';
import { NativeToast, type ToastMessage } from './error-notice';
import { t } from './i18n';
import { SettingsActionButton, SettingsConfirmButton, SettingsGroup, SettingsPageActions, SettingsRow, SettingsToggleRow, settingsPageContent, settingsPageLifetime, type SettingsHeaderRegistration } from './settings-controls';
import { SettingsTarget } from './settings-target';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { createSettingsTargetNavigation } from './settings-search-core';
import { SettingsNativeNotifications } from './notification';
import { nativeNotificationScope, nativeNotificationSettings } from './notification-runtime';
import { createNotificationPreferencesController, notificationEventFields } from './notification-preferences-core';

const isDesktop = () => platform?.desktop === true;

/** Device permission never rewrites a Host preference. Only acknowledged writes + read-back configure native. */
export function SettingsNotifications(props: { target?: string; active?: boolean; registerHeader?: SettingsHeaderRegistration }) {
  const lifetime = settingsPageLifetime(() => props.active !== false), permissionBusy = signal(false), toast = signal<ToastMessage | null>(null);
  let scroll!: ScrollRef;
  const navigation = createSettingsTargetNavigation(() => scroll, lifetime.current, undefined, androidNavigationHeaderTopInset);
  const current = () => lifetime.current() && nativeNotificationScope() !== null;
  const controller = createNotificationPreferencesController({
    read: nativeNotificationSettings.read, write: nativeNotificationSettings.write, synchronize: nativeNotificationSettings.synchronize,
    current, changed: next => state.set(next),
  });
  const state = signal(controller.state()), blocked = () => props.active === false || state().busy || state().pending !== null || state().snapshot === null;
  const update = async (action: () => Promise<void>) => {
    toast.set(null); await action();
    if (!current() || props.active === false) return;
    if (state().error) toast.set({ kind: 'error', title: t(state().error === 'saveUnconfirmed' ? 'filesView.toast.saveFailed' : 'settings.notifications.page.toast.notificationsApiUnavailable') });
    else if (state().saved) toast.set({ kind: 'success', title: t('filesView.editor.saved') });
  };
  const confirmed = nativeNotificationSettings.confirmed();
  if (confirmed && current()) controller.adopt(confirmed.preferences);
  cleanup(nativeNotificationSettings.onConfirmed(v => { if (current()) controller.adopt(v.preferences); }));
  cleanup(lifetime.observeOperation(next => { permissionBusy.set(false); if (next && current() && controller.resume()) void controller.refresh(); }));
  let initialLoadStarted = state().snapshot !== null;
  effect(() => {
    if (props.active === false || lifecycle() !== 'active' || !current() || initialLoadStarted || state().snapshot !== null || state().busy) return;
    initialLoadStarted = true; untracked(() => { void controller.refresh(); });
  });
  return <Scroll ref={scroll} onScroll={navigation.onScroll} class="flex-1" contentStyle={settingsPageContent()}>
    <SettingsPageActions register={props.registerHeader}>
      <SettingsConfirmButton inNavigationBar={!!props.registerHeader} testID="settings-notifications-save" label={t('settings.plugins.page.action.save')}
        disabled={blocked() || permissionBusy() || state().syncPending || !Object.keys(state().draft).length} onPress={() => { void update(controller.save); }} />
    </SettingsPageActions>
    <NativeToast testID="notification-preferences-toast" active={props.active !== false && current()} message={toast()} />
    <If when={!!state().error}>
      <SettingsGroup>
        <SettingsRow description={t(state().error === 'saveUnconfirmed' ? 'settings.notifications.native.saveUnconfirmed' : state().error === 'syncPending' ? 'settings.notifications.native.syncPending' : 'settings.notifications.native.readFailed')}>
          <SettingsActionButton compact icon="refresh" testID="notification-preferences-retry" disabled={state().busy || permissionBusy() || props.active === false} label={t('chat.history.retry')} onPress={() => { void update(controller.refresh); }} />
        </SettingsRow>
      </SettingsGroup>
    </If>
    <SettingsTarget id="notifications.nativeNotificationsEnabled" target={props.target} onReveal={navigation.reveal}>
      <SettingsNativeNotifications hostID={nativeNotificationScope()?.hostID ?? ''} enabled={state().snapshot ? controller.value('nativeNotificationsEnabled') : undefined} active={props.active} current={current} disabled={blocked()} onBusyChange={v => permissionBusy.set(v)} onEnabledChange={v => controller.edit('nativeNotificationsEnabled', v)} />
    </SettingsTarget>
    <If when={!isDesktop()}>
      <SettingsTarget id="notifications.notificationMode" target={props.target} onReveal={navigation.reveal}><Text testID="notification-native-policy" class="text-xs text-muted-foreground">{t('settings.notifications.native.policy')}</Text></SettingsTarget>
    </If>
    <If when={!!state().snapshot && controller.value('nativeNotificationsEnabled')}><SettingsGroup label={t('settings.notifications.page.events.title')}>
      <Each of={notificationEventFields}>{(field, index) => <SettingsTarget id={`notifications.${field().key}`} target={props.target} onReveal={navigation.reveal}>
        <SettingsToggleRow separated={index() > 0} testID={`notification-event-${field().key}`} label={t(field().title)} checked={controller.value(field().key)} disabled={blocked() || permissionBusy()} onChange={v => controller.edit(field().key, v)} />
      </SettingsTarget>}</Each>
    </SettingsGroup></If>
  </Scroll>;
}
