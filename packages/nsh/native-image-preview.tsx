import {
  cleanup,
  computed,
  createAnimatedValue,
  Easing,
  effect,
  Image,
  reduceMotion,
  safeArea,
  signal,
  Text,
  untracked,
  View,
  windowSize,
  type AnimatedNode,
  type AnimatedValue,
  type ViewRef,
} from 'nsh';
import type { GestureResponderEvent, JSX, TouchPoint } from 'nsh/types';
import { Button, Dialog } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { NativeImageLoadingPlaceholder } from './image-loading-placeholder';
import {
  NATIVE_IMAGE_PREVIEW_FADE_DURATION_MS,
  NATIVE_IMAGE_PREVIEW_OPEN_DURATION_MS,
  NATIVE_IMAGE_PREVIEW_RETURN_DURATION_MS,
  nativeImagePreviewClampIndex,
  nativeImagePreviewCloseAnimation,
  nativeImagePreviewFitFrame,
  nativeImagePreviewSourceRect,
  nativeImagePreviewTransition,
  type NativeImagePreviewRect,
  type NativeImagePreviewSize,
} from './native-image-preview-model';
import {
  dragImageViewer, estimateImageViewerVelocity, getImageViewerDismissStyle,
  IMAGE_VIEWER_DISMISS_X_FOLLOW, IMAGE_VIEWER_DOUBLE_TAP_MS, IMAGE_VIEWER_DOUBLE_TAP_SCALE, IMAGE_VIEWER_TAP_MOVE_THRESHOLD,
  IMAGE_VIEWER_VELOCITY_WINDOW_MS, isImageViewerDoubleTap, panImageViewer, pinchImageViewer,
  resolveImageViewerDragRelease, zoomImageViewerAtPoint,
  type ImageViewerDragAxis, type ImageViewerDragFrame, type ImageViewerPointerSample, type ImageViewerTransform,
} from '../ui/src/components/chat/message/imageViewerTransform';

/**
 * One image in the viewer: the caller's already-authorized thumbnail (`src`), an optional
 * already-authorized full-resolution URL (`fullSrc`), or `renderImage` for a native
 * original lease that must never be turned into a URL in JS.
 *
 * `renderImage` receives `fullscreen` and draws into its parent: the card clips it to the fixed
 * thumbnail frame, the viewer gives it the fitted frame. `intrinsicSize` is the metadata size
 * the caller read (`resources.read` width/height); without it the viewer fits the viewport and
 * the renderer's own `contain` decides the picture inside it.
 */
export type NativeImagePreviewItem = {
  /** `''` while a lease-owned original is loading or failed. */
  src: string;
  fullSrc?: string;
  label?: string;
  intrinsicSize?: NativeImagePreviewSize;
  renderImage?: (fullscreen: boolean) => JSX.Element;
};

type GallerySource = {
  order: number;
  eligible: () => boolean;
  item: () => NativeImagePreviewItem;
  measure: () => Promise<NativeImagePreviewRect | null>;
};

export type NativeMessageImageGallery = Set<GallerySource>;

export type NativeImagePreviewProps = {
  /** Shows while true. A user close runs the return animation before `onOpenChange(false)`. */
  open: boolean;
  items: readonly NativeImagePreviewItem[];
  /** The item shown first, and the one to follow while open. Default 0. */
  index?: number;
  /** The thumbnail's page frame when it was pressed: the origin of the opening animation. */
  sourceFrame?: NativeImagePreviewRect | null;
  /** Re-measured on close. `null` (source gone, recycled, unmounted) closes with a fade. */
  measureSource?: (index: number) => Promise<NativeImagePreviewRect | null>;
  /** The owning surface is still active; false closes immediately without animating. */
  active?: boolean;
  /**
   * The presented source identity (`src`/`fullSrc`/item index snapshot). A change while open
   * means the old surface is stale (List cell reuse, file replacement): it closes immediately
   * and never returns to the new source's frame.
   */
  identity?: string;
  /** Live owner fence, re-read at every async boundary: false closes immediately. */
  current?: () => boolean;
  onOpenChange: (open: boolean) => void;
  onIndexChange?: (index: number) => void;
  /** The dialog content left the native tree (or the user dismissed it): nothing is presented. */
  onClosed?: () => void;
  testID?: string;
};

