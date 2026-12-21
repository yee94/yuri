import { cleanup, computed, effect, platform, safeArea, Scroll, signal, Text, untracked, View, windowSize, type JSX, type Signal, type ViewStyle } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { Button, Menu, MenuButton, MenuItem, Popover } from 'nsh/base';
import { Haptics } from 'nsh/mobile';
import { currentDesktopWindowId } from './desktop-state';
import type { IconName } from '../ui/src/components/icon/icons';
import { Icon } from './Icon';
import { mobilePressActiveStyle, mobilePressTransition } from './mobile-press-motion';
import { t } from './i18n';
import { androidSheetGrabberHeight, NativeSheet } from './native-sheet';
import { androidMenuMorph, androidMenuSurface, androidGlass, androidGlassMotion } from './glass-surface';
import {
  DESKTOP_GLASS_POPOVER_FADE_STYLE,
  DESKTOP_GLASS_POPOVER_TRANSITION,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassPopoverStyle,
  desktopPalette,
} from './desktop-theme';

export type NativeActionMenuItem = {
  id: string;
  label: string;
  icon?: IconName;
  role?: 'default' | 'destructive';
  separated?: boolean;
  disabled?: boolean;
};

export type NativeActionSheetOptions = {
  title: string;
  items: readonly NativeActionMenuItem[];
  testID?: string;
};

export type NativeActionSheetResult = { action: string | null };

export type NativeActionMenuButtonProps = {
  testID?: string;
  title: string;
  accessibilityLabel: string;
  items: readonly NativeActionMenuItem[];
  disabled?: boolean;
  class?: string;
  style?: ViewStyle;
  hoverStyle?: ViewStyle;
  activeStyle?: ViewStyle;
  placement?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  coverOffset?: number;
  onOpenChange?: (open: boolean) => void;
  onSelect: (id: string) => void;
  children?: JSX.Element;
};

const ACTION_MENU_SYMBOLS: Partial<Record<IconName, string>> = {
  add: 'plus',
  archive: 'archivebox',
  'arrow-down': 'arrow.down',
  'arrow-down-s': 'chevron.down',
  'arrow-up': 'arrow.up',
  'arrow-up-s': 'chevron.up',
  'chat-new': 'plus.bubble',
  check: 'checkmark',
  'checkbox-circle': 'checkmark.circle',
  close: 'xmark.circle',
  computer: 'desktopcomputer',
  'delete-bin': 'trash',
  edit: 'pencil',
  eye: 'eye',
  'eye-off': 'eye.slash',
  'file-copy': 'doc.on.doc',
  'file-edit': 'square.and.pencil',
  'file-text': 'doc.text',
  folder: 'folder',
  'folder-add': 'folder.badge.plus',
  'folder-open': 'folder',
  'git-branch': 'arrow.triangle.branch',
  history: 'clock',
  'inbox-archive': 'archivebox',
  'link-unlink-m': 'link',
  mail: 'envelope.badge',
  'mail-open': 'envelope.open',
  'node-tree': 'arrow.triangle.branch',
  pause: 'pause',
  'pencil-ai': 'pencil',
  play: 'play',
  pushpin: 'pin',
  refresh: 'arrow.clockwise',
  'scan-2': 'qrcode.viewfinder',
  search: 'magnifyingglass',
  server: 'server.rack',
  'settings-2': 'gearshape',
  'settings-3': 'gearshape',
  'share-2': 'square.and.arrow.up',
  'stop-circle': 'stop.circle',
  time: 'clock',
  'undo-2': 'arrow.uturn.backward',
  unpin: 'pin.slash',
};

type SystemMenuItem = {
  id: string;
  label: string;
  icon?: string;
  disabled?: boolean;
  destructive?: boolean;
  inline?: boolean;
  items?: SystemMenuItem[];
};

function toSystemMenuItems(items: readonly NativeActionMenuItem[]): SystemMenuItem[] {
  const groups = groupActionMenuItems(items);
  const mapLeaf = (item: NativeActionMenuItem): SystemMenuItem => {
    const icon = item.icon ? ACTION_MENU_SYMBOLS[item.icon] : undefined;
    return {
      id: item.id,
      label: item.label,
      ...(icon ? { icon } : {}),
      ...(item.disabled ? { disabled: true } : {}),
      ...(item.role === 'destructive' ? { destructive: true } : {}),
    };
  };
  if (groups.length <= 1) return (groups[0] ?? []).map(mapLeaf);
  return groups.map((group, idx) => ({
    id: `section-${idx}`,
    label: '',
    inline: true,
    items: group.map(mapLeaf),
  }));
}

