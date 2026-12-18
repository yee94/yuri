import { colorScheme, computed, effect, host, nativeComponent, platform, reduceMotion, safeArea, Scroll, signal, Text, token, View, windowSize, type JSX, type ScrollEvent, type ViewRef, type ViewStyle } from 'nsh';
import { Button, MenuButton, Popover, type ButtonProps } from 'nsh/base';
import { Icon } from './Icon';
import { androidFloatingSurface, androidMenuMorph, androidMenuSurface, androidGlass, androidGlassMotion, androidHeaderBlur } from './glass-surface';
import { projectHomeControl } from './projects-presentation';
import type { IconName } from '../ui/src/components/icon/icons';
import { mobileTabHeader, mobileTabHeaderMotion, mobileTabHeaderProgress } from '../ui/src/mobile/mobileTabHeaderGeometry';
import { headerFadeGradient, headerFadeMask, outerHeaderActionSize, outerHeaderHeight } from './outer-header-core';
import { nativeControlScale } from './native-density';
import { mobilePressActiveStyle, mobilePressTransition } from './mobile-press-motion';
import { DESKTOP_GLASS_POPOVER_FADE_CLASS, DESKTOP_GLASS_POPOVER_TRANSITION, desktopGlassPopoverStyle } from './desktop-theme';

/** One writer per page; feed `onScroll` from the page's scroll container. */
export function createOuterHeaderCollapse() {
  const progress = signal(0);
  return { progress, reset: () => progress.set(0), onScroll(e: ScrollEvent) { const next = mobileTabHeaderProgress(e.offset.y); if (next !== progress()) progress.set(next); } };
}
export type OuterHeaderCollapse = ReturnType<typeof createOuterHeaderCollapse>;

/** Page-background fade: `maskImage` on iOS/macOS/web; Android/Windows/Linux ignore it, so the same stops are painted as a gradient. */
export const headerFadeStyle = (total: number, safeTop = 0, fadeColor?: string, solidSafeTop = false): ViewStyle => {
  const color = fadeColor ?? String(token('background'));
  const supportsMaskImage = platform.os === 'ios' || platform.os === 'macos' || platform.os === 'web';
  if (supportsMaskImage) return { backgroundColor: color, maskImage: headerFadeMask(total, safeTop) };
  // The native decoration suppresses this fallback only after the OEM toolbar blur succeeds.
  return { backgroundImage: headerFadeGradient(color, total, safeTop, solidSafeTop),
    ...(platform.os === 'android' && androidHeaderBlur() ? { glassEffect: 'clear' as const } : {}) };
};

type HeaderMenu = { label: string; testID: string; active: boolean; options: readonly { testID: string; label: string; accessibilityLabel?: string; icon: IconName; symbol: string; selected?: boolean; disabled?: boolean; onSelect: () => void }[] };
const headerActionClass = 'rounded-full items-center justify-center', headerActionFrame = { width: outerHeaderActionSize, height: outerHeaderActionSize }, headerMenuGap = 4 * nativeControlScale;
const headerTitleStyle = (fontSize: number = mobileTabHeader.titleSize) => ({ numberOfLines: 1, fontSize, lineHeight: fontSize * mobileTabHeader.titleLineHeight, letterSpacing: fontSize * mobileTabHeader.titleTracking });

function headerActionStyle(inverse = false): ViewStyle {
  const tint = inverse ? token('foreground') : undefined;
  if (platform.os === 'android') return androidFloatingSurface(tint);
  const systemGlass = platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  if (systemGlass && !inverse) return { glassEffect: 'regular' };
  const fallback = projectHomeControl(colorScheme() === 'dark', tint);
  return systemGlass ? { glassEffect: 'regular', glassTintColor: String(fallback.backgroundColor) } : fallback;
}

export const OuterHeaderAction = (props: Pick<ButtonProps, 'testID' | 'accessibilityLabel' | 'disabled' | 'onPress' | 'children'>) =>
  <Button testID={props.testID} accessibilityLabel={props.accessibilityLabel} disabled={props.disabled} onPress={props.onPress} class={`${headerActionClass} disabled:opacity-40`} style={{ ...headerActionFrame, ...headerActionStyle(), ...mobilePressTransition('icon') }} activeStyle={mobilePressActiveStyle('icon')}>{props.children}</Button>;

