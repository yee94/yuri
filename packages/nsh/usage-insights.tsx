import { Canvas, cleanup, colorScheme, computed, createAnimatedValue, effect, lifecycle, locale, PanResponder, platform, reduceMotion, Scroll, signal, Text, untracked, View, windowSize, type JSX, type ScrollEvent, type ScrollRef, type ViewStyle } from 'nsh';
import { Button } from 'nsh/base';
import { language, t } from './i18n';
import { nativeTimeFormat } from './appearance';
import { chatPressFeedback } from './chat-haptics';
import { Icon } from './Icon';
import { UsageBrandTile } from './usage-brand-mark';
import { loadUsageCurrencyPreference, setUsageDisplayCurrency, usageDisplayCurrency } from './usage-currency';
import { loadUsageInsightsCache, readCachedUsageAnalytics, readCachedUsageQuota, writeCachedUsageAnalytics, writeCachedUsageQuota } from './usage-insights-cache';
import { NativeSheet } from './native-sheet';
import { navigationIconActionClass } from './navigation-actions';
import { createOuterHeaderCollapse, OuterHeader, OuterHeaderAction } from './outer-header';
import { outerHeaderContentTop, outerHeaderHeight } from './outer-header-core';
import { mobileTabHeader, mobileTabHeaderMotion } from '../ui/src/mobile/mobileTabHeaderGeometry';
import { formatTimeForLocale } from '../ui/src/lib/time-format-core';
import type { UsageAnalyticsBucket, UsageAnalyticsCurrency, UsageAnalyticsGroupBy, UsageAnalyticsHeatmapCell, UsageAnalyticsRange } from '../ui/src/types/usageAnalytics';
import type { UsageWindow } from '../ui/src/types/quota';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import {
  SettingsErrorToast,
  SettingsPageActions,
  SettingsSheetLoading,
  settingsPageContent,
  settingsPageLifetime,
  settingsPullToRefresh,
} from './settings-controls';
import { createUsageQuotaHelpers } from './settings-usage-quota';
import { usageValueLabel } from './settings-usage-core';
import { formatCompactQuotaValueLabel } from '../ui/src/lib/quota/compactValueLabel';
import {
  clampUsagePercent,
  createUsageInsightsController,
  formatInsightsCompact,
  formatInsightsCompactOrbCurrency,
  formatInsightsCurrency,
  formatInsightsDelta,
  formatInsightsShare,
  interpolateUsageHeaderScrollY,
  magpieRefreshKey,
  resolveHeatmapGridCell,
  resolveHeatmapWeekDay,
  resolveMagpieRefreshTarget,
  resolveScrubSlotIndex,
  resolveUsageSegmentFromOffset,
  summarizeSeriesShares,
  usageSegmentOffsetX,
  type MagpieRefreshTarget,
  type UsageInsightsSegment,
  type UsageSeriesShare,
  type UsageInsightsState,
  type UsageLimitsFilter,
} from './usage-insights-core';

const intlLocale = () => language() === 'system' ? locale() : language();
const androidUsage = platform.os === 'android';
const usageFontSize = (size: number) => androidUsage ? Math.max(10, Math.round(size * 0.9 * 2) / 2) : size;
const quotaHelpers = createUsageQuotaHelpers({
  t,
  formatTimeForPreference: (timestamp, preference, options) => formatTimeForLocale(timestamp, preference, intlLocale(), options),
  formatDateTimeForPreference: (timestamp, preference, options) => new Date(timestamp).toLocaleString(intlLocale(), {
    ...options,
    hour12: options.hour ? (preference === '12h' ? true : preference === '24h' ? false : undefined) : options.hour12,
  }),
});

/**
 * Dedicated Usage & Limits palette ported 1:1 from docs/mockups/usage-insights.eficy
 * and packages/ui/src/components/usage-insights/usage-insights.css (.yuri-usage.is-ios).
 * Intentionally owns its own palette, borders, shadows, and surfaces rather than the
 * shared semantic theme tokens.
 */
interface InsightsPalette {
  bg: string;
  card: string;
  cardBd: string;
  cardUrgentBd: string;
  cardShadow: string;
  l1: string;
  l2: string;
  l3: string;
  sep: string;
  fill: string;
  fill2: string;
  segBg: string;
  segThumb: string;
  segThumbBd: string;
  segThumbShadow: string;
  chipThumbShadow: string;
  accent: string;
  accent2: string;
  accentText: string;
  accentBg: string;
  accentRing: string;
  good: string;
  goodBg: string;
  warn: string;
  warnBg: string;
  crit: string;
  critBg: string;
  barMuted: string;
  hm: readonly [string, string, string, string, string];
  /** Apple-style start/end pairs per chart series; index 5 is the "Other" bucket. */
  gradients: readonly (readonly [string, string])[];
  heroWash: string;
  heatWash: string;
  urgentWash: string;
}

const INSIGHTS_LIGHT: InsightsPalette = {
  bg: '#f2f2f7',
  card: '#ffffff',
  cardBd: 'rgba(15, 23, 42, 0.09)',
  cardUrgentBd: 'rgba(171, 111, 5, 0.44)',
  cardShadow: '0 10px 30px rgba(15, 23, 42, 0.05), inset 0 1px 0 rgba(255, 255, 255, 0.7)',
  l1: '#16181f',
  l2: 'rgba(22, 24, 31, 0.6)',
  l3: 'rgba(22, 24, 31, 0.38)',
  sep: 'rgba(15, 23, 42, 0.08)',
  fill: 'rgba(15, 23, 42, 0.045)',
  fill2: 'rgba(15, 23, 42, 0.075)',
  segBg: 'rgba(15, 23, 42, 0.06)',
  segThumb: '#ffffff',
  segThumbBd: 'rgba(15, 23, 42, 0.06)',
  segThumbShadow: '0 1px 4px rgba(0, 0, 0, 0.14)',
  chipThumbShadow: '0 1px 2px rgba(0, 0, 0, 0.12)',
  accent: '#1677e5',
  accent2: '#3b9eff',
  accentText: '#0f63c4',
  accentBg: 'rgba(22, 119, 229, 0.1)',
  accentRing: 'rgba(22, 119, 229, 0.45)',
  good: '#16a34a',
  goodBg: 'rgba(22, 163, 74, 0.11)',
  warn: '#c27c00',
  warnBg: 'rgba(255, 199, 61, 0.18)',
  crit: '#e0384b',
  critBg: 'rgba(224, 56, 75, 0.1)',
  barMuted: 'rgba(100, 116, 139, 0.3)',
  hm: ['#ebedf0', '#c6dcf7', '#86b7ef', '#2f86e6', '#0b5cc0'],
  gradients: [
    ['#5aa9ff', '#1f6fe5'],
    ['#ffb067', '#f06a1f'],
    ['#5be08a', '#16a34a'],
    ['#c08bff', '#8b45f0'],
    ['#ffd45c', '#d69a00'],
    ['#a5afc0', '#64748b'],
  ],
  heroWash: 'linear-gradient(155deg, rgba(90, 169, 255, 0.18) 0%, rgba(255, 255, 255, 0) 46%, rgba(255, 176, 103, 0.14) 100%)',
  heatWash: 'linear-gradient(160deg, rgba(22, 119, 229, 0.09) 0%, rgba(255, 255, 255, 0) 55%)',
  urgentWash: 'linear-gradient(200deg, rgba(224, 56, 75, 0.1) 0%, rgba(255, 255, 255, 0) 50%)',
};

const INSIGHTS_DARK: InsightsPalette = {
  bg: '#000000',
  card: '#1c1c1e',
  cardBd: 'rgba(255, 255, 255, 0.08)',
  cardUrgentBd: 'rgba(255, 206, 83, 0.43)',
  cardShadow: '0 16px 40px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.06)',
  l1: '#eef0f6',
  l2: 'rgba(238, 240, 246, 0.58)',
  l3: 'rgba(238, 240, 246, 0.34)',
  sep: 'rgba(255, 255, 255, 0.08)',
  fill: 'rgba(255, 255, 255, 0.05)',
  fill2: 'rgba(255, 255, 255, 0.08)',
  segBg: 'rgba(255, 255, 255, 0.05)',
  segThumb: 'rgba(255, 255, 255, 0.11)',
  segThumbBd: 'rgba(255, 255, 255, 0.06)',
  segThumbShadow: '0 1px 4px rgba(0, 0, 0, 0.2)',
  chipThumbShadow: '0 1px 2px rgba(0, 0, 0, 0.14)',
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
  barMuted: 'rgba(184, 194, 214, 0.3)',
  hm: ['#2b2d31', '#0b3765', '#07539c', '#1685e9', '#68b5ff'],
  gradients: [
    ['#7cc0ff', '#2f8bff'],
    ['#ffc08a', '#ff8a3d'],
    ['#7af0a2', '#2fc766'],
    ['#d3a8ff', '#a863ff'],
    ['#ffe07a', '#f2b300'],
    ['#b8c2d6', '#7c879c'],
  ],
  heroWash: 'linear-gradient(155deg, rgba(47, 139, 255, 0.28) 0%, rgba(28, 28, 30, 0) 50%, rgba(168, 99, 255, 0.2) 100%)',
  heatWash: 'linear-gradient(160deg, rgba(59, 158, 255, 0.16) 0%, rgba(28, 28, 30, 0) 55%)',
  urgentWash: 'linear-gradient(200deg, rgba(255, 107, 122, 0.18) 0%, rgba(28, 28, 30, 0) 50%)',
};

function seriesGradient(palette: InsightsPalette, index: number, key?: string): readonly [string, string] {
  if (key === '__other__' || index < 0) return palette.gradients[5];
  return palette.gradients[index % 5];
}

const linear = (pair: readonly [string, string], angle = '180deg') => `linear-gradient(${angle}, ${pair[0]}, ${pair[1]})`;

function describeModelWindows(
  windows: Record<string, UsageWindow> | undefined,
  mode: 'remaining' | 'usage',
  leftLabel: string,
  usedLabel: string,
): string {
  return Object.entries(windows ?? {})
    .map(([key, win]) => {
      const label = quotaHelpers.formatWindowLabel(win.label || key);
      const rem = clampUsagePercent(win.remainingPercent);
      const used = clampUsagePercent(win.usedPercent);
      const pct = mode === 'remaining'
        ? (rem ?? (used !== null ? 100 - used : null))
        : (used ?? (rem !== null ? 100 - rem : null));
      if (pct === null) return win.valueLabel ? `${label} ${win.valueLabel}` : null;
      return `${label} ${mode === 'remaining' ? leftLabel : usedLabel} ${pct}%`;
    })
    .filter(Boolean)
    .join(' · ');
}

function buildHeatmapWeeks(cells: UsageAnalyticsHeatmapCell[]): Array<Array<UsageAnalyticsHeatmapCell | null>> {
  if (cells.length === 0) return [];
  const leading = new Date(`${cells[0].date}T00:00:00Z`).getUTCDay();
  const slots: Array<UsageAnalyticsHeatmapCell | null> = [...Array<null>(leading).fill(null), ...cells];
  while (slots.length % 7) slots.push(null);
  return Array.from({ length: slots.length / 7 }, (_, idx) => slots.slice(idx * 7, idx * 7 + 7));
}

