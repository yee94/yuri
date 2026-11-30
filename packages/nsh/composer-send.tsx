import { View } from 'nsh';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { nativeDensity } from './appearance';
import { chatPressFeedback } from './chat-haptics';

export function NativeComposerSend(props: { disabled: boolean; inFlight: boolean; onPress: () => void; canAbort?: boolean; hasContent?: boolean; onStop?: () => void; testIDPrefix?: string; filledWhenDisabled?: boolean }) {
  const id = (name: string) => `${props.testIDPrefix ?? ''}${name}`;
  const geometry = () => nativeDensity().chat.send;
  const target = () => props.filledWhenDisabled ? { width: Math.max(36, geometry().target), height: Math.max(44, geometry().target) } : { width: geometry().target, height: geometry().target };
  const disc = () => props.filledWhenDisabled ? Math.max(26, geometry().disc) : geometry().disc;
  const hitSlop = () => props.filledWhenDisabled ? { left: 3, right: 5 } : geometry().hitSlop;
  const send = () => { if (!props.disabled && !props.inFlight) { chatPressFeedback(); props.onPress(); } };
  const stop = () => { if (props.onStop) { chatPressFeedback(); props.onStop(); } };
  const sendClass = 'size-8 rounded-full items-center justify-center active:bg-accent';
  return <If when={props.canAbort && !props.hasContent && !!props.onStop} else={<Button testID={id('send')} class={props.inFlight ? sendClass : `${sendClass} ${props.filledWhenDisabled ? 'disabled:opacity-50' : 'disabled:opacity-40'}`} style={target()} hitSlop={hitSlop()} disabled={props.disabled || props.inFlight} onPress={send} accessibilityLabel={t(props.inFlight ? 'chat.chatInput.actions.sendingMessageAria' : 'chat.chatInput.actions.sendMessageAria')}>
    <If when={props.filledWhenDisabled || !props.disabled || props.inFlight} else={<View testID={id('send-ghost')}><Icon name="send-plane-2" size={geometry().ghost} /></View>}>
      <View testID={id('send-disc')} class="size-6 rounded-full bg-foreground items-center justify-center" style={{ width: disc(), height: disc() }}>
        <If when={props.inFlight} else={<View testID={id('send-arrow')}><Icon name="arrow-up" size={disc() * .56} tone="background" /></View>}>
          <View testID={id('send-loading')} class="animate-spin"><Icon name="loader-4" size={disc() * .5} tone="background" /></View>
        </If>
      </View>
    </If>
  </Button>}>
    <Button testID={id('stop')} class="size-8 rounded-full items-center justify-center active:bg-accent" style={target()} hitSlop={hitSlop()} onPress={stop} accessibilityLabel={t('chat.chatInput.actions.stopGeneratingAria')}>
      <View testID={id('stop-disc')} class="size-6 rounded-full bg-foreground items-center justify-center" style={{ width: disc(), height: disc() }}><View testID={id('stop-glyph')} class="bg-background" style={{ width: disc() * .38, height: disc() * .38, borderRadius: disc() * .38 * .2 }} /></View>
    </Button>
  </If>;
}
