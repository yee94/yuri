import { colorScheme, computed, effect, lifecycle, platform, safeArea, Scroll, signal, Text, token, untracked, View, windowSize } from 'nsh';
import { Button } from 'nsh/base';
import { mergeWorkStatusSubagents, projectTranscriptSubagents } from '../ui/src/components/chat/work-status/workStatusSubagents';
import { NativeAgentAvatar } from './chat-identity';
import { Icon } from './Icon';
import { t } from './i18n';
import { createQuery, createTimeout } from './kit';
import { record, text, unwrap, type ChatTarget, type Message } from './model';
import { NativeSheet } from './native-sheet';
import { desktopOpenShellLogTab } from './desktop-state';
import { sessionWork } from './state';
import { NativeShimmerText } from './text-motion';
import { nativeMessageEntry } from './transcript-body-model';

const workParts = new WeakMap<Message, { tasks: ReturnType<typeof projectTranscriptSubagents>; blockingShells: string[] }>();
export function messageWork(message: Message) {
  const cached = workParts.get(message); if (cached) return cached;
  const { parts } = nativeMessageEntry(message);
  const result = {
    tasks: projectTranscriptSubagents({ messageOrder: [message.id], partsByMessageID: { [message.id]: parts } }),
    blockingShells: parts.flatMap(p => p.type === 'tool' && p.tool === 'shell' && p.state.status === 'running' && text(record(p.state.metadata).shellID) ? [text(record(p.state.metadata).shellID)] : []),
  };
  workParts.set(message, result); return result;
}

function ShellLabel(props: { id: string; directory: string; command: string; active: boolean }) {
  const query = createQuery<string>({ key: () => (!props.command ? ['chat-bg-shell', props.directory, props.id] : null), active: () => props.active && !props.command, staleTime: Number.POSITIVE_INFINITY, queryFn: async ({ request }) => text(record(unwrap(await request(`/api/shell/${encodeURIComponent(props.id)}?location%5Bdirectory%5D=${encodeURIComponent(props.directory)}`))).command) });
  return <Text class="min-w-0 flex-1 font-mono text-foreground" style={{ fontSize: 13, numberOfLines: 1 }}>{props.command || query.data() || t('chat.workStatus.shell.untitled')}</Text>;
}

