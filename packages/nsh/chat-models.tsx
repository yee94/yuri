import { cleanup, colorScheme, computed, effect, keymap, List, locale, platform, safeArea, signal, Scroll, Text, token, untracked, View, type ListRef, type ScrollEvent, type ScrollRef, type ViewRef } from 'nsh';
import { Button, Input } from 'nsh/base';
import { NavPage } from './navigation-page';
import { chatPressFeedback } from './chat-haptics';
import { NativeSheetSearch } from './sheet-search';
import { createNewSessionCatalog } from './new-session-selection';
import { language, t } from './i18n';
import { app, captureHostOperation, captureHostRequest, epoch } from './state';
import { assistantPath, query, sessionPath } from './runtime';
import { list, record, text, unwrap, type ChatTarget, type Row } from './model';
import { Icon } from './Icon';
import { NativeAgentAvatar, NativeModelLogo, nativeAgentAccent } from './chat-identity';
import { NativeProviderLogo } from './provider-logo';
import { NativeModelPickerHandle, NativeModelVariants, NativeModelVariantHeader, type ModelPickerSheet } from './model-picker-presentation';
import { openModelVariantMemory, rememberedModelVariant } from './model-variant-memory';
import { variantLabel as formatPickerVariantLabel } from './chat-models-helpers';
import { contextLabel, modelCapabilities, modelKey, modelLabel, modelPickerVariantOptions, modelRefs, modelVariants, pickerBrowseRows, pickerLists, pickerModelRows, pickerModels, rankPickerSearchEntries, rankedPickerGroups, resolvedVariant, sameModel, type ModelRef, type PickerModel, type PickerRow } from './chat-models-helpers';
import { NativeNewSessionInputAX } from './new-session-native-owners';
import type { NativeNewSessionOwner } from './new-session';
import { agentDraftSelection, draftAgentLabel } from './new-session-ui-helpers';
import { desktopOpenSettings } from './desktop-state';
import {
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassKbdStyle,
} from './desktop-theme';

const rowClass = 'min-h-11 px-2 py-2 flex-row items-center gap-2 active:bg-accent disabled:opacity-40';
const modelRowHeight = 54.5;
const desktopRowInstantStyle = { transitionDuration: '0ms' as const };
const desktopModelButtonStyle = { minHeight: 28, paddingVertical: 0, transitionDuration: '0ms' as const };
const desktopVariantButtonStyle = { height: 22, paddingHorizontal: 6, borderRadius: 6, borderWidth: 0, transitionDuration: '0ms' as const };
const desktopFavoriteButtonStyle = { width: 24, height: 24, borderRadius: 6, borderWidth: 0, transitionDuration: '0ms' as const };

function DesktopGlassSearch(props: {
  testID: string;
  value: string;
  readonly?: boolean;
  onChange: (event: { value: string }) => void;
  placeholder: string;
  accessibilityLabel: string;
  onClear: () => void;
}) {
  return (
    <View
      style={{
        height: 34,
        paddingHorizontal: 10,
        gap: 7,
        borderRadius: 10,
        borderWidth: 0,
        backgroundColor: desktopGlassInsetFill(),
        flexDirection: 'row',
        alignItems: 'center',
      }}
    >
      <Icon name="search" size={14} color={token('muted-foreground')} />
      <Input
        testID={props.testID}
        value={props.value}
        readonly={props.readonly}
        onChange={props.onChange}
        placeholder={props.placeholder}
        accessibilityLabel={props.accessibilityLabel}
        class="flex-1 bg-transparent text-foreground"
        style={{
          height: 32,
          fontSize: 12.5,
          placeholderColor: token('muted-foreground'),
          paddingHorizontal: 0,
          borderWidth: 0,
        }}
        returnKeyType="search"
        autoCapitalize="none"
        autoCorrect={false}
      />
      <If when={!!props.value}>
        <Button
          testID="model-search-clear"
          style={{
            width: 22,
            height: 22,
            borderRadius: 6,
            borderWidth: 0,
            alignItems: 'center',
            justifyContent: 'center',
          }}
          hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
          accessibilityLabel={t('chat.modelControls.clearSearch')}
          onPress={props.onClear}
        >
          <Icon name="close-circle" size={14} color={token('muted-foreground')} />
        </Button>
      </If>
    </View>
  );
}

type ModelPickerSource = { target: ChatTarget; draft?: never; sessionSelection?: {
  value: () => Row; ready: () => boolean; loading: () => boolean; reload: () => Promise<boolean>; choose: (ref: ModelRef) => void; catalogScope?: string;
}; active?: () => boolean } | { target?: never; sessionSelection?: never; draft: Pick<NativeNewSessionOwner, 'directory' | 'current' | 'selection' | 'select'> & Partial<Pick<NativeNewSessionOwner, 'remoteProject' | 'captureOperation'>> & { status: () => ReturnType<NativeNewSessionOwner['status']> }; active: () => boolean };

