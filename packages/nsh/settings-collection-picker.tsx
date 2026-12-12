import { FeaturesModelPicker } from './features-model-picker';
import { parseModelIdentifier } from '../ui/src/lib/modelIdentifier';
import { t } from './i18n';
import { text, type Row } from './model';
import { SettingsFeedback, SettingsRow, SettingsSelect, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { readSettingsCollection, scopedSettingsPath, settingsObject, settingsRows } from './settings-protocol';
import { createStore } from './kit';

/** The existing composable picker owns preferences/presentation, never feature editor state. */
export function SettingsCollectionPicker(props: { value: string; directory?: string; disabled: boolean; agent?: boolean; separated?: boolean; current: () => boolean; onChange: (value: string) => void }) {
  const state = settingsPageLifetime(props.current);
  const [s, setS] = createStore({ providers: [] as Row[], agents: [] as Row[], partial: false });
  const load = (op: SettingsOperation | null = state.operation()) => op?.current() ? state.perform(async lane => {
    if (props.agent) { const next = await readSettingsCollection(lane.request, 'agents', props.directory); if (lane.current()) setS('agents', next); }
    else {
      const next = settingsObject(await lane.request(scopedSettingsPath('/api/config/catalog/providers', props.directory)));
      if (next.schemaVersion !== 1) throw new Error(t('assistants.state.invalidConfiguration'));
      if (lane.current()) setS({ providers: settingsRows(next.providers), partial: next.partial === true || next.complete === false });
    }
    if (lane.current()) state.ready.set(true);
  }, op) : Promise.resolve();
  void load(); state.observeOperation(op => { if (op) void load(op); });
  const selected = () => { const v = parseModelIdentifier(props.value); return { providerID: v?.providerId || '', modelID: v?.modelId || '', variant: v?.variant || '' }; };
  const label = t(props.agent ? 'settings.commands.page.field.overrideAgent' : 'settings.agents.page.field.overrideModel');
  return <SettingsRow label={label} separated={props.separated} footer={<If when={props.agent && !!state.error()}><SettingsFeedback state={state} /></If>}>
    <If when={props.agent}><SettingsSelect label={label} searchable value={props.value} disabled={props.disabled || !state.ready()} items={[{ value: '', title: t('settings.agents.modelSelector.notSelected') }, ...s.agents().map(r => ({ value: text(r.name), title: text(r.displayName) || text(r.name) }))]} onChange={props.onChange} /></If>
    <If when={!props.agent}><FeaturesModelPicker providers={s.providers()} directory={props.directory} selected={selected()} disabled={props.disabled} loading={state.busy()} error={state.error()} partial={s.partial()} current={props.current} request={(...args) => { const lane = state.operation(); return lane?.current() ? lane.request(...args) : Promise.reject(new Error('Runtime changed')); }} reload={() => { void load(); }} onChange={next => props.onChange(next.providerID && next.modelID ? `${next.providerID}/${next.modelID}${next.variant ? `#${next.variant}` : ''}` : '')} /></If>
  </SettingsRow>;
}
