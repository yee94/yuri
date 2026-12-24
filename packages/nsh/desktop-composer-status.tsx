import { cleanup, computed, effect, List, signal, Text, untracked, View, windowSize, type JSX } from 'nsh';
import { Button, Popover } from 'nsh/base';
import { NativeChangesSheet } from './chat-changes';
import type { ChangesGenerationContext } from './chat-changes-generation';
import type { NativeDiffLayoutPreference } from './chat-changes-layout';
import type { ChangesSource } from './chat-changes-model';
import { workspaceChangesDirectories } from './chat-changes-owner';
import { expandDiscoveredSubRepositories } from './desktop-git-workspace';
import { createNativeChatStatusPopovers, NativeTaskList, NativeTaskProgress } from './chat-tasks';
import { summarizeTasks, type NativeTask } from './chat-tasks-model';
import { createDesktopComposerChanges, type DesktopWorkspaceGitStatus } from './desktop-composer-status-model';
import { bindDesktopEscapeBlocker } from './desktop-abort-escape';
import { DESKTOP_BTN_TRANSITION, DESKTOP_SOLID_ACTIVE_STYLE, desktopFloatingPillHoverStyle } from './desktop-motion';
import { useDesktopWindowState, useDesktopWindowActions } from './desktop-state';
import { DESKTOP_GLASS_POPOVER_FADE_CLASS, DESKTOP_GLASS_POPOVER_TRANSITION, desktopColorWithAlpha, desktopGlassDividerColor, desktopGlassHoverFill, desktopGlassPillStyle, desktopGlassPopoverStyle, desktopPalette } from './desktop-theme';
import { NativeFileTypeIcon } from './file-type-icon';
import { Icon } from './Icon';
import { t } from './i18n';
import { createKeySet, createStore } from './kit';
import type { ChatTarget } from './model';
import { epoch } from './state';
import { NativeShimmerText } from './text-motion';

const REPO_HEADER_HEIGHT = 26;
const REPO_GROUP_GAP = 4;
const FILE_ROW_HEIGHT = 28;
const FILE_LIST_MAX_HEIGHT = 320;
const STATUS_ROW_PADDING_HORIZONTAL = 8;
const STATUS_ROW_TRAY_PADDING_HORIZONTAL = 20;

type Props = {
  target: ChatTarget;
  workspaceDirectories: readonly string[];
  active: boolean;
  todos: readonly NativeTask[];
  liveWorking: boolean;
  /** The one owner of both composer popovers. */
  popovers: ReturnType<typeof createNativeChatStatusPopovers>;
  /** Whether the docked queue/goal tray is shown directly below this row. */
  trayOpen?: boolean;
  /** A mini chat window has no workbench, so diffs stay in the Changes sheet. */
  miniChat?: boolean;
  generationContext?: ChangesGenerationContext;
  diffLayoutPreference?: NativeDiffLayoutPreference | null;
  onOpenPreview?: (path: string, line?: number, directory?: string) => void;
  /** Optional sink publishing this scope's live multi-repo Git summary for sibling views (e.g. DesktopWorkStatusPanel). */
  onWorkspaceGitStatus?: (
    source: { read: () => DesktopWorkspaceGitStatus } | null,
    previous?: { read: () => DesktopWorkspaceGitStatus },
  ) => void;
};

/** Desktop counterpart of Web `StatusRow`: pending changes on the left, tasks on the right. */
export function DesktopComposerStatus(props: Props) {
  const baseScope = computed(() => {
    const directories = workspaceChangesDirectories(props.target.directory, props.workspaceDirectories);
    return {
      key: JSON.stringify([epoch(), props.target.directory, directories]),
      directory: props.target.directory,
      directories,
    };
  });
  const discovered = signal<{ key: string; map: ReadonlyMap<string, readonly string[]> }>({
    key: '',
    map: new Map(),
  });
  const scope = computed(() => {
    const base = baseScope();
    const cur = discovered();
    const directories =
      cur.key === base.key && cur.map.size > 0
        ? expandDiscoveredSubRepositories(base.directories, cur.map)
        : base.directories;
    return { directory: base.directory, directories };
  });
  const onSubRepositories = (dir: string, subs: readonly string[]) => {
    if (!subs.length) return;
    const base = untracked(baseScope);
    if (!base.directories.includes(dir)) return;
    const prev = untracked(discovered);
    const prevMap = prev.key === base.key ? prev.map : new Map<string, readonly string[]>();
    const existing = prevMap.get(dir);
    if (existing && existing.length === subs.length && existing.every((v, i) => v === subs[i])) return;
    const nextMap = new Map(prevMap);
    nextMap.set(dir, [...subs]);
    discovered.set({ key: base.key, map: nextMap });
  };
  return (
    <Each of={[scope()]} key={s => JSON.stringify([epoch(), s.directory, s.directories])}>
      {s => (
        <DesktopComposerStatusScope
          options={props}
          directory={s().directory}
          directories={s().directories}
          onSubRepositories={onSubRepositories}
        />
      )}
    </Each>
  );
}

