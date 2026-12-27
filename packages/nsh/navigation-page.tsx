import { mobilePressClass } from './mobile-press-motion';
import { context, host, platform, safeArea, split, Text, token, View, windowSize, type JSX, type NativeComponentRef } from 'nsh';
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
import { DESKTOP_BUTTON_ACTIVE_STYLE, desktopGlassDividerColor, desktopGlassHoverFill, desktopPalette } from './desktop-theme';

type DesktopNavPageContextValue = {
  /** Render an inline embedded header bar on any OS (e.g. iPad/tablet split-view Settings) instead of a system NavPage. */
  embedded?: boolean;
  /** Extra top inset above the embedded header bar (e.g. iPad status bar safeArea().top). */
  topInset?: number;
  /** Optional hairline divider color override for embedded headers on non-desktop hosts. */
  dividerColor?: string;
  suppressBack?: boolean;
  /** Hide NavPage's own desktop header bar completely when a host drawer owns the header. */
  suppressHeader?: boolean;
  /** Render the page title in the desktop header bar even when back is suppressed. */
  showTitle?: boolean;
  /** Explicit desktop header height (defaults to 44 on real desktop hosts). */
  headerHeight?: number;
  /** Optional dynamic title override supplied by the host container. */
  titleOverride?: () => string | undefined;
  /** Real flex trailing window/drawer action (e.g. modal close button), cleanly separated from headerRight. */
  trailingAction?: () => JSX.Element | null;
  onPop?: () => void;
  backTestID?: string;
};

const desktopNavPageContext = typeof context === 'function' ? context<DesktopNavPageContextValue | null>(null) : null;

