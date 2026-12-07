import { cleanup, effect, host, lifecycle, platform, Scroll, signal, Text, token, untracked, View, type ScrollRef, type ViewRef } from 'nsh';
import { AlertDialog, Button } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { pendingPasswordTarget, scanWelcomeConnection, welcomeSharedProps } from './connection-surface';
import { Icon } from './Icon';
import { t } from './i18n';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { connectErrorKey } from './mobile-init-model';
import { createWelcomeUiController, WelcomeOptionsSheet } from './mobile-welcome';
import { text, type Connection, type Row } from './model';
import { native } from './runtime';
import { app, captureHostOperation, epoch, loadConnections, switchConnection } from './state';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import {
  SettingsConfirmButton, SettingsPageActions, SettingsFeedback, SettingsField, SettingsGroup, SettingsRow, SettingsSelect, SettingsSheetLoading, SettingsTextInput, SettingsToggleRow,
  settingsAction, settingsOperationLifetime, settingsPageContent, type SettingsHostOperation, type SettingsOperation,
} from './settings-controls';
import { settingsObject } from './settings-protocol';
import { SettingsDefaults } from './settings-defaults';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { createSettingsTargetNavigation } from './settings-search-core';
import { settingsBasicFields, settingsBasicTarget, settingsVoiceGroups } from './settings-basics-core';
import { SettingsTarget } from './settings-target';
import { SettingsPreferences } from './settings-preferences';
import { SettingsAbout } from './settings-about';
import { SettingsNotifications } from './notification-settings';
import { SettingsVoiceModels } from './settings-voice-models';
import { speechDefaults } from '../ui/src/lib/voice/speechSettings';
import { SettingsSessionRetentionSection } from './settings-retention';
import type { RetentionController } from './settings-retention-controller';
import { SettingsVoiceTests } from './settings-voice-test';
import { createSettingsVoiceConfirmation } from './settings-voice-confirm';
import { createSettingsVoiceRecognitionAdapter } from './settings-voice-recognition';
import type { VoiceTestAsrAdapter, VoiceTestConfirmation, VoiceTestKind } from './settings-voice-test-core';
import { SettingsSessions } from './settings-sessions';
import { SettingsVoiceCatalog } from './settings-voice-catalog';

function optionTitle(key: string, value: string) {
  const labels: Record<string, Record<string, I18nKey>> = {
    sessionRetentionAction: { archive: 'settings.yuri.sessionRetention.action.archive', delete: 'settings.yuri.sessionRetention.action.delete' },
    followUpBehavior: { steer: 'settings.yuri.visual.option.followUpBehavior.steer.label', queue: 'settings.yuri.visual.option.followUpBehavior.queue.label' },
    chatRenderMode: { sorted: 'settings.yuri.visual.option.chatRenderMode.sorted.label', live: 'settings.yuri.visual.option.chatRenderMode.live.label' },
    timeFormatPreference: { auto: 'settings.yuri.visual.option.timeFormat.auto.label', '12h': 'settings.yuri.visual.option.timeFormat.12h.label', '24h': 'settings.yuri.visual.option.timeFormat.24h.label' },
    weekStartPreference: { auto: 'settings.yuri.visual.option.weekStart.auto.label', sunday: 'settings.yuri.visual.option.weekStart.sunday.label', monday: 'settings.yuri.visual.option.weekStart.monday.label' },
    ttsInputMode: { final: 'settings.voice.page.field.ttsInputModeFinal', sanitized: 'settings.voice.page.field.ttsInputModeSanitized', raw: 'settings.voice.page.field.ttsInputModeRaw', summarized: 'settings.voice.page.field.ttsInputModeSummarized' },
  };
  if (key === 'responseStylePreset') return t(`settings.behavior.page.responseStyle.option.${value}` as I18nKey);
  if ((key === 'sttProvider' || key === 'voiceProvider') && value === 'volcengine') return t('settings.voice.volcengine.name');
  if ((key === 'sttProvider' || key === 'voiceProvider') && value === 'openai-compatible') return t(key === 'sttProvider' ? 'settings.voice.page.provider.server' : 'settings.voice.page.provider.custom');
  if ((key === 'sttProvider' || key === 'voiceProvider') && ['local', 'browser', 'say'].includes(value)) return t(`settings.voice.page.provider.${value}` as I18nKey);
  const label = labels[key]?.[value];
  return label ? t(label) : value === 'openai' ? 'OpenAI' : value;
}

