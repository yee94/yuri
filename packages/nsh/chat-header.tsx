import { cleanup, colorScheme, effect, Image, lifecycle, platform, reduceMotion, safeArea, Scroll, signal, Text, token, untracked, View, windowSize } from 'nsh';
import { Button, MenuButton, Toggle } from 'nsh/base';
import { chatPressFeedback } from './chat-haptics';
import { Icon } from './Icon';
import { t } from './i18n';
import { createPageOperations, type PageOperation } from './page-operations';
import { type ChatTarget } from './model';
import { createChatHeaderMetadata, type ChatHeaderMetadata } from './chat-header-metadata';
import { HeaderQuotaPanel } from './chat-header-quota-ui';
import { formatContextTokens } from '../ui/src/mobile/chat/mobileContextUsage';
import yuriDark from '../ui/src/lib/theme/themes/yuri-2-dark.json';
import yuriLight from '../ui/src/lib/theme/themes/yuri-2-light.json';
import { androidChatHeaderLayout, chatHeaderLayout, chatMetadataGeometry } from './chat-header-layout';
import type { ChatChromeState } from './chat-chrome';
import { NativeChatHeaderPress } from './chat-chrome-native';
import { ChatHeaderPopup } from './chat-header-popup';
import { androidFloatingSurface, androidMenuSurface } from './glass-surface';
import { HEADER_FADE_LENGTH } from './outer-header-core';
import { headerFadeStyle } from './outer-header';

type HeaderHistory = {
  ready: () => boolean;
  seeded: () => boolean;
  page: NonNullable<Parameters<typeof createChatHeaderMetadata>[0]['messagePage']>;
};

const circle = 'rounded-full bg-secondary border border-border items-center justify-center active:bg-accent';
const circleSize = { width: chatHeaderLayout.button, height: chatHeaderLayout.button };

function contextColor(percentage?: number): string {
  if (percentage === undefined) return String(token('muted-foreground'));
  if (percentage >= .9) return String(token('destructive'));
  // Native's current token schema has no warning entry; consume Yuri's owning semantic token.
  if (percentage >= .75) return (colorScheme() === 'dark' ? yuriDark : yuriLight).colors.status.warning;
  return String(token('success'));
}

export function ChatHeaderBack(props: { onPress: () => void }) {
  const android = platform.os === 'android';
  return <Button testID="chat-header-back" class={android ? 'rounded-full items-center justify-center active:bg-accent' : circle}
    style={android ? { width: androidChatHeaderLayout.button, height: androidChatHeaderLayout.button, borderRadius: 999, ...androidFloatingSurface() } : { ...circleSize, backdropFilter: 'blur(20px)' }}
    accessibilityLabel={t('header.actions.backAria')} onPress={() => { chatPressFeedback(); props.onPress(); }}><Icon name="arrow-left-s" size={20} /></Button>;
}

export function ChatHeaderTitle(props: { title: string }) {
  return <Text testID="chat-header-title" class="w-full text-base font-semibold text-foreground text-center"
    style={{ numberOfLines: 1, ...(platform.os === 'android' ? { maxWidth: androidChatHeaderLayout.titleMaxWidth, fontSize: androidChatHeaderLayout.titleSize, fontWeight: '650', lineHeight: androidChatHeaderLayout.titleSize * 1.4 } : {}) }}>{props.title}</Text>;
}