/** Whether NativeActionMenuButton presents an anchored glass/system menu instead of a bottom half-sheet. */
export const supportsAnchoredActionMenu = () =>
  platform.desktop === true
  || (platform.os === 'ios' && Number.parseInt(platform.version, 10) > 0)
  || (platform.os === 'android' && androidGlass());

type ActionSheetRequest = {
  id: number;
  scope: string;
  options: NativeActionSheetOptions;
  resolve: (result: NativeActionSheetResult) => void;
};

type ActionSheetScopeState = { hosts: Signal<symbol[]>; queue: Signal<ActionSheetRequest[]> };

const rowHeight = 56, sectionGap = 20, inset = 12, headerHeight = 36, grabberSpace = 16, headerGap = 4;
const GLOBAL_SCOPE = '';
const sheetScopes = new Map<string, ActionSheetScopeState>();
let nextSheetId = 0;

function actionSheetScope(windowId?: string): string {
  if (windowId) return windowId;
  return platform.desktop === true ? currentDesktopWindowId() : GLOBAL_SCOPE;
}

function actionSheetScopeState(scope: string): ActionSheetScopeState {
  let state = sheetScopes.get(scope);
  if (!state) {
    state = { hosts: signal<symbol[]>([]), queue: signal<ActionSheetRequest[]>([]) };
    sheetScopes.set(scope, state);
  }
  return state;
}

export const hasNativeActionSheet = (windowId?: string) => actionSheetScopeState(actionSheetScope(windowId)).queue().length > 0;

export function groupActionMenuItems(items: readonly NativeActionMenuItem[]): NativeActionMenuItem[][] {
  const groups: NativeActionMenuItem[][] = [];
  for (const item of items) {
    const sep = item.separated === true || item.role === 'destructive';
    const prev = groups.at(-1);
    const prevSep = prev ? (prev[0]!.separated === true || prev[0]!.role === 'destructive') : false;
    if (prev && prevSep === sep) prev.push(item);
    else groups.push([item]);
  }
  return groups;
}

export function actionSheetContentHeight(items: readonly NativeActionMenuItem[]): number {
  const groups = groupActionMenuItems(items);
  return (platform.os === 'android' ? androidSheetGrabberHeight : grabberSpace)
    + headerHeight
    + headerGap
    + items.length * rowHeight
    + Math.max(0, groups.length - 1) * sectionGap
    + inset;
}

/**
 * Show a half-sheet (`NativeSheet`) action menu on mobile. Never uses the OS
 * AlertDialog actionSheet popup. Resolves after the sheet finishes dismissing
 * so follow-up sheets, confirmations, or route transitions never collide.
 */
export function showNativeActionSheet(options: NativeActionSheetOptions): Promise<NativeActionSheetResult> {
  if (!options.items.length) return Promise.resolve({ action: null });
  return new Promise(resolve => {
    const scope = actionSheetScope(), state = actionSheetScopeState(scope);
    state.queue.set([...untracked(state.queue), { id: ++nextSheetId, scope, options, resolve }]);
  });
}

function settleSheet(entry: ActionSheetRequest, action: string | null) {
  const state = sheetScopes.get(entry.scope);
  if (!state) return;
  const cur = untracked(state.queue);
  if (cur.includes(entry)) {
    state.queue.set(cur.filter(i => i !== entry));
    entry.resolve({ action });
  }
}

/**
 * Mount alongside `NativeConfirmDialogHost` in app roots and modal sheets so
 * imperative `showNativeActionSheet` requests render as a half-sheet above
 * the active surface.
 */
