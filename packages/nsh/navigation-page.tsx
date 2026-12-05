import { host, platform, safeArea, split, Text, View, type NativeComponentRef } from 'nsh';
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
  fadeColor?: string;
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
      ...headerFadeStyle(fadeHeight(), fadeSafeTop(), props.fadeColor),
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
export function NavPage(props: NavPageProps & { fixedBack?: FixedBack; overlayContent?: boolean; fadeColor?: string }) {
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
    const [, pageProps] = split(props, ['fixedBack', 'overlayContent', 'fadeColor']);
    return <BaseNavPage {...pageProps} headerVisible={false} headerTransparent headerLeft={undefined} headerRight={undefined} headerTitle={undefined}>
      <AndroidNavigationHeaderInsetProvider value={() => overlayContent() ? headerHeight() : 0}>
        <View class="flex-1" style={visible() && !overlayContent() ? { paddingTop: headerHeight() } : undefined}>
          {props.children}
        </View>
      </AndroidNavigationHeaderInsetProvider>
      <If when={visible()}>
        <AndroidDetailHeader title={props.title} headerTitle={props.headerTitle} headerLeft={props.fixedBack ? undefined : props.headerLeft}
          headerRight={props.headerRight} headerBackVisible={props.headerBackVisible} fixedBack={props.fixedBack} inSheet={inSheet} fadeColor={props.fadeColor} onBack={back} />
      </If>
    </BaseNavPage>;
  }
  const [, baseProps] = split(props, ['fixedBack', 'overlayContent', 'fadeColor']);
  if (!hasFixedNavigationBack()) return <BaseNavPage {...baseProps} />;
  const fixed = () => !!props.fixedBack || (props.headerVisible !== false && props.headerBackVisible !== false && !props.headerLeft);
  let button: NativeComponentRef | undefined;
  function back() {
    const custom = props.fixedBack;
    if (custom) { if (!custom.disabled) custom.onPress(); return; }
    const shouldPop = props.popOnBack !== false;
    props.onBackPress?.();
    if (shouldPop) button?.command('pop');
  }
  return <BaseNavPage {...baseProps} headerBackVisible={fixed() ? false : props.headerBackVisible} headerLeft={props.fixedBack ? undefined : props.headerLeft}>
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
