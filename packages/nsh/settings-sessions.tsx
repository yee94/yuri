import { cleanup, effect, lifecycle, locale, signal, Text, untracked, View, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { language, t } from './i18n';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { NativeToast, type ToastMessage } from './error-notice';
import { nativeAppearance, nativeChatTextStyle } from './appearance';
import { native } from './runtime';
import { SettingsField, SettingsGroup, SettingsRow, SettingsSelect, SettingsTextInput, SettingsToggleRow, settingsAction, type SettingsOperation } from './settings-controls';
import { createSettingsSessions, type NativePasskeyRegistration, type SessionsState } from './settings-sessions-core';
import { SettingsTarget } from './settings-target';
import { passkeyManagementLabels } from './settings-passkey-native';

export function SettingsSessions(props: { operation: () => SettingsOperation | null; active: () => boolean; target?: string; onReveal?: (node: ViewRef) => void; passkeys?: NativePasskeyRegistration }) {
  const snapshot = signal<SessionsState>({ settings: null, browsers: null, passkeys: null, enabled: null, registering: false });
  const path = signal(''), edited = signal(false), busy = signal(''), failure = signal<ToastMessage | null>(null), passkeysFailed = signal(false);
  const fail = (key: I18nKey) => failure.set({ kind: 'error', title: t(key) });
  let viewGeneration = 0;
  let busyFlight: object | null = null;
  const current = () => props.active() && lifecycle() === 'active' && props.operation()?.current() === true;
  function timestamp(value: number | null) {
    if (!value || !Number.isFinite(value)) return t('settings.yuri.passkeys.time.neverUsed');
    const preference = nativeAppearance.current()?.timeFormatPreference;
    return new Intl.DateTimeFormat(language() === 'system' ? locale() : language(), { dateStyle: 'medium', timeStyle: 'short', hour12: preference === '12h' ? true : preference === '24h' ? false : undefined }).format(value);
  }
  const bridge: NativePasskeyRegistration = props.passkeys ?? {
    authorizeManagement: async () => { await native('passkey.authorizeManagement', { expectedHost: props.operation()?.scope, labels: passkeyManagementLabels(t) }); },
    register: async input => {
      const result = await native('passkey.register', { ...input, expectedHost: props.operation()?.scope });
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('passkey-response-invalid');
      return result as Record<string, unknown>;
    },
    cancel: async ceremonyID => { await native('passkey.cancel', { ceremonyID }); },
    authReset: async () => { await native('passkey.authReset', { expectedHost: props.operation()?.scope }); },
  };
  const owner = createSettingsSessions({ current, capture: props.operation, native: bridge, send: (path, method, body) => {
    const operation = props.operation();
    if (!operation?.current()) return Promise.reject(new Error('settings_operation_stale'));
    return operation.request(path, method, body);
  }, changed: value => { snapshot.set(value); if (!edited() && value.settings) path.set(typeof value.settings.opencodeBinary === 'string' ? value.settings.opencodeBinary : ''); } });
  async function run(resource: string, work: () => Promise<unknown>, failed: I18nKey) {
    if (!current() || busy()) return;
    const ticket = viewGeneration;
    const flight = {}; busyFlight = flight;
    busy.set(resource); failure.set(null);
    try { await work(); } catch { if (busyFlight === flight && ticket === viewGeneration && current()) fail(failed); }
    finally { if (busyFlight === flight && ticket === viewGeneration) { busyFlight = null; busy.set(''); } }
  }
  async function cancelRegistration() {
    const ticket = viewGeneration;
    busyFlight = null; busy.set('');
    try { await owner.cancel(); } catch { if (ticket === viewGeneration && current()) fail('settings.yuri.passkeys.toast.addFailed'); }
  }
  async function load() {
    const ticket = viewGeneration;
    // A failed browser catalog simply keeps its picker hidden; only CLI and passkey reads report a toast.
    const reads = [['cli', owner.settings, 'settings.globalConfig.toast.loadFailed'], ['browser', owner.browsers, null], ['passkeys', owner.passkeys, 'settings.yuri.passkeys.toast.loadFailed']] as const;
    await Promise.allSettled(reads.map(async ([resource, read, failed]) => {
      try { await read(); if (resource === 'passkeys' && ticket === viewGeneration && current()) passkeysFailed.set(false); }
      catch {
        if (ticket !== viewGeneration || !current()) return;
        if (resource === 'passkeys') passkeysFailed.set(true);
        if (failed) fail(failed);
      }
    }));
  }
  // The passkey row is the only path to the management authorization a 401 read requires.
  const reloadPasskeys = () => { void run('passkeys', async () => { await owner.retryPasskeys(); passkeysFailed.set(false); }, 'settings.yuri.passkeys.toast.loadFailed'); };
  effect(() => { const active = current(), operation = props.operation(); untracked(() => { const ticket = ++viewGeneration; busyFlight = null; busy.set(''); void owner.invalidate().then(() => { if (ticket === viewGeneration && active && operation) void load(); }, () => { if (ticket === viewGeneration && active) { passkeysFailed.set(true); fail('settings.yuri.passkeys.toast.loadFailed'); } }); }); });
  cleanup(() => { viewGeneration++; void owner.invalidate().catch(() => {}); });
  return <View class="gap-5">
    <SettingsGroup label={t('settings.yuri.opencodeCli.title')}
      description={`${t('settings.yuri.opencodeCli.tipPrefix')} OPENCODE_BINARY ${t('settings.yuri.opencodeCli.tipMiddle')} ~/.config/yuri/settings.json.`}
      actions={<Button testID="settings-sessions-cli-save" class={settingsAction} disabled={!!busy() || !snapshot().settings} onPress={() => { void run('cli', async () => { await owner.saveCli(path()); edited.set(false); }, 'settings.globalConfig.toast.saveFailed'); }}><Text class="text-sm font-medium text-foreground">{t('settings.yuri.opencodeCli.actions.saveAndReload')}</Text></Button>}>
      <SettingsTarget id="sessions.opencode-binary" target={props.target} onReveal={props.onReveal}>
        <SettingsRow label={t('settings.yuri.opencodeCli.field.binaryPath')}>
          <SettingsTextInput testID="settings-sessions-cli-path" accessibilityLabel={t('settings.yuri.opencodeCli.field.binaryPath')}
            placeholder={t('settings.yuri.opencodeCli.field.binaryPathPlaceholder')} value={path()} disabled={!!busy() || !snapshot().settings}
            autoCapitalize="none" autoCorrect={false} inputStyle={{ fontFamily: nativeChatTextStyle('code').fontFamily }}
            onChange={value => { path.set(value); edited.set(true); }} />
        </SettingsRow>
      </SettingsTarget>
      <SettingsTarget id="sessions.opencode-update-notifications" target={props.target} onReveal={props.onReveal}>
        <If when={!!snapshot().settings} else={() => <SettingsRow separated label={t('settings.yuri.opencodeCli.field.showUpdateNotifications')} />}>
          <SettingsToggleRow separated testID="settings-sessions-update-notifications" label={t('settings.yuri.opencodeCli.field.showUpdateNotifications')}
            accessibilityLabel={t('settings.yuri.opencodeCli.field.showUpdateNotificationsAria')} checked={snapshot().settings?.showOpenCodeUpdateNotifications !== false}
            disabled={!!busy()} onChange={value => { void run('cli', () => owner.notifications(value), 'settings.globalConfig.toast.saveFailed'); }} />
        </If>
      </SettingsTarget>
    </SettingsGroup>
    <If when={!!snapshot().browsers?.providers.length}>
      <SettingsTarget id="sessions.browser-provider" target={props.target} onReveal={props.onReveal}>
        <SettingsField label={t('settings.yuri.browserProvider.label')} description={t('settings.yuri.browserProvider.info')} descriptionPlacement="outside">
          <SettingsSelect testID="settings-sessions-browser" label={t('settings.yuri.browserProvider.aria')} value={snapshot().browsers?.selectedId ?? ''}
            items={[
              { value: '', title: t('settings.yuri.browserProvider.placeholder'), disabled: true },
              ...(snapshot().browsers?.providers ?? []).map(row => ({ value: row.id, title: row.name })),
            ]}
            searchable disabled={!!busy()} onChange={id => { void run('browser', () => owner.selectBrowser(id), 'settings.yuri.browserProvider.toast.selectFailed'); }} />
        </SettingsField>
      </SettingsTarget>
    </If>
    <SettingsTarget id="sessions.passkeys" target={props.target} onReveal={props.onReveal}><SettingsGroup label={t('settings.yuri.passkeys.title')}
      description={snapshot().enabled === false ? t('settings.yuri.passkeys.state.uiPasswordRequired') : undefined}>
      <SettingsRow layout="stacked" label={t('settings.yuri.passkeys.field.currentDevice')}>
        <View class="flex-row flex-wrap justify-end gap-2">
          <Button testID="settings-sessions-passkey-add" class={settingsAction} disabled={snapshot().enabled !== true || (!!busy() && !snapshot().registering)} onPress={() => { if (snapshot().registering) void cancelRegistration(); else void run('passkeys', owner.register, 'settings.yuri.passkeys.toast.addFailed'); }}><Text class="text-sm font-medium text-foreground">{t(snapshot().registering ? 'settings.yuri.passkeys.actions.cancelSetup' : 'settings.yuri.passkeys.actions.add')}</Text></Button>
          <Button testID="settings-sessions-auth-reset" class={settingsAction} disabled={!!busy() || snapshot().enabled === null} onPress={() => { void run('passkeys', async () => { const result = await showNativeConfirm({ title: t('settings.yuri.passkeys.actions.signOutEverywhere'), actions: [{ id: 'cancel', role: 'cancel', label: t('settings.common.actions.cancel') }, { id: 'reset', role: 'destructive', label: t('settings.yuri.passkeys.actions.signOutEverywhere') }] }); if (result.action === 'reset' && current()) await owner.resetAuth(); }, 'settings.yuri.passkeys.toast.clearAuthFailed'); }}><Text class="text-sm font-medium text-foreground">{t('settings.yuri.passkeys.actions.signOutEverywhere')}</Text></Button>
        </View>
      </SettingsRow>
      <If when={passkeysFailed()}><SettingsRow testID="settings-sessions-passkeys-reload" separated label={t('settings.yuri.passkeys.toast.loadFailed')}
        accessibilityLabel={t('settings.yuri.passkeys.toast.loadFailed')} labelDisabled={!!busy()} onLabelPress={reloadPasskeys} /></If>
      <If when={!passkeysFailed() && snapshot().passkeys?.length === 0}><SettingsRow separated description={t('settings.yuri.passkeys.state.noneSaved')} /></If>
      <Each of={snapshot().passkeys ?? []}>{row => <SettingsRow separated label={row().label}
        description={row().lastUsedAt ? t('settings.yuri.passkeys.item.lastUsed', { time: timestamp(row().lastUsedAt) }) : t('settings.yuri.passkeys.item.added', { time: timestamp(row().createdAt) })}>
        <Button testID={`settings-sessions-passkey-delete-${row().id}`} class={settingsAction} disabled={!!busy()} onPress={() => { void run('passkeys', () => owner.removePasskey(row().id), 'settings.yuri.passkeys.toast.removeFailed'); }}><Text class="text-sm font-medium text-foreground">{t('settings.common.actions.delete')}</Text></Button>
      </SettingsRow>}</Each>
    </SettingsGroup></SettingsTarget>
    <NativeToast testID="settings-sessions-feedback" message={failure()} />
  </View>;
}
