import { Scroll, signal, Text, token } from 'nsh';
import { AlertDialog, Button, TextView } from 'nsh/base';
import { NativeSheet as Sheet } from './native-sheet';
import { t } from './i18n';
import { nativeCodeTextViewStyles } from './appearance';
import { Icon } from './Icon';
import { nativeEditorTextStyle } from './native-editor-style';
import { text, type Row } from './model';
import { SettingsActionHeader, SettingsFeedback, SettingsField, SettingsGroup, SettingsRow, SettingsTextInput, settingsAction, settingsPageContent, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { scopedSettingsPath, settingsObject } from './settings-protocol';

export function SettingsSkillFiles(props: { name: string; directory?: string; files: Row[]; create?: boolean; disabled?: boolean; readOnly?: boolean; onDraft: (files: { path: string; content: string }[]) => void }) {
  const state = settingsPageLifetime(), files = signal(props.files), editor = signal(false), path = signal(''), content = signal(''), existing = signal(false);

  const pending = signal<{ path: string; content: string }[]>([]);
  const endpoint = (file: string) => scopedSettingsPath(`/api/config/skills/${encodeURIComponent(props.name)}/files/${encodeURIComponent(file)}`, props.directory);
  async function open(file?: Row, operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    await state.perform(async (operation) => {
      const filePath = text(file?.path);
      path.set(filePath); existing.set(!!file); content.set('');
      if (file) {
        if (props.create) content.set(pending().find(item => item.path === filePath)?.content || '');
        else {
          const body = settingsObject(await operation.request(endpoint(filePath)));
          if (!operation.current()) return;
          content.set(text(body.content));
        }
      }
      editor.set(true);
    }, operation);
  }
  async function save(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    if (props.readOnly || props.disabled) return;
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
    <Button class={settingsAction} disabled={state.busy() || props.disabled} onPress={() => { void open(); }}><Text class="text-foreground">{t('settings.skills.page.actions.addFile')}</Text></Button>
  </If>;
  return <>
    <SettingsFeedback state={state} />
    <SettingsGroup label={t('settings.skills.page.section.supportingFiles')} actions={props.readOnly ? undefined : add()}>
      <Each of={files()} key={file => text(file.path)}>{(file, index) => <SettingsRow label={text(file().path)} separated={index() > 0}
        labelDisabled={state.busy() || props.disabled} onLabelPress={() => { void open(file()); }}>
        <If when={!props.readOnly}><Button class="size-11 rounded-xl items-center justify-center active:bg-accent disabled:opacity-40"
          accessibilityLabel={t('settings.common.actions.delete')} disabled={state.busy() || props.disabled} onPress={() => { void state.perform(async (operation) => {
        if (props.readOnly || props.disabled) return;
        const filePath = text(file().path);
        const choice = await AlertDialog.show({ title: t('settings.skills.page.deleteFileDialog.title'), description: t('settings.skills.page.deleteFileDialog.description', { path: filePath }), actions: [{ id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' }, { id: 'delete', label: t('settings.common.actions.delete'), role: 'destructive' }] });
        if (choice.action !== 'delete' || !operation.current()) return;
        if (props.create) { const next = pending().filter(item => item.path !== filePath); pending.set(next); props.onDraft(next); }
        else await operation.transaction(endpoint(filePath), 'DELETE');
        files.set(files().filter(item => item.path !== filePath));
      }); }}><Icon name="delete-bin" color={token('destructive')} /></Button></If></SettingsRow>}</Each>
      <If when={!files().length}><SettingsRow description={t('settings.skills.page.supportingFiles.empty')} /></If>
    </SettingsGroup>
    <Sheet open={editor()} onOpenChange={event => editor.set(event.open)} closeOnSwipe popupClass="bg-background rounded-t-3xl" popupStyle={{ height: '80%' }} backdropClass="bg-background/50"><Scroll testID="settings-skill-file-editor" class="flex-1" contentStyle={settingsPageContent()}>
      <SettingsActionHeader actions={<>
        <Button class={settingsAction} disabled={state.busy()} onPress={() => editor.set(false)}><Text class="text-foreground">{t('settings.common.actions.cancel')}</Text></Button>
        <If when={!props.readOnly}><Button testID="settings-skill-file-save" class={settingsAction} disabled={state.busy() || props.disabled} onPress={() => { void save(); }}><Text class="text-foreground">{t('settings.plugins.page.action.save')}</Text></Button></If>
      </>} />
      <SettingsFeedback state={state} />
      <SettingsField label={t('settings.skills.page.fileDialog.field.filePath')}>
        <SettingsTextInput accessibilityLabel={t('settings.skills.page.fileDialog.field.filePath')} value={path()} disabled={existing() || state.busy()} autoCapitalize="none" autoCorrect={false} onChange={next => path.set(next)} />
      </SettingsField>
      <SettingsGroup label={t('settings.skills.page.fileDialog.field.content')}><SettingsRow layout="flush">
        <If when={props.readOnly} else={() => <SettingsTextInput testID="settings-skill-file-content" accessibilityLabel={t('settings.skills.page.fileDialog.field.content')} value={content()} multiline inputStyle={nativeEditorTextStyle()}
          autoCapitalize="none" autoCorrect={false} disabled={state.busy() || props.disabled} onChange={next => content.set(next)} />}>
          <TextView markdown={content()} selectable styles={nativeCodeTextViewStyles()} class="text-foreground" />
        </If>
      </SettingsRow></SettingsGroup>
    </Scroll></Sheet>
  </>;
}
