import { host, platform, type NativeComponentRef } from 'nsh';
import { NavPage as BaseNavPage, type NavPageProps } from 'nsh/base';
import { NativeChatBackButton } from './chat-chrome-native';
import { t } from './i18n';

export const hasUIKitNavigation = () => platform.os === 'ios' && Number.parseInt(platform.version, 10) > 0;
export const hasFixedNavigationBack = () => hasUIKitNavigation() && host.params.fixedNavigationBack === true;

type FixedBack = { onPress: () => void; id?: string; label?: string; standalone?: boolean; disabled?: boolean };

/** UIKit owns the page and swipe. Its visible back button lives outside the moving page. */
export function NavPage(props: NavPageProps & { fixedBack?: FixedBack }) {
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
  return <BaseNavPage {...props} headerBackVisible={fixed() ? false : props.headerBackVisible} headerLeft={props.fixedBack ? undefined : props.headerLeft}>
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
