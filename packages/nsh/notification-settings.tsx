import { cleanup, effect, lifecycle, Scroll, signal, Text, type ScrollRef } from 'nsh';
import { Button } from 'nsh/base';
import { t } from './i18n';
import { SettingsActionHeader, SettingsGroup, SettingsToggleRow, settingsAction, settingsLifetime, settingsPageContent } from './settings-controls';
import { SettingsTarget } from './settings-target';
import { createSettingsTargetNavigation } from './settings-search-core';
import { SettingsNativeNotifications } from './notification';
import { nativeNotificationScope, nativeNotificationSettings } from './notification-runtime';
import { createNotificationPreferencesController, notificationEventFields } from './notification-preferences-core';

/** Device permission never rewrites a Host preference. Only acknowledged writes + read-back configure native. */
export function SettingsNotifications(props: { target?: string; active?: boolean }) {
  const lifetime = settingsLifetime(), permissionBusy = signal(false);
  let scroll!: ScrollRef;
  const navigation = createSettingsTargetNavigation(() => scroll, lifetime.current);
  const current = () => lifetime.current() && nativeNotificationScope() !== null;
  const controller = createNotificationPreferencesController({
    read: nativeNotificationSettings.read, write: nativeNotificationSettings.write, synchronize: nativeNotificationSettings.synchronize,
    current, changed: next => state.set(next),
  });
  const state = signal(controller.state());
  const blocked = () => props.active === false || state().busy || state().pending !== null || state().snapshot === null;
  const confirmed = nativeNotificationSettings.confirmed();
  let loaded = !!confirmed && current();
  if (loaded && confirmed) controller.adopt(confirmed.preferences);
  const stop = nativeNotificationSettings.onConfirmed(value => { if (current()) controller.adopt(value.preferences); });
  cleanup(stop);
  effect(() => {
    if (props.active === false || lifecycle() !== 'active' || loaded) return;
    loaded = true; void controller.refresh();
  });
  return <Scroll ref={scroll} onScroll={navigation.onScroll} class="flex-1" contentStyle={settingsPageContent()}>
    <SettingsActionHeader testID="notification-settings-header" actions={
      <Button testID="settings-notifications-save" class={settingsAction} disabled={blocked() || permissionBusy() || state().syncPending || !Object.keys(state().draft).length} onPress={() => { void controller.save(); }}><Text class="text-foreground">{t('settings.plugins.page.action.save')}</Text></Button>
    } />
    <If when={!!state().error}><Text testID="notification-preferences-error" class="text-sm text-destructive">{state().error ? t(`settings.notifications.native.${state().error!}`) : ''}</Text></If>
    <If when={state().saved}><Text class="text-sm text-muted-foreground">{t('filesView.editor.saved')}</Text></If>
    <If when={!!state().error || !state().snapshot}><Button testID="notification-preferences-retry" class={settingsAction} disabled={state().busy || permissionBusy() || props.active === false} onPress={() => { void controller.refresh(); }}><Text class="text-foreground">{t('settings.voice.volcengine.retry')}</Text></Button></If>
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
