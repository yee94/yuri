import { reduceMotion, safeArea, Text, token, View } from 'nsh';
import { Icon } from './Icon';
import { t } from './i18n';

export function NativeHistoryLoading(props: { topInset?: number }) {
  const paging = () => props.topInset !== undefined;
  const label = () => t('chat.history.loadingMore');
  return <View class="items-center" style={props.topInset === undefined ? undefined : {
    position: 'absolute', top: props.topInset + 8, left: safeArea().left + 12, right: safeArea().right + 12, zIndex: 3, pointerEvents: 'none',
  }}>
    <View testID="history-loading-older" role="progressbar" accessible accessibilityLabel={label()} accessibilityLiveRegion="polite"
      class={paging() ? 'min-h-8 max-w-full flex-row items-center justify-center gap-2 rounded-full border border-border/60 bg-background px-3 py-1' : undefined}>
      <View accessible={false} accessibilityElementsHidden class={reduceMotion() ? undefined : 'animate-spin'}>
        <Icon name="loader-4" size={18} color={token('muted-foreground')} />
      </View>
      <If when={paging()}><Text accessible={false} class="shrink text-xs text-muted-foreground" style={{ numberOfLines: 2 }}>{label()}</Text></If>
    </View>
  </View>;
}
