import { effect, platform, Scroll, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { parseModelIdentifier } from '../ui/src/lib/modelIdentifier';
import { NavPage } from './navigation-page';
import { NativeSheet as Sheet } from './native-sheet';
import { t } from './i18n';
import { Icon } from './Icon';
import { projectsFrom, record, text, type Row } from './model';
import { app } from './state';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import type { ModelRef } from './chat-models-helpers';
import { ModelPicker } from './model-picker';
import { confirmDiscardChanges, createSettingsHeader, createStore, createTimeout, SettingsActionButton, SettingsConfirmButton, SettingsErrorToast, SettingsInputRow, SettingsPageActions, SettingsFeedback, SettingsGroup, SettingsRow, SettingsSelectRow, SettingsSheetLoading, SettingsTextInput, SettingsToggleRow, settingsCanvasStyle, settingsPageContent, settingsPageLifetime, settingsPullToRefresh, useSettingsInvalidation, type SettingsOperation } from './settings-controls';
import { readSettingsCollection, settingsObject, settingsRows } from './settings-protocol';
import { settingsProjectColors, settingsProjectIcons, settingsProjectPatch } from './settings-projects-core';
import { createProjectSettingsEditor, emptyProjectSettings, projectSettingsActionIcons, projectSettingsActionsValid, projectSettingsErrorKey, projectSettingsIdentityMatches, projectSettingsSetupEditable, type ProjectSettingsAction, type ProjectSettingsSection } from './project-settings';
import { ProjectWorkspaceFields } from './settings-projects-workspace';
import { listWorkspaceDirectory, patchProjectWorkspace, projectWorkspacePaths, readProjectWorkspace, sameWorkspacePaths } from './settings-projects-workspace-core';

type ProjectsProps = SettingsCallbacks & SettingsRoute & { directory?: string; selectedEntity?: string };
type WorkspaceDraft = { baseline: string[]; paths: string[]; verifying: boolean };
export type ProjectSettingsNavigation = { blocked: boolean; back: () => void };

/** The route owner must use this page rather than wrapping the content in another NavPage. */
export function SettingsProjectsPage(props: ProjectsProps) {
  const navigation = signal<ProjectSettingsNavigation>({ blocked: false, back: () => undefined }), header = createSettingsHeader();
  return <NavPage title={t('settings.page.projects.title')} headerBackTitle="" overlayContent class="flex-1" style={header.canvasStyle()} fadeColor={header.fadeColor()} headerRight={header.render()} popOnBack={!navigation().blocked} popOnSwipe={!navigation().blocked} onBackPress={() => { if (navigation().blocked) navigation().back(); }}>
    <SettingsProjects {...props} registerHeader={header.register} inNavigationBar onNavigation={next => navigation.set(next)} />
  </NavPage>;
}

export function SettingsProjects(props: ProjectsProps & { inNavigationBar?: boolean; onNavigation?: (navigation: ProjectSettingsNavigation) => void }) {
  const isDesktop = () => platform?.desktop === true;
  const state = settingsPageLifetime();
  const [s, setS] = createStore({
    projects: [] as Row[], draft: {} as Row, changes: {} as Row, providers: [] as Row[], modelsLoading: false, modelsReady: false,
    modelError: '', committed: false, auxiliary: emptyProjectSettings(), confirming: false, expanded: {} as Record<string, boolean>,
    iconPicker: null as string | null, identityReadback: false, git: null as boolean | null, gitError: '', workspace: null as WorkspaceDraft | null,
  });
  const auxiliary = s.auxiliary, confirming = s.confirming, editing = !!props.entity;
  let editor: ReturnType<typeof createProjectSettingsEditor> | undefined, expectedIdentity: Row | null = null;
  const value = (key: string) => text(s.draft()[key]);
  const busy = () => state.busy() || !!auxiliary().busy || confirming();
  const disabled = () => busy() || !state.ready() || s.committed() || s.identityReadback() || !!auxiliary().pending;
  const auxiliaryDisabled = (section: ProjectSettingsSection) => busy() || !auxiliary().ready[section] || !!auxiliary().pending;
  const setupInputDisabled = () => confirming() || !projectSettingsSetupEditable(auxiliary());
  const dirty = () => { auxiliary(); return Object.keys(s.changes()).length > 0 || !!editor?.dirty('actions') || !!editor?.dirty('setup') || !!auxiliary().pending || s.identityReadback(); };
  const workspaceDirty = () => { const w = s.workspace(); return !!w && (w.verifying || !sameWorkspacePaths(w.baseline, w.paths)); };
  const update = (key: string, next: unknown) => { if (!disabled()) setS({ draft: { ...s.draft(), [key]: next }, changes: { ...s.changes(), [key]: next } }); };

  async function loadModels(op: SettingsOperation | null = state.operation()) {
    if (!op?.current()) return;
    const directory = value('path'), ok = () => op.current() && directory === value('path');
    setS({ modelError: '', modelsLoading: true });
    try {
      const providers = await readSettingsCollection(op.request, 'providers', directory);
      if (ok()) setS({ providers, modelsReady: true, modelsLoading: false });
    } catch { if (ok()) setS({ modelError: t('native.feedback.operation'), modelsLoading: false }); }
  }
  async function loadRepository(op: SettingsOperation | null = state.operation()) {
    if (!op?.current()) return;
    const directory = value('path'), ok = () => op.current() && directory === value('path');
    setS('gitError', '');
    try {
      const result = settingsObject(await op.request(`/api/git/check?directory=${encodeURIComponent(directory)}`));
      if (typeof result.isGitRepository !== 'boolean') throw new Error(t('common.unavailable'));
      if (ok()) setS('git', result.isGitRepository);
    } catch (e) { if (ok()) setS('gitError', e instanceof Error ? e.message : t('native.feedback.operation')); }
  }
  function loadProjectResources(selected: Row, op: SettingsOperation) {
    editor?.replaceLane(null);
    setS({ auxiliary: emptyProjectSettings(), expanded: {}, git: null, providers: [], modelsReady: false, modelsLoading: false });
    editor = createProjectSettingsEditor(op.request, op.current, { id: text(selected.id), path: text(selected.path) }, next => setS('auxiliary', next));
    void editor.load(); void loadModels(op); void loadRepository(op);
  }
  const load = (op: SettingsOperation | null = state.operation()) => !op?.current() ? Promise.resolve() : state.perform(async lane => {
    const rows = settingsRows(settingsObject(await lane.request('/api/config/settings')).projects);
    if (!lane.current()) return;
    setS('projects', rows);
    if (editing) {
      const selected = rows.find(p => p.id === props.entity);
      if (!selected) throw new Error(t('common.unavailable'));
      if (!state.ready()) setS('draft', selected);
      if (!editor) loadProjectResources(selected, lane);
    }
    state.ready.set(true);
  }, op);
  void load();
  state.observeOperation(op => {
    setS('confirming', false); editor?.replaceLane(op);
    if (op) { if (editor) void editor.resume(); void load(op); if (editor) { void loadModels(op); void loadRepository(op); } }
  });
  const invalidateProjects = useSettingsInvalidation({ key: ['settings', 'projects', state.identityKey], enabled: () => !editing, busy: () => false, current: state.current, onRefresh: () => { void load(); } });

  async function back(op: SettingsOperation | null = state.operation()) {
    if (!op?.current() || busy()) return;
    const inWs = !!s.workspace(), leave = inWs ? closeWorkspace : props.onBack;
    if (!(inWs ? workspaceDirty() : dirty())) { leave(); return; }
    setS('confirming', true);
    try { if (await confirmDiscardChanges({ current: op.current })) leave(); } finally { if (op.current()) setS('confirming', false); }
  }
  effect(() => { props.onNavigation?.({ blocked: busy() || dirty() || !!s.workspace(), back: () => { void back(); } }); });
  for (const section of ['actions', 'setup'] as const) {
    const autoSave = createTimeout();
    effect(() => {
      autoSave.clear();
      const op = state.operation(), snap = auxiliary();
      if (!editor || !snap.ready[section] || snap.busy || snap.pending || snap.errors[section] || state.busy() || confirming() || s.git() !== true && section === 'setup') return;
      if (!op?.current() || !editor.autoSaveAllowed(section) || !editor.dirty(section) || section === 'actions' && !projectSettingsActionsValid(snap.actions)) return;
      autoSave.schedule(() => { if (op.current()) void editor?.save(section); }, 450);
    });
  }

  async function readIdentity(op: SettingsOperation | null = state.operation()) {
    if (!op?.current()) return;
    const fresh = settingsObject(await op.request('/api/config/settings'));
    const selected = settingsRows(fresh.projects).find(p => p.id === props.entity);
    if (!selected || expectedIdentity && !projectSettingsIdentityMatches(selected, expectedIdentity, Object.keys(s.changes()))) throw new Error(t('common.unavailable'));
    if (!op.current()) return;
    app.projects.set(projectsFrom(fresh));
    setS({ draft: selected, identityReadback: false, committed: true, changes: {} });
    invalidateProjects(); state.notice.set(t('filesView.editor.saved'));
  }
  const save = (op: SettingsOperation | null = state.operation()) => !op?.current() || busy() || !state.ready() || !Object.keys(s.changes()).length && !s.identityReadback() ? Promise.resolve() : state.perform(async lane => {
    if (s.identityReadback()) { await readIdentity(lane); return; }
    const fresh = settingsObject(await lane.request('/api/config/settings'));
    if (!lane.current()) return;
    let patch: { projects: Row[] };
    try { patch = settingsProjectPatch(fresh, props.entity || '', s.changes()); } catch { throw new Error(t('assistants.state.invalidConfiguration')); }
    expectedIdentity = patch.projects.find(p => p.id === props.entity) || null;
    await lane.transaction('/api/config/settings', 'PUT', patch);
    if (!lane.current()) return;
    setS('identityReadback', true); await readIdentity(lane);
  }, op);

  const openWorkspace = () => !state.current() || disabled() || dirty() || !projectWorkspacePaths(s.draft()) ? Promise.resolve() : state.perform(async lane => {
    const project = await readProjectWorkspace(lane, text(s.draft().id)).catch(() => null);
    if (!lane.current()) return;
    const paths = project && projectWorkspacePaths(project);
    if (!paths) throw new Error(t('common.unavailable'));
    setS('workspace', { baseline: paths, paths, verifying: false });
  });
  const closeWorkspace = () => { setS('workspace', null); state.error.set(''); state.notice.set(''); };
  const canEditWorkspace = () => state.current() && !busy() && s.workspace()?.verifying === false;
  const changeWorkspacePaths = (fn: (paths: string[]) => string[]) => { const cur = s.workspace(); if (cur && canEditWorkspace()) { state.error.set(''); setS('workspace', { ...cur, paths: fn(cur.paths) }); } };
  async function workspaceDirectory(input?: string, add = false) {
    const ws = s.workspace(), op = state.operation();
    if (!ws || !canEditWorkspace() || !op?.current()) return;
    let listing: Awaited<ReturnType<typeof listWorkspaceDirectory>> | undefined;
    await state.perform(async lane => {
      let result: Awaited<ReturnType<typeof listWorkspaceDirectory>>;
      try { result = await listWorkspaceDirectory(lane, input); } catch { if (lane.current()) throw new Error(t('directoryExplorerDialog.toast.unableToAccessDirectory')); return; }
      if (!lane.current() || s.workspace() !== ws) return;
      if (add && !ws.paths.includes(result.path)) setS('workspace', { ...ws, paths: [...ws.paths, result.path] });
      listing = result;
    }, op);
    return listing;
  }
  async function saveWorkspace() {
    const form = s.workspace(), projectID = text(s.draft().id), op = state.operation();
    if (busy() || !form || !workspaceDirty() || !projectID || !op?.current()) return;
    await state.perform(async lane => {
      const failure = () => new Error(t('workspace.paths.toast.updateFailed'));
      const read = () => readProjectWorkspace(lane, projectID);
      const commit = (selected: Row) => {
        const [project] = projectsFrom({ projects: [selected] });
        if (!project) throw failure();
        const primaryChanged = selected.path !== s.draft().path;
        setS('draft', selected);
        const visible = app.projects();
        app.projects.set(visible.some(r => r.id === projectID) ? visible.map(r => r.id === projectID ? project : r) : [...visible, project]);
        invalidateProjects(); closeWorkspace(); state.notice.set(t('filesView.editor.saved'));
        if (primaryChanged) loadProjectResources(selected, lane);
      };
      if (!form.verifying) {
        const cur = await read().catch(() => null);
        if (!lane.current()) return;
        if (!cur || !sameWorkspacePaths(projectWorkspacePaths(cur), form.baseline)) throw failure();
        setS('workspace', { ...form, verifying: true });
        let selected: Row | undefined;
        try { selected = await patchProjectWorkspace(lane, projectID, form.paths); } catch (e) {
          if (!lane.current()) return;
          if ([400, 401, 403, 404, 405, 422].includes(Number(record(e).status))) { setS('workspace', form); throw failure(); }
        }
        if (!lane.current()) return;
        if (selected) { commit(selected); return; }
      }
      const selected = await read().catch(() => null);
      if (!lane.current()) return;
      if (!selected) throw failure();
      if (!sameWorkspacePaths(projectWorkspacePaths(selected), form.paths)) { setS('workspace', { ...form, verifying: false }); throw failure(); }
      commit(selected);
    }, op);
  }

  const actionUpdate = (id: string, patch: Partial<ProjectSettingsAction>) => editor?.edit('actions', { actions: auxiliary().actions.map(a => a.id === id ? { ...a, ...patch } : a) });
  const addAction = () => {
    if (auxiliaryDisabled('actions')) return;
    const id = `nsh-action-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    editor?.edit('actions', { actions: [...auxiliary().actions, { id, name: '', command: '', icon: 'play' }] });
    setS('expanded', { ...s.expanded(), [id]: true });
  };
  async function reloadSection(section: ProjectSettingsSection, op: SettingsOperation | null = state.operation()) {
    if (!op?.current() || busy()) return;
    if (editor?.dirty(section) || auxiliary().pending === section) {
      setS('confirming', true);
      try { if (!await confirmDiscardChanges({ current: op.current })) return; } finally { if (op.current()) setS('confirming', false); }
    }
    void editor?.reload(section);
  }
  const sectionFeedback = (section: ProjectSettingsSection) => <SettingsRow layout="stacked" separated><Text class="text-xs text-muted-foreground">{t(section === 'actions' ? 'settings.projects.actions.toast.saved' : 'filesView.editor.saved')}</Text></SettingsRow>;
  // Section failures surface as one toast; pulling down reloads every failed read instead of per-row retry buttons.
  const sectionError = () => (['actions', 'setup'] as const).find(sec => !!auxiliary().errors[sec]);
  const reloadFailedSections = () => {
    if (s.modelError() && !state.busy()) void loadModels();
    if (s.gitError() && !busy()) void loadRepository();
    if (!auxiliary().busy) for (const sec of ['actions', 'setup'] as const) if (auxiliary().errors[sec]) void reloadSection(sec);
  };
  const sectionSave = (sec: ProjectSettingsSection) => <If when={auxiliary().ready[sec] && (editor?.dirty(sec) || auxiliary().pending === sec)}>
    <SettingsConfirmButton testID={`project-${sec}-save`} icon={auxiliary().pending === sec ? 'refresh' : 'check'} disabled={busy() || !!auxiliary().pending && auxiliary().pending !== sec || sec === 'actions' && !projectSettingsActionsValid(auxiliary().actions)} onPress={() => { void editor?.save(sec); }} label={t(auxiliary().pending === sec ? 'settings.voice.volcengine.retry' : sec === 'actions' ? 'settings.projects.actions.actions.save' : 'settings.common.actions.saveChanges')} />
  </If>;
  const none = () => ({ value: '', title: t('settings.projects.page.field.none') });
  const selectedModelRef = (): ModelRef => {
    const parsed = parseModelIdentifier(value('defaultModel'));
    return { providerID: parsed?.providerId || '', modelID: parsed?.modelId || '', ...(parsed?.variant ? { variant: parsed.variant } : {}) };
  };
  const saveLabel = () => s.workspace() ? t(s.workspace()?.verifying ? 'settings.voice.volcengine.retry' : 'projectEditDialog.actions.save') : t(s.committed() ? 'gitView.common.done' : s.identityReadback() ? 'settings.voice.volcengine.retry' : 'settings.plugins.page.action.save');
  const canSave = () => state.current() && !busy() && (s.workspace() ? workspaceDirty() : s.committed() || Object.keys(s.changes()).length > 0 || s.identityReadback());

  return <View class="flex-1"><Scroll class="flex-1" keyboardShouldPersistTaps="handled" contentStyle={settingsPageContent()} onScrollDragEnd={settingsPullToRefresh(() => { if (!s.workspace() && !dirty()) void load(); reloadFailedSections(); })}>
    <If when={editing && state.ready()}><SettingsPageActions register={props.registerHeader}>
      <SettingsConfirmButton inNavigationBar={props.inNavigationBar} testID={s.workspace() ? 'settings-workspace-save' : s.committed() ? 'settings-project-done' : 'settings-project-save'} label={saveLabel()} disabled={!canSave()} onPress={() => { if (s.workspace()) void saveWorkspace(); else if (s.committed()) void back(); else void save(); }} />
    </SettingsPageActions></If>
    <If when={!!state.error() || !!state.notice()}><SettingsFeedback state={state} /></If>
    <If when={!editing && state.ready()}><SettingsGroup>
      <Each of={s.projects()} key={p => text(p.id)}>{(p, i) => <SettingsRow label={text(p().label) || text(p().name) || text(p().path)} description={text(p().path)} separated={i() > 0} labelPressed={isDesktop() && props.selectedEntity === text(p().id)} onLabelPress={() => props.onOpen({ page: 'projects', entity: text(p().id) })} />}</Each>
      <If when={state.ready() && !s.projects().length}><SettingsRow label={t('settings.projects.page.empty.noProjects')} /></If>
    </SettingsGroup></If>
    <If when={!!s.workspace()}><ProjectWorkspaceFields paths={s.workspace()?.paths ?? []} disabled={!canEditWorkspace()} onDirectory={workspaceDirectory} onRemove={p => changeWorkspacePaths(ps => ps.filter(v => v !== p))} onPrimary={p => changeWorkspacePaths(ps => ps.includes(p) ? [p, ...ps.filter(v => v !== p)] : ps)} /></If>
    <If when={editing && state.ready() && !s.workspace()}>
      <SettingsGroup>
        <SettingsInputRow testID="settings-project-label" label={t('settings.projects.page.field.projectName')} description={value('path')} placeholder={t('settings.projects.page.field.projectNamePlaceholder')} value={value('label')} disabled={disabled()} onChange={next => update('label', next)} />
        <If when={projectWorkspacePaths(s.draft()) !== null}><SettingsRow testID="settings-workspace-edit-row" label={t('workspace.paths.sectionTitle')} description={t('workspace.paths.count', { count: projectWorkspacePaths(s.draft())?.length ?? 0 })} separated labelDisabled={disabled() || dirty()} onLabelPress={() => { void openWorkspace(); }} /></If>
        <SettingsRow label={t('settings.yuri.defaults.field.defaultModel')} separated>
          <ModelPicker
            testID="settings-project-default-model"
            value={selectedModelRef()}
            directory={value('path')}
            providers={s.providers()}
            providersReady={s.modelsReady()}
            loading={s.modelsLoading()}
            error={s.modelError()}
            reload={() => loadModels()}
            current={state.current}
            request={(...args) => { const lane = state.operation(); return lane?.current() ? lane.request(...args) : Promise.reject(new Error('Runtime changed')); }}
            disabled={disabled()}
            allowClear
            emptyLabel={t('settings.projects.page.field.none')}
            accessibilityLabel={t('settings.yuri.defaults.field.defaultModel')}
            onChange={next => update('defaultModel', next.providerID && next.modelID ? `${next.providerID}/${next.modelID}${next.variant ? `#${next.variant}` : ''}` : null)}
          />
        </SettingsRow>
        <SettingsSelectRow label={t('settings.projects.page.field.accentColor')} separated value={value('color')} items={[none(), ...settingsProjectColors.map(c => ({ value: c, title: c }))]} disabled={disabled()} onChange={next => update('color', next || null)} />
        <SettingsRow label={t('settings.projects.page.field.projectIcon')} separated layout="stacked">
          <View class="flex-row flex-wrap gap-2"><Button class={isDesktop() ? 'size-8 rounded-md bg-secondary hover:bg-accent items-center justify-center' : 'min-h-11 min-w-11 rounded-xl bg-secondary items-center justify-center'} disabled={disabled()} accessibilityLabel={t('settings.projects.page.field.none')} onPress={() => update('icon', null)}><Icon name="close" size={isDesktop() ? 15 : 20} /></Button><Each of={Object.entries(settingsProjectIcons)}>{pair => <Button class={(isDesktop() ? 'size-8 rounded-md hover:bg-accent items-center justify-center ' : 'min-h-11 min-w-11 rounded-xl items-center justify-center ') + (value('icon') === pair()[0] ? 'bg-accent' : 'bg-secondary')} disabled={disabled()} accessibilityLabel={t('settings.projects.actions.field.iconAria', { icon: pair()[0] })} onPress={() => update('icon', pair()[0])}><Icon name={pair()[1]} size={isDesktop() ? 15 : 20} /></Button>}</Each></View>
        </SettingsRow>
        <SettingsInputRow label={t('settings.projects.page.field.projectIconBackgroundAria')} separated value={value('iconBackground')} disabled={disabled()} onChange={next => update('iconBackground', next.trim() || null)} />
      </SettingsGroup>
      <SettingsGroup label={t('settings.projects.actions.title')} description={t('settings.projects.actions.description')} actions={<View class="flex-row flex-wrap justify-end gap-2"><SettingsActionButton testID="project-action-add" disabled={auxiliaryDisabled('actions')} label={t('settings.projects.actions.actions.add')} onPress={addAction} />{sectionSave('actions')}</View>}>
        <If when={auxiliary().ready.actions && !auxiliary().actions.length}><SettingsRow label={t('settings.projects.actions.state.empty')} /></If>
        <Each of={auxiliary().actions} key={a => a.id}>{(a, i) => <>
          <SettingsRow layout="stacked" separated={i() > 0}><View class="flex-row items-center gap-2"><Button testID={`project-action-expand-${a().id}`} class={isDesktop() ? 'h-8 px-1.5 rounded-md hover:bg-accent flex-1 flex-row gap-2 items-center' : 'min-h-9 flex-1 flex-row gap-2 items-center'} onPress={() => setS('expanded', { ...s.expanded(), [a().id]: !s.expanded()[a().id] })}><Icon name={s.expanded()[a().id] ? 'arrow-down-s' : 'arrow-right-s'} size={isDesktop() ? 15 : 20} /><Icon name={projectSettingsActionIcons.find(ic => ic.key === a().icon)?.Icon || 'play'} size={isDesktop() ? 15 : 20} /><Text class="flex-1 text-foreground">{a().name.trim() || t('settings.projects.actions.state.untitled')}</Text></Button>
            <Button testID={`project-action-delete-${a().id}`} class={isDesktop() ? 'size-7 rounded-md hover:bg-accent items-center justify-center' : 'min-h-11 min-w-11 items-center justify-center'} disabled={auxiliaryDisabled('actions')} accessibilityLabel={t('settings.common.actions.delete')} onPress={() => editor?.edit('actions', { actions: auxiliary().actions.filter(item => item.id !== a().id) })}><Icon name="delete-bin" size={isDesktop() ? 15 : 20} /></Button></View></SettingsRow>
          <If when={!!s.expanded()[a().id]}>
            <SettingsInputRow testID={`project-action-name-${a().id}`} label={t('settings.projects.actions.field.actionNamePlaceholder')} separated value={a().name} disabled={auxiliaryDisabled('actions')} onChange={name => actionUpdate(a().id, { name })} />
            <SettingsRow label={t('settings.projects.actions.field.selectIconAria')} separated><Button testID={`project-action-icon-picker-${a().id}`} class={isDesktop() ? 'size-7 rounded-md hover:bg-accent items-center justify-center' : 'size-9 items-center justify-center'} accessibilityLabel={t('settings.projects.actions.field.selectIconAria')} disabled={auxiliaryDisabled('actions')} onPress={() => setS('iconPicker', a().id)}><Icon name={projectSettingsActionIcons.find(ic => ic.key === a().icon)?.Icon || 'play'} size={isDesktop() ? 15 : 20} /></Button></SettingsRow>
            <SettingsInputRow testID={`project-action-command-${a().id}`} label={t('settings.projects.actions.field.command')} separated layout="stacked" multiline value={a().command} disabled={auxiliaryDisabled('actions')} onChange={command => actionUpdate(a().id, { command })} />
            <SettingsToggleRow testID={`project-action-url-toggle-${a().id}`} label={t('settings.projects.actions.field.autoOpenUrl')} description={t('settings.projects.actions.field.autoOpenUrlDescription')} checked={a().autoOpenUrl === true} separated disabled={auxiliaryDisabled('actions')} onChange={autoOpenUrl => actionUpdate(a().id, { autoOpenUrl })} />
            <If when={a().autoOpenUrl === true}><SettingsInputRow testID={`project-action-url-${a().id}`} label={t('settings.projects.actions.field.overrideUrlPlaceholder')} description={t('settings.projects.actions.field.overrideUrlTooltip')} separated value={a().openUrl || ''} disabled={auxiliaryDisabled('actions')} onChange={openUrl => actionUpdate(a().id, { openUrl })} /></If>
          </If>
        </>}</Each>
        <If when={!projectSettingsActionsValid(auxiliary().actions)}><SettingsRow description={t('settings.projects.actions.validation.fillNameAndCommand')} separated /></If>
        <If when={auxiliary().saved === 'actions'}>{sectionFeedback('actions')}</If>
      </SettingsGroup>
      <SettingsGroup label={t('settings.projects.page.section.worktree')} actions={s.git() === true ? sectionSave('setup') : undefined} description={s.git() === true ? `${t('settings.yuri.worktrees.setup.tooltipPrefix')} $ROOT_PROJECT_PATH ${t('settings.yuri.worktrees.setup.tooltipSuffix')}` : undefined}>
        <If when={s.git() === false}><SettingsRow label={t('settings.yuri.worktrees.state.gitOnly')} /></If>
        <If when={s.git() === true}>
          <Each of={auxiliary().commandIDs} key={id => id}>{(commandID, index) => <SettingsRow label={t('settings.yuri.worktrees.setup.title')} separated={index() > 0}>
            <SettingsTextInput testID={`project-setup-command-${index()}`} accessibilityLabel={t('settings.yuri.worktrees.setup.title')} autoCapitalize="none" autoCorrect={false} value={auxiliary().commands[index()]} disabled={setupInputDisabled()} onChange={next => editor?.updateCommand(commandID(), next)} />
            <Button testID={`project-setup-delete-${index()}`} class={isDesktop() ? 'size-7 rounded-md hover:bg-accent items-center justify-center' : 'size-9 items-center justify-center'} disabled={auxiliaryDisabled('setup')} accessibilityLabel={t('settings.yuri.worktrees.setup.removeCommandAria')} onPress={() => editor?.removeCommand(commandID())}><Icon name="close" size={isDesktop() ? 15 : 20} /></Button>
          </SettingsRow>}</Each>
          <SettingsRow layout="stacked" separated={!!auxiliary().commandIDs.length}><SettingsActionButton testID="project-setup-add" disabled={auxiliaryDisabled('setup')} label={t('settings.yuri.worktrees.setup.addCommand')} onPress={() => editor?.appendCommand()} /></SettingsRow>
          <SettingsToggleRow testID="project-setup-wait" label={t('settings.yuri.worktrees.setup.waitForCommands')} checked={auxiliary().wait} separated disabled={auxiliaryDisabled('setup')} onChange={wait => { editor?.edit('setup', { wait }); void editor?.save('setup'); }} />
          <If when={auxiliary().saved === 'setup'}>{sectionFeedback('setup')}</If>
        </If>
      </SettingsGroup>
      <Sheet open={!!s.iconPicker()} onOpenChange={e => { if (!e.open) setS('iconPicker', null); }} popupClass={isDesktop() ? 'rounded-xl p-4 gap-3' : 'rounded-t-3xl p-5 gap-3'} popupStyle={settingsCanvasStyle()}>
        <If when={!!s.iconPicker()}><Text class="text-base text-foreground">{t('settings.projects.actions.field.selectIconAria')}</Text><View class="flex-row flex-wrap gap-2"><Each of={projectSettingsActionIcons}>{ic => <Button testID={`project-action-icon-${ic().key}`} class={(isDesktop() ? 'size-8 items-center justify-center rounded-md hover:bg-accent ' : 'min-h-11 min-w-11 items-center justify-center rounded-xl ') + ((auxiliary().actions.find(a => a.id === s.iconPicker())?.icon || 'play') === ic().key ? 'bg-accent' : 'bg-secondary')} disabled={auxiliaryDisabled('actions')} accessibilityLabel={t('settings.projects.actions.field.iconAria', { icon: ic().key })} onPress={() => { const id = s.iconPicker(); if (id) actionUpdate(id, { icon: ic().key }); setS('iconPicker', null); }}><Icon name={ic().Icon} size={isDesktop() ? 15 : 20} /></Button>}</Each></View><SettingsActionButton label={t('settings.common.actions.cancel')} onPress={() => setS('iconPicker', null)} /></If>
      </Sheet>
    </If>
  </Scroll><If when={state.busy() && (!editing || !state.ready() || !!s.workspace())}><SettingsSheetLoading /></If>
    <SettingsErrorToast testID="project-section-error" title={sectionError() ? t(projectSettingsErrorKey(sectionError()!)) : null} description={sectionError() && auxiliary().errors[sectionError()!].startsWith('HTTP ') ? auxiliary().errors[sectionError()!] : undefined} /></View>;
}