function DualTrackNativeMeter(props: {
  windowEntry: [string, UsageWindow];
  mode: 'remaining' | 'usage';
  now: number;
  u: () => InsightsPalette;
  wide: () => boolean;
  reveal: () => number;
}) {
  const win = () => props.windowEntry[1];
  const remainingPercent = computed(() => clampUsagePercent(win().remainingPercent));
  const usedPercent = computed(() => clampUsagePercent(win().usedPercent));
  const shownPercent = computed(() => {
    const rem = remainingPercent();
    const used = usedPercent();
    return props.mode === 'remaining'
      ? (rem ?? (used !== null ? 100 - used : null))
      : (used ?? (rem !== null ? 100 - rem : null));
  });
  const animatedPercent = computed(() => {
    const value = shownPercent();
    if (value === null) return null;
    return Math.round(value * props.reveal());
  });
  const low = computed(() => (remainingPercent() ?? 100) <= 20);
  const pace = computed(() => {
    props.now;
    const w = win();
    if (w.disablePace) return null;
    return quotaHelpers.calculatePace(usedPercent(), w.resetAt ?? null, w.windowSeconds ?? null, props.windowEntry[0]);
  });
  const resetCountdown = computed(() => {
    props.now;
    const w = win();
    if (w.resetAt) {
      const secs = Math.max(0, Math.round((w.resetAt - props.now) / 1000));
      return secs > 0 ? quotaHelpers.formatRemainingTime(secs) : t('usageInsights.limits.resettingSoon');
    }
    if (typeof w.resetAfterSeconds === 'number' && w.resetAfterSeconds > 0) {
      return quotaHelpers.formatRemainingTime(w.resetAfterSeconds);
    }
    return w.resetAfterFormatted ?? null;
  });
  const resetClock = computed(() => {
    const w = win();
    const pref = nativeTimeFormat() ?? 'auto';
    if (w.resetAt) {
      return quotaHelpers.formatQuotaResetLabel(w.resetAt, w.resetAtFormatted, pref);
    }
    return w.resetAtFormatted ?? '';
  });
  const label = () => quotaHelpers.formatWindowLabel(win().label || props.windowEntry[0]);
  const paceInfo = computed<{ text: string; tone: 'good' | 'warn' | 'critical' } | null>(() => {
    const p = pace();
    if (!p) return null;
    if (p.status === 'exhausted') return { text: t('usageInsights.pace.exhausted'), tone: 'critical' };
    if (p.status === 'too-fast' || p.status === 'slightly-fast') {
      const tone = p.status === 'too-fast' ? 'critical' : 'warn';
      let text = t(p.status === 'too-fast' ? 'usageInsights.pace.fast' : 'usageInsights.pace.elevated');
      if (props.wide()) {
        const ratePerSecond = p.elapsedSeconds > 0 ? p.usageRatio / p.elapsedSeconds : 0;
        const secondsToExhaust = ratePerSecond > 0 ? (1 - p.usageRatio) / ratePerSecond : Infinity;
        if (secondsToExhaust < p.remainingSeconds) {
          text = `${text} · ${t('usageInsights.pace.exhaustIn', { time: quotaHelpers.formatRemainingTime(Math.round(secondsToExhaust)) })}`;
        }
      }
      return { text, tone };
    }
    return { text: t('usageInsights.pace.onTrack'), tone: 'good' };
  });
  const timeFill = computed(() => {
    const p = pace();
    if (!p) return null;
    return Math.max(0, Math.min(100, Math.round((props.mode === 'remaining' ? 1 - p.elapsedRatio : p.elapsedRatio) * 100 * props.reveal())));
  });

  const paceColors = () => {
    const info = paceInfo();
    const u = props.u();
    if (!info) return { fg: u.good, bg: u.goodBg };
    if (info.tone === 'critical') return { fg: u.crit, bg: u.critBg };
    if (info.tone === 'warn') return { fg: u.warn, bg: u.warnBg };
    return { fg: u.good, bg: u.goodBg };
  };

  return <View class="min-w-0">
    <View class="flex-row items-center justify-between" style={{ gap: 6 }}>
      <Text
        style={{
          flexShrink: 1,
          minWidth: 0,
          fontSize: usageFontSize(props.wide() ? 12 : 11),
          fontWeight: '600',
          color: props.u().l2,
          numberOfLines: 1,
        }}
      >
        {label()}
      </Text>
      <If when={!!paceInfo()}>
        <View
          style={{
            flexShrink: 0,
            paddingHorizontal: props.wide() ? 7 : 6,
            paddingVertical: props.wide() ? 2 : 1.5,
            borderRadius: 999,
            backgroundColor: paceColors().bg,
          }}
        >
          <Text
            style={{
              fontSize: usageFontSize(props.wide() ? 10.5 : 10),
              fontWeight: '600',
              color: paceColors().fg,
              numberOfLines: 1,
            }}
          >
            {paceInfo()!.text}
          </Text>
        </View>
      </If>
    </View>

    <If when={animatedPercent() !== null} else={
      <View class="flex-row items-baseline" style={{ marginTop: 8, gap: 8 }}>
        <Text
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: usageFontSize(props.wide() ? 24 : 20),
            fontWeight: '700',
            color: props.u().l1,
            fontVariant: ['tabular-nums'],
          }}
        >
          {formatCompactQuotaValueLabel(usageValueLabel(win(), props.mode))}
        </Text>
      </View>
    }>
      <View class="flex-row items-baseline" style={{ marginTop: props.wide() ? 4 : 2 }}>
        <Text
          style={{
            fontSize: usageFontSize(props.wide() ? 34 : 24),
            fontWeight: '700',
            lineHeight: usageFontSize(props.wide() ? 36 : 26),
            color: low() ? props.u().warn : props.u().l1,
            fontVariant: ['tabular-nums'],
          }}
        >
          {animatedPercent()}
        </Text>
        <Text
          style={{
            fontSize: usageFontSize(props.wide() ? 16 : 13),
            fontWeight: '600',
            marginLeft: 2,
            color: low() ? props.u().warn : props.u().l1,
          }}
        >
          %
        </Text>
        <Text
          style={{
            flexShrink: 1,
            fontSize: usageFontSize(props.wide() ? 12 : 11),
            marginLeft: props.wide() ? 6 : 4,
            color: props.u().l2,
            numberOfLines: 1,
          }}
        >
          {t(props.mode === 'remaining' ? 'usageInsights.limits.leftShort' : 'usageInsights.limits.usedShort')}
          {win().valueLabel ? ` · ${formatCompactQuotaValueLabel(win().valueLabel!)}` : ''}
        </Text>
      </View>

      <View style={{ marginTop: props.wide() ? 10 : 6, gap: props.wide() ? 6 : 4 }}>
        <View class="flex-row items-center" style={{ gap: props.wide() ? 9 : 0 }}>
          <If when={props.wide()}>
            <Text style={{ fontSize: usageFontSize(10.5), color: props.u().l3, width: 26 }}>
              {t(props.mode === 'remaining' ? 'usageInsights.limits.leftShort' : 'usageInsights.limits.usedShort')}
            </Text>
          </If>
          <View style={{ flex: 1, height: props.wide() ? 21 : 15 }}>
            <Canvas accessible={false} style={{ width: '100%', height: props.wide() ? 21 : 15 }} draw={(cx, { width, height }) => {
              const u = props.u();
              const step = 6.5;
              const tickWidth = 3.5;
              // Ticks sit inside a 3pt band so the time marker can overhang them instead of drawing a second track.
              const inset = 3;
              const count = Math.max(1, Math.ceil(width / step));
              const filled = (animatedPercent() ?? 0) * width / 100;
              const fill = cx.createLinearGradient(0, 0, Math.max(1, width), 0);
              fill.addColorStop(0, low() ? u.crit : u.accent);
              fill.addColorStop(1, low() ? u.warn : u.accent2);
              for (let tick = 0; tick < count; tick++) {
                const x = tick * step;
                const w = Math.min(tickWidth, width - x);
                if (w <= 0) break;
                cx.fillStyle = u.fill2;
                cx.fillRect(x, inset, w, height - inset * 2);
                if (filled > x) {
                  cx.fillStyle = fill;
                  cx.fillRect(x, inset, Math.min(filled - x, w), height - inset * 2);
                }
              }
              const time = timeFill();
              if (time !== null) {
                const markerWidth = 2;
                const x = Math.max(0, Math.min(width - markerWidth, time * width / 100 - markerWidth / 2));
                cx.fillStyle = u.l1;
                cx.beginPath();
                cx.roundRect(x, 0, markerWidth, height, 1);
                cx.fill();
              }
            }} />
          </View>
        </View>
      </View>
    </If>

    <If when={!!resetClock() || !!resetCountdown()}>
      <View class="flex-row flex-wrap items-center" style={{ marginTop: props.wide() ? 8 : 5, columnGap: props.wide() ? 5 : 3, rowGap: 1 }}>
        <If when={!!resetClock()}>
          <Text style={{ fontSize: usageFontSize(props.wide() ? 11.5 : 10.5), color: props.u().l2, fontVariant: ['tabular-nums'] }}>
            {resetClock()}
          </Text>
        </If>
        <If when={!!resetCountdown()}>
          <Text style={{ fontSize: usageFontSize(props.wide() ? 11.5 : 10.5), color: props.u().l3, fontVariant: ['tabular-nums'] }}>
            {resetClock() ? '· ' : ''}{resetCountdown() === t('usageInsights.limits.resettingSoon') ? resetCountdown() : t('usageInsights.limits.resetsIn', { time: resetCountdown()! })}
          </Text>
        </If>
      </View>
    </If>
  </View>;
}

function QuotaWindows(props: Omit<Parameters<typeof DualTrackNativeMeter>[0], 'windowEntry'> & {
  windows: [string, UsageWindow][];
}) {
  return <View class="flex-row flex-wrap justify-between" style={{ rowGap: props.wide() ? 18 : 12 }}>
    <Each of={props.windows} key={entry => entry[0]}>{(entry) => <View style={{ width: props.windows.length === 1 ? '100%' : '47.5%' }}>
      <DualTrackNativeMeter
        windowEntry={entry()}
        mode={props.mode}
        now={props.now}
        u={props.u}
        wide={props.wide}
        reveal={props.reveal}
      />
    </View>}</Each>
  </View>;
}

type ChartSeries = UsageSeriesShare & { gradient: readonly [string, string] };
type CanvasContext = Parameters<Parameters<typeof Canvas>[0]['draw']>[0];

interface BreakdownRow {
  key: string;
  seriesKey: string;
  label: string;
  costUsd: number;
  tokens: number;
  share: number;
  providerId: string | null;
  selected: boolean;
  disabled: boolean;
  onPress: () => void;
}

function DeltaPill(props: { delta: number | null | undefined; u: () => InsightsPalette }) {
  const formatted = computed(() => formatInsightsDelta(props.delta));
  // More spend than the previous period reads as a caution, less as good news.
  const rising = computed(() => (props.delta ?? 0) > 0);
  const tone = () => rising() ? { fg: props.u().warn, bg: props.u().warnBg } : { fg: props.u().good, bg: props.u().goodBg };
  return <If when={!!formatted()}>
    <View class="flex-row items-center" style={{ height: 22, paddingHorizontal: 8, borderRadius: 999, gap: 3, backgroundColor: tone().bg }}>
      <Icon name={rising() ? 'arrow-right-up' : 'arrow-right-down'} size={12} color={tone().fg} />
      <Text style={{ fontSize: usageFontSize(12), fontWeight: '600', color: tone().fg, fontVariant: ['tabular-nums'] }}>
        {formatted()} {t('usageInsights.delta.vsPreviousShort')}
      </Text>
    </View>
  </If>;
}

function PillGroup<T extends string>(props: {
  items: readonly T[];
  value: () => T;
  label: (item: T) => string;
  onChange: (item: T) => void;
  testID?: (item: T) => string;
  u: () => InsightsPalette;
}) {
  return <View class="flex-row items-center" style={{ padding: 2.5, borderRadius: 11, backgroundColor: props.u().fill2, gap: 1, flexShrink: 0 }}>
    <Each of={props.items} key={item => item}>{(item) => {
      const selected = computed(() => props.value() === item());
      return <Button
        testID={props.testID?.(item())}
        class="items-center justify-center"
        style={{
          height: 26,
          paddingHorizontal: 9,
          borderRadius: 8.5,
          backgroundColor: selected() ? props.u().segThumb : 'transparent',
          ...(platform.os === 'android' ? {} : { boxShadow: selected() ? props.u().chipThumbShadow : undefined }),
        }}
        accessibilityState={{ selected: selected() }}
        onPress={() => props.onChange(item())}
      >
        <Text style={{ fontSize: usageFontSize(12), fontWeight: selected() ? '600' : '500', color: selected() ? props.u().l1 : props.u().l2 }}>
          {props.label(item())}
        </Text>
      </Button>;
    }}</Each>
  </View>;
}

const SPEND_PLOT_HEIGHT = 128;
const SPEND_AXIS_WIDTH = 44;

