import { cleanup, colorScheme, computed, effect, host, lifecycle, List, locale, nativeComponent, platform, safeArea, Scroll, signal, Text, token, untracked, View, type ListRef } from 'nsh';
import { Button, Input } from 'nsh/base';
import { hasFixedNavigationBack, NavPage } from './navigation-page';
import { rankCommandPaletteResults } from '../ui/src/lib/search/commandPaletteRank';
import { getWorkspacePaths } from '../ui/src/lib/workspacePaths';
import { normalizePath } from '../ui/src/lib/pathNormalization';
import { nativeAppearance } from './appearance';
import { androidFlatSurface } from './glass-surface';
import { Icon } from './Icon';
import { language, t } from './i18n';
import { nameOf, type ChatTarget, type Project } from './model';
import { app } from './state';
import { createPageOperations } from './page-operations';
import { NativeProjectIcon } from './projects-icon';
import { projectHomeControl } from './projects-presentation';
import { createRemoteProjectsList } from './projects-remote-list';
import { previewSearchGroup, projectSearchGroups, searchFilesFrom, searchMessagesFrom, searchSessionsFrom, type ProjectSearchCommand, type SearchFile, type SearchGroup, type SearchMessage, type SearchSession } from './projects-search-core';

export type { ProjectSearchCommand } from './projects-search-core';
type Domain = 'sessions' | 'messages' | 'files';
const categories = ['all', 'sessions', 'files', 'projects', 'commands', 'settings'] as const;
type SearchCategory = typeof categories[number];
type SearchRow = { key: string; group: SearchGroup; title: string; detail?: string; time?: number; project?: Project; projectLabel?: string; speaker?: string; select: () => void };
const quiet = 'min-h-11 px-3 py-2 rounded-xl active:bg-accent items-center justify-center';
const NativeProjectsSearch = nativeComponent<{ active: boolean; dark: boolean; hint: string; label: string }, { change: { value: string }; submit: object }>(
  'yuri.projects.search', { props: ['active', 'dark', 'hint', 'label'], events: ['change', 'submit'] },
);

function searchPattern(query: string) {
  const terms = query.trim().split(/\s+/).filter(Boolean).map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return terms.length ? new RegExp(`(${terms.join('|')})`, 'gi') : null;
}

function searchMarks(value: string, pattern: RegExp | null, backgroundColor: string) {
  if (!pattern) return value;
  return value.split(pattern).map((part, index) => index % 2
    ? <Text style={{ backgroundColor }}>{part}</Text>
    : part);
}

