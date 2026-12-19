import { effect, Image, lifecycle, platform, reduceMotion, safeArea, signal, Text, View, type JSX, type TouchProps, type ViewStyle } from 'nsh';
import { colorScheme, token } from './appearance-colors';
import { Button, MenuButton, Toggle } from 'nsh/base';
import { chatPressFeedback } from './chat-haptics';
import { mobilePressActiveStyle, mobilePressClass, mobilePressTransition } from './mobile-press-motion';
import { Icon } from './Icon';
import { t } from './i18n';
import type { ChatTarget } from './model';
import { androidChatHeaderLayout, chatHeaderLayout, chatHeaderTitleWidth } from './chat-header-layout';
import type { ChatChromeState } from './chat-chrome';
import { nativeAgentPaletteTokens } from './appearance';
import yuriDark from '../ui/src/lib/theme/themes/yuri-2-dark.json';
import yuriLight from '../ui/src/lib/theme/themes/yuri-2-light.json';
import { ChatHeaderPopup } from './chat-header-popup';
import { androidFloatingSurface, androidMenuMorph, androidMenuSurface, androidGlass, androidGlassMotion } from './glass-surface';
import { detailEdgeInsets } from './detail-chat-column';
import { HEADER_FADE_LENGTH } from './outer-header-core';
import { inDetailPane, paneNeighbors, paneSize } from './wide-layout';
import { headerFadeStyle } from './outer-header';
import { GlassFusionPlate, type createGlassFusion } from './android-glass/fusion';

const circle = 'rounded-full bg-secondary border border-border items-center justify-center active:bg-accent';
const circleSize = { width: chatHeaderLayout.button, height: chatHeaderLayout.button }, contextRingSize = 20, contextRingInset = 10;

export type HeaderAutoRead = { preferred: boolean; available: boolean; onToggle: () => void };
export type ChatHeaderOption = 'new-session' | 'btw' | 'files' | 'changes' | 'mcp' | 'selection' | 'search' | 'refresh' | 'auto-read' | 'remote-desktop';
export const chatHeaderContextColor = (ratio: number) => ratio >= .9 ? String(token('destructive')) : ratio >= .75 ? (nativeAgentPaletteTokens()['--status-warning'] ?? (colorScheme() === 'dark' ? yuriDark : yuriLight).colors.status.warning) : String(token('success'));

function contextRing(ratio: number) {
  const c = contextRingSize / 2, r = c - 2, circ = 2 * Math.PI * r, ring = `cx="${c}" cy="${c}" r="${r}" fill="none" stroke-width="2"`;
  const fill = ratio > 0 ? `<circle ${ring} stroke="${chatHeaderContextColor(ratio)}" stroke-linecap="round" stroke-dasharray="${circ * Math.min(1, ratio)} ${circ}" transform="rotate(-90 ${c} ${c})"/>` : '';
  return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${contextRingSize}" height="${contextRingSize}" viewBox="0 0 ${contextRingSize} ${contextRingSize}"><circle ${ring} stroke="${token('muted-foreground')}" stroke-opacity=".4"/>${fill}</svg>`);
}

/** Safe-area insets that apply to the chat header; columns bordering an adjacent pane drop that side's inset. */
function useEdgeInsets() {
  const embedded = inDetailPane();
  return () => detailEdgeInsets(safeArea(), embedded, paneNeighbors());
}

function headerCircleStyle(android: boolean, fusionFill?: ViewStyle) {
  const iosGlass = platform.os === 'ios' && Number.parseInt(platform.version, 10) >= 26;
  return android
    ? { width: androidChatHeaderLayout.button, height: androidChatHeaderLayout.button, borderRadius: 999, ...(fusionFill ?? androidFloatingSurface()) }
    : iosGlass
      ? { ...circleSize, borderRadius: 999, glassEffect: 'regular' as const, backdropFilter: 'blur(20px)' }
      : { ...circleSize, backdropFilter: 'blur(20px)' };
}

