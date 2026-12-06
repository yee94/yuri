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
  t,
  formatTimeForPreference: (time, preference, options) => formatTimeForLocale(time, preference, intlLocale(), options),
  formatDateTimeForPreference: (time, preference, options) => new Date(time).toLocaleString(intlLocale(), {
    ...options, hour12: preference === 'auto' ? options.hour12 : preference === '12h',
  }),
});

export function ChatSessionUsage(props: {
  snapshot: HeaderQuotaSnapshot;
  active: boolean;
  onRefresh: () => Promise<void>;
  onRefreshMagpieItem?: (refreshKey: string) => Promise<boolean>;
}) {
  const snapshot = () => props.snapshot;
  const manualRefresh = signal(false);
  const showProgress = () => snapshot().loading && (!snapshot().loaded || manualRefresh());
  const animate = () => props.active && lifecycle() === 'active' && !reduceMotion();
  const groups = computed(() => snapshot().groups.filter(group => !(group.error && !group.rows.length) && !isUnlimitedOnly(group.rows.map(row => row.window))));
  const failed = () => snapshot().errors.length > 0 || snapshot().groups.some(group => !!group.error);
  const hasAccountError = () => groups().some(group => group.rows.some(row => !!row.accountError));
  const refreshingKeys = () => snapshot().refreshingKeys ?? [];
  const reset = (window: UsageWindow) => headerQuotaReset(window, snapshot().timeFormat, Date.now(), intlLocale(), (count, unit) =>
    t('sessions.scheduledTasks.dialog.relativeTime.inDuration', { duration: new Intl.NumberFormat(intlLocale(), { style: 'unit', unit, unitDisplay: 'long' }).format(count) }));

  return <View testID="chat-quota-panel" class="rounded-2xl bg-muted px-3">
    <NativeToast testID="chat-quota-error" active={props.active} message={hasAccountError() ? { kind: 'error', title: t('settings.providers.quota.loadFailed') } : null} />
    <View class="min-h-11 flex-row items-center gap-3">
      <Icon name="timer" size={17} color={token('muted-foreground')} />
      <Text role="header" class="flex-1 text-sm text-muted-foreground">{t('mobile.header.metadata.usage')}</Text>
      <If when={groups().length > 0}><Text class="text-xs text-muted-foreground">{t(snapshot().displayMode === 'remaining' ? 'header.services.remaining' : 'header.services.used')}</Text></If>
      <Button testID="chat-quota-refresh" class="size-11 items-center justify-center rounded-full active:bg-accent"
        disabled={!props.active || snapshot().loading} accessibilityLabel={t('chat.workStatus.usage.refresh')}
        onPress={() => { manualRefresh.set(true); void props.onRefresh().finally(() => manualRefresh.set(false)); }}>
        <View class={showProgress() && animate() ? 'animate-spin' : undefined}>
          <Icon name={showProgress() ? 'loader-4' : 'refresh'} size={16} color={token('muted-foreground')} />
        </View>
      </Button>
    </View>
    <If when={snapshot().loaded && !groups().length}>
      <Text class="pb-2 text-xs text-muted-foreground">{t(failed() ? 'settings.providers.quota.loadFailed' : 'header.services.noRateLimits')}</Text>
    </If>
    <Each of={groups()} key={group => group.id}>{group => {
      const multiAccount = () => group().rows.some(row => !!row.accountHeading);
      const cardRefreshKey = () => (!multiAccount() && props.onRefreshMagpieItem ? group().refreshKey ?? null : null);
      const cardBusy = () => {
        const key = cardRefreshKey();
        return !!key && refreshingKeys().includes(key);
      };
      return <View class="py-2.5 gap-2">
        <View class="flex-row items-center gap-3">
          <HeaderProviderLogo providerID={group().id} />
          <Text class="flex-1 min-w-0 text-sm font-medium text-foreground" style={{ numberOfLines: 1 }}>{group().name}</Text>
          <If when={!group().rows.length}><Text class="text-xs text-muted-foreground" style={{ maxWidth: '60%' }}>{t('header.services.noRateLimitsReported')}</Text></If>
          <If when={!!cardRefreshKey()}>
            <Button
              testID={`chat-quota-refresh-${group().id}`}
              class="items-center justify-center rounded-full active:bg-accent disabled:opacity-45"
              style={{ width: 28, height: 28, flexShrink: 0 }}
              disabled={!props.active || cardBusy()}
              accessibilityLabel={t('usageInsights.actions.refreshProvider', { provider: group().name })}
              onPress={() => {
                const key = cardRefreshKey();
                if (key) void props.onRefreshMagpieItem?.(key);
              }}
            >
              <View class={cardBusy() && animate() ? 'animate-spin' : undefined}>
                <Icon name={cardBusy() ? 'loader-4' : 'refresh'} size={14} color={token('muted-foreground')} />
              </View>
            </Button>
          </If>
        </View>
        <If when={group().rows.length > 0}>
          <UsageRingGrid layout="chat-header" testIDPrefix={`chat-quota-${group().id}`} displayMode={snapshot().displayMode} active={props.active}
            items={group().rows.map(row => ({ ...row, label: formatWindowLabel(row.label), stale: row.stale || !!group().error || !!row.accountError }))}
            formatReset={reset} resetsAt={when => t('header.services.resetsAt', { when })} staleLabel={t('chat.questionDelegate.stale')}
            canRefreshSection={multiAccount() && props.onRefreshMagpieItem ? section => !!section.refreshKey : undefined}
            isSectionRefreshing={section => !!section.refreshKey && (refreshingKeys().includes(section.refreshKey) || (!!group().refreshKey && refreshingKeys().includes(group().refreshKey!)))}
            sectionRefreshLabel={section => t('usageInsights.actions.refreshAccount', { account: section.heading || group().name })}
            onRefreshSection={multiAccount() && props.onRefreshMagpieItem ? section => {
              if (props.active && section.refreshKey) void props.onRefreshMagpieItem?.(section.refreshKey);
            } : undefined}
          />
        </If>
      </View>;
    }}</Each>
    <SettingsErrorToast testID="chat-quota-item-error" title={snapshot().itemError} />
  </View>;
}
