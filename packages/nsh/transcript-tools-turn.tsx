import { batch, cleanup, computed, createMotion, effect, locale, reduceMotion, signal, Text, token, untracked, View, type JSX } from 'nsh';
import { Button } from 'nsh/base';
import { record, list, text, type Message } from './model';
import { query } from './runtime';
import { createPageOperations } from './page-operations';
import { catalogHydrationRevision } from './catalog-persistence';
import { NativeAgentAvatar, NativeModelLogo, nativeAgentAccent } from './chat-identity';
import { formatEffortLabel } from '../ui/src/components/chat/mobileControlsUtils';
import { Icon } from './Icon';
import { nativeChatTextStyle } from './appearance';
import { nativeTurnInterruption, nativeTurnModelName, type NativeReplyStatus } from './transcript-tools-turn-model';
import type { NativeBodyRow } from './transcript-body-model';
import { language, t } from './i18n';
import { androidMotionInFlight } from './glass-surface';
import { formatAssistantRetryLabel, STATUS_CLEAR_LINGER_MS, STATUS_DISPLAY_TIME_MS, STATUS_FADE_IN_MS, STATUS_FADE_OUT_MS } from '../ui/src/components/chat/lib/assistantStatusLabel';
import { formatDuration } from '../ui/src/lib/formatDuration';
import { formatNativeTimeForLocale } from './transcript-time-core';

/**
 * One catalog read per page; it labels historical IDs, never supplies their identity.
 * With `awaitCatalog`, an unseeded page returns an empty label until that read settles, so the header never
 * paints an ID-derived guess that the catalog name then replaces. A failed read still falls back to the ID label.
 */
export function createNativeTurnModelNames(current: () => boolean, directory: string, seed: ReturnType<typeof list> = [], options: { awaitCatalog?: boolean; remember?: (body: ReturnType<typeof record>) => void; peek?: () => ReturnType<typeof list> } = {}) {
  const operations = createPageOperations(current);
  const catalog = signal<ReturnType<typeof list>>(seed);
  const settled = signal(seed.length > 0 || !options.awaitCatalog);
  let loadedFromHost = false;
  if (options.peek) {
    effect(() => {
      catalogHydrationRevision();
      untracked(() => {
        if (catalog().length > 0) return;
        const hydrated = options.peek!();
        if (hydrated.length > 0) {
          batch(() => { catalog.set(hydrated); settled.set(true); });
        }
      });
    });
  }
  effect(() => {
    const lane = operations.operation();
    if (!lane?.current()) return;
    // Skip re-fetching on every foreground resume when a persisted or confirmed catalog is already present.
    if (untracked(catalog).length > 0 || loadedFromHost) return;
    let cancelled = false;
    void lane.request(`/api/config/catalog/providers?${query(directory)}`).then(value => {
      if (cancelled || !lane.current()) return;
      const body = record(value);
      loadedFromHost = true;
      batch(() => {
        if (Array.isArray(body.providers)) { catalog.set(list(body.providers)); options.remember?.(body); }
        settled.set(true);
      });
    }).catch(() => {
      if (!cancelled && lane.current()) settled.set(true);
    });
    return () => { cancelled = true; };
  });
  return (message: Pick<Message, 'modelID' | 'providerID'>) => settled() ? nativeTurnModelName(message, catalog()) : '';
}