export function ChatHeaderBack(props: { fusionFill?: ViewStyle; onPress: () => void }) {
  const android = platform.os === 'android';
  return <Button testID="chat-header-back" class={android ? `rounded-full items-center justify-center ${mobilePressClass('icon')}` : circle} style={headerCircleStyle(android, props.fusionFill)} accessibilityLabel={t('header.actions.backAria')} onPress={() => { chatPressFeedback(); props.onPress(); }}><Icon name="arrow-left-s" size={20} /></Button>;
}

/** Toggles the wide left session list (or closes the right side pane to reveal it). */
export function ChatHeaderSidebarToggle(props: { open: boolean; fusionFill?: ViewStyle; disabled?: boolean; onPress: () => void }) {
  const android = platform.os === 'android';
  return <Button testID="chat-header-sidebar-toggle" class={android ? `rounded-full items-center justify-center ${mobilePressClass('icon')}` : circle} style={headerCircleStyle(android, props.fusionFill)} disabled={props.disabled} accessibilityLabel={t(props.open ? 'header.actions.closeSessionsAria' : 'header.actions.openSessionsAria')} accessibilityState={{ expanded: props.open }} onPress={() => { chatPressFeedback(); props.onPress(); }}><Icon name="layout-left" size={18} /></Button>;
}

/** Closes the wide right side pane so the left session list returns. */
export function ChatHeaderClose(props: { fusionFill?: ViewStyle; disabled?: boolean; onPress: () => void }) {
  const android = platform.os === 'android';
  return <Button testID="chat-header-close" class={android ? `rounded-full items-center justify-center ${mobilePressClass('icon')}` : circle} style={headerCircleStyle(android, props.fusionFill)} disabled={props.disabled} accessibilityLabel={t('contextPanel.actions.closePanel')} onPress={() => { chatPressFeedback(); props.onPress(); }}><Icon name="close" size={18} /></Button>;
}

export function ChatHeaderTitle(props: { title: string; subtitle?: string; contextRatio?: number; open: boolean; fusionFill?: ViewStyle; disabled?: boolean; fill?: boolean; onPress: () => void }) {
  const edgeInsets = useEdgeInsets();
  const ios = platform.os === 'ios', android = platform.os === 'android', h = android ? androidChatHeaderLayout.button : 44;
  return <Button testID="chat-header-details" class={`items-center justify-center ${mobilePressClass('control')}`} style={{ width: props.fill ? '100%' : chatHeaderTitleWidth(paneSize().width, edgeInsets().left, edgeInsets().right), maxWidth: props.fill ? 320 : '100%', height: h, borderRadius: h / 2, ...(android ? (props.fusionFill ?? androidFloatingSurface()) : ios ? { glassEffect: 'regular', backdropFilter: 'blur(20px)' } : { backgroundColor: token('secondary'), borderWidth: 1, borderColor: token('border') }) }} accessibilityLabel={props.title} accessibilityHint={t('mobile.header.openMetadataAria')} accessibilityValue={props.subtitle ? { text: props.subtitle } : undefined} accessibilityState={{ expanded: props.open }} disabled={props.disabled} onPress={() => { chatPressFeedback(); props.onPress(); }}>
    <View class="w-full min-w-0" style={{ paddingHorizontal: contextRingInset + contextRingSize + 8, pointerEvents: 'none' }}><Text testID="chat-header-title" class="font-semibold text-foreground text-center" style={{ fontSize: 15, lineHeight: 18, numberOfLines: 1 }}>{props.title}</Text><If when={!!props.subtitle}><Text testID="chat-header-subtitle" class={android && androidGlass() ? 'text-foreground text-center' : 'text-muted-foreground text-center'} style={{ fontSize: android && androidGlass() ? 12 : 11, lineHeight: 14, numberOfLines: 1 }}>{props.subtitle}</Text></If></View>
    <Image src={contextRing(props.contextRatio ?? 0)} fadeDuration={0} accessible={false} accessibilityElementsHidden style={{ position: 'absolute', right: contextRingInset, width: contextRingSize, height: contextRingSize, top: (h - contextRingSize) / 2, pointerEvents: 'none' }} />
  </Button>;
}

