import { signal, Text, View, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { t } from './i18n';
import { record, text, type Row } from './model';
import type { SettingsRoute } from './settings';
import { modelLabel, modelVariants, type PickerModel } from './chat-models-helpers';
import { readSettingsModels, settingsDefaultModelPatch, settingsDefaultVariantPatch, settingsModelValue, settingsSummaryDefaults, settingsSummaryPrompts, settingsVisibleAgents } from './settings-defaults-core';
import { SettingsFeedback, SettingsGroup, SettingsRow, SettingsSelect, SettingsTextInput, settingsAction, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { settingsObject } from './settings-protocol';
import { SettingsTarget } from './settings-target';

/** Defaults are Host-wide; only the Sessions catalogs carry the current directory. */
export function SettingsDefaults(props: SettingsRoute & { directory?: string; onReveal?: (node: ViewRef) => void }) {
  const summary = props.page === 'summary-ai', state = settingsPageLifetime();

  const settings = signal<Row>({}), models = signal<PickerModel[]>([]), agents = signal<Row[]>([]);
  const catalogError = signal(''), catalogBusy = signal(false), catalogReady = signal(false), agentsReady = signal(false);
  const prompts = signal({ ...settingsSummaryDefaults }), savedPrompts = signal({ ...settingsSummaryDefaults });
  const modelValue = () => summary
    ? text(settings().summaryProviderID) && text(settings().summaryModelID) ? `${text(settings().summaryProviderID)}/${text(settings().summaryModelID)}` : ''
    : text(settings().defaultModel);
  const directory = summary ? undefined : props.directory;
  async function loadCatalog(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    if (catalogBusy() || !operation.current()) return;
    catalogBusy.set(true); catalogError.set('');
    const results = await Promise.allSettled([
      operation.request('/api/config/settings').then(settingsObject).then(preferences => readSettingsModels(operation.request, preferences, directory)),
      summary ? Promise.resolve([]) : operation.request(`/api/agent${directory ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : ''}`).then(settingsVisibleAgents),
    ]);
    if (!operation.current()) return;
    const errors: string[] = [];
    if (results[0].status === 'fulfilled') { models.set(results[0].value); catalogReady.set(true); }
    else errors.push(t('common.unavailable'));
    if (results[1].status === 'fulfilled') { agents.set(results[1].value); agentsReady.set(true); }
    else errors.push(t('common.unavailable'));
    catalogError.set(errors.join('\n')); catalogBusy.set(false);
  }
  async function load(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    await state.perform(async (operation) => {
      const value = settingsObject(await operation.request('/api/config/settings'));
      if (!operation.current()) return;
      settings.set(value);
      if (!promptsDirty()) { const initial = settingsSummaryPrompts(value); prompts.set(initial); savedPrompts.set(initial); }
      state.ready.set(true);
    }, operation);
    if (state.ready()) await loadCatalog(operation);
  }
  void load();
  state.observeOperation(operation => { catalogBusy.set(false); if (operation) void load(operation); });
  async function savePatch(patch: Row, operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    await state.perform(async (operation) => {
      await operation.transaction('/api/config/settings', 'PUT', patch);
      if (!operation.current()) return;
      settings.set({ ...settings(), ...patch });
      state.notice.set(t('filesView.editor.saved'));
    }, operation);
  }
  const busy = () => state.busy() || !state.ready();
  const modelOptions = () => [
    { value: '', title: t(summary ? 'settings.yuri.defaults.summary.providerModelDefault' : 'settings.agents.modelSelector.notSelected') },
    ...models().map(entry => ({ value: settingsModelValue(entry), title: `${text(entry.provider.name) || entry.providerID} / ${modelLabel(entry)}` })),
    ...(modelValue() && !models().some(entry => settingsModelValue(entry) === modelValue()) ? [{ value: modelValue(), title: `${modelValue()} · ${t('common.unavailable')}` }] : []),
  ];
  const variants = () => {
    const selected = models().find(entry => settingsModelValue(entry) === modelValue());
    return selected ? modelVariants(selected) : [];
  };
  const promptsDirty = () => Object.keys(settingsSummaryDefaults).some(key => prompts()[key as keyof typeof settingsSummaryDefaults] !== savedPrompts()[key as keyof typeof settingsSummaryDefaults]);
  const modelLabelText = () => t(summary ? 'settings.yuri.defaults.summary.providerModel' : 'settings.yuri.defaults.field.defaultModel');
  const defaultSummary = () => {
    const model = modelValue(), variant = text(settings().defaultVariant), agent = text(settings().defaultAgent);
    const modelDescription = model
      ? `${model}${variants().length ? ` (${variant || t('settings.yuri.defaults.option.defaultLowercase')})` : ''}`
      : t('settings.yuri.defaults.summaryOpenCodeDefault');
    return `${t('settings.yuri.defaults.summaryPrefix')} ${modelDescription}${agent ? ` / ${agent}` : ''}`;
  };
  const modelPicker = () => <SettingsSelect testID="settings-defaults-model" label={modelLabelText()} value={modelValue()} items={modelOptions()}
    searchable disabled={busy() || !catalogReady() || catalogBusy()} onChange={value => { void state.perform(async operation => {
      const patch = settingsDefaultModelPatch(value, models(), summary);
      await operation.transaction('/api/config/settings', 'PUT', patch);
      if (operation.current()) { settings.set({ ...settings(), ...patch }); state.notice.set(t('filesView.editor.saved')); }
    }); }} />;
  const chooseVariant = (value: string) => {
    void state.perform(async operation => {
      const patch = settingsDefaultVariantPatch(modelValue(), value, models());
      await operation.transaction('/api/config/settings', 'PUT', patch);
      if (operation.current()) { settings.set({ ...settings(), ...patch }); state.notice.set(t('filesView.editor.saved')); }
    });
  };
  const testConnection = () => {
    void state.perform(async operation => {
      const result = record(await operation.request('/api/small-model/test', 'POST', { mode: 'provider', providerID: text(settings().summaryProviderID), modelID: text(settings().summaryModelID) }));
      if (result.ok !== true) throw new Error(t('settings.yuri.defaults.summary.testError.provider', { code: text(result.code) || 'generation_failed' }));
      if (operation.current()) state.notice.set(t('settings.yuri.defaults.summary.testConnectionOk'));
    });
  };
  const refreshCatalog = () => <Button class={settingsAction} disabled={catalogBusy() || busy()} onPress={() => { void loadCatalog(); }}><Text class="text-foreground">{t('chat.questionDelegate.retry')}</Text></Button>;
  const promptFields = [
    { key: 'summaryCommitPrompt', id: 'summary-ai.commit-prompt', label: 'settings.yuri.defaults.summary.commitPrompt' },
    { key: 'summarySessionTitlePrompt', id: 'summary-ai.title-prompt', label: 'settings.yuri.defaults.summary.sessionTitlePrompt' },
  ] as const;
  return <View class="gap-5">
    <SettingsFeedback state={state} retry={!state.ready() ? () => { void load(); } : undefined} />
    <If when={!summary}><Text class="text-xs text-muted-foreground">{t('settings.gitIdentities.editor.field.host')} · {t('settings.yuri.visual.field.iosNativeUi')} · {t('common.unavailable')}</Text></If>
    <If when={!!catalogError()}><Text class="text-sm text-destructive">{catalogError()}</Text></If>
    <If when={state.ready() && !summary}>
      <SettingsGroup label={t('settings.yuri.defaults.title')} description={defaultSummary()} actions={refreshCatalog()}>
        <SettingsTarget id="sessions.default-model" target={props.target} onReveal={props.onReveal}>
          <SettingsRow label={modelLabelText()}>{modelPicker()}</SettingsRow>
        </SettingsTarget>
        <SettingsTarget id="sessions.default-thinking" target={props.target} onReveal={props.onReveal}>
          <SettingsRow separated label={t('settings.yuri.defaults.field.defaultThinking')}>
            <SettingsSelect testID="settings-defaults-variant" label={t('settings.yuri.defaults.field.defaultThinking')} value={text(settings().defaultVariant)}
              items={[{ value: '', title: t('chat.modelControls.default') }, ...variants().map(value => ({ value, title: value })), ...(text(settings().defaultVariant) && !variants().includes(text(settings().defaultVariant)) ? [{ value: text(settings().defaultVariant), title: `${text(settings().defaultVariant)} · ${t('common.unavailable')}` }] : [])]}
              disabled={busy() || !catalogReady() || catalogBusy() || (!variants().length && !text(settings().defaultVariant))} onChange={chooseVariant} />
          </SettingsRow>
        </SettingsTarget>
        <SettingsTarget id="sessions.default-agent" target={props.target} onReveal={props.onReveal}>
          <SettingsRow separated label={t('settings.yuri.defaults.field.defaultAgent')}>
            <SettingsSelect testID="settings-defaults-agent" label={t('settings.yuri.defaults.field.defaultAgent')} value={text(settings().defaultAgent)}
              items={[{ value: '', title: t('chat.modelControls.default') }, ...agents().map(agent => ({ value: text(agent.name), title: text(agent.name) })), ...(text(settings().defaultAgent) && !agents().some(agent => agent.name === settings().defaultAgent) ? [{ value: text(settings().defaultAgent), title: `${text(settings().defaultAgent)} · ${t('common.unavailable')}` }] : [])]}
              searchable disabled={busy() || !agentsReady() || catalogBusy()} onChange={value => { if (!value || agents().some(agent => agent.name === value)) void savePatch({ defaultAgent: value }); }} />
          </SettingsRow>
        </SettingsTarget>
      </SettingsGroup>
    </If>
    <If when={state.ready() && summary}>
      <SettingsGroup description={t('settings.yuri.defaults.summary.description')} actions={refreshCatalog()}>
        <SettingsTarget id="summary-ai.configuration" target={props.target} onReveal={props.onReveal}>
          <SettingsRow label={modelLabelText()} layout="stacked">
            <View class="flex-row flex-wrap items-center justify-end gap-2">
              {modelPicker()}
              <SettingsTarget id="summary-ai.test-connection" target={props.target} onReveal={props.onReveal}>
                <Button class={settingsAction} disabled={busy()} onPress={testConnection}><Text class="text-foreground">{t(state.busy() ? 'settings.yuri.defaults.summary.testingConnection' : 'settings.yuri.defaults.summary.testConnection')}</Text></Button>
              </SettingsTarget>
            </View>
          </SettingsRow>
        </SettingsTarget>
      </SettingsGroup>
      <SettingsGroup label={t('settings.yuri.defaults.summary.promptTitle')} actions={
        <Button testID="settings-summary-save-prompts" class={settingsAction} disabled={busy() || !promptsDirty()} onPress={() => { void state.perform(async operation => {
          const patch = { ...prompts() };
          await operation.transaction('/api/config/settings', 'PUT', patch);
          if (operation.current()) { savedPrompts.set(patch); state.notice.set(t('filesView.editor.saved')); }
        }); }}><Text class="text-foreground">{t('settings.yuri.defaults.summary.save')}</Text></Button>
      }>
        <Each of={promptFields}>{(field, index) => <SettingsTarget id={field().id} target={props.target} onReveal={props.onReveal}>
          <SettingsRow separated={index() > 0} layout="stacked" label={t(field().label)}>
            <SettingsTextInput testID={`settings-basics-${field().key}`} accessibilityLabel={t(field().label)} multiline
              autoCapitalize="none" autoCorrect={false} inputStyle={{ fontFamily: nativeChatTextStyle('code').fontFamily }}
              disabled={busy()} value={prompts()[field().key]} onChange={value => prompts.set({ ...prompts(), [field().key]: value })} />
            <View class="items-end"><Button class={settingsAction} disabled={busy()} onPress={() => prompts.set({ ...prompts(), [field().key]: settingsSummaryDefaults[field().key] })}><Text class="text-foreground">{t('settings.common.actions.reset')}</Text></Button></View>
          </SettingsRow>
        </SettingsTarget>}</Each>
      </SettingsGroup>
    </If>
  </View>;
}
