import { host, platform, signal, View } from 'nsh';
import { Button } from 'nsh/base';
import { isAvailable as isDesktopAvailable } from 'nsh/desktop';
import { YuriNativeApp } from './application';
import { YuriDesktopApp } from './desktop-application';
import { desktopStartupBootstrapMessage, DesktopStartupSplash } from './desktop-onboarding';
import { NativeAuthorizationCacheCleanupRoot } from './newauthorization-cache-cleanup-root';
import { retireHistoryAuthorization } from './state';
import { ensureLocaleLoaded, t } from './i18n';
import { Icon } from './Icon';
import { StartupConnectionSplash } from './mobile-welcome';

function isDesktopSurface() {
  return (
    host.params.desktop === true ||
    (isDesktopAvailable &&
      (platform.os === 'macos' || platform.os === 'windows' || platform.os === 'linux'))
  );
}

/** The production entry cannot hydrate history until native retirement receipts are swept. */
export function NativeStartup(props?: { forceDesktop?: boolean }) {
  const cleanupReady = signal(false), localeReady = signal(false), status = signal({ busy: true, failed: false });
  let retry: (() => Promise<void>) | null = null;
  const desktop = props?.forceDesktop === true || isDesktopSurface();
  void ensureLocaleLoaded().finally(() => localeReady.set(true));
  const ready = () => cleanupReady() && localeReady();
  return <View class="flex-1 bg-background">
    <NativeAuthorizationCacheCleanupRoot retire={retireHistoryAuthorization} onReady={() => cleanupReady.set(true)}
      onState={next => status.set(next)} onRetryAvailable={next => { retry = next; }} />
    <If when={ready()} else={() => <>
      <If when={desktop} else={() => <StartupConnectionSplash />}>
        <DesktopStartupSplash statusText={status().failed ? undefined : desktopStartupBootstrapMessage('connecting')} />
      </If>
      <If when={status().failed}><View class="absolute left-0 right-0 top-1/2 mt-20 items-center" style={{ pointerEvents: 'box-none' }}>
        <Button testID="authorization-cache-feedback-retry" class="size-10 rounded-full bg-secondary items-center justify-center" accessibilityLabel={t('chat.history.retry')} disabled={status().busy} onPress={() => { if (!status().busy) void retry?.(); }}><Icon name="refresh" size={18} /></Button>
      </View></If>
    </>}>
      <If when={desktop} else={() => <YuriNativeApp />}>
        <YuriDesktopApp />
      </If>
    </If>
  </View>;
}
