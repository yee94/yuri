import { cleanup, effect, host, lifecycle, openUrl, platform, Scroll, Text, untracked, View, type ScrollRef, type ViewRef } from 'nsh';
import { token } from './appearance-colors';
import { Button } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { pendingPasswordTarget, scanWelcomeConnection, welcomeSharedProps } from './connection-surface';
import { Icon } from './Icon';
import { t } from './i18n';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { connectErrorKey } from './mobile-init-model';
import { createWelcomeUiController, WelcomeOptionsSheet } from './mobile-welcome';
import { text, type Connection, type Row } from './model';
import { native } from './runtime';
import { app, loadConnections, switchConnection } from './state';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { confirmSettingsAction, createStore, SettingsActionButton, SettingsCodeEditor, SettingsConfirmButton, SettingsErrorToast, SettingsPageActions, SettingsFeedback, SettingsField, SettingsGroup, SettingsRow, SettingsSelect, SettingsSheetLoading, SettingsSpinner, SettingsTextInput, SettingsToggleRow, SettingsValue, settingsPageContent, settingsPageLifetime, settingsPalette, settingsWideSurface, type SettingsHostOperation, type SettingsOperation } from './settings-controls';
import { settingsObject } from './settings-protocol';
import { SettingsDefaults } from './settings-defaults';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { createSettingsTargetNavigation } from './settings-search-core';
import { settingsBasicFields, settingsBasicFieldVisible, settingsBasicTarget, settingsVoiceGroups } from './settings-basics-core';
import { SettingsTarget } from './settings-target';
import { SettingsPreferences } from './settings-preferences';
import { SettingsAbout } from './settings-about';
import { SettingsNotifications } from './notification-settings';
import { SettingsVoiceModels } from './settings-voice-models';
import { speechDefaults, type AsrProviderInfo } from '../ui/src/lib/voice/speechSettings';
import { SettingsSessionRetentionSection } from './settings-retention';
import type { RetentionController } from './settings-retention-controller';
import { SettingsVoiceTests } from './settings-voice-test';
import { createSettingsVoiceConfirmation } from './settings-voice-confirm';
import { createSettingsVoiceRecognitionAdapter } from './settings-voice-recognition';
import { publishNativeVoiceSettings } from './voice-settings';
import type { VoiceTestAsrAdapter, VoiceTestConfirmation, VoiceTestKind } from './settings-voice-test-core';
import { SettingsSessions } from './settings-sessions';
import { SettingsVoiceCatalog } from './settings-voice-catalog';
import { parseModelIdentifier } from '../ui/src/lib/modelIdentifier';
import { ModelPicker } from './model-picker';

const OPTION_LABELS: Record<string, Record<string, I18nKey>> = {
  sessionRetentionAction: { archive: 'settings.yuri.sessionRetention.action.archive', delete: 'settings.yuri.sessionRetention.action.delete' },
  followUpBehavior: { steer: 'settings.yuri.visual.option.followUpBehavior.steer.label', queue: 'settings.yuri.visual.option.followUpBehavior.queue.label' },
  chatRenderMode: { sorted: 'settings.yuri.visual.option.chatRenderMode.sorted.label', live: 'settings.yuri.visual.option.chatRenderMode.live.label' },
  timeFormatPreference: { auto: 'settings.yuri.visual.option.timeFormat.auto.label', '12h': 'settings.yuri.visual.option.timeFormat.12h.label', '24h': 'settings.yuri.visual.option.timeFormat.24h.label' },
  weekStartPreference: { auto: 'settings.yuri.visual.option.weekStart.auto.label', sunday: 'settings.yuri.visual.option.weekStart.sunday.label', monday: 'settings.yuri.visual.option.weekStart.monday.label' },
  ttsInputMode: { final: 'settings.voice.page.field.ttsInputModeFinal', sanitized: 'settings.voice.page.field.ttsInputModeSanitized', raw: 'settings.voice.page.field.ttsInputModeRaw', summarized: 'settings.voice.page.field.ttsInputModeSummarized' },
};

function optionTitle(key: string, value: string) {
  if (key === 'responseStylePreset') return t(`settings.behavior.page.responseStyle.option.${value}` as I18nKey);
  if (key === 'sttProvider' || key === 'voiceProvider') {
    if (value === 'volcengine') return t('settings.voice.volcengine.name');
    if (value === 'openai-compatible') return t(key === 'sttProvider' ? 'settings.voice.page.provider.server' : 'settings.voice.page.provider.custom');
    if (['local', 'browser', 'say'].includes(value)) return t(`settings.voice.page.provider.${value}` as I18nKey);
  }
  const label = OPTION_LABELS[key]?.[value];
  return label ? t(label) : value === 'openai' ? 'OpenAI' : value;
}

