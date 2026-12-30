import { batch, cleanup, computed, createMotion, effect, lifecycle, locale, platform, reduceMotion, signal, Text, untracked, View, type JSX } from 'nsh';
import { token } from './appearance-colors';
import { Button } from 'nsh/base';
import { createInterval, createScopeLane, createTimeout } from './kit';
import { record, list, type Message } from './model';
import { query } from './runtime';
import { catalogHydrationRevision } from './catalog-persistence';
import { NativeAgentAvatar, NativeModelLogo, nativeAgentAccent } from './chat-identity';
import { formatEffortLabel } from '../ui/src/components/chat/mobileControlsUtils';
import { Icon } from './Icon';
import { nativeChatTextStyle, nativeToolPaletteTokens } from './appearance';
import { nativeTurnError, nativeTurnInterruption, nativeTurnModelName, type NativeReplyStatus } from './transcript-tools-turn-model';
import type { NativeBodyRow } from './transcript-body-model';
import { language, t } from './i18n';
import { androidMotionInFlight } from './glass-surface';
import { NativeShimmerText } from './text-motion';
import { formatAssistantRetryLabel, STATUS_CLEAR_LINGER_MS, STATUS_DISPLAY_TIME_MS, STATUS_FADE_IN_MS, STATUS_FADE_OUT_MS } from '../ui/src/components/chat/lib/assistantStatusLabel';
import { formatDuration } from '../ui/src/lib/formatDuration';
import { formatNativeTimeForLocale } from './transcript-time-core';

const currentLocale = () => language() === 'system' ? locale() : language();
const isDesktop = () => {
  try {
    return platform?.desktop === true;
  } catch {
    return false;
  }
};
const isTurnForeground = () => (isDesktop() ? lifecycle() !== 'background' : lifecycle() === 'active');

/**
 * One catalog read per page; it labels historical IDs, never supplies their identity.
 * With `awaitCatalog`, an unseeded page returns an empty label until that read settles, so the header never
 * paints an ID-derived guess that the catalog name then replaces. A failed read still falls back to the ID label.
 */
