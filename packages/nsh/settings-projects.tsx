import { effect, platform, Scroll, signal, Text, untracked, View } from 'nsh';
import { AlertDialog, Button } from 'nsh/base';
import { NavPage } from './navigation-page';
import { NativeSheet as Sheet } from './native-sheet';
import { t } from './i18n';
import { Icon } from './Icon';
import { projectsFrom, record, text, type Row } from './model';
import { app } from './state';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { createSettingsHeader, SettingsConfirmButton, SettingsPageActions, SettingsFeedback, SettingsGroup, SettingsRow, SettingsSelect, SettingsSheetLoading, SettingsTextInput, SettingsToggleRow, settingsAction, settingsPageContent, settingsPageLifetime, settingsPullToRefresh, type SettingsOperation } from './settings-controls';
import { readSettingsCollection, settingsObject, settingsRows } from './settings-protocol';
import { settingsProjectColors, settingsProjectIcons, settingsProjectPatch } from './settings-projects-core';
import { createProjectSettingsEditor, emptyProjectSettings, projectSettingsActionIcons, projectSettingsActionsValid, projectSettingsErrorKey, projectSettingsIdentityMatches, projectSettingsSetupEditable, type ProjectSettingsAction, type ProjectSettingsSection } from './project-settings';
import { ProjectWorkspaceFields } from './settings-projects-workspace';
import { listWorkspaceDirectory, patchProjectWorkspace, projectWorkspacePaths, readProjectWorkspace, sameWorkspacePaths } from './settings-projects-workspace-core';

const projectSettingsRevision = signal(0);

type ProjectsProps = SettingsCallbacks & SettingsRoute & { directory?: string; selectedEntity?: string };
type WorkspaceDraft = { baseline: string[]; paths: string[]; verifying: boolean };
export type ProjectSettingsNavigation = { blocked: boolean; back: () => void };

/** The route owner must use this page rather than wrapping the content in another NavPage. */
export function SettingsProjectsPage(props: ProjectsProps) {
  const navigation = signal<ProjectSettingsNavigation>({ blocked: false, back: () => undefined });
  const header = createSettingsHeader();
  return <NavPage title={t('settings.page.projects.title')} headerBackTitle="" overlayContent class="flex-1 bg-background" headerRight={header.render()} popOnBack={!navigation().blocked} popOnSwipe={!navigation().blocked} onBackPress={() => { if (navigation().blocked) navigation().back(); }}>
    <SettingsProjects {...props} registerHeader={header.register} inNavigationBar onNavigation={next => navigation.set(next)} />
  </NavPage>;
}

