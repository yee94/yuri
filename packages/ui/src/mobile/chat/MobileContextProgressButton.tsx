import * as React from 'react';
import { useEvent } from '@reactuses/core';
import { useQuery, useQueries } from '@tanstack/react-query';
import { useHostRuntime } from '@/contexts/HostRuntimeProvider';
import type { HostRuntimeEntry } from '@/lib/remote-projects/registry';
import { REMOTE_NEW_SESSION_DRAFT_ID } from '@/lib/remote-projects/location';
import { useSessionNavigationStore } from '@/stores/useSessionNavigationStore';
import { providerCatalogQueryOptions } from '@/queries/configCatalogQueries';
import { getRuntimeTransportIdentity } from '@/lib/runtime-switch';
import { queryClient } from '@/lib/queryRuntime';
import { getTranscriptRepository, transcriptScope, subscribeTranscriptRepositoryBinding, getTranscriptRepositoryBindingRevision } from '@/sync/transcript-repository-runtime';
import { scanContextTokenBaseline, buildSessionContextUsage } from '@/sync/context-token-baseline';

import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/toast';
import { UsageRingGrid } from '@/components/sections/usage/UsageRingGrid';
import { MagpieQuotaRefreshButton, useMagpieQuotaRefreshAction } from '@/components/sections/usage/MagpieQuotaRefreshButton';
import { SortableUsageItem, SortableUsageList, UsageProviderLogo } from '@/components/sections/usage/SortableUsageCards';
import { preloadProviderLogos } from '@/hooks/useProviderLogo';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useI18n } from '@/lib/i18n';
import { formatWindowLabel, isUnlimitedOnly, quotaProviders } from '@/lib/quota';
import { getDisplayModelName } from '@/lib/quota/model-families';
import { tagWindowsWithAccount } from '@/lib/quota/accountGroups';
import {
  hasMultipleAccountSections,
  isMagpieTargetRefreshing,
  magpieRefreshKey,
  resolveMagpieAccountTargetForWindows,
  resolveMagpieRefreshTarget,
  type MagpieRefreshTarget,
} from '@/lib/quota/magpieRefresh';
import { sessionEvents } from '@/lib/sessionEvents';
import { cn } from '@/lib/utils';
import { useConfigStore } from '@/stores/useConfigStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useGitStatus, useGitStore, useIsGitRepo } from '@/stores/useGitStore';
import { useQuotaAutoRefresh, useQuotaStore } from '@/stores/useQuotaStore';
import { useUIStore, type TimeFormatPreference } from '@/stores/useUIStore';
import { useSelectionStore } from '@/sync/selection-store';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSessionContextUsage, useSessionMessages } from '@/sync/sync-context';
import type { ProviderResult, QuotaProviderId, UsageWindow } from '@/types';

import { ContextProgressIcon } from './ContextProgressIcon';
import {
  remoteMobileGitOptions,
  remoteMobileQuotaOptions,
  remoteMobileQuotaSettingsOptions,
  remoteMobileMagpieOptions,
  refreshRemoteMobileMagpieQuota,
} from './remoteMobileMetadataQueries';
import {
  buildMobileContextDisplay,
  getLatestUserMessageModel,
  getNumericLimit,
  type MobileContextDisplay,
} from './mobileContextUsage';

const normalizePath = (value?: string | null): string =>
  (value || '').replace(/\\/g, '/').replace(/\/+$/g, '');

type MobileUsageLimitRow = {
  key: string;
  label: string;
  subtitle?: string;
  window: UsageWindow;
};

type MobileUsageProviderGroup = {
  providerId: QuotaProviderId;
  providerName: string;
  result?: ProviderResult;
  rows: MobileUsageLimitRow[];
  status: string | null;
};

