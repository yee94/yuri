import { cleanup, computed, effect, keymap, platform, Scroll, Text, untracked, View, type ScrollRef } from 'nsh';
import { Button, Input, Tab, Tabs } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive, createScopeLane, createStore } from './kit';
import { native, bindRemoteRequest } from './runtime';
import { SETTINGS_ENTRIES } from './settings-entries';
import { app, loadConnections, refresh } from './state';
import { DesktopSshPanel } from './desktop-ssh-panel';
import { openNewDesktopWindow, switchDesktopWindowConnection, syncHostPoolFromNative } from './desktop-window-manager';
import { nameOf, record, text, unwrap, type Project } from './model';
import { createProjectDirectoryController, projectDirectoryLocation } from './projects-directory';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import { getWorkspacePaths, isWorkspaceId, normalizeWorkspacePath } from '../ui/src/lib/workspacePaths';
import type { RemoteHost } from '../ui/src/lib/remote-projects/types';
import {
  desktopOpenMainTab,
  desktopOpenNewSession,
  desktopOpenRightSidebar,
  desktopOpenSession,
  desktopOpenSettings,
  desktopOpenSetupTour,
  desktopOpenShortcutsHelp,
  desktopResetZoom,
  desktopState,
  desktopToggleBottomTerminal,
  desktopToggleContextPanel,
  desktopToggleSidebar,
  desktopZoomIn,
  desktopZoomOut,
} from './desktop-state';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_CLOSE_ACTIVE_STYLE,
  DESKTOP_GLASS_PILL_ACTIVE_STYLE,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopModalOverlay,
  DesktopSpinner,
  desktopCloseButtonHoverStyle,
  desktopGlassPillHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import {
  cycleDesktopTheme,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';
import {
  DesktopKbd,
  DesktopShortcutComboList,
  DesktopShortcutKbd,
} from './desktop-shortcuts';
import {
  desktopShortcutDisplayCombos,
  desktopShortcutOverrides,
  formatDesktopShortcutDisplay,
  getEffectiveDesktopShortcutCombo,
} from './desktop-shortcut-registry';

type PaletteCategory = 'all' | 'sessions' | 'projects' | 'commands' | 'settings';

type PaletteItem = {
  id: string;
  category: Exclude<PaletteCategory, 'all'>;
  title: string;
  updated?: number;
  subtitle?: string;
  shortcut?: string;
  icon: Parameters<typeof Icon>[0]['name'];
  run: () => void;
};

const PALETTE_CATEGORIES: readonly PaletteCategory[] = [
  'all',
  'sessions',
  'projects',
  'commands',
  'settings',
];

function shortDirName(directory: string): string {
  const norm = directory.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function formatCompactDateTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return '';
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return time;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function DesktopCommandPalette() {
  const p = () => desktopPalette();
  const [palette, setPalette] = createStore({
    queryText: '',
    category: 'all' as PaletteCategory,
    selectedIndex: 0,
  });
  let listScrollRef: ScrollRef | null = null;
  let listScrollY = 0;

  const categoryLabels = (): Record<PaletteCategory, string> => ({
    all: t('commandPalette.filter.all'),
    sessions: t('layout.mainTab.chat'),
    projects: t('sessions.sidebar.projectsTitle'),
    commands: t('settings.page.commands.title'),
    settings: t('settings.view.home.title'),
  });

  const allItems = computed<PaletteItem[]>(() => {
    if (!desktopState.commandPaletteOpen()) return [];
    const projects = app.projects();
    const projectById = new Map(projects.map(proj => [proj.id, proj]));
    const projectByPath = new Map<string, string>();
    for (const proj of projects) {
      const norm = proj.path.replace(/\\/g, '/').replace(/\/+$/, '');
      projectByPath.set(norm, proj.name);
      for (const extra of proj.paths ?? []) {
        projectByPath.set(extra.replace(/\\/g, '/').replace(/\/+$/, ''), proj.name);
      }
    }

    const overrides = desktopShortcutOverrides();
    const shortcutLabelFor = (actionId: string) =>
      formatDesktopShortcutDisplay(getEffectiveDesktopShortcutCombo(actionId, overrides)) || undefined;

    const items: PaletteItem[] = [
      {
        id: 'cmd:new-session',
        category: 'commands',
        title: t('commandPalette.item.newSession'),
        subtitle: t('settings.page.commands.title'),
        shortcut: shortcutLabelFor('new_chat'),
        icon: 'chat-new',
        run: () => desktopOpenNewSession(),
      },
      {
        id: 'cmd:new-window',
        category: 'commands',
        title: t('desktopHostSwitcher.actions.openInNewWindow'),
        subtitle: t('settings.page.commands.title'),
        shortcut: shortcutLabelFor('new_window'),
        icon: 'external-link',
        run: () => openNewDesktopWindow(),
      },
      {
        id: 'cmd:toggle-sidebar',
        category: 'commands',
        title: t('commandPalette.item.toggleSidebar'),
        subtitle: t('settings.page.commands.title'),
        shortcut: shortcutLabelFor('toggle_sidebar'),
        icon: 'layout-left',
        run: () => desktopToggleSidebar(),
      },
      {
        id: 'cmd:toggle-workbench',
        category: 'commands',
        title: t('commandPalette.item.toggleRightSidebar'),
        subtitle: t('settings.page.commands.title'),
        shortcut: shortcutLabelFor('toggle_right_sidebar'),
        icon: 'folder-3',
        run: () => desktopToggleContextPanel(),
      },
      {
        id: 'cmd:open-files',
        category: 'commands',
        title: t('helpDialog.item.openRightSidebarFilesTab'),
        subtitle: t('settings.page.commands.title'),
        shortcut: shortcutLabelFor('open_right_sidebar_files'),
        icon: 'list-unordered',
        run: () => desktopOpenRightSidebar('files'),
      },
      {
        id: 'cmd:open-git',
        category: 'commands',
        title: t('helpDialog.item.openRightSidebarGitTab'),
        subtitle: t('settings.page.commands.title'),
        shortcut: shortcutLabelFor('open_right_sidebar_git'),
        icon: 'git-branch',
        run: () => desktopOpenRightSidebar('git'),
      },
      {
        id: 'cmd:toggle-terminal',
        category: 'commands',
        title: t('commandPalette.item.toggleTerminal'),
        subtitle: t('settings.page.commands.title'),
        shortcut: shortcutLabelFor('toggle_terminal'),
        icon: 'terminal-box',
        run: () => desktopToggleBottomTerminal(),
      },
      {
        id: 'cmd:open-assistants',
        category: 'commands',
        title: t('assistants.title'),
        subtitle: t('settings.page.commands.title'),
        icon: 'robot-2',
        run: () => desktopOpenMainTab('assistant'),
      },
      {
        id: 'cmd:open-schedules',
        category: 'commands',
        title: t('sessions.sidebar.header.actions.scheduledTasks'),
        subtitle: t('settings.page.commands.title'),
        icon: 'time',
        run: () => desktopOpenMainTab('schedule'),
      },
      {
        id: 'cmd:open-usage',
        category: 'commands',
        title: t('usageInsights.title'),
        subtitle: t('settings.page.commands.title'),
        shortcut: shortcutLabelFor('open_usage'),
        icon: 'bar-chart-2',
        run: () => desktopOpenMainTab('usage'),
      },
      {
        id: 'cmd:toggle-theme',
        category: 'commands',
        title: t('helpDialog.item.cycleTheme'),
        subtitle: t('settings.page.commands.title'),
        shortcut: shortcutLabelFor('cycle_theme'),
        icon: 'palette',
        run: () => cycleDesktopTheme(),
      },
      {
        id: 'cmd:open-setup-tour',
        category: 'commands',
        title: t('tour.open'),
        subtitle: t('settings.page.commands.title'),
        icon: 'sparkling',
        run: () => desktopOpenSetupTour(true),
      },
      {
        id: 'cmd:zoom-in',
        category: 'commands',
        title: t('helpDialog.item.zoomIn'),
        subtitle: t('settings.page.commands.title'),
        shortcut: shortcutLabelFor('zoom_in'),
        icon: 'add',
        run: () => desktopZoomIn(),
      },
      {
        id: 'cmd:zoom-out',
        category: 'commands',
        title: t('helpDialog.item.zoomOut'),
        subtitle: t('settings.page.commands.title'),
        shortcut: shortcutLabelFor('zoom_out'),
        icon: 'subtract',
        run: () => desktopZoomOut(),
      },
      {
        id: 'cmd:zoom-reset',
        category: 'commands',
        title: t('helpDialog.item.zoomReset'),
        subtitle: t('settings.page.commands.title'),
        shortcut: shortcutLabelFor('zoom_reset'),
        icon: 'restart',
        run: () => desktopResetZoom(),
      },
      ...(() => {
        const settingsItems: PaletteItem[] = [];
        for (const entry of SETTINGS_ENTRIES) {
          if (
            entry.page === 'usage-insights' ||
            entry.page === 'instances' ||
            entry.group === 'connection'
          ) {
            continue;
          }
          settingsItems.push({
            id: `settings:${entry.page}`,
            category: 'settings',
            title: t(entry.title),
            subtitle: t('settings.view.home.title'),
            icon: entry.icon,
            run: () => desktopOpenSettings({ page: entry.page }),
          });
          if (entry.page === 'summary-ai') {
            settingsItems.push({
              id: 'settings:shortcuts',
              category: 'settings',
              title: t('settings.page.shortcuts.title'),
              subtitle: t('settings.view.home.title'),
              shortcut: shortcutLabelFor('open_help'),
              icon: 'keyboard',
              run: () => desktopOpenShortcutsHelp(true),
            });
          }
          if (entry.page === 'git') {
            settingsItems.push({
              id: 'settings:instances',
              category: 'settings',
              title: t('settings.page.remoteInstances.title'),
              subtitle: t('settings.view.home.title'),
              icon: 'server',
              run: () => desktopOpenSettings({ page: 'instances' }),
            });
          }
        }
        return settingsItems;
      })(),
    ];

    for (const proj of projects) {
      items.push({
        id: `proj:${proj.id}`,
        category: 'projects',
        title: proj.name,
        subtitle: proj.path,
        icon: 'folder',
        run: () => desktopOpenNewSession(proj, proj.path),
      });
    }

    for (const ses of app.sessions()) {
      const normDir = ses.directory.replace(/\\/g, '/').replace(/\/+$/, '');
      const projectName =
        (ses.projectID ? projectById.get(ses.projectID)?.name : undefined) ??
        projectByPath.get(normDir) ??
        shortDirName(ses.directory);
      items.push({
        id: `ses:${ses.id}`,
        category: 'sessions',
        title: ses.title || t('commandPalette.session.untitled'),
        updated: ses.updated,
        subtitle: projectName || ses.directory,
        icon: 'chat-3',
        run: () => desktopOpenSession(ses),
      });
    }

    return items;
  });

  const matchingAll = computed(() => {
    const q = palette.queryText().trim().toLowerCase();
    const list = allItems();
    if (!q) return list;
    return list.filter(
      item =>
        item.title.toLowerCase().includes(q) ||
        (item.subtitle?.toLowerCase().includes(q) ?? false),
    );
  });

  const categoryCounts = computed<Record<PaletteCategory, number>>(() => {
    const list = matchingAll();
    const counts: Record<PaletteCategory, number> = {
      all: list.length,
      sessions: 0,
      projects: 0,
      commands: 0,
      settings: 0,
    };
    for (const item of list) {
      counts[item.category] += 1;
    }
    return counts;
  });

  const filtered = computed(() => {
    const cat = palette.category();
    const list = matchingAll();
    const scoped = cat === 'all' ? list : list.filter(item => item.category === cat);
    return scoped.slice(0, 24);
  });

  effect(() => {
    if (desktopState.commandPaletteOpen()) {
      untracked(() => {
        setPalette({
          queryText: '',
          category: 'all',
          selectedIndex: 0,
        });
        listScrollY = 0;
        listScrollRef?.scrollTo({ y: 0, animated: false });
      });
    }
  });

  effect(() => {
    palette.queryText();
    palette.category();
    untracked(() => {
      setPalette('selectedIndex', 0);
      listScrollY = 0;
      listScrollRef?.scrollTo({ y: 0, animated: false });
    });
  });

  effect(() => {
    if (!desktopState.commandPaletteOpen()) return;
    const idx = palette.selectedIndex();
    const len = filtered().length;
    if (len <= 0) return;
    const viewportHeight = Math.min(440, Math.max(120, len * 36 + 16)) - 12;
    const rowTop = idx * 36;
    const rowBottom = rowTop + 35;
    if (rowTop < listScrollY) {
      listScrollY = rowTop;
      listScrollRef?.scrollTo({ y: rowTop, animated: false });
    } else if (rowBottom > listScrollY + viewportHeight) {
      const nextY = Math.max(0, rowBottom - viewportHeight);
      listScrollY = nextY;
      listScrollRef?.scrollTo({ y: nextY, animated: false });
    }
  });

  function execute(item: PaletteItem | undefined) {
    if (!item || !desktopState.commandPaletteOpen()) return;
    desktopState.commandPaletteOpen.set(false);
    item.run();
  }

  effect(() => {
    if (!desktopState.commandPaletteOpen()) return;
    const unbinds = [
      keymap.bind(
        'arrowdown',
        () => {
          const len = filtered().length;
          if (len > 0) setPalette('selectedIndex', (palette.selectedIndex() + 1) % len);
        },
        { when: 'always', repeat: true },
      ),
      keymap.bind(
        'arrowup',
        () => {
          const len = filtered().length;
          if (len > 0) setPalette('selectedIndex', (palette.selectedIndex() - 1 + len) % len);
        },
        { when: 'always', repeat: true },
      ),
      keymap.bind(
        'arrowleft',
        () => {
          const idx = PALETTE_CATEGORIES.indexOf(palette.category());
          setPalette(
            'category',
            PALETTE_CATEGORIES[(idx - 1 + PALETTE_CATEGORIES.length) % PALETTE_CATEGORIES.length]!,
          );
        },
        { when: 'always' },
      ),
      keymap.bind(
        'arrowright',
        () => {
          const idx = PALETTE_CATEGORIES.indexOf(palette.category());
          setPalette('category', PALETTE_CATEGORIES[(idx + 1) % PALETTE_CATEGORIES.length]!);
        },
        { when: 'always' },
      ),
      keymap.bind(
        'enter',
        () => {
          execute(filtered()[palette.selectedIndex()]);
        },
        { when: 'always' },
      ),
      ...([1, 2, 3, 4, 5, 6, 7, 8, 9] as const).map(n =>
        keymap.bind(
          `mod+${n}`,
          () => {
            execute(filtered()[n - 1]);
          },
          { when: 'always' },
        ),
      ),
    ];
    cleanup(() => {
      for (const unbind of unbinds) unbind();
    });
  });

  return (
    <DesktopModalOverlay
      testID="desktop-command-palette"
      open={() => desktopState.commandPaletteOpen()}
      onClose={() => desktopState.commandPaletteOpen.set(false)}
      zIndex={90}
      alignTop
      padding={24}
    >
      <View
        style={{
          ...desktopGlassModalStyle(20),
          width: '100%',
          maxWidth: 896,
          maxHeight: 672,
          overflow: 'hidden',
          flexDirection: 'column',
        }}
      >
        <View
          style={{
            paddingHorizontal: 14,
            paddingTop: 14,
            paddingBottom: 8,
          }}
        >
          <View
            style={{
              height: 40,
              paddingHorizontal: 12,
              borderRadius: 12,
              borderWidth: 0,
              backgroundColor: desktopGlassInsetFill(),
              flexDirection: 'row',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <Icon name="search" size={16} color={p().mutedForeground} />
            <Input
              testID="desktop-command-palette-input"
              autoFocus
              value={palette.queryText()}
              onChange={e => setPalette('queryText', e.value)}
              onSubmit={() => execute(filtered()[palette.selectedIndex()])}
              placeholder={t('commandPalette.input.placeholder')}
              style={{ flex: 1, fontSize: 14, color: p().foreground }}
            />
            <DesktopKbd token="Esc" variant="hint" />
          </View>
        </View>

        <View
          style={{
            paddingHorizontal: 14,
            paddingBottom: 8,
            borderBottomWidth: 0.5,
            borderBottomColor: desktopGlassDividerColor(),
            flexDirection: 'row',
            alignItems: 'center',
            gap: 4,
          }}
        >
          {PALETTE_CATEGORIES.map(id => {
            const active = () => palette.category() === id;
            const count = () => categoryCounts()[id];
            return (
              <Button
                testID={`desktop-palette-tab-${id}`}
                style={{
                  height: 26,
                  paddingHorizontal: 9,
                  borderRadius: 8,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 5,
                  backgroundColor: active() ? desktopGlassActiveFill() : 'transparent',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: active() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
                onPress={() => setPalette('category', id)}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: active() ? '500' : '400',
                    color: active() ? p().foreground : p().mutedForeground,
                  }}
                >
                  {categoryLabels()[id]}
                </Text>
                <If when={count() > 0}>
                  <Text
                    style={{
                      fontSize: 11,
                      color: p().mutedForeground,
                    }}
                  >
                    {String(count())}
                  </Text>
                </If>
              </Button>
            );
          })}
          <View
            style={{
              marginLeft: 8,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 4,
            }}
          >
            {(['←', '→'] as const).map(arrow => (
              <DesktopKbd token={arrow} variant="hint" />
            ))}
            <Text style={{ fontSize: 11, color: p().mutedForeground, marginLeft: 2 }}>
              {t('commandPalette.filter.switch')}
            </Text>
          </View>
        </View>

        <Scroll
          ref={node => { listScrollRef = node; }}
          onScroll={e => { listScrollY = e.offset.y; }}
          style={{
            height:
              filtered().length > 0
                ? Math.min(440, Math.max(120, filtered().length * 36 + 16))
                : 96,
            padding: 6,
          }}
        >
          <If
            when={filtered().length > 0}
            else={() => (
              <View style={{ padding: 28, alignItems: 'center' }}>
                <Text style={{ fontSize: 13, color: p().mutedForeground }}>
                  {t('commandPalette.empty.noResults')}
                </Text>
              </View>
            )}
          >
            <View style={{ gap: 1 }}>
              <Each of={filtered()} key={item => item.id}>
                {(itemAccessor, idx) => {
                  const item = () => itemAccessor();
                  const active = () => palette.selectedIndex() === idx();
                  const dateLabel = computed(() => {
                    const updated = item().updated;
                    return updated !== undefined ? formatCompactDateTime(updated) : '';
                  });
                  const shortcutHint = () =>
                    idx() < 9 ? keymap.label(`mod+${idx() + 1}`) : item().shortcut;
                  const showMeta = () =>
                    !!item().subtitle &&
                    (item().category === 'sessions' ||
                      item().category === 'projects' ||
                      palette.category() === 'all');
                  return (
                    <Button
                      testID={`desktop-palette-item-${item().id}`}
                      onMouseEnter={() => setPalette('selectedIndex', idx())}
                      style={{
                        height: 35,
                        paddingHorizontal: 10,
                        borderRadius: 10,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 8,
                        backgroundColor: active() ? desktopGlassActiveFill() : 'transparent',
                      }}
                      hoverStyle={{
                        backgroundColor: active() ? desktopGlassActiveFill() : desktopGlassHoverFill(),
                      }}
                      onPress={() => execute(item())}
                    >
                      <Icon name={item().icon} size={14} color={p().mutedForeground} />
                      <View
                        style={{
                          flex: 1,
                          minWidth: 0,
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 6,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 13,
                            color: p().foreground,
                            flexShrink: 1,
                            minWidth: 0,
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {item().title}
                        </Text>
                        <If when={!!dateLabel()}>
                          <Text
                            style={{
                              flexShrink: 0,
                              fontSize: 11,
                              color: p().mutedForeground,
                            }}
                          >
                            {dateLabel()}
                          </Text>
                        </If>
                      </View>
                      <If when={showMeta()}>
                        <Text
                          style={{
                            maxWidth: 180,
                            flexShrink: 1,
                            fontSize: 11,
                            color: p().mutedForeground,
                            textAlign: 'right',
                            numberOfLines: 1,
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {item().subtitle}
                        </Text>
                      </If>
                      <If when={!!shortcutHint()}>
                        <DesktopShortcutKbd shortcut={shortcutHint()!} variant="hint" />
                      </If>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </If>
        </Scroll>
        <View
          style={{
            height: 34,
            paddingHorizontal: 14,
            borderTopWidth: 0.5,
            borderTopColor: desktopGlassDividerColor(),
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <DesktopKbd token="↑↓" variant="hint" />
              <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                {t('directoryExplorerDialog.footer.navigate')}
              </Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <DesktopKbd token="↵" variant="hint" />
              <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                {t('openInApp.actions.open')}
              </Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <DesktopKbd token="Esc" variant="hint" />
              <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                {t('gitView.common.close')}
              </Text>
            </View>
          </View>
          <Text style={{ fontSize: 11, color: p().mutedForeground }}>
            {t(
              matchingAll().length === 1
                ? 'sessions.sidebar.header.search.matchCountSingle'
                : 'sessions.sidebar.header.search.matchCountPlural',
              { count: matchingAll().length },
            )}
          </Text>
        </View>
      </View>
    </DesktopModalOverlay>
  );
}

export function DesktopShortcutsHelpDialog() {
  const p = () => desktopPalette();
  const isMac = platform?.os === 'macos';
  const modSymbol = isMac ? '⌘' : 'Ctrl';

  type HelpIconName = Parameters<typeof Icon>[0]['name'];
  type ShortcutHelpRow = {
    icon: HelpIconName;
    label: string;
    combos: readonly string[];
    joiner?: string;
  };

  const sections = (): Array<{ title: string; rows: readonly ShortcutHelpRow[] }> => {
    const overrides = desktopShortcutOverrides();
    const actionCombos = (actionId: string) => desktopShortcutDisplayCombos(actionId, overrides);
    const leaderDisplay =
      formatDesktopShortcutDisplay(getEffectiveDesktopShortcutCombo('leader_key', overrides) || 'ctrl+x') ||
      (isMac ? '⌃ + X' : 'Ctrl + X');

    return [
      {
        title: t('helpDialog.section.navigationCommands'),
        rows: [
          {
            icon: 'command',
            label: t('helpDialog.item.openCommandPalette'),
            combos: actionCombos('open_command_palette'),
          },
          {
            icon: 'question',
            label: t('helpDialog.item.showKeyboardShortcuts'),
            combos: actionCombos('open_help'),
          },
          {
            icon: 'layout-left',
            label: t('helpDialog.item.toggleSessionSidebar'),
            combos: actionCombos('toggle_sidebar'),
          },
          {
            icon: 'folder-tree',
            label: t('helpDialog.item.toggleSidebarView'),
            combos: actionCombos('toggle_sidebar_view'),
          },
          {
            icon: 'ai-agent',
            label: t('helpDialog.item.cycleAgent'),
            combos: actionCombos('cycle_agent'),
          },
          {
            icon: 'ai-generate-2',
            label: t('helpDialog.item.openModelSelector'),
            combos: actionCombos('open_model_selector'),
          },
          {
            icon: 'ai-generate-2',
            label: t('helpDialog.item.navigateModels'),
            combos: ['↑↓'],
          },
          {
            icon: 'brain-ai-3',
            label: t('helpDialog.item.adjustThinkingMode'),
            combos: ['←→'],
          },
          {
            icon: 'brain-ai-3',
            label: t('helpDialog.item.cycleThinkingVariant'),
            combos: actionCombos('cycle_thinking_variant'),
          },
        ],
      },
      {
        title: t('helpDialog.section.sessionManagement'),
        rows: [
          {
            icon: 'add',
            label: t('helpDialog.item.createNewSession'),
            combos: actionCombos('new_chat'),
          },
          {
            icon: 'git-branch',
            label: t('helpDialog.item.createNewWorktreeDraft'),
            combos: actionCombos('new_chat_worktree'),
          },
          {
            icon: 'arrow-left',
            label: t('helpDialog.item.previousSession'),
            combos: actionCombos('previous_session'),
          },
          {
            icon: 'arrow-right',
            label: t('helpDialog.item.nextSession'),
            combos: actionCombos('next_session'),
          },
          {
            icon: 'text',
            label: t('helpDialog.item.focusChatInput'),
            combos: actionCombos('focus_input'),
          },
          {
            icon: 'inbox-archive',
            label: t('sessions.sidebar.bulkActions.archive'),
            combos: actionCombos('archive_session'),
          },
          {
            icon: 'window',
            label: t('settings.yuri.keyboardShortcuts.action.new_mini_chat.label'),
            combos: actionCombos('new_mini_chat'),
          },
          {
            icon: 'mic',
            label: t('chat.dictation.start'),
            combos: actionCombos('toggle_dictation'),
          },
          {
            icon: 'close-circle',
            label: t('helpDialog.item.abortActiveRun'),
            combos: actionCombos('abort_run'),
          },
        ],
      },
      {
        title: t('helpDialog.section.leaderChords'),
        rows: [
          {
            icon: 'ai-generate-2',
            label: t('helpDialog.item.leaderOpenModel'),
            combos: [leaderDisplay, 'M'],
            joiner: '→',
          },
          {
            icon: 'ai-agent',
            label: t('helpDialog.item.leaderOpenAgent'),
            combos: [leaderDisplay, 'A'],
            joiner: '→',
          },
          {
            icon: 'add',
            label: t('helpDialog.item.leaderNewSession'),
            combos: [leaderDisplay, 'N'],
            joiner: '→',
          },
          {
            icon: 'scissors',
            label: t('helpDialog.item.leaderCompact'),
            combos: [leaderDisplay, 'C'],
            joiner: '→',
          },
          {
            icon: 'git-branch',
            label: `${t('chat.leaderKey.action.project')} / ${t('chat.leaderKey.action.branch')} (${t('sessions.sidebar.header.actions.newSession')})`,
            combos: [leaderDisplay, 'P / B'],
            joiner: '→',
          },
        ],
      },
      {
        title: t('helpDialog.section.panels'),
        rows: [
          {
            icon: 'layout-right',
            label: t('helpDialog.item.toggleRightSidebar'),
            combos: actionCombos('toggle_right_sidebar'),
          },
          {
            icon: 'git-branch',
            label: t('helpDialog.item.openRightSidebarGitTab'),
            combos: actionCombos('open_right_sidebar_git'),
          },
          {
            icon: 'layout-right',
            label: t('helpDialog.item.openRightSidebarFilesTab'),
            combos: actionCombos('open_right_sidebar_files'),
          },
          {
            icon: 'global',
            label: t('helpDialog.item.openBrowserPanel'),
            combos: actionCombos('open_browser_panel'),
          },
          {
            icon: 'layout-right',
            label: t('helpDialog.item.cycleRightSidebarTab'),
            combos: actionCombos('cycle_right_sidebar_tab'),
          },
          {
            icon: 'close',
            label: t('helpDialog.item.closeContextPanelTab'),
            combos: actionCombos('close_context_panel_tab'),
          },
          {
            icon: 'window',
            label: t('helpDialog.item.toggleTerminal'),
            combos: actionCombos('toggle_terminal'),
          },
          {
            icon: 'terminal-box',
            label: t('helpDialog.item.newTerminalTab'),
            combos: actionCombos('new_terminal_tab'),
          },
          {
            icon: 'terminal-box',
            label: t('helpDialog.item.openNewTerminal'),
            combos: actionCombos('open_new_terminal'),
          },
          {
            icon: 'arrow-left',
            label: t('helpDialog.item.previousTerminalTab'),
            combos: actionCombos('previous_terminal_tab'),
          },
          {
            icon: 'arrow-right',
            label: t('helpDialog.item.nextTerminalTab'),
            combos: actionCombos('next_terminal_tab'),
          },
          {
            icon: 'window',
            label: t('helpDialog.item.toggleTerminalExpanded'),
            combos: actionCombos('toggle_terminal_expanded'),
          },
        ],
      },
      {
        title: t('helpDialog.section.interface'),
        rows: [
          {
            icon: 'palette',
            label: t('helpDialog.item.cycleTheme'),
            combos: actionCombos('cycle_theme'),
          },
          {
            icon: 'add',
            label: t('helpDialog.item.zoomIn'),
            combos: actionCombos('zoom_in'),
          },
          {
            icon: 'subtract',
            label: t('helpDialog.item.zoomOut'),
            combos: actionCombos('zoom_out'),
          },
          {
            icon: 'restart',
            label: t('helpDialog.item.zoomReset'),
            combos: actionCombos('zoom_reset'),
          },
          {
            icon: 'layout-left',
            label: t('helpDialog.item.switchSession'),
            combos: [`${modSymbol} + 1...9`],
          },
          {
            icon: 'ai-agent',
            label: t('helpDialog.item.switchAssistant'),
            combos: [`${modSymbol} + ⇧ + 1...4`],
          },
          {
            icon: 'stack',
            label: t('helpDialog.item.toggleServicesMenu'),
            combos: actionCombos('toggle_services_menu'),
          },
          {
            icon: 'timer',
            label: t('helpDialog.item.openUsage'),
            combos: actionCombos('open_usage'),
          },
          {
            icon: 'stack',
            label: t('helpDialog.item.cycleServicesTab'),
            combos: actionCombos('cycle_services_tab'),
          },
          {
            icon: 'settings-3',
            label: t('helpDialog.item.openSettings'),
            combos: actionCombos('open_settings'),
          },
        ],
      },
    ];
  };

  return (
    <DesktopModalOverlay
      testID="desktop-shortcuts-dialog"
      open={() => desktopState.shortcutsHelpOpen()}
      onClose={() => desktopState.shortcutsHelpOpen.set(false)}
      zIndex={85}
      padding={24}
    >
      <View
        style={{
          ...desktopGlassModalStyle(18),
          width: 600,
          maxWidth: '92%',
          maxHeight: 640,
          overflow: 'hidden',
        }}
      >
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingLeft: 24,
            paddingRight: 16,
            paddingTop: 16,
            paddingBottom: 8,
            flexShrink: 0,
          }}
        >
          <Text style={{ fontSize: 13.5, fontWeight: '500', color: p().foreground }}>
            {t('helpDialog.title')}
          </Text>
          <Button
            testID="desktop-shortcuts-close"
            accessibilityLabel={t('gitView.common.close')}
            style={{
              width: 26,
              height: 26,
              borderRadius: 7,
              alignItems: 'center',
              justifyContent: 'center',
              ...desktopSpringTransition(460, 26),
            }}
            hoverStyle={desktopCloseButtonHoverStyle(true)}
            activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
            onPress={() => desktopState.shortcutsHelpOpen.set(false)}
          >
            <Icon name="close" size={14} color={p().mutedForeground} />
          </Button>
        </View>
        <Scroll
          style={{ maxHeight: 576 }}
          contentStyle={{ paddingHorizontal: 8, paddingTop: 4, paddingBottom: 14, gap: 12 }}
        >
          {sections().map(section => (
            <View style={{ gap: 2 }}>
              <Text
                style={{
                  paddingHorizontal: 16,
                  paddingBottom: 4,
                  fontSize: 11,
                  fontWeight: '400',
                  color: p().mutedForeground,
                }}
              >
                {section.title}
              </Text>
              {section.rows.map(row => (
                <View
                  style={{
                    minHeight: 36,
                    paddingHorizontal: 16,
                    paddingVertical: 7,
                    borderRadius: 8,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 16,
                  }}
                >
                  <View
                    style={{
                      flex: 1,
                      minWidth: 0,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 9,
                    }}
                  >
                    <Icon name={row.icon} size={14} color={p().mutedForeground} />
                    <Text
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: 13,
                        fontWeight: '400',
                        color: p().foreground,
                      }}
                    >
                      {row.label}
                    </Text>
                  </View>
                  <DesktopShortcutComboList
                    combos={row.combos}
                    joiner={row.joiner}
                    variant="hint"
                  />
                </View>
              ))}
            </View>
          ))}
        </Scroll>
      </View>
    </DesktopModalOverlay>
  );
}

export type DesktopRecentRepository = {
  path: string;
  branch: string;
};

export type DesktopAddProjectBrowseRow =
  | { type: 'up'; key: string; name: string; path: string }
  | { type: 'directory'; key: string; name: string; path: string; alreadyAdded: boolean };

export type DesktopAddProjectErrorContext =
  | 'browse'
  | 'add'
  | 'clone'
  | 'workspace'
  | 'machine'
  | 'picker'
  | 'identities';

type ProjectPathLike = Pick<Project, 'id' | 'path' | 'paths'>;

function isSingleProjectEntry(project: ProjectPathLike): boolean {
  return !isWorkspaceId(project.id) && (!Array.isArray(project.paths) || project.paths.length === 1);
}

function canSelectRemoteMachine(host: RemoteHost): boolean {
  return (
    host.available !== false &&
    host.state !== 'unauthorized' &&
    host.state !== 'incompatible' &&
    host.capabilities?.remoteProjects !== false
  );
}

export function parseRecentRepositoriesResponse(raw: unknown): DesktopRecentRepository[] {
  const payload = record(unwrap(raw));
  if (!Array.isArray(payload.repositories)) return [];
  const seen = new Set<string>();
  const result: DesktopRecentRepository[] = [];
  for (const item of payload.repositories) {
    const row = record(item);
    const rawPath = text(row.path).trim();
    if (!rawPath) continue;
    const normalized = normalizePath(rawPath) ?? '';
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push({
      path: normalized,
      branch: text(row.branch).trim(),
    });
  }
  return result;
}

export function collectAddedProjectPaths(
  projects: readonly ProjectPathLike[],
  options: { includeWorkspaceMembers?: boolean } = {},
): Set<string> {
  const result = new Set<string>();
  const includeWorkspace = options.includeWorkspaceMembers !== false;
  for (const project of projects) {
    if (includeWorkspace) {
      for (const attached of getWorkspacePaths(project)) {
        const normalized = normalizePath(attached);
        if (normalized) result.add(normalized);
      }
    } else if (isSingleProjectEntry(project)) {
      const normalized = normalizePath(project.path);
      if (normalized) result.add(normalized);
    }
  }
  return result;
}

export function filterVisibleRecentRepositories(
  repositories: readonly DesktopRecentRepository[],
  projects: readonly ProjectPathLike[],
  limit = 5,
): DesktopRecentRepository[] {
  const added = collectAddedProjectPaths(projects, { includeWorkspaceMembers: true });
  const filtered: DesktopRecentRepository[] = [];
  for (const repo of repositories) {
    const key = normalizePath(repo.path);
    if (!key || added.has(key)) continue;
    filtered.push(repo);
    if (filtered.length >= limit) break;
  }
  return filtered;
}

export function isDefaultDirectoryQuery(input: string): boolean {
  const trimmed = input.trim();
  return trimmed === '' || trimmed === '~' || trimmed === '~/';
}

export function parentDirectoryPath(absPath: string): string {
  const normalized = normalizePath(absPath) ?? '';
  if (!normalized || normalized === '/') return '/';
  const idx = normalized.lastIndexOf('/');
  if (idx <= 0) return '/';
  return normalized.slice(0, idx);
}

export function formatBrowseDirectoryDisplay(absPath: string, home: string): string {
  const normalized = normalizePath(absPath) ?? '';
  const normalizedHome = normalizePath(home) ?? '';
  if (!normalized) return '';
  if (normalizedHome && normalized === normalizedHome) return '~/';
  if (normalizedHome && normalized.startsWith(`${normalizedHome}/`)) {
    return `~${normalized.slice(normalizedHome.length)}`;
  }
  return normalized;
}

export function formatRecentRepositoryDisplay(
  repoPath: string,
  home: string,
): { name: string; parentDisplay: string } {
  const normalized = normalizePath(repoPath) ?? repoPath;
  const sep = normalized.lastIndexOf('/');
  const name = sep >= 0 ? normalized.slice(sep + 1) || normalized : normalized;
  const parent = sep > 0 ? normalized.slice(0, sep) : '/';
  const normalizedHome = normalizePath(home) ?? '';
  let parentDisplay = parent;
  if (normalizedHome && parent === normalizedHome) {
    parentDisplay = '~';
  } else if (normalizedHome && parent.startsWith(`${normalizedHome}/`)) {
    parentDisplay = `~${parent.slice(normalizedHome.length)}`;
  }
  return { name, parentDisplay };
}

export function buildAddProjectBrowseRows(params: {
  parentPath: string;
  entries: readonly { name: string; path: string }[];
  addedPaths: ReadonlySet<string>;
  isRemote: boolean;
}): DesktopAddProjectBrowseRow[] {
  const rows: DesktopAddProjectBrowseRow[] = [];
  const normalizedParent = normalizePath(params.parentPath) ?? '';
  if (normalizedParent && normalizedParent !== '/') {
    rows.push({
      type: 'up',
      key: 'browse:up',
      name: '..',
      path: parentDirectoryPath(normalizedParent),
    });
  }
  for (const entry of params.entries) {
    const normalized = normalizePath(entry.path) ?? entry.path;
    rows.push({
      type: 'directory',
      key: `dir:${entry.path}`,
      name: entry.name,
      path: entry.path,
      alreadyAdded: !params.isRemote && params.addedPaths.has(normalized),
    });
  }
  return rows;
}

export function resolveAddProjectTargetPath(params: {
  selectedRecentPath: string;
  input: string;
  home: string;
}): string {
  const selected = normalizePath(params.selectedRecentPath);
  if (selected) return selected;
  return projectDirectoryLocation(params.input, params.home).target;
}

export function nextHighlightIndex(current: number, delta: -1 | 1, count: number): number {
  if (count <= 0) return 0;
  const clamped = Math.max(0, Math.min(count - 1, current));
  return Math.max(0, Math.min(count - 1, clamped + delta));
}

export function mapAddProjectError(
  rawError: string | undefined | null,
  context: DesktopAddProjectErrorContext,
): string {
  const trimmed = (rawError ?? '').trim();
  const knownLocalized = new Set<string>([
    t('workspace.create.nameRequired'),
    t('directoryExplorerDialog.toast.selectValidDirectoryPath'),
    t('directoryExplorerDialog.toast.cloneUrlRequired'),
    t('directoryExplorerDialog.toast.unableToAccessDirectory'),
    t('directoryExplorerDialog.toast.failedToAddProject'),
    t('directoryExplorerDialog.toast.failedToSelectDirectory'),
    t('directoryExplorerDialog.toast.failedToOpenDirectory'),
    t('remoteProjects.host-unavailable'),
  ]);
  if (trimmed && knownLocalized.has(trimmed)) {
    return trimmed;
  }
  switch (context) {
    case 'browse':
      return t('directoryExplorerDialog.toast.unableToAccessDirectory');
    case 'picker':
      return t('directoryExplorerDialog.toast.failedToSelectDirectory');
    case 'machine':
      return t('remoteProjects.host-unavailable');
    case 'add':
    case 'clone':
    case 'workspace':
    case 'identities':
      return t('directoryExplorerDialog.toast.failedToAddProject');
  }
}

const ADD_PROJECT_CAPTURE_KEYS = ['up', 'down', 'enter', 'escape', 'mod+enter'];
const ADD_PROJECT_AUX_CAPTURE_KEYS = ['escape', 'mod+enter'];

export function DesktopAddProjectDialog() {
  const p = () => desktopPalette();
  const isMac = platform?.os === 'macos';
  const lane = createScopeLane({ requireLifecycleActive: false });
  const [state, setState] = createStore({
    controller: null as ReturnType<typeof createProjectDirectoryController> | null,
    recentRepos: [] as DesktopRecentRepository[],
    selectedRecentPath: '',
    showFolders: false,
    highlightedIndex: 0,
    openingFinder: false,
    machineMenuOpen: false,
    identityMenuOpen: false,
    dialogError: '',
  });

  let recentRev = 0;
  let lastRecentClick: { path: string; at: number } | null = null;
  let wasOpen = false;

  cleanup(() => {
    recentRev++;
    untracked(state.controller)?.dispose();
  });

  async function loadRecentRepositories(ctrl: ReturnType<typeof createProjectDirectoryController>) {
    const rev = ++recentRev;
    const currentLane = untracked(lane.lane);
    try {
      const target = ctrl.remoteTarget();
      const req = target ? bindRemoteRequest(app.runtimeScope(), target) : currentLane?.request;
      if (!req) {
        if (ctrl.current() && rev === recentRev) {
          setState('recentRepos', []);
        }
        return;
      }
      const res = await req('/api/fs/recent-repositories');
      if (!ctrl.current() || rev !== recentRev || (!target && !currentLane?.current())) return;
      setState('recentRepos', parseRecentRepositoriesResponse(res));
    } catch {
      if (ctrl.current() && rev === recentRev) {
        setState('recentRepos', []);
      }
    }
  }

  effect(() => {
    const open = desktopState.addProjectDialogOpen();
    if (open && !wasOpen) {
      wasOpen = true;
      untracked(() => {
        recentRev++;
        state.controller()?.dispose();
        const nextCtrl = createProjectDirectoryController();
        setState({
          controller: nextCtrl,
          recentRepos: [],
          selectedRecentPath: '',
          showFolders: false,
          highlightedIndex: 0,
          openingFinder: false,
          machineMenuOpen: false,
          identityMenuOpen: false,
          dialogError: '',
        });
        lastRecentClick = null;

        void loadRecentRepositories(nextCtrl);
        void nextCtrl.discoverMachines().then(async () => {
          if (!nextCtrl.current()) return;
          if (nextCtrl.machineStep()) {
            nextCtrl.chooseMachine('');
            await nextCtrl.enterMachine();
          }
        });
      });
    } else if (!open && wasOpen) {
      wasOpen = false;
      untracked(() => {
        recentRev++;
        setState({
          machineMenuOpen: false,
          identityMenuOpen: false,
        });
      });
    }
  });

  const ctrl = () => state.controller();
  const isBusy = () => (ctrl()?.pending() ?? false) || state.openingFinder();

  const singleProjectPaths = computed(() =>
    collectAddedProjectPaths(app.projects(), { includeWorkspaceMembers: false }),
  );

  const visibleRecentRepos = computed(() => {
    const c = ctrl();
    if (!c || c.remoteTarget()) return [];
    return filterVisibleRecentRepositories(state.recentRepos(), app.projects(), 5);
  });

  const showRecent = computed(() => {
    const c = ctrl();
    if (!c) return false;
    return (
      !c.workspace() &&
      !c.clone() &&
      !c.remoteTarget() &&
      isDefaultDirectoryQuery(c.input()) &&
      visibleRecentRepos().length > 0
    );
  });

  const showDirectories = computed(() => !showRecent() || state.showFolders());

  const browseRows = computed<DesktopAddProjectBrowseRow[]>(() => {
    const c = ctrl();
    if (!c) return [];
    return buildAddProjectBrowseRows({
      parentPath: c.location().parent,
      entries: c.visibleEntries(),
      addedPaths: singleProjectPaths(),
      isRemote: !!c.remoteTarget(),
    });
  });

  effect(() => {
    const len = browseRows().length;
    const current = untracked(() => state.highlightedIndex());
    if (len === 0 && current !== 0) {
      setState('highlightedIndex', 0);
    } else if (len > 0 && current >= len) {
      setState('highlightedIndex', len - 1);
    }
  });

  const effectiveTargetPath = computed(() => {
    const c = ctrl();
    if (!c) return '';
    return resolveAddProjectTargetPath({
      selectedRecentPath: state.selectedRecentPath(),
      input: c.input(),
      home: c.home(),
    });
  });

  const isTargetAlreadyAdded = computed(() => {
    const c = ctrl();
    if (!c || c.workspace() || c.remoteTarget()) return false;
    const target = effectiveTargetPath();
    return !!target && singleProjectPaths().has(target);
  });

  const machineLabel = computed(() => {
    const c = ctrl();
    if (!c) return t('remoteProjects.local');
    const hostId = c.remoteTarget()?.hostId;
    if (!hostId) return t('remoteProjects.local');
    return c.machines().find(m => m.id === hostId)?.name ?? t('remoteProjects.local');
  });

  const currentBrowseDisplay = computed(() => {
    const c = ctrl();
    if (!c) return '';
    return formatBrowseDirectoryDisplay(c.location().parent || c.listedPath(), c.home());
  });

  const visibleError = computed(() => {
    if (state.dialogError()) return state.dialogError();
    const c = ctrl();
    if (!c) return '';
    if (c.error()) {
      return mapAddProjectError(
        c.error(),
        c.workspace() ? 'workspace' : c.clone() ? 'clone' : 'add',
      );
    }
    if (c.browseError() && !c.missingPath()) {
      return mapAddProjectError(c.browseError(), 'browse');
    }
    return '';
  });

  const canSubmitPrimary = computed(() => {
    const c = ctrl();
    if (!c || isBusy()) return false;
    if (c.workspace()) return c.canAddWorkspace();
    const target = effectiveTargetPath();
    if (!target || !c.home()) return false;
    if (isTargetAlreadyAdded()) return false;
    if (c.clone() && !c.remote().trim()) return false;
    return true;
  });

  const primaryButtonLabel = computed(() => {
    const c = ctrl();
    if (!c) return t('desktopHostSwitcher.actions.add');
    if (c.pending()) {
      return c.clone()
        ? t('directoryExplorerDialog.actions.cloning')
        : t('directoryExplorerDialog.actions.adding');
    }
    if (c.workspace()) return t('workspace.create.submit');
    if (isTargetAlreadyAdded()) return t('directoryExplorerDialog.actions.alreadyAdded');
    if (c.clone()) return t('directoryExplorerDialog.actions.cloneAndAdd');
    return t('desktopHostSwitcher.actions.add');
  });

  function closeDialog() {
    if (isBusy()) return;
    setState({
      machineMenuOpen: false,
      identityMenuOpen: false,
    });
    desktopState.addProjectDialogOpen.set(false);
  }

  async function finalizeAddedProject(added: { id?: string; path: string }) {
    await refresh();
    desktopState.addProjectDialogOpen.set(false);
    const normalizedAdded = normalizePath(added.path) ?? '';
    const matched = app.projects().find(proj => {
      if (added.id && proj.id === added.id) return true;
      return !!normalizedAdded && (normalizePath(proj.path) ?? '') === normalizedAdded;
    });
    if (matched) {
      desktopOpenNewSession(matched, matched.path);
    }
  }

  async function submitWorkspace() {
    const c = ctrl();
    if (!c || isBusy()) return;
    setState('dialogError', '');
    if (!c.workspaceName().trim()) {
      setState('dialogError', t('workspace.create.nameRequired'));
      return;
    }
    const target = c.remoteTarget();
    if (target) {
      const added = await c.addRemoteProject(effectiveTargetPath());
      if (added && c.current()) {
        await finalizeAddedProject({ id: added.id, path: added.path });
      } else if (c.current() && c.error()) {
        setState('dialogError', mapAddProjectError(c.error(), 'workspace'));
      }
      return;
    }
    const added = await c.addWorkspace();
    if (added && c.current()) {
      await finalizeAddedProject(added);
    } else if (c.current() && c.error()) {
      setState('dialogError', mapAddProjectError(c.error(), 'workspace'));
    }
  }

  async function submitTarget(targetPath: string, options: { quick?: boolean } = {}) {
    const c = ctrl();
    if (!c || isBusy()) return;
    setState('dialogError', '');
    if (c.workspace() && !options.quick) {
      await submitWorkspace();
      return;
    }
    const normalized = normalizePath(targetPath) ?? '';
    if (!normalized) {
      setState('dialogError', t('directoryExplorerDialog.toast.selectValidDirectoryPath'));
      return;
    }
    if (!c.remoteTarget() && singleProjectPaths().has(normalized)) return;

    const remoteTarget = c.remoteTarget();
    if (remoteTarget) {
      const added = await c.addRemoteProject(normalized);
      if (added && c.current()) {
        if (options.quick) {
          await refresh();
        } else {
          await finalizeAddedProject({ id: added.id, path: added.path });
        }
      } else if (c.current() && c.error()) {
        setState('dialogError', mapAddProjectError(c.error(), 'add'));
      }
      return;
    }

    const isClone = !options.quick && c.clone();
    if (isClone && !c.remote().trim()) {
      setState('dialogError', t('directoryExplorerDialog.toast.cloneUrlRequired'));
      return;
    }
    const added = await c.add(normalized, { clone: isClone, quick: !!options.quick });
    if (added && c.current()) {
      if (options.quick) {
        await refresh();
      } else {
        await finalizeAddedProject(added);
      }
    } else if (c.current() && c.error()) {
      setState('dialogError', mapAddProjectError(c.error(), isClone ? 'clone' : 'add'));
    }
  }

  async function handleOpenInFinder() {
    const c = ctrl();
    if (!c || isBusy() || c.clone() || c.remoteTarget()) return;
    setState({ dialogError: '', openingFinder: true });
    try {
      const res = await native<{ path?: string | null }>('desktop.pickDirectory');
      if (!c.current()) return;
      const picked = normalizeWorkspacePath(res?.path ?? '');
      if (!picked) return;
      if (c.workspace()) {
        if (!c.workspacePaths().includes(picked)) {
          c.toggleWorkspacePath(picked);
        }
        c.navigate(picked);
      } else {
        setState({
          selectedRecentPath: '',
          showFolders: true,
          highlightedIndex: 0,
        });
        c.navigate(picked);
      }
    } catch {
      if (c.current()) {
        setState('dialogError', mapAddProjectError('', 'picker'));
      }
    } finally {
      setState('openingFinder', false);
    }
  }

  async function switchMachine(nextId: string) {
    const c = ctrl();
    setState('machineMenuOpen', false);
    if (!c || isBusy()) return;
    const currentId = c.remoteTarget()?.hostId ?? '';
    if (nextId === currentId) return;
    setState({
      dialogError: '',
      selectedRecentPath: '',
      recentRepos: [],
      showFolders: false,
      highlightedIndex: 0,
    });
    c.openMachinePicker();
    c.chooseMachine(nextId);
    await c.enterMachine();
    if (!c.current()) return;
    if (c.machineStep()) {
      const rawErr = c.error();
      c.chooseMachine('');
      await c.enterMachine();
      setState('dialogError', mapAddProjectError(rawErr, 'machine'));
      return;
    }
    if (!c.remoteTarget()) {
      void loadRecentRepositories(c);
    }
  }

  function toggleCloneMode() {
    const c = ctrl();
    if (!c || isBusy() || c.workspace() || c.remoteTarget()) return;
    setState({
      dialogError: '',
      selectedRecentPath: '',
      identityMenuOpen: false,
    });
    const next = !c.clone();
    c.clone.set(next);
    if (next) {
      void c.loadIdentities();
    }
  }

  function handleUseCurrentDirectory() {
    const c = ctrl();
    if (!c || isBusy()) return;
    const currentDir = normalizePath(c.listedPath() || c.location().parent) ?? '';
    if (!currentDir || c.browseError()) return;
    setState('dialogError', '');
    if (c.workspace()) {
      if (!c.workspacePaths().includes(currentDir)) {
        c.toggleWorkspacePath(currentDir);
      }
      return;
    }
    setState({ selectedRecentPath: '', highlightedIndex: 0 });
    c.navigate(currentDir);
  }

  function handleRecentPress(repoPath: string) {
    if (isBusy()) return;
    setState('dialogError', '');
    const now = Date.now();
    if (lastRecentClick && lastRecentClick.path === repoPath && now - lastRecentClick.at < 360) {
      lastRecentClick = null;
      void submitTarget(repoPath);
      return;
    }
    lastRecentClick = { path: repoPath, at: now };
    setState('selectedRecentPath', repoPath);
  }

  function handlePathKeyDown(e: {
    key: string;
    modifiers: { platform?: boolean; control?: boolean; shift?: boolean; alt?: boolean };
  }) {
    const c = ctrl();
    if (!c) return;
    if (e.key === 'Escape') {
      if (state.machineMenuOpen() || state.identityMenuOpen()) {
        setState({ machineMenuOpen: false, identityMenuOpen: false });
      } else {
        closeDialog();
      }
      return;
    }
    if (e.key === 'Enter' && (e.modifiers.platform || e.modifiers.control)) {
      setState({ machineMenuOpen: false, identityMenuOpen: false });
      if (c.workspace()) {
        void submitWorkspace();
      } else {
        void submitTarget(effectiveTargetPath());
      }
      return;
    }
    if (e.key === 'ArrowDown') {
      if (showDirectories()) {
        setState('highlightedIndex', nextHighlightIndex(state.highlightedIndex(), 1, browseRows().length));
      } else if (showRecent()) {
        const repos = visibleRecentRepos();
        const curIdx = repos.findIndex(r => r.path === state.selectedRecentPath());
        const nextIdx = curIdx < 0 ? 0 : nextHighlightIndex(curIdx, 1, repos.length);
        if (repos[nextIdx]) setState('selectedRecentPath', repos[nextIdx]!.path);
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      if (showDirectories()) {
        setState('highlightedIndex', nextHighlightIndex(state.highlightedIndex(), -1, browseRows().length));
      } else if (showRecent()) {
        const repos = visibleRecentRepos();
        const curIdx = repos.findIndex(r => r.path === state.selectedRecentPath());
        const nextIdx =
          curIdx < 0 ? Math.max(0, repos.length - 1) : nextHighlightIndex(curIdx, -1, repos.length);
        if (repos[nextIdx]) setState('selectedRecentPath', repos[nextIdx]!.path);
      }
      return;
    }
    if (e.key === 'Enter') {
      if (state.selectedRecentPath()) {
        void submitTarget(state.selectedRecentPath());
        return;
      }
      if (showRecent() && !showDirectories()) {
        const first = visibleRecentRepos()[0];
        if (first) void submitTarget(first.path);
        return;
      }
      if (showDirectories()) {
        const row = browseRows()[state.highlightedIndex()];
        if (row) {
          setState({
            dialogError: '',
            selectedRecentPath: '',
            highlightedIndex: 0,
          });
          if (row.type === 'up') {
            c.parent();
          } else {
            c.navigate(row.path);
          }
          return;
        }
      }
      if (c.workspace()) {
        void submitWorkspace();
      } else {
        void submitTarget(effectiveTargetPath());
      }
    }
  }

  return (
    <DesktopModalOverlay
      testID="desktop-add-project-dialog"
      open={() => desktopState.addProjectDialogOpen()}
      onClose={closeDialog}
      zIndex={85}
      padding={24}
    >
      <View
        style={{
          ...desktopGlassModalStyle(16),
          width: 560,
          maxWidth: '92%',
          maxHeight: '82%',
          overflow: 'hidden',
          flexDirection: 'column',
          position: 'relative',
        }}
      >
        {/* Header */}
        <View
          style={{
            paddingHorizontal: 20,
            paddingTop: 14,
            paddingBottom: 10,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <Text
            style={{
              fontSize: 13,
              fontWeight: '500',
              color: p().foreground,
              flexShrink: 1,
              numberOfLines: 1,
            }}
          >
            {t('directoryExplorerDialog.title')}
          </Text>

          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <Button
              testID="desktop-add-project-workspace-toggle"
              disabled={isBusy()}
              accessibilityLabel={t('directoryExplorerDialog.toggle.multipleProjects')}
              style={{
                height: 26,
                paddingHorizontal: 8,
                borderRadius: 7,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 5,
                backgroundColor: ctrl()?.workspace() ? desktopGlassActiveFill() : 'transparent',
                opacity: isBusy() ? 0.5 : 1,
                ...desktopSpringTransition(),
              }}
              hoverStyle={desktopGlassPillHoverStyle({
                backgroundColor: ctrl()?.workspace()
                  ? desktopGlassActiveFill()
                  : desktopGlassHoverFill(),
              })}
              activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
              onPress={() => {
                const c = ctrl();
                if (!c || isBusy()) return;
                setState({
                  dialogError: '',
                  selectedRecentPath: '',
                  identityMenuOpen: false,
                });
                c.toggleWorkspace();
              }}
            >
              <Icon
                name={ctrl()?.workspace() ? 'checkbox' : 'checkbox-blank'}
                size={13}
                color={ctrl()?.workspace() ? p().foreground : p().mutedForeground}
              />
              <Text
                style={{
                  fontSize: 11,
                  color: ctrl()?.workspace() ? p().foreground : p().mutedForeground,
                }}
              >
                {t('directoryExplorerDialog.toggle.multipleProjects')}
              </Text>
            </Button>

            <If
              when={(ctrl()?.machines().length ?? 0) > 0}
              else={() => (
                <View
                  testID="desktop-add-project-local-badge"
                  style={{
                    height: 26,
                    paddingHorizontal: 8,
                    borderRadius: 8,
                    backgroundColor: desktopGlassInsetFill(),
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 5,
                  }}
                >
                  <Icon name="computer" size={13} color={p().mutedForeground} />
                  <Text style={{ fontSize: 11, color: p().foreground }}>
                    {t('remoteProjects.local')}
                  </Text>
                </View>
              )}
            >
              <Button
                testID="desktop-add-project-machine-trigger"
                disabled={isBusy()}
                accessibilityLabel={t('remoteProjects.machine')}
                style={{
                  height: 26,
                  maxWidth: 168,
                  paddingHorizontal: 8,
                  borderRadius: 8,
                  backgroundColor: desktopGlassInsetFill(),
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 5,
                  opacity: isBusy() ? 0.5 : 1,
                  ...desktopSpringTransition(),
                }}
                hoverStyle={desktopGlassPillHoverStyle()}
                activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                onPress={() => {
                  setState({
                    identityMenuOpen: false,
                    machineMenuOpen: !state.machineMenuOpen(),
                  });
                }}
              >
                <Icon name="computer" size={13} color={p().mutedForeground} />
                <Text
                  style={{
                    fontSize: 11,
                    color: p().foreground,
                    flexShrink: 1,
                    numberOfLines: 1,
                  }}
                >
                  {machineLabel()}
                </Text>
                <Icon name="arrow-down-s" size={12} color={p().mutedForeground} />
              </Button>
            </If>

            <Button
              testID="desktop-add-project-close"
              disabled={isBusy()}
              accessibilityLabel={t('dialog.common.actions.close')}
              style={{
                width: 26,
                height: 26,
                borderRadius: 7,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: isBusy() ? 0.4 : 1,
                ...desktopSpringTransition(460, 26),
              }}
              hoverStyle={desktopCloseButtonHoverStyle(true)}
              activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
              onPress={closeDialog}
            >
              <Icon name="close" size={14} color={p().mutedForeground} />
            </Button>
          </View>
        </View>

        {/* Remote machine picker popover */}
        <If when={state.machineMenuOpen() && (ctrl()?.machines().length ?? 0) > 0}>
          <View
            testID="desktop-add-project-machine-menu"
            style={{
              ...desktopGlassPopoverStyle(10),
              position: 'absolute',
              top: 44,
              right: 20,
              width: 220,
              maxHeight: 240,
              padding: 5,
              zIndex: 25,
              gap: 2,
            }}
          >
            <Button
              style={{
                height: 30,
                paddingHorizontal: 8,
                borderRadius: 7,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                backgroundColor: !ctrl()?.remoteTarget() ? desktopGlassActiveFill() : 'transparent',
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => {
                void switchMachine('');
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
                <Icon name="computer" size={13} color={p().mutedForeground} />
                <Text style={{ fontSize: 12, color: p().foreground, numberOfLines: 1 }}>
                  {t('remoteProjects.local')}
                </Text>
              </View>
              <If when={!ctrl()?.remoteTarget()}>
                <Icon name="check" size={13} color={p().foreground} />
              </If>
            </Button>
            <Each of={ctrl()?.machines() ?? []} key={m => m.id}>
              {m => {
                const selectable = () => canSelectRemoteMachine(m());
                const active = () => ctrl()?.remoteTarget()?.hostId === m().id;
                return (
                  <Button
                    disabled={!selectable() || isBusy()}
                    style={{
                      minHeight: 30,
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 7,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                      backgroundColor: active() ? desktopGlassActiveFill() : 'transparent',
                      opacity: selectable() ? 1 : 0.45,
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={selectable() ? { backgroundColor: desktopGlassHoverFill() } : undefined}
                    onPress={() => {
                      void switchMachine(m().id);
                    }}
                  >
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={{ fontSize: 12, color: p().foreground, numberOfLines: 1 }}>
                        {m().name}
                      </Text>
                      <If when={!selectable()}>
                        <Text style={{ fontSize: 10, color: p().mutedForeground, numberOfLines: 1 }}>
                          {t(`remoteProjects.state.${m().state}`)}
                        </Text>
                      </If>
                    </View>
                    <If when={active()}>
                      <Icon name="check" size={13} color={p().foreground} />
                    </If>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>

        {/* Inputs Section */}
        <View style={{ paddingHorizontal: 20, paddingBottom: 8, gap: 4, flexShrink: 0 }}>
          {/* Workspace mode fields */}
          <If when={ctrl()?.workspace() === true}>
            <View style={{ gap: 6, paddingBottom: 4 }}>
              <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                {t('workspace.paths.sameMachineHint')}
              </Text>
              <Input
                testID="desktop-add-project-workspace-name"
                value={ctrl()?.workspaceName() ?? ''}
                disabled={isBusy()}
                maxLength={80}
                placeholder={t('workspace.create.namePlaceholder')}
                captureKeys={ADD_PROJECT_AUX_CAPTURE_KEYS}
                onKeyDown={e => {
                  if (e.key === 'Escape') {
                    closeDialog();
                  } else if (e.key === 'Enter' && (e.modifiers.platform || e.modifiers.control)) {
                    void submitWorkspace();
                  }
                }}
                onChange={e => {
                  ctrl()?.workspaceName.set(e.value);
                  ctrl()?.error.set('');
                  setState('dialogError', '');
                }}
                style={{
                  height: 32,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  borderWidth: 0.5,
                  borderColor: desktopGlassDividerColor(),
                  backgroundColor: desktopGlassInsetFill(),
                  color: p().foreground,
                  fontSize: 12,
                }}
              />
            </View>
          </If>

          {/* Clone mode fields */}
          <If when={ctrl()?.clone() === true && ctrl()?.workspace() !== true}>
            <View
              style={{
                minHeight: 38,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 8,
                borderBottomWidth: 0.5,
                borderBottomColor: desktopGlassDividerColor(),
              }}
            >
              <Icon name="git-branch" size={14} color={p().mutedForeground} />
              <Input
                testID="desktop-add-project-clone-url"
                value={ctrl()?.remote() ?? ''}
                disabled={isBusy()}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={t('directoryExplorerDialog.clone.remoteUrlPlaceholder')}
                captureKeys={ADD_PROJECT_AUX_CAPTURE_KEYS}
                onKeyDown={e => {
                  if (e.key === 'Escape') {
                    if (state.identityMenuOpen()) setState('identityMenuOpen', false);
                    else closeDialog();
                  } else if (e.key === 'Enter' && (e.modifiers.platform || e.modifiers.control)) {
                    void submitTarget(effectiveTargetPath());
                  }
                }}
                onChange={e => {
                  ctrl()?.remote.set(e.value);
                  ctrl()?.error.set('');
                  setState('dialogError', '');
                }}
                style={{
                  flex: 1,
                  height: 34,
                  fontSize: 13,
                  fontFamily: 'monospace',
                  color: p().foreground,
                  backgroundColor: 'transparent',
                }}
              />
              <If when={(ctrl()?.identities().length ?? 0) > 0}>
                <Button
                  testID="desktop-add-project-identity-trigger"
                  disabled={isBusy()}
                  accessibilityLabel={t('gitView.header.identityTooltip')}
                  style={{
                    height: 24,
                    maxWidth: 140,
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    backgroundColor: desktopGlassInsetFill(),
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 4,
                    flexShrink: 0,
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                  onPress={() => {
                    setState({
                      machineMenuOpen: false,
                      identityMenuOpen: !state.identityMenuOpen(),
                    });
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      color: p().foreground,
                      flexShrink: 1,
                      numberOfLines: 1,
                    }}
                  >
                    {ctrl()?.identities().find(id => id.id === ctrl()?.identity())?.name ??
                      t('gitView.header.noIdentity')}
                  </Text>
                  <Icon name="arrow-down-s" size={12} color={p().mutedForeground} />
                </Button>
              </If>
            </View>

            <If when={state.identityMenuOpen() && (ctrl()?.identities().length ?? 0) > 0}>
              <View
                testID="desktop-add-project-identity-menu"
                style={{
                  ...desktopGlassPopoverStyle(10),
                  alignSelf: 'flex-end',
                  width: 210,
                  maxHeight: 180,
                  padding: 5,
                  gap: 2,
                }}
              >
                <Button
                  style={{
                    height: 28,
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    backgroundColor: !ctrl()?.identity() ? desktopGlassActiveFill() : 'transparent',
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                  onPress={() => {
                    ctrl()?.identity.set(null);
                    setState('identityMenuOpen', false);
                  }}
                >
                  <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                    {t('gitView.header.noIdentity')}
                  </Text>
                  <If when={!ctrl()?.identity()}>
                    <Icon name="check" size={12} color={p().foreground} />
                  </If>
                </Button>
                <Each of={ctrl()?.identities() ?? []} key={id => id.id}>
                  {id => {
                    const active = () => ctrl()?.identity() === id().id;
                    return (
                      <Button
                        style={{
                          height: 28,
                          paddingHorizontal: 8,
                          borderRadius: 6,
                          flexDirection: 'row',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 6,
                          backgroundColor: active() ? desktopGlassActiveFill() : 'transparent',
                          ...DESKTOP_BTN_TRANSITION,
                        }}
                        hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                        onPress={() => {
                          ctrl()?.identity.set(id().id);
                          setState('identityMenuOpen', false);
                        }}
                      >
                        <Text style={{ fontSize: 11, color: p().foreground, numberOfLines: 1 }}>
                          {id().name}
                        </Text>
                        <If when={active()}>
                          <Icon name="check" size={12} color={p().foreground} />
                        </If>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            </If>
          </If>

          {/* Primary path input row */}
          <View
            style={{
              minHeight: 40,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
              borderBottomWidth: 0.5,
              borderBottomColor: desktopGlassDividerColor(),
            }}
          >
            <Icon name="folder-add" size={15} color={p().mutedForeground} />
            <Input
              testID="desktop-add-project-path-input"
              autoFocus
              value={ctrl()?.input() ?? '~/'}
              disabled={isBusy()}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={t('directoryExplorerDialog.pathInput.placeholder')}
              captureKeys={ADD_PROJECT_CAPTURE_KEYS}
              onKeyDown={handlePathKeyDown}
              onChange={e => {
                const c = ctrl();
                if (!c) return;
                setState({
                  dialogError: '',
                  selectedRecentPath: '',
                  highlightedIndex: 0,
                });
                c.edit(e.value);
              }}
              style={{
                flex: 1,
                height: 36,
                fontSize: 13,
                fontFamily: 'monospace',
                color: p().foreground,
                backgroundColor: 'transparent',
              }}
            />
            <Button
              testID="desktop-add-project-show-hidden"
              disabled={isBusy()}
              accessibilityLabel={t('directoryExplorerDialog.toggle.showHidden')}
              style={{
                height: 24,
                paddingHorizontal: 6,
                borderRadius: 6,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 4,
                flexShrink: 0,
                ...DESKTOP_BTN_TRANSITION,
              }}
              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
              onPress={() => {
                const c = ctrl();
                if (!c || isBusy()) return;
                c.showHidden.set(!c.showHidden());
              }}
            >
              <Icon
                name={ctrl()?.showHidden() ? 'checkbox' : 'checkbox-blank'}
                size={13}
                color={ctrl()?.showHidden() ? p().foreground : p().mutedForeground}
              />
              <Text
                style={{
                  fontSize: 11,
                  color: ctrl()?.showHidden() ? p().foreground : p().mutedForeground,
                }}
              >
                {t('directoryExplorerDialog.toggle.showHidden')}
              </Text>
            </Button>
          </View>

          {/* Workspace staged path chips */}
          <If when={ctrl()?.workspace() === true && (ctrl()?.workspacePaths().length ?? 0) > 0}>
            <View
              testID="desktop-add-project-workspace-chips"
              style={{
                flexDirection: 'row',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 6,
                paddingTop: 6,
              }}
            >
              <Each of={ctrl()?.workspacePaths() ?? []} key={path => path}>
                {(stagedPath, idx) => (
                  <View
                    style={{
                      height: 22,
                      paddingLeft: 8,
                      paddingRight: 4,
                      borderRadius: 6,
                      backgroundColor: desktopGlassInsetFill(),
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 4,
                      maxWidth: '100%',
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        color: p().foreground,
                        flexShrink: 1,
                        numberOfLines: 1,
                      }}
                    >
                      {nameOf(stagedPath())}
                      {idx() === 0 && (ctrl()?.workspacePaths().length ?? 0) > 1
                        ? ` · ${t('workspace.paths.primaryBadge')}`
                        : ''}
                    </Text>
                    <Button
                      disabled={isBusy()}
                      accessibilityLabel={t('workspace.paths.removeAria', { path: stagedPath() })}
                      style={{
                        width: 16,
                        height: 16,
                        borderRadius: 4,
                        alignItems: 'center',
                        justifyContent: 'center',
                        ...desktopSpringTransition(460, 26),
                      }}
                      hoverStyle={desktopCloseButtonHoverStyle(true)}
                      activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
                      onPress={() => {
                        ctrl()?.toggleWorkspacePath(stagedPath());
                      }}
                    >
                      <Icon name="close" size={11} color={p().mutedForeground} />
                    </Button>
                  </View>
                )}
              </Each>
            </View>
          </If>

          {/* Localized error indicator */}
          <If when={!!visibleError()}>
            <View
              testID="desktop-add-project-error"
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                paddingTop: 4,
              }}
            >
              <Icon name="error-warning" size={13} color={p().error} />
              <Text style={{ fontSize: 11, color: p().error, flex: 1 }}>
                {visibleError()}
              </Text>
            </View>
          </If>
        </View>

        {/* Scrollable Results Section */}
        <Scroll
          style={{
            height: 320,
            maxHeight: 360,
            paddingHorizontal: 10,
            paddingVertical: 4,
          }}
        >
          <View style={{ gap: 2, paddingBottom: 8 }}>
            {/* Recent Repositories */}
            <If when={showRecent()}>
              <Text
                style={{
                  fontSize: 11,
                  fontWeight: '500',
                  color: p().mutedForeground,
                  paddingHorizontal: 10,
                  paddingTop: 4,
                  paddingBottom: 4,
                }}
              >
                {t('directoryExplorerDialog.browse.recentRepositories')}
              </Text>
              <Each of={visibleRecentRepos()} key={repo => repo.path}>
                {repo => {
                  const info = computed(() =>
                    formatRecentRepositoryDisplay(repo().path, ctrl()?.home() ?? ''),
                  );
                  const selected = () => state.selectedRecentPath() === repo().path;
                  return (
                    <Button
                      testID={`desktop-add-project-recent:${repo().path}`}
                      disabled={isBusy()}
                      style={{
                        minHeight: 40,
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: 8,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 8,
                        backgroundColor: selected() ? desktopGlassActiveFill() : 'transparent',
                        ...DESKTOP_BTN_TRANSITION,
                      }}
                      hoverStyle={{
                        backgroundColor: selected()
                          ? desktopGlassActiveFill()
                          : desktopGlassHoverFill(),
                      }}
                      onPress={() => handleRecentPress(repo().path)}
                    >
                      <Icon name="folder-6" size={15} color={p().mutedForeground} />
                      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                        <Text
                          style={{
                            fontSize: 12,
                            color: p().foreground,
                            numberOfLines: 1,
                          }}
                        >
                          {info().name}
                        </Text>
                        <Text
                          style={{
                            fontSize: 11,
                            fontFamily: 'monospace',
                            color: p().mutedForeground,
                            numberOfLines: 1,
                          }}
                        >
                          {info().parentDisplay}
                        </Text>
                      </View>
                      <If when={!!repo().branch}>
                        <View
                          style={{
                            flexDirection: 'row',
                            alignItems: 'center',
                            gap: 4,
                            maxWidth: 140,
                            flexShrink: 1,
                          }}
                        >
                          <Icon name="git-branch" size={11} color={p().mutedForeground} />
                          <Text
                            style={{
                              fontSize: 11,
                              fontFamily: 'monospace',
                              color: p().mutedForeground,
                              numberOfLines: 1,
                            }}
                          >
                            {repo().branch}
                          </Text>
                        </View>
                      </If>
                      <View
                        style={{
                          width: 14,
                          height: 14,
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0,
                        }}
                      >
                        <If when={selected()}>
                          <Icon name="check" size={13} color={p().foreground} />
                        </If>
                      </View>
                    </Button>
                  );
                }}
              </Each>

              {/* Collapsible open-folders row */}
              <Button
                testID="desktop-add-project-toggle-folders"
                disabled={isBusy()}
                style={{
                  height: 34,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                onPress={() => {
                  setState('showFolders', !state.showFolders());
                }}
              >
                <Icon name="folder-open" size={15} color={p().mutedForeground} />
                <Text style={{ flex: 1, fontSize: 12, color: p().mutedForeground }}>
                  {t('directoryExplorerDialog.browse.openFolders')}
                </Text>
                <Icon
                  name={state.showFolders() ? 'arrow-down-s' : 'arrow-right-s'}
                  size={14}
                  color={p().mutedForeground}
                />
              </Button>
            </If>

            {/* Folder Browser */}
            <If when={showDirectories()}>
              <View
                style={{
                  paddingHorizontal: 10,
                  paddingTop: showRecent() ? 8 : 4,
                  paddingBottom: 4,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                }}
              >
                <Text
                  style={{
                    fontSize: 11,
                    fontWeight: '500',
                    color: p().mutedForeground,
                    flexShrink: 0,
                  }}
                >
                  {t('directoryExplorerDialog.browse.directories')}
                </Text>
                <Text
                  style={{
                    flex: 1,
                    fontSize: 11,
                    fontFamily: 'monospace',
                    color: p().mutedForeground,
                    numberOfLines: 1,
                  }}
                >
                  {currentBrowseDisplay()}
                </Text>
                <If when={!!(ctrl()?.listedPath() || ctrl()?.location().parent) && !ctrl()?.browseError()}>
                  <Button
                    testID="desktop-add-project-use-current"
                    disabled={isBusy() || ctrl()?.loading() === true}
                    style={{
                      height: 22,
                      paddingHorizontal: 7,
                      borderRadius: 6,
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                      opacity: isBusy() || ctrl()?.loading() ? 0.5 : 1,
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                    onPress={handleUseCurrentDirectory}
                  >
                    <Text style={{ fontSize: 11, color: p().foreground }}>
                      {t('directoryExplorerDialog.browse.useCurrentDirectory')}
                    </Text>
                  </Button>
                </If>
              </View>

              <If
                when={ctrl()?.loading() === true && browseRows().length === 0}
                else={() => (
                  <If
                    when={browseRows().length > 0}
                    else={() => (
                      <View style={{ paddingVertical: 32, alignItems: 'center' }}>
                        <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                          {t('directoryExplorerDialog.browse.empty')}
                        </Text>
                      </View>
                    )}
                  >
                    <Each of={browseRows()} key={row => row.key}>
                      {(rowAccessor, idx) => {
                        const row = () => rowAccessor();
                        const active = () =>
                          state.highlightedIndex() === idx() && !state.selectedRecentPath();
                        const isStaged = () =>
                          row().type === 'directory' &&
                          (ctrl()?.workspacePaths().includes(normalizeWorkspacePath(row().path)) ??
                            false);
                        return (
                          <View
                            onMouseEnter={() => setState('highlightedIndex', idx())}
                            style={{
                              height: 34,
                              paddingHorizontal: 10,
                              borderRadius: 8,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 8,
                              backgroundColor: active()
                                ? desktopGlassActiveFill()
                                : 'transparent',
                              ...DESKTOP_BTN_TRANSITION,
                            }}
                          >
                            <Button
                              testID={`desktop-add-project-row:${row().key}`}
                              disabled={isBusy()}
                              style={{
                                flex: 1,
                                minWidth: 0,
                                height: 34,
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 8,
                              }}
                              onPress={() => {
                                const c = ctrl();
                                if (!c || isBusy()) return;
                                setState({
                                  dialogError: '',
                                  selectedRecentPath: '',
                                  highlightedIndex: 0,
                                });
                                if (row().type === 'up') {
                                  c.parent();
                                } else {
                                  c.navigate(row().path);
                                }
                              }}
                            >
                              <Icon
                                name={row().type === 'up' ? 'arrow-left-s' : 'folder-6'}
                                size={15}
                                color={p().mutedForeground}
                              />
                              <Text
                                style={{
                                  flex: 1,
                                  fontSize: 12,
                                  color: p().foreground,
                                  numberOfLines: 1,
                                }}
                              >
                                {row().name}
                              </Text>
                            </Button>

                            <If when={row().type === 'directory'}>
                              <If
                                when={ctrl()?.workspace() === true}
                                else={() => (
                                  <If
                                    when={
                                      row().type === 'directory' &&
                                      (row() as Extract<DesktopAddProjectBrowseRow, { type: 'directory' }>).alreadyAdded
                                    }
                                    else={() => (
                                      <Button
                                        testID={`desktop-add-project-quick:${row().path}`}
                                        disabled={isBusy()}
                                        accessibilityLabel={t('directoryExplorerDialog.browse.quickAdd')}
                                        style={{
                                          width: 24,
                                          height: 24,
                                          borderRadius: 6,
                                          alignItems: 'center',
                                          justifyContent: 'center',
                                          flexShrink: 0,
                                          ...DESKTOP_BTN_TRANSITION,
                                        }}
                                        hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                        onPress={() => {
                                          void submitTarget(row().path, { quick: true });
                                        }}
                                      >
                                        <Icon name="add" size={14} color={p().mutedForeground} />
                                      </Button>
                                    )}
                                  >
                                    <Text
                                      style={{
                                        fontSize: 11,
                                        color: p().mutedForeground,
                                        flexShrink: 0,
                                      }}
                                    >
                                      {t('directoryExplorerDialog.browse.addedBadge')}
                                    </Text>
                                  </If>
                                )}
                              >
                                <Button
                                  testID={`desktop-add-project-stage:${row().path}`}
                                  disabled={isBusy()}
                                  accessibilityLabel={
                                    isStaged()
                                      ? t('workspace.paths.removeAria', { path: row().path })
                                      : t('workspace.create.stageDirAria', { name: row().name })
                                  }
                                  style={{
                                    width: 24,
                                    height: 24,
                                    borderRadius: 6,
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    flexShrink: 0,
                                    ...DESKTOP_BTN_TRANSITION,
                                  }}
                                  hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                  onPress={() => {
                                    ctrl()?.toggleWorkspacePath(row().path);
                                  }}
                                >
                                  <Icon
                                    name={isStaged() ? 'checkbox' : 'checkbox-blank'}
                                    size={14}
                                    color={isStaged() ? p().foreground : p().mutedForeground}
                                  />
                                </Button>
                              </If>
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </If>
                )}
              >
                <View
                  role="progressbar"
                  accessibilityLabel={t('common.loading')}
                  style={{ paddingVertical: 32, alignItems: 'center', justifyContent: 'center' }}
                >
                  <DesktopSpinner size={15} color={p().mutedForeground} />
                </View>
              </If>
            </If>
          </View>
        </Scroll>

        {/* Footer */}
        <View
          style={{
            paddingHorizontal: 18,
            paddingVertical: 10,
            borderTopWidth: 0.5,
            borderTopColor: desktopGlassDividerColor(),
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <If when={ctrl()?.workspace() !== true}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flexShrink: 1 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                <DesktopKbd token="↑↓" variant="hint" />
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {t('directoryExplorerDialog.footer.navigate')}
                </Text>
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                <DesktopKbd token="↵" variant="hint" />
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {t('directoryExplorerDialog.footer.select')}
                </Text>
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
                <DesktopKbd token={isMac ? '⌘' : 'Ctrl'} variant="hint" />
                <DesktopKbd token="↵" variant="hint" />
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {t('directoryExplorerDialog.footer.add')}
                </Text>
              </View>
            </View>
          </If>

          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 6,
              marginLeft: 'auto',
              flexShrink: 0,
            }}
          >
            <If when={ctrl()?.clone() !== true && !ctrl()?.remoteTarget()}>
              <Button
                testID="desktop-add-project-open-finder"
                disabled={isBusy()}
                style={{
                  height: 28,
                  paddingHorizontal: 9,
                  borderRadius: 7,
                  alignItems: 'center',
                  justifyContent: 'center',
                  opacity: isBusy() ? 0.5 : 1,
                  ...desktopSpringTransition(),
                }}
                hoverStyle={desktopGlassPillHoverStyle()}
                activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                onPress={() => {
                  void handleOpenInFinder();
                }}
              >
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {state.openingFinder()
                    ? t('directoryExplorerDialog.actions.openingFinder')
                    : t('directoryExplorerDialog.actions.openInFinder')}
                </Text>
              </Button>
            </If>

            <If when={ctrl()?.workspace() !== true && !ctrl()?.remoteTarget()}>
              <Button
                testID="desktop-add-project-clone-toggle"
                disabled={isBusy()}
                style={{
                  height: 28,
                  paddingHorizontal: 9,
                  borderRadius: 7,
                  alignItems: 'center',
                  justifyContent: 'center',
                  opacity: isBusy() ? 0.5 : 1,
                  ...desktopSpringTransition(),
                }}
                hoverStyle={desktopGlassPillHoverStyle()}
                activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
                onPress={toggleCloneMode}
              >
                <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                  {ctrl()?.clone()
                    ? t('directoryExplorerDialog.actions.addLocalProject')
                    : t('directoryExplorerDialog.actions.cloneRepository')}
                </Text>
              </Button>
            </If>

            <Button
              testID="desktop-add-project-submit"
              disabled={!canSubmitPrimary()}
              style={{
                height: 28,
                paddingHorizontal: 12,
                borderRadius: 7,
                backgroundColor: p().buttonSolid,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                opacity: canSubmitPrimary() ? 1 : 0.45,
                ...desktopSpringTransition(420, 26),
              }}
              hoverStyle={
                canSubmitPrimary()
                  ? desktopGlassPillHoverStyle({ backgroundColor: p().buttonSolidHover, prominent: true })
                  : undefined
              }
              activeStyle={canSubmitPrimary() ? DESKTOP_GLASS_PILL_ACTIVE_STYLE : undefined}
              onPress={() => {
                if (ctrl()?.workspace()) {
                  void submitWorkspace();
                } else {
                  void submitTarget(effectiveTargetPath());
                }
              }}
            >
              <If when={ctrl()?.pending() === true}>
                <DesktopSpinner size={12} color={p().foreground} />
              </If>
              <Text style={{ fontSize: 11, fontWeight: '500', color: p().foreground }}>
                {primaryButtonLabel()}
              </Text>
            </Button>
          </View>
        </View>
      </View>
    </DesktopModalOverlay>
  );
}

export function DesktopConnectionSurface(props: { modal?: boolean; open?: () => boolean; embedded?: boolean; onClose?: () => void }) {
  const p = () => desktopPalette();
  const alive = createActive(undefined, false);
  const [form, setForm] = createStore({
    mode: 'direct' as 'direct' | 'pairing' | 'ssh',
    url: 'http://127.0.0.1:3456',
    password: '',
    label: '',
    pairingLink: '',
    busy: false,
    error: '',
    discovered: [] as Array<{ label: string; url: string; version?: string }>,
  });

  effect(() => {
    untracked(() => {
      void native<{ hosts?: Array<{ label: string; url: string; version?: string }> }>(
        'desktop.discoverLocalHost',
      )
        .then(res => {
          if (alive() && Array.isArray(res?.hosts)) setForm('discovered', res.hosts);
        })
        .catch(() => {});
    });
  });

  async function submitConnect(overrideUrl?: string, overrideLabel?: string) {
    if (form.busy()) return;
    setForm({ busy: true, error: '' });
    try {
      if (form.mode() === 'pairing' && !overrideUrl) {
        const link = form.pairingLink().trim();
        if (!link) throw new Error(t('mobile.connect.link.placeholder'));
        await native('connection.connect', { pairingLink: link, label: form.label().trim() });
      } else {
        const targetUrl = (overrideUrl ?? form.url()).trim();
        if (!targetUrl) throw new Error(t('mobile.connect.error.urlRequired'));
        await native('connection.connect', {
          url: targetUrl,
          password: form.password().trim() || undefined,
          label: (overrideLabel ?? form.label()).trim(),
        });
      }
      await loadConnections({ forceReconnect: true });
      const snap = await syncHostPoolFromNative();
      const targetId = snap?.selected ?? untracked(app.connection)?.id;
      if (targetId) {
        await switchDesktopWindowConnection(targetId).catch(() => {});
      }
      void refresh();
      if (alive()) props.onClose?.();
    } catch (err) {
      if (!alive()) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (overrideUrl && (msg.includes('auth_required') || msg.includes('401'))) {
        setForm({
          mode: 'direct',
          url: overrideUrl,
          ...(overrideLabel ? { label: overrideLabel } : {}),
          error: t('mobile.connect.error.authRequired'),
        });
      } else {
        setForm('error', msg);
      }
    } finally {
      if (alive()) setForm('busy', false);
    }
  }

  const card = (
    <View
      testID="desktop-connection-card"
      style={{
        ...(props.embedded
          ? {
              width: '100%',
              maxWidth: '100%',
              borderRadius: 14,
              borderWidth: 0.5,
              borderColor: desktopGlassDividerColor(),
              backgroundColor: desktopGlassInsetFill(),
              padding: 16,
            }
          : {
              ...desktopGlassModalStyle(20),
              width: 460,
              maxWidth: '92%',
              padding: 24,
            }),
        gap: 14,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <View style={{ gap: 2 }}>
          <Text style={{ fontSize: 18, fontWeight: '600', color: p().foreground }}>
            {t('onboarding.remoteConnection.title')}
          </Text>
          <Text style={{ fontSize: 12, color: p().mutedForeground }}>
            {t('onboarding.remoteConnection.description')}
          </Text>
        </View>
        <If when={props.modal === true}>
          <Button
            accessibilityLabel={t('dialog.common.actions.close')}
            style={{
              width: 28,
              height: 28,
              borderRadius: 7,
              alignItems: 'center',
              justifyContent: 'center',
              ...desktopSpringTransition(460, 26),
            }}
            hoverStyle={desktopCloseButtonHoverStyle(true)}
            activeStyle={DESKTOP_CLOSE_ACTIVE_STYLE}
            onPress={() => props.onClose?.()}
          >
            <Icon name="close" size={16} color={p().mutedForeground} />
          </Button>
        </If>
      </View>

      <If when={form.discovered().length > 0}>
        <View style={{ gap: 6 }}>
          <Text style={{ fontSize: 11, fontWeight: '600', color: p().mutedForeground }}>
            {t('settings.remoteInstances.pairing.local')}
          </Text>
          <Each of={form.discovered()} key={h => h.url}>
            {h => (
              <Button
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  borderRadius: 12,
                  borderWidth: 0,
                  backgroundColor: desktopGlassInsetFill(),
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  ...DESKTOP_BTN_TRANSITION,
                }}
                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                onPress={() => { void submitConnect(h().url, h().label); }}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: p().success }} />
                  <View>
                    <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>{h().label}</Text>
                    <Text style={{ fontSize: 11, color: p().mutedForeground }}>{h().url}</Text>
                  </View>
                </View>
                <Text style={{ fontSize: 12, fontWeight: '500', color: p().primary }}>
                  {t('desktopHostSwitcher.actions.connect')}
                </Text>
              </Button>
            )}
          </Each>
        </View>
      </If>

      <If when={!props.modal && app.connections().length > 0}>
        <View style={{ gap: 6 }}>
          <Text style={{ fontSize: 11, fontWeight: '600', color: p().mutedForeground }}>
            {t('mobile.connect.saved.title')}
          </Text>
          <Each of={app.connections()} key={c => c.id}>
            {c => {
              const isActive = () => app.connection()?.id === c().id;
              return (
                <Button
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 9,
                    borderRadius: 12,
                    borderWidth: 0,
                    backgroundColor: isActive() ? desktopGlassActiveFill() : desktopGlassInsetFill(),
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: isActive() ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
                  onPress={() => {
                    void switchDesktopWindowConnection(c().id).catch(err => {
                      if (alive()) setForm('error', err instanceof Error ? err.message : String(err));
                    });
                  }}
                >
                  <View>
                    <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>{c().label}</Text>
                    <Text style={{ fontSize: 11, color: p().mutedForeground }}>{c().url}</Text>
                  </View>
                  <Icon name="arrow-right-s" size={16} color={p().mutedForeground} />
                </Button>
              );
            }}
          </Each>
        </View>
      </If>

      <Tabs
        orientation="horizontal"
        class="flex-row w-full"
        style={{
          width: '100%',
          flexDirection: 'row',
          backgroundColor: desktopGlassInsetFill(),
          borderRadius: 10,
          padding: 3,
          gap: 3,
        }}
        indicatorClass="inset-y-[3px]"
        indicatorStyle={{
          borderRadius: 7,
          backgroundColor: desktopGlassActiveFill(),
        }}
      >
        {(
          [
            ['direct', t('onboarding.remoteConnection.field.serverAddress')],
            ['pairing', t('mobile.connect.link.label')],
            ['ssh', 'SSH'],
          ] as const
        ).map(([id, textLabel]) => {
          const active = () => form.mode() === id;
          return (
            <Tab
              selected={active()}
              class="flex-1"
              style={{
                flex: 1,
                minWidth: 0,
                height: 28,
                borderRadius: 7,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: 'transparent',
                ...desktopSpringTransition(),
              }}
              hoverStyle={{ backgroundColor: active() ? 'transparent' : desktopGlassHoverFill() }}
              activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
              onPress={() => setForm('mode', id)}
            >
              <Text style={{ fontSize: 12, fontWeight: active() ? '500' : '400', color: p().foreground }}>
                {textLabel}
              </Text>
            </Tab>
          );
        })}
      </Tabs>

      <If when={form.mode() === 'direct'}>
        <View style={{ gap: 8 }}>
          <Input
            testID="desktop-connect-url-input"
            value={form.url()}
            onChange={e => setForm('url', e.value)}
            onSubmit={() => { void submitConnect(); }}
            placeholder="http://127.0.0.1:3456"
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
          <Input
            value={form.password()}
            onChange={e => setForm('password', e.value)}
            onSubmit={() => { void submitConnect(); }}
            placeholder={t('mobile.connect.password.placeholder')}
            masked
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
          <Input
            value={form.label()}
            onChange={e => setForm('label', e.value)}
            placeholder={t('onboarding.remoteConnection.field.nameOptional')}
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
        </View>
      </If>

      <If when={form.mode() === 'pairing'}>
        <Input
          testID="desktop-connect-pairing-input"
          multiline
          value={form.pairingLink()}
          onChange={e => setForm('pairingLink', e.value)}
          placeholder={t('mobile.connect.link.placeholder')}
          style={{
            minHeight: 72,
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderRadius: 10,
            borderWidth: 0.5,
            borderColor: desktopGlassDividerColor(),
            backgroundColor: desktopGlassInsetFill(),
            color: p().foreground,
            fontSize: 12,
          }}
        />
      </If>

      <If when={form.mode() === 'ssh'}>
        <Scroll style={{ maxHeight: 380 }}>
          <DesktopSshPanel
            compact
            onConnected={({ connectionId, openInNewWindow }) => {
              void syncHostPoolFromNative().then(() => {
                if (openInNewWindow) {
                  openNewDesktopWindow({ connectionId });
                } else {
                  void switchDesktopWindowConnection(connectionId);
                }
                if (alive()) props.onClose?.();
              });
            }}
          />
        </Scroll>
      </If>

      <If when={form.mode() !== 'ssh' && !!form.error()}>
        <Text style={{ fontSize: 12, color: p().error }}>{form.error()}</Text>
      </If>

      <If when={form.mode() !== 'ssh'}>
        <Button
          testID="desktop-connect-submit"
          disabled={form.busy()}
          style={{
            height: 38,
            borderRadius: 10,
            backgroundColor: p().foreground,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
            opacity: form.busy() ? 0.65 : 1,
            ...desktopSpringTransition(420, 26),
          }}
          hoverStyle={form.busy() ? undefined : { opacity: 0.92 }}
          activeStyle={form.busy() ? undefined : DESKTOP_SOLID_ACTIVE_STYLE}
          onPress={() => { void submitConnect(); }}
        >
          <If when={form.busy()}>
            <DesktopSpinner size={14} color={p().background} />
          </If>
          <Text style={{ fontSize: 13, fontWeight: '500', color: p().background }}>
            {form.busy() ? t('mobile.connect.connecting') : t('mobile.connect.connectButton')}
          </Text>
        </Button>
      </If>
    </View>
  );

  if (props.embedded) {
    return card;
  }

  if (props.modal) {
    return (
      <DesktopModalOverlay
        open={props.open ?? (() => true)}
        onClose={() => props.onClose?.()}
        zIndex={88}
        padding={24}
      >
        {card}
      </DesktopModalOverlay>
    );
  }

  return (
    <View
      testID="desktop-welcome-screen"
      desktop={{ windowDrag: true }}
      style={{
        flex: 1,
        backgroundColor: p().background,
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      <View desktop={{ windowDrag: false }}>{card}</View>
    </View>
  );
}
