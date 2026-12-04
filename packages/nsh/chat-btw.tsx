import { cleanup, Clipboard, computed, effect, keyboardFrame, platform, Scroll, signal, Text, token, untracked, View, windowSize, type ScrollRef } from 'nsh';
import { Button, Input } from 'nsh/base';
import { nativeChatTextStyle, nativeDensity } from './appearance';
import { t } from './i18n';
import { bindRequest } from './runtime';
import { createBtwGenerate, createBtwOwner, nativeBtwQuestion, type BtwScope, type BtwOwner, type BtwTurn } from './chat-btw-model';
import { Icon } from './Icon';
import { NativeComposerSend } from './composer-send';
import { androidChatComposerSurface, nativeComposerSurface, NativeSessionGlass } from './composer-surface';
import { NativeConversationMessageText, NativeMessageText, nativeQuoteBorderColor } from './message-text';
import { nativeTranscriptMarkdownStyles } from './transcript-body-markdown';
import { nativeSessionUserBubbleClass, nativeSessionUserBubbleStyle } from './assistants-send-flight';
import { NativeSpeechAction, type NativeSpeech } from './speech';
import { NativeModelLogo } from './chat-identity';
import { NativeTurnMetrics } from './transcript-tools-turn';
import { NativeAttachmentCard } from './attachment-card';
import { androidNavigationHeaderTopInset } from './navigation-inset';
import { NavPage } from './navigation-page';
import type { NativeMessageImageGallery } from './native-image-preview';
import type { ChatTarget } from './model';
import type { TextViewImage } from 'nsh/base';
import { formatTurnDuration } from '../ui/src/components/chat/message/turnDurationFormat';

export function createNativeBtwOwner(scope: BtwScope, current: () => boolean) {
  const revision = signal(0);
  let serial = 0;
  const owner = createBtwOwner(scope, createBtwGenerate(scope, bindRequest(scope.runtime)), current, () => revision.set(++serial));
  effect(() => { const active = current(); if (!active) untracked(owner.close); });
  cleanup(owner.retire);
  return { owner, state: computed(() => { revision(); return owner.snapshot(); }) };
}

type BtwContext = { speech?: NativeSpeech; model?: { providerID?: string; modelID: string; label: string }; onOpenLink?: (href: string) => void; target?: ChatTarget };
const iconAction = 'h-6 w-6 items-center justify-center rounded-lg active:bg-accent';

export function NativeConversationQuoteChips(props: { quotes: readonly string[]; onRemove: (index: number) => void; disabled?: boolean }) {
  return <If when={props.quotes.length > 0}><View testID="composer-quote-list" class="gap-1 pt-2">
    <Each of={props.quotes} key={quote => quote}>{(quote, index) => <View testID={`composer-quote-chip-${index()}`} class="flex-row items-center gap-1.5 rounded-md bg-muted py-1 pl-2 pr-1">
      <View testID={`composer-quote-bar-${index()}`} class="flex-1 min-w-0 border-l-2 border-border pl-2" style={{ borderLeftColor: nativeQuoteBorderColor() }}>
        <Text class="text-muted-foreground" style={{ ...nativeChatTextStyle('meta'), numberOfLines: 1 }}>{quote().replace(/\s+/g, ' ')}</Text>
      </View>
      <Button testID={`composer-quote-remove-${index()}`} class="size-6 items-center justify-center rounded-full active:bg-accent" hitSlop={4} accessibilityLabel={t('chat.btw.removeQuoteAria')} disabled={props.disabled} onPress={() => props.onRemove(index())}><Icon name="close" size={12} color={token('muted-foreground')} /></Button>
    </View>}</Each>
  </View></If>;
}