function SettingsConnections(props: SettingsCallbacks & {
  state: ReturnType<typeof settingsOperationLifetime>;
  active: () => boolean;
  target?: string;
  onReveal: (node: ViewRef) => void;
}) {
  const { state } = props;
  const controller = createWelcomeUiController();
  const switchingId = signal<string | null>(null);
  const failure = signal<{ id: string; message: string } | null>(null);
  const scanError = signal<string | null>(null);
  const scanChallenge = signal<ReturnType<typeof pendingPasswordTarget>>(null);
  const sheetPresent = signal(false);
  const pending = () => {
    const challenge = scanChallenge();
    return challenge && challenge === pendingPasswordTarget() ? welcomeSharedProps.pendingConnection() : null;
  };
  const scanSupported = () => welcomeSharedProps.canScanQr?.() === true;
  let alive = true;
  const active = () => alive && props.active();
  const sheetOpen = () => !!controller.panel() || !!pending();
  const disabled = () => !active() || !state.current() || state.busy() || !!switchingId()
    || welcomeSharedProps.isBusy() || controller.isScanning() || sheetOpen() || sheetPresent();
  cleanup(() => {
    alive = false;
    if (pending()) welcomeSharedProps.onCancelPending();
  });

  async function selectConnection(connection: Connection) {
    const { id } = connection;
    if (disabled() || app.connection()?.id === id || !app.connections().some(saved => saved.id === id)) return;
    switchingId.set(id);
    failure.set(null);
    scanError.set(null);
    try {
      await switchConnection(id);
    } catch (error) {
      if (!active()) return;
      if (app.connection()?.id !== id) {
        failure.set({ id, message: t(connectErrorKey(error)) });
        return;
      }
    } finally {
      if (alive) switchingId.set(null);
    }
    // Home owns recovery once the native selection commits.
    if (active() && app.connection()?.id === id) props.onBack();
  }

  async function scan() {
    if (disabled() || !scanSupported()) return;
    failure.set(null);
    scanError.set(null);
    controller.isScanning.set(true);
    try {
      await scanWelcomeConnection();
      if (active()) {
        scanChallenge.set(pendingPasswordTarget());
        if (!pending()) scanError.set(welcomeSharedProps.error());
      }
    } finally { if (alive) controller.isScanning.set(false); }
  }

  function openLink() {
    if (disabled()) return;
    failure.set(null);
    scanError.set(null);
    controller.pairingLink.set('');
    controller.pasteError.set('');
    welcomeSharedProps.setError(null);
    controller.panel.set('more');
  }

  const removeConnection = (id: string, label: string) => state.perform(async operation => {
    const choice = await AlertDialog.show({
      title: t('mobile.instances.confirmDeleteAria', { label }),
      actions: [
        { id: 'cancel', label: t('mobile.instances.cancelEdit'), role: 'cancel' },
        { id: 'delete', label: t('mobile.instances.delete'), role: 'destructive' },
      ],
    });
    if (choice.action !== 'delete' || !operation.current()) return;
    await native('connection.remove', { id });
    if (operation.current()) await loadConnections();
  });

  const isDesktop = () => platform?.desktop === true;
  const rowAction = isDesktop()
    ? 'size-7 shrink-0 items-center justify-center rounded-md hover:bg-accent active:bg-accent disabled:opacity-40'
    : 'size-9 shrink-0 items-center justify-center rounded-full active:bg-accent disabled:opacity-40';
  const actionLayout = ' flex-row gap-2';
  return <>
    <SettingsTarget id="instances.manage" target={props.target} onReveal={props.onReveal}>
      <SettingsGroup>
        <If when={state.ready() && !app.connections().length}>
          <SettingsRow layout="stacked"><Text class="text-center text-xs text-muted-foreground">{t('mobile.connect.saved.empty')}</Text></SettingsRow>
        </If>
        <Each of={app.connections()} key={connection => connection.id}>{(connection, index) => {
          const selected = () => app.connection()?.id === connection().id;
          const connecting = () => switchingId() === connection().id;
          const connected = () => selected() && app.online();
          const status = () => t(connecting() ? 'mobile.connect.connecting' : connected() ? 'mobile.instances.status.connected' : 'mobile.instances.status.saved');
          return <><SettingsRow testID={`connection-row-${connection().id}`} separated={index() > 0}>
            <Button testID={`connection-switch-${connection().id}`} class={isDesktop() ? 'flex-1 min-w-0 h-9 px-2 flex-row items-center gap-2.5 rounded-md hover:bg-accent active:bg-accent' : 'flex-1 min-w-0 min-h-11 flex-row items-center gap-3 rounded-xl active:bg-accent'}
              disabled={disabled() || selected()} accessibilityLabel={t('desktopHostSwitcher.actions.switchToAria', { instance: connection().label })}
              accessibilityDescription={status()} onPress={() => { void selectConnection(connection()); }}>
              <View class={isDesktop() ? 'size-7 shrink-0 items-center justify-center rounded-md bg-accent' : 'size-9 shrink-0 items-center justify-center rounded-xl bg-accent'}><Icon name="server" size={isDesktop() ? 15 : 18} /></View>
              <View class="flex-1 min-w-0">
                <Text class="text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), numberOfLines: 1 }}>{connection().label}</Text>
                <Text class="text-muted-foreground" style={{ fontSize: 12, lineHeight: 16, color: connected() && !connecting() ? token('success') : undefined }}>{status()}</Text>
              </View>
            </Button>
            <View class="flex-row shrink-0 items-center gap-0.5">
              <If when={connecting()} else={() => <If when={!!props.onEditConnection}>
                <Button testID={`connection-edit-${connection().id}`} class={rowAction} disabled={disabled()}
                  accessibilityLabel={t('mobile.instances.edit')} onPress={() => props.onEditConnection?.(connection().id)}><Icon name="edit" size={isDesktop() ? 15 : 18} color={token('muted-foreground')} /></Button>
              </If>}>
                <View class={rowAction}><View class="motion-safe:animate-spin"><Icon name="loader-4" size={isDesktop() ? 15 : 18} color={token('muted-foreground')} /></View></View>
              </If>
              <Button testID={`connection-delete-${connection().id}`} class={rowAction} disabled={disabled()}
                accessibilityLabel={t('mobile.instances.deleteAria', { label: connection().label })}
                onPress={() => { const { id, label } = connection(); void removeConnection(id, label); }}><Icon name="delete-bin" size={isDesktop() ? 15 : 18} color={token('muted-foreground')} /></Button>
            </View>
          </SettingsRow>
          <If when={failure()?.id === connection().id}>
            <SettingsRow separated><Text role="alert" class="text-xs text-destructive">{failure()?.message}</Text></SettingsRow>
          </If></>;
        }}</Each>
      </SettingsGroup>
    </SettingsTarget>
    <SettingsTarget id="instances.add" target={props.target} onReveal={props.onReveal}><SettingsGroup label={t('mobile.instances.addTitle')}>
      <SettingsRow layout="stacked">
        <View class="gap-3">
          <If when={scanSupported()}><Button testID="settings-instances-scan" class={settingsAction + actionLayout} disabled={disabled()} onPress={() => { void scan(); }}>
            <Icon name={controller.isScanning() ? 'loader-4' : 'scan-2'} size={18} />
            <Text class="text-foreground">{t('mobile.connect.scanQr')}</Text>
          </Button></If>
          <Button testID="settings-instances-use-link" class={scanSupported() ? (isDesktop() ? 'h-8 px-3 rounded-md items-center justify-center hover:bg-accent active:bg-accent disabled:opacity-40' : 'min-h-11 rounded-xl items-center justify-center active:bg-accent disabled:opacity-40') : settingsAction}
            disabled={disabled()} onPress={openLink}><Text class="text-foreground">{t('mobile.connect.link.useLink')}</Text></Button>
          <If when={!!scanError()}>
            <Text role="alert" class="text-xs text-destructive">{scanError()}</Text>
          </If>
        </View>
      </SettingsRow>
    </SettingsGroup></SettingsTarget>
    <WelcomeOptionsSheet {...welcomeSharedProps} controller={controller} active={active} pendingConnection={pending}
      onPresenceChange={present => sheetPresent.set(present)} />
  </>;
}