function useMobileUsageGroups(quotaResults: ProviderResult[], dropdownProviderIds: QuotaProviderId[], selectedQuotaModels: Record<string, string[]>, providerOrder: readonly string[]) {
  const { t } = useI18n();
  return React.useMemo<MobileUsageProviderGroup[]>(() => {
    const resultsByProvider = new Map(quotaResults.map((result) => [result?.providerId, result]));
    return quotaProviders(quotaResults, providerOrder)
      .filter((providerMeta) => dropdownProviderIds.includes(providerMeta.id))
      .filter((providerMeta) => resultsByProvider.get(providerMeta.id)?.configured === true)
      .map((providerMeta) => {
        const result = resultsByProvider.get(providerMeta.id)!;
        const rows: MobileUsageLimitRow[] = [];
        for (const [label, window] of tagWindowsWithAccount(Object.entries(result?.usage?.windows ?? {}), result?.usage?.accounts)) {
          rows.push({ key: `window-${label}`, label: formatWindowLabel(window.label ?? label), window });
        }
        const modelEntries = Object.entries(result?.usage?.models ?? {});
        const selected = selectedQuotaModels[providerMeta.id] ?? [];
        for (const [modelName, modelUsage] of selected.length > 0 ? modelEntries.filter(([name]) => selected.includes(name)) : modelEntries) {
          const entries = Object.entries(modelUsage.windows ?? {});
          if (entries.length === 0) continue;
          const [label, window] = entries[0];
          rows.push({ key: `model-${modelName}-${label}`, label: formatWindowLabel(window.label ?? label), subtitle: getDisplayModelName(modelName), window });
        }
        return { providerId: providerMeta.id, providerName: providerMeta.name, result, rows,
          status: !result.ok && result.error ? result.error : rows.length === 0 ? t('header.services.noRateLimitsReported') : null };
      })
      .filter((group) => !(group.status === null && isUnlimitedOnly(group.rows.map((row) => row.window))));
  }, [dropdownProviderIds, providerOrder, quotaResults, selectedQuotaModels, t]);
}

const MetadataRow: React.FC<{
  iconNode?: React.ReactNode;
  iconName?: 'git-branch';
  label: string;
  children: React.ReactNode;
}> = ({ iconNode, iconName, label, children }) => (
  <div className="flex min-w-0 items-center gap-3 rounded-xl px-2.5 py-2.5">
    <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
      {iconNode ?? (iconName ? <Icon name={iconName} className="size-[18px]" /> : null)}
    </span>
    <span className="shrink-0 typography-ui-label text-muted-foreground">{label}</span>
    <span className="min-w-0 flex-1 truncate text-right typography-ui-label font-medium text-foreground">
      {children}
    </span>
  </div>
);

const MobileUsageLimits: React.FC<{
  groups: MobileUsageProviderGroup[];
  displayMode: 'usage' | 'remaining';
  isLoading: boolean;
  timeFormatPreference: TimeFormatPreference;
  /** Only the local runtime saves the usage order; a remote host's popover shows its order as it is. */
  reorderable: boolean;
  refreshingMagpieKeys: Record<string, boolean>;
  onRefreshMagpieItem: (target: MagpieRefreshTarget) => void;
}> = ({ groups, displayMode, isLoading, timeFormatPreference, reorderable, refreshingMagpieKeys, onRefreshMagpieItem }) => {
  const { t } = useI18n();
  const modeLabel = displayMode === 'remaining' ? t('header.services.remaining') : t('header.services.used');

  if (groups.length === 0) return null;

  return (
    <div className="pt-2.5">
      <div className="flex min-w-0 items-center gap-3 px-2.5 pb-1.5">
        <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
          <Icon name="timer" className="size-[18px]" />
        </span>
        <span className="shrink-0 typography-ui-label text-muted-foreground">
          {t('mobile.header.metadata.usage')}
        </span>
        <span className="inline-flex min-w-0 flex-1 items-center justify-end gap-1.5 typography-ui-label text-muted-foreground">
          {isLoading ? <Icon name="refresh" className="size-3.5 animate-spin" /> : null}
          <span className="truncate">{modeLabel}</span>
        </span>
      </div>

      <div className="space-y-1.5">
        <SortableUsageList ids={groups.map((group) => group.providerId)} disabled={!reorderable}>
        {groups.map((group) => {
          const multiAccount = hasMultipleAccountSections(group.rows.map((row) => row.window));
          const cardRefreshTarget = !multiAccount && group.result ? resolveMagpieRefreshTarget(group.result) : null;
          return (
          <SortableUsageItem key={group.providerId} id={group.providerId} className="min-w-0 rounded-xl bg-[var(--surface-muted)] p-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <UsageProviderLogo providerId={group.providerId} name={group.providerName} className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate typography-ui-label font-medium text-foreground">
                {group.providerName}
              </span>
              {group.status && group.rows.length === 0 ? (
                <span className="min-w-0 max-w-[60%] truncate typography-micro text-muted-foreground">
                  {group.status}
                </span>
              ) : null}
              {cardRefreshTarget ? (
                <MagpieQuotaRefreshButton
                  size="card"
                  label={t('usageInsights.actions.refreshProvider', { provider: group.providerName })}
                  refreshing={isMagpieTargetRefreshing(refreshingMagpieKeys, cardRefreshTarget)}
                  onRefresh={() => onRefreshMagpieItem(cardRefreshTarget)}
                />
              ) : null}
            </div>
            {group.rows.length > 0 ? (
              <UsageRingGrid
                layout="mobile"
                className="mt-2"
                items={group.rows.map((row) => ({
                  key: row.key,
                  label: row.subtitle ?? row.label,
                  fullLabel: row.subtitle ? `${row.subtitle} · ${row.label}` : row.label,
                  window: row.window,
                }))}
                displayMode={displayMode}
                timeFormatPreference={timeFormatPreference}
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
                      onRefresh={() => onRefreshMagpieItem(resolved.target)}
                    />
                  );
                } : undefined}
              />
            ) : null}
            {group.status && group.rows.length > 0 ? (
              <div className="mt-1.5 truncate typography-micro text-muted-foreground" title={group.status}>{group.status}</div>
            ) : null}
          </SortableUsageItem>
          );
        })}
        </SortableUsageList>
      </div>
    </div>
  );
};

