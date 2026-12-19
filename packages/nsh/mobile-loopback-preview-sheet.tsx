import { cleanup, Clipboard, effect, Keyboard, platform, signal, Text, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { nativeChatTextStyle } from './appearance';
import { NativeFilePreviewUnavailable } from './file-preview-unavailable';
import { Icon } from './Icon';
import { t } from './i18n';
import { id as generateId } from './model';
import { NativeSheet } from './native-sheet';
import { navigationIconActionClass } from './navigation-actions';
import { ResourceHTMLView } from './resource-html-native';
import { native, type RemoteRuntimeTarget } from './runtime';
import { runtimeScopeFrom, type RuntimeScope } from './runtime-scope';
import { wideLayout } from './wide-layout';

export type MobileLoopbackPreviewTarget = {
  url: string;
  expectedHost: RuntimeScope;
  remote?: RemoteRuntimeTarget;
};

type MobileLoopbackPreviewSheetProps = MobileLoopbackPreviewTarget & {
  active?: boolean;
  onClose: () => void;
  onError?: (title: string) => void;
};

/**
 * Shared iOS & Android half-sheet preview for Host/Relay loopback service URLs.
 * Embeds the existing native `ResourceHTMLView` (iframe-like WebView) inside `NativeSheet`
 * with URL display, one-tap copy URL, reload, and exact native owner cleanup.
 */
export function MobileLoopbackPreviewSheet(props: MobileLoopbackPreviewSheetProps) {
  const expectedHost = runtimeScopeFrom(props.expectedHost);
  const open = signal(true);
  const failed = signal(false);
  const copied = signal(false);
  const mountOwner = signal(`loopback-${generateId()}`);

  let dismissed = false;
  let closed = false;
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  let lastClosedOwner = '';

  const closeNativeOwner = (owner: string) => {
    if (!owner || owner === lastClosedOwner) return;
    lastClosedOwner = owner;
    void native('resources.web.close', { owner, expectedHost }).catch(() => {});
  };

  const finish = () => {
    if (closed) return;
    closed = true;
    closeNativeOwner(untracked(mountOwner));
    props.onClose();
  };

  const requestClose = () => {
    if (closed) return;
    closeNativeOwner(untracked(mountOwner));
    open.set(false);
    if (dismissed) finish();
  };

  Keyboard.dismiss();

  effect(() => {
    if (props.active === false) untracked(requestClose);
  });

  cleanup(() => {
    if (copyTimer) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
    closeNativeOwner(untracked(mountOwner));
  });

  const copyUrl = () => {
    void Clipboard.writeText(props.url).then(
      () => {
        if (closed) return;
        copied.set(true);
        if (copyTimer) clearTimeout(copyTimer);
        copyTimer = setTimeout(() => {
          copyTimer = null;
          if (!closed) copied.set(false);
        }, 1500);
      },
      () => {
        if (!closed) props.onError?.(t('sessions.sidebar.session.share.copyUrlError'));
      },
    );
  };

  const reload = () => {
    if (closed) return;
    closeNativeOwner(untracked(mountOwner));
    failed.set(false);
    mountOwner.set(`loopback-${generateId()}`);
  };

  const actionClass = navigationIconActionClass('sheet');

  return (
    <NativeSheet
      testID="mobile-loopback-preview-sheet"
      open={open()}
      detents={[0.85, 0.98]}
      initialDetent={wideLayout() ? 1 : 0}
      viewportDetents
      wideSize="expanded"
      closeOnSwipe
      popupClass="bg-background rounded-t-3xl overflow-hidden"
      backdropClass="bg-background/50"
      accessibilityLabel={props.url}
      onOpenChange={e => {
        if (!e.open) requestClose();
      }}
      onClose={() => {
        dismissed = true;
        open.set(false);
        finish();
      }}
    >
      <View class="flex-1">
        <View
          testID="mobile-loopback-preview-header"
          class="min-h-14 px-4 flex-row items-center gap-2 border-b border-border/60"
        >
          <Text
            testID="mobile-loopback-preview-url"
            class="flex-1 min-w-0 text-foreground"
            style={{ ...nativeChatTextStyle('uiHeader'), numberOfLines: 1, textOverflow: 'ellipsis' }}
          >
            {props.url}
          </Text>
          <Button
            testID="loopback-preview-copy-url"
            class={actionClass}
            accessibilityLabel={t('sessions.sidebar.session.menu.copyLink')}
            onPress={copyUrl}
          >
            <Icon name={copied() ? 'check' : 'file-copy'} size={18} />
          </Button>
          <Button
            testID="loopback-preview-reload"
            class={actionClass}
            accessibilityLabel={t('contextPanel.preview.actions.reload')}
            onPress={reload}
          >
            <Icon name="refresh" size={18} />
          </Button>
          <Button
            testID="loopback-preview-close"
            class={actionClass}
            accessibilityLabel={t('mobile.surface.closeAria')}
            onPress={requestClose}
          >
            <Icon name="close" size={18} />
          </Button>
        </View>

        <View class="flex-1">
          <If when={!failed()}>
            <Each of={[mountOwner()]} key={owner => owner}>
              {owner => (
                <ResourceHTMLView
                  testID="mobile-loopback-preview-webview"
                  class="flex-1"
                  config={Object.freeze({
                    kind: 'loopback' as const,
                    owner: owner(),
                    expectedHost,
                    url: props.url,
                    ...(props.remote ? { remote: props.remote } : {}),
                  })}
                  onFailed={e => {
                    if (e.owner === untracked(mountOwner)) {
                      failed.set(true);
                    }
                  }}
                />
              )}
            </Each>
          </If>
          <If when={failed()}>
            <NativeFilePreviewUnavailable
              testID="mobile-loopback-preview-error"
              error
              alignTop={platform.os === 'android'}
              message={t('mobile.files.error.readUnavailable')}
              retry={reload}
              retryTestID="loopback-preview-retry"
              retryLabel={t('contextPanel.preview.actions.retry')}
            />
          </If>
        </View>
      </View>
    </NativeSheet>
  );
}