export function createNativeTurnModelNames(current: () => boolean, directory: string, seed: ReturnType<typeof list> = [], options: { awaitCatalog?: boolean; remember?: (body: ReturnType<typeof record>) => void; peek?: () => ReturnType<typeof list> } = {}) {
  const scope = createScopeLane({ active: current }), catalog = signal<ReturnType<typeof list>>(seed), settled = signal(seed.length > 0 || !options.awaitCatalog);
  let loadedFromHost = false;
  if (options.peek) effect(() => { catalogHydrationRevision(); untracked(() => { if (!catalog().length) { const h = options.peek!(); if (h.length) batch(() => { catalog.set(h); settled.set(true); }); } }); });
  effect(() => {
    const lane = scope.lane();
    // Skip re-fetching on every foreground resume when a persisted or confirmed catalog is already present.
    if (!lane?.current() || untracked(catalog).length > 0 || loadedFromHost) return;
    let cancelled = false;
    void lane.request(`/api/config/catalog/providers?${query(directory)}`).then(value => {
      if (cancelled || !lane.current()) return;
      const body = record(value); loadedFromHost = true;
      batch(() => { if (Array.isArray(body.providers)) { catalog.set(list(body.providers)); options.remember?.(body); } settled.set(true); });
    }).catch(() => { if (!cancelled && lane.current()) settled.set(true); });
    return () => { cancelled = true; };
  });
  return (message: Pick<Message, 'modelID' | 'providerID'>) => settled() ? nativeTurnModelName(message, catalog()) : '';
}
export function NativeTurnHeader(props: { message: Message; modelName: string; identityKey?: string }) {
  let retained: { key: string; modelID?: string; providerID?: string; agent?: string; name?: string } | undefined;
  const palette = nativeToolPaletteTokens;
  const identity = computed(() => { const key = props.identityKey ?? props.message.id, prev = retained?.key === key ? retained : undefined; return retained = { key, modelID: props.message.modelID ?? prev?.modelID, providerID: props.message.providerID ?? prev?.providerID, agent: props.message.agent ?? prev?.agent, name: props.modelName || prev?.name }; });
  const variant = () => props.message.variant && props.message.variant.trim().toLowerCase() !== 'default' ? formatEffortLabel(props.message.variant) : '';
  const modelStyle = () => { const s = nativeChatTextStyle('uiHeader'); return { ...s, lineHeight: Number(s.fontSize) * 1.25, letterSpacing: -0.3, ...(palette()?.foreground ? { color: palette()!.foreground } : {}) }; };
  const headerHeight = () => Math.max(16, Math.ceil(Number(modelStyle().lineHeight)));
  return <View testID={`turn-header-${props.message.id}`} class="mb-1.5 flex-row items-center gap-2" style={{ height: headerHeight() }}>
    <NativeModelLogo modelID={identity().modelID} providerID={identity().providerID} size={16} />
    <Text class="font-semibold" style={{ color: token('foreground'), ...modelStyle(), flexShrink: 1, minWidth: 0, numberOfLines: 1 }}>{identity().name || (identity().modelID ? '' : t('commandPalette.message.assistant'))}</Text>
    <If when={!!variant()}><Text class="text-xs" style={{ color: token('muted-foreground'), fontWeight: '300', ...(palette()?.mutedForeground ? { color: palette()!.mutedForeground } : {}) }}>{variant()}</Text></If>
    <If when={!!identity().agent}><View class="flex-row items-center gap-1 px-1.5 py-0.5 rounded" style={{ backgroundColor: nativeAgentAccent(identity().agent) + '1a' }}><NativeAgentAvatar name={identity().agent} size={10} /><Text class="text-xs" style={{ color: nativeAgentAccent(identity().agent), fontSize: 10, lineHeight: 12 }}>{identity().agent ? identity().agent!.charAt(0).toUpperCase() + identity().agent!.slice(1) : ''}</Text></View></If>
  </View>;
}
export function NativeTurnMetrics(props: { messageID?: string; tps?: string; duration?: string; startedAt?: number; timestamp?: string; timestampVisible?: boolean; backgroundCount?: number; current?: () => boolean }) {
  const color = () => nativeToolPaletteTokens()?.mutedForeground ?? token('muted-foreground'), showStart = signal(false), startDate = computed(() => props.startedAt === undefined ? undefined : new Date(props.startedAt)), startTime = computed(() => formatNativeTimeForLocale(startDate()!, '24h', currentLocale(), { hour: '2-digit' }));
  effect(() => { props.messageID; showStart.set(false); });
  const textStyle = () => ({ color: color(), fontVariant: ['tabular-nums' as const], numberOfLines: 1, flexShrink: 0 });
  return <View class="flex-row items-center gap-2" style={{ flexShrink: 0 }}>
    <If when={!!props.tps}><View class="flex-row items-center gap-1" style={{ flexShrink: 0 }}><Icon name="pulse" size={12} color={color()} /><Text class="text-xs text-muted-foreground" style={textStyle()}>{props.tps}</Text></View></If>
    <If when={!!props.duration}><If when={!!props.messageID && Number.isFinite(startDate()?.getTime())} else={<View class="flex-row items-center gap-1" style={{ flexShrink: 0 }}><Icon name="hourglass" size={12} color={color()} /><Text class="text-xs text-muted-foreground" style={textStyle()}>{props.duration}</Text></View>}>
      <Button testID={`history-time-${props.messageID}`} class="h-6 flex-row items-center gap-1 rounded-lg" activeStyle={{ backgroundColor: token('accent') }} style={{ flexShrink: 0 }} hitSlop={{ top: 8, bottom: 8 }} accessibilityLabel={showStart() ? `${t('sessions.scheduledTasks.history.meta.started')}, ${startTime()}` : t('chat.activity.completed', { duration: props.duration ?? '' })} onPress={() => showStart.set(!showStart())}><Icon name={showStart() ? 'time' : 'hourglass'} size={12} color={color()} /><Text class="text-xs text-muted-foreground" style={textStyle()}>{showStart() ? startTime() : props.duration}</Text></Button>
    </If></If>
    <If when={!!props.timestamp && props.timestampVisible !== false}>
      <Text testID={props.messageID ? `history-timestamp-${props.messageID}` : 'history-timestamp'} class="text-xs text-muted-foreground" style={textStyle()}>{props.timestamp}</Text>
    </If>
    <If when={(props.backgroundCount ?? 0) > 0}><NativeShimmerText testID={props.messageID ? `history-background-activity-${props.messageID}` : undefined} class="text-xs text-muted-foreground" style={{ flexShrink: 0 }} active text={t('chat.sessionBackground.tasksRunning', { count: props.backgroundCount! })} current={props.current} /></If>
  </View>;
}
// Matches Web MorphOrb: 14px on desktop, 12px on mobile; 4.8s cubic-bezier(0.4, 0, 0.2, 1)
// quarter-turn chord unfolding with 5% holds at each 90° step and 0.71 radial contraction at midpoints.
const MORPH_ORB_KEYFRAMES = [0, 1, 2, 3].flatMap(q => {
  const baseOffset = q * 0.25, baseDeg = q * 90;
  return [
    { offset: baseOffset, rotate: baseDeg, scale: 1 },
    { offset: baseOffset + 0.05, rotate: baseDeg, scale: 1 },
    { offset: baseOffset + 0.09, rotate: baseDeg + 11, scale: 0.86 },
    { offset: baseOffset + 0.126, rotate: baseDeg + 45, scale: 0.71 },
    { offset: baseOffset + 0.17, rotate: baseDeg + 79, scale: 0.86 },
  ];
}).concat([{ offset: 1, rotate: 360, scale: 1 }]);

