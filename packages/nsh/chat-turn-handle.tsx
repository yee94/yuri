import { colorScheme, platform, reduceMotion, Text, token, View, type ViewStyle } from 'nsh';
import { Button } from 'nsh/base';
import type { ChatTurnHandleController } from './chat-turn-handle-model';
import { androidFloatingSurface } from './glass-surface';
import { Icon } from './Icon';
import { t } from './i18n';
import { mobilePressActiveStyle, mobilePressTransition } from './mobile-press-motion';

const EAR_VISIBLE_WIDTH = 50;
const EAR_HEIGHT = 62;
const EAR_RADIUS = 24;
/**
 * iOS 26 `UIGlassEffect` only applies a uniform corner radius (ignoring per-corner 0 on the right).
 * Extending the glass view past the right screen edge by one corner radius keeps the left corners
 * authentically curved in Liquid Glass while the visible right edge sits razor-flush with the bezel.
 */
const IOS_OFFSCREEN_TAIL = EAR_RADIUS;

function earSurfaceStyle(): ViewStyle {
  const dark = colorScheme() === 'dark';
  return platform.os === 'android'
    ? {
        borderTopLeftRadius: EAR_RADIUS,
        borderBottomLeftRadius: EAR_RADIUS,
        borderTopRightRadius: 0,
        borderBottomRightRadius: 0,
        ...androidFloatingSurface(
          dark
            ? `color-mix(in srgb, ${token('card')} 92%, ${token('foreground')} 8%)`
            : token('background'),
        ),
        borderRightWidth: 0,
      }
    : {
        borderRadius: EAR_RADIUS,
        glassEffect: 'regular' as const,
        backgroundColor: 'transparent',
        backdropFilter: 'blur(24px) saturate(1.25)',
        borderCurve: 'continuous' as const,
      };
}

function hintSurfaceStyle(): ViewStyle {
  const dark = colorScheme() === 'dark';
  return platform.os === 'android'
    ? {
        borderRadius: 999,
        ...androidFloatingSurface(
          dark
            ? `color-mix(in srgb, ${token('card')} 92%, ${token('foreground')} 8%)`
            : token('background'),
        ),
      }
    : {
        borderRadius: 999,
        glassEffect: 'regular' as const,
        backgroundColor: 'transparent',
        backdropFilter: 'blur(24px) saturate(1.25)',
      };
}

/**
 * Right-edge docked Liquid Glass turn-jump ear for mobile transcripts.
 * Press scaling anchors to `right center` so the ear compresses seamlessly into the right screen edge.
 */
export function NativeChatTurnHandle(props: {
  controller: ChatTurnHandleController;
  bottom: number;
}) {
  if (platform.desktop) return null;

  const android = platform.os === 'android';
  const tail = android ? 0 : IOS_OFFSCREEN_TAIL;
  const visible = () => props.controller.visible();
  const down = () => props.controller.direction() === 'down';
  const hintShown = () => visible() && props.controller.hintVisible();
  const dark = () => colorScheme() === 'dark';
  const counterLabel = () => {
    if (down()) return t('chat.timeline.actions.latest');
    const total = props.controller.totalTurns();
    const current = props.controller.displayTurn();
    return total > 1 && current > 0 ? `${current}/${total}` : '';
  };

  const containerMotion = (): ViewStyle =>
    reduceMotion()
      ? {
          transitionProperty: 'opacity',
          transitionDuration: 140,
          transitionTimingFunction: 'ease-out',
        }
      : {
          transitionProperty: 'transform, opacity',
          transitionTimingFunction: 'spring(420, 32)',
        };

  const hintMotion = (): ViewStyle =>
    reduceMotion()
      ? {
          transitionProperty: 'opacity',
          transitionDuration: 120,
          transitionTimingFunction: 'ease-out',
        }
      : {
          transitionProperty: 'transform, opacity',
          transitionDuration: 220,
          transitionTimingFunction: 'ease-out',
        };

  return (
    <View
      testID="chat-turn-handle"
      accessibilityElementsHidden={!visible()}
      style={{
        position: 'absolute',
        right: 0,
        bottom: props.bottom,
        zIndex: 2,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        pointerEvents: visible() ? 'box-none' : 'none',
        opacity: visible() ? 1 : 0,
        transformOrigin: 'right center',
        transform: reduceMotion()
          ? undefined
          : [{ translateX: visible() ? 0 : 68 }, { scale: visible() ? 1 : 0.92 }],
        ...containerMotion(),
      }}
    >
      <If when={props.controller.hintMounted()}>
        <View
          testID="chat-turn-handle-hint"
          accessible={false}
          accessibilityElementsHidden
          style={{
            ...hintSurfaceStyle(),
            paddingHorizontal: 10,
            paddingVertical: 5,
            pointerEvents: 'none',
            opacity: hintShown() ? 1 : 0,
            transform: reduceMotion() ? undefined : [{ translateX: hintShown() ? 0 : 10 }],
            ...hintMotion(),
          }}
        >
          <Text
            class="text-foreground font-semibold"
            style={{ fontSize: 11, lineHeight: 14, numberOfLines: 1 }}
          >
            {t(down() ? 'chat.timeline.actions.latest' : 'chat.timeline.actions.previousTurn')}
          </Text>
        </View>
      </If>

      <Button
        testID="chat-turn-handle-button"
        hitSlop={{ top: 8, bottom: 8, left: 10, right: 0 }}
        accessibilityLabel={t(down() ? 'chat.scrollToBottom.aria' : 'chat.timeline.actions.previousTurn')}
        style={{
          ...earSurfaceStyle(),
          width: EAR_VISIBLE_WIDTH + tail,
          height: EAR_HEIGHT,
          marginRight: tail > 0 ? -tail : 0,
          alignItems: 'center',
          justifyContent: 'center',
          gap: 2,
          paddingRight: tail + 4,
          position: 'relative',
          overflow: 'hidden',
          transformOrigin: 'right center',
          ...mobilePressTransition('control'),
        }}
        activeStyle={mobilePressActiveStyle('control')}
        onPress={() => {
          void props.controller.press();
        }}
      >
        <View
          accessible={false}
          accessibilityElementsHidden
          style={{
            position: 'absolute',
            right: tail + 4,
            width: 2.5,
            height: 18,
            borderRadius: 99,
            backgroundColor: dark() ? 'rgba(255, 255, 255, 0.30)' : 'rgba(15, 23, 42, 0.20)',
            pointerEvents: 'none',
          }}
        />
        <Icon
          name={down() ? 'arrow-down' : 'arrow-up-double'}
          size={18}
          strokeWidth={2.2}
          color={token('foreground')}
        />
        <If when={counterLabel().length > 0}>
          <Text
            testID="chat-turn-handle-counter"
            class="text-muted-foreground font-semibold"
            style={{ fontSize: 10, lineHeight: 12, numberOfLines: 1 }}
          >
            {counterLabel()}
          </Text>
        </If>
      </Button>
    </View>
  );
}
