import {
  batch,
  Clipboard,
  computed,
  effect,
  List,
  platform,
  Text,
  untracked,
  View,
  type JSX,
  type Point,
} from 'nsh';
import { Button, Input } from 'nsh/base';
import { isAvailable as isDesktopAvailable, Menu, type MenuItem } from 'nsh/desktop';
import { iconSpriteData } from '../ui/src/components/icon/sprite';
import { showNativeConfirm } from './confirm-dialog';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_GLASS_PILL_ACTIVE_STYLE,
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopModalOverlay,
  DesktopSpinner,
  desktopGlassPillHoverStyle,
  desktopIconSpringHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import {
  desktopScopedTabId,
  useDesktopWindowActions,
} from './desktop-state';
import {
  desktopGlassDividerColor,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopPalette,
} from './desktop-theme';
import { NativeFileTypeIcon } from './file-type-icon';
import { Icon } from './Icon';
import { t } from './i18n';
import { createKeySet, createQuery, createScopeLane, createStore, createTimeout, queryClient } from './kit';
import { list, record, text } from './model';
import { projectChevronStyle } from './projects-collapsible';
import { native, type RemoteRuntimeTarget } from './runtime';
import { app } from './state';
import { isDesktopLocalMachineConnection } from './desktop-file-preview';
import { createSessionListMotion, SessionListAnimatedRow } from './session-list-motion';

type FsEntry = { name: string; path: string; isDirectory: boolean };
type FlattenedFsRow = { entry: FsEntry; depth: number; expanded: boolean };
type SearchFileHit = { name: string; path: string; relativePath: string };
type FilesDialogState =
  | { kind: 'createFile'; parentPath: string }
  | { kind: 'createFolder'; parentPath: string }
  | { kind: 'rename'; target: FsEntry };

type MenuIconName = keyof typeof iconSpriteData;
const menuIconCache = new Map<string, string>();
function menuIcon(name: MenuIconName): string | undefined {
  const cached = menuIconCache.get(name);
  if (cached) return cached;
  const body = iconSpriteData[name];
  if (!body) return undefined;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  const uri = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  menuIconCache.set(name, uri);
  return uri;
}

const EXPAND_ALL_MAX_DIRS = 60;
const EXPAND_ALL_SKIP_DIRS = new Set(['.git', 'node_modules', 'target', 'dist', 'build', '.next', '.nuxt', '.cache']);

function basename(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function parentDirectoryOf(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = norm.lastIndexOf('/');
  return idx > 0 ? norm.slice(0, idx) : norm;
}

function normalizeDirPath(dir: string): string {
  const norm = dir.replace(/\\/g, '/');
  return norm.length > 1 ? norm.replace(/\/+$/, '') : norm;
}

export function joinRelativeFsPath(baseDir: string, rawName: string): string | null {
  const trimmed = rawName.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!trimmed) return null;
  const segments = trimmed.split('/').filter(Boolean);
  if (segments.length === 0 || segments.some(seg => seg === '.' || seg === '..')) return null;
  const root = normalizeDirPath(baseDir);
  if (!root) return segments.join('/');
  return root === '/' ? `/${segments.join('/')}` : `${root}/${segments.join('/')}`;
}

export function relativeFsDisplayPath(rootDir: string, targetPath: string): string {
  const root = normalizeDirPath(rootDir);
  const target = normalizeDirPath(targetPath);
  if (!root || !target) return targetPath;
  if (target === root) return '';
  const prefix = root === '/' ? '/' : `${root}/`;
  return target.startsWith(prefix) ? target.slice(prefix.length) : target;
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

function parseSearchHits(raw: unknown, rootDir: string): SearchFileHit[] {
  const res = record(raw);
  const items = list(res.files ?? res.data);
  const out: SearchFileHit[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item.type === 'directory' || item.isDirectory === true) continue;
    const rawPath = text(item.path);
    if (!rawPath) continue;
    const rel = text(item.relativePath) || relativeFsDisplayPath(rootDir, rawPath) || rawPath;
    const fullPath = rawPath.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(rawPath)
      ? normalizeDirPath(rawPath)
      : (joinRelativeFsPath(rootDir, rel) ?? rawPath);
    if (seen.has(fullPath)) continue;
    seen.add(fullPath);
    out.push({
      name: text(item.name) || basename(fullPath),
      path: fullPath,
      relativePath: rel,
    });
  }
  return out;
}

