import { colorScheme, computed, effect, lifecycle, platform, safeArea, Scroll, signal, Text, token, untracked, View, windowSize } from 'nsh';
import { Button, Popover } from 'nsh/base';
import { mergeWorkStatusSubagents, projectTranscriptSubagents } from '../ui/src/components/chat/work-status/workStatusSubagents';
import { NativeAgentAvatar } from './chat-identity';
import {
  DESKTOP_BTN_TRANSITION,
  DESKTOP_GLASS_PILL_ACTIVE_STYLE,
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DESKTOP_SOLID_ACTIVE_STYLE,
  DesktopFadeSlide,
  DesktopSpinner,
  desktopFloatingPillHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import { buildShellInfoPath, formatShellDuration, summarizeShellCommand } from './desktop-shell-log';
import { desktopOpenShellLogTab } from './desktop-state';
import {
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassPillStyle,
  DESKTOP_GLASS_POPOVER_FADE_CLASS,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive, createInterval, createQuery, createScopeLane, createTimeout, type ScopeLane } from './kit';
import { record, text, unwrap, type ChatTarget, type Message } from './model';
import { NativeSheet } from './native-sheet';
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

type DesktopBackgroundPreview = Readonly<{
  kind: 'shell' | 'subagent';
  text: string;
}>;

/**
 * Glanceable single-task preview shown inside the PC composer capsule when exactly one
 * detached background task is active; returns null for multi-task stacks or untitled items.
 */
function resolveDesktopBackgroundPreview(
  agents: readonly { label: string }[],
  shells: readonly { command: string }[],
): DesktopBackgroundPreview | null {
  if (agents.length + shells.length !== 1) return null;
  if (shells.length === 1) {
    const summary = summarizeShellCommand(shells[0].command, '');
    return summary ? { kind: 'shell', text: summary } : null;
  }
  const label = agents[0].label.replace(/\s+/g, ' ').trim();
  return label ? { kind: 'subagent', text: label } : null;
}

/**
 * Desktop keeps background indicators visible while the window is unfocused (`inactive`)
 * and pauses only when fully backgrounded; mobile follows strict foreground `active`.
 */
function isBackgroundWorkLifecycleActive(desktop: boolean): boolean {
  if (typeof lifecycle !== 'function') return true;
  const state = lifecycle();
  return desktop ? state !== 'background' : state === 'active';
}

function ShellLabel(props: { id: string; directory: string; command: string; active: boolean }) {
  const query = createQuery<string>({ key: () => (!props.command ? ['chat-bg-shell', props.directory, props.id] : null), active: () => props.active && !props.command, staleTime: Number.POSITIVE_INFINITY, queryFn: async ({ request }) => text(record(unwrap(await request(`/api/shell/${encodeURIComponent(props.id)}?location%5Bdirectory%5D=${encodeURIComponent(props.directory)}`))).command) });
  return <Text class="min-w-0 flex-1 font-mono text-foreground" style={{ fontSize: 13, numberOfLines: 1 }}>{props.command || query.data() || t('chat.workStatus.shell.untitled')}</Text>;
}

function DesktopLiveDot(props: { size?: number }) {
  const p = () => desktopPalette();
  const outer = props.size ?? 10;
  const inner = Math.max(5, outer - 4);
  return (
    <View
      style={{
        width: outer,
        height: outer,
        borderRadius: outer / 2,
        backgroundColor: desktopColorWithAlpha(p().success, 0.22),
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      <View
        style={{
          width: inner,
          height: inner,
          borderRadius: inner / 2,
          backgroundColor: p().success,
        }}
      />
    </View>
  );
}

function DesktopShellRow(props: {
  id: string;
  directory: string;
  command: string;
  startedAt?: number;
  active: boolean;
  open: boolean;
  now: () => number;
  lane: () => ScopeLane | null;
  onInspect: (command: string) => void;
  onStopFailed?: () => void;
}) {
  const p = () => desktopPalette();
  const alive = createActive(undefined, false);
  const stopping = signal(false);
  const query = createQuery<string>({
    key: () => (!props.command ? ['chat-bg-shell', props.directory, props.id] : null),
    active: () => props.open && props.active && !props.command,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async ({ request }) =>
      text(record(unwrap(await request(buildShellInfoPath(props.id, props.directory)))).command),
  });
  const resolvedCommand = () => props.command || query.data() || '';
  const duration = () =>
    props.startedAt ? formatShellDuration(props.startedAt, null, props.now()) : '';

  async function handleStop() {
    if (stopping() || !props.active) return;
    const currentLane = props.lane();
    if (!currentLane?.current()) return;
    stopping.set(true);
    try {
      await currentLane.request(buildShellInfoPath(props.id, props.directory), 'DELETE');
    } catch {
      if (alive()) {
        stopping.set(false);
        props.onStopFailed?.();
      }
    }
  }

  return (
    <View
      style={{
        minHeight: 34,
        paddingLeft: 8,
        paddingRight: 4,
        paddingVertical: 3,
        borderRadius: 8,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        ...DESKTOP_BTN_TRANSITION,
      }}
      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
    >
      <Button
        testID={`background-shell-${props.id}`}
        accessibilityLabel={resolvedCommand() || t('chat.workStatus.shell.untitled')}
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: 28,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
        }}
        activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
        onPress={() => props.onInspect(resolvedCommand())}
      >
        <DesktopLiveDot size={10} />
        <Text
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 12,
            fontFamily: 'monospace',
            color: p().foreground,
            numberOfLines: 1,
            textOverflow: 'ellipsis',
          }}
        >
          {resolvedCommand() || t('chat.workStatus.shell.untitled')}
        </Text>
        <If when={!!duration()}>
          <Text
            style={{
              fontSize: 11,
              color: p().mutedForeground,
              fontVariant: ['tabular-nums'],
              flexShrink: 0,
            }}
          >
            {duration()}
          </Text>
        </If>
        <Icon name="eye" size={13} color={p().mutedForeground} />
      </Button>
      <Button
        testID={`background-shell-stop-${props.id}`}
        accessibilityLabel={t('chat.workStatus.shell.stop')}
        disabled={stopping() || !props.active}
        style={{
          width: 24,
          height: 24,
          borderRadius: 6,
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0,
          ...DESKTOP_BTN_TRANSITION,
        }}
        hoverStyle={{ backgroundColor: desktopColorWithAlpha(p().error, 0.14) }}
        activeStyle={DESKTOP_ICON_SPRING_ACTIVE_STYLE}
        onPress={() => { void handleStop(); }}
      >
        <If when={stopping()} else={<Icon name="stop-circle" size={13} color={p().mutedForeground} />}>
          <DesktopSpinner size={12} color={p().error} />
        </If>
      </Button>
    </View>
  );
}

