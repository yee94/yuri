import { cleanup, Clipboard, effect, lifecycle, openUrl, platform, Text, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { record, text, type Row } from './model';
import { confirmSettingsAction, createStore, createTimeout, SettingsActionButton, SettingsFeedback, SettingsGroup, SettingsRow, SettingsTextInput, SettingsValue, settingsPageLifetime, settingsPalette, type SettingsOperation } from './settings-controls';
import { integrationPayload, integrationSettingsPath, providerStartupErrorKey, settingsAuthorizationCode, settingsRows } from './settings-protocol';
import { integrationForm, type IntegrationFormDraft, type IntegrationFormValue } from './settings-integration-form';
import { SettingsIntegrationFields } from './settings-integration-fields';
import { DESKTOP_BUTTON_ACTIVE_STYLE, desktopGlassDividerColor, desktopGlassInsetFill, desktopIconButtonHoverStyle, desktopIconButtonStyle, desktopPalette } from './desktop-theme';

/** Official integration transport. OAuth URLs and user-entered secrets live only in this page. */
export function SettingsIntegration(props: { integrationID: string; directory?: string; disabled?: boolean; hideEmptyAuthNotice?: boolean; setupMode?: 'key' | 'oauth'; onSetupOpenCode?: () => void; onSaved?: () => void }) {
  const state = settingsPageLifetime(), pollTimer = createTimeout(), expiryTimer = createTimeout();
  const [s, setS] = createStore({ info: {} as Row, key: '', showKey: false, attempt: null as Row | null, code: '', answers: {} as Record<string, IntegrationFormDraft>, showErrors: {} as Record<string, boolean> });
  let polling: SettingsOperation | null = null, attemptOp: SettingsOperation | null = null;

  const path = (suffix = '') => integrationSettingsPath(props.integrationID, suffix, props.directory);
  const methods = () => {
    const rows = Array.isArray(s.info().methods) ? settingsRows(s.info().methods) : [];
    return props.setupMode ? rows.filter(m => m.type !== 'env') : rows;
  };
  const keyMethod = () => methods().find(m => m.type === 'key' || m.type === 'api');
  const methodID = (m: Row) => text(m.id) || text(m.type);
  const fields = (m: Row) => m.form === undefined ? [] : settingsRows(m.form);
  const disabled = () => state.busy() || !!props.disabled || !!s.attempt();
  const attemptPath = (v: Row, suffix = '') => path(`/connect/${v.kind === 'command' ? 'command' : 'oauth'}/${encodeURIComponent(text(v.attemptID))}${suffix}`);
  const clearTimers = () => { pollTimer.clear(); expiryTimer.clear(); };
  const snapshot = async (op: SettingsOperation | null = state.operation()) => { if (!op?.current()) return; const val = integrationPayload(await op.request(path())); if (op.current()) { setS('info', val); state.ready.set(true); } };
  const reload = (op: SettingsOperation | null = state.operation()) => op?.current() ? state.perform(async current => {
    try { await snapshot(current); }
    catch (error) {
      const startupError = providerStartupErrorKey(error);
      if (!props.setupMode && !startupError) throw error;
      throw new Error(t(startupError ?? 'settings.providers.page.toast.authMethodsLoadFailed'));
    }
  }, op) : Promise.resolve();

  const formAnswer = (m: Row) => { const id = methodID(m), val = integrationForm(fields(m), s.answers()[id] || {}); setS('showErrors', { ...s.showErrors(), [id]: true }); if (val.invalid.length) throw new Error(t('chat.questionCard.inputNeeded')); return val.answer; };
  const formFields = (m: Row) => { const id = methodID(m); return <SettingsIntegrationFields fields={fields(m)} draft={s.answers()[id] || {}} disabled={disabled()} showErrors={s.showErrors()[id] === true} onChange={(name: string, val: IntegrationFormValue) => setS('answers', { ...s.answers(), [id]: { ...s.answers()[id], [name]: val } })} onError={() => state.error.set(t('settings.providers.page.toast.oauthStartFailed'))} />; };

  async function cancel(op: SettingsOperation | null = state.operation()) {
    if (!op?.current()) return;
    clearTimers(); const active = s.attempt(); setS({ attempt: null, code: '' });
    if (active && op.current()) await op.request(attemptPath(active), 'DELETE');
  }
  async function succeeded(op: SettingsOperation | null = state.operation()) {
    if (!op?.current()) return;
    clearTimers(); setS({ attempt: null, code: '', key: '', answers: {}, showErrors: {} });
    state.notice.set(t('settings.providers.page.toast.oauthCompleted'));
    // Commit is not repeated when a subsequent metadata read fails.
    try { await snapshot(op); } catch { if (op.current()) state.error.set(t('settings.providers.page.toast.authMethodsLoadFailed')); }
    if (op.current()) props.onSaved?.();
  }
  const failAttempt = (op: SettingsOperation) => { state.error.set(t('settings.providers.page.toast.oauthCompleteFailed')); if (attemptOp === op) void cancel(op).catch(() => undefined); };

  async function poll(op: SettingsOperation | null = state.operation()) {
    const active = s.attempt();
    if (!op?.current() || !active || lifecycle() !== 'active' || polling === op) return;
    polling = op;
    try {
      if (Number(record(active.time).expires) <= Date.now()) throw new Error('expired');
      const res = integrationPayload(await op.request(attemptPath(active)));
      if (!op.current() || s.attempt() !== active) return;
      if (res.status === 'complete') { await succeeded(op); return; }
      if (res.status !== 'pending') throw new Error('failed');
      if (typeof res.message === 'string') setS('attempt', { ...active, instructions: res.message });
      if (lifecycle() === 'active') pollTimer.schedule(() => { void poll(op); }, 1500);
    } catch { if (op.current()) failAttempt(op); } finally { if (polling === op) polling = null; }
  }

  effect(() => {
    const active = s.attempt(), op = state.operation(); clearTimers();
    if (!active || !op?.current() || lifecycle() !== 'active') return;
    const remaining = Math.min(10 * 60_000, Number(record(active.time).expires) - Date.now());
    if (!(remaining > 0)) { failAttempt(op); return; }
    expiryTimer.schedule(() => { if (op.current()) failAttempt(op); }, remaining);
    if (active.mode === 'auto' || active.kind === 'command') pollTimer.schedule(() => { void poll(op); }, 0);
  });
  cleanup(() => { clearTimers(); setS({ key: '', code: '', answers: {}, attempt: null }); });

  const start = (method: Row, operation: SettingsOperation | null = state.operation()) => !operation?.current() || disabled() ? Promise.resolve() : state.perform(async op => {
    const answer = formAnswer(method);
    if (method.type === 'command' && !(await confirmSettingsAction({ title: text(method.label) || t('settings.providers.page.actions.connect'), description: Array.isArray(method.command) ? method.command.map(String).join(' ') : '', confirmLabel: t('settings.providers.page.actions.connect'), confirmId: 'connect', destructive: false, current: op.current }))) return;
    const kind = method.type === 'command' ? 'command' : method.type === 'external' ? 'external' : 'oauth';
    let response: Row;
    try { response = await op.transaction(path(`/connect/${kind}`), 'POST', { methodID: method.id, ...(kind === 'command' ? {} : { answer }) }); }
    catch { throw new Error(t('settings.providers.page.toast.oauthStartFailed')); }
    if (kind === 'external') { await succeeded(op); return; }
    const result = integrationPayload(response);
    if (!text(result.attemptID) || (kind === 'oauth' && !['auto', 'code'].includes(text(result.mode)))) throw new Error(t('settings.providers.page.toast.oauthStartFailed'));
    attemptOp = op; setS('attempt', { ...result, kind });
  }, operation);

  const saveKey = (operation: SettingsOperation | null = state.operation()) => {
    const method = keyMethod();
    if (!operation?.current() || !method || disabled() || !s.key().trim()) return Promise.resolve();
    return state.perform(async op => {
      const answer = formAnswer(method);
      try { await op.transaction(path('/connect/key'), 'POST', { key: s.key().trim(), answer }); } catch { throw new Error(t('settings.providers.page.toast.apiKeySaveFailed')); }
      await succeeded(op); if (op.current()) state.notice.set(t('settings.providers.page.toast.apiKeySaved'));
    }, operation);
  };
  const copy = async (val: string, op: SettingsOperation | null = state.operation()) => { if (op?.current()) try { await Clipboard.writeText(val); } catch { if (op.current()) state.error.set(t('settings.providers.page.toast.oauthLinkCopyFailed')); } };
  void reload(); state.observeOperation(op => { clearTimers(); polling = null; if (op) void reload(op); });
  const envMethods = () => methods().filter(m => m.type === 'env');
  const isDesktop = () => { try { return platform?.desktop === true; } catch { return false; } };

  if (isDesktop()) {
    const p = () => desktopPalette();
    return <>
      <If when={!!props.setupMode} else={<SettingsFeedback state={state} />}>
        <If when={!state.ready() && state.busy()}>
          <Text style={{ fontSize: 12, color: p().mutedForeground }}>{t('common.loading')}</Text>
        </If>
        <If when={!!state.error() || !state.operation()}>
          <View role="alert" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text style={{ flex: 1, fontSize: 12, color: p().error }}>{state.error() || t('chat.emptyState.opencodeUnreachable')}</Text>
            <If when={!state.ready() && !!props.onSetupOpenCode}>
              <SettingsActionButton compact label={t('onboarding.localSetup.title')} onPress={() => props.onSetupOpenCode?.()} />
            </If>
            <If when={!state.ready() && !!state.operation()}>
              <SettingsActionButton compact testID="integration-retry" label={t('settings.providers.quota.retry')} disabled={state.busy()} onPress={() => { void reload(); }} />
            </If>
          </View>
        </If>
      </If>
      <If when={state.ready() && !methods().length}>
        <Text style={{ fontSize: 12.5, color: p().mutedForeground, paddingHorizontal: 4 }}>{t('settings.providers.auth.noMethods')}</Text>
      </If>
      <If when={state.ready() && envMethods().length > 0}>
        <SettingsGroup label={t('settings.providers.auth.environment')}>
          <Each of={envMethods()}>{(m, i) => <SettingsRow label={t('settings.providers.auth.environment')} description={Array.isArray(m().names) ? (m().names as string[]).join(', ') : undefined} separated={i() > 0} />}</Each>
        </SettingsGroup>
      </If>
      <If when={!!keyMethod() || (props.setupMode === 'key' && !state.ready())}>
        <SettingsGroup>
          <SettingsRow layout="stacked">
            <Text style={{ fontSize: 12, color: p().mutedForeground, marginBottom: 6 }}>{t('settings.providers.page.auth.apiKeyLabel')}</Text>
            <View class="flex-row items-center min-w-0" style={{ gap: 8 }}>
              <View class="flex-1 min-w-0 flex-row items-center" style={{ height: 32, borderRadius: 8, borderWidth: 0.5, borderColor: desktopGlassDividerColor(), backgroundColor: desktopGlassInsetFill(), paddingLeft: 10, paddingRight: 4, gap: 4 }}>
                <Input
                  testID="integration-api-key"
                  accessibilityLabel={t('settings.voice.page.field.apiKey')}
                  placeholder={t('settings.providers.page.auth.apiKeyPlaceholder')}
                  value={s.key()}
                  masked={!s.showKey()}
                  autoCapitalize="none"
                  autoCorrect={false}
                  disabled={state.ready() ? disabled() : !!props.disabled}
                  onChange={e => setS('key', e.value)}
                  style={{ flex: 1, fontSize: 12.5, color: p().foreground }}
                />
                <Button
                  accessibilityLabel={t('settings.providers.custom.toggleKey')}
                  disabled={disabled()}
                  onPress={() => setS('showKey', !s.showKey())}
                  style={{ ...desktopIconButtonStyle('ghost', 'sm'), width: 24, height: 24, borderRadius: 6 }}
                  hoverStyle={desktopIconButtonHoverStyle('ghost')}
                  activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                >
                  <Icon name={s.showKey() ? 'eye-off' : 'eye'} size={14} color={p().mutedForeground} />
                </Button>
              </View>
              <SettingsActionButton compact testID="integration-save-key" label={t('settings.providers.page.actions.saveKey')} disabled={!keyMethod() || !state.operation() || disabled() || !s.key().trim()} onPress={() => { void saveKey(); }} />
            </View>
          </SettingsRow>
          {formFields(keyMethod() || {})}
        </SettingsGroup>
      </If>
      <Each of={methods().filter(m => ['oauth', 'external', 'command'].includes(text(m.type)))} key={methodID}>{m => <SettingsGroup>
        <SettingsRow label={text(m().label) || text(m().name) || text(m().id)} description={text(m().description) || text(m().help)}>
          <SettingsActionButton compact testID={`integration-start-${methodID(m())}`} label={t('settings.providers.page.actions.connect')} disabled={disabled()} onPress={() => { void start(m()); }} />
        </SettingsRow>
        {formFields(m())}
      </SettingsGroup>}</Each>
      <If when={!!s.attempt()}><SettingsGroup label={t('settings.providers.page.auth.waiting')} description={text(s.attempt()?.instructions)} actions={<SettingsActionButton compact label={t('settings.common.actions.cancel')} disabled={state.busy()} onPress={() => { void state.perform(cancel); }} />}>
        <If when={!!s.attempt()?.userCode}><SettingsRow label={t('settings.providers.page.actions.copyCode')}><SettingsValue>{text(s.attempt()?.userCode)}</SettingsValue><SettingsActionButton compact label={t('settings.providers.page.actions.copy')} onPress={() => { void copy(text(s.attempt()?.userCode)); }} /></SettingsRow></If>
        <If when={!!s.attempt()?.url}><SettingsRow layout="stacked" separated={!!s.attempt()?.userCode} description={text(s.attempt()?.url)}><View class="flex-row flex-wrap gap-2">
          <SettingsActionButton compact label={t('settings.mcp.page.actions.openInBrowser')} onPress={() => { void state.perform(async () => { const url = text(s.attempt()?.url); if (!/^https?:\/\//i.test(url) || !(await openUrl(url)).opened) throw new Error(t('settings.providers.page.toast.oauthStartFailed')); }); }} />
          <SettingsActionButton compact label={t('settings.providers.page.actions.copy')} onPress={() => { void copy(text(s.attempt()?.url)); }} />
        </View></SettingsRow></If>
        <If when={s.attempt()?.mode === 'code'}><SettingsRow layout="stacked" separated={!!s.attempt()?.userCode || !!s.attempt()?.url} label={t('settings.mcp.page.auth.callbackInputPlaceholder')}>
          <View class="flex-row items-center min-w-0" style={{ gap: 8 }}>
            <View class="flex-1 min-w-0">
              <SettingsTextInput testID="integration-oauth-code" accessibilityLabel={t('settings.mcp.page.auth.callbackInputPlaceholder')} value={s.code()} fullWidth bordered inputStyle={{ textAlign: 'left' }} autoCapitalize="none" autoCorrect={false} disabled={state.busy()} onChange={n => setS('code', n)} />
            </View>
            <SettingsActionButton compact label={t('settings.mcp.page.actions.completeAuthorization')} disabled={state.busy() || !s.code().trim()} onPress={() => { void state.perform(async op => {
              const active = s.attempt(); if (!active) return;
              try { await op.transaction(attemptPath(active, '/complete'), 'POST', { code: settingsAuthorizationCode(s.code()) }); } catch { throw new Error(t('settings.providers.page.toast.oauthCompleteFailed')); }
              await succeeded(op);
            }); }} />
          </View>
        </SettingsRow></If>
      </SettingsGroup></If>
    </>;
  }

  return <>
    <SettingsFeedback state={state} />
    <If when={state.ready() && ((!methods().length && !props.hideEmptyAuthNotice) || envMethods().length > 0)}><SettingsGroup label={t('settings.providers.page.auth.title')}>
      <If when={!methods().length && !props.hideEmptyAuthNotice}><SettingsRow description={t('settings.providers.auth.noMethods')} /></If>
      <Each of={envMethods()}>{(m, i) => <SettingsRow label={t('settings.providers.auth.environment')} description={Array.isArray(m().names) ? (m().names as string[]).join('\n') : undefined} separated={i() > 0} />}</Each>
    </SettingsGroup></If>
    <If when={!!keyMethod()}><SettingsGroup label={t('settings.providers.page.auth.apiKeyLabel')} actions={<SettingsActionButton compact testID="integration-save-key" label={t('settings.providers.page.actions.saveKey')} disabled={disabled() || !s.key().trim()} onPress={() => { void saveKey(); }} />}>
      <SettingsRow layout="inline">
        <View class="flex-1 flex-row items-center min-w-0" style={{ gap: 6 }}>
          <View class="flex-1 min-w-0">
            <SettingsTextInput testID="integration-api-key" accessibilityLabel={t('settings.voice.page.field.apiKey')} placeholder={t('settings.providers.page.auth.apiKeyPlaceholder')} value={s.key()} masked={!s.showKey()} fullWidth inputStyle={{ textAlign: 'left' }} autoCapitalize="none" autoCorrect={false} disabled={disabled()} onChange={n => setS('key', n)} />
          </View>
          <Button
            class="size-9 shrink-0 items-center justify-center rounded-full active:bg-accent disabled:opacity-40"
            accessibilityLabel={t('settings.providers.custom.toggleKey')}
            disabled={disabled()}
            onPress={() => setS('showKey', !s.showKey())}
          >
            <Icon name={s.showKey() ? 'eye-off' : 'eye'} size={18} color={settingsPalette().secondaryLabel} />
          </Button>
        </View>
      </SettingsRow>
      {formFields(keyMethod() || {})}
    </SettingsGroup></If>
    <Each of={methods().filter(m => ['oauth', 'external', 'command'].includes(text(m.type)))} key={methodID}>{m => <SettingsGroup label={text(m().label) || text(m().name) || text(m().id)} description={text(m().description) || text(m().help)}>
      <SettingsRow><SettingsActionButton testID={`integration-start-${methodID(m())}`} label={t('settings.providers.page.actions.connect')} disabled={disabled()} onPress={() => { void start(m()); }} /></SettingsRow>
      {formFields(m())}
    </SettingsGroup>}</Each>
    <If when={!!s.attempt()}><SettingsGroup label={t('settings.providers.page.auth.waiting')} description={text(s.attempt()?.instructions)} actions={<SettingsActionButton label={t('settings.common.actions.cancel')} disabled={state.busy()} onPress={() => { void state.perform(cancel); }} />}>
      <If when={!!s.attempt()?.userCode}><SettingsRow label={t('settings.providers.page.actions.copyCode')}><SettingsValue>{text(s.attempt()?.userCode)}</SettingsValue><SettingsActionButton label={t('settings.providers.page.actions.copy')} onPress={() => { void copy(text(s.attempt()?.userCode)); }} /></SettingsRow></If>
      <If when={!!s.attempt()?.url}><SettingsRow layout="stacked" separated={!!s.attempt()?.userCode} description={text(s.attempt()?.url)}><View class="flex-row flex-wrap gap-2">
        <SettingsActionButton label={t('settings.mcp.page.actions.openInBrowser')} onPress={() => { void state.perform(async () => { const url = text(s.attempt()?.url); if (!/^https?:\/\//i.test(url) || !(await openUrl(url)).opened) throw new Error(t('settings.providers.page.toast.oauthStartFailed')); }); }} />
        <SettingsActionButton label={t('settings.providers.page.actions.copy')} onPress={() => { void copy(text(s.attempt()?.url)); }} />
      </View></SettingsRow></If>
      <If when={s.attempt()?.mode === 'code'}><SettingsRow layout="stacked" separated={!!s.attempt()?.userCode || !!s.attempt()?.url} label={t('settings.mcp.page.auth.callbackInputPlaceholder')}>
        <SettingsTextInput testID="integration-oauth-code" accessibilityLabel={t('settings.mcp.page.auth.callbackInputPlaceholder')} value={s.code()} fullWidth inputStyle={{ textAlign: 'left' }} autoCapitalize="none" autoCorrect={false} disabled={state.busy()} onChange={n => setS('code', n)} />
        <SettingsActionButton label={t('settings.mcp.page.actions.completeAuthorization')} disabled={state.busy() || !s.code().trim()} onPress={() => { void state.perform(async op => {
          const active = s.attempt(); if (!active) return;
          try { await op.transaction(attemptPath(active, '/complete'), 'POST', { code: settingsAuthorizationCode(s.code()) }); } catch { throw new Error(t('settings.providers.page.toast.oauthCompleteFailed')); }
          await succeeded(op);
        }); }} />
      </SettingsRow></If>
    </SettingsGroup></If>
  </>;
}
