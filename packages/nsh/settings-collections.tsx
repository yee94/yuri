import { effect, platform, safeArea, Scroll, Text, untracked, View, type JSX, type ScrollRef, type ViewRef } from 'nsh';
import { token } from './appearance-colors';
import { Button, Editor, TextView } from 'nsh/base';
import { NativeActionMenuButton, type NativeActionMenuItem } from './native-action-menu';
import { t } from './i18n';
import { nativeCodeTextViewStyles } from './appearance';
import { nativeEditorTextStyle } from './native-editor-style';
import { Icon } from './Icon';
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
import { notifyGuiPluginsChanged } from './gui-live-refresh';
import { SettingsCollectionDirectory } from './settings-collection-directory';
import { NativeSheet } from './native-sheet';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { createSettingsTargetNavigation, prepareCollectionSearchTarget } from './settings-search-core';
import { confirmDiscardChanges, confirmSettingsAction, createStore, SettingsConfirmButton, SettingsEditorSheetHeader, SettingsFeedback, SettingsField, SettingsGroup, SettingsHeaderIconButton, SettingsInputRow, SettingsPageActions, SettingsRow, SettingsSelect, SettingsSheetLoading, SettingsTextInput, SettingsToggleRow, settingsCanvasStyle, settingsPageContent, settingsPageLifetime, settingsPullToRefresh, settingsSegmentedOption, settingsSegmentedText, settingsSegmentedTrack, settingsWideSurface, useSettingsInvalidation, type SettingsOperation } from './settings-controls';
import { readSettingsCollection, scopedSettingsPath, settingsMutation, settingsObject, settingsSkillReadOnly, type SettingsDomain } from './settings-protocol';

export type SettingsCollectionDraft = { editor: Row; config: Row; jsonc?: CollectionJSONCSource };
type CollectionRenameSource = { item: Row; snapshot: SettingsCollectionDraft };
export type SettingsCollectionNavigation = { blocked: boolean; back: () => void; changeDirectory?: (directory: string | undefined) => void };
export type SettingsCollectionRoute = SettingsRoute & { collectionDraft?: SettingsCollectionDraft };
export type SettingsCollectionCallbacks = {
  onCollectionDirectory?: (directory: string | undefined, route: SettingsCollectionRoute) => void;
  onCollectionNavigation?: (navigation: SettingsCollectionNavigation) => void;
};
type Props = SettingsCallbacks & SettingsCollectionRoute & SettingsCollectionCallbacks & { directory?: string; active?: boolean; selectedEntity?: string };

const CHOICE_LABELS: Record<string, I18nKey> = {
  user: 'settings.plugins.scope.user', project: 'settings.plugins.scope.project',
  primary: 'settings.agents.page.mode.primary', subagent: 'settings.agents.page.mode.subagent', all: 'settings.agents.page.mode.all',
  local: 'settings.mcp.page.transport.local', remote: 'settings.mcp.page.transport.remote',
};
const NEW_LABELS: Record<string, I18nKey> = { agents: 'settings.agents.page.title.new', commands: 'settings.commands.page.title.new', mcp: 'settings.mcp.sidebar.actions.addServerTitle', 'skills.installed': 'settings.skills.page.title.newSkill', plugins: 'settings.plugins.dialog.add.action.submit' };
const EMPTY_LABELS: Record<string, I18nKey> = { agents: 'settings.agents.sidebar.empty.title', commands: 'settings.commands.sidebar.empty.title', 'skills.installed': 'settings.skills.sidebar.empty.title', mcp: 'settings.mcp.sidebar.empty.title' };
const GROUP_CONFIG: Partial<Record<SettingsDomain, readonly [I18nKey, I18nKey, (i: Row) => boolean]>> = {
  agents: ['settings.agents.sidebar.section.builtIn', 'settings.agents.sidebar.section.custom', i => i.isBuiltIn === true],
  commands: ['settings.commands.sidebar.section.builtIn', 'settings.commands.sidebar.section.custom', i => i.isBuiltIn === true],
  mcp: ['settings.mcp.sidebar.group.projectServers', 'settings.mcp.sidebar.group.userServers', i => i.scope === 'project'],
  'skills.installed': ['settings.skills.sidebar.section.project', 'settings.skills.sidebar.section.user', i => i.scope === 'project'],
};
const MCP_OAUTH = [['clientId', 'settings.mcp.page.advanced.oauthClientIdPlaceholder'], ['clientSecret', 'settings.mcp.page.advanced.oauthClientSecretPlaceholder'], ['scope', 'settings.mcp.page.advanced.oauthScopesPlaceholder'], ['redirectUri', 'settings.mcp.page.advanced.oauthRedirectUriPlaceholder']] as const;
const PLUGIN_TABS = [['npm', 'settings.plugins.dialog.add.tab.npm'], ['path', 'settings.plugins.dialog.add.tab.path'], ['file', 'settings.plugins.dialog.add.tab.file']] as const;
const SKILL_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const parsePosInt = (raw: unknown) => { const n = Number(raw); if (!Number.isSafeInteger(n) || n < 1) throw new Error(t('assistants.state.invalidConfiguration')); return n; };

