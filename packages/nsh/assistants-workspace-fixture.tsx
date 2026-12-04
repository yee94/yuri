/** Synthetic artwork/content carrier; mounts production NSH components without a Host. */
import { batch, colorScheme, computed, effect, keyboardFrame, List, mount, safeArea, Scroll, setColorScheme, signal, Text, View, type InputRef, type ViewRef } from 'nsh';
import { Button, createNavStack, Input, NavPage, NavStack } from 'nsh/base';
import { AssistantConversationHeader, AssistantWallpaper, AssistantIdentity, AssistantTranscriptRow, assistantTranscriptTopInset } from './assistants-workspace';
import { AssistantComposerField } from './assistants-composer-field';
import { NativeComposerAttachmentMenu } from './composer-attachment-menu';
import { assistantQueueFrom, queuedAssistantMessage } from './assistants-presentation';
import { AssistantSwipeRow } from './assistants-swipe';
import { AssistantAvatar } from './assistants-avatar-live';
import { NativeTranscriptBody } from './transcript-body';
import { isRestartNotice } from '../ui/src/components/chat/message/assistantErrorPresentation';
import { nativeBodyRows, nativeMessageEntry } from './transcript-body-model';
import { messageFrom } from './model';
import { language, t } from './i18n';
import { AssistantContactCard, createContactCardBranches } from './assistants-contact-card';
import { NativeSendFlightRow, createNativeSendFlight } from './assistants-send-flight';
import { createNativeReplyStatusPresentation, NativeSessionReplyFooter, NativeSessionReplyStatus, NativeTurnHeader } from './transcript-tools-turn';
import { nativeRowTurnPresentation, nativeSessionReplyStatus, nativeSessionRowGap, nativeTurnHeaderMessage } from './transcript-tools-turn-model';
import { createNativeHistoryList } from './history-list';
import { createSessionReplyMotion, SessionReplyMotionRow, SessionReplyMotionTail } from './session-reply-motion';
import { NativeComposerSend } from './composer-send';

language.set('zh-CN');
const bot = { id: 'artwork-fixture', name: 'Magpie 助理', avatarSeed: 'yuri-avatar:v1:round:capsule:cyan:neutral:1:fixture' };
const pinnedBot = { ...bot, id: 'pinned-artwork-fixture', name: '大小白' };
const nav = createNavStack<'workspace' | 'header' | 'settings' | 'tail' | 'session-flight' | 'session-media' | 'bot-media'>(['workspace']);

