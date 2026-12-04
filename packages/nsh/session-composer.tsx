import { platform, signal, View, type JSX, type ViewRef } from 'nsh';
import { Button, Input, type InputProps } from 'nsh/base';
import { nativeChatTextStyle, nativeDensity } from './appearance';
import { NativeComposerAttachmentMenu } from './composer-attachment-menu';
import type { createNativeReferenceKeyboard } from './composer-reference-keyboard-native';
import { androidChatComposerSurface, composerResizeHandleHeight, nativeComposerSurface, NativeSessionGlass } from './composer-surface';
import { t } from './i18n';
import { NativeComposerInlineChips } from './native-composer-inline-chips';
import { NativeComposerSpellcheck } from './native-composer-spellcheck';
import { NativeInputMetadata } from './native-input-metadata';
import { NativeVoiceActivityIcon } from './voice-activity-icon';
import type { Attachment } from './model';
import type { NativeReference } from './composer-references';

/** Shared editor and expanded toolbar. The page owns its draft, voice and send operations. */
export function NativeSessionComposer(props: {
  inputID: string;
  attachID: string;
  dictationID: string;
  active: boolean;
  decorate: boolean;
  resized?: boolean;
  value: string;
  submittedPreview?: JSX.Element;
  showingSubmittedPreview?: boolean;
  decorationText: string;
  references: readonly NativeReference[];
  attachments?: readonly Attachment[];
  label: string;
  placeholder: string;
  readonly: boolean;
  keyboard: ReturnType<typeof createNativeReferenceKeyboard>;
  surfaceRef: (node: ViewRef | null) => void;
  actionsRef?: (node: ViewRef | null) => void;
  editorRef?: Extract<InputProps['ref'], (node: never) => void>;
  onFocus?: () => void;
  onBlur?: () => void;
  onChange: NonNullable<InputProps['onChange']>;
  onAttach: (kind: 'images' | 'files') => void;
  attachDisabled: boolean;
  voiceVisible: boolean;
  voiceDisabled?: boolean;
  recording: boolean;
  onDictation: () => void;
  accessories?: JSX.Element;
  resizeHandle?: JSX.Element;
  voiceTouch?: JSX.Element;
  modeControl?: JSX.Element;
  children?: JSX.Element;
}) {
  const glassReady = signal(false);
  let editorHeight: number | undefined;
  const glassID = `${props.inputID}-glass`, editorID = `${props.inputID}-editor`;
  const resizedClass = () => props.resized ? 'flex-1 min-h-0' : undefined;
  const surfaceStyle = () => {
    const spacing = nativeDensity().chat.composerSurface;
    return {
      ...(platform.os === 'android' ? androidChatComposerSurface() : glassReady() ? {} : nativeComposerSurface),
      ...spacing,
      paddingTop: props.resizeHandle ? Math.max(spacing.paddingTop, composerResizeHandleHeight()) : spacing.paddingTop,
    };
  };
  return <View class={resizedClass()}>
    <If when={platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26}>
      <NativeSessionGlass class="absolute inset-0" onReady={() => glassReady.set(true)} />
    </If>
    <View testID={glassID} ref={props.surfaceRef}
      class={props.resized ? 'flex-1 min-h-0 px-3 pt-1 pb-1' : 'px-3 pt-1 pb-1'}
      style={surfaceStyle()}>
      {props.resizeHandle}
      {props.accessories}
      <NativeInputMetadata ownerID={glassID} inputID={props.inputID} label={props.label} active={props.active} />
      <NativeComposerSpellcheck ownerID={glassID} inputID={props.inputID} />
      <View testID={editorID} class={resizedClass()} style={{ minHeight: props.showingSubmittedPreview ? editorHeight : undefined }}
        onLayout={({ bounds }) => { if (bounds.size.height > 0) editorHeight = bounds.size.height; }}>
        {props.submittedPreview}
        <NativeComposerInlineChips ownerID={editorID} inputID={props.inputID} textLength={props.value.length} text={props.decorationText} attachments={props.attachments} references={props.references} active={props.decorate} />
        <Input testID={props.inputID} accessibilityLabel={props.label} placeholder={props.showingSubmittedPreview ? '' : props.placeholder}
          class={`text-foreground android:placeholder:text-foreground/70 ${props.resized ? 'flex-1 min-h-0 py-[10px]' : 'min-h-[52px] max-h-36 py-[10px]'}`}
          style={{ ...nativeChatTextStyle('composer'), ...(props.resized ? {} : nativeDensity().chat.input), backgroundColor: 'transparent', borderWidth: 0 }}
          multiline readonly={props.readonly} value={props.value} ref={node => { props.editorRef?.(node); props.keyboard.ref(node); }}
          selectedRange={props.keyboard.selectedRange()} submitBehavior={props.keyboard.submitBehavior()} onSubmit={props.keyboard.onSubmit}
          onFocus={() => { props.onFocus?.(); props.keyboard.onFocus(); }} onBlur={() => { props.onBlur?.(); props.keyboard.onBlur(); }}
          onSelectionChange={props.keyboard.onSelectionChange} onCompositionChange={props.keyboard.onCompositionChange} onChange={props.onChange} />
        {props.voiceTouch}
      </View>
      <View ref={props.actionsRef} class="min-h-10 flex-row items-center" style={{ ...nativeDensity().chat.actions, marginHorizontal: nativeDensity().chat.composerActionMargin }}>
        {/* Adjacent targets keep attachment and dictation hit areas separate. */}
        <View class="flex-row items-center android:gap-2">
          <NativeComposerAttachmentMenu testID={props.attachID} expanded disabled={props.attachDisabled} onSelect={props.onAttach} />
          <If when={props.voiceVisible}><Button testID={props.dictationID} class="w-9 h-11 android:w-6 android:h-9 shrink-0 rounded-full items-center justify-center active:bg-accent disabled:opacity-40"
            hitSlop={{ right: 4 }} disabled={props.voiceDisabled} accessibilityLabel={t(props.recording ? 'settings.voice.volcengine.finishRecording' : 'chat.dictation.start')} onPress={props.onDictation}>
            <NativeVoiceActivityIcon kind="mic" active={props.recording} size={platform.os === 'android' ? 18 : 20} />
          </Button></If>
        </View>
        {props.modeControl}
        <View class="flex-1" />
        {props.children}
      </View>
    </View>
  </View>;
}
