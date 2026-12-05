import { colorScheme, computed, effect, platform, reduceMotion, safeArea, Scroll, signal, Text, token, View, windowSize, type JSX, type ScrollEvent, type ViewRef, type ViewStyle } from 'nsh';
import { Button, MenuButton, Popover, type ButtonProps } from 'nsh/base';
import { Icon } from './Icon';
import { androidFloatingSurface, androidMenuSurface } from './glass-surface';
import { t } from './i18n';
import { projectHomeControl } from './projects-presentation';
import type { IconName } from '../ui/src/components/icon/icons';

import { mobileTabHeader, mobileTabHeaderMotion, mobileTabHeaderProgress } from '../ui/src/mobile/mobileTabHeaderGeometry';
import { headerFadeGradient, headerFadeMask, outerHeaderActionSize, outerHeaderHeight } from './outer-header-core';
import { nativeControlScale } from './native-density';

/** One writer per page; feed `onScroll` from the page's scroll container. */
export function createOuterHeaderCollapse() {
  const progress = signal(0);
  return {
    progress,
    reset() { progress.set(0); },
    onScroll(event: ScrollEvent) {
      const next = mobileTabHeaderProgress(event.offset.y);
      if (next !== progress()) progress.set(next);
    },
  };
}

export type OuterHeaderCollapse = ReturnType<typeof createOuterHeaderCollapse>;

/** Page-background fade: `maskImage` on iOS/web; Android ignores it, so the same stops are painted as a gradient. */
export function headerFadeStyle(total: number, safeTop = 0, fadeColor?: string, solidSafeTop = false): ViewStyle {
  const color = fadeColor ?? String(token('background'));
  return platform.os === 'android' ? { backgroundImage: headerFadeGradient(color, total, safeTop, solidSafeTop) } : { backgroundColor: color, maskImage: headerFadeMask(total, safeTop) };
}

type HeaderMenu = {
  label: string;
  testID: string;
  active: boolean;
  options: readonly { testID: string; label: string; accessibilityLabel?: string; icon: IconName; symbol: string; selected?: boolean; disabled?: boolean; onSelect: () => void }[];
};

const headerActionClass = 'rounded-full items-center justify-center';
const headerActionFrame = { width: outerHeaderActionSize, height: outerHeaderActionSize };
const headerMenuGap = 4 * nativeControlScale;

function headerActionStyle(inverse = false): ViewStyle {
  const tint = inverse ? token('foreground') : undefined;
  if (platform.os === 'android') return androidFloatingSurface(tint);
  const systemGlass = platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  if (systemGlass && !inverse) return { glassEffect: 'regular' };
  const fallback = projectHomeControl(colorScheme() === 'dark', tint);
  return systemGlass ? { glassEffect: 'regular', glassTintColor: String(fallback.backgroundColor) } : fallback;
}

export function OuterHeaderAction(props: Pick<ButtonProps, 'testID' | 'accessibilityLabel' | 'disabled' | 'onPress' | 'children'>) {
  return <Button testID={props.testID} accessibilityLabel={props.accessibilityLabel} disabled={props.disabled} onPress={props.onPress}
    class={`${headerActionClass} disabled:opacity-40`} style={{ ...headerActionFrame, ...headerActionStyle() }}>{props.children}</Button>;
}

export function OuterHeaderAddMenu(props: { menu: HeaderMenu }) {
  return <OuterHeaderMenu menu={props.menu} align="end" triggerClass={`${headerActionClass} focus-visible:ring-2 focus-visible:ring-ring`}
    triggerStyle={{ ...headerActionFrame, ...headerActionStyle(true), opacity: props.menu.active ? 1 : .4 }}
    renderTrigger={(open, duration) => <View style={{ transform: [{ rotate: open ? '45deg' : '0deg' }], transitionProperty: 'transform', transitionDuration: duration, transitionTimingFunction: 'ease-out' }}><Icon name="add" size={20} color={token('background')} /></View>} />;
}

