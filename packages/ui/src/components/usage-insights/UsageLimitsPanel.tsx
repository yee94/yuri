import React from 'react';
import { useEvent } from '@reactuses/core';
import { Icon } from '@/components/icon/Icon';
import { ProviderLogo } from '@/components/ui/ProviderLogo';
import { useI18n } from '@/lib/i18n';
import {
  calculatePace,
  clampPercent,
  formatQuotaResetClock,
  formatQuotaResetLabel,
  formatRemainingTime,
  formatWindowLabel,
  isUnlimitedOnly,
  quotaProviders,
} from '@/lib/quota';
import { orderQuotaProviders } from '@/lib/quota/providers';
import {
  magpieRefreshKey,
  resolveMagpieRefreshTarget,
  type MagpieRefreshTarget,
} from '@/lib/quota/magpieRefresh';
import { formatCompactQuotaValueLabel } from '@/lib/quota/compactValueLabel';
import { formatTimeForPreference } from '@/lib/timeFormat';
import { useQuotaStore } from '@/stores/useQuotaStore';
import { useUIStore } from '@/stores/useUIStore';
import type { ProviderResult, UsageWindow } from '@/types';
import { AnimatedNumber } from './UsageMotion';

type QuotaAccount = NonNullable<NonNullable<ProviderResult['usage']>['accounts']>[number];

type LimitsFilter = 'all' | 'low' | 'magpie';
type DisplayMode = 'usage' | 'remaining';

interface RankedWindow {
  key: string;
  label: string;
  window: UsageWindow;
  remainingPercent: number | null;
  usedPercent: number | null;
}

interface QuotaProviderCard {
  result: ProviderResult;
  primaryWindows: RankedWindow[];
  accounts: Array<{ account: QuotaAccount; windows: RankedWindow[] }>;
  modelCount: number;
  hasLowQuota: boolean;
  isMagpie: boolean;
}

function toRankedWindow(key: string, win: UsageWindow): RankedWindow {
  return {
    key,
    label: formatWindowLabel(win.label || key),
    window: win,
    remainingPercent: clampPercent(win.remainingPercent),
    usedPercent: clampPercent(win.usedPercent),
  };
}

function collectWindows(windows: Record<string, UsageWindow> | undefined): RankedWindow[] {
  return Object.entries(windows ?? {}).map(([key, win]) => toRankedWindow(key, win));
}

function shownPercentOf(entry: RankedWindow, mode: DisplayMode): number | null {
  const { remainingPercent, usedPercent } = entry;
  return mode === 'remaining'
    ? (remainingPercent ?? (usedPercent !== null ? 100 - usedPercent : null))
    : (usedPercent ?? (remainingPercent !== null ? 100 - remainingPercent : null));
}

