import { colorScheme, computed, effect, lifecycle, safeArea, Scroll, signal, Text, token, untracked, View, windowSize } from 'nsh';
import { Button } from 'nsh/base';
import { mergeWorkStatusSubagents, projectTranscriptSubagents } from '../ui/src/components/chat/work-status/workStatusSubagents';
import { NativeAgentAvatar } from './chat-identity';
import { Icon } from './Icon';
import { t } from './i18n';
import { record, text, unwrap, type ChatTarget, type Message } from './model';
import { NativeSheet } from './native-sheet';
import { createPageOperations } from './page-operations';
import { sessionWork } from './state';
import { nativeMessageEntry } from './transcript-body-model';

const workParts = new WeakMap<Message, { tasks: ReturnType<typeof projectTranscriptSubagents>; blockingShells: string[] }>();
export function messageWork(message: Message) {
  const cached = workParts.get(message);
  if (cached) return cached;
  const { parts } = nativeMessageEntry(message);
  const tasks = projectTranscriptSubagents({ messageOrder: [message.id], partsByMessageID: { [message.id]: parts } });
  const blockingShells: string[] = [];
  for (const part of parts) {
    if (part.type !== 'tool' || part.tool !== 'shell' || part.state.status !== 'running') continue;
    const id = text(record(part.state.metadata).shellID);
    if (id) blockingShells.push(id);
  }
  const result = { tasks, blockingShells };
  workParts.set(message, result);
  return result;
}

function ShellLabel(props: { id: string; directory: string; command: string; active: boolean }) {
  const resolved = signal('');
  const operations = createPageOperations(() => props.active && !props.command);
  effect(() => {
    const lane = operations.operation(), id = props.id, directory = props.directory;
    if (!lane?.current() || props.command || resolved()) return;
    let live = true;
    void lane.request(`/api/shell/${encodeURIComponent(id)}?location%5Bdirectory%5D=${encodeURIComponent(directory)}`).then(value => {
      if (live && lane.current()) resolved.set(text(record(unwrap(value)).command));
    }).catch(() => {});
    return () => { live = false; };
  });
  return <Text class="min-w-0 flex-1 font-mono text-foreground" style={{ fontSize: 13, numberOfLines: 1 }}>{props.command || resolved() || t('chat.workStatus.shell.untitled')}</Text>;
}

