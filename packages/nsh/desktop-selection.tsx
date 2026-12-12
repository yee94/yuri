import { desktopWindowAcceptsKeys } from './desktop-window-keyboard';
import {
  cleanup,
  createMotion,
  effect,
  keymap,
  Overlay,
  platform,
  reduceMotion,
  Text,
  untracked,
  View,
  type Bounds,
  type Point,
  type ViewRef,
} from 'nsh';
import { Button } from 'nsh/base';
import { t } from './i18n';
import { DESKTOP_BTN_TRANSITION, DESKTOP_SOLID_ACTIVE_STYLE } from './desktop-motion';
import { desktopPalette } from './desktop-theme';
import {
  DESKTOP_ADD_TO_CHAT_SHORTCUT,
  DESKTOP_ADD_TO_SIDE_CHAT_SHORTCUT,
  formatDesktopSelectionShortcut,
} from './desktop-selection-core';

export * from './desktop-selection-core';

const SELECTION_MENU_ENTER_KEYFRAMES = [
  { opacity: 0, translateY: 4 },
  { opacity: 1, translateY: 0 },
];

export type DesktopSelectionActionPillProps = {
  canAddToChat?: () => boolean;
  canAddToSideChat?: () => boolean;
  onAddToChat: () => void;
  onAddToSideChat?: () => void;
  onHoldPress?: () => void;
  onReleasePress?: () => void;
};

/**
 * Compact pill aligned with WebView `TextSelectionMenu.tsx`:
 * `[ Add to chat  ⌘L | Ask BTW  ⇧⌘S ]`.
 */
export function DesktopSelectionActionPill(props: DesktopSelectionActionPillProps) {
  const p = () => desktopPalette();
  const showChat = () => (props.canAddToChat ? props.canAddToChat() : true);
  const showBtw = () => Boolean(props.onAddToSideChat) && (props.canAddToSideChat ? props.canAddToSideChat() : true);
  const chatShortcut = formatDesktopSelectionShortcut(DESKTOP_ADD_TO_CHAT_SHORTCUT);
  const btwShortcut = formatDesktopSelectionShortcut(DESKTOP_ADD_TO_SIDE_CHAT_SHORTCUT);

  const motion = createMotion(
    untracked(reduceMotion)
      ? undefined
      : { enter: { keyframes: [...SELECTION_MENU_ENTER_KEYFRAMES] }, duration: 160, easing: 'easeOut' },
  );
  effect(() => {
    if (reduceMotion()) motion.reset();
  });
  cleanup(() => motion.stop());

  // While the pill is mounted, bind Mod+L / Mod+Shift+S with highest precedence (newest binding wins).
  effect(() => {
    if (!desktopWindowAcceptsKeys()) return;
    const canChat = showChat();
    const canBtw = showBtw();
    if (!canChat && !canBtw) return;
    const unbinds: Array<() => void> = [];
    if (canChat) {
      unbinds.push(
        keymap.bind(
          DESKTOP_ADD_TO_CHAT_SHORTCUT,
          () => {
            props.onAddToChat();
          },
          { when: 'always', overFocused: true },
        ),
      );
    }
    if (canBtw) {
      unbinds.push(
        keymap.bind(
          DESKTOP_ADD_TO_SIDE_CHAT_SHORTCUT,
          () => {
            props.onAddToSideChat?.();
          },
          { when: 'always', overFocused: true },
        ),
      );
    }
    cleanup(() => {
      for (const unbind of unbinds) unbind();
    });
  });

  return (
    <View
      testID="desktop-selection-menu-pill"
      onMouseEnter={() => props.onHoldPress?.()}
      onMouseLeave={() => props.onReleasePress?.()}
      onTouchStartCapture={() => props.onHoldPress?.()}
      onTouchEndCapture={() => props.onReleasePress?.()}
      onTouchCancelCapture={() => props.onReleasePress?.()}
      style={{
        ...(reduceMotion() ? {} : motion.style),
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
        padding: 2,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: p().border,
        backgroundColor: p().elevated,
        ...(platform.os === 'android'
          ? {}
          : {
              boxShadow: p().dark
                ? '0 4px 14px rgba(0, 0, 0, 0.40), 0 1px 3px rgba(0, 0, 0, 0.24)'
                : '0 4px 12px rgba(0, 0, 0, 0.10), 0 1px 2px rgba(0, 0, 0, 0.06)',
            }),
      }}
    >
      <If when={showChat()}>
        <Button
          testID="desktop-selection-add-to-chat"
          accessibilityLabel={t('chat.textSelection.actions.addToChat')}
          style={{
            height: 24,
            paddingHorizontal: 8,
            borderRadius: 6,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
            ...DESKTOP_BTN_TRANSITION,
          }}
          hoverStyle={{ backgroundColor: p().hover }}
          activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
          onPress={props.onAddToChat}
        >
          <Text style={{ fontSize: 12, color: p().foreground, lineHeight: 16 }}>
            {t('chat.textSelection.actions.addToChat')}
          </Text>
          <If when={!!chatShortcut}>
            <Text style={{ fontSize: 11, color: p().mutedForeground, letterSpacing: 0.6 }}>
              {chatShortcut}
            </Text>
          </If>
        </Button>
      </If>

      <If when={showChat() && showBtw()}>
        <View
          accessible={false}
          style={{
            width: 1,
            height: 12,
            backgroundColor: p().border,
            flexShrink: 0,
          }}
        />
      </If>

      <If when={showBtw()}>
        <Button
          testID="desktop-selection-add-to-btw"
          accessibilityLabel={t('chat.textSelection.actions.addToSideChat')}
          style={{
            height: 24,
            paddingHorizontal: 8,
            borderRadius: 6,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 6,
            ...DESKTOP_BTN_TRANSITION,
          }}
          hoverStyle={{ backgroundColor: p().hover }}
          activeStyle={DESKTOP_SOLID_ACTIVE_STYLE}
          onPress={() => props.onAddToSideChat?.()}
        >
          <Text style={{ fontSize: 12, color: p().foreground, lineHeight: 16 }}>
            {t('chat.textSelection.actions.addToSideChat')}
          </Text>
          <If when={!!btwShortcut}>
            <Text style={{ fontSize: 11, color: p().mutedForeground, letterSpacing: 0.6 }}>
              {btwShortcut}
            </Text>
          </If>
        </Button>
      </If>
    </View>
  );
}

