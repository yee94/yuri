import { computed, platform, signal, Text, token, View, type JSX } from 'nsh';
import type { ChatChromeState } from './chat-chrome';
import { androidChatComposerSurface, nativeComposerSurface } from './composer-surface';
import { nativeDensity } from './appearance';
import { glassEdge } from './glass-surface';
import { resolveContextPanelSessionExecution } from '../ui/src/components/layout/contextPanelSessionExecution';
import { NativeAgentAvatar, NativeModelLogo } from './chat-identity';
import { t } from './i18n';
import type { Message } from './model';

export function NativeReadOnlyPromptBanner(props: {
  messages: readonly Message[];
  modelName: (identity: Pick<Message, 'modelID' | 'providerID'>) => string;
  onHeight: (height: number) => void;
}) {
  const execution = computed(() => resolveContextPanelSessionExecution(props.messages.map(info => ({ info }))));
  const agent = () => {
    const name = execution().agentName;
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : t('common.unavailable');
  };
  const model = () => props.modelName({ modelID: execution().modelId, providerID: execution().providerId }) || t('common.unavailable');
  const labelStyle = { fontSize: 13, minWidth: 0, flexShrink: 1, numberOfLines: 1 };
  return <View testID="read-only-prompt-banner" class="bg-background"
    style={{ position: 'absolute', left: 0, right: 0, bottom: 0, paddingBottom: 'env(safe-area-inset-bottom)', pointerEvents: 'box-none' }}
    onLayout={event => { const height = event.bounds.size.height; if (height > 0) props.onHeight(height); }}>
    <View accessible={false} accessibilityElementsHidden style={{ position: 'absolute', left: 0, right: 0, top: -44, height: 44, pointerEvents: 'none', backgroundImage: `linear-gradient(to bottom, transparent, ${token('background')})` }} />
    <View class="border-t border-border/70 p-3">
      <View class="rounded-2xl border border-border/70 bg-card px-3 py-2.5">
        <Text class="text-muted-foreground" style={{ fontSize: 13, lineHeight: 16 }}>{t('chat.container.readOnlySubagentPromptBanner')}</Text>
        <View class="mt-1.5 flex-row items-center justify-between gap-3 border-t border-border/70 pt-1.5">
          <View accessible accessibilityLabel={`${t('chat.leaderKey.action.agent')}: ${agent()}`} class="flex-1 min-w-0 flex-row items-center gap-1.5">
            <NativeAgentAvatar name={execution().agentName} size={14} />
            <Text class="text-foreground" style={labelStyle}>{agent()}</Text>
          </View>
          <View accessible accessibilityLabel={`${t('chat.leaderKey.action.model')}: ${model()}`} class="min-w-0 flex-row items-center gap-1.5" style={{ maxWidth: '55%' }}>
            <NativeModelLogo providerID={execution().providerId} modelID={execution().modelId} size={14} />
            <Text class="text-foreground" style={labelStyle}>{model()}</Text>
          </View>
        </View>
      </View>
    </View>
  </View>;
}

/** Keep the expanded footprint: chrome motion must not resize the inverted List. */
export function NativeComposerChrome(props: { state: ChatChromeState; bottom: number; children: JSX.Element; compact: JSX.Element; onHeight?: (height: number) => void; voiceHeld?: boolean; fullscreenTop?: number; covered?: boolean }) {
  const material = platform.os === 'android' ? androidChatComposerSurface : nativeComposerSurface;
  const height = signal(120);
  const fullscreen = () => props.fullscreenTop !== undefined;
  const expanded = () => Math.min(1, props.state.swap.progress * 2);
  const compact = () => Math.max(0, props.state.swap.progress * 2 - 1);
  const duration = () => props.state.swap.phase === 'snapping' ? 240 : 0;
  return <View testID="chat-composer-chrome" class={fullscreen() ? 'bg-background' : undefined} style={{ position: 'absolute', left: 0, right: 0, bottom: 0, top: props.fullscreenTop, zIndex: fullscreen() ? 1 : undefined, pointerEvents: fullscreen() ? 'auto' : 'box-none' }}>
    <View testID="chat-composer-expanded" accessibilityElementsHidden={props.covered || props.state.swap.progress >= .5}
      onLayout={event => { if (!fullscreen() && event.bounds.size.height > 0) { height.set(event.bounds.size.height); props.onHeight?.(event.bounds.size.height); } }}
      style={{ flex: fullscreen() ? 1 : undefined, opacity: props.covered ? 0 : (1 - expanded()) * (props.voiceHeld ? .02 : 1), transform: [{ translateY: expanded() * height() * 1.1 }], pointerEvents: props.covered || props.state.swap.progress >= .5 ? 'none' : 'box-none', transitionProperty: 'all', transitionDuration: duration() }}>
      {props.children}
    </View>
    <View testID="chat-composer-compact" accessibilityElementsHidden={props.covered || fullscreen() || props.state.swap.progress < 1}
      class="flex-row items-center gap-1 px-2" style={{ ...material, ...glassEdge(), ...nativeDensity().chat.compact, position: 'absolute', left: '10%', width: '80%', height: 44, bottom: props.bottom, display: fullscreen() ? 'none' : 'flex', opacity: props.covered ? 0 : compact() * (props.voiceHeld ? .02 : 1), transform: [{ translateY: (1 - compact()) * 62 }], pointerEvents: !props.covered && props.state.swap.progress >= 1 ? 'auto' : 'none', transitionProperty: 'all', transitionDuration: duration() }}>
      {props.compact}
    </View>
  </View>;
}