export function NativeChatBackgroundWork(props: {
  sessionID: string; directory: string; active: boolean; expanded: boolean; historyReady: boolean;
  messages: () => readonly Message[];
  onOpenChat: (target: ChatTarget) => void;
}) {
  const open = signal(false);
  const settled = signal<ReadonlySet<string>>(new Set());
  const settledAgentsPresent = () => [...settled()].some(key => key.startsWith('agent:'));
  const candidates = computed(() => {
    const { executing, identities, shells } = sessionWork();
    if (!props.active || !props.historyReady || (!executing.size && !shells.length && !settledAgentsPresent())) return { agents: [], shells: [] };
    const children = [...identities.values()].filter(row => row.parentID === props.sessionID);
    const ownShells = shells.filter(shell => shell.sessionID === props.sessionID);
    const tasks: Array<ReturnType<typeof projectTranscriptSubagents>[number]> = [];
    const blockingShells = new Set<string>();
    for (const message of props.messages()) {
      const work = messageWork(message);
      for (const task of work.tasks) tasks.push(task);
      for (const id of work.blockingShells) blockingShells.add(id);
    }
    const agents = mergeWorkStatusSubagents(tasks, children.map(child => ({ ...child, busy: executing.has(child.id) })), executing);
    return { agents, shells: ownShells.filter(shell => !blockingShells.has(shell.id)) };
  });
  const keys = computed(() => {
    if (!props.active || lifecycle() !== 'active') return '';
    const { agents, shells } = candidates();
    return [...agents.filter(agent => agent.phase === 'working').map(agent => `agent:${agent.key}`), ...shells.map(shell => `shell:${shell.id}`)].join('\n');
  });
  settled.set(new Set(keys().split('\n').filter(Boolean)));
  effect(() => {
    const next = new Set(keys().split('\n').filter(Boolean)), previous = settled();
    const appeared = [...next].filter(key => !previous.has(key)), left = [...previous].filter(key => !next.has(key));
    const add = appeared.length ? setTimeout(() => settled.set(new Set([...settled(), ...appeared])), 600) : undefined;
    const remove = left.length ? setTimeout(() => settled.set(new Set([...settled()].filter(key => next.has(key)))), 1500) : undefined;
    return () => { if (add !== undefined) clearTimeout(add); if (remove !== undefined) clearTimeout(remove); };
  });
  const agents = computed(() => candidates().agents.filter(agent => settled().has(`agent:${agent.key}`)));
  const shells = computed(() => candidates().shells.filter(shell => settled().has(`shell:${shell.id}`)));
  const count = () => agents().length + shells().length;
  const label = () => t('chat.sessionBackground.tasksRunning', { count: count() });
  effect(() => { if (!props.active || !props.expanded || !count()) untracked(() => open.set(false)); });
  const faces = computed(() => {
    const hasTerminal = shells().length > 0;
    const preview = agents().slice(0, hasTerminal ? 3 : 4).map(agent => ({ key: `agent:${agent.key}`, seed: agent.seed }));
    return hasTerminal ? [...preview, { key: 'terminal', seed: undefined }] : preview;
  });
  const faceEdge = computed(() => {
    const dark = colorScheme() === 'dark';
    const lightEdge = token(dark ? 'foreground' : 'background');
    const darkEdge = token(dark ? 'background' : 'foreground');
    return {
      borderRadius: 2,
      borderWidth: 0.75,
      borderColor: `color-mix(in srgb, ${darkEdge} 25%, transparent)`,
      borderStartColor: `color-mix(in srgb, ${darkEdge} 80%, transparent)`,
      borderTopColor: `color-mix(in srgb, ${lightEdge} 55%, transparent)`,
      borderBottomColor: `color-mix(in srgb, ${darkEdge} 55%, transparent)`,
    };
  });
  const sheetHeight = () => Math.min(.65, Math.max(.24, (76 + 48 * count() + (agents().length && shells().length ? 52 : 26) + safeArea().bottom) / windowSize().height));
  const labelFor = (value: string) => value.trim() || t('chat.workStatus.subagent.untitled');
  return <If when={count() > 0}>
    <View class="items-center pb-2">
      <Button testID="chat-background-work" class="rounded-full flex-row items-center border border-border bg-secondary px-2.5 py-1.5 active:bg-accent"
        accessibilityLabel={label()} disabled={!props.active || !props.expanded} onPress={() => open.set(true)}>
        <Each of={faces()} key={face => face.key}>{(face, index) => <View class="relative" testID={face().key === 'terminal' ? 'chat-background-work-terminal' : undefined} style={{
          marginStart: index() === 0 ? 0 : -5,
          top: faces().length < 2 ? 0 : index() % 2 === 0 ? -1 : 1,
        }}>
          <If when={face().key === 'terminal'} else={<NativeAgentAvatar name={face().seed} size={24} />}>
            <View class="items-center justify-center bg-background" style={{ width: 24, height: 24, borderRadius: 2 }}><Icon name="terminal" size={18} /></View>
          </If>
          <View class="absolute inset-0" style={{ ...faceEdge(), pointerEvents: 'none' }} />
        </View>}</Each>
      </Button>
    </View>
    <NativeSheet testID="chat-background-work-sheet" open={open() && props.active && props.expanded} closeOnSwipe detents={[sheetHeight(), 1]} viewportDetents
      onOpenChange={event => open.set(event.open)} popupClass="bg-background rounded-t-3xl" backdropClass="bg-background/50">
      <View class="flex-row items-center justify-between px-4 pb-2">
        <Text class="text-sm font-medium text-foreground">{label()}</Text>
        <Button class="size-9 items-center justify-center rounded-full active:bg-accent" accessibilityLabel={t('mobile.surface.closeAria')} onPress={() => open.set(false)}><Icon name="close" size={18} /></Button>
      </View>
      <Scroll class="flex-1" contentStyle={{ paddingBottom: 16 + safeArea().bottom }}>
        <If when={agents().length > 0}>
          <Text class="px-4 pb-1 pt-3 text-xs text-muted-foreground">{t('chat.workStatus.section.subagents')}</Text>
          <Each of={agents()} key={agent => agent.key}>{agent => <Button testID={`background-subagent-${agent().key}`} class="min-h-12 flex-row items-center gap-3 px-4 active:bg-accent"
            accessibilityLabel={labelFor(agent().label)} disabled={!agent().sessionID} onPress={() => {
              const id = agent().sessionID;
              if (!id || !props.active) return;
              const row = sessionWork().identities.get(id);
              open.set(false);
              props.onOpenChat({ kind: 'session', id, title: row?.title || labelFor(agent().label), directory: row?.directory || props.directory });
            }}>
            <NativeAgentAvatar name={agent().seed} size={28} />
            <Text class="min-w-0 flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>{labelFor(agent().label)}</Text>
            <If when={!!agent().sessionID}><Icon name="arrow-right-s" size={16} /></If>
          </Button>}</Each>
        </If>
        <If when={shells().length > 0}>
          <Text class="px-4 pb-1 pt-3 text-xs text-muted-foreground">{t('chat.workStatus.section.shells')}</Text>
          <Each of={shells()} key={shell => shell.id}>{shell => <View testID={`background-shell-${shell().id}`} class="min-h-12 flex-row items-center gap-3 px-4">
            <View class="items-center justify-center rounded-sm bg-muted" style={{ width: 28, height: 28 }}><Icon name="terminal" size={16} /></View>
            <ShellLabel id={shell().id} directory={shell().directory} command={shell().command} active={open() && props.active} />
          </View>}</Each>
        </If>
      </Scroll>
    </NativeSheet>
  </If>;
}
