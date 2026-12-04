import { create } from 'zustand';

import { useSessionUIStore } from '@/sync/session-ui-store';
import { getSelectedAssistantID, useAssistantUIStore } from '@/stores/useAssistantUIStore';
import { isCapacitorApp, isIPadApp } from '@/lib/platform';
import { normalizePath } from '@/lib/pathNormalization';
import { useSessionNavigationStore } from '@/stores/useSessionNavigationStore';

import {
  INITIAL_MOBILE_NAVIGATION_STATE,
  nextSettingsReturnTo,
  popMobileChatRoute,
  pushMobileChatRoute,
  reconcileMobileChatPredecessor,
  replaceMobileChatRoute,
  type MobileBtwRoute,
  type MobileChatRoute,
  type MobileNavigationState,
  type MobileSettingsReturnTo,
} from './mobileNavigation';
import type { MobileTabId } from './mobileTabs';

type OpenSessionTarget = {
  sessionId: string;
  directory?: string | null;
  /**
   * Opened from a cross-project list scope ("All" / "Pinned"): navigate to the
   * conversation without adopting its project as the active one. Forwarded to
   * `setCurrentSession` so the project correction can be skipped.
   */
  preserveActiveProject?: boolean;
};

type OpenDraftOptions = Parameters<
  ReturnType<typeof useSessionUIStore.getState>['openNewSessionDraft']
>[0];

type MobileNavigationStore = MobileNavigationState & {
  /** Switch root tab; implicitly closes any secondary page and Settings returnTo. */
  setActiveTab: (tab: MobileTabId) => void;
  /**
   * Open the Settings tab from another surface, remembering the current tab and
   * secondary page so Settings back can restore them.
   */
  openSettingsFromCurrent: () => void;
  /** Restore the captured Settings origin. Returns false when there is none. */
  restoreSettingsReturnTo: () => MobileSettingsReturnTo | null;
  /**
   * Opens a root session route and synchronizes the primary session selection.
   */
  openSession: (target: OpenSessionTarget) => void;
  openRemoteProject: () => void;
  /** Push a nested session while preserving only lightweight route metadata. */
  pushSession: (target: OpenSessionTarget) => void;
  /** Pop one chat route and synchronize the primary session selection. */
  popChatSession: () => void;
  /** Add a resolved direct parent beneath a deep-linked child. */
  reconcileChatPredecessor: (target: OpenSessionTarget) => void;
  /** Replace the top route for an external/session-swipe selection without adding history. */
  replaceChatSession: (target: OpenSessionTarget) => void;
  /** Replace a draft page with its materialized session without adding depth. */
  materializeDraftSession: (target: OpenSessionTarget) => void;
  /**
   * Single authoritative entry to open the new-session draft page. Runs the
   * session-store draft flow synchronously, then opens the page.
   */
  openDraft: (options?: OpenDraftOptions) => void;
  /** Select an Assistant, then open its conversation as the second-level page. */
  openAssistant: (assistantID: string) => void;
  /** Push the `/btw` page above the top chat route. False when no chat page is open. */
  pushBtw: (target: MobileBtwRoute) => boolean;
  popBtw: () => void;
  pushAssistantSettings: (assistantID: string) => void;
  popAssistantSettings: () => void;
  /** Open instance management as a second-level page above the current root tab. */
  openInstances: () => void;
  closeSecondary: () => void;
  /** Runtime switch / disconnect: drop all navigation state. */
  reset: () => void;
};

type ExpectedSessionMirror = {
  generation: number;
  sessionId: string;
  directory: string | null;
};

let sessionMirrorGeneration = 0;
let expectedSessionMirror: ExpectedSessionMirror | null = null;

export const expectMobileSessionMirror = (target: OpenSessionTarget): number => {
  const generation = ++sessionMirrorGeneration;
  expectedSessionMirror = {
    generation,
    sessionId: target.sessionId,
    directory: normalizePath(target.directory) ?? null,
  };
  return generation;
};

export const acknowledgeMobileSessionMirror = (target: OpenSessionTarget): 'internal' | 'external' => {
  const expected = expectedSessionMirror;
  if (
    expected
    && expected.generation === sessionMirrorGeneration
    && expected.sessionId === target.sessionId
    && expected.directory === (normalizePath(target.directory) ?? null)
  ) {
    expectedSessionMirror = null;
    return 'internal';
  }
  expectedSessionMirror = null;
  return 'external';
};

export const resetMobileSessionMirror = (): void => {
  sessionMirrorGeneration += 1;
  expectedSessionMirror = null;
};

