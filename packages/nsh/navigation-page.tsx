import { context, host, platform, safeArea, split, Text, token, View, type JSX, type NativeComponentRef } from 'nsh';
import { Button, NavPage as BaseNavPage, type NavPageProps } from 'nsh/base';
import { androidChatHeaderLayout } from './chat-header-layout';
import { NativeChatBackButton } from './chat-chrome-native';
import { chatPressFeedback } from './chat-haptics';
import { androidFloatingSurface } from './glass-surface';
import { Icon } from './Icon';
import { t } from './i18n';
import { AndroidNavigationHeaderInsetProvider, androidNavigationInSheet } from './navigation-inset';
import { headerFadeStyle } from './outer-header';
import { HEADER_FADE_LENGTH } from './outer-header-core';
import { desktopGlassDividerColor, desktopGlassHoverFill } from './desktop-theme';

type DesktopNavPageContextValue = {
  suppressBack?: boolean;
  onPop?: () => void;
  backTestID?: string;
};

const desktopNavPageContext = typeof context === 'function' ? context<DesktopNavPageContextValue | null>(null) : null;

/** Desktop-only NavPage back-button coordination (suppress in master-detail or supply pop handler). */
export function DesktopNavPageProvider(props: DesktopNavPageContextValue & { children?: JSX.Element }): JSX.Element {
  if (!desktopNavPageContext) return (props.children ?? null) as JSX.Element;
  const Provider = desktopNavPageContext.Provider;
  return (
    <Provider
      value={{
        suppressBack: props.suppressBack,
        onPop: props.onPop,
        backTestID: props.backTestID,
      }}
    >
      {props.children}
    </Provider>
  );
}

export const hasUIKitNavigation = () => platform.os === 'ios' && Number.parseInt(platform.version, 10) > 0;
export const hasFixedNavigationBack = () => hasUIKitNavigation() && host.params.fixedNavigationBack === true;
export const hasAndroidOverlayHeader = () => platform.os === 'android';

type FixedBack = { onPress: () => void; id?: string; label?: string; standalone?: boolean; disabled?: boolean };

export function androidNavigationHeaderHeight(safeTop = safeArea().top, inSheet = androidNavigationInSheet()) {
  return (inSheet ? 0 : Math.max(safeTop, androidChatHeaderLayout.top)) + androidChatHeaderLayout.contentHeight;
}

function AndroidDetailHeader(props: {
  title?: string;
  headerTitle?: NavPageProps['headerTitle'];
  headerLeft?: NavPageProps['headerLeft'];
  headerRight?: NavPageProps['headerRight'];
  headerBackVisible?: boolean;
  fixedBack?: FixedBack;
  inSheet?: boolean;
  onBack: () => void;
}) {
  const layout = androidChatHeaderLayout;
  const top = () => props.inSheet ? 0 : Math.max(safeArea().top, layout.top);
  const fadeSafeTop = () => props.inSheet ? 0 : safeArea().top;
  const fadeHeight = () => top() + layout.contentHeight + HEADER_FADE_LENGTH;
  const showBack = () => !props.headerLeft && (!!props.fixedBack || props.headerBackVisible !== false);
  const leading = () => props.headerLeft ?? (showBack() ? <Button
    testID={props.fixedBack?.id ?? 'navigation-back'}
    class="rounded-full items-center justify-center active:bg-accent disabled:opacity-40"
    style={{ width: layout.button, height: layout.button, borderRadius: 999, ...androidFloatingSurface() }}
    disabled={props.fixedBack?.disabled}
    accessibilityLabel={props.fixedBack?.label ?? t('header.actions.backAria')}
    onPress={props.onBack}
  ><Icon name="arrow-left-s" size={20} /></Button> : null);
  return <View testID="nav-header-root" class="shrink-0" style={{
    position: 'absolute', left: 0, right: 0, top: 0, zIndex: 2,
    paddingTop: top(), paddingLeft: Math.max(layout.edge, safeArea().left), paddingRight: Math.max(layout.edge, safeArea().right),
    pointerEvents: 'box-none',
  }}>
    <View testID="nav-header-fade" accessible={false} accessibilityElementsHidden style={{
      position: 'absolute', top: 0, left: 0, right: 0, height: fadeHeight(), pointerEvents: 'none',
      ...headerFadeStyle(fadeHeight(), fadeSafeTop()),
    }} />
    <View testID="nav-header-row" class="flex-row items-center" style={{ height: layout.contentHeight, gap: layout.columnGap, pointerEvents: 'box-none' }}>
      <View class="items-start justify-center shrink-0" style={{ minWidth: layout.leadingColumn, pointerEvents: 'box-none' }}>{leading()}</View>
      <View class="flex-1 min-w-0 items-center justify-center" style={{ paddingHorizontal: layout.titleInset, pointerEvents: 'box-none' }}>
        <If when={props.headerTitle} else={<If when={!!props.title}><Text testID="nav-header-title" class="w-full font-semibold text-foreground text-center" style={{
          numberOfLines: 1, maxWidth: layout.titleMaxWidth, fontSize: layout.titleSize, fontWeight: '650', lineHeight: layout.titleSize * 1.4,
        }}>{props.title}</Text></If>}>{props.headerTitle}</If>
      </View>
      <View class="flex-row items-center justify-end shrink-0" style={{ minWidth: layout.leadingColumn, gap: layout.actionGap, pointerEvents: 'box-none' }}>{props.headerRight}</View>
    </View>
  </View>;
}

