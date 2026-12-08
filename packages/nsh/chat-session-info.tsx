import { cleanup, computed, effect, platform, safeArea, Scroll, signal, Text, token, untracked, View } from 'nsh';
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
import { createQueryClient, createStore } from './kit';
import { nameOf, record, text, unwrap, type ChatTarget, type Message, type Project } from './model';
import { NativeSheet } from './native-sheet';
import { desktopGlassDividerColor, desktopGlassHoverFill, desktopGlassInsetFill } from './desktop-theme';
import { NativeToast } from './error-notice';
import type { PageOperation } from './page-operations';
import { app, sessionWork } from './state';
import { createHostUsageQuotaCache, usageRemoteHostCacheKey } from './usage-insights-cache';

type Child = { id: string; title: string; directory: string };
type Worktree = { name: string; path: string };
const emptyMetadata: ChatHeaderMetadata = { loading: false, errors: [] };
const emptyQuota: HeaderQuotaSnapshot = { loading: false, groups: [], errors: [], displayMode: 'usage', timeFormat: 'auto' };
const InfoRow = (p: { testID?: string; icon: Parameters<typeof Icon>[0]['name']; label: string; value: string; detail?: string }) => (
  <View testID={p.testID} class="min-h-11 justify-center gap-0.5 py-2">
    <View class="flex-row items-center gap-3"><Icon name={p.icon} size={17} color={token('muted-foreground')} /><Text class="text-sm text-muted-foreground" style={{ lineHeight: 20 }}>{p.label}</Text><Text class="flex-1 min-w-0 text-right text-sm font-medium text-foreground" style={{ lineHeight: 20, numberOfLines: 1 }}>{p.value}</Text></View>
    <If when={!!p.detail}><Text class="pl-7 text-right text-xs text-muted-foreground" style={{ numberOfLines: 3 }}>{p.detail}</Text></If>
  </View>
);

export function createChatHeaderDisplay(props: { target: ChatTarget; current: () => boolean; operation: () => PageOperation | null; historyReady?: () => boolean; busy?: () => boolean; messagePage?: NonNullable<Parameters<typeof createChatHeaderMetadata>[0]['messagePage']> }) {
  const metadata = signal(emptyMetadata);
  let controller: ReturnType<typeof createChatHeaderMetadata> | undefined, assigned: PageOperation | null = null;
  cleanup(() => controller?.dispose());
  effect(() => {
    const lane = props.operation(), current = props.current(), ready = props.historyReady?.(), busy = props.busy?.();
    untracked(() => {
      if (lane !== assigned) {
        controller?.dispose(); controller = undefined; assigned = lane; metadata.set(emptyMetadata);
        if (lane) controller = createChatHeaderMetadata({ target: props.target, current: () => props.current() && lane.current(), read: lane.request, messagePage: props.messagePage, changed: v => metadata.set(v) });
      }
      if (!current || !lane?.current()) { controller?.cancel(); return; }
      if (ready !== false && (!busy || !metadata().model)) void controller?.refresh();
    });
  });
  return { metadata, opened: () => { void controller?.refresh(); } };
}

function readChildren(payload: unknown, parent: ChatTarget): Child[] {
  const rows = unwrap(payload);
  if (!Array.isArray(rows)) throw new Error('Invalid child session list');
  return rows.flatMap(v => { const r = record(v), id = text(r.id); return !id || id === parent.id || (r.parentID != null && r.parentID !== parent.id) ? [] : [{ id, title: text(r.title), directory: text(record(r.location).directory) || text(r.directory) || parent.directory }]; });
}
function readWorktree(payload: unknown, directory: string): Worktree | null {
  if (!Array.isArray(payload)) throw new Error('Invalid worktree list');
  const cwd = normalizeDirectoryKey(directory);
  let match: Worktree | null = null, len = 0;
  for (const v of payload) { const r = record(v), path = text(r.path), key = normalizeDirectoryKey(path); if (key && key.length > len && (cwd === key || cwd.startsWith(key.endsWith('/') ? key : `${key}/`))) { match = { path, name: text(r.name) || nameOf(key) }; len = key.length; } }
  return match;
}

