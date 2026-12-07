/** Synthetic artwork/content carrier; mounts production NSH components without a Host. */
import { batch, colorScheme, computed, effect, keyboardFrame, List, mount, safeArea, Scroll, setColorScheme, signal, Text, View, type InputRef, type ViewRef, type ViewStyle } from 'nsh';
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
import { createStore } from './kit';

language.set('zh-CN');
const bot = { id: 'artwork-fixture', name: 'Magpie 助理', avatarSeed: 'yuri-avatar:v1:round:capsule:cyan:neutral:1:fixture' };
const pinnedBot = { ...bot, id: 'pinned-artwork-fixture', name: '大小白' };
const nav = createNavStack<'workspace' | 'header' | 'settings' | 'tail' | 'session-flight' | 'session-media' | 'bot-media'>(['workspace']);
const kbPad = (): ViewStyle => ({ paddingBottom: keyboardFrame().height > 0 ? 'calc(env(keyboard-inset-height) + 8px)' : 'calc(env(safe-area-inset-bottom) + 8px)' });
const dot = (testID: string, left = 0) => <View testID={testID} style={{ position: 'absolute', bottom: 0, left, width: 1, height: 1 }} />;
const btn = (testID: string, label: string, onPress: () => void, cls?: string, style?: ViewStyle) => <Button testID={testID} class={cls} style={style} onPress={onPress}><Text class={cls?.includes('bg-secondary') ? 'text-foreground' : undefined}>{label}</Text></Button>;