type DesktopPillFace = Readonly<{ key: string; seed?: string }>;
type DesktopPillSnapshot = Readonly<{
  label: string;
  faces: readonly DesktopPillFace[];
  onlyShells: boolean;
  preview: DesktopBackgroundPreview | null;
}>;

type WorkAgent = ReturnType<typeof mergeWorkStatusSubagents>[number];
type WorkShell = ReturnType<typeof sessionWork>['shells'][number];

function sameAgents(a: readonly WorkAgent[], b: readonly WorkAgent[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.key !== right.key ||
      left.sessionID !== right.sessionID ||
      left.label !== right.label ||
      left.seed !== right.seed ||
      left.phase !== right.phase
    ) {
      return false;
    }
  }
  return true;
}

function sameShells(a: readonly WorkShell[], b: readonly WorkShell[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.id !== right.id ||
      left.sessionID !== right.sessionID ||
      left.directory !== right.directory ||
      left.command !== right.command ||
      left.startedAt !== right.startedAt
    ) {
      return false;
    }
  }
  return true;
}

function sameFaces(a: readonly DesktopPillFace[], b: readonly DesktopPillFace[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].key !== b[i].key || a[i].seed !== b[i].seed) return false;
  }
  return true;
}

function sameDesktopDisplay(a: DesktopPillSnapshot, b: DesktopPillSnapshot): boolean {
  return (
    a.label === b.label &&
    a.onlyShells === b.onlyShells &&
    a.preview?.kind === b.preview?.kind &&
    a.preview?.text === b.preview?.text &&
    sameFaces(a.faces, b.faces)
  );
}

