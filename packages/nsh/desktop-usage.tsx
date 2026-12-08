import {
  cleanup,
  colorScheme,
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
import { formatCompactQuotaValueLabel } from '../ui/src/lib/quota/compactValueLabel';
import { formatTimeForLocale } from '../ui/src/lib/time-format-core';
import type { ProviderResult, UsageWindow } from '../ui/src/types/quota';
import type {
  UsageAnalyticsBucket,
  UsageAnalyticsCurrency,
  UsageAnalyticsGroupBy,
  UsageAnalyticsHeatmapCell,
  UsageAnalyticsRange,
  UsageAnalyticsSeriesItem,
} from '../ui/src/types/usageAnalytics';
import { nativeTimeFormat } from './appearance';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SOLID_ACTIVE_STYLE,
  desktopConfigureDisclosureLayout,
  DesktopSpinner,
  DesktopSpringRefreshIcon,
} from './desktop-motion';
import { desktopCurrentDirectory, desktopOpenSettings, desktopState } from './desktop-state';
import { desktopPalette } from './desktop-theme';
import { desktopLeftControlsClearance, DesktopWindowsWindowControls } from './desktop-titlebar';
import { Icon } from './Icon';
import { language, t } from './i18n';
import { createActive, createKeySet, createScopeLane, createStore, createTimeout } from './kit';
import { createUsageQuotaHelpers } from './settings-usage-quota';
import { app } from './state';
import { UsageBrandTile } from './usage-brand-mark';
import { loadUsageCurrencyPreference, setUsageDisplayCurrency, usageDisplayCurrency } from './usage-currency';
import {
  loadUsageInsightsCache,
  readCachedUsageAnalytics,
  readCachedUsageQuota,
  writeCachedUsageAnalytics,
  writeCachedUsageQuota,
} from './usage-insights-cache';
import {
  clampUsagePercent,
  createUsageInsightsController,
  formatInsightsCompact,
  formatInsightsCurrency,
  formatInsightsDelta,
  formatInsightsShare,
  magpieRefreshKey,
  rankQuotaProviders,
  resolveHeatmapGridCell,
  resolveMagpieRefreshTarget,
  type MagpieRefreshTarget,
  type NshRankedProviderCard,
  type NshRankedWindow,
  type UsageInsightsSegment,
  type UsageLimitsFilter,
} from './usage-insights-core';

type DesktopRankedWindow = NshRankedWindow;
type DesktopRankedProviderCard = NshRankedProviderCard;
type QuotaAccount = NonNullable<NonNullable<ProviderResult['usage']>['accounts']>[number];

/** Rank configured quota providers by least remaining % first (urgency-first). */
export function rankDesktopQuotaProviders(results: readonly ProviderResult[]): DesktopRankedProviderCard[] {
  return rankQuotaProviders(results).map(card => {
    if (card.accounts.length <= 1 || card.primaryWindows.length <= 1) return card;
    const byLabel = new Map<string, DesktopRankedWindow>();
    for (const item of card.primaryWindows) {
      const prev = byLabel.get(item.label);
      if (!prev || (item.remainingPercent !== null && (prev.remainingPercent === null || item.remainingPercent < prev.remainingPercent))) {
        byLabel.set(item.label, item);
      }
    }
    return { ...card, primaryWindows: [...byLabel.values()] };
  });
}

/**
 * Dedicated Apple macOS Usage & Limits palette ported 1:1 from Web
 * `packages/ui/src/components/usage-insights/usage-insights.css`.
 */
const USAGE_LIGHT = {
  card: '#ffffff',
  cardBd: 'rgba(15, 23, 42, 0.09)',
  cardUrgentBd: 'rgba(194, 124, 0, 0.38)',
  cardShadow: '0 1px 3px rgba(15, 23, 42, 0.05), 0 6px 20px rgba(15, 23, 42, 0.03)',
  popoverBg: '#ffffff',
  popoverBd: 'rgba(15, 23, 42, 0.10)',
  popoverShadow: '0 10px 30px rgba(15, 23, 42, 0.14), 0 2px 6px rgba(15, 23, 42, 0.06)',
  l1: '#16181f',
  l2: 'rgba(22, 24, 31, 0.60)',
  l3: 'rgba(22, 24, 31, 0.38)',
  sep: 'rgba(15, 23, 42, 0.08)',
  fill: 'rgba(15, 23, 42, 0.045)',
  fill2: 'rgba(15, 23, 42, 0.075)',
  fill3: 'rgba(15, 23, 42, 0.12)',
  segBg: 'rgba(15, 23, 42, 0.06)',
  segThumb: '#ffffff',
  segThumbShadow: '0 1px 3px rgba(0, 0, 0, 0.14), 0 0 0 0.5px rgba(15, 23, 42, 0.05)',
  chipThumbShadow: '0 1px 2px rgba(0, 0, 0, 0.12)',
  accent: '#1677e5',
  accent2: '#3b9eff',
  accentText: '#0f63c4',
  accentBg: 'rgba(22, 119, 229, 0.10)',
  accentRing: 'rgba(22, 119, 229, 0.45)',
  good: '#16a34a',
  goodBg: 'rgba(22, 163, 74, 0.11)',
  warn: '#c27c00',
  warnBg: 'rgba(255, 199, 61, 0.18)',
  crit: '#e0384b',
  critBg: 'rgba(224, 56, 75, 0.10)',
  barMuted: 'rgba(100, 116, 139, 0.30)',
  barHover: 'rgba(100, 116, 139, 0.60)',
  hm: ['#ebedf0', '#c6dcf7', '#86b7ef', '#2f86e6', '#0b5cc0'] as readonly [string, string, string, string, string],
  hmRing: 'rgba(11, 92, 192, 0.55)',
  tipBg: '#282a2e',
  tipBd: '#45474d',
  tipFg: '#f4f4f5',
  tipSub: '#bfc2ca',
  series: ['#1677e5', '#f07a2a', '#16a34a', '#9b4dff', '#d6a100', '#64748b'] as readonly string[],
};

type UsageTheme = typeof USAGE_LIGHT;

const USAGE_DARK: UsageTheme = {
  card: 'rgba(255, 255, 255, 0.036)',
  cardBd: 'rgba(255, 255, 255, 0.08)',
  cardUrgentBd: 'rgba(255, 199, 61, 0.38)',
  cardShadow: '0 4px 18px rgba(0, 0, 0, 0.22)',
  popoverBg: '#242529',
  popoverBd: 'rgba(255, 255, 255, 0.11)',
  popoverShadow: '0 14px 36px rgba(0, 0, 0, 0.44), 0 2px 8px rgba(0, 0, 0, 0.24)',
  l1: '#eef0f6',
  l2: 'rgba(238, 240, 246, 0.58)',
  l3: 'rgba(238, 240, 246, 0.34)',
  sep: 'rgba(255, 255, 255, 0.08)',
  fill: 'rgba(255, 255, 255, 0.05)',
  fill2: 'rgba(255, 255, 255, 0.08)',
  fill3: 'rgba(255, 255, 255, 0.13)',
  segBg: 'rgba(255, 255, 255, 0.055)',
  segThumb: 'rgba(255, 255, 255, 0.115)',
  segThumbShadow: '0 1px 4px rgba(0, 0, 0, 0.24), 0 0 0 0.5px rgba(255, 255, 255, 0.06)',
  chipThumbShadow: '0 1px 2px rgba(0, 0, 0, 0.18)',
  accent: '#3b9eff',
  accent2: '#68b5ff',
  accentText: '#68b5ff',
  accentBg: 'rgba(59, 158, 255, 0.14)',
  accentRing: 'rgba(59, 158, 255, 0.45)',
  good: '#45de6b',
  goodBg: 'rgba(69, 222, 107, 0.13)',
  warn: '#ffc73d',
  warnBg: 'rgba(255, 199, 61, 0.14)',
  crit: '#ff6b7a',
  critBg: 'rgba(255, 107, 122, 0.14)',
  barMuted: 'rgba(184, 194, 214, 0.30)',
  barHover: 'rgba(184, 194, 214, 0.60)',
  hm: ['#2b2d31', '#0b3765', '#07539c', '#1685e9', '#68b5ff'],
  hmRing: 'rgba(184, 220, 255, 0.53)',
  tipBg: '#282a2e',
  tipBd: '#45474d',
  tipFg: '#f4f4f5',
  tipSub: '#bfc2ca',
  series: ['#3b9eff', '#ff9a4d', '#4ade80', '#b86dff', '#ffc73d', '#8b93a8'],
};

