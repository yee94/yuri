import { cleanup, computed, createAnimatedValue, Easing, effect, Image, reduceMotion, safeArea, Text, untracked, View, windowSize, type AnimatedNode, type AnimatedValue, type ViewRef } from 'nsh';
import type { GestureResponderEvent, JSX, TouchPoint } from 'nsh/types';
import { Button, Dialog } from 'nsh/base';
import { createStore } from './kit/store';
import { Icon } from './Icon';
import { t } from './i18n';
import { NativeImageLoadingPlaceholder } from './image-loading-placeholder';
import { NATIVE_IMAGE_PREVIEW_FADE_DURATION_MS, NATIVE_IMAGE_PREVIEW_OPEN_DURATION_MS, NATIVE_IMAGE_PREVIEW_RETURN_DURATION_MS, nativeImagePreviewClampIndex, nativeImagePreviewCloseAnimation, nativeImagePreviewFitFrame, nativeImagePreviewSourceRect, nativeImagePreviewTransition, type NativeImagePreviewRect, type NativeImagePreviewSize } from './native-image-preview-model';
import { dragImageViewer, estimateImageViewerVelocity, getImageViewerDismissStyle, IMAGE_VIEWER_DISMISS_X_FOLLOW, IMAGE_VIEWER_DOUBLE_TAP_MS, IMAGE_VIEWER_DOUBLE_TAP_SCALE, IMAGE_VIEWER_TAP_MOVE_THRESHOLD, IMAGE_VIEWER_VELOCITY_WINDOW_MS, isImageViewerDoubleTap, panImageViewer, pinchImageViewer, resolveImageViewerDragRelease, zoomImageViewerAtPoint, type ImageViewerDragAxis, type ImageViewerDragFrame, type ImageViewerPointerSample, type ImageViewerTransform } from '../ui/src/components/chat/message/imageViewerTransform';

/** One image in the viewer: authorized thumbnail (`src`), optional `fullSrc`, or `renderImage` for a native original lease. */
export type NativeImagePreviewItem = {
  src: string; fullSrc?: string; label?: string; intrinsicSize?: NativeImagePreviewSize; renderImage?: (fullscreen: boolean) => JSX.Element;
};
type GallerySource = { order: number; eligible: () => boolean; item: () => NativeImagePreviewItem; measure: () => Promise<NativeImagePreviewRect | null> };
export type NativeMessageImageGallery = Set<GallerySource>;
export type NativeImagePreviewProps = {
  open: boolean; items: readonly NativeImagePreviewItem[]; index?: number; sourceFrame?: NativeImagePreviewRect | null;
  measureSource?: (index: number) => Promise<NativeImagePreviewRect | null>; active?: boolean; identity?: string; current?: () => boolean;
  onOpenChange: (open: boolean) => void; onIndexChange?: (index: number) => void; onClosed?: () => void; testID?: string;
};
export type NativeContentImageProps = {
  src: string; fullSrc?: string; label?: string; active?: boolean; current?: () => boolean; width?: number; height?: number;
  intrinsicSize?: NativeImagePreviewSize; frameWidth?: number; frameHeight?: number; compact?: boolean;
  gallery?: readonly NativeImagePreviewItem[]; galleryIndex?: number; messageGallery?: NativeMessageImageGallery; galleryOrder?: number; galleryEligible?: boolean;
  identity?: string; renderImage?: (fullscreen: boolean) => JSX.Element; renderImageInThumbnail?: boolean; showLoadingPlaceholder?: boolean;
  hidePendingIcon?: boolean; radius?: number; frameClass?: string; thumbnailPosition?: 'left' | 'center'; testID?: string;
  onOpenChange?: (open: boolean) => void; onClosed?: () => void; retirementOwner?: (retirement: { close: () => Promise<void> }) => void;
};

