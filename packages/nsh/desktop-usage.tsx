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
import { nativeAppearance, nativeTimeFormat } from './appearance';
import { HeaderProviderLogo } from './chat-header-provider-logo';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_GLASS_PILL_ACTIVE_STYLE,
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DESKTOP_SOLID_ACTIVE_STYLE,
  desktopConfigureDisclosureLayout,
  DesktopSpinner,
  DesktopSpringRefreshIcon,
  desktopIconSpringHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import { desktopCurrentDirectory, desktopOpenSettings, desktopState } from './desktop-state';
import {
  DESKTOP_GEOMETRY,
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassCardStyle,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassPopoverStyle,
  desktopGlassSegmentThumbStyle,
  desktopGlassSegmentTrackStyle,
  desktopPalette,
} from './desktop-theme';
import { desktopLeftControlsClearance, DesktopWindowsWindowControls } from './desktop-titlebar';
import { Icon } from './Icon';
import { language, t } from './i18n';
import { createActive, createKeySet, createScopeLane, createStore, createTimeout } from './kit';
import { usageValueLabel } from './settings-usage-core';
import { usageSemanticPalette, type UsagePalette } from './settings-usage-palette';
import { createUsageQuotaHelpers } from './settings-usage-quota';
import { app } from './state';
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
  rankQuotaProviders,
  resolveHeatmapGridCell,
  type NshRankedProviderCard,
  type NshRankedWindow,
  type UsageInsightsSegment,
  type UsageLimitsFilter,
} from './usage-insights-core';

type IconName = Parameters<typeof Icon>[0]['name'];
type ChartMetric = 'cost' | 'tokens' | 'sessions' | 'turns';
type DesktopRankedWindow = NshRankedWindow;
type DesktopRankedProviderCard = NshRankedProviderCard;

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

const TICK_COUNT = 32;
const HEATMAP_LEGEND_LEVELS: readonly (0 | 1 | 2 | 3 | 4)[] = [0, 1, 2, 3, 4];
const BUCKET_FIELD = { cost: 'totalCostUsd', tokens: 'totalTokens', sessions: 'sessions', turns: 'turns' } as const;
const CELL_FIELD = { cost: 'costUsd', tokens: 'tokens', sessions: 'sessions', turns: 'turns' } as const;
let rememberedDesktopUsageTab: UsageInsightsSegment = 'overview';

const TABULAR: TextStyle = { fontVariant: ['tabular-nums'] };
const ELLIPSIS: TextStyle = { numberOfLines: 1, textOverflow: 'ellipsis' };
const ROW: ViewStyle = { flexDirection: 'row', alignItems: 'center' };
const ROW_BETWEEN: ViewStyle = { ...ROW, justifyContent: 'space-between' };
const ROW_WRAP: ViewStyle = { ...ROW, flexWrap: 'wrap' };
const CENTER: ViewStyle = { alignItems: 'center', justifyContent: 'center' };
const ICON_BTN_STYLE: ViewStyle = { width: 30, height: 30, borderRadius: 9, ...CENTER, ...DESKTOP_BTN_TRANSITION };

