import {
  cleanup,
  computed,
  createAnimatedValue,
  Easing,
  effect,
  Image,
  keymap,
  platform,
  reduceMotion,
  safeArea,
  Scroll,
  Text,
  untracked,
  Video,
  View,
  windowSize,
  type AnimatedNode,
  type AnimatedValue,
  type KeyEvent,
  type PinchEvent,
  type VideoRef,
  type ViewRef,
  type ViewStyle,
  type WheelEvent,
} from 'nsh';
import { colorScheme } from './appearance-colors';
import { hasMacGlass, androidGlassFinish } from './glass-surface';
import type { GestureResponderEvent, JSX, TouchPoint } from 'nsh/types';
import { Button, Dialog } from 'nsh/base';
import { windowsCaption } from './windows-caption';
import { createStore } from './kit/store';
import {
  forgetDesktopImageLoaded,
  getDesktopLoadedImageSize,
  hasDesktopLoadedImage,
  markDesktopImageLoaded,
} from './desktop-image-cache';
import { Icon } from './Icon';
import { t } from './i18n';
import { showNativeImageCopyMenu } from './native-image-copy';
import { NativeImageLoadingPlaceholder } from './image-loading-placeholder';
import {
  MOBILE_MEDIA_CIRCLE_BG,
  MOBILE_MEDIA_CIRCLE_SIZE,
  MOBILE_MEDIA_HIT_SIZE,
  NativeMediaSaveButton,
} from './native-media-save';
import type { NativeMediaSaveHandler } from './native-media-save-core';
import {
  createNativeImagePreviewWheelState,
  NATIVE_IMAGE_PREVIEW_FADE_DURATION_MS,
  NATIVE_IMAGE_PREVIEW_OPEN_DURATION_MS,
  NATIVE_IMAGE_PREVIEW_RETURN_DURATION_MS,
  nativeImagePreviewClampIndex,
  nativeImagePreviewCloseAnimation,
  nativeImagePreviewFitFrame,
  nativeImagePreviewFormatTime,
  nativeImagePreviewPointInFrame,
  nativeImagePreviewSourceRect,
  nativeImagePreviewTransition,
  nativeImagePreviewWheelAction,
  nativeImagePreviewZoomStep,
  type NativeImagePreviewRect,
  type NativeImagePreviewSize,
} from './native-image-preview-model';
import {
  dragImageViewer,
  estimateImageViewerVelocity,
  getImageViewerDismissStyle,
  IMAGE_VIEWER_DISMISS_X_FOLLOW,
  IMAGE_VIEWER_DOUBLE_TAP_MS,
  IMAGE_VIEWER_DOUBLE_TAP_SCALE,
  IMAGE_VIEWER_MAX_SCALE,
  IMAGE_VIEWER_TAP_MOVE_THRESHOLD,
  IMAGE_VIEWER_VELOCITY_WINDOW_MS,
  isImageViewerDoubleTap,
  panImageViewer,
  pinchImageViewer,
  resolveImageViewerDragRelease,
  zoomImageViewerAtPoint,
  type ImageViewerDragAxis,
  type ImageViewerDragFrame,
  type ImageViewerPointerSample,
  type ImageViewerTransform,
} from '../ui/src/components/chat/message/imageViewerTransform';

export type NativePreviewVideoControlsState = {
  playable: boolean;
  playing: boolean;
  muted: boolean;
  buffering: boolean;
  currentTime: number;
  duration: number;
  togglePlay?: () => void;
  seek?: (seconds: number) => void;
  toggleMute?: () => void;
  openNative?: () => void;
};

/** One media item in the fullscreen gallery: image (URL/lease slot), video, or audio (inline `<Video>` or custom slot). */
export type NativeImagePreviewItem = {
  src: string;
  fullSrc?: string;
  label?: string;
  intrinsicSize?: NativeImagePreviewSize;
  renderImage?: (fullscreen: boolean, reportSize: (size: NativeImagePreviewSize) => void) => JSX.Element;
  kind?: 'image' | 'video' | 'audio';
  videoSrc?: string;
  audioSrc?: string;
  posterSrc?: string;
  thumbSrc?: string;
  renderVideo?: (active: boolean, reportControls: (next: NativePreviewVideoControlsState | null) => void) => JSX.Element;
  renderAudio?: (active: boolean, reportControls: (next: NativePreviewVideoControlsState | null) => void) => JSX.Element;
  onOpenExternal?: () => void;
  /** Optional download/save action rendered in the viewer toolbar with circular progress feedback. */
  save?: NativeMediaSaveHandler;
  /** Stable identity key for save state isolation across gallery slides. */
  saveKey?: string;
};

export type NativeGallerySnapshot = {
  items: readonly NativeImagePreviewItem[];
  index: number;
  measureSource?: (index: number) => Promise<NativeImagePreviewRect | null>;
};

export type NativeGallerySource = {
  key?: string;
  order: number;
  eligible: () => boolean;
  item: () => NativeImagePreviewItem;
  measure: () => Promise<NativeImagePreviewRect | null>;
};

export type NativeMessageImageGallery = Set<NativeGallerySource> & {
  resolveSnapshot?: (source: NativeGallerySource) => NativeGallerySnapshot | null;
};

export type NativeImagePreviewProps = {
  open: boolean;
  items: readonly NativeImagePreviewItem[];
  index?: number;
  sourceFrame?: NativeImagePreviewRect | null;
  measureSource?: (index: number) => Promise<NativeImagePreviewRect | null>;
  active?: boolean;
  identity?: string;
  current?: () => boolean;
  onOpenChange: (open: boolean) => void;
  onIndexChange?: (index: number) => void;
  onClosed?: () => void;
  testID?: string;
};

export type NativeContentImageProps = {
  src: string;
  fullSrc?: string;
  label?: string;
  active?: boolean;
  current?: () => boolean;
  width?: number;
  height?: number;
  intrinsicSize?: NativeImagePreviewSize;
  frameWidth?: number;
  maxFrameWidth?: number;
  frameHeight?: number;
  compact?: boolean;
  gallery?: readonly NativeImagePreviewItem[];
  galleryIndex?: number;
  messageGallery?: NativeMessageImageGallery;
  galleryKey?: string;
  galleryOrder?: number;
  galleryEligible?: boolean;
  identity?: string;
  renderImage?: (fullscreen: boolean) => JSX.Element;
  renderImageInThumbnail?: boolean;
  showLoadingPlaceholder?: boolean;
  hidePendingIcon?: boolean;
  radius?: number;
  frameClass?: string;
  frameStyle?: ViewStyle;
  thumbnailPosition?: 'left' | 'center';
  testID?: string;
  save?: NativeMediaSaveHandler;
  saveKey?: string;
  onOpenChange?: (open: boolean) => void;
  onClosed?: () => void;
  retirementOwner?: (retirement: { close: () => Promise<void> }) => void;
};

type DragState = {
  id: number;
  start: ImageViewerPointerSample;
  transform: ImageViewerTransform;
  axis: ImageViewerDragAxis;
  samples: ImageViewerPointerSample[];
  suppressTap: boolean;
  moved: boolean;
};

const WHITE = '#ffffff';
const WHITE_MUTED = 'rgba(255, 255, 255, 0.72)';
const PAGE_GAP = 20;
const FILL = { width: '100%', height: '100%' } as const;
const ABS_FILL = { position: 'absolute', ...FILL } as const;
const ease = Easing.bezier(0.2, 0, 0, 1);
const zoomEase = Easing.bezier(0.22, 1, 0.36, 1);
const fitted: ImageViewerTransform = { x: 0, y: 0, scale: 1 };
const ANIM_INIT = { backdrop: 1, imageOpacity: 1, trackX: 0, dismissX: 0, dismissY: 0, imageX: 0, imageY: 0, imageScale: 1, cropX: 1, cropY: 1, unit: 1 } as const;
type AnimKey = keyof typeof ANIM_INIT;

const sampleTouch = (tp: TouchPoint): ImageViewerPointerSample => ({ x: tp.pageX, y: tp.pageY, time: tp.timestamp });
const touchPair = (ts: TouchPoint[]) => {
  const p0 = sampleTouch(ts[0]);
  const p1 = sampleTouch(ts[1]);
  return { distance: Math.max(1, Math.hypot(p0.x - p1.x, p0.y - p1.y)), midpoint: { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 } };
};
const validSize = (s?: NativeImagePreviewSize | null) => (s && s.width > 0 && s.height > 0 ? s : null);
const makeTimer = () => {
  let id: ReturnType<typeof setTimeout> | undefined;
  const clear = () => { if (id !== undefined) { clearTimeout(id); id = undefined; } };
  cleanup(clear);
  return { clear, schedule: (fn: () => void, ms: number) => { clear(); id = setTimeout(() => { id = undefined; fn(); }, ms); } };
};
const makeAlive = () => { let live = true; cleanup(() => { live = false; }); return () => live; };
const morphPatch = (t?: { x: number; y: number; scale: number; cropX: number; cropY: number } | null) => ({
  imageX: t?.x ?? 0,
  imageY: t?.y ?? 0,
  imageScale: t?.scale ?? 1,
  cropX: t?.cropX ?? 1,
  cropY: t?.cropY ?? 1,
});

/**
 * Atmospheric dark Liquid Glass chrome for the fullscreen media gallery.
 * Uses native Apple Liquid Glass (`glassEffect: 'regular' | 'clear'`) on macOS/iOS 26+,
 * frosted dark glass on Windows/Linux, and static blur-free elevated surfaces on Android.
 */
function mediaViewerGlassSurface(radius: number, variant: 'regular' | 'clear' = 'regular'): ViewStyle {
  const isApple = hasMacGlass() || platform.os === 'ios';
  return platform.os !== 'android'
    ? isApple
      ? {
          borderRadius: radius,
          borderCurve: 'continuous',
          glassEffect: variant,
          glassTintColor: variant === 'regular' ? 'rgba(20, 22, 30, 0.56)' : 'rgba(18, 20, 28, 0.40)',
          backdropFilter: variant === 'regular' ? 'blur(28px) saturate(1.6)' : 'blur(20px) saturate(1.4)',
          backgroundColor: 'rgba(18, 20, 28, 0.24)',
          borderWidth: 0.5,
          borderColor: 'rgba(255, 255, 255, 0.20)',
          borderTopColor: 'rgba(255, 255, 255, 0.30)',
          boxShadow: '0 10px 30px rgba(0, 0, 0, 0.44)',
        }
      : {
          borderRadius: radius,
          backdropFilter: variant === 'regular' ? 'blur(24px) saturate(1.45)' : 'blur(18px) saturate(1.3)',
          backgroundColor: variant === 'regular' ? 'rgba(20, 22, 28, 0.76)' : 'rgba(20, 22, 28, 0.60)',
          backgroundImage: 'linear-gradient(180deg, rgba(255, 255, 255, 0.11) 0%, rgba(255, 255, 255, 0.02) 44%, rgba(0, 0, 0, 0.08) 100%)',
          borderWidth: 0.75,
          borderColor: 'rgba(255, 255, 255, 0.18)',
          borderTopColor: 'rgba(255, 255, 255, 0.28)',
          boxShadow: '0 10px 28px rgba(0, 0, 0, 0.42)',
        }
    : {
        borderRadius: radius,
        glassEffect: 'none',
        backdropFilter: 'none',
        backgroundColor: variant === 'regular' ? 'rgba(24, 26, 34, 0.92)' : 'rgba(20, 22, 28, 0.86)',
        borderWidth: 0.75,
        borderColor: 'rgba(255, 255, 255, 0.16)',
        borderTopColor: 'rgba(255, 255, 255, 0.26)',
        ...androidGlassFinish(),
      };
}

function mediaViewerGlassHoverStyle(): ViewStyle {
  const isApple = hasMacGlass() || platform.os === 'ios';
  return isApple
    ? {
        glassTintColor: 'rgba(255, 255, 255, 0.22)',
        backgroundColor: 'rgba(255, 255, 255, 0.14)',
        borderColor: 'rgba(255, 255, 255, 0.34)',
      }
    : {
        backgroundColor: 'rgba(255, 255, 255, 0.16)',
        borderColor: 'rgba(255, 255, 255, 0.32)',
      };
}

