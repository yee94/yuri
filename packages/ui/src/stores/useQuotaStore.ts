import React from 'react';
import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import type { ProviderResult, QuotaProviderId } from '@/types';
import { QUOTA_PROVIDERS } from '@/lib/quota';
import { isVSCodeRuntime } from '@/lib/desktop';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import { getDefaultModels } from '@/lib/quota/model-families';
import { defaultUsageSelectedModels } from '@/lib/quota/model-selection-core';
import { updateDesktopSettings } from '@/lib/persistence';
import { runtimeFetch } from '@/lib/runtime-fetch';
import { fetchQuotaProvider, isProviderResult, queryClient, queryKeys } from '@/lib/queryRuntime';
import { magpieQuotaOptions, MagpieRefreshRequestError, requestMagpieQuotaRefresh, type MagpieSource } from '@/lib/quota/magpieQueries';
import {
  isMagpieRefreshConflict,
  magpieRefreshKey,
  mergeMagpieRefreshResult,
  resolveMagpieRefreshTarget,
  type MagpieRefreshTarget,
} from '@/lib/quota/magpieRefresh';
import { useDirectoryStore } from '@/stores/useDirectoryStore';

const DEFAULT_REFRESH_INTERVAL_MS = 60000;
let refreshGeneration = 0;
let quotaRuntimeGeneration = 0;
let magpieScope: { directory: string; manualURL: string } | undefined;
let magpieGeneration = 0;
let magpieRequestSequence = 0;
let magpieAppliedSequence = 0;
const providerFetchCounts = new Map<QuotaProviderId, number>();
const magpieItemRefreshFlights = new Map<string, Promise<boolean>>();

interface QuotaSettingsState {
  magpieUsageUrl: string;
  magpieHiddenProviders: string[];
  autoRefresh: boolean;
  refreshIntervalMs: number;
  displayMode: 'usage' | 'remaining';
  showPredValues: boolean;
  dropdownProviderIds: QuotaProviderId[];
  providerOrder: string[];
  selectedModels: Record<string, string[]>;  // Map of providerId -> selected model names
  expandedFamilies: Record<string, string[]>;  // Map of providerId -> EXPANDED family IDs (header dropdown - inverted)
}

interface QuotaStore extends QuotaSettingsState {
  magpieSources: MagpieSource[];
  magpieError: string | null;
  fetchMagpieQuotas: (refresh?: boolean) => Promise<void>;
  refreshMagpieItem: (target: MagpieRefreshTarget) => Promise<boolean>;
  results: ProviderResult[];
  selectedProviderId: QuotaProviderId | null;
  isLoading: boolean;
  isFetchingProvider: Record<string, boolean>;
  isRefreshingMagpieItem: Record<string, boolean>;
  lastUpdated: number | null;
  error: string | null;
  readLowQuotaProviders: ReadonlySet<QuotaProviderId>;

  loadSettings: () => Promise<void>;
  markLowQuotaRead: () => void;
  fetchAllQuotas: () => Promise<void>;
  fetchProviderQuota: (providerId: QuotaProviderId) => Promise<void>;
  setSelectedProvider: (providerId: QuotaProviderId | null) => void;
  setAutoRefresh: (enabled: boolean) => void;
  setRefreshInterval: (intervalMs: number) => void;
  setDisplayMode: (mode: 'usage' | 'remaining') => void;
  setShowPredValues: (enabled: boolean) => void;
  setDropdownProviderIds: (providerIds: QuotaProviderId[]) => void;
  reorderProviders: (visibleIds: string[]) => void;
  setSelectedModels: (providerId: string, modelNames: string[]) => void;
  toggleModelSelected: (providerId: string, modelName: string) => void;
  setExpandedFamilies: (providerId: string, familyIds: string[]) => void;
  toggleFamilyExpanded: (providerId: string, familyId: string) => void;
  applyDefaultSelections: (providerId: string, availableModels: string[]) => void;
}

const hasLowQuota = (result: ProviderResult): boolean => {
  if (!result?.configured || !result.usage) return false;
  const { windows, accounts } = result.usage;
  return [windows, ...(accounts ?? []).map((account) => account.windows)].some((group) =>
    Object.values(group ?? {}).some((window) =>
      typeof window?.remainingPercent === 'number' && window.remainingPercent <= 20,
    ),
  );
};

