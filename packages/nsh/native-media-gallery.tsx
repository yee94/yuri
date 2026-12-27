import {
  cleanup,
  computed,
  effect,
  Image,
  openUrl,
  platform,
  reduceMotion,
  signal,
  Text,
  untracked,
  Video,
  View,
  type VideoRef,
  type ViewStyle,
} from 'nsh';
import { hasMacGlass, androidGlassFinish } from './glass-surface';
import type { JSX } from 'nsh/types';
import { Button } from 'nsh/base';
import { createActive, createStore } from './kit';
import {
  nativeAttachmentAudio,
  nativeAttachmentImage,
  nativeAttachmentName,
  nativeAttachmentSource,
  nativeAttachmentVideo,
  type NativeAttachmentSource,
} from './attachment-presentation';
import { Icon } from './Icon';
import { t } from './i18n';
import { id as generateId, type ChatTarget, type Row } from './model';
import {
  NativeImagePreview,
  type NativeGallerySnapshot,
  type NativeGallerySource,
  type NativeImagePreviewItem,
  type NativeMessageImageGallery,
  type NativePreviewVideoControlsState,
} from './native-image-preview';
import { createNativeMediaSaver } from './native-media-save';
import {
  collectSessionMediaEntries,
  findSessionMediaIndex,
  mergeSessionGallerySlots,
  type SessionMediaEntry,
} from './native-media-gallery-core';
import type { NativeImagePreviewRect, NativeImagePreviewSize } from './native-image-preview-model';
import { showNativeImageCopyMenu } from './native-image-copy';
import { ResourceRasterPresentation } from './resource-raster-presentation';
import { ResourceSVGImage } from './resource-svg';
import type { ResourceContent } from './resources-model';
import { resourceCanPreview, resourceName } from './resources-model';
import { bindContactAttachmentRead, bindResourceRead, scheduleResourceRead } from './resources-request';
import { native } from './runtime';
import { sameRuntimeScope, type RuntimeScope } from './runtime-scope';
import { app } from './state';
import type { NativeBodyRow } from './transcript-body-model';

const WHITE = '#ffffff';
const WHITE_MUTED = 'rgba(255, 255, 255, 0.72)';
const FILL = { width: '100%', height: '100%' } as const;
const ABS_FILL = { position: 'absolute', ...FILL } as const;

const releaseLease = (lease: string | undefined) => {
  if (!lease) return;
  void native('resources.close', { lease })
    .catch(() => {})
    .then(() => native('resources.release', { lease }))
    .catch(() => {});
};

function videoStageGlassStyle(radius: number): ViewStyle {
  const isApple = hasMacGlass() || platform.os === 'ios';
  return platform.os !== 'android'
    ? isApple
      ? {
          borderRadius: radius,
          borderCurve: 'continuous',
          glassEffect: 'regular',
          glassTintColor: 'rgba(22, 24, 34, 0.56)',
          backdropFilter: 'blur(26px) saturate(1.55)',
          backgroundColor: 'rgba(18, 20, 28, 0.24)',
          borderWidth: 0.5,
          borderColor: 'rgba(255, 255, 255, 0.22)',
          borderTopColor: 'rgba(255, 255, 255, 0.32)',
          boxShadow: '0 10px 28px rgba(0, 0, 0, 0.42)',
        }
      : {
          borderRadius: radius,
          backdropFilter: 'blur(22px) saturate(1.4)',
          backgroundColor: 'rgba(22, 24, 32, 0.78)',
          borderWidth: 0.75,
          borderColor: 'rgba(255, 255, 255, 0.20)',
          borderTopColor: 'rgba(255, 255, 255, 0.30)',
          boxShadow: '0 10px 26px rgba(0, 0, 0, 0.40)',
        }
    : {
        borderRadius: radius,
        glassEffect: 'none',
        backdropFilter: 'none',
        backgroundColor: 'rgba(26, 28, 36, 0.94)',
        borderWidth: 0.75,
        borderColor: 'rgba(255, 255, 255, 0.16)',
        borderTopColor: 'rgba(255, 255, 255, 0.26)',
        ...androidGlassFinish(),
      };
}

