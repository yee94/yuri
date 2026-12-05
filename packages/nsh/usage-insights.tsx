import { Canvas, cleanup, colorScheme, computed, effect, lifecycle, locale, platform, reduceMotion, Scroll, signal, Text, untracked, View, type ScrollRef } from 'nsh';
import { Button } from 'nsh/base';
import { language, t } from './i18n';
import { nativeTimeFormat } from './appearance';
import { Icon } from './Icon';
import { HeaderProviderLogo } from './chat-header-provider-logo';
import { NativeSelect } from './native-select';
import { navigationIconActionClass } from './navigation-actions';
import { createOuterHeaderCollapse, OuterHeader, OuterHeaderAction, outerHeaderOverlap } from './outer-header';
import { outerHeaderContentTop } from './outer-header-core';
import { formatTimeForLocale } from '../ui/src/lib/time-format-core';
import type { UsageAnalyticsBucket, UsageAnalyticsGroupBy, UsageAnalyticsHeatmapCell, UsageAnalyticsRange, UsageAnalyticsSeriesItem } from '../ui/src/types/usageAnalytics';
import type { UsageWindow } from '../ui/src/types/quota';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import {
  SettingsConfirmButton,
  SettingsPageActions,
  SettingsSheetLoading,
  settingsPageContent,
  settingsPageLifetime,
  settingsPullToRefresh,
} from './settings-controls';
import { createUsageQuotaHelpers } from './settings-usage-quota';
import { usageValueLabel } from './settings-usage-core';
import {
  clampUsagePercent,
  createUsageInsightsController,
  formatInsightsCompact,
  formatInsightsCurrency,
  formatInsightsDelta,
  formatInsightsShare,
  type UsageInsightsSegment,
  type UsageInsightsState,
  type UsageLimitsFilter,
} from './usage-insights-core';

const intlLocale = () => language() === 'system' ? locale() : language();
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
  series: readonly [string, string, string, string, string, string];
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
  series: ['#1677e5', '#f07a2a', '#16a34a', '#9b4dff', '#d6a100', '#64748b'],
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
  series: ['#3b9eff', '#ff9a4d', '#4ade80', '#b86dff', '#ffc73d', '#8b93a8'],
};

const formatInt = (value: number): string => Math.round(value).toLocaleString();

function seriesColor(palette: InsightsPalette, index: number, key?: string): string {
  if (key === '__other__') return palette.series[5];
  return palette.series[index % 5];
}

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

function readSeriesValue(bucket: UsageAnalyticsBucket, key: string, metric: 'cost' | 'sessions'): number {
  const cell = bucket.breakdown?.[key];
  if (!cell) return 0;
  return metric === 'cost' ? cell.costUsd : cell.sessions;
}

function readBucketValue(bucket: UsageAnalyticsBucket, metric: 'cost' | 'sessions'): number {
  return metric === 'cost' ? bucket.totalCostUsd : bucket.sessions;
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
          fontSize: props.wide() ? 12 : 11,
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
              fontSize: props.wide() ? 10.5 : 10,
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
            fontSize: props.wide() ? 24 : 20,
            fontWeight: '700',
            color: props.u().l1,
            fontVariant: ['tabular-nums'],
          }}
        >
          {usageValueLabel(win(), props.mode)}
        </Text>
      </View>
    }>
      <View class="flex-row items-baseline" style={{ marginTop: props.wide() ? 4 : 2 }}>
        <Text
          style={{
            fontSize: props.wide() ? 34 : 24,
            fontWeight: '700',
            lineHeight: props.wide() ? 36 : 26,
            color: low() ? props.u().warn : props.u().l1,
            fontVariant: ['tabular-nums'],
          }}
        >
          {animatedPercent()}
        </Text>
        <Text
          style={{
            fontSize: props.wide() ? 16 : 13,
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
            fontSize: props.wide() ? 12 : 11,
            marginLeft: props.wide() ? 6 : 4,
            color: props.u().l2,
            numberOfLines: 1,
          }}
        >
          {t(props.mode === 'remaining' ? 'usageInsights.limits.leftShort' : 'usageInsights.limits.usedShort')}
          {win().valueLabel ? ` · ${win().valueLabel}` : ''}
        </Text>
      </View>

      <View style={{ marginTop: props.wide() ? 10 : 6, gap: props.wide() ? 6 : 4 }}>
        <View class="flex-row items-center" style={{ gap: props.wide() ? 9 : 0 }}>
          <If when={props.wide()}>
            <Text style={{ fontSize: 10.5, color: props.u().l3, width: 26 }}>
              {t(props.mode === 'remaining' ? 'usageInsights.limits.leftShort' : 'usageInsights.limits.usedShort')}
            </Text>
          </If>
          <View style={{ flex: 1, height: props.wide() ? 15 : 9, borderRadius: 3, overflow: 'hidden' }}>
            <Canvas accessible={false} style={{ width: '100%', height: props.wide() ? 15 : 9 }} draw={(cx, { width, height }) => {
              const u = props.u();
              const step = 6.5;
              const tickWidth = 3.5;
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
                cx.fillRect(x, 0, w, height);
                if (filled > x) {
                  cx.fillStyle = fill;
                  cx.fillRect(x, 0, Math.min(filled - x, w), height);
                }
              }
            }} />
          </View>
        </View>

        <If when={timeFill() !== null}>
          <View class="flex-row items-center" style={{ gap: props.wide() ? 9 : 0 }}>
            <If when={props.wide()}>
              <Text style={{ fontSize: 10.5, color: props.u().l3, width: 26 }}>
                {t('usageInsights.limits.trackTime')}
              </Text>
            </If>
            <View
              accessible={false}
              style={{ flex: 1, height: props.wide() ? 3.5 : 3, borderRadius: 99, backgroundColor: props.u().fill2, overflow: 'hidden' }}
            >
              <View style={{ height: '100%', width: `${timeFill()!}%`, borderRadius: 99, backgroundColor: props.u().l3 }} />
            </View>
          </View>
        </If>
      </View>
    </If>

    <If when={!!resetClock() || !!resetCountdown()}>
      <View class="flex-row flex-wrap items-center" style={{ marginTop: props.wide() ? 8 : 5, columnGap: props.wide() ? 5 : 3, rowGap: 1 }}>
        <If when={!!resetClock()}>
          <Text style={{ fontSize: props.wide() ? 11.5 : 10.5, color: props.u().l2, fontVariant: ['tabular-nums'] }}>
            {resetClock()}
          </Text>
        </If>
        <If when={!!resetCountdown()}>
          <Text style={{ fontSize: props.wide() ? 11.5 : 10.5, color: props.u().l3, fontVariant: ['tabular-nums'] }}>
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

function DeltaLine(props: { delta: number | null | undefined; label: string; u: () => InsightsPalette }) {
  const formatted = computed(() => formatInsightsDelta(props.delta));
  const isUp = computed(() => (props.delta ?? 0) >= 0);
  return <If when={!!formatted()}>
    <View class="flex-row items-center" style={{ marginTop: 4, gap: 3 }}>
      <Icon name={isUp() ? 'arrow-right-up' : 'arrow-right-down'} size={13} color={isUp() ? props.u().good : props.u().l2} />
      <Text style={{ fontSize: 12, fontWeight: '500', color: isUp() ? props.u().good : props.u().l2, fontVariant: ['tabular-nums'] }}>
        {props.label} {formatted()}
      </Text>
    </View>
  </If>;
}