/** Android overlays this row on the transcript; desktop/headless uses it in the header slot. */
export function NativeChatHeader(props: { target: ChatTarget; title: JSX.Element; fusion?: ReturnType<typeof createGlassFusion>; current: () => boolean; autoRead?: HeaderAutoRead; chrome?: ChatChromeState; outsideTouch?: TouchProps; /** Draws the header over the transcript like Android; used by iOS inside the detail pane. */ inPage?: boolean; /** Omitted when the page has nothing to go back to. */ onBack?: () => void; /** Shown in the leading slot when there is no back button (e.g. wide sidebar toggle). */ leading?: JSX.Element; /** Shown beside the actions menu to close the right side pane. */ onClose?: () => void; canBtw?: boolean; onOptions: (option: ChatHeaderOption) => void }) {
  const android = platform.os === 'android', layout = android ? androidChatHeaderLayout : chatHeaderLayout, overlay = android || !!props.inPage, edgeInsets = useEdgeInsets();
  const grouped = () => props.fusion?.enabled() === true;
  const top = () => android ? Math.max(safeArea().top, layout.top) : safeArea().top + layout.top;
  const fadeHeight = () => top() + layout.contentHeight + HEADER_FADE_LENGTH, progress = () => props.chrome?.dock ?? 0, noTouch = () => progress() > 0;
  const hasLeading = () => !!props.onBack || !!props.leading || !props.onClose;
  return <View testID="chat-header-root" class={overlay ? 'shrink-0' : 'shrink-0 bg-background'} onTouchStartCapture={props.outsideTouch?.onTouchStartCapture} onTouchMoveCapture={props.outsideTouch?.onTouchMoveCapture} onTouchEndCapture={props.outsideTouch?.onTouchEndCapture} onTouchCancelCapture={props.outsideTouch?.onTouchCancelCapture} accessibilityElementsHidden={overlay && noTouch()} style={{ paddingTop: top(), paddingHorizontal: Math.max(layout.edge, edgeInsets().left, edgeInsets().right), pointerEvents: overlay && noTouch() ? 'none' : 'box-none', ...(overlay ? { position: 'absolute', left: 0, right: 0, top: 0, zIndex: 2, opacity: 1 - progress(), transform: progress() > 0 ? [{ translateY: -fadeHeight() * progress() }] : undefined, transitionProperty: 'opacity, transform', transitionDuration: reduceMotion() ? 0 : 180, transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)' } : {}) }}>
    <If when={overlay}><View testID="chat-header-fade" accessible={false} accessibilityElementsHidden style={{ position: 'absolute', top: 0, left: 0, right: 0, height: fadeHeight(), pointerEvents: 'none', ...headerFadeStyle(fadeHeight(), safeArea().top, undefined, grouped()) }} /></If>
    <View testID="chat-header-row" {...(props.fusion?.available() ? props.fusion.touch : {})} class="flex-row items-center" style={{ height: layout.contentHeight, gap: layout.columnGap, pointerEvents: 'box-none' }}>
      <If when={grouped()}><View accessible={false} accessibilityElementsHidden style={{ position: 'absolute', left: 0, right: 0, top: (layout.contentHeight - layout.button) / 2, height: layout.button, pointerEvents: 'none' }}>
        <GlassFusionPlate fusion={props.fusion!} titleWidth={chatHeaderTitleWidth(paneSize().width, edgeInsets().left, edgeInsets().right)} />
      </View></If>
      <If when={hasLeading()}><View class="items-start justify-center" style={{ width: layout.button, pointerEvents: 'box-none' }}><If when={!!props.onBack} else={props.leading}><ChatHeaderBack fusionFill={props.fusion?.fill()} onPress={() => props.onBack?.()} /></If></View></If>
      <View class="flex-1 min-w-0 items-center justify-center" style={{ pointerEvents: 'box-none' }}>{props.title}</View>
      <View class="flex-row items-center justify-end shrink-0" style={{ minWidth: layout.button, gap: layout.actionGap, pointerEvents: 'box-none' }}><ChatHeaderActions fusionFill={props.fusion?.fill()} target={props.target} current={props.current} autoRead={props.autoRead} canBtw={props.canBtw} onOptions={props.onOptions} /><If when={!!props.onClose}><ChatHeaderClose fusionFill={props.fusion?.fill()} disabled={!props.current()} onPress={() => props.onClose?.()} /></If></View>
    </View>
  </View>;
}

export function ChatHeaderActions(props: { native?: boolean; fusionFill?: ViewStyle; target: ChatTarget; current: () => boolean; autoRead?: HeaderAutoRead; canBtw?: boolean; onError?: (error: unknown) => void; onOptions: (option: ChatHeaderOption) => void }) {
  const menu = signal(false), systemMenu = platform.os === 'ios' && Number.parseInt(platform.version, 10) > 0, android = platform.os === 'android';
  const current = () => props.current() && lifecycle() === 'active';
  effect(() => { if (!current()) menu.set(false); });
  const select = (option: ChatHeaderOption) => { if (!current()) return; menu.set(false); if (option === 'auto-read') { if (props.autoRead?.available) props.autoRead.onToggle(); } else props.onOptions(option); };
  const workspaceItems = () => ([
    { id: 'new-session', label: t('mobile.menu.newSession'), icon: 'chat-new', symbol: 'bubble.left.and.bubble.right' },
    ...(props.canBtw ? [{ id: 'btw', label: t('chat.btw.title'), icon: 'chat-thread', symbol: 'text.bubble' } as const] : []),
    { id: 'files', label: t('mobile.menu.files'), icon: 'file-text', symbol: 'doc.text' },
    { id: 'changes', label: t('mobile.menu.changes'), icon: 'file-edit', symbol: 'square.and.pencil' },
    { id: 'mcp', label: t('mobile.menu.mcp'), icon: 'mcp', symbol: 'puzzlepiece.extension' },
    { id: 'refresh', label: t('sessions.sidebar.session.menu.refreshTranscript'), icon: 'refresh', symbol: 'arrow.clockwise' },
    { id: 'remote-desktop', label: t('remoteDesktop.title'), icon: 'computer', symbol: 'desktopcomputer' },
    ...(props.autoRead ? [{ id: 'auto-read', label: t('mobile.menu.autoRead'), icon: 'volume-up', symbol: 'speaker.wave.2', checked: props.autoRead.preferred, disabled: !props.autoRead.available } as const] : []),
  ] as const).filter(i => !props.target.remote || i.id === 'refresh' || i.id === 'files' || i.id === 'changes' || (i.id === 'new-session' && !!props.target.remoteProject));
  const buttonClass = () => props.native || android ? 'rounded-full items-center justify-center' : circle;
  const size = () => android ? androidChatHeaderLayout.button : props.native ? 44 : chatHeaderLayout.button;
  const roundGlassMenu = systemMenu && props.native && Number.parseInt(platform.version, 10) >= 26;
  const glassMenu = () => android && androidGlass(), nativeMorph = () => androidMenuMorph();
  const buttonSize = () => ({ width: size(), height: size(), borderRadius: 999, ...(android ? (props.fusionFill ?? androidFloatingSurface()) : roundGlassMenu ? { glassEffect: 'regular' as const } : systemMenu && props.native ? {} : { backdropFilter: 'blur(20px)' }), ...(glassMenu() && !nativeMorph() && menu() ? { opacity: 0 } : {}), ...(android && mobilePressTransition('icon')) });
  const rowStyle = () => ({ height: glassMenu() ? 48 : 46, ...(glassMenu() ? { transitionProperty: 'transform, background-color', transitionTimingFunction: 'spring(460, 26)' as const } : android && mobilePressTransition('row')) });
  const glassItemActive = () => ({ backgroundColor: `color-mix(in srgb, ${token('foreground')} 11%, transparent)`, transform: [{ scale: 0.985 }] });
  return <View class="flex-row items-center shrink-0" style={{ height: size() }}>
    {systemMenu ? <MenuButton testID="chat-header-options" class={buttonClass()} style={buttonSize()} disabled={!current()} accessibilityLabel={t('mobile.menu.titleAria')} items={workspaceItems().map(i => ({ id: i.id, label: i.label, icon: i.symbol, ...('checked' in i ? { checked: i.checked, disabled: i.disabled } : {}) }))} onSelect={({ id }) => { const i = workspaceItems().find(o => o.id === id); if (i && current() && !('disabled' in i && i.disabled)) { chatPressFeedback(); select(i.id); } }}><Icon name="more-2" size={20} /></MenuButton> :
    <ChatHeaderPopup native={props.native} anchorID="chat-header-options" current={current} onError={e => props.onError?.(e)} open={menu()} placement="bottom" align="end" offset={glassMenu() ? -androidChatHeaderLayout.button : 8} margin={16} popupClass={glassMenu() ? 'rounded-[24px] p-1.5 gap-0.5' : android ? 'rounded-2xl' : 'bg-card rounded-2xl border border-border'} popupStartingClass={nativeMorph() ? undefined : androidGlassMotion() ? 'opacity-0 scale-75' : undefined} popupEndingClass={androidGlassMotion() ? 'opacity-0 scale-90' : undefined} popupStyle={{ width: 224, ...(android ? androidMenuSurface('top right', menu()) : { backdropFilter: 'blur(20px)' }) }} onOpenChange={e => { if (current()) menu.set(e.open); }} trigger={onPress => <Button onPress={() => { if (current()) { chatPressFeedback(); onPress?.(); } }} disabled={!current()} testID="chat-header-options" class={buttonClass()} style={buttonSize()} activeStyle={android ? mobilePressActiveStyle('icon') : undefined} accessibilityLabel={t('mobile.menu.titleAria')}><Icon name="more-2" size={20} /></Button>}>
      <Each of={workspaceItems()} key={i => i.id}>{(item, idx) => {
        const disabled = () => item().id === 'auto-read' && !props.autoRead?.available, selected = () => item().id === 'auto-read' && props.autoRead?.preferred, press = () => { if (!disabled()) { chatPressFeedback(); select(item().id); } };
        const rowClass = glassMenu()
          ? 'px-3.5 rounded-[18px] flex-row items-center gap-3 disabled:opacity-45'
          : 'px-4 flex-row items-center gap-3 disabled:opacity-60' + (android ? '' : ' active:bg-accent') + (idx() === 0 ? '' : ' border-t border-border/30');
        const rowActive = () => glassMenu() ? glassItemActive() : android ? mobilePressActiveStyle('row') : undefined;
        const body = () => <><Icon name={item().icon} size={glassMenu() ? 19 : 20} color={String(glassMenu() ? token('foreground') : token('muted-foreground'))} /><Text class={glassMenu() ? 'text-foreground flex-1 min-w-0' : 'text-sm text-foreground flex-1 min-w-0'} style={{ numberOfLines: 1, ...(glassMenu() ? { fontSize: 15, lineHeight: 20 } : {}) }}>{item().label}</Text><If when={selected()}><Icon name="check" size={17} color={String(glassMenu() ? token('foreground') : token('muted-foreground'))} /></If></>;
        return <If when={item().id === 'auto-read'} else={<Button testID={`chat-menu-${item().id}`} disabled={disabled()} class={rowClass} style={rowStyle()} activeStyle={rowActive()} onPress={press}>{body()}</Button>}><Toggle testID={`chat-menu-${item().id}`} pressed={selected() === true} disabled={disabled()} accessibilityLabel={item().label} class={rowClass} style={rowStyle()} activeStyle={rowActive()} onChange={press}>{body()}</Toggle></If>;
      }}</Each>
    </ChatHeaderPopup>}
  </View>;
}
