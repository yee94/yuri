import { cleanup, effect, host, Image, keyboardFrame, lifecycle, platform, reduceMotion, safeArea, Scroll, Text, untracked, View, type GestureResponderEvent, type InputRef, type JSX, type TouchPoint, type ViewRef, type ViewStyle } from 'nsh';
import { Button, Input } from 'nsh/base';
import { Icon } from './Icon';
import { androidGlassFinish } from './glass-surface';
import { t } from './i18n';
import { createActive, createStorageSignal, createStore } from './kit';
import { native } from './runtime';
import { createDesktopGestures, type DesktopTransform, type DesktopViewport } from '../ui/src/lib/remote-desktop/gestures';
import { createRemoteDesktopFrameBuffer, createRemoteDesktopSession, remoteDesktopMessageKey, type RemoteDesktopFrameSlot, type RemoteDesktopState } from './remote-desktop-core';
import { decodeRemoteDesktopBarPlace, encodeRemoteDesktopBarPlace, nextRemoteDesktopOrientation, remoteDesktopBarCenter, remoteDesktopBarNearest, remoteDesktopBarVertical, remoteDesktopLocalPoint, remoteDesktopPageSize, remoteDesktopSafeArea, remoteDesktopUsesNativeOrientation, type RemoteDesktopBarPlace, type RemoteDesktopOrientation, type RemoteDesktopPoint } from './remote-desktop-geometry';

// The row over the keyboard carries the keys a phone keyboard lacks; Backspace and Return come from the keyboard itself.
const accessoryKeys = [{ key: 'Escape', label: 'esc' }, { key: 'Tab', label: 'tab' }, { key: 'ArrowLeft', label: '←' }, { key: 'ArrowDown', label: '↓' }, { key: 'ArrowUp', label: '↑' }, { key: 'ArrowRight', label: '→' }] as const;
const white = '#FFFFFF', barMargin = 8, barButtonStyle = { width: 38, height: 38 }, accessoryHeight = 48, textChunk = 1024;
const barSurface = (): ViewStyle => platform.os === 'android' ? { backgroundColor: '#1C1C1E', borderWidth: 0.5, borderColor: 'rgba(255,255,255,0.14)', ...androidGlassFinish() } : { glassEffect: 'regular', backdropFilter: 'blur(20px)' };

const BarButton = (props: { testID: string; label: string; disabled?: boolean; selected?: boolean; style?: ViewStyle; onPress: () => void; children: JSX.Element }) =>
  <Button testID={props.testID} class="rounded-full items-center justify-center" style={{ ...barButtonStyle, ...props.style }} disabled={props.disabled} selected={props.selected} accessibilityLabel={props.label} onPress={props.onPress}>{props.children}</Button>;

