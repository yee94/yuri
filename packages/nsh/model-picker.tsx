import { platform, Text, View, type ViewStyle } from 'nsh';
import { Button, Popover } from 'nsh/base';
import { getProviderModelDisplayName } from '../ui/src/lib/modelDisplay';
import { nativeDensity } from './appearance';
import { catalogHydrationRevision, stableCatalogScope } from './catalog-persistence';
import { NativeModelLogo } from './chat-identity';
import { ChatModels, type ControlledModelPickerSource } from './chat-models';
import { compactVariantLabel, variantLabel, type ModelRef } from './chat-models-helpers';
import {
  DESKTOP_GLASS_POPOVER_FADE_CLASS,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopGlassPopoverStyle,
} from './desktop-theme';
import { Icon } from './Icon';
import { t } from './i18n';
import { createStore } from './kit';
import type { Row } from './model';
import { createModelPickerSheet } from './model-picker-presentation';
import { NativeSheet } from './native-sheet';
import { peekNewSessionProviders } from './new-session-selection';
import { SettingsValue, settingsCanvasStyle, settingsPalette, settingsRowGeometry, settingsType } from './settings-controls';
import { app, type captureHostRequest } from './state';

const isDesktop = () => platform?.desktop === true;

function resolveModelPickerDisplayName(
  selected: ModelRef,
  providers: readonly Row[],
  emptyLabel: string,
): string {
  if (!selected.modelID) return emptyLabel;
  const provider = providers.find(p => p.id === selected.providerID);
  if (provider) return getProviderModelDisplayName(provider, selected.modelID) || selected.modelID;
  return selected.providerID ? `${selected.providerID}/${selected.modelID}` : selected.modelID;
}

export type ModelPickerProps = {
  /** Currently selected model reference. */
  value: ModelRef;
  /** Called when the user selects a model (or clears it when `allowClear` is enabled). */
  onChange: (next: ModelRef) => void | Promise<void>;
  /** Optional directory scope for provider catalog resolution. */
  directory?: string;
  /** Optional externally-managed provider catalog; falls back to the shared catalog cache & Host read when omitted. */
  providers?: Row[];
  providersReady?: boolean;
  loading?: boolean;
  error?: string;
  partial?: boolean;
  reload?: () => void | Promise<void>;
  /** Optional owning Host lifetime fence and request function. */
  current?: () => boolean;
  request?: ReturnType<typeof captureHostRequest>;
  disabled?: boolean;
  /** Whether to show thinking-mode variants inside the picker and on the trigger (default: true). */
  showVariants?: boolean;
  /** Allow clearing the selection back to empty/default (default: false). */
  allowClear?: boolean;
  /** Placeholder shown when no model is selected and as the clear-row label. */
  emptyLabel?: string;
  required?: boolean;
  /** Explicitly choosing the inherited default satisfies a required field. */
  inherited?: boolean;
  accessibilityLabel?: string;
  testID?: string;
  sheetTestID?: string;
  /** Popover placement & alignment on desktop (default: bottom / end). */
  placement?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  /** Whether selecting a model records it in recentModels (default: true). */
  rememberRecent?: boolean;
  onOpenProviders?: () => void;
  /** Stretch trigger across its container (useful in stacked mobile rows). */
  fullWidth?: boolean;
  triggerStyle?: ViewStyle;
};

/** SettingsRow footer. Let the hint use the trigger's bottom inset without changing its alignment. */
export function ModelPickerValidation(props: { visible: boolean; testID: string }) {
  const inset = () => isDesktop() ? 2 : 5;
  return (
    <If when={props.visible}>
      <Text testID={props.testID} role="alert" style={{ ...settingsType('helper'), color: settingsPalette().attentionText,
        textAlign: 'right', marginTop: -settingsRowGeometry().gap - inset(), marginBottom: inset() - 4 }}>
        {t('chat.modelControls.selectionRequired')}
      </Text>
    </If>
  );
}

