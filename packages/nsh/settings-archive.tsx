import { computed, platform, Scroll, Text, View } from 'nsh';
import { Button, Input, TextView } from 'nsh/base';
import { t } from './i18n';
import { Icon } from './Icon';
import { nativeChatTextStyle, nativeCodeTextViewStyles, nativeDensity } from './appearance';
import { messagesFrom, record, text, type Message, type Row } from './model';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import {
  createStore,
  SettingsActionButton,
  SettingsFeedback,
  SettingsGroup,
  SettingsHeaderIconButton,
  SettingsPageActions,
  SettingsRow,
  SettingsSpinner,
  settingsCardStyle,
  settingsPageContent,
  settingsPageLifetime,
  settingsPalette,
  settingsType,
  type SettingsOperation,
} from './settings-controls';
import { createSettingsArchiveRestore, readArchivePage, settingsObject, settingsRows, visibleArchivedSettingsSession } from './settings-protocol';
import {
  DESKTOP_BUTTON_ACTIVE_STYLE,
  desktopButtonHoverStyle,
  desktopButtonStyle,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopIconButtonHoverStyle,
  desktopIconButtonStyle,
} from './desktop-theme';

const pad2 = (n: number) => String(n).padStart(2, '0');
const MIN_DISPLAY_EPOCH_MS = 946_684_800_000; // 2000-01-01T00:00:00Z

function normalizeTimestamp(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num < 10_000_000_000 ? num * 1000 : num;
}

function sessionTimestamp(session: Row): number {
  const time = record(session.time);
  return (
    normalizeTimestamp(time.archived) ||
    normalizeTimestamp(time.settled) ||
    normalizeTimestamp(time.updated) ||
    normalizeTimestamp(time.created) ||
    normalizeTimestamp(session.archivedAt) ||
    normalizeTimestamp(session.updated)
  );
}

function formatCompactDateTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < MIN_DISPLAY_EPOCH_MS) return '';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const datePart = date.getFullYear() === now.getFullYear()
    ? `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    : `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  return `${datePart} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatArchivePath(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/^\/Users\/[^/]+(?=\/|$)/, '~')
    .replace(/^\/home\/[^/]+(?=\/|$)/, '~')
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, '~');
}

function shortSessionTag(session: Row): string {
  const id = text(session.id).trim();
  if (!id) return '';
  const tail = id.replace(/^ses_/, '').slice(-6);
  return tail ? `#${tail}` : '';
}

