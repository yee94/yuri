import { platform, View, type JSX } from 'nsh';
import { Button, createNavStack, NavPage, NavStack } from 'nsh/base';
import { t } from './i18n';

// Headless uses the existing interactive header so it can exercise the same actions.
export const hasUIKitNavigation = () => platform.os === 'ios' && Number.parseInt(platform.version, 10) > 0;

/** A locally owned subview keeps its existing state and retirement callbacks. */
export function SubviewNavigation(props: {
  title: string;
  backID: string;
  backLabel?: string;
  onBack: () => void;
  actions?: JSX.Element;
  titleView?: JSX.Element;
  barOnly?: boolean;
  transparent?: boolean;
  children?: JSX.Element;
}) {
  const navigation = createNavStack(['content']);
  const content = <NavStack state={navigation} class="flex-1">{() => <NavPage
    title={props.title}
    headerTitle={props.titleView}
    headerTransparent={props.transparent}
    headerClass={props.transparent ? 'text-foreground tint-foreground' : 'bg-background text-foreground tint-foreground'}
    headerBackVisible={false}
    ios={{ headerLeftSymbol: 'chevron.backward' }}
    headerLeft={<Button testID={props.backID} accessibilityLabel={props.backLabel ?? t('header.actions.backAria')} onPress={props.onBack} />}
    headerRight={props.actions}
    popOnBack={false}
    popOnSwipe={false}
    onBackPress={props.onBack}
    class="flex-1 bg-background"
  >{props.children}</NavPage>}</NavStack>;
  // A sheet's UIKit bar includes the top inset below its grabber.
  return props.barOnly ? <View class="h-[72px] shrink-0">{content}</View> : content;
}