export type NativeContentImageProps = {
  /** Authorized thumbnail URL, or `''` while the caller's owner is still loading or failed. */
  src: string;
  fullSrc?: string;
  label?: string;
  /** Defaults to true. False (page backgrounded, row inactive) closes an open viewer at once. */
  active?: boolean;
  /** Live fence for the owning row/message; read before opening and at every close boundary. */
  current?: () => boolean;
  /** Metadata pixel size (`resources.read` width) — the intrinsic aspect, not the card frame. */
  width?: number;
  /** Metadata pixel size (`resources.read` height) — the intrinsic aspect, not the card frame. */
  height?: number;
  /** Explicit thumbnail content frame width; defaults to 240, or 64 compact. */
  frameWidth?: number;
  /** Fixed thumbnail content frame height; defaults to 160, or 64 compact. Never follows metadata. */
  frameHeight?: number;
  /** Input-attachment size: a 64pt square frame and a tighter radius. */
  compact?: boolean;
  /** Extra caller identity in the source snapshot (lease generation, attachment id). */
  identity?: string;
  /** Draws the image instead of `src`/`fullSrc`; fills its parent. */
  renderImage?: (fullscreen: boolean) => JSX.Element;
  /** False uses the built-in Image for the thumbnail while keeping the native original in the viewer. */
  renderImageInThumbnail?: boolean;
  /** The caller is awaiting a usable source. With a URL, keep the dots until Image reports a decode. */
  showLoadingPlaceholder?: boolean;
  /** Metadata size (`resources.read` width/height), when not passed as `width`/`height`. */
  intrinsicSize?: NativeImagePreviewSize;
  /** Additional images to browse; when given it replaces the single-image list. */
  gallery?: readonly NativeImagePreviewItem[];
  /** Where this card's image sits in `gallery`. Default 0. */
  galleryIndex?: number;
  messageGallery?: NativeMessageImageGallery;
  galleryOrder?: number;
  galleryEligible?: boolean;
  hidePendingIcon?: boolean;
  radius?: number;
  frameClass?: string;
  thumbnailPosition?: 'left' | 'center';
  testID?: string;
  onOpenChange?: (open: boolean) => void;
  /**
   * The native Dialog finished dismissing (not `onOpenChange`, which fires a frame earlier).
   * Resolves only from the platform's completion; a close that finds nothing presented also
   * reports so a retirement cannot hang on a viewer that never opened.
   */
  onClosed?: () => void;
  /**
   * Retrofit for an owner that must retire before releasing a lease or popping its page:
   * `close()` requests the close and resolves on the native Dialog dismissal; it resolves
   * immediately when no viewer is presented. No timer stands in for the completion.
   */
  retirementOwner?: (retirement: { close: () => Promise<void> }) => void;
};

type PreviewPhase = 'closed' | 'open' | 'closing';
type CloseReason = 'return' | 'dismiss' | 'external' | 'inactive' | 'items';

const BLACK = '#000000';
const WHITE = '#ffffff';
const CONTROL_BACKGROUND = 'rgba(0,0,0,0.45)';
const COMPACT_FRAME = 64;
const DEFAULT_FRAME_WIDTH = 240;
const DEFAULT_FRAME_HEIGHT = 160;

const ease = Easing.bezier(0.2, 0, 0, 1);
const zoomEase = Easing.bezier(.22, 1, .36, 1);
const fitted: ImageViewerTransform = { x: 0, y: 0, scale: 1 };
const PAGE_GAP = 16;

/**
 * Fullscreen native viewer. A single touch surface uses WebView's geometry for pan, pinch and
 * edge overflow, so one drag can continue from panning into dismissal or gallery paging.
 */