export const selectHasUnreadLowQuota = (state: QuotaStore): boolean =>
  state.results.some((result) => hasLowQuota(result) && !state.readLowQuotaProviders.has(result.providerId));

const clearRecoveredLowQuotas = (state: QuotaStore, refreshed: ProviderResult[]): ReadonlySet<QuotaProviderId> => {
  const read = new Set(state.readLowQuotaProviders);
  for (const result of refreshed) {
    if (!read.has(result.providerId) || !result.ok) continue;
    if (!result.configured || (result.usage && !result.usage.accounts?.some((account) => account.stale || account.error) && !hasLowQuota(result))) {
      read.delete(result.providerId);
    }
  }
  return read.size === state.readLowQuotaProviders.size ? state.readLowQuotaProviders : read;
};

const parseSettings = (data: Record<string, unknown> | null): QuotaSettingsState => {
  const allProviderIds = QUOTA_PROVIDERS.map((provider) => provider.id);
  const autoRefresh = typeof data?.usageAutoRefresh === 'boolean'
    ? data.usageAutoRefresh
    : false;
  const refreshIntervalMs =
    typeof data?.usageRefreshIntervalMs === 'number' && Number.isFinite(data.usageRefreshIntervalMs)
      ? Math.max(30000, Math.min(300000, Math.round(data.usageRefreshIntervalMs)))
      : DEFAULT_REFRESH_INTERVAL_MS;

  const displayMode = data?.usageDisplayMode === 'remaining' ? 'remaining' : 'usage';
  const showPredValues = typeof data?.usageShowPredValues === 'boolean'
    ? data.usageShowPredValues
    : false;
  const rawDropdownProviders = Array.isArray(data?.usageDropdownProviders)
    ? data?.usageDropdownProviders
    : null;
  const dropdownProviderIds = rawDropdownProviders
    ? rawDropdownProviders.filter((entry): entry is QuotaProviderId =>
        typeof entry === 'string' && (entry.startsWith('magpie:') || allProviderIds.includes(entry as QuotaProviderId))
      )
    : allProviderIds;

  const providerOrder = Array.isArray(data?.usageProviderOrder)
    ? Array.from(new Set(data.usageProviderOrder.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)))
    : [];
  // Parse selected models (providerId -> array of model names)
  const selectedModels: Record<string, string[]> = {};
  const rawSelectedModels = data?.usageSelectedModels;
  if (rawSelectedModels && typeof rawSelectedModels === 'object') {
    for (const [providerId, models] of Object.entries(rawSelectedModels)) {
      if (Array.isArray(models)) {
        selectedModels[providerId] = models.filter((m): m is string => typeof m === 'string');
      }
    }
  }

  // Parse expanded families (inverted collapsed logic for header dropdown)
  const expandedFamilies: Record<string, string[]> = {};
  const rawExpandedFamilies = data?.usageExpandedFamilies;
  if (rawExpandedFamilies && typeof rawExpandedFamilies === 'object') {
    for (const [providerId, families] of Object.entries(rawExpandedFamilies)) {
      if (Array.isArray(families)) {
        expandedFamilies[providerId] = families.filter((f): f is string => typeof f === 'string');
      }
    }
  }

  return {
    magpieUsageUrl: typeof data?.magpieUsageUrl === 'string' ? data.magpieUsageUrl : '',
    magpieHiddenProviders: Array.isArray(data?.magpieHiddenProviders) ? data.magpieHiddenProviders.filter((id): id is string => typeof id === 'string' && id.startsWith('magpie:')) : [],
    autoRefresh,
    refreshIntervalMs,
    displayMode,
    showPredValues,
    dropdownProviderIds,
    providerOrder,
    selectedModels,
    expandedFamilies,
  };
};

const loadSettingsFromRuntime = async (): Promise<QuotaSettingsState> => {
  const runtimeSettings = getRegisteredRuntimeAPIs()?.settings;
  if (runtimeSettings) {
    try {
      const result = await runtimeSettings.load();
      const settings = result?.settings as Record<string, unknown> | undefined;
      return parseSettings(settings ?? null);
    } catch {
      // fall through
    }
  }

  if (!isVSCodeRuntime()) {
    const response = await runtimeFetch('/api/config/settings', {
      method: 'GET',
      headers: { Accept: 'application/json' }
    });
    if (response.ok) {
      const data = await response.json().catch(() => null);
      return parseSettings(data as Record<string, unknown> | null);
    }
  }

  return {
    magpieUsageUrl: '',
    magpieHiddenProviders: [],
    autoRefresh: false,
    refreshIntervalMs: DEFAULT_REFRESH_INTERVAL_MS,
    displayMode: 'usage',
    showPredValues: false,
    dropdownProviderIds: QUOTA_PROVIDERS.map((provider) => provider.id),
    providerOrder: [],
    selectedModels: {},
    expandedFamilies: {},
  };
};