/** Independent NavPage pushed above Chat; system back / swipe dismiss closes this presentation. */
export function NativeBtwPage(props: BtwContext & { owner: BtwOwner; state: () => ReturnType<BtwOwner['snapshot']>; active: boolean }) {
  const owner = props.owner;
  const closeTicket = owner.capturePresentation();
  const dismiss = () => { owner.closePresentation(closeTicket); };
  cleanup(dismiss);
  return <NavPage testID="chat-btw-page" title={t('chat.btw.title')} headerBackTitle="" hidesBottomBarWhenPushed overlayContent class="flex-1 bg-background" onDismiss={dismiss}>
    <NativeBtwContent owner={owner} state={props.state} active={props.active} model={props.model} speech={props.speech} onOpenLink={props.onOpenLink} target={props.target} />
  </NavPage>;
}

function NativeBtwContent(props: BtwContext & { owner: BtwOwner; state: () => ReturnType<BtwOwner['snapshot']>; active: boolean }) {
  const owner = props.owner;
  const state = props.state;
  const glassReady = signal(false);
  const pending = () => state().turns.some(turn => turn.status === 'pending');
  const latest = () => state().turns.at(-1);
  const press = (name: 'cancel' | 'retry' | 'submit') => {
    state();
    const action = owner.capture();
    return () => { if (props.active) owner[name](action); };
  };
  const edit = () => {
    state();
    const action = owner.capture();
    return (event: { value: string }) => { if (props.active) owner.edit(event.value, action); };
  };
  const removeQuote = () => {
    state();
    const action = owner.capture();
    return (index: number) => { if (props.active) owner.removeQuote(index, action); };
  };
  const turns = computed(() => state().turns);
  let scroll: ScrollRef | undefined, following = true;
  return <View class="flex-1">
    <Scroll testID="chat-btw-history" class="flex-1" contentClass="px-4" contentStyle={{ paddingTop: androidNavigationHeaderTopInset() + 12, paddingBottom: 12 }} keyboardShouldPersistTaps="handled" ref={value => { scroll = value; }}
      onScroll={event => { following = event.contentSize.height - event.size.height - event.offset.y < 48; }}>
      <View class="gap-5" onLayout={() => { if (following) scroll?.scrollToEnd({ animated: false }); }}>
        <If when={!turns().length}><Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('chat.btw.description')}</Text></If>
        <Each of={turns()} key={turn => turn.id}>{turn => <NativeBtwTurn turn={turn()} id={`btw:${owner.diagnosticID}:${turn().id}`} active={props.active}
          speech={props.speech} onOpenLink={props.onOpenLink} target={props.target} retry={turn().id === latest()?.id && !pending() ? press('retry') : undefined} />}</Each>
      </View>
    </Scroll>
    <View class="px-3 pt-2" style={{
      ...nativeDensity().chat.composerOuter,
      paddingBottom: keyboardFrame().height > 0
        ? 'calc(env(keyboard-inset-height) + 12px)'
        : 'calc(env(safe-area-inset-bottom) + 16px)',
    }}>
      <View>
        <If when={platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26}>
          <NativeSessionGlass class="absolute inset-0" onReady={() => glassReady.set(true)} />
        </If>
        <View class="px-3 pt-1 pb-1" style={{ ...(platform.os === 'android' ? androidChatComposerSurface() : glassReady() ? {} : nativeComposerSurface), ...nativeDensity().chat.composerSurface }}>
          <NativeConversationQuoteChips quotes={state().quotes} disabled={!props.active} onRemove={removeQuote()} />
          <Input testID="chat-btw-input" multiline autoFocus={props.active} readonly={!props.active} value={state().draft} placeholder={t('chat.btw.placeholder')} onChange={edit()} class="text-foreground android:placeholder:text-foreground/70 min-h-[52px] max-h-36 py-[10px]" style={{ ...nativeChatTextStyle('composer'), ...nativeDensity().chat.input, backgroundColor: 'transparent', borderWidth: 0 }} />
          <View class="min-h-10 flex-row items-center gap-2" style={nativeDensity().chat.actions}>
            <View class="flex-1 min-w-0"><If when={props.model}>{model => <View class="flex-row items-center gap-1.5">
              <NativeModelLogo providerID={model().providerID} modelID={model().modelID} size={16} />
              <Text class="text-foreground" style={{ ...nativeChatTextStyle('meta'), numberOfLines: 1, flexShrink: 1 }}>{model().label}</Text>
            </View>}</If></View>
            <NativeComposerSend testIDPrefix="chat-btw-" canAbort={props.active && pending()} hasContent={false} disabled={!props.active || pending() || !state().draft.trim()} inFlight={false} onStop={press('cancel')} onPress={press('submit')} />
          </View>
        </View>
      </View>
    </View>
  </View>;
}

