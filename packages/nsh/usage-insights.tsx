import { Canvas, cleanup, computed, createAnimatedValue, effect, locale, PanResponder, platform, reduceMotion, Scroll, Text, untracked, View, windowSize, type JSX, type ScrollEvent, type ScrollRef, type TextStyle, type ViewStyle } from 'nsh';
import { androidGlass, androidGlassFinish, androidGlassSelectionFill, androidHeaderBlur } from './glass-surface';
import { colorScheme } from './appearance-colors';
import { Button } from 'nsh/base';
import { language, t } from './i18n';
import { paneSize } from './wide-layout';
import { nativeTimeFormat } from './appearance';
import { chatPressFeedback } from './chat-haptics';
import { Icon } from './Icon';
import { createActive, createKeySet, createPullToRefresh, createScopeLane, createStore, createTimeout } from './kit';
import { UsageBrandTile } from './usage-brand-mark';
import { loadUsageCurrencyPreference, setUsageDisplayCurrency, usageDisplayCurrency } from './usage-currency';
import { createHostUsageQuotaCache, loadUsageInsightsCache, readCachedUsageAnalytics, readCachedUsageQuota, usageHostCacheKeyFromLane, writeCachedUsageAnalytics, writeCachedUsageQuota } from './usage-insights-cache';
import { NativeSheet } from './native-sheet';
import { navigationIconActionClass } from './navigation-actions';
import { createOuterHeaderCollapse, hasNativeOuterHeaderEdge, OuterHeader, OuterHeaderAction } from './outer-header';
import { outerHeaderContentTop, outerHeaderHeight } from './outer-header-core';
import { mobileTabHeader, mobileTabHeaderMotion } from '../ui/src/mobile/mobileTabHeaderGeometry';
import { formatTimeForLocale } from '../ui/src/lib/time-format-core';
import { formatCompactQuotaValueLabel } from '../ui/src/lib/quota/compactValueLabel';
import { buildModelProviderIndex, resolveUsageSeriesSwatch, type UsageSeriesColorInput } from '../ui/src/lib/usage/seriesColors';
import type { UsageAnalyticsBucket, UsageAnalyticsCurrency, UsageAnalyticsHeatmapCell, UsageAnalyticsRange } from '../ui/src/types/usageAnalytics';
import type { UsageWindow } from '../ui/src/types/quota';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { SettingsPageActions, SettingsSheetLoading, settingsPageContent } from './settings-controls';
import { createUsageQuotaHelpers } from './settings-usage-quota';
import { usageValueLabel } from './settings-usage-core';
import {
  clampUsagePercent, createUsageInsightsController, formatInsightsCompact, formatInsightsCompactOrbCurrency,
  formatInsightsCurrency, formatInsightsDelta, formatInsightsShare, interpolateUsageHeaderScrollY,
  magpieRefreshKey, resolveHeatmapGridCell, resolveHeatmapWeekDay, resolveMagpieRefreshTarget, resolveScrubSlotIndex,
  resolveUsageSegmentFromOffset, summarizeSeriesShares, usageSegmentOffsetX,
  type MagpieRefreshTarget, type QuotaCard, type UsageInsightsSegment, type UsageLimitsFilter, type UsageSeriesShare,
} from './usage-insights-core';

const intlLocale = () => (language() === 'system' ? locale() : language()), androidUsage = platform.os === 'android';
const usageFontSize = (size: number) => (androidUsage ? Math.max(10, Math.round(size * 0.9 * 2) / 2) : size);
const iosShadow = (boxShadow: string | undefined): ViewStyle => (platform.os === 'android' || !boxShadow ? {} : { boxShadow });
const linear = (pair: readonly [string, string], angle = '180deg') => `linear-gradient(${angle}, ${pair[0]}, ${pair[1]})`;
const txt = (size: number, color: string, extra?: TextStyle): TextStyle => ({ fontSize: usageFontSize(size), color, ...extra });
const TABULAR: TextStyle = { fontVariant: ['tabular-nums'] }, ONE_LINE: TextStyle = { numberOfLines: 1 };
const quotaHelpers = createUsageQuotaHelpers({
  t, formatTimeForPreference: (ts, pref, opts) => formatTimeForLocale(ts, pref, intlLocale(), opts),
  formatDateTimeForPreference: (ts, pref, opts) => new Date(ts).toLocaleString(intlLocale(), { ...opts, hour12: opts.hour ? (pref === '12h' ? true : pref === '24h' ? false : undefined) : opts.hour12 }),
});

/** Dedicated Usage & Limits palette ported 1:1 from docs/mockups/usage-insights.eficy and .yuri-usage.is-ios. */
const INSIGHTS_LIGHT = {
  bg: '#f2f2f7', card: '#ffffff', cardBd: 'rgba(15, 23, 42, 0.09)', cardUrgentBd: 'rgba(171, 111, 5, 0.44)', cardShadow: '0 10px 30px rgba(15, 23, 42, 0.05), inset 0 1px 0 rgba(255, 255, 255, 0.7)',
  l1: '#16181f', l2: 'rgba(22, 24, 31, 0.6)', l3: 'rgba(22, 24, 31, 0.38)', sep: 'rgba(15, 23, 42, 0.08)', fill: 'rgba(15, 23, 42, 0.045)', fill2: 'rgba(15, 23, 42, 0.075)', segBg: 'rgba(15, 23, 42, 0.06)',
  segThumb: '#ffffff', segThumbBd: 'rgba(15, 23, 42, 0.06)', segThumbShadow: '0 1px 4px rgba(0, 0, 0, 0.14)', chipThumbShadow: '0 1px 2px rgba(0, 0, 0, 0.12)',
  accent: '#1677e5', accent2: '#3b9eff', accentText: '#0f63c4', accentBg: 'rgba(22, 119, 229, 0.1)', good: '#16a34a', goodBg: 'rgba(22, 163, 74, 0.11)', warn: '#c27c00', warnBg: 'rgba(255, 199, 61, 0.18)', crit: '#e0384b', critBg: 'rgba(224, 56, 75, 0.1)',
  hm: ['#ebedf0', '#c6dcf7', '#86b7ef', '#2f86e6', '#0b5cc0'] as readonly [string, string, string, string, string],
  gradients: [['#5aa9ff', '#1f6fe5'], ['#ffb067', '#f06a1f'], ['#5be08a', '#16a34a'], ['#c08bff', '#8b45f0'], ['#ffd45c', '#d69a00'], ['#a5afc0', '#64748b']] as readonly (readonly [string, string])[],
  heroWash: 'linear-gradient(155deg, rgba(90, 169, 255, 0.18) 0%, rgba(255, 255, 255, 0) 46%, rgba(255, 176, 103, 0.14) 100%)', heatWash: 'linear-gradient(160deg, rgba(22, 119, 229, 0.09) 0%, rgba(255, 255, 255, 0) 55%)', urgentWash: 'linear-gradient(200deg, rgba(224, 56, 75, 0.1) 0%, rgba(255, 255, 255, 0) 50%)',
};
type InsightsPalette = typeof INSIGHTS_LIGHT;
const INSIGHTS_DARK: InsightsPalette = {
  bg: '#000000', card: '#1c1c1e', cardBd: 'rgba(255, 255, 255, 0.08)', cardUrgentBd: 'rgba(255, 206, 83, 0.43)', cardShadow: '0 16px 40px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.06)',
  l1: '#eef0f6', l2: 'rgba(238, 240, 246, 0.58)', l3: 'rgba(238, 240, 246, 0.34)', sep: 'rgba(255, 255, 255, 0.08)', fill: 'rgba(255, 255, 255, 0.05)', fill2: 'rgba(255, 255, 255, 0.08)', segBg: 'rgba(255, 255, 255, 0.05)',
  segThumb: 'rgba(255, 255, 255, 0.11)', segThumbBd: 'rgba(255, 255, 255, 0.06)', segThumbShadow: '0 1px 4px rgba(0, 0, 0, 0.2)', chipThumbShadow: '0 1px 2px rgba(0, 0, 0, 0.14)',
  accent: '#3b9eff', accent2: '#68b5ff', accentText: '#68b5ff', accentBg: 'rgba(59, 158, 255, 0.14)', good: '#45de6b', goodBg: 'rgba(69, 222, 107, 0.13)', warn: '#ffc73d', warnBg: 'rgba(255, 199, 61, 0.14)', crit: '#ff6b7a', critBg: 'rgba(255, 107, 122, 0.14)',
  hm: ['#2b2d31', '#0b3765', '#07539c', '#1685e9', '#68b5ff'],
  gradients: [['#7cc0ff', '#2f8bff'], ['#ffc08a', '#ff8a3d'], ['#7af0a2', '#2fc766'], ['#d3a8ff', '#a863ff'], ['#ffe07a', '#f2b300'], ['#b8c2d6', '#7c879c']],
  heroWash: 'linear-gradient(155deg, rgba(47, 139, 255, 0.28) 0%, rgba(28, 28, 30, 0) 50%, rgba(168, 99, 255, 0.2) 100%)', heatWash: 'linear-gradient(160deg, rgba(59, 158, 255, 0.16) 0%, rgba(28, 28, 30, 0) 55%)', urgentWash: 'linear-gradient(200deg, rgba(255, 107, 122, 0.18) 0%, rgba(28, 28, 30, 0) 50%)',
};

const isDark = () => colorScheme() === 'dark', u = (): InsightsPalette => (isDark() ? INSIGHTS_DARK : INSIGHTS_LIGHT);
const isDesktop = () => platform?.desktop === true;
const cardSurface = (radius: number, urgent = false): ViewStyle => ({
  backgroundColor: u().card, borderWidth: urgent ? 1 : 0.5, borderColor: urgent ? u().cardUrgentBd : u().cardBd, borderRadius: isDesktop() && radius >= 20 ? 12 : radius,
  ...(platform.os === 'android' || isDesktop() ? {} : { borderCurve: 'continuous' as const, boxShadow: u().cardShadow }),
});
const seriesGradient = (input: UsageSeriesColorInput): readonly [string, string] => resolveUsageSeriesSwatch(input, isDark()).gradient;
const resolveWindowPercent = (win: UsageWindow, mode: 'remaining' | 'usage'): number | null => {
  const rem = clampUsagePercent(win.remainingPercent), used = clampUsagePercent(win.usedPercent);
  return mode === 'remaining' ? (rem ?? (used !== null ? 100 - used : null)) : (used ?? (rem !== null ? 100 - rem : null));
};
const describeModelWindows = (windows: Record<string, UsageWindow> | undefined, mode: 'remaining' | 'usage', leftLabel: string, usedLabel: string) =>
  Object.entries(windows ?? {}).map(([k, w]) => { const l = quotaHelpers.formatWindowLabel(w.label || k), p = resolveWindowPercent(w, mode); return p === null ? (w.valueLabel ? `${l} ${w.valueLabel}` : null) : `${l} ${mode === 'remaining' ? leftLabel : usedLabel} ${p}%`; }).filter(Boolean).join(' · ');
