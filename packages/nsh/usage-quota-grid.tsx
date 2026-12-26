import { computed, Image, locale, platform, reduceMotion, signal, Text, View, type JSX, type Signal } from 'nsh';
import { Button, Progress } from 'nsh/base';
import { colorScheme, token } from './appearance-colors';
import { nativeTimeFormat } from './appearance';
import { language, t } from './i18n';
import { Icon } from './Icon';
import { UsageBrandTile } from './usage-brand-mark';
import { createUsageOrder } from './usage-order';
import { quotaAccountSubtitle, quotaCardWidth, quotaRemaining, quotaSummaries, quotaTone } from './usage-dashboard-core';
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
type Entry = [string, UsageWindow];
type Mode = 'remaining' | 'usage';
type Owner = ReturnType<typeof createUsageInsightsController>;
type GridProps = {
  dragging: Signal<boolean>;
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
    <View class="gap-3">
      <View class="flex-row items-center gap-3">
        <If when={v() !== null}>
          <View
            accessible
            role="progressbar"
            accessibilityLabel={title()}
            accessibilityValue={{ min: 0, max: 100, now: v() ?? 0 }}
            class="items-center justify-center"
            style={{ width: 74, height: 74 }}
          >
            <Image accessible={false} fadeDuration={0} src={src()} style={{ width: 74, height: 74 }} />
            <Text
              style={{
                position: 'absolute',
                fontWeight: '700',
                fontVariant: ['tabular-nums'],
                fontSize: 17,
                color: colorScheme() === 'dark' ? tone(main()) : token('foreground'),
              }}
            >
              {v()}%
            </Text>
          </View>
        </If>
        <View class="flex-1 min-w-0 gap-1">
          <Text class="text-sm font-semibold text-foreground">{title()}</Text>
          <If when={!!main().valueLabel || v() === null}>
            <Text class="text-sm text-foreground">{main().valueLabel || '—'}</Text>
          </If>
          <If when={!!reset()}>
            <Text class="text-xs text-muted-foreground">{t('settings.usage.page.window.resets', { time: reset() })}</Text>
          </If>
        </View>
      </View>
      <If when={props.item.secondary}>
        {(entry) => {
          const w = () => entry()[1],
            value = () => percent(w(), props.mode);
          return (
            <View class="flex-row items-center gap-2">
              <Text class="text-xs text-muted-foreground" style={{ flexShrink: 1 }}>
                {windowName(entry()).replace(/^.* · /, '')}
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
    <View class="gap-1 border-t border-border pt-2">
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

function Account(props: { card: QuotaCard; index: number; first: boolean; handle?: JSX.Element; grid: GridProps }) {
  const s = props.grid.owner.store,
    expanded = signal(false);
  const card = () => props.card,
    result = () => card().result,
    row = () => card().rows[props.index];
  const windows = computed(() => row()?.windows ?? []),
    summaries = computed(() => quotaSummaries(windows()));
  const models = () => (props.first ? card().models : []);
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
  const suffix = () => `${card().id}${props.first ? '' : `-${row()?.id}`}`;
  const subtitle = computed(() => quotaAccountSubtitle(result(), props.index));
  const details = () => windows().length + models().length;
  return (
    <View
      testID={`${prefix()}-limit-card-${suffix()}`}
      class="bg-card border-border"
      style={{ borderRadius: 22, padding: 16, borderWidth: 0.5, gap: 14 }}
    >
      <View class="flex-row items-center gap-2">
        <UsageBrandTile
          providerID={result().upstreamProviderId || card().id}
          size={34}
          dark={colorScheme() === 'dark'}
          ink={token('foreground')}
          border={token('border')}
        />
        <View class="flex-1 min-w-0 gap-1">
          <Text class="text-base font-semibold text-foreground" style={{ numberOfLines: 2 }}>
            {result().providerName}
          </Text>
          <If when={!!subtitle().identity}>
            <Text testID={`${prefix()}-limit-account-${suffix()}`} class="text-sm text-muted-foreground">
              {subtitle().identity}
            </Text>
          </If>
          <Text class="text-xs text-muted-foreground">
            {[
              subtitle().extra,
              row()?.stale ? t('settings.usage.magpie.cached') : '',
              updated() ? t('usageInsights.status.updatedAt', { time: updated() }) : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </Text>
        </View>
        <If when={target()}>
          {(targetValue) => (
            <Button
              testID={`${prefix()}-limit-refresh-${suffix()}`}
              disabled={busy() || !props.grid.active}
              accessibilityLabel={t('usageInsights.actions.refreshProvider', { provider: result().providerName })}
              class="size-8 rounded-full items-center justify-center bg-muted"
              onPress={() => props.grid.refresh(targetValue())}
            >
              <View class={busy() && props.grid.active && !reduceMotion() ? 'animate-spin' : undefined}>
                <Icon name={busy() ? 'loader-4' : 'refresh'} size={14} />
              </View>
            </Button>
          )}
        </If>
        {props.handle}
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
        <Button
          testID={`${prefix()}-limit-expand-${suffix()}`}
          accessibilityState={{ expanded: expanded() }}
          class="flex-row items-center gap-2 border-t border-border pt-2"
          onPress={() => expanded.set(!expanded())}
        >
          <Text class="flex-1 text-xs text-muted-foreground">
            {t('usageInsights.details')} · {details()}
          </Text>
          <Icon name={expanded() ? 'arrow-up-s' : 'arrow-down-s'} size={15} />
        </Button>
        <If when={expanded()}>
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
  const cells = computed(() =>
    props
      .cards()
      .flatMap((card) =>
        Array.from({ length: Math.max(1, card.rows.length) }, (_, index) => ({
          card,
          index,
          key: JSON.stringify([card.id, card.rows[index]?.id, index]),
        }))
      )
  );
  const ids = computed(() => (props.cards().length > 1 ? cells().map((cell) => cell.key) : []));
  const { Item } = createUsageOrder(
    ids,
    () => props.active && !s.usage().writing && !s.usage().refreshing && !s.usage().recovery && !!s.usage().settings,
    (from, to) => {
      const source = cells().find((cell) => cell.key === from)?.card.id;
      const destination = cells().find((cell) => cell.key === to)?.card.id;
      if (source && destination && source !== destination) void props.owner.moveProvider(source, destination);
    },
    true,
    props.dragging
  );
  const width = () => quotaCardWidth(props.width);
  return (
    <View style={{ gap: 10 }}>
      <If when={s.usage().preferenceFailed}>
        <Text class="text-xs text-destructive">{t('settings.usage.page.state.preferenceUnconfirmed')}</Text>
      </If>
      <View class="flex-row flex-wrap items-start" style={{ rowGap: 12, columnGap: props.width >= 1060 ? 12 : 10 }}>
        <Each of={cells()} key={(cell) => cell.key}>
          {(cell) => (
            <Item
              id={cell().key}
              handleID={`${cell().card.id}-${cell().index}`}
              label={cell().card.result.providerName}
              width={width()}
            >
              {(handle) => <Account card={cell().card} index={cell().index} first={cell().index === 0} grid={props} handle={handle} />}
            </Item>
          )}
        </Each>
      </View>
    </View>
  );
}
