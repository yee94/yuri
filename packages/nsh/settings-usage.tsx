import { cleanup, computed, effect, lifecycle, locale, platform, Scroll, Text, untracked, View, type ScrollRef } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { Button, Progress } from 'nsh/base';
import { language, t } from './i18n';
import { nativeAppearance, nativeTimeFormat } from './appearance';
import { Icon } from './Icon';
import { UsageBrandTile } from './usage-brand-mark';
import { createUsageOrder } from './usage-order';
import { formatTimeForLocale } from '../ui/src/lib/time-format-core';
import type { QuotaProviderId, UsageWindow } from '../ui/src/types/quota';
import { orderedUsageProviders, lowQuotaPercent } from './settings-usage-core';
import { isMagpieTargetRefreshing, resolveMagpieRefreshTarget, type MagpieRefreshTarget } from '../ui/src/lib/quota/magpieRefresh';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { createStore, SettingsConfirmButton, SettingsErrorToast, SettingsField, SettingsGroup, SettingsInputRow, SettingsRow, SettingsSelectRow, SettingsSheetLoading, SettingsSpinner, SettingsSwitch, SettingsToggleRow, SettingsValue, settingsPageContent, settingsPageLifetime, settingsPullToRefresh, settingsWideSurface } from './settings-controls';
import { SettingsTarget } from './settings-target';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { createSettingsTargetNavigation } from './settings-search-core';
import { createSettingsUsage, usageAccountRows, usageHeaderProviders, usageModelGroups, usageModelSelection, usageRefreshInterval, usageValueLabel, type UsageState } from './settings-usage-core';
import { createUsageQuotaHelpers } from './settings-usage-quota';
import { usageSemanticPalette, type UsagePalette } from './settings-usage-palette';
import { createHostUsageQuotaCache, usageHostCacheKeyFromLane } from './usage-insights-cache';
import { UsageRingGrid } from './usage-ring-grid';

// Like Web's non-persisted quota store, only the selected identity survives page remounts.
let rememberedProvider: QuotaProviderId | null = null;
const intlLocale = () => language() === 'system' ? locale() : language();
const helpers = createUsageQuotaHelpers({
  t, formatTimeForPreference: (ts, pref, opts) => formatTimeForLocale(ts, pref, intlLocale(), opts),
  formatDateTimeForPreference: (ts, pref, opts) => new Date(ts).toLocaleString(intlLocale(), { ...opts, hour12: opts.hour ? (pref === '12h' ? true : pref === '24h' ? false : undefined) : opts.hour12 }),
});
const fmtUnit = (value: number, unit: 'second' | 'minute' | 'hour' | 'day', unitDisplay: 'short' | 'long' = 'short') => new Intl.NumberFormat(intlLocale(), { style: 'unit', unit, unitDisplay }).format(value);