export const OuterHeaderAddMenu = (props: { menu: HeaderMenu }) => {
  const glass = () => platform.os === 'android' && androidGlass();
  const lightGlass = () => glass() && colorScheme() === 'light';
  return <OuterHeaderMenu menu={props.menu} align="end" coverTrigger={glass()} triggerClass={`${headerActionClass} focus-visible:ring-2 focus-visible:ring-ring`} triggerStyle={{ ...headerActionFrame, ...headerActionStyle(!lightGlass()), opacity: props.menu.active ? 1 : .4 }}
    renderTrigger={(open, duration) => <View style={glass() ? undefined : { transform: [{ rotate: open ? '45deg' : '0deg' }], transitionProperty: 'transform', transitionDuration: duration, transitionTimingFunction: 'ease-out' }}><Icon name="add" size={20} color={lightGlass() ? token('foreground') : token('background')} /></View>} />;
};

function OuterHeaderMenu(props: { menu: HeaderMenu; align?: 'start' | 'end'; coverTrigger?: boolean; triggerClass?: string; triggerStyle?: ViewStyle; renderTrigger: (open: boolean, duration: number) => JSX.Element }) {
  const triggerClass = () => props.triggerClass ?? 'max-w-full flex-row items-center gap-1.5 focus-visible:ring-2 focus-visible:ring-ring';
  const preset = props.align === 'end' ? 'icon' : 'control';
  // The headless phone reports iOS 0.0 and has no system menu presenter.
  if (platform.os === 'ios' && Number.parseInt(platform.version, 10) > 0) {
    return <MenuButton testID={props.menu.testID} disabled={!props.menu.active} accessibilityLabel={props.menu.label} class={`self-start ${triggerClass()}`} style={props.triggerStyle}
      items={props.menu.options.map(o => ({ id: o.testID, label: o.label, icon: o.symbol, checked: o.selected, disabled: o.disabled }))}
      onSelect={({ id }) => { const o = props.menu.active && props.menu.options.find(i => i.testID === id); if (o && !o.disabled) o.onSelect(); }}>{props.renderTrigger(false, 0)}</MenuButton>;
  }
  const open = signal(false), optionRefs = new Map<number, ViewRef>(), motion = () => reduceMotion() ? 0 : 150, dark = () => colorScheme() === 'dark';
  const glassMenu = () => platform.os === 'android' && androidGlass(), nativeMorph = () => androidMenuMorph();
  const available = () => Math.max(48, windowSize().height - safeArea().top - safeArea().bottom - 92);
  let trigger: ViewRef | null = null, initialIndex = 0;
  effect(() => { if (!props.menu.active) open.set(false); });
  const moveFocus = (index: number, dir = 1) => { const opts = props.menu.options; for (let step = 0; step < opts.length; step++) { const c = (index + dir * step + opts.length) % opts.length; if (!opts[c]?.disabled) { optionRefs.get(c)?.focus(); return; } } };
  const rowHeight = () => (glassMenu() ? 48 : 44) * nativeControlScale;
  const rowGap = () => (glassMenu() ? 2 : headerMenuGap);
  const fadeCoveredTrigger = () => props.coverTrigger === true && glassMenu() && !nativeMorph() && open();
  const glassItemActive = () => ({ backgroundColor: `color-mix(in srgb, ${token('foreground')} 11%, transparent)`, transform: [{ scale: 0.985 }] });
  return <Popover open={open() && props.menu.active} placement="bottom" align={props.align ?? 'start'} offset={props.coverTrigger && glassMenu() ? -outerHeaderActionSize : glassMenu() ? 6 : 4} margin={glassMenu() ? 16 : 8} class="self-start max-w-full"
    popupClass={glassMenu() ? 'min-w-52 rounded-[24px] p-1.5' : platform.os === 'android' ? 'min-w-44 gap-1 rounded-xl p-1' : platform.desktop ? 'min-w-44 gap-1 p-1' : 'min-w-44 gap-1 rounded-xl bg-card/50 p-1'}
    popupStyle={{
      ...(platform.os === 'android' ? androidMenuSurface(props.align === 'end' ? 'top right' : 'top left', open()) : platform.desktop ? desktopGlassPopoverStyle(14) : { backdropFilter: 'blur(20px)', boxShadow: `0 0 0 1px ${token('border')}, 0 2px 4px -1px rgb(0 0 0 / ${dark() ? '0.18' : '0.06'}), 0 8px 20px -6px rgb(0 0 0 / ${dark() ? '0.28' : '0.12'}), inset 0 1px 0 ${dark() ? 'rgb(255 255 255 / 0.18)' : 'rgb(255 255 255 / 0.6)'}` }),
      ...(nativeMorph() || androidGlassMotion() ? {} : platform.desktop ? DESKTOP_GLASS_POPOVER_TRANSITION : { transformOrigin: props.align === 'end' ? 'top right' : 'top left', transitionProperty: 'opacity, transform', transitionDuration: motion(), transitionTimingFunction: 'ease-out' }),
    }}
    popupStartingClass={nativeMorph() ? undefined : androidGlassMotion() ? 'opacity-0 scale-75' : platform.desktop ? DESKTOP_GLASS_POPOVER_FADE_CLASS : 'opacity-0 scale-95'} popupEndingClass={androidGlassMotion() ? 'opacity-0 scale-90' : platform.desktop ? DESKTOP_GLASS_POPOVER_FADE_CLASS : 'opacity-0 scale-95'}
    onOpenChange={e => { initialIndex = 0; open.set(e.open && props.menu.active); }} onOpen={() => moveFocus(initialIndex, initialIndex === 0 ? 1 : -1)} onClose={() => { if (props.menu.active && !open()) trigger?.focus(); }}
    trigger={<View ref={n => { trigger = n; }} testID={props.menu.testID} role="button" accessibilityLabel={props.menu.label} accessibilityState={{ expanded: open(), disabled: !props.menu.active }} focusable={props.menu.active} captureKeys={['down', 'up']}
      onKeyDown={e => { if (!props.menu.active || open() || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return; initialIndex = e.key === 'ArrowDown' ? 0 : props.menu.options.length - 1; open.set(true); }} class={triggerClass()}
      style={{ ...props.triggerStyle, ...(fadeCoveredTrigger() ? { opacity: 0 } : {}), ...(!platform.desktop && mobilePressTransition(preset)) }} activeStyle={!platform.desktop && props.menu.active ? mobilePressActiveStyle(preset) : undefined}>{props.renderTrigger(open(), motion())}</View>}>
    <Scroll role="menu" contentStyle={{ gap: rowGap() }} style={{ height: Math.max(0, Math.min(available(), props.menu.options.length * (rowHeight() + rowGap()) - rowGap())) }}>
      <Each of={props.menu.options} key={o => o.testID}>{(option, idx) =>
        <View ref={n => { optionRefs.set(idx(), n); }} testID={option().testID} role="menuitem" accessibilityLabel={option().accessibilityLabel} accessibilityState={{ selected: option().selected, disabled: option().disabled }} disabled={option().disabled} focusable={!option().disabled}
          class={glassMenu()
            ? 'flex-row items-center gap-3 rounded-[18px] px-3.5 selected:bg-foreground/10 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45'
            : `flex-row items-center gap-2 rounded-lg px-2 py-1 selected:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${platform.desktop ? 'active:bg-accent' : ''}`}
          style={{ minHeight: rowHeight(), ...(glassMenu() ? { transitionProperty: 'transform, background-color', transitionTimingFunction: 'spring(460, 26)' } : !platform.desktop && mobilePressTransition('row')) }} activeStyle={platform.desktop ? undefined : glassMenu() ? glassItemActive() : mobilePressActiveStyle('row')} captureKeys={['down', 'up', 'home', 'end']}
          onKeyDown={e => { if (e.key === 'ArrowDown') moveFocus(idx() + 1); else if (e.key === 'ArrowUp') moveFocus(idx() - 1, -1); else if (e.key === 'Home') moveFocus(0); else if (e.key === 'End') moveFocus(props.menu.options.length - 1, -1); }}
          onPress={() => { if (props.menu.active && !option().disabled) { open.set(false); option().onSelect(); } }}>
          <Icon name={option().icon} color={glassMenu() ? token('foreground') : token('muted-foreground')} size={glassMenu() ? 19 : 16} />
          <Text class={option().selected ? (glassMenu() ? 'flex-1 font-medium text-foreground' : 'flex-1 text-sm text-accent-foreground') : (glassMenu() ? 'flex-1 text-foreground' : 'flex-1 text-sm text-card-foreground')} style={{ numberOfLines: 1, ...(glassMenu() ? { fontSize: 15, lineHeight: 20 } : {}) }}>{option().label}</Text>
          <If when={option().selected}><Icon name="check" color={glassMenu() ? token('foreground') : token('muted-foreground')} size={17} /></If>
        </View>}</Each>
    </Scroll>
  </Popover>;
}

const NativeOuterHeaderEdge = nativeComponent<{
  scrollTargets?: string;
  scrollRevision?: string;
  topInset?: number;
  barTop?: number;
  barHeight?: number;
}, Record<string, never>>(
  'yuri.outer.headerEdge',
  { props: ['scrollTargets', 'scrollRevision', 'topInset', 'barTop', 'barHeight'] },
);

/** True on iOS 26+ hosts that register `NativeOuterHeaderEdge` for system `.soft` scroll-edge diffusion. */
export const hasNativeOuterHeaderEdge = () =>
  platform.os === 'ios' &&
  Number.parseInt(platform.version, 10) >= 26 &&
  host.params.outerHeaderEdge === true;

/**
 * Fixed (non-scrolling) page header with no background or border. Render it as a sibling above the page's
 * scroll container, never inside it. The title and the action cluster shrink as the page scrolls.
 * The scroll container overlaps the full header height and uses outerHeaderContentTop for its initial padding.
 */
export function OuterHeader(props: {
  title: string;
  titleSize?: number;
  titlePrefix?: JSX.Element;
  titleMenu?: HeaderMenu;
  collapse: OuterHeaderCollapse;
  topInset?: number;
  fadeColor?: string;
  solidSafeTop?: boolean;
  scrollTargets?: string | readonly string[];
  scrollRevision?: string;
  edgeExtraHeight?: number;
  children?: JSX.Element;
}) {
  const motion = computed(() => mobileTabHeaderMotion(props.collapse.progress(), reduceMotion())), topInset = () => props.topInset ?? 0, fadeHeight = () => topInset() + mobileTabHeader.fadeHeight;
  const edgeTargets = () => typeof props.scrollTargets === 'string' ? props.scrollTargets : (props.scrollTargets?.join(',') ?? '');
  const edgeBarTop = () => topInset() + mobileTabHeader.topPadding;
  const edgeBarHeight = () => outerHeaderActionSize + (props.edgeExtraHeight ?? 0);
  const edgeTotalHeight = () => edgeBarTop() + edgeBarHeight();
  return <View testID="outer-header" style={{ height: outerHeaderHeight(topInset()), paddingTop: topInset() + mobileTabHeader.topPadding, zIndex: 2, pointerEvents: 'box-none' }}>
    <If when={hasNativeOuterHeaderEdge()} else={<View testID="outer-header-fade" accessible={false} accessibilityElementsHidden style={{ position: 'absolute', top: 0, left: 0, right: 0, height: fadeHeight(), pointerEvents: 'none', opacity: motion().progress, ...headerFadeStyle(fadeHeight(), topInset(), props.fadeColor, props.solidSafeTop) }} />}>
      <NativeOuterHeaderEdge scrollTargets={edgeTargets()} scrollRevision={props.scrollRevision ?? ''} topInset={topInset()} barTop={edgeBarTop()} barHeight={edgeBarHeight()} accessible={false} accessibilityElementsHidden style={{ position: 'absolute', top: 0, left: 0, right: 0, height: edgeTotalHeight(), pointerEvents: 'none' }} />
    </If>
    <View testID="outer-header-row" class="flex-row items-center" style={{ height: outerHeaderActionSize, transform: [{ translateY: motion().translateY }], paddingHorizontal: mobileTabHeader.inlinePadding, gap: mobileTabHeader.titleGap, pointerEvents: 'box-none' }}>
      <View testID="outer-header-title" class="flex-1 min-w-0 flex-col items-start" style={{ transform: [{ scale: motion().titleScale }], transformOrigin: 'left center' }}>
        <If when={props.titleMenu} else={<View class="max-w-full flex-row items-center gap-1.5">{props.titlePrefix}<Text role="header" class="max-w-full font-semibold text-foreground" style={headerTitleStyle(props.titleSize)}>{props.title}</Text></View>}>
          {menu => <OuterHeaderMenu menu={menu()} renderTrigger={(open, duration) => <>
            {props.titlePrefix}
            <Text class="shrink font-semibold text-foreground" style={headerTitleStyle(props.titleSize)}>{props.title}</Text>
            <View style={{ transform: [{ rotate: open ? '180deg' : '0deg' }], transitionProperty: 'transform', transitionDuration: duration, transitionTimingFunction: 'ease-out' }}><Icon name="arrow-down-s" color={token('muted-foreground')} size={(props.titleSize ?? mobileTabHeader.titleSize) * .6} /></View>
          </>} />}
        </If>
      </View>
      <View testID="outer-header-actions" class="flex-row items-center" style={{ gap: mobileTabHeader.actionGap, transform: [{ scale: motion().actionsScale }], transformOrigin: 'right center' }}>{props.children}</View>
    </View>
  </View>;
}

/** Scroll containers under an overlaying OuterHeader: start at the page top, keep first content below the header. */
export const outerHeaderOverlap = (topInset?: number) => ({ marginTop: -outerHeaderHeight(topInset) });
