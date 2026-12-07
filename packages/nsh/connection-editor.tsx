import { Scroll, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { connectionEditorDirty, connectionEditorFailureKey, connectionEditorInput, createConnectionEditor, createConnectionEditorLeaveGuard, type ConnectionEditorDescriptor, type ConnectionEditorMutation, type ConnectionEditorSnapshot } from './connection-editor-core';
import { t } from './i18n';
import { createActive, createStore } from './kit';
import { NavPage } from './navigation-page';
import { connectionSnapshotFrom, native } from './runtime';
import { SettingsConfirmButton, SettingsErrorToast, SettingsGroup, SettingsRow, SettingsTextInput, settingsAction, settingsCanvasStyle, settingsPageContent, settingsPalette } from './settings-controls';

export type NativeConnectionEditorProps = {
  id: string; active?: boolean; current?: () => boolean;
  onSaved: (snapshot: ConnectionEditorSnapshot) => void; onCancel: () => void; onReauthorize?: (target: ConnectionEditorMutation) => void;
};

/** Mount once per requested ID; never rehydrate fields when a connection list refreshes. */
export function NativeConnectionEditor(props: NativeConnectionEditorProps) {
  const alive = createActive(undefined, false), current = () => alive() && props.active !== false && (props.current?.() ?? true);
  const [state, setState] = createStore({ baseline: undefined as ConnectionEditorDescriptor | undefined, label: '', url: '', busy: false, error: '', confirming: false, committed: false });
  const disabled = () => state.busy() || state.confirming() || state.committed();
  const dirty = () => !state.committed() && connectionEditorDirty(state.baseline(), state.label(), state.url());
  const setErr = (failure: unknown) => { if (current()) setState('error', t(connectionEditorFailureKey(failure))); };
  const leave = createConnectionEditorLeaveGuard({
    dirty, busy: state.busy, current, onLeave: props.onCancel, onConfirming: value => { if (alive()) setState('confirming', value); },
    confirmDiscard: async () => (await showNativeConfirm({
      title: t('filesView.unsaved.title'), description: t('sessions.scheduledTasks.workspace.confirm.discardChanges'),
      actions: [{ id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' }, { id: 'discard', label: t('filesView.unsaved.discard'), role: 'destructive' }],
    })).action === 'discard',
  });
  const editor = createConnectionEditor({ read: id => native('connection.editor', { id }), write: async (method, input) => connectionSnapshotFrom(await native(method, input)), current });
  async function load() {
    if (state.busy() || !current()) return;
    setState({ busy: true, error: '' });
    try { const value = await editor.load(props.id); if (value && current()) setState({ baseline: value, label: value.label, url: value.url }); }
    catch (failure) { setErr(failure); } finally { if (alive()) setState('busy', false); }
  }
  async function save() {
    const start = state.baseline();
    if (disabled() || !start || !dirty() || !current()) return;
    setState({ busy: true, error: '' });
    let value: ConnectionEditorSnapshot | undefined;
    try { value = await editor.save(state.label(), state.url() === start.url ? undefined : state.url()); }
    catch (failure) { setErr(failure); } finally { if (alive()) setState('busy', false); }
    // The write has already committed. Presentation callbacks must not be caught as write failures.
    if (value && current()) { setState('committed', true); props.onSaved(value); }
  }
  function reauthorize() {
    const value = state.baseline();
    if (!value || disabled() || !current()) return;
    try { props.onReauthorize?.(connectionEditorInput(value, state.label(), state.url())); }
    catch (failure) { setState('error', t(connectionEditorFailureKey(failure))); }
  }
  void load();
  const urlDisabled = () => disabled() || state.baseline()?.transport === 'relay', blocked = () => state.confirming() || leave.blocked(), retryLoad = () => !state.baseline() && !!state.error();
  return <NavPage title={t('mobile.instances.editTitle')} headerBackTitle="" overlayContent class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas}
    popOnBack={!blocked()} popOnSwipe={!blocked()} onBackPress={() => { if (blocked()) void leave.back().catch(setErr); }}
    headerRight={<SettingsConfirmButton inNavigationBar testID="connection-editor-save" status={state.busy() && !!state.baseline() ? 'saving' : undefined}
      label={t(retryLoad() ? 'settings.voice.volcengine.retry' : 'mobile.instances.saveEdit')} icon={retryLoad() ? 'refresh' : 'check'}
      disabled={disabled() || (!retryLoad() && (!dirty() || !state.label().trim()))} onPress={() => { void (retryLoad() ? load() : save()); }} />}>
    <Scroll testID="connection-editor-scroll" class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled">
      <If when={!!state.baseline()}><SettingsGroup description={t('mobile.instances.nativeEditor.pairingRequired')}>
        <SettingsRow label={t('mobile.instances.label.label')}><SettingsTextInput testID="connection-editor-label" accessibilityLabel={t('mobile.instances.label.label')} value={state.label()} placeholder={t('mobile.instances.label.placeholder')} disabled={disabled()} autoCapitalize="none" autoCorrect={false} onChange={next => { if (!disabled()) setState('label', next); }} /></SettingsRow>
        <SettingsRow label={t('mobile.connect.url.label')} layout="stacked" separated>
          <SettingsTextInput testID="connection-editor-url" accessibilityLabel={t('mobile.connect.url.label')} value={state.url()} fullWidth inputStyle={{ textAlign: 'left' }} disabled={urlDisabled()} keyboardType="url" autoCapitalize="none" autoCorrect={false} onChange={next => { if (!urlDisabled()) setState('url', next); }} />
          <If when={!!props.onReauthorize}><View class="items-end"><Button testID="connection-editor-reauthorize" class={settingsAction} disabled={disabled()} onPress={reauthorize}><Text class="text-sm font-medium text-foreground">{t('mobile.instances.nativeEditor.reauthorize')}</Text></Button></View></If>
        </SettingsRow>
      </SettingsGroup></If>
    </Scroll>
    <SettingsErrorToast testID="connection-editor-error" title={state.error()} />
  </NavPage>;
}
