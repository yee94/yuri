import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import { batch, cleanup, Clipboard, computed, effect, Image, keymap, lifecycle, openUrl, Overlay, platform, Scroll, signal, Text, untracked, Video, View, WebView, windowSize, type Bounds, type JSX, type Point, type ScrollRef, type ViewRef } from 'nsh';
import { token } from './appearance-colors';
import {
  Button,
  DiffView,
  Editor,
  Input,
  Popover,
  ResizablePanel,
  ResizablePanelGroup,
  type DiffHunk,
  type DiffViewRef,
  type EditorDecoration,
  type EditorDefinitionRequest,
  type EditorPosition,
  type EditorRef,
  type EditorSearchResult,
} from 'nsh/base';
import { buildWorkspaceRepoLabels } from '../ui/src/components/chat/lib/turns/workspaceTurnChanges';
import { normalizeDirectoryKey } from '../ui/src/lib/pathNormalization';
import { getLanguageFromExtension, isImageFile } from '../ui/src/lib/toolHelpers';
import { DesktopContextUsagePane } from './desktop-context-usage';
import {
  computeDesktopTurnSourceKey,
  findMatchingDiffFile,
  hasUsableDiffBody,
  isCompleteTurnSource,
  isEmptyDiffContent,
  matchesDiffFilePath,
  relativeDiffPath,
} from './desktop-diff-core';
import { DesktopFilesTreePane } from './desktop-files-tree';
import { nativeAgentPaletteTokens, nativeAppearance, nativeChatTextStyle } from './appearance';
import { nativeDiffLayout } from './chat-changes-layout';
import {
  changeGroups,
  changesSnapshot,
  HistoricalDiffUnavailable,
  historicalWriteFallback,
  nativeChangeLocation,
  nativeSourceHunks,
  sameChangesSnapshot,
  type ChangesSnapshot,
  type HistoricalChange,
} from './chat-changes-model';
import { showNativeConfirm } from './confirm-dialog';
import { deviceAppearance } from './device-appearance';
import { NativeFileTypeIcon } from './file-type-icon';
import { Icon } from './Icon';
import { t } from './i18n';
import {
  createActive,
  createInterval,
  createKeySet,
  createMutation,
  createQuery,
  createRuntimeEvent,
  createScopeLane,
  createStore,
  queryClient,
  type ScopeLaneRequest,
} from './kit';
import { NativeMessageText } from './message-text';
import { id as generateId, list, nameOf, record, text, unwrap } from './model';
import { NativeContentImage } from './native-image-preview';
import { nativeImagePreviewFormatTime } from './native-image-preview-model';
import { createChangesOwner, matchGitRelevantRuntimeEvent, workspaceChangesDirectories } from './chat-changes-owner';
import {
  computeMultiRepoSectionLayouts,
  createInitialMultiRepoAccordionState,
  expandDiscoveredSubRepositories,
  focusMultiRepoSection,
  reconcileInitialMultiRepoExpansion,
  resolveDesktopGitWorkspaceDirectories,
  toggleMultiRepoSection,
  type MultiRepoAccordionState,
  type MultiRepoStatusSummary,
} from './desktop-git-workspace';
import { NativeWorkspaceChanges } from './chat-changes-workspace';
import { resolveResourceLink } from './resources';
import { type ResourceContent } from './resources-model';
import {
  classifyDesktopFilePreviewKind,
  desktopDownloadFilename,
  isDesktopLocalMachineConnection,
  loadDesktopFileContent,
  saveDesktopFileDownload,
  type DesktopLoadedFile,
} from './desktop-file-preview';
import { bindResourceRead } from './resources-request';
import { bindGlobalSpeechSurface, getGlobalSpeech } from './global-speech';
import { createNativeSpeechFollow, NativeSpeechAction } from './speech';
import { native, query, sessionPath, type RemoteRuntimeTarget } from './runtime';
import { app, run } from './state';
import { createLazyComponent } from './lazy-component';
import type { DesktopChatProps } from './desktop-chat';
import {
  mapBrowserProxyUrlToDisplay,
  mapDisplayUrlToProxyUrl,
  normalizeDesktopBrowserUrl,
  parseLoopbackHttpUrl,
} from './desktop-browser-url';
import {
  desktopClearSidebarEnterRename,
  registerDesktopLifecycleHooks,
  useDesktopWindowState,
  type DesktopBrowserContextTab,
  type DesktopContextTab,
  type DesktopDiffContextTab,
  type DesktopDiffScope,
  useDesktopWindowActions,
} from './desktop-state';
import {
  DESKTOP_RETAINED_WORKBENCH_INACTIVE_MAX,
  EMPTY_DESKTOP_RETAINED_WORKBENCH_TAB_POOL,
  evictDesktopRetainedWorkbenchTab,
  reconcileDesktopRetainedWorkbenchTabs,
  type DesktopRetainedWorkbenchTabPoolState,
} from './desktop-workbench-pool';
import {
  buildDefinitionRequestPayload,
  createCodeDefinitionCache,
  definitionCacheKey,
  DESKTOP_CODE_NAV_HOVER_DEBOUNCE_MS,
  parseDefinitionResponse,
  type DesktopCodeDefinitionLocation,
  type DesktopCodeDefinitionResponse,
  type DesktopCodeNavEntry,
} from './desktop-code-navigation';
import { desktopShortcutsForWindow, setDesktopTerminalFocused } from './desktop-shortcuts';
import { DesktopTranscriptFindBar } from './desktop-transcript-find';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_CLOSE_ACTIVE_STYLE,
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DESKTOP_SPLIT_HANDLE_CLASS,
  DESKTOP_SPLIT_THUMB_CLASS,
  DesktopSpinner,
  DesktopSpringRefreshIcon,
  desktopCloseButtonHoverStyle,
  desktopConfigureDisclosureLayout,
  desktopIconSpringHoverStyle,
  desktopSpringTransition,
  resolveDesktopBoundedPanelExtent,
} from './desktop-motion';
import {
  DESKTOP_GEOMETRY,
  desktopColorWithAlpha,
  desktopElevatedPaneStyle,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassPopoverStyle,
  desktopGlassToolbarCapsuleStyle,
  desktopPalette,
} from './desktop-theme';
import { DesktopFileNonPreviewable, DesktopFilePreviewError, DesktopGitCleanEmpty } from './desktop-illustrations';
import { desktopLeftControlsClearance } from './desktop-titlebar';
import {
  DesktopGuiPluginSurface,
  desktopGuiScope,
  type DesktopGuiPluginPhase,
} from './desktop-gui-plugins';
import {
  guiFileWhitelisted,
  primeGuiFileWhitelist,
  removeGuiFileFromWhitelist,
} from './gui-file-hints';
import {
  DesktopBtwTabContent,
  desktopCanOpenBtw,
  desktopOpenBtw,
} from './desktop-btw';
import {
  anchorBoundsFromEditorRange,
  createDesktopDiffSelectionController,
  createDesktopTextSelectionController,
  DESKTOP_SELECTION_CLEAR_DELAY_MS,
  DESKTOP_SELECTION_MENU_RELEASE_DELAY_MS,
  DesktopSelectionActionMenu,
  desktopAddConversationQuote,
  dismissDesktopSelection,
  formatCodeSelectionQuote,
  isPointInsideMeasuredRect,
  normalizeEditorSelectionRange,
  registerDesktopSelection,
  unregisterDesktopSelection,
} from './desktop-selection';

function desktopEditorFontSize(): number {
  const local = nativeAppearance.desktop?.()?.preferences().editorFontSize;
  if (typeof local === 'number') return local;
  const dev = deviceAppearance();
  if (dev && typeof dev.editorFontSize === 'number' && Number.isFinite(dev.editorFontSize) && dev.editorFontSize > 0) {
    return dev.editorFontSize;
  }
  const codePct = nativeAppearance.current()?.codeFontSize;
  if (typeof codePct === 'number' && Number.isFinite(codePct) && codePct > 0) {
    return Math.max(9, Math.min(32, Math.round((13 * codePct) / 100)));
  }
  return 13;
}

function desktopDiffFontSize(): number {
  const codePct = nativeAppearance.current()?.codeFontSize ?? deviceAppearance()?.codeFontSize;
  if (typeof codePct === 'number' && Number.isFinite(codePct) && codePct > 0) {
    return Math.max(9, Math.min(32, Math.round((12 * codePct) / 100)));
  }
  const dev = deviceAppearance();
  if (dev && typeof dev.editorFontSize === 'number' && Number.isFinite(dev.editorFontSize) && dev.editorFontSize > 0) {
    return dev.editorFontSize;
  }
  return 12;
}

function preferredDiffLayout(isNew = false): 'unified' | 'split' {
  return nativeDiffLayout(nativeAppearance.current()?.diffLayoutPreference, windowSize().width, isNew);
}

function basename(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function guessLanguage(filePath: string): string | undefined {
  const name = basename(filePath);
  if (!name) return undefined;
  return getLanguageFromExtension(name) ?? undefined;
}

function desktopConnKey(): string {
  const conn = app.connection();
  return conn ? `${conn.id}:${conn.url}:${conn.authorizationID ?? ''}` : 'none';
}

function WorkbenchIconButton(props: {
  testID?: string;
  accessibilityLabel: string;
  size?: number;
  radius?: number;
  selected?: boolean;
  glass?: boolean;
  disabled?: boolean;
  opacity?: number;
  backgroundColor?: string;
  activeBackground?: string;
  onPress: () => void;
  children?: JSX.Element;
}) {
  const p = () => desktopPalette();
  const dim = () => props.size ?? 24;
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      style={{
        width: dim(),
        height: dim(),
        borderRadius: props.radius ?? 6,
        backgroundColor: props.selected ? p().selection : (props.backgroundColor ?? 'transparent'),
        alignItems: 'center',
        justifyContent: 'center',
        ...(props.opacity !== undefined ? { opacity: props.opacity } : {}),
        ...desktopSpringTransition(),
      }}
      hoverStyle={desktopIconSpringHoverStyle(props.selected ? p().selection : props.glass ? desktopGlassHoverFill() : p().hover)}
      activeStyle={props.activeBackground ? { backgroundColor: props.activeBackground, ...DESKTOP_ICON_SPRING_ACTIVE_STYLE } : DESKTOP_ICON_SPRING_ACTIVE_STYLE}
      onPress={props.onPress}
    >
      {props.children}
    </Button>
  );
}

function DesktopMediaPreview(props: {
  video: boolean;
  src: string;
  name: string;
  canOpenLocally: boolean;
  revealLabel: string;
  onOpen: () => void;
  onReveal: () => void;
  onCopy: () => void;
  onError: () => void;
}) {
  const p = () => desktopPalette();
  const expanded = signal(false);
  const paused = signal(false);
  const duration = signal(0);
  const position = signal(0);
  const dragging = signal<number | null>(null);
  const time = () => dragging() ?? position();
  const timeWidth = () => duration() >= 3600 ? 54 : 36;
  const frameStyle = (): import('nsh').ViewStyle => {
    if (props.video) return expanded() ? { flex: 1 } : { width: '100%', aspectRatio: 16 / 9, flexShrink: 1 };
    return expanded() ? { height: 104 } : { position: 'absolute', width: 1, height: 1, opacity: 0 };
  };
  let player: import('nsh').VideoRef | null = null;
  let trackWidth = 0;
  const target = (x: number) => Math.min(1, Math.max(0, x / trackWidth)) * duration();
  const togglePlayback = () => {
    if (paused() && duration() > 0 && position() >= duration()) {
      player?.seek(0);
      position.set(0);
    }
    paused.set(!paused());
  };
  return (
    <View style={{
      width: '100%', maxHeight: '100%', gap: 6,
      ...(props.video && expanded() ? { flex: 1 } : { maxWidth: props.video ? 420 : expanded() ? 520 : 360 }),
    }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 6, gap: 2 }}>
        <Icon name={props.video ? 'file-video' : 'file-music'} size={15} color={p().mutedForeground} />
        <Text style={{ flex: 1, marginLeft: 5, color: p().foreground, fontSize: 13, fontWeight: '500', numberOfLines: 1, textOverflow: 'ellipsis' }}>
          {props.name}
        </Text>
        <If when={props.canOpenLocally}>
          <WorkbenchIconButton accessibilityLabel={t('filesView.binary.openSystemApp')} onPress={props.onOpen}>
            <Icon name="external-link" size={14} color={p().mutedForeground} />
          </WorkbenchIconButton>
          <WorkbenchIconButton accessibilityLabel={props.revealLabel} onPress={props.onReveal}>
            <Icon name="folder-open" size={14} color={p().mutedForeground} />
          </WorkbenchIconButton>
        </If>
        <WorkbenchIconButton testID="desktop-file-copy-path" accessibilityLabel={t('sidebarFilesTree.menu.copyPath')} onPress={props.onCopy}>
          <Icon name="file-copy" size={14} color={p().mutedForeground} />
        </WorkbenchIconButton>
        <WorkbenchIconButton testID={props.video ? 'desktop-video-expand' : 'desktop-audio-expand'} accessibilityLabel={t(expanded() ? 'inlineComment.actions.showLess' : 'inlineComment.actions.showMore')} onPress={() => expanded.set(!expanded())}>
          <Icon name={expanded() ? 'arrow-up-s' : 'arrow-down-s'} size={16} color={p().mutedForeground} />
        </WorkbenchIconButton>
      </View>
      <View style={{ ...frameStyle(), borderRadius: 14, overflow: 'hidden', backgroundColor: p().elevated }}>
        <Video
          testID="desktop-file-media-preview"
          ref={node => { player = node; }}
          src={props.src}
          controls={expanded()}
          paused={paused()}
          style={{ flex: 1, width: '100%', objectFit: 'contain' }}
          onLoad={e => { if (Number.isFinite(e.duration)) duration.set(e.duration); }}
          onProgress={e => {
            if (Number.isFinite(e.duration) && e.duration > 0) duration.set(e.duration);
            if (Number.isFinite(e.currentTime)) position.set(e.currentTime);
          }}
          onEnd={() => { position.set(duration()); paused.set(true); }}
          onError={props.onError}
        />
      </View>
      <If when={!expanded()}>
        <View style={{ height: 44, borderRadius: 22, backgroundColor: p().elevated, flexDirection: 'row', alignItems: 'center', paddingLeft: 7, paddingRight: 14, gap: 7 }}>
          <WorkbenchIconButton testID={props.video ? 'desktop-video-toggle' : 'desktop-audio-toggle'} size={30} radius={15} accessibilityLabel={t(paused() ? 'chat.ttsPlayer.play' : 'chat.ttsPlayer.pause')} onPress={togglePlayback}>
            <Icon name={paused() ? 'play' : 'pause'} size={18} color={p().foreground} />
          </WorkbenchIconButton>
          <Text style={{ width: timeWidth(), fontSize: 11, fontVariant: ['tabular-nums'], color: p().foreground, textAlign: 'center' }}>{nativeImagePreviewFormatTime(time())}</Text>
          <View
            testID={props.video ? 'desktop-video-track' : 'desktop-audio-track'}
            accessibilityLabel={t('chat.ttsPlayer.progress')}
            style={{ flex: 1, height: 32, justifyContent: 'center' }}
            onLayout={e => { trackWidth = e.bounds.size.width; }}
            onStartShouldSetResponder={() => duration() > 0 && trackWidth > 0}
            onResponderGrant={e => { dragging.set(target(e.locationX)); return true; }}
            onResponderMove={e => dragging.set(target(e.locationX))}
            onResponderTerminate={() => dragging.set(null)}
            onResponderRelease={e => {
              const seconds = target(e.locationX);
              player?.seek(seconds);
              position.set(seconds);
              dragging.set(null);
            }}
          >
            <View style={{ height: 4, borderRadius: 2, backgroundColor: p().selection, pointerEvents: 'none' }}>
              <View style={{ height: 4, borderRadius: 2, backgroundColor: p().foreground, width: `${duration() > 0 ? Math.min(1, Math.max(0, time() / duration())) * 100 : 0}%` }}>
                <View style={{ position: 'absolute', right: -4, top: -2, width: 8, height: 8, borderRadius: 4, backgroundColor: p().foreground }} />
              </View>
            </View>
          </View>
          <Text style={{ width: timeWidth(), fontSize: 11, fontVariant: ['tabular-nums'], color: p().mutedForeground, textAlign: 'center' }}>{nativeImagePreviewFormatTime(duration())}</Text>
        </View>
      </If>
    </View>
  );
}

function WorkbenchCenterState(props: { text?: string; spinner?: boolean; padding?: number; fontSize?: number }) {
  const p = () => desktopPalette();
  return (
    <View
      style={{
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        ...(props.padding !== undefined ? { padding: props.padding } : {}),
      }}
    >
      <If when={props.spinner === true}>
        <DesktopSpinner name="loader-4" size={16} color={p().mutedForeground} spinning />
      </If>
      <If when={!!props.text}>
        <Text style={{ fontSize: props.fontSize ?? 13, color: p().mutedForeground }}>{props.text}</Text>
      </If>
    </View>
  );
}

function DiffStatBadges(props: { insertions: number; deletions: number }) {
  return (
    <If when={props.insertions > 0 || props.deletions > 0}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 }}>
        <If when={props.insertions > 0}>
          <Text style={{ fontSize: 11, color: String(token('success')) }}>+{props.insertions}</Text>
        </If>
        <If when={props.deletions > 0}>
          <Text style={{ fontSize: 11, color: String(token('destructive')) }}>-{props.deletions}</Text>
        </If>
      </View>
    </If>
  );
}

function desktopRemoteTargetKey(remote?: RemoteRuntimeTarget): string {
  return remote
    ? `${remote.hubId}:${remote.hostId}:${remote.instanceId}:${remote.scopeGeneration ?? ''}`
    : '';
}

const DESKTOP_GIT_LOCAL_POLL_MS = 5_000;
const DESKTOP_GIT_REMOTE_POLL_MS = 10_000;

function desktopGitPollIntervalMs(remote?: RemoteRuntimeTarget): number {
  if (remote) return DESKTOP_GIT_REMOTE_POLL_MS;
  return isDesktopLocalMachineConnection(app.connection(), remote)
    ? DESKTOP_GIT_LOCAL_POLL_MS
    : DESKTOP_GIT_REMOTE_POLL_MS;
}

function DesktopSingleRepoGitChanges(props: {
  directory: string;
  remote?: RemoteRuntimeTarget;
  visible?: () => boolean;
  onSubRepositories?: (directory: string, subRepositories: readonly string[]) => void;
}) {
  const { desktopBumpGitStatus, desktopOpenFileDiff, desktopState } = useDesktopWindowActions();
  const alive = createActive(undefined, false);
  const isVisible = () => (props.visible ? props.visible() : true);
  const desktopWindow = useDesktopWindowState();
  const isForegroundFocused = () =>
    alive() && isVisible() && desktopWindow.windowFocused() && lifecycle() === 'active';
  const owner = createChangesOwner(
    { kind: 'workspace', directory: props.directory, ...(props.remote ? { remote: props.remote } : {}) },
    alive,
  );
  if (props.onSubRepositories) {
    effect(() => {
      const subs = owner.state().subRepositories;
      if (subs.length > 0) untracked(() => props.onSubRepositories?.(props.directory, subs));
    });
  }

  // Track external gitStatusRevision bumps vs. self-initiated bumps so we never
  // double-refetch our own reader, and defer hidden refreshes until visible again.
  let lastSeenGitRev = untracked(desktopState.gitStatusRevision);
  let lastSeenRevalidateRev = untracked(desktopState.gitRevalidateRevision);
  let wasVisible = untracked(isVisible);
  let pendingExternalRefresh = false;
  let pendingSilentRevalidate = false;
  const externalRefreshRev = signal(0);

  const bumpSiblingGitStatus = () => {
    desktopBumpGitStatus();
    lastSeenGitRev = untracked(desktopState.gitStatusRevision);
  };

  const revalidateSilently = () => {
    const reader = owner.reader;
    if (!reader.current() || reader.state().loading) return;
    void reader.refresh({ silent: true }).then(changed => {
      if (changed && untracked(alive)) {
        bumpSiblingGitStatus();
      }
    });
  };

  effect(() => {
    const rev = desktopState.gitStatusRevision();
    const visibleNow = isVisible();
    const revealed = !wasVisible && visibleNow;
    wasVisible = visibleNow;
    if (rev !== lastSeenGitRev) {
      lastSeenGitRev = rev;
      pendingExternalRefresh = true;
    }
    if (!visibleNow) return;
    if (pendingExternalRefresh) {
      pendingExternalRefresh = false;
      pendingSilentRevalidate = false;
      untracked(() => externalRefreshRev.set(externalRefreshRev() + 1));
      return;
    }
    if (revealed || pendingSilentRevalidate) {
      pendingSilentRevalidate = false;
      untracked(revalidateSilently);
    }
  });

  effect(() => {
    const rev = desktopState.gitRevalidateRevision();
    if (rev === lastSeenRevalidateRev) return;
    lastSeenRevalidateRev = rev;
    if (untracked(isVisible)) {
      untracked(revalidateSilently);
    } else {
      pendingSilentRevalidate = true;
    }
  });

  createRuntimeEvent(
    {
      key: 'global',
      remote: props.remote,
      debounceMs: 200,
      active: alive,
      match: event => matchGitRelevantRuntimeEvent(event, [props.directory], props.directory).matched,
      onConnected: () => {
        if (untracked(isVisible)) revalidateSilently();
        else pendingSilentRevalidate = true;
      },
    },
    () => {
      if (untracked(isVisible)) revalidateSilently();
      else pendingSilentRevalidate = true;
    },
  );

  // Lightweight conditional (?since=<rev>) background check while visibly focused
  // so external commits (e.g. side-by-side or integrated terminal) refresh reliably.
  createInterval(
    revalidateSilently,
    () => (isForegroundFocused() ? desktopGitPollIntervalMs(props.remote) : false),
    { active: isForegroundFocused },
  );

  return (
    <View style={{ flex: 1 }}>
      {/* The panel captures its reader, so a replaced reader needs a fresh panel. */}
      <Each of={[owner.reader]} key={reader => reader}>
        {current => {
          const reader = untracked(current);
          // A cached status from the composer is display-only; writes here need this reader's own read.
          untracked(() => {
            if (reader.current() && !reader.state().loading && !reader.state().snapshot) void reader.refresh();
          });
          return (
            <NativeWorkspaceChanges
              owner={owner}
              active={isVisible()}
              compact
              bottomInset={12}
              refreshRevision={externalRefreshRev}
              onMutationComplete={bumpSiblingGitStatus}
              onSelectFile={(filePath, staged) => {
                desktopOpenFileDiff(props.directory, filePath, staged, props.remote);
              }}
            />
          );
        }}
      </Each>
    </View>
  );
}