const mirrorCurrentSession = (target: OpenSessionTarget): void => {
  const sessionState = useSessionUIStore.getState();
  const currentDirectory = sessionState.currentSessionId
    ? sessionState.getDirectoryForSession(sessionState.currentSessionId)
    : null;
  if (
    sessionState.currentSessionId === target.sessionId
    && normalizePath(currentDirectory) === normalizePath(target.directory)
  ) {
    resetMobileSessionMirror();
  } else {
    expectMobileSessionMirror(target);
  }
  void sessionState.setCurrentSession(target.sessionId, target.directory ?? null, {
    preserveActiveProject: target.preserveActiveProject,
  });
};

/**
 * Phone navigation state shared between the shell and its host. This store
 * owns lightweight route order; `useSessionUIStore` owns the active primary
 * session used by app-wide status and composer behavior.
 */
export const useMobileNavigationStore = create<MobileNavigationStore>((set, get) => ({
  ...INITIAL_MOBILE_NAVIGATION_STATE,
  setActiveTab: (tab) => {
    resetMobileSessionMirror();
    set({ activeTab: tab, secondary: null, settingsReturnTo: null });
  },
  openSettingsFromCurrent: () => {
    resetMobileSessionMirror();
    set((state) => ({
      activeTab: 'settings',
      secondary: null,
      settingsReturnTo: nextSettingsReturnTo(state),
    }));
  },
  restoreSettingsReturnTo: () => {
    const returnTo = get().settingsReturnTo;
    if (!returnTo) return null;
    resetMobileSessionMirror();
    set({
      activeTab: returnTo.tab,
      secondary: returnTo.secondary,
      settingsReturnTo: null,
    });
    return returnTo;
  },
  openSession: (target) => {
    useSessionNavigationStore.getState().clearRemoteSession();
    const state = get();
    const assistantID = state.secondary?.kind === 'assistant' ? getSelectedAssistantID() : null;
    const returnTo = assistantID ? { tab: state.activeTab, assistantID }
      : state.secondary?.kind === 'chat' ? state.secondary.returnTo : undefined;
    set({
      secondary: {
        kind: 'chat',
        routes: [createChatRoute(target, 'root')],
        ...(returnTo ? { returnTo } : {}),
      },
    });
    mirrorCurrentSession(target);
  },
  openRemoteProject: () => {
    resetMobileSessionMirror();
    set({ secondary: { kind: 'draft' }, settingsReturnTo: null });
  },
  pushSession: (target) => {
    set((state) => {
      const route = createChatRoute(target, 'push');
      const routes = state.secondary?.kind === 'chat'
        ? pushMobileChatRoute(state.secondary.routes, route)
        : [route];
      return { secondary: { kind: 'chat', routes, ...(state.secondary?.kind === 'chat' && state.secondary.returnTo ? { returnTo: state.secondary.returnTo } : {}) } };
    });
    mirrorCurrentSession(target);
  },
  popChatSession: () => {
    const current = get().secondary;
    if (current?.kind === 'chat' && current.routes.length <= 1) {
      get().closeSecondary();
      return;
    }
    set((state) => {
      if (state.secondary?.kind !== 'chat') return state;
      const routes = popMobileChatRoute(state.secondary.routes);
      return routes.length > 0
        ? { secondary: { kind: 'chat', routes, ...(state.secondary.returnTo ? { returnTo: state.secondary.returnTo } : {}) } }
        : { secondary: null };
    });
    const secondary = useMobileNavigationStore.getState().secondary;
    const target = secondary?.kind === 'chat' ? secondary.routes.at(-1) ?? null : null;
    if (target) {
      mirrorCurrentSession(target);
    }
  },
  reconcileChatPredecessor: (target) => set((state) => {
    if (state.secondary?.kind !== 'chat') return state;
    if (state.secondary.returnTo && state.secondary.routes.length === 1) return state;
    const routes = reconcileMobileChatPredecessor(
      state.secondary.routes,
      createChatRoute(target, 'parent'),
    );
    return routes === state.secondary.routes ? state : { secondary: { ...state.secondary, routes } };
  }),
  replaceChatSession: (target) => set((state) => {
    if (state.secondary?.kind !== 'chat') return state;
    const current = state.secondary.routes.at(-1);
    if (current?.sessionId === target.sessionId && current.directory === (target.directory ?? null)) return state;
    return {
      secondary: {
        kind: 'chat',
        routes: replaceMobileChatRoute(state.secondary.routes, createChatRoute(target, 'root')),
        ...(state.secondary.returnTo ? { returnTo: state.secondary.returnTo } : {}),
      },
    };
  }),
  materializeDraftSession: (target) => set((state) => (
    state.secondary?.kind === 'draft'
      ? {
          secondary: {
            kind: 'chat',
            routes: [{
              key: 'chat-primary',
              sessionId: target.sessionId,
              directory: target.directory ?? null,
            }],
            ...(state.secondary.btw ? { btw: state.secondary.btw } : {}),
          },
        }
      : state
  )),
  openDraft: (options) => {
    useSessionNavigationStore.getState().clearRemoteSession();
    resetMobileSessionMirror();
    useSessionUIStore.getState().openNewSessionDraft(options);
    set({ secondary: { kind: 'draft' } });
  },
  openAssistant: (assistantID) => {
    resetMobileSessionMirror();
    useAssistantUIStore.getState().selectAssistant(assistantID);
    set({ secondary: { kind: 'assistant' } });
  },
  openInstances: () => {
    resetMobileSessionMirror();
    set({ secondary: { kind: 'instances' } });
  },
  pushBtw: (target) => {
    const secondary = get().secondary;
    if (!target.sessionId || (secondary?.kind !== 'chat' && secondary?.kind !== 'draft')) return false;
    set({
      secondary: {
        ...secondary,
        btw: {
          sessionId: target.sessionId,
          directory: target.directory ?? null,
          ...(target.host ? { host: target.host } : {}),
        },
      },
    });
    return true;
  },
  popBtw: () => set((state) => {
    if ((state.secondary?.kind !== 'chat' && state.secondary?.kind !== 'draft') || !state.secondary.btw) return state;
    const { btw: _btw, ...secondary } = state.secondary;
    return { secondary };
  }),
  pushAssistantSettings: (assistantID) => set((state) => {
    if (state.secondary?.kind !== 'assistant' || state.secondary.settingsAssistantID === assistantID) return state;
    return { secondary: { ...state.secondary, settingsAssistantID: assistantID } };
  }),
  popAssistantSettings: () => set((state) => {
    if (state.secondary?.kind !== 'assistant' || !state.secondary.settingsAssistantID) return state;
    return { secondary: { kind: 'assistant' } };
  }),
  closeSecondary: () => {
    useSessionNavigationStore.getState().clearRemoteSession();
    resetMobileSessionMirror();
    const secondary = get().secondary;
    if (secondary?.kind === 'chat' && secondary.returnTo) {
      useAssistantUIStore.getState().selectAssistant(secondary.returnTo.assistantID);
      set({ activeTab: secondary.returnTo.tab, secondary: { kind: 'assistant' } });
      return;
    }
    set((state) => (state.secondary ? { ...state, secondary: null } : state));
  },
  reset: () => {
    useSessionNavigationStore.getState().clearRemoteSession();
    resetMobileSessionMirror();
    set({ ...INITIAL_MOBILE_NAVIGATION_STATE });
  },
}));