function MediaFlightFixture(props: { contact: boolean }) {
  const target = { kind: props.contact ? 'assistant' as const : 'session' as const, id: props.contact ? bot.id : 'media-session', directory: '/workspace', title: 'Media flight' };
  const draft = signal(''), sent = signal(false), started = signal(false), focused = signal(false), composerHeight = signal(0);
  let listMetrics: { contentHeight: number; viewportHeight: number } | null = null;
  const readMetrics = () => listMetrics ?? { contentHeight: composerHeight() + 140, viewportHeight: 700 };
  const flight = createNativeSendFlight(props.contact, composerHeight, undefined, readMetrics);
  const file = props.contact
    ? { type: 'file', filename: 'flight.pdf', attachmentID: 'flight', sha256: 'a'.repeat(64), size: 12, mime: 'application/pdf', generation: 1 }
    : { type: 'file', filename: 'flight.pdf', uri: 'file:///workspace/flight.pdf', mime: 'application/pdf' };
  const photo = { type: 'file', filename: 'flight.png', mime: 'image/png', url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHgAAABQCAIAAABd+SbeAAAA3UlEQVR4nO3QMQ0CAQBFsfOCDWzghRkvOGDBBjYwgQeW9y9pUgU9Lo/X6Xzf19M58jXRu/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7zo+t9vpXJ/30xEtWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl87Q8/tHfGiUSW6AgAAAAASUVORK5CYII=' };
  const previous = messageFrom({ messageID: 'media-previous', role: 'user', text: 'Previous message', createdAt: 1700000000000 })!;
  const outgoing = signal(previous);
  const replaceDuringSend = signal(false), echoKeptFlight = signal(false);
  const rows = computed(() => nativeBodyRows(sent() ? [previous, outgoing()] : [previous], [], props.contact ? bot.id : undefined));
  const history = createNativeHistoryList(rows);
  let editor: InputRef | null = null, strip: ViewRef | null = null;
  const bind = (value: InputRef | null) => { editor = value; };
  effect(() => {
    if (!flight.moving()) return;
    started.set(true);
    if (!replaceDuringSend()) return;
    const timer = setTimeout(() => {
      const message = outgoing();
      const body = [{ type: 'text', text: 'Updated' }];
      outgoing.set({ ...message, text: 'Updated', content: body, contextContent: body, files: [] });
      requestAnimationFrame(() => echoKeptFlight.set(flight.moving()));
    }, 110);
    return () => clearTimeout(timer);
  });
  async function send() {
    if (!editor || sent()) return;
    const body = draft();
    const source = await (strip ?? editor).measure();
    const message = messageFrom({ messageID: 'media-outgoing', role: 'user', createdAt: 1700000001000, parts: [{ type: 'text', text: body }, file, ...(!props.contact ? [photo] : [])] })!;
    batch(() => { flight.begin(message.id, Promise.resolve(source), { reserveRow: true, media: true }); outgoing.set(message); draft.set(''); sent.set(true); });
  }
  const button = <NativeComposerSend disabled={sent()} inFlight={false} onPress={send} />;
  return <NavPage headerVisible={false} class="flex-1 bg-background">
    <Text style={{ position: 'absolute', top: 70, opacity: 0 }}>{`Editor ${focused() ? 'focused' : 'blurred'} ${Math.round(keyboardFrame().height)}`}</Text>
    <Button testID="media-replace-during-send" onPress={() => replaceDuringSend.set(true)}><Text>Replace during send</Text></Button>
    <List testID="media-transcript" ref={flight.transcriptRef} initialScrollAtEnd maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 40 }} class="flex-1" each={history.keys()} keyExtractor={key => key}
      onScroll={event => { if (event.contentSize.height > 0 && event.size.height > 0) listMetrics = { contentHeight: event.contentSize.height, viewportHeight: event.size.height }; }}
      footer={() => <View testID="media-inset" style={{ height: flight.composerInset() + 16 }} />}>
      {key => {
        const observed = history.observe(key);
        return <If when={observed()}>{row => <NativeSendFlightRow flight={flight} id={row().head.id} hasAttachments={row().head.files.length > 0} render={measure =>
          <View testID={`media-row-${row().head.id}`} style={{ flexShrink: 0, paddingHorizontal: 12, paddingVertical: 4 }} onLayout={event => measure(event.bounds.size.height)}>
            <AssistantTranscriptRow enabled={props.contact} outgoing bot={bot} active={false}>
              <NativeTranscriptBody row={row()} sendFlight={flight} target={target} contactBot={props.contact ? bot : undefined} current={() => true} renderCard={() => null} />
            </AssistantTranscriptRow>
          </View>} />}</If>;
      }}
    </List>
    <View class="absolute inset-x-0 bottom-0 px-3" style={{ paddingBottom: keyboardFrame().height > 0 ? 'calc(env(keyboard-inset-height) + 8px)' : 'calc(env(safe-area-inset-bottom) + 8px)' }}
      onLayout={event => composerHeight.set(event.bounds.size.height)}>
      <If when={!sent()}><View ref={value => { strip = value; }} style={{ height: 72 }}><Text>Composer attachment</Text></View></If>
      <If when={props.contact} else={<View class="flex-row items-center">
        <Input testID="composer" class="flex-1 min-h-11" multiline value={draft()} ref={bind} onChange={event => draft.set(event.value)}
          onFocus={() => focused.set(true)} onBlur={() => focused.set(false)} />{button}
      </View>}><AssistantComposerField value={draft()} placeholder="Message" editorRef={bind} onChange={value => draft.set(value)}
        onFocusChange={value => focused.set(value)} attachment={() => null}>{button}</AssistantComposerField></If>
    </View>
    <If when={started()}><View testID="media-flight-started" style={{ position: 'absolute', bottom: 0, left: 0, width: 1, height: 1 }} /></If>
    <If when={echoKeptFlight()}><View testID="media-echo-kept-flight" style={{ position: 'absolute', bottom: 0, left: 2, width: 1, height: 1 }} /></If>
  </NavPage>;
}

