/** Synthetic artwork/content carrier; mounts production NSH components without a Host. */
import { AnimatedValue, batch, colorScheme, computed, effect, keyboardFrame, List, mount, platform, safeArea, Scroll, setColorScheme, signal, Text, View, type InputRef } from 'nsh';
import { Button, createNavStack, Input, NavPage, NavStack } from 'nsh/base';
import { AssistantConversationHeader, AssistantWallpaper, AssistantIdentity, AssistantTranscriptRow, assistantTranscriptTopInset } from './assistants-workspace';
import { AssistantComposerField } from './assistants-composer-field';
import { NativeComposerAttachmentMenu } from './composer-attachment-menu';
import { assistantQueueFrom, queuedAssistantMessage } from './assistants-presentation';
import { AssistantSwipeRow } from './assistants-swipe';
import { AssistantAvatar } from './assistants-avatar-live';
import { NativeTranscriptBody } from './transcript-body';
import { nativeBodyRows } from './transcript-body-model';
import { messageFrom } from './model';
import { language } from './i18n';
import { AssistantContactCard, createContactCardBranches } from './assistants-contact-card';
import { NativeSendFlight, NativeSendFlightRow, createNativeSendFlight } from './assistants-send-flight';
import { AssistantTailHeight } from './assistants-tail-height';
import { NativeSessionReplyStatus } from './transcript-tools-turn';
import { nativeSessionReplyStatus } from './transcript-tools-turn-model';
import { createNativeHistoryList } from './history-list';
import { createSessionReplyMotion, SessionReplyMotionRow } from './session-reply-motion';

language.set('zh-CN');
const bot = { id: 'artwork-fixture', name: 'Magpie 助理', avatarSeed: 'yuri-avatar:v1:round:capsule:cyan:neutral:1:fixture' };
const pinnedBot = { ...bot, id: 'pinned-artwork-fixture', name: '大小白' };
const nav = createNavStack<'workspace' | 'header' | 'settings' | 'tail' | 'session-flight'>(['workspace']);

