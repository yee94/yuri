import { Canvas, computed, effect, PanResponder, platform, Scroll, signal, Text, View, type ViewStyle } from 'nsh';
import { NativeSheet } from './native-sheet';
import { Button } from 'nsh/base';
import { colorScheme, token } from './appearance-colors';
import { t } from './i18n';
import { Icon } from './Icon';
import { UsageBrandTile } from './usage-brand-mark';
import { app } from './state';
import { NativeProjectIcon } from './projects-icon';
import { configuredProjectIcon } from './projects-presentation';
import { resolveProjectByDirectoryPath } from './desktop-draft-target';
import { isMultiPathWorkspace } from '../ui/src/lib/workspacePaths';
import { resolveUsageSeriesSwatch } from '../ui/src/lib/usage/seriesColors';
import type {
  UsageAnalyticsResponse,
  UsageAnalyticsModelRow,
  UsageAnalyticsProjectRow,
  UsageAnalyticsProviderRow,
} from '../ui/src/types/usageAnalytics';
import { bucketValue, defaultUsageMetric, metrics, mobileMetrics, previousValues, sortedUsage, type UsageMetric } from './usage-dashboard-core';
import {
  formatInsightsCompact,
  formatInsightsCurrency,
  formatInsightsDelta,
  formatInsightsShare,
  type createUsageInsightsController,
} from './usage-insights-core';

type Owner = ReturnType<typeof createUsageInsightsController>;
type Data = () => UsageAnalyticsResponse;
type Context = Parameters<Parameters<typeof Canvas>[0]['draw']>[0];
const dashboard = {
  costUsd: { title: 'usageInsights.metrics.cost', icon: 'usage-usd', delta: 'costDeltaPct' },
  totalTokens: { title: 'usageInsights.metrics.tokens', icon: 'usage-token', delta: 'tokensDeltaPct' },
  sessions: { title: 'usageInsights.metrics.sessions', icon: 'usage-sessions', delta: 'sessionsDeltaPct' },
  turns: { title: 'usageInsights.metrics.turns', icon: 'usage-turns', delta: 'turnsDeltaPct' },
} as const;
const dark = () => colorScheme() === 'dark';
const panel = (): ViewStyle => ({
  backgroundColor: token('card'),
  borderRadius: 22,
  borderWidth: 0.5,
  borderColor: token('border'),
  padding: platform.desktop ? 20 : 15,
  gap: 12,
  minWidth: 0,
});
const digits = { fontVariant: ['tabular-nums'] as ['tabular-nums'], fontWeight: '600' as const };
const format = (v: number, metric: UsageMetric, owner: Owner) =>
  metric === 'costUsd'
    ? formatInsightsCurrency(v, owner.store.currency())
    : metric === 'totalTokens'
    ? formatInsightsCompact(v)
    : v.toLocaleString();

function curve(
  cx: Context,
  values: number[],
  width: number,
  height: number,
  max: number,
  color: string,
  mini: boolean,
  prior = false
) {
  if (!values.length) return;
  const y = (i: number) => height - 3 - ((height - 7) * values[i]!) / max;
  const dx = width / Math.max(1, values.length - 1);
  cx.beginPath();
  cx.moveTo(0, y(0));
  if (values.length === 1) cx.lineTo(width, y(0));
  for (let i = 1; i < values.length; i++) {
    const mid = (i - 0.5) * dx;
    cx.bezierCurveTo(mid, y(i - 1), mid, y(i), dx * i, y(i));
  }
  cx.strokeStyle = color;
  cx.lineWidth = mini || prior ? 1.5 : 2.6;
  cx.stroke();
  if (prior) return;
  const wash = cx.createLinearGradient(0, 0, 0, height);
  wash.addColorStop(0, color);
  wash.addColorStop(1, 'transparent');
  cx.save();
  cx.globalAlpha = mini ? 0.18 : 0.34;
  cx.lineTo(width, height);
  cx.lineTo(0, height);
  cx.closePath();
  cx.fillStyle = wash;
  cx.fill();
  cx.restore();
}

const trendInk = () => dark() ? '#98b8ec' : '#476b9e';

