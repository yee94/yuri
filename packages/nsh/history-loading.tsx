import { reduceMotion, token, View } from 'nsh';
import { Icon } from './Icon';
import { t } from './i18n';

export function NativeHistoryLoading() {
  return <View testID="history-loading-older" role="progressbar" accessible accessibilityLabel={t('chat.history.loadingMore')} accessibilityLiveRegion="polite">
    <View accessible={false} accessibilityElementsHidden class={reduceMotion() ? undefined : 'animate-spin'}>
      <Icon name="loader-4" size={18} color={token('muted-foreground')} />
    </View>
  </View>;
}