function SessionFlightFixture() {
  const target = { kind: 'session' as const, id: 'flight-session', directory: '/workspace/project', title: 'Session flight' };
  const draft = signal('试一下普通会话消息。这是一条需要自动换行的长消息，用来比较飞行动画与落地后文字的布局。发送完成后，AI 会再回复一条多段消息。'), stage = signal(0), flew = signal(false), samples = signal(0);
  const flight = createNativeSendFlight(false);
  const user = messageFrom({ id: 'flight-user', role: 'user', text: draft() })!;
  const prior = messageFrom({ id: 'prior-user', role: 'user', text: '上一条消息' })!;
  const longHistory = signal(false);
  const earlier = Array.from({ length: 60 }, (_, index) => messageFrom({ id: `earlier-${index}`, role: 'user', text: `更早的消息 ${index + 1}` })!);
  const assistant = (finish?: string) => messageFrom({ id: 'flight-reply', role: 'assistant', parentID: user.id, finish, content: [{ type: 'text', text: finish ? '已收到消息' : '已收到消息。\n\n这是回复的第二段。\n\n这是回复的第三段。' }] })!;
  const rows = computed(() => nativeBodyRows([...(longHistory() ? earlier : []), prior, ...(stage() > 0 ? [user] : []), ...(stage() > 1 ? [assistant(stage() === 3 ? 'stop' : undefined)] : [])]).reverse());
  const history = createNativeHistoryList(rows);
  const motion = createSessionReplyMotion(() => true, history.indexOf);
  const replySamples = signal('');
  function firstPacket() {
    stage.set(2);
    const start = performance.now(), samples: number[] = [];
    const sample = async () => {
      const offset = motion.offset('flight-reply');
      samples.push(offset instanceof AnimatedValue ? Math.round(await offset.getValue()) : 0);
      if (performance.now() - start < 400) requestAnimationFrame(() => { void sample(); });
      else replySamples.set(`Reply offsets ${JSON.stringify(samples)}`);
    };
    requestAnimationFrame(() => { void sample(); });
  }
  const status = computed(() => nativeSessionReplyStatus(rows()[0], { sending: false, pendingID: stage() ? user.id : undefined, live: stage() === 2 }));
  let editor: InputRef | null = null;
  effect(() => { if (flight.moving()) flew.set(true); });
  const heights = new Set<number>();
  effect(() => { const height = flight.rowHeight(user.id); if (height !== undefined && height > 1) { heights.add(height); samples.set(heights.size); } });
  return <NavPage headerVisible={false} class="flex-1 bg-background">
    <View class="flex-row pt-16 px-4 gap-3">
      <Button testID="session-flight-first-packet" onPress={firstPacket}><Text>First packet</Text></Button>
      <Button testID="session-flight-long" onPress={() => longHistory.set(true)}><Text>Long</Text></Button>
      <Button testID="session-flight-final" onPress={() => stage.set(3)}><Text>Final reply</Text></Button>
      <Text>Send layout samples {samples()}</Text>
    </View>
    <List inverted onLoadMoreAtStart={() => {}} class="flex-1" contentStyle={{ paddingHorizontal: 12 }} each={history.keys()} keyExtractor={key => key}>
      {key => {
        const observed = history.observe(key);
        return <If when={observed()}>{row => <Each of={[key()]} key={id => id}>{id =>
          <NativeSendFlightRow flight={flight} id={row().head.id} render={measure =>
            <SessionReplyMotionRow motion={motion} rowKey={id()} track={(history.indexOf(id()) ?? Infinity) < 2} entering={id() === 'flight-reply'} gap={20}>
              <View class={row().head.role === 'user' ? 'pt-2' : 'gap-2'} style={{ flexShrink: 0 }} onLayout={event => measure(event.bounds.size.height + 20)}>
                <View style={{ backgroundColor: row().head.id === user.id ? '#ff00bb' : undefined }}>
                  <NativeTranscriptBody row={row()} sendFlight={flight} target={target} current={() => true} renderCard={() => null} />
                </View>
                <If when={rows()[0]?.key === row().key ? status() : null}>{value => <NativeSessionReplyStatus status={value()} current={() => true} />}</If>
              </View>
            </SessionReplyMotionRow>} />
        }</Each>}</If>;
      }}
    </List>
    <View class="flex-row items-center px-4 pb-12 gap-2">
      <Input testID="session-flight-composer" ref={node => { editor = node; }} class="flex-1" value={draft()} />
      <Button testID="session-flight-send" onPress={() => {
        if (!editor) return;
        const source = editor.measure();
        batch(() => { draft.set(''); flight.begin(user.id, user.text, source, 0, true); stage.set(1); });
      }}><Text>Send</Text></Button>
    </View>
    <If when={flew()}><View testID="session-flight-started" style={{ position: 'absolute', bottom: 0, left: 0, width: 1, height: 1 }} /></If>
    <If when={!!flight.pending()}><NativeSendFlight flight={flight} /></If>
    <If when={!!replySamples()}><Text style={{ position: 'absolute', opacity: 0 }}>{replySamples()}</Text></If>
  </NavPage>;
}

