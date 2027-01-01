import { UsageDashboard, UsageProjectIcon } from './usage-dashboard';
import { DesktopMemory } from './usage-memory-host';
import { createUsageOrderScroll } from './usage-order';
import { UsageQuotaGrid } from './usage-quota-grid';
import { lowQuotaPercent } from './settings-usage-core';
import {
  Canvas,
  cleanup,
  computed,
  effect,
  Image,
  keymap,
  locale,
  platform,
  reduceMotion,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  windowSize,
  type JSX,
  type ScrollRef,
  type TextStyle,
  type ViewStyle,
} from 'nsh';
import { Button, Popover, Tab, Tabs } from 'nsh/base';
import { buildModelProviderIndex, resolveUsageSeriesSwatch, type UsageSeriesColorInput } from '../ui/src/lib/usage/seriesColors';
import type {
  UsageAnalyticsBucket,
  UsageAnalyticsCurrency,
  UsageAnalyticsGroupBy,
  UsageAnalyticsHeatmapCell,
  UsageAnalyticsRange,
  UsageAnalyticsSeriesItem,
} from '../ui/src/types/usageAnalytics';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopSpinner,
  DesktopSpringRefreshIcon,
} from './desktop-motion';
import { useDesktopWindowActions } from './desktop-state';
import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import {
  desktopGlassCardStyle,
  desktopGlassHoverFill,
  desktopGlassPillStyle,
  DESKTOP_GLASS_POPOVER_FADE_CLASS,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopGlassPopoverStyle,
  desktopGlassSegmentThumbStyle,
  desktopGlassSegmentTrackStyle,
  desktopGlassToolbarCapsuleStyle,
  desktopPalette,
} from './desktop-theme';
import { desktopLeftControlsClearance, titleBarRightInset } from './desktop-titlebar';
import { Icon } from './Icon';
import { language, t } from './i18n';
import { createActive, createScopeLane, createStore, createTimeout } from './kit';
import { app } from './state';
import { UsageBrandTile } from './usage-brand-mark';
import { loadUsageCurrencyPreference, setUsageDisplayCurrency, usageDisplayCurrency } from './usage-currency';
import {
  createHostUsageQuotaCache,
  loadUsageInsightsCache,
  readCachedUsageAnalytics,
  readCachedUsageQuota,
  usageHostCacheKeyFromLane,
  writeCachedUsageAnalytics,
  writeCachedUsageQuota,
} from './usage-insights-cache';
import {
  createUsageInsightsController,
  formatInsightsCompact,
  formatInsightsCurrency,
  formatInsightsDelta,
  formatInsightsShare,
  resolveHeatmapGridCell,
  summarizeSeriesShares,
  type MagpieRefreshTarget,
  type UsageInsightsSegment,
  type UsageLimitsFilter,
} from './usage-insights-core';

/**
 * Apple macOS 26 Liquid Glass Usage & Limits palette harmonizing NSH Mobile
 * (`usage-insights.tsx`) luminous washes with macOS translucent glass surfaces.
 */
const USAGE_LIGHT = {
  card: 'rgba(255, 255, 255, 0.84)',
  cardBd: 'rgba(15, 23, 42, 0.08)',
  cardUrgentBd: 'rgba(194, 124, 0, 0.42)',
  cardShadow: '0 10px 30px rgba(15, 23, 42, 0.055), inset 0 1px 0 rgba(255, 255, 255, 0.78)',
  tileBg: 'rgba(15, 23, 42, 0.032)',
  tileBd: 'rgba(15, 23, 42, 0.068)',
  tileLowBg: 'rgba(255, 199, 61, 0.09)',
  tileLowBd: 'rgba(194, 124, 0, 0.28)',
  popoverBg: '#ffffff',
  popoverBd: 'rgba(15, 23, 42, 0.10)',
  popoverShadow: '0 10px 30px rgba(15, 23, 42, 0.14), 0 2px 6px rgba(15, 23, 42, 0.06)',
  l1: '#16181f',
  l2: 'rgba(22, 24, 31, 0.62)',
  l3: 'rgba(22, 24, 31, 0.40)',
  sep: 'rgba(15, 23, 42, 0.075)',
  fill: 'rgba(15, 23, 42, 0.045)',
  fill2: 'rgba(15, 23, 42, 0.075)',
  fill3: 'rgba(15, 23, 42, 0.12)',
  segBg: 'rgba(15, 23, 42, 0.055)',
  segThumb: 'rgba(255, 255, 255, 0.94)',
  segThumbShadow: '0 2px 8px rgba(15, 23, 42, 0.09), 0 0.5px 1px rgba(15, 23, 42, 0.05)',
  chipThumbShadow: '0 1px 4px rgba(15, 23, 42, 0.10)',
  accent: '#1677e5',
  accent2: '#3b9eff',
  accentText: '#0f63c4',
  accentBg: 'rgba(22, 119, 229, 0.11)',
  accentRing: 'rgba(22, 119, 229, 0.45)',
  good: '#16a34a',
  goodBg: 'rgba(22, 163, 74, 0.11)',
  warn: '#c27c00',
  warnBg: 'rgba(255, 199, 61, 0.18)',
  crit: '#e0384b',
  critBg: 'rgba(224, 56, 75, 0.11)',
  barMuted: 'rgba(100, 116, 139, 0.28)',
  barHover: 'rgba(100, 116, 139, 0.56)',
  hm: ['#ebedf0', '#c6dcf7', '#86b7ef', '#2f86e6', '#0b5cc0'] as readonly [string, string, string, string, string],
  hmRing: 'rgba(11, 92, 192, 0.55)',
  tipBg: '#282a2e',
  tipBd: '#45474d',
  tipFg: '#f4f4f5',
  tipSub: '#bfc2ca',
  series: ['#1677e5', '#f07a2a', '#16a34a', '#9b4dff', '#d6a100', '#64748b'] as readonly string[],
  gradients: [
    ['#5aa9ff', '#1f6fe5'],
    ['#ffb067', '#f06a1f'],
    ['#5be08a', '#16a34a'],
    ['#c08bff', '#8b45f0'],
    ['#ffd45c', '#d69a00'],
    ['#a5afc0', '#64748b'],
  ] as readonly (readonly [string, string])[],
  pageAmbient:
    'linear-gradient(155deg, rgba(90, 169, 255, 0.11) 0%, rgba(255, 255, 255, 0) 48%, rgba(255, 176, 103, 0.08) 100%)',
  heroWash:
    'linear-gradient(155deg, rgba(90, 169, 255, 0.16) 0%, rgba(255, 255, 255, 0) 48%, rgba(255, 176, 103, 0.11) 100%)',
  heatWash: 'linear-gradient(160deg, rgba(22, 119, 229, 0.08) 0%, rgba(255, 255, 255, 0) 56%)',
  urgentWash: 'linear-gradient(195deg, rgba(224, 56, 75, 0.09) 0%, rgba(255, 199, 61, 0.05) 28%, rgba(255, 255, 255, 0) 56%)',
};

type UsageTheme = typeof USAGE_LIGHT;

const USAGE_DARK: UsageTheme = {
  card: 'rgba(32, 34, 42, 0.74)',
  cardBd: 'rgba(255, 255, 255, 0.10)',
  cardUrgentBd: 'rgba(255, 199, 61, 0.42)',
  cardShadow: '0 14px 36px rgba(0, 0, 0, 0.30), inset 0 1px 0 rgba(255, 255, 255, 0.08)',
  tileBg: 'rgba(255, 255, 255, 0.042)',
  tileBd: 'rgba(255, 255, 255, 0.08)',
  tileLowBg: 'rgba(255, 199, 61, 0.085)',
  tileLowBd: 'rgba(255, 199, 61, 0.28)',
  popoverBg: '#242529',
  popoverBd: 'rgba(255, 255, 255, 0.11)',
  popoverShadow: '0 14px 36px rgba(0, 0, 0, 0.44), 0 2px 8px rgba(0, 0, 0, 0.24)',
  l1: '#eef0f6',
  l2: 'rgba(238, 240, 246, 0.60)',
  l3: 'rgba(238, 240, 246, 0.36)',
  sep: 'rgba(255, 255, 255, 0.08)',
  fill: 'rgba(255, 255, 255, 0.055)',
  fill2: 'rgba(255, 255, 255, 0.085)',
  fill3: 'rgba(255, 255, 255, 0.135)',
  segBg: 'rgba(255, 255, 255, 0.06)',
  segThumb: 'rgba(255, 255, 255, 0.14)',
  segThumbShadow: '0 2px 10px rgba(0, 0, 0, 0.28), 0 0 0 0.5px rgba(255, 255, 255, 0.10)',
  chipThumbShadow: '0 1px 4px rgba(0, 0, 0, 0.22)',
  accent: '#3b9eff',
  accent2: '#68b5ff',
  accentText: '#68b5ff',
  accentBg: 'rgba(59, 158, 255, 0.15)',
  accentRing: 'rgba(59, 158, 255, 0.45)',
  good: '#45de6b',
  goodBg: 'rgba(69, 222, 107, 0.13)',
  warn: '#ffc73d',
  warnBg: 'rgba(255, 199, 61, 0.15)',
  crit: '#ff6b7a',
  critBg: 'rgba(255, 107, 122, 0.15)',
  barMuted: 'rgba(184, 194, 214, 0.28)',
  barHover: 'rgba(184, 194, 214, 0.56)',
  hm: ['#2b2d31', '#0b3765', '#07539c', '#1685e9', '#68b5ff'],
  hmRing: 'rgba(184, 220, 255, 0.53)',
  tipBg: '#282a2e',
  tipBd: '#45474d',
  tipFg: '#f4f4f5',
  tipSub: '#bfc2ca',
  series: ['#3b9eff', '#ff9a4d', '#4ade80', '#b86dff', '#ffc73d', '#8b93a8'],
  gradients: [
    ['#7cc0ff', '#2f8bff'],
    ['#ffc08a', '#ff8a3d'],
    ['#7af0a2', '#2fc766'],
    ['#d3a8ff', '#a863ff'],
    ['#ffe07a', '#f2b300'],
    ['#b8c2d6', '#7c879c'],
  ],
  pageAmbient:
    'linear-gradient(155deg, rgba(47, 139, 255, 0.14) 0%, rgba(20, 22, 28, 0) 48%, rgba(168, 99, 255, 0.10) 100%)',
  heroWash:
    'linear-gradient(155deg, rgba(47, 139, 255, 0.22) 0%, rgba(28, 28, 30, 0) 50%, rgba(168, 99, 255, 0.16) 100%)',
  heatWash: 'linear-gradient(160deg, rgba(59, 158, 255, 0.14) 0%, rgba(28, 28, 30, 0) 56%)',
  urgentWash: 'linear-gradient(195deg, rgba(255, 107, 122, 0.15) 0%, rgba(255, 199, 61, 0.08) 28%, rgba(28, 28, 30, 0) 56%)',
};

