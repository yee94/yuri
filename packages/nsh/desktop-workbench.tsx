import { cleanup, computed, effect, keymap, List, openUrl, platform, Scroll, signal, Text, untracked, View, WebView, windowSize, type Signal } from 'nsh';
import {
  Button,
  DiffView,
  Editor,
  Input,
  ResizablePanel,
  ResizablePanelGroup,
} from 'nsh/base';
import { formatContextTokens } from '../ui/src/mobile/chat/mobileContextUsage';
import { nativeAppearance } from './appearance';
import { nativeDiffLayout } from './chat-changes-layout';
import { deviceAppearance } from './device-appearance';
import { NativeFileTypeIcon } from './file-type-icon';
import { Icon } from './Icon';
import { t } from './i18n';
import { NativeMessageText } from './message-text';
import { list, record, text } from './model';
import { createChangesOwner } from './chat-changes-owner';
import { NativeWorkspaceChanges } from './chat-changes-workspace';
import { query, sessionPath } from './runtime';
import { app, captureHostRequest, run } from './state';
import {
  desktopCloseContextTab,
  desktopCurrentDirectory,
  desktopOpenContextTab,
  desktopOpenRightSidebar,
  desktopOpenSession,
  desktopState,
  schedulePersistDesktopLayout,
  type DesktopContextTab,
} from './desktop-state';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DESKTOP_SPLIT_HANDLE_CLASS,
  DESKTOP_SPLIT_THUMB_CLASS,
  desktopConfigurePanelLayout,
  DesktopSpinner,
} from './desktop-motion';
import { DESKTOP_GEOMETRY, desktopPalette } from './desktop-theme';
import { desktopLeftControlsClearance, DesktopWindowsWindowControls } from './desktop-titlebar';
import {
  DesktopGuiPluginSurface,
  desktopGuiPluginsAvailable,
  type DesktopGuiPluginPhase,
} from './desktop-gui-plugins';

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

