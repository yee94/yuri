import { mobilePressClass } from './mobile-press-motion';
import { cleanup, computed, effect, lifecycle, platform, reduceMotion, Text, token, untracked, View, type JSX } from 'nsh';
import { Button } from 'nsh/base';
import { chatPressFeedback } from './chat-haptics';
import { NativeSheet as Sheet } from './native-sheet';
import { NativeToast, type ToastMessage } from './error-notice';
import { androidFloatingSurface } from './glass-surface';
import { getProviderModelDisplayName } from '../ui/src/lib/modelDisplay';
import { getAgentDisplayName, getCycledPrimaryAgentName, isPrimaryMode } from '../ui/src/components/chat/mobileControlsUtils';
import { LONG_PRESS_MOVE_PX, LONG_PRESS_MS } from '../ui/src/lib/touch-gestures/tap';
import { ChatModels } from './chat-models';
import { NativeTerminalLogo } from './terminal-logo';
import { compactVariantLabel, variantHostID, wireModelOf, type ModelRef } from './chat-models-helpers';
import { createModelPickerSheet } from './model-picker-presentation';
import { AGENT_CYCLE_LABEL_HOLD_MS, NativeAgentAvatar, NativeAgentCycleLabel, NativeModelLogo } from './chat-identity';
import { t } from './i18n';
import { createRuntimeEvent, createScopeLane, createStore, createTimeout } from './kit';
import { query, sessionPath } from './runtime';
import { composerModelLabel, terminalModelLabel, terminalName, eventSessionID, list, record, text, unwrap, type ChatTarget, type Row } from './model';
import { app, captureHostOperation } from './state';
import { nativeCatalogCache } from './catalog-cache';
import { catalogHydrationRevision, persistCatalogAgents, persistSessionSelection, stableCatalogScope } from './catalog-persistence';
import { createNewSessionCatalog } from './new-session-selection';
import { openModelVariantMemory } from './model-variant-memory';
import { Icon } from './Icon';
import { nativeDensity } from './appearance';
import { nativeControlScale } from './native-density';
import { createAgentPress, projectDraftAgent } from './new-session-ui-helpers';

