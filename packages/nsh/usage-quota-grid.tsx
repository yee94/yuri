import { computed, Image, locale, platform, reduceMotion, signal, Text, View, type JSX } from 'nsh';
import { Button, Progress } from 'nsh/base';
import { colorScheme, token } from './appearance-colors';
import { nativeTimeFormat } from './appearance';
import { language, t } from './i18n';
import { Icon } from './Icon';
import { UsageBrandTile } from './usage-brand-mark';
import { createUsageOrder, type createUsageOrderScroll } from './usage-order';
import {
  compactQuotaTitle,
  quotaAccountSubtitle,
  quotaCardWidth,
  quotaLayout,
  quotaRemaining,
  quotaSummaries,
  quotaTone,
} from './usage-dashboard-core';
import { usageRingSvgDataUri } from './usage-ring-core';
import { usageValueLabel } from './settings-usage-core';
import { formatTimeForLocale } from '../ui/src/lib/time-format-core';
import { createUsageQuotaHelpers } from './settings-usage-quota';
import { isMagpieTargetRefreshing } from '../ui/src/lib/quota/magpieRefresh';
import {
  resolveMagpieRefreshTarget,
  type createUsageInsightsController,
  type QuotaCard,
  type MagpieRefreshTarget,
} from './usage-insights-core';
import type { UsageWindow } from '../ui/src/types/quota';

const intlLocale = () => (language() === 'system' ? locale() : language());
const helpers = createUsageQuotaHelpers({
  t,
  formatTimeForPreference: (ts, pref, opts) => formatTimeForLocale(ts, pref, intlLocale(), opts),
  formatDateTimeForPreference: (ts, pref, opts) =>
    new Date(ts).toLocaleString(intlLocale(), {
      ...opts,
      hour12: opts.hour ? (pref === '12h' ? true : pref === '24h' ? false : undefined) : opts.hour12,
    }),
});
const statusColors = { safe: '#45de6b', warning: '#ffc73d', critical: '#ff545f' };
const mobile = !platform.desktop;
const ringSize = 52;
type Entry = [string, UsageWindow];
type Mode = 'remaining' | 'usage';
type Owner = ReturnType<typeof createUsageInsightsController>;
type GridProps = {
  orderScroll: ReturnType<typeof createUsageOrderScroll>;
  owner: Owner;
  cards: () => QuotaCard[];
  width: number;
  active: boolean;
  refresh: (target: MagpieRefreshTarget) => void;
};
const windowName = ([key, w]: Entry) =>
  helpers.formatWindowLabel((w.label || key).replace(/^5 hours$/i, '5h').replace(/^7 days$/i, '7d'));
const clock = (w: UsageWindow) =>
  helpers.formatQuotaResetLabel(w.resetAt, w.resetAtFormatted ?? w.resetAfterFormatted, nativeTimeFormat() ?? 'auto');
const percent = (w: UsageWindow, mode: Mode) => {
  const remaining = quotaRemaining(w);
  return remaining === null ? null : Math.round((mode === 'remaining' ? remaining : 100 - remaining) * 10) / 10;
};
const tone = (w: UsageWindow) => statusColors[quotaTone(quotaRemaining(w) ?? 100)];
const prefix = () => (platform.desktop ? 'desktop-usage' : 'usage-insights');

