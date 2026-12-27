import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import { cleanup, Clipboard, computed, effect, keymap, List, Overlay, platform, safeArea, signal, Scroll, Text, untracked, View, type InputRef, type ListRef, type ScrollEvent, type ScrollRef, type ViewRef } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { Button, Input } from 'nsh/base';
import { NavPage } from './navigation-page';
import { NativeToast } from './error-notice';
import { chatPressFeedback } from './chat-haptics';
import { NativeSheetSearch } from './sheet-search';
import { createNewSessionCatalog } from './new-session-selection';
import { catalogHydrationRevision, stableCatalogScope } from './catalog-persistence';
import { effectiveLocale, t } from './i18n';
import { app, captureHostOperation, captureHostRequest, epoch, resolveActiveHostRuntime } from './state';
import { assistantPath, bindRemoteRequest, query, sessionPath } from './runtime';
import { errMsg, list, record, terminalName, text, unwrap, type ChatTarget, type Row } from './model';
import { Icon } from './Icon';
import { NativeAgentAvatar, NativeModelLogo, nativeAgentAccent } from './chat-identity';
import { NativeProviderLogo } from './provider-logo';
import { NativeTerminalLogo } from './terminal-logo';
import { nativeCatalogCache } from './catalog-cache';
import { NativeModelPickerEmpty, NativeModelPickerHandle, NativeModelVariants, NativeModelVariantHeader, type ModelPickerSheet } from './model-picker-presentation';
import { openModelVariantMemory, rememberedModelVariant } from './model-variant-memory';
import { contextLabel, createPickerPreferenceIndex, formatModelCost, hasModelDetailMetadata, isFavoriteModel, modelCapabilities, modelCost, modelKey, modelLabel, modelPickerVariantOptions, modelRefs, modelTooltipCapabilities, modelVariants, pickerBrowseRows, pickerLists, pickerModelRows, pickerModels, rankPickerSearchEntries, rankedPickerGroups, resolvedVariant, sameModel, variantHostID, variantLabel as formatPickerVariantLabel, wireModelOf, type ModelRef, type PickerModel, type PickerRow } from './chat-models-helpers';
import { NativeNewSessionInputAX } from './new-session-native-owners';
import type { NativeNewSessionOwner } from './new-session';
import { agentDraftSelection, defaultDraftSelection, draftAgentLabel } from './new-session-ui-helpers';
import { scoreByFuzzyQuery } from '../ui/src/lib/search/fuzzySearch';
import { useDesktopWindowActions } from './desktop-state';
import { desktopGlassActiveFill, desktopGlassDividerColor, desktopGlassHoverFill, desktopGlassInsetFill, desktopGlassPopoverStyle } from './desktop-theme';
import { DesktopKbd } from './desktop-shortcuts';

const desktopRowInstantStyle = { transitionDuration: '0ms' as const };
const desktopModelButtonStyle = { minHeight: 28, paddingVertical: 0, transitionDuration: '0ms' as const };
const desktopVariantButtonStyle = { height: 22, paddingHorizontal: 6, borderRadius: 6, borderWidth: 0, transitionDuration: '0ms' as const };
const desktopFavoriteButtonStyle = { width: 24, height: 24, borderRadius: 6, borderWidth: 0, transitionDuration: '0ms' as const };