export function NativeActionSheetHost() {
  const scope = actionSheetScope(), state = actionSheetScopeState(scope), hostId = Symbol('native-action-sheet-host');
  state.hosts.set([...untracked(state.hosts), hostId]);
  const closing = signal(false);
  let activeId = 0;
  let picked: string | null = null;

  const active = () => (state.hosts().at(-1) === hostId ? state.queue()[0] ?? null : null);

  cleanup(() => {
    const wasTop = untracked(state.hosts).at(-1) === hostId;
    const remaining = untracked(state.hosts).filter(id => id !== hostId);
    state.hosts.set(remaining);
    if (wasTop && remaining.length === 0) {
      if (scope) sheetScopes.delete(scope);
      const pending = untracked(state.queue);
      if (pending.length) {
        state.queue.set([]);
        for (const req of pending) req.resolve({ action: null });
      }
    }
  });

  const dismiss = (entry: ActionSheetRequest, action: string | null = null) => {
    if (activeId !== entry.id) {
      activeId = entry.id;
      picked = action;
    } else if (action !== null) {
      picked = action;
    }
    closing.set(true);
  };

  const finish = (entry: ActionSheetRequest) => {
    const choice = activeId === entry.id ? picked : null;
    activeId = 0;
    picked = null;
    closing.set(false);
    settleSheet(entry, choice);
  };

  const dark = () => colorScheme() === 'dark';

  return <If when={active()}>{entry => {
    const items = () => entry().options.items;
    const groups = computed(() => groupActionMenuItems(items()));
    const detents = () => [Math.min(.72, (actionSheetContentHeight(items()) + safeArea().bottom) / Math.max(1, windowSize().height)), .98];
    const baseID = () => entry().options.testID || 'native-action-sheet';
    return <NativeSheet
      testID={baseID()}
      open={!closing()}
      detents={detents()}
      viewportDetents
      closeOnSwipe
      accessibilityLabel={entry().options.title}
      grabberAccessibilityLabel={t('mobile.sessions.sheet.resizeAria')}
      onOpenChange={e => { if (!e.open && !closing()) dismiss(entry(), null); }}
      onCancel={() => { if (!closing()) dismiss(entry(), null); }}
      onClose={() => finish(entry())}
      popupClass="bg-background rounded-t-2xl overflow-hidden"
      popupStyle={platform.os === 'android' ? undefined : { paddingTop: grabberSpace }}
    >
      <View class="flex-row items-center justify-between shrink-0" style={{ height: headerHeight, marginBottom: headerGap, paddingHorizontal: 16 }}>
        <Text testID={`${baseID()}-title`} class="flex-1 font-semibold text-foreground" style={{ fontSize: 14, lineHeight: 20, numberOfLines: 1 }}>{entry().options.title}</Text>
        <Button testID={`${baseID()}-close`} class="size-9 items-center justify-center rounded-full" style={mobilePressTransition('icon')} activeStyle={mobilePressActiveStyle('icon')} accessibilityLabel={t('mobile.surface.closeAria')} onPress={() => dismiss(entry(), null)}>
          <Icon name="close" size={20} color={token('muted-foreground')} />
        </Button>
      </View>
      <Scroll class="flex-1" contentClass="flex-col" contentStyle={{ gap: sectionGap, paddingHorizontal: inset, paddingBottom: inset + safeArea().bottom }}>
        <Each of={groups()} key={g => g[0]?.id ?? ''}>{group => <View class="flex-col rounded-2xl overflow-hidden bg-muted" style={platform.os === 'android' && androidGlass() ? androidMenuSurface() : undefined}>
          <Each of={group()} key={i => i.id}>{(item, idx) => {
            const destructive = () => item().role === 'destructive';
            return <Button
              testID={`${baseID()}-option-${item().id}`}
              class={`relative flex-row items-center gap-3 px-4 disabled:opacity-50 ${destructive() && !dark() ? 'bg-background' : ''}`}
              style={{ height: rowHeight, ...mobilePressTransition('row') }} activeStyle={mobilePressActiveStyle('row')}
              disabled={item().disabled}
              onPress={() => {
                if (item().disabled || closing()) return;
                try { Haptics.impact('light'); } catch { /* Haptics unavailable in non-mobile/test env. */ }
                dismiss(entry(), item().id);
              }}
            >
              <If when={destructive()}><View class="absolute inset-0 bg-destructive" style={{ opacity: dark() ? .09 : .07, pointerEvents: 'none' }} /></If>
              <If when={!!item().icon}><Icon name={item().icon!} size={20} color={token(destructive() ? 'destructive' : 'foreground')} /></If>
              <Text class={destructive() ? 'flex-1 text-destructive' : 'flex-1 text-foreground'} style={{ fontSize: 14, lineHeight: 24, numberOfLines: 1 }}>{item().label}</Text>
              <If when={idx() < group().length - 1}><View class="absolute left-0 right-0 bottom-0 bg-foreground" style={{ height: .5, opacity: dark() ? .08 : .06, pointerEvents: 'none' }} /></If>
            </Button>;
          }}</Each>
        </View>}</Each>
      </Scroll>
    </NativeSheet>;
  }}</If>;
}