function buildHeatmapWeeks(cells: UsageAnalyticsHeatmapCell[]): Array<Array<UsageAnalyticsHeatmapCell | null>> {
  if (!cells.length) return [];
  const slots: Array<UsageAnalyticsHeatmapCell | null> = [...Array<null>(new Date(`${cells[0].date}T00:00:00Z`).getUTCDay()).fill(null), ...cells];
  while (slots.length % 7) slots.push(null);
  return Array.from({ length: slots.length / 7 }, (_, i) => slots.slice(i * 7, i * 7 + 7));
}
const applySelection = <T,>(cur: T | null, next: T, toggle: boolean, commit: (v: T | null) => void) => {
  if (toggle && cur === next) { commit(null); chatPressFeedback(); } else if (cur !== next) { commit(next); chatPressFeedback(); }
};

/** Shared horizontal drag-to-scrub PanResponder + tap guard for SpendBarPlot and YearHeatmap. */
function createChartScrubPan(opts: { enabled?: () => boolean; onPoint: (x: number, y: number, toggle: boolean) => void }) {
  let ox = 0, oy = 0, px = 0, py = 0, started = false, scrubbed = false, suppressUntil = 0;
  const start = (e: { locationX: number; locationY: number; pageX: number; pageY: number }) => { ox = e.locationX; oy = e.locationY; px = e.pageX; py = e.pageY; started = true; scrubbed = false; };
  const point = (e: { locationX: number; locationY: number; pageX: number; pageY: number }) => opts.onPoint(started ? ox + (e.pageX - px) : e.locationX, started ? oy + (e.pageY - py) : e.locationY, false);
  const end = () => { started = false; suppressUntil = performance.now() + 80; };
  const responder = PanResponder.create({
    onStartShouldSetPanResponder: (e) => { start(e); return false; },
    onMoveShouldSetPanResponder: (_, g) => (opts.enabled?.() ?? true) && g.numberActiveTouches === 1 && Math.abs(g.dx) > 4 && Math.abs(g.dx) > Math.abs(g.dy),
    onPanResponderGrant: (e) => { scrubbed = true; point(e); }, onPanResponderMove: (e, g) => { if (g.numberActiveTouches === 1) point(e); },
    onPanResponderRelease: end, onPanResponderTerminate: end, onPanResponderTerminationRequest: () => false, onShouldBlockNativeResponder: () => true,
  });
  return { panHandlers: responder.panHandlers, onTouchStart: start, onPress: (e: { position: { x: number; y: number } }) => { if (scrubbed || performance.now() < suppressUntil) { scrubbed = false; return; } opts.onPoint(e.position.x, e.position.y, true); } };
}

const pillTag = (bg: string, children: JSX.Element, extra?: ViewStyle) => <View class="flex-row items-center" style={{ borderRadius: 999, backgroundColor: bg, ...extra }}>{children}</View>;
const NoticeBox = (props: { kind: 'dashed' | 'error'; text: string; height?: number }) => {
  const err = () => props.kind === 'error';
  return <View class={props.height ? 'items-center justify-center' : undefined} style={err() ? { paddingVertical: 10, paddingHorizontal: 12, borderRadius: 10, backgroundColor: u().critBg } : { ...(props.height ? { height: props.height, borderRadius: 14 } : { paddingVertical: 14, paddingHorizontal: 12, borderRadius: 10 }), borderWidth: 0.5, borderStyle: 'dashed', borderColor: u().sep }}><Text style={txt(12, err() ? u().crit : u().l3, err() ? undefined : { textAlign: 'center' })}>{props.text}</Text></View>;
};
const EmptyStateCard = (props: { icon: 'database-2' | 'pulse'; title: string; description: string; radius: number; action?: JSX.Element }) => (
  <View class="items-center justify-center" style={{ ...cardSurface(props.radius), paddingVertical: 56, paddingHorizontal: 24, gap: 8 }}>
    <View class="items-center justify-center" style={{ width: 44, height: 44, borderRadius: 14, backgroundColor: u().fill2 }}><Icon name={props.icon} size={20} color={u().l2} /></View>
    <Text style={txt(14, u().l1, { marginTop: 4, fontWeight: '600', textAlign: 'center' })}>{props.title}</Text>
    <Text style={txt(12, u().l2, { textAlign: 'center', maxWidth: 420 })}>{props.description}</Text>
    {props.action}
  </View>
);

function DualTrackNativeMeter(props: { windowEntry: [string, UsageWindow]; mode: 'remaining' | 'usage'; now: number; wide: () => boolean; reveal: () => number }) {
  const win = () => props.windowEntry[1], pick = <T,>(w: T, n: T) => (props.wide() ? w : n);
  const animatedPercent = computed(() => { const v = resolveWindowPercent(win(), props.mode); return v === null ? null : Math.round(v * props.reveal()); });
  const low = computed(() => (clampUsagePercent(win().remainingPercent) ?? 100) <= 20);
  const pace = computed(() => { props.now; const w = win(); return w.disablePace ? null : quotaHelpers.calculatePace(clampUsagePercent(w.usedPercent), w.resetAt ?? null, w.windowSeconds ?? null, props.windowEntry[0]); });
  const resetCountdown = computed(() => {
    props.now; const w = win();
    if (w.resetAt) { const s = Math.max(0, Math.round((w.resetAt - props.now) / 1000)); return s > 0 ? quotaHelpers.formatRemainingTime(s) : t('usageInsights.limits.resettingSoon'); }
    return typeof w.resetAfterSeconds === 'number' && w.resetAfterSeconds > 0 ? quotaHelpers.formatRemainingTime(w.resetAfterSeconds) : (w.resetAfterFormatted ?? null);
  });
  const resetClock = computed(() => (win().resetAt ? quotaHelpers.formatQuotaResetLabel(win().resetAt, win().resetAtFormatted, nativeTimeFormat() ?? 'auto') : (win().resetAtFormatted ?? '')));
  const paceInfo = computed<{ text: string; fg: string; bg: string } | null>(() => {
    const p = pace(), pal = u();
    if (!p) return null;
    if (p.status === 'exhausted') return { text: t('usageInsights.pace.exhausted'), fg: pal.crit, bg: pal.critBg };
    if (p.status === 'too-fast' || p.status === 'slightly-fast') {
      let text = t(p.status === 'too-fast' ? 'usageInsights.pace.fast' : 'usageInsights.pace.elevated');
      const rate = p.elapsedSeconds > 0 ? p.usageRatio / p.elapsedSeconds : 0, toExhaust = rate > 0 ? (1 - p.usageRatio) / rate : Infinity;
      if (props.wide() && toExhaust < p.remainingSeconds) text = `${text} · ${t('usageInsights.pace.exhaustIn', { time: quotaHelpers.formatRemainingTime(Math.round(toExhaust)) })}`;
      return { text, ...(p.status === 'too-fast' ? { fg: pal.crit, bg: pal.critBg } : { fg: pal.warn, bg: pal.warnBg }) };
    }
    return { text: t('usageInsights.pace.onTrack'), fg: pal.good, bg: pal.goodBg };
  });
  const timeFill = computed(() => { const p = pace(); return p ? Math.max(0, Math.min(100, Math.round((props.mode === 'remaining' ? 1 - p.elapsedRatio : p.elapsedRatio) * 100 * props.reveal()))) : null; });
  const modeShort = () => t(props.mode === 'remaining' ? 'usageInsights.limits.leftShort' : 'usageInsights.limits.usedShort');

  return <View class="min-w-0">
    <View class="flex-row items-center justify-between" style={{ gap: 6 }}>
      <Text style={txt(pick(12, 11), u().l2, { flexShrink: 1, minWidth: 0, fontWeight: '600', ...ONE_LINE })}>{quotaHelpers.formatWindowLabel(win().label || props.windowEntry[0])}</Text>
      <If when={paceInfo()}>{(pi) => pillTag(pi().bg, <Text style={txt(pick(10.5, 10), pi().fg, { fontWeight: '600', ...ONE_LINE })}>{pi().text}</Text>, { flexShrink: 0, paddingHorizontal: pick(7, 6), paddingVertical: pick(2, 1.5) })}</If>
    </View>
    <If when={animatedPercent() !== null} else={<View class="flex-row items-baseline" style={{ marginTop: 8, gap: 8 }}><Text style={txt(pick(24, 20), u().l1, { flex: 1, minWidth: 0, fontWeight: '700', ...TABULAR })}>{formatCompactQuotaValueLabel(usageValueLabel(win(), props.mode))}</Text></View>}>
      <View class="flex-row items-baseline" style={{ marginTop: pick(4, 2) }}>
        <Text style={txt(pick(34, 24), low() ? u().warn : u().l1, { fontWeight: '700', lineHeight: usageFontSize(pick(36, 26)), ...TABULAR })}>{animatedPercent()}</Text>
        <Text style={txt(pick(16, 13), low() ? u().warn : u().l1, { fontWeight: '600', marginLeft: 2 })}>%</Text>
        <Text style={txt(pick(12, 11), u().l2, { flexShrink: 1, marginLeft: pick(6, 4), ...ONE_LINE })}>{modeShort()}{win().valueLabel ? ` · ${formatCompactQuotaValueLabel(win().valueLabel!)}` : ''}</Text>
      </View>
      <View class="flex-row items-center" style={{ marginTop: pick(10, 6), gap: pick(9, 0) }}>
        <If when={props.wide()}><Text style={txt(10.5, u().l3, { width: 26 })}>{modeShort()}</Text></If>
        <View style={{ flex: 1, height: pick(21, 15) }}>
          <Canvas accessible={false} style={{ width: '100%', height: pick(21, 15) }} draw={(cx, { width, height }) => {
            const pal = u(), step = 6.5, tickWidth = 3.5, inset = 3, count = Math.max(1, Math.ceil(width / step)), filled = (animatedPercent() ?? 0) * width / 100;
            const fill = cx.createLinearGradient(0, 0, Math.max(1, width), 0);
            fill.addColorStop(0, low() ? pal.crit : pal.accent); fill.addColorStop(1, low() ? pal.warn : pal.accent2);
            for (let tick = 0; tick < count; tick++) {
              const x = tick * step, w = Math.min(tickWidth, width - x); if (w <= 0) break;
              cx.fillStyle = pal.fill2; cx.fillRect(x, inset, w, height - inset * 2);
              if (filled > x) { cx.fillStyle = fill; cx.fillRect(x, inset, Math.min(filled - x, w), height - inset * 2); }
            }
            const time = timeFill();
            if (time !== null) { cx.fillStyle = pal.l1; cx.beginPath(); cx.roundRect(Math.max(0, Math.min(width - 2, time * width / 100 - 1)), 0, 2, height, 1); cx.fill(); }
          }} />
        </View>
      </View>
    </If>
    <If when={!!resetClock() || !!resetCountdown()}>
      <View class="flex-row flex-wrap items-center" style={{ marginTop: pick(8, 5), columnGap: pick(5, 3), rowGap: 1 }}>
        <If when={!!resetClock()}><Text style={txt(pick(11.5, 10.5), u().l2, TABULAR)}>{resetClock()}</Text></If>
        <If when={!!resetCountdown()}><Text style={txt(pick(11.5, 10.5), u().l3, TABULAR)}>{resetClock() ? '· ' : ''}{resetCountdown() === t('usageInsights.limits.resettingSoon') ? resetCountdown() : t('usageInsights.limits.resetsIn', { time: resetCountdown()! })}</Text></If>
      </View>
    </If>
  </View>;
}

