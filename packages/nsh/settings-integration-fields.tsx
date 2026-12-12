import { unique } from 'radashi';
import { openUrl, Text } from 'nsh';
import { t } from './i18n';
import { text, type Row } from './model';
import { SettingsActionButton, SettingsInputRow, SettingsRow, SettingsSelectRow, SettingsToggleRow } from './settings-controls';
import { integrationForm, type IntegrationFormDraft, type IntegrationFormValue } from './settings-integration-form';

export function SettingsIntegrationFields(props: { fields: Row[]; draft: IntegrationFormDraft; disabled: boolean; showErrors: boolean; onChange: (key: string, value: IntegrationFormValue) => void; onError: () => void }) {
  const form = () => { try { return integrationForm(props.fields, props.draft); } catch { return { visible: [], answer: {}, invalid: ['schema'] }; } };
  const value = (field: Row) => Object.prototype.hasOwnProperty.call(props.draft, text(field.key)) ? props.draft[text(field.key)] : field.default;
  return <>
    <Each of={form().visible} key={field => text(field.key)}>{field => {
      const label = () => text(field().title) || text(field().key), desc = () => text(field().description);
      const hasOptions = () => Array.isArray(field().options) && (field().options as unknown[]).length > 0;
      const current = () => value(field()), selections = () => Array.isArray(current()) ? current() as string[] : [];
      const change = (next: IntegrationFormValue) => props.onChange(text(field().key), next);
      return <>
        <If when={field().type === 'external'}><SettingsRow separated description={desc()}>
          <SettingsActionButton label={text(field().title) || text(field().url)} disabled={props.disabled}
            onPress={() => { void (async () => { try { const url = text(field().url); if (!/^https?:\/\//i.test(url) || !(await openUrl(url)).opened) props.onError(); } catch { props.onError(); } })(); }} />
        </SettingsRow></If>
        <If when={field().type === 'boolean'}><SettingsToggleRow label={label()} description={desc()} separated checked={current() === true} disabled={props.disabled} onChange={change} /></If>
        <If when={field().type === 'multiselect'}>
          <SettingsRow label={label()} description={desc()} separated />
          <Each of={Array.isArray(field().options) ? field().options as Row[] : []} key={o => text(o.value)}>{o => <SettingsToggleRow
            label={text(o().label)} description={text(o().description)} checked={selections().includes(text(o().value))}
            disabled={props.disabled} separated onChange={next => change(next ? [...selections(), text(o().value)] : selections().filter(item => item !== o().value))} />}</Each>
          <If when={field().custom === true}><SettingsInputRow testID={`integration-field-${text(field().key)}`} accessibilityLabel={label()} value={selections().join('\n')} multiline separated layout="stacked" disabled={props.disabled} onChange={next => change(unique(next.split('\n').filter(Boolean)))} /></If>
        </If>
        <If when={field().type === 'string' && hasOptions()}>
          <SettingsSelectRow label={label()} description={desc()} separated searchable value={typeof current() === 'string' ? current() as string : ''}
            items={(field().options as Row[]).map(o => ({ value: text(o.value), title: text(o.label) }))} disabled={props.disabled} onChange={change} />
        </If>
        <If when={['number', 'integer'].includes(text(field().type)) || (field().type === 'string' && (!hasOptions() || field().custom === true))}>
          <SettingsInputRow testID={`integration-field-${text(field().key)}`} label={field().type === 'string' && hasOptions() ? undefined : label()} description={field().type === 'string' && hasOptions() ? undefined : desc()} accessibilityLabel={label()} value={current() === undefined ? '' : String(current())} separated disabled={props.disabled} onChange={change} />
        </If>
        <If when={props.showErrors && form().invalid.includes(text(field().key))}><SettingsRow layout="stacked"><Text class="text-destructive">{t('chat.questionCard.inputNeeded')}</Text></SettingsRow></If>
      </>;
    }}</Each>
    <If when={form().invalid.includes('schema')}><SettingsRow layout="stacked"><Text class="text-destructive">{t('assistants.state.invalidConfiguration')}</Text></SettingsRow></If>
  </>;
}
