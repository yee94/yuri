import * as React from 'react';
import { useSessionNavigationStore } from '@/stores/useSessionNavigationStore';
import { useEvent } from '@reactuses/core';

import { lazyWithChunkRecovery } from '@/lib/chunkLoadRecovery';
import { parseSidebarView, type SidebarView } from '@/components/session/sidebar/taskView';
import { useI18n } from '@/lib/i18n';
import { normalizePath } from '@/lib/pathNormalization';
import {
  BTW_PAGE_NATIVE_COMPOSER_COVER,
  ensureNativeComposerCover,
  releaseNativeComposerCover,
} from '@/lib/nativeComposerCover';
import { useSessionBtwStore } from '@/stores/useSessionBtwStore';
import { useUIStore } from '@/stores/useUIStore';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';
import { useSessionUIStore } from '@/sync/session-ui-store';

import type { MobileBtwRoute, MobileParentSessionTarget } from './mobileNavigation';
import type { MobileTabId } from './mobileTabs';
import { MobileTabsRoot } from './MobileTabsRoot';
import { mobileBackNavigationCoordinator } from './mobileBackNavigation';
import { MobileProjectsHomeContainer } from './projects';
import type { MobileProjectsHomeProps } from './projects/MobileProjectsHome';
import { MobileScheduledTab } from './scheduled/MobileScheduledTab';
import { acknowledgeMobileSessionMirror, registerPhoneShellMount, useMobileNavigationStore } from './useMobileNavigationStore';

const LazyAssistantView = lazyWithChunkRecovery(() => import('@/components/assistants/AssistantView').then(m => ({ default: m.AssistantView })));
const LazyMobileAssistantTab = lazyWithChunkRecovery(() => import('./assistant/MobileAssistantTab').then(m => ({ default: m.MobileAssistantTab })));
const LazyMobileAssistantSettingsPage = lazyWithChunkRecovery(() => import('./assistant/MobileAssistantSettingsPage').then(m => ({ default: m.MobileAssistantSettingsPage })));
const LazyMobileBtwPage = lazyWithChunkRecovery(() => import('./MobileBtwPage').then(m => ({ default: m.MobileBtwPage })));
const LazyMobileSettingsTab = lazyWithChunkRecovery(() => import('./settings/MobileSettingsTab').then(m => ({ default: m.MobileSettingsTab })));

// Pass ordinary component elements through the tab/page props. React's development
// performance tracks inspect those props and initialize bare lazy element types.
function AssistantView(props: React.ComponentProps<typeof LazyAssistantView>) {
  return <LazyAssistantView {...props} />;
}
function MobileAssistantTab(props: React.ComponentProps<typeof LazyMobileAssistantTab>) {
  return <LazyMobileAssistantTab {...props} />;
}
function MobileAssistantSettingsPage(props: React.ComponentProps<typeof LazyMobileAssistantSettingsPage>) {
  return <LazyMobileAssistantSettingsPage {...props} />;
}
function MobileBtwPage(props: React.ComponentProps<typeof LazyMobileBtwPage>) {
  return <LazyMobileBtwPage {...props} />;
}
function MobileSettingsTab(props: React.ComponentProps<typeof LazyMobileSettingsTab>) {
  return <LazyMobileSettingsTab {...props} />;
}

const HOME_VIEW_STORAGE_KEY = 'yuri.mobile.homeView';

export type MobilePhoneShellProps = {
  /** Opens the directory explorer so the user can add a project. */
  onAddProject: () => void;
  onScanQr?: () => void;
  onSwitchInstance?: MobileProjectsHomeProps['onSwitchInstance'];
  onRemoteDesktop?: MobileProjectsHomeProps['onRemoteDesktop'];
  remoteDesktopActive?: boolean;
  instanceOptions?: MobileProjectsHomeProps['instanceOptions'];
  /** Enables assistants (opens settings at the assistants section). */
  onEnableAssistants: () => void;
  /** Saved-instance management content for the Settings secondary page. */
  instancesPage?: React.ReactNode;
  /** Saved-instance management content opened above the Projects root tab. */
  instancesSecondaryPage?: React.ReactNode;
  /**
   * Authoritative parent of the current chat session (child.parentID). When set
   * on a chat secondary page, back navigates to the parent without closing
   * secondary. Host owns the subscription; shell only consumes the snapshot.
   */
  parentSessionTarget?: MobileParentSessionTarget | null;
  /** Registers a back handler for the chat secondary page; return true when handled. */
  registerSecondaryBackHandler?: (handler: (() => boolean) | null) => void;
  /**
   * Scheduled-tab content. Receives an editor-back registration so Android back
   * can dismiss an open task editor before leaving the secondary chat page.
   */
  scheduledContent?: React.ReactNode | ((
    registerEditorBackHandler: (handler: (() => boolean) | null) => void,
    onEditorActiveChange: (active: boolean) => void,
  ) => React.ReactNode);
  /** Chat secondary page content. Rendered with the active chat target. */
  renderChat: (target: {
    sessionId: string;
    directory: string | null;
    viewKey: string;
    active: boolean;
  }) => React.ReactNode;
  className?: string;
};