const isDark = () => desktopPalette().dark;
const u = (): UsageTheme => (isDark() ? USAGE_DARK : USAGE_LIGHT);

const HEATMAP_LEGEND_LEVELS: readonly (0 | 1 | 2 | 3 | 4)[] = [0, 1, 2, 3, 4];
const REFRESH_TOAST_MS = 3000;
let rememberedDesktopUsageTab: UsageInsightsSegment = 'overview';

const TABULAR: TextStyle = { fontVariant: ['tabular-nums'] };
const ELLIPSIS: TextStyle = { numberOfLines: 1, textOverflow: 'ellipsis' };
const ROW: ViewStyle = { flexDirection: 'row', alignItems: 'center' };
const ROW_BETWEEN: ViewStyle = { ...ROW, justifyContent: 'space-between' };
const ROW_WRAP: ViewStyle = { ...ROW, flexWrap: 'wrap' };
const CENTER: ViewStyle = { alignItems: 'center', justifyContent: 'center' };

const txt = (size: number, color: string, extra?: TextStyle): TextStyle => ({ fontSize: size, color, ...extra });
const linear = (pair: readonly [string, string], angle = '90deg') => `linear-gradient(${angle}, ${pair[0]}, ${pair[1]})`;

const appleCard = (extra?: ViewStyle, urgent = false, radius = 22): ViewStyle => ({
  ...desktopGlassCardStyle(radius),
  ...(urgent ? { borderWidth: 1, borderColor: u().cardUrgentBd } : {}),
  position: 'relative',
  overflow: 'hidden',
  ...extra,
});

const CardWash = (props: { wash: () => string | null }) => (
  <If when={Boolean(props.wash())}>
    <View
      accessible={false}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundImage: props.wash() ?? undefined,
        pointerEvents: 'none',
      }}
    />
  </If>
);

const seriesColor = (input: UsageSeriesColorInput): string => resolveUsageSeriesSwatch(input, isDark()).solid;

const seriesGradient = (input: UsageSeriesColorInput): readonly [string, string] => resolveUsageSeriesSwatch(input, isDark()).gradient;

const intlLocale = () => (language() === 'system' ? locale() : language());
function buildHeatmapWeeks(cells: readonly UsageAnalyticsHeatmapCell[]): Array<Array<UsageAnalyticsHeatmapCell | null>> {
  if (cells.length === 0) return [];
  const leading = new Date(`${cells[0]!.date}T00:00:00Z`).getUTCDay();
  const slots: Array<UsageAnalyticsHeatmapCell | null> = [...Array<null>(leading).fill(null), ...cells];
  while (slots.length % 7) slots.push(null);
  return Array.from({ length: slots.length / 7 }, (_, idx) => slots.slice(idx * 7, idx * 7 + 7));
}

const popoverTransition = (_origin: 'top left' | 'top right' = 'top left'): ViewStyle => DESKTOP_GLASS_POPOVER_TRANSITION;

const formatInt = (v: number) => Math.round(v).toLocaleString();

function readSeriesValue(bucket: UsageAnalyticsBucket, key: string, metric: 'cost' | 'sessions'): number {
  const cell = bucket.breakdown?.[key];
  if (!cell) return 0;
  return metric === 'cost' ? cell.costUsd : cell.sessions;
}

function readBucketValue(bucket: UsageAnalyticsBucket, metric: 'cost' | 'sessions'): number {
  return metric === 'cost' ? bucket.totalCostUsd : bucket.sessions;
}

interface SegmentOption<T extends string> {
  value: T;
  label: string;
  dot?: boolean;
  badge?: { count: number; warn?: boolean } | null;
  testID?: string;
}

/** Floating Apple macOS 26 Liquid Glass top-level segmented pill. */
function AppleMacSegmentedControl<T extends string>(props: {
  options: () => readonly SegmentOption<T>[];
  value: () => T;
  onChange: (next: T) => void;
  ariaLabel?: string;
}) {
  return (
    <Tabs
      orientation="horizontal"
      accessibilityLabel={props.ariaLabel}
      style={{
        ...desktopGlassToolbarCapsuleStyle(999),
        width: props.options().length > 2 ? 316 : 228,
        height: 36,
        padding: 3,
        flexDirection: 'row',
        alignItems: 'center',
      }}
      indicatorClass="inset-y-[3px]"
      indicatorStyle={{
        ...desktopGlassSegmentThumbStyle(999),
      }}
    >
      <Each of={props.options()} key={opt => opt.value}>
        {opt => {
          const active = computed(() => props.value() === opt().value);
          const iconName = () => (opt().value === 'overview' ? 'bar-chart-2' : opt().value === 'limits' ? 'dashboard-3' : 'memory');
          return (
            <Tab
              testID={opt().testID}
              selected={active()}
              style={{
                flex: 1,
                height: '100%',
                borderRadius: 999,
                backgroundColor: 'transparent',
                ...ROW,
                justifyContent: 'center',
                gap: 6,
              }}
              onPress={() => props.onChange(opt().value)}
            >
              <Icon name={iconName()} size={16} color={active() ? u().l1 : u().l2} />
              <Text
                style={txt(12.5, active() ? u().l1 : u().l2, {
                  fontWeight: active() ? '600' : '500',
                  ...ELLIPSIS,
                })}
              >
                {opt().label}
              </Text>
              <If when={Boolean(opt().dot)}>
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: u().warn }} />
              </If>
            </Tab>
          );
        }}
      </Each>
    </Tabs>
  );
}

