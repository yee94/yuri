import { batch, cleanup, computed, effect, lifecycle, platform, reduceMotion, safeArea, signal, Text, token, untracked, View, type GestureResponderEvent, type JSX, type ViewRef, type ViewStyle } from 'nsh';
import { Button } from 'nsh/base';
import { releaseHeightVelocity, resolveHeightSnap, sampleHeight, type HeightSample } from '../ui/src/components/ui/heightSnapPhysics';
import type { ChatChromeState } from './chat-chrome';
import { androidChatComposerSurface, nativeComposerSurface } from './composer-surface';
import { androidGlass } from './glass-surface';
import { AndroidComposerGlass } from './android-composer-glass';
import { DesktopChromeSlot } from './desktop-chrome-slot';
import { mobileComposerFrostBorderStyle } from './desktop-theme';
import { nativeDensity } from './appearance';
import { resolveContextPanelSessionExecution } from '../ui/src/components/layout/contextPanelSessionExecution';
import { NativeAgentAvatar, NativeModelLogo } from './chat-identity';
import { Icon } from './Icon';
import { t } from './i18n';
import type { Message } from './model';

export function NativeComposerResizeHandle(props: { fullscreen: boolean; top: number; restingTop: number; active: boolean; onDrag: (top: number | null) => void; onSnap: (fullscreen: boolean) => void }) {
  let gesture: { finger: number; x: number; y: number; top: number; restingTop: number; fullscreen: boolean; moved: boolean; samples: HeightSample[] } | undefined;
  const cancel = () => { gesture = undefined; props.onDrag(null); };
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
    if (!gesture.moved && Math.abs(travel) < Math.max(6, Math.abs(gesture.x - event.pageX))) { if (released) cancel(); return; }
    gesture.moved = true;
    const top = Math.max(props.top, Math.min(gesture.restingTop, gesture.top - travel));
    sampleHeight(gesture.samples, -top, event.timestamp);
    if (!released) { props.onDrag(top); return; }
    const fullscreen = resolveHeightSnap([{ id: false, height: -gesture.restingTop }, { id: true, height: -props.top }], gesture.fullscreen, -top, releaseHeightVelocity(gesture.samples, event.timestamp), travel);
    batch(() => { props.onSnap(fullscreen); cancel(); });
  }
  return <View testID="composer-resize-handle" focusable={platform.desktop ? false : undefined} class="absolute top-0 z-10 self-center items-center" style={{ width: 128, height: 20, pointerEvents: props.active ? 'auto' : 'none' }} accessible role="adjustable" accessibilityLabel={t('textarea.resizeHandleAria')} accessibilityState={{ disabled: !props.active }} accessibilityValue={{ min: 0, max: 1, now: props.fullscreen ? 1 : 0 }} accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]} onAccessibilityAction={e => { if (props.active && (e.actionName === 'increment' || e.actionName === 'decrement')) props.onSnap(e.actionName === 'increment'); }} onTouchCancel={cancel} onStartShouldSetResponder={e => props.active && e.touches.length === 1} onResponderGrant={start} onResponderMove={e => move(e, false)} onResponderRelease={e => move(e, true)} onResponderTerminate={cancel}>
    <View class="absolute rounded-full bg-foreground/40" style={{ top: 8, width: 36, height: 4, pointerEvents: 'none' }} />
  </View>;
}