export function SettingsProjects(props: ProjectsProps & { inNavigationBar?: boolean; onNavigation?: (navigation: ProjectSettingsNavigation) => void }) {
  const isDesktop = () => platform?.desktop === true;
  const state = settingsPageLifetime(), projects = signal<Row[]>([]), draft = signal<Row>({}), changes = signal<Row>({});

  const models = signal<{ value: string; title: string }[]>([]), modelError = signal(''), committed = signal(false);
  const auxiliary = signal(emptyProjectSettings()), confirming = signal(false), expanded = signal<Record<string, boolean>>({});
  const iconPicker = signal<string | null>(null);
  const identityReadback = signal(false), git = signal<boolean | null>(null), gitError = signal('');
  const workspace = signal<WorkspaceDraft | null>(null);
  let editor: ReturnType<typeof createProjectSettingsEditor> | undefined;
  let expectedIdentity: Row | null = null;
  const editing = !!props.entity;
  const value = (key: string) => text(draft()[key]);
  const busy = () => state.busy() || !!auxiliary().busy || confirming();
  const disabled = () => busy() || !state.ready() || committed() || identityReadback() || !!auxiliary().pending;
  const auxiliaryDisabled = (section: ProjectSettingsSection) => busy() || !auxiliary().ready[section] || !!auxiliary().pending;
  const setupInputDisabled = () => confirming() || !projectSettingsSetupEditable(auxiliary());
  const dirty = () => { auxiliary(); return Object.keys(changes()).length > 0 || !!editor?.dirty('actions') || !!editor?.dirty('setup') || !!auxiliary().pending || identityReadback(); };
  const workspaceDirty = () => { const value = workspace(); return !!value && (value.verifying || !sameWorkspacePaths(value.baseline, value.paths)); };
  function update(key: string, next: unknown) {
    if (disabled()) return;
    draft.set({ ...draft(), [key]: next }); changes.set({ ...changes(), [key]: next });
  }
  async function loadModels(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    const directory = value('path');
    const current = () => operation.current() && directory === value('path');
    modelError.set('');
    try {
      const providers = await readSettingsCollection(operation.request, 'providers', directory);
      if (!current()) return;
      models.set(providers.flatMap(provider => Object.entries(record(provider.models)).map(([id, model]) => ({ value: `${text(provider.id)}/${id}`, title: `${text(provider.name) || text(provider.id)} / ${text(record(model).name) || id}` }))));
    } catch { if (current()) modelError.set(t('common.unavailable')); }
  }
  async function loadRepository(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    const directory = value('path');
    const current = () => operation.current() && directory === value('path');
    gitError.set('');
    try {
      const result = settingsObject(await operation.request(`/api/git/check?directory=${encodeURIComponent(directory)}`));
      if (typeof result.isGitRepository !== 'boolean') throw new Error(t('common.unavailable'));
      if (current()) git.set(result.isGitRepository);
    } catch (error) { if (current()) gitError.set(error instanceof Error ? error.message : t('common.unavailable')); }
  }
  function loadProjectResources(selected: Row, operation: SettingsOperation) {
    editor?.replaceLane(null);
    auxiliary.set(emptyProjectSettings()); expanded.set({}); git.set(null); models.set([]);
    editor = createProjectSettingsEditor(operation.request, operation.current, { id: text(selected.id), path: text(selected.path) }, next => auxiliary.set(next));
    void editor.load(); void loadModels(operation); void loadRepository(operation);
  }
  async function load(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    await state.perform(async (operation) => {
      const result = settingsObject(await operation.request('/api/config/settings'));
      const rows = settingsRows(result.projects);
      if (!operation.current()) return;
      projects.set(rows);
      if (editing) {
        const selected = rows.find(project => project.id === props.entity);
        if (!selected) throw new Error(t('common.unavailable'));
        if (!state.ready()) draft.set(selected);
        if (!editor) loadProjectResources(selected, operation);
      }
      state.ready.set(true);
    }, operation);
  }
  void load();
  state.observeOperation(operation => {
    confirming.set(false); editor?.replaceLane(operation);
    if (operation) { if (editor) void editor.resume(); void load(operation); if (editor) { void loadModels(operation); void loadRepository(operation); } }
  });
  let seenRevision = projectSettingsRevision();
  effect(() => {
    const revision = projectSettingsRevision();
    if (revision === seenRevision) return;
    seenRevision = revision;
    if (!editing) untracked(() => { if (state.current()) void load(); });
  });
  async function back(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    if (busy()) return;
    const inWorkspace = !!workspace();
    const leave = inWorkspace ? closeWorkspace : props.onBack;
    if (!(inWorkspace ? workspaceDirty() : dirty())) { leave(); return; }
    confirming.set(true);
    try {
      const answer = await AlertDialog.show({ title: t('filesView.unsaved.title'), description: t('sessions.scheduledTasks.workspace.confirm.discardChanges'), actions: [
        { id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' },
        { id: 'discard', label: t('filesView.unsaved.discard'), role: 'destructive' },
      ] });
      if (operation.current() && answer.action === 'discard') leave();
    } finally { if (operation.current()) confirming.set(false); }
  }
  effect(() => { props.onNavigation?.({ blocked: busy() || dirty() || !!workspace(), back: () => { void back(); } }); });
  for (const section of ['actions', 'setup'] as const) effect(() => {
    const operation = state.operation();
    const snapshot = auxiliary();
    if (!editor || !snapshot.ready[section] || snapshot.busy || snapshot.pending || snapshot.errors[section] || state.busy() || confirming() || git() !== true && section === 'setup') return;
    if (!operation?.current() || !editor.autoSaveAllowed(section) || !editor.dirty(section) || section === 'actions' && !projectSettingsActionsValid(snapshot.actions)) return;
    const timer = setTimeout(() => { if (operation.current()) void editor?.save(section); }, 450);
    return () => clearTimeout(timer);
  });
  async function readIdentity(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    const fresh = settingsObject(await operation.request('/api/config/settings'));
    const selected = settingsRows(fresh.projects).find(project => project.id === props.entity);
    if (!selected) throw new Error(t('common.unavailable'));
    if (expectedIdentity && !projectSettingsIdentityMatches(selected, expectedIdentity, Object.keys(changes()))) throw new Error(t('common.unavailable'));
    if (!operation.current()) return;
    draft.set(selected); app.projects.set(projectsFrom(fresh));
    identityReadback.set(false); committed.set(true); changes.set({});
    projectSettingsRevision.set(projectSettingsRevision() + 1);
    state.notice.set(t('filesView.editor.saved'));
  }
  async function save(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    if (busy() || !state.ready() || !Object.keys(changes()).length && !identityReadback()) return;
    await state.perform(async (operation) => {
      if (identityReadback()) { await readIdentity(operation); return; }
      const fresh = settingsObject(await operation.request('/api/config/settings'));
      if (!operation.current()) return;
      let patch: { projects: Row[] };
      try { patch = settingsProjectPatch(fresh, props.entity || '', changes()); }
      catch { throw new Error(t('assistants.state.invalidConfiguration')); }
      expectedIdentity = patch.projects.find(project => project.id === props.entity) || null;
      await operation.transaction('/api/config/settings', 'PUT', patch);
      if (!operation.current()) return;
      identityReadback.set(true);
      await readIdentity(operation);
    }, operation);
  }
  async function openWorkspace() {
    if (!state.current() || disabled() || dirty() || !projectWorkspacePaths(draft())) return;
    const projectID = text(draft().id);
    await state.perform(async lane => {
      const project = await readProjectWorkspace(lane, projectID).catch(() => null);
      if (!lane.current()) return;
      const paths = project && projectWorkspacePaths(project);
      if (!paths) throw new Error(t('common.unavailable'));
      workspace.set({ baseline: paths, paths, verifying: false });
    });
  }
  function closeWorkspace() {
    workspace.set(null);
    state.error.set(''); state.notice.set('');
  }
  const canEditWorkspace = () => state.current() && !busy() && workspace()?.verifying === false;
  function changeWorkspacePaths(change: (paths: string[]) => string[]) {
    const current = workspace();
    if (!current || !canEditWorkspace()) return;
    state.error.set('');
    workspace.set({ ...current, paths: change(current.paths) });
  }
  async function workspaceDirectory(input?: string, add = false) {
    const draft = workspace(), operation = state.operation();
    if (!draft || !canEditWorkspace() || !operation?.current()) return;
    let listing: Awaited<ReturnType<typeof listWorkspaceDirectory>> | undefined;
    await state.perform(async lane => {
      let result: Awaited<ReturnType<typeof listWorkspaceDirectory>>;
      try { result = await listWorkspaceDirectory(lane, input); }
      catch { if (lane.current()) throw new Error(t('directoryExplorerDialog.toast.unableToAccessDirectory')); return; }
      if (!lane.current() || workspace() !== draft) return;
      if (add && !draft.paths.includes(result.path)) workspace.set({ ...draft, paths: [...draft.paths, result.path] });
      listing = result;
    }, operation);
    return listing;
  }
  async function saveWorkspace() {
    const form = workspace(), projectID = text(draft().id), operation = state.operation();
    if (busy() || !form || !workspaceDirty() || !projectID || !operation?.current()) return;
    await state.perform(async lane => {
      const failure = () => new Error(t('workspace.paths.toast.updateFailed'));
      const read = () => readProjectWorkspace(lane, projectID);
      const commit = (selected: Row) => {
        const [project] = projectsFrom({ projects: [selected] });
        if (!project) throw failure();
        const primaryChanged = selected.path !== draft().path;
        draft.set(selected);
        const visible = app.projects();
        app.projects.set(visible.some(row => row.id === projectID) ? visible.map(row => row.id === projectID ? project : row) : [...visible, project]);
        projectSettingsRevision.set(projectSettingsRevision() + 1);
        closeWorkspace();
        state.notice.set(t('filesView.editor.saved'));
        if (primaryChanged) loadProjectResources(selected, lane);
      };
      if (!form.verifying) {
        const current = await read().catch(() => null);
        if (!lane.current()) return;
        if (!current || !sameWorkspacePaths(projectWorkspacePaths(current), form.baseline)) throw failure();
        workspace.set({ ...form, verifying: true });
        let selected: Row | undefined;
        try { selected = await patchProjectWorkspace(lane, projectID, form.paths); }
        catch (error) {
          if (!lane.current()) return;
          const status = record(error).status;
          if (status === 400 || status === 401 || status === 403 || status === 404 || status === 405 || status === 422) {
            workspace.set(form);
            throw failure();
          }
        }
        if (!lane.current()) return;
        if (selected) { commit(selected); return; }
      }
      const selected = await read().catch(() => null);
      if (!lane.current()) return;
      if (!selected) throw failure();
      if (!sameWorkspacePaths(projectWorkspacePaths(selected), form.paths)) {
        workspace.set({ ...form, verifying: false });
        throw failure();
      }
      commit(selected);
    }, operation);
  }
  function actionUpdate(id: string, patch: Partial<ProjectSettingsAction>) {
    editor?.edit('actions', { actions: auxiliary().actions.map(action => action.id === id ? { ...action, ...patch } : action) });
  }
  function addAction() {
    if (auxiliaryDisabled('actions')) return;
    const id = `nsh-action-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    editor?.edit('actions', { actions: [...auxiliary().actions, { id, name: '', command: '', icon: 'play' }] });
    expanded.set({ ...expanded(), [id]: true });
  }
  async function reloadSection(section: ProjectSettingsSection, operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    if (busy()) return;
    if (editor?.dirty(section) || auxiliary().pending === section) {
      confirming.set(true);
      try {
        const answer = await AlertDialog.show({ title: t('filesView.unsaved.title'), description: t('sessions.scheduledTasks.workspace.confirm.discardChanges'), actions: [
          { id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' },
          { id: 'discard', label: t('filesView.unsaved.discard'), role: 'destructive' },
        ] });
        if (!operation.current() || answer.action !== 'discard') return;
      } finally { if (operation.current()) confirming.set(false); }
    }
    void editor?.reload(section);
  }
  function sectionFeedback(section: ProjectSettingsSection) {
    return <SettingsRow layout="stacked" separated>
      <If when={!!auxiliary().errors[section]}><Text class="text-sm text-destructive">{t(projectSettingsErrorKey(section))}</Text><If when={auxiliary().errors[section].startsWith('HTTP ')}><Text class="text-xs text-destructive">{auxiliary().errors[section]}</Text></If></If>
      <If when={!!auxiliary().errors[section] && !auxiliary().busy}><Button testID={`project-${section}-reload`} class={settingsAction} onPress={() => { void reloadSection(section); }}><Text class="text-foreground">{t('chat.questionDelegate.retry')}</Text></Button></If>
      <If when={auxiliary().saved === section}><Text class="text-xs text-muted-foreground">{t(section === 'actions' ? 'settings.projects.actions.toast.saved' : 'filesView.editor.saved')}</Text></If>
    </SettingsRow>;
  }
  function sectionSave(section: ProjectSettingsSection) {
    return <If when={auxiliary().ready[section] && (editor?.dirty(section) || auxiliary().pending === section)}><Button testID={`project-${section}-save`} class={settingsAction} disabled={busy() || !!auxiliary().pending && auxiliary().pending !== section || section === 'actions' && !projectSettingsActionsValid(auxiliary().actions)} onPress={() => { void editor?.save(section); }}><Text class="text-foreground">{t(auxiliary().pending === section ? 'settings.voice.volcengine.retry' : section === 'actions' ? 'settings.projects.actions.actions.save' : 'settings.common.actions.saveChanges')}</Text></Button></If>;
  }
  const showSectionFeedback = (section: ProjectSettingsSection) => !!auxiliary().errors[section] || auxiliary().saved === section;
  const none = () => ({ value: '', title: t('settings.projects.page.field.none') });
  const modelOptions = () => [none(), ...models(), ...(value('defaultModel') && !models().some(item => item.value === value('defaultModel')) ? [{ value: value('defaultModel'), title: value('defaultModel') }] : [])];
  const saveLabel = () => workspace()
    ? t(workspace()?.verifying ? 'settings.voice.volcengine.retry' : 'projectEditDialog.actions.save')
    : t(committed() ? 'gitView.common.done' : identityReadback() ? 'settings.voice.volcengine.retry' : 'settings.plugins.page.action.save');
  const canSave = () => state.current() && !busy() && (workspace() ? workspaceDirty() : committed() || Object.keys(changes()).length > 0 || identityReadback());
  return <View class="flex-1"><Scroll class="flex-1" keyboardShouldPersistTaps="handled" contentStyle={settingsPageContent()} onScrollDragEnd={settingsPullToRefresh(() => { if (!workspace() && !dirty()) void load(); })}>
    <If when={editing && state.ready()}>
      <SettingsPageActions register={props.registerHeader}>
        <SettingsConfirmButton inNavigationBar={props.inNavigationBar} testID={workspace() ? 'settings-workspace-save' : committed() ? 'settings-project-done' : 'settings-project-save'}
          label={saveLabel()} disabled={!canSave()}
          onPress={() => { if (workspace()) void saveWorkspace(); else if (committed()) void back(); else void save(); }} />
      </SettingsPageActions>
    </If>
    <If when={!!state.error() || !!state.notice()}><SettingsFeedback state={state} /></If>
    <If when={!editing && state.ready()}>
      <SettingsGroup>
        <Each of={projects()} key={project => text(project.id)}>{(project, index) => <SettingsRow
          label={text(project().label) || text(project().name) || text(project().path)} description={text(project().path)} separated={index() > 0}
          labelPressed={isDesktop() && props.selectedEntity === text(project().id)}
          onLabelPress={() => props.onOpen({ page: 'projects', entity: text(project().id) })} />}
        </Each>
        <If when={state.ready() && !projects().length}><SettingsRow label={t('settings.projects.page.empty.noProjects')} /></If>
      </SettingsGroup>
    </If>
    <If when={!!workspace()}>
      <ProjectWorkspaceFields paths={workspace()?.paths ?? []} disabled={!canEditWorkspace()} onDirectory={workspaceDirectory}
        onRemove={path => changeWorkspacePaths(paths => paths.filter(value => value !== path))}
        onPrimary={path => changeWorkspacePaths(paths => paths.includes(path) ? [path, ...paths.filter(value => value !== path)] : paths)} />
    </If>
    <If when={editing && state.ready() && !workspace()}>
      <SettingsGroup>
        <SettingsRow label={t('settings.projects.page.field.projectName')} description={value('path')}>
          <SettingsTextInput testID="settings-project-label" accessibilityLabel={t('settings.projects.page.field.projectName')}
            placeholder={t('settings.projects.page.field.projectNamePlaceholder')} autoCapitalize="none" autoCorrect={false}
            value={value('label')} disabled={disabled()} onChange={next => update('label', next)} />
        </SettingsRow>
        <If when={projectWorkspacePaths(draft()) !== null}>
          <SettingsRow testID="settings-workspace-edit-row" label={t('workspace.paths.sectionTitle')}
            description={t('workspace.paths.count', { count: projectWorkspacePaths(draft())?.length ?? 0 })}
            separated labelDisabled={disabled() || dirty()} onLabelPress={() => { void openWorkspace(); }} />
        </If>
        <SettingsRow label={t('settings.yuri.defaults.field.defaultModel')} separated>
          <SettingsSelect label={t('settings.yuri.defaults.field.defaultModel')} value={value('defaultModel')} items={modelOptions()}
            disabled={disabled()} searchable onChange={next => update('defaultModel', next || null)} />
        </SettingsRow>
        <If when={!!modelError()}><SettingsRow separated description={modelError()}><Button class={settingsAction} disabled={state.busy()} onPress={() => { void loadModels(); }}><Text class="text-foreground">{t('settings.voice.volcengine.retry')}</Text></Button></SettingsRow></If>
        <SettingsRow label={t('settings.projects.page.field.accentColor')} separated>
          <SettingsSelect label={t('settings.projects.page.field.accentColor')} value={value('color')} items={[none(), ...settingsProjectColors.map(color => ({ value: color, title: color }))]}
            disabled={disabled()} onChange={next => update('color', next || null)} />
        </SettingsRow>
        <SettingsRow label={t('settings.projects.page.field.projectIcon')} separated layout="stacked">
          <View class="flex-row flex-wrap gap-2"><Button class={isDesktop() ? 'size-8 rounded-md bg-secondary hover:bg-accent items-center justify-center' : 'min-h-11 min-w-11 rounded-xl bg-secondary items-center justify-center'} disabled={disabled()} accessibilityLabel={t('settings.projects.page.field.none')} onPress={() => update('icon', null)}><Icon name="close" size={isDesktop() ? 15 : 20} /></Button><Each of={Object.entries(settingsProjectIcons)}>{pair => <Button class={(isDesktop() ? 'size-8 rounded-md hover:bg-accent items-center justify-center ' : 'min-h-11 min-w-11 rounded-xl items-center justify-center ') + (value('icon') === pair()[0] ? 'bg-accent' : 'bg-secondary')} disabled={disabled()} accessibilityLabel={t('settings.projects.actions.field.iconAria', { icon: pair()[0] })} onPress={() => update('icon', pair()[0])}><Icon name={pair()[1]} size={isDesktop() ? 15 : 20} /></Button>}</Each></View>
        </SettingsRow>
        <SettingsRow label={t('settings.projects.page.field.projectIconBackgroundAria')} separated>
          <SettingsTextInput accessibilityLabel={t('settings.projects.page.field.projectIconBackgroundAria')} autoCapitalize="none" autoCorrect={false}
            value={value('iconBackground')} disabled={disabled()} onChange={next => update('iconBackground', next.trim() || null)} />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup label={t('settings.projects.actions.title')} description={t('settings.projects.actions.description')}
        actions={<View class="flex-row flex-wrap justify-end gap-2">
          <Button testID="project-action-add" class={settingsAction} disabled={auxiliaryDisabled('actions')} onPress={addAction}><Text class="text-foreground">{t('settings.projects.actions.actions.add')}</Text></Button>
          {sectionSave('actions')}
        </View>}>
        <If when={auxiliary().ready.actions && !auxiliary().actions.length}><SettingsRow label={t('settings.projects.actions.state.empty')} /></If>
        <Each of={auxiliary().actions} key={action => action.id}>{(action, index) => <>
          <SettingsRow layout="stacked" separated={index() > 0}><View class="flex-row items-center gap-2"><Button testID={`project-action-expand-${action().id}`} class={isDesktop() ? 'h-8 px-1.5 rounded-md hover:bg-accent flex-1 flex-row gap-2 items-center' : 'min-h-9 flex-1 flex-row gap-2 items-center'} onPress={() => expanded.set({ ...expanded(), [action().id]: !expanded()[action().id] })}><Icon name={expanded()[action().id] ? 'arrow-down-s' : 'arrow-right-s'} size={isDesktop() ? 15 : 20} /><Icon name={projectSettingsActionIcons.find(icon => icon.key === action().icon)?.Icon || 'play'} size={isDesktop() ? 15 : 20} /><Text class="flex-1 text-foreground">{action().name.trim() || t('settings.projects.actions.state.untitled')}</Text></Button>
            <Button testID={`project-action-delete-${action().id}`} class={isDesktop() ? 'size-7 rounded-md hover:bg-accent items-center justify-center' : 'min-h-11 min-w-11 items-center justify-center'} disabled={auxiliaryDisabled('actions')} accessibilityLabel={t('settings.common.actions.delete')} onPress={() => editor?.edit('actions', { actions: auxiliary().actions.filter(item => item.id !== action().id) })}><Icon name="delete-bin" size={isDesktop() ? 15 : 20} /></Button></View>
          </SettingsRow>
          <If when={!!expanded()[action().id]}>
            <SettingsRow label={t('settings.projects.actions.field.actionNamePlaceholder')} separated>
              <SettingsTextInput testID={`project-action-name-${action().id}`} accessibilityLabel={t('settings.projects.actions.field.actionNamePlaceholder')} autoCapitalize="none" autoCorrect={false} value={action().name} disabled={auxiliaryDisabled('actions')} onChange={name => actionUpdate(action().id, { name })} />
            </SettingsRow>
            <SettingsRow label={t('settings.projects.actions.field.selectIconAria')} separated>
              <Button testID={`project-action-icon-picker-${action().id}`} class={isDesktop() ? 'size-7 rounded-md hover:bg-accent items-center justify-center' : 'size-9 items-center justify-center'} accessibilityLabel={t('settings.projects.actions.field.selectIconAria')} disabled={auxiliaryDisabled('actions')} onPress={() => iconPicker.set(action().id)}><Icon name={projectSettingsActionIcons.find(icon => icon.key === action().icon)?.Icon || 'play'} size={isDesktop() ? 15 : 20} /></Button>
            </SettingsRow>
            <SettingsRow label={t('settings.projects.actions.field.command')} separated layout="stacked">
              <SettingsTextInput testID={`project-action-command-${action().id}`} accessibilityLabel={t('settings.projects.actions.field.command')} autoCapitalize="none" autoCorrect={false} value={action().command} multiline disabled={auxiliaryDisabled('actions')} onChange={command => actionUpdate(action().id, { command })} />
            </SettingsRow>
            <SettingsToggleRow testID={`project-action-url-toggle-${action().id}`} label={t('settings.projects.actions.field.autoOpenUrl')} description={t('settings.projects.actions.field.autoOpenUrlDescription')} checked={action().autoOpenUrl === true} separated disabled={auxiliaryDisabled('actions')} onChange={autoOpenUrl => actionUpdate(action().id, { autoOpenUrl })} />
            <If when={action().autoOpenUrl === true}><SettingsRow label={t('settings.projects.actions.field.overrideUrlPlaceholder')} description={t('settings.projects.actions.field.overrideUrlTooltip')} separated>
              <SettingsTextInput testID={`project-action-url-${action().id}`} accessibilityLabel={t('settings.projects.actions.field.overrideUrlPlaceholder')} autoCapitalize="none" autoCorrect={false} value={action().openUrl || ''} disabled={auxiliaryDisabled('actions')} onChange={openUrl => actionUpdate(action().id, { openUrl })} />
            </SettingsRow></If>
          </If>
        </>}</Each>
        <If when={!projectSettingsActionsValid(auxiliary().actions)}><SettingsRow description={t('settings.projects.actions.validation.fillNameAndCommand')} separated /></If>
        <If when={showSectionFeedback('actions')}>{sectionFeedback('actions')}</If>
      </SettingsGroup>
      <SettingsGroup label={t('settings.projects.page.section.worktree')} actions={git() === true ? sectionSave('setup') : undefined}
        description={git() === true ? `${t('settings.yuri.worktrees.setup.tooltipPrefix')} $ROOT_PROJECT_PATH ${t('settings.yuri.worktrees.setup.tooltipSuffix')}` : undefined}>
        <If when={!!gitError()}><SettingsRow description={gitError()}><Button class={settingsAction} disabled={busy()} onPress={() => { void loadRepository(); }}><Text class="text-foreground">{t('settings.voice.volcengine.retry')}</Text></Button></SettingsRow></If>
        <If when={git() === false}><SettingsRow label={t('settings.yuri.worktrees.state.gitOnly')} /></If>
        <If when={git() === true}>
          <Each of={auxiliary().commandIDs} key={id => id}>{(commandID, index) => <SettingsRow label={t('settings.yuri.worktrees.setup.title')} separated={index() > 0}>
            <SettingsTextInput testID={`project-setup-command-${index()}`} accessibilityLabel={t('settings.yuri.worktrees.setup.title')} autoCapitalize="none" autoCorrect={false}
              value={auxiliary().commands[index()]} disabled={setupInputDisabled()} onChange={next => editor?.updateCommand(commandID(), next)} />
            <Button testID={`project-setup-delete-${index()}`} class={isDesktop() ? 'size-7 rounded-md hover:bg-accent items-center justify-center' : 'size-9 items-center justify-center'} disabled={auxiliaryDisabled('setup')} accessibilityLabel={t('settings.yuri.worktrees.setup.removeCommandAria')} onPress={() => editor?.removeCommand(commandID())}><Icon name="close" size={isDesktop() ? 15 : 20} /></Button>
          </SettingsRow>}</Each>
          <SettingsRow layout="stacked" separated={!!auxiliary().commandIDs.length}>
            <Button testID="project-setup-add" class={isDesktop() ? 'h-8 px-2.5 rounded-md hover:bg-accent justify-center' : 'min-h-9 justify-center'} disabled={auxiliaryDisabled('setup')} onPress={() => editor?.appendCommand()}><Text class="text-foreground">{t('settings.yuri.worktrees.setup.addCommand')}</Text></Button>
          </SettingsRow>
          <SettingsToggleRow testID="project-setup-wait" label={t('settings.yuri.worktrees.setup.waitForCommands')} checked={auxiliary().wait} separated disabled={auxiliaryDisabled('setup')} onChange={wait => { editor?.edit('setup', { wait }); void editor?.save('setup'); }} />
          <If when={showSectionFeedback('setup')}>{sectionFeedback('setup')}</If>
        </If>
      </SettingsGroup>
      <Sheet open={!!iconPicker()} onOpenChange={event => { if (!event.open) iconPicker.set(null); }} popupClass={isDesktop() ? 'bg-card rounded-xl p-4 gap-3' : 'bg-card rounded-t-3xl p-5 gap-3'}>
        <If when={!!iconPicker()}><Text class="text-base text-foreground">{t('settings.projects.actions.field.selectIconAria')}</Text><View class="flex-row flex-wrap gap-2"><Each of={projectSettingsActionIcons}>{icon => <Button testID={`project-action-icon-${icon().key}`} class={(isDesktop() ? 'size-8 items-center justify-center rounded-md hover:bg-accent ' : 'min-h-11 min-w-11 items-center justify-center rounded-xl ') + ((auxiliary().actions.find(action => action.id === iconPicker())?.icon || 'play') === icon().key ? 'bg-accent' : 'bg-secondary')} disabled={auxiliaryDisabled('actions')} accessibilityLabel={t('settings.projects.actions.field.iconAria', { icon: icon().key })} onPress={() => { const id = iconPicker(); if (id) actionUpdate(id, { icon: icon().key }); iconPicker.set(null); }}><Icon name={icon().Icon} size={isDesktop() ? 15 : 20} /></Button>}</Each></View><Button class={settingsAction} onPress={() => iconPicker.set(null)}><Text class="text-foreground">{t('settings.common.actions.cancel')}</Text></Button></If>
      </Sheet>
    </If>
  </Scroll><If when={state.busy() && (!editing || !state.ready() || !!workspace())}><SettingsSheetLoading /></If></View>;
}