function SpendBarPlot(props: {
  buckets: () => UsageAnalyticsBucket[];
  series: () => ChartSeries[];
  selectedTs: () => number | null;
  onSelect: (ts: number | null) => void;
  formatValue: (usd: number) => string;
  formatAxis: (usd: number) => string;
  reveal: () => number;
  u: () => InsightsPalette;
}) {
  const visibleBuckets = computed(() => {
    const all = props.buckets();
    return all.length > 30 ? all.slice(all.length - 30) : all;
  });
  const plotWidth = signal(0);
  const maxVal = computed(() => visibleBuckets().reduce((max, bucket) => Math.max(max, bucket.totalCostUsd), 0));
  const barGap = computed(() => {
    const count = visibleBuckets().length;
    return count > 16 ? 3 : count > 10 ? 5 : 10;
  });
  const barWidth = computed(() => visibleBuckets().length <= 8 ? 22 : 12);
  const ticks = computed(() => {
    const buckets = visibleBuckets();
    const every = buckets.length <= 8 ? 1 : buckets.length <= 24 ? 4 : 6;
    return buckets.filter((_, index) => index % every === 0 || index === buckets.length - 1);
  });

  let originLocalX = 0;
  let originPageX = 0;
  let touchStarted = false;
  let scrubbed = false;
  let suppressPressUntil = 0;

  const selectAtX = (x: number, toggle: boolean) => {
    const buckets = visibleBuckets();
    const index = resolveScrubSlotIndex(x, plotWidth(), buckets.length, barGap());
    if (index === null) return;
    const bucket = buckets[index];
    if (!bucket) return;
    const current = props.selectedTs();
    if (toggle && current === bucket.ts) {
      props.onSelect(null);
      chatPressFeedback();
      return;
    }
    if (current !== bucket.ts) {
      props.onSelect(bucket.ts);
      chatPressFeedback();
    }
  };

  const pan = PanResponder.create({
    onStartShouldSetPanResponder: (event) => {
      originLocalX = event.locationX;
      originPageX = event.pageX;
      touchStarted = true;
      scrubbed = false;
      return false;
    },
    onMoveShouldSetPanResponder: (_, gesture) => (
      visibleBuckets().length > 0
      && gesture.numberActiveTouches === 1
      && Math.abs(gesture.dx) > 4
      && Math.abs(gesture.dx) > Math.abs(gesture.dy)
    ),
    onPanResponderGrant: (event) => {
      scrubbed = true;
      const x = touchStarted ? originLocalX + (event.pageX - originPageX) : event.locationX;
      selectAtX(x, false);
    },
    onPanResponderMove: (event, gesture) => {
      if (gesture.numberActiveTouches !== 1) return;
      const x = touchStarted ? originLocalX + (event.pageX - originPageX) : event.locationX;
      selectAtX(x, false);
    },
    onPanResponderRelease: () => {
      touchStarted = false;
      suppressPressUntil = performance.now() + 80;
    },
    onPanResponderTerminate: () => {
      touchStarted = false;
      suppressPressUntil = performance.now() + 80;
    },
    onPanResponderTerminationRequest: () => false,
    onShouldBlockNativeResponder: () => true,
  });

  return <If when={visibleBuckets().length > 0 && maxVal() > 0} else={
    <View
      class="items-center justify-center"
      style={{ height: SPEND_PLOT_HEIGHT, borderRadius: 14, borderWidth: 0.5, borderStyle: 'dashed', borderColor: props.u().sep }}
    >
      <Text style={{ fontSize: usageFontSize(12), color: props.u().l3 }}>{t('usageInsights.empty.noRangeData')}</Text>
    </View>
  }>
    <View>
      <View class="flex-row">
        <View
          testID="usage-insights-spend-plot"
          accessibilityLabel={t('usageInsights.cards.spendAndTokens')}
          panActivation={visibleBuckets().length > 0 ? { activeOffsetX: 6, failOffsetY: 10 } : undefined}
          onTouchStart={(event) => {
            originLocalX = event.locationX;
            originPageX = event.pageX;
            touchStarted = true;
            scrubbed = false;
          }}
          {...pan.panHandlers}
          onLayout={(event) => plotWidth.set(event.bounds.size.width)}
          onPress={(event) => {
            if (scrubbed || performance.now() < suppressPressUntil) {
              scrubbed = false;
              return;
            }
            selectAtX(event.position.x, true);
          }}
          style={{ flex: 1, height: SPEND_PLOT_HEIGHT, position: 'relative' }}
        >
          <Each of={[0, 0.5, 1] as const} key={fraction => fraction}>{(fraction) =>
            <View
              accessible={false}
              style={{
                position: 'absolute',
                left: 0,
                right: 0,
                top: Math.min(SPEND_PLOT_HEIGHT - 0.5, SPEND_PLOT_HEIGHT * fraction()),
                borderTopWidth: 0.5,
                borderStyle: 'dashed',
                borderColor: props.u().sep,
                pointerEvents: 'none',
              }}
            />
          }</Each>
          <View class="flex-row items-end" style={{ height: SPEND_PLOT_HEIGHT, gap: barGap(), pointerEvents: 'none' }}>
            <Each of={visibleBuckets()} key={bucket => bucket.ts}>{(bucket) => {
              const selected = computed(() => props.selectedTs() === bucket().ts);
              const dimmed = computed(() => props.selectedTs() !== null && !selected());
              const height = computed(() => {
                const max = maxVal();
                if (max <= 0 || bucket().totalCostUsd <= 0) return 0;
                return Math.max(4, Math.round((bucket().totalCostUsd / max) * SPEND_PLOT_HEIGHT * props.reveal()));
              });
              const segments = computed(() => {
                const total = bucket().totalCostUsd;
                const series = props.series();
                if (total <= 0 || series.length === 0) return [{ key: 'total', gradient: props.u().gradients[0], height: height() }];
                return series
                  .map((item) => ({ key: item.key, gradient: item.gradient, value: bucket().breakdown?.[item.key]?.costUsd ?? 0 }))
                  .filter((segment) => segment.value > 0)
                  .map((segment) => ({ key: segment.key, gradient: segment.gradient, height: Math.max(2.5, (segment.value / total) * height()) }))
                  .reverse();
              });
              return <View
                class="flex-1 h-full justify-end items-center"
                style={{
                  opacity: dimmed() ? 0.3 : 1,
                  backgroundColor: selected() ? props.u().fill : 'transparent',
                  borderRadius: 6,
                }}
              >
                <If when={height() > 0}>
                  <View
                    style={{
                      width: '72%',
                      maxWidth: barWidth(),
                      height: height(),
                      borderRadius: 99,
                      overflow: 'hidden',
                      justifyContent: 'flex-end',
                      gap: 1.5,
                      transform: [{ scaleX: selected() ? 1.16 : 1 }],
                    }}
                  >
                    <Each of={segments()} key={segment => segment.key}>{(segment) =>
                      <View style={{ width: '100%', height: segment().height, borderRadius: 2, backgroundImage: linear(segment().gradient) }} />
                    }</Each>
                  </View>
                </If>
              </View>;
            }}</Each>
          </View>
        </View>

        <View class="justify-between items-end" style={{ width: SPEND_AXIS_WIDTH, height: SPEND_PLOT_HEIGHT + 12, marginTop: -6 }}>
          <Text style={{ fontSize: usageFontSize(10.5), color: props.u().l3, fontVariant: ['tabular-nums'], numberOfLines: 1 }}>{props.formatAxis(maxVal())}</Text>
          <Text style={{ fontSize: usageFontSize(10.5), color: props.u().l3, fontVariant: ['tabular-nums'], numberOfLines: 1 }}>{props.formatAxis(maxVal() / 2)}</Text>
          <Text style={{ fontSize: usageFontSize(10.5), color: props.u().l3, fontVariant: ['tabular-nums'], numberOfLines: 1 }}>0</Text>
        </View>
      </View>

      <View class="flex-row justify-between" style={{ marginTop: 6, marginRight: SPEND_AXIS_WIDTH }}>
        <Each of={ticks()} key={bucket => bucket.ts}>{(bucket) =>
          <Text style={{ fontSize: usageFontSize(11), color: props.u().l3, fontVariant: ['tabular-nums'], numberOfLines: 1 }}>{bucket().label}</Text>
        }</Each>
      </View>
    </View>
  </If>;
}

const YEAR_GAP = 2.5;
const YEAR_CELL = 11;
const ZOOM_CELL = 11;
const ZOOM_GAP = 3.5;

/** Full-year blue-dot activity grid drawn on one Canvas; a tap resolves to the day under the pointer. */
function YearHeatmap(props: {
  cells: () => UsageAnalyticsHeatmapCell[];
  activeDays: () => number;
  streak: () => number;
  formatCost: (usd: number) => string;
  u: () => InsightsPalette;
}) {
  const mode = signal<'year' | 'zoom'>('year');
  const selectedDate = signal<string | null>(null);
  const width = signal(0);
  let zoomScroll: ScrollRef | undefined;

  const weeks = computed(() => buildHeatmapWeeks(props.cells()));
  const columns = computed(() => Math.max(1, weeks().length));
  // The overview keeps one grid and shows the most recent weeks that fit at a legible dot size; zoom still covers the whole year.
  const yearWindow = computed(() => {
    const fit = Math.max(1, Math.floor((width() + YEAR_GAP) / (YEAR_CELL + YEAR_GAP)));
    const count = Math.min(columns(), fit);
    return { start: columns() - count, count };
  });
  const yearCell = computed(() => {
    const { count } = yearWindow();
    return Math.min(YEAR_CELL * 1.3, Math.max(2, (width() - YEAR_GAP * (count - 1)) / count));
  });
  const yearHeight = computed(() => yearCell() * 7 + YEAR_GAP * 6);
  const zoomWidth = computed(() => columns() * (ZOOM_CELL + ZOOM_GAP) - ZOOM_GAP);
  const peak = computed(() => props.cells().reduce((max, cell) => Math.max(max, cell.costUsd), 0));
  const selected = computed(() => {
    const date = selectedDate();
    return date ? props.cells().find((cell) => cell.date === date) ?? null : null;
  });
  const monthFormatter = computed(() => new Intl.DateTimeFormat(intlLocale(), { month: 'short', timeZone: 'UTC' }));
  const dayFormatter = computed(() => new Intl.DateTimeFormat(intlLocale(), { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }));

  const monthMarks = (step: number, limit: number, spacing: number, start = 0, count = Infinity) => {
    const marks: Array<{ key: string; x: number; label: string }> = [];
    let lastX = -Infinity;
    weeks().slice(start, start + count).forEach((week, index) => {
      const first = week.find((cell) => cell?.date.endsWith('-01'));
      const x = index * step;
      if (!first || x - lastX < spacing || x > limit) return;
      lastX = x;
      marks.push({ key: first.date, x, label: monthFormatter().format(new Date(`${first.date}T00:00:00Z`)) });
    });
    return marks;
  };
  const yearMarks = computed(() => {
    const step = yearCell() + YEAR_GAP;
    const { start, count } = yearWindow();
    return monthMarks(step, width() - 24, step * 4, start, count);
  });
  const zoomMarks = computed(() => monthMarks(ZOOM_CELL + ZOOM_GAP, zoomWidth() - 20, 30));

  const paint = (cx: CanvasContext, cell: number, gap: number, start = 0, count = Infinity) => {
    const palette = props.u();
    const chosen = selectedDate();
    const radius = Math.max(1, cell * 0.28);
    weeks().slice(start, start + count).forEach((week, column) => week.forEach((day, row) => {
      if (!day) return;
      const x = column * (cell + gap);
      const y = row * (cell + gap);
      cx.beginPath();
      cx.roundRect(x, y, cell, cell, radius);
      cx.fillStyle = palette.hm[day.level];
      cx.fill();
      if (day.date === chosen) {
        cx.lineWidth = 1.5;
        cx.strokeStyle = palette.l1;
        cx.stroke();
      }
    }));
  };

  let originLocalX = 0;
  let originLocalY = 0;
  let originPageX = 0;
  let originPageY = 0;
  let touchStarted = false;
  let scrubbed = false;
  let suppressPressUntil = 0;

  const selectCell = (x: number, y: number, cell: number, gap: number, start: number, count: number, toggle: boolean) => {
    const pos = resolveHeatmapGridCell(x, y, cell, gap, count, 7, !toggle);
    if (!pos) return;
    const day = resolveHeatmapWeekDay(weeks(), start + pos.column, pos.row, !toggle);
    if (!day) return;
    const current = selectedDate();
    if (toggle && current === day.date) {
      selectedDate.set(null);
      chatPressFeedback();
      return;
    }
    if (current !== day.date) {
      selectedDate.set(day.date);
      chatPressFeedback();
    }
  };

  const yearPan = PanResponder.create({
    onStartShouldSetPanResponder: (event) => {
      originLocalX = event.locationX;
      originLocalY = event.locationY;
      originPageX = event.pageX;
      originPageY = event.pageY;
      touchStarted = true;
      scrubbed = false;
      return false;
    },
    onMoveShouldSetPanResponder: (_, gesture) => (
      gesture.numberActiveTouches === 1
      && Math.abs(gesture.dx) > 4
      && Math.abs(gesture.dx) > Math.abs(gesture.dy)
    ),
    onPanResponderGrant: (event) => {
      scrubbed = true;
      const { start, count } = yearWindow();
      const x = touchStarted ? originLocalX + (event.pageX - originPageX) : event.locationX;
      const y = touchStarted ? originLocalY + (event.pageY - originPageY) : event.locationY;
      selectCell(x, y, yearCell(), YEAR_GAP, start, count, false);
    },
    onPanResponderMove: (event, gesture) => {
      if (gesture.numberActiveTouches !== 1) return;
      const { start, count } = yearWindow();
      const x = touchStarted ? originLocalX + (event.pageX - originPageX) : event.locationX;
      const y = touchStarted ? originLocalY + (event.pageY - originPageY) : event.locationY;
      selectCell(x, y, yearCell(), YEAR_GAP, start, count, false);
    },
    onPanResponderRelease: () => {
      touchStarted = false;
      suppressPressUntil = performance.now() + 80;
    },
    onPanResponderTerminate: () => {
      touchStarted = false;
      suppressPressUntil = performance.now() + 80;
    },
    onPanResponderTerminationRequest: () => false,
    onShouldBlockNativeResponder: () => true,
  });

  return <View style={{ gap: 12 }}>
    <View class="flex-row items-center justify-between" style={{ gap: 8 }}>
      <View class="flex-row items-center flex-1 min-w-0" style={{ gap: 10 }}>
        <View class="items-center justify-center" style={{ width: 32, height: 32, borderRadius: 10, backgroundImage: linear(props.u().gradients[0], '145deg') }}>
          <Icon name="fire" size={16} color="#ffffff" />
        </View>
        <View class="flex-1 min-w-0">
          <Text style={{ fontSize: usageFontSize(16), fontWeight: '700', color: props.u().l1, numberOfLines: 1 }}>{t('usageInsights.heatmap.title')}</Text>
          <Text style={{ fontSize: usageFontSize(11.5), color: props.u().l2, fontVariant: ['tabular-nums'], numberOfLines: 1 }}>
            {t('usageInsights.heatmap.activeDays')}{' '}
            <Text style={{ color: props.u().l1, fontWeight: '600' }}>{props.activeDays()}</Text>
            {' · '}{t('usageInsights.heatmap.currentStreak')}{' '}
            <Text style={{ color: props.u().warn, fontWeight: '600' }}>{props.streak()}</Text>
          </Text>
        </View>
      </View>
      <PillGroup
        items={['year', 'zoom'] as const}
        value={mode}
        label={(item) => t(item === 'year' ? 'usageInsights.heatmap.yearView' : 'usageInsights.heatmap.zoomView')}
        testID={(item) => `usage-insights-heatmap-${item}`}
        onChange={(item) => mode.set(item)}
        u={props.u}
      />
    </View>

    <View onLayout={(event) => width.set(event.bounds.size.width)}>
      <If when={width() > 0}>
        <If when={mode() === 'year'} else={
          <Scroll
            horizontal
            scrollbar={false}
            scrollsToTop={false}
            ref={(node) => { zoomScroll = node; }}
            onLayout={() => zoomScroll?.scrollTo({ x: Math.max(0, zoomWidth() - width()), animated: false })}
          >
            <View style={{ width: zoomWidth() }}>
              <View style={{ height: 15, position: 'relative' }}>
                <Each of={zoomMarks()} key={mark => mark.key}>{(mark) =>
                  <Text style={{ position: 'absolute', left: mark().x, top: 0, fontSize: usageFontSize(10), color: props.u().l3, numberOfLines: 1 }}>{mark().label}</Text>
                }</Each>
              </View>
              <Canvas
                testID="usage-insights-heatmap-zoom-grid"
                accessibilityLabel={t('usageInsights.heatmap.title')}
                style={{ width: zoomWidth(), height: ZOOM_CELL * 7 + ZOOM_GAP * 6 }}
                draw={(cx) => paint(cx, ZOOM_CELL, ZOOM_GAP)}
                onPress={(event) => selectCell(event.position.x, event.position.y, ZOOM_CELL, ZOOM_GAP, 0, columns(), true)}
              />
            </View>
          </Scroll>
        }>
          <Canvas
            testID="usage-insights-heatmap-year-grid"
            accessibilityLabel={t('usageInsights.heatmap.title')}
            panActivation={{ activeOffsetX: 6, failOffsetY: 10 }}
            onTouchStart={(event) => {
              originLocalX = event.locationX;
              originLocalY = event.locationY;
              originPageX = event.pageX;
              originPageY = event.pageY;
              touchStarted = true;
              scrubbed = false;
            }}
            {...yearPan.panHandlers}
            style={{ width: '100%', height: yearHeight() }}
            draw={(cx) => paint(cx, yearCell(), YEAR_GAP, yearWindow().start, yearWindow().count)}
            onPress={(event) => {
              if (scrubbed || performance.now() < suppressPressUntil) {
                scrubbed = false;
                return;
              }
              const { start, count } = yearWindow();
              selectCell(event.position.x, event.position.y, yearCell(), YEAR_GAP, start, count, true);
            }}
          />
          <View style={{ height: 15, marginTop: 5, position: 'relative' }}>
            <Each of={yearMarks()} key={mark => mark.key}>{(mark) =>
              <Text style={{ position: 'absolute', left: mark().x, top: 0, fontSize: usageFontSize(10), color: props.u().l3, numberOfLines: 1 }}>{mark().label}</Text>
            }</Each>
          </View>
        </If>
      </If>
    </View>

    <View class="flex-row items-center justify-between" style={{ borderTopWidth: 0.5, borderTopColor: props.u().sep, paddingTop: 10, gap: 8 }}>
      <If when={selected()} else={<>
        <Text style={{ flex: 1, minWidth: 0, fontSize: usageFontSize(11.5), color: props.u().l2, fontVariant: ['tabular-nums'] }}>
          {t('usageInsights.heatmap.peak')} {props.formatCost(peak())}
        </Text>
        <View class="flex-row items-center" style={{ gap: 4, flexShrink: 0 }}>
          <Text style={{ fontSize: usageFontSize(11), color: props.u().l3 }}>{t('usageInsights.heatmap.less')}</Text>
          <Each of={[0, 1, 2, 3, 4] as const} key={level => level}>{(level) =>
            <View style={{ width: 9, height: 9, borderRadius: 2.5, backgroundColor: props.u().hm[level()] }} />
          }</Each>
          <Text style={{ fontSize: usageFontSize(11), color: props.u().l3 }}>{t('usageInsights.heatmap.more')}</Text>
        </View>
      </>}>
        {(cell) => <>
          <Text testID="usage-insights-heatmap-day" style={{ flex: 1, minWidth: 0, fontSize: usageFontSize(11.5), color: props.u().l2, fontVariant: ['tabular-nums'], numberOfLines: 1 }}>
            <Text style={{ color: props.u().l1, fontWeight: '600' }}>{dayFormatter().format(new Date(`${cell().date}T00:00:00Z`))}</Text>
            {' · '}{props.formatCost(cell().costUsd)}{' · '}{cell().sessions} {t('usageInsights.units.sessions')}
          </Text>
        </>}
      </If>
    </View>
  </View>;
}