function DesktopFilesTreePane(props: { directory: string }) {
  const p = () => desktopPalette();
  const entries = signal<FsEntry[]>([]);
  const expanded = signal<Map<string, FsEntry[]>>(new Map());
  const loading = signal(false);
  const error = signal('');
  const filter = signal('');

  const activeSignals = new Map<string, Signal<boolean>>();
  let lastActiveTabId = untracked(() => desktopState.activeContextTabId());

  function activeSignalForTab(tabId: string): Signal<boolean> {
    let sig = activeSignals.get(tabId);
    if (!sig) {
      sig = signal(lastActiveTabId === tabId);
      activeSignals.set(tabId, sig);
    }
    return sig;
  }

  effect(() => {
    const nextId = desktopState.activeContextTabId();
    if (nextId === lastActiveTabId) return;
    const prevId = lastActiveTabId;
    lastActiveTabId = nextId;
    untracked(() => {
      if (prevId) activeSignals.get(prevId)?.set(false);
      if (nextId) activeSignals.get(nextId)?.set(true);
    });
  });

  cleanup(() => {
    activeSignals.clear();
  });

  async function loadDir(dir: string): Promise<FsEntry[]> {
    const req = captureHostRequest();
    const res = record(await req(`/api/fs/list?path=${encodeURIComponent(dir)}`));
    const items = list(res.entries ?? res.files ?? res.data);
    return items
      .map(item => ({
        name: text(item.name) || basename(text(item.path)),
        path: text(item.path),
        isDirectory: item.isDirectory === true || item.type === 'directory',
      }))
      .filter(item => !!item.path)
      .sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }

  let rootSeq = 0;
  cleanup(() => {
    rootSeq++;
  });

  async function refreshRoot() {
    const seq = ++rootSeq;
    const dir = props.directory;
    if (!dir) {
      entries.set([]);
      return;
    }
    loading.set(true);
    error.set('');
    try {
      const loaded = await loadDir(dir);
      if (seq !== rootSeq) return;
      entries.set(loaded);
      expanded.set(new Map());
    } catch (err) {
      if (seq !== rootSeq) return;
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === rootSeq) loading.set(false);
    }
  }

  effect(() => {
    props.directory;
    untracked(() => { void refreshRoot(); });
  });

  async function toggleFolder(entry: FsEntry) {
    if (expanded().has(entry.path)) {
      const next = new Map(expanded());
      next.delete(entry.path);
      expanded.set(next);
      return;
    }
    const seq = rootSeq;
    try {
      const children = await loadDir(entry.path);
      if (seq !== rootSeq) return;
      const next = new Map(expanded());
      next.set(entry.path, children);
      expanded.set(next);
    } catch {
      // Ignore unreadable directories.
    }
  }

  const flattened = computed<FlattenedFsRow[]>(() => {
    const q = filter().trim().toLowerCase();
    const expandedMap = expanded();
    const collect = (items: FsEntry[], depth: number): FlattenedFsRow[] => {
      const out: FlattenedFsRow[] = [];
      for (const entry of items) {
        const children = entry.isDirectory ? expandedMap.get(entry.path) : undefined;
        const isExpanded = children !== undefined;
        const childRows = children ? collect(children, depth + 1) : [];
        const nameMatches = !q || entry.name.toLowerCase().includes(q);
        if (nameMatches || childRows.length > 0) {
          out.push({ entry, depth, expanded: isExpanded });
          for (const child of childRows) out.push(child);
        }
      }
      return out;
    };
    return collect(entries(), 0);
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
            value={filter()}
            onChange={e => filter.set(e.value)}
            placeholder={t('filesView.tree.search.placeholder')}
            style={{
              flex: 1,
              height: 26,
              color: p().foreground,
              fontSize: 12,
            }}
          />
        </View>
        <Button
          accessibilityLabel={t('filesView.tree.actions.refreshTitle')}
          style={{
            width: 28,
            height: 28,
            borderRadius: 6,
            alignItems: 'center',
            justifyContent: 'center',
            ...DESKTOP_BTN_TRANSITION,
          }}
          hoverStyle={{ backgroundColor: p().hover }}
          activeStyle={{ backgroundColor: p().selection }}
          onPress={() => { void refreshRoot(); }}
        >
          <DesktopSpinner name="refresh" size={14} color={p().mutedForeground} spinning={loading()} />
        </Button>
      </View>

      <If when={loading() && entries().length === 0}>
        <Text style={{ fontSize: 12, color: p().mutedForeground, padding: 12 }}>{t('common.loading')}</Text>
      </If>
      <If when={!!error()}>
        <Text style={{ fontSize: 12, color: p().error, padding: 12 }}>{error()}</Text>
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
            if (entry.isDirectory) return false;
            return activeSignalForTab(`file:${entry.path}`)();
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
  let alive = true;
  cleanup(() => {
    alive = false;
  });
  const owner = createChangesOwner({ kind: 'workspace', directory: props.directory }, () => alive);

  // Open selected changed file in native DiffView tab whenever user clicks a file in Git sidebar
  let lastSelectedKey = '';
  effect(() => {
    const st = owner.state();
    if (!st.path) return;
    const key = `${st.path}:${st.staged ? 'staged' : 'unstaged'}`;
    if (key === lastSelectedKey) return;
    lastSelectedKey = key;
    untracked(() => {
      desktopOpenContextTab({
        id: `diff:${props.directory}:${st.path}:${st.staged ? 's' : 'u'}`,
        kind: 'diff',
        title: basename(st.path),
        directory: props.directory,
        path: st.path,
        staged: st.staged,
      });
    });
  });

  return (
    <View style={{ flex: 1 }}>
      <NativeWorkspaceChanges
        owner={owner}
        active
        bottomInset={12}
        onOpenDiff={() => {
          const first = owner.state().snapshot?.files[0];
          desktopOpenContextTab({
            id: `diff:${props.directory}:${first?.path ?? ''}`,
            kind: 'diff',
            title: first?.path ? basename(first.path) : t('contextPanel.mode.workingDiff'),
            directory: props.directory,
            path: first?.path,
          });
        }}
      />
    </View>
  );
}

function DesktopGitSidebarPane(props: { directory: string }) {
  const p = () => desktopPalette();
  return (
    <View testID="desktop-git-sidebar" style={{ flex: 1, flexDirection: 'column' }}>
      <If
        when={!!props.directory}
        else={() => (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 16 }}>
            <Text style={{ fontSize: 12, color: p().mutedForeground }}>
              {t('diffView.state.selectSessionDirectory')}
            </Text>
          </View>
        )}
      >
        <Each of={props.directory ? [props.directory] : []} key={d => d}>
          {dir => <DesktopGitDirectoryChanges directory={dir()} />}
        </Each>
      </If>
    </View>
  );
}

