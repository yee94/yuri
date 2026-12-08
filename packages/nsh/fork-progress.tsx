import { Text, View } from 'nsh';
import { nativeChatTextStyle, nativeToolPaletteTokens } from './appearance';
import { t } from './i18n';
import { NativeShimmerText } from './text-motion';

/** The WebView `ForkTransitionStage` steps without its history-loading one. */
const NATIVE_FORK_STAGES = ['preparing', 'copying', 'opening'] as const;
export type NativeForkStage = typeof NATIVE_FORK_STAGES[number];

/** Full-page fork progress, sized like WebView's centered status: shimmering step label over a `current / total` counter. */
export function NativeForkProgress(props: { stage: () => NativeForkStage; current: () => boolean }) {
  const palette = nativeToolPaletteTokens;
  const label = () => t(`chat.forkTransition.${props.stage()}`);
  const counter = () => t('chat.forkTransition.progress', { current: NATIVE_FORK_STAGES.indexOf(props.stage()) + 1, total: NATIVE_FORK_STAGES.length });
  return <View testID="fork-progress" accessible accessibilityLabel={`${label()}. ${counter()}`} class="absolute inset-0 items-center justify-center bg-background px-6 gap-2" style={{ zIndex: 3 }}>
    <NativeShimmerText testID="fork-progress-label" class="text-muted-foreground" active text={label()} shimmerBaseColor={palette()?.mutedForeground} highlightColor={palette()?.foreground} style={{ ...nativeChatTextStyle('uiLabel'), ...(palette()?.mutedForeground ? { color: palette()!.mutedForeground } : {}), textAlign: 'center' }} current={props.current} />
    <Text testID="fork-progress-counter" class="text-muted-foreground" style={{ ...nativeChatTextStyle('meta'), ...(palette()?.mutedForeground ? { color: palette()!.mutedForeground } : {}), opacity: .7, textAlign: 'center' }}>{counter()}</Text>
  </View>;
}
