import { createGlassFusion, GlassFusionPlate } from './android-glass/fusion';
import { mobilePressClass } from './mobile-press-motion';
import { cleanup, colorScheme, computed, effect, host, lifecycle, List, locale, nativeComponent, platform, safeArea, Scroll, signal, Text, token, untracked, View, type ListRef, type NativeComponentRef } from 'nsh';
import { Button, Input } from 'nsh/base';
import { hasFixedNavigationBack, NavPage } from './navigation-page';
import { rankCommandPaletteResults, type CommandPaletteFocusContext } from '../ui/src/lib/search/commandPaletteRank';
import { getWorkspacePaths } from '../ui/src/lib/workspacePaths';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import { readSessionWorktreeMetadata } from '../ui/src/lib/worktrees/sessionWorktreeMetadata';
import { nativeAppearance } from './appearance';
import { androidFlatSurface, androidFloatingSurface, androidGlass, androidGlassSelectionFill } from './glass-surface';
import { Icon } from './Icon';
import { language, t } from './i18n';
import { nameOf, type ChatTarget, type Project, type RemoteProjectDraftTarget } from './model';
import { app, sessionIndexCheckouts } from './state';
import { createPageOperations } from './page-operations';
import { NativeProjectIcon } from './projects-icon';
import { projectHomeControl } from './projects-presentation';
import { createRemoteProjectsList } from './projects-remote-list';
import { mergeUniqueSearchMessages, mergeUniqueSearchSessions, previewSearchGroup, projectSearchGroups, searchFilesFrom, searchMessagesFrom, searchSessionsPageFrom, type ProjectSearchCommand, type SearchFile, type SearchGroup, type SearchMessage, type SearchSession } from './projects-search-core';
import { recentSearches } from './search-recents';