const txt = (size: number, color: string, extra?: TextStyle): TextStyle => ({ fontSize: size, color, ...extra });
const glassCard = (radius: number, extra?: ViewStyle): ViewStyle => ({ ...desktopGlassCardStyle(radius), ...extra });
const pill = (backgroundColor: string, extra?: ViewStyle): ViewStyle => ({ borderRadius: 999, backgroundColor, ...extra });
const tagBox = (backgroundColor: string): ViewStyle => ({
  borderRadius: 6,
  paddingHorizontal: 6,
  paddingVertical: 1.5,
  backgroundColor,
  flexShrink: 0,
});
const dot = (size: number, backgroundColor: string): ViewStyle => ({
  width: size,
  height: size,
  borderRadius: size / 2,
  backgroundColor,
  flexShrink: 0,
});
const topDivider = (extra?: ViewStyle): ViewStyle => ({
  borderTopWidth: 0.5,
  borderTopColor: desktopGlassDividerColor(),
  paddingTop: 12,
  ...extra,
});
const glassControlBar = (): ViewStyle => ({
  ...desktopGlassCardStyle(18),
  paddingHorizontal: 14,
  paddingVertical: 10,
  ...ROW_BETWEEN,
  flexWrap: 'wrap',
  gap: 10,
});
const progressTrack = (height: number, bg?: string): ViewStyle => ({
  height,
  borderRadius: 999,
  overflow: 'hidden',
  backgroundColor: bg ?? (desktopPalette().dark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(15, 23, 42, 0.06)'),
});
const toRankedWindow = (key: string, win: UsageWindow): DesktopRankedWindow => ({
  key,
  label: win.label || key,
  window: win,
  remainingPercent: clampUsagePercent(win.remainingPercent),
  usedPercent: clampUsagePercent(win.usedPercent),
});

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

function alphaHex(color: string, alpha: number): string {
  const trimmed = color.trim();
  const clamped = Math.max(0, Math.min(1, alpha));
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
    const r = parseInt(trimmed.slice(1, 3), 16);
    const g = parseInt(trimmed.slice(3, 5), 16);
    const b = parseInt(trimmed.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${clamped.toFixed(3)})`;
  }
  const rgba = trimmed.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  return rgba ? `rgba(${rgba[1]}, ${rgba[2]}, ${rgba[3]}, ${clamped.toFixed(3)})` : trimmed;
}

const glassTint = (color: string, darkAlpha: number, lightAlpha: number) =>
  alphaHex(color, desktopPalette().dark ? darkAlpha : lightAlpha);
const resolvePaletteTone = (value: string | undefined, fallback: string) => (value && value.trim() ? value : fallback);

function resolveQuotaToneColor(remainingPercent: number | null, palette: UsagePalette): string {
  const p = desktopPalette();
  if (remainingPercent === null) return p.primary;
  if (remainingPercent <= 15) return resolvePaletteTone(palette.critical, p.error);
  if (remainingPercent <= 35) return resolvePaletteTone(palette.warning, p.warning);
  return resolvePaletteTone(palette.safe, p.success);
}

function seriesColor(index: number, key?: string): string {
  const p = desktopPalette();
  if (key === '__other__') return alphaHex(p.mutedForeground, 0.7);
  const colors = [p.primary, p.info, p.success, p.warning, p.dark ? '#D087A8' : '#C24B8A'];
  return colors[index % colors.length];
}

function heatmapCellColor(level: 0 | 1 | 2 | 3 | 4): string {
  const p = desktopPalette();
  if (level === 0) return p.dark ? 'rgba(255, 255, 255, 0.065)' : 'rgba(15, 23, 42, 0.055)';
  if (level === 4) return p.primary;
  return alphaHex(p.primary, (p.dark ? [0, 0.28, 0.50, 0.74] : [0, 0.24, 0.46, 0.72])[level]);
}

const popoverTransition = (origin: 'top left' | 'top right' = 'top left'): ViewStyle => ({
  transformOrigin: origin,
  transitionProperty: 'opacity, transform',
  transitionDuration: '140ms',
  transitionTimingFunction: 'ease-out',
});

interface GlassSegmentOption<T extends string> {
  value: T;
  label: string;
  badge?: number | null;
  testID?: string;
}

function GlassSegmentedControl<T extends string>(props: {
  options: () => readonly GlassSegmentOption<T>[];
  value: () => T;
  onChange: (next: T) => void;
  size?: 'sm' | 'md';
  ariaLabel?: string;
}) {
  const p = () => desktopPalette();
  const isSmall = () => props.size === 'sm';
  return (
    <Tabs
      orientation="horizontal"
      accessibilityLabel={props.ariaLabel}
      style={desktopGlassSegmentTrackStyle(999)}
      indicatorClass="inset-y-[3px]"
      indicatorStyle={desktopGlassSegmentThumbStyle(999)}
    >
      <Each of={props.options()} key={opt => opt.value}>
        {opt => {
          const active = computed(() => props.value() === opt().value);
          return (
            <Tab
              testID={opt().testID}
              selected={active()}
              style={{
                borderRadius: 999,
                backgroundColor: 'transparent',
                height: isSmall() ? 26 : 30,
                paddingHorizontal: isSmall() ? 10 : 14,
                ...ROW,
                justifyContent: 'center',
                gap: 6,
                ...desktopSpringTransition(),
              }}
              hoverStyle={active() ? undefined : { backgroundColor: desktopGlassHoverFill() }}
              activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
              onPress={() => props.onChange(opt().value)}
            >
              <Text
                style={txt(isSmall() ? 11.5 : 12.5, active() ? p().foreground : p().mutedForeground, {
                  fontWeight: active() ? '600' : '500',
                  letterSpacing: -0.1,
                })}
              >
                {opt().label}
              </Text>
              <If when={typeof opt().badge === 'number' && opt().badge! > 0}>
                <View style={pill(alphaHex(p().warning, active() ? 0.22 : 0.16), { minWidth: 16, height: 16, paddingHorizontal: 5, ...CENTER })}>
                  <Text style={txt(10, p().warning, { fontWeight: '600', ...TABULAR })}>{String(opt().badge)}</Text>
                </View>
              </If>
            </Tab>
          );
        }}
      </Each>
    </Tabs>
  );
}

function GlassFilterPopover(props: {
  testID: string;
  label: string;
  activeLabel: () => string;
  hasSelection: () => boolean;
  items: () => Array<{ value: string; label: string }>;
  selectedValue: () => string;
  onSelect: (value: string) => void;
}) {
  const p = () => desktopPalette();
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
      popupStyle={{ ...desktopGlassPopoverStyle(14), minWidth: 196, maxWidth: 280, maxHeight: 280, padding: 6, ...popoverTransition('top left') }}
      popupStartingClass="opacity-0 scale-95"
      popupEndingClass="opacity-0 scale-95"
      trigger={
        <Button
          testID={props.testID}
          accessibilityLabel={props.label}
          style={pill(props.hasSelection() ? glassTint(p().primary, 0.18, 0.12) : desktopGlassInsetFill(), {
            height: 32,
            maxWidth: 190,
            paddingHorizontal: 11,
            borderWidth: 0,
            ...ROW,
            gap: 6,
            ...DESKTOP_BTN_TRANSITION,
          })}
          hoverStyle={{ backgroundColor: props.hasSelection() ? glassTint(p().primary, 0.24, 0.16) : desktopGlassHoverFill() }}
          activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
          onPress={() => setPop('open', prev => !prev)}
        >
          <Text style={txt(12, props.hasSelection() ? p().primary : p().foreground, { fontWeight: '500', flexShrink: 1, ...ELLIPSIS })}>
            {props.activeLabel()}
          </Text>
          <Icon name="arrow-down-s" size={13} color={props.hasSelection() ? p().primary : p().mutedForeground} />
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
                    minHeight: 30,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 9,
                    backgroundColor: selected() ? desktopGlassActiveFill() : 'transparent',
                    ...ROW_BETWEEN,
                    gap: 8,
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: selected() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
                  onPress={() => { props.onSelect(item().value); setPop('open', false); }}
                >
                  <Text style={txt(12.5, p().foreground, { flex: 1, fontWeight: selected() ? '600' : '400', ...ELLIPSIS })}>
                    {item().label}
                  </Text>
                  <If when={selected()}>
                    <Icon name="check" size={13} color={p().primary} />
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

function DeltaPill(props: { delta: () => number | null | undefined }) {
  const p = () => desktopPalette();
  const formatted = computed(() => formatInsightsDelta(props.delta()));
  const raw = () => props.delta() ?? 0;
  const fg = () => (raw() > 0 ? p().warning : raw() < 0 ? p().success : p().mutedForeground);
  const bg = () => (raw() !== 0 ? alphaHex(fg(), 0.14) : desktopGlassInsetFill());

  return (
    <If when={!!formatted()}>
      <View style={pill(bg(), { ...ROW, gap: 3, paddingHorizontal: 7, paddingVertical: 2 })}>
        <If when={raw() > 0}><Icon name="arrow-up" size={10} color={fg()} /></If>
        <If when={raw() < 0}><Icon name="arrow-down" size={10} color={fg()} /></If>
        <Text style={txt(10.5, fg(), { fontWeight: '600', ...TABULAR })}>{formatted() ?? ''}</Text>
      </View>
    </If>
  );
}

function GlassSkeletonGrid(props: { twoCol: () => boolean; height: number }) {
  const p = () => desktopPalette();
  const slot = () => (
    <View style={glassCard(22, { flex: 1, height: props.height, ...CENTER })}>
      <DesktopSpinner name="loader-4" size={20} color={p().mutedForeground} />
    </View>
  );
  return <View style={{ flexDirection: props.twoCol() ? 'row' : 'column', gap: 16 }}>{slot()}{slot()}</View>;
}

function GlassEmptyCard(props: {
  icon: IconName;
  title: string;
  description: string;
  gap?: number;
  titleMarginTop?: number;
  action?: JSX.Element;
}) {
  const p = () => desktopPalette();
  return (
    <View style={glassCard(24, { paddingHorizontal: 28, paddingVertical: 56, ...CENTER, gap: props.gap ?? 10 })}>
      <View style={{ width: 48, height: 48, borderRadius: 16, backgroundColor: desktopGlassInsetFill(), ...CENTER }}>
        <Icon name={props.icon} size={22} color={p().mutedForeground} />
      </View>
      <View style={{ alignItems: 'center', gap: 5, marginTop: props.titleMarginTop ?? 0 }}>
        <Text style={txt(15, p().foreground, { fontWeight: '600' })}>{props.title}</Text>
        <Text style={txt(12.5, p().mutedForeground, { textAlign: 'center', maxWidth: 420, lineHeight: 19 })}>
          {props.description}
        </Text>
      </View>
      {props.action}
    </View>
  );
}

function GlassStackedBarChart(props: {
  buckets: () => UsageAnalyticsBucket[];
  series: () => UsageAnalyticsSeriesItem[];
  metric: () => ChartMetric;
  formatValue: (val: number) => string;
  emptyLabel: string;
  reveal: () => number;
  height?: number;
}) {
  const p = () => desktopPalette();
  const chartHeight = props.height ?? 168;
  const [chart, setChart] = createStore({
    hoveredIdx: null as number | null,
    hoveredSeriesKey: null as string | null,
    soloSeriesKey: null as string | null,
    chartWidth: 520,
  });

  effect(() => {
    const solo = chart.soloSeriesKey();
    if (solo && !props.series().some(s => s.key === solo)) setChart('soloSeriesKey', null);
  });

  const activeFocusSeries = () => chart.soloSeriesKey() ?? chart.hoveredSeriesKey();

  const segmentValue = (bucket: UsageAnalyticsBucket, seriesKey: string): number => {
    const m = props.metric();
    if (seriesKey === 'total') return bucket[BUCKET_FIELD[m]];
    return bucket.breakdown?.[seriesKey]?.[CELL_FIELD[m]] ?? 0;
  };

  const bucketTotal = (bucket: UsageAnalyticsBucket): number => {
    const solo = chart.soloSeriesKey();
    const sList = props.series();
    if (solo) return segmentValue(bucket, solo);
    if (sList.length === 0 || (sList.length === 1 && sList[0]?.key === 'total')) return segmentValue(bucket, 'total');
    let sum = 0;
    for (const s of sList) sum += segmentValue(bucket, s.key);
    return sum;
  };

  const visibleBuckets = computed(() => {
    const all = props.buckets();
    return all.length > 36 ? all.slice(all.length - 36) : all;
  });

  const maxBucketValue = computed(() => visibleBuckets().reduce((max, b) => Math.max(max, bucketTotal(b)), 0));
  const labelStep = computed(() => (visibleBuckets().length > 20 ? Math.ceil(visibleBuckets().length / 7) : visibleBuckets().length > 10 ? 2 : 1));
  const xAxisTicks = computed(() => {
    const list = visibleBuckets();
    const step = labelStep();
    const out: Array<{ idx: number; ts: number; label: string }> = [];
    for (let i = 0; i < list.length; i++) {
      if (i === 0 || i === list.length - 1 || i % step === 0) {
        out.push({ idx: i, ts: list[i]!.ts, label: list[i]!.label });
      }
    }
    return out;
  });
  const hoveredBucket = computed(() => (chart.hoveredIdx() === null ? null : visibleBuckets()[chart.hoveredIdx()!] ?? null));

  const hoveredBreakdown = computed(() => {
    const b = hoveredBucket();
    if (!b) return [];
    const solo = chart.soloSeriesKey();
    return props.series()
      .map((s, idx) => ({ key: s.key, label: s.label, color: seriesColor(idx, s.key), value: segmentValue(b, s.key) }))
      .filter(row => row.value > 0 && (!solo || solo === row.key))
      .slice(0, 6);
  });

  const tooltipAlign = computed<'left' | 'center' | 'right'>(() => {
    const idx = chart.hoveredIdx();
    const len = visibleBuckets().length;
    if (idx === null || len <= 1) return 'center';
    const ratio = idx / Math.max(1, len - 1);
    return ratio < 0.24 ? 'left' : ratio > 0.76 ? 'right' : 'center';
  });

  // Single-SVG stacked bar layer replaces 100+ individual native Views + per-bar transitions
  // while preserving rounded top corners, stacked colors, hover highlight, and focus dimming.
  const barsSvg = computed(() => {
    const cols = visibleBuckets();
    const n = cols.length;
    const max = maxBucketValue();
    const w = Math.max(180, chart.chartWidth());
    const h = chartHeight;
    if (n === 0 || max <= 0) return '';
    const gap = 3;
    const colW = (w - gap * Math.max(0, n - 1)) / n;
    const barW = Math.max(2, colW - 2);
    const hoveredIdx = chart.hoveredIdx();
    const focus = activeFocusSeries();
    const solo = chart.soloSeriesKey();
    const sList = props.series();
    const hoverBg = desktopGlassHoverFill();
    const primary = p().primary;
    const sColors = sList.map((s, sIdx) => seriesColor(sIdx, s.key));
    let defs = '';
    let shapes = '';
    for (let i = 0; i < n; i++) {
      const b = cols[i]!;
      const colX = i * (colW + gap);
      const isHovered = hoveredIdx === i;
      if (isHovered) {
        shapes += `<rect x="${colX.toFixed(2)}" y="0" width="${colW.toFixed(2)}" height="${h}" rx="6" fill="${hoverBg}"/>`;
      }
      const total = bucketTotal(b);
      if (total <= 0) continue;
      const barH = Math.max(4, Math.round((total / max) * (h - 14)));
      const barX = colX + 1;
      const topY = h - barH;
      const segs: Array<{ key: string; val: number; color: string }> = [];
      if (sList.length === 0) {
        const val = segmentValue(b, 'total');
        if (val > 0) segs.push({ key: 'total', val, color: primary });
      } else {
        for (let sIdx = 0; sIdx < sList.length; sIdx++) {
          const s = sList[sIdx]!;
          if (solo && solo !== s.key) continue;
          const val = segmentValue(b, s.key);
          if (val > 0) segs.push({ key: s.key, val, color: sColors[sIdx]! });
        }
      }
      if (segs.length === 0) continue;
      const r = Math.min(5, barW / 2, barH);
      const bx = barX.toFixed(2);
      const bw = barW.toFixed(2);
      if (segs.length === 1) {
        const seg = segs[0]!;
        const op = focus && focus !== seg.key ? 0.22 : isHovered ? 1 : 0.88;
        shapes += `<path d="M${bx},${(topY + r).toFixed(2)} Q${bx},${topY.toFixed(2)} ${(barX + r).toFixed(2)},${topY.toFixed(2)} L${(barX + barW - r).toFixed(2)},${topY.toFixed(2)} Q${(barX + barW).toFixed(2)},${topY.toFixed(2)} ${(barX + barW).toFixed(2)},${(topY + r).toFixed(2)} L${(barX + barW).toFixed(2)},${h} L${bx},${h} Z" fill="${seg.color}" fill-opacity="${op}"/>`;
      } else {
        const clipId = `c${i}`;
        defs += `<clipPath id="${clipId}"><rect x="${bx}" y="${topY.toFixed(2)}" width="${bw}" height="${(barH + 5).toFixed(2)}" rx="${r.toFixed(2)}"/></clipPath>`;
        let curY = h;
        let segRects = '';
        for (let k = 0; k < segs.length; k++) {
          const seg = segs[k]!;
          const segH = k === segs.length - 1
            ? Math.max(2, curY - topY)
            : Math.max(2, Math.round((seg.val / total) * barH));
          curY = Math.max(topY, curY - segH);
          const op = focus && focus !== seg.key ? 0.22 : isHovered ? 1 : 0.88;
          segRects += `<rect x="${bx}" y="${curY.toFixed(2)}" width="${bw}" height="${segH.toFixed(2)}" fill="${seg.color}" fill-opacity="${op}"/>`;
        }
        shapes += `<g clip-path="url(#${clipId})">${segRects}</g>`;
      }
    }
    return 'data:image/svg+xml,' + encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w.toFixed(1)}" height="${h}" viewBox="0 0 ${w.toFixed(1)} ${h}">${defs ? `<defs>${defs}</defs>` : ''}${shapes}</svg>`,
    );
  });

  function handleBarPointerMove(x: number) {
    const n = visibleBuckets().length;
    if (n === 0) return;
    const w = Math.max(1, chart.chartWidth());
    const idx = Math.max(0, Math.min(n - 1, Math.floor((x / w) * n)));
    if (chart.hoveredIdx() !== idx) setChart('hoveredIdx', idx);
  }

  return (
    <If
      when={visibleBuckets().length > 0 && maxBucketValue() > 0}
      else={
        <View style={{ height: chartHeight, borderRadius: 16, backgroundColor: desktopGlassInsetFill(), ...CENTER }}>
          <Text style={txt(12, p().mutedForeground)}>{props.emptyLabel}</Text>
        </View>
      }
    >
      <View style={{ gap: 10 }}>
        <View style={{ position: 'relative' }} onMouseLeave={() => setChart('hoveredIdx', null)}>
          {/* Floating Liquid Glass Hover Inspection Pill */}
          <If when={hoveredBucket() !== null}>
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
              <View style={{ ...desktopGlassPopoverStyle(12), minWidth: 164, maxWidth: 248, paddingHorizontal: 11, paddingVertical: 8, gap: 5 }}>
                <View
                  style={{
                    ...ROW_BETWEEN,
                    gap: 12,
                    paddingBottom: hoveredBreakdown().length > 1 ? 5 : 0,
                    borderBottomWidth: hoveredBreakdown().length > 1 ? 0.5 : 0,
                    borderBottomColor: desktopGlassDividerColor(),
                  }}
                >
                  <Text style={txt(11.5, p().foreground, { fontWeight: '600' })}>{hoveredBucket()?.label ?? ''}</Text>
                  <Text style={txt(11.5, p().foreground, { fontWeight: '700', ...TABULAR })}>
                    {hoveredBucket() ? props.formatValue(bucketTotal(hoveredBucket()!)) : ''}
                  </Text>
                </View>
                <If when={hoveredBreakdown().length > 1}>
                  <View style={{ gap: 3 }}>
                    <Each of={hoveredBreakdown()} key={row => row.key}>
                      {row => (
                        <View style={{ ...ROW_BETWEEN, gap: 10 }}>
                          <View style={{ ...ROW, gap: 5, flex: 1, minWidth: 0 }}>
                            <View style={dot(6, row().color)} />
                            <Text style={txt(10.5, p().mutedForeground, ELLIPSIS)}>{row().label}</Text>
                          </View>
                          <Text style={txt(10.5, p().foreground, { fontWeight: '600', ...TABULAR })}>{props.formatValue(row().value)}</Text>
                        </View>
                      )}
                    </Each>
                  </View>
                </If>
              </View>
            </View>
          </If>

          {/* Subtle horizontal hairlines */}
          <View style={{ position: 'absolute', top: 0, left: 0, right: 0, height: chartHeight, justifyContent: 'space-between', pointerEvents: 'none' }}>
            <View style={{ height: 0.5, backgroundColor: desktopGlassDividerColor(), opacity: 0.7 }} />
            <View style={{ height: 0.5, backgroundColor: desktopGlassDividerColor(), opacity: 0.5 }} />
            <View style={{ height: 0.5, backgroundColor: desktopGlassDividerColor() }} />
          </View>

          {/* Single-SVG Stacked Bar Layer with unified reveal transform */}
          <View
            style={{ width: '100%', height: chartHeight, overflow: 'hidden' }}
            onLayout={e => {
              const nextW = e.bounds?.size?.width;
              if (typeof nextW === 'number' && nextW > 100) {
                const quantized = Math.round(nextW / 16) * 16;
                if (quantized !== untracked(chart.chartWidth)) setChart('chartWidth', quantized);
              }
            }}
            onMouseMove={e => handleBarPointerMove(e.position.x)}
          >
            <View
              style={{
                width: '100%',
                height: chartHeight,
                transformOrigin: 'bottom center',
                transform: [{ scaleY: props.reveal() }],
                transitionProperty: 'transform',
                transitionDuration: reduceMotion() ? '10ms' : '320ms',
                transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              <If when={!!barsSvg()}>
                <Image src={barsSvg()} fadeDuration={0} style={{ width: '100%', height: chartHeight, objectFit: 'fill' }} />
              </If>
            </View>
          </View>

          {/* Sparse X-Axis Labels */}
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 6 }}>
            <Each of={xAxisTicks()} key={tick => tick.ts}>
              {tick => (
                <Text
                  style={txt(10, chart.hoveredIdx() === tick().idx ? p().foreground : p().mutedForeground, {
                    ...TABULAR,
                    numberOfLines: 1,
                  })}
                >
                  {tick().label}
                </Text>
              )}
            </Each>
          </View>
        </View>

        {/* Interactive Legend */}
        <If when={props.series().length > 1}>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
            <Each of={props.series()} key={s => s.key}>
              {(s, idx) => {
                const isSolo = computed(() => chart.soloSeriesKey() === s().key);
                const isDimmed = computed(() => Boolean(activeFocusSeries() && activeFocusSeries() !== s().key));
                return (
                  <Button
                    style={pill(isSolo() ? desktopGlassActiveFill() : desktopGlassInsetFill(), {
                      ...ROW,
                      gap: 6,
                      paddingHorizontal: 9,
                      paddingVertical: 4,
                      borderWidth: 0,
                      opacity: isDimmed() ? 0.42 : 1,
                      ...DESKTOP_BTN_TRANSITION,
                    })}
                    hoverStyle={{ backgroundColor: desktopGlassActiveFill() }}
                    onMouseEnter={() => setChart('hoveredSeriesKey', s().key)}
                    onMouseLeave={() => setChart('hoveredSeriesKey', null)}
                    onPress={() => setChart('soloSeriesKey', isSolo() ? null : s().key)}
                  >
                    <View style={dot(7, seriesColor(idx(), s().key))} />
                    <Text style={txt(11, isSolo() ? p().foreground : p().mutedForeground, { fontWeight: isSolo() ? '600' : '500', maxWidth: 132, ...ELLIPSIS })}>
                      {s().label}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>
      </View>
    </If>
  );
}

function HeroMetricCard<TMode extends ChartMetric>(props: {
  cardTestID: string;
  valueTestID: string;
  title: string;
  delta: () => number | null | undefined;
  primaryValue: () => string;
  secondaryValue: () => string;
  modeOptions: () => readonly GlassSegmentOption<TMode>[];
  mode: () => TMode;
  onModeChange: (next: TMode) => void;
  buckets: () => UsageAnalyticsBucket[];
  series: () => UsageAnalyticsSeriesItem[];
  formatChartValue: (val: number) => string;
  refreshing: () => boolean;
  reveal: () => number;
  footer?: JSX.Element;
}) {
  const p = () => desktopPalette();
  return (
    <View testID={props.cardTestID} style={glassCard(22, { flex: 1, minWidth: 0, padding: 22, gap: 16, opacity: props.refreshing() ? 0.88 : 1 })}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
        <View style={{ gap: 6, flex: 1, minWidth: 0 }}>
          <View style={{ ...ROW, gap: 8 }}>
            <Text style={txt(12.5, p().mutedForeground, { fontWeight: '500' })}>{props.title}</Text>
            <DeltaPill delta={props.delta} />
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
            <Text testID={props.valueTestID} style={txt(30, p().foreground, { fontWeight: '600', letterSpacing: -0.8, lineHeight: 34, ...TABULAR })}>
              {props.primaryValue()}
            </Text>
            <Text style={txt(12.5, p().mutedForeground, { fontWeight: '500', ...TABULAR })}>{props.secondaryValue()}</Text>
          </View>
        </View>
        <GlassSegmentedControl<TMode> options={props.modeOptions} value={props.mode} onChange={props.onModeChange} size="sm" />
      </View>

      <GlassStackedBarChart
        buckets={props.buckets}
        series={props.series}
        metric={props.mode}
        formatValue={props.formatChartValue}
        emptyLabel={t('usageInsights.empty.noRangeData')}
        reveal={props.reveal}
      />
      {props.footer}
    </View>
  );
}

interface LeaderboardEntry {
  key: string;
  title: string;
  badge?: string;
  leadingIcon?: IconName;
  costUsd: number;
  share: number;
  detailLeft: string;
  detailRight: string;
  selected: boolean;
  disabled?: boolean;
  onPress: () => void;
}

function LeaderboardCard(props: {
  testID: string;
  title: string;
  count: () => number;
  accentColor: () => string;
  currency: () => UsageAnalyticsCurrency;
  entries: () => LeaderboardEntry[];
}) {
  const p = () => desktopPalette();
  return (
    <View testID={props.testID} style={glassCard(22, { flex: 1, minWidth: 0, padding: 22, gap: 12 })}>
      <View style={{ ...ROW_BETWEEN, gap: 8 }}>
        <View style={{ gap: 2 }}>
          <Text style={txt(14, p().foreground, { fontWeight: '600', letterSpacing: -0.2 })}>{props.title}</Text>
          <Text style={txt(11.5, p().mutedForeground)}>{t('usageInsights.leaderboards.clickToFilter')}</Text>
        </View>
        <View style={pill(desktopGlassInsetFill(), { paddingHorizontal: 9, paddingVertical: 3 })}>
          <Text style={txt(11, p().mutedForeground, { fontWeight: '600', ...TABULAR })}>{String(props.count())}</Text>
        </View>
      </View>

      <If
        when={props.entries().length > 0}
        else={
          <View style={{ paddingVertical: 32, alignItems: 'center' }}>
            <Text style={txt(12, p().mutedForeground)}>{t('usageInsights.empty.noRangeData')}</Text>
          </View>
        }
      >
        <View style={{ gap: 6 }}>
          <Each of={props.entries()} key={row => row.key}>
            {row => {
              const shareWidth = computed<`${number}%`>(() => `${Math.max(2, Math.round(row().share * 100))}%`);
              const accent = () => props.accentColor();
              return (
                <Button
                  disabled={row().disabled}
                  style={{
                    width: '100%',
                    borderRadius: 13,
                    paddingHorizontal: 12,
                    paddingVertical: 9,
                    gap: 6,
                    backgroundColor: row().selected ? glassTint(accent(), 0.18, 0.11) : desktopGlassInsetFill(),
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={
                    row().disabled
                      ? undefined
                      : { backgroundColor: row().selected ? glassTint(accent(), 0.24, 0.15) : desktopGlassHoverFill() }
                  }
                  onPress={() => row().onPress()}
                >
                  <View style={{ ...ROW_BETWEEN, gap: 8 }}>
                    <View style={{ ...ROW, gap: 7, flex: 1, minWidth: 0 }}>
                      <If when={Boolean(row().leadingIcon)}>
                        <Icon name={row().leadingIcon!} size={13.5} color={p().mutedForeground} />
                      </If>
                      <Text style={txt(12.5, p().foreground, { fontWeight: '600', flexShrink: 1, ...ELLIPSIS })}>{row().title}</Text>
                      <If when={Boolean(row().badge)}>
                        <View style={tagBox(desktopGlassInsetFill())}>
                          <Text style={txt(10, p().mutedForeground, { fontWeight: '500' })}>{row().badge ?? ''}</Text>
                        </View>
                      </If>
                    </View>
                    <View style={{ ...ROW, gap: 8, flexShrink: 0 }}>
                      <Text style={txt(12.5, p().foreground, { fontWeight: '600', ...TABULAR })}>
                        {formatInsightsCurrency(row().costUsd, props.currency())}
                      </Text>
                      <Text style={txt(11, p().mutedForeground, { width: 34, textAlign: 'right', ...TABULAR })}>
                        {formatInsightsShare(row().share)}
                      </Text>
                    </View>
                  </View>

                  <View style={{ ...ROW_BETWEEN, gap: 8 }}>
                    <Text style={txt(11, p().mutedForeground, row().leadingIcon ? { flex: 1, minWidth: 0, ...ELLIPSIS } : TABULAR)}>
                      {row().detailLeft}
                    </Text>
                    <Text style={txt(11, p().mutedForeground, { ...TABULAR, flexShrink: 0 })}>{row().detailRight}</Text>
                  </View>

                  <View style={progressTrack(3.5)}>
                    <View style={{ height: '100%', width: shareWidth(), borderRadius: 999, backgroundColor: alphaHex(accent(), 0.85) }} />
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

function LiquidTickMeter(props: {
  windowEntry: DesktopRankedWindow;
  mode: () => 'remaining' | 'usage';
  now: () => number;
  palette: () => UsagePalette;
  reveal: () => number;
}) {
  const p = () => desktopPalette();
  const win = () => props.windowEntry.window;

  const shownPercent = computed(() => {
    const { remainingPercent: rem, usedPercent: used } = props.windowEntry;
    return props.mode() === 'remaining' ? rem ?? (used !== null ? 100 - used : null) : used ?? (rem !== null ? 100 - rem : null);
  });

  const barColor = computed(() => resolveQuotaToneColor(props.windowEntry.remainingPercent, props.palette()));

  const pace = computed(() => {
    props.now();
    const w = win();
    return w.disablePace
      ? null
      : quotaHelpers.calculatePace(props.windowEntry.usedPercent, w.resetAt ?? null, w.windowSeconds ?? null, props.windowEntry.key);
  });

  const paceBadge = computed<{ text: string; color: string } | null>(() => {
    const v = pace();
    if (!v) return null;
    const pal = props.palette();
    if (v.status === 'exhausted') return { text: t('usageInsights.pace.exhausted'), color: resolvePaletteTone(pal.critical, p().error) };
    if (v.status === 'too-fast') return { text: t('usageInsights.pace.fast'), color: resolvePaletteTone(pal.critical, p().error) };
    if (v.status === 'slightly-fast') return { text: t('usageInsights.pace.elevated'), color: resolvePaletteTone(pal.warning, p().warning) };
    return { text: t('usageInsights.pace.onTrack'), color: resolvePaletteTone(pal.safe, p().success) };
  });

  const resetCountdown = computed(() => {
    const w = win();
    if (w.resetAt) {
      const secs = Math.max(0, Math.round((w.resetAt - props.now()) / 1000));
      return secs > 0 ? t('usageInsights.limits.resetsIn', { time: quotaHelpers.formatRemainingTime(secs) }) : t('usageInsights.limits.resettingSoon');
    }
    if (typeof w.resetAfterSeconds === 'number' && w.resetAfterSeconds > 0) {
      return t('usageInsights.limits.resetsIn', { time: quotaHelpers.formatRemainingTime(w.resetAfterSeconds) });
    }
    return w.resetAfterFormatted ?? '';
  });

  const resetClock = computed(() => {
    const w = win();
    return w.resetAt ? quotaHelpers.formatQuotaResetLabel(w.resetAt, w.resetAtFormatted, nativeTimeFormat() ?? 'auto') : w.resetAtFormatted ?? '';
  });

  const label = () => quotaHelpers.formatWindowLabel(props.windowEntry.label);

  const tickMeterSvg = computed(() => {
    const pct = shownPercent();
    if (pct === null) return '';
    const fillFloat = (Math.max(0, Math.min(100, pct)) / 100) * TICK_COUNT;
    const fillColor = barColor();
    const emptyColor = p().dark ? 'rgba(255,255,255,0.085)' : 'rgba(15,23,42,0.08)';
    const w = 320;
    const h = 11;
    const gap = 2.6;
    const cellW = (w - gap * (TICK_COUNT - 1)) / TICK_COUNT;
    let rects = '';
    for (let i = 0; i < TICK_COUNT; i++) {
      const x = (i * (cellW + gap)).toFixed(2);
      const cw = cellW.toFixed(2);
      const rem = fillFloat - i;
      if (rem <= 0) {
        rects += `<rect x="${x}" y="0" width="${cw}" height="${h}" rx="2.6" fill="${emptyColor}"/>`;
      } else {
        const op = rem >= 1 ? 1 : Number((0.35 + rem * 0.65).toFixed(2));
        rects += `<rect x="${x}" y="0" width="${cw}" height="${h}" rx="2.6" fill="${fillColor}" fill-opacity="${op}"/>`;
        rects += `<rect x="${x}" y="0" width="${cw}" height="5" rx="2.2" fill="#ffffff" fill-opacity="${(op * 0.22).toFixed(2)}"/>`;
      }
    }
    return 'data:image/svg+xml,' + encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">${rects}</svg>`,
    );
  });

  const elapsedPct = computed(() => Math.max(0, Math.min(100, Math.round((pace()?.elapsedRatio ?? 0) * 100))));

  return (
    <View style={{ gap: 7 }}>
      {/* Header row: window label + pace pill | right-aligned value */}
      <View style={{ ...ROW_BETWEEN, gap: 10 }}>
        <View style={{ ...ROW, gap: 7, flex: 1, minWidth: 0 }}>
          <Text style={txt(12.5, p().foreground, { fontWeight: '500', ...ELLIPSIS })}>{label()}</Text>
          <If when={paceBadge()}>
            {badge => (
              <View style={pill(glassTint(badge().color, 0.16, 0.12), { paddingHorizontal: 7, paddingVertical: 1.5, flexShrink: 0 })}>
                <Text style={txt(10, badge().color, { fontWeight: '600', ...TABULAR })}>{badge().text}</Text>
              </View>
            )}
          </If>
        </View>
        <Text style={txt(12.5, p().foreground, { fontWeight: '600', ...TABULAR, flexShrink: 0 })}>
          {usageValueLabel(win(), props.mode())}
        </Text>
      </View>

      {/* Track 1: Single-SVG Apple-native segmented Liquid Glass tick meter */}
      <If when={shownPercent() !== null}>
        <View
          role="progressbar"
          accessibilityLabel={label()}
          accessibilityValue={{ min: 0, max: 100, now: shownPercent() ?? 0 }}
          style={{
            width: '100%',
            height: 11,
            transformOrigin: 'left center',
            transform: [{ scaleX: props.reveal() }],
            transitionProperty: 'transform',
            transitionDuration: reduceMotion() ? '10ms' : '320ms',
            transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
          }}
        >
          <Image src={tickMeterSvg()} fadeDuration={0} style={{ width: '100%', height: 11, objectFit: 'fill' }} />
        </View>
      </If>

      {/* Track 2: Elapsed-time cycle hairline directly underneath */}
      <If when={!!pace()}>
        <View
          tooltip={t('usageInsights.limits.elapsedCycleHint')}
          style={progressTrack(3, p().dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(15, 23, 42, 0.065)')}
        >
          <View
            style={{
              height: '100%',
              width: `${elapsedPct()}%`,
              borderRadius: 999,
              backgroundColor: alphaHex(p().mutedForeground, 0.65),
              transformOrigin: 'left center',
              transform: [{ scaleX: props.reveal() }],
              transitionProperty: 'transform',
              transitionDuration: reduceMotion() ? '10ms' : '360ms',
              transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
            }}
          />
        </View>
      </If>

      {/* Reset countdown + clock */}
      <If when={!!resetCountdown() || !!resetClock()}>
        <View style={{ ...ROW_BETWEEN, gap: 8 }}>
          <View style={{ ...ROW, gap: 4, flex: 1, minWidth: 0 }}>
            <Icon name="time" size={11.5} color={p().mutedForeground} opacity={0.78} />
            <Text style={txt(11, p().mutedForeground, { ...TABULAR, ...ELLIPSIS })}>{resetCountdown() || resetClock()}</Text>
          </View>
          <If when={!!resetCountdown() && !!resetClock() && resetCountdown() !== resetClock()}>
            <Text style={txt(11, p().mutedForeground, { opacity: 0.78, ...TABULAR, flexShrink: 0 })}>{resetClock()}</Text>
          </If>
        </View>
      </If>
    </View>
  );
}

function ExpandedQuotaGroup(props: {
  title: () => string;
  badge?: () => string;
  windows: () => Array<[string, UsageWindow]>;
  mode: () => 'remaining' | 'usage';
  now: () => number;
  palette: () => UsagePalette;
  reveal: () => number;
}) {
  const p = () => desktopPalette();
  return (
    <View style={{ borderRadius: 14, padding: 13, backgroundColor: desktopGlassInsetFill(), gap: 10 }}>
      <View style={{ ...ROW_BETWEEN, gap: 8 }}>
        <Text style={txt(12, p().foreground, { fontWeight: '600', flex: 1, ...ELLIPSIS })}>{props.title()}</Text>
        <If when={Boolean(props.badge?.())}>
          <View style={tagBox(desktopGlassInsetFill())}>
            <Text style={txt(10, p().mutedForeground)}>{props.badge?.() ?? ''}</Text>
          </View>
        </If>
      </View>
      <View style={{ gap: 10 }}>
        <Each of={props.windows()} key={pair => pair[0]}>
          {pair => (
            <LiquidTickMeter
              windowEntry={toRankedWindow(pair()[0], pair()[1])}
              mode={props.mode}
              now={props.now}
              palette={props.palette}
              reveal={props.reveal}
            />
          )}
        </Each>
      </View>
    </View>
  );
}

function QuotaLimitCard(props: {
  card: () => DesktopRankedProviderCard;
  expanded: () => boolean;
  onToggleExpanded: () => void;
  mode: () => 'remaining' | 'usage';
  now: () => number;
  palette: () => UsagePalette;
  reveal: () => number;
}) {
  const p = () => desktopPalette();
  const canExpand = computed(() => props.card().accounts.length > 1 || props.card().modelCount > 0);
  const badgeColor = computed(() => resolveQuotaToneColor(props.card().minRemainingPercent, props.palette()));
  const modelEntries = computed(() => Object.entries(props.card().result.usage?.models ?? {}).slice(0, 8));

  return (
    <View
      testID={`desktop-usage-limit-card-${props.card().result.providerId}`}
      style={glassCard(22, {
        flex: 1,
        minWidth: 0,
        padding: 22,
        justifyContent: 'space-between',
        gap: 16,
        ...(props.card().hasLowQuota
          ? {
              backgroundImage: p().dark
                ? `linear-gradient(160deg, ${alphaHex(p().warning, 0.12)} 0%, rgba(255, 255, 255, 0.02) 48%, rgba(0, 0, 0, 0.03) 100%)`
                : `linear-gradient(160deg, ${alphaHex(p().warning, 0.11)} 0%, rgba(255, 255, 255, 0.56) 52%, rgba(255, 255, 255, 0.44) 100%)`,
            }
          : {}),
      })}
    >
      <View style={{ gap: 16 }}>
        {/* Card Header */}
        <View style={{ ...ROW_BETWEEN, gap: 10 }}>
          <View style={{ ...ROW, gap: 11, flex: 1, minWidth: 0 }}>
            <View style={{ width: 36, height: 36, borderRadius: 11, backgroundColor: desktopGlassInsetFill(), ...CENTER, flexShrink: 0 }}>
              <HeaderProviderLogo providerID={props.card().result.providerId.replace(/^magpie:/, '')} />
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <View style={{ ...ROW, gap: 6 }}>
                <Text style={txt(14.5, p().foreground, { fontWeight: '600', letterSpacing: -0.2, flexShrink: 1, ...ELLIPSIS })}>
                  {props.card().result.providerName}
                </Text>
                <If when={props.card().isMagpie}>
                  <View style={tagBox(alphaHex(p().primary, 0.14))}>
                    <Text style={txt(10, p().primary, { fontWeight: '600' })}>Magpie</Text>
                  </View>
                </If>
              </View>
              <If when={props.card().accounts.length > 0}>
                <Text style={txt(11.5, p().mutedForeground, ELLIPSIS)}>
                  {props.card().accounts.length === 1
                    ? [props.card().accounts[0].name, props.card().accounts[0].plan].filter(Boolean).join(' · ')
                    : t('usageInsights.limits.accountCount', { count: props.card().accounts.length })}
                </Text>
              </If>
            </View>
          </View>

          <If when={props.card().minRemainingPercent !== null}>
            <View style={pill(glassTint(badgeColor(), 0.17, 0.13), { paddingHorizontal: 10, paddingVertical: 4, flexShrink: 0 })}>
              <Text style={txt(12, badgeColor(), { fontWeight: '600', ...TABULAR })}>
                {props.mode() === 'remaining'
                  ? `${props.card().minRemainingPercent}% ${t('usageInsights.limits.leftShort')}`
                  : `${100 - props.card().minRemainingPercent!}% ${t('usageInsights.limits.usedShort')}`}
              </Text>
            </View>
          </If>
        </View>

        {/* Card Body: Dual-Track Apple Segmented Tick Meters */}
        <If when={!props.card().result.ok && props.card().primaryWindows.length === 0}>
          <View style={{ borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, backgroundColor: glassTint(p().error, 0.13, 0.08) }}>
            <Text style={txt(12, p().error)}>{props.card().result.error || t('usageInsights.limits.fetchFailed')}</Text>
          </View>
        </If>

        <If when={props.card().result.ok && props.card().primaryWindows.length === 0}>
          <View style={{ borderRadius: 12, paddingHorizontal: 12, paddingVertical: 16, backgroundColor: desktopGlassInsetFill(), alignItems: 'center' }}>
            <Text style={txt(12, p().mutedForeground)}>{t('usageInsights.limits.noActiveWindow')}</Text>
          </View>
        </If>

        <If when={props.card().primaryWindows.length > 0}>
          <View style={{ gap: 14 }}>
            <Each of={props.card().primaryWindows} key={w => w.key}>
              {win => <LiquidTickMeter windowEntry={win()} mode={props.mode} now={props.now} palette={props.palette} reveal={props.reveal} />}
            </Each>
          </View>
        </If>
      </View>

      {/* Expandable Multi-Account or Model Quotas */}
      <If when={canExpand()}>
        <View style={topDivider({ gap: 10 })}>
          <Button
            testID={`desktop-usage-limit-expand-${props.card().result.providerId}`}
            style={{ ...ROW_BETWEEN, paddingHorizontal: 6, paddingVertical: 4, borderRadius: 8, ...DESKTOP_BTN_TRANSITION }}
            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
            onPress={props.onToggleExpanded}
          >
            <Text style={txt(12, p().mutedForeground, { fontWeight: '500' })}>
              {props.card().accounts.length > 1
                ? t('usageInsights.limits.viewAccounts', { count: props.card().accounts.length })
                : t('usageInsights.limits.viewModels', { count: props.card().modelCount })}
            </Text>
            <Icon name={props.expanded() ? 'arrow-up-s' : 'arrow-down-s'} size={15} color={p().mutedForeground} />
          </Button>

          <If when={props.expanded()}>
            <View style={{ gap: 10 }}>
              <If when={props.card().accounts.length > 1}>
                <Each of={props.card().accounts} key={acc => acc.id}>
                  {acc => (
                    <ExpandedQuotaGroup
                      title={() => acc().name || acc().user || acc().id}
                      badge={() => acc().plan ?? ''}
                      windows={() => Object.entries(acc().windows ?? {})}
                      mode={props.mode}
                      now={props.now}
                      palette={props.palette}
                      reveal={props.reveal}
                    />
                  )}
                </Each>
              </If>

              <If when={props.card().accounts.length <= 1 && modelEntries().length > 0}>
                <Each of={modelEntries()} key={entry => entry[0]}>
                  {entry => (
                    <ExpandedQuotaGroup
                      title={() => entry()[0]}
                      windows={() => Object.entries(entry()[1].windows ?? {})}
                      mode={props.mode}
                      now={props.now}
                      palette={props.palette}
                      reveal={props.reveal}
                    />
                  )}
                </Each>
              </If>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

function GlassActivityHeatmap(props: {
  cells: () => UsageAnalyticsHeatmapCell[];
  activeDays: () => number;
  currentStreakDays: () => number;
  longestStreakDays: () => number;
  backfilling: () => boolean;
  currency: () => UsageAnalyticsCurrency;
}) {
  const p = () => desktopPalette();
  const [hm, setHm] = createStore({ hovered: null as UsageAnalyticsHeatmapCell | null, gridWidth: 800 });

  const weeks = computed(() => {
    const all = props.cells();
    const cols: UsageAnalyticsHeatmapCell[][] = [];
    for (let i = 0; i < all.length; i += 7) cols.push(all.slice(i, i + 7));
    return cols;
  });

  const gridMetrics = computed(() => {
    const numCols = Math.max(1, weeks().length);
    const gap = 3;
    const cell = Math.max(6, Math.min(15, (Math.max(240, hm.gridWidth()) - gap * (numCols - 1)) / numCols));
    return { numCols, gap, cell, totalW: numCols * cell + (numCols - 1) * gap, totalH: 7 * cell + 6 * gap };
  });

  const heatmapSvg = computed(() => {
    const cols = weeks();
    const { gap, cell, totalW, totalH } = gridMetrics();
    const activeDate = hm.hovered()?.date ?? null;
    const ringColor = alphaHex(p().foreground, 0.85);
    const cStr = cell.toFixed(2);
    const rx = Math.min(3, cell * 0.26).toFixed(2);
    let rects = '';
    for (let colIdx = 0; colIdx < cols.length; colIdx++) {
      const col = cols[colIdx];
      const x = (colIdx * (cell + gap)).toFixed(2);
      for (let rowIdx = 0; rowIdx < col.length; rowIdx++) {
        const item = col[rowIdx];
        const y = (rowIdx * (cell + gap)).toFixed(2);
        const stroke = activeDate === item.date ? ` stroke="${ringColor}" stroke-width="1.2"` : '';
        rects += `<rect x="${x}" y="${y}" width="${cStr}" height="${cStr}" rx="${rx}" fill="${heatmapCellColor(item.level)}"${stroke}/>`;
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
    const target = hit ? cols[hit.column]?.[hit.row] ?? null : null;
    if (hm.hovered()?.date !== target?.date) setHm('hovered', target);
  }

  const statItem = (label: string, value: () => string) => (
    <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 5 }}>
      <Text style={txt(12, p().mutedForeground)}>{label}</Text>
      <Text style={txt(12.5, p().foreground, { fontWeight: '600', ...TABULAR })}>{value()}</Text>
    </View>
  );

  return (
    <View testID="desktop-usage-heatmap-card" style={glassCard(22, { padding: 22, gap: 14 })}>
      <View style={{ ...ROW_BETWEEN, flexWrap: 'wrap', gap: 10 }}>
        <View style={{ gap: 2 }}>
          <Text style={txt(14, p().foreground, { fontWeight: '600', letterSpacing: -0.2 })}>{t('usageInsights.heatmap.title')}</Text>
          <Text style={txt(12, p().mutedForeground)}>{t('usageInsights.heatmap.hoverHint')}</Text>
        </View>

        <View style={{ ...ROW_WRAP, gap: 14 }}>
          <If when={props.backfilling()}>
            <View style={pill(alphaHex(p().primary, 0.14), { ...ROW, gap: 6, paddingHorizontal: 10, paddingVertical: 4 })}>
              <DesktopSpinner name="refresh" size={11} color={p().primary} />
              <Text style={txt(11, p().primary, { fontWeight: '500' })}>{t('usageInsights.status.backfilling')}</Text>
            </View>
          </If>
          {statItem(t('usageInsights.heatmap.activeDays'), () => String(props.activeDays()))}
          {statItem(t('usageInsights.heatmap.currentStreak'), () => `${props.currentStreakDays()}d`)}
          {statItem(t('usageInsights.heatmap.longestStreak'), () => `${props.longestStreakDays()}d`)}
        </View>
      </View>

      {/* Single-SVG 53-week grid (424× fewer native views, retina-sharp, interactive pointer hover) */}
      <View
        style={{ width: '100%', height: Math.ceil(gridMetrics().totalH), justifyContent: 'center' }}
        onLayout={e => {
          const nextW = e.bounds?.size?.width;
          if (typeof nextW === 'number' && nextW > 100) {
            const quantized = Math.round(nextW / 16) * 16;
            if (quantized !== untracked(hm.gridWidth)) setHm('gridWidth', quantized);
          }
        }}
        onMouseMove={e => handlePointerMove(e.position.x, e.position.y)}
        onMouseLeave={() => setHm('hovered', null)}
      >
        <If when={weeks().length > 0}>
          <Image src={heatmapSvg()} fadeDuration={0} style={{ width: gridMetrics().totalW, height: gridMetrics().totalH, objectFit: 'contain' }} />
        </If>
      </View>

      {/* Hover readout + intensity legend */}
      <View style={{ ...ROW_BETWEEN, flexWrap: 'wrap', gap: 10 }}>
        <View style={{ minHeight: 16, justifyContent: 'center' }}>
          <If
            when={hm.hovered() !== null}
            else={<Text style={txt(11.5, p().mutedForeground)}>{t('usageInsights.heatmap.hoverHint')}</Text>}
          >
            <Text style={txt(11.5, p().mutedForeground, TABULAR)}>
              {`${hm.hovered()?.date ?? ''} · ${formatInsightsCurrency(hm.hovered()?.costUsd ?? 0, props.currency())} · ${formatInsightsCompact(hm.hovered()?.totalTokens ?? 0)} ${t('usageInsights.units.tokens')} · ${hm.hovered()?.sessions ?? 0} ${t('usageInsights.units.sessions')}`}
            </Text>
          </If>
        </View>

        <View style={{ ...ROW, gap: 5 }}>
          <Text style={txt(11, p().mutedForeground)}>{t('usageInsights.heatmap.less')}</Text>
          <Each of={HEATMAP_LEGEND_LEVELS} key={lvl => lvl}>
            {lvl => <View style={{ width: 10, height: 10, borderRadius: 2.5, backgroundColor: heatmapCellColor(lvl()) }} />}
          </Each>
          <Text style={txt(11, p().mutedForeground)}>{t('usageInsights.heatmap.more')}</Text>
        </View>
      </View>
    </View>
  );
}

/**
 * Electron-aligned, Apple macOS 26 Liquid Glass Desktop Usage & Limits view
 * (`用量统计` + `套餐额度`). Shares the single-owner `createUsageInsightsController`.
 */
export function DesktopUsageView() {
  const p = () => desktopPalette();
  const lane = createScopeLane({ requireLifecycleActive: false });
  const pageActive = createActive();
  const initialOp = lane.lane();
  const hostKey = hostCacheKey(lane.identityKey);

  void loadUsageCurrencyPreference();

  const owner = createUsageInsightsController({
    send: initialOp?.request ?? (async () => { throw new Error('Runtime changed'); }),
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

  // Restore last selected sub-tab across main-tab switches
  if (rememberedDesktopUsageTab !== owner.state().segment) owner.setSegment(rememberedDesktopUsageTab);

  const [ui, setUi] = createStore({
    spendChartMode: 'cost' as 'cost' | 'tokens',
    activityChartMode: 'turns' as 'turns' | 'sessions',
    manualRefreshing: false,
    reveal: reduceMotion() ? 1 : 0.08,
  });
  const expandedProviders = createKeySet<string>();
  const revealTimer = createTimeout();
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
    triggerReveal();
    try { await owner.refreshAll(); } finally { setUi('manualRefreshing', false); }
  }

  function switchSegment(next: UsageInsightsSegment) {
    rememberedDesktopUsageTab = next;
    owner.setSegment(next);
    scroll?.scrollTo?.({ y: 0, animated: false });
    triggerReveal();
  }

  // Electron-aligned keyboard shortcuts (1/2/3/4 range, u/l tab, r refresh)
  const setRangeAndReveal = (r: UsageAnalyticsRange) => { owner.setRange(r); triggerReveal(); };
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

  const palette = computed(() => usageSemanticPalette(nativeAppearance.current(), colorScheme()));
  const rankedCards = computed(() => rankDesktopQuotaProviders(s.usage().results));
  const lowQuotaCount = computed(() => rankedCards().filter(card => card.hasLowQuota).length);
  const magpieCount = computed(() => rankedCards().filter(card => card.isMagpie).length);
  const visibleQuotaCards = computed<DesktopRankedProviderCard[]>(() =>
    s.limitsFilter() === 'low' ? rankedCards().filter(c => c.hasLowQuota) : s.limitsFilter() === 'magpie' ? rankedCards().filter(c => c.isMagpie) : rankedCards(),
  );

  // Responsive 2-column grids (matches Electron lg:grid-cols-2 / md:grid-cols-2)
  const contentWidth = computed(() => Math.max(480, (windowSize().width || 1280) - (desktopState.sidebarOpen() ? desktopState.sidebarWidth() : 0)));
  const isTwoColOverview = computed(() => contentWidth() >= 840);
  const isTwoColLimits = computed(() => contentWidth() >= 720);
  const showUpdatedTimestamp = computed(() => contentWidth() >= 900);

  const quotaCardRows = computed(() => {
    const list = visibleQuotaCards();
    if (!isTwoColLimits()) return list.map(card => [card]);
    const rows: DesktopRankedProviderCard[][] = [];
    for (let i = 0; i < list.length; i += 2) rows.push(list.slice(i, i + 2));
    return rows;
  });

  const isRefreshing = computed(() => ui.manualRefreshing() || s.analyticsRefreshing() || s.analyticsLoading() || s.usage().refreshing);

  const lastUpdatedText = computed(() => {
    const ts = s.segment() === 'limits'
      ? s.usage().results.reduce<number | null>((latest, r) => (r.fetchedAt && (!latest || r.fetchedAt > latest) ? r.fetchedAt : latest), null)
      : s.analytics()?.meta.lastSyncedAt ?? s.analytics()?.meta.generatedAt ?? null;
    return ts && Number.isFinite(ts) ? formatTimeForLocale(ts, nativeTimeFormat() ?? 'auto', intlLocale(), { fallback: '' }) : '';
  });

  const tabOptions = computed<readonly GlassSegmentOption<UsageInsightsSegment>[]>(() => [
    { value: 'overview', label: t('usageInsights.tabs.overview'), testID: 'desktop-usage-tab-overview' },
    { value: 'limits', label: t('usageInsights.tabs.limits'), badge: lowQuotaCount() > 0 ? lowQuotaCount() : null, testID: 'desktop-usage-tab-limits' },
  ]);
  const rangeOptions = computed<readonly GlassSegmentOption<UsageAnalyticsRange>[]>(() => [
    { value: '24h', label: t('usageInsights.range.24h'), testID: 'desktop-usage-range-24h' },
    { value: '7d', label: t('usageInsights.range.7d'), testID: 'desktop-usage-range-7d' },
    { value: '30d', label: t('usageInsights.range.30d'), testID: 'desktop-usage-range-30d' },
    { value: '90d', label: t('usageInsights.range.90d'), testID: 'desktop-usage-range-90d' },
  ]);
  const groupByOptions = computed<readonly GlassSegmentOption<UsageAnalyticsGroupBy>[]>(() => [
    { value: 'total', label: t('usageInsights.groupBy.total'), testID: 'desktop-usage-groupby-total' },
    { value: 'provider', label: t('usageInsights.groupBy.provider'), testID: 'desktop-usage-groupby-provider' },
    { value: 'model', label: t('usageInsights.groupBy.model'), testID: 'desktop-usage-groupby-model' },
    { value: 'project', label: t('usageInsights.groupBy.project'), testID: 'desktop-usage-groupby-project' },
  ]);
  const currencyOptions = computed<readonly GlassSegmentOption<UsageAnalyticsCurrency>[]>(() => [
    { value: 'USD', label: '$ USD', testID: 'desktop-usage-currency-usd' },
    { value: 'CNY', label: '¥ CNY', testID: 'desktop-usage-currency-cny' },
  ]);
  const spendModeOptions = computed<readonly GlassSegmentOption<'cost' | 'tokens'>[]>(() => [
    { value: 'cost', label: t('usageInsights.metrics.cost') },
    { value: 'tokens', label: t('usageInsights.metrics.tokens') },
  ]);
  const activityModeOptions = computed<readonly GlassSegmentOption<'turns' | 'sessions'>[]>(() => [
    { value: 'turns', label: t('usageInsights.metrics.turns') },
    { value: 'sessions', label: t('usageInsights.metrics.sessions') },
  ]);
  const limitsFilterOptions = computed<readonly GlassSegmentOption<UsageLimitsFilter>[]>(() => [
    { value: 'all', label: `${t('usageInsights.limits.filterAll')} ${rankedCards().length}`, testID: 'desktop-usage-limits-filter-all' },
    { value: 'low', label: `${t('usageInsights.limits.filterLow')} ${lowQuotaCount()}`, testID: 'desktop-usage-limits-filter-low' },
    ...(magpieCount() > 0 ? [{ value: 'magpie' as const, label: `Magpie ${magpieCount()}`, testID: 'desktop-usage-limits-filter-magpie' }] : []),
  ]);
  const limitsModeOptions = computed<readonly GlassSegmentOption<'remaining' | 'usage'>[]>(() => [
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

  const tokenBreakdown = computed(() => {
    const summary = s.analytics()?.summary;
    if (!summary || summary.totalTokens <= 0) return [];
    const total = summary.totalTokens;
    return [
      { key: 'input', label: t('usageInsights.tokens.input'), value: summary.inputTokens, pct: (summary.inputTokens / total) * 100, color: p().primary },
      { key: 'output', label: t('usageInsights.tokens.output'), value: summary.outputTokens, pct: (summary.outputTokens / total) * 100, color: p().info },
      { key: 'reasoning', label: t('usageInsights.tokens.reasoning'), value: summary.reasoningTokens, pct: (summary.reasoningTokens / total) * 100, color: p().warning },
      { key: 'cacheRead', label: t('usageInsights.tokens.cacheRead'), value: summary.cacheReadTokens, pct: (summary.cacheReadTokens / total) * 100, color: p().success },
    ].filter(seg => seg.value > 0);
  });

  const modelLeaderboardEntries = computed<LeaderboardEntry[]>(() =>
    (s.analytics()?.models ?? []).slice(0, 8).map(row => {
      const selected = s.model() === row.id;
      return {
        key: `${row.providerId}:${row.id}`,
        title: row.label,
        badge: row.providerLabel,
        costUsd: row.costUsd,
        share: row.share,
        detailLeft: `${formatInsightsCompact(row.totalTokens)} ${t('usageInsights.units.tokens')} · ${row.turns} ${t('usageInsights.units.turns')}`,
        detailRight: `${row.sessions} ${t('usageInsights.units.sessions')}`,
        selected,
        onPress: () => { owner.setModel(selected ? null : row.id); triggerReveal(); },
      };
    }),
  );

  const projectLeaderboardEntries = computed<LeaderboardEntry[]>(() =>
    (s.analytics()?.projects ?? []).slice(0, 8).map(row => {
      const selected = Boolean(row.dir) && s.project() === row.dir;
      return {
        key: row.dir || '__unknown__',
        title: row.label,
        leadingIcon: 'folder-open',
        costUsd: row.costUsd,
        share: row.share,
        detailLeft: row.dir || t('usageInsights.leaderboards.unknownProject'),
        detailRight: `${formatInsightsCompact(row.totalTokens)} · ${row.sessions} ${t('usageInsights.units.sessions')}`,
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

  const formatCost = (v: number) => formatInsightsCurrency(v, s.currency());
  const formatTokens = (v: number) => formatInsightsCompact(v);
  const formatInt = (v: number) => Math.round(v).toLocaleString();

  const ambientAuraImage = computed(() => {
    const pal = p();
    return `radial-gradient(circle at 18% 0%, ${glassTint(pal.primary, 0.16, 0.11)} 0%, transparent 62%), radial-gradient(circle at 82% 0%, ${glassTint(pal.info, 0.13, 0.09)} 0%, transparent 64%), radial-gradient(circle at 52% 0%, ${glassTint(pal.success, 0.07, 0.05)} 0%, transparent 58%)`;
  });

  const efficiencyStat = (label: string, value: () => string) => (
    <View style={{ flex: 1, gap: 3 }}>
      <Text style={txt(11, p().mutedForeground)}>{label}</Text>
      <Text style={txt(14, p().foreground, { fontWeight: '600', ...TABULAR })}>{value()}</Text>
    </View>
  );

  return (
    <View testID="desktop-usage-view" style={{ flex: 1, position: 'relative', flexDirection: 'column', backgroundColor: p().background, overflow: 'hidden' }}>
      {/* Translucent Atmospheric Aura behind Liquid Glass Cards (seamless vertical fade) */}
      <View
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          height: 460,
          ...(platform.os === 'macos'
            ? {
                backgroundImage: ambientAuraImage(),
                maskImage: 'linear-gradient(180deg, rgba(0, 0, 0, 1) 0%, rgba(0, 0, 0, 0.5) 45%, rgba(0, 0, 0, 0) 100%)',
              }
            : {
                backgroundImage: `linear-gradient(180deg, ${desktopColorWithAlpha(p().background, 0)} 0%, ${desktopColorWithAlpha(p().background, 0.5)} 45%, ${p().background} 100%), ${ambientAuraImage()}`,
              }),
          pointerEvents: 'none',
        }}
      />

      {/* Sticky 48px Glass Titlebar (Title left | Segmented Switch center | Actions right) */}
      <View
        desktop={{ windowDrag: true }}
        style={{
          height: DESKTOP_GEOMETRY.headerHeight,
          paddingLeft: desktopState.sidebarOpen() ? 20 : desktopLeftControlsClearance(),
          paddingRight: 16,
          borderBottomWidth: 0.5,
          borderBottomColor: desktopGlassDividerColor(),
          backgroundColor: p().dark ? 'rgba(26, 26, 26, 0.72)' : 'rgba(255, 255, 255, 0.74)',
          backdropFilter: platform.os !== 'android' ? 'blur(22px) saturate(1.4)' : undefined,
          ...ROW_BETWEEN,
          gap: 12,
          zIndex: 15,
        }}
      >
        {/* Left: Icon + Title */}
        <View desktop={{ windowDrag: false }} style={{ ...ROW, gap: 10, minWidth: 120, flex: 1 }}>
          <View style={{ width: 28, height: 28, borderRadius: 9, backgroundColor: glassTint(p().primary, 0.16, 0.10), ...CENTER, flexShrink: 0 }}>
            <Icon name="bar-chart-2" size={15} color={p().primary} />
          </View>
          <Text style={txt(14, p().foreground, { fontWeight: '600', letterSpacing: -0.2, ...ELLIPSIS })}>{t('usageInsights.title')}</Text>
        </View>

        {/* Center: Floating Liquid Glass Tab Switcher */}
        <View desktop={{ windowDrag: false }} style={CENTER}>
          <GlassSegmentedControl<UsageInsightsSegment> options={tabOptions} value={s.segment} onChange={switchSegment} ariaLabel={t('usageInsights.tabs.ariaLabel')} />
        </View>

        {/* Right: Updated time + Refresh + Usage Settings + Window Controls */}
        <View desktop={{ windowDrag: false }} style={{ ...ROW, justifyContent: 'flex-end', gap: 6, minWidth: 120, flex: 1 }}>
          <If when={showUpdatedTimestamp() && !!lastUpdatedText()}>
            <Text style={txt(11, p().mutedForeground, { ...TABULAR, marginRight: 4 })}>
              {t('usageInsights.status.updatedAt', { time: lastUpdatedText() })}
            </Text>
          </If>

          <Button
            testID="desktop-usage-refresh"
            tooltip={t('usageInsights.actions.refresh')}
            accessibilityLabel={t('usageInsights.actions.refresh')}
            style={{ ...ICON_BTN_STYLE, ...desktopSpringTransition() }}
            hoverStyle={desktopIconSpringHoverStyle(desktopGlassHoverFill())}
            activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
            onPress={() => { void handleRefresh(); }}
          >
            <DesktopSpringRefreshIcon
              size={15}
              color={isRefreshing() ? p().primary : p().mutedForeground}
              spinning={isRefreshing}
              spinTrigger={refreshSpin}
            />
          </Button>

          <Button
            testID="desktop-usage-settings"
            tooltip={t('usageInsights.actions.settings')}
            accessibilityLabel={t('usageInsights.actions.settings')}
            style={{ ...ICON_BTN_STYLE, ...desktopSpringTransition() }}
            hoverStyle={desktopIconSpringHoverStyle(desktopGlassHoverFill())}
            activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
            onPress={() => desktopOpenSettings({ page: 'usage' })}
          >
            <Icon name="settings-3" size={15.5} color={p().mutedForeground} />
          </Button>

          <DesktopWindowsWindowControls visible />
        </View>
      </View>

      {/* Main Scroll Canvas (centered maxWidth 1160px) */}
      <Scroll
        testID="desktop-usage-scroll"
        ref={scroll}
        style={{ flex: 1 }}
        contentStyle={{ paddingHorizontal: 28, paddingTop: 20, paddingBottom: 40, alignItems: 'center' }}
      >
        <View style={{ width: '100%', maxWidth: 1160, gap: 16 }}>
          {/* ============================================================== */}
          {/* TAB 1: USAGE OVERVIEW (用量统计)                               */}
          {/* ============================================================== */}
          <If when={s.segment() === 'overview'}>
            <View testID="desktop-usage-overview-panel" style={{ gap: 16 }}>
              {/* Floating Liquid Glass Filter Strip */}
              <View style={glassControlBar()}>
                <View style={{ ...ROW_WRAP, gap: 8 }}>
                  <GlassSegmentedControl<UsageAnalyticsRange> options={rangeOptions} value={s.range} onChange={setRangeAndReveal} size="sm" ariaLabel={t('usageInsights.filters.range')} />
                  <GlassFilterPopover
                    testID="desktop-usage-filter-provider"
                    label={t('usageInsights.filters.provider')}
                    activeLabel={activeProviderLabel}
                    hasSelection={() => Boolean(s.provider())}
                    items={providerFilterItems}
                    selectedValue={() => s.provider() ?? ''}
                    onSelect={v => { owner.setProvider(v || null); triggerReveal(); }}
                  />
                  <GlassFilterPopover
                    testID="desktop-usage-filter-project"
                    label={t('usageInsights.filters.project')}
                    activeLabel={activeProjectLabel}
                    hasSelection={() => Boolean(s.project())}
                    items={projectFilterItems}
                    selectedValue={() => s.project() ?? ''}
                    onSelect={v => { owner.setProject(v || null); triggerReveal(); }}
                  />
                  <If when={Boolean(s.model())}>
                    <Button
                      testID="desktop-usage-clear-model"
                      style={pill(glassTint(p().primary, 0.20, 0.12), { height: 30, paddingHorizontal: 10, ...ROW, gap: 5, ...DESKTOP_BTN_TRANSITION })}
                      hoverStyle={{ backgroundColor: glassTint(p().primary, 0.28, 0.18) }}
                      onPress={() => { owner.setModel(null); triggerReveal(); }}
                    >
                      <Text style={txt(11.5, p().primary, { fontWeight: '600', maxWidth: 148, ...ELLIPSIS })}>{s.model() ?? ''}</Text>
                      <Icon name="close" size={11.5} color={p().primary} />
                    </Button>
                  </If>
                  <If when={hasActiveFilters()}>
                    <Button
                      testID="desktop-usage-reset-filters"
                      style={{ height: 30, paddingHorizontal: 9, borderRadius: 999, ...ROW, gap: 4, ...DESKTOP_BTN_TRANSITION }}
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      onPress={() => { owner.resetFilters(); triggerReveal(); }}
                    >
                      <Icon name="close" size={12} color={p().mutedForeground} />
                      <Text style={txt(11.5, p().mutedForeground, { fontWeight: '500' })}>{t('usageInsights.filters.reset')}</Text>
                    </Button>
                  </If>
                </View>

                <View style={{ ...ROW_WRAP, gap: 8 }}>
                  <GlassSegmentedControl<UsageAnalyticsGroupBy>
                    options={groupByOptions}
                    value={s.groupBy}
                    onChange={g => { owner.setGroupBy(g); triggerReveal(); }}
                    size="sm"
                    ariaLabel={t('usageInsights.filters.groupBy')}
                  />
                  <GlassSegmentedControl<UsageAnalyticsCurrency>
                    options={currencyOptions}
                    value={s.currency}
                    onChange={c => setUsageDisplayCurrency(c)}
                    size="sm"
                    ariaLabel={t('usageInsights.filters.currency')}
                  />
                </View>
              </View>

              {/* Analytics Error Banner (preserves prior snapshot) */}
              <If when={s.analyticsError()}>
                <View role="alert" style={{ borderRadius: 16, paddingHorizontal: 16, paddingVertical: 11, backgroundColor: glassTint(p().error, 0.14, 0.09), ...ROW_BETWEEN, gap: 12 }}>
                  <View style={{ ...ROW, gap: 8, flex: 1 }}>
                    <Icon name="alert" size={15} color={p().error} />
                    <Text style={txt(12.5, p().error, { flex: 1 })}>{t('usageInsights.error.analyticsFailed')}</Text>
                  </View>
                  <Button
                    style={pill(desktopGlassInsetFill(), { height: 28, paddingHorizontal: 11, ...CENTER, ...DESKTOP_BTN_TRANSITION })}
                    hoverStyle={{ backgroundColor: desktopGlassActiveFill() }}
                    onPress={() => { void owner.fetchAnalytics(true); }}
                  >
                    <Text style={txt(12, p().foreground, { fontWeight: '600' })}>{t('usageInsights.actions.retry')}</Text>
                  </Button>
                </View>
              </If>

              {/* Initial Loading Glass Skeleton */}
              <If when={s.analyticsLoading() && !s.analytics()}>
                <GlassSkeletonGrid twoCol={isTwoColOverview} height={310} />
              </If>

              {/* No Local OpenCode DB Empty State */}
              <If when={s.analytics()?.meta.emptyReason === 'no_opencode_db'}>
                <GlassEmptyCard icon="database-2" title={t('usageInsights.empty.noDbTitle')} description={t('usageInsights.empty.noDbDescription')} titleMarginTop={2} />
              </If>

              {/* Main Analytics Content */}
              <If when={Boolean(s.analytics()) && s.analytics()!.meta.emptyReason !== 'no_opencode_db'}>
                <View style={{ gap: 16 }}>
                  {/* 2-Column Hero Measure Cards */}
                  <View style={{ flexDirection: isTwoColOverview() ? 'row' : 'column', gap: 16 }}>
                    {/* Hero 1: Spend & Tokens */}
                    <HeroMetricCard<'cost' | 'tokens'>
                      cardTestID="desktop-usage-hero-spend-card"
                      valueTestID="desktop-usage-hero-spend"
                      title={t('usageInsights.cards.spendAndTokens')}
                      delta={() => (ui.spendChartMode() === 'cost' ? s.analytics()?.previousPeriod?.costDeltaPct : s.analytics()?.previousPeriod?.tokensDeltaPct)}
                      primaryValue={() =>
                        ui.spendChartMode() === 'cost'
                          ? formatInsightsCurrency(s.analytics()!.summary.costUsd, s.currency())
                          : formatInsightsCompact(s.analytics()!.summary.totalTokens)
                      }
                      secondaryValue={() =>
                        ui.spendChartMode() === 'cost'
                          ? `${formatInsightsCompact(s.analytics()!.summary.totalTokens)} ${t('usageInsights.units.tokens')}`
                          : formatInsightsCurrency(s.analytics()!.summary.costUsd, s.currency())
                      }
                      modeOptions={spendModeOptions}
                      mode={ui.spendChartMode}
                      onModeChange={m => { setUi('spendChartMode', m); triggerReveal(); }}
                      buckets={() => s.analytics()?.buckets ?? []}
                      series={() => s.analytics()?.series ?? []}
                      formatChartValue={v => (ui.spendChartMode() === 'cost' ? formatCost(v) : formatTokens(v))}
                      refreshing={s.analyticsRefreshing}
                      reveal={ui.reveal}
                      footer={
                        /* Compact Token Composition Bar */
                        <If when={tokenBreakdown().length > 0}>
                          <View style={topDivider({ gap: 9 })}>
                            <View style={{ ...progressTrack(6, desktopGlassInsetFill()), flexDirection: 'row', gap: 1.5 }}>
                              <Each of={tokenBreakdown()} key={seg => seg.key}>
                                {seg => (
                                  <View style={{ flexGrow: Math.max(1, Math.round(seg().pct * 10)), height: '100%', borderRadius: 999, backgroundColor: seg().color }} />
                                )}
                              </Each>
                            </View>
                            <View style={{ ...ROW_BETWEEN, flexWrap: 'wrap', gap: 8 }}>
                              <View style={{ ...ROW_WRAP, gap: 10 }}>
                                <Each of={tokenBreakdown()} key={seg => seg.key}>
                                  {seg => (
                                    <View style={{ ...ROW, gap: 4 }}>
                                      <View style={dot(6, seg().color)} />
                                      <Text style={txt(11, p().mutedForeground)}>{seg().label}</Text>
                                      <Text style={txt(11, p().foreground, { fontWeight: '600', ...TABULAR })}>{formatInsightsCompact(seg().value)}</Text>
                                    </View>
                                  )}
                                </Each>
                              </View>
                              <View style={{ ...ROW, gap: 4 }}>
                                <Text style={txt(11, p().mutedForeground)}>{t('usageInsights.tokens.cacheHit')}</Text>
                                <Text style={txt(11.5, p().success, { fontWeight: '600', ...TABULAR })}>
                                  {`${Math.round(s.analytics()!.summary.cacheHitRate * 100)}%`}
                                </Text>
                              </View>
                            </View>
                          </View>
                        </If>
                      }
                    />

                    {/* Hero 2: Sessions & Turns */}
                    <HeroMetricCard<'turns' | 'sessions'>
                      cardTestID="desktop-usage-hero-activity-card"
                      valueTestID="desktop-usage-hero-activity"
                      title={t('usageInsights.cards.sessionsAndTurns')}
                      delta={() => (ui.activityChartMode() === 'turns' ? s.analytics()?.previousPeriod?.turnsDeltaPct : s.analytics()?.previousPeriod?.sessionsDeltaPct)}
                      primaryValue={() =>
                        ui.activityChartMode() === 'turns'
                          ? s.analytics()!.summary.turns.toLocaleString()
                          : s.analytics()!.summary.sessions.toLocaleString()
                      }
                      secondaryValue={() =>
                        ui.activityChartMode() === 'turns'
                          ? `${s.analytics()!.summary.sessions.toLocaleString()} ${t('usageInsights.units.sessions')}`
                          : `${s.analytics()!.summary.turns.toLocaleString()} ${t('usageInsights.units.turns')}`
                      }
                      modeOptions={activityModeOptions}
                      mode={ui.activityChartMode}
                      onModeChange={m => { setUi('activityChartMode', m); triggerReveal(); }}
                      buckets={() => s.analytics()?.buckets ?? []}
                      series={() => s.analytics()?.series ?? []}
                      formatChartValue={formatInt}
                      refreshing={s.analyticsRefreshing}
                      reveal={ui.reveal}
                      footer={
                        /* 3-Column Efficiency Strip */
                        <View style={topDivider({ flexDirection: 'row', gap: 12 })}>
                          {efficiencyStat(t('usageInsights.metrics.avgTokensPerTurn'), () => formatInsightsCompact(s.analytics()!.summary.avgTokensPerTurn))}
                          {efficiencyStat(t('usageInsights.metrics.avgCostPerSession'), () => formatInsightsCurrency(s.analytics()!.summary.avgCostPerSession, s.currency()))}
                          {efficiencyStat(t('usageInsights.metrics.activeProviders'), () => String(s.analytics()!.providers.length))}
                        </View>
                      }
                    />
                  </View>

                  {/* 2-Column Drilldown Leaderboards: Models & Projects */}
                  <View style={{ flexDirection: isTwoColOverview() ? 'row' : 'column', gap: 16 }}>
                    {/* Top Models Card */}
                    <LeaderboardCard
                      testID="desktop-usage-models-card"
                      title={t('usageInsights.leaderboards.models')}
                      count={() => s.analytics()!.models.length}
                      accentColor={() => p().primary}
                      currency={s.currency}
                      entries={modelLeaderboardEntries}
                    />
                    {/* Top Projects Card */}
                    <LeaderboardCard
                      testID="desktop-usage-projects-card"
                      title={t('usageInsights.leaderboards.projects')}
                      count={() => s.analytics()!.projects.length}
                      accentColor={() => p().info}
                      currency={s.currency}
                      entries={projectLeaderboardEntries}
                    />
                  </View>

                  {/* Full 53-Week Activity Heatmap */}
                  <GlassActivityHeatmap
                    cells={() => s.analytics()?.heatmap ?? []}
                    activeDays={() => s.analytics()?.summary.activeDays ?? 0}
                    currentStreakDays={() => s.analytics()?.summary.currentStreakDays ?? 0}
                    longestStreakDays={() => s.analytics()?.summary.longestStreakDays ?? 0}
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
            <View testID="desktop-usage-limits-panel" style={{ gap: 16 }}>
              {/* Floating Liquid Glass Controls Bar */}
              <View style={glassControlBar()}>
                <View style={{ ...ROW_WRAP, gap: 10 }}>
                  <GlassSegmentedControl<UsageLimitsFilter>
                    options={limitsFilterOptions}
                    value={s.limitsFilter}
                    onChange={f => owner.setLimitsFilter(f)}
                    size="sm"
                    ariaLabel={t('usageInsights.limits.filterLabel')}
                  />
                  <If when={lowQuotaCount() > 0}>
                    <View style={pill(glassTint(p().warning, 0.16, 0.13), { ...ROW, gap: 6, paddingHorizontal: 10, paddingVertical: 4 })}>
                      <Icon name="alert" size={13} color={p().warning} />
                      <Text style={txt(11.5, p().warning, { fontWeight: '500' })}>{t('usageInsights.limits.lowBanner', { count: lowQuotaCount() })}</Text>
                    </View>
                  </If>
                </View>

                <GlassSegmentedControl<'remaining' | 'usage'>
                  options={limitsModeOptions}
                  value={s.limitsDisplayMode}
                  onChange={m => { owner.setLimitsDisplayMode(m); triggerReveal(); }}
                  size="sm"
                  ariaLabel={t('usageInsights.limits.modeLabel')}
                />
              </View>

              {/* Loading Skeleton Grid */}
              <If when={s.usage().refreshing && rankedCards().length === 0}>
                <GlassSkeletonGrid twoCol={isTwoColLimits} height={196} />
              </If>

              {/* Empty State: No Subscription Quotas Connected */}
              <If when={!s.usage().refreshing && rankedCards().length === 0}>
                <GlassEmptyCard
                  icon="pulse"
                  title={t('usageInsights.limits.emptyTitle')}
                  description={t('usageInsights.limits.emptyDescription')}
                  gap={12}
                  action={
                    <Button
                      testID="desktop-usage-configure-providers"
                      style={pill(p().foreground, { marginTop: 4, height: 34, paddingHorizontal: 16, ...ROW, gap: 7, ...DESKTOP_BTN_TRANSITION })}
                      hoverStyle={{ opacity: 0.88 }}
                      activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                      onPress={() => desktopOpenSettings({ page: 'usage' })}
                    >
                      <Icon name="settings-3" size={14} color={p().background} />
                      <Text style={txt(12.5, p().background, { fontWeight: '600' })}>{t('usageInsights.actions.configureProviders')}</Text>
                    </Button>
                  }
                />
              </If>

              {/* Filter Empty State */}
              <If when={rankedCards().length > 0 && visibleQuotaCards().length === 0}>
                <View style={glassCard(22, { paddingHorizontal: 24, paddingVertical: 44, alignItems: 'center' })}>
                  <Text style={txt(13, p().mutedForeground)}>{t('usageInsights.limits.filterEmpty')}</Text>
                </View>
              </If>

              {/* 2-Column Urgency-Sorted Liquid Glass Quota Cards */}
              <If when={visibleQuotaCards().length > 0}>
                <View style={{ gap: 16 }}>
                  <Each of={quotaCardRows()} key={row => row.map(c => c.result.providerId).join('|')}>
                    {row => (
                      <View style={{ flexDirection: isTwoColLimits() ? 'row' : 'column', gap: 16 }}>
                        <Each of={row()} key={card => card.result.providerId}>
                          {card => (
                            <QuotaLimitCard
                              card={card}
                              expanded={() => expandedProviders.has(card().result.providerId)}
                              onToggleExpanded={() => toggleExpanded(card().result.providerId)}
                              mode={s.limitsDisplayMode}
                              now={() => s.usage().now}
                              palette={palette}
                              reveal={ui.reveal}
                            />
                          )}
                        </Each>
                        {/* Keep odd final card half-width in 2-col grid instead of stretching */}
                        <If when={isTwoColLimits() && row().length === 1}>
                          <View style={{ flex: 1 }} />
                        </If>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>
          </If>
        </View>
      </Scroll>
    </View>
  );
}
