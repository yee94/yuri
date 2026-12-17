import { host, mount, signal, View } from 'nsh';
import { Button } from 'nsh/base';
import { YuriNativeApp } from './application';
import { installNativeDraftStorage } from './draft-storage';
import { ensureLocaleLoaded, t } from './i18n';
import { Icon } from './Icon';
import { StartupConnectionSplash } from './mobile-welcome';
import { NativeAuthorizationCacheCleanupRoot } from './newauthorization-cache-cleanup-root';
import { retireHistoryAuthorization } from './state';

if (host.params.draftStorage === true) {
  installNativeDraftStorage((name, args) => host.call(name, args));
}

/** Mobile-only entrypoint: excludes desktop-only surfaces so OTA packages stay within distribution limits. */
export function MobileStartup() {
  const cleanupReady = signal(false);
  const localeReady = signal(false);
  const status = signal({ busy: true, failed: false });
  let retry: (() => Promise<void>) | null = null;

  void ensureLocaleLoaded().finally(() => localeReady.set(true));

  const ready = () => cleanupReady() && localeReady();

  return (
    <View class="flex-1 bg-background">
      <NativeAuthorizationCacheCleanupRoot
        retire={retireHistoryAuthorization}
        onReady={() => cleanupReady.set(true)}
        onState={next => status.set(next)}
        onRetryAvailable={next => {
          retry = next;
        }}
      />
      <If
        when={ready()}
        else={() => (
          <>
            <StartupConnectionSplash />
            <If when={status().failed}>
              <View
                class="absolute left-0 right-0 top-1/2 mt-20 items-center"
                style={{ pointerEvents: 'box-none' }}
              >
                <Button
                  testID="authorization-cache-feedback-retry"
                  class="size-10 rounded-full bg-secondary items-center justify-center"
                  accessibilityLabel={t('chat.history.retry')}
                  disabled={status().busy}
                  onPress={() => {
                    if (!status().busy) void retry?.();
                  }}
                >
                  <Icon name="refresh" size={18} />
                </Button>
              </View>
            </If>
          </>
        )}
      >
        <YuriNativeApp />
      </If>
    </View>
  );
}

mount(MobileStartup);
