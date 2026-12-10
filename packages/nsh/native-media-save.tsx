import {
  cleanup,
  effect,
  host,
  Image,
  openUrl,
  reduceMotion,
  untracked,
  View,
  type ViewStyle,
} from 'nsh';
import { Button } from 'nsh/base';
import type { NativeAttachmentSource } from './attachment-presentation';
import { NativeToast, type ToastMessage } from './error-notice';
import { Icon } from './Icon';
import { t } from './i18n';
import { createStore } from './kit/store';
import { id as generateId } from './model';
import {
  createSaveAbortController,
  mediaSaveProgressRingSvgDataUri,
  runNativeMediaSave,
  type NativeMediaSaveHandler,
  type NativeMediaSaveProgress,
  type NativeMediaSaveStatus,
} from './native-media-save-core';
import { native } from './runtime';
import type { RuntimeScope } from './runtime-scope';

const WHITE = '#ffffff';

/**
 * Compact flat circular backing matching WebView's `[data-media-preview-toolbar="mobile"] button`:
 * `color-mix(in srgb, black 60%, white)` (#666666), borderless, shadowless, 32px visible circle
 * inside a 36px touch target.
 */
export const MOBILE_MEDIA_CIRCLE_BG = 'rgba(102, 102, 102, 0.92)';
export const MOBILE_MEDIA_CIRCLE_ACTIVE_BG = 'rgba(133, 133, 133, 0.96)';

export const MOBILE_MEDIA_HIT_SIZE = 36;
export const MOBILE_MEDIA_CIRCLE_SIZE = 32;

const buttonTransition: ViewStyle = {
  transitionProperty: 'background-color, opacity, transform',
  transitionDuration: 120,
  transitionTimingFunction: 'ease-out',
};

export function createNativeMediaSaver(options: {
  getLease?: () => string | undefined;
  source?: NativeAttachmentSource;
  directSrc?: string;
  label?: string;
  kind?: 'image' | 'video' | 'audio';
  getScope: () => RuntimeScope | null | undefined;
}): NativeMediaSaveHandler {
  return context => runNativeMediaSave({
    call: native,
    onEvent: (event, listener) => host.on(event, listener),
    generateId,
    scope: options.getScope() ?? null,
    lease: options.getLease?.(),
    source: options.source,
    directSrc: options.directSrc,
    label: options.label,
    kind: options.kind,
    openExternalUrl: async url => {
      const res = await openUrl(url).catch(() => ({ opened: false }));
      return res.opened === true;
    },
    context,
  });
}

export type NativeMediaSaveButtonProps = {
  /** Media/runtime identity key: changing it aborts pending work and resets button state. */
  mediaKey: string;
  kind?: 'image' | 'video' | 'audio';
  save: NativeMediaSaveHandler;
  variant: 'mobile' | 'desktop';
  /** Desktop dock button diameter (default 34). Ignored for mobile's fixed 36px hit / 32px visual circle. */
  size?: number;
  hoverStyle?: ViewStyle;
  activeStyle?: ViewStyle;
  testID?: string;
};

/**
 * Unified download/save button with circular ring progress, mirroring WebView `MediaSaveButton`:
 * - `idle` / `error`: filled download icon (`download-2-fill`)
 * - `saving`: dim circular track + solid clockwise arc reflecting byte percentage (or spinning 25% arc when indeterminate)
 * - `saved`: checkmark icon (`check`), disabled until media identity changes
 */
