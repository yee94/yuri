import { lifecycle, reduceMotion, safeArea, token, View } from 'nsh';
import { Icon } from './Icon';
import { t } from './i18n';

export function NativeHistoryLoading(props: { topInset?: number; active?: boolean }) {
  const paging = () => props.topInset !== undefined;
  const label = () => t('chat.history.loadingMore');
  return <View class="items-center" style={props.topInset === undefined ? undefined : {
    position: 'absolute', top: props.topInset + 8, left: safeArea().left + 12, right: safeArea().right + 12, zIndex: 3, pointerEvents: 'none',
  }}>
    <View testID="history-loading-older" role="progressbar" accessible accessibilityLabel={label()} accessibilityLiveRegion="polite"
      class={paging() ? 'min-h-8 max-w-full flex-row items-center justify-center gap-2 rounded-full border border-border/60 bg-background px-3 py-1' : undefined}>
      <View accessible={false} accessibilityElementsHidden class={props.active !== false && lifecycle() === 'active' && !reduceMotion() ? 'animate-spin' : undefined}>
        <Icon name="loader-4" size={18} color={token('muted-foreground')} />
      </View>
    </View>
  </View>;
}
