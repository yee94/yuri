import {
  cleanup,
  computed,
  effect,
  keymap,
  platform,
  Scroll,
  Text,
  untracked,
  View,
  type TextStyle,
  type ViewStyle,
} from 'nsh';
import { Button, Input, Popover } from 'nsh/base';
import { colorScheme } from './appearance-colors';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopModalOverlay,
  DesktopSpinner,
} from './desktop-motion';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  DESKTOP_GLASS_POPOVER_FADE_CLASS,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopGlassActiveFill,
  desktopGlassCardStyle,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopGlassPopoverStyle,
  desktopGlassSegmentThumbStyle,
  desktopGlassSegmentTrackStyle,
  desktopHeaderBarStyle,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
  desktopInspectorPanelStyle,
  desktopPalette,
} from './desktop-theme';
import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import { Icon } from './Icon';
import { t } from './i18n';
import { createStore, createTimeout } from './kit';
import { NativeSheet } from './native-sheet';
import type { SettingsRequest } from './settings-protocol';
import { SettingsActionButton } from './settings-controls';
import { MemoryIntro } from './settings-memory-intro';
import { MemorySetupDialog, type MemorySetupMode } from './settings-memory-setup';
import {
  detailPath,
  formatMemoryDate,
  graphPath,
  memoryPath,
  operationId,
  readMemoryPanelPolicy,
  sourceLinks,
  statuses,
  updateEntry,
  type Entry,
  type GraphEdge,
  type GraphTerm,
  type MemoryBackfillDays,
  type MemoryGraphPage,
  type MemoryPage,
  type MemoryPolicy,
  type Source,
} from './usage-memory-core';
import { memoryPolicyVersion } from './usage-memory-runtime';
import { MemoryVizStage } from './usage-memory-viz';
import { entryScopeId, filterGraphEntries } from './usage-memory-viz-core';

type MemoryViewMode = 'memory' | 'matter';
type LockField = 'title' | 'progress' | 'status';

const VIEW_MODES: readonly MemoryViewMode[] = ['memory', 'matter'];
const LOCK_FIELDS: readonly LockField[] = ['title', 'progress', 'status'];
const MATTER_STATUS_OPTIONS = ['', ...statuses] as const;
const MEMORY_STATUS_OPTIONS = ['', 'forgotten'] as const;
const GRAPH_LIST_STEP = 24;

const isAndroid = platform.os === 'android';
const isDark = (desktopSurface: boolean) => (desktopSurface ? desktopPalette().dark : colorScheme() === 'dark');

const MEMORY_LIGHT = {
  card: '#ffffff',
  cardBd: 'rgba(15, 23, 42, 0.085)',
  cardShadow: '0 10px 30px rgba(15, 23, 42, 0.05), inset 0 1px 0 rgba(255, 255, 255, 0.7)',
  l1: '#16181f',
  l2: 'rgba(22, 24, 31, 0.62)',
  l3: 'rgba(22, 24, 31, 0.40)',
  sep: 'rgba(15, 23, 42, 0.075)',
  fill: 'rgba(15, 23, 42, 0.045)',
  fill2: 'rgba(15, 23, 42, 0.075)',
  segThumb: '#ffffff',
  segThumbShadow: '0 1px 3px rgba(0, 0, 0, 0.11)',
  tileBd: 'rgba(15, 23, 42, 0.075)',
  accent: '#1677e5',
  accentText: '#0f63c4',
  accentBg: 'rgba(22, 119, 229, 0.11)',
  accentRing: 'rgba(22, 119, 229, 0.42)',
  good: '#16a34a',
  goodBg: 'rgba(22, 163, 74, 0.11)',
  warn: '#c27c00',
  warnBg: 'rgba(255, 199, 61, 0.18)',
  crit: '#e0384b',
  critBg: 'rgba(224, 56, 75, 0.11)',
};

type MemoryPalette = typeof MEMORY_LIGHT;

const MEMORY_DARK: MemoryPalette = {
  card: '#1c1c1e',
  cardBd: 'rgba(255, 255, 255, 0.085)',
  cardShadow: '0 16px 40px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.06)',
  l1: '#eef0f6',
  l2: 'rgba(238, 240, 246, 0.60)',
  l3: 'rgba(238, 240, 246, 0.36)',
  sep: 'rgba(255, 255, 255, 0.08)',
  fill: 'rgba(255, 255, 255, 0.055)',
  fill2: 'rgba(255, 255, 255, 0.09)',
  segThumb: 'rgba(255, 255, 255, 0.13)',
  segThumbShadow: '0 1px 4px rgba(0, 0, 0, 0.22)',
  tileBd: 'rgba(255, 255, 255, 0.09)',
  accent: '#3b9eff',
  accentText: '#68b5ff',
  accentBg: 'rgba(59, 158, 255, 0.15)',
  accentRing: 'rgba(59, 158, 255, 0.45)',
  good: '#45de6b',
  goodBg: 'rgba(69, 222, 107, 0.13)',
  warn: '#ffc73d',
  warnBg: 'rgba(255, 199, 61, 0.15)',
  crit: '#ff6b7a',
  critBg: 'rgba(255, 107, 122, 0.15)',
};

const m = (desktopSurface = platform.desktop === true): MemoryPalette => (isDark(desktopSurface) ? MEMORY_DARK : MEMORY_LIGHT);
const TABULAR: TextStyle = { fontVariant: ['tabular-nums'] };
const ONE_LINE: TextStyle = { numberOfLines: 1, textOverflow: 'ellipsis' };
const TWO_LINES: TextStyle = { numberOfLines: 2, textOverflow: 'ellipsis' };
const ROW: ViewStyle = { flexDirection: 'row', alignItems: 'center' };
const ROW_BETWEEN: ViewStyle = { ...ROW, justifyContent: 'space-between' };
const ROW_WRAP: ViewStyle = { ...ROW, flexWrap: 'wrap' };
const CENTER: ViewStyle = { alignItems: 'center', justifyContent: 'center' };

const txt = (size: number, color: string, extra?: TextStyle): TextStyle => ({
  fontSize: isAndroid ? Math.max(10, Math.round(size * 0.9 * 2) / 2) : size,
  color,
  ...extra,
});

const mobileCardSurface = (radius = 22): ViewStyle => ({
  backgroundColor: m(false).card,
  borderWidth: 0.5,
  borderColor: m(false).cardBd,
  borderRadius: radius,
  ...(isAndroid ? {} : { borderCurve: 'continuous' as const, boxShadow: m(false).cardShadow }),
});

const cardSurface = (desktopSurface: boolean, radius = 22): ViewStyle =>
  desktopSurface ? desktopGlassCardStyle(radius) : mobileCardSurface(radius);

const statusLabel = (status?: string) => {
  const key = statuses.find(v => v === status);
  return key ? t(`insights.memory.${key}`) : status === 'forgotten' ? t('insights.memory.forgotten') : '';
};

const statusTone = (status?: string): { fg: string; bg: string } => {
  const pal = m();
  if (status === 'in_progress') return { fg: pal.accentText, bg: pal.accentBg };
  if (status === 'done') return { fg: pal.good, bg: pal.goodBg };
  if (status === 'blocked') return { fg: pal.warn, bg: pal.warnBg };
  if (status === 'forgotten') return { fg: pal.crit, bg: pal.critBg };
  if (status === 'archived') return { fg: pal.l3, bg: pal.fill };
  return { fg: pal.l2, bg: pal.fill2 };
};

const entryBadgeVisual = (entry: Entry): {
  icon: Parameters<typeof Icon>[0]['name'];
  fg: string;
  bg: string;
} => {
  const pal = m();
  if (entry.status === 'forgotten') return { icon: 'eye-off', fg: pal.crit, bg: pal.critBg };
  if (entry.entityType === 'matter') {
    const tone = statusTone(entry.status);
    const icon =
      entry.status === 'done'
        ? 'checkbox-circle'
        : entry.status === 'blocked'
          ? 'error-warning'
          : entry.status === 'archived'
            ? 'archive'
            : 'list-check-2';
    return { icon, fg: tone.fg, bg: tone.bg };
  }
  return { icon: 'brain', fg: pal.l2, bg: pal.fill };
};

const entryKey = (entry: Pick<Entry, 'entityType' | 'id'>) => `${entry.entityType}:${entry.id}`;

