import { computed, platform, Scroll, Text, View } from 'nsh';
import { Button, TextView } from 'nsh/base';
import { t } from './i18n';
import { Icon } from './Icon';
import { nativeCodeTextViewStyles } from './appearance';
import { messagesFrom, record, text, type Message, type Row } from './model';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { createStore, SettingsActionButton, SettingsFeedback, SettingsGroup, SettingsPageActions, SettingsRow, SettingsValue, settingsPageContent, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { navigationIconActionClass } from './navigation-actions';
import { createSettingsArchiveRestore, settingsObject, settingsRows, visibleArchivedSettingsSession } from './settings-protocol';

export function SettingsArchive(props: SettingsCallbacks & SettingsRoute) {
  const state = settingsPageLifetime(), initial = state.operation();
  const [s, setS] = createStore({ sessions: [] as Row[], cursor: null as string | null, selected: {} as Row, messages: [] as Message[], messageCursor: null as string | null, selectedProject: null as string | null });
  const restoreArchive = createSettingsArchiveRestore(initial?.request ?? (async () => { throw new Error('Runtime changed'); }), initial?.current ?? (() => false));
  state.observeOperation(op => { restoreArchive.replaceLane(op); if (op) void load(false, op); });
  const directory = (session: Row) => text(record(session.location).directory) || text(session.directory);

  const load = (older = false, op: SettingsOperation | null = state.operation()) => !op?.current() ? Promise.resolve() : state.perform(async lane => {
    if (props.entity) {
      if (!older) {
        const res = settingsObject(await lane.request(`/api/session/${encodeURIComponent(props.entity)}${props.directory ? `?directory=${encodeURIComponent(props.directory)}` : ''}`));
        if (!lane.current()) return;
        setS('selected', settingsObject(res.data ?? res));
      }
      const page = messagesFrom(await lane.request(`/api/session/${encodeURIComponent(props.entity)}/message?limit=20&directory=${encodeURIComponent(directory(s.selected()))}${older && s.messageCursor() ? `&cursor=${encodeURIComponent(s.messageCursor() || '')}` : '&order=desc'}`), false);
      if (!lane.current()) return;
      setS({ messages: older ? [...page.messages.filter(i => !s.messages().some(p => p.id === i.id)), ...s.messages()] : page.messages, messageCursor: page.cursor });
    } else {
      const body = settingsObject(await lane.request(`/api/session?limit=100&archived=true${older && s.cursor() ? '&cursor=' + encodeURIComponent(s.cursor() || '') : ''}`));
      if (!lane.current()) return;
      const rows = settingsRows(body.data).filter(visibleArchivedSettingsSession);
      setS({ sessions: older ? [...s.sessions(), ...rows.filter(i => !s.sessions().some(p => p.id === i.id))] : rows, cursor: text(record(body.cursor).next) || null });
    }
    state.ready.set(true);
  }, op);
  void load();
  const restore = (session: Row, op: SettingsOperation | null = state.operation()) => !op?.current() ? Promise.resolve() : state.perform(async () => {
    try { await restoreArchive(session); } catch { throw new Error(t('settings.yuri.archivedSessions.toast.restoreFailed')); }
    setS('sessions', s.sessions().filter(i => i.id !== session.id));
    state.notice.set(t('settings.yuri.archivedSessions.toast.restored'));
    if (props.entity) props.onBack();
  }, op);

  const archivedByProject = computed(() => {
    const groups = new Map<string, Row[]>();
    for (const session of s.sessions()) { const p = directory(session); groups.set(p, [...(groups.get(p) ?? []), session]); }
    return groups;
  });
  const projects = () => [...archivedByProject().keys()];
  const projectLabel = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) || path || t('settings.yuri.archivedSessions.otherProjects');
  const projectSessions = () => archivedByProject().get(s.selectedProject() ?? '') ?? [];

  return <Scroll class="flex-1" contentStyle={settingsPageContent()}>
    <If when={!!props.entity}>
      <SettingsPageActions register={props.registerHeader}><Button testID="archived-session-restore" class={navigationIconActionClass(props.registerHeader ? 'navigation' : 'sheet')} accessibilityLabel={t('settings.yuri.archivedSessions.actions.restore')} disabled={state.busy() || !state.ready()} onPress={() => { void restore(s.selected()); }}><Icon name="inbox-unarchive" size={20} /></Button></SettingsPageActions>
      <Text class="text-foreground">{text(s.selected().title)}</Text>
    </If>
    <SettingsFeedback state={state} />
    <If when={!props.entity}>
      <If when={s.selectedProject() === null && projects().length > 0}><SettingsGroup description={t('settings.yuri.archivedSessions.dialog.description')}>
        <Each of={projects()}>{(p, i) => {
          const count = () => archivedByProject().get(p())?.length ?? 0;
          return <Button class={platform?.desktop === true ? 'hover:bg-accent active:bg-accent' : 'active:bg-accent'} accessibilityLabel={projectLabel(p())} onPress={() => setS('selectedProject', p())}>
            <SettingsRow separated={i() > 0} label={projectLabel(p())} description={p() || undefined}>
              <If when={!s.cursor()}><SettingsValue numeric>{t(count() === 1 ? 'settings.yuri.archivedSessions.dialog.sessionCountSingle' : 'settings.yuri.archivedSessions.dialog.sessionCountPlural', { count: count() })}</SettingsValue></If>
              <Icon name="arrow-right-s" size={16} />
            </SettingsRow>
          </Button>;
        }}</Each>
      </SettingsGroup></If>
      <If when={s.selectedProject() !== null}>
        <View class="items-start"><SettingsActionButton label={t('settings.yuri.archivedSessions.dialog.backToProjects')} onPress={() => setS('selectedProject', null)} /></View>
        <SettingsGroup label={projectLabel(s.selectedProject() ?? '')}>
          <If when={!projectSessions().length}><SettingsRow description={t('settings.yuri.archivedSessions.dialog.emptyProject')} /></If>
          <Each of={projectSessions()}>{(session, i) => <SettingsRow separated={i() > 0} layout="stacked" label={text(session().title) || t('sessions.sidebar.session.untitled')} description={directory(session()) || undefined}>
            <View class="flex-row flex-wrap gap-2">
              <SettingsActionButton label={t('settings.yuri.archivedSessions.actions.preview')} onPress={() => props.onOpen({ page: 'archived-sessions', entity: text(session().id), directory: directory(session()) })} />
              <SettingsActionButton disabled={state.busy()} label={t('settings.yuri.archivedSessions.actions.restore')} onPress={() => { void restore(session()); }} />
            </View>
          </SettingsRow>}</Each>
        </SettingsGroup>
      </If>
      <If when={!!s.cursor()}><SettingsActionButton disabled={state.busy()} label={t('sessions.scheduledTasks.history.loadMore')} onPress={() => { void load(true); }} /></If>
      <If when={s.selectedProject() === null && state.ready() && !s.sessions().length}><Text class="text-muted-foreground">{t('settings.yuri.archivedSessions.dialog.empty')}</Text></If>
    </If>
    <If when={!!props.entity}>
      <If when={!!s.messageCursor()}><SettingsActionButton disabled={state.busy()} label={t('sessions.scheduledTasks.history.loadMore')} onPress={() => { void load(true); }} /></If>
      <Each of={s.messages()}>{m => <SettingsGroup label={m().role}><SettingsRow layout="stacked">
        <TextView markdown={m().text} class="text-foreground" styles={nativeCodeTextViewStyles()} selectable />
        <If when={!!m().reasoning}><TextView markdown={m().reasoning} class="text-muted-foreground" styles={nativeCodeTextViewStyles()} selectable /></If>
        <Each of={m().tools}>{tool => <Text class="text-sm text-muted-foreground">{text(tool().tool)} · {text(tool().status)}</Text>}</Each>
      </SettingsRow></SettingsGroup>}</Each>
    </If>
  </Scroll>;
}
