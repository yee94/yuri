import { cleanup, Clipboard, effect, lifecycle, openUrl, platform, Text, View } from 'nsh';
import { Button, Input } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { record, text, type Row } from './model';
import { confirmSettingsAction, createStore, createTimeout, SettingsActionButton, SettingsFeedback, SettingsGroup, SettingsRow, SettingsSpinner, SettingsTextInput, SettingsValue, settingsPageLifetime, settingsPalette, type SettingsOperation } from './settings-controls';
import { integrationPayload, integrationSettingsPath, providerStartupErrorKey, settingsAuthorizationCode, settingsRows } from './settings-protocol';
import { integrationForm, type IntegrationFormDraft, type IntegrationFormValue } from './settings-integration-form';
import { SettingsIntegrationFields } from './settings-integration-fields';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
  desktopPalette,
} from './desktop-theme';

function isLegacyIntegrationMethod(method: Row): boolean {
  const haystack = `${text(method.label)} ${text(method.name)} ${text(method.id)}`;
  return /\blegacy\b/i.test(haystack);
}

function integrationMethodIcon(method: Row): 'terminal' | 'external-link' | 'global' {
  const kind = text(method.type);
  if (kind === 'command') return 'terminal';
  if (kind === 'external') return 'external-link';
  return 'global';
}

function resolveAttemptDeviceCode(attempt: Row | null): string {
  if (!attempt) return '';
  const direct = text(attempt.userCode).trim();
  if (direct) return direct;
  const instructions = text(attempt.instructions);
  const match = /\b(?:enter\s+code|code)\s*[:：]\s*([A-Z0-9][A-Z0-9-]{3,19})\b/i.exec(instructions);
  return match?.[1]?.trim() || '';
}