const SessionMetadataOverlay: React.FC<{
  open: boolean;
  onClose: () => void;
  contextDisplay: MobileContextDisplay;
  branchLabel: string;
  usageGroups: MobileUsageProviderGroup[];
  usageDisplayMode: 'usage' | 'remaining';
  isUsageLoading: boolean;
  timeFormatPreference: TimeFormatPreference;
  reorderable: boolean;
  refreshingMagpieKeys: Record<string, boolean>;
  onRefreshMagpieItem: (target: MagpieRefreshTarget) => void;
  error?: string;
  onRetry?: () => void;
}> = ({
  open,
  onClose,
  contextDisplay,
  branchLabel,
  usageGroups,
  usageDisplayMode,
  isUsageLoading,
  timeFormatPreference,
  reorderable,
  refreshingMagpieKeys,
  onRefreshMagpieItem,
  error,
  onRetry,
}) => {
  const { t } = useI18n();
  const panelRef = React.useRef<HTMLDivElement>(null);
  const [shouldRender, setShouldRender] = React.useState(open);
  const [isExiting, setIsExiting] = React.useState(false);

  React.useEffect(() => {
    if (open) {
      setShouldRender(true);
      setIsExiting(false);
      return;
    }

    if (!shouldRender) return;
    setIsExiting(true);
    const timeoutId = window.setTimeout(() => {
      setShouldRender(false);
      setIsExiting(false);
    }, 140);
    return () => window.clearTimeout(timeoutId);
  }, [open, shouldRender]);

  React.useEffect(() => {
    if (!open) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [onClose, open]);

  if (!shouldRender) return null;

  // Dismiss layer starts below the header so the progress-ring trigger stays
  // hittable for re-tap close. Phone shells isolate stacking, so a full-screen
  // layer always wins over in-header z-index.
  return (
    <div className="fixed inset-0 z-40 pointer-events-none">
      <button
        type="button"
        className="pointer-events-auto absolute inset-x-0 bottom-0 cursor-default top-[calc(var(--yuri-safe-area-top,0px)+var(--yuri-mobile-detail-navigation-height,3.5rem)+0.25rem)]"
        aria-label={t('mobile.surface.closeAria')}
        onPointerDown={(event) => {
          event.preventDefault();
          onClose();
        }}
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-label={t('mobile.header.openMetadataAria')}
        className={cn(
          'pointer-events-auto absolute inset-x-3 top-[calc(var(--yuri-safe-area-top,0px)+var(--yuri-mobile-detail-navigation-height,3.5rem)+0.5rem)] overflow-x-hidden overflow-y-auto overscroll-contain rounded-[20px] yuri-mobile-overlay-surface yuri-mobile-overlay-surface--translucent p-2 will-change-transform',
          isExiting && 'pointer-events-none',
        )}
        style={{
          animation: `${isExiting ? 'session-metadata-out' : 'session-metadata-in'} ${isExiting ? 140 : 170}ms cubic-bezier(0.32, 0.72, 0, 1) forwards`,
          maxHeight: 'min(72dvh, calc(100dvh - var(--yuri-safe-area-top, 0px) - var(--yuri-mobile-detail-navigation-height, 3.5rem) - 1rem))',
        }}
        onPointerDown={(event) => {
          // Keep panel interactions from hitting the outside dismiss layer.
          event.stopPropagation();
        }}
      >
        <div className="space-y-1">
          <MetadataRow iconName="git-branch" label={t('mobile.header.metadata.branch')}>
            {branchLabel}
          </MetadataRow>
          {contextDisplay ? (
            <MetadataRow
              iconNode={<ContextProgressIcon percentage={contextDisplay.percentage} pending={contextDisplay.pending} />}
              label={t('mobile.header.metadata.context')}
            >
              <span className="inline-flex items-baseline gap-1.5 tabular-nums">
                <span className={cn('font-semibold', contextDisplay.colorClass)}>{contextDisplay.pending ? t('contextUsage.pending') : `${contextDisplay.percentage.toFixed(1)}%`}</span>
                <span className="text-muted-foreground">{contextDisplay.tokens}</span>
              </span>
            </MetadataRow>
          ) : null}
          <MobileUsageLimits
            groups={usageGroups}
            displayMode={usageDisplayMode}
            isLoading={isUsageLoading}
            timeFormatPreference={timeFormatPreference}
            reorderable={reorderable}
            refreshingMagpieKeys={refreshingMagpieKeys}
            onRefreshMagpieItem={onRefreshMagpieItem}
          />
          {error ? <div role="alert" className="px-2.5 py-2 typography-ui-label text-[var(--status-error)]">
            {error}
            <Button variant="ghost" size="sm" onClick={onRetry}>{t('contextPanel.preview.actions.retry')}</Button>
          </div> : null}
        </div>
      </div>
      <style>{`
        @keyframes session-metadata-in {
          from { opacity: 0; transform: translateY(-8px) scale(0.985); }
          to { opacity: 1; transform: translateY(0) scale(1); }
        }
        @keyframes session-metadata-out {
          from { opacity: 1; transform: translateY(0) scale(1); }
          to { opacity: 0; transform: translateY(-6px) scale(0.985); }
        }
      `}</style>
    </div>
  );
};

export type MobileContextProgressButtonProps = {
  sessionId: string;
  /** Controlled open state when parent owns header elevation / mutual exclusion. */
  open?: boolean;
  /** Notify parent when the metadata panel opens so header stacking can elevate. */
  onOpenChange?: (open: boolean) => void;
};

/**
 * Floating glass context-usage ring for phone chat detail. Click opens the
 * session metadata panel (branch / context / provider quotas).
 */
export function MobileContextProgressButton({
  ...props
}: MobileContextProgressButtonProps) {
  const host = useHostRuntime();
  const remote = useSessionNavigationStore((state) => state.remoteSession);
  if (host?.entry.location.hostId) {
    const selected = remote?.location.hubId === host.entry.location.hubId
      && remote.location.hostId === host.entry.location.hostId
      && remote.location.directory === host.entry.location.directory ? remote.sessionId : null;
    return <RemoteMobileContextProgressButton key={`${host.entry.key}:${selected ?? ''}`} {...props} sessionId={selected ?? ''} entry={host.entry} />;
  }
  return <LocalMobileContextProgressButton {...props} />;
}

function LocalMobileContextProgressButton({
  sessionId,
  open: openProp,
  onOpenChange,
}: MobileContextProgressButtonProps) {
  const { t } = useI18n();
  const { git } = useRuntimeAPIs();
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(false);
  const isControlled = openProp !== undefined;
  const open = isControlled ? openProp : uncontrolledOpen;
  const isDraft = sessionId.length === 0;

  const setOpen = useEvent((next: boolean | ((current: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(open) : next;
    if (!isControlled) setUncontrolledOpen(resolved);
    onOpenChange?.(resolved);
  });

  const currentDirectory = useDirectoryStore((state) => state.currentDirectory);
  const sessionDirectory = useSessionUIStore((state) => (
    sessionId ? state.getDirectoryForSession(sessionId) : null
  ));
  const effectiveDirectory = sessionDirectory || currentDirectory;
  const gitDirectory = normalizePath(effectiveDirectory) || null;

  const activeSessionMessages = useSessionMessages(sessionId, effectiveDirectory || undefined);
  const isGitRepo = useIsGitRepo(gitDirectory);
  const gitStatus = useGitStatus(gitDirectory);
  const ensureStatus = useGitStore((state) => state.ensureStatus);
  const fetchStatus = useGitStore((state) => state.fetchStatus);
  const providers = useConfigStore((state) => state.providers);
  const currentProviderId = useConfigStore((state) => state.currentProviderId);
  const currentModelId = useConfigStore((state) => state.currentModelId);
  const getModelMetadata = useConfigStore((state) => state.getModelMetadata);
  const savedSessionModelSelector = React.useMemo(
    () => (state: ReturnType<typeof useSelectionStore.getState>) => (
      sessionId ? state.sessionModelSelections.get(sessionId) ?? null : null
    ),
    [sessionId],
  );
  const savedSessionModel = useSelectionStore(savedSessionModelSelector);
  const quotaResults = useQuotaStore((state) => state.results);
  const loadQuotaSettings = useQuotaStore((state) => state.loadSettings);
  const isQuotaLoading = useQuotaStore((state) => state.isLoading);
  const quotaDisplayMode = useQuotaStore((state) => state.displayMode);
  const dropdownProviderIds = useQuotaStore((state) => state.dropdownProviderIds);
  const providerOrder = useQuotaStore((state) => state.providerOrder);
  const selectedQuotaModels = useQuotaStore((state) => state.selectedModels);
  const timeFormatPreference = useUIStore((state) => state.timeFormatPreference);

  useQuotaAutoRefresh();

  React.useEffect(() => {
    setOpen(false);
  }, [sessionId, effectiveDirectory]);

  React.useEffect(() => {
    if (!gitDirectory) return;
    void ensureStatus(gitDirectory, git);
  }, [ensureStatus, git, gitDirectory]);

  React.useEffect(() => {
    if (!gitDirectory) return;
    return sessionEvents.onGitRefreshHint((hint) => {
      if (normalizePath(hint.directory) !== gitDirectory) return;
      void fetchStatus(gitDirectory, git);
    });
  }, [fetchStatus, git, gitDirectory]);

  React.useEffect(() => {
    void loadQuotaSettings();
  }, [loadQuotaSettings]);

  React.useEffect(() => {
    preloadProviderLogos(dropdownProviderIds);
  }, [dropdownProviderIds]);

  React.useEffect(() => {
    if (!open || useQuotaStore.getState().isLoading) return;
    void useQuotaStore.getState().fetchAllQuotas();
  }, [open]);

  const latestMessageModel = React.useMemo(
    () => getLatestUserMessageModel(activeSessionMessages),
    [activeSessionMessages],
  );

  const modelRef = latestMessageModel
    ?? (savedSessionModel ? { providerID: savedSessionModel.providerId, modelID: savedSessionModel.modelId } : null)
    ?? (currentProviderId && currentModelId ? { providerID: currentProviderId, modelID: currentModelId } : null);
  const provider = modelRef ? providers.find((entry) => entry.id === modelRef.providerID) : undefined;
  const liveModel = provider?.models.find((model) => model.id === modelRef?.modelID);
  const metadata = modelRef ? getModelMetadata(modelRef.providerID, modelRef.modelID) : undefined;
  const contextLimit = getNumericLimit((liveModel as { limit?: unknown } | undefined)?.limit, 'context')
    ?? metadata?.limit?.context
    ?? 0;
  const contextUsage = useSessionContextUsage(sessionId, contextLimit, 0, effectiveDirectory || undefined);
  const totalTokens = contextUsage?.pending ? null : contextUsage?.totalTokens ?? 0;

  const contextDisplay = buildMobileContextDisplay({
    totalTokens,
    contextLimit,
    isDraft,
  });

  const branchLabel = isGitRepo === true
    ? (gitStatus?.current?.trim() || t('gitView.branch.detachedHead'))
    : t('common.unavailable');

  const usageGroups = useMobileUsageGroups(quotaResults, dropdownProviderIds, selectedQuotaModels, providerOrder);
  const { refreshingMagpieKeys, refreshItem: refreshLocalMagpieItem } = useMagpieQuotaRefreshAction();
  const handleRefreshLocalMagpieItem = useEvent((target: MagpieRefreshTarget) => {
    void refreshLocalMagpieItem(target);
  });

  React.useEffect(() => {
    if (!open || usageGroups.length === 0) return;
    preloadProviderLogos(usageGroups.map((group) => group.providerId));
  }, [open, usageGroups]);

  const handleToggle = useEvent(() => {
    setOpen((current) => !current);
  });

  const handleClose = useEvent(() => {
    setOpen(false);
  });

  return (
    <>
      <span className="inline-flex">
        <Button
          type="button"
          variant="mobileGlass"
          size="mobileIcon"
          aria-label={t('mobile.header.openMetadataAria')}
          aria-expanded={open}
          onClick={handleToggle}
        >
          <ContextProgressIcon percentage={contextDisplay?.percentage ?? 0} pending={contextDisplay?.pending} />
        </Button>
      </span>
      <SessionMetadataOverlay
        open={open}
        onClose={handleClose}
        contextDisplay={contextDisplay}
        branchLabel={branchLabel}
        usageGroups={usageGroups}
        usageDisplayMode={quotaDisplayMode}
        isUsageLoading={isQuotaLoading}
        timeFormatPreference={timeFormatPreference}
        reorderable
        refreshingMagpieKeys={refreshingMagpieKeys}
        onRefreshMagpieItem={handleRefreshLocalMagpieItem}
      />
    </>
  );
}

const EMPTY_QUOTAS: ProviderResult[] = [];
const EMPTY_MODELS: Record<string, string[]> = {};
const EMPTY_PROVIDER_IDS: QuotaProviderId[] = [];

/** Reads the existing chat repository; opening metadata never creates a second transcript request. */
const RemoteMobileContextProgressButton = React.memo(function RemoteMobileContextProgressButton({
  entry, sessionId, open: controlledOpen, onOpenChange,
}: MobileContextProgressButtonProps & { entry: HostRuntimeEntry }) {
  const { t } = useI18n();
  const [localOpen, setLocalOpen] = React.useState(false);
  const open = controlledOpen ?? localOpen;
  const setOpen = useEvent((value: boolean) => {
    if (controlledOpen === undefined) setLocalOpen(value);
    onOpenChange?.(value);
  });
  const timeFormatPreference = useUIStore((state) => state.timeFormatPreference);
  const revision = React.useSyncExternalStore(subscribeTranscriptRepositoryBinding, getTranscriptRepositoryBindingRevision, getTranscriptRepositoryBindingRevision);
  const binding = React.useMemo(() => {
    const bound = getTranscriptRepository(entry.location);
    return { revision, repository: bound, scope: bound && sessionId ? transcriptScope(entry.location, sessionId) : null };
  }, [entry, sessionId, revision]);
  const { repository, scope } = binding;
  const subscribe = React.useMemo(() => (notify: () => void) => repository && scope ? repository.subscribe(scope, notify) : () => {}, [repository, scope]);
  const read = React.useMemo(() => () => repository && scope ? repository.getTranscript(scope) : null, [repository, scope]);
  const transcript = React.useSyncExternalStore(subscribe, read, read);
  const selection = useSelectionStore((state) => state.getSessionModelSelection(sessionId || REMOTE_NEW_SESSION_DRAFT_ID, entry.location));
  const providers = useQuery({ ...providerCatalogQueryOptions(entry.location.directory, getRuntimeTransportIdentity(), entry), enabled: open, gcTime: Infinity }, queryClient);
  const git = useQuery({ ...remoteMobileGitOptions(entry), enabled: open }, queryClient);
  const settings = useQuery({ ...remoteMobileQuotaSettingsOptions(entry), enabled: open }, queryClient);
  const refreshInterval = open && settings.data?.autoRefresh ? settings.data.refreshIntervalMs : false;
  const quotaOptions = React.useMemo(() => open ? (settings.data?.providerIds ?? EMPTY_PROVIDER_IDS).filter((id) => !id.startsWith('magpie:')).map((id): ReturnType<typeof remoteMobileQuotaOptions> => ({ ...remoteMobileQuotaOptions(entry, id), refetchInterval: refreshInterval })) : [], [entry, open, settings.data?.providerIds, refreshInterval]);
  const quotaQueries = useQueries({ queries: quotaOptions }, queryClient);
  const magpie = useQuery({ ...remoteMobileMagpieOptions(entry), enabled: open && !!settings.data?.providerIds.some((id) => id.startsWith('magpie:')), refetchInterval: refreshInterval }, queryClient);
  const quotas = React.useMemo(() => open ? [...quotaQueries.flatMap((query) => query.data ? [query.data] : EMPTY_QUOTAS), ...(magpie.data ?? EMPTY_QUOTAS)] : EMPTY_QUOTAS, [open, quotaQueries, magpie.data]);
  const visibleProviderIds = open ? settings.data?.providerIds ?? EMPTY_PROVIDER_IDS : EMPTY_PROVIDER_IDS;
  const groups = useMobileUsageGroups(quotas, visibleProviderIds, settings.data?.selectedModels ?? EMPTY_MODELS, EMPTY_PROVIDER_IDS);
  const baseline = React.useMemo(() => {
    if (!transcript) return null;
    for (let index = transcript.messageOrder.length - 1; index >= 0; index--) {
      const info = transcript.messagesByID[transcript.messageOrder[index]];
      if (!info) continue;
      const result = scanContextTokenBaseline([info], (id) => transcript.partsByMessageID[id]);
      if (result) return result;
    }
    return null;
  }, [transcript]);
  const info = baseline && 'messageId' in baseline && transcript ? transcript.messagesByID[baseline.messageId] as { providerID?: string; modelID?: string } : undefined;
  const model = providers.data?.providers.find((provider) => provider.id === (selection?.providerId ?? info?.providerID))?.models[selection?.modelId ?? info?.modelID ?? ''];
  const usage = buildSessionContextUsage(baseline, model?.limit?.context ?? 0, model?.limit?.output ?? 0);
  const display = buildMobileContextDisplay({ totalTokens: !usage || usage.pending ? null : usage.totalTokens, contextLimit: usage?.contextLimit ?? 0, isDraft: !sessionId });
  const error = git.error ?? settings.error ?? providers.error ?? magpie.error ?? quotaQueries.find((query) => query.error)?.error;
  const close = useEvent(() => setOpen(false));
  const toggle = useEvent(() => setOpen(!open));
  const retry = useEvent(() => {
    void git.refetch(); void settings.refetch(); void providers.refetch();
    if (visibleProviderIds.some((id) => id.startsWith('magpie:'))) void magpie.refetch();
    for (const query of quotaQueries) void query.refetch();
  });
  const [remoteRefreshingKeys, setRemoteRefreshingKeys] = React.useState<Record<string, boolean>>({});
  const handleRefreshRemoteMagpieItem = useEvent((target: MagpieRefreshTarget) => {
    const key = magpieRefreshKey(target);
    if (isMagpieTargetRefreshing(remoteRefreshingKeys, target)) return;
    setRemoteRefreshingKeys((prev) => ({ ...prev, [key]: true }));
    void refreshRemoteMobileMagpieQuota(entry, target).catch((cause) => {
      if (cause instanceof DOMException && cause.name === 'AbortError') return;
      toast.error(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => {
      setRemoteRefreshingKeys((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    });
  });
  return <>
    <span className="inline-flex"><Button type="button" variant="mobileGlass" size="mobileIcon" aria-label={t('mobile.header.openMetadataAria')} aria-expanded={open} onClick={toggle}>
      <ContextProgressIcon percentage={display?.percentage ?? 0} pending={display?.pending} />
    </Button></span>
    <SessionMetadataOverlay open={open} onClose={close} contextDisplay={display}
      branchLabel={git.data?.isGitRepository ? git.data.current?.trim() || t('gitView.branch.detachedHead') : t('common.unavailable')}
      usageGroups={groups} usageDisplayMode={settings.data?.displayMode ?? 'usage'}
      isUsageLoading={settings.isFetching || magpie.isFetching || quotaQueries.some((query) => query.isFetching)} timeFormatPreference={timeFormatPreference}
      reorderable={false}
      refreshingMagpieKeys={remoteRefreshingKeys}
      onRefreshMagpieItem={handleRefreshRemoteMagpieItem}
      error={error?.message} onRetry={retry} />
  </>;
});
