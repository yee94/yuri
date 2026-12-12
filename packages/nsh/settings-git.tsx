import { Keyboard, safeArea, Scroll, Text, View, type ScrollRef } from 'nsh';
import { token } from './appearance-colors';
import { Button } from 'nsh/base';
import { t } from './i18n';
import { Icon } from './Icon';
import { text, type Row } from './model';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { confirmSettingsAction, createStore, SettingsActionButton, SettingsConfirmButton, SettingsEditorSheetHeader, SettingsFeedback, SettingsGroup, SettingsRow, SettingsSelectRow, SettingsToggleRow, SettingsValue, settingsCanvasStyle, settingsPageContent, settingsPageLifetime, useSettingsInvalidation, type SettingsOperation } from './settings-controls';
import { settingsObject, settingsRows } from './settings-protocol';
import { SettingsGitHub } from './settings-github';
import { SettingsGitCredentials } from './settings-git-credentials';
import { GitIdentityFields, gitIdentityColor } from './settings-git-fields';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { createSettingsTargetNavigation } from './settings-search-core';
import { NativeSheet } from './native-sheet';

const identityIcons: Record<string, Parameters<typeof Icon>[0]['name']> = { branch: 'git-branch', briefcase: 'briefcase', house: 'home', graduation: 'graduation-cap', code: 'code', heart: 'heart' };