function SettingsConnections(props: SettingsCallbacks & { state: ReturnType<typeof settingsPageLifetime>; active: () => boolean; target?: string; onReveal: (node: ViewRef) => void }) {
  const { state } = props, controller = createWelcomeUiController();
  const [s, setS] = createStore({ switchingId: null as string | null, failure: null as { id: string; message: string } | null, scanError: null as string | null, scanChallenge: null as ReturnType<typeof pendingPasswordTarget>, sheetPresent: false });
  const pending = () => { const c = s.scanChallenge(); return c && c === pendingPasswordTarget() ? welcomeSharedProps.pendingConnection() : null; };
  const scanSupported = () => welcomeSharedProps.canScanQr?.() === true;
  let alive = true;
  const active = () => alive && props.active();
  const disabled = () => !active() || !state.current() || state.busy() || !!s.switchingId() || welcomeSharedProps.isBusy() || controller.isScanning() || !!controller.panel() || !!pending() || s.sheetPresent();
  cleanup(() => { alive = false; if (pending()) welcomeSharedProps.onCancelPending(); });

  async function selectConnection(connection: Connection) {
    const { id } = connection;
    if (disabled() || app.connection()?.id === id || !app.connections().some(saved => saved.id === id)) return;
    setS({ switchingId: id, failure: null, scanError: null });
    try { await switchConnection(id); }
    catch (error) { if (!active()) return; if (app.connection()?.id !== id) { setS('failure', { id, message: t(connectErrorKey(error)) }); return; } }
    finally { if (alive) setS('switchingId', null); }
    // Home owns recovery once the native selection commits.
    if (active() && app.connection()?.id === id) props.onBack();
  }
  async function scan() {
    if (disabled() || !scanSupported()) return;
    setS({ failure: null, scanError: null }); controller.isScanning.set(true);
    try { await scanWelcomeConnection(); if (active()) { setS('scanChallenge', pendingPasswordTarget()); if (!pending()) setS('scanError', welcomeSharedProps.error()); } }
    finally { if (alive) controller.isScanning.set(false); }
  }
  function openLink() {
    if (disabled()) return;
    setS({ failure: null, scanError: null }); controller.pairingLink.set(''); controller.pasteError.set(''); welcomeSharedProps.setError(null); controller.panel.set('more');
  }
  const removeConnection = (id: string, label: string) => state.perform(async op => {
    if (!(await confirmSettingsAction({ title: t('mobile.instances.confirmDeleteAria', { label }), cancelLabel: t('mobile.instances.cancelEdit'), confirmLabel: t('mobile.instances.delete'), confirmId: 'delete', current: op.current }))) return;
    await native('connection.remove', { id });
    if (op.current()) await loadConnections();
  });

  const isDesktop = () => platform?.desktop === true;
  const isCompactSurface = () => isDesktop() || settingsWideSurface();
  const rowAction = () => isCompactSurface()
    ? 'size-7 shrink-0 items-center justify-center rounded-md hover:bg-accent active:bg-accent disabled:opacity-40'
    : 'size-9 shrink-0 items-center justify-center rounded-full active:bg-accent disabled:opacity-40';
  return <>
    <SettingsErrorToast testID="settings-instances-error" title={s.failure()?.message || s.scanError()} />
    <SettingsTarget id="instances.manage" target={props.target} onReveal={props.onReveal}><SettingsGroup>
      <If when={state.ready() && !app.connections().length}><SettingsRow layout="stacked"><Text class="text-center text-xs" style={{ color: token('muted-foreground') }}>{t('mobile.connect.saved.empty')}</Text></SettingsRow></If>
      <Each of={app.connections()} key={c => c.id}>{(c, index) => {
        const selected = () => app.connection()?.id === c().id, connecting = () => s.switchingId() === c().id, connected = () => selected() && app.online();
        const status = () => t(connecting() ? 'mobile.connect.connecting' : connected() ? 'mobile.instances.status.connected' : 'mobile.instances.status.saved');
        return <SettingsRow testID={`connection-row-${c().id}`} separated={index() > 0}>
          <Button testID={`connection-switch-${c().id}`} hoverStyle={{ backgroundColor: token('accent') }} class={isCompactSurface() ? 'flex-1 min-w-0 h-9 px-2 flex-row items-center gap-2.5 rounded-md' : 'flex-1 min-w-0 min-h-11 flex-row items-center gap-3 rounded-xl'} activeStyle={{ backgroundColor: token('accent') }} disabled={disabled() || selected()} accessibilityLabel={t('desktopHostSwitcher.actions.switchToAria', { instance: c().label })} accessibilityDescription={status()} onPress={() => { void selectConnection(c()); }}>
            <View class={isCompactSurface() ? 'size-7 shrink-0 items-center justify-center rounded-md' : 'size-9 shrink-0 items-center justify-center rounded-xl'} style={{ backgroundColor: token('accent') }}><Icon name="server" size={isCompactSurface() ? 15 : 18} /></View>
            <View class="flex-1 min-w-0">
              <Text style={{ color: token('foreground'), ...nativeChatTextStyle('uiLabel'), numberOfLines: 1 }}>{c().label}</Text>
              <Text style={{ fontSize: 12, lineHeight: 16, color: token(connected() && !connecting() ? 'success' : 'muted-foreground') }}>{status()}</Text>
            </View>
          </Button>
          <View class="flex-row shrink-0 items-center gap-0.5">
            <If when={connecting()} else={() => <If when={!!props.onEditConnection}><Button testID={`connection-edit-${c().id}`} class={rowAction()} disabled={disabled()} accessibilityLabel={t('mobile.instances.edit')} onPress={() => props.onEditConnection?.(c().id)}><Icon name="edit" size={isCompactSurface() ? 15 : 18} color={token('muted-foreground')} /></Button></If>}>
              <View class={rowAction()}><SettingsSpinner active={active()} size={isCompactSurface() ? 15 : 18} color={token('muted-foreground')} /></View>
            </If>
            <Button testID={`connection-delete-${c().id}`} class={rowAction()} disabled={disabled()} accessibilityLabel={t('mobile.instances.deleteAria', { label: c().label })} onPress={() => { const { id, label } = c(); void removeConnection(id, label); }}><Icon name="delete-bin" size={isCompactSurface() ? 15 : 18} color={token('muted-foreground')} /></Button>
          </View>
        </SettingsRow>;
      }}</Each>
    </SettingsGroup></SettingsTarget>
    <SettingsTarget id="instances.add" target={props.target} onReveal={props.onReveal}><SettingsGroup label={t('mobile.instances.addTitle')}>
      <SettingsRow layout="stacked"><View class={isCompactSurface() ? 'flex-row flex-wrap items-center gap-2' : 'gap-3'}>
        <If when={scanSupported()}><SettingsActionButton testID="settings-instances-scan" disabled={disabled()} icon="scan-2" spinning={controller.isScanning()} active={active()} label={t(controller.isScanning() && welcomeSharedProps.isBusy() ? 'mobile.connect.connecting' : 'mobile.connect.scanQr')} onPress={() => { void scan(); }} /></If>
        <SettingsActionButton testID="settings-instances-use-link" disabled={disabled()} label={t('mobile.connect.link.useLink')} onPress={openLink} />
      </View></SettingsRow>
    </SettingsGroup></SettingsTarget>
    <WelcomeOptionsSheet {...welcomeSharedProps} controller={controller} active={active} pendingConnection={pending} onPresenceChange={present => setS('sheetPresent', present)} />
  </>;
}