async function readGallerySource(
  source: NativeAttachmentSource,
  scope: RuntimeScope,
  requestId: string,
  desktopMedia = false,
): Promise<ResourceContent> {
  const read = desktopMedia ? (name: string, body: Record<string, unknown>) => native(name, body, { timeout: 0 }) : native;
  if (source.kind === 'contact') {
    return (await bindContactAttachmentRead(scope, native)(source.file, requestId)) as ResourceContent;
  }
  if (source.kind === 'file') {
    return (await bindResourceRead(scope, read)(source.path, requestId)) as ResourceContent;
  }
  if (source.kind === 'inlineMedia' || source.kind === 'publicMedia' || source.kind === 'remoteMedia') {
    return (await read('resources.read', { source, requestId, expectedHost: scope })) as ResourceContent;
  }
  throw new Error('unsupported_gallery_source');
}

/** Lazy-loaded image slide for off-screen virtualized messages in the session gallery. */
function SessionLazyImageSlide(props: {
  entry: SessionMediaEntry;
  scope: RuntimeScope;
  active: () => boolean;
  fullscreen: boolean;
  reportSize: (size: NativeImagePreviewSize) => void;
  onLeaseChange?: (lease: string | undefined) => void;
}) {
  const [st, setSt] = createStore({
    content: null as ResourceContent | null,
    loading: false,
    failed: false,
  });
  const alive = createActive(() => props.active() && sameRuntimeScope(props.scope, app.runtimeScope()), !platform?.desktop);
  let heldLease: string | undefined;
  let requestId: string | undefined;
  let started = false;

  const clear = () => {
    if (requestId) void native('resources.cancel', { requestId }).catch(() => {});
    requestId = undefined;
    releaseLease(heldLease);
    heldLease = undefined;
    props.onLeaseChange?.(undefined);
  };
  cleanup(clear);

  const load = () => {
    const src = props.entry.source;
    if (props.entry.directSrc || src.kind === 'direct') return;
    if (!alive() || st.loading()) return;
    started = true;
    setSt({ loading: true, failed: false });
    const reqId = generateId();
    requestId = reqId;
    void scheduleResourceRead(alive, () => readGallerySource(src, props.scope, reqId)).then(
      result => {
        if (requestId === reqId) requestId = undefined;
        if (!alive()) {
          releaseLease(result.lease);
          return;
        }
        if ((result.kind !== 'image' && result.kind !== 'svg') || (!result.thumbnail && !result.lease)) {
          releaseLease(result.lease);
          setSt({ loading: false, failed: true });
          return;
        }
        heldLease = result.lease;
        if (platform.desktop && result.width && result.height) {
          props.reportSize({ width: result.width, height: result.height });
        }
        props.onLeaseChange?.(heldLease);
        setSt({ content: result, loading: false, failed: false });
      },
      () => {
        if (requestId === reqId) requestId = undefined;
        if (alive()) setSt({ loading: false, failed: true });
      },
    );
  };

  effect(() => {
    if (!started && alive() && !props.entry.directSrc && props.entry.source.kind !== 'direct') {
      untracked(load);
    }
  });

  const directSrc = () => props.entry.directSrc || (props.entry.source.kind === 'direct' ? props.entry.source.src : '');

  return (
    <View style={{ ...FILL, alignItems: 'center', justifyContent: 'center' }}
      onContextMenu={platform.desktop && props.fullscreen && !!st.content()?.thumbnail ? e => {
        const content = st.content();
        if (!content?.thumbnail) return;
        showNativeImageCopyMenu(content.thumbnail, e.pagePosition, () => props.fullscreen && alive() && st.content() === content);
      } : undefined}>
      <If
        when={!!directSrc()}
        else={
          <If
            when={st.content()}
            else={
              <If
                when={st.failed()}
                else={
                  <View class={alive() && !reduceMotion() ? 'animate-spin' : undefined}>
                    <Icon name="loader-4" size={26} color={WHITE} />
                  </View>
                }
              >
                <View style={{ alignItems: 'center', gap: 10 }}>
                  <Icon name="file-image" size={28} color={WHITE} />
                  <Text style={{ color: WHITE, fontSize: 13 }}>{t('chat.fileAttachment.image.loadFailed')}</Text>
                  <Button
                    style={{ height: 34, paddingHorizontal: 14, alignItems: 'center', justifyContent: 'center', ...videoStageGlassStyle(17) }}
                    onPress={load}
                  >
                    <Text style={{ color: WHITE, fontSize: 12, fontWeight: '500' }}>{t('chat.questionDelegate.retry')}</Text>
                  </Button>
                </View>
              </If>
            }
          >
            {contentAccessor => {
              const v = () => contentAccessor();
              const valid = () => alive() && st.content()?.lease === v().lease;
              return (
                <If
                  when={!platform.desktop && (v().kind === 'svg' || (v().kind === 'image' && !!v().thumbnail))}
                  else={<Image src={v().thumbnail ?? ''} fadeDuration={0} style={{ ...FILL, objectFit: 'contain' }}
                    onLoad={e => { if (platform.desktop && !(v().width && v().height)) props.reportSize(e.size); }} />}
                >
                  <If
                    when={v().kind === 'svg'}
                    else={<ResourceRasterPresentation thumbnail={v().thumbnail} config={{ lease: v().lease, expectedHost: props.scope, active: valid() }} />}
                  >
                    <ResourceSVGImage class="w-full h-full" config={{ lease: v().lease, expectedHost: props.scope, active: valid() }} />
                  </If>
                </If>
              );
            }}
          </If>
        }
      >
        <Image src={directSrc()} fadeDuration={0} style={{ ...FILL, objectFit: 'contain' }} onLoad={e => props.reportSize(e.size)} />
      </If>
    </View>
  );
}

