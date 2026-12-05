import { computed, Scroll, signal, Text, View } from 'nsh';
import { Button, TextView } from 'nsh/base';
import { t } from './i18n';
import { Icon } from './Icon';
import { nativeCodeTextViewStyles } from './appearance';
import { messagesFrom, record, text, type Message, type Row } from './model';
import type { SettingsCallbacks, SettingsRoute } from './settings';
import { SettingsFeedback, SettingsGroup, SettingsPageActions, SettingsRow, SettingsValue, settingsAction, settingsPageContent, settingsPageLifetime, type SettingsOperation } from './settings-controls';
import { navigationIconActionClass } from './navigation-actions';
import { createSettingsArchiveRestore, settingsObject, settingsRows, visibleArchivedSettingsSession } from './settings-protocol';

export function SettingsArchive(props: SettingsCallbacks & SettingsRoute) {
  const state = settingsPageLifetime(), sessions = signal<Row[]>([]), cursor = signal<string | null>(null);

  const selected = signal<Row>({}), messages = signal<Message[]>([]), messageCursor = signal<string | null>(null);
  const selectedProject = signal<string | null>(null);
  const initial = state.operation();
  const restoreArchive = createSettingsArchiveRestore(initial?.request ?? (async () => { throw new Error('Runtime changed'); }), initial?.current ?? (() => false));
  state.observeOperation(operation => { restoreArchive.replaceLane(operation); if (operation) void load(false, operation); });
  const directory = (session: Row) => text(record(session.location).directory) || text(session.directory);
  async function load(older = false, operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    await state.perform(async (operation) => {
      if (props.entity) {
        if (!older) {
          const result = settingsObject(await operation.request(`/api/session/${encodeURIComponent(props.entity)}${props.directory ? `?directory=${encodeURIComponent(props.directory)}` : ''}`));
          if (!operation.current()) return;
          selected.set(settingsObject(result.data ?? result));
        }
        const path = `/api/session/${encodeURIComponent(props.entity)}/message?limit=20&directory=${encodeURIComponent(directory(selected()))}${older && messageCursor() ? `&cursor=${encodeURIComponent(messageCursor() || '')}` : '&order=desc'}`;
        const page = messagesFrom(await operation.request(path), false);
        if (!operation.current()) return;
        messages.set(older ? [...page.messages.filter(item => !messages().some(previous => previous.id === item.id)), ...messages()] : page.messages);
        messageCursor.set(page.cursor);
      } else {
        const body = settingsObject(await operation.request(`/api/session?limit=100&archived=true${older && cursor() ? '&cursor=' + encodeURIComponent(cursor() || '') : ''}`));
        if (!operation.current()) return;
        const rows = settingsRows(body.data).filter(visibleArchivedSettingsSession);
        sessions.set(older ? [...sessions(), ...rows.filter(item => !sessions().some(previous => previous.id === item.id))] : rows);
        cursor.set(text(record(body.cursor).next) || null);
      }
      state.ready.set(true);
    }, operation);
  }
  void load();
  async function restore(session: Row, operation: SettingsOperation | null = state.operation()) {
    if (!operation?.current()) return;
    await state.perform(async (operation) => {
      try { await restoreArchive(session); }
      catch { throw new Error(t('settings.yuri.archivedSessions.toast.restoreFailed')); }
      sessions.set(sessions().filter(item => item.id !== session.id));
      state.notice.set(t('settings.yuri.archivedSessions.toast.restored'));
      if (props.entity) props.onBack();
    }, operation);
  }
  const archivedByProject = computed(() => {
    const groups = new Map<string, Row[]>();
    for (const session of sessions()) {
      const path = directory(session);
      const group = groups.get(path);
      if (group) group.push(session);
      else groups.set(path, [session]);
    }
    return groups;
  });
  const projects = () => [...archivedByProject().keys()];
  const projectLabel = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) || path || t('settings.yuri.archivedSessions.otherProjects');
  const projectSessions = () => archivedByProject().get(selectedProject() ?? '') ?? [];
  return <Scroll class="flex-1" contentStyle={settingsPageContent()}>
    <If when={!!props.entity}>
      <SettingsPageActions register={props.registerHeader}>
        <Button testID="archived-session-restore" class={navigationIconActionClass(props.registerHeader ? 'navigation' : 'sheet')}
          accessibilityLabel={t('settings.yuri.archivedSessions.actions.restore')} disabled={state.busy() || !state.ready()}
          onPress={() => { void restore(selected()); }}><Icon name="inbox-unarchive" size={20} /></Button>
      </SettingsPageActions>
      <Text class="text-foreground">{text(selected().title)}</Text>
    </If>
    <SettingsFeedback state={state} />
    <If when={!props.entity}>
      <If when={selectedProject() === null && projects().length > 0}>
        <SettingsGroup description={t('settings.yuri.archivedSessions.dialog.description')}>
          <Each of={projects()}>{(project, index) => {
            const count = () => archivedByProject().get(project())?.length ?? 0;
            return <Button class="active:bg-accent" accessibilityLabel={projectLabel(project())} onPress={() => selectedProject.set(project())}>
              <SettingsRow separated={index() > 0} label={projectLabel(project())} description={project() || undefined}>
                <If when={!cursor()}><SettingsValue numeric>{t(count() === 1 ? 'settings.yuri.archivedSessions.dialog.sessionCountSingle' : 'settings.yuri.archivedSessions.dialog.sessionCountPlural', { count: count() })}</SettingsValue></If>
                <Icon name="arrow-right-s" size={16} />
              </SettingsRow>
            </Button>;
          }}</Each>
        </SettingsGroup>
      </If>
      <If when={selectedProject() !== null}>
        <View class="items-start"><Button class={settingsAction} onPress={() => selectedProject.set(null)}><Text class="text-sm font-medium text-foreground">{t('settings.yuri.archivedSessions.dialog.backToProjects')}</Text></Button></View>
        <SettingsGroup label={projectLabel(selectedProject() ?? '')}>
          <If when={!projectSessions().length}><SettingsRow description={t('settings.yuri.archivedSessions.dialog.emptyProject')} /></If>
          <Each of={projectSessions()}>{(session, index) => <SettingsRow separated={index() > 0} layout="stacked"
            label={text(session().title) || t('sessions.sidebar.session.untitled')} description={directory(session()) || undefined}>
            <View class="flex-row flex-wrap gap-2">
              <Button class={settingsAction} onPress={() => props.onOpen({ page: 'archived-sessions', entity: text(session().id), directory: directory(session()) })}><Text class="text-sm font-medium text-foreground">{t('settings.yuri.archivedSessions.actions.preview')}</Text></Button>
              <Button class={settingsAction} disabled={state.busy()} onPress={() => { void restore(session()); }}><Text class="text-sm font-medium text-foreground">{t('settings.yuri.archivedSessions.actions.restore')}</Text></Button>
            </View>
          </SettingsRow>}</Each>
        </SettingsGroup>
      </If>
      <If when={!!cursor()}><Button class={settingsAction} disabled={state.busy()} onPress={() => { void load(true); }}><Text class="text-sm font-medium text-foreground">{t('sessions.scheduledTasks.history.loadMore')}</Text></Button></If>
      <If when={selectedProject() === null && state.ready() && !sessions().length}><Text class="text-muted-foreground">{t('settings.yuri.archivedSessions.dialog.empty')}</Text></If>
    </If>
    <If when={!!props.entity}>
      <If when={!!messageCursor()}><Button class={settingsAction} disabled={state.busy()} onPress={() => { void load(true); }}><Text class="text-sm font-medium text-foreground">{t('sessions.scheduledTasks.history.loadMore')}</Text></Button></If>
      <Each of={messages()}>{message => <SettingsGroup label={message().role}><SettingsRow layout="stacked">
        <TextView markdown={message().text} class="text-foreground" styles={nativeCodeTextViewStyles()} selectable />
        <If when={!!message().reasoning}><TextView markdown={message().reasoning} class="text-muted-foreground" styles={nativeCodeTextViewStyles()} selectable /></If>
        <Each of={message().tools}>{tool => <Text class="text-sm text-muted-foreground">{text(tool().tool)} · {text(tool().status)}</Text>}</Each>
      </SettingsRow></SettingsGroup>}</Each>
    </If>
  </Scroll>;
}