/** Unified reusable model picker backed by the Session `ChatModels` panel on both desktop and mobile. */
export function ModelPicker(props: ModelPickerProps) {
  const [st, setSt] = createStore({ open: false, mounted: false, ready: false });
  const close = () => setSt('open', false);
  const sheet = createModelPickerSheet(close, platform.os === 'android');
  const requested = () => st.open() && !props.disabled;
  const openPicker = () => {
    if (props.disabled || (props.current && !props.current())) return;
    if (!isDesktop()) sheet.reset();
    setSt({ mounted: true, ready: isDesktop(), open: true });
    void props.reload?.();
  };

  const emptyLabel = () => props.emptyLabel ?? t('settings.agents.modelSelector.notSelected');
  const resolvedProviders = (): Row[] => {
    if (props.providers !== undefined) return props.providers;
    catalogHydrationRevision();
    const scope = stableCatalogScope(app.connection?.()) ?? (app.runtimeScope() ? JSON.stringify(app.runtimeScope()) : undefined);
    return peekNewSessionProviders(props.directory ?? '', scope);
  };
  const unselected = () => !!props.required && !props.inherited && !props.value.modelID;
  const displayName = () => resolveModelPickerDisplayName(props.value, resolvedProviders(), unselected() ? t('chat.modelControls.selectModel') : emptyLabel());
  const showVariants = () => props.showVariants !== false;
  const desktopVariantText = () => (showVariants() && props.value.modelID ? compactVariantLabel(props.value.variant) : '');
  const mobileVariantText = () => (showVariants() && props.value.modelID ? variantLabel(props.value.variant, t('chat.modelControls.default')) : '');

  const controlledSource: ControlledModelPickerSource = {
    get directory() { return props.directory ?? ''; },
    selected: () => props.value,
    ...(props.providers !== undefined ? { providers: () => props.providers! } : {}),
    ...(props.providersReady !== undefined ? { providersReady: () => props.providersReady! } : {}),
    ...(props.loading !== undefined ? { loading: () => props.loading! } : {}),
    ...(props.error !== undefined ? { error: () => props.error! } : {}),
    ...(props.partial !== undefined ? { partial: () => props.partial! } : {}),
    ...(props.reload ? { reload: props.reload } : {}),
    ...(props.current ? { current: props.current } : {}),
    ...(props.request ? { request: props.request } : {}),
    onSelect: next => props.onChange(next),
    get allowClear() { return props.allowClear === true; },
    get clearLabel() { return emptyLabel(); },
    get unselected() { return unselected(); },
    get showVariants() { return showVariants(); },
    get rememberRecent() { return props.rememberRecent !== false; },
  };

  if (isDesktop()) {
    const triggerView = (
      <View
        testID={props.testID}
        role="button"
        disabled={props.disabled}
        accessibilityLabel={props.accessibilityLabel ?? t('chat.modelControls.selectModel')}
        accessibilityState={{ expanded: requested(), disabled: props.disabled }}
        class={props.fullWidth ? 'w-full flex-row items-center min-w-0' : 'shrink flex-row items-center justify-end min-w-0'}
        style={{
          ...nativeDensity().settings.control,
          borderWidth: 1,
          borderColor: 'transparent',
          backgroundColor: requested() ? settingsPalette().rowHover : 'transparent',
          gap: 6,
          opacity: props.disabled ? 0.45 : 1,
          ...(props.fullWidth ? {} : { maxWidth: 280 }),
          ...props.triggerStyle,
        }}
        hoverStyle={props.disabled ? undefined : { backgroundColor: settingsPalette().rowHover }}
        focusStyle={props.disabled ? undefined : { backgroundColor: settingsPalette().rowHover }}
      >
        <If when={!!props.value.modelID}>
          <NativeModelLogo providerID={props.value.providerID} modelID={props.value.modelID} size={15} />
        </If>
        <Text
          class={props.fullWidth ? 'flex-1 min-w-0' : 'shrink min-w-0'}
          style={{
            ...settingsType('label'),
            color: props.value.modelID ? settingsPalette().label : settingsPalette().value,
            numberOfLines: 1,
            textOverflow: 'ellipsis',
          }}
        >
          {displayName()}
        </Text>
        <If when={!!desktopVariantText()}>
          <Text
            class="shrink-0"
            style={{
              ...settingsType('helper'),
              fontWeight: '300',
              color: settingsPalette().secondaryLabel,
              numberOfLines: 1,
            }}
          >
            {desktopVariantText()}
          </Text>
        </If>
        <Icon name="arrow-down-s" size={14} color={settingsPalette().chevron} />
      </View>
    );

    return (
      <View class={props.fullWidth ? 'w-full min-w-0' : 'shrink min-w-0'}>
        <Popover
          open={requested()}
          placement={props.placement ?? 'bottom'}
          align={props.align ?? 'end'}
          offset={6}
          margin={12}
          closeOnEscape
          closeOnPressOutside
          onOpen={() => {
            setSt('ready', true);
          }}
          onClose={() => {
            setSt('ready', false);
          }}
          onOpenChange={event => {
            if (event.open) openPicker();
            else close();
          }}
          popupStyle={{
            ...desktopGlassPopoverStyle(18),
            width: 388,
            height: 390,
            maxWidth: '90%',
            overflow: 'hidden',
            flexDirection: 'column',
            ...DESKTOP_GLASS_POPOVER_TRANSITION,
          }}
          popupStartingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
          popupEndingClass={DESKTOP_GLASS_POPOVER_FADE_CLASS}
          trigger={triggerView}
        >
          <View testID={props.sheetTestID ?? 'model-picker-popover'} style={{ flex: 1, flexDirection: 'column' }}>
            <If when={st.mounted()}>
              <ChatModels
                controlled={controlledSource}
                active={() => requested()}
                embedded
                onOpenProviders={props.onOpenProviders}
                onDone={close}
              />
            </If>
          </View>
        </Popover>
      </View>
    );
  }

  return (
    <View class={props.fullWidth ? 'w-full min-w-0' : 'shrink min-w-0'}>
      <Button
        testID={props.testID}
        class={props.fullWidth ? 'w-full flex-row items-center min-w-0 active:bg-accent focus:bg-accent disabled:opacity-40' : 'shrink flex-row items-center justify-end min-w-0 active:bg-accent focus:bg-accent disabled:opacity-40'}
        style={{ ...nativeDensity().settings.control, gap: 6, ...props.triggerStyle }}
        disabled={props.disabled}
        accessibilityLabel={props.accessibilityLabel ?? t('chat.modelControls.selectModel')}
        onPress={openPicker}
      >
        <If when={!!props.value.modelID}>
          <NativeModelLogo providerID={props.value.providerID} modelID={props.value.modelID} size={16} />
        </If>
        <Text
          class={props.fullWidth ? 'flex-1 min-w-0' : 'shrink min-w-0'}
          style={{
            ...settingsType('label'),
            color: props.value.modelID ? settingsPalette().label : settingsPalette().value,
            numberOfLines: 1,
            textOverflow: 'ellipsis',
          }}
        >
          {displayName()}
        </Text>
        <If when={!!mobileVariantText()}>
          <SettingsValue shrink={false}>{mobileVariantText()}</SettingsValue>
        </If>
        <Icon name="arrow-right-s" size={14} color={settingsPalette().chevron} />
      </Button>
      <NativeSheet
        detent={sheet.detent()}
        onDetentChange={sheet.onDetentChange}
        testID={props.sheetTestID ?? 'model-picker-sheet'}
        open={requested()}
        closeOnSwipe
        closeOnBackdropPress
        closeOnEscape
        detents={[.72, .98]}
        popupStyle={{ ...settingsCanvasStyle(), height: sheet.native ? undefined : sheet.height() }}
        onOpen={() => setSt('ready', true)}
        onOpenChange={e => {
          if (e.open) openPicker();
          else close();
        }}
        onClose={() => setSt({ ready: false, ...(st.open() ? {} : { mounted: false }) })}
      >
        <If when={st.mounted()}>
          <ChatModels
            controlled={controlledSource}
            active={() => requested() && st.ready()}
            embedded
            sheet={sheet}
            onOpenProviders={props.onOpenProviders}
            onDone={close}
          />
        </If>
      </NativeSheet>
    </View>
  );
}