/**
 * Unified video & audio slide inside the Session Gallery.
 * - Uses inline `<Video>` whenever a direct URL (`https:`, `data:video/...`, `data:audio/...`, or Desktop `mediaUrl`) is available.
 * - Uses native `resources.present` (iOS AVKit / Android MediaPlayer / system player fallback) when lease-only or unsupported codec.
 * - Keeps left/right gallery navigation seamlessly active in both modes.
 */
function SessionLazyVideoSlide(props: {
  entry: SessionMediaEntry;
  scope: RuntimeScope;
  sessionActive: () => boolean;
  slideActive: () => boolean;
  reportControls: (next: NativePreviewVideoControlsState | null) => void;
  onLeaseChange?: (lease: string | undefined) => void;
}) {
  const isAudio = () => props.entry.kind === 'audio';
  let videoRef: VideoRef | null = null;
  const [st, setSt] = createStore({
    content: null as ResourceContent | null,
    loading: false,
    failed: false,
    presenting: false,
    inlineFailed: false,
    paused: false,
    muted: false,
    buffering: true,
    currentTime: 0,
    duration: 0,
  });

  const alive = createActive(() => props.sessionActive() && sameRuntimeScope(props.scope, app.runtimeScope()), !platform?.desktop);
  let heldLease: string | undefined;
  let requestId: string | undefined;
  let started = false;

  const clear = () => {
    if (requestId) void native('resources.cancel', { requestId }).catch(() => {});
    requestId = undefined;
    releaseLease(heldLease);
    heldLease = undefined;
    props.onLeaseChange?.(undefined);
  };
  cleanup(clear);

  const loadLease = () => {
    if (!alive() || st.loading() || st.content()) return;
    started = true;
    setSt({ loading: true, failed: false });
    const reqId = generateId();
    requestId = reqId;
    const source = props.entry.source;
    const desktopFile = platform.desktop && (source.kind === 'file' || source.kind === 'remoteMedia');
    const read = desktopFile
      ? readGallerySource(source, props.scope, reqId, true)
      : scheduleResourceRead(alive, () => readGallerySource(source, props.scope, reqId));
    void read.then(
      result => {
        if (requestId === reqId) requestId = undefined;
        if (!alive()) {
          releaseLease(result.lease);
          return;
        }
        heldLease = result.lease;
        props.onLeaseChange?.(heldLease);
        setSt({ content: result, loading: false, failed: false });
      },
      () => {
        if (requestId === reqId) requestId = undefined;
        if (alive()) setSt({ loading: false, failed: true });
      },
    );
  };

  const inlineUrl = computed(() => {
    if (st.inlineFailed()) return '';
    if (props.entry.directSrc) return props.entry.directSrc;
    const c = st.content();
    return c?.mediaUrl || '';
  });

  const openNativePlayer = () => {
    if (!alive() || st.presenting()) return;
    const src = props.entry.source;
    const c = st.content();
    if (c?.lease && resourceCanPreview(c)) {
      setSt('presenting', true);
      void native('resources.present', { lease: c.lease, action: 'preview' }, { timeout: 0 })
        .catch(() => {})
        .finally(() => { if (alive()) setSt('presenting', false); });
      return;
    }
    if (src.kind === 'publicMedia') {
      void openUrl(src.url).catch(() => {});
      return;
    }
    if (!c) loadLease();
  };

  const togglePlay = () => {
    if (!inlineUrl()) {
      openNativePlayer();
      return;
    }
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

  // Lazily fetch host/contact video lease once the slide is active (or when directSrc isn't available).
  effect(() => {
    if (props.slideActive() && alive() && !props.entry.directSrc && !started) {
      untracked(loadLease);
    }
  });

  // Pause inline video when swiping away, and report live playback state to the Liquid Glass bottom dock.
  effect(() => {
    const active = props.slideActive();
    if (!active) {
      untracked(() => { if (!st.paused()) setSt('paused', true); });
      return;
    }
    const playable = !!inlineUrl();
    const canNative = Boolean(
      (st.content()?.lease && resourceCanPreview(st.content()!)) || props.entry.source.kind === 'publicMedia',
    );
    props.reportControls({
      playable,
      playing: playable && !st.paused(),
      muted: st.muted(),
      buffering: st.buffering(),
      currentTime: st.currentTime(),
      duration: st.duration(),
      togglePlay: playable ? togglePlay : undefined,
      seek: playable ? seek : undefined,
      toggleMute: playable ? toggleMute : undefined,
      openNative: canNative ? openNativePlayer : undefined,
    });
  });

  cleanup(() => {
    if (props.slideActive()) props.reportControls(null);
  });

  return (
    <View
      testID={isAudio() ? 'media-preview-audio-stage' : 'media-preview-video-stage'}
      style={{
        ...FILL,
        alignItems: 'center',
        justifyContent: 'center',
        ...(isAudio()
          ? {}
          : {
              backgroundColor: 'rgba(10, 11, 16, 0.92)',
              borderRadius: platform.desktop ? 14 : 10,
              ...(platform.os !== 'android' ? { borderCurve: 'continuous' as const } : {}),
              overflow: 'hidden',
              borderWidth: 0.5,
              borderColor: 'rgba(255, 255, 255, 0.12)',
            }),
      }}
    >
      <If
        when={!!inlineUrl()}
        else={
          <View style={{ alignItems: 'center', justifyContent: 'center', gap: 14, padding: 24 }}>
            <If
              when={st.loading() || st.presenting()}
              else={
                <Button
                  testID={isAudio() ? 'media-preview-audio-native-play' : 'media-preview-video-native-play'}
                  accessibilityLabel={t('mobile.files.media.playAria')}
                  disabled={st.failed()}
                  style={{
                    width: 72,
                    height: 72,
                    borderRadius: 36,
                    alignItems: 'center',
                    justifyContent: 'center',
                    ...(platform.desktop
                      ? videoStageGlassStyle(36)
                      : { backgroundColor: 'rgba(255, 255, 255, 0.14)' }),
                  }}
                  activeStyle={{ transform: [{ scale: 0.94 }], opacity: 0.9 }}
                  onPress={openNativePlayer}
                >
                  <Icon name={st.failed() && isAudio() ? 'file-music' : 'play'} size={28} color={WHITE} />
                </Button>
              }
            >
              <View
                style={{
                  width: 72,
                  height: 72,
                  borderRadius: 36,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...(platform.desktop
                    ? videoStageGlassStyle(36)
                    : { backgroundColor: 'rgba(255, 255, 255, 0.14)' }),
                }}
              >
                <View class={alive() && !reduceMotion() ? 'animate-spin' : undefined}>
                  <Icon name="loader-4" size={26} color={WHITE} />
                </View>
              </View>
            </If>
            <Text style={{ color: WHITE, fontSize: 15, fontWeight: '600', textAlign: 'center' }}>
              {props.entry.label || t('mobile.files.media.playAria')}
            </Text>
            <If when={st.failed()}>
              <Button
                style={{
                  height: 34,
                  paddingHorizontal: 14,
                  borderRadius: 17,
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...(platform.desktop
                    ? videoStageGlassStyle(17)
                    : { backgroundColor: 'rgba(102, 102, 102, 0.92)' }),
                }}
                onPress={loadLease}
              >
                <Text style={{ color: WHITE, fontSize: 12, fontWeight: '500' }}>{t('chat.questionDelegate.retry')}</Text>
              </Button>
            </If>
            <If when={!st.failed() && !st.loading() && !st.presenting()}>
              <Text style={{ color: WHITE_MUTED, fontSize: 12, textAlign: 'center' }}>
                {t('mobile.files.media.playAria')}
              </Text>
            </If>
          </View>
        }
      >
        <Video
          ref={node => { videoRef = node; }}
          src={inlineUrl()}
          paused={!props.slideActive() || st.paused()}
          muted={st.muted()}
          controls={false}
          progressUpdateInterval={200}
          style={isAudio() ? { position: 'absolute', width: 1, height: 1, opacity: 0 } : { ...FILL, objectFit: 'contain' }}
          onLoad={e => setSt({ buffering: false, duration: Number.isFinite(e.duration) ? e.duration : 0 })}
          onProgress={e => setSt({
            currentTime: Number.isFinite(e.currentTime) ? e.currentTime : 0,
            ...(Number.isFinite(e.duration) && e.duration > 0 ? { duration: e.duration } : {}),
            buffering: false,
          })}
          onBuffer={e => setSt('buffering', e.isBuffering)}
          onEnd={() => setSt('paused', true)}
          onError={() => {
            setSt({ inlineFailed: true, buffering: false, paused: true });
            if (!st.content() && !started && props.entry.source.kind !== 'direct') loadLease();
          }}
        />
        <If
          when={isAudio()}
          else={
            <If when={st.paused() && !st.buffering() && props.slideActive()}>
              <View style={{ ...ABS_FILL, alignItems: 'center', justifyContent: 'center', pointerEvents: 'box-none' }}>
                <Button
                  testID="media-preview-video-center-play"
                  accessibilityLabel={t('mobile.files.media.playAria')}
                  style={{
                    width: 68,
                    height: 68,
                    borderRadius: 34,
                    alignItems: 'center',
                    justifyContent: 'center',
                    ...(platform.desktop
                      ? videoStageGlassStyle(34)
                      : { backgroundColor: 'rgba(255, 255, 255, 0.16)' }),
                  }}
                  activeStyle={{ transform: [{ scale: 0.94 }], opacity: 0.9 }}
                  onPress={togglePlay}
                >
                  <Icon name="play" size={28} color={WHITE} />
                </Button>
              </View>
            </If>
          }
        >
          <View style={{ alignItems: 'center', justifyContent: 'center', gap: 16, padding: 24 }}>
            <Button
              testID="media-preview-audio-center-play"
              accessibilityLabel={st.paused() ? t('mobile.files.media.playAria') : t('chat.goal.action.pause')}
              style={{
                width: 72,
                height: 72,
                borderRadius: 36,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: 'rgba(255, 255, 255, 0.14)',
              }}
              activeStyle={{ transform: [{ scale: 0.94 }], opacity: 0.88 }}
              onPress={togglePlay}
            >
              <Icon name={st.paused() ? 'play' : 'pause'} size={28} color={WHITE} />
            </Button>
            <Text style={{ color: WHITE, fontSize: 15, fontWeight: '600', textAlign: 'center', numberOfLines: 2 }}>
              {props.entry.label || t('mobile.files.media.playAria')}
            </Text>
          </View>
        </If>
      </If>
    </View>
  );
}

export type SessionMediaGalleryController = {
  /** Shared `NativeMessageImageGallery` passed down to every `NativeTranscriptBody` in the session. */
  gallery: NativeMessageImageGallery;
  /** Opens the full session gallery starting at a specific file attachment (image, video, or audio). Returns true if handled. */
  openFile: (file: Row, sourceFrame?: NativeImagePreviewRect | null) => boolean;
  /** Opens the full session gallery starting at a clicked markdown image/video/audio link. Returns true if handled. */
  openLink: (href: string, kind: 'image' | 'video' | 'audio', filePath?: string) => boolean;
  /** Opens the full session gallery starting at a completed `read` tool image. Returns true if handled. */
  openReadImage: (filePath: string, embeddedSrc?: string) => boolean;
  /** Closes any programmatically opened gallery modal. */
  close: () => void;
  /** Renders the programmatic `<NativeImagePreview>` host (used when opening via media card, link, or read tool). */
  renderHost: () => JSX.Element;
};

/**
 * Session-wide media gallery coordinator shared by both NSH Desktop (`desktop-chat.tsx`)
 * and NSH Mobile (`chat-page.tsx`). Merges live mounted image cards with the authoritative
 * chronological catalog of all images & videos across every message in the session.
 */
export function createSessionMediaGallery(options: {
  target: () => ChatTarget;
  rows: () => readonly NativeBodyRow[];
  scope: () => RuntimeScope | null | undefined;
  current: () => boolean;
  onOpenExternalUrl?: (url: string) => void;
}): SessionMediaGalleryController {
  const gallery: NativeMessageImageGallery = new Set<NativeGallerySource>();
  const viewerState = signal<{
    items: readonly NativeImagePreviewItem[];
    index: number;
    identity: string;
    sourceFrame: NativeImagePreviewRect | null;
    measureSource?: (index: number) => Promise<NativeImagePreviewRect | null>;
  } | null>(null);
  const viewerOpen = signal(false);
  let openSeq = 0;

  const catalog = computed(() => {
    const scope = options.scope();
    return collectSessionMediaEntries(
      options.rows(),
      options.target(),
      scope?.hostID ?? '',
      app.connection()?.url ?? '',
    );
  });

  const itemFromCatalogEntry = (entry: SessionMediaEntry, scope: RuntimeScope | null | undefined): NativeImagePreviewItem => {
    const externalUrl = entry.source.kind === 'publicMedia'
      ? entry.source.url
      : entry.source.kind === 'direct' && /^https?:/i.test(entry.source.src)
        ? entry.source.src
        : undefined;
    const onOpenExternal = externalUrl
      ? () => {
          if (options.onOpenExternalUrl) options.onOpenExternalUrl(externalUrl);
          else void openUrl(externalUrl).catch(() => {});
        }
      : undefined;

    let activeLease: string | undefined;
    const save = createNativeMediaSaver({
      getLease: () => activeLease,
      source: entry.source,
      directSrc: entry.directSrc,
      label: entry.label,
      kind: entry.kind,
      getScope: () => scope ?? options.scope(),
    });
    const saveKey = `${scope?.hostID ?? ''}\n${entry.key}`;

    if (entry.kind === 'video' || entry.kind === 'audio') {
      const isAudio = entry.kind === 'audio';
      const slide = scope
        ? (active: boolean, reportControls: (next: NativePreviewVideoControlsState | null) => void) => (
            <SessionLazyVideoSlide
              entry={entry}
              scope={scope}
              sessionActive={options.current}
              slideActive={() => active}
              reportControls={reportControls}
              onLeaseChange={lease => { activeLease = lease; }}
            />
          )
        : undefined;
      return {
        kind: entry.kind,
        src: entry.directSrc ?? '',
        ...(isAudio ? { audioSrc: entry.directSrc } : { videoSrc: entry.directSrc }),
        label: entry.label,
        onOpenExternal,
        save,
        saveKey,
        ...(slide ? (isAudio ? { renderAudio: slide } : { renderVideo: slide }) : {}),
      };
    }

    const intrinsicSize = entry.width && entry.height ? { width: entry.width, height: entry.height } : undefined;
    if (entry.directSrc) {
      return {
        kind: 'image',
        src: entry.directSrc,
        label: entry.label,
        intrinsicSize,
        onOpenExternal,
        save,
        saveKey,
      };
    }
    return {
      kind: 'image',
      src: '',
      label: entry.label,
      intrinsicSize,
      onOpenExternal,
      save,
      saveKey,
      ...(scope
        ? {
            renderImage: (fullscreen, reportSize) => (
              <SessionLazyImageSlide
                entry={entry}
                scope={scope}
                active={options.current}
                fullscreen={fullscreen}
                reportSize={reportSize}
                onLeaseChange={lease => { activeLease = lease; }}
              />
            ),
          }
        : {}),
    };
  };

  const buildSnapshot = (
    target: { source?: NativeGallerySource; key?: string; file?: Row; filePath?: string; rawUrl?: string; fallbackEntry?: SessionMediaEntry },
  ): NativeGallerySnapshot | null => {
    const scope = options.scope();
    const entries = catalog();
    const merged = mergeSessionGallerySlots(entries, gallery);

    let index = -1;
    if (target.source) {
      index = merged.findIndex(slot => slot.kind === 'mounted' && slot.mounted === target.source);
      if (index < 0 && target.source.key) {
        index = merged.findIndex(slot => slot.key === target.source!.key);
      }
    }
    if (index < 0 && (target.key || target.file || target.filePath || target.rawUrl)) {
      const catIdx = findSessionMediaIndex(entries, {
        key: target.key,
        file: target.file,
        filePath: target.filePath,
        rawUrl: target.rawUrl,
      });
      if (catIdx >= 0) {
        const matchedKey = entries[catIdx]!.key;
        index = merged.findIndex(slot => slot.key === matchedKey);
      }
    }

    const items: NativeImagePreviewItem[] = merged.map(slot => {
      if (slot.kind !== 'mounted') return itemFromCatalogEntry(slot.catalog, scope);
      const mountedItem = slot.mounted.item();
      if (mountedItem.save) return mountedItem;
      if (slot.catalog) {
        const fallback = itemFromCatalogEntry(slot.catalog, scope);
        return { ...mountedItem, save: fallback.save, saveKey: mountedItem.saveKey ?? fallback.saveKey };
      }
      const directUrl = mountedItem.fullSrc || mountedItem.src;
      if (directUrl && !directUrl.startsWith('resource:')) {
        return {
          ...mountedItem,
          save: createNativeMediaSaver({
            directSrc: directUrl,
            label: mountedItem.label,
            kind: mountedItem.kind ?? 'image',
            getScope: () => scope ?? options.scope(),
          }),
          saveKey: mountedItem.saveKey ?? `${scope?.hostID ?? ''}\n${directUrl}`,
        };
      }
      return mountedItem;
    });
    const measures = merged.map(slot => (slot.kind === 'mounted' ? slot.mounted.measure : null));

    if (index < 0 && target.fallbackEntry) {
      index = items.length;
      items.push(itemFromCatalogEntry(target.fallbackEntry, scope));
      measures.push(null);
    }

    if (!items.length || index < 0) return null;
    return {
      items,
      index,
      measureSource: at => measures[at]?.() ?? Promise.resolve(null),
    };
  };

  // Attach session-wide snapshot resolver directly to the Set so every NativeContentImage
  // inside the session seamlessly opens the full session gallery!
  gallery.resolveSnapshot = source => buildSnapshot({ source });

  const openSnapshot = (snapshot: NativeGallerySnapshot, sourceFrame: NativeImagePreviewRect | null = null) => {
    if (!options.current() || !snapshot.items.length) return false;
    openSeq += 1;
    viewerState.set({
      items: snapshot.items,
      index: snapshot.index,
      identity: `session-gallery:${options.target().id}:${openSeq}`,
      sourceFrame,
      measureSource: snapshot.measureSource,
    });
    viewerOpen.set(true);
    return true;
  };

  const openFile = (file: Row, sourceFrame: NativeImagePreviewRect | null = null): boolean => {
    const isImg = nativeAttachmentImage(file);
    const isVid = !isImg && nativeAttachmentVideo(file);
    const isAud = !isImg && !isVid && nativeAttachmentAudio(file);
    if (!isImg && !isVid && !isAud) return false;
    const scope = options.scope();
    const source = nativeAttachmentSource(file, options.target(), scope?.hostID ?? '', app.connection()?.url ?? '', false);
    if (source.kind === 'unavailable' || source.kind === 'local') return false;
    const kind = isImg ? 'image' : isVid ? 'video' : 'audio';
    const directSrc = source.kind === 'direct'
      ? source.src
      : (kind === 'video' || kind === 'audio') && source.kind === 'publicMedia'
        ? source.url
        : (kind === 'video' || kind === 'audio') && source.kind === 'inlineMedia'
          ? `data:${source.mime};base64,${source.data}`
          : undefined;
    const filePath = source.kind === 'file' ? source.path : source.kind === 'remoteMedia' ? source.path : undefined;
    const fallbackEntry: SessionMediaEntry = {
      key: `adhoc:file:${generateId()}`,
      order: Number.MAX_SAFE_INTEGER,
      kind,
      label: nativeAttachmentName(file) || (filePath ? resourceName(filePath) : ''),
      messageID: '',
      partKey: '',
      source,
      directSrc,
      file,
      filePath,
    };
    const snapshot = buildSnapshot({ file, filePath, fallbackEntry });
    return snapshot ? openSnapshot(snapshot, sourceFrame) : false;
  };

  const openLink = (href: string, kind: 'image' | 'video' | 'audio', filePath?: string): boolean => {
    const scope = options.scope();
    const synthetic: Row = { type: 'file', url: href, ...(kind === 'image' ? { mime: 'image/*' } : {}) };
    const source = nativeAttachmentSource(synthetic, options.target(), scope?.hostID ?? '', app.connection()?.url ?? '', false);
    if (source.kind === 'unavailable' || source.kind === 'local') return false;
    const resolvedPath = filePath ?? (source.kind === 'file' ? source.path : source.kind === 'remoteMedia' ? source.path : undefined);
    const directSrc = source.kind === 'direct'
      ? source.src
      : (kind === 'video' || kind === 'audio') && source.kind === 'publicMedia'
        ? source.url
        : (kind === 'video' || kind === 'audio') && source.kind === 'inlineMedia'
          ? `data:${source.mime};base64,${source.data}`
          : undefined;
    const fallbackEntry: SessionMediaEntry = {
      key: `adhoc:link:${generateId()}`,
      order: Number.MAX_SAFE_INTEGER,
      kind,
      label: resolvedPath ? resourceName(resolvedPath) : href.split('/').pop()?.split(/[?#]/, 1)[0] || '',
      messageID: '',
      partKey: '',
      source,
      directSrc,
      rawUrl: href,
      filePath: resolvedPath,
    };
    const snapshot = buildSnapshot({ rawUrl: href, filePath: resolvedPath, fallbackEntry });
    return snapshot ? openSnapshot(snapshot) : false;
  };

  const openReadImage = (filePath: string, embeddedSrc?: string): boolean => {
    const source: NativeAttachmentSource = embeddedSrc
      ? { kind: 'direct', src: embeddedSrc }
      : { kind: 'file', path: filePath };
    const fallbackEntry: SessionMediaEntry = {
      key: `adhoc:read:${generateId()}`,
      order: Number.MAX_SAFE_INTEGER,
      kind: 'image',
      label: resourceName(filePath),
      messageID: '',
      partKey: '',
      source,
      directSrc: embeddedSrc,
      filePath,
    };
    const snapshot = buildSnapshot({ filePath, fallbackEntry });
    return snapshot ? openSnapshot(snapshot) : false;
  };

  const close = () => {
    viewerOpen.set(false);
  };

  const renderHost = () => (
    <If when={viewerState()}>
      {currentViewer => (
        <NativeImagePreview
          open={viewerOpen()}
          items={currentViewer().items}
          index={currentViewer().index}
          sourceFrame={currentViewer().sourceFrame}
          measureSource={currentViewer().measureSource}
          active={options.current()}
          current={options.current}
          identity={currentViewer().identity}
          testID="session-media-gallery-preview"
          onOpenChange={open => { if (!open) viewerOpen.set(false); }}
          onClosed={() => { viewerOpen.set(false); viewerState.set(null); }}
        />
      )}
    </If>
  );

  return {
    gallery,
    openFile,
    openLink,
    openReadImage,
    close,
    renderHost,
  };
}