function UsageWindowRow(props: { id: string; title: string; window: UsageWindow; mode: 'usage' | 'remaining'; now: number; subtitle?: string; selected?: boolean; disabled?: boolean; predictions: boolean; palette: UsagePalette; separated?: boolean; onChange?: (enabled: boolean) => void }) {
  const percent = computed(() => helpers.clampPercent(props.mode === 'remaining' ? props.window.remainingPercent : props.window.usedPercent));
  const reset = computed(() => { props.now; return helpers.formatQuotaResetLabel(props.window.resetAt, props.window.resetAfterFormatted ?? props.window.resetAtFormatted, nativeTimeFormat() ?? 'auto'); });
  const pace = computed(() => { props.now; return props.window.disablePace ? null : helpers.calculatePace(props.window.usedPercent ?? null, props.window.resetAt ?? null, props.window.windowSeconds ?? null, props.title); });
  const expected = computed(() => { const v = pace(); if (!v || v.dailyAllocationPercent === null) return null; const used = helpers.calculateExpectedUsagePercent(v.elapsedRatio); return props.mode === 'remaining' ? 100 - used : used; });
  const tone = computed(() => helpers.resolveUsageTone(props.window.usedPercent ?? (props.mode === 'remaining' ? props.window.remainingPercent : null)));
  const paceColor = computed(() => pace()?.status === 'on-track' ? props.palette.safe : pace()?.status === 'slightly-fast' ? props.palette.warning : props.palette.critical);
  const paceLabel = computed(() => t(pace()?.status === 'on-track' ? 'settings.usage.pace.status.onTrack' : pace()?.status === 'slightly-fast' ? 'settings.usage.pace.status.slightlyFast' : pace()?.status === 'too-fast' ? 'settings.usage.pace.status.tooFast' : 'settings.usage.pace.status.usedUp'));
  const countdown = computed(() => {
    if (!props.window.disablePace || !props.window.resetAt || !Number.isFinite(props.window.resetAt)) return '';
    const mins = Math.max(0, Math.ceil((props.window.resetAt - props.now) / 60000));
    return ([['day', Math.floor(mins / 1440)], ['hour', Math.floor((mins % 1440) / 60)], ['minute', mins % 60]] as const).filter(([u, v]) => v > 0 || u === 'minute' && mins === 0).map(([u, v]) => fmtUnit(v, u, 'long')).join(' ');
  });
  const title = () => helpers.formatWindowLabel(props.title);
  return <SettingsRow testID={`usage-window-${props.id}`} label={title()} description={props.subtitle} separated={props.separated} footer={
    <View class="gap-2">
      <If when={percent() !== null}><View class="relative"><Progress testID={`usage-progress-${props.id}`} value={percent()!} accessibilityLabel={title()} trackClass="h-1.5 rounded-full bg-border" indicatorClass="h-full" indicatorStyle={{ backgroundColor: tone() === 'critical' ? props.palette.critical : tone() === 'warn' ? props.palette.warning : props.palette.safe }} /><If when={expected() !== null && expected()! > 0 && expected()! < 100}><View class="absolute top-0 h-1.5 w-0.5 bg-foreground" style={{ left: `${expected()!}%` }} /></If></View><Text class="text-xs text-muted-foreground">{t(props.mode === 'remaining' ? 'vscodeLayout.quota.mode.remaining' : 'vscodeLayout.quota.mode.used')}</Text></If>
      <If when={!!reset()}><Text testID={`usage-reset-${props.id}`} class="text-xs text-muted-foreground">{t('settings.usage.page.window.resets', { time: reset() })}{countdown() ? ` (${countdown()})` : ''}</Text></If>
      <If when={props.predictions && !!pace()}><View class="flex-row items-center gap-2 min-w-0"><Text class="flex-1 min-w-0 text-xs text-muted-foreground" style={{ numberOfLines: 1, textOverflow: 'ellipsis' }}>{pace()!.isExhausted ? '' : t('settings.usage.pace.rate', { rate: pace()!.paceRateText })}</Text><Text class="shrink-0 text-xs" style={{ color: paceColor(), numberOfLines: 1 }}>{pace()!.isExhausted ? `${t('settings.usage.pace.status.usedUp')}${t('settings.usage.pace.waitSeparator')}${helpers.formatRemainingTime(pace()!.remainingSeconds)}` : t('settings.usage.pace.prediction', { prediction: pace()!.predictText })}</Text><View class="size-2 shrink-0 rounded-full" style={{ backgroundColor: paceColor() }} accessibilityLabel={paceLabel()} /></View></If>
    </View>
  }>
    <View testID={`usage-value-${props.id}`} class="shrink min-w-0"><SettingsValue numeric>{usageValueLabel(props.window, props.mode)}</SettingsValue></View>
    <If when={!!props.onChange}><SettingsSwitch testID={`usage-model-${props.id}`} checked={props.selected === true} disabled={props.disabled} onChange={e => props.onChange?.(e)} accessibilityLabel={t('settings.usage.page.options.showInHeaderAria')} /></If>
  </SettingsRow>;
}

function UsageRefreshButton(props: { testID: string; size: number; iconSize: number; busy: boolean; active: boolean; disabled: boolean; accessibilityLabel: string; onPress: () => void }) {
  return <Button testID={props.testID} class={platform?.desktop === true ? 'items-center justify-center rounded-md hover:bg-accent active:bg-accent disabled:opacity-45' : 'items-center justify-center rounded-full active:bg-accent disabled:opacity-45'} style={{ width: props.size, height: props.size, flexShrink: 0 }} disabled={props.disabled || props.busy} accessibilityLabel={props.accessibilityLabel} onPress={props.onPress}>
    <If when={props.busy} else={<Icon name="refresh" size={props.iconSize} color={token('muted-foreground')} />}><SettingsSpinner active={props.active} size={props.iconSize} color={token('muted-foreground')} /></If>
  </Button>;
}

