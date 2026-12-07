import { Clipboard, platform, Scroll, Text } from 'nsh';
import { NativeSheet as Sheet } from './native-sheet';
import { t } from './i18n';
import type { Row } from './model';
import { nativeMcpImport } from './settings-collections-core';
import { nativeEditorTextStyle } from './native-editor-style';
import { SettingsActionButton, SettingsConfirmButton, SettingsEditorSheetHeader, SettingsGroup, SettingsRow, SettingsTextInput, settingsCanvasStyle, settingsPageContent, settingsPageLifetime } from './settings-controls';
import { createStore } from './kit';

/** Import owns only a disposable draft. Save/connect remain with their existing owners. */
export function SettingsMcpImport(props: { name: string; disabled: boolean; onOpenChange: (open: boolean) => void; onImport: (name: string, fields: Row) => void }) {
  const state = settingsPageLifetime();
  const [s, setS] = createStore({ open: false, source: '', error: '' });
  let revision = 0;
  const close = () => { revision++; setS({ open: false, source: '', error: '' }); props.onOpenChange(false); };
  const begin = () => { if (props.disabled || !state.current()) return; revision++; setS({ open: true, source: '', error: '' }); props.onOpenChange(true); };
  async function paste() {
    const op = state.operation(), captured = revision;
    if (!op?.current()) return;
    try { const value = await Clipboard.readText(); if (op.current() && s.open() && revision === captured) setS({ source: value, error: '' }); }
    catch { if (op.current() && s.open() && revision === captured) setS('error', t('settings.mcp.page.toast.clipboardReadFailed')); }
  }
  const apply = () => {
    if (props.disabled || !state.current()) return;
    const outcome = nativeMcpImport(s.source(), props.name, true);
    if (!outcome.ok) { setS('error', outcome.error); return; }
    props.onImport(outcome.name, outcome.fields); close();
  };
  return <>
    <SettingsGroup><SettingsRow><SettingsActionButton testID="mcp-import-open" label={t('settings.mcp.page.server.importJson')} disabled={props.disabled} onPress={begin} /></SettingsRow></SettingsGroup>
    <Sheet open={s.open()} detents={[.85]} viewportDetents closeOnSwipe closeOnBackdropPress closeOnEscape onOpenChange={e => { if (!e.open && state.current()) close(); }} popupClass={platform?.desktop === true ? 'rounded-xl' : 'rounded-t-3xl'} popupStyle={settingsCanvasStyle()} backdropClass="bg-background/50">
      <SettingsEditorSheetHeader title={t('settings.mcp.page.importDialog.title')} closeTestID="mcp-import-cancel" onClose={close} actions={<SettingsConfirmButton testID="mcp-import-apply" disabled={props.disabled} onPress={apply} label={t('settings.mcp.page.server.importJson')} />} />
      <Scroll testID="mcp-import-sheet" class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="always"><If when={s.open()}>
        <SettingsGroup description={t('settings.mcp.page.importDialog.description')} actions={<SettingsActionButton testID="mcp-import-paste" label={t('settings.mcp.page.importDialog.pasteFromClipboard')} disabled={props.disabled} onPress={() => { void paste(); }} />}>
          <SettingsRow layout="flush"><SettingsTextInput testID="mcp-import-source" accessibilityLabel={t('settings.mcp.page.importDialog.title')} multiline value={s.source()} disabled={props.disabled} inputStyle={nativeEditorTextStyle()} autoCapitalize="none" autoCorrect={false} onChange={next => { revision++; setS({ source: next, error: '' }); }} /></SettingsRow>
        </SettingsGroup>
        <If when={!!s.error()}><Text class="text-destructive">{t('settings.nsh.collections.importInvalid', { reason: s.error() })}</Text></If>
      </If></Scroll>
    </Sheet>
  </>;
}
