import { platform, safeArea, Scroll, signal, Text } from 'nsh';
import { NativeSheet } from './native-sheet';
import { NativeSheetSearch } from './sheet-search';
import { t } from './i18n';
import { text, type Row } from './model';
import { SettingsFeedback, SettingsGroup, SettingsRow, SettingsSheetLoading, SettingsValue, settingsPageContent, settingsPageLifetime } from './settings-controls';
import { settingsObject, settingsRows } from './settings-protocol';

const isDesktop = () => platform?.desktop === true;
const shortDirectoryLabel = (dir?: string) => {
  if (!dir) return '';
  const norm = dir.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) || norm : norm;
};

export function SettingsCollectionDirectory(props: { directory?: string; disabled: boolean; selectingDisabled: boolean; current: () => boolean; onChange: (directory: string | undefined) => void }) {
  const state = settingsPageLifetime(props.current), open = signal(false), rows = signal<Row[]>([]), search = signal('');
  let selection: { directory?: string; current: () => boolean } | undefined;
  const load = () => state.perform(async lane => { const settings = settingsObject(await lane.request('/api/config/settings')); const next = settingsRows(settings.projects); if (lane.current()) { rows.set(next); state.ready.set(true); } });
  state.observeOperation(operation => { if (operation && open()) void load(); });
  const visible = () => rows().filter(row => typeof row.path === 'string' && row.path && `${text(row.label)} ${text(row.name)} ${text(row.path)}`.toLocaleLowerCase().includes(search().trim().toLocaleLowerCase()));
  const label = t('settings.shared.projectSelector.switchProjectTitle');
  const global = t('settings.common.scope.global');
  const displayDirectory = () =>
    props.directory
      ? (isDesktop() ? shortDirectoryLabel(props.directory) : props.directory)
      : global;
  const choose = (directory?: string) => {
    const operation = state.operation();
    if (!open() || !operation?.current() || props.selectingDisabled) return;
    if (directory !== props.directory) selection = { directory, current: operation.current };
    open.set(false);
  };
  return <>
    <SettingsGroup><SettingsRow label={label}
      accessibilityLabel={t('settings.shared.projectSelector.switchProjectAria')} labelDisabled={props.disabled}
      onLabelPress={() => { if (open() || selection || props.disabled) return; search.set(''); state.ready.set(false); state.error.set(''); open.set(true); }}>
      <SettingsValue>{displayDirectory()}</SettingsValue>
    </SettingsRow></SettingsGroup>
    <NativeSheet open={open()} detents={[.5, 1]} closeOnSwipe onOpen={() => { void load(); }} onOpenChange={event => open.set(event.open)}
      onClose={() => { const next = selection; selection = undefined; if (next?.current() && !props.selectingDisabled) props.onChange(next.directory); }} popupClass="bg-background">
      <Scroll class="flex-1" contentStyle={settingsPageContent(safeArea().bottom)} keyboardShouldPersistTaps="always">
        <Text class={isDesktop() ? 'text-sm font-semibold text-foreground' : 'text-base font-semibold text-foreground'}>{label}</Text>
        <If when={!!state.error()}>
          <SettingsFeedback state={state} retry={() => { void load(); }} />
        </If>
        <If when={state.ready()}>
          <NativeSheetSearch accessibilityLabel={label} placeholder={label} value={search()} onChange={event => search.set(event.value)} onClear={() => search.set('')} />
          <SettingsGroup>
            <SettingsRow label={global} labelPressed={!props.directory} labelDisabled={props.selectingDisabled} onLabelPress={() => choose()} />
            <Each of={visible()} key={project => text(project.path)}>{project => <SettingsRow separated
              label={text(project().label) || text(project().name) || text(project().path)} description={text(project().path)}
              labelPressed={props.directory === project().path} labelDisabled={props.selectingDisabled} onLabelPress={() => choose(text(project().path))} />}</Each>
          </SettingsGroup>
        </If>
      </Scroll>
      <If when={!state.ready() && !state.error()}><SettingsSheetLoading /></If>
    </NativeSheet>
  </>;
}