export type DesktopSelectionActionMenuProps = DesktopSelectionActionPillProps & {
  open: () => boolean;
  anchor: () => Bounds | ViewRef | null;
  placement?: 'top' | 'bottom';
  align?: 'start' | 'center' | 'end';
  offset?: number;
  onDismiss: () => void;
  onCancel?: () => void;
  onPressOutside?: (event: { pagePosition: Point }) => void;
};

/** Anchored floating selection bar rendered in an `Overlay` above the current text or code selection. */
export function DesktopSelectionActionMenu(props: DesktopSelectionActionMenuProps) {
  const hasVisibleAction = () =>
    (props.canAddToChat ? props.canAddToChat() : true) ||
    (Boolean(props.onAddToSideChat) && (props.canAddToSideChat ? props.canAddToSideChat() : true));

  return (
    <If when={props.open() && !!props.anchor() && hasVisibleAction()}>
      <Overlay
        testID="desktop-selection-menu"
        anchor={props.anchor()!}
        placement={props.placement ?? 'top'}
        align={props.align ?? 'center'}
        offset={props.offset ?? 10}
        margin={8}
        onCancel={props.onCancel ?? props.onDismiss}
        onPressOutside={props.onPressOutside ?? props.onDismiss}
      >
        <DesktopSelectionActionPill
          canAddToChat={props.canAddToChat}
          canAddToSideChat={props.canAddToSideChat}
          onAddToChat={props.onAddToChat}
          onAddToSideChat={props.onAddToSideChat}
          onHoldPress={props.onHoldPress}
          onReleasePress={props.onReleasePress}
        />
      </Overlay>
    </If>
  );
}
