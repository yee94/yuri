import { beforeEach, describe, expect, mock } from 'bun:test';
import { test, vi, expect as viExpect } from 'vitest';

const remoteRouteBridge = vi.hoisted(() => ({ apply: vi.fn(async () => {}) }));
vi.mock('@/lib/remote-projects/navigation', () => ({ applyRemoteProjectRoute: remoteRouteBridge.apply }));
vi.mock('@/stores/useProjectsStore', () => ({ useProjectsStore: { getState: () => ({ projects: [], setActiveProjectIdOnly: () => {} }) } }));
vi.mock('@/stores/useSessionNavigationStore', () => ({ useSessionNavigationStore: {
  getState: () => ({ remoteSession: null, clearRemoteSession: () => {} }),
  subscribe: () => () => {},
} }));

type EffectSlot = {
  cleanup?: () => void;
  deps?: readonly unknown[];
};

const dependenciesChanged = (previous: readonly unknown[] | undefined, next: readonly unknown[]) =>
  !previous
  || previous.length !== next.length
  || previous.some((dependency, index) => dependency !== next[index]);

const createHookHarness = () => {
  const stateSlots: unknown[] = [];
  const memoSlots: Array<{ value: unknown; deps: readonly unknown[] }> = [];
  const effectSlots: EffectSlot[] = [];
  let hookIndex = 0;
  let mounted = false;
  let renderCount = 0;
  let renderHook: (() => void) | null = null;

  const react = {
    useCallback: <T,>(callback: T, deps: readonly unknown[]) => {
      const index = hookIndex++;
      const previous = memoSlots[index];
      if (!previous || dependenciesChanged(previous.deps, deps)) {
        memoSlots[index] = { value: callback, deps };
      }
      return memoSlots[index].value as T;
    },
    useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => {
      const index = hookIndex++;
      const slot = effectSlots[index] ?? {};
      if (dependenciesChanged(slot.deps, deps)) {
        slot.cleanup?.();
        slot.deps = deps;
        effectSlots[index] = slot;
        const cleanup = effect();
        slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
      }
    },
    useMemo: <T,>(factory: () => T, deps: readonly unknown[]) => {
      const index = hookIndex++;
      const previous = memoSlots[index];
      if (!previous || dependenciesChanged(previous.deps, deps)) {
        memoSlots[index] = { value: factory(), deps };
      }
      return memoSlots[index].value as T;
    },
    useRef: <T,>(value: T) => {
      const index = hookIndex++;
      if (!(index in stateSlots)) {
        stateSlots[index] = { current: value };
      }
      return stateSlots[index] as { current: T };
    },
    useState: <T,>(initial: T | (() => T)) => {
      const index = hookIndex++;
      if (!(index in stateSlots)) {
        stateSlots[index] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (value: T | ((previous: T) => T)) => {
        const previous = stateSlots[index] as T;
        const next = typeof value === 'function' ? (value as (previous: T) => T)(previous) : value;
        if (Object.is(previous, next)) return;
        stateSlots[index] = next;
        renderCount += 1;
        if (mounted) {
          renderHook?.();
        }
      };
      return [stateSlots[index] as T, setState] as const;
    },
  };

  return {
    react,
    /** State commits that would schedule a React re-render. */
    get renderCount() { return renderCount; },
    reset() {
      renderCount = 0;
      effectSlots.forEach((slot) => slot.cleanup?.());
      stateSlots.length = 0;
      memoSlots.length = 0;
      effectSlots.length = 0;
      hookIndex = 0;
      mounted = false;
      renderHook = null;
    },
    render(callback: () => void) {
      renderHook = () => {
        hookIndex = 0;
        callback();
      };
      mounted = true;
      renderHook();
    },
  };
};

const harness = createHookHarness();
const sessionSubscribers = new Set<(state: typeof sessionState) => void>();
const uiSubscribers = new Set<(state: typeof uiState) => void>();
const assistantSubscribers = new Set<() => void>();
let selectedAssistantID: string | null = null;
const selectAssistant = (id: string | null) => {
  selectedAssistantID = id;
  assistantSubscribers.forEach((subscriber) => subscriber());
};
const settingsDialogOpenCalls: boolean[] = [];
const setCurrentSessionCalls: Array<{ sessionId: string; directory: string }> = [];
const urlWrites: Array<{ replace?: boolean }> = [];

const sessionState = {
  newSessionDraft: { open: false, draftSubmitting: false },
  openNewSessionDraft: () => { sessionState.newSessionDraft.open = true; },
  currentSessionId: 'session-1' as string | null,
  currentSessionDirectory: '/repo' as string | null,
  setCurrentSession: (sessionId: string, directory: string) => {
    setCurrentSessionCalls.push({ sessionId, directory });
    sessionState.currentSessionId = sessionId;
    sessionState.currentSessionDirectory = directory;
  },
};
const uiState = {
  activeMainTab: 'chat' as 'chat' | 'assistant' | 'schedule',
  isSettingsDialogOpen: false,
  settingsPage: 'home',
  pendingDiffFile: null as string | null,
  setActiveMainTab: (tab: 'chat' | 'assistant' | 'schedule') => {
    uiState.activeMainTab = tab;
    uiSubscribers.forEach((subscriber) => subscriber(uiState));
  },
  setSettingsDialogOpen: (isOpen: boolean) => {
    settingsDialogOpenCalls.push(isOpen);
    uiState.isSettingsDialogOpen = isOpen;
  },
  setSettingsPage: (path: string) => {
    uiState.settingsPage = path;
  },
  navigateToDiff: () => undefined,
};
let globalSessionsState = {
  hasLoaded: true,
  activeSessions: [{ id: 'session-1' }],
  archivedSessions: [] as Array<{ id: string }>,
};
let resolvedSessionDirectory = '/repo';
let urlRoute: import('@/lib/router').RouteState = {
  sessionId: 'session-1' as string | null,
  isNewSession: false,
  tab: null as 'chat' | 'assistant' | 'schedule' | null,
  settingsPath: null as string | null,
  settingsEntityId: null as string | null,
  diffFile: null as string | null,
  diffScope: null as 'staged' | 'working' | 'turn' | null,
  scheduleView: null as 'tasks' | 'history' | null,
  scheduleProjectId: null as string | null,
  scheduleTaskId: null as string | null,
  assistantId: null as string | null,
  focusSessionId: null as string | null,
};

mock.module('react', () => ({ default: harness.react }));
mock.module('@/sync/session-ui-store', () => ({
  useSessionUIStore: Object.assign(
    <T,>(selector: (state: typeof sessionState) => T) => selector(sessionState),
    {
      getState: () => sessionState,
      subscribe: (subscriber: (state: typeof sessionState) => void) => {
        sessionSubscribers.add(subscriber);
        return () => sessionSubscribers.delete(subscriber);
      },
    },
  ),
}));
mock.module('@/stores/useUIStore', () => ({
  useUIStore: Object.assign(
    <T,>(selector: (state: typeof uiState) => T) => selector(uiState),
    {
      getState: () => uiState,
      subscribe: (subscriber: (state: typeof uiState) => void) => {
        uiSubscribers.add(subscriber);
        return () => uiSubscribers.delete(subscriber);
      },
    },
  ),
}));
mock.module('@/stores/useGlobalSessionsStore', () => ({
  resolveGlobalSessionDirectory: () => resolvedSessionDirectory,
  useGlobalSessionsStore: Object.assign(
    <T,>(selector: (state: typeof globalSessionsState) => T) => selector(globalSessionsState),
    { getState: () => globalSessionsState },
  ),
}));
const runtimeEndpointListeners = new Set<(detail: {
  apiBaseUrl: string;
  previousApiBaseUrl: string;
  runtimeKey: string;
  previousRuntimeKey: string;
  transportIdentityChanged?: boolean;
}) => void>();

mock.module('@/lib/router', () => ({
  parseRoute: () => ({ ...urlRoute }),
  hasRouteParams: () => true,
  updateBrowserURL: (state: {
    sessionId: string | null;
    isSettingsOpen: boolean;
    settingsPath: string;
    tab?: typeof uiState.activeMainTab;
    assistantId?: string | null;
    focusSessionId?: string | null;
    hostId?: string | null;
    hubId?: string | null;
    directory?: string | null;
  }, options: { replace?: boolean } = {}) => {
    urlWrites.push(options);
    urlRoute = {
      sessionId: state.sessionId,
      ...(state.hostId ? { hostId: state.hostId, hubId: state.hubId, directory: state.directory } : {}),
      isNewSession: Boolean((state as { isNewSession?: boolean }).isNewSession),
      tab: state.tab ?? null,
      settingsPath: state.isSettingsOpen ? state.settingsPath : null,
      settingsEntityId: null,
      diffFile: null,
      diffScope: null,
      scheduleView: null,
      scheduleProjectId: null,
      scheduleTaskId: null,
      assistantId: state.assistantId ?? null,
      focusSessionId: state.focusSessionId ?? null,
    };
  },
}));
mock.module('@/lib/runtime-switch', () => ({
  getRuntimeTransportIdentity: () => 'test-transport',
  getRuntimeGeneration: () => 0,
  getRuntimeKey: () => 'test-runtime',
  isRuntimeEndpointIdentityChange: (detail: { transportIdentityChanged?: boolean }) =>
    detail.transportIdentityChanged !== false,
  subscribeRuntimeEndpointChanged: (
    callback: (detail: {
      apiBaseUrl: string;
      previousApiBaseUrl: string;
      runtimeKey: string;
      previousRuntimeKey: string;
      transportIdentityChanged?: boolean;
    }) => void,
  ) => {
    runtimeEndpointListeners.add(callback);
    return () => runtimeEndpointListeners.delete(callback);
  },
}));
mock.module('@/lib/settings/metadata', () => ({ resolveSettingsSlug: (path: string) => path }));
mock.module('@/components/layout/contextPanelEmbeddedChat', () => ({ isEmbeddedSessionChat: () => false }));
const notifySessionOpenFailedCalls: Array<{ sessionId: string | null; reason: string }> = [];
mock.module('@/sync/openSessionWithFeedback', () => ({
  notifySessionOpenFailed: (sessionId: string | null, reason: string) => {
    notifySessionOpenFailedCalls.push({ sessionId, reason });
  },
  openSessionWithFeedback: () => ({ ok: false, reason: 'missing-directory', sessionId: null }),
}));
mock.module('@/stores/useAssistantUIStore', () => ({
  getSelectedAssistantID: () => selectedAssistantID,
  useAssistantUIStore: {
    getState: () => ({ selectAssistant }),
    subscribe: (subscriber: () => void) => {
      assistantSubscribers.add(subscriber);
      return () => assistantSubscribers.delete(subscriber);
    },
  },
}));
mock.module('@/router/sessionLookup', () => ({
  resolveSessionDirectoryForRoute: (sessionId: string) => {
    const found = [...globalSessionsState.activeSessions, ...globalSessionsState.archivedSessions]
      .some((session) => session.id === sessionId);
    return found ? resolvedSessionDirectory : null;
  },
  resolveSessionForRoute: async (sessionId: string) => {
    const found = [...globalSessionsState.activeSessions, ...globalSessionsState.archivedSessions]
      .find((session) => session.id === sessionId);
    if (!found) return null;
    return {
      sessionId,
      directory: resolvedSessionDirectory,
      session: found,
      fromCache: !globalSessionsState.hasLoaded,
      source: 'memory' as const,
    };
  },
  findSessionById: (sessionId: string) => {
    const found = [...globalSessionsState.activeSessions, ...globalSessionsState.archivedSessions]
      .find((session) => session.id === sessionId);
    if (!found) return null;
    return {
      sessionId,
      directory: resolvedSessionDirectory,
      session: found,
      fromCache: !globalSessionsState.hasLoaded,
      source: 'memory' as const,
    };
  },
}));

const { useRouter } = await import('./useRouter');

describe('useRouter', () => {
  test('remote same-id deep links bypass all local selection and retain their Host scope', async () => {
    urlRoute = { ...urlRoute, sessionId: 'session-1', hostId: 'remote-host', hubId: 'hub', directory: '/remote/raw', isNewSession: false };
    harness.render(useRouter);
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    viExpect(remoteRouteBridge.apply).toHaveBeenCalledWith(viExpect.objectContaining({ hostId: 'remote-host', hubId: 'hub', directory: '/remote/raw', sessionId: 'session-1' }), viExpect.any(Function));
    expect(setCurrentSessionCalls).toEqual([]);
    expect(notifySessionOpenFailedCalls).toEqual([]);
    expect(urlRoute.hostId).toBe('remote-host');
  });

  beforeEach(() => {
    remoteRouteBridge.apply.mockClear();
    harness.reset();
    sessionSubscribers.clear();
    uiSubscribers.clear();
    assistantSubscribers.clear();
    selectedAssistantID = null;
    sessionState.newSessionDraft.open = false;
    sessionState.newSessionDraft.draftSubmitting = false;
    runtimeEndpointListeners.clear();
    settingsDialogOpenCalls.length = 0;
    setCurrentSessionCalls.length = 0;
    urlWrites.length = 0;
    notifySessionOpenFailedCalls.length = 0;
    sessionState.currentSessionId = 'session-1';
    sessionState.currentSessionDirectory = '/repo';
    uiState.activeMainTab = 'chat';
    uiState.isSettingsDialogOpen = false;
    uiState.settingsPage = 'home';
    uiState.pendingDiffFile = null;
    globalSessionsState = {
      hasLoaded: true,
      activeSessions: [{ id: 'session-1' }],
      archivedSessions: [],
    };
    resolvedSessionDirectory = '/repo';
    urlRoute = {
      sessionId: 'session-1',
      isNewSession: false,
      tab: null,
      settingsPath: null,
      settingsEntityId: null,
      diffFile: null,
      diffScope: null,
      scheduleView: null,
      scheduleProjectId: null,
      scheduleTaskId: null,
      assistantId: null,
      focusSessionId: null,
    };
  });

  test('does not close Settings when the current session summary updates', async () => {
    harness.render(useRouter);
    await Promise.resolve();

    settingsDialogOpenCalls.length = 0;
    uiState.setSettingsDialogOpen(true);

    globalSessionsState = {
      ...globalSessionsState,
      activeSessions: [{ id: 'session-1' }],
    };
    harness.render(useRouter);

    expect(uiState.isSettingsDialogOpen).toBe(true);
    expect(settingsDialogOpenCalls).toEqual([true]);
  });

  test('gives each assistant its own route while a new-session draft remains open', async () => {
    sessionState.currentSessionId = null;
    sessionState.newSessionDraft.open = true;
    urlRoute = { ...urlRoute, sessionId: null, isNewSession: true, tab: 'chat' };
    harness.render(useRouter);
    await Promise.resolve();

    selectAssistant('assistant-a');
    uiState.setActiveMainTab('assistant');
    expect(urlRoute).toMatchObject({ tab: 'assistant', assistantId: 'assistant-a', isNewSession: false, sessionId: null });

    selectAssistant('assistant-b');
    expect(urlRoute).toMatchObject({ tab: 'assistant', assistantId: 'assistant-b', isNewSession: false, sessionId: null });
    expect(setCurrentSessionCalls).toEqual([]);

    uiState.setActiveMainTab('chat');
    expect(urlRoute).toMatchObject({ tab: 'chat', isNewSession: true, sessionId: null });
  });

  test('replaces the active draft URL when its first send establishes a session', async () => {
    sessionState.currentSessionId = null;
    sessionState.newSessionDraft.open = true;
    urlRoute = { ...urlRoute, sessionId: null, isNewSession: true, tab: 'chat' };
    harness.render(useRouter);
    await Promise.resolve();
    urlWrites.length = 0;

    sessionState.newSessionDraft.draftSubmitting = true;
    sessionSubscribers.forEach((subscriber) => subscriber(sessionState));
    expect(urlWrites).toEqual([]);

    sessionState.currentSessionId = 'created-session';
    sessionState.newSessionDraft = { open: false, draftSubmitting: false };
    sessionSubscribers.forEach((subscriber) => subscriber(sessionState));
    expect(urlRoute).toMatchObject({ sessionId: 'created-session', isNewSession: false });
    expect(urlWrites).toEqual([{ replace: true }]);
  });

  test('restores the addressed assistant over persisted selection and a retained draft', async () => {
    sessionState.currentSessionId = null;
    sessionState.newSessionDraft.open = true;
    selectedAssistantID = 'assistant-old';
    urlRoute = { ...urlRoute, sessionId: null, tab: 'assistant', assistantId: 'assistant-a' };
    harness.render(useRouter);
    await Promise.resolve();

    expect(selectedAssistantID).toBe('assistant-a');
    expect(urlRoute).toMatchObject({ tab: 'assistant', assistantId: 'assistant-a', isNewSession: false });

    selectAssistant('assistant-b');
    urlRoute = { ...urlRoute, tab: 'assistant', assistantId: 'assistant-a' };
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(selectedAssistantID).toBe('assistant-a');
    selectAssistant('assistant-b');
    expect(urlRoute.assistantId).toBe('assistant-b');
    urlRoute = { ...urlRoute, tab: 'assistant', assistantId: 'assistant-a' };
    window.dispatchEvent(new PopStateEvent('popstate'));
    urlRoute = { ...urlRoute, tab: 'assistant', assistantId: 'assistant-b' };
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(selectedAssistantID).toBe('assistant-b');
    expect(setCurrentSessionCalls).toEqual([]);
  });

  test('overlay history pops with an unchanged path do not re-render the app root', async () => {
    harness.render(useRouter);
    await Promise.resolve();
    // Adopt the normalized initial URL first; only identical pops are measured.
    window.dispatchEvent(new PopStateEvent('popstate'));
    const before = harness.renderCount;

    for (let index = 0; index < 20; index += 1) {
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
    expect(harness.renderCount).toBe(before);

    urlRoute = { ...urlRoute, tab: 'schedule' };
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(harness.renderCount).toBe(before + 1);
  });

  test('does not carry another assistant focus or revive a cleared assistant selection', async () => {
    urlRoute = { ...urlRoute, sessionId: null, tab: 'assistant', assistantId: 'assistant-a', focusSessionId: 'child-a' };
    harness.render(useRouter);
    await Promise.resolve();
    expect(urlRoute.focusSessionId).toBe('child-a');

    selectAssistant('assistant-b');
    expect(urlRoute).toMatchObject({ assistantId: 'assistant-b', focusSessionId: null });
    selectAssistant(null);
    expect(urlRoute).toMatchObject({ tab: 'assistant', assistantId: null, focusSessionId: null });
  });

  test('keeps Settings open while the resolved session is absent from a summary refresh', async () => {
    harness.render(useRouter);
    await Promise.resolve();

    uiState.setSettingsDialogOpen(true);
    globalSessionsState = {
      ...globalSessionsState,
      activeSessions: [],
    };
    harness.render(useRouter);

    expect(uiState.isSettingsDialogOpen).toBe(true);
    expect(settingsDialogOpenCalls).toEqual([true]);
  });

  test('skips the deep-link timeout after the session resolves', async () => {
    const originalSetTimeout = globalThis.setTimeout;
    let timeoutCalls = 0;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      timeoutCalls += 1;
      return originalSetTimeout(...args);
    }) as typeof setTimeout;

    try {
      harness.render(useRouter);
      await Promise.resolve();

      expect(timeoutCalls).toBe(0);
      expect(urlRoute.sessionId).toBe('session-1');
    } finally {
      harness.reset();
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  test('reconciles a selected session to its authoritative directory', async () => {
    sessionState.currentSessionDirectory = '/stale-repo';
    resolvedSessionDirectory = '/repo/worktree';

    harness.render(useRouter);
    await Promise.resolve();

    expect(setCurrentSessionCalls[0]).toEqual({
      sessionId: 'session-1',
      directory: '/repo/worktree',
    });
    expect(sessionState.currentSessionDirectory).toBe('/repo/worktree');
  });

  test('toasts missing-directory only once for a dead deep-link session', async () => {
    sessionState.currentSessionId = null;
    sessionState.currentSessionDirectory = null;
    urlRoute.sessionId = 'ses_dead';
    globalSessionsState = {
      hasLoaded: true,
      activeSessions: [],
      archivedSessions: [],
    };

    harness.render(useRouter);
    await Promise.resolve();
    await Promise.resolve();

    expect(notifySessionOpenFailedCalls).toEqual([
      { sessionId: 'ses_dead', reason: 'missing-directory' },
    ]);

    // Index refresh re-runs reconcile deps without a second toast.
    globalSessionsState = {
      hasLoaded: true,
      activeSessions: [],
      archivedSessions: [],
    };
    harness.render(useRouter);
    await Promise.resolve();
    await Promise.resolve();

    expect(notifySessionOpenFailedCalls).toHaveLength(1);
  });

  test('identity runtime switch drops a stale path session without missing-directory toast', async () => {
    sessionState.currentSessionId = null;
    sessionState.currentSessionDirectory = null;
    urlRoute.sessionId = 'ses_previous_runtime';
    globalSessionsState = {
      hasLoaded: false,
      activeSessions: [],
      archivedSessions: [],
    };

    harness.render(useRouter);
    // Let mount init rewrite URL, then clear as runtimeEndpointReset does.
    await Promise.resolve();
    await Promise.resolve();
    expect(runtimeEndpointListeners.size).toBeGreaterThan(0);

    urlRoute.sessionId = null;
    for (const listener of runtimeEndpointListeners) {
      listener({
        apiBaseUrl: 'https://b.example',
        previousApiBaseUrl: 'https://a.example',
        runtimeKey: 'runtime-b',
        previousRuntimeKey: 'runtime-a',
        transportIdentityChanged: true,
      });
    }
    // queueMicrotask re-parse from the runtime-switch listener.
    await Promise.resolve();
    await Promise.resolve();

    globalSessionsState = {
      hasLoaded: true,
      activeSessions: [],
      archivedSessions: [],
    };
    harness.render(useRouter);
    await Promise.resolve();
    await Promise.resolve();

    expect(notifySessionOpenFailedCalls).toEqual([]);
    expect(urlRoute.sessionId).toBeNull();
  });

  test('failDeepLinkSession does not re-pin a session id already cleared from the path', async () => {
    sessionState.currentSessionId = null;
    sessionState.currentSessionDirectory = null;
    urlRoute.sessionId = 'ses_stale_route';
    // Start unloaded so reconcile cannot hard-fail before we clear the path.
    globalSessionsState = {
      hasLoaded: false,
      activeSessions: [],
      archivedSessions: [],
    };

    harness.render(useRouter);
    await Promise.resolve();
    await Promise.resolve();

    // Mid-reconcile identity switch: live path cleared while React route may still
    // hold the old session id until the runtime-switch listener re-parses.
    urlRoute.sessionId = null;
    globalSessionsState = {
      hasLoaded: true,
      activeSessions: [],
      archivedSessions: [],
    };
    harness.render(useRouter);
    await Promise.resolve();
    await Promise.resolve();

    expect(notifySessionOpenFailedCalls).toEqual([]);
    // Must not re-write the dead id after the live path was cleared.
    expect(urlRoute.sessionId).toBeNull();
  });
});
