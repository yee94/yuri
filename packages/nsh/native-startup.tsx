import { signal, View } from 'nsh';
import { Button } from 'nsh/base';
import { YuriNativeApp } from './application';
import { NativeAuthorizationCacheCleanupRoot } from './newauthorization-cache-cleanup-root';
import { retireHistoryAuthorization } from './state';
import { t } from './i18n';
import { Icon } from './Icon';
import { StartupConnectionSplash } from './mobile-welcome';

/** The production entry cannot hydrate history until native retirement receipts are swept. */
export function NativeStartup() {
  const ready = signal(false), status = signal({ busy: true, failed: false });
  let retry: (() => Promise<void>) | null = null;
  return <View class="flex-1 bg-background">
    <NativeAuthorizationCacheCleanupRoot retire={retireHistoryAuthorization} onReady={() => ready.set(true)}
      onState={status.set} onRetryAvailable={next => { retry = next; }} />
    <If when={ready()} else={() => <>
      <StartupConnectionSplash />
      <If when={status().failed}><View class="absolute left-0 right-0 top-1/2 mt-20 items-center" style={{ pointerEvents: 'box-none' }}>
        <Button testID="authorization-cache-feedback-retry" class="size-10 rounded-full bg-secondary items-center justify-center" accessibilityLabel={t('chat.history.retry')} disabled={status().busy} onPress={() => { if (!status().busy) void retry?.(); }}><Icon name="refresh" size={18} /></Button>
      </View></If>
    </>}><YuriNativeApp /></If>
  </View>;
}