export function NativeReadOnlyPromptBanner(props: {
  messages: readonly Message[];
  modelName: (identity: Pick<Message, 'modelID' | 'providerID'>) => string;
  onHeight: (height: number) => void;
  busy?: boolean;
  offline?: boolean;
  onStop?: () => void;
  onOpenSettings?: () => void;
  accessories?: JSX.Element;
}) {
  const material = computed(() => platform.os === 'android' ? androidChatComposerSurface() : nativeComposerSurface);
  const height = signal(96);
  const execution = computed(() => resolveContextPanelSessionExecution(props.messages.map(info => ({ info }))));
  const agent = () => { const name = execution().agentName; return name ? name.charAt(0).toUpperCase() + name.slice(1) : ''; };
  const model = () => props.modelName({ modelID: execution().modelId, providerID: execution().providerId });
  const scrim = () => { const total = height() + 16, rgb = String(token('background')).slice(0, 7), at = (o: number) => `${Math.min(100, o / total * 100).toFixed(2)}%`; return `linear-gradient(to bottom, ${rgb}00 0%, ${rgb}99 ${at(16)}, ${rgb}e6 ${at(40)}, ${rgb}e6 100%)`; };
  const outer = () => nativeDensity().chat.composerOuter;
  const labelStyle = { fontSize: 13, fontWeight: '500' as const, minWidth: 0, flexShrink: 1, numberOfLines: 1 };
  return <View testID="read-only-prompt-banner" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, pointerEvents: 'box-none' }} onLayout={e => { if (e.bounds.size.height > 0) { height.set(e.bounds.size.height); props.onHeight(e.bounds.size.height); } }}>
    <View testID="read-only-prompt-scrim" accessible={false} accessibilityElementsHidden style={{ position: 'absolute', left: 0, right: 0, top: -16, bottom: 0, pointerEvents: 'none', backgroundImage: scrim() }} />
    <View style={{ ...outer(), paddingBottom: 'calc(env(safe-area-inset-bottom) + 16px)', pointerEvents: 'box-none' }}>
      <If when={!!props.accessories}><View class="flex-col" style={{ pointerEvents: 'box-none' }}>{props.accessories}</View></If>
      <View testID="read-only-prompt-card" style={{ ...material(), paddingHorizontal: 14, paddingTop: 12, paddingBottom: props.offline ? 12 : 10, gap: 8 }}>
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-1 min-w-0 flex-row items-center gap-1.5">
            <Icon name={props.offline ? 'cloud-off' : 'lock'} size={13} color={String(token('muted-foreground'))} />
            <Text class="text-muted-foreground" style={{ fontSize: 13, lineHeight: 18, minWidth: 0, flexShrink: 1, numberOfLines: 1 }}>{t(props.offline ? 'remoteProjects.state.offline' : 'chat.container.readOnlySubagentPromptBanner')}</Text>
          </View>
          <If when={!props.offline && !!props.onOpenSettings}>
            <Button testID="read-only-prompt-open-settings" accessibilityLabel={t('settings.yuri.visual.field.allowPromptingSubagentSessions')} class="shrink-0 items-center justify-center rounded-full" style={{ width: 28, height: 28 }} onPress={() => props.onOpenSettings?.()}>
              <Icon name="settings-3" size={15} color={String(token('muted-foreground'))} />
            </Button>
          </If>
        </View>
        <If when={!props.offline && (!!agent() || !!model() || !!(props.busy && props.onStop))}>
          <View class="flex-row items-center justify-between gap-3" style={{ minHeight: 28 }}>
            <If when={!!agent()} else={<View class="flex-1" />}>
              <View accessible accessibilityLabel={`${t('chat.leaderKey.action.agent')}: ${agent()}`} class="min-w-0 flex-row items-center gap-1.5" style={{ flexShrink: 1 }}>
                <NativeAgentAvatar name={execution().agentName} size={16} />
                <Text class="text-foreground" style={labelStyle}>{agent()}</Text>
              </View>
            </If>
            <View class="min-w-0 flex-row items-center gap-2" style={{ maxWidth: '65%', flexShrink: 1 }}>
              <If when={!!model()}>
                <View accessible accessibilityLabel={`${t('chat.leaderKey.action.model')}: ${model()}`} class="min-w-0 flex-row items-center gap-1.5" style={{ flexShrink: 1 }}>
                  <NativeModelLogo providerID={execution().providerId} modelID={execution().modelId} size={15} />
                  <Text class="text-foreground" style={labelStyle}>{model()}</Text>
                </View>
              </If>
              <If when={!!(props.busy && props.onStop)}>
                <Button testID="read-only-prompt-stop" accessibilityLabel={t('chat.chatInput.actions.stopGeneratingAria')} class="shrink-0 items-center justify-center rounded-full bg-foreground" style={{ width: 28, height: 28 }} onPress={() => props.onStop?.()}>
                  <View class="rounded-sm bg-background" style={{ width: 9, height: 9 }} />
                </Button>
              </If>
            </View>
          </View>
        </If>
      </View>
    </View>
  </View>;
}

