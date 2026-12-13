import { computed, fontScale, nativeComponent, platform, signal, Text, View, type InputRef, type JSX } from 'nsh';
import { Input } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { NativeSubmittedComposerText } from './assistants-send-flight';
import { androidChatComposerSurface, nativeComposerSurface } from './composer-surface';
import { AndroidComposerGlass } from './android-composer-glass';
import { t } from './i18n';

const ComposerGlass = nativeComponent<Record<never, never>, { ready: Record<never, never> }>('yuri.assistant.composer.glass', { props: [], events: ['ready'] });
const composerMaxLines = 5, composerPadding = 10;

export function AssistantComposerField(props: {
  value: string; submittedText?: string; placeholder: string; readonly?: boolean; glassVisible?: boolean;
  editorRef?: (input: InputRef) => void; onChange: (value: string) => void;
  onFocusChange?: (focused: boolean) => void; onCompositionChange?: (composing: boolean) => void;
  attachment: (mergedGlass: () => boolean) => JSX.Element; holdToTalk?: JSX.Element; children?: JSX.Element;
}) {
  const merged = signal(false), measuredLineHeight = signal(0);
  const textStyle = computed(() => ({ ...nativeChatTextStyle('composer'), lineHeight: undefined }));
  const maximumHeight = () => (measuredLineHeight() || textStyle().fontSize * fontScale() * 1.2) * composerMaxLines + 2 * composerPadding;
  let editorHeight: number | undefined;
  return <View testID="bot-composer-row" class="min-h-11 flex-row items-center gap-2">
    <If when={platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26}><ComposerGlass class="absolute inset-0" accessible={false} accessibilityElementsHidden style={{ pointerEvents: 'none' }} onReady={() => merged.set(true)} /></If>
    {props.attachment(merged)}
    <View testID="bot-composer-field" class="min-h-11 flex-1 min-w-0 flex-row items-center pl-3 pr-1" style={merged() ? undefined : platform.os === 'android' ? androidChatComposerSurface(true) : nativeComposerSurface}>
      <AndroidComposerGlass visible={props.glassVisible !== false} />
      <View class="flex-1 min-w-0" style={{ minHeight: props.submittedText ? editorHeight : undefined }} onLayout={({ bounds }) => { if (bounds.size.height > 0) editorHeight = bounds.size.height; }}>
        {/* The native editors use the font's natural line height. Measure it independently of the draft. */}
        <Text class="absolute left-0 top-0" style={{ ...textStyle(), opacity: 0, pointerEvents: 'none' }} accessible={false} accessibilityElementsHidden onLayout={({ bounds }) => { if (bounds.size.height > 0) measuredLineHeight.set(bounds.size.height); }}>M</Text>
        <NativeSubmittedComposerText text={props.submittedText} textStyle={textStyle()} multiline />
        <Input testID="composer" class="min-h-11 text-foreground android:placeholder:text-foreground/70" style={{ ...textStyle(), maxHeight: maximumHeight(), paddingVertical: composerPadding, backgroundColor: 'transparent', borderWidth: 0 }}
          multiline value={props.value} ref={props.editorRef} readonly={props.readonly} accessibilityLabel={t('chat.chatInput.placeholder.chatCompact')} placeholder={props.submittedText ? '' : props.placeholder}
          onFocus={() => props.onFocusChange?.(true)} onBlur={() => { props.onCompositionChange?.(false); props.onFocusChange?.(false); }}
          onCompositionChange={e => props.onCompositionChange?.(e.composing)} onChange={({ value }) => props.onChange(value)} />
        {props.holdToTalk}
      </View>
      {props.children}
    </View>
  </View>;
}
