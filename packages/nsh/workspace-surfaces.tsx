import { effect, List, signal, Text, untracked, View, type JSX } from 'nsh';
import { Button } from 'nsh/base';
import {
  appClass,
  nav,
  openChat,
  pageScope,
  replaceCollectionDirectory,
  retentionController,
  settingsCallbacks,
  type Route,
} from './app-navigation';
import { AssistantContactCard, type createContactCardBranches } from './assistants-contact-card';
import { NativeBtwPage } from './chat-btw';
import { NativeConnectionEditor } from './connection-editor';
import { t } from './i18n';
import { list, nameOf, record, text, type Row } from './model';
import { NavPage } from './navigation-page';
import { createPageOperations } from './page-operations';
import { query } from './runtime';
import { SettingsPage } from './settings';
import { SettingsQuotaCredentialsPage } from './settings-quota-credentials';
import { createNativeSpeech } from './speech';
import { app, refresh, run } from './state';

export function Group(props: { title: string; children?: JSX.Element }) {
  return (
    <View class="gap-2">
      <Text class="text-xs text-muted-foreground px-1">{props.title}</Text>
      <View class="rounded-2xl bg-card p-3 gap-3">{props.children}</View>
    </View>
  );
}

export function Hint(props: { value: string }) {
  return <Text class="text-sm text-muted-foreground py-4">{props.value}</Text>;
}

export function BtwRoutePage(props: { route: Extract<Route, { kind: 'btw' }>; active: boolean }) {
  const speech = createNativeSpeech({
    current: () => props.active && props.route.active(),
    operation: props.route.operation,
  });
  return <NativeBtwPage
    owner={props.route.owner}
    state={props.route.state}
    target={props.route.target}
    speech={speech}
    model={props.route.model()}
    onOpenLink={props.route.onOpenLink}
    active={props.active && props.route.active()}
  />;
}

export function ResourceCard(props: {
  card: Row;
  contact?: boolean;
  branches?: ReturnType<typeof createContactCardBranches>;
  operation?: ReturnType<typeof createPageOperations>['operation'];
}) {
  const operations = createPageOperations();
  const current = operations.current,
    pending = signal(false);
  operations.onRetire(() => pending.set(false));
  async function open() {
    if (!current() || pending()) return;
    const lane = operations.capture(), request = lane.request;
    const valid = lane.current;
    pending.set(true);
    await run(async () => {
      const card = props.card;
      if (card.cardType === 'session') {
        if (card.target != null) return;
        const sessionID = text(card.sessionID);
        let directory =
          text(card.directory) ||
          app.sessions().find((session) => session.id === sessionID)
            ?.directory ||
          '';
        if (!directory)
          directory = text(
            record(
              record(
                await request(
                  `/api/yuri/session-index/session/${encodeURIComponent(sessionID)}`,
                ),
              ).session,
            ).directory,
          );
        if (!valid()) return;
        if (!sessionID || !directory) throw new Error(t('common.unavailable'));
        openChat({
          kind: 'session',
          id: sessionID,
          title: text(card.title) || sessionID,
          directory,
        });
      } else if (card.cardType === 'assistant') {
        let bot = app.bots().find((item) => item.id === card.assistantID);
        if (!bot)
          bot = list(
            record(await request('/api/yuri/assistants/snapshot')).assistants,
          ).find((item) => item.id === card.assistantID);
        if (!valid()) return;
        if (!bot) throw new Error(t('common.unavailable'));
        openChat({
          kind: 'assistant',
          id: text(bot.id),
          title: text(bot.name),
          directory: text(bot.effectiveWorkspacePath),
        });
      } else if (card.cardType === 'schedule') {
        let item = app
          .tasks()
          .find(
            (item) =>
              item.projectId === card.projectID &&
              record(item.task).id === card.taskID,
          );
        if (!item) {
          const task = list(
            record(
              await request(
                `/api/projects/${encodeURIComponent(text(card.projectID))}/scheduled-tasks`,
              ),
            ).tasks,
          ).find((task) => task.id === card.taskID);
          if (task) item = { projectId: card.projectID, task };
        }
        if (!valid()) return;
        if (!item) throw new Error(t('common.unavailable'));
        nav.push({ kind: 'task', item });
      }
    });
    if (valid()) pending.set(false);
  }
  if (props.contact) return <AssistantContactCard card={props.card} branches={props.branches} operation={props.operation} disabled={pending() || props.card.target != null} onOpen={() => { void open(); }} />;
  return (
    <View class="bg-card rounded-2xl p-4 gap-2">
      <If when={props.card.type === 'card'}>
        <Button
          class={appClass.quiet}
          disabled={pending()}
          onPress={() => {
            void open();
          }}
        >
          <Text class="text-base text-foreground">
            {text(props.card.title) ||
              text(props.card.name) ||
              (props.card.cardType === 'session'
                ? t('sessions.switcher.draftTitle')
                : props.card.cardType === 'schedule'
                  ? t('mobile.tabs.scheduled')
                  : t('mobile.tabs.assistant'))}
          </Text>
          <Text class="text-xs text-muted-foreground">
            {text(props.card.status)}
          </Text>
        </Button>
      </If>
    </View>
  );
}