export function SettingsBasics(props: SettingsCallbacks & SettingsRoute & { directory?: string; active?: boolean; retention?: RetentionController; operationToken?: SettingsHostOperation | null }) {
  if (props.page === 'appearance' || props.page === 'chat') return <SettingsPreferences {...props} />;
  if (props.page === 'about') return <SettingsAbout target={props.target} active={props.active} />;
  if (props.page === 'notifications') return <SettingsNotifications target={props.target} active={props.active} />;
  const mountedHost = app.connection();
  const mountedIdentity = mountedHost ? [mountedHost.id, mountedHost.url, mountedHost.authorizationID] : null;
  let retiredHost = false;
  const pageActive = () => props.active !== false && lifecycle() === 'active';
  const state = settingsOperationLifetime(props.operationToken === undefined ? captureHostOperation() : props.operationToken, pageActive), data = signal<Row>({}), changes = signal<Row>({});
  let scroll!: ScrollRef;
  const navigation = createSettingsTargetNavigation(() => scroll, state.current, () => state.operation()?.current ?? (() => false), androidNavigationHeaderTopInset);
  const reveal = (node: ViewRef) => { void navigation.reveal(node); };
  const prompt = signal(''), initialPrompt = signal('');
  const behaviorReadback = signal<Row | null>(null);
  const fieldsDisabled = () => state.busy() || behaviorReadback() !== null;
  const pageFields = settingsBasicFields(props.page);
  const isLocalPage = ['instances', 'assistants', 'summary-ai'].includes(props.page);
  const supported = isLocalPage || !!pageFields.length;
  const voiceRevision = signal(0), voiceTestVersion = signal(0), recognitionReady = signal(false);
  const recognitionError = signal(false), recognitionAttempt = signal(0);
  const voiceCurrent = () => props.page === 'voice' && props.active === true && lifecycle() === 'active' && state.current();
  const catalogProvider = () => props.target === 'voice.sayVoice' ? 'say' : props.target === 'voice.browserVoice' ? 'browser' : data().voiceProvider ?? speechDefaults.voiceProvider;
  const catalogVoiceKey = () => catalogProvider() === 'say' ? 'sayVoice' : 'browserVoice';
  const initialOperation = state.operation();
  const voice = props.page === 'voice' ? createSettingsVoiceConfirmation({ send: initialOperation?.request ?? (async () => { throw new Error('settings_operation_stale'); }), current: initialOperation?.current ?? (() => false), active: voiceCurrent,
    changed: value => { data.set(value.data); changes.set(value.changes); voiceRevision.set(value.draftRevision); state.ready.set(value.ready); },
    invalidField: key => { const field = pageFields.find(field => field.key === key)!; return `${t(field.title)}: ${field.min ?? 0}–${field.max ?? '∞'}`; },
  }) : null;
  type RecognitionAdapter = Awaited<ReturnType<typeof createSettingsVoiceRecognitionAdapter>>;
  let recognition: RecognitionAdapter | null = null, recognitionGeneration = 0;
  const retiredRecognition = new Set<RecognitionAdapter>();
  let recognitionCleanup: Promise<void> = Promise.resolve();
  const testerFlights = new Set<Promise<unknown>>();
  const failedTesterCleanup = new Map<string, () => Promise<unknown>>();
  async function testerSettled() {
    // Cleanup can enqueue release after stop/late prepare. Drain that existing
    // work before installing another capability owner; no new timer or request.
    do { await Promise.allSettled([...testerFlights]); await Promise.resolve(); } while (testerFlights.size);
    if (failedTesterCleanup.size) throw new Error('voice-test-cleanup-failed');
  }
  function testerCall(operation: SettingsOperation | null) {
    return (name: string, input: Record<string, unknown>) => {
      const cleanup = name === 'speech.stop' || name === 'speech.release';
      if (!cleanup && !operation?.current()) return Promise.reject(new Error('settings_operation_stale'));
      const cleanupKey = cleanup ? JSON.stringify([name, input.owner, input.revision]) : '';
      const flight = native(name, input);
      testerFlights.add(flight);
      void flight.then(() => { testerFlights.delete(flight); if (cleanup) failedTesterCleanup.delete(cleanupKey); }, () => {
        testerFlights.delete(flight);
        if (cleanup) failedTesterCleanup.set(cleanupKey, () => testerCall(operation)(name, input));
      });
      return flight;
    };
  }
  async function retryRecognition() {
    const operation = state.operation();
    if (!operation?.current()) return;
    try {
      await Promise.all([...failedTesterCleanup.values()].map(retry => retry()));
      if (operation.current()) recognitionAttempt.set(recognitionAttempt() + 1);
    } catch { if (operation.current()) recognitionError.set(true); }
  }
  function retireRecognition(previous: RecognitionAdapter | null) {
    if (previous) retiredRecognition.add(previous);
    recognitionCleanup = recognitionCleanup.catch(() => {}).then(async () => {
      for (const adapter of [...retiredRecognition]) { await adapter.dispose(); retiredRecognition.delete(adapter); }
    });
    return recognitionCleanup;
  }
  function update(key: string, value: unknown) { const operation = state.operation(); if (!operation?.current() || behaviorReadback()) return; if (voice) { voice.update(key, value); return; } data.set({ ...data(), [key]: value }); changes.set({ ...changes(), [key]: value }); }
  async function readBehaviorPrompt(operation: SettingsOperation) {
    const document = settingsObject(await operation.request('/api/behavior/agents-md'));
    if (typeof document.content !== 'string') throw new Error(t('settings.behavior.page.toast.saveFailed'));
    return document.content;
  }
  async function load(captured = state.operation()) {
    await state.perform(async operation => {
      if (voice) { await voice.load(); return; }
      if (props.page === 'instances') await loadConnections();
      else if (props.page === 'assistants' || props.page === 'summary-ai') { /* These pages own their loading or navigation. */ }
      else if (supported) {
        const result = settingsObject(await operation.request(props.page === 'voice' ? '/api/voice/settings' : '/api/config/settings'));
        if (!operation.current()) return;
        data.set({ ...Object.fromEntries(pageFields.filter(field => field.kind !== 'secret').map(field => field.key).filter(key => key in result).map(key => [key, result[key]])), ...changes() });
        if (props.page === 'behavior') {
          const content = await readBehaviorPrompt(operation);
          if (!operation.current()) return;
          if (!('globalBehaviorPrompt' in changes())) {
            if (prompt() === initialPrompt()) prompt.set(content);
            initialPrompt.set(content);
          }
        }
      }
      if (operation.current()) state.ready.set(true);
    }, captured);
  }
  effect(() => {
    const connection = app.connection(); app.runtimeScope(); epoch();
    const confirmed = props.operationToken === undefined ? captureHostOperation() : props.operationToken;
    const admitted = confirmed?.current() === true;
    untracked(() => {
      if (connection && (!mountedIdentity || connection.id !== mountedIdentity[0] || connection.url !== mountedIdentity[1] || connection.authorizationID !== mountedIdentity[2])) retiredHost = true;
      const previous = state.operation();
      if (retiredHost || !admitted || !confirmed) {
        if (previous) { state.retireOperation(); voice?.replaceLane(null); voiceTestVersion.set(voiceTestVersion() + 1); }
        return;
      }
      // A route cover changes active, not Host authority or the retained editor.
      if (previous && previous.generation === confirmed.generation && previous.scope?.hostID === confirmed.scope?.hostID && previous.scope?.lease === confirmed.scope?.lease) return;
      const next = state.replaceOperation(confirmed);
      voice?.replaceLane(next ? { send: next.request, current: next.current } : null);
      voiceTestVersion.set(voiceTestVersion() + 1);
      if (!voice && next?.current()) void load(next);
    });
  });
  if (!voice) void load();
  if (voice) {
    let loadedOperation: SettingsOperation | null = null;
    effect(() => {
      const operation = state.operation(), active = voiceCurrent();
      untracked(() => {
        voice.activate(active);
        if (active && (operation !== loadedOperation || !state.ready())) { loadedOperation = operation; void load(operation); }
      });
    });
    effect(() => {
      const operation = state.operation(), active = voiceCurrent() && state.ready();
      recognitionAttempt();
      untracked(() => {
        const generation = ++recognitionGeneration, previous = recognition;
        recognition = null; recognitionReady.set(false); recognitionError.set(false);
        // The controller owns its session cancellation as well. Capability
        // acquisition and subscriptions are separately scoped to the real page.
        void (async () => {
          try {
            try { await retireRecognition(previous); await testerSettled(); }
            catch { if (generation === recognitionGeneration && operation?.current()) recognitionError.set(true); return; }
            if (!active || !operation?.current() || generation !== recognitionGeneration) return;
            const acquired = await createSettingsVoiceRecognitionAdapter({ call: native, expectedHost: operation.scope, on: (name, callback) => host.on(name, callback),
              current: () => generation === recognitionGeneration && operation.current(),
              invalidated: () => { if (generation === recognitionGeneration && operation.current()) voiceTestVersion.set(voiceTestVersion() + 1); },
             });
            if (generation !== recognitionGeneration || !operation.current()) { await retireRecognition(acquired); return; }
            recognition = acquired; recognitionReady.set(true); voiceTestVersion.set(voiceTestVersion() + 1);
          } catch { if (generation === recognitionGeneration && operation?.current()) recognitionError.set(true); }
        })();
      });
    });
    cleanup(() => { recognitionGeneration++; voice.dispose(); const previous = recognition; recognition = null; void retireRecognition(previous).catch(() => {}); });
  }
  async function confirmVoice(kind: VoiceTestKind, captured = state.operation()): Promise<VoiceTestConfirmation | null> {
    let receipt: VoiceTestConfirmation | null = null;
    if (!voice || !captured?.scope || !captured.current() || !voiceCurrent()) return null;
    await state.perform(async operation => {
      try { receipt = await voice.confirm(kind); }
      catch { throw new Error(t('settings.voice.volcengine.saveFailed')); }
      if (receipt && operation.current()) state.notice.set(t('filesView.editor.saved'));
    }, captured);
    return captured.current() ? receipt : null;
  }
  async function confirmBehavior(expected: Row, operation: SettingsOperation) {
    let settings: Row;
    let content: string | undefined;
    try {
      settings = settingsObject(await operation.request('/api/config/settings'));
      if (Object.entries(expected).some(([key, value]) => settings[key] !== value)) throw new Error();
      if ('globalBehaviorPrompt' in expected) {
        content = await readBehaviorPrompt(operation);
        if (content !== expected.globalBehaviorPrompt) throw new Error();
      }
    } catch {
      throw new Error(t('settings.behavior.page.toast.saveFailed'));
    }
    if (!operation.current()) return;
    if (content !== undefined) {
      prompt.set(content);
      initialPrompt.set(content);
    }
    data.set(Object.fromEntries(pageFields.filter(field => field.key in settings).map(field => [field.key, settings[field.key]])));
    behaviorReadback.set(null);
    changes.set({});
    state.notice.set(t('settings.behavior.page.toast.saved'));
  }
  async function save() {
    if (voice) { await confirmVoice('tts'); return; }
    await state.perform(async operation => {
      const expected = behaviorReadback();
      if (expected) { await confirmBehavior(expected, operation); return; }
      const snapshot = { ...changes() };
      for (const field of pageFields) if (field.kind === 'number' && field.key in snapshot) {
        const value = Number(snapshot[field.key]);
        if (snapshot[field.key] === '' || !Number.isFinite(value) || value < (field.min ?? 0) || value > (field.max ?? Infinity)) throw new Error(`${t(field.title)}: ${field.min ?? 0}–${field.max ?? '∞'}`);
        snapshot[field.key] = field.max ? Math.round(value) : value;
      }
      if (pageFields.some(field => field.local && field.key in snapshot)) throw new Error(t('settings.view.unavailable.description'));
      // The Host setting sanitizer omits custom instructions over this limit.
      if (props.page === 'behavior' && typeof snapshot.responseStyleCustomInstructions === 'string' && snapshot.responseStyleCustomInstructions.length > 200_000) {
        throw new Error(t('settings.behavior.page.toast.saveFailed'));
      }
      if (props.page === 'behavior' && prompt() !== initialPrompt()) {
        const content = prompt() && !prompt().endsWith('\n') ? prompt() + '\n' : prompt();
        await operation.transaction('/api/behavior/agents-md', 'PUT', { content });
        // This document is already committed even if the settings write below fails.
        initialPrompt.set(prompt());
        changes.set({ ...changes(), globalBehaviorPrompt: content });
        snapshot.globalBehaviorPrompt = content;
      }
      if (Object.keys(snapshot).length) await operation.transaction('/api/config/settings', 'PUT', snapshot);
      if (!operation.current()) return;
      if (props.page === 'behavior') {
        if (!Object.keys(snapshot).length) return;
        behaviorReadback.set(snapshot);
        await confirmBehavior(snapshot, operation);
        return;
      }
      for (const field of pageFields) if (field.kind === 'secret') data.set({ ...data(), [field.key]: '' });
      changes.set({}); initialPrompt.set(prompt());
      state.notice.set(t('filesView.editor.saved'));
    });
  }
  const fields = (definitions: ReturnType<typeof settingsBasicFields>) => <Each of={definitions.filter(field => !field.managed)} key={field => field.key}>{(field, index) => {
    const label = () => t(field().label ?? field().title);
    const fieldAX = () => t(field().title);
    const stacked = () => field().kind === 'multiline';
    const description = () => {
      if (field().local) return t('settings.view.unavailable.description');
      const provider = field().playbackProvider;
      return provider ? optionTitle('voiceProvider', provider) : undefined;
    };
    return <SettingsTarget id={settingsBasicTarget(props.page, field())} target={props.target} onReveal={reveal}>
      <If when={field().kind === 'boolean'}>
        <SettingsToggleRow testID={`settings-basics-${field().key}`} label={label()} accessibilityLabel={fieldAX()}
          checked={data()[field().key] === true} separated={index() > 0}
          disabled={fieldsDisabled()} onChange={next => update(field().key, next)} />
      </If>
      <If when={field().kind !== 'boolean'}>
        <SettingsRow label={label()} separated={index() > 0} layout={stacked() ? 'stacked' : 'inline'}
          description={description()}>
          <If when={!field().local && !!field().options}>
            <SettingsSelect testID={`settings-basics-${field().key}`} label={fieldAX()} value={text(data()[field().key])}
              disabled={fieldsDisabled()} searchable items={(field().options ?? []).map(value => ({ value, title: optionTitle(field().key, value) }))}
              onChange={next => update(field().key, next)} />
          </If>
          <If when={!field().local && !field().options}>
            <SettingsTextInput testID={`settings-basics-${field().key}`} accessibilityLabel={fieldAX()}
              value={data()[field().key] === undefined ? '' : String(data()[field().key])} multiline={stacked()}
              inputStyle={stacked() && props.page === 'behavior' ? { fontFamily: nativeChatTextStyle('code').fontFamily } : undefined}
              keyboardType={field().kind === 'number' ? 'decimal-pad' : undefined} masked={field().kind === 'secret'}
              accessibilityDescription={description()} autoCapitalize="none" autoCorrect={false}
              disabled={fieldsDisabled()} onChange={next => update(field().key, next)} />
          </If>
        </SettingsRow>
      </If>
    </SettingsTarget>;
  }}</Each>;
  const isDesktop = () => platform?.desktop === true;
  const basicsDirty = () =>
    Object.keys(changes()).length > 0 ||
    (props.page === 'behavior' && prompt() !== initialPrompt()) ||
    behaviorReadback() !== null;
  return <View class="flex-1"><Scroll testID="settings-basics-scroll" ref={scroll} onScroll={navigation.onScroll} class="flex-1" contentStyle={settingsPageContent()}>
    <If when={state.ready() && pageFields.length > 0 && (!isDesktop() || basicsDirty())}>
      <SettingsPageActions register={props.registerHeader}>
        <SettingsConfirmButton inNavigationBar={!!props.registerHeader} testID={behaviorReadback() ? 'settings-behavior-retry' : 'settings-basics-save'} icon={behaviorReadback() ? 'refresh' : 'check'}
          disabled={state.busy() || (isDesktop() && !basicsDirty())} onPress={() => { void save(); }} label={t(behaviorReadback() ? 'settings.voice.volcengine.retry' : 'settings.plugins.page.action.save')} />
      </SettingsPageActions>
    </If>
    <If when={!!state.error() || !!state.notice()}>
      <SettingsFeedback state={state} retry={!state.ready() ? () => { void load(); } : undefined} />
    </If>
    <If when={props.page === 'sessions' || props.page === 'summary-ai'}><SettingsDefaults {...props} onReveal={reveal} /></If>
    <If when={props.page === 'sessions'}><SettingsSessions operation={state.operation} active={pageActive} target={props.target} onReveal={reveal} /></If>
    <If when={props.page === 'sessions' && !!props.retention}><SettingsSessionRetentionSection controller={props.retention!} active={props.active === true} target={props.target} onReveal={reveal} /></If>
    <If when={props.page === 'instances'}>
      <SettingsConnections {...props} state={state} active={pageActive} onReveal={reveal} />
    </If>
    <If when={props.page === 'assistants'}><SettingsField layout="stacked"><Button class={settingsAction} onPress={() => props.onAssistants?.()}><Text class="text-foreground">{t('mobile.tabs.assistant')}</Text></Button></SettingsField></If>
    <If when={props.page === 'behavior' && state.ready()}>
      <SettingsTarget id="behavior.system-prompt" target={props.target} onReveal={reveal}>
        <SettingsGroup label={t('settings.behavior.page.section.systemPrompt')}
          description={t('settings.behavior.page.warning.description', { path: '~/.config/opencode/AGENTS.md' })}>
          <SettingsRow layout="stacked">
            <SettingsTextInput testID="settings-behavior-prompt" accessibilityLabel={t('settings.behavior.page.section.systemPrompt')}
              placeholder={t('settings.behavior.page.field.systemPromptPlaceholder')} inputStyle={{ fontFamily: nativeChatTextStyle('code').fontFamily }}
              multiline autoCapitalize="none" autoCorrect={false} value={prompt()} disabled={fieldsDisabled()}
              onChange={next => { if (!fieldsDisabled()) prompt.set(next); }} />
          </SettingsRow>
        </SettingsGroup>
      </SettingsTarget>
      <SettingsGroup label={t('settings.behavior.page.section.responseStyle')} description={t('settings.behavior.page.responseStyle.tooltip')}>
        {fields(pageFields)}
      </SettingsGroup>
    </If>
    <If when={props.page === 'sessions' && state.ready()}>
      <SettingsGroup label={t('settings.yuri.defaults.title')}>{fields(pageFields)}</SettingsGroup>
    </If>
    <If when={props.page === 'voice' && state.ready()}>
      <Each of={settingsVoiceGroups} key={group => group.label}>{group =>
        <SettingsGroup label={t(group().label)}>{fields(group().fields)}</SettingsGroup>
      }</Each>
      <If when={(data().sttProvider ?? speechDefaults.sttProvider) === 'local' || (data().voiceProvider ?? speechDefaults.voiceProvider) === 'local' || props.target === 'voice.sttLocalModel' || props.target === 'voice.localTtsVoiceId'}>
        <SettingsVoiceModels stt={(data().sttProvider ?? speechDefaults.sttProvider) === 'local' || props.target === 'voice.sttLocalModel'}
          tts={(data().voiceProvider ?? speechDefaults.voiceProvider) === 'local' || props.target === 'voice.localTtsVoiceId'}
          selectedModel={text(data().sttLocalModel) || speechDefaults.sttLocalModel}
          voice={typeof data().localTtsVoiceId === 'number' ? data().localTtsVoiceId as number : speechDefaults.localTtsVoiceId}
          disabled={state.busy()} active={props.active} current={state.current} target={props.target}
          onReveal={reveal} onSelect={value => update('sttLocalModel', value)} onVoice={value => update('localTtsVoiceId', value)} />
      </If>
      <SettingsTarget id={`voice.${catalogVoiceKey()}`} target={props.target} onReveal={reveal}>
        <SettingsVoiceCatalog provider={catalogProvider} value={() => text(data()[catalogVoiceKey()])}
          active={voiceCurrent} operation={state.operation} disabled={state.busy} onChange={update} />
      </SettingsTarget>
      <If when={recognitionError()}>
        <SettingsField label={t('settings.voice.volcengine.asrTest')} description={t('common.unavailable')}>
          <Button testID="settings-voice-recognition-retry" class={settingsAction} disabled={!voiceCurrent()}
            onPress={() => { void retryRecognition(); }}><Text class="text-foreground">{t('settings.voice.volcengine.retry')}</Text></Button>
        </SettingsField>
      </If>
      <Each of={[voiceTestVersion()]} key={version => version}>{() => {
        const operation = state.operation(), adapter: VoiceTestAsrAdapter | null = recognition;
        const current = () => !!operation?.scope && operation.current() && voiceCurrent();
        return <SettingsVoiceTests tts asr active={props.active === true} current={current} disabled={state.busy() || !recognitionReady()} dirty={Object.keys(changes()).length > 0} draftRevision={voiceRevision()} confirm={kind => confirmVoice(kind, operation)} asrAdapter={adapter} call={testerCall(operation)} />;
      }}</Each>
    </If>
    <If when={!supported}><SettingsField label={t('settings.view.unavailable.title')} description={t('settings.view.unavailable.description')} descriptionPlacement="outside" /></If>
  </Scroll><If when={state.busy() && !state.ready()}><SettingsSheetLoading /></If></View>;
}