function DesktopFileTabContent(props: { tab: Extract<DesktopContextTab, { kind: 'file' }>; active: () => boolean }) {
  const p = () => desktopPalette();
  const content = signal('');
  const original = signal('');
  const loading = signal(true);
  const saving = signal(false);
  const error = signal('');
  const previewMarkdown = signal(false);
  const pluginPhase = signal<DesktopGuiPluginPhase | 'idle'>('idle');
  const pluginViewMode = signal<'preview' | 'source'>('preview');
  let loadSeq = 0;
  cleanup(() => {
    loadSeq++;
  });

  const dirty = computed(() => content() !== original());
  const isMarkdown = () => /\.(md|markdown)$/i.test(props.tab.path);
  const canTryGuiPlugin = computed(
    () => desktopGuiPluginsAvailable() && !!props.tab.directory && !!props.tab.path,
  );
  const pluginMatched = computed(
    () => pluginPhase() === 'mounted' || pluginPhase() === 'source',
  );
  const showGuiPluginPreview = computed(
    () =>
      canTryGuiPlugin() &&
      pluginPhase() !== 'unmatched' &&
      pluginPhase() !== 'error' &&
      pluginPhase() !== 'closed',
  );

  async function loadFile() {
    const seq = ++loadSeq;
    loading.set(true);
    error.set('');
    try {
      const req = captureHostRequest();
      const params = new URLSearchParams({ path: props.tab.path });
      if (props.tab.directory) params.set('directory', props.tab.directory);
      const raw = await req(`/api/fs/read?${params.toString()}`);
      if (seq !== loadSeq) return;
      let value = '';
      if (typeof raw === 'string') {
        value = raw;
      } else {
        const res = record(raw);
        if (typeof res.content === 'string') value = res.content;
        else if (typeof res.text === 'string') value = res.text;
        else if (typeof res.data === 'string') value = res.data;
        else if (raw !== null && raw !== undefined && typeof raw === 'object') {
          value = JSON.stringify(raw, null, 2);
        }
      }
      original.set(value);
      content.set(value);
    } catch (err) {
      if (seq !== loadSeq) return;
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeq) loading.set(false);
    }
  }

  async function saveFile() {
    if (!dirty() || saving()) return;
    saving.set(true);
    try {
      await run(async () => {
        const req = captureHostRequest();
        const writeUrl = props.tab.directory
          ? `/api/fs/write?${query(props.tab.directory)}`
          : '/api/fs/write';
        await req(writeUrl, 'POST', {
          path: props.tab.path,
          content: content(),
        });
        original.set(content());
      });
    } finally {
      saving.set(false);
    }
  }

  const isVisibleActive = () =>
    props.active() &&
    desktopState.contextPanelOpen() &&
    desktopState.activeMainTab() === 'chat' &&
    !desktopState.settingsOpen() &&
    !desktopState.commandPaletteOpen() &&
    !desktopState.shortcutsHelpOpen() &&
    !desktopState.addProjectDialogOpen() &&
    !desktopState.addConnectionDialogOpen();

  effect(() => {
    if (!isVisibleActive()) return;
    const unbind = keymap.bind(
      'mod+s',
      () => {
        if (dirty()) void saveFile();
      },
      { when: 'always' },
    );
    cleanup(unbind);
  });

  effect(() => {
    props.tab.path;
    props.tab.directory;
    untracked(() => {
      pluginPhase.set('idle');
      pluginViewMode.set('preview');
      void loadFile();
    });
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
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <If when={pluginMatched()}>
            <Button
              testID="desktop-file-plugin-mode-toggle"
              style={{
                height: 24,
                paddingHorizontal: 8,
                borderRadius: 6,
                backgroundColor: pluginViewMode() === 'preview' ? p().selection : p().buttonSolid,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{
                backgroundColor:
                  pluginViewMode() === 'preview' ? p().selection : p().buttonSolidHover,
              }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() =>
                pluginViewMode.set(pluginViewMode() === 'preview' ? 'source' : 'preview')
              }
            >
              <Text style={{ fontSize: 11, color: p().foreground }}>
                {pluginViewMode() === 'preview'
                  ? t('guiPlugins.preview.viewSource')
                  : t('contextPanel.mode.preview')}
              </Text>
            </Button>
          </If>
          <If when={isMarkdown() && !(pluginMatched() && pluginViewMode() === 'preview')}>
            <Button
              style={{
                height: 24,
                paddingHorizontal: 8,
                borderRadius: 6,
                backgroundColor: previewMarkdown() ? p().selection : p().buttonSolid,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: previewMarkdown() ? p().selection : p().buttonSolidHover }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => previewMarkdown.set(!previewMarkdown())}
            >
              <Text style={{ fontSize: 11, color: p().foreground }}>
                {previewMarkdown()
                  ? t('guiPlugins.preview.viewSource')
                  : t('contextPanel.mode.preview')}
              </Text>
            </Button>
          </If>
          <Button
            testID="desktop-file-save-button"
            disabled={!dirty() || saving()}
            style={{
              height: 24,
              paddingHorizontal: 10,
              borderRadius: 6,
              backgroundColor: p().buttonSolid,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: dirty() ? 1 : 0.45,
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().buttonSolidHover }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={() => { void saveFile(); }}
          >
            <Text style={{ fontSize: 11, fontWeight: '500', color: p().foreground }}>
              {saving() ? t('filesView.editor.saving') : t('settings.plugins.page.action.save')}
            </Text>
          </Button>
        </View>
      </View>

      <If when={showGuiPluginPreview()}>
        <View
          testID="desktop-file-gui-plugin-preview"
          style={{
            flex: 1,
            display: pluginMatched() && pluginViewMode() === 'preview' ? 'flex' : 'none',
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
              pluginPhase.set(next);
            }}
          />
        </View>
      </If>

      <If when={!pluginMatched() || pluginViewMode() === 'source'}>
        <If when={loading()}>
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ fontSize: 13, color: p().mutedForeground }}>{t('common.loading')}</Text>
          </View>
        </If>

        <If when={!loading() && !!error()}>
          <View style={{ padding: 16 }}>
            <Text style={{ fontSize: 13, color: p().error }}>{error()}</Text>
          </View>
        </If>

        <If when={!loading() && !error()}>
          <If
            when={previewMarkdown() && isMarkdown()}
            else={() => (
              <Editor
                value={content()}
                onChange={e => content.set(e.value)}
                language={guessLanguage(props.tab.path)}
                fontSize={desktopEditorFontSize()}
                lineNumbers
                style={{ flex: 1 }}
              />
            )}
          >
            <Scroll style={{ flex: 1, padding: 20 }}>
              <NativeMessageText markdown={content()} selectable />
            </Scroll>
          </If>
        </If>
      </If>
    </View>
  );
}

