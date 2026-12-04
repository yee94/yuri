import type { HostRuntimeEntry } from '@/lib/remote-projects/registry';
import type { MobileTabId } from './mobileTabs';

/**
 * Mobile-owned navigation state for the dedicated mobile shell.
 *
 * The desktop `MainTab` / URL router intentionally stays out of this model:
 * mobile navigation is a root tab plus a lightweight push-route stack.
 */
export type MobileChatRoute = {
  key: string;
  sessionId: string;
  directory: string | null;
};

/** `/btw` side conversation pushed above the chat page it was opened from. */
export type MobileBtwRoute = {
  sessionId: string;
  directory: string | null;
  host?: HostRuntimeEntry;
};

export type MobileSecondaryState =
  | {
      /** Chat routes are metadata-only; the phone host renders the top two. */
      kind: 'chat';
      routes: MobileChatRoute[];
      returnTo?: { tab: MobileTabId; assistantID: string };
      /** Page above the top chat route; any chat route change drops it. */
      btw?: MobileBtwRoute;
    }
  | {
      /** New-session draft composer (and remote session host): the primary ChatView
          renders the draft or remote session for the store-owned target. */
      kind: 'draft';
      /** Page above a remote or just-materialized chat route; leaving drops it. */
      btw?: MobileBtwRoute;
    }
  | {
      /** Assistant conversation page. The selected Assistant is owned by the
          Assistant UI store; navigation only owns the page depth. */
      kind: 'assistant';
      /** Optional detail pushed above the retained Assistant conversation. */
      settingsAssistantID?: string;
    }
  | {
      /** Instance management page opened above the Projects root tab. */
      kind: 'instances';
    };

export type MobileSettingsReturnTo = {
  tab: MobileTabId;
  secondary: MobileSecondaryState | null;
};

export type MobileNavigationState = {
  activeTab: MobileTabId;
  secondary: MobileSecondaryState | null;
  /**
   * Origin captured when another surface opens a Settings page. Back restores
   * this instead of leaving the user on the Settings tab.
   */
  settingsReturnTo: MobileSettingsReturnTo | null;
};

export type MobileNavigationActions = {
  setActiveTab: (tab: MobileTabId) => void;
  openChat: (target: { sessionId: string; directory?: string | null }) => void;
  openAssistant: (assistantID: string) => void;
  openInstances: () => void;
  closeSecondary: () => void;
};

/**
 * Remember the current tab/secondary as the Settings back target. The first
 * origin wins so a nested Settings jump does not overwrite it. Opening Settings
 * while already on that tab has no origin.
 */
export function nextSettingsReturnTo(input: {
  activeTab: MobileTabId;
  secondary: MobileSecondaryState | null;
  settingsReturnTo: MobileSettingsReturnTo | null;
}): MobileSettingsReturnTo | null {
  if (input.settingsReturnTo) return input.settingsReturnTo;
  if (input.activeTab === 'settings') return null;
  return { tab: input.activeTab, secondary: input.secondary };
}

export function pushMobileChatRoute(
  routes: readonly MobileChatRoute[],
  route: MobileChatRoute,
): MobileChatRoute[] {
  const existingIndex = routes.findIndex((candidate) => candidate.sessionId === route.sessionId);
  if (existingIndex >= 0) return routes.slice(0, existingIndex + 1) as MobileChatRoute[];
  return [...routes, route];
}

export function popMobileChatRoute(routes: readonly MobileChatRoute[]): MobileChatRoute[] {
  return routes.length > 1 ? routes.slice(0, -1) : [];
}

export function replaceMobileChatRoute(
  routes: readonly MobileChatRoute[],
  route: MobileChatRoute,
): MobileChatRoute[] {
  const current = routes.at(-1);
  return [{ ...route, key: current?.key ?? route.key }];
}

export function reconcileMobileChatPredecessor(
  routes: readonly MobileChatRoute[],
  parent: MobileChatRoute,
): MobileChatRoute[] {
  const top = routes.at(-1);
  if (!top || top.sessionId === parent.sessionId) return routes as MobileChatRoute[];
  const predecessor = routes.at(-2);
  if (predecessor?.sessionId === parent.sessionId) {
    if (predecessor.directory === parent.directory) return routes as MobileChatRoute[];
    return [...routes.slice(0, -2), parent, top];
  }
  if (routes.length === 1) return [parent, top];
  return routes as MobileChatRoute[];
}

export const INITIAL_MOBILE_NAVIGATION_STATE: MobileNavigationState = {
  activeTab: 'projects',
  secondary: null,
  settingsReturnTo: null,
};

/**
 * Back priority for the dedicated mobile shell. Lower numbers run first.
 * Modal/window surfaces keep their existing handlers in MobileApp; the chat
 * secondary page sits between overlays and the root tab switch.
 */
export const MOBILE_BACK_PRIORITY = {
  overlays: 0,
  secondaryPage: 1,
  rootTab: 2,
} as const;

/** Slim parent target for secondary-page back (authoritative child.parentID). */
export type MobileParentSessionTarget = {
  id: string;
  directory: string | null;
  onSelect?: () => void;
};

/**
 * Pure back decision for the phone secondary page (after scheduled-editor
 * handlers). Chat with a parent keeps secondary open and switches session;
 * draft / assistant / root chat close secondary; no secondary is a no-op.
 */
export type MobileSecondaryBackDecision =
  | { action: 'none' }
  | { action: 'closeSecondary' }
  | { action: 'popAssistantSettings' }
  | { action: 'popChatSession'; parent: MobileParentSessionTarget };

export function resolveMobileSecondaryBackDecision(input: {
  secondary: MobileSecondaryState | null;
  parentSessionTarget: MobileParentSessionTarget | null;
}): MobileSecondaryBackDecision {
  if (!input.secondary) return { action: 'none' };
  if (input.secondary.kind === 'assistant' && input.secondary.settingsAssistantID) {
    return { action: 'popAssistantSettings' };
  }
  if (input.secondary.kind === 'chat' && input.secondary.routes.length > 1) {
    const predecessor = input.secondary.routes.at(-2)!;
    return {
      action: 'popChatSession',
      parent: { id: predecessor.sessionId, directory: predecessor.directory },
    };
  }
  return { action: 'closeSecondary' };
}