function pillStyle() {
  return {
    ...desktopGlassPillStyle(999),
    height: 26,
    minWidth: 0,
    paddingHorizontal: 10,
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: 6,
    ...DESKTOP_BTN_TRANSITION,
  };
}

function StatusPopover(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  align: 'start' | 'end';
  width: number;
  trigger: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <Popover
      open={props.open}
      placement="top"
      align={props.align}
      offset={6}
      margin={12}
      closeOnEscape
      closeOnPressOutside
      onOpenChange={e => props.onOpenChange(e.open)}
      popupStyle={{
        ...desktopGlassPopoverStyle(14),
        width: props.width,
        maxWidth: '90%',
        overflow: 'hidden',
        flexDirection: 'column',
        ...DESKTOP_GLASS_POPOVER_TRANSITION,
      }}
      popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
      popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
      trigger={props.trigger}
    >
      <If when={props.open}>{props.children}</If>
    </Popover>
  );
}

function ChangeStats(props: { insertions: number; deletions: number }) {
  return (
    <>
      <If when={props.insertions > 0}>
        <Text style={{ flexShrink: 0, fontSize: 11, fontFamily: 'monospace', color: desktopPalette().success }}>{`+${props.insertions}`}</Text>
      </If>
      <If when={props.deletions > 0}>
        <Text style={{ flexShrink: 0, fontSize: 11, fontFamily: 'monospace', color: desktopPalette().error }}>{`−${props.deletions}`}</Text>
      </If>
    </>
  );
}

