import { cleanup, colorScheme, computed, effect, lifecycle, locale, reduceMotion, Scroll, signal, token, Text, untracked, View, type ScrollRef } from 'nsh';
import { Button, Progress } from 'nsh/base';
import { language, t } from './i18n';
import { nativeAppearance, nativeTimeFormat } from './appearance';
import { Icon } from './Icon';
import { HeaderProviderLogo } from './chat-header-provider-logo';
import { formatTimeForLocale } from '../ui/src/lib/time-format-core';
import type { QuotaProviderId, UsageWindow } from '../ui/src/types/quota';
import { quotaProviders } from '../ui/src/lib/quota/providers';
import {
  isMagpieTargetRefreshing,
  resolveMagpieRefreshTarget,
  type MagpieRefreshTarget,
} from '../ui/src/lib/quota/magpieRefresh';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { SettingsConfirmButton, SettingsErrorToast, SettingsField, SettingsGroup, SettingsRow, SettingsSelect, SettingsSheetLoading, SettingsSwitch, SettingsTextInput, SettingsToggleRow, SettingsValue, settingsPageContent, settingsPageLifetime, settingsPullToRefresh } from './settings-controls';
import { SettingsTarget } from './settings-target';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { createSettingsTargetNavigation } from './settings-search-core';
import { createSettingsUsage, usageAccountRows, usageHeaderProviders, usageModelGroups, usageModelSelection, usageRefreshInterval, usageValueLabel, type UsageState } from './settings-usage-core';
import { createUsageQuotaHelpers } from './settings-usage-quota';
import { usageSemanticPalette, type UsagePalette } from './settings-usage-palette';
import { UsageRingGrid } from './usage-ring-grid';

// Like Web's non-persisted quota store, only the selected identity survives page remounts.
let rememberedProvider: QuotaProviderId | null = null;

const intlLocale = () => language() === 'system' ? locale() : language();
const helpers = createUsageQuotaHelpers({
  t,
  formatTimeForPreference: (timestamp, preference, options) => formatTimeForLocale(timestamp, preference, intlLocale(), options),
  formatDateTimeForPreference: (timestamp, preference, options) => new Date(timestamp).toLocaleString(intlLocale(), { ...options, hour12: options.hour ? preference === '12h' ? true : preference === '24h' ? false : undefined : options.hour12 }),
});