function BreakdownRowView(props: {
  row: () => BreakdownRow;
  first: () => boolean;
  dimmed: () => boolean;
  gradient: () => readonly [string, string];
  formatCost: (usd: number) => string;
  reveal: () => number;
  u: () => InsightsPalette;
}) {
  return <Button
    class="flex-row items-center"
    disabled={props.row().disabled}
    accessibilityState={{ selected: props.row().selected }}
    style={{
      paddingVertical: 11,
      gap: 12,
      borderTopWidth: props.first() ? 0 : 0.5,
      borderTopColor: props.u().sep,
      opacity: props.dimmed() ? 0.4 : 1,
    }}
    onPress={() => props.row().onPress()}
  >
    <If
      when={props.row().providerId}
      else={<View
        class="items-center justify-center"
        style={{ width: 36, height: 36, borderRadius: 11, flexShrink: 0, backgroundImage: linear(props.gradient(), '145deg') }}
      >
        <Icon name="folder-3" size={16} color="#ffffff" />
      </View>}
    >
      {(providerId) => <UsageBrandTile
        providerID={providerId()}
        size={36}
        dark={props.u() === INSIGHTS_DARK}
        ink={props.u().l1}
        border={props.u().cardBd}
      />}
    </If>
    <View class="flex-1 min-w-0" style={{ gap: 6 }}>
      <View class="flex-row items-center justify-between" style={{ gap: 8 }}>
        <Text style={{ flexShrink: 1, fontSize: usageFontSize(15), fontWeight: '600', color: props.u().l1, numberOfLines: 1 }}>{props.row().label}</Text>
        <Text style={{ flexShrink: 0, fontSize: usageFontSize(15), fontWeight: '700', color: props.u().l1, fontVariant: ['tabular-nums'] }}>
          {props.formatCost(props.row().costUsd)}
        </Text>
      </View>
      <View class="flex-row items-center" style={{ gap: 10 }}>
        <View style={{ flex: 1, height: 5, borderRadius: 99, backgroundColor: props.u().fill2, overflow: 'hidden' }}>
          <View
            style={{
              height: '100%',
              width: `${Math.max(4, Math.round(props.row().share * 100 * props.reveal()))}%`,
              borderRadius: 99,
              backgroundImage: linear(props.gradient(), '90deg'),
            }}
          />
        </View>
        <Text style={{ flexShrink: 0, fontSize: usageFontSize(11.5), color: props.u().l2, fontVariant: ['tabular-nums'] }}>
          {formatInsightsShare(props.row().share)} · {formatInsightsCompact(props.row().tokens)}
        </Text>
      </View>
    </View>
    <Icon
      name={props.row().selected ? 'close-circle' : 'arrow-right-s'}
      size={16}
      color={props.row().selected ? props.u().accentText : props.u().l3}
    />
  </Button>;
}

function FilterSection(props: { title: string; children: JSX.Element; u: () => InsightsPalette }) {
  return <View style={{ gap: 8 }}>
    <Text style={{ paddingHorizontal: 4, fontSize: usageFontSize(13), fontWeight: '600', color: props.u().l2 }}>{props.title}</Text>
    <View style={{ borderRadius: 14, backgroundColor: props.u().card, overflow: 'hidden' }}>{props.children}</View>
  </View>;
}

function FilterOption(props: { label: string; selected: boolean; first: boolean; leading: JSX.Element; onPress: () => void; u: () => InsightsPalette }) {
  return <Button
    class="flex-row items-center"
    accessibilityState={{ selected: props.selected }}
    style={{ minHeight: 46, paddingHorizontal: 14, gap: 11, borderTopWidth: props.first ? 0 : 0.5, borderTopColor: props.u().sep }}
    onPress={props.onPress}
  >
    {props.leading}
    <Text style={{ flex: 1, fontSize: usageFontSize(15), color: props.u().l1, numberOfLines: 1 }}>{props.label}</Text>
    <If when={props.selected}><Icon name="check" size={17} color={props.u().accent} /></If>
  </Button>;
}

/** Currency and scope live in one sheet so the page keeps a single range control in view. */
function UsageFilterSheet(props: {
  open: () => boolean;
  onClose: () => void;
  currency: () => UsageAnalyticsCurrency;
  onCurrency: (currency: UsageAnalyticsCurrency) => void;
  providers: () => Array<{ id: string; label: string }>;
  provider: () => string | null;
  onProvider: (provider: string | null) => void;
  projects: () => Array<{ dir: string; label: string }>;
  project: () => string | null;
  onProject: (project: string | null) => void;
  u: () => InsightsPalette;
}) {
  const leadingIcon = (name: 'stack' | 'folder-3') => <View class="items-center justify-center" style={{ width: 26, height: 26, borderRadius: 8, backgroundColor: props.u().fill2 }}>
    <Icon name={name} size={14} color={props.u().l2} />
  </View>;
  return <NativeSheet
    open={props.open()}
    accessibilityLabel={t('usageInsights.filters.title')}
    closeOnSwipe
    detents={[0.6, 1]}
    popupClass="bg-background"
    onOpenChange={(event) => { if (!event.open) props.onClose(); }}
  >
    <Scroll testID="usage-insights-filter-sheet" class="flex-1" contentStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: 36, gap: 20 }}>
      <Text style={{ fontSize: usageFontSize(18), fontWeight: '700', color: props.u().l1 }}>{t('usageInsights.filters.title')}</Text>

      <View style={{ gap: 8 }}>
        <Text style={{ paddingHorizontal: 4, fontSize: usageFontSize(13), fontWeight: '600', color: props.u().l2 }}>{t('usageInsights.filters.currency')}</Text>
        <View class="flex-row" style={{ padding: 3, borderRadius: 12, backgroundColor: props.u().fill2, gap: 2 }}>
          <Each of={['USD', 'CNY'] as const} key={currency => currency}>{(currency) => {
            const selected = computed(() => props.currency() === currency());
            return <Button
              testID={`usage-insights-currency-${currency()}`}
              class="flex-1 items-center justify-center"
              accessibilityState={{ selected: selected() }}
              style={{
                height: 34,
                borderRadius: 9,
                backgroundColor: selected() ? props.u().segThumb : 'transparent',
                ...(platform.os === 'android' ? {} : { boxShadow: selected() ? props.u().chipThumbShadow : undefined }),
              }}
              onPress={() => props.onCurrency(currency())}
            >
              <Text style={{ fontSize: usageFontSize(14), fontWeight: selected() ? '600' : '500', color: selected() ? props.u().l1 : props.u().l2 }}>
                {currency() === 'USD' ? 'USD $' : 'CNY ¥'}
              </Text>
            </Button>;
          }}</Each>
        </View>
      </View>

      <FilterSection title={t('usageInsights.groupBy.provider')} u={props.u}>
        <FilterOption
          label={t('usageInsights.filters.allProviders')}
          selected={!props.provider()}
          first
          leading={leadingIcon('stack')}
          onPress={() => props.onProvider(null)}
          u={props.u}
        />
        <Each of={props.providers()} key={item => item.id}>{(item) =>
          <FilterOption
            label={item().label}
            selected={props.provider() === item().id}
            first={false}
            leading={<UsageBrandTile
              providerID={item().id}
              size={26}
              dark={props.u() === INSIGHTS_DARK}
              ink={props.u().l1}
              border={props.u().cardBd}
            />}
            onPress={() => props.onProvider(item().id)}
            u={props.u}
          />
        }</Each>
      </FilterSection>

      <If when={props.projects().length > 0}>
        <FilterSection title={t('usageInsights.groupBy.project')} u={props.u}>
          <FilterOption
            label={t('usageInsights.filters.allProjects')}
            selected={!props.project()}
            first
            leading={leadingIcon('stack')}
            onPress={() => props.onProject(null)}
            u={props.u}
          />
          <Each of={props.projects()} key={item => item.dir}>{(item) =>
            <FilterOption
              label={item().label}
              selected={props.project() === item().dir}
              first={false}
              leading={leadingIcon('folder-3')}
              onPress={() => props.onProject(item().dir)}
              u={props.u}
            />
          }</Each>
        </FilterSection>
      </If>
    </Scroll>
  </NativeSheet>;
}