function MediaFlightFixture(props: { contact: boolean }) {
  const target = { kind: props.contact ? 'assistant' as const : 'session' as const, id: props.contact ? bot.id : 'media-session', directory: '/workspace', title: 'Media flight' };
  const previous = messageFrom({ messageID: 'media-previous', role: 'user', text: 'Previous message', createdAt: 1700000000000 })!;
  const [st, setSt] = createStore({ draft: '', sent: false, started: false, focused: false, composerHeight: 0, outgoing: previous, replaceDuringSend: false, echoKeptFlight: false });
  let listMetrics: { contentHeight: number; viewportHeight: number } | null = null, editor: InputRef | null = null, strip: ViewRef | null = null;
  const flight = createNativeSendFlight(props.contact, st.composerHeight, undefined, () => listMetrics ?? { contentHeight: st.composerHeight() + 140, viewportHeight: 700 });
  const file = props.contact ? { type: 'file', filename: 'flight.pdf', attachmentID: 'flight', sha256: 'a'.repeat(64), size: 12, mime: 'application/pdf', generation: 1 } : { type: 'file', filename: 'flight.pdf', uri: 'file:///workspace/flight.pdf', mime: 'application/pdf' };
  const photo = { type: 'file', filename: 'flight.png', mime: 'image/png', url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHgAAABQCAIAAABd+SbeAAAA3UlEQVR4nO3QMQ0CAQBFsfOCDWzghRkvOGDBBjYwgQeW9y9pUgU9Lo/X6Xzf19M58jXRu/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7zo+t9vpXJ/30xEtWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl8TfQu0aJF5/I10btEixady9dE7xItWnQuXxO9S7Ro0bl87Q8/tHfGiUSW6AgAAAAASUVORK5CYII=' };
  const rows = computed(() => nativeBodyRows(st.sent() ? [previous, st.outgoing()] : [previous], [], props.contact ? bot.id : undefined));
  const history = createNativeHistoryList(rows), bind = (value: InputRef | null) => { editor = value; };
  effect(() => {
    if (!flight.moving()) return;
    setSt('started', true);
    if (!st.replaceDuringSend()) return;
    const timer = setTimeout(() => { const body = [{ type: 'text', text: 'Updated' }]; setSt('outgoing', { ...st.outgoing(), text: 'Updated', content: body, contextContent: body, files: [] }); requestAnimationFrame(() => setSt('echoKeptFlight', flight.moving())); }, 110);
    return () => clearTimeout(timer);
  });
  async function send() {
    if (!editor || st.sent()) return;
    const source = await (strip ?? editor).measure();
    const message = messageFrom({ messageID: 'media-outgoing', role: 'user', createdAt: 1700000001000, parts: [{ type: 'text', text: st.draft() }, file, ...(!props.contact ? [photo] : [])] })!;
    batch(() => { flight.begin(message.id, Promise.resolve(source), { reserveRow: true, media: true }); setSt({ outgoing: message, draft: '', sent: true }); });
  }
  const button = <NativeComposerSend disabled={st.sent()} inFlight={false} onPress={send} />;
  return <NavPage headerVisible={false} class="flex-1 bg-background">
    <Text style={{ position: 'absolute', top: 70, opacity: 0 }}>{`Editor ${st.focused() ? 'focused' : 'blurred'} ${Math.round(keyboardFrame().height)}`}</Text>
    {btn('media-replace-during-send', 'Replace during send', () => setSt('replaceDuringSend', true))}
    <List testID="media-transcript" ref={flight.transcriptRef} initialScrollAtEnd maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 40 }} class="flex-1" each={history.keys()} keyExtractor={k => k}
      onScroll={e => { if (e.contentSize.height > 0 && e.size.height > 0) listMetrics = { contentHeight: e.contentSize.height, viewportHeight: e.size.height }; }}
      footer={() => <View testID="media-inset" style={{ height: flight.composerInset() + 16 }} />}>
      {key => { const observed = history.observe(key); return <If when={observed()}>{row => <NativeSendFlightRow flight={flight} id={row().head.id} hasAttachments={row().head.files.length > 0} render={measure =>
        <View testID={`media-row-${row().head.id}`} style={{ flexShrink: 0, paddingHorizontal: 12, paddingVertical: 4 }} onLayout={e => measure(e.bounds.size.height)}>
          <AssistantTranscriptRow enabled={props.contact} outgoing bot={bot} active={false}><NativeTranscriptBody row={row()} sendFlight={flight} target={target} contactBot={props.contact ? bot : undefined} current={() => true} renderCard={() => null} /></AssistantTranscriptRow>
        </View>} />}</If>; }}
    </List>
    <View class="absolute inset-x-0 bottom-0 px-3" style={kbPad()} onLayout={e => setSt('composerHeight', e.bounds.size.height)}>
      <If when={!st.sent()}><View ref={v => { strip = v; }} style={{ height: 72 }}><Text>Composer attachment</Text></View></If>
      <If when={props.contact} else={<View class="flex-row items-center"><Input testID="composer" class="flex-1 min-h-11" multiline value={st.draft()} ref={bind} onChange={e => setSt('draft', e.value)} onFocus={() => setSt('focused', true)} onBlur={() => setSt('focused', false)} />{button}</View>}>
        <AssistantComposerField value={st.draft()} placeholder="Message" editorRef={bind} onChange={v => setSt('draft', v)} onFocusChange={v => setSt('focused', v)} attachment={() => null}>{button}</AssistantComposerField>
      </If>
    </View>
    <If when={st.started()}>{dot('media-flight-started')}</If>
    <If when={st.echoKeptFlight()}>{dot('media-echo-kept-flight', 2)}</If>
  </NavPage>;
}