function UsageWindowRow(props: { id: string; title: string; window: UsageWindow; mode: 'usage' | 'remaining'; now: number; subtitle?: string; selected?: boolean; disabled?: boolean; predictions: boolean; palette: UsagePalette; separated?: boolean; onChange?: (enabled: boolean) => void }) {
  const percent = computed(() => helpers.clampPercent(props.mode === 'remaining' ? props.window.remainingPercent : props.window.usedPercent));
  const reset = computed(() => { props.now; return helpers.formatQuotaResetLabel(props.window.resetAt, props.window.resetAfterFormatted ?? props.window.resetAtFormatted, nativeTimeFormat() ?? 'auto'); });
  const pace = computed(() => { props.now; return props.window.disablePace ? null : helpers.calculatePace(props.window.usedPercent ?? null, props.window.resetAt ?? null, props.window.windowSeconds ?? null, props.title); });
  const expected = computed(() => { const value = pace(); if (!value || value.dailyAllocationPercent === null) return null; const used = helpers.calculateExpectedUsagePercent(value.elapsedRatio); return props.mode === 'remaining' ? 100 - used : used; });
  const tone = computed(() => helpers.resolveUsageTone(props.window.usedPercent ?? (props.mode === 'remaining' ? props.window.remainingPercent : null)));
  const paceColor = computed(() => pace()?.status === 'on-track' ? props.palette.safe : pace()?.status === 'slightly-fast' ? props.palette.warning : props.palette.critical);
  const paceLabel = computed(() => t(pace()?.status === 'on-track' ? 'settings.usage.pace.status.onTrack' : pace()?.status === 'slightly-fast' ? 'settings.usage.pace.status.slightlyFast' : pace()?.status === 'too-fast' ? 'settings.usage.pace.status.tooFast' : 'settings.usage.pace.status.usedUp'));
  const countdown = computed(() => {
    if (!props.window.disablePace || !props.window.resetAt || !Number.isFinite(props.window.resetAt)) return '';
    const minutes = Math.max(0, Math.ceil((props.window.resetAt - props.now) / 60000));
    return [{ unit: 'day', value: Math.floor(minutes / 1440) }, { unit: 'hour', value: Math.floor((minutes % 1440) / 60) }, { unit: 'minute', value: minutes % 60 }]
      .filter(({ unit, value }) => value > 0 || unit === 'minute' && minutes === 0)
      .map(({ unit, value }) => new Intl.NumberFormat(intlLocale(), { style: 'unit', unit, unitDisplay: 'long' }).format(value)).join(' ');
  });
  const title = () => helpers.formatWindowLabel(props.title);
  return <SettingsRow testID={`usage-window-${props.id}`} label={title()} description={props.subtitle} separated={props.separated} footer={
    <View class="gap-2">
      <If when={percent() !== null}><View class="relative"><Progress testID={`usage-progress-${props.id}`} value={percent()!} accessibilityLabel={title()} trackClass="h-1.5 rounded-full bg-border" indicatorClass="h-full" indicatorStyle={{ backgroundColor: tone() === 'critical' ? props.palette.critical : tone() === 'warn' ? props.palette.warning : props.palette.safe }} /><If when={expected() !== null && expected()! > 0 && expected()! < 100}><View class="absolute top-0 h-1.5 w-0.5 bg-foreground" style={{ left: `${expected()!}%` }} /></If></View><Text class="text-xs text-muted-foreground">{t(props.mode === 'remaining' ? 'vscodeLayout.quota.mode.remaining' : 'vscodeLayout.quota.mode.used')}</Text></If>
      <If when={!!reset()}><Text testID={`usage-reset-${props.id}`} class="text-xs text-muted-foreground">{t('settings.usage.page.window.resets', { time: reset() })}{countdown() ? ` (${countdown()})` : ''}</Text></If>
      <If when={props.predictions && !!pace()}><View class="flex-row items-center gap-2"><Text class="flex-1 text-xs text-muted-foreground">{pace()!.isExhausted ? '' : t('settings.usage.pace.rate', { rate: pace()!.paceRateText })}</Text><Text class="text-xs" style={{ color: paceColor() }}>{pace()!.isExhausted ? `${t('settings.usage.pace.status.usedUp')}${t('settings.usage.pace.waitSeparator')}${helpers.formatRemainingTime(pace()!.remainingSeconds)}` : t('settings.usage.pace.prediction', { prediction: pace()!.predictText })}</Text><View class="size-2 rounded-full" style={{ backgroundColor: paceColor() }} accessibilityLabel={paceLabel()} /></View></If>
    </View>
  }>
    <View testID={`usage-value-${props.id}`} class="shrink min-w-0"><SettingsValue numeric>{usageValueLabel(props.window, props.mode)}</SettingsValue></View>
    <If when={!!props.onChange}><SettingsSwitch testID={`usage-model-${props.id}`} checked={props.selected === true} disabled={props.disabled} onChange={enabled => props.onChange?.(enabled)} accessibilityLabel={t('settings.usage.page.options.showInHeaderAria')} /></If>
  </SettingsRow>;
}

