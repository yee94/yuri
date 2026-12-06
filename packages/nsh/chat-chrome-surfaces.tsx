import { batch, cleanup, computed, effect, platform, reduceMotion, safeArea, signal, Text, token, untracked, View, type GestureResponderEvent, type JSX, type ViewRef, type ViewStyle } from 'nsh';
import { releaseHeightVelocity, resolveHeightSnap, sampleHeight, type HeightSample } from '../ui/src/components/ui/heightSnapPhysics';
import type { ChatChromeState } from './chat-chrome';
import { androidChatComposerSurface, nativeComposerSurface } from './composer-surface';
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
  return <View testID="composer-resize-handle" focusable={platform.desktop ? false : undefined} class="absolute top-0 z-10 self-center items-center"
    style={{ width: 128, height: 20, pointerEvents: props.active ? 'auto' : 'none' }}
    accessible role="adjustable" accessibilityLabel={t('textarea.resizeHandleAria')}
    accessibilityState={{ disabled: !props.active }}
    accessibilityValue={{ min: 0, max: 1, now: props.fullscreen ? 1 : 0 }}
    accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
    onAccessibilityAction={event => { if (props.active && (event.actionName === 'increment' || event.actionName === 'decrement')) props.onSnap(event.actionName === 'increment'); }}
    onTouchCancel={cancel}
    onStartShouldSetResponder={event => props.active && event.touches.length === 1}
    onResponderGrant={start} onResponderMove={event => move(event, false)} onResponderRelease={event => move(event, true)}
    onResponderTerminate={cancel}>
    <View class="absolute rounded-full bg-foreground/40" style={{ top: 8, width: 36, height: 4, pointerEvents: 'none' }} />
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
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : '';
  };
  const model = () => props.modelName({ modelID: execution().modelId, providerID: execution().providerId });
  const labelStyle = { fontSize: 13, minWidth: 0, flexShrink: 1, numberOfLines: 1 };
  return <View testID="read-only-prompt-banner" class="bg-background"
    style={{ position: 'absolute', left: 0, right: 0, bottom: 0, paddingBottom: 'env(safe-area-inset-bottom)', pointerEvents: 'box-none' }}
    onLayout={event => { const height = event.bounds.size.height; if (height > 0) props.onHeight(height); }}>
    <View accessible={false} accessibilityElementsHidden style={{ position: 'absolute', left: 0, right: 0, top: -44, height: 44, pointerEvents: 'none', backgroundImage: `linear-gradient(to bottom, transparent, ${token('background')})` }} />
    <View class="border-t border-border/70 p-3">
      <View class="rounded-2xl border border-border/70 bg-card px-3 py-2.5">
        <Text class="text-muted-foreground" style={{ fontSize: 13, lineHeight: 16 }}>{t('chat.container.readOnlySubagentPromptBanner')}</Text>
        <If when={!!agent() || !!model()}>
          <View class="mt-1.5 flex-row items-center justify-between gap-3 border-t border-border/70 pt-1.5">
            <If when={!!agent()}><View accessible accessibilityLabel={`${t('chat.leaderKey.action.agent')}: ${agent()}`} class="flex-1 min-w-0 flex-row items-center gap-1.5">
              <NativeAgentAvatar name={execution().agentName} size={14} />
              <Text class="text-foreground" style={labelStyle}>{agent()}</Text>
            </View></If>
            <If when={!!model()}><View accessible accessibilityLabel={`${t('chat.leaderKey.action.model')}: ${model()}`} class="min-w-0 flex-row items-center gap-1.5" style={{ maxWidth: '55%' }}>
              <NativeModelLogo providerID={execution().providerId} modelID={execution().modelId} size={14} />
              <Text class="text-foreground" style={labelStyle}>{model()}</Text>
            </View></If>
          </View>
        </If>
      </View>
    </View>
  </View>;
}

