import { locale, reduceMotion, Text, token, View } from 'nsh';
import { NativeProviderLogo } from './provider-logo';
import { Icon } from './Icon';
import { language, t } from './i18n';
import { formatTimeForLocale } from '../ui/src/lib/time-format-core';
import { headerQuotaReset, type HeaderQuotaSnapshot } from './chat-header-quota';
import { UsageRingGrid } from './usage-ring-grid';
import { createUsageQuotaHelpers } from './settings-usage-quota';

const intlLocale = () => language() === 'system' ? locale() : language();
const { formatWindowLabel, isUnlimitedOnly } = createUsageQuotaHelpers({
  t,
  formatTimeForPreference: (timestamp, preference, options) => formatTimeForLocale(timestamp, preference, intlLocale(), options),
  formatDateTimeForPreference: (timestamp, preference, options) => new Date(timestamp).toLocaleString(intlLocale(), { ...options, hour12: preference === 'auto' ? options.hour12 : preference === '12h' }),
});

export function HeaderQuotaPanel(props: { snapshot?: HeaderQuotaSnapshot }) {
  const groups = () => (props.snapshot?.groups ?? []).filter(group =>
    !(group.error && group.rows.length === 0) && !isUnlimitedOnly(group.rows.map(row => row.window)));
  const resetLabel = (window: Parameters<typeof headerQuotaReset>[0]) => {
    const locale = intlLocale();
    return headerQuotaReset(window, props.snapshot?.timeFormat || 'auto', Date.now(), locale, (count, unit) => {
      const duration = new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'long' }).format(count);
      return t('sessions.scheduledTasks.dialog.relativeTime.inDuration', { duration });
    });
  };
  return <If when={props.snapshot?.loading || groups().length > 0}><View testID="chat-quota-panel" class="pt-2.5">
    <View class="flex-row items-center gap-3 px-2.5 pb-1.5">
      <Icon name="timer" size={18} /><Text class="text-sm text-muted-foreground flex-1">{t('mobile.header.metadata.usage')}</Text>
      <View class="flex-row items-center gap-1.5">
        <If when={props.snapshot?.loading}>
          <View testID="chat-quota-refreshing" accessible role="progressbar" accessibilityLabel={t('common.loading')} class={reduceMotion() ? undefined : 'animate-spin'}>
            <Icon name="refresh" size={14} color={token('muted-foreground')} />
          </View>
        </If>
        <Text class="text-sm text-muted-foreground">{t(props.snapshot?.displayMode === 'remaining' ? 'header.services.remaining' : 'header.services.used')}</Text>
      </View>
    </View>
    <View class="gap-1.5"><Each of={groups()} key={group => group.id}>{group => <View class="rounded-xl bg-muted p-2.5 gap-2">
      <View class="flex-row items-center gap-2">
        <NativeProviderLogo providerID={group().id} size={16} />
        <Text class="text-sm font-medium text-foreground flex-1" style={{ numberOfLines: 1 }}>{group().name}</Text>
        <If when={!group().rows.length}><Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1, maxWidth: '60%' }}>{t('header.services.noRateLimitsReported')}</Text></If>
      </View>
      <If when={group().rows.length > 0}>
        <UsageRingGrid
          layout="chat-header"
          testIDPrefix={`chat-quota-${group().id}`}
          items={group().rows.map(row => ({
            key: row.key,
            window: row.window,
            accountHeading: row.accountHeading,
            subtitle: row.subtitle,
            label: formatWindowLabel(row.label),
            fullLabel: row.subtitle ? `${row.subtitle} · ${formatWindowLabel(row.label)}` : undefined,
          }))}
          displayMode={props.snapshot?.displayMode || 'usage'}
          formatReset={resetLabel}
          resetsAt={when => t('header.services.resetsAt', { when })}
          staleLabel={t('chat.questionDelegate.stale')}
        />
      </If>
    </View>}</Each></View>
  </View></If>;
}
