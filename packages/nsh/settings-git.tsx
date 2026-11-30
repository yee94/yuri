import { effect, Keyboard, Scroll, signal, Text, token, untracked, View, type ScrollRef } from 'nsh';
import { AlertDialog, Button } from 'nsh/base';
import { t } from './i18n';
import { Icon } from './Icon';
import { text, type Row } from './model';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { SettingsActionHeader, SettingsFeedback, SettingsGroup, SettingsRow, SettingsSelect, SettingsToggleRow, SettingsValue, settingsAction, settingsPageContent, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { settingsObject, settingsRows } from './settings-protocol';
import { SettingsGitHub } from './settings-github';
import { SettingsGitCredentials } from './settings-git-credentials';
import { GitIdentityFields, gitIdentityColor } from './settings-git-fields';
import { createSettingsTargetNavigation } from './settings-search-core';
import { NativeSheet } from './native-sheet';

const gitProfilesRevision = signal({ key: '', serial: 0 });

const identityIcons: Record<string, Parameters<typeof Icon>[0]['name']> = {
  branch: 'git-branch', briefcase: 'briefcase', house: 'home', graduation: 'graduation-cap', code: 'code', heart: 'heart',
};
export function SettingsGit(props: SettingsCallbacks & SettingsRoute & { active?: boolean }) {
  const editing = !!props.entity || !!props.create;
  const readOnly = !props.create && props.entity === 'global';
  const selected = signal<SettingsRoute | null>(null);
  const editorOpen = signal(editing);
  const state = settingsPageLifetime(), profiles = signal<Row[]>([]), global = signal<Row>({}), draft = signal<Row>({ id: props.entity || `profile-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`, name: '', userName: '', userEmail: '', authType: 'ssh', signCommits: false, color: 'keyword', icon: 'branch' });
  const pending = signal<{ method: string; body?: Row; id: string } | null>(null);
  const completed = signal(false);
  let readVersion = 0;
  const changed = () => gitProfilesRevision.set({ key: state.identityKey, serial: gitProfilesRevision().serial + 1 });
  function closeEditor() {
    if (!editorOpen()) return;
    Keyboard.dismiss();
    editorOpen.set(false);
  }
  function adopted() { completed.set(true); pending.set(null); changed(); closeEditor(); }
  function reconcile(rows: Row[]) {
    const expected = pending(); if (!expected) return;
    if (expected.method === 'DELETE' ? !rows.some(row => row.id === expected.id) : rows.some(row => row.id === expected.id && Object.entries(expected.body || {}).every(([key, value]) => row[key] === value))) adopted();
    else throw new Error(t('settings.github.native.unknown'));
  }

  let scroll!: ScrollRef;
  const navigation = createSettingsTargetNavigation(() => scroll, state.current, () => state.operation()?.current ?? (() => false));
  const defaultID = signal(''), preferences = signal<Row>({});
  const update = (key: string, value: unknown) => { if (!editorOpen() || readOnly || !state.current() || state.busy() || pending() || completed()) return; draft.set({ ...draft(), [key]: value }); };
  async function load(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    await state.perform(async (operation) => {
      const ticket = ++readVersion;
      const values = await Promise.all([operation.request('/api/git/identities'), operation.request('/api/git/global-identity'), operation.request('/api/config/settings')]);
      if (!operation.current() || ticket !== readVersion) return;
      const rows = settingsRows(values[0]), settings = settingsObject(values[2]);
      profiles.set(rows); if (values[1]) global.set(settingsObject(values[1]));
      defaultID.set(text(settings.defaultGitIdentityId));
      if (!state.ready()) preferences.set({ gitmojiEnabled: settings.gitmojiEnabled === true, filesViewShowGitignored: settings.filesViewShowGitignored === true, gitChangesViewMode: settings.gitChangesViewMode || 'flat' });
      if (props.entity && !readOnly && !state.ready()) { const item = rows.find(row => row.id === props.entity); if (!item) throw new Error(t('common.unavailable')); draft.set(item); }
      state.ready.set(true);
      reconcile(rows);
    }, operation);
  }
  void load();
  state.observeOperation(operation => { if (operation) void load(operation); });
  let seenRevision = gitProfilesRevision().serial;
  let refreshNeeded = false, previouslyActive = props.active === true;
  effect(() => {
    const revision = gitProfilesRevision(), active = props.active === true, busy = state.busy(), current = state.current();
    const changedRevision = revision.serial !== seenRevision && revision.key === state.identityKey;
    if (changedRevision || active && !previouslyActive) refreshNeeded = true;
    previouslyActive = active;
    if (!editing && refreshNeeded && !busy && current) { seenRevision = revision.serial; refreshNeeded = false; untracked(() => { void load(); }); }
  });
  async function save(operation: SettingsOperation | null = state.operation()) {
    if (!editorOpen() || readOnly || !operation?.current()) return;
    await state.perform(async (operation) => {
      if (completed()) return;
      if (pending()) {
        const rows = settingsRows(await operation.request('/api/git/identities'));
        if (operation.current()) reconcile(rows);
        return;
      }
      const value = draft();
      if (!text(value.userName).trim() || !text(value.userEmail).trim()) throw new Error(t('settings.gitIdentities.editor.toast.userNameEmailRequired'));
      if (value.authType === 'token' && !text(value.host).trim()) throw new Error(t('settings.gitIdentities.editor.toast.hostRequiredForToken'));
      if (value.signCommits && !text(value.signingKey).trim()) throw new Error(t('settings.gitIdentities.editor.toast.signingKeyRequired'));
      const body: Row = { id: value.id, name: text(value.name).trim() || text(value.userName).trim(), userName: text(value.userName).trim(), userEmail: text(value.userEmail).trim(), authType: value.authType || 'ssh', signCommits: value.signCommits === true,
        host: value.authType === 'token' ? text(value.host).trim() || null : null, sshKey: value.authType === 'token' ? null : text(value.sshKey).trim() || null, signingKey: text(value.signingKey).trim() || null, color: value.color || 'keyword', icon: value.icon || 'branch' };
      const submission = { id: text(body.id), method: props.create ? 'POST' : 'PUT', body };
      pending.set(submission);
      ++readVersion;
      const result = await operation.transaction(`/api/git/identities${props.create ? '' : '/' + encodeURIComponent(props.entity || '')}`, submission.method, body);
      if (!operation.current()) return;
      if (!Object.entries(body).every(([key, value]) => result[key] === value)) throw new Error(t('settings.github.native.unknown'));
      adopted();
    }, operation);
  }
  const editorDisabled = () => state.busy() || !!pending() || completed();
  async function remove() {
    if (!editorOpen() || readOnly || props.create) return;
    await state.perform(async operation => {
      if (pending() || completed()) return;
      const answer = await AlertDialog.show({ title: t('settings.common.actions.delete'), actions: [
        { id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' },
        { id: 'delete', label: t('settings.common.actions.delete'), role: 'destructive' },
      ] });
      if (answer.action !== 'delete' || !operation.current()) return;
      pending.set({ id: props.entity || '', method: 'DELETE' }); ++readVersion;
      await operation.transaction(`/api/git/identities/${encodeURIComponent(props.entity || '')}`, 'DELETE');
      if (operation.current()) adopted();
    });
  }
  const profileName = (row: Row) => text(row.name) || text(row.userName) || text(row.userEmail);
  const hasGlobal = () => !!profileName(global());
  const canClose = () => !state.busy();
  const cancel = () => { if (canClose()) closeEditor(); };
  const title = () => t(readOnly ? 'settings.gitIdentities.editor.title.globalIdentity' : props.create ? 'settings.gitIdentities.editor.title.newIdentity' : 'settings.gitIdentities.editor.title.editIdentity');
  const description = () => t(readOnly ? 'settings.gitIdentities.editor.description.globalReadOnly' : props.create ? 'settings.gitIdentities.editor.description.newProfile' : 'settings.gitIdentities.editor.description.editProfile');
  if (editing) return <NativeSheet testID="settings-git-editor" open={editorOpen()} detents={[.85, 1]} popupClass="bg-background"
    closeOnSwipe={canClose()} closeOnEscape={canClose()} closeOnBackdropPress={canClose()}
    onOpenChange={event => { if (!event.open) cancel(); }} onClose={props.onBack}>
    <Scroll testID="settings-git-editor-scroll" class="flex-1" keyboardDismissMode="interactive" keyboardShouldPersistTaps="handled" contentStyle={settingsPageContent()}>
      <SettingsActionHeader actions={<If when={state.ready() && !readOnly}><View class="flex-row items-center gap-2">
        <If when={!props.create}><Button testID="settings-git-delete" class="size-9 items-center justify-center" accessibilityLabel={t('settings.common.actions.delete')} disabled={editorDisabled()} onPress={() => { void remove(); }}><Icon name="delete-bin" color={token('destructive')} /></Button></If>
        <Button testID="settings-git-save" class={settingsAction} disabled={state.busy()} onPress={() => { void save(); }}><Text class="text-foreground">{t(pending() ? 'settings.voice.volcengine.retry' : props.create ? 'settings.gitIdentities.editor.actions.create' : 'settings.gitIdentities.editor.actions.save')}</Text></Button>
      </View></If>}>
        <Text class="text-foreground">{title()}</Text>
        <Text class="text-xs text-muted-foreground">{description()}</Text>
      </SettingsActionHeader>
      <SettingsFeedback state={state} retry={!state.ready() ? () => { void load(); } : undefined} />
      <If when={state.ready()}>
        <If when={readOnly} else={<GitIdentityFields draft={draft()} disabled={editorDisabled()} onChange={update} onSignCommits={next => update('signCommits', next)} />}>
          <SettingsGroup>
            <SettingsRow label={t('settings.gitIdentities.editor.field.userName')}><SettingsValue>{text(global().userName)}</SettingsValue></SettingsRow>
            <SettingsRow label={t('settings.gitIdentities.editor.field.emailAddress')} separated><SettingsValue>{text(global().userEmail)}</SettingsValue></SettingsRow>
          </SettingsGroup>
        </If>
      </If>
      <View class="flex-row justify-end"><Button testID="settings-git-cancel" class="min-h-9 justify-center" disabled={!canClose()} onPress={cancel}>
        <Text class="text-foreground">{t(readOnly ? 'settings.gitIdentities.editor.actions.close' : 'settings.common.actions.cancel')}</Text>
      </Button></View>
    </Scroll>
  </NativeSheet>;
  function openEditor(entry: SettingsRoute) {
    if (selected() || !state.current()) return;
    Keyboard.dismiss();
    selected.set(entry);
  }
  return <><Scroll ref={scroll} onScroll={navigation.onScroll} class="flex-1" keyboardShouldPersistTaps="handled" contentStyle={settingsPageContent()}>
    <SettingsFeedback state={state} retry={!state.ready() ? () => { void load(); } : undefined} />
    <SettingsGitHub active={props.active === true} target={props.target} onReveal={node => { void navigation.reveal(node); }} />
    <If when={state.ready()}>
      <SettingsGroup label={t('settings.gitIdentities.page.section.title')} actions={<Button testID="settings-git-new" class="min-h-9 flex-row items-center gap-1" onPress={() => openEditor({ page: 'git', create: true })}><Icon name="add" size={16} /><Text class="text-foreground">{t('settings.common.badge.new')}</Text></Button>}>
        <If when={hasGlobal()}>
          <SettingsRow label={profileName(global())} description={text(global().userEmail)} onLabelPress={() => openEditor({ page: 'git', entity: 'global' })}>
            <Text class="text-xs text-muted-foreground">{t('settings.agents.sidebar.badge.system')}</Text>
            <If when={defaultID() === 'global'}><Text class="text-xs text-muted-foreground">{t('settings.gitIdentities.page.badge.default')}</Text></If>
          </SettingsRow>
        </If>
        <Each of={profiles()} key={row => text(row.id)}>{(profile, index) => <SettingsRow separated={hasGlobal() || index() > 0} layout="stacked">
          <Button testID={`settings-git-identity-${text(profile().id)}`} class="min-w-0 flex-row items-center gap-3" onPress={() => openEditor({ page: 'git', entity: text(profile().id) })}>
            <Icon name={identityIcons[text(profile().icon)] ?? 'git-branch'} size={16} color={gitIdentityColor(text(profile().color))} />
            <View class="flex-1 min-w-0">
              <Text class="text-sm text-foreground" style={{ numberOfLines: 1 }}>{profileName(profile())}</Text>
              <Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>{profile().authType === 'token' ? text(profile().host) || text(profile().userEmail) : text(profile().userEmail)}</Text>
            </View>
            <Text class="text-xs text-muted-foreground">{profile().authType === 'token' ? t('settings.gitIdentities.editor.field.authToken') : 'SSH'}</Text>
            <If when={defaultID() === profile().id}><Text class="text-xs text-muted-foreground">{t('settings.gitIdentities.page.badge.default')}</Text></If>
          </Button>
        </SettingsRow>}</Each>
        <If when={!hasGlobal() && !profiles().length}><SettingsRow label={t('settings.gitIdentities.page.empty.title')} description={t('settings.gitIdentities.page.empty.description')} layout="stacked" /></If>
        <SettingsRow label={t('settings.gitIdentities.page.badge.default')} separated>
          <SettingsSelect label={t('settings.gitIdentities.page.badge.default')} value={defaultID()} disabled={state.busy()} searchable items={[{ value: '', title: t('settings.yuri.defaults.option.default') }, { value: 'global', title: t('settings.gitIdentities.editor.description.globalReadOnly') }, ...profiles().map(row => ({ value: text(row.id), title: text(row.name) }))]} onChange={next => { void state.perform(async (operation) => { await operation.transaction('/api/config/settings', 'PUT', { defaultGitIdentityId: next }); defaultID.set(next); }); }} />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGitCredentials active={props.active === true} target={props.target} onReveal={node => { void navigation.reveal(node); }} onSaved={() => { void load(); }} />
      <SettingsGroup label={t('settings.yuri.git.title')} actions={<Button class={settingsAction} disabled={state.busy()} onPress={() => { void state.perform(async (operation) => { await operation.transaction('/api/config/settings', 'PUT', preferences()); state.notice.set(t('settings.behavior.page.toast.saved')); }); }}><Text class="text-foreground">{t('settings.plugins.page.action.save')}</Text></Button>}>
        <SettingsRow label={t('settings.yuri.git.changesViewTitle')}>
          <SettingsSelect label={t('settings.yuri.git.changesViewAria')} value={text(preferences().gitChangesViewMode)} disabled={state.busy()} items={[{ value: 'flat', title: t('settings.yuri.git.option.flatList') }, { value: 'tree', title: t('settings.yuri.git.option.treeView') }]} onChange={next => preferences.set({ ...preferences(), gitChangesViewMode: next })} />
        </SettingsRow>
        <SettingsToggleRow separated label={t('settings.yuri.git.enableGitmoji')} accessibilityLabel={t('settings.yuri.git.enableGitmojiAria')} checked={preferences().gitmojiEnabled === true} disabled={state.busy()} onChange={next => preferences.set({ ...preferences(), gitmojiEnabled: next })} />
        <SettingsToggleRow separated label={t('settings.yuri.git.showGitignored')} accessibilityLabel={t('settings.yuri.git.showGitignoredAria')} checked={preferences().filesViewShowGitignored === true} disabled={state.busy()} onChange={next => preferences.set({ ...preferences(), filesViewShowGitignored: next })} />
      </SettingsGroup>
    </If>
  </Scroll>
    <Each of={selected() ? [selected()!] : []}>{selection => {
      const entry = selection();
      return <SettingsGit {...props} {...entry} onBack={() => { if (selected() === entry) selected.set(null); }} />;
    }}</Each>
  </>;
}