/** Keep the accessories' footprint while reading so their fade does not change the List inset. */
export function NativeComposerChrome(props: { state: ChatChromeState; expanded: boolean; bottomPadding: ViewStyle['paddingBottom']; children: JSX.Element; compact: JSX.Element; accessories?: JSX.Element; onHeight?: (height: number) => void; voiceHeld?: boolean; fullscreenTop?: number; covered?: boolean }) {
  const material = computed(() => platform.os === 'android' ? androidChatComposerSurface() : nativeComposerSurface);
  const height = signal(120);
  const fullscreen = () => props.fullscreenTop !== undefined;
  // The preview pill grows into the editor (and shrinks back) on a native spring; the slot clips to the pill's radius meanwhile.
  const shown = signal(props.expanded);
  const clipped = signal(false);
  let slot: ViewRef | null = null, unclip: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    const next = props.expanded;
    if (next === untracked(shown)) return;
    if (!untracked(reduceMotion) && !untracked(fullscreen)) {
      slot?.animateLayout({ type: 'spring', stiffness: 576, damping: 48, mass: 1 });
      clipped.set(true);
      clearTimeout(unclip);
      unclip = setTimeout(() => clipped.set(false), 400);
    }
    shown.set(next);
  });
  cleanup(() => clearTimeout(unclip));
  const editorVisible = () => shown() || fullscreen();
  // Android animates a `display: none` view's frame down to an empty one at the origin, so the preview would
  // squash over the editor while the pill grows. There it hides like the editor: kept laid out at the bottom, transparent.
  const previewHidden = (): ViewStyle => platform.os === 'android'
    ? (editorVisible() ? { position: 'absolute', left: 0, right: 0, bottom: 0, opacity: 0, pointerEvents: 'none' } : {})
    : { display: editorVisible() ? 'none' : 'flex' };
  const dockOpacity = () => 1 - props.state.dock;
  const dockStyle = () => ({ opacity: dockOpacity(), transitionProperty: 'opacity' as const, transitionDuration: reduceMotion() ? 0 : 180 });
  // The 16pt overhang matches the List's inset above the dock, so the latest message stays unwashed at rest.
  const scrim = () => {
    const total = height() + 16, rgb = String(token('background')).slice(0, 7);
    const at = (offset: number) => `${Math.min(100, offset / total * 100).toFixed(2)}%`;
    return `linear-gradient(to bottom, ${rgb}00 0%, ${rgb}99 ${at(16)}, ${rgb}e6 ${at(40)}, ${rgb}e6 100%)`;
  };
  return <View testID="chat-composer-chrome" class={fullscreen() ? 'bg-background' : undefined}
    accessibilityElementsHidden={props.covered}
    style={{ position: 'absolute', left: 0, right: 0, bottom: 0, top: props.fullscreenTop, zIndex: fullscreen() ? 1 : undefined, opacity: props.covered ? 0 : undefined, pointerEvents: props.covered ? 'none' : fullscreen() ? 'auto' : 'box-none' }}
    onLayout={({ bounds }) => { if (!fullscreen() && bounds.size.height > 0) { height.set(bounds.size.height); props.onHeight?.(bounds.size.height); } }}>
    <View testID="composer-scrim" accessible={false} accessibilityElementsHidden style={{ ...dockStyle(), display: fullscreen() ? 'none' : 'flex', position: 'absolute', left: 0, right: 0, top: -16, bottom: 0, pointerEvents: 'none', backgroundImage: scrim() }} />
    <View class={fullscreen() ? 'flex-1 min-h-0' : undefined} style={{
      ...nativeDensity().chat.composerOuter,
      ...(fullscreen() ? {
        paddingLeft: nativeDensity().chat.composerOuter.paddingHorizontal + safeArea().left,
        paddingRight: nativeDensity().chat.composerOuter.paddingHorizontal + safeArea().right,
      } : {}),
      paddingBottom: props.bottomPadding,
      pointerEvents: 'box-none',
    }}>
      <View testID="chat-composer-accessories" class="flex-col" accessibilityElementsHidden={fullscreen() || dockOpacity() < 1}
        style={{ ...dockStyle(), display: fullscreen() ? 'none' : 'flex', pointerEvents: dockOpacity() < 1 ? 'none' : 'box-none' }}>
        {props.accessories}
      </View>
      <View ref={node => { slot = node; }} class={fullscreen() ? 'flex-1 min-h-0' : undefined} style={{ pointerEvents: 'box-none', opacity: props.voiceHeld ? .02 : undefined, ...(clipped() ? { overflow: 'hidden' as const, borderRadius: nativeComposerSurface.borderRadius } : {}) }}>
        <View testID="chat-composer-expanded" accessibilityElementsHidden={!editorVisible()}
          class={!editorVisible() ? 'absolute inset-x-0 bottom-0' : fullscreen() ? 'flex-1 min-h-0' : undefined}
          style={{ opacity: editorVisible() ? 1 : 0, pointerEvents: editorVisible() ? 'box-none' : 'none' }}>
          {props.children}
        </View>
        <View testID="chat-composer-compact" class="flex-row items-center gap-1 px-2" accessibilityElementsHidden={editorVisible()}
          style={{ ...material(), ...nativeDensity().chat.compact, ...(platform.os === 'android' ? { gap: 8, paddingHorizontal: 10 } : {}), ...previewHidden() }}>
          {props.compact}
        </View>
      </View>
    </View>
  </View>;
}