type DragState = { id: number; start: ImageViewerPointerSample; transform: ImageViewerTransform; axis: ImageViewerDragAxis; samples: ImageViewerPointerSample[]; suppressTap: boolean; moved: boolean };
const WHITE = '#ffffff', CONTROL_BG = 'rgba(0,0,0,0.45)', PAGE_GAP = 16, FILL = { width: '100%', height: '100%' } as const, ABS_FILL = { position: 'absolute', ...FILL } as const;
const ease = Easing.bezier(0.2, 0, 0, 1), zoomEase = Easing.bezier(0.22, 1, 0.36, 1), fitted: ImageViewerTransform = { x: 0, y: 0, scale: 1 };
const ANIM_INIT = { backdrop: 1, imageOpacity: 1, trackX: 0, dismissX: 0, dismissY: 0, imageX: 0, imageY: 0, imageScale: 1, cropX: 1, cropY: 1, unit: 1 } as const;
type AnimKey = keyof typeof ANIM_INIT;
const sampleTouch = (tp: TouchPoint): ImageViewerPointerSample => ({ x: tp.pageX, y: tp.pageY, time: tp.timestamp });
const touchPair = (ts: TouchPoint[]) => { const p0 = sampleTouch(ts[0]), p1 = sampleTouch(ts[1]); return { distance: Math.max(1, Math.hypot(p0.x - p1.x, p0.y - p1.y)), midpoint: { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 } }; };
const validSize = (s?: NativeImagePreviewSize | null) => (s && s.width > 0 && s.height > 0 ? s : null);
const makeTimer = () => { let id: ReturnType<typeof setTimeout> | undefined; const clear = () => { if (id !== undefined) { clearTimeout(id); id = undefined; } }; cleanup(clear); return { clear, schedule: (fn: () => void, ms: number) => { clear(); id = setTimeout(() => { id = undefined; fn(); }, ms); } }; };
const makeAlive = () => { let live = true; cleanup(() => { live = false; }); return () => live; };
const morphPatch = (t?: { x: number; y: number; scale: number; cropX: number; cropY: number } | null) => ({ imageX: t?.x ?? 0, imageY: t?.y ?? 0, imageScale: t?.scale ?? 1, cropX: t?.cropX ?? 1, cropY: t?.cropY ?? 1 });