export type HeaderAutoRead = { preferred: boolean; available: boolean; onToggle: () => void };
/** Android overlays this row on the transcript; desktop/headless uses it in the header slot. */
export function NativeChatHeader(props: { target: ChatTarget; title?: string; active: boolean; busy: boolean; current: () => boolean; operation?: () => PageOperation | null; history?: HeaderHistory; autoRead?: HeaderAutoRead; subtitle?: string; chrome?: ChatChromeState; onBack: () => void; onOptions: (option: ChatHeaderOption) => void }) {
  const android = platform.os === 'android';
  const layout = android ? androidChatHeaderLayout : chatHeaderLayout;
  const top = () => android ? Math.max(safeArea().top, layout.top) : safeArea().top + layout.top;
  const fadeHeight = () => top() + layout.contentHeight + HEADER_FADE_LENGTH;
  const progress = () => props.chrome?.swap.progress ?? 0;
  const noTouch = () => progress() > 0 || props.chrome?.swap.phase === 'tracking';
  return <View testID="chat-header-root" class={android ? 'shrink-0' : 'shrink-0 bg-background'}
    accessibilityElementsHidden={android && noTouch()} style={{
      paddingTop: top(), paddingLeft: Math.max(layout.edge, safeArea().left), paddingRight: Math.max(layout.edge, safeArea().right),
      pointerEvents: android && noTouch() ? 'none' : 'box-none',
      ...(android ? { position: 'absolute', left: 0, right: 0, top: 0, zIndex: 2,
        opacity: 1 - progress(), transform: progress() > 0 ? [{ translateY: -fadeHeight() * progress() }] : undefined,
        transitionProperty: 'opacity, transform', transitionDuration: !reduceMotion() && props.chrome?.swap.phase === 'snapping' ? 240 : 0,
        transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)' } : {}),
    }}>
    <If when={android}><View testID="chat-header-fade" accessible={false} accessibilityElementsHidden style={{
      position: 'absolute', top: 0, left: 0, right: 0, height: fadeHeight(), pointerEvents: 'none',
      ...headerFadeStyle(fadeHeight(), safeArea().top),
    }} /></If>
    <View testID="chat-header-row" class="flex-row items-center" style={{ height: layout.contentHeight, gap: layout.columnGap }}>
      <View class="items-start justify-center" style={{ width: layout.leadingColumn }}><ChatHeaderBack onPress={props.onBack} /></View>
      <View class="flex-1 min-w-0 items-center justify-center" style={{ paddingHorizontal: layout.titleInset }}>
        <ChatHeaderTitle title={props.title ?? props.target.title} />
        <If when={!!props.subtitle}><Text class="text-xs text-muted-foreground text-center" style={{ numberOfLines: 1 }}>{props.subtitle}</Text></If>
      </View>
      <ChatHeaderActions target={props.target} active={props.active} busy={props.busy} current={props.current} operation={props.operation} history={props.history} autoRead={props.autoRead} onOptions={props.onOptions} />
    </View>
  </View>;
}

/** Real measured context only. Unknown/pending is an open neutral track, not zero. */
function ContextRing(props: { metadata: ChatHeaderMetadata; compact?: boolean }) {
  const size = props.compact ? 18 : 22;
  const center = size / 2;
  const radius = props.compact ? 7.5 : 8;
  const circumference = 2 * Math.PI * radius;
  const source = () => {
    const value = props.metadata;
    const measured = !value.pending && !value.contextStale && value.tokens !== undefined && value.limit !== undefined;
    const percentage = measured ? Math.min(1, value.tokens! / value.limit!) : undefined;
    const color = contextColor(percentage);
    const track = String(token('border'));
    const arc = percentage === undefined ? 12 : circumference * percentage;
    return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><circle cx="${center}" cy="${center}" r="${radius}" fill="none" stroke="${track}" stroke-width="3"/><circle cx="${center}" cy="${center}" r="${radius}" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round" stroke-dasharray="${arc} ${circumference}" transform="rotate(-90 ${center} ${center})"/></svg>`);
  };
  return <Image src={source()} style={{ width: size, height: size }} />;
}

export type ChatHeaderOption = 'new-session' | 'files' | 'changes' | 'mcp' | 'selection' | 'search' | 'refresh' | 'auto-read' | 'remote-desktop';

export function ChatHeaderActions(props: { native?: boolean; target: ChatTarget; active: boolean; busy: boolean; current: () => boolean; operation?: () => PageOperation | null; history?: HeaderHistory; autoRead?: HeaderAutoRead; onError?: (error: unknown) => void; onOptions: (option: ChatHeaderOption) => void }) {
  const own = props.operation ? undefined : createPageOperations(props.current);
  const operation = props.operation ?? own!.operation;
  const metadata = signal<ChatHeaderMetadata>({ loading: false, errors: [] }), open = signal(false), menu = signal(false);
  const systemMenu = platform.os === 'ios' && Number.parseInt(platform.version, 10) > 0;
  const current = () => props.current() && operation()?.current() === true && props.active && lifecycle() === 'active';
  let controller: ReturnType<typeof createChatHeaderMetadata> | undefined, assigned: PageOperation | null | undefined;
  cleanup(() => controller?.dispose());
  effect(() => {
    const lane = operation();
    if (lane !== assigned) {
      controller?.dispose(); controller = undefined; assigned = lane;
      open.set(false); menu.set(false);
      if (lane && !props.target.remote) controller = createChatHeaderMetadata({ target: props.target, current: () => assigned === lane && lane.current() && props.current() && props.active && lifecycle() === 'active', read: lane.request, messagePage: props.history?.page, changed: value => { if (assigned === lane && lane.current()) metadata.set(value); } });
    }
    const visible = props.active && lifecycle() === 'active', busy = props.busy;
    if (!visible) { open.set(false); menu.set(false); controller?.cancel(); return; }
    const historyReady = props.history?.ready(), historySeeded = props.history?.seeded();
    if (!busy && (!props.history || historyReady || historySeeded)) untracked(() => { void controller?.refresh(); });
  });
  function showMetadata(value: boolean) {
    if (!current() || value === open()) return;
    open.set(value);
    if (!value) return;
    menu.set(false);
    void controller?.refresh();
    void controller?.refreshQuotas(true);
  }
  // iOS 26 cancels a touch that begins on a bar-item view before `onPress`; the native owner reports the tap instead.
  // Both routes toggle from the state at press-down and ignore each other within a press, so one tap toggles once.
  // The open panel's overlay reports that same press-down as an outside press and closes before `onPress` arrives.
  const downState: Record<string, { open: boolean; menu: boolean; at: number; claimed: boolean }> = {};
  const noteDown = (id: string) => { downState[id] = { open: open(), menu: menu(), at: Date.now(), claimed: false }; };
  // One press-down is answered once, by whichever route arrives first.
  const claimPress = (id: string) => { const down = downState[id]; if (down?.claimed) return false; if (down) down.claimed = true; return true; };
  function acceptPress(id: string) {
    if (!current() || platform.os === 'ios' && !claimPress(id)) return false;
    chatPressFeedback();
    return true;
  }
  function setMenu(value: boolean) { if (current()) { menu.set(value); if (value) open.set(false); } }
  function nativePress(id: string) {
    if (systemMenu && id === 'chat-header-options') return;
    if (id !== 'chat-header-metadata' && id !== 'chat-header-options' || !acceptPress(id)) return;
    togglePressed(id);
  }
  function togglePressed(id: 'chat-header-metadata' | 'chat-header-options') {
    const down = downState[id], fresh = !!down && Date.now() - down.at < 1500;
    if (id === 'chat-header-metadata') showMetadata(!(fresh ? down.open : open()));
    else if (id === 'chat-header-options') setMenu(!(fresh ? down.menu : menu()));
  }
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
    { id: 'changes', label: t('mobile.menu.changes'), icon: 'git-branch', symbol: metadata().dirty ? 'exclamationmark.circle.fill' : 'arrow.triangle.branch' },
    { id: 'mcp', label: t('mobile.menu.mcp'), icon: 'mcp', symbol: 'puzzlepiece.extension' },
    { id: 'refresh', label: t('sessions.sidebar.session.menu.refreshTranscript'), icon: 'refresh', symbol: 'arrow.clockwise' },
    { id: 'remote-desktop', label: t('remoteDesktop.title'), icon: 'computer', symbol: 'desktopcomputer' },
    ...(props.autoRead ? [{ id: 'auto-read', label: t('mobile.menu.autoRead'), icon: 'volume-up', symbol: 'speaker.wave.2', checked: props.autoRead.preferred, disabled: !props.autoRead.available } as const] : []),
  ] as const).filter(item => !props.target.remote || item.id === 'refresh');
  const contextLabel = () => metadata().pending ? t('contextUsage.pending') : metadata().tokens === undefined ? t('common.unavailable') : `${formatContextTokens(metadata().tokens!)}/${metadata().limit === undefined ? '—' : formatContextTokens(metadata().limit!)}`;
  const percentage = () => metadata().tokens !== undefined && metadata().limit !== undefined && !metadata().pending ? `${(metadata().tokens! / metadata().limit! * 100).toFixed(1)}%` : '';
  const panel = () => chatMetadataGeometry(windowSize().width, windowSize().height, safeArea().top, safeArea().bottom);
  const sharesSystemBackground = () => props.native && platform.os === 'ios' && props.target.kind === 'session';
  const android = platform.os === 'android';
  const buttonClass = () => props.native || android ? 'rounded-full items-center justify-center active:bg-accent' : circle;
  const size = () => android ? androidChatHeaderLayout.button : props.native ? 32 : chatHeaderLayout.button;
  const buttonSize = () => ({
    width: size(), height: size(),
    borderRadius: 999,
    // UIKit already supplies the glass background for the shared trailing slot.
    ...(android ? androidFloatingSurface() : sharesSystemBackground() ? {} : { backdropFilter: 'blur(20px)' }),
  });
  return <View class="flex-row items-center shrink-0" style={{ gap: chatHeaderLayout.actionGap, height: size() }}>
    <If when={props.native && platform.os === 'ios'}><NativeChatHeaderPress onPress={event => { if ('id' in event) nativePress(event.id); }} accessible={false} accessibilityElementsHidden style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }} /></If>
    <If when={props.target.kind === 'session' && !props.target.remote}><ChatHeaderPopup native={props.native} anchorID="chat-header-metadata" current={current} onError={error => props.onError?.(error)} open={open()} placement="bottom" align="end" offset={panel().offset} margin={panel().margin} popupClass={android ? 'rounded-[20px] p-2' : 'bg-card rounded-[20px] p-2'} popupStyle={{ width: panel().width, maxHeight: panel().maxHeight, ...(android ? androidMenuSurface() : { backdropFilter: 'blur(20px)' }) }}
      onOpenChange={event => showMetadata(event.open)} trigger={onPress => <Button onPressDown={() => noteDown('chat-header-metadata')} onPress={() => { if (acceptPress('chat-header-metadata') && onPress) togglePressed('chat-header-metadata'); }} testID="chat-header-metadata" class={buttonClass()} style={buttonSize()} accessibilityLabel={t('mobile.header.openMetadataAria')}><ContextRing metadata={metadata()} compact={android} /></Button>}>
      <Scroll testID="chat-metadata-panel" style={{ maxHeight: panel().scrollMaxHeight }} contentClass="gap-1">
      <View class="flex-row items-center gap-3 px-3 py-3"><Icon name="git-branch" size={18} /><Text class="text-sm text-muted-foreground">{t('mobile.header.metadata.branch')}</Text><Text class="text-sm font-semibold text-foreground flex-1 text-right" style={{ numberOfLines: 1 }}>{metadata().branch || t(metadata().repository ? 'gitView.branch.detachedHead' : 'common.unavailable')}</Text></View>
      <View class="flex-row items-center gap-3 px-3 py-3"><ContextRing metadata={metadata()} /><Text class="text-sm text-muted-foreground">{t('mobile.header.metadata.context')}</Text><View class="flex-row flex-1 items-baseline justify-end gap-2"><Text class="text-sm font-semibold" style={{ color: contextColor(metadata().contextStale || metadata().pending || metadata().tokens === undefined || metadata().limit === undefined ? undefined : metadata().tokens! / metadata().limit!) }}>{percentage()}</Text><Text testID="chat-metadata-context" class="text-sm text-muted-foreground">{contextLabel()}</Text></View></View>
      <If when={!metadata().loading && !!metadata().model && metadata().limit === undefined}><Text class="text-sm text-muted-foreground">{t('chat.modelControls.metadataUnavailable')}</Text></If>
      <If when={metadata().loading}><Text class="text-sm text-muted-foreground">{t('common.loading')}</Text></If>
      <HeaderQuotaPanel snapshot={metadata().quota} />
      </Scroll>
    </ChatHeaderPopup></If>
    {systemMenu ? <MenuButton testID="chat-header-options" class={buttonClass()} style={buttonSize()}
      disabled={!current()} accessibilityLabel={t('mobile.menu.titleAria')}
      items={workspaceItems().map(item => ({ id: item.id, label: item.label, icon: item.symbol, ...('checked' in item ? { checked: item.checked, disabled: item.disabled } : {}) }))}
      onSelect={({ id }) => {
        const item = workspaceItems().find(option => option.id === id);
        if (!item || !current() || ('disabled' in item && item.disabled)) return;
        open.set(false);
        chatPressFeedback();
        select(item.id);
      }}><Icon name="more-2" size={20} /></MenuButton> :
    <ChatHeaderPopup native={props.native} anchorID="chat-header-options" current={current} onError={error => props.onError?.(error)} open={menu()} placement="bottom" align="end" offset={8} margin={16} popupClass={android ? 'rounded-2xl' : 'bg-card rounded-2xl border border-border'} popupStyle={{ width: 220, ...(android ? androidMenuSurface() : { backdropFilter: 'blur(20px)' }) }} onOpenChange={event => { if (current()) { menu.set(event.open); if (event.open) open.set(false); } }}
      trigger={onPress => <Button onPressDown={() => noteDown('chat-header-options')} onPress={() => { if (acceptPress('chat-header-options') && onPress) togglePressed('chat-header-options'); }} testID="chat-header-options" class={buttonClass()} style={buttonSize()} accessibilityLabel={t('mobile.menu.titleAria')}><Icon name="more-2" size={20} /></Button>}>
      <Each of={workspaceItems()} key={item => item.id}>{(item, index) => <WorkspaceAction id={item().id} first={index() === 0} label={item().label} icon={item().icon}
        dirty={item().id === 'changes' && metadata().dirty} selected={item().id === 'auto-read' && props.autoRead?.preferred}
        disabled={item().id === 'auto-read' && !props.autoRead?.available} select={select} />}</Each>
    </ChatHeaderPopup>}
  </View>;
}