function NativeBtwTurn(props: Omit<BtwContext, 'model'> & { turn: BtwTurn; id: string; active: boolean; retry?: () => void }) {
  const copied = signal(false);
  const color = () => token('muted-foreground');
  const turn = () => props.turn;
  const duration = () => { const value = turn().durationMs; return value === undefined ? undefined : formatTurnDuration(value) ?? undefined; };
  const current = () => props.active;
  const questionImages: NativeMessageImageGallery = new Set(), answerImages: NativeMessageImageGallery = new Set();
  const renderImage = (image: TextViewImage, gallery: NativeMessageImageGallery) => <NativeAttachmentCard file={{ type: 'file', url: image.src, filename: image.alt, mime: 'image/*' }} target={props.target!} current={current} messageGallery={gallery} />;
  effect(() => { turn().answer; copied.set(false); });
  async function copy() {
    const value = turn().answer;
    if (!current()) return;
    try { await Clipboard.writeText(value); if (current() && value === turn().answer) copied.set(true); }
    catch { /* The original message remains available for native selection. */ }
  }
  return <View class="gap-2">
    <View class="flex-row justify-end"><View class={nativeSessionUserBubbleClass} style={{ ...nativeSessionUserBubbleStyle(), width: 'max-content', maxWidth: Math.max(0, windowSize().width - 48) * .85 }}>
      <NativeConversationMessageText markdown={nativeBtwQuestion(turn())} selectable links="open" class="text-foreground" style={nativeChatTextStyle('user')} styles={nativeTranscriptMarkdownStyles('user')} codeBlockActions={[{ id: 'copy' }]} current={current} renderImage={props.target ? image => renderImage(image, questionImages) : undefined} />
    </View></View>
    <If when={turn().status === 'pending'}><View class="flex-row items-center gap-1.5"><View class="animate-spin"><Icon name="loader-4" size={14} color={color()} /></View><Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('chat.btw.pending')}</Text></View></If>
    <If when={turn().status === 'failed'}><Text role="alert" class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('chat.btw.failed')}</Text></If>
    <If when={turn().status === 'cancelled'}><Text class="text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('chat.btw.cancelled')}</Text></If>
    <If when={!!turn().answer}><NativeMessageText markdown={turn().answer} selectable current={current} renderImage={props.target ? image => renderImage(image, answerImages) : undefined} links={props.onOpenLink ? 'report' : 'open'} onLinkPress={event => props.onOpenLink?.(event.url)}
      speech={props.speech} speechMessageID={props.id} class="text-foreground" style={nativeChatTextStyle('markdown')} styles={nativeTranscriptMarkdownStyles('assistant')} codeBlockActions={[{ id: 'copy' }]} /></If>
    <If when={turn().status !== 'pending' && (!!turn().answer || !!props.retry)}><View class="flex-row items-center gap-2">
      <If when={!!turn().answer}><Button class={iconAction} hitSlop={10} disabled={!props.active} accessibilityLabel={copied() ? t('chat.messageBody.shellCommand.copied') : t('chat.messageBody.actions.copyMessage')} onPress={() => { void copy(); }}><Icon name={copied() ? 'check' : 'file-copy'} size={16} color={color()} /></Button>
        <If when={!!props.speech}><NativeSpeechAction speech={props.speech!} messageID={props.id} text={turn().answer} color={color()} current={current} /></If>
      </If>
      <If when={!!props.retry}><Button class={iconAction} hitSlop={10} disabled={!props.active} accessibilityLabel={t('contextPanel.preview.actions.retry')} onPress={props.retry}><Icon name="refresh" size={16} color={color()} /></Button></If>
      <NativeTurnMetrics duration={duration()} />
    </View></If>
  </View>;
}