/** Standalone mobile Usage & Limits insights page in NSH, matching the eficy / mobile webview design 1:1. */
export function UsageInsightsPage(props: SettingsCallbacks & SettingsRoute & { directory?: string; active?: boolean; showTitle?: boolean; topInset?: number; bottomInset?: number }) {
  const lifetime = settingsPageLifetime(() => props.active !== false && lifecycle() === 'active');
  const initialOp = lifetime.operation();
  const isRootTab = () => props.showTitle === true;
  const headerCollapse = createOuterHeaderCollapse();

  void loadUsageCurrencyPreference();
  const owner = createUsageInsightsController({
    send: initialOp?.request ?? (async () => { throw new Error('Runtime changed'); }),
    current: initialOp?.current ?? (() => false),
    directory: props.directory,
    identityKey: lifetime.identityKey,
    defaultCurrency: untracked(usageDisplayCurrency),
    cache: {
      readAnalytics: (key) => readCachedUsageAnalytics(lifetime.identityKey, key),
      writeAnalytics: (key, analytics) => writeCachedUsageAnalytics(lifetime.identityKey, key, analytics),
      readQuota: () => readCachedUsageQuota(lifetime.identityKey),
      writeQuota: (snapshot) => writeCachedUsageQuota(lifetime.identityKey, snapshot),
    },
    changed: (next) => state.set(next),
  });
  const state = signal<UsageInsightsState>(owner.state());
  void loadUsageInsightsCache(lifetime.identityKey).then(() => owner.seedFromCache());
  effect(() => {
    const currency = usageDisplayCurrency();
    untracked(() => owner.setCurrency(currency));
  });
  const expandedProviders = signal<Record<string, boolean>>({});
  const initialWindowWidth = typeof windowSize === 'function' ? windowSize().width : 0;
  const pagerWidth = signal(initialWindowWidth);
  const pagerHeight = signal(0);
  const segTrackWidth = signal(0);
  const visualSegment = signal<UsageInsightsSegment>(owner.state().segment);
  const pagerScrollX = createAnimatedValue(usageSegmentOffsetX(owner.state().segment, initialWindowWidth));
  const entranceProgress = signal(reduceMotion() ? 1 : 0.15);
  const selectedBucketTs = signal<number | null>(null);
  const tokenDetailsOpen = signal(false);
  const filtersOpen = signal(false);
  const quotaRefreshFailed = signal(false);

  let pagerScroll: ScrollRef | undefined;
  let overviewScrollY = 0;
  let limitsScrollY = 0;
  let lastPagerX = usageSegmentOffsetX(owner.state().segment, initialWindowWidth);
  let programmaticTarget: UsageInsightsSegment | null = null;
  let revealTimer: ReturnType<typeof setTimeout> | undefined;

  function triggerEntrance() {
    if (revealTimer !== undefined) clearTimeout(revealTimer);
    if (reduceMotion()) {
      entranceProgress.set(1);
      return;
    }
    entranceProgress.set(0.2);
    revealTimer = setTimeout(() => {
      entranceProgress.set(1);
      revealTimer = undefined;
    }, 36);
  }

  function syncHeaderCollapse(offsetX = lastPagerX) {
    const blendedY = interpolateUsageHeaderScrollY(overviewScrollY, limitsScrollY, offsetX, pagerWidth());
    headerCollapse.onScroll({ offset: { x: 0, y: blendedY } } as ScrollEvent);
  }

  function handleOverviewScroll(event: ScrollEvent) {
    overviewScrollY = Math.max(0, event.offset.y);
    syncHeaderCollapse();
  }

  function handleLimitsScroll(event: ScrollEvent) {
    limitsScrollY = Math.max(0, event.offset.y);
    syncHeaderCollapse();
  }

  function handlePagerLayout(nextWidth: number, nextHeight: number) {
    if (nextHeight > 0 && nextHeight !== pagerHeight()) pagerHeight.set(nextHeight);
    if (nextWidth <= 0 || nextWidth === pagerWidth()) return;
    pagerWidth.set(nextWidth);
    const targetX = usageSegmentOffsetX(state().segment, nextWidth);
    programmaticTarget = null;
    lastPagerX = targetX;
    pagerScroll?.scrollTo({ x: targetX, animated: false });
    pagerScrollX.set(targetX);
    syncHeaderCollapse(targetX);
  }

  function handlePagerDragStart() {
    programmaticTarget = null;
  }

  function handlePagerScroll(event: ScrollEvent) {
    const x = event.offset.x;
    lastPagerX = x;
    syncHeaderCollapse(x);
    const width = pagerWidth();
    if (programmaticTarget === null && width > 0) {
      const nextVisual = resolveUsageSegmentFromOffset(x, width);
      if (nextVisual !== visualSegment()) visualSegment.set(nextVisual);
    }
  }

  function handlePagerScrollEnd(event: { offset: { x: number; y: number } }) {
    const x = event.offset.x;
    lastPagerX = x;
    programmaticTarget = null;
    syncHeaderCollapse(x);
    const width = pagerWidth();
    if (width <= 0) return;
    const settled = resolveUsageSegmentFromOffset(x, width);
    if (settled !== visualSegment()) visualSegment.set(settled);
    if (settled !== state().segment) {
      chatPressFeedback();
      owner.setSegment(settled);
    }
  }

  function selectSegment(next: UsageInsightsSegment) {
    const width = pagerWidth();
    const targetX = usageSegmentOffsetX(next, width);
    if (next !== visualSegment()) visualSegment.set(next);
    if (next !== state().segment) owner.setSegment(next);
    if (width <= 0 || !pagerScroll) {
      programmaticTarget = null;
      lastPagerX = targetX;
      pagerScrollX.set(targetX);
      syncHeaderCollapse(targetX);
      return;
    }
    const shouldAnimate = !reduceMotion() && Math.abs(targetX - lastPagerX) >= 1;
    if (shouldAnimate) {
      programmaticTarget = next;
    } else {
      programmaticTarget = null;
      lastPagerX = targetX;
      pagerScrollX.set(targetX);
      syncHeaderCollapse(targetX);
    }
    pagerScroll.scrollTo({ x: targetX, animated: shouldAnimate });
  }

  lifetime.observeOperation((operation) => owner.replaceLane(operation));

  effect(() => {
    const visible = props.active !== false && lifecycle() === 'active' && lifetime.current();
    untracked(() => owner.setActive(visible));
    if (visible) triggerEntrance();
  });

  cleanup(() => {
    if (revealTimer !== undefined) clearTimeout(revealTimer);
    owner.dispose();
  });

  // A tapped bar belongs to one analytics snapshot; a new range or filter result clears it.
  const analytics = computed(() => state().analytics);
  effect(() => {
    analytics();
    untracked(() => selectedBucketTs.set(null));
  });

  const u = computed<InsightsPalette>(() => (colorScheme() === 'dark' ? INSIGHTS_DARK : INSIGHTS_LIGHT));
  const wide = computed(() => Math.max(0, pagerWidth() - 28) >= 840);
  const segThumbWidth = computed(() => Math.max(0, (segTrackWidth() - 6) / 2));
  const thumbTranslateX = computed(() => {
    const width = pagerWidth();
    const thumb = segThumbWidth();
    if (width <= 0 || thumb <= 0) return visualSegment() === 'limits' ? thumb : 0;
    return pagerScrollX.interpolate({
      inputRange: [0, width],
      outputRange: [0, thumb],
      extrapolate: 'clamp',
    });
  });
  const headerMotion = computed(() => mobileTabHeaderMotion(headerCollapse.progress(), reduceMotion()));
  const segShiftY = computed(() => (isRootTab() ? -mobileTabHeader.expandedShift * headerMotion().progress : 0));
  const quotaCards = computed(() => state().quotaCards);
  const quotaRefreshing = computed(() => state().usage.refreshing);
  const refreshDisabled = () => !lifetime.current() || quotaRefreshing();
  const lowQuotaCount = computed(() => quotaCards().filter((card) => card.hasLowQuota).length);
  const magpieCount = computed(() => quotaCards().filter((card) => card.isMagpie).length);

  const visibleQuotaCards = computed(() => {
    const f = state().limitsFilter;
    if (f === 'low') return quotaCards().filter((card) => card.hasLowQuota);
    if (f === 'magpie') return quotaCards().filter((card) => card.isMagpie);
    return quotaCards();
  });

  const hasFilters = computed(() => Boolean(state().provider || state().model || state().project));
  const segments: readonly UsageInsightsSegment[] = ['overview', 'limits'];
  const limitModes = ['remaining', 'usage'] as const;
  const ranges: readonly UsageAnalyticsRange[] = ['24h', '7d', '30d', '90d'];
  const breakdownKeys = ['provider', 'model', 'project'] as const;

  const rangeLabel = (r: UsageAnalyticsRange) => {
    if (r === '24h') return t('usageInsights.range.24h');
    if (r === '7d') return t('usageInsights.range.7d');
    if (r === '30d') return t('usageInsights.range.30d');
    return t('usageInsights.range.90d');
  };

  const groupLabel = (g: UsageAnalyticsGroupBy) => {
    if (g === 'total') return t('usageInsights.groupBy.total');
    if (g === 'provider') return t('usageInsights.groupBy.provider');
    if (g === 'model') return t('usageInsights.groupBy.model');
    return t('usageInsights.groupBy.project');
  };

  const toggleExpanded = (providerId: string) => {
    expandedProviders.set({ ...expandedProviders(), [providerId]: !expandedProviders()[providerId] });
  };

  const limitFilters = computed<Array<{ id: UsageLimitsFilter; label: string; count: number }>>(() => [
    { id: 'all', label: t('usageInsights.limits.filterAll'), count: quotaCards().length },
    { id: 'low', label: t('usageInsights.limits.filterLow'), count: lowQuotaCount() },
    ...(magpieCount() > 0 ? [{ id: 'magpie' as const, label: 'Magpie', count: magpieCount() }] : []),
  ]);

  const hasIos26Glass = platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  const cardSurface = (radius: number, urgent = false) => ({
    backgroundColor: u().card,
    borderWidth: urgent ? 1 : 0.5,
    borderColor: urgent ? u().cardUrgentBd : u().cardBd,
    borderRadius: radius,
    ...(platform.os === 'android'
      ? {}
      : {
        borderCurve: 'continuous' as const,
        boxShadow: u().cardShadow,
      }),
  });

  const segTopPadding = () => (
    isRootTab() ? Math.max(0, outerHeaderContentTop(props.topInset) - outerHeaderHeight(props.topInset)) : Math.max(8, settingsPageContent().paddingTop)
  );
  const segBottomPadding = () => (wide() ? 16 : 12);
  const topChromeHeight = () => (isRootTab() ? outerHeaderHeight(props.topInset) : 0) + segTopPadding() + 38 + segBottomPadding();

  const scrollPadding = () => {
    const base = settingsPageContent();
    return {
      paddingTop: topChromeHeight(),
      paddingBottom: isRootTab() ? Math.max(32, (props.bottomInset ?? 0) + 40) : Math.max(32, base.paddingBottom),
      paddingHorizontal: wide() ? 26 : 14,
      gap: wide() ? 16 : 12,
    };
  };

  const entranceStyle = (): ViewStyle => ({
    opacity: entranceProgress() >= 1 ? 1 : 0.45,
    transform: [{ translateY: entranceProgress() >= 1 ? 0 : 14 }],
    ...(reduceMotion()
      ? {}
      : {
        transitionProperty: 'opacity, transform',
        transitionTimingFunction: 'spring(320, 26)',
      }),
  });

  const formatCost = (usd: number) => formatInsightsCurrency(usd, state().currency);
  const formatAxis = (usd: number) => formatInsightsCompactOrbCurrency(usd, state().currency);

  const breakdownDimension = computed<(typeof breakdownKeys)[number]>(() => {
    const groupBy = state().groupBy;
    return groupBy === 'model' || groupBy === 'project' ? groupBy : 'provider';
  });

  const chartSeries = computed<ChartSeries[]>(() => {
    const data = analytics();
    if (!data) return [];
    const palette = u();
    return summarizeSeriesShares(data.buckets, data.series)
      .map((item, index) => ({ ...item, gradient: seriesGradient(palette, index, item.key) }));
  });
  const ribbon = computed(() => chartSeries().filter((item) => item.share > 0));
  const gradientFor = (key: string, index: number) => (
    chartSeries().find((item) => item.key === key)?.gradient ?? seriesGradient(u(), chartSeries().length > 0 ? -1 : index)
  );

  const selectedBucket = computed(() => {
    const ts = selectedBucketTs();
    return ts === null ? null : analytics()?.buckets.find((bucket) => bucket.ts === ts) ?? null;
  });
  const tokenStats = computed(() => {
    const bucket = selectedBucket();
    const summary = analytics()?.summary;
    if (bucket) {
      const cacheBase = bucket.inputTokens + bucket.cacheReadTokens;
      return {
        costUsd: bucket.totalCostUsd,
        totalTokens: bucket.totalTokens,
        inputTokens: bucket.inputTokens,
        outputTokens: bucket.outputTokens,
        reasoningTokens: bucket.reasoningTokens,
        cacheHitRate: cacheBase > 0 ? bucket.cacheReadTokens / cacheBase : 0,
      };
    }
    return {
      costUsd: summary?.costUsd ?? 0,
      totalTokens: summary?.totalTokens ?? 0,
      inputTokens: summary?.inputTokens ?? 0,
      outputTokens: summary?.outputTokens ?? 0,
      reasoningTokens: summary?.reasoningTokens ?? 0,
      cacheHitRate: summary?.cacheHitRate ?? 0,
    };
  });

  const breakdownRows = computed<BreakdownRow[]>(() => {
    const data = analytics();
    if (!data) return [];
    const dimension = breakdownDimension();
    if (dimension === 'model') {
      return data.models.slice(0, 8).map((item) => {
        const selected = state().model === item.id;
        return {
          key: `${item.providerId}:${item.id}`, seriesKey: item.id, label: item.label, costUsd: item.costUsd, tokens: item.totalTokens, share: item.share,
          providerId: item.providerId, selected, disabled: false, onPress: () => owner.setModel(selected ? null : item.id),
        };
      });
    }
    if (dimension === 'project') {
      return data.projects.slice(0, 8).map((item) => {
        const selected = Boolean(item.dir) && state().project === item.dir;
        return {
          key: item.dir || '__unknown__', seriesKey: item.dir || '__unknown__', label: item.label || t('usageInsights.leaderboards.unknownProject'), costUsd: item.costUsd,
          tokens: item.totalTokens, share: item.share, providerId: null, selected, disabled: !item.dir,
          onPress: () => { if (item.dir) owner.setProject(selected ? null : item.dir); },
        };
      });
    }
    return data.providers.slice(0, 8).map((item) => {
      const selected = state().provider === item.id;
      return {
        key: item.id, seriesKey: item.id, label: item.label, costUsd: item.costUsd, tokens: item.totalTokens, share: item.share,
        providerId: item.id, selected, disabled: false, onPress: () => owner.setProvider(selected ? null : item.id),
      };
    });
  });
  const breakdownFiltered = computed(() => breakdownRows().some((row) => row.selected));

  const activeFilters = computed(() => {
    const filters = analytics()?.availableFilters;
    const chips: Array<{ key: string; label: string; clear: () => void }> = [];
    const provider = state().provider;
    if (provider) chips.push({ key: 'provider', label: filters?.providers.find((item) => item.id === provider)?.label ?? provider, clear: () => owner.setProvider(null) });
    const model = state().model;
    if (model) chips.push({ key: 'model', label: filters?.models.find((item) => item.id === model)?.label ?? model, clear: () => owner.setModel(null) });
    const project = state().project;
    if (project) chips.push({ key: 'project', label: filters?.projects.find((item) => item.dir === project)?.label ?? project, clear: () => owner.setProject(null) });
    return chips;
  });

  const filterIcon = () => <View>
    <Icon name="equalizer-2" size={18} />
    <If when={hasFilters()}>
      <View accessible={false} style={{ position: 'absolute', top: -2, right: -3, width: 7, height: 7, borderRadius: 3.5, backgroundColor: u().accent }} />
    </If>
  </View>;

  async function refreshQuota() {
    const operation = lifetime.operation();
    if (!operation?.current() || refreshDisabled()) return;
    quotaRefreshFailed.set(false);
    await owner.refreshQuota();
    if (operation !== lifetime.operation() || !lifetime.current()) return;
    const { usage, quotaCards } = owner.state();
    // 只统计刷新请求本身的失败；缓存读数（stale）与单账号读取错误已在卡片内逐行展示，不应让整次刷新报错。
    quotaRefreshFailed.set(usage.settingsFailed || !!usage.errors.magpie || quotaCards.some(({ id, result }) =>
      usage.errors[id] || (result.sourceId && usage.errors[result.sourceId])));
  }

  function isMagpieItemRefreshing(target: MagpieRefreshTarget | null): boolean {
    if (!target) return false;
    const active = state().usage.refreshingItems;
    const exact = magpieRefreshKey(target);
    if (active[exact]) return true;
    const card = magpieRefreshKey({ sourceId: target.sourceId, provider: target.provider, user: '' });
    if (active[card]) return true;
    if (!target.user) {
      const prefix = `${target.sourceId}\0${target.provider}\0`;
      return Object.keys(active).some((key) => key.startsWith(prefix));
    }
    return false;
  }

  async function refreshMagpieItem(target: MagpieRefreshTarget) {
    const operation = lifetime.operation();
    if (!operation?.current() || !lifetime.current() || isMagpieItemRefreshing(target)) return;
    quotaRefreshFailed.set(false);
    const ok = await owner.refreshMagpieItem(target);
    if (operation !== lifetime.operation() || !lifetime.current()) return;
    if (!ok) quotaRefreshFailed.set(true);
  }

  const pageActive = () => props.active !== false && lifecycle() === 'active';
  const refreshIcon = () => <View class={quotaRefreshing() && pageActive() && !reduceMotion() ? 'animate-spin' : undefined}>
    <Icon name={quotaRefreshing() ? 'loader-4' : 'refresh'} size={18} />
  </View>;

  const itemRefreshButton = (opts: {
    testID: () => string;
    label: () => string;
    target: () => MagpieRefreshTarget | null;
    size: number;
    iconSize: number;
  }) => {
    const busy = computed(() => isMagpieItemRefreshing(opts.target()));
    const disabled = () => !lifetime.current() || !opts.target() || busy();
    return <Button
      testID={opts.testID()}
      accessibilityLabel={opts.label()}
      class="items-center justify-center disabled:opacity-45"
      style={{
        width: opts.size,
        height: opts.size,
        borderRadius: opts.size / 2,
        backgroundColor: u().fill,
        flexShrink: 0,
      }}
      disabled={disabled()}
      onPress={() => {
        const target = opts.target();
        if (target) void refreshMagpieItem(target);
      }}
    >
      <View class={busy() && pageActive() && state().segment === 'limits' && !reduceMotion() ? 'animate-spin' : undefined}>
        <Icon name={busy() ? 'loader-4' : 'refresh'} size={opts.iconSize} color={u().l2} />
      </View>
    </Button>;
  };

  return <View class="flex-1" style={{ backgroundColor: u().bg }}>
    <If when={isRootTab()} else={
      <SettingsPageActions register={props.registerHeader}>
        <View class="flex-row items-center gap-2">
          <If when={state().segment === 'limits'}>
            <Button
              testID="usage-insights-refresh"
              accessibilityLabel={t('usageInsights.actions.refresh')}
              class={`${navigationIconActionClass(props.registerHeader ? 'navigation' : 'sheet')} disabled:opacity-40`}
              disabled={refreshDisabled()}
              onPress={refreshQuota}
            >
              {refreshIcon()}
            </Button>
          </If>
          <Button
            testID="usage-insights-filters"
            accessibilityLabel={t('usageInsights.filters.title')}
            class={navigationIconActionClass(props.registerHeader ? 'navigation' : 'sheet')}
            onPress={() => filtersOpen.set(true)}
          >
            {filterIcon()}
          </Button>
          <Button
            testID="usage-insights-settings"
            accessibilityLabel={t('usageInsights.actions.settings')}
            class={navigationIconActionClass(props.registerHeader ? 'navigation' : 'sheet')}
            onPress={() => props.onOpen({ page: 'usage', directory: props.directory })}
          >
            <Icon name="settings-3" size={18} />
          </Button>
        </View>
      </SettingsPageActions>
    }>
      <OuterHeader title={t('usageInsights.title')} titleSize={androidUsage ? 28 : undefined} collapse={headerCollapse} topInset={props.topInset} fadeColor={u().bg} solidSafeTop={androidUsage}>
        <If when={state().segment === 'limits'}>
          <OuterHeaderAction
            testID="usage-insights-refresh"
            accessibilityLabel={t('usageInsights.actions.refresh')}
            disabled={refreshDisabled()}
            onPress={refreshQuota}
          >
            {refreshIcon()}
          </OuterHeaderAction>
        </If>
        <OuterHeaderAction
          testID="usage-insights-filters"
          accessibilityLabel={t('usageInsights.filters.title')}
          onPress={() => filtersOpen.set(true)}
        >
          {filterIcon()}
        </OuterHeaderAction>
        <OuterHeaderAction
          testID="usage-insights-settings"
          accessibilityLabel={t('usageInsights.actions.settings')}
          onPress={() => props.onOpen({ page: 'usage', directory: props.directory })}
        >
          <Icon name="settings-3" size={18} />
        </OuterHeaderAction>
      </OuterHeader>
    </If>

    <UsageFilterSheet
      open={filtersOpen}
      onClose={() => filtersOpen.set(false)}
      currency={() => state().currency}
      onCurrency={setUsageDisplayCurrency}
      providers={() => analytics()?.availableFilters.providers ?? []}
      provider={() => state().provider}
      onProvider={(provider) => owner.setProvider(provider)}
      projects={() => analytics()?.availableFilters.projects ?? []}
      project={() => state().project}
      onProject={(project) => owner.setProject(project)}
      u={u}
    />

    {/* Floating iOS 26 Liquid Glass Segmented Control (.us-seg.us-seg-ios) */}
    <View
      style={{
        zIndex: 2,
        paddingTop: segTopPadding(),
        paddingBottom: segBottomPadding(),
        paddingHorizontal: wide() ? 26 : 14,
        pointerEvents: 'box-none',
      }}
    >
      <View
        accessible={false}
        style={{
          position: 'absolute',
          top: isRootTab() ? -16 : 0,
          left: 0,
          right: 0,
          bottom: -10,
          opacity: headerMotion().progress,
          backgroundImage: `linear-gradient(to bottom, ${u().bg}f0 0%, ${u().bg}d9 68%, ${u().bg}00 100%)`,
          pointerEvents: 'none',
        }}
      />
      <View
        style={{
          width: '100%',
          maxWidth: 1180,
          alignSelf: 'center',
          transform: [{ translateY: segShiftY() }],
        }}
      >
        <View
          onLayout={(event) => segTrackWidth.set(event.bounds.size.width)}
          class="flex-row"
          style={{
            position: 'relative',
            height: 38,
            borderRadius: 19,
            padding: 3,
            backgroundColor: hasIos26Glass ? 'transparent' : u().segBg,
            ...(hasIos26Glass ? { glassEffect: 'regular' as const } : {}),
          }}
        >
          <If when={segThumbWidth() > 0}>
            <View
              testID="usage-insights-tab-thumb"
              accessible={false}
              style={{
                position: 'absolute',
                left: 3,
                top: 3,
                width: segThumbWidth(),
                height: 32,
                borderRadius: 16,
                backgroundColor: u().segThumb,
                borderWidth: 0.5,
                borderColor: u().segThumbBd,
                ...(platform.os === 'android' ? {} : { boxShadow: u().segThumbShadow }),
                transform: [{ translateX: thumbTranslateX() }],
                pointerEvents: 'none',
              }}
            />
          </If>
          <Each of={segments} key={seg => seg}>{(seg) => {
            const active = computed(() => state().segment === seg());
            const highlighted = computed(() => visualSegment() === seg());
            const fallbackThumb = computed(() => segThumbWidth() <= 0 && active());
            return <Button
              testID={`usage-insights-tab-${seg()}`}
              class="flex-1 flex-row items-center justify-center"
              style={{
                height: 32,
                borderRadius: 16,
                gap: 5,
                backgroundColor: fallbackThumb() ? u().segThumb : 'transparent',
                borderWidth: fallbackThumb() ? 0.5 : 0,
                borderColor: fallbackThumb() ? u().segThumbBd : 'transparent',
                ...(platform.os === 'android' ? {} : { boxShadow: fallbackThumb() ? u().segThumbShadow : undefined }),
              }}
              accessibilityState={{ selected: active() }}
              onPress={() => selectSegment(seg())}
            >
              <Text
                style={{
                  fontSize: usageFontSize(14),
                  fontWeight: highlighted() ? '600' : '500',
                  color: highlighted() ? u().l1 : u().l2,
                }}
              >
                {t(seg() === 'overview' ? 'usageInsights.tabs.overview' : 'usageInsights.tabs.limits')}
              </Text>
              <If when={seg() === 'limits' && state().hasUnreadLowQuota}>
                <View
                  testID="usage-insights-unread-quota"
                  accessible={false}
                  style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: u().warn }}
                />
              </If>
            </Button>;
          }}</Each>
        </View>
      </View>
    </View>

    <Scroll
      testID="usage-insights-pager"
      ref={(node) => { pagerScroll = node; }}
      horizontal
      pagingEnabled
      bounces={isRootTab()}
      scrollbar={false}
      scrollsToTop={false}
      contentOffset={{ x: usageSegmentOffsetX(owner.state().segment, initialWindowWidth), y: 0 }}
      scrollValue={pagerScrollX}
      scrollEventThrottle={16}
      class="flex-1"
      style={{ marginTop: -topChromeHeight() }}
      onLayout={(event) => handlePagerLayout(event.bounds.size.width, event.bounds.size.height)}
      onScrollDragStart={handlePagerDragStart}
      onScroll={handlePagerScroll}
      onScrollEnd={handlePagerScrollEnd}
    >
      <View class="flex-row" style={{ height: pagerHeight() > 0 ? pagerHeight() : '100%' }}>
        {/* TAB 1: USAGE OVERVIEW */}
        <View style={{ width: pagerWidth() > 0 ? pagerWidth() : undefined, flex: pagerWidth() > 0 ? undefined : 1, height: '100%' }}>
          <Scroll
            testID="usage-insights-scroll"
            scrollbar={androidUsage ? false : undefined}
            scrollbarInset={{ top: topChromeHeight(), bottom: isRootTab() ? (props.bottomInset ?? 0) : 0 }}
            scrollsToTop={props.active !== false && state().segment === 'overview'}
            class="flex-1"
            onScroll={handleOverviewScroll}
            scrollEventThrottle={16}
            contentStyle={scrollPadding()}
            onScrollDragEnd={settingsPullToRefresh(() => {
              triggerEntrance();
              void owner.refreshAll();
            })}
          >
            <View
              style={{
                width: '100%',
                maxWidth: 1180,
                alignSelf: 'center',
                gap: wide() ? 16 : 12,
                ...entranceStyle(),
              }}
            >
              <If when={activeFilters().length > 0}>
                <Scroll horizontal bounces={false} scrollbar={false} scrollsToTop={false}>
                <View class="flex-row items-center" style={{ gap: 6, paddingHorizontal: 2 }}>
                  <Each of={activeFilters()} key={chip => chip.key}>{(chip) =>
                    <Button
                      testID={`usage-insights-active-filter-${chip().key}`}
                      class="flex-row items-center"
                      style={{ height: 28, paddingLeft: 11, paddingRight: 8, borderRadius: 999, backgroundColor: u().accentBg, gap: 4 }}
                      onPress={() => chip().clear()}
                    >
                      <Text style={{ fontSize: usageFontSize(12.5), fontWeight: '600', color: u().accentText, maxWidth: 180, numberOfLines: 1 }}>{chip().label}</Text>
                      <Icon name="close" size={13} color={u().accentText} />
                    </Button>
                  }</Each>
                </View>
              </Scroll>
            </If>

            {/* Error Banner (.us-alert) */}
            <If when={state().analyticsError}>
              <View
                class="flex-row items-center justify-between"
                style={{
                  paddingVertical: 10,
                  paddingHorizontal: 14,
                  borderRadius: 12,
                  backgroundColor: u().critBg,
                  gap: 12,
                }}
              >
                <Text style={{ flex: 1, fontSize: usageFontSize(12), color: u().crit }}>
                  {t('usageInsights.error.analyticsFailed')}
                </Text>
                <Button
                  class="items-center justify-center"
                  style={{ height: 26, paddingHorizontal: 10, borderRadius: 7, backgroundColor: u().fill2 }}
                  onPress={() => { void owner.fetchAnalytics(true); }}
                >
                  <Text style={{ fontSize: usageFontSize(12), fontWeight: '600', color: u().l1 }}>
                    {t('usageInsights.actions.retry')}
                  </Text>
                </Button>
              </View>
            </If>

            <If when={state().analyticsLoading && !state().analytics}>
              <SettingsSheetLoading active={pageActive() && state().segment === 'overview'} />
            </If>

            <If when={state().analytics?.meta.emptyReason === 'no_opencode_db'}>
              <View
                class="items-center justify-center"
                style={{ ...cardSurface(28), paddingVertical: 56, paddingHorizontal: 24, gap: 8 }}
              >
                <View class="items-center justify-center" style={{ width: 44, height: 44, borderRadius: 14, backgroundColor: u().fill2 }}>
                  <Icon name="database-2" size={20} color={u().l2} />
                </View>
                <Text style={{ marginTop: 4, fontSize: usageFontSize(14), fontWeight: '600', color: u().l1, textAlign: 'center' }}>
                  {t('usageInsights.empty.noDbTitle')}
                </Text>
                <Text style={{ fontSize: usageFontSize(12), color: u().l2, textAlign: 'center', maxWidth: 420 }}>
                  {t('usageInsights.empty.noDbDescription')}
                </Text>
              </View>
            </If>

            <If when={!!state().analytics && state().analytics!.meta.emptyReason !== 'no_opencode_db'}>
              {/* Hero: spend trend with the range control inside the card */}
              <View
                testID="usage-insights-hero"
                style={{
                  ...cardSurface(28),
                  backgroundImage: u().heroWash,
                  paddingTop: 18,
                  paddingHorizontal: 18,
                  paddingBottom: 14,
                  gap: 14,
                }}
              >
                <View class="flex-row items-center justify-between" style={{ gap: 8 }}>
                  <Text style={{ flexShrink: 1, fontSize: usageFontSize(13.5), fontWeight: '600', color: u().l2, numberOfLines: 1 }}>
                    {selectedBucket() ? selectedBucket()!.label : t('usageInsights.cards.spendAndTokens')}
                  </Text>
                  <PillGroup
                    items={ranges}
                    value={() => state().range}
                    label={rangeLabel}
                    testID={(range) => `usage-insights-range-${range}`}
                    onChange={(range) => {
                      owner.setRange(range);
                      triggerEntrance();
                    }}
                    u={u}
                  />
                </View>

                <View style={{ gap: 7 }}>
                  <View class="flex-row items-end justify-between" style={{ gap: 8 }}>
                    <Text
                      testID="usage-insights-hero-spend"
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: usageFontSize(wide() ? 46 : 40),
                        fontWeight: '700',
                        letterSpacing: androidUsage ? 0 : -1.2,
                        lineHeight: usageFontSize(wide() ? 50 : 44),
                        color: u().l1,
                        fontVariant: ['tabular-nums'],
                      }}
                    >
                      {formatCost(tokenStats().costUsd)}
                    </Text>
                    <If when={!!selectedBucket()}>
                      <Button style={{ paddingBottom: 7, flexShrink: 0 }} onPress={() => selectedBucketTs.set(null)}>
                        <Text style={{ fontSize: usageFontSize(12.5), fontWeight: '600', color: u().accentText }}>{t('usageInsights.actions.showTotal')}</Text>
                      </Button>
                    </If>
                  </View>
                  <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
                    <Text style={{ fontSize: usageFontSize(13.5), fontWeight: '500', color: u().l2, fontVariant: ['tabular-nums'] }}>
                      {formatInsightsCompact(tokenStats().totalTokens)} {t('usageInsights.units.tokens')}
                    </Text>
                    <If when={!selectedBucket()}>
                      <DeltaPill delta={state().analytics?.previousPeriod?.costDeltaPct} u={u} />
                    </If>
                  </View>
                </View>

                <If when={ribbon().length > 0}>
                  <View class="flex-row" style={{ height: 7, gap: 2.5 }}>
                    <Each of={ribbon()} key={item => item.key}>{(item) =>
                      <View
                        style={{
                          flexGrow: Math.max(2, Math.round(item().share * 100)),
                          flexBasis: 0,
                          height: 7,
                          borderRadius: 99,
                          backgroundImage: linear(item().gradient, '90deg'),
                        }}
                      />
                    }</Each>
                  </View>
                </If>

                <SpendBarPlot
                  buckets={() => analytics()?.buckets ?? []}
                  series={chartSeries}
                  selectedTs={selectedBucketTs}
                  onSelect={(ts) => selectedBucketTs.set(ts)}
                  formatValue={formatCost}
                  formatAxis={formatAxis}
                  reveal={entranceProgress}
                  u={u}
                />

                <View
                  class="flex-row items-center justify-between"
                  style={{ borderTopWidth: 0.5, borderTopColor: u().sep, paddingTop: 12, gap: 8 }}
                >
                  <View class="flex-row items-center flex-1 min-w-0" style={{ gap: 12 }}>
                    <Each of={ribbon().slice(0, 3)} key={item => item.key}>{(item) =>
                      <View class="flex-row items-center" style={{ gap: 5, flexShrink: 1, minWidth: 0 }}>
                        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundImage: linear(item().gradient, '135deg') }} />
                        <Text style={{ fontSize: usageFontSize(12), fontWeight: '500', color: u().l2, maxWidth: 96, numberOfLines: 1 }}>{item().label}</Text>
                      </View>
                    }</Each>
                  </View>
                  <Button
                    testID="usage-insights-token-details"
                    class="flex-row items-center"
                    style={{ gap: 2, flexShrink: 0 }}
                    accessibilityState={{ expanded: tokenDetailsOpen() }}
                    onPress={() => tokenDetailsOpen.set(!tokenDetailsOpen())}
                  >
                    <Text style={{ fontSize: usageFontSize(12.5), fontWeight: '600', color: u().accentText }}>
                      {t(tokenDetailsOpen() ? 'usageInsights.tokens.hideDetails' : 'usageInsights.tokens.details')}
                    </Text>
                    <Icon name={tokenDetailsOpen() ? 'arrow-up-s' : 'arrow-down-s'} size={14} color={u().accentText} />
                  </Button>
                </View>

                <If when={tokenDetailsOpen()}>
                  <View class="flex-row" style={{ paddingVertical: 12, paddingHorizontal: 12, borderRadius: 16, backgroundColor: u().fill, gap: 8 }}>
                    <Each
                      of={[
                        { key: 'input', label: t('usageInsights.tokens.input'), value: formatInsightsCompact(tokenStats().inputTokens), good: false },
                        { key: 'output', label: t('usageInsights.tokens.output'), value: formatInsightsCompact(tokenStats().outputTokens), good: false },
                        { key: 'reasoning', label: t('usageInsights.tokens.reasoning'), value: formatInsightsCompact(tokenStats().reasoningTokens), good: false },
                        { key: 'cache', label: t('usageInsights.tokens.cacheHit'), value: `${(tokenStats().cacheHitRate * 100).toFixed(1)}%`, good: true },
                      ]}
                      key={item => item.key}
                    >{(item) =>
                      <View class="flex-1 min-w-0" style={{ gap: 2 }}>
                        <Text style={{ fontSize: usageFontSize(11), color: u().l2, numberOfLines: 1 }}>{item().label}</Text>
                        <Text style={{ fontSize: usageFontSize(14.5), fontWeight: '700', color: item().good ? u().good : u().l1, fontVariant: ['tabular-nums'], numberOfLines: 1 }}>
                          {item().value}
                        </Text>
                      </View>
                    }</Each>
                  </View>
                </If>
              </View>

              {/* Full-year blue-dot activity */}
              <View
                testID="usage-insights-heatmap"
                style={{
                  ...cardSurface(28),
                  backgroundImage: u().heatWash,
                  paddingTop: 16,
                  paddingHorizontal: 16,
                  paddingBottom: 14,
                }}
              >
                <YearHeatmap
                  cells={() => analytics()?.heatmap ?? []}
                  activeDays={() => analytics()?.summary.activeDays ?? 0}
                  streak={() => analytics()?.summary.currentStreakDays ?? 0}
                  formatCost={formatCost}
                  u={u}
                />
              </View>

              {/* Provider / model / project breakdown with brand logos */}
              <View
                testID="usage-insights-breakdown"
                style={{ ...cardSurface(28), paddingTop: 16, paddingHorizontal: 16, paddingBottom: 6, gap: 6 }}
              >
                <View class="flex-row items-center justify-between" style={{ gap: 8, marginBottom: 2 }}>
                  <Text style={{ flexShrink: 1, fontSize: usageFontSize(16), fontWeight: '700', color: u().l1, numberOfLines: 1 }}>
                    {t('usageInsights.cards.breakdown')}
                  </Text>
                  <PillGroup
                    items={breakdownKeys}
                    value={breakdownDimension}
                    label={groupLabel}
                    testID={(key) => `usage-insights-breakdown-${key}`}
                    onChange={(key) => owner.setGroupBy(key)}
                    u={u}
                  />
                </View>
                <If
                  when={breakdownRows().length > 0}
                  else={
                    <Text style={{ paddingVertical: 28, textAlign: 'center', fontSize: usageFontSize(12), color: u().l3 }}>
                      {t('usageInsights.empty.noRangeData')}
                    </Text>
                  }
                >
                  <View>
                    <Each of={breakdownRows()} key={row => row.key}>{(row, index) =>
                      <BreakdownRowView
                        row={row}
                        first={() => index() === 0}
                        dimmed={() => breakdownFiltered() && !row().selected}
                        gradient={() => gradientFor(row().seriesKey, index())}
                        formatCost={formatCost}
                        reveal={entranceProgress}
                        u={u}
                      />
                    }</Each>
                  </View>
                </If>
              </View>
            </If>
            </View>
          </Scroll>
        </View>

        {/* TAB 2: SUBSCRIPTION LIMITS */}
        <View style={{ width: pagerWidth() > 0 ? pagerWidth() : undefined, flex: pagerWidth() > 0 ? undefined : 1, height: '100%' }}>
          <Scroll
            testID="usage-insights-limits-scroll"
            scrollbar={androidUsage ? false : undefined}
            scrollbarInset={{ top: topChromeHeight(), bottom: isRootTab() ? (props.bottomInset ?? 0) : 0 }}
            scrollsToTop={props.active !== false && state().segment === 'limits'}
            class="flex-1"
            onScroll={handleLimitsScroll}
            scrollEventThrottle={16}
            contentStyle={scrollPadding()}
            onScrollDragEnd={settingsPullToRefresh(() => {
              triggerEntrance();
              void owner.refreshAll();
            })}
          >
            <View
              style={{
                width: '100%',
                maxWidth: 1180,
                alignSelf: 'center',
                gap: wide() ? 14 : 10,
                ...entranceStyle(),
              }}
            >
            {/* Controls Strip (.us-controls in .is-ios + desktop) */}
            <View class="flex-row items-center justify-between" style={{ gap: 8 }}>
              <Scroll horizontal bounces={false} scrollbar={false} scrollsToTop={false} style={{ flexShrink: 1 }}>
                <View class="flex-row items-center" style={{ gap: 6 }}>
                  <If when={wide()}>
                    <View
                      class="flex-row items-center"
                      style={{ height: 28, paddingHorizontal: 10, borderRadius: 999, backgroundColor: u().fill, gap: 6 }}
                    >
                      <Icon name="dashboard-3" size={13} color={u().l2} />
                      <Text style={{ fontSize: usageFontSize(12), color: u().l2 }}>
                        {t('usageInsights.limits.connectedCount', { count: quotaCards().length })}
                      </Text>
                    </View>
                    <If when={lowQuotaCount() > 0}>
                      <View
                        class="flex-row items-center"
                        style={{ height: 28, paddingHorizontal: 10, borderRadius: 999, backgroundColor: u().warnBg, gap: 6 }}
                      >
                        <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: u().warn }} />
                        <Text style={{ fontSize: usageFontSize(12), color: u().warn }}>
                          {t('usageInsights.limits.lowBanner', { count: lowQuotaCount() })}
                        </Text>
                      </View>
                    </If>
                  </If>

                  {/* Single borderless pill group (.us-pill-group) */}
                  <View
                    class="flex-row items-center"
                    style={{ padding: 2, borderRadius: 8, backgroundColor: u().fill, gap: 1 }}
                  >
                    <Each of={limitFilters()} key={item => item.id}>{(item) => {
                      const selected = computed(() => state().limitsFilter === item().id);
                      const isLowChip = computed(() => item().id === 'low');
                      return <Button
                        class="flex-row items-center justify-center"
                        style={{
                          height: wide() ? 24 : 26,
                          paddingHorizontal: wide() ? 9 : 8,
                          borderRadius: 6,
                          gap: 4,
                          backgroundColor: selected() ? u().segThumb : 'transparent',
                          ...(platform.os === 'android' ? {} : { boxShadow: selected() ? u().chipThumbShadow : undefined }),
                        }}
                        accessibilityState={{ selected: selected() }}
                        onPress={() => owner.setLimitsFilter(item().id)}
                      >
                        <Text
                          style={{
                            fontSize: usageFontSize(12),
                            fontWeight: selected() ? '600' : '500',
                            color: selected() ? u().l1 : u().l2,
                          }}
                        >
                          {item().label}
                        </Text>
                        <If when={!wide() && item().count > 0}>
                          <View
                            class="items-center justify-center"
                            style={{
                              minWidth: 15,
                              height: 15,
                              paddingHorizontal: 4,
                              borderRadius: 99,
                              backgroundColor: isLowChip() ? u().warnBg : u().fill2,
                            }}
                          >
                            <Text
                              style={{
                                fontSize: usageFontSize(10),
                                fontWeight: '600',
                                color: isLowChip() ? u().warn : u().l2,
                                fontVariant: ['tabular-nums'],
                              }}
                            >
                              {item().count}
                            </Text>
                          </View>
                        </If>
                      </Button>;
                    }}</Each>
                  </View>
                </View>
              </Scroll>

              {/* Remaining / Used mode toggle (.us-mini-seg) */}
              <View
                testID="usage-insights-limits-mode"
                class="flex-row items-center"
                style={{ padding: 2, borderRadius: 8, backgroundColor: u().fill2, gap: 1, flexShrink: 0 }}
              >
                <Each of={limitModes} key={mode => mode}>{(mode) => {
                  const selected = computed(() => state().limitsDisplayMode === mode());
                  return <Button
                    class="items-center justify-center"
                    style={{
                      height: wide() ? 24 : 26,
                      paddingHorizontal: wide() ? 9 : 8,
                      borderRadius: 6,
                      backgroundColor: selected() ? u().segThumb : 'transparent',
                      ...(platform.os === 'android' ? {} : { boxShadow: selected() ? u().chipThumbShadow : undefined }),
                    }}
                    accessibilityState={{ selected: selected() }}
                    onPress={() => owner.setLimitsDisplayMode(mode())}
                  >
                    <Text
                      style={{
                        fontSize: usageFontSize(12),
                        fontWeight: selected() ? '600' : '400',
                        color: selected() ? u().l1 : u().l2,
                      }}
                    >
                      {t(mode() === 'remaining' ? 'usageInsights.limits.modeRemaining' : 'usageInsights.limits.modeUsed')}
                    </Text>
                  </Button>;
                }}</Each>
              </View>
            </View>

            <If when={state().usage.refreshing && quotaCards().length === 0}>
              <SettingsSheetLoading active={pageActive() && state().segment === 'limits'} />
            </If>

            <If when={!state().usage.refreshing && quotaCards().length === 0}>
              <View
                class="items-center justify-center"
                style={{ ...cardSurface(wide() ? 16 : 26), paddingVertical: 56, paddingHorizontal: 24, gap: 8 }}
              >
                <View class="items-center justify-center" style={{ width: 44, height: 44, borderRadius: 14, backgroundColor: u().fill2 }}>
                  <Icon name="pulse" size={20} color={u().l2} />
                </View>
                <Text style={{ marginTop: 4, fontSize: usageFontSize(14), fontWeight: '600', color: u().l1, textAlign: 'center' }}>
                  {t('usageInsights.limits.emptyTitle')}
                </Text>
                <Text style={{ fontSize: usageFontSize(12), color: u().l2, textAlign: 'center', maxWidth: 420 }}>
                  {t('usageInsights.limits.emptyDescription')}
                </Text>
                <Button
                  class="flex-row items-center justify-center"
                  style={{
                    marginTop: 6,
                    height: 30,
                    paddingHorizontal: 12,
                    borderRadius: 999,
                    backgroundColor: u().accentBg,
                    gap: 6,
                  }}
                  onPress={() => props.onOpen({ page: 'usage', directory: props.directory })}
                >
                  <Icon name="settings-3" size={14} color={u().accentText} />
                  <Text style={{ fontSize: usageFontSize(12), fontWeight: '600', color: u().accentText }}>
                    {t('usageInsights.actions.configureProviders')}
                  </Text>
                </Button>
              </View>
            </If>

            <If when={quotaCards().length > 0 && visibleQuotaCards().length === 0}>
              <View
                class="items-center justify-center"
                style={{ ...cardSurface(wide() ? 16 : 26), paddingVertical: 40, paddingHorizontal: 24 }}
              >
                <Text style={{ fontSize: usageFontSize(12), color: u().l2 }}>{t('usageInsights.limits.filterEmpty')}</Text>
              </View>
            </If>

            {/* Quota cards follow the saved header usage order. */}
            <View class="flex-row flex-wrap justify-between items-start" style={{ rowGap: wide() ? 12 : 10 }}>
              <Each of={visibleQuotaCards()} key={card => card.id}>{(card) => {
                const expanded = computed(() => Boolean(expandedProviders()[card().id]));
                const models = computed(() => card().models);
                const accountCount = computed(() => card().rows.filter((row) => row.account).length);
                const sourceLabel = computed(() => [
                  card().isMagpie ? 'Magpie' : null,
                  accountCount() > 1 ? t('usageInsights.limits.accountCount', { count: accountCount() }) : null,
                ].filter(Boolean).join(' · '));
                const updated = () => formatTimeForLocale(card().result.fetchedAt, nativeTimeFormat() ?? 'auto', intlLocale(), { fallback: '' });
                const cardRefreshTarget = computed(() => resolveMagpieRefreshTarget(card().result));
                const hasRefreshableAccounts = computed(() => (
                  card().isMagpie
                  && accountCount() > 1
                  && card().rows.some((row) => row.account && Boolean(resolveMagpieRefreshTarget(card().result, row)))
                ));
                const showAccountRefresh = computed(() => hasRefreshableAccounts());
                const showCardRefresh = computed(() => Boolean(cardRefreshTarget()) && !showAccountRefresh());

                return <View
                  testID={`usage-insights-limit-card-${card().id}`}
                  style={{
                    ...cardSurface(24, card().hasLowQuota),
                    ...(card().hasLowQuota ? { backgroundImage: u().urgentWash } : {}),
                    width: wide() ? '49%' : '100%',
                    overflow: 'hidden',
                  }}
                >
                  <View
                    style={{
                      paddingTop: wide() ? 18 : 16,
                      paddingHorizontal: wide() ? 20 : 16,
                      paddingBottom: wide() ? 18 : 16,
                      gap: wide() ? 18 : 12,
                    }}
                  >
                    {/* Card Identity Header (.us-qc-id) */}
                    <View
                      class="flex-row"
                      style={{
                        alignItems: wide() ? 'flex-start' : 'center',
                        gap: wide() ? 12 : 10,
                      }}
                    >
                      <UsageBrandTile
                        providerID={card().id}
                        size={38}
                        dark={u() === INSIGHTS_DARK}
                        ink={u().l1}
                        border={u().cardBd}
                      />

                      <View class="flex-1 min-w-0">
                        <Text
                          style={{
                            fontSize: usageFontSize(wide() ? 15 : 14),
                            fontWeight: '700',
                            color: u().l1,
                            numberOfLines: 1,
                          }}
                        >
                          {card().result.providerName}
                        </Text>

                        <View
                          class="flex-row flex-wrap items-center"
                          style={{
                            marginTop: wide() ? 4 : 2,
                            columnGap: 6,
                            rowGap: 3,
                          }}
                        >
                          <If when={!!sourceLabel()}>
                            <Text style={{ fontSize: usageFontSize(wide() ? 11.5 : 11), color: u().l2 }}>
                              {sourceLabel()}
                            </Text>
                          </If>
                          <If when={card().result.fetchedAt > 0 && !!updated()}>
                            <View class="flex-row items-center" style={{ gap: 4 }}>
                              <Icon name="time" size={11} color={u().l3} />
                              <Text style={{ fontSize: usageFontSize(11), color: u().l3 }}>
                                {t('usageInsights.status.updatedAt', { time: updated() })}
                              </Text>
                            </View>
                          </If>
                          <If when={models().length > 0}>
                            <Button
                              class="flex-row items-center"
                              style={{
                                height: wide() ? 20 : 18,
                                paddingHorizontal: wide() ? 7 : 6,
                                borderRadius: 6,
                                backgroundColor: u().fill,
                                gap: 2,
                              }}
                              accessibilityState={{ expanded: expanded() }}
                              onPress={() => toggleExpanded(card().id)}
                            >
                              <Text style={{ fontSize: usageFontSize(wide() ? 11 : 10.5), fontWeight: '600', color: u().accentText }}>
                                {expanded()
                                  ? t('usageInsights.limits.collapse')
                                  : t('usageInsights.limits.viewModels', { count: models().length })}
                              </Text>
                              <Icon name={expanded() ? 'arrow-up-s' : 'arrow-down-s'} size={12} color={u().accentText} />
                            </Button>
                          </If>
                        </View>
                      </View>
                      <If when={showCardRefresh()}>
                        {itemRefreshButton({
                          testID: () => `usage-insights-limit-refresh-${card().id}`,
                          label: () => t('usageInsights.actions.refreshProvider', { provider: card().result.providerName }),
                          target: cardRefreshTarget,
                          size: 30,
                          iconSize: 15,
                        })}
                      </If>
                    </View>

                    {/* Empty / Error Card Body */}
                    <If when={card().rows.length === 0}>
                      <If
                        when={!card().result.ok}
                        else={
                          <View
                            style={{
                              paddingVertical: 14,
                              paddingHorizontal: 12,
                              borderRadius: 10,
                              borderWidth: 0.5,
                              borderStyle: 'dashed',
                              borderColor: u().sep,
                            }}
                          >
                            <Text style={{ fontSize: usageFontSize(12), color: u().l3, textAlign: 'center' }}>
                              {t('usageInsights.limits.noActiveWindow')}
                            </Text>
                          </View>
                        }
                      >
                        <View
                          style={{
                            paddingVertical: 10,
                            paddingHorizontal: 12,
                            borderRadius: 10,
                            backgroundColor: u().critBg,
                          }}
                        >
                          <Text style={{ fontSize: usageFontSize(12), color: u().crit }}>
                            {card().result.error || t('usageInsights.limits.fetchFailed')}
                          </Text>
                        </View>
                      </If>
                    </If>

                    {/* Account / Primary Quota Rows */}
                    <If when={card().rows.length > 0}>
                      <View style={{ gap: wide() ? 18 : 12 }}>
                        <Each of={card().rows} key={(row, index) => `${row.id}:${index}`}>{(row, index) => {
                          const accountName = () => row().name || row().user || row().id;
                          const accountUser = () => (row().user && row().user !== accountName() ? row().user : '');
                          const accountRefreshTarget = computed(() => (
                            showAccountRefresh() ? resolveMagpieRefreshTarget(card().result, row()) : null
                          ));
                          return <View
                            style={{
                              gap: 12,
                              ...(index() > 0 ? { borderTopWidth: 1, borderTopColor: u().sep, paddingTop: wide() ? 16 : 12 } : {}),
                            }}
                          >
                            <If when={row().account}>
                              <View class="flex-row items-center justify-between" style={{ gap: 8 }}>
                                <View class="flex-1 min-w-0 flex-row flex-wrap items-center" style={{ columnGap: 8, rowGap: 4 }}>
                                  <Text style={{ fontSize: usageFontSize(13), fontWeight: '600', color: u().l1 }}>{accountName()}</Text>
                                  <If when={!!accountUser()}>
                                    <Text style={{ fontSize: usageFontSize(11.5), color: u().l2 }}>{accountUser()}</Text>
                                  </If>
                                  <If when={!!row().plan && row().plan !== accountName()}>
                                    <View
                                      class="items-center justify-center"
                                      style={{
                                        height: 17,
                                        paddingHorizontal: 7,
                                        borderRadius: 999,
                                        backgroundColor: u().fill2,
                                      }}
                                    >
                                      <Text style={{ fontSize: usageFontSize(10), fontWeight: '600', color: u().l2 }}>{row().plan}</Text>
                                    </View>
                                  </If>
                                  <If when={row().stale}>
                                    <Text style={{ fontSize: usageFontSize(11.5), color: u().l2 }}>{t('settings.usage.magpie.cached')}</Text>
                                  </If>
                                </View>
                                <If when={!!accountRefreshTarget()}>
                                  {itemRefreshButton({
                                    testID: () => `usage-insights-limit-refresh-${card().id}-${row().id}`,
                                    label: () => t('usageInsights.actions.refreshAccount', { account: accountName() }),
                                    target: accountRefreshTarget,
                                    size: 26,
                                    iconSize: 13,
                                  })}
                                </If>
                              </View>
                            </If>

                            <If when={!!row().error}>
                              <View
                                style={{
                                  paddingVertical: 10,
                                  paddingHorizontal: 12,
                                  borderRadius: 10,
                                  backgroundColor: u().critBg,
                                }}
                              >
                                <Text style={{ fontSize: usageFontSize(12), color: u().crit }}>{t('usageInsights.limits.fetchFailed')}</Text>
                              </View>
                            </If>

                            <If when={row().windows.length > 0}>
                              <QuotaWindows
                                windows={row().windows}
                                mode={state().limitsDisplayMode}
                                now={state().usage.now}
                                u={u}
                                wide={wide}
                                reveal={entranceProgress}
                              />
                            </If>

                            <If when={row().windows.length === 0 && !row().error}>
                              <View
                                style={{
                                  paddingVertical: 14,
                                  paddingHorizontal: 12,
                                  borderRadius: 10,
                                  borderWidth: 0.5,
                                  borderStyle: 'dashed',
                                  borderColor: u().sep,
                                }}
                              >
                                <Text style={{ fontSize: usageFontSize(12), color: u().l3, textAlign: 'center' }}>
                                  {t('usageInsights.limits.noActiveWindow')}
                                </Text>
                              </View>
                            </If>
                          </View>;
                        }}</Each>
                      </View>
                    </If>
                  </View>

                  {/* Expanded Model Quotas Drawer (.us-qc-accounts) */}
                  <If when={models().length > 0 && expanded()}>
                    <View
                      style={{
                        borderTopWidth: 0.5,
                        borderTopColor: u().sep,
                        backgroundColor: u().fill,
                        paddingTop: wide() ? 10 : 8,
                        paddingHorizontal: wide() ? 20 : 14,
                        paddingBottom: wide() ? 12 : 10,
                        gap: wide() ? 7 : 6,
                      }}
                    >
                      <Each of={models().slice(0, 8)} key={model => model[0]}>{(model) =>
                        <View class="flex-row flex-wrap items-center justify-between" style={{ gap: 10 }}>
                          <Text style={{ fontSize: usageFontSize(12), fontWeight: '600', color: u().l1 }}>{model()[0]}</Text>
                          <Text style={{ fontSize: usageFontSize(11.5), color: u().l2, fontVariant: ['tabular-nums'] }}>
                            {describeModelWindows(
                              model()[1].windows,
                              state().limitsDisplayMode,
                              t('usageInsights.limits.leftShort'),
                              t('usageInsights.limits.usedShort'),
                            )}
                          </Text>
                        </View>
                      }</Each>
                    </View>
                  </If>
                </View>;
              }}</Each>
            </View>

            {/* Footnote (.us-limits-foot) */}
            <View class="flex-row items-start" style={{ paddingVertical: 2, paddingHorizontal: 4, gap: 8 }}>
              <View style={{ marginTop: 2 }}>
                <Icon name="information" size={13} color={u().l3} />
              </View>
              <Text style={{ flex: 1, fontSize: usageFontSize(wide() ? 11.5 : 11), color: u().l3, lineHeight: usageFontSize(17) }}>
                {t('usageInsights.limits.footnoteMarker')}
              </Text>
            </View>
            </View>
          </Scroll>
        </View>
      </View>
    </Scroll>
    <SettingsErrorToast testID="usage-insights-refresh-failed" title={quotaRefreshFailed() && t('settings.usage.page.state.refreshFailedTitle')} />
  </View>;
}