/**
 * Phone-only mobile navigation host: four root tabs plus standard second-level
 * pages. The mobile store owns route order and the session-ui store mirrors
 * the active top route for app-wide session behavior.
 */
export function MobilePhoneShell({
  onAddProject,
  onScanQr,
  onSwitchInstance,
  onRemoteDesktop,
  remoteDesktopActive = false,
  instanceOptions,
  onEnableAssistants,
  instancesPage,
  instancesSecondaryPage,
  parentSessionTarget = null,
  registerSecondaryBackHandler,
  scheduledContent,
  renderChat,
  className,
}: MobilePhoneShellProps) {
  const { t } = useI18n();
  const [homeView, setHomeView] = React.useState<SidebarView>(
    () => parseSidebarView(getDeferredSafeStorage().getItem(HOME_VIEW_STORAGE_KEY)),
  );
  const handleHomeViewChange = useEvent((view: SidebarView) => {
    setHomeView(view);
    try {
      getDeferredSafeStorage().setItem(HOME_VIEW_STORAGE_KEY, view);
    } catch {
      // Persistence is best effort; the in-memory selection already applied.
    }
  });
  const searchOpen = useUIStore((state) => state.isCommandPaletteOpen);
  const navigation = useMobileNavigationStore();
  const setActiveTabStore = useMobileNavigationStore((state) => state.setActiveTab);
  const openSessionStore = useMobileNavigationStore((state) => state.openSession);
  const openDraftStore = useMobileNavigationStore((state) => state.openDraft);
  const openAssistantStore = useMobileNavigationStore((state) => state.openAssistant);
  const pushAssistantSettings = useMobileNavigationStore((state) => state.pushAssistantSettings);
  const popAssistantSettings = useMobileNavigationStore((state) => state.popAssistantSettings);
  const closeSecondaryStore = useMobileNavigationStore((state) => state.closeSecondary);
  const popChatSessionStore = useMobileNavigationStore((state) => state.popChatSession);
  const reconcileChatPredecessor = useMobileNavigationStore((state) => state.reconcileChatPredecessor);
  const materializeDraftSession = useMobileNavigationStore((state) => state.materializeDraftSession);
  const replaceChatSession = useMobileNavigationStore((state) => state.replaceChatSession);
  const popBtw = useMobileNavigationStore((state) => state.popBtw);

  React.useEffect(() => registerPhoneShellMount(), []);

  // The `/btw` page owns its side conversation: whenever that page goes away
  // (back, chat navigation, tab switch, reset) the conversation is cleared.
  const btwRoute = (navigation.secondary?.kind === 'chat' || navigation.secondary?.kind === 'draft')
    ? navigation.secondary.btw ?? null
    : null;
  const previousBtwRoute = React.useRef<MobileBtwRoute | null>(null);
  React.useEffect(() => {
    const previous = previousBtwRoute.current;
    previousBtwRoute.current = btwRoute;
    if (previous && previous !== btwRoute) {
      useSessionBtwStore.getState().clear({
        sessionId: previous.sessionId,
        directory: previous.directory,
        ...(previous.host ? { host: previous.host } : {}),
      });
    }
    if (btwRoute) ensureNativeComposerCover(BTW_PAGE_NATIVE_COMPOSER_COVER);
    else releaseNativeComposerCover(BTW_PAGE_NATIVE_COMPOSER_COVER);
  }, [btwRoute]);
  React.useEffect(() => () => releaseNativeComposerCover(BTW_PAGE_NATIVE_COMPOSER_COVER), []);

  const setActiveTab = useEvent((tab: MobileTabId) => {
    if (tab === 'settings') {
      useUIStore.getState().setSettingsPage('home');
    }
    setActiveTabStore(tab);
  });

  const openChat = useEvent((target: { sessionId: string; directory: string | null }) => {
    openSessionStore(target);
  });

  const closeSecondary = useEvent(() => {
    closeSecondaryStore();
  });

  const handleNewSessionDraft = useEvent(() => {
    openDraftStore();
  });

  const openAssistant = useEvent((assistantID: string) => {
    openAssistantStore(assistantID);
  });

  // Scheduled-tab editor back (open create/edit form) sits above chat secondary
  // in the phone back chain: overlays → scheduled editor → chat secondary → root.
  const scheduledEditorBackRef = React.useRef<(() => boolean) | null>(null);
  const [scheduledEditorActive, setScheduledEditorActive] = React.useState(false);
  const registerScheduledEditorBack = useEvent((handler: (() => boolean) | null) => {
    scheduledEditorBackRef.current = handler;
  });
  const handleScheduledEditorActiveChange = useEvent((active: boolean) => {
    setScheduledEditorActive(active);
  });

  // Unified secondary back: scheduled editor → parent chat session → close page.
  // System / gesture / H5 coordinator / chat header all converge here.
  const handleSecondaryBack = useEvent(() => {
    if (scheduledEditorBackRef.current?.()) return true;
    const secondary = useMobileNavigationStore.getState().secondary;
    if ((secondary?.kind === 'chat' || secondary?.kind === 'draft') && secondary.btw) {
      popBtw();
      return true;
    }
    if (secondary?.kind === 'assistant' && secondary.settingsAssistantID) {
      popAssistantSettings();
      return true;
    }
    if ((secondary?.kind === 'draft' || secondary?.kind === 'chat') && parentSessionTarget?.onSelect) {
      parentSessionTarget.onSelect();
      return true;
    }
    if (secondary?.kind === 'chat' && secondary.routes.length > 1) {
      popChatSessionStore();
      return true;
    }
    if (secondary) {
      closeSecondary();
      return true;
    }
    return false;
  });

  // Android-back / external back coordination: MobileApp's overlay chain keeps
  // priority; this handler covers scheduled editor then the secondary page.
  const secondaryOpen = navigation.secondary !== null;
  React.useEffect(() => {
    if (!registerSecondaryBackHandler) return;
    registerSecondaryBackHandler(() => handleSecondaryBack());
    return () => registerSecondaryBackHandler(null);
  }, [registerSecondaryBackHandler, secondaryOpen, handleSecondaryBack]);

  // The chat/draft page renders the authoritative session store state. Read
  // the current target here so the host re-renders when it changes (deep
  // links, edge swipe, draft materialization all flow through the store).
  const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
  const remoteSession = useSessionNavigationStore((state) => state.remoteSession);
  const currentSessionDirectory = useSessionUIStore((state) =>
    currentSessionId ? state.getDirectoryForSession(currentSessionId) : null,
  );

  React.useEffect(() => {
    const secondary = useMobileNavigationStore.getState().secondary;
    if (remoteSession) return;
    if (secondary?.kind === 'draft' && currentSessionId) {
      materializeDraftSession({ sessionId: currentSessionId, directory: currentSessionDirectory });
      return;
    }
    if (secondary?.kind !== 'chat' || !currentSessionId) return;
    if (acknowledgeMobileSessionMirror({
      sessionId: currentSessionId,
      directory: currentSessionDirectory,
    }) === 'internal') return;
    const top = secondary.routes.at(-1);
    if (
      top?.sessionId !== currentSessionId
      || normalizePath(top.directory) !== normalizePath(currentSessionDirectory)
    ) {
      replaceChatSession({ sessionId: currentSessionId, directory: currentSessionDirectory });
    }
  }, [currentSessionDirectory, currentSessionId, materializeDraftSession, replaceChatSession, remoteSession]);

  React.useEffect(() => {
    const secondary = useMobileNavigationStore.getState().secondary;
    if (secondary?.kind !== 'chat' || !parentSessionTarget || parentSessionTarget.onSelect || remoteSession) return;
    const top = secondary.routes.at(-1);
    if (!top || top.sessionId !== currentSessionId) return;
    reconcileChatPredecessor({
      sessionId: parentSessionTarget.id,
      directory: parentSessionTarget.directory,
    });
  }, [currentSessionId, parentSessionTarget, reconcileChatPredecessor, remoteSession]);

  const scheduledTabBody: React.ReactNode = typeof scheduledContent === 'function'
    ? scheduledContent(registerScheduledEditorBack, handleScheduledEditorActiveChange)
    : scheduledContent;

  const tabs = React.useMemo(
    () => ({
      projects: (
        <MobileProjectsHomeContainer
          homeView={homeView}
          onHomeViewChange={handleHomeViewChange}
          onOpenChat={openChat}
          onAddProject={onAddProject}
          onNewSession={handleNewSessionDraft}
          onScanQr={onScanQr}
          onSwitchInstance={onSwitchInstance}
          onRemoteDesktop={onRemoteDesktop}
          instanceOptions={instanceOptions}
        />
      ),
      assistant: <MobileAssistantTab onEnable={onEnableAssistants} onOpenAssistant={openAssistant} />,
      scheduled: <MobileScheduledTab showHeader={false}>{scheduledTabBody}</MobileScheduledTab>,
      settings: <MobileSettingsTab instancesPage={instancesPage} />,
    }),
    [homeView, handleHomeViewChange, openChat, openAssistant, handleNewSessionDraft, onAddProject, onScanQr, onSwitchInstance, onRemoteDesktop, instanceOptions, onEnableAssistants, instancesPage, scheduledTabBody],
  );

  const secondaryKind = navigation.secondary?.kind ?? null;
  const secondaryPages = React.useMemo(() => {
    if (!secondaryKind) return null;
    const assistantPage = (active: boolean) => ({
      key: 'assistant-secondary',
      depth: 1,
      ariaLabel: t('assistants.title'),
      onBack: handleSecondaryBack,
      content: (
        <AssistantView
          activeOverride={active}
          onMobileBack={() => mobileBackNavigationCoordinator.requestAnimatedBack('root')}
          onMobileOpenSettings={pushAssistantSettings}
        />
      ),
    });
    if (secondaryKind === 'assistant') {
      const settingsAssistantID = navigation.secondary?.kind === 'assistant'
        ? navigation.secondary.settingsAssistantID
        : undefined;
      return [assistantPage(!settingsAssistantID), ...(settingsAssistantID ? [{
        key: `assistant-settings:${settingsAssistantID}`,
        depth: 2,
        ariaLabel: t('assistants.conversation.openSettings'),
        onBack: handleSecondaryBack,
        content: <MobileAssistantSettingsPage
          assistantID={settingsAssistantID}
          onBack={() => { mobileBackNavigationCoordinator.requestAnimatedBack('root'); }}
        />,
      }] : [])];
    }
    if (secondaryKind === 'instances') {
      return [{
        key: 'instances-secondary',
        depth: 1,
        ariaLabel: t('mobile.settings.switchInstance'),
        onBack: handleSecondaryBack,
        content: instancesSecondaryPage,
      }];
    }
    // Project the render target from the authoritative session store: once a
    // draft's first prompt materializes the real session, the header/status
    // switch to the live entity while the stable host key keeps the ChatView
    // (and composer focus / IME state) mounted.
    if (navigation.secondary?.kind === 'draft') {
      const btw = navigation.secondary.btw;
      const draftPage = {
        key: 'chat-primary',
        depth: 1,
        ariaLabel: t('mobile.nav.secondaryPageAria'),
        onBack: handleSecondaryBack,
        content: renderChat({
          sessionId: remoteSession ? '' : currentSessionId ?? '',
          directory: remoteSession ? null : currentSessionDirectory,
          viewKey: 'chat-primary',
          active: !btw,
        }),
      };
      return btw ? [draftPage, {
        key: 'chat-btw',
        depth: 2,
        ariaLabel: t('chat.btw.title'),
        onBack: handleSecondaryBack,
        content: <MobileBtwPage route={btw} />,
      }] : [draftPage];
    }
    if (navigation.secondary?.kind !== 'chat') return [];
    const routeStack = navigation.secondary.routes;
    const originPages = navigation.secondary.returnTo ? [assistantPage(false)] : [];
    const btw = navigation.secondary.btw;
    const routes = routeStack.slice(btw ? -1 : -2);
    const firstVisibleDepth = routeStack.length - routes.length + 1 + originPages.length;
    const chatPages = routes.map((route, index) => {
      const active = !btw && index === routes.length - 1;
      return {
        key: route.key,
        depth: firstVisibleDepth + index,
        ariaLabel: t('mobile.nav.secondaryPageAria'),
        onBack: handleSecondaryBack,
        content: renderChat({
          sessionId: route.sessionId,
          directory: route.directory,
          viewKey: route.key,
          active,
        }),
      };
    });
    return btw ? [...originPages, ...chatPages, {
      key: 'chat-btw',
      depth: routeStack.length + 1 + originPages.length,
      ariaLabel: t('chat.btw.title'),
      onBack: handleSecondaryBack,
      content: <MobileBtwPage route={btw} />,
    }] : [...originPages, ...chatPages];
   }, [secondaryKind, navigation.secondary, currentSessionId, currentSessionDirectory, remoteSession, handleSecondaryBack, pushAssistantSettings, instancesSecondaryPage, renderChat, t]);

  return (
    <MobileTabsRoot
      homeView={homeView}
      className={className}
      navigation={navigation}
      onTabChange={setActiveTab}
      tabs={tabs}
      secondaryPages={secondaryPages ?? []}
      tabBarCovered={scheduledEditorActive || searchOpen || remoteDesktopActive}
    />
  );
}