function QuotaWindow({
  entry,
  displayMode,
  cardIndex,
  winIndex,
}: {
  entry: RankedWindow;
  displayMode: DisplayMode;
  cardIndex: number;
  winIndex: number;
}): React.ReactElement {
  const { t } = useI18n();
  const timeFormatPreference = useUIStore((state) => state.timeFormatPreference);
  const { window: win, label, remainingPercent, usedPercent } = entry;
  const shownPercent = shownPercentOf(entry, displayMode);
  const isLow = remainingPercent !== null && remainingPercent <= 20;

  const pace = React.useMemo(
    () => (win.disablePace ? null : calculatePace(usedPercent, win.resetAt, win.windowSeconds, entry.key)),
    [win.disablePace, usedPercent, win.resetAt, win.windowSeconds, entry.key],
  );

  let paceText: string | null = null;
  let paceTone: 'good' | 'warn' | 'critical' = 'good';
  if (pace) {
    if (pace.status === 'exhausted') {
      paceText = t('usageInsights.pace.exhausted');
      paceTone = 'critical';
    } else if (pace.status === 'too-fast' || pace.status === 'slightly-fast') {
      paceTone = pace.status === 'too-fast' ? 'critical' : 'warn';
      paceText = t(pace.status === 'too-fast' ? 'usageInsights.pace.fast' : 'usageInsights.pace.elevated');
      const ratePerSecond = pace.elapsedSeconds > 0 ? pace.usageRatio / pace.elapsedSeconds : 0;
      const secondsToExhaust = ratePerSecond > 0 ? (1 - pace.usageRatio) / ratePerSecond : Infinity;
      if (secondsToExhaust < pace.remainingSeconds) {
        paceText = `${paceText} · ${t('usageInsights.pace.exhaustIn', { time: formatRemainingTime(Math.round(secondsToExhaust)) })}`;
      }
    } else {
      paceText = t('usageInsights.pace.onTrack');
    }
  }

  let resetCountdown: string | null = null;
  if (win.resetAt) {
    const secs = Math.max(0, Math.round((win.resetAt - Date.now()) / 1000));
    resetCountdown = secs > 0 ? formatRemainingTime(secs) : t('usageInsights.limits.resettingSoon');
  } else if (typeof win.resetAfterSeconds === 'number' && win.resetAfterSeconds > 0) {
    resetCountdown = formatRemainingTime(win.resetAfterSeconds);
  } else {
    resetCountdown = win.resetAfterFormatted ?? null;
  }
  const resetClock = win.resetAt
    ? (formatQuotaResetClock(win.resetAt, timeFormatPreference)
      || formatQuotaResetLabel(win.resetAt, win.resetAtFormatted, timeFormatPreference))
    : (win.resetAtFormatted ?? null);

  const timeFill = pace
    ? Math.round((displayMode === 'remaining' ? 1 - pace.elapsedRatio : pace.elapsedRatio) * 100)
    : null;
  const delayBase = cardIndex * 55 + winIndex * 65;

  return (
    <div className={`us-qw${isLow ? ' is-warn' : ''}`}>
      <div className="us-qw-head">
        <span className="us-qw-name">{label}</span>
        {paceText ? <span className={`us-pace-pill is-${paceTone}`}>{paceText}</span> : null}
      </div>

      {shownPercent === null ? (
        <div className="us-qw-balance">
          <b title={win.valueLabel ?? undefined}>{win.valueLabel ? formatCompactQuotaValueLabel(win.valueLabel) : '—'}</b>
        </div>
      ) : (
        <>
          <div className="us-qw-num">
            <b><AnimatedNumber value={shownPercent} format={(n) => String(Math.round(n))} /></b>
            <i>%</i>
            <small title={win.valueLabel ?? undefined}>
              {displayMode === 'remaining' ? t('usageInsights.limits.leftShort') : t('usageInsights.limits.usedShort')}
              {win.valueLabel ? ` · ${formatCompactQuotaValueLabel(win.valueLabel)}` : ''}
            </small>
          </div>
          <div className="us-dual-track">
            <small>
              {displayMode === 'remaining' ? t('usageInsights.limits.leftShort') : t('usageInsights.limits.usedShort')}
            </small>
            <div
              className="us-ticks"
              role="progressbar"
              aria-label={label}
              aria-valuenow={shownPercent}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <u
                className="us-ticks-fill"
                style={{ width: `${shownPercent}%`, animationDelay: `${140 + delayBase}ms` }}
              />
            </div>
            {timeFill !== null ? (
              <>
                <small>{t('usageInsights.limits.trackTime')}</small>
                <div className="us-time-track" title={t('usageInsights.limits.elapsedCycleHint')}>
                  <u
                    className="us-time-fill"
                    style={{ width: `${timeFill}%`, animationDelay: `${210 + delayBase}ms` }}
                  />
                </div>
              </>
            ) : null}
          </div>
        </>
      )}

      {resetClock || resetCountdown ? (
        <div className="us-qw-reset">
          {resetClock ? <span>{resetClock}</span> : null}
          {resetCountdown ? (
            <em>{resetClock ? '· ' : ''}{t('usageInsights.limits.resetsIn', { time: resetCountdown })}</em>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function describeWindows(
  windows: Record<string, UsageWindow> | undefined,
  mode: DisplayMode,
  leftLabel: string,
  usedLabel: string,
): string {
  return Object.entries(windows ?? {})
    .map(([key, win]) => {
      const entry = toRankedWindow(key, win);
      const pct = shownPercentOf(entry, mode);
      if (pct === null) return win.valueLabel ? `${entry.label} ${win.valueLabel}` : null;
      return `${entry.label} ${mode === 'remaining' ? leftLabel : usedLabel} ${pct}%`;
    })
    .filter(Boolean)
    .join(' · ');
}

function QuotaWindows({ windows, displayMode, cardIndex }: {
  windows: RankedWindow[];
  displayMode: DisplayMode;
  cardIndex: number;
}): React.ReactElement {
  return (
    <div className="us-qc-windows">
      {windows.map((entry, winIndex) => (
        <QuotaWindow
          key={entry.key}
          entry={entry}
          displayMode={displayMode}
          cardIndex={cardIndex}
          winIndex={winIndex}
        />
      ))}
    </div>
  );
}

export function UsageLimitsPanel({
  onOpenUsageSettings,
}: {
  onOpenUsageSettings: () => void;
}): React.ReactElement {
  const { t } = useI18n();
  const results = useQuotaStore((state) => state.results);
  const providerOrder = useQuotaStore((state) => state.providerOrder);
  const isLoading = useQuotaStore((state) => state.isLoading);
  const error = useQuotaStore((state) => state.error);
  const magpieError = useQuotaStore((state) => state.magpieError);
  const isRefreshingMagpieItem = useQuotaStore((state) => state.isRefreshingMagpieItem);
  const displayMode = useQuotaStore((state) => state.displayMode);
  const setDisplayMode = useQuotaStore((state) => state.setDisplayMode);
  const fetchAllQuotas = useQuotaStore((state) => state.fetchAllQuotas);
  const refreshMagpieItem = useQuotaStore((state) => state.refreshMagpieItem);
  const timeFormatPreference = useUIStore((state) => state.timeFormatPreference);

  const [filter, setFilter] = React.useState<LimitsFilter>('all');
  const [expandedProviders, setExpandedProviders] = React.useState<Record<string, boolean>>({});

  const toggleExpanded = useEvent((providerId: string) => {
    setExpandedProviders((prev) => ({ ...prev, [providerId]: !prev[providerId] }));
  });

  const handleRefreshMagpieItem = useEvent((target: MagpieRefreshTarget) => {
    void refreshMagpieItem(target);
  });

  const isTargetRefreshing = (target: MagpieRefreshTarget | null): boolean => {
    if (!target) return false;
    const exact = magpieRefreshKey(target);
    if (isRefreshingMagpieItem[exact]) return true;
    const card = magpieRefreshKey({ sourceId: target.sourceId, provider: target.provider, user: '' });
    if (isRefreshingMagpieItem[card]) return true;
    if (!target.user) {
      const prefix = `${target.sourceId}\0${target.provider}\0`;
      return Object.keys(isRefreshingMagpieItem).some((key) => key.startsWith(prefix));
    }
    return false;
  };

  const cards = React.useMemo<QuotaProviderCard[]>(() => {
    const order = [...providerOrder, ...quotaProviders(results).map((provider) => provider.id)];
    const orderedResults = orderQuotaProviders(results.map((result) => ({ id: result.providerId, result })), order);
    const cards: QuotaProviderCard[] = [];
    for (const { result } of orderedResults) {
      if (!result.configured) continue;
      const accounts = (result.usage?.accounts ?? []).map((account) => ({
        account,
        windows: collectWindows(account.windows),
      }));
      const primaryWindows = accounts.length > 0 ? [] : collectWindows(result.usage?.windows);
      if (
        result.ok
        && primaryWindows.length > 0
        && isUnlimitedOnly(primaryWindows.map((w) => w.window))
      ) {
        continue;
      }

      const windows = accounts.length > 0 ? accounts.flatMap((account) => account.windows) : primaryWindows;

      cards.push({
        result,
        primaryWindows,
        accounts,
        modelCount: Object.keys(result.usage?.models ?? {}).length,
        hasLowQuota: windows.some((window) => window.remainingPercent !== null && window.remainingPercent <= 20),
        isMagpie: result.source === 'magpie' || result.providerId.startsWith('magpie:'),
      });
    }

    return cards;
  }, [results, providerOrder]);

  const lowCount = cards.filter((card) => card.hasLowQuota).length;
  const magpieCount = cards.filter((card) => card.isMagpie).length;
  const visibleCards = filter === 'low'
    ? cards.filter((c) => c.hasLowQuota)
    : filter === 'magpie'
      ? cards.filter((c) => c.isMagpie)
      : cards;

  const filterOptions: Array<{ value: LimitsFilter; label: string; count: number }> = [
    { value: 'all', label: t('usageInsights.limits.filterAll'), count: cards.length },
    { value: 'low', label: t('usageInsights.limits.filterLow'), count: lowCount },
    ...(magpieCount > 0 ? [{ value: 'magpie' as const, label: 'Magpie', count: magpieCount }] : []),
  ];
  const leftLabel = t('usageInsights.limits.leftShort');
  const usedLabel = t('usageInsights.limits.usedShort');

  return (
    <div className="us-stack">
      <div className="us-controls us-enter" style={{ animationDelay: '30ms' }}>
        <div className="us-limits-summary">
          <span className="us-summary-chip">
            <Icon name="dashboard-3" className="size-[13px]" />
            <span>{t('usageInsights.limits.connectedCount', { count: cards.length })}</span>
          </span>
          {lowCount > 0 ? (
            <span className="us-summary-chip is-warn">
              <span className="us-pulse-dot" aria-hidden="true" />
              <span>{t('usageInsights.limits.lowBanner', { count: lowCount })}</span>
            </span>
          ) : null}
          <div className="us-pill-group" role="group" aria-label={t('usageInsights.limits.filterLabel')}>
            {filterOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                className={`us-chip-btn${filter === option.value ? ' is-on' : ''}`}
                aria-pressed={filter === option.value}
                onClick={() => setFilter(option.value)}
              >
                {option.label}
                {option.count > 0 ? (
                  <small
                    className={`us-chip-count${option.value === 'low' ? ' is-warn' : ''}`}
                    aria-hidden="true"
                  >
                    {option.count}
                  </small>
                ) : null}
              </button>
            ))}
          </div>
        </div>

        <div className="us-mini-seg" role="group" aria-label={t('usageInsights.limits.modeLabel')}>
          {(['remaining', 'usage'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              className={displayMode === mode ? 'is-on' : ''}
              aria-pressed={displayMode === mode}
              onClick={() => setDisplayMode(mode)}
            >
              {mode === 'remaining' ? t('usageInsights.limits.modeRemaining') : t('usageInsights.limits.modeUsed')}
            </button>
          ))}
        </div>
      </div>

      {error || magpieError ? (
        <div className="us-alert" role="alert">
          <span>{error || magpieError}</span>
          <button type="button" onClick={() => void fetchAllQuotas()}>{t('usageInsights.actions.retry')}</button>
        </div>
      ) : null}

      {isLoading && cards.length === 0 ? (
        <div className="us-quota-list">
          <div className="us-skeleton" />
          <div className="us-skeleton" />
        </div>
      ) : cards.length === 0 ? (
        <section className="us-card us-empty us-enter">
          <span className="us-empty-icon"><Icon name="pulse" className="size-5" /></span>
          <h3>{t('usageInsights.limits.emptyTitle')}</h3>
          <p>{t('usageInsights.limits.emptyDescription')}</p>
          <button type="button" className="us-empty-action" onClick={onOpenUsageSettings}>
            <Icon name="settings-3" className="size-3.5" />
            <span>{t('usageInsights.actions.configureProviders')}</span>
          </button>
        </section>
      ) : visibleCards.length === 0 ? (
        <section className="us-card us-empty us-enter">
          <p>{t('usageInsights.limits.filterEmpty')}</p>
        </section>
      ) : (
        <div className="us-quota-list">
          {visibleCards.map((card, cardIdx) => {
            const { result, primaryWindows, accounts, hasLowQuota, isMagpie } = card;
            const expanded = Boolean(expandedProviders[result.providerId]);
            const canExpand = card.modelCount > 0;
            const sourceLabel = [
              isMagpie ? 'Magpie' : null,
              accounts.length > 1 ? t('usageInsights.limits.accountCount', { count: accounts.length }) : null,
            ].filter(Boolean).join(' · ');
            const updatedText = result.fetchedAt
              ? formatTimeForPreference(result.fetchedAt, timeFormatPreference, { fallback: '' })
              : '';
            const cardRefreshTarget = resolveMagpieRefreshTarget(result);
            const hasRefreshableAccounts = isMagpie
              && accounts.length > 1
              && accounts.some(({ account }) => Boolean(resolveMagpieRefreshTarget(result, account)));
            const showCardRefresh = Boolean(cardRefreshTarget) && !hasRefreshableAccounts;
            const cardRefreshing = showCardRefresh && isTargetRefreshing(cardRefreshTarget);

            return (
              <section
                key={result.providerId}
                className={`us-card us-quota-card${hasLowQuota ? ' is-urgent' : ''} us-enter`}
                style={{ animationDelay: `${65 + cardIdx * 55}ms` }}
              >
                <div className="us-qc-main">
                  <div className="us-qc-id">
                    <span className="us-logo us-logo-lg" aria-hidden="true">
                      <ProviderLogo providerId={result.providerId.replace(/^magpie:/, '')} className="us-logo-mark" />
                    </span>
                    <div className="us-qc-meta">
                      <div className="us-qc-title-row">
                        <h3>{result.providerName}</h3>
                      </div>
                      {sourceLabel ? <small>{sourceLabel}</small> : null}
                      <div className="us-qc-updated">
                        {updatedText ? (
                          <>
                            <Icon name="time" className="size-[11px]" />
                            <span>{t('usageInsights.status.updatedAt', { time: updatedText })}</span>
                          </>
                        ) : null}
                        {canExpand ? (
                          <button
                            type="button"
                            className="us-inline-expand"
                            aria-expanded={expanded}
                            onClick={() => toggleExpanded(result.providerId)}
                          >
                            <span>
                              {expanded
                                ? t('usageInsights.limits.collapse')
                                : t('usageInsights.limits.viewModels', { count: card.modelCount })}
                            </span>
                            <Icon name="arrow-down-s" className={`us-caret${expanded ? ' is-rot' : ''}`} />
                          </button>
                        ) : null}
                      </div>
                    </div>
                    {showCardRefresh && cardRefreshTarget ? (
                      <button
                        type="button"
                        className="us-qc-refresh-btn"
                        disabled={cardRefreshing}
                        aria-label={t('usageInsights.actions.refreshProvider', { provider: result.providerName })}
                        title={t('usageInsights.actions.refreshProvider', { provider: result.providerName })}
                        onClick={() => handleRefreshMagpieItem(cardRefreshTarget)}
                      >
                        <Icon name="refresh" className={`size-3.5${cardRefreshing ? ' us-spin' : ''}`} />
                      </button>
                    ) : null}
                  </div>

                  {accounts.length > 0 ? (
                    <div className="us-qc-account-list">
                      {accounts.map(({ account, windows }, accountIndex) => {
                        const name = account.name || account.user || account.id;
                        const user = account.user && account.user !== name ? account.user : null;
                        const accountRefreshTarget = hasRefreshableAccounts
                          ? resolveMagpieRefreshTarget(result, account)
                          : null;
                        const accountRefreshing = isTargetRefreshing(accountRefreshTarget);
                        return (
                          <section
                            key={`${account.id}:${accountIndex}`}
                            className="us-qc-account"
                            aria-label={user ? `${name} · ${user}` : name}
                          >
                            <div className="us-qc-account-heading">
                              <h4>{name}</h4>
                              {user ? <span>{user}</span> : null}
                              {account.plan && account.plan !== name ? (
                                <span className="us-plan-badge is-mini">{account.plan}</span>
                              ) : null}
                              {account.stale ? <span>{t('settings.usage.magpie.cached')}</span> : null}
                              {accountRefreshTarget ? (
                                <button
                                  type="button"
                                  className="us-qc-refresh-btn is-compact"
                                  disabled={accountRefreshing}
                                  aria-label={t('usageInsights.actions.refreshAccount', { account: name })}
                                  title={t('usageInsights.actions.refreshAccount', { account: name })}
                                  onClick={() => handleRefreshMagpieItem(accountRefreshTarget)}
                                >
                                  <Icon name="refresh" className={`size-3${accountRefreshing ? ' us-spin' : ''}`} />
                                </button>
                              ) : null}
                            </div>
                            {account.error ? (
                              <div className="us-qc-error">{t('usageInsights.limits.fetchFailed')}</div>
                            ) : null}
                            {windows.length > 0 ? (
                              <QuotaWindows windows={windows} displayMode={displayMode} cardIndex={cardIdx} />
                            ) : !account.error ? (
                              <div className="us-qc-idle">{t('usageInsights.limits.noActiveWindow')}</div>
                            ) : null}
                          </section>
                        );
                      })}
                    </div>
                  ) : !result.ok && primaryWindows.length === 0 ? (
                    <div className="us-qc-error">{result.error || t('usageInsights.limits.fetchFailed')}</div>
                  ) : primaryWindows.length === 0 ? (
                    <div className="us-qc-idle">{t('usageInsights.limits.noActiveWindow')}</div>
                  ) : (
                    <QuotaWindows windows={primaryWindows} displayMode={displayMode} cardIndex={cardIdx} />
                  )}
                </div>

                {canExpand && expanded ? (
                  <div className="us-qc-accounts">
                    {Object.entries(result.usage?.models ?? {}).slice(0, 8).map(([modelId, modelUsage]) => (
                      <div key={modelId} className="us-acc-row">
                        <div className="us-acc-left">
                          <strong>{modelId}</strong>
                        </div>
                        <span className="us-acc-status">
                          {describeWindows(modelUsage.windows, displayMode, leftLabel, usedLabel)}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
      )}

      <footer className="us-limits-foot">
        <Icon name="information" className="us-foot-icon" />
        <span>{t('usageInsights.limits.footnote')}</span>
      </footer>
    </div>
  );
}
