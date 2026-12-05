import { openUrl, Text } from 'nsh';
import { Button } from 'nsh/base';
import { t } from './i18n';
import { record, text, type Row } from './model';
import { SettingsRow, SettingsSelect, SettingsTextInput, SettingsToggleRow, settingsAction } from './settings-controls';
import { integrationForm, type IntegrationFormDraft, type IntegrationFormValue } from './settings-integration-form';

export function SettingsIntegrationFields(props: { fields: Row[]; draft: IntegrationFormDraft; disabled: boolean; showErrors: boolean; onChange: (key: string, value: IntegrationFormValue) => void; onError: () => void }) {
  const form = () => { try { return integrationForm(props.fields, props.draft); } catch { return { visible: [], answer: {}, invalid: ['schema'] }; } };
  const value = (field: Row) => Object.prototype.hasOwnProperty.call(props.draft, text(field.key)) ? props.draft[text(field.key)] : field.default;
  return <>
    <Each of={form().visible} key={field => text(field.key)}>{field => {
      const label = () => text(field().title) || text(field().key);
      const description = () => text(field().description);
      const hasOptions = () => Array.isArray(field().options) && (field().options as unknown[]).length > 0;
      const current = () => value(field());
      const selections = () => Array.isArray(current()) ? current() as string[] : [];
      const change = (next: IntegrationFormValue) => props.onChange(text(field().key), next);
      return <>
      <If when={field().type === 'external'}><SettingsRow separated description={description()}>
        <Button class={settingsAction} disabled={props.disabled} onPress={() => { void (async () => { try { const url = text(field().url); if (!/^https?:\/\//i.test(url) || !(await openUrl(url)).opened) props.onError(); } catch { props.onError(); } })(); }}><Text class="text-sm font-medium text-foreground">{text(field().title) || text(field().url)}</Text></Button>
      </SettingsRow></If>
      <If when={field().type === 'boolean'}><SettingsToggleRow label={label()} description={description()} separated
        checked={current() === true} disabled={props.disabled} onChange={change} /></If>
      <If when={field().type === 'multiselect'}>
        <SettingsRow label={label()} description={description()} separated />
        <Each of={Array.isArray(field().options) ? field().options as Row[] : []} key={option => text(option.value)}>{option => <SettingsToggleRow
          label={text(option().label)} description={text(option().description)} checked={selections().includes(text(option().value))}
          disabled={props.disabled} separated onChange={next => change(next ? [...selections(), text(option().value)] : selections().filter(item => item !== option().value))} />}</Each>
        <If when={field().custom === true}><SettingsRow layout="stacked" separated>
          <SettingsTextInput testID={`integration-field-${text(field().key)}`} accessibilityLabel={label()} value={selections().join('\n')} multiline disabled={props.disabled}
            autoCapitalize="none" autoCorrect={false} onChange={next => change([...new Set(next.split('\n').filter(Boolean))])} />
        </SettingsRow></If>
      </If>
      <If when={field().type === 'string' && hasOptions()}>
        <SettingsRow label={label()} description={description()} separated>
          <SettingsSelect label={label()} searchable value={typeof current() === 'string' ? current() as string : ''}
            items={(field().options as Row[]).map(option => ({ value: text(option.value), title: text(option.label) }))} disabled={props.disabled} onChange={change} />
        </SettingsRow>
      </If>
      <If when={['number', 'integer'].includes(text(field().type)) || (field().type === 'string' && (!hasOptions() || field().custom === true))}>
        <SettingsRow label={field().type === 'string' && hasOptions() ? undefined : label()} description={field().type === 'string' && hasOptions() ? undefined : description()} separated>
          <SettingsTextInput testID={`integration-field-${text(field().key)}`} accessibilityLabel={label()} value={current() === undefined ? '' : String(current())}
            disabled={props.disabled} autoCapitalize="none" autoCorrect={false} onChange={change} />
        </SettingsRow>
      </If>
      <If when={props.showErrors && form().invalid.includes(text(field().key))}><SettingsRow layout="stacked"><Text class="text-destructive">{t('chat.questionCard.inputNeeded')}</Text></SettingsRow></If>
      </>;
    }}</Each>
    <If when={form().invalid.includes('schema')}><SettingsRow layout="stacked"><Text class="text-destructive">{t('assistants.state.invalidConfiguration')}</Text></SettingsRow></If>
  </>;
}