const isDark = () => colorScheme() === 'dark';
const u = (): UsageTheme => (isDark() ? USAGE_DARK : USAGE_LIGHT);

const HEATMAP_LEGEND_LEVELS: readonly (0 | 1 | 2 | 3 | 4)[] = [0, 1, 2, 3, 4];
const REFRESH_TOAST_MS = 2800;
let rememberedDesktopUsageTab: UsageInsightsSegment = 'overview';

const TABULAR: TextStyle = { fontVariant: ['tabular-nums'] };
const ELLIPSIS: TextStyle = { numberOfLines: 1, textOverflow: 'ellipsis' };
const ROW: ViewStyle = { flexDirection: 'row', alignItems: 'center' };
const ROW_BETWEEN: ViewStyle = { ...ROW, justifyContent: 'space-between' };
const ROW_WRAP: ViewStyle = { ...ROW, flexWrap: 'wrap' };
const CENTER: ViewStyle = { alignItems: 'center', justifyContent: 'center' };

const txt = (size: number, color: string, extra?: TextStyle): TextStyle => ({ fontSize: size, color, ...extra });

const appleCard = (extra?: ViewStyle, urgent = false): ViewStyle => ({
  backgroundColor: u().card,
  borderWidth: 1,
  borderColor: urgent ? u().cardUrgentBd : u().cardBd,
  borderRadius: 16,
  ...(platform.os === 'macos' ? { borderCurve: 'continuous' as const } : {}),
  ...(platform.os !== 'android' ? { boxShadow: u().cardShadow } : {}),
  ...extra,
});

const seriesColor = (index: number, key?: string): string => {
  const palette = u().series;
  if (key === '__other__') return palette[palette.length - 1]!;
  return palette[index % (palette.length - 1)]!;
};

const toRankedWindow = (key: string, win: UsageWindow): DesktopRankedWindow => ({
  key,
  label: win.label || key,
  window: win,
  remainingPercent: clampUsagePercent(win.remainingPercent),
  usedPercent: clampUsagePercent(win.usedPercent),
});

const collectWindows = (windows: Record<string, UsageWindow> | undefined): DesktopRankedWindow[] =>
  Object.entries(windows ?? {}).map(([key, win]) => toRankedWindow(key, win));

const shownPercentOf = (entry: DesktopRankedWindow, mode: 'remaining' | 'usage'): number | null => {
  const { remainingPercent, usedPercent } = entry;
  return mode === 'remaining'
    ? remainingPercent ?? (usedPercent !== null ? 100 - usedPercent : null)
    : usedPercent ?? (remainingPercent !== null ? 100 - remainingPercent : null);
};

const intlLocale = () => (language() === 'system' ? locale() : language());
const quotaHelpers = createUsageQuotaHelpers({
  t,
  formatTimeForPreference: (timestamp, preference, options) =>
    formatTimeForLocale(timestamp, preference, intlLocale(), options),
  formatDateTimeForPreference: (timestamp, preference, options) =>
    new Date(timestamp).toLocaleString(intlLocale(), {
      ...options,
      hour12: options.hour ? (preference === '12h' ? true : preference === '24h' ? false : undefined) : options.hour12,
    }),
});

/** Aligns ScopeLane's identityKey with UsageDockBar's `[id, url, authorizationID]` cache key. */
function hostCacheKey(laneIdentityKey: string): string {
  try {
    const [id] = JSON.parse(laneIdentityKey) as [{ id: string; url: string; authorizationID?: string | null } | null];
    return JSON.stringify(id ? [id.id, id.url, id.authorizationID ?? null] : null);
  } catch {
    return laneIdentityKey;
  }
}

function buildHeatmapWeeks(cells: readonly UsageAnalyticsHeatmapCell[]): Array<Array<UsageAnalyticsHeatmapCell | null>> {
  if (cells.length === 0) return [];
  const leading = new Date(`${cells[0]!.date}T00:00:00Z`).getUTCDay();
  const slots: Array<UsageAnalyticsHeatmapCell | null> = [...Array<null>(leading).fill(null), ...cells];
  while (slots.length % 7) slots.push(null);
  return Array.from({ length: slots.length / 7 }, (_, idx) => slots.slice(idx * 7, idx * 7 + 7));
}

const popoverTransition = (origin: 'top left' | 'top right' = 'top left'): ViewStyle => ({
  transformOrigin: origin,
  transitionProperty: 'opacity, transform',
  transitionDuration: '140ms',
  transitionTimingFunction: 'ease-out',
});

const formatInt = (v: number) => Math.round(v).toLocaleString();

function readSeriesValue(bucket: UsageAnalyticsBucket, key: string, metric: 'cost' | 'sessions'): number {
  const cell = bucket.breakdown?.[key];
  if (!cell) return 0;
  return metric === 'cost' ? cell.costUsd : cell.sessions;
}

function readBucketValue(bucket: UsageAnalyticsBucket, metric: 'cost' | 'sessions'): number {
  return metric === 'cost' ? bucket.totalCostUsd : bucket.sessions;
}

function describeModelWindows(
  windows: Record<string, UsageWindow> | undefined,
  mode: 'remaining' | 'usage',
  leftLabel: string,
  usedLabel: string,
): string {
  return Object.entries(windows ?? {})
    .map(([key, win]) => {
      const entry = toRankedWindow(key, win);
      const label = quotaHelpers.formatWindowLabel(entry.label);
      const pct = shownPercentOf(entry, mode);
      if (pct === null) return win.valueLabel ? `${label} ${win.valueLabel}` : null;
      return `${label} ${mode === 'remaining' ? leftLabel : usedLabel} ${pct}%`;
    })
    .filter(Boolean)
    .join(' · ');
}

interface SegmentOption<T extends string> {
  value: T;
  label: string;
  dot?: boolean;
  testID?: string;
}

