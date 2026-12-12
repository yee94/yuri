import { cleanup, platform, Scroll, signal, Text } from 'nsh';
import { token } from './appearance-colors';
import { Button, TextView } from 'nsh/base';
import { NativeSheet as Sheet } from './native-sheet';
import { t } from './i18n';
import { nativeCodeTextViewStyles } from './appearance';
import { Icon } from './Icon';
import { nativeEditorTextStyle } from './native-editor-style';
import { text, type Row } from './model';
import { confirmSettingsAction, createStore, SettingsActionButton, SettingsConfirmButton, SettingsEditorSheetHeader, SettingsFeedback, SettingsGroup, SettingsInputRow, SettingsRow, SettingsSheetLoading, SettingsTextInput, settingsCanvasStyle, settingsPageContent, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { scopedSettingsPath, settingsObject } from './settings-protocol';

export function SettingsSkillFiles(props: { name: string; directory?: string; files: Row[]; create?: boolean; disabled?: boolean; readOnly?: boolean; onDraft: (files: { path: string; content: string }[]) => void }) {
  const state = settingsPageLifetime();
  const [s, setS] = createStore({ files: props.files, editor: false, path: '', existing: false, loaded: false, loading: false, readError: false, pending: [] as { path: string; content: string }[] });
  const content = signal('');
  let readSequence = 0;
  cleanup(() => { readSequence++; });
  const endpoint = (file: string) => scopedSettingsPath(`/api/config/skills/${encodeURIComponent(props.name)}/files/${encodeURIComponent(file)}`, props.directory);

  function open(file?: Row) {
    if (s.editor() || state.busy() || props.disabled) return;
    const filePath = text(file?.path);
    state.error.set(''); state.notice.set('');
    content.set(props.create && file ? s.pending().find(i => i.path === filePath)?.content || '' : '');
    setS({ path: filePath, existing: !!file, loaded: !file || !!props.create, readError: false, editor: true });
  }
  const close = () => { readSequence++; setS({ loading: false, editor: false }); };

  async function load() {
    const op = state.operation();
    if (!s.editor() || s.loaded() || s.loading() || !op?.current()) return;
    const ticket = ++readSequence, current = () => ticket === readSequence && s.editor() && op.current();
    setS({ loading: true, readError: false });
    try {
      const body = settingsObject(await op.request(endpoint(s.path())));
      if (!current()) return;
      if (typeof body.content !== 'string') throw new Error('invalid-skill-file');
      content.set(body.content); setS('loaded', true);
    } catch { if (current()) setS('readError', true); }
    finally { if (ticket === readSequence) setS('loading', false); }
  }
  state.observeOperation(op => { readSequence++; setS('loading', false); if (op && s.editor() && !s.loaded()) void load(); });

  async function save(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current() || !s.loaded() || props.readOnly || props.disabled) return;
    await state.perform(async op => {
      const nextPath = s.path().trim();
      if (!nextPath || nextPath.startsWith('/') || nextPath.includes('\\') || nextPath.split('/').some(p => p === '..' || p === '.')) throw new Error(t('settings.skills.page.toast.fileNameRequired'));
      if (!s.existing() && s.files().some(i => i.path === nextPath)) throw new Error(t('settings.skills.page.toast.fileExists'));
      if (props.create) { const next = [...s.pending().filter(i => i.path !== nextPath), { path: nextPath, content: content() }]; setS('pending', next); props.onDraft(next); }
      else await op.transaction(endpoint(nextPath), 'PUT', { content: content() });
      setS({ ...(!s.existing() ? { files: [...s.files(), { path: nextPath, name: nextPath }] } : {}), editor: false });
      state.notice.set(t('settings.skills.page.toast.fileUpdated', { path: nextPath }));
    }, operation);
  }

  return <>
    <SettingsFeedback state={state} />
    <SettingsGroup label={t('settings.skills.page.section.supportingFiles')} actions={props.readOnly ? undefined : <SettingsActionButton label={t('settings.skills.page.actions.addFile')} disabled={state.busy() || props.disabled} onPress={() => open()} />}>
      <Each of={s.files()} key={file => text(file.path)}>{(file, i) => <SettingsRow label={text(file().path)} separated={i() > 0} labelDisabled={state.busy() || props.disabled} onLabelPress={() => open(file())}>
        <If when={!props.readOnly}><Button class={platform?.desktop === true ? 'size-7 rounded-md items-center justify-center hover:bg-accent disabled:opacity-40' : 'size-11 rounded-full items-center justify-center disabled:opacity-40'} activeStyle={{ backgroundColor: token('accent') }} accessibilityLabel={t('settings.common.actions.delete')} disabled={state.busy() || props.disabled}
          onPress={() => { void state.perform(async op => {
            if (props.readOnly || props.disabled) return;
            const filePath = text(file().path);
            if (!(await confirmSettingsAction({ title: t('settings.skills.page.deleteFileDialog.title'), description: t('settings.skills.page.deleteFileDialog.description', { path: filePath }), confirmLabel: t('settings.common.actions.delete'), confirmId: 'delete', current: op.current }))) return;
            if (props.create) { const next = s.pending().filter(x => x.path !== filePath); setS('pending', next); props.onDraft(next); }
            else await op.transaction(endpoint(filePath), 'DELETE');
            setS('files', s.files().filter(x => x.path !== filePath));
          }); }}><Icon name="delete-bin" size={platform?.desktop === true ? 15 : 20} color={token('destructive')} /></Button></If>
      </SettingsRow>}</Each>
      <If when={!s.files().length}><SettingsRow description={t('settings.skills.page.supportingFiles.empty')} /></If>
    </SettingsGroup>
    <Sheet open={s.editor()} onOpen={() => { void load(); }} onOpenChange={e => { if (!e.open && !state.busy()) close(); }} closeOnSwipe={!state.busy()} closeOnEscape={!state.busy()} closeOnBackdropPress={!state.busy()} popupStyle={settingsCanvasStyle()} detents={[.8, 1]}>
      <SettingsEditorSheetHeader title={t('settings.skills.page.section.supportingFiles')} onClose={close} closeDisabled={state.busy()}
        actions={<If when={!props.readOnly}><SettingsConfirmButton testID="settings-skill-file-save" disabled={!s.loaded() || state.busy() || props.disabled} onPress={() => { void save(); }} label={t('settings.plugins.page.action.save')} /></If>} />
      <Scroll testID="settings-skill-file-editor" class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled">
        <SettingsFeedback state={state} />
        <If when={s.readError()}><Text class="text-sm" style={{ color: token('muted-foreground') }}>{t('filesView.error.readFileFailed')}</Text><SettingsActionButton testID="settings-skill-file-retry" label={t('settings.voice.volcengine.retry')} onPress={() => { void load(); }} /></If>
        <If when={s.loaded()}>
          <SettingsGroup><SettingsInputRow label={t('settings.skills.page.fileDialog.field.filePath')} value={s.path()} disabled={s.existing() || state.busy()} onChange={next => setS('path', next)} /></SettingsGroup>
          <SettingsGroup label={t('settings.skills.page.fileDialog.field.content')}><SettingsRow layout="flush">
            <If when={props.readOnly} else={() => <SettingsTextInput testID="settings-skill-file-content" accessibilityLabel={t('settings.skills.page.fileDialog.field.content')} value={content()} multiline inputStyle={nativeEditorTextStyle()} autoCapitalize="none" autoCorrect={false} disabled={state.busy() || props.disabled} onChange={next => content.set(next)} />}>
              <TextView markdown={content()} selectable styles={{ ...nativeCodeTextViewStyles(), root: { color: token('foreground') } }} />
            </If>
          </SettingsRow></SettingsGroup>
        </If>
      </Scroll><If when={!s.loaded() && !s.readError()}><SettingsSheetLoading /></If>
    </Sheet>
  </>;
}