export function NativeChatBackgroundWork(props: { sessionID: string; directory: string; active: boolean; expanded: boolean; historyReady: boolean; messages: () => readonly Message[]; onOpenChat: (target: ChatTarget) => void }) {
  const open = signal(false), settled = signal<ReadonlySet<string>>(new Set());
  const candidates = computed(() => {
    const { executing, identities, shells } = sessionWork();
    if (!props.active || !props.historyReady || (!executing.size && !shells.length && ![...settled()].some(k => k.startsWith('agent:')))) return { agents: [], shells: [] };
    const children = [...identities.values()].filter(r => r.parentID === props.sessionID), tasks: Array<ReturnType<typeof projectTranscriptSubagents>[number]> = [], blockingShells = new Set<string>();
    for (const m of props.messages()) { const w = messageWork(m); tasks.push(...w.tasks); for (const id of w.blockingShells) blockingShells.add(id); }
    return { agents: mergeWorkStatusSubagents(tasks, children.map(c => ({ ...c, busy: executing.has(c.id) })), executing), shells: shells.filter(s => s.sessionID === props.sessionID && !blockingShells.has(s.id)) };
  });
  const keys = computed(() => !props.active || lifecycle() !== 'active' ? '' : [...candidates().agents.filter(a => a.phase === 'working').map(a => `agent:${a.key}`), ...candidates().shells.map(s => `shell:${s.id}`)].join('\n'));
  untracked(() => { const init = keys(); if (init) settled.set(new Set(init.split('\n'))); });
  const addTimer = createTimeout(), removeTimer = createTimeout();
  effect(() => {
    const next = new Set(keys().split('\n').filter(Boolean)), prev = untracked(settled), appeared = [...next].filter(k => !prev.has(k)), left = [...prev].filter(k => !next.has(k));
    if (appeared.length) addTimer.schedule(() => settled.set(new Set([...settled(), ...appeared])), 600); else addTimer.clear();
    if (left.length) removeTimer.schedule(() => settled.set(new Set([...settled()].filter(k => next.has(k)))), 1500); else removeTimer.clear();
  });
  const agents = computed(() => candidates().agents.filter(a => settled().has(`agent:${a.key}`))), shells = computed(() => candidates().shells.filter(s => settled().has(`shell:${s.id}`)));
  const count = () => agents().length + shells().length, label = () => t('chat.sessionBackground.tasksRunning', { count: count() });
  effect(() => { if (!props.active || !props.expanded || !count()) untracked(() => open.set(false)); });
  const faces = computed(() => { const hasTerm = shells().length > 0, preview = agents().slice(0, hasTerm ? 3 : 4).map(a => ({ key: `agent:${a.key}`, seed: a.seed })); return hasTerm ? [...preview, { key: 'terminal', seed: undefined }] : preview; });
  const faceEdge = computed(() => { const dark = colorScheme() === 'dark', light = token(dark ? 'foreground' : 'background'), edge = token(dark ? 'background' : 'foreground'); return { borderRadius: 2, borderWidth: 0.75, borderColor: `color-mix(in srgb, ${edge} 25%, transparent)`, borderStartColor: `color-mix(in srgb, ${edge} 80%, transparent)`, borderTopColor: `color-mix(in srgb, ${light} 55%, transparent)`, borderBottomColor: `color-mix(in srgb, ${edge} 55%, transparent)` }; });
  const sheetHeight = () => Math.min(.65, Math.max(.24, (76 + 48 * count() + (agents().length && shells().length ? 52 : 26) + safeArea().bottom) / windowSize().height));
  const labelFor = (v: string) => v.trim() || t('chat.workStatus.subagent.untitled');
  const desktop = platform?.desktop === true;
  const shellFace = (size: number) => <View class="items-center justify-center rounded-sm bg-muted" style={{ width: size, height: size }}><Icon name="terminal" size={size <= 24 ? 14 : 16} /></View>;

  return <If when={count() > 0}>
    <View class="items-center pb-2">
      <Button testID="chat-background-work" class={desktop ? 'rounded-full flex-row items-center gap-2 border border-border bg-secondary px-2.5 py-1 hover:bg-accent active:bg-accent' : 'rounded-full flex-row items-center border border-border bg-secondary px-2.5 py-1.5 active:bg-accent'} accessibilityLabel={label()} disabled={!props.active || !props.expanded} onPress={() => open.set(true)}>
        <View class="flex-row items-center">
          <Each of={faces()} key={f => f.key}>{(face, idx) => <View class="relative" testID={face().key === 'terminal' ? 'chat-background-work-terminal' : undefined} style={{ marginStart: idx() === 0 ? 0 : -5, top: faces().length < 2 ? 0 : idx() % 2 === 0 ? -1 : 1 }}><If when={face().key === 'terminal'} else={<NativeAgentAvatar name={face().seed} size={24} />}><View class="items-center justify-center bg-background" style={{ width: 24, height: 24, borderRadius: 2 }}><Icon name="terminal" size={18} /></View></If><View class="absolute inset-0" style={{ ...faceEdge(), pointerEvents: 'none' }} /></View>}</Each>
        </View>
        <If when={desktop}>
          <NativeShimmerText active class="text-xs font-medium text-muted-foreground" text={label()} style={{ flexShrink: 0 }} />
        </If>
      </Button>
    </View>
    <NativeSheet testID="chat-background-work-sheet" open={open() && props.active && props.expanded} closeOnSwipe detents={[sheetHeight(), 1]} viewportDetents onOpenChange={e => open.set(e.open)} popupClass={desktop ? 'bg-background rounded-xl' : 'bg-background rounded-t-3xl'} backdropClass="bg-background/50">
      <View class={desktop ? 'flex-row items-center justify-between px-3 pt-2 pb-1.5' : 'flex-row items-center justify-between px-4 pb-2'}><Text class={desktop ? 'text-xs font-medium text-foreground' : 'text-sm font-medium text-foreground'}>{label()}</Text><Button class={desktop ? 'size-7 items-center justify-center rounded-md hover:bg-accent active:bg-accent' : 'size-9 items-center justify-center rounded-full active:bg-accent'} accessibilityLabel={t('mobile.surface.closeAria')} onPress={() => open.set(false)}><Icon name="close" size={desktop ? 15 : 18} /></Button></View>
      <Scroll class="flex-1" contentStyle={{ paddingBottom: (desktop ? 8 : 16) + safeArea().bottom }}>
        <If when={agents().length > 0}>
          <Text class={desktop ? 'px-3 pb-1 pt-2 text-xs text-muted-foreground' : 'px-4 pb-1 pt-3 text-xs text-muted-foreground'}>{t('chat.workStatus.section.subagents')}</Text>
          <Each of={agents()} key={a => a.key}>{agent => <Button testID={`background-subagent-${agent().key}`} class={desktop ? 'min-h-8 flex-row items-center gap-2.5 px-3 rounded-md hover:bg-accent active:bg-accent' : 'min-h-12 flex-row items-center gap-3 px-4 active:bg-accent'} accessibilityLabel={labelFor(agent().label)} disabled={!agent().sessionID} onPress={() => { const id = agent().sessionID; if (!id || !props.active) return; const row = sessionWork().identities.get(id); open.set(false); props.onOpenChat({ kind: 'session', id, title: row?.title || labelFor(agent().label), directory: row?.directory || props.directory }); }}><NativeAgentAvatar name={agent().seed} size={desktop ? 22 : 28} /><Text class={desktop ? 'min-w-0 flex-1 text-xs text-foreground' : 'min-w-0 flex-1 text-sm text-foreground'} style={{ numberOfLines: 1 }}>{labelFor(agent().label)}</Text><If when={!!agent().sessionID}><Icon name="arrow-right-s" size={desktop ? 14 : 16} /></If></Button>}</Each>
        </If>
        <If when={shells().length > 0}>
          <Text class={desktop ? 'px-3 pb-1 pt-2 text-xs text-muted-foreground' : 'px-4 pb-1 pt-3 text-xs text-muted-foreground'}>{t('chat.workStatus.section.shells')}</Text>
          <Each of={shells()} key={s => s.id}>{shell => (
            <If
              when={desktop}
              else={<View testID={`background-shell-${shell().id}`} class="min-h-12 flex-row items-center gap-3 px-4">{shellFace(28)}<ShellLabel id={shell().id} directory={shell().directory} command={shell().command} active={open() && props.active} /></View>}
            >
              <Button
                testID={`background-shell-${shell().id}`}
                class="min-h-8 flex-row items-center gap-2.5 px-3 rounded-md hover:bg-accent active:bg-accent"
                onPress={() => {
                  const cur = shell();
                  open.set(false);
                  desktopOpenShellLogTab({ id: cur.id, directory: cur.directory, command: cur.command });
                }}
              >
                {shellFace(22)}
                <ShellLabel id={shell().id} directory={shell().directory} command={shell().command} active={open() && props.active} />
                <Icon name="eye" size={13} color={token('muted-foreground')} />
              </Button>
            </If>
          )}</Each>
        </If>
      </Scroll>
    </NativeSheet>
  </If>;
}