export function NativeComposerSelectionControls(props: {
  agentID: string; modelID: string; labelID?: string; agent: string; agentLabel: string; agentAccessibilityLabel: string; agentLabelVisible: boolean; agentDisabled: boolean;
  model: ModelRef; modelLabel: string; modelLoading: boolean; modelUnavailable: boolean; modelDisabled: boolean; error?: string; active?: boolean;
  onCycle: () => void; onOpen: (mode: 'model' | 'agent') => void; children?: JSX.Element;
}) {
  const android = platform.os === 'android', controlH = (android ? 26 : 44) * nativeControlScale, logo = android ? 16 : 18;
  const terminal = computed(() => terminalName(props.model.providerID));
  const engine = computed(() => terminal() ? props.modelLabel : undefined);
  const agentW = (android ? 24 : 32) * nativeControlScale, vSlop = { top: 5, bottom: 5 }, effort = computed(() => engine() ? '' : compactVariantLabel(props.model.variant));
  const holdTimer = createTimeout(), press = createAgentPress({ enabled: () => !props.agentDisabled, cycle: () => terminal() ? props.onOpen('agent') : props.onCycle(), open: () => props.onOpen('agent'), schedule: work => { holdTimer.schedule(work, LONG_PRESS_MS); return holdTimer; }, cancelTimer: () => holdTimer.clear() });
  let origin: { x: number; y: number } | undefined;
  effect(() => { if (props.agentDisabled) press.cancel(); }); cleanup(press.cancel);
  return <View class="flex-row items-center android:min-h-9" style={{ flexShrink: 1, minWidth: 0, gap: nativeDensity().chat.actions.gap }}>
    <View class="android:min-h-9 android:justify-center" focusable={false} onTouchStartCapture={e => { origin = { x: e.pageX, y: e.pageY }; }} onTouchMoveCapture={e => { if (e.touches.length > 1 || (origin && Math.hypot(e.pageX - origin.x, e.pageY - origin.y) > LONG_PRESS_MOVE_PX)) press.cancel(); }} onTouchCancel={press.cancel} onMouseLeave={press.cancel}>
      <Button testID={props.agentID} class={`flex-row items-center rounded-lg ${mobilePressClass('control')} disabled:opacity-40`} style={{ height: controlH }} hitSlop={android ? vSlop : { left: 9, right: 3 }} disabled={props.agentDisabled} accessibilityLabel={terminal() ? t('chat.modelControls.selectAgent') : props.agentAccessibilityLabel} onPressDown={press.down} onPressUp={press.up} onPress={press.press}>
        <View class="items-center justify-center" style={{ width: agentW, height: controlH }}>
          <If when={terminal()} else={<If when={props.agent} else={<Icon name="user" size={logo} />}><NativeAgentAvatar name={props.agent} size={logo * nativeControlScale} /></If>}>
            <NativeTerminalLogo engine={terminal()!} size={logo * nativeControlScale} />
          </If>
        </View>
        <NativeAgentCycleLabel testID={props.labelID} agent={props.agent} label={props.agentLabel} visible={!terminal() && props.agentLabelVisible} />
      </Button>
    </View>
    <Button testID={props.modelID} class={`flex-row items-center gap-1 rounded-lg ${mobilePressClass('control')}`} style={{ height: controlH, maxWidth: 192, flexShrink: 1, minWidth: 0 }} hitSlop={android ? vSlop : { left: 3, right: 3 }} disabled={props.modelDisabled} accessibilityLabel={engine() || (props.modelLoading ? t('common.loading') : `${props.modelLabel}${effort() ? ` ${effort()}` : ''}`)} onPress={() => props.onOpen('model')}>
      <If when={!engine()}>
        <If when={props.modelLoading} else={<NativeModelLogo modelID={props.model.modelID} providerID={props.model.providerID} size={logo * nativeControlScale} />}><View class={props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="loader-4" color={token('muted-foreground')} size={16} /></View></If>
      </If>
      <Text class={!engine() && props.modelLoading ? 'text-muted-foreground' : 'text-foreground'} style={{ fontSize: android ? 11 : 12, lineHeight: 16, fontWeight: '500', maxWidth: 144, minWidth: 0, flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>{composerModelLabel(engine()) || props.modelLabel}</Text>
      <If when={!!effort() && !props.modelLoading}><Text class="text-muted-foreground" style={{ fontSize: 11, lineHeight: 14, fontWeight: '300', flexShrink: 0, numberOfLines: 1 }}>{effort()}</Text></If>
    </Button>
    {props.children}
  </View>;
}

export function NativeComposerSelection(props: {
  target: ChatTarget; active: boolean; open: 'model' | 'agent' | null; onOpenChange: (v: 'model' | 'agent' | null) => void; onClosed?: () => void;
  /** The closed selector is leaving; follow-up work can overlap its exit. */
  onDismissing?: () => void; onSelection?: (authority: Row) => void; onModelWrite?: (pending: Promise<boolean> | undefined) => void; onOpenProviders?: () => void; onNotify?: (message: ToastMessage) => void;
}) {
  const operations = createScopeLane({ active: () => props.active, remote: props.target.remote }), scope = { ...props.target };
  const [state, setState] = createStore({
    selected: {} as Row, agents: [] as Row[], notice: null as ToastMessage | null, catalog: null as ReturnType<typeof createNewSessionCatalog> | null,
    optimisticModel: null as Row | null, selectionLoading: true, ready: false, pending: false, labelVisible: false,
    // A committed swipe closes the intent early; its content stays until the sheet is gone.
    leaving: null as 'model' | 'agent' | null,
  });
  const notify = (m: ToastMessage) => { if (props.onNotify) props.onNotify(m); else setState('notice', m); };
  const sheet = createModelPickerSheet(() => props.onOpenChange(null), platform.os === 'android'), labelTimer = createTimeout();
  let catalogScope: string | undefined, selectionKey: string | undefined, modelWrite: Promise<boolean> | undefined, preferencesWrites = Promise.resolve();
  let openProvidersAfterClose = false, alive = true, serial = 0, page = 0, mutation = 0, hydrated = false, needsAuthoritySync = false;
  const shown = () => props.active ? props.open ?? state.leaving() : null, agentsKey = () => JSON.stringify([catalogScope, scope.directory, 'agents']);
  effect(() => { if (!sheet.native && props.open === null) sheet.reset(); });
  const current = (ticket = page) => alive && operations.current() && ticket === page && props.target.kind === scope.kind && props.target.id === scope.id && props.target.directory === scope.directory;
  const clearLabel = () => { labelTimer.clear(); setState('labelVisible', false); };

  function applyAuthority(authority: Row) {
    const prev = text(state.selected().agent), next = text(authority.agent);
    setState('selected', authority);
    if (selectionKey) {
      const m = record(authority.model), snapshot = { id: scope.id, agent: next, model: { providerID: text(m.providerID), id: text(m.id), variant: text(m.variant) } };
      nativeCatalogCache.write(selectionKey, snapshot); persistSessionSelection(catalogScope, selectionKey, snapshot);
    }
    props.onSelection?.(authority);
    if (!hydrated || !prev || !next) { hydrated = true; clearLabel(); return; }
    if (prev === next) return;
    clearLabel(); setState('labelVisible', true);
    const ticket = page;
    // Same hold and symmetric expand/collapse duration as Web AgentCycleLabel.
    labelTimer.schedule(() => { if (current(ticket)) setState('labelVisible', false); }, AGENT_CYCLE_LABEL_HOLD_MS);
  }

  async function load(preserveError = false): Promise<boolean> {
    if (!operations.current() || state.optimisticModel()) return false;
    const lane = operations.capture(), attempt = ++serial, ticket = page, valid = () => alive && lane.current() && ticket === page;
    if (!state.ready()) setState('selectionLoading', true);
    try {
      const authority = record(unwrap(await lane.request(`/api/session/${encodeURIComponent(scope.id)}?${query(scope.directory)}`)));
      if (!valid() || attempt !== serial) return false;
      if (authority.id !== props.target.id) throw new Error(t('native.feedback.operation'));
      applyAuthority(authority); setState({ ready: true, ...(!preserveError ? { notice: null } : {}) }); return true;
    } catch { return false; }
    finally { if (valid() && attempt === serial) setState('selectionLoading', false); }
  }

  function hydrateCache(reset: boolean) {
    if (!catalogScope) return;
    state.catalog()?.syncFromCache?.();
    const cached = selectionKey ? nativeCatalogCache.peek<Row>(selectionKey) : undefined, cachedAgents = nativeCatalogCache.peek<Row[]>(agentsKey());
    if (reset) {
      setState({ optimisticModel: null, notice: null, selected: cached ?? {}, ready: !!cached, agents: cachedAgents ?? [] });
      props.onModelWrite?.(undefined); if (cached) props.onSelection?.(cached);
    } else {
      if (cached && !state.ready()) { setState({ selected: cached, ready: true, selectionLoading: false }); props.onSelection?.(cached); }
      if (state.agents().length === 0 && cachedAgents?.length) setState('agents', cachedAgents);
    }
  }
  effect(() => { catalogHydrationRevision(); untracked(() => hydrateCache(false)); });

  async function loadAgents(lane: ReturnType<typeof operations.capture>) {
    try {
      const value = unwrap(await lane.request(`/api/agent?location%5Bdirectory%5D=${encodeURIComponent(scope.directory)}`));
      if (!lane.current() || !Array.isArray(value)) return;
      const next = list(value).filter(a => a.hidden !== true && isPrimaryMode(typeof a.mode === 'string' ? a.mode : undefined) && text(a.name)).map(projectDraftAgent);
      setState('agents', next);
      if (catalogScope) { nativeCatalogCache.write(agentsKey(), next); persistCatalogAgents(catalogScope, scope.directory, next); }
    } catch { /* preserve existing cached agents */ }
  }

  effect(() => {
    const active = props.active && operations.current();
    untracked(() => {
      if (!active && (state.pending() || !!state.optimisticModel())) needsAuthoritySync = true;
      page++; serial++; mutation++; setState('pending', false); clearLabel(); state.catalog()?.dispose();
      if (!active) { props.onOpenChange(null); return; }
      const lane = operations.capture();
      const nextScope = stableCatalogScope(app.connection(), scope.remote) ?? JSON.stringify(scope.remote ? [lane.scope, scope.remote] : lane.scope ?? [app.connection()?.id, lane.generation]);
      if (nextScope !== catalogScope) { hydrated = false; needsAuthoritySync = false; modelWrite = undefined; preferencesWrites = Promise.resolve(); catalogScope = nextScope; selectionKey = JSON.stringify([catalogScope, scope.directory, 'session-selection', scope.id]); hydrateCache(true); }
      setState('selectionLoading', !state.ready());
      const modelCatalog = createNewSessionCatalog(scope.directory, lane.current, lane.request, catalogScope, !!scope.remote);
      setState('catalog', modelCatalog);
      // Only fetch cold metadata automatically; warm/persisted catalogs refresh via SWR when the user opens the sheet.
      if (!modelCatalog.providersReady()) void modelCatalog.load('model');
      if (state.agents().length === 0) void loadAgents(lane);
      if (!state.ready() || needsAuthoritySync) { needsAuthoritySync = false; hydrated = false; void load(); }
    });
  });

  createRuntimeEvent({
    key: 'any', debounceMs: 120, active: () => current(),
    match: e => (!e.directory || e.directory === props.target.directory) && ((e.type === 'reconnected' && !(state.ready() && state.catalog()?.providersReady() && state.agents().length > 0)) || (/^session\.(updated|model\.|agent\.)/.test(e.type) && eventSessionID(e) === props.target.id)),
  }, events => {
    if (!current()) return;
    if (events.some(e => e.type === 'reconnected')) { if (!state.catalog()?.providersReady()) void state.catalog()?.load('model'); if (state.agents().length === 0) void loadAgents(operations.capture()); if (!state.ready()) void load(); }
    if (events.some(e => e.type !== 'reconnected')) void load();
  });
  cleanup(() => { alive = false; page++; serial++; mutation++; state.catalog()?.dispose(); });

  const visibleSelection = () => state.optimisticModel() ? { ...state.selected(), model: state.optimisticModel() } : state.selected();
  const model = () => record(visibleSelection().model), agent = () => text(state.selected().agent), modelID = () => text(model().id), providerID = () => text(model().providerID);
  const primaryAgents = computed(() => state.agents().map(a => ({ name: text(a.name), mode: a.mode === 'primary' ? 'primary' as const : a.mode === 'all' ? 'all' as const : undefined })));
  const modelLoading = () => state.selectionLoading() || state.catalog()?.busy() !== false;

  const open = (mode: 'model' | 'agent') => { if (!current()) return; if (sheet.native) sheet.reset(); chatPressFeedback(); if (!state.ready() && !state.selectionLoading()) void load(); props.onOpenChange(mode); };
  function chooseModel(ref: ModelRef) {
    const modelCatalog = state.catalog(), hostOp = captureHostOperation(scope.remote);
    if (!current() || !state.ready() || !modelCatalog || !hostOp.current()) return;
    const next = wireModelOf(ref), agentName = agent();
    serial++; setState({ optimisticModel: next, notice: null });
    // The write starts at once; only the latest one is awaited by send and may settle the display.
    const write = hostOp.request(`${sessionPath(scope.id, 'model')}?${query(scope.directory)}`, 'POST', { model: next }).then(() => true, () => false);
    modelWrite = write; props.onModelWrite?.(write); props.onOpenChange(null);
    void write.then(ok => {
      if (!alive || modelWrite !== write) return;
      modelWrite = undefined;
      if (ok && hostOp.current()) {
        applyAuthority({ ...state.selected(), model: next });
        if (!terminalName(next.providerID)) {
          const memory = openModelVariantMemory(hostOp.scope ? { hostID: variantHostID(hostOp.scope.hostID, scope.remote), directory: scope.directory, sessionID: scope.id } : null);
          preferencesWrites = preferencesWrites.then(async () => { if (hostOp.current()) await Promise.all([memory.save(agentName, ref, hostOp.current), modelCatalog.persistPreference('recent', ref, hostOp.current, hostOp.request)]); }).catch(() => {});
        }
      }
      // A failed switch falls back to the Host's selection without a notice.
      setState('optimisticModel', null); props.onModelWrite?.(undefined);
      if (current()) void load();
    });
  }
  async function selectAgent(next: string) {
    const lane = operations.capture();
    if (terminalName(providerID())) throw new Error(t('common.unavailable'));
    const write = lane.request(`${sessionPath(scope.id, 'agent')}?${query(scope.directory)}`, 'POST', { agent: next });
    const pending = write.then(() => lane.current(), () => false);
    modelWrite = pending; props.onModelWrite?.(pending);
    try { await write; }
    finally {
      if (alive && modelWrite === pending) { modelWrite = undefined; props.onModelWrite?.(undefined); }
    }
  }
  async function cycleAgent() {
    if (!operations.current() || state.pending() || state.optimisticModel() || !state.ready() || props.open !== null) return;
    chatPressFeedback();
    const lane = operations.capture(), ticket = page, op = ++mutation, valid = () => alive && lane.current() && ticket === page && op === mutation;
    if (primaryAgents().length === 0) { setState('pending', true); try { await loadAgents(lane); } finally { if (valid()) setState('pending', false); } if (!valid()) return; }
    const next = getCycledPrimaryAgentName(primaryAgents(), agent()); if (!next) return;
    setState({ pending: true, notice: null });
    try {
      await selectAgent(next);
      if (!valid()) return;
      // A completed write is not the display authority; always read it back.
      if (!await load()) throw new Error(t('common.unavailable'));
    } catch { if (valid()) { notify({ kind: 'error', title: t('common.unavailable') }); await load(true); } }
    finally { if (valid()) setState('pending', false); }
  }

  return <NativeComposerSelectionControls agentID="chat-agent-selection" modelID="chat-selection" labelID="chat-agent-cycle-label"
    agent={agent()} agentLabel={agent() ? getAgentDisplayName(primaryAgents(), agent()) : t('chat.modelControls.selectAgent')} agentAccessibilityLabel={agent() || t('sessions.scheduledTasks.editor.agent.label')} agentLabelVisible={state.labelVisible()}
    agentDisabled={state.pending() || !!state.optimisticModel() || !state.ready() || !current()} onCycle={() => { void cycleAgent(); }} onOpen={open}
    model={{ providerID: providerID(), modelID: modelID(), variant: text(model().variant) }} modelLabel={state.catalog()?.terminalLabel(providerID(), modelID()) || terminalModelLabel(providerID(), modelID()) || getProviderModelDisplayName(state.catalog()?.providers().find(p => p.id === providerID()), modelID()) || t('chat.modelControls.selectModel')}
    modelLoading={modelLoading()} modelUnavailable={!state.ready() || !state.catalog()?.providersReady()} modelDisabled={modelLoading()} active={props.active}>
    <NativeToast testID="composer-selection-toast" active={props.active && !props.onNotify} message={state.notice()} />
    <Sheet detent={sheet.detent()} onDetentChange={sheet.onDetentChange} detents={[.72, .98]} open={props.open !== null && props.active} closeOnSwipe onOpenChange={e => { if (!e.open) props.onOpenChange(null); }}
      onDismissing={e => { if (e.interactive && props.open !== null) { setState('leaving', props.open); props.onOpenChange(null); } if (props.open === null) props.onDismissing?.(); }}
      onClose={() => { setState('leaving', null); if (props.open !== null) return; if (sheet.native) sheet.reset(); const openProviders = openProvidersAfterClose; openProvidersAfterClose = false; props.onClosed?.(); if (openProviders && current()) props.onOpenProviders?.(); }}
      popupClass="bg-background rounded-t-3xl" popupStyle={sheet.native ? androidFloatingSurface(token('background')) : { height: sheet.height() }} backdropClass="bg-background/50">
      <If when={shown() !== null}>
        <ChatModels target={props.target} onSelectAgent={selectAgent} initialTab={shown() || 'model'} embedded sheet={sheet} sessionSelection={{ value: visibleSelection, ready: state.ready, loading: state.selectionLoading, reload: load, choose: chooseModel, catalogScope }} onOpenProviders={props.onOpenProviders ? () => { if (!current()) return; openProvidersAfterClose = true; props.onOpenChange(null); } : undefined} onDone={() => { props.onOpenChange(null); void load(); }} />
      </If>
    </Sheet>
  </NativeComposerSelectionControls>;
}