const mediaViewerGlassTransition: ViewStyle = {
  transitionProperty: 'background-color, border-color, opacity, transform',
  transitionDuration: 150,
  transitionTimingFunction: 'ease-out',
};

const mediaViewerOrbActive: ViewStyle = {
  transform: [{ scale: 0.94 }],
  opacity: 0.9,
};

const mediaViewerPillItemHover: ViewStyle = {
  backgroundColor: 'rgba(255, 255, 255, 0.15)',
};

const mediaViewerPillItemActive: ViewStyle = {
  backgroundColor: 'rgba(255, 255, 255, 0.22)',
  transform: [{ scale: 0.94 }],
};

/** Built-in inline `<Video>` player slide for direct HTTPS/data/desktop-file video sources. */
function DirectGalleryVideoSlide(props: {
  src: string;
  poster?: string;
  label?: string;
  active: () => boolean;
  onOpenExternal?: () => void;
  reportControls: (next: NativePreviewVideoControlsState | null) => void;
}) {
  let videoRef: VideoRef | null = null;
  const [st, setSt] = createStore({
    paused: false,
    muted: false,
    buffering: true,
    ready: false,
    failed: false,
    currentTime: 0,
    duration: 0,
  });

  const togglePlay = () => {
    if (st.failed()) return;
    if (st.duration() > 0 && st.currentTime() >= st.duration() - 0.15 && st.paused()) {
      videoRef?.seek(0);
      setSt({ currentTime: 0, paused: false });
      return;
    }
    setSt('paused', prev => !prev);
  };
  const seek = (seconds: number) => {
    const clamped = Math.max(0, st.duration() > 0 ? Math.min(st.duration(), seconds) : seconds);
    videoRef?.seek(clamped);
    setSt('currentTime', clamped);
  };
  const toggleMute = () => setSt('muted', prev => !prev);

  effect(() => {
    if (!props.active()) {
      untracked(() => {
        if (!st.paused()) setSt('paused', true);
      });
      return;
    }
    props.reportControls({
      playable: !st.failed(),
      playing: !st.paused(),
      muted: st.muted(),
      buffering: st.buffering(),
      currentTime: st.currentTime(),
      duration: st.duration(),
      togglePlay,
      seek,
      toggleMute,
      openNative: props.onOpenExternal,
    });
  });

  cleanup(() => {
    if (props.active()) props.reportControls(null);
  });

  return (
    <View
      testID="media-preview-video-stage"
      style={{
        ...FILL,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'rgba(10, 11, 16, 0.92)',
        borderRadius: platform.desktop ? 14 : 10,
        ...(platform.os !== 'android' ? { borderCurve: 'continuous' as const } : {}),
        overflow: 'hidden',
        borderWidth: 0.5,
        borderColor: 'rgba(255, 255, 255, 0.12)',
      }}
    >
      <If
        when={!st.failed()}
        else={
          <View style={{ alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 }}>
            <View
              style={{
                width: 60,
                height: 60,
                borderRadius: 30,
                alignItems: 'center',
                justifyContent: 'center',
                ...mediaViewerGlassSurface(30, 'clear'),
              }}
            >
              <Icon name="file-video" size={28} color={WHITE} />
            </View>
            <Text style={{ color: WHITE, fontSize: 14, fontWeight: '500', textAlign: 'center' }}>
              {props.label || t('filesView.error.readFileFailed')}
            </Text>
            <If when={!!props.onOpenExternal}>
              <Button
                testID="media-preview-video-external"
                style={{
                  height: 38,
                  paddingHorizontal: 16,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 8,
                  ...mediaViewerGlassSurface(19, 'regular'),
                  ...mediaViewerGlassTransition,
                }}
                hoverStyle={mediaViewerGlassHoverStyle()}
                activeStyle={mediaViewerOrbActive}
                onPress={() => props.onOpenExternal?.()}
              >
                <Icon name="external-link" size={15} color={WHITE} />
                <Text style={{ color: WHITE, fontSize: 13, fontWeight: '500' }}>
                  {t('filesView.binary.openSystemApp')}
                </Text>
              </Button>
            </If>
          </View>
        }
      >
        <Video
          ref={node => { videoRef = node; }}
          src={props.src}
          poster={props.poster}
          paused={!props.active() || st.paused()}
          muted={st.muted()}
          controls={false}
          progressUpdateInterval={200}
          style={{ ...FILL, objectFit: 'contain' }}
          onLoad={e => {
            setSt({ ready: true, buffering: false, failed: false, duration: Number.isFinite(e.duration) ? e.duration : 0 });
          }}
          onProgress={e => {
            setSt({
              currentTime: Number.isFinite(e.currentTime) ? e.currentTime : 0,
              ...(Number.isFinite(e.duration) && e.duration > 0 ? { duration: e.duration } : {}),
              buffering: false,
            });
          }}
          onBuffer={e => setSt('buffering', e.isBuffering)}
          onEnd={() => setSt('paused', true)}
          onError={() => setSt({ failed: true, buffering: false, paused: true })}
        />
        <If when={st.paused() && !st.buffering() && props.active()}>
          <View style={{ ...ABS_FILL, alignItems: 'center', justifyContent: 'center', pointerEvents: 'box-none' }}>
            <Button
              testID="media-preview-video-center-play"
              accessibilityLabel={t('mobile.files.media.playAria')}
              style={{
                width: 68,
                height: 68,
                alignItems: 'center',
                justifyContent: 'center',
                ...mediaViewerGlassSurface(34, 'regular'),
                ...mediaViewerGlassTransition,
              }}
              hoverStyle={mediaViewerGlassHoverStyle()}
              activeStyle={mediaViewerOrbActive}
              onPress={togglePlay}
            >
              <Icon name="play" size={28} color={WHITE} />
            </Button>
          </View>
        </If>
      </If>
    </View>
  );
}

/** Built-in inline audio player slide (mp3/m4a/wav/...) backed by `<Video>` audio playback. */
function DirectGalleryAudioSlide(props: {
  src: string;
  label?: string;
  active: () => boolean;
  onOpenExternal?: () => void;
  reportControls: (next: NativePreviewVideoControlsState | null) => void;
}) {
  let audioRef: VideoRef | null = null;
  const [st, setSt] = createStore({
    paused: false,
    muted: false,
    buffering: true,
    ready: false,
    failed: false,
    currentTime: 0,
    duration: 0,
  });

  const togglePlay = () => {
    if (st.failed()) return;
    if (st.duration() > 0 && st.currentTime() >= st.duration() - 0.15 && st.paused()) {
      audioRef?.seek(0);
      setSt({ currentTime: 0, paused: false });
      return;
    }
    setSt('paused', prev => !prev);
  };
  const seek = (seconds: number) => {
    const clamped = Math.max(0, st.duration() > 0 ? Math.min(st.duration(), seconds) : seconds);
    audioRef?.seek(clamped);
    setSt('currentTime', clamped);
  };
  const toggleMute = () => setSt('muted', prev => !prev);

  effect(() => {
    if (!props.active()) {
      untracked(() => {
        if (!st.paused()) setSt('paused', true);
      });
      return;
    }
    props.reportControls({
      playable: !st.failed(),
      playing: !st.paused(),
      muted: st.muted(),
      buffering: st.buffering(),
      currentTime: st.currentTime(),
      duration: st.duration(),
      togglePlay,
      seek,
      toggleMute,
      openNative: props.onOpenExternal,
    });
  });

  cleanup(() => {
    if (props.active()) props.reportControls(null);
  });

  return (
    <View
      testID="media-preview-audio-stage"
      style={{
        ...FILL,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 16,
        padding: 24,
      }}
    >
      <If when={!st.failed()}>
        <Video
          ref={node => { audioRef = node; }}
          src={props.src}
          paused={!props.active() || st.paused()}
          muted={st.muted()}
          controls={false}
          progressUpdateInterval={200}
          style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }}
          onLoad={e => {
            setSt({ ready: true, buffering: false, failed: false, duration: Number.isFinite(e.duration) ? e.duration : 0 });
          }}
          onProgress={e => {
            setSt({
              currentTime: Number.isFinite(e.currentTime) ? e.currentTime : 0,
              ...(Number.isFinite(e.duration) && e.duration > 0 ? { duration: e.duration } : {}),
              buffering: false,
            });
          }}
          onBuffer={e => setSt('buffering', e.isBuffering)}
          onEnd={() => setSt('paused', true)}
          onError={() => setSt({ failed: true, buffering: false, paused: true })}
        />
      </If>

      <Button
        testID="media-preview-audio-center-play"
        accessibilityLabel={st.paused() ? t('mobile.files.media.playAria') : t('chat.goal.action.pause')}
        disabled={st.failed() && !props.onOpenExternal}
        style={{
          width: 72,
          height: 72,
          borderRadius: 36,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: 'rgba(255, 255, 255, 0.14)',
          ...mediaViewerGlassTransition,
        }}
        activeStyle={{ transform: [{ scale: 0.94 }], opacity: 0.88 }}
        onPress={() => {
          if (st.failed()) props.onOpenExternal?.();
          else togglePlay();
        }}
      >
        <Icon name={st.failed() ? 'file-music' : st.paused() ? 'play' : 'pause'} size={28} color={WHITE} />
      </Button>

      <Text style={{ color: WHITE, fontSize: 15, fontWeight: '600', textAlign: 'center', numberOfLines: 2 }}>
        {props.label || t('mobile.files.media.playAria')}
      </Text>

      <If when={!st.failed() && st.duration() > 0}>
        <Text style={{ color: WHITE_MUTED, fontSize: 13, fontWeight: '500', fontVariant: ['tabular-nums'] }}>
          {`${nativeImagePreviewFormatTime(st.currentTime())} / ${nativeImagePreviewFormatTime(st.duration())}`}
        </Text>
      </If>
    </View>
  );
}