/** Apple macOS top-level segmented control (`us-seg-mac`, 204×30, radius 9/7). */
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
        width: 204,
        height: 30,
        padding: 2.5,
        borderRadius: 9,
        backgroundColor: u().segBg,
        flexDirection: 'row',
        alignItems: 'center',
      }}
      indicatorClass="inset-y-[2.5px]"
      indicatorStyle={{
        borderRadius: 7,
        backgroundColor: u().segThumb,
        ...(platform.os !== 'android' ? { boxShadow: u().segThumbShadow } : {}),
      }}
    >
      <Each of={props.options()} key={opt => opt.value}>
        {opt => {
          const active = computed(() => props.value() === opt().value);
          return (
            <Tab
              testID={opt().testID}
              selected={active()}
              style={{
                flex: 1,
                height: '100%',
                borderRadius: 7,
                backgroundColor: 'transparent',
                ...ROW,
                justifyContent: 'center',
                gap: 5,
              }}
              onPress={() => props.onChange(opt().value)}
            >
              <Text
                style={txt(12.5, active() ? u().l1 : u().l2, {
                  fontWeight: active() ? '600' : '500',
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

/** Compact inline Apple chip group (`us-pill-group` / `us-mini-seg`, radius 8/6). */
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
        ...ROW,
        padding: 2,
        borderRadius: 8,
        backgroundColor: props.track === 'fill2' ? u().fill2 : u().fill,
        gap: 1,
      }}
    >
      <Each of={props.options()} key={opt => opt.value}>
        {opt => {
          const active = computed(() => props.value() === opt().value);
          return (
            <Button
              testID={opt().testID}
              accessibilityState={{ selected: active() }}
              style={{
                height: 24,
                paddingHorizontal: 9,
                borderRadius: 6,
                backgroundColor: active() ? u().segThumb : 'transparent',
                ...(active() && platform.os !== 'android' ? { boxShadow: u().chipThumbShadow } : {}),
                ...CENTER,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={active() ? undefined : { backgroundColor: u().fill }}
              onPress={() => props.onChange(opt().value)}
            >
              <Text
                style={txt(12, active() ? u().l1 : u().l2, {
                  fontWeight: active() ? '600' : '500',
                })}
              >
                {opt().label}
              </Text>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}

/** Clean Apple dropdown select pill (`us-select-pill`, height 28, radius 8). */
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
        backgroundColor: u().popoverBg,
        borderWidth: 1,
        borderColor: u().popoverBd,
        borderRadius: 12,
        ...(platform.os !== 'android' ? { boxShadow: u().popoverShadow } : {}),
        minWidth: 192,
        maxWidth: 272,
        maxHeight: 280,
        padding: 5,
        ...popoverTransition('top left'),
      }}
      popupStartingClass="opacity-0 scale-95"
      popupEndingClass="opacity-0 scale-95"
      trigger={
        <Button
          testID={props.testID}
          accessibilityLabel={props.label}
          style={{
            height: 28,
            maxWidth: 190,
            paddingLeft: 10,
            paddingRight: 8,
            borderRadius: 8,
            backgroundColor: props.hasSelection() ? u().accentBg : u().fill2,
            ...ROW,
            gap: 5,
            ...DESKTOP_BTN_TRANSITION,
          }}
          hoverStyle={{ backgroundColor: props.hasSelection() ? u().accentBg : u().fill3 }}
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
                    paddingHorizontal: 9,
                    paddingVertical: 5,
                    borderRadius: 7,
                    backgroundColor: selected() ? u().accentBg : 'transparent',
                    ...ROW_BETWEEN,
                    gap: 8,
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: selected() ? u().accentBg : u().fill }}
                  onPress={() => { props.onSelect(item().value); setPop('open', false); }}
                >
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
    <View style={{ flex: 1, height: props.height, borderRadius: 16, backgroundColor: u().fill, ...CENTER }}>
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
      <View style={{ width: 44, height: 44, borderRadius: 14, backgroundColor: u().fill2, ...CENTER }}>
        <Icon name={props.icon} size={20} color={u().l2} />
      </View>
      <Text style={txt(14, u().l1, { fontWeight: '600', marginTop: 4, textAlign: 'center' })}>{props.title}</Text>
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
    let grand = 0;
    const totals = props.series().map((s, idx) => {
      let sum = 0;
      for (const b of buckets) sum += readSeriesValue(b, s.key, props.metric);
      grand += sum;
      return { key: s.key, label: s.label, color: seriesColor(idx, s.key), total: sum };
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
 * Full-width horizontal Apple Measure Card (`us-card us-measure`), matching Web 1:1.
 */
function AppleMeasureCard(props: {
  cardTestID: string;
  valueTestID: string;
  eyebrow: string;
  metaTag?: () => string;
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
        paddingTop: 18,
        paddingBottom: 16,
        paddingHorizontal: 20,
        opacity: props.refreshing() ? 0.88 : 1,
      })}
    >
      {/* Left Lead Column */}
      <View
        style={{
          width: props.horizontal() ? 248 : '100%',
          flexShrink: 0,
          flexDirection: 'column',
          justifyContent: 'space-between',
        }}
      >
        <View>
          <View style={{ ...ROW_BETWEEN, gap: 8 }}>
            <Text style={txt(12.5, u().l2, { fontWeight: '600' })}>{props.eyebrow}</Text>
            <If when={Boolean(props.metaTag?.())}>
              <View style={{ borderRadius: 999, backgroundColor: u().fill, paddingHorizontal: 7, paddingVertical: 2 }}>
                <Text style={txt(11, u().l3, { fontWeight: '500' })}>{props.metaTag?.() ?? ''}</Text>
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

interface RankRow {
  key: string;
  title: string;
  subtitle: string;
  costText: string;
  metaText: string;
  share: number;
  barColor: string;
  providerId?: string;
  selected: boolean;
  disabled?: boolean;
  onPress: () => void;
}

/** Apple-style Leaderboard Card (`us-list-card`, matching Web 1:1). */
function AppleLeaderboardCard(props: {
  testID: string;
  title: string;
  countLabel: () => string;
  entries: () => readonly RankRow[];
}) {
  return (
    <View testID={props.testID} style={appleCard({ flex: 1, minWidth: 0, paddingTop: 16, paddingBottom: 14, paddingHorizontal: 18 })}>
      <View style={{ ...ROW_BETWEEN, gap: 10, marginBottom: 12 }}>
        <Text style={txt(15, u().l1, { fontWeight: '700' })}>{props.title}</Text>
        <View style={{ borderRadius: 999, backgroundColor: u().fill, paddingHorizontal: 8, paddingVertical: 2 }}>
          <Text style={txt(11, u().l2, TABULAR)}>{props.countLabel()}</Text>
        </View>
      </View>

      <If
        when={props.entries().length > 0}
        else={
          <View style={{ paddingVertical: 28, alignItems: 'center' }}>
            <Text style={txt(12, u().l3)}>{t('usageInsights.empty.noRangeData')}</Text>
          </View>
        }
      >
        <View style={{ gap: 6 }}>
          <Each of={props.entries()} key={row => row.key}>
            {row => {
              const sharePct = computed<`${number}%`>(() => `${Math.max(3, Math.round(row().share * 100))}%`);
              return (
                <Button
                  disabled={row().disabled}
                  style={{
                    width: '100%',
                    borderRadius: 10,
                    paddingHorizontal: 9,
                    paddingVertical: 8,
                    backgroundColor: row().selected ? u().accentBg : 'transparent',
                    borderWidth: row().selected ? 1 : 0,
                    borderColor: row().selected ? u().accentRing : 'transparent',
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={row().disabled || row().selected ? undefined : { backgroundColor: u().fill }}
                  onPress={() => row().onPress()}
                >
                  <View style={{ ...ROW_BETWEEN, gap: 10 }}>
                    <View style={{ ...ROW, gap: 9, flex: 1, minWidth: 0 }}>
                      <If
                        when={Boolean(row().providerId)}
                        else={
                          <View style={{ width: 26, height: 26, borderRadius: 7, backgroundColor: u().fill2, ...CENTER, flexShrink: 0 }}>
                            <Icon name="folder" size={13} color={u().l2} />
                          </View>
                        }
                      >
                        <UsageBrandTile providerID={row().providerId!} size={26} dark={isDark()} ink={u().l1} border={u().cardBd} />
                      </If>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={txt(13, u().l1, { fontWeight: '600', ...ELLIPSIS })}>{row().title}</Text>
                        <Text style={txt(11, u().l2, { ...TABULAR, ...ELLIPSIS })}>{row().subtitle}</Text>
                      </View>
                    </View>
                    <View style={{ alignItems: 'flex-end', flexShrink: 0 }}>
                      <Text style={txt(13, u().l1, { fontWeight: '600', ...TABULAR })}>{row().costText}</Text>
                      <Text style={txt(11, u().l2, TABULAR)}>{row().metaText}</Text>
                    </View>
                  </View>

                  <View style={{ height: 4, borderRadius: 99, backgroundColor: u().fill2, marginTop: 7, overflow: 'hidden' }}>
                    <View style={{ height: '100%', width: sharePct(), borderRadius: 99, backgroundColor: row().barColor }} />
                  </View>
                </Button>
              );
            }}
          </Each>
        </View>
      </If>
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
    <View style={{ ...ROW, gap: 5, height: 26, paddingHorizontal: 9, borderRadius: 7, backgroundColor: u().fill }}>
      <Text style={txt(12, u().l2)}>{label}</Text>
      <Text style={txt(12, u().l1, { fontWeight: '600', ...TABULAR })}>{value()}</Text>
    </View>
  );

  return (
    <View testID="desktop-usage-heatmap-card" style={appleCard({ paddingTop: 22, paddingBottom: 18, paddingHorizontal: 26, gap: 16 })}>
      {/* Header */}
      <View style={{ ...ROW_BETWEEN, flexWrap: 'wrap', gap: 12 }}>
        <Text style={txt(16, u().l1, { fontWeight: '700' })}>{t('usageInsights.heatmap.title')}</Text>
        <View style={{ ...ROW_WRAP, gap: 6 }}>
          {statChip(t('usageInsights.heatmap.activeDays'), () => String(props.activeDays()))}
          {statChip(t('usageInsights.heatmap.currentStreak'), () => `${props.currentStreakDays()}d`)}
          <If when={props.backfilling()}>
            <View style={{ ...ROW, gap: 5, height: 26, paddingHorizontal: 9, borderRadius: 7, backgroundColor: u().fill }}>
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

/**
 * Single quota window matching Web `UsageLimitsPanel.tsx` (`QuotaWindow` / `.us-qw`).
 * Big 34px tabular percentage, crisp Apple Blue / Warn vertical tick meter,
 * elapsed-time hairline underneath, and reset clock + countdown.
 */
function AppleQuotaWindow(props: {
  entry: DesktopRankedWindow;
  mode: () => 'remaining' | 'usage';
  now: () => number;
  reveal: () => number;
}) {
  const [barW, setBarW] = createStore({ width: 240 });
  const win = () => props.entry.window;
  const shownPercent = computed(() => shownPercentOf(props.entry, props.mode()));
  const isLow = computed(() => props.entry.remainingPercent !== null && props.entry.remainingPercent <= 20);
  const label = () => quotaHelpers.formatWindowLabel(props.entry.label);

  const pace = computed(() => {
    props.now();
    const w = win();
    return w.disablePace
      ? null
      : quotaHelpers.calculatePace(props.entry.usedPercent, w.resetAt ?? null, w.windowSeconds ?? null, props.entry.key);
  });

  const paceBadge = computed<{ text: string; fg: string; bg: string } | null>(() => {
    const v = pace();
    if (!v) return null;
    const pal = u();
    if (v.status === 'exhausted') return { text: t('usageInsights.pace.exhausted'), fg: pal.crit, bg: pal.critBg };
    if (v.status === 'too-fast' || v.status === 'slightly-fast') {
      const isCrit = v.status === 'too-fast';
      let labelText = t(isCrit ? 'usageInsights.pace.fast' : 'usageInsights.pace.elevated');
      const ratePerSecond = v.elapsedSeconds > 0 ? v.usageRatio / v.elapsedSeconds : 0;
      const secondsToExhaust = ratePerSecond > 0 ? (1 - v.usageRatio) / ratePerSecond : Infinity;
      if (secondsToExhaust < v.remainingSeconds) {
        labelText = `${labelText} · ${t('usageInsights.pace.exhaustIn', { time: quotaHelpers.formatRemainingTime(Math.round(secondsToExhaust)) })}`;
      }
      return { text: labelText, fg: isCrit ? pal.crit : pal.warn, bg: isCrit ? pal.critBg : pal.warnBg };
    }
    return { text: t('usageInsights.pace.onTrack'), fg: pal.good, bg: pal.goodBg };
  });

  const resetCountdown = computed(() => {
    const w = win();
    if (w.resetAt) {
      const secs = Math.max(0, Math.round((w.resetAt - props.now()) / 1000));
      return secs > 0 ? quotaHelpers.formatRemainingTime(secs) : t('usageInsights.limits.resettingSoon');
    }
    if (typeof w.resetAfterSeconds === 'number' && w.resetAfterSeconds > 0) {
      return quotaHelpers.formatRemainingTime(w.resetAfterSeconds);
    }
    return w.resetAfterFormatted ?? null;
  });

  const resetClock = computed(() => {
    const w = win();
    return w.resetAt
      ? quotaHelpers.formatQuotaResetLabel(w.resetAt, w.resetAtFormatted, nativeTimeFormat() ?? 'auto')
      : w.resetAtFormatted ?? null;
  });

  const timeFill = computed(() => {
    const v = pace();
    if (!v) return null;
    const ratio = props.mode() === 'remaining' ? 1 - v.elapsedRatio : v.elapsedRatio;
    return Math.max(0, Math.min(100, Math.round(ratio * 100)));
  });

  const tickSvg = computed(() => {
    const pct = shownPercent();
    if (pct === null) return '';
    const w = Math.max(80, barW.width());
    const h = 15;
    const pitch = 6.5;
    const tickW = 3.5;
    const count = Math.max(1, Math.floor((w + 3) / pitch));
    const filledW = (Math.max(0, Math.min(100, pct)) / 100) * w;
    const pal = u();
    const cStart = isLow() ? pal.crit : pal.accent;
    const cEnd = isLow() ? pal.warn : pal.accent2;
    let baseRects = '';
    let fillRects = '';
    for (let i = 0; i < count; i++) {
      const x = i * pitch;
      const rw = Math.min(tickW, w - x);
      if (rw <= 0) break;
      baseRects += `<rect x="${x.toFixed(1)}" y="0" width="${rw.toFixed(1)}" height="${h}" rx="1.2" fill="${pal.fill2}"/>`;
      if (filledW > x) {
        const fw = Math.min(rw, filledW - x);
        fillRects += `<rect x="${x.toFixed(1)}" y="0" width="${fw.toFixed(1)}" height="${h}" rx="1.2"/>`;
      }
    }
    return 'data:image/svg+xml,' + encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs><linearGradient id="tg" x1="0" y1="0" x2="${w}" y2="0" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="${cStart}"/><stop offset="100%" stop-color="${cEnd}"/></linearGradient></defs>${baseRects}<g fill="url(#tg)">${fillRects}</g></svg>`,
    );
  });

  const modeShort = () => (props.mode() === 'remaining' ? t('usageInsights.limits.leftShort') : t('usageInsights.limits.usedShort'));

  return (
    <View style={{ flex: 1, minWidth: 0 }}>
      {/* Window Label + Pace Pill */}
      <View style={{ ...ROW_BETWEEN, gap: 8 }}>
        <Text style={txt(12, u().l2, { fontWeight: '600', flex: 1, minWidth: 0, ...ELLIPSIS })}>{label()}</Text>
        <If when={paceBadge()}>
          {badge => (
            <View style={{ borderRadius: 999, backgroundColor: badge().bg, paddingHorizontal: 7, paddingVertical: 2, flexShrink: 0 }}>
              <Text style={txt(10.5, badge().fg, { fontWeight: '600', ...TABULAR })}>{badge().text}</Text>
            </View>
          )}
        </If>
      </View>

      {/* Hero Number or Balance */}
      <If
        when={shownPercent() !== null}
        else={
          <View style={{ marginTop: 8 }}>
            <Text style={txt(24, u().l1, { fontWeight: '700', ...TABULAR, ...ELLIPSIS })}>
              {win().valueLabel ? formatCompactQuotaValueLabel(win().valueLabel!) : '—'}
            </Text>
          </View>
        }
      >
        <View style={{ flexDirection: 'row', alignItems: 'baseline', marginTop: 4 }}>
          <Text style={txt(34, isLow() ? u().warn : u().l1, { fontWeight: '700', lineHeight: 36, letterSpacing: -0.7, ...TABULAR })}>
            {String(Math.round(shownPercent() ?? 0))}
          </Text>
          <Text style={txt(16, isLow() ? u().warn : u().l1, { fontWeight: '600', marginLeft: 2, ...TABULAR })}>%</Text>
          <Text style={txt(12, u().l2, { marginLeft: 6, flexShrink: 1, ...TABULAR, ...ELLIPSIS })}>
            {`${modeShort()}${win().valueLabel ? ` · ${formatCompactQuotaValueLabel(win().valueLabel!)}` : ''}`}
          </Text>
        </View>

        {/* Dual Track: Tick Bar + Time Progress */}
        <View style={{ marginTop: 10, gap: 6 }}>
          <View style={{ ...ROW, gap: 9 }}>
            <Text style={txt(10.5, u().l3, { minWidth: 24 })}>{modeShort()}</Text>
            <View
              role="progressbar"
              accessibilityLabel={label()}
              accessibilityValue={{ min: 0, max: 100, now: shownPercent() ?? 0 }}
              style={{ flex: 1, height: 15, overflow: 'hidden' }}
              onLayout={e => {
                const nw = e.bounds?.size?.width;
                if (typeof nw === 'number' && nw > 60) {
                  const q = Math.round(nw / 12) * 12;
                  if (q !== untracked(barW.width)) setBarW('width', q);
                }
              }}
            >
              <View
                style={{
                  width: '100%',
                  height: 15,
                  transformOrigin: 'left center',
                  transform: [{ scaleX: props.reveal() }],
                  transitionProperty: 'transform',
                  transitionDuration: reduceMotion() ? '10ms' : '320ms',
                  transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
                }}
              >
                <If when={Boolean(tickSvg())}>
                  <Image src={tickSvg()} fadeDuration={0} style={{ width: '100%', height: 15, objectFit: 'fill' }} />
                </If>
              </View>
            </View>
          </View>

          <If when={timeFill() !== null}>
            <View style={{ ...ROW, gap: 9 }}>
              <Text style={txt(10.5, u().l3, { minWidth: 24 })}>{t('usageInsights.limits.trackTime')}</Text>
              <View
                tooltip={t('usageInsights.limits.elapsedCycleHint')}
                style={{ flex: 1, height: 3.5, borderRadius: 99, backgroundColor: u().fill2, overflow: 'hidden' }}
              >
                <View
                  style={{
                    height: '100%',
                    width: `${timeFill() ?? 0}%`,
                    borderRadius: 99,
                    backgroundColor: u().l3,
                    transformOrigin: 'left center',
                    transform: [{ scaleX: props.reveal() }],
                    transitionProperty: 'transform',
                    transitionDuration: reduceMotion() ? '10ms' : '360ms',
                    transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
                  }}
                />
              </View>
            </View>
          </If>
        </View>
      </If>

      {/* Reset Clock + Countdown */}
      <If when={Boolean(resetClock() || resetCountdown())}>
        <View style={{ ...ROW_WRAP, gap: 5, marginTop: 8 }}>
          <If when={Boolean(resetClock())}>
            <Text style={txt(11.5, u().l2, TABULAR)}>{resetClock() ?? ''}</Text>
          </If>
          <If when={Boolean(resetCountdown())}>
            <Text style={txt(11.5, u().l3, TABULAR)}>
              {`${resetClock() ? '· ' : ''}${resetCountdown() === t('usageInsights.limits.resettingSoon') ? resetCountdown()! : t('usageInsights.limits.resetsIn', { time: resetCountdown()! })}`}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}

function QuotaWindowGrid(props: {
  windows: () => DesktopRankedWindow[];
  mode: () => 'remaining' | 'usage';
  now: () => number;
  reveal: () => number;
}) {
  const rows = computed(() => {
    const list = props.windows();
    const out: DesktopRankedWindow[][] = [];
    for (let i = 0; i < list.length; i += 2) out.push(list.slice(i, i + 2));
    return out;
  });

  return (
    <View style={{ gap: 18 }}>
      <Each of={rows()} key={r => r.map(w => w.key).join('|')}>
        {pair => (
          <View style={{ flexDirection: 'row', gap: 24 }}>
            <Each of={pair()} key={w => w.key}>
              {entry => <AppleQuotaWindow entry={entry()} mode={props.mode} now={props.now} reveal={props.reveal} />}
            </Each>
          </View>
        )}
      </Each>
    </View>
  );
}

/**
 * Apple Quota Provider Card (`us-card us-quota-card`), aligned with Web `UsageLimitsPanel` 1:1.
 */
function AppleQuotaCard(props: {
  card: () => DesktopRankedProviderCard;
  expanded: () => boolean;
  onToggleExpanded: () => void;
  mode: () => 'remaining' | 'usage';
  now: () => number;
  reveal: () => number;
  refreshingItems: () => Record<string, boolean>;
  onRefreshMagpie: (target: MagpieRefreshTarget) => void;
}) {
  const canExpand = computed(() => props.card().modelCount > 0);
  const modelEntries = computed(() => Object.entries(props.card().result.usage?.models ?? {}).slice(0, 8));
  const accountsWithWindows = computed(() =>
    props.card().accounts.map(account => ({ account, windows: collectWindows(account.windows) })),
  );
  const sourceLabel = computed(() => {
    const parts = [
      props.card().isMagpie ? 'Magpie' : null,
      props.card().accounts.length > 1 ? t('usageInsights.limits.accountCount', { count: props.card().accounts.length }) : null,
    ].filter(Boolean);
    return parts.join(' · ');
  });
  const updatedText = computed(() => {
    const ts = props.card().result.fetchedAt;
    return ts ? formatTimeForLocale(ts, nativeTimeFormat() ?? 'auto', intlLocale(), { fallback: '' }) : '';
  });

  const isTargetRefreshing = (target: MagpieRefreshTarget | null): boolean => {
    if (!target) return false;
    const map = props.refreshingItems();
    if (map[magpieRefreshKey(target)]) return true;
    const cardKey = magpieRefreshKey({ sourceId: target.sourceId, provider: target.provider, user: '' });
    if (map[cardKey]) return true;
    if (!target.user) {
      const prefix = `${target.sourceId}\0${target.provider}\0`;
      return Object.keys(map).some(k => k.startsWith(prefix) && map[k]);
    }
    return false;
  };

  const cardRefreshTarget = computed(() => resolveMagpieRefreshTarget(props.card().result));
  const hasRefreshableAccounts = computed(
    () => props.card().isMagpie && props.card().accounts.length > 1 && props.card().accounts.some(acc => Boolean(resolveMagpieRefreshTarget(props.card().result, acc))),
  );
  const showCardRefresh = computed(() => Boolean(cardRefreshTarget()) && !hasRefreshableAccounts());

  const leftLabel = () => t('usageInsights.limits.leftShort');
  const usedLabel = () => t('usageInsights.limits.usedShort');

  return (
    <View
      testID={`desktop-usage-limit-card-${props.card().result.providerId}`}
      style={appleCard({ flex: 1, minWidth: 0, overflow: 'hidden' }, props.card().hasLowQuota)}
    >
      <View style={{ paddingHorizontal: 20, paddingVertical: 18, gap: 18 }}>
        {/* Provider Identity Row */}
        <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12 }}>
          <UsageBrandTile
            providerID={props.card().result.providerId.replace(/^magpie:/, '')}
            size={38}
            dark={isDark()}
            ink={u().l1}
            border={u().cardBd}
          />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={txt(15, u().l1, { fontWeight: '700', letterSpacing: -0.15, ...ELLIPSIS })}>
              {props.card().result.providerName}
            </Text>
            <If when={Boolean(sourceLabel())}>
              <Text style={txt(11.5, u().l2, { marginTop: 2, ...ELLIPSIS })}>{sourceLabel()}</Text>
            </If>
            <View style={{ ...ROW_WRAP, gap: 5, marginTop: 7 }}>
              <If when={Boolean(updatedText())}>
                <View style={{ ...ROW, gap: 4 }}>
                  <Icon name="time" size={11} color={u().l3} />
                  <Text style={txt(11, u().l3, TABULAR)}>{t('usageInsights.status.updatedAt', { time: updatedText() })}</Text>
                </View>
              </If>
              <If when={canExpand()}>
                <Button
                  testID={`desktop-usage-limit-expand-${props.card().result.providerId}`}
                  style={{
                    height: 20,
                    paddingHorizontal: 7,
                    borderRadius: 6,
                    backgroundColor: u().fill,
                    marginLeft: updatedText() ? 4 : 0,
                    ...ROW,
                    gap: 2,
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: u().fill2 }}
                  onPress={props.onToggleExpanded}
                >
                  <Text style={txt(11, u().accentText, { fontWeight: '500' })}>
                    {props.expanded()
                      ? t('usageInsights.limits.collapse')
                      : t('usageInsights.limits.viewModels', { count: props.card().modelCount })}
                  </Text>
                  <Icon name={props.expanded() ? 'arrow-up-s' : 'arrow-down-s'} size={12} color={u().accentText} />
                </Button>
              </If>
            </View>
          </View>

          <If when={showCardRefresh() && cardRefreshTarget() !== null}>
            {() => {
              const target = cardRefreshTarget()!;
              const busy = computed(() => isTargetRefreshing(target));
              return (
                <Button
                  disabled={busy()}
                  tooltip={t('usageInsights.actions.refreshProvider', { provider: props.card().result.providerName })}
                  accessibilityLabel={t('usageInsights.actions.refreshProvider', { provider: props.card().result.providerName })}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: 999,
                    backgroundColor: u().fill,
                    opacity: busy() ? 0.45 : 1,
                    ...CENTER,
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={busy() ? undefined : { backgroundColor: u().fill2 }}
                  onPress={() => props.onRefreshMagpie(target)}
                >
                  <If when={busy()} else={<Icon name="refresh" size={13.5} color={u().l2} />}>
                    <DesktopSpinner name="refresh" size={13.5} color={u().l2} />
                  </If>
                </Button>
              );
            }}
          </If>
        </View>

        {/* Accounts or Primary Windows */}
        <If
          when={accountsWithWindows().length > 0}
          else={
            <If
              when={!props.card().result.ok && props.card().primaryWindows.length === 0}
              else={
                <If
                  when={props.card().primaryWindows.length === 0}
                  else={<QuotaWindowGrid windows={() => props.card().primaryWindows} mode={props.mode} now={props.now} reveal={props.reveal} />}
                >
                  <View style={{ paddingVertical: 14, paddingHorizontal: 12, borderRadius: 10, borderWidth: 0.5, borderStyle: 'dashed', borderColor: u().sep, alignItems: 'center' }}>
                    <Text style={txt(12, u().l3)}>{t('usageInsights.limits.noActiveWindow')}</Text>
                  </View>
                </If>
              }
            >
              <View style={{ paddingVertical: 10, paddingHorizontal: 12, borderRadius: 10, backgroundColor: u().critBg }}>
                <Text style={txt(12, u().crit)}>{props.card().result.error || t('usageInsights.limits.fetchFailed')}</Text>
              </View>
            </If>
          }
        >
          <View style={{ gap: 16 }}>
            <Each of={accountsWithWindows()} key={(item, idx) => `${item.account.id}:${idx}`}>
              {(item, idx) => {
                const acc = (): QuotaAccount => item().account;
                const name = () => acc().name || acc().user || acc().id;
                const user = () => (acc().user && acc().user !== name() ? acc().user : null);
                const accTarget = computed(() => (hasRefreshableAccounts() ? resolveMagpieRefreshTarget(props.card().result, acc()) : null));
                const accBusy = computed(() => isTargetRefreshing(accTarget()));
                return (
                  <View
                    style={{
                      gap: 12,
                      ...(idx() > 0 ? { borderTopWidth: 1, borderTopColor: u().sep, paddingTop: 16 } : {}),
                    }}
                  >
                    <View style={{ ...ROW_WRAP, gap: 8 }}>
                      <Text style={txt(13, u().l1, { fontWeight: '600' })}>{name()}</Text>
                      <If when={Boolean(user())}>
                        <Text style={txt(11.5, u().l2)}>{user() ?? ''}</Text>
                      </If>
                      <If when={Boolean(acc().plan && acc().plan !== name())}>
                        <View style={{ height: 17, paddingHorizontal: 7, borderRadius: 999, backgroundColor: u().fill2, ...CENTER }}>
                          <Text style={txt(10, u().l2, { fontWeight: '600' })}>{acc().plan ?? ''}</Text>
                        </View>
                      </If>
                      <If when={Boolean(acc().stale)}>
                        <Text style={txt(11, u().l2)}>{t('settings.usage.magpie.cached')}</Text>
                      </If>
                      <If when={accTarget() !== null}>
                        <Button
                          disabled={accBusy()}
                          tooltip={t('usageInsights.actions.refreshAccount', { account: name() })}
                          accessibilityLabel={t('usageInsights.actions.refreshAccount', { account: name() })}
                          style={{
                            marginLeft: 'auto',
                            width: 24,
                            height: 24,
                            borderRadius: 999,
                            backgroundColor: u().fill,
                            opacity: accBusy() ? 0.45 : 1,
                            ...CENTER,
                            ...DESKTOP_BTN_TRANSITION,
                          }}
                          hoverStyle={accBusy() ? undefined : { backgroundColor: u().fill2 }}
                          onPress={() => { const t0 = accTarget(); if (t0) props.onRefreshMagpie(t0); }}
                        >
                          <If when={accBusy()} else={<Icon name="refresh" size={12} color={u().l2} />}>
                            <DesktopSpinner name="refresh" size={12} color={u().l2} />
                          </If>
                        </Button>
                      </If>
                    </View>

                    <If when={Boolean(acc().error)}>
                      <View style={{ paddingVertical: 10, paddingHorizontal: 12, borderRadius: 10, backgroundColor: u().critBg }}>
                        <Text style={txt(12, u().crit)}>{t('usageInsights.limits.fetchFailed')}</Text>
                      </View>
                    </If>
                    <If
                      when={item().windows.length > 0}
                      else={
                        <If when={!acc().error}>
                          <View style={{ paddingVertical: 14, paddingHorizontal: 12, borderRadius: 10, borderWidth: 0.5, borderStyle: 'dashed', borderColor: u().sep, alignItems: 'center' }}>
                            <Text style={txt(12, u().l3)}>{t('usageInsights.limits.noActiveWindow')}</Text>
                          </View>
                        </If>
                      }
                    >
                      <QuotaWindowGrid windows={() => item().windows} mode={props.mode} now={props.now} reveal={props.reveal} />
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </View>

      {/* Expandable Per-Model Quotas Drawer */}
      <If when={canExpand() && props.expanded()}>
        <View style={{ borderTopWidth: 0.5, borderTopColor: u().sep, backgroundColor: u().fill, paddingHorizontal: 20, paddingVertical: 12, gap: 7 }}>
          <Each of={modelEntries()} key={pair => pair[0]}>
            {pair => (
              <View style={{ ...ROW_BETWEEN, flexWrap: 'wrap', gap: 10 }}>
                <Text style={txt(12, u().l1, { fontWeight: '600' })}>{pair()[0]}</Text>
                <Text style={txt(11.5, u().l2, TABULAR)}>
                  {describeModelWindows(pair()[1].windows, props.mode(), leftLabel(), usedLabel())}
                </Text>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

/**
 * Apple macOS Desktop Usage & Limits view (`用量统计` + `套餐额度`),
 * aligned 1:1 with Web `packages/ui/src/components/usage-insights/` without fake glass effects.
 */
export function DesktopUsageView() {
  const p = () => desktopPalette();
  const lane = createScopeLane({ requireLifecycleActive: false });
  const pageActive = createActive();
  const initialOp = lane.lane();
  const hostKey = hostCacheKey(lane.identityKey);

  void loadUsageCurrencyPreference();

  const owner = createUsageInsightsController({
    send: initialOp?.request ?? (() => { throw new Error('Runtime changed'); }),
    current: initialOp?.current ?? (() => false),
    directory: desktopCurrentDirectory(app.projects()) || undefined,
    identityKey: hostKey,
    defaultCurrency: untracked(usageDisplayCurrency),
    cache: {
      readAnalytics: k => readCachedUsageAnalytics(hostKey, k),
      writeAnalytics: (k, d) => writeCachedUsageAnalytics(hostKey, k, d),
      readQuota: () => readCachedUsageQuota(hostKey),
      writeQuota: q => writeCachedUsageQuota(hostKey, q),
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
    reveal: reduceMotion() ? 1 : 0.08,
    soloKey: null as string | null,
    hoveredKey: null as string | null,
    activeIndex: null as number | null,
  });
  const expandedProviders = createKeySet<string>();
  const revealTimer = createTimeout();
  const toastTimer = createTimeout();
  let scroll!: ScrollRef;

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
  async function handleRefresh() {
    refreshSpin.set(refreshSpin() + 1);
    if (ui.manualRefreshing()) return;
    setUi('manualRefreshing', true);
    setUi('toastVisible', false);
    toastTimer.clear();
    triggerReveal();
    try {
      await owner.refreshAll();
      setUi('toastVisible', true);
      toastTimer.schedule(() => setUi('toastVisible', false), REFRESH_TOAST_MS);
    } finally {
      setUi('manualRefreshing', false);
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
  cleanup(
    keymap.bind(
      {
        '1': () => setRangeAndReveal('24h'),
        '2': () => setRangeAndReveal('7d'),
        '3': () => setRangeAndReveal('30d'),
        '4': () => setRangeAndReveal('90d'),
        u: () => switchSegment('overview'),
        l: () => switchSegment('limits'),
        r: () => { void handleRefresh(); },
      },
      { when: 'notEditing' },
    ),
  );
  cleanup(() => { unsubLane(); owner.dispose(); });

  const rankedCards = computed(() => rankDesktopQuotaProviders(s.usage().results));
  const lowQuotaCount = computed(() => rankedCards().filter(card => card.hasLowQuota).length);
  const magpieCount = computed(() => rankedCards().filter(card => card.isMagpie).length);
  const visibleQuotaCards = computed<DesktopRankedProviderCard[]>(() =>
    s.limitsFilter() === 'low'
      ? rankedCards().filter(c => c.hasLowQuota)
      : s.limitsFilter() === 'magpie'
        ? rankedCards().filter(c => c.isMagpie)
        : rankedCards(),
  );

  const contentWidth = computed(() => Math.max(480, (windowSize().width || 1280) - (desktopState.sidebarOpen() ? desktopState.sidebarWidth() : 0)));
  const isHorizontalMeasure = computed(() => contentWidth() >= 760);
  const isTwoColSplit = computed(() => contentWidth() >= 820);
  const isTwoColLimits = computed(() => contentWidth() >= 860);

  const quotaCardRows = computed(() => {
    const list = visibleQuotaCards();
    if (!isTwoColLimits()) return list.map(card => [card]);
    const rows: DesktopRankedProviderCard[][] = [];
    for (let i = 0; i < list.length; i += 2) rows.push(list.slice(i, i + 2));
    return rows;
  });

  const isRefreshing = computed(() => ui.manualRefreshing() || s.analyticsRefreshing() || s.analyticsLoading() || s.usage().refreshing);

  const tabOptions = computed<readonly SegmentOption<UsageInsightsSegment>[]>(() => [
    { value: 'overview', label: t('usageInsights.tabs.overview'), testID: 'desktop-usage-tab-overview' },
    { value: 'limits', label: t('usageInsights.tabs.limits'), dot: lowQuotaCount() > 0, testID: 'desktop-usage-tab-limits' },
  ]);
  const rangeOptions = computed<readonly SegmentOption<UsageAnalyticsRange>[]>(() => [
    { value: '24h', label: t('usageInsights.range.24h'), testID: 'desktop-usage-range-24h' },
    { value: '7d', label: t('usageInsights.range.7d'), testID: 'desktop-usage-range-7d' },
    { value: '30d', label: t('usageInsights.range.30d'), testID: 'desktop-usage-range-30d' },
    { value: '90d', label: t('usageInsights.range.90d'), testID: 'desktop-usage-range-90d' },
  ]);
  const groupByOptions = computed<readonly SegmentOption<UsageAnalyticsGroupBy>[]>(() => [
    { value: 'total', label: t('usageInsights.groupBy.total'), testID: 'desktop-usage-groupby-total' },
    { value: 'provider', label: t('usageInsights.groupBy.provider'), testID: 'desktop-usage-groupby-provider' },
    { value: 'model', label: t('usageInsights.groupBy.model'), testID: 'desktop-usage-groupby-model' },
    { value: 'project', label: t('usageInsights.groupBy.project'), testID: 'desktop-usage-groupby-project' },
  ]);
  const limitsFilterOptions = computed<readonly SegmentOption<UsageLimitsFilter>[]>(() => [
    { value: 'all', label: t('usageInsights.limits.filterAll'), testID: 'desktop-usage-limits-filter-all' },
    { value: 'low', label: t('usageInsights.limits.filterLow'), testID: 'desktop-usage-limits-filter-low' },
    ...(magpieCount() > 0 ? [{ value: 'magpie' as const, label: 'Magpie', testID: 'desktop-usage-limits-filter-magpie' }] : []),
  ]);
  const limitsModeOptions = computed<readonly SegmentOption<'remaining' | 'usage'>[]>(() => [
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

  const spendFacts = computed<readonly MeasureFact[]>(() => {
    const sum = s.analytics()?.summary;
    if (!sum) return [];
    return [
      { label: t('usageInsights.tokens.input'), value: formatInsightsCompact(sum.inputTokens) },
      { label: t('usageInsights.tokens.output'), value: formatInsightsCompact(sum.outputTokens) },
      { label: t('usageInsights.tokens.reasoning'), value: formatInsightsCompact(sum.reasoningTokens) },
      { label: t('usageInsights.tokens.cacheHit'), value: `${(sum.cacheHitRate * 100).toFixed(1)}%`, tone: 'good' },
    ];
  });

  const activityFacts = computed<readonly MeasureFact[]>(() => {
    const sum = s.analytics()?.summary;
    if (!sum) return [];
    return [
      { label: t('usageInsights.metrics.avgTurnsPerSession'), value: sum.sessions > 0 ? (sum.turns / sum.sessions).toFixed(1) : '0' },
      { label: t('usageInsights.metrics.errors'), value: formatInt(sum.errors), tone: sum.errors > 0 ? 'warn' : 'default' },
      { label: t('usageInsights.heatmap.activeDays'), value: formatInt(sum.activeDays) },
      { label: t('usageInsights.heatmap.currentStreak'), value: `${sum.currentStreakDays}d` },
    ];
  });

  const modelRows = computed<readonly RankRow[]>(() =>
    (s.analytics()?.models ?? []).slice(0, 8).map((row, idx) => {
      const selected = s.model() === row.id;
      const cacheDenom = row.inputTokens + row.cacheReadTokens;
      const cacheHit = cacheDenom > 0 ? Math.round((row.cacheReadTokens / cacheDenom) * 100) : 0;
      return {
        key: `${row.providerId}:${row.id}`,
        title: row.label,
        subtitle: `${row.providerLabel} · ${formatInt(row.turns)} ${t('usageInsights.units.turns')} · ${t('usageInsights.tokens.cacheHit')} ${cacheHit}%`,
        costText: formatCost(row.costUsd),
        metaText: `${formatInsightsCompact(row.totalTokens)} · ${formatInsightsShare(row.share)}`,
        share: row.share,
        barColor: seriesColor(idx),
        providerId: row.providerId,
        selected,
        onPress: () => { owner.setModel(selected ? null : row.id); triggerReveal(); },
      };
    }),
  );

  const projectRows = computed<readonly RankRow[]>(() =>
    (s.analytics()?.projects ?? []).slice(0, 8).map((row, idx) => {
      const selected = Boolean(row.dir) && s.project() === row.dir;
      return {
        key: row.dir || '__unknown__',
        title: row.label || t('usageInsights.leaderboards.unknownProject'),
        subtitle: `${formatInt(row.sessions)} ${t('usageInsights.units.sessions')} · ${formatInt(row.turns)} ${t('usageInsights.units.turns')}`,
        costText: formatCost(row.costUsd),
        metaText: `${formatInsightsCompact(row.totalTokens)} · ${formatInsightsShare(row.share)}`,
        share: row.share,
        barColor: seriesColor(idx + 2),
        selected,
        disabled: !row.dir,
        onPress: () => { if (!row.dir) return; owner.setProject(selected ? null : row.dir); triggerReveal(); },
      };
    }),
  );

  const toggleExpanded = (providerId: string) => {
    desktopConfigureDisclosureLayout(200);
    expandedProviders.toggle(providerId);
  };

  const describeCostBucket = (bucket: UsageAnalyticsBucket) =>
    `${formatCost(bucket.totalCostUsd)} · ${t('usageInsights.units.tokens')} ${formatInsightsCompact(bucket.totalTokens)}`;
  const describeSessionBucket = (bucket: UsageAnalyticsBucket) =>
    `${formatInt(bucket.sessions)} ${t('usageInsights.units.sessions')} · ${formatInt(bucket.turns)} ${t('usageInsights.units.turns')}`;

  return (
    <View testID="desktop-usage-view" style={{ flex: 1, position: 'relative', flexDirection: 'column', backgroundColor: p().background, overflow: 'hidden' }}>
      {/* Clean Flat Apple macOS Header (`us-mac-header`) */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          paddingTop: 20,
          paddingBottom: 14,
          paddingLeft: desktopState.sidebarOpen() ? 26 : desktopLeftControlsClearance() + 14,
          paddingRight: 26,
          ...ROW_BETWEEN,
          flexWrap: 'wrap',
          gap: 16,
          zIndex: 10,
        }}
      >
        <View desktop={{ windowDrag: false }} style={{ minWidth: 0 }}>
          <Text style={txt(24, u().l1, { fontWeight: '700', letterSpacing: -0.48, lineHeight: 28, ...ELLIPSIS })}>
            {s.segment() === 'limits' ? t('usageInsights.tabs.limits') : t('usageInsights.tabs.overview')}
          </Text>
        </View>

        <View desktop={{ windowDrag: false }} style={{ ...ROW, gap: 8 }}>
          <AppleMacSegmentedControl<UsageInsightsSegment>
            options={tabOptions}
            value={s.segment}
            onChange={switchSegment}
            ariaLabel={t('usageInsights.tabs.ariaLabel')}
          />

          <Button
            testID="desktop-usage-refresh"
            tooltip={t('usageInsights.actions.refresh')}
            accessibilityLabel={t('usageInsights.actions.refresh')}
            style={{ width: 30, height: 30, borderRadius: 8, backgroundColor: u().fill, ...CENTER, ...DESKTOP_BTN_TRANSITION }}
            hoverStyle={{ backgroundColor: u().fill2 }}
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
            tooltip={t('usageInsights.actions.settings')}
            accessibilityLabel={t('usageInsights.actions.settings')}
            style={{ width: 30, height: 30, borderRadius: 8, backgroundColor: u().fill, ...CENTER, ...DESKTOP_BTN_TRANSITION }}
            hoverStyle={{ backgroundColor: u().fill2 }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={() => desktopOpenSettings({ page: 'usage' })}
          >
            <Icon name="settings-3" size={15} color={u().l2} />
          </Button>

          <DesktopWindowsWindowControls />
        </View>
      </View>

      {/* Refresh Toast */}
      <If when={ui.toastVisible()}>
        <View
          style={{
            position: 'absolute',
            top: 14,
            left: 0,
            right: 0,
            alignItems: 'center',
            zIndex: 30,
            pointerEvents: 'none',
          }}
        >
          <View
            style={{
              height: 30,
              paddingHorizontal: 12,
              borderRadius: 999,
              backgroundColor: u().tipBg,
              ...ROW,
              gap: 6,
              ...(platform.os !== 'android' ? { boxShadow: '0 8px 24px rgba(0, 0, 0, 0.25)' } : {}),
            }}
          >
            <Icon name="check" size={13} color={u().tipFg} />
            <Text style={txt(12, u().tipFg, { fontWeight: '500' })}>{t('usageInsights.status.refreshed')}</Text>
          </View>
        </View>
      </If>

      {/* Main Scroll Body */}
      <Scroll
        ref={r => { scroll = r; }}
        testID="desktop-usage-scroll"
        style={{ flex: 1 }}
        contentStyle={{ paddingHorizontal: 26, paddingTop: 4, paddingBottom: 32, alignItems: 'center' }}
      >
        <View style={{ width: '100%', maxWidth: 1180, gap: 14 }}>
          {/* ============================================================== */}
          {/* TAB 1: USAGE ANALYTICS (用量统计)                              */}
          {/* ============================================================== */}
          <If when={s.segment() === 'overview'}>
            <View testID="desktop-usage-overview-panel" style={{ gap: 14 }}>
              {/* Controls Strip directly on canvas (`us-controls`, NO card box) */}
              <View style={{ ...ROW_BETWEEN, flexWrap: 'wrap', gap: 10 }}>
                <View style={{ ...ROW_WRAP, gap: 6 }}>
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
                      height: 28,
                      paddingHorizontal: 9,
                      borderRadius: 8,
                      backgroundColor: u().fill2,
                      ...ROW,
                      gap: 5,
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: u().fill3 }}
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
                        height: 28,
                        paddingHorizontal: 9,
                        borderRadius: 8,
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

                <View style={{ ...ROW, gap: 7 }}>
                  <Text style={txt(12, u().l2)}>{t('usageInsights.filters.groupBy')}</Text>
                  <AppleInlineSeg<UsageAnalyticsGroupBy>
                    options={groupByOptions}
                    value={s.groupBy}
                    onChange={g => { setUi({ soloKey: null, hoveredKey: null }); owner.setGroupBy(g); triggerReveal(); }}
                    track="fill2"
                    ariaLabel={t('usageInsights.filters.groupBy')}
                  />
                </View>
              </View>

              {/* Active Model Filter Banner */}
              <If when={Boolean(s.model())}>
                <View style={{ ...ROW_BETWEEN, gap: 10, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10, backgroundColor: u().accentBg }}>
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
                <View role="alert" style={{ ...ROW_BETWEEN, gap: 12, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 12, backgroundColor: u().critBg }}>
                  <Text style={txt(12, u().crit, { flex: 1 })}>{t('usageInsights.error.analyticsFailed')}</Text>
                  <Button
                    style={{ height: 26, paddingHorizontal: 10, borderRadius: 7, backgroundColor: u().fill2, ...CENTER }}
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
                  {/* Measure Card 1: Spend & Tokens */}
                  <AppleMeasureCard
                    cardTestID="desktop-usage-hero-spend-card"
                    valueTestID="desktop-usage-hero-spend"
                    eyebrow={t('usageInsights.cards.spendAndTokens')}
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

                  {/* 2-Column Leaderboards: Models & Projects */}
                  <View style={{ flexDirection: isTwoColSplit() ? 'row' : 'column', gap: 14 }}>
                    <AppleLeaderboardCard
                      testID="desktop-usage-models-card"
                      title={t('usageInsights.leaderboards.models')}
                      countLabel={() => t('usageInsights.leaderboards.modelCount', { count: s.analytics()!.models.length })}
                      entries={modelRows}
                    />
                    <AppleLeaderboardCard
                      testID="desktop-usage-projects-card"
                      title={t('usageInsights.leaderboards.projects')}
                      countLabel={() => t('usageInsights.leaderboards.projectCount', { count: s.analytics()!.projects.length })}
                      entries={projectRows}
                    />
                  </View>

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
              {/* Controls Strip directly on canvas (`us-controls`, NO card box) */}
              <View style={{ ...ROW_BETWEEN, flexWrap: 'wrap', gap: 10 }}>
                <View style={{ ...ROW_WRAP, gap: 6 }}>
                  <View style={{ ...ROW, gap: 6, height: 28, paddingHorizontal: 10, borderRadius: 999, backgroundColor: u().fill }}>
                    <Icon name="dashboard-3" size={13} color={u().l2} />
                    <Text style={txt(12, u().l2, TABULAR)}>{t('usageInsights.limits.connectedCount', { count: rankedCards().length })}</Text>
                  </View>

                  <If when={lowQuotaCount() > 0}>
                    <View style={{ ...ROW, gap: 6, height: 28, paddingHorizontal: 10, borderRadius: 999, backgroundColor: u().warnBg }}>
                      <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: u().warn }} />
                      <Text style={txt(12, u().warn, { fontWeight: '500', ...TABULAR })}>
                        {t('usageInsights.limits.lowBanner', { count: lowQuotaCount() })}
                      </Text>
                    </View>
                  </If>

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

              {/* Loading Skeleton */}
              <If when={s.usage().refreshing && rankedCards().length === 0}>
                <SkeletonStack height={200} twoCol={isTwoColLimits} />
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
                        height: 30,
                        paddingHorizontal: 12,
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

              {/* 2-Column Apple Quota Cards Grid */}
              <If when={visibleQuotaCards().length > 0}>
                <View style={{ gap: 12 }}>
                  <Each of={quotaCardRows()} key={row => row.map(c => c.result.providerId).join('|')}>
                    {row => (
                      <View style={{ flexDirection: isTwoColLimits() ? 'row' : 'column', alignItems: 'flex-start', gap: 12 }}>
                        <Each of={row()} key={card => card.result.providerId}>
                          {card => (
                            <AppleQuotaCard
                              card={card}
                              expanded={() => expandedProviders.has(card().result.providerId)}
                              onToggleExpanded={() => toggleExpanded(card().result.providerId)}
                              mode={s.limitsDisplayMode}
                              now={() => s.usage().now}
                              reveal={ui.reveal}
                              refreshingItems={() => s.usage().refreshingItems}
                              onRefreshMagpie={target => { void owner.refreshMagpieItem(target); }}
                            />
                          )}
                        </Each>
                        <If when={isTwoColLimits() && row().length === 1}>
                          <View style={{ flex: 1 }} />
                        </If>
                      </View>
                    )}
                  </Each>

                  <View style={{ ...ROW, gap: 6, paddingTop: 2 }}>
                    <Icon name="information" size={13} color={u().l3} />
                    <Text style={txt(11.5, u().l3)}>{t('usageInsights.limits.footnote')}</Text>
                  </View>
                </View>
              </If>
            </View>
          </If>
        </View>
      </Scroll>
    </View>
  );
}
