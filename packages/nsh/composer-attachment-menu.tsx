import { effect, signal, Text, View } from 'nsh';
import { Button, Popover } from 'nsh/base';
import { Icon } from './Icon';
import { chatPressFeedback } from './chat-haptics';
import { t } from './i18n';

type AttachmentKind = 'images' | 'files';

export function NativeComposerAttachmentMenu(props: {
  testID: string;
  disabled: boolean;
  iconSize?: number;
  onSelect: (kind: AttachmentKind) => void;
}) {
  const open = signal(false);
  effect(() => { if (props.disabled) open.set(false); });
  function select(kind: AttachmentKind) {
    if (!open() || props.disabled) return;
    open.set(false);
    props.onSelect(kind);
  }
  return <Popover open={open() && !props.disabled} placement="top" align="start" offset={6} margin={8}
    popupClass="min-w-44 max-w-64 rounded-xl border border-border bg-card p-1 shadow-md"
    onOpenChange={event => {
      if (event.open && !props.disabled) chatPressFeedback();
      open.set(event.open && !props.disabled);
    }}
    trigger={<View testID={props.testID} role="button" focusable={!props.disabled} disabled={props.disabled}
      accessibilityLabel={t('chat.chatInput.actions.addAttachment')} accessibilityState={{ expanded: open() && !props.disabled }}
      class="size-8 rounded-full items-center justify-center active:bg-accent disabled:opacity-40" hitSlop={6}>
      <Icon name="attachment-2" size={props.iconSize ?? 20} />
    </View>}>
    <View testID={`${props.testID}-options`} role="menu">
      <Button testID={`${props.testID}-photos`} role="menuitem" class="min-h-11 justify-center rounded-lg px-3 active:bg-accent" onPress={() => select('images')}>
        <Text class="text-sm text-card-foreground">{t('chat.chatInput.actions.attachPhotos')}</Text>
      </Button>
      <Button testID={`${props.testID}-files`} role="menuitem" class="min-h-11 justify-center rounded-lg px-3 active:bg-accent" onPress={() => select('files')}>
        <Text class="text-sm text-card-foreground">{t('chat.chatInput.actions.attachFiles')}</Text>
      </Button>
    </View>
  </Popover>;
}
