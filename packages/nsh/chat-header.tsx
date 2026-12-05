import { colorScheme, effect, Image, lifecycle, platform, reduceMotion, safeArea, signal, Text, token, View, windowSize, type JSX, type TouchProps } from 'nsh';
import { Button, MenuButton, Toggle } from 'nsh/base';
import { chatPressFeedback } from './chat-haptics';
import { Icon } from './Icon';
import { t } from './i18n';
import type { ChatTarget } from './model';
import { androidChatHeaderLayout, chatHeaderLayout, chatHeaderTitleWidth } from './chat-header-layout';
import type { ChatChromeState } from './chat-chrome';
import { nativeAgentPaletteTokens } from './appearance';
import yuriDark from '../ui/src/lib/theme/themes/yuri-2-dark.json';
import yuriLight from '../ui/src/lib/theme/themes/yuri-2-light.json';
import { ChatHeaderPopup } from './chat-header-popup';
import { androidFloatingSurface, androidMenuSurface } from './glass-surface';
import { HEADER_FADE_LENGTH } from './outer-header-core';
import { headerFadeStyle } from './outer-header';

const circle = 'rounded-full bg-secondary border border-border items-center justify-center active:bg-accent';
const circleSize = { width: chatHeaderLayout.button, height: chatHeaderLayout.button };
const contextRingSize = 20;
const contextRingInset = 10;

export function ChatHeaderBack(props: { onPress: () => void }) {
  const android = platform.os === 'android';
  return <Button testID="chat-header-back" class={android ? 'rounded-full items-center justify-center active:bg-accent' : circle}
    style={android ? { width: androidChatHeaderLayout.button, height: androidChatHeaderLayout.button, borderRadius: 999, ...androidFloatingSurface() } : { ...circleSize, backdropFilter: 'blur(20px)' }}
    accessibilityLabel={t('header.actions.backAria')} onPress={() => { chatPressFeedback(); props.onPress(); }}><Icon name="arrow-left-s" size={20} /></Button>;
}

export function ChatHeaderTitle(props: { title: string; subtitle?: string; contextRatio?: number; open: boolean; disabled?: boolean; onPress: () => void }) {
  const ios = platform.os === 'ios', android = platform.os === 'android';
  const height = android ? androidChatHeaderLayout.button : 44;
  const width = () => chatHeaderTitleWidth(windowSize().width, safeArea().left, safeArea().right);
  return <Button testID="chat-header-details" class="items-center justify-center active:bg-accent"
    style={{ width: width(), maxWidth: '100%', height, borderRadius: height / 2,
      ...(android ? androidFloatingSurface() : ios ? { glassEffect: 'regular', backdropFilter: 'blur(20px)' } : { backgroundColor: token('secondary'), borderWidth: 1, borderColor: token('border') }) }}
    accessibilityLabel={props.title} accessibilityHint={t('mobile.header.openMetadataAria')}
    accessibilityValue={props.subtitle ? { text: props.subtitle } : undefined} accessibilityState={{ expanded: props.open }}
    disabled={props.disabled} onPress={() => { chatPressFeedback(); props.onPress(); }}>
    <View class="w-full min-w-0" style={{ paddingHorizontal: contextRingInset + contextRingSize + 8, pointerEvents: 'none' }}>
      <Text testID="chat-header-title" class="font-semibold text-foreground text-center" style={{ fontSize: 15, lineHeight: 18, numberOfLines: 1 }}>{props.title}</Text>
      <If when={!!props.subtitle}><Text testID="chat-header-subtitle" class="text-muted-foreground text-center" style={{ fontSize: 11, lineHeight: 14, numberOfLines: 1 }}>{props.subtitle}</Text></If>
    </View>
    <Image src={contextRing(props.contextRatio ?? 0)} fadeDuration={0} accessible={false} accessibilityElementsHidden
      style={{ position: 'absolute', right: contextRingInset, width: contextRingSize, height: contextRingSize, top: (height - contextRingSize) / 2, pointerEvents: 'none' }} />
  </Button>;
}

export type HeaderAutoRead = { preferred: boolean; available: boolean; onToggle: () => void };

export function chatHeaderContextColor(ratio: number) {
  if (ratio >= .9) return String(token('destructive'));
  if (ratio >= .75) return nativeAgentPaletteTokens()['--status-warning'] ?? (colorScheme() === 'dark' ? yuriDark : yuriLight).colors.status.warning;
  return String(token('success'));
}