function Balance(props: { item: ReturnType<typeof quotaSummaries>[number]; mode: Mode }) {
  const main = () => props.item.main[1],
    v = computed(() => percent(main(), props.mode));
  const title = () => {
    const { pool, weekly, main: entry } = props.item;
    const name = weekly ? helpers.formatWindowLabel('7d') : windowName(entry);
    return pool && !name.startsWith(pool) ? `${pool} · ${name}` : name;
  };
  const reset = computed(() => clock(main()));
  if (!mobile) {
    return <View style={{ gap: 5 }}>
      <View class="flex-row items-center gap-2">
        <Text class="flex-1 min-w-0 text-xs text-foreground" style={{ fontWeight: '500' }}>{title()}</Text>
        <If when={v() !== null}>
          <Text class="text-sm font-semibold text-foreground" style={{ fontVariant: ['tabular-nums'] }}>{v()}%</Text>
        </If>
      </View>
      <If when={v() !== null}>
        <Progress value={v()!} accessibilityLabel={title()} trackClass="h-1.5 rounded-full bg-border" indicatorClass="h-full rounded-full" indicatorStyle={{ backgroundColor: tone(main()) }} />
      </If>
      <If when={!!main().valueLabel || v() === null}>
        <Text class="text-xs text-muted-foreground">{main().valueLabel || '—'}</Text>
      </If>
      <If when={!!reset() || !!props.item.secondary}>
        <View class="flex-row flex-wrap items-center justify-between" style={{ columnGap: 8, rowGap: 3 }}>
          <If when={!!reset()}>
            <Text class="text-muted-foreground" style={{ fontSize: 11 }}>{t('settings.usage.page.window.resets', { time: reset() })}</Text>
          </If>
          <If when={props.item.secondary}>{entry => {
            const w = () => entry()[1];
            const value = computed(() => percent(w(), props.mode));
            return <View class="flex-row items-center gap-1 min-w-0" style={{ maxWidth: '100%' }}>
              <Text class="text-muted-foreground" style={{ fontSize: 11, flexShrink: 1 }}>{windowName(entry()).replace(/^.* · /, '')}</Text>
              <If when={value() !== null}>
                <View style={{ width: 36 }}><Progress value={value()!} accessibilityLabel={windowName(entry())} trackClass="h-1 rounded-full bg-border" indicatorClass="h-full rounded-full" indicatorStyle={{ backgroundColor: tone(w()) }} /></View>
              </If>
              <Text class="text-foreground" style={{ fontSize: 11, fontVariant: ['tabular-nums'] }}>{value() !== null ? `${value()}%` : w().valueLabel}</Text>
            </View>;
          }}</If>
        </View>
      </If>
    </View>;
  }
  const src = computed(() =>
    usageRingSvgDataUri({
      percent: v() ?? 0,
      full: false,
      trackColor: token('border'),
      arcColor: tone(main()),
      warningColor: tone(main()),
    })
  );
  return (
    <View class="flex-row items-center" style={{ gap: 9 }}>
      <If when={v() !== null}>
        <View
          accessible
          role="progressbar"
          accessibilityLabel={title()}
          accessibilityValue={{ min: 0, max: 100, now: v() ?? 0 }}
          class="items-center justify-center"
          style={{ width: ringSize, height: ringSize }}
        >
          <Image accessible={false} fadeDuration={0} src={src()} style={{ width: ringSize, height: ringSize }} />
          <Text
            style={{
              position: 'absolute',
              fontWeight: '700',
              fontVariant: ['tabular-nums'],
              fontSize: 12,
              color: colorScheme() === 'dark' ? tone(main()) : token('foreground'),
            }}
          >
            {v()}%
          </Text>
        </View>
      </If>
      <View class="flex-1 min-w-0" style={{ gap: 1 }}>
        <Text class="text-sm font-semibold text-foreground" style={{ fontSize: 13 }}>
          {title()}
        </Text>
        <If when={!!main().valueLabel || v() === null}>
          <Text class="text-sm text-foreground" style={{ fontSize: 12 }}>
            {main().valueLabel || '—'}
          </Text>
        </If>
        <If when={!!reset()}>
          <Text class="text-xs text-muted-foreground">{t('settings.usage.page.window.resets', { time: reset() })}</Text>
        </If>
        <If when={props.item.secondary}>
          {(entry) => {
            const w = () => entry()[1],
              value = () => percent(w(), props.mode);
            return (
              <View class="flex-row items-center gap-2">
                <Text class="text-xs text-muted-foreground" style={{ flexShrink: 1 }}>
                  {windowName(entry())
                    .replace(/^.* · /, '')
                    .replace(/^5 hours$/i, helpers.formatWindowLabel('5h'))}
                </Text>
                <View class="flex-1 min-w-0">
                  <If when={value() !== null}>
                    <Progress
                      value={value()!}
                      accessibilityLabel={windowName(entry())}
                      trackClass="h-1.5 rounded-full bg-border"
                      indicatorClass="h-full rounded-full"
                      indicatorStyle={{ backgroundColor: tone(w()) }}
                    />
                  </If>
                </View>
                <Text class="text-xs font-semibold text-foreground" style={{ flexShrink: 1 }}>
                  {value() !== null ? `${value()}%` : w().valueLabel}
                </Text>
              </View>
            );
          }}
        </If>
      </View>
    </View>
  );
}

