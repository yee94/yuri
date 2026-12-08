import React, { useEffect } from 'react';
import { skipToken, useQuery, type UseQueryOptions } from '@tanstack/react-query';
import { useHostRuntime } from '@/contexts/HostRuntimeProvider';
import type { HostRuntimeRegistry, HostRuntimeEntry } from '@/lib/remote-projects/registry';
import { queryClient } from '@/lib/queryRuntime';
import { providerCatalogQueryOptions } from '@/queries/configCatalogQueries';
import { useSelectionStore } from '@/sync/selection-store';
import { buildSessionContextUsage, scanContextTokenBaseline } from '@/sync/context-token-baseline';
import { getTranscriptRepository, transcriptScope, subscribeTranscriptRepositoryBinding, getTranscriptRepositoryBindingRevision } from '@/sync/transcript-repository-runtime';
import { GuiPluginTitlebarItems } from '@/components/gui-plugins/GuiPluginTitlebarItems';
import { useEvent, useResizeObserver } from '@reactuses/core';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SortableTabsStrip, type SortableTabsStripItem } from '@/components/ui/sortable-tabs-strip';

import { DiffIcon } from '@/components/icons/DiffIcon';
import { getContextPanelState, useUIStore, type ContextPanelMode, type MainTab } from '@/stores/useUIStore';
import { useConfigStore } from '@/stores/useConfigStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useCurrentSessionEntity, useSessionContextUsage, useSessionMessagesResolved } from '@/sync/sync-context';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useQuotaAutoRefresh, useQuotaStore } from '@/stores/useQuotaStore';

import { useGitHubAuthStore } from '@/stores/useGitHubAuthStore';
import { useGitHubAuthQuery } from '@/queries/githubAuthQueries';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useDesktopWindowControlsLayout } from '@/hooks/useDesktopWindowControlsLayout';
import { useDesktopWindowFullscreen } from '@/hooks/useDesktopWindowFullscreen';
import { ContextUsageDisplay } from '@/components/ui/ContextUsageDisplay';
import { WorkStatusToggle } from '@/components/chat/work-status/WorkStatusToggle';
import { WindowsWindowControls } from '@/components/desktop/WindowsWindowControls';
import { ConnectedHostVersionUpdate } from '@/components/update/HostVersionUpdate';
import { useDeviceInfo, useTabletStandalonePwaRuntime } from '@/lib/device';
import { cn, hasModifier } from '@/lib/utils';
import { McpDropdownContent } from '@/components/mcp/McpDropdown';
import { McpIcon } from '@/components/icons/McpIcon';
import { formatQuotaValueLabel, formatWindowLabel, quotaProviders, calculatePace, calculateExpectedUsagePercent, isUnlimitedOnly } from '@/lib/quota';
import { UsageProgressBar } from '@/components/sections/usage/UsageProgressBar';
import { UsageRingGrid } from '@/components/sections/usage/UsageRingGrid';
import { MagpieQuotaRefreshButton, useMagpieQuotaRefreshAction } from '@/components/sections/usage/MagpieQuotaRefreshButton';
import { SortableUsageItem, SortableUsageList, UsageProviderLogo } from '@/components/sections/usage/SortableUsageCards';
import { PaceIndicator } from '@/components/sections/usage/PaceIndicator';
import { tagWindowsWithAccount } from '@/lib/quota/accountGroups';
import {
  hasMultipleAccountSections,
  isMagpieTargetRefreshing,
  resolveMagpieAccountTargetForWindows,
  resolveMagpieRefreshTarget,
} from '@/lib/quota/magpieRefresh';
import { updateDesktopSettings } from '@/lib/persistence';
import { formatTimeForPreference } from '@/lib/timeFormat';
import { eventMatchesShortcut, formatShortcutForDisplay, getEffectiveShortcutCombo } from '@/lib/shortcuts';
import type { TimeFormatPreference } from '@/stores/useUIStore';
import {
  getAllModelFamilies,
  getDisplayModelName,
  groupModelsByFamily,
  sortModelFamilies,
} from '@/lib/quota/model-families';

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import type { ProviderResult, UsageWindow } from '@/types';
import type { GitHubAuthStatus } from '@/lib/api/types';
import type { SessionContextUsage } from '@/stores/types/sessionTypes';
import { DesktopHostSwitcherDialog } from '@/components/desktop/DesktopHostSwitcher';
import { DesktopCurrentHostButton } from '@/components/desktop/DesktopCurrentHostButton';
import { RemoteHostErrorIndicator } from '@/components/session/RemoteHostErrorIndicator';
import { OpenInAppButton } from '@/components/desktop/OpenInAppButton';
import { ProjectActionsButton } from '@/components/layout/ProjectActionsButton';
import { resolveServicesPanelIntent } from '@/components/layout/servicesPanelIntent';
import { SessionSwitcherDropdown } from '@/components/session/SessionSwitcherDropdown';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { locationKey } from '@/lib/remote-projects/location';
import type { RemoteHostSummaries } from '@/queries/remoteProjectQueries';
import type { SessionInfo } from '@/lib/opencode/v2-types';
import { resolveRemoteProjectOwner } from '@/lib/remote-projects/summaries';
import { useSessionNavigationStore } from '@/stores/useSessionNavigationStore';
import { useRemoteProjectRuntime, useRemoteHostSummaries } from '@/queries/remoteProjectQueries';
import { canUseElectronDesktopIPC, getElectronPlatform, invokeDesktop, isDesktopLocalOriginActive, isDesktopShell, isVSCodeRuntime, startDesktopWindowDrag } from '@/lib/desktop';
import { desktopHostsGet, getDesktopHostApiUrl, locationMatchesHost, redactSensitiveUrl } from '@/lib/desktopHosts';
import { Icon } from "@/components/icon/Icon";
import { useSessionHeaderTitleTransition } from '@/components/chat/sessionSwitchTransition';
import { useI18n } from '@/lib/i18n';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { getRuntimeBearerTokenSync } from '@/lib/runtime-auth';
import { getRuntimeApiBaseUrl, getRuntimeKey, getRuntimeTransportIdentity } from '@/lib/runtime-switch';
import type { IconName } from "@/components/icon/icons";

const DESKTOP_HEADER_ICON_BUTTON_CLASS = 'app-region-no-drag inline-flex h-8 w-8 items-center justify-center gap-2 rounded-md typography-ui-label font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:pointer-events-none disabled:opacity-50 hover:bg-interactive-hover transition-colors';
const MOBILE_HEADER_ICON_BUTTON_CLASS = 'app-region-no-drag inline-flex h-9 w-9 items-center justify-center gap-2 p-2 rounded-md typography-ui-label font-medium text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:pointer-events-none disabled:opacity-50 hover:text-foreground hover:bg-interactive-hover transition-colors';

type HeaderIconActionButtonProps = {
  visible?: boolean;
  title: string;
  ariaLabel: string;
  onClick: React.MouseEventHandler<HTMLButtonElement>;
  className?: string;
  Icon: IconName;
  iconClassName?: string;
  pressed?: boolean;
};

const HeaderIconActionButton = React.memo(function HeaderIconActionButton({
  visible = true,
  title,
  ariaLabel,
  onClick,
  className,
  Icon: iconName,
  iconClassName,
  pressed = false,
}: HeaderIconActionButtonProps) {
  if (!visible) {
    return null;
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onClick}
          aria-label={ariaLabel}
          aria-pressed={pressed}
          className={cn(
            className ?? DESKTOP_HEADER_ICON_BUTTON_CLASS,
            pressed && 'bg-interactive-selection text-interactive-selection-foreground'
          )}
        >
          <Icon name={iconName} className={iconClassName ?? 'h-[18px] w-[18px]'} />
        </button>
      </TooltipTrigger>
      <TooltipContent>
        <p>{title}</p>
      </TooltipContent>
    </Tooltip>
  );
});

type DesktopGitHubControlProps = {
  isMobile: boolean;
  githubAuthStatus: GitHubAuthStatus | null;
  githubAccounts: Array<NonNullable<GitHubAuthStatus['accounts']>[number]>;
  githubAvatarUrl: string | null;
  githubLogin: string | null;
  isSwitchingGitHubAccount: boolean;
  handleGitHubAccountSwitch: (accountId: string) => Promise<void>;
};

