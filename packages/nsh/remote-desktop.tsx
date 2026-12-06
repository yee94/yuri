import { batch, cleanup, effect, host, Image, keyboardFrame, lifecycle, platform, reduceMotion, safeArea, Scroll, signal, Storage, Text, untracked, View, type GestureResponderEvent, type InputRef, type TouchPoint, type ViewRef, type ViewStyle } from 'nsh';
import { Button, Input } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { native } from './runtime';
import { createDesktopGestures, type DesktopTransform, type DesktopViewport } from '../ui/src/lib/remote-desktop/gestures';
import { createRemoteDesktopFrameBuffer, createRemoteDesktopSession, remoteDesktopMessageKey, type RemoteDesktopFrameSlot, type RemoteDesktopState } from './remote-desktop-core';
import {
  decodeRemoteDesktopBarPlace, encodeRemoteDesktopBarPlace, nextRemoteDesktopOrientation, remoteDesktopBarCenter,
  remoteDesktopBarNearest, remoteDesktopBarVertical, remoteDesktopLocalPoint, remoteDesktopPageSize,
  remoteDesktopSafeArea, remoteDesktopUsesNativeOrientation, type RemoteDesktopBarPlace,
  type RemoteDesktopOrientation, type RemoteDesktopPoint,
} from './remote-desktop-geometry';

// The row over the keyboard carries the keys a phone keyboard lacks; Backspace and Return come from the keyboard itself.
const accessoryKeys = [
  { key: 'Escape', label: 'esc' }, { key: 'Tab', label: 'tab' },
  { key: 'ArrowLeft', label: '←' }, { key: 'ArrowDown', label: '↓' }, { key: 'ArrowUp', label: '↑' }, { key: 'ArrowRight', label: '→' },
] as const;
const storageKeys = { mode: 'remote-desktop.mode', folded: 'remote-desktop.bar.folded', upright: 'remote-desktop.bar.upright', wide: 'remote-desktop.bar.wide' } as const;
const white = '#FFFFFF';
const barMargin = 8, barButton = 38, accessoryHeight = 48, textChunk = 1024;
const barSurface: ViewStyle = platform.os === 'android'
  ? { backgroundColor: '#1C1C1E', borderWidth: 0.5, borderColor: 'rgba(255,255,255,0.14)' }
  : { glassEffect: 'regular', backdropFilter: 'blur(20px)' };

function remember(key: string, value: string) {
  // A lost UI preference only resets the bar/mode next time; it never affects the session.
  void Storage.setItem(key, value).catch(() => undefined);
}