function DesktopGlassSearch(props: {
  testID: string;
  value: string;
  readonly?: boolean;
  autoFocus?: boolean;
  onChange: (event: { value: string }) => void;
  onSubmit?: () => void;
  placeholder: string;
  accessibilityLabel: string;
  onClear: () => void;
}) {
  // AppKit's single-line field editor belongs to its window. Use a view-owned editor
  // so the search keeps keyboard focus when NSH moves the popover into its panel.
  const useTextView = platform.os === 'macos';
  // Reopening during the exit transition reuses the mounted input. Native
  // autoFocus only runs on mount, so reclaim focus on reactivation.
  let input: InputRef | null = null;
  let wasActive = props.autoFocus;
  effect(() => {
    const active = props.autoFocus;
    if (active && !wasActive) input?.focus();
    wasActive = active;
  });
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
        ref={node => {
          input = node;
          // Focus before AppKit moves the editor into the popover panel. Once
          // there it can already be first responder without the panel owning keys.
          if (useTextView && props.autoFocus) node?.focus();
        }}
        autoFocus={props.autoFocus}
        multiline={useTextView}
        value={props.value}
        readonly={props.readonly}
        submitBehavior="submit"
        onChange={event => props.onChange(useTextView ? { value: event.value.replace(/[\r\n]+/g, ' ') } : event)}
        onSubmit={props.onSubmit}
        placeholder={props.placeholder}
        accessibilityLabel={props.accessibilityLabel}
        class="flex-1 bg-transparent"
        style={{ color: token('foreground'),
          height: 32,
          fontSize: 12.5,
          placeholderColor: token('muted-foreground'),
          paddingHorizontal: 0,
          // The macOS text view lays out its first line from the top of the content box.
          paddingTop: useTextView ? 8 : 0,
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

const MODEL_DETAIL_DELAY_MS = 450;
const MODEL_DETAIL_RELEASE_MS = 220;

function DesktopModelDetailOverlay(props: {
  active: () => boolean;
  row: () => PickerRow | undefined;
  anchorFor: (key: string) => ViewRef | null;
  scrollVersion: () => number;
  onCardEnter: () => void;
  onCardLeave: () => void;
}) {
  const visibleKey = signal<string | null>(null);
  const copiedID = signal<string | null>(null);
  let showTimer: ReturnType<typeof setTimeout> | undefined;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  const clearShowTimer = () => { if (showTimer !== undefined) { clearTimeout(showTimer); showTimer = undefined; } };
  const clearCopyTimer = () => { if (copyTimer !== undefined) { clearTimeout(copyTimer); copyTimer = undefined; } };
  cleanup(() => { clearShowTimer(); clearCopyTimer(); });

  effect(() => {
    const active = props.active();
    const row = props.row();
    const key = row?.entry ? row.key : null;
    props.scrollVersion();
    untracked(() => {
      clearShowTimer();
      visibleKey.set(null);
      if (!active || !key || !row?.entry || !hasModelDetailMetadata(row.entry)) return;
      showTimer = setTimeout(() => {
        showTimer = undefined;
        if (!untracked(props.active)) return;
        const latest = untracked(props.row);
        if (!latest?.entry || latest.key !== key || !props.anchorFor(key)) return;
        visibleKey.set(key);
      }, MODEL_DETAIL_DELAY_MS);
    });
  });

  const visibleEntry = computed(() => {
    const key = visibleKey();
    if (!key || !props.active()) return null;
    const row = props.row();
    return row?.entry && row.key === key ? row.entry : null;
  });
  const visibleAnchor = computed(() => {
    const key = visibleKey();
    return key && visibleEntry() ? props.anchorFor(key) : null;
  });
  const providerName = computed(() => {
    const entry = visibleEntry();
    return entry ? text(entry.provider.name) || entry.providerID : '';
  });
  const capabilities = computed(() => {
    const entry = visibleEntry();
    return entry ? modelTooltipCapabilities(entry.model) : [];
  });
  const cost = computed(() => {
    const entry = visibleEntry();
    return entry ? modelCost(entry.model) : undefined;
  });
  const identifier = computed(() => {
    const entry = visibleEntry();
    return entry ? `${entry.providerID}/${entry.modelID}` : '';
  });
  const copyIdentifier = () => {
    const id = untracked(identifier);
    if (!id) return;
    void Clipboard.writeText(id).then(() => {
      copiedID.set(id);
      clearCopyTimer();
      copyTimer = setTimeout(() => {
        copyTimer = undefined;
        if (untracked(copiedID) === id) copiedID.set(null);
      }, 1200);
    }, () => {});
  };

  return (
    <If when={!!visibleEntry() && !!visibleAnchor()}>
      <Overlay
        testID="model-detail-tooltip"
        anchor={visibleAnchor()}
        placement="right"
        align="center"
        offset={14}
        margin={12}
      >
        <View
          testID="model-detail-card"
          onMouseEnter={props.onCardEnter}
          onMouseLeave={props.onCardLeave}
          style={{
            ...desktopGlassPopoverStyle(12),
            minWidth: 224,
            maxWidth: 300,
            paddingHorizontal: 14,
            paddingVertical: 12,
            gap: 8,
          }}
        >
          <If when={!!providerName()}>
            <View class="flex-row items-center justify-between gap-4">
              <Text style={{ color: token('muted-foreground'), fontSize: 12.5, lineHeight: 16, fontWeight: '500', flexShrink: 0 }}>
                {t('chat.modelControls.provider')}
              </Text>
              <Text style={{ color: token('foreground'), fontSize: 12.5, lineHeight: 16, flexShrink: 1, textAlign: 'right', numberOfLines: 1, textOverflow: 'ellipsis' }}>
                {providerName()}
              </Text>
            </View>
          </If>
          <If when={capabilities().length > 0}>
            <View class="flex-row items-center justify-between gap-4">
              <Text style={{ color: token('muted-foreground'), fontSize: 12.5, lineHeight: 16, fontWeight: '500', flexShrink: 0 }}>
                {t('chat.modelControls.capabilities')}
              </Text>
              <View class="flex-row items-center justify-end gap-1.5">
                <Each of={capabilities()}>
                  {cap => (
                    <View
                      class="items-center justify-center"
                      style={{ width: 16, height: 16 }}
                      accessibilityLabel={t(`chat.modelControls.${cap().label}`)}
                    >
                      <Icon name={cap().icon} size={14} color={token('muted-foreground')} />
                    </View>
                  )}
                </Each>
              </View>
            </View>
          </If>
          <If when={!!cost()}>
            <View class="flex-row items-start justify-between gap-4">
              <Text style={{ color: token('muted-foreground'), fontSize: 12.5, lineHeight: 16, fontWeight: '500', flexShrink: 0 }}>
                {t('chat.modelControls.costPerMillion')}
              </Text>
              <View style={{ alignItems: 'flex-end', gap: 2, minWidth: 0 }}>
                <View class="flex-row items-center justify-end gap-1.5">
                  <Text style={{ color: token('muted-foreground'), fontSize: 12.5, lineHeight: 16 }}>
                    {t('chat.modelControls.costInput')}
                  </Text>
                  <Text style={{ color: token('foreground'), fontSize: 12.5, lineHeight: 16, fontVariant: ['tabular-nums'] }}>
                    {formatModelCost(cost()?.input, effectiveLocale())}
                  </Text>
                </View>
                <View class="flex-row items-center justify-end gap-1.5">
                  <Text style={{ color: token('muted-foreground'), fontSize: 12.5, lineHeight: 16 }}>
                    {t('chat.modelControls.costOutput')}
                  </Text>
                  <Text style={{ color: token('foreground'), fontSize: 12.5, lineHeight: 16, fontVariant: ['tabular-nums'] }}>
                    {formatModelCost(cost()?.output, effectiveLocale())}
                  </Text>
                </View>
              </View>
            </View>
          </If>
          <Button
            testID="model-detail-copy-id"
            accessibilityLabel={t('onboarding.common.copyToClipboard')}
            style={{ borderWidth: 0, paddingHorizontal: 0, paddingVertical: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', width: '100%' }}
            hoverStyle={{ opacity: 0.95 }}
            onPress={copyIdentifier}
          >
            <Text style={{ color: token('muted-foreground'), fontSize: 11, lineHeight: 14, textAlign: 'right', opacity: 0.78, flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {copiedID() === identifier() ? t('contextSidebar.actions.copied') : identifier()}
            </Text>
          </Button>
        </View>
      </Overlay>
    </If>
  );
}

type DesktopVariantMenuTarget = { rowKey: string; entry: PickerModel; selected?: string };

function DesktopModelVariantOverlay(props: {
  active: () => boolean;
  target: () => DesktopVariantMenuTarget | null;
  anchorFor: (key: string) => ViewRef | null;
  disabled: () => boolean;
  onSelect: (entry: PickerModel, variant: string) => void;
  onClose: () => void;
}) {
  const options = computed(() => {
    const target = props.target();
    return target ? modelPickerVariantOptions(target.entry, true) : [];
  });
  const highlighted = signal(0);

  effect(() => {
    const target = props.target();
    const opts = options();
    untracked(() => {
      if (!target || opts.length === 0) {
        highlighted.set(0);
        return;
      }
      const selected = target.selected || '';
      const idx = opts.indexOf(selected);
      highlighted.set(idx >= 0 ? idx : 0);
    });
  });

  effect(() => {
    if (!props.active() || !props.target()) return;
    if (!desktopWindowAcceptsKeys()) return;
    const step = (delta: -1 | 1) => {
      const opts = untracked(options);
      if (opts.length === 0) return;
      const cur = untracked(highlighted);
      highlighted.set((cur + delta + opts.length) % opts.length);
    };
    const confirm = () => {
      if (untracked(props.disabled)) return;
      const target = untracked(props.target);
      const opts = untracked(options);
      if (!target || opts.length === 0) return;
      const picked = opts[untracked(highlighted)] ?? '';
      props.onSelect(target.entry, picked);
    };
    cleanup(keymap.bind({ up: () => step(-1), down: () => step(1) }, { when: 'always', repeat: true, overFocused: true }));
    cleanup(keymap.bind({ enter: confirm, escape: () => props.onClose(), left: () => props.onClose() }, { when: 'always', overFocused: true }));
  });

  const anchor = computed(() => {
    const target = props.target();
    return target && props.active() ? props.anchorFor(target.rowKey) : null;
  });

  return (
    <If when={!!props.target() && !!anchor()}>
      <Overlay
        testID="model-variant-submenu"
        anchor={anchor()}
        placement="right"
        align="start"
        offset={10}
        margin={12}
        onPressOutside={() => props.onClose()}
        onCancel={() => props.onClose()}
      >
        <View
          testID="model-variant-submenu-card"
          style={{
            ...desktopGlassPopoverStyle(12),
            minWidth: 152,
            maxWidth: 220,
            padding: 4,
            gap: 1,
          }}
        >
          <View
            class="flex-row items-center gap-1.5"
            style={{
              paddingHorizontal: 8,
              paddingTop: 4,
              paddingBottom: 5,
              marginBottom: 2,
              borderBottomWidth: 0.5,
              borderBottomColor: desktopGlassDividerColor(),
            }}
          >
            <Icon name="brain-ai-3" size={12} color={token('muted-foreground')} opacity={0.8} />
            <Text style={{ color: token('muted-foreground'), fontSize: 11, lineHeight: 14, fontWeight: '500' }}>
              {t('chat.modelControls.thinking')}
            </Text>
          </View>
          <Each of={options()}>
            {(variant, index) => {
              const selected = () => (props.target()?.selected || '') === variant();
              const isHighlighted = () => highlighted() === index();
              const label = () => formatPickerVariantLabel(variant() || undefined, t('chat.modelControls.default'));
              return (
                <Button
                  testID={`model-variant-option-${variant() || 'default'}`}
                  disabled={props.disabled()}
                  class="flex-row items-center justify-between gap-2 disabled:opacity-40"
                  style={{
                    height: 28,
                    paddingHorizontal: 8,
                    borderRadius: 7,
                    borderWidth: 0,
                    backgroundColor: isHighlighted() ? desktopGlassActiveFill() : selected() ? desktopGlassHoverFill() : 'transparent',
                    ...desktopRowInstantStyle,
                  }}
                  hoverStyle={{ backgroundColor: isHighlighted() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
                  onMouseEnter={() => {
                    const idx = index();
                    if (untracked(highlighted) !== idx) highlighted.set(idx);
                  }}
                  onPress={() => {
                    const target = untracked(props.target);
                    if (target) props.onSelect(target.entry, variant());
                  }}
                >
                  <Text
                    style={{ color: !variant() && !selected() ? token('muted-foreground') : token('foreground'), fontSize: 12.5, lineHeight: 16, fontWeight: '500', flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}
                  >
                    {label()}
                  </Text>
                  <If when={selected()}>
                    <Icon name="check" size={13} color={token('primary')} />
                  </If>
                </Button>
              );
            }}
          </Each>
        </View>
      </Overlay>
    </If>
  );
}

export type ControlledModelPickerSource = {
  directory?: string;
  selected: () => ModelRef;
  providers?: () => Row[];
  providersReady?: () => boolean;
  loading?: () => boolean;
  error?: () => string;
  partial?: () => boolean;
  reload?: () => void | Promise<void>;
  current?: () => boolean;
  request?: ReturnType<typeof captureHostRequest>;
  onSelect: (ref: ModelRef) => void | Promise<void>;
  allowClear?: boolean;
  clearLabel?: string;
  onClear?: () => void | Promise<void>;
  showVariants?: boolean;
  rememberRecent?: boolean;
};

type ModelPickerSource =
  | { target: ChatTarget; draft?: never; controlled?: never; sessionSelection?: { value: () => Row; ready: () => boolean; loading: () => boolean; reload: () => Promise<boolean>; choose?: (ref: ModelRef) => void; onSaved?: (body: { model?: { providerID: string; id: string; variant?: string }; agent?: string }) => void; catalogScope?: string }; active?: () => boolean }
  | { target?: never; controlled?: never; sessionSelection?: never; draft: Pick<NativeNewSessionOwner, 'directory' | 'current' | 'selection' | 'select'> & Partial<Pick<NativeNewSessionOwner, 'remoteProject' | 'captureOperation'>> & { status: () => ReturnType<NativeNewSessionOwner['status']> }; active: () => boolean }
  | { target?: never; draft?: never; sessionSelection?: never; controlled: ControlledModelPickerSource; active?: () => boolean };

/** The picker renders the same controls for a draft, a session, an assistant, and controlled settings/editors. */
export function ChatModels(props: ModelPickerSource & { onDone: () => void; onOpenProviders?: () => void; onCycleAgent?: (dir: 1 | -1) => void | Promise<void>; onSelectAgent?: (agent: string) => Promise<void>; initialTab?: 'model' | 'agent'; embedded?: boolean; sheet?: ModelPickerSheet }) {
  const host = platform.desktop ? resolveActiveHostRuntime() : null;
  const readEpoch = host ? host.epoch : epoch;
  const windowActions = platform.desktop ? useDesktopWindowActions() : null;
  const openProviders = () => windowActions?.desktopOpenSettings({ page: 'providers' });
  const controlled = props.controlled, hasExternalProviders = !!controlled?.providers, showVariants = () => controlled?.showVariants !== false;
  const tab = controlled ? 'model' : (props.initialTab ?? 'model'), desktop = platform?.desktop === true, compact = platform.os === 'android' && tab === 'model';
  const autoHeight = desktop && tab === 'agent' && props.embedded;
  const rowLayout = compact
    ? { minHeight: 48, minHeightWithProvider: 60, estimatedHeight: 58, paddingVertical: 6, title: { fontSize: 13, lineHeight: 19 }, meta: { fontSize: 11.5, lineHeight: 15 }, providerLineHeight: 14, logoSize: 13, checkSize: 15, capabilitySize: 11, capabilityBox: 14, dividerHeight: 10, chevronSize: 13, starSize: 15 }
    : { minHeight: 52, minHeightWithProvider: 66, estimatedHeight: 64, paddingVertical: 8, title: { fontSize: 14, lineHeight: 20 }, meta: { fontSize: 12, lineHeight: 16 }, providerLineHeight: 15, logoSize: 14, checkSize: 16, capabilitySize: 12, capabilityBox: 15, dividerHeight: 11, chevronSize: 14, starSize: 16 };
  const draft = props.draft, target = props.target, remote = draft?.remoteProject?.remote ?? target?.remote, directory = controlled ? (controlled.directory ?? '') : (draft?.directory ?? target!.directory);
  const captured = readEpoch();
  let alive = true, attempt = 0; cleanup(() => { alive = false; attempt++; });
  const baseRequest = controlled?.request ?? (remote ? bindRemoteRequest(app.runtimeScope(), remote) : captureHostRequest());
  const request: ReturnType<typeof captureHostRequest> = (p, m, b) => draft?.captureOperation ? draft.captureOperation().request(p, m, b) : baseRequest(p, m, b);
  const isActive = () => (props.active ? props.active() : true);
  const current = () => alive && readEpoch() === captured && isActive() && (!draft || draft.current()) && (!controlled?.current || controlled.current()), sessionSelection = props.sessionSelection;
  const resolvedScope = sessionSelection?.catalogScope ?? stableCatalogScope(app.connection?.(), remote) ?? (remote ? JSON.stringify([app.runtimeScope(), remote]) : app.runtimeScope() ? JSON.stringify(app.runtimeScope()) : undefined);
  const catalog = createNewSessionCatalog(directory, current, request, resolvedScope, !!remote);
  cleanup(catalog.dispose);
  effect(() => { catalogHydrationRevision(); untracked(() => catalog.syncFromCache?.()); });
  const { agents, preferences, preferencesReady, persistPreference } = catalog;
  const providers = hasExternalProviders ? controlled!.providers! : catalog.providers;
  const providersReady = hasExternalProviders ? (controlled!.providersReady ?? (() => true)) : catalog.providersReady;
  const partial = hasExternalProviders ? (controlled!.partial ?? (() => false)) : catalog.partial;
  const localSelection = signal<Row>({}), localSelectionReady = signal(false), search = signal(''), expandedModel = signal('');
  const readingSelection = signal(false), pending = signal(false), error = signal(''), variantTarget = signal<PickerModel | null>(null), desktopVariantMenu = signal<DesktopVariantMenuTarget | null>(null), memory = signal<Row>({}), activeProvider = signal<string | null>(null);
  const selection = draft?.selection ?? sessionSelection?.value ?? localSelection, selectionReady = controlled ? () => true : draft ? () => draft.status() === 'ready' : sessionSelection?.ready ?? localSelectionReady;
  const loading = () => controlled ? Boolean(controlled.loading?.()) || (!hasExternalProviders && catalog.busy()) : (catalog.busy() || (tab === 'model' && fetchingEngines() && !terminal()) || (draft ? draft.status() === 'loading' : sessionSelection?.loading() ?? readingSelection()));
  const loadError = () => error() || controlled?.error?.() || catalog.error() || (!loading() && !selectionReady() ? t(tab === 'model' ? 'chat.modelControls.loadFailed' : 'chat.modelControls.agentLoadFailed') : '');
  const hostID = app.connection?.()?.id ?? app.runtimeScope()?.hostID, variantMemory = openModelVariantMemory(target?.kind === 'session' && hostID ? { hostID: variantHostID(hostID, remote), directory, sessionID: target.id } : null);
  const selectedModel = (): ModelRef => { if (controlled) return controlled.selected(); const v = record(selection()), m = target?.kind === 'assistant' ? { providerID: v.providerID, id: v.modelID, variant: v.variant } : record(v.model); return { providerID: text(m.providerID), modelID: text(m.id), ...(text(m.variant) ? { variant: text(m.variant) } : {}) }; };
  const supportsTerminals = !controlled && (!!draft || target?.kind === 'session');
  const engine = computed(() => supportsTerminals ? terminalName(selectedModel().providerID) : undefined);
  const terminal = computed(() => engine() ? catalog.terminals().find(group => group.available && group.id === engine()) : undefined);
  const engineKey = (id: string) => JSON.stringify(['agent-model', resolvedScope ?? captured, directory, target?.id ?? 'draft', id]);
  const fetchingEngines = signal(false);

  async function load(preserveError = false, includeExternalReload = false) {
    const serial = ++attempt; if (!current()) return;
    const readEngines = async () => {
      fetchingEngines.set(true);
      try { await catalog.loadTerminals(); }
      finally { if (alive && serial === attempt) fetchingEngines.set(false); }
    };
    if (supportsTerminals && tab === 'agent') void readEngines();
    readingSelection.set(!selectionReady()); if (!preserveError) error.set('');
    const applySelection = async () => {
      if (controlled) { if (includeExternalReload) await controlled.reload?.(); return; }
      if (!target) return;
      if (sessionSelection) { if (!selectionReady() && !sessionSelection.loading()) await sessionSelection.reload(); return; }
      const value = await request(target.kind === 'session' ? `/api/session/${encodeURIComponent(target.id)}?${query(directory)}` : '/api/yuri/assistants/snapshot');
      if (!current() || serial !== attempt) return;
      const result = target.kind === 'session' ? record(unwrap(value)) : list(record(value).assistants).find(b => b.id === target.id);
      if (!result || result.id !== target.id) throw new Error(t('assistants.state.invalidConfiguration'));
      localSelection.set(result); localSelectionReady.set(true); readingSelection.set(false);
    };
    const catalogMode = controlled && hasExternalProviders ? 'preferences' : tab;
    const loadCatalog = async () => {
      if (supportsTerminals && tab === 'model' && !selectionReady()) await selectionTask;
      if (!current() || serial !== attempt) return;
      if (tab === 'model' && engine()) return readEngines();
      await catalog.load(catalogMode);
    };
    const selectionTask = applySelection();
    const results = await Promise.allSettled([loadCatalog(), selectionTask, tab === 'model' && !controlled ? variantMemory.read().then(v => {
      if (!current() || serial !== attempt) return;
      const next = record(v), prev = untracked(memory);
      const nextKeys = Object.keys(next), prevKeys = Object.keys(prev);
      if (nextKeys.length === 0 && prevKeys.length === 0) return;
      if (nextKeys.length === prevKeys.length && JSON.stringify(prev) === JSON.stringify(next)) return;
      memory.set(next);
    }) : Promise.resolve()]);
    if (!current() || serial !== attempt) { if (alive && serial === attempt) readingSelection.set(false); return; }
    const failures = [...results.flatMap(r => r.status === 'rejected' ? [String(r.reason instanceof Error ? r.reason.message : r.reason)] : []), ...(catalog.error() ? [catalog.error()] : [])];
    if (failures.length) error.set([preserveError ? error() : '', ...failures].filter(Boolean).join('\n'));
    readingSelection.set(false);
  }

  const hasModels = computed(() => providers().some(p => Object.keys(record(p.models)).length > 0));
  const openCodeEntries = computed(() => tab === 'model' && (preferencesReady() || hasModels()) ? pickerModels(providers(), preferences(), desktop) : []);
  const entries = computed(() => engine() ? terminal()?.entries ?? [] : openCodeEntries());
  const lists = computed(() => pickerLists(entries(), preferences(), selectedModel())), groups = computed(() => rankedPickerGroups(entries(), '', preferences(), selectedModel()));
  const hasQuery = computed(() => search().trim().length > 0), results = computed(() => hasQuery() ? rankPickerSearchEntries(entries(), search().trim(), preferences(), selectedModel()) : []);
  const rows = computed(() => hasQuery() ? pickerModelRows('search', results()) : terminal() ? pickerModelRows('provider', entries()) : pickerBrowseRows(lists(), groups(), { favorites: t('chat.modelControls.favorites'), recents: t('chat.modelControls.recent') }));
  let topRow: PickerRow | undefined, scrollTop = 0, modelList: ListRef | null = null, modelScroll: ScrollRef | null = null, railPin: { offset?: number } | undefined;
  let visibleModelKeys = new Set<string>(), visibleModelMinIndex = Infinity, visibleModelMaxIndex = -1, previousModelRows: readonly PickerRow[] | undefined;
  const modelListViewabilityConfig = { itemVisibleThreshold: 0.99 } as const;
  const resetVisibleModels = () => { visibleModelKeys = new Set(); visibleModelMinIndex = Infinity; visibleModelMaxIndex = -1; };
  const handleModelViewableChange = (viewableItems: Array<{ item: PickerRow; key: string; index: number; isViewable: boolean }>) => {
    topRow = viewableItems[0]?.item;
    followTopRow();
    const next = new Set<string>();
    let min = Infinity, max = -1;
    for (const entry of viewableItems) {
      if (!entry.isViewable) continue;
      const key = entry.key ?? entry.item?.key;
      if (key) next.add(key);
      const idx = typeof entry.index === 'number' ? entry.index : (key ? rowIndexByKey().get(key) : undefined);
      if (idx !== undefined) {
        if (idx < min) min = idx;
        if (idx > max) max = idx;
      }
    }
    visibleModelKeys = next;
    visibleModelMinIndex = min;
    visibleModelMaxIndex = max;
  };
  const railRefs = new Map<string | null, ViewRef>();
  const setActiveProvider = (id: string | null) => { if (activeProvider() !== id) { activeProvider.set(id); railRefs.get(id)?.reveal({ vertical: 'nearest', animated: false }); } };
  const jumpToProvider = (id: string | null) => {
    const i = id === null ? 0 : rows().findIndex(r => r.section === 'provider' && r.providerID === id);
    if (hasQuery() || i < 0) return;
    railPin = {}; setActiveProvider(id); resetVisibleModels();
    if (id === null) modelScroll?.scrollTo({ y: 0, animated: false }); else modelList?.scrollToIndex({ index: i, animated: false });
  };
  const updateSearch = (value: string) => {
    if (value === search()) return;
    search.set(value); expandedModel.set(''); desktopVariantMenu.set(null); railPin = undefined; setActiveProvider(null);
  };
  const followTopRow = () => { if (!variantTarget() && !hasQuery() && !railPin) setActiveProvider(scrollTop > 1 && topRow?.section === 'provider' ? topRow.providerID ?? null : null); };
  const detailScrollVersion = signal(0);
  const onModelScroll = ({ offset }: ScrollEvent) => {
    const moved = Math.abs(offset.y - scrollTop) > 1;
    scrollTop = offset.y;
    if (desktop && moved) {
      detailScrollVersion.set(untracked(detailScrollVersion) + 1);
      if (untracked(desktopVariantMenu)) desktopVariantMenu.set(null);
    }
    if (tab !== 'model' || variantTarget() || hasQuery()) return;
    if (railPin) { railPin.offset ??= offset.y; if (Math.abs(offset.y - railPin.offset) < 2) return; railPin = undefined; }
    followTopRow();
  };
  const agentOptions = computed(() => {
    if (tab !== 'agent') return [];
    const roles = engine() ? [] : agents().map(role => ({ role, engineID: '', available: true }));
    if (!supportsTerminals) return roles;
    const external = catalog.terminals().map(group => ({ role: { name: group.name } as Row, engineID: group.id, available: group.available }))
      .sort((a, b) => Number(b.available) - Number(a.available));
    if (engine()) external.unshift({ role: { name: 'OpenCode' }, engineID: 'opencode', available: true });
    return [...roles, ...external];
  });
  type AgentOption = ReturnType<typeof agentOptions>[number];
  const optionID = (a: AgentOption) => a.engineID ? `terminal:${a.engineID}` : (!draft && text(a.role.id)) || text(a.role.name);
  const filteredAgents = computed(() => {
    if (tab !== 'agent') return [];
    const term = search().trim();
    const list = agentOptions();
    if (!term) return list;
    return scoreByFuzzyQuery(list, term, a => [text(a.role.name), draftAgentLabel(a.role), text(a.role.description), a.engineID]).map(entry => entry.item);
  });
  const preferenceIndex = computed(() => createPickerPreferenceIndex(preferences()));
  const favorite = (e: ModelRef) => isFavoriteModel(e, preferenceIndex());
  const resolveVariant = (e: PickerModel, clickRemembered = false) => resolvedVariant(e, selectedModel(), preferences(), clickRemembered, draft ? text(preferences().defaultVariant) : rememberedModelVariant(memory(), text(selection().agent), e), preferenceIndex());
  const displayVariant = (e: PickerModel, showProvider = false) => resolveVariant(e, showProvider && !sameModel(e, selectedModel()));
  const busyOrLocked = () => pending() || !selectionReady() || (loading() && !terminal());

  async function toggleFavorite(entry: PickerModel) {
    if (!current() || pending() || loading() || !preferencesReady()) return;
    pending.set(true); error.set('');
    const remembered = modelRefs(preferences().favoriteModels).find(r => sameModel(r, entry))?.variant ?? modelRefs(preferences().recentModels).find(r => sameModel(r, entry))?.variant;
    const variant = sameModel(entry, selectedModel()) ? selectedModel().variant : remembered;
    try { await persistPreference('favorite', { providerID: entry.providerID, modelID: entry.modelID, ...(variant ? { variant } : {}) }); }
    catch (c) { if (current()) { error.set(errMsg(c)); await load(true); } }
    finally { if (current()) pending.set(false); }
  }
  // Recents are bookkeeping: they outlive the sheet, never hold it open and never surface an error.
  function rememberRecent(model: { providerID: string; id: string; variant?: string }) {
    if (terminalName(model.providerID)) return;
    const ref: ModelRef = { providerID: text(model.providerID), modelID: text(model.id), ...(text(model.variant) ? { variant: text(model.variant) } : {}) }, agent = text(selection().agent);
    let capturedOp: { current: () => boolean; request: typeof request } | undefined;
    if (controlled?.request) {
      capturedOp = { current: controlled.current ?? (() => readEpoch() === captured), request: controlled.request };
    } else {
      try { capturedOp = draft?.captureOperation ? draft.captureOperation() : host ? host.captureHostOperation(remote) : captureHostOperation(remote); } catch { /* fallback below */ }
    }
    if (!capturedOp || !capturedOp.current()) capturedOp = { current: () => readEpoch() === captured, request: baseRequest };
    const { current: valid, request: sendRecent } = capturedOp;
    void (async () => { if (!draft && !controlled) memory.set(await variantMemory.save(agent, ref, valid)); await persistPreference('recent', ref, valid, sendRecent); })().catch(() => {});
  }
  async function save(body: { model?: { providerID: string; id: string; variant?: string }; agent?: string }) {
    if (!current() || busyOrLocked()) return;
    pending.set(true); error.set('');
    try {
      if (draft) {
        if (body.agent && record(agents().find(r => r.name === body.agent)?.model).modelID && !catalog.providersReady()) { await catalog.load('model'); if (!current()) return; if (catalog.error()) throw new Error(t('common.unavailable')); }
        const prev = draft.selection(), selecting = draft.select(body.agent ? agentDraftSelection(prev, body.agent, agents(), providers(), true) : { ...prev, ...body });
        if (body.model) {
          // The draft write is the authority used by the next Agent picker and the first send.
          // Keep the picker mounted until Relay has accepted that write so the next catalog read
          // cannot race the selection operation and report a misleading unavailable state.
          await selecting;
          rememberRecent(body.model);
          props.onDone();
          return;
        }
        await selecting;
      } else if (target?.kind === 'session') {
        if (body.agent && props.onSelectAgent) await props.onSelectAgent(body.agent);
        else await request(`${sessionPath(target.id, body.model ? 'model' : 'agent')}?${query(directory)}`, 'POST', body);
      } else if (target) {
        const v = record(selection()), bot = typeof v.revision === 'number' ? v : (host ? host.bots() : app.bots()).find(i => i.id === target.id);
        if (!bot || typeof bot.revision !== 'number') throw new Error(t('assistants.composer.selectionSaveFailed'));
        await request(assistantPath(target.id, '').replace(/\/$/, ''), 'PATCH', { expectedRevision: bot.revision, ...(body.model ? { providerID: body.model.providerID, modelID: body.model.id, variant: text(body.model.variant) } : { agent: body.agent }) });
      }
      if (!current()) return;
      if (body.model) rememberRecent(body.model);
      sessionSelection?.onSaved?.(body);
      props.onDone();
    } catch (c) { if (current()) { error.set(errMsg(c)); await load(true); } }
    // Desktop keeps the picker mounted after onDone closes it.
    finally { if (alive) pending.set(false); }
  }
  const retry = async () => { if (current() && !pending() && !loading()) await load(false, true); };
  const selectModel = (entry: PickerModel, variant?: string) => {
    if (!current() || busyOrLocked()) return;
    const cli = terminalName(entry.providerID);
    if (cli ? !terminal()?.entries.some(item => sameModel(item, entry)) : engine() || !(preferencesReady() || hasModels())) return;
    chatPressFeedback();
    const resolved = !cli && showVariants() ? variant : undefined;
    variantTarget.set(null);
    desktopVariantMenu.set(null);
    if (controlled) {
      const ref: ModelRef = { providerID: entry.providerID, modelID: entry.modelID, ...(resolved ? { variant: resolved } : {}) };
      void controlled.onSelect(ref);
      if (controlled.rememberRecent !== false) rememberRecent(wireModelOf(ref));
      props.onDone();
      return;
    }
    if (sessionSelection?.choose) sessionSelection.choose({ providerID: entry.providerID, modelID: entry.modelID, variant: resolved });
    else void save({ model: wireModelOf({ providerID: entry.providerID, modelID: entry.modelID, variant: resolved }) });
  };
  async function selectAgentOption(option: AgentOption) {
    if (!current() || busyOrLocked() || !option.available) return;
    const id = option.engineID;
    if (!id) return save({ agent: optionID(option) });
    if (id === engine()) return props.onDone();
    const previous = selectedModel(), prior = engine() ?? 'opencode';
    const remembered = nativeCatalogCache.peek<ModelRef>(engineKey(id));
    let ref: ModelRef | undefined;
    if (id === 'opencode') {
      ref = remembered;
      if (!ref) {
        if (!catalog.providersReady() || !preferencesReady()) await catalog.load('model');
        if (!current() || prior !== engine() || busyOrLocked()) return;
        const model = defaultDraftSelection(agents(), providers(), { ...preferences(), defaultAgent: selection().agent }, catalog.opencode()).model;
        if (model && !terminalName(model.providerID)) ref = { providerID: model.providerID, modelID: model.id, variant: model.variant };
      }
    } else {
      const models = catalog.terminals().find(group => group.id === id && group.available)?.entries ?? [];
      const entry = models.find(item => remembered && sameModel(item, remembered)) ?? models.find(item => item.modelID === '__default__') ?? models[0];
      if (entry) ref = { providerID: entry.providerID, modelID: entry.modelID };
    }
    if (!ref) { error.set(t('common.unavailable')); return; }
    if (previous.providerID && previous.modelID) nativeCatalogCache.write(engineKey(prior), previous);
    chatPressFeedback();
    if (sessionSelection?.choose) sessionSelection.choose(ref);
    else await save({ model: wireModelOf(ref) });
  }
  const clearControlledModel = () => {
    if (!controlled || !current() || busyOrLocked()) return;
    chatPressFeedback();
    if (controlled.onClear) void controlled.onClear();
    else void controlled.onSelect({ providerID: '', modelID: '', variant: '' });
    props.onDone();
  };
  const warmRefreshReady = () => desktop && selectionReady() && (tab === 'model' ? Boolean((hasExternalProviders ? providersReady() : catalog.providersReady?.()) && catalog.preferencesReady?.()) : Boolean(catalog.agentsReady?.()));
  let warmRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  const clearWarmRefresh = () => { if (warmRefreshTimer !== undefined) { clearTimeout(warmRefreshTimer); warmRefreshTimer = undefined; } };
  cleanup(clearWarmRefresh);
  const scheduleLoad = () => {
    clearWarmRefresh();
    // Defer background catalog revalidation past the desktop popover entrance animation when cached data is already ready.
    if (warmRefreshReady()) {
      warmRefreshTimer = setTimeout(() => { warmRefreshTimer = undefined; if (current()) void load(); }, 180);
      return;
    }
    void load();
  };
  if (draft || controlled || props.active) {
    let wasActive = false;
    effect(() => { const a = current(); if (a !== wasActive) { wasActive = a; if (a) untracked(scheduleLoad); else { clearWarmRefresh(); variantTarget.set(null); desktopVariantMenu.set(null); } } });
  } else scheduleLoad();

  const variantLabel = (variant?: string) => formatPickerVariantLabel(variant, t('chat.modelControls.default'));
  const contextText = (entry: PickerModel) => contextLabel(entry.model, effectiveLocale());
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
  const highlightedModelKey = computed(() => highlightedModelRow()?.key);
  const hoveredModelKey = signal<string | null>(null);
  let hoverReleaseTimer: ReturnType<typeof setTimeout> | undefined;
  const cancelHoverRelease = () => { if (hoverReleaseTimer !== undefined) { clearTimeout(hoverReleaseTimer); hoverReleaseTimer = undefined; } };
  // Grace period so the pointer can travel from the row onto the detail card.
  const releaseHoverSoon = () => {
    cancelHoverRelease();
    hoverReleaseTimer = setTimeout(() => { hoverReleaseTimer = undefined; hoveredModelKey.set(null); }, MODEL_DETAIL_RELEASE_MS);
  };
  cleanup(cancelHoverRelease);
  const hoveredModelRow = computed(() => {
    const row = highlightedModelRow();
    return row && row.key === hoveredModelKey() ? row : undefined;
  });
  const highlightedAgent = computed(() => tab === 'agent' ? filteredAgents()[highlightedIndex()] : undefined);
  const highlightedHasVariants = computed(() => {
    if (!showVariants()) return false;
    const entry = highlightedModelRow()?.entry;
    return !!entry && modelVariants(entry).length > 0;
  });
  const hasPendingVariant = (entry: PickerModel) => Object.prototype.hasOwnProperty.call(pendingVariants(), modelKey(entry));
  const effectiveDisplayVariant = (entry: PickerModel, showProvider = false) =>
    hasPendingVariant(entry) ? (pendingVariants()[modelKey(entry)] || undefined) : displayVariant(entry, showProvider);
  const effectiveResolveVariant = (entry: PickerModel, showProvider = false) =>
    hasPendingVariant(entry) ? (pendingVariants()[modelKey(entry)] || undefined) : resolveVariant(entry, showProvider);

  effect(() => {
    search().trim();
    untracked(() => {
      resetVisibleModels();
      // Reset the virtual list's anchor when filtering a scrolled result set.
      if (tab === 'model' && hasQuery() && modelList && rows().length) modelList.scrollToIndex({ index: 0, animated: false });
      else modelScroll?.scrollTo({ y: 0, animated: false });
    });
  });

  let desktopSelectHighlighted: (() => void) | undefined;
  const agentRowRefs = new Map<string, ViewRef>();
  const modelRowRefs = new Map<string, ViewRef>();
  const variantButtonRefs = new Map<string, ViewRef>();
  if (desktop) {
    effect(() => { search(); untracked(() => highlightedIndex.set(0)); });
    effect(() => {
      if (tab !== 'model') return;
      const nextRows = rows();
      untracked(() => {
        if (previousModelRows === undefined || nextRows.length !== previousModelRows.length || nextRows.some((r, i) => r.key !== previousModelRows![i]!.key)) {
          previousModelRows = nextRows;
          resetVisibleModels();
        }
      });
    });
    effect(() => {
      if (tab === 'model' && (!isActive() || variantTarget())) resetVisibleModels();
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
      const prev = highlightedIndex();
      let next = (prev + delta + count) % count;
      if (tab === 'agent') {
        while (next !== prev && !filteredAgents()[next]?.available) next = (next + delta + count) % count;
      }
      cancelHoverRelease();
      hoveredModelKey.set(null);
      highlightedIndex.set(next);
      if (tab === 'model') {
        const targetRow = selectableModelRows()[next];
        if (!targetRow) return;
        const rowIndex = rowIndexByKey().get(targetRow.key);
        if (rowIndex === undefined || visibleModelKeys.has(targetRow.key)) return;
        let viewPosition: number;
        if (visibleModelMaxIndex >= 0) {
          if (rowIndex < visibleModelMinIndex) viewPosition = 0;
          else if (rowIndex > visibleModelMaxIndex) viewPosition = 1;
          else viewPosition = delta < 0 ? 0 : 1;
        } else {
          const wrappedDownToTop = delta > 0 && next < prev;
          const wrappedUpToBottom = delta < 0 && next > prev;
          viewPosition = wrappedDownToTop ? 0 : wrappedUpToBottom ? 1 : delta < 0 ? 0 : 1;
        }
        const scrollIndex = viewPosition === 0 && next === 0 ? 0 : rowIndex;
        modelList?.scrollToIndex({ index: scrollIndex, animated: false, viewPosition });
        resetVisibleModels();
      } else {
        const agent = filteredAgents()[next];
        if (agent) {
          const id = optionID(agent);
          agentRowRefs.get(id)?.reveal({ vertical: 'nearest', animated: false });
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
        void selectAgentOption(agent);
      }
    };
    desktopSelectHighlighted = selectHighlighted;
    const cycleAgent = (delta: -1 | 1) => {
      if (variantTarget() || terminal() || terminalName(selectedModel().providerID)) return;
      if (props.onCycleAgent) {
        void Promise.resolve(props.onCycleAgent(delta)).then(() => {
          if (current() && !draft && !sessionSelection) void load(true);
        });
        return;
      }
      const list = agents();
      if (list.length === 0) return;
      const currentAgent = text(selection().agent) || 'build';
      const ids = list.map(agent => (draft ? text(agent.name) : text(agent.id) || text(agent.name))).filter(Boolean);
      if (ids.length <= 1) return;
      const idx = ids.indexOf(currentAgent);
      const nextId = ids[((idx >= 0 ? idx : 0) + delta + ids.length) % ids.length];
      if (nextId && nextId !== currentAgent) void save({ agent: nextId });
    };
    effect(() => {
      if (!current() || !isActive() || variantTarget() || desktopVariantMenu()) return;
      if (!desktopWindowAcceptsKeys()) return;
      cleanup(keymap.bind({ up: () => moveHighlight(-1), down: () => moveHighlight(1) }, { when: 'always', repeat: true, overFocused: true }));
      cleanup(keymap.bind({ enter: selectHighlighted }, { when: 'always', overFocused: true }));
      if (props.embedded) {
        cleanup(keymap.bind(controlled ? { escape: () => props.onDone() } : { tab: () => cycleAgent(1), 'shift+tab': () => cycleAgent(-1), escape: () => props.onDone() }, { when: 'always', overFocused: true }));
      }
    });
    // Separate effect for variant left/right so up/down never unbind/rebind on highlight changes.
    effect(() => {
      if (!current() || !isActive() || variantTarget() || desktopVariantMenu() || tab !== 'model' || !highlightedHasVariants()) return;
      if (!desktopWindowAcceptsKeys()) return;
      cleanup(keymap.bind({ left: () => cycleHighlightedVariant(-1), right: () => cycleHighlightedVariant(1) }, { when: 'always', repeat: true, overFocused: true }));
    });
    effect(() => {
      if (!current() || !isActive() || !variantTarget() || !props.embedded) return;
      if (!desktopWindowAcceptsKeys()) return;
      cleanup(keymap.bind('escape', () => variantTarget.set(null), { when: 'always', overFocused: true }));
    });
  }

  const inset = desktop ? '' : compact ? 'px-3' : tab === 'model' ? 'px-4' : 'px-2', usesGrabber = props.embedded && platform.os === 'ios';
  const bottomPad = () => (desktop ? 8 : 24) + (props.embedded ? safeArea().bottom : 0) + (props.sheet?.clippedBottom() ?? 0);
  const showingModels = () => tab === 'model' && !variantTarget(), hasItems = () => tab === 'model' ? entries().length > 0 : agentOptions().length > 0;
  const blockingError = () => !variantTarget() && !loading() && (!!loadError() || !!engine()) && !hasItems(), blockingCatalogEmpty = () => !variantTarget() && !loading() && !loadError() && !engine() && !hasItems() && (tab === 'model' ? (hasExternalProviders ? providersReady() : preferencesReady() && providersReady()) : (catalog.agentsReady?.() ?? true));
  const initialLoading = () => !variantTarget() && loading() && !hasItems() && !blockingError();
  const blockingEmpty = () => blockingError() || blockingCatalogEmpty(), searchEmpty = () => !variantTarget() && !loading() && !blockingEmpty() && hasQuery() && (tab === 'model' ? results().length === 0 : filteredAgents().length === 0);
  const emptySpec = () => {
    if (initialLoading()) {
      const hostLabel = draft?.remoteProject?.hostLabel || target?.remoteProject?.hostLabel;
      return {
        kind: 'connecting' as const,
        testID: 'model-picker-loading',
        message: remote
          ? (hostLabel ? t('desktopHostSwitcher.startup.connectingTo', { host: hostLabel }) : t('remoteProjects.state.connecting'))
          : t('common.loading'),
      };
    }
    if (blockingError()) return { kind: 'unavailable' as const, alert: true, testID: 'model-picker-error', message: t(tab === 'model' ? 'chat.modelControls.loadFailed' : 'chat.modelControls.agentLoadFailed'), actionLabel: t('chat.questionDelegate.retry'), actionIcon: 'refresh' as const, actionTestID: 'model-picker-retry', actionDisabled: loading() || pending(), onAction: () => { void retry(); } };
    if (blockingCatalogEmpty()) { const add = tab === 'model' && (!!props.onOpenProviders || desktop); return { kind: 'empty' as const, testID: 'model-picker-empty', message: t(tab === 'model' ? 'chat.modelControls.emptyCatalog' : 'chat.modelControls.emptyAgents'), actionLabel: t(add ? 'chat.modelControls.addNewProvider' : 'chat.questionDelegate.retry'), actionIcon: (add ? 'add' : 'refresh') as 'add' | 'refresh', actionTestID: add ? 'model-picker-open-providers' : 'model-picker-retry', actionDisabled: loading() || pending(), onAction: () => { if (add) { if (props.onOpenProviders) props.onOpenProviders(); else { props.onDone(); openProviders(); } } else void retry(); } }; }
    return searchEmpty() ? { kind: 'search' as const, testID: 'model-picker-search-empty', message: t(tab === 'model' ? 'chat.modelControls.noProvidersOrModelsFound' : 'commandPalette.empty.noResults'), actionLabel: t('chat.modelControls.clearSearch'), actionIcon: 'close' as const, actionTestID: 'model-picker-clear-search', onAction: () => { if (current()) updateSearch(''); } } : null;
  };
  const sectionID = (r: PickerRow) => r.section === 'favorite' ? 'model-favorites' : r.section === 'recent' ? 'model-recents' : r.section === 'provider' ? `model-provider-group-${r.providerID}` : undefined;
  const railButton = (id: string | null, label: string) => {
    const sel = () => !hasQuery() && activeProvider() === id;
    return <Button testID={id === null ? 'model-rail-all' : `model-provider-${id}`} ref={n => { if (n) railRefs.set(id, n); else railRefs.delete(id); }}
      class={desktop ? undefined : `h-11 w-11 items-center justify-center rounded-xl ${sel() ? 'bg-secondary' : 'active:bg-accent'}`}
      style={desktop ? { width: 30, height: 30, borderRadius: 9, borderWidth: 0, alignItems: 'center', justifyContent: 'center', backgroundColor: sel() ? desktopGlassActiveFill() : 'transparent', ...desktopRowInstantStyle } : undefined}
      hoverStyle={desktop ? { backgroundColor: sel() ? desktopGlassActiveFill() : desktopGlassHoverFill() } : undefined}
      accessibilityLabel={label} selected={sel()} disabled={hasQuery()} onPress={() => jumpToProvider(id)}>
      {id === null ? <Icon name="list-unordered" size={16} /> : <NativeProviderLogo providerID={id} size={16} />}
    </Button>;
  };
  const renderModel = (row: () => PickerRow) => {
    const entry = () => row().entry!, showProvider = () => row().section !== 'provider', expanded = () => expandedModel() === row().key;
    const pressed = signal(false), fb = { onPressDown: () => pressed.set(true), onPressUp: () => pressed.set(false) }, ctx = () => contextText(entry());
    if (desktop) {
      const providerName = () => text(entry().provider.name) || entry().providerID;
      const compactCtx = () => ctx().replace(/\s*ctx$/i, '');
      const subtitle = () => showProvider() && compactCtx() ? `${providerName()} · ${compactCtx()}` : showProvider() ? providerName() : compactCtx();
      const isHighlighted = computed(() => highlightedModelKey() === row().key);
      const isSelected = computed(() => sameModel(entry(), selectedModel()));
      const isFav = computed(() => favorite(entry()));
      let rowNode: ViewRef | null = null;
      let variantBtnNode: ViewRef | null = null;
      let registeredKey = '';
      effect(() => {
        const k = row().key;
        if (registeredKey && registeredKey !== k) {
          if (modelRowRefs.get(registeredKey) === rowNode) modelRowRefs.delete(registeredKey);
          if (variantButtonRefs.get(registeredKey) === variantBtnNode) variantButtonRefs.delete(registeredKey);
        }
        registeredKey = k;
        if (rowNode) modelRowRefs.set(k, rowNode);
        if (variantBtnNode) variantButtonRefs.set(k, variantBtnNode);
      });
      cleanup(() => {
        if (registeredKey) {
          if (modelRowRefs.get(registeredKey) === rowNode) modelRowRefs.delete(registeredKey);
          if (variantButtonRefs.get(registeredKey) === variantBtnNode) variantButtonRefs.delete(registeredKey);
        }
      });
      return <View
        ref={node => {
          const prev = rowNode;
          rowNode = node;
          const k = untracked(() => row().key);
          if (node) {
            registeredKey = k;
            modelRowRefs.set(k, node);
          } else if (registeredKey && modelRowRefs.get(registeredKey) === prev) {
            modelRowRefs.delete(registeredKey);
          }
        }}
        style={{
          marginHorizontal: 4,
          paddingHorizontal: 10,
          paddingVertical: 7,
          borderRadius: 10,
          borderWidth: 0,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
          backgroundColor: pressed() || isHighlighted() ? desktopGlassActiveFill() : isSelected() ? desktopGlassHoverFill() : 'transparent',
          ...desktopRowInstantStyle,
        }}
        hoverStyle={{ backgroundColor: pressed() || isHighlighted() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
        onMouseEnter={() => {
          const idx = selectableModelIndex().get(row().key);
          if (idx !== undefined && untracked(highlightedIndex) !== idx) highlightedIndex.set(idx);
          cancelHoverRelease();
          hoveredModelKey.set(row().key);
        }}
        onMouseLeave={() => {
          if (untracked(hoveredModelKey) === row().key) releaseHoverSoon();
        }}
      >
        <Button testID={`model-${entry().providerID}-${entry().modelID}`} {...fb} class="flex-1 min-w-0 justify-center disabled:opacity-40" style={{ ...desktopModelButtonStyle, gap: 1 }} disabled={busyOrLocked()} onPress={() => selectModel(entry(), effectiveResolveVariant(entry(), showProvider()))}>
          <View class="flex-row items-center gap-1.5">
            <NativeModelLogo modelID={entry().modelID} providerID={entry().providerID} size={14} />
            <Text style={{ color: token('foreground'), fontSize: 12.5, lineHeight: 17, fontWeight: '500', flexShrink: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>{terminalName(entry().providerID) && entry().modelID === '__default__' ? t('chat.modelControls.default') : modelLabel(entry())}</Text>
            <If when={isSelected()}><Icon name="check" size={13} color={token('primary')} /></If>
          </View>
          <If when={!!subtitle()}>
            <Text style={{ color: token('muted-foreground'), fontSize: 11, lineHeight: 14, paddingLeft: 20, numberOfLines: 1, textOverflow: 'ellipsis', opacity: 0.78 }}>{subtitle()}</Text>
          </If>
        </Button>
        <If when={showVariants() && modelVariants(entry()).length > 0}>
          <Button
            ref={node => {
              const prev = variantBtnNode;
              variantBtnNode = node;
              const k = untracked(() => row().key);
              if (node) {
                registeredKey = k;
                variantButtonRefs.set(k, node);
              } else if (registeredKey && variantButtonRefs.get(registeredKey) === prev) {
                variantButtonRefs.delete(registeredKey);
              }
            }}
            testID={`model-variant-${entry().providerID}-${entry().modelID}`}
            {...fb}
            class="shrink-0 flex-row items-center gap-1"
            style={{
              ...desktopVariantButtonStyle,
              backgroundColor: desktopVariantMenu()?.rowKey === row().key ? desktopGlassInsetFill() : 'transparent',
            }}
            hoverStyle={{ backgroundColor: desktopGlassInsetFill() }}
            accessibilityLabel={t('chat.modelControls.showThinkingModes')}
            disabled={pending()}
            onPress={() => {
              const k = row().key;
              const idx = selectableModelIndex().get(k);
              if (idx !== undefined && untracked(highlightedIndex) !== idx) highlightedIndex.set(idx);
              if (untracked(desktopVariantMenu)?.rowKey === k) {
                desktopVariantMenu.set(null);
              } else {
                desktopVariantMenu.set({ rowKey: k, entry: entry(), selected: effectiveDisplayVariant(entry(), showProvider()) });
              }
            }}
          >
            <Icon name="brain-ai-3" size={12} color={token('muted-foreground')} />
            <Text style={{ color: token('muted-foreground'), fontSize: 11, lineHeight: 14, fontWeight: '500', flexShrink: 0, numberOfLines: 1 }}>{variantLabel(effectiveDisplayVariant(entry(), showProvider()))}</Text>
            <Icon name="arrow-right-s" size={11} color={token('muted-foreground')} opacity={0.75} />
          </Button>
        </If>
        <If when={!terminalName(entry().providerID)}><Button testID={`model-favorite-${entry().providerID}-${entry().modelID}`} {...fb} class="items-center justify-center" style={desktopFavoriteButtonStyle} hoverStyle={{ backgroundColor: desktopGlassInsetFill() }} accessibilityLabel={t(isFav() ? 'chat.modelControls.removeFromFavorites' : 'chat.modelControls.addToFavorites')} disabled={pending() || loading() || !preferencesReady()} onPress={() => { void toggleFavorite(entry()); }}>
          <Icon name={isFav() ? 'star-fill' : 'star'} size={13} color={isFav() ? '#E5A04D' : token('muted-foreground')} opacity={isFav() ? undefined : 0.55} />
        </Button></If>
      </View>;
    }
    return <View>
      <View class="mx-1 px-2 rounded-lg flex-row items-center gap-1.5" hoverStyle={{ backgroundColor: token('accent') }} style={{ backgroundColor: pressed() ? token('accent') : 'transparent' }}>
        <Button testID={`model-${entry().providerID}-${entry().modelID}`} {...fb} class="min-w-0 flex-1 flex-row items-center disabled:opacity-40" style={{ minHeight: showProvider() ? rowLayout.minHeightWithProvider : rowLayout.minHeight, paddingVertical: rowLayout.paddingVertical }} disabled={busyOrLocked()} onPress={() => selectModel(entry(), resolveVariant(entry(), showProvider()))}>
          <View class="min-w-0 flex-1 gap-0.5">
            <If when={showProvider()}><Text style={{ color: token('muted-foreground'), ...rowLayout.meta, lineHeight: rowLayout.providerLineHeight, opacity: 0.6, numberOfLines: 1 }}>{text(entry().provider.name) || entry().providerID}</Text></If>
            <View class="flex-row items-center gap-1.5"><NativeModelLogo modelID={entry().modelID} providerID={entry().providerID} size={rowLayout.logoSize} /><Text style={{ color: token('foreground'), minWidth: 0, flexShrink: 1, numberOfLines: 1, ...rowLayout.title, fontWeight: '500' }}>{terminalName(entry().providerID) && entry().modelID === '__default__' ? t('chat.modelControls.default') : modelLabel(entry())}</Text><If when={sameModel(entry(), selectedModel())}><Icon name="check" size={rowLayout.checkSize} /></If></View>
            <View class="flex-row items-center gap-1.5"><If when={ctx()}><Text style={{ ...rowLayout.meta, color: token('muted-foreground'), flexShrink: 0, numberOfLines: 1 }}>{ctx()}</Text></If><If when={ctx() && modelCapabilities(entry().model).length > 0}><View style={{ backgroundColor: `color-mix(in srgb, ${token('border')} 50%, transparent)`, width: 1, height: rowLayout.dividerHeight }} /></If><View class="flex-row items-center gap-1 pl-0.5"><Each of={modelCapabilities(entry().model)}>{cap => <View class="items-center justify-center" style={{ width: rowLayout.capabilityBox, height: rowLayout.capabilityBox, opacity: 0.6 }} accessibilityLabel={t(`chat.modelControls.${cap().label}`)}><Icon name={cap().icon} size={rowLayout.capabilitySize} /></View>}</Each></View></View>
          </View>
        </Button>
        <If when={showVariants() && modelVariants(entry()).length > 0}><Button testID={`model-variant-${entry().providerID}-${entry().modelID}`} {...fb} class="min-h-11 px-1 flex-row items-center gap-0.5" style={compact ? { maxWidth: '32%' } : undefined} accessibilityLabel={t(expanded() ? 'chat.modelControls.hideThinkingModes' : 'chat.modelControls.showThinkingModes')} disabled={pending()} onPress={() => expandedModel.set(expanded() ? '' : row().key)}><Text style={{ color: token('muted-foreground'), minWidth: 0, flexShrink: 1, numberOfLines: 1, ...rowLayout.meta, fontWeight: '500' }}>{variantLabel(displayVariant(entry(), showProvider()))}</Text><Icon name={expanded() ? 'arrow-down-s' : 'arrow-right-s'} size={rowLayout.chevronSize} /></Button></If>
        <If when={!terminalName(entry().providerID)}><Button testID={`model-favorite-${entry().providerID}-${entry().modelID}`} {...fb} class="min-h-11 min-w-9 items-center justify-center" accessibilityLabel={t(favorite(entry()) ? 'chat.modelControls.removeFromFavorites' : 'chat.modelControls.addToFavorites')} disabled={pending() || loading() || !preferencesReady()} onPress={() => { void toggleFavorite(entry()); }}><Icon name={favorite(entry()) ? 'star-fill' : 'star'} size={rowLayout.starSize} opacity={favorite(entry()) ? undefined : 0.6} /></Button></If>
      </View>
      <If when={showVariants() && expanded() && modelVariants(entry()).length > 0}><NativeModelVariants entry={entry()} selected={displayVariant(entry(), showProvider())} disabled={busyOrLocked()} id={`model-effort-${entry().providerID}-${entry().modelID}`} onSelect={v => selectModel(entry(), v)} onMore={() => variantTarget.set({ ...entry(), variant: displayVariant(entry(), showProvider()) })} /></If>
    </View>;
  };

  const content = <View class={autoHeight ? 'w-full' : desktop ? 'flex-1' : tab === 'model' ? 'flex-1 gap-3' : 'flex-1 gap-2'} style={props.sheet?.native ? { paddingTop: tab === 'model' ? 12 : 8 } : undefined}>
    <NativeToast testID="model-picker-error" active={current()} message={!!loadError() && !blockingError() ? { kind: 'error', title: t(tab === 'model' ? 'chat.modelControls.loadFailed' : 'chat.modelControls.agentLoadFailed'), action: loading() || pending() ? undefined : { label: t('chat.questionDelegate.retry'), onPress: () => { void retry(); } } } : null} />
    <If when={props.embedded}><NativeModelPickerHandle sheet={props.sheet} /></If>
    <If when={variantTarget()}><NativeModelVariantHeader entry={variantTarget()!} onBack={() => variantTarget.set(null)} onClose={props.onDone} /></If>
    <If when={(!variantTarget() && !blockingEmpty()) || (partial() && tab === 'model' && !engine())}>
      <View class={`${inset} ${desktop ? '' : 'gap-2'}${usesGrabber && !variantTarget() ? ' pt-3' : ''}`} style={desktop ? { paddingHorizontal: 10, paddingTop: 10, paddingBottom: 8 } : undefined}>
        <If when={!variantTarget() && !blockingEmpty()}>
          {desktop
            ? <DesktopGlassSearch testID={draft ? 'new-session-selection-search' : tab === 'model' ? 'model-search' : 'model-agent-search'} autoFocus={isActive()} value={search()} readonly={!!draft && !current()} onChange={event => { if (current()) updateSearch(event.value); }} onSubmit={() => desktopSelectHighlighted?.()} placeholder={searchPlaceholder()} accessibilityLabel={searchPlaceholder()} onClear={() => { if (current()) updateSearch(''); }} />
            : <NativeSheetSearch compact testID={draft ? 'new-session-selection-search' : tab === 'model' ? 'model-search' : 'model-agent-search'} value={search()} readonly={!!draft && !current()} onChange={event => { if (current()) updateSearch(event.value); }} placeholder={searchPlaceholder()} accessibilityLabel={searchPlaceholder()} registration={draft ? <NativeNewSessionInputAX field="selection" label={searchPlaceholder()} /> : undefined} clearTestID="model-search-clear" onClear={() => { if (current()) updateSearch(''); }} />}
        </If>
        <If when={partial() && tab === 'model' && !engine()}><Text class={desktop ? 'px-1 pt-1.5 text-xs' : 'text-sm'} style={{ color: token('muted-foreground') }}>{t('chat.modelControls.partialCatalog')}</Text></If>
      </View>
    </If>
    <View class={`${autoHeight ? 'w-full' : 'flex-1'} flex-row ${desktop ? '' : 'gap-1'} ${inset}`}>
      <If when={showingModels() && !engine() && groups().length > 0 && !searchEmpty()}>
        <Scroll class={desktop ? 'w-10 shrink-0' : 'w-11 shrink-0'} contentClass={desktop ? 'items-center gap-1' : 'gap-1'} contentStyle={desktop ? { paddingVertical: 6, paddingHorizontal: 5, paddingBottom: bottomPad() } : { paddingBottom: bottomPad() }} scrollbar={false} accessibilityLabel={t('chat.modelControls.provider')} style={desktop ? { opacity: hasQuery() ? 0.4 : 1, borderRightWidth: 0.5, borderRightColor: desktopGlassDividerColor() } : { opacity: hasQuery() ? 0.4 : 1 }}>
          {railButton(null, t('chat.modelControls.modeValue.all'))}
          <Each of={groups()}>{g => railButton(g().providerID, text(g().provider.name) || g().providerID)}</Each>
        </Scroll>
      </If>
      <Scroll testID="model-results" ref={n => { modelScroll = n; }} class={autoHeight ? 'w-full' : 'flex-1'} style={autoHeight ? { maxHeight: 220 } : undefined} contentClass={blockingEmpty() || searchEmpty() || initialLoading() ? 'grow justify-center' : desktop ? 'p-1 gap-0.5' : 'gap-2'} contentStyle={{ paddingBottom: autoHeight ? 4 : bottomPad() }} keyboardShouldPersistTaps="handled" onScroll={tab === 'model' ? onModelScroll : undefined} onScrollDragStart={tab === 'model' ? () => { railPin = undefined; } : undefined}>
        <If when={variantTarget()}><NativeModelVariants entry={variantTarget()!} selected={sameModel(variantTarget()!, selectedModel()) ? resolveVariant(variantTarget()!) : variantTarget()!.variant} disabled={busyOrLocked()} id="model-variant-option" full onSelect={v => selectModel(variantTarget()!, v)} /></If>
        <If when={!!emptySpec()}><NativeModelPickerEmpty {...emptySpec()!} /></If>
        <If when={!!controlled?.allowClear && showingModels() && !hasQuery() && !blockingEmpty()}>
          <View class={desktop ? '' : 'bg-card rounded-2xl overflow-hidden'}>
            <Button
              testID="model-picker-clear"
              class={desktop ? 'flex-row items-center gap-1.5 disabled:opacity-40' : 'min-h-11 px-3 flex-row items-center justify-between gap-2 active:bg-accent disabled:opacity-40'}
              style={desktop ? { marginHorizontal: 4, paddingHorizontal: 10, paddingVertical: 7, borderRadius: 10, borderWidth: 0, backgroundColor: !selectedModel().modelID ? desktopGlassHoverFill() : 'transparent', ...desktopRowInstantStyle } : undefined}
              hoverStyle={desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined}
              disabled={busyOrLocked()}
              onPress={clearControlledModel}
            >
              <Text class="flex-1 min-w-0 text-muted-foreground" style={desktop ? { color: token('muted-foreground'), fontSize: 12.5, lineHeight: 17, fontWeight: '500', numberOfLines: 1, textOverflow: 'ellipsis' } : { ...rowLayout.title, fontWeight: '500', numberOfLines: 1 }}>
                {controlled?.clearLabel || t('settings.agents.modelSelector.notSelected')}
              </Text>
              <If when={!selectedModel().modelID}>
                <Icon name="check" size={desktop ? 13 : rowLayout.checkSize} color={desktop ? token('primary') : undefined} />
              </If>
            </Button>
          </View>
        </If>
        <If when={showingModels() && rows().length > 0}><View class={desktop ? '' : 'bg-card rounded-2xl overflow-hidden pb-1.5'}>
          {/* Keep List mounted across search edits to avoid tearing down all native rows on every keystroke. */}
          <List viewport="parent" ref={n => { modelList = n; }} each={rows()} keyExtractor={r => r.key} estimatedItemSize={desktop ? 48 : rowLayout.estimatedHeight} viewabilityConfig={desktop ? modelListViewabilityConfig : undefined} onViewableItemsChange={({ viewableItems }) => { handleModelViewableChange(viewableItems); }}>{(row, index) => <View testID={sectionID(row())}><If when={row().entry} else={<View class={desktop ? 'px-2.5 pt-2 pb-1' : index() > 0 ? 'px-3 pt-4 pb-1' : 'px-3 pt-2.5 pb-1'}><Text class={desktop ? 'text-[11px] font-medium text-muted-foreground' : 'font-semibold text-muted-foreground'} style={desktop ? undefined : { fontSize: 12, lineHeight: 16 }}>{row().title}</Text></View>}>{() => renderModel(row)}</If></View>}</List>
        </View></If>
        <If when={tab === 'agent' && !blockingEmpty() && !searchEmpty()}><Each of={filteredAgents()}>{(a, index) => {
          const name = text(a().role.name), id = optionID(a()), sel = () => a().engineID ? a().engineID === engine() : (desktop ? (text(selection().agent) || 'build') : selection().agent) === id;
          const highlighted = () => desktop && highlightedIndex() === index();
          return <Button ref={node => { if (node) agentRowRefs.set(id, node); else agentRowRefs.delete(id); }} testID={a().engineID ? `agent-terminal-${a().engineID}` : `model-agent-${id}`}
            class={desktop ? 'disabled:opacity-40' : `p-3 flex-row items-start gap-2 rounded-xl border disabled:opacity-40 ${sel() ? 'bg-card border-primary' : 'border-border/40'}`}
            style={desktop ? { marginHorizontal: 4, paddingHorizontal: 10, paddingVertical: 7, borderRadius: 10, borderWidth: 0, flexDirection: 'row', alignItems: 'flex-start', gap: 8, backgroundColor: highlighted() ? desktopGlassActiveFill() : sel() ? desktopGlassHoverFill() : 'transparent', ...desktopRowInstantStyle } : undefined}
            hoverStyle={desktop ? { backgroundColor: highlighted() ? desktopGlassActiveFill() : desktopGlassHoverFill() } : undefined}
            selected={sel()} disabled={!a().available || busyOrLocked()}
            onMouseEnter={desktop ? () => { const i = index(); if (untracked(highlightedIndex) !== i) highlightedIndex.set(i); } : undefined}
            onPress={() => { void selectAgentOption(a()); }}>
            <If when={a().engineID} else={<NativeAgentAvatar name={name} size={desktop ? 20 : 18} />}><NativeTerminalLogo engine={a().engineID} size={desktop ? 20 : 18} /></If>
            <View class="flex-1" style={{ gap: desktop ? 2 : 6 }}>
              <Text style={{ color: desktop || a().engineID ? token('foreground') : nativeAgentAccent(name), fontSize: desktop ? 12.5 : 14, lineHeight: a().engineID ? 20 : desktop ? 16 : 18, fontWeight: '600' }}>{a().engineID ? name : draftAgentLabel(a().role)}</Text>
              <If when={!a().engineID}><Text style={{ color: token('muted-foreground'), fontSize: desktop ? 11.5 : 13, lineHeight: desktop ? 15 : 19, numberOfLines: desktop ? 2 : undefined }}>{text(a().role.description)}</Text></If>
            </View>
            <If when={sel()}><Icon name="check" size={desktop ? 14 : 16} color={desktop ? token('primary') : undefined} /></If>
          </Button>;
        }}</Each></If>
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
            <DesktopKbd token="↑↓" variant="hint" />
            <Text style={{ color: token('muted-foreground'), fontSize: 11, lineHeight: 14, opacity: 0.78, numberOfLines: 1 }}>{t('chat.modelControls.keyboardHintNavigate').replace(/^↑↓\s*/, '')}</Text>
          </View>
          <If when={!controlled && !terminal() && !terminalName(selectedModel().providerID)}>
            <View class="flex-row items-center gap-1">
              <DesktopKbd token="Tab" variant="hint" />
              <Text style={{ color: token('muted-foreground'), fontSize: 11, lineHeight: 14, opacity: 0.78, numberOfLines: 1 }}>{t('chat.modelControls.keyboardHintSwitchAgentLabel')}</Text>
            </View>
          </If>
          <If when={highlightedHasVariants()}>
            <View class="flex-row items-center gap-1">
              <DesktopKbd token="←→" variant="hint" />
              <Text style={{ color: token('muted-foreground'), fontSize: 11, lineHeight: 14, opacity: 0.78, numberOfLines: 1 }}>{t('chat.modelControls.keyboardHintThinking').replace(/^←→\s*/, '')}</Text>
            </View>
          </If>
        </View>
        <If when={!engine()}><Button
          testID="model-picker-add-provider"
          class="items-center justify-center"
          style={{ width: 22, height: 22, borderRadius: 6, borderWidth: 0, flexShrink: 0 }}
          hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
          accessibilityLabel={t('chat.modelControls.addNewProvider')}
          onPress={() => {
            props.onDone();
            if (props.onOpenProviders) props.onOpenProviders();
            else openProviders();
          }}
        >
          <Icon name="add" size={14} color={token('muted-foreground')} />
        </Button></If>
      </View>
    </If>
    <If when={desktop && tab === 'agent' && !engine()}>
      <View testID="agent-picker-footer" style={{ flexShrink: 0 }}>
        <If when={!hasQuery()}>
          <View style={{ borderTopWidth: 0.5, borderTopColor: desktopGlassDividerColor(), padding: 6 }}>
            <Button testID="agent-picker-reset-default" class="flex-row items-center gap-2 disabled:opacity-40" style={{ height: 28, paddingHorizontal: 8, borderRadius: 8, borderWidth: 0 }} hoverStyle={{ backgroundColor: desktopGlassHoverFill() }} disabled={busyOrLocked()} onPress={() => { void save({ agent: 'build' }); }}>
              <Icon name="arrow-go-back" size={13} color={token('muted-foreground')} />
              <Text style={{ color: token('foreground'), fontSize: 12, lineHeight: 16 }}>{t('chat.modelControls.resetToDefault')}</Text>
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
          <DesktopKbd token="Tab" variant="hint" />
          <Text style={{ color: token('muted-foreground'), fontSize: 11, lineHeight: 14, opacity: 0.78 }}>{t('chat.modelControls.keyboardHintSwitchAgentLabel')}</Text>
        </View>
      </View>
    </If>
    <If when={desktop && tab === 'model'}>
      <DesktopModelDetailOverlay
        active={() => desktop && tab === 'model' && isActive() && !variantTarget() && !desktopVariantMenu()}
        row={hoveredModelRow}
        anchorFor={key => modelRowRefs.get(key) ?? null}
        scrollVersion={detailScrollVersion}
        onCardEnter={cancelHoverRelease}
        onCardLeave={releaseHoverSoon}
      />
      <DesktopModelVariantOverlay
        active={() => desktop && tab === 'model' && isActive() && !variantTarget()}
        target={desktopVariantMenu}
        anchorFor={key => variantButtonRefs.get(key) ?? modelRowRefs.get(key) ?? null}
        disabled={busyOrLocked}
        onSelect={(entry, variant) => {
          desktopVariantMenu.set(null);
          selectModel(entry, variant);
        }}
        onClose={() => desktopVariantMenu.set(null)}
      />
    </If>
  </View>;
  return props.embedded
    ? <View class={desktop ? (autoHeight ? 'w-full' : 'flex-1') : (autoHeight ? 'w-full bg-background' : 'flex-1 bg-background')} style={desktop ? { backgroundColor: 'transparent' } : undefined} role="group" accessible={false} accessibilityLabel={t(tab === 'model' ? 'chat.modelControls.selectModel' : 'chat.modelControls.selectAgent')}>{content}</View>
    : <NavPage title={t(tab === 'model' ? 'chat.modelControls.selectModel' : 'chat.modelControls.selectAgent')} class="flex-1 bg-background">{content}</NavPage>;
}
