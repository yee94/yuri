import { platform, safeArea, Scroll, Text } from 'nsh';
import { NativeSheet } from './native-sheet';
import { NativeSheetSearch } from './sheet-search';
import { t } from './i18n';
import { text, type Row } from './model';
import { SettingsFeedback, SettingsGroup, SettingsRow, SettingsSheetLoading, SettingsValue, settingsCanvasStyle, settingsPageContent, settingsPageLifetime } from './settings-controls';
import { settingsObject, settingsRows } from './settings-protocol';
import { createStore } from './kit';

const isDesktop = () => platform?.desktop === true;
const shortDirectoryLabel = (dir?: string) => {
  if (!dir) return '';
  const norm = dir.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) || norm : norm;
};

export function SettingsCollectionDirectory(props: { directory?: string; disabled: boolean; selectingDisabled: boolean; current: () => boolean; onChange: (directory: string | undefined) => void }) {
  const state = settingsPageLifetime(props.current);
  const [s, setS] = createStore({ open: false, rows: [] as Row[], search: '' });
  let selection: { directory?: string; current: () => boolean } | undefined;
  const load = () => state.perform(async lane => { const next = settingsRows(settingsObject(await lane.request('/api/config/settings')).projects); if (lane.current()) { setS('rows', next); state.ready.set(true); } });
  state.observeOperation(op => { if (op && s.open()) void load(); });
  const visible = () => s.rows().filter(r => typeof r.path === 'string' && r.path && `${text(r.label)} ${text(r.name)} ${text(r.path)}`.toLocaleLowerCase().includes(s.search().trim().toLocaleLowerCase()));
  const label = t('settings.shared.projectSelector.switchProjectTitle'), global = t('settings.common.scope.global');
  const displayDirectory = () =>
    props.directory
      ? (isDesktop() ? shortDirectoryLabel(props.directory) : props.directory)
      : global;
  const choose = (directory?: string) => {
    const op = state.operation();
    if (!s.open() || !op?.current() || props.selectingDisabled) return;
    if (directory !== props.directory) selection = { directory, current: op.current };
    setS('open', false);
  };
  return <>
    <SettingsGroup><SettingsRow label={label} accessibilityLabel={t('settings.shared.projectSelector.switchProjectAria')} labelDisabled={props.disabled}
      onLabelPress={() => { if (s.open() || selection || props.disabled) return; state.ready.set(false); state.error.set(''); setS({ search: '', open: true }); }}>
      <SettingsValue>{displayDirectory()}</SettingsValue>
    </SettingsRow></SettingsGroup>
    <NativeSheet open={s.open()} detents={[.5, 1]} closeOnSwipe onOpen={() => { void load(); }} onOpenChange={e => setS('open', e.open)}
      onClose={() => { const next = selection; selection = undefined; if (next?.current() && !props.selectingDisabled) props.onChange(next.directory); }} popupStyle={settingsCanvasStyle()}>
      <Scroll class="flex-1" contentStyle={settingsPageContent(safeArea().bottom)} keyboardShouldPersistTaps="always">
        <Text class={isDesktop() ? 'text-sm font-semibold text-foreground' : 'text-base font-semibold text-foreground'}>{label}</Text>
        <If when={!!state.error()}><SettingsFeedback state={state} /></If>
        <If when={state.ready()}>
          <NativeSheetSearch accessibilityLabel={label} placeholder={label} value={s.search()} onChange={e => setS('search', e.value)} onClear={() => setS('search', '')} />
          <SettingsGroup>
            <SettingsRow label={global} labelPressed={!props.directory} labelDisabled={props.selectingDisabled} onLabelPress={() => choose()} />
            <Each of={visible()} key={p => text(p.path)}>{p => <SettingsRow separated label={text(p().label) || text(p().name) || text(p().path)} description={text(p().path)} labelPressed={props.directory === p().path} labelDisabled={props.selectingDisabled} onLabelPress={() => choose(text(p().path))} />}</Each>
          </SettingsGroup>
        </If>
      </Scroll>
      <If when={!state.ready() && !state.error()}><SettingsSheetLoading /></If>
    </NativeSheet>
  </>;
}