function NativeUsageBarPlot(props: {
  buckets: () => UsageAnalyticsBucket[];
  series: () => UsageAnalyticsSeriesItem[];
  metric: 'cost' | 'sessions';
  formatValue: (value: number) => string;
  emptyLabel: string;
  soloKey: () => string | null;
  onSoloChange: (key: string | null) => void;
  reveal: () => number;
  u: () => InsightsPalette;
  wide: () => boolean;
}) {
  const visibleBuckets = computed(() => {
    const all = props.buckets();
    return all.length > 30 ? all.slice(all.length - 30) : all;
  });
  const isGrouped = computed(() => {
    const s = props.series();
    return s.length > 0 && !(s.length === 1 && s[0]?.key === 'total');
  });
  const solo = computed(() => {
    const current = props.soloKey();
    return isGrouped() && current && props.series().some((item) => item.key === current) ? current : null;
  });
  const legend = computed(() => {
    if (!isGrouped()) return [];
    const buckets = visibleBuckets();
    const series = props.series();
    let grand = 0;
    const totals = series.map((item) => {
      let sum = 0;
      for (const bucket of buckets) sum += readSeriesValue(bucket, item.key, props.metric);
      grand += sum;
      return sum;
    });
    return series.map((item, idx) => ({
      key: item.key,
      label: item.label,
      color: seriesColor(props.u(), idx, item.key),
      total: totals[idx] ?? 0,
      share: grand > 0 ? Math.round(((totals[idx] ?? 0) / grand) * 100) : 0,
    }));
  });
  const valueOf = (bucket: UsageAnalyticsBucket) => (
    solo() ? readSeriesValue(bucket, solo()!, props.metric) : readBucketValue(bucket, props.metric)
  );
  const maxVal = computed(() => {
    let max = 0;
    for (const bucket of visibleBuckets()) max = Math.max(max, valueOf(bucket));
    return max;
  });
  const stepLabelEvery = computed(() => {
    const len = visibleBuckets().length;
    return len <= 7 ? 1 : len <= 24 ? 4 : 5;
  });
  const plotHeight = () => props.wide() ? 118 : 92;

  return <View style={{ flex: 1 }}>
    <If when={isGrouped() && legend().length > 0}>
      <View class="flex-row flex-wrap" style={{ gap: 4, marginBottom: props.wide() ? 8 : 6 }}>
        <Each of={legend()} key={item => item.key}>{(item) => {
          const isOn = computed(() => solo() === item().key);
          const dimmed = computed(() => Boolean(solo()) && !isOn());
          return <Button
            style={{
              height: 23,
              paddingHorizontal: 7,
              borderRadius: 6,
              backgroundColor: isOn() ? props.u().fill2 : 'transparent',
              opacity: dimmed() ? 0.38 : 1,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 5,
            }}
            onPress={() => props.onSoloChange(isOn() ? null : item().key)}
          >
            <View style={{ width: 8, height: 8, borderRadius: 2.5, backgroundColor: item().color }} />
            <Text style={{ fontSize: 11.5, color: props.u().l1, maxWidth: 120, numberOfLines: 1 }}>{item().label}</Text>
            <Text style={{ fontSize: 11.5, fontWeight: '600', color: props.u().l1, fontVariant: ['tabular-nums'] }}>
              {props.formatValue(item().total)}
            </Text>
            <Text style={{ fontSize: 11, color: props.u().l2, fontVariant: ['tabular-nums'] }}>{item().share}%</Text>
          </Button>;
        }}</Each>
      </View>
    </If>

    <If
      when={visibleBuckets().length > 0 && maxVal() > 0}
      else={
        <View
          class="items-center justify-center"
          style={{
            height: plotHeight(),
            marginTop: 4,
            borderRadius: 10,
            borderWidth: 0.5,
            borderStyle: 'dashed',
            borderColor: props.u().sep,
          }}
        >
          <Text style={{ fontSize: 12, color: props.u().l3 }}>{props.emptyLabel}</Text>
        </View>
      }
    >
      <View style={{ marginTop: 4 }}>
        <View class="flex-row items-stretch">
          <View style={{ flex: 1, height: plotHeight(), position: 'relative' }}>
            {/* Horizontal grid lines */}
            <View accessible={false} style={{ position: 'absolute', left: 0, right: 0, top: 0, borderTopWidth: 0.5, borderTopColor: props.u().sep }} />
            <View accessible={false} style={{ position: 'absolute', left: 0, right: 0, top: plotHeight() / 2, borderTopWidth: 0.5, borderTopColor: props.u().sep }} />
            <View accessible={false} style={{ position: 'absolute', left: 0, right: 0, bottom: 0, borderTopWidth: 0.5, borderTopColor: props.u().sep }} />

            <View class="flex-row items-end" style={{ height: plotHeight(), gap: 2 }}>
              <Each of={visibleBuckets()} key={bucket => bucket.ts}>{(bucket, idx) => {
                const isNow = computed(() => idx() === visibleBuckets().length - 1);
                const val = computed(() => valueOf(bucket()));
                const barHeight = computed(() => {
                  const max = maxVal();
                  if (max <= 0 || val() <= 0) return 0;
                  return Math.max(3, Math.round((val() / max) * plotHeight() * props.reveal()));
                });
                const segments = computed(() => {
                  if (!isGrouped()) return [];
                  const total = solo() ? readSeriesValue(bucket(), solo()!, props.metric) : readBucketValue(bucket(), props.metric);
                  if (total <= 0) return [];
                  return legend()
                    .filter((item) => !solo() || item.key === solo())
                    .map((item) => ({ key: item.key, color: item.color, val: readSeriesValue(bucket(), item.key, props.metric) }))
                    .filter((seg) => seg.val > 0)
                    .map((seg) => ({
                      key: seg.key,
                      color: seg.color,
                      height: Math.max(2, Math.round((seg.val / total) * barHeight())),
                    }))
                    .reverse();
                });

                return <View class="flex-1 h-full justify-end items-center">
                  <If when={barHeight() > 0}>
                    <If
                      when={isGrouped()}
                      else={
                        <View
                          style={{
                            width: '56%',
                            maxWidth: 20,
                            height: barHeight(),
                            borderTopLeftRadius: 4,
                            borderTopRightRadius: 4,
                            borderBottomLeftRadius: 1.5,
                            borderBottomRightRadius: 1.5,
                            backgroundColor: isNow() ? props.u().accent : props.u().barMuted,
                          }}
                        />
                      }
                    >
                      <View
                        style={{
                          width: '56%',
                          maxWidth: 20,
                          height: barHeight(),
                          borderTopLeftRadius: 4,
                          borderTopRightRadius: 4,
                          borderBottomLeftRadius: 1.5,
                          borderBottomRightRadius: 1.5,
                          overflow: 'hidden',
                          justifyContent: 'flex-end',
                          gap: 1.5,
                        }}
                      >
                        <Each of={segments()} key={seg => seg.key}>{(seg) =>
                          <View style={{ width: '100%', height: seg().height, backgroundColor: seg().color }} />
                        }</Each>
                      </View>
                    </If>
                  </If>
                </View>;
              }}</Each>
            </View>
          </View>

          {/* Right Y-axis labels */}
          <View class="justify-between" style={{ width: props.wide() ? 52 : 46, paddingLeft: 6, height: plotHeight() }}>
            <Text style={{ fontSize: 10, color: props.u().l3, fontVariant: ['tabular-nums'], numberOfLines: 1 }}>{props.formatValue(maxVal())}</Text>
            <Text style={{ fontSize: 10, color: props.u().l3, fontVariant: ['tabular-nums'], numberOfLines: 1 }}>{props.formatValue(maxVal() / 2)}</Text>
            <Text style={{ fontSize: 10, color: props.u().l3, fontVariant: ['tabular-nums'], numberOfLines: 1 }}>0</Text>
          </View>
        </View>

        {/* X-axis labels */}
        <View class="flex-row" style={{ marginTop: 6, marginRight: props.wide() ? 52 : 46, gap: 2 }}>
          <Each of={visibleBuckets()} key={bucket => bucket.ts}>{(bucket, idx) => {
            const isNow = computed(() => idx() === visibleBuckets().length - 1);
            const show = computed(() => isNow() || idx() % stepLabelEvery() === 0);
            return <Text
              style={{
                flex: 1,
                textAlign: 'center',
                fontSize: 10.5,
                fontWeight: isNow() ? '600' : '400',
                color: isNow() ? props.u().l1 : props.u().l3,
                fontVariant: ['tabular-nums'],
                numberOfLines: 1,
              }}
            >
              {show() ? bucket().label : ''}
            </Text>;
          }}</Each>
        </View>
      </View>
    </If>
  </View>;
}