function contextRing(ratio: number) {
  const center = contextRingSize / 2, radius = center - 2;
  const circumference = 2 * Math.PI * radius;
  const circle = `cx="${center}" cy="${center}" r="${radius}" fill="none" stroke-width="2"`;
  const track = `<circle ${circle} stroke="${token('muted-foreground')}" stroke-opacity=".4"/>`;
  const fill = ratio > 0 ? `<circle ${circle} stroke="${chatHeaderContextColor(ratio)}" stroke-linecap="round" stroke-dasharray="${circumference * Math.min(1, ratio)} ${circumference}" transform="rotate(-90 ${center} ${center})"/>` : '';
  return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${contextRingSize}" height="${contextRingSize}" viewBox="0 0 ${contextRingSize} ${contextRingSize}">${track}${fill}</svg>`);
}

/** Android overlays this row on the transcript; desktop/headless uses it in the header slot. */
export function NativeChatHeader(props: { target: ChatTarget; title: JSX.Element; current: () => boolean; autoRead?: HeaderAutoRead; chrome?: ChatChromeState; outsideTouch?: TouchProps; onBack: () => void; onOptions: (option: ChatHeaderOption) => void }) {
  const android = platform.os === 'android';
  const layout = android ? androidChatHeaderLayout : chatHeaderLayout;
  const top = () => android ? Math.max(safeArea().top, layout.top) : safeArea().top + layout.top;
  const fadeHeight = () => top() + layout.contentHeight + HEADER_FADE_LENGTH;
  const progress = () => props.chrome?.dock ?? 0;
  const noTouch = () => progress() > 0;
  const edge = () => Math.max(layout.edge, safeArea().left, safeArea().right);
  return <View testID="chat-header-root" class={android ? 'shrink-0' : 'shrink-0 bg-background'}
    onTouchStartCapture={props.outsideTouch?.onTouchStartCapture}
    onTouchMoveCapture={props.outsideTouch?.onTouchMoveCapture}
    onTouchEndCapture={props.outsideTouch?.onTouchEndCapture}
    onTouchCancelCapture={props.outsideTouch?.onTouchCancelCapture}
    accessibilityElementsHidden={android && noTouch()} style={{
      paddingTop: top(), paddingHorizontal: edge(),
      pointerEvents: android && noTouch() ? 'none' : 'box-none',
      ...(android ? { position: 'absolute', left: 0, right: 0, top: 0, zIndex: 2,
        opacity: 1 - progress(), transform: progress() > 0 ? [{ translateY: -fadeHeight() * progress() }] : undefined,
        transitionProperty: 'opacity, transform', transitionDuration: reduceMotion() ? 0 : 180,
        transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)' } : {}),
    }}>
    <If when={android}><View testID="chat-header-fade" accessible={false} accessibilityElementsHidden style={{
      position: 'absolute', top: 0, left: 0, right: 0, height: fadeHeight(), pointerEvents: 'none',
      ...headerFadeStyle(fadeHeight(), safeArea().top),
    }} /></If>
    <View testID="chat-header-row" class="flex-row items-center" style={{ height: layout.contentHeight, gap: layout.columnGap, pointerEvents: 'box-none' }}>
      <View class="items-start justify-center" style={{ width: layout.button, pointerEvents: 'box-none' }}><ChatHeaderBack onPress={props.onBack} /></View>
      <View class="flex-1 min-w-0 items-center justify-center" style={{ pointerEvents: 'box-none' }}>
        {props.title}
      </View>
      <View class="items-end justify-center shrink-0" style={{ width: layout.button, pointerEvents: 'box-none' }}><ChatHeaderActions target={props.target} current={props.current} autoRead={props.autoRead} onOptions={props.onOptions} /></View>
    </View>
  </View>;
}

export type ChatHeaderOption = 'new-session' | 'files' | 'changes' | 'mcp' | 'selection' | 'search' | 'refresh' | 'auto-read' | 'remote-desktop';

export function ChatHeaderActions(props: { native?: boolean; target: ChatTarget; current: () => boolean; autoRead?: HeaderAutoRead; onError?: (error: unknown) => void; onOptions: (option: ChatHeaderOption) => void }) {
  const menu = signal(false);
  const systemMenu = platform.os === 'ios' && Number.parseInt(platform.version, 10) > 0;
  const current = () => props.current() && lifecycle() === 'active';
  effect(() => { if (!current()) menu.set(false); });
  function select(option: ChatHeaderOption) {
    if (!current()) return;
    menu.set(false);
    if (option === 'auto-read') {
      if (props.autoRead?.available) props.autoRead.onToggle();
    } else props.onOptions(option);
  }
  const workspaceItems = () => ([
    { id: 'new-session', label: t('mobile.menu.newSession'), icon: 'chat-new', symbol: 'bubble.left.and.bubble.right' },
    { id: 'files', label: t('mobile.menu.files'), icon: 'file-text', symbol: 'doc.text' },
    { id: 'changes', label: t('mobile.menu.changes'), icon: 'file-edit', symbol: 'square.and.pencil' },
    { id: 'mcp', label: t('mobile.menu.mcp'), icon: 'mcp', symbol: 'puzzlepiece.extension' },
    { id: 'refresh', label: t('sessions.sidebar.session.menu.refreshTranscript'), icon: 'refresh', symbol: 'arrow.clockwise' },
    { id: 'remote-desktop', label: t('remoteDesktop.title'), icon: 'computer', symbol: 'desktopcomputer' },
    ...(props.autoRead ? [{ id: 'auto-read', label: t('mobile.menu.autoRead'), icon: 'volume-up', symbol: 'speaker.wave.2', checked: props.autoRead.preferred, disabled: !props.autoRead.available } as const] : []),
  ] as const).filter(item => !props.target.remote || item.id === 'refresh' || item.id === 'files' || item.id === 'changes' || item.id === 'new-session' && !!props.target.remoteProject);
  const android = platform.os === 'android';
  const buttonClass = () => props.native || android ? 'rounded-full items-center justify-center active:bg-accent' : circle;
  const size = () => android ? androidChatHeaderLayout.button : props.native ? 44 : chatHeaderLayout.button;
  const roundGlassMenu = systemMenu && props.native && Number.parseInt(platform.version, 10) >= 26;
  const buttonSize = () => ({
    width: size(), height: size(),
    borderRadius: 999,
    ...(android ? androidFloatingSurface() : roundGlassMenu ? { glassEffect: 'regular' as const } : systemMenu && props.native ? {} : { backdropFilter: 'blur(20px)' }),
  });
  return <View class="flex-row items-center shrink-0" style={{ height: size() }}>
    {systemMenu ? <MenuButton testID="chat-header-options" class={buttonClass()} style={buttonSize()}
      disabled={!current()} accessibilityLabel={t('mobile.menu.titleAria')}
      items={workspaceItems().map(item => ({ id: item.id, label: item.label, icon: item.symbol, ...('checked' in item ? { checked: item.checked, disabled: item.disabled } : {}) }))}
      onSelect={({ id }) => {
        const item = workspaceItems().find(option => option.id === id);
        if (!item || !current() || ('disabled' in item && item.disabled)) return;
        chatPressFeedback();
        select(item.id);
      }}><Icon name="more-2" size={20} /></MenuButton> :
    <ChatHeaderPopup native={props.native} anchorID="chat-header-options" current={current} onError={error => props.onError?.(error)} open={menu()} placement="bottom" align="end" offset={8} margin={16} popupClass={android ? 'rounded-2xl' : 'bg-card rounded-2xl border border-border'} popupStyle={{ width: 220, ...(android ? androidMenuSurface() : { backdropFilter: 'blur(20px)' }) }} onOpenChange={event => { if (current()) menu.set(event.open); }}
      trigger={onPress => <Button onPress={() => { if (current()) { chatPressFeedback(); onPress?.(); } }} disabled={!current()} testID="chat-header-options" class={buttonClass()} style={buttonSize()} accessibilityLabel={t('mobile.menu.titleAria')}><Icon name="more-2" size={20} /></Button>}>
      <Each of={workspaceItems()} key={item => item.id}>{(item, index) => <WorkspaceAction id={item().id} first={index() === 0} label={item().label} icon={item().icon}
        selected={item().id === 'auto-read' && props.autoRead?.preferred}
        disabled={item().id === 'auto-read' && !props.autoRead?.available} select={select} />}</Each>
    </ChatHeaderPopup>}
  </View>;
}

function WorkspaceAction(props: { id: ChatHeaderOption; label: string; icon: Parameters<typeof Icon>[0]['name']; first?: boolean; selected?: boolean; disabled?: boolean; select: (option: ChatHeaderOption) => void }) {
  const press = () => { if (!props.disabled) { chatPressFeedback(); props.select(props.id); } };
  const content = () => <><Icon name={props.icon} size={20} color={String(token('muted-foreground'))} /><Text class="text-sm text-foreground flex-1 min-w-0" style={{ numberOfLines: 1 }}>{props.label}</Text><If when={props.selected}><Icon name="check" size={16} color={String(token('muted-foreground'))} /></If></>;
  const rowClass = 'px-4 flex-row items-center gap-3 active:bg-accent disabled:opacity-60' + (props.first ? '' : ' border-t border-border/30');
  return <If when={props.id === 'auto-read'} else={<Button testID={`chat-menu-${props.id}`} disabled={props.disabled} class={rowClass} style={{ height: 46 }} onPress={press}>{content()}</Button>}>
    <Toggle testID={`chat-menu-${props.id}`} pressed={props.selected === true} disabled={props.disabled} accessibilityLabel={props.label} class={rowClass} style={{ height: 46 }} onChange={press}>{content()}</Toggle>
  </If>;
}