function NativeReplyOrb(props: { current?: () => boolean; size?: number; color?: string }) {
  const motion = createMotion();
  const size = () => props.size ?? (isDesktop() ? 14 : 12);
  const dot = () => 3.5 * size() / 28;
  const radius = () => 10.5 * size() / 28;
  const center = () => (size() - dot()) / 2;
  const color = () => props.color ?? nativeToolPaletteTokens()?.mutedForeground ?? token('muted-foreground');
  let playing = false;
  effect(() => {
    const active = (props.current?.() ?? true) && isTurnForeground() && !reduceMotion() && !androidMotionInFlight();
    if (active === playing) return;
    playing = active;
    if (active) {
      void motion.play(
        { keyframes: MORPH_ORB_KEYFRAMES },
        { duration: 4800, easing: 'linear', iterations: 'infinite' },
      );
    } else {
      motion.reset();
    }
  });
  cleanup(() => { playing = false; motion.stop(); });
  return <View testID="session-reply-orb" style={{ width: size(), height: size() }} accessible={false} accessibilityElementsHidden>
    <View style={{ width: size(), height: size(), ...motion.style }}>
      <Each of={[0, 1, 2, 3, 4, 5, 6, 7]}>{i => { const a = i() * Math.PI / 4 - Math.PI / 2; return <View style={{ position: 'absolute', left: center() + Math.cos(a) * radius(), top: center() + Math.sin(a) * radius(), width: dot(), height: dot(), borderRadius: dot() / 2, backgroundColor: color() }} />; }}</Each>
    </View>
  </View>;
}
const STATUS_HEIGHT_SETTLE_MS = 900;
/** The active page owns one presentation, even when the latest List cell changes. */
export function createNativeReplyStatusPresentation(read: () => NativeReplyStatus | null, current: () => boolean) {
  const displayed = signal<NativeReplyStatus | null>(null), paintedLabel = signal(''), animate = () => current() && !reduceMotion() && !androidMotionInFlight(), timer = createTimeout();
  const quiet = createTimeout();
  const hidden = signal(false);
  const reveal = () => hidden.set(false);
  const heightChanged = () => {
    const status = untracked(displayed);
    if (!status?.label || status.waiting || status.retry) return;
    hidden.set(true);
    quiet.schedule(reveal, STATUS_HEIGHT_SETTLE_MS);
  };
  let motion: ReturnType<typeof createMotion> | null = null;
  const ensureMotion = () => {
    if (!motion) motion = createMotion({ initial: { opacity: 1 } });
    return motion;
  };
  let generation = 0, fading = false, shownAt = 0;
  const resetFade = (label: string) => {
    if (!label) { quiet.clear(); reveal(); }
    generation++; fading = false; motion?.reset(); paintedLabel.set(label);
  };
  const fadeIn = (id: number) => {
    fading = true;
    void ensureMotion().play({ keyframes: [{ opacity: 0 }, { opacity: 1 }], duration: STATUS_FADE_IN_MS, easing: 'easeOut' }).then(result => {
      if (id !== generation) return;
      fading = false;
      if (result.finished) fadeToLatest();
      else resetFade(displayed()?.label ?? '');
    });
  };
  const fadeToLatest = () => {
    const label = () => displayed()?.label ?? ''; if (fading || paintedLabel() === label()) return;
    fading = true; const id = ++generation;
    const activeMotion = ensureMotion();
    void activeMotion.play({ keyframes: [{ opacity: 1 }, { opacity: 0 }], duration: STATUS_FADE_OUT_MS, easing: 'easeIn' }).then(res => {
      if (id !== generation || !res.finished) return;
      paintedLabel.set(label());
      // Commit the replacement while the persistent label and clock are hidden.
      fadeIn(id);
    });
  };
  const show = (next: NativeReplyStatus, immediate = false) => {
    timer.clear(); const prev = displayed(); if (prev?.label !== next.label || prev.waiting !== next.waiting) shownAt = Date.now();
    displayed.set(next);
    if (next.waiting || next.retry) { quiet.clear(); reveal(); }
    else if (!prev || immediate) heightChanged();
    if (hidden() || next.waiting || next.retry || prev?.retry || !animate()) resetFade(next.label);
    else if (!prev || immediate) { paintedLabel.set(next.label); fadeIn(++generation); }
    else fadeToLatest();
  };
  // Subscribe to presentation facts only. Token deltas with the same label
  // cannot restart a timer, publish to the List, or touch the animation.
  const facts = computed(() => { const s = read(); return s ? JSON.stringify([s.turnID, s.label, !!s.generic, s.turnStartedAt, !!s.waiting, !!s.retry, s.retry?.attempt, s.retry?.next]) : null; });
  effect(() => {
    const factKey = facts(), allowAnimation = animate();
    untracked(() => batch(() => {
      const next = factKey ? read() : null, prev = displayed(), switchedTurn = prev?.turnID !== undefined && next?.turnID !== undefined && prev.turnID !== next.turnID;
      if (!next) { timer.clear(); if (prev) { displayed.set(null); resetFade(''); } return; }
      if (!allowAnimation && fading) resetFade(displayed()?.label ?? '');
      if (!next.label) {
        timer.clear();
        if (switchedTurn) { if (prev) { displayed.set(null); resetFade(''); } return; }
        if (!prev) return;
        if (prev.retry || prev.waiting) { displayed.set(null); resetFade(''); return; }
        if (prev.turnStartedAt !== undefined) displayed.set({ ...prev, turnStartedAt: undefined });
        timer.schedule(() => { batch(() => { displayed.set(null); resetFade(''); }); }, STATUS_CLEAR_LINGER_MS); return;
      }
      if (switchedTurn) { timer.clear(); show(next, true); return; }
      if (!prev || next.retry || prev.retry || !next.generic || next.label === prev.label) return show(next);
      timer.clear();
      if (prev.generic) { if (prev.turnStartedAt !== next.turnStartedAt || prev.turnID !== next.turnID) displayed.set({ ...prev, turnID: next.turnID, turnStartedAt: next.turnStartedAt }); return; }
      if (prev.turnStartedAt !== next.turnStartedAt) displayed.set({ ...prev, turnStartedAt: next.turnStartedAt });
      const remaining = STATUS_DISPLAY_TIME_MS - (Date.now() - shownAt);
      if (remaining <= 0) show(next); else timer.schedule(() => show(next), remaining);
    }));
  });
  cleanup(() => { generation++; motion?.stop(); });
  return { displayed, paintedLabel, hidden, heightChanged, get opacity() { return ensureMotion().opacity; } };
}
export function NativeSessionReplyStatus(props: {
  presentation: ReturnType<typeof createNativeReplyStatusPresentation>;
  current: () => boolean;
  abortPrompt?: () => boolean;
}) {
  const desktop = isDesktop(), palette = nativeToolPaletteTokens, rowHeight = desktop ? 24 : 20;
  const status = props.presentation.displayed, now = signal(Date.now()), deadline = computed(() => status()?.retry?.next), started = computed(() => status()?.retry ? undefined : status()?.turnStartedAt);
  const abortPromptActive = () => Boolean(props.abortPrompt?.());
  const hidden = () => props.presentation.hidden() && !abortPromptActive();
  createInterval(() => now.set(Date.now()), () => { const r = deadline(), s = started(); return abortPromptActive() || (s === undefined && r === undefined) || (r !== undefined && r <= now()) ? false : r === undefined ? 1000 : 500; }, { active: () => props.current(), immediate: true });
  const elapsed = () => started() === undefined ? '' : formatDuration(Math.max(0, now() - started()!)).replace(/m(?=\d)/u, 'm\u2009');
  const retryLabel = computed(() => { const r = status()?.retry; return r ? formatAssistantRetryLabel(r, r.next === undefined ? 0 : Math.max(0, Math.ceil((r.next - now()) / 1000)), currentLocale(), t) : ''; });
  const muted = () => palette()?.mutedForeground ?? token('muted-foreground');
  const bodyStyle = () => nativeChatTextStyle('markdown');
  const lineBoxHeight = () => Math.max(rowHeight, Math.ceil(bodyStyle().fontSize));
  const statusStyle = () => ({ ...bodyStyle(), lineHeight: lineBoxHeight(), color: muted() });
  const labelStyle = () => {
    const multiline = !!retryLabel();
    return { ...statusStyle(), ...(multiline ? {} : { height: lineBoxHeight() }), numberOfLines: multiline ? undefined : 1 };
  };
  const elapsedStyle = () => ({ ...statusStyle(), height: lineBoxHeight(), opacity: .7, fontVariant: ['tabular-nums' as const], flexShrink: 0 });
  // With the preceding block's 4pt, the 20pt mobile status and 24pt footer both occupy 38pt; desktop matches Web's 24px (h-6) row with 14px (w-3.5) orb slot.
  return (
    <>
      <If when={abortPromptActive()}>
        <View class={desktop ? 'pt-0.5 pb-2 justify-center' : 'pt-0.5 pb-3'} style={desktop ? { minHeight: 36 } : undefined}>
          <View
            testID="session-reply-abort-prompt"
            class={desktop ? 'min-h-6 flex-row items-center gap-1.5' : 'min-h-5 flex-row items-center gap-1.5'}
            style={{ height: lineBoxHeight() }}
            accessibilityLiveRegion="polite"
            accessibilityLabel={t('chat.statusRow.abortPrompt')}
            accessible
          >
            <View class="items-center justify-center" style={{ width: desktop ? 14 : 16, height: lineBoxHeight() }} accessibilityElementsHidden>
              <Icon name="error-warning" size={14} color={muted()} />
            </View>
            <View class="min-w-0 shrink flex-row items-center" style={{ height: lineBoxHeight(), overflow: 'hidden' }}>
              <NativeShimmerText
                class="shrink min-w-0 text-muted-foreground"
                testID="session-reply-abort-prompt-label"
                active
                text={t('chat.statusRow.abortPrompt')}
                shimmerBaseColor={palette()?.mutedForeground}
                highlightColor={palette()?.foreground}
                style={{ ...statusStyle(), height: lineBoxHeight(), numberOfLines: 1 }}
                current={props.current}
              />
            </View>
          </View>
        </View>
      </If>
      <If when={!abortPromptActive()}>
        <View class={desktop ? 'pt-0.5 pb-2 justify-center' : 'pt-0.5 pb-3'} accessibilityElementsHidden={hidden()} style={{
          minHeight: desktop ? 36 : 34,
          opacity: hidden() ? 0 : 1,
          ...(!hidden() && !reduceMotion() && !androidMotionInFlight() && !status()?.waiting && !status()?.retry ? { transitionProperty: 'opacity', transitionDuration: '220ms' as const, transitionTimingFunction: 'ease-out' as const } : {}),
        }}><View testID="session-reply-status" class={desktop ? 'min-h-6 flex-row items-center gap-1.5' : 'min-h-5 flex-row items-center gap-1.5'} style={retryLabel() ? { minHeight: lineBoxHeight() } : { height: lineBoxHeight() }} accessibilityLiveRegion={status()?.waiting ? 'assertive' : 'polite'} accessibilityLabel={retryLabel() || status()?.label} accessible>
          <View class="items-center justify-center" style={{ width: desktop ? 14 : 16, height: lineBoxHeight() }} accessibilityElementsHidden><NativeReplyOrb current={props.current} color={palette()?.mutedForeground} /></View>
          <View class="min-w-0 shrink flex-row items-center gap-1.5" style={{ ...(retryLabel() ? { minHeight: lineBoxHeight() } : { height: lineBoxHeight(), overflow: 'hidden' as const }), opacity: props.presentation.opacity }}>
            <NativeShimmerText class="shrink min-w-0 text-muted-foreground" testID="session-reply-status-label" active={!retryLabel()} text={retryLabel() || props.presentation.paintedLabel()} shimmerBaseColor={palette()?.mutedForeground} highlightColor={palette()?.foreground} style={labelStyle()} current={props.current} />
            <If when={!!elapsed()}><Text testID="session-reply-status-elapsed" class="text-muted-foreground" style={elapsedStyle()}>{elapsed()}</Text></If>
          </View>
        </View></View>
      </If>
    </>
  );
}

