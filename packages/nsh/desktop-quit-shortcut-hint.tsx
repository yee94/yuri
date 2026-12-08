import { Overlay, Text, View } from 'nsh';
import { desktopQuitHintOwner } from './desktop-quit-shortcut';
import { desktopGlassPopoverStyle, desktopPalette } from './desktop-theme';
import { t } from './i18n';

/**
 * Centered top-layer macOS double-press Cmd+Q confirmation HUD matching
 * Electron `packages/electron/preload.mjs` (`yuri:quit-hint`).
 */
export function DesktopQuitShortcutHint(props: { windowId: string }) {
  const p = () => desktopPalette();
  return (
    <If when={desktopQuitHintOwner() === props.windowId}>
      <Overlay
        testID="desktop-quit-shortcut-hint-overlay"
        margin={0}
        style={{
          position: 'absolute',
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          alignItems: 'center',
          justifyContent: 'center',
          paddingHorizontal: 24,
          pointerEvents: 'none',
        }}
      >
        <View
          testID="desktop-quit-shortcut-hint"
          accessibilityLiveRegion="polite"
          accessibilityLabel={t('desktop.quitShortcutHint')}
          accessible
          style={{
            ...desktopGlassPopoverStyle(16),
            paddingVertical: 16,
            paddingHorizontal: 24,
            maxWidth: '90%',
            pointerEvents: 'none',
          }}
        >
          <Text
            style={{
              fontSize: 20,
              fontWeight: '500',
              lineHeight: 30,
              textAlign: 'center',
              color: p().foreground,
            }}
          >
            {t('desktop.quitShortcutHint')}
          </Text>
        </View>
      </Overlay>
    </If>
  );
}
