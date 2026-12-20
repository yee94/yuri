import { cleanup, computed, effect, keymap, platform, signal, Text, untracked, View, type JSX, type ViewRef } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { Button, Input, type InputProps } from 'nsh/base';
import { nativeChatTextStyle, nativeDensity } from './appearance';
import { chatPressFeedback } from './chat-haptics';
import { NativeComposerAttachmentMenu } from './composer-attachment-menu';
import type { createNativeReferenceKeyboard } from './composer-reference-keyboard-native';
import type { NativeComposerDictation } from './composer-send';
import { androidChatComposerSurface, nativeComposerSurface, NativeSessionGlass } from './composer-surface';
import { AndroidComposerGlass } from './android-composer-glass';
import { DesktopChromeSlot } from './desktop-chrome-slot';
import { desktopColorWithAlpha, mobileComposerFrostBorderStyle } from './desktop-theme';
import { Icon } from './Icon';
import { t } from './i18n';
import { chipColors, NativeComposerInlineChips } from './native-composer-inline-chips';
import { compactComposerParts } from './composer-inline-chips';
import { NativeAgentAvatar } from './agent-avatar';
import { nativeQuoteBorderColor } from './message-text';
import { NativeComposerSpellcheck } from './native-composer-spellcheck';
import { NativeInputMetadata } from './native-input-metadata';
import { NativeVoiceActivityIcon } from './voice-activity-icon';
import type { Attachment } from './model';
import type { NativeReference } from './composer-references';

const mobileShellAccent = () => (colorScheme() === 'dark' ? '#F59E0B' : '#D97706');
const mobileShellIconColor = () => (colorScheme() === 'dark' ? '#18181B' : '#FFFFFF');
const mobileShellBorder = () => (colorScheme() === 'dark' ? 'rgba(245, 158, 11, 0.56)' : 'rgba(217, 119, 6, 0.48)');
const mobileShellGlow = () => (
  platform.os === 'android'
    ? {}
    : {
        boxShadow: colorScheme() === 'dark'
          ? '0 0 10px rgba(245, 158, 11, 0.58), 0 0 3px rgba(251, 191, 36, 0.72)'
          : '0 0 8px rgba(217, 119, 6, 0.44), 0 0 2px rgba(217, 119, 6, 0.56)',
      }
);

export function CompactComposerPreview(props: { text: string; references: readonly NativeReference[]; attachments: readonly Attachment[]; quotes: readonly string[] }) {
  const parts = computed(() => compactComposerParts(props.text, props.references, props.attachments, props.quotes, chipColors()));
  return <View class="flex-row items-center gap-1 overflow-hidden" style={{ pointerEvents: 'none' }}>
    <Each of={parts()}>{part => <View class="flex-row items-center min-w-0 gap-1" style={{
      flexShrink: part().overflow ? 0 : 1,
      ...(part().icon ? { minWidth: 16 } : {}),
      ...(part().quote ? { borderLeftWidth: 2, borderLeftColor: nativeQuoteBorderColor(), paddingLeft: 5, paddingRight: 4, paddingVertical: 2, backgroundColor: token('muted') } : {}),
    }}>
      <If when={!!part().icon}>
        <If when={part().icon === 'ai-agent'} else={<Icon name={part().icon!} size={13} color={part().color} />}>
          <NativeAgentAvatar name={part().label} size={13} radius={2.5} fallback={<Icon name="ai-agent" size={13} color={part().color} />} />
        </If>
      </If>
      <Text style={{ numberOfLines: 1, fontSize: 14, flexShrink: 1, color: part().color ?? token(part().quote ? 'muted-foreground' : 'foreground') }}>{part().label}</Text>
    </View>}</Each>
  </View>;
}

