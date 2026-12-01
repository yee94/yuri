import { colorScheme, effect, platform, reduceMotion, safeArea, Scroll, signal, Text, token, View, windowSize, type JSX, type ScrollEvent, type ViewRef, type ViewStyle } from 'nsh';
import { Button, MenuButton, Popover, type ButtonProps } from 'nsh/base';
import { Icon } from './Icon';
import { androidFloatingSurface } from './glass-surface';
import { t } from './i18n';
import { projectHomeControl } from './projects-presentation';
import type { IconName } from '../ui/src/components/icon/icons';

import { HEADER_FADE_LENGTH, headerFadeGradient, headerFadeMask, OUTER_HEADER_EXPANDED, outerHeaderFadeOpacity, outerHeaderMetrics, outerHeaderProgress } from './outer-header-core';

/** One writer per page; feed `onScroll` from the page's scroll container. */
export function createOuterHeaderCollapse(collapseRange?: number) {
  const progress = signal(0);
  return {
    progress,
    onScroll(event: ScrollEvent) {
      const next = outerHeaderProgress(event.offset.y, collapseRange);
      // Skip sub-pixel churn, but always land exactly on the ends.
      if (next === progress() || (next !== 0 && next !== 1 && Math.abs(next - progress()) < 0.01)) return;
      progress.set(next);
    },
  };
}

export type OuterHeaderCollapse = ReturnType<typeof createOuterHeaderCollapse>;

/** Page-background fade: `maskImage` on iOS/web; Android ignores it, so the same stops are painted as a gradient. */
export function headerFadeStyle(total: number, safeTop = 0): ViewStyle {
  const color = String(token('background'));
  return platform.os === 'android' ? { backgroundImage: headerFadeGradient(color, total, safeTop) } : { backgroundColor: color, maskImage: headerFadeMask(total, safeTop) };
}

type HeaderMenu = {
  label: string;
  testID: string;
  active: boolean;
  options: readonly { testID: string; label: string; accessibilityLabel?: string; icon: IconName; symbol: string; selected?: boolean; disabled?: boolean; onSelect: () => void }[];
};

const headerActionClass = 'w-10 h-10 rounded-full items-center justify-center';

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
    class={`${headerActionClass} disabled:opacity-40`} style={headerActionStyle()}>{props.children}</Button>;
}

