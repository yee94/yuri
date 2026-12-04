import React from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useEvent } from '@reactuses/core';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { ProviderLogo } from '@/components/ui/ProviderLogo';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import {
  calculatePace,
  clampPercent,
  formatQuotaResetClock,
  formatQuotaResetLabel,
  formatQuotaValueLabel,
  formatRemainingTime,
  formatWindowLabel,
  isUnlimitedOnly,
} from '@/lib/quota';
import { useQuotaStore } from '@/stores/useQuotaStore';
import { useUIStore } from '@/stores/useUIStore';
import type { ProviderResult, UsageWindow } from '@/types';
import { CARD_EASE } from './UsageFormatters';
import { StaggerCard, UsageSegmentedControl } from './UsageMotion';

type QuotaAccount = NonNullable<NonNullable<ProviderResult['usage']>['accounts']>[number];

type LimitsFilter = 'all' | 'low' | 'magpie';

interface RankedWindow {
  key: string;
  label: string;
  window: UsageWindow;
  remainingPercent: number | null;
  usedPercent: number | null;
}

interface RankedProviderCard {
  result: ProviderResult;
  primaryWindows: RankedWindow[];
  accounts: QuotaAccount[];
  modelCount: number;
  minRemainingPercent: number | null;
  hasLowQuota: boolean;
  isMagpie: boolean;
}

function collectWindows(result: ProviderResult): RankedWindow[] {
  const rawWindows = result.usage?.windows ?? {};
  const entries = Object.entries(rawWindows);
  if (entries.length > 0) {
    return entries.map(([key, win]) => ({
      key,
      label: win.label || formatWindowLabel(key),
      window: win,
      remainingPercent: clampPercent(win.remainingPercent),
      usedPercent: clampPercent(win.usedPercent),
    }));
  }

  // Fallback for Magpie account-only responses: lift tightest account windows to top summary
  const accounts = result.usage?.accounts ?? [];
  if (accounts.length === 1) {
    return Object.entries(accounts[0].windows ?? {}).map(([key, win]) => ({
      key,
      label: win.label || formatWindowLabel(key),
      window: win,
      remainingPercent: clampPercent(win.remainingPercent),
      usedPercent: clampPercent(win.usedPercent),
    }));
  }

  if (accounts.length > 1) {
    const byKey = new Map<string, RankedWindow>();
    for (const acc of accounts) {
      for (const [key, win] of Object.entries(acc.windows ?? {})) {
        const rem = clampPercent(win.remainingPercent);
        const existing = byKey.get(key);
        if (
          !existing
          || (rem !== null && (existing.remainingPercent === null || rem < existing.remainingPercent))
        ) {
          byKey.set(key, {
            key,
            label: win.label || formatWindowLabel(key),
            window: win,
            remainingPercent: rem,
            usedPercent: clampPercent(win.usedPercent),
          });
        }
      }
    }
    return [...byKey.values()];
  }

  return [];
}

function resolveRemainingToneColor(remainingPercent: number | null): string {
  if (remainingPercent === null) return 'var(--primary-base)';
  if (remainingPercent <= 15) return 'var(--status-error)';
  if (remainingPercent <= 35) return 'var(--status-warning)';
  return 'var(--status-success)';
}