/** Compact segmented control harmonized with Usage & Limits on desktop and mobile. */
function MemorySegment<T extends string>(props: {
  items: readonly T[];
  value: () => T;
  label: (item: T) => string;
  onChange: (item: T) => void;
  testID?: (item: T) => string;
  track?: 'fill' | 'fill2';
  ariaLabel?: string;
  desktop: boolean;
}) {
  if (props.desktop) {
    return (
      <View
        accessibilityLabel={props.ariaLabel}
        style={{
          ...desktopGlassSegmentTrackStyle(999),
          padding: 2.5,
          gap: 2,
          ...(props.track === 'fill2' ? { backgroundColor: m().fill2 } : {}),
        }}
      >
        <Each of={props.items} key={item => item}>
          {item => {
            const active = computed(() => props.value() === item());
            return (
              <Button
                testID={props.testID?.(item())}
                accessibilityState={{ selected: active() }}
                style={{
                  height: 25,
                  paddingHorizontal: 10,
                  borderRadius: 999,
                  ...(active()
                    ? desktopGlassSegmentThumbStyle(999)
                    : { backgroundColor: 'transparent', borderWidth: 0.5, borderColor: 'transparent' }),
                  ...ROW,
                  justifyContent: 'center',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={active() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
                onPress={() => props.onChange(item())}
              >
                <Text style={txt(12, active() ? m().l1 : m().l2, { fontWeight: active() ? '600' : '500' })}>
                  {props.label(item())}
                </Text>
              </Button>
            );
          }}
        </Each>
      </View>
    );
  }
  return (
    <View
      accessibilityLabel={props.ariaLabel}
      class="flex-row items-center"
      style={{
        padding: 2.5,
        borderRadius: 11,
        backgroundColor: props.track === 'fill' ? m().fill : m().fill2,
        gap: 1,
        flexShrink: 0,
      }}
    >
      <Each of={props.items} key={item => item}>
        {item => {
          const active = computed(() => props.value() === item());
          return (
            <Button
              testID={props.testID?.(item())}
              accessibilityState={{ selected: active() }}
              class="flex-row items-center justify-center"
              style={{
                height: 28,
                paddingHorizontal: 11,
                borderRadius: 8.5,
                backgroundColor: active() ? m().segThumb : 'transparent',
                ...(isAndroid || !active() ? {} : { boxShadow: m().segThumbShadow }),
              }}
              onPress={() => props.onChange(item())}
            >
              <Text style={txt(12.5, active() ? m().l1 : m().l2, { fontWeight: active() ? '600' : '500' })}>
                {props.label(item())}
              </Text>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

/** Desktop Apple Liquid Glass dropdown select pill aligned with `AppleFilterSelect`. */
function MemoryDesktopSelect(props: {
  testID: string;
  label: string;
  activeLabel: () => string;
  hasSelection: () => boolean;
  items: () => Array<{ value: string; label: string }>;
  selectedValue: () => string;
  onSelect: (value: string) => void;
}) {
  const [pop, setPop] = createStore({ open: false });
  return (
    <Popover
      open={pop.open()}
      placement="bottom"
      align="start"
      offset={6}
      margin={8}
      closeOnEscape
      closeOnPressOutside
      onOpenChange={e => setPop('open', e.open)}
      popupStyle={{
        ...desktopGlassPopoverStyle(14),
        minWidth: 184,
        maxWidth: 268,
        maxHeight: 280,
        padding: 6,
        ...DESKTOP_GLASS_POPOVER_TRANSITION,
      }}
      popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
      popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
      trigger={
        <Button
          testID={props.testID}
          accessibilityLabel={props.label}
          style={{
            height: 30,
            maxWidth: 188,
            paddingLeft: 12,
            paddingRight: 9,
            borderRadius: 999,
            borderWidth: 0.5,
            borderColor: props.hasSelection() ? m().accentRing : m().tileBd,
            backgroundColor: props.hasSelection() ? m().accentBg : m().fill,
            ...ROW,
            gap: 5,
            ...DESKTOP_BTN_TRANSITION,
          }}
          hoverStyle={{ backgroundColor: props.hasSelection() ? m().accentBg : m().fill2 }}
          activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
          onPress={() => setPop('open', prev => !prev)}
        >
          <Text
            style={txt(12, props.hasSelection() ? m().accentText : m().l1, {
              fontWeight: props.hasSelection() ? '600' : '500',
              flexShrink: 1,
              ...ONE_LINE,
            })}
          >
            {props.activeLabel()}
          </Text>
          <Icon name="arrow-down-s" size={12} color={props.hasSelection() ? m().accentText : m().l2} opacity={0.75} />
        </Button>
      }
    >
      <Scroll style={{ maxHeight: 260 }}>
        <View style={{ gap: 2 }}>
          <Each of={props.items()} key={item => item.value || '__all__'}>
            {item => {
              const selected = computed(() => props.selectedValue() === item().value);
              return (
                <Button
                  testID={`${props.testID}-opt-${item().value || 'all'}`}
                  style={{
                    minHeight: 28,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 9,
                    backgroundColor: selected() ? m().accentBg : 'transparent',
                    ...ROW_BETWEEN,
                    gap: 8,
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: selected() ? m().accentBg : desktopGlassHoverFill() }}
                  onPress={() => {
                    props.onSelect(item().value);
                    setPop('open', false);
                  }}
                >
                  <Text style={txt(12.5, selected() ? m().accentText : m().l1, { flex: 1, fontWeight: selected() ? '600' : '400', ...ONE_LINE })}>
                    {item().label}
                  </Text>
                  <If when={selected()}>
                    <Icon name="check" size={13} color={m().accent} />
                  </If>
                </Button>
              );
            }}
          </Each>
        </View>
      </Scroll>
    </Popover>
  );
}

/** Mobile NativeSheet filter picker mirroring `UsageFilterSheet`. */
function MemoryMobileFilterSheet(props: {
  open: boolean;
  onClose: () => void;
  view: () => MemoryViewMode;
  project: () => string;
  status: () => string;
  agent: () => string;
  projects: () => string[];
  agents: () => string[];
  projectLabel: (id?: string) => string;
  onSelectProject: (id: string) => void;
  onSelectStatus: (status: string) => void;
  onSelectAgent: (agent: string) => void;
  onReset: () => void;
}) {
  const [tab, setTab] = createStore({ section: 'project' as 'project' | 'status' | 'agent' });
  const sections = computed(() => {
    const list: Array<'project' | 'status' | 'agent'> = ['project', 'status'];
    if (props.agents().length > 0) list.push('agent');
    return list;
  });
  effect(() => {
    const allowed = sections();
    if (!allowed.includes(untracked(tab.section))) setTab('section', allowed[0]!);
  });
  const hasFilters = computed(() => Boolean(props.project() || props.status() || props.agent()));
  const options = computed(() => {
    if (tab.section() === 'project') {
      const seen = new Set<string>(
        props.view() === 'matter' ? ['', ...props.projects()] : ['', 'account', ...props.projects()],
      );
      return [...seen].map(id => ({ id, label: props.projectLabel(id) }));
    }
    if (tab.section() === 'status') {
      const list = props.view() === 'matter' ? MATTER_STATUS_OPTIONS : MEMORY_STATUS_OPTIONS;
      return list.map(st => ({ id: st, label: st ? statusLabel(st) : t('insights.memory.all') }));
    }
    return ['', ...props.agents()].map(ag => ({ id: ag, label: ag || t('insights.memory.all') }));
  });
  const selected = () =>
    tab.section() === 'project' ? props.project() : tab.section() === 'status' ? props.status() : props.agent();

  return (
    <NativeSheet
      open={props.open}
      accessibilityLabel={t('usageInsights.filters.title')}
      closeOnSwipe
      detents={[0.62, 1]}
      popupClass="bg-background"
      onOpenChange={e => {
        if (!e.open) props.onClose();
      }}
    >
      <View class="flex-1 gap-3 px-4">
        <View class="flex-row items-center justify-between">
          <Text class="text-lg font-semibold text-foreground">{t('usageInsights.filters.title')}</Text>
          <Button
            testID="memory-filter-reset"
            class="px-2 py-2 disabled:opacity-40"
            disabled={!hasFilters()}
            onPress={() => {
              props.onReset();
              props.onClose();
            }}
          >
            <Text class="text-sm text-muted-foreground">{t('usageInsights.filters.reset')}</Text>
          </Button>
        </View>
        <If when={sections().length > 1}>
          <View
            class="flex-row"
            style={{ padding: 3, borderRadius: 12, backgroundColor: m().fill2, gap: 2 }}
          >
            <Each of={sections()} key={sec => sec}>
              {sec => {
                const active = computed(() => tab.section() === sec());
                const label = () =>
                  sec() === 'project'
                    ? t('usageInsights.groupBy.project')
                    : sec() === 'status'
                      ? t('insights.memory.status')
                      : t('insights.memory.agent');
                return (
                  <Button
                    testID={`memory-filter-tab-${sec()}`}
                    class="flex-1 items-center justify-center"
                    style={{
                      height: 32,
                      borderRadius: 9,
                      backgroundColor: active() ? m().segThumb : 'transparent',
                      ...(isAndroid || !active() ? {} : { boxShadow: m().segThumbShadow }),
                    }}
                    accessibilityState={{ selected: active() }}
                    onPress={() => setTab('section', sec())}
                  >
                    <Text style={txt(13.5, active() ? m().l1 : m().l2, { fontWeight: active() ? '600' : '500' })}>
                      {label()}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>
        <Each of={[tab.section()]} key={sec => sec}>
          {() => (
            <Scroll testID="memory-filter-sheet-list" class="flex-1" contentStyle={{ paddingBottom: 36 }}>
              <Each of={options()} key={item => item.id || '__all__'}>
                {item => {
                  const checked = () => item().id === selected();
                  return (
                    <Button
                      testID={`memory-filter-opt-${tab.section()}-${item().id || 'all'}`}
                      class="flex-row items-center gap-3 rounded-xl px-3 active:bg-accent"
                      style={{ minHeight: 46, backgroundColor: checked() ? m().fill : undefined }}
                      accessibilityState={{ selected: checked() }}
                      onPress={() => {
                        if (tab.section() === 'project') props.onSelectProject(item().id);
                        else if (tab.section() === 'status') props.onSelectStatus(item().id);
                        else props.onSelectAgent(item().id);
                        props.onClose();
                      }}
                    >
                      <Text class="flex-1 text-sm text-foreground" style={{ numberOfLines: 2 }}>
                        {item().label}
                      </Text>
                      <If when={checked()}>
                        <Icon name="check" size={18} color={m().accent} />
                      </If>
                    </Button>
                  );
                }}
              </Each>
            </Scroll>
          )}
        </Each>
      </View>
    </NativeSheet>
  );
}

export function UsageMemory(props: {
  active: boolean;
  send: SettingsRequest;
  projectName: (id: string) => string;
  sourceTitle: (ref: Source) => string;
  lookupTitles: (sids: string[]) => Promise<unknown>;
  openSource: (ref: Source) => Promise<boolean>;
  onOpenSettings?: () => void;
  sourceKey?: string;
  estimateSessions?: (days: MemoryBackfillDays) => number | null;
  surface?: 'desktop' | 'mobile';
  width?: number;
  refreshTrigger?: () => number;
}) {
  const desktop = () => (props.surface ? props.surface === 'desktop' : platform.desktop === true);
  const [ui, set] = createStore({
    policy: null as Awaited<ReturnType<typeof readMemoryPanelPolicy>> | null,
    setupModal: null as Exclude<MemorySetupMode, 'backfill'> | null,
    busy: false,
    detailLoading: false,
    sourceTitles: new Map<string, string>(),
    saving: false,
    error: '',
    detailError: '',
    page: null as MemoryPage | null,
    graphEdges: [] as GraphEdge[],
    graphTerms: [] as GraphTerm[],
    vizScope: '',
    vizTopic: '',
    visibleLimit: GRAPH_LIST_STEP,
    view: 'memory' as MemoryViewMode,
    project: '',
    agent: '',
    status: '',
    q: '',
    entry: null as Entry | null,
    draftMode: false,
    draftScope: 'account',
    draftTrackStatus: '' as string,
    title: '',
    body: '',
    state: 'open',
    locked: [] as string[],
    confirming: false,
    filtersOpen: false,
  });

  const timer = createTimeout();
  let epoch = 0;
  let detailEpoch = 0;
  let lastRefreshTick = untracked(() => props.refreshTrigger?.() ?? 0);
  let lastPolicyVersion = untracked(() => memoryPolicyVersion());

  const showIntro = computed(() => ui.policy()?.showIntro === true);
  const isPaused = computed(() => !showIntro() && ui.policy()?.enabled === false);

  const usesGraph = computed(() => ui.view() === 'memory' && ui.status() !== 'forgotten');
  const filter = () => ({
    projectId: ui.project(),
    agentKey: ui.agent(),
    status: ui.status(),
    q: ui.q().trim(),
  });

  const projectLabel = (id?: string) =>
    !id ? t('insights.memory.projects') : id === 'account' || id === 'global' ? t('insights.memory.global') : props.projectName(id);
  const viewLabel = (mode: MemoryViewMode) =>
    mode === 'matter' ? t('insights.memory.matter') : t('insights.memory.title');

  const headline = (entry: Entry) => {
    if (entry.status === 'forgotten') return t('insights.memory.forgotten');
    return entry.title || entry.preview || t('insights.memory.title');
  };

  const secondaryPreview = (entry: Entry): string => {
    if (entry.status === 'forgotten') return '';
    if (entry.entityType === 'matter') return entry.preview?.trim() ?? '';
    return '';
  };

  const metaLine = (entry: Entry) => {
    const scope = entry.projectId || entry.scope;
    const links = sourceLinks(entry).length;
    return [
      scope ? projectLabel(scope) : '',
      entry.agentKey,
      entry.updatedAt ? formatMemoryDate(entry.updatedAt) : '',
      links > 0 ? `${t('insights.memory.source')} ${links}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  };

  const isSplitDesktop = computed(() => desktop() && (props.width ?? 1080) >= 760);
  const inspectorWidth = computed(() => ((props.width ?? 1080) >= 940 ? 420 : 372));
  const hasDetailOpen = computed(() => ui.entry() !== null);
  const activeEntryKey = computed(() => (ui.entry() ? entryKey(ui.entry()!) : ''));

  const knownProjects = computed(() => {
    const list = new Set<string>(ui.page()?.projects ?? []);
    if (ui.project() && ui.project() !== 'account') list.add(ui.project());
    return [...list].filter(id => id && id !== 'account');
  });

  const projectItems = computed(() => [
    { value: '', label: t('insights.memory.projects') },
    ...(ui.view() === 'matter' ? [] : [{ value: 'account', label: t('insights.memory.global') }]),
    ...knownProjects().map(id => ({ value: id, label: props.projectName(id) })),
  ]);

  const statusItems = computed(() => {
    const list = ui.view() === 'matter' ? MATTER_STATUS_OPTIONS : MEMORY_STATUS_OPTIONS;
    return list.map(st => ({
      value: st,
      label: st ? statusLabel(st) : `${t('insights.memory.status')}: ${t('insights.memory.all')}`,
    }));
  });

  const agentItems = computed(() => [
    { value: '', label: `${t('insights.memory.agent')}: ${t('insights.memory.all')}` },
    ...(ui.page()?.agents ?? []).map(a => ({ value: a, label: a })),
  ]);

  const filteredGraphItems = computed(() => {
    const items = ui.page()?.items ?? [];
    if (!usesGraph()) return items;
    return filterGraphEntries(items, ui.vizScope(), ui.vizTopic(), ui.graphTerms());
  });

  const hasVizFocus = computed(() => usesGraph() && Boolean(ui.vizScope() || ui.vizTopic()));

  const hasActiveFilters = computed(() =>
    Boolean(ui.project() || ui.status() || ui.agent() || ui.q().trim() || hasVizFocus()),
  );

  const mobileActiveFilterChips = computed(() =>
    [
      ui.project() && { key: 'project', label: projectLabel(ui.project()), clear: () => change({ project: '' }) },
      ui.status() && { key: 'status', label: statusLabel(ui.status()), clear: () => change({ status: '' }) },
      ui.agent() && { key: 'agent', label: ui.agent(), clear: () => change({ agent: '' }) },
    ].filter((x): x is { key: string; label: string; clear: () => void } => Boolean(x)),
  );

  async function load(more = false, policy = false) {
    timer.clear();
    const current = ++epoch;
    const prev = more ? ui.page() : null;
    const wantGraph = !more && usesGraph();
    set({ busy: true, error: '' });
    try {
      if (policy) {
        const parsed = await readMemoryPanelPolicy(props.send);
        if (epoch !== current) return;
        set('policy', parsed);
        if (parsed.showIntro) {
          set({ page: null, graphEdges: [], graphTerms: [], vizScope: '', vizTopic: '' });
          return;
        }
      } else if (showIntro()) {
        return;
      }
      const reqUrl = wantGraph
        ? graphPath(filter(), 'memory', 600)
        : memoryPath(ui.view(), { ...filter(), offset: prev?.items.length });
      const data = (await props.send(reqUrl)) as MemoryPage | MemoryGraphPage;
      if (epoch !== current) return;
      if (
        !Array.isArray(data?.items) ||
        !Array.isArray(data.projects) ||
        !Array.isArray(data.agents) ||
        !Number.isInteger(data.total)
      ) {
        throw new Error('invalid_page');
      }
      const items = prev ? [...prev.items, ...data.items] : data.items;
      if (
        prev &&
        (data.total !== prev.total ||
          !data.items.length ||
          new Set(items.map(i => entryKey(i))).size !== items.length)
      ) {
        return void load();
      }
      if (wantGraph) {
        const graphData = data as Partial<MemoryGraphPage>;
        const edges = Array.isArray(graphData.edges) ? graphData.edges : [];
        const terms = Array.isArray(graphData.terms) ? graphData.terms : [];
        const scopeStillPresent =
          !ui.vizScope() || items.some(item => entryScopeId(item) === ui.vizScope());
        const topicStillPresent =
          !ui.vizTopic() || filterGraphEntries(items, '', ui.vizTopic(), terms).length > 0;
        set({
          page: { ...data, items },
          graphEdges: edges,
          graphTerms: terms,
          visibleLimit: GRAPH_LIST_STEP,
          ...(scopeStillPresent ? {} : { vizScope: '' }),
          ...(topicStillPresent ? {} : { vizTopic: '' }),
        });
      } else {
        set({
          page: { ...data, items },
          ...(more ? {} : { graphEdges: [], graphTerms: [], vizScope: '', vizTopic: '', visibleLimit: GRAPH_LIST_STEP }),
        });
      }
    } catch {
      if (epoch === current) set('error', t('common.unavailable'));
    } finally {
      if (epoch === current) set('busy', false);
    }
  }

  effect(() => {
    const visible = props.active;
    untracked(() => {
      if (visible) void load(false, true);
      if (!visible) {
        epoch++;
        detailEpoch++;
        timer.clear();
        set({ busy: false, detailLoading: false, setupModal: null });
      }
    });
  });

  effect(() => {
    const tick = props.refreshTrigger?.() ?? 0;
    if (tick !== lastRefreshTick) {
      lastRefreshTick = tick;
      if (untracked(() => props.active)) void load(false, true);
    }
  });

  effect(() => {
    const ver = memoryPolicyVersion();
    if (ver !== lastPolicyVersion) {
      lastPolicyVersion = ver;
      if (untracked(() => props.active)) void load(false, true);
    }
  });

  effect(() => {
    if (!desktop() || !props.active || !ui.entry()) return;
    if (!desktopWindowAcceptsKeys()) return;
    cleanup(
      keymap.bind(
        'escape',
        () => {
          closeDetail();
        },
        { when: 'always' },
      ),
    );
  });

  cleanup(() => {
    epoch++;
    detailEpoch++;
    timer.clear();
  });

  function change(patch: Partial<ReturnType<typeof set.peek>>, defer = false) {
    ++epoch;
    set({ ...patch, page: null, error: '', busy: true, visibleLimit: GRAPH_LIST_STEP });
    if (defer) timer.schedule(() => void load(), 250);
    else void load();
  }

  function resetFilters() {
    const serverFilterActive = Boolean(ui.project() || ui.status() || ui.agent() || ui.q().trim());
    if (!serverFilterActive && hasVizFocus()) {
      set({ vizScope: '', vizTopic: '', visibleLimit: GRAPH_LIST_STEP });
      return;
    }
    change({ project: '', status: '', agent: '', q: '', vizScope: '', vizTopic: '' });
  }

  function toggleVizScope(scopeId: string) {
    const next = !scopeId || ui.vizScope() === scopeId ? '' : scopeId;
    set({ vizScope: next, visibleLimit: GRAPH_LIST_STEP });
  }

  function toggleVizTopic(topic: string) {
    const next = !topic || ui.vizTopic() === topic ? '' : topic;
    set({ vizTopic: next, visibleLimit: GRAPH_LIST_STEP });
  }

  function closeDetail() {
    detailEpoch++;
    set({
      sourceTitles: new Map(),
      entry: null,
      draftMode: false,
      draftTrackStatus: '',
      title: '',
      body: '',
      state: 'open',
      locked: [],
      confirming: false,
      detailLoading: false,
      detailError: '',
    });
  }

  function openNewDraft() {
    detailEpoch++;
    const wantMatter = ui.view() === 'matter';
    const firstProject = knownProjects()[0] ?? '';
    const initialScope = wantMatter
      ? ui.project() && ui.project() !== 'account'
        ? ui.project()
        : firstProject || 'account'
      : ui.project() && ui.project() !== ''
        ? ui.project()
        : 'account';
    const initialTrack =
      wantMatter && initialScope !== 'account'
        ? statuses.includes(ui.status() as (typeof statuses)[number])
          ? ui.status()
          : 'open'
        : '';
    const entityType = initialTrack ? 'matter' : 'memory';
    const draft: Entry = {
      entityType,
      id: operationId(),
      revision: 0,
      scope: initialScope,
      projectId: initialScope === 'account' ? undefined : initialScope,
      status: initialTrack || undefined,
    };
    set({
      entry: draft,
      draftMode: true,
      draftScope: initialScope,
      draftTrackStatus: initialTrack,
      title: '',
      body: '',
      state: initialTrack || 'open',
      locked: [],
      confirming: false,
      detailLoading: false,
      detailError: '',
    });
  }

  async function loadSourceTitles(entry: Entry, id: number) {
    const missing = sourceLinks(entry).filter(ref => !props.sourceTitle(ref)).map(ref => ref.catalogSid || ref.sid);
    const titles = new Map<string, string>();
    for (let i = 0; i < missing.length && id === detailEpoch && props.active; i += 50) {
      const ids = missing.slice(i, i + 50);
      const result = await props.lookupTitles(ids) as { data?: { items?: { sid: string; title: string }[] } };
      if (id !== detailEpoch || !props.active || !Array.isArray(result?.data?.items)) return;
      for (const row of result.data.items) if (ids.includes(row.sid) && typeof row.title === 'string') titles.set(row.sid, row.title);
      set('sourceTitles', new Map(titles));
    }
  }

  async function selectEntry(item: Entry) {
    const id = ++detailEpoch;
    // Immediately reveal the detail surface with cached summary fields so the click feels instantaneous.
    set({
      entry: item,
      sourceTitles: new Map(),
      draftMode: false,
      title: item.title ?? '',
      body: item.body ?? item.progress ?? item.preview ?? '',
      state: item.status ?? 'open',
      locked: item.lockedFields ?? [],
      confirming: false,
      detailError: '',
      detailLoading: item.status !== 'forgotten' && item.revision > 0,
    });
    if (item.status === 'forgotten' || item.revision === 0) return;
    try {
      const full = (await props.send(detailPath(item))) as { record: Entry };
      if (id !== detailEpoch) return;
      const merged: Entry = { ...item, ...full.record };
      void loadSourceTitles(merged, id).catch(() => { /* The session link remains usable without a cached title. */ });
      set({
        entry: merged,
        title: merged.title ?? '',
        body: merged.body ?? merged.progress ?? '',
        state: merged.status ?? 'open',
        locked: merged.lockedFields ?? [],
        detailLoading: false,
      });
    } catch {
      if (id === detailEpoch) set({ detailLoading: false, detailError: t('common.unavailable') });
    }
  }

  async function saveEntry(entry: Entry, forget = false) {
    if (ui.saving()) return;
    const id = ++detailEpoch;
    set({ saving: true, detailError: '' });
    try {
      let targetEntry = entry;
      let patch: Record<string, unknown>;
      if (ui.draftMode()) {
        const scope = ui.draftScope() || 'account';
        const isTracked = scope !== 'account' && Boolean(ui.draftTrackStatus());
        targetEntry = {
          ...entry,
          entityType: isTracked ? 'matter' : 'memory',
          scope: isTracked ? undefined : scope,
          projectId: isTracked ? scope : undefined,
        };
        patch = isTracked
          ? {
              title: ui.title().trim(),
              progress: ui.body().trim(),
              status: ui.draftTrackStatus(),
              lockedFields: ui.locked(),
              projectId: scope,
            }
          : { body: ui.body().trim(), scope };
      } else if (entry.entityType === 'matter') {
        patch = {
          title: ui.title().trim(),
          progress: ui.body().trim(),
          status: ui.state(),
          lockedFields: ui.locked(),
          projectId: entry.projectId,
        };
      } else {
        patch = { body: ui.body().trim(), scope: entry.scope };
      }
      await updateEntry(
        props.send,
        targetEntry,
        patch,
        forget ? 'forget' : entry.status === 'forgotten' ? 'restore' : undefined,
      );
      if (id === detailEpoch) {
        const restored = entry.status === 'forgotten';
        closeDetail();
        set({
          page: null,
          ...(forget || restored ? { status: '' } : {}),
        });
        void load();
      }
    } catch {
      if (id === detailEpoch) set('detailError', t('insights.memory.stale'));
    } finally {
      set('saving', false);
    }
  }

  async function openLinkedSource(ref: Source) {
    if (ui.saving()) return;
    const id = ++detailEpoch;
    set({ detailError: '' });
    try {
      const ok = await props.openSource(ref);
      if (!ok) throw new Error('missing');
      if (!desktop() && id === detailEpoch) closeDetail();
    } catch {
      if (id === detailEpoch) set('detailError', t('insights.memory.unavailable'));
    }
  }

  const canSave = computed(() => {
    const entry = ui.entry();
    if (!entry || ui.saving() || ui.detailLoading()) return false;
    if (ui.draftMode()) {
      const tracked = ui.draftScope() !== 'account' && Boolean(ui.draftTrackStatus());
      return tracked ? Boolean(ui.title().trim()) : Boolean(ui.body().trim());
    }
    if (entry.entityType === 'matter') return Boolean(ui.title().trim());
    return Boolean(ui.body().trim());
  });

  const fieldStyle = (): ViewStyle => ({
    borderRadius: desktop() ? 10 : 12,
    borderWidth: 0.5,
    borderColor: desktop() ? desktopGlassDividerColor() : m().tileBd,
    backgroundColor: desktop() ? desktopGlassInsetFill() : m().fill,
    paddingHorizontal: 12,
    paddingVertical: desktop() ? 8 : 10,
  });

  /** Shared Detail & Editor content used inside Desktop Inspector, Desktop Modal (narrow), and Mobile NativeSheet. */
  const renderDetailContent = (entry: () => Entry) => {
    const isNew = () => ui.draftMode();
    const isTrackedDraft = () => isNew() && ui.draftScope() !== 'account' && Boolean(ui.draftTrackStatus());
    const isMatterView = () => (!isNew() && entry().entityType === 'matter') || isTrackedDraft();
    const isForgotten = () => !isNew() && entry().status === 'forgotten';
    const links = computed(() => sourceLinks(entry()));
    const headerTitle = () =>
      isNew()
        ? `${t('insights.memory.new')} · ${t(isTrackedDraft() ? 'insights.memory.matter' : 'insights.memory.title')}`
        : projectLabel(entry().projectId || entry().scope || 'account');

    return (
      <View testID="memory-detail" style={{ flex: 1, minHeight: 0, flexDirection: 'column' }}>
        {/* Header Bar */}
        <View
          style={
            desktop()
              ? desktopHeaderBarStyle(48)
              : {
                  ...ROW_BETWEEN,
                  paddingHorizontal: 16,
                  paddingTop: 12,
                  paddingBottom: 12,
                  borderBottomWidth: 0.5,
                  borderBottomColor: m().sep,
                  gap: 10,
                }
          }
        >
          <View style={{ ...ROW, gap: 9, flex: 1, minWidth: 0 }}>
            <If when={!isNew()}>
              {() => {
                const badge = entryBadgeVisual(entry());
                return (
                  <View style={{ width: 28, height: 28, borderRadius: 8, backgroundColor: badge.bg, ...CENTER }}>
                    <Icon name={badge.icon} size={14} color={badge.fg} />
                  </View>
                );
              }}
            </If>
            <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
              <Text style={txt(desktop() ? 14 : 16, m().l1, { fontWeight: '600', ...ONE_LINE })}>
                {headerTitle()}
              </Text>
              <If when={!isNew() && Boolean(entry().updatedAt || entry().agentKey)}>
                <Text style={txt(11.5, m().l3, { ...TABULAR, ...ONE_LINE })}>
                  {(() => {
                    const current = entry();
                    return [current.agentKey, current.updatedAt ? formatMemoryDate(current.updatedAt) : '']
                      .filter(Boolean)
                      .join(' · ');
                  })()}
                </Text>
              </If>
            </View>
          </View>

          <If when={ui.detailLoading()}>
            <DesktopSpinner name="loader-4" size={14} color={m().l3} />
          </If>

          <Button
            testID="memory-detail-close"
            accessibilityLabel={t('insights.memory.back')}
            style={
              desktop()
                ? desktopIconButtonStyle('ghost', 'sm')
                : { width: 30, height: 30, borderRadius: 15, backgroundColor: m().fill, ...CENTER }
            }
            hoverStyle={desktop() ? desktopIconButtonHoverStyle('ghost') : undefined}
            activeStyle={desktop() ? DESKTOP_BUTTON_ACTIVE_STYLE : undefined}
            onPress={closeDetail}
          >
            <Icon name="close" size={15} color={m().l2} />
          </Button>
        </View>

        {/* Scrollable Body */}
        <Scroll
          class="flex-1"
          contentStyle={{
            paddingHorizontal: desktop() ? 18 : 16,
            paddingTop: 14,
            paddingBottom: 20,
            gap: 14,
          }}
        >
          <If when={Boolean(ui.detailError())}>
            <View
              role="alert"
              style={{
                ...ROW_BETWEEN,
                gap: 8,
                paddingHorizontal: 12,
                paddingVertical: 9,
                borderRadius: 10,
                backgroundColor: m().critBg,
              }}
            >
              <Text testID="memory-detail-error" style={txt(12, m().crit, { flex: 1 })}>
                {ui.detailError()}
              </Text>
              <If when={!isNew()}>
                <Button
                  style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, backgroundColor: m().fill2 }}
                  onPress={() => void selectEntry(entry())}
                >
                  <Text style={txt(11.5, m().l1, { fontWeight: '600' })}>{t('usageInsights.actions.retry')}</Text>
                </Button>
              </If>
            </View>
          </If>

          {/* Draft Scope & Optional Progress Tracking */}
          <If when={isNew()}>
            <View style={{ gap: 8 }}>
              <Text style={txt(12, m().l2, { fontWeight: '500' })}>{t('insights.memory.scope')}</Text>
              <View style={{ ...ROW_WRAP, gap: 6 }}>
                <Each of={['account', ...knownProjects()]} key={scope => scope}>
                  {scope => {
                    const selected = computed(() => ui.draftScope() === scope());
                    return (
                      <Button
                        testID={`memory-draft-scope-${scope()}`}
                        accessibilityState={{ selected: selected() }}
                        style={{
                          height: desktop() ? 28 : 34,
                          paddingHorizontal: 11,
                          borderRadius: 999,
                          borderWidth: 0.5,
                          borderColor: selected() ? m().accentRing : m().tileBd,
                          backgroundColor: selected() ? m().accentBg : m().fill,
                          ...CENTER,
                        }}
                        onPress={() => {
                          const next = scope();
                          set({
                            draftScope: next,
                            ...(next === 'account' ? { draftTrackStatus: '' } : {}),
                          });
                        }}
                      >
                        <Text
                          style={txt(12, selected() ? m().accentText : m().l1, {
                            fontWeight: selected() ? '600' : '500',
                            maxWidth: 160,
                            ...ONE_LINE,
                          })}
                        >
                          {projectLabel(scope())}
                        </Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </View>

            <If when={ui.draftScope() !== 'account'}>
              <View style={{ gap: 8 }}>
                <Text style={txt(12, m().l2, { fontWeight: '500' })}>{t('insights.memory.status')}</Text>
                <View style={{ ...ROW_WRAP, gap: 6 }}>
                  <Each of={['', ...statuses] as const} key={st => st || '__plain__'}>
                    {st => {
                      const selected = computed(() => ui.draftTrackStatus() === st());
                      const tone = () => (st() ? statusTone(st()) : { fg: m().accentText, bg: m().accentBg });
                      return (
                        <Button
                          testID={`memory-draft-status-${st() || 'plain'}`}
                          accessibilityState={{ selected: selected() }}
                          style={{
                            height: desktop() ? 27 : 34,
                            paddingHorizontal: 10,
                            borderRadius: 999,
                            borderWidth: 0.5,
                            borderColor: selected() ? m().accentRing : m().tileBd,
                            backgroundColor: selected() ? tone().bg : m().fill,
                            ...CENTER,
                          }}
                          onPress={() => set('draftTrackStatus', st())}
                        >
                          <Text
                            style={txt(12, selected() ? tone().fg : m().l2, {
                              fontWeight: selected() ? '600' : '500',
                            })}
                          >
                            {st() ? statusLabel(st()) : t('insights.memory.title')}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </View>
            </If>
          </If>

          {/* Forgotten Warning & Editor Fields */}
          <If when={isForgotten()}>
                  <View
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 10,
                      borderRadius: 12,
                      backgroundColor: m().warnBg,
                      ...ROW,
                      gap: 8,
                    }}
                  >
                    <Icon name="information" size={15} color={m().warn} />
                    <Text style={txt(12, m().warn, { flex: 1 })}>{t('insights.memory.confirm')}</Text>
                  </View>
                </If>

                <If when={isMatterView()}>
                  <View style={{ gap: 6 }}>
                    <Text style={txt(12, m().l2, { fontWeight: '500' })}>{t('insights.memory.name')}</Text>
                    <Input
                      testID="memory-title"
                      style={{ ...fieldStyle(), fontSize: 14, color: m().l1 }}
                      value={ui.title()}
                      placeholder={t('insights.memory.name')}
                      onChange={e => set('title', e.value)}
                    />
                  </View>

                  <If when={!isNew()}>
                    <View style={{ gap: 7 }}>
                      <Text style={txt(12, m().l2, { fontWeight: '500' })}>{t('insights.memory.status')}</Text>
                      <View style={{ ...ROW_WRAP, gap: 6 }}>
                        <Each of={statuses} key={s => s}>
                          {s => {
                            const selected = computed(() => ui.state() === s());
                            const tone = () => statusTone(s());
                            return (
                              <Button
                                testID={`memory-state-${s()}`}
                                accessibilityState={{ selected: selected() }}
                                style={{
                                  height: desktop() ? 27 : 34,
                                  paddingHorizontal: 11,
                                  borderRadius: 999,
                                  borderWidth: 0.5,
                                  borderColor: selected() ? m().accentRing : m().tileBd,
                                  backgroundColor: selected() ? tone().bg : m().fill,
                                  ...CENTER,
                                  ...(desktop() ? DESKTOP_BTN_TRANSITION : {}),
                                }}
                                onPress={() => set('state', s())}
                              >
                                <Text
                                  style={txt(12, selected() ? tone().fg : m().l2, {
                                    fontWeight: selected() ? '600' : '500',
                                  })}
                                >
                                  {statusLabel(s())}
                                </Text>
                              </Button>
                            );
                          }}
                        </Each>
                      </View>
                    </View>
                  </If>
                </If>

                <View style={{ gap: 6 }}>
                  <Text style={txt(12, m().l2, { fontWeight: '500' })}>
                    {t(isMatterView() ? 'insights.memory.progress' : 'insights.memory.content')}
                  </Text>
                  <Input
                    testID="memory-text"
                    multiline
                    style={{
                      ...fieldStyle(),
                      minHeight: desktop() ? 132 : 116,
                      fontSize: 13.5,
                      lineHeight: 20,
                      color: m().l1,
                    }}
                    value={ui.body()}
                    placeholder={t(isMatterView() ? 'insights.memory.progress' : 'insights.memory.content')}
                    onChange={e => set('body', e.value)}
                  />
                </View>

                <If when={isMatterView() && !isNew()}>
                  <View style={{ gap: 7 }}>
                    <Text style={txt(12, m().l2, { fontWeight: '500' })}>{t('insights.memory.lockedFields')}</Text>
                    <View style={{ ...ROW_WRAP, gap: 6 }}>
                      <Each of={LOCK_FIELDS} key={k => k}>
                        {k => {
                          const locked = computed(() => ui.locked().includes(k()));
                          const fieldLabel = () =>
                            k() === 'title'
                              ? t('insights.memory.name')
                              : k() === 'progress'
                                ? t('insights.memory.progress')
                                : t('insights.memory.status');
                          return (
                            <Button
                              testID={`memory-lock-${k()}`}
                              accessibilityState={{ checked: locked() }}
                              style={{
                                height: desktop() ? 27 : 34,
                                paddingHorizontal: 10,
                                borderRadius: 999,
                                borderWidth: 0.5,
                                borderColor: locked() ? m().accentRing : m().tileBd,
                                backgroundColor: locked() ? m().accentBg : m().fill,
                                ...ROW,
                                gap: 5,
                              }}
                              onPress={() =>
                                set('locked', prev =>
                                  prev.includes(k()) ? prev.filter(x => x !== k()) : [...prev, k()],
                                )
                              }
                            >
                              <Icon
                                name={locked() ? 'lock' : 'lock-unlock'}
                                size={12}
                                color={locked() ? m().accentText : m().l3}
                              />
                              <Text style={txt(12, locked() ? m().accentText : m().l2, { fontWeight: locked() ? '600' : '500' })}>
                                {fieldLabel()}
                              </Text>
                            </Button>
                          );
                        }}
                      </Each>
                    </View>
                  </View>
                </If>

          {/* Linked Source Sessions */}
          <If when={links().length > 0}>
            <View style={{ gap: 6 }}>
              <Text style={txt(12, m().l2, { fontWeight: '500' })}>{t('insights.memory.source')}</Text>
              <View
                style={{
                  borderRadius: 12,
                  borderWidth: 0.5,
                  borderColor: m().sep,
                  backgroundColor: m().fill,
                  overflow: 'hidden',
                }}
              >
                <Each of={links()} key={s => s.catalogSid || s.sid}>
                  {(ref, index) => (
                    <Button
                      testID={`memory-source-${index()}`}
                      accessibilityLabel={t('insights.memory.console.openSession')}
                      style={{
                        ...ROW,
                        gap: 9,
                        minHeight: desktop() ? 38 : 44,
                        paddingHorizontal: 12,
                        borderTopWidth: index() === 0 ? 0 : 0.5,
                        borderTopColor: m().sep,
                        ...(desktop() ? DESKTOP_BTN_TRANSITION : {}),
                      }}
                      hoverStyle={desktop() ? { backgroundColor: desktopGlassHoverFill() } : undefined}
                      onPress={() => void openLinkedSource(ref())}
                    >
                      <Icon name="chat-1" size={14} color={m().accentText} />
                      <Text style={txt(13, m().l1, { flex: 1, fontWeight: '500', ...ONE_LINE })}>
                        {props.sourceTitle(ref()) || ui.sourceTitles().get(ref().catalogSid || ref().sid) || t('mobile.sessions.untitled')}
                      </Text>
                      <Icon name="arrow-right-up" size={14} color={m().accentText} />
                    </Button>
                  )}
                </Each>
              </View>
            </View>
          </If>
        </Scroll>

        {/* Sticky Footer Action Bar */}
        <View
          style={{
            borderTopWidth: 0.5,
            borderTopColor: desktop() ? desktopGlassDividerColor() : m().sep,
            paddingHorizontal: desktop() ? 18 : 16,
            paddingTop: 12,
            paddingBottom: desktop() ? 14 : 24,
            gap: 10,
          }}
        >
            <If
              when={ui.confirming()}
              else={
                <View style={{ ...ROW_BETWEEN, gap: 10 }}>
                  <If
                    when={!isNew() && entry().entityType === 'memory' && entry().status !== 'forgotten' && entry().revision > 0}
                    else={<View />}
                  >
                    <Button
                      testID="memory-forget"
                      disabled={ui.saving()}
                      style={
                        desktop()
                          ? desktopButtonStyle('destructive', 'md')
                          : {
                              height: 38,
                              paddingHorizontal: 14,
                              borderRadius: 10,
                              backgroundColor: m().critBg,
                              ...CENTER,
                            }
                      }
                      hoverStyle={desktop() ? desktopButtonHoverStyle('destructive') : undefined}
                      activeStyle={desktop() ? DESKTOP_BUTTON_ACTIVE_STYLE : undefined}
                      onPress={() => set('confirming', true)}
                    >
                      <Text style={txt(12.5, m().crit, { fontWeight: '600' })}>{t('insights.memory.forget')}</Text>
                    </Button>
                  </If>

                  <View style={{ ...ROW, gap: 8 }}>
                    <Button
                      disabled={ui.saving()}
                      style={
                        desktop()
                          ? desktopButtonStyle('ghost', 'md')
                          : { height: 38, paddingHorizontal: 14, borderRadius: 10, backgroundColor: m().fill, ...CENTER }
                      }
                      hoverStyle={desktop() ? desktopButtonHoverStyle('ghost') : undefined}
                      onPress={closeDetail}
                    >
                      <Text style={txt(12.5, m().l2, { fontWeight: '500' })}>
                        {t('sessions.scheduledTasks.editor.actions.cancel')}
                      </Text>
                    </Button>
                    <Button
                      testID="memory-save"
                      disabled={!canSave()}
                      style={
                        desktop()
                          ? {
                              ...desktopButtonStyle('solid', 'md'),
                              opacity: canSave() ? 1 : 0.42,
                            }
                          : {
                              height: 38,
                              paddingHorizontal: 18,
                              borderRadius: 10,
                              backgroundColor: m().fill2,
                              opacity: canSave() ? 1 : 0.42,
                              ...CENTER,
                            }
                      }
                      hoverStyle={desktop() && canSave() ? desktopButtonHoverStyle('solid') : undefined}
                      activeStyle={desktop() && canSave() ? DESKTOP_BUTTON_ACTIVE_STYLE : undefined}
                      onPress={() => void saveEntry(entry())}
                    >
                      <Text style={txt(13, m().l1, { fontWeight: '600' })}>
                        {t(isForgotten() ? 'insights.memory.restore' : 'sessions.scheduledTasks.editor.actions.save')}
                      </Text>
                    </Button>
                  </View>
                </View>
              }
            >
              <View
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  borderRadius: 10,
                  backgroundColor: m().critBg,
                  gap: 8,
                }}
              >
                <Text style={txt(12.5, m().crit, { lineHeight: 18 })}>{t('insights.memory.confirm')}</Text>
                <View style={{ ...ROW, justifyContent: 'flex-end', gap: 8 }}>
                  <Button
                    style={
                      desktop()
                        ? desktopButtonStyle('ghost', 'sm')
                        : { height: 34, paddingHorizontal: 12, borderRadius: 8, ...CENTER }
                    }
                    onPress={() => set('confirming', false)}
                  >
                    <Text style={txt(12, m().l2, { fontWeight: '500' })}>
                      {t('sessions.scheduledTasks.editor.actions.cancel')}
                    </Text>
                  </Button>
                  <Button
                    testID="memory-forget-confirm"
                    disabled={ui.saving()}
                    style={
                      desktop()
                        ? desktopButtonStyle('destructive', 'sm')
                        : { height: 34, paddingHorizontal: 14, borderRadius: 8, backgroundColor: m().crit, ...CENTER }
                    }
                    onPress={() => void saveEntry(entry(), true)}
                  >
                    <Text style={txt(12, desktop() ? m().crit : '#ffffff', { fontWeight: '600' })}>
                      {t('insights.memory.forget')}
                    </Text>
                  </Button>
                </View>
              </View>
            </If>
          </View>
      </View>
    );
  };

  /** Unified Memory List Card (plus Memory Graph Observatory in Memory view) shared across Desktop and Mobile. */
  const renderListBody = () => {
    const rawItems = () => ui.page()?.items ?? [];
    const filtered = () => (usesGraph() ? filteredGraphItems() : rawItems());
    const items = () => (usesGraph() ? filtered().slice(0, ui.visibleLimit()) : rawItems());
    const total = () => (usesGraph() ? (hasVizFocus() ? filtered().length : Math.max(ui.page()?.total ?? 0, filtered().length)) : ui.page()?.total ?? 0);
    const hasMore = () =>
      usesGraph()
        ? filtered().length > items().length || (!hasVizFocus() && (ui.page()?.total ?? 0) > rawItems().length)
        : (ui.page()?.total ?? 0) > rawItems().length;
    const isInitialLoad = () => ui.busy() && !ui.page();

    const loadMoreItems = () => {
      if (usesGraph() && filtered().length > items().length) {
        set('visibleLimit', prev => prev + GRAPH_LIST_STEP);
        return;
      }
      void load(true);
    };

    return (
      <View style={{ gap: 12 }}>
        {/* Paused Capture Banner */}
        <If when={isPaused()}>
          <View
            testID="memory-disabled-banner"
            style={{
              ...ROW_BETWEEN,
              gap: 10,
              paddingHorizontal: 14,
              paddingVertical: 10,
              borderRadius: 14,
              backgroundColor: m().fill,
              borderWidth: 0.5,
              borderColor: m().sep,
            }}
          >
            <View style={{ ...ROW, gap: 9, flex: 1, minWidth: 0 }}>
              <Icon name="pause" size={14} color={m().l2} />
              <Text style={txt(12.5, m().l2, { flex: 1 })}>{t('insights.memory.disabled')}</Text>
            </View>
            <View style={{ ...ROW, gap: 6, flexShrink: 0 }}>
              <Button
                testID="memory-disabled-enable"
                style={{
                  height: 26,
                  paddingHorizontal: 10,
                  borderRadius: 999,
                  backgroundColor: m().accentBg,
                  flexShrink: 0,
                  ...CENTER,
                }}
                hoverStyle={desktop() ? { backgroundColor: m().fill2 } : undefined}
                onPress={() => set('setupModal', 'reenable')}
              >
                <Text style={txt(11.5, m().accentText, { fontWeight: '600' })}>
                  {t('settings.memory.onboarding.enable')}
                </Text>
              </Button>
              <If when={Boolean(props.onOpenSettings)}>
                <Button
                  testID="memory-disabled-open-settings"
                  style={{
                    height: 26,
                    paddingHorizontal: 10,
                    borderRadius: 999,
                    backgroundColor: m().fill2,
                    flexShrink: 0,
                    ...CENTER,
                  }}
                  hoverStyle={desktop() ? { backgroundColor: m().accentBg } : undefined}
                  onPress={() => props.onOpenSettings?.()}
                >
                  <Text style={txt(11.5, m().l1, { fontWeight: '600' })}>
                    {t('settings.memory.onboarding.openSettings')}
                  </Text>
                </Button>
              </If>
            </View>
          </View>
        </If>

        {/* Partial Data Notice */}
        <If when={Boolean(ui.page()?.partial)}>
          <View
            style={{
              ...ROW,
              gap: 8,
              paddingHorizontal: 14,
              paddingVertical: 9,
              borderRadius: 12,
              backgroundColor: m().warnBg,
            }}
          >
            <Icon name="error-warning" size={14} color={m().warn} />
            <Text style={txt(12, m().warn, { flex: 1 })}>{t('insights.memory.partial')}</Text>
          </View>
        </If>

        {/* Error Banner */}
        <If when={Boolean(ui.error())}>
          <View
            role="alert"
            style={{
              ...ROW_BETWEEN,
              gap: 12,
              paddingHorizontal: 14,
              paddingVertical: 10,
              borderRadius: 14,
              backgroundColor: m().critBg,
            }}
          >
            <Text testID="memory-error" style={txt(12, m().crit, { flex: 1 })}>
              {ui.error()}
            </Text>
            <Button
              style={{
                height: 26,
                paddingHorizontal: 11,
                borderRadius: 999,
                backgroundColor: m().fill2,
                ...CENTER,
              }}
              onPress={() => void load(false, true)}
            >
              <Text style={txt(12, m().l1, { fontWeight: '600' })}>{t('usageInsights.actions.retry')}</Text>
            </Button>
          </View>
        </If>

        {/* Memory Graph Observatory (Knowledge Graph / 3D Planet / Word Cloud) */}
        <If when={usesGraph() && !ui.error() && (ui.busy() || rawItems().length > 0)}>
          <MemoryVizStage
            desktop={desktop()}
            items={rawItems}
            edges={ui.graphEdges}
            terms={ui.graphTerms}
            loading={() => ui.busy() && !ui.page()}
            selectedEntryId={() => (ui.entry()?.entityType === 'memory' ? ui.entry()!.id : '')}
            focusScope={ui.vizScope}
            selectedTopic={ui.vizTopic}
            filteredCount={() => filtered().length}
            scopeLabel={scopeId => projectLabel(scopeId)}
            onSelectMemory={entry => void selectEntry(entry)}
            onSelectScope={toggleVizScope}
            onSelectTopic={toggleVizTopic}
          />
        </If>

        {/* Initial Loading Card */}
        <If when={isInitialLoad() && !usesGraph()}>
          <View style={{ ...cardSurface(desktop(), 22), height: 180, ...CENTER }}>
            <DesktopSpinner name="loader-4" size={18} color={m().l3} />
          </View>
        </If>

        {/* Empty State */}
        <If when={!ui.busy() && !ui.error() && ui.page() !== null && items().length === 0 && !ui.page()?.partial}>
          <View style={{ ...cardSurface(desktop(), 22), paddingVertical: 48, paddingHorizontal: 24, alignItems: 'center', gap: 8 }}>
            <View style={{ width: 44, height: 44, borderRadius: 14, backgroundColor: m().fill2, ...CENTER }}>
              <Icon
                name={ui.view() === 'matter' ? 'list-check-2' : 'brain'}
                size={20}
                color={m().l2}
              />
            </View>
            <Text style={txt(14.5, m().l1, { fontWeight: '600', marginTop: 4, textAlign: 'center' })}>
              {t('insights.memory.empty')}
            </Text>
            <If when={hasActiveFilters()}>
              <Button
                style={{
                  marginTop: 6,
                  height: 30,
                  paddingHorizontal: 14,
                  borderRadius: 999,
                  backgroundColor: m().fill2,
                  ...CENTER,
                }}
                onPress={resetFilters}
              >
                <Text style={txt(12, m().l1, { fontWeight: '600' })}>{t('usageInsights.filters.reset')}</Text>
              </Button>
            </If>
            <If when={!hasActiveFilters()}>
              <Button
                style={{
                  marginTop: 6,
                  height: 32,
                  paddingHorizontal: 14,
                  borderRadius: 999,
                  backgroundColor: m().fill2,
                  ...ROW,
                  gap: 5,
                  ...CENTER,
                }}
                onPress={openNewDraft}
              >
                <Icon name="add" size={14} color={m().l1} />
                <Text style={txt(12, m().l1, { fontWeight: '600' })}>{t('insights.memory.new')}</Text>
              </Button>
            </If>
          </View>
        </If>

        {/* Records Card */}
        <If when={items().length > 0}>
          <View
            testID="memory-list-card"
            style={{
              ...cardSurface(desktop(), 22),
              paddingHorizontal: desktop() ? 10 : 12,
              paddingVertical: desktop() ? 8 : 6,
            }}
          >
            {/* Subtle Card Header with Count & Active Viz Focus Badges */}
            <View
              style={{
                ...ROW_BETWEEN,
                flexWrap: 'wrap',
                gap: 8,
                paddingHorizontal: desktop() ? 10 : 4,
                paddingTop: 6,
                paddingBottom: 8,
              }}
            >
              <View style={{ ...ROW_WRAP, gap: 6 }}>
                <Text testID="memory-list-heading" style={txt(12.5, m().l2, { fontWeight: '600', ...TABULAR })}>
                  {`${viewLabel(ui.view())} · ${total()}`}
                </Text>
                <If when={usesGraph() && Boolean(ui.vizScope())}>
                  <Button
                    testID="memory-list-clear-scope"
                    style={{
                      height: 22,
                      paddingLeft: 8,
                      paddingRight: 6,
                      borderRadius: 999,
                      backgroundColor: m().accentBg,
                      ...ROW,
                      gap: 4,
                      ...CENTER,
                    }}
                    onPress={() => toggleVizScope('')}
                  >
                    <Text style={txt(11, m().accentText, { fontWeight: '600' })}>{projectLabel(ui.vizScope())}</Text>
                    <Icon name="close" size={10} color={m().accentText} />
                  </Button>
                </If>
                <If when={usesGraph() && Boolean(ui.vizTopic())}>
                  <Button
                    testID="memory-list-clear-topic"
                    style={{
                      height: 22,
                      paddingLeft: 8,
                      paddingRight: 6,
                      borderRadius: 999,
                      backgroundColor: m().accentBg,
                      ...ROW,
                      gap: 4,
                      ...CENTER,
                    }}
                    onPress={() => toggleVizTopic('')}
                  >
                    <Text style={txt(11, m().accentText, { fontWeight: '600' })}>
                      {t('insights.memory.viz.focusTopic', { topic: ui.vizTopic() })}
                    </Text>
                    <Icon name="close" size={10} color={m().accentText} />
                  </Button>
                </If>
              </View>
              <If when={ui.busy()}>
                <DesktopSpinner name="loader-4" size={13} color={m().l3} />
              </If>
            </View>

            <Each of={items()} key={item => entryKey(item)}>
              {(item, index) => {
                const selected = computed(() => desktop() && activeEntryKey() === entryKey(item()));
                const badge = computed(() => entryBadgeVisual(item()));
                const stText = computed(() =>
                  item().entityType === 'matter' || item().status === 'forgotten' ? statusLabel(item().status) : '',
                );
                const stTone = computed(() => statusTone(item().status));
                const sub = computed(() => secondaryPreview(item()));
                const lockedCount = computed(() => item().lockedFields?.length ?? 0);

                return (
                  <Button
                    testID="memory-record"
                    accessibilityState={{ selected: selected() }}
                    style={{
                      ...ROW,
                      alignItems: 'flex-start',
                      gap: 11,
                      paddingHorizontal: desktop() ? 10 : 4,
                      paddingVertical: desktop() ? 11 : 12,
                      borderRadius: desktop() ? 12 : 0,
                      borderTopWidth: index() === 0 || selected() ? 0 : 0.5,
                      borderTopColor: m().sep,
                      backgroundColor: selected() ? desktopGlassActiveFill() : 'transparent',
                      ...(desktop() ? DESKTOP_BTN_TRANSITION : {}),
                    }}
                    hoverStyle={desktop() && !selected() ? { backgroundColor: desktopGlassHoverFill() } : undefined}
                    onPress={() => void selectEntry(item())}
                  >
                    {/* Leading Icon Tile */}
                    <View
                      style={{
                        width: desktop() ? 30 : 32,
                        height: desktop() ? 30 : 32,
                        borderRadius: 9,
                        backgroundColor: badge().bg,
                        marginTop: 1,
                        ...CENTER,
                      }}
                    >
                      <Icon name={badge().icon} size={15} color={badge().fg} />
                    </View>

                    {/* Text Stack */}
                    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                      <View style={{ ...ROW_BETWEEN, gap: 8 }}>
                        <Text
                          style={txt(desktop() ? 13.5 : 14.5, m().l1, {
                            flex: 1,
                            fontWeight: '600',
                            lineHeight: desktop() ? 19 : 20,
                            ...TWO_LINES,
                          })}
                        >
                          {headline(item())}
                        </Text>
                        <If when={Boolean(stText())}>
                          <View
                            style={{
                              height: 21,
                              paddingHorizontal: 8,
                              borderRadius: 999,
                              backgroundColor: stTone().bg,
                              flexShrink: 0,
                              ...CENTER,
                            }}
                          >
                            <Text style={txt(11, stTone().fg, { fontWeight: '600' })}>{stText()}</Text>
                          </View>
                        </If>
                      </View>

                      <If when={Boolean(sub())}>
                        <Text
                          style={txt(12.5, m().l2, {
                            lineHeight: 17.5,
                            ...TWO_LINES,
                          })}
                        >
                          {sub()}
                        </Text>
                      </If>

                      <View style={{ ...ROW, gap: 6, marginTop: 1 }}>
                        <Text style={txt(11.5, m().l3, { flexShrink: 1, ...TABULAR, ...ONE_LINE })}>{metaLine(item())}</Text>
                        <If when={lockedCount() > 0}>
                          <Icon name="lock" size={11} color={m().l3} />
                        </If>
                      </View>
                    </View>

                    <View style={{ paddingTop: 6, flexShrink: 0 }}>
                      <Icon
                        name="arrow-right-s"
                        size={16}
                        color={selected() ? m().l1 : m().l3}
                      />
                    </View>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>

        {/* Load More */}
        <If when={hasMore()}>
          <View style={{ alignItems: 'center', paddingTop: 2 }}>
            <Button
              testID="memory-load-more"
              disabled={ui.busy()}
              style={{
                height: desktop() ? 32 : 38,
                paddingHorizontal: 18,
                borderRadius: 999,
                backgroundColor: m().fill,
                borderWidth: 0.5,
                borderColor: m().tileBd,
                ...ROW,
                gap: 6,
                ...CENTER,
              }}
              hoverStyle={desktop() ? { backgroundColor: m().fill2 } : undefined}
              onPress={loadMoreItems}
            >
              <Text style={txt(12.5, m().l2, { fontWeight: '500', ...TABULAR })}>
                {`${t('insights.memory.more')} (${items().length}/${total()})`}
              </Text>
            </Button>
          </View>
        </If>
      </View>
    );
  };

  const handleSetupInitialized = (policy: MemoryPolicy) => {
    lastPolicyVersion = memoryPolicyVersion();
    set({
      setupModal: null,
      policy: { ...policy, showIntro: false },
      error: '',
    });
    void load(false, false);
  };

  const renderSetupDialog = () => (
    <MemorySetupDialog
      mode={ui.setupModal() ?? 'initial'}
      open={() => ui.setupModal() !== null}
      desktop={desktop()}
      send={props.send}
      sourceKey={() => props.sourceKey ?? ''}
      estimateSessions={props.estimateSessions}
      onClose={() => set('setupModal', null)}
      onSuccess={handleSetupInitialized}
    />
  );

  const renderOnboarding = () => (
    <View
      testID="memory-onboarding"
      style={{
        ...(desktop() ? { flex: 1, justifyContent: 'center', alignItems: 'center', paddingVertical: 24 } : { alignItems: 'center', paddingVertical: 8 }),
      }}
    >
      <View
        style={{
          ...cardSurface(desktop(), 26),
          width: '100%',
          maxWidth: desktop() ? 600 : 540,
          paddingVertical: desktop() ? 40 : 30,
          paddingHorizontal: desktop() ? 32 : 20,
          alignItems: 'center',
          gap: desktop() ? 22 : 18,
        }}
      >
        <MemoryIntro testID="memory-onboarding-art" compact={!desktop()} />
        <View style={{ width: '100%', alignItems: 'center' }}>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 10 }}>
            <SettingsActionButton
              testID="memory-onboarding-enable"
              desktopPrimary
              icon="sparkling"
              label={t('settings.memory.onboarding.enable')}
              onPress={() => set('setupModal', 'initial')}
            />
            <If when={Boolean(props.onOpenSettings)}>
              <SettingsActionButton
                testID="memory-onboarding-settings"
                label={t('settings.memory.onboarding.openSettings')}
                onPress={() => props.onOpenSettings?.()}
              />
            </If>
          </View>
        </View>
      </View>
    </View>
  );

  // =========================================================================
  // DESKTOP LAYOUT (Apple macOS 26 Liquid Glass Controls + Split Inspector)
  // =========================================================================
  if (desktop()) {
    return (
      <View testID="usage-memory" style={{ flex: 1, minHeight: 0, flexDirection: 'column', gap: 14 }}>
        <If when={showIntro()} else={() => (
          <>
        {/* Controls Strip directly on canvas — mirrors Overview & Limits */}
        <View style={{ ...ROW_BETWEEN, flexWrap: 'wrap', gap: 10 }}>
          <View style={{ ...ROW_WRAP, gap: 7 }}>
            <MemorySegment<MemoryViewMode>
              desktop
              items={VIEW_MODES}
              value={ui.view}
              label={viewLabel}
              testID={mode => `memory-view-${mode}`}
              onChange={mode => {
                if (mode === ui.view()) return;
                closeDetail();
                change({
                  view: mode,
                  status: '',
                  agent: '',
                  vizScope: '',
                  vizTopic: '',
                  ...(mode === 'matter' && ui.project() === 'account' ? { project: '' } : {}),
                });
              }}
              ariaLabel={t('insights.memory.title')}
            />

            <MemoryDesktopSelect
              testID="memory-filter-project"
              label={t('usageInsights.filters.project')}
              activeLabel={() => projectLabel(ui.project())}
              hasSelection={() => Boolean(ui.project())}
              items={projectItems}
              selectedValue={ui.project}
              onSelect={v => change({ project: v, vizScope: '' })}
            />

            <MemoryDesktopSelect
              testID="memory-filter-status"
              label={t('insights.memory.status')}
              activeLabel={() => (ui.status() ? statusLabel(ui.status()) : t('insights.memory.status'))}
              hasSelection={() => Boolean(ui.status())}
              items={statusItems}
              selectedValue={ui.status}
              onSelect={v => change({ status: v })}
            />

            <If when={(ui.page()?.agents.length ?? 0) > 0}>
              <MemoryDesktopSelect
                testID="memory-filter-agent"
                label={t('insights.memory.agent')}
                activeLabel={() => ui.agent() || t('insights.memory.agent')}
                hasSelection={() => Boolean(ui.agent())}
                items={agentItems}
                selectedValue={ui.agent}
                onSelect={v => change({ agent: v })}
              />
            </If>

            {/* Inline Search Pill */}
            <View
              style={{
                height: 30,
                width: 196,
                paddingHorizontal: 10,
                borderRadius: 999,
                borderWidth: 0.5,
                borderColor: ui.q().trim() ? m().accentRing : m().tileBd,
                backgroundColor: m().fill,
                ...ROW,
                gap: 6,
              }}
            >
              <Icon name="search" size={13} color={m().l3} />
              <Input
                testID="memory-query"
                style={{ flex: 1, fontSize: 12, color: m().l1, paddingVertical: 0 }}
                placeholder={t('insights.memory.search')}
                value={ui.q()}
                onChange={e => change({ q: e.value }, true)}
              />
              <If when={Boolean(ui.q())}>
                <Button
                  accessibilityLabel={t('usageInsights.filters.reset')}
                  style={{ width: 16, height: 16, borderRadius: 8, ...CENTER }}
                  onPress={() => change({ q: '' })}
                >
                  <Icon name="close" size={11} color={m().l2} />
                </Button>
              </If>
            </View>

            <If when={hasActiveFilters()}>
              <Button
                testID="memory-reset-filters"
                style={{
                  height: 30,
                  paddingHorizontal: 11,
                  borderRadius: 999,
                  backgroundColor: m().warnBg,
                  ...ROW,
                  gap: 4,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={resetFilters}
              >
                <Icon name="close" size={12} color={m().warn} />
                <Text style={txt(11.5, m().warn, { fontWeight: '600' })}>{t('usageInsights.filters.reset')}</Text>
              </Button>
            </If>
          </View>

          {/* Right Controls: Primary Create CTA (switch/model/console live in Memory Settings) */}
          <View style={{ ...ROW, gap: 7 }}>
            <Button
              testID="memory-new"
              disabled={ui.policy() === null}
              style={desktopButtonStyle('solid', 'md')}
              hoverStyle={desktopButtonHoverStyle('solid')}
              activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
              onPress={openNewDraft}
            >
              <Icon name="add" size={14} color={m().l1} />
              <Text style={txt(12, m().l1, { fontWeight: '600' })}>{t('insights.memory.new')}</Text>
            </Button>
          </View>
        </View>

        {/* Main Master-Detail Stage */}
        <View style={{ flex: 1, minHeight: 0, flexDirection: 'row', gap: 16 }}>
          <Scroll
            testID="memory-list-scroll"
            style={{ flex: 1, minWidth: 0 }}
            contentStyle={{ paddingBottom: 36 }}
          >
            {renderListBody()}
          </Scroll>

          {/* Right Floating Liquid Glass Inspector when wide */}
          <If when={hasDetailOpen() && isSplitDesktop()}>
            <View
              testID="memory-inspector"
              style={{
                ...desktopInspectorPanelStyle(22),
                width: inspectorWidth(),
                flexShrink: 0,
                marginBottom: 24,
                overflow: 'hidden',
              }}
            >
              <If when={ui.entry()}>{entry => renderDetailContent(entry)}</If>
            </View>
          </If>
        </View>

        {/* Narrow Desktop Modal Fallback for Detail */}
        <DesktopModalOverlay open={() => hasDetailOpen() && !isSplitDesktop()} onClose={closeDetail} zIndex={90}>
          <View
            style={{
              ...desktopGlassModalStyle(20),
              width: '100%',
              maxWidth: 520,
              height: 580,
              maxHeight: 620,
              overflow: 'hidden',
            }}
          >
            <If when={ui.entry()}>{entry => renderDetailContent(entry)}</If>
          </View>
        </DesktopModalOverlay>
          </>
        )}>
          {renderOnboarding()}
        </If>
        {renderSetupDialog()}
      </View>
    );
  }

  // =========================================================================
  // MOBILE LAYOUT (Harmonized with UsageInsightsPage + NativeSheet Detail)
  // =========================================================================
  return (
    <View testID="usage-memory" style={{ gap: 12, ...(showIntro() ? { flexGrow: 1, justifyContent: 'center' } : {}) }}>
      <If when={showIntro()} else={() => (
        <>
      {/* Row 1: View Switch */}
      <View style={{ ...ROW_BETWEEN, gap: 8 }}>
        <MemorySegment<MemoryViewMode>
          desktop={false}
          items={VIEW_MODES}
          value={ui.view}
          label={viewLabel}
          testID={mode => `memory-view-${mode}`}
          onChange={mode => {
            if (mode === ui.view()) return;
            closeDetail();
            change({
              view: mode,
              status: '',
              agent: '',
              vizScope: '',
              vizTopic: '',
              ...(mode === 'matter' && ui.project() === 'account' ? { project: '' } : {}),
            });
          }}
          ariaLabel={t('insights.memory.title')}
        />
      </View>

      {/* Row 2: Search + Filter + Create */}
      <View style={{ ...ROW, gap: 6 }}>
        <View
          style={{
            flex: 1,
            height: 36,
            paddingHorizontal: 10,
            borderRadius: 12,
            backgroundColor: m().card,
            borderWidth: 0.5,
            borderColor: ui.q().trim() ? m().accentRing : m().cardBd,
            ...ROW,
            gap: 6,
          }}
        >
          <Icon name="search" size={14} color={m().l3} />
          <Input
            testID="memory-query"
            style={{ flex: 1, fontSize: 13, color: m().l1, paddingVertical: 0 }}
            placeholder={t('insights.memory.search')}
            value={ui.q()}
            onChange={e => change({ q: e.value }, true)}
          />
          <If when={Boolean(ui.q())}>
            <Button
              accessibilityLabel={t('usageInsights.filters.reset')}
              style={{ width: 20, height: 20, borderRadius: 10, ...CENTER }}
              onPress={() => change({ q: '' })}
            >
              <Icon name="close" size={12} color={m().l2} />
            </Button>
          </If>
        </View>

        <Button
          testID="memory-mobile-filters"
          accessibilityLabel={t('usageInsights.filters.title')}
          style={{
            width: 34,
            height: 36,
            borderRadius: 11,
            backgroundColor: m().card,
            borderWidth: 0.5,
            borderColor: m().cardBd,
            ...CENTER,
          }}
          onPress={() => set('filtersOpen', true)}
        >
          <View>
            <Icon name="equalizer-2" size={15} color={m().l1} />
            <If when={mobileActiveFilterChips().length > 0}>
              <View
                accessible={false}
                style={{
                  position: 'absolute',
                  top: -2,
                  right: -3,
                  width: 7,
                  height: 7,
                  borderRadius: 3.5,
                  backgroundColor: m().accent,
                }}
              />
            </If>
          </View>
        </Button>

        <Button
          testID="memory-new"
          accessibilityLabel={t('insights.memory.new')}
          disabled={ui.policy() === null}
          style={{
            width: 34,
            height: 36,
            borderRadius: 11,
            backgroundColor: m().card,
            borderWidth: 0.5,
            borderColor: m().cardBd,
            ...CENTER,
          }}
          onPress={openNewDraft}
        >
          <Icon name="add" size={16} color={m().l1} />
        </Button>
      </View>

      {/* Active Filter Chips (matching UsageInsightsPage) */}
      <If when={mobileActiveFilterChips().length > 0}>
        <Scroll horizontal bounces={false} scrollbar={false} scrollsToTop={false}>
          <View class="flex-row items-center" style={{ gap: 6, paddingHorizontal: 2 }}>
            <Each of={mobileActiveFilterChips()} key={c => c.key}>
              {chip => (
                <Button
                  testID={`memory-active-filter-${chip().key}`}
                  class="flex-row items-center"
                  style={{ height: 28, paddingLeft: 11, paddingRight: 8, borderRadius: 999, backgroundColor: m().accentBg, gap: 4 }}
                  onPress={() => chip().clear()}
                >
                  <Text style={txt(12.5, m().accentText, { fontWeight: '600', maxWidth: 180, ...ONE_LINE })}>
                    {chip().label}
                  </Text>
                  <Icon name="close" size={13} color={m().accentText} />
                </Button>
              )}
            </Each>
          </View>
        </Scroll>
      </If>

      {/* Main List Body */}
      {renderListBody()}

      {/* Mobile Filter Sheet */}
      <MemoryMobileFilterSheet
        open={ui.filtersOpen()}
        onClose={() => set('filtersOpen', false)}
        view={ui.view}
        project={ui.project}
        status={ui.status}
        agent={ui.agent}
        projects={knownProjects}
        agents={() => ui.page()?.agents ?? []}
        projectLabel={projectLabel}
        onSelectProject={project => change({ project })}
        onSelectStatus={status => change({ status })}
        onSelectAgent={agent => change({ agent })}
        onReset={resetFilters}
      />

      {/* Mobile Detail & Editor NativeSheet */}
      <NativeSheet
        open={hasDetailOpen()}
        accessibilityLabel={t('insights.memory.title')}
        closeOnSwipe
        detents={[0.78, 1]}
        popupClass="bg-background"
        onOpenChange={e => {
          if (!e.open) closeDetail();
        }}
      >
        <If when={ui.entry()}>{entry => renderDetailContent(entry)}</If>
      </NativeSheet>
        </>
      )}>
        {renderOnboarding()}
      </If>
      {renderSetupDialog()}
    </View>
  );
}