/**
 * Cross-platform action menu button:
 * - PC Desktop: anchored Liquid Glass `<Menu>` dropdown button (`Menu` + `MenuItem`).
 * - iOS (real runtime): native UIKit `<MenuButton>` (`UIMenu` with Liquid Glass morph on iOS 26+).
 * - Android (OriginOS / HyperOS native glass): anchored `<Popover>` with L4 glass + `OriginMenuMorph`.
 * - Fallback (non-glass Android / headless iOS 0.0): `<Button>` opening the unified `NativeSheet` half-sheet.
 */
export function NativeActionMenuButton(props: NativeActionMenuButtonProps) {
  if (platform.desktop === true) {
    const groups = computed(() => groupActionMenuItems(props.items));
    const isDisabled = () => props.disabled === true || props.items.length === 0;
    return (
      <Menu
        placement={props.placement ?? 'bottom'}
        align={props.align ?? 'end'}
        offset={6}
        onOpenChange={e => props.onOpenChange?.(e.open)}
        popupStyle={{
          ...desktopGlassPopoverStyle(12),
          minWidth: 168,
          padding: 4,
          ...DESKTOP_GLASS_POPOVER_TRANSITION,
        }}
        popupStartingStyle={DESKTOP_GLASS_POPOVER_FADE_STYLE}
        popupEndingStyle={DESKTOP_GLASS_POPOVER_FADE_STYLE}
        trigger={
          <Button
            testID={props.testID}
            class={props.class}
            style={props.style}
            hoverStyle={isDisabled() ? undefined : props.hoverStyle}
            activeStyle={isDisabled() ? undefined : props.activeStyle}
            disabled={isDisabled()}
            accessibilityLabel={props.accessibilityLabel}
          >
            {props.children}
          </Button>
        }
      >
        <Each of={groups()} key={g => g[0]?.id ?? ''}>
          {(group, groupIdx) => (
            <View>
              <If when={groupIdx() > 0}>
                <View
                  accessible={false}
                  style={{
                    height: 0.5,
                    marginVertical: 4,
                    marginHorizontal: 6,
                    backgroundColor: desktopGlassDividerColor(),
                  }}
                />
              </If>
              <Each of={group()} key={i => i.id}>
                {item => {
                  const destructive = () => item().role === 'destructive';
                  const tone = () => (destructive() ? desktopPalette().error : desktopPalette().foreground);
                  return (
                    <MenuItem
                      testID={props.testID ? `${props.testID}-item-${item().id}` : undefined}
                      disabled={props.disabled || item().disabled === true}
                      class="min-h-8 flex-row items-center gap-2 rounded-lg px-2.5 disabled:opacity-45"
                      hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
                      activeStyle={{ backgroundColor: desktopGlassActiveFill() }}
                      onSelect={() => {
                        if (!props.disabled && !item().disabled) props.onSelect(item().id);
                      }}
                    >
                      <If when={!!item().icon}>
                        <Icon name={item().icon!} size={14} color={tone()} />
                      </If>
                      <Text style={{ fontSize: 13, color: tone() }}>{item().label}</Text>
                    </MenuItem>
                  );
                }}
              </Each>
            </View>
          )}
        </Each>
      </Menu>
    );
  }

  if (platform.os === 'ios' && Number.parseInt(platform.version, 10) > 0) {
    const isDisabled = () => props.disabled === true || props.items.length === 0;
    const menuItems = computed(() => toSystemMenuItems(props.items));
    return (
      <MenuButton
        testID={props.testID}
        class={props.class}
        style={props.style}
        disabled={isDisabled()}
        accessibilityLabel={props.accessibilityLabel}
        items={menuItems()}
        onSelect={({ id }) => {
          const picked = props.items.find(i => i.id === id);
          if (!props.disabled && picked && !picked.disabled) {
            try { Haptics.impact('light'); } catch { /* Haptics unavailable in non-mobile/test env. */ }
            props.onSelect(picked.id);
          }
        }}
      >
        {props.children}
      </MenuButton>
    );
  }

  if (platform.os === 'android' && androidGlass()) {
    const open = signal(false);
    const groups = computed(() => groupActionMenuItems(props.items));
    const isDisabled = () => props.disabled === true || props.items.length === 0;
    const nativeMorph = () => androidMenuMorph();
    const align = () => props.align ?? 'end';
    const placement = () => props.placement ?? 'bottom';
    effect(() => { if (isDisabled()) open.set(false); });
    const origin = () => (placement() === 'top' ? 'bottom ' : 'top ') + (align() === 'start' ? 'left' : 'right') as ViewStyle['transformOrigin'];
    return (
      <Popover
        open={open() && !isDisabled()}
        placement={placement()}
        align={align()}
        offset={props.coverOffset ?? -36}
        margin={16}
        popupClass="min-w-52 max-w-64 rounded-[24px] p-1.5"
        popupStyle={androidMenuSurface(origin(), open())}
        popupStartingClass={nativeMorph() ? undefined : androidGlassMotion() ? 'opacity-0 scale-75' : undefined}
        popupEndingClass={androidGlassMotion() ? 'opacity-0 scale-90' : undefined}
        onOpenChange={e => {
          const next = e.open && !isDisabled();
          if (next) {
            try { Haptics.impact('light'); } catch { /* Haptics unavailable in non-mobile/test env. */ }
          }
          open.set(next);
          props.onOpenChange?.(next);
        }}
        trigger={
          <Button
            testID={props.testID}
            class={props.class}
            style={{
              ...mobilePressTransition('icon'),
              ...props.style,
              ...(!nativeMorph() && open() ? { opacity: 0 } : {}),
            }}
            hoverStyle={isDisabled() ? undefined : props.hoverStyle}
            activeStyle={isDisabled() ? undefined : (props.activeStyle ?? mobilePressActiveStyle('icon'))}
            disabled={isDisabled()}
            accessibilityLabel={props.accessibilityLabel}
          >
            {props.children}
          </Button>
        }
      >
        <Scroll role="menu" contentStyle={{ gap: 2 }} style={{ height: Math.max(0, Math.min(Math.max(120, windowSize().height * .52), props.items.length * 50 + Math.max(0, groups().length - 1) * 9)) }}>
          <Each of={groups()} key={g => g[0]?.id ?? ''}>
            {(group, groupIdx) => (
              <View style={{ gap: 2 }}>
                <If when={groupIdx() > 0}>
                  <View
                    accessible={false}
                    class="bg-foreground"
                    style={{ height: 0.5, marginVertical: 4, marginHorizontal: 12, opacity: 0.14, pointerEvents: 'none' }}
                  />
                </If>
                <Each of={group()} key={i => i.id}>
                  {item => {
                    const destructive = () => item().role === 'destructive';
                    const tone = () => token(destructive() ? 'destructive' : 'foreground');
                    return (
                      <Button
                        testID={props.testID ? `${props.testID}-item-${item().id}` : undefined}
                        role="menuitem"
                        disabled={props.disabled || item().disabled === true}
                        class="min-h-12 flex-row items-center gap-3 rounded-[18px] px-3.5 disabled:opacity-45"
                        style={{ transitionProperty: 'transform, background-color', transitionTimingFunction: 'spring(460, 26)' }}
                        activeStyle={{ backgroundColor: `color-mix(in srgb, ${token('foreground')} 11%, transparent)`, transform: [{ scale: 0.985 }] }}
                        onPress={() => {
                          if (props.disabled || item().disabled) return;
                          try { Haptics.impact('light'); } catch { /* Haptics unavailable in non-mobile/test env. */ }
                          open.set(false);
                          props.onOpenChange?.(false);
                          props.onSelect(item().id);
                        }}
                      >
                        <If when={!!item().icon}>
                          <Icon name={item().icon!} size={19} color={tone()} />
                        </If>
                        <Text
                          class={destructive() ? 'flex-1 text-destructive' : 'flex-1 text-foreground'}
                          style={{ numberOfLines: 1, fontSize: 15, lineHeight: 20 }}
                        >
                          {item().label}
                        </Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            )}
          </Each>
        </Scroll>
      </Popover>
    );
  }

  return (
    <Button
      testID={props.testID}
      class={props.class}
      style={{ ...mobilePressTransition('icon'), ...props.style }}
      hoverStyle={props.hoverStyle}
      activeStyle={props.activeStyle ?? mobilePressActiveStyle('icon')}
      disabled={props.disabled || props.items.length === 0}
      accessibilityLabel={props.accessibilityLabel}
      onPress={() => {
        if (props.disabled) return;
        const items = props.items;
        if (!items.length) return;
        props.onOpenChange?.(true);
        void showNativeActionSheet({
          title: props.title,
          items,
          testID: props.testID ? `${props.testID}-sheet` : undefined,
        }).then(res => {
          props.onOpenChange?.(false);
          if (res.action && !props.disabled) props.onSelect(res.action);
        }, () => {
          props.onOpenChange?.(false);
        });
      }}
    >
      {props.children}
    </Button>
  );
}
