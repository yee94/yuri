import { batch, cleanup, computed, platform, signal, Text, token, View, type GestureResponderEvent, type JSX } from 'nsh';
import { releaseHeightVelocity, resolveHeightSnap, sampleHeight, type HeightSample } from '../ui/src/components/ui/heightSnapPhysics';
import type { ChatChromeState } from './chat-chrome';
import { androidChatComposerSurface, composerResizeHandleHeight, nativeComposerSurface } from './composer-surface';
import { nativeDensity } from './appearance';
import { resolveContextPanelSessionExecution } from '../ui/src/components/layout/contextPanelSessionExecution';
import { NativeAgentAvatar, NativeModelLogo } from './chat-identity';
import { t } from './i18n';
import type { Message } from './model';

export function NativeComposerResizeHandle(props: {
  fullscreen: boolean;
  top: number;
  restingTop: number;
  active: boolean;
  onDrag: (top: number | null) => void;
  onSnap: (fullscreen: boolean) => void;
}) {
  let gesture: { finger: number; x: number; y: number; top: number; restingTop: number; fullscreen: boolean; moved: boolean; samples: HeightSample[] } | undefined;
  function cancel() {
    gesture = undefined;
    props.onDrag(null);
  }
  cleanup(cancel);
  function start(event: GestureResponderEvent) {
    const top = props.fullscreen ? props.top : props.restingTop;
    gesture = { finger: event.identifier, x: event.pageX, y: event.pageY, top, restingTop: props.restingTop, fullscreen: props.fullscreen, moved: false, samples: [{ height: -top, time: event.timestamp }] };
    return true;
  }
  function move(event: GestureResponderEvent, released: boolean) {
    if (!gesture || gesture.finger !== event.identifier) return;
    if (!props.active || event.touches.length > 1) { cancel(); return; }
    const travel = gesture.y - event.pageY;
    if (!gesture.moved && Math.abs(travel) < Math.max(6, Math.abs(gesture.x - event.pageX))) {
      if (released) cancel();
      return;
    }
    gesture.moved = true;
    const top = Math.max(props.top, Math.min(gesture.restingTop, gesture.top - travel));
    sampleHeight(gesture.samples, -top, event.timestamp);
    if (!released) { props.onDrag(top); return; }
    const velocity = releaseHeightVelocity(gesture.samples, event.timestamp);
    const fullscreen = resolveHeightSnap([
      { id: false, height: -gesture.restingTop }, { id: true, height: -props.top },
    ], gesture.fullscreen, -top, velocity, travel);
    batch(() => { props.onSnap(fullscreen); cancel(); });
  }
  return <View testID="composer-resize-handle" focusable={platform.desktop ? false : undefined} class="absolute top-0 z-10 w-20 ios:w-32 self-center items-center justify-center"
    style={{ height: composerResizeHandleHeight(), pointerEvents: props.active ? 'auto' : 'none' }}
    accessible role="adjustable" accessibilityLabel={t('textarea.resizeHandleAria')}
    accessibilityState={{ disabled: !props.active }}
    accessibilityValue={{ min: 0, max: 1, now: props.fullscreen ? 1 : 0 }}
    accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
    onAccessibilityAction={event => { if (props.active && (event.actionName === 'increment' || event.actionName === 'decrement')) props.onSnap(event.actionName === 'increment'); }}
    onTouchCancel={cancel}
    onStartShouldSetResponder={event => props.active && event.touches.length === 1}
    onResponderGrant={start} onResponderMove={event => move(event, false)} onResponderRelease={event => move(event, true)}
    onResponderTerminate={cancel}>
    <View class="w-10 h-1 rounded-full bg-foreground/50 dark:bg-foreground/40" style={{ pointerEvents: 'none', transform: [{ translateY: -2 }] }} />
  </View>;
}

