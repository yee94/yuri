import { Clipboard, computed, platform, safeArea, Scroll, signal, Text, View, type JSX, type TextStyle } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { Button, Menu, MenuButton, MenuItem } from 'nsh/base';
import { nativeAppearance, nativeChatTextStyle } from './appearance';
import { chatPressFeedback } from './chat-haptics';
import { Icon } from './Icon';
import { t } from './i18n';
import { createActive, createTimeout } from './kit';
import { navigationIconActionClass } from './navigation-actions';
import { NativeSheet } from './native-sheet';
import { desktopGlassDividerColor, desktopGlassHoverFill, desktopGlassPopoverStyle } from './desktop-theme';
import {
  DESKTOP_CLOSE_ACTIVE_STYLE,
  DESKTOP_ICON_SPRING_ACTIVE_STYLE,
  DesktopConfirmPop,
  desktopCloseButtonHoverStyle,
  desktopIconSpringHoverStyle,
  desktopSpringTransition,
} from './desktop-motion';
import type { IconName } from '../ui/src/components/icon/icons';
import yuriDark from '../ui/src/lib/theme/themes/yuri-2-dark.json';
import yuriLight from '../ui/src/lib/theme/themes/yuri-2-light.json';
import type { Theme } from '../ui/src/types/theme';

export const inspectorPalette = computed(() => {
  const variant = colorScheme();
  const { status, syntax }: Theme['colors'] = (nativeAppearance.current()?.webTheme?.[variant] ?? (variant === 'dark' ? yuriDark : yuriLight)).colors;
  return {
    error: status.error, errorBg: status.errorBackground, success: status.success, successBg: status.successBackground,
    warning: status.warning, warningBg: status.warningBackground,
    syntaxString: syntax.base.string, syntaxNumber: syntax.base.number,
    syntaxBoolean: syntax.tokens?.boolean ?? syntax.base.number, syntaxNull: syntax.tokens?.null ?? syntax.base.number,
    syntaxProperty: syntax.tokens?.variableProperty ?? syntax.base.variable,
  };
});

export const inspectorMicroCodeStyle = (): TextStyle => ({ fontFamily: nativeChatTextStyle('code').fontFamily, fontSize: 11, lineHeight: 15 });
export const inspectorCodeTextStyle = (baseLineHeight = 20): TextStyle => {
  const base = nativeChatTextStyle('code');
  return { ...base, lineHeight: baseLineHeight * (base.fontSize ?? 13) / 13 };
};

export function createInspectorCopy<K extends string>(canCopy: () => boolean) {
  const copied = signal<K | null>(null), active = createActive(canCopy, false), timer = createTimeout();
  return {
    copied, reset() { timer.clear(); copied.set(null); },
    async copy(kind: K, text: string) {
      if (!active() || !text.trim()) return;
      chatPressFeedback();
      try {
        await Clipboard.writeText(text);
        if (active()) { copied.set(kind); timer.schedule(() => copied.set(null), 1400); }
      } catch { /* Native selection remains available as fallback. */ }
    },
  };
}

export type InspectorAction = { id: string; label: string; checked?: boolean; select: () => void };
const actionClass = () => navigationIconActionClass('sheet');
const systemMenu = platform.os === 'android' || (platform.os === 'ios' && Number.parseInt(platform.version, 10) > 0);