/** Fullscreen native viewer using WebView's shared pan/pinch/dismiss/paging geometry. */
export function NativeImagePreview(props: NativeImagePreviewProps) {
  // NSH's native Dialog reacts to open prop updates even when the derived value stays true.
  // Only publish a presentation change after the return animation finishes.
  const [state, setState] = createStore({
    phase: 'closed' as 'closed' | 'open' | 'closing', presented: false, transitioning: false, index: nativeImagePreviewClampIndex(props.index ?? 0, props.items.length),
    neighborSide: 1, viewport: windowSize() as NativeImagePreviewSize, scale: 1, loaded: {} as Record<string, NativeImagePreviewSize>, failed: {} as Record<string, boolean>,
  });
  const alive = makeAlive(), tapTimer = makeTimer(), pollTimer = makeTimer();
  // Scaling the clip per axis and the picture back by the inverse keeps the picture uniform during crop morphs.
  const a = Object.fromEntries(Object.entries(ANIM_INIT).map(([k, v]) => [k, createAnimatedValue(v)])) as Record<AnimKey, AnimatedValue>;
  const setAnim = (patch: Partial<Record<AnimKey, number>>) => { for (const [k, v] of Object.entries(patch) as [AnimKey, number][]) a[k].set(v); };
  const timeAnim = (patch: Partial<Record<AnimKey, number>>, timing: { duration: number; easing: typeof ease; delay?: number }) => Promise.all((Object.entries(patch) as [AnimKey, number][]).map(([k, v]) => a[k].timing(v, timing)));
  const clipScale: [AnimatedNode, AnimatedNode] = [a.imageScale.mul(a.cropX), a.imageScale.mul(a.cropY)], pictureScale: [AnimatedNode, AnimatedNode] = [a.unit.div(a.cropX), a.unit.div(a.cropY)];
  const neighborOpacity = a.dismissY.interpolate({ inputRange: [-24, 0, 24], outputRange: [0, 1, 0], extrapolate: 'clamp' });

  let transform = fitted, settle = 0, settling = false, pendingIndex = 0, epoch = 0, settleToken = 0, suppressPress = false, dismissalPending = false;
  let lastDrag: ImageViewerDragFrame | null = null, lastTap: ImageViewerPointerSample | null = null, gesture: DragState | null = null, dialogContent: ViewRef | null = null;
  let pinch: { distance: number; midpoint: { x: number; y: number }; transform: ImageViewerTransform } | null = null;

  const settleDismissal = () => { if (dismissalPending) { dismissalPending = false; props.onClosed?.(); } };
  // Poll dialogContent.measure() for programmatic removal since Dialog.onClose only reports user dismissals.
  const settleWhenGone = () => {
    if (!dismissalPending) return;
    const token = ++settleToken, ok = () => alive() && token === settleToken && dismissalPending && state.phase() === 'closed';
    const poll = () => { if (!ok()) return; if (!dialogContent) { settleDismissal(); return; } void dialogContent.measure().then(m => { if (ok()) { if (!m) settleDismissal(); else pollTimer.schedule(poll, 16); } }, () => { if (alive() && token === settleToken) settleDismissal(); }); };
    pollTimer.schedule(poll, 0);
  };

  const pageW = () => Math.max(1, state.viewport().width), pageH = () => Math.max(1, state.viewport().height);
  const stillCurrent = () => props.active !== false && (props.current?.() ?? true), sourceOf = (item: NativeImagePreviewItem | null) => (item ? item.fullSrc || item.src || '' : '');
  const naturalOf = (item: NativeImagePreviewItem | null) => (!item ? null : validSize(item.intrinsicSize) ?? state.loaded()[sourceOf(item)] ?? null);
  const frameOf = (item: NativeImagePreviewItem | null) => nativeImagePreviewFitFrame(naturalOf(item) ?? state.viewport(), state.viewport());
  const clamped = (at = state.index()) => nativeImagePreviewClampIndex(at, props.items.length);
  const geometry = computed(() => ({ image: frameOf(props.items[clamped()] ?? null).size, viewport: state.viewport() }));
  const center = () => ({ x: pageW() / 2, y: pageH() / 2 }), wrapIndex = (at: number) => (at + props.items.length) % props.items.length;
  const visiblePages = () => { const at = state.index(), len = props.items.length; return len <= 1 ? (len ? [at] : []) : len === 2 ? [at, wrapIndex(at + 1)] : [wrapIndex(at - 1), at, wrapIndex(at + 1)]; };
  const pageSide = (at: number) => at === state.index() ? 0 : props.items.length === 2 ? state.neighborSide() : at === wrapIndex(state.index() + 1) ? 1 : -1;
  const dismissScale = () => { const h = pageH(), limit = h * 0.45 / 0.65; return a.dismissY.interpolate({ inputRange: [0, limit], outputRange: [1, getImageViewerDismissStyle(limit, h).scale], extrapolate: 'clamp' }); };

  const writeTransform = (next: ImageViewerTransform, animate = false) => {
    const prev = transform; transform = next; setState('scale', next.scale);
    for (const [val, to, from] of [[a.imageX, next.x, prev.x], [a.imageY, next.y, prev.y], [a.imageScale, next.scale, prev.scale]] as const)
      if (to !== from) { if (animate && !reduceMotion()) void val.timing(to, { duration: 180, easing: zoomEase }); else val.set(to); }
  };
  const writeDrag = (frame?: ImageViewerDragFrame) => {
    lastDrag = frame ?? null; const x = frame?.galleryX ?? 0;
    if (x !== 0) setState('neighborSide', x > 0 ? -1 : 1);
    setAnim({ trackX: x, dismissX: frame?.dismissX ?? 0, dismissY: frame?.dismissY ?? 0, backdrop: frame?.backdropOpacity ?? 1 });
  };
  const selectIndex = (next: number) => {
    if (next === state.index()) return;
    tapTimer.clear(); lastTap = null; setState('index', next); writeTransform(fitted); writeDrag(); setAnim({ cropX: 1, cropY: 1, imageOpacity: 1 }); props.onIndexChange?.(next);
  };
  const finishClose = (notify: boolean) => {
    tapTimer.clear(); settle++; settling = false; gesture = pinch = lastTap = null; suppressPress = false;
    // UIKit can still paint the dialog while removing its controller; keep the final transform until gone.
    setState({ phase: 'closed', presented: false }); settleWhenGone(); if (notify) props.onOpenChange(false);
  };
  const closeImmediately = (notify: boolean) => { epoch += 1; if (state.phase() !== 'closed') finishClose(notify); };
  const transitionFor = (at: number, rect?: NativeImagePreviewRect | null) => (rect ? nativeImagePreviewTransition(naturalOf(props.items[at] ?? null), state.viewport(), rect) : null);

  const startOpen = () => {
    if (!props.items.length) return;
    const token = ++epoch, next = clamped(props.index ?? 0), motion = !reduceMotion(), from = transitionFor(next, props.sourceFrame);
    dismissalPending = true; transform = fitted;
    setAnim({ ...(motion ? morphPatch(from) : morphPatch()), backdrop: motion ? 0 : 1, imageOpacity: motion && !from ? 0 : 1 });
    writeDrag(); setState({ index: next, scale: 1, transitioning: motion && !!from, phase: 'open', presented: true });
    if (!motion) return;
    const timing = { duration: from ? NATIVE_IMAGE_PREVIEW_OPEN_DURATION_MS : NATIVE_IMAGE_PREVIEW_FADE_DURATION_MS, easing: ease };
    void a.backdrop.timing(1, timing);
    if (from) void timeAnim(morphPatch(), timing).then(() => { if (token === epoch && state.phase() === 'open') setState('transitioning', false); });
    else void a.imageOpacity.timing(1, timing);
  };

  const requestClose = (reason: 'return' | 'dismiss' | 'external') => {
    if (state.phase() !== 'open') return;
    if (!stillCurrent()) { closeImmediately(true); return; }
    const token = ++epoch; tapTimer.clear();
    setState({ phase: 'closing', ...(reduceMotion() ? {} : { transitioning: true }) });
    void (async () => {
      const measured = (reason === 'return' || reason === 'dismiss') && props.measureSource ? await props.measureSource(state.index()).catch(() => null) : null;
      if (token !== epoch || state.phase() !== 'closing') return;
      const from = transitionFor(clamped(), measured);
      if (nativeImagePreviewCloseAnimation(from, reduceMotion()) === 'source' && from) {
        const timing = { duration: NATIVE_IMAGE_PREVIEW_RETURN_DURATION_MS, easing: ease };
        await Promise.all([timeAnim({ backdrop: 0, ...morphPatch(from), dismissX: 0, dismissY: 0, trackX: 0 }, timing), a.imageOpacity.timing(0, { delay: timing.duration - 60, duration: 60, easing: ease })]);
      } else await timeAnim({ backdrop: 0, imageOpacity: 0 }, { duration: NATIVE_IMAGE_PREVIEW_FADE_DURATION_MS, easing: ease });
      if (token === epoch && state.phase() === 'closing') { if (!stillCurrent()) closeImmediately(true); else finishClose(true); }
    })();
  };

  const settleDrag = (direction = 0, velocity = { x: 0, y: 0 }) => {
    const token = ++settle, dest = wrapIndex(state.index() + direction), target = -direction * (pageW() + PAGE_GAP);
    if (reduceMotion()) { selectIndex(dest); writeDrag(); return; }
    const root = 2 * Math.PI / ((dest === state.index() ? 0.32 : 0.26) * 1.2), f = lastDrag;
    const spring = (v: AnimatedValue, to: number, from: number, speed = 0) => v.spring(to, { stiffness: root * root, damping: 2 * root, mass: 1, velocity: speed * (to - from) > 0 ? speed * 1000 : 0 });
    settling = true; pendingIndex = dest;
    void Promise.all([spring(a.trackX, target, f?.galleryX ?? 0, velocity.x), spring(a.dismissX, 0, f?.dismissX ?? 0, velocity.x * IMAGE_VIEWER_DISMISS_X_FOLLOW), spring(a.dismissY, 0, f?.dismissY ?? 0, velocity.y), spring(a.backdrop, 1, f?.backdropOpacity ?? 1)])
      .then(() => { if (token === settle && state.phase() === 'open') { settling = false; selectIndex(dest); writeDrag(); } });
  };

  const startDrag = (touch: TouchPoint, suppressTap = false) => { const start = sampleTouch(touch); gesture = { id: touch.identifier, start, transform, axis: null, samples: [start], suppressTap, moved: false }; };
  const dragTo = (point: ImageViewerPointerSample) => {
    if (!gesture) return null;
    const delta = { x: point.x - gesture.start.x, y: point.y - gesture.start.y };
    gesture.moved ||= Math.hypot(delta.x, delta.y) > IMAGE_VIEWER_TAP_MOVE_THRESHOLD; suppressPress ||= gesture.moved;
    if (gesture.suppressTap) { writeTransform(panImageViewer(gesture.transform, delta, geometry())); return null; }
    const frame = dragImageViewer(gesture.transform, delta, geometry(), gesture.axis, props.items.length > 1);
    gesture.axis = frame.axis; writeTransform(frame.transform); writeDrag(frame); return frame;
  };
  const onTouch = (kind: 'start' | 'move' | 'end' | 'cancel', e: GestureResponderEvent) => {
    if (state.phase() !== 'open') return;
    if (kind === 'start') {
      tapTimer.clear(); if (settling) { settle++; settling = false; selectIndex(pendingIndex); writeDrag(); }
      if (e.touches.length === 1) { suppressPress = false; startDrag(e.touches[0]); }
      else if (e.touches.length === 2) { gesture = lastTap = null; suppressPress = true; writeDrag(); pinch = { ...touchPair(e.touches), transform }; }
    } else if (kind === 'move') {
      if (pinch && e.touches.length >= 2) { const next = touchPair(e.touches); writeTransform(pinchImageViewer(pinch.transform, pinch.midpoint, next.midpoint, pinch.transform.scale * next.distance / pinch.distance, center(), geometry())); }
      else if (gesture) {
        const touch = e.touches.find(item => item.identifier === gesture?.id); if (!touch) return;
        const point = sampleTouch(touch); gesture.samples.push(point);
        while (gesture.samples.length > 2 && point.time - gesture.samples[0].time > IMAGE_VIEWER_VELOCITY_WINDOW_MS) gesture.samples.shift();
        dragTo(point);
      }
    } else if (kind === 'cancel') { gesture = pinch = lastTap = null; suppressPress = true; settleDrag(); }
    else {
      if (pinch && e.touches.length === 1) startDrag(e.touches[0], true);
      if (e.touches.length < 2) pinch = null;
      const touch = gesture && e.changedTouches.find(item => item.identifier === gesture?.id);
      if (!gesture || !touch) return;
      const point = sampleTouch(touch);
      if (!gesture.moved && !gesture.suppressTap && Math.hypot(point.x - gesture.start.x, point.y - gesture.start.y) <= IMAGE_VIEWER_TAP_MOVE_THRESHOLD) { gesture = null; return; }
      const frame = dragTo(point), finished = gesture; gesture = lastTap = null;
      if (!frame) return;
      const velocity = estimateImageViewerVelocity([...finished.samples, point]), action = resolveImageViewerDragRelease(frame, velocity, state.viewport());
      if (action === 'close') requestClose('dismiss'); else settleDrag(action === 'next' ? 1 : action === 'previous' ? -1 : 0, velocity);
    }
  };
  const onTap = (point: ImageViewerPointerSample) => {
    if (isImageViewerDoubleTap(lastTap, point)) { tapTimer.clear(); lastTap = null; writeTransform(transform.scale > 1.01 ? fitted : zoomImageViewerAtPoint(transform, IMAGE_VIEWER_DOUBLE_TAP_SCALE, point, center(), geometry()), true); }
    else { lastTap = point; tapTimer.schedule(() => { lastTap = null; requestClose('return'); }, IMAGE_VIEWER_DOUBLE_TAP_MS); }
  };

  let lastIdentity = props.identity;
  effect(() => {
    const requested = props.open === true, active = props.active !== false, length = props.items.length, reqIndex = props.index, identity = props.identity;
    untracked(() => {
      if (identity !== undefined && identity !== lastIdentity) { lastIdentity = identity; if (state.phase() !== 'closed') { closeImmediately(true); return; } }
      if (!requested) { if (state.phase() === 'open') requestClose('external'); return; }
      if (!active || !length) { if (state.phase() === 'closed') { dismissalPending = true; settleWhenGone(); props.onOpenChange(false); } else closeImmediately(true); return; }
      if (state.phase() === 'closed') startOpen(); else selectIndex(clamped(reqIndex ?? state.index()));
    });
  });
  cleanup(() => { epoch += 1; settleToken += 1; });
  if (props.open !== true) { dismissalPending = true; settleWhenGone(); }

  return <Dialog testID={props.testID ?? 'image-preview'} presentation="fullScreen" android={{ statusBarTranslucent: true }} open={state.presented()} animation="none" closeOnSwipe={false} closeOnBackdropPress={false} closeOnEscape={false} onCancel={() => requestClose('return')} onClose={settleDismissal} class="flex-1">
    <View ref={ref => { dialogContent = ref; }} style={{ flex: 1 }} onLayout={e => { const { width, height } = e.bounds.size; if (width > 0 && height > 0 && (width !== state.viewport().width || height !== state.viewport().height)) setState('viewport', { width, height }); }}>
      <View class="absolute inset-0" style={{ backgroundColor: '#000000', opacity: a.backdrop }} />
      <View testID="image-preview-pager" class="flex-1 overflow-hidden" onPress={e => { if (state.phase() === 'open' && !suppressPress) onTap({ ...e.position, time: Date.now() }); }}
        onStartShouldSetResponder={() => state.phase() === 'open'} onResponderGrant={() => true} onResponderTerminationRequest={() => false}
        onTouchStart={e => onTouch('start', e)} onTouchMove={e => onTouch('move', e)} onTouchEnd={e => onTouch('end', e)} onTouchCancel={e => onTouch('cancel', e)} onResponderTerminate={e => onTouch('cancel', e)}>
        <View class="absolute inset-0" style={{ pointerEvents: 'box-none', opacity: a.imageOpacity, translate: [a.dismissX, a.dismissY], scale: dismissScale() }}>
          <View class="absolute inset-0" style={{ pointerEvents: 'box-none', translate: [a.trackX, 0] }}>
            <Each of={visiblePages()} key={at => at}>{at => {
              const item = () => props.items[at()]!, isCurrent = () => at() === state.index(), src = () => sourceOf(item());
              const thumb = () => (isCurrent() && item().src && !item().src.startsWith('resource:') ? item().src : '');
              return <View style={{ position: 'absolute', left: pageSide(at()) * (pageW() + PAGE_GAP), width: pageW(), height: pageH(), alignItems: 'center', justifyContent: 'center', opacity: isCurrent() ? 1 : state.phase() === 'open' ? neighborOpacity : 0 }}>
                <View testID={isCurrent() ? 'image-preview-image' : undefined} accessibilityLabel={isCurrent() ? (item().label || t('filesView.editor.imageAltFallback')) : undefined} role="image" style={{ width: frameOf(item()).size.width, height: frameOf(item()).size.height, overflow: 'hidden', translate: isCurrent() ? [a.imageX, a.imageY] : [0, 0], scale: isCurrent() ? clipScale : 1 }}>
                  <View style={{ ...FILL, scale: isCurrent() ? pictureScale : 1 }}>
                    <If when={item().renderImage} else={<If when={!!src() && !state.failed()[src()]} else={<View class="flex-1 items-center justify-center gap-2"><Icon name="file-image" size={28} color={WHITE} /><Text style={{ color: WHITE, fontSize: 13 }}>{t('chat.fileAttachment.image.loadFailed')}</Text></View>}>
                      <Image src={src()} style={{ ...FILL, objectFit: 'contain' }} fadeDuration={0} onLoad={e => { if (e.size.width > 0 && e.size.height > 0) setState('loaded', prev => ({ ...prev, [src()]: { width: e.size.width, height: e.size.height } })); }} onError={() => setState('failed', prev => ({ ...prev, [src()]: true }))} />
                    </If>}>{render => <View style={FILL}>
                      <If when={!!thumb()}><Image testID="image-preview-transition-thumbnail" src={thumb()} fadeDuration={0} style={{ ...ABS_FILL, objectFit: 'contain', pointerEvents: 'none' }} /></If>
                      <If when={!(isCurrent() && state.transitioning()) || !thumb()}><View style={ABS_FILL}>{render()(isCurrent())}</View></If>
                    </View>}</If>
                  </View>
                </View>
              </View>;
            }}</Each>
          </View>
        </View>
      </View>
      <View class="absolute inset-0" style={{ pointerEvents: 'box-none', opacity: a.backdrop }}>
        <Button testID="image-preview-close" accessibilityLabel={t('dialog.common.actions.close')} class="absolute items-center justify-center" style={{ top: safeArea().top + 8, right: safeArea().right + 12, width: 36, height: 36, borderRadius: 18, backgroundColor: CONTROL_BG }} onPress={() => requestClose('return')}><Icon name="close" size={20} color={WHITE} /></Button>
        <View class="absolute flex-row items-center gap-2" style={{ bottom: safeArea().bottom + 16, left: 0, right: 0, justifyContent: 'center' }}>
          <If when={props.items.length > 1}><View style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 12, backgroundColor: CONTROL_BG }}><Text testID="image-preview-counter" style={{ color: WHITE, fontSize: 12 }}>{`${state.index() + 1} / ${props.items.length}`}</Text></View></If>
          <Button testID="image-preview-zoom-reset" accessibilityLabel={t('chat.toolOutputDialog.image.resetZoomAria')} class="flex-row items-center justify-center gap-1" style={{ paddingHorizontal: 10, height: 28, borderRadius: 14, backgroundColor: CONTROL_BG }} onPress={() => writeTransform(fitted, true)}><Icon name="restart" size={13} color={WHITE} /><Text testID="image-preview-zoom-label" style={{ color: WHITE, fontSize: 12 }}>{`${Math.round(state.scale() * 100)}%`}</Text></Button>
        </View>
      </View>
    </View>
  </Dialog>;
}

