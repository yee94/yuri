import { cleanup, platform, Scroll, signal, Text, token } from 'nsh';
import { AlertDialog, Button, TextView } from 'nsh/base';
import { NativeSheet as Sheet } from './native-sheet';
import { t } from './i18n';
import { nativeCodeTextViewStyles } from './appearance';
import { Icon } from './Icon';
import { nativeEditorTextStyle } from './native-editor-style';
import { text, type Row } from './model';
import { SettingsConfirmButton, SettingsEditorSheetHeader, SettingsFeedback, SettingsField, SettingsGroup, SettingsRow, SettingsSheetLoading, SettingsTextInput, settingsAction, settingsPageContent, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { scopedSettingsPath, settingsObject } from './settings-protocol';

export function SettingsSkillFiles(props: { name: string; directory?: string; files: Row[]; create?: boolean; disabled?: boolean; readOnly?: boolean; onDraft: (files: { path: string; content: string }[]) => void }) {
  const state = settingsPageLifetime(), files = signal(props.files), editor = signal(false), path = signal(''), content = signal(''), existing = signal(false);
  const loaded = signal(false), loading = signal(false), readError = signal(false);
  let readSequence = 0;
  cleanup(() => { readSequence++; });

  const pending = signal<{ path: string; content: string }[]>([]);
  const endpoint = (file: string) => scopedSettingsPath(`/api/config/skills/${encodeURIComponent(props.name)}/files/${encodeURIComponent(file)}`, props.directory);
  function open(file?: Row) {
    if (editor() || state.busy() || props.disabled) return;
    const filePath = text(file?.path);
    path.set(filePath); existing.set(!!file);
    content.set(props.create && file ? pending().find(item => item.path === filePath)?.content || '' : '');
    loaded.set(!file || !!props.create); readError.set(false);
    state.error.set(''); state.notice.set(''); editor.set(true);
  }
  function close() { readSequence++; loading.set(false); editor.set(false); }
  async function load() {
    if (!editor() || loaded() || loading()) return;
    const operation = state.operation();
    if (!operation?.current()) return;
    const ticket = ++readSequence, filePath = path();
    const current = () => ticket === readSequence && editor() && operation.current();
    loading.set(true); readError.set(false);
    try {
      const body = settingsObject(await operation.request(endpoint(filePath)));
      if (!current()) return;
      if (typeof body.content !== 'string') throw new Error('invalid-skill-file');
      content.set(body.content); loaded.set(true);
    } catch { if (current()) readError.set(true); }
    finally { if (ticket === readSequence) loading.set(false); }
  }
  state.observeOperation(operation => { readSequence++; loading.set(false); if (operation && editor() && !loaded()) void load(); });
  async function save(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    if (!loaded() || props.readOnly || props.disabled) return;
    await state.perform(async (operation) => {
      const nextPath = path().trim();
      if (!nextPath || nextPath.startsWith('/') || nextPath.includes('\\') || nextPath.split('/').some(part => part === '..' || part === '.')) throw new Error(t('settings.skills.page.toast.fileNameRequired'));
      if (!existing() && files().some(item => item.path === nextPath)) throw new Error(t('settings.skills.page.toast.fileExists'));
      if (props.create) {
        const next = [...pending().filter(item => item.path !== nextPath), { path: nextPath, content: content() }];
        pending.set(next); props.onDraft(next);
      } else await operation.transaction(endpoint(nextPath), 'PUT', { content: content() });
      if (!existing()) files.set([...files(), { path: nextPath, name: nextPath }]);
      editor.set(false); state.notice.set(t('settings.skills.page.toast.fileUpdated', { path: nextPath }));
    }, operation);
  }
  const add = () => <If when={!props.readOnly}>
    <Button class={settingsAction} disabled={state.busy() || props.disabled} onPress={() => open()}><Text class="text-foreground">{t('settings.skills.page.actions.addFile')}</Text></Button>
  </If>;
  return <>
    <SettingsFeedback state={state} />
    <SettingsGroup label={t('settings.skills.page.section.supportingFiles')} actions={props.readOnly ? undefined : add()}>
      <Each of={files()} key={file => text(file.path)}>{(file, index) => <SettingsRow label={text(file().path)} separated={index() > 0}
        labelDisabled={state.busy() || props.disabled} onLabelPress={() => open(file())}>
        <If when={!props.readOnly}><Button class={platform?.desktop === true ? 'size-7 rounded-md items-center justify-center hover:bg-accent active:bg-accent disabled:opacity-40' : 'size-11 rounded-xl items-center justify-center active:bg-accent disabled:opacity-40'}
          accessibilityLabel={t('settings.common.actions.delete')} disabled={state.busy() || props.disabled} onPress={() => { void state.perform(async (operation) => {
        if (props.readOnly || props.disabled) return;
        const filePath = text(file().path);
        const choice = await AlertDialog.show({ title: t('settings.skills.page.deleteFileDialog.title'), description: t('settings.skills.page.deleteFileDialog.description', { path: filePath }), actions: [{ id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' }, { id: 'delete', label: t('settings.common.actions.delete'), role: 'destructive' }] });
        if (choice.action !== 'delete' || !operation.current()) return;
        if (props.create) { const next = pending().filter(item => item.path !== filePath); pending.set(next); props.onDraft(next); }
        else await operation.transaction(endpoint(filePath), 'DELETE');
        files.set(files().filter(item => item.path !== filePath));
      }); }}><Icon name="delete-bin" size={platform?.desktop === true ? 15 : 20} color={token('destructive')} /></Button></If></SettingsRow>}</Each>
      <If when={!files().length}><SettingsRow description={t('settings.skills.page.supportingFiles.empty')} /></If>
    </SettingsGroup>
    <Sheet open={editor()} onOpen={() => { void load(); }} onOpenChange={event => { if (!event.open && !state.busy()) close(); }} closeOnSwipe={!state.busy()} closeOnEscape={!state.busy()} closeOnBackdropPress={!state.busy()} popupClass="bg-background" detents={[.8, 1]}>
      <SettingsEditorSheetHeader title={t('settings.skills.page.section.supportingFiles')} onClose={close} closeDisabled={state.busy()}
        actions={<If when={!props.readOnly}><SettingsConfirmButton testID="settings-skill-file-save" disabled={!loaded() || state.busy() || props.disabled} onPress={() => { void save(); }} label={t('settings.plugins.page.action.save')} /></If>} />
      <Scroll testID="settings-skill-file-editor" class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled">
      <SettingsFeedback state={state} />
      <If when={readError()}><Text class="text-sm text-muted-foreground">{t('filesView.error.readFileFailed')}</Text><Button testID="settings-skill-file-retry" class={settingsAction} onPress={() => { void load(); }}><Text class="text-foreground">{t('settings.voice.volcengine.retry')}</Text></Button></If>
      <If when={loaded()}>
      <SettingsField label={t('settings.skills.page.fileDialog.field.filePath')}>
        <SettingsTextInput accessibilityLabel={t('settings.skills.page.fileDialog.field.filePath')} value={path()} disabled={existing() || state.busy()} autoCapitalize="none" autoCorrect={false} onChange={next => path.set(next)} />
      </SettingsField>
      <SettingsGroup label={t('settings.skills.page.fileDialog.field.content')}><SettingsRow layout="flush">
        <If when={props.readOnly} else={() => <SettingsTextInput testID="settings-skill-file-content" accessibilityLabel={t('settings.skills.page.fileDialog.field.content')} value={content()} multiline inputStyle={nativeEditorTextStyle()}
          autoCapitalize="none" autoCorrect={false} disabled={state.busy() || props.disabled} onChange={next => content.set(next)} />}>
          <TextView markdown={content()} selectable styles={nativeCodeTextViewStyles()} class="text-foreground" />
        </If>
      </SettingsRow></SettingsGroup>
      </If>
    </Scroll><If when={!loaded() && !readError()}><SettingsSheetLoading /></If></Sheet>
  </>;
}
