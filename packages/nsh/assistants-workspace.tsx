import { colorScheme, computed, Image, lifecycle, locale, platform, reduceMotion, safeArea, signal, Text, token, View, windowSize, type JSX } from 'nsh';
import pattern from './assets/assistant-wallpaper/telegram-pattern.png';
import { nativeAgentPaletteTokens, nativeChatTextStyle } from './appearance';
import { assistantPanelColor } from './assistants-presentation';
import { AssistantAvatar, StaticAssistantAvatar } from './assistants-avatar-live';
import { language, t } from './i18n';
import { text, type Row } from './model';
import { createNativeContactDateFormatter } from './transcript-time-core';
import { ChatHeaderBack } from './chat-header';
import { androidChatHeaderLayout, chatHeaderLayout } from './chat-header-layout';

const assistantAvatarSize = 56, assistantIdentityGap = 8;
export const assistantTranscriptTopInset = (safeTop: number) => Math.max(10, safeTop) + 112;
/** Offset below the safe area that centers the 44pt UIKit back button on the avatar. */
export const assistantNativeBackTopInset = assistantIdentityGap + (assistantAvatarSize - 44) / 2;
export const assistantPanelStyle = () => ({ backgroundColor: assistantPanelColor(String(token('background')), colorScheme() === 'dark') });
export const assistantPanelShadow = () => platform.os === 'android' || colorScheme() === 'dark' ? 'none' : `0 4px 12px ${String(token('foreground')).slice(0, 7)}1f`;

/** Viewport-only tiles: no scroll listener, network request or animation clock. */
export function AssistantWallpaper() {
  const size = signal(windowSize());
  const isDesktop = platform?.desktop === true;
  const tiles = computed(() => {
    const w = Math.max(1, size().width), h = Math.max(1, size().height);
    const cols = isDesktop ? Math.max(1, Math.ceil(w / 504)) : Math.ceil(w / 504) + 1;
    const rows = Math.max(1, Math.ceil(h / 1036));
    return Array.from({ length: cols * rows }, (_, i) => ({ x: (w - cols * 504) / 2 + i % cols * 504, y: Math.floor(i / cols) * 1036 }));
  });
  const layer = (color: string, mask?: string) => (
    <View class="absolute inset-0" style={mask ? { maskImage: mask } : undefined}>
      <Each of={tiles()}>
        {tile => (
          <Image
            src={pattern}
            accessible={false}
            style={{ position: 'absolute', left: tile().x, top: tile().y, width: 504, height: 1036, objectFit: 'fill', tintColor: color }}
          />
        )}
      </Each>
    </View>
  );
  return <View testID="assistant-wallpaper" class="absolute inset-0" accessible={false} accessibilityElementsHidden style={{ overflow: 'hidden', pointerEvents: 'none', opacity: .06 }}
    onLayout={e => { const n = e.bounds.size; if (n.width > 0 && n.height > 0 && (n.width !== size().width || n.height !== size().height)) size.set(n); }}>
    {isDesktop
      ? layer(nativeAgentPaletteTokens()['--primary-base'] || String(token('muted-foreground')))
      : <>
          {layer(String(token('muted-foreground')), 'linear-gradient(155deg, #000000, #00000000)')}
          {layer(nativeAgentPaletteTokens()['--primary-base'] || String(token('foreground')), 'linear-gradient(155deg, #00000000, #000000)')}
        </>}
  </View>;
}

export function AssistantIdentity(props: { bot: Row; active: boolean; pauseAvatar?: boolean; onPress: () => void }) {
  return <View testID="assistant-chat-identity" class="items-center gap-0.5" role="button" accessibilityLabel={t('assistants.conversation.openSettings')} onPress={props.onPress} style={{ maxWidth: '100%', alignSelf: 'center' }}>
    <View testID="assistant-header-avatar" style={{ filter: platform.os !== 'android' && colorScheme() === 'dark' ? `drop-shadow(0 3px 5px ${String(token('background')).slice(0, 7)}99)` : undefined }}><AssistantAvatar bot={props.bot} size={assistantAvatarSize} active={props.active} paused={props.pauseAvatar} /></View>
    <View class="rounded-full px-3.5 py-1" style={{ ...assistantPanelStyle(), maxWidth: '100%', borderWidth: 1, borderColor: String(token('border')) }}><Text class="text-sm font-medium text-foreground" style={{ numberOfLines: 1, textOverflow: 'ellipsis' }}>{text(props.bot.name)}</Text></View>
  </View>;
}