export function NativeImagePreview(props: NativeImagePreviewProps) {
  const phase = signal<PreviewPhase>('closed');
  // NSH's native Dialog reacts to open prop updates even when the derived value stays true.
  // Only publish a presentation change after the return animation finishes.
  const presented = signal(false);
  // A native original (`renderImage`) is not clipped by the morphing frame. During the source
  // transitions the current page draws its verified thumbnail instead.
  const transitioning = signal(false);
  const index = signal(nativeImagePreviewClampIndex(props.index ?? 0, props.items.length));
  const neighborSide = signal(1);
  const viewport = signal<NativeImagePreviewSize>(windowSize());
  const scale = signal(1);
  const loaded = signal<Record<string, NativeImagePreviewSize>>({});
  const failed = signal<Record<string, boolean>>({});
  const backdrop = createAnimatedValue(1);
  const imageOpacity = createAnimatedValue(1);
  const trackX = createAnimatedValue(0), dismissX = createAnimatedValue(0), dismissY = createAnimatedValue(0);
  const imageX = createAnimatedValue(0), imageY = createAnimatedValue(0), imageScale = createAnimatedValue(1);
  // The current page is its own clip. Scaling the clip per axis and the picture back by the
  // inverse keeps the picture uniform while its visible area morphs into a cropped thumbnail.
  const cropX = createAnimatedValue(1), cropY = createAnimatedValue(1), unit = createAnimatedValue(1);
  const clipScale: [AnimatedNode, AnimatedNode] = [imageScale.mul(cropX), imageScale.mul(cropY)];
  const pictureScale: [AnimatedNode, AnimatedNode] = [unit.div(cropX), unit.div(cropY)];
  const neighborOpacity = dismissY.interpolate({ inputRange: [-24, 0, 24], outputRange: [0, 1, 0], extrapolate: 'clamp' });
  let transform = fitted;
  let settle = 0;
  let settling = false;
  /** The page a running settle lands on: a new touch commits it instead of snapping back. */
  let pendingIndex = 0;
  let lastDrag: ImageViewerDragFrame | null = null;
  let lastTap: ImageViewerPointerSample | null = null;
  let suppressPress = false;
  let gesture: { id: number; start: ImageViewerPointerSample; transform: ImageViewerTransform; axis: ImageViewerDragAxis;
    samples: ImageViewerPointerSample[]; suppressTap: boolean; moved: boolean } | null = null;
  let pinch: { distance: number; midpoint: { x: number; y: number }; transform: ImageViewerTransform } | null = null;

  let epoch = 0;
  let tapTimer: ReturnType<typeof setTimeout> | undefined;
  /** A presentation is open (or opening): its native dismissal still owes an `onClosed`. */
  let dismissalPending = false;
  let dialogContent: ViewRef | null = null;
  let settleToken = 0;
  let disposed = false;

  /** Fires once per presentation, from a real dismissal or a proven "not in the tree". */
  const settleDismissal = () => {
    if (!dismissalPending) return;
    dismissalPending = false;
    props.onClosed?.();
  };

  /**
   * `Dialog.onClose` only reports user dismissals (Escape, backdrop, swipe); a dialog the app
   * removes itself never calls it. The content view leaving the native tree is the provable
   * completion for that path, so poll its `measure()` (null once it is not in the tree) instead
   * of resolving on a timer. The loop stops on unmount, a new presentation or a phase change.
   */
  const settleWhenGone = () => {
    if (!dismissalPending) return;
    const token = ++settleToken;
    const poll = () => {
      if (disposed || token !== settleToken || !dismissalPending || phase() !== 'closed') return;
      const node = dialogContent;
      if (!node) { settleDismissal(); return; }
      void node.measure().then(measured => {
        if (disposed || token !== settleToken || !dismissalPending || phase() !== 'closed') return;
        if (!measured) { settleDismissal(); return; }
        setTimeout(poll, 16);
      }, () => {
        if (disposed || token !== settleToken) return;
        settleDismissal();
      });
    };
    setTimeout(poll, 0);
  };

  const itemAt = (at: number): NativeImagePreviewItem | null => props.items[at] ?? null;
  const current = (): NativeImagePreviewItem | null => itemAt(nativeImagePreviewClampIndex(index(), props.items.length));
  const pageWidth = (): number => Math.max(1, viewport().width);
  const pageHeight = (): number => Math.max(1, viewport().height);
  const ownerCurrent = (): boolean => props.current?.() ?? true;
  const stillCurrent = (): boolean => props.active !== false && ownerCurrent();

  const sourceOf = (item: NativeImagePreviewItem | null): string => (item ? item.fullSrc || item.src || '' : '');
  const naturalOf = (item: NativeImagePreviewItem | null): NativeImagePreviewSize | null => {
    if (!item) return null;
    if (item.intrinsicSize && item.intrinsicSize.width > 0 && item.intrinsicSize.height > 0) return item.intrinsicSize;
    return loaded()[sourceOf(item)] ?? null;
  };
  const frameOf = (item: NativeImagePreviewItem | null) => nativeImagePreviewFitFrame(naturalOf(item) ?? viewport(), viewport());
  const geometry = computed(() => ({ image: frameOf(current()).size, viewport: viewport() }));
  const center = () => ({ x: pageWidth() / 2, y: pageHeight() / 2 });
  const wrapIndex = (at: number) => (at + props.items.length) % props.items.length;
  const visiblePages = () => {
    const at = index();
    if (props.items.length <= 1) return props.items.length ? [at] : [];
    if (props.items.length === 2) return [at, wrapIndex(at + 1)];
    return [wrapIndex(at - 1), at, wrapIndex(at + 1)];
  };
  const pageSide = (at: number) => at === index() ? 0 : props.items.length === 2 ? neighborSide() : at === wrapIndex(index() + 1) ? 1 : -1;

  const clearTap = () => {
    if (tapTimer !== undefined) clearTimeout(tapTimer);
    tapTimer = undefined;
  };

  const dismissScale = () => {
    const height = pageHeight();
    const limit = height * .45 / .65;
    return dismissY.interpolate({
      inputRange: [0, limit],
      outputRange: [1, getImageViewerDismissStyle(limit, height).scale], extrapolate: 'clamp',
    });
  };
  const writeTransform = (next: ImageViewerTransform, animate = false) => {
    const previous = transform;
    transform = next;
    scale.set(next.scale);
    for (const [value, target, before] of [[imageX, next.x, previous.x], [imageY, next.y, previous.y], [imageScale, next.scale, previous.scale]] as const) {
      if (target === before) continue;
      if (animate && !reduceMotion()) void value.timing(target, { duration: 180, easing: zoomEase });
      else value.set(target);
    }
  };
  const resetZoom = () => writeTransform(fitted, true);
  const writeDrag = (frame?: ImageViewerDragFrame) => {
    lastDrag = frame ?? null;
    const x = frame?.galleryX ?? 0;
    if (x !== 0) neighborSide.set(x > 0 ? -1 : 1);
    trackX.set(x);
    dismissX.set(frame?.dismissX ?? 0);
    dismissY.set(frame?.dismissY ?? 0);
    backdrop.set(frame?.backdropOpacity ?? 1);
  };
  const selectIndex = (next: number) => {
    if (next === index()) return;
    clearTap();
    lastTap = null;
    index.set(next);
    writeTransform(fitted);
    writeDrag();
    cropX.set(1);
    cropY.set(1);
    imageOpacity.set(1);
    props.onIndexChange?.(next);
  };

  const finishClose = (notify: boolean) => {
    clearTap();
    settle++;
    settling = false;
    gesture = null;
    pinch = null;
    lastTap = null;
    suppressPress = false;
    // UIKit can still paint the dialog while it removes its controller. Keep the final
    // transform in place until it is gone. The next opening initializes a fresh frame.
    phase.set('closed');
    presented.set(false);
    settleWhenGone();
    if (notify) props.onOpenChange(false);
  };

  /** A fence lost (owner gone, surface inactive, empty gallery): nothing may outlive the authority. */
  const closeImmediately = (notify: boolean) => {
    epoch += 1;
    if (phase() === 'closed') return;
    finishClose(notify);
  };

  const startOpen = () => {
    if (props.items.length === 0) return;
    epoch += 1;
    dismissalPending = true;
    const next = nativeImagePreviewClampIndex(props.index ?? 0, props.items.length);
    index.set(next);
    transform = fitted;
    scale.set(1);
    const from = props.sourceFrame
      ? nativeImagePreviewTransition(naturalOf(itemAt(next)), viewport(), props.sourceFrame)
      : null;
    const motion = !reduceMotion();
    const token = epoch;
    transitioning.set(motion && !!from);
    imageX.set(motion ? from?.x ?? 0 : 0);
    imageY.set(motion ? from?.y ?? 0 : 0);
    imageScale.set(motion ? from?.scale ?? 1 : 1);
    cropX.set(motion ? from?.cropX ?? 1 : 1);
    cropY.set(motion ? from?.cropY ?? 1 : 1);
    writeDrag();
    backdrop.set(motion ? 0 : 1);
    imageOpacity.set(motion && !from ? 0 : 1);
    phase.set('open');
    presented.set(true);
    if (!motion) return;
    const timing = { duration: from ? NATIVE_IMAGE_PREVIEW_OPEN_DURATION_MS : NATIVE_IMAGE_PREVIEW_FADE_DURATION_MS, easing: ease };
    void backdrop.timing(1, timing);
    if (from) {
      void Promise.all(([[imageX, 0], [imageY, 0], [imageScale, 1], [cropX, 1], [cropY, 1]] as const).map(([value, target]) => value.timing(target, timing)))
        .then(() => { if (token === epoch && phase() === 'open') transitioning.set(false); });
    } else void imageOpacity.timing(1, timing);
  };

  const requestClose = (reason: CloseReason) => {
    if (phase() !== 'open') return;
    if (!stillCurrent()) {
      closeImmediately(true);
      return;
    }
    const token = (epoch += 1);
    clearTap();
    phase.set('closing');
    // Swap to the clippable thumbnail before measuring, so it is drawn by the first return frame.
    if (!reduceMotion()) transitioning.set(true);
    void (async () => {
      const measured = (reason === 'return' || reason === 'dismiss') && props.measureSource
        ? await props.measureSource(index()).catch(() => null)
        : null;
      if (token !== epoch || phase() !== 'closing') return;
      const from = measured ? nativeImagePreviewTransition(naturalOf(current()), viewport(), measured) : null;
      const animation = nativeImagePreviewCloseAnimation(from, reduceMotion());
      if (animation === 'source' && from) {
        const timing = { duration: NATIVE_IMAGE_PREVIEW_RETURN_DURATION_MS, easing: ease };
        // The clip lands on the thumbnail's exact crop. The last frames only blend in its rounded corners.
        const handoff = { delay: timing.duration - 60, duration: 60, easing: ease };
        await Promise.all([backdrop.timing(0, timing), imageX.timing(from.x, timing), imageY.timing(from.y, timing),
          imageScale.timing(from.scale, timing), cropX.timing(from.cropX, timing), cropY.timing(from.cropY, timing),
          dismissX.timing(0, timing), dismissY.timing(0, timing), trackX.timing(0, timing), imageOpacity.timing(0, handoff)]);
      } else {
        const timing = { duration: NATIVE_IMAGE_PREVIEW_FADE_DURATION_MS, easing: ease };
        await Promise.all([backdrop.timing(0, timing), imageOpacity.timing(0, timing)]);
      }
      if (token !== epoch || phase() !== 'closing') return;
      if (!stillCurrent()) {
        closeImmediately(true);
        return;
      }
      finishClose(true);
    })();
  };

  const tapImage = (point: ImageViewerPointerSample) => {
    if (isImageViewerDoubleTap(lastTap, point)) {
      clearTap();
      lastTap = null;
      if (transform.scale > 1.01) resetZoom();
      else writeTransform(zoomImageViewerAtPoint(transform, IMAGE_VIEWER_DOUBLE_TAP_SCALE, point, center(), geometry()), true);
      return;
    }
    clearTap();
    lastTap = point;
    tapTimer = setTimeout(() => {
      tapTimer = undefined;
      lastTap = null;
      requestClose('return');
    }, IMAGE_VIEWER_DOUBLE_TAP_MS);
  };

  const settleDrag = (direction = 0, velocity: { x: number; y: number } = { x: 0, y: 0 }) => {
    const token = ++settle;
    const destination = wrapIndex(index() + direction);
    const target = -direction * (pageWidth() + PAGE_GAP);
    if (reduceMotion()) { selectIndex(destination); writeDrag(); return; }
    // WebView's critically damped spring (Motion `visualDuration` 0.32 / 0.26, bounce 0). It
    // starts at the finger's release speed, only toward the target, so a fling never stalls.
    const root = 2 * Math.PI / ((destination === index() ? .32 : .26) * 1.2);
    const spring = (value: AnimatedValue, to: number, from: number, speed = 0) => value.spring(to, {
      stiffness: root * root, damping: 2 * root, mass: 1,
      velocity: speed * (to - from) > 0 ? speed * 1000 : 0,
    });
    const frame = lastDrag;
    settling = true;
    pendingIndex = destination;
    void Promise.all([
      spring(trackX, target, frame?.galleryX ?? 0, velocity.x),
      spring(dismissX, 0, frame?.dismissX ?? 0, velocity.x * IMAGE_VIEWER_DISMISS_X_FOLLOW),
      spring(dismissY, 0, frame?.dismissY ?? 0, velocity.y),
      spring(backdrop, 1, frame?.backdropOpacity ?? 1),
    ]).then(() => {
      if (token !== settle || phase() !== 'open') return;
      settling = false;
      selectIndex(destination);
      writeDrag();
    });
  };

  const sample = (touch: TouchPoint): ImageViewerPointerSample => ({ x: touch.pageX, y: touch.pageY, time: touch.timestamp });
  const pair = (touches: TouchPoint[]) => {
    const a = sample(touches[0]), b = sample(touches[1]);
    return { distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), midpoint: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  };
  const startDrag = (touch: TouchPoint, suppressTap = false) => {
    const start = sample(touch);
    gesture = { id: touch.identifier, start, transform, axis: null, samples: [start], suppressTap, moved: false };
  };
  const touchStart = (event: GestureResponderEvent) => {
    if (phase() !== 'open') return;
    clearTap();
    if (settling) { settle++; settling = false; selectIndex(pendingIndex); writeDrag(); }
    if (event.touches.length === 1) { suppressPress = false; startDrag(event.touches[0]); }
    else if (event.touches.length === 2) {
      gesture = null;
      lastTap = null;
      suppressPress = true;
      writeDrag();
      pinch = { ...pair(event.touches), transform };
    }
  };
  const dragTo = (point: ImageViewerPointerSample) => {
    if (!gesture) return null;
    const delta = { x: point.x - gesture.start.x, y: point.y - gesture.start.y };
    gesture.moved ||= Math.hypot(delta.x, delta.y) > IMAGE_VIEWER_TAP_MOVE_THRESHOLD;
    suppressPress ||= gesture.moved;
    if (gesture.suppressTap) { writeTransform(panImageViewer(gesture.transform, delta, geometry())); return null; }
    const frame = dragImageViewer(gesture.transform, delta, geometry(), gesture.axis, props.items.length > 1);
    gesture.axis = frame.axis;
    writeTransform(frame.transform);
    writeDrag(frame);
    return frame;
  };
  const touchMove = (event: GestureResponderEvent) => {
    if (phase() !== 'open') return;
    if (pinch && event.touches.length >= 2) {
      const next = pair(event.touches);
      writeTransform(pinchImageViewer(pinch.transform, pinch.midpoint, next.midpoint,
        pinch.transform.scale * next.distance / pinch.distance, center(), geometry()));
    } else if (gesture) {
      const touch = event.touches.find(touch => touch.identifier === gesture?.id);
      if (!touch) return;
      const point = sample(touch);
      gesture.samples.push(point);
      while (gesture.samples.length > 2 && point.time - gesture.samples[0].time > IMAGE_VIEWER_VELOCITY_WINDOW_MS) gesture.samples.shift();
      // Like WebView, follow from the first move: a zoomed picture pans 1:1 at once, and a fitted
      // one stays put until the shared axis threshold decides the drag.
      dragTo(point);
    }
  };
  const touchEnd = (event: GestureResponderEvent, cancelled = false) => {
    if (phase() !== 'open') return;
    if (cancelled) { gesture = null; pinch = null; lastTap = null; suppressPress = true; settleDrag(); return; }
    if (pinch && event.touches.length === 1) startDrag(event.touches[0], true);
    if (event.touches.length < 2) pinch = null;
    if (!gesture) return;
    const touch = event.changedTouches.find(touch => touch.identifier === gesture?.id);
    if (!touch) return;
    const point = sample(touch);
    if (!gesture.moved && !gesture.suppressTap && Math.hypot(point.x - gesture.start.x, point.y - gesture.start.y) <= IMAGE_VIEWER_TAP_MOVE_THRESHOLD) {
      gesture = null;
      return;
    }
    const frame = dragTo(point);
    const finished = gesture;
    gesture = null;
    lastTap = null;
    if (!frame) return;
    const velocity = estimateImageViewerVelocity([...finished.samples, point]);
    const action = resolveImageViewerDragRelease(frame, velocity, viewport());
    if (action === 'close') requestClose('dismiss');
    else settleDrag(action === 'next' ? 1 : action === 'previous' ? -1 : 0, velocity);
  };

  effect(() => {
    const requested = props.open === true;
    const active = props.active !== false;
    const length = props.items.length;
    untracked(() => {
      if (!requested) {
        if (phase() === 'open') requestClose('external');
        return;
      }
      if (!active || length === 0) {
        if (phase() === 'closed') {
          dismissalPending = true;
          settleWhenGone();
          props.onOpenChange(false);
        } else closeImmediately(true);
        return;
      }
      if (phase() === 'closed') startOpen();
    });
  });

  effect(() => {
    const requested = props.index;
    const length = props.items.length;
    untracked(() => {
      if (phase() === 'closed' || requested === undefined) return;
      selectIndex(nativeImagePreviewClampIndex(requested, length));
    });
  });

  // A changed source identity while open means the old surface is stale: close it at once.
  // Comparing the value (not merely "the effect ran") keeps a late metadata render from closing.
  let lastIdentity = props.identity;
  effect(() => {
    const identity = props.identity;
    untracked(() => {
      if (identity === undefined || identity === lastIdentity) return;
      lastIdentity = identity;
      if (phase() === 'closed') return;
      closeImmediately(true);
    });
  });

  effect(() => {
    const length = props.items.length;
    untracked(() => {
      if (phase() === 'closed') return;
      if (length === 0) {
        closeImmediately(true);
        return;
      }
      selectIndex(nativeImagePreviewClampIndex(index(), length));
    });
  });

  cleanup(() => {
    disposed = true;
    epoch += 1;
    settleToken += 1;
    clearTap();
  });

  // A preview mounted already closed (the owner closed it before its first frame) still owes
  // the completion proof: its dialog content is not in the tree.
  if (props.open !== true) {
    dismissalPending = true;
    settleWhenGone();
  }

  const insets = () => safeArea();
  return <Dialog
    testID={props.testID ?? 'image-preview'}
    presentation="fullScreen"
    android={{ statusBarTranslucent: true }}
    open={presented()}
    animation="none"
    closeOnSwipe={false}
    closeOnBackdropPress={false}
    closeOnEscape={false}
    onCancel={() => requestClose('return')}
    onClose={() => settleDismissal()}
    class="flex-1">
    <View ref={ref => { dialogContent = ref; }} style={{ flex: 1 }}
      onLayout={event => {
        const width = event.bounds.size.width, height = event.bounds.size.height;
        if (width > 0 && height > 0 && (width !== viewport().width || height !== viewport().height)) {
          viewport.set({ width, height });
        }
      }}>
      <View class="absolute inset-0" style={{ backgroundColor: BLACK, opacity: backdrop }} />
      <View
        testID="image-preview-pager"
        class="flex-1 overflow-hidden"
        onPress={event => { if (phase() === 'open' && !suppressPress) tapImage({ ...event.position, time: Date.now() }); }}
        onStartShouldSetResponder={() => phase() === 'open'} onResponderGrant={() => true}
        onResponderTerminationRequest={() => false}
        onTouchStart={touchStart} onTouchMove={touchMove} onTouchEnd={touchEnd}
        onTouchCancel={event => touchEnd(event, true)} onResponderTerminate={event => touchEnd(event, true)}>
        <View class="absolute inset-0" style={{ pointerEvents: 'box-none', opacity: imageOpacity, translate: [dismissX, dismissY], scale: dismissScale() }}>
          <View class="absolute inset-0" style={{ pointerEvents: 'box-none', translate: [trackX, 0] }}>
          <Each of={visiblePages()} key={at => at}>{position => {
            const at = position;
            const item = () => itemAt(at())!;
            // A dismiss drag scales the whole track: neighbors stay out of its shrinking frame.
            return <View style={{ position: 'absolute', left: pageSide(at()) * (pageWidth() + PAGE_GAP), width: pageWidth(), height: pageHeight(), alignItems: 'center', justifyContent: 'center',
              opacity: at() === index() ? 1 : phase() === 'open' ? neighborOpacity : 0 }}>
                <View
                  testID={at() === index() ? 'image-preview-image' : undefined}
                  accessibilityLabel={at() === index() ? (item().label || t('filesView.editor.imageAltFallback')) : undefined}
                  role="image"
                  style={{
                    width: frameOf(item()).size.width, height: frameOf(item()).size.height, overflow: 'hidden',
                    translate: at() === index() ? [imageX, imageY] : [0, 0],
                    scale: at() === index() ? clipScale : 1,
                  }}>
                  <View style={{ width: '100%', height: '100%', scale: at() === index() ? pictureScale : 1 }}>
                    <PageBody
                      item={item()}
                      fullscreen={at() === index()}
                      transitioning={at() === index() && transitioning()}
                      source={sourceOf(item())}
                      failed={!!failed()[sourceOf(item())]}
                      onLoad={size => loaded.set({ ...loaded(), [sourceOf(item())]: size })}
                      onError={() => failed.set({ ...failed(), [sourceOf(item())]: true })} />
                  </View>
                </View>
            </View>;
          }}</Each>
          </View>
        </View>
      </View>
      <View class="absolute inset-0" style={{ pointerEvents: 'box-none', opacity: backdrop }}>
        <Button
          testID="image-preview-close"
          accessibilityLabel={t('dialog.common.actions.close')}
          class="absolute items-center justify-center"
          style={{ top: insets().top + 8, right: insets().right + 12, width: 36, height: 36, borderRadius: 18, backgroundColor: CONTROL_BACKGROUND }}
          onPress={() => requestClose('return')}>
          <Icon name="close" size={20} color={WHITE} />
        </Button>
        <View class="absolute flex-row items-center gap-2" style={{ bottom: insets().bottom + 16, left: 0, right: 0, justifyContent: 'center' }}>
          <If when={props.items.length > 1}>
            <View style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 12, backgroundColor: CONTROL_BACKGROUND }}>
              <Text testID="image-preview-counter" style={{ color: WHITE, fontSize: 12 }}>{`${index() + 1} / ${props.items.length}`}</Text>
            </View>
          </If>
          <Button
            testID="image-preview-zoom-reset"
            accessibilityLabel={t('chat.toolOutputDialog.image.resetZoomAria')}
            class="flex-row items-center justify-center gap-1"
            style={{ paddingHorizontal: 10, height: 28, borderRadius: 14, backgroundColor: CONTROL_BACKGROUND }}
            onPress={resetZoom}>
            <Icon name="restart" size={13} color={WHITE} />
            <Text testID="image-preview-zoom-label" style={{ color: WHITE, fontSize: 12 }}>{`${Math.round(scale() * 100)}%`}</Text>
          </Button>
        </View>
      </View>
    </View>
  </Dialog>;
}

