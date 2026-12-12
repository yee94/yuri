import { mobilePressClass } from './mobile-press-motion';
import { computed, lifecycle, locale, reduceMotion, signal, Text, token, View } from 'nsh';
import { Button } from 'nsh/base';
import { formatTimeForLocale } from '../ui/src/lib/time-format-core';
import type { UsageWindow } from '../ui/src/types/quota';
import { headerQuotaReset, type HeaderQuotaSnapshot } from './chat-header-quota';
import { HeaderProviderLogo } from './chat-header-provider-logo';
import { Icon } from './Icon';
import { language, t } from './i18n';
import { SettingsErrorToast } from './settings-controls';
import { createUsageQuotaHelpers } from './settings-usage-quota';
import { UsageRingGrid } from './usage-ring-grid';
import { NativeToast } from './error-notice';

const intlLocale = () => language() === 'system' ? locale() : language();
const { formatWindowLabel, isUnlimitedOnly } = createUsageQuotaHelpers({
  t, formatTimeForPreference: (time, pref, opts) => formatTimeForLocale(time, pref, intlLocale(), opts),
  formatDateTimeForPreference: (time, pref, opts) => new Date(time).toLocaleString(intlLocale(), { ...opts, hour12: pref === 'auto' ? opts.hour12 : pref === '12h' }),
});

export function ChatSessionUsage(props: { snapshot: HeaderQuotaSnapshot; active: boolean; onRefresh: () => Promise<void>; onRefreshMagpieItem?: (refreshKey: string) => Promise<boolean> }) {
  const snapshot = () => props.snapshot, manualRefresh = signal(false), showProgress = () => snapshot().loading && (!snapshot().loaded || manualRefresh());
  const animate = () => props.active && lifecycle() === 'active' && !reduceMotion();
  const groups = computed(() => snapshot().groups.filter(g => !(g.error && !g.rows.length) && !isUnlimitedOnly(g.rows.map(r => r.window))));
  const failed = () => snapshot().errors.length > 0 || snapshot().groups.some(g => !!g.error), refreshingKeys = () => snapshot().refreshingKeys ?? [];
  const reset = (w: UsageWindow) => headerQuotaReset(w, snapshot().timeFormat, Date.now(), intlLocale(), (count, unit) => t('sessions.scheduledTasks.dialog.relativeTime.inDuration', { duration: new Intl.NumberFormat(intlLocale(), { style: 'unit', unit, unitDisplay: 'long' }).format(count) }));

  return <View testID="chat-quota-panel" class="rounded-2xl bg-muted px-3">
    <NativeToast testID="chat-quota-error" active={props.active} message={groups().some(g => g.rows.some(r => !!r.accountError)) ? { kind: 'error', title: t('settings.providers.quota.loadFailed') } : null} />
    <View class="min-h-11 flex-row items-center gap-3">
      <Icon name="timer" size={17} color={token('muted-foreground')} />
      <Text role="header" class="flex-1 text-sm text-muted-foreground">{t('mobile.header.metadata.usage')}</Text>
      <If when={groups().length > 0}><Text class="text-xs text-muted-foreground">{t(snapshot().displayMode === 'remaining' ? 'header.services.remaining' : 'header.services.used')}</Text></If>
      <Button testID="chat-quota-refresh" class={`size-11 items-center justify-center rounded-full ${mobilePressClass('icon')}`} disabled={!props.active || snapshot().loading} accessibilityLabel={t('chat.workStatus.usage.refresh')} onPress={() => { manualRefresh.set(true); void props.onRefresh().finally(() => manualRefresh.set(false)); }}><View class={showProgress() && animate() ? 'animate-spin' : undefined}><Icon name={showProgress() ? 'loader-4' : 'refresh'} size={16} color={token('muted-foreground')} /></View></Button>
    </View>
    <If when={snapshot().loaded && !groups().length}><Text class="pb-2 text-xs text-muted-foreground">{t(failed() ? 'settings.providers.quota.loadFailed' : 'header.services.noRateLimits')}</Text></If>
    <Each of={groups()} key={g => g.id}>{group => {
      const multi = () => group().rows.some(r => !!r.accountHeading), cardKey = () => !multi() && props.onRefreshMagpieItem ? group().refreshKey ?? null : null;
      const busy = () => { const k = cardKey(); return !!k && refreshingKeys().includes(k); };
      return <View class="py-2.5 gap-2">
        <View class="flex-row items-center gap-3">
          <HeaderProviderLogo providerID={group().id} />
          <Text class="flex-1 min-w-0 text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{group().name}</Text>
          <If when={!group().rows.length}><Text class="text-xs text-muted-foreground" style={{ maxWidth: '60%' }}>{t('header.services.noRateLimitsReported')}</Text></If>
          <If when={!!cardKey()}><Button testID={`chat-quota-refresh-${group().id}`} class={`items-center justify-center rounded-full disabled:opacity-45 ${mobilePressClass('icon')}`} style={{ width: 28, height: 28, flexShrink: 0 }} disabled={!props.active || busy()} accessibilityLabel={t('usageInsights.actions.refreshProvider', { provider: group().name })} onPress={() => { const k = cardKey(); if (k) void props.onRefreshMagpieItem?.(k); }}><View class={busy() && animate() ? 'animate-spin' : undefined}><Icon name={busy() ? 'loader-4' : 'refresh'} size={14} color={token('muted-foreground')} /></View></Button></If>
        </View>
        <If when={group().rows.length > 0}>
          <UsageRingGrid layout="chat-header" testIDPrefix={`chat-quota-${group().id}`} displayMode={snapshot().displayMode} active={props.active}
            items={group().rows.map(r => ({ ...r, label: formatWindowLabel(r.label), stale: r.stale || !!group().error || !!r.accountError }))} formatReset={reset} resetsAt={when => t('header.services.resetsAt', { when })} staleLabel={t('chat.questionDelegate.stale')}
            canRefreshSection={multi() && props.onRefreshMagpieItem ? s => !!s.refreshKey : undefined}
            isSectionRefreshing={s => !!s.refreshKey && (refreshingKeys().includes(s.refreshKey) || (!!group().refreshKey && refreshingKeys().includes(group().refreshKey!)))}
            sectionRefreshLabel={s => t('usageInsights.actions.refreshAccount', { account: s.heading || group().name })}
            onRefreshSection={multi() && props.onRefreshMagpieItem ? s => { if (props.active && s.refreshKey) void props.onRefreshMagpieItem?.(s.refreshKey); } : undefined} />
        </If>
      </View>;
    }}</Each>
    <SettingsErrorToast testID="chat-quota-item-error" title={snapshot().itemError} />
  </View>;
}
