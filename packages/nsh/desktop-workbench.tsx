import { batch, cleanup, computed, effect, Image, keymap, List, openUrl, platform, Scroll, signal, Text, token, untracked, View, WebView, windowSize, type Bounds, type JSX, type ScrollRef, type ViewRef } from 'nsh';
import {
  Button,
  DiffView,
  Editor,
  Input,
  Popover,
  ResizablePanel,
  ResizablePanelGroup,
  type DiffHunk,
  type DiffLineRange,
  type DiffViewRef,
  type EditorPosition,
  type EditorRef,
} from 'nsh/base';
import { isImageFile } from '../ui/src/lib/toolHelpers';
import { DesktopContextUsagePane } from './desktop-context-usage';
import { nativeAgentPaletteTokens, nativeAppearance, nativeChatTextStyle } from './appearance';
import { nativeDiffLayout } from './chat-changes-layout';
import {
  changeGroups,
  changesSnapshot,
  HistoricalDiffUnavailable,
  nativeChangeLocation,
  nativeSourceHunks,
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
  createKeySet,
  createMutation,
  createQuery,
  createScopeLane,
  createStore,
  queryClient,
  type ScopeLaneRequest,
} from './kit';
import { NativeMessageText } from './message-text';
import { id as generateId, list, nameOf, record, text, unwrap } from './model';
import { NativeContentImage, NativeImagePreview } from './native-image-preview';
import { createChangesOwner } from './chat-changes-owner';
import { NativeWorkspaceChanges } from './chat-changes-workspace';
import { resourceKind, type ResourceContent } from './resources-model';
import { bindResourceRead } from './resources-request';
import { createNativeSpeech, createNativeSpeechFollow, NativeSpeechAction } from './speech';
import { native, query, sessionPath } from './runtime';
import { app, run } from './state';
import {
  desktopBumpGitStatus,
  desktopCloseContextTab,
  desktopCurrentDirectory,
  desktopOpenContextTab,
  desktopOpenFileDiff,
  desktopOpenRightSidebar,
  desktopOpenSession,
  desktopOpenSettings,
  desktopShowToast,
  desktopState,
  desktopUpdateDiffTabScope,
  schedulePersistDesktopLayout,
  useDesktopWindowState,
  type DesktopContextTab,
  type DesktopDiffContextTab,
  type DesktopDiffScope,
} from './desktop-state';
import { setDesktopTerminalFocused } from './desktop-shortcuts';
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
  desktopIconSpringHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import { DESKTOP_GEOMETRY, desktopGlassPopoverStyle, desktopPalette } from './desktop-theme';
import { DesktopFilePreviewError } from './desktop-illustrations';
import { desktopLeftControlsClearance, DesktopWindowsWindowControls } from './desktop-titlebar';
import {
  DesktopGuiPluginSurface,
  desktopGuiPluginsAvailable,
  type DesktopGuiPluginPhase,
} from './desktop-gui-plugins';
import {
  DesktopBtwTabContent,
  desktopCanOpenBtw,
  desktopOpenBtw,
} from './desktop-btw';
import {
  anchorBoundsFromEditorRange,
  createDesktopTextSelectionController,
  DESKTOP_SELECTION_CLEAR_DELAY_MS,
  DESKTOP_SELECTION_MENU_RELEASE_DELAY_MS,
  DesktopSelectionActionMenu,
  DesktopSelectionActionPill,
  desktopAddConversationQuote,
  dismissDesktopSelection,
  formatCodeSelectionQuote,
  normalizeEditorSelectionRange,
  registerDesktopSelection,
  unregisterDesktopSelection,
} from './desktop-selection';

function desktopEditorFontSize(): number {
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

function preferredDiffLayout(): 'unified' | 'split' {
  return nativeDiffLayout(nativeAppearance.current()?.diffLayoutPreference, windowSize().width, false);
}

function basename(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function guessLanguage(filePath: string): string | undefined {
  const ext = filePath.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'ts':
    case 'tsx':
      return 'tsx';
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return 'javascript';
    case 'rs':
      return 'rust';
    case 'swift':
      return 'swift';
    case 'py':
      return 'python';
    case 'go':
      return 'go';
    case 'json':
      return 'json';
    case 'md':
    case 'markdown':
      return 'markdown';
    case 'css':
      return 'css';
    case 'html':
      return 'html';
    case 'yaml':
    case 'yml':
      return 'yaml';
    case 'toml':
      return 'toml';
    case 'sh':
    case 'zsh':
    case 'bash':
      return 'bash';
    default:
      return undefined;
  }
}

type FsEntry = { name: string; path: string; isDirectory: boolean };
type FlattenedFsRow = { entry: FsEntry; depth: number; expanded: boolean };

function desktopConnKey(): string {
  const conn = app.connection();
  return conn ? `${conn.id}:${conn.url}:${conn.authorizationID ?? ''}` : 'none';
}

function compareFsName(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la === lb) return a < b ? -1 : a > b ? 1 : 0;
  return la < lb ? -1 : 1;
}

function parseFsEntries(raw: unknown): FsEntry[] {
  const res = record(raw);
  return list(res.entries ?? res.files ?? res.data)
    .map(item => ({
      name: text(item.name) || basename(text(item.path)),
      path: text(item.path),
      isDirectory: item.isDirectory === true || item.type === 'directory',
    }))
    .filter(item => !!item.path)
    .sort((a, b) => (a.isDirectory !== b.isDirectory ? (a.isDirectory ? -1 : 1) : compareFsName(a.name, b.name)));
}

function extractFileContent(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  const res = record(raw);
  if (typeof res.content === 'string') return res.content;
  if (typeof res.text === 'string') return res.text;
  if (typeof res.data === 'string') return res.data;
  if (raw !== null && raw !== undefined && typeof raw === 'object') {
    return JSON.stringify(raw, null, 2);
  }
  return '';
}