/** The picker renders the same controls for a draft, a session, and an assistant. */
export function ChatModels(props: ModelPickerSource & { onDone: () => void; onCycleAgent?: (dir: 1 | -1) => void | Promise<void>; initialTab?: 'model' | 'agent'; embedded?: boolean; sheet?: ModelPickerSheet }) {
  const generation = epoch(), tab = props.initialTab ?? 'model';
  const draft = props.draft, target = props.target;
  const remote = draft?.remoteProject?.remote ?? target?.remote;
  const remoteOperation = remote ? draft?.captureOperation?.() ?? captureHostOperation(remote) : undefined;
  const request = remoteOperation?.request ?? captureHostRequest();
  const directory = draft?.directory ?? target!.directory;
  let alive = true, attempt = 0;
  let retryOperation: (() => Promise<void>) | undefined;
  cleanup(() => { alive = false; attempt++; });
  const isActive = () => (props.active ? props.active() : true);
  const current = () => alive && epoch() === generation && (!remoteOperation || remoteOperation.current()) && isActive() && (!props.draft || props.draft.current());
  const sessionSelection = props.sessionSelection;
  const catalog = createNewSessionCatalog(directory, current, request, sessionSelection?.catalogScope ?? (remote ? JSON.stringify([app.runtimeScope(), remote]) : app.runtimeScope() ? JSON.stringify(app.runtimeScope()) : undefined), !!remote);
  cleanup(catalog.dispose);
  const { providers, agents, preferences, preferencesReady, partial } = catalog;
  const localSelection = signal<Row>({}), localSelectionReady = signal(false);
  const selection = draft?.selection ?? sessionSelection?.value ?? localSelection;
  const selectionReady = draft ? () => draft.status() === 'ready' : sessionSelection?.ready ?? localSelectionReady;
  const search = signal(''), expandedModel = signal('');
  const readingSelection = signal(false), pending = signal(false), error = signal('');
  const loading = () => catalog.busy() || (draft ? draft.status() === 'loading' : sessionSelection?.loading() ?? readingSelection());
  const loadError = () => error() || (!loading() && !selectionReady() ? t('common.unavailable') : '');
  const variantTarget = signal<PickerModel | null>(null), memory = signal<Row>({});
  const variantMemory = openModelVariantMemory(target?.kind === 'session' && app.runtimeScope() ? { hostID: remote ? JSON.stringify([app.runtimeScope()!.hostID, remote.hubId, remote.hostId, remote.instanceId]) : app.runtimeScope()!.hostID, directory, sessionID: target.id } : null);
  const selectedModel = (): ModelRef => {
    const value = record(selection());
    const model = target?.kind === 'assistant' ? { providerID: value.providerID, id: value.modelID, variant: value.variant } : record(value.model);
    return { providerID: text(model.providerID), modelID: text(model.id), ...(text(model.variant) ? { variant: text(model.variant) } : {}) };
  };
  async function load(preserveError = false) {
    const serial = ++attempt;
    if (!current()) return;
    readingSelection.set(!selectionReady()); if (!preserveError) error.set('');
    const applySelection = async () => {
      if (!target) return;
      if (sessionSelection) {
        if (!selectionReady() && !sessionSelection.loading()) await sessionSelection.reload();
        return;
      }
      const value = target.kind === 'session'
        ? await request(`/api/session/${encodeURIComponent(target.id)}?${query(directory)}`)
        : await request('/api/yuri/assistants/snapshot');
      if (!current() || serial !== attempt) return;
      const result = target.kind === 'session' ? record(unwrap(value)) : list(record(value).assistants).find(bot => bot.id === target.id);
      if (!result || result.id !== target.id) throw new Error(t('assistants.state.invalidConfiguration'));
      localSelection.set(result); localSelectionReady.set(true); readingSelection.set(false);
    };
    const results = await Promise.allSettled([
      catalog.load(tab),
      applySelection(),
      tab === 'model' ? variantMemory.read().then(value => { if (current() && serial === attempt) memory.set(record(value)); }) : Promise.resolve(),
    ]);
    if (!current() || serial !== attempt) return;
    const failures: string[] = [];
    for (const result of results) {
      if (result.status === 'rejected') { failures.push(String(result.reason instanceof Error ? result.reason.message : result.reason)); continue; }
    }
    if (catalog.error()) failures.push(catalog.error());
    if (failures.length) error.set([preserveError ? error() : '', ...failures].filter(Boolean).join('\n'));
    readingSelection.set(false);
  }
  const entries = computed(() => tab === 'model' && preferencesReady() ? pickerModels(providers(), preferences()) : []);
  const lists = computed(() => pickerLists(entries(), preferences(), selectedModel()));
  const groups = computed(() => rankedPickerGroups(entries(), '', preferences(), selectedModel()));
  const hasQuery = computed(() => search().trim().length > 0);
  const results = computed(() => hasQuery() ? rankPickerSearchEntries(entries(), search().trim(), preferences(), selectedModel()) : []);
  const rows = computed(() => hasQuery() ? pickerModelRows('search', results())
    : pickerBrowseRows(lists(), groups(), { favorites: t('chat.modelControls.favorites'), recents: t('chat.modelControls.recent') }));
  const activeProvider = signal<string | null>(null);
  let topRow: PickerRow | undefined, scrollTop = 0;
  let modelList: ListRef | null = null;
  const railRefs = new Map<string | null, ViewRef>();
  let modelScroll: ScrollRef | null = null;
  let railPin: { offset?: number } | undefined;
  const setActiveProvider = (providerID: string | null) => {
    if (activeProvider() === providerID) return;
    activeProvider.set(providerID);
    railRefs.get(providerID)?.reveal({ vertical: 'nearest', animated: false });
  };
  const jumpToProvider = (providerID: string | null) => {
    const index = providerID === null ? 0 : rows().findIndex(row => row.section === 'provider' && row.providerID === providerID);
    if (hasQuery() || index < 0) return;
    railPin = {};
    setActiveProvider(providerID);
    if (providerID === null) modelScroll?.scrollTo({ y: 0, animated: false });
    else modelList?.scrollToIndex({ index, animated: false });
  };
  const updateSearch = (value: string) => {
    if (value === search()) return;
    search.set(value);
    expandedModel.set('');
    railPin = undefined;
    setActiveProvider(null);
    modelScroll?.scrollTo({ y: 0, animated: false });
  };
  const followTopRow = () => {
    if (variantTarget() || hasQuery() || railPin) return;
    setActiveProvider(scrollTop > 1 && topRow?.section === 'provider' ? topRow.providerID ?? null : null);
  };
  const onModelScroll = ({ offset }: ScrollEvent) => {
    scrollTop = offset.y;
    if (tab !== 'model' || variantTarget() || hasQuery()) return;
    if (railPin) {
      railPin.offset ??= offset.y;
      if (Math.abs(offset.y - railPin.offset) < 2) return;
      railPin = undefined;
    }
    followTopRow();
  };
  const filteredAgents = computed(() => tab === 'agent' ? agents().filter(agent => `${text(agent.name)} ${text(agent.displayName)} ${text(agent.description)}`.toLocaleLowerCase().includes(search().trim().toLocaleLowerCase())) : []);
  const favorite = (entry: ModelRef) => modelRefs(preferences().favoriteModels).some(ref => sameModel(ref, entry));
  const resolveVariant = (entry: PickerModel, clickRemembered = false) => resolvedVariant(entry, selectedModel(), preferences(), clickRemembered, draft ? text(preferences().defaultVariant) : rememberedModelVariant(memory(), text(selection().agent), entry));
  const displayVariant = (entry: PickerModel, showProvider = false) => resolveVariant(entry, showProvider && !sameModel(entry, selectedModel()));
  const persistPreference = catalog.persistPreference;
  async function toggleFavorite(entry: PickerModel) {
    if (!current() || pending() || loading() || !preferencesReady() || retryOperation) return;
    pending.set(true); error.set(''); retryOperation = undefined;
    const remembered = modelRefs(preferences().favoriteModels).find(ref => sameModel(ref, entry))?.variant ?? modelRefs(preferences().recentModels).find(ref => sameModel(ref, entry))?.variant;
    const variant = sameModel(entry, selectedModel()) ? selectedModel().variant : remembered;
    const ref = { providerID: entry.providerID, modelID: entry.modelID, ...(variant ? { variant } : {}) };
    try { await persistPreference('favorite', ref); }
    catch (cause) { if (current()) { error.set(cause instanceof Error ? cause.message : String(cause)); await load(true); } }
    finally { if (current()) pending.set(false); }
  }
  async function save(body: { model?: { providerID: string; id: string; variant?: string }; agent?: string }) {
    if (!current() || pending() || loading() || !selectionReady() || retryOperation) return;
    pending.set(true); error.set(''); retryOperation = undefined;
    try {
      if (draft) {
        if (body.agent && record(agents().find(row => row.name === body.agent)?.model).modelID && !catalog.providersReady()) {
          await catalog.load('model');
          if (!current()) return;
          if (catalog.error()) throw new Error(t('common.unavailable'));
        }
        const previous = draft.selection();
        await draft.select(body.agent ? agentDraftSelection(previous, body.agent, agents(), providers(), true) : { ...previous, ...body });
      } else if (target?.kind === 'session') {
        await request(`${sessionPath(target.id, body.model ? 'model' : 'agent')}?${query(directory)}`, 'POST', body);
      } else if (target) {
        const value = record(selection());
        const bot = typeof value.revision === 'number' ? value : app.bots().find(item => item.id === target.id);
        if (!bot || typeof bot.revision !== 'number') throw new Error(t('assistants.composer.selectionSaveFailed'));
        await request(assistantPath(target.id, '').replace(/\/$/, ''), 'PATCH', {
          expectedRevision: bot.revision,
          ...(body.model ? { providerID: body.model.providerID, modelID: body.model.id, variant: text(body.model.variant) } : { agent: body.agent }),
        });
      }
      if (!current()) return;
      if (body.model) {
        const ref: ModelRef = { providerID: text(body.model.providerID), modelID: text(body.model.id), ...(text(body.model.variant) ? { variant: text(body.model.variant) } : {}) };
        // The model is already saved. A failed recent-list write retries only that write.
        const agent = text(selection().agent);
        retryOperation = async () => {
          if (!draft) {
            const saved = await variantMemory.save(agent, ref, current);
            if (!current()) return;
            memory.set(saved);
          }
          await persistPreference('recent', ref);
          if (current()) props.onDone();
        };
        await retryOperation(); retryOperation = undefined;
      } else props.onDone();
    } catch (cause) {
      if (current()) { error.set(cause instanceof Error ? cause.message : String(cause)); await load(true); }
    } finally { if (current()) pending.set(false); }
  }
  async function retry() {
    if (!current() || pending() || loading()) return;
    if (!retryOperation) { await load(); return; }
    pending.set(true); error.set('');
    try { await retryOperation(); retryOperation = undefined; }
    catch (cause) { if (current()) error.set(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (current()) pending.set(false); }
  }
  const selectModel = (entry: PickerModel, variant?: string) => {
    if (!current() || pending() || loading() || !selectionReady() || !preferencesReady() || retryOperation) return;
    chatPressFeedback();
    if (sessionSelection) sessionSelection.choose({ providerID: entry.providerID, modelID: entry.modelID, variant });
    else void save({ model: { providerID: entry.providerID, id: entry.modelID, ...(variant ? { variant } : {}) } });
  };
  const variantLabel = (variant?: string) => formatPickerVariantLabel(variant, t('chat.modelControls.default'));
  const contextText = (entry: PickerModel) => contextLabel(entry.model, language() === 'system' ? locale() : language());
  const desktop = platform?.desktop === true;
  const autoHeight = desktop && tab === 'agent' && props.embedded;
  const searchPlaceholder = () => t(tab === 'model' ? (desktop ? 'chat.modelControls.searchModels' : 'chat.modelControls.searchProvidersOrModels') : 'chat.modelControls.searchAgents');
  const highlightedIndex = signal(0);
  const pendingVariants = signal<Record<string, string>>({});
  const selectableModelRows = computed(() => tab === 'model' ? rows().filter(row => !!row.entry) : []);
  const selectableModelIndex = computed(() => {
    const items = selectableModelRows();
    const map = new Map<string, number>();
    for (let i = 0; i < items.length; i++) map.set(items[i]!.key, i);
    return map;
  });
  const rowIndexByKey = computed(() => {
    const all = rows();
    const map = new Map<string, number>();
    for (let i = 0; i < all.length; i++) map.set(all[i]!.key, i);
    return map;
  });
  const highlightedModelRow = computed(() => tab === 'model' ? selectableModelRows()[highlightedIndex()] : undefined);
  const highlightedAgent = computed(() => tab === 'agent' ? filteredAgents()[highlightedIndex()] : undefined);
  const highlightedHasVariants = computed(() => {
    const entry = highlightedModelRow()?.entry;
    return !!entry && modelVariants(entry).length > 0;
  });
  const hasPendingVariant = (entry: PickerModel) => Object.prototype.hasOwnProperty.call(pendingVariants(), modelKey(entry));
  const effectiveDisplayVariant = (entry: PickerModel, showProvider = false) =>
    hasPendingVariant(entry) ? (pendingVariants()[modelKey(entry)] || undefined) : displayVariant(entry, showProvider);
  const effectiveResolveVariant = (entry: PickerModel, showProvider = false) =>
    hasPendingVariant(entry) ? (pendingVariants()[modelKey(entry)] || undefined) : resolveVariant(entry, showProvider);

  if (desktop) {
    effect(() => {
      search();
      untracked(() => highlightedIndex.set(0));
    });
    effect(() => {
      const count = tab === 'model' ? selectableModelRows().length : filteredAgents().length;
      untracked(() => {
        if (count === 0) highlightedIndex.set(0);
        else if (highlightedIndex() >= count) highlightedIndex.set(count - 1);
      });
    });
    const moveHighlight = (delta: -1 | 1) => {
      if (variantTarget()) return;
      const count = tab === 'model' ? selectableModelRows().length : filteredAgents().length;
      if (count === 0) return;
      const next = (highlightedIndex() + delta + count) % count;
      highlightedIndex.set(next);
      if (tab === 'model') {
        const targetRow = selectableModelRows()[next];
        if (targetRow) {
          const rowIndex = rowIndexByKey().get(targetRow.key);
          if (rowIndex !== undefined) modelList?.scrollToIndex({ index: rowIndex, animated: false });
        }
      }
    };
    const cycleHighlightedVariant = (delta: -1 | 1) => {
      if (tab !== 'model' || variantTarget()) return;
      const row = highlightedModelRow();
      if (!row?.entry || modelVariants(row.entry).length === 0) return;
      const entry = row.entry;
      const options = modelPickerVariantOptions(entry, true);
      const currentVal = effectiveDisplayVariant(entry, row.section !== 'provider') ?? '';
      const currentIdx = options.indexOf(currentVal);
      const nextIdx = ((currentIdx >= 0 ? currentIdx : 0) + delta + options.length) % options.length;
      pendingVariants.set({ ...pendingVariants(), [modelKey(entry)]: options[nextIdx] ?? '' });
    };
    const selectHighlighted = () => {
      if (variantTarget()) return;
      if (tab === 'model') {
        const row = highlightedModelRow();
        if (row?.entry) selectModel(row.entry, effectiveResolveVariant(row.entry, row.section !== 'provider'));
      } else {
        const agent = highlightedAgent();
        if (!agent) return;
        const name = text(agent.name);
        const id = draft ? name : text(agent.id) || name;
        void save({ agent: id });
      }
    };
    const cycleAgent = (delta: -1 | 1) => {
      if (variantTarget()) return;
      if (props.onCycleAgent) {
        void Promise.resolve(props.onCycleAgent(delta)).then(() => {
          if (current() && !draft && !sessionSelection) void load(true);
        });
        return;
      }
      const list = agents();
      if (list.length === 0) return;
      const currentAgent = text(selection().agent) || 'build';
      const ids = list
        .map(agent => (draft ? text(agent.name) : text(agent.id) || text(agent.name)))
        .filter(Boolean);
      if (ids.length <= 1) return;
      const idx = ids.indexOf(currentAgent);
      const nextId = ids[((idx >= 0 ? idx : 0) + delta + ids.length) % ids.length];
      if (nextId && nextId !== currentAgent) {
        void save({ agent: nextId });
      }
    };
    effect(() => {
      if (!current() || !isActive() || variantTarget()) return;
      cleanup(keymap.bind({ up: () => moveHighlight(-1), down: () => moveHighlight(1) }, { when: 'always', repeat: true }));
      cleanup(keymap.bind({ enter: selectHighlighted }, { when: 'always' }));
      if (props.embedded && desktop) {
        cleanup(keymap.bind({ tab: () => cycleAgent(1), 'shift+tab': () => cycleAgent(-1) }, { when: 'always' }));
      }
      if (tab === 'model' && highlightedHasVariants()) {
        cleanup(keymap.bind({ left: () => cycleHighlightedVariant(-1), right: () => cycleHighlightedVariant(1) }, { when: 'always', repeat: true }));
      }
    });
  }

  const renderModel = (row: () => PickerRow) => {
    const entry = () => row().entry!;
    const showProvider = () => row().section !== 'provider';
    const expanded = () => expandedModel() === row().key;
    const pressed = signal(false);
    const pressFeedback = { onPressDown: () => pressed.set(true), onPressUp: () => pressed.set(false) };
    if (desktop) {
      const providerName = () => text(entry().provider.name) || entry().providerID;
      const ctx = () => contextText(entry()).replace(/\s*ctx$/i, '');
      const subtitle = () => {
        if (showProvider() && ctx()) return `${providerName()} · ${ctx()}`;
        if (showProvider()) return providerName();
        return ctx();
      };
      const isHighlighted = () => highlightedModelRow()?.key === row().key;
      const isSelected = () => sameModel(entry(), selectedModel());
      return <View>
        <View
          style={{
            marginHorizontal: 4,
            paddingHorizontal: 10,
            paddingVertical: 7,
            borderRadius: 10,
            borderWidth: 0,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
            backgroundColor: pressed() || isHighlighted()
              ? desktopGlassActiveFill()
              : isSelected()
                ? desktopGlassHoverFill()
                : 'transparent',
            ...desktopRowInstantStyle,
          }}
          hoverStyle={{
            backgroundColor: pressed() || isHighlighted()
              ? desktopGlassActiveFill()
              : desktopGlassHoverFill(),
          }}
          onMouseEnter={() => {
            const idx = selectableModelIndex().get(row().key);
            if (idx !== undefined && untracked(highlightedIndex) !== idx) highlightedIndex.set(idx);
          }}
        >
          <Button
            testID={`model-${entry().providerID}-${entry().modelID}`}
            {...pressFeedback}
            class="flex-1 flex-row items-center disabled:opacity-40"
            style={desktopModelButtonStyle}
            disabled={pending() || loading() || !selectionReady() || !!retryOperation}
            onPress={() => selectModel(entry(), effectiveResolveVariant(entry(), showProvider()))}
          >
            <View class="flex-1 min-w-0" style={{ gap: 1 }}>
              <View class="flex-row items-center gap-1.5">
                <NativeModelLogo modelID={entry().modelID} providerID={entry().providerID} size={13} />
                <Text class="text-foreground" style={{ fontSize: 12.5, lineHeight: 17, fontWeight: '500', flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                  {modelLabel(entry())}
                </Text>
                <If when={isSelected()}><Icon name="check" size={13} color={token('primary')} /></If>
              </View>
              <If when={!!subtitle()}>
                <Text class="text-muted-foreground" style={{ fontSize: 11, lineHeight: 14, paddingLeft: 19, numberOfLines: 1, textOverflow: 'ellipsis', opacity: 0.78 }}>
                  {subtitle()}
                </Text>
              </If>
            </View>
          </Button>
          <If when={modelVariants(entry()).length > 0}>
            <Button
              testID={`model-variant-${entry().providerID}-${entry().modelID}`}
              {...pressFeedback}
              class="flex-row items-center gap-1"
              style={desktopVariantButtonStyle}
              hoverStyle={{ backgroundColor: desktopGlassInsetFill() }}
              accessibilityLabel={t('chat.modelControls.showThinkingModes')}
              disabled={pending()}
              onPress={() => variantTarget.set({ ...entry(), variant: effectiveDisplayVariant(entry(), showProvider()) })}
            >
              <Icon name="brain-ai-3" size={12} color={token('muted-foreground')} />
              <Text class="text-muted-foreground" style={{ fontSize: 11, lineHeight: 14, fontWeight: '500' }}>
                {variantLabel(effectiveDisplayVariant(entry(), showProvider()))}
              </Text>
              <Icon name="arrow-right-s" size={11} color={token('muted-foreground')} opacity={0.75} />
            </Button>
          </If>
          <Button
            testID={`model-favorite-${entry().providerID}-${entry().modelID}`}
            {...pressFeedback}
            class="items-center justify-center"
            style={desktopFavoriteButtonStyle}
            hoverStyle={{ backgroundColor: desktopGlassInsetFill() }}
            accessibilityLabel={t(favorite(entry()) ? 'chat.modelControls.removeFromFavorites' : 'chat.modelControls.addToFavorites')}
            disabled={pending() || loading() || !preferencesReady()}
            onPress={() => { void toggleFavorite(entry()); }}
          >
            <Icon name={favorite(entry()) ? 'star-fill' : 'star'} size={13} color={favorite(entry()) ? '#E5A04D' : token('muted-foreground')} opacity={favorite(entry()) ? undefined : 0.55} />
          </Button>
        </View>
      </View>;
    }
    return <View>
      <View class="mx-1 px-1 rounded-lg flex-row items-center gap-1 hover:bg-accent" classList={{ 'bg-accent': pressed() }}>
        <Button testID={`model-${entry().providerID}-${entry().modelID}`} {...pressFeedback} class="flex-1 flex-row items-center disabled:opacity-40" style={{ minHeight: showProvider() ? 66 : 54, paddingVertical: 6 }} disabled={pending() || loading() || !selectionReady() || !!retryOperation} onPress={() => selectModel(entry(), resolveVariant(entry(), showProvider()))}>
          <View class="flex-1 gap-0.5">
            <If when={showProvider()}><Text class="text-muted-foreground" style={{ fontSize: 10, lineHeight: 10, opacity: 0.6, numberOfLines: 1 }}>{text(entry().provider.name) || entry().providerID}</Text></If>
            <View class="flex-row items-center gap-1.5"><NativeModelLogo modelID={entry().modelID} providerID={entry().providerID} size={14} /><Text class="text-foreground" style={{ fontSize: 14, lineHeight: 21, fontWeight: '500', flexShrink: 1, numberOfLines: 1 }}>{modelLabel(entry())}</Text><If when={sameModel(entry(), selectedModel())}><Icon name="check" size={16} /></If></View>
            <View class="flex-row items-center gap-1.5">
              <If when={contextText(entry())}><Text class="text-muted-foreground" style={{ fontSize: 13, lineHeight: 19.5 }}>{contextText(entry())}</Text></If>
              <If when={contextText(entry()) && modelCapabilities(entry().model).length > 0}><View class="bg-border/50" style={{ width: 1, height: 12 }} /></If>
              <View class="flex-row items-center gap-1 pl-0.5"><Each of={modelCapabilities(entry().model)}>{capability => <View class="items-center justify-center" style={{ width: 16, height: 16, opacity: 0.6 }} accessibilityLabel={t(`chat.modelControls.${capability().label}`)}><Icon name={capability().icon} size={12} /></View>}</Each></View>
            </View>
          </View>
        </Button>
        <If when={modelVariants(entry()).length > 0}><Button testID={`model-variant-${entry().providerID}-${entry().modelID}`} {...pressFeedback} class="min-h-11 px-1 flex-row items-center gap-1" accessibilityLabel={t(expanded() ? 'chat.modelControls.hideThinkingModes' : 'chat.modelControls.showThinkingModes')} disabled={pending()} onPress={() => expandedModel.set(expanded() ? '' : row().key)}><Text class="text-muted-foreground" style={{ fontSize: 13, lineHeight: 19.5, fontWeight: '500' }}>{variantLabel(displayVariant(entry(), showProvider()))}</Text><Icon name={expanded() ? 'arrow-down-s' : 'arrow-right-s'} size={14} /></Button></If>
        <Button testID={`model-favorite-${entry().providerID}-${entry().modelID}`} {...pressFeedback} class="min-h-11 min-w-9 items-center justify-center" accessibilityLabel={t(favorite(entry()) ? 'chat.modelControls.removeFromFavorites' : 'chat.modelControls.addToFavorites')} disabled={pending() || loading() || !preferencesReady()} onPress={() => { void toggleFavorite(entry()); }}><Icon name={favorite(entry()) ? 'star-fill' : 'star'} size={16} opacity={favorite(entry()) ? undefined : 0.6} /></Button>
      </View>
      <If when={expanded() && modelVariants(entry()).length > 0}><NativeModelVariants entry={entry()} selected={displayVariant(entry(), showProvider())} disabled={pending() || loading() || !selectionReady() || !!retryOperation} id={`model-effort-${entry().providerID}-${entry().modelID}`} onSelect={variant => selectModel(entry(), variant)} onMore={() => variantTarget.set({ ...entry(), variant: displayVariant(entry(), showProvider()) })} /></If>
    </View>;
  };
  const sectionID = (row: PickerRow) => row.section === 'favorite' ? 'model-favorites' : row.section === 'recent' ? 'model-recents' : row.section === 'provider' ? `model-provider-group-${row.providerID}` : undefined;
  if (draft) {
    let wasActive = false;
    effect(() => {
      const active = current();
      if (active === wasActive) return;
      wasActive = active;
      if (active) untracked(() => { void load(); });
    });
  }
  else void load();
  const modelInset = desktop ? '' : tab === 'model' ? 'px-4' : 'px-2';
  const usesSystemGrabber = props.embedded && platform.os === 'ios';
  const scrollBottomPadding = () => (desktop ? 8 : 24) + (props.embedded ? safeArea().bottom : 0) + (props.sheet?.clippedBottom() ?? 0);
  const hasRail = () => tab === 'model' && !variantTarget();
  const railButton = (providerID: string | null, label: string) => {
    const selected = () => !hasQuery() && activeProvider() === providerID;
    return <Button testID={providerID === null ? 'model-rail-all' : `model-provider-${providerID}`}
      ref={node => { if (node) railRefs.set(providerID, node); else railRefs.delete(providerID); }}
      class={desktop
        ? undefined
        : (selected() ? 'h-11 w-11 items-center justify-center rounded-xl bg-secondary' : 'h-11 w-11 items-center justify-center rounded-xl active:bg-accent')}
      style={desktop
        ? {
            width: 28,
            height: 28,
            borderRadius: 9,
            borderWidth: 0,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: selected() ? desktopGlassActiveFill() : 'transparent',
            ...desktopRowInstantStyle,
          }
        : undefined}
      hoverStyle={desktop
        ? { backgroundColor: selected() ? desktopGlassActiveFill() : desktopGlassHoverFill() }
        : undefined}
      accessibilityLabel={label} selected={selected()} disabled={hasQuery()} onPress={() => jumpToProvider(providerID)}>
      {providerID === null ? <Icon name="list-unordered" size={desktop ? 14 : 16} /> : <NativeProviderLogo providerID={providerID} size={desktop ? 14 : 16} />}
    </Button>;
  };
  const content = <View class={autoHeight ? 'w-full' : desktop ? 'flex-1' : tab === 'model' ? 'flex-1 gap-3' : 'flex-1 gap-2'} style={props.sheet?.native ? { paddingTop: tab === 'model' ? 12 : 8 } : undefined}>
    <If when={props.embedded}><NativeModelPickerHandle sheet={props.sheet} /></If>
    <If when={variantTarget()}><NativeModelVariantHeader entry={variantTarget()!} onBack={() => variantTarget.set(null)} onClose={props.onDone} /></If>
    <If when={!variantTarget() || loadError() || loading()}><View class={`${modelInset} ${desktop ? '' : 'gap-2'}${usesSystemGrabber && !variantTarget() ? ' pt-3' : ''}`} style={desktop ? { paddingHorizontal: 10, paddingTop: 10, paddingBottom: 8 } : undefined}>
      <If when={!variantTarget()}>
        {desktop
          ? <DesktopGlassSearch
              testID={draft ? 'new-session-selection-search' : tab === 'model' ? 'model-search' : 'model-agent-search'}
              value={search()}
              readonly={!!draft && !current()}
              onChange={event => { if (current()) updateSearch(event.value); }}
              placeholder={searchPlaceholder()}
              accessibilityLabel={searchPlaceholder()}
              onClear={() => { if (current()) updateSearch(''); }}
            />
          : <NativeSheetSearch compact testID={draft ? 'new-session-selection-search' : tab === 'model' ? 'model-search' : 'model-agent-search'}
              value={search()} readonly={!!draft && !current()} onChange={event => { if (current()) updateSearch(event.value); }}
              placeholder={searchPlaceholder()}
              accessibilityLabel={searchPlaceholder()}
              registration={draft ? <NativeNewSessionInputAX field="selection" label={searchPlaceholder()} /> : undefined}
              clearTestID="model-search-clear" onClear={() => { if (current()) updateSearch(''); }} />}
      </If>
      <If when={loadError()}><View style={desktop ? { paddingTop: 8, gap: 6 } : undefined}><Text class="text-xs text-destructive">{loadError()}</Text><Button testID="model-picker-retry" class={desktop ? 'h-7 px-2.5 rounded-lg items-center justify-center self-start' : rowClass + ' bg-secondary rounded-xl'} style={desktop ? { borderWidth: 0, backgroundColor: desktopGlassInsetFill() } : undefined} hoverStyle={desktop ? { backgroundColor: desktopGlassActiveFill() } : undefined} disabled={loading() || pending()} onPress={() => { void retry(); }}><Text class={desktop ? 'text-xs text-foreground' : 'text-foreground'}>{t('chat.questionDelegate.retry')}</Text></Button></View></If>
      <If when={partial() && tab === 'model'}><Text class={desktop ? 'px-1 pt-1.5 text-xs text-muted-foreground' : 'text-sm text-muted-foreground'}>{t('chat.modelControls.partialCatalog')}</Text></If>
    </View></If>
    <View class={`${autoHeight ? 'w-full' : 'flex-1'} flex-row ${desktop ? '' : 'gap-1'} ${modelInset}`}>
    <If when={hasRail()}><Scroll class={desktop ? 'w-10 shrink-0' : 'w-11 shrink-0'} contentClass={desktop ? 'items-center gap-1' : 'gap-1'} contentStyle={desktop ? { paddingVertical: 6, paddingHorizontal: 6, paddingBottom: scrollBottomPadding() } : { paddingBottom: scrollBottomPadding() }} scrollbar={false} accessibilityLabel={t('chat.modelControls.provider')} style={desktop ? { opacity: hasQuery() ? 0.4 : 1, borderRightWidth: 0.5, borderRightColor: desktopGlassDividerColor() } : { opacity: hasQuery() ? 0.4 : 1 }}>
      {railButton(null, t('chat.modelControls.modeValue.all'))}
      <Each of={groups()}>{group => railButton(group().providerID, text(group().provider.name) || group().providerID)}</Each>
    </Scroll></If>
    <Scroll testID="model-results" ref={node => { modelScroll = node; }} class={autoHeight ? 'w-full' : 'flex-1'} style={autoHeight ? { maxHeight: 220 } : undefined} contentClass={desktop ? 'p-1 gap-0.5' : 'gap-2'} contentStyle={{ paddingBottom: autoHeight ? 4 : scrollBottomPadding() }} keyboardShouldPersistTaps="handled" onScroll={tab === 'model' ? onModelScroll : undefined}
      onScrollDragStart={tab === 'model' ? () => { railPin = undefined; } : undefined}>
      <If when={variantTarget()}><NativeModelVariants entry={variantTarget()!} selected={sameModel(variantTarget()!, selectedModel()) ? resolveVariant(variantTarget()!) : variantTarget()!.variant} disabled={pending() || loading() || !selectionReady() || !!retryOperation} id="model-variant-option" full onSelect={variant => selectModel(variantTarget()!, variant)} /></If>
      <If when={hasRail()}>
        <If when={rows().length > 0}><View class={desktop ? '' : 'bg-card rounded-2xl overflow-hidden'}>
          <List viewport="parent" ref={node => { modelList = node; }} each={rows()} keyExtractor={row => row.key} estimatedItemSize={desktop ? 40 : modelRowHeight} onViewableItemsChange={({ viewableItems }) => { topRow = viewableItems[0]?.item; followTopRow(); }}>
            {row => <View testID={sectionID(row())}><If when={row().entry} else={<Text class={desktop ? 'px-2.5 pt-2 pb-1 text-[11px] font-medium text-muted-foreground' : 'px-3 py-2 text-xs font-semibold text-muted-foreground'}>{row().title}</Text>}>{() => renderModel(row)}</If></View>}
          </List>
        </View></If>
        <If when={!loading() && preferencesReady() && (hasQuery() ? results().length === 0 : groups().length === 0)}><Text class={desktop ? 'p-3 text-xs text-muted-foreground' : 'p-4 text-sm text-muted-foreground'}>{t('chat.modelControls.noProvidersOrModelsFound')}</Text></If>
      </If>
      <If when={tab === 'agent'}><Each of={filteredAgents()}>{(agent, index) => {
        const name = text(agent().name), id = draft ? name : text(agent().id) || name;
        const selected = () => (text(selection().agent) || 'build') === id;
        const highlighted = () => desktop && highlightedIndex() === index();
        return <Button testID={`model-agent-${id}`}
          class={desktop
            ? 'disabled:opacity-40'
            : ('p-3 flex-row items-start gap-2 rounded-xl border ' + (selected() ? 'bg-card border-primary' : 'border-border/40'))}
          style={desktop
            ? {
                marginHorizontal: 4,
                paddingHorizontal: 10,
                paddingVertical: 7,
                borderRadius: 10,
                borderWidth: 0,
                flexDirection: 'row',
                alignItems: 'flex-start',
                gap: 8,
                backgroundColor: highlighted()
                  ? desktopGlassActiveFill()
                  : selected()
                    ? desktopGlassHoverFill()
                    : 'transparent',
                ...desktopRowInstantStyle,
              }
            : undefined}
          hoverStyle={desktop
            ? { backgroundColor: highlighted() ? desktopGlassActiveFill() : desktopGlassHoverFill() }
            : undefined}
          selected={selected()} disabled={pending() || loading() || !selectionReady()}
          onMouseEnter={desktop ? () => { const i = index(); if (untracked(highlightedIndex) !== i) highlightedIndex.set(i); } : undefined}
          onPress={() => { void save({ agent: id }); }}>
          <NativeAgentAvatar name={name} size={desktop ? 16 : 18} />
          <View class="flex-1" style={{ gap: desktop ? 2 : 6 }}>
            <Text style={{ color: desktop ? token('foreground') : nativeAgentAccent(name), fontSize: desktop ? 12.5 : 14, lineHeight: desktop ? 16 : 18, fontWeight: '600' }}>{draftAgentLabel(agent())}</Text>
            <Text class="text-muted-foreground" style={{ fontSize: desktop ? 11.5 : 13, lineHeight: desktop ? 15 : 19, numberOfLines: desktop ? 2 : undefined }}>{text(agent().description)}</Text>
          </View>
          <If when={selected()}><Icon name="check" size={desktop ? 14 : 16} color={desktop ? token('primary') : undefined} /></If>
        </Button>;
      }}</Each><If when={!loading() && filteredAgents().length === 0}><Text class={desktop ? 'p-3 text-xs text-muted-foreground' : 'p-4 text-sm text-muted-foreground'}>{t('commandPalette.empty.noResults')}</Text></If></If>
    </Scroll>
    </View>
    <If when={desktop && tab === 'model' && !variantTarget()}>
      <View
        testID="model-picker-footer"
        style={{
          height: 34,
          borderTopWidth: 0.5,
          borderTopColor: desktopGlassDividerColor(),
          backgroundColor: colorScheme() === 'dark' ? 'rgba(0, 0, 0, 0.12)' : 'rgba(0, 0, 0, 0.025)',
          paddingHorizontal: 10,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexShrink: 0,
        }}
      >
        <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
          <View class="flex-row items-center gap-1">
            <View
              style={{
                ...desktopGlassKbdStyle(),
                paddingHorizontal: 5,
                height: 18,
              }}
            >
              <Text class="text-muted-foreground" style={{ fontSize: 10, lineHeight: 12, fontWeight: '500' }}>↑↓</Text>
            </View>
            <Text class="text-muted-foreground" style={{ fontSize: 11, lineHeight: 14, opacity: 0.78, numberOfLines: 1 }}>
              {t('chat.modelControls.keyboardHintNavigate').replace(/^↑↓\s*/, '')}
            </Text>
          </View>
          <View class="flex-row items-center gap-1">
            <View
              style={{
                ...desktopGlassKbdStyle(),
                paddingHorizontal: 5,
                height: 18,
              }}
            >
              <Text class="text-muted-foreground" style={{ fontSize: 10, lineHeight: 12, fontWeight: '500' }}>Tab</Text>
            </View>
            <Text class="text-muted-foreground" style={{ fontSize: 11, lineHeight: 14, opacity: 0.78, numberOfLines: 1 }}>
              {t('chat.modelControls.keyboardHintSwitchAgentLabel')}
            </Text>
          </View>
          <If when={highlightedHasVariants()}>
            <View class="flex-row items-center gap-1">
              <View
                style={{
                  ...desktopGlassKbdStyle(),
                  paddingHorizontal: 5,
                  height: 18,
                }}
              >
                <Text class="text-muted-foreground" style={{ fontSize: 10, lineHeight: 12, fontWeight: '500' }}>←→</Text>
              </View>
              <Text class="text-muted-foreground" style={{ fontSize: 11, lineHeight: 14, opacity: 0.78, numberOfLines: 1 }}>
                {t('chat.modelControls.keyboardHintThinking').replace(/^←→\s*/, '')}
              </Text>
            </View>
          </If>
        </View>
        <Button
          testID="model-picker-add-provider"
          class="items-center justify-center"
          style={{ width: 22, height: 22, borderRadius: 6, borderWidth: 0, flexShrink: 0 }}
          hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
          accessibilityLabel={t('chat.modelControls.addNewProvider')}
          onPress={() => {
            props.onDone();
            desktopOpenSettings({ page: 'providers' });
          }}
        >
          <Icon name="add" size={14} color={token('muted-foreground')} />
        </Button>
      </View>
    </If>
    <If when={desktop && tab === 'agent'}>
      <View testID="agent-picker-footer" style={{ flexShrink: 0 }}>
        <If when={!hasQuery()}>
          <View style={{ borderTopWidth: 0.5, borderTopColor: desktopGlassDividerColor(), padding: 6 }}>
            <Button
              testID="agent-picker-reset-default"
              class="flex-row items-center gap-2 disabled:opacity-40"
              style={{ height: 28, paddingHorizontal: 8, borderRadius: 8, borderWidth: 0 }}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              disabled={pending() || loading() || !selectionReady()}
              onPress={() => { void save({ agent: 'build' }); }}
            >
              <Icon name="arrow-go-back" size={13} color={token('muted-foreground')} />
              <Text class="text-foreground" style={{ fontSize: 12, lineHeight: 16 }}>
                {t('chat.modelControls.resetToDefault')}
              </Text>
            </Button>
          </View>
        </If>
        <View
          style={{
            height: 32,
            borderTopWidth: 0.5,
            borderTopColor: desktopGlassDividerColor(),
            backgroundColor: colorScheme() === 'dark' ? 'rgba(0, 0, 0, 0.12)' : 'rgba(0, 0, 0, 0.025)',
            paddingHorizontal: 10,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
          }}
        >
          <View
            style={{
              ...desktopGlassKbdStyle(),
              paddingHorizontal: 5,
              height: 18,
            }}
          >
            <Text class="text-muted-foreground" style={{ fontSize: 10, lineHeight: 12, fontWeight: '500' }}>Tab</Text>
          </View>
          <Text class="text-muted-foreground" style={{ fontSize: 11, lineHeight: 14, opacity: 0.78 }}>
            {t('chat.modelControls.keyboardHintSwitchAgentLabel')}
          </Text>
        </View>
      </View>
    </If>
  </View>;
  return props.embedded
    ? <View
        class={desktop ? (autoHeight ? 'w-full' : 'flex-1') : (autoHeight ? 'w-full bg-background' : 'flex-1 bg-background')}
        style={desktop ? { backgroundColor: 'transparent' } : undefined}
        role="group"
        accessible={false}
        accessibilityLabel={t(tab === 'model' ? 'chat.modelControls.selectModel' : 'chat.modelControls.selectAgent')}
      >{content}</View>
    : <NavPage title={t(tab === 'model' ? 'chat.modelControls.selectModel' : 'chat.modelControls.selectAgent')} class="flex-1 bg-background">{content}</NavPage>;
}