function WorkspaceAction(props: { id: ChatHeaderOption; label: string; icon: Parameters<typeof Icon>[0]['name']; first?: boolean; dirty?: boolean; selected?: boolean; disabled?: boolean; select: (option: ChatHeaderOption) => void }) {
  const press = () => { if (!props.disabled) { chatPressFeedback(); props.select(props.id); } };
  const content = () => <><Icon name={props.icon} size={20} color={String(token('muted-foreground'))} /><Text class="text-sm text-foreground flex-1 min-w-0" style={{ numberOfLines: 1 }}>{props.label}</Text><If when={props.selected}><Icon name="check" size={16} color={String(token('muted-foreground'))} /></If><If when={props.dirty}><View class="rounded-full bg-primary" style={{ width: 8, height: 8 }} /></If></>;
  const rowClass = 'px-4 flex-row items-center gap-3 active:bg-accent disabled:opacity-60' + (props.first ? '' : ' border-t border-border/30');
  return <If when={props.id === 'auto-read'} else={<Button testID={`chat-menu-${props.id}`} disabled={props.disabled} class={rowClass} style={{ height: 46 }} onPress={press}>{content()}</Button>}>
    <Toggle testID={`chat-menu-${props.id}`} pressed={props.selected === true} disabled={props.disabled} accessibilityLabel={props.label} class={rowClass} style={{ height: 46 }} onChange={press}>{content()}</Toggle>
  </If>;
}
