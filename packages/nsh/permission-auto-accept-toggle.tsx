import { platform, Text } from 'nsh';
import { Button, Tooltip } from 'nsh/base';
import { token } from './appearance-colors';
import { chatPressFeedback } from './chat-haptics';
import { DESKTOP_BTN_TRANSITION, DESKTOP_SOLID_ACTIVE_STYLE } from './desktop-motion';
import {
  DESKTOP_GLASS_POPOVER_FADE_CLASS,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopColorWithAlpha,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';
import { Icon } from './Icon';
import { t } from './i18n';
import { mobilePressClass } from './mobile-press-motion';
import { nativeControlScale } from './native-density';
import type { SessionPermissionAutoAcceptController } from './permission-auto-accept';

export function PermissionAutoAcceptToggle(props: {
  testID?: string;
  controller: SessionPermissionAutoAcceptController;
  disabled?: boolean;
  dimmed?: boolean;
  onToggleError?: () => void;
}) {
  const enabled = () => props.controller.enabled();
  const busy = () => props.controller.busy();
  const isDisabled = () => Boolean(props.disabled) || busy();
  const label = () =>
    enabled()
      ? t('chat.chatInput.permissionAutoAccept.disable')
      : t('chat.chatInput.permissionAutoAccept.enable');
  const statusTooltip = () =>
    enabled()
      ? t('chat.chatInput.permissionAutoAccept.on')
      : t('chat.chatInput.permissionAutoAccept.off');

  const handlePress = () => {
    if (isDisabled()) return;
    if (platform?.desktop !== true) chatPressFeedback();
    void props.controller.toggle().then(ok => {
      if (!ok) props.onToggleError?.();
    });
  };

  if (platform?.desktop === true) {
    const p = () => desktopPalette();
    return (
      <If when={props.controller.visible()}>
        <Button
          testID={props.testID ?? 'desktop-composer-permission-auto-accept'}
          accessibilityLabel={label()}
          tooltip={
            <Tooltip
              placement="top"
              offset={6}
              delay={250}
              style={{
                ...desktopGlassPopoverStyle(8),
                paddingHorizontal: 9,
                paddingVertical: 5,
                ...DESKTOP_GLASS_POPOVER_TRANSITION,
              }}
              startingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
              endingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
            >
              <Text style={{ fontSize: 12, lineHeight: 16, color: p().foreground }}>
                {statusTooltip()}
              </Text>
            </Tooltip>
          }
          disabled={isDisabled()}
          style={{
            width: 28,
            height: 28,
            borderRadius: 8,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: 'transparent',
            opacity: isDisabled() ? 0.45 : props.dimmed ? 0.4 : 1,
            ...DESKTOP_BTN_TRANSITION,
          }}
          hoverStyle={
            isDisabled()
              ? undefined
              : { backgroundColor: desktopColorWithAlpha(p().foreground, 0.06) }
          }
          activeStyle={isDisabled() ? undefined : DESKTOP_SOLID_ACTIVE_STYLE}
          onPress={handlePress}
        >
          <Icon
            name={enabled() ? 'shield-check' : 'shield'}
            size={16}
            strokeWidth={1.75}
            color={enabled() ? p().foreground : p().mutedForeground}
          />
        </Button>
      </If>
    );
  }

  const android = platform.os === 'android';
  const size = (android ? 28 : 32) * nativeControlScale;
  const iconSize = (android ? 16 : 18) * nativeControlScale;
  return (
    <If when={props.controller.visible()}>
      <Button
        testID={props.testID ?? 'composer-permission-auto-accept'}
        class={`items-center justify-center rounded-lg ${mobilePressClass('control')} disabled:opacity-40`}
        style={{
          width: size,
          height: size,
          backgroundColor: 'transparent',
        }}
        hitSlop={android ? { top: 5, bottom: 5, left: 3, right: 3 } : { top: 6, bottom: 6, left: 4, right: 4 }}
        disabled={isDisabled()}
        accessibilityLabel={label()}
        onPress={handlePress}
      >
        <Icon
          name={enabled() ? 'shield-check' : 'shield'}
          size={iconSize}
          strokeWidth={1.75}
          color={enabled() ? token('foreground') : token('muted-foreground')}
        />
      </Button>
    </If>
  );
}