function MetricTile(props: { owner: Owner; data: Data; metric: UsageMetric; wide: boolean; selected: boolean; choose: () => void }) {
  const m = props.metric,
    style = dashboard[m];
  const ink = () => token(props.selected ? 'background' : 'foreground');
  const secondary = () => props.selected ? ink() : token('muted-foreground');
  const line = () => props.selected ? (dark() ? '#365781' : '#adccff') : (dark() ? '#95a1b2' : '#8292a7');
  const delta = computed(() => formatInsightsDelta(props.data().previousPeriod?.[style.delta]));
  const values = computed(() => props.data().buckets.map((b) => bucketValue(b, m)));
  const value = () => format(props.data().summary[m], m, props.owner);
  return (
    <Button
      testID={`usage-metric-${m}`}
      accessibilityState={{ selected: props.selected }}
      onPress={props.choose}
      style={{
        width: platform.desktop && props.wide ? '24%' : '48.6%',
        borderRadius: platform.desktop ? 21 : 17,
        backgroundColor: token(props.selected ? 'foreground' : 'card'),
        borderWidth: 0.5,
        borderColor: token(props.selected ? 'foreground' : 'border'),
        paddingTop: props.wide ? 17 : 12,
        paddingBottom: props.wide ? 13 : 9,
        overflow: 'hidden',
        gap: platform.desktop ? 6 : 4,
      }}
    >
      <View class="flex-row items-center justify-between" style={{ paddingHorizontal: 13, gap: 4 }}>
        <View class="flex-row items-center min-w-0" style={{ gap: 4, flexShrink: 1 }}>
          <Icon name={m === 'costUsd' && props.owner.store.currency() === 'CNY' ? 'usage-cny' : style.icon} size={16} color={secondary()} />
          <Text style={{ fontSize: 12, color: secondary(), fontWeight: '500', flexShrink: 1 }}>{t(style.title)}</Text>
        </View>
        <If when={delta()}>
          {(d) => (
            <View>
              <Text style={{ ...digits, color: secondary(), opacity: props.selected ? 0.8 : 1, fontSize: 11 }}>{d()}</Text>
            </View>
          )}
        </If>
      </View>
      <Text
        testID={m === 'costUsd' ? (platform.desktop ? 'desktop-usage-hero-spend' : 'usage-insights-hero-spend') : undefined}
        style={{
          ...digits,
          color: ink(),
          paddingHorizontal: 13,
          minWidth: 0,
          fontSize: Math.min(props.wide ? 36 : 28, (props.wide ? 250 : 190) / Math.max(1, value().length)),
          letterSpacing: platform.os === 'android' ? 0 : -1,
        }}
      >
        {value()}
      </Text>
      <Canvas
        accessible={false}
        style={{ height: props.wide ? 32 : 23, marginHorizontal: 14, marginTop: 2 }}
        draw={(cx, { width, height }) => curve(cx, values(), width, height, Math.max(0.0001, ...values()), line(), true)}
      />
    </Button>
  );
}