/** UIKit owns the page and swipe. Its visible back button lives outside the moving page. */
export function NavPage(props: NavPageProps & { fixedBack?: FixedBack; overlayContent?: boolean }) {
  if (hasAndroidOverlayHeader()) {
    const inSheet = androidNavigationInSheet();
    const visible = () => props.headerVisible !== false;
    const headerHeight = () => visible() ? androidNavigationHeaderHeight(safeArea().top, inSheet) : 0;
    const overlayContent = () => visible() && props.overlayContent === true;
    function back() {
      const custom = props.fixedBack;
      if (custom) { if (!custom.disabled) { chatPressFeedback(); custom.onPress(); } return; }
      chatPressFeedback();
      if (props.popOnBack === false) { props.onBackPress?.(); return; }
      void host.call('navigation.back').catch(() => props.onBackPress?.());
    }
    const [, pageProps] = split(props, ['fixedBack', 'overlayContent']);
    return <BaseNavPage {...pageProps} headerVisible={false} headerTransparent headerLeft={undefined} headerRight={undefined} headerTitle={undefined}>
      <AndroidNavigationHeaderInsetProvider value={() => overlayContent() ? headerHeight() : 0}>
        <View class="flex-1" style={visible() && !overlayContent() ? { paddingTop: headerHeight() } : undefined}>
          {props.children}
        </View>
      </AndroidNavigationHeaderInsetProvider>
      <If when={visible()}>
        <AndroidDetailHeader title={props.title} headerTitle={props.headerTitle} headerLeft={props.fixedBack ? undefined : props.headerLeft}
          headerRight={props.headerRight} headerBackVisible={props.headerBackVisible} fixedBack={props.fixedBack} inSheet={inSheet} onBack={back} />
      </If>
    </BaseNavPage>;
  }
  const isDesktopHost =
    host.params.desktop === true ||
    platform.os === 'macos' ||
    platform.os === 'windows' ||
    platform.os === 'linux';
  if (isDesktopHost) {
    const navCtx = desktopNavPageContext?.() ?? null;
    const showDesktopBack = () =>
      !navCtx?.suppressBack &&
      props.headerBackVisible !== false &&
      !props.headerLeft &&
      Boolean(props.onBackPress);
    const showDesktopBar = () =>
      props.headerVisible !== false &&
      !props.header &&
      Boolean(props.headerRight || props.headerLeft || showDesktopBack());
    const handleDesktopBack = () => {
      if (props.popOnBack === false) {
        props.onBackPress?.();
        return;
      }
      props.onBackPress?.();
      navCtx?.onPop?.();
    };
    return (
      <View
        testID={props.testID}
        class="flex-1 min-h-0 flex-col"
        style={props.style}
      >
        <If when={!!props.header && props.headerVisible !== false}>{props.header}</If>
        <If when={showDesktopBar()}>
          <View
            testID="desktop-nav-page-header"
            class="shrink-0 flex-row items-center justify-between"
            style={{
              height: 36,
              paddingLeft: 20,
              paddingRight: 44,
              borderBottomWidth: showDesktopBack() ? 0.5 : 0,
              borderBottomColor: desktopGlassDividerColor(),
              gap: 12,
            }}
          >
            <View class="flex-row items-center min-w-0 flex-1" style={{ gap: 8 }}>
              <If when={!!props.headerLeft}>{props.headerLeft}</If>
              <If when={!props.headerLeft && showDesktopBack()}>
                <Button
                  testID={navCtx?.backTestID ?? 'desktop-nav-back'}
                  accessibilityLabel={t('header.actions.backAria')}
                  style={{
                    height: 26,
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 4,
                  }}
                  hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                  onPress={handleDesktopBack}
                >
                  <Icon name="arrow-left-s" size={15} color={token('foreground')} />
                  <Text style={{ fontSize: 12, fontWeight: '500', color: token('foreground') }}>
                    {t('header.actions.backAria')}
                  </Text>
                </Button>
                <If when={!!props.title}>
                  <Text style={{ fontSize: 12, color: token('muted-foreground') }}>/</Text>
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: '500',
                      color: token('muted-foreground'),
                      flex: 1,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {props.title}
                  </Text>
                </If>
              </If>
            </View>
            <If when={!!props.headerRight}>
              <View class="flex-row items-center shrink-0" style={{ gap: 6 }}>
                {props.headerRight}
              </View>
            </If>
          </View>
        </If>
        <View class="flex-1 min-h-0">{props.children}</View>
      </View>
    );
  }
  if (!hasFixedNavigationBack()) return <BaseNavPage {...props} />;
  const fixed = () => !!props.fixedBack || (props.headerVisible !== false && props.headerBackVisible !== false && !props.headerLeft);
  let button: NativeComponentRef | undefined;
  function back() {
    const custom = props.fixedBack;
    if (custom) { if (!custom.disabled) custom.onPress(); return; }
    const shouldPop = props.popOnBack !== false;
    props.onBackPress?.();
    if (shouldPop) button?.command('pop');
  }
  const [, pageProps] = split(props, ['fixedBack', 'overlayContent']);
  return <BaseNavPage {...pageProps} headerBackVisible={fixed() ? false : props.headerBackVisible} headerLeft={props.fixedBack ? undefined : props.headerLeft}>
    <If when={fixed()}>
      <NativeChatBackButton
        identifier={props.fixedBack?.id ?? 'navigation-back'} label={props.fixedBack?.label ?? t('header.actions.backAria')}
        standalone={props.fixedBack?.standalone ?? false} disabled={props.fixedBack?.disabled ?? false}
        ref={view => { button = view; }} progress={0} duration={0} onPress={back}
        style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }} />
    </If>
    {props.children}
  </BaseNavPage>;
}
