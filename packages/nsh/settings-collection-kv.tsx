import { Clipboard, Scroll, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { NativeSheet } from './native-sheet';
import { t } from './i18n';
import type { Row } from './model';
import { mergeCollectionEnv } from './settings-collection-operations';
import { SettingsActionHeader, SettingsGroup, SettingsRow, SettingsTextInput, SettingsValue, settingsAction, settingsPageContent } from './settings-controls';

/** Secrets stay in this ephemeral Sheet draft. Cancel never publishes to the parent. */
export function SettingsCollectionKV(props: { value: Row; headers?: boolean; disabled: boolean; current: () => boolean; onChange: (value: Row) => void }) {
  const open = signal(false), entries = signal<{ id: number; key: string; value: string; revealed: boolean }[]>([]), error = signal('');
  let serial = 0, generation = 0;
  const seed = (value: Row) => Object.entries(value).map(([key, value]) => ({ id: ++serial, key, value: String(value), revealed: false }));
  const close = () => { generation++; open.set(false); };
  const set = (id: number, update: Partial<{ key: string; value: string; revealed: boolean }>) => entries.set(entries().map(entry => entry.id === id ? { ...entry, ...update } : entry));
  const snapshot = () => {
    const keys = entries().map(entry => entry.key.trim());
    if (keys.some(key => !key) || new Set(keys).size !== keys.length) throw new Error(t('assistants.state.invalidConfiguration'));
    return Object.fromEntries(entries().map(entry => [entry.key.trim(), entry.value]));
  };
  const label = t(props.headers ? 'settings.mcp.page.advanced.requestHeaders' : 'settings.mcp.page.env.title');
  return <>
    <SettingsGroup><SettingsRow label={label} labelDisabled={props.disabled}
      onLabelPress={() => { if (!props.current() || props.disabled) return; entries.set(seed(props.value)); error.set(''); generation++; open.set(true); }}>
      <SettingsValue numeric>{Object.keys(props.value).length}</SettingsValue>
    </SettingsRow></SettingsGroup>
    <NativeSheet open={open()} closeOnSwipe closeOnBackdropPress closeOnEscape onOpenChange={event => { if (!event.open) close(); }} onClose={() => { entries.set([]); error.set(''); }} popupClass="bg-background" detents={[.72, .98]}>
      <Scroll class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="always">
        <SettingsActionHeader actions={<>
          <Button class={settingsAction} onPress={close}><Text class="text-foreground">{t('settings.common.actions.cancel')}</Text></Button>
          <Button class={settingsAction} disabled={props.disabled} onPress={() => { if (!props.current() || props.disabled) return; try { props.onChange(snapshot()); close(); } catch { error.set(t('assistants.state.invalidConfiguration')); } }}><Text class="text-foreground">{t('settings.common.actions.saveChanges')}</Text></Button>
        </>} />
        <If when={!!error()}><Text class="text-destructive">{error()}</Text></If>
        <Each of={entries().map(entry => entry.id)} key={id => id}>{id => {
          const entry = () => entries().find(entry => entry.id === id()) ?? { id: id(), key: '', value: '', revealed: false };
          return <SettingsGroup>
            <SettingsRow label={t('settings.mcp.page.env.key')}>
              <SettingsTextInput accessibilityLabel={t('settings.mcp.page.env.key')} autoCapitalize="none" autoCorrect={false} value={entry().key} onChange={value => set(entry().id, { key: value })} />
            </SettingsRow>
            <SettingsRow label={t('settings.mcp.page.env.value')} separated>
              <SettingsTextInput accessibilityLabel={t('settings.mcp.page.env.value')} autoCapitalize="none" autoCorrect={false} value={entry().value} masked={!entry().revealed} onChange={value => set(entry().id, { value })} />
            </SettingsRow>
            <SettingsRow separated><View class="flex-row flex-wrap justify-end gap-2">
              <Button class={settingsAction} onPress={() => set(entry().id, { revealed: !entry().revealed })}><Text class="text-foreground">{t(entry().revealed ? 'settings.mcp.page.env.hide' : 'settings.mcp.page.env.show')}</Text></Button>
              <Button class={settingsAction} onPress={() => entries.set(entries().filter(item => item.id !== entry().id))}><Text class="text-destructive">{t('settings.common.actions.delete')}</Text></Button>
            </View></SettingsRow>
          </SettingsGroup>;
        }}</Each>
        <SettingsGroup>
          <SettingsRow label={t('settings.mcp.page.env.addVariable')} onLabelPress={() => entries.set([...entries(), { id: ++serial, key: '', value: '', revealed: false }])} />
          <SettingsRow separated label={t(props.headers ? 'settings.mcp.page.advanced.pasteHeaders' : 'settings.mcp.page.env.pasteEnv')}
            onLabelPress={() => { const captured = generation; void Clipboard.readText().then(input => { if (captured !== generation || !open() || !props.current()) return; try { entries.set(seed(mergeCollectionEnv(snapshot(), input))); error.set(''); } catch { error.set(t('assistants.state.invalidConfiguration')); } }, () => { if (captured === generation && open()) error.set(t('assistants.state.invalidConfiguration')); }); }} />
        </SettingsGroup>
      </Scroll>
    </NativeSheet>
  </>;
}