function DesktopDiffTabContent(props: { tab: Extract<DesktopContextTab, { kind: 'diff' }> }) {
  const p = () => desktopPalette();
  const rawPatch = signal('');
  const resolvedPath = signal(props.tab.path ?? '');
  const loading = signal(true);
  const error = signal('');
  const layout = signal<'unified' | 'split'>(untracked(preferredDiffLayout));
  let userToggledLayout = false;
  let diffSeq = 0;
  cleanup(() => {
    diffSeq++;
  });

  effect(() => {
    const preferred = preferredDiffLayout();
    if (!userToggledLayout) {
      untracked(() => layout.set(preferred));
    }
  });

  async function loadDiff() {
    const seq = ++diffSeq;
    loading.set(true);
    error.set('');
    try {
      const req = captureHostRequest();
      let targetPath = props.tab.path ?? '';
      if (!targetPath) {
        const statusRes = record(await req(`/api/git/status?${query(props.tab.directory)}`));
        const files = list(statusRes.files);
        targetPath = text(files[0]?.path);
      }
      if (seq !== diffSeq) return;
      resolvedPath.set(targetPath);
      if (!targetPath) {
        rawPatch.set('');
        return;
      }
      const params = new URLSearchParams({ directory: props.tab.directory, path: targetPath });
      if (props.tab.staged) params.set('staged', 'true');
      const res = await req(`/api/git/diff?${params.toString()}`);
      if (seq !== diffSeq) return;
      const patch =
        typeof res === 'string'
          ? res
          : text(record(res).diff) || text(record(res).patch) || '';
      rawPatch.set(patch);
    } catch (err) {
      if (seq !== diffSeq) return;
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === diffSeq) loading.set(false);
    }
  }

  effect(() => {
    props.tab.directory;
    props.tab.path;
    props.tab.staged;
    untracked(() => { void loadDiff(); });
  });

  return (
    <View testID="desktop-diff-pane" style={{ flex: 1, flexDirection: 'column' }}>
      <View
        style={{
          height: 34,
          paddingHorizontal: 12,
          borderBottomWidth: 1,
          borderBottomColor: p().divider,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <Text style={{ fontSize: 12, color: p().mutedForeground, flex: 1, numberOfLines: 1, textOverflow: 'ellipsis' }}>
          {resolvedPath() || props.tab.directory}
        </Text>
        <View style={{ flexDirection: 'row', gap: 4 }}>
          <Button
            style={{
              height: 24,
              paddingHorizontal: 8,
              borderRadius: 6,
              backgroundColor: layout() === 'unified' ? p().selection : 'transparent',
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: layout() === 'unified' ? p().selection : p().hover }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={() => {
              userToggledLayout = true;
              layout.set('unified');
            }}
          >
            <Text style={{ fontSize: 11, color: p().foreground }}>
              {t('settings.yuri.visual.option.diffLayout.inline.label')}
            </Text>
          </Button>
          <Button
            style={{
              height: 24,
              paddingHorizontal: 8,
              borderRadius: 6,
              backgroundColor: layout() === 'split' ? p().selection : 'transparent',
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: layout() === 'split' ? p().selection : p().hover }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={() => {
              userToggledLayout = true;
              layout.set('split');
            }}
          >
            <Text style={{ fontSize: 11, color: p().foreground }}>
              {t('settings.yuri.visual.option.diffLayout.sideBySide.label')}
            </Text>
          </Button>
          <Button
            accessibilityLabel={t('filesView.tree.actions.refreshTitle')}
            style={{
              width: 24,
              height: 24,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={() => { void loadDiff(); }}
          >
            <DesktopSpinner name="refresh" size={13} color={p().mutedForeground} spinning={loading()} />
          </Button>
        </View>
      </View>

      <If when={loading()}>
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ fontSize: 13, color: p().mutedForeground }}>{t('common.loading')}</Text>
        </View>
      </If>

      <If when={!loading() && !!error()}>
        <View style={{ padding: 16 }}>
          <Text style={{ fontSize: 13, color: p().error }}>{error()}</Text>
        </View>
      </If>

      <If when={!loading() && !error()}>
        <If
          when={!!rawPatch().trim()}
          else={() => (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 20 }}>
              <Text style={{ fontSize: 13, color: p().mutedForeground }}>
                {t('diffView.state.cleanWorkingTree')}
              </Text>
            </View>
          )}
        >
          <DiffView patch={rawPatch()} layout={layout()} fontSize={desktopDiffFontSize()} style={{ flex: 1 }} />
        </If>
      </If>
    </View>
  );
}

function DesktopContextTabContent(props: { tab: Extract<DesktopContextTab, { kind: 'context' }> }) {
  const p = () => desktopPalette();
  const data = signal<Record<string, unknown> | null>(null);
  const loading = signal(true);
  const error = signal('');
  const compacting = signal(false);
  let alive = true;
  let loadSeq = 0;

  cleanup(() => {
    alive = false;
    loadSeq++;
  });

  async function load() {
    const seq = ++loadSeq;
    loading.set(true);
    error.set('');
    try {
      const req = captureHostRequest();
      const raw = record(
        await req(`/api/session/${encodeURIComponent(props.tab.sessionId)}?${query(props.tab.directory)}`),
      );
      if (!alive || seq !== loadSeq) return;
      data.set(record(raw.data ?? raw));
    } catch (err) {
      if (!alive || seq !== loadSeq) return;
      data.set(null);
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      if (alive && seq === loadSeq) loading.set(false);
    }
  }

  async function triggerCompact() {
    if (compacting() || !props.tab.sessionId) return;
    compacting.set(true);
    try {
      await run(async () => {
        const req = captureHostRequest();
        await req(`${sessionPath(props.tab.sessionId, 'compact')}?${query(props.tab.directory)}`, 'POST', {
          delivery: 'queue',
        });
      });
      if (alive) void load();
    } finally {
      if (alive) compacting.set(false);
    }
  }

  effect(() => {
    props.tab.sessionId;
    props.tab.directory;
    untracked(() => { void load(); });
  });

  const usage = () => record(data()?.contextUsage ?? data()?.usage);
  const usedTokens = () => {
    const val = usage().totalTokens;
    return typeof val === 'number' && Number.isFinite(val) ? val : null;
  };
  const contextLimit = () => {
    const val = usage().contextLimit;
    return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : null;
  };
  const outputLimit = () => {
    const val = usage().outputLimit;
    return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : null;
  };
  const percentage = () => {
    const rawPct = usage().percentage;
    if (typeof rawPct === 'number' && Number.isFinite(rawPct)) return Math.max(0, Math.min(100, rawPct));
    const used = usedTokens();
    const limit = contextLimit();
    if (used !== null && limit !== null) return Math.max(0, Math.min(100, (used / limit) * 100));
    return null;
  };
  const freeTokens = () => {
    const used = usedTokens();
    const limit = contextLimit();
    if (used === null || limit === null) return null;
    return Math.max(0, limit - used);
  };
  const barColor = () => {
    const pct = percentage() ?? 0;
    if (pct >= 85) return p().error;
    if (pct >= 65) return p().warning;
    return p().primary;
  };
  const healthLabel = () => {
    const pct = percentage();
    if (pct === null) return null;
    if (pct >= 85) return t('contextSidebar.window.health.bad');
    if (pct >= 65) return t('contextSidebar.window.health.warn');
    return t('contextSidebar.window.health.ok');
  };
  const sessionTitle = () => text(data()?.title) || t('contextSidebar.session.untitled');
  const modelLabel = () => {
    const m = record(data()?.model);
    const provider = text(m.providerID);
    const modelId = text(m.id ?? m.modelID);
    if (provider && modelId) return `${provider} / ${modelId}`;
    return modelId || provider;
  };
  const isPending = () => usage().pending === true;

  return (
    <Scroll testID="desktop-context-usage-pane" style={{ flex: 1, padding: 16 }}>
      <View style={{ gap: 14 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ fontSize: 15, fontWeight: '600', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {t('contextUsage.mobile.title')}
            </Text>
            <Text style={{ fontSize: 12, color: p().mutedForeground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
              {modelLabel() ? `${sessionTitle()} · ${modelLabel()}` : sessionTitle()}
            </Text>
          </View>
          <Button
            accessibilityLabel={t('filesView.tree.actions.refreshTitle')}
            style={{
              width: 26,
              height: 26,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={() => { void load(); }}
          >
            <DesktopSpinner name="refresh" size={13} color={p().mutedForeground} spinning={loading()} />
          </Button>
        </View>

        <If when={loading() && !data()}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 12 }}>
            <DesktopSpinner size={14} color={p().mutedForeground} />
            <Text style={{ fontSize: 13, color: p().mutedForeground }}>{t('common.loading')}</Text>
          </View>
        </If>

        <If when={!!error()}>
          <View
            style={{
              padding: 12,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: p().error,
              backgroundColor: p().card,
            }}
          >
            <Text style={{ fontSize: 12, color: p().error }}>{error()}</Text>
          </View>
        </If>

        <If when={!loading() || !!data()}>
          <View
            style={{
              padding: 14,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: p().border,
              backgroundColor: p().card,
              gap: 12,
            }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <Text style={{ fontSize: 12, fontWeight: '500', color: p().mutedForeground }}>
                {t('contextSidebar.window.title')}
              </Text>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <If when={!!healthLabel()}>
                  <View
                    style={{
                      paddingHorizontal: 7,
                      paddingVertical: 2,
                      borderRadius: 999,
                      backgroundColor: p().muted,
                    }}
                  >
                    <Text style={{ fontSize: 11, fontWeight: '500', color: barColor() }}>
                      {healthLabel() ?? ''}
                    </Text>
                  </View>
                </If>
                <Text style={{ fontSize: 12, fontWeight: '600', color: p().foreground }}>
                  {percentage() !== null
                    ? t('contextSidebar.context.percentUsed', { percent: String(Math.round(percentage()!)) })
                    : '—'}
                </Text>
              </View>
            </View>

            {/* Visual usage progress bar */}
            <View
              style={{
                height: 8,
                borderRadius: 4,
                backgroundColor: p().muted,
                overflow: 'hidden',
                flexDirection: 'row',
              }}
            >
              <If when={(percentage() ?? 0) > 0}>
                <View
                  style={{
                    width: `${Math.max(2, Math.round(percentage() ?? 0))}%`,
                    height: 8,
                    borderRadius: 4,
                    backgroundColor: barColor(),
                  }}
                />
              </If>
            </View>

            <If when={isPending()}>
              <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                {t('contextUsage.pendingDescription')}
              </Text>
            </If>

            {/* Token breakdown metrics */}
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <View
                style={{
                  flex: 1,
                  minWidth: 0,
                  padding: 10,
                  borderRadius: 8,
                  backgroundColor: p().background,
                  borderWidth: 1,
                  borderColor: p().divider,
                  gap: 2,
                }}
              >
                <Text style={{ fontSize: 11, color: p().mutedForeground, numberOfLines: 1 }}>
                  {t('contextUsage.mobile.usedTokens')}
                </Text>
                <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground }}>
                  {usedTokens() !== null ? formatContextTokens(usedTokens()!) : '—'}
                </Text>
              </View>
              <View
                style={{
                  flex: 1,
                  minWidth: 0,
                  padding: 10,
                  borderRadius: 8,
                  backgroundColor: p().background,
                  borderWidth: 1,
                  borderColor: p().divider,
                  gap: 2,
                }}
              >
                <Text style={{ fontSize: 11, color: p().mutedForeground, numberOfLines: 1 }}>
                  {t('contextUsage.mobile.contextLimit')}
                </Text>
                <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground }}>
                  {contextLimit() !== null ? formatContextTokens(contextLimit()!) : '—'}
                </Text>
              </View>
              <View
                style={{
                  flex: 1,
                  minWidth: 0,
                  padding: 10,
                  borderRadius: 8,
                  backgroundColor: p().background,
                  borderWidth: 1,
                  borderColor: p().divider,
                  gap: 2,
                }}
              >
                <Text style={{ fontSize: 11, color: p().mutedForeground, numberOfLines: 1 }}>
                  {t('contextSidebar.window.freeSpace')}
                </Text>
                <Text style={{ fontSize: 13, fontWeight: '600', color: p().foreground }}>
                  {freeTokens() !== null ? formatContextTokens(freeTokens()!) : '—'}
                </Text>
              </View>
            </View>

            <If when={outputLimit() !== null}>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                  {t('contextUsage.mobile.outputLimit')}
                </Text>
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                  {formatContextTokens(outputLimit()!)}
                </Text>
              </View>
            </If>
          </View>

          {/* Compaction hint & action */}
          <View
            style={{
              padding: 12,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: p().divider,
              backgroundColor: p().card,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <Text style={{ flex: 1, fontSize: 12, color: p().mutedForeground, lineHeight: 17 }}>
              {t('chat.commandAutocomplete.command.compactDescription')}
            </Text>
            <Button
              testID="desktop-context-compact-button"
              disabled={compacting() || loading()}
              style={{
                height: 28,
                paddingHorizontal: 10,
                borderRadius: 6,
                backgroundColor: p().buttonSolid,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 5,
                flexShrink: 0,
                opacity: compacting() || loading() ? 0.55 : 1,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().buttonSolidHover }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => { void triggerCompact(); }}
            >
              <If
                when={compacting()}
                else={<Icon name="contract-up-down" size={13} color={p().foreground} />}
              >
                <DesktopSpinner size={12} color={p().foreground} />
              </If>
              <Text style={{ fontSize: 12, fontWeight: '500', color: p().foreground }}>
                {compacting() ? t('chat.activity.compacting') : t('chat.leaderKey.action.compact')}
              </Text>
            </Button>
          </View>
        </If>
      </View>
    </Scroll>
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
  const addressInput = signal(initialUrl);
  const currentUrl = signal(initialUrl);
  const reloadNonce = signal(0);
  const loadError = signal('');

  const navigate = (raw?: string) => {
    const target = normalizeBrowserUrl(raw ?? addressInput());
    loadError.set('');
    addressInput.set(target);
    currentUrl.set(target);
    reloadNonce.set(reloadNonce() + 1);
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
        <Button
          accessibilityLabel={t('contextPanel.preview.actions.reload')}
          style={{
            width: 24,
            height: 24,
            borderRadius: 6,
            alignItems: 'center',
            justifyContent: 'center',
            ...DESKTOP_BTN_TRANSITION,
          }}
          hoverStyle={{ backgroundColor: p().hover }}
          activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
          onPress={() => {
            if (currentUrl()) {
              loadError.set('');
              reloadNonce.set(reloadNonce() + 1);
            }
          }}
        >
          <Icon name="refresh" size={13} color={p().mutedForeground} />
        </Button>
        <Input
          testID="desktop-browser-address-input"
          value={addressInput()}
          onChange={e => addressInput.set(e.value)}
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
        <If when={!!currentUrl()}>
          <Button
            accessibilityLabel={t('contextPanel.preview.actions.openExternal')}
            style={{
              width: 24,
              height: 24,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().hover }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={() => {
              const url = currentUrl();
              if (url) void openUrl(url).catch(() => {});
            }}
          >
            <Icon name="external-link" size={13} color={p().mutedForeground} />
          </Button>
        </If>
      </View>

      <If
        when={!!currentUrl()}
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
          <Each of={[`${currentUrl()}#${reloadNonce()}`]} key={item => item}>
            {() => (
              <WebView
                src={currentUrl()}
                style={{ flex: 1, width: '100%', height: '100%' }}
                onError={() => loadError.set(t('common.unavailable'))}
              />
            )}
          </Each>
          <If when={!!loadError()}>
            <View
              style={{
                position: 'absolute',
                left: 12,
                right: 12,
                bottom: 12,
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderRadius: 8,
                backgroundColor: p().elevated,
                borderWidth: 1,
                borderColor: p().border,
              }}
            >
              <Text style={{ fontSize: 12, color: p().error }}>{loadError()}</Text>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

export function DesktopWorkbench() {
  const p = () => desktopPalette();
  const directory = computed(() => desktopCurrentDirectory(app.projects()));
  const tabs = () => desktopState.contextTabs();
  const activeTab = computed(() => {
    const id = desktopState.activeContextTabId();
    return tabs().find(item => item.id === id) ?? tabs().at(-1) ?? null;
  });
  const showDocPane = () => activeTab() !== null;
  const showRightRail = () => desktopState.rightSidebarOpen();

  return (
    <View
      testID="desktop-workbench"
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
                              name={
                                tab().kind === 'diff'
                                  ? 'git-branch'
                                  : tab().kind === 'context'
                                    ? 'bar-chart-2'
                                    : tab().kind === 'browser'
                                      ? 'global'
                                      : tab().kind === 'btw'
                                        ? 'chat-thread'
                                        : 'chat-3'
                              }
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
                      <Button
                        accessibilityLabel={t('contextPanel.tab.closeTabAria', { label: tab().title })}
                        style={{
                          width: 18,
                          height: 18,
                          borderRadius: 4,
                          alignItems: 'center',
                          justifyContent: 'center',
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: p().hover }}
                        activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                        onPress={() => desktopCloseContextTab(tab().id)}
                      >
                        <Icon name="close" size={11} color={p().mutedForeground} />
                      </Button>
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

            <Button
              testID="desktop-workbench-expand"
              accessibilityLabel={
                desktopState.contextPanelExpanded()
                  ? t('contextPanel.actions.collapsePanel')
                  : t('contextPanel.actions.expandPanel')
              }
              style={{
                width: 26,
                height: 26,
                borderRadius: 6,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().hover }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => {
                desktopConfigurePanelLayout(200);
                desktopState.contextPanelExpanded.set(!desktopState.contextPanelExpanded());
              }}
            >
              <Icon
                name={desktopState.contextPanelExpanded() ? 'collapse-diagonal' : 'expand-diagonal'}
                size={14}
                color={p().mutedForeground}
              />
            </Button>

            <Button
              testID="desktop-workbench-close"
              accessibilityLabel={t('contextPanel.actions.closePanel')}
              style={{
                width: 26,
                height: 26,
                borderRadius: 6,
                alignItems: 'center',
                justifyContent: 'center',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: p().hover }}
              activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
              onPress={() => {
                desktopConfigurePanelLayout(200);
                desktopState.contextPanelOpen.set(false);
                desktopState.contextPanelExpanded.set(false);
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
                <Each of={tabs()} key={tab => tab.id}>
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
                          <DesktopContextTabContent tab={tab() as Extract<DesktopContextTab, { kind: 'context' }>} />
                        </If>
                        <If when={tab().kind === 'browser'}>
                          <DesktopBrowserTabContent tab={tab() as Extract<DesktopContextTab, { kind: 'browser' }>} />
                        </If>
                        <If when={tab().kind === 'btw' || tab().kind === 'chat'}>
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
                  <DesktopFilesTreePane directory={directory()} />
                </View>
                <View style={{ flex: 1, display: desktopState.rightSidebarTab() === 'git' ? 'flex' : 'none' }}>
                  <DesktopGitSidebarPane directory={directory()} />
                </View>
              </View>
            </ResizablePanel>
          </ResizablePanelGroup>
        </View>
      </View>
    </View>
  );
}