export function NativeReadOnlyPromptBanner(props: {
  messages: readonly Message[];
  modelName: (identity: Pick<Message, 'modelID' | 'providerID'>) => string;
  onHeight: (height: number) => void;
}) {
  const execution = computed(() => resolveContextPanelSessionExecution(props.messages.map(info => ({ info }))));
  const agent = () => {
    const name = execution().agentName;
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : t('common.unavailable');
  };
  const model = () => props.modelName({ modelID: execution().modelId, providerID: execution().providerId }) || t('common.unavailable');
  const labelStyle = { fontSize: 13, minWidth: 0, flexShrink: 1, numberOfLines: 1 };
  return <View testID="read-only-prompt-banner" class="bg-background"
    style={{ position: 'absolute', left: 0, right: 0, bottom: 0, paddingBottom: 'env(safe-area-inset-bottom)', pointerEvents: 'box-none' }}
    onLayout={event => { const height = event.bounds.size.height; if (height > 0) props.onHeight(height); }}>
    <View accessible={false} accessibilityElementsHidden style={{ position: 'absolute', left: 0, right: 0, top: -44, height: 44, pointerEvents: 'none', backgroundImage: `linear-gradient(to bottom, transparent, ${token('background')})` }} />
    <View class="border-t border-border/70 p-3">
      <View class="rounded-2xl border border-border/70 bg-card px-3 py-2.5">
        <Text class="text-muted-foreground" style={{ fontSize: 13, lineHeight: 16 }}>{t('chat.container.readOnlySubagentPromptBanner')}</Text>
        <View class="mt-1.5 flex-row items-center justify-between gap-3 border-t border-border/70 pt-1.5">
          <View accessible accessibilityLabel={`${t('chat.leaderKey.action.agent')}: ${agent()}`} class="flex-1 min-w-0 flex-row items-center gap-1.5">
            <NativeAgentAvatar name={execution().agentName} size={14} />
            <Text class="text-foreground" style={labelStyle}>{agent()}</Text>
          </View>
          <View accessible accessibilityLabel={`${t('chat.leaderKey.action.model')}: ${model()}`} class="min-w-0 flex-row items-center gap-1.5" style={{ maxWidth: '55%' }}>
            <NativeModelLogo providerID={execution().providerId} modelID={execution().modelId} size={14} />
            <Text class="text-foreground" style={labelStyle}>{model()}</Text>
          </View>
        </View>
      </View>
    </View>
  </View>;
}

/** Keep the expanded footprint: chrome motion must not resize the inverted List. */
export function NativeComposerChrome(props: { state: ChatChromeState; bottom: number; children: JSX.Element; compact: JSX.Element; onHeight?: (height: number) => void; voiceHeld?: boolean; fullscreenTop?: number; covered?: boolean }) {
  const material = computed(() => platform.os === 'android' ? androidChatComposerSurface() : nativeComposerSurface);
  const height = signal(120);
  const fullscreen = () => props.fullscreenTop !== undefined;
  const expanded = () => Math.min(1, props.state.swap.progress * 2);
  const compact = () => Math.max(0, props.state.swap.progress * 2 - 1);
  const duration = () => props.state.swap.phase === 'snapping' ? 240 : 0;
  // The 16pt overhang matches the List's inset above the dock, so the latest message stays unwashed at rest.
  const scrim = () => {
    const total = height() + 16, rgb = String(token('background')).slice(0, 7);
    const at = (offset: number) => `${Math.min(100, offset / total * 100).toFixed(2)}%`;
    return `linear-gradient(to bottom, ${rgb}00 0%, ${rgb}99 ${at(16)}, ${rgb}e6 ${at(40)}, ${rgb}e6 100%)`;
  };
  return <View testID="chat-composer-chrome" class={fullscreen() ? 'bg-background' : undefined} style={{ position: 'absolute', left: 0, right: 0, bottom: 0, top: props.fullscreenTop, zIndex: fullscreen() ? 1 : undefined, pointerEvents: fullscreen() ? 'auto' : 'box-none' }}>
    <View testID="chat-composer-expanded" accessibilityElementsHidden={props.covered || props.state.swap.progress >= .5}
      onLayout={event => { if (!fullscreen() && event.bounds.size.height > 0) { height.set(event.bounds.size.height); props.onHeight?.(event.bounds.size.height); } }}
      style={{ flex: fullscreen() ? 1 : undefined, opacity: props.covered ? 0 : (1 - expanded()) * (props.voiceHeld ? .02 : 1), transform: [{ translateY: expanded() * height() * 1.1 }], pointerEvents: props.covered || props.state.swap.progress >= .5 ? 'none' : 'box-none', transitionProperty: 'all', transitionDuration: duration() }}>
      <View testID="composer-scrim" accessible={false} accessibilityElementsHidden style={{ display: fullscreen() ? 'none' : 'flex', position: 'absolute', left: 0, right: 0, top: -16, bottom: 0, pointerEvents: 'none', backgroundImage: scrim() }} />
      {props.children}
    </View>
    <View testID="chat-composer-compact" accessibilityElementsHidden={props.covered || fullscreen() || props.state.swap.progress < 1}
      class="flex-row items-center gap-1 px-2" style={{ ...material(), ...nativeDensity().chat.compact, ...(platform.os === 'android' ? { gap: 8, paddingHorizontal: 10 } : {}), position: 'absolute', left: '10%', width: '80%', bottom: props.bottom, display: fullscreen() ? 'none' : 'flex', opacity: props.covered ? 0 : compact() * (props.voiceHeld ? .02 : 1), transform: [{ translateY: (1 - compact()) * 62 }], pointerEvents: !props.covered && props.state.swap.progress >= 1 ? 'auto' : 'none', transitionProperty: 'all', transitionDuration: duration() }}>
      {props.compact}
    </View>
  </View>;
}