export function NativeTurnHeader(props: { message: Message; modelName: string; identityKey?: string }) {
  let retained: { key: string; modelID?: string; providerID?: string; agent?: string; name?: string } | undefined;
  const identity = computed(() => {
    const key = props.identityKey ?? props.message.id;
    const previous = retained?.key === key ? retained : undefined;
    retained = { key, modelID: props.message.modelID ?? previous?.modelID, providerID: props.message.providerID ?? previous?.providerID,
      agent: props.message.agent ?? previous?.agent, name: props.modelName || previous?.name };
    return retained;
  });
  const variant = () => props.message.variant && props.message.variant.trim().toLowerCase() !== 'default' ? formatEffortLabel(props.message.variant) : '';
  const modelStyle = () => { const style = nativeChatTextStyle('uiHeader'); return { ...style, lineHeight: Number(style.fontSize) * 1.25, letterSpacing: -0.3 }; };
  return <View testID={`turn-header-${props.message.id}`} class="mb-1.5 flex-row items-center gap-2">
    <NativeModelLogo modelID={identity().modelID} providerID={identity().providerID} size={16} />
    <Text class="font-semibold text-foreground" style={{ ...modelStyle(), flexShrink: 1, minWidth: 0, numberOfLines: 1 }}>{identity().name || (identity().modelID ? '' : t('commandPalette.message.assistant'))}</Text>
    <If when={!!variant()}><Text class="text-xs text-muted-foreground">{variant()}</Text></If>
    <If when={!!identity().agent}><View class="flex-row items-center gap-1 px-1 rounded" style={{ backgroundColor: nativeAgentAccent(identity().agent) + '20' }}>
      <NativeAgentAvatar name={identity().agent} size={10} />
      <Text class="text-xs" style={{ color: nativeAgentAccent(identity().agent), fontSize: 10 }}>{identity().agent ? identity().agent!.charAt(0).toUpperCase() + identity().agent!.slice(1) : ''}</Text>
    </View></If>
  </View>;
}

export function NativeTurnMetrics(props: { messageID?: string; tps?: string; duration?: string; startedAt?: number }) {
  const color = () => token('muted-foreground');
  const showStart = signal(false);
  effect(() => { props.messageID; showStart.set(false); });
  const startDate = computed(() => props.startedAt === undefined ? undefined : new Date(props.startedAt));
  const startTime = computed(() => formatNativeTimeForLocale(startDate()!, '24h', language() === 'system' ? locale() : language(), { hour: '2-digit' }));
  return <View class="flex-row items-center gap-2">
    <If when={!!props.tps}><View class="flex-row items-center gap-1"><Icon name="pulse" size={12} color={color()} /><Text class="text-xs text-muted-foreground">{props.tps}</Text></View></If>
    <If when={!!props.duration}>
      <If when={!!props.messageID && Number.isFinite(startDate()?.getTime())} else={<View class="flex-row items-center gap-1"><Icon name="hourglass" size={12} color={color()} /><Text class="text-xs text-muted-foreground">{props.duration}</Text></View>}>
        <Button testID={`history-time-${props.messageID}`} class="h-6 flex-row items-center gap-1 rounded-lg active:bg-accent" hitSlop={{ top: 8, bottom: 8 }}
          accessibilityLabel={showStart() ? `${t('sessions.scheduledTasks.history.meta.started')}, ${startTime()}` : t('chat.activity.completed', { duration: props.duration ?? '' })}
          onPress={() => showStart.set(!showStart())}>
          <Icon name={showStart() ? 'time' : 'hourglass'} size={12} color={color()} />
          <Text class="text-xs text-muted-foreground">{showStart() ? startTime() : props.duration}</Text>
        </Button>
      </If>
    </If>
  </View>;
}

// Keep the 12pt eight-dot geometry of the mobile Web status icon.
const replyOrbSize = 12;
const replyOrbDot = 3.5 * replyOrbSize / 28;
const replyOrbRadius = 10.5 * replyOrbSize / 28;

function NativeReplyOrb() {
  return <View testID="session-reply-orb" style={{ width: replyOrbSize, height: replyOrbSize }} accessible={false} accessibilityElementsHidden>
    <Each of={[0, 1, 2, 3, 4, 5, 6, 7]}>{index => {
      const angle = index() * Math.PI / 4 - Math.PI / 2;
      const center = (replyOrbSize - replyOrbDot) / 2;
      return <View style={{ position: 'absolute', left: center + Math.cos(angle) * replyOrbRadius, top: center + Math.sin(angle) * replyOrbRadius,
        width: replyOrbDot, height: replyOrbDot, borderRadius: replyOrbDot / 2, backgroundColor: token('muted-foreground') }} />;
    }}</Each>
  </View>;
}