type ChartSeries = UsageSeriesShare & { gradient: readonly [string, string] };
type CanvasContext = Parameters<Parameters<typeof Canvas>[0]['draw']>[0];
type BreakdownRow = { key: string; seriesKey: string; label: string; costUsd: number; tokens: number; share: number; providerId: string | null; selected: boolean; disabled: boolean; onPress: () => void };

function PillGroup<T extends string>(props: {
  items: readonly T[]; value: () => T; label: (item: T) => string; onChange: (item: T) => void; testID?: (item: T) => string; containerTestID?: string;
  stretch?: boolean; compact?: boolean; height?: number; px?: number; radius?: number; trackBg?: 'fill' | 'fill2'; fontSize?: number; inactiveWeight?: '400' | '500'; badge?: (item: T) => { count: number; warn?: boolean } | null;
}) {
  return <View testID={props.containerTestID} class={props.stretch ? 'flex-row' : 'flex-row items-center'} style={{ padding: props.stretch ? 3 : props.compact ? 2 : 2.5, borderRadius: props.stretch ? 12 : props.compact ? 8 : 11, backgroundColor: props.trackBg === 'fill' ? u().fill : u().fill2, gap: props.stretch ? 2 : 1, flexShrink: props.stretch ? undefined : 0 }}>
    <Each of={props.items} key={item => item}>{(item) => {
      const selected = computed(() => props.value() === item()), badge = () => props.badge?.(item()) ?? null;
      return <Button testID={props.testID?.(item())} class={props.stretch ? 'flex-1 items-center justify-center' : 'flex-row items-center justify-center'} style={{ height: props.height ?? (props.stretch ? 34 : 26), paddingHorizontal: props.stretch ? undefined : (props.px ?? 9), borderRadius: props.radius ?? (props.stretch ? 9 : props.compact ? 6 : 8.5), gap: badge() ? 4 : undefined, backgroundColor: selected() ? u().segThumb : 'transparent', ...iosShadow(selected() ? u().chipThumbShadow : undefined) }} accessibilityState={{ selected: selected() }} onPress={() => props.onChange(item())}>
        <Text style={txt(props.fontSize ?? (props.stretch ? 14 : 12), selected() ? u().l1 : u().l2, { fontWeight: selected() ? '600' : (props.inactiveWeight ?? '500') })}>{props.label(item())}</Text>
        <If when={!!badge() && badge()!.count > 0}>{() => pillTag(badge()?.warn ? u().warnBg : u().fill2, <Text style={txt(10, badge()?.warn ? u().warn : u().l2, { fontWeight: '600', ...TABULAR })}>{badge()?.count}</Text>, { minWidth: 15, height: 15, paddingHorizontal: 4, justifyContent: 'center' })}</If>
      </Button>;
    }}</Each>
  </View>;
}

const SPEND_PLOT_HEIGHT = 128, SPEND_AXIS_WIDTH = 44;
function SpendBarPlot(props: { buckets: () => UsageAnalyticsBucket[]; series: () => ChartSeries[]; selectedTs: () => number | null; onSelect: (ts: number | null) => void; formatAxis: (usd: number) => string; reveal: () => number }) {
  const visibleBuckets = computed(() => { const all = props.buckets(); return all.length > 30 ? all.slice(all.length - 30) : all; });
  const [plot, setPlot] = createStore({ width: 0 }), maxVal = computed(() => visibleBuckets().reduce((m, b) => Math.max(m, b.totalCostUsd), 0));
  const barGap = computed(() => (visibleBuckets().length > 16 ? 3 : visibleBuckets().length > 10 ? 5 : 10)), barWidth = computed(() => (visibleBuckets().length <= 8 ? 22 : 12));
  const ticks = computed(() => {
    const buckets = visibleBuckets(), width = plot.width(), gap = barGap();
    if (!width || !buckets.length) return [];
    const step = (width + gap) / buckets.length, last = buckets.length - 1;
    const every = buckets.length <= 8 ? 1 : buckets.length <= 24 ? 4 : 6;
    const marks: Array<{ ts: number; label: string; center: number }> = [];
    for (let i = 0; i <= last; i++) {
      if (i !== last && i % every !== 0) continue;
      const center = Math.max(16, (i + 0.5) * step - gap / 2);
      if (marks.length && center - marks[marks.length - 1].center < 36) {
        if (i !== last || marks[marks.length - 1].label === '00:00') continue;
        marks.pop();
      }
      marks.push({ ts: buckets[i].ts, label: buckets[i].label, center });
    }
    return marks;
  });
  const pan = createChartScrubPan({ enabled: () => visibleBuckets().length > 0, onPoint: (x, _y, toggle) => { const b = visibleBuckets(), i = resolveScrubSlotIndex(x, plot.width(), b.length, barGap()); if (i !== null && b[i]) applySelection(props.selectedTs(), b[i].ts, toggle, props.onSelect); } });

  return <If when={visibleBuckets().length > 0 && maxVal() > 0} else={<NoticeBox kind="dashed" height={SPEND_PLOT_HEIGHT} text={t('usageInsights.empty.noRangeData')} />}>
    <View>
      <View class="flex-row">
        <View testID="usage-insights-spend-plot" accessibilityLabel={t('usageInsights.cards.spendAndTokens')} panActivation={visibleBuckets().length > 0 ? { activeOffsetX: 6, failOffsetY: 10 } : undefined} onTouchStart={pan.onTouchStart} {...pan.panHandlers} onLayout={(e) => setPlot('width', e.bounds.size.width)} onPress={pan.onPress} style={{ flex: 1, height: SPEND_PLOT_HEIGHT, position: 'relative' }}>
          <Each of={[0, 0.5, 1] as const} key={f => f}>{(f) => <View accessible={false} style={{ position: 'absolute', left: 0, right: 0, top: Math.min(SPEND_PLOT_HEIGHT - 0.5, SPEND_PLOT_HEIGHT * f()), borderTopWidth: 0.5, borderStyle: 'dashed', borderColor: u().sep, pointerEvents: 'none' }} />}</Each>
          <View class="flex-row items-end" style={{ height: SPEND_PLOT_HEIGHT, gap: barGap(), pointerEvents: 'none' }}>
            <Each of={visibleBuckets()} key={b => b.ts}>{(bucket) => {
              const selected = computed(() => props.selectedTs() === bucket().ts), height = computed(() => (maxVal() <= 0 || bucket().totalCostUsd <= 0 ? 0 : Math.max(4, Math.round((bucket().totalCostUsd / maxVal()) * SPEND_PLOT_HEIGHT * props.reveal()))));
              const segments = computed(() => {
                const total = bucket().totalCostUsd, series = props.series();
                if (total <= 0 || !series.length) return [{ key: 'total', gradient: u().gradients[0], height: height() }];
                return series.map((s) => ({ key: s.key, gradient: s.gradient, value: bucket().breakdown?.[s.key]?.costUsd ?? 0 })).filter((s) => s.value > 0).map((s) => ({ key: s.key, gradient: s.gradient, height: Math.max(2.5, (s.value / total) * height()) })).reverse();
              });
              return <View class="flex-1 h-full justify-end items-center" style={{ opacity: props.selectedTs() !== null && !selected() ? 0.3 : 1, backgroundColor: selected() ? u().fill : 'transparent', borderRadius: 6 }}>
                <If when={height() > 0}><View style={{ width: '72%', maxWidth: barWidth(), height: height(), borderRadius: 99, overflow: 'hidden', justifyContent: 'flex-end', gap: 1.5, transform: [{ scaleX: selected() ? 1.16 : 1 }] }}><Each of={segments()} key={s => s.key}>{(seg) => <View style={{ width: '100%', height: seg().height, borderRadius: 2, backgroundImage: linear(seg().gradient) }} />}</Each></View></If>
              </View>;
            }}</Each>
          </View>
        </View>
        <View class="justify-between items-end" style={{ width: SPEND_AXIS_WIDTH, height: SPEND_PLOT_HEIGHT + 12, marginTop: -6 }}>
          <Each of={[props.formatAxis(maxVal()), props.formatAxis(maxVal() / 2), '0']} key={(_, i) => i}>{(lbl) => <Text style={txt(10.5, u().l3, { ...TABULAR, ...ONE_LINE })}>{lbl()}</Text>}</Each>
        </View>
      </View>
      <View style={{ marginTop: 6, height: 15, position: 'relative' }}><Each of={ticks()} key={b => b.ts}>{(b) => <Text style={txt(11, u().l3, { ...TABULAR, ...ONE_LINE, position: 'absolute', left: b().center - 18, width: 36, textAlign: 'center' })}>{b().label}</Text>}</Each></View>
    </View>
  </If>;
}