export const NativeSessionReplyFooter = (props: { followsChanges?: boolean; children?: JSX.Element }) => <View class={`${props.followsChanges ? 'pt-1.5' : 'pt-0.5'} pb-2 justify-center`} style={{ minHeight: props.followsChanges ? 38 : 34 }}>{props.children}</View>;
export function NativeTurnInterruption(props: { row: NativeBodyRow; executionError?: string }) {
  const p = computed(() => nativeTurnInterruption(props.row, key => t(key), props.executionError));
  const color = () => nativeToolPaletteTokens()?.mutedForeground ?? token('muted-foreground');
  return <If when={p()}>{interruption => (
    <View class={`min-h-5 flex-row items-center gap-1.5${props.row.head.role === 'assistant' ? ' my-1.5' : ''}`}>
      <Icon name={interruption().icon} size={14} color={color()} />
      <Text class="shrink min-w-0 text-muted-foreground" style={{ ...nativeChatTextStyle('meta'), color: color(), numberOfLines: 1 }}>{interruption().text}</Text>
    </View>
  )}</If>;
}
export function NativeTurnError(props: { row: NativeBodyRow; executionError?: string }) {
  const p = computed(() => nativeTurnError(props.row, key => t(key), props.executionError));
  return <If when={p()}>{err => (
    <View testID={`turn-error-${props.row.key}`} class={`rounded-lg border px-3 py-2 gap-1${props.row.head.role === 'assistant' ? ' my-1.5' : ''}`} style={{ borderColor: err().variant === 'error' ? 'rgba(239, 68, 68, 0.32)' : 'rgba(148, 163, 184, 0.28)', backgroundColor: err().variant === 'error' ? 'rgba(239, 68, 68, 0.08)' : 'rgba(148, 163, 184, 0.08)' }}>
      <View class="flex-row items-center gap-1.5">
        <Icon name={err().icon} size={14} color={err().variant === 'error' ? token('destructive') : token('muted-foreground')} />
        <Text class={err().variant === 'error' ? 'shrink min-w-0 text-destructive font-medium' : 'shrink min-w-0 text-muted-foreground font-medium'} style={nativeChatTextStyle('meta')}>{err().text}</Text>
      </View>
      <If when={!!err().rawMessage && err().rawMessage !== err().text}>
        <Text style={{ color: token('muted-foreground'), ...nativeChatTextStyle('meta'), opacity: 0.85 }}>{err().rawMessage}</Text>
      </If>
    </View>
  )}</If>;
}