/** Official integration transport. OAuth URLs and user-entered secrets live only in this page. */
export function SettingsIntegration(props: { integrationID: string; directory?: string; disabled?: boolean; hideEmptyAuthNotice?: boolean; setupMode?: 'key' | 'oauth'; onSetupOpenCode?: () => void; onSaved?: () => void }) {
  const state = settingsPageLifetime(), pollTimer = createTimeout(), expiryTimer = createTimeout(), copyTimer = createTimeout();
  const [s, setS] = createStore({
    info: {} as Row,
    key: '',
    showKey: false,
    showMore: false,
    attempt: null as Row | null,
    code: '',
    answers: {} as Record<string, IntegrationFormDraft>,
    showErrors: {} as Record<string, boolean>,
    startingMethodId: '',
    copied: '' as '' | 'code' | 'url',
    keyFocused: false,
    codeFocused: false,
  });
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
  cleanup(() => { clearTimers(); copyTimer.clear(); setS({ key: '', code: '', answers: {}, attempt: null, startingMethodId: '', copied: '' }); });

  const start = (method: Row, operation: SettingsOperation | null = state.operation()) => !operation?.current() || disabled() ? Promise.resolve() : state.perform(async op => {
    const answer = formAnswer(method);
    if (method.type === 'command' && !(await confirmSettingsAction({ title: text(method.label) || t('settings.providers.page.actions.connect'), description: Array.isArray(method.command) ? method.command.map(String).join(' ') : '', confirmLabel: t('settings.providers.page.actions.connect'), confirmId: 'connect', destructive: false, current: op.current }))) return;
    const kind = method.type === 'command' ? 'command' : method.type === 'external' ? 'external' : 'oauth';
    setS('startingMethodId', methodID(method));
    let response: Row;
    try { response = await op.transaction(path(`/connect/${kind}`), 'POST', { methodID: method.id, ...(kind === 'command' ? {} : { answer }) }); }
    catch { throw new Error(t('settings.providers.page.toast.oauthStartFailed')); }
    finally { if (op.current()) setS('startingMethodId', ''); }
    if (kind === 'external') { await succeeded(op); return; }
    const result = integrationPayload(response);
    if (!text(result.attemptID) || (kind === 'oauth' && !['auto', 'code'].includes(text(result.mode)))) throw new Error(t('settings.providers.page.toast.oauthStartFailed'));
    attemptOp = op;
    setS('attempt', { ...result, kind, methodLabel: text(method.label) || text(method.name) || text(method.id) });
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
  const copy = async (val: string, kind: 'code' | 'url' = 'url', op: SettingsOperation | null = state.operation()) => {
    if (!op?.current()) return;
    try {
      await Clipboard.writeText(val);
      if (!op.current()) return;
      setS('copied', kind);
      copyTimer.schedule(() => setS('copied', ''), 1800);
    } catch {
      if (op.current()) state.error.set(t(kind === 'code' ? 'settings.providers.page.toast.deviceCodeCopyFailed' : 'settings.providers.page.toast.oauthLinkCopyFailed'));
    }
  };
  void reload(); state.observeOperation(op => { clearTimers(); polling = null; if (op) void reload(op); });
  const envMethods = () => methods().filter(m => m.type === 'env');
  const envNames = () => {
    const seen = new Set<string>();
    const names: string[] = [];
    for (const m of envMethods()) {
      if (!Array.isArray(m.names)) continue;
      for (const raw of m.names) {
        const name = text(raw).trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        names.push(name);
      }
    }
    return names;
  };
  const actionMethods = () => methods().filter(m => ['oauth', 'external', 'command'].includes(text(m.type)));
  const primaryActionMethods = () => {
    const all = actionMethods();
    const modern = all.filter(m => !isLegacyIntegrationMethod(m));
    return modern.length > 0 ? modern : all;
  };
  const legacyActionMethods = () => {
    const all = actionMethods();
    const modern = all.filter(m => !isLegacyIntegrationMethod(m));
    return modern.length > 0 ? all.filter(isLegacyIntegrationMethod) : [];
  };
  const attemptDeviceCode = () => resolveAttemptDeviceCode(s.attempt());
  const attemptInstructions = () => {
    const raw = text(s.attempt()?.instructions).trim();
    const code = attemptDeviceCode();
    if (!raw) return '';
    if (code && !text(s.attempt()?.userCode).trim()) {
      const stripped = raw.replace(new RegExp(`\\b(?:enter\\s+code|code)\\s*[:：]\\s*${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'), '').trim();
      return stripped;
    }
    return raw;
  };
  const isDesktop = () => { try { return platform?.desktop === true; } catch { return false; } };

  if (isDesktop()) {
    const p = () => desktopPalette();
    const accent = () => p().info || p().primary;
    const cardStyle = () => ({
      borderRadius: 12,
      borderWidth: 0.5,
      borderColor: desktopGlassDividerColor(),
      backgroundColor: desktopGlassInsetFill(),
      overflow: 'hidden' as const,
    });
    const completeCode = () => {
      void state.perform(async op => {
        const active = s.attempt(); if (!active) return;
        try { await op.transaction(attemptPath(active, '/complete'), 'POST', { code: settingsAuthorizationCode(s.code()) }); }
        catch { throw new Error(t('settings.providers.page.toast.oauthCompleteFailed')); }
        await succeeded(op);
      });
    };
    const openAttemptUrl = () => {
      void state.perform(async () => {
        const url = text(s.attempt()?.url);
        if (!/^https?:\/\//i.test(url) || !(await openUrl(url)).opened) throw new Error(t('settings.providers.page.toast.oauthStartFailed'));
      });
    };
    const renderDesktopActionRow = (m: () => Row, index: () => number, secondary: boolean) => {
      const title = () => text(m().label) || text(m().name) || text(m().id);
      const description = () => text(m().description) || text(m().help);
      const rowDisabled = () => disabled();
      const starting = () => s.startingMethodId() === methodID(m());
      return (
        <View
          style={{
            borderTopWidth: index() > 0 ? 0.5 : 0,
            borderTopColor: desktopGlassDividerColor(),
          }}
        >
          <View
            class="flex-row items-center min-w-0"
            style={{
              paddingHorizontal: 13,
              paddingVertical: secondary ? 10 : 12,
              gap: 11,
            }}
          >
            <View
              accessible={false}
              style={{
                width: secondary ? 28 : 30,
                height: secondary ? 28 : 30,
                borderRadius: secondary ? 8 : 9,
                backgroundColor: secondary
                  ? desktopColorWithAlpha(p().foreground, p().dark ? 0.06 : 0.045)
                  : desktopColorWithAlpha(accent(), p().dark ? 0.16 : 0.10),
                borderWidth: 0.5,
                borderColor: secondary
                  ? desktopGlassDividerColor()
                  : desktopColorWithAlpha(accent(), p().dark ? 0.30 : 0.22),
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <Icon
                name={integrationMethodIcon(m())}
                size={secondary ? 14 : 15}
                color={secondary ? p().mutedForeground : accent()}
              />
            </View>
            <View class="flex-1 min-w-0" style={{ gap: 2 }}>
              <Text
                style={{
                  fontSize: secondary ? 12.5 : 13.5,
                  fontWeight: secondary ? '500' : '600',
                  color: secondary ? desktopColorWithAlpha(p().foreground, 0.88) : p().foreground,
                  numberOfLines: 1,
                  textOverflow: 'ellipsis',
                }}
              >
                {title()}
              </Text>
              <If when={Boolean(description())}>
                <Text
                  style={{
                    fontSize: 11.5,
                    lineHeight: 16,
                    color: p().mutedForeground,
                  }}
                >
                  {description()}
                </Text>
              </If>
            </View>
            <Button
              testID={`integration-start-${methodID(m())}`}
              disabled={rowDisabled()}
              onPress={() => { void start(m()); }}
              style={{
                ...desktopButtonStyle(secondary ? 'secondary' : 'solid', 'sm'),
                height: secondary ? 28 : 30,
                paddingHorizontal: secondary ? 10 : 12,
                gap: 5,
                opacity: rowDisabled() ? 0.42 : 1,
                flexShrink: 0,
              }}
              hoverStyle={rowDisabled() ? undefined : desktopButtonHoverStyle(secondary ? 'secondary' : 'solid')}
              activeStyle={rowDisabled() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
            >
              <If when={starting()}>
                <SettingsSpinner size={12} color={p().foreground} />
              </If>
              <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                {t(starting() ? 'settings.mcp.page.actions.starting' : 'settings.providers.page.actions.connect')}
              </Text>
              <If when={!secondary && !starting()}>
                <Icon name="arrow-right-s" size={13} color={p().mutedForeground} />
              </If>
            </Button>
          </View>
          <If when={fields(m()).length > 0}>
            <View style={{ borderTopWidth: 0.5, borderTopColor: desktopGlassDividerColor() }}>
              {formFields(m())}
            </View>
          </If>
        </View>
      );
    };

    return (
      <View style={{ gap: 12 }}>
        <If when={!!props.setupMode} else={
          <>
            <If when={!state.ready() && state.busy()}>
              <View
                class="flex-row items-center"
                style={{
                  gap: 8,
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  borderRadius: 10,
                  borderWidth: 0.5,
                  borderColor: desktopGlassDividerColor(),
                  backgroundColor: desktopGlassInsetFill(),
                }}
              >
                <SettingsSpinner size={14} color={accent()} />
                <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
                  {t('settings.providers.page.auth.loadingMethods')}
                </Text>
              </View>
            </If>
            <If when={!!state.error()}>
              <View
                role="alert"
                class="flex-row items-center min-w-0"
                style={{
                  gap: 8,
                  paddingHorizontal: 12,
                  paddingVertical: 9,
                  borderRadius: 10,
                  borderWidth: 0.5,
                  borderColor: desktopColorWithAlpha(p().error, p().dark ? 0.36 : 0.28),
                  backgroundColor: desktopColorWithAlpha(p().error, p().dark ? 0.14 : 0.08),
                }}
              >
                <Icon name="error-warning" size={14} color={p().error} />
                <Text style={{ flex: 1, fontSize: 12, lineHeight: 17, color: p().error }}>{state.error()}</Text>
                <If when={!state.ready() && !!state.operation()}>
                  <SettingsActionButton compact testID="integration-retry" label={t('settings.providers.quota.retry')} disabled={state.busy()} onPress={() => { void reload(); }} />
                </If>
              </View>
            </If>
            <If when={!!state.notice() && !state.error()}>
              <View
                class="flex-row items-center min-w-0"
                style={{
                  gap: 8,
                  paddingHorizontal: 12,
                  paddingVertical: 9,
                  borderRadius: 10,
                  borderWidth: 0.5,
                  borderColor: desktopColorWithAlpha(p().success, p().dark ? 0.34 : 0.26),
                  backgroundColor: desktopColorWithAlpha(p().success, p().dark ? 0.12 : 0.08),
                }}
              >
                <Icon name="check" size={14} color={p().success} />
                <Text style={{ flex: 1, fontSize: 12, lineHeight: 17, color: p().success }}>{state.notice()}</Text>
              </View>
            </If>
          </>
        }>
          <If when={!state.ready() && state.busy()}>
            <View class="flex-row items-center" style={{ gap: 8 }}>
              <SettingsSpinner size={13} color={accent()} />
              <Text style={{ fontSize: 12, color: p().mutedForeground }}>{t('common.loading')}</Text>
            </View>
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

        {/* Focused active authorization attempt (Magpie .signing step — replaces method picker to eliminate hunting) */}
        <If
          when={!!s.attempt()}
          else={
            <>
              <If when={state.ready() && !methods().length}>
                <View style={{ ...cardStyle(), paddingHorizontal: 13, paddingVertical: 11 }}>
                  <Text style={{ fontSize: 12.5, color: p().mutedForeground }}>
                    {t('settings.providers.auth.noMethods')}
                  </Text>
                </View>
              </If>

              {/* Primary account / OAuth / CLI methods */}
              <If when={primaryActionMethods().length > 0}>
                <View style={cardStyle()}>
                  <Each of={primaryActionMethods()} key={methodID}>
                    {(m, i) => renderDesktopActionRow(m, i, false)}
                  </Each>
                </View>
              </If>

              {/* API Key card */}
              <If when={!!keyMethod() || (props.setupMode === 'key' && !state.ready())}>
                <View style={cardStyle()}>
                  <View style={{ padding: 13, gap: 9 }}>
                    <View class="flex-row items-center" style={{ gap: 7 }}>
                      <View
                        accessible={false}
                        style={{
                          width: 22,
                          height: 22,
                          borderRadius: 6,
                          backgroundColor: desktopColorWithAlpha(p().warning, p().dark ? 0.16 : 0.12),
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Icon name="key" size={12} color={p().warning} />
                      </View>
                      <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                        {t('settings.providers.page.auth.apiKeyLabel')}
                      </Text>
                    </View>
                    <View class="flex-row items-center min-w-0" style={{ gap: 8 }}>
                      <View
                        class="flex-1 min-w-0 flex-row items-center"
                        style={{
                          height: 34,
                          borderRadius: 9,
                          borderWidth: s.keyFocused() ? 1 : 0.5,
                          borderColor: s.keyFocused() ? accent() : desktopGlassDividerColor(),
                          backgroundColor: p().dark ? 'rgba(0, 0, 0, 0.28)' : p().background,
                          paddingLeft: 10,
                          paddingRight: 4,
                          gap: 4,
                        }}
                      >
                        <Input
                          testID="integration-api-key"
                          accessibilityLabel={t('settings.voice.page.field.apiKey')}
                          placeholder={t('settings.providers.page.auth.apiKeyPlaceholder')}
                          value={s.key()}
                          masked={!s.showKey()}
                          autoCapitalize="none"
                          autoCorrect={false}
                          disabled={state.ready() ? disabled() : !!props.disabled}
                          onFocus={() => setS('keyFocused', true)}
                          onBlur={() => setS('keyFocused', false)}
                          onSubmit={() => { void saveKey(); }}
                          onChange={e => setS('key', e.value)}
                          style={{ flex: 1, fontSize: 12.5, fontFamily: 'monospace', color: p().foreground }}
                        />
                        <Button
                          accessibilityLabel={t('settings.providers.custom.toggleKey')}
                          disabled={disabled()}
                          onPress={() => setS('showKey', !s.showKey())}
                          style={{ ...desktopIconButtonStyle('ghost', 'sm'), width: 26, height: 26, borderRadius: 6 }}
                          hoverStyle={desktopIconButtonHoverStyle('ghost')}
                          activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                        >
                          <Icon name={s.showKey() ? 'eye-off' : 'eye'} size={14} color={p().mutedForeground} />
                        </Button>
                      </View>
                      <Button
                        testID="integration-save-key"
                        disabled={!keyMethod() || !state.operation() || disabled() || !s.key().trim()}
                        onPress={() => { void saveKey(); }}
                        style={{
                          ...desktopButtonStyle('solid', 'sm'),
                          height: 34,
                          paddingHorizontal: 13,
                          opacity: !keyMethod() || !state.operation() || disabled() || !s.key().trim() ? 0.42 : 1,
                          flexShrink: 0,
                        }}
                        hoverStyle={!keyMethod() || !state.operation() || disabled() || !s.key().trim() ? undefined : desktopButtonHoverStyle('solid')}
                        activeStyle={!keyMethod() || !state.operation() || disabled() || !s.key().trim() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                      >
                        <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                          {t('settings.providers.page.actions.saveKey')}
                        </Text>
                      </Button>
                    </View>
                    <If when={!props.setupMode}>
                      <Text style={{ fontSize: 11.5, lineHeight: 16, color: p().mutedForeground }}>
                        {t('settings.providers.page.auth.apiKeyTooltip')}
                      </Text>
                    </If>
                  </View>
                  <If when={fields(keyMethod() || {}).length > 0}>
                    <View style={{ borderTopWidth: 0.5, borderTopColor: desktopGlassDividerColor() }}>
                      {formFields(keyMethod() || {})}
                    </View>
                  </If>
                </View>
              </If>

              {/* Collapsible legacy / secondary methods */}
              <If when={legacyActionMethods().length > 0}>
                <View style={{ gap: 6 }}>
                  <Button
                    testID="integration-more-methods"
                    onPress={() => setS('showMore', !s.showMore())}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      paddingHorizontal: 6,
                      paddingVertical: 5,
                      borderRadius: 8,
                    }}
                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                    activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                  >
                    <View class="flex-row items-center" style={{ gap: 7 }}>
                      <Text style={{ fontSize: 12, fontWeight: '500', color: p().mutedForeground }}>
                        {t('mobile.connect.welcome.moreOptions')}
                      </Text>
                      <View
                        style={{
                          paddingHorizontal: 6,
                          paddingVertical: 1,
                          borderRadius: 999,
                          backgroundColor: desktopGlassInsetFill(),
                          borderWidth: 0.5,
                          borderColor: desktopGlassDividerColor(),
                        }}
                      >
                        <Text style={{ fontSize: 10.5, fontWeight: '500', color: p().mutedForeground }}>
                          {String(legacyActionMethods().length)}
                        </Text>
                      </View>
                    </View>
                    <Icon name={s.showMore() ? 'arrow-up-s' : 'arrow-down-s'} size={14} color={p().mutedForeground} />
                  </Button>

                  <If when={s.showMore()}>
                    <View style={cardStyle()}>
                      <Each of={legacyActionMethods()} key={methodID}>
                        {(m, i) => renderDesktopActionRow(m, i, true)}
                      </Each>
                    </View>
                  </If>
                </View>
              </If>

              {/* Subtle accented environment variable footnote */}
              <If when={state.ready() && envNames().length > 0}>
                <View
                  testID="integration-env-vars"
                  class="flex-row flex-wrap items-center"
                  style={{
                    gap: 7,
                    paddingHorizontal: 12,
                    paddingVertical: 9,
                    borderRadius: 10,
                    borderWidth: 0.5,
                    borderColor: desktopColorWithAlpha(accent(), p().dark ? 0.22 : 0.16),
                    backgroundColor: desktopColorWithAlpha(accent(), p().dark ? 0.07 : 0.045),
                  }}
                >
                  <Icon name="terminal" size={13} color={accent()} />
                  <Text style={{ fontSize: 11.5, fontWeight: '500', color: p().mutedForeground }}>
                    {t('settings.providers.auth.environment')}
                  </Text>
                  <Each of={envNames()} key={name => name}>
                    {name => (
                      <View
                        style={{
                          paddingHorizontal: 6,
                          paddingVertical: 2,
                          borderRadius: 5,
                          borderWidth: 0.5,
                          borderColor: desktopGlassDividerColor(),
                          backgroundColor: p().dark ? 'rgba(0, 0, 0, 0.24)' : p().background,
                        }}
                      >
                        <Text style={{ fontSize: 11, fontFamily: 'monospace', color: p().foreground }}>
                          {name()}
                        </Text>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </>
          }
        >
          <View
            testID="integration-active-attempt"
            style={{
              borderRadius: 12,
              borderWidth: 1,
              borderColor: desktopColorWithAlpha(accent(), p().dark ? 0.38 : 0.28),
              backgroundColor: desktopColorWithAlpha(accent(), p().dark ? 0.08 : 0.045),
              overflow: 'hidden',
            }}
          >
            <View
              class="flex-row items-center justify-between"
              style={{
                paddingHorizontal: 14,
                paddingVertical: 11,
                gap: 10,
                backgroundColor: desktopColorWithAlpha(accent(), p().dark ? 0.11 : 0.07),
                borderBottomWidth: 0.5,
                borderBottomColor: desktopColorWithAlpha(accent(), p().dark ? 0.24 : 0.16),
              }}
            >
              <View class="flex-row items-center min-w-0" style={{ gap: 10, flex: 1 }}>
                <View
                  accessible={false}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 14,
                    backgroundColor: desktopColorWithAlpha(accent(), p().dark ? 0.18 : 0.12),
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <SettingsSpinner size={14} color={accent()} />
                </View>
                <View class="flex-1 min-w-0" style={{ gap: 1 }}>
                  <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                    {text(s.attempt()?.methodLabel) || t('settings.providers.page.auth.waiting')}
                  </Text>
                  <Text style={{ fontSize: 11.5, fontWeight: '500', color: accent() }}>
                    {t('settings.providers.page.auth.waiting')}
                  </Text>
                </View>
              </View>
              <Button
                testID="integration-attempt-cancel"
                disabled={state.busy()}
                onPress={() => { void state.perform(cancel); }}
                style={{ ...desktopButtonStyle('ghost', 'sm'), height: 26, paddingHorizontal: 8, opacity: state.busy() ? 0.42 : 1 }}
                hoverStyle={state.busy() ? undefined : desktopButtonHoverStyle('ghost')}
                activeStyle={state.busy() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
              >
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().mutedForeground }}>
                  {t('settings.common.actions.cancel')}
                </Text>
              </Button>
            </View>

            <View style={{ padding: 14, gap: 12 }}>
              <If when={Boolean(attemptInstructions()) || s.attempt()?.mode === 'auto'}>
                <Text style={{ fontSize: 12.5, lineHeight: 18, color: p().mutedForeground }}>
                  {attemptInstructions() || t('settings.mcp.page.auth.waitingForOpenCode')}
                </Text>
              </If>

              <If when={!!attemptDeviceCode()}>
                <View
                  testID="integration-device-code"
                  class="flex-row items-center justify-between"
                  style={{
                    paddingHorizontal: 14,
                    paddingVertical: 11,
                    borderRadius: 10,
                    borderWidth: 0.5,
                    borderColor: desktopGlassDividerColor(),
                    backgroundColor: p().dark ? 'rgba(0, 0, 0, 0.28)' : p().background,
                    gap: 12,
                  }}
                >
                  <Text style={{ fontSize: 19, fontWeight: '700', fontFamily: 'monospace', color: p().foreground, letterSpacing: 2.5 }}>
                    {attemptDeviceCode()}
                  </Text>
                  <Button
                    testID="integration-copy-code"
                    onPress={() => { void copy(attemptDeviceCode(), 'code'); }}
                    style={{ ...desktopButtonStyle('secondary', 'sm'), height: 28, paddingHorizontal: 10, gap: 5 }}
                    hoverStyle={desktopButtonHoverStyle('secondary')}
                    activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                  >
                    <Icon
                      name={s.copied() === 'code' ? 'check' : 'file-copy'}
                      size={12.5}
                      color={s.copied() === 'code' ? p().success : p().foreground}
                    />
                    <Text style={{ fontSize: 12, fontWeight: '500', color: s.copied() === 'code' ? p().success : p().foreground }}>
                      {t('settings.providers.page.actions.copyCode')}
                    </Text>
                  </Button>
                </View>
              </If>

              <If when={!!s.attempt()?.url}>
                <View style={{ gap: 8 }}>
                  <View
                    class="flex-row items-center min-w-0"
                    style={{
                      height: 32,
                      borderRadius: 8,
                      borderWidth: 0.5,
                      borderColor: desktopGlassDividerColor(),
                      backgroundColor: p().dark ? 'rgba(0, 0, 0, 0.24)' : p().background,
                      paddingLeft: 10,
                      paddingRight: 4,
                      gap: 6,
                    }}
                  >
                    <Text style={{ flex: 1, fontSize: 11.5, fontFamily: 'monospace', color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                      {text(s.attempt()?.url)}
                    </Text>
                    <Button
                      testID="integration-copy-url"
                      accessibilityLabel={t('settings.mcp.page.actions.copyLink')}
                      onPress={() => { void copy(text(s.attempt()?.url), 'url'); }}
                      style={{ ...desktopButtonStyle('ghost', 'sm'), height: 24, paddingHorizontal: 7, gap: 4 }}
                      hoverStyle={desktopButtonHoverStyle('ghost')}
                      activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                    >
                      <Icon
                        name={s.copied() === 'url' ? 'check' : 'file-copy'}
                        size={12}
                        color={s.copied() === 'url' ? p().success : p().mutedForeground}
                      />
                      <Text style={{ fontSize: 11.5, fontWeight: '500', color: s.copied() === 'url' ? p().success : p().foreground }}>
                        {t('settings.providers.page.actions.copy')}
                      </Text>
                    </Button>
                  </View>
                  <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
                    <Button
                      testID="integration-open-url"
                      onPress={openAttemptUrl}
                      style={{ ...desktopButtonStyle('solid', 'sm'), height: 32, paddingHorizontal: 13, gap: 6 }}
                      hoverStyle={desktopButtonHoverStyle('solid')}
                      activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                    >
                      <Icon name="external-link" size={13} color={p().foreground} />
                      <Text style={{ fontSize: 12.5, fontWeight: '500', color: p().foreground }}>
                        {t('settings.mcp.page.actions.openInBrowser')}
                      </Text>
                    </Button>
                  </View>
                </View>
              </If>

              <If when={s.attempt()?.mode === 'code'}>
                  <View
                    style={{
                      gap: 6,
                      paddingTop: attemptDeviceCode() || s.attempt()?.url ? 10 : 0,
                      borderTopWidth: attemptDeviceCode() || s.attempt()?.url ? 0.5 : 0,
                      borderTopColor: desktopColorWithAlpha(accent(), p().dark ? 0.22 : 0.16),
                    }}
                  >
                  <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                    {t('settings.mcp.page.auth.callbackInputPlaceholder')}
                  </Text>
                  <View class="flex-row items-center min-w-0" style={{ gap: 8 }}>
                    <View
                      class="flex-1 min-w-0 flex-row items-center"
                      style={{
                        height: 34,
                        borderRadius: 9,
                        borderWidth: s.codeFocused() ? 1 : 0.5,
                        borderColor: s.codeFocused() ? accent() : desktopGlassDividerColor(),
                        backgroundColor: p().dark ? 'rgba(0, 0, 0, 0.28)' : p().background,
                        paddingHorizontal: 10,
                      }}
                    >
                      <Input
                        testID="integration-oauth-code"
                        accessibilityLabel={t('settings.mcp.page.auth.callbackInputPlaceholder')}
                        placeholder={t('settings.providers.page.auth.pasteAuthorizationCodePlaceholder')}
                        value={s.code()}
                        autoCapitalize="none"
                        autoCorrect={false}
                        disabled={state.busy()}
                        onFocus={() => setS('codeFocused', true)}
                        onBlur={() => setS('codeFocused', false)}
                        onSubmit={() => { if (!state.busy() && s.code().trim()) completeCode(); }}
                        onChange={e => setS('code', e.value)}
                        style={{ flex: 1, fontSize: 12.5, fontFamily: 'monospace', color: p().foreground }}
                      />
                    </View>
                    <Button
                      testID="integration-complete-code"
                      disabled={state.busy() || !s.code().trim()}
                      onPress={completeCode}
                      style={{
                        ...desktopButtonStyle('solid', 'sm'),
                        height: 34,
                        paddingHorizontal: 13,
                        opacity: state.busy() || !s.code().trim() ? 0.42 : 1,
                      }}
                      hoverStyle={state.busy() || !s.code().trim() ? undefined : desktopButtonHoverStyle('solid')}
                      activeStyle={state.busy() || !s.code().trim() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                    >
                      <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                        {t('settings.mcp.page.actions.completeAuthorization')}
                      </Text>
                    </Button>
                  </View>
                </View>
              </If>
            </View>
          </View>
        </If>
      </View>
    );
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
      <If when={!!attemptDeviceCode()}><SettingsRow label={t('settings.providers.page.actions.copyCode')}><SettingsValue>{attemptDeviceCode()}</SettingsValue><SettingsActionButton label={t('settings.providers.page.actions.copy')} onPress={() => { void copy(attemptDeviceCode(), 'code'); }} /></SettingsRow></If>
      <If when={!!s.attempt()?.url}><SettingsRow layout="stacked" separated={!!attemptDeviceCode()} description={text(s.attempt()?.url)}><View class="flex-row flex-wrap gap-2">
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
