import {
  cleanup,
  createMotion,
  effect,
  keymap,
  LayoutAnimation,
  lifecycle,
  reduceMotion,
  signal,
  Text,
  View,
  type JSX,
} from 'nsh';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import {
  desktopGlassHoverFill,
  desktopGlassPillStyle,
  desktopPalette,
} from './desktop-theme';

type DesktopIconName = Parameters<typeof Icon>[0]['name'];

/** Electron button/row micro-transition (`150ms ease-out`). */
export const DESKTOP_BTN_TRANSITION = Object.freeze({
  transitionProperty: 'background-color, border-color, color, opacity, transform',
  transitionDuration: '150ms' as const,
  transitionTimingFunction: 'ease-out',
});

/** Electron panel resize/toggle easing (`200ms cubic-bezier(0.22, 1, 0.36, 1)`). */
export const DESKTOP_PANEL_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

/** Subtle press feedback for desktop solid buttons. */
export const DESKTOP_SOLID_ACTIVE_STYLE = Object.freeze({
  transform: [{ scale: 0.98 }],
});

/** Shared handle classes for Electron-style ResizablePanelGroup dividers. */
export const DESKTOP_SPLIT_HANDLE_CLASS =
  'bg-transparent group-hover:bg-border/80 group-active:bg-primary/60 transition-colors duration-150';
export const DESKTOP_SPLIT_THUMB_CLASS =
  'h-12 w-[3px] rounded-full bg-muted-foreground opacity-0 group-hover:opacity-40 group-active:opacity-70 transition-opacity duration-150';
export const DESKTOP_SPLIT_THUMB_HORIZONTAL_CLASS =
  'w-12 h-[3px] rounded-full bg-muted-foreground opacity-0 group-hover:opacity-40 group-active:opacity-70 transition-opacity duration-150';

/** Configures NSH LayoutAnimation for Electron-matched sidebar / workbench / drawer transitions. */
export function desktopConfigurePanelLayout(durationMs = 200) {
  if (reduceMotion()) return;
  LayoutAnimation.configureNext({
    duration: durationMs,
    update:
      durationMs >= 280
        ? { type: 'easeInEaseOut', duration: durationMs }
        : { type: 'bezier', bezier: [0.22, 1, 0.36, 1], duration: durationMs },
    create: { type: 'easeOut', property: 'opacity', duration: Math.min(180, durationMs) },
    delete: { type: 'easeIn', property: 'opacity', duration: Math.min(140, durationMs) },
  });
}

/** Configures a snappy disclosure/accordion LayoutAnimation (200ms ease-out). */
export function desktopConfigureDisclosureLayout(durationMs = 200) {
  if (reduceMotion()) return;
  LayoutAnimation.configureNext(LayoutAnimation.create(durationMs, 'easeOut', 'opacity'));
}

/** Native spinning icon (`loader-4` / `refresh`) using `createMotion`, respecting `reduceMotion` and app lifecycle. */
export function DesktopSpinner(props: {
  name?: DesktopIconName;
  size?: number;
  color?: string;
  spinning?: boolean;
  durationMs?: number;
}) {
  const motion = createMotion();
  const active = () => props.spinning !== false && !reduceMotion() && lifecycle() !== 'background';
  effect(() => {
    if (active()) {
      void motion.play(
        { keyframes: [{ rotate: 0 }, { rotate: 360 }] },
        { duration: props.durationMs ?? 900, easing: 'linear', iterations: 'infinite' },
      );
      return () => motion.stop();
    }
    motion.stop();
    motion.reset();
  });
  cleanup(() => motion.stop());
  return (
    <View style={{ ...(active() ? motion.style : {}), alignItems: 'center', justifyContent: 'center' }}>
      <Icon
        name={props.name ?? 'loader-4'}
        size={props.size ?? 14}
        color={props.color ?? desktopPalette().mutedForeground}
      />
    </View>
  );
}

/** 14px trailing spinning ring for active/busy sidebar sessions (matches Electron SessionBusyIndicator). */
export function DesktopBusyRing(props: { size?: number; color?: string; active?: boolean }) {
  const size = props.size ?? 14;
  return (
    <DesktopSpinner
      name="loader-4"
      size={size}
      color={props.color ?? desktopPalette().primary}
      spinning={props.active !== false}
      durationMs={1000}
    />
  );
}

/**
 * Electron-matched modal overlay with 150ms backdrop opacity fade + card scale (0.98 <-> 1) enter/exit.
 * Keeps children mounted while playing the exit animation.
 */