function SessionFlightFixture() {
  const target = { kind: 'session' as const, id: 'flight-session', directory: '/workspace/project', title: 'Session flight' };
  const initialDraft = '试一下普通会话消息。这是一条需要自动换行的长消息，用来比较飞行动画与落地后文字的布局。发送完成后，AI 会再回复一条多段消息。';
  const longDraft = Array.from({ length: 10 }, (_, i) => `${i + 1}_SuperLongBubbleLineForClippingAndMorphVerification_0123456789_ABCDEFGH`).join('  \n');
  const [st, setSt] = createStore({
    draft: initialDraft, sentText: initialDraft, stage: 0, flew: false, samples: 0, collapsed: false, longHistory: false,
    tool: '', measureSpacing: false, growReply: false, toolPhase: undefined as 'running' | 'completed' | undefined,
    toolFirst: false, restartMode: 'none' as 'none' | 'tail' | 'tools', replySamples: '', replyDuringSend: false, statusSamples: '',
  });
  let listMetrics: { contentHeight: number; viewportHeight: number } | null = null, viewportHeight = 0, editor: InputRef | null = null;
  const readMetrics = () => listMetrics ?? (viewportHeight > 0 ? { contentHeight: st.longHistory() ? viewportHeight + 1200 : 120, viewportHeight } : null);
  const flight = createNativeSendFlight(false, undefined, { observe: (id, l) => motion.observe(id, l) }, readMetrics);
  // @send-benchmark session
  const userID = 'flight-user', createdAt = Date.now(), prior = messageFrom({ id: 'prior-user', role: 'user', text: '上一条消息' })!;
  const earlier = Array.from({ length: 60 }, (_, i) => messageFrom({ id: `earlier-${i}`, role: 'user', text: `更早的消息 ${i + 1}` })!);
  const user = computed(() => messageFrom({ id: userID, role: 'user', text: st.sentText(), time: { created: createdAt } })!);
  const restartNotice = messageFrom({ id: 'spacing-restart', type: 'synthetic', description: 'Continuing after restart', time: { created: createdAt + 1500 } })!;
  const assistant = (finish?: string) => {
    const sp = st.measureSpacing(), content: unknown[] = sp && st.toolFirst() ? [{ type: 'tool', id: 'spacing-lead-tool', tool: 'question', state: { status: 'completed', input: {} } }] : [{ type: 'text', text: sp || finish ? '已收到消息' : '已收到消息。\n\n这是回复的第二段。\n\n这是回复的第三段。' }];
    if (sp && st.toolPhase()) content.push({ type: 'tool', id: 'spacing-tool', tool: 'question', state: { status: st.toolPhase(), input: {} } });
    if (sp && st.growReply()) content.push({ type: 'text', id: 'spacing-text', text: '这是回复的第二段。\n\n第三段。' });
    if (!finish && st.tool()) content.push({ type: 'tool', id: 'status-tool', tool: st.tool(), state: { status: 'running', input: {} } });
    return messageFrom({ id: 'flight-reply', role: 'assistant', parentID: userID, finish: st.restartMode() === 'none' ? finish : undefined, content })!;
  };
  const assistantAfterRestart = (finish?: string) => messageFrom({ id: 'flight-reply-after-restart', role: 'assistant', parentID: userID, finish, content: st.restartMode() === 'tools' ? [{ type: 'tool', id: 'spacing-after-tool', tool: 'question', state: { status: 'completed', input: {} } }] : [{ type: 'text', id: 'spacing-after-text', text: '重启后继续的正文。' }] })!;
  const rows = computed(() => nativeBodyRows([...(st.longHistory() ? earlier : []), prior, ...(st.stage() > 0 ? [user()] : []), ...(st.stage() > 1 ? [assistant(st.stage() === 3 ? 'stop' : undefined)] : []), ...(st.stage() > 1 && st.restartMode() !== 'none' ? (st.restartMode() === 'tail' ? [restartNotice] : [restartNotice, assistantAfterRestart(st.stage() === 3 ? 'stop' : undefined)]) : [])]));
  const history = createNativeHistoryList(rows), motion = createSessionReplyMotion(() => true, history.indexOf, readMetrics);
  const status = createNativeReplyStatusPresentation(() => nativeSessionReplyStatus(rows().at(-1), { sending: false, pendingID: st.stage() ? userID : undefined, live: st.stage() === 2, sessionID: target.id, translate: t }), () => true);
  const pendingHeader = () => st.measureSpacing() && st.stage() === 1, headerStatus = () => !!status.displayed() && st.stage() === 1;
  const gap = (row: ReturnType<typeof rows>[number]) => { const l = rows(), i = l.findIndex(e => e.key === row.key); return i < 0 ? 0 : nativeSessionRowGap(l, i, { suppressTailGap: headerStatus() && i === l.length - 1 && !pendingHeader() }); };
  function firstPacket() {
    setSt('stage', 2);
    const start = performance.now(), samples: number[] = [];
    const sample = async () => { samples.push(Math.round(await motion.displacement('flight-reply')));
      // The reply motion springs: its last sub-pixel tail settles after the visible motion.
      if (performance.now() - start < 600) requestAnimationFrame(() => { void sample(); }); else setSt('replySamples', `Reply offsets ${JSON.stringify(samples)}`); };
    requestAnimationFrame(() => { void sample(); });
  }
  function sampleStatusChange() {
    setSt('tool', 'bash');
    const start = performance.now(), opacity: number[] = [], labels = new Set<string>();
    const sample = async () => { labels.add(status.paintedLabel()); opacity.push(Math.round((await status.opacity.getValue()) * 100)); if (performance.now() - start < 800) requestAnimationFrame(() => { void sample(); }); else setSt('statusSamples', `Status samples ${JSON.stringify({ opacity, labels: [...labels] })}`); };
    setTimeout(() => setSt('tool', 'read'), 80); requestAnimationFrame(() => { void sample(); });
  }
  effect(() => { if (!flight.moving()) return; setSt('flew', true); if (st.replyDuringSend()) firstPacket(); });
  const heights = new Set<number>();
  effect(() => { const h = flight.rowHeight(userID); if (h !== undefined && h > 1) { heights.add(h); setSt('samples', heights.size); } });
  return <NavPage headerVisible={false} class="flex-1 bg-background">
    <View class="flex-row pt-16 px-4 gap-3">{btn('session-flight-first-packet', 'First packet', firstPacket)}{btn('session-flight-long', 'Long', () => setSt('longHistory', true))}{btn('session-flight-final', 'Final reply', () => setSt('stage', 3))}<Text>Send layout samples {st.samples()}</Text></View>
    {btn('session-flight-reply-during-send', 'Reply during send', () => setSt('replyDuringSend', true))}
    {btn('session-flight-collapse-draft', 'Collapsed draft', () => setSt({ collapsed: true, draft: longDraft }), undefined, { position: 'absolute', top: 36, right: 12 })}
    {btn('session-flight-change-status', 'Change status', sampleStatusChange)}
    {btn('session-flight-measure-spacing', 'Measure spacing', () => setSt('measureSpacing', true))}
    <If when={st.measureSpacing()}><View class="flex-row gap-3">
      {btn('session-flight-tool-first', 'Tool first', () => setSt('toolFirst', !st.toolFirst()))}
      {btn('session-flight-tool', 'Update tool', () => setSt('toolPhase', st.toolPhase() === 'completed' ? undefined : st.toolPhase() ? 'completed' : 'running'))}
      {btn('session-flight-grow-reply', 'Grow reply', () => setSt('growReply', true))}
      {btn('session-flight-restart', 'Restart', () => setSt('restartMode', st.restartMode() === 'none' ? 'tail' : st.restartMode() === 'tail' ? 'tools' : 'none'))}
    </View></If>
    <If when={!!st.statusSamples()}><Text style={{ position: 'absolute', left: 0, top: 0, height: 1, opacity: 0 }}>{st.statusSamples()}</Text></If>
    <List ref={flight.transcriptRef} initialScrollAtEnd maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 40 }} class="flex-1" contentStyle={{ paddingHorizontal: 12 }} each={history.keys()} keyExtractor={k => k}
      onLayout={e => { if (e.bounds.size.height > 0) viewportHeight = e.bounds.size.height; }} onScroll={e => { if (e.contentSize.height > 0 && e.size.height > 0) listMetrics = { contentHeight: e.contentSize.height, viewportHeight: e.size.height }; }}
      footer={() => <SessionReplyMotionTail motion={motion} enabled gap={headerStatus() ? 32 : 0}><If when={pendingHeader()}><NativeTurnHeader message={nativeTurnHeaderMessage(rows().at(-1)!)} modelName="Fixture" /></If><If when={headerStatus()}><NativeSessionReplyStatus presentation={status} current={() => true} /></If></SessionReplyMotionTail>}>
      {key => { const observed = history.observe(key); return <If when={observed()}>{row => <Each of={[key()]} key={id => id}>{id => {
        const isRestart = () => isRestartNotice(nativeMessageEntry(row().head).info), hasHeader = () => row().head.role === 'assistant' && nativeRowTurnPresentation(row(), st.stage() === 2)?.header === true, isLast = () => rows().at(-1)?.key === row().key;
        return <NativeSendFlightRow flight={flight} id={row().head.id} render={measure =>
          <SessionReplyMotionRow motion={motion} rowKey={id()} track={(history.indexOf(id()) ?? -1) >= history.keys().length - 2 && !flight.locksRow(id())} entering={id() === 'flight-reply'} gap={gap(row())} testID={`session-flight-row-${id()}`}>
            <View class={row().head.role === 'user' && !isRestart() ? 'pt-2' : ''} style={{ flexShrink: 0 }} onLayout={e => measure(e.bounds.size.height + gap(row()))}>
              <If when={hasHeader()}><NativeTurnHeader message={nativeTurnHeaderMessage(row())} modelName="Fixture" /></If>
              <View style={{ backgroundColor: row().head.id === userID && !st.collapsed() ? '#ff00bb' : undefined }}><NativeTranscriptBody row={row()} sendFlight={flight} target={target} current={() => true} renderCard={() => null} live={st.stage() === 2} collapsibleUserMessages={st.collapsed()} hasTurnHeader={hasHeader()} trailingReplyChrome={row().head.role === 'assistant' && isLast() && (!!status.displayed() || st.stage() === 3)} /></View>
              <If when={st.measureSpacing() && row().head.role === 'user' && !isRestart()}><View testID={`session-flight-user-actions-${row().head.id}`} class="h-6 justify-center"><Text>User actions</Text></View></If>
              <If when={row().head.role === 'assistant' && isLast() && !!status.displayed()}><NativeSessionReplyStatus presentation={status} current={() => true} /></If>
              <If when={row().head.role === 'assistant' && isLast() && st.stage() === 3}><NativeSessionReplyFooter><View testID="session-flight-footer" class="h-6 justify-center"><Text>Reply actions</Text></View></NativeSessionReplyFooter></If>
            </View>
          </SessionReplyMotionRow>} />;
      }}</Each>}</If>; }}
    </List>
    <View class="flex-row items-center px-4 pb-12 gap-2">
      <Input testID="session-flight-composer" ref={n => { editor = n; }} class="flex-1" value={st.draft()} />
      {btn('session-flight-send', 'Send', () => { if (!editor) return; const source = editor.measure(); batch(() => { setSt({ sentText: st.draft(), draft: '', stage: 1 }); flight.begin(userID, source, { reserveRow: true }); }); })}
    </View>
    <If when={st.flew()}>{dot('session-flight-started')}</If>
    <If when={!!st.replySamples()}><Text style={{ position: 'absolute', opacity: 0 }}>{st.replySamples()}</Text></If>
  </NavPage>;
}

