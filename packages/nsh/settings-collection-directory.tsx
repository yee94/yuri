import { Scroll, signal, Text } from 'nsh';
import { Button } from 'nsh/base';
import { NativeSheet } from './native-sheet';
import { t } from './i18n';
import { text, type Row } from './model';
import { SettingsActionHeader, SettingsFeedback, SettingsField, SettingsGroup, SettingsRow, SettingsTextInput, SettingsValue, settingsAction, settingsPageContent, settingsPageLifetime } from './settings-controls';
import { settingsObject, settingsRows } from './settings-protocol';

export function SettingsCollectionDirectory(props: { directory?: string; disabled: boolean; current: () => boolean; onChange: (directory: string | undefined) => void }) {
  const state = settingsPageLifetime(props.current), open = signal(false), rows = signal<Row[]>([]), search = signal('');
  const load = () => state.perform(async lane => { const settings = settingsObject(await lane.request('/api/config/settings')); const next = settingsRows(settings.projects); if (lane.current()) { rows.set(next); state.ready.set(true); } });
  const visible = () => rows().filter(row => typeof row.path === 'string' && row.path && `${text(row.label)} ${text(row.name)} ${text(row.path)}`.toLocaleLowerCase().includes(search().trim().toLocaleLowerCase()));
  const label = t('settings.shared.projectSelector.switchProjectTitle');
  const global = t('settings.common.scope.global');
  const choose = (directory?: string) => {
    if (!props.current() || props.disabled) return;
    open.set(false);
    props.onChange(directory);
  };
  return <>
    <SettingsGroup><SettingsRow label={label}
      accessibilityLabel={t('settings.shared.projectSelector.switchProjectAria')} labelDisabled={props.disabled}
      onLabelPress={() => { if (!props.current() || props.disabled) return; search.set(''); open.set(true); void load(); }}>
      <SettingsValue>{props.directory || global}</SettingsValue>
    </SettingsRow></SettingsGroup>
    <NativeSheet open={open()} closeOnSwipe onOpenChange={event => open.set(event.open)} popupClass="bg-background">
      <Scroll class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="always">
        <SettingsActionHeader actions={<Button class={settingsAction} onPress={() => open.set(false)}><Text class="text-foreground">{t('settings.common.actions.cancel')}</Text></Button>} />
        <SettingsFeedback state={state} retry={() => { void load(); }} />
        <SettingsField layout="flush"><SettingsTextInput fullWidth accessibilityLabel={label} placeholder={label} inputStyle={{ textAlign: 'left' }}
          bordered value={search()} onChange={next => search.set(next)} /></SettingsField>
        <SettingsGroup>
          <SettingsRow label={global} labelPressed={!props.directory} onLabelPress={() => choose()} />
          <Each of={visible()} key={project => text(project.path)}>{project => <SettingsRow separated
            label={text(project().label) || text(project().name) || text(project().path)} description={text(project().path)}
            labelPressed={props.directory === project().path} onLabelPress={() => choose(text(project().path))} />}</Each>
        </SettingsGroup>
      </Scroll>
    </NativeSheet>
  </>;
}
