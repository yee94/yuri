import { Clipboard, safeArea, Scroll, Text, View } from 'nsh';
import { NativeSheet } from './native-sheet';
import { t } from './i18n';
import type { Row } from './model';
import { mergeCollectionEnv } from './settings-collection-operations';
import { createStore, SettingsActionButton, SettingsConfirmButton, SettingsEditorSheetHeader, SettingsGroup, SettingsInputRow, SettingsRow, SettingsValue, settingsCanvasStyle, settingsPageContent } from './settings-controls';

type KVEntry = { id: number; key: string; value: string; revealed: boolean };

/** Secrets stay in this ephemeral Sheet draft. Cancel never publishes to the parent. */
export function SettingsCollectionKV(props: { value: Row; headers?: boolean; disabled: boolean; current: () => boolean; onChange: (value: Row) => void }) {
  const [s, setS] = createStore({ open: false, entries: [] as KVEntry[], error: '' });
  let serial = 0, generation = 0;
  const seed = (value: Row) => Object.entries(value).map(([key, v]) => ({ id: ++serial, key, value: String(v), revealed: false }));
  const close = () => { generation++; setS('open', false); };
  const set = (id: number, patch: Partial<KVEntry>) => setS('entries', s.entries().map(e => e.id === id ? { ...e, ...patch } : e));
  const snapshot = () => {
    const keys = s.entries().map(e => e.key.trim());
    if (keys.some(k => !k) || new Set(keys).size !== keys.length) throw new Error(t('assistants.state.invalidConfiguration'));
    return Object.fromEntries(s.entries().map(e => [e.key.trim(), e.value]));
  };
  const label = t(props.headers ? 'settings.mcp.page.advanced.requestHeaders' : 'settings.mcp.page.env.title');
  return <>
    <SettingsGroup><SettingsRow label={label} labelDisabled={props.disabled} onLabelPress={() => { if (!props.current() || props.disabled) return; generation++; setS({ entries: seed(props.value), error: '', open: true }); }}>
      <SettingsValue numeric>{Object.keys(props.value).length}</SettingsValue>
    </SettingsRow></SettingsGroup>
    <NativeSheet open={s.open()} closeOnSwipe closeOnBackdropPress closeOnEscape onOpenChange={e => { if (!e.open) close(); }} onClose={() => setS({ entries: [], error: '' })} popupStyle={settingsCanvasStyle()} detents={[.72, .98]}>
      <SettingsEditorSheetHeader title={label} onClose={close} actions={<SettingsConfirmButton label={t('settings.common.actions.saveChanges')} disabled={props.disabled}
        onPress={() => { if (!props.current() || props.disabled) return; try { props.onChange(snapshot()); close(); } catch { setS('error', t('assistants.state.invalidConfiguration')); } }} />} />
      <Scroll class="flex-1" contentStyle={settingsPageContent(safeArea().bottom)} keyboardShouldPersistTaps="always">
        <If when={!!s.error()}><Text class="text-destructive">{s.error()}</Text></If>
        <Each of={s.entries().map(e => e.id)} key={id => id}>{id => {
          const entry = () => s.entries().find(e => e.id === id()) ?? { id: id(), key: '', value: '', revealed: false };
          return <SettingsGroup>
            <SettingsInputRow label={t('settings.mcp.page.env.key')} value={entry().key} onChange={key => set(entry().id, { key })} />
            <SettingsInputRow label={t('settings.mcp.page.env.value')} separated value={entry().value} masked={!entry().revealed} onChange={value => set(entry().id, { value })} />
            <SettingsRow separated layout="stacked"><View class="flex-row flex-wrap justify-end gap-2">
              <SettingsActionButton label={t(entry().revealed ? 'settings.mcp.page.env.hide' : 'settings.mcp.page.env.show')} onPress={() => set(entry().id, { revealed: !entry().revealed })} />
              <SettingsActionButton label={t('settings.common.actions.delete')} destructive onPress={() => setS('entries', s.entries().filter(i => i.id !== entry().id))} />
            </View></SettingsRow>
          </SettingsGroup>;
        }}</Each>
        <SettingsGroup>
          <SettingsRow label={t('settings.mcp.page.env.addVariable')} onLabelPress={() => setS('entries', [...s.entries(), { id: ++serial, key: '', value: '', revealed: false }])} />
          <SettingsRow separated label={t(props.headers ? 'settings.mcp.page.advanced.pasteHeaders' : 'settings.mcp.page.env.pasteEnv')}
            onLabelPress={() => { const captured = generation; void Clipboard.readText().then(input => { if (captured !== generation || !s.open() || !props.current()) return; try { setS({ entries: seed(mergeCollectionEnv(snapshot(), input)), error: '' }); } catch { setS('error', t('assistants.state.invalidConfiguration')); } }, () => { if (captured === generation && s.open()) setS('error', t('assistants.state.invalidConfiguration')); }); }} />
        </SettingsGroup>
      </Scroll>
    </NativeSheet>
  </>;
}