export function Files(props: {
  directory: string;
  path: string;
  registering?: boolean;
}) {
  const operations = createPageOperations();
  const entries = signal<Row[]>([]);
  effect(() => {
    const lane = operations.operation();
    if (!lane?.current()) return;
    untracked(() => { void run(async () => {
    const value = await lane.request(
      `/api/fs/list?path=${encodeURIComponent(props.path)}`,
    );
    if (lane.current())
      entries.set(list(record(value).entries));
    }); });
  });
  return (
    <NavPage title={nameOf(props.path)} class="flex-1 bg-background">
      <If when={props.registering}>
        <Button
          class={appClass.action}
          onPress={() => {
            void run(async () => {
              const lane = operations.capture();
              await lane.request('/api/opencode/directory', 'POST', {
                path: props.path,
              });
              if (!lane.current()) return;
              await refresh();
              if (lane.current()) nav.popToRoot();
            });
          }}
        >
          <Text class="text-foreground">
            {t('directoryExplorerDialog.actions.addProject')}
          </Text>
        </Button>
      </If>
      <List
        class="flex-1"
        contentClass="p-5 gap-2"
        each={entries().filter(
          (e) => !props.registering || e.isDirectory === true,
        )}
      >
        {(item) => (
          <Button
            class="min-h-12 py-3 border-b border-border"
            onPress={() => {
              void run(async () => {
                const lane = operations.capture();
                const entry = item();
                const path =
                  text(entry.path) || `${props.path}/${text(entry.name)}`;
                if (entry.isDirectory || entry.type === 'directory') {
                  if (!lane.current()) return;
                  nav.push({
                    kind: 'files',
                    directory: props.directory,
                    path,
                    registering: props.registering,
                  });
                } else {
                  const result = await lane.request(
                    `/api/fs/read?path=${encodeURIComponent(path)}&${query(props.directory)}`,
                  );
                  if (!lane.current()) return;
                  nav.push({
                    kind: 'preview',
                    title: nameOf(path),
                    content: '```\n' + text(result) + '\n```',
                  });
                }
              });
            }}
          >
            <Text class="text-foreground">{text(item().name)}</Text>
          </Button>
        )}
      </List>
    </NavPage>
  );
}

export function ConnectionEditorPage(props: { route: Extract<Route, { kind: 'connection-editor' }> }) {
  const current = pageScope();
  const active = () => nav.routes().at(-1) === props.route;
  return <NativeConnectionEditor id={props.route.id} active={active()} current={current}
    onCancel={() => { if (current() && active()) nav.pop(); }}
    onSaved={snapshot => { if (!current() || !active()) return; app.connections.set(snapshot.connections); nav.pop(); }}
    onReauthorize={edit => { if (current() && active()) nav.push({ kind: 'connect', edit }); }} />;
}

/** Keep the settings page/Scroll mounted; Settings owns retained edits and pending confirmations. */
export function SettingsOperationPage(props: { route: Extract<Route, { kind: 'settings' }> }) {
  const operations = createPageOperations(() => nav.routes().at(-1) === props.route);
  return <SettingsPage {...settingsCallbacks} {...props.route.route} active={nav.routes().at(-1) === props.route} retention={retentionController()}
    operationToken={operations.operation()} onCollectionDirectory={(directory, route) => {
      if (nav.routes().at(-1) === props.route && operations.displayCurrent()) replaceCollectionDirectory(directory, route);
    }} />;
}

export function SettingsQuotaOperationPage(props: { route: Extract<Route, { kind: 'settings-quota' }> }) {
  const current = pageScope(), route = props.route;
  return <SettingsQuotaCredentialsPage providerId={route.provider} providerName={route.providerName} directory={route.directory}
    active={current() && nav.routes().at(-1) === route && app.connection()?.id === route.hostID}
    onBack={() => { if (current() && nav.routes().at(-1) === route) nav.pop(); }} />;
}