function SessionFlightFixture() {
  const target = { kind: 'session' as const, id: 'flight-session', directory: '/workspace/project', title: 'Session flight' };
  const draft = signal('试一下普通会话消息。这是一条需要自动换行的长消息，用来比较飞行动画与落地后文字的布局。发送完成后，AI 会再回复一条多段消息。'), stage = signal(0), flew = signal(false), samples = signal(0);
  const longDraft = Array.from({ length: 10 }, (_, index) => `${index + 1}_SuperLongBubbleLineForClippingAndMorphVerification_0123456789_ABCDEFGH`).join('  \n');
  const collapsed = signal(false), sentText = signal(draft());
  let listMetrics: { contentHeight: number; viewportHeight: number } | null = null;
  let viewportHeight = 0;
  const readMetrics = () => listMetrics ?? (viewportHeight > 0 ? { contentHeight: longHistory() ? viewportHeight + 1200 : 120, viewportHeight } : null);
  const flight = createNativeSendFlight(false, undefined, { observe: (id, listener) => motion.observe(id, listener) }, readMetrics);
  // @send-benchmark session
  const userID = 'flight-user', createdAt = Date.now();
  const user = computed(() => messageFrom({ id: userID, role: 'user', text: sentText(), time: { created: createdAt } })!);
  const prior = messageFrom({ id: 'prior-user', role: 'user', text: '上一条消息' })!;
  const longHistory = signal(false);
  const earlier = Array.from({ length: 60 }, (_, index) => messageFrom({ id: `earlier-${index}`, role: 'user', text: `更早的消息 ${index + 1}` })!);
  const tool = signal('');
  const measureSpacing = signal(false), growReply = signal(false), toolPhase = signal<'running' | 'completed' | undefined>(undefined), toolFirst = signal(false);
  const restartMode = signal<'none' | 'tools' | 'markdown'>('none');
  const assistant = (finish?: string) => {
    const spacing = measureSpacing();
    const content: unknown[] = spacing && toolFirst()
      ? [{ type: 'tool', id: 'spacing-lead-tool', tool: 'question', state: { status: 'completed', input: {} } }]
      : [{ type: 'text', text: spacing || finish ? '已收到消息' : '已收到消息。\n\n这是回复的第二段。\n\n这是回复的第三段。' }];
    if (spacing && toolPhase()) content.push({ type: 'tool', id: 'spacing-tool', tool: 'question', state: { status: toolPhase(), input: {} } });
    if (spacing && growReply()) content.push({ type: 'text', id: 'spacing-text', text: '这是回复的第二段。\n\n第三段。' });
    if (!finish && tool()) content.push({ type: 'tool', id: 'status-tool', tool: tool(), state: { status: 'running', input: {} } });
    return messageFrom({ id: 'flight-reply', role: 'assistant', parentID: userID, finish: restartMode() === 'none' ? finish : undefined, content })!;
  };
  const restartNotice = messageFrom({ id: 'spacing-restart', type: 'synthetic', description: 'Continuing after restart', time: { created: createdAt + 1500 } })!;
  const assistantAfterRestart = (finish?: string) => messageFrom({
    id: 'flight-reply-after-restart', role: 'assistant', parentID: userID, finish,
    content: restartMode() === 'tools'
      ? [{ type: 'tool', id: 'spacing-after-tool', tool: 'question', state: { status: 'completed', input: {} } }]
      : [{ type: 'text', id: 'spacing-after-text', text: '重启后继续的正文。' }],
  })!;
  const rows = computed(() => nativeBodyRows([
    ...(longHistory() ? earlier : []),
    prior,
    ...(stage() > 0 ? [user()] : []),
    ...(stage() > 1 ? [assistant(stage() === 3 ? 'stop' : undefined)] : []),
    ...(stage() > 1 && restartMode() !== 'none' ? [restartNotice, assistantAfterRestart(stage() === 3 ? 'stop' : undefined)] : []),
  ]));
  const history = createNativeHistoryList(rows);
  const motion = createSessionReplyMotion(() => true, history.indexOf, readMetrics);
  const replySamples = signal('');
  const replyDuringSend = signal(false);
  function firstPacket() {
    stage.set(2);
    const start = performance.now(), samples: number[] = [];
    const sample = async () => {
      samples.push(Math.round(await motion.displacement('flight-reply')));
      // The reply motion springs: its last sub-pixel tail settles after the visible motion.
      if (performance.now() - start < 600) requestAnimationFrame(() => { void sample(); });
      else replySamples.set(`Reply offsets ${JSON.stringify(samples)}`);
    };
    requestAnimationFrame(() => { void sample(); });
  }
  const status = createNativeReplyStatusPresentation(() => nativeSessionReplyStatus(rows().at(-1), {
    sending: false, pendingID: stage() ? userID : undefined, live: stage() === 2, sessionID: target.id, translate: t,
  }), () => true);
  const statusSamples = signal('');
  const pendingHeader = () => measureSpacing() && stage() === 1;
  const headerStatus = () => !!status.displayed() && stage() === 1;
  const gap = (row: ReturnType<typeof rows>[number]) => {
    const list = rows(), index = list.findIndex(entry => entry.key === row.key);
    if (index < 0) return 0;
    return nativeSessionRowGap(list, index, { suppressTailGap: headerStatus() && index === list.length - 1 && !pendingHeader() });
  };
  function sampleStatusChange() {
    tool.set('bash');
    const start = performance.now(), opacity: number[] = [], labels = new Set<string>();
    const sample = async () => {
      labels.add(status.paintedLabel());
      opacity.push(Math.round((await status.opacity.getValue()) * 100));
      if (performance.now() - start < 800) requestAnimationFrame(() => { void sample(); });
      else statusSamples.set(`Status samples ${JSON.stringify({ opacity, labels: [...labels] })}`);
    };
    setTimeout(() => tool.set('read'), 80);
    requestAnimationFrame(() => { void sample(); });
  }
  let editor: InputRef | null = null;
  effect(() => {
    if (!flight.moving()) return;
    flew.set(true);
    if (replyDuringSend()) firstPacket();
  });
  const heights = new Set<number>();
  effect(() => { const height = flight.rowHeight(userID); if (height !== undefined && height > 1) { heights.add(height); samples.set(heights.size); } });
  return <NavPage headerVisible={false} class="flex-1 bg-background">
    <View class="flex-row pt-16 px-4 gap-3">
      <Button testID="session-flight-first-packet" onPress={firstPacket}><Text>First packet</Text></Button>
      <Button testID="session-flight-long" onPress={() => longHistory.set(true)}><Text>Long</Text></Button>
      <Button testID="session-flight-final" onPress={() => stage.set(3)}><Text>Final reply</Text></Button>
      <Text>Send layout samples {samples()}</Text>
    </View>
    <Button testID="session-flight-reply-during-send" onPress={() => replyDuringSend.set(true)}><Text>Reply during send</Text></Button>
    <Button testID="session-flight-collapse-draft" style={{ position: 'absolute', top: 36, right: 12 }} onPress={() => { collapsed.set(true); draft.set(longDraft); }}><Text>Collapsed draft</Text></Button>
    <Button testID="session-flight-change-status" onPress={sampleStatusChange}><Text>Change status</Text></Button>
    <Button testID="session-flight-measure-spacing" onPress={() => measureSpacing.set(true)}><Text>Measure spacing</Text></Button>
    <If when={measureSpacing()}><View class="flex-row gap-3">
      <Button testID="session-flight-tool-first" onPress={() => toolFirst.set(!toolFirst())}><Text>Tool first</Text></Button>
      <Button testID="session-flight-tool" onPress={() => toolPhase.set(toolPhase() === 'completed' ? undefined : toolPhase() ? 'completed' : 'running')}><Text>Update tool</Text></Button>
      <Button testID="session-flight-grow-reply" onPress={() => growReply.set(true)}><Text>Grow reply</Text></Button>
      <Button testID="session-flight-restart" onPress={() => restartMode.set(restartMode() === 'none' ? 'tools' : restartMode() === 'tools' ? 'markdown' : 'none')}><Text>Restart</Text></Button>
    </View></If>
    <If when={!!statusSamples()}><Text style={{ position: 'absolute', left: 0, top: 0, height: 1, opacity: 0 }}>{statusSamples()}</Text></If>
    <List ref={flight.transcriptRef} initialScrollAtEnd maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 40 }} class="flex-1" contentStyle={{ paddingHorizontal: 12 }} each={history.keys()} keyExtractor={key => key}
      onLayout={event => { if (event.bounds.size.height > 0) viewportHeight = event.bounds.size.height; }}
      onScroll={event => { if (event.contentSize.height > 0 && event.size.height > 0) listMetrics = { contentHeight: event.contentSize.height, viewportHeight: event.size.height }; }}
      footer={() => <SessionReplyMotionTail motion={motion} enabled gap={headerStatus() ? 32 : 0}>
        <If when={pendingHeader()}><NativeTurnHeader message={nativeTurnHeaderMessage(rows().at(-1)!)} modelName="Fixture" /></If>
        <If when={headerStatus()}><NativeSessionReplyStatus presentation={status} current={() => true} /></If>
      </SessionReplyMotionTail>}>
      {key => {
        const observed = history.observe(key);
        return <If when={observed()}>{row => <Each of={[key()]} key={id => id}>{id => {
          const isRestart = () => isRestartNotice(nativeMessageEntry(row().head).info);
          const hasHeader = () => row().head.role === 'assistant' && nativeRowTurnPresentation(row(), stage() === 2)?.header === true;
          const isLastRow = () => rows().at(-1)?.key === row().key;
          return <NativeSendFlightRow flight={flight} id={row().head.id} render={measure =>
            <SessionReplyMotionRow motion={motion} rowKey={id()} track={(history.indexOf(id()) ?? -1) >= history.keys().length - 2 && !flight.locksRow(id())} entering={id() === 'flight-reply'} gap={gap(row())} testID={`session-flight-row-${id()}`}>
              <View class={row().head.role === 'user' && !isRestart() ? 'pt-2' : ''} style={{ flexShrink: 0 }} onLayout={event => measure(event.bounds.size.height + gap(row()))}>
                <If when={hasHeader()}><NativeTurnHeader message={nativeTurnHeaderMessage(row())} modelName="Fixture" /></If>
                <View style={{ backgroundColor: row().head.id === userID && !collapsed() ? '#ff00bb' : undefined }}>
                  <NativeTranscriptBody row={row()} sendFlight={flight} target={target} current={() => true} renderCard={() => null} live={stage() === 2}
                    collapsibleUserMessages={collapsed()}
                    hasTurnHeader={hasHeader()} trailingReplyChrome={row().head.role === 'assistant' && isLastRow() && (!!status.displayed() || stage() === 3)} />
                </View>
                <If when={measureSpacing() && row().head.role === 'user' && !isRestart()}><View testID={`session-flight-user-actions-${row().head.id}`} class="h-6 justify-center"><Text>User actions</Text></View></If>
                <If when={row().head.role === 'assistant' && isLastRow() && !!status.displayed()}><NativeSessionReplyStatus presentation={status} current={() => true} /></If>
                <If when={row().head.role === 'assistant' && isLastRow() && stage() === 3}><NativeSessionReplyFooter>
                  <View testID="session-flight-footer" class="h-6 justify-center"><Text>Reply actions</Text></View>
                </NativeSessionReplyFooter></If>
              </View>
            </SessionReplyMotionRow>} />;
        }}</Each>}</If>;
      }}
    </List>
    <View class="flex-row items-center px-4 pb-12 gap-2">
      <Input testID="session-flight-composer" ref={node => { editor = node; }} class="flex-1" value={draft()} />
      <Button testID="session-flight-send" onPress={() => {
        if (!editor) return;
        const source = editor.measure();
        batch(() => { sentText.set(draft()); draft.set(''); flight.begin(userID, source, { reserveRow: true }); stage.set(1); });
      }}><Text>Send</Text></Button>
    </View>
    <If when={flew()}><View testID="session-flight-started" style={{ position: 'absolute', bottom: 0, left: 0, width: 1, height: 1 }} /></If>
    <If when={!!replySamples()}><Text style={{ position: 'absolute', opacity: 0 }}>{replySamples()}</Text></If>
  </NavPage>;
}

