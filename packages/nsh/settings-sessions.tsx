import { cleanup, effect, lifecycle, locale, Text, untracked, View, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { language, t } from './i18n';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { NativeToast, type ToastMessage } from './error-notice';
import { nativeAppearance, nativeChatTextStyle } from './appearance';
import { native } from './runtime';
import { createStore, SettingsField, SettingsGroup, SettingsRow, SettingsSelect, SettingsTextInput, SettingsToggleRow, settingsAction, type SettingsOperation } from './settings-controls';
import { createSettingsSessions, type NativePasskeyRegistration, type SessionsState } from './settings-sessions-core';
import { SettingsTarget } from './settings-target';
import { passkeyManagementLabels } from './settings-passkey-native';

export function SettingsSessions(props: { operation: () => SettingsOperation | null; active: () => boolean; target?: string; onReveal?: (node: ViewRef) => void; passkeys?: NativePasskeyRegistration }) {
  const [s, setS] = createStore({ snapshot: { settings: null, browsers: null, passkeys: null, enabled: null, registering: false } as SessionsState, path: '', edited: false, busy: '', failure: null as ToastMessage | null, passkeysFailed: false });
  const fail = (key: I18nKey) => setS('failure', { kind: 'error', title: t(key) });
  let viewGeneration = 0, busyFlight: object | null = null;
  const current = () => props.active() && lifecycle() === 'active' && props.operation()?.current() === true;
  const timestamp = (v: number | null) => {
    if (!v || !Number.isFinite(v)) return t('settings.yuri.passkeys.time.neverUsed');
    const pref = nativeAppearance.current()?.timeFormatPreference;
    return new Intl.DateTimeFormat(language() === 'system' ? locale() : language(), { dateStyle: 'medium', timeStyle: 'short', hour12: pref === '12h' ? true : pref === '24h' ? false : undefined }).format(v);
  };
  const bridge: NativePasskeyRegistration = props.passkeys ?? {
    authorizeManagement: async () => { await native('passkey.authorizeManagement', { expectedHost: props.operation()?.scope, labels: passkeyManagementLabels(t) }); },
    register: async input => { const r = await native('passkey.register', { ...input, expectedHost: props.operation()?.scope }); if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error('passkey-response-invalid'); return r as Record<string, unknown>; },
    cancel: async ceremonyID => { await native('passkey.cancel', { ceremonyID }); },
    authReset: async () => { await native('passkey.authReset', { expectedHost: props.operation()?.scope }); },
  };
  const owner = createSettingsSessions({ current, capture: props.operation, native: bridge, send: (p, m, b) => { const op = props.operation(); return op?.current() ? op.request(p, m, b) : Promise.reject(new Error('settings_operation_stale')); }, changed: val => setS({ snapshot: val, ...(!s.edited() && val.settings ? { path: typeof val.settings.opencodeBinary === 'string' ? val.settings.opencodeBinary : '' } : {}) }) });

  async function run(resource: string, work: () => Promise<unknown>, failed: I18nKey) {
    if (!current() || s.busy()) return;
    const ticket = viewGeneration, flight = {}; busyFlight = flight;
    setS({ busy: resource, failure: null });
    try { await work(); } catch { if (busyFlight === flight && ticket === viewGeneration && current()) fail(failed); }
    finally { if (busyFlight === flight && ticket === viewGeneration) { busyFlight = null; setS('busy', ''); } }
  }
  async function cancelRegistration() {
    const ticket = viewGeneration; busyFlight = null; setS('busy', '');
    try { await owner.cancel(); } catch { if (ticket === viewGeneration && current()) fail('settings.yuri.passkeys.toast.addFailed'); }
  }
  async function load() {
    const ticket = viewGeneration;
    // A failed browser catalog simply keeps its picker hidden; only CLI and passkey reads report a toast.
    await Promise.allSettled(([['cli', owner.settings, 'settings.globalConfig.toast.loadFailed'], ['browser', owner.browsers, null], ['passkeys', owner.passkeys, 'settings.yuri.passkeys.toast.loadFailed']] as const).map(async ([res, read, failed]) => {
      try { await read(); if (res === 'passkeys' && ticket === viewGeneration && current()) setS('passkeysFailed', false); }
      catch { if (ticket !== viewGeneration || !current()) return; if (res === 'passkeys') setS('passkeysFailed', true); if (failed) fail(failed); }
    }));
  }
  // The passkey row is the only path to the management authorization a 401 read requires.
  const reloadPasskeys = () => { void run('passkeys', async () => { await owner.retryPasskeys(); setS('passkeysFailed', false); }, 'settings.yuri.passkeys.toast.loadFailed'); };
  effect(() => { const active = current(), op = props.operation(); untracked(() => { const ticket = ++viewGeneration; busyFlight = null; setS('busy', ''); void owner.invalidate().then(() => { if (ticket === viewGeneration && active && op) void load(); }, () => { if (ticket === viewGeneration && active) { setS('passkeysFailed', true); fail('settings.yuri.passkeys.toast.loadFailed'); } }); }); });
  cleanup(() => { viewGeneration++; void owner.invalidate().catch(() => {}); });

  return <View class="gap-5">
    <SettingsGroup label={t('settings.yuri.opencodeCli.title')} description={`${t('settings.yuri.opencodeCli.tipPrefix')} OPENCODE_BINARY ${t('settings.yuri.opencodeCli.tipMiddle')} ~/.config/yuri/settings.json.`}
      actions={<Button testID="settings-sessions-cli-save" class={settingsAction} disabled={!!s.busy() || !s.snapshot().settings} onPress={() => { void run('cli', async () => { await owner.saveCli(s.path()); setS('edited', false); }, 'settings.globalConfig.toast.saveFailed'); }}><Text class="text-sm font-medium text-foreground">{t('settings.yuri.opencodeCli.actions.saveAndReload')}</Text></Button>}>
      <SettingsTarget id="sessions.opencode-binary" target={props.target} onReveal={props.onReveal}><SettingsRow label={t('settings.yuri.opencodeCli.field.binaryPath')}>
        <SettingsTextInput testID="settings-sessions-cli-path" accessibilityLabel={t('settings.yuri.opencodeCli.field.binaryPath')} placeholder={t('settings.yuri.opencodeCli.field.binaryPathPlaceholder')} value={s.path()} disabled={!!s.busy() || !s.snapshot().settings} autoCapitalize="none" autoCorrect={false} inputStyle={{ fontFamily: nativeChatTextStyle('code').fontFamily }} onChange={v => setS({ path: v, edited: true })} />
      </SettingsRow></SettingsTarget>
      <SettingsTarget id="sessions.opencode-update-notifications" target={props.target} onReveal={props.onReveal}>
        <If when={!!s.snapshot().settings} else={() => <SettingsRow separated label={t('settings.yuri.opencodeCli.field.showUpdateNotifications')} />}>
          <SettingsToggleRow separated testID="settings-sessions-update-notifications" label={t('settings.yuri.opencodeCli.field.showUpdateNotifications')} accessibilityLabel={t('settings.yuri.opencodeCli.field.showUpdateNotificationsAria')} checked={s.snapshot().settings?.showOpenCodeUpdateNotifications !== false} disabled={!!s.busy()} onChange={v => { void run('cli', () => owner.notifications(v), 'settings.globalConfig.toast.saveFailed'); }} />
        </If>
      </SettingsTarget>
    </SettingsGroup>
    <If when={!!s.snapshot().browsers?.providers.length}><SettingsTarget id="sessions.browser-provider" target={props.target} onReveal={props.onReveal}><SettingsField label={t('settings.yuri.browserProvider.label')} description={t('settings.yuri.browserProvider.info')} descriptionPlacement="outside">
      <SettingsSelect testID="settings-sessions-browser" label={t('settings.yuri.browserProvider.aria')} value={s.snapshot().browsers?.selectedId ?? ''} items={[{ value: '', title: t('settings.yuri.browserProvider.placeholder'), disabled: true }, ...(s.snapshot().browsers?.providers ?? []).map(r => ({ value: r.id, title: r.name }))]} searchable disabled={!!s.busy()} onChange={id => { void run('browser', () => owner.selectBrowser(id), 'settings.yuri.browserProvider.toast.selectFailed'); }} />
    </SettingsField></SettingsTarget></If>
    <SettingsTarget id="sessions.passkeys" target={props.target} onReveal={props.onReveal}><SettingsGroup label={t('settings.yuri.passkeys.title')} description={s.snapshot().enabled === false ? t('settings.yuri.passkeys.state.uiPasswordRequired') : undefined}>
      <SettingsRow layout="stacked" label={t('settings.yuri.passkeys.field.currentDevice')}><View class="flex-row flex-wrap justify-end gap-2">
        <Button testID="settings-sessions-passkey-add" class={settingsAction} disabled={s.snapshot().enabled !== true || (!!s.busy() && !s.snapshot().registering)} onPress={() => { if (s.snapshot().registering) void cancelRegistration(); else void run('passkeys', owner.register, 'settings.yuri.passkeys.toast.addFailed'); }}><Text class="text-sm font-medium text-foreground">{t(s.snapshot().registering ? 'settings.yuri.passkeys.actions.cancelSetup' : 'settings.yuri.passkeys.actions.add')}</Text></Button>
        <Button testID="settings-sessions-auth-reset" class={settingsAction} disabled={!!s.busy() || s.snapshot().enabled === null} onPress={() => { void run('passkeys', async () => { const res = await showNativeConfirm({ title: t('settings.yuri.passkeys.actions.signOutEverywhere'), actions: [{ id: 'cancel', role: 'cancel', label: t('settings.common.actions.cancel') }, { id: 'reset', role: 'destructive', label: t('settings.yuri.passkeys.actions.signOutEverywhere') }] }); if (res.action === 'reset' && current()) await owner.resetAuth(); }, 'settings.yuri.passkeys.toast.clearAuthFailed'); }}><Text class="text-sm font-medium text-foreground">{t('settings.yuri.passkeys.actions.signOutEverywhere')}</Text></Button>
      </View></SettingsRow>
      <If when={s.passkeysFailed()}><SettingsRow testID="settings-sessions-passkeys-reload" separated label={t('settings.yuri.passkeys.toast.loadFailed')} accessibilityLabel={t('settings.yuri.passkeys.toast.loadFailed')} labelDisabled={!!s.busy()} onLabelPress={reloadPasskeys} /></If>
      <If when={!s.passkeysFailed() && s.snapshot().passkeys?.length === 0}><SettingsRow separated description={t('settings.yuri.passkeys.state.noneSaved')} /></If>
      <Each of={s.snapshot().passkeys ?? []}>{row => <SettingsRow separated label={row().label} description={row().lastUsedAt ? t('settings.yuri.passkeys.item.lastUsed', { time: timestamp(row().lastUsedAt) }) : t('settings.yuri.passkeys.item.added', { time: timestamp(row().createdAt) })}>
        <Button testID={`settings-sessions-passkey-delete-${row().id}`} class={settingsAction} disabled={!!s.busy()} onPress={() => { void run('passkeys', () => owner.removePasskey(row().id), 'settings.yuri.passkeys.toast.removeFailed'); }}><Text class="text-sm font-medium text-foreground">{t('settings.common.actions.delete')}</Text></Button>
      </SettingsRow>}</Each>
    </SettingsGroup></SettingsTarget>
    <NativeToast testID="settings-sessions-feedback" message={s.failure()} />
  </View>;
}
