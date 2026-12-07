import { cleanup, colorScheme, computed, effect, lifecycle, locale, platform, reduceMotion, Scroll, signal, Text, token, untracked, View, type ScrollRef } from 'nsh';
import { Button, Progress } from 'nsh/base';
import { language, t } from './i18n';
import { nativeAppearance, nativeTimeFormat } from './appearance';
import { Icon } from './Icon';
import { HeaderProviderLogo } from './chat-header-provider-logo';
import { formatTimeForLocale } from '../ui/src/lib/time-format-core';
import type { UsageAnalyticsRange } from '../ui/src/types/usageAnalytics';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import {
  SettingsConfirmButton,
  SettingsGroup,
  SettingsPageActions,
  SettingsRow,
  SettingsSelect,
  SettingsSheetLoading,
  settingsAction,
  settingsPageContent,
  settingsPageLifetime,
  settingsPullToRefresh,
} from './settings-controls';
import { createUsageQuotaHelpers } from './settings-usage-quota';
import { usageSemanticPalette, type UsagePalette } from './settings-usage-palette';
import { usageValueLabel } from './settings-usage-core';
import {
  clampUsagePercent,
  createUsageInsightsController,
  formatInsightsCompact,
  formatInsightsCurrency,
  formatInsightsDelta,
  formatInsightsShare,
  rankQuotaProviders,
  type NshRankedProviderCard,
  type NshRankedWindow,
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

function alphaHex(color: string, alpha: number): string {
  const trimmed = color.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
    const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255).toString(16).padStart(2, '0');
    return `${trimmed}${a}`;
  }
  return trimmed;
}

function resolvePaletteTone(value: string | undefined, fallbackToken: 'primary' | 'destructive' = 'primary'): string {
  return value ?? String(token(fallbackToken));
}

function resolveToneColor(remainingPercent: number | null, palette: UsagePalette): string {
  if (remainingPercent === null) return String(token('primary'));
  if (remainingPercent <= 15) return resolvePaletteTone(palette.critical, 'destructive');
  if (remainingPercent <= 35) return resolvePaletteTone(palette.warning, 'primary');
  return resolvePaletteTone(palette.safe, 'primary');
}