export function SettingsBasics(props: SettingsCallbacks & SettingsRoute & { directory?: string; active?: boolean; retention?: RetentionController; operationToken?: SettingsHostOperation | null }) {
  if (props.page === 'appearance' || props.page === 'chat') return <SettingsPreferences {...props} />;
  if (props.page === 'about') return <SettingsAbout target={props.target} active={props.active} />;
  if (props.page === 'notifications') return <SettingsNotifications target={props.target} active={props.active} />;
  const pageActive = () => props.active !== false && lifecycle() === 'active';
  const state = settingsPageLifetime(pageActive, () => props.operationToken);
  const [s, setS] = createStore({ data: {} as Row, changes: {} as Row, prompt: '', initialPrompt: '', behaviorReadback: null as Row | null, voiceRevision: 0, voiceTestVersion: 0, recognitionReady: false, recognitionError: false, recognitionAttempt: 0, sttProviders: [] as readonly AsrProviderInfo[] });
  let scroll!: ScrollRef;
  const navigation = createSettingsTargetNavigation(() => scroll, state.current, () => state.operation()?.current ?? (() => false), androidNavigationHeaderTopInset);
  const reveal = (node: ViewRef) => { void navigation.reveal(node); };
  const fieldsDisabled = () => state.busy() || s.behaviorReadback() !== null;
  const pageFields = settingsBasicFields(props.page);
  const supported = ['instances', 'assistants', 'summary-ai'].includes(props.page) || !!pageFields.length;
  const voiceCurrent = () => props.page === 'voice' && props.active === true && lifecycle() === 'active' && state.current();
  const catalogProvider = () => props.target === 'voice.sayVoice' ? 'say' : props.target === 'voice.browserVoice' ? 'browser' : s.data().voiceProvider ?? speechDefaults.voiceProvider;
  const catalogVoiceKey = () => catalogProvider() === 'say' ? 'sayVoice' : 'browserVoice';
  const initialOp = state.operation();
  const voice = props.page === 'voice' ? createSettingsVoiceConfirmation({
    send: initialOp?.request ?? (async () => { throw new Error('settings_operation_stale'); }), current: initialOp?.current ?? (() => false), active: voiceCurrent,
    changed: v => { setS({ data: v.data, changes: v.changes, voiceRevision: v.draftRevision, ...(v.sttProviders ? { sttProviders: v.sttProviders } : {}) }); state.ready.set(v.ready); },
    onConfirmed: raw => { const op = state.operation(); if (op?.scope && op.current()) publishNativeVoiceSettings(op.scope, raw); },
    invalidField: key => { const f = pageFields.find(item => item.key === key)!; return `${t(f.title)}: ${f.min ?? 0}–${f.max ?? '∞'}`; },
  }) : null;

  type RecognitionAdapter = Awaited<ReturnType<typeof createSettingsVoiceRecognitionAdapter>>;
  let recognition: RecognitionAdapter | null = null, recognitionGen = 0, recognitionCleanup: Promise<void> = Promise.resolve();
  const retiredRecognition = new Set<RecognitionAdapter>(), testerFlights = new Set<Promise<unknown>>(), failedTesterCleanup = new Map<string, () => Promise<unknown>>();
  async function testerSettled() {
    // Cleanup can enqueue release after stop/late prepare. Drain that existing
    // work before installing another capability owner; no new timer or request.
    do { await Promise.allSettled([...testerFlights]); await Promise.resolve(); } while (testerFlights.size);
    if (failedTesterCleanup.size) throw new Error('voice-test-cleanup-failed');
  }
  const testerCall = (op: SettingsOperation | null) => (name: string, input: Record<string, unknown>) => {
    const isCleanup = name === 'speech.stop' || name === 'speech.release';
    if (!isCleanup && !op?.current()) return Promise.reject(new Error('settings_operation_stale'));
    const key = isCleanup ? JSON.stringify([name, input.owner, input.revision]) : '';
    const payload = !isCleanup && platform.desktop && op?.scope ? { ...input, expectedHost: op.scope } : input;
    const flight = native(name, payload);
    testerFlights.add(flight);
    void flight.then(() => { testerFlights.delete(flight); if (isCleanup) failedTesterCleanup.delete(key); }, () => { testerFlights.delete(flight); if (isCleanup) failedTesterCleanup.set(key, () => testerCall(op)(name, input)); });
    return flight;
  };
  async function retryRecognition() {
    const op = state.operation();
    if (!op?.current()) return;
    try { await Promise.all([...failedTesterCleanup.values()].map(fn => fn())); if (op.current()) setS('recognitionAttempt', s.recognitionAttempt() + 1); }
    catch { if (op.current()) setS('recognitionError', true); }
  }
  const retireRecognition = (previous: RecognitionAdapter | null) => {
    if (previous) retiredRecognition.add(previous);
    recognitionCleanup = recognitionCleanup.catch(() => {}).then(async () => { for (const a of [...retiredRecognition]) { await a.dispose(); retiredRecognition.delete(a); } });
    return recognitionCleanup;
  };
  const update = (key: string, value: unknown) => {
    if (!state.operation()?.current() || s.behaviorReadback()) return;
    if (voice) { voice.update(key, value); return; }
    setS({ data: { ...s.data(), [key]: value }, changes: { ...s.changes(), [key]: value } });
  };
  const readBehaviorPrompt = async (op: SettingsOperation) => {
    const doc = settingsObject(await op.request('/api/behavior/agents-md'));
    if (typeof doc.content !== 'string') throw new Error(t('settings.behavior.page.toast.saveFailed'));
    return doc.content;
  };
  const load = (captured = state.operation()) => state.perform(async op => {
    if (voice) { await voice.load(); return; }
    if (props.page === 'instances') await loadConnections();
    else if (props.page === 'assistants' || props.page === 'summary-ai') { /* These pages own their loading or navigation. */ }
    else if (supported) {
      const result = settingsObject(await op.request(props.page === 'voice' ? '/api/voice/settings' : '/api/config/settings'));
      if (!op.current()) return;
      setS('data', { ...Object.fromEntries(pageFields.filter(f => f.kind !== 'secret' && f.key in result).map(f => [f.key, result[f.key]])), ...s.changes() });
      if (props.page === 'behavior') {
        const content = await readBehaviorPrompt(op);
        if (!op.current()) return;
        if (!('globalBehaviorPrompt' in s.changes())) setS({ ...(s.prompt() === s.initialPrompt() ? { prompt: content } : {}), initialPrompt: content });
      }
    }
    if (op.current()) state.ready.set(true);
  }, captured);

  state.observeOperation(next => {
    voice?.replaceLane(next ? { send: next.request, current: next.current } : null);
    setS('voiceTestVersion', s.voiceTestVersion() + 1);
    if (!voice && next?.current()) void load(next);
  });
  if (!voice) void load();
  if (voice) {
    let loadedOp: SettingsOperation | null = null;
    effect(() => { const op = state.operation(), active = voiceCurrent(); untracked(() => { voice.activate(active); if (active && (op !== loadedOp || !state.ready())) { loadedOp = op; void load(op); } }); });
    effect(() => {
      const op = state.operation(), active = voiceCurrent() && state.ready(); s.recognitionAttempt();
      untracked(() => {
        const gen = ++recognitionGen, prev = recognition;
        recognition = null; setS({ recognitionReady: false, recognitionError: false });
        // The controller owns its session cancellation as well. Capability
        // acquisition and subscriptions are separately scoped to the real page.
        void (async () => {
          try {
            try { await retireRecognition(prev); await testerSettled(); } catch { if (gen === recognitionGen && op?.current()) setS('recognitionError', true); return; }
            if (!active || !op?.current() || gen !== recognitionGen) return;
            const acquired = await createSettingsVoiceRecognitionAdapter({ call: native, expectedHost: op.scope, on: (n, cb) => host.on(n, cb), current: () => gen === recognitionGen && op.current(), invalidated: () => { if (gen === recognitionGen && op.current()) setS('voiceTestVersion', s.voiceTestVersion() + 1); } });
            if (gen !== recognitionGen || !op.current()) { await retireRecognition(acquired); return; }
            recognition = acquired; setS({ recognitionReady: true, voiceTestVersion: s.voiceTestVersion() + 1 });
          } catch { if (gen === recognitionGen && op?.current()) setS('recognitionError', true); }
        })();
      });
    });
    cleanup(() => { recognitionGen++; voice.dispose(); const prev = recognition; recognition = null; void retireRecognition(prev).catch(() => {}); });
  }
  async function confirmVoice(kind: VoiceTestKind, captured = state.operation()): Promise<VoiceTestConfirmation | null> {
    let receipt: VoiceTestConfirmation | null = null;
    if (!voice || !captured?.scope || !captured.current() || !voiceCurrent()) return null;
    await state.perform(async op => {
      try { receipt = await voice.confirm(kind); } catch { throw new Error(t('settings.voice.volcengine.saveFailed')); }
      if (receipt && op.current()) state.notice.set(t('filesView.editor.saved'));
    }, captured);
    return captured.current() ? receipt : null;
  }
  async function confirmBehavior(expected: Row, op: SettingsOperation) {
    let settings: Row, content: string | undefined;
    try {
      settings = settingsObject(await op.request('/api/config/settings'));
      if (Object.entries(expected).some(([k, v]) => settings[k] !== v)) throw new Error();
      if ('globalBehaviorPrompt' in expected) { content = await readBehaviorPrompt(op); if (content !== expected.globalBehaviorPrompt) throw new Error(); }
    } catch { throw new Error(t('settings.behavior.page.toast.saveFailed')); }
    if (!op.current()) return;
    setS({ ...(content !== undefined ? { prompt: content, initialPrompt: content } : {}), data: Object.fromEntries(pageFields.filter(f => f.key in settings).map(f => [f.key, settings[f.key]])), behaviorReadback: null, changes: {} });
    state.notice.set(t('settings.behavior.page.toast.saved'));
  }
  async function save() {
    if (voice) { await confirmVoice('tts'); return; }
    await state.perform(async op => {
      const expected = s.behaviorReadback();
      if (expected) { await confirmBehavior(expected, op); return; }
      const snapshot = { ...s.changes() };
      for (const f of pageFields) if (f.kind === 'number' && f.key in snapshot) {
        const v = Number(snapshot[f.key]);
        if (snapshot[f.key] === '' || !Number.isFinite(v) || v < (f.min ?? 0) || v > (f.max ?? Infinity)) throw new Error(`${t(f.title)}: ${f.min ?? 0}–${f.max ?? '∞'}`);
        snapshot[f.key] = f.max ? Math.round(v) : v;
      }
      if (pageFields.some(f => f.local && f.key in snapshot)) throw new Error(t('settings.view.unavailable.description'));
      // The Host setting sanitizer omits custom instructions over this limit.
      if (props.page === 'behavior' && typeof snapshot.responseStyleCustomInstructions === 'string' && snapshot.responseStyleCustomInstructions.length > 200_000) throw new Error(t('settings.behavior.page.toast.saveFailed'));
      if (props.page === 'behavior' && s.prompt() !== s.initialPrompt()) {
        const content = s.prompt() && !s.prompt().endsWith('\n') ? s.prompt() + '\n' : s.prompt();
        await op.transaction('/api/behavior/agents-md', 'PUT', { content });
        // This document is already committed even if the settings write below fails.
        setS({ initialPrompt: s.prompt(), changes: { ...s.changes(), globalBehaviorPrompt: content } });
        snapshot.globalBehaviorPrompt = content;
      }
      if (Object.keys(snapshot).length) await op.transaction('/api/config/settings', 'PUT', snapshot);
      if (!op.current()) return;
      if (props.page === 'behavior') { if (!Object.keys(snapshot).length) return; setS('behaviorReadback', snapshot); await confirmBehavior(snapshot, op); return; }
      const nextData = { ...s.data() };
      for (const f of pageFields) if (f.kind === 'secret') nextData[f.key] = '';
      setS({ data: nextData, changes: {}, initialPrompt: s.prompt() });
      state.notice.set(t('filesView.editor.saved'));
    });
  }

  const visibleFields = (defs: ReturnType<typeof settingsBasicFields>) => defs.filter(f => !f.managed && settingsBasicFieldVisible(f, s.data()));
  const fields = (defs: ReturnType<typeof settingsBasicFields>) => <Each of={visibleFields(defs)} key={f => f.key}>{(f, i) => {
    const isCustomResponse = () => f().key === 'responseStyleCustomInstructions';
    const label = () => isCustomResponse() ? t('settings.behavior.page.responseStyle.option.custom') : t(f().label ?? f().title);
    const fieldAX = () => t(f().title), stacked = () => f().kind === 'multiline', desc = () => f().local ? t('settings.view.unavailable.description') : undefined;
    return <SettingsTarget id={settingsBasicTarget(props.page, f())} target={props.target} onReveal={reveal}>
      <If when={f().kind === 'boolean'}><SettingsToggleRow testID={`settings-basics-${f().key}`} label={label()} accessibilityLabel={fieldAX()} checked={s.data()[f().key] === true} separated={i() > 0} disabled={fieldsDisabled()} onChange={next => update(f().key, next)} /></If>
      <If when={f().kind !== 'boolean'}><SettingsRow label={label()} separated={i() > 0} layout={stacked() ? 'stacked' : 'inline'} description={desc()}>
        <If when={!f().local && f().kind === 'model'}>
          <ModelPicker
            testID={`settings-basics-${f().key}`}
            value={(() => { const p = parseModelIdentifier(text(s.data()[f().key])); return { providerID: p?.providerId || '', modelID: p?.modelId || '', ...(p?.variant ? { variant: p.variant } : {}) }; })()}
            directory={props.directory}
            current={state.current}
            request={(...args) => { const lane = state.operation(); return lane?.current() ? lane.request(...args) : Promise.reject(new Error('Runtime changed')); }}
            disabled={fieldsDisabled()}
            allowClear
            accessibilityLabel={fieldAX()}
            onChange={next => update(f().key, next.providerID && next.modelID ? `${next.providerID}/${next.modelID}${next.variant ? `#${next.variant}` : ''}` : '')}
          />
        </If>
        <If when={!f().local && f().kind !== 'model' && !!f().options}><SettingsSelect testID={`settings-basics-${f().key}`} label={fieldAX()} value={text(s.data()[f().key])} disabled={fieldsDisabled()} searchable items={(() => {
          const base = [...(f().options ?? [])];
          if (f().key === 'sttProvider') {
            const pluginProviders = s.sttProviders().filter(p => p.source === 'plugin');
            for (const p of pluginProviders) {
              if (!base.includes(p.id)) base.push(p.id);
            }
            const active = text(s.data()[f().key]);
            if (active && !base.includes(active)) base.push(active);
            return base.map(v => {
              const plugin = pluginProviders.find(p => p.id === v);
              if (plugin) {
                const unavailable = !plugin.available;
                return {
                  value: v,
                  title: unavailable ? `${plugin.name} (${t('common.unavailable')})` : plugin.name,
                  ...(unavailable && active !== v ? { disabled: true } : {}),
                };
              }
              return { value: v, title: optionTitle(f().key, v) };
            });
          }
          return base.map(v => ({ value: v, title: optionTitle(f().key, v) }));
        })()} onChange={next => update(f().key, next)} /></If>
        <If when={!f().local && f().kind !== 'model' && !f().options && !(stacked() && props.page === 'behavior')}><SettingsTextInput testID={`settings-basics-${f().key}`} accessibilityLabel={fieldAX()} value={s.data()[f().key] === undefined ? '' : String(s.data()[f().key])} multiline={stacked()} keyboardType={f().kind === 'number' ? 'decimal-pad' : undefined} masked={f().kind === 'secret'} accessibilityDescription={desc()} autoCapitalize="none" autoCorrect={false} disabled={fieldsDisabled()} onChange={next => update(f().key, next)} /></If>
        <If when={!f().local && f().kind !== 'model' && !f().options && stacked() && props.page === 'behavior'}><View class="w-full" style={{ paddingTop: 4 }}><SettingsCodeEditor testID={`settings-basics-${f().key}`} accessibilityLabel={fieldAX()} placeholder={isCustomResponse() ? t('settings.behavior.page.responseStyle.customPlaceholder') : undefined} value={s.data()[f().key] === undefined ? '' : String(s.data()[f().key])} language="markdown" variant="inset" minRows={4} maxRows={9} maxHeight={200} disabled={fieldsDisabled()} onChange={next => update(f().key, next)} /></View></If>
      </SettingsRow></If>
    </SettingsTarget>;
  }}</Each>;

  const reloadAsrPlugins = async () => {
    const op = state.operation();
    if (!voice || !op?.current()) return;
    await state.perform(async activeOp => {
      try { await activeOp.request('/api/voice/asr-plugins/reload', 'POST', {}); } catch { /* older host */ }
      if (activeOp.current()) await voice.load();
    }, op);
  };
  const pluginAsrNotices = () => {
    const activeStt = text(s.data().sttProvider ?? speechDefaults.sttProvider);
    const plugins = s.sttProviders().filter(p => p.source === 'plugin');
    const out: Array<{ id: string; name: string; reason: string; installUrl?: string; selected: boolean }> = [];
    const seen = new Set<string>();
    if (activeStt.startsWith('plugin:')) {
      const currentPlugin = plugins.find(p => p.id === activeStt);
      if (!currentPlugin) {
        seen.add(activeStt);
        out.push({ id: activeStt, name: activeStt, reason: t('common.unavailable'), selected: true });
      } else if (!currentPlugin.available || !currentPlugin.configured) {
        seen.add(currentPlugin.id);
        out.push({
          id: currentPlugin.id,
          name: currentPlugin.name,
          reason: currentPlugin.reason || t('common.unavailable'),
          installUrl: currentPlugin.installUrl,
          selected: true,
        });
      }
    }
    for (const p of plugins) {
      if (seen.has(p.id) || p.available) continue;
      seen.add(p.id);
      out.push({
        id: p.id,
        name: p.name,
        reason: p.reason || t('common.unavailable'),
        installUrl: p.installUrl,
        selected: false,
      });
    }
    return out;
  };
  const isDesktop = () => platform?.desktop === true;
  const isCompactSurface = () => isDesktop() || settingsWideSurface();
  const basicsDirty = () =>
    Object.keys(s.changes()).length > 0 ||
    (props.page === 'behavior' && s.prompt() !== s.initialPrompt()) ||
    s.behaviorReadback() !== null;
  return <View class="flex-1"><Scroll testID="settings-basics-scroll" ref={scroll} onScroll={navigation.onScroll} class="flex-1" contentStyle={settingsPageContent()}>
    <If when={state.ready() && pageFields.length > 0 && (!isCompactSurface() || basicsDirty())}><SettingsPageActions register={props.registerHeader}>
      <SettingsConfirmButton inNavigationBar={!!props.registerHeader} testID={s.behaviorReadback() ? 'settings-behavior-retry' : 'settings-basics-save'} icon={s.behaviorReadback() ? 'refresh' : 'check'} disabled={state.busy() || (isCompactSurface() && !basicsDirty())} onPress={() => { void save(); }} label={t(s.behaviorReadback() ? 'settings.voice.volcengine.retry' : 'settings.plugins.page.action.save')} />
    </SettingsPageActions></If>
    <If when={!!state.error() || !!state.notice()}><SettingsFeedback state={state} /></If>
    <If when={props.page === 'sessions' || props.page === 'summary-ai'}><SettingsDefaults {...props} onReveal={reveal} /></If>
    <If when={props.page === 'sessions'}><SettingsSessions operation={state.operation} active={pageActive} target={props.target} onReveal={reveal} /></If>
    <If when={props.page === 'sessions' && !!props.retention}><SettingsSessionRetentionSection controller={props.retention!} active={props.active === true} target={props.target} onReveal={reveal} /></If>
    <If when={props.page === 'instances'}><SettingsConnections {...props} state={state} active={pageActive} onReveal={reveal} /></If>
    <If when={props.page === 'assistants'}><SettingsField layout="stacked"><SettingsActionButton label={t('mobile.tabs.assistant')} onPress={() => props.onAssistants?.()} /></SettingsField></If>
    <If when={props.page === 'behavior' && state.ready()}>
      <SettingsTarget id="behavior.system-prompt" target={props.target} onReveal={reveal}><SettingsGroup label={t('settings.behavior.page.section.systemPrompt')}>
        <SettingsRow label="~/.config/opencode/AGENTS.md"><SettingsValue>Markdown</SettingsValue></SettingsRow>
        <SettingsRow separated layout="flush"><SettingsCodeEditor testID="settings-behavior-prompt" accessibilityLabel={t('settings.behavior.page.section.systemPrompt')} placeholder={t('settings.behavior.page.field.systemPromptPlaceholder')} language="markdown" variant="flush" minRows={8} maxRows={16} maxHeight={340} value={s.prompt()} disabled={fieldsDisabled()} onChange={next => { if (!fieldsDisabled()) setS('prompt', next); }} /></SettingsRow>
      </SettingsGroup></SettingsTarget>
      <SettingsGroup label={t('settings.behavior.page.section.responseStyle')}>{fields(pageFields)}</SettingsGroup>
      <SettingsGroup label={t('settings.nsh.behavior.advancedPrompts')}>
        <SettingsRow testID="settings-behavior-magic-prompts" label={t('settings.page.magicPrompts.title')} onLabelPress={() => props.onOpen({ page: 'magic-prompts' })}>
          <Icon name="arrow-right-s" size={16} color={settingsPalette().chevron} />
        </SettingsRow>
      </SettingsGroup>
    </If>
    <If when={props.page === 'sessions' && state.ready()}><SettingsGroup label={t('settings.yuri.defaults.title')}>{fields(pageFields)}</SettingsGroup></If>
    <If when={props.page === 'voice' && state.ready()}>
      <Each of={settingsVoiceGroups} key={g => g.label}>{g => <If when={visibleFields(g().fields).length > 0}><SettingsGroup label={t(g().label)}>{fields(g().fields)}</SettingsGroup></If>}</Each>
      <If when={pluginAsrNotices().length > 0}>
        <SettingsGroup>
          <Each of={pluginAsrNotices()} key={item => item.id}>{(item, idx) => (
            <SettingsRow
              separated={idx() > 0}
              layout={isDesktop() ? undefined : 'stacked'}
              label={item().name}
              description={item().reason}
              footer={item().selected ? <Text testID={`settings-voice-plugin-error-${item().id}`} class={isDesktop() ? 'text-xs text-destructive' : 'text-sm text-destructive'}>{item().reason}</Text> : undefined}
            >
              <View class={isDesktop() ? 'flex-row items-center gap-2 shrink-0' : 'flex-row flex-wrap items-center gap-2'}>
                <If when={!!item().installUrl}>
                  <SettingsActionButton
                    compact
                    icon="external-link"
                    testID={`settings-voice-plugin-install-${item().id}`}
                    label={t('pwa.installPrompt.action')}
                    onPress={() => {
                      const url = item().installUrl;
                      if (url && typeof openUrl === 'function') void openUrl(url).catch(() => {});
                    }}
                  />
                </If>
                <SettingsActionButton
                  compact
                  icon="refresh"
                  testID={`settings-voice-plugin-refresh-${item().id}`}
                  disabled={state.busy()}
                  label={t('chat.questionDelegate.refreshStatus')}
                  onPress={() => { void reloadAsrPlugins(); }}
                />
              </View>
            </SettingsRow>
          )}</Each>
        </SettingsGroup>
      </If>
      <If when={(s.data().sttProvider ?? speechDefaults.sttProvider) === 'local' || props.target === 'voice.sttLocalModel'}>
        <SettingsVoiceModels stt={(s.data().sttProvider ?? speechDefaults.sttProvider) === 'local' || props.target === 'voice.sttLocalModel'} tts={false} selectedModel={text(s.data().sttLocalModel) || speechDefaults.sttLocalModel} voice={0} disabled={state.busy()} active={props.active} current={state.current} target={props.target} onReveal={reveal} onSelect={v => update('sttLocalModel', v)} onVoice={() => {}} />
      </If>
      <SettingsTarget id={`voice.${catalogVoiceKey()}`} target={props.target} onReveal={reveal}>
        <SettingsVoiceCatalog provider={catalogProvider} value={() => text(s.data()[catalogVoiceKey()])} active={voiceCurrent} operation={state.operation} disabled={state.busy} onChange={update} />
      </SettingsTarget>
      <If when={s.recognitionError()}><SettingsField label={t('settings.voice.volcengine.asrTest')}><SettingsActionButton testID="settings-voice-recognition-retry" disabled={!voiceCurrent()} label={t('settings.voice.volcengine.retry')} onPress={() => { void retryRecognition(); }} /></SettingsField></If>
      <Each of={[s.voiceTestVersion()]} key={version => version}>{() => {
        const op = state.operation(), adapter: VoiceTestAsrAdapter | null = recognition;
        const current = () => !!op?.scope && op.current() && voiceCurrent();
        return <SettingsVoiceTests tts asr active={props.active === true} current={current} disabled={state.busy() || !s.recognitionReady()} dirty={Object.keys(s.changes()).length > 0} draftRevision={s.voiceRevision()} confirm={kind => confirmVoice(kind, op)} asrAdapter={adapter} call={testerCall(op)} />;
      }}</Each>
    </If>
    <If when={!supported}><SettingsField label={t('settings.view.unavailable.title')} description={t('settings.view.unavailable.description')} descriptionPlacement="outside" /></If>
  </Scroll><If when={state.busy() && !state.ready()}><SettingsSheetLoading active={pageActive()} /></If></View>;
}