function DualTrackTickMeter({
  windowEntry,
  displayMode,
  cardIndex,
  winIndex,
}: {
  windowEntry: RankedWindow;
  displayMode: 'usage' | 'remaining';
  cardIndex: number;
  winIndex: number;
}): React.ReactElement {
  const { t } = useI18n();
  const prefersReduced = useReducedMotion();
  const timeFormatPreference = useUIStore((state) => state.timeFormatPreference);

  const { window: win, label, remainingPercent, usedPercent } = windowEntry;
  const shownPercent = displayMode === 'remaining'
    ? (remainingPercent ?? (usedPercent !== null ? 100 - usedPercent : null))
    : (usedPercent ?? (remainingPercent !== null ? 100 - remainingPercent : null));

  const fillRatio = shownPercent !== null ? Math.max(0, Math.min(1, shownPercent / 100)) : 0;
  const barColor = resolveRemainingToneColor(remainingPercent);

  const pace = React.useMemo(
    () => (win.disablePace ? null : calculatePace(usedPercent, win.resetAt, win.windowSeconds, windowEntry.key)),
    [win.disablePace, usedPercent, win.resetAt, win.windowSeconds, windowEntry.key],
  );

  const resetCountdown = React.useMemo(() => {
    if (win.resetAt) {
      const secs = Math.max(0, Math.round((win.resetAt - Date.now()) / 1000));
      return secs > 0 ? formatRemainingTime(secs) : t('usageInsights.limits.resettingSoon');
    }
    if (typeof win.resetAfterSeconds === 'number' && win.resetAfterSeconds > 0) {
      return formatRemainingTime(win.resetAfterSeconds);
    }
    return win.resetAfterFormatted ?? null;
  }, [win.resetAt, win.resetAfterSeconds, win.resetAfterFormatted, t]);

  const resetClock = React.useMemo(() => {
    if (!win.resetAt) return win.resetAtFormatted ?? null;
    return formatQuotaResetClock(win.resetAt, timeFormatPreference)
      || formatQuotaResetLabel(win.resetAt, win.resetAtFormatted, timeFormatPreference);
  }, [win.resetAt, win.resetAtFormatted, timeFormatPreference]);

  const valueText = win.valueLabel && shownPercent === null
    ? win.valueLabel
    : win.valueLabel && win.disablePace && shownPercent !== null
      ? `${formatQuotaValueLabel(null, shownPercent)} · ${win.valueLabel}`
      : formatQuotaValueLabel(win.valueLabel, shownPercent);

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium text-[var(--surface-foreground)]">{label}</span>
          {pace ? (
            <span
              className={cn(
                'inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium tabular-nums',
                pace.status === 'exhausted' || pace.status === 'too-fast'
                  ? 'bg-[var(--status-error)]/14 text-[var(--status-error)]'
                  : pace.status === 'slightly-fast'
                    ? 'bg-[var(--status-warning)]/14 text-[var(--status-warning)]'
                    : 'bg-[var(--status-success)]/12 text-[var(--status-success)]',
              )}
            >
              {pace.status === 'exhausted'
                ? t('usageInsights.pace.exhausted')
                : pace.status === 'too-fast'
                  ? t('usageInsights.pace.fast')
                  : pace.status === 'slightly-fast'
                    ? t('usageInsights.pace.elevated')
                    : t('usageInsights.pace.onTrack')}
            </span>
          ) : null}
        </div>
        <span className="shrink-0 font-mono text-xs font-semibold tabular-nums text-[var(--surface-foreground)]">
          {valueText}
        </span>
      </div>

      {/* Track 1: Apple-native segmented tick allowance bar */}
      {shownPercent !== null ? (
        <div
          className="yuri-usage-tick-track"
          role="progressbar"
          aria-label={label}
          aria-valuenow={shownPercent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <motion.div
            className="yuri-usage-tick-fill"
            initial={prefersReduced ? { scaleX: fillRatio } : { scaleX: 0 }}
            animate={{ scaleX: fillRatio }}
            transition={
              prefersReduced
                ? { duration: 0.01 }
                : {
                    duration: 0.52,
                    delay: Math.min(cardIndex * 0.045 + winIndex * 0.05, 0.35),
                    ease: CARD_EASE,
                  }
            }
            style={{ backgroundColor: barColor }}
          />
        </div>
      ) : null}

      {/* Track 2: Elapsed-time hairline directly underneath */}
      {pace ? (
        <div
          className="yuri-usage-time-track"
          title={t('usageInsights.limits.elapsedCycleHint')}
        >
          <motion.div
            className="yuri-usage-time-fill"
            initial={prefersReduced ? { scaleX: pace.elapsedRatio } : { scaleX: 0 }}
            animate={{ scaleX: pace.elapsedRatio }}
            transition={
              prefersReduced
                ? { duration: 0.01 }
                : { duration: 0.55, delay: Math.min(cardIndex * 0.045 + 0.08, 0.38), ease: CARD_EASE }
            }
          />
        </div>
      ) : null}

      {/* Reset countdown + clock */}
      {resetCountdown || resetClock ? (
        <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums text-[var(--surface-mutedForeground)]">
          <span className="inline-flex items-center gap-1">
            <Icon name="time" className="size-3 opacity-75" />
            <span>
              {resetCountdown
                ? t('usageInsights.limits.resetsIn', { time: resetCountdown })
                : resetClock}
            </span>
          </span>
          {resetCountdown && resetClock ? (
            <span className="truncate opacity-80">{resetClock}</span>
          ) : null}
        </div>
      ) : null}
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
  const isLoading = useQuotaStore((state) => state.isLoading);
  const error = useQuotaStore((state) => state.error);
  const displayMode = useQuotaStore((state) => state.displayMode);
  const setDisplayMode = useQuotaStore((state) => state.setDisplayMode);
  const fetchAllQuotas = useQuotaStore((state) => state.fetchAllQuotas);

  const [filter, setFilter] = React.useState<LimitsFilter>('all');
  const [expandedProviders, setExpandedProviders] = React.useState<Record<string, boolean>>({});

  const toggleExpanded = useEvent((providerId: string) => {
    setExpandedProviders((prev) => ({ ...prev, [providerId]: !prev[providerId] }));
  });

  const handleToggleDisplayMode = useEvent((mode: 'remaining' | 'usage') => {
    setDisplayMode(mode);
  });

  const rankedCards = React.useMemo<RankedProviderCard[]>(() => {
    const cards: RankedProviderCard[] = [];
    for (const result of results) {
      if (!result.configured) continue;
      const primaryWindows = collectWindows(result);
      const accounts = result.usage?.accounts ?? [];
      if (
        result.ok
        && primaryWindows.length > 0
        && isUnlimitedOnly(primaryWindows.map((w) => w.window))
        && accounts.length === 0
      ) {
        continue;
      }

      let minRem: number | null = null;
      for (const w of primaryWindows) {
        if (w.remainingPercent !== null) {
          minRem = minRem === null ? w.remainingPercent : Math.min(minRem, w.remainingPercent);
        }
      }
      for (const acc of accounts) {
        for (const win of Object.values(acc.windows ?? {})) {
          const rem = clampPercent(win.remainingPercent);
          if (rem !== null) {
            minRem = minRem === null ? rem : Math.min(minRem, rem);
          }
        }
      }

      cards.push({
        result,
        primaryWindows,
        accounts,
        modelCount: Object.keys(result.usage?.models ?? {}).length,
        minRemainingPercent: minRem,
        hasLowQuota: minRem !== null && minRem <= 20,
        isMagpie: result.source === 'magpie' || result.providerId.startsWith('magpie:'),
      });
    }

    // Urgency-first: lowest remaining % at top; errored or unmeasured cards below active meters.
    cards.sort((a, b) => {
      if (a.minRemainingPercent !== null && b.minRemainingPercent !== null) {
        if (a.minRemainingPercent !== b.minRemainingPercent) {
          return a.minRemainingPercent - b.minRemainingPercent;
        }
      } else if (a.minRemainingPercent !== null) {
        return -1;
      } else if (b.minRemainingPercent !== null) {
        return 1;
      }
      return a.result.providerName.localeCompare(b.result.providerName);
    });

    return cards;
  }, [results]);

  const lowCount = React.useMemo(
    () => rankedCards.filter((card) => card.hasLowQuota).length,
    [rankedCards],
  );
  const magpieCount = React.useMemo(
    () => rankedCards.filter((card) => card.isMagpie).length,
    [rankedCards],
  );

  const visibleCards = React.useMemo(() => {
    if (filter === 'low') return rankedCards.filter((c) => c.hasLowQuota);
    if (filter === 'magpie') return rankedCards.filter((c) => c.isMagpie);
    return rankedCards;
  }, [rankedCards, filter]);

  const filterOptions = React.useMemo(
    () => [
      { value: 'all' as const, label: t('usageInsights.limits.filterAll'), badge: rankedCards.length },
      { value: 'low' as const, label: t('usageInsights.limits.filterLow'), badge: lowCount },
      ...(magpieCount > 0
        ? [{ value: 'magpie' as const, label: 'Magpie', badge: magpieCount }]
        : []),
    ],
    [t, rankedCards.length, lowCount, magpieCount],
  );

  const modeOptions = React.useMemo(
    () => [
      { value: 'remaining' as const, label: t('usageInsights.limits.modeRemaining') },
      { value: 'usage' as const, label: t('usageInsights.limits.modeUsed') },
    ],
    [t],
  );

  return (
    <div className="space-y-4">
      {/* Summary & Controls Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-[var(--interactive-border)]/70 bg-[var(--surface-elevated)]/80 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <UsageSegmentedControl
            options={filterOptions}
            value={filter}
            onChange={setFilter}
            layoutId="usage-limits-filter-pill"
            size="sm"
            ariaLabel={t('usageInsights.limits.filterLabel')}
          />

          {lowCount > 0 ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--status-warning)]/14 px-2.5 py-1 text-[11px] font-medium text-[var(--status-warning)]">
              <Icon name="alert" className="size-3.5" />
              <span>{t('usageInsights.limits.lowBanner', { count: lowCount })}</span>
            </span>
          ) : null}
        </div>

        <UsageSegmentedControl
          options={modeOptions}
          value={displayMode}
          onChange={handleToggleDisplayMode}
          layoutId="usage-limits-mode-pill"
          size="sm"
          ariaLabel={t('usageInsights.limits.modeLabel')}
        />
      </div>

      {/* Preserve previous quota readings if refresh encounters an error */}
      {error ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-2xl border border-[var(--status-error)]/35 bg-[var(--status-error)]/10 px-4 py-3 text-xs text-[var(--status-error)]"
        >
          <div className="flex items-center gap-2">
            <Icon name="alert" className="size-4 shrink-0" />
            <span>{error}</span>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={() => void fetchAllQuotas()}>
            {t('usageInsights.actions.retry')}
          </Button>
        </div>
      ) : null}

      {isLoading && rankedCards.length === 0 ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {[0, 1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="h-[190px] animate-pulse rounded-2xl border border-[var(--interactive-border)]/60 bg-[var(--surface-elevated)]/60 p-5"
            />
          ))}
        </div>
      ) : rankedCards.length === 0 ? (
        <StaggerCard index={0} className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
          <div className="flex size-11 items-center justify-center rounded-2xl bg-[var(--surface-muted)] text-[var(--surface-mutedForeground)]">
            <Icon name="pulse" className="size-5" />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-[var(--surface-foreground)]">
              {t('usageInsights.limits.emptyTitle')}
            </h3>
            <p className="max-w-md text-xs text-[var(--surface-mutedForeground)]">
              {t('usageInsights.limits.emptyDescription')}
            </p>
          </div>
          <Button type="button" size="sm" onClick={onOpenUsageSettings}>
            <Icon name="settings-3" className="size-3.5" />
            <span>{t('usageInsights.actions.configureProviders')}</span>
          </Button>
        </StaggerCard>
      ) : visibleCards.length === 0 ? (
        <StaggerCard index={0} className="px-6 py-12 text-center text-xs text-[var(--surface-mutedForeground)]">
          {t('usageInsights.limits.filterEmpty')}
        </StaggerCard>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {visibleCards.map((card, cardIdx) => {
            const { result, primaryWindows, accounts, hasLowQuota, isMagpie } = card;
            const expanded = Boolean(expandedProviders[result.providerId]);
            const canExpand = accounts.length > 1 || card.modelCount > 0;

            return (
              <StaggerCard
                key={result.providerId}
                index={cardIdx}
                className={cn(
                  'flex flex-col justify-between p-5 transition-colors',
                  hasLowQuota ? 'border-[var(--status-warning)]/45' : '',
                )}
              >
                <div>
                  {/* Card Header */}
                  <div className="mb-4 flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div className="flex size-8 shrink-0 items-center justify-center rounded-xl border border-[var(--interactive-border)]/70 bg-[var(--surface-subtle)]">
                        <ProviderLogo
                          providerId={result.providerId.replace(/^magpie:/, '')}
                          className="size-4"
                        />
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <h3 className="truncate text-[14px] font-semibold tracking-tight text-[var(--surface-foreground)]">
                            {result.providerName}
                          </h3>
                          {isMagpie ? (
                            <span className="shrink-0 rounded-md bg-[var(--primary-base)]/12 px-1.5 py-0.5 text-[10px] font-semibold text-[var(--primary-base)]">
                              Magpie
                            </span>
                          ) : null}
                        </div>
                        {accounts.length > 0 ? (
                          <p className="truncate text-[11px] text-[var(--surface-mutedForeground)]">
                            {accounts.length === 1
                              ? [accounts[0].name, accounts[0].plan].filter(Boolean).join(' · ')
                              : t('usageInsights.limits.accountCount', { count: accounts.length })}
                          </p>
                        ) : null}
                      </div>
                    </div>

                    {card.minRemainingPercent !== null ? (
                      <span
                        className={cn(
                          'shrink-0 rounded-full px-2.5 py-0.5 font-mono text-xs font-semibold tabular-nums',
                          card.minRemainingPercent <= 15
                            ? 'bg-[var(--status-error)]/14 text-[var(--status-error)]'
                            : card.minRemainingPercent <= 35
                              ? 'bg-[var(--status-warning)]/14 text-[var(--status-warning)]'
                              : 'bg-[var(--status-success)]/12 text-[var(--status-success)]',
                        )}
                      >
                        {displayMode === 'remaining'
                          ? `${card.minRemainingPercent}% ${t('usageInsights.limits.leftShort')}`
                          : `${100 - card.minRemainingPercent}% ${t('usageInsights.limits.usedShort')}`}
                      </span>
                    ) : null}
                  </div>

                  {/* Card Body: Dual-Track Apple Tick Meters */}
                  {!result.ok && primaryWindows.length === 0 ? (
                    <div className="rounded-xl border border-[var(--status-error)]/30 bg-[var(--status-error)]/8 px-3 py-2.5 text-xs text-[var(--status-error)]">
                      {result.error || t('usageInsights.limits.fetchFailed')}
                    </div>
                  ) : primaryWindows.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[var(--interactive-border)]/70 px-3 py-4 text-center text-xs text-[var(--surface-mutedForeground)]">
                      {t('usageInsights.limits.noActiveWindow')}
                    </div>
                  ) : (
                    <div className="space-y-3.5">
                      {primaryWindows.map((winEntry, winIdx) => (
                        <DualTrackTickMeter
                          key={winEntry.key}
                          windowEntry={winEntry}
                          displayMode={displayMode}
                          cardIndex={cardIdx}
                          winIndex={winIdx}
                        />
                      ))}
                    </div>
                  )}
                </div>

                {/* Expandable Multi-Account / Model Details */}
                {canExpand ? (
                  <div className="mt-4 border-t border-[var(--interactive-border)]/55 pt-3">
                    <button
                      type="button"
                      onClick={() => toggleExpanded(result.providerId)}
                      className="flex w-full items-center justify-between text-xs font-medium text-[var(--surface-mutedForeground)] transition-colors hover:text-[var(--surface-foreground)]"
                    >
                      <span>
                        {accounts.length > 1
                          ? t('usageInsights.limits.viewAccounts', { count: accounts.length })
                          : t('usageInsights.limits.viewModels', { count: card.modelCount })}
                      </span>
                      <Icon
                        name="arrow-down-s"
                        className={cn('size-4 transition-transform duration-200', expanded ? 'rotate-180' : '')}
                      />
                    </button>

                    <AnimatePresence initial={false}>
                      {expanded ? (
                        <motion.div
                          initial={{ height: 0, opacity: 0 }}
                          animate={{ height: 'auto', opacity: 1 }}
                          exit={{ height: 0, opacity: 0 }}
                          transition={{ duration: 0.22, ease: CARD_EASE }}
                          className="overflow-hidden"
                        >
                          <div className="mt-3 space-y-2.5">
                            {accounts.length > 1
                              ? accounts.map((acc) => (
                                  <div
                                    key={acc.id}
                                    className="rounded-xl border border-[var(--interactive-border)]/65 bg-[var(--surface-subtle)]/55 p-3"
                                  >
                                    <div className="mb-2 flex items-center justify-between gap-2 text-xs">
                                      <span className="truncate font-semibold text-[var(--surface-foreground)]">
                                        {acc.name || acc.user || acc.id}
                                      </span>
                                      {acc.plan ? (
                                        <span className="shrink-0 rounded-md bg-[var(--surface-muted)] px-1.5 py-0.5 text-[10px] text-[var(--surface-mutedForeground)]">
                                          {acc.plan}
                                        </span>
                                      ) : null}
                                    </div>
                                    <div className="space-y-2">
                                      {Object.entries(acc.windows ?? {}).map(([wKey, win], wIdx) => (
                                        <DualTrackTickMeter
                                          key={wKey}
                                          windowEntry={{
                                            key: wKey,
                                            label: win.label || formatWindowLabel(wKey),
                                            window: win,
                                            remainingPercent: clampPercent(win.remainingPercent),
                                            usedPercent: clampPercent(win.usedPercent),
                                          }}
                                          displayMode={displayMode}
                                          cardIndex={0}
                                          winIndex={wIdx}
                                        />
                                      ))}
                                    </div>
                                  </div>
                                ))
                              : Object.entries(result.usage?.models ?? {}).slice(0, 8).map(([modelId, mUsage]) => (
                                  <div
                                    key={modelId}
                                    className="rounded-xl border border-[var(--interactive-border)]/65 bg-[var(--surface-subtle)]/55 p-3"
                                  >
                                    <div className="mb-2 truncate text-xs font-semibold text-[var(--surface-foreground)]">
                                      {modelId}
                                    </div>
                                    <div className="space-y-2">
                                      {Object.entries(mUsage.windows ?? {}).map(([wKey, win], wIdx) => (
                                        <DualTrackTickMeter
                                          key={wKey}
                                          windowEntry={{
                                            key: wKey,
                                            label: win.label || formatWindowLabel(wKey),
                                            window: win,
                                            remainingPercent: clampPercent(win.remainingPercent),
                                            usedPercent: clampPercent(win.usedPercent),
                                          }}
                                          displayMode={displayMode}
                                          cardIndex={0}
                                          winIndex={wIdx}
                                        />
                                      ))}
                                    </div>
                                  </div>
                                ))}
                          </div>
                        </motion.div>
                      ) : null}
                    </AnimatePresence>
                  </div>
                ) : null}
              </StaggerCard>
            );
          })}
        </div>
      )}
    </div>
  );
}