export function AssistantTranscriptRow(props: { enabled: boolean; outgoing: boolean; bot: Row; active: boolean; pauseAvatar?: boolean; queued?: boolean; date?: number; joinedBefore?: boolean; joinedAfter?: boolean; failed?: boolean; children?: JSX.Element }) {
  const format = computed(() => createNativeContactDateFormatter(language() === 'system' ? locale() : language(), t('common.date.today'), t('common.date.yesterday'), new Date()));
  const desktop = platform?.desktop === true;
  return <If when={props.enabled} else={props.children}><View style={{ paddingTop: props.date !== undefined ? 0 : props.joinedBefore ? (desktop ? 6 : 8) : props.outgoing ? (desktop ? 18 : 24) : (desktop ? 14 : 16) }}>
    <If when={props.date !== undefined}><View class="self-center py-4"><View class="px-3 py-1 rounded-full" style={assistantPanelStyle()}><Text class="text-muted-foreground" style={{ fontSize: 11, lineHeight: 16 }}>{format()(props.date!)}</Text></View></View></If>
    <View class="flex-row items-end" style={{ paddingHorizontal: 8, gap: 10, justifyContent: props.outgoing ? 'flex-end' : props.failed ? 'center' : 'flex-start' }}>
      <If when={!props.outgoing && !props.failed}><View class="items-center pb-0.5" style={{ width: 36, flexShrink: 0 }}><If when={!props.joinedAfter}><StaticAssistantAvatar bot={props.bot} size={32} /></If></View></If>
      <View class="min-w-0" style={{ maxWidth: props.failed ? '100%' : desktop ? (props.outgoing ? 480 : 544) : (props.outgoing ? '82%' : '84%'), flexShrink: 1 }}>
        {props.children}
        <If when={props.outgoing && props.queued === true}><Text testID="assistant-contact-queued" class="self-end px-1 pt-0.5 text-muted-foreground" style={nativeChatTextStyle('meta')}>{t('assistants.contact.turn.queued')}</Text></If>
      </View>
    </View>
  </View></If>;
}

export function AssistantProcessing(props: { bot: Row; active: boolean; pauseAvatar?: boolean }) {
  const animate = () => props.active && lifecycle() === 'active' && !reduceMotion();
  return <View testID="assistant-contact-processing" accessible accessibilityLabel={t('assistants.contact.processing')} class="flex-row items-end gap-2 self-start px-2 pt-2">
    <AssistantAvatar bot={props.bot} size={32} active={props.active} paused={props.pauseAvatar} />
    <View class="h-9 flex-row items-center gap-1 px-4 rounded-full" style={assistantPanelStyle()}><Each of={[-450, -220, 0]}>{delay => <View class="size-1.5 rounded-full bg-muted-foreground" style={{ animationName: animate() ? 'pulse' : 'none', animationDuration: 1400, animationDelay: delay(), animationIterationCount: 'infinite' }} />}</Each></View>
  </View>;
}

export function AssistantConversationHeader(props: { bot: Row; active: boolean; pauseAvatar?: boolean; nativeBack?: boolean; onBack: () => void; onOpenSettings: () => void }) {
  const layout = platform.os === 'android' ? androidChatHeaderLayout : chatHeaderLayout;
  const top = () => safeArea().top + assistantIdentityGap, side = () => Math.max(safeArea().left, safeArea().right) + layout.edge + layout.button + assistantIdentityGap;
  const scrimColor = () => String(token('background')).slice(0, 7), scrimHeight = () => safeArea().top + 160;
  const supportsMaskImage = platform.os === 'ios' || platform.os === 'macos' || platform.os === 'web';
  return <View testID="assistant-conversation-header" class="absolute top-0 left-0 right-0" style={{ zIndex: 2, paddingTop: top(), paddingHorizontal: side(), pointerEvents: 'box-none' }}>
    <View class="absolute top-0 left-0 right-0" accessible={false} accessibilityElementsHidden style={{ height: scrimHeight(), pointerEvents: 'none', ...(supportsMaskImage ? { backgroundColor: String(token('background')), maskImage: 'linear-gradient(to bottom, #000000f2, #000000cc 35%, #00000073 65%, #00000000)' } : { backgroundImage: `linear-gradient(to bottom, ${scrimColor()}f2, ${scrimColor()}cc 35%, ${scrimColor()}73 65%, ${scrimColor()}00)` }) }} />
    <If when={!props.nativeBack}><View style={{ position: 'absolute', top: top() + (assistantAvatarSize - layout.button) / 2, left: safeArea().left + layout.edge }}><ChatHeaderBack onPress={props.onBack} /></View></If>
    <AssistantIdentity bot={props.bot} active={props.active} pauseAvatar={props.pauseAvatar} onPress={props.onOpenSettings} />
  </View>;
}