function searchTimeFormatter(tag: string) {
  const formatter = new Intl.DateTimeFormat(tag, { dateStyle: 'short', timeStyle: 'short' });
  // NSH's Intl formats dateStyle/timeStyle with the system locale even when the app is set to Chinese.
  if (!/^zh(?:[-_]|$)/i.test(tag)) return (time: number) => formatter.format(time);
  const two = (value: number) => String(value).padStart(2, '0');
  return (time: number) => {
    const date = new Date(time);
    return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${two(date.getHours())}:${two(date.getMinutes())}`;
  };
}

/** Each authority settles independently: one failed domain must not erase successful results. */
export function createProjectsSearchController(focusDirectory: () => string | undefined) {
  const operations = createPageOperations();
  const term = signal(''), sessions = signal<SearchSession[]>([]), messages = signal<SearchMessage[]>([]), files = signal<SearchFile[]>([]);
  const pending = signal<Domain[]>([]), errors = signal<Partial<Record<Domain, string>>>({});
  let revision = 0, alive = true, fileDirectory: string | undefined;
  const current = () => alive && operations.current();
  operations.onRetire(() => { revision++; pending.set([]); });
  async function search(value: string) {
    if (!current()) return;
    const lane = operations.capture(), request = lane.request;
    const query = value.trim(), changedQuery = query !== term();
    const sequence = ++revision, directory = focusDirectory()?.trim();
    const valid = () => alive && lane.current() && sequence === revision;
    if (changedQuery) { sessions.set([]); messages.set([]); files.set([]); }
    if (directory !== fileDirectory) files.set([]);
    fileDirectory = directory;
    term.set(query); errors.set({}); pending.set(query ? directory ? ['sessions', 'messages', 'files'] : ['sessions', 'messages'] : ['sessions']);
    if (!query) { messages.set([]); files.set([]); }
    else if (!directory) files.set([]);
    async function settle(domain: Domain, work: () => Promise<void>) {
      try { await work(); }
      catch (failure) { if (valid()) errors.set({ ...errors(), [domain]: String(failure) }); }
      finally { if (valid()) pending.set(pending().filter(item => item !== domain)); }
    }
    const title = settle('sessions', async () => {
      const hits = searchSessionsFrom(await request(`/api/session?parentID=null&limit=30&order=desc${query ? `&search=${encodeURIComponent(query)}` : ''}`));
      if (valid()) sessions.set(hits);
    });
    const content = query ? settle('messages', async () => {
      const hits = searchMessagesFrom(await request(`/api/yuri/content-search?q=${encodeURIComponent(query)}&limit=30`));
      if (valid()) messages.set(hits);
    }) : Promise.resolve();
    // The current Focus is the only file-search scope. Never enumerate all project paths.
    const find = query && directory ? settle('files', async () => {
      const hits = searchFilesFrom(await request(`/api/fs/find?location%5Bdirectory%5D=${encodeURIComponent(directory)}&query=${encodeURIComponent(query)}&limit=40&type=file`), directory);
      if (valid() && focusDirectory()?.trim() === directory) files.set(hits);
    }) : Promise.resolve();
    await Promise.all([title, content, find]);
  }
  function cancel() { revision++; pending.set([]); }
  function dispose() { alive = false; cancel(); }
  cleanup(dispose);
  return { term, sessions, messages, files, pending, errors, current, search, cancel, dispose };
}

export interface ProjectsSearchProps {
  /** Main owns the complete available command/settings inventory and actual route actions. */
  commands: ProjectSearchCommand[];
  /** Undefined when no chat/project Focus is known; files are then not searched. */
  focusDirectory?: string;
  /** Host catalog only; no per-project filesystem enumeration. Defaults to the root snapshot. */
  projects?: Project[];
  /** Like Web handleOpenProject: main opens the unsent draft for this project/path. */
  onOpenProject?: (project: Project) => void;
  remoteProjects?: boolean;
  active?: boolean;
  onOpenChat: (target: ChatTarget, options?: { messageID?: string }) => void;
  onOpenFile: (directory: string, path: string) => void;
  onBack: () => void;
}

export function ProjectsSearchPage(props: ProjectsSearchProps) {
  const controller = createProjectsSearchController(() => props.focusDirectory), input = signal('');
  const remote = createRemoteProjectsList(() => props.remoteProjects === true && props.active !== false);
  const remoteResults = signal<Awaited<ReturnType<typeof remote.search>>>([]), remotePending = signal(false);
  const expanded = signal<SearchGroup[]>([]);
  const category = signal<SearchCategory>('all');
  let list: ListRef | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let remoteRevision = 0;
  async function search(value: string) {
    const revision = ++remoteRevision;
    void controller.search(value);
    if (!value.trim() || !remote.current()) return;
    remotePending.set(true);
    const results = await remote.search(value);
    if (revision !== remoteRevision) return;
    remoteResults.set(results); remotePending.set(false);
  }
  effect(() => { const active = controller.current(); remote.current(); props.focusDirectory; untracked(() => { if (timer) clearTimeout(timer); if (active) void search(input()); }); });
  cleanup(() => { remoteRevision++; if (timer) clearTimeout(timer); });
  function select(work: () => void) { remoteRevision++; if (timer) clearTimeout(timer); controller.cancel(); work(); }
  const groups = computed(() => {
    const settledQuery = controller.current() && input().trim() === controller.term();
    return projectSearchGroups({ query: input(), commands: props.commands, projects: props.onOpenProject ? props.projects ?? app.projects() : [], sessions: settledQuery ? controller.sessions() : [], messages: settledQuery ? controller.messages() : [], files: settledQuery ? controller.files().filter(row => row.directory === props.focusDirectory?.trim()) : [] });
  });
  const visibleErrors = computed(() => controller.current() && controller.term() === input().trim() ? controller.errors() : {});
  const labels = computed(() => ({ all: t('commandPalette.filter.all'), commands: t('settings.page.commands.title'), settings: t('settings.view.home.title'), sessions: t('layout.mainTab.chat'), files: t('layout.mainTab.files'), projects: t('sessions.sidebar.projectsTitle') }));
  const projectPaths = computed(() => (props.projects ?? app.projects()).flatMap(project =>
    getWorkspacePaths(project).map(path => ({ project, path })),
  ).sort((a, b) => b.path.length - a.path.length));
  const ranked = computed(() => {
    const value = groups();
    const items: SearchRow[] = [
      ...value.sessions.map(({ session, hit }): SearchRow => {
        const directory = hit?.directory || session.directory;
        const path = normalizePath(directory) ?? '';
        const project = projectPaths().find(entry => path === entry.path || path.startsWith(entry.path.endsWith('/') ? entry.path : `${entry.path}/`))?.project;
        const time = hit?.createdAt ?? session.updated;
        return {
          group: 'sessions', key: hit ? `message:${session.id}:${hit.messageID}` : `session:${session.id}`,
          title: hit?.title || session.title || t('commandPalette.session.untitled'), time: time > 0 ? time : undefined,
          project, projectLabel: project?.name || nameOf(project?.path || directory),
          detail: hit?.snippet.replace(/\s+/g, ' '),
          speaker: hit ? t(hit.role === 'user' ? 'commandPalette.message.user' : 'commandPalette.message.assistant') : undefined,
          select: () => props.onOpenChat({ kind: 'session', id: session.id, title: hit?.title || session.title, directory }, hit ? { messageID: hit.messageID } : undefined),
        };
      }),
      ...remoteResults().map(({ target, draft }): SearchRow => ({
        group: 'sessions', key: JSON.stringify([target.hubId, target.hostId, target.instanceId, target.directory, target.sessionId]),
        title: target.title || t('commandPalette.session.untitled'), projectLabel: `${draft.project.name} · ${draft.hostLabel}`,
        select: () => props.onOpenChat({ kind: 'session', id: target.sessionId, title: target.title, directory: target.directory, remote: draft.remote, remoteProject: draft }),
      })),
      ...[...value.commands, ...value.settings].map((command): SearchRow => ({ group: command.group, key: `command:${command.id}`, title: command.title, detail: `${command.title} ${command.keywords ?? ''}`, select: command.onSelect })),
      ...value.files.map((file): SearchRow => ({ group: 'files', key: `file:${file.directory}:${file.path}`, title: nameOf(file.path), detail: file.path, select: () => props.onOpenFile(file.directory, file.path) })),
      ...value.projects.map((project): SearchRow => ({ group: 'projects', key: `project:${project.id}`, title: project.name || nameOf(project.path), detail: project.path, select: () => props.onOpenProject?.(project) })),
    ];
    const rows = rankCommandPaletteResults(items, input());
    const counts = { all: rows.length, sessions: 0, commands: 0, settings: 0, projects: 0, files: 0 };
    for (const row of rows) counts[row.group]++;
    return { rows, counts };
  });
  const rows = computed(() => {
    const selected = category(), source = ranked().rows;
    const groups = new Map<SearchGroup, SearchRow[]>();
    for (const row of source) {
      if (selected !== 'all' && row.group !== selected) continue;
      const entries = groups.get(row.group) ?? [];
      if (!groups.has(row.group)) groups.set(row.group, entries);
      entries.push(row);
    }
    const visible = new Set<SearchRow>(), footers: SearchRow[] = [];
    for (const [group, entries] of groups) {
      const preview = previewSearchGroup(entries, input(), expanded().includes(group));
      for (const row of preview.visible) visible.add(row);
      if (preview.remaining) footers.push({ group, key: `more:${group}`, title: t('commandPalette.group.showMore', { count: preview.remaining }), detail: labels()[group], select: () => expanded.set([...expanded(), group]) });
    }
    return [...source.filter(row => visible.has(row)), ...footers];
  });
  const pattern = computed(() => searchPattern(input()));
  const markColor = computed(() => {
    const color = nativeAppearance.current()?.webTheme?.[colorScheme()]?.colors.primary.base;
    const hex = color?.match(/^#([\da-f]{6})$/i)?.[1];
    return hex ? `#${hex}47` : String(token('accent'));
  });
  const marked = (value: string) => searchMarks(value, pattern(), markColor());
  const timeFormat = computed(() => searchTimeFormatter(language() === 'system' ? locale() : language()));
  const material = computed(() => platform.os === 'android' ? androidFlatSurface() : projectHomeControl(colorScheme() === 'dark'));
  const active = () => props.active !== false && lifecycle() === 'active';
  const busy = () => controller.term() !== input().trim() || controller.pending().length > 0 || remotePending();
  function activate(row: SearchRow) {
    if (row.key.startsWith('more:')) row.select();
    else select(row.select);
  }
  function changeInput(value: string) {
    remoteRevision++; remoteResults.set([]); remotePending.set(false);
    input.set(value); expanded.set([]); controller.cancel(); list?.scrollToOffset({ offset: 0, animated: false });
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { void search(input()); }, 250);
  }
  function submitSearch() {
    if (!active() || busy()) return;
    const first = rows()[0];
    if (first) activate(first);
  }
  const hint = () => t('commandPalette.input.placeholder');
  const label = () => t('commandPalette.title');
  const hasNativeSearch = platform.os === 'ios' && host.params.nativeProjectsSearch === true;
  const nativeBack = hasFixedNavigationBack();
  return <NavPage title={t('commandPalette.title')} headerVisible={false} class="flex-1 bg-background"
    fixedBack={{ id: 'projects-search-back', onPress: props.onBack }}>
    <View style={{ paddingTop: safeArea().top }}>
      <View class="flex-row items-center gap-[9px] mb-1.5" style={{ paddingLeft: nativeBack ? safeArea().left + 16 : Math.max(18, safeArea().left), paddingRight: Math.max(18, safeArea().right) }}>
        <If when={!nativeBack} else={<View class="size-11 shrink-0" />}><Button testID="projects-search-back" accessibilityLabel={t('header.actions.backAria')} class="size-11 rounded-full items-center justify-center" style={material()} onPress={props.onBack}>
          <Icon name="arrow-left-s" size={20} />
        </Button></If>
        {hasNativeSearch ? <NativeProjectsSearch class="h-11 flex-1 min-w-0" active={active()} dark={colorScheme() === 'dark'}
          hint={hint()} label={label()} onChange={event => { if (active()) changeInput(event.value); }} onSubmit={submitSearch} />
          : <View class="h-11 flex-1 flex-row items-center gap-[9px] px-3.5 rounded-full" style={material()}>
            <Icon name="search" size={18} color={String(token('muted-foreground'))} />
            <Input testID="projects-global-search" class="h-11 flex-1 text-foreground android:placeholder:text-foreground/70" style={{ fontSize: 15, padding: 0, borderWidth: 0, backgroundColor: 'transparent', caretColor: token('foreground') }} value={input()} placeholder={hint()} accessibilityLabel={label()} autoFocus autoCapitalize="none" autoCorrect={false} autoComplete="off" returnKeyType="search" submitBehavior="submit" onSubmit={submitSearch} onChange={event => changeInput(event.value)} />
          </View>}
      </View>
      <Scroll horizontal style={{ height: 40, flexGrow: 0 }} contentClass="flex-row items-center gap-1" contentStyle={{ paddingLeft: Math.max(18, safeArea().left), paddingRight: Math.max(18, safeArea().right) }} keyboardShouldPersistTaps="always" scrollbar={false}>
        <Each of={categories}>{key => <Button testID={`projects-search-category-${key()}`} class="h-[34px] min-w-[44px] px-2.5 rounded-[9px] flex-row items-center justify-center gap-1 selected:bg-accent" hitSlop={{ top: 5, bottom: 5 }} selected={key() === category()} onPress={() => {
          category.set(key()); list?.scrollToOffset({ offset: 0, animated: false });
        }}>
          <Text class={key() === category() ? 'text-foreground font-medium' : 'text-muted-foreground font-medium'} style={{ fontSize: 11 }}>{labels()[key()]}</Text>
          <If when={!busy() && ranked().counts[key()] > 0}><Text class="text-muted-foreground" style={{ fontSize: 10, fontVariant: 'tabular-nums' }}>{ranked().counts[key()]}</Text></If>
        </Button>}</Each>
      </Scroll>
      <If when={Object.keys(visibleErrors()).length > 0}><View class="px-4 gap-1">
        <Each of={Object.keys(visibleErrors())}>{domain => <Text role="alert" class="text-xs text-destructive">{t(domain() === 'sessions' ? 'commandPalette.error.sessions' : domain() === 'messages' ? 'commandPalette.error.messages' : 'commandPalette.error.files')}</Text>}</Each>
        <Button testID="projects-search-retry" class={quiet} onPress={() => { if (timer) clearTimeout(timer); void controller.search(input()); }}><Text class="text-foreground">{t('layout.browserProvider.retry')}</Text></Button>
      </View></If>
    </View>
    <List testID="projects-search-results" ref={node => { list = node; }} class="flex-1" style={{ marginTop: 7, marginHorizontal: 9 }} contentInset={{ bottom: safeArea().bottom + 12 }} keyboardShouldPersistTaps="always" each={rows()} keyExtractor={row => row.key}
      empty={() => <View class="py-8 items-center"><If when={!busy() && Object.keys(visibleErrors()).length === 0}><Text class="text-xs text-muted-foreground">{t('commandPalette.empty.noResults')}</Text></If></View>}>{(row, index) => {
      const more = () => row().key.startsWith('more:');
      const session = () => row().group === 'sessions' && !more();
      const detail = () => more() || row().group === 'files' || row().group === 'projects' ? row().detail
        : category() === 'all' ? labels()[row().group] : undefined;
      return <View class="pb-0.5"><Button testID={`projects-search-${row().key}`} class={`min-h-[44px] rounded-[11px] px-3 py-1.5 gap-2 flex-row items-center active:bg-accent ${index() === 0 ? 'bg-accent/40' : ''}`} onPress={() => activate(row())}>
        <If when={session()} else={<View class="min-w-0 flex-1 flex-row items-baseline gap-2">
          <Text class="text-foreground" style={{ minWidth: 0, flexShrink: 1, fontSize: 13, numberOfLines: 1 }}>{more() ? row().title : marked(row().title)}</Text>
          <If when={!!detail()}><Text class="text-muted-foreground/65" style={{ flex: 1, fontSize: 11, numberOfLines: 1 }}>{more() ? detail() : marked(detail()!)}</Text></If>
        </View>}>
          <View class="min-w-0 flex-1">
            <View class="flex-row items-baseline gap-2">
              <Text class="text-foreground font-medium" style={{ minWidth: 0, flexShrink: 1, fontSize: 13, numberOfLines: 1 }}>{marked(row().title)}</Text>
              <If when={row().time !== undefined}><Text class="text-muted-foreground" style={{ maxWidth: '50%', fontSize: 10, fontVariant: 'tabular-nums', numberOfLines: 1 }}>{timeFormat()(row().time!)}</Text></If>
            </View>
            <If when={!!row().detail}><Text class="mt-0.5 text-muted-foreground" style={{ fontSize: 12, lineHeight: 17, numberOfLines: 2 }}>{row().speaker ? `${row().speaker}: ` : ''}{marked(row().detail ?? '')}</Text></If>
          </View>
          <View class="flex-row items-center justify-end gap-1" style={{ width: '22%', maxWidth: 76 }}>
            <If when={!!row().project?.iconImage}><NativeProjectIcon project={row().project} active={controller.current()} size={12} fallback={null} /></If>
            <Text class="text-muted-foreground" style={{ minWidth: 0, flexShrink: 1, fontSize: 11, numberOfLines: 1, textAlign: 'right' }}>{row().projectLabel}</Text>
          </View>
        </If>
      </Button></View>;
    }}</List>
  </NavPage>;
}