export function NativeMediaSaveButton(props: NativeMediaSaveButtonProps) {
  const [st, setSt] = createStore({
    status: 'idle' as NativeMediaSaveStatus,
    progress: null as NativeMediaSaveProgress,
    notice: null as ToastMessage | null,
  });

  let activeAbort: (() => void) | null = null;
  let lastKey = props.mediaKey;
  let alive = true;

  const cancelPending = () => {
    const abort = activeAbort;
    activeAbort = null;
    abort?.();
  };

  cleanup(() => {
    alive = false;
    cancelPending();
  });

  effect(() => {
    const key = props.mediaKey;
    untracked(() => {
      if (key !== lastKey) {
        lastKey = key;
        cancelPending();
        setSt({ status: 'idle', progress: null, notice: null });
      }
    });
  });

  const handlePress = () => {
    if (st.status() === 'saving' || st.status() === 'saved' || activeAbort) return;
    const keyAtStart = props.mediaKey;
    const controller = createSaveAbortController();
    activeAbort = controller.abort;
    setSt({ status: 'saving', progress: null, notice: null });
    void props.save({
      signal: controller.signal,
      onProgress: percent => {
        if (!alive || controller.signal.aborted || props.mediaKey !== keyAtStart) return;
        setSt('progress', percent);
      },
    }).then(
      outcome => {
        if (activeAbort === controller.abort) activeAbort = null;
        if (!alive || controller.signal.aborted || props.mediaKey !== keyAtStart) return;
        setSt({
          status: outcome === 'saved' ? 'saved' : 'idle',
          progress: outcome === 'saved' ? 100 : null,
        });
      },
      () => {
        if (activeAbort === controller.abort) activeAbort = null;
        if (!alive || controller.signal.aborted || props.mediaKey !== keyAtStart) return;
        setSt({
          status: 'error',
          progress: null,
          notice: props.variant === 'mobile'
            ? { kind: 'error', title: t(isMediaFile() ? 'mobile.files.error.readUnavailable' : 'chat.image.actions.saveFailed') }
            : null,
        });
      },
    );
  };

  const saving = () => st.status() === 'saving';
  const saved = () => st.status() === 'saved';
  const isMediaFile = () => props.kind === 'video' || props.kind === 'audio';
  const label = () => (
    saving()
      ? t('chat.image.actions.saving')
      : saved()
        ? t('filesView.editor.saved')
        : t(isMediaFile() ? 'filesView.editor.saveFile' : props.variant === 'mobile' ? 'chat.image.actions.saveToPhotos' : 'chat.image.actions.saveImage')
  );

  const iconSize = () => (props.variant === 'mobile' ? 15 : 16);
  const ringSize = () => (props.variant === 'mobile' ? 16 : 18);
  const ringSrc = () => mediaSaveProgressRingSvgDataUri(st.progress(), WHITE, ringSize());
  const shouldSpin = () => saving() && st.progress() === null && !reduceMotion();

  const renderGlyph = () => (
    <If
      when={saving()}
      else={
        <Icon
          name={saved() ? 'check' : 'download-2-fill'}
          size={iconSize()}
          color={WHITE}
        />
      }
    >
      <View
        testID={props.testID ? `${props.testID}-progress` : 'media-save-progress'}
        class={shouldSpin() ? 'animate-spin' : undefined}
        style={{ width: ringSize(), height: ringSize(), alignItems: 'center', justifyContent: 'center' }}
      >
        <Image
          accessible={false}
          src={ringSrc()}
          fadeDuration={0}
          style={{ width: ringSize(), height: ringSize() }}
        />
      </View>
    </If>
  );

  if (props.variant === 'mobile') {
    return (
      <>
        <NativeToast testID={props.testID ? `${props.testID}-toast` : 'media-save-toast'} message={st.notice()} />
        <Button
          testID={props.testID ?? 'image-preview-save'}
          accessibilityLabel={label()}
          disabled={saving() || saved()}
          class="items-center justify-center"
          style={{
            width: MOBILE_MEDIA_HIT_SIZE,
            height: MOBILE_MEDIA_HIT_SIZE,
            borderRadius: MOBILE_MEDIA_HIT_SIZE / 2,
            backgroundColor: 'transparent',
            ...buttonTransition,
          }}
          activeStyle={{ transform: [{ scale: 0.94 }] }}
          onPress={handlePress}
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
            {renderGlyph()}
          </View>
        </Button>
      </>
    );
  }

  const desktopSize = () => props.size ?? 34;
  return (
    <Button
      testID={props.testID ?? 'image-preview-save'}
      accessibilityLabel={label()}
      disabled={saving() || saved()}
      class="items-center justify-center"
      style={{
        width: desktopSize(),
        height: desktopSize(),
        borderRadius: desktopSize() / 2,
        ...buttonTransition,
      }}
      hoverStyle={!saving() && !saved() ? props.hoverStyle : undefined}
      activeStyle={!saving() && !saved() ? props.activeStyle : undefined}
      onPress={handlePress}
    >
      {renderGlyph()}
    </Button>
  );
}