const YEAR_GAP = 2.5, YEAR_CELL = 11, ZOOM_CELL = 11, ZOOM_GAP = 3.5;
/** Full-year blue-dot activity grid drawn on one Canvas; a tap resolves to the day under the pointer. */
function YearHeatmap(props: { cells: () => UsageAnalyticsHeatmapCell[]; activeDays: () => number; streak: () => number; formatCost: (usd: number) => string }) {
  const [hm, setHm] = createStore({ mode: 'year' as 'year' | 'zoom', selectedDate: null as string | null, width: 0 });
  let zoomScroll: ScrollRef | undefined;
  const weeks = computed(() => buildHeatmapWeeks(props.cells())), columns = computed(() => Math.max(1, weeks().length));
  const yearWindow = computed(() => { const count = Math.min(columns(), Math.max(1, Math.floor((hm.width() + YEAR_GAP) / (YEAR_CELL + YEAR_GAP)))); return { start: columns() - count, count }; });
  const yearCell = computed(() => Math.min(YEAR_CELL * 1.3, Math.max(2, (hm.width() - YEAR_GAP * (yearWindow().count - 1)) / yearWindow().count)));
  const zoomWidth = computed(() => columns() * (ZOOM_CELL + ZOOM_GAP) - ZOOM_GAP), peak = computed(() => props.cells().reduce((m, c) => Math.max(m, c.costUsd), 0));
  const selected = computed(() => (hm.selectedDate() ? props.cells().find((c) => c.date === hm.selectedDate()) ?? null : null));
  const monthFmt = computed(() => new Intl.DateTimeFormat(intlLocale(), { month: 'short', timeZone: 'UTC' })), dayFmt = computed(() => new Intl.DateTimeFormat(intlLocale(), { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }));
  const monthMarks = (step: number, limit: number, spacing: number, start = 0, count = Infinity) => {
    const marks: Array<{ key: string; x: number; label: string }> = []; let lastX = -Infinity;
    weeks().slice(start, start + count).forEach((week, i) => { const first = week.find((c) => c?.date.endsWith('-01')), x = i * step; if (first && x - lastX >= spacing && x <= limit) { lastX = x; marks.push({ key: first.date, x, label: monthFmt().format(new Date(`${first.date}T00:00:00Z`)) }); } });
    return marks;
  };
  const paint = (cx: CanvasContext, cell: number, gap: number, start = 0, count = Infinity) => {
    const pal = u(), chosen = hm.selectedDate(), r = Math.max(1, cell * 0.28);
    weeks().slice(start, start + count).forEach((week, col) => week.forEach((day, row) => {
      if (!day) return;
      cx.beginPath(); cx.roundRect(col * (cell + gap), row * (cell + gap), cell, cell, r); cx.fillStyle = pal.hm[day.level]; cx.fill();
      if (day.date === chosen) { cx.lineWidth = 1.5; cx.strokeStyle = pal.l1; cx.stroke(); }
    }));
  };
  const selectCell = (x: number, y: number, cell: number, gap: number, start: number, count: number, toggle: boolean) => {
    const pos = resolveHeatmapGridCell(x, y, cell, gap, count, 7, !toggle), day = pos ? resolveHeatmapWeekDay(weeks(), start + pos.column, pos.row, !toggle) : null;
    if (day) applySelection(hm.selectedDate(), day.date, toggle, (v) => setHm('selectedDate', v));
  };
  const yearPan = createChartScrubPan({ onPoint: (x, y, toggle) => { const { start, count } = yearWindow(); selectCell(x, y, yearCell(), YEAR_GAP, start, count, toggle); } });
  const renderMarks = (marks: () => Array<{ key: string; x: number; label: string }>, marginTop?: number) => <View style={{ height: 15, marginTop, position: 'relative' }}><Each of={marks()} key={m => m.key}>{(m) => <Text style={txt(10, u().l3, { position: 'absolute', left: m().x, top: 0, ...ONE_LINE })}>{m().label}</Text>}</Each></View>;

  return <View style={{ gap: 12 }}>
    <View class="flex-row items-center justify-between" style={{ gap: 8 }}>
      <View class="flex-row items-center flex-1 min-w-0" style={{ gap: 10 }}>
        <View class="items-center justify-center" style={{ width: 32, height: 32, borderRadius: 10, backgroundImage: linear(u().gradients[0], '145deg') }}><Icon name="fire" size={16} color="#ffffff" /></View>
        <View class="flex-1 min-w-0">
          <Text style={txt(16, u().l1, { fontWeight: '700', ...ONE_LINE })}>{t('usageInsights.heatmap.title')}</Text>
          <Text style={txt(11.5, u().l2, { ...TABULAR, ...ONE_LINE })}>{t('usageInsights.heatmap.activeDays')} <Text style={{ color: u().l1, fontWeight: '600' }}>{props.activeDays()}</Text>{' · '}{t('usageInsights.heatmap.currentStreak')} <Text style={{ color: u().warn, fontWeight: '600' }}>{props.streak()}</Text></Text>
        </View>
      </View>
      <PillGroup items={['year', 'zoom'] as const} value={hm.mode} label={(i) => t(i === 'year' ? 'usageInsights.heatmap.yearView' : 'usageInsights.heatmap.zoomView')} testID={(i) => `usage-insights-heatmap-${i}`} onChange={(i) => setHm('mode', i)} />
    </View>
    <View onLayout={(e) => setHm('width', e.bounds.size.width)}>
      <If when={hm.width() > 0}><If when={hm.mode() === 'year'} else={
        <Scroll horizontal scrollbar={false} scrollsToTop={false} ref={(n) => { zoomScroll = n; }} onLayout={() => zoomScroll?.scrollTo({ x: Math.max(0, zoomWidth() - hm.width()), animated: false })}>
          <View style={{ width: zoomWidth() }}>
            {renderMarks(() => monthMarks(ZOOM_CELL + ZOOM_GAP, zoomWidth() - 20, 30))}
            <Canvas testID="usage-insights-heatmap-zoom-grid" accessibilityLabel={t('usageInsights.heatmap.title')} style={{ width: zoomWidth(), height: ZOOM_CELL * 7 + ZOOM_GAP * 6 }} draw={(cx) => paint(cx, ZOOM_CELL, ZOOM_GAP)} onPress={(e) => selectCell(e.position.x, e.position.y, ZOOM_CELL, ZOOM_GAP, 0, columns(), true)} />
          </View>
        </Scroll>
      }>
        <Canvas testID="usage-insights-heatmap-year-grid" accessibilityLabel={t('usageInsights.heatmap.title')} panActivation={{ activeOffsetX: 6, failOffsetY: 10 }} onTouchStart={yearPan.onTouchStart} {...yearPan.panHandlers} style={{ width: '100%', height: yearCell() * 7 + YEAR_GAP * 6 }} draw={(cx) => paint(cx, yearCell(), YEAR_GAP, yearWindow().start, yearWindow().count)} onPress={yearPan.onPress} />
        {renderMarks(() => { const step = yearCell() + YEAR_GAP, { start, count } = yearWindow(); return monthMarks(step, hm.width() - 24, step * 4, start, count); }, 5)}
      </If></If>
    </View>
    <View class="flex-row items-center justify-between" style={{ borderTopWidth: 0.5, borderTopColor: u().sep, paddingTop: 10, gap: 8 }}>
      <If when={selected()} else={<>
        <Text style={txt(11.5, u().l2, { flex: 1, minWidth: 0, ...TABULAR })}>{t('usageInsights.heatmap.peak')} {props.formatCost(peak())}</Text>
        <View class="flex-row items-center" style={{ gap: 4, flexShrink: 0 }}><Text style={txt(11, u().l3)}>{t('usageInsights.heatmap.less')}</Text><Each of={[0, 1, 2, 3, 4] as const} key={l => l}>{(l) => <View style={{ width: 9, height: 9, borderRadius: 2.5, backgroundColor: u().hm[l()] }} />}</Each><Text style={txt(11, u().l3)}>{t('usageInsights.heatmap.more')}</Text></View>
      </>}>
        {(cell) => <Text testID="usage-insights-heatmap-day" style={txt(11.5, u().l2, { flex: 1, minWidth: 0, ...TABULAR, ...ONE_LINE })}><Text style={{ color: u().l1, fontWeight: '600' }}>{dayFmt().format(new Date(`${cell().date}T00:00:00Z`))}</Text>{' · '}{props.formatCost(cell().costUsd)}{' · '}{cell().sessions} {t('usageInsights.units.sessions')}</Text>}
      </If>
    </View>
  </View>;
}

/** Currency and scope live in one sheet so the page keeps a single range control in view. */
function UsageFilterSheet(props: {
  open: () => boolean; onClose: () => void; currency: () => UsageAnalyticsCurrency; onCurrency: (c: UsageAnalyticsCurrency) => void;
  providers: () => Array<{ id: string; label: string }>; provider: () => string | null; onProvider: (p: string | null) => void;
  projects: () => Array<{ dir: string; label: string }>; project: () => string | null; onProject: (p: string | null) => void;
}) {
  const iconBox = (name: 'stack' | 'folder-3') => <View class="items-center justify-center" style={{ width: 26, height: 26, borderRadius: 8, backgroundColor: u().fill2 }}><Icon name={name} size={14} color={u().l2} /></View>;
  const optionRow = (label: string, selected: boolean, first: boolean, leading: JSX.Element, onPress: () => void) => (
    <Button class="flex-row items-center" accessibilityState={{ selected }} style={{ minHeight: 46, paddingHorizontal: 14, gap: 11, borderTopWidth: first ? 0 : 0.5, borderTopColor: u().sep }} onPress={onPress}>{leading}<Text style={txt(15, u().l1, { flex: 1, ...ONE_LINE })}>{label}</Text><If when={selected}><Icon name="check" size={17} color={u().accent} /></If></Button>
  );
  const section = <T extends { label: string }>(title: string, allLabel: string, items: () => T[], keyOf: (x: T) => string, current: () => string | null, onSelect: (v: string | null) => void, leadingOf: (x: T) => JSX.Element) => (
    <View style={{ gap: 8 }}>
      <Text style={txt(13, u().l2, { paddingHorizontal: 4, fontWeight: '600' })}>{title}</Text>
      <View style={{ borderRadius: 14, backgroundColor: u().card, overflow: 'hidden' }}>
        {optionRow(allLabel, !current(), true, iconBox('stack'), () => onSelect(null))}
        <Each of={items()} key={keyOf}>{(item) => optionRow(item().label, current() === keyOf(item()), false, leadingOf(item()), () => onSelect(keyOf(item())))}</Each>
      </View>
    </View>
  );
  return <NativeSheet open={props.open()} accessibilityLabel={t('usageInsights.filters.title')} closeOnSwipe detents={[0.6, 1]} popupClass="bg-background" onOpenChange={(e) => { if (!e.open) props.onClose(); }}>
    <Scroll testID="usage-insights-filter-sheet" class="flex-1" contentStyle={{ paddingHorizontal: 16, paddingTop: 4, paddingBottom: 36, gap: 20 }}>
      <Text style={txt(18, u().l1, { fontWeight: '700' })}>{t('usageInsights.filters.title')}</Text>
      <View style={{ gap: 8 }}><Text style={txt(13, u().l2, { paddingHorizontal: 4, fontWeight: '600' })}>{t('usageInsights.filters.currency')}</Text><PillGroup items={['USD', 'CNY'] as const} value={props.currency} label={(c) => (c === 'USD' ? 'USD $' : 'CNY ¥')} testID={(c) => `usage-insights-currency-${c}`} onChange={props.onCurrency} stretch /></View>
      {section(t('usageInsights.groupBy.provider'), t('usageInsights.filters.allProviders'), props.providers, (x) => x.id, props.provider, props.onProvider, (x) => <UsageBrandTile providerID={x.id} size={26} dark={isDark()} ink={u().l1} border={u().cardBd} />)}
      <If when={props.projects().length > 0}>{section(t('usageInsights.groupBy.project'), t('usageInsights.filters.allProjects'), props.projects, (x) => x.dir, props.project, props.onProject, () => iconBox('folder-3'))}</If>
    </Scroll>
  </NativeSheet>;
}