export function SettingsCollection(props: Props) {
  if (props.page === 'providers') return <SettingsProviders {...props} />;
  const isDesktop = () => platform?.desktop === true;
  const isWide = () => settingsWideSurface();
  const domain = props.page as SettingsDomain, supportsProjectScope = domain !== 'plugins', directory = supportsProjectScope ? props.directory : undefined;
  const state = settingsPageLifetime(() => props.active !== false);
  const [s, setS] = createStore({
    rows: [] as Row[], draft: { scope: 'user', name: '', type: 'local', enabled: true, mode: 'primary' } as Row,
    changed: {} as Row, original: {} as Row, initial: {} as Row,
    name: props.create ? text(props.collectionDraft?.editor.name) : props.entity || '',
    options: '', commandText: '', committed: false, pluginCreateMode: 'npm' as 'npm' | 'path' | 'file',
    importing: false, pluginBusy: false, writePending: false, renameOpen: false, renameName: '', renameRevision: 0,
  });
  let copyJournal: ReturnType<typeof createCollectionJSONCCopy> | undefined, scopeJournal: ReturnType<typeof createNativeAgentScopeMove> | undefined;
  let renameSource: CollectionRenameSource | null = null, renameOp: ReturnType<typeof createCollectionRename> | null = null, scroll: ScrollRef | undefined;
  const renameJournals = new Map<string, { operation: ReturnType<typeof createCollectionRename>; source: CollectionRenameSource; nextName: string }>();
  const prepared = prepareCollectionSearchTarget(props.page, props.target), creating = !!props.create || !!prepared?.create, editing = !!props.entity || creating;
  const current = () => state.current() && (supportsProjectScope ? props.directory : undefined) === directory;
  const navigation = createSettingsTargetNavigation(() => scroll, current, () => state.operation()?.current ?? (() => false), androidNavigationHeaderTopInset);
  const targets = new Map<string, ViewRef>();
  const invalidate = useSettingsInvalidation({ key: ['settings-collection', state.identityKey, domain, directory || ''], enabled: () => !editing, busy: state.busy, current, onRefresh: () => { void load(); } });

  const pendingPhase = () => scopeJournal?.phase() || copyJournal?.phase(), renamePhase = () => { s.renameRevision(); return renameOp?.phase(); };
  const readOnly = () => domain === 'skills.installed' && settingsSkillReadOnly(s.original());
  const value = (key: string) => typeof s.draft()[key] === 'number' ? String(s.draft()[key]) : text(s.draft()[key]);
  const locked = () => !current() || state.busy() || s.pluginBusy() || !state.ready() || s.committed() || readOnly() || s.writePending();
  const changes = () => nativeCollectionChanges(s.draft(), s.initial(), s.changed());
  const isPluginFileMode = () => domain === 'plugins' && (creating ? s.pluginCreateMode() === 'file' : !!s.original().file);
  const pluginOptionsValid = () => isPluginFileMode() || parseNativePluginOptions(s.options()).ok;
  const pluginOptionsDirty = () => !isPluginFileMode() && s.options() !== stringifyNativePluginOptions(s.original().options);
  const pluginFileNameInvalid = () => domain === 'plugins' && creating && s.pluginCreateMode() === 'file' && s.name().trim() !== '' && !nativePluginFileNameValid(s.name().trim());
  const dirty = () => s.writePending() || editing && !s.committed() && (creating || Object.keys(changes()).length > 0 || domain === 'plugins' && pluginOptionsDirty());

  const back = async () => { const op = state.operation(); if (!state.busy() && !s.pluginBusy() && op?.current() && (!dirty() || await confirmDiscardChanges({ uncertain: s.writePending(), current: op.current }))) props.onBack(); };
  const scopeSwitchLocked = () => state.busy() || s.pluginBusy() || s.writePending() || s.importing() || s.renameOpen();
  effect(() => {
    const blocked = state.busy() || s.pluginBusy() || dirty();
    const canSwitch = supportsProjectScope && (isDesktop() || isWide()) && !scopeSwitchLocked();
    untracked(() => props.onCollectionNavigation?.({ blocked, back: () => { void back(); }, changeDirectory: canSwitch ? next => { void changeDirectory(next); } : undefined }));
  });
  const set = (key: string, val: unknown) => { if (!locked()) setS({ draft: { ...s.draft(), [key]: val }, changed: { ...s.changed(), [key]: val } }); };

  const draft = s.draft;
  const target = (id: string, content: () => JSX.Element) => <View testID={`settings-target-${id}`} ref={r => { targets.set(id, r); }} onLayout={() => { const ref = targets.get(id); if (props.target === id && ref) void navigation.reveal(ref); }} style={props.target === id ? { backgroundColor: token('accent') } : undefined}>{content()}</View>;
  function input(key: string, title: I18nKey, separated = false, stacked = false) {
    return <SettingsRow label={t(title)} separated={separated} layout={stacked ? 'stacked' : 'inline'}><SettingsTextInput testID={`settings-${key}`} accessibilityLabel={t(title)} value={value(key)} disabled={locked()} autoCapitalize="none" autoCorrect={false} multiline={stacked} onChange={next => set(key, next)} /></SettingsRow>;
  }
  function editor(id: string, key: string, title: I18nKey) {
    return target(id, () => <SettingsGroup label={t(title)}><SettingsRow layout="flush"><If when={!readOnly()} else={<TextView markdown={value(key)} selectable styles={{ ...nativeCodeTextViewStyles(), root: { color: token('foreground') } }} />}><SettingsTextInput testID={`settings-${key}`} accessibilityLabel={t(title)} value={value(key)} multiline inputStyle={nativeEditorTextStyle()} autoCapitalize="none" autoCorrect={false} disabled={locked()} onChange={n => set(key, n)} /></If></SettingsRow></SettingsGroup>);
  }
  const choice = (key: string, title: I18nKey, values: string[], separated?: boolean) => <SettingsRow label={t(title)} separated={separated}><SettingsSelect label={t(title)} value={value(key)} disabled={locked()} items={values.map(i => ({ value: i, title: CHOICE_LABELS[i] ? t(CHOICE_LABELS[i]) : i }))} onChange={n => set(key, n)} /></SettingsRow>;
  const toggle = (key: string, title: I18nKey, defaultOn = false) => <SettingsToggleRow label={t(title)} checked={defaultOn ? s.draft()[key] !== false : s.draft()[key] === true} disabled={locked()} separated onChange={n => set(key, n)} />;

  async function load(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    await state.perform(async op => {
      if (creating) {
        if (!state.ready()) {
          const next: Row = { ...s.draft(), ...props.collectionDraft?.editor, ...(prepared?.draft || {}) };
          if (!directory && next.scope === 'project') next.scope = 'user';
          setS({ draft: next, initial: next, changed: {}, commandText: Array.isArray(next.command) ? (next.command as string[]).join('\n') : '' });
        }
        state.ready.set(true); return;
      }
      if (!(op.current() && current())) return;
      const loaded = await readSettingsCollection(op.request, domain, directory);
      if (!(op.current() && current())) return;
      setS('rows', loaded);
      if (editing && !state.ready()) {
        let item = loaded.find(r => String(r.id || r.name) === props.entity);
        if (!item) throw new Error(t('settings.agents.sidebar.toast.definitionNotFound'));
        if (domain === 'skills.installed') {
          const detail = settingsObject(await op.request(scopedSettingsPath(`/api/config/skills/${encodeURIComponent(s.name())}`, directory))), src = record(record(detail.sources).md);
          item = { ...item, ...detail, description: src.description ?? item.description, instructions: src.instructions, targetPath: src.path, supportingFiles: src.supportingFiles };
        }
        if (domain === 'plugins' && item.file) item = { ...item, ...settingsObject(await op.request(scopedSettingsPath(`/api/config/plugins/file/${encodeURIComponent(s.name())}`, directory))) };
        if (domain === 'agents') item = await nativeAgentEditor(op.request, item, directory);
        if (!(op.current() && current())) return;
        const next: Row = { ...item, scope: item.scope || 'user' };
        setS({ original: item, ...(domain !== 'plugins' ? { name: text(item.name) || s.name() } : {}), draft: next, initial: next, changed: {}, commandText: Array.isArray(next.command) ? (next.command as string[]).join('\n') : '', options: stringifyNativePluginOptions(item.options) });
      }
      state.ready.set(true);
    }, operation);
  }
  void load();
  state.observeOperation(op => { copyJournal?.replaceLane(op); scopeJournal?.replaceLane(op); for (const j of renameJournals.values()) j.operation.replaceLane(op); if (op) void load(op); });

  const runJournal = async <T extends { phase: () => string }>(journal: T, step: () => Promise<void>, clear: () => void) => {
    setS('writePending', true);
    try { await step(); } finally { const p = journal.phase(); setS('writePending', p !== 'draft' && p !== 'done'); if (p === 'draft') clear(); }
  };

  async function save(operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current() || (locked() && !s.writePending()) || s.importing() || state.busy() || !current()) return;
    await state.perform(async op => {
      if (domain !== 'plugins' && !s.name().trim()) throw new Error(t('settings.mcp.page.toast.nameRequired'));
      const edits = domain === 'agents' ? nativeAgentPatch(changes()) : changes();
      const body: Row = creating ? { ...s.draft(), name: s.name().trim() } : { ...edits, scope: s.draft().scope };
      if (domain === 'mcp') {
        if (s.draft().type === 'local' && (!Array.isArray(s.draft().command) || !(s.draft().command as unknown[]).length)) throw new Error(t('settings.mcp.page.toast.localCommandRequired'));
        if (s.draft().type === 'remote' && !value('url').trim()) throw new Error(t('settings.mcp.page.toast.remoteUrlRequired'));
      }
      if (domain === 'commands' && !value('template').trim()) throw new Error(t('settings.commands.page.toast.templateRequired'));
      if (domain === 'skills.installed') {
        if (!SKILL_NAME_RE.test(s.name())) throw new Error(t('settings.skills.page.toast.invalidSkillName'));
        if (!value('description').trim()) throw new Error(t('settings.skills.page.toast.descriptionRequired'));
        if (!creating && s.original().targetPath) body.targetPath = s.original().targetPath;
      }
      if (domain === 'plugins') {
        if (creating && s.pluginCreateMode() === 'file') {
          if (!s.name().trim() || !nativePluginFileNameValid(s.name().trim())) throw new Error(t('settings.plugins.validation.fileName'));
          if (!value('content').trim()) throw new Error(t('assistants.state.invalidConfiguration'));
        } else if (!isPluginFileMode()) {
          if (!value('spec').trim()) throw new Error(t('settings.plugins.validation.specRequired'));
          const parsed = parseNativePluginOptions(s.options());
          if (!parsed.ok) throw new Error(t('settings.plugins.page.field.options.invalidJson'));
          if (creating && parsed.value !== undefined) body.options = parsed.value; else if (!creating && pluginOptionsDirty()) body.options = parsed.value ?? {};
        }
      }
      if ('steps' in body) body.steps = parsePosInt(body.steps);
      if ('timeout' in body && body.timeout !== null && body.timeout !== '') body.timeout = parsePosInt(body.timeout);
      if (body.timeout === '') body.timeout = null;

      const mutation = settingsMutation(domain, s.name().trim(), body, creating, directory);
      if (creating && props.collectionDraft && ['agents', 'commands', 'skills.installed'].includes(domain)) {
        const raw = { ...props.collectionDraft.config };
        for (const [k, v] of Object.entries({ ...edits, ...('steps' in body ? { steps: body.steps } : {}) })) raw[domain === 'agents' && k === 'system' ? 'prompt' : k] = v;
        mutation.body = { ...raw, ...(domain === 'skills.installed' ? { name: s.name().trim() } : {}), scope: s.draft().scope };
      }
      if (domain === 'plugins' && creating && s.pluginCreateMode() === 'file') Object.assign(mutation, { path: scopedSettingsPath('/api/config/plugins/file', directory), method: 'POST', body: { fileName: s.name().trim(), content: value('content'), scope: s.draft().scope || 'user' } });
      else if (domain === 'plugins' && s.original().file) Object.assign(mutation, { path: scopedSettingsPath(`/api/config/plugins/file/${encodeURIComponent(s.name())}`, directory), method: 'PUT', body: { content: s.draft().content } });

      let result: Row = {};
      if (!creating && domain === 'agents' && s.original().isBuiltIn !== true && (scopeJournal || s.draft().scope !== s.initial().scope)) {
        if (!scopeJournal) {
          const from = s.initial().scope, to = s.draft().scope;
          if ((from !== 'user' && from !== 'project') || (to !== 'user' && to !== 'project')) throw new Error(t('assistants.state.invalidConfiguration'));
          scopeJournal = createNativeAgentScopeMove({ name: s.name(), from, to, directory, patch: body }, op.request, op.current);
        }
        const journal = scopeJournal;
        await runJournal(journal, () => journal.advance(), () => { scopeJournal = undefined; });
        if (!op.current()) return;
        if (journal.phase() !== 'done') { state.notice.set(t('settings.agents.sidebar.toast.removeOldAfterRenameFailed')); return; }
      } else if (creating && domain === 'commands' && props.collectionDraft?.jsonc) {
        const snap = props.collectionDraft, jsonc = snap.jsonc!;
        if (!copyJournal) {
          const to = s.draft().scope, dir = directory?.replace(/\/$/, '');
          if (to === 'project' && !directory) throw new Error(t('assistants.state.invalidConfiguration'));
          const destination = to === 'user' ? { path: '', global: true } : to === 'project' && jsonc.scope === 'project' && dir && jsonc.path.startsWith(`${dir}/`) ? undefined : dir ? { path: `${dir}/.opencode/opencode.jsonc`, allowMissing: true } : undefined;
          copyJournal = createCollectionJSONCCopy({ ...jsonc, directory, destination }, op.request, op.current);
        }
        const originalJSON = collectionJSONCEntry(jsonc.raw, 'command', jsonc.name).value;
        const patch = Object.fromEntries(Object.entries({ ...snap.config, ...edits }).filter(([k, v]) => k !== 'scope' && JSON.stringify(v) !== JSON.stringify(originalJSON[k])));
        const journal = copyJournal;
        await runJournal(journal, () => journal.save(s.name().trim(), patch), () => { copyJournal = undefined; });
        if (!op.current()) return;
      } else result = await op.transaction(mutation.path, mutation.method, mutation.body);
      if (!(op.current() && current())) return;
      setS({ committed: true, ...(domain === 'plugins' ? { original: { ...s.original(), ...s.draft(), ...('options' in body ? { options: body.options } : {}) } } : {}) });
      invalidate();
      if (domain === 'plugins') notifyGuiPluginsChanged(op.scope);
      const success: I18nKey = domain === 'commands' ? 'settings.commands.page.toast.updated' : domain === 'skills.installed' ? 'settings.skills.page.toast.skillUpdated'
        : domain === 'plugins' ? (creating ? 'settings.plugins.toast.created' : 'settings.plugins.toast.updated') : domain === 'mcp' ? 'settings.mcp.page.toast.savedReloading' : 'settings.agents.page.toast.savedNextRequest';
      state.notice.set(t(result.requiresManualRestart ? 'settings.agents.page.toast.savedManualRestart' : result.reloadFailed ? (domain === 'plugins' ? 'settings.plugins.toast.reloadFailed' : 'settings.mcp.page.toast.savedReloadFailed') : success));
    }, operation);
  }

  async function changeDirectory(next: string | undefined) {
    const op = state.operation();
    if (next === directory || !op?.current() || scopeSwitchLocked()) return;
    if (dirty() && !(await confirmDiscardChanges({ current: op.current }))) return;
    if (!op.current() || !current() || scopeSwitchLocked()) return;
    const route: SettingsCollectionRoute = { page: props.page, entity: props.entity, create: props.create, target: props.target, collectionDraft: props.collectionDraft, directory: next };
    if (props.onCollectionDirectory) props.onCollectionDirectory(next, route); else props.onOpen(route);
  }

  const rowMenuItems = (item: Row): NativeActionMenuItem[] => [
    ...(!settingsSkillReadOnly(item) ? [{ id: 'rename', label: t('settings.common.actions.rename'), icon: 'edit' as const }] : []),
    { id: 'copy', label: t('settings.common.actions.duplicate'), icon: 'file-copy' },
  ];

  async function runMenuAction(item: Row, action: string) {
    const op = state.operation();
    if (!current() || state.busy() || !['agents', 'commands', 'skills.installed'].includes(domain) || !op?.current()) return;
    if (!['rename', 'copy'].includes(action)) return;
    await state.perform(async lane => {
      const snapshot = await nativeCollectionDraft(lane.request, domain as 'agents' | 'commands' | 'skills.installed', item, directory);
      if (!lane.current()) return;
      if (action === 'copy') props.onOpen({ page: props.page, directory, create: true, collectionDraft: { ...snapshot, editor: { ...snapshot.editor, name: collectionCopyName(text(item.name), s.rows()) } } });
      else {
        if (snapshot.editor.isBuiltIn === true || settingsSkillReadOnly(item)) throw new Error(t('settings.agents.sidebar.toast.definitionNotFound'));
        const pending = renameJournals.get(text(item.name));
        renameSource = pending?.source || { item, snapshot }; renameOp = pending?.operation || null;
        setS({ renameName: pending?.nextName || text(item.name), renameRevision: s.renameRevision() + 1, renameOpen: true });
      }
    }, op);
  }

  async function rename() {
    const op = state.operation();
    if (!op?.current() || !renameSource) return;
    const source = renameSource;
    await state.perform(async lane => {
      if (!renameOp) {
        const sanitized = s.renameName().trim().replace(/\s+/g, '-'), nextName = domain === 'skills.installed' ? sanitized.toLowerCase() : sanitized;
        if (domain === 'skills.installed' && !SKILL_NAME_RE.test(nextName)) throw new Error(t('settings.skills.page.toast.invalidSkillName'));
        if (!nextName || s.rows().some(r => r.name === nextName)) throw new Error(t('settings.agents.sidebar.toast.agentExists'));
        renameOp = createCollectionRename({ domain: domain as 'agents' | 'commands' | 'skills.installed', name: text(source.item.name), nextName, config: source.snapshot.config, scope: text(source.snapshot.editor.scope) || 'user', directory }, lane.request, lane.current);
        renameJournals.set(text(source.item.name), { operation: renameOp, source, nextName });
      }
      try { await renameOp.advance(); } finally { setS('renameRevision', s.renameRevision() + 1); }
      if (!lane.current()) return;
      invalidate();
      if (renameOp.phase() === 'done') { renameJournals.delete(text(source.item.name)); setS('renameOpen', false); }
      else state.notice.set(t('settings.agents.sidebar.toast.removeOldAfterRenameFailed'));
    }, op);
    if (op.current() && renamePhase() === 'done') await load(op);
  }

  const remove = () => locked() ? Promise.resolve() : state.perform(async op => {
    if (readOnly()) return;
    const displayName = domain === 'plugins' ? (text(s.original().fileName) || text(s.original().filename) || text(s.original().spec) || s.name()) : s.name();
    if (!(await confirmSettingsAction({ title: domain === 'plugins' ? t('settings.plugins.sidebar.deleteDialog.title') : t('settings.mcp.page.deleteDialog.title', { name: displayName }), description: domain === 'plugins' ? t('settings.plugins.sidebar.deleteDialog.description', { name: displayName }) : undefined, cancelLabel: t('settings.plugins.dialog.add.action.cancel'), confirmLabel: t('mobile.instances.delete'), confirmId: 'delete', current: () => op.current() && current() }))) return;
    const mutation = settingsMutation(domain, s.name(), {}, false, directory);
    await op.transaction(s.original().file ? scopedSettingsPath(`/api/config/plugins/file/${encodeURIComponent(s.name())}`, directory) : mutation.path, 'DELETE', domain === 'agents' ? { scope: s.draft().scope } : undefined);
    if (op.current() && current()) { invalidate(); if (domain === 'plugins') notifyGuiPluginsChanged(op.scope); props.onBack(); }
  });

  const canSaveEntity = () => !locked() && !s.importing() && (domain === 'plugins'
    ? pluginOptionsValid() && (creating ? (s.pluginCreateMode() === 'file' ? !!s.name().trim() && !pluginFileNameInvalid() && !!value('content').trim() : !!value('spec').trim()) : Object.keys(changes()).length > 0 || pluginOptionsDirty())
    : creating || Object.keys(changes()).length > 0);

  const entityAction = (reload?: JSX.Element) => {
    const confirm = <>
      <If when={s.writePending()}><SettingsConfirmButton inNavigationBar={!!props.registerHeader} label={t('settings.voice.volcengine.retry')} icon="refresh" disabled={state.busy() || !current()} onPress={() => { void save(); }} /></If>
      <If when={!s.committed() && !readOnly() && !s.writePending()}><SettingsConfirmButton inNavigationBar={!!props.registerHeader} label={t('settings.plugins.page.action.save')} status={state.busy() ? 'saving' : undefined} disabled={!canSaveEntity()} onPress={() => { void save(); }} /></If>
      <If when={s.committed()}><SettingsConfirmButton inNavigationBar={!!props.registerHeader} label={t('gitView.common.done')} onPress={props.onBack} /></If>
    </>;
    if (creating && !reload) return confirm;
    return <View class="flex-row items-center gap-1">
      <If when={!creating && !s.committed() && !readOnly()}><SettingsHeaderIconButton testID="settings-entity-delete" placement={props.registerHeader ? 'group' : 'sheet'} accessibilityLabel={t('settings.common.actions.delete')} disabled={locked()} onPress={() => { void remove(); }}><Icon name="delete-bin" size={isDesktop() ? 15 : 18} color={token('destructive')} /></SettingsHeaderIconButton></If>
      {reload}{confirm}
    </View>;
  };

  const collectionGroups = (): { label?: string; items: Row[] }[] => {
    const items = s.rows(), cfg = GROUP_CONFIG[domain];
    return cfg ? [{ label: t(cfg[0]), items: items.filter(cfg[2]) }, { label: t(cfg[1]), items: items.filter(i => !cfg[2](i)) }].filter(g => g.items.length > 0) : items.length ? [{ label: undefined, items }] : [];
  };
  const canManageRows = ['agents', 'commands', 'skills.installed'].includes(domain), hasScope = (creating || domain === 'agents') && supportsProjectScope;
  const nameField = (label: I18nKey) => <SettingsRow label={t(label)}><SettingsTextInput accessibilityLabel={t(label)} value={s.name()} disabled={!creating || locked()} autoCapitalize="none" autoCorrect={false} onChange={n => { if (!locked()) setS('name', n); }} /></SettingsRow>;
  const scopeField = () => choice('scope', 'settings.agents.page.field.scope', directory ? ['user', 'project'] : ['user'], domain !== 'plugins' || !!s.original().file);

  return <View class="flex-1"><Scroll ref={ref => { scroll = ref ?? undefined; }} onScroll={navigation.onScroll} class="flex-1" contentStyle={settingsPageContent()} onScrollDragEnd={settingsPullToRefresh(() => { if (!dirty()) void load(); })}>
    <If when={editing && state.ready() && (domain !== 'plugins' || creating)}><SettingsPageActions register={props.registerHeader}>{entityAction()}</SettingsPageActions></If>
    <If when={editing && state.ready() && domain === 'plugins' && !creating}>
      <SettingsPluginRuntime item={s.original()} directory={directory} active={props.active} registerHeader={props.registerHeader} headerActions={entityAction}
        disabled={state.busy() || (!s.committed() && (Object.keys(changes()).length > 0 || pluginOptionsDirty()))}
        onBusy={busy => setS('pluginBusy', busy)} onUpdated={spec => { setS({ ...(spec ? { original: { ...s.original(), spec }, draft: { ...s.draft(), spec } } : {}), committed: true }); invalidate(); }} />
    </If>
    <SettingsFeedback state={state} />
    <If when={s.writePending()}><Text style={{ color: token('muted-foreground') }}>{t(pendingPhase() === 'write-unknown' || pendingPhase() === 'unknown' ? 'settings.yuri.sessionRetention.result.uncertain' : 'settings.yuri.sessionRetention.result.ack')}</Text></If>
    <If when={supportsProjectScope && !isDesktop() && !isWide()}><SettingsCollectionDirectory directory={directory} disabled={s.writePending()} selectingDisabled={state.busy() || s.writePending()} current={current} onChange={next => { void changeDirectory(next); }} /></If>
    <If when={!editing}>
      <If when={domain === 'agents'}><SettingsSavedPermissions directory={directory} /></If>
      <SettingsPageActions register={props.registerHeader}><SettingsHeaderIconButton testID="settings-collection-new" placement={props.registerHeader ? 'navigation' : 'sheet'} accessibilityLabel={t(NEW_LABELS[domain] ?? 'settings.plugins.dialog.add.action.submit')} onPress={() => props.onOpen({ page: props.page, directory, create: true })}><Icon name="add" size={isDesktop() || isWide() ? 16 : 20} /></SettingsHeaderIconButton></SettingsPageActions>
      <If when={domain === 'plugins'}><SettingsCollectionPlugins rows={s.rows()} ready={state.ready()} directory={directory} selectedEntity={props.selectedEntity} current={current} onUpdated={invalidate} onOpen={item => props.onOpen({ page: props.page, directory, entity: text(item.id) || text(item.name) })} /></If>
      <If when={domain !== 'plugins'}>
        <Each of={collectionGroups()} key={g => g.label || ''}>{g => <SettingsGroup label={g().label}>
          <Each of={g().items} key={i => text(i.id) || text(i.name)}>{(item, index) => <SettingsRow separated={index() > 0} label={text(item().displayName) || text(item().name) || text(item().spec) || text(item().filename) || text(item().id)} description={text(item().description) || text(item().scope)} labelPressed={(isDesktop() || isWide()) && props.selectedEntity === (text(item().id) || text(item().name))} onLabelPress={() => props.onOpen({ page: props.page, directory, entity: text(item().id) || text(item().name) })}>
            <If when={canManageRows}><NativeActionMenuButton title={text(item().displayName) || text(item().name)} class={isDesktop() || isWide() ? 'size-7 rounded-md items-center justify-center hover:bg-accent active:bg-accent disabled:opacity-40' : 'size-11 rounded-full items-center justify-center active:bg-accent disabled:opacity-40'} disabled={state.busy()} items={rowMenuItems(item())} onSelect={action => { void runMenuAction(item(), action); }} accessibilityLabel={text(item().displayName) || text(item().name)}><Icon name="more" size={isDesktop() || isWide() ? 15 : 20} /></NativeActionMenuButton></If>
          </SettingsRow>}</Each>
        </SettingsGroup>}</Each>
        <If when={state.ready() && !s.rows().length}><SettingsField label={t(EMPTY_LABELS[domain] ?? 'settings.mcp.sidebar.empty.title')} /></If>
      </If>
      <NativeSheet open={s.renameOpen()} closeOnSwipe={!state.busy()} closeOnBackdropPress={!state.busy()} closeOnEscape={!state.busy()} onOpenChange={e => setS('renameOpen', e.open)} popupStyle={settingsCanvasStyle()}>
        <SettingsEditorSheetHeader title={t('settings.common.actions.rename')} onClose={() => setS('renameOpen', false)} closeDisabled={state.busy()} actions={<SettingsConfirmButton label={t('settings.common.actions.rename')} disabled={state.busy()} onPress={() => { void rename(); }} />} />
        <Scroll class="flex-1" contentStyle={settingsPageContent(safeArea().bottom)}><SettingsFeedback state={state} /><SettingsGroup><SettingsInputRow label={t('settings.common.actions.rename')} value={s.renameName()} disabled={state.busy() || (!!renamePhase() && renamePhase() !== 'draft')} onChange={n => setS('renameName', n)} /></SettingsGroup></Scroll>
      </NativeSheet>
    </If>
    <If when={editing && state.ready()}>
      <If when={domain === 'agents'}>
        <SettingsGroup label={t('settings.agents.page.section.identityRole')}>
          {target('agents.name', () => nameField('settings.agents.page.field.agentName'))}{target('agents.scope', scopeField)}
          {target('agents.description', () => input('description', 'settings.common.field.description', true, true))}{target('agents.mode', () => choice('mode', 'settings.agents.page.field.mode', ['primary', 'subagent', 'all'], true))}
        </SettingsGroup>
        <SettingsGroup label={t('settings.agents.page.section.modelParameters')}>
          {target('agents.model', () => <SettingsCollectionPicker value={value('model')} directory={directory} disabled={locked()} current={current} onChange={n => set('model', n)} />)}
          {target('agents.steps', () => input('steps', 'settings.agents.page.field.steps', true))}{toggle('hidden', 'settings.agents.page.field.hidden')}{toggle('disabled', 'settings.agents.page.field.disabled')}
        </SettingsGroup>
        {editor('agents.system-prompt', 'system', 'settings.agents.page.section.systemPrompt')}
        {target('agents.permissions', () => <SettingsPermissions rules={Array.isArray(s.draft().permissions) ? s.draft().permissions as Row[] : []} disabled={state.busy() || s.committed()} onChange={n => set('permissions', n)} />)}
      </If>
      <If when={domain === 'commands'}>
        <SettingsGroup label={t('settings.commands.page.section.identity')}>{target('commands.name', () => nameField('settings.commands.page.field.commandName'))}<If when={hasScope}>{scopeField()}</If>{target('commands.description', () => input('description', 'settings.common.field.description', true, true))}</SettingsGroup>
        <SettingsGroup label={t('settings.commands.page.section.executionContext')}>
          {target('commands.agent', () => <SettingsCollectionPicker agent value={value('agent')} directory={directory} disabled={locked()} current={current} onChange={n => set('agent', n)} />)}
          {target('commands.model', () => <SettingsCollectionPicker separated value={value('model')} directory={directory} disabled={locked()} current={current} onChange={n => set('model', n)} />)}
        </SettingsGroup>
        {editor('commands.template', 'template', 'settings.commands.page.section.template')}
      </If>
      <If when={domain === 'skills.installed'}>
        {target('skills.basic-information', () => <SettingsGroup label={t('settings.skills.page.section.basicInformation')}>
          {nameField('settings.skills.page.field.skillNameLocation')}<If when={hasScope}>{scopeField()}</If>
          {target('skills.description', () => <If when={readOnly()} else={() => input('description', 'settings.common.field.description', true, true)}><SettingsRow label={t('settings.common.field.description')} description={value('description')} layout="stacked" separated /></If>)}
        </SettingsGroup>)}
        {editor('skills.instructions', 'instructions', 'settings.skills.page.section.instructions')}
        {target('skills.supporting-files', () => <SettingsSkillFiles name={s.name()} directory={directory} files={Array.isArray(s.draft().supportingFiles) ? s.draft().supportingFiles as Row[] : []} create={creating} readOnly={readOnly()} disabled={state.busy() || s.committed()} onDraft={n => set('supportingFiles', n)} />)}
      </If>
      <If when={domain === 'mcp'}>
        {target('mcp.server', () => <SettingsGroup label={t('settings.mcp.page.server.title')}>{nameField('settings.mcp.page.server.name')}<If when={hasScope}>{scopeField()}</If>{target('mcp.description', () => input('description', 'settings.common.field.description', true, true))}{choice('type', 'settings.mcp.page.server.transportMode', ['local', 'remote'], true)}{toggle('enabled', 'settings.mcp.page.server.enable', true)}</SettingsGroup>)}
        <If when={creating}><SettingsMcpImport name={s.name()} disabled={locked()} onOpenChange={n => setS('importing', n)} onImport={(nextName, fields) => { if (locked()) return; setS({ name: nextName, draft: { ...s.draft(), ...fields }, changed: { ...s.changed(), ...fields }, ...(Array.isArray(fields.command) ? { commandText: (fields.command as string[]).join('\n') } : {}) }); state.notice.set(t('settings.mcp.page.toast.configImported')); }} /></If>
        <If when={s.draft().type === 'local'}>{target('mcp.command', () => <SettingsGroup label={t('settings.mcp.page.connection.command')}><SettingsRow layout="flush"><SettingsTextInput testID="settings-mcp-command" accessibilityLabel={t('settings.mcp.page.connection.command')} disabled={locked()} multiline value={s.commandText()} autoCapitalize="none" autoCorrect={false} onChange={n => { setS('commandText', n); set('command', n.split('\n').filter(l => l.length > 0)); }} /></SettingsRow></SettingsGroup>)}</If>
        <If when={draft().type === 'remote'}>
          <SettingsGroup>{input('url', 'settings.mcp.page.connection.serverUrl')}</SettingsGroup>
          {target('mcp.advanced', () => <SettingsGroup label={t('settings.mcp.page.advanced.title')}>
            {input('timeout', 'settings.mcp.page.advanced.timeoutMs')}
            <SettingsToggleRow label={t('settings.mcp.page.advanced.oauthAutoDetection')} checked={s.draft().oauth !== false} disabled={locked()} separated onChange={n => set('oauth', n ? {} : false)} />
            <If when={s.draft().oauth !== false}><Each of={MCP_OAUTH} key={p => p[0]}>{p => <SettingsInputRow testID={`mcp-oauth-${p()[0]}`} label={t(p()[1])} separated value={text(record(s.draft().oauth)[p()[0]])} masked={p()[0] === 'clientSecret'} disabled={locked()} onChange={n => { const o = { ...record(s.draft().oauth) }; if (n.trim()) o[p()[0]] = n; else delete o[p()[0]]; set('oauth', o); }} />}</Each></If>
          </SettingsGroup>)}
        </If>
        <Each of={s.draft().type === 'remote' ? ['environment', 'headers'] : ['environment']} key={k => k}>{k => target(k() === 'environment' ? 'mcp.environment' : 'mcp.headers', () => <SettingsCollectionKV value={record(s.draft()[k()])} headers={k() === 'headers'} disabled={locked()} current={current} onChange={n => set(k(), n)} />)}</Each>
        <If when={!creating && !s.committed()}><SettingsMcpLive name={s.name()} directory={directory} disabled={state.busy() || Object.keys(s.changed()).length > 0} /></If>
      </If>
      <If when={domain === 'plugins'}>
        <If when={creating}><View class="flex-row" style={settingsSegmentedTrack({ fill: true, disabled: locked() })}><Each of={PLUGIN_TABS} key={tab => tab[0]}>{tab => {
          const selected = () => s.pluginCreateMode() === tab()[0];
          return <View testID={`plugin-create-tab-${tab()[0]}`} role="radio" accessible accessibilityLabel={t(tab()[1])} accessibilityState={{ checked: selected(), selected: selected() }} disabled={locked()} class="items-center justify-center" style={{ ...settingsSegmentedOption(selected(), { fill: true }), pointerEvents: 'box-only' }} onPress={() => { if (!locked() && !selected()) setS({ pluginCreateMode: tab()[0], name: '', draft: { ...s.draft(), spec: '', content: '' }, changed: {}, options: '' }); }}><Text accessibilityElementsHidden style={{ ...settingsSegmentedText(selected()), numberOfLines: 1 }}>{t(tab()[1])}</Text></View>;
        }}</Each></View></If>
        <If when={isPluginFileMode()} else={() => <>
          <SettingsGroup><If when={hasScope}>{scopeField()}</If>{target('plugins.spec', () => <SettingsInputRow testID="settings-spec" label={t('settings.plugins.page.field.spec')} separated={hasScope} layout="stacked" value={value('spec')} placeholder={t('settings.plugins.page.field.spec.placeholder')} fullWidth inputStyle={{ textAlign: 'left' }} disabled={locked()} onChange={n => set('spec', n)} />)}</SettingsGroup>
          <SettingsGroup label={t('settings.plugins.page.field.options')} description={!pluginOptionsValid() ? t('settings.plugins.page.field.options.invalidJson') : t('settings.plugins.page.field.options.placeholder')}>
            <SettingsRow layout="flush">
              <If when={isDesktop()} else={() => <SettingsTextInput testID="settings-plugin-options" accessibilityLabel={t('settings.plugins.page.field.options')} disabled={locked()} multiline value={s.options()} placeholder="{}" inputStyle={nativeEditorTextStyle()} autoCapitalize="none" autoCorrect={false} onChange={n => setS('options', n)} />}>
                <Editor testID="settings-plugin-options" accessibilityLabel={t('settings.plugins.page.field.options')}
                  value={s.options()} placeholder="{}" language="json" readOnly={locked()} softWrap
                  minRows={3} maxRows={16} folding={false} completion={false} scrollBeyondLastLine={false}
                  fontFamily={nativeEditorTextStyle().fontFamily} fontSize={nativeEditorTextStyle().fontSize} lineHeight={nativeEditorTextStyle().lineHeight}
                  onChange={e => { if (!locked()) setS('options', e.value); }} />
              </If>
            </SettingsRow>
          </SettingsGroup>
        </>}>
          <SettingsGroup description={pluginFileNameInvalid() ? t('settings.plugins.validation.fileName') : undefined}><If when={hasScope}>{scopeField()}</If>{target('plugins.name', () => <SettingsInputRow testID="settings-fileName" label={t('settings.plugins.page.field.fileName')} separated={hasScope} value={s.name()} placeholder="my-plugin.ts" disabled={!creating || locked()} onChange={n => { if (!locked()) setS('name', n); }} />)}</SettingsGroup>
          {editor('plugins.content', 'content', 'settings.plugins.page.field.content')}
        </If>
      </If>
    </If>
  </Scroll><If when={state.busy() && !state.ready()}><SettingsSheetLoading active={props.active} /></If></View>;
}
