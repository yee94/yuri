import { mobilePressClass } from './mobile-press-motion';
import { effect, platform, reduceMotion, signal, Text, View } from 'nsh';
import { Button, MenuButton, Popover } from 'nsh/base';
import { Icon } from './Icon';
import { chatPressFeedback } from './chat-haptics';
import { t } from './i18n';
import { nativeComposerSurface } from './composer-surface';
import { androidFloatingSurface, androidMenuSurface, androidGlass } from './glass-surface';
import { desktopGlassHoverFill, desktopGlassPopoverStyle } from './desktop-theme';

const choices = [{ id: 'images', testSuffix: 'photos', label: 'chat.chatInput.actions.attachPhotos', icon: 'photo.on.rectangle' }, { id: 'files', testSuffix: 'files', label: 'chat.chatInput.actions.attachFiles', icon: 'folder' }] as const;
type AttachmentKind = typeof choices[number]['id'];
export function NativeComposerAttachmentMenu(props: { testID: string; disabled: boolean; iconSize?: number; expanded?: boolean; compact?: boolean; glass?: 'standalone' | 'grouped'; onSelect: (kind: AttachmentKind) => void }) {
  const buttonClass = () => `${props.expanded ? 'w-9 h-11 android:w-6 android:h-9 shrink-0' : props.compact ? 'size-8 android:w-6 android:h-9 shrink-0' : 'size-8'} rounded-full items-center justify-center ${mobilePressClass('icon')} disabled:opacity-40`;
  if (platform.os === 'ios') {
    return <MenuButton testID={props.testID} disabled={props.disabled} class={props.glass ? 'size-11 shrink-0 rounded-full items-center justify-center disabled:opacity-40' : buttonClass()} style={props.glass && props.glass !== 'grouped' ? { ...nativeComposerSurface, borderRadius: 22 } : undefined} accessibilityLabel={t('chat.chatInput.actions.addAttachment')} items={choices.map(c => ({ id: c.id, icon: c.icon, label: t(c.label) }))} onSelect={({ id }) => { if (!props.disabled && (id === 'images' || id === 'files')) { chatPressFeedback(); props.onSelect(id); } }}><Icon name="attachment-2" size={props.iconSize ?? 20} /></MenuButton>;
  }
  const open = signal(false);
  const animate = () => platform.os === 'android' && androidGlass() && !reduceMotion();
  effect(() => { if (props.disabled) open.set(false); });
  return <Popover open={open() && !props.disabled} placement="top" align="start" offset={6} margin={8}
    popupClass={platform.os === 'android' ? 'min-w-44 max-w-64 rounded-2xl p-1' : platform.desktop ? 'min-w-44 max-w-64 p-1' : 'min-w-44 max-w-64 rounded-xl border border-border bg-card p-1 shadow-md'}
    popupStyle={animate() ? { ...androidMenuSurface(), transformOrigin: 'bottom left', transitionProperty: 'opacity, transform', transitionDuration: open() ? 210 : 140, transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)' } : platform.os === 'android' ? androidMenuSurface() : platform.desktop ? desktopGlassPopoverStyle(12) : undefined}
    popupStartingClass={animate() ? 'opacity-0 scale-75' : undefined} popupEndingClass={animate() ? 'opacity-0 scale-90' : undefined}
    onOpenChange={e => { if (e.open && !props.disabled) chatPressFeedback(); open.set(e.open && !props.disabled); }}
    trigger={<View testID={props.testID} role="button" focusable={!props.disabled} disabled={props.disabled} accessibilityLabel={t('chat.chatInput.actions.addAttachment')} accessibilityState={{ expanded: open() && !props.disabled }} class={buttonClass()}
      style={props.glass === 'standalone' && androidGlass() ? { ...androidFloatingSurface(), width: 44, height: 44 } : undefined}
      hitSlop={props.expanded ? { left: 4 } : platform.os === 'android' && props.compact ? { top: 4, bottom: 4, left: 4 } : 6}><Icon name="attachment-2" size={props.iconSize ?? (platform.os === 'android' && (props.expanded || props.compact) ? 18 : 20)} /></View>}>
    <View testID={`${props.testID}-options`} role="menu">
      {choices.map(c => <Button testID={`${props.testID}-${c.testSuffix}`} role="menuitem" class={platform.desktop ? 'min-h-8 justify-center rounded-lg px-2.5' : `min-h-11 justify-center rounded-lg px-3 ${mobilePressClass('row')}`} hoverStyle={platform.desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined} onPress={() => { if (open() && !props.disabled) { open.set(false); props.onSelect(c.id); } }}><Text class={platform.desktop ? 'text-xs text-card-foreground' : 'text-sm text-card-foreground'}>{t(c.label)}</Text></Button>)}
    </View>
  </Popover>;
}