function TailFixture() {
  const [st, setSt] = createStore({ stage: 0, samples: 0, shortReply: false });
  const heights = new Set<number>(), history = [...Array.from({ length: 29 }, (_, i) => `earlier-${29 - i}`), 'user'];
  const keys = computed(() => st.stage() ? [...history, 'reply'] : history);
  const motion = createSessionReplyMotion(() => true, k => { const i = keys().indexOf(k); return i < 0 ? undefined : i; });
  const reply = computed(() => nativeBodyRows([messageFrom({ messageID: 'reply', role: 'assistant', assistantID: bot.id, turnID: 'reply-turn', status: st.stage() >= 2 ? 'complete' : 'streaming', createdAt: st.stage() >= 2 ? 1800000000000 : undefined, parts: [{ type: 'text', text: st.shortReply() ? '我在，大白老板。' : st.stage() >= 2 ? '正式回复已经完成。\n\n**这里是最终正文。**\n\n还有第三段说明。' : '回复正在生成。' }] })!], [], bot.id)[0]!);
  return <NavPage headerVisible={false} class="flex-1 bg-background">
    {btn('workspace-grow-tail', 'Grow reply', () => { heights.clear(); setSt({ samples: 0, stage: st.stage() + 1 }); }, 'mt-20 min-h-11')}
    {btn('workspace-short-tail', 'Short reply', () => setSt('shortReply', true))}
    <Text testID="workspace-tail-samples">{`Reply height samples ${st.samples()}`}</Text>
    <List testID="workspace-tail-history" class="flex-1" initialScrollAtEnd maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 40 }} each={keys()}
      footer={() => <View><SessionReplyMotionTail motion={motion} enabled gap={0}><View style={{ height: st.stage() >= (st.shortReply() ? 2 : 1) ? 0 : 44 }} /></SessionReplyMotionTail><View style={{ height: 96 }} /></View>}>
      {id => <If when={id() === 'reply'} else={<SessionReplyMotionRow motion={motion} entering={false} track={false} rowKey={id()} gap={0}><View style={{ height: 100 }}><Text>{id()}</Text></View></SessionReplyMotionRow>}>
        <View onLayout={e => { const h = Math.round(e.bounds.size.height); if (h > 1 && !heights.has(h)) { heights.add(h); setSt('samples', heights.size); } }}>
          <SessionReplyMotionRow motion={motion} entering track rowKey={id()} gap={0} testID="workspace-tail-reply">
            <AssistantTranscriptRow enabled outgoing={false} bot={bot} active={false}><NativeTranscriptBody row={reply()} contactBot={bot} target={{ kind: 'assistant', id: bot.id, title: bot.name, directory: '/workspace' }} current={() => true} renderCard={() => null} /></AssistantTranscriptRow>
          </SessionReplyMotionRow>
        </View>
      </If>}
    </List>
  </NavPage>;
}

