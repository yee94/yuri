import {
  cleanup,
  Clipboard,
  computed,
  effect,
  keymap,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  windowSize,
} from 'nsh';
import { Button } from 'nsh/base';
import { mergeWorkStatusSubagents } from '../ui/src/components/chat/work-status/workStatusSubagents';
import { normalizeDirectoryKey } from '../ui/src/lib/pathNormalization';
import { messageWork } from './chat-background-work';
import { NativeAgentAvatar } from './chat-identity';
import { createTasksProjection, summarizeTasks } from './chat-tasks-model';
import { DESKTOP_BTN_TRANSITION } from './desktop-motion';
import {
  desktopOpenRightSidebar,
  desktopOpenSession,
  desktopState,
  desktopToggleBottomTerminal,
  desktopWorkStatusFits,
} from './desktop-state';
import {
  desktopGlassHoverFill,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';
import { Icon } from './Icon';
import { t } from './i18n';
import { nameOf, record, text, unwrap, type ChatTarget, type Message } from './model';
import { app, captureHostRequest, sessionWork } from './state';

const DESKTOP_WORK_STATUS_INLINE_WIDTH = 196;
const DESKTOP_WORK_STATUS_SCROLLBAR_LANE = 14;

type GitStatusInfo = {
  branch: string | null;
  changed: number;
  additions: number;
  deletions: number;
};

type WorktreeInfo = {
  name: string;
  path: string;
};

type ChildSessionRow = {
  id: string;
  title: string;
  directory: string;
};

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || path;
}