function TailFixture() {
  const stage = signal(0), samples = signal(0), shortReply = signal(false);
  const heights = new Set<number>();
  const history = [...Array.from({ length: 29 }, (_, index) => `earlier-${29 - index}`), 'user'];
  const keys = computed(() => stage() ? [...history, 'reply'] : history);
  const motion = createSessionReplyMotion(() => true, key => {
    const index = keys().indexOf(key);
    return index < 0 ? undefined : index;
  });
  const reply = computed(() => nativeBodyRows([messageFrom({ messageID: 'reply', role: 'assistant', assistantID: bot.id, turnID: 'reply-turn', status: stage() >= 2 ? 'complete' : 'streaming',
    createdAt: stage() >= 2 ? 1800000000000 : undefined,
    parts: [{ type: 'text', text: shortReply() ? '我在，大白老板。' : stage() >= 2 ? '正式回复已经完成。\n\n**这里是最终正文。**\n\n还有第三段说明。' : '回复正在生成。' }] })!], [], bot.id)[0]!);
  return <NavPage headerVisible={false} class="flex-1 bg-background">
    <Button testID="workspace-grow-tail" class="mt-20 min-h-11" onPress={() => { heights.clear(); samples.set(0); stage.set(stage() + 1); }}><Text>Grow reply</Text></Button>
    <Button testID="workspace-short-tail" onPress={() => shortReply.set(true)}><Text>Short reply</Text></Button>
    <Text testID="workspace-tail-samples">{`Reply height samples ${samples()}`}</Text>
    <List testID="workspace-tail-history" class="flex-1" initialScrollAtEnd maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 40 }} each={keys()}
      footer={() => <View><SessionReplyMotionTail motion={motion} enabled gap={0}><View style={{ height: stage() >= (shortReply() ? 2 : 1) ? 0 : 44 }} /></SessionReplyMotionTail><View style={{ height: 96 }} /></View>}>
      {id => <If when={id() === 'reply'} else={
        <SessionReplyMotionRow motion={motion} entering={false} track={false} rowKey={id()} gap={0}>
          <View style={{ height: 100 }}><Text>{id()}</Text></View>
        </SessionReplyMotionRow>}>
        <View onLayout={event => {
          const h = Math.round(event.bounds.size.height);
          if (h > 1 && !heights.has(h)) { heights.add(h); samples.set(heights.size); }
        }}>
          <SessionReplyMotionRow motion={motion} entering track rowKey={id()} gap={0} testID="workspace-tail-reply">
          <AssistantTranscriptRow enabled outgoing={false} bot={bot} active={false}>
            <NativeTranscriptBody row={reply()} contactBot={bot} target={{ kind: 'assistant', id: bot.id, title: bot.name, directory: '/workspace' }} current={() => true} renderCard={() => null} />
          </AssistantTranscriptRow>
          </SessionReplyMotionRow>
        </View>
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
  // @send-benchmark assistant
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
      <Button testID="workspace-open-tail" class="min-h-11 justify-center" onPress={() => nav.push('tail')}><Text>Reply growth preview</Text></Button>
      <Button testID="workspace-open-session-flight" class="min-h-11 justify-center" onPress={() => nav.push('session-flight')}><Text>Session send preview</Text></Button>
      <Button testID="workspace-open-session-media" onPress={() => nav.push('session-media')}><Text>Session media</Text></Button>
      <Button testID="workspace-open-bot-media" onPress={() => nav.push('bot-media')}><Text>Bot media</Text></Button>
      <Text class="text-3xl font-bold text-foreground">Bots</Text>
      <AssistantSwipeRow binding={pinnedBot} generation={0} id={pinnedBot.id} name={pinnedBot.name} pinned disabled={false} revealed={null} onReveal={() => {}} onOpen={() => chat.set(true)} onEdit={() => edited.set(true)} onDelete={() => {}} onMenu={() => edited.set(true)}>
        <AssistantAvatar bot={pinnedBot} size={64} active={false} /><View style={{ width: 96, minWidth: 0, maxWidth: 96 }}><Text class="text-foreground text-center" style={{ numberOfLines: 1, textOverflow: 'ellipsis' }}>{pinnedBot.name}</Text></View>
      </AssistantSwipeRow>
      <AssistantSwipeRow binding={bot} generation={0} id={bot.id} name={bot.name} pinned={false} disabled={false} revealed={revealed()} onReveal={id => revealed.set(id)} onOpen={() => chat.set(true)} onEdit={() => edited.set(true)} onDelete={() => {}} onMenu={() => edited.set(true)}>
        <AssistantAvatar bot={bot} active={false} /><View class="flex-1 gap-1"><Text class="font-semibold text-foreground">{bot.name}</Text><Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>换个新头像，好了。看看合不合眼缘，不满意我再换。</Text></View>
      </AssistantSwipeRow>
    </View>}>
      <View class="py-4"><AssistantIdentity bot={{ ...bot, working: sent() }} active={true} pauseAvatar={!!flight.pending()} onPress={() => edited.set(true)} /></View>
       <List ref={flight.transcriptRef} initialScrollAtEnd maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 40 }} class="flex-1" contentClass="px-6 gap-4 py-4" each={rows().map(row => row.key)} keyExtractor={key => key}>{key => {
        const row = () => rows().find(row => row.key === key())!;
        return <If when={row()}>{row => <NativeSendFlightRow flight={flight} id={row().head.id} render={measure => <View style={{ flexShrink: 0 }} onLayout={event => measure(event.bounds.size.height)}><AssistantTranscriptRow
        enabled outgoing={row().head.role === 'user'} bot={bot} active={false} queued={queuedAssistantMessage(queue(), row().head, bot.id)} date={row().contact?.date}>
        <NativeTranscriptBody row={row()} sendFlight={flight} contactBot={bot} target={{ kind: 'assistant', id: bot.id, title: bot.name, directory: '/workspace' }} current={() => true} renderCard={() => null} />
      </AssistantTranscriptRow></View>} />}</If>;
      }}</List>
      <View class="flex-row px-6 pb-6 items-center gap-2"><Input testID="workspace-draft" ref={value => { editor = value; }} class="flex-1" value={draft()} onChange={event => draft.set(event.value)} />
        <Button testID="workspace-send" onPress={() => { if (!editor) return; const source = editor.measure(); batch(() => { flight.begin('sent', source, { reserveRow: true }); draft.set(''); sent.set(true); }); }}><Text>Send</Text></Button>
      </View>
      <If when={flew()}><View testID="workspace-flight-started" style={{ position: 'absolute', bottom: 0, left: 0, width: 1, height: 1 }} /></If>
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
  if (route === 'session-media' || route === 'bot-media') return <MediaFlightFixture contact={route === 'bot-media'} />;
  if (route === 'settings') return <NavPage testID="workspace-header-settings" title="Settings" class="flex-1" />;
  const draft = signal('');
  const sent = signal('');
  return <NavPage testID="workspace-header-page" headerVisible={false} class="flex-1 bg-background">
    <AssistantWallpaper />
    <View testID="workspace-header-left-edge" class="absolute left-0" style={{ top: 240, width: 6, height: 40 }} />
    <View testID="workspace-header-content" style={{ marginTop: assistantTranscriptTopInset(safeArea().top) }}><Text>{`Insets ${safeArea().top}/${safeArea().left}/${safeArea().right}`}</Text></View>
    <AssistantConversationHeader bot={bot} active={false} onBack={() => nav.pop()} onOpenSettings={() => nav.push('settings')} />
    <View class="absolute inset-x-0 bottom-0 px-3" style={{ paddingBottom: keyboardFrame().height > 0 ? 'calc(env(keyboard-inset-height) + 8px)' : 'calc(env(safe-area-inset-bottom) + 8px)' }}>
      <Text testID="workspace-header-sent">{sent()}</Text>
      <AssistantComposerField value={draft()} placeholder="Message" onChange={draft.set}
        attachment={merged => <NativeComposerAttachmentMenu glass={merged() ? 'grouped' : 'standalone'} testID="composer-attach" disabled={false} onSelect={sent.set} />}>
        <NativeComposerSend disabled={!draft().trim()} inFlight={false} onPress={() => { sent.set(draft()); draft.set(''); }} />
      </AssistantComposerField>
    </View>
  </NavPage>;
}}</NavStack>);
