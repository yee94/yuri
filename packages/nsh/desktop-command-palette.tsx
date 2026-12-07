import { cleanup, computed, effect, keymap, platform, Scroll, signal, Text, untracked, View, type ScrollRef } from 'nsh';
import { Button, Input } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { native } from './runtime';
import { SETTINGS_ENTRIES } from './settings';
import { app, captureHostRequest, loadConnections, refresh, switchConnection } from './state';
import {
  desktopOpenMainTab,
  desktopOpenNewSession,
  desktopOpenRightSidebar,
  desktopOpenSession,
  desktopOpenSettings,
  desktopOpenShortcutsHelp,
  desktopState,
  desktopToggleBottomTerminal,
  desktopToggleContextPanel,
  desktopToggleSidebar,
} from './desktop-state';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopModalOverlay,
  DesktopSpinner,
} from './desktop-motion';
import {
  cycleDesktopTheme,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassKbdStyle,
  desktopGlassModalStyle,
  desktopPalette,
} from './desktop-theme';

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
  const queryText = signal('');
  const category = signal<PaletteCategory>('all');
  const selectedIndex = signal(0);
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

    const items: PaletteItem[] = [
      {
        id: 'cmd:new-session',
        category: 'commands',
        title: t('commandPalette.item.newSession'),
        subtitle: t('settings.page.commands.title'),
        shortcut: keymap.label('mod+n'),
        icon: 'chat-new',
        run: () => desktopOpenNewSession(),
      },
      {
        id: 'cmd:toggle-sidebar',
        category: 'commands',
        title: t('commandPalette.item.toggleSidebar'),
        subtitle: t('settings.page.commands.title'),
        shortcut: keymap.label('mod+b'),
        icon: 'layout-left',
        run: () => desktopToggleSidebar(),
      },
      {
        id: 'cmd:toggle-workbench',
        category: 'commands',
        title: t('commandPalette.item.toggleRightSidebar'),
        subtitle: t('settings.page.commands.title'),
        shortcut: keymap.label('mod+\\'),
        icon: 'folder-3',
        run: () => desktopToggleContextPanel(),
      },
      {
        id: 'cmd:open-files',
        category: 'commands',
        title: t('helpDialog.item.openRightSidebarFilesTab'),
        subtitle: t('settings.page.commands.title'),
        shortcut: keymap.label('mod+shift+f'),
        icon: 'list-unordered',
        run: () => desktopOpenRightSidebar('files'),
      },
      {
        id: 'cmd:open-git',
        category: 'commands',
        title: t('helpDialog.item.openRightSidebarGitTab'),
        subtitle: t('settings.page.commands.title'),
        shortcut: keymap.label('mod+shift+g'),
        icon: 'git-branch',
        run: () => desktopOpenRightSidebar('git'),
      },
      {
        id: 'cmd:toggle-terminal',
        category: 'commands',
        title: t('commandPalette.item.toggleTerminal'),
        subtitle: t('settings.page.commands.title'),
        shortcut: keymap.label('mod+j'),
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
        shortcut: keymap.label('mod+shift+c'),
        icon: 'bar-chart-2',
        run: () => desktopOpenMainTab('usage'),
      },
      {
        id: 'cmd:toggle-theme',
        category: 'commands',
        title: t('helpDialog.item.cycleTheme'),
        subtitle: t('settings.page.commands.title'),
        shortcut: keymap.label('mod+/'),
        icon: 'palette',
        run: () => cycleDesktopTheme(),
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
              shortcut: keymap.label('mod+.'),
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
    const q = queryText().trim().toLowerCase();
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
    const cat = category();
    const list = matchingAll();
    const scoped = cat === 'all' ? list : list.filter(item => item.category === cat);
    return scoped.slice(0, 24);
  });

  effect(() => {
    if (desktopState.commandPaletteOpen()) {
      untracked(() => {
        queryText.set('');
        category.set('all');
        selectedIndex.set(0);
        listScrollY = 0;
        listScrollRef?.scrollTo({ y: 0, animated: false });
      });
    }
  });

  effect(() => {
    queryText();
    category();
    untracked(() => {
      selectedIndex.set(0);
      listScrollY = 0;
      listScrollRef?.scrollTo({ y: 0, animated: false });
    });
  });

  effect(() => {
    if (!desktopState.commandPaletteOpen()) return;
    const idx = selectedIndex();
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
          if (len > 0) selectedIndex.set((selectedIndex() + 1) % len);
        },
        { when: 'always', repeat: true },
      ),
      keymap.bind(
        'arrowup',
        () => {
          const len = filtered().length;
          if (len > 0) selectedIndex.set((selectedIndex() - 1 + len) % len);
        },
        { when: 'always', repeat: true },
      ),
      keymap.bind(
        'arrowleft',
        () => {
          const idx = PALETTE_CATEGORIES.indexOf(category());
          category.set(
            PALETTE_CATEGORIES[(idx - 1 + PALETTE_CATEGORIES.length) % PALETTE_CATEGORIES.length]!,
          );
        },
        { when: 'always' },
      ),
      keymap.bind(
        'arrowright',
        () => {
          const idx = PALETTE_CATEGORIES.indexOf(category());
          category.set(PALETTE_CATEGORIES[(idx + 1) % PALETTE_CATEGORIES.length]!);
        },
        { when: 'always' },
      ),
      keymap.bind(
        'enter',
        () => {
          execute(filtered()[selectedIndex()]);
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
              value={queryText()}
              onChange={e => queryText.set(e.value)}
              onSubmit={() => execute(filtered()[selectedIndex()])}
              placeholder={t('commandPalette.input.placeholder')}
              style={{ flex: 1, fontSize: 14, color: p().foreground }}
            />
            <View
              style={{
                ...desktopGlassKbdStyle(),
                paddingHorizontal: 6,
                paddingVertical: 2,
                flexShrink: 0,
              }}
            >
              <Text style={{ fontSize: 11, color: p().mutedForeground }}>Esc</Text>
            </View>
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
            const active = () => category() === id;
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
                onPress={() => category.set(id)}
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
              <View
                style={{
                  ...desktopGlassKbdStyle(),
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                }}
              >
                <Text style={{ fontSize: 10, color: p().mutedForeground }}>{arrow}</Text>
              </View>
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
                  const active = () => selectedIndex() === idx();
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
                      category() === 'all');
                  return (
                    <Button
                      testID={`desktop-palette-item-${item().id}`}
                      onMouseEnter={() => selectedIndex.set(idx())}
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
                        <View
                          style={{
                            ...desktopGlassKbdStyle(),
                            paddingHorizontal: 6,
                            paddingVertical: 2,
                            flexShrink: 0,
                          }}
                        >
                          <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                            {shortcutHint()}
                          </Text>
                        </View>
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
              <View style={{ ...desktopGlassKbdStyle(), paddingHorizontal: 5, paddingVertical: 1 }}>
                <Text style={{ fontSize: 10, color: p().mutedForeground }}>↑↓</Text>
              </View>
              <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                {t('directoryExplorerDialog.footer.navigate')}
              </Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <View style={{ ...desktopGlassKbdStyle(), paddingHorizontal: 5, paddingVertical: 1 }}>
                <Text style={{ fontSize: 10, color: p().mutedForeground }}>↵</Text>
              </View>
              <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                {t('openInApp.actions.open')}
              </Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              <View style={{ ...desktopGlassKbdStyle(), paddingHorizontal: 5, paddingVertical: 1 }}>
                <Text style={{ fontSize: 10, color: p().mutedForeground }}>Esc</Text>
              </View>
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
  const modPrefix = isMac ? '⌘' : 'Ctrl+';
  const leaderKey = isMac ? '⌃X' : 'Ctrl+X';

  type ShortcutHelpRow = {
    label: string;
    chips: readonly string[];
    joiner?: string;
  };

  const sections = (): Array<{ title: string; rows: readonly ShortcutHelpRow[] }> => [
    {
      title: t('helpDialog.section.navigationCommands'),
      rows: [
        { label: t('helpDialog.item.openCommandPalette'), chips: [keymap.label('mod+p')] },
        { label: t('helpDialog.item.showKeyboardShortcuts'), chips: [keymap.label('mod+.')] },
        { label: t('helpDialog.item.toggleSessionSidebar'), chips: [keymap.label('mod+b')] },
        { label: t('helpDialog.item.toggleSidebarView'), chips: [keymap.label('mod+e')] },
        { label: t('helpDialog.item.cycleAgent'), chips: ['Tab'] },
        { label: t('helpDialog.item.openModelSelector'), chips: [keymap.label('mod+shift+m')] },
        { label: t('helpDialog.item.cycleThinkingVariant'), chips: [keymap.label('mod+shift+t')] },
      ],
    },
    {
      title: t('helpDialog.section.sessionManagement'),
      rows: [
        { label: t('helpDialog.item.createNewSession'), chips: [keymap.label('mod+n')] },
        { label: t('helpDialog.item.switchSession'), chips: [`${modPrefix}1–9`] },
        {
          label: t('helpDialog.item.previousSession'),
          chips: [keymap.label('mod+shift+['), keymap.label('mod+alt+up')],
          joiner: t('helpDialog.keyCombiner.or'),
        },
        {
          label: t('helpDialog.item.nextSession'),
          chips: [keymap.label('mod+shift+]'), keymap.label('mod+alt+down')],
          joiner: t('helpDialog.keyCombiner.or'),
        },
      ],
    },
    {
      title: t('helpDialog.section.leaderChords'),
      rows: [
        { label: t('helpDialog.item.leaderOpenModel'), chips: [leaderKey, 'M'], joiner: '+' },
        { label: t('helpDialog.item.leaderOpenAgent'), chips: [leaderKey, 'A'], joiner: '+' },
        { label: t('helpDialog.item.leaderNewSession'), chips: [leaderKey, 'N'], joiner: '+' },
        { label: t('helpDialog.item.leaderCompact'), chips: [leaderKey, 'C'], joiner: '+' },
        {
          label: `${t('chat.leaderKey.action.project')} / ${t('chat.leaderKey.action.branch')} (${t('sessions.sidebar.header.actions.newSession')})`,
          chips: [leaderKey, 'P / B'],
          joiner: '+',
        },
      ],
    },
    {
      title: t('helpDialog.section.panels'),
      rows: [
        { label: t('helpDialog.item.toggleRightSidebar'), chips: [keymap.label('mod+\\')] },
        { label: t('helpDialog.item.openRightSidebarFilesTab'), chips: [keymap.label('mod+shift+f')] },
        { label: t('helpDialog.item.openRightSidebarGitTab'), chips: [keymap.label('mod+shift+g')] },
        { label: t('helpDialog.item.toggleTerminal'), chips: [keymap.label('mod+j')] },
        { label: t('filesView.editor.saveFile'), chips: [keymap.label('mod+s')] },
        { label: t('helpDialog.item.closeContextPanelTab'), chips: [keymap.label('mod+w')] },
      ],
    },
    {
      title: t('helpDialog.section.interface'),
      rows: [
        { label: t('helpDialog.item.cycleTheme'), chips: [keymap.label('mod+/')] },
        { label: t('helpDialog.item.openUsage'), chips: [keymap.label('mod+shift+c')] },
        { label: t('helpDialog.item.toggleServicesMenu'), chips: [keymap.label('mod+shift+s')] },
        { label: t('helpDialog.item.openSettings'), chips: [keymap.label('mod+,')] },
      ],
    },
  ];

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
          ...desktopGlassModalStyle(20),
          width: 540,
          maxWidth: '90%',
          maxHeight: 620,
          padding: 20,
          gap: 14,
        }}
      >
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingBottom: 12,
            borderBottomWidth: 0.5,
            borderBottomColor: desktopGlassDividerColor(),
          }}
        >
          <Text style={{ fontSize: 15, fontWeight: '600', color: p().foreground }}>
            {t('helpDialog.title')}
          </Text>
          <Button
            testID="desktop-shortcuts-close"
            accessibilityLabel={t('gitView.common.close')}
            style={{
              width: 26,
              height: 26,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
            onPress={() => desktopState.shortcutsHelpOpen.set(false)}
          >
            <Icon name="close" size={15} color={p().mutedForeground} />
          </Button>
        </View>
        <Scroll style={{ maxHeight: 520 }}>
          <View style={{ gap: 14 }}>
            {sections().map(section => (
              <View style={{ gap: 6 }}>
                <Text style={{ fontSize: 11, fontWeight: '600', color: p().mutedForeground }}>
                  {section.title}
                </Text>
                {section.rows.map(row => (
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 12,
                      paddingVertical: 4,
                    }}
                  >
                    <Text style={{ flex: 1, minWidth: 0, fontSize: 13, color: p().foreground }}>
                      {row.label}
                    </Text>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                      {row.chips.map((chip, idx) => (
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                          {idx > 0 && row.joiner ? (
                            <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                              {row.joiner}
                            </Text>
                          ) : null}
                          <View
                            style={{
                              ...desktopGlassKbdStyle(),
                              paddingHorizontal: 8,
                              paddingVertical: 3,
                            }}
                          >
                            <Text style={{ fontSize: 11, color: p().mutedForeground }}>{chip}</Text>
                          </View>
                        </View>
                      ))}
                    </View>
                  </View>
                ))}
              </View>
            ))}
          </View>
        </Scroll>
      </View>
    </DesktopModalOverlay>
  );
}