export function DesktopModalOverlay(props: {
  open: () => boolean;
  onClose: () => void;
  testID?: string;
  zIndex?: number;
  alignTop?: boolean;
  padding?: number;
  children: JSX.Element | (() => JSX.Element);
}) {
  const p = () => desktopPalette();
  const mounted = signal(props.open());
  const backdropMotion = createMotion({ initial: { opacity: 0 } });
  const cardMotion = createMotion({ initial: { opacity: 0, scale: 0.98 } });
  let seq = 0;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

  effect(() => {
    if (!props.open()) return;
    const unbind = keymap.bind('escape', props.onClose, { when: 'always' });
    cleanup(unbind);
  });

  effect(() => {
    const isOpen = props.open();
    const mySeq = ++seq;
    clearTimeout(fallbackTimer);
    fallbackTimer = undefined;
    if (isOpen) {
      mounted.set(true);
      if (reduceMotion()) {
        backdropMotion.reset();
        cardMotion.reset();
        return;
      }
      void backdropMotion.play(
        { keyframes: [{ opacity: 0 }, { opacity: 1 }] },
        { duration: 150, easing: 'easeOut' },
      );
      void cardMotion.play(
        { keyframes: [{ opacity: 0, scale: 0.98 }, { opacity: 1, scale: 1 }] },
        { duration: 150, easing: 'easeOut' },
      );
    } else if (mounted()) {
      if (reduceMotion()) {
        mounted.set(false);
        return;
      }
      const finishExit = () => {
        if (seq === mySeq && !props.open()) {
          mounted.set(false);
        }
      };
      fallbackTimer = setTimeout(() => {
        fallbackTimer = undefined;
        finishExit();
      }, 200);
      void Promise.all([
        backdropMotion.play(
          { keyframes: [{ opacity: 1 }, { opacity: 0 }] },
          { duration: 140, easing: 'easeIn' },
        ),
        cardMotion.play(
          { keyframes: [{ opacity: 1, scale: 1 }, { opacity: 0, scale: 0.98 }] },
          { duration: 140, easing: 'easeIn' },
        ),
      ]).then(() => {
        clearTimeout(fallbackTimer);
        fallbackTimer = undefined;
        finishExit();
      });
    }
  });

  cleanup(() => {
    clearTimeout(fallbackTimer);
    fallbackTimer = undefined;
    backdropMotion.stop();
    cardMotion.stop();
  });

  return (
    <If when={mounted()}>
      <View
        testID={props.testID}
        style={{
          position: 'absolute',
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          zIndex: props.zIndex ?? 80,
          alignItems: 'center',
          justifyContent: props.alignTop ? 'flex-start' : 'center',
          padding: props.padding ?? 28,
          paddingTop: props.alignTop ? 64 : props.padding ?? 28,
          pointerEvents: props.open() ? 'auto' : 'none',
        }}
      >
        <View
          style={{
            ...backdropMotion.style,
            position: 'absolute',
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            backgroundColor: p().dark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(0, 0, 0, 0.20)',
          }}
        >
          <Button
            accessibilityLabel={t('dialog.common.actions.close')}
            style={{ width: '100%', height: '100%' }}
            onPress={props.onClose}
          />
        </View>
        <View
          style={{
            ...cardMotion.style,
            width: '100%',
            height: props.alignTop ? undefined : '100%',
            alignItems: 'center',
            justifyContent: props.alignTop ? 'flex-start' : 'center',
            pointerEvents: 'box-none',
          }}
        >
          {typeof props.children === 'function' ? props.children() : props.children}
        </View>
      </View>
    </If>
  );
}