/** Keep the editor and hold-to-talk responder reachable through the hint text. */
export function MobilePromptHint(props: { compact?: boolean; text: string; onAccept?: () => void }) {
  const id = props.compact ? 'compact' : 'composer';
  return <View style={{ position: 'absolute', top: props.compact ? 0 : 10, bottom: props.compact ? 0 : undefined, left: 0, right: 0, flexDirection: 'row', alignItems: 'center', gap: 6, pointerEvents: 'box-none' }}>
    <View style={{ minWidth: 0, flexShrink: 1, pointerEvents: 'none' }}>
      <Text testID={`${id}-suggestion-text`} class="text-muted-foreground" style={{ ...(props.compact ? { fontSize: 14 } : nativeChatTextStyle('composer')), numberOfLines: 1 }}>{props.text}</Text>
    </View>
    <Button testID={`${id}-accept-suggestion`} accessibilityLabel={props.text} onPress={props.onAccept}
      class="shrink-0 items-center justify-center border-border/70 bg-muted/40"
      style={{ width: 26, height: 21, borderRadius: 5, borderWidth: 0.5, borderBottomWidth: 1, opacity: 0.55 }}
      activeStyle={{ opacity: 0.85, transform: [{ scale: 0.96 }] }}>
      <Icon name="check" size={13} strokeWidth={1.75} color={token('muted-foreground')} />
    </Button>
  </View>;
}

