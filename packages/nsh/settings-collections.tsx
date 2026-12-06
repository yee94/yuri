import { effect, safeArea, Scroll, signal, Text, token, untracked, View, type JSX, type ViewRef, type ScrollRef } from 'nsh';
import { AlertDialog, Button, TextView } from 'nsh/base';
import { showNativeConfirm } from './confirm-dialog';
import { t } from './i18n';
import { nativeCodeTextViewStyles } from './appearance';
import { nativeEditorTextStyle } from './native-editor-style';
import { Icon } from './Icon';
import { navigationIconActionClass } from './navigation-actions';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { record, text, type Row } from './model';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { SettingsProviders } from './settings-providers';
import { SettingsSkillFiles } from './settings-skill-files';
import { SettingsPermissions, SettingsSavedPermissions } from './settings-permissions';
import { SettingsMcpLive } from './settings-mcp-live';
import { SettingsPluginRuntime } from './settings-plugin-runtime';
import { SettingsMcpImport } from './settings-mcp-import';
import { nativeAgentEditor, nativeAgentPatch, nativeCollectionChanges, nativeCollectionDraft, nativePluginFileNameValid, parseNativePluginOptions, stringifyNativePluginOptions } from './settings-collections-core';
import { collectionCopyName, createCollectionRename } from './settings-collection-operations';
import { createCollectionJSONCCopy, collectionJSONCEntry, type CollectionJSONCSource } from './settings-collection-jsonc';
import { createNativeAgentScopeMove } from './settings-collection-scope';
import { SettingsCollectionKV } from './settings-collection-kv';
import { SettingsCollectionPicker } from './settings-collection-picker';
import { SettingsCollectionPlugins } from './settings-collection-plugins';
import { SettingsCollectionDirectory } from './settings-collection-directory';
import { NativeSheet } from './native-sheet';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { createSettingsTargetNavigation, prepareCollectionSearchTarget } from './settings-search-core';
import { SettingsConfirmButton, SettingsEditorSheetHeader, SettingsPageActions, SettingsFeedback, SettingsField, SettingsGroup, SettingsRow, SettingsSelect, SettingsSheetLoading, SettingsTextInput, SettingsToggleRow, settingsAction, settingsCanvasStyle, settingsPageContent, settingsPageLifetime, settingsPullToRefresh, settingsSegmentedOption, settingsSegmentedText, settingsSegmentedTrack, type SettingsOperation } from './settings-controls';
import { readSettingsCollection, scopedSettingsPath, settingsMutation, settingsObject, settingsSkillReadOnly, type SettingsDomain } from './settings-protocol';

