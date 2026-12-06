import { lifecycle, platform, reduceMotion, View } from 'nsh';
import { Button } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { nativeDensity } from './appearance';
import { chatPressFeedback } from './chat-haptics';
import { nativeControlScale } from './native-density';
import { NativeVoiceActivityIcon } from './voice-activity-icon';

export function NativeComposerSend(props: { disabled: boolean; inFlight: boolean; optimistic?: boolean; active?: boolean; onPress: () => void; canAbort?: boolean; hasContent?: boolean; onStop?: () => void; testIDPrefix?: string; filledWhenDisabled?: boolean; compact?: boolean; dictation?: { enabled: () => boolean; recording: () => boolean; onPress: () => void } }) {
  const id = (name: string) => `${props.testIDPrefix ?? ''}${name}`;
  const geometry = () => nativeDensity().chat.send;
  const androidExpanded = () => platform.os === 'android' && props.filledWhenDisabled;
  const androidCompact = () => platform.os === 'android' && props.compact;
  const showStop = () => props.canAbort && !props.hasContent && !!props.onStop;
  const showLoading = () => props.inFlight && !props.optimistic;
  const showDictation = () => props.dictation?.enabled() && (props.dictation.recording() || (!props.hasContent && !showStop() && !props.inFlight));
  const filledWhenDisabled = () => props.filledWhenDisabled || !!props.dictation;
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
  const buttons = <If when={props.dictation ? props.hasContent || showStop() || showLoading() : !androidCompact() || !props.disabled || showLoading() || props.canAbort}
    else={props.dictation ? <View style={target()} /> : undefined}>
    <If when={showStop()} else={<Button testID={id('send')} class={showLoading() ? sendClass : `${sendClass} ${filledWhenDisabled() ? 'disabled:opacity-50' : 'disabled:opacity-40'}`} style={target()} hitSlop={hitSlop()} disabled={props.disabled || props.inFlight} onPress={send} accessibilityLabel={t(showLoading() ? 'chat.chatInput.actions.sendingMessageAria' : 'chat.chatInput.actions.sendMessageAria')}>
      <If when={filledWhenDisabled() || !props.disabled || showLoading()} else={<View testID={id('send-ghost')}><Icon name="send-plane-2" size={geometry().ghost} /></View>}>
        <View testID={id('send-disc')} class="size-6 rounded-full bg-foreground items-center justify-center" style={{ width: disc(), height: disc() }}>
          <If when={showLoading()} else={<View testID={id('send-arrow')}><Icon name="arrow-up" size={disc() * .56} tone="background" /></View>}>
            <View testID={id('send-loading')} class={props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}><Icon name="loader-4" size={disc() * .5} tone="background" /></View>
          </If>
        </View>
      </If>
    </Button>}>
      <Button testID={id('stop')} class={sendClass} style={target()} hitSlop={hitSlop()} onPress={stop} accessibilityLabel={t('chat.chatInput.actions.stopGeneratingAria')}>
        <View testID={id('stop-disc')} class="size-6 rounded-full bg-foreground items-center justify-center" style={{ width: disc(), height: disc() }}><View testID={id('stop-glyph')} class="bg-background" style={{ width: disc() * .38, height: disc() * .38, borderRadius: disc() * .38 * .2 }} /></View>
      </Button>
    </If>
  </If>;
  const controls = props.dictation ? <If when={showDictation()} else={buttons}>
    <Button testID={id(props.compact ? 'dictation' : 'composer-dictation')} class={sendClass} style={target()} hitSlop={hitSlop()}
      accessibilityLabel={t(props.dictation.recording() ? 'settings.voice.volcengine.finishRecording' : 'chat.dictation.start')} onPress={props.dictation.onPress}>
      <NativeVoiceActivityIcon kind="mic" active={props.dictation.recording()} visible={props.active !== false} size={18} />
    </Button>
  </If> : buttons;
  // Keep the editor focused on desktop pointer presses while the buttons remain keyboard stops.
  return platform.desktop ? <View focusable={false}>{controls}</View> : controls;
}
