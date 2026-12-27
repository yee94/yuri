import { cleanup, effect, List, platform, safeArea, signal, Text, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { appClass, btwRoutes, nav, openChat, pageScope, replaceCollectionDirectory, retentionController, settingsCallbacks, type Route } from './app-navigation';
import { AssistantContactCard, type createContactCardBranches } from './assistants-contact-card';
import { NativeBtwContent, NativeBtwPage } from './chat-btw';
import { NativeConnectionEditor } from './connection-editor';
import { detailHeaderHeight } from './detail-chat-column';
import { DetailPaneHeader, DetailPanePage } from './detail-pane-page';
import { t } from './i18n';
import { createScopeLane } from './kit/scope';
import { list, nameOf, record, text, type Row } from './model';
import { fetchScheduledTask, findScheduledTask } from './schedules-state';
import { NavPage } from './navigation-page';
import type { PageOperation } from './page-operations';
import { query } from './runtime';
import { SettingsPage } from './settings';
import { SettingsQuotaCredentialsPage } from './settings-quota-credentials';
import { bindGlobalSpeechSurface } from './global-speech';
import { app, refresh, reportOwnedError, run } from './state';
import { inSidePane } from './wide-layout';

export function BtwRoutePage(props: { route: Extract<Route, { kind: 'btw' }>; active: boolean }) {
  const current = () => props.active && props.route.active();
  const speech = bindGlobalSpeechSurface({
    current,
    remote: props.route.target.remote,
    scopeKey: () => `btw:${props.route.owner.diagnosticID}:${props.route.target.id}`,
    operation: props.route.operation,
    title: () => props.route.target.title || 'Yuri',
    subtitle: () => 'Yuri',
    onError: key => reportOwnedError(undefined, { current, scope: props.route.operation()?.scope ?? null }, key),
  });
  const keepOpenOnUnmount = () => btwRoutes().includes(props.route);
  if (inSidePane()) {
    const closeTicket = props.route.owner.capturePresentation();
    const dismiss = () => { props.route.owner.closePresentation(closeTicket); };
    cleanup(() => { if (!keepOpenOnUnmount()) dismiss(); });
    return <DetailPanePage testID="chat-btw-page" class="flex-1 bg-background">
      <DetailPaneHeader title={t('chat.btw.title')} onClose={dismiss} />
      <NativeBtwContent owner={props.route.owner} state={props.route.state} target={props.route.target} speech={speech} model={props.route.model()} onOpenLink={props.route.onOpenLink} active={current()} topInset={detailHeaderHeight(platform.os, safeArea().top)} />
    </DetailPanePage>;
  }
  return <NativeBtwPage owner={props.route.owner} state={props.route.state} target={props.route.target} speech={speech} model={props.route.model()} onOpenLink={props.route.onOpenLink} active={current()} keepOpenOnUnmount={keepOpenOnUnmount} />;
}

export function ResourceCard(props: { card: Row; contact?: boolean; branches?: ReturnType<typeof createContactCardBranches>; operation?: () => PageOperation | null }) {
  const scope = createScopeLane(), pending = signal(false);
  scope.onRetire(() => pending.set(false));
  async function open() {
    if (!scope.current() || pending()) return;
    const lane = scope.capture(), request = lane.request, valid = lane.current, card = props.card;
    pending.set(true);
    await run(async () => {
      if (card.cardType === 'session') {
        if (card.target != null) return;
        const sessionID = text(card.sessionID), directory = text(card.directory) || app.sessions().find(s => s.id === sessionID)?.directory || text(record(record(await request(`/api/yuri/session-index/session/${encodeURIComponent(sessionID)}`)).session).directory);
        if (!valid()) return;
        if (!sessionID || !directory) throw new Error(t('common.unavailable'));
        openChat({ kind: 'session', id: sessionID, title: text(card.title) || sessionID, directory });
      } else if (card.cardType === 'assistant') {
        const bot = app.bots().find(i => i.id === card.assistantID) ?? list(record(await request('/api/yuri/assistants/snapshot')).assistants).find(i => i.id === card.assistantID);
        if (!valid()) return;
        if (!bot) throw new Error(t('common.unavailable'));
        openChat({ kind: 'assistant', id: text(bot.id), title: text(bot.name), directory: text(bot.effectiveWorkspacePath) });
      } else if (card.cardType === 'schedule') {
        if (typeof card.projectID !== 'string' || !text(card.taskID)) throw new Error(t('common.unavailable'));
        const identity = { projectId: card.projectID, taskId: text(card.taskID) };
        const item = findScheduledTask(identity) ?? await fetchScheduledTask(request, identity);
        if (!valid()) return;
        if (!item) throw new Error(t('common.unavailable'));
        nav.push({ kind: 'task', item });
      }
    });
    if (valid()) pending.set(false);
  }
  if (props.contact) return <AssistantContactCard card={props.card} branches={props.branches} operation={props.operation} disabled={pending() || props.card.target != null} onOpen={() => { void open(); }} />;
  const fallback = props.card.cardType === 'session' ? t('sessions.switcher.draftTitle') : props.card.cardType === 'schedule' ? t('mobile.tabs.scheduled') : t('mobile.tabs.assistant');
  return <View class="bg-card rounded-2xl p-4 gap-2"><If when={props.card.type === 'card'}><Button class={appClass.quiet} disabled={pending()} onPress={() => { void open(); }}><Text class="text-base text-foreground">{text(props.card.title) || text(props.card.name) || fallback}</Text><Text class="text-xs text-muted-foreground">{text(props.card.status)}</Text></Button></If></View>;
}

export function Files(props: { directory: string; path: string; registering?: boolean }) {
  const scope = createScopeLane(), entries = signal<Row[]>([]);
  effect(() => { const lane = scope.lane(); if (lane?.current()) untracked(() => { void run(async () => { const value = await lane.request(`/api/fs/list?path=${encodeURIComponent(props.path)}`); if (lane.current()) entries.set(list(record(value).entries)); }); }); });
  return <NavPage title={nameOf(props.path)} class="flex-1 bg-background">
    <If when={props.registering}><Button class={appClass.action} onPress={() => { void run(async () => { const lane = scope.capture(); await lane.request('/api/opencode/directory', 'POST', { path: props.path }); if (!lane.current()) return; await refresh(); if (lane.current()) nav.popToRoot(); }); }}><Text class="text-foreground">{t('directoryExplorerDialog.actions.addProject')}</Text></Button></If>
    <List class="flex-1" contentClass="p-5 gap-2" each={entries().filter(e => !props.registering || e.isDirectory === true)}>{item => (
      <Button class="min-h-12 py-3 border-b border-border" onPress={() => { void run(async () => {
        const lane = scope.capture(), entry = item(), path = text(entry.path) || `${props.path}/${text(entry.name)}`;
        if (entry.isDirectory || entry.type === 'directory') { if (lane.current()) nav.push({ kind: 'files', directory: props.directory, path, registering: props.registering }); }
        else { const result = await lane.request(`/api/fs/read?path=${encodeURIComponent(path)}&${query(props.directory)}`); if (lane.current()) nav.push({ kind: 'preview', title: nameOf(path), content: '```\n' + text(result) + '\n```' }); }
      }); }}><Text class="text-foreground">{text(item().name)}</Text></Button>
    )}</List>
  </NavPage>;
}

export function ConnectionEditorPage(props: { route: Extract<Route, { kind: 'connection-editor' }> }) {
  const current = pageScope(), active = () => nav.routes().at(-1) === props.route;
  return <NativeConnectionEditor id={props.route.id} active={active()} current={current} onCancel={() => { if (current() && active()) nav.pop(); }} onSaved={snapshot => { if (current() && active()) { app.connections.set(snapshot.connections); nav.pop(); } }} onReauthorize={edit => { if (current() && active()) nav.push({ kind: 'connect', edit }); }} />;
}

/** Keep the settings page/Scroll mounted; Settings owns retained edits and pending confirmations. */
export function SettingsOperationPage(props: { route: Extract<Route, { kind: 'settings' }> }) {
  const scope = createScopeLane({ active: () => nav.routes().at(-1) === props.route });
  return <SettingsPage {...settingsCallbacks} {...props.route.route} active={nav.routes().at(-1) === props.route} retention={retentionController()} operationToken={scope.lane()} onCollectionDirectory={(directory, route) => { if (nav.routes().at(-1) === props.route && scope.displayCurrent()) replaceCollectionDirectory(directory, route); }} />;
}

export function SettingsQuotaOperationPage(props: { route: Extract<Route, { kind: 'settings-quota' }> }) {
  const current = pageScope(), route = props.route;
  return <SettingsQuotaCredentialsPage providerId={route.provider} providerName={route.providerName} directory={route.directory} active={current() && nav.routes().at(-1) === route && app.connection()?.id === route.hostID} onBack={() => { if (current() && nav.routes().at(-1) === route) nav.pop(); }} />;
}