/** Native Settings controls; projection, request budget and mutation recovery share one page owner. */
export function SettingsUsage(props: SettingsCallbacks & SettingsRoute & { directory?: string; active?: boolean; selectedEntity?: string; dependencies?: Omit<Parameters<typeof createSettingsUsage>[0], 'changed'> }) {
  const isDesktop = () => platform?.desktop === true;
  const lifetime = settingsPageLifetime(() => props.active !== false && lifecycle() === 'active'), initOp = lifetime.operation();
  const quotaCache = props.dependencies ? null : createHostUsageQuotaCache(usageHostCacheKeyFromLane(lifetime.identityKey));
  void quotaCache?.load();
  const owner = createSettingsUsage({ selectedProviderId: props.entity ?? rememberedProvider, defaultsEnabled: !!props.entity, displayClock: !!props.entity, ...(props.dependencies ?? { send: initOp?.request ?? (async () => { throw new Error('Runtime changed'); }), current: initOp?.current ?? (() => false), directory: props.directory, quotaCache }), onSelectedProvider: p => { rememberedProvider = p; }, changed: next => setS('usage', next) });
  const [s, setS] = createStore({ usage: owner.state() as UsageState, collapsed: {} as Record<string, boolean>, manualMagpie: false, magpieDraft: null as string | null });
  const state = s.usage;
  lifetime.observeOperation(op => { if (!props.dependencies) owner.replaceLane(op); });
  let scroll!: ScrollRef;
  const navigation = createSettingsTargetNavigation(() => scroll, lifetime.current, () => lifetime.operation()?.current ?? (() => false), androidNavigationHeaderTopInset);
  const selected = computed(() => state().results.find(r => r.providerId === (state().selectedProviderId ?? props.entity)));
  const palette = computed(() => usageSemanticPalette(nativeAppearance.current(), colorScheme()));
  const displaySettings = computed(() => ({ ...(state().settings ?? {}), ...(state().draft ?? {}) }));
  const selectedModels = computed(() => new Set(selected() ? usageModelSelection(displaySettings(), selected()!) : []));
  const headerProviders = computed(() => usageHeaderProviders(displaySettings(), state().results));
  const mode = () => state().settings?.usageDisplayMode === 'remaining' ? 'remaining' as const : 'usage' as const;
  const pageActive = () => props.active !== false && lifecycle() === 'active';
  const disabled = () => !state().settings || state().writing || state().refreshing || state().recovery || !pageActive();
  const updated = (ts: number | null | undefined) => t('settings.usage.page.header.lastUpdated', { time: ts && Number.isFinite(ts) ? formatTimeForLocale(ts, nativeTimeFormat() ?? 'auto', intlLocale()) : '-' });
  const groups = computed(() => selected() ? usageModelGroups(selected()!) : []), accounts = computed(() => selected() ? usageAccountRows(selected()!) : []);
  const hasWindows = computed(() => accounts().some(r => r.windows.length) || groups().length > 0);
  const providerSummaries = computed(() => {
    const byId = new Map(state().results.map(r => [r.providerId, r]));
    return orderedUsageProviders(state().writing ? displaySettings() : state().settings, state().results).map(p => ({ ...p, configured: !!byId.get(p.id)?.configured }));
  });
  const orderedIds = computed(() => providerSummaries().map(p => p.id));
  const { Item: OrderRow, dragging } = createUsageOrder(orderedIds, () => !disabled(), (from, to) => { void owner.moveProvider(from, to); });
  const brand = (id: string) => <UsageBrandTile providerID={id} size={27} dark={colorScheme() === 'dark'} ink={token('foreground')} border={token('border')} />;
  const magpieCount = computed(() => state().magpieSources.reduce((sum, src) => sum + src.resultCount, 0));
  async function saveMagpie() {
    const op = lifetime.operation();
    if (!props.dependencies && !op?.current()) return;
    const captured = s.magpieDraft(), val = (captured ?? String(state().settings?.magpieUsageUrl ?? '')).trim();
    await owner.setPreference({ magpieUsageUrl: val });
    if ((props.dependencies ? props.dependencies.current() : op?.current()) && s.magpieDraft() === captured && state().settings?.magpieUsageUrl === val && !state().draft) setS('magpieDraft', null);
  }
  effect(() => { const visible = pageActive() && (props.dependencies ? props.dependencies.current() : lifetime.current()); untracked(() => owner.setActive(visible)); });
  cleanup(() => owner.dispose());

  return <View class="flex-1"><Scroll scrollable={!dragging()} testID="usage-scroll" ref={scroll} onScroll={navigation.onScroll} class="flex-1" contentStyle={settingsPageContent()} onScrollDragEnd={settingsPullToRefresh(() => { if (!state().writing) void owner.refresh(); })}>
    <If when={!!props.entity}><View class="flex-row items-center justify-between gap-3"><If when={!!selected()}>
      {brand(selected()!.providerId)}
      <View class="flex-1 min-w-0 gap-1"><Text class="text-base text-foreground">{t('settings.usage.page.header.providerUsage', { provider: selected()!.providerName })}</Text><Text class="text-xs text-muted-foreground">{updated(selected()!.fetchedAt)}</Text></View>
      <If when={selected()!.source === 'magpie' && (selected()!.usage?.accounts?.length ?? 0) <= 1 && !!resolveMagpieRefreshTarget(selected()!)}>{(() => {
        const target = () => (selected() ? resolveMagpieRefreshTarget(selected()!) : null);
        return <UsageRefreshButton testID={`usage-provider-refresh-${selected()!.providerId}`} size={32} iconSize={16} busy={isMagpieTargetRefreshing(state().refreshingItems, target())} active={pageActive()} disabled={disabled() || !target()} accessibilityLabel={t('usageInsights.actions.refreshProvider', { provider: selected()!.providerName })} onPress={() => { const next = target(); if (next) void owner.refreshMagpieItem(next); }} />;
      })()}</If>
    </If></View></If>
    <If when={!props.entity}>
      <SettingsGroup testID="usage-preferences" label={t('settings.usage.sidebar.title')}>
        <SettingsSelectRow mobileSheet testID="usage-low-threshold" label={t('usageInsights.lowAlert')} value={String(lowQuotaPercent(displaySettings().usageLowQuotaPercent))} disabled={disabled()} items={[10,20,30].map(n => ({ value: String(n), title: `${n}%` }))} onChange={v => { void owner.setPreference({ usageLowQuotaPercent: Number(v) }); }}/>
        <SettingsToggleRow testID="usage-auto-refresh" label={t('settings.usage.sidebar.field.autoRefresh')} accessibilityLabel={t('settings.usage.sidebar.actions.toggleAutoRefreshAria')} checked={displaySettings().usageAutoRefresh === true} disabled={disabled()} onChange={e => { void owner.setPreference({ usageAutoRefresh: e }); }} />
        <SettingsSelectRow mobileSheet testID="usage-refresh-interval" label={t('settings.usage.sidebar.field.refreshInterval')} separated value={String(usageRefreshInterval(displaySettings()))} disabled={disabled() || displaySettings().usageAutoRefresh !== true} items={[{ value: '30000', title: fmtUnit(30, 'second') }, { value: '60000', title: fmtUnit(1, 'minute') }, { value: '300000', title: fmtUnit(5, 'minute') }]} onChange={v => { void owner.setPreference({ usageRefreshIntervalMs: Number(v) }); }} />
        <SettingsSelectRow mobileSheet testID="usage-display-mode" label={t('settings.usage.sidebar.field.display')} separated value={displaySettings().usageDisplayMode === 'remaining' ? 'remaining' : 'usage'} disabled={disabled()} items={[{ value: 'usage', title: t('settings.usage.sidebar.field.displayModeUsage') }, { value: 'remaining', title: t('settings.usage.sidebar.field.displayModeRemaining') }]} onChange={v => { if (v === 'usage' || v === 'remaining') void owner.setPreference({ usageDisplayMode: v }); }} />
        <SettingsToggleRow testID="usage-predictions" label={t('settings.usage.sidebar.field.showPredictions')} checked={displaySettings().usageShowPredValues === true} disabled={disabled()} separated onChange={e => { void owner.setPreference({ usageShowPredValues: e }); }} />
      </SettingsGroup>
      <SettingsTarget id="usage.magpie" target={props.target} onReveal={navigation.reveal}><SettingsGroup label="Magpie" actions={<SettingsConfirmButton testID="usage-magpie-save" label={t('settings.usage.magpie.save')} disabled={disabled() || s.magpieDraft() === null || s.magpieDraft() === String(state().settings?.magpieUsageUrl ?? '')} onPress={() => { void saveMagpie(); }} />}>
        <SettingsRow description={magpieCount() > 0 ? t('settings.usage.magpie.connected', { count: magpieCount() }) : t('settings.usage.magpie.description')} layout="stacked"><If when={!!state().errors.magpie || state().magpieSources.some(src => src.identified && src.error)}><Text class="text-xs text-muted-foreground">{t('settings.usage.magpie.unavailable')}</Text></If></SettingsRow>
        <SettingsRow separated layout="stacked"><Button testID="usage-magpie-manual" class={isDesktop() ? 'h-8 px-1.5 rounded-md hover:bg-accent flex-row items-center gap-2' : 'min-h-9 flex-row items-center gap-2'} onPress={() => setS('manualMagpie', !s.manualMagpie())}><Text class="flex-1 text-sm text-foreground">{t('settings.usage.magpie.manual')}</Text><Icon name={s.manualMagpie() ? 'arrow-down-s' : 'arrow-right-s'} size={16} /></Button></SettingsRow>
        <If when={s.manualMagpie()}><SettingsInputRow testID="usage-magpie-url" label={t('settings.usage.magpie.url')} separated layout="stacked" value={s.magpieDraft() ?? String(state().settings?.magpieUsageUrl ?? '')} disabled={disabled()} onChange={v => setS('magpieDraft', v)} /></If>
      </SettingsGroup></SettingsTarget>
      <SettingsGroup label={t('usageInsights.serviceOrder')} actions={<SettingsConfirmButton label={t('usageInsights.filters.reset')} disabled={disabled()} onPress={() => { void owner.resetOrder(); }} />}>
        <Each of={providerSummaries()} key={p => p.id}>{(p, i) => <OrderRow id={p().id} label={p().name}>{handle =>
          <SettingsRow layout="flush" separated={i() > 0}><View class="flex-row items-center bg-card">
            {handle}
            <Button testID={`usage-provider-${p().id}`} class={`flex-1 min-w-0 px-1 flex-row items-center gap-2 hover:bg-accent ${isDesktop() || settingsWideSurface() ? 'min-h-10' : 'min-h-12'} ${(props.selectedEntity ?? state().selectedProviderId) === p().id ? 'bg-accent' : ''}`} onPress={() => { owner.selectProvider(p().id); props.onOpen({ page: 'usage', entity: p().id }); }}>
              {brand(p().id)}<Text class="flex-1 min-w-0 text-sm text-foreground" style={{ numberOfLines: 2 }}>{p().name}</Text>
              <If when={!p().configured}><Text class="text-xs text-muted-foreground">{t('settings.usage.sidebar.status.notSet')}</Text></If>
            </Button>
            <Each of={[-1, 1]} key={step => step}>{step => <Button class="size-8 items-center justify-center disabled:opacity-30" disabled={disabled() || !orderedIds()[i()+step()]} accessibilityLabel={t(step()<0?'mobile.sessions.moveUpAria':'mobile.sessions.moveDownAria',{label:p().name})} onPress={() => { const to = orderedIds()[i()+step()]; if (to) void owner.moveProvider(p().id, to); }}><Icon name={step()<0?'arrow-up-s':'arrow-down-s'} size={15}/></Button>}</Each>
          </View></SettingsRow>
        }</OrderRow>}</Each>
      </SettingsGroup>
    </If>
    <If when={!!props.entity && !selected() && !state().refreshing}><SettingsField label={t('settings.usage.page.state.noData')} /></If>
    <If when={!!props.entity && !!selected()}>
      <SettingsTarget id="usage.header-menu" target={props.target} onReveal={navigation.reveal}><SettingsGroup description={t('settings.usage.page.options.showInHeaderTooltip')}><SettingsToggleRow testID="usage-header-toggle" label={t('settings.usage.page.options.showInHeader')} accessibilityLabel={t('settings.usage.page.options.showInHeaderAria')} checked={headerProviders().includes(selected()!.providerId)} disabled={disabled()} onChange={e => { void owner.selectHeader(selected()!.providerId, e); }} /></SettingsGroup></SettingsTarget>
      <If when={!selected()!.configured}><SettingsField label={t('settings.usage.page.state.providerNotConfiguredTitle')} description={t('settings.usage.page.state.providerNotConfiguredDescription')} descriptionPlacement="outside" /></If>
      <If when={selected()!.configured && !selected()!.ok && !!selected()!.error}><SettingsField label={t('settings.usage.page.state.refreshFailedTitle')} description={selected()!.error} descriptionPlacement="outside" /></If>
      <Each of={accounts()} key={a => a.id}>{account => {
        const accountTarget = (): MagpieRefreshTarget | null => { const cur = selected(); return cur && cur.source === 'magpie' && (cur.usage?.accounts?.length ?? 0) > 1 && account().account ? resolveMagpieRefreshTarget(cur, account()) : null; };
        return <SettingsGroup testID={`usage-account-${account().id}`} label={account().name} actions={<If when={!!accountTarget()}><UsageRefreshButton testID={`usage-account-refresh-${account().id}`} size={28} iconSize={14} busy={isMagpieTargetRefreshing(state().refreshingItems, accountTarget())} active={pageActive()} disabled={disabled()} accessibilityLabel={t('usageInsights.actions.refreshAccount', { account: account().name || account().user })} onPress={() => { const next = accountTarget(); if (next) void owner.refreshMagpieItem(next); }} /></If>}>
          <If when={account().account}><SettingsRow layout="stacked" description={[account().user, account().plan, account().from].filter(Boolean).join(' · ')}>
            <If when={!!account().readAt}><Text class="text-xs text-muted-foreground">{updated(account().readAt)}</Text></If>
            <If when={account().stale}><Text testID={`usage-stale-${account().id}`} class="text-xs text-muted-foreground">{t('settings.usage.magpie.cached')}</Text></If>
            <If when={!!account().error}><Text class="text-xs text-muted-foreground">{t('settings.usage.page.state.refreshFailedTitle')}</Text></If>
          </SettingsRow></If>
          <If when={account().windows.length > 0}><SettingsRow layout="stacked" separated={account().account}><UsageRingGrid testIDPrefix={`usage-account-${account().id}`} active={pageActive()} items={account().windows.map(([k, w]) => ({ key: `${account().id}:${k}`, label: helpers.formatWindowLabel(account().account ? w.label ?? k : k), window: w }))} displayMode={mode()} now={state().now} formatReset={w => helpers.formatQuotaResetLabel(w.resetAt, w.resetAfterFormatted ?? w.resetAtFormatted, nativeTimeFormat() ?? 'auto')} resetsAt={when => t('header.services.resetsAt', { when })} staleLabel={t('settings.usage.magpie.cached')} /></SettingsRow></If>
          <Each of={account().windows} key={e => e[0]}>{e => <UsageWindowRow separated id={`${account().id}:${e()[0]}`} title={account().account ? e()[1].label ?? e()[0] : e()[0]} window={e()[1]} mode={mode()} now={state().now} predictions={state().settings?.usageShowPredValues === true} palette={palette()} />}</Each>
        </SettingsGroup>;
      }}</Each>
      <If when={groups().length > 0}><SettingsTarget id="usage.model-quotas" target={props.target} onReveal={navigation.reveal}><SettingsGroup label={t('settings.usage.page.section.modelQuotas')}><Each of={groups()} key={g => g.id}>{(g, i) => <>
        <SettingsRow separated={i() > 0}><Button testID={`usage-family-${g().id}`} class={isDesktop() ? 'h-8 px-1.5 rounded-md hover:bg-accent flex-1 min-w-0 flex-row items-center gap-2' : 'min-h-9 flex-1 min-w-0 flex-row items-center gap-2'} onPress={() => setS('collapsed', { ...s.collapsed(), [g().id]: !s.collapsed()[g().id] })}><Text class="flex-1 min-w-0 text-sm text-foreground" style={{ numberOfLines: 1, textOverflow: 'ellipsis' }}>{g().label ?? t('settings.usage.page.section.otherModels')}</Text><Text class="shrink-0 text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>({g().models.length})</Text><Icon name={s.collapsed()[g().id] ? 'arrow-right-s' : 'arrow-down-s'} size={16} /></Button></SettingsRow>
        <If when={!s.collapsed()[g().id]}><Each of={g().models} key={m => m.id}>{m => <UsageWindowRow separated id={m().id} title={m().windows[0][0]} subtitle={m().name} window={m().windows[0][1]} mode={mode()} now={state().now} predictions={state().settings?.usageShowPredValues === true} palette={palette()} selected={selectedModels().has(m().id)} disabled={disabled()} onChange={e => { void owner.selectModel(selected()!.providerId, m().id, e); }} />}</Each></If>
      </>}</Each></SettingsGroup></SettingsTarget></If>
      <If when={selected()!.configured && !!selected()!.usage && !hasWindows()}><SettingsField label={t('settings.usage.page.state.noQuotaWindowsTitle')} description={t('settings.usage.page.state.noQuotaWindowsDescription')} descriptionPlacement="outside" /></If>
    </If>
  </Scroll><If when={state().refreshing}><SettingsSheetLoading active={pageActive()} /></If>
    <SettingsErrorToast testID="usage-feedback" title={state().settingsFailed || Object.keys(state().errors).length ? t('settings.usage.page.state.refreshFailedTitle') : state().preferenceFailed ? t('settings.usage.page.state.preferenceUnconfirmed') : null} description={Object.keys(state().errors).join(' · ')} /></View>;
}