export function NativeChatBackgroundWork(props: {
  sessionID: string;
  directory: string;
  active: boolean;
  expanded: boolean;
  historyReady: boolean;
  messages: () => readonly Message[];
  onOpenChat: (target: ChatTarget) => void;
  onNotify?: (title: string, kind?: 'info' | 'success' | 'error') => void;
}) {
  const desktop = platform?.desktop === true;
  const open = signal(false), settled = signal<ReadonlySet<string>>(new Set());
  const candidates = computed(() => {
    const { executing, identities, shells } = sessionWork();
    if (!props.active || !props.historyReady || (!executing.size && !shells.length && ![...settled()].some(k => k.startsWith('agent:')))) return { agents: [], shells: [] };
    const children = [...identities.values()].filter(r => r.parentID === props.sessionID), tasks: Array<ReturnType<typeof projectTranscriptSubagents>[number]> = [], blockingShells = new Set<string>();
    for (const m of props.messages()) { const w = messageWork(m); tasks.push(...w.tasks); for (const id of w.blockingShells) blockingShells.add(id); }
    return { agents: mergeWorkStatusSubagents(tasks, children.map(c => ({ ...c, busy: executing.has(c.id) })), executing), shells: shells.filter(s => s.sessionID === props.sessionID && !blockingShells.has(s.id)) };
  });
  const keys = computed(() => !props.active || !isBackgroundWorkLifecycleActive(desktop) ? '' : [...candidates().agents.filter(a => a.phase === 'working').map(a => `agent:${a.key}`), ...candidates().shells.map(s => `shell:${s.id}`)].join('\n'));
  untracked(() => { const init = keys(); if (init) settled.set(new Set(init.split('\n'))); });
  const addTimer = createTimeout(), removeTimer = createTimeout();
  effect(() => {
    const next = new Set(keys().split('\n').filter(Boolean)), prev = untracked(settled), appeared = [...next].filter(k => !prev.has(k)), left = [...prev].filter(k => !next.has(k));
    if (appeared.length) addTimer.schedule(() => settled.set(new Set([...settled(), ...appeared])), 600); else addTimer.clear();
    if (left.length) removeTimer.schedule(() => settled.set(new Set([...settled()].filter(k => next.has(k)))), 1500); else removeTimer.clear();
  });
  let prevAgents: WorkAgent[] = [];
  const agents = computed(() => {
    const next = candidates().agents.filter(a => settled().has(`agent:${a.key}`));
    if (sameAgents(prevAgents, next)) return prevAgents;
    prevAgents = next;
    return next;
  });
  let prevShells: WorkShell[] = [];
  const shells = computed(() => {
    const next = candidates().shells.filter(s => settled().has(`shell:${s.id}`));
    if (sameShells(prevShells, next)) return prevShells;
    prevShells = next;
    return next;
  });
  const count = computed(() => agents().length + shells().length);
  const visible = computed(() => count() > 0);
  const label = computed(() => t('chat.sessionBackground.tasksRunning', { count: count() }));
  effect(() => { if (!props.active || !props.expanded || !visible()) untracked(() => open.set(false)); });
  let prevFaces: DesktopPillFace[] = [];
  const faces = computed(() => {
    const hasTerm = shells().length > 0;
    const previewFaces: DesktopPillFace[] = agents().slice(0, hasTerm ? 3 : 4).map(a => ({ key: `agent:${a.key}`, seed: a.seed }));
    const next: DesktopPillFace[] = hasTerm ? [...previewFaces, { key: 'terminal', seed: undefined }] : previewFaces;
    if (sameFaces(prevFaces, next)) return prevFaces;
    prevFaces = next;
    return next;
  });
  const faceEdge = computed(() => { const dark = colorScheme() === 'dark', light = token(dark ? 'foreground' : 'background'), edge = token(dark ? 'background' : 'foreground'); return { borderRadius: 2, borderWidth: 0.75, borderColor: `color-mix(in srgb, ${edge} 25%, transparent)`, borderStartColor: `color-mix(in srgb, ${edge} 80%, transparent)`, borderTopColor: `color-mix(in srgb, ${light} 55%, transparent)`, borderBottomColor: `color-mix(in srgb, ${edge} 55%, transparent)` }; });
  const sheetHeight = () => Math.min(.65, Math.max(.24, (76 + 48 * count() + (agents().length && shells().length ? 52 : 26) + safeArea().bottom) / windowSize().height));
  const labelFor = (v: string) => v.trim() || t('chat.workStatus.subagent.untitled');
  const shellFace = (size: number) => <View class="items-center justify-center rounded-sm bg-muted" style={{ width: size, height: size }}><Icon name="terminal" size={size <= 24 ? 14 : 16} /></View>;

  if (desktop) {
    const p = () => desktopPalette();
    const lane = createScopeLane({ active: () => props.active, requireLifecycleActive: false });
    const popoverOpen = computed(() => open() && props.active && props.expanded && visible());
    const nowTick = signal(Date.now());
    createInterval(
      () => nowTick.set(Date.now()),
      () => (popoverOpen() && shells().length > 0 ? 1000 : false),
      { active: () => props.active, immediate: true },
    );

    let prevDisplay: DesktopPillSnapshot = {
      label: '',
      faces: [],
      onlyShells: false,
      preview: null,
    };
    const display = computed<DesktopPillSnapshot>(() => {
      if (!visible()) return prevDisplay;
      const next: DesktopPillSnapshot = {
        label: label(),
        faces: faces(),
        onlyShells: agents().length === 0 && shells().length > 0,
        preview: resolveDesktopBackgroundPreview(agents(), shells()),
      };
      if (sameDesktopDisplay(prevDisplay, next)) return prevDisplay;
      prevDisplay = next;
      return next;
    });

    return (
      <DesktopFadeSlide open={visible} offsetY={6} style={{ alignSelf: 'center', maxWidth: '100%' }}>
        <Popover
          open={popoverOpen()}
          placement="top"
          align="center"
          offset={8}
          margin={12}
          closeOnEscape
          closeOnPressOutside
          onOpenChange={e => {
            if (!e.open || (props.active && props.expanded && visible())) {
              open.set(e.open);
            }
          }}
          popupStyle={{
            ...desktopGlassPopoverStyle(16),
            width: 368,
            maxWidth: '90%',
            maxHeight: 360,
            overflow: 'hidden',
            flexDirection: 'column',
            ...DESKTOP_GLASS_POPOVER_TRANSITION,
          }}
          popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
          popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
          trigger={
            <View
              testID="chat-background-work"
              role="button"
              accessibilityLabel={display().label}
              accessibilityState={{ expanded: popoverOpen(), disabled: !props.active || !props.expanded || !visible() }}
              style={{
                ...desktopGlassPillStyle(999),
                ...(popoverOpen() ? { backgroundColor: desktopGlassActiveFill() } : {}),
                height: 30,
                minWidth: 0,
                paddingLeft: 9,
                paddingRight: 10,
                maxWidth: '100%',
                flexDirection: 'row',
                alignItems: 'center',
                gap: 7,
                ...desktopSpringTransition(),
              }}
              hoverStyle={desktopFloatingPillHoverStyle()}
              activeStyle={DESKTOP_GLASS_PILL_ACTIVE_STYLE}
            >
              <If
                when={display().onlyShells}
                else={
                  <View style={{ flexDirection: 'row', alignItems: 'center', flexShrink: 0 }}>
                    <Each of={display().faces} key={f => f.key}>
                      {(face, idx) => (
                        <View
                          testID={face().key === 'terminal' ? 'chat-background-work-terminal' : undefined}
                          style={{
                            position: 'relative',
                            marginStart: idx() === 0 ? 0 : -5,
                            borderRadius: 4,
                            overflow: 'hidden',
                          }}
                        >
                          <If
                            when={face().key === 'terminal'}
                            else={<NativeAgentAvatar name={face().seed} size={18} />}
                          >
                            <View
                              style={{
                                width: 18,
                                height: 18,
                                borderRadius: 4,
                                alignItems: 'center',
                                justifyContent: 'center',
                                backgroundColor: desktopGlassInsetFill(),
                              }}
                            >
                              <Icon name="terminal" size={12} color={p().foreground} />
                            </View>
                          </If>
                          <View
                            style={{
                              position: 'absolute',
                              top: 0,
                              right: 0,
                              bottom: 0,
                              left: 0,
                              ...faceEdge(),
                              borderRadius: 4,
                              pointerEvents: 'none',
                            }}
                          />
                        </View>
                      )}
                    </Each>
                  </View>
                }
              >
                <View
                  testID="chat-background-work-terminal"
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 5, flexShrink: 0 }}
                >
                  <DesktopLiveDot size={10} />
                  <Icon name="terminal" size={13} color={p().mutedForeground} />
                </View>
              </If>

              <NativeShimmerText
                active={visible()}
                text={display().label}
                style={{ fontSize: 12, fontWeight: '500', color: p().foreground, flexShrink: 0 }}
                shimmerBaseColor={p().mutedForeground}
                highlightColor={p().foreground}
              />

              <If when={!!display().preview}>
                <>
                  <View
                    style={{
                      width: 1,
                      height: 11,
                      backgroundColor: desktopGlassDividerColor(),
                      flexShrink: 0,
                    }}
                  />
                  <View
                    testID="chat-background-work-preview-box"
                    style={{
                      maxWidth: 220,
                      flexShrink: 1,
                      minWidth: 0,
                      overflow: 'hidden',
                    }}
                  >
                    <Text
                      testID="chat-background-work-preview"
                      style={{
                        fontSize: display().preview?.kind === 'shell' ? 11.5 : 12,
                        fontFamily: display().preview?.kind === 'shell' ? 'monospace' : undefined,
                        color: p().mutedForeground,
                        numberOfLines: 1,
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {display().preview?.text ?? ''}
                    </Text>
                  </View>
                </>
              </If>

              <View style={{ flexShrink: 0 }}>
                <Icon
                  name={popoverOpen() ? 'arrow-up-s' : 'arrow-down-s'}
                  size={13}
                  color={p().mutedForeground}
                />
              </View>
            </View>
          }
        >
          <If when={popoverOpen()}>
            <View testID="chat-background-work-popover" style={{ flexDirection: 'column', maxHeight: 344 }}>
              <Scroll style={{ maxHeight: 344 }} contentStyle={{ padding: 6, gap: 4 }}>
                <If when={agents().length > 0}>
                  <View style={{ gap: 2 }}>
                    <View
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        paddingHorizontal: 8,
                        paddingTop: 4,
                        paddingBottom: 2,
                      }}
                    >
                      <Text style={{ fontSize: 11, fontWeight: '500', color: p().mutedForeground }}>
                        {t('chat.workStatus.section.subagents')}
                      </Text>
                      <Text style={{ fontSize: 11, color: p().mutedForeground, fontVariant: ['tabular-nums'] }}>
                        {String(agents().length)}
                      </Text>
                    </View>
                    <Each of={agents()} key={a => a.key}>
                      {agent => (
                        <Button
                          testID={`background-subagent-${agent().key}`}
                          accessibilityLabel={labelFor(agent().label)}
                          disabled={!agent().sessionID}
                          style={{
                            minHeight: 34,
                            paddingHorizontal: 8,
                            paddingVertical: 5,
                            borderRadius: 8,
                            flexDirection: 'row',
                            alignItems: 'center',
                            gap: 8,
                            ...DESKTOP_BTN_TRANSITION,
                          }}
                          hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                          activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
                          onPress={() => {
                            const id = agent().sessionID;
                            if (!id || !props.active) return;
                            const row = sessionWork().identities.get(id);
                            open.set(false);
                            props.onOpenChat({
                              kind: 'session',
                              id,
                              title: row?.title || labelFor(agent().label),
                              directory: row?.directory || props.directory,
                            });
                          }}
                        >
                          <NativeAgentAvatar name={agent().seed} size={20} />
                          <Text
                            style={{
                              flex: 1,
                              minWidth: 0,
                              fontSize: 12.5,
                              color: p().foreground,
                              numberOfLines: 1,
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {labelFor(agent().label)}
                          </Text>
                          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                            <DesktopSpinner size={11} color={p().primary} />
                            <Text style={{ fontSize: 11, color: p().mutedForeground }}>
                              {t('chat.workStatus.subagent.working')}
                            </Text>
                          </View>
                          <If when={!!agent().sessionID}>
                            <Icon name="arrow-right-s" size={14} color={p().mutedForeground} />
                          </If>
                        </Button>
                      )}
                    </Each>
                  </View>
                </If>

                <If when={shells().length > 0}>
                  <View style={{ gap: 2, marginTop: agents().length > 0 ? 4 : 0 }}>
                    <View
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        paddingHorizontal: 8,
                        paddingTop: 4,
                        paddingBottom: 2,
                      }}
                    >
                      <Text style={{ fontSize: 11, fontWeight: '500', color: p().mutedForeground }}>
                        {t('chat.workStatus.section.shells')}
                      </Text>
                      <Text style={{ fontSize: 11, color: p().mutedForeground, fontVariant: ['tabular-nums'] }}>
                        {String(shells().length)}
                      </Text>
                    </View>
                    <Each of={shells()} key={s => s.id}>
                      {shell => (
                        <DesktopShellRow
                          id={shell().id}
                          directory={shell().directory}
                          command={shell().command}
                          startedAt={shell().startedAt}
                          active={props.active}
                          open={popoverOpen()}
                          now={nowTick}
                          lane={lane.lane}
                          onInspect={resolvedCommand => {
                            const cur = shell();
                            open.set(false);
                            desktopOpenShellLogTab({
                              id: cur.id,
                              directory: cur.directory,
                              command: resolvedCommand || cur.command,
                            });
                          }}
                          onStopFailed={() => {
                            props.onNotify?.(t('chat.workStatus.shell.stopFailed'), 'error');
                          }}
                        />
                      )}
                    </Each>
                  </View>
                </If>
              </Scroll>
            </View>
          </If>
        </Popover>
      </DesktopFadeSlide>
    );
  }

  return <If when={count() > 0}>
    <View class="items-center pb-2">
      <Button testID="chat-background-work" class="rounded-full flex-row items-center border border-border bg-secondary px-2.5 py-1.5 active:bg-accent" accessibilityLabel={label()} disabled={!props.active || !props.expanded} onPress={() => open.set(true)}>
        <View class="flex-row items-center">
          <Each of={faces()} key={f => f.key}>{(face, idx) => <View class="relative" testID={face().key === 'terminal' ? 'chat-background-work-terminal' : undefined} style={{ marginStart: idx() === 0 ? 0 : -5, top: faces().length < 2 ? 0 : idx() % 2 === 0 ? -1 : 1 }}><If when={face().key === 'terminal'} else={<NativeAgentAvatar name={face().seed} size={24} />}><View class="items-center justify-center bg-background" style={{ width: 24, height: 24, borderRadius: 2 }}><Icon name="terminal" size={18} /></View></If><View class="absolute inset-0" style={{ ...faceEdge(), pointerEvents: 'none' }} /></View>}</Each>
        </View>
      </Button>
    </View>
    <NativeSheet testID="chat-background-work-sheet" open={open() && props.active && props.expanded} closeOnSwipe detents={[sheetHeight(), 1]} viewportDetents onOpenChange={e => open.set(e.open)} popupClass="bg-background rounded-t-3xl" backdropClass="bg-background/50">
      <View class="flex-row items-center justify-between px-4 pb-2"><Text class="text-sm font-medium text-foreground">{label()}</Text><Button class="size-9 items-center justify-center rounded-full active:bg-accent" accessibilityLabel={t('mobile.surface.closeAria')} onPress={() => open.set(false)}><Icon name="close" size={18} /></Button></View>
      <Scroll class="flex-1" contentStyle={{ paddingBottom: 16 + safeArea().bottom }}>
        <If when={agents().length > 0}>
          <Text class="px-4 pb-1 pt-3 text-xs text-muted-foreground">{t('chat.workStatus.section.subagents')}</Text>
          <Each of={agents()} key={a => a.key}>{agent => <Button testID={`background-subagent-${agent().key}`} class="min-h-12 flex-row items-center gap-3 px-4 active:bg-accent" accessibilityLabel={labelFor(agent().label)} disabled={!agent().sessionID} onPress={() => { const id = agent().sessionID; if (!id || !props.active) return; const row = sessionWork().identities.get(id); open.set(false); props.onOpenChat({ kind: 'session', id, title: row?.title || labelFor(agent().label), directory: row?.directory || props.directory }); }}><NativeAgentAvatar name={agent().seed} size={28} /><Text class="min-w-0 flex-1 text-sm text-foreground" style={{ numberOfLines: 1 }}>{labelFor(agent().label)}</Text><If when={!!agent().sessionID}><Icon name="arrow-right-s" size={16} /></If></Button>}</Each>
        </If>
        <If when={shells().length > 0}>
          <Text class="px-4 pb-1 pt-3 text-xs text-muted-foreground">{t('chat.workStatus.section.shells')}</Text>
          <Each of={shells()} key={s => s.id}>{shell => (
            <View testID={`background-shell-${shell().id}`} class="min-h-12 flex-row items-center gap-3 px-4">{shellFace(28)}<ShellLabel id={shell().id} directory={shell().directory} command={shell().command} active={open() && props.active} /></View>
          )}</Each>
        </If>
      </Scroll>
    </NativeSheet>
  </If>;
}