function DesktopMultiRepoGitChanges(props: {
  directory: string;
  directories: readonly string[];
  remote?: RemoteRuntimeTarget;
  visible?: () => boolean;
  onSubRepositories?: (directory: string, subRepositories: readonly string[]) => void;
}) {
  const { desktopBumpGitStatus, desktopOpenFileDiff, desktopState } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const alive = createActive(undefined, false);
  const isVisible = () => (props.visible ? props.visible() : true);
  const desktopWindow = useDesktopWindowState();
  const isForegroundFocused = () =>
    alive() && isVisible() && desktopWindow.windowFocused() && lifecycle() === 'active';
  const directories = props.directories;
  const labels = buildWorkspaceRepoLabels(directories);
  const owners = new Map(
    directories.map(dir => [
      dir,
      createChangesOwner(
        { kind: 'workspace', directory: dir, ...(props.remote ? { remote: props.remote } : {}) },
        alive,
      ),
    ]),
  );
  if (props.onSubRepositories) {
    effect(() => {
      for (const [dir, owner] of owners) {
        const subs = owner.state().subRepositories;
        if (subs.length > 0) untracked(() => props.onSubRepositories?.(dir, subs));
      }
    });
  }

  let lastSeenGitRev = untracked(desktopState.gitStatusRevision);
  let lastSeenRevalidateRev = untracked(desktopState.gitRevalidateRevision);
  let wasVisible = untracked(isVisible);
  let pendingExternalRefresh = false;
  let pendingSilentRevalidate = false;

  const bumpSiblingGitStatus = () => {
    desktopBumpGitStatus();
    lastSeenGitRev = untracked(desktopState.gitStatusRevision);
  };

  const refreshAllOwners = () => {
    for (const owner of owners.values()) {
      const reader = owner.reader;
      if (reader.current()) void reader.refresh();
    }
  };

  const revalidateSilently = (targetDirs: readonly string[] = directories) => {
    for (const dir of targetDirs) {
      const owner = owners.get(dir);
      const reader = owner?.reader;
      if (!reader || !reader.current() || reader.state().loading) continue;
      void reader.refresh({ silent: true }).then(changed => {
        if (changed && untracked(alive)) {
          bumpSiblingGitStatus();
        }
      });
    }
  };

  effect(() => {
    const rev = desktopState.gitStatusRevision();
    const visibleNow = isVisible();
    const revealed = !wasVisible && visibleNow;
    wasVisible = visibleNow;
    if (rev !== lastSeenGitRev) {
      lastSeenGitRev = rev;
      pendingExternalRefresh = true;
    }
    if (!visibleNow) return;
    if (pendingExternalRefresh) {
      pendingExternalRefresh = false;
      pendingSilentRevalidate = false;
      untracked(refreshAllOwners);
      return;
    }
    if (revealed || pendingSilentRevalidate) {
      pendingSilentRevalidate = false;
      untracked(() => revalidateSilently());
    }
  });

  effect(() => {
    const rev = desktopState.gitRevalidateRevision();
    if (rev === lastSeenRevalidateRev) return;
    lastSeenRevalidateRev = rev;
    if (untracked(isVisible)) {
      untracked(() => revalidateSilently());
    } else {
      pendingSilentRevalidate = true;
    }
  });

  const pendingEventDirs = new Set<string>();
  createRuntimeEvent(
    {
      key: 'global',
      remote: props.remote,
      debounceMs: 200,
      active: alive,
      match: event => {
        const res = matchGitRelevantRuntimeEvent(event, directories, props.directory);
        if (res.matched) {
          for (const d of res.targetDirectories) pendingEventDirs.add(d);
        }
        return res.matched;
      },
      onConnected: () => {
        pendingEventDirs.clear();
        if (untracked(isVisible)) revalidateSilently();
        else pendingSilentRevalidate = true;
      },
    },
    () => {
      const targets = pendingEventDirs.size > 0 ? [...pendingEventDirs] : directories;
      pendingEventDirs.clear();
      if (untracked(isVisible)) revalidateSilently(targets);
      else pendingSilentRevalidate = true;
    },
  );

  createInterval(
    () => revalidateSilently(),
    () => (isForegroundFocused() ? desktopGitPollIntervalMs(props.remote) : false),
    { active: isForegroundFocused },
  );

  const accordion = signal<MultiRepoAccordionState>(
    createInitialMultiRepoAccordionState(directories, props.directory),
  );
  const everExpanded = createKeySet<string>([...untracked(accordion).expanded]);
  effect(() => {
    for (const dir of accordion().expanded) {
      if (!untracked(() => everExpanded.has(dir))) everExpanded.add(dir);
    }
  });

  const statusByDir = computed(() => {
    const map = new Map<string, MultiRepoStatusSummary>();
    for (const [dir, owner] of owners) {
      const st = owner.state();
      const snap = st.snapshot;
      const isGit = st.gitRepository !== false;
      const loaded = !st.loading && (snap !== null || !isGit || Boolean(st.error));
      const hasChanges = Boolean(snap && !snap.isClean && snap.files.length > 0);
      map.set(dir, { loaded, hasChanges, isGitRepository: isGit });
    }
    return map;
  });

  effect(() => {
    const currentAccordion = accordion();
    if (currentAccordion.userTouched) return;
    const next = reconcileInitialMultiRepoExpansion(currentAccordion, directories, statusByDir());
    if (next !== currentAccordion) {
      untracked(() => accordion.set(next));
    }
  });

  const layouts = computed(() =>
    computeMultiRepoSectionLayouts(directories, accordion(), statusByDir()),
  );

  const toggleRepo = (dir: string) => {
    desktopConfigureDisclosureLayout(180);
    accordion.set(toggleMultiRepoSection(untracked(accordion), directories, dir, untracked(statusByDir)));
  };

  const focusRepo = (dir: string) => {
    const prev = untracked(accordion);
    const next = focusMultiRepoSection(prev, dir);
    if (next !== prev) {
      desktopConfigureDisclosureLayout(160);
      accordion.set(next);
    }
  };

  return (
    <View testID="desktop-git-multi-repo" style={{ flex: 1, flexDirection: 'column', overflow: 'hidden' }}>
      <Each of={directories} key={d => d}>
        {dirAccessor => {
          const dir = untracked(dirAccessor);
          const idx = directories.indexOf(dir);
          const owner = owners.get(dir)!;
          const label = labels.get(dir) ?? dir;
          const layout = () =>
            layouts().get(dir) ?? {
              expanded: false,
              fillsRemainingSpace: false,
              flexWeight: 0,
              compactEmpty: false,
              commitCollapsed: false,
            };
          const st = () => owner.state();
          const snap = () => st().snapshot;
          const isGitRepo = () => st().gitRepository !== false;
          const hasError = () => Boolean(st().error);
          const fileCount = () => (snap() && !snap()!.isClean ? snap()!.files.length : 0);
          const branch = () => snap()?.current || '';
          const ahead = () => snap()?.ahead ?? 0;
          const behind = () => snap()?.behind ?? 0;

          return (
            <View
              testID={`git-repo-section-${dir}`}
              style={
                layout().fillsRemainingSpace
                  ? { flex: layout().flexWeight || 1, minHeight: 0, flexDirection: 'column', overflow: 'hidden' }
                  : { flexShrink: 0, flexDirection: 'column', overflow: 'hidden' }
              }
            >
              <Button
                testID={`git-repo-header-${dir}`}
                accessibilityLabel={t(
                  layout().expanded ? 'gitView.changes.collapseDirectoryAria' : 'gitView.changes.expandDirectoryAria',
                  { path: label },
                )}
                accessibilityState={{ expanded: layout().expanded }}
                style={{
                  height: 30,
                  flexShrink: 0,
                  paddingHorizontal: 8,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 5,
                  backgroundColor: layout().expanded
                    ? desktopColorWithAlpha(p().foreground, p().dark ? 0.04 : 0.03)
                    : 'transparent',
                  ...(idx > 0
                    ? { borderTopWidth: 0.5, borderTopColor: desktopGlassDividerColor() }
                    : {}),
                  ...(layout().expanded || idx === directories.length - 1
                    ? { borderBottomWidth: 0.5, borderBottomColor: desktopGlassDividerColor() }
                    : {}),
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                activeStyle={{ backgroundColor: desktopGlassActiveFill() }}
                onPress={() => toggleRepo(dir)}
              >
                <Icon
                  name={layout().expanded ? 'arrow-down-s' : 'arrow-right-s'}
                  size={13}
                  color={p().mutedForeground}
                />
                <Icon
                  name="git-repository"
                  size={13}
                  color={layout().expanded ? p().foreground : p().mutedForeground}
                />
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: '600',
                    color: p().foreground,
                    flexShrink: 1,
                    minWidth: 0,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                >
                  {label}
                </Text>
                <If when={!!branch()}>
                  <Text
                    testID={`git-repo-branch-${dir}`}
                    style={{
                      fontSize: 11,
                      color: desktopColorWithAlpha(p().mutedForeground, 0.8),
                      flexShrink: 2,
                      minWidth: 0,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {branch()}
                  </Text>
                </If>
                <View style={{ flex: 1, minWidth: 4 }} />
                <If when={!layout().expanded && (ahead() > 0 || behind() > 0)}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3, flexShrink: 0 }}>
                    <If when={ahead() > 0}>
                      <Text style={{ fontSize: 10.5, fontFamily: 'monospace', color: p().mutedForeground, fontVariant: ['tabular-nums'] }}>
                        {`↑${ahead()}`}
                      </Text>
                    </If>
                    <If when={behind() > 0}>
                      <Text style={{ fontSize: 10.5, fontFamily: 'monospace', color: p().mutedForeground, fontVariant: ['tabular-nums'] }}>
                        {`↓${behind()}`}
                      </Text>
                    </If>
                  </View>
                </If>
                <If when={hasError()}>
                  <Icon name="error-warning" size={13} color={p().error} />
                </If>
                <If when={!hasError() && !isGitRepo()}>
                  <Text
                    testID={`git-repo-count-${dir}`}
                    style={{
                      fontSize: 11,
                      fontFamily: 'monospace',
                      color: desktopColorWithAlpha(p().mutedForeground, 0.55),
                    }}
                  >
                    —
                  </Text>
                </If>
                <If when={!hasError() && isGitRepo() && fileCount() > 0}>
                  <View
                    testID={`git-repo-count-${dir}`}
                    style={{
                      height: 18,
                      minWidth: 18,
                      paddingHorizontal: 5,
                      borderRadius: 999,
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor: desktopGlassInsetFill(),
                      flexShrink: 0,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 10.5,
                        fontWeight: '600',
                        fontFamily: 'monospace',
                        color: p().foreground,
                        fontVariant: ['tabular-nums'],
                      }}
                    >
                      {fileCount()}
                    </Text>
                  </View>
                </If>
                <If when={!hasError() && isGitRepo() && fileCount() === 0}>
                  <Text
                    testID={`git-repo-count-${dir}`}
                    style={{
                      fontSize: 11,
                      fontFamily: 'monospace',
                      color: desktopColorWithAlpha(p().mutedForeground, 0.6),
                      fontVariant: ['tabular-nums'],
                    }}
                  >
                    0
                  </Text>
                </If>
              </Button>
              <If when={everExpanded.has(dir)}>
                <View
                  testID={`git-repo-body-${dir}`}
                  style={{
                    display: layout().expanded ? 'flex' : 'none',
                    ...(layout().fillsRemainingSpace ? { flex: 1, minHeight: 0 } : { flexShrink: 0 }),
                    overflow: 'hidden',
                  }}
                >
                  <Each of={[owner.reader]} key={reader => reader}>
                    {current => {
                      const reader = untracked(current);
                      untracked(() => {
                        if (reader.current() && !reader.state().loading && !reader.state().snapshot) {
                          void reader.refresh();
                        }
                      });
                      return (
                        <NativeWorkspaceChanges
                          owner={owner}
                          active={isVisible() && layout().expanded}
                          compact
                          bottomInset={12}
                          commitCollapsed={layout().commitCollapsed}
                          onExpandCommit={() => focusRepo(dir)}
                          hideCleanIllustration={layout().compactEmpty}
                          onMutationComplete={bumpSiblingGitStatus}
                          onSelectFile={(filePath, staged) => {
                            desktopOpenFileDiff(dir, filePath, staged, props.remote);
                          }}
                        />
                      );
                    }}
                  </Each>
                </View>
              </If>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

export function DesktopGitDirectoryChanges(props: {
  directory: string;
  workspaceDirectories?: readonly string[];
  remote?: RemoteRuntimeTarget;
  visible?: () => boolean;
}) {
  const baseDirectories = workspaceChangesDirectories(props.directory, props.workspaceDirectories);
  const baseSet = new Set(baseDirectories);
  const discovered = signal<ReadonlyMap<string, readonly string[]>>(new Map());
  const directories = computed(() => {
    const subs = discovered();
    return subs.size > 0 ? expandDiscoveredSubRepositories(baseDirectories, subs) : baseDirectories;
  });
  const onSubRepositories = (dir: string, subs: readonly string[]) => {
    if (!subs.length || !baseSet.has(dir)) return;
    const prev = untracked(discovered);
    const existing = prev.get(dir);
    if (existing && existing.length === subs.length && existing.every((v, i) => v === subs[i])) return;
    const next = new Map(prev);
    next.set(dir, [...subs]);
    discovered.set(next);
  };
  return (
    <Each of={[directories()]} key={dirs => JSON.stringify(dirs)}>
      {dirsAccessor => {
        const dirs = untracked(dirsAccessor);
        if (dirs.length > 1 || untracked(discovered).size > 0) {
          return (
            <DesktopMultiRepoGitChanges
              directory={props.directory}
              directories={dirs}
              remote={props.remote}
              visible={props.visible}
              onSubRepositories={onSubRepositories}
            />
          );
        }
        return (
          <DesktopSingleRepoGitChanges
            directory={dirs[0] ?? props.directory}
            remote={props.remote}
            visible={props.visible}
            onSubRepositories={onSubRepositories}
          />
        );
      }}
    </Each>
  );
}

function DesktopGitSidebarPane(props: {
  directory: string;
  workspaceDirectories: readonly string[];
  remote?: RemoteRuntimeTarget;
  visible: () => boolean;
}) {
  const directories = computed(() => {
    const primary = props.directory || props.workspaceDirectories[0] || '';
    if (!primary) return [];
    return workspaceChangesDirectories(primary, props.workspaceDirectories);
  });
  const scopeKey = () =>
    JSON.stringify([desktopConnKey(), desktopRemoteTargetKey(props.remote), directories()]);
  return (
    <View testID="desktop-git-sidebar" style={{ flex: 1, flexDirection: 'column' }}>
      <If
        when={directories().length > 0}
        else={() => <WorkbenchCenterState text={t('diffView.state.selectSessionDirectory')} padding={16} fontSize={12} />}
      >
        <Each of={directories().length > 0 ? [scopeKey()] : []} key={k => k}>
          {() => (
            <DesktopGitDirectoryChanges
              directory={props.directory || directories()[0]!}
              workspaceDirectories={directories()}
              remote={props.remote}
              visible={props.visible}
            />
          )}
        </Each>
      </If>
    </View>
  );
}

const codeDefinitionCache = createCodeDefinitionCache();

function DesktopFileTabContent(props: { tab: Extract<DesktopContextTab, { kind: 'file' }>; active: () => boolean }) {
  const {
    owner,
    runInWindow,
    desktopBumpGitStatus,
    desktopCanNavigateCodeBack,
    desktopHasOpenModal,
    desktopCanNavigateCodeForward,
    desktopNavigateCodeBack,
    desktopNavigateCodeForward,
    desktopOpenBrowserTab,
    desktopOpenFileAtLocation,
    desktopOpenSettings,
    desktopShowToast,
    desktopState,
  } = useDesktopWindowActions();
  const p = () => desktopPalette();
  // Renew the lane in place so reconnecting cannot discard an unsaved editor buffer.
  const lane = createScopeLane({ requireLifecycleActive: false, get remote() { return props.tab.remote; } });
  const previewKind = computed(() => classifyDesktopFilePreviewKind(props.tab.path));
  const isMedia = computed(() => previewKind() === 'audio' || previewKind() === 'video');
  const isNativeResource = computed(() => previewKind() === 'image' || isMedia());
  const isKnownSystemOpen = computed(() => previewKind() === 'system-open');
  const canOpenLocally = computed(() =>
    isDesktopLocalMachineConnection(app.connection(), props.tab.remote ?? desktopState.activeChat()?.remote),
  );
  const [st, setSt] = createStore<{
    content: string;
    original: string;
    previewMarkdown: boolean;
    downloading: boolean;
    pluginPhase: DesktopGuiPluginPhase | 'idle';
    pluginViewMode: 'preview' | 'source';
    resourceLoading: boolean;
    resourceError: boolean;
    resourceContent: ResourceContent | null;
  }>({
    content: '',
    original: '',
    previewMarkdown: false,
    downloading: false,
    pluginPhase: 'idle',
    pluginViewMode: 'preview',
    resourceLoading: false,
    resourceError: false,
    resourceContent: null,
  });
  const alive = createActive(undefined, false);

  let heldResourceLease: string | undefined;
  let pendingRead: string | undefined;
  let resourceLoadRevision = 0;
  function releaseResourceLease(lease: string | undefined) {
    if (!lease) return;
    void native('resources.close', { lease })
      .catch(() => {})
      .then(() => native('resources.release', { lease }))
      .catch(() => {});
  }
  function clearResourcePreview() {
    resourceLoadRevision += 1;
    if (pendingRead) void native('resources.cancel', { requestId: pendingRead }).catch(() => {});
    pendingRead = undefined;
    if (heldResourceLease) {
      releaseResourceLease(heldResourceLease);
      heldResourceLease = undefined;
    }
    setSt({ resourceContent: null, resourceLoading: false, resourceError: false });
  }
  async function loadResourcePreview() {
    const filePath = props.tab.path;
    const activeLane = lane.lane();
    if (!filePath || !activeLane?.scope || !activeLane.current()) {
      setSt({ resourceLoading: false, resourceError: true });
      return;
    }
    const rev = ++resourceLoadRevision;
    const requestId = generateId();
    pendingRead = requestId;
    setSt({ resourceLoading: true, resourceError: false });
    try {
      const remote = props.tab.remote ? { target: props.tab.remote, directory: props.tab.directory } : undefined;
      const read = bindResourceRead(activeLane.scope, isMedia() ? (name, body) => native(name, body, { timeout: 0 }) : native, remote);
      const content = (await read(filePath, requestId)) as ResourceContent;
      if (rev !== resourceLoadRevision || !activeLane.current()) {
        releaseResourceLease(content?.lease);
        return;
      }
      if (isMedia() ? !content?.mediaUrl : !content?.thumbnail) {
        releaseResourceLease(content?.lease);
        setSt({ resourceLoading: false, resourceError: true });
        return;
      }
      const prev = heldResourceLease;
      heldResourceLease = content.lease;
      setSt({ resourceContent: content, resourceLoading: false, resourceError: false });
      if (prev && prev !== content.lease) releaseResourceLease(prev);
    } catch {
      if (rev === resourceLoadRevision) {
        setSt({ resourceLoading: false, resourceError: true });
      }
    } finally {
      if (pendingRead === requestId) pendingRead = undefined;
    }
  }
  cleanup(clearResourcePreview);

  const whitelistHost = computed(() => {
    const scope = lane.lane()?.scope;
    return scope ? desktopGuiScope(scope, props.tab.remote).hostID : null;
  });
  effect(() => {
    const hid = whitelistHost();
    if (hid && !props.tab.remote) void primeGuiFileWhitelist(hid);
  });
  const isWhitelistedGuiFile = computed(() => {
    const hid = whitelistHost();
    return !!hid && !!props.tab.path && guiFileWhitelisted(hid, props.tab.path);
  });
  const isMarkdownPath = () => previewKind() === 'inspect' && /\.(md|markdown)$/i.test(props.tab.path);
  // Whitelist-only (aligned with mobile resources.tsx): only files explicitly claimed by
  // preloaded GUI plugins enter the GUI preview lane; unclaimed files go straight to native rendering.
  const canTryGuiPlugin = computed(
    () =>
      previewKind() === 'inspect' &&
      !isMarkdownPath() &&
      isWhitelistedGuiFile() &&
      !!props.tab.directory &&
      !!props.tab.path,
  );
  const showGuiPluginPreview = computed(
    () =>
      canTryGuiPlugin() &&
      st.pluginPhase() !== 'unmatched' &&
      st.pluginPhase() !== 'closed',
  );
  const showingGuiPreview = computed(
    () => showGuiPluginPreview() && st.pluginViewMode() === 'preview' && st.content() === st.original(),
  );

  effect(() => {
    if (!isWhitelistedGuiFile()) return;
    untracked(() => {
      const phase = st.pluginPhase();
      if (phase === 'unmatched' || phase === 'closed') {
        setSt('pluginPhase', 'idle');
      }
    });
  });

  const fileQuery = createQuery<DesktopLoadedFile>({
    lane,
    key: () =>
      props.tab.path && previewKind() === 'inspect' && !showingGuiPreview()
        ? ['desktop-fs-read', props.tab.directory ?? '', props.tab.path, props.tab.remote?.scopeGeneration ?? '']
        : null,
    keepPreviousData: false,
    staleTime: 0,
    queryFn: ({ request }) => loadDesktopFileContent(request, props.tab.path, props.tab.directory),
  });

  const isSystemOpen = computed(
    () =>
      isKnownSystemOpen() ||
      (previewKind() === 'inspect' && fileQuery.isReady() && fileQuery.data()?.kind === 'binary'),
  );

  let lastSyncedBaseline: string | undefined;
  let contentRevision = 0;
  let lastFileResetKey = '';
  const initialSessionId = untracked(() => {
    const chat = desktopState.activeChat();
    return desktopRemoteTargetKey(chat?.remote) === desktopRemoteTargetKey(props.tab.remote) ? chat?.id : undefined;
  });
  effect(() => {
    const path = props.tab.path;
    const directory = props.tab.directory ?? '';
    const resourceMode = isNativeResource();
    const deferMedia = isMedia() && !props.active();
    const activeLane = lane.lane();
    const resetKey = JSON.stringify([
      path,
      directory,
      resourceMode,
      activeLane?.generation ?? 0,
      activeLane?.scope?.hostID ?? '',
      activeLane?.scope?.lease ?? '',
    ]);
    if (resetKey === lastFileResetKey) return;
    lastFileResetKey = deferMedia ? '' : resetKey;
    lastSyncedBaseline = undefined;
    contentRevision += 1;
    untracked(() => {
      setSt({ pluginPhase: 'idle', pluginViewMode: 'preview' });
      clearResourcePreview();
      if (path && resourceMode && !deferMedia) void loadResourcePreview();
    });
  });

  effect(() => {
    if (!fileQuery.isReady()) return;
    const loaded = fileQuery.data();
    if (!loaded || loaded.kind !== 'text' || loaded.content === lastSyncedBaseline) return;
    const isInitial = lastSyncedBaseline === undefined;
    lastSyncedBaseline = loaded.content;
    contentRevision += 1;
    untracked(() => {
      const isClean = untracked(st.content) === untracked(st.original);
      setSt(isInitial || isClean ? { original: loaded.content, content: loaded.content } : { original: loaded.content });
    });
  });

  const saveMutation = createMutation<string, string>({
    lane,
    mutationFn: async (nextContent, { request }) => {
      await run(async () => {
        const writeUrl = props.tab.directory
          ? `/api/fs/write?${query(props.tab.directory)}`
          : '/api/fs/write';
        await request(writeUrl, 'POST', {
          path: props.tab.path,
          content: nextContent,
        });
      });
      return nextContent;
    },
    onSuccess: saved => {
      lastSyncedBaseline = saved;
      fileQuery.setData({ kind: 'text', content: saved });
      setSt('original', saved);
      desktopBumpGitStatus();
    },
  });

  const dirty = computed(() => !isNativeResource() && !isSystemOpen() && st.content() !== st.original());
  const loading = () =>
    isNativeResource()
      ? st.resourceLoading()
      : isKnownSystemOpen()
        ? false
        : fileQuery.isLoading() || (!fileQuery.isReady() && !fileQuery.error());
  const saving = () => saveMutation.isPending();
  const isMarkdown = () => !isNativeResource() && !isSystemOpen() && /\.(md|markdown)$/i.test(props.tab.path);
  const revealLabel = () => t(platform.os === 'windows' ? 'common.revealPath.fileExplorer' : 'common.revealPath.finder');
  const revealFile = () => {
    if (!props.tab.path || !untracked(canOpenLocally)) return;
    void native('desktop.revealInFolder', { path: props.tab.path }).catch(() => {
      desktopShowToast(t('sidebarFilesTree.toast.revealFailed'), 'error');
    });
  };
  const openFileExternally = () => {
    if (!props.tab.path || !untracked(canOpenLocally)) return;
    void native('desktop.openInApp', { path: props.tab.path }).catch(() => {
      desktopShowToast(t('sidebarFilesTree.toast.operationFailed'), 'error');
    });
  };
  const copyFilePath = () => {
    if (!props.tab.path) return;
    void Clipboard.writeText(props.tab.path)
      .then(() => desktopShowToast(t('sidebarFilesTree.toast.pathCopied'), 'success'))
      .catch(() => desktopShowToast(t('sidebarFilesTree.toast.copyFailed'), 'error'));
  };
  const resolveEffectiveRemote = (): RemoteRuntimeTarget | undefined => {
    const tabRemote = props.tab.remote;
    if (!tabRemote) return undefined;
    const liveRemote = untracked(desktopState.activeChat)?.remote;
    if (
      liveRemote &&
      liveRemote.hubId === tabRemote.hubId &&
      liveRemote.hostId === tabRemote.hostId &&
      liveRemote.instanceId === tabRemote.instanceId
    ) {
      return liveRemote;
    }
    return tabRemote;
  };

  const downloadBinaryFile = async () => {
    if (untracked(st.downloading) || !props.tab.path) return;
    const activeLane = lane.lane();
    if (!activeLane?.scope || !activeLane.current()) {
      desktopShowToast(t('filesView.toast.saveFailed'), 'error');
      return;
    }
    setSt('downloading', true);
    try {
      const result = await saveDesktopFileDownload(native, {
        kind: 'hostFile',
        expectedHost: activeLane.scope,
        filePath: props.tab.path,
        directory: props.tab.directory,
        remote: resolveEffectiveRemote(),
        filename: desktopDownloadFilename(props.tab.path),
      });
      if (result === 'saved' && alive()) {
        desktopShowToast(t('filesView.editor.saved'), 'success');
      }
    } catch {
      if (alive()) desktopShowToast(t('filesView.toast.saveFailed'), 'error');
    } finally {
      if (alive()) setSt('downloading', false);
    }
  };

  const saveFile = () => {
    if (!dirty() || saving()) return;
    saveMutation.mutate(untracked(st.content));
  };
  const canDownloadText = () =>
    !loading() &&
    !isNativeResource() &&
    !isSystemOpen() &&
    !fileQuery.error() &&
    fileQuery.isReady() &&
    fileQuery.data()?.kind === 'text';
  const canDownloadResource = () =>
    isNativeResource() && !loading() && !st.resourceError() && !!st.resourceContent()?.lease;
  const canDownloadFile = () => canDownloadText() || canDownloadResource();
  const downloadFile = async () => {
    if (untracked(st.downloading) || !untracked(canDownloadFile)) return;
    const lease = untracked(canDownloadResource) ? untracked(st.resourceContent)?.lease : undefined;
    const target = lease
      ? ({ kind: 'lease', lease } as const)
      : ({ kind: 'text', filePath: props.tab.path, content: untracked(st.content) } as const);
    setSt('downloading', true);
    try {
      const result = await saveDesktopFileDownload(native, target);
      if (result === 'saved') {
        desktopShowToast(t('filesView.editor.saved'), 'success');
      }
    } catch {
      desktopShowToast(t('filesView.toast.saveFailed'), 'error');
    } finally {
      if (alive()) setSt('downloading', false);
    }
  };

  const isVisibleActive = () =>
    props.active() &&
    desktopState.contextPanelOpen() &&
    desktopState.activeMainTab() === 'chat' &&
    !desktopState.settingsOpen() &&
    !desktopState.commandPaletteOpen() &&
    !desktopState.shortcutsHelpOpen() &&
    !desktopState.addProjectDialogOpen() &&
    !desktopState.addConnectionDialogOpen();

  let markdownScrollRef: ScrollRef | null = null;
  const fileSpeechID = () => `file:${props.tab.path}`;
  const fileSpeech = bindGlobalSpeechSurface({
    current: () => isVisibleActive() && isMarkdown(),
    scopeKey: () => `workbench:${props.tab.path}`,
    operation: lane.lane,
    title: () => props.tab.path.split('/').pop() || 'Yuri',
    subtitle: () => 'Yuri',
    onError: key => {
      if (key === 'chat.messageBody.tts.notConfigured') {
        desktopShowToast(t(key), 'error', {
          action: {
            label: t('settings.providers.noModel.configure'),
            onPress: () => desktopOpenSettings({ page: 'voice', target: 'voice.voiceProvider' }),
          },
        });
      } else {
        desktopShowToast(t(key), 'error');
      }
    },
  });
  const fileSpeechFollow = createNativeSpeechFollow({
    speech: fileSpeech,
    viewport: () => markdownScrollRef,
    current: () => isVisibleActive() && st.previewMarkdown() && isMarkdown(),
    owns: id => id === fileSpeechID(),
  });
  cleanup(getGlobalSpeech().registerFollowResume(
    () => `workbench:${props.tab.path}`,
    fileSpeechFollow.resume,
    () => isVisibleActive() && st.previewMarkdown() && isMarkdown(),
  ));

  effect(() => {
    if (!isVisibleActive()) return;
    if (!desktopWindowAcceptsKeys()) return;
    const unbind = keymap.bind(
      'mod+s',
      () => {
        if (dirty()) saveFile();
      },
      { when: 'always' },
    );
    cleanup(unbind);
  });

  type EditorCodeSelectionState = {
    text: string;
    startLine: number;
    endLine: number;
    end: EditorPosition;
    anchor: Bounds | ViewRef;
  };
  let editorRef: EditorRef | null = null;
  let editorFocused = false;
  let lastCaretPosition: EditorPosition = { line: 0, column: 0 };
  let appliedNavigationKey = 0;
  let highlightLineTimer: ReturnType<typeof setTimeout> | undefined;
  let definitionHoverTimer: ReturnType<typeof setTimeout> | undefined;
  let definitionHoverSeq = 0;
  let definitionJumpSeq = 0;
  const highlightLine = signal<number | null>(null);
  type DefinitionPickerState = {
    symbol: string;
    from: DesktopCodeNavEntry;
    locations: readonly DesktopCodeDefinitionLocation[];
    anchor: Bounds | ViewRef;
    activeIndex: number;
  };
  const definitionPicker = signal<DefinitionPickerState | null>(null);
  let editorSelectionSeq = 0;
  let editorSelectionClearTimer: ReturnType<typeof setTimeout> | undefined;
  let editorSelectionReleaseTimer: ReturnType<typeof setTimeout> | undefined;
  let editorMenuPressed = false;
  let editorClearedWhilePressed = false;
  const editorSelectionOwner = {};
  const editorSelection = signal<EditorCodeSelectionState | null>(null);
  const { desktopShortcutCaptureActive } = desktopShortcutsForWindow(owner);
  const ownsFind = signal(false);
  const findOpen = signal(false);
  const findQuery = signal('');
  const findTick = signal(0);
  const findResult = signal<EditorSearchResult>({ count: 0 });
  let revealMatch = false;
  const setFindQuery = (value: string) => {
    if (value === untracked(findQuery)) return;
    revealMatch = value.length > 0;
    findQuery.set(value);
  };
  const fileFind = {
    open: findOpen,
    query: findQuery,
    focusTick: findTick,
    setQuery: setFindQuery,
    total: () => findResult().count,
    activeIndex: () => findResult().current ?? -1,
    step: (delta: -1 | 1) => { editorRef?.run(delta > 0 ? 'findNext' : 'findPrevious'); },
    closeFind: (restoreFocus = true) => {
      findOpen.set(false);
      setFindQuery('');
      if (restoreFocus) editorRef?.focus();
    },
  };
  const openFileFind = (query?: string) => {
    dismissEditorSelection(false);
    batch(() => {
      if (query !== undefined) setFindQuery(query);
      findOpen.set(true);
      findTick.set(untracked(findTick) + 1);
    });
  };
  effect(() => {
    if (!isVisibleActive() || !ownsFind() || !desktopWindowAcceptsKeys() || desktopHasOpenModal() || desktopShortcutCaptureActive()) return;
    cleanup(keymap.bind('mod+f', () => openFileFind(untracked(editorSelection)?.text),
      { when: 'always', overFocused: true, scope: owner.windowId === 'main' ? undefined : 'window' }));
  });

  const canSendCodeToChat = () => {
    const active = desktopState.activeChat();
    return !active || active.kind === 'session';
  };
  const canSendCodeToBtw = () => desktopCanOpenBtw();

  const cancelEditorSelectionTimers = () => {
    clearTimeout(editorSelectionClearTimer);
    editorSelectionClearTimer = undefined;
    clearTimeout(editorSelectionReleaseTimer);
    editorSelectionReleaseTimer = undefined;
  };

  const holdEditorMenuPress = () => {
    editorMenuPressed = true;
    editorClearedWhilePressed = false;
    cancelEditorSelectionTimers();
  };

  const releaseEditorMenuPress = () => {
    clearTimeout(editorSelectionReleaseTimer);
    editorSelectionReleaseTimer = setTimeout(() => {
      editorSelectionReleaseTimer = undefined;
      editorMenuPressed = false;
      if (editorClearedWhilePressed) {
        editorClearedWhilePressed = false;
        editorSelection.set(null);
        unregisterDesktopSelection(editorSelectionOwner, owner.windowId);
      }
    }, DESKTOP_SELECTION_MENU_RELEASE_DELAY_MS);
  };

  const dismissEditorSelection = (collapseNative = false) => {
    editorSelectionSeq++;
    editorMenuPressed = false;
    editorClearedWhilePressed = false;
    cancelEditorSelectionTimers();
    const prev = untracked(editorSelection);
    editorSelection.set(null);
    unregisterDesktopSelection(editorSelectionOwner, owner.windowId);
    if (collapseNative && prev && editorRef) {
      try {
        editorRef.setSelections([{ anchor: prev.end, head: prev.end }]);
      } catch {
        // Ignore selection collapse errors when editor is unmounted.
      }
    }
  };

  const dispatchEditorSelection = (toBtw: boolean) => {
    const sel = untracked(editorSelection);
    if (!sel || !isVisibleActive()) return;
    if (toBtw ? !canSendCodeToBtw() : !canSendCodeToChat()) return;
    const quote = formatCodeSelectionQuote({
      path: props.tab.path,
      startLine: sel.startLine,
      endLine: sel.endLine,
      language: guessLanguage(props.tab.path),
      code: sel.text,
    });
    dismissEditorSelection(true);
    if (!quote) return;
    if (toBtw) {
      const active = untracked(desktopState.activeChat);
      if (active?.kind === 'session') {
        runInWindow(() => desktopOpenBtw({ sessionId: active.id, directory: active.directory, quote }));
      }
    } else {
      desktopAddConversationQuote(quote, undefined, { windowId: owner.windowId });
    }
  };

  const handleEditorSelectionChange = (selections: readonly { anchor: EditorPosition; head: EditorPosition }[]) => {
    const primary = selections.at(-1);
    if (primary) {
      lastCaretPosition = { line: primary.head.line, column: primary.head.column };
    }
    const normalized = normalizeEditorSelectionRange(primary);
    if (untracked(findOpen) && !editorFocused) return;
    if (!normalized) {
      editorSelectionSeq++;
      if (!untracked(editorSelection)) return;
      if (editorMenuPressed) {
        editorClearedWhilePressed = true;
        return;
      }
      clearTimeout(editorSelectionClearTimer);
      editorSelectionClearTimer = setTimeout(() => {
        editorSelectionClearTimer = undefined;
        if (!editorMenuPressed) {
          editorSelection.set(null);
          unregisterDesktopSelection(editorSelectionOwner, owner.windowId);
        }
      }, DESKTOP_SELECTION_CLEAR_DELAY_MS);
      return;
    }

    editorClearedWhilePressed = false;
    clearTimeout(editorSelectionClearTimer);
    editorSelectionClearTimer = undefined;
    if (!isVisibleActive() || !editorRef) return;

    const currentRef = editorRef;
    const seq = ++editorSelectionSeq;
    void Promise.all([
      currentRef.selectedText().catch(() => ''),
      currentRef.rangeBounds({ start: normalized.start, end: normalized.end }).catch(() => []),
    ]).then(([selectedText, bounds]) => {
      if (seq !== editorSelectionSeq || editorRef !== currentRef || !untracked(isVisibleActive)) return;
      if (!selectedText.trim()) {
        editorSelection.set(null);
        unregisterDesktopSelection(editorSelectionOwner, owner.windowId);
        return;
      }
      const anchor = anchorBoundsFromEditorRange(bounds) ?? currentRef.node;
      editorSelection.set({
        text: selectedText,
        startLine: normalized.startLine,
        endLine: normalized.endLine,
        end: normalized.end,
        anchor,
      });
      registerDesktopSelection(editorSelectionOwner, {
        canAddToChat: canSendCodeToChat,
        canAddToSideChat: canSendCodeToBtw,
        addToChat: () => dispatchEditorSelection(false),
        addToSideChat: () => dispatchEditorSelection(true),
        dismiss: () => dismissEditorSelection(true),
      }, owner.windowId);
    });
  };

  const handleEditorBlur = () => {
    editorFocused = false;
    if (!untracked(editorSelection)) return;
    if (editorMenuPressed) {
      editorClearedWhilePressed = true;
      return;
    }
    dismissEditorSelection(true);
  };

  const handleEditorPressOutside = (event: { pagePosition: Point }) => {
    const currentRef = editorRef;
    const seqAtPress = editorSelectionSeq;
    if (!currentRef || typeof currentRef.node?.measure !== 'function') {
      dismissEditorSelection(true);
      return;
    }
    void Promise.resolve(currentRef.node.measure())
      .then(rect => {
        if (editorSelectionSeq !== seqAtPress || editorRef !== currentRef) return;
        if (isPointInsideMeasuredRect(event.pagePosition, rect, untracked(desktopState.zoomFactor))) {
          // Clicking inside the editor starts a new caret/drag; hide stale pill without blurring.
          dismissEditorSelection(false);
          return;
        }
        dismissEditorSelection(true);
        try {
          currentRef.blur();
        } catch {
          // Ignore blur errors on unmounted editors.
        }
      })
      .catch(() => {
        if (editorSelectionSeq === seqAtPress) dismissEditorSelection(true);
      });
  };

  const markdownSelection = createDesktopTextSelectionController({
    allowed: () => isVisibleActive() && st.previewMarkdown() && isMarkdown(),
    canAddToChat: canSendCodeToChat,
    canAddToSideChat: canSendCodeToBtw,
    onAddToChat: markdown => {
      desktopAddConversationQuote(markdown, undefined, { windowId: owner.windowId });
    },
    onAddToSideChat: markdown => {
      const active = untracked(desktopState.activeChat);
      if (active?.kind === 'session') {
        runInWindow(() => desktopOpenBtw({ sessionId: active.id, directory: active.directory, quote: markdown }));
      }
    },
  });

  const clearCodeNavigationTimers = () => {
    clearTimeout(definitionHoverTimer);
    definitionHoverTimer = undefined;
    clearTimeout(highlightLineTimer);
    highlightLineTimer = undefined;
  };

  const dismissDefinitionPicker = () => {
    definitionPicker.set(null);
  };

  const currentNavEntry = (): DesktopCodeNavEntry => ({
    directory: props.tab.directory,
    path: props.tab.path,
    line: lastCaretPosition.line,
    column: lastCaretPosition.column,
  });

  const flashTargetLine = (line: number) => {
    highlightLine.set(line);
    clearTimeout(highlightLineTimer);
    highlightLineTimer = setTimeout(() => {
      highlightLineTimer = undefined;
      highlightLine.set(null);
    }, 1200);
  };

  const applyPendingNavigation = () => {
    const navKey = props.tab.navigationKey ?? 0;
    const targetLine = props.tab.targetLine;
    if (!navKey || navKey === appliedNavigationKey || targetLine === undefined) return;
    if (!editorRef || untracked(loading) || untracked(isSystemOpen) || !fileQuery.isReady() || untracked(fileQuery.error)) return;
    appliedNavigationKey = navKey;
    const pos: EditorPosition = {
      line: Math.max(0, targetLine),
      column: Math.max(0, props.tab.targetColumn ?? 0),
    };
    lastCaretPosition = pos;
    const targetRef = editorRef;
    try {
      targetRef.setSelections([{ anchor: pos, head: pos }]);
      targetRef.revealPosition(pos, true);
      targetRef.focus();
      flashTargetLine(pos.line);
    } catch {
      // Ignore editor position errors when unmounted or not yet laid out.
    }
  };

  effect(() => {
    props.tab.navigationKey;
    props.tab.targetLine;
    props.tab.targetColumn;
    const ready =
      isVisibleActive() &&
      !(st.previewMarkdown() && isMarkdown()) &&
      !loading() &&
      !isSystemOpen() &&
      fileQuery.isReady() &&
      !fileQuery.error();
    if (!ready) return;
    untracked(() => applyPendingNavigation());
  });

  const definitionHighlightDecorations = computed<EditorDecoration[]>(() => {
    const line = highlightLine();
    if (line === null) return [];
    const pal = p();
    return [
      {
        range: { start: { line, column: 0 }, end: { line, column: 0 } },
        lineStyle: {
          backgroundColor: desktopColorWithAlpha(pal.primary, pal.dark ? 0.18 : 0.13),
        },
      },
    ];
  });

  const requestDefinition = async (
    position: EditorPosition,
    mode: 'hover' | 'jump',
  ): Promise<DesktopCodeDefinitionResponse | null> => {
    const activeLane = lane.lane();
    if (!activeLane || !activeLane.current() || !props.tab.path) return null;
    const isDirty = untracked(dirty);
    const key = definitionCacheKey({
      connKey: desktopConnKey(),
      directory: props.tab.directory,
      path: props.tab.path,
      contentRevision,
      line: position.line,
      column: position.column,
    });
    const cached = codeDefinitionCache.get(key);
    if (cached && (mode === 'hover' || !cached.lspWarming)) {
      return cached;
    }
    const payload = buildDefinitionRequestPayload({
      directory: props.tab.directory,
      path: props.tab.path,
      line: position.line,
      column: position.column,
      mode,
      dirty: isDirty,
      content: isDirty ? untracked(st.content) : undefined,
    });
    try {
      const raw = await activeLane.request('/api/code/definition', 'POST', payload);
      if (!activeLane.current()) return null;
      const parsed = parseDefinitionResponse(raw);
      if (parsed) codeDefinitionCache.set(key, parsed);
      return parsed;
    } catch {
      return null;
    }
  };

  const jumpToDefinitionLocation = (loc: DesktopCodeDefinitionLocation, from: DesktopCodeNavEntry) => {
    dismissDefinitionPicker();
    try {
      editorRef?.hideDefinitionLink();
    } catch {
      // Ignore unmounted editor errors.
    }
    desktopOpenFileAtLocation({
      directory: props.tab.directory,
      path: loc.path,
      line: loc.range.start.line,
      column: loc.range.start.column,
      ...(props.tab.remote ? { remote: props.tab.remote } : {}),
      from: props.tab.remote ? { ...from, remote: props.tab.remote } : from,
    });
  };

  const handleEditorDefinitionRequest = (req: EditorDefinitionRequest) => {
    if (!isVisibleActive() || !editorRef) return;
    const currentRef = editorRef;

    if (req.trigger === 'hover') {
      const seq = ++definitionHoverSeq;
      clearTimeout(definitionHoverTimer);
      definitionHoverTimer = undefined;

      const runHover = () => {
        void requestDefinition(req.position, 'hover').then(res => {
          if (seq !== definitionHoverSeq || editorRef !== currentRef || !untracked(isVisibleActive)) return;
          if (res && res.locations.length > 0) {
            try {
              currentRef.presentDefinitionLink(req.id, res.originRange ?? req.range);
            } catch {
              // Ignore unmounted editor errors.
            }
          } else {
            try {
              currentRef.hideDefinitionLink();
            } catch {
              // Ignore unmounted editor errors.
            }
          }
        });
      };

      // Cache hits underline immediately; uncached hovers debounce to stay light over Relay.
      const key = definitionCacheKey({
        connKey: desktopConnKey(),
        directory: props.tab.directory,
        path: props.tab.path,
        contentRevision,
        line: req.position.line,
        column: req.position.column,
      });
      if (codeDefinitionCache.get(key)) {
        runHover();
      } else {
        definitionHoverTimer = setTimeout(() => {
          definitionHoverTimer = undefined;
          runHover();
        }, DESKTOP_CODE_NAV_HOVER_DEBOUNCE_MS);
      }
      return;
    }

    // trigger === 'press' (Cmd+Click) or 'key' (F12)
    clearTimeout(definitionHoverTimer);
    definitionHoverTimer = undefined;
    dismissEditorSelection(false);
    dismissDefinitionPicker();

    const seq = ++definitionJumpSeq;
    const from: DesktopCodeNavEntry = {
      directory: props.tab.directory,
      path: props.tab.path,
      line: req.position.line,
      column: req.position.column,
    };

    void requestDefinition(req.position, 'jump').then(async res => {
      if (seq !== definitionJumpSeq || editorRef !== currentRef || !untracked(isVisibleActive)) return;
      if (!res || res.locations.length === 0) return;
      if (res.locations.length === 1) {
        jumpToDefinitionLocation(res.locations[0]!, from);
        return;
      }
      const bounds = await currentRef.rangeBounds(res.originRange ?? req.range).catch(() => []);
      if (seq !== definitionJumpSeq || editorRef !== currentRef || !untracked(isVisibleActive)) return;
      const anchor = anchorBoundsFromEditorRange(bounds) ?? currentRef.node;
      definitionPicker.set({
        symbol: res.symbol,
        from,
        locations: res.locations,
        anchor,
        activeIndex: 0,
      });
    });
  };

  // Keyboard navigation while multi-definition Overlay is open.
  effect(() => {
    if (!isVisibleActive() || !definitionPicker()) return;
    if (!desktopWindowAcceptsKeys()) return;
    const unbinds = [
      keymap.bind(
        'up',
        () => {
          const cur = untracked(definitionPicker);
          if (!cur || cur.locations.length === 0) return;
          const next = (cur.activeIndex - 1 + cur.locations.length) % cur.locations.length;
          definitionPicker.set({ ...cur, activeIndex: next });
        },
        { when: 'always', overFocused: true },
      ),
      keymap.bind(
        'down',
        () => {
          const cur = untracked(definitionPicker);
          if (!cur || cur.locations.length === 0) return;
          const next = (cur.activeIndex + 1) % cur.locations.length;
          definitionPicker.set({ ...cur, activeIndex: next });
        },
        { when: 'always', overFocused: true },
      ),
      keymap.bind(
        'enter',
        () => {
          const cur = untracked(definitionPicker);
          const item = cur?.locations[cur.activeIndex];
          if (cur && item) jumpToDefinitionLocation(item, cur.from);
        },
        { when: 'always', overFocused: true },
      ),
      keymap.bind(
        'escape',
        () => {
          dismissDefinitionPicker();
        },
        { when: 'always', overFocused: true },
      ),
    ];
    cleanup(() => {
      for (const fn of unbinds) fn();
    });
  });

  // Back / Forward code navigation shortcuts (Ctrl+- / Ctrl+Shift+-) while file editor is active.
  effect(() => {
    if (!isVisibleActive() || (st.previewMarkdown() && isMarkdown())) return;
    if (!desktopWindowAcceptsKeys()) return;
    const unbinds = [
      keymap.bind(
        'ctrl+minus',
        () => {
          desktopNavigateCodeBack(currentNavEntry());
        },
        { when: 'always', overFocused: true },
      ),
      keymap.bind(
        'ctrl+shift+minus',
        () => {
          desktopNavigateCodeForward(currentNavEntry());
        },
        { when: 'always', overFocused: true },
      ),
    ];
    cleanup(() => {
      for (const fn of unbinds) fn();
    });
  });

  effect(() => {
    const visible =
      isVisibleActive() &&
      !(st.previewMarkdown() && isMarkdown()) &&
      !loading() &&
      !isSystemOpen() &&
      !fileQuery.error();
    if (!visible) {
      untracked(() => {
        fileFind.closeFind(false);
        dismissEditorSelection(false);
        dismissDefinitionPicker();
        clearTimeout(definitionHoverTimer);
        definitionHoverTimer = undefined;
      });
    }
  });

  cleanup(() => {
    cancelEditorSelectionTimers();
    clearCodeNavigationTimers();
    unregisterDesktopSelection(editorSelectionOwner, owner.windowId);
  });

  return (
    <View testID="desktop-file-editor-pane" style={{ flex: 1, flexDirection: 'column' }}>
      <If when={!showingGuiPreview() || dirty()}>
        <View
          style={{
            height: 34,
            paddingHorizontal: 12,
            borderBottomWidth: 1,
            borderBottomColor: p().divider,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <If when={desktopCanNavigateCodeBack() || desktopCanNavigateCodeForward()}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 }}>
                <WorkbenchIconButton
                  testID="desktop-code-nav-back"
                  disabled={!desktopCanNavigateCodeBack()}
                  opacity={desktopCanNavigateCodeBack() ? 1 : 0.35}
                  accessibilityLabel={t('filesView.editor.back')}
                  onPress={() => {
                    desktopNavigateCodeBack(currentNavEntry());
                  }}
                >
                  <Icon name="arrow-left-s" size={14} color={p().mutedForeground} />
                </WorkbenchIconButton>
                <WorkbenchIconButton
                  testID="desktop-code-nav-forward"
                  disabled={!desktopCanNavigateCodeForward()}
                  opacity={desktopCanNavigateCodeForward() ? 1 : 0.35}
                  accessibilityLabel="Forward"
                  onPress={() => {
                    desktopNavigateCodeForward(currentNavEntry());
                  }}
                >
                  <Icon name="arrow-right-s" size={14} color={p().mutedForeground} />
                </WorkbenchIconButton>
              </View>
            </If>
            <Text style={{ fontSize: 12, color: p().mutedForeground, flex: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {props.tab.path}
              {dirty() ? ' •' : ''}
            </Text>
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            <If when={showGuiPluginPreview() && !showingGuiPreview()}>
              <WorkbenchIconButton
                testID="desktop-file-plugin-mode-toggle"
                selected={false}
                accessibilityLabel={t('contextPanel.mode.preview')}
                onPress={() => setSt('pluginViewMode', 'preview')}
              >
                <Icon
                  name="eye-off"
                  size={14}
                  color={p().mutedForeground}
                />
              </WorkbenchIconButton>
            </If>
            <If when={isMarkdown() && !showingGuiPreview()}>
              <NativeSpeechAction
                speech={fileSpeech}
                messageID={fileSpeechID()}
                text={st.content()}
                color={p().mutedForeground}
                file
                current={() => isVisibleActive() && isMarkdown()}
              />
              <WorkbenchIconButton
                testID="desktop-file-markdown-preview-toggle"
                selected={st.previewMarkdown()}
                accessibilityLabel={
                  st.previewMarkdown()
                    ? t('guiPlugins.preview.viewSource')
                    : t('contextPanel.mode.preview')
                }
                onPress={() => setSt('previewMarkdown', v => !v)}
              >
                <Icon
                  name={st.previewMarkdown() ? 'eye' : 'eye-off'}
                  size={14}
                  color={st.previewMarkdown() ? p().foreground : p().mutedForeground}
                />
              </WorkbenchIconButton>
            </If>
            <If when={canDownloadFile() && !showingGuiPreview()}>
              <WorkbenchIconButton
                testID="desktop-file-download-button"
                disabled={st.downloading()}
                opacity={st.downloading() ? 0.65 : 1}
                accessibilityLabel={t('filesView.editor.saveFile')}
                onPress={() => {
                  void downloadFile();
                }}
              >
                <DesktopSpinner
                  name={st.downloading() ? 'loader-4' : 'download'}
                  size={14}
                  color={p().mutedForeground}
                  spinning={st.downloading()}
                />
              </WorkbenchIconButton>
            </If>
            <If when={dirty() || saving()}>
              <WorkbenchIconButton
                testID="desktop-file-save-button"
                disabled={!dirty() || saving()}
                opacity={saving() ? 0.65 : 1}
                accessibilityLabel={
                  saving() ? t('filesView.editor.saving') : t('settings.plugins.page.action.save')
                }
                onPress={saveFile}
              >
                <DesktopSpinner
                  name={saving() ? 'loader-4' : 'save-3'}
                  size={14}
                  color={p().foreground}
                  spinning={saving()}
                />
              </WorkbenchIconButton>
            </If>
          </View>
        </View>
      </If>

      <If when={showGuiPluginPreview()}>
        <View
          testID="desktop-file-gui-plugin-preview"
          style={{
            flex: 1,
            display: showingGuiPreview() ? 'flex' : 'none',
          }}
        >
          <DesktopGuiPluginSurface
            remote={props.tab.remote}
            intent={{
              kind: 'file',
              path: props.tab.path,
              directory: props.tab.directory,
              sessionId: initialSessionId,
            }}
            onPhaseChange={next => {
              setSt('pluginPhase', next);
              if (next === 'unmatched') {
                const hid = untracked(whitelistHost);
                if (hid && !props.tab.remote && props.tab.path) removeGuiFileFromWhitelist(hid, props.tab.path);
              }
            }}
            onViewSource={() => {
              setSt('pluginViewMode', 'source');
            }}
          />
        </View>
      </If>

      <If when={!showingGuiPreview()}>
        <If when={loading()}>
          <WorkbenchCenterState text={t('common.loading')} />
        </If>

        <If when={!loading() && isMedia() && !st.resourceError() && !!st.resourceContent()?.mediaUrl}>
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 16, gap: 12 }}>
            <If when={props.active() && desktopState.contextPanelOpen() && desktopState.activeMainTab() === 'chat'}>
              <DesktopMediaPreview
                video={previewKind() === 'video'}
                src={st.resourceContent()?.mediaUrl ?? ''}
                name={nameOf(props.tab.path)}
                canOpenLocally={canOpenLocally()}
                revealLabel={revealLabel()}
                onOpen={openFileExternally}
                onReveal={revealFile}
                onCopy={copyFilePath}
                onError={() => setSt('resourceError', true)}
              />
            </If>
          </View>
        </If>

        <If when={!loading() && previewKind() === 'image'}>
          <If
            when={!st.resourceError() && !!st.resourceContent()?.thumbnail}
            else={() => (
              <DesktopFilePreviewError
                testID="desktop-image-preview-error"
                message={t('chat.fileAttachment.image.loadFailed')}
                retryLabel={t('chat.questionDelegate.retry')}
                onRetry={() => { void loadResourcePreview(); }}
                secondaryLabel={canOpenLocally() ? t('filesView.binary.openSystemApp') : undefined}
                onSecondary={canOpenLocally() ? openFileExternally : undefined}
              />
            )}
          >
            <Scroll style={{ flex: 1 }} contentStyle={{ flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 }}>
              <NativeContentImage
                testID="desktop-file-image-preview"
                src={st.resourceContent()?.thumbnail ?? ''}
                label={nameOf(props.tab.path)}
                width={st.resourceContent()?.width}
                height={st.resourceContent()?.height}
                frameWidth={Math.max(240, Math.min(windowSize().width - 120, 720))}
                frameHeight={Math.max(200, Math.min(windowSize().height - 200, 520))}
                thumbnailPosition="center"
                radius={8}
              />
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <If when={!!st.resourceContent()?.width && !!st.resourceContent()?.height}>
                  <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                    {`${st.resourceContent()?.width} × ${st.resourceContent()?.height}`}
                  </Text>
                </If>
                <If when={canOpenLocally()}>
                  <Button
                    style={{
                      height: 28,
                      paddingHorizontal: 10,
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: p().border,
                      backgroundColor: p().card,
                      alignItems: 'center',
                      justifyContent: 'center',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: p().hover }}
                    onPress={openFileExternally}
                  >
                    <Text style={{ fontSize: 12, color: p().foreground }}>{t('filesView.binary.openSystemApp')}</Text>
                  </Button>
                  <Button
                    style={{
                      height: 28,
                      paddingHorizontal: 10,
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: p().border,
                      backgroundColor: p().card,
                      alignItems: 'center',
                      justifyContent: 'center',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: p().hover }}
                    onPress={revealFile}
                  >
                    <Text style={{ fontSize: 12, color: p().foreground }}>{revealLabel()}</Text>
                  </Button>
                </If>
              </View>
            </Scroll>
          </If>
        </If>

        <If when={!loading() && (isSystemOpen() || (isMedia() && st.resourceError()))}>
          <DesktopFileNonPreviewable
            testID="desktop-file-system-open-fallback"
            badge={canOpenLocally() ? 'external' : 'download'}
            title={nameOf(props.tab.path)}
            description={t(isMedia() ? 'filesView.error.previewUnavailable' : canOpenLocally() ? 'filesView.binary.desktopDescription' : 'filesView.binary.description')}
            primaryLabel={
              canOpenLocally()
                ? t('filesView.binary.openSystemApp')
                : t(st.downloading() ? 'filesView.state.loading' : 'filesView.binary.downloadFile')
            }
            primaryTestID={canOpenLocally() ? 'desktop-file-open-system-app' : 'desktop-file-download-binary'}
            primaryDisabled={!canOpenLocally() && st.downloading()}
            onPrimary={canOpenLocally() ? openFileExternally : () => { void downloadBinaryFile(); }}
            secondaryLabel={canOpenLocally() ? revealLabel() : t('sidebarFilesTree.menu.copyPath')}
            secondaryTestID={canOpenLocally() ? 'desktop-file-reveal-in-folder' : 'desktop-file-copy-path'}
            onSecondary={canOpenLocally() ? revealFile : copyFilePath}
            tertiaryLabel={canOpenLocally() ? t('sidebarFilesTree.menu.copyPath') : undefined}
            tertiaryTestID={canOpenLocally() ? 'desktop-file-copy-path' : undefined}
            onTertiary={canOpenLocally() ? copyFilePath : undefined}
          />
        </If>

        <If when={!loading() && !isNativeResource() && !isSystemOpen() && !!fileQuery.error()}>
          <DesktopFilePreviewError
            testID="desktop-file-preview-error"
            message={fileQuery.error()?.trim() || t('filesView.error.readFileFailed')}
            retryLabel={t('chat.questionDelegate.retry')}
            onRetry={() => { void fileQuery.refetch(true); }}
          />
        </If>

        <If when={!loading() && !isNativeResource() && !isSystemOpen() && !fileQuery.error()}>
          <If
            when={st.previewMarkdown() && isMarkdown()}
            else={() => (
              <View
                style={{ flex: 1, paddingTop: findOpen() ? 44 : 0 }}
                onFocusIn={() => ownsFind.set(true)}
                onFocusOut={() => ownsFind.set(false)}
              >
                <Editor
                  search={findQuery() ? { query: findQuery() } : undefined}
                  onSearchChange={({ result }) => {
                    findResult.set(result);
                    if (!revealMatch) return;
                    revealMatch = false;
                    if (result.count && result.current == null) editorRef?.run('findNext');
                  }}
                  onFindWithSelection={e => openFileFind(e.query)}
                  ref={r => {
                    editorRef = r;
                    applyPendingNavigation();
                  }}
                  value={st.content()}
                  onChange={e => {
                    contentRevision += 1;
                    setSt('content', e.value);
                  }}
                  onSelectionChange={e => handleEditorSelectionChange(e.selections)}
                  onDefinitionRequest={handleEditorDefinitionRequest}
                  onFocus={() => { editorFocused = true; }}
                  onBlur={handleEditorBlur}
                  onScroll={() => {
                    if (untracked(editorSelection)) dismissEditorSelection(false);
                    if (untracked(definitionPicker)) dismissDefinitionPicker();
                  }}
                  decorations={definitionHighlightDecorations()}
                  styles={{ definitionLink: { color: p().primary } }}
                  language={basename(props.tab.path) || undefined}
                  fontSize={desktopEditorFontSize()}
                  lineNumbers
                  style={{ flex: 1 }}
                />
                <DesktopTranscriptFindBar
                  file
                  controller={fileFind}
                  windowId={owner.windowId}
                  active={isVisibleActive}
                  acceptsKeys={ownsFind}
                  topOffset={() => 4}
                  rightReserve={() => 0}
                />
              </View>
            )}
          >
            <Scroll
              ref={r => {
                markdownScrollRef = r;
              }}
              style={{ flex: 1, padding: 20 }}
              onScroll={e => {
                fileSpeechFollow.onScroll(e);
                if (untracked(markdownSelection.open)) markdownSelection.dismiss();
              }}
              onWheel={() => fileSpeechFollow.pause()}
            >
              <NativeMessageText
                markdown={st.content()}
                selectable
                links="report"
                onLinkPress={e => {
                  const href = e.url.trim();
                  if (!href) return;
                  const loopback = parseLoopbackHttpUrl(href);
                  if (loopback) {
                    desktopOpenBrowserTab(
                      props.tab.directory,
                      t('contextPanel.mode.browser'),
                      loopback.href,
                      props.tab.remote,
                    );
                    return;
                  }
                  const linkedFile = resolveResourceLink(props.tab.path, href, props.tab.directory);
                  if (linkedFile) {
                    desktopOpenFileAtLocation({
                      directory: props.tab.directory,
                      path: linkedFile,
                      ...(props.tab.remote ? { remote: props.tab.remote } : {}),
                    });
                    return;
                  }
                  if (/^(?:https?:|mailto:)/i.test(href)) {
                    void openUrl(href).catch(() => {});
                  }
                }}
                current={() => isVisibleActive() && st.previewMarkdown() && isMarkdown()}
                speech={fileSpeech}
                speechMessageID={fileSpeechID()}
                speechFollow={fileSpeechFollow}
                onQuoteSelection={markdownSelection.onQuoteSelection}
              />
            </Scroll>
          </If>
        </If>
      </If>

      <DesktopSelectionActionMenu
        open={() => isVisibleActive() && !(st.previewMarkdown() && isMarkdown()) && editorSelection() !== null}
        anchor={() => editorSelection()?.anchor ?? null}
        canAddToChat={canSendCodeToChat}
        canAddToSideChat={canSendCodeToBtw}
        onAddToChat={() => dispatchEditorSelection(false)}
        onAddToSideChat={() => dispatchEditorSelection(true)}
        onHoldPress={holdEditorMenuPress}
        onReleasePress={releaseEditorMenuPress}
        onCancel={() => dismissEditorSelection(true)}
        onPressOutside={handleEditorPressOutside}
        onDismiss={() => dismissEditorSelection(true)}
      />

      <DesktopSelectionActionMenu
        open={markdownSelection.open}
        anchor={markdownSelection.anchor}
        canAddToChat={canSendCodeToChat}
        canAddToSideChat={canSendCodeToBtw}
        onAddToChat={markdownSelection.addToChat}
        onAddToSideChat={markdownSelection.addToSideChat}
        onHoldPress={markdownSelection.holdMenuPress}
        onReleasePress={markdownSelection.releaseMenuPress}
        onCancel={markdownSelection.clearSelection}
        onPressOutside={markdownSelection.handlePressOutside}
        onDismiss={markdownSelection.dismiss}
      />

      <If when={isVisibleActive() && !!definitionPicker()}>
        <Overlay
          testID="desktop-definition-picker"
          anchor={definitionPicker()!.anchor}
          placement="bottom"
          align="start"
          offset={6}
          margin={8}
          onCancel={dismissDefinitionPicker}
          onPressOutside={dismissDefinitionPicker}
        >
          <View
            style={{
              ...desktopGlassPopoverStyle(10),
              width: 360,
              maxHeight: 280,
              paddingVertical: 4,
              paddingHorizontal: 4,
              flexDirection: 'column',
              gap: 2,
            }}
          >
            <Scroll style={{ maxHeight: 272 }}>
              <Each of={definitionPicker()!.locations} key={item => `${item.path}:${item.range.start.line}:${item.range.start.column}`}>
                {(loc, index) => {
                  const isActive = () => definitionPicker()?.activeIndex === index();
                  return (
                    <Button
                      testID={`desktop-definition-item-${index()}`}
                      style={{
                        paddingHorizontal: 8,
                        paddingVertical: 6,
                        borderRadius: 7,
                        flexDirection: 'column',
                        gap: 2,
                        backgroundColor: isActive() ? desktopGlassActiveFill() : 'transparent',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: isActive() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
                      activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                      onMouseEnter={() => {
                        const cur = untracked(definitionPicker);
                        if (cur && cur.activeIndex !== index()) {
                          definitionPicker.set({ ...cur, activeIndex: index() });
                        }
                      }}
                      onPress={() => {
                        const cur = untracked(definitionPicker);
                        if (cur) jumpToDefinitionLocation(loc(), cur.from);
                      }}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                        <NativeFileTypeIcon path={loc().path} size={13} />
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: '600',
                            color: p().foreground,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {basename(loc().path)}:{loc().range.start.line + 1}
                        </Text>
                        <Text
                          style={{
                            fontSize: 11,
                            color: p().mutedForeground,
                            flex: 1,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis-middle',
                          }}
                        >
                          {loc().relativePath}
                        </Text>
                      </View>
                      <If when={!!loc().preview}>
                        <Text
                          style={{
                            fontSize: 11,
                            color: p().mutedForeground,
                            paddingLeft: 19,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {loc().preview}
                        </Text>
                      </If>
                    </Button>
                  );
                }}
              </Each>
            </Scroll>
          </View>
        </Overlay>
      </If>
    </View>
  );
}

const DIFF_DATA_IMAGE_PATTERN = /^data:image\/[a-z0-9.+-]+;base64,/i;
const VALID_TURN_STATUSES = new Set(['added', 'deleted', 'modified', 'renamed']);

type DesktopDiffFileItem = {
  path: string;
  statusCode: string;
  insertions: number;
  deletions: number;
  isNew: boolean;
  repoDirectory?: string;
  repoRelativePath?: string;
  historical?: HistoricalChange;
};

type DesktopDiffBodyResult =
  | { kind: 'ok'; data: HistoricalChange }
  | { kind: 'unavailable' };

type DesktopTurnSource = NonNullable<DesktopDiffContextTab['turnSource']>;

function normalizeBinaryPatch(diff: HistoricalChange): HistoricalChange {
  return typeof diff.patch === 'string' && isBinaryUnifiedPatch(diff.patch)
    ? { ...diff, isBinary: true }
    : diff;
}

async function fetchHydratedTurnFiles(
  src: DesktopTurnSource,
  req: ScopeLaneRequest,
  current: () => boolean,
): Promise<HistoricalChange[]> {
  // If every entry already carries inline historical body (e.g. tool call patches), no extra list read is needed.
  if (isCompleteTurnSource(src)) return [...src.files];

  const dirQ = query(src.directory);
  let rows: unknown[] | null = null;
  try {
    const v2 = unwrap(
      await req(`${sessionPath(src.sessionID, 'diff')}?${dirQ}&from=${encodeURIComponent(src.messageID)}`),
    );
    if (Array.isArray(v2) && v2.length > 0) rows = v2;
  } catch {
    /* Fallback to Yuri V1 changes endpoint below. */
  }
  if (!current()) return [...src.files];

  if (!rows) {
    try {
      const v1 = record(
        await req(
          `/api/yuri/sessions/${encodeURIComponent(src.sessionID)}/changes?${dirQ}&messageID=${encodeURIComponent(src.messageID)}`,
        ),
      );
      if (Array.isArray(v1.files)) rows = v1.files;
    } catch {
      /* Keep source.files as projected by the turn card. */
    }
  }
  if (!current() || !rows || rows.length === 0) return [...src.files];

  const fetchedByRelPath = new Map<string, HistoricalChange>();
  for (const value of rows) {
    const f = record(value);
    const filePath = text(f.file);
    if (!filePath) continue;
    const statusRaw = text(f.status);
    fetchedByRelPath.set(filePath, {
      path: filePath,
      additions: typeof f.additions === 'number' && Number.isFinite(f.additions) ? f.additions : 0,
      deletions: typeof f.deletions === 'number' && Number.isFinite(f.deletions) ? f.deletions : 0,
      ...(VALID_TURN_STATUSES.has(statusRaw) ? { status: statusRaw as HistoricalChange['status'] } : {}),
      ...(typeof f.patch === 'string' ? { patch: f.patch } : {}),
      ...(typeof f.before === 'string' ? { before: f.before } : {}),
      ...(typeof f.after === 'string' ? { after: f.after } : {}),
      ...(f.isBinary === true ? { isBinary: true } : {}),
    });
  }

  const merged: HistoricalChange[] = [];
  const seen = new Set<string>();
  for (const existing of src.files) {
    const rel = existing.repoRelativePath ?? relativeDiffPath(existing.path, src.directory);
    const fetched = fetchedByRelPath.get(rel) ?? fetchedByRelPath.get(existing.path);
    seen.add(rel);
    seen.add(existing.path);
    if (fetched) {
      merged.push({
        ...fetched,
        ...existing,
        additions: existing.writeFallback ? (fetched.additions ?? existing.additions) : (existing.additions ?? fetched.additions),
        deletions: existing.writeFallback ? (fetched.deletions ?? existing.deletions) : (existing.deletions ?? fetched.deletions),
        status: existing.status ?? fetched.status,
        patch: existing.patch || fetched.patch,
        before: existing.before !== undefined ? existing.before : fetched.before,
        after: existing.after !== undefined ? existing.after : fetched.after,
        isBinary: existing.isBinary ?? fetched.isBinary,
      });
    } else {
      merged.push(existing);
    }
  }
  for (const fetched of fetchedByRelPath.values()) {
    if (!seen.has(fetched.path)) merged.push(fetched);
  }
  return merged;
}

async function fetchDiffBody(
  item: DesktopDiffFileItem,
  scope: DesktopDiffScope,
  tabDirectory: string,
  turnSource: DesktopTurnSource | null,
  req: ScopeLaneRequest,
  current: () => boolean,
): Promise<DesktopDiffBodyResult> {
  if (scope === 'turn') {
    // Fast path for turn snapshots that already carry inline patch/before+after (e.g. tool patches / hydrated V2).
    if (hasUsableDiffBody(item.historical)) {
      return { kind: 'ok', data: normalizeBinaryPatch(item.historical) };
    }
    try {
      if (!turnSource) throw new HistoricalDiffUnavailable('Turn snapshot unavailable');
      const relPath = item.repoRelativePath ?? relativeDiffPath(item.path, turnSource.directory);
      let resolved: HistoricalChange | undefined;

      if (turnSource.loadFile) {
        const loaded = await turnSource.loadFile(item.path);
        if (hasUsableDiffBody(loaded)) resolved = { ...loaded, path: item.path };
      }
      if (!current()) throw new Error('diff_body_stale');

      if (!resolved) {
        const enc = encodeURIComponent;
        const q = `directory=${enc(turnSource.directory)}&messageID=${enc(turnSource.messageID)}`;
        let diffObj: Record<string, unknown> = {};
        try {
          const body = record(await req(`/api/yuri/sessions/${enc(turnSource.sessionID)}/changes?${q}&file=${enc(relPath)}`));
          diffObj = record(body.diff);
        } catch (cause) {
          if (![404, 405, 501].includes(Number(record(cause).status))) throw cause;
        }
        if (!current()) throw new Error('diff_body_stale');

        if (!text(diffObj.file)) {
          try {
            const v2 = unwrap(
              await req(`${sessionPath(turnSource.sessionID, 'diff')}?directory=${enc(turnSource.directory)}&from=${enc(turnSource.messageID)}`),
            );
            if (Array.isArray(v2)) {
              const match = v2.find(v => text(record(v).file) === relPath);
              if (match) diffObj = record(match);
            }
          } catch {
            /* Fallback to legacy session diff below. */
          }
        }
        if (!current()) throw new Error('diff_body_stale');

        if (!text(diffObj.file)) {
          const legacy = record(await req(`/api/session/${enc(turnSource.sessionID)}/diff?${q}`));
          const match = Array.isArray(legacy.data)
            ? legacy.data.find(v => text(record(v).file) === relPath)
            : undefined;
          diffObj = record(match);
        }
        if (!current()) throw new Error('diff_body_stale');

        if (text(diffObj.file) !== relPath) {
          throw new HistoricalDiffUnavailable('Historical diff body unavailable');
        }
        const st = text(diffObj.status);
        resolved = {
          path: item.path,
          ...(typeof diffObj.patch === 'string' ? { patch: diffObj.patch } : {}),
          ...(typeof diffObj.before === 'string' ? { before: diffObj.before } : {}),
          ...(typeof diffObj.after === 'string' ? { after: diffObj.after } : {}),
          ...(typeof diffObj.isBinary === 'boolean' ? { isBinary: diffObj.isBinary } : {}),
          ...(VALID_TURN_STATUSES.has(st) ? { status: st as HistoricalChange['status'] } : {}),
        };
      }

      if (!hasUsableDiffBody(resolved)) {
        throw new HistoricalDiffUnavailable('Historical diff body unavailable');
      }
      return { kind: 'ok', data: normalizeBinaryPatch(resolved) };
    } catch (cause) {
      if (cause instanceof HistoricalDiffUnavailable || [400, 404].includes(Number(record(cause).status))) {
        const fallback = historicalWriteFallback(item.historical);
        if (fallback) {
          return { kind: 'ok', data: normalizeBinaryPatch(fallback) };
        }
        return { kind: 'unavailable' };
      }
      throw cause;
    }
  }

  const dir = item.repoDirectory ?? tabDirectory;
  const relPath = item.repoRelativePath ?? item.path;
  const staged = scope === 'staged';
  const enc = encodeURIComponent;
  let resolved: HistoricalChange | null = null;
  try {
    const body = record(
      await req(`/api/git/file-diff?directory=${enc(dir)}&path=${enc(relPath)}&staged=${staged}`),
    );
    if (typeof body.original === 'string' && typeof body.modified === 'string') {
      resolved = {
        path: item.path,
        before: body.original,
        after: body.modified,
        isBinary: body.isBinary === true,
      };
    }
  } catch {
    /* Fallback to unified patch endpoint for legacy hosts or test fixtures. */
  }
  if (!current()) throw new Error('diff_body_stale');
  if (!resolved) {
    const params = new URLSearchParams({ directory: dir, path: relPath });
    if (staged) params.set('staged', 'true');
    const res = await req(`/api/git/diff?${params.toString()}`);
    if (!current()) throw new Error('diff_body_stale');
    const patch =
      typeof res === 'string'
        ? res
        : text(record(res).diff) || text(record(res).patch) || '';
    resolved = {
      path: item.path,
      patch,
      isBinary: isBinaryUnifiedPatch(patch),
    };
  }
  return { kind: 'ok', data: resolved };
}

function diffStatusColor(code: string, palette: ReturnType<typeof desktopPalette>): string {
  const s = code.trim().charAt(0).toUpperCase();
  if (s === 'A') return String(token('success'));
  if (s === 'D') return String(token('destructive'));
  if (s === 'M') return nativeAgentPaletteTokens()['--status-warning'] ?? palette.mutedForeground;
  if (s === '?' || s === 'R' || s === 'C') {
    return nativeAgentPaletteTokens()['--status-info'] ?? palette.mutedForeground;
  }
  return palette.mutedForeground;
}

function statusFromTurn(status?: string): string {
  if (status === 'added') return 'A';
  if (status === 'deleted') return 'D';
  if (status === 'renamed') return 'R';
  return 'M';
}

function statusFromGitFile(file: { index: string; working_dir: string }, staged: boolean): string {
  const idx = file.index.trim();
  const work = file.working_dir.trim();
  if (staged && idx && idx !== '?') return idx.charAt(0).toUpperCase();
  if (work) return work.charAt(0).toUpperCase();
  return (idx || 'M').charAt(0).toUpperCase();
}

function isBinaryUnifiedPatch(patch: string): boolean {
  return /^(Binary files .+ differ|GIT binary patch)$/m.test(patch);
}

function resolveAbsoluteFilePath(directory: string, filePath: string): string {
  if (!filePath) return directory;
  if (filePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(filePath)) return filePath;
  const base = directory.replace(/\/+$/, '');
  const rel = filePath.replace(/^\/+/, '');
  return base ? `${base}/${rel}` : rel;
}

function DesktopNativeDiffCanvas(props: {
  diff: HistoricalChange;
  layout: 'unified' | 'split';
  wrap: boolean;
  expandAll: boolean;
  targetLine?: number;
  isTurn: boolean;
  active?: () => boolean;
}) {
  const { desktopState, owner, runInWindow } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const alive = createActive(undefined, false);
  let ref: DiffViewRef | undefined;
  let laidOut = false;
  let scrolledInitial = false;
  let hunks: DiffHunk[] | undefined;

  const maybeJump = () => {
    if (!alive() || !ref || !hunks || !laidOut || scrolledInitial) return;
    const loc = nativeChangeLocation(hunks, props.targetLine);
    if (loc) {
      scrolledInitial = true;
      ref.goToHunk(loc.index);
    }
  };

  const readHunks = async () => {
    const view = ref;
    if (!view) return;
    try {
      const next = await view.hunks();
      if (alive() && ref === view) {
        hunks = nativeSourceHunks(next, props.diff.patch);
        maybeJump();
      }
    } catch {
      /* Ignore transient diff layout reads. */
    }
  };

  const isImg = () => isImageFile(props.diff.path);
  const imageSides = () =>
    [
      { side: 'before' as const, value: props.diff.before },
      { side: 'after' as const, value: props.diff.after },
    ].filter(item => typeof item.value === 'string' && DIFF_DATA_IMAGE_PATTERN.test(item.value));

  const codeFontSize = () => desktopDiffFontSize();
  const codeLineHeight = () => Math.max(16, Math.round((20 * codeFontSize()) / 13));

  const canSendDiffToChat = () => {
    const active = desktopState.activeChat();
    return !active || active.kind === 'session';
  };
  const canSendDiffToBtw = () => desktopCanOpenBtw();
  const diffSelectionAllowed = () =>
    alive() &&
    (props.active?.() ?? true) &&
    desktopState.contextPanelOpen() &&
    desktopState.activeMainTab() === 'chat' &&
    !desktopState.settingsOpen() &&
    !desktopState.commandPaletteOpen() &&
    !desktopState.shortcutsHelpOpen() &&
    !desktopState.addProjectDialogOpen() &&
    !desktopState.addConnectionDialogOpen();

  const diffSelection = createDesktopDiffSelectionController({
    getRef: () => ref,
    allowed: diffSelectionAllowed,
    canAddToChat: canSendDiffToChat,
    canAddToSideChat: canSendDiffToBtw,
    formatQuote: sel =>
      formatCodeSelectionQuote({
        path: props.diff.path,
        startLine: sel.range.start + 1,
        endLine: sel.range.end + 1,
        language: guessLanguage(props.diff.path),
        code: sel.text,
      }),
    onAddToChat: quote => {
      desktopAddConversationQuote(quote, undefined, { windowId: owner.windowId });
    },
    onAddToSideChat: quote => {
      const active = untracked(desktopState.activeChat);
      if (active?.kind === 'session') {
        runInWindow(() => desktopOpenBtw({ sessionId: active.id, directory: active.directory, quote }));
      }
    },
  });

  return (
    <View style={{ flex: 1, flexDirection: 'column', position: 'relative' }}>
      <If when={props.diff.isBinary === true}>
        <WorkbenchCenterState text={t('diffView.binary.unavailable')} padding={20} />
      </If>
      <If when={props.diff.isBinary !== true && isImg()}>
        <If
          when={imageSides().length > 0}
          else={() => <WorkbenchCenterState text={t('mobile.changes.diffDetail.imageUnavailable')} padding={20} />}
        >
          <Scroll style={{ flex: 1 }} contentStyle={{ padding: 16, gap: 16 }}>
            <View
              style={{
                flexDirection: props.layout === 'split' ? 'row' : 'column',
                gap: 16,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Each of={imageSides()} key={item => item.side}>
                {sideAccessor => {
                  const item = () => sideAccessor();
                  return (
                    <View style={{ flex: 1, alignItems: 'center', gap: 6 }}>
                      <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                        {t(
                          item().side === 'before'
                            ? 'diffView.image.original'
                            : props.diff.before
                              ? 'diffView.image.modified'
                              : 'diffView.image.new',
                        )}
                      </Text>
                      <Image
                        src={item().value!}
                        accessibilityLabel={t(
                          item().side === 'before'
                            ? 'diffView.image.originalAlt'
                            : 'diffView.image.modifiedAlt',
                          { path: props.diff.path },
                        )}
                        style={{
                          width: props.layout === 'split' ? 320 : 480,
                          height: 320,
                          objectFit: 'contain',
                        }}
                      />
                    </View>
                  );
                }}
              </Each>
            </View>
          </Scroll>
        </If>
      </If>
      <If when={props.diff.isBinary !== true && !isImg()}>
        <DiffView
          testID="desktop-native-diff-view"
          ref={v => {
            ref = v;
            void readHunks();
          }}
          patch={props.diff.patch || undefined}
          oldValue={props.diff.patch ? undefined : props.diff.before ?? ''}
          newValue={props.diff.patch ? undefined : props.diff.after ?? ''}
          language={props.diff.path}
          layout={props.layout}
          inline="word"
          indicators="classic"
          contextLines={3}
          expandAll={props.expandAll}
          softWrap={props.wrap}
          lineNumbers
          background
          fontFamily={nativeChatTextStyle('code').fontFamily}
          fontSize={codeFontSize()}
          lineHeight={codeLineHeight()}
          classes={{
            side: 'bg-background text-foreground',
            content: 'select-text',
            gutter: 'bg-background',
            lineNumber: 'text-muted-foreground',
            lineAdded: 'bg-success/10',
            lineDeleted: 'bg-destructive/10',
            wordAdded: 'bg-success/20',
            wordDeleted: 'bg-destructive/20',
            indicatorAdded: 'text-success',
            indicatorDeleted: 'text-destructive',
            separator: 'bg-secondary text-muted-foreground',
          }}
          styles={{
            annotation: { pointerEvents: 'none' },
          }}
          annotations={diffSelection.annotations()}
          renderAnnotation={annotation => {
            let anchorEl: ViewRef | null = null;
            cleanup(() => {
              diffSelection.detachAnchorNode(anchorEl);
            });
            return (
              <View
                accessible={false}
                ref={el => {
                  anchorEl = el;
                  diffSelection.attachAnchorNode(annotation.id, el);
                }}
                style={{
                  width: '100%',
                  height: 0,
                  pointerEvents: 'none',
                }}
              />
            );
          }}
          style={{ flex: 1 }}
          onStatsChange={() => {
            void readHunks();
          }}
          onLineSelectionChange={e => diffSelection.onLineSelectionChange(e.range)}
          onScroll={() => {
            if (!laidOut) {
              laidOut = true;
              maybeJump();
            }
            diffSelection.syncAnchorVisibility();
          }}
        />
        <DesktopSelectionActionMenu
          open={diffSelection.open}
          anchor={diffSelection.anchor}
          placement="bottom"
          align="center"
          offset={6}
          canAddToChat={canSendDiffToChat}
          canAddToSideChat={canSendDiffToBtw}
          onAddToChat={diffSelection.addToChat}
          onAddToSideChat={diffSelection.addToSideChat}
          onCancel={diffSelection.clearSelection}
          onPressOutside={diffSelection.handlePressOutside}
          onDismiss={diffSelection.clearSelection}
        />
      </If>
    </View>
  );
}

function DesktopFileDiffActionsPill(props: {
  filePath: string;
  staged: boolean;
  busyAction: 'stage' | 'unstage' | 'discard' | null;
  onAction: (action: 'stage' | 'unstage' | 'discard') => void;
}) {
  const p = () => desktopPalette();
  const disabled = () => props.busyAction !== null;
  return (
    <View
      testID="desktop-diff-file-actions"
      style={{
        position: 'absolute',
        right: 12,
        bottom: 12,
        zIndex: 20,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
        paddingHorizontal: 4,
        paddingVertical: 3,
        ...desktopGlassToolbarCapsuleStyle(999),
      }}
    >
      <If when={props.staged}>
        <WorkbenchIconButton
          testID="desktop-diff-action-unstage"
          disabled={disabled()}
          size={26}
          radius={999}
          glass
          accessibilityLabel={t('gitView.changes.unstageFileAria', { path: props.filePath })}
          onPress={() => props.onAction('unstage')}
        >
          <DesktopSpinner
            name={props.busyAction === 'unstage' ? 'loader-4' : 'arrow-go-back'}
            size={13}
            color={p().mutedForeground}
            spinning={props.busyAction === 'unstage'}
          />
        </WorkbenchIconButton>
      </If>
      <If when={!props.staged}>
        <WorkbenchIconButton
          testID="desktop-diff-action-discard"
          disabled={disabled()}
          size={26}
          radius={999}
          glass
          accessibilityLabel={t('gitView.changes.revertFileAria', { path: props.filePath })}
          onPress={() => props.onAction('discard')}
        >
          <DesktopSpinner
            name={props.busyAction === 'discard' ? 'loader-4' : 'arrow-go-back'}
            size={13}
            color={String(token('destructive'))}
            spinning={props.busyAction === 'discard'}
          />
        </WorkbenchIconButton>
        <WorkbenchIconButton
          testID="desktop-diff-action-stage"
          disabled={disabled()}
          size={26}
          radius={999}
          glass
          accessibilityLabel={t('gitView.changes.stageFileAria', { path: props.filePath })}
          onPress={() => props.onAction('stage')}
        >
          <DesktopSpinner
            name={props.busyAction === 'stage' ? 'loader-4' : 'add'}
            size={14}
            color={String(token('success'))}
            spinning={props.busyAction === 'stage'}
          />
        </WorkbenchIconButton>
      </If>
    </View>
  );
}

function sameHistoricalDiff(a: HistoricalChange | undefined, b: HistoricalChange | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.path === b.path &&
    a.patch === b.patch &&
    a.before === b.before &&
    a.after === b.after &&
    a.isBinary === b.isBinary &&
    a.status === b.status
  );
}

function sameDiffBodyResult(
  prev: DesktopDiffBodyResult | undefined,
  next: DesktopDiffBodyResult,
): boolean {
  if (!prev || prev.kind !== next.kind) return false;
  if (prev.kind === 'unavailable') return true;
  return next.kind === 'ok' && sameHistoricalDiff(prev.data, next.data);
}

function DesktopDiffTabContent(props: { tab: DesktopDiffContextTab; active: () => boolean }) {
  const {
    desktopBumpGitStatus,
    desktopCurrentDirectory,
    desktopOpenContextTab,
    desktopState,
    desktopUpdateDiffTabScope,
  } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const desktopWindow = useDesktopWindowState();
  const isSingleFileView = () => props.tab.mode === 'file-diff';
  const activeScope = (): DesktopDiffScope =>
    props.tab.scope ?? (props.tab.staged ? 'staged' : 'working');

  const lane = createScopeLane({
    active: props.active,
    remote: props.tab.remote ?? props.tab.turnSource?.remote,
    requireLifecycleActive: false,
  });

  const [ui, setUi] = createStore<{
    layout: 'unified' | 'split';
    wrapLines: boolean;
    loadFullFiles: boolean;
    scopePopoverOpen: boolean;
    // Expanded file path in stacked diff view (or target path in single-file view).
    expandedPath: string | null;
    busyFileAction: 'stage' | 'unstage' | 'discard' | null;
  }>({
    layout: untracked(preferredDiffLayout),
    wrapLines: true,
    loadFullFiles: false,
    scopePopoverOpen: false,
    expandedPath: untracked(() => props.tab.path ?? null),
    busyFileAction: null,
  });

  let userToggledLayout = false;

  // Resolve the active turn snapshot source: prefer the tab's pinned historical turn/tool
  // snapshot, falling back to the active session's latest diff-bearing turn for the same directory.
  const effectiveTurnSource = computed(() => {
    if (props.tab.turnSource) return props.tab.turnSource;
    const latest = desktopState.latestTurnChanges();
    if (!latest) return null;
    if (latest.directory === props.tab.directory) return latest;
    return null;
  });

  const turnSourceKey = computed(() => computeDesktopTurnSourceKey(effectiveTurnSource()));
  const turnSourceComplete = computed(() => isCompleteTurnSource(effectiveTurnSource()));

  const statusQuery = createQuery<ChangesSnapshot | null>({
    lane,
    key: () => (props.tab.directory ? ['desktop-git-status', props.tab.directory] : null),
    keepPreviousData: true,
    staleTime: 10_000,
    queryFn: async ({ request, previous }) => {
      const next = changesSnapshot(await request(`/api/git/status?${query(props.tab.directory)}`));
      return sameChangesSnapshot(previous, next) ? (previous ?? next) : next;
    },
  });

  // Resolved turn snapshot list (hydrated from OpenCode V2 session/diff or V1 session/changes when needed).
  const turnQuery = createQuery<HistoricalChange[]>({
    lane,
    key: () =>
      activeScope() === 'turn' && turnSourceKey() && !turnSourceComplete()
        ? ['desktop-turn-files', turnSourceKey()]
        : null,
    keepPreviousData: false,
    staleTime: 30_000,
    queryFn: async ({ request, current }) => {
      const src = untracked(effectiveTurnSource);
      return src ? fetchHydratedTurnFiles(src, request, current) : [];
    },
  });

  // Build working / staged / turn file lists and counts (aligned with Electron DiffView.tsx).
  const gitFilesFor = (staged: boolean): DesktopDiffFileItem[] => {
    const snap = statusQuery.data();
    if (!snap) return [];
    const group = changeGroups(snap).find(g => g.staged === staged);
    const stats = snap.diffStats ?? {};
    return (group?.files ?? []).map(f => {
      const code = statusFromGitFile(f, staged);
      return {
        path: f.path,
        statusCode: code,
        insertions: stats[f.path]?.insertions ?? 0,
        deletions: stats[f.path]?.deletions ?? 0,
        isNew: code === 'A' || code === '?',
      };
    });
  };

  const workingFiles = computed<DesktopDiffFileItem[]>(() => gitFilesFor(false));
  const stagedFiles = computed<DesktopDiffFileItem[]>(() => gitFilesFor(true));

  const turnFiles = computed<DesktopDiffFileItem[]>(() => {
    const src = effectiveTurnSource();
    const listFiles = turnSourceComplete()
      ? (src?.files ?? [])
      : ((turnQuery.isReady() ? turnQuery.data() : undefined) ?? src?.files ?? []);
    return [...listFiles]
      .filter(f => Boolean(f.path))
      .sort((a, b) => a.path.localeCompare(b.path))
      .map(f => ({
        path: f.path,
        statusCode: statusFromTurn(f.status),
        insertions: f.additions ?? 0,
        deletions: f.deletions ?? 0,
        isNew: f.status === 'added',
        repoDirectory: f.repoDirectory,
        repoRelativePath: f.repoRelativePath,
        historical: f,
      }));
  });

  const scopedFiles = computed<DesktopDiffFileItem[]>(() => {
    const scope = activeScope();
    if (isSingleFileView()) {
      const target = props.tab.path ?? '';
      if (!target) return [];
      const sourceList = scope === 'staged' ? stagedFiles() : workingFiles();
      const matched = findMatchingDiffFile(sourceList, target, props.tab.directory);
      if (matched) return [matched];
      return [{ path: target, statusCode: 'M', insertions: 0, deletions: 0, isNew: false }];
    }
    if (scope === 'turn') return turnFiles();
    if (scope === 'staged') return stagedFiles();
    return workingFiles();
  });

  // Sync expandedPath when navigation target or scope changes.
  let lastNavSyncKey = '';
  effect(() => {
    const scope = activeScope();
    const target = props.tab.path ?? '';
    const navKey = props.tab.navigationKey ?? 0;
    const files = scopedFiles();
    const matchedTarget = target ? findMatchingDiffFile(files, target, props.tab.directory) : undefined;
    const syncKey = `${scope}:${turnSourceKey()}:${target}:${navKey}:${files.length}:${matchedTarget?.path ?? ''}:${files[0]?.path ?? ''}`;
    if (syncKey === lastNavSyncKey) return;
    lastNavSyncKey = syncKey;
    untracked(() => {
      if (isSingleFileView()) {
        setUi('expandedPath', matchedTarget?.path || target || files[0]?.path || null);
        return;
      }
      if (matchedTarget) {
        setUi('expandedPath', matchedTarget.path);
        return;
      }
      const cur = ui.expandedPath();
      if (cur && files.some(f => f.path === cur)) return;
      setUi('expandedPath', files[0]?.path ?? null);
    });
  });

  const activeFileItem = computed<DesktopDiffFileItem | null>(() => {
    const files = scopedFiles();
    if (isSingleFileView()) return files[0] ?? null;
    const path = ui.expandedPath();
    return path ? files.find(f => f.path === path) ?? null : null;
  });

  effect(() => {
    const preferred = preferredDiffLayout(
      (activeFileItem()?.isNew ?? false) || resolvedDiff()?.status === 'added',
    );
    if (!userToggledLayout) {
      untracked(() => setUi('layout', preferred));
    }
  });

  const inlineTurnDiff = computed<HistoricalChange | null>(() => {
    if (activeScope() !== 'turn') return null;
    const item = activeFileItem();
    return hasUsableDiffBody(item?.historical) ? normalizeBinaryPatch(item!.historical!) : null;
  });

  const bodyQuery = createQuery<DesktopDiffBodyResult>({
    lane,
    key: () => {
      const item = activeFileItem();
      if (!item || inlineTurnDiff()) return null;
      const scope = activeScope();
      if (scope === 'turn') return ['desktop-diff-body', 'turn', turnSourceKey(), item.path];
      return ['desktop-diff-body', 'git', props.tab.directory, scope, item.path];
    },
    keepPreviousData: false,
    staleTime: 60_000,
    queryFn: async ({ request, previous }) => {
      const item = untracked(activeFileItem);
      if (!item) throw new Error('diff_item_missing');
      // Same-key refetches share this read, so only a retired lane makes it stale.
      const next = await fetchDiffBody(
        item,
        untracked(activeScope),
        props.tab.directory,
        untracked(effectiveTurnSource),
        request,
        () => lane.current(),
      );
      return sameDiffBodyResult(previous, next) ? previous! : next;
    },
  });

  // Refresh Git status and invalidate cached Git diffs whenever gitStatusRevision bumps.
  // Retained background diff tabs defer the refetch until they become visible again.
  let lastGitRev = untracked(desktopState.gitStatusRevision);
  let lastRevalidateRev = untracked(desktopState.gitRevalidateRevision);
  let pendingGitRefresh = false;
  let pendingGitRevalidate = false;
  let silentChecking = false;

  const silentRevalidateDiff = async () => {
    if (silentChecking || !props.tab.directory || untracked(activeScope) === 'turn') return;
    const curLane = untracked(lane.lane);
    if (!curLane?.current()) return;
    silentChecking = true;
    try {
      const prev = untracked(statusQuery.data);
      const since = prev?.revision ? `&since=${encodeURIComponent(prev.revision)}` : '';
      const raw = await curLane.request(`/api/git/status?${query(props.tab.directory)}${since}`);
      if (!curLane.current()) return;
      if (since && record(raw).unchanged === true) return;
      const next = changesSnapshot(raw);
      if (sameChangesSnapshot(prev, next)) {
        if (prev && next.revision && next.revision !== prev.revision) {
          statusQuery.setData({ ...prev, revision: next.revision });
        }
        return;
      }
      statusQuery.setData(next);
      queryClient.invalidateQueries([lane.identityKey, 'desktop-diff-body', 'git', props.tab.directory]);
      if (untracked(activeFileItem) && !untracked(inlineTurnDiff)) {
        void bodyQuery.refetch(true);
      }
      desktopBumpGitStatus();
      lastGitRev = untracked(desktopState.gitStatusRevision);
    } catch {
      // Preserve prior diff & status on transient background check errors.
    } finally {
      silentChecking = false;
    }
  };

  effect(() => {
    const rev = desktopState.gitStatusRevision();
    const visible = props.active();
    if (rev !== lastGitRev) {
      lastGitRev = rev;
      pendingGitRefresh = true;
    }
    if (!visible) return;
    if (pendingGitRefresh) {
      pendingGitRefresh = false;
      pendingGitRevalidate = false;
      untracked(() => {
        void statusQuery.refetch(true);
        if (props.tab.directory) {
          queryClient.invalidateQueries([lane.identityKey, 'desktop-diff-body', 'git', props.tab.directory]);
        }
      });
      return;
    }
    if (pendingGitRevalidate) {
      pendingGitRevalidate = false;
      untracked(() => { void silentRevalidateDiff(); });
    }
  });

  effect(() => {
    const rev = desktopState.gitRevalidateRevision();
    if (rev === lastRevalidateRev) return;
    lastRevalidateRev = rev;
    if (untracked(activeScope) === 'turn') return;
    if (untracked(props.active)) {
      untracked(() => { void silentRevalidateDiff(); });
    } else {
      pendingGitRevalidate = true;
    }
  });

  createRuntimeEvent(
    {
      key: 'global',
      remote: props.tab.remote ?? props.tab.turnSource?.remote,
      debounceMs: 200,
      active: () => Boolean(props.tab.directory) && activeScope() !== 'turn',
      match: event =>
        Boolean(props.tab.directory) &&
        matchGitRelevantRuntimeEvent(event, [props.tab.directory], props.tab.directory).matched,
      onConnected: () => {
        if (untracked(props.active)) void silentRevalidateDiff();
        else pendingGitRevalidate = true;
      },
    },
    () => {
      if (untracked(props.active)) void silentRevalidateDiff();
      else pendingGitRevalidate = true;
    },
  );

  // Only poll from the Diff tab when the Git sidebar isn't already polling this directory.
  const shouldDiffPoll = () => {
    if (!props.active() || activeScope() === 'turn' || !props.tab.directory) return false;
    if (!desktopWindow.windowFocused() || lifecycle() !== 'active') return false;
    const tabDirKey = normalizeDirectoryKey(props.tab.directory);
    const sidebarDirs =
      desktopState.contextPanelOpen() &&
      desktopState.rightSidebarOpen() &&
      desktopState.rightSidebarTab() === 'git'
        ? resolveDesktopGitWorkspaceDirectories({
            activeChat: desktopState.activeChat(),
            draftDirectory: desktopState.draftDirectory(),
            draftProject: desktopState.draftProject(),
            draftRemoteProject: desktopState.draftRemoteProject(),
            activeProjectId: desktopState.activeProjectId(),
            serverActiveProjectId: app.activeProjectId(),
            projects: app.projects(),
            sessions: app.sessions(),
            fallbackDirectory: desktopCurrentDirectory(app.projects()),
          })
        : [];
    const sidebarPollingSameDir =
      sidebarDirs.length > 0 && sidebarDirs.some(dir => normalizeDirectoryKey(dir) === tabDirKey);
    return !sidebarPollingSameDir;
  };
  createInterval(
    () => { void silentRevalidateDiff(); },
    () => (shouldDiffPoll() ? desktopGitPollIntervalMs(props.tab.remote) : false),
    { active: shouldDiffPoll },
  );

  const fileActionMutation = createMutation<
    { item: DesktopDiffFileItem; action: 'stage' | 'unstage' | 'discard' },
    void
  >({
    lane,
    onMutate: ({ action }) => {
      setUi('busyFileAction', action);
    },
    mutationFn: async ({ item, action }, { request }) => {
      const dir = item.repoDirectory ?? props.tab.directory;
      const rel = item.repoRelativePath ?? item.path;
      const route = action === 'discard' ? 'revert' : action;
      const body = action === 'discard' ? { path: rel, scope: 'working' } : { paths: [rel] };
      await request(`/api/git/${route}?${query(dir)}`, 'POST', body);
    },
    onSuccess: async (_res, { item }) => {
      queryClient.removeQueries([
        lane.identityKey,
        'desktop-diff-body',
        'git',
        props.tab.directory,
        activeScope(),
        item.path,
      ]);
      desktopBumpGitStatus();
      await statusQuery.refetch(true);
      if (lane.current() && untracked(activeFileItem)?.path === item.path) {
        void bodyQuery.refetch(true);
      }
    },
  });

  const busyFileAction = () => (fileActionMutation.isPending() ? ui.busyFileAction() : null);

  const openFileInWorkbench = (item: DesktopDiffFileItem) => {
    const dir = item.repoDirectory ?? props.tab.directory;
    const rel = item.repoRelativePath ?? item.path;
    const abs = resolveAbsoluteFilePath(dir, rel);
    desktopOpenContextTab({
      id: `file:${abs}`,
      kind: 'file',
      title: basename(rel) || rel,
      directory: dir,
      path: abs,
      ...(props.tab.remote ? { remote: props.tab.remote } : {}),
    });
  };

  async function handleFileAction(item: DesktopDiffFileItem, action: 'stage' | 'unstage' | 'discard') {
    if (fileActionMutation.isPending() || activeScope() === 'turn') return;
    if (action === 'discard') {
      const confirmed = await showNativeConfirm({
        title: t('gitView.changes.revertAllDialogTitle'),
        description: t('gitView.changes.revertAllDescriptionSingle', { count: 1 }),
        actions: [
          { id: 'cancel', label: t('gitView.common.cancel'), role: 'cancel' },
          { id: 'revert', label: t('gitView.changes.revertAll'), role: 'destructive' },
        ],
      });
      if (!lane.current() || confirmed.action !== 'revert') return;
    }
    fileActionMutation.mutate({ item, action });
  }

  const diffRefreshSpin = signal(0);
  const refreshActive = () => {
    if (activeScope() === 'turn') {
      void turnQuery.refetch(true);
    } else {
      void statusQuery.refetch(true);
    }
    if (activeFileItem() && !inlineTurnDiff()) {
      void bodyQuery.refetch(true);
    }
  };

  const toggleLayout = () => {
    userToggledLayout = true;
    setUi('layout', v => (v === 'split' ? 'unified' : 'split'));
  };

  const currentScopeLabel = () => {
    const scope = activeScope();
    if (scope === 'staged') return `${t('diffView.scope.staged')}: ${stagedFiles().length}`;
    if (scope === 'turn') return `${t('diffView.scope.lastTurn')}: ${turnFiles().length}`;
    return `${t('diffView.scope.changed')}: ${workingFiles().length}`;
  };

  const isAnyLoading = () => statusQuery.isFetching() || turnQuery.isFetching() || bodyQuery.isFetching();

  const resolvedDiff = (): HistoricalChange | undefined => {
    const inline = inlineTurnDiff();
    if (inline) return inline;
    const res = bodyQuery.data();
    return res?.kind === 'ok' ? res.data : undefined;
  };

  const renderDiffBody = (itemAccessor: () => DesktopDiffFileItem) => {
    const scope = () => activeScope();
    const diff = () => resolvedDiff();
    const isUnavailable = () => !inlineTurnDiff() && bodyQuery.data()?.kind === 'unavailable';
    const isBodyLoading = () => !diff() && !isUnavailable() && bodyQuery.isFetching();
    const isBodyError = () => !diff() && !bodyQuery.isFetching() && (isUnavailable() || !!bodyQuery.error());
    const showActions = () => scope() !== 'turn' && !isBodyLoading() && !!diff() && !isEmptyDiffContent(diff());

    return (
      <View style={{ flex: 1, position: 'relative', flexDirection: 'column' }}>
        <If when={isBodyLoading()}>
          <WorkbenchCenterState spinner />
        </If>

        <If when={isBodyError()}>
          <DesktopFilePreviewError
            testID="desktop-diff-preview-error"
            message={t(
              isUnavailable()
                ? 'mobile.changes.diffDetail.historyUnavailable'
                : 'diffView.state.failedToLoadDiff',
            )}
            retryLabel={t('diffView.actions.retry')}
            onRetry={isUnavailable() ? undefined : () => { void bodyQuery.refetch(true); }}
          />
        </If>

        <If when={!!diff()}>
          <Each of={diff() ? [diff()!] : []} key={d => d}>
            {diffAccessor => {
              const diffData = () => diffAccessor();
              const isEmptyPatch = () => isEmptyDiffContent(diffData());
              return (
                <If
                  when={!isEmptyPatch()}
                  else={() => (
                    <If
                      when={scope() === 'turn'}
                      else={() => <DesktopGitCleanEmpty testID="desktop-diff-clean-empty" />}
                    >
                      <WorkbenchCenterState padding={20} text={t('diffView.state.noLastTurnChanges')} />
                    </If>
                  )}
                >
                  <DesktopNativeDiffCanvas
                    diff={diffData()}
                    layout={ui.layout()}
                    wrap={ui.wrapLines()}
                    expandAll={scope() !== 'turn' && ui.loadFullFiles()}
                    targetLine={
                      props.tab.path && matchesDiffFilePath(itemAccessor().path, props.tab.path, props.tab.directory)
                        ? props.tab.targetLine
                        : undefined
                    }
                    isTurn={scope() === 'turn'}
                    active={props.active}
                  />
                </If>
              );
            }}
          </Each>
        </If>

        <If when={showActions()}>
          <DesktopFileDiffActionsPill
            filePath={itemAccessor().path}
            staged={scope() === 'staged'}
            busyAction={busyFileAction()}
            onAction={action => { void handleFileAction(itemAccessor(), action); }}
          />
        </If>
      </View>
    );
  };

  const renderFileHeaderRow = (item: () => DesktopDiffFileItem, isExpanded: () => boolean) => (
    <View
      testID={`desktop-diff-file-header-${item().path}`}
      style={{
        height: 32,
        paddingHorizontal: 10,
        borderBottomWidth: 1,
        borderBottomColor: p().divider,
        backgroundColor: isExpanded() ? p().hover : 'transparent',
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        flexShrink: 0,
      }}
    >
      <Button
        style={{
          flex: 1,
          minWidth: 0,
          height: 28,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
        }}
        onPress={() => {
          setUi('expandedPath', isExpanded() ? null : item().path);
        }}
      >
        <Icon
          name={isExpanded() ? 'arrow-down-s' : 'arrow-right-s'}
          size={13}
          color={p().mutedForeground}
        />
        <Text
          style={{
            width: 14,
            textAlign: 'center',
            fontSize: 11,
            fontWeight: '600',
            color: diffStatusColor(item().statusCode, p()),
          }}
        >
          {item().statusCode}
        </Text>
        <NativeFileTypeIcon path={item().path} size={13} />
        <Text
          style={{
            flex: 1,
            fontSize: 12,
            color: p().foreground,
            numberOfLines: 1,
            textOverflow: 'ellipsis-middle',
          }}
        >
          {item().path}
        </Text>
      </Button>
      <DiffStatBadges insertions={item().insertions} deletions={item().deletions} />
      <WorkbenchIconButton
        size={22}
        radius={5}
        accessibilityLabel={t('diffView.actions.openFilePreview')}
        onPress={() => openFileInWorkbench(item())}
      >
        <Icon name="eye" size={13} color={p().mutedForeground} />
      </WorkbenchIconButton>
    </View>
  );

  // Split stacked files into headers before/at expanded file and headers after expanded file
  // so the expanded file's native DiffView always owns full flex:1 virtualized viewport height.
  const splitFileGroups = computed(() => {
    const files = scopedFiles();
    const cur = ui.expandedPath();
    const idx = cur ? files.findIndex(f => f.path === cur) : -1;
    if (idx < 0) return { upper: files, expanded: null as DesktopDiffFileItem | null, lower: [] as DesktopDiffFileItem[] };
    return {
      upper: files.slice(0, idx + 1),
      expanded: files[idx],
      lower: files.slice(idx + 1),
    };
  });

  const DIFF_SCOPES: readonly DesktopDiffScope[] = ['working', 'staged', 'turn'];
  const scopeActiveIndex = signal(0);

  effect(() => {
    if (!ui.scopePopoverOpen()) return;
    if (!desktopWindowAcceptsKeys()) return;
    cleanup(
      keymap.bind(
        {
          up: () => scopeActiveIndex.update(i => (i - 1 + DIFF_SCOPES.length) % DIFF_SCOPES.length),
          down: () => scopeActiveIndex.update(i => (i + 1) % DIFF_SCOPES.length),
        },
        { when: 'always', repeat: true, overFocused: true },
      ),
    );
    cleanup(
      keymap.bind(
        {
          enter: () => {
            const chosen = DIFF_SCOPES[scopeActiveIndex()] ?? 'working';
            setUi('scopePopoverOpen', false);
            desktopUpdateDiffTabScope(props.tab.id, chosen);
          },
          escape: () => setUi('scopePopoverOpen', false),
        },
        { when: 'always', overFocused: true },
      ),
    );
  });

  return (
    <View testID="desktop-diff-pane" style={{ flex: 1, flexDirection: 'column' }}>
      {/* Electron-aligned toolbar: scope selector (or single-file header) on left, icon-only controls on right */}
      <View
        style={{
          height: 34,
          paddingHorizontal: 10,
          borderBottomWidth: 1,
          borderBottomColor: p().divider,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
          flexShrink: 0,
        }}
      >
        <If
          when={isSingleFileView()}
          else={() => (
            <Popover
              open={ui.scopePopoverOpen()}
              placement="bottom"
              align="start"
              offset={4}
              margin={8}
              closeOnEscape
              closeOnPressOutside
              onOpenChange={e => {
                if (e.open) {
                  const idx = DIFF_SCOPES.indexOf(activeScope());
                  scopeActiveIndex.set(idx >= 0 ? idx : 0);
                }
                setUi('scopePopoverOpen', e.open);
              }}
              popupStyle={{
                ...desktopGlassPopoverStyle(10),
                width: 176,
                paddingVertical: 4,
                paddingHorizontal: 4,
                flexDirection: 'column',
                gap: 2,
              }}
              trigger={
                <Button
                  testID="desktop-diff-scope-selector"
                  accessibilityLabel={t('diffView.scope.selectorAria')}
                  style={{
                    height: 24,
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 4,
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: p().hover }}
                  activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  onPress={() => {
                    if (!ui.scopePopoverOpen()) {
                      const idx = DIFF_SCOPES.indexOf(activeScope());
                      scopeActiveIndex.set(idx >= 0 ? idx : 0);
                    }
                    setUi('scopePopoverOpen', v => !v);
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: '600', color: p().foreground }}>
                    {currentScopeLabel()}
                  </Text>
                  <Icon name="arrow-down-s" size={13} color={p().mutedForeground} />
                </Button>
              }
            >
              {(
                [
                  ['working', t('diffView.scope.changed'), () => workingFiles().length],
                  ['staged', t('diffView.scope.staged'), () => stagedFiles().length],
                  ['turn', t('diffView.scope.lastTurn'), () => turnFiles().length],
                ] as const
              ).map(([scopeId, label, countOf], idx) => {
                const selected = () => activeScope() === scopeId;
                const focused = () => scopeActiveIndex() === idx;
                return (
                  <Button
                    testID={`desktop-diff-scope-${scopeId}`}
                    style={{
                      height: 28,
                      paddingHorizontal: 8,
                      borderRadius: 6,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 6,
                      backgroundColor: focused() || selected() ? p().selection : 'transparent',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: focused() || selected() ? p().selection : p().hover }}
                    onMouseEnter={() => scopeActiveIndex.set(idx)}
                    onPress={() => {
                      setUi('scopePopoverOpen', false);
                      desktopUpdateDiffTabScope(props.tab.id, scopeId);
                    }}
                  >
                    <View style={{ width: 14, alignItems: 'center', justifyContent: 'center' }}>
                      <If when={selected()}>
                        <Icon name="check" size={13} color={p().foreground} />
                      </If>
                    </View>
                    <Text style={{ flex: 1, fontSize: 12, color: p().foreground }}>{label}</Text>
                    <Text style={{ fontSize: 11, color: p().mutedForeground }}>{countOf()}</Text>
                  </Button>
                );
              })}
            </Popover>
          )}
        >
          <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <If when={!!activeFileItem()}>
              <Text
                style={{
                  width: 14,
                  textAlign: 'center',
                  fontSize: 11,
                  fontWeight: '600',
                  color: diffStatusColor(activeFileItem()!.statusCode, p()),
                }}
              >
                {activeFileItem()!.statusCode}
              </Text>
              <NativeFileTypeIcon path={activeFileItem()!.path} size={13} />
            </If>
            <Text
              style={{
                flex: 1,
                fontSize: 12,
                color: p().foreground,
                numberOfLines: 1,
                textOverflow: 'ellipsis-middle',
              }}
            >
              {activeFileItem()?.path || props.tab.path || props.tab.directory}
            </Text>
            <DiffStatBadges
              insertions={activeFileItem()?.insertions ?? 0}
              deletions={activeFileItem()?.deletions ?? 0}
            />
          </View>
        </If>

        {/* Right side: icon-only buttons matching Electron DiffView toolbar */}
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 }}>
          <If when={isSingleFileView() && !!activeFileItem()}>
            <WorkbenchIconButton
              testID="desktop-diff-open-file"
              accessibilityLabel={t('diffView.actions.openFilePreview')}
              onPress={() => {
                const cur = activeFileItem();
                if (cur) openFileInWorkbench(cur);
              }}
            >
              <Icon name="eye" size={14} color={p().mutedForeground} />
            </WorkbenchIconButton>
          </If>
          <If when={!isSingleFileView() && scopedFiles().length > 1}>
            <WorkbenchIconButton
              testID="desktop-diff-toggle-expand"
              accessibilityLabel={
                ui.expandedPath() ? t('diffView.actions.collapseAll') : t('diffView.actions.expandAll')
              }
              onPress={() => {
                setUi('expandedPath', ui.expandedPath() ? null : (scopedFiles()[0]?.path ?? null));
              }}
            >
              <Icon
                name={ui.expandedPath() ? 'contract-up-down' : 'expand-up-down'}
                size={14}
                color={p().mutedForeground}
              />
            </WorkbenchIconButton>
          </If>
          <If when={activeScope() !== 'turn' && scopedFiles().length > 0}>
            <WorkbenchIconButton
              testID="desktop-diff-full-files"
              selected={ui.loadFullFiles()}
              accessibilityLabel={
                ui.loadFullFiles()
                  ? t('diffView.actions.disableFullFiles')
                  : t('diffView.actions.loadFullFiles')
              }
              onPress={() => setUi('loadFullFiles', v => !v)}
            >
              <Icon
                name="file-download"
                size={14}
                color={ui.loadFullFiles() ? p().foreground : p().mutedForeground}
              />
            </WorkbenchIconButton>
          </If>
          <If when={scopedFiles().length > 0}>
            <WorkbenchIconButton
              testID="desktop-diff-wrap-toggle"
              selected={ui.wrapLines()}
              accessibilityLabel={
                ui.wrapLines()
                  ? t('diffView.actions.disableLineWrap')
                  : t('diffView.actions.enableLineWrap')
              }
              onPress={() => setUi('wrapLines', v => !v)}
            >
              <Icon
                name="text-wrap"
                size={14}
                color={ui.wrapLines() ? p().foreground : p().mutedForeground}
              />
            </WorkbenchIconButton>
            <WorkbenchIconButton
              testID="desktop-diff-layout-toggle"
              accessibilityLabel={
                ui.layout() === 'split'
                  ? t('settings.yuri.visual.option.diffLayout.inline.label')
                  : t('settings.yuri.visual.option.diffLayout.sideBySide.label')
              }
              onPress={toggleLayout}
            >
              <Icon
                name={ui.layout() === 'split' ? 'align-justify' : 'layout-column'}
                size={14}
                color={p().mutedForeground}
              />
            </WorkbenchIconButton>
          </If>
          <WorkbenchIconButton
            testID="desktop-diff-refresh"
            accessibilityLabel={t('filesView.tree.actions.refreshTitle')}
            onPress={() => {
              diffRefreshSpin.set(diffRefreshSpin() + 1);
              refreshActive();
            }}
          >
            <DesktopSpringRefreshIcon
              size={13}
              color={p().mutedForeground}
              spinning={isAnyLoading}
              spinTrigger={diffRefreshSpin}
            />
          </WorkbenchIconButton>
        </View>
      </View>

      {/* Main diff body */}
      <If when={scopedFiles().length === 0}>
        <If
          when={statusQuery.isFetching() || turnQuery.isFetching()}
          else={() => (
            <If
              when={activeScope() === 'turn'}
              else={() => <DesktopGitCleanEmpty testID="desktop-diff-clean-empty" />}
            >
              <WorkbenchCenterState padding={20} text={t('diffView.state.noLastTurnChanges')} />
            </If>
          )}
        >
          <WorkbenchCenterState spinner />
        </If>
      </If>

      <If when={scopedFiles().length > 0 && isSingleFileView()}>
        <Each of={activeFileItem() ? [activeFileItem()!] : []} key={item => `${activeScope()}:${item.path}`}>
          {itemAccessor => renderDiffBody(itemAccessor)}
        </Each>
      </If>

      <If when={scopedFiles().length > 0 && !isSingleFileView()}>
        <View style={{ flex: 1, flexDirection: 'column' }}>
          <If when={splitFileGroups().upper.length > 0}>
            <Scroll
              style={
                splitFileGroups().expanded
                  ? { maxHeight: Math.min(192, splitFileGroups().upper.length * 32), flexShrink: 0 }
                  : { flex: 1 }
              }
            >
              <Each of={splitFileGroups().upper} key={item => item.path}>
                {itemAccessor => renderFileHeaderRow(itemAccessor, () => ui.expandedPath() === itemAccessor().path)}
              </Each>
            </Scroll>
          </If>

          <If when={!!splitFileGroups().expanded}>
            <Each
              of={splitFileGroups().expanded ? [splitFileGroups().expanded!] : []}
              key={item => `${activeScope()}:${turnSourceKey()}:${item.path}`}
            >
              {itemAccessor => renderDiffBody(itemAccessor)}
            </Each>
          </If>

          <If when={splitFileGroups().lower.length > 0}>
            <Scroll
              style={{
                maxHeight: Math.min(160, splitFileGroups().lower.length * 32),
                flexShrink: 0,
                borderTopWidth: 1,
                borderTopColor: p().divider,
              }}
            >
              <Each of={splitFileGroups().lower} key={item => item.path}>
                {itemAccessor => renderFileHeaderRow(itemAccessor, () => false)}
              </Each>
            </Scroll>
          </If>
        </View>
      </If>
    </View>
  );
}

const LazyDesktopChat = createLazyComponent<DesktopChatProps>(() =>
  import('./desktop-chat').then(m => m.DesktopChat),
);

function DesktopChatTabContent(props: {
  tab: Extract<DesktopContextTab, { kind: 'chat' }>;
  active: () => boolean;
}) {
  const { desktopState, desktopUpdateContextTabTitle } = useDesktopWindowActions();
  return (
    <View testID={`desktop-context-chat-${props.tab.target.id}`} style={{ flex: 1, minWidth: 0 }}>
      <LazyDesktopChat
        target={props.tab.target}
        active={() => desktopState.contextPanelOpen() && props.active()}
        contextPanel
        onTitleChange={title => desktopUpdateContextTabTitle(props.tab.id, title)}
      />
    </View>
  );
}

function extractHttpOrigin(raw: string): string | undefined {
  const m = /^(https?:\/\/(?:\[[a-fA-F0-9:]+\]|[^/?#:\s]+)(?::[0-9]{1,5})?)(?:[/?#]|$)/i.exec(raw.trim());
  return m?.[1];
}

function DesktopBrowserTabContent(props: {
  tab: DesktopBrowserContextTab;
}) {
  const { desktopState, desktopUpdateBrowserTabUrl } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const tabId = props.tab.id;
  const proxyOwner = `desktop-browser-${generateId()}`;
  const liveTab = computed(
    () =>
      (desktopState.contextTabs().find(
        item => item.id === tabId && item.kind === 'browser',
      ) as DesktopBrowserContextTab | undefined) ?? props.tab,
  );
  const effectiveRemote = computed(
    () => liveTab().remote ?? desktopState.activeChat()?.remote ?? desktopState.draftRemoteProject()?.remote,
  );
  const connKey = computed(desktopConnKey);
  const remoteScopeKey = computed(() => desktopRemoteTargetKey(effectiveRemote()));

  const initialUrl = props.tab.url ? normalizeDesktopBrowserUrl(props.tab.url) : '';
  const [browser, setBrowser] = createStore({
    addressInput: initialUrl,
    currentUrl: initialUrl,
    resolvedSrc: '',
    allowOrigin: undefined as string | undefined,
    resolving: false,
    reloadNonce: 0,
    rebindNonce: 0,
    loadError: '',
  });

  let activeProxy: {
    scopeKey: string;
    proxyOrigin: string;
    targetOrigin: string;
  } | null = null;
  let resolveSeq = 0;
  let lastRebindNonce = 0;
  let lastHandledTabUrl = initialUrl;
  let lastHandledNavNonce = props.tab.navigationNonce ?? 0;
  let navSyncedUrl = '';

  const releaseProxy = () => {
    if (!activeProxy) return;
    activeProxy = null;
    void native('desktop.browserProxy.release', { owner: proxyOwner }).catch(() => {});
  };

  cleanup(() => {
    resolveSeq += 1;
    releaseProxy();
  });

  // React to external tab navigation updates (e.g. clicking another local-service link in chat).
  effect(() => {
    const tab = liveTab();
    const nextUrl = tab.url ? normalizeDesktopBrowserUrl(tab.url) : '';
    const nextNonce = tab.navigationNonce ?? 0;
    if (nextUrl === navSyncedUrl && nextNonce === lastHandledNavNonce) {
      navSyncedUrl = '';
      lastHandledTabUrl = nextUrl;
      return;
    }
    if (nextUrl === lastHandledTabUrl && nextNonce === lastHandledNavNonce) return;
    lastHandledTabUrl = nextUrl;
    lastHandledNavNonce = nextNonce;
    setBrowser(prev => ({
      loadError: '',
      addressInput: nextUrl,
      currentUrl: nextUrl,
      reloadNonce: prev.reloadNonce + 1,
    }));
  });

  // Resolve target URL: local machine loopback loads directly; Relay / SSH / LAN / Remote Host
  // loopback URLs are proxied over Host `/api/gui-network/ws` onto a local ephemeral loopback port.
  effect(() => {
    const displayUrl = browser.currentUrl();
    const scope = app.runtimeScope();
    const conn = app.connection();
    const remote = effectiveRemote();
    const currentScopeKey = `${connKey()}|${remoteScopeKey()}|${scope?.hostID ?? ''}|${scope?.lease ?? ''}`;
    const rebindToken = browser.rebindNonce();
    void browser.reloadNonce();

    const seq = ++resolveSeq;
    if (!displayUrl) {
      releaseProxy();
      setBrowser({ resolvedSrc: '', allowOrigin: undefined, resolving: false, loadError: '' });
      return;
    }

    const loopback = parseLoopbackHttpUrl(displayUrl);
    if (!loopback) {
      releaseProxy();
      setBrowser({
        resolvedSrc: displayUrl,
        allowOrigin: extractHttpOrigin(displayUrl),
        resolving: false,
        loadError: '',
      });
      return;
    }

    if (isDesktopLocalMachineConnection(conn, remote)) {
      releaseProxy();
      setBrowser({
        resolvedSrc: loopback.href,
        allowOrigin: undefined,
        resolving: false,
        loadError: '',
      });
      return;
    }

    // Fast path: reuse existing loopback proxy listener when navigating within the same origin.
    if (
      activeProxy &&
      activeProxy.scopeKey === currentScopeKey &&
      rebindToken === lastRebindNonce
    ) {
      const reused = mapDisplayUrlToProxyUrl(
        loopback.href,
        activeProxy.proxyOrigin,
        activeProxy.targetOrigin,
      );
      if (reused) {
        setBrowser({
          resolvedSrc: reused,
          allowOrigin: undefined,
          resolving: false,
          loadError: '',
        });
        return;
      }
    }
    lastRebindNonce = rebindToken;

    if (!scope) {
      setBrowser({
        resolvedSrc: '',
        allowOrigin: undefined,
        resolving: false,
        loadError: t('contextPanel.preview.proxyError'),
      });
      return;
    }

    setBrowser({ resolving: true, loadError: '' });
    void native('desktop.browserProxy.resolve', {
      url: loopback.href,
      expectedHost: scope,
      owner: proxyOwner,
      ...(remote ? { remote } : {}),
    })
      .then(raw => {
        if (seq !== resolveSeq) return;
        const res = record(raw);
        const mode = text(res.mode);
        const proxyUrl = text(res.proxyUrl);
        const proxyOrigin = text(res.proxyOrigin);
        const targetOrigin = text(res.targetOrigin);
        if (!proxyUrl) {
          setBrowser({
            resolvedSrc: '',
            allowOrigin: undefined,
            resolving: false,
            loadError: t('contextPanel.preview.proxyError'),
          });
          return;
        }
        if (mode === 'proxy' && proxyOrigin && targetOrigin) {
          activeProxy = { scopeKey: currentScopeKey, proxyOrigin, targetOrigin };
        } else {
          activeProxy = null;
        }
        setBrowser({
          resolvedSrc: proxyUrl,
          allowOrigin: undefined,
          resolving: false,
          loadError: '',
        });
      })
      .catch(() => {
        if (seq !== resolveSeq) return;
        activeProxy = null;
        setBrowser({
          resolvedSrc: '',
          allowOrigin: undefined,
          resolving: false,
          loadError: t('contextPanel.preview.proxyError'),
        });
      });
  });

  const navigate = (raw?: string) => {
    const target = normalizeDesktopBrowserUrl(raw ?? browser.addressInput());
    lastHandledTabUrl = target;
    setBrowser(prev => ({
      loadError: '',
      addressInput: target,
      currentUrl: target,
      reloadNonce: prev.reloadNonce + 1,
    }));
    desktopUpdateBrowserTabUrl(tabId, target);
  };

  const reload = () => {
    if (!browser.currentUrl()) return;
    setBrowser(prev => ({
      loadError: '',
      reloadNonce: prev.reloadNonce + 1,
      rebindNonce: prev.rebindNonce + 1,
    }));
  };

  return (
    <View testID="desktop-browser-pane" style={{ flex: 1, flexDirection: 'column' }}>
      <View
        style={{
          height: 36,
          paddingHorizontal: 8,
          borderBottomWidth: 1,
          borderBottomColor: p().divider,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
        }}
      >
        <WorkbenchIconButton
          accessibilityLabel={t('contextPanel.preview.actions.reload')}
          onPress={reload}
        >
          <Icon name="refresh" size={13} color={p().mutedForeground} />
        </WorkbenchIconButton>
        <Input
          testID="desktop-browser-address-input"
          value={browser.addressInput()}
          onChange={e => setBrowser('addressInput', e.value)}
          onSubmit={() => navigate()}
          placeholder="http://localhost:3000"
          accessibilityLabel={t('contextPanel.browser.addressAria')}
          style={{
            flex: 1,
            height: 26,
            paddingHorizontal: 10,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: p().border,
            backgroundColor: p().muted,
            color: p().foreground,
            fontSize: 12,
          }}
        />
        <If when={!!browser.currentUrl()}>
          <WorkbenchIconButton
            accessibilityLabel={t('contextPanel.preview.actions.openExternal')}
            onPress={() => {
              const externalUrl =
                (activeProxy && browser.resolvedSrc()) || browser.currentUrl();
              if (externalUrl) void openUrl(externalUrl).catch(() => {});
            }}
          >
            <Icon name="external-link" size={13} color={p().mutedForeground} />
          </WorkbenchIconButton>
        </If>
      </View>

      <If
        when={!!browser.currentUrl()}
        else={() => (
          <View
            style={{
              flex: 1,
              alignItems: 'center',
              justifyContent: 'center',
              padding: 24,
              gap: 8,
            }}
          >
            <Icon name="global" size={28} color={p().mutedForeground} />
            <Text style={{ fontSize: 14, fontWeight: '500', color: p().foreground }}>
              {t('contextPanel.browser.empty')}
            </Text>
            <Text
              style={{
                fontSize: 12,
                color: p().mutedForeground,
                maxWidth: 320,
                textAlign: 'center',
              }}
            >
              {t('contextPanel.browser.emptyHint')}
            </Text>
          </View>
        )}
      >
        <View style={{ flex: 1, position: 'relative' }}>
          <If when={browser.resolving()}>
            <WorkbenchCenterState spinner text={t('contextPanel.preview.loading')} />
          </If>
          <If when={!browser.resolving() && !!browser.resolvedSrc()}>
            <Each of={[`${browser.resolvedSrc()}#${browser.reloadNonce()}`]} key={item => item}>
              {() => (
                <WebView
                  src={browser.resolvedSrc()}
                  allowOrigin={browser.allowOrigin()}
                  style={{ flex: 1, width: '100%', height: '100%' }}
                  onNavigationStateChange={e => {
                    if (!e.url) return;
                    const mapped = activeProxy
                      ? mapBrowserProxyUrlToDisplay(
                          e.url,
                          activeProxy.proxyOrigin,
                          activeProxy.targetOrigin,
                        )
                      : null;
                    const display = mapped ?? (activeProxy ? null : e.url);
                    if (display && display !== untracked(browser.addressInput)) {
                      navSyncedUrl = display;
                      setBrowser('addressInput', display);
                      desktopUpdateBrowserTabUrl(tabId, display);
                    }
                  }}
                  onError={() => setBrowser('loadError', t('common.unavailable'))}
                />
              )}
            </Each>
          </If>
          <If when={!browser.resolving() && !!browser.loadError()}>
            <View
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                backgroundColor: p().background,
              }}
            >
              <DesktopFilePreviewError
                testID="desktop-browser-preview-error"
                message={browser.loadError()}
                retryLabel={t('contextPanel.preview.actions.retry')}
                onRetry={reload}
              />
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

const TAB_KIND_ICON = {
  diff: 'arrow-left-right',
  context: 'file-list-2',
  browser: 'global',
  btw: 'chat-thread',
  chat: 'chat-3',
} as const;

export function DesktopWorkbench() {
  const {
    desktopCloseContextTab,
    desktopCurrentDirectory,
    desktopOpenContextTab,
    desktopOpenRightSidebar,
    desktopSelectContextTab,
    desktopState,
    schedulePersistDesktopLayout,
  } = useDesktopWindowActions();
  const windows = platform.os === 'windows';
  const p = () => desktopPalette();
  const ownerWindowId = useDesktopWindowState().windowId;
  const connKey = computed(desktopConnKey);
  const directory = computed(() => desktopCurrentDirectory(app.projects()));
  const workspaceDirectories = computed(() =>
    resolveDesktopGitWorkspaceDirectories({
      activeChat: desktopState.activeChat(),
      draftDirectory: desktopState.draftDirectory(),
      draftProject: desktopState.draftProject(),
      draftRemoteProject: desktopState.draftRemoteProject(),
      activeProjectId: desktopState.activeProjectId(),
      serverActiveProjectId: app.activeProjectId(),
      projects: app.projects(),
      sessions: app.sessions(),
      fallbackDirectory: directory(),
    }),
  );
  const activeRemote = computed(() => desktopState.activeChat()?.remote ?? desktopState.draftRemoteProject()?.remote);
  const remoteScopeKey = computed(() => desktopRemoteTargetKey(activeRemote()));
  const tabs = () => desktopState.contextTabs();
  const activeTab = computed(() => {
    const id = desktopState.activeContextTabId();
    return tabs().find(item => item.id === id) ?? tabs().at(-1) ?? null;
  });
  // When the outer workbench panel is closed (`!contextPanelOpen`), keep the last inner
  // split visibility frozen so closing/reopening the panel across session switches does not
  // toggle inner `ResizablePanel`s to `display: none` and trigger full DiffView re-layouts.
  const lastOpenShowDocPane = signal(untracked(() => activeTab() !== null));
  const lastOpenShowRightRail = signal(untracked(() => desktopState.rightSidebarOpen()));
  effect(() => {
    if (!desktopState.contextPanelOpen()) return;
    const nextDoc = activeTab() !== null;
    const nextRail = desktopState.rightSidebarOpen();
    untracked(() => {
      if (lastOpenShowDocPane() !== nextDoc) lastOpenShowDocPane.set(nextDoc);
      if (lastOpenShowRightRail() !== nextRail) lastOpenShowRightRail.set(nextRail);
    });
  });
  const showDocPane = () => (desktopState.contextPanelOpen() ? activeTab() !== null : lastOpenShowDocPane());
  const showRightRail = () =>
    desktopState.contextPanelOpen() ? desktopState.rightSidebarOpen() : lastOpenShowRightRail();
  const workbenchBodyWidth = signal(0);
  const rightRailBounds = computed(() =>
    resolveDesktopBoundedPanelExtent({
      desired: desktopState.rightSidebarWidth(),
      minSize: DESKTOP_GEOMETRY.rightSidebarMinWidth,
      maxSize: DESKTOP_GEOMETRY.rightSidebarMaxWidth,
      containerSize: workbenchBodyWidth(),
      siblingMinSize: 240,
    }),
  );
  const filesMounted = signal(untracked(desktopState.rightSidebarTab) === 'files');
  const gitMounted = signal(untracked(desktopState.rightSidebarTab) === 'git');
  effect(() => {
    const tab = desktopState.rightSidebarTab();
    if (tab === 'files' && !untracked(filesMounted)) filesMounted.set(true);
    else if (tab === 'git' && !untracked(gitMounted)) gitMounted.set(true);
  });

  // Bounded LRU warm pool for diff/file workbench tabs across session switches so
  // switching sessions does not tear down and re-parse native DiffView/Editor subtrees.
  const retainedTabsPool = signal<DesktopRetainedWorkbenchTabPoolState>(
    untracked(() =>
      reconcileDesktopRetainedWorkbenchTabs(
        EMPTY_DESKTOP_RETAINED_WORKBENCH_TAB_POOL,
        desktopState.contextTabs(),
        activeTab()?.id ?? null,
        DESKTOP_RETAINED_WORKBENCH_INACTIVE_MAX,
      ),
    ),
  );
  const retainedTabEntries = computed(() => retainedTabsPool().rendered);
  let lastPoolConnKey = untracked(connKey);
  let lastPoolActiveId: string | null = untracked(() => activeTab()?.id ?? null);
  effect(() => {
    const nextConn = connKey();
    const currentTabs = tabs();
    const nextActiveId = activeTab()?.id ?? null;
    untracked(() => {
      const base =
        nextConn !== lastPoolConnKey
          ? EMPTY_DESKTOP_RETAINED_WORKBENCH_TAB_POOL
          : retainedTabsPool();
      lastPoolConnKey = nextConn;
      const nextPool = reconcileDesktopRetainedWorkbenchTabs(
        base,
        currentTabs,
        lastPoolActiveId,
        DESKTOP_RETAINED_WORKBENCH_INACTIVE_MAX,
      );
      lastPoolActiveId = nextActiveId;
      if (nextPool !== retainedTabsPool()) retainedTabsPool.set(nextPool);
    });
  });
  cleanup(
    registerDesktopLifecycleHooks({
      onContextTabClose: (windowId, tabId) => {
        if (windowId !== ownerWindowId) return;
        const prev = untracked(retainedTabsPool);
        const next = evictDesktopRetainedWorkbenchTab(prev, tabId);
        if (next !== prev) retainedTabsPool.set(next);
      },
      onHostReset: windowId => {
        if (windowId !== ownerWindowId) return;
        retainedTabsPool.set(EMPTY_DESKTOP_RETAINED_WORKBENCH_TAB_POOL);
      },
    }),
  );

  return (
    <View
      testID="desktop-workbench"
      onFocusIn={() => {
        setDesktopTerminalFocused(false, ownerWindowId);
        desktopClearSidebarEnterRename(ownerWindowId);
      }}
      onPressDown={() => {
        setDesktopTerminalFocused(false, ownerWindowId);
        desktopClearSidebarEnterRename(ownerWindowId);
      }}
      style={{
        flex: 1,
        height: '100%',
        paddingTop: windows ? DESKTOP_GEOMETRY.headerHeight + 6 : 6,
        paddingBottom: 8,
        paddingLeft: 4,
        paddingRight: 8,
        backgroundColor: p().background,
      }}
    >
      <View
        style={{
          flex: 1,
          ...desktopElevatedPaneStyle(14),
          overflow: 'hidden',
          flexDirection: 'column',
        }}
      >
        <View
          desktop={{ windowDrag: !windows }}
          style={{
            height: 36,
            flexShrink: 0,
            paddingLeft:
              !windows && desktopState.contextPanelExpanded() && !desktopState.sidebarOpen()
                ? desktopLeftControlsClearance()
                : 8,
            paddingRight: 8,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <Scroll horizontal style={{ flex: 1, height: 30 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <Each of={tabs()} key={tab => tab.id}>
                {tabAccessor => {
                  const tab = () => tabAccessor();
                  const selected = () => activeTab()?.id === tab().id;
                  return (
                    <View
                      desktop={{ windowDrag: false }}
                      style={{
                        height: 26,
                        paddingLeft: 8,
                        paddingRight: 4,
                        borderRadius: 6,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 5,
                        backgroundColor: selected() ? p().selection : 'transparent',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{ backgroundColor: selected() ? p().selection : p().hover }}
                    >
                      <Button
                        style={{ flexDirection: 'row', alignItems: 'center', gap: 5, ...DESKTOP_BTN_TRANSITION }}
                        onPress={() => desktopSelectContextTab(tab().id)}
                      >
                        <If
                          when={tab().kind === 'file'}
                          else={() => (
                            <Icon
                              name={TAB_KIND_ICON[tab().kind as Exclude<DesktopContextTab['kind'], 'file'>]}
                              size={12}
                              color={selected() ? p().foreground : p().mutedForeground}
                            />
                          )}
                        >
                          <NativeFileTypeIcon
                            path={(tab() as Extract<DesktopContextTab, { kind: 'file' }>).path}
                            size={13}
                          />
                        </If>
                        <Text
                          style={{
                            fontSize: 12,
                            color: selected() ? p().foreground : p().mutedForeground,
                            maxWidth: 140,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {tab().title}
                        </Text>
                      </Button>
                      <WorkbenchIconButton
                        size={18}
                        radius={4}
                        accessibilityLabel={t('contextPanel.tab.closeTabAria', { label: tab().title })}
                        onPress={() => desktopCloseContextTab(tab().id)}
                      >
                        <Icon name="close" size={11} color={p().mutedForeground} />
                      </WorkbenchIconButton>
                    </View>
                  );
                }}
              </Each>
            </View>
          </Scroll>

          <View desktop={{ windowDrag: false }} style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            <View
              style={{
                height: 26,
                borderRadius: 8,
                padding: 2,
                gap: 2,
                backgroundColor: desktopGlassInsetFill(),
                flexDirection: 'row',
                alignItems: 'center',
              }}
            >
              {(
                [
                  ['git', 'git-branch', t('layout.rightSidebar.git')],
                  ['files', 'list-unordered', t('layout.rightSidebar.files')],
                ] as const
              ).map(([tabId, icon, label]) => {
                const active = () => showRightRail() && desktopState.rightSidebarTab() === tabId;
                return (
                  <Button
                    testID={`desktop-right-rail-${tabId}`}
                    accessibilityLabel={label}
                    style={{
                      width: 26,
                      height: 22,
                      borderRadius: 6,
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor: active() ? p().selection : 'transparent',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: p().hover }}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                    onPress={() => desktopOpenRightSidebar(tabId)}
                  >
                    <Icon
                      name={icon}
                      size={14}
                      color={active() ? p().foreground : p().mutedForeground}
                    />
                  </Button>
                );
              })}
            </View>

            <WorkbenchIconButton
              testID="desktop-workbench-expand"
              size={26}
              accessibilityLabel={
                desktopState.contextPanelExpanded()
                  ? t('contextPanel.actions.collapsePanel')
                  : t('contextPanel.actions.expandPanel')
              }
              onPress={() => {
                desktopState.contextPanelExpanded.set(!desktopState.contextPanelExpanded());
              }}
            >
              <Icon
                name={desktopState.contextPanelExpanded() ? 'collapse-diagonal' : 'expand-diagonal'}
                size={14}
                color={p().mutedForeground}
              />
            </WorkbenchIconButton>

            <Button
              testID="desktop-workbench-close"
              accessibilityLabel={t('contextPanel.actions.closePanel')}
              style={{
                width: 26,
                height: 26,
                borderRadius: 7,
                alignItems: 'center',
                justifyContent: 'center',
                ...desktopSpringTransition(),
              }}
              hoverStyle={windows ? { backgroundColor: p().hover } : desktopCloseButtonHoverStyle(false)}
              activeStyle={windows ? DESKTOP_SOLID_ACTIVE_STYLE : DESKTOP_CLOSE_ACTIVE_STYLE}
              onPress={() => {
                dismissDesktopSelection();
                batch(() => {
                  desktopState.contextPanelOpen.set(false);
                  desktopState.contextPanelExpanded.set(false);
                });
                schedulePersistDesktopLayout();
              }}
            >
              <Icon name={windows ? 'layout-right' : 'close'} size={14} color={p().mutedForeground} />
            </Button>
          </View>
        </View>

        <View
          style={{ flex: 1, flexDirection: 'row', minWidth: 0, overflow: 'hidden' }}
          onLayout={e => {
            if (!untracked(desktopState.contextPanelOpen)) return;
            const nextWidth = Math.round(e.bounds.size.width);
            if (nextWidth > 0 && nextWidth !== untracked(workbenchBodyWidth)) {
              workbenchBodyWidth.set(nextWidth);
            }
          }}
        >
          <ResizablePanelGroup
            axis="horizontal"
            style={{ flex: 1 }}
            handleClass={DESKTOP_SPLIT_HANDLE_CLASS}
            handleThumbClass={DESKTOP_SPLIT_THUMB_CLASS}
          >
            <ResizablePanel visible={showDocPane()} minSize={showRightRail() ? rightRailBounds().siblingMinSize : 240}>
              <View style={{ flex: 1, position: 'relative' }}>
                <Each
                  of={retainedTabEntries()}
                  key={tab => {
                    const remoteGen =
                      tab.kind === 'diff'
                        ? (tab.remote?.scopeGeneration ?? '')
                        : tab.kind === 'chat'
                          ? (tab.target.remote?.scopeGeneration ?? '')
                          : '';
                    return remoteGen ? `${connKey()}:${tab.id}:gen:${remoteGen}` : `${connKey()}:${tab.id}`;
                  }}
                >
                  {tabAccessor => {
                    const tab = () => tabAccessor();
                    const selected = () => desktopState.contextPanelOpen() && activeTab()?.id === tab().id;
                    let lastW = 0;
                    let lastH = 0;
                    return (
                      <View
                        accessibilityElementsHidden={!selected()}
                        onLayout={e => {
                          if (untracked(selected) && e.bounds.size.width > 0 && e.bounds.size.height > 0) {
                            lastW = e.bounds.size.width;
                            lastH = e.bounds.size.height;
                          }
                        }}
                        style={
                          selected()
                            ? {
                                position: 'absolute',
                                top: 0,
                                left: 0,
                                right: 0,
                                bottom: 0,
                                visibility: 'visible',
                                zIndex: 1,
                                pointerEvents: 'auto',
                              }
                            : {
                                position: 'absolute',
                                top: 0,
                                left: 0,
                                ...(lastW > 0 && lastH > 0
                                  ? { width: lastW, height: lastH }
                                  : { right: 0, bottom: 0 }),
                                visibility: 'hidden',
                                zIndex: 0,
                                pointerEvents: 'none',
                              }
                        }
                      >
                        <If when={tab().kind === 'file'}>
                          <DesktopFileTabContent
                            tab={tab() as Extract<DesktopContextTab, { kind: 'file' }>}
                            active={selected}
                          />
                        </If>
                        <If when={tab().kind === 'diff'}>
                          <DesktopDiffTabContent
                            tab={tab() as Extract<DesktopContextTab, { kind: 'diff' }>}
                            active={selected}
                          />
                        </If>
                        <If when={tab().kind === 'context'}>
                          <DesktopContextUsagePane
                            tab={tab() as Extract<DesktopContextTab, { kind: 'context' }>}
                            active={selected}
                          />
                        </If>
                        <If when={tab().kind === 'browser'}>
                          <DesktopBrowserTabContent tab={tab() as Extract<DesktopContextTab, { kind: 'browser' }>} />
                        </If>
                        <If when={tab().kind === 'btw'}>
                          <DesktopBtwTabContent
                            tab={tab() as Extract<DesktopContextTab, { kind: 'btw' }>}
                            active={selected}
                            onOpenFile={(filePath, dir) => {
                              const activeRemote = untracked(desktopState.activeChat)?.remote;
                              desktopOpenContextTab({
                                id: `file:${filePath}`,
                                kind: 'file',
                                title: basename(filePath) || filePath,
                                directory: dir,
                                path: filePath,
                                ...(activeRemote ? { remote: activeRemote } : {}),
                              });
                            }}
                          />
                        </If>
                        <If when={tab().kind === 'chat'}>
                          <DesktopChatTabContent
                            tab={tab() as Extract<DesktopContextTab, { kind: 'chat' }>}
                            active={selected}
                          />
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </ResizablePanel>

            <ResizablePanel
              visible={showRightRail()}
              size={showDocPane() ? rightRailBounds().size : undefined}
              minSize={showDocPane() ? rightRailBounds().minSize : DESKTOP_GEOMETRY.rightSidebarMinWidth}
              maxSize={showDocPane() ? rightRailBounds().maxSize : undefined}
              fixed={showDocPane()}
              onResize={e => {
                const next = Math.round(e.size);
                if (next !== untracked(desktopState.rightSidebarWidth)) {
                  desktopState.rightSidebarWidth.set(next);
                  schedulePersistDesktopLayout();
                }
              }}
            >
              <View
                style={{
                  flex: 1,
                  backgroundColor: 'transparent',
                  borderLeftWidth: showDocPane() ? 0.5 : 0,
                  borderLeftColor: desktopGlassDividerColor(),
                }}
              >
                <View style={{ flex: 1, display: desktopState.rightSidebarTab() === 'files' ? 'flex' : 'none' }}>
                  <If when={filesMounted()}>
                    <Each of={[`${connKey()}:${remoteScopeKey()}`]} key={k => k}>
                      {() => <DesktopFilesTreePane directory={directory()} remote={activeRemote()} />}
                    </Each>
                  </If>
                </View>
                <View style={{ flex: 1, display: desktopState.rightSidebarTab() === 'git' ? 'flex' : 'none' }}>
                  <If when={gitMounted()}>
                    <DesktopGitSidebarPane
                      directory={directory()}
                      workspaceDirectories={workspaceDirectories()}
                      remote={activeRemote()}
                      visible={() =>
                        desktopState.contextPanelOpen() &&
                        desktopState.rightSidebarOpen() &&
                        desktopState.rightSidebarTab() === 'git'
                      }
                    />
                  </If>
                </View>
              </View>
            </ResizablePanel>
          </ResizablePanelGroup>
        </View>
      </View>
    </View>
  );
}