function QuotaLimitCard(props: {
  card: () => QuotaCard; expanded: () => boolean; onToggleExpanded: () => void; mode: () => 'remaining' | 'usage'; now: () => number;
  wide: () => boolean; reveal: () => number; isBusy: (t: MagpieRefreshTarget | null) => boolean; canRun: () => boolean; canSpin: () => boolean; onRefresh: (t: MagpieRefreshTarget) => void;
}) {
  const wide = props.wide, card = props.card, pick = <T,>(w: T, n: T) => (wide() ? w : n);
  const models = computed(() => card().models), accountCount = computed(() => card().rows.filter((r) => r.account).length);
  const sourceLabel = computed(() => [card().isMagpie ? 'Magpie' : null, accountCount() > 1 ? t('usageInsights.limits.accountCount', { count: accountCount() }) : null].filter(Boolean).join(' · '));
  const updated = () => formatTimeForLocale(card().result.fetchedAt, nativeTimeFormat() ?? 'auto', intlLocale(), { fallback: '' }), cardTarget = computed(() => resolveMagpieRefreshTarget(card().result));
  const showAccountRefresh = computed(() => card().isMagpie && accountCount() > 1 && card().rows.some((r) => r.account && Boolean(resolveMagpieRefreshTarget(card().result, r))));
  const refreshBtn = (testID: () => string, label: () => string, target: () => MagpieRefreshTarget | null, size: number, iconSize: number) => {
    const busy = computed(() => props.isBusy(target()));
    return <Button testID={testID()} accessibilityLabel={label()} class="items-center justify-center disabled:opacity-45" style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: u().fill, flexShrink: 0 }} disabled={!props.canRun() || !target() || busy()} onPress={() => { const t = target(); if (t) props.onRefresh(t); }}><View class={busy() && props.canSpin() ? 'animate-spin' : undefined}><Icon name={busy() ? 'loader-4' : 'refresh'} size={iconSize} color={u().l2} /></View></Button>;
  };

  return <View testID={`usage-insights-limit-card-${card().id}`} style={{ ...cardSurface(24, card().hasLowQuota), ...(card().hasLowQuota ? { backgroundImage: u().urgentWash } : {}), width: pick('49%', '100%'), overflow: 'hidden' }}>
    <View style={{ paddingVertical: pick(18, 16), paddingHorizontal: pick(20, 16), gap: pick(18, 12) }}>
      <View class="flex-row" style={{ alignItems: pick('flex-start', 'center'), gap: pick(12, 10) }}>
        <UsageBrandTile providerID={card().id} size={38} dark={isDark()} ink={u().l1} border={u().cardBd} />
        <View class="flex-1 min-w-0">
          <Text style={txt(pick(15, 14), u().l1, { fontWeight: '700', ...ONE_LINE })}>{card().result.providerName}</Text>
          <View class="flex-row flex-wrap items-center" style={{ marginTop: pick(4, 2), columnGap: 6, rowGap: 3 }}>
            <If when={!!sourceLabel()}><Text style={txt(pick(11.5, 11), u().l2)}>{sourceLabel()}</Text></If>
            <If when={card().result.fetchedAt > 0 && !!updated()}><View class="flex-row items-center" style={{ gap: 4 }}><Icon name="time" size={11} color={u().l3} /><Text style={txt(11, u().l3)}>{t('usageInsights.status.updatedAt', { time: updated() })}</Text></View></If>
            <If when={models().length > 0}><Button class="flex-row items-center" style={{ height: pick(20, 18), paddingHorizontal: pick(7, 6), borderRadius: 6, backgroundColor: u().fill, gap: 2 }} accessibilityState={{ expanded: props.expanded() }} onPress={props.onToggleExpanded}><Text style={txt(pick(11, 10.5), u().accentText, { fontWeight: '600' })}>{props.expanded() ? t('usageInsights.limits.collapse') : t('usageInsights.limits.viewModels', { count: models().length })}</Text><Icon name={props.expanded() ? 'arrow-up-s' : 'arrow-down-s'} size={12} color={u().accentText} /></Button></If>
          </View>
        </View>
        <If when={Boolean(cardTarget()) && !showAccountRefresh()}>{refreshBtn(() => `usage-insights-limit-refresh-${card().id}`, () => t('usageInsights.actions.refreshProvider', { provider: card().result.providerName }), cardTarget, 30, 15)}</If>
      </View>
      <If when={card().rows.length === 0}><NoticeBox kind={!card().result.ok ? 'error' : 'dashed'} text={!card().result.ok ? (card().result.error || t('usageInsights.limits.fetchFailed')) : t('usageInsights.limits.noActiveWindow')} /></If>
      <If when={card().rows.length > 0}>
        <View style={{ gap: pick(18, 12) }}>
          <Each of={card().rows} key={(row, i) => `${row.id}:${i}`}>{(row, index) => {
            const name = () => row().name || row().user || row().id, user = () => (row().user && row().user !== name() ? row().user : ''), acctTarget = computed(() => (showAccountRefresh() ? resolveMagpieRefreshTarget(card().result, row()) : null));
            return <View style={{ gap: 12, ...(index() > 0 ? { borderTopWidth: 1, borderTopColor: u().sep, paddingTop: pick(16, 12) } : {}) }}>
              <If when={row().account}>
                <View class="flex-row items-center justify-between" style={{ gap: 8 }}>
                  <View class="flex-1 min-w-0 flex-row flex-wrap items-center" style={{ columnGap: 8, rowGap: 4 }}>
                    <Text style={txt(13, u().l1, { fontWeight: '600' })}>{name()}</Text>
                    <If when={!!user()}><Text style={txt(11.5, u().l2)}>{user()}</Text></If>
                    <If when={!!row().plan && row().plan !== name()}>{pillTag(u().fill2, <Text style={txt(10, u().l2, { fontWeight: '600' })}>{row().plan}</Text>, { height: 17, paddingHorizontal: 7, justifyContent: 'center' })}</If>
                    <If when={row().stale}><Text style={txt(11.5, u().l2)}>{t('settings.usage.magpie.cached')}</Text></If>
                  </View>
                  <If when={!!acctTarget()}>{refreshBtn(() => `usage-insights-limit-refresh-${card().id}-${row().id}`, () => t('usageInsights.actions.refreshAccount', { account: name() }), acctTarget, 26, 13)}</If>
                </View>
              </If>
              <If when={!!row().error}><NoticeBox kind="error" text={t('usageInsights.limits.fetchFailed')} /></If>
              <If when={row().windows.length > 0}><View class="flex-row flex-wrap justify-between" style={{ rowGap: pick(18, 12) }}><Each of={row().windows} key={entry => entry[0]}>{(entry) => <View style={{ width: row().windows.length === 1 ? '100%' : '47.5%' }}><DualTrackNativeMeter windowEntry={entry()} mode={props.mode()} now={props.now()} wide={wide} reveal={props.reveal} /></View>}</Each></View></If>
              <If when={row().windows.length === 0 && !row().error}><NoticeBox kind="dashed" text={t('usageInsights.limits.noActiveWindow')} /></If>
            </View>;
          }}</Each>
        </View>
      </If>
    </View>
    <If when={models().length > 0 && props.expanded()}>
      <View style={{ borderTopWidth: 0.5, borderTopColor: u().sep, backgroundColor: u().fill, paddingTop: pick(10, 8), paddingHorizontal: pick(20, 14), paddingBottom: pick(12, 10), gap: pick(7, 6) }}>
        <Each of={models().slice(0, 8)} key={m => m[0]}>{(model) => <View class="flex-row flex-wrap items-center justify-between" style={{ gap: 10 }}><Text style={txt(12, u().l1, { fontWeight: '600' })}>{model()[0]}</Text><Text style={txt(11.5, u().l2, TABULAR)}>{describeModelWindows(model()[1].windows, props.mode(), t('usageInsights.limits.leftShort'), t('usageInsights.limits.usedShort'))}</Text></View>}</Each>
      </View>
    </If>
  </View>;
}

const SEGMENTS: readonly UsageInsightsSegment[] = ['overview', 'limits'], LIMIT_MODES = ['remaining', 'usage'] as const, RANGES = ['today', '7d', '30d', '90d'] as const, BREAKDOWN_KEYS = ['provider', 'model', 'project'] as const;
const RANGE_KEYS = { today: 'usageInsights.range.today', '7d': 'usageInsights.range.7d', '30d': 'usageInsights.range.30d', '90d': 'usageInsights.range.90d' } as const;
const GROUP_KEYS = { total: 'usageInsights.groupBy.total', provider: 'usageInsights.groupBy.provider', model: 'usageInsights.groupBy.model', project: 'usageInsights.groupBy.project' } as const;
const rangeLabel = (r: UsageAnalyticsRange) => t(RANGE_KEYS[r as keyof typeof RANGE_KEYS] ?? 'usageInsights.range.90d');