/** Lightweight 150ms fade + slide presence wrapper for floating buttons and inline popups. */
export function DesktopFadeSlide(props: {
  open: () => boolean;
  offsetY?: number;
  children: JSX.Element | (() => JSX.Element);
}) {
  const offset = props.offsetY ?? 6;
  const mounted = signal(props.open());
  const motion = createMotion({ initial: { opacity: 0, translateY: offset } });
  let seq = 0;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

  effect(() => {
    const isOpen = props.open();
    const mySeq = ++seq;
    clearTimeout(fallbackTimer);
    fallbackTimer = undefined;
    if (isOpen) {
      mounted.set(true);
      if (reduceMotion()) {
        motion.reset();
        return;
      }
      void motion.play(
        {
          keyframes: [
            { opacity: 0, translateY: offset },
            { opacity: 1, translateY: 0 },
          ],
        },
        { duration: 150, easing: 'easeOut' },
      );
    } else if (mounted()) {
      if (reduceMotion()) {
        mounted.set(false);
        return;
      }
      const finishExit = () => {
        if (seq === mySeq && !props.open()) {
          mounted.set(false);
        }
      };
      fallbackTimer = setTimeout(() => {
        fallbackTimer = undefined;
        finishExit();
      }, 180);
      void motion
        .play(
          {
            keyframes: [
              { opacity: 1, translateY: 0 },
              { opacity: 0, translateY: offset },
            ],
          },
          { duration: 120, easing: 'easeIn' },
        )
        .then(() => {
          clearTimeout(fallbackTimer);
          fallbackTimer = undefined;
          finishExit();
        });
    }
  });

  cleanup(() => {
    clearTimeout(fallbackTimer);
    fallbackTimer = undefined;
    motion.stop();
  });

  return (
    <If when={mounted()}>
      <View style={{ ...motion.style, pointerEvents: props.open() ? 'auto' : 'none' }}>
        {typeof props.children === 'function' ? props.children() : props.children}
      </View>
    </If>
  );
}

/** Desktop bottom-right Sonner-style toast with 180ms slide-up + opacity enter/exit. */
export function DesktopToastHost(props: {
  testID?: string;
  message: { title: string; kind?: 'error' | 'info' | 'success' } | null;
  onDismiss?: () => void;
}) {
  const p = () => desktopPalette();
  const visible = signal(false);
  const shown = signal<{ title: string; kind?: 'error' | 'info' | 'success' } | null>(null);
  const motion = createMotion({ initial: { opacity: 0, translateY: 10 } });
  let seq = 0;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  const isOpen = () => Boolean(props.message && props.message.title.trim());

  effect(() => {
    const next = props.message;
    const mySeq = ++seq;
    clearTimeout(fallbackTimer);
    fallbackTimer = undefined;
    if (next && next.title.trim()) {
      shown.set(next);
      visible.set(true);
      if (reduceMotion()) {
        motion.reset();
        return;
      }
      void motion.play(
        { keyframes: [{ opacity: 0, translateY: 10 }, { opacity: 1, translateY: 0 }] },
        { duration: 180, easing: 'easeOut' },
      );
    } else if (visible()) {
      if (reduceMotion()) {
        visible.set(false);
        return;
      }
      const finishExit = () => {
        if (seq === mySeq && !isOpen()) {
          visible.set(false);
        }
      };
      fallbackTimer = setTimeout(() => {
        fallbackTimer = undefined;
        finishExit();
      }, 210);
      void motion
        .play(
          { keyframes: [{ opacity: 1, translateY: 0 }, { opacity: 0, translateY: 8 }] },
          { duration: 150, easing: 'easeIn' },
        )
        .then(() => {
          clearTimeout(fallbackTimer);
          fallbackTimer = undefined;
          finishExit();
        });
    }
  });

  cleanup(() => {
    clearTimeout(fallbackTimer);
    fallbackTimer = undefined;
    motion.stop();
  });

  return (
    <If when={visible() && !!shown()}>
      <View
        testID={props.testID}
        style={{
          ...desktopGlassPillStyle(14),
          ...motion.style,
          position: 'absolute',
          right: 16,
          bottom: 16,
          zIndex: 120,
          maxWidth: 380,
          paddingHorizontal: 14,
          paddingVertical: 10,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 10,
          pointerEvents: isOpen() ? 'auto' : 'none',
        }}
      >
        <Icon
          name={
            shown()?.kind === 'error'
              ? 'error-warning'
              : shown()?.kind === 'success'
                ? 'check'
                : 'information'
          }
          size={16}
          color={
            shown()?.kind === 'error'
              ? p().error
              : shown()?.kind === 'success'
                ? p().success
                : p().info
          }
        />
        <Text
          style={{
            flex: 1,
            fontSize: 13,
            color: p().foreground,
            lineHeight: 18,
          }}
        >
          {shown()?.title ?? ''}
        </Text>
        <If when={!!props.onDismiss}>
          <Button
            accessibilityLabel={t('mobile.surface.closeAria')}
            style={{
              width: 22,
              height: 22,
              borderRadius: 5,
              alignItems: 'center',
              justifyContent: 'center',
              ...DESKTOP_BTN_TRANSITION,
            }}
            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
            onPress={() => props.onDismiss?.()}
          >
            <Icon name="close" size={13} color={p().mutedForeground} />
          </Button>
        </If>
      </View>
    </If>
  );
}
