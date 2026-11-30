import { View } from 'nsh';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { nativeDensity } from './appearance';
import { chatPressFeedback } from './chat-haptics';

export function NativeComposerSend(props: { disabled: boolean; inFlight: boolean; onPress: () => void; canAbort?: boolean; hasContent?: boolean; onStop?: () => void; testIDPrefix?: string; filledWhenDisabled?: boolean }) {
  const id = (name: string) => `${props.testIDPrefix ?? ''}${name}`;
  const geometry = () => nativeDensity().chat.send;
  const send = () => { if (!props.disabled && !props.inFlight) { chatPressFeedback(); props.onPress(); } };
  const stop = () => { if (props.onStop) { chatPressFeedback(); props.onStop(); } };
  const sendClass = 'size-8 rounded-full items-center justify-center active:bg-accent';
  return <If when={props.canAbort && !props.hasContent && !!props.onStop} else={<Button testID={id('send')} class={props.inFlight ? sendClass : `${sendClass} ${props.filledWhenDisabled ? 'disabled:opacity-50' : 'disabled:opacity-40'}`} style={{ width: geometry().target, height: geometry().target }} hitSlop={geometry().hitSlop} disabled={props.disabled || props.inFlight} onPress={send} accessibilityLabel={t(props.inFlight ? 'chat.chatInput.actions.sendingMessageAria' : 'chat.chatInput.actions.sendMessageAria')}>
    <If when={props.filledWhenDisabled || !props.disabled || props.inFlight} else={<View testID={id('send-ghost')}><Icon name="send-plane-2" size={geometry().ghost} /></View>}>
      <View testID={id('send-disc')} class="size-6 rounded-full bg-foreground items-center justify-center" style={{ width: geometry().disc, height: geometry().disc }}>
        <If when={props.inFlight} else={<View testID={id('send-arrow')}><Icon name="arrow-up" size={geometry().disc * .56} tone="background" /></View>}>
          <View testID={id('send-loading')} class="animate-spin"><Icon name="loader-4" size={geometry().disc * .5} tone="background" /></View>
        </If>
      </View>
    </If>
  </Button>}>
    <Button testID={id('stop')} class="size-8 rounded-full items-center justify-center active:bg-accent" style={{ width: geometry().target, height: geometry().target }} hitSlop={geometry().hitSlop} onPress={stop} accessibilityLabel={t('chat.chatInput.actions.stopGeneratingAria')}>
      <View testID={id('stop-disc')} class="size-6 rounded-full bg-foreground items-center justify-center" style={{ width: geometry().disc, height: geometry().disc }}><View testID={id('stop-glyph')} class="bg-background" style={{ width: geometry().disc * .38, height: geometry().disc * .38, borderRadius: geometry().disc * .38 * .2 }} /></View>
    </Button>
  </If>;
}