function DualTrackNativeMeter(props: {
  windowEntry: NshRankedWindow;
  mode: 'remaining' | 'usage';
  now: number;
  palette: UsagePalette;
  reveal: () => number;
}) {
  const win = () => props.windowEntry.window;
  const shownPercent = computed(() => {
    const rem = props.windowEntry.remainingPercent;
    const used = props.windowEntry.usedPercent;
    return props.mode === 'remaining'
      ? (rem ?? (used !== null ? 100 - used : null))
      : (used ?? (rem !== null ? 100 - rem : null));
  });
  const animatedPercent = computed(() => {
    const value = shownPercent();
    if (value === null) return null;
    return Math.round(value * props.reveal());
  });
  const barColor = computed(() => resolveToneColor(props.windowEntry.remainingPercent, props.palette));
  const pace = computed(() => {
    props.now;
    const w = win();
    if (w.disablePace) return null;
    return quotaHelpers.calculatePace(props.windowEntry.usedPercent, w.resetAt ?? null, w.windowSeconds ?? null, props.windowEntry.key);
  });
  const resetText = computed(() => {
    props.now;
    const w = win();
    if (w.resetAt) {
      const secs = Math.max(0, Math.round((w.resetAt - props.now) / 1000));
      return secs > 0
        ? t('usageInsights.limits.resetsIn', { time: quotaHelpers.formatRemainingTime(secs) })
        : t('usageInsights.limits.resettingSoon');
    }
    if (typeof w.resetAfterSeconds === 'number' && w.resetAfterSeconds > 0) {
      return t('usageInsights.limits.resetsIn', { time: quotaHelpers.formatRemainingTime(w.resetAfterSeconds) });
    }
    return quotaHelpers.formatQuotaResetLabel(w.resetAt ?? null, w.resetAfterFormatted ?? w.resetAtFormatted, nativeTimeFormat() ?? 'auto');
  });
  const resetClock = computed(() => {
    const w = win();
    if (!w.resetAt) return '';
    return quotaHelpers.formatQuotaResetLabel(w.resetAt, w.resetAtFormatted, nativeTimeFormat() ?? 'auto');
  });
  const label = () => quotaHelpers.formatWindowLabel(props.windowEntry.label);
  const paceText = computed(() => {
    const p = pace();
    if (!p) return '';
    if (p.status === 'exhausted') return t('usageInsights.pace.exhausted');
    if (p.status === 'too-fast') return t('usageInsights.pace.fast');
    if (p.status === 'slightly-fast') return t('usageInsights.pace.elevated');
    return t('usageInsights.pace.onTrack');
  });
  const paceColor = computed(() => {
    const p = pace();
    if (!p) return resolvePaletteTone(props.palette.safe, 'primary');
    if (p.status === 'exhausted' || p.status === 'too-fast') return resolvePaletteTone(props.palette.critical, 'destructive');
    if (p.status === 'slightly-fast') return resolvePaletteTone(props.palette.warning, 'primary');
    return resolvePaletteTone(props.palette.safe, 'primary');
  });

  return <View class="gap-1.5">
    <View class="flex-row items-center justify-between gap-2">
      <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
        <Text class="text-xs font-medium text-foreground truncate">{label()}</Text>
        <If when={!!paceText()}>
          <View class="rounded-full px-1.5 py-0.5" style={{ backgroundColor: alphaHex(paceColor(), 0.14) }}>
            <Text class="text-[10px] font-medium" style={{ color: paceColor() }}>{paceText()}</Text>
          </View>
        </If>
      </View>
      <Text class="text-xs font-semibold text-foreground" style={{ fontVariant: ['tabular-nums'] }}>
        {usageValueLabel(win(), props.mode)}
      </Text>
    </View>

    <If when={animatedPercent() !== null}>
      <Progress
        value={animatedPercent()!}
        accessibilityLabel={label()}
        trackClass="h-2 rounded-full bg-border"
        indicatorClass="h-full rounded-full"
        indicatorStyle={{ backgroundColor: barColor() }}
      />
    </If>

    <If when={!!pace()}>
      <Progress
        value={Math.round((pace()!.elapsedRatio ?? 0) * 100 * props.reveal())}
        accessibilityLabel={t('usageInsights.limits.elapsedCycleHint')}
        trackClass="h-0.5 rounded-full bg-border"
        indicatorClass="h-full rounded-full"
        indicatorStyle={{ backgroundColor: String(token('muted-foreground')) }}
      />
    </If>

    <If when={!!resetText()}>
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-[11px] text-muted-foreground truncate">{resetText()}</Text>
        <If when={!!resetClock()}>
          <Text class="text-[11px] text-muted-foreground truncate">{resetClock()}</Text>
        </If>
      </View>
    </If>
  </View>;
}

function NativeBarChart(props: {
  buckets: () => Array<{ ts: number; label: string; value: number }>;
  reveal: () => number;
  barColor: () => string;
  emptyLabel: string;
}) {
  const maxVal = computed(() => {
    let max = 0;
    for (const b of props.buckets()) {
      if (b.value > max) max = b.value;
    }
    return max;
  });
  const visibleBuckets = computed(() => {
    const all = props.buckets();
    return all.length > 24 ? all.slice(all.length - 24) : all;
  });
  const labelStep = computed(() => {
    const count = visibleBuckets().length;
    return count > 16 ? Math.ceil(count / 5) : count > 8 ? 2 : 1;
  });

  return <If
    when={visibleBuckets().length > 0 && maxVal() > 0}
    else={
      <View class="h-28 items-center justify-center rounded-xl border border-border bg-background/40">
        <Text class="text-xs text-muted-foreground">{props.emptyLabel}</Text>
      </View>
    }
  >
    <View class="gap-1.5">
      <View class="h-28 flex-row items-end gap-1 pt-2">
        <Each of={visibleBuckets()} key={item => item.ts}>{(item) => {
          const height = computed(() => {
            const max = maxVal();
            const val = item().value;
            if (max <= 0 || val <= 0) return 2;
            return Math.max(4, Math.round((val / max) * 96 * props.reveal()));
          });
          return <View class="flex-1 h-full justify-end items-center">
            <View
              class="w-full rounded-t"
              style={{ height: height(), backgroundColor: props.barColor(), opacity: item().value > 0 ? 0.92 : 0.16 }}
            />
          </View>;
        }}</Each>
      </View>
      <View class="flex-row items-center justify-between">
        <Each of={visibleBuckets()} key={item => item.ts}>{(item, idx) => {
          const show = computed(() => {
            const i = idx();
            const len = visibleBuckets().length;
            return i === 0 || i === len - 1 || i % labelStep() === 0;
          });
          return <Text class="flex-1 text-center text-[10px] text-muted-foreground truncate">
            {show() ? item().label : ''}
          </Text>;
        }}</Each>
      </View>
    </View>
  </If>;
}

