import { nativeComponent, platform, signal, View, type InputRef, type JSX } from 'nsh';
import { Input } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { NativeSubmittedComposerText } from './assistants-send-flight';
import { androidChatComposerSurface, nativeComposerSurface } from './composer-surface';
import { t } from './i18n';

const ComposerGlass = nativeComponent<Record<never, never>, { ready: Record<never, never> }>(
  'yuri.assistant.composer.glass', { props: [], events: ['ready'] },
);

export function AssistantComposerField(props: {
  value: string;
  submittedText?: string;
  placeholder: string;
  readonly?: boolean;
  editorRef?: (input: InputRef) => void;
  onChange: (value: string) => void;
  onFocusChange?: (focused: boolean) => void;
  onCompositionChange?: (composing: boolean) => void;
  onSubmit: () => void;
  attachment: (mergedGlass: () => boolean) => JSX.Element;
  holdToTalk?: JSX.Element;
  children?: JSX.Element;
}) {
  const merged = signal(false);
  return <View testID="bot-composer-row" class="min-h-11 flex-row items-center gap-2">
    <If when={platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26}>
      <ComposerGlass class="absolute inset-0" accessible={false} accessibilityElementsHidden
        style={{ pointerEvents: 'none' }} onReady={() => merged.set(true)} />
    </If>
    {props.attachment(merged)}
    <View testID="bot-composer-field" class="min-h-11 flex-1 min-w-0 flex-row items-center pl-3 pr-1"
      style={merged() ? undefined : platform.os === 'android' ? androidChatComposerSurface() : nativeComposerSurface}>
      <View class="flex-1 min-w-0">
        <NativeSubmittedComposerText text={props.submittedText} />
        <Input testID="composer" class="min-h-11 text-foreground android:placeholder:text-foreground/70"
          style={{ ...nativeChatTextStyle('composer'), backgroundColor: 'transparent', borderWidth: 0 }}
          value={props.value} ref={props.editorRef} readonly={props.readonly}
          accessibilityLabel={t('chat.chatInput.placeholder.chatCompact')} placeholder={props.submittedText ? '' : props.placeholder}
          onFocus={() => props.onFocusChange?.(true)} onBlur={() => { props.onCompositionChange?.(false); props.onFocusChange?.(false); }}
          onCompositionChange={event => props.onCompositionChange?.(event.composing)}
          onChange={({ value }) => props.onChange(value)} returnKeyType="send" submitBehavior="submit" onSubmit={props.onSubmit} />
        {props.holdToTalk}
      </View>
      {props.children}
    </View>
  </View>;
}