export function ChatSessionInfoSheet(props: { target: ChatTarget; title: string; project?: Project; open: boolean; presented?: boolean; current: () => boolean; operation: () => PageOperation | null; header: ReturnType<typeof createChatHeaderDisplay>; messages?: () => readonly Message[]; tasks?: () => readonly NativeTask[]; busy?: boolean; onRequestClose: () => void; onClosed?: (child: ChatTarget | null) => void }) {
  const [info, setInfo] = createStore({ interactive: false, children: [] as readonly Child[], worktree: null as Worktree | null, childrenState: 'loading' as 'loading' | 'ready' | 'error', worktreeLoading: true, quota: emptyQuota, remoteActive: null as ReadonlySet<string> | null });
  const metadata = () => props.header.metadata(), contextRatio = () => chatHeaderContextRatio(metadata());
  const contextUsage = () => {
    const { pending, tokens, limit, contextStale, loading } = metadata();
    if (contextStale) return t('common.unavailable');
    if (pending) return t('contextUsage.pending');
    if (tokens === undefined) return loading ? t('common.loading') : '—';
    const used = formatContextTokens(tokens);
    return limit === undefined ? t('contextUsage.tooltip.usedTokens', { tokens: used }) : t('contextUsage.tooltip.usedOfLimit', { used, limit: formatContextTokens(limit) });
  };
  const infoCache = createQueryClient({ maxEntries: 4, now: () => Date.now() }), interactiveNow = () => props.open && info.interactive() && props.current();
  let selected: { target: ChatTarget; operation: PageOperation } | undefined, assigned: PageOperation | null = null, quotas: ReturnType<typeof createHeaderQuotas> | undefined;
  cleanup(() => { quotas?.dispose(); infoCache.clear(); });
  effect(() => {
    const lane = props.operation(), open = interactiveNow(), authorized = () => props.operation() === lane && props.current() && lane?.current() === true;
    untracked(() => {
      if (lane !== assigned) {
        quotas?.dispose(); infoCache.clear(); assigned = lane;
        setInfo({ children: [], worktree: null, remoteActive: null, childrenState: 'loading', worktreeLoading: true, quota: emptyQuota });
        const quotaCache = createHostUsageQuotaCache(usageRemoteHostCacheKey(app.connection(), props.target.remote));
        quotas = lane ? createHeaderQuotas({ directory: props.target.directory, remote: !!props.target.remote, cache: quotaCache, read: lane.request, write: lane.request, current: authorized, changed: v => setInfo('quota', v) }) : undefined;
      }
    });
    if (!open || !lane?.current()) return;
    void quotas?.refresh();
    const dir = encodeURIComponent(props.target.directory), parentID = encodeURIComponent(props.target.id);
    void infoCache.fetch(['children'], async () => { const v = await lane.request(`/api/session?directory=${dir}&parentID=${parentID}&limit=200`); if (!authorized()) throw new Error('stale'); const next = readChildren(v, props.target); setInfo({ children: next, childrenState: 'ready' }); return next; }, { staleTime: 10_000 }).catch(() => { if (authorized() && info.childrenState() !== 'ready') setInfo('childrenState', 'error'); });
    void infoCache.fetch(['worktree'], async () => { try { const v = await lane.request(`/api/git/worktrees?directory=${dir}`); if (!authorized()) throw new Error('stale'); const next = readWorktree(v, props.target.directory); setInfo('worktree', next); return next; } finally { if (authorized()) setInfo('worktreeLoading', false); } }, { staleTime: 10_000 }).catch(() => {});
    if (props.target.remote) {
      let live = true;
      void lane.request('/api/session/active').then(v => { const data = unwrap(v); if (live && interactiveNow() && authorized() && data && typeof data === 'object' && !Array.isArray(data) && Object.values(data).every(r => record(r).type === 'running')) setInfo('remoteActive', new Set(Object.keys(data))); }).catch(() => {});
      return () => { live = false; setInfo('remoteActive', null); };
    }
  });
  const work = () => props.target.remote ? undefined : sessionWork();
  const childByID = computed(() => { const m = new Map(info.children().map(r => [r.id, r])); for (const r of work()?.identities.values() ?? []) if (r.parentID === props.target.id) m.set(r.id, r); return m; });
  const subagents = computed(() => !(props.presented ?? props.open) ? [] : mergeWorkStatusSubagents(props.messages?.().flatMap(m => messageWork(m).tasks) ?? [], [...childByID().values()].map(r => ({ ...r, busy: (work()?.executing ?? info.remoteActive())?.has(r.id) === true })), work()?.executing ?? info.remoteActive() ?? undefined));
  const tasks = computed(() => (props.presented ?? props.open) ? summarizeTasks(props.tasks?.() ?? [], !!props.busy).rows() : []);
  const close = () => { setInfo('interactive', false); props.onRequestClose(); };

  const desktop = platform.desktop;
  const sectionClass = desktop ? 'rounded-xl px-3' : 'rounded-2xl bg-muted px-3';
  const sectionStyle = () => desktop ? { backgroundColor: desktopGlassInsetFill() } : undefined;
  return <NativeSheet testID="chat-metadata-panel" open={props.open} detents={[.52, 1]} viewportDetents closeOnSwipe onOpen={() => { setInfo('interactive', true); if (props.open && props.current()) props.header.opened(); }} onOpenChange={e => { if (!e.open) close(); }} onClose={() => { setInfo('interactive', false); const child = selected; selected = undefined; props.onClosed?.(child?.operation.current() ? child.target : null); }} popupClass={desktop ? undefined : 'bg-background rounded-t-3xl'}>
    <View class={desktop ? 'flex-row items-center gap-2 px-5 py-3.5' : 'flex-row items-center gap-2 px-5 pb-3'} style={desktop ? { borderBottomWidth: 0.5, borderBottomColor: desktopGlassDividerColor() } : undefined}><Text role="header" class={desktop ? 'flex-1 min-w-0 text-sm font-semibold text-foreground' : 'flex-1 min-w-0 text-base font-semibold text-foreground'} style={{ numberOfLines: 2 }}>{props.title}</Text><Button testID="chat-metadata-close" class={desktop ? 'h-7 w-7 items-center justify-center rounded-md' : 'size-10 items-center justify-center rounded-full bg-secondary active:bg-accent'} hoverStyle={desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined} accessibilityLabel={t('mobile.surface.closeAria')} onPress={close}><Icon name="close" size={desktop ? 15 : 18} /></Button></View>
    <NativeToast testID="chat-info-error" active={interactiveNow()} message={info.childrenState() === 'error' ? { kind: 'error', title: t('native.feedback.operation') } : null} />
    <Scroll class="flex-1" contentClass="gap-3" contentStyle={{ paddingHorizontal: 20, paddingTop: desktop ? 14 : 0, paddingBottom: 20 + safeArea().bottom }}>
      <View class={sectionClass} style={sectionStyle()}>
        <InfoRow icon="folder" label={t('chat.workStatus.section.project')} value={props.project?.name || nameOf(normalizeDirectoryKey(props.target.directory))} detail={props.project?.path ?? props.target.directory} />
        <If when={!!props.target.remote}><InfoRow icon="computer" label={t('layout.services.instance')} value={props.target.remoteProject?.hostLabel || props.target.remote?.hostId || '—'} /></If>
        <InfoRow icon="git-branch" label={t('mobile.header.metadata.branch')} value={metadata().branch || (metadata().repository ? t('gitView.branch.detachedHead') : metadata().loading ? t('common.loading') : '—')} />
        <If when={!!info.worktree() || !!props.target.remoteProject}><InfoRow icon="node-tree" label={t('sessions.sidebar.sessionDialogs.worktree.label')} value={info.worktree()?.name || (info.worktreeLoading() ? t('common.loading') : '—')} detail={info.worktree()?.path} /></If>
        <If when={(metadata().changedFiles ?? 0) > 0}><InfoRow icon="changes" label={t('chat.workStatus.compact.changes')} value={t(metadata().changedFiles === 1 ? 'chat.workStatus.git.changedFileSingle' : 'chat.workStatus.git.changedFilePlural', { count: metadata().changedFiles! })} /></If>
      </View>
      <If when={tasks().length > 0}><View class={`${sectionClass} py-2`} style={sectionStyle()}><Text class="pb-1 text-sm font-semibold text-foreground">{t('chat.workStatus.todos.title')}</Text><Each of={tasks()} key={r => r.key}>{r => <View class="min-h-10 flex-row items-start gap-2.5 py-1.5"><View style={{ paddingTop: 2 }}><NativeTaskGlyph status={r().status} size={14} animate={false} /></View><Text class={r().status === 'in_progress' ? 'flex-1 text-sm text-foreground' : r().status === 'completed' || r().status === 'cancelled' ? 'flex-1 text-sm text-muted-foreground line-through' : 'flex-1 text-sm text-muted-foreground'} style={{ numberOfLines: 3, opacity: r().status === 'completed' || r().status === 'cancelled' ? .6 : 1 }}>{r().todo.content}</Text></View>}</Each></View></If>
      <If when={subagents().length > 0 || info.childrenState() === 'loading'}><View class={`${sectionClass} py-2`} style={sectionStyle()}><Text class="pb-1 text-sm font-semibold text-foreground">{t('chat.workStatus.section.subagents')}</Text><Each of={subagents()} key={a => a.key}>{agent => {
        const label = () => agent().label || t('chat.workStatus.subagent.untitled');
        return <Button testID={`chat-info-subagent-${agent().key}`} class="min-h-11 flex-row items-center gap-3 py-1 rounded-lg active:bg-accent" accessibilityLabel={t('chat.workStatus.action.openSubagent', { name: label() })} disabled={!agent().sessionID} onPress={() => { const id = agent().sessionID, op = props.operation(); if (!id || !props.open || !props.current() || !op?.current()) return; const row = childByID().get(id); selected = { operation: op, target: { kind: 'session', id, title: row?.title || label(), directory: row?.directory || props.target.directory } }; close(); }}><NativeAgentAvatar name={agent().seed} size={26} /><Text class="min-w-0 flex-1 text-sm text-foreground" style={{ numberOfLines: 2 }}>{label()}</Text><If when={agent().phase === 'working'}><Text class="text-xs text-muted-foreground">{t('chat.activity.active')}</Text></If><Icon name="arrow-right-s" size={16} color={token('muted-foreground')} /></Button>;
      }}</Each><If when={info.childrenState() === 'loading'}><Text class="py-2 text-xs text-muted-foreground">{t('common.loading')}</Text></If></View></If>
      <View class={sectionClass} style={sectionStyle()}><InfoRow testID="chat-info-context" icon="pie-chart" label={t('contextUsage.aria.label')} value={contextUsage()} detail={contextRatio() === undefined ? undefined : `${Math.round(contextRatio()! * 100)}%`} /></View>
      <ChatSessionUsage snapshot={info.quota()} active={interactiveNow()} onRefresh={() => interactiveNow() ? quotas?.refresh(true) ?? Promise.resolve() : Promise.resolve()} onRefreshMagpieItem={target => interactiveNow() ? quotas?.refreshMagpieItem(target) ?? Promise.resolve(false) : Promise.resolve(false)} />
    </Scroll>
  </NativeSheet>;
}