export function DesktopAddProjectDialog() {
  const p = () => desktopPalette();
  const dirPath = signal('');
  const label = signal('');
  const busy = signal(false);
  const error = signal('');

  effect(() => {
    if (desktopState.addProjectDialogOpen()) {
      untracked(() => {
        dirPath.set('');
        label.set('');
        error.set('');
      });
    }
  });

  async function submit() {
    const trimmed = dirPath().trim();
    if (!trimmed || busy()) return;
    busy.set(true);
    error.set('');
    try {
      const req = captureHostRequest();
      await req('/api/projects', 'POST', {
        path: trimmed,
        ...(label().trim() ? { label: label().trim() } : {}),
      });
      await refresh();
      desktopState.addProjectDialogOpen.set(false);
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  }

  return (
    <DesktopModalOverlay
      testID="desktop-add-project-dialog"
      open={() => desktopState.addProjectDialogOpen()}
      onClose={() => desktopState.addProjectDialogOpen.set(false)}
      zIndex={85}
      padding={24}
    >
      <View
        style={{
          ...desktopGlassModalStyle(20),
          width: 460,
          maxWidth: '90%',
          padding: 20,
          gap: 14,
        }}
      >
        <Text style={{ fontSize: 15, fontWeight: '600', color: p().foreground }}>
          {t('sessions.sidebar.header.actions.addProject')}
        </Text>
        <View style={{ gap: 8 }}>
          <Input
            autoFocus
            value={dirPath()}
            onChange={e => dirPath.set(e.value)}
            onSubmit={() => { void submit(); }}
            placeholder={t('directoryExplorerDialog.pathInput.placeholder')}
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
            value={label()}
            onChange={e => label.set(e.value)}
            onSubmit={() => { void submit(); }}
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
        <If when={!!error()}>
          <Text style={{ fontSize: 12, color: p().error }}>{error()}</Text>
        </If>
        <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 8 }}>
          <Button
            style={{
              height: 34,
              paddingHorizontal: 14,
              borderRadius: 8,
              backgroundColor: 'transparent',
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
            onPress={() => desktopState.addProjectDialogOpen.set(false)}
          >
            <Text style={{ fontSize: 13, color: p().mutedForeground }}>
              {t('desktopHostSwitcher.actions.cancel')}
            </Text>
          </Button>
          <Button
            disabled={busy() || !dirPath().trim()}
            style={{
              height: 34,
              paddingHorizontal: 14,
              borderRadius: 8,
              backgroundColor: p().buttonSolid,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: busy() || !dirPath().trim() ? 0.45 : 1,
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: p().buttonSolidHover }}
            activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
            onPress={() => { void submit(); }}
          >
            <Text style={{ fontSize: 13, fontWeight: '500', color: p().foreground }}>
              {busy() ? t('directoryExplorerDialog.actions.adding') : t('desktopHostSwitcher.actions.add')}
            </Text>
          </Button>
        </View>
      </View>
    </DesktopModalOverlay>
  );
}

export function DesktopConnectionSurface(props: { modal?: boolean; open?: () => boolean; embedded?: boolean; onClose?: () => void }) {
  const p = () => desktopPalette();
  const mode = signal<'direct' | 'pairing'>('direct');
  const url = signal('http://127.0.0.1:3456');
  const password = signal('');
  const label = signal('');
  const pairingLink = signal('');
  const busy = signal(false);
  const error = signal('');
  const discovered = signal<Array<{ label: string; url: string; version?: string }>>([]);

  effect(() => {
    untracked(() => {
      void native<{ hosts?: Array<{ label: string; url: string; version?: string }> }>(
        'desktop.discoverLocalHost',
      )
        .then(res => {
          if (Array.isArray(res?.hosts)) discovered.set(res.hosts);
        })
        .catch(() => {});
    });
  });

  async function submitConnect(overrideUrl?: string, overrideLabel?: string) {
    if (busy()) return;
    busy.set(true);
    error.set('');
    try {
      if (mode() === 'pairing' && !overrideUrl) {
        const link = pairingLink().trim();
        if (!link) throw new Error(t('mobile.connect.link.placeholder'));
        await native('connection.connect', { pairingLink: link, label: label().trim() });
      } else {
        const targetUrl = (overrideUrl ?? url()).trim();
        if (!targetUrl) throw new Error(t('mobile.connect.error.urlRequired'));
        await native('connection.connect', {
          url: targetUrl,
          password: password().trim() || undefined,
          label: (overrideLabel ?? label()).trim(),
        });
      }
      await loadConnections({ forceReconnect: true });
      void refresh();
      props.onClose?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (overrideUrl && (msg.includes('auth_required') || msg.includes('401'))) {
        mode.set('direct');
        url.set(overrideUrl);
        if (overrideLabel) label.set(overrideLabel);
        error.set(t('mobile.connect.error.authRequired'));
      } else {
        error.set(msg);
      }
    } finally {
      busy.set(false);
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
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
            onPress={() => props.onClose?.()}
          >
            <Icon name="close" size={16} color={p().mutedForeground} />
          </Button>
        </If>
      </View>

      <If when={discovered().length > 0}>
        <View style={{ gap: 6 }}>
          <Text style={{ fontSize: 11, fontWeight: '600', color: p().mutedForeground }}>
            {t('settings.remoteInstances.pairing.local')}
          </Text>
          <Each of={discovered()} key={h => h.url}>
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
                    void switchConnection(c().id).catch(err => {
                      error.set(err instanceof Error ? err.message : String(err));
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

      <View
        style={{
          flexDirection: 'row',
          backgroundColor: desktopGlassInsetFill(),
          borderRadius: 10,
          padding: 3,
          gap: 3,
        }}
      >
        {(
          [
            ['direct', t('onboarding.remoteConnection.field.serverAddress')],
            ['pairing', t('mobile.connect.link.label')],
          ] as const
        ).map(([id, textLabel]) => (
          <Button
            style={{
              flex: 1,
              height: 28,
              borderRadius: 7,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: mode() === id ? desktopGlassActiveFill() : 'transparent',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: mode() === id ? desktopGlassActiveFill() : desktopGlassHoverFill() }}
            onPress={() => mode.set(id)}
          >
            <Text style={{ fontSize: 12, fontWeight: mode() === id ? '500' : '400', color: p().foreground }}>
              {textLabel}
            </Text>
          </Button>
        ))}
      </View>

      <If when={mode() === 'direct'}>
        <View style={{ gap: 8 }}>
          <Input
            testID="desktop-connect-url-input"
            value={url()}
            onChange={e => url.set(e.value)}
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
            value={password()}
            onChange={e => password.set(e.value)}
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
            value={label()}
            onChange={e => label.set(e.value)}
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

      <If when={mode() === 'pairing'}>
        <Input
          testID="desktop-connect-pairing-input"
          multiline
          value={pairingLink()}
          onChange={e => pairingLink.set(e.value)}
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

      <If when={!!error()}>
        <Text style={{ fontSize: 12, color: p().error }}>{error()}</Text>
      </If>

      <Button
        testID="desktop-connect-submit"
        disabled={busy()}
        style={{
          height: 38,
          borderRadius: 10,
          backgroundColor: p().foreground,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          opacity: busy() ? 0.65 : 1,
          ...DESKTOP_BTN_TRANSITION,
        }}
        hoverStyle={{ opacity: 0.9 }}
        activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
        onPress={() => { void submitConnect(); }}
      >
        <If when={busy()}>
          <DesktopSpinner size={14} color={p().background} />
        </If>
        <Text style={{ fontSize: 13, fontWeight: '500', color: p().background }}>
          {busy() ? t('mobile.connect.connecting') : t('mobile.connect.connectButton')}
        </Text>
      </Button>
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