/** Keep the accessories' footprint while reading so their fade does not change the List inset. */
export function NativeComposerChrome(props: { state: ChatChromeState; expanded: boolean; bottomPadding: ViewStyle['paddingBottom']; children: JSX.Element; compact: JSX.Element; splitCompact?: boolean; voiceInline?: boolean; accessories?: JSX.Element; onHeight?: (height: number) => void; voiceHeld?: boolean; fullscreenTop?: number; covered?: boolean; active?: boolean }) {
  const height = signal(120), shown = signal(props.expanded), clipped = signal(false), fullscreen = () => props.fullscreenTop !== undefined;
  // The preview pill grows into the editor (and shrinks back) on a native spring; the slot clips to the pill's radius meanwhile.
  let slot: ViewRef | null = null, unclip: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    const next = props.expanded;
    if (next === untracked(shown)) return;
    if (!untracked(reduceMotion) && !untracked(fullscreen) && !(platform.os === 'android' && untracked(androidGlass))) { slot?.animateLayout({ type: 'spring', stiffness: 576, damping: 48, mass: 1 }); clipped.set(true); clearTimeout(unclip); unclip = setTimeout(() => clipped.set(false), 400); }
    shown.set(next);
  });
  cleanup(() => clearTimeout(unclip));
  const editorVisible = () => shown() || fullscreen();
  const compactGlassActive = () => props.active !== false && !editorVisible() && !fullscreen() && !props.covered && !props.voiceHeld && !props.voiceInline && lifecycle() === 'active';
  const material = computed(() => platform.os === 'android' ? androidChatComposerSurface(!compactGlassActive()) : nativeComposerSurface);
  // The mobile layout spring can keep drawing a `display: none` preview as its frame shrinks over the editor.
  // Hide it immediately and keep its frame at the bottom of the slot.
  const previewHidden = (): ViewStyle => platform.os === 'android' || platform.os === 'ios' ? (editorVisible() ? { position: 'absolute', left: 0, right: 0, bottom: 0, opacity: 0, pointerEvents: 'none' } : {}) : { display: editorVisible() ? 'none' : 'flex' };
  const dockOpacity = () => 1 - props.state.dock, dockStyle = () => ({ opacity: dockOpacity(), transitionProperty: 'opacity' as const, transitionDuration: reduceMotion() ? 0 : 180 });
  // Match the list inset. On iOS 26 the dock's own padding separates the glass from the last row.
  const liquidGlass = platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  const scrim = () => {
    const rgb = String(token('background')).slice(0, 7);
    if (liquidGlass) return `linear-gradient(to bottom, ${rgb}00 0%, ${rgb}52 65%, ${rgb}e6 100%)`;
    const total = height() + 16;
    const at = (o: number) => `${Math.min(100, o / total * 100).toFixed(2)}%`;
    return `linear-gradient(to bottom, ${rgb}00 0%, ${rgb}99 ${at(16)}, ${rgb}e6 ${at(40)}, ${rgb}e6 100%)`;
  };
  const outer = () => {
    const spacing = nativeDensity().chat.composerOuter;
    return liquidGlass && !fullscreen() ? { ...spacing, paddingTop: 6 } : spacing;
  };
  return <View testID="chat-composer-chrome" class={fullscreen() ? 'bg-background' : undefined} accessibilityElementsHidden={props.covered} style={{ position: 'absolute', left: 0, right: 0, bottom: 0, top: props.fullscreenTop, zIndex: fullscreen() ? 1 : undefined, opacity: props.covered ? 0 : undefined, pointerEvents: props.covered ? 'none' : fullscreen() ? 'auto' : 'box-none' }} onLayout={({ bounds }) => { if (!fullscreen() && bounds.size.height > 0) { height.set(bounds.size.height); props.onHeight?.(bounds.size.height); } }}>
    <View testID="composer-scrim" accessible={false} accessibilityElementsHidden style={{ ...dockStyle(), display: fullscreen() ? 'none' : 'flex', position: 'absolute', left: 0, right: 0, top: liquidGlass ? 0 : -16, bottom: 0, pointerEvents: 'none', backgroundImage: platform.os === 'android' && androidGlass() ? undefined : scrim() }} />
    <View class={fullscreen() ? 'flex-1 min-h-0' : undefined} style={{ ...outer(), ...(fullscreen() ? { paddingLeft: outer().paddingHorizontal + safeArea().left, paddingRight: outer().paddingHorizontal + safeArea().right } : {}), paddingBottom: props.bottomPadding, pointerEvents: 'box-none' }}>
      <View testID="chat-composer-accessories" class="flex-col" accessibilityElementsHidden={fullscreen() || dockOpacity() < 1} style={{ ...dockStyle(), display: fullscreen() ? 'none' : 'flex', pointerEvents: dockOpacity() < 1 ? 'none' : 'box-none' }}>{props.accessories}</View>
      <View ref={n => { slot = n; }} class={fullscreen() ? 'flex-1 min-h-0' : undefined} style={{ position: 'relative', pointerEvents: 'box-none', opacity: props.voiceHeld ? .02 : undefined, ...(clipped() ? { overflow: 'hidden' as const, borderRadius: nativeComposerSurface.borderRadius } : {}) }}>
        {/* The compact pill owns its Android material. Keeping a second interactive
            lens over that pill makes OriginOS/vivo consume the first touch before
            the hold-to-talk responder can receive it. The expanded editor still
            uses this shared lens because its session surface is transparent. */}
        <AndroidComposerGlass visible={props.active !== false && editorVisible() && !fullscreen() && !props.covered && !props.voiceHeld && !props.voiceInline} />
        <View testID="chat-composer-expanded" accessibilityElementsHidden={!editorVisible()} class={!editorVisible() ? 'absolute inset-x-0 bottom-0' : fullscreen() ? 'flex-1 min-h-0' : undefined} style={{ opacity: editorVisible() ? 1 : 0, pointerEvents: editorVisible() ? 'box-none' : 'none' }}>{props.children}</View>
        <View
          testID="chat-composer-compact"
          class={props.splitCompact ? undefined : 'flex-row items-center gap-1 px-2'}
          accessibilityElementsHidden={editorVisible()}
          style={{
            ...(props.splitCompact ? {} : {
              ...material(),
              ...nativeDensity().chat.compact,
              ...(platform.os === 'android' ? { gap: 8, paddingHorizontal: 10 } : {}),
              ...mobileComposerFrostBorderStyle(Number(nativeComposerSurface.borderRadius ?? 24)),
            }),
            ...previewHidden(),
          }}
        >
          {props.compact}
        </View>
        <DesktopChromeSlot
          slot="composer.frame"
          active={() => !editorVisible() && !props.voiceInline && !props.covered}
          lazy
          scale={0.72}
          containerStyle={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            zIndex: 2,
            opacity: !editorVisible() && !props.voiceInline ? 1 : 0,
            // Composer chrome is decorative on mobile. A theme may add an onPress
            // layer for desktop feedback, but it must never take the input's touch
            // responder or block hold-to-talk on iOS and Android.
            pointerEvents: platform.os === 'ios' || platform.os === 'android'
              ? 'none'
              : !editorVisible() && !props.voiceInline ? 'box-none' : 'none',
          }}
        />
      </View>
    </View>
  </View>;
}
