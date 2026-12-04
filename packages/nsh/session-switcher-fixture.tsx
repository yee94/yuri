import { cleanup, effect, host, List, mount, Scroll, signal, Text, View, type GestureResponderEvent } from 'nsh';
import { Button, createNavStack, Input, NavPage, NavStack } from 'nsh/base';
import { ChatHeaderActions, ChatHeaderTitle } from './chat-header';
import { chatHeaderContextRatio } from './chat-header-metadata';
import { ChatSessionInfoSheet, createChatHeaderDisplay } from './chat-session-info';
import { language } from './i18n';
import type { ChatTarget, Project } from './model';
import { app, createChat, loadConnections } from './state';
import { createSessionSwitcherSheet, NativeSessionSwitcherPage, NativeSessionSwitcherSheet } from './session-switcher';
import { createPageOperations } from './page-operations';

const initial: ChatTarget = { kind: 'session', id: 'ses_a', title: 'First conversation', directory: '/workspace/second' };
type Route = { kind: 'chat'; target: ChatTarget; messageID?: string } | { kind: 'sessions'; source: ChatTarget };
const nav = createNavStack<Route>([{ kind: 'chat', target: initial }]);

/** Only synthetic entry scaffolding; draft/header/catalog owners are production modules. */
function ChatFixture(props: { route: Extract<Route, { kind: 'chat' }>; onNewSession: (project?: Project, directory?: string) => void }) {
  const chat = createChat(props.route.target);
  const active = () => nav.routes()[nav.routes().length - 1] === props.route;
  effect(() => { chat.active.set(active()); });
  const current = () => app.connection()?.id === 'session-switcher-fixture';
  const sheet = createSessionSwitcherSheet(() => active() && current());
  const infoOpen = signal(false);
  const operations = createPageOperations(() => active() && current());
  const header = createChatHeaderDisplay({ target: props.route.target, current: operations.current, operation: operations.operation });
  const scrollOffset = signal(0);
  const horizontalOffset = signal(0);
  const interruptSwipe = () => {
    const point = { identifier: 1, pageX: 300, pageY: 400, pointerType: 'touch' };
    sheet.transcript.onTouchStart({ ...point, touches: [point] } as GestureResponderEvent);
    sheet.transcript.onResponderGrant({ ...point, pageX: 250, touches: [point] } as GestureResponderEvent);
  };
  return <NavPage title={props.route.target.title} headerBackTitle="" class="flex-1 bg-background">
    <ChatHeaderTitle title={props.route.target.title} contextRatio={chatHeaderContextRatio(header.metadata())} open={infoOpen()} onPress={() => infoOpen.set(true)} />
    <ChatHeaderActions target={props.route.target} current={operations.current} onOptions={() => {}} />
    <ChatSessionInfoSheet target={props.route.target} title={props.route.target.title} header={header} open={infoOpen()} current={operations.current}
      operation={operations.operation} onRequestClose={() => infoOpen.set(false)} />
    <Input testID="session-switcher-draft" class="min-h-12 text-foreground" value={chat.draft()} onChange={event => chat.setDraftText(event.value)} />
    <Text testID={`session-switcher-target-${props.route.target.id}`} class="text-foreground">{chat.draftStatus()}</Text>
    <Text testID="session-switcher-chat-error" class="text-destructive">{chat.error()}</Text>
    <Text testID="session-switcher-focused-message" class="text-foreground">{props.route.messageID ?? ''}</Text>
    <Button testID="session-switcher-open" class="min-h-11 bg-secondary" onPress={() => nav.push({ kind: 'sessions', source: props.route.target })}><Text>Open synthetic session switcher</Text></Button>
    <Button testID="session-switcher-fixture-back" class="min-h-11" onPress={() => nav.pop()}><Text>Fixture navigation back</Text></Button>
    <Button testID="session-switcher-interrupt" onPress={interruptSwipe}><Text>Interrupt transcript swipe</Text></Button>
    <View class="flex-1" accessibilityElementsHidden={sheet.modal()} {...sheet.transcript}>
      <List testID="session-switcher-list" class="flex-1" each={Array.from({ length: 30 }, (_, index) => index)}
        scrollable={!sheet.tracking()}
        header={() => <Scroll horizontal testID="session-switcher-horizontal" class="h-10" onScroll={event => horizontalOffset.set(Math.round(event.offset.x))}><View class="w-[900px]"><Text>Horizontal content</Text></View></Scroll>}
        onScroll={event => scrollOffset.set(Math.round(event.offset.y))}>{row => <Text class="h-12 text-foreground">{`Message ${row()}`}</Text>}</List>
    </View>
    <Text testID="session-switcher-scroll-offset" accessibilityLabel={String(scrollOffset())}>{String(scrollOffset())}</Text>
    <Text testID="session-switcher-horizontal-offset" accessibilityLabel={String(horizontalOffset())}>{String(horizontalOffset())}</Text>
    <Text testID="session-switcher-tracking">{sheet.tracking() ? 'Tracking swipe' : 'Swipe idle'}</Text>
    <NativeSessionSwitcherSheet sheet={sheet} currentTarget={props.route.target} onOpenChat={target => nav.push({ kind: 'chat', target })}
      onNewSession={props.onNewSession} />
  </NavPage>;
}

function Fixture() {
  language.set('en');
  const ready = signal(false);
  void loadConnections().catch(() => {
    // Standalone simulator builds have no embedding test Host.
    app.connection.set({ id: 'session-switcher-fixture', label: 'Synthetic Host', url: 'https://host.example', lastUsedAt: 0 });
    app.sessions.set(Array.from({ length: 40 }, (_, index) => ({ ...initial,
      id: index === 0 ? initial.id : `preview-${index}`, title: index === 0 ? initial.title : `Preview conversation ${index}`, updated: Date.now() - index * 60_000,
    })));
  }).then(() => {
    // The active directory deliberately belongs to the second catalog item.
    app.projects.set([{ id: 'first', name: 'First project', path: '/workspace/first' }, { id: 'second', name: 'Second project', path: '/workspace/second' }]);
    ready.set(true);
  });
  const opened = signal(''), audit = signal('');
  cleanup(() => app.connection.set(null));
  const openDraft = (project?: Project, directory?: string) => opened.set(`draft:${directory ?? project?.path ?? ''}`);
  return <View class="flex-1"><If when={ready()}><NavStack state={nav} class="flex-1">{route => route.kind === 'chat' ? <ChatFixture route={route} onNewSession={openDraft} /> : <NativeSessionSwitcherPage currentTarget={route.source} active={nav.routes().at(-1) === route} onClose={() => nav.pop()}
    onOpenChat={target => { opened.set(target.directory); nav.push({ kind: 'chat', target }); }}
    onNewSession={openDraft} />}</NavStack></If><Text testID="session-switcher-opened-directory" class="text-foreground">{opened()}</Text>
    <Button testID="session-switcher-audit" class="min-h-11" onPress={() => { void host.call('sessionSwitcher.fixture.audit', {}).then(value => audit.set(JSON.stringify(value))); }}><Text>Inspect synthetic Host audit</Text></Button>
    <Text testID="session-switcher-audit-result" class="text-foreground">{audit()}</Text>
  </View>;
}

mount(Fixture);