export function DesktopWorkStatusPanel(props: {
  target: ChatTarget;
  messages: () => readonly Message[];
  busy: () => boolean;
}) {
  const p = () => desktopPalette();
  const fits = computed(() => desktopWorkStatusFits(windowSize().width));
  const isOverlay = computed(() => !fits());
  const visible = computed(() =>
    fits() ? desktopState.workStatusPanelEnabled() : desktopState.workStatusOverlayOpen(),
  );

  const gitInfo = signal<GitStatusInfo>({
    branch: null,
    changed: 0,
    additions: 0,
    deletions: 0,
  });
  const worktree = signal<WorktreeInfo | null>(null);
  const children = signal<readonly ChildSessionRow[]>([]);
  const copiedKey = signal<string | null>(null);
  const todosExpanded = signal(true);
  const subagentsExpanded = signal(false);

  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let fetchSeq = 0;
  let alive = true;
  cleanup(() => {
    alive = false;
    fetchSeq++;
    if (copyTimer !== undefined) clearTimeout(copyTimer);
  });

  // Close overlay cleanly when viewport grows into inline mode.
  effect(() => {
    if (fits() && untracked(desktopState.workStatusOverlayOpen)) {
      untracked(() => desktopState.workStatusOverlayOpen.set(false));
    }
  });

  // Escape closes overlay popover (matching Electron WorkStatusPanel).
  effect(() => {
    if (!isOverlay() || !visible()) return;
    const unbind = keymap.bind(
      'escape',
      () => {
        desktopState.workStatusOverlayOpen.set(false);
      },
      { when: 'always', overFocused: true },
    );
    cleanup(unbind);
  });

  // Fetch Git summary, worktree, and child sessions when visible for current session.
  effect(() => {
    const isVisible = visible();
    const dir = props.target.directory;
    const sessionId = props.target.id;
    const connId = app.connection()?.id ?? '';
    if (!isVisible || !dir || !connId) return;
    const seq = ++fetchSeq;
    const req = captureHostRequest();
    const encodedDir = encodeURIComponent(dir);
    const encodedParent = encodeURIComponent(sessionId);

    void Promise.allSettled([
      req(`/api/git/status?directory=${encodedDir}&mode=light`),
      req(`/api/git/worktrees?directory=${encodedDir}`),
      req(`/api/session?directory=${encodedDir}&parentID=${encodedParent}&limit=50`),
    ]).then(([gitRes, wtRes, childRes]) => {
      if (!alive || seq !== fetchSeq) return;
      if (gitRes.status === 'fulfilled') {
        const g = record(gitRes.value);
        if (g.isGitRepository === false) {
          gitInfo.set({ branch: null, changed: 0, additions: 0, deletions: 0 });
        } else {
          const files = Array.isArray(g.files) ? g.files : [];
          const diffStats = record(g.diffStats);
          let additions = 0;
          let deletions = 0;
          for (const stat of Object.values(diffStats)) {
            const s = record(stat);
            additions += typeof s.insertions === 'number' ? s.insertions : 0;
            deletions += typeof s.deletions === 'number' ? s.deletions : 0;
          }
          gitInfo.set({
            branch: text(g.current) || null,
            changed: files.length,
            additions,
            deletions,
          });
        }
      }
      if (wtRes.status === 'fulfilled' && Array.isArray(wtRes.value)) {
        const cwd = normalizeDirectoryKey(dir);
        let match: WorktreeInfo | null = null;
        let bestLen = 0;
        for (const item of wtRes.value) {
          const row = record(item);
          const wtPath = text(row.path);
          const key = normalizeDirectoryKey(wtPath);
          if (
            !key ||
            key.length <= bestLen ||
            (cwd !== key && !cwd.startsWith(key.endsWith('/') ? key : `${key}/`))
          ) {
            continue;
          }
          match = { path: wtPath, name: text(row.name) || nameOf(key) };
          bestLen = key.length;
        }
        worktree.set(match);
      }
      if (childRes.status === 'fulfilled') {
        const rows = unwrap(childRes.value);
        if (Array.isArray(rows)) {
          const parsed: ChildSessionRow[] = [];
          for (const item of rows) {
            const row = record(item);
            const id = text(row.id);
            if (!id || id === sessionId) continue;
            if (row.parentID != null && row.parentID !== sessionId) continue;
            parsed.push({
              id,
              title: text(row.title),
              directory:
                text(record(row.location).directory) || text(row.directory) || dir,
            });
          }
          children.set(parsed);
        }
      }
    });
  });

  const project = computed(() => {
    const dirKey = normalizeDirectoryKey(props.target.directory);
    return (
      app.projects().find(proj => {
        const pKey = normalizeDirectoryKey(proj.path);
        return pKey && (dirKey === pKey || dirKey.startsWith(`${pKey}/`));
      }) ?? null
    );
  });

  const projectLabel = computed(() => {
    const proj = project();
    if (proj?.name?.trim()) return proj.name.trim();
    return props.target.directory ? basename(props.target.directory) : null;
  });

  const secondaryWorktree = computed(() => {
    const wt = worktree();
    if (!wt) return null;
    const rootPath = project()?.path ?? props.target.directory;
    if (normalizeDirectoryKey(wt.path) === normalizeDirectoryKey(rootPath)) return null;
    return wt;
  });

  const projectTodos = createTasksProjection();
  const todos = computed(() => projectTodos(props.messages()) ?? []);
  const todoSummary = computed(() => summarizeTasks(todos(), props.busy()));

  const work = () => (props.target.remote ? undefined : sessionWork());
  const childByID = computed(() => {
    const rows = new Map(children().map(row => [row.id, row]));
    for (const row of work()?.identities.values() ?? []) {
      if (row.parentID === props.target.id) {
        rows.set(row.id, {
          id: row.id,
          title: row.title,
          directory: row.directory,
        });
      }
    }
    return rows;
  });

  const subagents = computed(() => {
    const executing = work()?.executing;
    const tasks = props.messages().flatMap(message => messageWork(message).tasks);
    return mergeWorkStatusSubagents(
      tasks,
      [...childByID().values()].map(row => ({
        ...row,
        busy: executing?.has(row.id) === true,
      })),
      executing,
    );
  });

  const blockingShellIds = computed(() => {
    const ids = new Set<string>();
    for (const message of props.messages()) {
      for (const id of messageWork(message).blockingShells) ids.add(id);
    }
    return ids;
  });

  const backgroundShells = computed(() => {
    const currentWork = work();
    if (!currentWork) return [];
    const blocking = blockingShellIds();
    return currentWork.shells.filter(
      shell => shell.sessionID === props.target.id && !blocking.has(shell.id),
    );
  });

  const shellCommands = signal<Record<string, string>>({});
  effect(() => {
    const isVisible = visible();
    const expanded = subagentsExpanded();
    const shells = backgroundShells();
    if (!isVisible || !expanded || shells.length === 0) return;
    const existing = untracked(shellCommands);
    const missing = shells.filter(s => !s.command && !existing[s.id]);
    if (missing.length === 0) return;
    const req = captureHostRequest();
    for (const shell of missing) {
      void req(
        `/api/shell/${encodeURIComponent(shell.id)}?location%5Bdirectory%5D=${encodeURIComponent(shell.directory)}`,
      )
        .then(res => {
          const cmd = text(record(unwrap(res)).command);
          if (alive && cmd) {
            shellCommands.set({ ...untracked(shellCommands), [shell.id]: cmd });
          }
        })
        .catch(() => {});
    }
  });

  const workingSubagents = computed(() =>
    subagents().filter(item => item.phase === 'working'),
  );
  const doneSubagents = computed(() =>
    subagents().filter(item => item.phase === 'done'),
  );
  const totalBackgroundCount = computed(
    () => subagents().length + backgroundShells().length,
  );
  const totalWorkingCount = computed(
    () => workingSubagents().length + backgroundShells().length,
  );
  const visibleFaces = computed(() =>
    (workingSubagents().length > 0 ? workingSubagents() : subagents()).slice(0, 3),
  );

  const copyValue = (key: string, value: string) => {
    if (!value) return;
    void Clipboard.writeText(value)
      .then(() => {
        copiedKey.set(key);
        if (copyTimer !== undefined) clearTimeout(copyTimer);
        copyTimer = setTimeout(() => {
          copyTimer = undefined;
          if (alive) copiedKey.set(null);
        }, 1500);
      })
      .catch(() => {});
  };

  const rowStyle = () => ({
    height: 30,
    paddingHorizontal: 8,
    borderRadius: 6,
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    gap: 8,
  });

  return (
    <If when={visible()}>
      <>
        <If when={isOverlay()}>
          <View
            testID="desktop-work-status-backdrop"
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              zIndex: 25,
            }}
            onPress={() => desktopState.workStatusOverlayOpen.set(false)}
          />
        </If>

        <View
          testID="desktop-work-status-panel"
          accessibilityLabel={t('chat.workStatus.ariaLabel')}
          style={{
            position: 'absolute',
            top: isOverlay() ? 12 : 8,
            right: DESKTOP_WORK_STATUS_SCROLLBAR_LANE,
            width: isOverlay() ? 264 : DESKTOP_WORK_STATUS_INLINE_WIDTH,
            maxHeight: '85%',
            zIndex: isOverlay() ? 30 : 20,
            ...(isOverlay()
              ? {
                  ...desktopGlassPopoverStyle(12),
                  padding: 8,
                }
              : {
                  backgroundColor: 'transparent',
                }),
          }}
        >
          <Scroll style={{ maxHeight: 520 }}>
            <View style={{ gap: 2 }}>
              <If when={!!projectLabel()}>
                <View style={rowStyle()}>
                  <Icon name="folder" size={14} color={p().mutedForeground} />
                  <Text
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 13,
                      color: p().mutedForeground,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {projectLabel() ?? ''}
                  </Text>
                </View>
              </If>

              <If when={!!gitInfo().branch}>
                <View style={rowStyle()}>
                  <Icon name="git-branch" size={14} color={p().mutedForeground} />
                  <Text
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 13,
                      color: p().mutedForeground,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {gitInfo().branch ?? ''}
                  </Text>
                  <Button
                    accessibilityLabel={t('chat.workStatus.action.copyBranch')}
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: 5,
                      alignItems: 'center',
                      justifyContent: 'center',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: isOverlay() ? desktopGlassHoverFill() : p().hover }}
                    onPress={() => copyValue('branch', gitInfo().branch ?? '')}
                  >
                    <Icon
                      name={copiedKey() === 'branch' ? 'check' : 'file-copy'}
                      size={13}
                      color={copiedKey() === 'branch' ? p().success : p().mutedForeground}
                    />
                  </Button>
                </View>
              </If>

              <If when={!!secondaryWorktree()}>
                <View style={rowStyle()}>
                  <Icon name="node-tree" size={14} color={p().mutedForeground} />
                  <Text
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 13,
                      color: p().mutedForeground,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {secondaryWorktree()?.name ?? ''}
                  </Text>
                  <Button
                    accessibilityLabel={t('agentManager.detail.actions.copyWorktreePath')}
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: 5,
                      alignItems: 'center',
                      justifyContent: 'center',
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: isOverlay() ? desktopGlassHoverFill() : p().hover }}
                    onPress={() => copyValue('worktree', secondaryWorktree()?.path ?? '')}
                  >
                    <Icon
                      name={copiedKey() === 'worktree' ? 'check' : 'file-copy'}
                      size={13}
                      color={copiedKey() === 'worktree' ? p().success : p().mutedForeground}
                    />
                  </Button>
                </View>
              </If>

              <If when={gitInfo().changed > 0}>
                <Button
                  testID="desktop-work-status-changes"
                  accessibilityLabel={t('chat.workStatus.action.openGit')}
                  style={{
                    ...rowStyle(),
                    ...DESKTOP_BTN_TRANSITION,
                  }}
                  hoverStyle={{ backgroundColor: isOverlay() ? desktopGlassHoverFill() : p().hover }}
                  onPress={() => {
                    if (isOverlay()) desktopState.workStatusOverlayOpen.set(false);
                    desktopOpenRightSidebar('git');
                  }}
                >
                  <Icon name="changes" size={14} color={p().mutedForeground} />
                  <Text
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 13,
                      color: p().mutedForeground,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {t('chat.workStatus.compact.changes')}
                  </Text>
                  <If
                    when={gitInfo().additions > 0 || gitInfo().deletions > 0}
                    else={() => (
                      <Text style={{ fontSize: 12, color: p().mutedForeground }}>
                        {String(gitInfo().changed)}
                      </Text>
                    )}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Text style={{ fontSize: 12, color: p().success }}>
                        {`+${gitInfo().additions}`}
                      </Text>
                      <Text style={{ fontSize: 12, color: p().error }}>
                        {`−${gitInfo().deletions}`}
                      </Text>
                    </View>
                  </If>
                </Button>
              </If>

              <If when={todos().length > 0}>
                <View style={{ marginTop: 4, gap: 2 }}>
                  <Button
                    style={{
                      ...rowStyle(),
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: isOverlay() ? desktopGlassHoverFill() : p().hover }}
                    onPress={() => todosExpanded.set(!todosExpanded())}
                  >
                    <Icon
                      name={
                        todoSummary().left === 0
                          ? 'checkbox-circle'
                          : 'list-check-3'
                      }
                      size={14}
                      color={
                        todoSummary().left === 0
                          ? p().success
                          : p().mutedForeground
                      }
                    />
                    <Text
                      style={{
                        flex: 1,
                        fontSize: 13,
                        color: p().mutedForeground,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {`${todoSummary().completed}/${todoSummary().total}`}
                    </Text>
                    <Icon
                      name={todosExpanded() ? 'arrow-down-s' : 'arrow-right-s'}
                      size={14}
                      color={p().mutedForeground}
                    />
                  </Button>
                  <If when={todosExpanded()}>
                    <View style={{ paddingLeft: 8, gap: 3 }}>
                      <Each of={todos()} key={(item, idx) => item.id ?? `${idx}:${item.content}`}>
                        {todo => {
                          const status = () => todo().status;
                          return (
                            <View
                              style={{
                                flexDirection: 'row',
                                alignItems: 'flex-start',
                                gap: 6,
                                paddingVertical: 3,
                                paddingHorizontal: 4,
                              }}
                            >
                              <Icon
                                name={
                                  status() === 'completed'
                                    ? 'check'
                                    : status() === 'in_progress'
                                      ? 'loader-4'
                                      : status() === 'cancelled'
                                        ? 'close'
                                        : 'circle-dashed'
                                }
                                size={12}
                                color={
                                  status() === 'completed'
                                    ? p().success
                                    : status() === 'in_progress'
                                      ? p().warning
                                      : p().mutedForeground
                                }
                              />
                              <Text
                                style={{
                                  flex: 1,
                                  fontSize: 12,
                                  lineHeight: 16,
                                  color:
                                    status() === 'in_progress'
                                      ? p().foreground
                                      : p().mutedForeground,
                                  textDecorationLine:
                                    status() === 'cancelled' ? 'line-through' : 'none',
                                  numberOfLines: 2,
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {todo().content}
                              </Text>
                            </View>
                          );
                        }}
                      </Each>
                    </View>
                  </If>
                </View>
              </If>

              <If when={totalBackgroundCount() > 0}>
                <View style={{ marginTop: 4, gap: 2 }}>
                  <Button
                    testID="desktop-work-status-background-toggle"
                    style={{
                      ...rowStyle(),
                      ...DESKTOP_BTN_TRANSITION,
                    }}
                    hoverStyle={{ backgroundColor: isOverlay() ? desktopGlassHoverFill() : p().hover }}
                    onPress={() => subagentsExpanded.set(!subagentsExpanded())}
                  >
                    <If
                      when={visibleFaces().length > 0}
                      else={() => <Icon name="terminal" size={14} color={p().mutedForeground} />}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                        <Each of={visibleFaces()} key={a => a.key}>
                          {(agent, idx) => (
                            <View style={{ marginLeft: idx() > 0 ? -4 : 0 }}>
                              <NativeAgentAvatar
                                name={agent().seed}
                                size={15}
                              />
                            </View>
                          )}
                        </Each>
                      </View>
                    </If>
                    <Text
                      style={{
                        flex: 1,
                        fontSize: 13,
                        color: p().mutedForeground,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {totalWorkingCount() > 0
                        ? t('chat.workStatus.subagent.workingCount', {
                            count: totalWorkingCount(),
                          })
                        : t('chat.workStatus.subagent.doneCount', {
                            count: doneSubagents().length,
                          })}
                    </Text>
                    <Icon
                      name={subagentsExpanded() ? 'arrow-down-s' : 'arrow-right-s'}
                      size={14}
                      color={p().mutedForeground}
                    />
                  </Button>
                  <If when={subagentsExpanded()}>
                    <View style={{ paddingLeft: 6, gap: 2 }}>
                      <Each of={backgroundShells()} key={s => `shell:${s.id}`}>
                        {shell => (
                          <Button
                            testID={`desktop-work-status-shell-${shell().id}`}
                            style={{
                              height: 28,
                              paddingHorizontal: 6,
                              borderRadius: 6,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 6,
                              ...DESKTOP_BTN_TRANSITION,
                            }}
                            hoverStyle={{ backgroundColor: isOverlay() ? desktopGlassHoverFill() : p().hover }}
                            onPress={() => {
                              if (isOverlay()) desktopState.workStatusOverlayOpen.set(false);
                              if (!desktopState.bottomTerminalOpen()) {
                                desktopToggleBottomTerminal();
                              }
                            }}
                          >
                            <Icon name="terminal" size={13} color={p().foreground} />
                            <Text
                              style={{
                                flex: 1,
                                fontSize: 12,
                                fontFamily: 'monospace',
                                color: p().foreground,
                                numberOfLines: 1,
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {shell().command || shellCommands()[shell().id] || t('chat.workStatus.shell.untitled')}
                            </Text>
                          </Button>
                        )}
                      </Each>
                      <Each of={subagents()} key={a => a.key}>
                        {agent => (
                          <Button
                            style={{
                              height: 28,
                              paddingHorizontal: 6,
                              borderRadius: 6,
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 6,
                              ...DESKTOP_BTN_TRANSITION,
                            }}
                            hoverStyle={{ backgroundColor: isOverlay() ? desktopGlassHoverFill() : p().hover }}
                            onPress={() => {
                              const sid = agent().sessionID;
                              if (!sid) return;
                              if (isOverlay()) desktopState.workStatusOverlayOpen.set(false);
                              const child = childByID().get(sid);
                              desktopOpenSession({
                                kind: 'session',
                                id: sid,
                                title: agent().label || child?.title || sid,
                                directory: child?.directory || props.target.directory,
                              });
                            }}
                          >
                            <NativeAgentAvatar
                              name={agent().seed}
                              size={15}
                            />
                            <Text
                              style={{
                                flex: 1,
                                fontSize: 12,
                                color:
                                  agent().phase === 'working'
                                    ? p().foreground
                                    : p().mutedForeground,
                                numberOfLines: 1,
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {agent().label || agent().sessionID || t('chat.workStatus.subagent.untitled')}
                            </Text>
                          </Button>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
              </If>
            </View>
          </Scroll>
        </View>
      </>
    </If>
  );
}