function Detail(props: { entry: Entry; mode: Mode; now: number }) {
  const w = () => props.entry[1];
  const timing = computed(() => {
    const win = w(),
      now = props.now,
      label = clock(win);
    const seconds = win.resetAt ? Math.ceil((win.resetAt - now) / 1000) : win.resetAfterSeconds;
    const pace = win.disablePace
      ? null
      : helpers.calculatePace(win.usedPercent, win.resetAt, win.windowSeconds, windowName(props.entry));
    const remaining =
      seconds == null
        ? ''
        : seconds <= 0
        ? t('usageInsights.limits.resettingSoon')
        : t('usageInsights.limits.resetsIn', { time: helpers.formatRemainingTime(seconds) });
    const status = !pace
      ? ''
      : t(
          pace.status === 'exhausted'
            ? 'usageInsights.pace.exhausted'
            : pace.status === 'too-fast'
            ? 'usageInsights.pace.fast'
            : pace.status === 'slightly-fast'
            ? 'usageInsights.pace.elevated'
            : 'usageInsights.pace.onTrack'
        );
    return [label, remaining, status].filter(Boolean).join(' · ');
  });
  return (
    <View class={mobile ? 'gap-1 border-t border-border pt-2' : 'gap-1 pt-1'}>
      <View class="flex-row justify-between gap-2">
        <Text class="flex-1 text-xs text-foreground">{windowName(props.entry)}</Text>
        <Text class="text-xs font-semibold text-foreground" style={{ maxWidth: '55%' }}>
          {usageValueLabel(w(), props.mode)}
        </Text>
      </View>
      <If when={!!timing()}>
        <Text class="text-xs text-muted-foreground">{timing()}</Text>
      </If>
    </View>
  );
}

function Brand(props: { card: QuotaCard }) {
  return (
    <UsageBrandTile
      providerID={props.card.result.upstreamProviderId || props.card.id}
      size={28}
      dark={colorScheme() === 'dark'}
      ink={token('foreground')}
      border={token('border')}
    />
  );
}

