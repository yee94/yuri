import { unique } from 'radashi';
import { errMsg } from './model';
import { cleanup, computed, effect, lifecycle, locale, platform, Scroll, signal, Text, View, type JSX } from "nsh";
import { Button, TimeField } from "nsh/base";
import { showNativeConfirm } from './confirm-dialog';
import { NativeActionMenuButton, type NativeActionMenuItem } from './native-action-menu';
import { NavPage } from './navigation-page';
import { NativeDatePicker as DatePicker } from './native-date-picker';
import { language, t } from "./i18n";
import { id, list, record, text, unwrap, type Row, type ChatTarget } from "./model";
import { native, query } from "./runtime";
import { app, captureHostRequest, epoch, refresh } from "./state";
import { createActive, createConfirmAction, createForm, createStore } from './kit';
import { admitAssistantMutation } from "./assistants-core";
import { AssistantAvatarPicker } from "./assistants-avatar";
import { isScriptTask, noteScheduledCatalogWrite, taskPaths } from "./schedules-state";
import { newScriptTemplate } from './schedules-script';
import { ScheduleAssistantRequest, ScheduleCode, ScheduleDependencyWarning, ScheduleDryRun } from './schedules-script-ui';
import { CRON_EXAMPLES, cronPreview, isValidCronExpression, type CronPreview } from "./features-cron";
import { foundationCronPreview } from "./features-schedule-date";
import { readBotCreationDefaults, type BotDefaultSelection } from './features-bot-defaults';
import { taskEditorProject, type TaskEditorCreationContext } from './task-editor-defaults';
import { FeaturesModelPicker } from './features-model-picker';
import { ModelPickerValidation } from './model-picker';
import { modelSelectionIssue, rawModelVariants } from './chat-models-helpers';
import { openFeatureReceipt, type FeatureOperation } from './features-receipt';
import { nativeAppearance, nativeDensity } from './appearance';
import { editorCalendarPreferences, editorDateLabel, editorWeekPreference, localEditorDate, type EditorWeekPreference } from './features-calendar';
import { FeaturesTaskHistory } from './features-history';
import { NativeSheet } from './native-sheet';
import { DESKTOP_BUTTON_ACTIVE_STYLE, desktopGlassPopoverStyle, desktopIconButtonHoverStyle, desktopIconButtonStyle } from './desktop-theme';
import { Icon } from './Icon';
import { navigationIconActionClass } from './navigation-actions';
import { SettingsActionRow, SettingsCheckMark, SettingsConfirmButton, SettingsErrorToast, SettingsFeedback, SettingsField, SettingsGroup, SettingsRow, SettingsSelect, SettingsTextInput, SettingsToggleRow, SettingsValue, settingsActionCompact, settingsCanvasStyle, settingsPageContent, settingsPalette, settingsPullToRefresh, settingsType } from './settings-controls';

