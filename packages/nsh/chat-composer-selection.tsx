import { cleanup, computed, effect, host, lifecycle, platform, reduceMotion, signal, Text, token, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { chatPressFeedback } from './chat-haptics';
import { NativeSheet as Sheet } from './native-sheet';
import { NativeToast, type ToastMessage } from './error-notice';
import { androidFloatingSurface } from './glass-surface';
import { getProviderModelDisplayName } from '../ui/src/lib/modelDisplay';
import { getAgentDisplayName, getCycledPrimaryAgentName, isPrimaryMode } from '../ui/src/components/chat/mobileControlsUtils';
import { LONG_PRESS_MOVE_PX, LONG_PRESS_MS } from '../ui/src/lib/touch-gestures/tap';
import { ChatModels } from './chat-models';
import { compactVariantLabel, type ModelRef } from './chat-models-helpers';
import { createModelPickerSheet } from './model-picker-presentation';
import { NativeAgentAvatar, NativeModelLogo, nativeAgentAccent } from './chat-identity';
import { t } from './i18n';
import { createPageOperations } from './page-operations';
import { query, sessionPath } from './runtime';
import { eventSessionID, list, record, runtimeEventFrom, text, unwrap, type ChatTarget, type Row } from './model';
import { app, captureHostOperation } from './state';
import { nativeCatalogCache } from './catalog-cache';
import { catalogHydrationRevision, persistCatalogAgents, persistSessionSelection, stableCatalogScope } from './catalog-persistence';
import { createNewSessionCatalog } from './new-session-selection';
import { openModelVariantMemory } from './model-variant-memory';
import { Icon } from './Icon';
import { nativeDensity } from './appearance';
import { nativeControlScale } from './native-density';
import { createAgentPress, projectDraftAgent } from './new-session-ui-helpers';
import type { JSX } from 'nsh';

export function NativeComposerSelectionControls(props: {
  agentID: string; modelID: string; labelID?: string;
  agent: string; agentLabel: string; agentAccessibilityLabel: string; agentLabelVisible: boolean; agentDisabled: boolean;
  model: ModelRef; modelLabel: string; modelLoading: boolean; modelUnavailable: boolean; modelDisabled: boolean; error?: string; active?: boolean;
  onCycle: () => void; onOpen: (mode: 'model' | 'agent') => void; children?: JSX.Element;
}) {
  const android = platform.os === 'android';
  const controlHeight = (android ? 26 : 44) * nativeControlScale;
  const logoSize = android ? 16 : 18;
  const agentIconWidth = (android ? 24 : 32) * nativeControlScale;
  const verticalHitSlop = { top: 5, bottom: 5 };
  const effort = computed(() => compactVariantLabel(props.model.variant));
  const press = createAgentPress({ enabled: () => !props.agentDisabled, cycle: () => props.onCycle(), open: () => props.onOpen('agent'),
    schedule: work => setTimeout(work, LONG_PRESS_MS), cancelTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>) });
  let origin: { x: number; y: number } | undefined;
  effect(() => { if (props.agentDisabled) press.cancel(); });
  cleanup(press.cancel);
  return <View class="flex-row items-center android:min-h-9" style={{ flexShrink: 1, minWidth: 0, gap: nativeDensity().chat.actions.gap }}>
    <View class="android:min-h-9 android:justify-center" focusable={false} onTouchStartCapture={event => { origin = { x: event.pageX, y: event.pageY }; }}
      onTouchMoveCapture={event => { if (event.touches.length > 1 || origin && Math.hypot(event.pageX - origin.x, event.pageY - origin.y) > LONG_PRESS_MOVE_PX) press.cancel(); }} onTouchCancel={press.cancel} onMouseLeave={press.cancel}>
      <Button testID={props.agentID} class="flex-row items-center rounded-lg active:bg-accent disabled:opacity-40" style={{ height: controlHeight }} hitSlop={android ? verticalHitSlop : { left: 9, right: 3 }}
        disabled={props.agentDisabled} accessibilityLabel={props.agentAccessibilityLabel} onPressDown={press.down} onPressUp={press.up} onPress={press.press}>
        <View class="items-center justify-center" style={{ width: agentIconWidth, height: controlHeight }}><If when={props.agent} else={<Icon name="user" size={logoSize} />}><NativeAgentAvatar name={props.agent} size={logoSize * nativeControlScale} /></If></View>
        <View testID={props.agentLabelVisible ? props.labelID : undefined} accessibilityElementsHidden={!props.agentLabelVisible}
          style={{ maxWidth: props.agentLabelVisible ? 160 : 0, opacity: props.agentLabelVisible ? 1 : 0, overflow: 'hidden', transitionProperty: 'all', transitionDuration: 280, transitionTimingFunction: 'ease-in-out' }}>
          <Text class="text-xs pl-1 pr-0.5" style={{ color: nativeAgentAccent(props.agent), numberOfLines: 1 }}>{props.agentLabel}</Text>
        </View>
      </Button>
    </View>
    <Button testID={props.modelID} class="flex-row items-center gap-1 rounded-lg" style={{ height: controlHeight, maxWidth: 192, flexShrink: 1, minWidth: 0 }} hitSlop={android ? verticalHitSlop : { left: 3, right: 3 }} disabled={props.modelDisabled}
      accessibilityLabel={props.modelLoading ? t('common.loading') : `${props.modelLabel}${effort() ? ` ${effort()}` : ''}`} onPress={() => props.onOpen('model')}>
      <If when={props.modelLoading}><View class={props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="loader-4" color={token('muted-foreground')} size={16} /></View></If>
      <If when={!props.modelLoading}><NativeModelLogo modelID={props.model.modelID} providerID={props.model.providerID} size={logoSize * nativeControlScale} /></If>
      <Text class={props.modelLoading ? 'text-muted-foreground' : 'text-foreground'} style={{ fontSize: android ? 11 : 12, lineHeight: 16, fontWeight: '500', maxWidth: 144, minWidth: 0, flexShrink: 1, numberOfLines: 1 }}>{props.modelLabel}</Text>
      <If when={!!effort() && !props.modelLoading}><Text class="text-muted-foreground" style={{ fontSize: 11, lineHeight: 14 }}>{effort()}</Text></If>
    </Button>
    {props.children}
  </View>;
}

export function NativeComposerSelection(props: {
  target: ChatTarget;
  active: boolean;
  open: 'model' | 'agent' | null;
  onOpenChange: (value: 'model' | 'agent' | null) => void;
  onClosed?: () => void;
  /** The closed selector is leaving; follow-up work can overlap its exit. */
  onDismissing?: () => void;
  onSelection?: (authority: Row) => void;
  onModelWrite?: (pending: Promise<boolean> | undefined) => void;
  onOpenProviders?: () => void;
  onNotify?: (message: ToastMessage) => void;
}) {
  const operations = createPageOperations(() => props.active, props.target.remote);
  const selected = signal<Row>({}), agents = signal<Row[]>([]), notice = signal<ToastMessage | null>(null);
  const notify = (message: ToastMessage) => {
    if (props.onNotify) props.onNotify(message);
    else notice.set(message);
  };
  const catalog = signal<ReturnType<typeof createNewSessionCatalog> | null>(null);
  const optimisticModel = signal<Row | null>(null);
  const selectionLoading = signal(true);
  const ready = signal(false), pending = signal(false), labelVisible = signal(false);
  const scope = { ...props.target };
  let catalogScope: string | undefined, selectionKey: string | undefined;
  let modelWrite: Promise<boolean> | undefined, preferencesWrites = Promise.resolve();
  const sheet = createModelPickerSheet(() => props.onOpenChange(null), platform.os === 'android');
  // A committed swipe closes the intent early; its content stays until the sheet is gone.
  const leaving = signal<'model' | 'agent' | null>(null);
  let openProvidersAfterClose = false;
  const shown = () => props.active ? props.open ?? leaving() : null;
  effect(() => { if (!sheet.native && props.open === null) sheet.reset(); });
  let alive = true, serial = 0, page = 0, mutation = 0, hydrated = false, needsAuthoritySync = false;
  let timer: ReturnType<typeof setTimeout> | undefined, labelTimer: ReturnType<typeof setTimeout> | undefined;
  const current = (ticket = page) => alive && operations.current() && ticket === page && props.target.kind === scope.kind && props.target.id === scope.id && props.target.directory === scope.directory;
  const clearLabel = () => { if (labelTimer) clearTimeout(labelTimer); labelTimer = undefined; labelVisible.set(false); };
  function applyAuthority(authority: Row) {
    const previous = text(selected().agent), next = text(authority.agent);
    selected.set(authority);
    if (selectionKey) {
      const model = record(authority.model);
      const snapshot = { id: scope.id, agent: next, model: { providerID: text(model.providerID), id: text(model.id), variant: text(model.variant) } };
      nativeCatalogCache.write(selectionKey, snapshot);
      persistSessionSelection(catalogScope, selectionKey, snapshot);
    }
    props.onSelection?.(authority);
    if (!hydrated) { hydrated = true; clearLabel(); return; }
    if (!previous || !next) { clearLabel(); return; }
    if (previous === next) return;
    clearLabel(); labelVisible.set(true);
    const ticket = page;
    // Same hold and symmetric expand/collapse duration as Web AgentCycleLabel.
    labelTimer = setTimeout(() => { labelTimer = undefined; if (current(ticket)) labelVisible.set(false); }, 1000);
  }
  async function load(preserveError = false): Promise<boolean> {
    if (!operations.current() || optimisticModel()) return false;
    const lane = operations.capture(), request = lane.request;
    const current = (ticket = page) => alive && lane.current() && ticket === page;
    const attempt = ++serial, ticket = page;
    if (!ready()) selectionLoading.set(true);
    try {
      const value = await request(`/api/session/${encodeURIComponent(scope.id)}?${query(scope.directory)}`);
      if (!current(ticket) || attempt !== serial) return false;
      const authority = record(unwrap(value));
      if (authority.id !== props.target.id) throw new Error(t('native.feedback.operation'));
      applyAuthority(authority);
      ready.set(true);
      if (!preserveError) notice.set(null);
      return true;
    } catch {
      return false;
    } finally { if (current(ticket) && attempt === serial) selectionLoading.set(false); }
  }
  function seedFromCache() {
    if (!catalogScope) return;
    catalog()?.syncFromCache?.();
    if (selectionKey && !ready()) {
      const cached = nativeCatalogCache.peek<Row>(selectionKey);
      if (cached) {
        selected.set(cached);
        ready.set(true);
        selectionLoading.set(false);
        props.onSelection?.(cached);
      }
    }
    if (agents().length === 0) {
      const cachedAgents = nativeCatalogCache.peek<Row[]>(JSON.stringify([catalogScope, scope.directory, 'agents']));
      if (cachedAgents?.length) agents.set(cachedAgents);
    }
  }
  effect(() => {
    catalogHydrationRevision();
    untracked(seedFromCache);
  });
  async function loadAgents(lane: ReturnType<typeof operations.capture>) {
    try {
      const value = await lane.request(`/api/agent?location%5Bdirectory%5D=${encodeURIComponent(scope.directory)}`);
      if (!lane.current() || !Array.isArray(unwrap(value))) return;
      const next = list(unwrap(value)).filter(agent => agent.hidden !== true && isPrimaryMode(typeof agent.mode === 'string' ? agent.mode : undefined) && text(agent.name)).map(projectDraftAgent);
      agents.set(next);
      if (catalogScope) {
        nativeCatalogCache.write(JSON.stringify([catalogScope, scope.directory, 'agents']), next);
        persistCatalogAgents(catalogScope, scope.directory, next);
      }
    } catch { /* preserve existing cached agents */ }
  }
  effect(() => {
    const active = props.active && operations.current();
    untracked(() => {
      if (!active && (pending() || !!optimisticModel())) needsAuthoritySync = true;
      page++; serial++; mutation++; pending.set(false); clearLabel();
      if (timer) clearTimeout(timer); timer = undefined;
      catalog()?.dispose();
      if (!active) { props.onOpenChange(null); return; }
      const lane = operations.capture();
      const nextScope = stableCatalogScope(app.connection(), scope.remote)
        ?? JSON.stringify(scope.remote ? [lane.scope, scope.remote] : lane.scope ?? [app.connection()?.id, lane.generation]);
      const scopeChanged = nextScope !== catalogScope;
      if (scopeChanged) {
        hydrated = false; needsAuthoritySync = false;
        modelWrite = undefined; preferencesWrites = Promise.resolve();
        optimisticModel.set(null); props.onModelWrite?.(undefined); notice.set(null);
        catalogScope = nextScope;
        selectionKey = JSON.stringify([catalogScope, scope.directory, 'session-selection', scope.id]);
        const cached = nativeCatalogCache.peek<Row>(selectionKey);
        selected.set(cached ?? {}); ready.set(!!cached);
        if (cached) props.onSelection?.(cached);
        const cachedAgents = nativeCatalogCache.peek<Row[]>(JSON.stringify([catalogScope, scope.directory, 'agents']));
        agents.set(cachedAgents ?? []);
      }
      selectionLoading.set(!ready());
      const modelCatalog = createNewSessionCatalog(scope.directory, lane.current, lane.request, catalogScope, !!scope.remote);
      catalog.set(modelCatalog);
      // Only fetch cold metadata automatically; warm/persisted catalogs refresh via SWR when the user opens the sheet.
      if (!modelCatalog.providersReady()) void modelCatalog.load('model');
      if (agents().length === 0) void loadAgents(lane);
      if (!ready() || needsAuthoritySync) {
        needsAuthoritySync = false;
        hydrated = false;
        void load();
      }
    });
  });
  const unsubscribe = host.on('runtime.event', payload => {
    const event = runtimeEventFrom(payload);
    if (!current() || timer || !event || event.directory && event.directory !== props.target.directory) return;
    if (event.type === 'reconnected') {
      if (ready() && catalog()?.providersReady() && agents().length > 0) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (!current()) return;
        if (!catalog()?.providersReady()) void catalog()?.load('model');
        if (agents().length === 0) void loadAgents(operations.capture());
        if (!ready()) void load();
      }, 120);
      return;
    }
    if (!/^session\.(updated|model\.|agent\.)/.test(event.type) || eventSessionID(event) !== props.target.id) return;
    timer = setTimeout(() => {
      timer = undefined;
      void load();
    }, 120);
  });
  cleanup(() => { alive = false; page++; serial++; mutation++; unsubscribe(); catalog()?.dispose(); if (timer) clearTimeout(timer); if (labelTimer) clearTimeout(labelTimer); });
  const visibleSelection = () => optimisticModel() ? { ...selected(), model: optimisticModel() } : selected();
  const model = () => record(visibleSelection().model);
  const agent = () => text(selected().agent);
  const primaryAgents = computed(() => agents().map(agent => ({ name: text(agent.name), mode: agent.mode === 'primary' ? 'primary' as const : agent.mode === 'all' ? 'all' as const : undefined })));
  const agentLabel = () => agent() ? getAgentDisplayName(primaryAgents(), agent()) : t('chat.modelControls.selectAgent');
  const modelID = () => text(model().id);
  const providerID = () => text(model().providerID);
  const displayName = () => getProviderModelDisplayName(catalog()?.providers().find(provider => provider.id === providerID()), modelID());
  const modelLoading = () => selectionLoading() || catalog()?.busy() !== false;
  const modelUnavailable = () => !ready() || !catalog()?.providersReady();
  function open(mode: 'model' | 'agent') {
    if (!current()) return;
    if (sheet.native) sheet.reset();
    chatPressFeedback();
    if (!ready() && !selectionLoading()) void load();
    props.onOpenChange(mode);
  }
  function chooseModel(ref: ModelRef) {
    const modelCatalog = catalog(), hostOperation = captureHostOperation(scope.remote);
    if (!current() || !ready() || !modelCatalog || !hostOperation.current()) return;
    const next = { providerID: ref.providerID, id: ref.modelID, ...(ref.variant ? { variant: ref.variant } : {}) };
    const agentName = agent();
    serial++; optimisticModel.set(next); notice.set(null);
    // The write starts at once; only the latest one is awaited by send and may settle the display.
    const write = hostOperation.request(`${sessionPath(scope.id, 'model')}?${query(scope.directory)}`, 'POST', { model: next }).then(() => true, () => false);
    modelWrite = write;
    props.onModelWrite?.(write);
    props.onOpenChange(null);
    void write.then(confirmed => {
      if (!alive || modelWrite !== write) return;
      modelWrite = undefined;
      if (confirmed && hostOperation.current()) {
        applyAuthority({ ...selected(), model: next });
        const memory = openModelVariantMemory(hostOperation.scope ? { hostID: scope.remote ? JSON.stringify([hostOperation.scope.hostID, scope.remote.hubId, scope.remote.hostId, scope.remote.instanceId]) : hostOperation.scope.hostID, directory: scope.directory, sessionID: scope.id } : null);
        const persist = async () => {
          if (!hostOperation.current()) return;
          await Promise.all([memory.save(agentName, ref, hostOperation.current), modelCatalog.persistPreference('recent', ref, hostOperation.current, hostOperation.request)]);
        };
        preferencesWrites = preferencesWrites.then(persist).catch(() => {});
      }
      // A failed switch falls back to the Host's selection without a notice.
      optimisticModel.set(null);
      props.onModelWrite?.(undefined);
      if (current()) void load();
    });
  }
  async function cycleAgent() {
    if (!operations.current() || pending() || optimisticModel() || !ready() || props.open !== null) return;
    chatPressFeedback();
    const lane = operations.capture(), request = lane.request;
    const current = (ticket = page) => alive && lane.current() && ticket === page;
    const ticket = page, operation = ++mutation;
    if (primaryAgents().length === 0) {
      pending.set(true);
      try { await loadAgents(lane); } finally { if (current(ticket) && operation === mutation) pending.set(false); }
      if (!current(ticket) || operation !== mutation) return;
    }
    const next = getCycledPrimaryAgentName(primaryAgents(), agent());
    if (!next) return;
    pending.set(true); notice.set(null);
    try {
      await request(`${sessionPath(props.target.id, 'agent')}?${query(props.target.directory)}`, 'POST', { agent: next });
      if (!current(ticket) || operation !== mutation) return;
      // A completed write is not the display authority; always read it back.
      if (!await load()) throw new Error(t('assistants.composer.selectionSaveFailed'));
    } catch {
      if (current(ticket) && operation === mutation) {
        notify({ kind: 'error', title: t('assistants.composer.selectionSaveFailed') });
        await load(true);
      }
    } finally { if (current(ticket) && operation === mutation) pending.set(false); }
  }
  return <NativeComposerSelectionControls agentID="chat-agent-selection" modelID="chat-selection" labelID="chat-agent-cycle-label"
    agent={agent()} agentLabel={agentLabel()} agentAccessibilityLabel={agent() || t('sessions.scheduledTasks.editor.agent.label')} agentLabelVisible={labelVisible()}
    agentDisabled={pending() || !!optimisticModel() || !ready() || !current()} onCycle={() => { void cycleAgent(); }} onOpen={open}
    model={{ providerID: providerID(), modelID: modelID(), variant: text(model().variant) }} modelLabel={displayName() || t('chat.modelControls.selectModel')}
    modelLoading={modelLoading()} modelUnavailable={modelUnavailable()} modelDisabled={modelLoading()} active={props.active}>
    <NativeToast testID="composer-selection-toast" active={props.active && !props.onNotify} message={notice()} />
    <Sheet detent={sheet.detent()} onDetentChange={sheet.onDetentChange} detents={[.72, .98]} open={props.open !== null && props.active} closeOnSwipe onOpenChange={event => { if (!event.open) props.onOpenChange(null); }}
      onDismissing={event => {
        if (event.interactive && props.open !== null) { leaving.set(props.open); props.onOpenChange(null); }
        if (props.open === null) props.onDismissing?.();
      }}
      onClose={() => {
        leaving.set(null);
        if (props.open !== null) return;
        if (sheet.native) sheet.reset();
        const openProviders = openProvidersAfterClose; openProvidersAfterClose = false;
        props.onClosed?.();
        if (openProviders && current()) props.onOpenProviders?.();
      }} popupClass="bg-background rounded-t-3xl" popupStyle={sheet.native ? androidFloatingSurface(token('background')) : { height: sheet.height() }} backdropClass="bg-background/50">
      <If when={shown() !== null}>
        <ChatModels target={props.target} initialTab={shown() || 'model'} embedded sheet={sheet} sessionSelection={shown() === 'model' ? { value: visibleSelection, ready, loading: selectionLoading, reload: load, choose: chooseModel, catalogScope } : undefined}
          onOpenProviders={props.onOpenProviders ? () => { if (!current()) return; openProvidersAfterClose = true; props.onOpenChange(null); } : undefined}
          onDone={() => { props.onOpenChange(null); void load(); }} />
      </If>
    </Sheet>
  </NativeComposerSelectionControls>;
}