type ProviderRefreshOutcome =
  | { providerId: QuotaProviderId; result: ProviderResult }
  | { providerId: QuotaProviderId; error: string }
  | { providerId: QuotaProviderId; stale: true };

const replaceProviderResult = (
  results: ProviderResult[],
  providerId: QuotaProviderId,
  result: unknown,
): ProviderResult[] => {
  const next = results.filter((entry) => entry?.providerId && entry.providerId !== providerId);
  if (isProviderResult(result)) next.push(result);
  return next;
};

const refreshProviderQuota = async (
  providerId: QuotaProviderId,
  set: (partial: Partial<QuotaStore> | ((state: QuotaStore) => Partial<QuotaStore>)) => void,
): Promise<ProviderRefreshOutcome> => {
  const runtimeGeneration = quotaRuntimeGeneration;
  providerFetchCounts.set(providerId, (providerFetchCounts.get(providerId) ?? 0) + 1);
  set((state) => ({
    isFetchingProvider: { ...state.isFetchingProvider, [providerId]: true },
  }));

  try {
    const result = await queryClient.fetchQuery({
      queryKey: queryKeys.quota(providerId),
      queryFn: ({ signal }) => fetchQuotaProvider(providerId, signal),
      staleTime: 0,
      retry: false,
    });
    if (runtimeGeneration !== quotaRuntimeGeneration) {
      return { providerId, stale: true };
    }
    if (!isProviderResult(result)) {
      throw new Error('Invalid quota response');
    }
    set((state) => ({
      results: replaceProviderResult(state.results, providerId, result),
      readLowQuotaProviders: clearRecoveredLowQuotas(state, [result]),
    }));
    return { providerId, result };
  } catch (error) {
    if (runtimeGeneration !== quotaRuntimeGeneration) {
      return { providerId, stale: true };
    }
    set((state) => {
      if (state.results.every((entry) => entry?.providerId)) return {};
      return { results: state.results.filter((entry) => entry?.providerId) };
    });
    return {
      providerId,
      error: error instanceof Error ? error.message : 'Failed to fetch quota',
    };
  } finally {
    if (runtimeGeneration === quotaRuntimeGeneration) {
      const remaining = (providerFetchCounts.get(providerId) ?? 1) - 1;
      if (remaining > 0) {
        providerFetchCounts.set(providerId, remaining);
      } else {
        providerFetchCounts.delete(providerId);
      }
      set((state) => ({
        isFetchingProvider: {
          ...state.isFetchingProvider,
          [providerId]: remaining > 0,
        },
      }));
    }
  }
};

export const resetQuotaStoreForRuntimeSwitch = (): void => {
  magpieScope = undefined;
  magpieGeneration += 1;
  quotaRuntimeGeneration += 1;
  refreshGeneration += 1;
  providerFetchCounts.clear();
  magpieItemRefreshFlights.clear();
  useQuotaStore.setState({
    magpieUsageUrl: '',
    magpieHiddenProviders: [],
    providerOrder: [],
    magpieSources: [],
    magpieError: null,
    results: [],
    readLowQuotaProviders: new Set(),
    isLoading: false,
    isFetchingProvider: {},
    isRefreshingMagpieItem: {},
    lastUpdated: null,
    error: null,
  });
};