function FilesHeaderIconButton(props: {
  testID?: string;
  accessibilityLabel: string;
  tooltip: string;
  disabled?: boolean;
  onPress: () => void;
  children: JSX.Element;
}) {
  const p = () => desktopPalette();
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      tooltip={props.tooltip}
      accessibilityLabel={props.accessibilityLabel}
      style={{
        width: 26,
        height: 26,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        opacity: props.disabled ? 0.4 : 1,
        ...desktopSpringTransition(),
      }}
      hoverStyle={props.disabled ? undefined : desktopIconSpringHoverStyle(p().hover)}
      activeStyle={props.disabled ? undefined : DESKTOP_ICON_SPRING_ACTIVE_STYLE}
      onPress={props.onPress}
    >
      {props.children}
    </Button>
  );
}

export function DesktopFilesTreePane(props: { directory: string; remote?: RemoteRuntimeTarget }) {
  const {
    desktopBumpGitStatus,
    desktopCloseContextTab,
    desktopOpenContextTab,
    desktopShowToast,
    desktopState,
  } = useDesktopWindowActions();
  const p = () => desktopPalette();
  const lane = createScopeLane({ requireLifecycleActive: false, remote: props.remote });
  const searchTimer = createTimeout();
  const [tree, setTree] = createStore<{
    expandedChildren: Map<string, FsEntry[]>;
    filter: string;
    searchHits: SearchFileHit[] | null;
    searching: boolean;
    expandingAll: boolean;
    dialog: FilesDialogState | null;
    dialogInput: string;
    dialogBusy: boolean;
    dialogError: string;
  }>({
    expandedChildren: new Map(),
    filter: '',
    searchHits: null,
    searching: false,
    expandingAll: false,
    dialog: null,
    dialogInput: '',
    dialogBusy: false,
    dialogError: '',
  });
  const expandedDirs = createKeySet<string>();
  const loadingDirs = createKeySet<string>();
  const activeTabs = createKeySet<string>(
    untracked(desktopState.activeContextTabId) ? [untracked(desktopState.activeContextTabId)!] : [],
  );

  let expandAllSerial = 0;
  let searchSerial = 0;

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

  let lastDirectory = props.directory;
  effect(() => {
    const nextDir = props.directory;
    if (nextDir === lastDirectory) return;
    lastDirectory = nextDir;
    untracked(() => {
      expandAllSerial += 1;
      searchSerial += 1;
      searchTimer.clear();
      expandedDirs.clear();
      setTree({
        expandedChildren: new Map(),
        searchHits: null,
        searching: false,
        expandingAll: false,
        dialog: null,
        dialogInput: '',
        dialogBusy: false,
        dialogError: '',
      });
    });
  });

  // Workspace-wide file search via /api/fs/find with debounce; falls back to loaded tree filter if unavailable.
  effect(() => {
    const rawQuery = tree.filter().trim();
    const dir = props.directory;
    searchTimer.clear();
    const serial = ++searchSerial;
    if (!rawQuery || !dir) {
      untracked(() => {
        if (tree.searchHits() !== null || tree.searching()) {
          setTree({ searchHits: null, searching: false });
        }
      });
      return;
    }
    untracked(() => setTree('searching', true));
    searchTimer.schedule(() => {
      const curLane = untracked(lane.lane);
      if (!curLane?.current() || serial !== searchSerial) return;
      void curLane
        .request(`/api/fs/find?directory=${encodeURIComponent(dir)}&query=${encodeURIComponent(rawQuery)}&limit=150&type=file`)
        .then(raw => {
          if (!curLane.current() || serial !== searchSerial) return;
          setTree({ searchHits: parseSearchHits(raw, dir), searching: false });
        })
        .catch(() => {
          if (!curLane.current() || serial !== searchSerial) return;
          // Fall back cleanly to filtering loaded tree nodes.
          setTree({ searchHits: null, searching: false });
        });
    }, 160);
  });

  async function fetchDirectoryEntries(dirPath: string, force = false): Promise<FsEntry[] | null> {
    const curLane = untracked(lane.lane);
    if (!curLane?.current()) return null;
    if (force) {
      queryClient.invalidateQueries([lane.identityKey, 'desktop-fs-list', dirPath]);
    }
    return queryClient.fetch<FsEntry[]>(
      [lane.identityKey, 'desktop-fs-list', dirPath],
      async () => parseFsEntries(await curLane.request(`/api/fs/list?path=${encodeURIComponent(dirPath)}`)),
      { staleTime: force ? 0 : 10_000 },
    );
  }

  async function refreshDirectory(dirPath: string) {
    const target = normalizeDirPath(dirPath);
    const root = normalizeDirPath(props.directory);
    if (!target || target === root) {
      queryClient.invalidateQueries([lane.identityKey, 'desktop-fs-list', props.directory]);
      await rootQuery.refetch(true);
      return;
    }
    try {
      const children = await fetchDirectoryEntries(target, true);
      if (!children) return;
      const next = new Map(untracked(tree.expandedChildren));
      next.set(target, children);
      setTree('expandedChildren', next);
    } catch {
      // Ignore transient refresh failure; user can retry with Refresh.
    }
  }

  const refreshRoot = () => {
    expandAllSerial += 1;
    const previouslyExpanded = [...expandedDirs.values()];
    queryClient.invalidateQueries([lane.identityKey, 'desktop-fs-list']);
    setTree('expandingAll', false);
    void rootQuery.refetch(true);
    if (previouslyExpanded.length > 0) {
      void (async () => {
        const curLane = untracked(lane.lane);
        if (!curLane?.current()) return;
        const startDir = props.directory;
        const refreshed = new Map<string, FsEntry[]>();
        for (const dirPath of previouslyExpanded) {
          if (!curLane.current() || props.directory !== startDir) return;
          try {
            const entries = await fetchDirectoryEntries(dirPath, true);
            if (entries) refreshed.set(dirPath, entries);
          } catch {
            expandedDirs.delete(dirPath);
          }
        }
        if (curLane.current() && props.directory === startDir) {
          setTree('expandedChildren', refreshed);
        }
      })();
    } else {
      setTree('expandedChildren', new Map());
    }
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
      const children = await fetchDirectoryEntries(entry.path, false);
      if (!children || !curLane.current() || props.directory !== startDir) return;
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

  const hasExpandedDirs = computed(() => expandedDirs.size() > 0);
  const canToggleExpand = computed(
    () => hasExpandedDirs() || (rootQuery.data() ?? []).some(entry => entry.isDirectory),
  );

  async function toggleAllDirectories() {
    if (hasExpandedDirs()) {
      expandAllSerial += 1;
      batch(() => {
        expandedDirs.clear();
        setTree('expandingAll', false);
      });
      return;
    }
    const curLane = untracked(lane.lane);
    if (!curLane?.current()) return;
    const serial = ++expandAllSerial;
    const startDir = props.directory;
    const queue = (untracked(rootQuery.data) ?? []).filter(entry => entry.isDirectory);
    if (queue.length === 0) return;

    setTree('expandingAll', true);
    const nextMap = new Map(untracked(tree.expandedChildren));
    const expanded: string[] = [];
    let visited = 0;

    try {
      while (queue.length > 0 && visited < EXPAND_ALL_MAX_DIRS) {
        if (!curLane.current() || props.directory !== startDir || serial !== expandAllSerial) return;
        const dir = queue.shift()!;
        if (EXPAND_ALL_SKIP_DIRS.has(dir.name)) continue;
        visited += 1;
        try {
          const children = nextMap.get(dir.path) ?? (await fetchDirectoryEntries(dir.path, false));
          if (!children || !curLane.current() || props.directory !== startDir || serial !== expandAllSerial) return;
          nextMap.set(dir.path, children);
          expanded.push(dir.path);
          for (const child of children) {
            if (child.isDirectory && !EXPAND_ALL_SKIP_DIRS.has(child.name)) {
              queue.push(child);
            }
          }
        } catch {
          // Skip unreadable subdirectories.
        }
      }
      if (!curLane.current() || props.directory !== startDir || serial !== expandAllSerial) return;
      batch(() => {
        setTree({ expandedChildren: nextMap, expandingAll: false });
        for (const dirPath of expanded) expandedDirs.add(dirPath);
      });
    } finally {
      if (serial === expandAllSerial) {
        setTree('expandingAll', false);
      }
    }
  }

  function openFileTab(filePath: string, title?: string) {
    desktopOpenContextTab({
      id: `file:${filePath}`,
      kind: 'file',
      title: title || basename(filePath),
      directory: props.directory,
      path: filePath,
      ...(props.remote ? { remote: props.remote } : {}),
    });
  }

  function closeTabsUnderPath(targetPath: string): boolean {
    const norm = normalizeDirPath(targetPath);
    const tabs = untracked(desktopState.contextTabs);
    let closedExact = false;
    for (const tab of tabs) {
      if (tab.kind !== 'file') continue;
      if (desktopScopedTabId('', tab.remote) !== desktopScopedTabId('', props.remote)) continue;
      const tabPath = normalizeDirPath(tab.path);
      if (tabPath === norm || tabPath.startsWith(`${norm}/`)) {
        if (tabPath === norm) closedExact = true;
        desktopCloseContextTab(tab.id);
      }
    }
    return closedExact;
  }

  function openDialog(dialog: FilesDialogState) {
    setTree({
      dialog,
      dialogInput: dialog.kind === 'rename' ? dialog.target.name : '',
      dialogBusy: false,
      dialogError: '',
    });
  }

  function closeDialog() {
    if (untracked(tree.dialogBusy)) return;
    setTree({ dialog: null, dialogInput: '', dialogError: '' });
  }

  async function submitDialog() {
    const dialog = untracked(tree.dialog);
    if (!dialog || untracked(tree.dialogBusy)) return;
    const rawName = untracked(tree.dialogInput).trim();
    if (!rawName) {
      setTree(
        'dialogError',
        t(
          dialog.kind === 'createFile'
            ? 'sidebarFilesTree.toast.filenameRequired'
            : dialog.kind === 'createFolder'
              ? 'sidebarFilesTree.toast.folderNameRequired'
              : 'sidebarFilesTree.toast.nameRequired',
        ),
      );
      return;
    }

    const curLane = untracked(lane.lane);
    if (!curLane?.current()) return;

    const parentDir = dialog.kind === 'rename' ? parentDirectoryOf(dialog.target.path) : dialog.parentPath;
    const nextPath = joinRelativeFsPath(parentDir, rawName);
    if (!nextPath) {
      setTree('dialogError', t('sidebarFilesTree.toast.operationFailed'));
      return;
    }

    setTree({ dialogBusy: true, dialogError: '' });
    try {
      if (dialog.kind === 'createFile') {
        await curLane.request('/api/fs/write', 'POST', { path: nextPath, content: '' });
        if (normalizeDirPath(parentDir) !== normalizeDirPath(props.directory)) {
          expandedDirs.add(normalizeDirPath(parentDir));
        }
        await refreshDirectory(parentDir);
        setTree({ dialog: null, dialogInput: '', dialogBusy: false, dialogError: '' });
        desktopShowToast(t('sidebarFilesTree.toast.fileCreated'), 'success');
        desktopBumpGitStatus();
        openFileTab(nextPath);
        return;
      }

      if (dialog.kind === 'createFolder') {
        await curLane.request('/api/fs/mkdir', 'POST', { path: nextPath });
        if (normalizeDirPath(parentDir) !== normalizeDirPath(props.directory)) {
          expandedDirs.add(normalizeDirPath(parentDir));
        }
        await refreshDirectory(parentDir);
        setTree({ dialog: null, dialogInput: '', dialogBusy: false, dialogError: '' });
        desktopShowToast(t('sidebarFilesTree.toast.folderCreated'), 'success');
        return;
      }

      const oldPath = dialog.target.path;
      if (normalizeDirPath(oldPath) === normalizeDirPath(nextPath)) {
        setTree({ dialog: null, dialogInput: '', dialogBusy: false, dialogError: '' });
        return;
      }
      await curLane.request('/api/fs/rename', 'POST', { oldPath, newPath: nextPath });
      const wasOpen = closeTabsUnderPath(oldPath);
      if (dialog.target.isDirectory && expandedDirs.peekHas(oldPath)) {
        expandedDirs.delete(oldPath);
        expandedDirs.add(nextPath);
      }
      await refreshDirectory(parentDir);
      setTree({ dialog: null, dialogInput: '', dialogBusy: false, dialogError: '' });
      desktopShowToast(t('sidebarFilesTree.toast.renamedSuccessfully'), 'success');
      desktopBumpGitStatus();
      if (wasOpen && !dialog.target.isDirectory) {
        openFileTab(nextPath);
      }
    } catch {
      setTree({ dialogBusy: false, dialogError: t('sidebarFilesTree.toast.operationFailed') });
      desktopShowToast(t('sidebarFilesTree.toast.operationFailed'), 'error');
    }
  }

  async function confirmDelete(entry: FsEntry) {
    const result = await showNativeConfirm({
      title: t('filesView.dialog.delete.title'),
      description: t('filesView.dialog.delete.description', { name: entry.name }),
      actions: [
        { id: 'cancel', label: t('filesView.dialog.cancel'), role: 'cancel' },
        { id: 'delete', label: t('filesView.dialog.delete.confirm'), role: 'destructive' },
      ],
    });
    if (result.action !== 'delete') return;
    const curLane = untracked(lane.lane);
    if (!curLane?.current()) return;
    try {
      await curLane.request('/api/fs/delete', 'POST', { path: entry.path });
      closeTabsUnderPath(entry.path);
      if (entry.isDirectory) expandedDirs.delete(entry.path);
      await refreshDirectory(parentDirectoryOf(entry.path));
      desktopShowToast(t('sidebarFilesTree.toast.deletedSuccessfully'), 'success');
      desktopBumpGitStatus();
    } catch {
      desktopShowToast(t('sidebarFilesTree.toast.operationFailed'), 'error');
    }
  }

  async function revealEntry(targetPath: string) {
    if (isDesktopLocalMachineConnection(app.connection(), props.remote)) {
      try {
        await native('desktop.revealInFolder', { path: targetPath });
        return;
      } catch {
        // Fall back to Host /api/fs/reveal endpoint.
      }
    }
    const curLane = untracked(lane.lane);
    if (!curLane?.current()) {
      desktopShowToast(t('sidebarFilesTree.toast.revealFailed'), 'error');
      return;
    }
    try {
      await curLane.request('/api/fs/reveal', 'POST', { path: targetPath });
    } catch {
      desktopShowToast(t('sidebarFilesTree.toast.revealFailed'), 'error');
    }
  }

  function showEntryContextMenu(entry: FsEntry, at?: Point) {
    if (!isDesktopAvailable) return;
    const revealLabel = t(platform.os === 'macos' ? 'common.revealPath.finder' : 'common.revealPath.fileManager');
    const items: (MenuItem | null | undefined | false)[] = [
      {
        label: t('sidebarFilesTree.menu.rename'),
        icon: menuIcon('edit'),
        onSelect: () => openDialog({ kind: 'rename', target: entry }),
      },
      {
        label: t('sidebarFilesTree.menu.copyPath'),
        icon: menuIcon('file-copy'),
        onSelect: () => {
          void Clipboard.writeText(entry.path)
            .then(() => desktopShowToast(t('sidebarFilesTree.toast.pathCopied'), 'success'))
            .catch(() => desktopShowToast(t('sidebarFilesTree.toast.copyFailed'), 'error'));
        },
      },
      {
        label: t('filesView.tree.menu.copyRelativePath'),
        icon: menuIcon('file-copy-2'),
        onSelect: () => {
          const rel = relativeFsDisplayPath(props.directory, entry.path) || entry.path;
          void Clipboard.writeText(rel)
            .then(() => desktopShowToast(t('filesView.toast.relativePathCopied'), 'success'))
            .catch(() => desktopShowToast(t('sidebarFilesTree.toast.copyFailed'), 'error'));
        },
      },
      {
        label: revealLabel,
        icon: menuIcon('folder-received'),
        onSelect: () => { void revealEntry(entry.path); },
      },
      entry.isDirectory && { type: 'separator' },
      entry.isDirectory && {
        label: t('sidebarFilesTree.menu.newFile'),
        icon: menuIcon('file-add'),
        onSelect: () => openDialog({ kind: 'createFile', parentPath: entry.path }),
      },
      entry.isDirectory && {
        label: t('sidebarFilesTree.menu.newFolder'),
        icon: menuIcon('folder-add'),
        onSelect: () => openDialog({ kind: 'createFolder', parentPath: entry.path }),
      },
      { type: 'separator' },
      {
        label: t('sidebarFilesTree.menu.delete'),
        icon: menuIcon('delete-bin'),
        destructive: true,
        onSelect: () => { void confirmDelete(entry); },
      },
    ];
    void Menu.popup(items, at);
  }

  const isSearchMode = computed(() => tree.filter().trim().length > 0 && tree.searchHits() !== null);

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

  const treeMotion = createSessionListMotion<FlattenedFsRow>({
    items: flattened,
    keyOf: row => row.entry.path,
    resetKey: () => `${props.directory}\0${tree.filter().trim()}\0${isSearchMode()}`,
    rowStep: 26,
    exitMode: 'compositor',
  });

  const dialogTitle = computed(() => {
    const d = tree.dialog();
    if (!d) return '';
    if (d.kind === 'createFile') return t('filesView.dialog.createFile.title');
    if (d.kind === 'createFolder') return t('filesView.dialog.createFolder.title');
    return t('filesView.dialog.rename.title');
  });

  const dialogDescription = computed(() => {
    const d = tree.dialog();
    if (!d) return '';
    if (d.kind === 'rename') return t('filesView.dialog.rename.description', { name: d.target.name });
    const displayParent = relativeFsDisplayPath(props.directory, d.parentPath) || t('filesView.dialog.rootFallback');
    return t(
      d.kind === 'createFile' ? 'filesView.dialog.createFile.description' : 'filesView.dialog.createFolder.description',
      { path: displayParent },
    );
  });

  return (
    <View testID="desktop-files-tree" style={{ flex: 1, flexDirection: 'column' }}>
      <View
        style={{
          paddingHorizontal: 8,
          paddingVertical: 6,
          borderBottomWidth: 0.5,
          borderBottomColor: p().divider,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 4,
        }}
      >
        <View
          style={{
            flex: 1,
            minWidth: 0,
            height: 28,
            paddingHorizontal: 8,
            borderRadius: 8,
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
            testID="desktop-files-search"
            value={tree.filter()}
            onChange={e => setTree('filter', e.value)}
            placeholder={t('filesView.tree.search.placeholder')}
            style={{
              flex: 1,
              minWidth: 0,
              height: 26,
              color: p().foreground,
              fontSize: 12,
            }}
          />
          <If when={tree.filter().trim().length > 0}>
            <Button
              testID="desktop-files-search-clear"
              accessibilityLabel={t('filesView.tree.search.clearAria')}
              style={{
                width: 18,
                height: 18,
                borderRadius: 4,
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
              hoverStyle={{ backgroundColor: p().hover }}
              onPress={() => setTree({ filter: '', searchHits: null, searching: false })}
            >
              <Icon name="close" size={12} color={p().mutedForeground} />
            </Button>
          </If>
        </View>

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 }}>
          <FilesHeaderIconButton
            testID="desktop-files-new-file"
            tooltip={t('filesView.tree.actions.newFileTitle')}
            accessibilityLabel={t('filesView.tree.actions.newFileTitle')}
            disabled={!props.directory}
            onPress={() => openDialog({ kind: 'createFile', parentPath: props.directory })}
          >
            <Icon name="file-add" size={14} color={p().mutedForeground} />
          </FilesHeaderIconButton>
          <FilesHeaderIconButton
            testID="desktop-files-new-folder"
            tooltip={t('filesView.tree.actions.newFolderTitle')}
            accessibilityLabel={t('filesView.tree.actions.newFolderTitle')}
            disabled={!props.directory}
            onPress={() => openDialog({ kind: 'createFolder', parentPath: props.directory })}
          >
            <Icon name="folder-add" size={14} color={p().mutedForeground} />
          </FilesHeaderIconButton>
          <FilesHeaderIconButton
            testID="desktop-files-refresh"
            tooltip={t('filesView.tree.actions.refreshTitle')}
            accessibilityLabel={t('filesView.tree.actions.refreshTitle')}
            disabled={!props.directory}
            onPress={refreshRoot}
          >
            <DesktopSpinner name="refresh" size={14} color={p().mutedForeground} spinning={rootQuery.isFetching()} />
          </FilesHeaderIconButton>
          <FilesHeaderIconButton
            testID="desktop-files-toggle-expand"
            tooltip={hasExpandedDirs() ? t('sidebarFilesTree.actions.collapseAllTitle') : t('sidebarFilesTree.actions.expandAllTitle')}
            accessibilityLabel={hasExpandedDirs() ? t('sidebarFilesTree.actions.collapseAllTitle') : t('sidebarFilesTree.actions.expandAllTitle')}
            disabled={!canToggleExpand() || tree.expandingAll()}
            onPress={() => { void toggleAllDirectories(); }}
          >
            <Icon
              name={hasExpandedDirs() ? 'contract-up-down' : 'expand-up-down'}
              size={14}
              color={p().mutedForeground}
            />
          </FilesHeaderIconButton>
        </View>
      </View>

      <If when={tree.searching() && (tree.searchHits()?.length ?? 0) === 0}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, paddingVertical: 8 }}>
          <DesktopSpinner name="loader-4" size={13} color={p().mutedForeground} spinning />
          <Text style={{ fontSize: 12, color: p().mutedForeground }}>{t('filesView.tree.search.searching')}</Text>
        </View>
      </If>

      <If when={!isSearchMode() && rootQuery.isFetching() && (rootQuery.data()?.length ?? 0) === 0}>
        <Text style={{ fontSize: 12, color: p().mutedForeground, padding: 12 }}>{t('common.loading')}</Text>
      </If>
      <If when={!isSearchMode() && !!rootQuery.error()}>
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

      <If when={isSearchMode()}>
        <List
          testID="desktop-files-search-results"
          each={tree.searchHits() ?? []}
          keyExtractor={item => item.path}
          estimatedItemSize={26}
          style={{ flex: 1 }}
          contentStyle={{ paddingHorizontal: 6, paddingVertical: 4 }}
        >
          {itemAccessor => {
            const item = () => itemAccessor();
            const activeFile = () => activeTabs.has(desktopScopedTabId(`file:${item().path}`, props.remote));
            return (
              <Button
                style={{
                  height: 26,
                  flexShrink: 0,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  backgroundColor: activeFile() ? p().selection : 'transparent',
                }}
                hoverStyle={{ backgroundColor: p().hover }}
                onPress={() => openFileTab(item().path, item().name)}
                onContextMenu={e => {
                  const cur = item();
                  showEntryContextMenu({ name: cur.name, path: cur.path, isDirectory: false }, e.pagePosition);
                }}
              >
                <NativeFileTypeIcon path={item().path} size={14} />
                <Text
                  style={{
                    fontSize: 12,
                    color: p().foreground,
                    flex: 1,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis-middle',
                  }}
                >
                  {item().relativePath}
                </Text>
              </Button>
            );
          }}
        </List>
      </If>

      <If when={!isSearchMode()}>
        <List
          testID="desktop-files-list"
          each={treeMotion.entries()}
          keyExtractor={entry => entry.key}
          estimatedItemSize={26}
          style={{ flex: 1 }}
          contentStyle={{ paddingHorizontal: 6, paddingVertical: 4 }}
        >
          {entryAccessor => {
            const item = () => entryAccessor().item;
            let lastChevronPath: string | null = null;
            const chevronStyle = () => {
              const path = item().entry.path;
              const animate = lastChevronPath === path;
              lastChevronPath = path;
              return { flexShrink: 0, ...projectChevronStyle(item().expanded, animate) };
            };
            const activeFile = () => {
              const entry = item().entry;
              return !entry.isDirectory && activeTabs.has(desktopScopedTabId(`file:${entry.path}`, props.remote));
            };
            return (
              <SessionListAnimatedRow
                controller={treeMotion}
                itemKey={() => entryAccessor().key}
                exiting={() => entryAccessor().exiting}
              >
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
                      openFileTab(entry.path, entry.name);
                    }
                  }}
                  onContextMenu={e => {
                    showEntryContextMenu(item().entry, e.pagePosition);
                  }}
                >
                  <If when={item().entry.isDirectory}>
                    <View style={chevronStyle()}>
                      <Icon name="arrow-down-s" size={13} color={p().mutedForeground} />
                    </View>
                    <Icon
                      name={item().expanded ? 'folder-open-fill' : 'folder-3-fill'}
                      size={14}
                      color={p().mutedForeground}
                    />
                  </If>
                  <If when={!item().entry.isDirectory}>
                    <View style={{ width: 13 }} />
                    <NativeFileTypeIcon path={item().entry.path} size={14} />
                  </If>
                  <Text style={{ fontSize: 12, color: p().foreground, flex: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                    {item().entry.name}
                  </Text>
                </Button>
              </SessionListAnimatedRow>
            );
          }}
        </List>
      </If>

      <DesktopModalOverlay
        testID="desktop-files-dialog"
        open={() => tree.dialog() !== null}
        onClose={closeDialog}
        zIndex={88}
        padding={24}
      >
        <View style={{ ...desktopGlassModalStyle(18), width: 380, maxWidth: '90%', padding: 18, gap: 12 }}>
          <View style={{ gap: 4 }}>
            <Text style={{ fontSize: 15, fontWeight: '600', color: p().foreground }}>{dialogTitle()}</Text>
            <Text
              style={{
                fontSize: 12,
                color: p().mutedForeground,
                numberOfLines: 2,
                textOverflow: 'ellipsis-middle',
              }}
            >
              {dialogDescription()}
            </Text>
          </View>
          <Input
            testID="desktop-files-dialog-input"
            autoFocus
            value={tree.dialogInput()}
            onChange={e => setTree({ dialogInput: e.value, dialogError: '' })}
            onSubmit={() => { void submitDialog(); }}
            placeholder={
              tree.dialog()?.kind === 'rename'
                ? t('filesView.dialog.rename.placeholder')
                : t('filesView.dialog.namePlaceholder')
            }
            style={{
              height: 36,
              paddingHorizontal: 10,
              borderRadius: 10,
              borderWidth: 0.5,
              borderColor: desktopGlassDividerColor(),
              backgroundColor: desktopGlassInsetFill(),
              color: p().foreground,
              fontSize: 13,
            }}
          />
          <If when={!!tree.dialogError()}>
            <Text style={{ fontSize: 12, color: p().error }}>{tree.dialogError()}</Text>
          </If>
          <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 8 }}>
            <Button
              testID="desktop-files-dialog-cancel"
              disabled={tree.dialogBusy()}
              style={{
                height: 32,
                paddingHorizontal: 14,
                borderRadius: 8,
                backgroundColor: 'transparent',
                alignItems: 'center',
                justifyContent: 'center',
                ...desktopSpringTransition(),
              }}
              hoverStyle={desktopGlassPillHoverStyle()}
              activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
              onPress={closeDialog}
            >
              <Text style={{ fontSize: 13, color: p().mutedForeground }}>{t('filesView.dialog.cancel')}</Text>
            </Button>
            <Button
              testID="desktop-files-dialog-confirm"
              disabled={tree.dialogBusy() || !tree.dialogInput().trim()}
              style={{
                height: 32,
                paddingHorizontal: 14,
                borderRadius: 8,
                backgroundColor: p().buttonSolid,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: tree.dialogBusy() || !tree.dialogInput().trim() ? 0.45 : 1,
                ...desktopSpringTransition(),
              }}
              hoverStyle={
                tree.dialogBusy() || !tree.dialogInput().trim()
                  ? undefined
                  : desktopGlassPillHoverStyle({ backgroundColor: p().buttonSolidHover, prominent: true })
              }
              activeStyle={
                tree.dialogBusy() || !tree.dialogInput().trim() ? undefined : DESKTOP_GLASS_PILL_ACTIVE_STYLE
              }
              onPress={() => { void submitDialog(); }}
            >
              <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
                {t('filesView.dialog.confirm')}
              </Text>
            </Button>
          </View>
        </View>
      </DesktopModalOverlay>
    </View>
  );
}
