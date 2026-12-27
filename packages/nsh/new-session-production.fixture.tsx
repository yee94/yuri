import { cleanup, effect, mount, signal, Text, untracked, View } from 'nsh';
import { Button, createNavStack, NavPage, NavStack } from 'nsh/base';
import { record, type ChatTarget, type Project } from './model';
import { request } from './runtime';
import { createChat, loadConnections, runtimeLifecycle, refresh } from './state';
import { ProjectsHome } from './projects';
import { NativeNewSessionPage } from './new-session-page';
import { NativeAppearanceSync } from './appearance';
import { deviceChatPreferences, deviceChatPreferenceStore } from './settings-preferences-device';
import { language } from './i18n';
import type { RemoteProjectDraftTarget } from './projects-remote-catalog';
import type { NativeNewSessionPageHandoff } from './new-session';
import { createNewSessionAdmission } from './new-session-admission';
import { createPageOperations } from './page-operations';
import { ProjectDirectoryPage } from './projects-directory';
import { ChatModels } from './chat-models';
import { NativeSessionSwitcherPage } from './session-switcher';
import { NativeActionSheetHost } from './native-action-menu';

function RemoteHandoff(props: { handoff: NativeNewSessionPageHandoff; active: boolean }) {
  const target = props.handoff.receipt.target;
  const chat = createChat(target, { deviceChatPreferences });
  const operations = createPageOperations(() => props.active, target.remote);
  const status = signal('waiting');
  const admission = createNewSessionAdmission({ chat, handoff: props.handoff, operation: operations.operation, current: operations.current, changed: status.set.bind(status) });
  effect(() => chat.active.set(props.active));
  effect(() => { if (operations.operation()) untracked(() => { void admission.run(); }); });
  cleanup(() => { void admission.close(); });
  return <NavPage title={target.title}><Text>{status()}</Text><Text>{chat.error()}</Text><Text>{chat.sendAdmission()}</Text></NavPage>;
}

function SwitcherFixture(props: { active: boolean; close: () => void; unexpected: () => never }) {
  runtimeLifecycle();
  return <NativeSessionSwitcherPage active={props.active} onOpenChat={props.unexpected} onClose={props.close} />;
}

/** Real production pages in owned navigation; the out-of-band fake Host audit is test UI. */
function Fixture() {
  // Own App exercises real Projects/NewSession pages without mounting the production startup roots.
  language.set('en');
  const nav = createNavStack<{ kind: 'home' } | { kind: 'directory' } | { kind: 'new'; project?: Project; remote?: RemoteProjectDraftTarget } | { kind: 'chat'; handoff: NativeNewSessionPageHandoff } | { kind: 'models'; target: ChatTarget } | { kind: 'switcher' }>([{ kind: 'home' }]);
  const audit = signal('not inspected'), ready = signal(false), error = signal('');
  const unexpected = () => { throw new Error('Unexpected production new-session fixture navigation'); };
  void Promise.all([loadConnections(), deviceChatPreferenceStore.load()]).then(refresh).then(() => ready.set(true)).catch(failure => error.set(String(failure)));
  let inspections = 0;
  return <View class="flex-1 bg-background">
    <NativeAppearanceSync />
    <NativeActionSheetHost />
    <If when={!!error()}><Text>{error()}</Text></If>
    <If when={ready()}><NavStack state={nav} class="flex-1">{route => route.kind === 'new'
      ? <NativeNewSessionPage project={route.project} remote={route.remote} deviceChatPreferences={deviceChatPreferences} active={nav.routes().at(-1) === route} onOpenChat={(_target, handoff) => nav.push({ kind: 'chat', handoff })} />
      : route.kind === 'chat' ? <RemoteHandoff handoff={route.handoff} active={nav.routes().at(-1) === route} />
      : route.kind === 'directory' ? <ProjectDirectoryPage onAdded={unexpected} onRemoteAdded={remote => nav.replace({ kind: 'new', remote })} />
      : route.kind === 'models' ? <ChatModels target={route.target} onDone={() => nav.pop()} />
      : route.kind === 'switcher' ? <SwitcherFixture active={nav.routes().at(-1) === route} unexpected={unexpected} close={() => nav.pop()} />
      : <NavPage title="Projects" headerBackTitle=""><ProjectsHome active={nav.routes().at(-1) === route} onNewSession={project => nav.push({ kind: 'new', project })}
        onOpenRemoteSession={(target, draft) => nav.push({ kind: 'models', target: { kind: 'session', id: target.sessionId, directory: target.directory, title: target.title, remote: draft?.remote, remoteProject: draft } })} onNewRemoteSession={remote => nav.push({ kind: 'new', remote })}
        onOpenChat={unexpected} onOpenProject={unexpected} onOpenFiles={unexpected} onOpenChanges={unexpected} onAddProject={() => nav.push({ kind: 'directory' })} onEditProject={unexpected} /></NavPage>
    }</NavStack></If>
    <Button testID="new-session-production-audit" class="min-h-11 bg-secondary" onPress={() => {
      void request('/__fixture/new-session-production/audit').then(value => {
        const stats = record(value);
        if (stats.switcher === true) nav.push({ kind: 'switcher' });
        audit.set(`audit:${++inspections} writes:${stats.writes} creates:${stats.creates} prompts:${stats.prompts}${stats.remote ? ` ${stats.remote}` : ''}`);
      });
    }}><Text class="text-foreground">Inspect fake Host writes</Text></Button>
    <Text testID="new-session-production-stats" class="text-foreground">{audit()}</Text>
  </View>;
}

mount(Fixture);