/** The active page owns one presentation, even when the latest List cell changes. */
export function createNativeReplyStatusPresentation(read: () => NativeReplyStatus | null, current: () => boolean) {
  const displayed = signal<NativeReplyStatus | null>(null);
  const paintedLabel = signal('');
  const motion = createMotion({ initial: { opacity: 1 } });
  const animate = () => current() && !reduceMotion() && !androidMotionInFlight();
  let generation = 0, fading = false, shownAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clearTimer = () => { clearTimeout(timer); timer = undefined; };
  const resetFade = (label: string) => {
    generation++;
    fading = false;
    motion.reset();
    paintedLabel.set(label);
  };
  function fadeToLatest() {
    const label = () => displayed()?.label ?? '';
    if (fading || paintedLabel() === label()) return;
    fading = true;
    const id = ++generation;
    void motion.play({ keyframes: [{ opacity: 1 }, { opacity: 0 }], duration: STATUS_FADE_OUT_MS, easing: 'easeIn' }).then(result => {
      if (id !== generation || !result.finished) return;
      paintedLabel.set(label());
      // Commit the replacement while the persistent label and clock are hidden.
      return motion.play({ keyframes: [{ opacity: 0 }, { opacity: 1 }], duration: STATUS_FADE_IN_MS, easing: 'easeOut' }).then(result => {
        if (id !== generation || !result.finished) return;
        fading = false;
        fadeToLatest();
      });
    });
  }
  function show(next: NativeReplyStatus, immediate = false) {
    clearTimer();
    const previous = displayed();
    const sameLabel = previous?.label === next.label && previous.waiting === next.waiting;
    if (!sameLabel) shownAt = Date.now();
    displayed.set(next);
    if (immediate || !previous || previous.retry || next.retry || !animate()) resetFade(next.label);
    else fadeToLatest();
  }

  const turnID = computed(() => read()?.turnID);
  const label = computed(() => read()?.label);
  const generic = computed(() => read()?.generic);
  const turnStartedAt = computed(() => read()?.turnStartedAt);
  const waiting = computed(() => read()?.waiting);
  const retryActive = computed(() => !!read()?.retry);
  const retryAttempt = computed(() => read()?.retry?.attempt);
  const retryDeadline = computed(() => read()?.retry?.next);
  effect(() => {
    const nextLabel = label(), nextTurn = turnID(), isGeneric = generic(), started = turnStartedAt(), permission = waiting();
    const retry = retryActive() ? { attempt: retryAttempt(), next: retryDeadline() } : undefined;
    // Subscribe to presentation facts only. Token deltas with the same label
    // cannot restart a timer, publish to the List, or touch the animation.
    const allowAnimation = animate();
    untracked(() => {
      const previous = displayed();
      const switchedTurn = previous?.turnID !== undefined && nextTurn !== undefined && previous.turnID !== nextTurn;
      if (nextLabel === undefined || switchedTurn) {
        clearTimer();
        if (previous) { displayed.set(null); resetFade(''); }
      }
      if (nextLabel === undefined) return;
      if (!allowAnimation && fading) resetFade(displayed()?.label ?? '');
      if (!nextLabel) {
        clearTimer();
        if (!previous || switchedTurn) return;
        if (previous.retry || previous.waiting) { displayed.set(null); resetFade(''); return; }
        if (previous.turnStartedAt !== undefined) displayed.set({ ...previous, turnStartedAt: undefined });
        timer = setTimeout(() => { timer = undefined; displayed.set(null); resetFade(''); }, STATUS_CLEAR_LINGER_MS);
        return;
      }
      const incoming: NativeReplyStatus = { turnID: nextTurn, turnStartedAt: started, label: nextLabel, generic: !!isGeneric, waiting: permission, retry };
      if (!previous || switchedTurn || retry || previous.retry || !isGeneric || nextLabel === previous.label) {
        show(incoming);
        return;
      }
      if (previous.generic) {
        clearTimer();
        if (previous.turnStartedAt !== started || previous.turnID !== nextTurn) displayed.set({ ...previous, turnID: nextTurn, turnStartedAt: started });
        return;
      }
      clearTimer();
      if (previous.turnStartedAt !== started) displayed.set({ ...previous, turnStartedAt: started });
      const remaining = STATUS_DISPLAY_TIME_MS - (Date.now() - shownAt);
      if (remaining <= 0) show(incoming);
      else timer = setTimeout(() => show(incoming), remaining);
    });
  });
  cleanup(() => { clearTimer(); generation++; motion.stop(); });
  return { displayed, paintedLabel, opacity: motion.opacity };
}