/** Compact inline Apple Liquid Glass pill group (supports optional count badges). */
function AppleInlineSeg<T extends string>(props: {
  options: () => readonly SegmentOption<T>[];
  value: () => T;
  onChange: (next: T) => void;
  track?: 'fill' | 'fill2';
  ariaLabel?: string;
}) {
  return (
    <View
      accessibilityLabel={props.ariaLabel}
      style={{
        ...desktopGlassSegmentTrackStyle(999),
        padding: 2.5,
        gap: 2,
        ...(props.track === 'fill2' ? { backgroundColor: u().fill2 } : {}),
      }}
    >
      <Each of={props.options()} key={opt => opt.value}>
        {opt => {
          const active = computed(() => props.value() === opt().value);
          const badge = () => opt().badge ?? null;
          return (
            <Button
              testID={opt().testID}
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
                gap: 5,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={active() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
              onPress={() => props.onChange(opt().value)}
            >
              <Text
                style={txt(12, active() ? u().l1 : u().l2, {
                  fontWeight: active() ? '600' : '500',
                })}
              >
                {opt().label}
              </Text>
              <If when={Boolean(badge()) && (badge()?.count ?? 0) > 0}>
                <View
                  style={{
                    minWidth: 16,
                    height: 16,
                    paddingHorizontal: 4.5,
                    borderRadius: 999,
                    backgroundColor: badge()?.warn ? u().warnBg : u().fill2,
                    ...CENTER,
                  }}
                >
                  <Text style={txt(10, badge()?.warn ? u().warn : u().l2, { fontWeight: '600', ...TABULAR })}>
                    {String(badge()?.count ?? 0)}
                  </Text>
                </View>
              </If>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

/** Clean Apple Liquid Glass dropdown select pill (height 30, pill radius + glass popover). */
function AppleFilterSelect(props: {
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
        minWidth: 196,
        maxWidth: 276,
        maxHeight: 280,
        padding: 6,
        ...popoverTransition('top left'),
      }}
      popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
      popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
      trigger={
        <Button
          testID={props.testID}
          accessibilityLabel={props.label}
          style={{
            height: 30,
            maxWidth: 196,
            paddingLeft: 12,
            paddingRight: 9,
            borderRadius: 999,
            borderWidth: 0.5,
            borderColor: props.hasSelection() ? u().accentRing : u().tileBd,
            backgroundColor: props.hasSelection() ? u().accentBg : u().fill,
            ...ROW,
            gap: 5,
            ...DESKTOP_BTN_TRANSITION,
          }}
          hoverStyle={{ backgroundColor: props.hasSelection() ? u().accentBg : u().fill2 }}
          activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
          onPress={() => setPop('open', prev => !prev)}
        >
          <Text
            style={txt(12, props.hasSelection() ? u().accentText : u().l1, {
              fontWeight: props.hasSelection() ? '600' : '500',
              flexShrink: 1,
              ...ELLIPSIS,
            })}
          >
            {props.activeLabel()}
          </Text>
          <Icon name="arrow-down-s" size={12} color={props.hasSelection() ? u().accentText : u().l2} opacity={0.75} />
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
                  style={{
                    minHeight: 28,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 9,
                    backgroundColor: selected() ? u().accentBg : 'transparent',
                    ...ROW_BETWEEN,
                    gap: 8,
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: selected() ? u().accentBg : desktopGlassHoverFill() }}
                  onPress={() => { props.onSelect(item().value); setPop('open', false); }}
                >
                  <If when={props.testID==='desktop-usage-filter-provider' && !!item().value}><UsageBrandTile providerID={item().value} size={22} dark={isDark()} ink={u().l1} border={u().cardBd}/></If>
                  <If when={props.testID==='desktop-usage-filter-project' && !!item().value}><UsageProjectIcon directory={item().value} active={pop.open()} size={20} color={u().l2}/></If>
                  <Text style={txt(12.5, selected() ? u().accentText : u().l1, { flex: 1, fontWeight: selected() ? '600' : '400', ...ELLIPSIS })}>
                    {item().label}
                  </Text>
                  <If when={selected()}>
                    <Icon name="check" size={13} color={u().accent} />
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

/** Inline delta readout (`us-delta`, arrow + label + pct, no pill clutter). */
function DeltaLine(props: { delta: () => number | null | undefined; label: () => string }) {
  const formatted = computed(() => formatInsightsDelta(props.delta()));
  const isUp = computed(() => (props.delta() ?? 0) >= 0);
  const tone = computed(() => (isUp() ? u().good : u().l2));

  return (
    <If when={Boolean(formatted())}>
      <View style={{ ...ROW, gap: 3, marginTop: 7 }}>
        <Icon name={isUp() ? 'arrow-right-up' : 'arrow-right-down'} size={13} color={tone()} />
        <Text style={txt(12, tone(), { fontWeight: '500', ...TABULAR })}>
          {`${props.label()} ${formatted() ?? ''}`}
        </Text>
      </View>
    </If>
  );
}

function SkeletonStack(props: { height: number; twoCol?: () => boolean }) {
  const card = () => (
    <View style={appleCard({ flex: 1, height: props.height, ...CENTER })}>
      <DesktopSpinner name="loader-4" size={18} color={u().l3} />
    </View>
  );
  return (
    <View style={{ flexDirection: props.twoCol?.() ? 'row' : 'column', gap: 14 }}>
      {card()}
      {card()}
    </View>
  );
}

function EmptyCard(props: {
  icon: 'database-2' | 'pulse';
  title: string;
  description: string;
  action?: JSX.Element;
}) {
  return (
    <View style={appleCard({ paddingVertical: 56, paddingHorizontal: 24, alignItems: 'center', gap: 8 })}>
      <View style={{ width: 46, height: 46, borderRadius: 15, backgroundColor: u().fill2, ...CENTER }}>
        <Icon name={props.icon} size={20} color={u().l2} />
      </View>
      <Text style={txt(14.5, u().l1, { fontWeight: '600', marginTop: 4, textAlign: 'center' })}>{props.title}</Text>
      <Text style={txt(12, u().l2, { textAlign: 'center', maxWidth: 420 })}>{props.description}</Text>
      {props.action}
    </View>
  );
}

/**
 * Apple-style bar plot aligned 1:1 with Web `UsageMotion.tsx` (`UsageBarPlot`).
 * Refined narrow bars (`min(56%, 20px)`), right Y-axis labels, interactive legend
 * above the plot, synchronized hover/solo across charts, and dark Apple tooltips.
 */
function AppleBarPlot(props: {
  buckets: () => UsageAnalyticsBucket[];
  series: () => UsageAnalyticsSeriesItem[];
  groupBy: () => UsageAnalyticsGroupBy;
  modelProviders: () => ReadonlyMap<string, string>;
  metric: 'cost' | 'sessions';
  formatValue: (val: number) => string;
  describeBucket: (bucket: UsageAnalyticsBucket) => string;
  emptyLabel: string;
  currentSuffix: string;
  soloKey: () => string | null;
  onSoloChange: (key: string | null) => void;
  hoveredKey: () => string | null;
  onHoveredChange: (key: string | null) => void;
  activeIndex: () => number | null;
  onActiveIndexChange: (idx: number | null) => void;
  reveal: () => number;
}) {
  const PLOT_H = 118;
  const AXIS_W = 44;
  const [plotWidth, setPlotWidth] = createStore({ width: 520 });

  const isGrouped = computed(() => {
    const ser = props.series();
    return ser.length > 0 && !(ser.length === 1 && ser[0]?.key === 'total');
  });

  const solo = computed(() => {
    if (!isGrouped()) return null;
    const key = props.soloKey();
    return key && props.series().some(s => s.key === key) ? key : null;
  });

  const legend = computed(() => {
    if (!isGrouped()) return [];
    const buckets = props.buckets();
    const dim = props.groupBy();
    const providers = props.modelProviders();
    let grand = 0;
    const totals = props.series().map((s) => {
      let sum = 0;
      for (const b of buckets) sum += readSeriesValue(b, s.key, props.metric);
      grand += sum;
      return {
        key: s.key,
        label: s.label,
        color: seriesColor({
          key: s.key,
          label: s.label,
          providerId: dim === 'model' ? providers.get(s.key) : undefined,
          dimension: dim,
        }),
        total: sum,
      };
    });
    return totals.map(item => ({
      ...item,
      share: grand > 0 ? item.total / grand : 0,
    }));
  });

  const valueOf = (bucket: UsageAnalyticsBucket): number =>
    solo() ? readSeriesValue(bucket, solo()!, props.metric) : readBucketValue(bucket, props.metric);

  const maxVal = computed(() => {
    let m = 0;
    for (const b of props.buckets()) {
      const v = valueOf(b);
      if (v > m) m = v;
    }
    return m;
  });

  const hasData = computed(() => props.buckets().length > 0 && maxVal() > 0);
  const scaleMax = computed(() => Math.max(1e-6, maxVal() * 1.12));
  const lastIndex = computed(() => props.buckets().length - 1);

  const inspected = computed(() => {
    const idx = props.activeIndex();
    const list = props.buckets();
    return idx !== null && idx >= 0 && idx < list.length ? list[idx]! : null;
  });

  const tooltipAlign = computed<'left' | 'center' | 'right'>(() => {
    const idx = props.activeIndex();
    const n = props.buckets().length;
    if (idx === null || n <= 1) return 'center';
    const ratio = (idx + 0.5) / n;
    if (ratio < 0.28) return 'left';
    if (ratio > 0.72) return 'right';
    return 'center';
  });

  const xAxisTicks = computed(() => {
    const list = props.buckets();
    const n = list.length;
    if (n === 0) return [];
    const step = n <= 8 ? 1 : n <= 16 ? 2 : n <= 24 ? 4 : 6;
    return list.map((b, idx) => ({
      ts: b.ts,
      idx,
      show: idx === 0 || idx === n - 1 || idx % step === 0,
      label: b.label,
      isNow: idx === n - 1,
    }));
  });

  const barsSvg = computed(() => {
    const list = props.buckets();
    const n = list.length;
    if (n === 0 || maxVal() <= 0) return '';
    const w = Math.max(160, plotWidth.width());
    const h = PLOT_H;
    const sMax = scaleMax();
    const slotGap = 2;
    const slotW = (w - slotGap * (n - 1)) / n;
    const barW = Math.max(4, Math.min(20, slotW * 0.56));
    const activeIdx = props.activeIndex();
    const hoveredSeries = props.hoveredKey();
    const grouped = isGrouped();
    const activeSolo = solo();
    const items = legend();
    const pal = u();

    let defs = '';
    if (!grouped) {
      defs += `<linearGradient id="nowGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${pal.accent2}"/><stop offset="100%" stop-color="${pal.accent}"/></linearGradient>`;
    }

    let shapes = '';
    for (let i = 0; i < n; i++) {
      const bucket = list[i]!;
      const slotX = i * (slotW + slotGap);
      const isSelected = activeIdx === i;
      const isNow = i === n - 1;

      if (isSelected) {
        shapes += `<rect x="${slotX.toFixed(2)}" y="0" width="${slotW.toFixed(2)}" height="${h}" rx="5" fill="${pal.fill}"/>`;
      }

      const totalVal = valueOf(bucket);
      if (totalVal <= 0) continue;

      const barH = Math.max(4, Math.round((totalVal / sMax) * h));
      const topY = h - barH;
      const barX = slotX + (slotW - barW) / 2;
      const bx = barX.toFixed(2);
      const bw = barW.toFixed(2);
      const rTop = Math.min(4, barW / 2, barH / 2);
      const rBot = Math.min(1.5, barW / 2, barH / 2);

      if (!grouped) {
        const fill = isNow ? 'url(#nowGrad)' : isSelected ? pal.barHover : pal.barMuted;
        shapes += `<path d="M${bx},${(topY + rTop).toFixed(2)} Q${bx},${topY.toFixed(2)} ${(barX + rTop).toFixed(2)},${topY.toFixed(2)} L${(barX + barW - rTop).toFixed(2)},${topY.toFixed(2)} Q${(barX + barW).toFixed(2)},${topY.toFixed(2)} ${(barX + barW).toFixed(2)},${(topY + rTop).toFixed(2)} L${(barX + barW).toFixed(2)},${(h - rBot).toFixed(2)} Q${(barX + barW).toFixed(2)},${h} ${(barX + barW - rBot).toFixed(2)},${h} L${(barX + rBot).toFixed(2)},${h} Q${bx},${h} ${bx},${(h - rBot).toFixed(2)} Z" fill="${fill}"/>`;
      } else {
        const activeItems = items
          .filter(it => !activeSolo || it.key === activeSolo)
          .map(it => ({ key: it.key, color: it.color, val: readSeriesValue(bucket, it.key, props.metric) }))
          .filter(it => it.val > 0);
        if (activeItems.length === 0) continue;

        const clipId = `bc${i}`;
        defs += `<clipPath id="${clipId}"><path d="M${bx},${(topY + rTop).toFixed(2)} Q${bx},${topY.toFixed(2)} ${(barX + rTop).toFixed(2)},${topY.toFixed(2)} L${(barX + barW - rTop).toFixed(2)},${topY.toFixed(2)} Q${(barX + barW).toFixed(2)},${topY.toFixed(2)} ${(barX + barW).toFixed(2)},${(topY + rTop).toFixed(2)} L${(barX + barW).toFixed(2)},${(h - rBot).toFixed(2)} Q${(barX + barW).toFixed(2)},${h} ${(barX + barW - rBot).toFixed(2)},${h} L${(barX + rBot).toFixed(2)},${h} Q${bx},${h} ${bx},${(h - rBot).toFixed(2)} Z"/></clipPath>`;

        const segGap = activeItems.length > 1 ? 1.5 : 0;
        const usableH = Math.max(2, barH - segGap * (activeItems.length - 1));
        const denom = activeSolo ? activeItems[0]!.val : readBucketValue(bucket, props.metric) || 1;
        let curY = h;
        let segRects = '';
        for (let k = 0; k < activeItems.length; k++) {
          const seg = activeItems[k]!;
          const isLast = k === activeItems.length - 1;
          const segH = isLast
            ? Math.max(2, curY - topY)
            : Math.max(2, (seg.val / denom) * usableH);
          const y = Math.max(topY, curY - segH);
          const op = hoveredSeries && hoveredSeries !== seg.key ? 0.16 : 1;
          segRects += `<rect x="${bx}" y="${y.toFixed(2)}" width="${bw}" height="${Math.max(1.5, curY - y).toFixed(2)}" fill="${seg.color}" fill-opacity="${op}"/>`;
          curY = Math.max(topY, y - segGap);
        }
        shapes += `<g clip-path="url(#${clipId})">${segRects}</g>`;
      }
    }

    return 'data:image/svg+xml,' + encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w.toFixed(1)}" height="${h}" viewBox="0 0 ${w.toFixed(1)} ${h}">${defs ? `<defs>${defs}</defs>` : ''}${shapes}</svg>`,
    );
  });

  function resolveIdx(x: number): number | null {
    const n = props.buckets().length;
    if (n === 0) return null;
    const w = Math.max(1, plotWidth.width());
    return Math.max(0, Math.min(n - 1, Math.floor((x / w) * n)));
  }

  return (
    <View style={{ flex: 1, flexDirection: 'column' }}>
      {/* Interactive Legend above the plot */}
      <If when={isGrouped() && legend().length > 0}>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginBottom: 8, marginRight: AXIS_W - 8 }}>
          <Each of={legend()} key={item => item.key}>
            {item => {
              const isOn = computed(() => solo() === item().key);
              const isDimmed = computed(() => Boolean(solo() && solo() !== item().key));
              return (
                <Button
                  style={{
                    height: 23,
                    paddingHorizontal: 7,
                    borderRadius: 6,
                    backgroundColor: isOn() ? u().fill2 : 'transparent',
                    opacity: isDimmed() ? 0.38 : 1,
                    ...ROW,
                    gap: 5,
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: isOn() ? u().fill2 : u().fill }}
                  onMouseEnter={() => props.onHoveredChange(item().key)}
                  onMouseLeave={() => props.onHoveredChange(null)}
                  onPress={() => props.onSoloChange(isOn() ? null : item().key)}
                >
                  <View style={{ width: 8, height: 8, borderRadius: 2.5, backgroundColor: item().color, flexShrink: 0 }} />
                  <Text style={txt(11.5, u().l1, { maxWidth: 140, ...ELLIPSIS })}>{item().label}</Text>
                  <Text style={txt(11.5, u().l1, { fontWeight: '600', ...TABULAR })}>{props.formatValue(item().total)}</Text>
                  <Text style={txt(11, u().l2, TABULAR)}>{formatInsightsShare(item().share)}</Text>
                </Button>
              );
            }}
          </Each>
        </View>
      </If>

      <If
        when={hasData()}
        else={
          <View
            style={{
              height: PLOT_H,
              marginTop: 4,
              marginRight: AXIS_W,
              borderRadius: 10,
              borderWidth: 0.5,
              borderStyle: 'dashed',
              borderColor: u().sep,
              ...CENTER,
            }}
          >
            <Text style={txt(12, u().l3)}>{props.emptyLabel}</Text>
          </View>
        }
      >
        <View onMouseLeave={() => props.onActiveIndexChange(null)}>
          <View style={{ flexDirection: 'row', alignItems: 'flex-start', marginTop: 4 }}>
            {/* Main Plot Canvas */}
            <View style={{ flex: 1, height: PLOT_H, position: 'relative' }}>
              {/* Horizontal Gridlines */}
              <View style={{ position: 'absolute', top: 0, left: 0, right: 0, height: PLOT_H, justifyContent: 'space-between', pointerEvents: 'none' }}>
                <View style={{ height: 0.5, backgroundColor: u().sep }} />
                <View style={{ height: 0.5, backgroundColor: u().sep }} />
                <View style={{ height: 0.5, backgroundColor: u().sep }} />
              </View>

              {/* Floating Apple Dark Tooltip */}
              <If when={inspected() !== null}>
                <View
                  style={{
                    position: 'absolute',
                    top: 4,
                    left: tooltipAlign() === 'left' ? 4 : tooltipAlign() === 'center' ? 16 : undefined,
                    right: tooltipAlign() === 'right' ? 4 : tooltipAlign() === 'center' ? 16 : undefined,
                    zIndex: 20,
                    alignItems: tooltipAlign() === 'left' ? 'flex-start' : tooltipAlign() === 'right' ? 'flex-end' : 'center',
                    pointerEvents: 'none',
                  }}
                >
                  <View
                    style={{
                      backgroundColor: u().tipBg,
                      borderWidth: 1,
                      borderColor: u().tipBd,
                      borderRadius: 10,
                      paddingHorizontal: 12,
                      paddingVertical: 9,
                      minWidth: 156,
                      maxWidth: 248,
                      gap: 4,
                      ...(platform.os !== 'android' ? { boxShadow: '0 6px 24px rgba(0, 0, 0, 0.33)' } : {}),
                    }}
                  >
                    <View style={{ gap: 1 }}>
                      <Text style={txt(12, u().tipFg, { fontWeight: '600' })}>
                        {`${inspected()?.label ?? ''}${props.activeIndex() === lastIndex() ? props.currentSuffix : ''}`}
                      </Text>
                      <Text style={txt(11.5, u().tipSub, TABULAR)}>
                        {inspected() ? props.describeBucket(inspected()!) : ''}
                      </Text>
                    </View>
                    <If when={isGrouped() && inspected() !== null}>
                      {() => {
                        const rows = legend()
                          .filter(it => (!solo() || it.key === solo()) && readSeriesValue(inspected()!, it.key, props.metric) > 0)
                          .slice(0, 4);
                        return (
                          <If when={rows.length > 0}>
                            <View style={{ marginTop: 3, paddingTop: 5, borderTopWidth: 1, borderTopColor: u().tipBd, gap: 3 }}>
                              <Each of={rows} key={r => r.key}>
                                {r => (
                                  <View style={{ ...ROW_BETWEEN, gap: 12 }}>
                                    <View style={{ ...ROW, gap: 5, flex: 1, minWidth: 0 }}>
                                      <View style={{ width: 7, height: 7, borderRadius: 2, backgroundColor: r().color, flexShrink: 0 }} />
                                      <Text style={txt(11.5, u().tipFg, ELLIPSIS)}>{r().label}</Text>
                                    </View>
                                    <Text style={txt(11.5, u().tipFg, { fontWeight: '600', ...TABULAR })}>
                                      {props.formatValue(readSeriesValue(inspected()!, r().key, props.metric))}
                                    </Text>
                                  </View>
                                )}
                              </Each>
                            </View>
                          </If>
                        );
                      }}
                    </If>
                  </View>
                </View>
              </If>

              {/* Bar Layer */}
              <View
                style={{ width: '100%', height: PLOT_H, overflow: 'hidden' }}
                onLayout={e => {
                  const nextW = e.bounds?.size?.width;
                  if (typeof nextW === 'number' && nextW > 80) {
                    const quantized = Math.round(nextW / 12) * 12;
                    if (quantized !== untracked(plotWidth.width)) setPlotWidth('width', quantized);
                  }
                }}
                onMouseMove={e => {
                  const idx = resolveIdx(e.position.x);
                  if (idx !== null && idx !== props.activeIndex()) props.onActiveIndexChange(idx);
                }}
                onPress={e => {
                  const idx = resolveIdx(e.position.x);
                  if (idx !== null) props.onActiveIndexChange(props.activeIndex() === idx ? null : idx);
                }}
              >
                <View
                  style={{
                    width: '100%',
                    height: PLOT_H,
                    transformOrigin: 'bottom center',
                    transform: [{ scaleY: props.reveal() }],
                    transitionProperty: 'transform',
                    transitionDuration: reduceMotion() ? '10ms' : '320ms',
                    transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
                  }}
                >
                  <If when={Boolean(barsSvg())}>
                    <Image src={barsSvg()} fadeDuration={0} style={{ width: '100%', height: PLOT_H, objectFit: 'fill' }} />
                  </If>
                </View>
              </View>
            </View>

            {/* Right Y-Axis Labels */}
            <View style={{ width: AXIS_W, height: PLOT_H + 12, marginTop: -6, paddingLeft: 7, justifyContent: 'space-between' }}>
              <Text style={txt(10, u().l3, { ...TABULAR, ...ELLIPSIS })}>{props.formatValue(maxVal())}</Text>
              <Text style={txt(10, u().l3, { ...TABULAR, ...ELLIPSIS })}>{props.formatValue(maxVal() / 2)}</Text>
              <Text style={txt(10, u().l3, TABULAR)}>0</Text>
            </View>
          </View>

          {/* X-Axis Labels */}
          <View style={{ flexDirection: 'row', gap: 2, marginTop: 6, marginRight: AXIS_W, height: 14 }}>
            <Each of={xAxisTicks()} key={tick => tick.ts}>
              {tick => (
                <View style={{ flex: 1, minWidth: 0, alignItems: 'center' }}>
                  <Text
                    style={txt(10.5, tick().isNow ? u().l1 : u().l3, {
                      fontWeight: tick().isNow ? '600' : '400',
                      ...TABULAR,
                      numberOfLines: 1,
                    })}
                  >
                    {tick().show ? tick().label : ''}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </View>
      </If>
    </View>
  );
}

interface MeasureFact {
  label: string;
  value: string;
  tone?: 'default' | 'good' | 'warn';
}

/**
 * Full-width horizontal Apple Liquid Glass Measure Card (`us-card us-measure`),
 * featuring subtle NSH mobile-inspired ambient wash and optional gradient share ribbon.
 */
function AppleMeasureCard(props: {
  cardTestID: string;
  valueTestID: string;
  eyebrow: string;
  metaTag?: () => string;
  wash?: () => string | null;
  ribbon?: () => Array<{ key: string; share: number; gradient: readonly [string, string] }>;
  primaryValue: () => string;
  secondaryValue: () => string;
  delta: () => number | null | undefined;
  deltaLabel: () => string;
  facts: () => readonly MeasureFact[];
  horizontal: () => boolean;
  refreshing: () => boolean;
  chart: JSX.Element;
}) {
  return (
    <View
      testID={props.cardTestID}
      style={appleCard({
        flexDirection: props.horizontal() ? 'row' : 'column',
        gap: props.horizontal() ? 28 : 16,
        paddingTop: 20,
        paddingBottom: 18,
        paddingHorizontal: 22,
        opacity: props.refreshing() ? 0.88 : 1,
      })}
    >
      <CardWash wash={() => props.wash?.() ?? null} />

      {/* Left Lead Column */}
      <View
        style={{
          width: props.horizontal() ? 256 : '100%',
          flexShrink: 0,
          flexDirection: 'column',
          justifyContent: 'space-between',
        }}
      >
        <View>
          <View style={{ ...ROW_BETWEEN, gap: 8 }}>
            <Text style={txt(12.5, u().l2, { fontWeight: '600' })}>{props.eyebrow}</Text>
            <If when={Boolean(props.metaTag?.())}>
              <View style={{ borderRadius: 999, backgroundColor: u().fill, paddingHorizontal: 8, paddingVertical: 2 }}>
                <Text style={txt(11, u().l2, { fontWeight: '500' })}>{props.metaTag?.() ?? ''}</Text>
              </View>
            </If>
          </View>

          <View style={{ flexDirection: 'row', alignItems: 'baseline', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
            <Text
              testID={props.valueTestID}
              style={txt(38, u().l1, {
                fontWeight: '700',
                lineHeight: 40,
                letterSpacing: -1.1,
                ...TABULAR,
              })}
            >
              {props.primaryValue()}
            </Text>
            <Text style={txt(12.5, u().l2, TABULAR)}>{props.secondaryValue()}</Text>
          </View>

          <DeltaLine delta={props.delta} label={props.deltaLabel} />

          {/* Gradient Share Ribbon ported from NSH Mobile UsageInsightsPage */}
          <If when={(props.ribbon?.().length ?? 0) > 1}>
            <View
              style={{
                flexDirection: 'row',
                height: 6,
                borderRadius: 999,
                overflow: 'hidden',
                gap: 2,
                marginTop: 12,
                backgroundColor: u().fill,
              }}
            >
              <Each of={props.ribbon?.() ?? []} key={seg => seg.key}>
                {seg => (
                  <View
                    style={{
                      flex: Math.max(0.03, seg().share),
                      height: '100%',
                      borderRadius: 999,
                      backgroundImage: linear(seg().gradient, '90deg'),
                    }}
                  />
                )}
              </Each>
            </View>
          </If>
        </View>

        {/* Bottom Facts */}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 16, paddingTop: 14 }}>
          <Each of={props.facts()} key={f => f.label}>
            {fact => {
              const valColor = () => (fact().tone === 'good' ? u().good : fact().tone === 'warn' ? u().warn : u().l1);
              return (
                <View style={{ gap: 1 }}>
                  <Text style={txt(11, u().l2)}>{fact().label}</Text>
                  <Text style={txt(13.5, valColor(), { fontWeight: '600', ...TABULAR })}>{fact().value}</Text>
                </View>
              );
            }}
          </Each>
        </View>
      </View>

      {/* Right Chart Column */}
      <View style={{ flex: 1, minWidth: 0, flexDirection: 'column' }}>
        {props.chart}
      </View>
    </View>
  );
}

/**
 * Full 53-week Apple Blue Activity Heatmap (`us-heatmap-card`), aligned with Web 1:1.
 * Includes Sunday–Saturday alignment, month labels, crisp dark hover tooltip, and 5-level scale.
 */
function AppleActivityHeatmap(props: {
  cells: () => UsageAnalyticsHeatmapCell[];
  activeDays: () => number;
  currentStreakDays: () => number;
  backfilling: () => boolean;
  currency: () => UsageAnalyticsCurrency;
}) {
  const [hm, setHm] = createStore({
    hovered: null as { cell: UsageAnalyticsHeatmapCell; colIdx: number; rowIdx: number } | null,
    gridWidth: 920,
  });

  const weeks = computed(() => buildHeatmapWeeks(props.cells()));

  const monthFormatter = computed(() => new Intl.DateTimeFormat(intlLocale(), { month: 'short', timeZone: 'UTC' }));

  const monthLabels = computed(() => {
    const cols = weeks();
    const fmt = monthFormatter();
    const labels: Array<{ colIdx: number; text: string }> = [];
    let lastCol = -4;
    for (let wIdx = 0; wIdx < cols.length; wIdx++) {
      const week = cols[wIdx]!;
      const firstCell = week.find((c): c is UsageAnalyticsHeatmapCell => c !== null);
      if (!firstCell) continue;
      const month = firstCell.date.slice(0, 7);
      const prevFirst = wIdx > 0 ? cols[wIdx - 1]!.find((c): c is UsageAnalyticsHeatmapCell => c !== null) : null;
      const prevMonth = prevFirst?.date.slice(0, 7);
      if ((wIdx === 0 || month !== prevMonth) && wIdx - lastCol >= 3) {
        labels.push({ colIdx: wIdx, text: fmt.format(new Date(`${firstCell.date}T00:00:00Z`)) });
        lastCol = wIdx;
      }
    }
    return labels;
  });

  const gridMetrics = computed(() => {
    const numCols = Math.max(1, weeks().length);
    const gap = 4;
    const availW = Math.max(520, hm.gridWidth());
    const cell = Math.max(8, Math.min(16, (availW - gap * (numCols - 1)) / numCols));
    return { numCols, gap, cell, totalW: numCols * cell + (numCols - 1) * gap, totalH: 7 * cell + 6 * gap };
  });

  const heatmapSvg = computed(() => {
    const cols = weeks();
    const { gap, cell, totalW, totalH } = gridMetrics();
    const activeDate = hm.hovered()?.cell.date ?? null;
    const pal = u();
    const cStr = cell.toFixed(2);
    const rx = Math.min(3, cell * 0.25).toFixed(2);
    let rects = '';
    for (let colIdx = 0; colIdx < cols.length; colIdx++) {
      const col = cols[colIdx]!;
      const x = (colIdx * (cell + gap)).toFixed(2);
      for (let rowIdx = 0; rowIdx < col.length; rowIdx++) {
        const item = col[rowIdx];
        if (!item) continue;
        const y = (rowIdx * (cell + gap)).toFixed(2);
        const stroke = activeDate === item.date ? ` stroke="${pal.hmRing}" stroke-width="1.5"` : '';
        rects += `<rect x="${x}" y="${y}" width="${cStr}" height="${cStr}" rx="${rx}" fill="${pal.hm[item.level]}"${stroke}/>`;
      }
    }
    return 'data:image/svg+xml,' + encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW.toFixed(1)}" height="${totalH.toFixed(1)}" viewBox="0 0 ${totalW.toFixed(1)} ${totalH.toFixed(1)}">${rects}</svg>`,
    );
  });

  function handlePointerMove(x: number, y: number) {
    const cols = weeks();
    if (cols.length === 0) return;
    const { gap, cell } = gridMetrics();
    const hit = resolveHeatmapGridCell(x, y, cell, gap, cols.length, 7, false);
    const cellData = hit ? cols[hit.column]?.[hit.row] ?? null : null;
    if (!cellData || !hit) {
      if (hm.hovered() !== null) setHm('hovered', null);
      return;
    }
    if (hm.hovered()?.cell.date !== cellData.date) {
      setHm('hovered', { cell: cellData, colIdx: hit.column, rowIdx: hit.row });
    }
  }

  const tooltipAlign = computed<'left' | 'center' | 'right'>(() => {
    const h = hm.hovered();
    const n = weeks().length;
    if (!h || n <= 1) return 'center';
    const ratio = (h.colIdx + 0.5) / n;
    if (ratio < 0.22) return 'left';
    if (ratio > 0.78) return 'right';
    return 'center';
  });

  const statChip = (label: string, value: () => string) => (
    <View style={{ ...ROW, gap: 5, height: 26, paddingHorizontal: 10, borderRadius: 999, backgroundColor: u().fill }}>
      <Text style={txt(12, u().l2)}>{label}</Text>
      <Text style={txt(12, u().l1, { fontWeight: '600', ...TABULAR })}>{value()}</Text>
    </View>
  );

  return (
    <View testID="desktop-usage-heatmap-card" style={appleCard({ paddingTop: 22, paddingBottom: 18, paddingHorizontal: 24, gap: 16 })}>
      <CardWash wash={() => u().heatWash} />

      {/* Header */}
      <View style={{ ...ROW_BETWEEN, flexWrap: 'wrap', gap: 12 }}>
        <View style={{ ...ROW, gap: 10 }}>
          <View
            style={{
              width: 30,
              height: 30,
              borderRadius: 9,
              backgroundImage: linear(u().gradients[0]!, '145deg'),
              ...CENTER,
            }}
          >
            <Icon name="fire" size={15} color="#ffffff" />
          </View>
          <Text style={txt(16, u().l1, { fontWeight: '700' })}>{t('usageInsights.heatmap.title')}</Text>
        </View>
        <View style={{ ...ROW_WRAP, gap: 6 }}>
          {statChip(t('usageInsights.heatmap.activeDays'), () => String(props.activeDays()))}
          {statChip(t('usageInsights.heatmap.currentStreak'), () => `${props.currentStreakDays()}d`)}
          <If when={props.backfilling()}>
            <View style={{ ...ROW, gap: 5, height: 26, paddingHorizontal: 10, borderRadius: 999, backgroundColor: u().accentBg }}>
              <DesktopSpinner name="refresh" size={11} color={u().accentText} />
              <Text style={txt(12, u().accentText, { fontWeight: '500' })}>{t('usageInsights.status.backfilling')}</Text>
            </View>
          </If>
        </View>
      </View>

      {/* Grid + Floating Tooltip + Month Labels */}
      <View style={{ position: 'relative' }} onMouseLeave={() => setHm('hovered', null)}>
        <If when={hm.hovered() !== null}>
          <View
            style={{
              position: 'absolute',
              top: -6,
              left: tooltipAlign() === 'left' ? 4 : tooltipAlign() === 'center' ? 16 : undefined,
              right: tooltipAlign() === 'right' ? 4 : tooltipAlign() === 'center' ? 16 : undefined,
              zIndex: 20,
              alignItems: tooltipAlign() === 'left' ? 'flex-start' : tooltipAlign() === 'right' ? 'flex-end' : 'center',
              pointerEvents: 'none',
            }}
          >
            <View
              style={{
                backgroundColor: u().tipBg,
                borderWidth: 1,
                borderColor: u().tipBd,
                borderRadius: 10,
                paddingHorizontal: 14,
                paddingVertical: 10,
                gap: 3,
                ...(platform.os !== 'android' ? { boxShadow: '0 6px 24px rgba(0, 0, 0, 0.33)' } : {}),
              }}
            >
              <Text style={txt(12, u().tipSub, TABULAR)}>{hm.hovered()?.cell.date ?? ''}</Text>
              <Text style={txt(13, u().tipFg, { fontWeight: '600', ...TABULAR })}>
                {formatInsightsCurrency(hm.hovered()?.cell.costUsd ?? 0, props.currency())}
              </Text>
              <Text style={txt(11.5, u().tipSub, TABULAR)}>
                {`${formatInsightsCompact(hm.hovered()?.cell.totalTokens ?? 0)} ${t('usageInsights.units.tokens')} · ${formatInt(hm.hovered()?.cell.sessions ?? 0)} ${t('usageInsights.units.sessions')}`}
              </Text>
            </View>
          </View>
        </If>

        <View
          style={{ width: '100%' }}
          onLayout={e => {
            const nextW = e.bounds?.size?.width;
            if (typeof nextW === 'number' && nextW > 100) {
              const quantized = Math.round(nextW / 16) * 16;
              if (quantized !== untracked(hm.gridWidth)) setHm('gridWidth', quantized);
            }
          }}
          onMouseMove={e => handlePointerMove(e.position.x, e.position.y)}
        >
          <If when={weeks().length > 0}>
            <Image src={heatmapSvg()} fadeDuration={0} style={{ width: gridMetrics().totalW, height: gridMetrics().totalH, objectFit: 'contain' }} />
          </If>
        </View>

        {/* Month Labels Row */}
        <If when={monthLabels().length > 0}>
          <View style={{ position: 'relative', height: 18, marginTop: 4, width: gridMetrics().totalW }}>
            <Each of={monthLabels()} key={m => `${m.colIdx}:${m.text}`}>
              {m => (
                <Text
                  style={{
                    position: 'absolute',
                    left: m().colIdx * (gridMetrics().cell + gridMetrics().gap),
                    top: 0,
                    ...txt(11, u().l3, { numberOfLines: 1 }),
                  }}
                >
                  {m().text}
                </Text>
              )}
            </Each>
          </View>
        </If>
      </View>

      {/* Footer */}
      <View style={{ ...ROW_BETWEEN, flexWrap: 'wrap', gap: 12 }}>
        <Text style={txt(11, u().l3)}>{t('usageInsights.heatmap.hoverHint')}</Text>
        <View style={{ ...ROW, gap: 5 }}>
          <Text style={txt(11, u().l3)}>{t('usageInsights.heatmap.less')}</Text>
          <Each of={HEATMAP_LEGEND_LEVELS} key={lvl => lvl}>
            {lvl => <View style={{ width: 11, height: 11, borderRadius: 3, backgroundColor: u().hm[lvl()] }} />}
          </Each>
          <Text style={txt(11, u().l3)}>{t('usageInsights.heatmap.more')}</Text>
        </View>
      </View>
    </View>
  );
}

export function DesktopUsageView(props: { catalog: import('./desktop-swarm-controller').DesktopSwarmCatalogController }) {
  const { desktopCurrentDirectory, desktopOpenSettings, desktopState, desktopOpenSession } = useDesktopWindowActions();
  const lane = createScopeLane({ requireLifecycleActive: false });
  const pageActive = createActive();
  const initialOp = lane.lane();
  const hostKey = usageHostCacheKeyFromLane(lane.identityKey);
  const quotaCache = createHostUsageQuotaCache(hostKey);

  void loadUsageCurrencyPreference();

  const owner = createUsageInsightsController({
    send: initialOp?.request ?? (() => { throw new Error('Runtime changed'); }),
    current: initialOp?.current ?? (() => false),
    directory: desktopCurrentDirectory(app.projects()) || undefined,
    identityKey: hostKey ?? undefined,
    defaultCurrency: untracked(usageDisplayCurrency),
    cache: {
      readAnalytics: k => readCachedUsageAnalytics(hostKey, k),
      writeAnalytics: (k, d) => writeCachedUsageAnalytics(hostKey, k, d),
      readQuota: () => readCachedUsageQuota(hostKey),
      writeQuota: q => writeCachedUsageQuota(hostKey, q),
      quota: quotaCache,
    },
  });

  const s = owner.store;
  void loadUsageInsightsCache(hostKey).then(() => owner.seedFromCache());
  effect(() => {
    const next = usageDisplayCurrency();
    untracked(() => owner.setCurrency(next));
  });

  if (rememberedDesktopUsageTab !== owner.state().segment) owner.setSegment(rememberedDesktopUsageTab);

  const [ui, setUi] = createStore({
    manualRefreshing: false,
    toastVisible: false,
    toastKind: 'success' as 'success' | 'error',
    toastText: '',
    reveal: reduceMotion() ? 1 : 0.08,
    soloKey: null as string | null,
    hoveredKey: null as string | null,
    activeIndex: null as number | null,
  });
  const breakdownOpen = signal(false);
  const orderScroll = createUsageOrderScroll(), { dragging } = orderScroll;
  const revealTimer = createTimeout();
  const toastTimer = createTimeout();
  let scroll!: ScrollRef;

  function showToast(kind: 'success' | 'error', message: string) {
    toastTimer.clear();
    setUi({ toastVisible: true, toastKind: kind, toastText: message });
    toastTimer.schedule(() => setUi('toastVisible', false), REFRESH_TOAST_MS);
  }

  function triggerReveal() {
    revealTimer.clear();
    if (reduceMotion()) { setUi('reveal', 1); return; }
    setUi('reveal', 0.12);
    revealTimer.schedule(() => setUi('reveal', 1), 30);
  }

  const unsubLane = lane.onLane(operation => owner.replaceLane(operation));
  effect(() => {
    const visible = pageActive() && lane.current();
    untracked(() => owner.setActive(visible));
    if (visible) triggerReveal();
  });

  const refreshSpin = signal(0);
  const memoryRefreshTick = signal(0);
  const hasMemory = computed(() => Boolean(props.catalog?.authenticated() && lane.lane()));

  effect(() => {
    if (!hasMemory() && s.segment() === 'memory') {
      untracked(() => switchSegment('overview'));
    }
  });

  async function handleRefresh() {
    refreshSpin.set(refreshSpin() + 1);
    if (s.segment() === 'memory') {
      memoryRefreshTick.set(memoryRefreshTick() + 1);
      return;
    }
    if (ui.manualRefreshing()) return;
    setUi('manualRefreshing', true);
    setUi('toastVisible', false);
    toastTimer.clear();
    triggerReveal();
    try {
      await owner.refreshAll();
      const { usage: curUsage } = owner.state();
      const quotaFailed =
        s.segment() === 'limits' &&
        (curUsage.settingsFailed || Boolean(curUsage.errors.magpie));
      showToast(
        quotaFailed ? 'error' : 'success',
        t(quotaFailed ? 'settings.usage.page.state.refreshFailedTitle' : 'usageInsights.status.refreshed'),
      );
    } finally {
      setUi('manualRefreshing', false);
    }
  }

  async function handleRefreshMagpieItem(target: MagpieRefreshTarget) {
    const ok = await owner.refreshMagpieItem(target);
    if (!ok) {
      showToast('error', t('settings.usage.page.state.refreshFailedTitle'));
    }
  }

  function switchSegment(next: UsageInsightsSegment) {
    rememberedDesktopUsageTab = next;
    owner.setSegment(next);
    scroll?.scrollTo?.({ y: 0, animated: false });
    triggerReveal();
  }

  // Electron-aligned keyboard shortcuts (1/2/3/4 range, u/l tab, r refresh)
  const setRangeAndReveal = (r: UsageAnalyticsRange) => {
    setUi('activeIndex', null);
    owner.setRange(r);
    triggerReveal();
  };
  effect(() => {
    if (desktopState.activeMainTab() !== 'usage' || !desktopWindowAcceptsKeys()) return;
    cleanup(keymap.bind({
      '1': () => setRangeAndReveal('24h'),
      '2': () => setRangeAndReveal('7d'),
      '3': () => setRangeAndReveal('30d'),
      '4': () => setRangeAndReveal('90d'),
      u: () => switchSegment('overview'),
      l: () => switchSegment('limits'),
      m: () => { if (hasMemory()) switchSegment('memory'); },
      r: () => { void handleRefresh(); },
    }, { when: 'notEditing' }));
  });
  cleanup(() => { unsubLane(); owner.dispose(); });

  const rankedCards = s.quotaCards;
  const lowQuotaCount = computed(() => rankedCards().filter(card => card.hasLowQuota).length);
  const magpieCount = computed(() => rankedCards().filter(card => card.isMagpie).length);
  const visibleQuotaCards = computed(() =>
    s.limitsFilter() === 'low'
      ? rankedCards().filter(c => c.hasLowQuota)
      : s.limitsFilter() === 'magpie'
        ? rankedCards().filter(c => c.isMagpie)
        : rankedCards(),
  );
  const quotaRefreshError = computed(() => {
    const usage = s.usage();
    return usage.settingsFailed || Boolean(usage.errors.magpie);
  });

  const contentWidth = computed(() => Math.max(480, (windowSize().width || 1280) - (desktopState.sidebarOpen() ? desktopState.sidebarWidth() : 0)));
  const limitsCardWidth = computed(() => Math.min(1080, Math.max(420, contentWidth() - 52)));
  const isHorizontalMeasure = computed(() => contentWidth() >= 760);

  const isRefreshing = computed(() => ui.manualRefreshing() || s.analyticsRefreshing() || s.analyticsLoading() || s.usage().refreshing);

  const tabOptions = computed((): readonly SegmentOption<UsageInsightsSegment>[] => [
    { value: 'overview', label: t('usageInsights.tabs.overview'), testID: 'desktop-usage-tab-overview' },
    { value: 'limits', label: t('usageInsights.tabs.limits'), dot: s.hasUnreadLowQuota(), testID: 'desktop-usage-tab-limits' },
    ...(hasMemory()
      ? [{ value: 'memory' as const, label: t('insights.memory.title'), testID: 'desktop-usage-tab-memory' }]
      : []),
  ]);
  const rangeOptions = computed((): readonly SegmentOption<UsageAnalyticsRange>[] => [
    { value: '24h', label: t('usageInsights.range.24h'), testID: 'desktop-usage-range-24h' },
    { value: '7d', label: t('usageInsights.range.7d'), testID: 'desktop-usage-range-7d' },
    { value: '30d', label: t('usageInsights.range.30d'), testID: 'desktop-usage-range-30d' },
    { value: '90d', label: t('usageInsights.range.90d'), testID: 'desktop-usage-range-90d' },
  ]);
  const groupByOptions = computed((): readonly SegmentOption<UsageAnalyticsGroupBy>[] => [
    { value: 'total', label: t('usageInsights.groupBy.total'), testID: 'desktop-usage-groupby-total' },
    { value: 'provider', label: t('usageInsights.groupBy.provider'), testID: 'desktop-usage-groupby-provider' },
    { value: 'model', label: t('usageInsights.groupBy.model'), testID: 'desktop-usage-groupby-model' },
    { value: 'project', label: t('usageInsights.groupBy.project'), testID: 'desktop-usage-groupby-project' },
  ]);
  const limitsFilterOptions = computed((): readonly SegmentOption<UsageLimitsFilter>[] => [
    {
      value: 'all',
      label: t('usageInsights.limits.filterAll'),
      badge: { count: rankedCards().length },
      testID: 'desktop-usage-limits-filter-all',
    },
    {
      value: 'low',
      label: t('usageInsights.limits.filterLow', { percent: lowQuotaPercent(s.usage().settings?.usageLowQuotaPercent) }),
      badge: { count: lowQuotaCount(), warn: true },
      testID: 'desktop-usage-limits-filter-low',
    },
    ...(magpieCount() > 0
      ? [
          {
            value: 'magpie' as const,
            label: 'Magpie',
            badge: { count: magpieCount() },
            testID: 'desktop-usage-limits-filter-magpie',
          },
        ]
      : []),
  ]);
  const limitsModeOptions = computed((): readonly SegmentOption<'remaining' | 'usage'>[] => [
    { value: 'remaining', label: t('usageInsights.limits.modeRemaining'), testID: 'desktop-usage-limits-mode-remaining' },
    { value: 'usage', label: t('usageInsights.limits.modeUsed'), testID: 'desktop-usage-limits-mode-usage' },
  ]);

  const providerFilterItems = computed(() => [
    { value: '', label: t('usageInsights.filters.allProviders') },
    ...(s.analytics()?.availableFilters.providers ?? []).map(i => ({ value: i.id, label: i.label })),
  ]);
  const projectFilterItems = computed(() => [
    { value: '', label: t('usageInsights.filters.allProjects') },
    ...(s.analytics()?.availableFilters.projects ?? []).map(i => ({ value: i.dir, label: i.label })),
  ]);
  const activeProviderLabel = computed(() =>
    !s.provider() ? t('usageInsights.filters.allProviders') : s.analytics()?.availableFilters.providers.find(i => i.id === s.provider())?.label ?? s.provider()!,
  );
  const activeProjectLabel = computed(() =>
    !s.project() ? t('usageInsights.filters.allProjects') : s.analytics()?.availableFilters.projects.find(i => i.dir === s.project())?.label ?? s.project()!,
  );
  const hasActiveFilters = computed(() => Boolean(s.provider() || s.model() || s.project()));

  const formatCost = (v: number) => formatInsightsCurrency(v, s.currency());
  const deltaLabel = () => t('usageInsights.delta.vsPreviousShort');

  const modelProviders = computed(() => buildModelProviderIndex(s.analytics()?.models));
  const seriesGroupBy = computed<UsageAnalyticsGroupBy>(() => s.analytics()?.meta.groupBy ?? s.groupBy());

  const spendRibbon = computed(() => {
    const data = s.analytics();
    const dim = seriesGroupBy();
    if (!data || dim === 'total') return [];
    const providers = modelProviders();
    return summarizeSeriesShares(data.buckets, data.series).map((item) => ({
      key: item.key,
      share: item.share,
      gradient: seriesGradient({
        key: item.key,
        label: item.label,
        providerId: dim === 'model' ? providers.get(item.key) : undefined,
        dimension: dim,
      }),
    }));
  });

  const spendFacts = computed((): readonly MeasureFact[] => {
    const sum = s.analytics()?.summary;
    if (!sum) return [];
    return [
      { label: t('usageInsights.tokens.input'), value: formatInsightsCompact(sum.inputTokens) },
      { label: t('usageInsights.tokens.output'), value: formatInsightsCompact(sum.outputTokens) },
      { label: t('usageInsights.tokens.reasoning'), value: formatInsightsCompact(sum.reasoningTokens) },
      { label: t('usageInsights.tokens.cacheHit'), value: `${(sum.cacheHitRate * 100).toFixed(1)}%`, tone: 'good' },
    ];
  });

  const activityFacts = computed((): readonly MeasureFact[] => {
    const sum = s.analytics()?.summary;
    if (!sum) return [];
    return [
      { label: t('usageInsights.metrics.avgTurnsPerSession'), value: sum.sessions > 0 ? (sum.turns / sum.sessions).toFixed(1) : '0' },
      { label: t('usageInsights.metrics.errors'), value: formatInt(sum.errors), tone: sum.errors > 0 ? 'warn' : 'default' },
      { label: t('usageInsights.heatmap.activeDays'), value: formatInt(sum.activeDays) },
      { label: t('usageInsights.heatmap.currentStreak'), value: `${sum.currentStreakDays}d` },
    ];
  });

  const describeCostBucket = (bucket: UsageAnalyticsBucket) =>
    `${formatCost(bucket.totalCostUsd)} · ${t('usageInsights.units.tokens')} ${formatInsightsCompact(bucket.totalTokens)}`;
  const describeSessionBucket = (bucket: UsageAnalyticsBucket) =>
    `${formatInt(bucket.sessions)} ${t('usageInsights.units.sessions')} · ${formatInt(bucket.turns)} ${t('usageInsights.units.turns')}`;

  return (
    <View testID="desktop-usage-view" style={{ flex: 1, position: 'relative', flexDirection: 'column', overflow: 'hidden' }}>
      {/* Floating Apple macOS 26 Liquid Glass Header */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          paddingTop: 18,
          paddingBottom: 14,
          paddingLeft: desktopState.sidebarOpen() ? 26 : desktopLeftControlsClearance() + 14,
          paddingRight: 26 + titleBarRightInset(),
          ...ROW_BETWEEN,
          flexWrap: 'wrap',
          gap: 16,
          zIndex: 10,
        }}
      >
        <View desktop={{ windowDrag: false }} style={{ minWidth: 0 }}>
          <Text style={txt(24, u().l1, { fontWeight: '700', letterSpacing: -0.48, lineHeight: 28, ...ELLIPSIS })}>
            {t('usageInsights.title')}
          </Text>
        </View>

        <View desktop={{ windowDrag: false }} style={{ ...ROW, gap: 10 }}>
          <AppleMacSegmentedControl<UsageInsightsSegment>
            options={tabOptions}
            value={s.segment}
            onChange={switchSegment}
            ariaLabel={t('usageInsights.tabs.ariaLabel')}
          />

          {/* Grouped Floating Liquid Glass Action Capsule */}
          <View
            style={{
              ...desktopGlassToolbarCapsuleStyle(999),
              height: 36,
              padding: 3,
              ...ROW,
              gap: 2,
            }}
          >
            <Button
              testID="desktop-usage-refresh"
              tooltip={t('usageInsights.actions.refresh')}
              accessibilityLabel={t('usageInsights.actions.refresh')}
              style={{ width: 30, height: 30, borderRadius: 999, backgroundColor: 'transparent', ...CENTER, ...DESKTOP_BTN_TRANSITION }}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => { void handleRefresh(); }}
            >
              <DesktopSpringRefreshIcon
                size={15}
                color={isRefreshing() ? u().l1 : u().l2}
                spinning={isRefreshing}
                spinTrigger={refreshSpin}
              />
            </Button>

            <Button
              testID="desktop-usage-settings"
              tooltip={t(s.segment() === 'memory' ? 'settings.memory.onboarding.openSettings' : 'usageInsights.actions.settings')}
              accessibilityLabel={t(s.segment() === 'memory' ? 'settings.memory.onboarding.openSettings' : 'usageInsights.actions.settings')}
              style={{ width: 30, height: 30, borderRadius: 999, backgroundColor: 'transparent', ...CENTER, ...DESKTOP_BTN_TRANSITION }}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => desktopOpenSettings({ page: s.segment() === 'memory' ? 'memory' : 'usage' })}
            >
              <Icon name="settings-3" size={15} color={u().l2} />
            </Button>
          </View>

        </View>
      </View>

      {/* Floating Liquid Glass Refresh / Error Toast */}
      <If when={ui.toastVisible()}>
        <View
          style={{
            position: 'absolute',
            top: 16,
            left: 0,
            right: 0,
            alignItems: 'center',
            zIndex: 30,
            pointerEvents: 'none',
          }}
        >
          <View
            testID="desktop-usage-toast"
            style={{
              ...desktopGlassPillStyle(999),
              height: 32,
              paddingHorizontal: 14,
              ...ROW,
              gap: 7,
            }}
          >
            <Icon
              name={ui.toastKind() === 'error' ? 'error-warning' : 'check'}
              size={14}
              color={ui.toastKind() === 'error' ? u().crit : u().good}
            />
            <Text style={txt(12, ui.toastKind() === 'error' ? u().crit : u().l1, { fontWeight: '600' })}>
              {ui.toastText() || t('usageInsights.status.refreshed')}
            </Text>
          </View>
        </View>
      </If>

      {/* Main Body: dedicated Master-Detail stage for Memory, scrollable canvas for Overview & Limits */}
      <If when={s.segment() === 'memory' && hasMemory()}>
        <View
          testID="desktop-usage-memory-panel"
          style={{ flex: 1, minHeight: 0, paddingHorizontal: 26, paddingTop: 4, alignItems: 'center' }}
        >
          <View style={{ flex: 1, minHeight: 0, width: '100%', maxWidth: 1180 }}>
            <Each of={props.catalog?.authenticated() && lane.lane() ? [props.catalog.accountScopeKey()] : []} key={id => id}>
              {id => (
                <DesktopMemory
                  catalog={props.catalog}
                  account={id()}
                  send={lane.lane()!.request}
                  active={pageActive() && lane.current() && s.segment() === 'memory'}
                  width={Math.min(1180, Math.max(420, contentWidth() - 52))}
                  refreshTrigger={memoryRefreshTick}
                  onOpen={desktopOpenSession}
                  onOpenSettings={() => desktopOpenSettings({ page: 'memory' })}
                  onOpenProviders={() => desktopOpenSettings({ page: 'providers' })}
                />
              )}
            </Each>
          </View>
        </View>
      </If>

      <If when={s.segment() !== 'memory'}>
      <Scroll
        scrollable={!dragging()}
        ref={r => { scroll = r; orderScroll.ref(r); }}
        onScroll={orderScroll.onScroll} scrollEventThrottle={16}
        testID="desktop-usage-scroll"
        style={{ flex: 1 }}
        contentStyle={{ paddingHorizontal: 26, paddingTop: 4, paddingBottom: 36, alignItems: 'center' }}
      >
        <View style={{ width: '100%', maxWidth: s.segment() === 'limits' ? 1080 : 1180, gap: 14 }}>
          {/* ============================================================== */}
          {/* TAB 1: USAGE ANALYTICS (用量统计)                              */}
          {/* ============================================================== */}
          <If when={s.segment() === 'overview'}>
            <View testID="desktop-usage-overview-panel" style={{ gap: 14 }}>
              {/* Controls Strip directly on canvas (`us-controls`, NO card box) */}
              <View style={{ ...ROW_BETWEEN, flexWrap: 'wrap', gap: 10 }}>
                <View style={{ ...ROW_WRAP, gap: 7 }}>
                  <AppleInlineSeg<UsageAnalyticsRange>
                    options={rangeOptions}
                    value={s.range}
                    onChange={setRangeAndReveal}
                    ariaLabel={t('usageInsights.filters.range')}
                  />

                  <AppleFilterSelect
                    testID="desktop-usage-filter-provider"
                    label={t('usageInsights.filters.provider')}
                    activeLabel={activeProviderLabel}
                    hasSelection={() => Boolean(s.provider())}
                    items={providerFilterItems}
                    selectedValue={() => s.provider() ?? ''}
                    onSelect={v => { setUi('soloKey', null); owner.setProvider(v || null); triggerReveal(); }}
                  />

                  <AppleFilterSelect
                    testID="desktop-usage-filter-project"
                    label={t('usageInsights.filters.project')}
                    activeLabel={activeProjectLabel}
                    hasSelection={() => Boolean(s.project())}
                    items={projectFilterItems}
                    selectedValue={() => s.project() ?? ''}
                    onSelect={v => { setUi('soloKey', null); owner.setProject(v || null); triggerReveal(); }}
                  />

                  <Button
                    testID={s.currency() === 'USD' ? 'desktop-usage-currency-cny' : 'desktop-usage-currency-usd'}
                    accessibilityLabel={t('usageInsights.filters.currency')}
                    style={{
                      height: 30,
                      paddingHorizontal: 11,
                      borderRadius: 999,
                      borderWidth: 0.5,
                      borderColor: u().tileBd,
                      backgroundColor: u().fill,
                      ...ROW,
                      gap: 5,
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: u().fill2 }}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                    onPress={() => setUsageDisplayCurrency(s.currency() === 'USD' ? 'CNY' : 'USD')}
                  >
                    <Icon name="wallet-3" size={12} color={u().l1} />
                    <Text style={txt(12, u().l1, { fontWeight: '500', ...TABULAR })}>
                      {s.currency() === 'USD' ? 'USD $' : 'CNY ¥'}
                    </Text>
                  </Button>

                  <If when={hasActiveFilters()}>
                    <Button
                      testID="desktop-usage-reset-filters"
                      style={{
                        height: 30,
                        paddingHorizontal: 11,
                        borderRadius: 999,
                        backgroundColor: u().warnBg,
                        ...ROW,
                        gap: 4,
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                      onPress={() => { setUi('soloKey', null); owner.resetFilters(); triggerReveal(); }}
                    >
                      <Icon name="close" size={12} color={u().warn} />
                      <Text style={txt(11.5, u().warn, { fontWeight: '600' })}>{t('usageInsights.filters.reset')}</Text>
                    </Button>
                  </If>
                </View>

              </View>

              {/* Active Model Filter Banner */}
              <If when={Boolean(s.model())}>
                <View style={{ ...ROW_BETWEEN, gap: 10, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 12, backgroundColor: u().accentBg }}>
                  <Text style={txt(12, u().accentText)}>{t('usageInsights.filters.modelOnly', { model: s.model() ?? '' })}</Text>
                  <Button
                    testID="desktop-usage-clear-model"
                    style={{ paddingHorizontal: 4, paddingVertical: 2 }}
                    onPress={() => { owner.setModel(null); triggerReveal(); }}
                  >
                    <Text style={txt(12, u().accentText, { fontWeight: '600', textDecorationLine: 'underline' })}>
                      {t('usageInsights.filters.reset')}
                    </Text>
                  </Button>
                </View>
              </If>

              {/* Analytics Error Banner */}
              <If when={s.analyticsError()}>
                <View role="alert" style={{ ...ROW_BETWEEN, gap: 12, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 14, backgroundColor: u().critBg }}>
                  <Text style={txt(12, u().crit, { flex: 1 })}>{t('usageInsights.error.analyticsFailed')}</Text>
                  <Button
                    style={{ height: 26, paddingHorizontal: 11, borderRadius: 999, backgroundColor: u().fill2, ...CENTER }}
                    hoverStyle={{ backgroundColor: u().fill3 }}
                    onPress={() => { void owner.fetchAnalytics(true); }}
                  >
                    <Text style={txt(12, u().l1, { fontWeight: '600' })}>{t('usageInsights.actions.retry')}</Text>
                  </Button>
                </View>
              </If>

              {/* Initial Loading Skeleton */}
              <If when={s.analyticsLoading() && !s.analytics()}>
                <SkeletonStack height={220} />
              </If>

              {/* No OpenCode DB Empty State */}
              <If when={s.analytics()?.meta.emptyReason === 'no_opencode_db'}>
                <EmptyCard
                  icon="database-2"
                  title={t('usageInsights.empty.noDbTitle')}
                  description={t('usageInsights.empty.noDbDescription')}
                />
              </If>

              {/* Main Analytics Stack */}
              <If when={Boolean(s.analytics()) && s.analytics()!.meta.emptyReason !== 'no_opencode_db'}>
                <View style={{ gap: 14 }}>
                  <UsageDashboard owner={owner} data={() => s.analytics()!} width={limitsCardWidth()} active={pageActive() && lane.current()} />
                  <Button class="flex-row items-center gap-2 self-start py-2" accessibilityState={{expanded:breakdownOpen()}} onPress={()=>breakdownOpen.set(!breakdownOpen())}>
                    <Text class="text-sm text-muted-foreground">{t('usageInsights.cards.breakdown')}</Text><Icon name={breakdownOpen()?'arrow-up-s':'arrow-down-s'} size={15}/>
                  </Button>
                  <If when={breakdownOpen()}>
                    <View class="gap-3">
                      <AppleInlineSeg<UsageAnalyticsGroupBy> options={groupByOptions} value={s.groupBy} onChange={g => { setUi({ soloKey:null, hoveredKey:null }); owner.setGroupBy(g); triggerReveal(); }} track="fill2" ariaLabel={t('usageInsights.filters.groupBy')} />
                  <AppleMeasureCard
                    cardTestID="desktop-usage-hero-spend-card"
                    valueTestID="desktop-usage-breakdown-spend"
                    eyebrow={t('usageInsights.cards.spendAndTokens')}
                    wash={() => u().heroWash}
                    ribbon={spendRibbon}
                    metaTag={() => {
                      const r = s.range();
                      return t(r === '24h' ? 'usageInsights.range.24h' : r === '7d' ? 'usageInsights.range.7d' : r === '30d' ? 'usageInsights.range.30d' : 'usageInsights.range.90d');
                    }}
                    primaryValue={() => formatCost(s.analytics()!.summary.costUsd)}
                    secondaryValue={() => `${formatInsightsCompact(s.analytics()!.summary.totalTokens)} ${t('usageInsights.units.tokens')}`}
                    delta={() => s.analytics()?.previousPeriod?.costDeltaPct}
                    deltaLabel={deltaLabel}
                    facts={spendFacts}
                    horizontal={isHorizontalMeasure}
                    refreshing={s.analyticsRefreshing}
                    chart={
                      <AppleBarPlot
                        buckets={() => s.analytics()?.buckets ?? []}
                        series={() => s.analytics()?.series ?? []}
                        groupBy={seriesGroupBy}
                        modelProviders={modelProviders}
                        metric="cost"
                        formatValue={formatCost}
                        describeBucket={describeCostBucket}
                        emptyLabel={t('usageInsights.empty.noRangeData')}
                        currentSuffix={` · ${t('usageInsights.range.current')}`}
                        soloKey={ui.soloKey}
                        onSoloChange={k => setUi('soloKey', k)}
                        hoveredKey={ui.hoveredKey}
                        onHoveredChange={k => setUi('hoveredKey', k)}
                        activeIndex={ui.activeIndex}
                        onActiveIndexChange={i => setUi('activeIndex', i)}
                        reveal={ui.reveal}
                      />
                    }
                  />

                  {/* Measure Card 2: Sessions & Turns */}
                  <AppleMeasureCard
                    cardTestID="desktop-usage-hero-activity-card"
                    valueTestID="desktop-usage-hero-activity"
                    eyebrow={t('usageInsights.cards.sessionsAndTurns')}
                    primaryValue={() => formatInt(s.analytics()!.summary.sessions)}
                    secondaryValue={() => `${t('usageInsights.units.sessions')} · ${formatInt(s.analytics()!.summary.turns)} ${t('usageInsights.units.turns')}`}
                    delta={() => s.analytics()?.previousPeriod?.sessionsDeltaPct}
                    deltaLabel={deltaLabel}
                    facts={activityFacts}
                    horizontal={isHorizontalMeasure}
                    refreshing={s.analyticsRefreshing}
                    chart={
                      <AppleBarPlot
                        buckets={() => s.analytics()?.buckets ?? []}
                        series={() => s.analytics()?.series ?? []}
                        groupBy={seriesGroupBy}
                        modelProviders={modelProviders}
                        metric="sessions"
                        formatValue={formatInt}
                        describeBucket={describeSessionBucket}
                        emptyLabel={t('usageInsights.empty.noRangeData')}
                        currentSuffix={` · ${t('usageInsights.range.current')}`}
                        soloKey={ui.soloKey}
                        onSoloChange={k => setUi('soloKey', k)}
                        hoveredKey={ui.hoveredKey}
                        onHoveredChange={k => setUi('hoveredKey', k)}
                        activeIndex={ui.activeIndex}
                        onActiveIndexChange={i => setUi('activeIndex', i)}
                        reveal={ui.reveal}
                      />
                    }
                  />
                    </View>
                  </If>
                  {/* Full 53-Week Activity Heatmap */}
                  <AppleActivityHeatmap
                    cells={() => s.analytics()?.heatmap ?? []}
                    activeDays={() => s.analytics()?.summary.activeDays ?? 0}
                    currentStreakDays={() => s.analytics()?.summary.currentStreakDays ?? 0}
                    backfilling={() => Boolean(s.analytics()?.meta.backfilling)}
                    currency={s.currency}
                  />
                </View>
              </If>
            </View>
          </If>

          {/* ============================================================== */}
          {/* TAB 2: SUBSCRIPTION LIMITS (套餐额度)                          */}
          {/* ============================================================== */}
          <If when={s.segment() === 'limits'}>
            <View testID="desktop-usage-limits-panel" style={{ gap: 14 }}>
              {/* Controls Strip directly on canvas */}
              <View style={{ ...ROW_BETWEEN, flexWrap: 'wrap', gap: 10 }}>
                <View style={{ ...ROW_WRAP, gap: 7 }}>
                  <AppleInlineSeg<UsageLimitsFilter>
                    options={limitsFilterOptions}
                    value={s.limitsFilter}
                    onChange={f => owner.setLimitsFilter(f)}
                    ariaLabel={t('usageInsights.limits.filterLabel')}
                  />
                </View>

                <AppleInlineSeg<'remaining' | 'usage'>
                  options={limitsModeOptions}
                  value={s.limitsDisplayMode}
                  onChange={m => { owner.setLimitsDisplayMode(m); triggerReveal(); }}
                  track="fill2"
                  ariaLabel={t('usageInsights.limits.modeLabel')}
                />
              </View>

              {/* Top-level Quota Refresh Error Banner */}
              <If when={quotaRefreshError()}>
                <View role="alert" style={{ ...ROW_BETWEEN, gap: 12, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 14, backgroundColor: u().critBg }}>
                  <View style={{ ...ROW, gap: 8, flex: 1, minWidth: 0 }}>
                    <Icon name="error-warning" size={14} color={u().crit} />
                    <Text style={txt(12, u().crit, { flex: 1 })}>{t('settings.usage.page.state.refreshFailedTitle')}</Text>
                  </View>
                  <Button
                    style={{ height: 26, paddingHorizontal: 11, borderRadius: 999, backgroundColor: u().fill2, ...CENTER }}
                    hoverStyle={{ backgroundColor: u().fill3 }}
                    onPress={() => { void handleRefresh(); }}
                  >
                    <Text style={txt(12, u().l1, { fontWeight: '600' })}>{t('usageInsights.actions.retry')}</Text>
                  </Button>
                </View>
              </If>

              {/* Loading Skeleton */}
              <If when={s.usage().refreshing && rankedCards().length === 0}>
                <SkeletonStack height={180} />
              </If>

              {/* Empty State: No Quotas Connected */}
              <If when={!s.usage().refreshing && rankedCards().length === 0}>
                <EmptyCard
                  icon="pulse"
                  title={t('usageInsights.limits.emptyTitle')}
                  description={t('usageInsights.limits.emptyDescription')}
                  action={
                    <Button
                      testID="desktop-usage-configure-providers"
                      style={{
                        marginTop: 6,
                        height: 32,
                        paddingHorizontal: 14,
                        borderRadius: 999,
                        backgroundColor: u().accentBg,
                        ...ROW,
                        gap: 6,
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                      onPress={() => desktopOpenSettings({ page: 'usage' })}
                    >
                      <Icon name="settings-3" size={14} color={u().accentText} />
                      <Text style={txt(12, u().accentText, { fontWeight: '600' })}>{t('usageInsights.actions.configureProviders')}</Text>
                    </Button>
                  }
                />
              </If>

              {/* Filter Empty State */}
              <If when={rankedCards().length > 0 && visibleQuotaCards().length === 0}>
                <View style={appleCard({ paddingHorizontal: 24, paddingVertical: 44, alignItems: 'center' })}>
                  <Text style={txt(12, u().l2)}>{t('usageInsights.limits.filterEmpty')}</Text>
                </View>
              </If>

              <UsageQuotaGrid orderScroll={orderScroll} owner={owner} cards={visibleQuotaCards} width={limitsCardWidth()} active={pageActive() && lane.current()} refresh={target=>{ void handleRefreshMagpieItem(target); }}/>
            </View>
          </If>
        </View>
      </Scroll>
      </If>
    </View>
  );
}