/** Mount in a full-screen native route, above the retained source tab/chat. No WebView. */
export function NativeRemoteDesktopPage(props: { scopeKey: string; active?: boolean; onOrientationChange?: (orientation: RemoteDesktopOrientation | undefined) => void; onClose: () => void }) {
  const nativeOrientation = remoteDesktopUsesNativeOrientation(platform.os, host.params, Boolean(props.onOrientationChange)), alive = createActive(undefined, false), frameBuffer = createRemoteDesktopFrameBuffer();
  const [mode, setMode] = createStorageSignal<'drag' | 'cursor'>('remote-desktop.mode', 'drag', { parse: raw => raw === 'cursor' ? 'cursor' : 'drag', serialize: v => v, debounceMs: 0 });
  const [folded, setFolded] = createStorageSignal<boolean>('remote-desktop.bar.folded', false, { parse: raw => raw === '1', serialize: v => v ? '1' : '0', debounceMs: 0 });
  const [uprightPlace, setUprightPlace] = createStorageSignal<RemoteDesktopBarPlace>('remote-desktop.bar.upright', decodeRemoteDesktopBarPlace(null, false), { parse: raw => decodeRemoteDesktopBarPlace(raw, false), serialize: encodeRemoteDesktopBarPlace, debounceMs: 0 });
  const [widePlace, setWidePlace] = createStorageSignal<RemoteDesktopBarPlace>('remote-desktop.bar.wide', decodeRemoteDesktopBarPlace(null, true), { parse: raw => decodeRemoteDesktopBarPlace(raw, true), serialize: encodeRemoteDesktopBarPlace, debounceMs: 0 });
  const [ui, setUi] = createStore({
    lockedOrientation: undefined as RemoteDesktopOrientation | undefined, state: { phase: 'connecting' } as RemoteDesktopState,
    slot0: undefined as string | undefined, slot1: undefined as string | undefined, visibleSlot: undefined as RemoteDesktopFrameSlot | undefined, activeSlot: undefined as RemoteDesktopFrameSlot | undefined,
    keyboard: false, draft: '', rotation: 0, size: { width: 1, height: 1 }, region: { width: 1, height: 1 },
    transform: { scale: 1, x: 0, y: 0 } as DesktopTransform, settling: false, measurementFailed: false, barSize: { width: 44, height: 44 }, dragged: null as RemoteDesktopPoint | null,
  });
  const framePatch = () => { const cur = frameBuffer.state; return { slot0: cur.slots[0]?.source, slot1: cur.slots[1]?.source, visibleSlot: cur.visible, activeSlot: cur.visible ?? cur.loading }; };

  let root: ViewRef | null = null, input: InputRef | null = null, measured = false, pageOrigin = { x: 0, y: 0 }, measurement = 0;
  let initialPortrait: boolean | undefined, zoomed = false, composing = false, lastPhase: RemoteDesktopState['phase'] = 'connecting';
  let barDrag: { start: RemoteDesktopPoint; touch: RemoteDesktopPoint; last: RemoteDesktopPoint; previous: RemoteDesktopPoint; at: number; previousAt: number } | undefined;
  let viewport: DesktopViewport = { width: 1, height: 1, remoteWidth: 1920, remoteHeight: 1080 };
  const pointers = new Set<number>();
  const cancelInteraction = (closeKeyboard = false) => { pointers.clear(); gestures.cancel(); if (closeKeyboard) setUi('keyboard', false); };

  const session = createRemoteDesktopSession({
    scopeKey: props.scopeKey, call: native, subscribe: listener => host.on('remoteDesktop.event', listener),
    changed: value => {
      if (value.phase !== lastPhase && value.phase !== 'live') cancelInteraction(true);
      lastPhase = value.phase;
      if (value.frame) {
        const sameAspect = Math.abs(viewport.remoteWidth / viewport.remoteHeight - value.frame.width / value.frame.height) < .01;
        viewport = { ...viewport, remoteWidth: value.frame.width, remoteHeight: value.frame.height };
        if (!sameAspect && !pointers.size) gestures.reset();
      }
      frameBuffer.push(value.frame); setUi({ ...framePatch(), state: value });
    },
  });
  const gestures = createDesktopGestures({
    viewport: () => viewport, mode, send: value => { void session.send(value); },
    apply: (value, settle = false) => { setUi({ settling: settle, transform: value }); const next = value.scale > (zoomed ? 1.01 : 1.05); if (next !== zoomed) { zoomed = next; session.setZoomed(next); } },
  });
  effect(() => { const active = props.active !== false && lifecycle() === 'active', scope = props.scopeKey; untracked(() => { session.setActive(active, scope); if (!active) cancelInteraction(true); }); });
  effect(() => { const open = ui.keyboard(); untracked(() => { if (open) input?.focus(); else { input?.blur(); composing = false; setUi('draft', ''); } }); });
  cleanup(() => { measurement++; cancelInteraction(); props.onOrientationChange?.(undefined); session.dispose(); });

  const live = () => ui.state().phase === 'live' && !ui.measurementFailed(), logical = () => remoteDesktopPageSize(ui.size().width, ui.size().height, ui.rotation());
  const inset = () => remoteDesktopSafeArea(safeArea(), ui.rotation());
  // The system keyboard inset is physical-bottom; a rotated page keeps its row at the logical bottom instead.
  const softKeyboard = () => ui.keyboard() && !ui.rotation() && keyboardFrame().height > 0;
  const wide = () => ui.lockedOrientation() ? ui.lockedOrientation() === 'landscape' : logical().width > logical().height + (!ui.rotation() && ui.keyboard() ? keyboardFrame().height : 0);
  const place = () => wide() ? widePlace() : uprightPlace(), vertical = () => remoteDesktopBarVertical(place());
  const barArea = () => { const e = inset(), bottom = ui.keyboard() ? 0 : e.bottom; return { x: e.left, y: e.top, width: Math.max(1, ui.region().width - e.left - e.right), height: Math.max(1, ui.region().height - e.top - bottom) }; };
  const barCenter = () => ui.dragged() ?? remoteDesktopBarCenter(place(), ui.barSize(), barArea(), barMargin);
  const health = () => live() ? '#34C759' : ui.state().code ? '#FF9F0A' : '#8E8E93';
  const errorCode = () => ui.measurementFailed() ? 'geometry_failed' : ui.state().phase === 'connecting' ? undefined : ui.state().code;
  const point = (touch: TouchPoint) => remoteDesktopLocalPoint({ x: touch.pageX, y: touch.pageY }, { ...pageOrigin, ...ui.size() }, ui.rotation());

  function measurePage() {
    const rev = ++measurement; measured = false; setUi('measurementFailed', false);
    void root?.measure().then(v => { if (!alive() || rev !== measurement) return; if (!v) { setUi('measurementFailed', true); return; } pageOrigin = v.pagePosition; measured = true; }).catch(() => { if (alive() && rev === measurement) setUi('measurementFailed', true); });
  }
  const touchStart = (e: GestureResponderEvent) => { if (live() && measured) for (const pt of e.changedTouches) { pointers.add(pt.identifier); gestures.down(pt.identifier, point(pt)); } };
  // NSH coalesces move events per engine turn. Update both fingers before one pinch calculation.
  const touchMove = (e: GestureResponderEvent) => { if (live() && measured) gestures.moveMany(new Map(e.touches.filter(pt => pointers.has(pt.identifier)).map(pt => [pt.identifier, point(pt)]))); };
  const touchEnd = (e: GestureResponderEvent, cancelled = false) => { for (const pt of e.changedTouches) { gestures.up(pt.identifier, point(pt), cancelled); pointers.delete(pt.identifier); } };
  function rotate() {
    const next = nativeOrientation ? nextRemoteDesktopOrientation(ui.lockedOrientation(), ui.size(), ui.keyboard() ? keyboardFrame().height : 0) : undefined;
    pointers.clear(); gestures.reset(); setUi({ keyboard: false, dragged: null }); barDrag = undefined;
    if (next) { setUi('lockedOrientation', next); props.onOrientationChange?.(next); return; }
    setUi('rotation', ui.rotation() ? 0 : initialPortrait === false ? -90 : 90);
  }
  const barHandlers = {
    onMoveShouldSetResponderCapture: (_: unknown, g: { dx: number; dy: number }) => Math.hypot(g.dx, g.dy) > 12,
    onResponderGrant(e: GestureResponderEvent) { if (!measured) return false; const touch = point(e), now = performance.now(); barDrag = { start: barCenter(), touch, last: touch, previous: touch, at: now, previousAt: now }; return true; },
    onResponderMove(e: GestureResponderEvent) {
      if (!barDrag) return;
      const touch = point(e), now = performance.now();
      barDrag = { ...barDrag, previous: barDrag.last, previousAt: barDrag.at, last: touch, at: now };
      setUi('dragged', { x: barDrag.start.x + touch.x - barDrag.touch.x, y: barDrag.start.y + touch.y - barDrag.touch.y });
    },
    onResponderRelease() {
      const cur = barDrag, at = ui.dragged(); barDrag = undefined;
      if (cur && at) {
        // A flick carries the bar on the way it was going before it settles on the nearest edge.
        const carry = 150 / Math.max(1, cur.at - cur.previousAt);
        const next = remoteDesktopBarNearest({ x: at.x + (cur.last.x - cur.previous.x) * carry, y: at.y + (cur.last.y - cur.previous.y) * carry }, barArea());
        if (wide()) setWidePlace(next); else setUprightPlace(next);
      }
      setUi('dragged', null);
    },
    onResponderTerminate: () => { barDrag = undefined; setUi('dragged', null); }, onResponderTerminationRequest: () => false,
  };
  // Committed text leaves at once and the hidden field empties; text still being composed stays until it is chosen.
  const flushDraft = () => { if (composing || !ui.draft()) return; const v = ui.draft(); setUi('draft', ''); for (let i = 0; i < v.length; i += textChunk) void session.send({ type: 'text', text: v.slice(i, i + textChunk) }); };
  const onSlotResult = (slot: RemoteDesktopFrameSlot, ok: boolean) => { const frame = ok ? frameBuffer.loaded(slot) : frameBuffer.failed(slot); if (!frame) return; setUi(framePatch()); if (ok) void session.decoded(frame); else session.decodeFailed(frame); };

  return <View testID="remote-desktop-page" class="flex-1 overflow-hidden" style={{ backgroundColor: '#000000' }} ref={v => { root = v; }}
    onLayout={e => { const { width, height } = e.bounds.size; if (width > 0 && height > 0) { setUi('size', { width, height }); initialPortrait ??= height >= width; measurePage(); } }}>
    <View class="absolute top-0 left-0 overflow-hidden" style={{ backgroundColor: '#000000', width: logical().width, height: logical().height, transformOrigin: 'top left', transform: ui.rotation() === 90 ? [{ translateX: ui.size().width }, { rotate: '90deg' }] : ui.rotation() === -90 ? [{ translateY: ui.size().height }, { rotate: '-90deg' }] : [] }}>
      <View class="flex-1" style={{ paddingBottom: softKeyboard() ? `calc(env(keyboard-inset-height) + ${accessoryHeight}px)` : ui.keyboard() ? accessoryHeight + inset().bottom : 0 }}>
        <View testID="remote-desktop-region" class="flex-1 overflow-hidden" onLayout={e => {
          const { width, height } = e.bounds.size; if (width <= 0 || height <= 0) return;
          const changed = Math.abs(width - viewport.width) >= 1 || Math.abs(height - viewport.height) >= 1;
          viewport = { ...viewport, width, height }; setUi('region', { width, height }); if (changed && !pointers.size) gestures.refit();
        }}>
          <View testID="remote-desktop-screen" class="absolute inset-0 overflow-hidden" accessibilityLabel={t('remoteDesktop.screen')} accessibilityHint={t('remoteDesktop.hint')} style={{ pointerEvents: 'box-only' }}
            onStartShouldSetResponder={() => live()} onResponderGrant={() => true} onResponderTerminationRequest={() => false}
            onTouchStart={touchStart} onTouchMove={touchMove} onTouchEnd={e => touchEnd(e)} onTouchCancel={e => touchEnd(e, true)} onResponderTerminate={() => cancelInteraction()}>
            <View style={{ pointerEvents: 'none', position: 'absolute', width: ui.region().width, height: ui.region().height, transformOrigin: 'top left', transitionProperty: 'transform', transitionDuration: ui.settling() && !reduceMotion() ? 180 : 0, transitionTimingFunction: 'ease-out', transform: [{ translateX: ui.transform().x }, { translateY: ui.transform().y }, { scale: ui.transform().scale }] }}>
              {([0, 1] as const).map(slot => <Image testID={ui.activeSlot() === slot ? 'remote-desktop-frame' : undefined} src={slot === 0 ? ui.slot0() : ui.slot1()} fadeDuration={0} accessible={ui.activeSlot() === slot} accessibilityLabel={ui.activeSlot() === slot ? t('remoteDesktop.screen') : undefined} style={{ position: 'absolute', left: 0, top: 0, width: ui.region().width, height: ui.region().height, objectFit: 'contain', opacity: ui.visibleSlot() === slot ? 1 : 0 }} onLoad={() => onSlotResult(slot, true)} onError={() => onSlotResult(slot, false)} />)}
            </View>
          </View>
          <If when={!live()}><View testID="remote-desktop-status" class="absolute inset-0 p-6 gap-3 items-center justify-center" style={{ backgroundColor: '#000000', pointerEvents: 'box-none' }}>
            <If when={errorCode()} else={<View role="progressbar" accessibilityLabel={t('remoteDesktop.connecting')} class={props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="loader-4" size={22} color={white} /></View>}>
              <Text class="text-base font-semibold text-center" style={{ color: white, maxWidth: 420 }}>{t(remoteDesktopMessageKey(errorCode()))}</Text>
              <If when={ui.measurementFailed() || !['unsupported', 'runtime_changed'].includes(ui.state().code ?? '')}>
                <Button testID="remote-desktop-retry" class="rounded-full items-center justify-center px-5" style={{ minHeight: 40, marginTop: 4, backgroundColor: white }} onPress={() => { measurePage(); if (ui.state().phase !== 'live') session.retry(); }}><Text class="font-semibold" style={{ color: '#000000' }}>{t('remoteDesktop.retry')}</Text></Button>
              </If>
            </If>
          </View></If>
          <View testID={live() ? 'remote-desktop-controls-live' : 'remote-desktop-controls-pending'} class="absolute"
            style={{ left: 0, top: 0, transform: [{ translateX: barCenter().x - ui.barSize().width / 2 }, { translateY: barCenter().y - ui.barSize().height / 2 }], transitionProperty: 'transform', transitionDuration: ui.dragged() || reduceMotion() ? 0 : 350, transitionTimingFunction: 'ease-out' }}
            onLayout={e => { const { width, height } = e.bounds.size; if (width > 0 && height > 0) setUi('barSize', { width, height }); }} {...barHandlers}>
            <If when={!folded()} else={<BarButton testID="remote-desktop-unfold" label={t('remoteDesktop.showControls')} style={{ width: 44, height: 44, ...barSurface() }} onPress={() => setFolded(false)}><View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: health() }} /></BarButton>}>
              <View testID="remote-desktop-bar" class={vertical() ? 'items-center rounded-full' : 'flex-row items-center rounded-full'} style={{ padding: 3, gap: 2, ...barSurface() }}>
                <BarButton testID="remote-desktop-fold" label={t('remoteDesktop.hideControls')} onPress={() => setFolded(true)}><Icon name="collapse-diagonal" size={18} color={white} /></BarButton>
                <View testID="remote-desktop-health" class="items-center justify-center" style={vertical() ? { paddingVertical: 6 } : { paddingHorizontal: 6 }} accessibilityLabel={t(remoteDesktopMessageKey(live() ? undefined : errorCode()))}><View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: health() }} /></View>
                <BarButton testID="remote-desktop-mode" disabled={!live()} label={t(mode() === 'cursor' ? 'remoteDesktop.cursor' : 'remoteDesktop.drag')} onPress={() => { cancelInteraction(); setMode(mode() === 'drag' ? 'cursor' : 'drag'); }}><Icon name={mode() === 'cursor' ? 'cursor' : 'hand'} size={18} color={white} opacity={live() ? undefined : 0.45} /></BarButton>
                <If when={ui.transform().scale > 1.01}><BarButton testID="remote-desktop-fit" label={t('remoteDesktop.fit')} onPress={() => { pointers.clear(); gestures.reset(); }}><Icon name="scan-2" size={18} color={white} /></BarButton></If>
                <BarButton testID="remote-desktop-keyboard" selected={ui.keyboard()} disabled={!live()} style={{ backgroundColor: ui.keyboard() ? 'rgba(255,255,255,0.24)' : undefined }} label={t('remoteDesktop.text')} onPress={() => setUi('keyboard', !ui.keyboard())}><Icon name="keyboard" size={18} color={white} opacity={live() ? undefined : 0.45} /></BarButton>
                <BarButton testID="remote-desktop-rotate" label={t('remoteDesktop.rotate')} onPress={rotate}><View style={{ pointerEvents: 'none', transform: [{ rotate: '45deg' }] }}><Icon name="smartphone" size={18} color={white} /></View></BarButton>
                <BarButton testID="remote-desktop-back" label={t('remoteDesktop.close')} onPress={() => { cancelInteraction(true); props.onOrientationChange?.(undefined); session.dispose(); props.onClose(); }}><Icon name="close" size={18} color={white} /></BarButton>
              </View>
            </If>
          </View>
        </View>
      </View>
      <If when={ui.keyboard()}>
        <View testID="remote-desktop-keyboard-footer" class="absolute left-0 right-0 bottom-0" style={{ paddingBottom: softKeyboard() ? 'env(keyboard-inset-height)' : inset().bottom, paddingLeft: inset().left, paddingRight: inset().right }}>
          <Scroll horizontal keyboardShouldPersistTaps="always" style={{ height: accessoryHeight }} contentClass="flex-row items-center" contentStyle={{ gap: 6, paddingHorizontal: 8 }}>
            <Each of={accessoryKeys}>{entry => <Button testID={`remote-desktop-key-${entry().key}`} class="rounded-lg items-center justify-center" style={{ minWidth: 40, height: 36, paddingHorizontal: 11, backgroundColor: '#2C2C2E' }} disabled={!live()} accessibilityLabel={t('remoteDesktop.pressKey', { key: entry().key })} onPress={() => { void session.send({ type: 'key', key: entry().key }); }}><Text style={{ color: white, fontSize: 17 }}>{entry().label}</Text></Button>}</Each>
            <Button testID="remote-desktop-key-hide" class="items-center justify-center" style={{ width: 44, height: 36 }} accessibilityLabel={t('remoteDesktop.hideKeyboard')} onPress={() => setUi('keyboard', false)}><Icon name="keyboard" size={20} color={white} /></Button>
          </Scroll>
        </View>
      </If>
      <Input testID="remote-desktop-text" ref={v => { input = v; }} value={ui.draft()} caret={false}
        style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0.02, color: 'transparent', borderWidth: 0, padding: 0, backgroundColor: 'transparent' }}
        ios={{ keyboardAppearance: 'dark' }} autoCorrect={false} autoCapitalize="none" autoComplete="off" returnKeyType="default" submitBehavior="submit" disabled={!live()} accessibilityLabel={t('remoteDesktop.text')}
        onChange={e => { setUi('draft', e.value); flushDraft(); }} onCompositionChange={e => { composing = e.composing; if (!e.composing) flushDraft(); }}
        onKeyPress={e => { if (e.key === 'Backspace' && !ui.draft() && !composing) void session.send({ type: 'key', key: 'Backspace' }); }}
        onSubmit={() => { if (!composing) { flushDraft(); void session.send({ type: 'key', key: 'Enter' }); } }} onBlur={() => { if (ui.keyboard()) setUi('keyboard', false); }} />
    </View>
  </View>;
}