const DesktopGitHubControl = React.memo(function DesktopGitHubControl({
  isMobile,
  githubAuthStatus,
  githubAccounts,
  githubAvatarUrl,
  githubLogin,
  isSwitchingGitHubAccount,
  handleGitHubAccountSwitch,
}: DesktopGitHubControlProps) {
  const { t } = useI18n();
  if (!githubAuthStatus?.connected || isMobile) {
    return null;
  }

  if (githubAccounts.length > 1) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={cn(
              DESKTOP_HEADER_ICON_BUTTON_CLASS,
              'h-6 w-6 overflow-hidden rounded-full border border-border/60 bg-muted/80 p-0'
            )}
            title={githubLogin ? t('header.github.connectedWithLogin', { login: githubLogin }) : t('header.github.connected')}
            disabled={isSwitchingGitHubAccount}
          >
            {githubAvatarUrl ? (
              <img
                src={githubAvatarUrl}
                alt={githubLogin ? t('header.github.avatarWithLogin', { login: githubLogin }) : t('header.github.avatar')}
                className="h-full w-full object-cover"
                loading="lazy"
                referrerPolicy="no-referrer"
              />
            ) : (
              <Icon name="github-fill" className="h-3.5 w-3.5 text-foreground" />
            )}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuLabel className="typography-ui-header font-semibold text-foreground">
            {t('header.github.accountsTitle')}
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          {githubAccounts.map((account) => {
            const accountUser = account.user;
            const isCurrent = Boolean(account.current);
            const sourceLabel = account.source === 'gh-cli'
              ? t('header.github.accountSource.cli')
              : t('header.github.accountSource.oauth');
            return (
              <DropdownMenuItem
                key={account.id}
                className="gap-2"
                disabled={isSwitchingGitHubAccount}
                onSelect={() => {
                  if (!isCurrent) {
                    void handleGitHubAccountSwitch(account.id);
                  }
                }}
              >
                {accountUser?.avatarUrl ? (
                  <img
                    src={accountUser.avatarUrl}
                    alt={accountUser.login ? t('header.github.avatarWithLogin', { login: accountUser.login }) : t('header.github.avatar')}
                    className="h-6 w-6 rounded-full border border-border/60 bg-muted object-cover"
                    loading="lazy"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <div className="flex h-6 w-6 items-center justify-center rounded-full border border-border/60 bg-muted">
                    <Icon name="github-fill" className="h-3 w-3 text-muted-foreground" />
                  </div>
                )}
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate typography-ui-label text-foreground">
                    {accountUser?.name?.trim() || accountUser?.login || 'GitHub'}
                  </span>
                  {accountUser?.login ? (
                    <span className="truncate typography-micro text-muted-foreground">
                      <span className="font-mono">{accountUser.login}</span>
                      <span className="mx-1 opacity-50">·</span>
                      <span>{sourceLabel}</span>
                    </span>
                  ) : null}
                </span>
                {isCurrent ? <Icon name="check" className="h-4 w-4 text-primary" /> : null}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  return (
    <div
      className="app-region-no-drag flex h-6 w-6 items-center justify-center overflow-hidden rounded-full border border-border/60 bg-muted/80"
      title={githubLogin ? t('header.github.connectedWithLogin', { login: githubLogin }) : t('header.github.connected')}
    >
      {githubAvatarUrl ? (
        <img
          src={githubAvatarUrl}
          alt={githubLogin ? t('header.github.avatarWithLogin', { login: githubLogin }) : t('header.github.avatar')}
          className="h-full w-full object-cover"
          loading="lazy"
          referrerPolicy="no-referrer"
        />
      ) : (
        <Icon name="github-fill" className="h-3.5 w-3.5 text-foreground" />
      )}
    </div>
  );
});

type DesktopServicesMenuProps = {
  isDesktopApp: boolean;
  currentInstanceSupportsUpdate: boolean;
  isDesktopServicesOpen: boolean;
  setIsDesktopServicesOpen: React.Dispatch<React.SetStateAction<boolean>>;
  refreshCurrentInstanceLabel: () => Promise<void>;
  desktopServicesTab: 'instance' | 'usage' | 'mcp';
  setDesktopServicesTab: React.Dispatch<React.SetStateAction<'instance' | 'usage' | 'mcp'>>;
  fetchAllQuotas: () => Promise<unknown>;
  servicesTabItems: SortableTabsStripItem[];
  quotaLastUpdated: number | null;
  quotaDisplayMode: 'usage' | 'remaining';
  quotaDisplayTabItems: SortableTabsStripItem[];
  handleDisplayModeChange: (mode: 'usage' | 'remaining') => Promise<void>;
  handleUsageRefresh: () => void;
  isQuotaLoading: boolean;
  isUsageRefreshSpinning: boolean;
  hasRateLimits: boolean;
  rateLimitGroups: RateLimitGroup[];
  expandedFamilies: Record<string, string[]>;
  toggleFamilyExpanded: (providerId: string, familyId: string) => void;
  showPredValues: boolean;
  timeFormatPreference: TimeFormatPreference;
  /** Align the panel to the session ··· control (same anchor as the overflow menu). */
  anchorRef: React.RefObject<HTMLElement | null>;
};

const DesktopServicesMenu = React.memo(function DesktopServicesMenu({
  isDesktopApp,
  currentInstanceSupportsUpdate,
  isDesktopServicesOpen,
  setIsDesktopServicesOpen,
  refreshCurrentInstanceLabel,
  desktopServicesTab,
  setDesktopServicesTab,
  fetchAllQuotas,
  servicesTabItems,
  quotaLastUpdated,
  quotaDisplayMode,
  quotaDisplayTabItems,
  handleDisplayModeChange,
  handleUsageRefresh,
  isQuotaLoading,
  isUsageRefreshSpinning,
  hasRateLimits,
  rateLimitGroups,
  expandedFamilies,
  toggleFamilyExpanded,
  showPredValues,
  timeFormatPreference,
  anchorRef,
}: DesktopServicesMenuProps) {
  const { t } = useI18n();
  const { refreshingMagpieKeys, refreshItem } = useMagpieQuotaRefreshAction();
  const hostActionBusyRef = React.useRef(false);
  const handleHostActionBusyChange = useEvent((busy: boolean) => {
    hostActionBusyRef.current = busy;
  });
  return (
    <DropdownMenu
      open={isDesktopServicesOpen}
      onOpenChange={(open, details) => {
        if (!open && (details.reason === 'trigger-hover' || details.reason === 'focus-out' || hostActionBusyRef.current)) {
          details.cancel();
          return;
        }
        setIsDesktopServicesOpen(open);
        if (open) {
          void refreshCurrentInstanceLabel();
          if (desktopServicesTab === 'usage' && quotaLastUpdated === null) {
            void fetchAllQuotas();
          }
        }
      }}
    >
      {/* Keep a focusable trigger for Base UI; positioning uses the ··· anchor. */}
      <DropdownMenuTrigger asChild openOnHover={false}>
        <button
          type="button"
          aria-hidden
          tabIndex={-1}
          className="pointer-events-none absolute h-px w-px overflow-hidden opacity-0"
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        anchor={anchorRef}
        // Match the ··· overflow menu: left edges align, panel grows rightward.
        align="start"
        sideOffset={6}
        collisionPadding={12}
        className="w-[min(27rem,calc(100vw-2rem))] max-h-[75vh] overflow-y-auto bg-[var(--surface-elevated)] p-0 [&_[role=tab]]:capitalize"
      >
        <div className="sticky top-0 z-20 bg-[var(--surface-elevated)]/60 px-2 pt-1.5 pb-1.5 backdrop-blur-xl backdrop-saturate-150">
          <div className="h-9">
            <SortableTabsStrip
              items={servicesTabItems}
              activeId={desktopServicesTab}
              onSelect={(tabID) => {
                if (hostActionBusyRef.current) return;
                const value = tabID as 'instance' | 'usage' | 'mcp';
                setDesktopServicesTab(value);
                if (value === 'usage' && quotaLastUpdated === null) {
                  void fetchAllQuotas();
                }
              }}
              layoutMode="fit"
              variant="active-pill"
              activePillInsetClassName="gap-0.5 px-px py-0"
              activePillButtonClassName="h-8"
              className="h-full"
            />
          </div>
        </div>

        {isDesktopApp && desktopServicesTab === 'instance' ? (
          <div>
            {currentInstanceSupportsUpdate && isDesktopServicesOpen ? (
              <div className="border-b border-[var(--interactive-border)] px-4 py-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="typography-ui-label font-medium text-foreground">Yuri</div>
                  <ConnectedHostVersionUpdate />
                </div>
              </div>
            ) : null}
            <DesktopHostSwitcherDialog
              embedded
              open={isDesktopServicesOpen && desktopServicesTab === 'instance'}
              onOpenChange={() => {}}
              onHostSwitched={() => setIsDesktopServicesOpen(false)}
              onBusyChange={handleHostActionBusyChange}
            />
          </div>
        ) : null}

        {desktopServicesTab === 'mcp' ? (
          <McpDropdownContent active={isDesktopServicesOpen && desktopServicesTab === 'mcp'} />
        ) : null}

        {desktopServicesTab === 'usage' ? (
          <div className="overflow-x-hidden">
            <div className="flex items-center justify-between gap-3 border-b border-[var(--interactive-border)] px-4 py-2.5">
              <div className="flex min-w-0 items-baseline gap-2">
                <span className="typography-ui-header font-semibold text-foreground">{t('header.services.rateLimits')}</span>
                <span className="truncate typography-micro text-muted-foreground">{t('header.services.lastUpdated', { time: formatTime(quotaLastUpdated, timeFormatPreference) })}</span>
              </div>
              <div className="flex items-center gap-1.5">
                <div className="h-7 w-[10.5rem]">
                  <SortableTabsStrip
                    items={quotaDisplayTabItems}
                    activeId={quotaDisplayMode}
                    onSelect={(tabID) => void handleDisplayModeChange(tabID as 'usage' | 'remaining')}
                    layoutMode="fit"
                    variant="active-pill"
                    activePillInsetClassName="gap-0.5 px-px py-0"
                    className="h-full"
                  />
                </div>
                <button
                  type="button"
                  className={cn(
                    'inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors',
                    'hover:text-foreground hover:bg-interactive-hover',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'
                  )}
                  onClick={handleUsageRefresh}
                  disabled={isQuotaLoading || isUsageRefreshSpinning}
                  aria-label={t('header.services.refreshRateLimitsAria')}
                >
                  <Icon name="refresh" className={cn('h-4 w-4', isUsageRefreshSpinning && 'animate-spin')} />
                </button>
              </div>
            </div>

            {!hasRateLimits ? (
              <div className="px-4 py-5 text-center">
                <span className="typography-ui-label text-muted-foreground">{t('header.services.noRateLimits')}</span>
              </div>
            ) : null}

            {/* One elevated card per provider (same card language as the mobile
                usage popover) instead of a flat run of divider-separated rows. */}
            <div className="space-y-2 px-3 py-2.5">
              <SortableUsageList ids={rateLimitGroups.map((group) => group.providerId)}>
              {rateLimitGroups.map((group) => {
                const providerExpandedFamilies = expandedFamilies[group.providerId] ?? [];
                const multiAccount = hasMultipleAccountSections(group.entries.map(([, window]) => window));
                const cardRefreshTarget = !multiAccount && group.result ? resolveMagpieRefreshTarget(group.result) : null;
                return (
                  <SortableUsageItem key={group.providerId} id={group.providerId} className="min-w-0 rounded-xl bg-[var(--surface-muted)] p-3">
                    <div className="flex items-center gap-2 pb-2">
                      <UsageProviderLogo providerId={group.providerId} name={group.providerName} className="h-4 w-4" />
                      <span className="min-w-0 flex-1 truncate typography-ui-label font-medium text-foreground">{group.providerName}</span>
                      {cardRefreshTarget ? (
                        <MagpieQuotaRefreshButton
                          size="card"
                          label={t('usageInsights.actions.refreshProvider', { provider: group.providerName })}
                          refreshing={isMagpieTargetRefreshing(refreshingMagpieKeys, cardRefreshTarget)}
                          onRefresh={() => {
                            void refreshItem(cardRefreshTarget);
                          }}
                        />
                      ) : null}
                    </div>
                    {group.entries.length === 0 && (!group.modelFamilies || group.modelFamilies.length === 0) ? (
                      <div>
                        <span className="typography-ui-label text-muted-foreground">{group.error ?? t('header.services.noRateLimitsReported')}</span>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        <UsageRingGrid
                          items={group.entries.map(([label, window]) => ({
                            key: `${group.providerId}-${label}`,
                            label: formatWindowLabel(window.label ?? label),
                            window,
                            paceKey: label,
                          }))}
                          displayMode={quotaDisplayMode}
                          timeFormatPreference={timeFormatPreference}
                          showPace={showPredValues}
                          renderSectionAction={multiAccount && group.result ? (section) => {
                            const resolved = resolveMagpieAccountTargetForWindows(
                              group.result,
                              section.items.map((item) => item.window),
                            );
                            if (!resolved) return null;
                            return (
                              <MagpieQuotaRefreshButton
                                size="account"
                                label={t('usageInsights.actions.refreshAccount', { account: resolved.label })}
                                refreshing={isMagpieTargetRefreshing(refreshingMagpieKeys, resolved.target)}
                                onRefresh={() => {
                                  void refreshItem(resolved.target);
                                }}
                              />
                            );
                          } : undefined}
                        />
                        {group.modelFamilies && group.modelFamilies.length > 0 ? (
                          <div className="space-y-0.5">
                            {group.modelFamilies.map((family) => {
                              const familyKey = family.familyId ?? 'other';
                              const isExpanded = providerExpandedFamilies.includes(familyKey);
                              return (
                                <Collapsible
                                  key={familyKey}
                                  open={isExpanded}
                                  onOpenChange={() => toggleFamilyExpanded(group.providerId, familyKey)}
                                >
                                  <CollapsibleTrigger className="flex w-full items-center justify-between rounded-md px-1 py-1.5 text-left hover:bg-[var(--interactive-hover)]/50 transition-colors">
                                    <span className="typography-ui-label font-medium text-foreground">{family.familyLabel}</span>
                                    {isExpanded ? <Icon name="arrow-down-s" className="h-4 w-4 text-muted-foreground" /> : <Icon name="arrow-right-s" className="h-4 w-4 text-muted-foreground" />}
                                  </CollapsibleTrigger>
                                  <CollapsibleContent>
                                    <div className="space-y-2.5 pb-1 pl-1 pt-1">
                                      {family.models.map(([modelName, window]) => {
                                        const displayPercent = quotaDisplayMode === 'remaining' ? window.remainingPercent : window.usedPercent;
                                        const paceInfo = calculatePace(window.usedPercent, window.resetAt, window.windowSeconds);
                                        const expectedMarker = paceInfo?.dailyAllocationPercent != null
                                          ? (quotaDisplayMode === 'remaining'
                                              ? 100 - calculateExpectedUsagePercent(paceInfo.elapsedRatio)
                                              : calculateExpectedUsagePercent(paceInfo.elapsedRatio))
                                          : null;
                                        const metricLabel = formatQuotaValueLabel(window.valueLabel, displayPercent);
                                        return (
                                          <div key={`${group.providerId}-${modelName}`} className="flex flex-col gap-1.5">
                                            <div className="flex min-w-0 items-center justify-between gap-3">
                                              <span className="truncate typography-micro text-muted-foreground">{getDisplayModelName(modelName)}</span>
                                              <span className="typography-ui-label tabular-nums text-foreground">
                                                {metricLabel === '-' ? '' : metricLabel}
                                              </span>
                                            </div>
                                            <UsageProgressBar
                                              percent={displayPercent}
                                              tonePercent={window.usedPercent}
                                              className="h-1.5"
                                              expectedMarkerPercent={expectedMarker}
                                            />
                                            {paceInfo && showPredValues ? <PaceIndicator paceInfo={paceInfo} compact /> : null}
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </CollapsibleContent>
                                </Collapsible>
                              );
                            })}
                          </div>
                        ) : null}
                      </div>
                    )}
                  </SortableUsageItem>
                );
              })}
              </SortableUsageList>
            </div>
          </div>
        ) : null}

      </DropdownMenuContent>
    </DropdownMenu>
  );
});

const isSameContextUsage = (
  a: SessionContextUsage | null,
  b: SessionContextUsage | null,
): boolean => {
  if (a === b) return true;
  if (!a || !b) return false;

  return a.totalTokens === b.totalTokens
    && a.pending === b.pending
    && a.percentage === b.percentage
    && a.contextLimit === b.contextLimit
    && (a.outputLimit ?? 0) === (b.outputLimit ?? 0)
    && (a.normalizedOutput ?? 0) === (b.normalizedOutput ?? 0)
    && a.thresholdLimit === b.thresholdLimit
    && (a.lastMessageId ?? '') === (b.lastMessageId ?? '');
};


const formatTime = (timestamp: number | null, timeFormatPreference: 'auto' | '12h' | '24h') => {
  if (!timestamp) return '-';
  try {
    return formatTimeForPreference(timestamp, timeFormatPreference, { fallback: '-' });
  } catch {
    return '-';
  }
};

const normalize = (value: string): string => {
  if (!value) return '';

  // Keep in sync with useUIStore.normalizeDirectoryPath / ContextPanel keys.
  const raw = value.replace(/\\/g, '/');
  const hadUncPrefix = raw.startsWith('//');
  let normalized = raw.replace(/\/+$/g, '');
  normalized = normalized.replace(/\/+/g, '/');

  if (hadUncPrefix && !normalized.startsWith('//')) {
    normalized = `/${normalized}`;
  }

  if (normalized === '') {
    return raw.startsWith('/') ? '/' : '';
  }

  return normalized;
};

const getActiveContextMode = (panelState: {
  isOpen: boolean;
  activeTabId: string | null;
  tabs: Array<{ id: string; mode: ContextPanelMode }>;
} | undefined): ContextPanelMode | null => {
  if (!panelState?.isOpen || !Array.isArray(panelState.tabs) || panelState.tabs.length === 0) {
    return null;
  }

  const activeTab = panelState.tabs.find((tab) => tab.id === panelState.activeTabId) ?? panelState.tabs[panelState.tabs.length - 1];
  return activeTab?.mode ?? null;
};

interface TabConfig {
  id: MainTab;
  label: string;
  icon: IconName | 'diff';
  badge?: number;
  showDot?: boolean;
}

interface RateLimitGroup {
  providerId: string;
  providerName: string;
  result?: ProviderResult;
  entries: Array<[string, UsageWindow]>;
  error?: string;
  modelFamilies?: Array<{
    familyId: string | null;
    familyLabel: string;
    models: Array<[string, UsageWindow]>;
  }>;
}

interface HeaderProps {
  onToggleLeftDrawer?: () => void;
  onToggleRightDrawer?: () => void;
  leftDrawerOpen?: boolean;
  rightDrawerOpen?: boolean;
}

export const Header: React.FC<HeaderProps> = (props) => {
  const hostId = useProjectsStore((state) => state.projects.find((project) => project.id === state.activeProjectId)?.hostId);
  return hostId ? <RemoteHeader {...props} hostId={hostId} /> : <HeaderContent {...props} />;
};

const RemoteHeader: React.FC<HeaderProps & { hostId: string }> = ({ hostId, ...props }) => {
  const host = useHostRuntime();
  const runtime = useRemoteProjectRuntime(true);
  const summaries = useRemoteHostSummaries(runtime.registry, hostId);
  const hostName = runtime.catalog?.hosts.find((host) => host.id === hostId)?.name ?? hostId;
  return <HeaderContent {...props} remoteSummaries={summaries.data} remoteHostName={hostName} remoteRegistry={host?.registry ?? runtime.registry} />;
};

const RemoteHeaderSessionTitle = React.memo(({ entry, sessionId, fallback }: { entry: HostRuntimeEntry; sessionId: string; fallback: string }) => {
  const options = React.useMemo<UseQueryOptions<SessionInfo, Error, string | null>>(() => ({
    queryKey: [...entry.queryScope, 'chat', sessionId, 'session'],
    queryFn: skipToken,
    enabled: false,
    staleTime: Infinity,
    gcTime: Infinity,
    select: (session: SessionInfo) => session.id === sessionId ? session.title?.trim() || null : null,
  }), [entry, sessionId]);
  const title = useQuery(options, queryClient).data;
  return <>{title ?? fallback}</>;
});

/** Observe the already-demanded transcript; usage never creates a second content lease. */
const RemoteHeaderContextUsage = React.memo(({ entry, sessionId, onClick, pressed }: { entry: HostRuntimeEntry; sessionId: string; onClick: () => void; pressed: boolean }) => {
  const location = entry.location;
  const revision = React.useSyncExternalStore(subscribeTranscriptRepositoryBinding, getTranscriptRepositoryBindingRevision, getTranscriptRepositoryBindingRevision);
  const binding = React.useMemo(() => {
    const bound = getTranscriptRepository(location);
    return { revision, repository: bound, scope: bound ? transcriptScope(location, sessionId) : null };
  }, [location, sessionId, revision]);
  const { repository, scope } = binding;
  const subscribe = React.useMemo(() => (notify: () => void) => repository && scope ? repository.subscribe(scope, notify) : () => {}, [repository, scope]);
  const read = React.useMemo(() => () => repository && scope ? repository.getTranscript(scope) : null, [repository, scope]);
  const transcript = React.useSyncExternalStore(subscribe, read, read);
  const providerOptions = React.useMemo(() => ({ ...providerCatalogQueryOptions(location.directory, getRuntimeTransportIdentity(), entry), staleTime: Infinity, gcTime: Infinity }), [entry, location.directory]);
  const selection = useSelectionStore((state) => state.getSessionModelSelection(sessionId, location));
  const baseline = React.useMemo(() => {
    if (!transcript) return null;
    for (let index = transcript.messageOrder.length - 1; index >= 0; index--) {
      const message = transcript.messagesByID[transcript.messageOrder[index]];
      if (!message) continue;
      const result = scanContextTokenBaseline([message], (id) => transcript.partsByMessageID[id]);
      if (result) return result;
    }
    return null;
  }, [transcript]);
  const info = baseline && 'messageId' in baseline && transcript ? transcript.messagesByID[baseline.messageId] as { providerID?: string; modelID?: string } : undefined;
  const providerID = selection?.providerId ?? info?.providerID;
  const modelID = selection?.modelId ?? info?.modelID;
  const providers = useQuery({ ...providerOptions, enabled: Boolean(baseline && 'messageId' in baseline && providerID && modelID) }, queryClient);
  const model = providers.data?.providers.find((provider) => provider.id === providerID)?.models[modelID ?? ''];
  const usage = buildSessionContextUsage(baseline, model?.limit?.context ?? 0, model?.limit?.output ?? 0);
  const contextLimit = usage?.contextLimit ?? 0;
  const totalTokens = usage?.totalTokens ?? 0;
  return <ContextUsageDisplay
    pending={!usage || usage.pending || contextLimit <= 0}
    totalTokens={totalTokens}
    percentage={contextLimit > 0 ? Math.min(999, totalTokens / contextLimit * 100) : 0}
    colorPercentage={usage?.percentage}
    contextLimit={contextLimit}
    outputLimit={usage?.outputLimit ?? 0}
    size="compact"
    appearance="subtle"
    onClick={onClick}
    pressed={pressed}
  />;
});

const HeaderContent: React.FC<HeaderProps & { remoteSummaries?: RemoteHostSummaries; remoteHostName?: string; remoteRegistry?: HostRuntimeRegistry }> = ({
  onToggleLeftDrawer,
  onToggleRightDrawer,
  leftDrawerOpen,
  rightDrawerOpen,
  remoteSummaries,
  remoteHostName,
  remoteRegistry,
}) => {
  const { t } = useI18n();
  const setSessionSwitcherOpen = useUIStore((state) => state.setSessionSwitcherOpen);
  const toggleSidebar = useUIStore((state) => state.toggleSidebar);
  const isSidebarOpen = useUIStore((state) => state.isSidebarOpen);
  const toggleBottomTerminal = useUIStore((state) => state.toggleBottomTerminal);
  const toggleContextPanel = useUIStore((state) => state.toggleContextPanel);
  const openContextOverview = useUIStore((state) => state.openContextOverview);
  const openContextBrowser = useUIStore((state) => state.openContextBrowser);
  const closeContextPanel = useUIStore((state) => state.closeContextPanel);
  const activeMainTab = useUIStore((state) => state.activeMainTab);
  const setActiveMainTab = useUIStore((state) => state.setActiveMainTab);
  const shortcutOverrides = useUIStore((state) => state.shortcutOverrides);
  const timeFormatPreference = useUIStore((state) => state.timeFormatPreference);

  const getCurrentModel = useConfigStore((state) => state.getCurrentModel);
  const runtimeApis = useRuntimeAPIs();

  const localDraftOpen = useSessionUIStore((state) => Boolean(state.newSessionDraft?.open));
  const localSessionId = useSessionUIStore((state) => state.currentSessionId);
  const activeProject = useProjectsStore((state) => {
    if (!state.activeProjectId) {
      return null;
    }
    return state.projects.find((project) => project.id === state.activeProjectId) ?? null;
  });
  const isRemoteProject = !!activeProject?.hostId;
  const remoteSelection = useSessionNavigationStore((state) => state.remoteSession);
  const remoteSession = activeProject?.hostId && remoteSelection?.projectId === activeProject.id && remoteSelection.location.hostId === activeProject.hostId
    && (!activeProject.hubId || remoteSelection.location.hubId === activeProject.hubId) ? remoteSelection : null;
  const currentSessionId = isRemoteProject ? remoteSession?.sessionId ?? null : localSessionId;
  const isNewSessionDraftOpen = isRemoteProject ? !remoteSession?.sessionId : localDraftOpen;
  const currentSessionMessagesResolved = useSessionMessagesResolved(isRemoteProject ? '' : currentSessionId ?? '');
  const localSession = useCurrentSessionEntity(isRemoteProject ? null : currentSessionId);
  const projects = useProjectsStore((state) => state.projects);
  const currentSession = React.useMemo(() => {
    if (!isRemoteProject) return localSession;
    const directory = remoteSession?.location.directory ?? activeProject?.path;
    const hubId = activeProject?.hubId ?? remoteRegistry?.hubId;
    const hostId = activeProject?.hostId;
    // The selection already names this project; a workspace's ID claims directories it shares with a single project.
    const workspaceId = activeProject && 'remoteProjectId' in activeProject && activeProject.paths ? String(activeProject.remoteProjectId) : null;
    if (!directory || !hubId || !hostId || resolveRemoteProjectOwner(projects, hubId, hostId, directory, remoteSummaries?.worktrees, workspaceId)?.id !== activeProject?.id) return undefined;
    return remoteSummaries?.directories.find((item) => item.directory === directory)?.sessions.find((session) => session.id === currentSessionId && session.directory === directory);
  }, [isRemoteProject, localSession, remoteSession?.location.directory, activeProject, remoteRegistry?.hubId, projects, remoteSummaries, currentSessionId]);
  const activeProjectLabel = React.useMemo(() => {
    if (!activeProject) {
      return null;
    }

    const pathSegments = activeProject.path.split(/[\\/]/).filter(Boolean);
    return pathSegments[pathSegments.length - 1] ?? null;
  }, [activeProject]);
  const quotaResults = useQuotaStore((state) => state.results);
  const fetchAllQuotas = useQuotaStore((state) => state.fetchAllQuotas);
  const isQuotaLoading = useQuotaStore((state) => state.isLoading);
  const quotaLastUpdated = useQuotaStore((state) => state.lastUpdated);
  const quotaDisplayMode = useQuotaStore((state) => state.displayMode);
  const showPredValues = useQuotaStore((state) => state.showPredValues);
  const dropdownProviderIds = useQuotaStore((state) => state.dropdownProviderIds);
  const providerOrder = useQuotaStore((state) => state.providerOrder);
  const loadQuotaSettings = useQuotaStore((state) => state.loadSettings);
  const setQuotaDisplayMode = useQuotaStore((state) => state.setDisplayMode);

  const { isMobile } = useDeviceInfo();
  const githubAuthStatus = useGitHubAuthQuery().data ?? null;
  const setGitHubAuthStatus = useGitHubAuthStore((state) => state.setStatus);

  const headerRef = React.useRef<HTMLElement | null>(null);

  const [isDesktopApp, setIsDesktopApp] = React.useState<boolean>(() => {
    if (typeof window === 'undefined') {
      return false;
    }
    return isDesktopShell();
  });
  const hasElectronDesktopIPC = React.useMemo(() => canUseElectronDesktopIPC(), []);
  const usesSolidWindowsChrome = isDesktopApp && getElectronPlatform() === 'win32';
  const isTabletStandalonePwa = useTabletStandalonePwaRuntime();
  const isDesktopWindowFullscreen = useDesktopWindowFullscreen();

  const isMacPlatform = React.useMemo(() => {
    if (typeof navigator === 'undefined') {
      return false;
    }
    return /Macintosh|Mac OS X/.test(navigator.userAgent || '');
  }, []);

  const { usesFramelessChrome, side: windowControlsSide } = useDesktopWindowControlsLayout();

  const macosMajorVersion = React.useMemo(() => {
    if (typeof window === 'undefined') {
      return null;
    }

    const injected = (window as unknown as { __YURI_MACOS_MAJOR__?: unknown }).__YURI_MACOS_MAJOR__;
    if (typeof injected === 'number' && Number.isFinite(injected) && injected > 0) {
      return injected;
    }

    // Fallback: WebKit reports "Mac OS X 10_15_7" format where 10 is legacy prefix
    if (typeof navigator === 'undefined') {
      return null;
    }
    const match = (navigator.userAgent || '').match(/Mac OS X (\d+)[._](\d+)/);
    if (!match) {
      return null;
    }
    const first = Number.parseInt(match[1], 10);
    const second = Number.parseInt(match[2], 10);
    if (Number.isNaN(first)) {
      return null;
    }
    return first === 10 ? second : first;
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    setIsDesktopApp(isDesktopShell());
  }, []);

  const currentModel = getCurrentModel();
  const limit = currentModel && typeof currentModel.limit === 'object' && currentModel.limit !== null
    ? (currentModel.limit as Record<string, unknown>)
    : null;
  const contextLimit = (limit && typeof limit.context === 'number' ? limit.context : 0);
  const outputLimit = (limit && typeof limit.output === 'number' ? limit.output : 0);
  const measuredContextUsage = useSessionContextUsage(isRemoteProject ? '' : currentSessionId ?? '', contextLimit, outputLimit);
  const contextUsage = isNewSessionDraftOpen ? null : measuredContextUsage;
  const [stableDesktopContextUsage, setStableDesktopContextUsage] = React.useState<SessionContextUsage | null>(null);
  const isContextUsageResolvedForSession = !currentSessionId || currentSessionMessagesResolved;

  useEffect(() => {
    if (!currentSessionId) {
      setStableDesktopContextUsage((prev) => (prev === null ? prev : null));
      return;
    }

    if (contextUsage) {
      setStableDesktopContextUsage((prev) => (isSameContextUsage(prev, contextUsage) ? prev : contextUsage));
      return;
    }

    if (isContextUsageResolvedForSession) {
      setStableDesktopContextUsage((prev) => (prev === null ? prev : null));
    }
  }, [contextUsage, currentSessionId, isContextUsageResolvedForSession]);

  const isSessionSwitcherOpen = useUIStore((state) => state.isSessionSwitcherOpen);
  const githubAvatarUrl = githubAuthStatus?.connected ? (githubAuthStatus.user?.avatarUrl ?? null) : null;
  const githubLogin = githubAuthStatus?.connected ? (githubAuthStatus.user?.login ?? null) : null;
  const githubAccounts = githubAuthStatus?.accounts ?? [];
  const [isSwitchingGitHubAccount, setIsSwitchingGitHubAccount] = React.useState(false);
  const [isMobileRateLimitsOpen, setIsMobileRateLimitsOpen] = React.useState(false);
  const [isDesktopServicesOpen, setIsDesktopServicesOpen] = React.useState(false);
  const [isUsageRefreshSpinning, setIsUsageRefreshSpinning] = React.useState(false);
  const [currentInstanceLabel, setCurrentInstanceLabel] = React.useState('Local');
  const [currentInstanceSupportsUpdate, setCurrentInstanceSupportsUpdate] = React.useState(false);
  const [desktopServicesTab, setDesktopServicesTab] = React.useState<'instance' | 'usage' | 'mcp'>(
    isDesktopApp ? 'instance' : 'usage'
  );
  const [mobileServicesTab, setMobileServicesTab] = React.useState<'usage' | 'mcp'>('usage');
  useEffect(() => {
    if (!isDesktopApp && desktopServicesTab === 'instance') {
      setDesktopServicesTab('usage');
    }
  }, [desktopServicesTab, isDesktopApp]);

  const isVSCode = React.useMemo(() => isVSCodeRuntime(), []);
  const showDesktopHeaderContextUsage = !isRemoteProject && !isVSCode
    && activeMainTab === 'chat'
    && !!stableDesktopContextUsage;
  const desktopHeaderDisplayPercentage = stableDesktopContextUsage && stableDesktopContextUsage.contextLimit > 0
    ? Math.min(999, (stableDesktopContextUsage.totalTokens / stableDesktopContextUsage.contextLimit) * 100)
    : 0;

  const refreshCurrentInstanceLabel = useEvent(async () => {
    if (typeof window === 'undefined' || !isDesktopApp) {
      return;
    }

    try {
      if (isDesktopLocalOriginActive()) {
        setCurrentInstanceLabel('Local');
        setCurrentInstanceSupportsUpdate(false);
        return;
      }
      const transport = getRuntimeTransportIdentity();
      const cfg = await desktopHostsGet();
      if (getRuntimeTransportIdentity() !== transport) return;
      const runtimeApiBaseUrl = getRuntimeApiBaseUrl();
      const runtimeKey = getRuntimeKey();
      const hostId = runtimeKey.startsWith('host:') ? runtimeKey.slice(5) : null;
      const match = (hostId ? cfg.hosts.find((host) => host.id === hostId) : undefined) ?? cfg.hosts.find((host) => {
        return runtimeApiBaseUrl ? locationMatchesHost(runtimeApiBaseUrl, getDesktopHostApiUrl(host)) : false;
      });

      if (getRuntimeApiBaseUrl() !== runtimeApiBaseUrl) return;
      setCurrentInstanceSupportsUpdate(Boolean(runtimeApiBaseUrl));

      if (match?.label?.trim()) {
        setCurrentInstanceLabel(redactSensitiveUrl(match.label.trim()));
        return;
      }

      setCurrentInstanceLabel('Instance');
    } catch {
      setCurrentInstanceLabel('Local');
      setCurrentInstanceSupportsUpdate(false);
    }
  });

  useEffect(() => {
    void refreshCurrentInstanceLabel();
  }, [isDesktopApp]);

  useQuotaAutoRefresh();
  const { refreshingMagpieKeys, refreshItem: refreshMagpieItem } = useMagpieQuotaRefreshAction();
  const selectedModels = useQuotaStore((state) => state.selectedModels);
  const expandedFamilies = useQuotaStore((state) => state.expandedFamilies);
  const toggleFamilyExpanded = useQuotaStore((state) => state.toggleFamilyExpanded);

  const rateLimitGroups = React.useMemo(() => {
    const groups: RateLimitGroup[] = [];

    for (const provider of quotaProviders(quotaResults, providerOrder)) {
      if (!dropdownProviderIds.includes(provider.id)) {
        continue;
      }
      const result = quotaResults.find((entry) => entry?.providerId === provider.id);
      const windows = (result?.usage?.windows ?? {}) as Record<string, UsageWindow>;
      const models = result?.usage?.models;
      const entries = tagWindowsWithAccount(Object.entries(windows), result?.usage?.accounts);

      const group: RateLimitGroup = {
        providerId: provider.id,
        providerName: provider.name,
        result,
        entries,
        error: (result && !result.ok && result.configured) ? result.error : undefined,
      };

      // Add model families if provider has per-model quotas
      if (models && Object.keys(models).length > 0) {
        const providerSelectedModels = selectedModels[provider.id] ?? [];
        // hasExplicitSelection = true means user has selected specific models to show
        // If the array exists but is empty, treat as "show all" (user cleared selection)
        const hasExplicitSelection = providerSelectedModels.length > 0;
        const modelGroups = groupModelsByFamily(models, provider.id);
        const families = getAllModelFamilies(provider.id);
        const sortedFamilies = sortModelFamilies(families);

        group.modelFamilies = [];

        // Add predefined families first
        for (const family of sortedFamilies) {
          const modelNames = modelGroups.get(family.id) ?? [];
          if (modelNames.length === 0) continue;

          // Filter to selected models only, OR show all if nothing selected
          const selectedModelNames = hasExplicitSelection
            ? modelNames.filter((m: string) => providerSelectedModels.includes(m))
            : modelNames;
          if (selectedModelNames.length === 0) continue;

          const familyModels: Array<[string, UsageWindow]> = [];
          for (const modelName of selectedModelNames) {
            const modelUsage = models[modelName] as { windows?: Record<string, UsageWindow> } | undefined;
            if (modelUsage?.windows) {
              const windowEntries = Object.entries(modelUsage.windows);
              if (windowEntries.length > 0) {
                familyModels.push([modelName, windowEntries[0][1]]);
              }
            }
          }

          if (familyModels.length > 0) {
            group.modelFamilies.push({
              familyId: family.id,
              familyLabel: family.label,
              models: familyModels,
            });
          }
        }

        // Add "Other" family for remaining models
        const otherModelNames = modelGroups.get(null) ?? [];
        const selectedOtherModels = hasExplicitSelection
          ? otherModelNames.filter((m: string) => providerSelectedModels.includes(m))
          : otherModelNames;
        if (selectedOtherModels.length > 0) {
          const otherModels: Array<[string, UsageWindow]> = [];
          for (const modelName of selectedOtherModels) {
            const modelUsage = models[modelName] as { windows?: Record<string, UsageWindow> } | undefined;
            if (modelUsage?.windows) {
              const windowEntries = Object.entries(modelUsage.windows);
              if (windowEntries.length > 0) {
                otherModels.push([modelName, windowEntries[0][1]]);
              }
            }
          }
          if (otherModels.length > 0) {
            group.modelFamilies.push({
              familyId: null,
              familyLabel: t('header.services.modelFamily.other'),
              models: otherModels,
            });
          }
        }
      }

      const hasFamilies = Boolean(group.modelFamilies && group.modelFamilies.length > 0);
      if (!group.error && !hasFamilies && isUnlimitedOnly(entries.map(([, window]) => window))) {
        continue;
      }
      if (entries.length > 0 || hasFamilies || group.error) {
        groups.push(group);
      }
    }

    return groups;
  }, [dropdownProviderIds, providerOrder, quotaResults, selectedModels, t]);
  const hasRateLimits = rateLimitGroups.length > 0;
  React.useEffect(() => {
    void loadQuotaSettings();
  }, [loadQuotaSettings]);
  const handleDisplayModeChange = React.useCallback(async (mode: 'usage' | 'remaining') => {
    setQuotaDisplayMode(mode);
    try {
      await updateDesktopSettings({ usageDisplayMode: mode });
    } catch (error) {
      console.warn('Failed to update usage display mode:', error);
    }
  }, [setQuotaDisplayMode]);

  const handleUsageRefresh = React.useCallback(() => {
    if (isUsageRefreshSpinning) return;
    setIsUsageRefreshSpinning(true);
    const minSpinPromise = new Promise(resolve => setTimeout(resolve, 500));
    Promise.all([fetchAllQuotas(), minSpinPromise]).finally(() => {
      setIsUsageRefreshSpinning(false);
    });
  }, [fetchAllQuotas, isUsageRefreshSpinning]);

  const worktreePath = useSessionUIStore((state) => {
    if (isRemoteProject || !currentSessionId) return '';
    return state.worktreeMetadata.get(currentSessionId)?.path ?? '';
  });

  const worktreeDirectory = React.useMemo(() => {
    return normalize(worktreePath || '');
  }, [worktreePath]);

  const sessionDirectory = React.useMemo(() => {
    const raw = typeof currentSession?.directory === 'string' ? currentSession.directory : '';
    return normalize(raw || '');
  }, [currentSession?.directory]);

  const draftDirectory = useSessionUIStore((state) => {
    if (!state.newSessionDraft?.open) {
      return '';
    }
    return normalize(state.newSessionDraft.bootstrapPendingDirectory ?? state.newSessionDraft.directoryOverride ?? '');
  });

  const openDirectory = React.useMemo(() => {
    return isRemoteProject ? remoteSession?.location.directory ?? activeProject?.path ?? '' : worktreeDirectory || sessionDirectory || draftDirectory;
  }, [isRemoteProject, remoteSession?.location.directory, activeProject?.path, draftDirectory, sessionDirectory, worktreeDirectory]);

  // Same directory ContextPanel reads — keeps open/close keyed to the visible panel.
  const effectiveDirectory = useEffectiveDirectory();
  const effectiveLocationKey = remoteSession ? locationKey(remoteSession.location) : activeProject?.hostId && activeProject.hubId
    ? locationKey({ hubId: activeProject.hubId, hostId: activeProject.hostId, directory: effectiveDirectory ?? activeProject.path }) : '';

  const contextActionDirectory = React.useMemo(() => {
    return isRemoteProject ? effectiveLocationKey : normalize(effectiveDirectory || openDirectory || activeProject?.path || '');
  }, [isRemoteProject, effectiveLocationKey, activeProject?.path, effectiveDirectory, openDirectory]);
  const currentContextPanel = useUIStore((state) => getContextPanelState(state, contextActionDirectory));
  const isPreviewPanelOpen = Boolean(currentContextPanel?.isOpen);
  const handleTogglePreviewPanel = useEvent(() => toggleContextPanel(contextActionDirectory));

  const currentSessionTitle = React.useMemo(() => {
    if (!currentSessionId) {
      return activeProjectLabel ?? 'Yuri';
    }
    const trimmedTitle = currentSession?.title?.trim();
    return trimmedTitle && trimmedTitle.length > 0 ? trimmedTitle : 'Untitled Session';
  }, [activeProjectLabel, currentSession?.title, currentSessionId]);

  const headerSessionIdentityKey = isNewSessionDraftOpen
    ? 'draft'
    : isRemoteProject && remoteSession?.sessionId
      ? `remote:${locationKey(remoteSession.location)}:${remoteSession.sessionId}`
      : currentSessionId
        ? `local:${currentSessionId}`
        : null;
  const sessionTitleTransitionRef = useSessionHeaderTitleTransition(headerSessionIdentityKey);

  const actionDirectory = React.useMemo(() => {
    return isRemoteProject ? openDirectory : normalize(openDirectory || activeProject?.path || '');
  }, [isRemoteProject, activeProject?.path, openDirectory]);

  const activeProjectRef = React.useMemo(() => {
    if (!activeProject) {
      return null;
    }
    return { id: activeProject.id, path: activeProject.path, hostId: activeProject.hostId, hubId: activeProject.hubId };
  }, [activeProject]);

  const lastProjectActionsContextRef = React.useRef<{
    projectRef: { id: string; path: string; hostId?: string; hubId?: string };
    directory: string;
  } | null>(null);

  React.useEffect(() => {
    if (!activeProjectRef || !actionDirectory) {
      return;
    }
    lastProjectActionsContextRef.current = {
      projectRef: activeProjectRef,
      directory: actionDirectory,
    };
  }, [actionDirectory, activeProjectRef]);

  const projectActionsContext = React.useMemo(() => {
    if (activeProjectRef && actionDirectory) {
      return { projectRef: activeProjectRef, directory: actionDirectory };
    }
    return lastProjectActionsContextRef.current;
  }, [actionDirectory, activeProjectRef]);

  const handleGitHubAccountSwitch = React.useCallback(async (accountId: string) => {
    if (!accountId || isSwitchingGitHubAccount) return;
    setIsSwitchingGitHubAccount(true);
    try {
      const payload = runtimeApis.github
        ? await runtimeApis.github.authActivate(accountId)
        : await (async () => {
          const response = await runtimeFetch('/api/github/auth/activate', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify({ accountId }),
          });
          const body = (await response.json().catch(() => null)) as
            | (GitHubAuthStatus & { error?: string })
            | null;
          if (!response.ok || !body) {
            throw new Error(body?.error || response.statusText);
          }
          return body;
        })();

      setGitHubAuthStatus(payload);
    } catch (error) {
      console.error('Failed to switch GitHub account:', error);
    } finally {
      setIsSwitchingGitHubAccount(false);
    }
  }, [isSwitchingGitHubAccount, runtimeApis.github, setGitHubAuthStatus]);

  const blurActiveElement = React.useCallback(() => {
    if (typeof document === 'undefined') {
      return;
    }

    const active = document.activeElement as HTMLElement | null;
    if (!active) {
      return;
    }

    const tagName = active.tagName;
    const isInput = tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT';

    if (isInput || active.isContentEditable) {
      active.blur();
    }
  }, []);

  const handleOpenSessionSwitcher = React.useCallback(() => {
    if (isMobile) {
      blurActiveElement();
      setSessionSwitcherOpen(!isSessionSwitcherOpen);
      return;
    }
    toggleSidebar();
  }, [blurActiveElement, isMobile, isSessionSwitcherOpen, setSessionSwitcherOpen, toggleSidebar]);

  const handleOpenDraftMiniChat = React.useCallback(() => {
    if (isRemoteProject) return;
    void invokeDesktop('desktop_open_draft_mini_chat_window', {
      directory: normalize(openDirectory || activeProject?.path || ''),
      projectId: activeProject?.id ?? null,
      apiBaseUrl: getRuntimeApiBaseUrl(),
      clientToken: getRuntimeBearerTokenSync(),
    }).catch((error) => {
      console.warn('[header] failed to open draft mini chat window', error);
    });
  }, [isRemoteProject, activeProject?.id, activeProject?.path, openDirectory]);

  const handleOpenCurrentMiniChat = React.useCallback(() => {
    if (isRemoteProject) return;
    if (isNewSessionDraftOpen) {
      handleOpenDraftMiniChat();
      return;
    }

    if (!currentSessionId) {
      return;
    }
    void invokeDesktop('desktop_open_session_mini_chat_window', {
      sessionId: currentSessionId,
      directory: normalize(openDirectory || activeProject?.path || ''),
      apiBaseUrl: getRuntimeApiBaseUrl(),
      clientToken: getRuntimeBearerTokenSync(),
    }).catch((error) => {
      console.warn('[header] failed to open session mini chat window', error);
    });
  }, [isRemoteProject, activeProject?.path, currentSessionId, handleOpenDraftMiniChat, isNewSessionDraftOpen, openDirectory]);

  const handleOpenContextPanel = React.useCallback(() => {
    const directory = contextActionDirectory;
    if (!directory) {
      return;
    }

    const panelState = currentContextPanel;
    if (getActiveContextMode(panelState) === 'context') {
      closeContextPanel(directory);
      return;
    }

    openContextOverview(directory);
  }, [closeContextPanel, contextActionDirectory, currentContextPanel, openContextOverview]);

  const isContextPanelActive = React.useMemo(() => {
    const directory = contextActionDirectory;
    if (!directory) {
      return false;
    }
    const panelState = currentContextPanel;
    return getActiveContextMode(panelState) === 'context';
  }, [contextActionDirectory, currentContextPanel]);

  const handleOpenContextBrowser = React.useCallback(() => {
    const directory = contextActionDirectory;
    if (!directory) {
      return;
    }

    const panelState = currentContextPanel;
    if (getActiveContextMode(panelState) === 'browser') {
      closeContextPanel(directory);
      return;
    }

    openContextBrowser(directory);
  }, [closeContextPanel, contextActionDirectory, currentContextPanel, openContextBrowser]);

  const isContextBrowserActive = React.useMemo(() => {
    const directory = contextActionDirectory;
    if (!directory) {
      return false;
    }
    const panelState = currentContextPanel;
    return getActiveContextMode(panelState) === 'browser';
  }, [contextActionDirectory, currentContextPanel]);

  const desktopHeaderIconButtonClass = DESKTOP_HEADER_ICON_BUTTON_CLASS;
  const mobileHeaderIconButtonClass = MOBILE_HEADER_ICON_BUTTON_CLASS;
  const mobileActiveHeaderItem = React.useMemo(() => {
    if (isMobileRateLimitsOpen) {
      return 'services';
    }
    if (leftDrawerOpen) {
      return 'sessions';
    }
    if (rightDrawerOpen) {
      return 'git';
    }
    return activeMainTab;
  }, [activeMainTab, isMobileRateLimitsOpen, leftDrawerOpen, rightDrawerOpen]);

  const closeMobileHeaderPanels = React.useCallback(() => {
    setIsMobileRateLimitsOpen(false);
    if (leftDrawerOpen && onToggleLeftDrawer) {
      onToggleLeftDrawer();
    }
    if (rightDrawerOpen && onToggleRightDrawer) {
      onToggleRightDrawer();
    }
    if (!onToggleLeftDrawer && isSessionSwitcherOpen) {
      setSessionSwitcherOpen(false);
    }
  }, [isSessionSwitcherOpen, leftDrawerOpen, onToggleLeftDrawer, onToggleRightDrawer, rightDrawerOpen, setSessionSwitcherOpen]);

  const handleMobileLeftDrawerToggle = React.useCallback(() => {
    if (!leftDrawerOpen) {
      setIsMobileRateLimitsOpen(false);
    }
    onToggleLeftDrawer?.();
  }, [leftDrawerOpen, onToggleLeftDrawer]);

  const handleMobileRightDrawerToggle = React.useCallback(() => {
    if (!rightDrawerOpen) {
      setIsMobileRateLimitsOpen(false);
    }
    onToggleRightDrawer?.();
  }, [onToggleRightDrawer, rightDrawerOpen]);

  // Left padding the header needs to clear the OS window controls (macOS
  // traffic lights / window-controls-overlay). When the sidebar is open this
  // space is owned by the sidebar's top strip instead, so the header drops back
  // to its normal content padding. The full value is published as
  // `--yuri-titlebar-left-inset` so the sidebar strip can mirror it.
  const titlebarLeftInset = React.useMemo(() => {
    if (isDesktopApp && isMacPlatform && !isDesktopWindowFullscreen) {
      return '5.5rem';
    }
    if (isTabletStandalonePwa) {
      return 'max(calc(0.75rem + var(--yuri-wco-left-inset, 0px)), 5.5rem)';
    }
    if ((!isDesktopApp || usesFramelessChrome) && !isVSCode) {
      return 'calc(0.75rem + var(--yuri-wco-left-inset, 0px))';
    }
    return '0.75rem';
  }, [isDesktopApp, isDesktopWindowFullscreen, isMacPlatform, isTabletStandalonePwa, isVSCode, usesFramelessChrome]);

  useEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }
    document.documentElement.style.setProperty('--yuri-titlebar-left-inset', titlebarLeftInset);
  }, [titlebarLeftInset]);

  // Space reserved on the header's left for the persistent overlay when the
  // sidebar is collapsed (the overlay sits over the header then). Split into two
  // spacers so the strip stays a window drag area while the buttons stay
  // clickable: a drag region for the window-controls inset (traffic lights) and
  // a no-drag carve under the control cluster. Both animate so the session title
  // slides in/out in lockstep with the sidebar. When the sidebar is open the
  // overlay is over the sidebar, so the header only keeps normal content padding.
  const headerInsetSpacerWidth = isSidebarOpen ? '0.75rem' : 'var(--yuri-titlebar-left-inset, 0.75rem)';
  const headerControlsSpacerWidth = isSidebarOpen
    ? '0px'
    : 'calc(var(--yuri-titlebar-controls-width, 5.5rem) + 0.5rem)';

  const macosHeaderSizeClass = React.useMemo(() => {
    if (!isDesktopApp || !isMacPlatform || macosMajorVersion === null) {
      return '';
    }
    if (macosMajorVersion >= 26) {
      return 'h-12';
    }
    if (macosMajorVersion <= 15) {
      return 'h-14';
    }
    return '';
  }, [isDesktopApp, isMacPlatform, macosMajorVersion]);

  const webWindowControlsOverlayStyle = React.useMemo<React.CSSProperties | undefined>(() => {
    if ((isDesktopApp && !usesFramelessChrome) || isVSCode) {
      return undefined;
    }

    return {
      // Left inset is handled by the no-drag spacer (see renderDesktop); only
      // the right inset / titlebar height are owned by the window-controls overlay.
      paddingRight: isPreviewPanelOpen ? '0.75rem' : 'calc(0.75rem + var(--yuri-wco-right-inset, 0px))',
      minHeight: 'max(3rem, var(--yuri-wco-titlebar-height, 0px))',
      height: 'max(3rem, var(--yuri-wco-titlebar-height, 0px))',
    };
  }, [isDesktopApp, isVSCode, isPreviewPanelOpen, usesFramelessChrome]);

  const updateHeaderHeight = useEvent((height: number | undefined) => {
    if (!height || typeof document === 'undefined') return;
    const style = document.documentElement.style;
    const value = `${height}px`;
    if (style.getPropertyValue('--yuri-header-height') !== value) {
      style.setProperty('--yuri-header-height', value);
    }
  });

  useResizeObserver(headerRef, ([entry]) => {
    if (!entry) return;
    updateHeaderHeight(entry.borderBoxSize[0]?.blockSize ?? entry.target.getBoundingClientRect().height);
  }, { box: 'border-box' });

  React.useLayoutEffect(() => {
    updateHeaderHeight(headerRef.current?.getBoundingClientRect().height);
  }, [updateHeaderHeight, isMobile, macosHeaderSizeClass]);

  const handleDragStart = React.useCallback(async (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    if (target.closest('.app-region-no-drag')) {
      return;
    }
    if (target.closest('button, a, input, select, textarea')) {
      return;
    }
    if (e.button !== 0) {
      return;
    }
    if (isDesktopApp) {
      await startDesktopWindowDrag();
    }
  }, [isDesktopApp]);

  const tabs: TabConfig[] = React.useMemo(() => {
    if (isMobile) {
      const base: TabConfig[] = [
        { id: 'chat', label: t('layout.mainTab.chat'), icon: "chat-thread" },
      ];

      base.push(
        { id: 'diff', label: t('layout.mainTab.diff'), icon: 'diff' },
        { id: 'files', label: t('layout.mainTab.files'), icon: "folder-6" },
        { id: 'terminal', label: t('layout.mainTab.terminal'), icon: "terminal-box" },
        { id: 'diagram', label: t('layout.mainTab.diagram'), icon: 'file' },
      );

      return base;
    }

    // Desktop: no tabs in header
    return [];
  }, [isMobile, t]);

  const shortcutLabel = React.useCallback((actionId: string) => {
    return formatShortcutForDisplay(getEffectiveShortcutCombo(actionId, shortcutOverrides));
  }, [shortcutOverrides]);

  useEffect(() => {
    // Session tools are desktop-only in this shell; exclusive primaries (schedule/assistant/plan)
    // must never be silently forced back to chat — that caused path/UI desync and overlap.
    if (!isMobile && (activeMainTab === 'git' || activeMainTab === 'terminal' || activeMainTab === 'diff' || activeMainTab === 'files')) {
      setActiveMainTab('chat');
    }
  }, [activeMainTab, isMobile, setActiveMainTab]);

  const servicesTabs = React.useMemo(() => {
    const base: Array<{ value: 'instance' | 'usage' | 'mcp'; label: string; icon: React.ReactNode }> = [];
    if (isDesktopApp) {
      base.push({ value: 'instance', label: t('layout.services.instance'), icon: <Icon name="connection-local" className="h-3.5 w-3.5" /> });
    }
    base.push(
      { value: 'usage', label: t('layout.services.usage'), icon: <Icon name="timer" className="h-3.5 w-3.5" /> },
      { value: 'mcp', label: 'MCP', icon: <McpIcon className="h-3.5 w-3.5" /> }
    );
    return base;
  }, [isDesktopApp, t]);

  const servicesTabItems = React.useMemo(() => {
    return servicesTabs.map((tab) => ({
      id: tab.value,
      label: tab.label,
      icon: tab.icon,
    }));
  }, [servicesTabs]);

  const quotaDisplayTabs = React.useMemo(() => {
    return [
      { value: 'usage' as const, label: t('header.services.used') },
      { value: 'remaining' as const, label: t('header.services.remaining') },
    ];
  }, [t]);

  const quotaDisplayTabItems = React.useMemo(() => {
    return quotaDisplayTabs.map((tab) => ({ id: tab.value, label: tab.label }));
  }, [quotaDisplayTabs]);

  const mobileServicesTabItems = React.useMemo<SortableTabsStripItem[]>(() => {
    return [
      { id: 'usage', label: t('layout.services.usage'), icon: <Icon name="timer" className="h-3.5 w-3.5" /> },
      { id: 'mcp', label: 'MCP', icon: <McpIcon className="h-3.5 w-3.5" /> },
    ];
  }, [t]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (hasModifier(e) && !e.shiftKey && !e.altKey) {
        const num = parseInt(e.key, 10);
        if (num >= 1 && num <= tabs.length) {
          e.preventDefault();
          if (isMobile) {
            blurActiveElement();
            closeMobileHeaderPanels();
          }
          setActiveMainTab(tabs[num - 1].id);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [blurActiveElement, closeMobileHeaderPanels, isMobile, setActiveMainTab, tabs]);

  const applyServicesPanelOpen = useEvent((tab: 'instance' | 'usage') => {
    setDesktopServicesTab(tab);
    setIsDesktopServicesOpen(true);
    void refreshCurrentInstanceLabel();
    if (tab === 'usage' && quotaLastUpdated === null) {
      void fetchAllQuotas();
    }
  });

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const toggleServicesCombo = getEffectiveShortcutCombo('toggle_services_menu', shortcutOverrides);
      if (eventMatchesShortcut(e, toggleServicesCombo)) {
        e.preventDefault();

        const targetTab = isDesktopApp ? 'instance' : 'usage';
        const intent = resolveServicesPanelIntent({
          isOpen: isDesktopServicesOpen,
          activeTab: desktopServicesTab,
          targetTab,
        });
        if (!intent.open) {
          setIsDesktopServicesOpen(false);
        } else {
          applyServicesPanelOpen(intent.tab);
        }
        return;
      }

      const cycleServicesCombo = getEffectiveShortcutCombo('cycle_services_tab', shortcutOverrides);
      if (eventMatchesShortcut(e, cycleServicesCombo)) {
        e.preventDefault();

        const tabValues = servicesTabs.map((tab) => tab.value) as Array<'instance' | 'usage' | 'mcp'>;
        if (tabValues.length === 0) {
          return;
        }

        const currentIndex = tabValues.indexOf(desktopServicesTab);
        const nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % tabValues.length;
        const nextTab = tabValues[nextIndex];
        setDesktopServicesTab(nextTab);
        setIsDesktopServicesOpen(true);
        void refreshCurrentInstanceLabel();
        if (nextTab === 'usage' && quotaLastUpdated === null) {
          void fetchAllQuotas();
        }
        return;
      }

      const openUsageCombo = getEffectiveShortcutCombo('open_usage', shortcutOverrides);
      if (eventMatchesShortcut(e, openUsageCombo)) {
        e.preventDefault();

        const intent = resolveServicesPanelIntent({
          isOpen: isDesktopServicesOpen,
          activeTab: desktopServicesTab,
          targetTab: 'usage',
        });
        if (!intent.open) {
          setIsDesktopServicesOpen(false);
        } else {
          applyServicesPanelOpen(intent.tab);
        }
        return;
      }

    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    shortcutOverrides,
    isDesktopApp,
    isDesktopServicesOpen,
    desktopServicesTab,
    servicesTabs,
    quotaLastUpdated,
    fetchAllQuotas,
    refreshCurrentInstanceLabel,
    applyServicesPanelOpen,
  ]);

  const renderTab = (tab: TabConfig) => {
    const isActive = activeMainTab === tab.id;
    const isDiffTab = tab.icon === 'diff';
    const tabIconName = isDiffTab ? null : (tab.icon as IconName);
    const isChatTab = tab.id === 'chat';

    const renderIcon = (iconSize: number) => {
      if (isDiffTab) {
        return <DiffIcon size={iconSize} />;
      }
      return tabIconName ? <Icon name={tabIconName} className={`h-${iconSize/4} w-${iconSize/4}`} /> : null;
    };

    const tabButton = (
      <button
        type="button"
        onClick={() => setActiveMainTab(tab.id)}
          className={cn(
            'relative flex h-8 items-center gap-2 px-3 rounded-lg typography-ui-label font-medium transition-colors',
            isActive
              ? 'app-region-no-drag bg-interactive-selection text-interactive-selection-foreground shadow-none'
              : 'app-region-no-drag text-muted-foreground hover:bg-interactive-hover/50 hover:text-foreground',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
            isChatTab && !isMobile && 'min-w-[100px] justify-center'
          )}
        aria-label={tab.label}
        aria-selected={isActive}
        role="tab"
      >
        {isMobile ? (
          renderIcon(20)
        ) : (
          <>
            {renderIcon(16)}
            <span className="header-tab-label">{tab.label}</span>
          </>
        )}

        {tab.badge !== undefined && tab.badge > 0 && (
          <span className="header-tab-badge typography-micro text-status-info font-medium">
            {tab.badge}
          </span>
        )}
      </button>
    );

    return <React.Fragment key={tab.id}>{tabButton}</React.Fragment>;
  };

  const showMiniChatHeaderAction = !isRemoteProject && hasElectronDesktopIPC && (isNewSessionDraftOpen || Boolean(currentSessionId));

  // Run after the overflow menu closes so panel/dock updates aren't lost mid-dismiss.
  const runSessionMenuAction = React.useCallback((action: () => void) => {
    window.setTimeout(action, 0);
  }, []);

  const openServicesPanelFromMenu = React.useCallback((tab: 'instance' | 'usage') => {
    applyServicesPanelOpen(tab);
  }, [applyServicesPanelOpen]);

  const sessionMenuTriggerRef = React.useRef<HTMLDivElement | null>(null);

  const sessionOverflowMenu = (
    <div className="relative flex shrink-0 items-center">
      {/* Stable layout box for both the ··· menu and the services panel anchor. */}
      <div ref={sessionMenuTriggerRef} className="inline-flex h-8 w-8 shrink-0 items-center justify-center">
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={t('header.actions.sessionMenuAria')}
                className={cn(desktopHeaderIconButtonClass, 'text-muted-foreground')}
              >
                <Icon name="more-2" className="h-[18px] w-[18px]" />
              </button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent>
            <p>{t('header.actions.sessionMenu')}</p>
          </TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="start" className="min-w-[14rem]">
          {showMiniChatHeaderAction ? (
            <DropdownMenuItem
              className="flex items-center gap-2"
              onClick={() => runSessionMenuAction(handleOpenCurrentMiniChat)}
            >
              <Icon name="picture-in-picture-2" className="h-3.5 w-3.5" />
              <span className="flex-1">
                {isNewSessionDraftOpen ? t('header.actions.newMiniChat') : t('header.actions.openSessionMiniChat')}
              </span>
            </DropdownMenuItem>
          ) : null}
          {isDesktopApp ? (
            <DropdownMenuItem
              className="flex items-center gap-2"
              onClick={() => runSessionMenuAction(() => openServicesPanelFromMenu('instance'))}
            >
              <Icon name="stack" className="h-3.5 w-3.5" />
              <span className="flex-1 truncate">
                {t('header.actions.sessionMenu.servicesWithInstance', { current: currentInstanceLabel })}
              </span>
              <span className="typography-micro text-muted-foreground">{shortcutLabel('toggle_services_menu')}</span>
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem
            className="flex items-center gap-2"
            onClick={() => runSessionMenuAction(() => openServicesPanelFromMenu('usage'))}
          >
            <Icon name="timer" className="h-3.5 w-3.5" />
            <span className="flex-1">{t('header.actions.sessionMenu.viewUsage')}</span>
            <span className="typography-micro text-muted-foreground">{shortcutLabel('open_usage')}</span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="flex items-center gap-2"
            onClick={() => runSessionMenuAction(toggleBottomTerminal)}
          >
            <Icon name="terminal-box" className="h-3.5 w-3.5" />
            <span className="flex-1">{t('header.actions.toggleTerminalPanel')}</span>
            <span className="typography-micro text-muted-foreground">{shortcutLabel('toggle_terminal')}</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            className="flex items-center gap-2"
            onClick={() => runSessionMenuAction(handleOpenContextBrowser)}
          >
            <Icon name="global" className="h-3.5 w-3.5" />
            <span className="flex-1">{t('contextPanel.browser.open')}</span>
            <span className="typography-micro text-muted-foreground">{shortcutLabel('open_browser_panel')}</span>
            {isContextBrowserActive ? (
              <Icon name="check" className="h-3.5 w-3.5 text-foreground" />
            ) : null}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      </div>
      <DesktopServicesMenu
        isDesktopApp={isDesktopApp}
        currentInstanceSupportsUpdate={currentInstanceSupportsUpdate}
        isDesktopServicesOpen={isDesktopServicesOpen}
        setIsDesktopServicesOpen={setIsDesktopServicesOpen}
        refreshCurrentInstanceLabel={refreshCurrentInstanceLabel}
        desktopServicesTab={desktopServicesTab}
        setDesktopServicesTab={setDesktopServicesTab}
        fetchAllQuotas={fetchAllQuotas}
        servicesTabItems={servicesTabItems}
        quotaLastUpdated={quotaLastUpdated}
        quotaDisplayMode={quotaDisplayMode}
        showPredValues={showPredValues}
        quotaDisplayTabItems={quotaDisplayTabItems}
        handleDisplayModeChange={handleDisplayModeChange}
        handleUsageRefresh={handleUsageRefresh}
        isQuotaLoading={isQuotaLoading}
        isUsageRefreshSpinning={isUsageRefreshSpinning}
        hasRateLimits={hasRateLimits}
        rateLimitGroups={rateLimitGroups}
        expandedFamilies={expandedFamilies}
        toggleFamilyExpanded={toggleFamilyExpanded}
        timeFormatPreference={timeFormatPreference}
        anchorRef={sessionMenuTriggerRef}
      />
    </div>
  );

  const desktopSidebarActions = (
    <>
      {!isMobile && !isVSCode && activeMainTab === 'chat' && (!isRemoteProject || remoteSession?.sessionId) ? (
        <WorkStatusToggle />
      ) : null}
      {!isRemoteProject ? <OpenInAppButton directory={actionDirectory} /> : null}
      {isDesktopApp && <DesktopCurrentHostButton open={isDesktopServicesOpen && desktopServicesTab === 'instance'} onClick={() => applyServicesPanelOpen('instance')} />}
      <HeaderIconActionButton
        title={t('header.actions.rightSidebarWithShortcut', { shortcut: shortcutLabel('toggle_right_sidebar') })}
        ariaLabel={t('contextPanel.actions.togglePanel')}
        pressed={isPreviewPanelOpen}
        onClick={handleTogglePreviewPanel}
        className={cn('app-region-no-drag group inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary hover:bg-interactive-hover transition-colors', isPreviewPanelOpen ? 'bg-interactive-selection text-interactive-selection-foreground' : 'text-muted-foreground/75 hover:text-foreground')}
        Icon="folder-3"
        iconClassName="size-4"
      />
      <DesktopGitHubControl
        isMobile={isMobile}
        githubAuthStatus={githubAuthStatus}
        githubAccounts={githubAccounts}
        githubAvatarUrl={githubAvatarUrl}
        githubLogin={githubLogin}
        isSwitchingGitHubAccount={isSwitchingGitHubAccount}
        handleGitHubAccountSwitch={handleGitHubAccountSwitch}
      />
    </>
  );

  const renderDesktop = () => (
    <div
      onMouseDown={handleDragStart}
      className={cn(
        'app-region-drag relative flex h-12 select-none items-center pr-3',
        macosHeaderSizeClass
      )}
      style={webWindowControlsOverlayStyle}
      role="tablist"
      aria-label={t('header.navigation.mainAria')}
    >
      {/* Drag region for the window-controls inset (traffic lights) to the left
          of the overlay buttons — stays a window drag area. */}
      <div
        aria-hidden
        className="shrink-0 self-stretch transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
        style={{ width: headerInsetSpacerWidth }}
      />
      {/* No-drag carve under the persistent TitlebarLeftControls overlay so its
          buttons stay clickable. Width animates with the sidebar so the session
          title slides in lockstep instead of snapping. */}
      <div
        aria-hidden
        className="app-region-no-drag shrink-0 self-stretch transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
        style={{ width: headerControlsSpacerWidth }}
      />
      {/* Sidebar toggle lives in the persistent
          TitlebarLeftControls overlay; the header reserves matching left space
          via padding (see headerStyle) when the sidebar is collapsed. */}
      <div className="flex min-w-0 flex-1 items-center">
        <div className="app-region-no-drag mr-3 flex min-w-0 items-center gap-0.5">
          <SessionSwitcherDropdown scopeProjectId={isRemoteProject ? activeProject?.id : null}>
            <button
              type="button"
              aria-label={t('sessions.switcher.openAria')}
              // Match ··· icon button hit area (h-8) so title hover padding isn't stingier.
              className="inline-flex h-8 min-w-0 max-w-full items-center rounded-md px-2.5 text-left transition-colors hover:bg-interactive-hover focus-visible:outline-none focus-visible:bg-interactive-hover focus-visible:ring-2 focus-visible:ring-primary"
            >
              <span
                ref={sessionTitleTransitionRef}
                className="truncate typography-ui-label text-[14px] font-normal leading-tight text-foreground"
              >
                {isNewSessionDraftOpen ? t('sessions.switcher.draftTitle') : isRemoteProject && remoteRegistry && remoteSession?.sessionId
                  ? <RemoteHeaderSessionTitle key={locationKey(remoteSession.location)} entry={remoteRegistry.resolve(remoteSession.location)} sessionId={remoteSession.sessionId} fallback={currentSessionTitle} />
                  : currentSessionTitle}
              </span>
            </button>
          </SessionSwitcherDropdown>
          {isRemoteProject ? <span data-remote-header-host={activeProject?.hostId} className="inline-flex min-w-0 max-w-36 items-center gap-1 typography-meta text-muted-foreground" title={remoteHostName}>
            <Icon name="computer" className="size-3 shrink-0" />
            <span className="truncate">{remoteHostName}</span>
            {remoteRegistry && activeProject?.hostId ? <RemoteHostErrorIndicator registry={remoteRegistry} hostId={activeProject.hostId} /> : null}
          </span> : null}
        </div>

        {tabs.length > 0 && (
          <div className="flex items-center gap-1 rounded-lg bg-[var(--surface-muted)]/50 p-1">
            {tabs.map((tab) => renderTab(tab))}
          </div>
        )}

        <div className="flex-1" />

        <div className="flex shrink-0 items-center gap-1">
          {sessionOverflowMenu}
          {isRemoteProject && !isVSCode && activeMainTab === 'chat' && remoteRegistry && remoteSession?.sessionId ? <RemoteHeaderContextUsage key={locationKey(remoteSession.location)} entry={remoteRegistry.resolve(remoteSession.location)} sessionId={remoteSession.sessionId} onClick={handleOpenContextPanel} pressed={isContextPanelActive} /> : null}
          {showDesktopHeaderContextUsage && stableDesktopContextUsage ? (
            <ContextUsageDisplay
              pending={stableDesktopContextUsage.pending}
              totalTokens={stableDesktopContextUsage.totalTokens}
              percentage={desktopHeaderDisplayPercentage}
              colorPercentage={stableDesktopContextUsage.percentage}
              contextLimit={stableDesktopContextUsage.contextLimit}
              outputLimit={stableDesktopContextUsage.outputLimit ?? 0}
              size="compact"
              appearance="subtle"
              onClick={handleOpenContextPanel}
              pressed={isContextPanelActive}
            />
          ) : null}
          {desktopSidebarActions}
          <WindowsWindowControls visible={usesFramelessChrome && windowControlsSide === 'right' && !isPreviewPanelOpen} position="right" />
        </div>
      </div>
    </div>
  );

  const renderMobile = () => (
    <div className="app-region-drag relative flex items-center gap-2 px-3 py-2 select-none">
      <div className="flex items-center gap-2 shrink-0">
        {/* Use drawer toggle when onToggleLeftDrawer is provided, otherwise use legacy session switcher */}
        {onToggleLeftDrawer ? (
          <button
            type="button"
            onClick={handleMobileLeftDrawerToggle}
            className={cn(
              mobileHeaderIconButtonClass,
              mobileActiveHeaderItem === 'sessions' && 'bg-interactive-selection text-interactive-selection-foreground'
            )}
            aria-label={leftDrawerOpen ? t('header.actions.closeSessionsAria') : t('header.actions.openSessionsAria')}
          >
            <Icon name="layout-left" className="h-5 w-5" />
          </button>
        ) : isSessionSwitcherOpen ? (
          <button
            type="button"
            onClick={() => setSessionSwitcherOpen(false)}
            className="app-region-no-drag h-9 w-9 p-2 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary rounded-md active:bg-interactive-active"
            aria-label={t('header.actions.backAria')}
          >
            <Icon name="arrow-left-s" className="h-5 w-5" />
          </button>
        ) : (
          <button
            type="button"
            onClick={handleOpenSessionSwitcher}
            className="app-region-no-drag h-9 w-9 p-2 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary rounded-md active:bg-interactive-active"
            aria-label={t('header.actions.openSessionsAria')}
          >
            <Icon name="play-list-add" className="h-5 w-5" />
          </button>
        )}

        {!onToggleLeftDrawer && isSessionSwitcherOpen && (
          <span className="typography-ui-label font-semibold text-foreground">{t('header.sessions.title')}</span>
        )}
      </div>

      {(!isSessionSwitcherOpen || Boolean(onToggleLeftDrawer)) && (
        <>
          {isRemoteProject ? <span data-remote-header-host={activeProject?.hostId} className="inline-flex max-w-28 shrink-0 items-center gap-1 typography-meta text-muted-foreground" title={remoteHostName}>
            <span className="truncate">{remoteHostName}</span>
            {remoteRegistry && activeProject?.hostId ? <RemoteHostErrorIndicator registry={remoteRegistry} hostId={activeProject.hostId} /> : null}
          </span> : null}
          <div className="app-region-no-drag flex min-w-0 flex-1 items-center">
            <div className="flex min-w-0 flex-1 overflow-x-auto overflow-y-hidden scrollbar-hidden touch-pan-x overscroll-x-contain">
              <div className="flex w-max items-center gap-1 pr-1">
                <div
                  className="flex items-center gap-0.5 rounded-lg bg-[var(--surface-muted)]/50 p-0.5"
                  role="tablist"
                  aria-label={t('header.navigation.mainAria')}
                >
                  {tabs.map((tab) => {
                    const isActive = activeMainTab === tab.id;
                    const isDiffTab = tab.icon === 'diff';
                    const tabIconName = isDiffTab ? null : (tab.icon as IconName);
                    return (
                      <Tooltip key={tab.id}>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            onClick={() => {
                              if (isMobile) {
                                blurActiveElement();
                                closeMobileHeaderPanels();
                              }
                              setActiveMainTab(tab.id);
                            }}
                            aria-label={tab.label}
                            aria-selected={isActive}
                            role="tab"
                            className={cn(
                              mobileHeaderIconButtonClass,
                              'relative rounded-lg',
                              mobileActiveHeaderItem === tab.id && 'bg-interactive-selection text-interactive-selection-foreground'
                            )}
                          >
                            {isDiffTab ? (
                              <DiffIcon className="h-5 w-5" />
                            ) : tabIconName ? (
                              <Icon name={tabIconName} className="h-5 w-5" />
                            ) : null}
                            {tab.badge !== undefined && tab.badge > 0 && (
                              <span className="absolute -top-1 -right-1 text-[10px] font-semibold text-primary">
                                {tab.badge}
                              </span>
                            )}
                            {tab.showDot && (
                              <span
                                className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-primary"
                                aria-label={t('header.changes.availableAria')}
                              />
                            )}
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>
                          <p>{tab.label}</p>
                        </TooltipContent>
                      </Tooltip>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <GuiPluginTitlebarItems mobile />
            {projectActionsContext && (
              <ProjectActionsButton
                projectRef={projectActionsContext.projectRef}
                directory={projectActionsContext.directory}
                compact
                allowMobile
                className="h-9"
              />
            )}

            {/* Mobile Services Menu (Usage + MCP) */}
            <DropdownMenu
              open={isMobileRateLimitsOpen}
              onOpenChange={(open) => {
                if (open) {
                  if (leftDrawerOpen && onToggleLeftDrawer) {
                    onToggleLeftDrawer();
                  }
                  if (rightDrawerOpen && onToggleRightDrawer) {
                    onToggleRightDrawer();
                  }
                }
                setIsMobileRateLimitsOpen(open);
                if (open && quotaLastUpdated === null) {
                  fetchAllQuotas();
                }
              }}
            >
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={t('header.services.viewAria')}
                      className={cn(
                        mobileHeaderIconButtonClass,
                        mobileActiveHeaderItem === 'services' && 'bg-interactive-selection text-interactive-selection-foreground'
                      )}
                    >
                      <Icon name="stack" className="h-5 w-5" />
                    </button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent>
                  <p>{t('header.services.title')}</p>
                </TooltipContent>
              </Tooltip>
              <DropdownMenuContent
                align="end"
                sideOffset={0}
                positionerClassName="!fixed !bottom-0 !left-0 !right-0 !top-[var(--yuri-header-height,56px)] !transform-none"
                className="h-full w-screen max-h-none rounded-none border-0 p-0 pt-1 overflow-hidden"
              >
                <div className="flex h-full flex-col bg-[var(--surface-elevated)]">
                  <div className="sticky top-0 z-20 bg-[var(--surface-elevated)] px-2 py-px">
                    <div className="flex items-center justify-between gap-2 px-3 py-0">
                      <div className="h-10 min-w-0 flex-1">
                        <SortableTabsStrip
                          items={mobileServicesTabItems}
                          activeId={mobileServicesTab}
                          onSelect={(tabID) => {
                            const value = tabID as 'usage' | 'mcp';
                            setMobileServicesTab(value);
                            if (value === 'usage' && quotaLastUpdated === null) {
                              fetchAllQuotas();
                            }
                          }}
                          layoutMode="fit"
                          variant="active-pill"
                          activePillInsetClassName="gap-0.5 px-px py-0"
                          activePillButtonClassName="h-8"
                          className="h-full"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => setIsMobileRateLimitsOpen(false)}
                        className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-interactive-hover"
                        aria-label={t('header.services.closeAria')}
                      >
                        <Icon name="close" className="h-5 w-5" />
                      </button>
                    </div>
                  </div>

                  {mobileServicesTab === 'mcp' && (
                    <McpDropdownContent active={isMobileRateLimitsOpen && mobileServicesTab === 'mcp'} />
                  )}

                  {mobileServicesTab === 'usage' && (
                    <div className="flex-1 overflow-y-auto overflow-x-hidden pb-[calc(4rem+env(safe-area-inset-bottom))]">
                      {/* Mobile usage header */}
                      <div className="border-b border-[var(--interactive-border)]">
                        <div className="flex items-center justify-between gap-3 px-4 py-3">
                          <div className="flex flex-col min-w-0 gap-0.5">
                            <span className="typography-ui-header font-semibold text-foreground">{t('header.services.rateLimits')}</span>
                            <span className="truncate typography-micro text-muted-foreground">
                              {t('header.services.lastUpdated', { time: formatTime(quotaLastUpdated, timeFormatPreference) })}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <div className="flex items-center h-6">
                              <button
                                type="button"
                                onClick={() => handleDisplayModeChange('usage')}
                                className={cn(
                                  'typography-ui-label px-1 pb-0.5 transition-colors',
                                  quotaDisplayMode === 'usage'
                                    ? 'text-foreground border-b-2 border-[var(--primary-base)]'
                                    : 'text-muted-foreground hover:text-foreground'
                                )}
                              >
                                {t('header.services.used')}
                              </button>
                              <span className="text-muted-foreground typography-ui-label px-0.5">·</span>
                              <button
                                type="button"
                                onClick={() => handleDisplayModeChange('remaining')}
                                className={cn(
                                  'typography-ui-label px-1 pb-0.5 transition-colors',
                                  quotaDisplayMode === 'remaining'
                                    ? 'text-foreground border-b-2 border-[var(--primary-base)]'
                                    : 'text-muted-foreground hover:text-foreground'
                                )}
                              >
                                {t('header.services.remaining')}
                              </button>
                            </div>
                            <button
                              type="button"
                              className={cn(
                                'inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors',
                                'hover:text-foreground hover:bg-interactive-hover',
                                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'
                              )}
                              onClick={handleUsageRefresh}
                              disabled={isQuotaLoading || isUsageRefreshSpinning}
                              aria-label={t('header.services.refreshRateLimitsAria')}
                            >
                              <Icon name="refresh" className={cn('h-4 w-4', isUsageRefreshSpinning && 'animate-spin')} />
                            </button>
                          </div>
                        </div>
                      </div>

                      {!hasRateLimits && (
                        <div className="px-4 py-6 text-center">
                          <span className="typography-ui-label text-muted-foreground">{t('header.services.noRateLimits')}</span>
                        </div>
                      )}

                      {/* Mobile provider groups */}
                      <div className="py-1">
                        <SortableUsageList ids={rateLimitGroups.map((group) => group.providerId)}>
                        {rateLimitGroups.map((group, index) => {
                          const multiAccount = hasMultipleAccountSections(group.entries.map(([, window]) => window));
                          const cardRefreshTarget = !multiAccount && group.result ? resolveMagpieRefreshTarget(group.result) : null;
                          return (
                          <SortableUsageItem key={group.providerId} id={group.providerId}>
                            {index > 0 ? (
                              <div className="mx-4 my-1 border-t border-[var(--interactive-border)]" />
                            ) : null}

                            {/* Provider header */}
                            <div className="flex items-center gap-2 px-4 py-2">
                              <UsageProviderLogo providerId={group.providerId} name={group.providerName} className="h-4 w-4" />
                              <span className="min-w-0 flex-1 truncate typography-ui-label font-medium text-foreground">{group.providerName}</span>
                              {cardRefreshTarget ? (
                                <MagpieQuotaRefreshButton
                                  size="card"
                                  label={t('usageInsights.actions.refreshProvider', { provider: group.providerName })}
                                  refreshing={isMagpieTargetRefreshing(refreshingMagpieKeys, cardRefreshTarget)}
                                  onRefresh={() => {
                                    void refreshMagpieItem(cardRefreshTarget);
                                  }}
                                />
                              ) : null}
                            </div>

                            {group.entries.length === 0 && (!group.modelFamilies || group.modelFamilies.length === 0) ? (
                              <div className="px-4 pb-2">
                                <span className="typography-ui-label text-muted-foreground">
                                  {group.error ?? t('header.services.noRateLimitsReported')}
                                </span>
                              </div>
                            ) : (
                              <div className="space-y-3 px-4 pb-2">
                                {/* Window-level entries */}
                                <UsageRingGrid
                                  layout="mobile"
                                  items={group.entries.map(([label, window]) => ({
                                    key: `${group.providerId}-${label}`,
                                    label: formatWindowLabel(window.label ?? label),
                                    window,
                                    paceKey: label,
                                  }))}
                                  displayMode={quotaDisplayMode}
                                  timeFormatPreference={timeFormatPreference}
                                  showPace={showPredValues}
                                  renderSectionAction={multiAccount && group.result ? (section) => {
                                    const resolved = resolveMagpieAccountTargetForWindows(
                                      group.result,
                                      section.items.map((item) => item.window),
                                    );
                                    if (!resolved) return null;
                                    return (
                                      <MagpieQuotaRefreshButton
                                        size="account"
                                        label={t('usageInsights.actions.refreshAccount', { account: resolved.label })}
                                        refreshing={isMagpieTargetRefreshing(refreshingMagpieKeys, resolved.target)}
                                        onRefresh={() => {
                                          void refreshMagpieItem(resolved.target);
                                        }}
                                      />
                                    );
                                  } : undefined}
                                />

                                {/* Model family collapsibles */}
                                {group.modelFamilies && group.modelFamilies.length > 0 && (
                                  <div className="space-y-0.5">
                                    {group.modelFamilies.map((family) => {
                                      const providerExpandedFamilies = expandedFamilies[group.providerId] ?? [];
                                      const isExpanded = providerExpandedFamilies.includes(family.familyId ?? 'other');

                                      return (
                                        <Collapsible
                                          key={family.familyId ?? 'other'}
                                          open={isExpanded}
                                          onOpenChange={() => toggleFamilyExpanded(group.providerId, family.familyId ?? 'other')}
                                        >
                                          <CollapsibleTrigger className="flex w-full items-center justify-between rounded-md px-1 py-1.5 text-left hover:bg-[var(--interactive-hover)]/50 transition-colors">
                                            <span className="typography-ui-label font-medium text-foreground">
                                              {family.familyLabel}
                                            </span>
                                            {isExpanded ? (
                                              <Icon name="arrow-down-s" className="h-4 w-4 text-muted-foreground" />
                                            ) : (
                                              <Icon name="arrow-right-s" className="h-4 w-4 text-muted-foreground" />
                                            )}
                                          </CollapsibleTrigger>
                                          <CollapsibleContent>
                                            <div className="space-y-2.5 pb-1 pl-1 pt-1">
                                              {family.models.map(([modelName, window]) => {
                                                const displayPercent = quotaDisplayMode === 'remaining'
                                                  ? window.remainingPercent
                                                  : window.usedPercent;
                                                const paceInfo = calculatePace(window.usedPercent, window.resetAt, window.windowSeconds);
                                                const expectedMarker = paceInfo?.dailyAllocationPercent != null
                                                  ? (quotaDisplayMode === 'remaining'
                                                      ? 100 - calculateExpectedUsagePercent(paceInfo.elapsedRatio)
                                                      : calculateExpectedUsagePercent(paceInfo.elapsedRatio))
                                                  : null;
                                                const metricLabel = formatQuotaValueLabel(window.valueLabel, displayPercent);
                                                return (
                                                  <div key={`${group.providerId}-${modelName}`} className="flex flex-col gap-1.5">
                                                    <div className="flex min-w-0 items-center justify-between gap-3">
                                                      <span className="truncate typography-micro text-muted-foreground">{getDisplayModelName(modelName)}</span>
                                                      <span className="typography-ui-label text-foreground tabular-nums">
                                                        {metricLabel === '-' ? '' : metricLabel}
                                                      </span>
                                                    </div>
                                                    <UsageProgressBar
                                                      percent={displayPercent}
                                                      tonePercent={window.usedPercent}
                                                      className="h-1.5"
                                                      expectedMarkerPercent={expectedMarker}
                                                    />
                                                    {paceInfo && showPredValues ? (
                                                      <PaceIndicator paceInfo={paceInfo} compact />
                                                    ) : null}
                                                  </div>
                                                );
                                              })}
                                            </div>
                                          </CollapsibleContent>
                                        </Collapsible>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            )}
                          </SortableUsageItem>
                          );
                        })}
                        </SortableUsageList>
                      </div>
                    </div>
                  )}
                </div>
              </DropdownMenuContent>
            </DropdownMenu>

            {onToggleRightDrawer ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={handleMobileRightDrawerToggle}
                    className={cn(
                      mobileHeaderIconButtonClass,
                      'relative',
                      mobileActiveHeaderItem === 'git' && 'bg-interactive-selection text-interactive-selection-foreground'
                    )}
                    aria-label={rightDrawerOpen ? 'Close git sidebar' : 'Open git sidebar'}
                  >
                    <Icon name="layout-right" className="h-5 w-5" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>
                  <p>{rightDrawerOpen ? 'Close git sidebar' : 'Open git sidebar'}</p>
                </TooltipContent>
              </Tooltip>
            ) : null}
          </div>
        </>
      )}
    </div>
  );

  const headerClassName = cn(
    'header-safe-area relative z-10 bg-background',
    usesSolidWindowsChrome && 'bg-[var(--surface-background)] backdrop-blur-none',
    // Mobile keeps a full-width divider. On desktop the divider lives on the chat
    // content wrapper instead, so it doesn't run between the header and the right
    // sidebar (they read as one continuous surface).
    isMobile && 'yuri-layout-divider-b'
  );

  return (
    <>
      <header
        ref={headerRef}
        className={headerClassName}
        style={{ ['--padding-scale' as string]: '1' } as React.CSSProperties}
      >
        {isMobile ? renderMobile() : renderDesktop()}
      </header>
    </>
  );
};