type Key = Parameters<typeof t>[0];
const isDesktop = () => platform?.desktop === true;
const scheduleKinds = ['daily', 'weekly', 'once', 'cron'] as const;
const weekdayShortKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const badEnvelope = (v: Row) => v.ok === false || v.failed === true || v.partial === true;
const activeLocale = () => language() === 'system' ? locale() : language();
const requireTrue = (cond: unknown, key: Key) => { if (!cond) throw new Error(t(key)); };
const confirmChoice = async (title: string, description: string, label: string, id = 'confirm', destructive = false) =>
  (await showNativeConfirm({ title, description, actions: [{ id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' }, { id, label, ...(destructive ? { role: 'destructive' as const } : {}) }] })).action === id;

function matchesSubmitted(value: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(value) && value.length === expected.length && expected.every((item, i) => matchesSubmitted(value[i], item));
  if (expected && typeof expected === 'object') return Object.entries(record(expected)).every(([k, item]) => matchesSubmitted(record(value)[k], item));
  return value === expected || (expected === '' && (value === undefined || value === null));
}

function completeEditorRows(value: unknown, key: 'assistants' | 'tasks'): Row[] {
  const body = record(value), rows = body[key];
  requireTrue(!badEnvelope(body) && body.complete !== false && Array.isArray(rows) && !rows.some(i => !text(record(i).id)) && new Set(rows.map(i => text(record(i).id))).size === rows.length, 'chat.questionDelegate.uncertain');
  return (rows as unknown[]).map(record);
}

function assertStrings<K extends string>(value: Row, keys: readonly K[]): Record<K, string> {
  const out = {} as Record<K, string>;
  for (const k of keys) { if (typeof value[k] !== 'string') throw new Error('invalid-feature-draft'); out[k] = value[k] as string; }
  return out;
}

// The scope fence prevents a page opened on one Host from writing to another.
function editorState(onDone: () => void, identity: string, active: () => boolean = () => true) {
  const request = captureHostRequest(), scope = epoch(), connectionID = app.connection()?.id, alive = createActive(undefined, false);
  const [st, setSt] = createStore({ busy: false, error: '', committed: false, restoring: true, uncertain: false, notice: '' });
  const journal = openFeatureReceipt(connectionID ?? '', identity), isBot = identity.startsWith('bot:');
  let reconcile: (() => Promise<void>) | undefined, completion = onDone, retryRestoration = async () => {}, initialization: Promise<void> = journal.ready;
  cleanup(() => { void journal.close().catch(() => {}); });

  const current = () => alive() && scope === epoch() && connectionID === app.connection()?.id;
  const interactive = () => current() && active() && lifecycle() === 'active';
  const assertCurrent = () => requireTrue(current(), "mobile.notifications.identity");
  const toastFor = (a: FeatureOperation['action']) => t(a === 'delete' ? (isBot ? 'assistants.settings.toast.deleted' : 'sessions.scheduledTasks.dialog.toast.deleted') : a === 'run' ? 'sessions.scheduledTasks.dialog.toast.started' : isBot ? 'assistants.settings.toast.saved' : 'sessions.scheduledTasks.dialog.toast.saved');

  async function finish() {
    assertCurrent(); await refresh(); assertCurrent(); requireTrue(interactive(), 'mobile.notifications.identity');
    await journal.clear(); assertCurrent(); completion();
  }
  async function writeRequest(path: string, method: string, body?: unknown) {
    try { requireTrue(interactive(), 'mobile.notifications.identity'); return await request(path, method, body); }
    catch (f) { const s = record(f).status; if (current() && typeof s === 'number' && s >= 400 && s < 500 && s !== 408) { await journal.clear(); setSt('uncertain', false); } throw f; }
  }
  async function perform(work: () => Promise<void>, allowCommitted = false) {
    if (st.busy() || st.committed() && !allowCommitted) return;
    setSt({ busy: true, error: '' });
    try { assertCurrent(); await initialization; assertCurrent(); requireTrue(interactive(), 'mobile.notifications.identity'); await work(); }
    catch (f) { if (alive()) setSt('error', errMsg(f)); }
    finally { if (alive()) setSt('busy', false); }
  }
  return {
    request, writeRequest, ...st, set: setSt, current, interactive, assertCurrent, finish, perform,
    setCompletion: (next: () => void) => { completion = next; }, retryRestore: () => retryRestoration(),
    initialize(restore: (v: Row, op: FeatureOperation, ack?: Row) => void, recover: (op: FeatureOperation) => Promise<void>, onReady?: () => void, syncPending?: string) {
      const load = async (retry = false) => {
        try {
          if (retry) await journal.retry(); else await journal.ready;
          assertCurrent();
          const saved = journal.value();
          if (saved) {
            restore(saved.draft, saved.operation, saved.ack);
            const acked = saved.phase === 'acknowledged', unknown = saved.phase === 'unknown', base = acked ? toastFor(saved.operation.action) : '';
            reconcile = unknown ? () => recover(saved.operation) : undefined;
            setSt({ committed: acked, uncertain: unknown, ...(acked ? { notice: saved.ack?.schedulerSynced === false ? `${base}\n${syncPending ?? t('sessions.scheduledTasks.dialog.status.error')}` : base } : {}) });
          } else { reconcile = undefined; setSt({ committed: false, uncertain: false }); }
          setSt('restoring', false); onReady?.();
        } catch (f) { if (alive()) setSt('error', errMsg(f)); throw f; }
      };
      retryRestoration = async () => {
        if (st.busy() || !current()) return;
        setSt({ busy: true, error: '' }); initialization = load(true);
        try { await initialization; } catch { /* load preserves the restore error and the original journal. */ }
        finally { if (alive()) setSt('busy', false); }
      };
      initialization = load(); void initialization.catch(() => {}); return initialization;
    },
    async commitWrite(op: FeatureOperation, draft: Row, recover: (op: FeatureOperation) => Promise<void>, body?: unknown) {
      await journal.prepare(op, draft); assertCurrent(); reconcile = () => recover(op); setSt('uncertain', true);
      const res = record(await writeRequest(op.path, op.method, body)); assertCurrent(); return res;
    },
    async acknowledge(res: Row, toastKey: Key, syncNotice?: string) {
      await journal.confirm(res); assertCurrent(); setSt({ uncertain: false, committed: true });
      const label = t(toastKey);
      if (syncNotice !== undefined && res.schedulerSynced === false) {
        // This is committed success. Never offer a second create after a sync failure.
        setSt('notice', `${label}\n${syncNotice}`); await refresh(); return;
      }
      setSt('notice', label); await finish();
    },
    recover: async () => { assertCurrent(); if (st.uncertain() && reconcile) await reconcile(); },
    discardUncertain: async () => {
      if (st.busy() || !st.uncertain() || st.committed()) return;
      await perform(async () => {
        if (!(await confirmChoice(t('filesView.unsaved.title'), t('sessions.scheduledTasks.workspace.confirm.discardChanges'), t('filesView.unsaved.discard'), 'discard', true))) return;
        assertCurrent(); await journal.clear(); assertCurrent(); reconcile = undefined; setSt({ uncertain: false, error: '' });
      });
    },
  };
}

type EditorState = ReturnType<typeof editorState>;

function editorNavigation(state: EditorState, onDone: () => void, snapshot: () => unknown) {
  let pristine = JSON.stringify(snapshot());
  const dirty = () => !state.committed() && (state.uncertain() || JSON.stringify(snapshot()) !== pristine);
  const confirm = createConfirmAction<[() => void]>({
    current: state.current, confirmActionId: 'discard', onConfirm: fn => fn(),
    dialog: () => ({ title: t("filesView.unsaved.title"), description: t("sessions.scheduledTasks.workspace.confirm.discardChanges"), actions: [{ id: "cancel", label: t("settings.common.actions.cancel"), role: "cancel" }, { id: "discard", label: t("filesView.unsaved.discard"), role: "destructive" }] }),
  });
  const blocked = () => state.busy() || confirm.confirming() || dirty();
  const cancel = async (afterLeave: () => void = onDone) => { if (!state.busy() && !confirm.confirming()) { if (!dirty()) { if (state.current()) afterLeave(); } else await confirm.run(afterLeave); } };
  return { blocked, cancel, accept: (fields: Row) => { pristine = JSON.stringify({ ...record(JSON.parse(pristine)), ...fields }); }, back: () => { if (blocked()) void cancel(); } };
}

function editorSaveButton(state: EditorState, opts: { testID: string; saveLabel: Key; disabled?: boolean; onSave: () => void }) {
  const restoringFailed = () => state.restoring() && !!state.error(), recovering = () => state.uncertain() || restoringFailed();
  return <SettingsConfirmButton inNavigationBar testID={opts.testID} disabled={(state.restoring() && !restoringFailed()) || opts.disabled}
    status={state.busy() ? 'saving' : undefined} label={t(state.committed() ? 'gitView.common.done' : recovering() ? 'chat.questionDelegate.refreshStatus' : opts.saveLabel)}
    icon={recovering() ? 'refresh' : 'check'} onPress={() => {
      if (state.committed()) {
        // A committed write is never replayed: Done retries only the read.
        void state.perform(state.finish, true);
      } else if (restoringFailed()) void state.retryRestore(); else opts.onSave();
    }} />;
}

function Feedback(props: { state: EditorState }) {
  const uncertain = () => props.state.uncertain() && !props.state.busy();
  const uncertainTitle = () => t('chat.questionDelegate.uncertain');
  return <>
    <SettingsFeedback state={{ error: () => uncertain() ? '' : props.state.error(), notice: () => uncertain() ? '' : props.state.notice() }} />
    <SettingsErrorToast testID="features-write-uncertain" title={uncertain() && uncertainTitle()} description={props.state.error() === uncertainTitle() ? '' : props.state.error()} />
  </>;
}

const textRow = (label: string, value: () => string, disabled: () => boolean, onChange: (v: string) => void, opts: { testID?: string; separated?: boolean; multiline?: boolean; placeholder?: string; raw?: boolean; footer?: JSX.Element } = {}) =>
  <SettingsRow label={label} separated={opts.separated} layout={opts.multiline ? 'stacked' : undefined} footer={opts.footer}>
    <SettingsTextInput testID={opts.testID} value={value()} disabled={disabled()} multiline={opts.multiline} onChange={onChange} placeholder={opts.placeholder} accessibilityLabel={label} autoCapitalize={opts.raw ? 'none' : undefined} autoCorrect={opts.raw ? false : undefined} />
  </SettingsRow>;

function modelCatalog(state: EditorState, initial: Row, includeAgent = true) {
  const [st, setSt] = createStore({ providers: [] as Row[], agents: [] as Row[], partial: false, loading: false, error: '', attempted: false, providerID: text(initial.providerID), modelID: text(initial.modelID), agent: text(initial.agent), variant: text(initial.variant) });
  let seq = 0;
  let inflightDir: string | null | undefined;
  let inflight: Promise<void> | null = null;
  function load(directory: string | null): Promise<void> {
    if (inflight && inflightDir === directory && state.current()) return inflight;
    const attempt = ++seq;
    inflightDir = directory;
    setSt({ error: '', loading: true });
    const parseCatalog = (value: unknown) => {
      const body = record(value);
      return body.ok === false || body.failed === true || body.schemaVersion !== 1 || !Array.isArray(body.providers)
        ? null
        : { providers: list(body.providers), partial: body.partial === true };
    };
    const work = (async () => {
      const [cat, ag] = await Promise.allSettled([
        state.request(`/api/config/catalog/providers${directory === null ? "" : `?${query(directory)}`}`),
        includeAgent ? state.request(`/api/agent${directory === null ? "" : `?location%5Bdirectory%5D=${encodeURIComponent(directory)}`}`) : Promise.resolve(undefined),
      ]);
      if (!state.current() || seq !== attempt) return;
      const failures: string[] = [];
      let parsed = cat.status === "fulfilled" ? parseCatalog(cat.value) : null;
      // A bot's managed or previously bound workspace can be missing on disk or cold on the Host;
      // fall back to the Host-global catalog when the directory-scoped request fails or is malformed.
      if (!parsed && directory !== null) {
        try {
          const fallback = await state.request('/api/config/catalog/providers');
          if (!state.current() || seq !== attempt) return;
          parsed = parseCatalog(fallback);
        } catch { /* Preserve the original scoped catalog failure below. */ }
      }
      if (parsed) {
        const nextProviders = parsed.providers;
        let nextVariant = st.variant();
        if (includeAgent && !parsed.partial && nextVariant) {
          const model = Object.values(record(nextProviders.find(p => p.id === st.providerID())?.models)).map(record).find(m => m.id === st.modelID());
          if (model && !rawModelVariants(model.variants).includes(nextVariant)) nextVariant = '';
        }
        setSt({ providers: nextProviders, partial: parsed.partial, variant: nextVariant });
      } else if (cat.status === "fulfilled") {
        failures.push(t("assistants.state.invalidConfiguration"));
      } else {
        failures.push(errMsg(cat.reason));
      }
      if (includeAgent && ag.status === "fulfilled") {
        const body = unwrap(ag.value);
        if (!badEnvelope(record(ag.value)) && Array.isArray(body)) setSt('agents', list(body).filter(i => i.hidden !== true && i.mode !== "subagent").map(i => ({ ...i, id: text(i.id) || text(i.name) })));
        else failures.push(t("assistants.composer.selectionSaveFailed"));
      } else if (ag.status === "rejected") failures.push(errMsg(ag.reason));
      setSt({ error: failures.join("\n"), loading: false });
    })().finally(() => {
      if (seq === attempt) { inflight = null; inflightDir = undefined; }
    });
    inflight = work;
    return work;
  }
  const selected = () => ({ providerID: st.providerID(), modelID: st.modelID(), variant: st.variant() });
  return { current: state.interactive, request: state.request, ...st, selected, set: setSt, load };
}

function CatalogFields(props: { catalog: ReturnType<typeof modelCatalog>; directory?: string; disabled: boolean; reload: () => void; includeAgent?: boolean }) {
  const c = props.catalog;
  const picker = <FeaturesModelPicker providers={c.providers()} directory={props.directory} selected={c.selected()}
    disabled={props.disabled} loading={c.loading()} partial={c.partial()} error={c.error()} current={c.current}
    request={c.request} reload={props.reload} required={props.includeAgent === false}
    onChange={v => c.set({ providerID: v.providerID, modelID: v.modelID, variant: v.variant ?? '', attempted: false })} />;
  if (props.includeAgent === false) return picker;
  return <>
    <SettingsGroup>
      <SettingsRow label={t('assistants.settings.model')}>{picker}</SettingsRow>
      <SettingsRow label={t('assistants.settings.agent')} separated><SettingsSelect label={t('assistants.settings.agent')} value={c.agent()} searchable items={[{ value: '', title: t('sessions.scheduledTasks.editor.thinkingLevel.default') }, ...c.agents().map(i => ({ value: text(i.id), title: text(i.name) || text(i.id) }))]} disabled={props.disabled || c.loading()} onChange={v => c.set('agent', v)} /></SettingsRow>
    </SettingsGroup>
    <SettingsErrorToast testID="features-task-catalog-error" title={!!c.error() && t('chat.modelControls.loadFailed')} />
  </>;
}

export type BotEditorAction = { id: string; label: string; onPress: () => void; disabled?: boolean; tone?: 'default' | 'accent' | 'destructive'; testID?: string };

export function BotEditor(props: { bot?: Row; onDone: () => void; children?: JSX.Element; footerActions?: readonly BotEditorAction[]; overlay?: JSX.Element; defaultContext?: { directory?: string; selection?: BotDefaultSelection }; active?: boolean; headerBackVisible?: boolean }) {
  const state = editorState(props.onDone, `bot:${text(props.bot?.id) || 'new'}`, () => props.active !== false), original = props.bot ?? {};
  const [meta, setMeta] = createStore({ botID: text(original.id), revision: original.revision, defaultsLoading: false, defaultsError: '' });
  const form = createForm({ name: text(original.name), prompt: text(original.defaultPrompt), workspace: text(original.workspacePath), avatarSeed: text(original.avatarSeed) || text(original.id) });
  const f = form.values, c = modelCatalog(state, original, false), baseline = { name: f.name(), providerID: c.providerID(), modelID: c.modelID(), variant: c.variant() };
  const modelIssue = computed(() => modelSelectionIssue(c.selected(), { required: true, providers: c.providers(), loading: c.loading(), error: c.error(), partial: c.partial() }));
  const initialVal = (k: keyof typeof baseline, v: string) => v === baseline[k] ? null : v, directory = () => f.workspace() || text(original.managedWorkspacePath) || null;
  const draft = () => ({ ...form.peek(), providerID: c.providerID(), modelID: c.modelID(), variant: c.variant() });
  const navigation = editorNavigation(state, props.onDone, () => ({ name: initialVal('name', f.name()), prompt: f.prompt(), workspace: f.workspace(), avatarSeed: f.avatarSeed(), providerID: initialVal('providerID', c.providerID()), modelID: initialVal('modelID', c.modelID()), variant: initialVal('variant', c.variant()) }));
  const disabled = () => !state.interactive() || state.restoring() || state.busy() || state.committed() || state.uncertain() || meta.defaultsLoading();
  let defaultsApplied = !!props.bot;

  async function loadCreationDefaults() {
    if (defaultsApplied || meta.defaultsLoading() || !state.current()) return;
    setMeta({ defaultsLoading: true, defaultsError: '' });
    const cap = { name: f.name(), providerID: c.providerID(), modelID: c.modelID(), variant: c.variant() };
    try {
      const res = await readBotCreationDefaults(state.request, props.defaultContext);
      if (!state.current()) return;
      if (cap.name === baseline.name && f.name() === cap.name) { form.setField('name', res.name); baseline.name = res.name; }
      if (cap.providerID === baseline.providerID && cap.modelID === baseline.modelID && cap.variant === baseline.variant && c.providerID() === cap.providerID && c.modelID() === cap.modelID && c.variant() === cap.variant && res.model) {
        c.set({ providerID: res.model.providerID, modelID: res.model.modelID, variant: res.model.variant ?? '' });
        Object.assign(baseline, { providerID: c.providerID(), modelID: c.modelID(), variant: c.variant() });
      }
      defaultsApplied = true;
    } catch { if (state.current()) setMeta('defaultsError', t('assistants.state.invalidConfiguration')); }
    finally { if (state.current()) setMeta('defaultsLoading', false); }
  }

  const projectItems = () => [{ value: "", title: t("assistants.settings.workspacePlaceholder") }, ...app.projects().map(p => ({ value: p.path, title: p.name })), ...(f.workspace() && !app.projects().some(p => p.path === f.workspace()) ? [{ value: f.workspace(), title: f.workspace() }] : [])];

  void state.initialize((value, _op, ack) => {
    const s = assertStrings(value, ['name', 'prompt', 'workspace', 'avatarSeed', 'providerID', 'modelID', 'variant'] as const);
    form.patch({ name: s.name, prompt: s.prompt, workspace: s.workspace, avatarSeed: s.avatarSeed });
    c.set({ providerID: s.providerID, modelID: s.modelID, variant: s.variant }); defaultsApplied = true;
    if (text(ack?.id) && Number.isSafeInteger(ack?.revision)) setMeta({ botID: text(ack?.id), revision: ack?.revision });
  }, recoverOperation, () => { void c.load(directory()); if (!props.bot && !state.uncertain() && !state.committed()) void loadCreationDefaults(); }).catch(() => {});

  async function recoverOperation(op: FeatureOperation) {
    const bots = completeEditorRows(await state.request('/api/yuri/assistants/snapshot'), 'assistants'); state.assertCurrent();
    if (op.action === 'delete') { requireTrue(!bots.some(i => i.id === op.resourceID), 'chat.questionDelegate.uncertain'); await state.acknowledge({}, 'assistants.settings.toast.deleted'); return; }
    let live = bots.find(i => i.id === op.resourceID);
    if (!op.resourceID) {
      const candidates = bots.filter(i => !op.beforeIDs?.includes(text(i.id)) && matchesSubmitted(i, op.body));
      requireTrue(candidates.length, 'chat.questionDelegate.uncertain');
      const ans = await showNativeConfirm({ title: t('chat.questionDelegate.refreshStatus'), description: t('chat.questionDelegate.uncertain'), actions: [{ id: 'cancel', label: t('settings.common.actions.cancel'), role: 'cancel' }, ...candidates.map(i => ({ id: text(i.id), label: `${text(i.name)} · ${text(i.id)} · ${text(i.providerID)}/${text(i.modelID)}` }))] });
      state.assertCurrent(); live = candidates.find(i => i.id === ans.action);
      if (live) { const verified = completeEditorRows(await state.request('/api/yuri/assistants/snapshot'), 'assistants'); state.assertCurrent(); live = verified.find(i => i.id === ans.action); }
    }
    requireTrue(live && Number.isSafeInteger(live.revision) && !(typeof op.expectedRevision === 'number' && Number(live.revision) <= op.expectedRevision) && matchesSubmitted(live, op.body), 'chat.questionDelegate.uncertain');
    setMeta({ botID: text(live!.id), revision: live!.revision }); await state.acknowledge(live!, 'assistants.settings.toast.saved');
  }

  async function save() {
    if (state.restoring()) { if (state.error()) await state.retryRestore(); return; }
    if (state.uncertain()) { await state.perform(state.recover); return; }
    if (meta.defaultsError() && (!f.name().trim() || !c.providerID() || !c.modelID())) { await loadCreationDefaults(); return; }
    if (modelIssue()) {
      c.set('attempted', true);
      return;
    }
    await state.perform(async () => {
      requireTrue(f.name().trim() && c.providerID() && c.modelID(), "assistants.settings.validation.required");
      await admitAssistantMutation({ current: state.current, request: state.request }); state.assertCurrent();
      const body = { name: f.name().trim(), ...(f.avatarSeed() ? { avatarSeed: f.avatarSeed() } : {}), defaultPrompt: f.prompt(), workspacePath: f.workspace() || null, providerID: c.providerID(), modelID: c.modelID(), variant: c.variant() || null };
      const expectedID = meta.botID(), expectedRevision = meta.revision(), beforeIDs = !expectedID ? completeEditorRows(await state.request('/api/yuri/assistants/snapshot'), 'assistants').map(i => text(i.id)) : undefined; state.assertCurrent();
      const path = expectedID ? `/api/yuri/assistants/${encodeURIComponent(expectedID)}` : '/api/yuri/assistants';
      const op: FeatureOperation = { action: 'save', method: expectedID ? 'PATCH' : 'POST', path, resourceID: expectedID, body, ...(typeof expectedRevision === 'number' ? { expectedRevision } : {}), ...(beforeIDs ? { beforeIDs } : {}) };
      const res = await state.commitWrite(op, draft(), recoverOperation, expectedID ? { ...body, expectedRevision } : { ...body, language: activeLocale() });
      if (badEnvelope(res) || !text(res.id) || (!!expectedID && res.id !== expectedID) || !Number.isSafeInteger(res.revision) || Number(res.revision) < 1 || (typeof expectedRevision === 'number' && Number(res.revision) <= expectedRevision)) throw new Error(text(res.message) || t("assistants.settings.toast.saveFailed"));
      setMeta({ botID: text(res.id), revision: res.revision }); await state.acknowledge(res, "assistants.settings.toast.saved");
    });
  }

  async function remove() {
    if (state.restoring() || state.uncertain()) return;
    await state.perform(async () => {
      if (!(await confirmChoice(t("assistants.settings.delete"), t("assistants.settings.deleteConfirm", { name: f.name() }), t("settings.common.actions.delete"), 'delete', true))) return;
      state.assertCurrent(); await admitAssistantMutation({ current: state.current, request: state.request }); state.assertCurrent();
      const expectedID = meta.botID(), path = `/api/yuri/assistants/${encodeURIComponent(expectedID)}`;
      const res = await state.commitWrite({ action: 'delete', method: 'DELETE', path, resourceID: expectedID }, draft(), recoverOperation, { expectedRevision: meta.revision() });
      requireTrue(!badEnvelope(res) && res.assistantID === expectedID && typeof res.tombstoneAt === "number" && Number.isFinite(res.tombstoneAt), "assistants.settings.toast.deleteFailed");
      await state.acknowledge(res, "assistants.settings.toast.deleted");
    });
  }

  async function reloadRevision() {
    await state.perform(async () => {
      const snap = record(await state.request("/api/yuri/assistants/snapshot")); state.assertCurrent();
      requireTrue(Array.isArray(snap.assistants) && snap.partial !== true && snap.failed !== true, "assistants.settings.toast.saveFailed");
      const live = list(snap.assistants).find(i => i.id === meta.botID());
      requireTrue(live && typeof live.revision === "number", "assistants.settings.toast.saveFailed");
      const ok = await confirmChoice(t("assistants.settings.name"), [t("assistants.composer.selectionConflict"), text(live!.name), `${text(live!.providerID)}/${text(live!.modelID)}`, text(live!.defaultPrompt)].filter(Boolean).join("\n\n"), t("filesView.dialog.confirm"));
      state.assertCurrent(); if (ok) setMeta('revision', live!.revision);
    });
  }

  return <NavPage headerBackTitle="" headerBackVisible={props.headerBackVisible} overlayContent popOnBack={!navigation.blocked()} popOnSwipe={!navigation.blocked()} onBackPress={() => { if (isDesktop()) { void navigation.cancel(); } else { navigation.back(); } }}
    headerRight={editorSaveButton(state, { testID: 'features-bot-save', saveLabel: 'assistants.settings.save', disabled: meta.defaultsLoading(), onSave: () => { void save(); } })}
    title={props.bot ? t("assistants.title") : t("assistants.settings.create")} class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas}>
    <Scroll testID="bot-editor-scroll" class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled">
      <If when={!!meta.defaultsError()}><Text testID="features-bot-defaults-error" class="text-muted-foreground">{meta.defaultsError()}</Text></If>
      <AssistantAvatarPicker seed={f.avatarSeed()} disabled={disabled()} onChange={v => form.setField('avatarSeed', v)} />
      <SettingsGroup>
        {textRow(t("assistants.settings.name"), f.name, disabled, v => form.setField('name', v), { testID: 'features-bot-name' })}
        <SettingsRow label={t('assistants.settings.model')} separated
          footer={<ModelPickerValidation testID="features-model-picker-required" visible={c.attempted() && !c.loading() && !!modelIssue()} />}>
          <CatalogFields catalog={c} directory={directory() ?? undefined} includeAgent={false} disabled={disabled()} reload={() => { void c.load(directory()); }} />
        </SettingsRow>
        {textRow(t("assistants.settings.defaultPrompt"), f.prompt, disabled, v => form.setField('prompt', v), { separated: true, multiline: true, placeholder: t("assistants.settings.defaultPromptPlaceholder") })}
      </SettingsGroup>
      <SettingsField label={t("assistants.settings.workspace")} description={t("assistants.settings.workspaceChangeHint")} descriptionPlacement="outside"><SettingsSelect label={t("assistants.settings.workspace")} value={f.workspace()} items={projectItems()} searchable disabled={disabled()} onChange={v => { form.setField('workspace', v); void c.load(directory()); }} /></SettingsField>
      {props.children}
      <If when={(props.footerActions?.length ?? 0) > 0 || (!!meta.botID() && !state.committed()) || (state.uncertain() && !state.committed())}>
        <SettingsGroup testID="features-bot-actions">
          <Each of={props.footerActions ?? []} key={i => i.id}>{(i, idx) => <SettingsActionRow testID={i().testID} label={i().label} tone={i().tone} separated={idx() > 0} disabled={i().disabled} onPress={i().onPress} />}</Each>
          <If when={state.uncertain() && !state.committed()}><SettingsActionRow testID="features-uncertain-discard" label={t("filesView.unsaved.discard")} tone="destructive" separated={(props.footerActions?.length ?? 0) > 0} disabled={state.busy()} onPress={() => { void state.discardUncertain(); }} /></If>
          <If when={!!meta.botID() && !state.committed() && !!state.error() && !state.uncertain()}><SettingsActionRow label={t("chat.questionDelegate.refreshStatus")} tone="accent" separated={(props.footerActions?.length ?? 0) > 0} disabled={state.busy()} onPress={() => { void reloadRevision(); }} /></If>
          <If when={!!meta.botID() && !state.committed()}><SettingsActionRow testID="features-bot-delete" label={t("assistants.settings.delete")} tone="destructive" separated={(props.footerActions?.length ?? 0) > 0 || state.uncertain() || (!!state.error() && !state.uncertain())} disabled={state.busy() || state.uncertain()} onPress={() => { void remove(); }} /></If>
        </SettingsGroup>
      </If>
    </Scroll>
    <Feedback state={state} />
    {props.overlay}
  </NavPage>;
}

type TaskEditorProps = { item?: Row; onDone: () => void; syncPendingDescription?: string; creationContext?: TaskEditorCreationContext; active?: boolean; onOpenSession?: (target: ChatTarget) => void; onOpenHistory?: (identity: { projectId: string; taskId: string }) => void };

export function TaskEditor(props: TaskEditorProps) {
  if (props.item && !isScriptTask(props.item)) return <NavPage title={text(record(props.item.task).name)} onBackPress={props.onDone}>
    <Text class="p-4 text-sm text-muted-foreground">{t('sessions.scheduledTasks.script.legacy.readOnly')}</Text>
  </NavPage>;
  const state = editorState(props.onDone, `task:${text(props.item?.projectId)}:${text(record(props.item?.task).id) || 'new'}`, () => props.active !== false);
  const task = record(props.item?.task), schedule = record(task.schedule), execution = record(task.execution);
  const taskID = signal(text(task.id)), taskAuthority = signal(task), historyOpen = signal(false), historyMounted = signal(false);
  const creationID = `task_${id()}`, capturedHost = app.connection()?.id || '';
  const projectId = taskEditorProject(props.item, props.creationContext, app.projects());
  const projectNameFor = (pid: string) => app.projects().find(p => p.id === pid)?.name ?? '';
  const selected = props.creationContext?.selection;
  const preferredModel = selected?.modelID ? selected.modelID.replace(/[-_]+/g, ' ') : '';
  let starter = props.item ? '' : newScriptTemplate(projectId, '', preferredModel, projectNameFor(projectId));
  const [cal, setCal] = createStore({ weekPreference: null as EditorWeekPreference | null, error: '', nextPreview: null as CronPreview | null, previewLoading: false });
  const appearance = () => { const v = nativeAppearance.current(); return v?.sourceHost && v.sourceHost.hostID !== capturedHost ? null : v; };
  const calendarPreferences = computed(() => editorCalendarPreferences(appearance(), activeLocale(), cal.weekPreference()));
  const loadCalendarPreferences = async () => {
    setCal('error', '');
    if (record(appearance()).weekStartPreference !== undefined) return;
    try { const v = editorWeekPreference(await state.request('/api/config/settings')); if (state.current()) setCal('weekPreference', v); }
    catch { if (state.current()) setCal('error', t('native.feedback.operation')); }
  };

  const today = new Date(), rawTimes = Array.isArray(schedule.times) ? schedule.times : [schedule.time];
  const validTimes = unique(rawTimes.filter((v): v is string => typeof v === 'string' && timePattern.test(v))).sort(), initialTimes = validTimes.length ? validTimes : ['09:00'];
  const form = createForm({
    projectID: projectId, name: text(task.name), source: props.item ? text(execution.source) : starter, enabled: task.enabled !== false,
    kind: text(schedule.kind) || "daily", timezone: text(schedule.timezone) || new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    times: initialTimes, time: text(schedule.time) || initialTimes[0] || "09:00", date: text(schedule.date) || localEditorDate(today), cron: text(schedule.cron),
    weekdays: Array.isArray(schedule.weekdays) ? schedule.weekdays.filter((v): v is number => typeof v === "number") : [1],
  });
  const f = form.values, draft = form.peek;
  const navigation = editorNavigation(state, props.onDone, () => ({ projectID: f.projectID(), name: f.name(), source: f.source(), enabled: f.enabled(), kind: f.kind(), timezone: f.timezone(), times: f.times(), time: f.time(), date: f.date(), cron: f.cron(), weekdays: f.weekdays() }));
  const cronValidation = computed(() => f.cron().trim() ? isValidCronExpression(f.cron()) : null);
  let previewSeq = 0;
  effect(() => {
    const expr = f.cron(), tz = f.timezone(), loc = activeLocale(), hostID = app.connection()?.id, attempt = ++previewSeq;
    if (f.kind() !== "cron" || !cronValidation()?.valid || !state.current() || !hostID) { setCal({ nextPreview: null, previewLoading: false }); return; }
    const currentDate = new Date(), direct = cronPreview(expr, tz, loc, currentDate);
    // Accepting the device's zone does not prove Intl owns an IANA database.
    // Named schedules always use Foundation authority, even if direct parsing works.
    if (direct.ok && ["UTC", "GMT", "Etc/UTC", "Etc/GMT"].includes(tz)) { setCal({ nextPreview: direct, previewLoading: false }); return; }
    setCal({ nextPreview: null, previewLoading: true });
    void foundationCronPreview({ expression: expr, timeZone: tz, locale: loc, hostID, currentDate, previous: direct.ok ? undefined : direct.error, read: input => native("schedule.dateContext", input) })
      .then(res => { if (state.current() && previewSeq === attempt) setCal({ nextPreview: res, previewLoading: false }); });
    return () => { previewSeq++; };
  });

  const formattedRuns = computed(() => { const r = cal.nextPreview(); return r?.ok ? r.formatted : []; });
  const paths = () => taskPaths({ projectId: f.projectID(), taskId: taskID() });
  const patchPath = () => f.projectID() ? paths().collection : paths().one;
  const disabled = () => !state.interactive() || state.restoring() || state.busy() || state.committed() || state.uncertain();
  const weekdayItems = () => { const days = weekdayShortKeys.map((k, day) => ({ title: t(`sessions.scheduledTasks.dialog.schedule.weekdayShort.${k}`), day })), first = calendarPreferences().weekStartsOn; return [...days.slice(first), ...days.slice(0, first)]; };

  void state.initialize((value, op, ack) => {
    const s = assertStrings(value, ['projectID', 'name', 'kind', 'timezone', 'time', 'date', 'cron'] as const);
    if (typeof value.enabled !== 'boolean' || !Array.isArray(value.times) || value.times.some(v => typeof v !== 'string') || !Array.isArray(value.weekdays) || value.weekdays.some(v => typeof v !== 'number')) throw new Error('invalid-feature-draft');
    form.patch({ ...s, source: typeof value.source === 'string' ? value.source : text(execution.source) || newScriptTemplate(s.projectID, text(value.prompt)), enabled: value.enabled, times: value.times as string[], weekdays: value.weekdays as number[] });
    if (op.resourceID) taskID.set(op.resourceID);
    if (op.action === 'run' || op.action === 'toggle') {
      state.setCompletion(finishAction);
      if (record(ack?.task).id === op.resourceID) { taskAuthority.set(record(ack?.task)); if (op.action === 'toggle') { form.setField('enabled', record(ack?.task).enabled === true); navigation.accept({ enabled: f.enabled() }); } }
    }
  }, recoverOperation, () => { void loadCalendarPreferences(); }, props.syncPendingDescription).catch(() => {});

  const finishAction = () => state.set('committed', false);
  async function saved(response: Row, deleted = false) {
    if (badEnvelope(response) || (!deleted && (!text(record(response.task).id) || record(response.task).id !== (taskID() || creationID))) || (deleted && (!Array.isArray(response.tasks) || list(response.tasks).some(i => i.id === taskID())))) throw new Error(t("sessions.scheduledTasks.editor.toast.saveFailed"));
    state.assertCurrent(); noteScheduledCatalogWrite(); if (!deleted) taskID.set(text(record(response.task).id));
    await state.acknowledge(response, deleted ? "sessions.scheduledTasks.dialog.toast.deleted" : "sessions.scheduledTasks.dialog.toast.saved", props.syncPendingDescription || `${t("mobile.tabs.scheduled")} · ${t("sessions.scheduledTasks.dialog.status.error")}`);
  }
  async function acceptAction(live: Row, action: 'run' | 'toggle', response: Row = { task: live }) {
    state.assertCurrent(); noteScheduledCatalogWrite(); taskAuthority.set(live);
    if (action === 'toggle') { form.setField('enabled', live.enabled === true); navigation.accept({ enabled: f.enabled() }); }
    await state.acknowledge(response, action === 'run' ? 'sessions.scheduledTasks.dialog.toast.started' : 'sessions.scheduledTasks.dialog.toast.saved', props.syncPendingDescription || t('sessions.scheduledTasks.dialog.status.error'));
  }

  async function recoverOperation(op: FeatureOperation) {
    const tasks = await readProjectTasks(); state.assertCurrent();
    if (op.action === 'delete') { requireTrue(!tasks.some(i => i.id === op.resourceID), 'chat.questionDelegate.uncertain'); await saved({ tasks }, true); return; }
    const live = tasks.find(i => i.id === op.resourceID), expected = record(op.body?.task);
    if (op.action === 'toggle') { requireTrue(live && live.enabled === expected.enabled, 'chat.questionDelegate.uncertain'); await acceptAction(live!, 'toggle'); return; }
    if (op.action === 'run') {
      const after = record(live?.state), before = record(op.body);
      requireTrue(live && typeof after.lastRunAt === 'number' && after.lastRunAt > Number(before.lastRunAt ?? 0), 'chat.questionDelegate.uncertain');
      const ok = await confirmChoice(t('chat.questionDelegate.refreshStatus'), `${t('chat.questionDelegate.uncertain')}\n${new Date(after.lastRunAt as number).toLocaleString()}`, t('gitView.common.done'));
      state.assertCurrent(); if (ok) await acceptAction(live!, 'run'); return;
    }
    requireTrue(live && matchesSubmitted(live, expected), 'chat.questionDelegate.uncertain');
    taskID.set(text(live?.id));
    await saved({ task: live });
  }

  async function readProjectTasks() {
    const body = await state.request(paths().collection);
    if (f.projectID()) return completeEditorRows(body, 'tasks');
    const root = record(body);
    const rows = root.tasks;
    requireTrue(!badEnvelope(root) && root.complete !== false && Array.isArray(rows) && rows.every(row => typeof record(row).projectId === 'string') && !(Array.isArray(root.failedProjectIds) && root.failedProjectIds.includes('')), 'chat.questionDelegate.uncertain');
    return completeEditorRows({ tasks: list(rows).filter(i => i.projectId === '').map(i => record(i.task)) }, 'tasks');
  }

  function buildSchedule() {
    requireTrue(f.timezone().trim(), "sessions.scheduledTasks.editor.validation.timezoneRequired");
    const common = { kind: f.kind(), timezone: f.timezone().trim() };
    if (f.kind() === "cron") {
      requireTrue(f.cron().trim(), "sessions.scheduledTasks.editor.validation.cronRequired");
      // The Host's cron-parser is authoritative, including ranges and named days.
      requireTrue(isValidCronExpression(f.cron()).valid, "sessions.scheduledTasks.editor.validation.cronInvalid");
      return { ...common, cron: f.cron().trim() };
    }
    if (f.kind() === "once") {
      requireTrue(/^\d{4}-\d{2}-\d{2}$/.test(f.date()), "sessions.scheduledTasks.editor.validation.dateFormat");
      requireTrue(timePattern.test(f.time()), "sessions.scheduledTasks.editor.validation.timeFormat");
      return { ...common, date: f.date(), time: f.time() };
    }
    requireTrue(f.times().length && !f.times().some(v => !timePattern.test(v)), "sessions.scheduledTasks.editor.validation.atLeastOneTime");
    requireTrue(f.kind() !== "weekly" || f.weekdays().length, "sessions.scheduledTasks.editor.validation.atLeastOneWeekday");
    return { ...common, times: unique(f.times()).sort(), ...(f.kind() === "weekly" ? { weekdays: unique(f.weekdays()).sort((a, b) => a - b) } : {}) };
  }

  async function save() {
    if (state.restoring()) return;
    if (state.uncertain()) { await state.perform(state.recover); return; }
    await state.perform(async () => {
      state.setCompletion(props.onDone);
      requireTrue(f.name().trim(), "sessions.scheduledTasks.editor.validation.taskNameRequired");
      requireTrue(f.source().trim(), 'sessions.scheduledTasks.script.editor.validation.sourceRequired');
      const value = { id: taskID() || creationID, name: f.name().trim(), enabled: f.enabled(), schedule: buildSchedule(), execution: { kind: 'script', source: f.source() } };
      const op: FeatureOperation = { action: 'save', method: taskID() ? 'PATCH' : f.projectID() ? 'PUT' : 'POST', path: taskID() ? patchPath() : paths().collection, resourceID: value.id, body: { ...(f.projectID() ? {} : { projectId: '' }), task: value } };
      await saved(await state.commitWrite(op, draft(), recoverOperation, op.body));
    });
  }

  async function remove() {
    if (state.restoring() || state.uncertain()) return;
    await state.perform(async () => {
      state.setCompletion(props.onDone);
      if (!(await confirmChoice(t("settings.common.actions.delete"), t("sessions.scheduledTasks.dialog.confirm.deleteTask", { taskName: f.name() }), t("settings.common.actions.delete"), 'delete', true))) return;
      state.assertCurrent();
      const expectedID = taskID(), path = paths().one;
      await saved(await state.commitWrite({ action: 'delete', method: 'DELETE', path, resourceID: expectedID }, draft(), recoverOperation), true);
    });
  }

  async function taskAction(action: 'run' | 'toggle') {
    if (disabled() || props.active === false || !taskID()) return;
    await state.perform(async () => {
      state.setCompletion(finishAction);
      const live = (await readProjectTasks()).find(i => i.id === taskID()); state.assertCurrent();
      requireTrue(live, 'sessions.scheduledTasks.dialog.empty.noTasks');
      requireTrue(action !== 'run' || (live!.enabled === true && record(live!.state).lastStatus !== 'running'), 'sessions.scheduledTasks.dialog.toast.runFailed');
      const op: FeatureOperation = { action, method: action === 'run' ? 'POST' : 'PATCH', path: action === 'run' ? paths().run : patchPath(), resourceID: taskID(), body: action === 'toggle' ? { task: { id: taskID(), enabled: !live!.enabled } } : { lastRunAt: record(live!.state).lastRunAt ?? 0 } };
      const res = await state.commitWrite(op, draft(), recoverOperation, action === 'toggle' ? op.body : undefined), updated = record(res.task);
      requireTrue(!badEnvelope(res) && updated.id === taskID() && (action !== 'run' || res.ok === true) && (action !== 'toggle' || updated.enabled === record(op.body?.task).enabled), 'sessions.scheduledTasks.dialog.toast.updateFailed');
      await acceptAction(updated, action, res);
    });
  }

  const taskMenuItems = (): NativeActionMenuItem[] => [
    { id: 'run', label: t('sessions.scheduledTasks.dialog.actions.runNow'), icon: 'play' },
    { id: 'history', label: t('sessions.scheduledTasks.workspace.views.history'), icon: 'history' },
    { id: 'toggle', label: t(taskAuthority().enabled ? 'sessions.scheduledTasks.dialog.actions.pause' : 'sessions.scheduledTasks.dialog.actions.resume'), icon: taskAuthority().enabled ? 'pause' : 'play' },
    { id: 'delete', label: t('sessions.scheduledTasks.dialog.actions.delete'), icon: 'delete-bin', role: 'destructive' },
  ];

  async function handleMenuAction(choice: string) {
    if (disabled() || props.active === false || !taskID() || !state.current()) return;
    if (choice === 'delete') await remove();
    if (choice === 'run' || choice === 'toggle') await taskAction(choice);
    if (choice === 'history') {
      const identity = { projectId: f.projectID(), taskId: taskID() };
      if (props.onOpenHistory) await navigation.cancel(() => props.onOpenHistory?.(identity));
      else { historyMounted.set(true); historyOpen.set(true); }
    }
  }

  const timeField = (testID: string, value: () => string, onChange: (v: string) => void) =>
    <TimeField testID={testID} class="flex-row items-center shrink min-w-0" style={{ ...nativeDensity().settings.control, paddingHorizontal: 0, gap: 0 }}
      disabled={disabled()} precision="minute" hourCycle={calendarPreferences().hourCycle} value={value()} onChange={e => onChange(e.value)}
      segmentClass={`items-center justify-center tabular-nums text-foreground focus:bg-accent focus:text-accent-foreground ${isDesktop() ? 'min-h-6 min-w-6 px-1 text-sm rounded-md' : 'min-h-9 min-w-9 text-sm rounded-lg'}`}
      separatorClass="text-sm text-foreground" accessibilityLabel={t('sessions.scheduledTasks.editor.time.label')} />;
  return <NavPage headerBackTitle="" overlayContent popOnBack={!navigation.blocked()} popOnSwipe={!navigation.blocked()} onBackPress={() => { if (isDesktop()) { void navigation.cancel(); } else { navigation.back(); } }}
    headerRight={<View class="flex-row items-center gap-1.5">
      <If when={!!taskID()}><NativeActionMenuButton testID="features-task-more" title={text(taskAuthority().name)} class={isDesktop() ? 'disabled:opacity-40' : navigationIconActionClass('group')} style={isDesktop() ? desktopIconButtonStyle('ghost', 'md') : undefined} hoverStyle={isDesktop() ? desktopIconButtonHoverStyle('ghost') : undefined} activeStyle={isDesktop() ? DESKTOP_BUTTON_ACTIVE_STYLE : undefined} disabled={disabled() || props.active === false} accessibilityLabel={t('sessions.scheduledTasks.dialog.actions.moreAria', { taskName: f.name() })} items={taskMenuItems()} onSelect={choice => { void handleMenuAction(choice); }}><Icon name="more" size={isDesktop() ? 16 : 20} /></NativeActionMenuButton></If>
      {editorSaveButton(state, { testID: 'features-task-save', saveLabel: 'sessions.scheduledTasks.editor.actions.save', onSave: () => { void save(); } })}
    </View>}
    title={t(props.item ? "sessions.scheduledTasks.editor.title.edit" : "sessions.scheduledTasks.editor.title.new")} class="flex-1" style={settingsCanvasStyle()} fadeColor={settingsPalette().canvas}>
    <Scroll testID="task-editor-scroll" class="flex-1" contentStyle={settingsPageContent()} keyboardShouldPersistTaps="handled" onScrollDragEnd={settingsPullToRefresh(() => { if (!disabled() && cal.error()) void loadCalendarPreferences(); })}>
      <If when={!!props.onOpenSession}>
        <ScheduleAssistantRequest item={props.item} disabled={disabled()} active={state.interactive() && !historyOpen()}
          submit={work => { void navigation.cancel(() => { void state.perform(work); }); }}
          onOpen={target => props.onOpenSession?.(target)} />
      </If>
      <SettingsGroup>
        <SettingsRow label={t('sessions.scheduledTasks.dialog.project.label')}><SettingsSelect label={t('sessions.scheduledTasks.dialog.project.label')} value={f.projectID()} searchable items={[{ value: '', title: t('sessions.scheduledTasks.script.scope.global') }, ...app.projects().map(p => ({ value: p.id, title: p.name }))]} disabled={disabled() || !!taskID()} onChange={v => {
          form.setField('projectID', v);
          if (f.source() === starter) { starter = newScriptTemplate(v, '', preferredModel, projectNameFor(v)); form.setField('source', starter); }
        }} /></SettingsRow>
        {textRow(t('sessions.scheduledTasks.editor.taskName.label'), f.name, disabled, v => form.setField('name', v), { testID: 'features-task-name', separated: true, placeholder: t('sessions.scheduledTasks.editor.taskName.placeholder') })}
      </SettingsGroup>
      <SettingsGroup>
        <SettingsRow label={t('sessions.scheduledTasks.editor.scheduleType.label')}><SettingsSelect testID="features-schedule-type" label={t('sessions.scheduledTasks.editor.scheduleType.label')} value={f.kind()} disabled={disabled()} items={scheduleKinds.map(v => ({ value: v, title: t(`sessions.scheduledTasks.editor.scheduleType.${v}`) }))} onChange={v => { form.setField('kind', v); if (v === 'cron' && !f.cron()) form.setField('cron', '0 * * * *'); }} /></SettingsRow>
        {textRow(t('sessions.scheduledTasks.editor.timezone.label'), f.timezone, disabled, v => form.setField('timezone', v), { testID: 'features-timezone', separated: true, raw: true })}
        <If when={f.kind() === "cron"}>
          {textRow(t('sessions.scheduledTasks.editor.cronExpression.label'), f.cron, disabled, v => form.setField('cron', v), { testID: 'features-cron', separated: true, raw: true, placeholder: t('sessions.scheduledTasks.editor.cronExpression.placeholder'), footer: <If when={cronValidation() !== null && !cronValidation()?.valid}><Text class="text-sm text-destructive">{t('sessions.scheduledTasks.editor.validation.cronInvalid')}</Text></If> })}
          <If when={formattedRuns().length > 0}><SettingsRow testID="features-cron-next-runs" label={t('sessions.scheduledTasks.editor.cronExpression.nextRuns')} separated><View class="min-w-0 items-end"><Each of={formattedRuns()}>{v => <View testID="features-cron-next-run"><SettingsValue numeric>{v()}</SettingsValue></View>}</Each></View></SettingsRow></If>
        </If>
        <If when={f.kind() === "once"}>
          <SettingsRow label={t('sessions.scheduledTasks.editor.date.label')} separated><DatePicker testID="features-date" value={f.date()} firstDayOfWeek={calendarPreferences().weekStartsOn} disabledMatcher={{ before: localEditorDate(today) }} disabled={disabled()} onChange={e => { if (typeof e.value === 'string' && e.value >= localEditorDate(today)) form.setField('date', e.value); }} popupClass={isDesktop() ? 'p-2.5' : 'rounded-2xl p-3'} popupStyle={isDesktop() ? desktopGlassPopoverStyle(16) : settingsCanvasStyle()} calendarClass="gap-2" headerClass={isDesktop() ? 'flex-row items-center justify-between h-8' : 'flex-row items-center justify-between min-h-11'} bodyClass="gap-1" rowClass="flex-row gap-1" itemClass={isDesktop() ? 'h-8 min-w-8 items-center justify-center rounded-md text-xs text-foreground selected:bg-accent hover:bg-accent disabled:opacity-40' : 'min-h-11 min-w-9 items-center justify-center rounded-lg text-foreground selected:bg-accent disabled:opacity-40'} trigger={<View class="flex-row items-center justify-end min-w-0" style={nativeDensity().settings.control}><SettingsValue numeric>{editorDateLabel(f.date(), activeLocale())}</SettingsValue><Icon name={isDesktop() ? 'arrow-down-s' : 'arrow-right-s'} size={14} color={settingsPalette().chevron} /></View>} accessibilityLabel={t('sessions.scheduledTasks.editor.date.label')} /></SettingsRow>
          <SettingsRow label={t('sessions.scheduledTasks.editor.time.label')} separated>{timeField('features-once-time', f.time, v => form.setField('time', v))}</SettingsRow>
        </If>
        <If when={f.kind() === "daily" || f.kind() === "weekly"}>
          <Each of={f.times().map((_, i) => i)}>{index => <SettingsRow separated label={index() === 0 ? t('sessions.scheduledTasks.editor.times.label') : undefined}>
            <View class="flex-row items-center justify-end min-w-0" style={nativeDensity().settings.rowValue}>
              {timeField('features-daily-time', () => f.times()[index()] || '', v => form.setField('times', f.times().map((cur, i) => i === index() ? v : cur)))}
              <Button testID="features-time-remove" class={isDesktop() ? 'size-7 rounded-md items-center justify-center hover:bg-accent active:bg-accent disabled:opacity-40' : navigationIconActionClass('group')} disabled={disabled()} accessibilityLabel={t('sessions.scheduledTasks.editor.times.removeAria')} onPress={() => form.setField('times', f.times().length === 1 ? ['09:00'] : f.times().filter((_, i) => i !== index()))}><Icon name="subtract" size={isDesktop() ? 14 : 16} /></Button>
            </View>
          </SettingsRow>}</Each>
          <SettingsRow separated><Button testID="features-time-add" class={settingsActionCompact} disabled={disabled()} onPress={() => form.setField('times', [...f.times(), '12:00'])}><Text class="text-sm font-medium text-foreground">{t('sessions.scheduledTasks.editor.times.add')}</Text></Button></SettingsRow>
        </If>
        <If when={f.kind() === "weekly"}><SettingsRow label={t('sessions.scheduledTasks.editor.weekdays.label')} layout="stacked" separated><View class="flex-row flex-wrap" style={nativeDensity().settings.rowValue}><Each of={weekdayItems()}>{item => { const sel = () => f.weekdays().includes(item().day); return <Button class={`${settingsActionCompact} flex-row gap-1`} selected={sel()} disabled={disabled()} onPress={() => form.setField('weekdays', sel() ? f.weekdays().filter(d => d !== item().day) : [...f.weekdays(), item().day])}><SettingsCheckMark selected={sel()} /><Text class="text-sm font-medium text-foreground">{item().title}</Text></Button>; }}</Each></View></SettingsRow></If>
      </SettingsGroup>
      <If when={f.kind() === 'cron'}><SettingsGroup label={t('sessions.scheduledTasks.editor.cronExpression.examples')}><Each of={CRON_EXAMPLES}>{(ex, i) => { const sel = () => f.cron().trim() === ex().expression; return <SettingsRow layout="flush" separated={i() > 0}><Button class={isDesktop() ? 'flex-row items-center hover:bg-accent active:bg-accent disabled:opacity-40' : 'flex-row items-center active:bg-accent disabled:opacity-40'} style={nativeDensity().settings.row} selected={sel()} disabled={disabled()} onPress={() => form.setField('cron', ex().expression)}><Text class="flex-1 min-w-0" style={{ ...settingsType('label'), color: settingsPalette().label, numberOfLines: 1, textOverflow: 'ellipsis' }}>{t(ex().labelKey as Key)}</Text><SettingsValue numeric shrink={false}>{ex().expression}</SettingsValue><SettingsCheckMark selected={sel()} /></Button></SettingsRow>; }}</Each></SettingsGroup></If>
      <View class="gap-3">
        <SettingsGroup label={t('sessions.scheduledTasks.script.editor.code.label')}>
          <ScheduleDependencyWarning dependencies={f.source() === record(taskAuthority().execution).source ? taskAuthority().missingDependencies : undefined} />
          <ScheduleCode source={f.source()} label={t('sessions.scheduledTasks.script.editor.code.label')} onChange={v => form.setField('source', v)} active={props.active !== false && !historyOpen()} disabled={disabled()} />
        </SettingsGroup>
        <ScheduleDryRun source={f.source()} name={f.name()} disabled={disabled()} request={state.request} current={state.current} active={props.active !== false && !historyOpen()} />
      </View>
      <SettingsGroup>
        <SettingsToggleRow label={t('sessions.scheduledTasks.editor.enabled.label')} checked={f.enabled()} disabled={disabled()} onChange={v => form.setField('enabled', v)} />
      </SettingsGroup>
      <If when={(!!taskID() || state.uncertain()) && !state.committed()}>
        <SettingsGroup testID="features-task-actions">
          <If when={state.uncertain()}><SettingsActionRow testID="features-uncertain-discard" label={t("filesView.unsaved.discard")} tone="destructive" disabled={state.busy()} onPress={() => { void state.discardUncertain(); }} /></If>
          <If when={!!taskID()}><SettingsActionRow testID="features-task-delete" label={t("settings.common.actions.delete")} tone="destructive" separated={state.uncertain()} disabled={state.busy() || state.uncertain()} onPress={() => { void remove(); }} /></If>
        </SettingsGroup>
      </If>
    </Scroll>
    <Feedback state={{ ...state, error: () => state.error() && (state.error().startsWith('HTTP ') ? t('sessions.scheduledTasks.editor.toast.saveFailed') : state.error()) }} />
    <SettingsErrorToast testID="features-calendar-error" title={cal.error()} />
    <SettingsErrorToast testID="features-cron-preview-error" title={cal.nextPreview()?.ok === false && t('native.feedback.operation')} description={t('sessions.scheduledTasks.editor.cronExpression.nextRuns')} />
    <NativeSheet open={historyOpen()} closeOnSwipe closeOnBackdropPress closeOnEscape detents={[.72, .98]} popupStyle={settingsCanvasStyle()} onOpenChange={event => historyOpen.set(event.open)} onClose={() => historyMounted.set(false)}><If when={historyMounted()}><FeaturesTaskHistory identity={{ projectId: f.projectID(), taskId: taskID() }} active={historyOpen() && props.active !== false} close={() => historyOpen.set(false)} onOpenSession={props.onOpenSession ? target => { historyOpen.set(false); void navigation.cancel(() => props.onOpenSession?.(target)); } : undefined} /></If></NativeSheet>
  </NavPage>;
}
