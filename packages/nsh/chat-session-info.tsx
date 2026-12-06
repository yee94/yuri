import { cleanup, computed, effect, safeArea, Scroll, signal, Text, token, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { mergeWorkStatusSubagents } from '../ui/src/components/chat/work-status/workStatusSubagents';
import { normalizeDirectoryKey } from '../ui/src/lib/pathNormalization';
import { formatContextTokens } from '../ui/src/mobile/chat/mobileContextUsage';
import { messageWork } from './chat-background-work';
import { chatHeaderContextRatio, createChatHeaderMetadata, type ChatHeaderMetadata } from './chat-header-metadata';
import { createHeaderQuotas, type HeaderQuotaSnapshot } from './chat-header-quota';
import { NativeAgentAvatar } from './chat-identity';
import { ChatSessionUsage } from './chat-session-usage';
import { NativeTaskGlyph } from './chat-tasks';
import { summarizeTasks, type NativeTask } from './chat-tasks-model';
import { Icon } from './Icon';
import { t } from './i18n';
import { nameOf, record, text, unwrap, type ChatTarget, type Message, type Project } from './model';
import { NativeSheet } from './native-sheet';
import { NativeToast } from './error-notice';
import type { PageOperation } from './page-operations';
import { createReadSWR } from './read-swr';
import { sessionWork } from './state';

function InfoRow(props: { testID?: string; icon: Parameters<typeof Icon>[0]['name']; label: string; value: string; detail?: string }) {
  return <View testID={props.testID} class="min-h-11 justify-center gap-0.5 py-2">
    <View class="flex-row items-center gap-3">
      <Icon name={props.icon} size={17} color={token('muted-foreground')} />
      <Text class="text-sm text-muted-foreground" style={{ lineHeight: 20 }}>{props.label}</Text>
      <Text class="flex-1 min-w-0 text-right text-sm font-medium text-foreground" style={{ lineHeight: 20, numberOfLines: 1 }}>{props.value}</Text>
    </View>
    <If when={!!props.detail}><Text class="pl-7 text-right text-xs text-muted-foreground" style={{ numberOfLines: 3 }}>{props.detail}</Text></If>
  </View>;
}

type Child = { id: string; title: string; directory: string };
type Worktree = { name: string; path: string };
const emptyMetadata: ChatHeaderMetadata = { loading: false, errors: [] };
const emptyQuota: HeaderQuotaSnapshot = { loading: false, groups: [], errors: [], displayMode: 'usage', timeFormat: 'auto' };

export function createChatHeaderDisplay(props: {
  target: ChatTarget; current: () => boolean; operation: () => PageOperation | null;
  historyReady?: () => boolean; busy?: () => boolean;
  messagePage?: NonNullable<Parameters<typeof createChatHeaderMetadata>[0]['messagePage']>;
}) {
  const metadata = signal(emptyMetadata);
  let controller: ReturnType<typeof createChatHeaderMetadata> | undefined;
  let assigned: PageOperation | null = null;
  cleanup(() => controller?.dispose());
  effect(() => {
    const lane = props.operation(), current = props.current(), ready = props.historyReady?.(), busy = props.busy?.();
    untracked(() => {
      if (lane !== assigned) {
        controller?.dispose(); controller = undefined; assigned = lane;
        metadata.set(emptyMetadata);
        if (lane) controller = createChatHeaderMetadata({ target: props.target, current: () => props.current() && lane.current(),
          read: lane.request, messagePage: props.messagePage, changed: value => metadata.set(value) });
      }
      if (!current || !lane?.current()) { controller?.cancel(); return; }
      if (ready !== false && (!busy || !metadata().model)) void controller?.refresh();
    });
  });
  return { metadata, opened() { void controller?.refresh(); } };
}

function readChildren(payload: unknown, parent: ChatTarget): Child[] {
  const rows = unwrap(payload);
  if (!Array.isArray(rows)) throw new Error('Invalid child session list');
  return rows.flatMap(value => {
    const row = record(value), id = text(row.id);
    if (!id || id === parent.id || (row.parentID != null && row.parentID !== parent.id)) return [];
    return [{ id, title: text(row.title), directory: text(record(row.location).directory) || text(row.directory) || parent.directory }];
  });
}

function readWorktree(payload: unknown, directory: string): Worktree | null {
  if (!Array.isArray(payload)) throw new Error('Invalid worktree list');
  const cwd = normalizeDirectoryKey(directory);
  let match: Worktree | null = null, length = 0;
  for (const value of payload) {
    const row = record(value), path = text(row.path), key = normalizeDirectoryKey(path);
    if (!key || key.length <= length || (cwd !== key && !cwd.startsWith(key.endsWith('/') ? key : `${key}/`))) continue;
    match = { path, name: text(row.name) || nameOf(key) };
    length = key.length;
  }
  return match;
}

export function ChatSessionInfoSheet(props: {
  target: ChatTarget; title: string; project?: Project;
  open: boolean; presented?: boolean; current: () => boolean; operation: () => PageOperation | null;
  header: ReturnType<typeof createChatHeaderDisplay>;
  messages?: () => readonly Message[]; tasks?: () => readonly NativeTask[]; busy?: boolean;
  onRequestClose: () => void; onClosed?: (child: ChatTarget | null) => void;
}) {
  const interactive = signal(false);
  const metadata = () => props.header.metadata();
  const contextRatio = () => chatHeaderContextRatio(metadata());
  const contextUsage = () => {
    const { pending, tokens, limit, contextStale } = metadata();
    if (contextStale) return '—';
    if (pending) return t('contextUsage.pending');
    if (tokens === undefined) return '—';
    const used = formatContextTokens(tokens);
    return limit === undefined ? t('contextUsage.tooltip.usedTokens', { tokens: used }) :
      t('contextUsage.tooltip.usedOfLimit', { used, limit: formatContextTokens(limit) });
  };
  const contextDetail = () => {
    const ratio = contextRatio();
    return ratio === undefined ? undefined : `${Math.round(ratio * 100)}%`;
  };
  const children = signal<readonly Child[]>([]), worktree = signal<Worktree | null>(null);
  const childrenState = signal<'loading' | 'ready' | 'error'>('loading');
  const worktreeLoading = signal(true);
  const quota = signal(emptyQuota);
  const remoteActive = signal<ReadonlySet<string> | null>(null);
  const childrenSWR = createReadSWR(props.operation), worktreeSWR = createReadSWR(props.operation);
  const interactiveNow = () => props.open && interactive() && props.current();
  let selected: { target: ChatTarget; operation: PageOperation } | undefined;
  let assigned: PageOperation | null = null;
  let quotas: ReturnType<typeof createHeaderQuotas> | undefined;
  cleanup(() => { quotas?.dispose(); childrenSWR.suspend(); worktreeSWR.suspend(); });
  effect(() => {
    const lane = props.operation(), open = interactiveNow();
    const authorized = () => props.operation() === lane && props.current() && lane?.current() === true;
    untracked(() => {
      if (lane !== assigned) {
        quotas?.dispose(); childrenSWR.suspend(); worktreeSWR.suspend();
        assigned = lane;
        children.set([]); worktree.set(null); remoteActive.set(null);
        childrenState.set('loading'); worktreeLoading.set(true); quota.set(emptyQuota);
        quotas = lane ? createHeaderQuotas({ directory: props.target.directory, remote: !!props.target.remote, read: lane.request, write: lane.request,
          current: authorized, changed: value => quota.set(value) }) : undefined;
      }
    });
    if (!open || !lane?.current()) return;
    void quotas?.refresh();
    const directory = encodeURIComponent(props.target.directory);
    const parentID = encodeURIComponent(props.target.id);
    void childrenSWR.load(async current => {
      try {
        const value = await lane.request(`/api/session?directory=${directory}&parentID=${parentID}&limit=200`);
        if (!current() || !authorized()) return false;
        children.set(readChildren(value, props.target)); childrenState.set('ready');
        return true;
      } catch {
        if (current() && authorized() && childrenState() !== 'ready') childrenState.set('error');
        return false;
      }
    }, false);
    void worktreeSWR.load(async current => {
      try {
        const value = await lane.request(`/api/git/worktrees?directory=${directory}`);
        if (!current() || !authorized()) return false;
        worktree.set(readWorktree(value, props.target.directory));
        return true;
      } catch {
        return false;
      } finally {
        if (current() && authorized()) worktreeLoading.set(false);
      }
    }, false);
    if (props.target.remote) {
      let live = true;
      void lane.request('/api/session/active').then(value => {
        const data = unwrap(value);
        if (live && interactiveNow() && authorized() && data && typeof data === 'object' && !Array.isArray(data) && Object.values(data).every(row => record(row).type === 'running')) {
          remoteActive.set(new Set(Object.keys(data)));
        }
      }).catch(() => {});
      return () => { live = false; remoteActive.set(null); };
    }
  });

  const work = () => props.target.remote ? undefined : sessionWork();
  const childByID = computed(() => {
    const rows = new Map(children().map(row => [row.id, row]));
    for (const row of work()?.identities.values() ?? []) {
      if (row.parentID === props.target.id) rows.set(row.id, row);
    }
    return rows;
  });
  const subagents = computed(() => {
    if (!(props.presented ?? props.open)) return [];
    const executing = work()?.executing ?? remoteActive() ?? undefined;
    const tasks = props.messages?.().flatMap(message => messageWork(message).tasks) ?? [];
    return mergeWorkStatusSubagents(tasks, [...childByID().values()].map(row => ({ ...row, busy: executing?.has(row.id) === true })), executing);
  });
  const tasks = computed(() => (props.presented ?? props.open) ? summarizeTasks(props.tasks?.() ?? [], !!props.busy).rows() : []);
  function close() { interactive.set(false); props.onRequestClose(); }

  return <NativeSheet testID="chat-metadata-panel" open={props.open} detents={[.52, 1]} viewportDetents closeOnSwipe
    onOpen={() => { interactive.set(true); if (props.open && props.current()) props.header.opened(); }} onOpenChange={event => { if (!event.open) close(); }}
    onClose={() => {
      interactive.set(false);
      const child = selected;
      selected = undefined;
      props.onClosed?.(child?.operation.current() ? child.target : null);
    }} popupClass="bg-background rounded-t-3xl">
    <View class="flex-row items-center gap-2 px-5 pb-3">
      <Text role="header" class="flex-1 min-w-0 text-base font-semibold text-foreground" style={{ numberOfLines: 2 }}>{props.title}</Text>
      <Button testID="chat-metadata-close" class="size-10 items-center justify-center rounded-full bg-secondary active:bg-accent" accessibilityLabel={t('mobile.surface.closeAria')} onPress={close}><Icon name="close" size={18} /></Button>
    </View>
    <NativeToast testID="chat-info-error" active={interactiveNow()} message={childrenState() === 'error' ? { kind: 'error', title: t('native.feedback.operation') } : null} />
    <Scroll class="flex-1" contentClass="gap-3" contentStyle={{ paddingHorizontal: 20, paddingBottom: 20 + safeArea().bottom }}>
      <View class="rounded-2xl bg-muted px-3">
        <InfoRow icon="folder" label={t('chat.workStatus.section.project')} value={props.project?.name || nameOf(normalizeDirectoryKey(props.target.directory))} detail={props.project?.path ?? props.target.directory} />
        <If when={!!props.target.remote}><InfoRow icon="computer" label={t('layout.services.instance')} value={props.target.remoteProject?.hostLabel || props.target.remote?.hostId || '—'} /></If>
        <InfoRow icon="git-branch" label={t('mobile.header.metadata.branch')} value={metadata().branch || (metadata().repository ? t('gitView.branch.detachedHead') : metadata().loading ? t('common.loading') : '—')} />
        <If when={!!worktree() || !!props.target.remoteProject}>
          <InfoRow icon="node-tree" label={t('sessions.sidebar.sessionDialogs.worktree.label')} value={worktree()?.name || (worktreeLoading() ? t('common.loading') : '—')} detail={worktree()?.path} />
        </If>
        <If when={(metadata().changedFiles ?? 0) > 0}><InfoRow icon="changes" label={t('chat.workStatus.compact.changes')}
          value={t(metadata().changedFiles === 1 ? 'chat.workStatus.git.changedFileSingle' : 'chat.workStatus.git.changedFilePlural', { count: metadata().changedFiles! })} /></If>
      </View>
      <If when={tasks().length > 0}>
        <View class="rounded-2xl bg-muted px-3 py-2">
          <Text class="pb-1 text-sm font-semibold text-foreground">{t('chat.workStatus.todos.title')}</Text>
          <Each of={tasks()} key={row => row.key}>{row => <View class="min-h-10 flex-row items-start gap-2.5 py-1.5">
            <View style={{ paddingTop: 2 }}><NativeTaskGlyph status={row().status} size={14} animate={false} /></View>
            <Text class={row().status === 'in_progress' ? 'flex-1 text-sm text-foreground' : row().status === 'completed' || row().status === 'cancelled' ? 'flex-1 text-sm text-muted-foreground line-through' : 'flex-1 text-sm text-muted-foreground'} style={{ numberOfLines: 3, opacity: row().status === 'completed' || row().status === 'cancelled' ? .6 : 1 }}>{row().todo.content}</Text>
          </View>}</Each>
        </View>
      </If>
      <If when={subagents().length > 0 || childrenState() === 'loading'}>
        <View class="rounded-2xl bg-muted px-3 py-2">
          <Text class="pb-1 text-sm font-semibold text-foreground">{t('chat.workStatus.section.subagents')}</Text>
          <Each of={subagents()} key={agent => agent.key}>{agent => {
            const label = () => agent().label || t('chat.workStatus.subagent.untitled');
            return <Button testID={`chat-info-subagent-${agent().key}`} class="min-h-11 flex-row items-center gap-3 py-1 rounded-lg active:bg-accent"
              accessibilityLabel={t('chat.workStatus.action.openSubagent', { name: label() })} disabled={!agent().sessionID} onPress={() => {
                const id = agent().sessionID;
                const operation = props.operation();
                if (!id || !props.open || !props.current() || !operation?.current()) return;
                const row = childByID().get(id);
                selected = { operation, target: { kind: 'session', id, title: row?.title || label(), directory: row?.directory || props.target.directory } };
                close();
              }}>
              <NativeAgentAvatar name={agent().seed} size={26} />
              <Text class="min-w-0 flex-1 text-sm text-foreground" style={{ numberOfLines: 2 }}>{label()}</Text>
              <If when={agent().phase === 'working'}><Text class="text-xs text-muted-foreground">{t('chat.activity.active')}</Text></If>
              <Icon name="arrow-right-s" size={16} color={token('muted-foreground')} />
            </Button>;
          }}</Each>
          <If when={childrenState() === 'loading'}><Text class="py-2 text-xs text-muted-foreground">{t('common.loading')}</Text></If>
        </View>
      </If>
      <View class="rounded-2xl bg-muted px-3">
        <InfoRow testID="chat-info-context" icon="pie-chart" label={t('contextUsage.aria.label')} value={contextUsage()} detail={contextDetail()} />
      </View>
      <ChatSessionUsage snapshot={quota()} active={interactiveNow()}
        onRefresh={() => interactiveNow() ? quotas?.refresh(true) ?? Promise.resolve() : Promise.resolve()}
        onRefreshMagpieItem={target => interactiveNow() ? quotas?.refreshMagpieItem(target) ?? Promise.resolve(false) : Promise.resolve(false)} />
    </Scroll>
  </NativeSheet>;
}