function DesktopComposerStatusScope(context: {
  options: Props;
  directory: string;
  directories: readonly string[];
  onSubRepositories?: (directory: string, subRepositories: readonly string[]) => void;
}) {
  const { desktopOpenFileDiff, desktopOpenRightSidebar, desktopState } = useDesktopWindowActions();
  const props = context.options;
  const p = () => desktopPalette();
  const popovers = props.popovers;
  const [ui, setUi] = createStore({ sheet: null as Extract<ChangesSource, { kind: 'workspace' }> | null });
  const changesOpen = () => popovers.opened() === 'changes' && props.active;
  const tasksOpen = () => popovers.opened() === 'tasks' && props.active;
  const changes = createDesktopComposerChanges({
    directory: context.directory,
    workspaceDirectories: context.directories,
    remote: props.target.remote,
    current: () => props.active,
    expanded: changesOpen,
    busy: () => props.liveWorking,
    writeRevision: () => desktopState.gitStatusRevision(),
    revalidateRevision: () => desktopState.gitRevalidateRevision(),
  });
  if (context.onSubRepositories) {
    effect(() => {
      for (const [dir, owner] of changes.workspace.owners) {
        const subs = owner.state().subRepositories;
        if (subs.length > 0) untracked(() => context.onSubRepositories?.(dir, subs));
      }
    });
  }
  if (props.onWorkspaceGitStatus) {
    const publish = props.onWorkspaceGitStatus;
    const handle = { read: changes.workStatusGit };
    publish(handle);
    cleanup(() => { publish(null, handle); });
  }
  const tasks = computed(() => summarizeTasks(props.todos, props.liveWorking));
  const activeTask = () => tasks().visible[tasks().activeIndex]?.content ?? '';
  const collapsedRepos = createKeySet<string>();
  const fileCount = () => {
    const count = changes.summary().count;
    return t(count === 1 ? 'chat.pendingChanges.fileCountSingle' : 'chat.pendingChanges.fileCountPlural', { count });
  };
  type ComposerChangesListRow =
    | { kind: 'repo'; key: string; first: boolean; group: ReturnType<typeof changes.groups>[number] }
    | { kind: 'file'; key: string; grouped: boolean; file: ReturnType<typeof changes.files>[number] };
  const listRows = computed((): ComposerChangesListRow[] => {
    if (!changes.labels) {
      return changes.files().map(file => ({ kind: 'file', key: file.key, grouped: false, file }));
    }
    const rows: ComposerChangesListRow[] = [];
    const groups = changes.groups();
    for (let index = 0; index < groups.length; index++) {
      const group = groups[index]!;
      rows.push({ kind: 'repo', key: `repo:${group.directory}`, first: index === 0, group });
      if (!collapsedRepos.has(group.directory)) {
        for (const file of group.files) {
          rows.push({ kind: 'file', key: file.key, grouped: true, file });
        }
      }
    }
    return rows;
  });
  const listRowKeys = computed(() => listRows().map(row => row.key));
  const listRowsByKey = computed(() => new Map(listRows().map(row => [row.key, row])));
  const listHeight = computed(() => {
    let total = 0;
    for (const row of listRows()) {
      total += row.kind === 'repo' ? REPO_HEADER_HEIGHT + (row.first ? 0 : REPO_GROUP_GAP) : FILE_ROW_HEIGHT;
    }
    return Math.min(FILE_LIST_MAX_HEIGHT, total);
  });
  const filesByKey = computed(() => new Map(changes.files().map(file => [file.key, file])));
  const maximumTasksHeight = computed(() => Math.min(352, windowSize().height * 0.5));

  // A surface that lost its content must not reopen by itself when content returns.
  effect(() => { if (changes.summary().count === 0) untracked(() => popovers.changes(false)); });
  effect(() => { if (!tasks().show) untracked(() => popovers.tasks(false)); });
  effect(() => { if (!props.active) untracked(() => setUi('sheet', null)); });
  const currentWinState = useDesktopWindowState();
  bindDesktopEscapeBlocker(() => currentWinState.windowId, () => ui.sheet() !== null);

  // The sheet reuses these owners, so it opens on a status that can already authorize writes.
  const openSheet = (directory: string) => setUi('sheet', {
    kind: 'workspace',
    directory,
    workspaceDirectories: changes.directories,
    ...(props.target.remote ? { remote: props.target.remote } : {}),
  });
  const openFile = (key: string) => {
    const file = filesByKey().get(key);
    if (!file || !props.active) return;
    popovers.close();
    if (!props.miniChat) {
      desktopOpenFileDiff(file.directory, file.path, file.staged, props.target.remote);
      return;
    }
    openSheet(file.directory);
    void changes.workspace.owners.get(file.directory)?.reader.select(file.path, file.staged);
  };
  // The Git sidebar follows the active local directory; other scopes commit through the Changes sheet.
  const openCommit = () => {
    if (!props.active) return;
    popovers.close();
    if (props.miniChat || props.target.remote || changes.directories.length > 1) {
      openSheet(context.directory);
      return;
    }
    desktopOpenRightSidebar('git', { toggle: false });
  };

  return (
    <>
      <If when={changes.summary().count > 0 || tasks().show}>
        <View
          testID="desktop-composer-status-row"
          style={{
            width: '100%',
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            paddingHorizontal: props.trayOpen ? STATUS_ROW_TRAY_PADDING_HORIZONTAL : STATUS_ROW_PADDING_HORIZONTAL,
            paddingBottom: 6,
            pointerEvents: 'box-none',
          }}
        >
          <View style={{ minWidth: 0, flexShrink: 1, flexDirection: 'row' }}>
            <If when={changes.summary().count > 0}>
              <StatusPopover
                open={changesOpen()}
                align="start"
                width={420}
                onOpenChange={open => {
                  if (!open) { popovers.changes(false); return; }
                  if (!props.active) return;
                  popovers.changes(true);
                  changes.refresh();
                }}
                trigger={
                  <View
                    testID="desktop-composer-changes"
                    role="button"
                    accessibilityLabel={`${fileCount()} ${t('chat.pendingChanges.changedInWorkspace')}`}
                    accessibilityState={{ expanded: changesOpen() }}
                    style={pillStyle()}
                    hoverStyle={desktopFloatingPillHoverStyle()}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  >
                    <Icon name="file-edit" size={13} color={p().mutedForeground} />
                    <Text style={{ flexShrink: 0, fontSize: 12, color: p().foreground }}>{fileCount()}</Text>
                    <ChangeStats insertions={changes.summary().insertions} deletions={changes.summary().deletions} />
                    <Icon name={changesOpen() ? 'arrow-up-s' : 'arrow-down-s'} size={13} color={p().mutedForeground} />
                  </View>
                }
              >
                <View testID="desktop-composer-changes-popover" style={{ flexDirection: 'column', padding: 6, gap: 4 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingLeft: 8, paddingBottom: 4, borderBottomWidth: 0.5, borderBottomColor: desktopGlassDividerColor() }}>
                    <Text style={{ flexShrink: 1, minWidth: 0, fontSize: 12, fontWeight: '600', color: p().foreground, numberOfLines: 1 }}>{fileCount()}</Text>
                    <ChangeStats insertions={changes.summary().insertions} deletions={changes.summary().deletions} />
                    <View style={{ flex: 1 }} />
                    <Button
                      testID="desktop-composer-changes-commit"
                      accessibilityLabel={t('chat.workStatus.action.openGit')}
                      style={{ height: 24, paddingHorizontal: 8, borderRadius: 6, flexDirection: 'row', alignItems: 'center', gap: 4, ...DESKTOP_BTN_TRANSITION }}
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      onPress={openCommit}
                    >
                      <Icon name="git-commit" size={13} color={p().mutedForeground} />
                      <Text style={{ fontSize: 12, color: p().foreground }}>{t('gitView.commit.commit')}</Text>
                    </Button>
                  </View>
                  <If when={changes.failed().length > 0}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 8 }}>
                      <Text role="alert" style={{ flex: 1, minWidth: 0, fontSize: 11, color: p().mutedForeground, numberOfLines: 2 }}>
                        {changes.labels
                          ? `${changes.failed().map(directory => changes.labels?.get(directory) ?? directory).join(', ')}: ${t('gitView.toast.refreshRepositoryFailed')}`
                          : t('gitView.toast.refreshRepositoryFailed')}
                      </Text>
                      <Button
                        testID="desktop-composer-changes-retry"
                        style={{ height: 22, paddingHorizontal: 8, borderRadius: 5, justifyContent: 'center', ...DESKTOP_BTN_TRANSITION }}
                        hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                        onPress={changes.retry}
                      >
                        <Text style={{ fontSize: 11, color: p().foreground }}>{t('chat.questionDelegate.retry')}</Text>
                      </Button>
                    </View>
                  </If>
                  <List
                    testID="desktop-composer-changes-list"
                    each={listRowKeys()}
                    keyExtractor={key => key}
                    style={{ height: listHeight() }}
                  >
                    {key => {
                      const row = () => listRowsByKey().get(key());
                      const repoRow = () => { const current = row(); return current?.kind === 'repo' ? current : null; };
                      const fileRow = () => { const current = row(); return current?.kind === 'file' ? current : null; };
                      return (
                        <View>
                          <If when={!!repoRow()}>
                            <View style={{ marginTop: repoRow()?.first ? 0 : REPO_GROUP_GAP }}>
                              <Button
                                testID={`desktop-composer-repo-header-${repoRow()?.group.directory ?? ''}`}
                                accessibilityLabel={t(
                                  collapsedRepos.has(repoRow()?.group.directory ?? '')
                                    ? 'gitView.changes.expandDirectoryAria'
                                    : 'gitView.changes.collapseDirectoryAria',
                                  { path: repoRow()?.group.label ?? '' },
                                )}
                                accessibilityState={{ expanded: !collapsedRepos.has(repoRow()?.group.directory ?? '') }}
                                style={{
                                  height: REPO_HEADER_HEIGHT,
                                  width: '100%',
                                  paddingHorizontal: 6,
                                  borderRadius: 6,
                                  flexDirection: 'row',
                                  alignItems: 'center',
                                  gap: 5,
                                  backgroundColor: desktopColorWithAlpha(p().foreground, p().dark ? 0.045 : 0.03),
                                  ...DESKTOP_BTN_TRANSITION,
                                }}
                                hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                                onPress={() => {
                                  const dir = repoRow()?.group.directory;
                                  if (dir) collapsedRepos.toggle(dir);
                                }}
                              >
                                <Icon
                                  name={collapsedRepos.has(repoRow()?.group.directory ?? '') ? 'arrow-right-s' : 'arrow-down-s'}
                                  size={12}
                                  color={p().mutedForeground}
                                />
                                <Icon name="git-repository" size={12} color={p().mutedForeground} />
                                <Text style={{ flexShrink: 1, minWidth: 0, fontSize: 11.5, fontWeight: '600', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}>
                                  {repoRow()?.group.label ?? ''}
                                </Text>
                                <If when={!!repoRow()?.group.branch}>
                                  <Text style={{ flexShrink: 2, minWidth: 0, fontSize: 11, color: desktopColorWithAlpha(p().mutedForeground, 0.8), numberOfLines: 1, textOverflow: 'ellipsis' }}>
                                    {repoRow()?.group.branch ?? ''}
                                  </Text>
                                </If>
                                <View style={{ flex: 1, minWidth: 4 }} />
                                <Text style={{ flexShrink: 0, fontSize: 11, fontFamily: 'monospace', color: p().mutedForeground, fontVariant: ['tabular-nums'] }}>
                                  {repoRow()?.group.count ?? 0}
                                </Text>
                                <ChangeStats insertions={repoRow()?.group.insertions ?? 0} deletions={repoRow()?.group.deletions ?? 0} />
                              </Button>
                            </View>
                          </If>
                          <If when={!!fileRow()}>
                            <Button
                              testID={`desktop-composer-change-${fileRow()?.file.displayPath ?? ''}`}
                              style={{
                                height: FILE_ROW_HEIGHT,
                                width: '100%',
                                paddingLeft: fileRow()?.grouped ? 18 : 8,
                                paddingRight: 8,
                                borderRadius: 6,
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 8,
                                ...DESKTOP_BTN_TRANSITION,
                              }}
                              hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                              onPress={() => openFile(key())}
                            >
                              <NativeFileTypeIcon path={fileRow()?.file.path ?? ''} size={14} />
                              <Text style={{ flex: 1, minWidth: 0, fontSize: 12, color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis-middle' }}>
                                {fileRow()?.grouped ? (fileRow()?.file.path ?? '') : (fileRow()?.file.displayPath ?? '')}
                              </Text>
                              <ChangeStats insertions={fileRow()?.file.insertions ?? 0} deletions={fileRow()?.file.deletions ?? 0} />
                            </Button>
                          </If>
                        </View>
                      );
                    }}
                  </List>
                </View>
              </StatusPopover>
            </If>
          </View>
          <View style={{ minWidth: 0, flexShrink: 1, maxWidth: '60%', flexDirection: 'row', justifyContent: 'flex-end' }}>
            <If when={tasks().show}>
              <StatusPopover
                open={tasksOpen()}
                align="end"
                width={360}
                onOpenChange={open => { if (!open || props.active) popovers.tasks(open); }}
                trigger={
                  <View
                    testID="desktop-composer-tasks"
                    role="button"
                    accessibilityLabel={t('chat.statusRow.summary.activeLeft', { active: tasks().active, left: tasks().left })}
                    accessibilityState={{ expanded: tasksOpen() }}
                    style={pillStyle()}
                    hoverStyle={desktopFloatingPillHoverStyle()}
                    activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                  >
                    <NativeTaskProgress completed={tasks().completed} total={tasks().total} spinning={tasks().spinning} active={props.active} size={14} color={p().foreground} />
                    <NativeShimmerText
                      active={tasks().spinning && props.active}
                      text={activeTask() || t('chat.statusRow.tasksTitle')}
                      shimmerBaseColor={p().mutedForeground}
                      highlightColor={p().foreground}
                      style={{ flexShrink: 1, minWidth: 0, maxWidth: 240, fontSize: 12, color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis' }}
                    />
                    <Text style={{ flexShrink: 0, fontSize: 11, color: p().mutedForeground }}>{`${tasks().completed}/${tasks().total}`}</Text>
                    <Icon name={tasksOpen() ? 'arrow-up-s' : 'arrow-down-s'} size={13} color={p().mutedForeground} />
                  </View>
                }
              >
                <View testID="desktop-composer-tasks-popover" style={{ flexDirection: 'column', padding: 8, gap: 6 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 6 }}>
                    <NativeTaskProgress completed={tasks().completed} total={tasks().total} spinning={tasks().spinning} active={props.active} size={14} color={p().foreground} />
                    <Text style={{ flex: 1, minWidth: 0, fontSize: 12, fontWeight: '600', color: p().foreground }}>{t('chat.workStatus.todos.title')}</Text>
                    <Text style={{ fontSize: 11, color: p().mutedForeground }}>{`${tasks().completed}/${tasks().total}`}</Text>
                  </View>
                  <NativeTaskList summary={tasks()} maximumHeight={maximumTasksHeight()} />
                </View>
              </StatusPopover>
            </If>
          </View>
        </View>
      </If>
      <If when={ui.sheet() !== null}>
        <NativeChangesSheet
          source={ui.sheet()!}
          workspace={changes.workspace}
          open
          active={props.active}
          generationContext={props.generationContext}
          diffLayoutPreference={props.diffLayoutPreference}
          onClose={() => setUi('sheet', null)}
          onOpenPreview={props.onOpenPreview}
        />
      </If>
    </>
  );
}