export type { ProjectSearchCommand } from './projects-search-core';
type Domain = 'sessions' | 'messages' | 'files';
const categories = ['all', 'sessions', 'files', 'projects', 'commands', 'settings'] as const;
type SearchCategory = typeof categories[number];
type SearchRow = { key: string; group: SearchGroup; title: string; detail?: string; time?: number; directory?: string; projectId?: string; branch?: string; project?: Project & { remote?: RemoteProjectDraftTarget['remote'] }; projectLabel?: string; speaker?: string; select: () => void };
const quiet = 'min-h-11 px-3 py-2 rounded-xl items-center justify-center';
const NativeProjectsSearch = nativeComponent<{ active: boolean; dark: boolean; hint: string; label: string }, { change: { value: string }; submit: object }>('yuri.projects.search', { props: ['active', 'dark', 'hint', 'label'], events: ['change', 'submit'] });
const searchPattern = (q: string) => { const terms = q.trim().split(/\s+/).filter(Boolean).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')); return terms.length ? new RegExp(`(${terms.join('|')})`, 'gi') : null; };
const searchMarks = (v: string, p: RegExp | null, bg: string) => !p ? v : v.split(p).map((part, i) => i % 2 ? <Text style={{ backgroundColor: bg }}>{part}</Text> : part);
function searchTimeFormatter(tag: string) {
  const fmt = new Intl.DateTimeFormat(tag, { dateStyle: 'short', timeStyle: 'short' });
  if (!/^zh(?:[-_]|$)/i.test(tag)) return (time: number) => fmt.format(time);
  const two = (v: number) => String(v).padStart(2, '0');
  return (time: number) => { const d = new Date(time); return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}`; };
}

/** Each authority settles independently: one failed domain must not erase successful results. */
export function createProjectsSearchController(focusDirectory: () => string | undefined) {
  const ops = createPageOperations(), term = signal(''), sessions = signal<SearchSession[]>([]), messages = signal<SearchMessage[]>([]), files = signal<SearchFile[]>([]), pending = signal<Domain[]>([]), errors = signal<Partial<Record<Domain, string>>>({});
  const globalCursor = signal<string | null>(null), focusCursor = signal<string | null>(null), loadingMore = signal(false);
  let rev = 0, alive = true, fileDir: string | undefined, activeFocusDir: string | undefined;
  const current = () => alive && ops.current();
  const hasMoreSessions = () => Boolean(focusCursor() || globalCursor());
  ops.onRetire(() => { rev++; pending.set([]); globalCursor.set(null); focusCursor.set(null); loadingMore.set(false); });
  async function search(value: string) {
    if (!current()) return;
    const lane = ops.capture(), req = lane.request, query = value.trim(), seq = ++rev, dir = focusDirectory()?.trim(), valid = () => alive && lane.current() && seq === rev;
    if (query !== term()) { sessions.set([]); messages.set([]); files.set([]); }
    if (dir !== fileDir) files.set([]);
    fileDir = dir; activeFocusDir = dir; term.set(query); errors.set({});
    globalCursor.set(null); focusCursor.set(null); loadingMore.set(false);
    pending.set(query ? dir ? ['sessions', 'messages', 'files'] : ['sessions', 'messages'] : ['sessions']);
    if (!query) { messages.set([]); files.set([]); } else if (!dir) files.set([]);
    const settle = async (d: Domain, work: () => Promise<void>) => { try { await work(); } catch (f) { if (valid()) errors.set({ ...errors(), [d]: String(f) }); } finally { if (valid()) pending.set(pending().filter(i => i !== d)); } };
    await Promise.all([
      settle('sessions', async () => {
        // Global session search includes archived sessions; only system/scheduled tasks are excluded.
        const page = searchSessionsPageFrom(await req(`/api/session?parentID=null&limit=30&order=desc${query ? `&search=${encodeURIComponent(query)}` : ''}`), 30);
        if (!valid()) return;
        let combined = page.sessions;
        let nextFocus: string | null = null;
        if (query && dir && page.hasMore) {
          try {
            const focusPage = searchSessionsPageFrom(await req(`/api/session?directory=${encodeURIComponent(dir)}&parentID=null&limit=30&order=desc&search=${encodeURIComponent(query)}`), 30);
            if (!valid()) return;
            combined = mergeUniqueSearchSessions(combined, focusPage.sessions);
            nextFocus = focusPage.nextCursor;
          } catch { /* Preserve global hits if focused supplement fails. */ }
        }
        if (valid()) { sessions.set(combined); globalCursor.set(page.nextCursor); focusCursor.set(nextFocus); }
      }),
      query ? settle('messages', async () => {
        const hits = searchMessagesFrom(await req(`/api/yuri/content-search?q=${encodeURIComponent(query)}&limit=30`));
        if (!valid()) return;
        let combined = hits;
        if (dir && hits.length >= 30) {
          try {
            const focusHits = searchMessagesFrom(await req(`/api/yuri/content-search?q=${encodeURIComponent(query)}&limit=30&directory=${encodeURIComponent(dir)}`));
            if (!valid()) return;
            combined = mergeUniqueSearchMessages(combined, focusHits);
          } catch { /* Preserve global hits if focused supplement fails. */ }
        }
        if (valid()) messages.set(combined);
      }) : Promise.resolve(),
      query && dir ? settle('files', async () => { const h = searchFilesFrom(await req(`/api/fs/find?location%5Bdirectory%5D=${encodeURIComponent(dir)}&query=${encodeURIComponent(query)}&limit=40&type=file`), dir); if (valid() && focusDirectory()?.trim() === dir) files.set(h); }) : Promise.resolve(),
    ]);
  }
  async function loadMoreSessions() {
    if (!current() || loadingMore()) return;
    const focusCur = focusCursor(), globalCur = globalCursor(), dir = activeFocusDir, query = term();
    if (!focusCur && !globalCur) return;
    const lane = ops.capture(), seq = rev, valid = () => alive && lane.current() && seq === rev;
    loadingMore.set(true);
    try {
      const useFocus = Boolean(focusCur && dir && query);
      const cursor = useFocus ? focusCur! : globalCur!;
      const path = useFocus
        ? `/api/session?directory=${encodeURIComponent(dir!)}&parentID=null&limit=30&order=desc&search=${encodeURIComponent(query)}&cursor=${encodeURIComponent(cursor)}`
        : `/api/session?parentID=null&limit=30&order=desc${query ? `&search=${encodeURIComponent(query)}` : ''}&cursor=${encodeURIComponent(cursor)}`;
      const page = searchSessionsPageFrom(await lane.request(path), 30);
      if (!valid()) return;
      const next = page.nextCursor && page.nextCursor !== cursor ? page.nextCursor : null;
      sessions.set(mergeUniqueSearchSessions(sessions(), page.sessions));
      if (useFocus) focusCursor.set(next); else globalCursor.set(next);
    } catch { /* Preserve loaded hits and cursor for retry. */ }
    finally { if (seq === rev) loadingMore.set(false); }
  }
  const cancel = () => { rev++; pending.set([]); loadingMore.set(false); }, dispose = () => { alive = false; cancel(); };
  cleanup(dispose);
  return { term, sessions, messages, files, pending, errors, hasMoreSessions, loadingMoreSessions: loadingMore, current, search, loadMoreSessions, cancel, dispose };
}

export interface ProjectsSearchProps { commands: ProjectSearchCommand[]; focusDirectory?: string; projects?: Project[]; onOpenProject?: (project: Project) => void; onOpenRemoteProject?: (draft: RemoteProjectDraftTarget) => void; remoteProjects?: boolean; active?: boolean; onOpenChat: (target: ChatTarget, options?: { messageID?: string }) => void; onOpenFile: (directory: string, path: string) => void; onBack: () => void }

export function ProjectsSearchPage(props: ProjectsSearchProps) {
  const controller = createProjectsSearchController(() => props.focusDirectory), input = signal(''), remote = createRemoteProjectsList(() => props.remoteProjects === true && props.active !== false);
  const remoteResults = signal<Awaited<ReturnType<typeof remote.search>>>([]), remotePending = signal(false), expanded = signal<SearchGroup[]>([]), category = signal<SearchCategory>('all');
  let list: ListRef | null = null, nativeInput: NativeComponentRef | undefined, timer: ReturnType<typeof setTimeout> | undefined, remoteRev = 0, remoteTerm: string | null = null, localReady = false, localFocus: string | undefined, interrupted = false;
  async function searchRemote(value: string) {
    const rev = ++remoteRev; if (!value.trim() || !remote.current()) return;
    remotePending.set(true);
    try { const res = await remote.search(value, () => rev === remoteRev); if (rev === remoteRev) { remoteResults.set(res); remoteTerm = value.trim(); } }
    finally { if (rev === remoteRev) remotePending.set(false); }
  }
  function search(value: string) { void controller.search(value); void searchRemote(value); }
  // A Chat opened from results stacks above this page; returning keeps the settled results instead of searching again.
  effect(() => { const ok = controller.current(), focus = props.focusDirectory; untracked(() => { const stale = ok && (!localReady || focus !== localFocus); localReady = ok; localFocus = focus; if (stale) { clearTimeout(timer); void controller.search(input()); } }); });
  effect(() => { const ok = remote.current(); untracked(() => { if (ok && remoteTerm !== input().trim()) void searchRemote(input()); }); });
  effect(() => { if (controller.current()) untracked(() => void recentSearches.refresh()); });
  effect(() => { if (props.active !== false) untracked(() => { if (interrupted) { interrupted = false; void controller.search(input()); } }); });
  cleanup(() => { remoteRev++; clearTimeout(timer); });
  const select = (work: () => void) => { interrupted = controller.term() !== input().trim() || controller.pending().length > 0; remoteRev++; remotePending.set(false); clearTimeout(timer); controller.cancel(); work(); };
  const groups = computed(() => { const settled = controller.current() && input().trim() === controller.term(); return projectSearchGroups({ query: input(), commands: props.commands, projects: props.onOpenProject ? props.projects ?? app.projects() : [], sessions: settled ? controller.sessions() : [], messages: settled ? controller.messages() : [], files: settled ? controller.files().filter(r => r.directory === props.focusDirectory?.trim()) : [] }); });
  const visibleErrors = computed(() => controller.current() && controller.term() === input().trim() ? controller.errors() : {});
  const labels = computed(() => ({ all: t('commandPalette.filter.all'), commands: t('settings.page.commands.title'), settings: t('settings.view.home.title'), sessions: t('layout.mainTab.chat'), files: t('layout.mainTab.files'), projects: t('sessions.sidebar.projectsTitle') }));
  const projectPaths = computed(() => (props.projects ?? app.projects()).flatMap(project => getWorkspacePaths(project).map(path => ({ project, path }))).sort((a, b) => b.path.length - a.path.length));
  const ranked = computed(() => {
    const v = groups();
    const projects = props.projects ?? app.projects();
    const projectById = new Map(projects.map(p => [p.id, p]));
    const checkouts = typeof sessionIndexCheckouts === 'function' ? sessionIndexCheckouts() : undefined;
    const localSessions = typeof app.sessions === 'function' ? app.sessions() : [];
    const sessionHintsById = new Map<string, { projectID?: string; branch?: string; worktreeProjectId?: string; worktreeProjectDirectory?: string }>();
    const dirHints = new Map<string, { projectID?: string; worktreeProjectId?: string; worktreeProjectDirectory?: string }>();
    const rememberHint = (id: string, dir: string, hint: { projectID?: string; branch?: string; worktreeProjectId?: string; worktreeProjectDirectory?: string }) => {
      if (id && !sessionHintsById.has(id)) sessionHintsById.set(id, hint);
      const norm = normalizePath(dir) ?? '';
      if (!norm) return;
      const prev = dirHints.get(norm);
      const projectID = prev?.projectID || hint.projectID;
      const worktreeProjectId = prev?.worktreeProjectId || hint.worktreeProjectId;
      const worktreeProjectDirectory = prev?.worktreeProjectDirectory || hint.worktreeProjectDirectory;
      if (projectID || worktreeProjectId || worktreeProjectDirectory) dirHints.set(norm, { projectID, worktreeProjectId, worktreeProjectDirectory });
    };
    for (const s of localSessions) {
      const wt = readSessionWorktreeMetadata(s);
      rememberHint(s.id, s.directory, { projectID: s.projectID, branch: wt?.branch, worktreeProjectId: wt?.projectId, worktreeProjectDirectory: wt?.projectDirectory });
    }
    for (const s of controller.sessions()) {
      rememberHint(s.id, s.directory, { projectID: s.projectID, branch: s.branch, worktreeProjectId: s.worktreeProjectId, worktreeProjectDirectory: s.worktreeProjectDirectory });
    }
    const matchProjectByDir = (dir: string | undefined) => {
      const p = normalizePath(dir) ?? '';
      if (!p) return undefined;
      return projectPaths().find(e => p === e.path || p.startsWith(e.path.endsWith('/') ? e.path : `${e.path}/`))?.project;
    };
    const resolveMeta = (dir: string, session?: SearchSession) => {
      const norm = normalizePath(dir) ?? '';
      const known = session ? sessionHintsById.get(session.id) : undefined;
      const dirHint = norm ? dirHints.get(norm) : undefined;
      const wtProjId = session?.worktreeProjectId || known?.worktreeProjectId || dirHint?.worktreeProjectId;
      const wtProjDir = session?.worktreeProjectDirectory || known?.worktreeProjectDirectory || dirHint?.worktreeProjectDirectory;
      const openCodeProjId = session?.projectID || known?.projectID || dirHint?.projectID;
      const project = (wtProjId ? projectById.get(wtProjId) : undefined) ?? (openCodeProjId ? projectById.get(openCodeProjId) : undefined) ?? matchProjectByDir(wtProjDir) ?? matchProjectByDir(norm);
      const projectId = project?.id ?? (openCodeProjId ? `oc:${openCodeProjId}` : undefined);
      const branch = session?.branch || known?.branch || (norm ? checkouts?.get(norm)?.branch ?? undefined : undefined);
      return { norm, project, projectId, branch };
    };
    const focusDir = normalizePath(props.focusDirectory?.trim()) ?? '';
    const focusMeta = focusDir ? resolveMeta(focusDir) : null;
    const focusContext: CommandPaletteFocusContext | null = focusDir
      ? { directory: focusDir, projectId: focusMeta?.projectId ?? null, projectPath: focusMeta?.project?.path ?? null, branch: focusMeta?.branch ?? null }
      : null;

    const items: SearchRow[] = [
      ...v.sessions.map(({ session, hit }): SearchRow => {
        const dir = hit?.directory || session.directory, meta = resolveMeta(dir, session), time = Math.max(hit?.createdAt ?? 0, session.updated ?? 0);
        return { group: 'sessions', key: hit ? `message:${session.id}:${hit.messageID}` : `session:${session.id}`, title: hit?.title || session.title || t('commandPalette.session.untitled'), time: time > 0 ? time : undefined, directory: meta.norm || dir, projectId: meta.projectId, branch: meta.branch, project: meta.project, projectLabel: meta.project?.name || nameOf(meta.project?.path || dir), detail: hit?.snippet.replace(/\s+/g, ' '), speaker: hit ? t(hit.role === 'user' ? 'commandPalette.message.user' : 'commandPalette.message.assistant') : undefined, select: () => props.onOpenChat({ kind: 'session', id: session.id, title: hit?.title || session.title, directory: dir }, hit ? { messageID: hit.messageID } : undefined) };
      }),
      ...remoteResults().filter(remote.searchCurrent).map((row): SearchRow => {
        const { target, draft, hit } = row;
        return { group: 'sessions', key: JSON.stringify([row.key, target.instanceId, target.sessionId, hit?.messageID]), title: target.title || t('commandPalette.session.untitled'),
          time: Math.max(target.updated ?? 0, hit?.createdAt ?? 0) || undefined, project: { ...draft.project, remote: draft.remote }, projectLabel: `${draft.project.name} · ${draft.hostLabel}`, detail: hit?.snippet,
          speaker: hit ? t(hit.role === 'user' ? 'commandPalette.message.user' : 'commandPalette.message.assistant') : undefined,
          select: () => { if (remote.searchCurrent(row)) props.onOpenChat({ kind: 'session', id: target.sessionId, title: target.title, directory: target.directory, remote: draft.remote, remoteProject: draft }, hit ? { messageID: hit.messageID } : undefined); } };
      }),
      ...(props.onOpenRemoteProject ? remote.searchProjects(input()).map((row): SearchRow => ({ group: 'projects', key: `remote-project:${row.key}`,
        title: row.draft.project.name, detail: `${row.draft.hostLabel} · ${row.draft.directory}`,
        select: () => { if (remote.searchCurrent(row)) props.onOpenRemoteProject?.(row.draft); } })) : []),
      ...[...v.commands, ...v.settings].map((cmd): SearchRow => ({ group: cmd.group, key: `command:${cmd.id}`, title: cmd.title, detail: `${cmd.title} ${cmd.keywords ?? ''}`, select: cmd.onSelect })),
      ...v.files.map((f): SearchRow => ({ group: 'files', key: `file:${f.directory}:${f.path}`, title: nameOf(f.path), detail: f.path, directory: f.directory, projectId: focusContext?.projectId ?? undefined, select: () => props.onOpenFile(f.directory, f.path) })),
      ...v.projects.map((p): SearchRow => ({ group: 'projects', key: `project:${p.id}`, title: p.name || nameOf(p.path), detail: p.path, directory: p.path, projectId: p.id, select: () => props.onOpenProject?.(p) })),
    ];
    const rows = rankCommandPaletteResults(items, input(), focusContext), counts = { all: rows.length, sessions: 0, commands: 0, settings: 0, projects: 0, files: 0 };
    for (const r of rows) counts[r.group]++;
    return { rows, counts };
  });
  const rows = computed(() => {
    const sel = category(), src = ranked().rows, byGroup = new Map<SearchGroup, SearchRow[]>();
    for (const r of src) if (sel === 'all' || r.group === sel) (byGroup.get(r.group) ?? byGroup.set(r.group, []).get(r.group)!).push(r);
    const visible = new Set<SearchRow>(), footers: SearchRow[] = [];
    const canLoadMoreServerSessions = controller.current() && input().trim() === controller.term() && controller.hasMoreSessions();
    for (const [group, entries] of byGroup) {
      const preview = previewSearchGroup(entries, input(), expanded().includes(group)); preview.visible.forEach(r => visible.add(r));
      if (preview.remaining) footers.push({ group, key: `more:${group}`, title: t('commandPalette.group.showMore', { count: preview.remaining }), detail: labels()[group], select: () => expanded.set([...expanded(), group]) });
      else if (group === 'sessions' && canLoadMoreServerSessions) footers.push({ group: 'sessions', key: 'more:sessions-server', title: controller.loadingMoreSessions() ? t('common.loading') : t('sessions.sidebar.group.showMore'), detail: labels().sessions, select: () => { void controller.loadMoreSessions(); } });
    }
    return [...src.filter(r => visible.has(r)), ...footers];
  });
  const pattern = computed(() => searchPattern(input())), timeFormat = computed(() => searchTimeFormatter(language() === 'system' ? locale() : language()));
  const markColor = computed(() => { const hex = nativeAppearance.current()?.webTheme?.[colorScheme()]?.colors.primary.base?.match(/^#([\da-f]{6})$/i)?.[1]; return hex ? `#${hex}47` : String(token('accent')); });
  const marked = (v: string) => searchMarks(v, pattern(), markColor());
  const glass = () => platform.os === 'android' && androidGlass();
  const fusion = createGlassFusion();
  const material = computed(() => fusion.fill() ?? (glass() ? androidFloatingSurface() : platform.os === 'android' ? androidFlatSurface() : projectHomeControl(colorScheme() === 'dark')));
  const selectedAction = computed(() => glass() ? androidFloatingSurface(androidGlassSelectionFill()) : undefined);
  const active = () => props.active !== false && lifecycle() === 'active', busy = () => controller.term() !== input().trim() || controller.pending().length > 0 || remotePending();
  const activate = (r: SearchRow) => { if (r.key.startsWith('more:')) { r.select(); return; } if (input().trim()) void recentSearches.record(input()); select(r.select); };
  const changeInput = (v: string, immediate = false) => { remoteRev++; remoteTerm = null; remoteResults.set([]); remotePending.set(false); input.set(v); expanded.set([]); controller.cancel(); list?.scrollToOffset({ offset: 0, animated: false }); clearTimeout(timer); if (immediate) search(v); else timer = setTimeout(() => { search(input()); }, 250); };
  const applyRecent = (q: string) => { if (!active()) return; if (hasNativeSearch) nativeInput?.command('setText', { value: q }); changeInput(q, true); };
  const showRecents = () => !input().trim() && recentSearches.items().length > 0;
  const submitSearch = () => { if (active() && !busy() && rows()[0]) activate(rows()[0]!); };
  const hint = () => t('commandPalette.input.placeholder'), label = () => t('commandPalette.title'), hasNativeSearch = platform.os === 'ios' && host.params.nativeProjectsSearch === true, nativeBack = hasFixedNavigationBack();
  return <NavPage title={label()} headerVisible={false} class="flex-1 bg-background" fixedBack={{ id: 'projects-search-back', onPress: props.onBack }}>
    <View style={{ paddingTop: safeArea().top }}>
      <View class="mb-1.5" style={{ paddingLeft: nativeBack ? safeArea().left + 16 : Math.max(18, safeArea().left), paddingRight: Math.max(18, safeArea().right) }}>
        <View class="flex-row items-center gap-[9px]" {...(fusion.available() ? fusion.touch : {})}>
        <GlassFusionPlate fusion={fusion} />
        <If when={!nativeBack} else={<View class="size-11 shrink-0" />}><Button testID="projects-search-back" accessibilityLabel={t('header.actions.backAria')} class={`size-11 rounded-full items-center justify-center ${mobilePressClass('icon')}`} style={material()} onPress={props.onBack}><Icon name="arrow-left-s" size={20} /></Button></If>
        {hasNativeSearch ? <NativeProjectsSearch ref={n => { nativeInput = n; }} class="h-11 flex-1 min-w-0" active={active()} dark={colorScheme() === 'dark'} hint={hint()} label={label()} onChange={e => { if (active()) changeInput(e.value); }} onSubmit={submitSearch} />
          : <View class="h-11 flex-1 flex-row items-center gap-[9px] px-3.5 rounded-full" style={material()}><Icon name="search" size={18} color={String(token('muted-foreground'))} /><Input testID="projects-global-search" class="h-11 flex-1 text-foreground android:placeholder:text-foreground/70" style={{ fontSize: 15, padding: 0, borderWidth: 0, backgroundColor: 'transparent', caretColor: token('foreground') }} value={input()} placeholder={hint()} accessibilityLabel={label()} autoFocus autoCapitalize="none" autoCorrect={false} autoComplete="off" returnKeyType="search" submitBehavior="submit" onSubmit={submitSearch} onChange={e => changeInput(e.value)} /></View>}
        </View>
      </View>
      <Scroll horizontal style={{ height: 40, flexGrow: 0 }} contentClass="flex-row items-center gap-1" contentStyle={{ paddingLeft: Math.max(18, safeArea().left), paddingRight: Math.max(18, safeArea().right) }} keyboardShouldPersistTaps="always" scrollbar={false}>
        <Each of={categories}>{key => <Button testID={`projects-search-category-${key()}`} style={key() === category() ? selectedAction() : undefined} class={`h-[34px] min-w-[44px] px-2.5 rounded-[9px] flex-row items-center justify-center gap-1 ${glass() ? '' : 'selected:bg-accent'} ${mobilePressClass('control')}`} hitSlop={{ top: 5, bottom: 5 }} selected={key() === category()} onPress={() => { category.set(key()); list?.scrollToOffset({ offset: 0, animated: false }); }}><Text class={key() === category() || glass() ? 'text-foreground font-medium' : 'text-muted-foreground font-medium'} style={{ fontSize: 11 }}>{labels()[key()]}</Text><If when={!busy() && ranked().counts[key()] > 0}><Text class={glass() ? 'text-foreground' : 'text-muted-foreground'} style={{ fontSize: 10, fontVariant: 'tabular-nums' }}>{ranked().counts[key()]}</Text></If></Button>}</Each>
      </Scroll>
      <If when={Object.keys(visibleErrors()).length > 0}><View class="px-4 gap-1"><Each of={Object.keys(visibleErrors())}>{d => <Text role="alert" class="text-xs text-destructive">{t(d() === 'sessions' ? 'commandPalette.error.sessions' : d() === 'messages' ? 'commandPalette.error.messages' : 'commandPalette.error.files')}</Text>}</Each><Button testID="projects-search-retry" class={`${quiet} ${mobilePressClass('control')}`} onPress={() => { clearTimeout(timer); void controller.search(input()); }}><Text class="text-foreground">{t('layout.browserProvider.retry')}</Text></Button></View></If>
    </View>
    <List testID="projects-search-results" ref={n => { list = n; }} class="flex-1" style={{ marginTop: 7, marginHorizontal: 9 }} contentInset={{ bottom: safeArea().bottom + 12 }} keyboardShouldPersistTaps="always" each={rows()} keyExtractor={r => r.key} header={showRecents() ? () => <View testID="projects-search-recents" class="pb-1.5">
      <View class="flex-row items-center justify-between pl-3"><Text class="text-muted-foreground font-medium" style={{ fontSize: 11 }}>{t('commandPalette.recent.title')}</Text><Button testID="projects-search-recents-clear" class={`h-8 px-3 rounded-lg items-center justify-center ${mobilePressClass('control')}`} onPress={() => { if (active()) void recentSearches.clear(); }}><Text class={glass() ? 'text-foreground' : 'text-muted-foreground'} style={{ fontSize: 11 }}>{t('commandPalette.recent.clear')}</Text></Button></View>
      <Each of={recentSearches.items()} key={q => q}>{q => <View class="flex-row items-center">
        <Button testID={`projects-search-recent-${q()}`} class={`min-h-[40px] flex-1 min-w-0 rounded-[11px] pl-3 pr-1 gap-2 flex-row items-center ${mobilePressClass('row')}`} onPress={() => applyRecent(q())}><Icon name="time" size={14} color={String(token('muted-foreground'))} /><Text class="text-foreground" style={{ minWidth: 0, flexShrink: 1, fontSize: 13, numberOfLines: 1 }}>{q()}</Text></Button>
        <Button testID={`projects-search-recent-remove-${q()}`} accessibilityLabel={t('commandPalette.recent.removeAria', { query: q() })} class={`size-10 rounded-full items-center justify-center ${mobilePressClass('icon')}`} onPress={() => { if (active()) void recentSearches.remove(q()); }}><Icon name="close" size={14} color={String(token('muted-foreground'))} /></Button>
      </View>}</Each>
    </View> : undefined} empty={() => <View class="py-8 items-center"><If when={!busy() && Object.keys(visibleErrors()).length === 0}><Text class="text-xs text-muted-foreground">{t('commandPalette.empty.noResults')}</Text></If></View>}>{(row, index) => {
      const more = () => row().key.startsWith('more:'), session = () => row().group === 'sessions' && !more(), detail = () => more() || row().group === 'files' || row().group === 'projects' ? row().detail : category() === 'all' ? labels()[row().group] : undefined;
      return <View class="pb-0.5"><Button testID={`projects-search-${row().key}`} class={`min-h-[44px] rounded-[11px] px-3 py-1.5 gap-2 flex-row items-center ${mobilePressClass('row')} ${index() === 0 ? 'bg-accent/40' : ''}`} onPress={() => activate(row())}>
        <If when={session()} else={<View class="min-w-0 flex-1 flex-row items-baseline gap-2"><Text class="text-foreground" style={{ minWidth: 0, flexShrink: 1, fontSize: 13, numberOfLines: 1 }}>{more() ? row().title : marked(row().title)}</Text><If when={!!detail()}><Text class="text-muted-foreground/65" style={{ flex: 1, fontSize: 11, numberOfLines: 1 }}>{more() ? detail() : marked(detail()!)}</Text></If></View>}>
          <View class="min-w-0 flex-1"><View class="flex-row items-baseline gap-2"><Text class="text-foreground font-medium" style={{ minWidth: 0, flexShrink: 1, fontSize: 13, numberOfLines: 1 }}>{marked(row().title)}</Text><If when={row().time !== undefined}><Text class="text-muted-foreground" style={{ maxWidth: '50%', fontSize: 10, fontVariant: 'tabular-nums', numberOfLines: 1 }}>{timeFormat()(row().time!)}</Text></If></View><If when={!!row().detail}><Text class="mt-0.5 text-muted-foreground" style={{ fontSize: 12, lineHeight: 17, numberOfLines: 2 }}>{row().speaker ? `${row().speaker}: ` : ''}{marked(row().detail ?? '')}</Text></If></View>
          <View class="flex-row items-center justify-end gap-1" style={{ width: '22%', maxWidth: 76 }}><If when={!!row().project?.iconImage}><NativeProjectIcon project={row().project} active={controller.current()} size={12} fallback={null} /></If><Text class="text-muted-foreground" style={{ minWidth: 0, flexShrink: 1, fontSize: 11, numberOfLines: 1, textAlign: 'right' }}>{row().projectLabel}</Text></View>
        </If>
      </Button></View>;
    }}</List>
  </NavPage>;
}
