import { platform, Text, View, type JSX } from 'nsh';
import { token } from './appearance-colors';
import { Button, Input } from 'nsh/base';
import type { IconName } from '../ui/src/components/icon/icons';
import { androidFlatSurface } from './glass-surface';
import { Icon } from './Icon';

const isBlockingDesktop = () => platform?.desktop === true;
const isBlockingAndroid = () => platform?.os === 'android';

// Same two-layer surface hierarchy as NativeTurnChangesCard: a quiet tray and a lighter list inside it.
export const blockingCardLayer = (percent: number) =>
  `color-mix(in srgb, ${token('foreground')} ${percent}%, ${token('background')})`;

export const blockingCardRowClass = (desktop = isBlockingDesktop()) =>
  desktop
    ? 'w-full min-h-8 px-2.5 py-1.5 flex-row items-center gap-2'
    : 'w-full min-h-11 px-3 py-2 flex-row items-center gap-2.5';

export const blockingCardRowHighlight = () => ({ backgroundColor: token('accent') });

export function BlockingCardSeparator(props: { inset?: number }) {
  return (
    <View
      class="absolute right-0 top-0"
      style={{ backgroundColor: `color-mix(in srgb, ${token('border')} 60%, transparent)`, left: props.inset ?? 12, height: 0.5, pointerEvents: 'none' }}
    />
  );
}

/** Shared outer tray shared by QuestionCard and PermissionCard. */
export function BlockingCardFrame(props: { testID: string; children: JSX.Element }) {
  const desktop = isBlockingDesktop();
  const android = isBlockingAndroid();
  return (
    <View testID={props.testID} class="w-full pb-2">
      <View
        class="p-1.5"
        style={{
          borderRadius: desktop ? 14 : 22,
          ...(android ? androidFlatSurface(token('card')) : { backgroundColor: blockingCardLayer(5.5) }),
        }}
      >
        {props.children}
      </View>
    </View>
  );
}

/** Shared compact header row: icon + muted caption + optional trailing slot (steps/copy/tool badge). */
export function BlockingCardHeader(props: {
  icon: IconName;
  iconColor?: string;
  caption: string;
  captionTestID?: string;
  trailing?: JSX.Element;
}) {
  return (
    <View class="min-h-9 pl-2.5 pr-1 flex-row items-center gap-2">
      <Icon name={props.icon} size={14} color={props.iconColor ?? String(token('muted-foreground'))} />
      <Text
        testID={props.captionTestID}
        class="flex-1 min-w-0 text-xs font-semibold"
        style={{ color: token('muted-foreground'), numberOfLines: 1 }}
      >
        {props.caption}
      </Text>
      {props.trailing}
    </View>
  );
}

/** Shared primary prompt / description line sitting directly above the inner card surface. */
export function BlockingCardPrompt(props: { testID?: string; text: string }) {
  const desktop = isBlockingDesktop();
  return (
    <Text
      testID={props.testID}
      class={
          desktop
          ? 'px-2.5 pt-0.5 pb-2 text-xs font-semibold'
          : 'px-2.5 pt-0.5 pb-2 text-sm font-semibold'
      } style={{ color: token('foreground') }}
    >
      {props.text}
    </Text>
  );
}

/** Shared inner lighter surface that groups options, previews, metadata, and inline input rows. */
export function BlockingCardSurface(props: { children: JSX.Element }) {
  const desktop = isBlockingDesktop();
  const android = isBlockingAndroid();
  return (
    <View
      class={desktop ? 'overflow-hidden rounded-xl' : 'overflow-hidden rounded-2xl'}
      style={{ backgroundColor: android ? token('background') : blockingCardLayer(1) }}
    >
      {props.children}
    </View>
  );
}

/** Shared expandable inline input row used by QuestionCard ("Other…") and PermissionCard ("Add a note…"). */
export function BlockingCardInlineInputRow(props: {
  expanded: boolean;
  separated: boolean;
  separatorInset?: number;
  toggleTestID: string;
  inputTestID: string;
  toggleLabel: string;
  placeholder: string;
  value: string;
  disabled: boolean;
  onOpen: () => void;
  onChange: (value: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onCompositionChange?: (composing: boolean) => void;
}) {
  const desktop = isBlockingDesktop();
  const row = blockingCardRowClass(desktop);
  const inset = props.separatorInset ?? 12;

  return (
    <If
      when={props.expanded}
      else={
        <Button
          testID={props.toggleTestID}
          class={`${row} disabled:opacity-60`}
          hoverStyle={desktop ? blockingCardRowHighlight() : undefined}
          activeStyle={blockingCardRowHighlight()}
          disabled={props.disabled}
          onPress={props.onOpen}
        >
          <If when={props.separated}><BlockingCardSeparator inset={inset} /></If>
          <View class="w-5 items-center">
            <Icon name="edit" size={14} color={String(token('muted-foreground'))} />
          </View>
          <Text class={desktop ? 'text-xs' : 'text-sm'} style={{ color: token('muted-foreground') }}>
            {props.toggleLabel}
          </Text>
        </Button>
      }
    >
      <View class={row}>
        <If when={props.separated}><BlockingCardSeparator inset={inset} /></If>
        <View class="w-5 items-center">
          <Icon name="edit" size={14} color={String(token('foreground'))} />
        </View>
        <Input
          testID={props.inputTestID}
          class={
            desktop
              ? 'flex-1 min-w-0 text-xs'
              : 'flex-1 min-w-0 text-sm android:placeholder:text-foreground/70'
          } style={{ color: token('foreground') }}
          multiline
          autoFocus
          value={props.value}
          disabled={props.disabled}
          onFocus={props.onFocus}
          onBlur={props.onBlur}
          onCompositionChange={props.onCompositionChange ? e => props.onCompositionChange?.(e.composing) : undefined}
          onChange={e => props.onChange(e.value)}
          placeholder={props.placeholder}
          accessibilityLabel={props.placeholder}
        />
      </View>
    </If>
  );
}

/** Shared failure notice directly below the inner card surface. */
export function BlockingCardFailure(props: { testID: string; message: string; destructive?: boolean }) {
  return (
    <If when={!!props.message}>
      <Text
        testID={props.testID}
        class="px-2.5 pt-2 text-xs" style={{ color: props.destructive ? token('destructive') : token('muted-foreground') }}
      >
        {props.message}
      </Text>
    </If>
  );
}

/** Shared bottom capsule action bar. */
export function BlockingCardFooter(props: { leading?: JSX.Element; children: JSX.Element }) {
  return (
    <View
      class={
        props.leading
          ? 'flex-row items-center gap-2 pl-2.5 pr-0.5 pt-1'
          : 'flex-row flex-wrap items-center justify-end gap-2 pl-2.5 pr-0.5 pt-1'
      }
    >
      {props.leading}
      {props.children}
    </View>
  );
}