export function OuterHeaderAddMenu(props: { menu: HeaderMenu }) {
  return <OuterHeaderMenu menu={props.menu} align="end" triggerClass={`${headerActionClass} focus-visible:ring-2 focus-visible:ring-ring`}
    triggerStyle={{ ...headerActionStyle(true), opacity: props.menu.active ? 1 : .4 }}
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
    class="self-start max-w-full" popupClass="min-w-44 gap-1 rounded-xl bg-card/50 p-1"
    popupStyle={{
      ...(platform.os === 'android' ? androidFloatingSurface() : {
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
    <Scroll role="menu" contentClass="gap-1" style={{ height: Math.max(0, Math.min(available(), props.menu.options.length * 48 - 4)) }}>
      <Each of={props.menu.options} key={option => option.testID}>{(option, index) =>
        <View ref={node => { optionRefs.set(index(), node); }} testID={option().testID} role="menuitem" accessibilityLabel={option().accessibilityLabel}
          accessibilityState={{ selected: option().selected, disabled: option().disabled }} disabled={option().disabled} focusable={!option().disabled}
          class="min-h-11 flex-row items-center gap-2 rounded-lg px-2 py-1 selected:bg-accent focus-visible:ring-2 focus-visible:ring-ring active:bg-accent disabled:opacity-50"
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

function OuterHeaderTitleMenu(props: { title: string; size: number; progress: number; menu: HeaderMenu }) {
  return <OuterHeaderMenu menu={props.menu} renderTrigger={(open, duration) => <>
    <Text class="shrink font-semibold text-foreground" style={{ numberOfLines: 1, fontSize: props.size, lineHeight: props.size * 1.2, letterSpacing: props.size * (-0.04 + 0.02 * props.progress) }}>{props.title}</Text>
    <View style={{ transform: [{ rotate: open ? '180deg' : '0deg' }], transitionProperty: 'transform', transitionDuration: duration, transitionTimingFunction: 'ease-out' }}>
      <Icon name="arrow-down-s" color={token('muted-foreground')} size={props.size * 0.6} />
    </View>
  </>} />;
}

// MobileTabPageHeader has 12pt above its 40pt action row, plus a 10pt expanded spacer.
export const OUTER_HEADER_MENU_HEIGHT = 62;

/**
 * Fixed (non-scrolling) page header with no background or border. Render it as a sibling above the page's
 * scroll container, never inside it. The title and the action cluster shrink as the page scrolls.
 * By default it floats over the scroll container (which overlaps the full header height and pads its content
 * by the same amount, including `topInset`): content scrolls under it through Web's translucent fade. `overlay={false}` keeps
 * it in flow, with no fade, for pages with fixed controls below it.
 * `loading` paints a small centered caption over the row (no extra height) instead of a space-taking spinner.
 */
export function OuterHeader(props: { title: string; titleMenu?: HeaderMenu; collapse: OuterHeaderCollapse; topInset?: number; paddingHorizontal?: number; titleSize?: number; maxWidth?: number; overlay?: boolean; loading?: boolean; children?: JSX.Element }) {
  const metrics = () => outerHeaderMetrics(props.collapse.progress());
  const menuProgress = () => reduceMotion() ? Number(props.collapse.progress() >= 0.5) : props.collapse.progress();
  const overlay = () => props.overlay !== false;
  const topInset = () => props.topInset ?? 0;
  const height = () => topInset() + (props.titleMenu ? OUTER_HEADER_MENU_HEIGHT : OUTER_HEADER_EXPANDED);
  const fadeHeight = () => topInset() + (props.titleMenu ? OUTER_HEADER_MENU_HEIGHT - 10 : metrics().height) + HEADER_FADE_LENGTH;
  return <View testID="outer-header" style={overlay() ? { height: height(), paddingTop: topInset(), zIndex: 2, pointerEvents: 'box-none' } : { paddingTop: topInset() }}>
    <If when={overlay()}><View testID="outer-header-fade" accessible={false} accessibilityElementsHidden style={{
      position: 'absolute', top: 0, left: 0, right: 0, height: fadeHeight(), pointerEvents: 'none',
      opacity: outerHeaderFadeOpacity(props.titleMenu ? menuProgress() : props.collapse.progress()),
      ...headerFadeStyle(fadeHeight(), topInset()),
    }} /></If>
    <View class="flex-row items-center" style={{ height: props.titleMenu ? 40 : metrics().height, marginTop: props.titleMenu ? 12 : 0, transform: props.titleMenu ? [{ translateY: 10 * (1 - menuProgress()) }] : undefined, width: '100%', alignSelf: 'center', paddingHorizontal: props.paddingHorizontal ?? 20, gap: props.titleMenu ? 16 : 8, ...(props.maxWidth ? { maxWidth: props.maxWidth } : {}) }}>
      <View class={props.titleMenu ? 'flex-1 flex-col items-start' : 'flex-1'} style={{ transform: [{ scale: props.titleMenu ? 1 - 0.375 * menuProgress() : metrics().titleScale }], transformOrigin: 'left center' }}>
        <If when={props.titleMenu} else={<Text role="header" class="font-bold text-foreground" style={{ numberOfLines: 1, fontSize: props.titleSize ?? 30 }}>{props.title}</Text>}>
          {menu => <OuterHeaderTitleMenu title={props.title} size={props.titleSize ?? 32} progress={menuProgress()} menu={menu()} />}
        </If>
      </View>
      <View class="flex-row items-center" style={{ gap: props.titleMenu ? 14 : 8, transform: [{ scale: props.titleMenu ? 1 : metrics().actionsScale }], transformOrigin: 'right center' }}>{props.children}</View>
      <If when={props.loading}><View testID="outer-header-loading" accessible={false} accessibilityElementsHidden style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}><Text class="text-xs text-muted-foreground">{t('common.loading')}</Text></View></If>
    </View>
  </View>;
}

/** Scroll containers under an overlaying OuterHeader: start at the page top, keep first content below the header. */
export const outerHeaderOverlap = (height: number) => ({ marginTop: -height });