/** Standalone mobile Usage & Limits insights page in NSH, matching the eficy / mobile webview design 1:1. */
export function UsageInsightsPage(props: SettingsCallbacks & SettingsRoute & { directory?: string; active?: boolean; showTitle?: boolean; topInset?: number; bottomInset?: number }) {
  const lifetime = settingsPageLifetime(() => props.active !== false && lifecycle() === 'active');
  const initialOp = lifetime.operation();
  const isRootTab = () => props.showTitle === true;
  const headerCollapse = createOuterHeaderCollapse();

  const defaultCurrency = /^zh\b/i.test(intlLocale()) ? 'CNY' : 'USD';
  const owner = createUsageInsightsController({
    send: initialOp?.request ?? (async () => { throw new Error('Runtime changed'); }),
    current: initialOp?.current ?? (() => false),
    directory: props.directory,
    identityKey: lifetime.identityKey,
    defaultCurrency,
    changed: (next) => state.set(next),
  });
  const state = signal<UsageInsightsState>(owner.state());
  const soloSeries = signal<string | null>(null);
  const expandedProviders = signal<Record<string, boolean>>({});
  const contentWidth = signal(0);
  const entranceProgress = signal(reduceMotion() ? 1 : 0.15);

  let scroll!: ScrollRef;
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

  const u = computed<InsightsPalette>(() => (colorScheme() === 'dark' ? INSIGHTS_DARK : INSIGHTS_LIGHT));
  const wide = computed(() => contentWidth() >= 840);
  const splitWide = computed(() => contentWidth() >= 820);
  const quotaCards = computed(() => state().quotaCards);
  const lowQuotaCount = computed(() => quotaCards().filter((card) => card.hasLowQuota).length);
  const magpieCount = computed(() => quotaCards().filter((card) => card.isMagpie).length);

  const visibleQuotaCards = computed(() => {
    const f = state().limitsFilter;
    if (f === 'low') return quotaCards().filter((card) => card.hasLowQuota);
    if (f === 'magpie') return quotaCards().filter((card) => card.isMagpie);
    return quotaCards();
  });

  const heatmapWeeks = computed(() => {
    const all = buildHeatmapWeeks(state().analytics?.heatmap ?? []);
    return wide() ? all : all.slice(-18);
  });

  const monthFormatter = computed(() => new Intl.DateTimeFormat(intlLocale(), { month: 'short', timeZone: 'UTC' }));

  const hasFilters = computed(() => Boolean(state().provider || state().model || state().project));
  const segments: readonly UsageInsightsSegment[] = ['overview', 'limits'];
  const limitModes = ['remaining', 'usage'] as const;
  const ranges: readonly UsageAnalyticsRange[] = ['24h', '7d', '30d', '90d'];
  const groupKeys: readonly UsageAnalyticsGroupBy[] = ['total', 'provider', 'model', 'project'];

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

  const switchSegment = (next: UsageInsightsSegment) => {
    if (state().segment === next) return;
    owner.setSegment(next);
    triggerEntrance();
  };

  const toggleExpanded = (providerId: string) => {
    expandedProviders.set({ ...expandedProviders(), [providerId]: !expandedProviders()[providerId] });
  };

  const providerFilterItems = computed(() => [
    { value: '', title: t('usageInsights.filters.allProviders') },
    ...(state().analytics?.availableFilters.providers ?? []).map((p) => ({ value: p.id, title: p.label })),
  ]);

  const projectFilterItems = computed(() => [
    { value: '', title: t('usageInsights.filters.allProjects') },
    ...(state().analytics?.availableFilters.projects ?? []).map((p) => ({ value: p.dir, title: p.label })),
  ]);

  const providerFilterTitle = computed(() => (
    providerFilterItems().find((item) => item.value === (state().provider ?? ''))?.title ?? t('usageInsights.filters.allProviders')
  ));

  const projectFilterTitle = computed(() => (
    projectFilterItems().find((item) => item.value === (state().project ?? ''))?.title ?? t('usageInsights.filters.allProjects')
  ));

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

  const scrollPadding = () => {
    const base = settingsPageContent();
    return {
      paddingTop: isRootTab() ? outerHeaderContentTop(props.topInset) : Math.max(8, base.paddingTop),
      paddingBottom: isRootTab() ? Math.max(32, (props.bottomInset ?? 0) + 40) : Math.max(32, base.paddingBottom),
      paddingHorizontal: wide() ? 26 : 12,
      gap: wide() ? 14 : 10,
    };
  };

  return <View class="flex-1" style={{ backgroundColor: u().bg }}>
    <If when={isRootTab()} else={
      <SettingsPageActions register={props.registerHeader}>
        <View class="flex-row items-center gap-2">
          <SettingsConfirmButton
            inNavigationBar={!!props.registerHeader}
            testID="usage-insights-refresh"
            icon="refresh"
            label={t('usageInsights.actions.refresh')}
            onPress={() => {
              triggerEntrance();
              void owner.refreshAll();
            }}
          />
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
      <OuterHeader title={t('usageInsights.title')} collapse={headerCollapse} topInset={props.topInset} fadeColor={u().bg}>
        <OuterHeaderAction
          testID="usage-insights-refresh"
          accessibilityLabel={t('usageInsights.actions.refresh')}
          onPress={() => {
            triggerEntrance();
            void owner.refreshAll();
          }}
        >
          <Icon name="refresh" size={18} />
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

    <Scroll
      testID="usage-insights-scroll"
      ref={scroll}
      scrollsToTop={props.active !== false}
      class="flex-1"
      style={isRootTab() ? outerHeaderOverlap(props.topInset) : undefined}
      onScroll={isRootTab() ? headerCollapse.onScroll : undefined}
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
          opacity: entranceProgress() >= 1 ? 1 : 0.45,
          transform: [{ translateY: entranceProgress() >= 1 ? 0 : 14 }],
          ...(reduceMotion()
            ? {}
            : {
              transitionProperty: 'opacity, transform',
              transitionTimingFunction: 'spring(320, 26)',
            }),
        }}
        onLayout={(event) => contentWidth.set(event.bounds.size.width)}
      >
        {/* iOS 26 Liquid Glass Segmented Control (.us-seg.us-seg-ios) */}
        <View
          class="flex-row"
          style={{
            height: 36,
            borderRadius: 18,
            padding: 3,
            backgroundColor: hasIos26Glass ? 'transparent' : u().segBg,
            ...(hasIos26Glass ? { glassEffect: 'regular' as const } : {}),
          }}
        >
          <Each of={segments} key={seg => seg}>{(seg) => {
            const active = computed(() => state().segment === seg());
            return <Button
              testID={`usage-insights-tab-${seg()}`}
              class="flex-1 flex-row items-center justify-center"
              style={{
                height: 30,
                borderRadius: 15,
                gap: 5,
                backgroundColor: active() ? u().segThumb : 'transparent',
                borderWidth: active() ? 0.5 : 0,
                borderColor: active() ? u().segThumbBd : 'transparent',
                ...(platform.os === 'android' ? {} : { boxShadow: active() ? u().segThumbShadow : undefined }),
              }}
              accessibilityState={{ selected: active() }}
              onPress={() => switchSegment(seg())}
            >
              <Text
                style={{
                  fontSize: 13.5,
                  fontWeight: active() ? '600' : '500',
                  color: active() ? u().l1 : u().l2,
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

        {/* TAB 1: USAGE OVERVIEW */}
        <If when={state().segment === 'overview'}>
          <View style={{ gap: wide() ? 14 : 10 }}>
            {/* Controls Strip (.us-controls) */}
            <View style={{ gap: 8 }}>
              <View class="flex-row items-center justify-between" style={{ gap: 8 }}>
                {/* Range pill group (.us-pill-group) */}
                <View
                  class="flex-row items-center"
                  style={{ padding: 2, borderRadius: 8, backgroundColor: u().fill, gap: 1, flexShrink: 0 }}
                >
                  <Each of={ranges} key={r => r}>{(r) => {
                    const selected = computed(() => state().range === r());
                    return <Button
                      testID={`usage-insights-range-${r()}`}
                      class="items-center justify-center"
                      style={{
                        height: 26,
                        paddingHorizontal: 8,
                        borderRadius: 6,
                        backgroundColor: selected() ? u().segThumb : 'transparent',
                        ...(platform.os === 'android' ? {} : { boxShadow: selected() ? u().chipThumbShadow : undefined }),
                      }}
                      accessibilityState={{ selected: selected() }}
                      onPress={() => {
                        owner.setRange(r());
                        triggerEntrance();
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: selected() ? '600' : '500',
                          color: selected() ? u().l1 : u().l2,
                        }}
                      >
                        {rangeLabel(r())}
                      </Text>
                    </Button>;
                  }}</Each>
                </View>

                {/* GroupBy mini seg (.us-mini-seg) */}
                <Scroll horizontal scrollbar={false} style={{ flexShrink: 1 }}>
                  <View class="flex-row items-center" style={{ gap: 7 }}>
                    <If when={wide()}>
                      <Text style={{ fontSize: 12, color: u().l2 }}>{t('usageInsights.filters.groupBy')}</Text>
                    </If>
                    <View class="flex-row items-center" style={{ padding: 2, borderRadius: 8, backgroundColor: u().fill2, gap: 1 }}>
                      <Each of={groupKeys} key={g => g}>{(g) => {
                        const selected = computed(() => state().groupBy === g());
                        return <Button
                          class="items-center justify-center"
                          style={{
                            height: 26,
                            paddingHorizontal: 8,
                            borderRadius: 6,
                            backgroundColor: selected() ? u().segThumb : 'transparent',
                            ...(platform.os === 'android' ? {} : { boxShadow: selected() ? u().chipThumbShadow : undefined }),
                          }}
                          accessibilityState={{ selected: selected() }}
                          onPress={() => {
                            soloSeries.set(null);
                            owner.setGroupBy(g());
                            triggerEntrance();
                          }}
                        >
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: selected() ? '600' : '400',
                              color: selected() ? u().l1 : u().l2,
                            }}
                          >
                            {groupLabel(g())}
                          </Text>
                        </Button>;
                      }}</Each>
                    </View>
                  </View>
                </Scroll>
              </View>

              {/* Filter pills horizontal row (.us-filter-scroll) */}
              <Scroll horizontal scrollbar={false}>
                <View class="flex-row items-center" style={{ gap: 6 }}>
                  <NativeSelect
                    testID="usage-insights-filter-provider"
                    value={state().provider ?? ''}
                    items={providerFilterItems()}
                    accessibilityLabel={t('usageInsights.filters.provider')}
                    onChange={(event) => {
                      soloSeries.set(null);
                      owner.setProvider(event.value || null);
                    }}
                    trigger={
                      <View
                        class="flex-row items-center"
                        style={{
                          height: 28,
                          borderRadius: 8,
                          paddingLeft: 10,
                          paddingRight: 8,
                          gap: 5,
                          backgroundColor: state().provider ? u().accentBg : u().fill2,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: state().provider ? '600' : '400',
                            color: state().provider ? u().accentText : u().l1,
                            maxWidth: 132,
                            numberOfLines: 1,
                          }}
                        >
                          {providerFilterTitle()}
                        </Text>
                        <Icon name="arrow-down-s" size={12} color={state().provider ? u().accentText : u().l2} />
                      </View>
                    }
                  />

                  <NativeSelect
                    testID="usage-insights-filter-project"
                    value={state().project ?? ''}
                    items={projectFilterItems()}
                    accessibilityLabel={t('usageInsights.filters.project')}
                    onChange={(event) => {
                      soloSeries.set(null);
                      owner.setProject(event.value || null);
                    }}
                    trigger={
                      <View
                        class="flex-row items-center"
                        style={{
                          height: 28,
                          borderRadius: 8,
                          paddingLeft: 10,
                          paddingRight: 8,
                          gap: 5,
                          backgroundColor: state().project ? u().accentBg : u().fill2,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: state().project ? '600' : '400',
                            color: state().project ? u().accentText : u().l1,
                            maxWidth: 132,
                            numberOfLines: 1,
                          }}
                        >
                          {projectFilterTitle()}
                        </Text>
                        <Icon name="arrow-down-s" size={12} color={state().project ? u().accentText : u().l2} />
                      </View>
                    }
                  />

                  <Button
                    testID="usage-insights-currency"
                    accessibilityLabel={t('usageInsights.filters.currency')}
                    class="flex-row items-center"
                    style={{
                      height: 28,
                      paddingHorizontal: 9,
                      borderRadius: 8,
                      backgroundColor: u().fill2,
                      gap: 5,
                    }}
                    onPress={() => owner.setCurrency(state().currency === 'USD' ? 'CNY' : 'USD')}
                  >
                    <Icon name="wallet-3" size={12} color={u().l1} />
                    <Text style={{ fontSize: 12, fontWeight: '600', color: u().l1, fontVariant: ['tabular-nums'] }}>
                      {state().currency === 'USD' ? 'USD $' : 'CNY ¥'}
                    </Text>
                  </Button>

                  <If when={hasFilters()}>
                    <Button
                      class="flex-row items-center"
                      style={{
                        height: 28,
                        paddingHorizontal: 9,
                        borderRadius: 8,
                        backgroundColor: u().warnBg,
                        gap: 4,
                      }}
                      onPress={() => {
                        soloSeries.set(null);
                        owner.resetFilters();
                      }}
                    >
                      <Icon name="close" size={12} color={u().warn} />
                      <Text style={{ fontSize: 11.5, fontWeight: '600', color: u().warn }}>
                        {t('usageInsights.filters.reset')}
                      </Text>
                    </Button>
                  </If>
                </View>
              </Scroll>
            </View>

            {/* Active model filter banner (.us-active-banner) */}
            <If when={!!state().model}>
              <View
                class="flex-row items-center justify-between"
                style={{
                  paddingVertical: 8,
                  paddingHorizontal: 14,
                  borderRadius: 10,
                  backgroundColor: u().accentBg,
                  gap: 10,
                }}
              >
                <Text style={{ flex: 1, fontSize: 12, color: u().accentText }}>
                  {t('usageInsights.filters.modelOnly', { model: state().model! })}
                </Text>
                <Button onPress={() => owner.setModel(null)}>
                  <Text style={{ fontSize: 12, fontWeight: '600', color: u().accentText }}>
                    {t('usageInsights.filters.reset')}
                  </Text>
                </Button>
              </View>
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
                <Text style={{ flex: 1, fontSize: 12, color: u().crit }}>
                  {t('usageInsights.error.analyticsFailed')}
                </Text>
                <Button
                  class="items-center justify-center"
                  style={{ height: 26, paddingHorizontal: 10, borderRadius: 7, backgroundColor: u().fill2 }}
                  onPress={() => { void owner.fetchAnalytics(true); }}
                >
                  <Text style={{ fontSize: 12, fontWeight: '600', color: u().l1 }}>
                    {t('usageInsights.actions.retry')}
                  </Text>
                </Button>
              </View>
            </If>

            <If when={state().analyticsLoading && !state().analytics}>
              <SettingsSheetLoading />
            </If>

            <If when={state().analytics?.meta.emptyReason === 'no_opencode_db'}>
              <View
                class="items-center justify-center"
                style={{ ...cardSurface(wide() ? 16 : 26), paddingVertical: 56, paddingHorizontal: 24, gap: 8 }}
              >
                <View class="items-center justify-center" style={{ width: 44, height: 44, borderRadius: 14, backgroundColor: u().fill2 }}>
                  <Icon name="database-2" size={20} color={u().l2} />
                </View>
                <Text style={{ marginTop: 4, fontSize: 14, fontWeight: '600', color: u().l1, textAlign: 'center' }}>
                  {t('usageInsights.empty.noDbTitle')}
                </Text>
                <Text style={{ fontSize: 12, color: u().l2, textAlign: 'center', maxWidth: 420 }}>
                  {t('usageInsights.empty.noDbDescription')}
                </Text>
              </View>
            </If>

            <If when={!!state().analytics && state().analytics!.meta.emptyReason !== 'no_opencode_db'}>
              {/* Measure Card 1: Spend & Tokens */}
              <View
                style={{
                  ...cardSurface(wide() ? 16 : 26),
                  paddingTop: wide() ? 18 : 13,
                  paddingHorizontal: wide() ? 20 : 14,
                  paddingBottom: wide() ? 16 : 12,
                  flexDirection: wide() ? 'row' : 'column',
                  gap: wide() ? 28 : 12,
                }}
              >
                <View style={{ width: wide() ? 248 : '100%' }}>
                  <View class="flex-row items-center justify-between" style={{ gap: 8 }}>
                    <Text style={{ fontSize: 12.5, fontWeight: '600', color: u().l2 }}>
                      {t('usageInsights.cards.spendAndTokens')}
                    </Text>
                    <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, backgroundColor: u().fill }}>
                      <Text style={{ fontSize: 11, fontWeight: '500', color: u().l3 }}>{rangeLabel(state().range)}</Text>
                    </View>
                  </View>

                  <View class="flex-row flex-wrap items-baseline" style={{ marginTop: wide() ? 8 : 4, gap: 8 }}>
                    <Text
                      testID="usage-insights-hero-spend"
                      style={{
                        fontSize: wide() ? 40 : 30,
                        fontWeight: '700',
                        lineHeight: wide() ? 42 : 32,
                        color: u().l1,
                        fontVariant: ['tabular-nums'],
                      }}
                    >
                      {formatInsightsCurrency(state().analytics!.summary.costUsd, state().currency)}
                    </Text>
                    <Text style={{ fontSize: 12.5, color: u().l2, fontVariant: ['tabular-nums'] }}>
                      {formatInsightsCompact(state().analytics!.summary.totalTokens)} {t('usageInsights.units.tokens')}
                    </Text>
                  </View>

                  <DeltaLine
                    delta={state().analytics?.previousPeriod?.costDeltaPct}
                    label={t('usageInsights.delta.vsPreviousShort')}
                    u={u}
                  />

                  <View
                    class="flex-row flex-wrap justify-between"
                    style={{
                      marginTop: wide() ? 14 : 10,
                      paddingTop: wide() ? 14 : 8,
                      borderTopWidth: wide() ? 0 : 0.5,
                      borderTopColor: u().sep,
                      gap: wide() ? 16 : 8,
                    }}
                  >
                    <View>
                      <Text style={{ fontSize: 11, color: u().l2 }}>{t('usageInsights.tokens.input')}</Text>
                      <Text style={{ fontSize: 13.5, fontWeight: '600', color: u().l1, marginTop: 1, fontVariant: ['tabular-nums'] }}>
                        {formatInsightsCompact(state().analytics!.summary.inputTokens)}
                      </Text>
                    </View>
                    <View>
                      <Text style={{ fontSize: 11, color: u().l2 }}>{t('usageInsights.tokens.output')}</Text>
                      <Text style={{ fontSize: 13.5, fontWeight: '600', color: u().l1, marginTop: 1, fontVariant: ['tabular-nums'] }}>
                        {formatInsightsCompact(state().analytics!.summary.outputTokens)}
                      </Text>
                    </View>
                    <View>
                      <Text style={{ fontSize: 11, color: u().l2 }}>{t('usageInsights.tokens.reasoning')}</Text>
                      <Text style={{ fontSize: 13.5, fontWeight: '600', color: u().l1, marginTop: 1, fontVariant: ['tabular-nums'] }}>
                        {formatInsightsCompact(state().analytics!.summary.reasoningTokens)}
                      </Text>
                    </View>
                    <View>
                      <Text style={{ fontSize: 11, color: u().l2 }}>{t('usageInsights.tokens.cacheHit')}</Text>
                      <Text style={{ fontSize: 13.5, fontWeight: '600', color: u().good, marginTop: 1, fontVariant: ['tabular-nums'] }}>
                        {(state().analytics!.summary.cacheHitRate * 100).toFixed(1)}%
                      </Text>
                    </View>
                  </View>
                </View>

                <View style={{ flex: 1, minWidth: 0 }}>
                  <NativeUsageBarPlot
                    buckets={() => state().analytics?.buckets ?? []}
                    series={() => state().analytics?.series ?? []}
                    metric="cost"
                    formatValue={(val) => formatInsightsCurrency(val, state().currency)}
                    emptyLabel={t('usageInsights.empty.noRangeData')}
                    soloKey={soloSeries}
                    onSoloChange={(key) => soloSeries.set(key)}
                    reveal={entranceProgress}
                    u={u}
                    wide={wide}
                  />
                </View>
              </View>

              {/* Measure Card 2: Sessions & Turns */}
              <View
                style={{
                  ...cardSurface(wide() ? 16 : 26),
                  paddingTop: wide() ? 18 : 13,
                  paddingHorizontal: wide() ? 20 : 14,
                  paddingBottom: wide() ? 16 : 12,
                  flexDirection: wide() ? 'row' : 'column',
                  gap: wide() ? 28 : 12,
                }}
              >
                <View style={{ width: wide() ? 248 : '100%' }}>
                  <Text style={{ fontSize: 12.5, fontWeight: '600', color: u().l2 }}>
                    {t('usageInsights.cards.sessionsAndTurns')}
                  </Text>

                  <View class="flex-row flex-wrap items-baseline" style={{ marginTop: wide() ? 8 : 4, gap: 8 }}>
                    <Text
                      style={{
                        fontSize: wide() ? 40 : 30,
                        fontWeight: '700',
                        lineHeight: wide() ? 42 : 32,
                        color: u().l1,
                        fontVariant: ['tabular-nums'],
                      }}
                    >
                      {formatInt(state().analytics!.summary.sessions)}
                    </Text>
                    <Text style={{ fontSize: 12.5, color: u().l2, fontVariant: ['tabular-nums'] }}>
                      {t('usageInsights.units.sessions')} · {formatInt(state().analytics!.summary.turns)} {t('usageInsights.units.turns')}
                    </Text>
                  </View>

                  <DeltaLine
                    delta={state().analytics?.previousPeriod?.sessionsDeltaPct}
                    label={t('usageInsights.delta.vsPreviousShort')}
                    u={u}
                  />

                  <View
                    class="flex-row flex-wrap justify-between"
                    style={{
                      marginTop: wide() ? 14 : 10,
                      paddingTop: wide() ? 14 : 8,
                      borderTopWidth: wide() ? 0 : 0.5,
                      borderTopColor: u().sep,
                      gap: wide() ? 16 : 8,
                    }}
                  >
                    <View>
                      <Text style={{ fontSize: 11, color: u().l2 }}>{t('usageInsights.metrics.avgTurnsPerSession')}</Text>
                      <Text style={{ fontSize: 13.5, fontWeight: '600', color: u().l1, marginTop: 1, fontVariant: ['tabular-nums'] }}>
                        {state().analytics!.summary.sessions > 0
                          ? (state().analytics!.summary.turns / state().analytics!.summary.sessions).toFixed(1)
                          : '0'}
                      </Text>
                    </View>
                    <View>
                      <Text style={{ fontSize: 11, color: u().l2 }}>{t('usageInsights.metrics.errors')}</Text>
                      <Text
                        style={{
                          fontSize: 13.5,
                          fontWeight: '600',
                          color: state().analytics!.summary.errors > 0 ? u().warn : u().l1,
                          marginTop: 1,
                          fontVariant: ['tabular-nums'],
                        }}
                      >
                        {formatInt(state().analytics!.summary.errors)}
                      </Text>
                    </View>
                    <View>
                      <Text style={{ fontSize: 11, color: u().l2 }}>{t('usageInsights.metrics.avgCostPerSession')}</Text>
                      <Text style={{ fontSize: 13.5, fontWeight: '600', color: u().l1, marginTop: 1, fontVariant: ['tabular-nums'] }}>
                        {formatInsightsCurrency(state().analytics!.summary.avgCostPerSession, state().currency)}
                      </Text>
                    </View>
                  </View>
                </View>

                <View style={{ flex: 1, minWidth: 0 }}>
                  <NativeUsageBarPlot
                    buckets={() => state().analytics?.buckets ?? []}
                    series={() => state().analytics?.series ?? []}
                    metric="sessions"
                    formatValue={formatInt}
                    emptyLabel={t('usageInsights.empty.noRangeData')}
                    soloKey={soloSeries}
                    onSoloChange={(key) => soloSeries.set(key)}
                    reveal={entranceProgress}
                    u={u}
                    wide={wide}
                  />
                </View>
              </View>

              {/* Leaderboards (.us-split-grid) */}
              <View class="flex-row flex-wrap justify-between" style={{ rowGap: wide() ? 14 : 10 }}>
                {/* Top Models */}
                <View
                  style={{
                    ...cardSurface(wide() ? 16 : 26),
                    width: splitWide() ? '49%' : '100%',
                    paddingTop: wide() ? 16 : 13,
                    paddingHorizontal: wide() ? 18 : 12,
                    paddingBottom: wide() ? 14 : 10,
                  }}
                >
                  <View class="flex-row items-center justify-between" style={{ marginBottom: wide() ? 12 : 8, gap: 10 }}>
                    <Text style={{ fontSize: 15, fontWeight: '700', color: u().l1 }}>
                      {t('usageInsights.leaderboards.models')}
                    </Text>
                    <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: u().fill }}>
                      <Text style={{ fontSize: 11, color: u().l2 }}>
                        {t('usageInsights.leaderboards.modelCount', { count: state().analytics!.models.length })}
                      </Text>
                    </View>
                  </View>

                  <If
                    when={state().analytics!.models.length > 0}
                    else={
                      <Text style={{ paddingVertical: 28, textAlign: 'center', fontSize: 12, color: u().l3 }}>
                        {t('usageInsights.empty.noRangeData')}
                      </Text>
                    }
                  >
                    <View style={{ gap: wide() ? 6 : 2 }}>
                      <Each of={state().analytics!.models.slice(0, 8)} key={item => `${item.providerId}:${item.id}`}>{(item, idx) => {
                        const picked = computed(() => state().model === item().id);
                        const cacheHit = computed(() => {
                          const denom = item().inputTokens + item().cacheReadTokens;
                          return denom > 0 ? Math.round((item().cacheReadTokens / denom) * 100) : 0;
                        });
                        return <Button
                          style={{
                            width: '100%',
                            paddingVertical: wide() ? 8 : 7,
                            paddingHorizontal: wide() ? 9 : 6,
                            borderRadius: 10,
                            backgroundColor: picked() ? u().accentBg : 'transparent',
                            borderWidth: 1,
                            borderColor: picked() ? u().accentRing : 'transparent',
                          }}
                          onPress={() => owner.setModel(picked() ? null : item().id)}
                        >
                          <View class="flex-row items-center justify-between" style={{ gap: 10 }}>
                            <View class="flex-row items-center flex-1 min-w-0" style={{ gap: 9 }}>
                              <View
                                class="items-center justify-center"
                                style={{
                                  width: 26,
                                  height: 26,
                                  borderRadius: 7,
                                  backgroundColor: u().fill2,
                                  borderWidth: 0.5,
                                  borderColor: u().cardBd,
                                  flexShrink: 0,
                                }}
                              >
                                <HeaderProviderLogo providerID={item().providerId} size={16} color={u().l1} opacity={0.88} />
                              </View>
                              <View class="flex-1 min-w-0">
                                <Text style={{ fontSize: 13, fontWeight: '600', color: u().l1, numberOfLines: 1 }}>
                                  {item().label}
                                </Text>
                                <Text style={{ fontSize: 11, color: u().l2, fontVariant: ['tabular-nums'], numberOfLines: 1 }}>
                                  {item().providerLabel} · {formatInt(item().turns)} {t('usageInsights.units.turns')} · {t('usageInsights.tokens.cacheHit')} {cacheHit()}%
                                </Text>
                              </View>
                            </View>
                            <View style={{ alignItems: 'flex-end', flexShrink: 0 }}>
                              <Text style={{ fontSize: 13, fontWeight: '600', color: u().l1, fontVariant: ['tabular-nums'] }}>
                                {formatInsightsCurrency(item().costUsd, state().currency)}
                              </Text>
                              <Text style={{ fontSize: 11, color: u().l2, fontVariant: ['tabular-nums'] }}>
                                {formatInsightsCompact(item().totalTokens)} · {formatInsightsShare(item().share)}
                              </Text>
                            </View>
                          </View>
                          <View
                            style={{
                              height: wide() ? 4 : 3,
                              borderRadius: 99,
                              backgroundColor: u().fill2,
                              marginTop: wide() ? 7 : 5,
                              overflow: 'hidden',
                            }}
                          >
                            <View
                              style={{
                                height: '100%',
                                width: `${Math.max(3, Math.round(item().share * 100 * entranceProgress()))}%`,
                                borderRadius: 99,
                                backgroundColor: seriesColor(u(), idx()),
                              }}
                            />
                          </View>
                        </Button>;
                      }}</Each>
                    </View>
                  </If>
                </View>

                {/* Top Projects */}
                <View
                  style={{
                    ...cardSurface(wide() ? 16 : 26),
                    width: splitWide() ? '49%' : '100%',
                    paddingTop: wide() ? 16 : 13,
                    paddingHorizontal: wide() ? 18 : 12,
                    paddingBottom: wide() ? 14 : 10,
                  }}
                >
                  <View class="flex-row items-center justify-between" style={{ marginBottom: wide() ? 12 : 8, gap: 10 }}>
                    <Text style={{ fontSize: 15, fontWeight: '700', color: u().l1 }}>
                      {t('usageInsights.leaderboards.projects')}
                    </Text>
                    <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: u().fill }}>
                      <Text style={{ fontSize: 11, color: u().l2 }}>
                        {t('usageInsights.leaderboards.projectCount', { count: state().analytics!.projects.length })}
                      </Text>
                    </View>
                  </View>

                  <If
                    when={state().analytics!.projects.length > 0}
                    else={
                      <Text style={{ paddingVertical: 28, textAlign: 'center', fontSize: 12, color: u().l3 }}>
                        {t('usageInsights.empty.noRangeData')}
                      </Text>
                    }
                  >
                    <View style={{ gap: wide() ? 6 : 2 }}>
                      <Each of={state().analytics!.projects.slice(0, 8)} key={item => item.dir || '__unknown__'}>{(item, idx) => {
                        const picked = computed(() => Boolean(item().dir) && state().project === item().dir);
                        return <Button
                          disabled={!item().dir}
                          style={{
                            width: '100%',
                            paddingVertical: wide() ? 8 : 7,
                            paddingHorizontal: wide() ? 9 : 6,
                            borderRadius: 10,
                            backgroundColor: picked() ? u().accentBg : 'transparent',
                            borderWidth: 1,
                            borderColor: picked() ? u().accentRing : 'transparent',
                          }}
                          onPress={() => { if (item().dir) owner.setProject(picked() ? null : item().dir); }}
                        >
                          <View class="flex-row items-center justify-between" style={{ gap: 10 }}>
                            <View class="flex-row items-center flex-1 min-w-0" style={{ gap: 9 }}>
                              <View
                                class="items-center justify-center"
                                style={{
                                  width: 26,
                                  height: 26,
                                  borderRadius: 7,
                                  backgroundColor: u().fill2,
                                  flexShrink: 0,
                                }}
                              >
                                <Icon name="folder" size={13} color={u().l2} />
                              </View>
                              <View class="flex-1 min-w-0">
                                <Text style={{ fontSize: 13, fontWeight: '600', color: u().l1, numberOfLines: 1 }}>
                                  {item().label || t('usageInsights.leaderboards.unknownProject')}
                                </Text>
                                <Text style={{ fontSize: 11, color: u().l2, fontVariant: ['tabular-nums'], numberOfLines: 1 }}>
                                  {formatInt(item().sessions)} {t('usageInsights.units.sessions')} · {formatInt(item().turns)} {t('usageInsights.units.turns')}
                                </Text>
                              </View>
                            </View>
                            <View style={{ alignItems: 'flex-end', flexShrink: 0 }}>
                              <Text style={{ fontSize: 13, fontWeight: '600', color: u().l1, fontVariant: ['tabular-nums'] }}>
                                {formatInsightsCurrency(item().costUsd, state().currency)}
                              </Text>
                              <Text style={{ fontSize: 11, color: u().l2, fontVariant: ['tabular-nums'] }}>
                                {formatInsightsCompact(item().totalTokens)} · {formatInsightsShare(item().share)}
                              </Text>
                            </View>
                          </View>
                          <View
                            style={{
                              height: wide() ? 4 : 3,
                              borderRadius: 99,
                              backgroundColor: u().fill2,
                              marginTop: wide() ? 7 : 5,
                              overflow: 'hidden',
                            }}
                          >
                            <View
                              style={{
                                height: '100%',
                                width: `${Math.max(3, Math.round(item().share * 100 * entranceProgress()))}%`,
                                borderRadius: 99,
                                backgroundColor: seriesColor(u(), idx() + 2),
                              }}
                            />
                          </View>
                        </Button>;
                      }}</Each>
                    </View>
                  </If>
                </View>
              </View>

              {/* Activity Heatmap (.us-card.us-heatmap-card) */}
              <View
                style={{
                  ...cardSurface(wide() ? 16 : 26),
                  paddingTop: wide() ? 22 : 15,
                  paddingHorizontal: wide() ? 26 : 15,
                  paddingBottom: wide() ? 18 : 13,
                }}
              >
                <View
                  class="flex-row flex-wrap items-center justify-between"
                  style={{ gap: 10, marginBottom: wide() ? 20 : 14 }}
                >
                  <Text style={{ fontSize: 16, fontWeight: '700', color: u().l1 }}>
                    {t('usageInsights.heatmap.title')}
                  </Text>
                  <View class="flex-row flex-wrap items-center" style={{ gap: 4 }}>
                    <View
                      class="flex-row items-center"
                      style={{ height: 26, paddingHorizontal: 9, borderRadius: 7, backgroundColor: u().fill, gap: 5 }}
                    >
                      <Icon name="calendar" size={12} color={u().l2} />
                      <Text style={{ fontSize: 12, color: u().l2 }}>
                        {t('usageInsights.heatmap.activeDays')}{' '}
                        <Text style={{ color: u().l1, fontWeight: '600', fontVariant: ['tabular-nums'] }}>
                          {state().analytics!.summary.activeDays}
                        </Text>
                      </Text>
                    </View>
                    <View
                      class="flex-row items-center"
                      style={{ height: 26, paddingHorizontal: 9, borderRadius: 7, backgroundColor: u().fill, gap: 5 }}
                    >
                      <Icon name="fire" size={12} color={u().warn} />
                      <Text style={{ fontSize: 12, color: u().l2 }}>
                        {t('usageInsights.heatmap.currentStreak')}{' '}
                        <Text style={{ color: u().l1, fontWeight: '600', fontVariant: ['tabular-nums'] }}>
                          {state().analytics!.summary.currentStreakDays}
                        </Text>
                      </Text>
                    </View>
                  </View>
                </View>

                <View class="flex-row" style={{ gap: wide() ? 4 : 3 }}>
                  <Each of={heatmapWeeks()} key={(week, idx) => week.find(Boolean)?.date ?? `w:${idx}`}>{(week, weekIdx) => {
                    const monthLabel = computed(() => {
                      const weeks = heatmapWeeks();
                      if (weekIdx() >= weeks.length - 2) return '';
                      const start = week().find((cell) => cell?.date.endsWith('-01'));
                      return start ? monthFormatter().format(new Date(`${start.date}T00:00:00Z`)) : '';
                    });
                    return <View class="flex-1" style={{ gap: wide() ? 4 : 3 }}>
                      <Each of={week()} key={(cell, dayIdx) => cell?.date ?? `pad:${dayIdx}`}>{(cell) =>
                        <View
                          style={{
                            width: '100%',
                            aspectRatio: 1,
                            borderRadius: 3,
                            backgroundColor: cell() ? u().hm[cell()!.level] : 'transparent',
                          }}
                        />
                      }</Each>
                      <Text style={{ fontSize: 10.5, color: u().l3, height: 16, paddingTop: 3, numberOfLines: 1 }}>
                        {monthLabel()}
                      </Text>
                    </View>;
                  }}</Each>
                </View>

                <View class="flex-row items-center justify-end" style={{ marginTop: 8, gap: 5 }}>
                  <Text style={{ fontSize: 11, color: u().l3 }}>{t('usageInsights.heatmap.less')}</Text>
                  <Each of={[0, 1, 2, 3, 4] as const} key={lvl => lvl}>{(lvl) =>
                    <View style={{ width: 11, height: 11, borderRadius: 3, backgroundColor: u().hm[lvl()] }} />
                  }</Each>
                  <Text style={{ fontSize: 11, color: u().l3 }}>{t('usageInsights.heatmap.more')}</Text>
                </View>
              </View>
            </If>
          </View>
        </If>

        {/* TAB 2: SUBSCRIPTION LIMITS */}
        <If when={state().segment === 'limits'}>
          <View style={{ gap: wide() ? 14 : 10 }}>
            {/* Controls Strip (.us-controls in .is-ios + desktop) */}
            <View class="flex-row items-center justify-between" style={{ gap: 8 }}>
              <Scroll horizontal scrollbar={false} style={{ flexShrink: 1 }}>
                <View class="flex-row items-center" style={{ gap: 6 }}>
                  <If when={wide()}>
                    <View
                      class="flex-row items-center"
                      style={{ height: 28, paddingHorizontal: 10, borderRadius: 999, backgroundColor: u().fill, gap: 6 }}
                    >
                      <Icon name="dashboard-3" size={13} color={u().l2} />
                      <Text style={{ fontSize: 12, color: u().l2 }}>
                        {t('usageInsights.limits.connectedCount', { count: quotaCards().length })}
                      </Text>
                    </View>
                    <If when={lowQuotaCount() > 0}>
                      <View
                        class="flex-row items-center"
                        style={{ height: 28, paddingHorizontal: 10, borderRadius: 999, backgroundColor: u().warnBg, gap: 6 }}
                      >
                        <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: u().warn }} />
                        <Text style={{ fontSize: 12, color: u().warn }}>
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
                            fontSize: 12,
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
                                fontSize: 10,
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
                        fontSize: 12,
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
              <SettingsSheetLoading />
            </If>

            <If when={!state().usage.refreshing && quotaCards().length === 0}>
              <View
                class="items-center justify-center"
                style={{ ...cardSurface(wide() ? 16 : 26), paddingVertical: 56, paddingHorizontal: 24, gap: 8 }}
              >
                <View class="items-center justify-center" style={{ width: 44, height: 44, borderRadius: 14, backgroundColor: u().fill2 }}>
                  <Icon name="pulse" size={20} color={u().l2} />
                </View>
                <Text style={{ marginTop: 4, fontSize: 14, fontWeight: '600', color: u().l1, textAlign: 'center' }}>
                  {t('usageInsights.limits.emptyTitle')}
                </Text>
                <Text style={{ fontSize: 12, color: u().l2, textAlign: 'center', maxWidth: 420 }}>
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
                  <Text style={{ fontSize: 12, fontWeight: '600', color: u().accentText }}>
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
                <Text style={{ fontSize: 12, color: u().l2 }}>{t('usageInsights.limits.filterEmpty')}</Text>
              </View>
            </If>

            {/* Quota cards follow the saved header usage order. */}
            <View class="flex-row flex-wrap justify-between items-start" style={{ rowGap: wide() ? 12 : 10 }}>
              <Each of={visibleQuotaCards()} key={card => card.id}>{(card) => {
                const expanded = computed(() => Boolean(expandedProviders()[card().id]));
                const models = computed(() => Object.entries(card().result.usage?.models ?? {}));
                const accountCount = computed(() => card().rows.filter((row) => row.account).length);
                const sourceLabel = computed(() => [
                  card().isMagpie ? 'Magpie' : null,
                  accountCount() > 1 ? t('usageInsights.limits.accountCount', { count: accountCount() }) : null,
                ].filter(Boolean).join(' · '));
                const updated = () => formatTimeForLocale(card().result.fetchedAt, nativeTimeFormat() ?? 'auto', intlLocale(), { fallback: '' });

                return <View
                  testID={`usage-insights-limit-card-${card().id}`}
                  style={{
                    ...cardSurface(wide() ? 16 : 18, card().hasLowQuota),
                    width: wide() ? '49%' : '100%',
                    overflow: 'hidden',
                  }}
                >
                  <View
                    style={{
                      paddingTop: wide() ? 18 : 12,
                      paddingHorizontal: wide() ? 20 : 14,
                      paddingBottom: wide() ? 18 : 14,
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
                      <View
                        class="items-center justify-center"
                        style={{
                          width: wide() ? 38 : 30,
                          height: wide() ? 38 : 30,
                          borderRadius: wide() ? 11 : 9,
                          backgroundColor: u().fill2,
                          borderWidth: 0.5,
                          borderColor: u().cardBd,
                          flexShrink: 0,
                        }}
                      >
                        <HeaderProviderLogo
                          providerID={card().id}
                          size={wide() ? 22 : 18}
                          color={u().l1}
                          opacity={0.88}
                        />
                      </View>

                      <View class="flex-1 min-w-0">
                        <Text
                          style={{
                            fontSize: wide() ? 15 : 14,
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
                            <Text style={{ fontSize: wide() ? 11.5 : 11, color: u().l2 }}>
                              {sourceLabel()}
                            </Text>
                          </If>
                          <If when={card().result.fetchedAt > 0 && !!updated()}>
                            <View class="flex-row items-center" style={{ gap: 4 }}>
                              <Icon name="time" size={11} color={u().l3} />
                              <Text style={{ fontSize: 11, color: u().l3 }}>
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
                              <Text style={{ fontSize: wide() ? 11 : 10.5, fontWeight: '600', color: u().accentText }}>
                                {expanded()
                                  ? t('usageInsights.limits.collapse')
                                  : t('usageInsights.limits.viewModels', { count: models().length })}
                              </Text>
                              <Icon name={expanded() ? 'arrow-up-s' : 'arrow-down-s'} size={12} color={u().accentText} />
                            </Button>
                          </If>
                        </View>
                      </View>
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
                            <Text style={{ fontSize: 12, color: u().l3, textAlign: 'center' }}>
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
                          <Text style={{ fontSize: 12, color: u().crit }}>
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
                          return <View
                            style={{
                              gap: 12,
                              ...(index() > 0 ? { borderTopWidth: 1, borderTopColor: u().sep, paddingTop: wide() ? 16 : 12 } : {}),
                            }}
                          >
                            <If when={row().account}>
                              <View class="flex-row flex-wrap items-center" style={{ columnGap: 8, rowGap: 4 }}>
                                <Text style={{ fontSize: 13, fontWeight: '600', color: u().l1 }}>{accountName()}</Text>
                                <If when={!!accountUser()}>
                                  <Text style={{ fontSize: 11.5, color: u().l2 }}>{accountUser()}</Text>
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
                                    <Text style={{ fontSize: 10, fontWeight: '600', color: u().l2 }}>{row().plan}</Text>
                                  </View>
                                </If>
                                <If when={row().stale}>
                                  <Text style={{ fontSize: 11.5, color: u().l2 }}>{t('settings.usage.magpie.cached')}</Text>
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
                                <Text style={{ fontSize: 12, color: u().crit }}>{t('usageInsights.limits.fetchFailed')}</Text>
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
                                <Text style={{ fontSize: 12, color: u().l3, textAlign: 'center' }}>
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
                          <Text style={{ fontSize: 12, fontWeight: '600', color: u().l1 }}>{model()[0]}</Text>
                          <Text style={{ fontSize: 11.5, color: u().l2, fontVariant: ['tabular-nums'] }}>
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
              <Text style={{ flex: 1, fontSize: wide() ? 11.5 : 11, color: u().l3, lineHeight: 17 }}>
                {t('usageInsights.limits.footnote')}
              </Text>
            </View>
          </View>
        </If>
      </View>
    </Scroll>
  </View>;
}