/** Standalone mobile Usage & Limits insights page in NSH (iOS-native, Android zero-blur safe). */
export function UsageInsightsPage(props: SettingsCallbacks & SettingsRoute & { directory?: string; active?: boolean }) {
  const isDesktop = () => platform?.desktop === true;
  const cardSurface = () => isDesktop() ? 'rounded-xl border border-border bg-card p-3' : 'rounded-2xl border border-border bg-card p-4';
  const emptyCardSurface = () => isDesktop() ? 'rounded-xl border border-border bg-card p-3' : 'rounded-2xl border border-border bg-card p-6';
  const lifetime = settingsPageLifetime(() => props.active !== false && lifecycle() === 'active');
  const initialOp = lifetime.operation();

  const owner = createUsageInsightsController({
    send: initialOp?.request ?? (async () => { throw new Error('Runtime changed'); }),
    current: initialOp?.current ?? (() => false),
    directory: props.directory,
    changed: (next) => state.set(next),
  });
  const state = signal<UsageInsightsState>(owner.state());
  const spendMetric = signal<'cost' | 'tokens'>('cost');
  const expandedProviders = signal<Record<string, boolean>>({});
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

  const palette = computed(() => usageSemanticPalette(nativeAppearance.current(), colorScheme()));
  const rankedCards = computed(() => rankQuotaProviders(state().usage.results));
  const lowQuotaCount = computed(() => rankedCards().filter((card) => card.hasLowQuota).length);
  const magpieCount = computed(() => rankedCards().filter((card) => card.isMagpie).length);

  const visibleQuotaCards = computed<NshRankedProviderCard[]>(() => {
    const f = state().limitsFilter;
    if (f === 'low') return rankedCards().filter((c) => c.hasLowQuota);
    if (f === 'magpie') return rankedCards().filter((c) => c.isMagpie);
    return rankedCards();
  });

  const spendChartBuckets = computed(() => {
    const analytics = state().analytics;
    if (!analytics) return [];
    const mode = spendMetric();
    return analytics.buckets.map((b) => ({
      ts: b.ts,
      label: b.label,
      value: mode === 'cost' ? b.totalCostUsd : b.totalTokens,
    }));
  });

  // Compact 18-week (126-day) heatmap grid for phone screens
  const compactHeatmapWeeks = computed(() => {
    const all = state().analytics?.heatmap ?? [];
    const slice = all.length > 126 ? all.slice(all.length - 126) : all;
    const weeks: Array<typeof slice> = [];
    for (let i = 0; i < slice.length; i += 7) {
      weeks.push(slice.slice(i, i + 7));
    }
    return weeks;
  });

  const heatmapColor = (level: 0 | 1 | 2 | 3 | 4) => {
    const primary = String(token('primary'));
    if (level === 0) return String(token('border'));
    if (level === 1) return alphaHex(primary, 0.28);
    if (level === 2) return alphaHex(primary, 0.5);
    if (level === 3) return alphaHex(primary, 0.76);
    return primary;
  };

  const hasFilters = computed(() => Boolean(state().provider || state().model || state().project));
  const segments: readonly UsageInsightsSegment[] = ['overview', 'limits'];
  const ranges: readonly UsageAnalyticsRange[] = ['24h', '7d', '30d', '90d'];

  const rangeLabel = (r: UsageAnalyticsRange) => {
    if (r === '24h') return t('usageInsights.range.24h');
    if (r === '7d') return t('usageInsights.range.7d');
    if (r === '30d') return t('usageInsights.range.30d');
    return t('usageInsights.range.90d');
  };

  const switchSegment = (next: UsageInsightsSegment) => {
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

  const limitFilters = computed<Array<{ id: UsageLimitsFilter; label: string; count: number }>>(() => [
    { id: 'all', label: t('usageInsights.limits.filterAll'), count: rankedCards().length },
    { id: 'low', label: t('usageInsights.limits.filterLow'), count: lowQuotaCount() },
    ...(magpieCount() > 0 ? [{ id: 'magpie' as const, label: 'Magpie', count: magpieCount() }] : []),
  ]);

  return <View class="flex-1 bg-background">
    <SettingsPageActions register={props.registerHeader}>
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
    </SettingsPageActions>

    <Scroll
      testID="usage-insights-scroll"
      ref={scroll}
      class="flex-1"
      contentStyle={settingsPageContent()}
      onScrollDragEnd={settingsPullToRefresh(() => {
        triggerEntrance();
        void owner.refreshAll();
      })}
    >
      {/* iOS-native Segmented Control */}
      <View class="flex-row rounded-xl border border-border bg-card p-1 gap-1">
        <Each of={segments} key={seg => seg}>{(seg) => {
          const active = computed(() => state().segment === seg());
          const warningColor = computed(() => resolvePaletteTone(palette().warning, 'primary'));
          return <Button
            testID={`usage-insights-tab-${seg()}`}
            class="flex-1 h-9 rounded-lg flex-row items-center justify-center gap-1.5"
            style={{ backgroundColor: active() ? String(token('background')) : 'transparent' }}
            onPress={() => switchSegment(seg())}
          >
            <Text class={active() ? 'text-sm font-semibold text-foreground' : 'text-sm font-medium text-muted-foreground'}>
              {t(seg() === 'overview' ? 'usageInsights.tabs.overview' : 'usageInsights.tabs.limits')}
            </Text>
            <If when={seg() === 'limits' && lowQuotaCount() > 0}>
              <View class="rounded-full px-1.5 py-0.5" style={{ backgroundColor: alphaHex(warningColor(), 0.18) }}>
                <Text class="text-[10px] font-semibold" style={{ color: warningColor() }}>{lowQuotaCount()}</Text>
              </View>
            </If>
          </Button>;
        }}</Each>
      </View>

      {/* TAB 1: USAGE OVERVIEW */}
      <If when={state().segment === 'overview'}>
        <View class="gap-4">
          {/* Range Pills & Currency Switch */}
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row flex-1 rounded-xl border border-border bg-card p-0.5 gap-0.5">
              <Each of={ranges} key={r => r}>{(r) => {
                const selected = computed(() => state().range === r());
                return <Button
                  testID={`usage-insights-range-${r()}`}
                  class="flex-1 h-8 rounded-lg items-center justify-center"
                  style={{ backgroundColor: selected() ? String(token('background')) : 'transparent' }}
                  onPress={() => {
                    owner.setRange(r());
                    triggerEntrance();
                  }}
                >
                  <Text class={selected() ? 'text-xs font-semibold text-foreground' : 'text-xs text-muted-foreground'}>
                    {rangeLabel(r())}
                  </Text>
                </Button>;
              }}</Each>
            </View>

            <Button
              testID="usage-insights-currency"
              class="h-9 px-2.5 rounded-xl border border-border bg-card items-center justify-center"
              onPress={() => owner.setCurrency(state().currency === 'USD' ? 'CNY' : 'USD')}
            >
              <Text class="text-xs font-semibold text-foreground">
                {state().currency === 'USD' ? '$ USD' : '¥ CNY'}
              </Text>
            </Button>
          </View>

          {/* Provider / Project Filters */}
          <If when={(state().analytics?.availableFilters.providers.length ?? 0) > 1 || (state().analytics?.availableFilters.projects.length ?? 0) > 1 || hasFilters()}>
            <SettingsGroup>
              <If when={(state().analytics?.availableFilters.providers.length ?? 0) > 1 || !!state().provider}>
                <SettingsRow label={t('usageInsights.filters.provider')}>
                  <SettingsSelect
                    testID="usage-insights-filter-provider"
                    label={t('usageInsights.filters.provider')}
                    value={state().provider ?? ''}
                    items={providerFilterItems()}
                    onChange={(value) => owner.setProvider(value || null)}
                  />
                </SettingsRow>
              </If>
              <If when={(state().analytics?.availableFilters.projects.length ?? 0) > 1 || !!state().project}>
                <SettingsRow label={t('usageInsights.filters.project')} separated>
                  <SettingsSelect
                    testID="usage-insights-filter-project"
                    label={t('usageInsights.filters.project')}
                    value={state().project ?? ''}
                    items={projectFilterItems()}
                    onChange={(value) => owner.setProject(value || null)}
                  />
                </SettingsRow>
              </If>
              <If when={hasFilters()}>
                <SettingsRow label={t('usageInsights.filters.reset')} separated>
                  <Button class="px-2 py-1 rounded-lg" onPress={() => owner.resetFilters()}>
                    <Text class="text-xs font-medium text-primary">{t('usageInsights.filters.reset')}</Text>
                  </Button>
                </SettingsRow>
              </If>
            </SettingsGroup>
          </If>

          {/* Error Banner (preserves prior data) */}
          <If when={state().analyticsError}>
            <View class={isDesktop() ? 'rounded-xl border border-border bg-card p-3 flex-row items-center justify-between gap-2' : 'rounded-2xl border border-border bg-card p-3.5 flex-row items-center justify-between gap-2'}>
              <Text class="flex-1 text-xs text-destructive">{t('usageInsights.error.analyticsFailed')}</Text>
              <Button class="px-3 py-1.5 rounded-lg border border-border bg-background hover:bg-accent" onPress={() => { void owner.fetchAnalytics(true); }}>
                <Text class="text-xs font-medium text-foreground">{t('usageInsights.actions.retry')}</Text>
              </Button>
            </View>
          </If>

          <If when={state().analyticsLoading && !state().analytics}>
            <SettingsSheetLoading />
          </If>

          <If when={state().analytics?.meta.emptyReason === 'no_opencode_db'}>
            <View class={`${emptyCardSurface()} items-center gap-2`}>
              <Icon name="database-2" size={24} />
              <Text class="text-sm font-semibold text-foreground text-center">{t('usageInsights.empty.noDbTitle')}</Text>
              <Text class="text-xs text-muted-foreground text-center">{t('usageInsights.empty.noDbDescription')}</Text>
            </View>
          </If>

          <If when={!!state().analytics && state().analytics!.meta.emptyReason !== 'no_opencode_db'}>
            {/* Hero Card 1: Spend & Tokens */}
            <View class={`${cardSurface()} gap-3`}>
              <View class="flex-row items-start justify-between gap-2">
                <View class="gap-1 flex-1 min-w-0">
                  <View class="flex-row items-center gap-2">
                    <Text class="text-xs font-medium text-muted-foreground">{t('usageInsights.cards.spendAndTokens')}</Text>
                    <If when={!!formatInsightsDelta(spendMetric() === 'cost' ? state().analytics?.previousPeriod?.costDeltaPct : state().analytics?.previousPeriod?.tokensDeltaPct)}>
                      <View class="rounded-full px-1.5 py-0.5 bg-background">
                        <Text class="text-[10px] font-semibold text-muted-foreground" style={{ fontVariant: ['tabular-nums'] }}>
                          {formatInsightsDelta(spendMetric() === 'cost' ? state().analytics?.previousPeriod?.costDeltaPct : state().analytics?.previousPeriod?.tokensDeltaPct)}
                        </Text>
                      </View>
                    </If>
                  </View>
                  <Text
                    testID="usage-insights-hero-spend"
                    class="text-2xl font-bold text-foreground"
                    style={{ fontVariant: ['tabular-nums'] }}
                  >
                    {spendMetric() === 'cost'
                      ? formatInsightsCurrency(state().analytics!.summary.costUsd, state().currency)
                      : formatInsightsCompact(state().analytics!.summary.totalTokens)}
                  </Text>
                  <Text class="text-xs text-muted-foreground" style={{ fontVariant: ['tabular-nums'] }}>
                    {spendMetric() === 'cost'
                      ? `${formatInsightsCompact(state().analytics!.summary.totalTokens)} ${t('usageInsights.units.tokens')}`
                      : formatInsightsCurrency(state().analytics!.summary.costUsd, state().currency)}
                  </Text>
                </View>

                <View class="flex-row rounded-lg border border-border bg-background p-0.5 gap-0.5">
                  <Button
                    class="px-2 py-1 rounded-md"
                    style={{ backgroundColor: spendMetric() === 'cost' ? String(token('card')) : 'transparent' }}
                    onPress={() => spendMetric.set('cost')}
                  >
                    <Text class={spendMetric() === 'cost' ? 'text-[11px] font-semibold text-foreground' : 'text-[11px] text-muted-foreground'}>
                      {t('usageInsights.metrics.cost')}
                    </Text>
                  </Button>
                  <Button
                    class="px-2 py-1 rounded-md"
                    style={{ backgroundColor: spendMetric() === 'tokens' ? String(token('card')) : 'transparent' }}
                    onPress={() => spendMetric.set('tokens')}
                  >
                    <Text class={spendMetric() === 'tokens' ? 'text-[11px] font-semibold text-foreground' : 'text-[11px] text-muted-foreground'}>
                      {t('usageInsights.metrics.tokens')}
                    </Text>
                  </Button>
                </View>
              </View>

              <NativeBarChart
                buckets={spendChartBuckets}
                reveal={entranceProgress}
                barColor={() => String(token('primary'))}
                emptyLabel={t('usageInsights.empty.noRangeData')}
              />

              <View class="flex-row items-center justify-between pt-2 border-t border-border">
                <Text class="text-[11px] text-muted-foreground" style={{ fontVariant: ['tabular-nums'] }}>
                  {t('usageInsights.tokens.input')} {formatInsightsCompact(state().analytics!.summary.inputTokens)} · {t('usageInsights.tokens.output')} {formatInsightsCompact(state().analytics!.summary.outputTokens)}
                </Text>
                <Text class="text-[11px] font-medium" style={{ color: resolvePaletteTone(palette().safe, 'primary'), fontVariant: ['tabular-nums'] }}>
                  {t('usageInsights.tokens.cacheHit')} {Math.round(state().analytics!.summary.cacheHitRate * 100)}%
                </Text>
              </View>
            </View>

            {/* Hero Card 2: Sessions, Turns & Efficiency */}
            <View class={`${cardSurface()} gap-3`}>
              <Text class="text-xs font-medium text-muted-foreground">{t('usageInsights.cards.sessionsAndTurns')}</Text>
              <View class="flex-row gap-2">
                <View class="flex-1 rounded-xl bg-background p-3 gap-0.5">
                  <Text class="text-[11px] text-muted-foreground">{t('usageInsights.metrics.turns')}</Text>
                  <Text class="text-lg font-bold text-foreground" style={{ fontVariant: ['tabular-nums'] }}>
                    {state().analytics!.summary.turns.toLocaleString()}
                  </Text>
                </View>
                <View class="flex-1 rounded-xl bg-background p-3 gap-0.5">
                  <Text class="text-[11px] text-muted-foreground">{t('usageInsights.metrics.sessions')}</Text>
                  <Text class="text-lg font-bold text-foreground" style={{ fontVariant: ['tabular-nums'] }}>
                    {state().analytics!.summary.sessions.toLocaleString()}
                  </Text>
                </View>
                <View class="flex-1 rounded-xl bg-background p-3 gap-0.5">
                  <Text class="text-[11px] text-muted-foreground">{t('usageInsights.metrics.avgCostPerSession')}</Text>
                  <Text class="text-lg font-bold text-foreground" style={{ fontVariant: ['tabular-nums'] }}>
                    {formatInsightsCurrency(state().analytics!.summary.avgCostPerSession, state().currency)}
                  </Text>
                </View>
              </View>
            </View>

            {/* Top Models */}
            <If when={state().analytics!.models.length > 0}>
              <SettingsGroup label={t('usageInsights.leaderboards.models')}>
                <Each of={state().analytics!.models.slice(0, 6)} key={item => `${item.providerId}:${item.id}`}>{(item, idx) =>
                  <SettingsRow
                    label={item().label}
                    description={`${item().providerLabel} · ${formatInsightsCompact(item().totalTokens)} ${t('usageInsights.units.tokens')} · ${item().turns} ${t('usageInsights.units.turns')}`}
                    separated={idx() > 0}
                    onLabelPress={() => owner.setModel(state().model === item().id ? null : item().id)}
                  >
                    <View class="items-end">
                      <Text class="text-xs font-semibold text-foreground" style={{ fontVariant: ['tabular-nums'] }}>
                        {formatInsightsCurrency(item().costUsd, state().currency)}
                      </Text>
                      <Text class="text-[11px] text-muted-foreground" style={{ fontVariant: ['tabular-nums'] }}>
                        {formatInsightsShare(item().share)}
                      </Text>
                    </View>
                  </SettingsRow>
                }</Each>
              </SettingsGroup>
            </If>

            {/* Top Projects */}
            <If when={state().analytics!.projects.length > 0}>
              <SettingsGroup label={t('usageInsights.leaderboards.projects')}>
                <Each of={state().analytics!.projects.slice(0, 6)} key={item => item.dir || '__unknown__'}>{(item, idx) =>
                  <SettingsRow
                    label={item().label}
                    description={`${formatInsightsCompact(item().totalTokens)} ${t('usageInsights.units.tokens')} · ${item().sessions} ${t('usageInsights.units.sessions')}`}
                    separated={idx() > 0}
                    onLabelPress={item().dir ? () => owner.setProject(state().project === item().dir ? null : item().dir) : undefined}
                  >
                    <View class="items-end">
                      <Text class="text-xs font-semibold text-foreground" style={{ fontVariant: ['tabular-nums'] }}>
                        {formatInsightsCurrency(item().costUsd, state().currency)}
                      </Text>
                      <Text class="text-[11px] text-muted-foreground" style={{ fontVariant: ['tabular-nums'] }}>
                        {formatInsightsShare(item().share)}
                      </Text>
                    </View>
                  </SettingsRow>
                }</Each>
              </SettingsGroup>
            </If>

            {/* Compact 18-Week Activity Heatmap */}
            <View class={`${cardSurface()} gap-3`}>
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs font-semibold text-foreground">{t('usageInsights.heatmap.title')}</Text>
                <Text class="text-[11px] text-muted-foreground" style={{ fontVariant: ['tabular-nums'] }}>
                  {t('usageInsights.heatmap.activeDays')} {state().analytics!.summary.activeDays} · {t('usageInsights.heatmap.currentStreak')} {state().analytics!.summary.currentStreakDays}d
                </Text>
              </View>
              <View class="flex-row gap-1 justify-between">
                <Each of={compactHeatmapWeeks()} key={week => week[0]?.date ?? 'w'}>{(week) =>
                  <View class="flex-1 gap-1">
                    <Each of={week()} key={cell => cell.date}>{(cell) =>
                      <View class="w-full h-3 rounded-xs" style={{ backgroundColor: heatmapColor(cell().level) }} />
                    }</Each>
                  </View>
                }</Each>
              </View>
            </View>
          </If>
        </View>
      </If>

      {/* TAB 2: SUBSCRIPTION LIMITS */}
      <If when={state().segment === 'limits'}>
        <View class="gap-4">
          {/* Filter Pills & Mode Toggle */}
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row flex-wrap gap-1.5 flex-1">
              <Each of={limitFilters()} key={item => item.id}>{(item) => {
                const selected = computed(() => state().limitsFilter === item().id);
                return <Button
                  class="px-2.5 py-1.5 rounded-full border border-border"
                  style={{ backgroundColor: selected() ? String(token('card')) : 'transparent' }}
                  onPress={() => owner.setLimitsFilter(item().id)}
                >
                  <Text class={selected() ? 'text-xs font-semibold text-foreground' : 'text-xs text-muted-foreground'}>
                    {item().label} ({item().count})
                  </Text>
                </Button>;
              }}</Each>
            </View>

            <Button
              testID="usage-insights-limits-mode"
              class="px-2.5 py-1.5 rounded-xl border border-border bg-card"
              onPress={() => owner.setLimitsDisplayMode(state().limitsDisplayMode === 'remaining' ? 'usage' : 'remaining')}
            >
              <Text class="text-xs font-medium text-foreground">
                {t(state().limitsDisplayMode === 'remaining' ? 'usageInsights.limits.modeRemaining' : 'usageInsights.limits.modeUsed')}
              </Text>
            </Button>
          </View>

          <If when={state().usage.refreshing && rankedCards().length === 0}>
            <SettingsSheetLoading />
          </If>

          <If when={!state().usage.refreshing && rankedCards().length === 0}>
            <View class={`${emptyCardSurface()} items-center gap-3`}>
              <Icon name="pulse" size={24} />
              <Text class="text-sm font-semibold text-foreground text-center">{t('usageInsights.limits.emptyTitle')}</Text>
              <Text class="text-xs text-muted-foreground text-center">{t('usageInsights.limits.emptyDescription')}</Text>
              <Button
                class={settingsAction}
                onPress={() => props.onOpen({ page: 'usage', directory: props.directory })}
              >
                <Text class="text-sm font-medium text-foreground">{t('usageInsights.actions.configureProviders')}</Text>
              </Button>
            </View>
          </If>

          <If when={rankedCards().length > 0 && visibleQuotaCards().length === 0}>
            <View class={`${emptyCardSurface()} items-center`}>
              <Text class="text-xs text-muted-foreground">{t('usageInsights.limits.filterEmpty')}</Text>
            </View>
          </If>

          {/* Urgency-sorted Quota Cards */}
          <Each of={visibleQuotaCards()} key={card => card.result.providerId}>{(card) => {
            const expanded = computed(() => Boolean(expandedProviders()[card().result.providerId]));
            const canExpand = computed(() => card().accounts.length > 1 || card().modelCount > 0);
            const badgeColor = computed(() => resolveToneColor(card().minRemainingPercent, palette()));

            return <View
              testID={`usage-insights-limit-card-${card().result.providerId}`}
              class={`${cardSurface()} gap-3`}
            >
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
                  <HeaderProviderLogo providerID={card().result.providerId.replace(/^magpie:/, '')} />
                  <View class="flex-1 min-w-0">
                    <View class="flex-row items-center gap-1.5">
                      <Text class="text-sm font-semibold text-foreground truncate">{card().result.providerName}</Text>
                      <If when={card().isMagpie}>
                        <View class="rounded px-1.5 py-0.5 bg-background">
                          <Text class="text-[10px] font-semibold text-primary">Magpie</Text>
                        </View>
                      </If>
                    </View>
                    <If when={card().accounts.length > 0}>
                      <Text class="text-[11px] text-muted-foreground truncate">
                        {card().accounts.length === 1
                          ? [card().accounts[0].name, card().accounts[0].plan].filter(Boolean).join(' · ')
                          : t('usageInsights.limits.accountCount', { count: card().accounts.length })}
                      </Text>
                    </If>
                  </View>
                </View>

                <If when={card().minRemainingPercent !== null}>
                  <View class="rounded-full px-2 py-0.5" style={{ backgroundColor: alphaHex(badgeColor(), 0.14) }}>
                    <Text class="text-xs font-semibold" style={{ color: badgeColor(), fontVariant: ['tabular-nums'] }}>
                      {state().limitsDisplayMode === 'remaining'
                        ? `${card().minRemainingPercent}% ${t('usageInsights.limits.leftShort')}`
                        : `${100 - card().minRemainingPercent!}% ${t('usageInsights.limits.usedShort')}`}
                    </Text>
                  </View>
                </If>
              </View>

              <If when={!card().result.ok && card().primaryWindows.length === 0}>
                <Text class="text-xs text-destructive">{card().result.error || t('usageInsights.limits.fetchFailed')}</Text>
              </If>

              <If when={card().primaryWindows.length > 0}>
                <View class="gap-3">
                  <Each of={card().primaryWindows} key={w => w.key}>{(win) =>
                    <DualTrackNativeMeter
                      windowEntry={win()}
                      mode={state().limitsDisplayMode}
                      now={state().usage.now}
                      palette={palette()}
                      reveal={entranceProgress}
                    />
                  }</Each>
                </View>
              </If>

              <If when={canExpand()}>
                <View class="pt-2 border-t border-border gap-2.5">
                  <Button
                    class="flex-row items-center justify-between py-1"
                    onPress={() => toggleExpanded(card().result.providerId)}
                  >
                    <Text class="text-xs font-medium text-muted-foreground">
                      {card().accounts.length > 1
                        ? t('usageInsights.limits.viewAccounts', { count: card().accounts.length })
                        : t('usageInsights.limits.viewModels', { count: card().modelCount })}
                    </Text>
                    <Icon name={expanded() ? 'arrow-up-s' : 'arrow-down-s'} size={16} />
                  </Button>

                  <If when={expanded()}>
                    <View class="gap-2.5">
                      <If when={card().accounts.length > 1}>
                        <Each of={card().accounts} key={acc => acc.id}>{(acc) =>
                          <View class="rounded-xl bg-background p-3 gap-2">
                            <Text class="text-xs font-semibold text-foreground truncate">
                              {acc().name || acc().user || acc().id}
                            </Text>
                            <Each of={Object.entries(acc().windows ?? {})} key={pair => pair[0]}>{(pair) =>
                              <DualTrackNativeMeter
                                windowEntry={{
                                  key: pair()[0],
                                  label: pair()[1].label || pair()[0],
                                  window: pair()[1],
                                  remainingPercent: clampUsagePercent(pair()[1].remainingPercent),
                                  usedPercent: clampUsagePercent(pair()[1].usedPercent),
                                }}
                                mode={state().limitsDisplayMode}
                                now={state().usage.now}
                                palette={palette()}
                                reveal={entranceProgress}
                              />
                            }</Each>
                          </View>
                        }</Each>
                      </If>
                    </View>
                  </If>
                </View>
              </If>
            </View>;
          }}</Each>

          {/* Shortcut to configure providers / Magpie in Settings */}
          <SettingsGroup>
            <SettingsRow
              label={t('usageInsights.actions.settings')}
              onLabelPress={() => props.onOpen({ page: 'usage', directory: props.directory })}
            >
              <Icon name="arrow-right-s" size={16} opacity={0.55} />
            </SettingsRow>
          </SettingsGroup>
        </View>
      </If>
    </Scroll>
  </View>;
}