function Trend(props: { owner: Owner; data: Data; metric: UsageMetric; tall: boolean }) {
  const plotHeight = () => props.tall ? 254 : platform.desktop ? 162 : 122;
  const compare = signal(true),
    cursor = signal(-1),
    width = signal(0);
  const buckets = () => props.data().buckets;
  const values = computed(() => buckets().map((b) => bucketValue(b, props.metric)));
  const previous = computed(() => previousValues(props.data(), props.metric));
  const peak = computed(() => Math.max(0.0001, ...values(), ...(compare() ? previous() : [])));
  const active = () => (cursor() >= 0 ? cursor() : values().indexOf(Math.max(...values())));
  const display = (v: number) => format(v, props.metric, props.owner);
  const point = (x: number) => {
    if (!width() || !values().length) return;
    const i = Math.round(Math.max(0, Math.min(1, x / width())) * (values().length - 1));
    if (cursor() !== i) cursor.set(i);
  };
  effect(() => {
    props.data();
    props.metric;
    cursor.set(-1);
  });
  const pan = PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dx) > 5 && Math.abs(g.dx) > Math.abs(g.dy),
    onPanResponderGrant: (e) => point(e.locationX),
    onPanResponderMove: (e) => point(e.locationX),
  });
  const ticks = computed(() => {
    const all = buckets(),
      step = Math.max(1, Math.ceil(all.length / Math.max(2, Math.floor(width() / 50))));
    return all.filter((_, i) => i === all.length - 1 || (i % step === 0 && all.length - 1 - i >= step * 0.7));
  });
  const facts = computed(() => {
    const sum = props.data().summary,
      b = buckets()[cursor()] ?? sum,
      base = b.inputTokens + b.cacheReadTokens;
    return props.metric === 'costUsd' || props.metric === 'totalTokens'
      ? [
          [t('usageInsights.tokens.input'), formatInsightsCompact(b.inputTokens)],
          [t('usageInsights.tokens.output'), formatInsightsCompact(b.outputTokens)],
          [t('usageInsights.tokens.reasoning'), formatInsightsCompact(b.reasoningTokens)],
          [t('usageInsights.tokens.cacheHit'), base ? `${((100 * b.cacheReadTokens) / base).toFixed(1)}%` : '—'],
        ]
      : [
          [t('usageInsights.metrics.avgTurnsPerSession'), sum.sessions ? (sum.turns / sum.sessions).toFixed(1) : '—'],
          [t('usageInsights.metrics.errors'), String(sum.errors)],
          [t('usageInsights.heatmap.activeDays'), String(sum.activeDays)],
          [t('usageInsights.heatmap.currentStreak'), String(sum.currentStreakDays)],
        ];
  });
  return (
    <View style={panel()}>
      <View class="flex-row items-center justify-between">
        <Text class="text-base font-semibold text-foreground">
          {t('usageInsights.trend')} · {t(dashboard[props.metric].title)}
        </Text>
        <If when={previous().length > 0}>
          <Button
            class="flex-row gap-1 items-center"
            accessibilityState={{ checked: compare() }}
            onPress={() => compare.set(!compare())}
          >
            <Icon name={compare() ? 'checkbox-circle' : 'add-circle'} size={15} />
            <Text class="text-xs text-muted-foreground">{t('usageInsights.delta.vsPreviousShort')}</Text>
          </Button>
        </If>
      </View>
      <View class="flex-row items-center gap-2">
        <Text class="text-xs text-muted-foreground">{buckets()[active()]?.label}</Text>
        <Text class="text-sm text-foreground" style={digits}>
          {display(values()[active()] ?? 0)}
        </Text>
        <If when={compare() && previous()[active()] != null}>
          <Text class="text-xs text-muted-foreground">{display(previous()[active()] ?? 0)}</Text>
        </If>
      </View>
      <View
        testID="usage-insights-spend-plot"
        style={{ height: plotHeight() }}
        onLayout={(e) => width.set(e.bounds.size.width)}
        onMouseMove={(e) => point(e.position.x)}
        onMouseLeave={() => cursor.set(-1)}
        onPress={(e) => point(e.position.x)}
        panActivation={{ activeOffsetX: 6, failOffsetY: 10 }}
        {...pan.panHandlers}
      >
        <Canvas
          style={{ width: '100%', height: '100%', pointerEvents: 'none' }}
          draw={(cx, { width: w, height: h }) => {
            cx.strokeStyle = token('border');
            cx.lineWidth = 0.5;
            for (let i = 0; i <= 4; i++) {
              cx.beginPath();
              cx.moveTo(0, (h * i) / 4);
              cx.lineTo(w, (h * i) / 4);
              cx.stroke();
            }
            if (compare()) curve(cx, previous(), w, h, peak(), token('muted-foreground'), false, true);
            curve(cx, values(), w, h, peak(), trendInk(), false);
          }}
        />
        <If when={active() >= 0}>
          <View
            style={{
              position: 'absolute',
              pointerEvents: 'none',
              left: Math.max(0, (width() * active()) / Math.max(1, values().length - 1) - 5),
              top: (plotHeight() - 10) * (1 - (values()[active()] ?? 0) / peak()),
              width: 10,
              height: 10,
              borderRadius: 5,
              backgroundColor: token('card'),
              borderColor: trendInk(),
              borderWidth: 3,
            }}
          />
        </If>
      </View>
      <View class="flex-row justify-between">
        <Each of={ticks()} key={(b) => b.ts}>
          {(b) => (
            <Text class="text-muted-foreground" style={{ fontSize: 10 }}>
              {b().label}
            </Text>
          )}
        </Each>
      </View>
      <View class="flex-row gap-1 border-t border-border pt-3">
        <Each of={facts()} key={(row) => row[0]!}>
          {(row) => (
            <View class="flex-1 min-w-0 gap-1">
              <Text class="text-xs text-muted-foreground">{row()[0]}</Text>
              <Text class="text-sm text-foreground" style={digits}>
                {row()[1]}
              </Text>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

export function UsageProjectIcon(props: { directory: string; active: boolean; size: number; color?: string }) {
  const project = computed(() => resolveProjectByDirectoryPath(app.projects(), props.directory)?.project);
  const glyph = () => configuredProjectIcon(project()?.icon) ??
    (project() ? isMultiPathWorkspace(project()) ? 'folders' : 'code-box' : 'folder-3');
  return <NativeProjectIcon project={project()} active={props.active} size={props.size}
    fallback={<Icon name={glyph()} size={props.size} color={props.color} />} />;
}

function Rankings(props: { owner: Owner; data: Data; metric: UsageMetric; projects?: boolean; active?: boolean }) {
  const selectedProvider = signal<string | null>(null),
    s = props.owner.store;
  let scopedForDetail = false;
  effect(() => {
    if (selectedProvider() && ((s.provider() && s.provider() !== selectedProvider()) || (scopedForDetail && !s.provider()))) {
      selectedProvider.set(null);
      scopedForDetail = false;
    }
  });
  const closeDetail = () => {
    if (scopedForDetail && s.provider() === selectedProvider()) props.owner.setProvider(null);
    scopedForDetail = false;
    selectedProvider.set(null);
  };
  const content = (sheet: boolean) => {
    const all = signal(false);
    const detail = sheet || platform.desktop ? selectedProvider : () => null;
    const rows = computed(() => {
      const d = props.data(),
        m = props.metric;
      const candidates = props.projects ? d.projects : detail() ? d.models.filter((x) => x.providerId === detail()) : d.providers;
      const denominator = detail() ? d.providers.find((p) => p.id === detail())?.[m] : d.summary[m];
      return sortedUsage<UsageAnalyticsModelRow | UsageAnalyticsProjectRow | UsageAnalyticsProviderRow>(candidates, m).map((row) => {
        const provider = 'providerId' in row ? row.providerId : 'id' in row ? row.id : undefined;
        const key = 'dir' in row ? row.dir : row.id;
        const gradient = resolveUsageSeriesSwatch(
          { key, label: row.label, providerId: provider, dimension: props.projects ? 'project' : detail() ? 'model' : 'provider' },
          dark()
        ).gradient;
        const base = 'inputTokens' in row ? row.inputTokens + row.cacheReadTokens : 0;
        const hit =
          base && 'cacheReadTokens' in row
            ? ` · ${t('usageInsights.tokens.cacheHit')} ${Math.round((row.cacheReadTokens / base) * 100)}%`
            : '';
        return {
          key,
          provider,
          label: row.label || t('usageInsights.leaderboards.unknownProject'),
          gradient,
          share: denominator ? row[m] / denominator : 0,
          value: row[m],
          secondary: m === 'totalTokens' ? row.costUsd : row.totalTokens,
          meta: `${row.sessions} ${t('usageInsights.units.sessions')} · ${row.turns.toLocaleString()} ${t(
            'usageInsights.units.turns'
          )}${hit}`,
        };
      });
    });
    const limit = props.projects ? 5 : 8;
    const visible = computed(() => (all() ? rows() : rows().slice(0, limit)));
    const choose = (id: string) => {
      if (props.projects) {
        if (id) props.owner.setProject(s.project() === id ? null : id);
        return;
      }
      const provider = detail();
      if (provider) {
        scopedForDetail = false;
        props.owner.selectProviderModel(provider, id);
        selectedProvider.set(null);
      } else {
        // The global model leaderboard may omit some or all of a provider's models.
        const data = props.data();
        const turns = data.models.reduce((total, row) => total + (row.providerId === id ? row.turns : 0), 0);
        scopedForDetail = !s.provider() && turns < (data.providers.find((row) => row.id === id)?.turns ?? 0);
        if (scopedForDetail) props.owner.setProvider(id);
        selectedProvider.set(id);
      }
      if (platform.desktop) all.set(false);
    };
    return (
      <View
        style={sheet ? { gap: 12 } : panel()}
        testID={sheet ? 'usage-models' : props.projects ? 'usage-projects' : 'usage-providers'}
      >
        <View class="flex-row items-center gap-2">
          <If when={!sheet && detail() !== null}>
            <Button
              accessibilityLabel={t('usageInsights.actions.back')}
              onPress={() => {
                closeDetail();
                all.set(false);
              }}
            >
              <Icon name="arrow-left-s" size={20} />
            </Button>
          </If>
          <Text class="flex-1 text-base font-semibold text-foreground">
            {props.projects
              ? t('usageInsights.leaderboards.projects')
              : detail()
              ? t('usageInsights.leaderboards.models')
              : t('usageInsights.leaderboards.providers')}
            　{rows().length}
          </Text>
          <If when={rows().length > limit}>
            <Button onPress={() => all.set(!all())}>
              <Text class="text-xs text-muted-foreground">
                {t(all() ? 'usageInsights.limits.collapse' : 'usageInsights.limits.filterAll')}
              </Text>
            </Button>
          </If>
        </View>
        <If when={!rows().length && !s.analyticsRefreshing()}>
          <Text class="text-muted-foreground text-sm">{t('usageInsights.empty.noRangeData')}</Text>
        </If>
        <Each of={visible()} key={(r) => `${r.provider ?? ''}:${r.key}`}>
          {(r, i) => (
            <Button
              testID={`usage-rank-${props.projects ? 'project' : detail() ? 'model' : 'provider'}-${i()}`}
              class="flex-row items-center gap-2 rounded-xl py-1 hover:bg-accent active:bg-accent"
              style={platform.desktop ? { paddingHorizontal: 10, marginHorizontal: -10, paddingVertical: 8, marginVertical: -4 } : undefined}
              onPress={() => choose(r().key)}
            >
              <If when={platform.desktop}>
                <Text class="text-xs text-muted-foreground" style={{ width: 17 }}>
                  {i() + 1}
                </Text>
              </If>
              <If when={r().provider} else={<UsageProjectIcon directory={r().key} active={!!props.active} color={r().gradient[0]} size={24} />}>
                {(id) => (
                  <UsageBrandTile providerID={id()} size={32} dark={dark()} ink={token('foreground')} border={token('border')} />
                )}
              </If>
              <View class="flex-1 min-w-0 gap-1">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="flex-1 text-sm font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                    {r().label}
                  </Text>
                  <Text class="text-sm text-foreground" style={digits}>
                    {format(r().value, props.metric, props.owner)}
                  </Text>
                </View>
                <View class="flex-row items-center justify-between gap-1">
                  <Text class="flex-1 text-muted-foreground" style={{ fontSize: 11 }}>
                    {r().meta}
                  </Text>
                  <Text class="text-muted-foreground" style={{ fontSize: 11 }}>
                    {format(r().secondary, props.metric === 'totalTokens' ? 'costUsd' : 'totalTokens', props.owner)} ·{' '}
                    {formatInsightsShare(r().share)}
                  </Text>
                </View>
                <View class="bg-border" style={{ height: 6, borderRadius: 3, overflow: 'hidden' }}>
                  <View
                    style={{
                      height: 6,
                      borderRadius: 3,
                      width: `${100 * Math.min(1, r().share)}%`,
                      backgroundImage: `linear-gradient(90deg, ${r().gradient[0]}, ${r().gradient[1]})`,
                    }}
                  />
                </View>
              </View>
            </Button>
          )}
        </Each>
      </View>
    );
  };
  if (platform.desktop || props.projects) return content(false);
  return (
    <>
      {content(false)}
      <NativeSheet
        open={!!selectedProvider()}
        accessibilityLabel={t('usageInsights.leaderboards.models')}
        closeOnSwipe
        detents={[0.6, 1]}
        popupClass="bg-background"
        onOpenChange={(e) => {
          if (!e.open) closeDetail();
        }}
      >
        <Scroll class="flex-1" contentStyle={{ paddingHorizontal: 16, paddingBottom: 36 }}>
          <If when={selectedProvider()}>{() => content(true)}</If>
        </Scroll>
      </NativeSheet>
    </>
  );
}

export function UsageDashboard(props: { owner: Owner; data: Data; width: number; active: boolean }) {
  const selection = signal<UsageMetric | null>(null);
  const metric = computed(() => selection() ?? (platform.desktop ? defaultUsageMetric(props.data().summary) : 'costUsd'));
  const split = () => props.width >= 900;
  const stackRanks = () => platform.desktop && split() && props.data().providers.length <= 3;
  return (
    <View class="gap-3" testID="usage-insights-hero">
      <View class="flex-row flex-wrap justify-between" style={{ rowGap: 10 }}>
        <Each of={platform.desktop ? metrics : mobileMetrics} key={(m) => m}>
          {(m) => (
            <MetricTile
              owner={props.owner}
              data={props.data}
              metric={m()}
              wide={props.width >= 690}
              selected={metric() === m()}
              choose={() => selection.set(m())}
            />
          )}
        </Each>
      </View>
      <View style={{ flexDirection: split() ? 'row' : 'column', gap: 14, alignItems: 'flex-start' }}>
        <View style={{ gap: 14, width: split() ? '51%' : '100%' }}>
          <Rankings owner={props.owner} data={props.data} metric={metric()} />
          <If when={stackRanks()}>
            <Rankings projects active={props.active} owner={props.owner} data={props.data} metric={metric()} />
          </If>
        </View>
        <View style={{ gap: 14, flex: split() ? 1 : undefined, width: split() ? undefined : '100%', minWidth: 0 }}>
          <Trend owner={props.owner} data={props.data} metric={metric()} tall={stackRanks() && props.data().providers.length + props.data().projects.length >= 4} />
          <If when={!stackRanks()}>
            <Rankings projects active={props.active} owner={props.owner} data={props.data} metric={metric()} />
          </If>
        </View>
      </View>
    </View>
  );
}