/** The verified thumbnail URL a plain `Image` can draw; `resource:` sources need their native renderer. */
const transitionThumbnail = (item: NativeImagePreviewItem): string => (item.src && !item.src.startsWith('resource:') ? item.src : '');

function PageBody(props: {
  item: NativeImagePreviewItem;
  fullscreen: boolean;
  transitioning: boolean;
  source: string;
  failed: boolean;
  onLoad: (size: NativeImagePreviewSize) => void;
  onError: () => void;
}) {
  const thumbnail = () => (props.fullscreen ? transitionThumbnail(props.item) : '');
  return <If when={props.item.renderImage} else={<If when={!!props.source && !props.failed} else={
    <View class="flex-1 items-center justify-center gap-2">
      <Icon name="file-image" size={28} color={WHITE} />
      <Text style={{ color: WHITE, fontSize: 13 }}>{t('chat.fileAttachment.image.loadFailed')}</Text>
    </View>}>
    <Image src={props.source} style={{ width: '100%', height: '100%', objectFit: 'contain' }} fadeDuration={0}
      onLoad={event => {
        if (event.size.width > 0 && event.size.height > 0) props.onLoad({ width: event.size.width, height: event.size.height });
      }} onError={props.onError} />
  </If>}>{render => <View style={{ width: '100%', height: '100%' }}>
    {/* Stays decoded beneath the original, so swapping in for a transition never flashes. */}
    <If when={!!thumbnail()}><Image testID="image-preview-transition-thumbnail" src={thumbnail()} fadeDuration={0}
      style={{ position: 'absolute', width: '100%', height: '100%', objectFit: 'contain', pointerEvents: 'none' }} /></If>
    <If when={!props.transitioning || !thumbnail()}>
      <View style={{ position: 'absolute', width: '100%', height: '100%' }}>{render()(props.fullscreen)}</View>
    </If>
  </View>}</If>;
}