/** Mount in a full-screen native route, above the retained source tab/chat. No WebView. */
export function NativeRemoteDesktopPage(props: {
  scopeKey: string;
  active?: boolean;
  onOrientationChange?: (orientation: RemoteDesktopOrientation | undefined) => void;
  onClose: () => void;
}) {
  const nativeOrientation = remoteDesktopUsesNativeOrientation(platform.os, host.params, Boolean(props.onOrientationChange));
  const lockedOrientation = signal<RemoteDesktopOrientation | undefined>(undefined);
  const state = signal<RemoteDesktopState>({ phase: 'connecting' });
  const frameBuffer = createRemoteDesktopFrameBuffer();
  const slotSources = [signal<string | undefined>(undefined), signal<string | undefined>(undefined)] as const;
  const visibleSlot = signal<RemoteDesktopFrameSlot | undefined>(undefined);
  const activeSlot = signal<RemoteDesktopFrameSlot | undefined>(undefined);
  const syncFrameBuffer = () => {
    const current = frameBuffer.state;
    slotSources[0].set(current.slots[0]?.source);
    slotSources[1].set(current.slots[1]?.source);
    visibleSlot.set(current.visible);
    activeSlot.set(current.visible ?? current.loading);
  };
  const mode = signal<'drag' | 'cursor'>('drag'), keyboard = signal(false), draft = signal('');
  const rotation = signal(0), size = signal({ width: 1, height: 1 }), region = signal({ width: 1, height: 1 });
  const transform = signal<DesktopTransform>({ scale: 1, x: 0, y: 0 });
  const settling = signal(false);
  const measurementFailed = signal(false);
  const folded = signal(false), places = signal<{ upright?: RemoteDesktopBarPlace; wide?: RemoteDesktopBarPlace }>({});
  const barSize = signal({ width: 44, height: 44 }), dragged = signal<RemoteDesktopPoint | null>(null);
  let root: ViewRef | null = null, input: InputRef | null = null, measured = false, pageOrigin = { x: 0, y: 0 }, measurement = 0;
  let initialPortrait: boolean | undefined, disposed = false, zoomed = false, composing = false, lastPhase: RemoteDesktopState['phase'] = 'connecting';
  let barDrag: { start: RemoteDesktopPoint; touch: RemoteDesktopPoint; last: RemoteDesktopPoint; previous: RemoteDesktopPoint; at: number; previousAt: number } | undefined;
  let viewport: DesktopViewport = { width: 1, height: 1, remoteWidth: 1920, remoteHeight: 1080 };
  const pointers = new Set<number>();
  const session = createRemoteDesktopSession({
    scopeKey: props.scopeKey,
    call: native,
    subscribe: listener => host.on('remoteDesktop.event', listener),
    changed: value => {
      if (value.phase !== lastPhase && value.phase !== 'live') { pointers.clear(); gestures.cancel(); }
      if (value.phase !== 'live' && value.phase !== lastPhase) keyboard.set(false);
      lastPhase = value.phase;
      if (value.frame) {
        const sameAspect = Math.abs(viewport.remoteWidth / viewport.remoteHeight - value.frame.width / value.frame.height) < .01;
        viewport = { ...viewport, remoteWidth: value.frame.width, remoteHeight: value.frame.height };
        if (!sameAspect && !pointers.size) gestures.reset();
      }
      batch(() => {
        frameBuffer.push(value.frame);
        syncFrameBuffer();
        state.set(value);
      });
    },
  });
  const gestures = createDesktopGestures({
    viewport: () => viewport,
    mode,
    send: value => { void session.send(value); },
    apply: (value, settle = false) => {
      settling.set(settle);
      transform.set(value);
      const next = value.scale > (zoomed ? 1.01 : 1.05);
      if (next !== zoomed) { zoomed = next; session.setZoomed(next); }
    },
  });
  void Promise.all(Object.values(storageKeys).map(key => Storage.getItem(key).catch(() => null))).then(([savedMode, savedFolded, upright, wide]) => {
    if (disposed) return;
    if ((savedMode === 'drag' || savedMode === 'cursor') && !pointers.size) mode.set(savedMode);
    folded.set(savedFolded === '1');
    places.set({ upright: decodeRemoteDesktopBarPlace(upright, false), wide: decodeRemoteDesktopBarPlace(wide, true) });
  });
  effect(() => {
    const active = props.active !== false && lifecycle() === 'active', scope = props.scopeKey;
    untracked(() => {
      session.setActive(active, scope);
      if (!active) { pointers.clear(); gestures.cancel(); keyboard.set(false); }
    });
  });
  effect(() => {
    const open = keyboard();
    untracked(() => {
      if (open) input?.focus();
      else { input?.blur(); composing = false; draft.set(''); }
    });
  });
  cleanup(() => { disposed = true; measurement++; pointers.clear(); gestures.cancel(); props.onOrientationChange?.(undefined); session.dispose(); });

  const live = () => state().phase === 'live' && !measurementFailed();
  const logical = () => remoteDesktopPageSize(size().width, size().height, rotation());
  const inset = () => remoteDesktopSafeArea(safeArea(), rotation());
  // The system keyboard inset is physical-bottom; a rotated page keeps its row at the logical bottom instead.
  const softKeyboard = () => keyboard() && !rotation() && keyboardFrame().height > 0;
  const wide = () => lockedOrientation() ? lockedOrientation() === 'landscape' : logical().width > logical().height + (!rotation() && keyboard() ? keyboardFrame().height : 0);
  const place = () => (wide() ? places().wide : places().upright) ?? decodeRemoteDesktopBarPlace(null, wide());
  const vertical = () => remoteDesktopBarVertical(place());
  const barArea = () => {
    const edge = inset(), bottom = keyboard() ? 0 : edge.bottom;
    return { x: edge.left, y: edge.top, width: Math.max(1, region().width - edge.left - edge.right), height: Math.max(1, region().height - edge.top - bottom) };
  };
  const barCenter = () => dragged() ?? remoteDesktopBarCenter(place(), barSize(), barArea(), barMargin);
  const viewTransformed = () => transform().scale > 1.01;
  const health = () => live() ? '#34C759' : state().code ? '#FF9F0A' : '#8E8E93';
  const errorCode = () => measurementFailed() ? 'geometry_failed' : state().phase === 'connecting' ? undefined : state().code;
  const point = (touch: TouchPoint) => remoteDesktopLocalPoint({ x: touch.pageX, y: touch.pageY }, { ...pageOrigin, ...size() }, rotation());

  function measurePage() {
    const revision = ++measurement; measured = false; measurementFailed.set(false);
    void root?.measure().then(value => {
      if (disposed || revision !== measurement) return;
      if (!value) { measurementFailed.set(true); return; }
      pageOrigin = value.pagePosition; measured = true;
    }).catch(() => { if (!disposed && revision === measurement) measurementFailed.set(true); });
  }
  function touchStart(event: GestureResponderEvent) {
    if (!live() || !measured) return;
    for (const touch of event.changedTouches) { pointers.add(touch.identifier); gestures.down(touch.identifier, point(touch)); }
  }
  function touchMove(event: GestureResponderEvent) {
    if (!live() || !measured) return;
    // NSH coalesces move events per engine turn. Update both fingers before one pinch calculation.
    gestures.moveMany(new Map(event.touches.filter(touch => pointers.has(touch.identifier)).map(touch => [touch.identifier, point(touch)])));
  }
  function touchEnd(event: GestureResponderEvent, cancelled = false) {
    for (const touch of event.changedTouches) { gestures.up(touch.identifier, point(touch), cancelled); pointers.delete(touch.identifier); }
  }
  function toggleMode() {
    pointers.clear(); gestures.cancel();
    const next = mode() === 'drag' ? 'cursor' : 'drag';
    mode.set(next); remember(storageKeys.mode, next);
  }
  function setFolded(value: boolean) { folded.set(value); remember(storageKeys.folded, value ? '1' : '0'); }
  function fit() { pointers.clear(); gestures.reset(); }
  function rotate() {
    const next = nativeOrientation
      ? nextRemoteDesktopOrientation(lockedOrientation(), size(), keyboard() ? keyboardFrame().height : 0)
      : undefined;
    pointers.clear(); gestures.reset(); keyboard.set(false); dragged.set(null); barDrag = undefined;
    if (next) {
      lockedOrientation.set(next);
      props.onOrientationChange?.(next);
      return;
    }
    rotation.set(rotation() ? 0 : initialPortrait === false ? -90 : 90);
  }
  function close() { pointers.clear(); gestures.cancel(); keyboard.set(false); props.onOrientationChange?.(undefined); session.dispose(); props.onClose(); }

  function barGrant(event: GestureResponderEvent) {
    if (!measured) return false;
    const touch = point(event), start = barCenter(), now = performance.now();
    barDrag = { start, touch, last: touch, previous: touch, at: now, previousAt: now };
    return true;
  }
  function barMove(event: GestureResponderEvent) {
    if (!barDrag) return;
    const touch = point(event), now = performance.now();
    barDrag = { ...barDrag, previous: barDrag.last, previousAt: barDrag.at, last: touch, at: now };
    dragged.set({ x: barDrag.start.x + touch.x - barDrag.touch.x, y: barDrag.start.y + touch.y - barDrag.touch.y });
  }
  function barRelease() {
    const current = barDrag, at = dragged();
    barDrag = undefined;
    if (!current || !at) { dragged.set(null); return; }
    // A flick carries the bar on the way it was going before it settles on the nearest edge.
    const elapsed = Math.max(1, current.at - current.previousAt), carry = 150 / elapsed;
    const end = { x: at.x + (current.last.x - current.previous.x) * carry, y: at.y + (current.last.y - current.previous.y) * carry };
    const next = remoteDesktopBarNearest(end, barArea());
    places.set(wide() ? { ...places(), wide: next } : { ...places(), upright: next });
    remember(wide() ? storageKeys.wide : storageKeys.upright, encodeRemoteDesktopBarPlace(next));
    dragged.set(null);
  }

  function sendText(value: string) {
    for (let index = 0; index < value.length; index += textChunk) void session.send({ type: 'text', text: value.slice(index, index + textChunk) });
  }
  // Committed text leaves at once and the hidden field empties; text still being composed stays until it is chosen.
  function flushDraft() {
    if (composing) return;
    const value = draft();
    if (!value) return;
    draft.set('');
    sendText(value);
  }
  function slotLoaded(slot: RemoteDesktopFrameSlot) {
    const loaded = frameBuffer.loaded(slot);
    if (!loaded) return;
    batch(syncFrameBuffer);
    void session.decoded(loaded);
  }
  function slotFailed(slot: RemoteDesktopFrameSlot) {
    const failed = frameBuffer.failed(slot);
    if (!failed) return;
    batch(syncFrameBuffer);
    session.decodeFailed(failed);
  }

  const barButtonStyle = { width: barButton, height: barButton };
  return <View testID="remote-desktop-page" class="flex-1 overflow-hidden" style={{ backgroundColor: '#000000' }} ref={value => { root = value; }}
    onLayout={event => {
      const bounds = event.bounds.size;
      if (bounds.width <= 0 || bounds.height <= 0) return;
      size.set({ width: bounds.width, height: bounds.height });
      initialPortrait ??= bounds.height >= bounds.width;
      measurePage();
    }}>
    <View class="absolute top-0 left-0 overflow-hidden"
      style={{ backgroundColor: '#000000', width: logical().width, height: logical().height, transformOrigin: 'top left', transform: rotation() === 90 ? [{ translateX: size().width }, { rotate: '90deg' }] : rotation() === -90 ? [{ translateY: size().height }, { rotate: '-90deg' }] : [] }}>
      <View class="flex-1" style={{ paddingBottom: softKeyboard() ? `calc(env(keyboard-inset-height) + ${accessoryHeight}px)` : keyboard() ? accessoryHeight + inset().bottom : 0 }}>
        <View testID="remote-desktop-region" class="flex-1 overflow-hidden" onLayout={event => {
          const { width, height } = event.bounds.size;
          if (width <= 0 || height <= 0) return;
          const changed = Math.abs(width - viewport.width) >= 1 || Math.abs(height - viewport.height) >= 1;
          viewport = { ...viewport, width, height }; region.set({ width, height });
          if (changed && !pointers.size) gestures.refit();
        }}>
          <View testID="remote-desktop-screen" class="absolute inset-0 overflow-hidden" accessibilityLabel={t('remoteDesktop.screen')} accessibilityHint={t('remoteDesktop.hint')} style={{ pointerEvents: 'box-only' }}
            onStartShouldSetResponder={() => live()} onResponderGrant={() => true} onResponderTerminationRequest={() => false}
            onTouchStart={touchStart} onTouchMove={touchMove} onTouchEnd={event => touchEnd(event)} onTouchCancel={event => touchEnd(event, true)}
            onResponderTerminate={() => { pointers.clear(); gestures.cancel(); }}>
            <View style={{ pointerEvents: 'none', position: 'absolute', width: region().width, height: region().height, transformOrigin: 'top left', transitionProperty: 'transform', transitionDuration: settling() && !reduceMotion() ? 180 : 0, transitionTimingFunction: 'ease-out', transform: [{ translateX: transform().x }, { translateY: transform().y }, { scale: transform().scale }] }}>
              <Image testID={activeSlot() === 0 ? 'remote-desktop-frame' : undefined} src={slotSources[0]()} fadeDuration={0}
                accessible={activeSlot() === 0} accessibilityLabel={activeSlot() === 0 ? t('remoteDesktop.screen') : undefined}
                style={{ position: 'absolute', left: 0, top: 0, width: region().width, height: region().height, objectFit: 'contain', opacity: visibleSlot() === 0 ? 1 : 0 }}
                onLoad={() => slotLoaded(0)} onError={() => slotFailed(0)} />
              <Image testID={activeSlot() === 1 ? 'remote-desktop-frame' : undefined} src={slotSources[1]()} fadeDuration={0}
                accessible={activeSlot() === 1} accessibilityLabel={activeSlot() === 1 ? t('remoteDesktop.screen') : undefined}
                style={{ position: 'absolute', left: 0, top: 0, width: region().width, height: region().height, objectFit: 'contain', opacity: visibleSlot() === 1 ? 1 : 0 }}
                onLoad={() => slotLoaded(1)} onError={() => slotFailed(1)} />
            </View>
          </View>
          <If when={!live()}><View testID="remote-desktop-status" class="absolute inset-0 p-6 gap-3 items-center justify-center" style={{ backgroundColor: '#000000', pointerEvents: 'box-none' }}>
            <If when={errorCode()} else={
              <View role="progressbar" accessibilityLabel={t('remoteDesktop.connecting')} class={props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="loader-4" size={22} color={white} /></View>
            }>
              <Text class="text-base font-semibold text-center" style={{ color: white, maxWidth: 420 }}>{t(remoteDesktopMessageKey(errorCode()))}</Text>
              <If when={measurementFailed() || !['unsupported', 'runtime_changed'].includes(state().code ?? '')}>
                <Button testID="remote-desktop-retry" class="rounded-full items-center justify-center px-5" style={{ minHeight: 40, marginTop: 4, backgroundColor: white }}
                  onPress={() => { measurePage(); if (state().phase !== 'live') session.retry(); }}>
                  <Text class="font-semibold" style={{ color: '#000000' }}>{t('remoteDesktop.retry')}</Text>
                </Button>
              </If>
            </If>
          </View></If>
          <View testID={live() ? 'remote-desktop-controls-live' : 'remote-desktop-controls-pending'} class="absolute"
            style={{
              left: 0, top: 0, transform: [{ translateX: barCenter().x - barSize().width / 2 }, { translateY: barCenter().y - barSize().height / 2 }],
              transitionProperty: 'transform', transitionDuration: dragged() || reduceMotion() ? 0 : 350, transitionTimingFunction: 'ease-out',
            }}
            onLayout={event => { const { width, height } = event.bounds.size; if (width > 0 && height > 0) barSize.set({ width, height }); }}
            onMoveShouldSetResponderCapture={(_event, gesture) => Math.hypot(gesture.dx, gesture.dy) > 12}
            onResponderGrant={barGrant} onResponderMove={barMove} onResponderRelease={barRelease}
            onResponderTerminate={() => { barDrag = undefined; dragged.set(null); }} onResponderTerminationRequest={() => false}>
            <If when={!folded()} else={
              <Button testID="remote-desktop-unfold" class="rounded-full items-center justify-center" style={{ width: 44, height: 44, ...barSurface }}
                accessibilityLabel={t('remoteDesktop.showControls')} onPress={() => setFolded(false)}>
                <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: health() }} />
              </Button>
            }>
              <View testID="remote-desktop-bar" class={vertical() ? 'items-center rounded-full' : 'flex-row items-center rounded-full'} style={{ padding: 3, gap: 2, ...barSurface }}>
                <Button testID="remote-desktop-fold" class="rounded-full items-center justify-center" style={barButtonStyle} accessibilityLabel={t('remoteDesktop.hideControls')} onPress={() => setFolded(true)}>
                  <Icon name="collapse-diagonal" size={18} color={white} />
                </Button>
                <View testID="remote-desktop-health" class="items-center justify-center" style={vertical() ? { paddingVertical: 6 } : { paddingHorizontal: 6 }}
                  accessibilityLabel={t(remoteDesktopMessageKey(live() ? undefined : errorCode()))}>
                  <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: health() }} />
                </View>
                <Button testID="remote-desktop-mode" class="rounded-full items-center justify-center" style={barButtonStyle} disabled={!live()}
                  accessibilityLabel={t(mode() === 'cursor' ? 'remoteDesktop.cursor' : 'remoteDesktop.drag')} onPress={toggleMode}>
                  <Icon name={mode() === 'cursor' ? 'cursor' : 'hand'} size={18} color={white} opacity={live() ? undefined : 0.45} />
                </Button>
                <If when={viewTransformed()}>
                  <Button testID="remote-desktop-fit" class="rounded-full items-center justify-center" style={barButtonStyle} accessibilityLabel={t('remoteDesktop.fit')} onPress={fit}>
                    <Icon name="scan-2" size={18} color={white} />
                  </Button>
                </If>
                <Button testID="remote-desktop-keyboard" class="rounded-full items-center justify-center" style={{ ...barButtonStyle, backgroundColor: keyboard() ? 'rgba(255,255,255,0.24)' : undefined }}
                  selected={keyboard()} disabled={!live()} accessibilityLabel={t('remoteDesktop.text')} onPress={() => keyboard.set(!keyboard())}>
                  <Icon name="keyboard" size={18} color={white} opacity={live() ? undefined : 0.45} />
                </Button>
                <Button testID="remote-desktop-rotate" class="rounded-full items-center justify-center" style={barButtonStyle} accessibilityLabel={t('remoteDesktop.rotate')} onPress={rotate}>
                  <View style={{ pointerEvents: 'none', transform: [{ rotate: '45deg' }] }}><Icon name="smartphone" size={18} color={white} /></View>
                </Button>
                <Button testID="remote-desktop-back" class="rounded-full items-center justify-center" style={barButtonStyle} accessibilityLabel={t('remoteDesktop.close')} onPress={close}>
                  <Icon name="close" size={18} color={white} />
                </Button>
              </View>
            </If>
          </View>
        </View>
      </View>
      <If when={keyboard()}>
        <View testID="remote-desktop-keyboard-footer" class="absolute left-0 right-0 bottom-0"
          style={{ paddingBottom: softKeyboard() ? 'env(keyboard-inset-height)' : inset().bottom, paddingLeft: inset().left, paddingRight: inset().right }}>
          <Scroll horizontal keyboardShouldPersistTaps="always" style={{ height: accessoryHeight }} contentClass="flex-row items-center" contentStyle={{ gap: 6, paddingHorizontal: 8 }}>
            <Each of={accessoryKeys}>{entry =>
              <Button testID={`remote-desktop-key-${entry().key}`} class="rounded-lg items-center justify-center" style={{ minWidth: 40, height: 36, paddingHorizontal: 11, backgroundColor: '#2C2C2E' }}
                disabled={!live()} accessibilityLabel={t('remoteDesktop.pressKey', { key: entry().key })} onPress={() => { void session.send({ type: 'key', key: entry().key }); }}>
                <Text style={{ color: white, fontSize: 17 }}>{entry().label}</Text>
              </Button>
            }</Each>
            <Button testID="remote-desktop-key-hide" class="items-center justify-center" style={{ width: 44, height: 36 }} accessibilityLabel={t('remoteDesktop.hideKeyboard')} onPress={() => keyboard.set(false)}>
              <Icon name="keyboard" size={20} color={white} />
            </Button>
          </Scroll>
        </View>
      </If>
      <Input testID="remote-desktop-text" ref={value => { input = value; }} value={draft()} caret={false}
        style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0.02, color: 'transparent', borderWidth: 0, padding: 0, backgroundColor: 'transparent' }}
        ios={{ keyboardAppearance: 'dark' }} autoCorrect={false} autoCapitalize="none" autoComplete="off" returnKeyType="default" submitBehavior="submit"
        disabled={!live()} accessibilityLabel={t('remoteDesktop.text')}
        onChange={event => { draft.set(event.value); flushDraft(); }}
        onCompositionChange={event => { composing = event.composing; if (!event.composing) flushDraft(); }}
        onKeyPress={event => { if (event.key === 'Backspace' && !draft() && !composing) void session.send({ type: 'key', key: 'Backspace' }); }}
        onSubmit={() => { if (!composing) { flushDraft(); void session.send({ type: 'key', key: 'Enter' }); } }}
        onBlur={() => { if (keyboard()) keyboard.set(false); }} />
    </View>
  </View>;
}