export function SettingsArchive(props: SettingsCallbacks & SettingsRoute) {
  const isDesktop = () => platform?.desktop === true;
  const state = settingsPageLifetime(), initial = state.operation();
  const [s, setS] = createStore({
    sessions: [] as Row[],
    cursor: null as string | null,
    selected: {} as Row,
    messages: [] as Message[],
    messageCursor: null as string | null,
    selectedProject: !props.entity && props.target === 'archive-project' && props.directory ? props.directory : null as string | null,
    query: '',
    restoringId: null as string | null,
  });
  const restoreArchive = createSettingsArchiveRestore(
    initial?.request ?? (async () => { throw new Error('Runtime changed'); }),
    initial?.current ?? (() => false),
  );
  state.observeOperation(op => {
    restoreArchive.replaceLane(op);
    if (op) void load(false, op);
  });

  const directory = (session: Row) => text(record(session.location).directory) || text(session.directory);
  const projectLabel = (path: string) =>
    path.split(/[\\/]/).filter(Boolean).at(-1) || path || t('settings.yuri.archivedSessions.otherProjects');
  const sessionTitle = (session: Row) => text(session.title).trim() || t('sessions.sidebar.session.untitled');

  const load = (older = false, op: SettingsOperation | null = state.operation()) => !op?.current() ? Promise.resolve() : state.perform(async lane => {
    if (props.entity) {
      if (!older) {
        const res = settingsObject(await lane.request(`/api/session/${encodeURIComponent(props.entity)}${props.directory ? `?directory=${encodeURIComponent(props.directory)}` : ''}`));
        if (!lane.current()) return;
        setS('selected', settingsObject(res.data ?? res));
      }
      const page = messagesFrom(
        await lane.request(`/api/session/${encodeURIComponent(props.entity)}/message?limit=20&directory=${encodeURIComponent(directory(s.selected()))}${older && s.messageCursor() ? `&cursor=${encodeURIComponent(s.messageCursor() || '')}` : '&order=desc'}`),
        false,
      );
      if (!lane.current()) return;
      setS({
        messages: older ? [...page.messages.filter(i => !s.messages().some(p => p.id === i.id)), ...s.messages()] : page.messages,
        messageCursor: page.cursor,
      });
    } else {
      let cursor = older ? s.cursor() : null;
      const seen = new Set<string>();
      const merged = new Map((older ? s.sessions() : []).map(row => [row.id, row]));
      do {
        if (cursor) seen.add(cursor);
        const body = await readArchivePage(lane.request, cursor, true);
        if (!lane.current()) return;
        const next = text(record(body.cursor).next) || null;
        if (next && seen.has(next)) throw new Error('Repeated archive cursor');
        const before = merged.size;
        for (const row of settingsRows(body.data)) if (visibleArchivedSettingsSession(row)) merged.set(row.id, row);
        cursor = next;
        setS({ sessions: [...merged.values()], cursor });
        state.ready.set(true);
        if (merged.size > before && !s.query().trim() && (!s.selectedProject() || archivedByProject().has(s.selectedProject()!))) break;
      } while (cursor);
    }
    state.ready.set(true);
  }, op);
  void load();

  const restore = (session: Row, op: SettingsOperation | null = state.operation()) => !op?.current() ? Promise.resolve() : state.perform(async () => {
    const id = text(session.id) || null;
    setS('restoringId', id);
    try {
      await restoreArchive(session, props.target === 'settled');
    } catch {
      throw new Error(t('settings.yuri.archivedSessions.toast.restoreFailed'));
    } finally {
      setS('restoringId', null);
    }
    setS('sessions', s.sessions().filter(i => i.id !== session.id));
    state.notice.set(t('settings.yuri.archivedSessions.toast.restored'));
    if (props.entity) props.onBack();
  }, op);

  const archivedByProject = computed(() => {
    const groups = new Map<string, Row[]>();
    for (const session of s.sessions()) {
      const p = directory(session);
      const list = groups.get(p);
      if (list) list.push(session);
      else groups.set(p, [session]);
    }
    for (const list of groups.values()) {
      list.sort((a, b) => sessionTimestamp(b) - sessionTimestamp(a));
    }
    return groups;
  });

  const projects = computed(() =>
    [...archivedByProject().entries()]
      .sort((a, b) => sessionTimestamp(b[1][0] ?? {}) - sessionTimestamp(a[1][0] ?? {}))
      .map(([path]) => path),
  );

  const normalizedQuery = computed(() => s.query().trim().toLowerCase());
  const hasQuery = () => normalizedQuery().length > 0;

  const projectSessions = computed(() => {
    const rows = archivedByProject().get(s.selectedProject() ?? '') ?? [];
    const q = normalizedQuery();
    if (!q) return rows;
    return rows.filter(item => sessionTitle(item).toLowerCase().includes(q) || text(item.id).toLowerCase().includes(q));
  });

  const searchResults = computed(() => {
    const q = normalizedQuery();
    if (!q) return [];
    return [...s.sessions()]
      .filter(item => {
        const dir = directory(item);
        return (
          sessionTitle(item).toLowerCase().includes(q) ||
          text(item.id).toLowerCase().includes(q) ||
          projectLabel(dir).toLowerCase().includes(q) ||
          dir.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => sessionTimestamp(b) - sessionTimestamp(a));
  });

  /** Show a subtle short session tag only when multiple visible rows share the same title & displayed minute. */
  const duplicateTitleMinutes = (rows: readonly Row[]) => {
    const counts = new Map<string, number>();
    for (const row of rows) {
      const key = `${sessionTitle(row)}\0${formatCompactDateTime(sessionTimestamp(row))}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };

  const sessionMetaLine = (session: Row, dupCounts: ReadonlyMap<string, number>, includeProject: boolean) => {
    const parts: string[] = [];
    if (includeProject) parts.push(projectLabel(directory(session)));
    const stamp = formatCompactDateTime(sessionTimestamp(session));
    if (stamp) parts.push(stamp);
    const key = `${sessionTitle(session)}\0${stamp}`;
    if ((dupCounts.get(key) ?? 0) > 1) {
      const tag = shortSessionTag(session);
      if (tag) parts.push(tag);
    }
    return parts.join(' · ');
  };

  const openPreview = (session: Row) =>
    props.onOpen({ page: 'archived-sessions', entity: text(session.id), directory: directory(session),
      ...(Number(record(session.time).settled) > 0 && !record(session.time).archived ? { target: 'settled' } : {}) });

  const selectProject = (path: string) => setS({ selectedProject: path, query: '' });
  const backToProjects = () => setS({ selectedProject: null, query: '' });

  const palette = () => settingsPalette();
  const roleLabel = (role: string) =>
    role === 'user'
      ? t('contextSidebar.stats.user')
      : role === 'assistant'
        ? t('contextSidebar.stats.assistant')
        : role;

  const renderSearchBar = () => (
    <If when={s.sessions().length > 0}>
      <View
        testID="archived-sessions-search"
        class="flex-row items-center min-w-0"
        style={isDesktop()
          ? {
              height: 32,
              borderRadius: 8,
              borderWidth: 0.5,
              borderColor: desktopGlassDividerColor(),
              backgroundColor: desktopGlassInsetFill(),
              paddingHorizontal: 10,
              gap: 7,
            }
          : {
              height: 38,
              borderRadius: 11,
              backgroundColor: palette().inset,
              paddingHorizontal: 12,
              gap: 8,
            }}
      >
        <Icon name="search" size={isDesktop() ? 13 : 15} color={palette().secondaryLabel} />
        <Input
          testID="archived-sessions-search-input"
          class="flex-1 min-w-0 bg-transparent text-foreground"
          style={{
            ...nativeChatTextStyle('uiLabel'),
            fontSize: isDesktop() ? 12.5 : 14,
            height: isDesktop() ? 30 : 36,
            paddingHorizontal: 0,
            paddingVertical: 0,
            borderWidth: 0,
            color: palette().label,
            placeholderColor: palette().secondaryLabel,
          }}
          value={s.query()}
          onChange={e => {
            setS('query', e.value);
            if (e.value.trim() && s.cursor() && !state.busy()) void load(true);
          }}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={t('mobile.sessions.search.placeholder')}
          accessibilityLabel={t('mobile.sessions.search.placeholder')}
        />
        <If when={hasQuery()}>
          <Button
            testID="archived-sessions-search-clear"
            accessibilityLabel={t('settings.view.search.clear')}
            style={isDesktop()
              ? { ...desktopIconButtonStyle('ghost', 'sm'), width: 20, height: 20, borderRadius: 6 }
              : { width: 22, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center', backgroundColor: palette().inset }}
            hoverStyle={isDesktop() ? desktopIconButtonHoverStyle('ghost') : undefined}
            activeStyle={isDesktop() ? DESKTOP_BUTTON_ACTIVE_STYLE : undefined}
            onPress={() => setS('query', '')}
          >
            <Icon name="close" size={12} color={palette().secondaryLabel} />
          </Button>
        </If>
      </View>
    </If>
  );

  const renderSessionRows = (rows: () => Row[], includeProject: boolean) => {
    const dupCounts = computed(() => duplicateTitleMinutes(rows()));
    return (
      <Each of={rows()} key={item => `${directory(item)}:${text(item.id)}`}>
        {(session, i) => {
          const id = () => text(session().id);
          const meta = () => sessionMetaLine(session(), dupCounts(), includeProject);
          const isRestoring = () => s.restoringId() === id();
          const rowDisabled = () => state.busy();
          return (
            <SettingsRow layout="flush" separated={i() > 0} dividerInset={isDesktop() ? 0 : nativeDensity().settings.dividerInset}>
              <View
                testID={`archived-session-row-${id()}`}
                class="flex-row items-center min-w-0"
                style={{
                  paddingHorizontal: isDesktop() ? 14 : nativeDensity().settings.row.paddingHorizontal,
                  paddingVertical: isDesktop() ? 9 : 11,
                  gap: isDesktop() ? 12 : 10,
                }}
                hoverStyle={isDesktop() ? { backgroundColor: palette().rowHover } : undefined}
              >
                <Button
                  class="flex-1 min-w-0 flex-col items-start active:opacity-70"
                  style={{ gap: 2 }}
                  accessibilityLabel={sessionTitle(session())}
                  onPress={() => openPreview(session())}
                >
                  <Text
                    style={{
                      ...settingsType('label'),
                      fontSize: isDesktop() ? 13.5 : undefined,
                      lineHeight: isDesktop() ? 19 : 20,
                      fontWeight: '500',
                      color: palette().label,
                      numberOfLines: isDesktop() ? 1 : 2,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {sessionTitle(session())}
                  </Text>
                  <If when={!!meta()}>
                    <View class="flex-row items-center min-w-0" style={{ gap: 4 }}>
                      <Icon name="time" size={11} color={palette().secondaryLabel} opacity={0.8} />
                      <Text
                        style={{
                          ...settingsType('helper'),
                          fontSize: 11.5,
                          lineHeight: 15,
                          color: palette().secondaryLabel,
                          fontVariant: ['tabular-nums'],
                          numberOfLines: 1,
                          textOverflow: 'ellipsis',
                        }}
                      >
                        {meta()}
                      </Text>
                    </View>
                  </If>
                </Button>
                <View class="shrink-0 flex-row items-center" style={{ gap: 6 }}>
                  <If
                    when={isDesktop()}
                    else={() => (
                      <>
                        <SettingsActionButton
                          compact
                          label={t('settings.yuri.archivedSessions.actions.preview')}
                          onPress={() => openPreview(session())}
                        />
                        <SettingsActionButton
                          compact
                          disabled={rowDisabled()}
                          spinning={isRestoring()}
                          label={t('settings.yuri.archivedSessions.actions.restore')}
                          onPress={() => { void restore(session()); }}
                        />
                      </>
                    )}
                  >
                    <Button
                      testID={`archived-session-preview-${id()}`}
                      accessibilityLabel={t('settings.yuri.archivedSessions.actions.preview')}
                      style={{
                        ...desktopButtonStyle('ghost', 'sm'),
                        height: 26,
                        paddingHorizontal: 8,
                        gap: 4,
                      }}
                      hoverStyle={desktopButtonHoverStyle('ghost')}
                      activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                      onPress={() => openPreview(session())}
                    >
                      <Icon name="eye" size={12.5} color={palette().secondaryLabel} />
                      <Text style={{ fontSize: 12, fontWeight: '500', color: palette().secondaryLabel }}>
                        {t('settings.yuri.archivedSessions.actions.preview')}
                      </Text>
                    </Button>
                    <Button
                      testID={`archived-session-restore-${id()}`}
                      accessibilityLabel={t('settings.yuri.archivedSessions.actions.restore')}
                      disabled={rowDisabled()}
                      style={{
                        ...desktopButtonStyle('secondary', 'sm'),
                        height: 26,
                        paddingHorizontal: 9,
                        gap: 4,
                        opacity: rowDisabled() ? 0.45 : 1,
                      }}
                      hoverStyle={rowDisabled() ? undefined : desktopButtonHoverStyle('secondary')}
                      activeStyle={rowDisabled() ? undefined : DESKTOP_BUTTON_ACTIVE_STYLE}
                      onPress={() => { void restore(session()); }}
                    >
                      <If when={isRestoring()} else={() => <Icon name="inbox-unarchive" size={12.5} color={palette().label} />}>
                        <SettingsSpinner size={12} color={palette().label} />
                      </If>
                      <Text style={{ fontSize: 12, fontWeight: '500', color: palette().label }}>
                        {t('settings.yuri.archivedSessions.actions.restore')}
                      </Text>
                    </Button>
                  </If>
                </View>
              </View>
            </SettingsRow>
          );
        }}
      </Each>
    );
  };

  const renderEmptyState = (message: string) => (
    <View
      class="items-center justify-center"
      style={{ paddingVertical: isDesktop() ? 48 : 36, paddingHorizontal: 20, gap: 10 }}
    >
      <View
        class="items-center justify-center"
        style={{
          width: 40,
          height: 40,
          borderRadius: 12,
          backgroundColor: isDesktop() ? desktopGlassInsetFill() : palette().inset,
        }}
      >
        <Icon name="archive" size={19} color={palette().secondaryLabel} opacity={0.85} />
      </View>
      <Text style={{ ...settingsType('helper'), fontSize: 13, color: palette().secondaryLabel, textAlign: 'center' }}>
        {message}
      </Text>
    </View>
  );

  return (
    <Scroll class="flex-1" contentStyle={settingsPageContent()}>
      <If when={!!props.entity}>
        <SettingsPageActions register={props.registerHeader}>
          <SettingsHeaderIconButton
            testID="archived-session-restore"
            placement={props.registerHeader ? 'navigation' : 'sheet'}
            accessibilityLabel={t('settings.yuri.archivedSessions.actions.restore')}
            disabled={state.busy() || !state.ready()}
            onPress={() => { void restore(s.selected()); }}
          >
            <Icon name="inbox-unarchive" size={platform?.desktop ? 15 : 20} />
          </SettingsHeaderIconButton>
        </SettingsPageActions>
      </If>

      <SettingsFeedback state={state} />

      <If when={!state.ready() && state.busy()}>
        <View class="flex-row items-center justify-center" style={{ paddingVertical: 40, gap: 8 }}>
          <SettingsSpinner size={15} color={palette().secondaryLabel} />
          <Text style={{ ...settingsType('helper'), fontSize: 13, color: palette().secondaryLabel }}>
            {t('settings.yuri.archivedSessions.dialog.loading')}
          </Text>
        </View>
      </If>

      {/* List & Project Views */}
      <If when={!props.entity && (state.ready() || s.sessions().length > 0)}>
        {/* Project List View */}
        <If when={s.selectedProject() === null}>
          {renderSearchBar()}
          <If when={hasQuery()}>
            <If
              when={searchResults().length > 0}
              else={() => renderEmptyState(t('commandPalette.empty.noResults'))}
            >
              <SettingsGroup
                label={t(
                  searchResults().length === 1
                    ? 'settings.yuri.archivedSessions.dialog.sessionCountSingle'
                    : 'settings.yuri.archivedSessions.dialog.sessionCountPlural',
                  { count: searchResults().length },
                )}
              >
                {renderSessionRows(searchResults, true)}
              </SettingsGroup>
            </If>
          </If>
          <If when={!hasQuery() && projects().length > 0}>
            <SettingsGroup description={t('settings.yuri.archivedSessions.dialog.description')}>
              <Each of={projects()} key={p => p}>
                {(p, i) => {
                  const count = () => archivedByProject().get(p())?.length ?? 0;
                  const latestStamp = () => formatCompactDateTime(sessionTimestamp(archivedByProject().get(p())?.[0] ?? {}));
                  const compactPath = () => formatArchivePath(p());
                  return (
                    <SettingsRow layout="flush" separated={i() > 0} dividerInset={isDesktop() ? 0 : nativeDensity().settings.navigationDividerInset}>
                      <Button
                        class="flex-row items-center min-w-0 active:bg-accent"
                        style={{
                          paddingHorizontal: isDesktop() ? 14 : nativeDensity().settings.row.paddingHorizontal,
                          paddingVertical: isDesktop() ? 10 : 11,
                          gap: 11,
                        }}
                        hoverStyle={isDesktop() ? { backgroundColor: palette().rowHover } : undefined}
                        accessibilityLabel={projectLabel(p())}
                        onPress={() => selectProject(p())}
                      >
                        <View
                          accessible={false}
                          class="shrink-0 items-center justify-center"
                          style={{
                            width: isDesktop() ? 28 : 32,
                            height: isDesktop() ? 28 : 32,
                            borderRadius: isDesktop() ? 7 : 8,
                            backgroundColor: isDesktop() ? desktopGlassInsetFill() : palette().inset,
                          }}
                        >
                          <Icon name="folder-3" size={isDesktop() ? 15 : 16} color={palette().secondaryLabel} />
                        </View>
                        <View class="flex-1 min-w-0" style={{ gap: 2 }}>
                          <Text
                            style={{
                              ...settingsType('label'),
                              fontSize: isDesktop() ? 13.5 : undefined,
                              lineHeight: isDesktop() ? 19 : 20,
                              fontWeight: '500',
                              color: palette().label,
                              numberOfLines: 1,
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {projectLabel(p())}
                          </Text>
                          <If when={!!compactPath()}>
                            <Text
                              style={{
                                ...settingsType('helper'),
                                fontSize: 11.5,
                                lineHeight: 15,
                                color: palette().secondaryLabel,
                                numberOfLines: 1,
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {compactPath()}
                            </Text>
                          </If>
                        </View>
                        <View class="shrink-0 flex-row items-center" style={{ gap: 8 }}>
                          <View class="items-end" style={{ gap: 1 }}>
                            <If when={!s.cursor()}>
                              <Text
                                style={{
                                  ...settingsType('helper'),
                                  fontSize: 12,
                                  lineHeight: 16,
                                  fontWeight: '500',
                                  color: palette().value,
                                  fontVariant: ['tabular-nums'],
                                }}
                              >
                                {t(
                                  count() === 1
                                    ? 'settings.yuri.archivedSessions.dialog.sessionCountSingle'
                                    : 'settings.yuri.archivedSessions.dialog.sessionCountPlural',
                                  { count: count() },
                                )}
                              </Text>
                            </If>
                            <If when={!!latestStamp()}>
                              <Text
                                style={{
                                  ...settingsType('helper'),
                                  fontSize: 11,
                                  lineHeight: 14,
                                  color: palette().secondaryLabel,
                                  opacity: 0.8,
                                  fontVariant: ['tabular-nums'],
                                }}
                              >
                                {latestStamp()}
                              </Text>
                            </If>
                          </View>
                          <Icon name="arrow-right-s" size={15} color={palette().chevron} />
                        </View>
                      </Button>
                    </SettingsRow>
                  );
                }}
              </Each>
            </SettingsGroup>
          </If>
          <If when={!hasQuery() && state.ready() && !s.sessions().length}>
            {renderEmptyState(t('settings.yuri.archivedSessions.dialog.empty'))}
          </If>
        </If>

        {/* Project Detail Archived Sessions View */}
        <If when={s.selectedProject() !== null}>
          <View class="flex-col min-w-0" style={{ gap: 10 }}>
            <View class="flex-row items-center justify-between min-w-0" style={{ gap: 10 }}>
              <Button
                testID="archived-sessions-back-to-projects"
                class="flex-row items-center shrink-0 active:opacity-70"
                style={isDesktop()
                  ? {
                      height: 28,
                      paddingLeft: 4,
                      paddingRight: 9,
                      borderRadius: 7,
                      gap: 3,
                    }
                  : { minHeight: 32, paddingRight: 8, gap: 3 }}
                hoverStyle={isDesktop() ? { backgroundColor: desktopGlassHoverFill() } : undefined}
                activeStyle={isDesktop() ? DESKTOP_BUTTON_ACTIVE_STYLE : undefined}
                onPress={backToProjects}
              >
                <Icon name="arrow-left-s" size={16} color={palette().secondaryLabel} />
                <Text style={{ fontSize: isDesktop() ? 12.5 : 14, fontWeight: '500', color: palette().secondaryLabel }}>
                  {t('settings.yuri.archivedSessions.dialog.backToProjects')}
                </Text>
              </Button>
              <If when={!s.cursor()}>
                <Text
                  style={{
                    ...settingsType('helper'),
                    fontSize: 12,
                    color: palette().secondaryLabel,
                    fontVariant: ['tabular-nums'],
                  }}
                >
                  {t(
                    projectSessions().length === 1
                      ? 'settings.yuri.archivedSessions.dialog.sessionCountSingle'
                      : 'settings.yuri.archivedSessions.dialog.sessionCountPlural',
                    { count: projectSessions().length },
                  )}
                </Text>
              </If>
            </View>

            <View class="flex-row items-center min-w-0" style={{ gap: 10, paddingHorizontal: 2 }}>
              <View
                accessible={false}
                class="shrink-0 items-center justify-center"
                style={{
                  width: isDesktop() ? 30 : 34,
                  height: isDesktop() ? 30 : 34,
                  borderRadius: 8,
                  backgroundColor: isDesktop() ? desktopGlassInsetFill() : palette().inset,
                }}
              >
                <Icon name="folder-3" size={isDesktop() ? 15 : 17} color={palette().secondaryLabel} />
              </View>
              <View class="flex-1 min-w-0" style={{ gap: 1 }}>
                <Text
                  style={{
                    ...settingsType('label'),
                    fontSize: isDesktop() ? 15 : 16,
                    lineHeight: 20,
                    fontWeight: '600',
                    color: palette().label,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                >
                  {projectLabel(s.selectedProject() ?? '')}
                </Text>
                <If when={!!formatArchivePath(s.selectedProject() ?? '')}>
                  <Text
                    style={{
                      ...settingsType('helper'),
                      fontSize: 11.5,
                      lineHeight: 15,
                      color: palette().secondaryLabel,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {formatArchivePath(s.selectedProject() ?? '')}
                  </Text>
                </If>
              </View>
            </View>

            {renderSearchBar()}

            <If
              when={projectSessions().length > 0}
              else={() => renderEmptyState(hasQuery() ? t('commandPalette.empty.noResults') : t('settings.yuri.archivedSessions.dialog.emptyProject'))}
            >
              <SettingsGroup>
                {renderSessionRows(projectSessions, false)}
              </SettingsGroup>
            </If>
          </View>
        </If>

        <If when={!!s.cursor()}>
          <View class="items-center" style={{ paddingTop: 4 }}>
            <SettingsActionButton
              compact
              disabled={state.busy()}
              spinning={state.busy()}
              label={t('sessions.scheduledTasks.history.loadMore')}
              onPress={() => { void load(true); }}
            />
          </View>
        </If>
      </If>

      {/* Archived Session Preview View */}
      <If when={!!props.entity && (state.ready() || s.messages().length > 0)}>
        <View
          class="flex-col min-w-0"
          style={{
            ...settingsCardStyle(12),
            paddingHorizontal: isDesktop() ? 16 : 14,
            paddingVertical: isDesktop() ? 13 : 12,
            gap: 6,
          }}
        >
          <Text
            style={{
              ...settingsType('label'),
              fontSize: isDesktop() ? 15.5 : 16,
              lineHeight: 22,
              fontWeight: '600',
              color: palette().label,
            }}
          >
            {sessionTitle(s.selected())}
          </Text>
          <View class="flex-row flex-wrap items-center" style={{ gap: 12 }}>
            <If when={!!directory(s.selected())}>
              <View class="flex-row items-center min-w-0" style={{ gap: 5 }}>
                <Icon name="folder-3" size={12.5} color={palette().secondaryLabel} />
                <Text
                  style={{
                    ...settingsType('helper'),
                    fontSize: 12,
                    color: palette().secondaryLabel,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                >
                  {projectLabel(directory(s.selected()))}
                </Text>
              </View>
            </If>
            <If when={!!formatCompactDateTime(sessionTimestamp(s.selected()))}>
              <View class="flex-row items-center" style={{ gap: 5 }}>
                <Icon name="time" size={12.5} color={palette().secondaryLabel} />
                <Text
                  style={{
                    ...settingsType('helper'),
                    fontSize: 12,
                    color: palette().secondaryLabel,
                    fontVariant: ['tabular-nums'],
                  }}
                >
                  {formatCompactDateTime(sessionTimestamp(s.selected()))}
                </Text>
              </View>
            </If>
          </View>
        </View>

        <If when={!!s.messageCursor()}>
          <View class="items-center">
            <SettingsActionButton
              compact
              disabled={state.busy()}
              spinning={state.busy()}
              label={t('sessions.scheduledTasks.history.loadMore')}
              onPress={() => { void load(true); }}
            />
          </View>
        </If>

        <View class="flex-col min-w-0" style={{ gap: 10 }}>
          <Each of={s.messages()} key={m => m.id}>
            {m => {
              const isUser = () => m().role === 'user';
              const msgTime = () => formatCompactDateTime(normalizeTimestamp(m().time?.created));
              return (
                <View
                  class="flex-col min-w-0"
                  style={{
                    ...(isUser() && isDesktop()
                      ? {
                          borderRadius: 12,
                          borderWidth: 0.5,
                          borderColor: desktopGlassDividerColor(),
                          backgroundColor: desktopGlassInsetFill(),
                        }
                      : settingsCardStyle(12)),
                    paddingHorizontal: isDesktop() ? 15 : 14,
                    paddingVertical: isDesktop() ? 12 : 11,
                    gap: 8,
                  }}
                >
                  <View class="flex-row items-center justify-between min-w-0" style={{ gap: 8 }}>
                    <View class="flex-row items-center min-w-0" style={{ gap: 6 }}>
                      <View
                        accessible={false}
                        class="shrink-0 items-center justify-center"
                        style={{
                          width: 20,
                          height: 20,
                          borderRadius: 6,
                          backgroundColor: isDesktop() ? desktopGlassInsetFill() : palette().inset,
                        }}
                      >
                        <Icon
                          name={isUser() ? 'user' : 'sparkling'}
                          size={12}
                          color={isUser() ? palette().label : palette().secondaryLabel}
                        />
                      </View>
                      <Text
                        style={{
                          ...settingsType('section'),
                          fontSize: 12,
                          fontWeight: '600',
                          color: isUser() ? palette().label : palette().secondaryLabel,
                        }}
                      >
                        {roleLabel(m().role)}
                      </Text>
                    </View>
                    <If when={!!msgTime()}>
                      <Text
                        style={{
                          ...settingsType('helper'),
                          fontSize: 11,
                          color: palette().secondaryLabel,
                          opacity: 0.8,
                          fontVariant: ['tabular-nums'],
                        }}
                      >
                        {msgTime()}
                      </Text>
                    </If>
                  </View>

                  <If when={!!m().text}>
                    <TextView markdown={m().text} class="text-foreground" styles={nativeCodeTextViewStyles()} selectable />
                  </If>

                  <If when={!!m().reasoning}>
                    <View
                      style={{
                        borderLeftWidth: 2,
                        borderLeftColor: isDesktop() ? desktopGlassDividerColor() : palette().divider,
                        paddingLeft: 10,
                      }}
                    >
                      <TextView markdown={m().reasoning} class="text-muted-foreground" styles={nativeCodeTextViewStyles()} selectable />
                    </View>
                  </If>

                  <If when={m().tools.length > 0}>
                    <View class="flex-row flex-wrap items-center" style={{ gap: 6, paddingTop: 2 }}>
                      <Each of={m().tools}>
                        {tool => (
                          <View
                            class="flex-row items-center"
                            style={{
                              paddingHorizontal: 8,
                              paddingVertical: 3,
                              borderRadius: 6,
                              gap: 4,
                              backgroundColor: isDesktop() ? desktopGlassInsetFill() : palette().inset,
                            }}
                          >
                            <Icon name="tools" size={11} color={palette().secondaryLabel} />
                            <Text style={{ fontSize: 11.5, color: palette().secondaryLabel }}>
                              {text(tool().tool)}{text(tool().status) ? ` · ${text(tool().status)}` : ''}
                            </Text>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
    </Scroll>
  );
}