export function NativeSessionReplyStatus(props: { presentation: ReturnType<typeof createNativeReplyStatusPresentation>; current: () => boolean }) {
  const status = props.presentation.displayed;
  const now = signal(Date.now());
  const deadline = computed(() => status()?.retry?.next);
  const started = computed(() => status()?.retry ? undefined : status()?.turnStartedAt);
  effect(() => {
    const retryAt = deadline(), startedAt = started();
    if (!props.current() || (startedAt === undefined && retryAt === undefined)) return;
    const initial = Date.now();
    now.set(initial);
    if (retryAt !== undefined && retryAt <= initial) return;
    const timer = setInterval(() => {
      const tick = Date.now();
      now.set(tick);
      if (retryAt !== undefined && retryAt <= tick) clearInterval(timer);
    }, retryAt === undefined ? 1000 : 500);
    return () => clearInterval(timer);
  });
  const elapsed = () => started() === undefined ? '' : formatDuration(Math.max(0, now() - started()!)).replace(/m(?=\d)/u, 'm\u2009');
  const retryLabel = computed(() => {
    const retry = status()?.retry;
    if (!retry) return '';
    const seconds = retry.next === undefined ? 0 : Math.max(0, Math.ceil((retry.next - now()) / 1000));
    return formatAssistantRetryLabel(retry, seconds, language() === 'system' ? locale() : language(), t);
  });
  // With the preceding block's 4pt, the 20pt status and 24pt footer both occupy 38pt.
  return <View class="pt-0.5 pb-3"><View testID="session-reply-status" class="min-h-5 flex-row items-center gap-1.5" accessibilityLiveRegion={status()?.waiting ? 'assertive' : 'polite'}
    accessibilityLabel={retryLabel() || status()?.label} accessible>
    <View class="w-4 items-center justify-center" accessibilityElementsHidden><NativeReplyOrb /></View>
    <View class="min-w-0 shrink flex-row items-center gap-1.5" style={{ opacity: props.presentation.opacity }}>
      <Text class="shrink min-w-0 text-muted-foreground" testID="session-reply-status-label"
        style={{ ...nativeChatTextStyle('meta'), numberOfLines: retryLabel() ? undefined : 1 }}>{retryLabel() || props.presentation.paintedLabel()}</Text>
      <If when={!!elapsed()}><Text testID="session-reply-status-elapsed" class="text-muted-foreground" style={{ ...nativeChatTextStyle('meta'), opacity: .7, fontWeight: '300', fontVariant: ['tabular-nums'], flexShrink: 0 }}>{elapsed()}</Text></If>
    </View>
  </View></View>;
}

export function NativeSessionReplyFooter(props: { followsChanges?: boolean; children?: JSX.Element }) {
  return <View class={`${props.followsChanges ? 'pt-1.5' : 'pt-0.5'} pb-2 justify-center`} style={{ minHeight: props.followsChanges ? 38 : 34 }}>
    {props.children}
  </View>;
}

export function NativeTurnInterruption(props: { row: NativeBodyRow; executionError?: string }) {
  const presentation = computed(() => nativeTurnInterruption(props.row, key => t(key), props.executionError));
  return <If when={!!presentation()}><View class={`min-h-5 flex-row items-center gap-1.5${props.row.head.role === 'assistant' ? ' my-1.5' : ''}`}>
    <Icon name={presentation()!.icon} size={14} />
    <Text class="shrink min-w-0 text-muted-foreground" style={{ ...nativeChatTextStyle('meta'), numberOfLines: 1 }}>{presentation()!.text}</Text>
  </View></If>;
}
