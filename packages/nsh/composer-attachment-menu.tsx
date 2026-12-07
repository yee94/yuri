import { effect, platform, signal, Text, View } from 'nsh';
import { Button, MenuButton, Popover } from 'nsh/base';
import { Icon } from './Icon';
import { chatPressFeedback } from './chat-haptics';
import { t } from './i18n';
import { nativeComposerSurface } from './composer-surface';
import { androidMenuSurface } from './glass-surface';
import { desktopGlassHoverFill, desktopGlassPopoverStyle } from './desktop-theme';

const choices = [
  { id: 'images', label: 'chat.chatInput.actions.attachPhotos', icon: 'photo.on.rectangle' },
  { id: 'files', label: 'chat.chatInput.actions.attachFiles', icon: 'folder' },
] as const;
type AttachmentKind = typeof choices[number]['id'];
const triggerClass = 'rounded-full items-center justify-center active:bg-accent disabled:opacity-40';

export function NativeComposerAttachmentMenu(props: {
  testID: string;
  disabled: boolean;
  iconSize?: number;
  expanded?: boolean;
  compact?: boolean;
  glass?: 'standalone' | 'grouped';
  onSelect: (kind: AttachmentKind) => void;
}) {
  const buttonClass = () => `${props.expanded ? 'w-9 h-11 android:w-6 android:h-9 shrink-0' : props.compact ? 'size-8 android:w-6 android:h-9 shrink-0' : 'size-8'} ${triggerClass}`;
  if (platform.os === 'ios') {
    // UIKit displays the items bottom-up when the menu opens from the composer.
    const items = [...choices].reverse();
    return <MenuButton testID={props.testID} disabled={props.disabled} class={props.glass ? 'size-11 shrink-0 rounded-full items-center justify-center disabled:opacity-40' : buttonClass()}
      style={props.glass && props.glass !== 'grouped' ? { ...nativeComposerSurface, borderRadius: 22 } : undefined}
      accessibilityLabel={t('chat.chatInput.actions.addAttachment')}
      items={items.map(choice => ({ ...choice, label: t(choice.label) }))}
      onSelect={({ id }) => {
        if (props.disabled || (id !== 'images' && id !== 'files')) return;
        chatPressFeedback();
        props.onSelect(id);
      }}>
      <Icon name="attachment-2" size={props.iconSize ?? 20} />
    </MenuButton>;
  }
  const open = signal(false);
  effect(() => { if (props.disabled) open.set(false); });
  function select(kind: AttachmentKind) {
    if (!open() || props.disabled) return;
    open.set(false);
    props.onSelect(kind);
  }
  return <Popover open={open() && !props.disabled} placement="top" align="start" offset={6} margin={8}
    popupClass={platform.os === 'android' ? 'min-w-44 max-w-64 rounded-2xl p-1' : platform.desktop ? 'min-w-44 max-w-64 p-1' : 'min-w-44 max-w-64 rounded-xl border border-border bg-card p-1 shadow-md'}
    popupStyle={platform.os === 'android' ? androidMenuSurface() : platform.desktop ? desktopGlassPopoverStyle(12) : undefined}
    onOpenChange={event => {
      if (event.open && !props.disabled) chatPressFeedback();
      open.set(event.open && !props.disabled);
    }}
    trigger={<View testID={props.testID} role="button" focusable={!props.disabled} disabled={props.disabled}
      accessibilityLabel={t('chat.chatInput.actions.addAttachment')} accessibilityState={{ expanded: open() && !props.disabled }}
      class={buttonClass()} hitSlop={props.expanded ? { left: 4 } : platform.os === 'android' && props.compact ? { top: 4, bottom: 4, left: 4 } : 6}>
      <Icon name="attachment-2" size={props.iconSize ?? (platform.os === 'android' && (props.expanded || props.compact) ? 18 : 20)} />
    </View>}>
    <View testID={`${props.testID}-options`} role="menu">
      <Button testID={`${props.testID}-photos`} role="menuitem"
        class={platform.desktop ? 'min-h-8 justify-center rounded-lg px-2.5' : 'min-h-11 justify-center rounded-lg px-3 active:bg-accent'}
        hoverStyle={platform.desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined}
        onPress={() => select('images')}>
        <Text class={platform.desktop ? 'text-xs text-card-foreground' : 'text-sm text-card-foreground'}>{t('chat.chatInput.actions.attachPhotos')}</Text>
      </Button>
      <Button testID={`${props.testID}-files`} role="menuitem"
        class={platform.desktop ? 'min-h-8 justify-center rounded-lg px-2.5' : 'min-h-11 justify-center rounded-lg px-3 active:bg-accent'}
        hoverStyle={platform.desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined}
        onPress={() => select('files')}>
        <Text class={platform.desktop ? 'text-xs text-card-foreground' : 'text-sm text-card-foreground'}>{t('chat.chatInput.actions.attachFiles')}</Text>
      </Button>
    </View>
  </Popover>;
}