/** Shared editor and expanded toolbar. The page owns its draft, voice and send operations. */
export function NativeSessionComposer(props: {
  inputID: string; attachID: string; active: boolean; chromeActive?: boolean; decorate: boolean; resized?: boolean; value: string; sharedGlass?: boolean;
  submittedPreview?: JSX.Element; showingSubmittedPreview?: boolean; decorationText: string;
  references: readonly NativeReference[]; attachments?: readonly Attachment[]; label: string; placeholder: string; readonly: boolean;
  suggestion?: string; onAcceptSuggestion?: () => void;
  keyboard: ReturnType<typeof createNativeReferenceKeyboard>;
  surfaceRef: (node: ViewRef | null) => void; actionsRef?: (node: ViewRef | null) => void;
  editorRef?: Extract<InputProps['ref'], (node: never) => void>;
  onFocus?: () => void; onBlur?: () => void; onChange: NonNullable<InputProps['onChange']>;
  onKeyPress?: InputProps['onKeyPress'];
  onAttach: (kind: 'images' | 'files') => void; attachDisabled: boolean;
  dictation?: NativeComposerDictation; dictationID?: string; hasContent: boolean; secondaryDictation?: boolean;
  /** Wide iPad layout places a solid-fill dictation button at the bottom-left corner. */
  wideDictation?: boolean;
  /** Wide-layout dictation streaming into this editor; tints the rim like the desktop composer. */
  dictating?: boolean;
  shellMode?: boolean; onExitShellMode?: () => void; shellExitTestID?: string;
  accessories?: JSX.Element; hasResizeHandle?: boolean; resizeHandle?: JSX.Element; voiceTouch?: JSX.Element; modeControl?: JSX.Element; leadingActions?: JSX.Element; children?: JSX.Element;
}) {
  const glassReady = signal(false);
  let editorHeight: number | undefined;
  const glassID = `${props.inputID}-glass`, editorID = `${props.inputID}-editor`;
  const resizedClass = () => props.resized ? 'flex-1 min-h-0' : undefined;
  const surfaceStyle = () => {
    const spacing = nativeDensity().chat.composerSurface;
    return {
      ...(platform.os === 'android' ? androidChatComposerSurface(!props.resized) : glassReady() ? {} : nativeComposerSurface),
      ...spacing,
      paddingTop: spacing.paddingTop + (props.hasResizeHandle ? 4 : 0),
      ...(!props.shellMode ? mobileComposerFrostBorderStyle(Number(nativeComposerSurface.borderRadius ?? 24)) : {}),
      ...(props.dictating && !props.shellMode ? { borderRadius: Number(nativeComposerSurface.borderRadius ?? 24), borderWidth: 1, borderColor: desktopColorWithAlpha(String(token('voice-active-fill')), 0.55) } : {}),
      ...(props.shellMode ? { borderRadius: nativeComposerSurface.borderRadius, borderWidth: 1, borderColor: mobileShellBorder() } : {}),
    };
  };
  const exitShell = () => {
    chatPressFeedback();
    props.onExitShellMode?.();
  };
  // Escape always exits Shell Mode while this composer is active (hardware keyboards / iPad).
  effect(() => {
    if (typeof keymap?.bind !== 'function') return;
    if (!props.shellMode || !props.active || props.keyboard.composing()) return;
    cleanup(
      keymap.bind(
        'escape',
        () => {
          untracked(() => props.onExitShellMode?.());
        },
        { when: 'always', overFocused: true },
      ),
    );
  });
  const dictationDiscSize = () => Math.max(26, nativeDensity().chat.send.disc);
  const renderDictationButton = () => (
    <Button
      testID={props.dictationID ?? 'composer-dictation'}
      class="w-9 h-11 android:w-6 android:h-9 shrink-0 rounded-full items-center justify-center active:bg-accent disabled:opacity-40"
      hitSlop={props.wideDictation ? { top: 4, bottom: 4, left: 6, right: 4 } : platform.os === 'android' ? { top: 4, bottom: 4, left: 4, right: 4 } : { left: 2, right: 2 }}
      disabled={props.dictation?.disabled?.() === true}
      accessibilityLabel={t(props.dictation?.recording() ? 'settings.voice.volcengine.finishRecording' : 'chat.dictation.start')}
      onPress={() => { if (props.dictation && props.dictation.disabled?.() !== true) props.dictation.onPress(); }}
    >
      <If when={props.wideDictation && props.dictation?.recording() !== true} else={<NativeVoiceActivityIcon kind="mic" active={props.dictation?.recording() === true} visible={props.active} size={18} />}>
        <View
          testID={`${props.dictationID ?? 'composer-dictation'}-disc`}
          class="size-6 rounded-full bg-foreground items-center justify-center"
          style={{ width: dictationDiscSize(), height: dictationDiscSize() }}
        >
          <Icon name="mic" size={dictationDiscSize() * .58} tone="background" />
        </View>
      </If>
    </Button>
  );
  return <View class={resizedClass()} style={{ position: 'relative' }}>
    <If when={platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26}>
      <NativeSessionGlass class="absolute inset-0" onReady={() => glassReady.set(true)} />
    </If>
    <View testID={glassID} ref={props.surfaceRef} class={props.resized ? 'flex-1 min-h-0 px-3 pt-1 pb-1' : 'px-3 pt-1 pb-1'} style={{ ...surfaceStyle(), position: 'relative', overflow: 'hidden' }}>
      <AndroidComposerGlass visible={props.active && !props.sharedGlass && !props.resized} />
      <DesktopChromeSlot
        slot="composer.backdrop"
        active={() => props.chromeActive ?? props.active}
        lazy
        compact
        containerStyle={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, overflow: 'hidden', pointerEvents: 'none', zIndex: 0 }}
      />
      {props.resizeHandle}
      {props.accessories}
      <NativeInputMetadata ownerID={glassID} inputID={props.inputID} label={props.label} active={props.active} />
      <NativeComposerSpellcheck ownerID={glassID} inputID={props.inputID} />
      <View testID={editorID} class={resizedClass()} style={{ minHeight: props.showingSubmittedPreview ? editorHeight : undefined }}
        onLayout={({ bounds }) => { if (bounds.size.height > 0) editorHeight = bounds.size.height; }}>
        {props.submittedPreview}
        <NativeComposerInlineChips ownerID={editorID} inputID={props.inputID} textLength={props.value.length} text={props.decorationText} attachments={props.shellMode ? undefined : props.attachments} references={props.shellMode ? [] : props.references} active={props.decorate && !props.shellMode} />
        <Input testID={props.inputID} accessibilityLabel={props.label} placeholder={props.showingSubmittedPreview || props.suggestion ? '' : props.placeholder}
          class={`text-foreground android:placeholder:text-foreground/70 ${props.resized ? 'flex-1 min-h-0 py-[10px]' : 'min-h-[52px] max-h-36 py-[10px]'}`}
          style={{ ...nativeChatTextStyle('composer'), ...(props.resized ? {} : nativeDensity().chat.input), ...(props.shellMode ? { fontFamily: 'monospace' } : {}), backgroundColor: 'transparent', borderWidth: 0 }}
          multiline readonly={props.readonly} value={props.value} ref={node => { props.editorRef?.(node); props.keyboard.ref(node); }}
          selectedRange={props.keyboard.selectedRange()} submitBehavior={props.keyboard.submitBehavior()} onSubmit={props.keyboard.onSubmit}
          onFocus={() => { props.onFocus?.(); props.keyboard.onFocus(); }} onBlur={() => { props.onBlur?.(); props.keyboard.onBlur(); }}
          onKeyPress={e => {
            if (props.shellMode && e.key === 'Escape') {
              props.onExitShellMode?.();
              return;
            }
            if (props.shellMode && props.value.length === 0 && e.key === 'Backspace') {
              props.onExitShellMode?.();
              return;
            }
            props.onKeyPress?.(e);
          }}
          onSelectionChange={props.keyboard.onSelectionChange} onCompositionChange={props.keyboard.onCompositionChange} onChange={props.onChange} />
        {props.voiceTouch}
        <If when={!!props.suggestion && !props.value && !props.readonly && !props.showingSubmittedPreview}>
          <MobilePromptHint text={props.suggestion!} onAccept={props.onAcceptSuggestion} />
        </If>
      </View>
      <View ref={props.actionsRef} class="min-h-10 flex-row items-center gap-1" style={{ ...nativeDensity().chat.actions, marginHorizontal: nativeDensity().chat.composerActionMargin }}>
        <If when={props.wideDictation && (props.secondaryDictation ?? props.hasContent) && props.dictation?.enabled()}>
          {renderDictationButton()}
        </If>
        <NativeComposerAttachmentMenu testID={props.attachID} expanded disabled={props.attachDisabled} onSelect={props.onAttach} />
        <If when={props.shellMode === true}>
          <Button
            testID={props.shellExitTestID ?? 'composer-normal-mode'}
            class="h-7 w-7 min-h-0 min-w-0 items-center justify-center rounded-lg active:opacity-80"
            style={{ backgroundColor: mobileShellAccent(), ...mobileShellGlow() }}
            hitSlop={8}
            accessibilityLabel={t('settings.common.actions.cancel')}
            onPress={exitShell}
          >
            <Icon name="terminal-box" size={14} strokeWidth={2.1} color={mobileShellIconColor()} />
          </Button>
        </If>
        {props.modeControl}
        <If when={!props.wideDictation && (props.secondaryDictation ?? props.hasContent) && props.dictation?.enabled()}>
          {renderDictationButton()}
        </If>
        {props.leadingActions}
        <View class="flex-1" />
        {props.children}
      </View>
    </View>
    <DesktopChromeSlot
      slot="composer.frame"
      active={() => (props.chromeActive ?? props.active) && !props.resized && !props.shellMode}
      lazy
      compact
      containerStyle={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 2,
        opacity: props.resized || props.shellMode ? 0 : 1,
        // Mobile composer decorations are visual only. Interactive plugin layers
        // must not sit above the editor or its hold-to-talk responder.
        pointerEvents: platform.os === 'ios' || platform.os === 'android'
          ? 'none'
          : props.resized || props.shellMode ? 'none' : 'box-none',
      }}
    />
  </View>;
}
