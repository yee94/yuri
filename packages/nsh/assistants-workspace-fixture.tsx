/** Synthetic artwork/content carrier; mounts production NSH components without a Host. */
import { colorScheme, computed, effect, mount, safeArea, Scroll, setColorScheme, signal, Text, View, type InputRef } from 'nsh';
import { Button, createNavStack, Input, NavPage, NavStack } from 'nsh/base';
import { AssistantConversationHeader, AssistantWallpaper, AssistantIdentity, AssistantTranscriptRow, assistantTranscriptTopInset } from './assistants-workspace';
import { assistantQueueFrom, queuedAssistantMessage } from './assistants-presentation';
import { AssistantSwipeRow } from './assistants-swipe';
import { AssistantAvatar } from './assistants-avatar-live';
import { NativeTranscriptBody } from './transcript-body';
import { nativeBodyRows } from './transcript-body-model';
import { messageFrom } from './model';
import { language } from './i18n';
import { AssistantContactCard, createContactCardBranches } from './assistants-contact-card';
import { AssistantSendFlight, createAssistantSendFlight } from './assistants-send-flight';

language.set('zh-CN');
const bot = { id: 'artwork-fixture', name: 'Magpie 助理', avatarSeed: 'yuri-avatar:v1:round:capsule:cyan:neutral:1:fixture' };
const pinnedBot = { ...bot, id: 'pinned-artwork-fixture', name: '大小白' };
const nav = createNavStack<'workspace' | 'header' | 'settings'>(['workspace']);
function Fixture() {
  setColorScheme('light');
  const chat = signal(false), edited = signal(false), suffix = signal(''), revealed = signal<string | null>(null);
  const draft = signal('测试发送动画'), sent = signal(false);
  const lane = { scope: null, generation: 0, current: () => true, request: async (path: string) => {
    if (path !== '/api/git/branches?directory=%2Fworkspace%2Fproject') throw new Error('Unexpected directory');
    return { current: 'review-branch' };
  } };
  const branches = createContactCardBranches(() => lane);
  const flight = createAssistantSendFlight();
  const flew = signal(false);
  effect(() => { if (flight.moving()) flew.set(true); });
  let editor: InputRef | null = null;
  const turns = [
    { turnID: 'first', messageID: 'question', status: 'running', admittedAt: 1 },
    { turnID: 'second', messageID: 'follow-up', status: 'queued', admittedAt: 2 },
  ];
  const pendingTurns = signal(turns);
  const queue = computed(() => assistantQueueFrom({ activeContactTurns: pendingTurns() }));
  const rows = computed(() => nativeBodyRows([
    messageFrom({ id: 'question', role: 'user', assistantID: bot.id, turnID: 'first', createdAt: 1800000000000, text: '帮我整理一下今天的进展。' })!,
    messageFrom({ id: 'follow-up', role: 'user', assistantID: bot.id, turnID: 'second', createdAt: 1800000010000, text: '明天的安排也帮我看看。' })!,
    messageFrom({ id: 'answer', role: 'assistant', assistantID: bot.id, turnID: 'first', createdAt: 1800000060000, parts: [
      { type: 'reasoning', text: 'Internal trace' }, { type: 'text', text: 'yuri.settle.completed' },
      { type: 'text', text: '已经整理好了。\n\n1. **项目进展**：核心功能已完成。\n2. **下一步**：验证手机上的布局和交互。' + suffix() },
    ] })!,
    ...(sent() ? [messageFrom({ messageID: 'sent', role: 'user', text: '测试发送动画' })!] : []),
  ], [], bot.id));
  return <View class="flex-1 bg-background">
    <AssistantWallpaper />
    <View class="flex-row px-4 pt-12 gap-3">
      <Button testID="workspace-mode" class="min-h-11 px-3 bg-secondary rounded-xl" onPress={() => chat.set(!chat())}><Text class="text-foreground">{chat() ? 'Catalog' : 'Conversation'}</Text></Button>
      <Button testID="workspace-theme" class="min-h-11 px-3 bg-secondary rounded-xl" onPress={() => setColorScheme(colorScheme() === 'dark' ? 'light' : 'dark')}><Text class="text-foreground">Theme</Text></Button>
      <Button testID="workspace-replace" class="min-h-11 px-3 bg-secondary rounded-xl" onPress={() => suffix.set('\n\n内容已更新，原文保留。')}><Text class="text-foreground">Replace</Text></Button>
      <Button testID="workspace-settle" class="min-h-11 px-3 bg-secondary rounded-xl" onPress={() => pendingTurns.set(turns.slice(1))}><Text class="text-foreground">Settle</Text></Button>
    </View>
    <If when={chat()} else={<View class="p-5 gap-3">
      <Button testID="workspace-open-header" class="min-h-11 justify-center" onPress={() => nav.push('header')}><Text>Header preview</Text></Button>
      <Text class="text-3xl font-bold text-foreground">Bots</Text>
      <AssistantSwipeRow binding={pinnedBot} generation={0} id={pinnedBot.id} name={pinnedBot.name} pinned disabled={false} revealed={null} onReveal={() => {}} onOpen={() => chat.set(true)} onEdit={() => edited.set(true)} onDelete={() => {}} onMenu={() => edited.set(true)}>
        <AssistantAvatar bot={pinnedBot} size={64} active={false} /><View style={{ width: 96, minWidth: 0, maxWidth: 96 }}><Text class="text-foreground text-center" style={{ numberOfLines: 1, textOverflow: 'ellipsis' }}>{pinnedBot.name}</Text></View>
      </AssistantSwipeRow>
      <AssistantSwipeRow binding={bot} generation={0} id={bot.id} name={bot.name} pinned={false} disabled={false} revealed={revealed()} onReveal={id => revealed.set(id)} onOpen={() => chat.set(true)} onEdit={() => edited.set(true)} onDelete={() => {}} onMenu={() => edited.set(true)}>
        <AssistantAvatar bot={bot} active={false} /><View class="flex-1 gap-1"><Text class="font-semibold text-foreground">{bot.name}</Text><Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>换个新头像，好了。看看合不合眼缘，不满意我再换。</Text></View>
      </AssistantSwipeRow>
    </View>}>
      <View class="py-4"><AssistantIdentity bot={bot} active={false} onPress={() => edited.set(true)} /></View>
      <Scroll class="flex-1" contentClass="px-6 gap-4 py-4"><Each of={rows()}>{row => <AssistantTranscriptRow
        enabled outgoing={row().head.role === 'user'} bot={bot} active={false} queued={queuedAssistantMessage(queue(), row().head, bot.id)} date={row().contact?.date}>
        <NativeTranscriptBody row={row()} contactFlight={flight} contactBot={bot} target={{ kind: 'assistant', id: bot.id, title: bot.name, directory: '/workspace' }} current={() => true} renderCard={() => null} />
      </AssistantTranscriptRow>}</Each></Scroll>
      <View class="flex-row px-6 pb-6 items-center gap-2"><Input testID="workspace-draft" ref={value => { editor = value; }} class="flex-1" value={draft()} onChange={event => draft.set(event.value)} />
        <Button testID="workspace-send" onPress={() => { if (!editor) return; flight.begin('sent', draft(), editor.measure()); draft.set(''); sent.set(true); }}><Text>Send</Text></Button>
      </View>
      <If when={flew()}><View testID="workspace-flight-started" style={{ position: 'absolute', bottom: 0, left: 0, width: 1, height: 1 }} /></If>
      <AssistantSendFlight flight={flight} seed={bot.avatarSeed} />
    </If>
    <If when={edited()}><Text testID="workspace-edited">Settings opened</Text><Scroll testID="workspace-card-scroll" class="max-h-56" contentClass="px-6 gap-2">
      <AssistantContactCard card={{ cardType: 'session', title: 'Session receipt', sessionID: 'receipt', directory: '/workspace/project', status: 'complete', summary: { additions: 2, deletions: 1 } }} branches={branches} operation={() => lane} disabled={false} onOpen={() => {}} />
      <AssistantContactCard card={{ cardType: 'assistant', name: 'Bot receipt', assistantID: bot.id, providerID: 'magpie', modelID: 'solver' }} disabled={false} onOpen={() => {}} />
      <AssistantContactCard card={{ cardType: 'schedule', name: 'Schedule receipt', projectID: 'project', taskID: 'task', prompt: 'Summarize', kind: 'daily', time: '09:30', times: ['09:30'] }} disabled={false} onOpen={() => {}} />
    </Scroll></If>
  </View>;
}
mount(() => <NavStack state={nav} class="flex-1">{route => {
  if (route === 'workspace') return <NavPage headerVisible={false} class="flex-1"><Fixture /></NavPage>;
  if (route === 'settings') return <NavPage testID="workspace-header-settings" title="Settings" class="flex-1" />;
  return <NavPage testID="workspace-header-page" headerVisible={false} headerBackVisible={false} headerTransparent class="flex-1 bg-background">
    <AssistantWallpaper />
    <View testID="workspace-header-left-edge" class="absolute left-0" style={{ top: 240, width: 6, height: 40 }} />
    <View testID="workspace-header-content" style={{ marginTop: assistantTranscriptTopInset(safeArea().top) }}><Text>{`Insets ${safeArea().top}/${safeArea().left}/${safeArea().right}`}</Text></View>
    <AssistantConversationHeader bot={bot} active={false} onBack={() => nav.pop()} onOpenSettings={() => nav.push('settings')} />
  </NavPage>;
}}</NavStack>);