/**
 * A fixed-frame thumbnail that opens the fullscreen viewer on press. The frame never depends on
 * load state, so a row's height cannot change when the bitmap arrives or fails; the caller's
 * owner keeps retry/loading labels.
 */
export function NativeContentImage(props: NativeContentImageProps) {
  let root: ViewRef | null = null;
  const viewer = signal(false);
  const closeRequested = signal(false);
  const origin = signal<NativeImagePreviewRect | null>(null);
  const failed = signal(false);
  const loadedSrc = signal('');
  const loadedSize = signal<NativeImagePreviewSize | null>(null);
  const gallerySources = signal<readonly GallerySource[]>([]);
  const galleryStart = signal(0);
  let closeNotified = false;
  let closeWaiters: (() => void)[] = [];
  /** Invalidates a measurement that has not yet mounted the viewer. */
  let openToken = 0;
  let alive = true;

  const compact = (): boolean => props.compact === true;
  const currentLoaded = (): boolean => Boolean(props.src) && loadedSrc() === props.src;
  const currentLoadedSize = (): NativeImagePreviewSize | null => currentLoaded() ? loadedSize() : null;
  const intrinsicSize = (): NativeImagePreviewSize | undefined => {
    if (props.intrinsicSize && props.intrinsicSize.width > 0 && props.intrinsicSize.height > 0) return props.intrinsicSize;
    if (props.width && props.width > 0 && props.height && props.height > 0) {
      return { width: props.width, height: props.height };
    }
    return currentLoadedSize() ?? undefined;
  };
  const frameWidth = (): number => Math.max(1, props.frameWidth ?? (compact() ? COMPACT_FRAME : DEFAULT_FRAME_WIDTH));
  // A message frame is fixed at 160pt like the Web contentFrame: late metadata never resizes it.
  const frameHeight = (): number => Math.max(1, props.frameHeight ?? (compact() ? COMPACT_FRAME : DEFAULT_FRAME_HEIGHT));
  // A left-aligned message picture keeps the fixed height; its frame narrows to the decoded aspect.
  const fittedSize = () => props.thumbnailPosition === 'left' && !compact() && !failed() ? currentLoadedSize() ?? intrinsicSize() : undefined;
  const displayWidth = (): number => {
    const size = fittedSize();
    return size ? Math.max(1, Math.min(frameWidth(), frameHeight() * size.width / size.height)) : frameWidth();
  };
  const imageLabel = (): string => props.label || t('filesView.editor.imageAltFallback');
  const renderable = (): boolean => Boolean(props.src) || Boolean(props.renderImage);
  const stillActive = (): boolean => props.active !== false && (props.current?.() ?? true);
  const customThumbnail = () => !!props.renderImage && props.renderImageInThumbnail !== false;
  const showLoading = () => props.showLoadingPlaceholder === true && stillActive() && !customThumbnail() && !failed() && !currentLoaded();

  const ownItem = (): NativeImagePreviewItem => ({
    src: props.src,
    fullSrc: props.fullSrc,
    label: props.label,
    intrinsicSize: intrinsicSize(),
    renderImage: props.renderImage,
  });
  const previewItems = (): readonly NativeImagePreviewItem[] => (
    gallerySources().length ? gallerySources().map(source => source.item())
      : props.gallery && props.gallery.length > 0 ? props.gallery : [ownItem()]
  );
  const previewIndex = (): number => (
    gallerySources().length ? galleryStart() : props.gallery && props.gallery.length > 0
      ? nativeImagePreviewClampIndex(props.galleryIndex ?? 0, props.gallery.length)
      : 0
  );
  /**
   * Source identity, not metadata: a reused List cell or a replaced file changes it and closes
   * the old surface; a late width/height for the same source does not.
   */
  const sourceIdentity = (): string => {
    const item = props.gallery?.[props.galleryIndex ?? 0];
    return [props.identity ?? '', props.galleryIndex ?? 0, item?.src ?? props.src, item?.fullSrc ?? props.fullSrc ?? ''].join('\n');
  };

  /**
   * The source transition rect: the letterboxed picture inside a message frame (contain) or
   * the cropped frame itself (compact cover). Unknown dimensions return null, a fade.
   */
  const measure = async (): Promise<NativeImagePreviewRect | null> => {
    if (!stillActive() || !renderable()) return null;
    const node = root;
    if (!node) return null;
    const measured = await node.measure();
    if (!measured || !(measured.bounds.size.width > 0) || !(measured.bounds.size.height > 0)) return null;
    return nativeImagePreviewSourceRect({
      x: measured.pagePosition.x,
      y: measured.pagePosition.y,
      width: measured.bounds.size.width,
      height: measured.bounds.size.height,
    }, intrinsicSize(), compact() ? 'cover' : 'contain', props.thumbnailPosition);
  };

  const gallerySource: GallerySource = {
    get order() { return props.galleryOrder ?? 0; },
    eligible: () => props.galleryEligible ?? renderable(), item: ownItem, measure,
  };
  effect(() => {
    const gallery = props.messageGallery;
    gallery?.add(gallerySource);
    cleanup(() => { gallery?.delete(gallerySource); });
  });
  const measurePage = (at: number) => {
    const sources = gallerySources();
    if (sources.length) return sources[at]?.measure() ?? Promise.resolve(null);
    return at === previewIndex() ? measure() : Promise.resolve(null);
  };

  const openViewer = () => {
    const token = ++openToken;
    void (async () => {
      if (!renderable() || !stillActive()) return;
      const frame = await measure();
      if (!alive || token !== openToken || !stillActive()) return;
      const sources = props.messageGallery
        ? [...props.messageGallery].filter(source => source.eligible()).sort((a, b) => a.order - b.order) : [];
      gallerySources.set(sources.includes(gallerySource) ? sources : []);
      galleryStart.set(Math.max(0, sources.indexOf(gallerySource)));
      origin.set(frame);
      closeNotified = false;
      closeRequested.set(false);
      viewer.set(true);
      props.onOpenChange?.(true);
    })();
  };

  /**
   * Whoever retires the owner awaits this. Only "no open request at all" resolves at once:
   * `viewer()` true means a dialog may already have been dispatched, so the promise waits for
   * the preview's proven dismissal (content left the tree) even if it never reported opening.
   */
  const closeViewer = (): Promise<void> => {
    // Cancelling the measurement makes "no viewer yet" a proof that nothing will present.
    openToken += 1;
    if (!viewer()) return Promise.resolve();
    closeRequested.set(true);
    return new Promise<void>(resolve => { closeWaiters = [...closeWaiters, resolve]; });
  };

  props.retirementOwner?.({ close: closeViewer });

  const notifyClosed = () => {
    if (closeNotified) return;
    closeNotified = true;
    props.onOpenChange?.(false);
  };

  const viewerClosed = () => {
    // UIKit can finish dismissing before the JS close notification reaches this owner.
    notifyClosed();
    viewer.set(false);
    closeRequested.set(false);
    const waiting = closeWaiters;
    closeWaiters = [];
    waiting.forEach(resolve => resolve());
    props.onClosed?.();
  };

  let lastSrc = props.src;
  effect(() => {
    const nextSrc = props.src;
    untracked(() => {
      if (nextSrc === lastSrc) return;
      lastSrc = nextSrc;
      failed.set(false);
      if (loadedSrc() !== nextSrc) { loadedSrc.set(''); loadedSize.set(null); }
    });
  });

  let lastIdentity = sourceIdentity();
  effect(() => {
    const key = sourceIdentity();
    untracked(() => {
      if (key === lastIdentity) return;
      lastIdentity = key;
      // A measure that has not presented yet belongs to the previous source: abort it.
      openToken += 1;
    });
  });

  cleanup(() => {
    alive = false;
    openToken += 1;
    const waiting = closeWaiters;
    closeWaiters = [];
    waiting.forEach(resolve => resolve());
  });

  return <View
    testID={props.testID}
    ref={ref => { root = ref; }}
    disabled={!renderable()}
    role="imagebutton"
    accessibilityLabel={imageLabel()}
    onPress={openViewer}
    activeStyle={{ opacity: 0.88 }}
    class={`overflow-hidden ${props.frameClass ?? (fittedSize() ? '' : 'bg-secondary')}`}
    style={{ width: displayWidth(), height: frameHeight(), maxWidth: '100%', borderRadius: props.radius ?? (compact() ? 8 : 16) }}>
    <If when={customThumbnail()}>
      <View style={{ width: '100%', height: '100%' }}>{props.renderImage ? props.renderImage(false) : null}</View>
    </If>
    <If when={!customThumbnail() && !!props.src && !failed()}>
      <Image
        src={props.src}
        style={{ width: '100%', height: '100%', objectFit: compact() ? 'cover' : 'contain', objectPosition: props.thumbnailPosition === 'left' ? 'left center' : 'center' }}
        fadeDuration={0}
        onLoad={event => {
          const src = props.src;
          if (!src) return;
          loadedSrc.set(src);
          if (event?.size?.width > 0 && event?.size?.height > 0) loadedSize.set({ width: event.size.width, height: event.size.height });
        }}
        onError={() => { failed.set(true); loadedSrc.set(''); loadedSize.set(null); }} />
    </If>
    <If when={!customThumbnail() && (failed() || (!props.src && !props.hidePendingIcon && !showLoading()))}>
      <View class="flex-1 items-center justify-center">
        <Icon name="file-image" size={compact() ? 20 : 28} />
      </View>
    </If>
    <If when={showLoading()}><NativeImageLoadingPlaceholder active={stillActive()} /></If>
    <If when={viewer()}>
      <NativeImagePreview
        open={!closeRequested()}
        items={previewItems()}
        index={previewIndex()}
        sourceFrame={origin()}
        measureSource={measurePage}
        active={props.active !== false}
        current={props.current}
        identity={sourceIdentity()}
        testID={props.testID ? `${props.testID}-preview` : undefined}
        onClosed={viewerClosed}
        onOpenChange={open => {
          if (open) {
            closeRequested.set(false);
            return;
          }
          // Keep the native dialog mounted until its dismissal completion reports `onClosed`.
          closeRequested.set(true);
          notifyClosed();
        }} />
    </If>
  </View>;
}