export function InspectorSheet(props: {
  prefix: string; open: boolean; mounted: boolean; icon: IconName; title: string;
  headerGapClass?: string; headerExtra?: JSX.Element; actions: readonly InspectorAction[];
  optionsCopied?: boolean; outputCopied: boolean; hasOutput: boolean; error?: string;
  current: () => boolean; onCopyOutput: () => void; onOpenChange: (open: boolean) => void; onClose: () => void; children?: JSX.Element;
}) {
  const desktop = platform.desktop;
  const optionsID = () => `${props.prefix}-options`;
  const selectAction = (id: string) => { if (props.current() && props.open) props.actions.find(item => item.id === id)?.select(); };
  const optionsIcon = () => <Icon name={props.optionsCopied ? 'check' : 'more-2'} size={desktop ? 15 : 18} color={props.optionsCopied ? inspectorPalette().success : (desktop ? token('muted-foreground') : undefined)} />;
  const desktopActionClass = () => desktop ? 'h-7 w-7 shrink-0 items-center justify-center rounded-md disabled:opacity-40' : actionClass();
  return <If when={props.mounted}>
    <NativeSheet testID={`${props.prefix}-sheet`} open={props.open} closeOnSwipe closeOnBackdropPress closeOnEscape detents={[.72, .98]} viewportDetents popupClass={desktop ? undefined : 'bg-background rounded-t-3xl'} onOpenChange={e => props.onOpenChange(e.open)} onClose={props.onClose}>
      <View
        testID={`${props.prefix}-header`}
        class={desktop ? 'flex-row shrink-0 items-center gap-2 px-4 py-3' : 'flex-row shrink-0 items-center gap-2 px-4 pb-2'}
        style={desktop ? { borderBottomWidth: 0.5, borderBottomColor: desktopGlassDividerColor() } : undefined}
      >
        <Icon name={props.icon} size={desktop ? 15 : 16} color={token('muted-foreground')} />
        <View class={`flex-1 min-w-0 flex-row items-center ${props.headerGapClass ?? 'gap-1.5'}`}>
          <Text class={desktop ? 'text-sm text-foreground font-medium' : 'text-foreground font-medium'} style={{ flexShrink: 1, numberOfLines: 1 }}>{props.title}</Text>
          {props.headerExtra}
        </View>
        <If when={props.actions.length > 0}>
          {systemMenu
            ? <MenuButton testID={optionsID()} class={desktopActionClass()} disabled={!props.current()} accessibilityLabel={t('mobile.projects.menu.label')} items={props.actions.map(({ id, label, checked }) => ({ id, label, checked }))} onSelect={({ id }) => selectAction(id)}>{optionsIcon()}</MenuButton>
            : <Menu placement="bottom" align="end" offset={6} popupClass={desktop ? 'min-w-40 p-1' : 'min-w-40 rounded-xl border border-border bg-card p-1'} popupStyle={desktop ? desktopGlassPopoverStyle(12) : undefined} trigger={<Button testID={optionsID()} class={desktopActionClass()} hoverStyle={desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined} disabled={!props.current()} accessibilityLabel={t('mobile.projects.menu.label')}>{optionsIcon()}</Button>}>
                <Each of={props.actions} key={i => i.id}>{item => <MenuItem testID={`${optionsID()}-${item().id}`} checked={item().checked} class={desktop ? 'min-h-8 flex-row items-center gap-2 rounded-lg px-2.5' : 'min-h-11 flex-row items-center gap-2 rounded-lg px-3 active:bg-accent'} hoverStyle={desktop ? { backgroundColor: desktopGlassHoverFill() } : undefined} onSelect={() => selectAction(item().id)}><Text class={desktop ? 'text-xs text-card-foreground' : 'text-sm text-card-foreground'}>{item().label}</Text><If when={item().checked === true}><Icon name="check" size={desktop ? 13 : 14} /></If></MenuItem>}</Each>
              </Menu>}
        </If>
        <Button
          testID={`${props.prefix}-copy-output`}
          class={desktopActionClass()}
          style={desktop ? desktopSpringTransition() : undefined}
          hoverStyle={desktop ? desktopIconSpringHoverStyle(desktopGlassHoverFill()) : undefined}
          activeStyle={desktop ? DESKTOP_ICON_SPRING_ACTIVE_STYLE : undefined}
          disabled={!props.current() || !props.hasOutput}
          accessibilityLabel={t(props.outputCopied ? 'chat.toolPart.copiedOutput' : 'chat.toolPart.copyOutput')}
          onPress={props.onCopyOutput}
        >
          <If
            when={desktop}
            else={<Icon name={props.outputCopied ? 'check' : 'file-copy'} size={18} color={props.outputCopied ? inspectorPalette().success : undefined} />}
          >
            <DesktopConfirmPop active={() => !!props.outputCopied}>
              <Icon name={props.outputCopied ? 'check' : 'file-copy'} size={14} color={props.outputCopied ? inspectorPalette().success : token('muted-foreground')} />
            </DesktopConfirmPop>
          </If>
        </Button>
        <Button
          testID={`${props.prefix}-close`}
          class={desktopActionClass()}
          style={desktop ? desktopSpringTransition() : undefined}
          hoverStyle={desktop ? desktopCloseButtonHoverStyle(true) : undefined}
          activeStyle={desktop ? DESKTOP_CLOSE_ACTIVE_STYLE : undefined}
          accessibilityLabel={t('mobile.surface.closeAria')}
          onPress={() => props.onOpenChange(false)}
        >
          <Icon name="close" size={desktop ? 15 : 18} />
        </Button>
      </View>
      <If when={props.open}>
        <Scroll testID={`${props.prefix}-scroll`} class="flex-1" contentClass="px-4 pt-1 gap-2.5" contentStyle={{ paddingBottom: 24 + safeArea().bottom }} keyboardShouldPersistTaps="handled">
          <If when={!!props.error}>
            <View testID={`${props.prefix}-error`} class="rounded-xl px-3 py-2.5 flex-row items-start gap-2" style={{ backgroundColor: inspectorPalette().errorBg }}>
              <View style={{ paddingTop: 2 }}><Icon name="alert" size={14} color={inspectorPalette().error} /></View>
              <View selectable class="flex-1 min-w-0"><Text style={{ ...nativeChatTextStyle('meta'), color: inspectorPalette().error }}>{props.error}</Text></View>
            </View>
          </If>
          {props.children}
        </Scroll>
      </If>
    </NativeSheet>
  </If>;
}
