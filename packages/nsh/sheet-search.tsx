import { platform, token, View, type JSX } from 'nsh';
import { Button, Input, type InputProps } from 'nsh/base';
import { Icon } from './Icon';
import { t } from './i18n';
import { nativeDensity } from './appearance';

/** Decoration only: the NSH Input still owns focus, selection, IME and editing. */
export function NativeSheetSearch(props: InputProps & { onClear?: () => void; clearTestID?: string; registration?: JSX.Element; compact?: boolean }) {
  const inputProps: InputProps = {};
  for (const key of Object.keys(props)) {
    if (key === 'onClear' || key === 'clearTestID' || key === 'registration' || key === 'compact') continue;
    Object.defineProperty(inputProps, key, { enumerable: true, get: () => Reflect.get(props, key) });
  }
  const minHeight = () => props.compact ? 44 : 50;
  const fontSize = () => props.compact && platform.os === 'android' ? 15 : 17;
  return <View class={props.compact ? 'flex-row items-center rounded-xl bg-secondary' : 'flex-row items-center rounded-2xl bg-secondary'} style={{ minHeight: minHeight(), paddingHorizontal: 12 * nativeDensity().scale, gap: 8 * nativeDensity().scale }}>
    <Icon name="search" size={18} color={token('muted-foreground')} />
    <Input {...inputProps} class={`${props.class ?? 'flex-1 bg-transparent text-foreground'} android:placeholder:text-foreground/70`} style={[{ minHeight: minHeight(), fontSize: fontSize(), placeholderColor: platform.os === 'android' ? undefined : token('muted-foreground'), paddingHorizontal: 0, borderWidth: 0 }, props.style]}
      returnKeyType={props.returnKeyType ?? 'search'} autoCapitalize={props.autoCapitalize ?? 'none'} autoCorrect={props.autoCorrect ?? false} />
    {props.registration}
    <If when={props.value && props.onClear}><Button testID={props.clearTestID} class="items-center justify-center" style={{ width: 44, height: 44 }} accessibilityLabel={t('chat.modelControls.clearSearch')} onPress={props.onClear}><Icon name="close-circle" size={18} color={token('muted-foreground')} /></Button></If>
  </View>;
}