function Fixture() {
  setColorScheme('light');
  const turns = [{ turnID: 'first', messageID: 'question', status: 'running', admittedAt: 1 }, { turnID: 'second', messageID: 'follow-up', status: 'queued', admittedAt: 2 }];
  const [st, setSt] = createStore({ chat: false, edited: false, suffix: '', revealed: null as string | null, draft: '测试发送动画', sent: false, flew: false, pendingTurns: turns });
  const lane = { scope: null, generation: 0, current: () => true, request: async (p: string) => { if (p !== '/api/git/branches?directory=%2Fworkspace%2Fproject') throw new Error('Unexpected directory'); return { current: 'review-branch' }; } };
  const branches = createContactCardBranches(() => lane), flight = createNativeSendFlight(true);
  // @send-benchmark assistant
  effect(() => { if (flight.moving()) setSt('flew', true); });
  let editor: InputRef | null = null;
  const queue = computed(() => assistantQueueFrom({ activeContactTurns: st.pendingTurns() }));
  const rows = computed(() => nativeBodyRows([
    messageFrom({ id: 'question', role: 'user', assistantID: bot.id, turnID: 'first', createdAt: new Date(2027, 0, 15, 0, 5).getTime(), text: '帮我整理一下今天的进展。' })!,
    messageFrom({ id: 'follow-up', role: 'user', assistantID: bot.id, turnID: 'second', createdAt: new Date(2027, 0, 15, 0, 6).getTime(), text: '明天的安排也帮我看看。' })!,
    messageFrom({ id: 'answer', role: 'assistant', assistantID: bot.id, turnID: 'first', createdAt: new Date(2027, 0, 15, 16, 28).getTime(), parts: [{ type: 'reasoning', text: 'Internal trace' }, { type: 'text', text: 'yuri.settle.completed' }, { type: 'text', text: '已经整理好了。\n\n1. **项目进展**：核心功能已完成。\n2. **下一步**：验证手机上的布局和交互。' + st.suffix() }] })!,
    ...(st.sent() ? [messageFrom({ messageID: 'sent', role: 'user', text: '测试发送动画' })!] : []),
  ], [], bot.id));
  const pill = 'min-h-11 px-3 bg-secondary rounded-xl';
  return <View class="flex-1 bg-background">
    <AssistantWallpaper />
    <View class="flex-row px-4 pt-12 gap-3">
      <Button testID="workspace-mode" class={pill} onPress={() => setSt('chat', !st.chat())}><Text class="text-foreground">{st.chat() ? 'Catalog' : 'Conversation'}</Text></Button>
      {btn('workspace-theme', 'Theme', () => setColorScheme(colorScheme() === 'dark' ? 'light' : 'dark'), pill)}
      {btn('workspace-replace', 'Replace', () => setSt('suffix', '\n\n内容已更新，原文保留。'), pill)}
      {btn('workspace-settle', 'Settle', () => setSt('pendingTurns', turns.slice(1)), pill)}
    </View>
    <If when={st.chat()} else={<View class="p-5 gap-3">
      {btn('workspace-open-header', 'Header preview', () => nav.push('header'), 'min-h-11 justify-center')}
      {btn('workspace-open-tail', 'Reply growth preview', () => nav.push('tail'), 'min-h-11 justify-center')}
      {btn('workspace-open-session-flight', 'Session send preview', () => nav.push('session-flight'), 'min-h-11 justify-center')}
      {btn('workspace-open-session-media', 'Session media', () => nav.push('session-media'))}
      {btn('workspace-open-bot-media', 'Bot media', () => nav.push('bot-media'))}
      <Text class="text-3xl font-bold text-foreground">Bots</Text>
      <AssistantSwipeRow binding={pinnedBot} generation={0} id={pinnedBot.id} name={pinnedBot.name} pinned disabled={false} revealed={null} onReveal={() => {}} onOpen={() => setSt('chat', true)} onEdit={() => setSt('edited', true)} onDelete={() => {}} onMenu={() => setSt('edited', true)}>
        <AssistantAvatar bot={pinnedBot} size={64} active={false} /><View style={{ width: 96, minWidth: 0, maxWidth: 96 }}><Text class="text-foreground text-center" style={{ numberOfLines: 1, textOverflow: 'ellipsis' }}>{pinnedBot.name}</Text></View>
      </AssistantSwipeRow>
      <AssistantSwipeRow binding={bot} generation={0} id={bot.id} name={bot.name} pinned={false} disabled={false} revealed={st.revealed()} onReveal={id => setSt('revealed', id)} onOpen={() => setSt('chat', true)} onEdit={() => setSt('edited', true)} onDelete={() => {}} onMenu={() => setSt('edited', true)}>
        <AssistantAvatar bot={bot} active={false} /><View class="flex-1 gap-1"><Text class="font-semibold text-foreground">{bot.name}</Text><Text class="text-xs text-muted-foreground" style={{ numberOfLines: 1 }}>换个新头像，好了。看看合不合眼缘，不满意我再换。</Text></View>
      </AssistantSwipeRow>
    </View>}>
      <View class="py-4"><AssistantIdentity bot={{ ...bot, working: st.sent() }} active={true} pauseAvatar={!!flight.pending()} onPress={() => setSt('edited', true)} /></View>
      <List ref={flight.transcriptRef} initialScrollAtEnd maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 40 }} class="flex-1" contentClass="px-6 gap-4 py-4" each={rows().map(r => r.key)} keyExtractor={k => k}>{key => {
        const row = () => rows().find(r => r.key === key())!;
        return <If when={row()}>{row => <NativeSendFlightRow flight={flight} id={row().head.id} render={measure => <View style={{ flexShrink: 0 }} onLayout={e => measure(e.bounds.size.height)}><AssistantTranscriptRow enabled outgoing={row().head.role === 'user'} bot={bot} active={false} queued={queuedAssistantMessage(queue(), row().head, bot.id)} date={row().contact?.date}><NativeTranscriptBody row={row()} sendFlight={flight} contactBot={bot} target={{ kind: 'assistant', id: bot.id, title: bot.name, directory: '/workspace' }} current={() => true} renderCard={() => null} /></AssistantTranscriptRow></View>} />}</If>;
      }}</List>
      <View class="flex-row px-6 pb-6 items-center gap-2"><Input testID="workspace-draft" ref={v => { editor = v; }} class="flex-1" value={st.draft()} onChange={e => setSt('draft', e.value)} />
        {btn('workspace-send', 'Send', () => { if (!editor) return; const source = editor.measure(); batch(() => { flight.begin('sent', source, { reserveRow: true }); setSt({ draft: '', sent: true }); }); })}
      </View>
      <If when={st.flew()}>{dot('workspace-flight-started')}</If>
    </If>
    <If when={st.edited()}><Text testID="workspace-edited">Settings opened</Text><Scroll testID="workspace-card-scroll" class="max-h-56" contentClass="px-6 gap-2">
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
  const draft = signal(''), sent = signal('');
  return <NavPage testID="workspace-header-page" headerVisible={false} class="flex-1 bg-background">
    <AssistantWallpaper />
    <View testID="workspace-header-left-edge" class="absolute left-0" style={{ top: 240, width: 6, height: 40 }} />
    <View testID="workspace-header-content" style={{ marginTop: assistantTranscriptTopInset(safeArea().top) }}><Text>{`Insets ${safeArea().top}/${safeArea().left}/${safeArea().right}`}</Text></View>
    <AssistantConversationHeader bot={bot} active={false} onBack={() => nav.pop()} onOpenSettings={() => nav.push('settings')} />
    <View class="absolute inset-x-0 bottom-0 px-3" style={kbPad()}>
      <Text testID="workspace-header-sent">{sent()}</Text>
      <AssistantComposerField value={draft()} placeholder="Message" onChange={draft.set} attachment={merged => <NativeComposerAttachmentMenu glass={merged() ? 'grouped' : 'standalone'} testID="composer-attach" disabled={false} onSelect={sent.set} />}><NativeComposerSend disabled={!draft().trim()} inFlight={false} onPress={() => { sent.set(draft()); draft.set(''); }} /></AssistantComposerField>
    </View>
  </NavPage>;
}}</NavStack>);
