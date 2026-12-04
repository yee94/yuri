import { platform, View } from 'nsh';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { nativeDensity } from './appearance';
import { chatPressFeedback } from './chat-haptics';
import { nativeControlScale } from './native-density';

export function NativeComposerSend(props: { disabled: boolean; inFlight: boolean; optimistic?: boolean; onPress: () => void; canAbort?: boolean; hasContent?: boolean; onStop?: () => void; testIDPrefix?: string; filledWhenDisabled?: boolean; compact?: boolean }) {
  const id = (name: string) => `${props.testIDPrefix ?? ''}${name}`;
  const geometry = () => nativeDensity().chat.send;
  const androidExpanded = () => platform.os === 'android' && props.filledWhenDisabled;
  const androidCompact = () => platform.os === 'android' && props.compact;
  const showStop = () => props.canAbort && !props.hasContent && !!props.onStop;
  const showLoading = () => props.inFlight && !props.optimistic;
  const target = () => {
    if (androidExpanded()) return { width: 32 * nativeControlScale, height: 32 * nativeControlScale };
    if (androidCompact()) return { width: 24 * nativeControlScale, height: 36 * nativeControlScale };
    if (props.filledWhenDisabled) return { width: Math.max(36, geometry().target), height: Math.max(44, geometry().target) };
    return { width: geometry().target, height: geometry().target };
  };
  const disc = () => androidExpanded() || androidCompact() ? 24 * nativeControlScale : props.filledWhenDisabled ? Math.max(26, geometry().disc) : geometry().disc;
  const hitSlop = () => androidExpanded() ? { top: 2, bottom: 2, right: 5 } : androidCompact() ? { top: 4, bottom: 4, right: 5 } : props.filledWhenDisabled ? { left: 3, right: 5 } : geometry().hitSlop;
  const send = () => { if (!props.disabled && !props.inFlight) { chatPressFeedback(); props.onPress(); } };
  const stop = () => { if (props.onStop) { chatPressFeedback(); props.onStop(); } };
  const sendClass = 'size-8 rounded-full items-center justify-center active:bg-accent';
  const buttons = <If when={!androidCompact() || !props.disabled || showLoading() || props.canAbort}>
    <If when={showStop()} else={<Button testID={id('send')} class={showLoading() ? sendClass : `${sendClass} ${props.filledWhenDisabled ? 'disabled:opacity-50' : 'disabled:opacity-40'}`} style={target()} hitSlop={hitSlop()} disabled={props.disabled || props.inFlight} onPress={send} accessibilityLabel={t(showLoading() ? 'chat.chatInput.actions.sendingMessageAria' : 'chat.chatInput.actions.sendMessageAria')}>
      <If when={props.filledWhenDisabled || !props.disabled || showLoading()} else={<View testID={id('send-ghost')}><Icon name="send-plane-2" size={geometry().ghost} /></View>}>
        <View testID={id('send-disc')} class="size-6 rounded-full bg-foreground items-center justify-center" style={{ width: disc(), height: disc() }}>
          <If when={showLoading()} else={<View testID={id('send-arrow')}><Icon name="arrow-up" size={disc() * .56} tone="background" /></View>}>
            <View testID={id('send-loading')} class="animate-spin"><Icon name="loader-4" size={disc() * .5} tone="background" /></View>
          </If>
        </View>
      </If>
    </Button>}>
      <Button testID={id('stop')} class={sendClass} style={target()} hitSlop={hitSlop()} onPress={stop} accessibilityLabel={t('chat.chatInput.actions.stopGeneratingAria')}>
        <View testID={id('stop-disc')} class="size-6 rounded-full bg-foreground items-center justify-center" style={{ width: disc(), height: disc() }}><View testID={id('stop-glyph')} class="bg-background" style={{ width: disc() * .38, height: disc() * .38, borderRadius: disc() * .38 * .2 }} /></View>
      </Button>
    </If>
  </If>;
  // Keep the editor focused on desktop pointer presses while the buttons remain keyboard stops.
  return platform.desktop ? <View focusable={false}>{buttons}</View> : buttons;
}