function WorkbenchIconButton(props: {
  testID?: string;
  accessibilityLabel: string;
  size?: number;
  radius?: number;
  selected?: boolean;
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
      hoverStyle={desktopIconSpringHoverStyle(props.selected ? p().selection : p().hover)}
      activeStyle={props.activeBackground ? { backgroundColor: props.activeBackground, ...DESKTOP_ICON_SPRING_ACTIVE_STYLE } : DESKTOP_ICON_SPRING_ACTIVE_STYLE}
      onPress={props.onPress}
    >
      {props.children}
    </Button>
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

function DesktopFilesTreePane(props: { directory: string }) {
  const p = () => desktopPalette();
  const lane = createScopeLane({ requireLifecycleActive: false });
  const [tree, setTree] = createStore<{ expandedChildren: Map<string, FsEntry[]>; filter: string }>({
    expandedChildren: new Map(),
    filter: '',
  });
  const expandedDirs = createKeySet<string>();
  const loadingDirs = createKeySet<string>();
  const activeTabs = createKeySet<string>(
    untracked(desktopState.activeContextTabId) ? [untracked(desktopState.activeContextTabId)!] : [],
  );

  effect(() => {
    const nextId = desktopState.activeContextTabId();
    untracked(() => {
      activeTabs.clear();
      if (nextId) activeTabs.add(nextId);
    });
  });

  const rootQuery = createQuery<FsEntry[]>({
    lane,
    key: () => (props.directory ? ['desktop-fs-list', props.directory] : null),
    initialData: [],
    keepPreviousData: false,
    staleTime: 10_000,
    queryFn: async ({ request }) =>
      parseFsEntries(await request(`/api/fs/list?path=${encodeURIComponent(props.directory)}`)),
  });

  effect(() => {
    props.directory;
    untracked(() => {
      expandedDirs.clear();
      setTree('expandedChildren', new Map());
    });
  });

  const refreshRoot = () => {
    expandedDirs.clear();
    setTree('expandedChildren', new Map());
    queryClient.invalidateQueries([lane.identityKey, 'desktop-fs-list']);
    void rootQuery.refetch(true);
  };

  async function toggleFolder(entry: FsEntry) {
    if (expandedDirs.peekHas(entry.path)) {
      expandedDirs.delete(entry.path);
      return;
    }
    if (loadingDirs.peekHas(entry.path)) return;
    const curLane = untracked(lane.lane);
    if (!curLane?.current()) return;
    const startDir = props.directory;
    loadingDirs.add(entry.path);
    try {
      const children = await queryClient.fetch<FsEntry[]>(
        [lane.identityKey, 'desktop-fs-list', entry.path],
        async () => parseFsEntries(await curLane.request(`/api/fs/list?path=${encodeURIComponent(entry.path)}`)),
        { staleTime: 10_000 },
      );
      if (!curLane.current() || props.directory !== startDir) return;
      const next = new Map(untracked(tree.expandedChildren));
      next.set(entry.path, children);
      batch(() => {
        setTree('expandedChildren', next);
        expandedDirs.add(entry.path);
      });
    } catch {
      // Ignore unreadable directories.
    } finally {
      loadingDirs.delete(entry.path);
    }
  }

  const flattened = computed<FlattenedFsRow[]>(() => {
    const q = tree.filter().trim().toLowerCase();
    const expandedSet = new Set(expandedDirs.values());
    const childrenMap = tree.expandedChildren();
    const collect = (items: FsEntry[], depth: number): FlattenedFsRow[] => {
      const out: FlattenedFsRow[] = [];
      for (const entry of items) {
        const isExpanded = entry.isDirectory && expandedSet.has(entry.path);
        const children = isExpanded ? childrenMap.get(entry.path) : undefined;
        const childRows = children ? collect(children, depth + 1) : [];
        const nameMatches = !q || entry.name.toLowerCase().includes(q);
        if (nameMatches || childRows.length > 0) {
          out.push({ entry, depth, expanded: isExpanded });
          for (const child of childRows) out.push(child);
        }
      }
      return out;
    };
    return collect(rootQuery.data() ?? [], 0);
  });

  return (
    <View testID="desktop-files-tree" style={{ flex: 1, flexDirection: 'column' }}>
      <View
        style={{
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderBottomColor: p().divider,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
        }}
      >
        <View
          style={{
            flex: 1,
            height: 28,
            paddingHorizontal: 8,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: p().divider,
            backgroundColor: p().background,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
          }}
        >
          <Icon name="search" size={13} color={p().mutedForeground} />
          <Input
            value={tree.filter()}
            onChange={e => setTree('filter', e.value)}
            placeholder={t('filesView.tree.search.placeholder')}
            style={{
              flex: 1,
              height: 26,
              color: p().foreground,
              fontSize: 12,
            }}
          />
        </View>
        <WorkbenchIconButton
          size={28}
          accessibilityLabel={t('filesView.tree.actions.refreshTitle')}
          activeBackground={p().selection}
          onPress={refreshRoot}
        >
          <DesktopSpinner name="refresh" size={14} color={p().mutedForeground} spinning={rootQuery.isFetching()} />
        </WorkbenchIconButton>
      </View>

      <If when={rootQuery.isFetching() && (rootQuery.data()?.length ?? 0) === 0}>
        <Text style={{ fontSize: 12, color: p().mutedForeground, padding: 12 }}>{t('common.loading')}</Text>
      </If>
      <If when={!!rootQuery.error()}>
        <View style={{ padding: 14, alignItems: 'center', gap: 8 }}>
          <Text style={{ fontSize: 12, color: p().mutedForeground, textAlign: 'center' }}>
            {t('native.feedback.operation')}
          </Text>
          <Button
            style={{
              height: 26,
              paddingHorizontal: 10,
              borderRadius: 6,
              backgroundColor: p().buttonSolid,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().buttonSolidHover }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={refreshRoot}
          >
            <Text style={{ fontSize: 12, color: p().foreground }}>{t('chat.questionDelegate.retry')}</Text>
          </Button>
        </View>
      </If>
      <List
        testID="desktop-files-list"
        each={flattened()}
        keyExtractor={item => item.entry.path}
        estimatedItemSize={26}
        style={{ flex: 1 }}
        contentStyle={{ paddingHorizontal: 6, paddingVertical: 4 }}
      >
        {itemAccessor => {
          const item = () => itemAccessor();
          const activeFile = () => {
            const entry = item().entry;
            return !entry.isDirectory && activeTabs.has(`file:${entry.path}`);
          };
          return (
            <Button
              style={{
                height: 26,
                flexShrink: 0,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                paddingLeft: 8 + item().depth * 14,
                paddingRight: 8,
                borderRadius: 6,
                backgroundColor: activeFile() ? p().selection : 'transparent',
              }}
              hoverStyle={{ backgroundColor: p().hover }}
              onPress={() => {
                const entry = item().entry;
                if (entry.isDirectory) {
                  void toggleFolder(entry);
                } else {
                  desktopOpenContextTab({
                    id: `file:${entry.path}`,
                    kind: 'file',
                    title: entry.name,
                    directory: props.directory,
                    path: entry.path,
                  });
                }
              }}
            >
              <If when={item().entry.isDirectory}>
                <Icon
                  name={item().expanded ? 'arrow-down-s' : 'arrow-right-s'}
                  size={13}
                  color={p().mutedForeground}
                />
                <Icon name="folder" size={14} color={p().mutedForeground} />
              </If>
              <If when={!item().entry.isDirectory}>
                <View style={{ width: 13 }} />
                <NativeFileTypeIcon path={item().entry.path} size={14} />
              </If>
              <Text style={{ fontSize: 12, color: p().foreground, flex: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                {item().entry.name}
              </Text>
            </Button>
          );
        }}
      </List>
    </View>
  );
}

function DesktopGitDirectoryChanges(props: { directory: string }) {
  const alive = createActive(undefined, false);
  const owner = createChangesOwner({ kind: 'workspace', directory: props.directory }, alive);

  return (
    <View style={{ flex: 1 }}>
      <NativeWorkspaceChanges
        owner={owner}
        active
        bottomInset={12}
        refreshRevision={() => desktopState.gitStatusRevision()}
        onSelectFile={(filePath, staged) => {
          desktopOpenFileDiff(props.directory, filePath, staged);
        }}
      />
    </View>
  );
}

function DesktopGitSidebarPane(props: { directory: string }) {
  return (
    <View testID="desktop-git-sidebar" style={{ flex: 1, flexDirection: 'column' }}>
      <If
        when={!!props.directory}
        else={() => <WorkbenchCenterState text={t('diffView.state.selectSessionDirectory')} padding={16} fontSize={12} />}
      >
        <Each of={props.directory ? [props.directory] : []} key={d => `${desktopConnKey()}:${d}`}>
          {dir => <DesktopGitDirectoryChanges directory={dir()} />}
        </Each>
      </If>
    </View>
  );
}

function DesktopFileTabContent(props: { tab: Extract<DesktopContextTab, { kind: 'file' }>; active: () => boolean }) {
  const p = () => desktopPalette();
  const lane = createScopeLane({ requireLifecycleActive: false });
  const fileKind = computed(() => resourceKind(props.tab.path));
  const isMediaImage = computed(() => fileKind() === 'image' || fileKind() === 'svg');
  const isMediaVideo = computed(() => fileKind() === 'video');
  const isNonTextBinary = computed(
    () => fileKind() === 'pdf' || fileKind() === 'audio' || fileKind() === 'binary',
  );
  const [st, setSt] = createStore<{
    content: string;
    original: string;
    previewMarkdown: boolean;
    pluginPhase: DesktopGuiPluginPhase | 'idle';
    pluginViewMode: 'preview' | 'source';
    imageLoading: boolean;
    imageError: boolean;
    imageContent: ResourceContent | null;
    videoModalOpen: boolean;
  }>({
    content: '',
    original: '',
    previewMarkdown: false,
    pluginPhase: 'idle',
    pluginViewMode: 'preview',
    imageLoading: false,
    imageError: false,
    imageContent: null,
    videoModalOpen: false,
  });

  let heldImageLease: string | undefined;
  let imageLoadRevision = 0;
  function releaseImageLease(lease: string | undefined) {
    if (!lease) return;
    void native('resources.close', { lease })
      .catch(() => {})
      .then(() => native('resources.release', { lease }))
      .catch(() => {});
  }
  function clearImagePreview() {
    imageLoadRevision += 1;
    if (heldImageLease) {
      releaseImageLease(heldImageLease);
      heldImageLease = undefined;
    }
    setSt({ imageContent: null, imageLoading: false, imageError: false });
  }
  async function loadImagePreview() {
    const filePath = props.tab.path;
    const activeLane = lane.lane();
    if (!filePath || !activeLane?.scope || !activeLane.current()) {
      setSt({ imageLoading: false, imageError: true });
      return;
    }
    const rev = ++imageLoadRevision;
    setSt({ imageLoading: true, imageError: false });
    try {
      const content = (await bindResourceRead(activeLane.scope, native)(filePath, generateId())) as ResourceContent;
      if (rev !== imageLoadRevision || !activeLane.current()) {
        releaseImageLease(content?.lease);
        return;
      }
      if (!content?.thumbnail && content?.kind !== 'video') {
        releaseImageLease(content?.lease);
        setSt({ imageLoading: false, imageError: true });
        return;
      }
      const prev = heldImageLease;
      heldImageLease = content.lease;
      setSt({ imageContent: content, imageLoading: false, imageError: false });
      if (prev && prev !== content.lease) releaseImageLease(prev);
    } catch {
      if (rev === imageLoadRevision) {
        setSt({ imageLoading: false, imageError: true });
      }
    }
  }
  cleanup(clearImagePreview);

  const fileQuery = createQuery<string>({
    lane,
    key: () =>
      props.tab.path && !isMediaImage() && !isMediaVideo() && !isNonTextBinary()
        ? ['desktop-fs-read', props.tab.directory ?? '', props.tab.path]
        : null,
    keepPreviousData: false,
    staleTime: 0,
    queryFn: async ({ request }) => {
      const params = new URLSearchParams({ path: props.tab.path });
      if (props.tab.directory) params.set('directory', props.tab.directory);
      return extractFileContent(await request(`/api/fs/read?${params.toString()}`));
    },
  });

  let lastSyncedBaseline: string | undefined;
  effect(() => {
    const path = props.tab.path;
    props.tab.directory;
    const mediaMode = isMediaImage() || isMediaVideo();
    lane.lane();
    lastSyncedBaseline = undefined;
    untracked(() => {
      setSt({ pluginPhase: 'idle', pluginViewMode: 'preview', videoModalOpen: false });
      clearImagePreview();
      if (path && mediaMode) void loadImagePreview();
    });
  });

  effect(() => {
    if (!fileQuery.isReady()) return;
    const loaded = fileQuery.data();
    if (loaded === undefined || loaded === lastSyncedBaseline) return;
    const isInitial = lastSyncedBaseline === undefined;
    lastSyncedBaseline = loaded;
    untracked(() => {
      const isClean = untracked(st.content) === untracked(st.original);
      setSt(isInitial || isClean ? { original: loaded, content: loaded } : { original: loaded });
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
      fileQuery.setData(saved);
      setSt('original', saved);
    },
  });

  const dirty = computed(() => !isMediaImage() && !isMediaVideo() && !isNonTextBinary() && st.content() !== st.original());
  const loading = () =>
    isMediaImage() || isMediaVideo()
      ? st.imageLoading()
      : isNonTextBinary()
        ? false
        : fileQuery.isLoading() || (!fileQuery.isReady() && !fileQuery.error());
  const saving = () => saveMutation.isPending();
  const isMarkdown = () => /\.(md|markdown)$/i.test(props.tab.path);
  const canTryGuiPlugin = computed(
    () => !isMediaImage() && !isMediaVideo() && !isNonTextBinary() && desktopGuiPluginsAvailable() && !!props.tab.directory && !!props.tab.path,
  );
  const pluginMatched = computed(
    () => st.pluginPhase() === 'mounted' || st.pluginPhase() === 'source',
  );
  const showGuiPluginPreview = computed(
    () =>
      canTryGuiPlugin() &&
      st.pluginPhase() !== 'unmatched' &&
      st.pluginPhase() !== 'error' &&
      st.pluginPhase() !== 'closed',
  );
  const revealLabel = () => t(platform.os === 'windows' ? 'common.revealPath.fileExplorer' : 'common.revealPath.finder');
  const revealFile = () => {
    if (!props.tab.path) return;
    void native('desktop.revealInFileManager', { path: props.tab.path }).catch(() => {});
  };
  const openFileExternally = () => {
    if (!props.tab.path) return;
    void native('desktop.openInApp', { directory: props.tab.path }).catch(() => {});
  };

  const saveFile = () => {
    if (!dirty() || saving()) return;
    saveMutation.mutate(untracked(st.content));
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
  const fileSpeech = createNativeSpeech({
    current: () => isVisibleActive() && isMarkdown(),
    operation: lane.lane,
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

  effect(() => {
    if (!isVisibleActive()) return;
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
  let editorSelectionSeq = 0;
  let editorSelectionClearTimer: ReturnType<typeof setTimeout> | undefined;
  let editorSelectionReleaseTimer: ReturnType<typeof setTimeout> | undefined;
  let editorMenuPressed = false;
  let editorClearedWhilePressed = false;
  const editorSelectionOwner = {};
  const editorSelection = signal<EditorCodeSelectionState | null>(null);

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
        unregisterDesktopSelection(editorSelectionOwner);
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
    unregisterDesktopSelection(editorSelectionOwner);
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
        desktopOpenBtw({ sessionId: active.id, directory: active.directory, quote });
      }
    } else {
      desktopAddConversationQuote(quote);
    }
  };

  const handleEditorSelectionChange = (selections: readonly { anchor: EditorPosition; head: EditorPosition }[]) => {
    const normalized = normalizeEditorSelectionRange(selections.at(-1));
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
          unregisterDesktopSelection(editorSelectionOwner);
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
        unregisterDesktopSelection(editorSelectionOwner);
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
        dismiss: () => dismissEditorSelection(false),
      });
    });
  };

  const markdownSelection = createDesktopTextSelectionController({
    allowed: () => isVisibleActive() && st.previewMarkdown() && isMarkdown(),
    canAddToChat: canSendCodeToChat,
    canAddToSideChat: canSendCodeToBtw,
    onAddToChat: markdown => {
      desktopAddConversationQuote(markdown);
    },
    onAddToSideChat: markdown => {
      const active = untracked(desktopState.activeChat);
      if (active?.kind === 'session') {
        desktopOpenBtw({ sessionId: active.id, directory: active.directory, quote: markdown });
      }
    },
  });

  effect(() => {
    const visible = isVisibleActive() && !(st.previewMarkdown() && isMarkdown()) && !loading() && !fileQuery.error();
    if (!visible) untracked(() => dismissEditorSelection(false));
  });

  cleanup(() => {
    cancelEditorSelectionTimers();
    unregisterDesktopSelection(editorSelectionOwner);
  });

  return (
    <View testID="desktop-file-editor-pane" style={{ flex: 1, flexDirection: 'column' }}>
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
        <Text style={{ fontSize: 12, color: p().mutedForeground, flex: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
          {props.tab.path}
          {dirty() ? ' •' : ''}
        </Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
          <If when={pluginMatched()}>
            <WorkbenchIconButton
              testID="desktop-file-plugin-mode-toggle"
              selected={st.pluginViewMode() === 'preview'}
              accessibilityLabel={
                st.pluginViewMode() === 'preview'
                  ? t('guiPlugins.preview.viewSource')
                  : t('contextPanel.mode.preview')
              }
              onPress={() =>
                setSt('pluginViewMode', v => (v === 'preview' ? 'source' : 'preview'))
              }
            >
              <Icon
                name={st.pluginViewMode() === 'preview' ? 'eye' : 'eye-off'}
                size={14}
                color={st.pluginViewMode() === 'preview' ? p().foreground : p().mutedForeground}
              />
            </WorkbenchIconButton>
          </If>
          <If when={isMarkdown() && !(pluginMatched() && st.pluginViewMode() === 'preview')}>
            <NativeSpeechAction
              speech={fileSpeech}
              messageID={fileSpeechID()}
              text={st.content()}
              color={p().mutedForeground}
              file
              current={() => isVisibleActive() && isMarkdown()}
            />
            <WorkbenchIconButton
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

      <If when={showGuiPluginPreview()}>
        <View
          testID="desktop-file-gui-plugin-preview"
          style={{
            flex: 1,
            display: pluginMatched() && st.pluginViewMode() === 'preview' ? 'flex' : 'none',
          }}
        >
          <DesktopGuiPluginSurface
            intent={{
              kind: 'file',
              path: props.tab.path,
              directory: props.tab.directory,
              sessionId: desktopState.activeChat()?.id,
            }}
            onPhaseChange={next => {
              setSt('pluginPhase', next);
            }}
            onViewSource={() => {
              setSt('pluginViewMode', 'source');
            }}
          />
        </View>
      </If>

      <If when={!pluginMatched() || st.pluginViewMode() === 'source'}>
        <If when={loading()}>
          <WorkbenchCenterState text={t('common.loading')} />
        </If>

        <If when={!loading() && isMediaImage()}>
          <If
            when={!st.imageError() && !!st.imageContent()?.thumbnail}
            else={() => (
              <DesktopFilePreviewError
                testID="desktop-image-preview-error"
                message={t('chat.fileAttachment.image.loadFailed')}
                retryLabel={t('chat.questionDelegate.retry')}
                onRetry={() => { void loadImagePreview(); }}
                secondaryLabel={t('filesView.binary.openSystemApp')}
                onSecondary={openFileExternally}
              />
            )}
          >
            <Scroll style={{ flex: 1 }} contentStyle={{ flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 }}>
              <NativeContentImage
                testID="desktop-file-image-preview"
                src={st.imageContent()?.thumbnail ?? ''}
                label={nameOf(props.tab.path)}
                width={st.imageContent()?.width}
                height={st.imageContent()?.height}
                frameWidth={Math.max(240, Math.min(windowSize().width - 120, 720))}
                frameHeight={Math.max(200, Math.min(windowSize().height - 200, 520))}
                thumbnailPosition="center"
                radius={8}
              />
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <If when={!!st.imageContent()?.width && !!st.imageContent()?.height}>
                  <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                    {`${st.imageContent()?.width} × ${st.imageContent()?.height}`}
                  </Text>
                </If>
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
              </View>
            </Scroll>
          </If>
        </If>

        <If when={!loading() && isMediaVideo()}>
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 }}>
            <Button
              testID="desktop-file-video-preview"
              accessibilityLabel={t('mobile.files.media.playAria')}
              style={{
                width: 72,
                height: 72,
                borderRadius: 36,
                backgroundColor: p().buttonSolid,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().buttonSolidHover }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => {
                if (st.imageContent()?.mediaUrl) {
                  setSt('videoModalOpen', true);
                } else {
                  openFileExternally();
                }
              }}
            >
              <Icon name="play" size={28} color={p().foreground} />
            </Button>
            <Text style={{ fontSize: 14, fontWeight: '500', color: p().foreground, textAlign: 'center' }}>
              {nameOf(props.tab.path)}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4 }}>
              <If when={!!st.imageContent()?.mediaUrl}>
                <Button
                  style={{
                    height: 30,
                    paddingHorizontal: 12,
                    borderRadius: 8,
                    backgroundColor: p().buttonSolid,
                    alignItems: 'center',
                    justifyContent: 'center',
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                  activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  onPress={() => setSt('videoModalOpen', true)}
                >
                  <Text style={{ fontSize: 12, color: p().foreground }}>{t('mobile.files.media.playAria')}</Text>
                </Button>
              </If>
              <Button
                style={{
                  height: 30,
                  paddingHorizontal: 12,
                  borderRadius: 8,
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
                  height: 30,
                  paddingHorizontal: 12,
                  borderRadius: 8,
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
            </View>
            <If when={st.videoModalOpen() && !!st.imageContent()?.mediaUrl}>
              <NativeImagePreview
                open={st.videoModalOpen()}
                items={[
                  {
                    kind: 'video',
                    src: '',
                    videoSrc: st.imageContent()!.mediaUrl,
                    label: nameOf(props.tab.path),
                    onOpenExternal: openFileExternally,
                  },
                ]}
                index={0}
                active={props.active()}
                current={props.active}
                identity={`workbench-video:${props.tab.path}`}
                onOpenChange={open => { if (!open) setSt('videoModalOpen', false); }}
                onClosed={() => setSt('videoModalOpen', false)}
              />
            </If>
          </View>
        </If>

        <If when={!loading() && isNonTextBinary()}>
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 10 }}>
            <NativeFileTypeIcon path={props.tab.path} size={32} />
            <Text style={{ fontSize: 14, fontWeight: '500', color: p().foreground, textAlign: 'center' }}>
              {nameOf(props.tab.path)}
            </Text>
            <Text style={{ fontSize: 12, color: p().mutedForeground, textAlign: 'center', maxWidth: 320 }}>
              {t('filesView.binary.description')}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 }}>
              <Button
                style={{
                  height: 30,
                  paddingHorizontal: 12,
                  borderRadius: 8,
                  backgroundColor: p().buttonSolid,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: p().buttonSolidHover }}
                activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                onPress={openFileExternally}
              >
                <Text style={{ fontSize: 12, color: p().foreground }}>{t('filesView.binary.openSystemApp')}</Text>
              </Button>
              <Button
                style={{
                  height: 30,
                  paddingHorizontal: 12,
                  borderRadius: 8,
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
            </View>
          </View>
        </If>

        <If when={!loading() && !isMediaImage() && !isMediaVideo() && !isNonTextBinary() && !!fileQuery.error()}>
          <DesktopFilePreviewError
            testID="desktop-file-preview-error"
            message={fileQuery.error()?.trim() || t('filesView.error.readFileFailed')}
            retryLabel={t('chat.questionDelegate.retry')}
            onRetry={() => { void fileQuery.refetch(true); }}
          />
        </If>

        <If when={!loading() && !isMediaImage() && !isMediaVideo() && !isNonTextBinary() && !fileQuery.error()}>
          <If
            when={st.previewMarkdown() && isMarkdown()}
            else={() => (
              <Editor
                ref={r => {
                  editorRef = r;
                }}
                value={st.content()}
                onChange={e => setSt('content', e.value)}
                onSelectionChange={e => handleEditorSelectionChange(e.selections)}
                onScroll={() => {
                  if (untracked(editorSelection)) dismissEditorSelection(false);
                }}
                language={guessLanguage(props.tab.path)}
                fontSize={desktopEditorFontSize()}
                lineNumbers
                style={{ flex: 1 }}
              />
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
        onDismiss={() => dismissEditorSelection(false)}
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
        onDismiss={markdownSelection.dismiss}
      />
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
  // If every entry already carries inline historical body (e.g. tool call patches) and stats, no extra list read is needed.
  const alreadyComplete =
    src.files.length > 0 &&
    src.files.every(
      f =>
        hasUsableDiffBody(f) &&
        (f.additions !== undefined || f.deletions !== undefined || f.status !== undefined),
    );
  if (alreadyComplete) return [...src.files];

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
    const rel = existing.repoRelativePath ?? existing.path;
    const fetched = fetchedByRelPath.get(rel) ?? fetchedByRelPath.get(existing.path);
    seen.add(rel);
    seen.add(existing.path);
    if (fetched) {
      merged.push({
        ...fetched,
        ...existing,
        additions: existing.additions ?? fetched.additions,
        deletions: existing.deletions ?? fetched.deletions,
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
      const relPath = item.repoRelativePath ?? item.path;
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

function hasUsableDiffBody(file?: HistoricalChange | null): file is HistoricalChange {
  if (!file) return false;
  if (file.isBinary === true) return true;
  if (typeof file.patch === 'string' && file.patch.trim().length > 0) return true;
  if (typeof file.before === 'string' && typeof file.after === 'string') return true;
  return false;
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
}) {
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

  const diffSelectionOwner = {};
  let diffSelectionSeq = 0;
  const diffSelection = signal<{ range: DiffLineRange; text: string } | null>(null);
  const canSendDiffToChat = () => {
    const active = desktopState.activeChat();
    return !active || active.kind === 'session';
  };
  const canSendDiffToBtw = () => desktopCanOpenBtw();
  const diffSelectionAllowed = () =>
    alive() &&
    desktopState.contextPanelOpen() &&
    desktopState.activeMainTab() === 'chat' &&
    !desktopState.settingsOpen() &&
    !desktopState.commandPaletteOpen() &&
    !desktopState.shortcutsHelpOpen() &&
    !desktopState.addProjectDialogOpen() &&
    !desktopState.addConnectionDialogOpen();

  const dismissDiffSelection = (clearNative = false) => {
    diffSelectionSeq++;
    diffSelection.set(null);
    unregisterDesktopSelection(diffSelectionOwner);
    if (clearNative && ref) {
      try {
        ref.setSelectedLines(null);
      } catch {
        // Ignore clear errors on unmounted diff views.
      }
    }
  };

  const dispatchDiffSelection = (toBtw: boolean) => {
    const sel = untracked(diffSelection);
    if (!sel || !diffSelectionAllowed()) return;
    if (toBtw ? !canSendDiffToBtw() : !canSendDiffToChat()) return;
    const quote = formatCodeSelectionQuote({
      path: props.diff.path,
      startLine: sel.range.start + 1,
      endLine: sel.range.end + 1,
      language: guessLanguage(props.diff.path),
      code: sel.text,
    });
    dismissDiffSelection(true);
    if (!quote) return;
    if (toBtw) {
      const active = untracked(desktopState.activeChat);
      if (active?.kind === 'session') {
        desktopOpenBtw({ sessionId: active.id, directory: active.directory, quote });
      }
    } else {
      desktopAddConversationQuote(quote);
    }
  };

  const handleDiffLineSelectionChange = (range: DiffLineRange | null) => {
    const view = ref;
    if (!range || !view || !untracked(diffSelectionAllowed)) {
      dismissDiffSelection(false);
      return;
    }
    const seq = ++diffSelectionSeq;
    void view
      .selectedText()
      .then(selectedText => {
        if (seq !== diffSelectionSeq || ref !== view || !untracked(diffSelectionAllowed)) return;
        if (!selectedText.trim()) {
          dismissDiffSelection(false);
          return;
        }
        diffSelection.set({ range, text: selectedText });
        registerDesktopSelection(diffSelectionOwner, {
          canAddToChat: canSendDiffToChat,
          canAddToSideChat: canSendDiffToBtw,
          addToChat: () => dispatchDiffSelection(false),
          addToSideChat: () => dispatchDiffSelection(true),
          dismiss: () => dismissDiffSelection(false),
        });
      })
      .catch(() => {
        if (seq === diffSelectionSeq) dismissDiffSelection(false);
      });
  };

  effect(() => {
    if (!diffSelectionAllowed()) untracked(() => dismissDiffSelection(false));
  });

  cleanup(() => {
    unregisterDesktopSelection(diffSelectionOwner);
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
          style={{ flex: 1 }}
          onStatsChange={() => {
            void readHunks();
          }}
          onLineSelectionChange={e => handleDiffLineSelectionChange(e.range)}
          onScroll={() => {
            if (!laidOut) {
              laidOut = true;
              maybeJump();
            }
          }}
        />
        <If when={diffSelectionAllowed() && diffSelection() !== null}>
          <View
            testID="desktop-diff-selection-actions"
            style={{
              position: 'absolute',
              top: 10,
              left: 0,
              right: 0,
              alignItems: 'center',
              pointerEvents: 'box-none',
              zIndex: 25,
            }}
          >
            <DesktopSelectionActionPill
              canAddToChat={canSendDiffToChat}
              canAddToSideChat={canSendDiffToBtw}
              onAddToChat={() => dispatchDiffSelection(false)}
              onAddToSideChat={() => dispatchDiffSelection(true)}
            />
          </View>
        </If>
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
        borderRadius: 999,
        borderWidth: 1,
        borderColor: p().border,
        backgroundColor: p().elevated,
        ...(platform.os === 'android'
          ? {}
          : { boxShadow: p().dark ? '0 4px 12px rgba(0, 0, 0, 0.35)' : '0 2px 8px rgba(0, 0, 0, 0.1)' }),
      }}
    >
      <If when={props.staged}>
        <WorkbenchIconButton
          testID="desktop-diff-action-unstage"
          disabled={disabled()}
          radius={999}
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
          radius={999}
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
          radius={999}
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

function DesktopDiffTabContent(props: { tab: DesktopDiffContextTab }) {
  const p = () => desktopPalette();
  const isSingleFileView = () => props.tab.mode === 'file-diff';
  const activeScope = (): DesktopDiffScope =>
    props.tab.scope ?? (props.tab.staged ? 'staged' : 'working');

  const lane = createScopeLane({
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

  effect(() => {
    const preferred = preferredDiffLayout();
    if (!userToggledLayout) {
      untracked(() => setUi('layout', preferred));
    }
  });

  // Resolve the active turn snapshot source: prefer the tab's pinned historical turn/tool
  // snapshot, falling back to the active session's latest diff-bearing turn for the same directory.
  const effectiveTurnSource = computed(() => {
    if (props.tab.turnSource) return props.tab.turnSource;
    const latest = desktopState.latestTurnChanges();
    if (!latest) return null;
    if (latest.directory === props.tab.directory) return latest;
    return null;
  });

  const turnSourceKey = computed(() => {
    const src = effectiveTurnSource();
    if (!src) return '';
    return JSON.stringify([src.directory, src.sessionID, src.messageID, src.revision ?? '', src.files.length]);
  });

  const statusQuery = createQuery<ChangesSnapshot | null>({
    lane,
    key: () => (props.tab.directory ? ['desktop-git-status', props.tab.directory] : null),
    keepPreviousData: true,
    staleTime: 0,
    queryFn: async ({ request }) =>
      changesSnapshot(await request(`/api/git/status?${query(props.tab.directory)}`)),
  });

  // Resolved turn snapshot list (hydrated from OpenCode V2 session/diff or V1 session/changes when needed).
  const turnQuery = createQuery<HistoricalChange[]>({
    lane,
    key: () =>
      activeScope() === 'turn' && turnSourceKey() ? ['desktop-turn-files', turnSourceKey()] : null,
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
    const listFiles = (turnQuery.isReady() ? turnQuery.data() : undefined) ?? src?.files ?? [];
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
      const matched = sourceList.find(f => f.path === target);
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
    const syncKey = `${scope}:${target}:${navKey}:${files.length > 0 ? files[0].path : ''}`;
    if (syncKey === lastNavSyncKey) return;
    lastNavSyncKey = syncKey;
    untracked(() => {
      if (isSingleFileView()) {
        setUi('expandedPath', target || files[0]?.path || null);
        return;
      }
      if (target && files.some(f => f.path === target)) {
        setUi('expandedPath', target);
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
    staleTime: 10_000,
    queryFn: async ({ request, current }) => {
      const item = untracked(activeFileItem);
      if (!item) throw new Error('diff_item_missing');
      return fetchDiffBody(
        item,
        untracked(activeScope),
        props.tab.directory,
        untracked(effectiveTurnSource),
        request,
        current,
      );
    },
  });

  // Refresh Git status and invalidate cached Git diffs whenever gitStatusRevision bumps.
  let lastGitRev = untracked(desktopState.gitStatusRevision);
  effect(() => {
    const rev = desktopState.gitStatusRevision();
    if (rev === lastGitRev) return;
    lastGitRev = rev;
    untracked(() => {
      void statusQuery.refetch(true);
      if (props.tab.directory) {
        queryClient.invalidateQueries([lane.identityKey, 'desktop-diff-body', 'git', props.tab.directory]);
      }
    });
  });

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
    const showActions = () => scope() !== 'turn' && !isBodyLoading() && !!diff();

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
              const isEmptyPatch = () =>
                diffData().isBinary !== true &&
                typeof diffData().patch === 'string' &&
                !diffData().patch!.trim() &&
                diffData().before === undefined &&
                diffData().after === undefined;
              return (
                <If
                  when={!isEmptyPatch()}
                  else={() => (
                    <WorkbenchCenterState
                      padding={20}
                      text={t(
                        scope() === 'turn'
                          ? 'diffView.state.noLastTurnChanges'
                          : 'diffView.state.cleanWorkingTree',
                      )}
                    />
                  )}
                >
                  <DesktopNativeDiffCanvas
                    diff={diffData()}
                    layout={ui.layout()}
                    wrap={ui.wrapLines()}
                    expandAll={scope() !== 'turn' && ui.loadFullFiles()}
                    targetLine={props.tab.path === itemAccessor().path ? props.tab.targetLine : undefined}
                    isTurn={scope() === 'turn'}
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
            <WorkbenchCenterState
              padding={20}
              text={t(
                activeScope() === 'turn'
                  ? 'diffView.state.noLastTurnChanges'
                  : 'diffView.state.cleanWorkingTree',
              )}
            />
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

function DesktopFallbackContextTabContent(props: { tab: Extract<DesktopContextTab, { kind: 'btw' | 'chat' }> }) {
  const p = () => desktopPalette();
  const isBtw = () => props.tab.kind === 'btw';
  return (
    <View
      testID={`desktop-context-fallback-${props.tab.kind}`}
      style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}
    >
      <View
        style={{
          width: '100%',
          maxWidth: 340,
          padding: 18,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: p().border,
          backgroundColor: p().card,
          alignItems: 'center',
          gap: 10,
        }}
      >
        <View
          style={{
            width: 36,
            height: 36,
            borderRadius: 10,
            backgroundColor: p().muted,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Icon name={isBtw() ? 'chat-thread' : 'chat-3'} size={18} color={p().mutedForeground} />
        </View>
        <Text style={{ fontSize: 14, fontWeight: '600', color: p().foreground, textAlign: 'center' }}>
          {props.tab.title || (isBtw() ? t('chat.btw.title') : t('contextPanel.mode.chat'))}
        </Text>
        <Text style={{ fontSize: 12, color: p().mutedForeground, textAlign: 'center', lineHeight: 17 }}>
          {isBtw() ? t('chat.btw.description') : t('contextPanel.mode.chat')}
        </Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4 }}>
          <If when={props.tab.kind === 'chat'}>
            <Button
              style={{
                height: 28,
                paddingHorizontal: 12,
                borderRadius: 6,
                backgroundColor: p().buttonSolid,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().buttonSolidHover }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => {
                if (props.tab.kind === 'chat') {
                  desktopOpenSession(props.tab.target);
                }
              }}
            >
              <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                {t('sessions.scheduledTasks.history.openSession')}
              </Text>
            </Button>
          </If>
          <Button
            style={{
              height: 28,
              paddingHorizontal: 12,
              borderRadius: 6,
              backgroundColor: p().muted,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={() => desktopCloseContextTab(props.tab.id)}
          >
            <Text style={{ fontSize: 12, color: p().foreground }}>
              {t('contextPanel.actions.closePanel')}
            </Text>
          </Button>
        </View>
      </View>
    </View>
  );
}

function normalizeBrowserUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

function DesktopBrowserTabContent(props: {
  tab: Extract<DesktopContextTab, { kind: 'browser' }>;
}) {
  const p = () => desktopPalette();
  const initialUrl = props.tab.url ? normalizeBrowserUrl(props.tab.url) : '';
  const [browser, setBrowser] = createStore({
    addressInput: initialUrl,
    currentUrl: initialUrl,
    reloadNonce: 0,
    loadError: '',
  });

  const navigate = (raw?: string) => {
    const target = normalizeBrowserUrl(raw ?? browser.addressInput());
    setBrowser(prev => ({
      loadError: '',
      addressInput: target,
      currentUrl: target,
      reloadNonce: prev.reloadNonce + 1,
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
          onPress={() => {
            if (browser.currentUrl()) {
              setBrowser(prev => ({ loadError: '', reloadNonce: prev.reloadNonce + 1 }));
            }
          }}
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
              const url = browser.currentUrl();
              if (url) void openUrl(url).catch(() => {});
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
          <Each of={[`${browser.currentUrl()}#${browser.reloadNonce()}`]} key={item => item}>
            {() => (
              <WebView
                src={browser.currentUrl()}
                style={{ flex: 1, width: '100%', height: '100%' }}
                onError={() => setBrowser('loadError', t('common.unavailable'))}
              />
            )}
          </Each>
          <If when={!!browser.loadError()}>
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
                onRetry={() => setBrowser(prev => ({ loadError: '', reloadNonce: prev.reloadNonce + 1 }))}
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
  const p = () => desktopPalette();
  const ownerWindowId = useDesktopWindowState().windowId;
  const connKey = computed(desktopConnKey);
  const directory = computed(() => desktopCurrentDirectory(app.projects()));
  const tabs = () => desktopState.contextTabs();
  const activeTab = computed(() => {
    const id = desktopState.activeContextTabId();
    return tabs().find(item => item.id === id) ?? tabs().at(-1) ?? null;
  });
  const showDocPane = () => activeTab() !== null;
  const showRightRail = () => desktopState.rightSidebarOpen();
  const filesMounted = signal(untracked(desktopState.rightSidebarTab) === 'files');
  const gitMounted = signal(untracked(desktopState.rightSidebarTab) === 'git');
  effect(() => {
    const tab = desktopState.rightSidebarTab();
    if (tab === 'files' && !untracked(filesMounted)) filesMounted.set(true);
    else if (tab === 'git' && !untracked(gitMounted)) gitMounted.set(true);
  });

  return (
    <View
      testID="desktop-workbench"
      onFocusIn={() => setDesktopTerminalFocused(false, ownerWindowId)}
      onPressDown={() => setDesktopTerminalFocused(false, ownerWindowId)}
      style={{
        flex: 1,
        height: '100%',
        paddingTop: 6,
        paddingBottom: 6,
        paddingLeft: 4,
        paddingRight: 6,
        backgroundColor: p().background,
      }}
    >
      <View
        style={{
          flex: 1,
          borderRadius: DESKTOP_GEOMETRY.workspaceCardRadius,
          borderWidth: 1,
          borderColor: p().workspaceRing,
          backgroundColor: p().workspaceSurface,
          overflow: 'hidden',
          flexDirection: 'column',
          ...(platform.os === 'android'
            ? {}
            : { boxShadow: p().dark ? undefined : '0 1px 3px rgba(0, 0, 0, 0.06)' }),
        }}
      >
        <View
          desktop={{ windowDrag: true }}
          style={{
            height: 36,
            flexShrink: 0,
            paddingLeft:
              desktopState.contextPanelExpanded() && !desktopState.sidebarOpen()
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
                        onPress={() => desktopState.activeContextTabId.set(tab().id)}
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
                borderRadius: 6,
                borderWidth: 1,
                borderColor: p().border,
                flexDirection: 'row',
                overflow: 'hidden',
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
                      width: 28,
                      height: 24,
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
              hoverStyle={desktopCloseButtonHoverStyle(false)}
              activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
              onPress={() => {
                dismissDesktopSelection();
                batch(() => {
                  desktopState.contextPanelOpen.set(false);
                  desktopState.contextPanelExpanded.set(false);
                });
                schedulePersistDesktopLayout();
              }}
            >
              <Icon name="close" size={14} color={p().mutedForeground} />
            </Button>

            <DesktopWindowsWindowControls visible />
          </View>
        </View>

        <View style={{ flex: 1, flexDirection: 'row' }}>
          <ResizablePanelGroup
            axis="horizontal"
            style={{ flex: 1 }}
            handleClass={DESKTOP_SPLIT_HANDLE_CLASS}
            handleThumbClass={DESKTOP_SPLIT_THUMB_CLASS}
          >
            <ResizablePanel visible={showDocPane()} minSize={240}>
              <View style={{ flex: 1 }}>
                <Each of={tabs()} key={tab => `${connKey()}:${tab.id}`}>
                  {tabAccessor => {
                    const tab = () => tabAccessor();
                    const selected = () => activeTab()?.id === tab().id;
                    return (
                      <View style={{ flex: 1, display: selected() ? 'flex' : 'none' }}>
                        <If when={tab().kind === 'file'}>
                          <DesktopFileTabContent
                            tab={tab() as Extract<DesktopContextTab, { kind: 'file' }>}
                            active={selected}
                          />
                        </If>
                        <If when={tab().kind === 'diff'}>
                          <DesktopDiffTabContent tab={tab() as Extract<DesktopContextTab, { kind: 'diff' }>} />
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
                            onOpenFile={(filePath, dir) =>
                              desktopOpenContextTab({
                                id: `file:${filePath}`,
                                kind: 'file',
                                title: basename(filePath) || filePath,
                                directory: dir,
                                path: filePath,
                              })
                            }
                          />
                        </If>
                        <If when={tab().kind === 'chat'}>
                          <DesktopFallbackContextTabContent
                            tab={tab() as Extract<DesktopContextTab, { kind: 'btw' | 'chat' }>}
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
              size={showDocPane() ? desktopState.rightSidebarWidth() : undefined}
              minSize={DESKTOP_GEOMETRY.rightSidebarMinWidth}
              maxSize={showDocPane() ? DESKTOP_GEOMETRY.rightSidebarMaxWidth : undefined}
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
                  borderLeftWidth: showDocPane() ? 1 : 0,
                  borderLeftColor: p().divider,
                }}
              >
                <View style={{ flex: 1, display: desktopState.rightSidebarTab() === 'files' ? 'flex' : 'none' }}>
                  <If when={filesMounted()}>
                    <Each of={[connKey()]} key={k => k}>
                      {() => <DesktopFilesTreePane directory={directory()} />}
                    </Each>
                  </If>
                </View>
                <View style={{ flex: 1, display: desktopState.rightSidebarTab() === 'git' ? 'flex' : 'none' }}>
                  <If when={gitMounted()}>
                    <DesktopGitSidebarPane directory={directory()} />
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
