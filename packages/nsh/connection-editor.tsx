import { cleanup, Scroll, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { NavPage } from './navigation-page';
import { t } from './i18n';
import { connectionSnapshotFrom, native } from './runtime';
import { SettingsConfirmButton, SettingsErrorToast, SettingsGroup, SettingsRow, SettingsTextInput, settingsAction, settingsCanvasStyle, settingsPageContent, settingsPalette } from './settings-controls';
import { connectionEditorDirty, connectionEditorFailureKey, connectionEditorInput, createConnectionEditor, createConnectionEditorLeaveGuard, type ConnectionEditorDescriptor, type ConnectionEditorMutation, type ConnectionEditorSnapshot } from './connection-editor-core';

export type NativeConnectionEditorProps = {
  id: string;
  active?: boolean;
  current?: () => boolean;
  onSaved: (snapshot: ConnectionEditorSnapshot) => void;
  onCancel: () => void;
  onReauthorize?: (target: ConnectionEditorMutation) => void;
};

/** Mount once per requested ID; never rehydrate fields when a connection list refreshes. */
export function NativeConnectionEditor(props: NativeConnectionEditorProps) {
  let alive = true;
  cleanup(() => { alive = false; });
  const current = () => alive && props.active !== false && (props.current?.() ?? true);
  const baseline = signal<ConnectionEditorDescriptor | undefined>(undefined);
  const label = signal(''), url = signal(''), busy = signal(false), error = signal('');
  const confirming = signal(false), committed = signal(false);
  const disabled = () => busy() || confirming() || committed();
  const dirty = () => !committed() && connectionEditorDirty(baseline(), label(), url());
  const leave = createConnectionEditorLeaveGuard({ dirty, busy, current, onLeave: props.onCancel,
    onConfirming: value => { if (alive) confirming.set(value); },
    confirmDiscard: async () => {
      const answer = await showNativeConfirm({ title: t('filesView.unsaved.title'), description: t('sessions.scheduledTasks.workspace.confirm.discardChanges'), actions: [
        { id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' },
        { id: 'discard', label: t('filesView.unsaved.discard'), role: 'destructive' },
      ] });
      return answer.action === 'discard';
    },
  });
  async function back() {
    try { await leave.back(); }
    catch (failure) { if (current()) error.set(t(connectionEditorFailureKey(failure))); }
  }
  const editor = createConnectionEditor({ read: id => native('connection.editor', { id }), write: async (method, input) => connectionSnapshotFrom(await native(method, input)), current });
  async function load() {
    if (busy() || !current()) return;
    busy.set(true); error.set('');
    try {
      const value = await editor.load(props.id);
      if (!value || !current()) return;
      baseline.set(value); label.set(value.label); url.set(value.url);
    } catch (failure) { if (current()) error.set(t(connectionEditorFailureKey(failure))); }
    finally { if (alive) busy.set(false); }
  }
  async function save() {
    const valueAtStart = baseline();
    if (disabled() || !valueAtStart || !dirty() || !current()) return;
    busy.set(true); error.set('');
    let value: ConnectionEditorSnapshot | undefined;
    try {
      value = await editor.save(label(), url() === valueAtStart.url ? undefined : url());
    } catch (failure) { if (current()) error.set(t(connectionEditorFailureKey(failure))); }
    finally { if (alive) busy.set(false); }
    // The write has already committed. Presentation callbacks must not be caught as write failures.
    if (value && current()) { committed.set(true); props.onSaved(value); }
  }
  function reauthorize() {
    const value = baseline();
    if (!value || disabled() || !current()) return;
    try { props.onReauthorize?.(connectionEditorInput(value, label(), url())); }
    catch (failure) { error.set(t(connectionEditorFailureKey(failure))); }
  }
  void load();
  const labelTitle = () => t('mobile.instances.label.label');
  const urlTitle = () => t('mobile.connect.url.label');
  const urlDisabled = () => disabled() || baseline()?.transport === 'relay';
  const blocked = () => confirming() || leave.blocked();
  const retryLoad = () => !baseline() && !!error();
  return <NavPage title={t('mobile.instances.editTitle')} headerBackTitle="" overlayContent class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas}
    popOnBack={!blocked()} popOnSwipe={!blocked()} onBackPress={() => { if (blocked()) void back(); }}
    headerRight={<SettingsConfirmButton inNavigationBar testID="connection-editor-save" status={busy() && !!baseline() ? 'saving' : undefined}
      label={t(retryLoad() ? 'settings.voice.volcengine.retry' : 'mobile.instances.saveEdit')} icon={retryLoad() ? 'refresh' : 'check'}
      disabled={disabled() || (!retryLoad() && (!dirty() || !label().trim()))} onPress={() => { if (retryLoad()) void load(); else void save(); }} />}>
    <Scroll testID="connection-editor-scroll" class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled">
      <If when={!!baseline()}>
        <SettingsGroup description={t('mobile.instances.nativeEditor.pairingRequired')}>
          <SettingsRow label={labelTitle()}>
            <SettingsTextInput testID="connection-editor-label" accessibilityLabel={labelTitle()} value={label()}
              placeholder={t('mobile.instances.label.placeholder')} disabled={disabled()} autoCapitalize="none" autoCorrect={false}
              onChange={next => { if (!disabled()) label.set(next); }} />
          </SettingsRow>
          <SettingsRow label={urlTitle()} layout="stacked" separated>
            <SettingsTextInput testID="connection-editor-url" accessibilityLabel={urlTitle()} value={url()}
              fullWidth inputStyle={{ textAlign: 'left' }} disabled={urlDisabled()} keyboardType="url" autoCapitalize="none" autoCorrect={false}
              onChange={next => { if (!urlDisabled()) url.set(next); }} />
            <If when={!!props.onReauthorize}>
              <View class="items-end">
                <Button testID="connection-editor-reauthorize" class={settingsAction} disabled={disabled()}
                  onPress={reauthorize}><Text class="text-sm font-medium text-foreground">{t('mobile.instances.nativeEditor.reauthorize')}</Text></Button>
              </View>
            </If>
          </SettingsRow>
        </SettingsGroup>
      </If>
    </Scroll>
    <SettingsErrorToast testID="connection-editor-error" title={error()} />
  </NavPage>;
}