/** Native Settings controls; projection, request budget and mutation recovery share one page owner. */
export function SettingsUsage(props: SettingsCallbacks & SettingsRoute & { directory?: string; active?: boolean; dependencies?: Omit<Parameters<typeof createSettingsUsage>[0], 'changed'> }) {
  const lifetime = settingsPageLifetime(() => props.active !== false && lifecycle() === 'active');
  const initialOperation = lifetime.operation();
  const owner = createSettingsUsage({ selectedProviderId: props.entity ?? rememberedProvider, defaultsEnabled: !!props.entity, displayClock: !!props.entity, ...(props.dependencies ?? { send: initialOperation?.request ?? (async () => { throw new Error('Runtime changed'); }), current: initialOperation?.current ?? (() => false), directory: props.directory }), onSelectedProvider: provider => { rememberedProvider = provider; }, changed: next => state.set(next) });
  const state = signal<UsageState>(owner.state()), collapsed = signal<Record<string, boolean>>({});
  lifetime.observeOperation(operation => { if (!props.dependencies) owner.replaceLane(operation); });
  const manualMagpie = signal(false), magpieDraft = signal<string | null>(null);
  let scroll!: ScrollRef;
  const navigation = createSettingsTargetNavigation(() => scroll, lifetime.current, () => lifetime.operation()?.current ?? (() => false), androidNavigationHeaderTopInset);
  const selected = computed(() => state().results.find(result => result.providerId === (state().selectedProviderId ?? props.entity)));
  const palette = computed(() => usageSemanticPalette(nativeAppearance.current(), colorScheme()));
  const displaySettings = computed(() => ({ ...(state().settings ?? {}), ...(state().draft ?? {}) }));
  const selectedModels = computed(() => new Set(selected() ? usageModelSelection(displaySettings(), selected()!) : []));
  const headerProviders = computed(() => usageHeaderProviders(displaySettings(), state().results));
  const mode = () => state().settings?.usageDisplayMode === 'remaining' ? 'remaining' as const : 'usage' as const;
  const pageActive = () => props.active !== false && lifecycle() === 'active';
  const disabled = () => !state().settings || state().writing || state().refreshing || state().recovery || props.active === false || lifecycle() !== 'active';
  const updated = (timestamp: number | null | undefined) => t('settings.usage.page.header.lastUpdated', { time: timestamp && Number.isFinite(timestamp) ? formatTimeForLocale(timestamp, nativeTimeFormat() ?? 'auto', intlLocale()) : '-' });
  const groups = computed(() => selected() ? usageModelGroups(selected()!) : []);
  const accounts = computed(() => selected() ? usageAccountRows(selected()!) : []);
  const hasWindows = computed(() => accounts().some(row => row.windows.length) || groups().length > 0);
  const providerSummaries = computed(() => quotaProviders(state().results).map(provider => {
    const result = state().results.find(result => result.providerId === provider.id);
    const values = Object.values(result?.usage?.windows ?? {}).map(window => window.usedPercent).filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    return { ...provider, configured: result?.configured === true, tone: helpers.resolveUsageTone(values.length ? Math.max(...values) : null) };
  }));
  const magpieCount = computed(() => state().magpieSources.reduce((sum, source) => sum + source.resultCount, 0));
  async function saveMagpie() {
    const operation = lifetime.operation();
    if (!props.dependencies && !operation?.current()) return;
    const captured = magpieDraft(), value = (captured ?? String(state().settings?.magpieUsageUrl ?? '')).trim();
    await owner.setPreference({ magpieUsageUrl: value });
    if ((props.dependencies ? props.dependencies.current() : operation?.current()) && magpieDraft() === captured && state().settings?.magpieUsageUrl === value && !state().draft) magpieDraft.set(null);
  }
  effect(() => {
    const visible = props.active !== false && lifecycle() === 'active' && (props.dependencies ? props.dependencies.current() : lifetime.current());
    untracked(() => owner.setActive(visible));
    if (!visible) return;
  });
  cleanup(() => owner.dispose());
  return <View class="flex-1"><Scroll testID="usage-scroll" ref={scroll} onScroll={navigation.onScroll} class="flex-1" contentStyle={settingsPageContent()} onScrollDragEnd={settingsPullToRefresh(() => { if (!state().writing) void owner.refresh(); })}>
    <If when={!!props.entity}>
      <View class="flex-row items-center justify-between gap-3">
        <If when={!!selected()}>
          <HeaderProviderLogo providerID={selected()!.providerId} />
          <View class="flex-1 min-w-0 gap-1">
            <Text class="text-base text-foreground">{t('settings.usage.page.header.providerUsage', { provider: selected()!.providerName })}</Text>
            <Text class="text-xs text-muted-foreground">{updated(selected()!.fetchedAt)}</Text>
          </View>
          <If when={selected()!.source === 'magpie' && (selected()!.usage?.accounts?.length ?? 0) <= 1 && !!resolveMagpieRefreshTarget(selected()!)}>
            {(() => {
              const target = () => (selected() ? resolveMagpieRefreshTarget(selected()!) : null);
              const busy = () => isMagpieTargetRefreshing(state().refreshingItems, target());
              return <Button
                testID={`usage-provider-refresh-${selected()!.providerId}`}
                class="items-center justify-center rounded-full active:bg-accent disabled:opacity-45"
                style={{ width: 32, height: 32, flexShrink: 0 }}
                disabled={disabled() || !target() || busy()}
                accessibilityLabel={t('usageInsights.actions.refreshProvider', { provider: selected()!.providerName })}
                onPress={() => {
                  const nextTarget = target();
                  if (nextTarget) void owner.refreshMagpieItem(nextTarget);
                }}
              >
                <View class={busy() && pageActive() && !reduceMotion() ? 'animate-spin' : undefined}>
                  <Icon name={busy() ? 'loader-4' : 'refresh'} size={16} color={token('muted-foreground')} />
                </View>
              </Button>;
            })()}
          </If>
        </If>
      </View>
    </If>
    <If when={!props.entity}><SettingsGroup testID="usage-preferences" label={t('settings.usage.sidebar.title')}>
      <SettingsToggleRow testID="usage-auto-refresh" label={t('settings.usage.sidebar.field.autoRefresh')} accessibilityLabel={t('settings.usage.sidebar.actions.toggleAutoRefreshAria')} checked={displaySettings().usageAutoRefresh === true} disabled={disabled()} onChange={enabled => { void owner.setPreference({ usageAutoRefresh: enabled }); }} />
      <SettingsRow label={t('settings.usage.sidebar.field.refreshInterval')} separated>
        <SettingsSelect testID="usage-refresh-interval" label={t('settings.usage.sidebar.field.refreshInterval')} value={String(usageRefreshInterval(displaySettings()))} disabled={disabled() || displaySettings().usageAutoRefresh !== true} items={[{ value: '30000', title: new Intl.NumberFormat(intlLocale(), { style: 'unit', unit: 'second', unitDisplay: 'short' }).format(30) }, { value: '60000', title: new Intl.NumberFormat(intlLocale(), { style: 'unit', unit: 'minute', unitDisplay: 'short' }).format(1) }, { value: '300000', title: new Intl.NumberFormat(intlLocale(), { style: 'unit', unit: 'minute', unitDisplay: 'short' }).format(5) }]} onChange={value => { void owner.setPreference({ usageRefreshIntervalMs: Number(value) }); }} />
      </SettingsRow>
      <SettingsRow label={t('settings.usage.sidebar.field.display')} separated>
        <SettingsSelect testID="usage-display-mode" label={t('settings.usage.sidebar.field.display')} value={displaySettings().usageDisplayMode === 'remaining' ? 'remaining' : 'usage'} disabled={disabled()} items={[{ value: 'usage', title: t('settings.usage.sidebar.field.displayModeUsage') }, { value: 'remaining', title: t('settings.usage.sidebar.field.displayModeRemaining') }]} onChange={value => { if (value === 'usage' || value === 'remaining') void owner.setPreference({ usageDisplayMode: value }); }} />
      </SettingsRow>
      <SettingsToggleRow testID="usage-predictions" label={t('settings.usage.sidebar.field.showPredictions')} checked={displaySettings().usageShowPredValues === true} disabled={disabled()} separated onChange={enabled => { void owner.setPreference({ usageShowPredValues: enabled }); }} />
    </SettingsGroup>
    <SettingsTarget id="usage.magpie" target={props.target} onReveal={navigation.reveal}><SettingsGroup label="Magpie" actions={
      <SettingsConfirmButton testID="usage-magpie-save" label={t('settings.usage.magpie.save')} disabled={disabled() || magpieDraft() === null || magpieDraft() === String(state().settings?.magpieUsageUrl ?? '')} onPress={() => { void saveMagpie(); }} />
    }>
      <SettingsRow description={magpieCount() > 0 ? t('settings.usage.magpie.connected', { count: magpieCount() }) : t('settings.usage.magpie.description')} layout="stacked">
        <If when={!!state().errors.magpie || state().magpieSources.some(source => source.identified && source.error)}><Text class="text-xs text-muted-foreground">{t('settings.usage.magpie.unavailable')}</Text></If>
      </SettingsRow>
      <SettingsRow separated layout="stacked">
        <Button testID="usage-magpie-manual" class="min-h-9 flex-row items-center gap-2" onPress={() => manualMagpie.set(!manualMagpie())}><Text class="flex-1 text-sm text-foreground">{t('settings.usage.magpie.manual')}</Text><Icon name={manualMagpie() ? 'arrow-down-s' : 'arrow-right-s'} size={16} /></Button>
      </SettingsRow>
      <If when={manualMagpie()}><SettingsRow label={t('settings.usage.magpie.url')} separated layout="stacked">
        <SettingsTextInput testID="usage-magpie-url" accessibilityLabel={t('settings.usage.magpie.url')} value={magpieDraft() ?? String(state().settings?.magpieUsageUrl ?? '')} disabled={disabled()} autoCapitalize="none" autoCorrect={false} onChange={value => magpieDraft.set(value)} />
      </SettingsRow></If>
    </SettingsGroup></SettingsTarget>
    <SettingsGroup><Each of={providerSummaries()} key={provider => provider.id}>{(provider, index) => <SettingsRow layout="flush" separated={index() > 0}>
      <Button testID={`usage-provider-${provider().id}`} class={`min-h-12 px-3.5 flex-row items-center gap-2 ${state().selectedProviderId === provider().id ? 'bg-accent' : ''}`} onPress={() => { owner.selectProvider(provider().id); props.onOpen({ page: 'usage', entity: provider().id }); }}><View class={provider().configured ? 'size-2.5 rounded-full' : 'size-2.5 rounded-full bg-muted-foreground opacity-40'} style={{ backgroundColor: provider().configured ? provider().tone === 'critical' ? palette().critical : provider().tone === 'warn' ? palette().warning : palette().safe : undefined }} /><HeaderProviderLogo providerID={provider().id} /><Text class="flex-1 text-sm text-foreground">{provider().name}</Text><If when={!provider().configured}><Text class="text-xs text-muted-foreground">{t('settings.usage.sidebar.status.notSet')}</Text></If></Button>
    </SettingsRow>}</Each></SettingsGroup></If>
    <If when={!!props.entity && !selected() && !state().refreshing}><SettingsField label={t('settings.usage.page.state.noData')} /></If>
    <If when={!!props.entity && !!selected()}>
      <SettingsTarget id="usage.header-menu" target={props.target} onReveal={navigation.reveal}><SettingsGroup description={t('settings.usage.page.options.showInHeaderTooltip')}>
        <SettingsToggleRow testID="usage-header-toggle" label={t('settings.usage.page.options.showInHeader')} accessibilityLabel={t('settings.usage.page.options.showInHeaderAria')} checked={headerProviders().includes(selected()!.providerId)} disabled={disabled()} onChange={enabled => { void owner.selectHeader(selected()!.providerId, enabled); }} />
      </SettingsGroup></SettingsTarget>
      <If when={!selected()!.configured}><SettingsField label={t('settings.usage.page.state.providerNotConfiguredTitle')} description={t('settings.usage.page.state.providerNotConfiguredDescription')} descriptionPlacement="outside" /></If>
      <If when={selected()!.configured && !selected()!.ok && !!selected()!.error}><SettingsField label={t('settings.usage.page.state.refreshFailedTitle')} description={selected()!.error} descriptionPlacement="outside" /></If>
      <Each of={accounts()} key={account => account.id}>{account => {
        const accountTarget = (): MagpieRefreshTarget | null => {
          const current = selected();
          if (!current || current.source !== 'magpie' || (current.usage?.accounts?.length ?? 0) <= 1 || !account().account) return null;
          return resolveMagpieRefreshTarget(current, account());
        };
        const accountBusy = () => isMagpieTargetRefreshing(state().refreshingItems, accountTarget());
        return <SettingsGroup testID={`usage-account-${account().id}`} label={account().name} actions={
          <If when={!!accountTarget()}>
            <Button
              testID={`usage-account-refresh-${account().id}`}
              class="items-center justify-center rounded-full active:bg-accent disabled:opacity-45"
              style={{ width: 28, height: 28, flexShrink: 0 }}
              disabled={disabled() || accountBusy()}
              accessibilityLabel={t('usageInsights.actions.refreshAccount', { account: account().name || account().user })}
              onPress={() => {
                const nextTarget = accountTarget();
                if (nextTarget) void owner.refreshMagpieItem(nextTarget);
              }}
            >
              <View class={accountBusy() && pageActive() && !reduceMotion() ? 'animate-spin' : undefined}>
                <Icon name={accountBusy() ? 'loader-4' : 'refresh'} size={14} color={token('muted-foreground')} />
              </View>
            </Button>
          </If>
        }>
        <If when={account().account}><SettingsRow layout="stacked" description={[account().user, account().plan, account().from].filter(Boolean).join(' · ')}>
          <If when={!!account().readAt}><Text class="text-xs text-muted-foreground">{updated(account().readAt)}</Text></If>
          <If when={account().stale}><Text testID={`usage-stale-${account().id}`} class="text-xs text-muted-foreground">{t('settings.usage.magpie.cached')}</Text></If>
          <If when={!!account().error}><Text class="text-xs text-muted-foreground">{t('settings.usage.page.state.refreshFailedTitle')}</Text></If>
        </SettingsRow></If>
        <If when={account().windows.length > 0}><SettingsRow layout="stacked" separated={account().account}><UsageRingGrid testIDPrefix={`usage-account-${account().id}`} active={pageActive()} items={account().windows.map(([key, window]) => ({ key: `${account().id}:${key}`, label: helpers.formatWindowLabel(account().account ? window.label ?? key : key), window }))} displayMode={mode()} now={state().now} formatReset={window => helpers.formatQuotaResetLabel(window.resetAt, window.resetAfterFormatted ?? window.resetAtFormatted, nativeTimeFormat() ?? 'auto')} resetsAt={when => t('header.services.resetsAt', { when })} staleLabel={t('settings.usage.magpie.cached')} /></SettingsRow></If>
        <Each of={account().windows} key={entry => entry[0]}>{entry => <UsageWindowRow separated id={`${account().id}:${entry()[0]}`} title={account().account ? entry()[1].label ?? entry()[0] : entry()[0]} window={entry()[1]} mode={mode()} now={state().now} predictions={state().settings?.usageShowPredValues === true} palette={palette()} />}</Each>
      </SettingsGroup>;
      }}</Each>
      <If when={groups().length > 0}><SettingsTarget id="usage.model-quotas" target={props.target} onReveal={navigation.reveal}><SettingsGroup label={t('settings.usage.page.section.modelQuotas')}><Each of={groups()} key={group => group.id}>{(group, index) => <>
        <SettingsRow separated={index() > 0}>
          <Button testID={`usage-family-${group().id}`} class="min-h-9 flex-1 flex-row items-center gap-2" onPress={() => collapsed.set({ ...collapsed(), [group().id]: !collapsed()[group().id] })}><Text class="flex-1 text-sm text-foreground">{group().label ?? t('settings.usage.page.section.otherModels')}</Text><Text class="text-xs text-muted-foreground">({group().models.length})</Text><Icon name={collapsed()[group().id] ? 'arrow-right-s' : 'arrow-down-s'} size={16} /></Button>
        </SettingsRow>
        <If when={!collapsed()[group().id]}><Each of={group().models} key={model => model.id}>{model => <UsageWindowRow separated id={model().id} title={model().windows[0][0]} subtitle={model().name} window={model().windows[0][1]} mode={mode()} now={state().now} predictions={state().settings?.usageShowPredValues === true} palette={palette()} selected={selectedModels().has(model().id)} disabled={disabled()} onChange={enabled => { void owner.selectModel(selected()!.providerId, model().id, enabled); }} />}</Each></If>
      </>}</Each></SettingsGroup></SettingsTarget></If>
      <If when={selected()!.configured && !!selected()!.usage && !hasWindows()}><SettingsField label={t('settings.usage.page.state.noQuotaWindowsTitle')} description={t('settings.usage.page.state.noQuotaWindowsDescription')} descriptionPlacement="outside" /></If>
    </If>
  </Scroll><If when={state().refreshing}><SettingsSheetLoading active={pageActive()} /></If>
    <SettingsErrorToast testID="usage-feedback" title={state().settingsFailed || Object.keys(state().errors).length ? t('settings.usage.page.state.refreshFailedTitle') : state().preferenceFailed ? t('settings.usage.page.state.preferenceUnconfirmed') : null}
      description={Object.keys(state().errors).join(' · ')} /></View>;
}
