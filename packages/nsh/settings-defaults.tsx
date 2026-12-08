import { Text, View, type ViewRef } from 'nsh';
import { Button } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { t } from './i18n';
import { record, text, type Row } from './model';
import type { SettingsRoute } from './settings';
import { modelLabel, modelVariants, type PickerModel } from './chat-models-helpers';
import { rankSettingsAgentSelectItems, rankSettingsModelSelectItems, readSettingsModels, settingsDefaultModelPatch, settingsDefaultVariantPatch, settingsModelValue, settingsSummaryDefaults, settingsSummaryPrompts, settingsVisibleAgents } from './settings-defaults-core';
import { createStore, SettingsConfirmButton, SettingsFeedback, SettingsGroup, SettingsRow, SettingsSelect, SettingsTextInput, settingsAction, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { settingsObject } from './settings-protocol';
import { SettingsTarget } from './settings-target';

const PROMPT_FIELDS = [
  { key: 'summaryCommitPrompt', id: 'summary-ai.commit-prompt', label: 'settings.yuri.defaults.summary.commitPrompt' },
  { key: 'summarySessionTitlePrompt', id: 'summary-ai.title-prompt', label: 'settings.yuri.defaults.summary.sessionTitlePrompt' },
] as const;

/** Defaults are Host-wide; only the Sessions catalogs carry the current directory. */
export function SettingsDefaults(props: SettingsRoute & { directory?: string; onReveal?: (node: ViewRef) => void }) {
  const summary = props.page === 'summary-ai', state = settingsPageLifetime(), directory = summary ? undefined : props.directory;
  const [s, setS] = createStore({ settings: {} as Row, models: [] as PickerModel[], agents: [] as Row[], catalogBusy: false, catalogReady: false, agentsReady: false, prompts: { ...settingsSummaryDefaults }, savedPrompts: { ...settingsSummaryDefaults } });
  const modelValue = () => summary ? (text(s.settings().summaryProviderID) && text(s.settings().summaryModelID) ? `${text(s.settings().summaryProviderID)}/${text(s.settings().summaryModelID)}` : '') : text(s.settings().defaultModel);
  const promptsDirty = () => Object.keys(settingsSummaryDefaults).some(k => s.prompts()[k as keyof typeof settingsSummaryDefaults] !== s.savedPrompts()[k as keyof typeof settingsSummaryDefaults]);

  async function loadCatalog(op: SettingsOperation | null = state.operation()) {
    if (!op?.current() || s.catalogBusy()) return;
    setS('catalogBusy', true);
    const [mRes, aRes] = await Promise.allSettled([
      op.request('/api/config/settings').then(settingsObject).then(p => readSettingsModels(op.request, p, directory)),
      summary ? Promise.resolve([]) : op.request(`/api/agent${directory ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : ''}`).then(settingsVisibleAgents),
    ]);
    if (!op.current()) return;
    // A failed catalog keeps its picker disabled; the page does not print a bare "unavailable" line.
    setS({ ...(mRes.status === 'fulfilled' ? { models: mRes.value, catalogReady: true } : {}), ...(aRes.status === 'fulfilled' ? { agents: aRes.value, agentsReady: true } : {}), catalogBusy: false });
  }
  async function load(op: SettingsOperation | null = state.operation()) {
    if (!op?.current()) return;
    await state.perform(async lane => {
      const value = settingsObject(await lane.request('/api/config/settings'));
      if (!lane.current()) return;
      const initial = promptsDirty() ? null : settingsSummaryPrompts(value);
      setS({ settings: value, ...(initial ? { prompts: initial, savedPrompts: initial } : {}) });
      state.ready.set(true);
    }, op);
    if (state.ready()) await loadCatalog(op);
  }
  void load();
  state.observeOperation(op => { setS('catalogBusy', false); if (op) void load(op); });

  const savePatch = (patch: Row, op: SettingsOperation | null = state.operation()) => !op?.current() ? Promise.resolve() : state.perform(async lane => {
    await lane.transaction('/api/config/settings', 'PUT', patch);
    if (lane.current()) { setS('settings', { ...s.settings(), ...patch }); state.notice.set(t('filesView.editor.saved')); }
  }, op);
  const busy = () => state.busy() || !state.ready();
  const withFallback = (items: { value: string; title: string }[], current: string) => current && !items.some(i => i.value === current) ? [...items, { value: current, title: current }] : items;
  const modelOptions = () => withFallback([{ value: '', title: t(summary ? 'settings.yuri.defaults.summary.providerModelDefault' : 'settings.agents.modelSelector.notSelected') }, ...s.models().map(e => ({ value: settingsModelValue(e), title: `${text(e.provider.name) || e.providerID} / ${modelLabel(e)}` }))], modelValue());
  const variants = () => { const sel = s.models().find(e => settingsModelValue(e) === modelValue()); return sel ? modelVariants(sel) : []; };
  const modelLabelText = () => t(summary ? 'settings.yuri.defaults.summary.providerModel' : 'settings.yuri.defaults.field.defaultModel');
  const defaultSummary = () => {
    const model = modelValue(), variant = text(s.settings().defaultVariant), agent = text(s.settings().defaultAgent);
    return `${t('settings.yuri.defaults.summaryPrefix')} ${model ? `${model}${variants().length ? ` (${variant || t('settings.yuri.defaults.option.defaultLowercase')})` : ''}` : t('settings.yuri.defaults.summaryOpenCodeDefault')}${agent ? ` / ${agent}` : ''}`;
  };
  const modelPicker = () => <SettingsSelect testID="settings-defaults-model" label={modelLabelText()} value={modelValue()} items={modelOptions()} searchable searchResults={(q, items) => rankSettingsModelSelectItems(q, items, s.models(), s.settings(), modelValue())} disabled={busy() || !s.catalogReady() || s.catalogBusy()} onChange={v => { void savePatch(settingsDefaultModelPatch(v, s.models(), summary)); }} />;
  const testConnection = () => { void state.perform(async op => { const r = record(await op.request('/api/small-model/test', 'POST', { mode: 'provider', providerID: text(s.settings().summaryProviderID), modelID: text(s.settings().summaryModelID) })); if (r.ok !== true) throw new Error(t('settings.yuri.defaults.summary.testError.provider', { code: text(r.code) || 'generation_failed' })); if (op.current()) state.notice.set(t('settings.yuri.defaults.summary.testConnectionOk')); }); };

  return <View class="gap-5">
    <SettingsFeedback state={state} />
    <If when={state.ready() && !summary}><SettingsGroup label={t('settings.yuri.defaults.title')} description={defaultSummary()}>
      <SettingsTarget id="sessions.default-model" target={props.target} onReveal={props.onReveal}><SettingsRow label={modelLabelText()}>{modelPicker()}</SettingsRow></SettingsTarget>
      <SettingsTarget id="sessions.default-thinking" target={props.target} onReveal={props.onReveal}><SettingsRow separated label={t('settings.yuri.defaults.field.defaultThinking')}>
        <SettingsSelect testID="settings-defaults-variant" label={t('settings.yuri.defaults.field.defaultThinking')} value={text(s.settings().defaultVariant)} items={withFallback([{ value: '', title: t('chat.modelControls.default') }, ...variants().map(v => ({ value: v, title: v }))], text(s.settings().defaultVariant))} disabled={busy() || !s.catalogReady() || s.catalogBusy() || (!variants().length && !text(s.settings().defaultVariant))} onChange={v => { void savePatch(settingsDefaultVariantPatch(modelValue(), v, s.models())); }} />
      </SettingsRow></SettingsTarget>
      <SettingsTarget id="sessions.default-agent" target={props.target} onReveal={props.onReveal}><SettingsRow separated label={t('settings.yuri.defaults.field.defaultAgent')}>
        <SettingsSelect testID="settings-defaults-agent" label={t('settings.yuri.defaults.field.defaultAgent')} value={text(s.settings().defaultAgent)} items={withFallback([{ value: '', title: t('chat.modelControls.default') }, ...s.agents().map(a => ({ value: text(a.name), title: text(a.name) }))], text(s.settings().defaultAgent))} searchable searchResults={(q, items) => rankSettingsAgentSelectItems(q, items, s.agents())} disabled={busy() || !s.agentsReady() || s.catalogBusy()} onChange={v => { if (!v || s.agents().some(a => a.name === v)) void savePatch({ defaultAgent: v }); }} />
      </SettingsRow></SettingsTarget>
    </SettingsGroup></If>
    <If when={state.ready() && summary}>
      <SettingsGroup description={t('settings.yuri.defaults.summary.description')}><SettingsTarget id="summary-ai.configuration" target={props.target} onReveal={props.onReveal}><SettingsRow label={modelLabelText()} layout="stacked"><View class="flex-row flex-wrap items-center justify-end gap-2">
        {modelPicker()}
        <SettingsTarget id="summary-ai.test-connection" target={props.target} onReveal={props.onReveal}><Button class={settingsAction} disabled={busy()} onPress={testConnection}><Text class="text-sm font-medium text-foreground">{t(state.busy() ? 'settings.yuri.defaults.summary.testingConnection' : 'settings.yuri.defaults.summary.testConnection')}</Text></Button></SettingsTarget>
      </View></SettingsRow></SettingsTarget></SettingsGroup>
      <SettingsGroup label={t('settings.yuri.defaults.summary.promptTitle')} actions={<SettingsConfirmButton testID="settings-summary-save-prompts" label={t('settings.yuri.defaults.summary.save')} disabled={busy() || !promptsDirty()} onPress={() => { void state.perform(async op => { const patch = { ...s.prompts() }; await op.transaction('/api/config/settings', 'PUT', patch); if (op.current()) { setS('savedPrompts', patch); state.notice.set(t('filesView.editor.saved')); } }); }} />}>
        <Each of={PROMPT_FIELDS}>{(f, i) => <SettingsTarget id={f().id} target={props.target} onReveal={props.onReveal}><SettingsRow separated={i() > 0} layout="stacked" label={t(f().label)}>
          <SettingsTextInput testID={`settings-basics-${f().key}`} accessibilityLabel={t(f().label)} multiline autoCapitalize="none" autoCorrect={false} inputStyle={{ fontFamily: nativeChatTextStyle('code').fontFamily }} disabled={busy()} value={s.prompts()[f().key]} onChange={v => setS('prompts', { ...s.prompts(), [f().key]: v })} />
          <View class="items-end"><Button class={settingsAction} disabled={busy()} onPress={() => setS('prompts', { ...s.prompts(), [f().key]: settingsSummaryDefaults[f().key] })}><Text class="text-sm font-medium text-foreground">{t('settings.common.actions.reset')}</Text></Button></View>
        </SettingsRow></SettingsTarget>}</Each>
      </SettingsGroup>
    </If>
  </View>;
}