export function SettingsGit(props: SettingsCallbacks & SettingsRoute & { active?: boolean }) {
  const editing = !!props.entity || !!props.create, readOnly = !props.create && props.entity === 'global', state = settingsPageLifetime();
  const [s, setS] = createStore({
    selected: null as SettingsRoute | null, editorOpen: editing, profiles: [] as Row[], global: {} as Row, defaultID: '', preferences: {} as Row,
    draft: { id: props.entity || `profile-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`, name: '', userName: '', userEmail: '', authType: 'ssh', signCommits: false, color: 'keyword', icon: 'branch' } as Row,
    pending: null as { method: string; body?: Row; id: string } | null, completed: false,
  });
  let readVersion = 0, scroll!: ScrollRef;
  const closeEditor = () => { if (s.editorOpen()) { Keyboard.dismiss(); setS('editorOpen', false); } };
  const changed = useSettingsInvalidation({ key: ['settings', 'git-profiles', state.identityKey], enabled: () => !editing, active: () => props.active === true, busy: state.busy, current: state.current, onRefresh: () => { void load(); } });
  const adopted = () => { setS({ completed: true, pending: null }); changed(); closeEditor(); };
  const reconcile = (rows: Row[]) => {
    const exp = s.pending(); if (!exp) return;
    if (exp.method === 'DELETE' ? !rows.some(r => r.id === exp.id) : rows.some(r => r.id === exp.id && Object.entries(exp.body || {}).every(([k, v]) => r[k] === v))) adopted();
    else throw new Error(t('settings.github.native.unknown'));
  };
  const navigation = createSettingsTargetNavigation(() => scroll, state.current, () => state.operation()?.current ?? (() => false), androidNavigationHeaderTopInset);
  const update = (key: string, value: unknown) => { if (s.editorOpen() && !readOnly && state.current() && !state.busy() && !s.pending() && !s.completed()) setS('draft', { ...s.draft(), [key]: value }); };

  const load = (op: SettingsOperation | null = state.operation()) => !op?.current() ? Promise.resolve() : state.perform(async lane => {
    const ticket = ++readVersion;
    const [rawProfiles, rawGlobal, rawSettings] = await Promise.all([lane.request('/api/git/identities'), lane.request('/api/git/global-identity'), lane.request('/api/config/settings')]);
    if (!lane.current() || ticket !== readVersion) return;
    const rows = settingsRows(rawProfiles), settings = settingsObject(rawSettings);
    setS({ profiles: rows, defaultID: text(settings.defaultGitIdentityId), ...(rawGlobal ? { global: settingsObject(rawGlobal) } : {}), ...(!state.ready() ? { preferences: { gitmojiEnabled: settings.gitmojiEnabled === true, filesViewShowGitignored: settings.filesViewShowGitignored === true, gitChangesViewMode: settings.gitChangesViewMode || 'flat' } } : {}) });
    if (props.entity && !readOnly && !state.ready()) { const item = rows.find(r => r.id === props.entity); if (!item) throw new Error(t('common.unavailable')); setS('draft', item); }
    state.ready.set(true); reconcile(rows);
  }, op);
  void load();
  state.observeOperation(op => { if (op) void load(op); });

  const save = (op: SettingsOperation | null = state.operation()) => !s.editorOpen() || readOnly || !op?.current() ? Promise.resolve() : state.perform(async lane => {
    if (s.completed()) return;
    if (s.pending()) { const rows = settingsRows(await lane.request('/api/git/identities')); if (lane.current()) reconcile(rows); return; }
    const v = s.draft();
    if (!text(v.userName).trim() || !text(v.userEmail).trim()) throw new Error(t('settings.gitIdentities.editor.toast.userNameEmailRequired'));
    if (v.authType === 'token' && !text(v.host).trim()) throw new Error(t('settings.gitIdentities.editor.toast.hostRequiredForToken'));
    if (v.signCommits && !text(v.signingKey).trim()) throw new Error(t('settings.gitIdentities.editor.toast.signingKeyRequired'));
    const body: Row = { id: v.id, name: text(v.name).trim() || text(v.userName).trim(), userName: text(v.userName).trim(), userEmail: text(v.userEmail).trim(), authType: v.authType || 'ssh', signCommits: v.signCommits === true, host: v.authType === 'token' ? text(v.host).trim() || null : null, sshKey: v.authType === 'token' ? null : text(v.sshKey).trim() || null, signingKey: text(v.signingKey).trim() || null, color: v.color || 'keyword', icon: v.icon || 'branch' };
    const sub = { id: text(body.id), method: props.create ? 'POST' : 'PUT', body };
    setS('pending', sub); ++readVersion;
    const result = await lane.transaction(`/api/git/identities${props.create ? '' : '/' + encodeURIComponent(props.entity || '')}`, sub.method, body);
    if (!lane.current()) return;
    if (!Object.entries(body).every(([k, val]) => result[k] === val)) throw new Error(t('settings.github.native.unknown'));
    adopted();
  }, op);
  const editorDisabled = () => state.busy() || !!s.pending() || s.completed();
  const remove = () => !s.editorOpen() || readOnly || props.create ? Promise.resolve() : state.perform(async op => {
    if (s.pending() || s.completed()) return;
    if (!(await confirmSettingsAction({ title: t('settings.common.actions.delete'), confirmLabel: t('settings.common.actions.delete'), confirmId: 'delete', current: op.current }))) return;
    setS('pending', { id: props.entity || '', method: 'DELETE' }); ++readVersion;
    await op.transaction(`/api/git/identities/${encodeURIComponent(props.entity || '')}`, 'DELETE');
    if (op.current()) adopted();
  });

  const profileName = (row: Row) => text(row.name) || text(row.userName) || text(row.userEmail), hasGlobal = () => !!profileName(s.global());
  const canClose = () => !state.busy(), cancel = () => { if (canClose()) closeEditor(); };
  const title = () => t(readOnly ? 'settings.gitIdentities.editor.title.globalIdentity' : props.create ? 'settings.gitIdentities.editor.title.newIdentity' : 'settings.gitIdentities.editor.title.editIdentity');
  const description = () => t(readOnly ? 'settings.gitIdentities.editor.description.globalReadOnly' : props.create ? 'settings.gitIdentities.editor.description.newProfile' : 'settings.gitIdentities.editor.description.editProfile');

  if (editing) return <NativeSheet testID="settings-git-editor" open={s.editorOpen()} detents={[.85, 1]} popupStyle={settingsCanvasStyle()} closeOnSwipe={canClose()} closeOnEscape={canClose()} closeOnBackdropPress={canClose()} onOpenChange={e => { if (!e.open) cancel(); }} onClose={props.onBack}>
    <SettingsEditorSheetHeader title={title()} closeTestID="settings-git-cancel" onClose={cancel} closeDisabled={!canClose()} actions={<If when={state.ready() && !readOnly}><View class="flex-row items-center gap-1">
      <If when={!props.create}><Button testID="settings-git-delete" class="size-9 items-center justify-center" accessibilityLabel={t('settings.common.actions.delete')} disabled={editorDisabled()} onPress={() => { void remove(); }}><Icon name="delete-bin" color={token('destructive')} /></Button></If>
      <SettingsConfirmButton testID="settings-git-save" icon={s.pending() ? 'refresh' : 'check'} label={t(s.pending() ? 'settings.voice.volcengine.retry' : props.create ? 'settings.gitIdentities.editor.actions.create' : 'settings.gitIdentities.editor.actions.save')} disabled={state.busy()} onPress={() => { void save(); }} />
    </View></If>} />
    <Scroll testID="settings-git-editor-scroll" class="flex-1" keyboardDismissMode="interactive" keyboardShouldPersistTaps="handled" contentStyle={settingsPageContent(safeArea().bottom)}>
      <Text class="text-xs" style={{ color: token('muted-foreground') }}>{description()}</Text>
      <SettingsFeedback state={state} />
      <If when={state.ready()}><If when={readOnly} else={<GitIdentityFields draft={s.draft()} disabled={editorDisabled()} onChange={update} onSignCommits={next => update('signCommits', next)} />}>
        <SettingsGroup><SettingsRow label={t('settings.gitIdentities.editor.field.userName')}><SettingsValue>{text(s.global().userName)}</SettingsValue></SettingsRow><SettingsRow label={t('settings.gitIdentities.editor.field.emailAddress')} separated><SettingsValue>{text(s.global().userEmail)}</SettingsValue></SettingsRow></SettingsGroup>
      </If></If>
    </Scroll>
  </NativeSheet>;

  const openEditor = (entry: SettingsRoute) => { if (!s.selected() && state.current()) { Keyboard.dismiss(); setS('selected', entry); } };
  return <><Scroll ref={scroll} onScroll={navigation.onScroll} class="flex-1" keyboardShouldPersistTaps="handled" contentStyle={settingsPageContent()}>
    <SettingsFeedback state={state} />
    <SettingsGitHub active={props.active === true} target={props.target} onReveal={node => { void navigation.reveal(node); }} />
    <If when={state.ready()}>
      <SettingsGroup label={t('settings.gitIdentities.page.section.title')} actions={<SettingsActionButton testID="settings-git-new" compact icon="add" label={t('settings.common.badge.new')} onPress={() => openEditor({ page: 'git', create: true })} />}>
        <If when={hasGlobal()}><SettingsRow label={profileName(s.global())} description={text(s.global().userEmail)} onLabelPress={() => openEditor({ page: 'git', entity: 'global' })}>
          <Text class="text-xs" style={{ color: token('muted-foreground') }}>{t('settings.agents.sidebar.badge.system')}</Text>
          <If when={s.defaultID() === 'global'}><Text class="text-xs" style={{ color: token('muted-foreground') }}>{t('settings.gitIdentities.page.badge.default')}</Text></If>
        </SettingsRow></If>
        <Each of={s.profiles()} key={r => text(r.id)}>{(p, i) => <SettingsRow separated={hasGlobal() || i() > 0} layout="stacked"><Button testID={`settings-git-identity-${text(p().id)}`} class="min-w-0 flex-row items-center gap-3" onPress={() => openEditor({ page: 'git', entity: text(p().id) })}>
          <Icon name={identityIcons[text(p().icon)] ?? 'git-branch'} size={16} color={gitIdentityColor(text(p().color))} />
          <View class="flex-1 min-w-0"><Text class="text-sm" style={{ color: token('foreground'), numberOfLines: 1 }}>{profileName(p())}</Text><Text class="text-xs" style={{ color: token('muted-foreground'), numberOfLines: 1 }}>{p().authType === 'token' ? text(p().host) || text(p().userEmail) : text(p().userEmail)}</Text></View>
          <Text class="text-xs" style={{ color: token('muted-foreground') }}>{p().authType === 'token' ? t('settings.gitIdentities.editor.field.authToken') : 'SSH'}</Text>
          <If when={s.defaultID() === p().id}><Text class="text-xs" style={{ color: token('muted-foreground') }}>{t('settings.gitIdentities.page.badge.default')}</Text></If>
        </Button></SettingsRow>}</Each>
        <If when={!hasGlobal() && !s.profiles().length}><SettingsRow label={t('settings.gitIdentities.page.empty.title')} description={t('settings.gitIdentities.page.empty.description')} layout="stacked" /></If>
        <SettingsSelectRow label={t('settings.gitIdentities.page.badge.default')} separated value={s.defaultID()} disabled={state.busy()} searchable items={[{ value: '', title: t('settings.yuri.defaults.option.default') }, { value: 'global', title: t('settings.gitIdentities.editor.description.globalReadOnly') }, ...s.profiles().map(r => ({ value: text(r.id), title: text(r.name) }))]} onChange={next => { void state.perform(async op => { await op.transaction('/api/config/settings', 'PUT', { defaultGitIdentityId: next }); setS('defaultID', next); }); }} />
      </SettingsGroup>
      <SettingsGitCredentials active={props.active === true} target={props.target} onReveal={node => { void navigation.reveal(node); }} onSaved={() => { void load(); }} />
      <SettingsGroup label={t('settings.yuri.git.title')} actions={<SettingsConfirmButton testID="settings-git-preferences-save" label={t('settings.plugins.page.action.save')} disabled={state.busy()} onPress={() => { void state.perform(async op => { await op.transaction('/api/config/settings', 'PUT', s.preferences()); state.notice.set(t('settings.behavior.page.toast.saved')); }); }} />}>
        <SettingsSelectRow label={t('settings.yuri.git.changesViewTitle')} selectLabel={t('settings.yuri.git.changesViewAria')} value={text(s.preferences().gitChangesViewMode)} disabled={state.busy()} items={[{ value: 'flat', title: t('settings.yuri.git.option.flatList') }, { value: 'tree', title: t('settings.yuri.git.option.treeView') }]} onChange={next => setS('preferences', { ...s.preferences(), gitChangesViewMode: next })} />
        <SettingsToggleRow separated label={t('settings.yuri.git.enableGitmoji')} accessibilityLabel={t('settings.yuri.git.enableGitmojiAria')} checked={s.preferences().gitmojiEnabled === true} disabled={state.busy()} onChange={next => setS('preferences', { ...s.preferences(), gitmojiEnabled: next })} />
        <SettingsToggleRow separated label={t('settings.yuri.git.showGitignored')} accessibilityLabel={t('settings.yuri.git.showGitignoredAria')} checked={s.preferences().filesViewShowGitignored === true} disabled={state.busy()} onChange={next => setS('preferences', { ...s.preferences(), filesViewShowGitignored: next })} />
      </SettingsGroup>
    </If>
  </Scroll><Each of={s.selected() ? [s.selected()!] : []}>{sel => { const entry = sel(); return <SettingsGit {...props} {...entry} onBack={() => { if (s.selected() === entry) setS('selected', null); }} />; }}</Each></>;
}