function TailFixture() {
  const stage = signal(0), samples = signal(0), holdFlight = signal(false), shortReply = signal(false);
  const heights = new Set<number>();
  const history = ['user', ...Array.from({ length: 29 }, (_, index) => `earlier-${index + 1}`)];
  const reply = computed(() => nativeBodyRows([messageFrom({ messageID: 'reply', role: 'assistant', assistantID: bot.id, turnID: 'reply-turn', status: stage() >= 2 ? 'complete' : 'streaming',
    createdAt: stage() >= 2 ? 1800000000000 : undefined,
    parts: [{ type: 'text', text: shortReply() ? '我在，大白老板。' : stage() >= 2 ? '正式回复已经完成。\n\n**这里是最终正文。**\n\n还有第三段说明。' : '回复正在生成。' }] })!], [], bot.id)[0]!);
  return <NavPage headerVisible={false} class="flex-1 bg-background">
    <Button testID="workspace-grow-tail" class="mt-20 min-h-11" onPress={() => { heights.clear(); samples.set(0); stage.set(stage() + 1); }}><Text>Grow reply</Text></Button>
    <Button testID="workspace-hold-tail" onPress={() => holdFlight.set(true)}><Text>Hold flight</Text></Button>
    <Button testID="workspace-short-tail" onPress={() => shortReply.set(true)}><Text>Short reply</Text></Button>
    <Text testID="workspace-tail-samples">{`Reply height samples ${samples()}`}</Text>
    <List testID="workspace-tail-history" class="flex-1" inverted each={stage() ? ['reply', ...history] : history}
      header={() => <View><AssistantTailHeight enabled><View style={{ height: stage() >= (shortReply() ? 2 : 1) ? 0 : 44 }} /></AssistantTailHeight><View style={{ height: 96 }} /></View>}>
      {id => <If when={id() === 'reply'} else={<View style={{ height: 100 }}><Text>{id()}</Text></View>}>
        <View onLayout={event => {
          const h = Math.round(event.bounds.size.height);
          if (h > 1 && !heights.has(h)) { heights.add(h); samples.set(heights.size); }
        }}><AssistantTailHeight testID="workspace-tail-reply" enabled entering paused={!shortReply() && stage() === 1 || holdFlight()}>
          <AssistantTranscriptRow enabled outgoing={false} bot={bot} active={false}>
            <NativeTranscriptBody row={reply()} contactBot={bot} target={{ kind: 'assistant', id: bot.id, title: bot.name, directory: '/workspace' }} current={() => true} renderCard={() => null} />
          </AssistantTranscriptRow>
        </AssistantTailHeight></View>
      </If>}
    </List>
  </NavPage>;
}
function Fixture() {
  setColorScheme('light');
  const chat = signal(false), edited = signal(false), suffix = signal(''), revealed = signal<string | null>(null);
  const draft = signal('测试发送动画'), sent = signal(false);
  const lane = { scope: null, generation: 0, current: () => true, request: async (path: string) => {
    if (path !== '/api/git/branches?directory=%2Fworkspace%2Fproject') throw new Error('Unexpected directory');
    return { current: 'review-branch' };
  } };
  const branches = createContactCardBranches(() => lane);
  const flight = createNativeSendFlight(true);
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
    messageFrom({ id: 'question', role: 'user', assistantID: bot.id, turnID: 'first', createdAt: new Date(2027, 0, 15, 0, 5).getTime(), text: '帮我整理一下今天的进展。' })!,
    messageFrom({ id: 'follow-up', role: 'user', assistantID: bot.id, turnID: 'second', createdAt: new Date(2027, 0, 15, 0, 6).getTime(), text: '明天的安排也帮我看看。' })!,
    messageFrom({ id: 'answer', role: 'assistant', assistantID: bot.id, turnID: 'first', createdAt: new Date(2027, 0, 15, 16, 28).getTime(), parts: [
      { type: 'reasoning', text: 'Internal trace' }, { type: 'text', text: 'yuri.settle.completed' },
      { type: 'text', text: '已经整理好了。\n\n1. **项目进展**：核心功能已完成。\n2. **下一步**：验证手机上的布局和交互。' + suffix() },
    ] })!,
    ...(sent() ? [messageFrom({ messageID: 'sent', role: 'user', text: '测试发送动画' })!] : []),
  ], [], bot.id).reverse());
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
      <Button testID="workspace-open-tail" class="min-h-11 justify-center" onPress={() => nav.push('tail')}><Text>Reply growth preview</Text></Button>
      <Button testID="workspace-open-session-flight" class="min-h-11 justify-center" onPress={() => nav.push('session-flight')}><Text>Session send preview</Text></Button>
      <Text class="text-3xl font-bold text-foreground">Bots</Text>
      <AssistantSwipeRow binding={pinnedBot} generation={0} id={pinnedBot.id} name={pinnedBot.name} pinned disabled={false} revealed={null} onReveal={() => {}} onOpen={() => chat.set(true)} onEdit={() => edited.set(true)} onDelete={() => {}} onMenu={() => edited.set(true)}>
        <AssistantAvatar bot={pinnedBot} size={64} active={false} /><View style={{ width: 96, minWidth: 0, maxWidth: 96 }}><Text class="text-foreground text-center" style={{ numberOfLines: 1, textOverflow: 'ellipsis' }}>{pinnedBot.name}</Text></View>
      </AssistantSwipeRow>
      <AssistantSwipeRow binding={bot} generation={0} id={bot.id} name={bot.name} pinned={false} disabled={false} revealed={revealed()} onReveal={id => revealed.set(id)} onOpen={() => chat.set(true)} onEdit={() => edited.set(true)} onDelete={() => {}} onMenu={() => edited.set(true)}>
        <AssistantAvatar bot={bot} active={false} /><View class="flex-1 gap-1"><Text class="font-semibold text-foreground">{bot.name}</Text><Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>换个新头像，好了。看看合不合眼缘，不满意我再换。</Text></View>
      </AssistantSwipeRow>
    </View>}>
      <View class="py-4"><AssistantIdentity bot={{ ...bot, working: sent() }} active={true} onPress={() => edited.set(true)} /></View>
      <List inverted class="flex-1" contentClass="px-6 gap-4 py-4" each={rows().map(row => row.key)} keyExtractor={key => key}>{key => {
        const row = () => rows().find(row => row.key === key())!;
        return <If when={row()}>{row => <NativeSendFlightRow flight={flight} id={row().head.id} render={measure => <View style={{ flexShrink: 0 }} onLayout={event => measure(event.bounds.size.height)}><AssistantTranscriptRow
        enabled outgoing={row().head.role === 'user'} bot={bot} active={false} queued={queuedAssistantMessage(queue(), row().head, bot.id)} date={row().contact?.date}>
        <NativeTranscriptBody row={row()} sendFlight={flight} contactBot={bot} target={{ kind: 'assistant', id: bot.id, title: bot.name, directory: '/workspace' }} current={() => true} renderCard={() => null} />
      </AssistantTranscriptRow></View>} />}</If>;
      }}</List>
      <View class="flex-row px-6 pb-6 items-center gap-2"><Input testID="workspace-draft" ref={value => { editor = value; }} class="flex-1" value={draft()} onChange={event => draft.set(event.value)} />
        <Button testID="workspace-send" onPress={() => { if (!editor) return; const source = editor.measure(); batch(() => { flight.begin('sent', draft(), source, 0, true); draft.set(''); sent.set(true); }); }}><Text>Send</Text></Button>
      </View>
      <If when={flew()}><View testID="workspace-flight-started" style={{ position: 'absolute', bottom: 0, left: 0, width: 1, height: 1 }} /></If>
      <NativeSendFlight flight={flight} seed={bot.avatarSeed} />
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
  if (route === 'tail') return <TailFixture />;
  if (route === 'session-flight') return <SessionFlightFixture />;
  if (route === 'settings') return <NavPage testID="workspace-header-settings" title="Settings" class="flex-1" />;
  const android = platform.os === 'android';
  const draft = signal('');
  const sent = signal('');
  return <NavPage testID="workspace-header-page" headerVisible={android} headerBackVisible={android} headerTransparent class="flex-1 bg-background">
    <AssistantWallpaper />
    <View testID="workspace-header-left-edge" class="absolute left-0" style={{ top: 240, width: 6, height: 40 }} />
    <View testID="workspace-header-content" style={{ marginTop: assistantTranscriptTopInset(safeArea().top) }}><Text>{`Insets ${safeArea().top}/${safeArea().left}/${safeArea().right}`}</Text></View>
    <AssistantConversationHeader bot={bot} active={false} onBack={() => nav.pop()} onOpenSettings={() => nav.push('settings')} />
    <View class="absolute inset-x-0 bottom-0 px-3" style={{ paddingBottom: keyboardFrame().height > 0 ? 'calc(env(keyboard-inset-height) + 8px)' : 'calc(env(safe-area-inset-bottom) + 8px)' }}>
      <Text testID="workspace-header-sent">{sent()}</Text>
      <AssistantComposerField value={draft()} placeholder="Message" onChange={draft.set} onSubmit={() => { sent.set(draft()); draft.set(''); }}
        attachment={merged => <NativeComposerAttachmentMenu glass={merged() ? 'grouped' : 'standalone'} testID="composer-attach" disabled={false} onSelect={sent.set} />} />
    </View>
  </NavPage>;
}}</NavStack>);