/** Fixed-frame thumbnail opening the fullscreen viewer on press; frame height never depends on load state. */
export function NativeContentImage(props: NativeContentImageProps) {
  let root: ViewRef | null = null, closeNotified = false, openToken = 0, closeWaiters: (() => void)[] = [];
  const alive = makeAlive(), [state, setState] = createStore({ viewer: false, closeRequested: false, origin: null as NativeImagePreviewRect | null, failed: false, loadedSrc: '', loadedSize: null as NativeImagePreviewSize | null, gallerySources: [] as readonly GallerySource[], galleryStart: 0 });
  const compact = () => props.compact === true, loaded = () => Boolean(props.src) && state.loadedSrc() === props.src, loadedSize = () => (loaded() ? state.loadedSize() : null);
  const intrinsicSize = (): NativeImagePreviewSize | undefined => validSize(props.intrinsicSize) ?? (props.width && props.width > 0 && props.height && props.height > 0 ? { width: props.width, height: props.height } : loadedSize() ?? undefined);
  const frameW = () => Math.max(1, props.frameWidth ?? (compact() ? 64 : 240)), frameH = () => Math.max(1, props.frameHeight ?? (compact() ? 64 : 160));
  const fittedSize = () => (props.thumbnailPosition === 'left' && !compact() && !state.failed() ? loadedSize() ?? intrinsicSize() : undefined);
  const displayW = () => { const s = fittedSize(); return s ? Math.max(1, Math.min(frameW(), frameH() * s.width / s.height)) : frameW(); };
  const renderable = () => Boolean(props.src || props.renderImage), stillActive = () => props.active !== false && (props.current?.() ?? true);
  const customThumb = () => !!props.renderImage && props.renderImageInThumbnail !== false, showLoading = () => props.showLoadingPlaceholder === true && stillActive() && !customThumb() && !state.failed() && !loaded();
  const ownItem = (): NativeImagePreviewItem => ({ src: props.src, fullSrc: props.fullSrc, label: props.label, intrinsicSize: intrinsicSize(), renderImage: props.renderImage });
  const previewItems = () => state.gallerySources().length ? state.gallerySources().map(s => s.item()) : props.gallery?.length ? props.gallery : [ownItem()];
  const previewIndex = () => state.gallerySources().length ? state.galleryStart() : props.gallery?.length ? nativeImagePreviewClampIndex(props.galleryIndex ?? 0, props.gallery.length) : 0;
  const sourceIdentity = () => { const item = props.gallery?.[props.galleryIndex ?? 0]; return [props.identity ?? '', props.galleryIndex ?? 0, item?.src ?? props.src, item?.fullSrc ?? props.fullSrc ?? ''].join('\n'); };
  const measure = async (): Promise<NativeImagePreviewRect | null> => {
    if (!stillActive() || !renderable() || !root) return null;
    const m = await root.measure();
    return !m || !(m.bounds.size.width > 0) || !(m.bounds.size.height > 0) ? null : nativeImagePreviewSourceRect({ x: m.pagePosition.x, y: m.pagePosition.y, width: m.bounds.size.width, height: m.bounds.size.height }, intrinsicSize(), compact() ? 'cover' : 'contain', props.thumbnailPosition);
  };

  const gallerySource: GallerySource = { get order() { return props.galleryOrder ?? 0; }, eligible: () => props.galleryEligible ?? renderable(), item: ownItem, measure };
  effect(() => { const g = props.messageGallery; g?.add(gallerySource); cleanup(() => { g?.delete(gallerySource); }); });
  const measurePage = (at: number) => { const sources = state.gallerySources(); return sources.length ? (sources[at]?.measure() ?? Promise.resolve(null)) : at === previewIndex() ? measure() : Promise.resolve(null); };
  const openViewer = () => {
    const token = ++openToken;
    void (async () => {
      if (!renderable() || !stillActive()) return;
      const frame = await measure();
      if (!alive() || token !== openToken || !stillActive()) return;
      const sources = props.messageGallery ? [...props.messageGallery].filter(s => s.eligible()).sort((a, b) => a.order - b.order) : [];
      closeNotified = false;
      setState({ gallerySources: sources.includes(gallerySource) ? sources : [], galleryStart: Math.max(0, sources.indexOf(gallerySource)), origin: frame, closeRequested: false, viewer: true });
      props.onOpenChange?.(true);
    })();
  };
  const flushWaiters = () => { for (const resolve of closeWaiters.splice(0)) resolve(); };
  props.retirementOwner?.({ close: () => { openToken += 1; if (!state.viewer()) return Promise.resolve(); setState('closeRequested', true); return new Promise<void>(r => { closeWaiters.push(r); }); } });
  const notifyClosed = () => { if (!closeNotified) { closeNotified = true; props.onOpenChange?.(false); } };
  const viewerClosed = () => { notifyClosed(); setState({ viewer: false, closeRequested: false }); flushWaiters(); props.onClosed?.(); };

  let lastSrc = props.src, lastIdentity = sourceIdentity();
  effect(() => {
    const nextSrc = props.src, key = sourceIdentity();
    untracked(() => {
      if (nextSrc !== lastSrc) { lastSrc = nextSrc; setState({ failed: false, ...(state.loadedSrc() !== nextSrc ? { loadedSrc: '', loadedSize: null } : {}) }); }
      if (key !== lastIdentity) { lastIdentity = key; openToken += 1; }
    });
  });
  cleanup(() => { openToken += 1; flushWaiters(); });

  return <View testID={props.testID} ref={ref => { root = ref; }} disabled={!renderable()} role="imagebutton" accessibilityLabel={props.label || t('filesView.editor.imageAltFallback')} onPress={openViewer} activeStyle={{ opacity: 0.88 }} class={`overflow-hidden ${props.frameClass ?? (fittedSize() ? '' : 'bg-secondary')}`} style={{ width: displayW(), height: frameH(), maxWidth: '100%', borderRadius: props.radius ?? (compact() ? 8 : 16) }}>
    <If when={customThumb()}><View style={FILL}>{props.renderImage ? props.renderImage(false) : null}</View></If>
    <If when={!customThumb() && !!props.src && !state.failed()}>
      <Image src={props.src} fadeDuration={0} style={{ ...FILL, objectFit: compact() ? 'cover' : 'contain', objectPosition: props.thumbnailPosition === 'left' ? 'left center' : 'center' }}
        onLoad={e => { if (props.src) setState({ loadedSrc: props.src, ...(e?.size?.width > 0 && e?.size?.height > 0 ? { loadedSize: { width: e.size.width, height: e.size.height } } : {}) }); }}
        onError={() => setState({ failed: true, loadedSrc: '', loadedSize: null })} />
    </If>
    <If when={!customThumb() && (state.failed() || (!props.src && !props.hidePendingIcon && !showLoading()))}><View class="flex-1 items-center justify-center"><Icon name="file-image" size={compact() ? 20 : 28} /></View></If>
    <If when={showLoading()}><NativeImageLoadingPlaceholder active={stillActive()} /></If>
    <If when={state.viewer()}>
      <NativeImagePreview open={!state.closeRequested()} items={previewItems()} index={previewIndex()} sourceFrame={state.origin()} measureSource={measurePage} active={props.active !== false} current={props.current} identity={sourceIdentity()} testID={props.testID ? `${props.testID}-preview` : undefined} onClosed={viewerClosed} onOpenChange={open => { if (open) { setState('closeRequested', false); return; } setState('closeRequested', true); notifyClosed(); }} />
    </If>
  </View>;
}