let nextChatRouteKey = 1;

const createChatRoute = (target: OpenSessionTarget, source: 'root' | 'push' | 'parent'): MobileChatRoute => ({
  key: source === 'root' ? 'chat-primary' : `chat-${source}-${nextChatRouteKey++}`,
  sessionId: target.sessionId,
  directory: target.directory ?? null,
});

let phoneShellMounts = 0;

/** MobilePhoneShell presence; hosted mobile web and Capacitor phones both mount it. */
export const registerPhoneShellMount = (): (() => void) => {
  phoneShellMounts += 1;
  return () => { phoneShellMounts -= 1; };
};

/** Keep draft selection and its visible page under the active layout's owner. */
export const openNewSessionDraftForActiveLayout = (options?: OpenDraftOptions): void => {
  if (phoneShellMounts > 0) {
    useMobileNavigationStore.getState().openDraft(options);
    return;
  }
  useSessionUIStore.getState().openNewSessionDraft(options);
};

/** Phone shell pushes `/btw` as a page; every other layout keeps the ContextPanel tab / sheet. */
export const pushPhoneBtw = (target: MobileBtwRoute): boolean =>
  phoneShellMounts > 0 && useMobileNavigationStore.getState().pushBtw(target);

/** True while the phone `/btw` page owns this scope's conversation lifetime. */
export const isPhoneBtwScopeOpen = (target: MobileBtwRoute): boolean => {
  const secondary = useMobileNavigationStore.getState().secondary;
  const btw = (secondary?.kind === 'chat' || secondary?.kind === 'draft') ? secondary.btw : undefined;
  return Boolean(btw)
    && btw?.sessionId === target.sessionId
    && normalizePath(btw.directory) === normalizePath(target.directory)
    && btw?.host?.key === target.host?.key;
};

/** Routes nested sessions through the native phone stack while other runtimes keep their owner. */
export const pushPhoneNestedSession = (target: OpenSessionTarget): boolean => {
  if (!isCapacitorApp() || isIPadApp()) return false;
  useMobileNavigationStore.getState().pushSession(target);
  return true;
};