export type SettingsCollectionDraft = { editor: Row; config: Row; jsonc?: CollectionJSONCSource };
type CollectionRenameSource = { item: Row; snapshot: SettingsCollectionDraft };
export type SettingsCollectionNavigation = { blocked: boolean; back: () => void };
export type SettingsCollectionRoute = SettingsRoute & { collectionDraft?: SettingsCollectionDraft };
export type SettingsCollectionCallbacks = {
  onCollectionDirectory?: (directory: string | undefined, route: SettingsCollectionRoute) => void;
  onCollectionNavigation?: (navigation: SettingsCollectionNavigation) => void;
};
type Props = SettingsCallbacks & SettingsCollectionRoute & SettingsCollectionCallbacks & { directory?: string; active?: boolean };
const collectionRevision = signal({ key: '', revision: 0 });
export function SettingsCollection(props: Props) {
  if (props.page === 'providers') return <SettingsProviders {...props} />;
  const domain = props.page as SettingsDomain;
  const directory = props.directory;
  const state = settingsPageLifetime(() => props.active !== false), rows = signal<Row[]>([]), draft = signal<Row>({ scope: 'user', name: '', type: 'local', enabled: true, mode: 'primary' });

  const changed = signal<Row>({}), original = signal<Row>({}), initial = signal<Row>({});
  const name = signal(props.create ? text(props.collectionDraft?.editor.name) : props.entity || '');
  const options = signal(''), commandText = signal(''), committed = signal(false);
  const pluginCreateMode = signal<'npm' | 'path' | 'file'>('npm');
  const importing = signal(false), pluginBusy = signal(false);
  const writePending = signal(false);
  let copyJournal: ReturnType<typeof createCollectionJSONCCopy> | undefined;
  let scopeJournal: ReturnType<typeof createNativeAgentScopeMove> | undefined;
  const pendingPhase = () => scopeJournal?.phase() || copyJournal?.phase();
  const prepared = prepareCollectionSearchTarget(props.page, props.target);
  const creating = !!props.create || !!prepared?.create;
  const editing = !!props.entity || creating;
  const renameOpen = signal(false), renameName = signal(''), renameRevision = signal(0);
  let renameSource: CollectionRenameSource | null = null;
  let renameOperation: ReturnType<typeof createCollectionRename> | null = null;
  const renameJournals = new Map<string, { operation: ReturnType<typeof createCollectionRename>; source: CollectionRenameSource; nextName: string }>();
  const renamePhase = () => { renameRevision(); return renameOperation?.phase(); };
  let scroll: ScrollRef | undefined;
  const navigation = createSettingsTargetNavigation(() => scroll, () => current(), () => state.operation()?.current ?? (() => false), androidNavigationHeaderTopInset);
  const targets = new Map<string, ViewRef>();
  const anchor = (id: string) => (ref: ViewRef) => { targets.set(id, ref); };
  const reveal = (id: string) => { const ref = targets.get(id); if (props.target === id && ref) void navigation.reveal(ref); };
  const revisionKey = `${state.identityKey}:${domain}:${directory || ''}`;
  const invalidate = () => collectionRevision.set({ key: revisionKey, revision: collectionRevision().revision + 1 });
  const readOnly = () => domain === 'skills.installed' && settingsSkillReadOnly(original());
  const value = (key: string) => typeof draft()[key] === 'number' ? String(draft()[key]) : text(draft()[key]);
  const current = () => state.current() && props.directory === directory;
  const locked = () => !current() || state.busy() || pluginBusy() || !state.ready() || committed() || readOnly() || writePending();
  const changes = () => nativeCollectionChanges(draft(), initial(), changed());
  const isPluginFileMode = () => domain === 'plugins' && (creating ? pluginCreateMode() === 'file' : !!original().file);
  const pluginOptionsValid = () => isPluginFileMode() || parseNativePluginOptions(options()).ok;
  const pluginOptionsDirty = () => !isPluginFileMode() && options() !== stringifyNativePluginOptions(original().options);
  const pluginFileNameInvalid = () => domain === 'plugins' && creating && pluginCreateMode() === 'file' && name().trim() !== '' && !nativePluginFileNameValid(name().trim());
  const dirty = () => writePending() || editing && !committed() && (creating || Object.keys(changes()).length > 0 || domain === 'plugins' && pluginOptionsDirty());
  const back = async () => {
    if (state.busy() || pluginBusy()) return;
    const operation = state.operation(); if (!operation?.current()) return;
    if (!dirty()) { props.onBack(); return; }
    const answer = await showNativeConfirm({ title: t('filesView.unsaved.title'), description: t(writePending() ? 'settings.yuri.sessionRetention.result.uncertain' : 'sessions.scheduledTasks.workspace.confirm.discardChanges'), actions: [{ id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' }, { id: 'discard', label: t('filesView.unsaved.discard'), role: 'destructive' }] });
    if (answer.action === 'discard' && operation.current()) props.onBack();
  };
  effect(() => { const blocked = state.busy() || pluginBusy() || dirty(); untracked(() => props.onCollectionNavigation?.({ blocked, back: () => { void back(); } })); });
  function set(key: string, value: unknown) { if (locked()) return; draft.set({ ...draft(), [key]: value }); changed.set({ ...changed(), [key]: value }); }
  function target(id: string, content: () => JSX.Element) {
    return <View testID={`settings-target-${id}`} ref={anchor(id)} onLayout={() => reveal(id)}
      class={props.target === id ? 'bg-accent' : undefined}>{content()}</View>;
  }
  function input(key: string, title: I18nKey, separated = false, stacked = false) {
    return <SettingsRow label={t(title)} separated={separated} layout={stacked ? 'stacked' : 'inline'}>
      <SettingsTextInput testID={`settings-${key}`} accessibilityLabel={t(title)} value={value(key)} disabled={locked()}
        autoCapitalize="none" autoCorrect={false} multiline={stacked} onChange={next => set(key, next)} />
    </SettingsRow>;
  }
  function editor(id: string, key: string, title: I18nKey) {
    return target(id, () => <SettingsGroup label={t(title)}><SettingsRow layout="flush">
      <If when={!readOnly()}>
        <SettingsTextInput testID={`settings-${key}`} accessibilityLabel={t(title)} value={value(key)}
          multiline inputStyle={nativeEditorTextStyle()} autoCapitalize="none" autoCorrect={false} disabled={locked()} onChange={next => set(key, next)} />
      </If>
      <If when={readOnly()}>
        <TextView markdown={value(key)} selectable styles={nativeCodeTextViewStyles()} class="text-foreground" />
      </If>
    </SettingsRow></SettingsGroup>);
  }
  function choice(key: string, title: I18nKey, values: string[], separated?: boolean) {
    const labels: Record<string, I18nKey> = { user: 'settings.plugins.scope.user', project: 'settings.plugins.scope.project', primary: 'settings.agents.page.mode.primary', subagent: 'settings.agents.page.mode.subagent', all: 'settings.agents.page.mode.all', local: 'settings.mcp.page.transport.local', remote: 'settings.mcp.page.transport.remote' };
    return <SettingsRow label={t(title)} separated={separated}>
      <SettingsSelect label={t(title)} value={value(key)} disabled={locked()}
        items={values.map(item => ({ value: item, title: labels[item] ? t(labels[item]) : item }))} onChange={next => set(key, next)} />
    </SettingsRow>;
  }
  async function load(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    await state.perform(async (operation) => {
      if (creating) {
        if (!state.ready()) {
          const next: Row = { ...draft(), ...props.collectionDraft?.editor, ...(prepared?.draft || {}) };
          if (!directory && next.scope === 'project') next.scope = 'user';
          draft.set(next); initial.set(next); changed.set({});
          commandText.set(Array.isArray(next.command) ? (next.command as string[]).join('\n') : '');
        }
        state.ready.set(true); return;
      }
      if (!(operation.current() && current())) return;
      const loaded = await readSettingsCollection(operation.request, domain, directory);
      if (!(operation.current() && current())) return;
      rows.set(loaded);
      if (editing && !state.ready()) {
        let item = loaded.find(row => String(row.id || row.name) === props.entity);
        if (!item) throw new Error(t('settings.agents.sidebar.toast.definitionNotFound'));
        if (domain === 'skills.installed') {
          const detail = settingsObject(await operation.request(scopedSettingsPath(`/api/config/skills/${encodeURIComponent(name())}`, directory)));
          const source = record(record(detail.sources).md);
          item = { ...item, ...detail, description: source.description ?? item.description, instructions: source.instructions, targetPath: source.path, supportingFiles: source.supportingFiles };
        }
        if (domain === 'plugins' && item.file) item = { ...item, ...settingsObject(await operation.request(scopedSettingsPath(`/api/config/plugins/file/${encodeURIComponent(name())}`, directory))) };
        if (domain === 'agents') item = await nativeAgentEditor(operation.request, item, directory);
        if (!(operation.current() && current())) return;
        original.set(item);
        if (domain !== 'plugins') name.set(text(item.name) || name());
        const next: Row = { ...item, scope: item.scope || 'user' };
        draft.set(next); initial.set(next); changed.set({});
        commandText.set(Array.isArray(next.command) ? (next.command as string[]).join('\n') : '');
        options.set(stringifyNativePluginOptions(item.options));
      }
      state.ready.set(true);
    }, operation);
  }
  void load();
  state.observeOperation(operation => { copyJournal?.replaceLane(operation); scopeJournal?.replaceLane(operation); for (const journal of renameJournals.values()) journal.operation.replaceLane(operation); if (operation) void load(operation); });
  let seenRevision = collectionRevision().revision;
  effect(() => {
    const next = collectionRevision();
    if (next.revision === seenRevision) return;
    seenRevision = next.revision;
    if (!editing && next.key === revisionKey) untracked(() => { if (current()) void load(); });
  });
  async function save(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    if (locked() && !writePending() || importing() || state.busy() || !current()) return;
    await state.perform(async (operation) => {
      if (domain !== 'plugins' && !name().trim()) throw new Error(t('settings.mcp.page.toast.nameRequired'));
      const edits = domain === 'agents' ? nativeAgentPatch(changes()) : changes();
      const body: Row = creating ? { ...draft(), name: name().trim() } : { ...edits, scope: draft().scope };
      if (domain === 'mcp') {
        const command = draft().command;
        if (draft().type === 'local' && (!Array.isArray(command) || !command.length)) throw new Error(t('settings.mcp.page.toast.localCommandRequired'));
        if (draft().type === 'remote' && !value('url').trim()) throw new Error(t('settings.mcp.page.toast.remoteUrlRequired'));
      }
      if (domain === 'commands' && !value('template').trim()) throw new Error(t('settings.commands.page.toast.templateRequired'));
      if (domain === 'skills.installed') {
        if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(name())) throw new Error(t('settings.skills.page.toast.invalidSkillName'));
        if (!value('description').trim()) throw new Error(t('settings.skills.page.toast.descriptionRequired'));
        if (!creating && original().targetPath) body.targetPath = original().targetPath;
      }
      if (domain === 'plugins') {
        if (creating && pluginCreateMode() === 'file') {
          const trimmedFileName = name().trim();
          if (!trimmedFileName || !nativePluginFileNameValid(trimmedFileName)) throw new Error(t('settings.plugins.validation.fileName'));
          if (!value('content').trim()) throw new Error(t('assistants.state.invalidConfiguration'));
        } else if (!isPluginFileMode()) {
          if (!value('spec').trim()) throw new Error(t('settings.plugins.validation.specRequired'));
          const parsedOptions = parseNativePluginOptions(options());
          if (!parsedOptions.ok) throw new Error(t('settings.plugins.page.field.options.invalidJson'));
          if (creating) {
            if (parsedOptions.value !== undefined) body.options = parsedOptions.value;
          } else if (pluginOptionsDirty()) {
            body.options = parsedOptions.value ?? {};
          }
        }
      }
      if ('steps' in body) {
        const steps = Number(body.steps);
        if (!Number.isSafeInteger(steps) || steps < 1) throw new Error(t('assistants.state.invalidConfiguration'));
        body.steps = steps;
      }
      if ('timeout' in body && body.timeout !== null && body.timeout !== '') {
        const timeout = Number(body.timeout);
        if (!Number.isSafeInteger(timeout) || timeout < 1) throw new Error(t('assistants.state.invalidConfiguration'));
        body.timeout = timeout;
      }
      if (body.timeout === '') body.timeout = null;
      const mutation = settingsMutation(domain, name().trim(), body, creating, directory);
      if (creating && props.collectionDraft && ['agents', 'commands', 'skills.installed'].includes(domain)) {
        const raw = { ...props.collectionDraft.config };
        for (const [key, value] of Object.entries({ ...edits, ...('steps' in body ? { steps: body.steps } : {}) })) { if (domain === 'agents' && key === 'system') raw.prompt = value; else raw[key] = value; }
        mutation.body = { ...raw, ...(domain === 'skills.installed' ? { name: name().trim() } : {}), scope: draft().scope };
      }
      if (domain === 'plugins' && creating && pluginCreateMode() === 'file') {
        mutation.path = scopedSettingsPath('/api/config/plugins/file', directory);
        mutation.method = 'POST';
        mutation.body = { fileName: name().trim(), content: value('content'), scope: draft().scope || 'user' };
      } else if (domain === 'plugins' && original().file) {
        mutation.path = scopedSettingsPath(`/api/config/plugins/file/${encodeURIComponent(name())}`, directory);
        mutation.method = 'PUT'; mutation.body = { content: draft().content };
      }
      let result: Row = {};
      if (!creating && domain === 'agents' && original().isBuiltIn !== true && (scopeJournal || draft().scope !== initial().scope)) {
        if (!scopeJournal) {
          const from = initial().scope, to = draft().scope;
          if ((from !== 'user' && from !== 'project') || (to !== 'user' && to !== 'project')) throw new Error(t('assistants.state.invalidConfiguration'));
          scopeJournal = createNativeAgentScopeMove({ name: name(), from, to, directory, patch: body }, operation.request, operation.current);
        }
        const journal = scopeJournal;
        writePending.set(true);
        try { await journal.advance(); }
        finally { const phase = journal.phase(); writePending.set(phase !== 'draft' && phase !== 'done'); if (phase === 'draft') scopeJournal = undefined; }
        if (!operation.current()) return;
        if (journal.phase() !== 'done') { state.notice.set(t('settings.agents.sidebar.toast.removeOldAfterRenameFailed')); return; }
        writePending.set(false);
      } else if (creating && domain === 'commands' && props.collectionDraft?.jsonc) {
        const snapshot = props.collectionDraft;
        if (!copyJournal) {
          const jsonc = snapshot.jsonc!;
          const to = draft().scope;
          const sameProjectFile = to === 'project' && jsonc.scope === 'project' && directory && jsonc.path.startsWith(`${directory.replace(/\/$/, '')}/`);
          const destination = to === 'user' ? { path: '', global: true } : sameProjectFile ? undefined : directory ? { path: `${directory.replace(/\/$/, '')}/.opencode/opencode.jsonc`, allowMissing: true } : undefined;
          if (to === 'project' && !directory) throw new Error(t('assistants.state.invalidConfiguration'));
          copyJournal = createCollectionJSONCCopy({ ...jsonc, directory, destination }, operation.request, operation.current);
        }
        const originalJSON = collectionJSONCEntry(snapshot.jsonc!.raw, 'command', snapshot.jsonc!.name).value;
        const merged = { ...snapshot.config, ...edits };
        const patch = Object.fromEntries(Object.entries(merged).filter(([key, value]) => key !== 'scope' && JSON.stringify(value) !== JSON.stringify(originalJSON[key])));
        const journal = copyJournal;
        writePending.set(true);
        try { await journal.save(name().trim(), patch); }
        finally { const phase = journal.phase(); writePending.set(phase !== 'draft' && phase !== 'done'); if (phase === 'draft') copyJournal = undefined; }
        if (!operation.current()) return;
        writePending.set(false);
      } else result = await operation.transaction(mutation.path, mutation.method, mutation.body);
      if (!(operation.current() && current())) return;
      committed.set(true);
      if (domain === 'plugins') original.set({ ...original(), ...draft(), ...('options' in body ? { options: body.options } : {}) });
      invalidate();
      const success: I18nKey = domain === 'commands' ? 'settings.commands.page.toast.updated'
        : domain === 'skills.installed' ? 'settings.skills.page.toast.skillUpdated'
        : domain === 'plugins' ? (creating ? 'settings.plugins.toast.created' : 'settings.plugins.toast.updated')
        : domain === 'mcp' ? 'settings.mcp.page.toast.savedReloading'
        : 'settings.agents.page.toast.savedNextRequest';
      state.notice.set(t(result.requiresManualRestart ? 'settings.agents.page.toast.savedManualRestart'
        : result.reloadFailed ? (domain === 'plugins' ? 'settings.plugins.toast.reloadFailed' : 'settings.mcp.page.toast.savedReloadFailed')
        : success));
    }, operation);
  }
  async function changeDirectory(next: string | undefined) {
    const operation = state.operation(); if (!operation?.current() || state.busy() || writePending()) return;
    if (dirty()) {
      const answer = await showNativeConfirm({ title: t('filesView.unsaved.title'), description: t('sessions.scheduledTasks.workspace.confirm.discardChanges'), actions: [{ id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' }, { id: 'discard', label: t('filesView.unsaved.discard'), role: 'destructive' }] });
      if (!operation.current() || answer.action !== 'discard') return;
    }
    const route: SettingsCollectionRoute = { page: props.page, entity: props.entity, create: props.create, target: props.target, collectionDraft: props.collectionDraft, directory: next };
    if (props.onCollectionDirectory) props.onCollectionDirectory(next, route); else props.onOpen(route);
  }
  async function menu(item: Row) {
    if (!current() || state.busy() || !['agents', 'commands', 'skills.installed'].includes(domain)) return;
    const operation = state.operation(); if (!operation?.current()) return;
    const answer = await AlertDialog.show({ presentation: 'actionSheet', title: text(item.name), actions: [
      ...(!settingsSkillReadOnly(item) ? [{ id: 'rename', label: t('settings.common.actions.rename') }] : []),
      { id: 'copy', label: t('settings.common.actions.duplicate') },
      { id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' },
    ] });
    if (!operation.current() || !['rename', 'copy'].includes(answer.action || '')) return;
    await state.perform(async lane => {
      const snapshot = await nativeCollectionDraft(lane.request, domain as 'agents' | 'commands' | 'skills.installed', item, directory);
      if (!lane.current()) return;
      if (answer.action === 'copy') {
        const route: SettingsCollectionRoute = { page: props.page, directory, create: true, collectionDraft: { ...snapshot, editor: { ...snapshot.editor, name: collectionCopyName(text(item.name), rows()) } } };
        props.onOpen(route);
      } else {
        if (snapshot.editor.isBuiltIn === true || settingsSkillReadOnly(item)) throw new Error(t('settings.agents.sidebar.toast.definitionNotFound'));
        const pending = renameJournals.get(text(item.name));
        renameSource = pending?.source || { item, snapshot }; renameOperation = pending?.operation || null; renameName.set(pending?.nextName || text(item.name)); renameRevision.set(renameRevision() + 1); renameOpen.set(true);
      }
    }, operation);
  }
  async function rename() {
    const operation = state.operation(); if (!operation?.current() || !renameSource) return;
    const source = renameSource;
    await state.perform(async lane => {
      if (!renameOperation) {
        const sanitized = renameName().trim().replace(/\s+/g, '-');
        const nextName = domain === 'skills.installed' ? sanitized.toLowerCase() : sanitized;
        if (domain === 'skills.installed' && !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(nextName)) throw new Error(t('settings.skills.page.toast.invalidSkillName'));
        if (!nextName || rows().some(row => row.name === nextName)) throw new Error(t('settings.agents.sidebar.toast.agentExists'));
        renameOperation = createCollectionRename({ domain: domain as 'agents' | 'commands' | 'skills.installed', name: text(source.item.name), nextName, config: source.snapshot.config, scope: text(source.snapshot.editor.scope) || 'user', directory }, lane.request, lane.current);
        renameJournals.set(text(source.item.name), { operation: renameOperation, source, nextName });
      }
      try { await renameOperation.advance(); }
      finally { renameRevision.set(renameRevision() + 1); }
      if (!lane.current()) return;
      invalidate();
      if (renameOperation.phase() === 'done') { renameJournals.delete(text(source.item.name)); renameOpen.set(false); }
      else state.notice.set(t('settings.agents.sidebar.toast.removeOldAfterRenameFailed'));
    }, operation);
    if (operation.current() && renamePhase() === 'done') await load(operation);
  }
  async function remove() {
    if (locked()) return;
    await state.perform(async operation => {
      if (readOnly()) return;
      const deleteDisplayName = domain === 'plugins'
        ? (text(original().fileName) || text(original().filename) || text(original().spec) || name())
        : name();
      const choice = await showNativeConfirm({
        title: domain === 'plugins' ? t('settings.plugins.sidebar.deleteDialog.title') : t('settings.mcp.page.deleteDialog.title', { name: deleteDisplayName }),
        description: domain === 'plugins' ? t('settings.plugins.sidebar.deleteDialog.description', { name: deleteDisplayName }) : undefined,
        actions: [{ id: 'cancel', label: t('settings.plugins.dialog.add.action.cancel'), role: 'cancel' }, { id: 'delete', label: t('mobile.instances.delete'), role: 'destructive' }],
      });
      if (choice.action !== 'delete' || !operation.current() || !current()) return;
      const mutation = settingsMutation(domain, name(), {}, false, directory);
      const path = original().file ? scopedSettingsPath(`/api/config/plugins/file/${encodeURIComponent(name())}`, directory) : mutation.path;
      await operation.transaction(path, 'DELETE', domain === 'agents' ? { scope: draft().scope } : undefined);
      if (!operation.current() || !current()) return;
      invalidate(); props.onBack();
    });
  }
  const canSaveEntity = () => {
    if (locked() || importing()) return false;
    if (domain === 'plugins') {
      if (!pluginOptionsValid()) return false;
      if (creating) {
        if (pluginCreateMode() === 'file') return !!name().trim() && !pluginFileNameInvalid() && !!value('content').trim();
        return !!value('spec').trim();
      }
      return Object.keys(changes()).length > 0 || pluginOptionsDirty();
    }
    return creating || Object.keys(changes()).length > 0;
  };
  const headerClusterPlacement = () => props.registerHeader ? 'group' : 'sheet';
  const entityAction = (reload?: JSX.Element) => {
    const showDelete = () => !creating && !committed() && !readOnly();
    const confirmAction = <>
      <If when={writePending()}>
        <SettingsConfirmButton inNavigationBar={!!props.registerHeader} label={t('settings.voice.volcengine.retry')} icon="refresh" disabled={state.busy() || !current()} onPress={() => { void save(); }} />
      </If>
      <If when={!committed() && !readOnly() && !writePending()}>
        <SettingsConfirmButton inNavigationBar={!!props.registerHeader} label={t('settings.plugins.page.action.save')}
          status={state.busy() ? 'saving' : undefined}
          disabled={!canSaveEntity()} onPress={() => { void save(); }} />
      </If>
      <If when={committed()}>
        <SettingsConfirmButton inNavigationBar={!!props.registerHeader} label={t('gitView.common.done')} onPress={props.onBack} />
      </If>
    </>;
    if (creating && !reload) return confirmAction;
    return <View class="flex-row items-center gap-1">
      <If when={showDelete()}>
        <Button testID="settings-entity-delete" class={navigationIconActionClass(headerClusterPlacement())}
          accessibilityLabel={t('settings.common.actions.delete')} disabled={locked()} onPress={() => { void remove(); }}>
          <Icon name="delete-bin" size={18} color={token('destructive')} />
        </Button>
      </If>
      {reload}
      {confirmAction}
    </View>;
  };
  const collectionGroups = (): { label?: string; items: Row[] }[] => {
    const items = rows();
    if (domain === 'agents' || domain === 'commands') {
      return [
        { label: domain === 'agents' ? t('settings.agents.sidebar.section.builtIn') : t('settings.commands.sidebar.section.builtIn'), items: items.filter(item => item.isBuiltIn === true) },
        { label: domain === 'agents' ? t('settings.agents.sidebar.section.custom') : t('settings.commands.sidebar.section.custom'), items: items.filter(item => item.isBuiltIn !== true) },
      ].filter(group => group.items.length > 0);
    }
    if (domain === 'mcp') return [
      { label: t('settings.mcp.sidebar.group.projectServers'), items: items.filter(item => item.scope === 'project') },
      { label: t('settings.mcp.sidebar.group.userServers'), items: items.filter(item => item.scope !== 'project') },
    ].filter(group => group.items.length > 0);
    if (domain === 'skills.installed') return [
      { label: t('settings.skills.sidebar.section.project'), items: items.filter(item => item.scope === 'project') },
      { label: t('settings.skills.sidebar.section.user'), items: items.filter(item => item.scope !== 'project') },
    ].filter(group => group.items.length > 0);
    return items.length ? [{ label: undefined, items }] : [];
  };
  const emptyLabel: I18nKey = domain === 'agents' ? 'settings.agents.sidebar.empty.title' : domain === 'commands' ? 'settings.commands.sidebar.empty.title'
    : domain === 'skills.installed' ? 'settings.skills.sidebar.empty.title' : 'settings.mcp.sidebar.empty.title';
  const canManageRows = ['agents', 'commands', 'skills.installed'].includes(domain);
  const hasScope = creating || domain === 'agents';
  const nameField = (label: I18nKey) => <SettingsRow label={t(label)}>
    <SettingsTextInput accessibilityLabel={t(label)} value={name()} disabled={!creating || locked()} autoCapitalize="none" autoCorrect={false}
      onChange={next => { if (!locked()) name.set(next); }} />
  </SettingsRow>;
  const scopeField = () => choice('scope', 'settings.agents.page.field.scope', directory ? ['user', 'project'] : ['user'], domain !== 'plugins' || !!original().file);
  return <View class="flex-1"><Scroll ref={ref => { scroll = ref; }} onScroll={navigation.onScroll} class="flex-1" contentStyle={settingsPageContent()} onScrollDragEnd={settingsPullToRefresh(() => { if (!dirty()) void load(); })}>
    <If when={editing && state.ready() && (domain !== 'plugins' || creating)}><SettingsPageActions register={props.registerHeader}>{entityAction()}</SettingsPageActions></If>
    <If when={editing && state.ready() && domain === 'plugins' && !creating}>
      <SettingsPluginRuntime item={original()} directory={directory} active={props.active} registerHeader={props.registerHeader} headerActions={entityAction}
        disabled={state.busy() || (!committed() && (Object.keys(changes()).length > 0 || pluginOptionsDirty()))}
        onBusy={busy => pluginBusy.set(busy)} onUpdated={spec => { if (spec) { original.set({ ...original(), spec }); draft.set({ ...draft(), spec }); } committed.set(true); invalidate(); }} />
    </If>
    <SettingsFeedback state={state} />
    <If when={writePending()}><Text class="text-muted-foreground">{t(pendingPhase() === 'write-unknown' || pendingPhase() === 'unknown' ? 'settings.yuri.sessionRetention.result.uncertain' : 'settings.yuri.sessionRetention.result.ack')}</Text></If>
    <SettingsCollectionDirectory directory={directory} disabled={writePending()} selectingDisabled={state.busy() || writePending()} current={current} onChange={next => { void changeDirectory(next); }} />
    <If when={!editing}>
      <If when={domain === 'agents'}><SettingsSavedPermissions directory={props.directory} /></If>
      <SettingsPageActions register={props.registerHeader}>
        <Button testID="settings-collection-new" class={navigationIconActionClass(props.registerHeader ? 'navigation' : 'sheet')}
          accessibilityLabel={t(domain === 'agents' ? 'settings.agents.page.title.new' : domain === 'commands' ? 'settings.commands.page.title.new' : domain === 'mcp' ? 'settings.mcp.sidebar.actions.addServerTitle' : domain === 'skills.installed' ? 'settings.skills.page.title.newSkill' : 'settings.plugins.dialog.add.action.submit')}
          onPress={() => props.onOpen({ page: props.page, directory, create: true })}><Icon name="add" size={20} /></Button>
      </SettingsPageActions>
      <If when={domain === 'plugins'}><SettingsCollectionPlugins rows={rows()} ready={state.ready()} directory={directory} current={current} onUpdated={invalidate} onOpen={item => props.onOpen({ page: props.page, directory, entity: text(item.id) || text(item.name) })} /></If>
      <If when={domain !== 'plugins'}>
        <Each of={collectionGroups()} key={group => group.label || ''}>{group => <SettingsGroup label={group().label}>
          <Each of={group().items} key={item => text(item.id) || text(item.name)}>{(item, index) => <SettingsRow separated={index() > 0}
            label={text(item().name) || text(item().spec) || text(item().filename) || text(item().id)}
            description={text(item().description) || text(item().scope)}
            onLabelPress={() => props.onOpen({ page: props.page, directory, entity: text(item().id) || text(item().name) })}>
            <If when={canManageRows}><Button class="size-11 rounded-full items-center justify-center active:bg-accent disabled:opacity-40"
              disabled={state.busy()} onPress={() => { void menu(item()); }} accessibilityLabel={text(item().name)}><Icon name="more" /></Button></If>
          </SettingsRow>}</Each>
        </SettingsGroup>}</Each>
        <If when={state.ready() && !rows().length}><SettingsField label={t(emptyLabel)} /></If>
      </If>
      <NativeSheet open={renameOpen()} closeOnSwipe={!state.busy()} closeOnBackdropPress={!state.busy()} closeOnEscape={!state.busy()} onOpenChange={event => renameOpen.set(event.open)} popupStyle={settingsCanvasStyle()}>
        <SettingsEditorSheetHeader title={t('settings.common.actions.rename')} onClose={() => renameOpen.set(false)} closeDisabled={state.busy()}
          actions={<SettingsConfirmButton label={t('settings.common.actions.rename')} disabled={state.busy()} onPress={() => { void rename(); }} />} />
        <Scroll class="flex-1" contentStyle={settingsPageContent(safeArea().bottom)}>
          <SettingsFeedback state={state} />
          <SettingsField label={t('settings.common.actions.rename')}>
            <SettingsTextInput accessibilityLabel={t('settings.common.actions.rename')} value={renameName()} disabled={state.busy() || (!!renamePhase() && renamePhase() !== 'draft')}
              autoCapitalize="none" autoCorrect={false} onChange={next => renameName.set(next)} />
          </SettingsField>
        </Scroll>
      </NativeSheet>
    </If>
    <If when={editing && state.ready()}>
      <If when={domain === 'agents'}>
        <SettingsGroup label={t('settings.agents.page.section.identityRole')}>
          {target('agents.name', () => nameField('settings.agents.page.field.agentName'))}
          {target('agents.scope', scopeField)}
          {target('agents.description', () => input('description', 'settings.common.field.description', true, true))}
          {target('agents.mode', () => choice('mode', 'settings.agents.page.field.mode', ['primary', 'subagent', 'all'], true))}
        </SettingsGroup>
        <SettingsGroup label={t('settings.agents.page.section.modelParameters')}>
          {target('agents.model', () => <SettingsCollectionPicker value={value('model')} directory={directory} disabled={locked()} current={current} onChange={next => set('model', next)} />)}
          {target('agents.steps', () => input('steps', 'settings.agents.page.field.steps', true))}
          <SettingsToggleRow label={t('settings.agents.page.field.hidden')} checked={draft().hidden === true} disabled={locked()} separated onChange={next => set('hidden', next)} />
          <SettingsToggleRow label={t('settings.agents.page.field.disabled')} checked={draft().disabled === true} disabled={locked()} separated onChange={next => set('disabled', next)} />
        </SettingsGroup>
        {editor('agents.system-prompt', 'system', 'settings.agents.page.section.systemPrompt')}
        {target('agents.permissions', () => <SettingsPermissions rules={Array.isArray(draft().permissions) ? draft().permissions as Row[] : []} disabled={state.busy() || committed()} onChange={next => set('permissions', next)} />)}
      </If>
      <If when={domain === 'commands'}>
        <SettingsGroup label={t('settings.commands.page.section.identity')}>
          {target('commands.name', () => nameField('settings.commands.page.field.commandName'))}
          <If when={hasScope}>{scopeField()}</If>
          {target('commands.description', () => input('description', 'settings.common.field.description', true, true))}
        </SettingsGroup>
        <SettingsGroup label={t('settings.commands.page.section.executionContext')}>
          {target('commands.agent', () => <SettingsCollectionPicker agent value={value('agent')} directory={directory} disabled={locked()} current={current} onChange={next => set('agent', next)} />)}
          {target('commands.model', () => <SettingsCollectionPicker separated value={value('model')} directory={directory} disabled={locked()} current={current} onChange={next => set('model', next)} />)}
        </SettingsGroup>
        {editor('commands.template', 'template', 'settings.commands.page.section.template')}
      </If>
      <If when={domain === 'skills.installed'}>
        {target('skills.basic-information', () => <SettingsGroup label={t('settings.skills.page.section.basicInformation')}>
          {nameField('settings.skills.page.field.skillNameLocation')}
          <If when={hasScope}>{scopeField()}</If>
          {target('skills.description', () => <If when={readOnly()} else={() => input('description', 'settings.common.field.description', true, true)}>
            <SettingsRow label={t('settings.common.field.description')} description={value('description')} layout="stacked" separated />
          </If>)}
        </SettingsGroup>)}
        {editor('skills.instructions', 'instructions', 'settings.skills.page.section.instructions')}
        {target('skills.supporting-files', () => <SettingsSkillFiles name={name()} directory={directory} files={Array.isArray(draft().supportingFiles) ? draft().supportingFiles as Row[] : []} create={creating} readOnly={readOnly()} disabled={state.busy() || committed()} onDraft={next => set('supportingFiles', next)} />)}
      </If>
      <If when={domain === 'mcp'}>
        {target('mcp.server', () => <SettingsGroup label={t('settings.mcp.page.server.title')}>
          {nameField('settings.mcp.page.server.name')}
          <If when={hasScope}>{scopeField()}</If>
          {target('mcp.description', () => input('description', 'settings.common.field.description', true, true))}
          {choice('type', 'settings.mcp.page.server.transportMode', ['local', 'remote'], true)}
          <SettingsToggleRow label={t('settings.mcp.page.server.enable')} checked={draft().enabled !== false} disabled={locked()} separated onChange={next => set('enabled', next)} />
        </SettingsGroup>)}
        <If when={creating}><SettingsMcpImport name={name()} disabled={locked()} onOpenChange={next => importing.set(next)} onImport={(nextName, fields) => { if (locked()) return; name.set(nextName); draft.set({ ...draft(), ...fields }); changed.set({ ...changed(), ...fields }); if (Array.isArray(fields.command)) commandText.set((fields.command as string[]).join('\n')); state.notice.set(t('settings.mcp.page.toast.configImported')); }} /></If>
        <If when={draft().type === 'local'}>
          {target('mcp.command', () => <SettingsGroup label={t('settings.mcp.page.connection.command')}><SettingsRow layout="flush">
            <SettingsTextInput testID="settings-mcp-command" accessibilityLabel={t('settings.mcp.page.connection.command')} disabled={locked()} multiline value={commandText()}
              autoCapitalize="none" autoCorrect={false} onChange={next => { commandText.set(next); set('command', next.split('\n').filter(line => line.length > 0)); }} />
          </SettingsRow></SettingsGroup>)}
        </If>
        <If when={draft().type === 'remote'}>
          <SettingsGroup>{input('url', 'settings.mcp.page.connection.serverUrl')}</SettingsGroup>
          {target('mcp.advanced', () => <SettingsGroup label={t('settings.mcp.page.advanced.title')}>
            {input('timeout', 'settings.mcp.page.advanced.timeoutMs')}
            <SettingsToggleRow label={t('settings.mcp.page.advanced.oauthAutoDetection')} checked={draft().oauth !== false} disabled={locked()} separated onChange={next => set('oauth', next ? {} : false)} />
            <If when={draft().oauth !== false}><Each of={[
              ['clientId', 'settings.mcp.page.advanced.oauthClientIdPlaceholder'], ['clientSecret', 'settings.mcp.page.advanced.oauthClientSecretPlaceholder'], ['scope', 'settings.mcp.page.advanced.oauthScopesPlaceholder'], ['redirectUri', 'settings.mcp.page.advanced.oauthRedirectUriPlaceholder'],
            ] as const} key={pair => pair[0]}>{pair => <SettingsRow label={t(pair()[1])} separated>
              <SettingsTextInput testID={`mcp-oauth-${pair()[0]}`} accessibilityLabel={t(pair()[1])} value={text(record(draft().oauth)[pair()[0]])}
                masked={pair()[0] === 'clientSecret'} disabled={locked()} autoCapitalize="none" autoCorrect={false}
                onChange={next => { const oauth = { ...record(draft().oauth) }; if (next.trim()) oauth[pair()[0]] = next; else delete oauth[pair()[0]]; set('oauth', oauth); }} />
            </SettingsRow>}</Each></If>
          </SettingsGroup>)}
        </If>
        <Each of={draft().type === 'remote' ? ['environment', 'headers'] : ['environment']} key={mapKey => mapKey}>{mapKey =>
          target(mapKey() === 'environment' ? 'mcp.environment' : 'mcp.headers', () => <SettingsCollectionKV value={record(draft()[mapKey()])} headers={mapKey() === 'headers'} disabled={locked()} current={current} onChange={next => set(mapKey(), next)} />)
        }</Each>
        <If when={!creating && !committed()}><SettingsMcpLive name={name()} directory={directory} disabled={state.busy() || Object.keys(changed()).length > 0} /></If>
      </If>
      <If when={domain === 'plugins'}>
        <If when={creating}>
          <View class="flex-row" style={settingsSegmentedTrack({ fill: true, disabled: locked() })}>
            <Each of={[
              ['npm', 'settings.plugins.dialog.add.tab.npm'],
              ['path', 'settings.plugins.dialog.add.tab.path'],
              ['file', 'settings.plugins.dialog.add.tab.file'],
            ] as const} key={tab => tab[0]}>{tab => {
              const selected = () => pluginCreateMode() === tab()[0];
              return <View testID={`plugin-create-tab-${tab()[0]}`} role="radio" accessible accessibilityLabel={t(tab()[1])}
                accessibilityState={{ checked: selected(), selected: selected() }} disabled={locked()}
                class="items-center justify-center" style={{ ...settingsSegmentedOption(selected(), { fill: true }), pointerEvents: 'box-only' }}
                onPress={() => {
                  if (locked() || selected()) return;
                  pluginCreateMode.set(tab()[0]);
                  name.set('');
                  draft.set({ ...draft(), spec: '', content: '' });
                  changed.set({});
                  options.set('');
                }}>
                <Text accessibilityElementsHidden style={{ ...settingsSegmentedText(selected()), numberOfLines: 1 }}>{t(tab()[1])}</Text>
              </View>;
            }}</Each>
          </View>
        </If>
        <If when={isPluginFileMode()} else={() => <>
          <SettingsGroup>
            <If when={hasScope}>{scopeField()}</If>
            {target('plugins.spec', () => <SettingsRow label={t('settings.plugins.page.field.spec')} separated={hasScope} layout="stacked">
              <SettingsTextInput testID="settings-spec" accessibilityLabel={t('settings.plugins.page.field.spec')} value={value('spec')}
                placeholder={t('settings.plugins.page.field.spec.placeholder')} fullWidth
                inputStyle={{ textAlign: 'left' }} autoCapitalize="none" autoCorrect={false} disabled={locked()}
                onChange={next => set('spec', next)} />
            </SettingsRow>)}
          </SettingsGroup>
          <SettingsGroup label={t('settings.plugins.page.field.options')}
            description={!pluginOptionsValid() ? t('settings.plugins.page.field.options.invalidJson') : t('settings.plugins.page.field.options.placeholder')}>
            <SettingsRow layout="flush">
              <SettingsTextInput testID="settings-plugin-options" accessibilityLabel={t('settings.plugins.page.field.options')} disabled={locked()} multiline value={options()}
                placeholder="{}" inputStyle={nativeEditorTextStyle()} autoCapitalize="none" autoCorrect={false} onChange={next => options.set(next)} />
            </SettingsRow>
          </SettingsGroup>
        </>}>
          <SettingsGroup description={pluginFileNameInvalid() ? t('settings.plugins.validation.fileName') : undefined}>
            <If when={hasScope}>{scopeField()}</If>
            {target('plugins.name', () => <SettingsRow label={t('settings.plugins.page.field.fileName')} separated={hasScope}>
              <SettingsTextInput testID="settings-fileName" accessibilityLabel={t('settings.plugins.page.field.fileName')} value={name()}
                placeholder="my-plugin.ts" disabled={!creating || locked()} autoCapitalize="none" autoCorrect={false}
                onChange={next => { if (!locked()) name.set(next); }} />
            </SettingsRow>)}
          </SettingsGroup>
          {editor('plugins.content', 'content', 'settings.plugins.page.field.content')}
        </If>
      </If>
    </If>
  </Scroll><If when={state.busy() && !state.ready()}><SettingsSheetLoading active={props.active} /></If></View>;
}