function Account(props: { card: QuotaCard; index: number; handle?: JSX.Element; grid: GridProps }) {
  const s = props.grid.owner.store,
    expanded = signal(false);
  const card = () => props.card,
    result = () => card().result,
    row = () => card().rows[props.index];
  const windows = computed(() => row()?.windows ?? []),
    summaries = computed(() => quotaSummaries(windows()));
  const grouped = () => card().rows.length > 1;
  const models = () => (props.index === 0 ? card().models : []);
  const target = computed(() => {
    const account = row();
    if (account?.account && (account.user?.trim() || card().rows.length > 1)) {
      return resolveMagpieRefreshTarget(result(), account);
    }
    return resolveMagpieRefreshTarget(result());
  });
  const busy = () => isMagpieTargetRefreshing(s.usage().refreshingItems, target());
  const updated = () =>
    formatTimeForLocale(row()?.readAt || result().fetchedAt, nativeTimeFormat() ?? 'auto', intlLocale(), { fallback: '' });
  const suffix = () => `${card().id}${props.index === 0 ? '' : `-${row()?.id}`}`;
  const details = () => windows().length + models().length;
  const compact = () => !expanded() && details() > 0;
  const subtitle = computed(() => quotaAccountSubtitle(result(), props.index, compact()));
  const freshness = computed(() =>
    [row()?.stale ? t('usageInsights.cached') : '', updated() ? t('usageInsights.status.updatedAt', { time: updated() }) : '']
      .filter(Boolean)
      .join(' · ')
  );
  return (
    <View
      class={mobile ? 'border-border' : 'bg-card'}
      style={mobile ? { borderTopWidth: props.index ? 0.5 : 0, paddingTop: props.index ? 9 : 0, gap: grouped() ? 7 : 8 }
        : { padding: 13, borderRadius: 12, gap: 11 }}
    >
      <View class="flex-row items-center gap-2">
        <If when={mobile && !grouped()}>
          <Brand card={card()} />
        </If>
        <View class="flex-1 min-w-0" style={{ gap: mobile ? 1 : 4 }}>
          <If when={mobile && !grouped()}>
            <Text
              class="text-base font-semibold text-foreground"
              style={{ fontSize: 14, numberOfLines: compact() ? 1 : undefined }}
            >
              {compact() ? compactQuotaTitle(result()) : result().providerName}
            </Text>
          </If>
          <If when={!!subtitle().identity}>
            <Text
              testID={`${prefix()}-limit-account-${suffix()}`}
              class={!mobile || grouped() ? 'text-sm font-semibold text-foreground' : 'text-sm text-muted-foreground'}
              style={
                mobile
                  ? { fontSize: grouped() ? 13 : 12, numberOfLines: compact() && !grouped() ? 1 : undefined, textOverflow: 'ellipsis' }
                  : { fontSize: 13, fontWeight: '500', numberOfLines: compact() ? 1 : undefined, textOverflow: 'ellipsis' }
              }
            >
              {subtitle().identity}
              {mobile && !grouped() && subtitle().extra ? ` · ${subtitle().extra}` : ''}
            </Text>
          </If>
          <If when={grouped() || !mobile || !details()}>
            <Text class="text-xs text-muted-foreground" style={mobile ? undefined : { fontSize: 11 }}>
              {[(grouped() || !mobile) && subtitle().extra, freshness()].filter(Boolean).join(' · ')}
            </Text>
          </If>
        </View>
        <If when={target()}>
          {(targetValue) => (
            <Button
              testID={`${prefix()}-limit-refresh-${suffix()}`}
              disabled={busy() || !props.grid.active}
              accessibilityLabel={t('usageInsights.actions.refreshProvider', {
                provider: subtitle().identity || result().providerName,
              })}
              class={mobile ? 'size-8 rounded-full items-center justify-center bg-muted' : 'size-6 rounded-md items-center justify-center hover:bg-accent'}
              onPress={() => props.grid.refresh(targetValue())}
            >
              <View class={busy() && props.grid.active && !reduceMotion() ? 'animate-spin' : undefined}>
                <Icon name={busy() ? 'loader-4' : 'refresh'} size={14} />
              </View>
            </Button>
          )}
        </If>
        {props.handle}
        <If when={!mobile && details() > 0}>
          <Button testID={`${prefix()}-limit-expand-${suffix()}`} accessibilityState={{ expanded: expanded() }}
            class="flex-row items-center gap-1 px-1 h-6 rounded-md hover:bg-accent" onPress={() => expanded.set(!expanded())}>
            <Text class="text-muted-foreground" style={{ fontSize: 11 }}>{t('usageInsights.details')} {details()}</Text>
            <Icon name={expanded() ? 'arrow-up-s' : 'arrow-down-s'} size={13} color={token('muted-foreground')} />
          </Button>
        </If>
      </View>
      <If when={!!row()?.error || (!result().ok && !row()?.account)}>
        <Text class="text-xs text-destructive">{t('usageInsights.limits.fetchFailed')}</Text>
      </If>
      <If when={!!row()?.balance && !windows().some(([, w]) => w.valueLabel === row()?.balance)}>
        <Text class="text-sm font-semibold text-foreground">
          {t('quota.window.creditsBalance')} · {row()?.balance}
        </Text>
      </If>
      <If when={!details() && !row()?.balance && !row()?.error && result().ok}>
        <Text class="text-xs text-muted-foreground">{t('usageInsights.limits.noActiveWindow')}</Text>
      </If>
      <Each of={summaries()} key={(item) => item.pool || item.main[0]}>
        {(item) => <Balance item={item()} mode={s.limitsDisplayMode()} />}
      </Each>
      <If when={details() > 0}>
        <If when={mobile}>
          <Button
            testID={`${prefix()}-limit-expand-${suffix()}`}
            accessibilityState={{ expanded: expanded() }}
            class={grouped() ? 'flex-row items-center gap-2' : 'flex-row items-center gap-2 border-t border-border'}
            style={{ minHeight: 31, paddingTop: 3 }}
            onPress={() => expanded.set(!expanded())}
          >
            <Text class="flex-1 text-xs text-muted-foreground">
              {t('usageInsights.details')} · {details()}
            </Text>
            <If when={!grouped()}>
              <Text class="text-muted-foreground" style={{ fontSize: 11 }}>{freshness()}</Text>
            </If>
            <Icon name={expanded() ? 'arrow-up-s' : 'arrow-down-s'} size={15} />
          </Button>
        </If>
        <If when={expanded()}>
          <If when={!mobile && result().providerName !== compactQuotaTitle(result())}>
            <Text class="text-xs text-muted-foreground">{result().providerName}</Text>
          </If>
          <Each of={windows()} key={(entry) => entry[0]}>
            {(entry) => <Detail entry={entry()} mode={s.limitsDisplayMode()} now={s.usage().now} />}
          </Each>
          <Each of={models()} key={(model) => model[0]}>
            {(model) => (
              <View class="gap-2">
                <Text class="text-sm font-semibold text-foreground">{model()[0]}</Text>
                <Each of={Object.entries(model()[1].windows)} key={(entry) => entry[0]}>
                  {(entry) => <Detail entry={entry()} mode={s.limitsDisplayMode()} now={s.usage().now} />}
                </Each>
              </View>
            )}
          </Each>
        </If>
      </If>
    </View>
  );
}