/** Desktop and embedded wide-pane NavPage header coordination (suppress in master-detail or supply pop handler). */
export function DesktopNavPageProvider(props: DesktopNavPageContextValue & { children?: JSX.Element }): JSX.Element {
  if (!desktopNavPageContext) return (props.children ?? null) as JSX.Element;
  const Provider = desktopNavPageContext.Provider;
  return (
    <Provider
      value={{
        get embedded() { return props.embedded; },
        get topInset() { return props.topInset; },
        get dividerColor() { return props.dividerColor; },
        get suppressBack() { return props.suppressBack; },
        get suppressHeader() { return props.suppressHeader; },
        get showTitle() { return props.showTitle; },
        get headerHeight() { return props.headerHeight; },
        get titleOverride() { return props.titleOverride; },
        get trailingAction() { return props.trailingAction; },
        get onPop() { return props.onPop; },
        get backTestID() { return props.backTestID; },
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
export const androidNavigationHeaderHeight = (safeTop = safeArea().top, inSheet = androidNavigationInSheet()) => (inSheet ? 0 : Math.max(safeTop, androidChatHeaderLayout.top)) + androidChatHeaderLayout.contentHeight;

function AndroidDetailHeader(props: { title?: string; headerTitle?: NavPageProps['headerTitle']; headerLeft?: NavPageProps['headerLeft']; headerRight?: NavPageProps['headerRight']; headerBackVisible?: boolean; fixedBack?: FixedBack; inSheet?: boolean; fadeColor?: string; onBack: () => void }) {
  const layout = androidChatHeaderLayout, top = () => props.inSheet ? 0 : Math.max(safeArea().top, layout.top), fadeHeight = () => top() + layout.contentHeight + HEADER_FADE_LENGTH;
  const showBack = () => !props.headerLeft && (!!props.fixedBack || props.headerBackVisible !== false);
  const leading = () => props.headerLeft ?? (showBack() ? <Button testID={props.fixedBack?.id ?? 'navigation-back'} class={`rounded-full items-center justify-center disabled:opacity-40 ${mobilePressClass('icon')}`} style={{ width: layout.button, height: layout.button, borderRadius: 999, ...androidFloatingSurface() }} disabled={props.fixedBack?.disabled} accessibilityLabel={props.fixedBack?.label ?? t('header.actions.backAria')} onPress={props.onBack}><Icon name="arrow-left-s" size={20} /></Button> : null);
  return <View testID="nav-header-root" class="shrink-0" style={{ position: 'absolute', left: 0, right: 0, top: 0, zIndex: 2, paddingTop: top(), paddingLeft: Math.max(layout.edge, safeArea().left), paddingRight: Math.max(layout.edge, safeArea().right), pointerEvents: 'box-none' }}>
    <View testID="nav-header-fade" accessible={false} accessibilityElementsHidden style={{ position: 'absolute', top: 0, left: 0, right: 0, height: fadeHeight(), pointerEvents: 'none', ...headerFadeStyle(fadeHeight(), props.inSheet ? 0 : safeArea().top, props.fadeColor) }} />
    <View testID="nav-header-row" class="flex-row items-center" style={{ height: layout.contentHeight, gap: layout.columnGap, pointerEvents: 'box-none' }}>
      <View class="items-start justify-center shrink-0" style={{ minWidth: layout.leadingColumn, pointerEvents: 'box-none' }}>{leading()}</View>
      <View class="flex-1 min-w-0 items-center justify-center" style={{ paddingHorizontal: layout.titleInset, pointerEvents: 'box-none' }}>
        <If when={props.headerTitle} else={<If when={!!props.title}><Text testID="nav-header-title" class="w-full font-semibold text-foreground text-center" style={{ numberOfLines: 1, maxWidth: layout.titleMaxWidth, fontSize: layout.titleSize, fontWeight: '650', lineHeight: layout.titleSize * 1.4 }}>{props.title}</Text></If>}>{props.headerTitle}</If>
      </View>
      <View class="flex-row items-center justify-end shrink-0" style={{ minWidth: layout.leadingColumn, gap: layout.actionGap, pointerEvents: 'box-none' }}>{props.headerRight}</View>
    </View>
  </View>;
}

/** UIKit owns the page and swipe. Its visible back button lives outside the moving page. */
export function NavPage(props: NavPageProps & { fixedBack?: FixedBack; overlayContent?: boolean; fadeColor?: string }) {
  const [, baseProps] = split(props, ['fixedBack', 'overlayContent', 'fadeColor']);
  const navCtx = desktopNavPageContext?.() ?? null;
  const isDesktopHost =
    host.params.desktop === true ||
    platform.os === 'macos' ||
    platform.os === 'windows' ||
    platform.os === 'linux';
  const useEmbeddedChrome = isDesktopHost || navCtx?.embedded === true;
  if (!useEmbeddedChrome && hasAndroidOverlayHeader()) {
    const inSheet = androidNavigationInSheet(), visible = () => props.headerVisible !== false, headerHeight = () => visible() ? androidNavigationHeaderHeight(safeArea().top, inSheet) : 0, overlayContent = () => visible() && props.overlayContent === true;
    const back = () => {
      if (props.fixedBack) { if (!props.fixedBack.disabled) { chatPressFeedback(); props.fixedBack.onPress(); } return; }
      chatPressFeedback();
      if (props.popOnBack === false) { props.onBackPress?.(); return; }
      void host.call('navigation.back').catch(() => props.onBackPress?.());
    };
    return <BaseNavPage {...baseProps} headerVisible={false} headerTransparent headerLeft={undefined} headerRight={undefined} headerTitle={undefined}>
      <AndroidNavigationHeaderInsetProvider value={() => overlayContent() ? headerHeight() : 0}><View class="flex-1" style={visible() && !overlayContent() ? { paddingTop: headerHeight() } : undefined}>{props.children}</View></AndroidNavigationHeaderInsetProvider>
      <If when={visible()}><AndroidDetailHeader title={props.title} headerTitle={props.headerTitle} headerLeft={props.fixedBack ? undefined : props.headerLeft} headerRight={props.headerRight} headerBackVisible={props.headerBackVisible} fixedBack={props.fixedBack} inSheet={inSheet} fadeColor={props.fadeColor} onBack={back} /></If>
    </BaseNavPage>;
  }
  if (useEmbeddedChrome) {
    const isRealDesktop = host.params.desktop === true || platform.desktop === true;
    const resolvedTitle = () => navCtx?.titleOverride?.() ?? props.title;
    const showDesktopBack = () =>
      !navCtx?.suppressBack &&
      props.headerBackVisible !== false &&
      !props.headerLeft &&
      Boolean(props.onBackPress || navCtx?.onPop);
    const showDesktopTitle = () =>
      Boolean(navCtx?.showTitle && resolvedTitle()) && !props.headerLeft && !showDesktopBack();
    const showDesktopBar = () =>
      !navCtx?.suppressHeader &&
      props.headerVisible !== false &&
      !props.header &&
      Boolean(props.headerRight || props.headerLeft || showDesktopBack() || showDesktopTitle() || navCtx?.trailingAction);
    const headerHeight = () => navCtx?.headerHeight ?? (isRealDesktop || navCtx?.embedded ? 44 : 36);
    const topInset = () => navCtx?.topInset ?? 0;
    const dividerColor = () => navCtx?.dividerColor ?? (isRealDesktop ? desktopGlassDividerColor() : token('border'));
    const handleDesktopBack = () => {
      if (props.popOnBack === false) {
        props.onBackPress?.();
        return;
      }
      props.onBackPress?.();
      navCtx?.onPop?.();
    };
    const p = () => desktopPalette();
    const body = <View class="flex-1 min-h-0">{props.children}</View>;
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
              height: headerHeight() + topInset(),
              paddingTop: topInset(),
              paddingLeft: 18,
              paddingRight: navCtx?.trailingAction ? 10 : 18,
              borderBottomWidth: showDesktopBack() || showDesktopTitle() || Boolean(props.headerLeft || props.headerRight) ? 0.5 : 0,
              borderBottomColor: dividerColor(),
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
                    height: isRealDesktop ? 28 : 30,
                    paddingHorizontal: 8,
                    borderRadius: 8,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 4,
                    transitionProperty: 'background-color, opacity, transform',
                    transitionDuration: '150ms',
                    transitionTimingFunction: 'ease-out',
                  }}
                  hoverStyle={isRealDesktop ? { backgroundColor: desktopGlassHoverFill() } : undefined}
                  activeStyle={DESKTOP_BUTTON_ACTIVE_STYLE}
                  onPress={handleDesktopBack}
                >
                  <Icon name="arrow-left-s" size={15} color={isRealDesktop ? p().foreground : token('foreground')} />
                  <Text style={{ fontSize: 12.5, fontWeight: '500', color: isRealDesktop ? p().foreground : token('foreground') }}>
                    {t('header.actions.backAria')}
                  </Text>
                </Button>
                <If when={!!resolvedTitle()}>
                  <Text style={{ fontSize: 12, color: isRealDesktop ? p().mutedForeground : token('muted-foreground') }}>/</Text>
                  <Text
                    testID="desktop-nav-page-title"
                    style={{
                      fontSize: 13,
                      fontWeight: '600',
                      color: isRealDesktop ? p().foreground : token('foreground'),
                      flex: 1,
                      numberOfLines: 1,
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {resolvedTitle()}
                  </Text>
                </If>
              </If>
              <If when={showDesktopTitle()}>
                <Text
                  testID="desktop-nav-page-title"
                  style={{
                    fontSize: 14,
                    fontWeight: '600',
                    color: isRealDesktop ? p().foreground : token('foreground'),
                    flex: 1,
                    numberOfLines: 1,
                    textOverflow: 'ellipsis',
                  }}
                >
                  {resolvedTitle()}
                </Text>
              </If>
            </View>
            <If when={!!props.headerRight || !!navCtx?.trailingAction}>
              <View class="flex-row items-center shrink-0" style={{ gap: 8 }}>
                <If when={!!props.headerRight}>
                  <View class="flex-row items-center shrink-0" style={{ gap: 6 }}>
                    {props.headerRight}
                  </View>
                </If>
                <If when={!!props.headerRight && !!navCtx?.trailingAction}>
                  <View
                    accessible={false}
                    style={{
                      width: 0.5,
                      height: 16,
                      backgroundColor: dividerColor(),
                      marginHorizontal: 2,
                    }}
                  />
                </If>
                <If when={!!navCtx?.trailingAction}>{navCtx?.trailingAction?.()}</If>
              </View>
            </If>
          </View>
        </If>
        {platform.os === 'android' ? <AndroidNavigationHeaderInsetProvider value={() => 0}>{body}</AndroidNavigationHeaderInsetProvider> : body}
      </View>
    );
  }
  if (!hasFixedNavigationBack()) return <BaseNavPage {...baseProps} />;
  const fixed = () => !!props.fixedBack || (props.headerVisible !== false && props.headerBackVisible !== false && !props.headerLeft);
  const legacyTitleWidth = () => {
    const width = typeof windowSize === 'function' ? windowSize().width : 0;
    if (width <= 0) return 0;
    const edge = Math.max(16, safeArea().left, safeArea().right);
    const hasTrailing = Boolean(props.headerRight || props.ios?.headerRightItems?.length || props.ios?.headerRightSymbol || props.ios?.headerRightSystemItem);
    return Math.max(0, width - 2 * (edge + (hasTrailing ? 96 : 56)));
  };
  const legacyTitle = () =>
    fixed() &&
    host.params.fixedNavigationBackReservesLeading !== true &&
    props.headerVisible !== false &&
    !props.headerTitle &&
    Boolean(props.title) &&
    legacyTitleWidth() > 0;
  let button: NativeComponentRef | undefined;
  const back = () => {
    if (props.fixedBack) { if (!props.fixedBack.disabled) props.fixedBack.onPress(); return; }
    const shouldPop = props.popOnBack !== false; props.onBackPress?.(); if (shouldPop) button?.command('pop');
  };
  return <BaseNavPage {...baseProps} headerBackVisible={fixed() ? false : props.headerBackVisible} headerLeft={props.fixedBack ? undefined : props.headerLeft} headerTitle={legacyTitle() ? <View style={{ maxWidth: legacyTitleWidth(), alignItems: 'center', justifyContent: 'center' }}><Text testID="navigation-header-title" class="font-semibold text-foreground text-center" style={{ fontSize: 17, numberOfLines: 1, textOverflow: 'ellipsis' }}>{props.title}</Text></View> : props.headerTitle}>
    <If when={fixed()}><NativeChatBackButton identifier={props.fixedBack?.id ?? 'navigation-back'} label={props.fixedBack?.label ?? t('header.actions.backAria')} standalone={props.fixedBack?.standalone ?? false} disabled={props.fixedBack?.disabled ?? false} ref={v => { button = v; }} progress={0} duration={0} onPress={back} style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }} /></If>
    {props.children}
  </BaseNavPage>;
}