function OuterHeaderMenu(props: { menu: HeaderMenu; align?: 'start' | 'end'; triggerClass?: string; triggerStyle?: ViewStyle; renderTrigger: (open: boolean, duration: number) => JSX.Element }) {
  const triggerClass = () => props.triggerClass ?? 'max-w-full flex-row items-center gap-1.5 focus-visible:ring-2 focus-visible:ring-ring';
  // The headless phone reports iOS 0.0 and has no system menu presenter.
  if (platform.os === 'ios' && Number.parseInt(platform.version, 10) > 0) {
    return <MenuButton testID={props.menu.testID} disabled={!props.menu.active} accessibilityLabel={props.menu.label}
      class={`self-start ${triggerClass()}`} style={props.triggerStyle}
      items={props.menu.options.map(option => ({ id: option.testID, label: option.label, icon: option.symbol, checked: option.selected, disabled: option.disabled }))}
      onSelect={({ id }) => {
        if (!props.menu.active) return;
        const option = props.menu.options.find(item => item.testID === id);
        if (option && !option.disabled) option.onSelect();
      }}>
      {props.renderTrigger(false, 0)}
    </MenuButton>;
  }
  const open = signal(false);
  let trigger: ViewRef | null = null;
  const optionRefs = new Map<number, ViewRef>();
  let initialIndex = 0;
  effect(() => { if (!props.menu.active) open.set(false); });
  const motion = () => reduceMotion() ? 0 : 150;
  const dark = () => colorScheme() === 'dark';
  const popupEdge = () => dark() ? 'rgb(255 255 255 / 0.18)' : 'rgb(255 255 255 / 0.6)';
  const available = () => Math.max(48, windowSize().height - safeArea().top - safeArea().bottom - 92);
  function moveFocus(index: number, direction = 1) {
    const options = props.menu.options;
    for (let step = 0; step < options.length; step++) {
      const candidate = (index + direction * step + options.length) % options.length;
      if (!options[candidate]?.disabled) { optionRefs.get(candidate)?.focus(); return; }
    }
  }
  return <Popover open={open() && props.menu.active} placement="bottom" align={props.align ?? 'start'} offset={4} margin={8}
    class="self-start max-w-full" popupClass={platform.os === 'android' ? 'min-w-44 gap-1 rounded-xl p-1' : 'min-w-44 gap-1 rounded-xl bg-card/50 p-1'}
    popupStyle={{
      ...(platform.os === 'android' ? androidMenuSurface() : {
        backdropFilter: 'blur(20px)',
        boxShadow: `0 0 0 1px ${token('border')}, 0 2px 4px -1px rgb(0 0 0 / ${dark() ? '0.18' : '0.06'}), 0 8px 20px -6px rgb(0 0 0 / ${dark() ? '0.28' : '0.12'}), inset 0 1px 0 ${popupEdge()}`,
      }),
      transformOrigin: props.align === 'end' ? 'top right' : 'top left', transitionProperty: 'opacity, transform', transitionDuration: motion(), transitionTimingFunction: 'ease-out',
    }}
    popupStartingClass="opacity-0 scale-95" popupEndingClass="opacity-0 scale-95"
    onOpenChange={event => { initialIndex = 0; open.set(event.open && props.menu.active); }}
    onOpen={() => moveFocus(initialIndex, initialIndex === 0 ? 1 : -1)} onClose={() => { if (props.menu.active && !open()) trigger?.focus(); }}
    trigger={<View ref={node => { trigger = node; }} testID={props.menu.testID} role="button" accessibilityLabel={props.menu.label}
      accessibilityState={{ expanded: open(), disabled: !props.menu.active }} focusable={props.menu.active} captureKeys={['down', 'up']}
      onKeyDown={event => {
        if (!props.menu.active || open() || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
        initialIndex = event.key === 'ArrowDown' ? 0 : props.menu.options.length - 1;
        open.set(true);
      }} class={triggerClass()} style={props.triggerStyle}>
      {props.renderTrigger(open(), motion())}
    </View>}>
    <Scroll role="menu" contentStyle={{ gap: headerMenuGap }} style={{ height: Math.max(0, Math.min(available(), props.menu.options.length * (44 * nativeControlScale + headerMenuGap) - headerMenuGap)) }}>
      <Each of={props.menu.options} key={option => option.testID}>{(option, index) =>
        <View ref={node => { optionRefs.set(index(), node); }} testID={option().testID} role="menuitem" accessibilityLabel={option().accessibilityLabel}
          accessibilityState={{ selected: option().selected, disabled: option().disabled }} disabled={option().disabled} focusable={!option().disabled}
           class="flex-row items-center gap-2 rounded-lg px-2 py-1 selected:bg-accent focus-visible:ring-2 focus-visible:ring-ring active:bg-accent disabled:opacity-50" style={{ minHeight: 44 * nativeControlScale }}
          captureKeys={['down', 'up', 'home', 'end']} onKeyDown={event => {
            switch (event.key) {
              case 'ArrowDown': moveFocus(index() + 1); break;
              case 'ArrowUp': moveFocus(index() - 1, -1); break;
              case 'Home': moveFocus(0); break;
              case 'End': moveFocus(props.menu.options.length - 1, -1); break;
            }
          }} onPress={() => { if (props.menu.active && !option().disabled) { open.set(false); option().onSelect(); } }}>
          <Icon name={option().icon} color={token('muted-foreground')} size={16} />
          <Text class={option().selected ? 'flex-1 text-sm text-accent-foreground' : 'flex-1 text-sm text-card-foreground'} style={{ numberOfLines: 1 }}>{option().label}</Text>
          <If when={option().selected}><Icon name="check" color={token('muted-foreground')} size={16} /></If>
        </View>}
      </Each>
    </Scroll>
  </Popover>;
}

const headerTitleStyle = (fontSize: number = mobileTabHeader.titleSize) => ({
  numberOfLines: 1,
  fontSize,
  lineHeight: fontSize * mobileTabHeader.titleLineHeight,
  letterSpacing: fontSize * mobileTabHeader.titleTracking,
});

function OuterHeaderTitleMenu(props: { title: string; menu: HeaderMenu; titleSize?: number }) {
  return <OuterHeaderMenu menu={props.menu} renderTrigger={(open, duration) => <>
    <Text class="shrink font-semibold text-foreground" style={headerTitleStyle(props.titleSize)}>{props.title}</Text>
    <View style={{ transform: [{ rotate: open ? '180deg' : '0deg' }], transitionProperty: 'transform', transitionDuration: duration, transitionTimingFunction: 'ease-out' }}>
      <Icon name="arrow-down-s" color={token('muted-foreground')} size={(props.titleSize ?? mobileTabHeader.titleSize) * .6} />
    </View>
  </>} />;
}

/**
 * Fixed (non-scrolling) page header with no background or border. Render it as a sibling above the page's
 * scroll container, never inside it. The title and the action cluster shrink as the page scrolls.
 * The scroll container overlaps the full header height and uses outerHeaderContentTop for its initial padding.
 */
export function OuterHeader(props: { title: string; titleSize?: number; titleMenu?: HeaderMenu; collapse: OuterHeaderCollapse; topInset?: number; fadeColor?: string; solidSafeTop?: boolean; children?: JSX.Element }) {
  const motion = computed(() => mobileTabHeaderMotion(props.collapse.progress(), reduceMotion()));
  const topInset = () => props.topInset ?? 0;
  const fadeHeight = () => topInset() + mobileTabHeader.fadeHeight;
  return <View testID="outer-header" style={{ height: outerHeaderHeight(topInset()), paddingTop: topInset() + mobileTabHeader.topPadding, zIndex: 2, pointerEvents: 'box-none' }}>
    <View testID="outer-header-fade" accessible={false} accessibilityElementsHidden style={{
      position: 'absolute', top: 0, left: 0, right: 0, height: fadeHeight(), pointerEvents: 'none',
      opacity: motion().progress,
      ...headerFadeStyle(fadeHeight(), topInset(), props.fadeColor, props.solidSafeTop),
    }} />
    <View testID="outer-header-row" class="flex-row items-center" style={{ height: outerHeaderActionSize, transform: [{ translateY: motion().translateY }], paddingHorizontal: mobileTabHeader.inlinePadding, gap: mobileTabHeader.titleGap, pointerEvents: 'box-none' }}>
      <View testID="outer-header-title" class="flex-1 min-w-0 flex-col items-start" style={{ transform: [{ scale: motion().titleScale }], transformOrigin: 'left center' }}>
        <If when={props.titleMenu} else={<Text role="header" class="max-w-full font-semibold text-foreground" style={headerTitleStyle(props.titleSize)}>{props.title}</Text>}>
          {menu => <OuterHeaderTitleMenu title={props.title} titleSize={props.titleSize} menu={menu()} />}
        </If>
      </View>
      <View testID="outer-header-actions" class="flex-row items-center" style={{ gap: mobileTabHeader.actionGap, transform: [{ scale: motion().actionsScale }], transformOrigin: 'right center' }}>{props.children}</View>
    </View>
  </View>;
}

/** Scroll containers under an overlaying OuterHeader: start at the page top, keep first content below the header. */
export const outerHeaderOverlap = (topInset?: number) => ({ marginTop: -outerHeaderHeight(topInset) });