/** Fullscreen native media gallery (images, videos, audio) with dedicated desktop Liquid Glass HUD and compact mobile WebView-parity controls. */
export function NativeImagePreview(props: NativeImagePreviewProps) {
  // NSH's native Dialog reacts to open prop updates even when the derived value stays true.
  // Only publish a presentation change after the return animation finishes.
  const [state, setState] = createStore({
    phase: 'closed' as 'closed' | 'open' | 'closing',
    presented: false,
    transitioning: false,
    index: nativeImagePreviewClampIndex(props.index ?? 0, props.items.length),
    neighborSide: 1,
    viewport: windowSize() as NativeImagePreviewSize,
    scale: 1,
    loaded: {} as Record<string, NativeImagePreviewSize>,
    failed: {} as Record<string, boolean>,
    videoControls: null as NativePreviewVideoControlsState | null,
    scrubWidth: 160,
  });
  const alive = makeAlive();
  const tapTimer = makeTimer();
  const pollTimer = makeTimer();
  const wheelState = createNativeImagePreviewWheelState();

  // Scaling the clip per axis and the picture back by the inverse keeps the picture uniform during crop morphs.
  const a = Object.fromEntries(Object.entries(ANIM_INIT).map(([k, v]) => [k, createAnimatedValue(v)])) as Record<AnimKey, AnimatedValue>;
  const setAnim = (patch: Partial<Record<AnimKey, number>>) => {
    for (const [k, v] of Object.entries(patch) as [AnimKey, number][]) a[k].set(v);
  };
  const timeAnim = (patch: Partial<Record<AnimKey, number>>, timing: { duration: number; easing: typeof ease; delay?: number }) =>
    Promise.all((Object.entries(patch) as [AnimKey, number][]).map(([k, v]) => a[k].timing(v, timing)));
  const clipScale: [AnimatedNode, AnimatedNode] = [a.imageScale.mul(a.cropX), a.imageScale.mul(a.cropY)];
  const pictureScale: [AnimatedNode, AnimatedNode] = [a.unit.div(a.cropX), a.unit.div(a.cropY)];
  const neighborOpacity = a.dismissY.interpolate({ inputRange: [-24, 0, 24], outputRange: [0, 1, 0], extrapolate: 'clamp' });

  let transform = fitted;
  let settle = 0;
  let settling = false;
  let pendingIndex = 0;
  let epoch = 0;
  let settleToken = 0;
  let suppressPress = false;
  let dismissalPending = false;
  let lastDrag: ImageViewerDragFrame | null = null;
  let lastTap: ImageViewerPointerSample | null = null;
  let gesture: DragState | null = null;
  let dialogContent: ViewRef | null = null;
  let pinch: { distance: number; midpoint: { x: number; y: number }; transform: ImageViewerTransform } | null = null;

  const settleDismissal = () => { if (dismissalPending) { dismissalPending = false; props.onClosed?.(); } };
  // Poll dialogContent.measure() for programmatic removal since Dialog.onClose only reports user dismissals.
  const settleWhenGone = () => {
    if (!dismissalPending) return;
    const token = ++settleToken;
    const ok = () => alive() && token === settleToken && dismissalPending && state.phase() === 'closed';
    const poll = () => {
      if (!ok()) return;
      if (!dialogContent) { settleDismissal(); return; }
      void dialogContent.measure().then(m => {
        if (ok()) { if (!m) settleDismissal(); else pollTimer.schedule(poll, 16); }
      }, () => { if (alive() && token === settleToken) settleDismissal(); });
    };
    pollTimer.schedule(poll, 0);
  };

  const pageW = () => Math.max(1, state.viewport().width);
  const pageH = () => Math.max(1, state.viewport().height);
  const desktop = () => platform.desktop === true;
  const wideLayout = () => pageW() >= 640;
  const showFilmstrip = () => desktop() && props.items.length > 1 && pageH() >= 420;
  const stillCurrent = () => props.active !== false && (props.current?.() ?? true);
  const sourceOf = (item: NativeImagePreviewItem | null) => (item ? item.fullSrc || item.src || '' : '');
  const isVideoItem = (item: NativeImagePreviewItem | null) => item?.kind === 'video';
  const isAudioItem = (item: NativeImagePreviewItem | null) => item?.kind === 'audio';
  const isMediaItem = (item: NativeImagePreviewItem | null) => isVideoItem(item) || isAudioItem(item);
  const clamped = (at = state.index()) => nativeImagePreviewClampIndex(at, props.items.length);
  const currentItem = computed(() => props.items[clamped()] ?? null);
  // Lazy gallery slides share an empty src until their resource is read.
  const sizeKey = (item: NativeImagePreviewItem) => sourceOf(item) || item.saveKey;
  const naturalOf = (item: NativeImagePreviewItem | null) => {
    if (!item) return null;
    const key = sizeKey(item);
    return validSize(item.intrinsicSize) ?? (key ? state.loaded()[key] : null) ?? null;
  };
  const reportSize = (item: NativeImagePreviewItem, size: NativeImagePreviewSize) => {
    const key = sizeKey(item);
    if (!key || !validSize(size) || validSize(item.intrinsicSize)) return;
    setState('loaded', prev => prev[key]?.width === size.width && prev[key]?.height === size.height
      ? prev : { ...prev, [key]: { width: size.width, height: size.height } });
  };
  const frameOf = (item: NativeImagePreviewItem | null) => {
    if (isAudioItem(item)) {
      const horizPad = wideLayout() ? 156 : 32;
      const box = {
        width: Math.min(460, Math.max(240, pageW() - horizPad)),
        height: Math.min(280, Math.max(180, pageH() - 200)),
      };
      return nativeImagePreviewFitFrame(box, box);
    }
    if (isVideoItem(item)) {
      const horizPad = wideLayout() ? 156 : 24;
      const vertPad = showFilmstrip() ? 220 : desktop() ? 176 : 148;
      const box = {
        width: Math.max(220, pageW() - horizPad),
        height: Math.max(180, pageH() - vertPad),
      };
      const aspect = validSize(item?.intrinsicSize) ?? { width: 16, height: 9 };
      return nativeImagePreviewFitFrame(aspect, box);
    }
    if (desktop()) {
      const horizPad = wideLayout() ? 168 : 48;
      const vertPad = showFilmstrip() ? 216 : 152;
      const box = {
        width: Math.max(200, pageW() - horizPad),
        height: Math.max(160, pageH() - vertPad),
      };
      return nativeImagePreviewFitFrame(naturalOf(item) ?? box, box);
    }
    return nativeImagePreviewFitFrame(naturalOf(item) ?? state.viewport(), state.viewport());
  };
  const geometry = computed(() => ({ image: frameOf(currentItem()).size, viewport: state.viewport() }));
  const center = () => ({ x: pageW() / 2, y: pageH() / 2 });
  const wrapIndex = (at: number) => (props.items.length > 0 ? ((at % props.items.length) + props.items.length) % props.items.length : 0);
  const visiblePages = () => {
    const at = state.index();
    const len = props.items.length;
    return len <= 1 ? (len ? [at] : []) : len === 2 ? [at, wrapIndex(at + 1)] : [wrapIndex(at - 1), at, wrapIndex(at + 1)];
  };
  const pageSide = (at: number) => (at === state.index() ? 0 : props.items.length === 2 ? state.neighborSide() : at === wrapIndex(state.index() + 1) ? 1 : -1);
  const dismissScale = () => {
    const h = pageH();
    const limit = h * 0.45 / 0.65;
    return a.dismissY.interpolate({ inputRange: [0, limit], outputRange: [1, getImageViewerDismissStyle(limit, h).scale], extrapolate: 'clamp' });
  };

  const writeTransform = (next: ImageViewerTransform, animate = false) => {
    const prev = transform;
    transform = next;
    setState('scale', next.scale);
    for (const [val, to, from] of [[a.imageX, next.x, prev.x], [a.imageY, next.y, prev.y], [a.imageScale, next.scale, prev.scale]] as const) {
      if (to !== from) {
        if (animate && !reduceMotion()) void val.timing(to, { duration: 180, easing: zoomEase });
        else val.set(to);
      }
    }
  };
  const writeDrag = (frame?: ImageViewerDragFrame) => {
    lastDrag = frame ?? null;
    const x = frame?.galleryX ?? 0;
    if (x !== 0) setState('neighborSide', x > 0 ? -1 : 1);
    setAnim({ trackX: x, dismissX: frame?.dismissX ?? 0, dismissY: frame?.dismissY ?? 0, backdrop: frame?.backdropOpacity ?? 1 });
  };
  const selectIndex = (next: number) => {
    if (next === state.index()) return;
    tapTimer.clear();
    lastTap = null;
    setState({ index: next, videoControls: null });
    writeTransform(fitted);
    writeDrag();
    setAnim({ cropX: 1, cropY: 1, imageOpacity: 1 });
    props.onIndexChange?.(next);
  };
  const stepGallery = (direction: -1 | 1) => {
    if (state.phase() !== 'open' || props.items.length <= 1) return;
    if (settling) {
      settle += 1;
      settling = false;
      selectIndex(pendingIndex);
      writeDrag();
    }
    setState('neighborSide', direction);
    settleDrag(direction);
  };
  const jumpToIndex = (targetIndex: number) => {
    if (state.phase() !== 'open' || props.items.length <= 1) return;
    const next = clamped(targetIndex);
    if (next === state.index()) return;
    if (next === wrapIndex(state.index() + 1)) {
      stepGallery(1);
      return;
    }
    if (next === wrapIndex(state.index() - 1)) {
      stepGallery(-1);
      return;
    }
    if (settling) {
      settle += 1;
      settling = false;
    }
    selectIndex(next);
  };
  const zoomByStep = (direction: 'in' | 'out') => {
    if (state.phase() !== 'open' || isMediaItem(currentItem())) return;
    const nextScale = nativeImagePreviewZoomStep(transform.scale, direction, 1, IMAGE_VIEWER_MAX_SCALE);
    writeTransform(zoomImageViewerAtPoint(transform, nextScale, center(), center(), geometry()), true);
  };

  const finishClose = (notify: boolean) => {
    tapTimer.clear();
    settle++;
    settling = false;
    gesture = pinch = lastTap = null;
    suppressPress = false;
    // UIKit can still paint the dialog while removing its controller; keep the final transform until gone.
    setState({ phase: 'closed', presented: false, videoControls: null });
    settleWhenGone();
    if (notify) props.onOpenChange(false);
  };
  const closeImmediately = (notify: boolean) => { epoch += 1; if (state.phase() !== 'closed') finishClose(notify); };
  const transitionFor = (at: number, rect?: NativeImagePreviewRect | null) => {
    const item = props.items[at] ?? null;
    if (isMediaItem(item)) return null;
    return rect ? nativeImagePreviewTransition(naturalOf(item), state.viewport(), rect) : null;
  };

  const startOpen = () => {
    if (!props.items.length) return;
    const token = ++epoch;
    const next = clamped(props.index ?? 0);
    const motion = !reduceMotion();
    const from = transitionFor(next, props.sourceFrame);
    dismissalPending = true;
    transform = fitted;
    setAnim({ ...(motion ? morphPatch(from) : morphPatch()), backdrop: motion ? 0 : 1, imageOpacity: motion && !from ? 0 : 1 });
    writeDrag();
    setState({ index: next, scale: 1, videoControls: null, transitioning: motion && !!from, phase: 'open', presented: true });
    if (!motion) return;
    const timing = { duration: from ? NATIVE_IMAGE_PREVIEW_OPEN_DURATION_MS : NATIVE_IMAGE_PREVIEW_FADE_DURATION_MS, easing: ease };
    void a.backdrop.timing(1, timing);
    if (from) void timeAnim(morphPatch(), timing).then(() => { if (token === epoch && state.phase() === 'open') setState('transitioning', false); });
    else void a.imageOpacity.timing(1, timing);
  };

  const requestClose = (reason: 'return' | 'dismiss' | 'external') => {
    if (state.phase() !== 'open') return;
    if (!stillCurrent()) { closeImmediately(true); return; }
    const token = ++epoch;
    tapTimer.clear();
    setState({ phase: 'closing', ...(reduceMotion() ? {} : { transitioning: true }) });
    void (async () => {
      const measured = (reason === 'return' || reason === 'dismiss') && props.measureSource
        ? await props.measureSource(state.index()).catch(() => null)
        : null;
      if (token !== epoch || state.phase() !== 'closing') return;
      const from = transitionFor(clamped(), measured);
      if (nativeImagePreviewCloseAnimation(from, reduceMotion()) === 'source' && from) {
        const timing = { duration: NATIVE_IMAGE_PREVIEW_RETURN_DURATION_MS, easing: ease };
        await Promise.all([
          timeAnim({ backdrop: 0, ...morphPatch(from), dismissX: 0, dismissY: 0, trackX: 0 }, timing),
          a.imageOpacity.timing(0, { delay: timing.duration - 60, duration: 60, easing: ease }),
        ]);
      } else {
        await timeAnim({ backdrop: 0, imageOpacity: 0 }, { duration: NATIVE_IMAGE_PREVIEW_FADE_DURATION_MS, easing: ease });
      }
      if (token === epoch && state.phase() === 'closing') {
        if (!stillCurrent()) closeImmediately(true);
        else finishClose(true);
      }
    })();
  };

  const settleDrag = (direction = 0, velocity = { x: 0, y: 0 }) => {
    const token = ++settle;
    const dest = wrapIndex(state.index() + direction);
    const target = -direction * (pageW() + PAGE_GAP);
    if (reduceMotion()) { selectIndex(dest); writeDrag(); return; }
    const root = 2 * Math.PI / ((dest === state.index() ? 0.32 : 0.26) * 1.2);
    const f = lastDrag;
    const spring = (v: AnimatedValue, to: number, from: number, speed = 0) =>
      v.spring(to, { stiffness: root * root, damping: 2 * root, mass: 1, velocity: speed * (to - from) > 0 ? speed * 1000 : 0 });
    settling = true;
    pendingIndex = dest;
    void Promise.all([
      spring(a.trackX, target, f?.galleryX ?? 0, velocity.x),
      spring(a.dismissX, 0, f?.dismissX ?? 0, velocity.x * IMAGE_VIEWER_DISMISS_X_FOLLOW),
      spring(a.dismissY, 0, f?.dismissY ?? 0, velocity.y),
      spring(a.backdrop, 1, f?.backdropOpacity ?? 1),
    ]).then(() => {
      if (token === settle && state.phase() === 'open') {
        settling = false;
        selectIndex(dest);
        writeDrag();
      }
    });
  };

  const startDrag = (touch: TouchPoint, suppressTap = false) => {
    const start = sampleTouch(touch);
    gesture = { id: touch.identifier, start, transform, axis: null, samples: [start], suppressTap, moved: false };
  };
  const dragTo = (point: ImageViewerPointerSample, activeDrag: DragState | null) => {
    if (!activeDrag) return null;
    const delta = { x: point.x - activeDrag.start.x, y: point.y - activeDrag.start.y };
    activeDrag.moved ||= Math.hypot(delta.x, delta.y) > IMAGE_VIEWER_TAP_MOVE_THRESHOLD;
    suppressPress ||= activeDrag.moved;
    if (activeDrag.suppressTap && !isMediaItem(currentItem())) {
      writeTransform(panImageViewer(activeDrag.transform, delta, geometry()));
      return null;
    }
    const frame = dragImageViewer(
      isMediaItem(currentItem()) ? fitted : activeDrag.transform,
      delta,
      geometry(),
      activeDrag.axis,
      props.items.length > 1,
    );
    activeDrag.axis = frame.axis;
    if (!isMediaItem(currentItem())) writeTransform(frame.transform);
    writeDrag(frame);
    return frame;
  };

  const finishDragRelease = (point: ImageViewerPointerSample, activeDrag: DragState) => {
    const frame = dragTo(point, activeDrag);
    if (!frame) return;
    const velocity = estimateImageViewerVelocity(activeDrag.samples);
    const action = resolveImageViewerDragRelease(frame, velocity, state.viewport());
    if (action === 'close') requestClose('dismiss');
    else if (action === 'next' || action === 'previous') settleDrag(action === 'next' ? 1 : -1, velocity);
    else if (frame.galleryX !== 0 || frame.dismissY !== 0) settleDrag(0, velocity);
    else writeDrag();
  };

  const onTouch = (kind: 'start' | 'move' | 'end' | 'cancel', e: GestureResponderEvent) => {
    if (state.phase() !== 'open') return;
    if (kind === 'start') {
      tapTimer.clear();
      if (settling) { settle++; settling = false; selectIndex(pendingIndex); writeDrag(); }
      if (e.touches.length === 1) { suppressPress = false; startDrag(e.touches[0]); }
      else if (e.touches.length === 2 && !isMediaItem(currentItem())) {
        gesture = lastTap = null;
        suppressPress = true;
        writeDrag();
        pinch = { ...touchPair(e.touches), transform };
      }
    } else if (kind === 'move') {
      if (pinch && e.touches.length >= 2 && !isMediaItem(currentItem())) {
        const next = touchPair(e.touches);
        writeTransform(pinchImageViewer(pinch.transform, pinch.midpoint, next.midpoint, pinch.transform.scale * next.distance / pinch.distance, center(), geometry()));
      } else if (gesture) {
        const touch = e.touches.find(item => item.identifier === gesture?.id);
        if (!touch) return;
        const point = sampleTouch(touch);
        gesture.samples.push(point);
        while (gesture.samples.length > 2 && point.time - gesture.samples[0].time > IMAGE_VIEWER_VELOCITY_WINDOW_MS) gesture.samples.shift();
        dragTo(point, gesture);
      }
    } else if (kind === 'cancel') {
      gesture = pinch = lastTap = null;
      suppressPress = true;
      settleDrag();
    } else {
      if (pinch && e.touches.length === 1) startDrag(e.touches[0], true);
      if (e.touches.length < 2) pinch = null;
      const touch = gesture && e.changedTouches.find(item => item.identifier === gesture?.id);
      if (!gesture || !touch) return;
      const point = sampleTouch(touch);
      if (!gesture.moved && !gesture.suppressTap && Math.hypot(point.x - gesture.start.x, point.y - gesture.start.y) <= IMAGE_VIEWER_TAP_MOVE_THRESHOLD) {
        gesture = null;
        return;
      }
      const finished = gesture;
      gesture = lastTap = null;
      finishDragRelease(point, finished);
    }
  };

  const pointInsideCurrentFrame = (point: ImageViewerPointerSample): boolean =>
    nativeImagePreviewPointInFrame(point, frameOf(currentItem()).size, state.viewport(), transform);

  const onTap = (point: ImageViewerPointerSample) => {
    if (!pointInsideCurrentFrame(point)) {
      tapTimer.clear();
      lastTap = null;
      requestClose('return');
      return;
    }
    if (isMediaItem(currentItem())) {
      state.videoControls()?.togglePlay?.();
      return;
    }
    if (isImageViewerDoubleTap(lastTap, point)) {
      tapTimer.clear();
      lastTap = null;
      writeTransform(
        transform.scale > 1.01
          ? fitted
          : zoomImageViewerAtPoint(transform, IMAGE_VIEWER_DOUBLE_TAP_SCALE, point, center(), geometry()),
        true,
      );
      return;
    }
    lastTap = point;
    tapTimer.schedule(() => {
      if (lastTap === point) {
        lastTap = null;
        if (!desktop()) requestClose('return');
      }
    }, IMAGE_VIEWER_DOUBLE_TAP_MS);
  };

  const onWheel = (e: WheelEvent) => {
    if (state.phase() !== 'open') return;
    const action = nativeImagePreviewWheelAction(
      {
        dx: e.delta.x,
        dy: e.delta.y,
        deltaMode: e.deltaMode,
        ctrlKey: e.modifiers.control,
        metaKey: e.modifiers.platform,
        shiftKey: e.modifiers.shift,
        now: Date.now(),
        scale: transform.scale,
        hasGallery: props.items.length > 1,
        isVideo: isMediaItem(currentItem()),
      },
      wheelState,
    );
    if (action.kind === 'zoom') {
      writeTransform(zoomImageViewerAtPoint(transform, transform.scale * action.factor, e.pagePosition, center(), geometry()));
    } else if (action.kind === 'pan') {
      writeTransform(panImageViewer(transform, { x: action.dx, y: action.dy }, geometry()));
    } else if (action.kind === 'step') {
      stepGallery(action.direction);
    }
  };

  const onPinch = (e: PinchEvent) => {
    if (state.phase() !== 'open' || isMediaItem(currentItem())) return;
    if (e.phase === 'move' && Number.isFinite(e.delta)) {
      const nextScale = transform.scale * (1 + e.delta);
      writeTransform(zoomImageViewerAtPoint(transform, nextScale, e.pagePosition, center(), geometry()));
    }
  };

  const handleKeyDown = (e: KeyEvent) => {
    if (state.phase() !== 'open') return;
    const key = e.key;
    if (key === 'Escape') { requestClose('return'); return; }
    if (key === 'ArrowLeft' || key === 'a' || key === 'A') { stepGallery(-1); return; }
    if (key === 'ArrowRight' || key === 'd' || key === 'D') { stepGallery(1); return; }
    if (key === '+' || key === '=') { zoomByStep('in'); return; }
    if (key === '-' || key === '_') { zoomByStep('out'); return; }
    if (key === '0') { if (!isMediaItem(currentItem())) writeTransform(fitted, true); return; }
    if (key === ' ' && isMediaItem(currentItem())) { state.videoControls()?.togglePlay?.(); }
  };

  // Register desktop global keymap while the fullscreen gallery is open so ArrowLeft/Right, +/-, 0, Space, Esc always work without manual focus.
  effect(() => {
    if (!desktop() || state.phase() !== 'open') return;
    const remove = keymap?.bind?.({
      left: () => stepGallery(-1),
      right: () => stepGallery(1),
      escape: () => requestClose('return'),
      plus: () => zoomByStep('in'),
      minus: () => zoomByStep('out'),
      '0': () => { if (!isMediaItem(currentItem())) writeTransform(fitted, true); },
      space: () => { if (isMediaItem(currentItem())) state.videoControls()?.togglePlay?.(); },
    });
    if (typeof remove === 'function') cleanup(remove);
  });

  let lastIdentity = props.identity;
  effect(() => {
    const requested = props.open === true;
    const active = props.active !== false;
    const length = props.items.length;
    const reqIndex = props.index;
    const identity = props.identity;
    untracked(() => {
      if (identity !== undefined && identity !== lastIdentity) {
        lastIdentity = identity;
        if (state.phase() !== 'closed') { closeImmediately(true); return; }
      }
      if (!requested) { if (state.phase() === 'open') requestClose('external'); return; }
      if (!active || !length) {
        if (state.phase() === 'closed') { dismissalPending = true; settleWhenGone(); props.onOpenChange(false); }
        else closeImmediately(true);
        return;
      }
      if (state.phase() === 'closed') startOpen();
      else selectIndex(clamped(reqIndex ?? state.index()));
    });
  });
  cleanup(() => { epoch += 1; settleToken += 1; });
  if (props.open !== true) { dismissalPending = true; settleWhenGone(); }

  const topInset = () => {
    const inset = safeArea().top + (desktop() ? 16 : 8);
    // The full-screen dialog uses window points, outside the workspace zoom viewport.
    return platform.os === 'windows' ? Math.max(inset, windowsCaption().height + 8) : inset;
  };
  const sideInset = () => (desktop() ? 22 : 12);
  const bottomInset = () => safeArea().bottom + (desktop() ? 22 : 12);
  const closeOrbSize = () => (desktop() ? 44 : 40);
  const navOrbSize = () => 48;
  const dockHeight = () => 46;
  const dockBtnSize = () => 34;
  const currentIsVideo = () => isVideoItem(currentItem());
  const currentIsAudio = () => isAudioItem(currentItem());
  const currentIsMedia = () => isMediaItem(currentItem());
  const currentKind = (): 'image' | 'video' | 'audio' => (currentIsAudio() ? 'audio' : currentIsVideo() ? 'video' : 'image');
  const currentLabel = () => (currentItem()?.label || '').trim();
  const currentSaveKey = () => {
    const item = currentItem();
    return `${props.identity ?? ''}\n${state.index()}\n${item?.saveKey || sourceOf(item) || item?.videoSrc || item?.audioSrc || item?.label || ''}`;
  };
  const zoomedIn = () => state.scale() > 1.01;
  const atMaxZoom = () => state.scale() >= IMAGE_VIEWER_MAX_SCALE - 0.05;
  const backdropStyle = (): ViewStyle => {
    if (desktop()) {
      const dark = colorScheme() === 'dark';
      return {
        backgroundColor: dark ? 'rgba(0, 0, 0, 0.44)' : 'rgba(0, 0, 0, 0.28)',
        opacity: a.backdrop,
      };
    }
    return { backgroundColor: '#050609', opacity: a.backdrop };
  };

  return <Dialog
    testID={props.testID ?? 'image-preview'}
    presentation="fullScreen"
    android={{ statusBarTranslucent: true }}
    open={state.presented()}
    animation="none"
    closeOnSwipe={false}
    closeOnBackdropPress={false}
    closeOnEscape={false}
    onCancel={() => requestClose('return')}
    onClose={settleDismissal}
    class="flex-1"
    style={{ backgroundColor: 'transparent' }}
  >
    <View
      ref={ref => { dialogContent = ref; }}
      focusable={desktop()}
      onKeyDown={handleKeyDown}
      style={{ flex: 1, backgroundColor: 'transparent' }}
      onLayout={e => {
        const { width, height } = e.bounds.size;
        if (width > 0 && height > 0 && (width !== state.viewport().width || height !== state.viewport().height)) {
          setState('viewport', { width, height });
        }
      }}
    >
      {/* Translucent frosted backdrop on desktop; cinema dark backdrop on mobile */}
      <View class="absolute inset-0" style={backdropStyle()} />

      {/* Mobile-only subtle top/bottom edge scrims; desktop stays clean and translucent */}
      <If when={!desktop()}>
        <View
          accessible={false}
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: 96,
            backgroundImage: 'linear-gradient(to bottom, rgba(0, 0, 0, 0.42) 0%, rgba(0, 0, 0, 0) 100%)',
            pointerEvents: 'none',
            opacity: a.backdrop,
          }}
        />
        <View
          accessible={false}
          style={{
            position: 'absolute',
            bottom: 0,
            left: 0,
            right: 0,
            height: 140,
            backgroundImage: 'linear-gradient(to top, rgba(0, 0, 0, 0.48) 0%, rgba(0, 0, 0, 0) 100%)',
            pointerEvents: 'none',
            opacity: a.backdrop,
          }}
        />
      </If>

      {/* Interactive Media Pager Surface */}
      <View
        testID="image-preview-pager"
        class="flex-1 overflow-hidden"
        onPress={e => { if (state.phase() === 'open' && !suppressPress) onTap({ ...e.position, time: Date.now() }); }}
        onWheel={onWheel}
        onPinch={onPinch}
        onStartShouldSetResponder={() => state.phase() === 'open'}
        onResponderGrant={() => true}
        onResponderTerminationRequest={() => false}
        onTouchStart={e => onTouch('start', e)}
        onTouchMove={e => onTouch('move', e)}
        onTouchEnd={e => onTouch('end', e)}
        onTouchCancel={e => onTouch('cancel', e)}
        onResponderTerminate={e => onTouch('cancel', e)}
      >
        <View class="absolute inset-0" style={{ pointerEvents: 'box-none', opacity: a.imageOpacity, translate: [a.dismissX, a.dismissY], scale: dismissScale() }}>
          <View class="absolute inset-0" style={{ pointerEvents: 'box-none', translate: [a.trackX, 0] }}>
            <Each of={visiblePages()} key={at => at}>{at => {
              const item = () => props.items[at()]!;
              const isCurrent = () => at() === state.index();
              const src = () => sourceOf(item());
              const thumb = () => (isCurrent() && item().src && !item().src.startsWith('resource:') ? item().src : '');
              const video = () => isVideoItem(item());
              const audio = () => isAudioItem(item());
              const media = () => video() || audio();
              return (
                <View
                  style={{
                    position: 'absolute',
                    left: pageSide(at()) * (pageW() + PAGE_GAP),
                    width: pageW(),
                    height: pageH(),
                    alignItems: 'center',
                    justifyContent: 'center',
                    opacity: isCurrent() ? 1 : state.phase() === 'open' ? neighborOpacity : 0,
                  }}
                >
                  <View
                    testID={isCurrent() ? 'image-preview-image' : undefined}
                    accessibilityLabel={isCurrent() ? (item().label || t('filesView.editor.imageAltFallback')) : undefined}
                    role={media() ? 'region' : 'image'}
                    onContextMenu={desktop() && isCurrent() && !media() && !!src() ? e => {
                      const source = src(), identity = currentSaveKey();
                      showNativeImageCopyMenu(source, e.pagePosition, () => alive() && stillCurrent() && state.phase() === 'open' && isCurrent() && currentSaveKey() === identity && src() === source && !state.failed()[source]);
                    } : undefined}
                    style={{
                      width: frameOf(item()).size.width,
                      height: frameOf(item()).size.height,
                      overflow: 'hidden',
                      ...(desktop() && !zoomedIn()
                        ? {
                            borderRadius: 12,
                            ...(platform.os !== 'android'
                              ? {
                                  borderCurve: 'continuous' as const,
                                  boxShadow: '0 22px 60px rgba(0, 0, 0, 0.42)',
                                }
                              : {}),
                          }
                        : {}),
                      translate: isCurrent() && !media() ? [a.imageX, a.imageY] : [0, 0],
                      scale: isCurrent() && !media() ? clipScale : 1,
                    }}
                  >
                    <If
                      when={media()}
                      else={
                        <View style={{ ...FILL, scale: isCurrent() ? pictureScale : 1 }}>
                          <If
                            when={item().renderImage}
                            else={
                              <If
                                when={!!src() && !state.failed()[src()]}
                                else={
                                  <View class="flex-1 items-center justify-center gap-2">
                                    <Icon name="file-image" size={28} color={WHITE} />
                                    <Text style={{ color: WHITE, fontSize: 13 }}>{t('chat.fileAttachment.image.loadFailed')}</Text>
                                  </View>
                                }
                              >
                                <Image
                                  src={src()}
                                  style={{ ...FILL, objectFit: 'contain' }}
                                  fadeDuration={0}
                                  onLoad={e => reportSize(item(), e.size)}
                                  onError={() => setState('failed', prev => ({ ...prev, [src()]: true }))}
                                />
                              </If>
                            }
                          >
                            {render => (
                              <View style={FILL}>
                                <If when={!!thumb()}>
                                  <Image
                                    testID="image-preview-transition-thumbnail"
                                    src={thumb()}
                                    fadeDuration={0}
                                    style={{ ...ABS_FILL, objectFit: 'contain', pointerEvents: 'none' }}
                                  />
                                </If>
                                <If when={!(isCurrent() && state.transitioning()) || !thumb()}>
                                  <View style={ABS_FILL}>{render()(isCurrent(), size => reportSize(item(), size))}</View>
                                </If>
                              </View>
                            )}
                          </If>
                        </View>
                      }
                    >
                      <If
                        when={audio()}
                        else={
                          <If
                            when={item().renderVideo}
                            else={
                              <If
                                when={!!item().videoSrc}
                                else={
                                  <View
                                    style={{
                                      ...FILL,
                                      alignItems: 'center',
                                      justifyContent: 'center',
                                      gap: 14,
                                      padding: 24,
                                      backgroundColor: 'rgba(14, 16, 22, 0.90)',
                                      borderRadius: 16,
                                      borderWidth: 0.5,
                                      borderColor: 'rgba(255, 255, 255, 0.14)',
                                    }}
                                  >
                                    <Icon name="file-video" size={34} color={WHITE} />
                                    <Text style={{ color: WHITE, fontSize: 14, fontWeight: '500', textAlign: 'center' }}>
                                      {item().label || t('mobile.files.media.playAria')}
                                    </Text>
                                    <If when={!!item().onOpenExternal}>
                                      <Button
                                        testID="media-preview-video-external"
                                        style={{
                                          height: 40,
                                          paddingHorizontal: 18,
                                          flexDirection: 'row',
                                          alignItems: 'center',
                                          gap: 8,
                                          ...mediaViewerGlassSurface(20, 'regular'),
                                          ...mediaViewerGlassTransition,
                                        }}
                                        hoverStyle={mediaViewerGlassHoverStyle()}
                                        activeStyle={mediaViewerOrbActive}
                                        onPress={() => item().onOpenExternal?.()}
                                      >
                                        <Icon name="play" size={16} color={WHITE} />
                                        <Text style={{ color: WHITE, fontSize: 13, fontWeight: '600' }}>
                                          {t('mobile.files.media.playAria')}
                                        </Text>
                                      </Button>
                                    </If>
                                  </View>
                                }
                              >
                                <DirectGalleryVideoSlide
                                  src={item().videoSrc!}
                                  poster={item().posterSrc}
                                  label={item().label}
                                  active={isCurrent}
                                  onOpenExternal={item().onOpenExternal}
                                  reportControls={next => { if (isCurrent()) setState('videoControls', next); }}
                                />
                              </If>
                            }
                          >
                            {renderVideo => renderVideo()(isCurrent(), next => { if (isCurrent()) setState('videoControls', next); })}
                          </If>
                        }
                      >
                        <If
                          when={item().renderAudio}
                          else={
                            <If
                              when={!!(item().audioSrc || item().videoSrc)}
                              else={
                                <View
                                  style={{
                                    ...FILL,
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    gap: 14,
                                    padding: 24,
                                  }}
                                >
                                  <Icon name="file-music" size={34} color={WHITE} />
                                  <Text style={{ color: WHITE, fontSize: 14, fontWeight: '500', textAlign: 'center' }}>
                                    {item().label || t('mobile.files.media.playAria')}
                                  </Text>
                                </View>
                              }
                            >
                              <DirectGalleryAudioSlide
                                src={(item().audioSrc || item().videoSrc)!}
                                label={item().label}
                                active={isCurrent}
                                onOpenExternal={item().onOpenExternal}
                                reportControls={next => { if (isCurrent()) setState('videoControls', next); }}
                              />
                            </If>
                          }
                        >
                          {renderAudio => renderAudio()(isCurrent(), next => { if (isCurrent()) setState('videoControls', next); })}
                        </If>
                      </If>
                    </If>
                  </View>
                </View>
              );
            }}</Each>
          </View>
        </View>
      </View>

      {/* HUD Overlay: Separate Mobile (compact WebView-parity bottom-right controls) vs Desktop (Liquid Glass dock) */}
      <View class="absolute inset-0" style={{ pointerEvents: 'box-none', opacity: a.backdrop }}>
        <If
          when={desktop()}
          else={
            <>
              {/* Mobile Top-Right Close Button only (no desktop title pill) */}
              <Button
                testID="image-preview-close"
                accessibilityLabel={t('dialog.common.actions.close')}
                class="absolute items-center justify-center"
                style={{
                  top: topInset(),
                  right: safeArea().right + sideInset(),
                  width: closeOrbSize(),
                  height: closeOrbSize(),
                  borderRadius: closeOrbSize() / 2,
                  backgroundColor: MOBILE_MEDIA_CIRCLE_BG,
                  ...mediaViewerGlassTransition,
                }}
                activeStyle={mediaViewerOrbActive}
                onPress={() => requestClose('return')}
              >
                <Icon name="close" size={19} color={WHITE} />
              </Button>

              {/* Mobile Bottom-Right Compact Toolbar (Images) */}
              <If when={!currentIsMedia()}>
                <View
                  testID="image-preview-controls"
                  onPress={() => {}}
                  class="flex-row items-center"
                  style={{
                    position: 'absolute',
                    bottom: bottomInset(),
                    right: safeArea().right + sideInset(),
                    gap: 2,
                  }}
                >
                  <If when={props.items.length > 1}>
                    <View
                      style={{
                        height: MOBILE_MEDIA_CIRCLE_SIZE,
                        minWidth: 40,
                        paddingHorizontal: 10,
                        marginRight: 2,
                        borderRadius: MOBILE_MEDIA_CIRCLE_SIZE / 2,
                        backgroundColor: MOBILE_MEDIA_CIRCLE_BG,
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <Text
                        testID="image-preview-counter"
                        style={{ color: WHITE, fontSize: 12, fontWeight: '500', fontVariant: ['tabular-nums'] }}
                      >
                        {`${state.index() + 1} / ${props.items.length}`}
                      </Text>
                    </View>
                  </If>

                  <Button
                    testID="image-preview-zoom-out"
                    accessibilityLabel={t('chat.toolOutputDialog.image.zoomOutAria')}
                    disabled={!zoomedIn()}
                    class="items-center justify-center"
                    style={{
                      width: MOBILE_MEDIA_HIT_SIZE,
                      height: MOBILE_MEDIA_HIT_SIZE,
                      borderRadius: MOBILE_MEDIA_HIT_SIZE / 2,
                      backgroundColor: 'transparent',
                      opacity: zoomedIn() ? 1 : 0.45,
                      ...mediaViewerGlassTransition,
                    }}
                    activeStyle={zoomedIn() ? { transform: [{ scale: 0.94 }] } : undefined}
                    onPress={() => zoomByStep('out')}
                  >
                    <View
                      style={{
                        width: MOBILE_MEDIA_CIRCLE_SIZE,
                        height: MOBILE_MEDIA_CIRCLE_SIZE,
                        borderRadius: MOBILE_MEDIA_CIRCLE_SIZE / 2,
                        backgroundColor: MOBILE_MEDIA_CIRCLE_BG,
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <Icon name="subtract" size={15} color={WHITE} />
                    </View>
                  </Button>

                  <Button
                    testID="image-preview-zoom-reset"
                    accessibilityLabel={t('chat.toolOutputDialog.image.resetZoomAria')}
                    class="items-center justify-center"
                    style={{
                      height: MOBILE_MEDIA_HIT_SIZE,
                      paddingHorizontal: 2,
                      borderRadius: MOBILE_MEDIA_HIT_SIZE / 2,
                      backgroundColor: 'transparent',
                      ...mediaViewerGlassTransition,
                    }}
                    activeStyle={{ transform: [{ scale: 0.96 }] }}
                    onPress={() => writeTransform(fitted, true)}
                  >
                    <View
                      class="flex-row items-center justify-center"
                      style={{
                        height: MOBILE_MEDIA_CIRCLE_SIZE,
                        minWidth: 52,
                        paddingHorizontal: 10,
                        gap: 4,
                        borderRadius: MOBILE_MEDIA_CIRCLE_SIZE / 2,
                        backgroundColor: MOBILE_MEDIA_CIRCLE_BG,
                      }}
                    >
                      <Icon name="restart" size={13} color={WHITE} />
                      <Text
                        testID="image-preview-zoom-label"
                        style={{ color: WHITE, fontSize: 12, fontWeight: '500', fontVariant: ['tabular-nums'] }}
                      >
                        {`${Math.round(state.scale() * 100)}%`}
                      </Text>
                    </View>
                  </Button>

                  <Button
                    testID="image-preview-zoom-in"
                    accessibilityLabel={t('chat.toolOutputDialog.image.zoomInAria')}
                    disabled={atMaxZoom()}
                    class="items-center justify-center"
                    style={{
                      width: MOBILE_MEDIA_HIT_SIZE,
                      height: MOBILE_MEDIA_HIT_SIZE,
                      borderRadius: MOBILE_MEDIA_HIT_SIZE / 2,
                      backgroundColor: 'transparent',
                      opacity: atMaxZoom() ? 0.45 : 1,
                      ...mediaViewerGlassTransition,
                    }}
                    activeStyle={!atMaxZoom() ? { transform: [{ scale: 0.94 }] } : undefined}
                    onPress={() => zoomByStep('in')}
                  >
                    <View
                      style={{
                        width: MOBILE_MEDIA_CIRCLE_SIZE,
                        height: MOBILE_MEDIA_CIRCLE_SIZE,
                        borderRadius: MOBILE_MEDIA_CIRCLE_SIZE / 2,
                        backgroundColor: MOBILE_MEDIA_CIRCLE_BG,
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <Icon name="add" size={15} color={WHITE} />
                    </View>
                  </Button>

                  <If when={!!currentItem()?.save}>
                    <NativeMediaSaveButton
                      testID="image-preview-save"
                      variant="mobile"
                      mediaKey={currentSaveKey()}
                      kind="image"
                      save={currentItem()!.save!}
                    />
                  </If>
                </View>
              </If>

              {/* Mobile Bottom Toolbar (Video & Audio): Compact Flat Playback Bar + Bottom-Right Download Circle */}
              <If when={currentIsMedia()}>
                <View
                  testID="image-preview-controls"
                  onPress={() => {}}
                  class="flex-row items-center"
                  style={{
                    position: 'absolute',
                    bottom: bottomInset(),
                    left: safeArea().left + sideInset(),
                    right: safeArea().right + sideInset(),
                    justifyContent: 'flex-end',
                    gap: 6,
                    pointerEvents: 'box-none',
                  }}
                >
                  <If when={!!state.videoControls()?.playable && !!state.videoControls()?.togglePlay}>
                    <View
                      class="flex-1 flex-row items-center"
                      style={{
                        height: MOBILE_MEDIA_CIRCLE_SIZE,
                        paddingHorizontal: 6,
                        gap: 6,
                        borderRadius: MOBILE_MEDIA_CIRCLE_SIZE / 2,
                        backgroundColor: 'rgba(28, 30, 38, 0.86)',
                      }}
                    >
                      <Button
                        testID="media-preview-video-toggle"
                        accessibilityLabel={state.videoControls()?.playing ? t('chat.goal.action.pause') : t('mobile.files.media.playAria')}
                        class="items-center justify-center"
                        style={{ width: 28, height: 28, borderRadius: 14 }}
                        activeStyle={{ transform: [{ scale: 0.92 }] }}
                        onPress={() => state.videoControls()?.togglePlay?.()}
                      >
                        <Icon name={state.videoControls()?.playing ? 'pause' : 'play'} size={14} color={WHITE} />
                      </Button>

                      <Text
                        testID="media-preview-video-time"
                        style={{ color: WHITE, fontSize: 11, fontWeight: '500', fontVariant: ['tabular-nums'] }}
                      >
                        {`${nativeImagePreviewFormatTime(state.videoControls()?.currentTime ?? 0)} / ${nativeImagePreviewFormatTime(state.videoControls()?.duration ?? 0)}`}
                      </Text>

                      <View
                        testID="media-preview-video-scrub"
                        class="flex-1 justify-center"
                        style={{ height: MOBILE_MEDIA_CIRCLE_SIZE, paddingHorizontal: 4 }}
                        onLayout={e => {
                          if (e.bounds.size.width > 12) setState('scrubWidth', e.bounds.size.width - 8);
                        }}
                        onPress={e => {
                          const dur = state.videoControls()?.duration ?? 0;
                          if (dur > 0 && state.scrubWidth() > 0) {
                            const ratio = Math.min(1, Math.max(0, (e.position.x - 4) / state.scrubWidth()));
                            state.videoControls()?.seek?.(ratio * dur);
                          }
                        }}
                      >
                        <View style={{ width: '100%', height: 3, borderRadius: 1.5, backgroundColor: 'rgba(255, 255, 255, 0.25)', overflow: 'hidden' }}>
                          <View
                            style={{
                              height: '100%',
                              width: `${Math.min(100, Math.max(0, (state.videoControls()?.duration ?? 0) > 0 ? ((state.videoControls()?.currentTime ?? 0) / (state.videoControls()?.duration ?? 1)) * 100 : 0))}%`,
                              borderRadius: 1.5,
                              backgroundColor: WHITE,
                            }}
                          />
                        </View>
                      </View>

                      <Button
                        testID="media-preview-video-mute"
                        accessibilityLabel={t('mobile.files.media.playAria')}
                        class="items-center justify-center"
                        style={{ width: 28, height: 28, borderRadius: 14, opacity: state.videoControls()?.muted ? 0.45 : 1 }}
                        activeStyle={{ transform: [{ scale: 0.92 }] }}
                        onPress={() => state.videoControls()?.toggleMute?.()}
                      >
                        <Icon name="volume-up" size={14} color={WHITE} />
                      </Button>
                    </View>
                  </If>

                  <View class="flex-row items-center" style={{ gap: 4 }}>
                    <If when={props.items.length > 1}>
                      <View
                        style={{
                          height: MOBILE_MEDIA_CIRCLE_SIZE,
                          minWidth: 40,
                          paddingHorizontal: 10,
                          borderRadius: MOBILE_MEDIA_CIRCLE_SIZE / 2,
                          backgroundColor: MOBILE_MEDIA_CIRCLE_BG,
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Text
                          testID="image-preview-counter"
                          style={{ color: WHITE, fontSize: 12, fontWeight: '500', fontVariant: ['tabular-nums'] }}
                        >
                          {`${state.index() + 1} / ${props.items.length}`}
                        </Text>
                      </View>
                    </If>

                    <If
                      when={!!currentItem()?.save}
                      else={
                        <If when={!!currentItem()?.onOpenExternal}>
                          <Button
                            testID="image-preview-external"
                            accessibilityLabel={t('filesView.binary.openSystemApp')}
                            class="items-center justify-center"
                            style={{
                              width: MOBILE_MEDIA_HIT_SIZE,
                              height: MOBILE_MEDIA_HIT_SIZE,
                              borderRadius: MOBILE_MEDIA_HIT_SIZE / 2,
                              backgroundColor: 'transparent',
                            }}
                            activeStyle={{ transform: [{ scale: 0.94 }] }}
                            onPress={() => currentItem()?.onOpenExternal?.()}
                          >
                            <View
                              style={{
                                width: MOBILE_MEDIA_CIRCLE_SIZE,
                                height: MOBILE_MEDIA_CIRCLE_SIZE,
                                borderRadius: MOBILE_MEDIA_CIRCLE_SIZE / 2,
                                backgroundColor: MOBILE_MEDIA_CIRCLE_BG,
                                alignItems: 'center',
                                justifyContent: 'center',
                              }}
                            >
                              <Icon name="external-link" size={15} color={WHITE} />
                            </View>
                          </Button>
                        </If>
                      }
                    >
                      <NativeMediaSaveButton
                        testID="image-preview-save"
                        variant="mobile"
                        mediaKey={currentSaveKey()}
                        kind={currentKind()}
                        save={currentItem()!.save!}
                      />
                    </If>
                  </View>
                </View>
              </If>
            </>
          }
        >
          {/* Desktop Atmospheric Liquid Glass HUD */}
          {/* Top Floating Bar: Centered Title Pill + Right Generous Liquid Glass Close Orb */}
          <View
            style={{
              position: 'absolute',
              top: topInset(),
              left: safeArea().left + sideInset(),
              right: safeArea().right + sideInset(),
              height: closeOrbSize(),
              alignItems: 'center',
              justifyContent: 'center',
              pointerEvents: 'box-none',
            }}
          >
            <If when={!!currentLabel()}>
              <View
                testID="image-preview-title"
                onPress={() => {}}
                style={{
                  maxWidth: Math.max(120, pageW() - (platform.os === 'macos' ? 210 : 140)),
                  height: 38,
                  paddingHorizontal: 14,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 7,
                  ...mediaViewerGlassSurface(999, 'clear'),
                }}
              >
                <Icon name={currentIsAudio() ? 'file-music' : currentIsVideo() ? 'file-video' : 'file-image'} size={14} color={WHITE_MUTED} />
                <Text
                  style={{
                    color: WHITE,
                    fontSize: 13,
                    fontWeight: '500',
                    flexShrink: 1,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                >
                  {currentLabel()}
                </Text>
              </View>
            </If>

            <Button
              testID="image-preview-close"
              accessibilityLabel={t('dialog.common.actions.close')}
              class="absolute items-center justify-center"
              style={{
                right: 0,
                top: 0,
                width: closeOrbSize(),
                height: closeOrbSize(),
                ...mediaViewerGlassSurface(closeOrbSize() / 2, 'regular'),
                ...mediaViewerGlassTransition,
              }}
              hoverStyle={mediaViewerGlassHoverStyle()}
              activeStyle={mediaViewerOrbActive}
              onPress={() => requestClose('return')}
            >
              <Icon name="close" size={20} color={WHITE} />
            </Button>
          </View>

          {/* Left & Right Floating Liquid Glass Gallery Navigation Orbs (Desktop / Wide screens) */}
          <If when={props.items.length > 1 && wideLayout()}>
            <Button
              testID="image-preview-prev"
              accessibilityLabel={t('chat.toolOutputDialog.image.previousAria')}
              class="absolute items-center justify-center"
              style={{
                left: safeArea().left + 24,
                top: (pageH() - navOrbSize()) / 2,
                width: navOrbSize(),
                height: navOrbSize(),
                ...mediaViewerGlassSurface(navOrbSize() / 2, 'regular'),
                ...mediaViewerGlassTransition,
              }}
              hoverStyle={mediaViewerGlassHoverStyle()}
              activeStyle={mediaViewerOrbActive}
              onPress={() => stepGallery(-1)}
            >
              <Icon name="arrow-left-s" size={24} color={WHITE} />
            </Button>
            <Button
              testID="image-preview-next"
              accessibilityLabel={t('chat.toolOutputDialog.image.nextAria')}
              class="absolute items-center justify-center"
              style={{
                right: safeArea().right + 24,
                top: (pageH() - navOrbSize()) / 2,
                width: navOrbSize(),
                height: navOrbSize(),
                ...mediaViewerGlassSurface(navOrbSize() / 2, 'regular'),
                ...mediaViewerGlassTransition,
              }}
              hoverStyle={mediaViewerGlassHoverStyle()}
              activeStyle={mediaViewerOrbActive}
              onPress={() => stepGallery(1)}
            >
              <Icon name="arrow-right-s" size={24} color={WHITE} />
            </Button>
          </If>

          {/* Bottom Floating Liquid Glass Dock: Filmstrip + Control Island (Desktop only) */}
          <View
            style={{
              position: 'absolute',
              bottom: bottomInset(),
              left: safeArea().left + 14,
              right: safeArea().right + 14,
              alignItems: 'center',
              gap: 10,
              pointerEvents: 'box-none',
            }}
          >
            {/* Gallery Filmstrip Strip */}
            <If when={showFilmstrip()}>
              <View
                testID="image-preview-filmstrip"
                onPress={() => {}}
                style={{
                  maxWidth: Math.min(pageW() - 32, 560),
                  padding: 5,
                  ...mediaViewerGlassSurface(16, 'clear'),
                }}
              >
                <Scroll
                  horizontal
                  scrollbar={false}
                  contentStyle={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 2 }}
                >
                  <Each of={props.items} key={(_, i) => i}>{(entry, idx) => {
                    const activeTile = () => idx() === state.index();
                    const tileVideo = () => isVideoItem(entry());
                    const tileAudio = () => isAudioItem(entry());
                    const thumbUrl = () => {
                      const candidate = entry().thumbSrc || entry().posterSrc || entry().src || '';
                      return candidate && !candidate.startsWith('resource:') ? candidate : '';
                    };
                    const tileW = () => 48;
                    const tileH = () => 34;
                    return (
                      <Button
                        testID={`image-preview-thumb-${idx()}`}
                        accessibilityLabel={entry().label || `${idx() + 1} / ${props.items.length}`}
                        style={{
                          width: tileW(),
                          height: tileH(),
                          borderRadius: 8,
                          ...(platform.os !== 'android' ? { borderCurve: 'continuous' as const } : {}),
                          overflow: 'hidden',
                          alignItems: 'center',
                          justifyContent: 'center',
                          backgroundColor: 'rgba(255, 255, 255, 0.09)',
                          borderWidth: activeTile() ? 2 : 1,
                          borderColor: activeTile() ? WHITE : 'rgba(255, 255, 255, 0.14)',
                          opacity: activeTile() ? 1 : 0.62,
                          ...mediaViewerGlassTransition,
                        }}
                        hoverStyle={activeTile() ? undefined : { opacity: 0.94, borderColor: 'rgba(255, 255, 255, 0.42)' }}
                        activeStyle={{ transform: [{ scale: 0.94 }] }}
                        onPress={() => jumpToIndex(idx())}
                      >
                        <If
                          when={!!thumbUrl() && !tileAudio()}
                          else={
                            <Icon
                              name={tileAudio() ? 'file-music' : tileVideo() ? 'file-video' : 'file-image'}
                              size={15}
                              color={activeTile() ? WHITE : WHITE_MUTED}
                            />
                          }
                        >
                          <Image src={thumbUrl()} fadeDuration={0} style={{ ...FILL, objectFit: 'cover' }} />
                        </If>
                        <If when={tileVideo()}>
                          <View
                            style={{
                              position: 'absolute',
                              width: 18,
                              height: 18,
                              borderRadius: 9,
                              backgroundColor: 'rgba(0, 0, 0, 0.58)',
                              alignItems: 'center',
                              justifyContent: 'center',
                            }}
                          >
                            <Icon name="play" size={10} color={WHITE} />
                          </View>
                        </If>
                      </Button>
                    );
                  }}</Each>
                </Scroll>
              </View>
            </If>

            {/* Main Liquid Glass Control Capsule */}
            <View
              testID="image-preview-controls"
              onPress={() => {}}
              class="flex-row items-center"
              style={{
                height: dockHeight(),
                paddingHorizontal: 8,
                gap: 4,
                maxWidth: pageW() - 28,
                ...mediaViewerGlassSurface(dockHeight() / 2, 'regular'),
              }}
            >
              {/* Multi-item Counter + Compact Prev/Next when narrow */}
              <If when={props.items.length > 1}>
                <If when={!wideLayout()}>
                  <Button
                    testID="image-preview-prev"
                    accessibilityLabel={t('chat.toolOutputDialog.image.previousAria')}
                    class="items-center justify-center"
                    style={{ width: dockBtnSize(), height: dockBtnSize(), borderRadius: dockBtnSize() / 2, ...mediaViewerGlassTransition }}
                    hoverStyle={mediaViewerPillItemHover}
                    activeStyle={mediaViewerPillItemActive}
                    onPress={() => stepGallery(-1)}
                  >
                    <Icon name="arrow-left-s" size={18} color={WHITE} />
                  </Button>
                </If>
                <View style={{ paddingHorizontal: wideLayout() ? 10 : 6, alignItems: 'center', justifyContent: 'center' }}>
                  <Text
                    testID="image-preview-counter"
                    style={{ color: WHITE, fontSize: 13, fontWeight: '600', fontVariant: ['tabular-nums'] }}
                  >
                    {`${state.index() + 1} / ${props.items.length}`}
                  </Text>
                </View>
                <If when={!wideLayout()}>
                  <Button
                    testID="image-preview-next"
                    accessibilityLabel={t('chat.toolOutputDialog.image.nextAria')}
                    class="items-center justify-center"
                    style={{ width: dockBtnSize(), height: dockBtnSize(), borderRadius: dockBtnSize() / 2, ...mediaViewerGlassTransition }}
                    hoverStyle={mediaViewerPillItemHover}
                    activeStyle={mediaViewerPillItemActive}
                    onPress={() => stepGallery(1)}
                  >
                    <Icon name="arrow-right-s" size={18} color={WHITE} />
                  </Button>
                </If>
                <View style={{ width: 1, height: 18, backgroundColor: 'rgba(255, 255, 255, 0.18)', marginHorizontal: 2 }} />
              </If>

              {/* Image Zoom Controls: (−) [↺ 100%] (+) */}
              <If when={!currentIsMedia()}>
                <Button
                  testID="image-preview-zoom-out"
                  accessibilityLabel={t('chat.toolOutputDialog.image.zoomOutAria')}
                  disabled={!zoomedIn()}
                  class="items-center justify-center"
                  style={{
                    width: dockBtnSize(),
                    height: dockBtnSize(),
                    borderRadius: dockBtnSize() / 2,
                    opacity: zoomedIn() ? 1 : 0.36,
                    ...mediaViewerGlassTransition,
                  }}
                  hoverStyle={zoomedIn() ? mediaViewerPillItemHover : undefined}
                  activeStyle={zoomedIn() ? mediaViewerPillItemActive : undefined}
                  onPress={() => zoomByStep('out')}
                >
                  <Icon name="subtract" size={16} color={WHITE} />
                </Button>

                <Button
                  testID="image-preview-zoom-reset"
                  accessibilityLabel={t('chat.toolOutputDialog.image.resetZoomAria')}
                  class="flex-row items-center justify-center gap-1.5"
                  style={{
                    minWidth: 78,
                    height: dockBtnSize(),
                    paddingHorizontal: 10,
                    borderRadius: dockBtnSize() / 2,
                    backgroundColor: zoomedIn() ? 'rgba(255, 255, 255, 0.16)' : 'transparent',
                    borderWidth: zoomedIn() ? 0.5 : 0,
                    borderColor: zoomedIn() ? 'rgba(255, 255, 255, 0.24)' : 'transparent',
                    ...mediaViewerGlassTransition,
                  }}
                  hoverStyle={mediaViewerPillItemHover}
                  activeStyle={mediaViewerPillItemActive}
                  onPress={() => writeTransform(fitted, true)}
                >
                  <Icon name="restart" size={14} color={WHITE} />
                  <Text
                    testID="image-preview-zoom-label"
                    style={{ color: WHITE, fontSize: 13, fontWeight: '600', fontVariant: ['tabular-nums'] }}
                  >
                    {`${Math.round(state.scale() * 100)}%`}
                  </Text>
                </Button>

                <Button
                  testID="image-preview-zoom-in"
                  accessibilityLabel={t('chat.toolOutputDialog.image.zoomInAria')}
                  disabled={atMaxZoom()}
                  class="items-center justify-center"
                  style={{
                    width: dockBtnSize(),
                    height: dockBtnSize(),
                    borderRadius: dockBtnSize() / 2,
                    opacity: atMaxZoom() ? 0.36 : 1,
                    ...mediaViewerGlassTransition,
                  }}
                  hoverStyle={!atMaxZoom() ? mediaViewerPillItemHover : undefined}
                  activeStyle={!atMaxZoom() ? mediaViewerPillItemActive : undefined}
                  onPress={() => zoomByStep('in')}
                >
                  <Icon name="add" size={16} color={WHITE} />
                </Button>
              </If>

              {/* Video / Audio Transport Controls: Play/Pause, Time, Scrub Rail, Mute, External */}
              <If when={currentIsMedia()}>
                <If
                  when={!!state.videoControls()?.playable && !!state.videoControls()?.togglePlay}
                  else={
                    <If when={!!(state.videoControls()?.openNative || currentItem()?.onOpenExternal)}>
                      <Button
                        testID="media-preview-video-native-open"
                        class="flex-row items-center justify-center gap-1.5"
                        style={{
                          height: dockBtnSize(),
                          paddingHorizontal: 12,
                          borderRadius: dockBtnSize() / 2,
                          ...mediaViewerGlassTransition,
                        }}
                        hoverStyle={mediaViewerPillItemHover}
                        activeStyle={mediaViewerPillItemActive}
                        onPress={() => (state.videoControls()?.openNative ?? currentItem()?.onOpenExternal)?.()}
                      >
                        <Icon name="play" size={14} color={WHITE} />
                        <Text style={{ color: WHITE, fontSize: 13, fontWeight: '500' }}>
                          {t('mobile.files.media.playAria')}
                        </Text>
                      </Button>
                    </If>
                  }
                >
                  <Button
                    testID="media-preview-video-toggle"
                    accessibilityLabel={state.videoControls()?.playing ? t('chat.goal.action.pause') : t('mobile.files.media.playAria')}
                    class="items-center justify-center"
                    style={{
                      width: dockBtnSize(),
                      height: dockBtnSize(),
                      borderRadius: dockBtnSize() / 2,
                      ...mediaViewerGlassTransition,
                    }}
                    hoverStyle={mediaViewerPillItemHover}
                    activeStyle={mediaViewerPillItemActive}
                    onPress={() => state.videoControls()?.togglePlay?.()}
                  >
                    <Icon name={state.videoControls()?.playing ? 'pause' : 'play'} size={15} color={WHITE} />
                  </Button>

                  <Text
                    testID="media-preview-video-time"
                    style={{ color: WHITE, fontSize: 12, fontWeight: '500', fontVariant: ['tabular-nums'], paddingHorizontal: 4 }}
                  >
                    {`${nativeImagePreviewFormatTime(state.videoControls()?.currentTime ?? 0)} / ${nativeImagePreviewFormatTime(state.videoControls()?.duration ?? 0)}`}
                  </Text>

                  <View
                    testID="media-preview-video-scrub"
                    style={{
                      width: wideLayout() ? 160 : 96,
                      height: dockBtnSize(),
                      justifyContent: 'center',
                      paddingHorizontal: 4,
                    }}
                    onLayout={e => {
                      if (e.bounds.size.width > 12) setState('scrubWidth', e.bounds.size.width - 8);
                    }}
                    onPress={e => {
                      const dur = state.videoControls()?.duration ?? 0;
                      if (dur > 0 && state.scrubWidth() > 0) {
                        const ratio = Math.min(1, Math.max(0, (e.position.x - 4) / state.scrubWidth()));
                        state.videoControls()?.seek?.(ratio * dur);
                      }
                    }}
                  >
                    <View style={{ width: '100%', height: 4, borderRadius: 2, backgroundColor: 'rgba(255, 255, 255, 0.24)', overflow: 'hidden' }}>
                      <View
                        style={{
                          height: '100%',
                          width: `${Math.min(100, Math.max(0, (state.videoControls()?.duration ?? 0) > 0 ? ((state.videoControls()?.currentTime ?? 0) / (state.videoControls()?.duration ?? 1)) * 100 : 0))}%`,
                          borderRadius: 2,
                          backgroundColor: WHITE,
                        }}
                      />
                    </View>
                  </View>

                  <Button
                    testID="media-preview-video-mute"
                    accessibilityLabel={t('mobile.files.media.playAria')}
                    class="items-center justify-center"
                    style={{
                      width: dockBtnSize(),
                      height: dockBtnSize(),
                      borderRadius: dockBtnSize() / 2,
                      opacity: state.videoControls()?.muted ? 0.45 : 1,
                      ...mediaViewerGlassTransition,
                    }}
                    hoverStyle={mediaViewerPillItemHover}
                    activeStyle={mediaViewerPillItemActive}
                    onPress={() => state.videoControls()?.toggleMute?.()}
                  >
                    <Icon name="volume-up" size={15} color={WHITE} />
                  </Button>
                </If>
              </If>

              {/* Desktop Download / Save Action inside Dock */}
              <If when={!!currentItem()?.save}>
                <View style={{ width: 1, height: 18, backgroundColor: 'rgba(255, 255, 255, 0.18)', marginHorizontal: 2 }} />
                <NativeMediaSaveButton
                  testID="image-preview-save"
                  variant="desktop"
                  size={dockBtnSize()}
                  mediaKey={currentSaveKey()}
                  kind={currentKind()}
                  save={currentItem()!.save!}
                  hoverStyle={mediaViewerPillItemHover}
                  activeStyle={mediaViewerPillItemActive}
                />
              </If>

              {/* Optional Open-External / Native Action inside Dock */}
              <If when={!!currentItem()?.onOpenExternal && (!currentIsMedia() || !!state.videoControls()?.playable)}>
                <View style={{ width: 1, height: 18, backgroundColor: 'rgba(255, 255, 255, 0.18)', marginHorizontal: 2 }} />
                <Button
                  testID="image-preview-external"
                  accessibilityLabel={t('filesView.binary.openSystemApp')}
                  class="items-center justify-center"
                  style={{
                    width: dockBtnSize(),
                    height: dockBtnSize(),
                    borderRadius: dockBtnSize() / 2,
                    ...mediaViewerGlassTransition,
                  }}
                  hoverStyle={mediaViewerPillItemHover}
                  activeStyle={mediaViewerPillItemActive}
                  onPress={() => currentItem()?.onOpenExternal?.()}
                >
                  <Icon name="external-link" size={15} color={WHITE} />
                </Button>
              </If>
            </View>
          </View>
        </If>
      </View>
    </View>
  </Dialog>;
}

/** Fixed-frame thumbnail opening the fullscreen viewer on press; frame height never depends on load state. */
export function NativeContentImage(props: NativeContentImageProps) {
  let root: ViewRef | null = null;
  let closeNotified = false;
  let openToken = 0;
  const closeWaiters: (() => void)[] = [];
  const alive = makeAlive();
  const isDesktop = platform?.desktop === true;
  const initialSrc = props.src;
  const initiallyLoaded = isDesktop && !!initialSrc && hasDesktopLoadedImage(initialSrc);
  const [state, setState] = createStore({
    viewer: false,
    closeRequested: false,
    origin: null as NativeImagePreviewRect | null,
    failed: false,
    loadedSrc: initiallyLoaded ? initialSrc : '',
    loadedSize: (initiallyLoaded ? getDesktopLoadedImageSize(initialSrc) : null) as NativeImagePreviewSize | null,
    gallerySources: [] as readonly NativeGallerySource[],
    gallerySnapshot: null as NativeGallerySnapshot | null,
    galleryStart: 0,
  });
  const compact = () => props.compact === true;
  const loaded = () => Boolean(props.src) && state.loadedSrc() === props.src;
  const loadedSize = () => (loaded() ? state.loadedSize() : null);
  const intrinsicSize = (): NativeImagePreviewSize | undefined =>
    validSize(props.intrinsicSize) ?? (props.width && props.width > 0 && props.height && props.height > 0 ? { width: props.width, height: props.height } : loadedSize() ?? undefined);
  const frameW = () => Math.max(1, props.frameWidth ?? (compact() ? 64 : 240));
  const maxFrameW = () => (props.maxFrameWidth !== undefined ? Math.max(1, props.maxFrameWidth) : frameW());
  const frameH = () => Math.max(1, props.frameHeight ?? (compact() ? 64 : 160));
  const fittedSize = () => (props.thumbnailPosition === 'left' && !compact() && !state.failed() ? loadedSize() ?? intrinsicSize() : undefined);
  const displayW = () => { const s = fittedSize(); return s ? Math.max(1, Math.min(maxFrameW(), frameH() * s.width / s.height)) : Math.min(frameW(), maxFrameW()); };
  const renderable = () => Boolean(props.src || props.renderImage);
  const stillActive = () => props.active !== false && (props.current?.() ?? true);
  const customThumb = () => !!props.renderImage && props.renderImageInThumbnail !== false;
  const showLoading = () => props.showLoadingPlaceholder === true && stillActive() && !customThumb() && !state.failed() && !loaded();
  const ownItem = (): NativeImagePreviewItem => ({
    src: props.src,
    fullSrc: props.fullSrc,
    label: props.label,
    intrinsicSize: intrinsicSize(),
    renderImage: props.renderImage,
    save: props.save,
    saveKey: props.saveKey,
  });
  const previewItems = () =>
    state.gallerySnapshot()?.items.length
      ? state.gallerySnapshot()!.items
      : state.gallerySources().length
        ? state.gallerySources().map(s => s.item())
        : props.gallery?.length
          ? props.gallery
          : [ownItem()];
  const previewIndex = () =>
    state.gallerySnapshot()?.items.length
      ? state.gallerySnapshot()!.index
      : state.gallerySources().length
        ? state.galleryStart()
        : props.gallery?.length
          ? nativeImagePreviewClampIndex(props.galleryIndex ?? 0, props.gallery.length)
          : 0;
  const sourceIdentity = () => {
    const item = props.gallery?.[props.galleryIndex ?? 0];
    return [props.identity ?? '', props.galleryIndex ?? 0, item?.src ?? props.src, item?.fullSrc ?? props.fullSrc ?? ''].join('\n');
  };
  const measure = async (): Promise<NativeImagePreviewRect | null> => {
    if (!stillActive() || !renderable() || !root) return null;
    const m = await root.measure();
    return !m || !(m.bounds.size.width > 0) || !(m.bounds.size.height > 0)
      ? null
      : nativeImagePreviewSourceRect(
          { x: m.pagePosition.x, y: m.pagePosition.y, width: m.bounds.size.width, height: m.bounds.size.height },
          intrinsicSize(),
          compact() ? 'cover' : 'contain',
          props.thumbnailPosition,
        );
  };

  const gallerySource: NativeGallerySource = {
    get key() { return props.galleryKey; },
    get order() { return props.galleryOrder ?? 0; },
    eligible: () => props.galleryEligible ?? renderable(),
    item: ownItem,
    measure,
  };
  effect(() => { const g = props.messageGallery; g?.add(gallerySource); cleanup(() => { g?.delete(gallerySource); }); });
  const measurePage = (at: number) => {
    const snap = state.gallerySnapshot();
    if (snap?.measureSource) return snap.measureSource(at);
    const sources = state.gallerySources();
    return sources.length ? (sources[at]?.measure() ?? Promise.resolve(null)) : at === previewIndex() ? measure() : Promise.resolve(null);
  };
  const openViewer = () => {
    const token = ++openToken;
    void (async () => {
      if (!renderable() || !stillActive()) return;
      const frame = await measure();
      if (!alive() || token !== openToken || !stillActive()) return;
      const sessionSnapshot = props.messageGallery?.resolveSnapshot?.(gallerySource) ?? null;
      const sources = !sessionSnapshot && props.messageGallery
        ? [...props.messageGallery].filter(s => s.eligible()).sort((a, b) => a.order - b.order)
        : [];
      closeNotified = false;
      setState({
        gallerySnapshot: sessionSnapshot,
        gallerySources: sources.includes(gallerySource) ? sources : [],
        galleryStart: Math.max(0, sources.indexOf(gallerySource)),
        origin: frame,
        closeRequested: false,
        viewer: true,
      });
      props.onOpenChange?.(true);
    })();
  };
  const flushWaiters = () => { for (const resolve of closeWaiters.splice(0)) resolve(); };
  props.retirementOwner?.({
    close: () => {
      openToken += 1;
      if (!state.viewer()) return Promise.resolve();
      setState('closeRequested', true);
      return new Promise<void>(r => { closeWaiters.push(r); });
    },
  });
  const notifyClosed = () => { if (!closeNotified) { closeNotified = true; props.onOpenChange?.(false); } };
  const viewerClosed = () => {
    notifyClosed();
    setState({ viewer: false, closeRequested: false, gallerySnapshot: null });
    flushWaiters();
    props.onClosed?.();
  };

  let lastSrc = props.src;
  let lastIdentity = sourceIdentity();
  effect(() => {
    const nextSrc = props.src;
    const key = sourceIdentity();
    untracked(() => {
      if (nextSrc !== lastSrc) {
        lastSrc = nextSrc;
        const cachedLoaded = isDesktop && !!nextSrc && hasDesktopLoadedImage(nextSrc);
        setState({
          failed: false,
          ...(state.loadedSrc() !== nextSrc
            ? cachedLoaded
              ? { loadedSrc: nextSrc, loadedSize: getDesktopLoadedImageSize(nextSrc) }
              : { loadedSrc: '', loadedSize: null }
            : {}),
        });
      }
      if (key !== lastIdentity) {
        lastIdentity = key;
        openToken += 1;
      }
    });
  });
  cleanup(() => { openToken += 1; flushWaiters(); });

  return <View
    testID={props.testID}
    ref={ref => { root = ref; }}
    disabled={!renderable()}
    role="imagebutton"
    accessibilityLabel={props.label || t('filesView.editor.imageAltFallback')}
    onPress={openViewer}
    onContextMenu={isDesktop && !!props.src ? e => {
      const source = props.fullSrc || props.src, identity = sourceIdentity();
      showNativeImageCopyMenu(source, e.pagePosition, () => alive() && stillActive() && sourceIdentity() === identity && !state.failed());
    } : undefined}
    activeStyle={{ opacity: 0.88 }}
    class={`overflow-hidden ${props.frameClass ?? (fittedSize() ? '' : 'bg-secondary')}`}
    style={{ width: displayW(), height: frameH(), maxWidth: '100%', borderRadius: props.radius ?? (compact() ? 8 : 16), ...props.frameStyle }}
  >
    <If when={customThumb()}><View style={FILL}>{props.renderImage ? props.renderImage(false) : null}</View></If>
    <If when={!customThumb() && !!props.src && !state.failed()}>
      <Image
        src={props.src}
        fadeDuration={0}
        style={{ ...FILL, objectFit: compact() ? 'cover' : 'contain', objectPosition: props.thumbnailPosition === 'left' ? 'left center' : 'center' }}
        onLoad={e => {
          if (props.src) {
            const loadedSize = e?.size?.width > 0 && e?.size?.height > 0 ? { width: e.size.width, height: e.size.height } : null;
            if (isDesktop) markDesktopImageLoaded(props.src, loadedSize);
            setState({
              loadedSrc: props.src,
              ...(loadedSize ? { loadedSize } : {}),
            });
          }
        }}
        onError={() => {
          if (isDesktop && props.src) forgetDesktopImageLoaded(props.src);
          setState({ failed: true, loadedSrc: '', loadedSize: null });
        }}
      />
    </If>
    <If when={!customThumb() && (state.failed() || (!props.src && !props.hidePendingIcon && !showLoading()))}>
      <View class="flex-1 items-center justify-center"><Icon name="file-image" size={compact() ? 20 : 28} /></View>
    </If>
    <If when={showLoading()}><NativeImageLoadingPlaceholder active={stillActive()} /></If>
    <If when={state.viewer()}>
      <NativeImagePreview
        open={!state.closeRequested()}
        items={previewItems()}
        index={previewIndex()}
        sourceFrame={state.origin()}
        measureSource={measurePage}
        active={props.active !== false}
        current={props.current}
        identity={sourceIdentity()}
        testID={props.testID ? `${props.testID}-preview` : undefined}
        onClosed={viewerClosed}
        onOpenChange={open => {
          if (open) { setState('closeRequested', false); return; }
          setState('closeRequested', true);
          notifyClosed();
        }}
      />
    </If>
  </View>;
}