export const useQuotaStore = create<QuotaStore>()(
  devtools(
    (set, get) => ({
      magpieSources: [],
      magpieError: null,
      magpieHiddenProviders: [],
      magpieUsageUrl: '',
      results: [],
      readLowQuotaProviders: new Set(),
      selectedProviderId: null,
      isLoading: false,
      isFetchingProvider: {},
      isRefreshingMagpieItem: {},
      lastUpdated: null,
      error: null,
      autoRefresh: false,
      refreshIntervalMs: DEFAULT_REFRESH_INTERVAL_MS,
      displayMode: 'usage',
      showPredValues: false,
      dropdownProviderIds: QUOTA_PROVIDERS.map((provider) => provider.id),
      providerOrder: [],
      selectedModels: {},
      expandedFamilies: {},

      loadSettings: async () => {
        const generation = quotaRuntimeGeneration;
        try {
          const settings = await loadSettingsFromRuntime();
          if (generation !== quotaRuntimeGeneration) return;
          set((state) => ({ ...settings, dropdownProviderIds: [...settings.dropdownProviderIds.filter((id) => !id.startsWith('magpie:')),
            ...state.results.filter((r) => r.source === 'magpie' && !settings.magpieHiddenProviders.includes(r.providerId)).map((r) => r.providerId)] }));
        } catch (error) {
          console.warn('Failed to load usage settings:', error);
        }
      },

      markLowQuotaRead: () => set((state) => {
        const readLowQuotaProviders = new Set(state.readLowQuotaProviders);
        for (const result of state.results) {
          if (hasLowQuota(result)) readLowQuotaProviders.add(result.providerId);
        }
        return readLowQuotaProviders.size === state.readLowQuotaProviders.size ? state : { readLowQuotaProviders };
      }),

      fetchAllQuotas: async () => {
        const generation = ++refreshGeneration;
        set({ isLoading: true, error: null });
        const providerIds = QUOTA_PROVIDERS.map((provider) => provider.id);
        const [outcomes] = await Promise.all([
          Promise.all(providerIds.map((providerId) => refreshProviderQuota(providerId, set))),
          get().fetchMagpieQuotas(true),
        ]);
        if (generation === refreshGeneration) {
          const failed = outcomes.find((outcome): outcome is Extract<ProviderRefreshOutcome, { error: string }> => 'error' in outcome);
          const succeeded = outcomes.some((outcome) => 'result' in outcome);
          set({
            isLoading: false,
            ...(succeeded ? { lastUpdated: Date.now() } : {}),
            error: failed?.error ?? null,
          });
        }
      },

      fetchProviderQuota: async (providerId) => {
        if (providerId.startsWith('magpie:')) {
          const existing = get().results.find((item) => item.providerId === providerId);
          const target = existing ? resolveMagpieRefreshTarget(existing) : null;
          if (target) {
            await get().refreshMagpieItem(target);
            return;
          }
          return get().fetchMagpieQuotas(true);
        }
        const outcome = await refreshProviderQuota(providerId, set);
        if (!('stale' in outcome)) {
          set({ error: 'error' in outcome ? outcome.error : null });
        }
      },

      refreshMagpieItem: async (target) => {
        const key = magpieRefreshKey(target);
        const existingFlight = magpieItemRefreshFlights.get(key);
        if (existingFlight) return existingFlight;
        if (isMagpieRefreshConflict(magpieItemRefreshFlights.keys(), target)) return true;

        const generation = quotaRuntimeGeneration;
        const directory = useDirectoryStore.getState().currentDirectory;
        const manualURL = get().magpieUsageUrl;
        if (magpieScope?.directory !== directory || magpieScope.manualURL !== manualURL) {
          magpieScope = { directory, manualURL };
          magpieGeneration += 1;
        }
        const requestGeneration = magpieGeneration;
        const sequence = ++magpieRequestSequence;

        let flight!: Promise<boolean>;
        flight = (async (): Promise<boolean> => {
          set((state) => ({
            isRefreshingMagpieItem: { ...state.isRefreshingMagpieItem, [key]: true },
            error: null,
          }));
          try {
            const response = await requestMagpieQuotaRefresh(target, { directory });
            if (generation !== quotaRuntimeGeneration || requestGeneration !== magpieGeneration || sequence < magpieAppliedSequence || directory !== useDirectoryStore.getState().currentDirectory || manualURL !== get().magpieUsageUrl) {
              return false;
            }
            magpieAppliedSequence = sequence;
            if (!response.result) return true;
            set((state) => {
              const results = mergeMagpieRefreshResult(state.results, response.result!, target);
              const updated = results.find((item) => item.providerId === response.result!.providerId);
              const dynamic = results.filter((item) => item.source === 'magpie').map((item) => item.providerId);
              return {
                results,
                readLowQuotaProviders: updated ? clearRecoveredLowQuotas(state, [updated]) : state.readLowQuotaProviders,
                magpieError: null,
                dropdownProviderIds: [
                  ...state.dropdownProviderIds.filter((id) => !id.startsWith('magpie:')),
                  ...dynamic.filter((id) => !state.magpieHiddenProviders.includes(id)),
                ],
              };
            });
            return true;
          } catch (error) {
            if (generation !== quotaRuntimeGeneration || requestGeneration !== magpieGeneration || sequence < magpieAppliedSequence || directory !== useDirectoryStore.getState().currentDirectory || manualURL !== get().magpieUsageUrl) {
              return false;
            }
            magpieAppliedSequence = sequence;
            const message = error instanceof Error ? error.message : 'Unable to refresh Magpie quota';
            if (error instanceof MagpieRefreshRequestError && error.clearPrevious) {
              set((state) => ({
                results: state.results.filter((item) => item.sourceId !== target.sourceId),
                magpieError: message,
              }));
            } else {
              set({ magpieError: message });
            }
            return false;
          } finally {
            if (magpieItemRefreshFlights.get(key) === flight) {
              magpieItemRefreshFlights.delete(key);
            }
            if (generation === quotaRuntimeGeneration) {
              set((state) => {
                if (!state.isRefreshingMagpieItem[key]) return state;
                const next = { ...state.isRefreshingMagpieItem };
                delete next[key];
                return { isRefreshingMagpieItem: next };
              });
            }
          }
        })();

        magpieItemRefreshFlights.set(key, flight);
        return flight;
      },

      fetchMagpieQuotas: async (refresh = false) => {
        const generation = quotaRuntimeGeneration;
        const directory = useDirectoryStore.getState().currentDirectory;
        const manualURL = get().magpieUsageUrl;
        if (magpieScope?.directory !== directory || magpieScope.manualURL !== manualURL) {
          const manualURLChanged = magpieScope !== undefined && magpieScope.manualURL !== manualURL;
          magpieScope = { directory, manualURL };
          magpieGeneration += 1;
          if (manualURLChanged) {
            set((state) => ({ results: state.results.filter((r) => r?.source !== 'magpie'), magpieSources: [], magpieError: null }));
          }
        }
        const requestGeneration = magpieGeneration;
        const sequence = ++magpieRequestSequence;
        try {
          const { sources, incomplete } = await queryClient.fetchQuery(magpieQuotaOptions(directory, manualURL, refresh));
          if (generation !== quotaRuntimeGeneration || requestGeneration !== magpieGeneration || sequence < magpieAppliedSequence || directory !== useDirectoryStore.getState().currentDirectory || manualURL !== get().magpieUsageUrl) return;
          magpieAppliedSequence = sequence;
          set((state) => {
            const failed = new Map(sources.filter((s) => s.error && !s.clearPrevious && s.results.length === 0).map((s) => [s.id, s.error]));
            if (incomplete) {
              const reported = new Set(sources.map((s) => s.id));
              for (const result of state.results) {
                if (result.sourceId && !reported.has(result.sourceId)) failed.set(result.sourceId, 'Magpie discovery is incomplete');
              }
            }
            const results = state.results.filter((r) => r?.providerId && (r.source !== 'magpie' || failed.has(r.sourceId ?? '')))
              .map((r) => r.source === 'magpie' && failed.has(r.sourceId ?? '') ? { ...r, ok: false, error: failed.get(r.sourceId ?? '') } : r);
            const refreshed = sources.flatMap((s) => s.results);
            results.push(...refreshed);
            const dynamic = results.filter((r) => r.source === 'magpie').map((r) => r.providerId);
            return { results, readLowQuotaProviders: clearRecoveredLowQuotas(state, refreshed), magpieSources: sources, magpieError: null,
              dropdownProviderIds: [...state.dropdownProviderIds.filter((id) => !id.startsWith('magpie:')),
                ...dynamic.filter((id) => !state.magpieHiddenProviders.includes(id))] };
          });
        } catch (error) {
          if (generation !== quotaRuntimeGeneration || requestGeneration !== magpieGeneration || sequence < magpieAppliedSequence || directory !== useDirectoryStore.getState().currentDirectory || manualURL !== get().magpieUsageUrl) return;
          magpieAppliedSequence = sequence;
          set({ magpieError: error instanceof Error ? error.message : 'Unable to read Magpie quotas' });
        }
      },

      setSelectedProvider: (providerId) => set({ selectedProviderId: providerId }),
      setAutoRefresh: (enabled) => set({ autoRefresh: enabled }),
      setRefreshInterval: (intervalMs) => {
        const clamped = Math.max(30000, Math.min(300000, Math.round(intervalMs)));
        set({ refreshIntervalMs: clamped });
      },
      setDisplayMode: (mode) => set({ displayMode: mode }),
      setShowPredValues: (enabled) => set({ showPredValues: enabled }),
      setDropdownProviderIds: (providerIds) => {
        const dynamic = get().results.filter((r) => r.source === 'magpie');
        const visibleIds = new Set(dynamic.map((r) => r.providerId));
        const hidden = [...get().magpieHiddenProviders.filter((id) => !visibleIds.has(id as QuotaProviderId)),
          ...dynamic.filter((r) => !providerIds.includes(r.providerId)).map((r) => r.providerId)];
        set({ dropdownProviderIds: providerIds, magpieHiddenProviders: hidden });
      },

      reorderProviders: (visibleIds) => {
        // what the user arranged leads; providers that were out of view keep their place after it
        const providerOrder = [...visibleIds, ...get().providerOrder.filter((id) => !visibleIds.includes(id))];
        set({ providerOrder });
        void updateDesktopSettings({ usageProviderOrder: providerOrder });
      },

      setSelectedModels: (providerId, modelNames) => {
        set((state) => ({
          selectedModels: { ...state.selectedModels, [providerId]: modelNames }
        }));
      },

      toggleModelSelected: (providerId, modelName) => {
        set((state) => {
          const currentSelected = state.selectedModels[providerId] ?? [];
          const isSelected = currentSelected.includes(modelName);
          const nextSelected = isSelected
            ? currentSelected.filter((m) => m !== modelName)
            : [...currentSelected, modelName];
          return {
            selectedModels: { ...state.selectedModels, [providerId]: nextSelected }
          };
        });
      },

      setExpandedFamilies: (providerId, familyIds) => {
        set((state) => ({
          expandedFamilies: { ...state.expandedFamilies, [providerId]: familyIds }
        }));
        // Persist
        void updateDesktopSettings({ usageExpandedFamilies: get().expandedFamilies });
      },

      toggleFamilyExpanded: (providerId, familyId) => {
        set((state) => {
          const currentExpanded = state.expandedFamilies[providerId] ?? [];
          const isExpanded = currentExpanded.includes(familyId);
          const nextExpanded = isExpanded
            ? currentExpanded.filter((id) => id !== familyId)
            : [...currentExpanded, familyId];
          return {
            expandedFamilies: { ...state.expandedFamilies, [providerId]: nextExpanded }
          };
        });
        // Persist
        void updateDesktopSettings({ usageExpandedFamilies: get().expandedFamilies });
      },

      applyDefaultSelections: (providerId, availableModels) => {
        const state = get();
        // Only apply if no prior selections exist
        if (Object.prototype.hasOwnProperty.call(state.selectedModels, providerId)) return;

        const defaults = getDefaultModels(providerId as QuotaProviderId, availableModels);
        const patch = defaultUsageSelectedModels(state.selectedModels, providerId, defaults);
        if (!patch) return;

        set(() => ({
          selectedModels: patch.usageSelectedModels,
        }));
        // Persist
        void updateDesktopSettings(patch);
      },
    }),
    { name: 'quota-store' }
  )
);

export const useQuotaAutoRefresh = () => {
  const directory = useDirectoryStore((state) => state.currentDirectory);
  const magpieUsageUrl = useQuotaStore((state) => state.magpieUsageUrl);
  const fetchMagpieQuotas = useQuotaStore((state) => state.fetchMagpieQuotas);
  React.useEffect(() => {
    void fetchMagpieQuotas();
  }, [directory, magpieUsageUrl, fetchMagpieQuotas]);
  const autoRefresh = useQuotaStore((state) => state.autoRefresh);
  const refreshIntervalMs = useQuotaStore((state) => state.refreshIntervalMs);
  const fetchAllQuotas = useQuotaStore((state) => state.fetchAllQuotas);

  React.useEffect(() => {
    if (!autoRefresh) {
      return;
    }

    const interval = window.setInterval(() => {
      fetchAllQuotas();
    }, refreshIntervalMs);

    return () => window.clearInterval(interval);
  }, [autoRefresh, refreshIntervalMs, fetchAllQuotas]);
};