/** Standalone mobile Usage & Limits insights page in NSH, matching the eficy / mobile webview design 1:1. */
export function UsageInsightsPage(props: SettingsCallbacks & SettingsRoute & { directory?: string; active?: boolean; showTitle?: boolean; topInset?: number; bottomInset?: number }) {
  // Keep lane alive across tab switches so cached answers stay painted; pageActive gates active fetching & animations.
  const lane = createScopeLane({ requireLifecycleActive: false }), pageActive = createActive(() => props.active !== false);
  const initialOp = lane.lane(), hostKey = usageHostCacheKeyFromLane(lane.identityKey), quotaCache = createHostUsageQuotaCache(hostKey), isRootTab = () => props.showTitle === true, headerCollapse = createOuterHeaderCollapse();
  void loadUsageCurrencyPreference();
  const owner = createUsageInsightsController({
    send: initialOp?.request ?? (async () => { throw new Error('Runtime changed'); }), current: initialOp?.current ?? (() => false),
    directory: props.directory, identityKey: hostKey ?? undefined, defaultCurrency: untracked(usageDisplayCurrency), initialRange: 'today',
    cache: { readAnalytics: (k) => readCachedUsageAnalytics(hostKey, k), writeAnalytics: (k, d) => writeCachedUsageAnalytics(hostKey, k, d), readQuota: () => readCachedUsageQuota(hostKey), writeQuota: (q) => writeCachedUsageQuota(hostKey, q), quota: quotaCache },
  });
  const s = owner.store, expandedProviders = createKeySet<string>();
  void loadUsageInsightsCache(hostKey).then(() => owner.seedFromCache());
  effect(() => { const next = usageDisplayCurrency(); untracked(() => owner.setCurrency(next)); });

  const initialWindowWidth = typeof windowSize === 'function' ? paneSize().width : 0, initialSeg = owner.state().segment;
  const [ui, setUi] = createStore({ pagerWidth: initialWindowWidth, pagerHeight: 0, segTrackWidth: 0, visualSegment: initialSeg as UsageInsightsSegment, pagerSettleSeq: 0, entranceProgress: reduceMotion() ? 1 : 0.15, selectedBucketTs: null as number | null, tokenDetailsOpen: false, filtersOpen: false });
  const pagerScrollX = createAnimatedValue(usageSegmentOffsetX(initialSeg, initialWindowWidth)), revealTimer = createTimeout();
  let pagerScroll: ScrollRef | undefined, overviewScrollY = 0, limitsScrollY = 0, lastPagerX = usageSegmentOffsetX(initialSeg, initialWindowWidth), programmaticTarget: UsageInsightsSegment | null = null;

  const triggerEntrance = () => { revealTimer.clear(); if (reduceMotion()) { setUi('entranceProgress', 1); return; } setUi('entranceProgress', 0.2); revealTimer.schedule(() => setUi('entranceProgress', 1), 36); };
  const syncHeaderCollapse = (offsetX = lastPagerX) => headerCollapse.onScroll({ offset: { x: 0, y: interpolateUsageHeaderScrollY(overviewScrollY, limitsScrollY, offsetX, ui.pagerWidth()) } } as ScrollEvent);
  const snapPager = (x: number) => { programmaticTarget = null; lastPagerX = x; pagerScrollX.set(x); syncHeaderCollapse(x); };
  const selectSegment = (next: UsageInsightsSegment) => {
    const width = ui.pagerWidth(), targetX = usageSegmentOffsetX(next, width);
    setUi('visualSegment', next); if (next !== s.segment()) owner.setSegment(next);
    if (width <= 0 || !pagerScroll) { snapPager(targetX); return; }
    const shouldAnimate = !reduceMotion() && Math.abs(targetX - lastPagerX) >= 1;
    if (shouldAnimate) programmaticTarget = next; else snapPager(targetX);
    pagerScroll.scrollTo({ x: targetX, animated: shouldAnimate });
  };

  const unsubLane = lane.onLane((next) => owner.replaceLane(next));
  effect(() => { const visible = pageActive() && lane.current(); untracked(() => owner.setActive(visible)); if (visible) triggerEntrance(); });
  cleanup(() => { unsubLane(); owner.dispose(); });
  // A tapped bar belongs to one analytics snapshot; a new range or filter result clears it.
  effect(() => { s.analytics(); untracked(() => setUi('selectedBucketTs', null)); });

  const pullRefresh = createPullToRefresh(() => { triggerEntrance(); return owner.refreshAll(); }), wide = computed(() => Math.max(0, ui.pagerWidth() - 28) >= 840);
  const segThumbWidth = computed(() => Math.max(0, (ui.segTrackWidth() - 6) / 2)), thumbTranslateX = computed(() => { const w = ui.pagerWidth(), t = segThumbWidth(); return w <= 0 || t <= 0 ? (ui.visualSegment() === 'limits' ? t : 0) : pagerScrollX.interpolate({ inputRange: [0, w], outputRange: [0, t], extrapolate: 'clamp' }); });
  const headerMotion = computed(() => mobileTabHeaderMotion(headerCollapse.progress(), reduceMotion())), quotaRefreshing = computed(() => s.usage().refreshing), refreshDisabled = () => !lane.current() || quotaRefreshing();
  const lowQuotaCount = computed(() => s.quotaCards().filter((c) => c.hasLowQuota).length), magpieCount = computed(() => s.quotaCards().filter((c) => c.isMagpie).length);
  const visibleQuotaCards = computed(() => (s.limitsFilter() === 'low' ? s.quotaCards().filter((c) => c.hasLowQuota) : s.limitsFilter() === 'magpie' ? s.quotaCards().filter((c) => c.isMagpie) : s.quotaCards()));
  const limitFilters = computed((): Array<{ id: UsageLimitsFilter; label: string; count: number }> => [{ id: 'all', label: t('usageInsights.limits.filterAll'), count: s.quotaCards().length }, { id: 'low', label: t('usageInsights.limits.filterLow'), count: lowQuotaCount() }, ...(magpieCount() > 0 ? [{ id: 'magpie' as const, label: 'Magpie', count: magpieCount() }] : [])]);

  const hasIos26Glass = platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  const segTopPadding = () => (isRootTab() ? Math.max(0, outerHeaderContentTop(props.topInset) - outerHeaderHeight(props.topInset)) : Math.max(8, settingsPageContent().paddingTop));
  const segBottomPadding = () => (wide() ? 16 : 12), topChromeHeight = () => (isRootTab() ? outerHeaderHeight(props.topInset) : 0) + (androidUsage ? 0 : segTopPadding() + 38 + segBottomPadding());
  const scrollPadding = () => ({ paddingTop: topChromeHeight() + (androidUsage ? segTopPadding() : 0), paddingHorizontal: wide() ? 26 : 14, gap: segBottomPadding(), paddingBottom: isRootTab() ? Math.max(32, (props.bottomInset ?? 0) + 40) : Math.max(32, settingsPageContent().paddingBottom) });
  const entranceStyle = (): ViewStyle => ({ opacity: ui.entranceProgress() >= 1 ? 1 : 0.45, transform: [{ translateY: ui.entranceProgress() >= 1 ? 0 : 14 }], ...(reduceMotion() ? {} : { transitionProperty: 'opacity, transform', transitionTimingFunction: 'spring(320, 26)' }) });

  const formatCost = (usd: number) => formatInsightsCurrency(usd, s.currency()), formatAxis = (usd: number) => formatInsightsCompactOrbCurrency(usd, s.currency());
  const breakdownDimension = computed<(typeof BREAKDOWN_KEYS)[number]>(() => (s.groupBy() === 'model' || s.groupBy() === 'project' ? s.groupBy() as 'model' | 'project' : 'provider'));
  const modelProviders = computed(() => buildModelProviderIndex(s.analytics()?.models));
  const chartSeries = computed<ChartSeries[]>(() => {
    const d = s.analytics(); if (!d) return [];
    const dim = d.meta.groupBy, providers = modelProviders();
    return summarizeSeriesShares(d.buckets, d.series).map((item) => ({
      ...item,
      gradient: seriesGradient({ key: item.key, label: item.label, providerId: dim === 'model' ? providers.get(item.key) : undefined, dimension: dim }),
    }));
  });
  const ribbon = computed(() => chartSeries().filter((item) => item.share > 0));
  const gradientForRow = (row: BreakdownRow) => seriesGradient({ key: row.seriesKey, label: row.label, providerId: row.providerId, dimension: breakdownDimension() });
  const selectedBucket = computed(() => (ui.selectedBucketTs() === null ? null : s.analytics()?.buckets.find((b) => b.ts === ui.selectedBucketTs()) ?? null));
  const tokenStats = computed(() => {
    const b = selectedBucket(), sum = s.analytics()?.summary, base = b ? b.inputTokens + b.cacheReadTokens : 0;
    return { costUsd: b?.totalCostUsd ?? sum?.costUsd ?? 0, totalTokens: b?.totalTokens ?? sum?.totalTokens ?? 0, inputTokens: b?.inputTokens ?? sum?.inputTokens ?? 0, outputTokens: b?.outputTokens ?? sum?.outputTokens ?? 0, reasoningTokens: b?.reasoningTokens ?? sum?.reasoningTokens ?? 0, cacheHitRate: b ? (base > 0 ? b.cacheReadTokens / base : 0) : (sum?.cacheHitRate ?? 0) };
  });
  const breakdownRows = computed<BreakdownRow[]>(() => {
    const d = s.analytics(), dim = breakdownDimension(); if (!d) return [];
    const mapRow = (x: { label: string; costUsd: number; totalTokens: number; share: number }, extra: Omit<BreakdownRow, 'label' | 'costUsd' | 'tokens' | 'share'>): BreakdownRow => ({ label: x.label, costUsd: x.costUsd, tokens: x.totalTokens, share: x.share, ...extra });
    return dim === 'model' ? d.models.slice(0, 8).map((x) => mapRow(x, { key: `${x.providerId}:${x.id}`, seriesKey: x.id, providerId: x.providerId, selected: s.model() === x.id, disabled: false, onPress: () => owner.setModel(s.model() === x.id ? null : x.id) }))
      : dim === 'project' ? d.projects.slice(0, 8).map((x) => mapRow({ ...x, label: x.label || t('usageInsights.leaderboards.unknownProject') }, { key: x.dir || '__unknown__', seriesKey: x.dir || '__unknown__', providerId: null, selected: Boolean(x.dir) && s.project() === x.dir, disabled: !x.dir, onPress: () => { if (x.dir) owner.setProject(s.project() === x.dir ? null : x.dir); } }))
        : d.providers.slice(0, 8).map((x) => mapRow(x, { key: x.id, seriesKey: x.id, providerId: x.id, selected: s.provider() === x.id, disabled: false, onPress: () => owner.setProvider(s.provider() === x.id ? null : x.id) }));
  });
  const activeFilters = computed(() => {
    const f = s.analytics()?.availableFilters;
    return [
      s.provider() && { key: 'provider', label: f?.providers.find((x) => x.id === s.provider())?.label ?? s.provider()!, clear: () => owner.setProvider(null) },
      s.model() && { key: 'model', label: f?.models.find((x) => x.id === s.model())?.label ?? s.model()!, clear: () => owner.setModel(null) },
      s.project() && { key: 'project', label: f?.projects.find((x) => x.dir === s.project())?.label ?? s.project()!, clear: () => owner.setProject(null) },
    ].filter((x): x is { key: string; label: string; clear: () => void } => Boolean(x));
  });

  async function refreshQuota() {
    const op = lane.lane();
    if (!op?.current() || !pageActive() || refreshDisabled()) return;
    await owner.refreshQuota();
  }
  const isMagpieBusy = (target: MagpieRefreshTarget | null): boolean => {
    if (!target) return false;
    const active = s.usage().refreshingItems, card = magpieRefreshKey({ sourceId: target.sourceId, provider: target.provider, user: '' });
    return Boolean(active[magpieRefreshKey(target)] || active[card] || (!target.user && Object.keys(active).some((k) => k.startsWith(`${target.sourceId}\0${target.provider}\0`))));
  };
  async function refreshMagpieItem(target: MagpieRefreshTarget) {
    const op = lane.lane();
    if (!op?.current() || !lane.current() || !pageActive() || isMagpieBusy(target)) return;
    await owner.refreshMagpieItem(target);
  }

  const openUsageSettings = () => props.onOpen({ page: 'usage', directory: props.directory }), navActionClass = () => isDesktop() ? 'size-7 rounded-md items-center justify-center hover:bg-accent active:bg-accent' : navigationIconActionClass(props.registerHeader ? 'navigation' : 'sheet');
  const headerAction = (root: boolean, opts: { testID: string; label: string; disabled?: boolean; onPress: () => void; icon: JSX.Element }) =>
    root ? <OuterHeaderAction testID={opts.testID} accessibilityLabel={opts.label} disabled={opts.disabled} onPress={opts.onPress}>{opts.icon}</OuterHeaderAction>
      : <Button testID={opts.testID} accessibilityLabel={opts.label} class={opts.disabled !== undefined ? `${navActionClass()} disabled:opacity-40` : navActionClass()} disabled={opts.disabled} onPress={opts.onPress}>{opts.icon}</Button>;
  const renderActions = (root: boolean) => <>
    <If when={s.segment() === 'limits'}>{headerAction(root, { testID: 'usage-insights-refresh', label: t('usageInsights.actions.refresh'), disabled: refreshDisabled(), onPress: refreshQuota, icon: <View class={quotaRefreshing() && pageActive() && !reduceMotion() ? 'animate-spin' : undefined}><Icon name={quotaRefreshing() ? 'loader-4' : 'refresh'} size={18} /></View> })}</If>
    {headerAction(root, { testID: 'usage-insights-filters', label: t('usageInsights.filters.title'), onPress: () => setUi('filtersOpen', true), icon: <View><Icon name="equalizer-2" size={18} /><If when={Boolean(s.provider() || s.model() || s.project())}><View accessible={false} style={{ position: 'absolute', top: -2, right: -3, width: 7, height: 7, borderRadius: 3.5, backgroundColor: u().accent }} /></If></View> })}
    {headerAction(root, { testID: 'usage-insights-settings', label: t('usageInsights.actions.settings'), onPress: openUsageSettings, icon: <Icon name="settings-3" size={18} /> })}
  </>;
  const segmentBar = (pane?: UsageInsightsSegment) => {
    const visible = () => !pane || s.segment() === pane;
    return <View accessibilityElementsHidden={!visible()} style={{ width: '100%', maxWidth: 1180, alignSelf: 'center', transform: androidUsage ? undefined : [{ translateY: isRootTab() ? -mobileTabHeader.expandedShift * headerMotion().progress : 0 }] }}>
        <View onLayout={(e) => setUi('segTrackWidth', e.bounds.size.width)} class="flex-row" style={{ position: 'relative', height: 38, borderRadius: 19, padding: 3, backgroundColor: hasIos26Glass ? 'transparent' : androidUsage && androidGlass() ? androidGlassSelectionFill(u().bg, u().l1, colorScheme() === 'dark' ? 5 : 6) : u().segBg, ...(hasIos26Glass ? { glassEffect: 'regular' as const } : androidGlassFinish()) }}>
          <If when={segThumbWidth() > 0}><View testID={visible() ? 'usage-insights-tab-thumb' : undefined} accessible={false} style={{ position: 'absolute', left: 3, top: 3, width: segThumbWidth(), height: 32, borderRadius: 16, backgroundColor: u().segThumb, borderWidth: 0.5, borderColor: u().segThumbBd, ...iosShadow(u().segThumbShadow), transform: [{ translateX: thumbTranslateX() }], pointerEvents: 'none' }} /></If>
          <Each of={SEGMENTS} key={seg => seg}>{(seg) => {
            const active = computed(() => s.segment() === seg()), highlighted = computed(() => ui.visualSegment() === seg()), fallback = computed(() => segThumbWidth() <= 0 && active());
            return <Button testID={visible() ? `usage-insights-tab-${seg()}` : undefined} class="flex-1 flex-row items-center justify-center" style={{ height: 32, borderRadius: 16, gap: 5, backgroundColor: fallback() ? u().segThumb : 'transparent', borderWidth: fallback() ? 0.5 : 0, borderColor: fallback() ? u().segThumbBd : 'transparent', ...iosShadow(fallback() ? u().segThumbShadow : undefined) }} accessibilityState={{ selected: active() }} onPress={() => selectSegment(seg())}>
              <Text style={txt(14, highlighted() ? u().l1 : u().l2, { fontWeight: highlighted() ? '600' : '500' })}>{t(seg() === 'overview' ? 'usageInsights.tabs.overview' : 'usageInsights.tabs.limits')}</Text>
              <If when={seg() === 'limits' && s.hasUnreadLowQuota()}><View testID={visible() ? 'usage-insights-unread-quota' : undefined} accessible={false} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: u().warn }} /></If>
            </Button>;
          }}</Each>
        </View>
    </View>;
  };
  const tabPane = (tab: UsageInsightsSegment, testID: string, gap: () => number, onScrollY: (y: number) => void, children: JSX.Element) => (
    <View style={{ width: ui.pagerWidth() > 0 ? ui.pagerWidth() : undefined, flex: ui.pagerWidth() > 0 ? undefined : 1, height: '100%' }}>
      <Scroll testID={testID} scrollbar={androidUsage ? false : undefined} scrollbarInset={{ top: topChromeHeight(), bottom: isRootTab() ? (props.bottomInset ?? 0) : 0 }} scrollsToTop={props.active !== false && s.segment() === tab} class="flex-1" onScroll={(e) => { onScrollY(Math.max(0, e.offset.y)); syncHeaderCollapse(); }} scrollEventThrottle={16} contentStyle={scrollPadding()} onScrollDragEnd={isDesktop() ? undefined : pullRefresh.onScrollDragEnd}>
        {androidUsage ? segmentBar(tab) : null}
        <View style={{ width: '100%', maxWidth: 1180, alignSelf: 'center', gap: gap(), ...entranceStyle() }}>{children}</View>
      </Scroll>
    </View>
  );

  return <View class="flex-1" style={{ backgroundColor: u().bg }}>
    <If when={isRootTab()} else={<SettingsPageActions register={props.registerHeader}><View class="flex-row items-center gap-2">{renderActions(false)}</View></SettingsPageActions>}>
      <OuterHeader title={t('usageInsights.title')} titleSize={androidUsage ? 28 : undefined} collapse={headerCollapse} topInset={props.topInset} fadeColor={u().bg} solidSafeTop={androidUsage && !androidHeaderBlur()} scrollTargets={s.segment() === 'overview' ? 'usage-insights-scroll' : 'usage-insights-limits-scroll'} scrollRevision={`${s.segment()}:${Math.round(ui.pagerWidth())}:${ui.pagerSettleSeq()}`} edgeExtraHeight={segTopPadding() + 38}>{renderActions(true)}</OuterHeader>
    </If>

    <UsageFilterSheet open={ui.filtersOpen} onClose={() => setUi('filtersOpen', false)} currency={s.currency} onCurrency={setUsageDisplayCurrency} providers={() => s.analytics()?.availableFilters.providers ?? []} provider={s.provider} onProvider={(p) => owner.setProvider(p)} projects={() => s.analytics()?.availableFilters.projects ?? []} project={s.project} onProject={(p) => owner.setProject(p)} />

    <If when={!androidUsage}><View style={{ zIndex: 2, paddingTop: segTopPadding(), paddingBottom: segBottomPadding(), paddingHorizontal: wide() ? 26 : 14, pointerEvents: 'box-none' }}>
      <If when={!(isRootTab() && hasNativeOuterHeaderEdge())}><View accessible={false} style={{ position: 'absolute', top: isRootTab() ? -16 : 0, left: 0, right: 0, bottom: -10, opacity: headerMotion().progress, backgroundImage: `linear-gradient(to bottom, ${u().bg}f0 0%, ${u().bg}d9 68%, ${u().bg}00 100%)`, pointerEvents: 'none' }} /></If>
      {segmentBar()}
    </View></If>

    <Scroll testID="usage-insights-pager" ref={(node) => { pagerScroll = node; }} horizontal pagingEnabled bounces={isRootTab()} scrollbar={false} scrollsToTop={false} contentOffset={{ x: usageSegmentOffsetX(initialSeg, initialWindowWidth), y: 0 }} scrollValue={pagerScrollX} scrollEventThrottle={16} class="flex-1" style={{ marginTop: -topChromeHeight() }}
      onLayout={(e) => { if (e.bounds.size.height > 0) setUi('pagerHeight', e.bounds.size.height); const w = e.bounds.size.width; if (w <= 0 || w === ui.pagerWidth()) return; setUi('pagerWidth', w); const x = usageSegmentOffsetX(s.segment(), w); pagerScroll?.scrollTo({ x, animated: false }); snapPager(x); }}
      onScrollDragStart={() => { programmaticTarget = null; }}
      onScroll={(e) => { lastPagerX = e.offset.x; syncHeaderCollapse(lastPagerX); if (programmaticTarget === null && ui.pagerWidth() > 0) setUi('visualSegment', resolveUsageSegmentFromOffset(lastPagerX, ui.pagerWidth())); }}
      onScrollEnd={(e) => { lastPagerX = e.offset.x; programmaticTarget = null; syncHeaderCollapse(lastPagerX); setUi('pagerSettleSeq', ui.pagerSettleSeq() + 1); if (ui.pagerWidth() <= 0) return; const settled = resolveUsageSegmentFromOffset(lastPagerX, ui.pagerWidth()); setUi('visualSegment', settled); if (settled !== s.segment()) { chatPressFeedback(); owner.setSegment(settled); } }}>
      <View class="flex-row" style={{ height: ui.pagerHeight() > 0 ? ui.pagerHeight() : '100%' }}>
        {tabPane('overview', 'usage-insights-scroll', () => (wide() ? 16 : 12), (y) => { overviewScrollY = y; }, <>
          <If when={activeFilters().length > 0}>
            <Scroll horizontal bounces={false} scrollbar={false} scrollsToTop={false}><View class="flex-row items-center" style={{ gap: 6, paddingHorizontal: 2 }}>
              <Each of={activeFilters()} key={c => c.key}>{(chip) => <Button testID={`usage-insights-active-filter-${chip().key}`} class="flex-row items-center" style={{ height: 28, paddingLeft: 11, paddingRight: 8, borderRadius: 999, backgroundColor: u().accentBg, gap: 4 }} onPress={() => chip().clear()}><Text style={txt(12.5, u().accentText, { fontWeight: '600', maxWidth: 180, ...ONE_LINE })}>{chip().label}</Text><Icon name="close" size={13} color={u().accentText} /></Button>}</Each>
            </View></Scroll>
          </If>
          <If when={s.analyticsError()}>
            <View class="flex-row items-center justify-between" style={{ paddingVertical: 10, paddingHorizontal: 14, borderRadius: 12, backgroundColor: u().critBg, gap: 12 }}>
              <Text style={txt(12, u().crit, { flex: 1 })}>{t('usageInsights.error.analyticsFailed')}</Text>
              <Button class={isDesktop() ? 'items-center justify-center hover:bg-accent' : 'items-center justify-center'} style={{ height: 26, paddingHorizontal: 10, borderRadius: 7, backgroundColor: u().fill2 }} onPress={() => { void owner.fetchAnalytics(true); }}><Text style={txt(12, u().l1, { fontWeight: '600' })}>{t('usageInsights.actions.retry')}</Text></Button>
            </View>
          </If>
          <If when={s.analyticsLoading() && !s.analytics()}><SettingsSheetLoading active={pageActive() && s.segment() === 'overview'} /></If>
          <If when={s.analytics()?.meta.emptyReason === 'no_opencode_db'}><EmptyStateCard icon="database-2" title={t('usageInsights.empty.noDbTitle')} description={t('usageInsights.empty.noDbDescription')} radius={28} /></If>

          <If when={!!s.analytics() && s.analytics()!.meta.emptyReason !== 'no_opencode_db'}>
            <View testID="usage-insights-hero" style={{ ...cardSurface(28), backgroundImage: u().heroWash, paddingTop: 18, paddingHorizontal: 18, paddingBottom: 14, gap: 14 }}>
              <View class="flex-row items-center justify-between" style={{ gap: 8 }}>
                <Text style={txt(13.5, u().l2, { flexShrink: 1, fontWeight: '600', ...ONE_LINE })}>{selectedBucket() ? selectedBucket()!.label : t('usageInsights.cards.spendAndTokens')}</Text>
                <PillGroup items={RANGES} value={() => s.range() as (typeof RANGES)[number]} label={rangeLabel} testID={(r) => `usage-insights-range-${r}`} onChange={(r) => { owner.setRange(r); triggerEntrance(); }} />
              </View>
              <View style={{ gap: 7 }}>
                <View class="flex-row items-end justify-between" style={{ gap: 8 }}>
                  <Text testID="usage-insights-hero-spend" style={{ flex: 1, minWidth: 0, fontSize: usageFontSize(wide() ? 46 : 40), fontWeight: '700', letterSpacing: androidUsage ? 0 : -1.2, lineHeight: usageFontSize(wide() ? 50 : 44), color: u().l1, fontVariant: ['tabular-nums'] }}>{formatCost(tokenStats().costUsd)}</Text>
                  <If when={!!selectedBucket()}><Button style={{ paddingBottom: 7, flexShrink: 0 }} onPress={() => setUi('selectedBucketTs', null)}><Text style={txt(12.5, u().accentText, { fontWeight: '600' })}>{t('usageInsights.actions.showTotal')}</Text></Button></If>
                </View>
                <View class="flex-row flex-wrap items-center" style={{ gap: 8 }}>
                  <Text style={txt(13.5, u().l2, { fontWeight: '500', ...TABULAR })}>{formatInsightsCompact(tokenStats().totalTokens)} {t('usageInsights.units.tokens')}</Text>
                  <If when={!selectedBucket() && formatInsightsDelta(s.analytics()?.previousPeriod?.costDeltaPct)}>{(delta) => {
                    // More spend than the previous period reads as a caution, less as good news.
                    const rising = () => (s.analytics()?.previousPeriod?.costDeltaPct ?? 0) > 0, fg = () => (rising() ? u().warn : u().good);
                    return pillTag(rising() ? u().warnBg : u().goodBg, <><Icon name={rising() ? 'arrow-right-up' : 'arrow-right-down'} size={12} color={fg()} /><Text style={txt(12, fg(), { fontWeight: '600', ...TABULAR })}>{delta()} {t('usageInsights.delta.vsPreviousShort')}</Text></>, { height: 22, paddingHorizontal: 8, gap: 3 });
                  }}</If>
                </View>
              </View>
              <If when={ribbon().length > 0}><View class="flex-row" style={{ height: 7, gap: 2.5 }}><Each of={ribbon()} key={i => i.key}>{(item) => <View style={{ flexGrow: Math.max(2, Math.round(item().share * 100)), flexBasis: 0, height: 7, borderRadius: 99, backgroundImage: linear(item().gradient, '90deg') }} />}</Each></View></If>
              <SpendBarPlot buckets={() => s.analytics()?.buckets ?? []} series={chartSeries} selectedTs={ui.selectedBucketTs} onSelect={(ts) => setUi('selectedBucketTs', ts)} formatAxis={formatAxis} reveal={ui.entranceProgress} />
              <View class="flex-row items-center justify-between" style={{ borderTopWidth: 0.5, borderTopColor: u().sep, paddingTop: 12, gap: 8 }}>
                <View class="flex-row items-center flex-1 min-w-0" style={{ gap: 12 }}>
                  <Each of={ribbon().slice(0, 3)} key={i => i.key}>{(item) => <View class="flex-row items-center" style={{ gap: 5, flexShrink: 1, minWidth: 0 }}><View style={{ width: 8, height: 8, borderRadius: 4, backgroundImage: linear(item().gradient, '135deg') }} /><Text style={txt(12, u().l2, { fontWeight: '500', maxWidth: 96, ...ONE_LINE })}>{item().label}</Text></View>}</Each>
                </View>
                <Button testID="usage-insights-token-details" class="flex-row items-center" style={{ gap: 2, flexShrink: 0 }} accessibilityState={{ expanded: ui.tokenDetailsOpen() }} onPress={() => setUi('tokenDetailsOpen', !ui.tokenDetailsOpen())}>
                  <Text style={txt(12.5, u().accentText, { fontWeight: '600' })}>{t(ui.tokenDetailsOpen() ? 'usageInsights.tokens.hideDetails' : 'usageInsights.tokens.details')}</Text>
                  <Icon name={ui.tokenDetailsOpen() ? 'arrow-up-s' : 'arrow-down-s'} size={14} color={u().accentText} />
                </Button>
              </View>
              <If when={ui.tokenDetailsOpen()}>
                <View class="flex-row" style={{ padding: 12, borderRadius: 16, backgroundColor: u().fill, gap: 8 }}>
                  <Each of={[['input', t('usageInsights.tokens.input'), formatInsightsCompact(tokenStats().inputTokens), false], ['output', t('usageInsights.tokens.output'), formatInsightsCompact(tokenStats().outputTokens), false], ['reasoning', t('usageInsights.tokens.reasoning'), formatInsightsCompact(tokenStats().reasoningTokens), false], ['cache', t('usageInsights.tokens.cacheHit'), `${(tokenStats().cacheHitRate * 100).toFixed(1)}%`, true]] as const} key={i => i[0]}>{(item) =>
                    <View class="flex-1 min-w-0" style={{ gap: 2 }}><Text style={txt(11, u().l2, ONE_LINE)}>{item()[1]}</Text><Text style={txt(14.5, item()[3] ? u().good : u().l1, { fontWeight: '700', ...TABULAR, ...ONE_LINE })}>{item()[2]}</Text></View>
                  }</Each>
                </View>
              </If>
            </View>

            <View testID="usage-insights-heatmap" style={{ ...cardSurface(28), backgroundImage: u().heatWash, paddingTop: 16, paddingHorizontal: 16, paddingBottom: 14 }}>
              <YearHeatmap cells={() => s.analytics()?.heatmap ?? []} activeDays={() => s.analytics()?.summary.activeDays ?? 0} streak={() => s.analytics()?.summary.currentStreakDays ?? 0} formatCost={formatCost} />
            </View>

            <View testID="usage-insights-breakdown" style={{ ...cardSurface(28), paddingTop: 16, paddingHorizontal: 16, paddingBottom: 6, gap: 6 }}>
              <View class="flex-row items-center justify-between" style={{ gap: 8, marginBottom: 2 }}>
                <Text style={txt(16, u().l1, { flexShrink: 1, fontWeight: '700', ...ONE_LINE })}>{t('usageInsights.cards.breakdown')}</Text>
                <PillGroup items={BREAKDOWN_KEYS} value={breakdownDimension} label={(k) => t(GROUP_KEYS[k])} testID={(k) => `usage-insights-breakdown-${k}`} onChange={(k) => owner.setGroupBy(k)} />
              </View>
              <If when={breakdownRows().length > 0} else={<Text style={txt(12, u().l3, { paddingVertical: 28, textAlign: 'center' })}>{t('usageInsights.empty.noRangeData')}</Text>}>
                <View>
                  <Each of={breakdownRows()} key={r => r.key}>{(row, index) => {
                    const grad = () => gradientForRow(row());
                    return <Button class="flex-row items-center" disabled={row().disabled} accessibilityState={{ selected: row().selected }} style={{ paddingVertical: 11, gap: 12, borderTopWidth: index() === 0 ? 0 : 0.5, borderTopColor: u().sep, opacity: breakdownRows().some((r) => r.selected) && !row().selected ? 0.4 : 1 }} onPress={() => row().onPress()}>
                      <If when={row().providerId} else={<View class="items-center justify-center" style={{ width: 36, height: 36, borderRadius: 11, flexShrink: 0, backgroundImage: linear(grad(), '145deg') }}><Icon name="folder-3" size={16} color="#ffffff" /></View>}>{(pid) => <UsageBrandTile providerID={pid()} size={36} dark={isDark()} ink={u().l1} border={u().cardBd} />}</If>
                      <View class="flex-1 min-w-0" style={{ gap: 6 }}>
                        <View class="flex-row items-center justify-between" style={{ gap: 8 }}><Text style={txt(15, u().l1, { flexShrink: 1, fontWeight: '600', ...ONE_LINE })}>{row().label}</Text><Text style={txt(15, u().l1, { flexShrink: 0, fontWeight: '700', ...TABULAR })}>{formatCost(row().costUsd)}</Text></View>
                        <View class="flex-row items-center" style={{ gap: 10 }}><View style={{ flex: 1, height: 5, borderRadius: 99, backgroundColor: u().fill2, overflow: 'hidden' }}><View style={{ height: '100%', width: `${Math.max(4, Math.round(row().share * 100 * ui.entranceProgress()))}%`, borderRadius: 99, backgroundImage: linear(grad(), '90deg') }} /></View><Text style={txt(11.5, u().l2, { flexShrink: 0, ...TABULAR })}>{formatInsightsShare(row().share)} · {formatInsightsCompact(row().tokens)}</Text></View>
                      </View>
                      <Icon name={row().selected ? 'close-circle' : 'arrow-right-s'} size={16} color={row().selected ? u().accentText : u().l3} />
                    </Button>;
                  }}</Each>
                </View>
              </If>
            </View>
          </If>
        </>)}

        {tabPane('limits', 'usage-insights-limits-scroll', () => (wide() ? 14 : 10), (y) => { limitsScrollY = y; }, <>
          <View class="flex-row items-center justify-between" style={{ gap: 8 }}>
            <Scroll horizontal bounces={false} scrollbar={false} scrollsToTop={false} style={{ flexShrink: 1 }}>
              <View class="flex-row items-center" style={{ gap: 6 }}>
                <If when={wide()}>
                  {pillTag(u().fill, <><Icon name="dashboard-3" size={13} color={u().l2} /><Text style={txt(12, u().l2)}>{t('usageInsights.limits.connectedCount', { count: s.quotaCards().length })}</Text></>, { height: 28, paddingHorizontal: 10, gap: 6 })}
                  <If when={lowQuotaCount() > 0}>{pillTag(u().warnBg, <><View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: u().warn }} /><Text style={txt(12, u().warn)}>{t('usageInsights.limits.lowBanner', { count: lowQuotaCount() })}</Text></>, { height: 28, paddingHorizontal: 10, gap: 6 })}</If>
                </If>
                <PillGroup items={limitFilters().map((f) => f.id)} value={s.limitsFilter} label={(id) => limitFilters().find((f) => f.id === id)?.label ?? id} onChange={(id) => owner.setLimitsFilter(id)} compact height={wide() ? 24 : 26} px={wide() ? 9 : 8} trackBg="fill" badge={(id) => (!wide() ? { count: limitFilters().find((f) => f.id === id)?.count ?? 0, warn: id === 'low' } : null)} />
              </View>
            </Scroll>
            <PillGroup containerTestID="usage-insights-limits-mode" items={LIMIT_MODES} value={s.limitsDisplayMode} label={(m) => t(m === 'remaining' ? 'usageInsights.limits.modeRemaining' : 'usageInsights.limits.modeUsed')} onChange={(m) => owner.setLimitsDisplayMode(m)} compact height={wide() ? 24 : 26} px={wide() ? 9 : 8} inactiveWeight="400" />
          </View>

          <If when={quotaRefreshing() && s.quotaCards().length === 0}><SettingsSheetLoading active={pageActive() && s.segment() === 'limits'} /></If>
          <If when={!quotaRefreshing() && s.quotaCards().length === 0}>
            <EmptyStateCard icon="pulse" title={t('usageInsights.limits.emptyTitle')} description={t('usageInsights.limits.emptyDescription')} radius={wide() ? 16 : 26} action={<Button class="flex-row items-center justify-center" style={{ marginTop: 6, height: 30, paddingHorizontal: 12, borderRadius: 999, backgroundColor: u().accentBg, gap: 6 }} onPress={openUsageSettings}><Icon name="settings-3" size={14} color={u().accentText} /><Text style={txt(12, u().accentText, { fontWeight: '600' })}>{t('usageInsights.actions.configureProviders')}</Text></Button>} />
          </If>
          <If when={s.quotaCards().length > 0 && visibleQuotaCards().length === 0}><View class="items-center justify-center" style={{ ...cardSurface(wide() ? 16 : 26), paddingVertical: 40, paddingHorizontal: 24 }}><Text style={txt(12, u().l2)}>{t('usageInsights.limits.filterEmpty')}</Text></View></If>

          {/* Quota cards follow the saved header usage order. */}
          <View class="flex-row flex-wrap justify-between items-start" style={{ rowGap: wide() ? 12 : 10 }}>
            <Each of={visibleQuotaCards()} key={c => c.id}>{(card) => <QuotaLimitCard card={card} expanded={() => expandedProviders.has(card().id)} onToggleExpanded={() => expandedProviders.toggle(card().id)} mode={s.limitsDisplayMode} now={() => s.usage().now} wide={wide} reveal={ui.entranceProgress} isBusy={isMagpieBusy} canRun={lane.current} canSpin={() => pageActive() && s.segment() === 'limits' && !reduceMotion()} onRefresh={(target) => { void refreshMagpieItem(target); }} />}</Each>
          </View>
          <View class="flex-row items-start" style={{ paddingVertical: 2, paddingHorizontal: 4, gap: 8 }}><View style={{ marginTop: 2 }}><Icon name="information" size={13} color={u().l3} /></View><Text style={txt(wide() ? 11.5 : 11, u().l3, { flex: 1, lineHeight: usageFontSize(17) })}>{t('usageInsights.limits.footnoteMarker')}</Text></View>
        </>)}
      </View>
    </Scroll>
  </View>;
}