export function UsageQuotaGrid(props: GridProps) {
  const s = props.owner.store;
  const ids = computed(() => props.cards().map((card) => card.id));
  const { Item } = createUsageOrder(
    ids,
    () => props.active && !s.usage().writing && !s.usage().refreshing && !s.usage().recovery && !!s.usage().settings,
    (from, to) => {
      void props.owner.moveProvider(from, to);
    },
    props.orderScroll,
    true
  );
  const width = () => quotaCardWidth(props.width);
  const heights = new Map<string, number>();
  const revision = signal(0);
  const layout = computed(() => {
    if (mobile || width() === '100%') return null;
    revision();
    return quotaLayout(ids(), heights, props.width);
  });
  const measure = (id: string, height: number) => {
    if (height <= 0 || heights.get(id) === height) return;
    heights.set(id, height);
    revision.set(revision() + 1);
  };
  return (
    <View style={{ gap: 10 }}>
      <If when={s.usage().preferenceFailed}>
        <Text class="text-xs text-destructive">{t('settings.usage.page.state.preferenceUnconfirmed')}</Text>
      </If>
      <View class="flex-row flex-wrap items-start" style={{ height: layout()?.height, rowGap: mobile ? 8 : 12, columnGap: props.width >= 1060 ? 12 : 10 }}>
        <Each of={props.cards()} key={(card) => card.id}>
          {(card) => (
            <Item id={card().id} handleID={`${card().id}-0`} label={card().result.providerName} width={width()} placement={layout()?.positions.get(card().id)}>
              {(handle) => (
                <View
                  testID={`${prefix()}-limit-card-${card().id}`}
                  onLayout={mobile ? undefined : (e) => measure(card().id, e.bounds.size.height)}
                  class={mobile ? 'bg-card border-border' : 'bg-muted'}
                  style={mobile ? { borderRadius: 16, padding: 12, paddingBottom: 7, borderWidth: 0.5, gap: 6 }
                    : { borderRadius: 18, padding: 8, gap: 8 }}
                >
                  <If when={!mobile || card().rows.length > 1} else={<Account card={card()} index={0} grid={props} handle={handle} />}>
                    <View class="flex-row items-center gap-2" style={mobile ? undefined : { paddingLeft: 5, paddingTop: 2 }}>
                      <Brand card={card()} />
                      <Text class="flex-1 text-sm font-semibold text-foreground">{compactQuotaTitle(card().result)}</Text>
                      <If when={!mobile && card().rows.length > 1}><Text class="text-xs text-muted-foreground">{card().rows.length}</Text></If>
                      {handle}
                    </View>
                    <If when={card().rows.length > 0} else={<Account card={card()} index={0} grid={props} />}>
                      <Each of={card().rows} key={(row) => row.id}>
                        {(_, index) => <Account card={card()} index={index()} grid={props} />}
                      </Each>
                    </If>
                  </If>
                </View>
              )}
            </Item>
          )}
        </Each>
      </View>
    </View>
  );
}
