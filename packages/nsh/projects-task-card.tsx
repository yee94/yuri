import { batch, colorScheme, computed, effect, Image, lifecycle, PanResponder, reduceMotion, signal, Text, token, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { Haptics } from 'nsh/mobile';
import type { IconName } from '../ui/src/components/icon/icons';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import type { MobileSessionIndicator } from '../ui/src/mobile/projects/mobileSessionIndicator';
import { Icon } from './Icon';
import { t } from './i18n';
import { projectsStatusColor } from './projects-attention-indicator';
import { NativeProjectIcon } from './projects-icon';
import { SidebarTaskHostIcon } from './sidebar-task-host-icon';
import { configuredProjectIcon, projectArchiveRailColors } from './projects-presentation';
import { nativeAppearance } from './appearance';
import { androidMotionInFlight } from './glass-surface';
import type { Theme } from '../ui/src/types/theme';
import yuriDark from '../ui/src/lib/theme/themes/yuri-2-dark.json';
import yuriLight from '../ui/src/lib/theme/themes/yuri-2-light.json';
import { createStore, createTimeout } from './kit';
import { mobilePressActiveStyle, mobilePressTransition } from './mobile-press-motion';
import { NativeActionMenuButton, supportsAnchoredActionMenu, type NativeActionMenuItem } from './native-action-menu';
import { isSourceDeviceAlreadyInLabel, normalizeSourceDeviceName } from './session-source-device';
import { NativeShimmerText } from './text-motion';

export type TaskRailAction = { id: 'read' | 'pin' | 'settle' | 'restore'; label: I18nKey; accessibilityLabel?: I18nKey; icon: IconName; disabled?: boolean; fullSwipe?: boolean; destructive?: boolean };
const inset = 18, bodyInset = inset + 54, actionSize = 36, railActionWidth = 64, rubberBand = 56, meta = { fontSize: 11, lineHeight: 14, numberOfLines: 1 } as const, noActions: readonly TaskRailAction[] = [];
const swipeActivation = { activeOffsetX: 10, failOffsetY: 12 } as const, revealActivation = { ...swipeActivation, direction: 'left' } as const;

export function taskProjectIconColor(key: string | undefined): string {
  const variant = colorScheme(), colors: Theme['colors'] = (nativeAppearance.current()?.webTheme?.[variant] ?? (variant === 'dark' ? yuriDark : yuriLight)).colors;
  if (key === 'keyword' || key === 'string' || key === 'number' || key === 'type' || key === 'comment') return colors.syntax.base[key];
  if (key === 'constant') return colors.syntax.tokens?.constant ?? token('muted-foreground');
  return key === 'error' || key === 'success' ? colors.status[key] : key === 'primary' ? colors.primary.base : token('muted-foreground');
}

function TaskRunningStatus(props: { startedAt?: number; observedRunningAt?: number; active: boolean }) {
  const svg = () => 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 11 11"><circle cx="5.5" cy="5.5" r="4.65" stroke="${token('border')}" fill="none" stroke-width="1.7"/><circle cx="5.5" cy="5.5" r="4.65" stroke="${projectsStatusColor('info')}" fill="none" stroke-width="1.7" stroke-dasharray="8.2 29.3" stroke-linecap="round"/></svg>`);
  const startAt = () => props.startedAt ?? props.observedRunningAt, elapsed = signal(untracked(startAt) === undefined ? 0 : Math.max(0, Date.now() - untracked(startAt)!)), timer = createTimeout();
  effect(() => {
    const start = startAt(); timer.clear(); if (start === undefined) return;
    const ticking = props.active && lifecycle() === 'active';
    const tick = () => { const s = Math.max(0, Date.now() - start); elapsed.set(s); if (ticking) { const u = s < 60_000 ? 1_000 : 60_000; timer.schedule(tick, u - s % u); } };
    tick();
  });
  const duration = computed(() => { const s = Math.floor(elapsed() / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60); return s < 60 ? `${s}s` : !h ? `${m}m` : `${h}h${m % 60 ? `${m % 60}m` : ''}`; });
  return <View class="flex-row items-center gap-1">
    <View accessibilityLabel={t('sessions.sidebar.session.status.active')}><Image accessible={false} fadeDuration={0} src={svg()} style={{ width: 11, height: 11, animationName: props.active && lifecycle() === 'active' && !reduceMotion() && !androidMotionInFlight() ? 'spin' : 'none', animationDuration: 900, animationIterationCount: 'infinite', animationTimingFunction: 'linear' }} /></View>
    <If when={startAt() !== undefined}><Text class="font-medium" style={{ ...meta, color: projectsStatusColor('info'), fontVariant: ['tabular-nums'] }}>{t('sessions.sidebar.task.runningFor', { duration: props.startedAt === undefined ? `≥${duration()}` : duration() })}</Text></If>
  </View>;
}

/** Full-width flat task row; only this row's transform changes while panning. */
export function ProjectsTaskCard(props: {
  id: string; identity: string; title: string; titleGenerating?: boolean; project?: string; projectIcon?: string; projectColor?: string;
  remoteHostName?: string;
  sourceDeviceName?: string;
  projectMark?: Parameters<typeof NativeProjectIcon>[0]['project']; branch?: string; branchState?: 'loading' | 'no-git' | null; pathLabel?: string; multiPath?: boolean;
  activity: string; startedAt?: number; observedRunningAt?: number; indicator: MobileSessionIndicator; unread: boolean; pinned: boolean;
  current: boolean; selected?: boolean; revealed?: string | null; actions?: readonly TaskRailAction[];
  onReveal?: (id: string | null) => void; onSelect: () => void; onMenu?: () => void; onAction?: (id: TaskRailAction['id']) => void;
  menuItems?: readonly NativeActionMenuItem[]; onMenuSelect?: (id: string) => void;
  dragHandlers?: Record<string, unknown>; dragActive?: () => boolean; dragClaimed?: () => boolean; consumeDragClick?: () => boolean; cancelDrag?: () => void;
  /** Compact PC-sidebar card presentation used inside the wide left sidebar. */
  sidebar?: boolean;
}) {
  const [st, setSt] = createStore({ offset: 0, dragging: false, width: 0 });
  const actions = () => props.actions ?? noActions, railWidth = () => actions().length * railActionWidth, full = () => actions().find(a => a.fullSwipe && !a.disabled);
  const fullDistance = () => railWidth() + Math.max(64, (Math.max(railWidth() + 96, st.width()) - railWidth()) * .55);
  const progress = () => full() ? Math.max(0, Math.min(1, (-st.offset() - railWidth()) / (fullDistance() - railWidth()))) : 0;
  const fullWidth = () => railActionWidth + (Math.max(railWidth(), -st.offset()) - railActionWidth) * progress();
  const availability = computed(() => actions().map(a => `${a.id}:${a.label}:${!!a.disabled}:${!!a.fullSwipe}`).join('|'));
  let start = 0, base = 0, suppress = false, claimed = false, impactDelivered = false, fingerX: number | undefined, grabbed = '';
  const close = () => { claimed = false; if (st.offset() !== 0 || st.dragging()) setSt({ offset: 0, dragging: false }); };
  const follow = (raw: number) => {
    const primary = full(), rail = railWidth(), limit = primary ? Math.max(rail + 96, st.width()) : rail;
    let next = Math.min(0, raw); const over = -next - limit;
    if (over > 0) next = -limit - over / (1 + over / rubberBand);
    if (primary && !impactDelivered && -next >= fullDistance()) { impactDelivered = true; Haptics.impact('medium'); }
    setSt('offset', next);
  };
  const abandon = () => { if (!claimed) return; claimed = false; setSt({ dragging: false, offset: start }); if (!start) props.onReveal?.(null); };
  let prevIdentity = untracked(() => props.identity), prevCurrent = untracked(() => props.current), prevAvailability = untracked(availability);
  effect(() => {
    const id = props.identity, cur = props.current, avail = availability();
    if (id === prevIdentity && cur === prevCurrent && avail === prevAvailability) return;
    const oldIdentity = prevIdentity, identityOrCurrentChanged = id !== prevIdentity || cur !== prevCurrent;
    prevIdentity = id; prevCurrent = cur; prevAvailability = avail;
    if (claimed) {
      if (identityOrCurrentChanged) { suppress = true; if (id !== grabbed || !cur) untracked(abandon); }
      return;
    }
    if (identityOrCurrentChanged || !untracked(railWidth)) {
      untracked(() => {
        if (st.offset() !== 0 || st.dragging()) close();
        if (props.revealed === oldIdentity || props.revealed === id) props.onReveal?.(null);
      });
      return;
    }
    untracked(() => {
      const rail = railWidth();
      if (st.offset() < 0 && st.offset() !== -rail) setSt('offset', -rail);
    });
  });
  effect(() => { if (props.revealed !== props.identity) { if (claimed) { suppress = true; untracked(abandon); } else untracked(close); } });
  effect(() => { if (props.dragActive?.()) untracked(close); });
  const action = (id: TaskRailAction['id']) => { const item = actions().find(e => e.id === id); if (props.current && item && !item.disabled) { close(); props.onReveal?.(null); props.onAction?.(id); } };
  const settle = (terminated: boolean, vx: number) => {
    if (!claimed) return;
    const at = st.offset(), rail = railWidth(), primary = full(), wasOpen = start !== 0, released = !terminated && props.current;
    claimed = false;
    if (released && primary && -at >= fullDistance()) return action(primary.id);
    const rest = !released ? start : wasOpen ? (at - start > 10 || vx >= 600 ? 0 : -rail) : (at < -rail * .35 || (vx <= -600 && at <= -rail * .2) ? -rail : 0);
    batch(() => { setSt({ dragging: false, offset: rest }); if (!rest) props.onReveal?.(null); });
  };
  const dragBlocking = () => props.dragActive?.() === true || props.dragClaimed?.() === true;
  const pan = props.onReveal && PanResponder.create({
    onPanResponderGrant: e => {
      if (!props.current || dragBlocking()) return abandon();
      props.cancelDrag?.();
      start = st.offset(); base = start + (fingerX === undefined ? 0 : e.pageX - fingerX); grabbed = props.identity; suppress = claimed = true; impactDelivered = false;
      batch(() => { setSt('dragging', true); props.onReveal?.(props.identity); follow(base); });
    },
    onPanResponderMove: (_, g) => { if (claimed) (!props.current || dragBlocking() || g.numberActiveTouches !== 1) ? abandon() : follow(base + g.dx); },
    onPanResponderRelease: (_, g) => settle(false, g.vx), onPanResponderTerminate: () => settle(true, 0),
    onPanResponderTerminationRequest: () => !claimed, onShouldBlockNativeResponder: () => claimed,
  });
  const openMenu = () => { if (props.current) { props.cancelDrag?.(); close(); props.onReveal?.(null); props.onMenu?.(); } };
  const waiting = () => props.indicator === 'question' || props.indicator === 'permission', muted = () => String(token('muted-foreground'));
  const compact = () => props.sidebar === true;
  const sourceDeviceLabel = () => {
    const candidate = normalizeSourceDeviceName(props.sourceDeviceName);
    if (!candidate) return undefined;
    return isSourceDeviceAlreadyInLabel(props.project, candidate) ? undefined : candidate;
  };
  return <View {...pan?.panHandlers} panActivation={!pan || !props.current || dragBlocking() ? undefined : props.revealed === props.identity ? swipeActivation : revealActivation} class={`relative flex-col overflow-hidden ${compact() ? 'rounded-lg' : ''}`} style={compact() ? { marginVertical: 2 } : undefined} testID={`projects-task-row-${props.id}`}
    onTouchStart={e => { fingerX = e.pageX; suppress = false; if (props.revealed && props.revealed !== props.identity) props.onReveal?.(null); }}
    onTouchCancel={() => { if (!claimed && st.offset() !== 0) { close(); props.onReveal?.(null); } }}
    onLayout={pan ? e => setSt('width', e.bounds.size.width) : undefined}>
    <If when={st.offset() < 0}><View class="absolute right-0 top-0 bottom-0 flex-row" style={{ width: full() ? Math.max(railWidth(), -st.offset()) : railWidth(), transform: [{ translateX: Math.max(0, railWidth() + st.offset()) }] }}>
      <Each of={actions()} key={e => e.id}>{e => {
        const isFull = () => !!e().fullSwipe && !e().disabled, fg = () => e().destructive ? projectArchiveRailColors.foreground : String(token('foreground'));
        return <Button testID={`projects-task-${e().id}-${props.id}`} accessibilityLabel={t(e().accessibilityLabel ?? e().label)} disabled={e().disabled || !props.current} class="items-center justify-center"
          style={{ width: isFull() ? fullWidth() : railActionWidth, gap: 3, paddingHorizontal: 4, opacity: isFull() ? 1 : 1 - progress(), backgroundColor: e().destructive ? projectArchiveRailColors.background : token(e().id === 'read' ? 'muted' : 'accent'), position: isFull() ? 'absolute' : 'relative', right: isFull() ? 0 : undefined, top: isFull() ? 0 : undefined, bottom: isFull() ? 0 : undefined }}
          onPressDown={() => { if (!claimed) suppress = false; }} onPress={() => { if (!suppress) action(e().id); }}>
          <Icon name={e().icon} size={18} color={fg()} /><Text class="font-medium" style={{ color: fg(), fontSize: 10, lineHeight: 12, numberOfLines: 1 }}>{t(e().label)}</Text>
        </Button>;
      }}</Each>
    </View></If>
    <View class={`relative flex-col ${st.offset() < 0 ? 'bg-background' : ''}`} style={{ transform: [{ translateX: st.offset() }], transitionProperty: 'transform', transitionDuration: st.dragging() || reduceMotion() ? 0 : 150, transitionTimingFunction: 'ease-out' }}>
      <View {...(props.dragHandlers ?? {})} testID={`projects-task-${props.id}`} class={`relative flex-col ${compact() ? 'rounded-lg' : ''} ${props.selected ? 'bg-accent' : ''}`} role="button" focusable disabled={!props.current}
        accessibilityState={props.selected === undefined ? undefined : { selected: props.selected }} style={{ paddingLeft: compact() ? 8 : bodyInset, paddingRight: compact() ? 8 : inset, paddingVertical: compact() ? 8 : 14, ...mobilePressTransition('card') }} activeStyle={mobilePressActiveStyle('card')}
        onPress={() => { if (props.consumeDragClick?.()) return; if (!props.current || suppress) return; if (st.offset()) { close(); props.onReveal?.(null); return; } props.onReveal?.(null); props.onSelect(); }}>
        <If when={!compact()}>
          <View class="absolute items-center justify-center rounded-full overflow-hidden" style={{ width: 40, height: 40, left: inset, top: 14 }} accessible={false}>
            <View class="absolute inset-0 rounded-full border" style={{ backgroundColor: `color-mix(in srgb, ${token('muted')} 45%, transparent)`, borderColor: `color-mix(in srgb, ${token('foreground')} 7%, transparent)`, pointerEvents: 'none' }} />
            <NativeProjectIcon project={props.projectMark} size={22} active={props.current} fallback={<Icon name={configuredProjectIcon(props.projectIcon) ?? (props.multiPath ? 'folders' : 'folder-open')} size={22} color={taskProjectIconColor(props.projectColor)} />} />
          </View>
        </If>
        <View class="flex-row items-center" style={{ height: 16, paddingRight: props.onMenu ? (compact() ? 24 : actionSize) : 0, gap: 5 }}>
          <If when={props.remoteHostName !== undefined}><SidebarTaskHostIcon hostName={props.remoteHostName ?? ''} color={muted()} /></If>
          <If when={compact()}><View class="shrink-0"><NativeProjectIcon project={props.projectMark} size={13} active={props.current} fallback={<Icon name={configuredProjectIcon(props.projectIcon) ?? (props.multiPath ? 'folders' : 'folder-open')} size={13} color={taskProjectIconColor(props.projectColor)} />} /></View></If>
          <If when={props.indicator === 'completed-unread'}><View class="rounded-full" style={{ width: 7, height: 7, backgroundColor: projectsStatusColor('info') }} accessibilityLabel={t('sessions.sidebar.session.status.unread')} /></If>
          <If when={sourceDeviceLabel()} else={<Text class="flex-1 text-muted-foreground" style={{ fontSize: compact() ? 11 : 12, lineHeight: 16, numberOfLines: 1 }}>{props.project}</Text>}>
            {device => (
              <View class="flex-1 min-w-0 flex-row items-center" style={{ gap: 4 }}>
                <Text class="text-muted-foreground" style={{ flexShrink: 1, minWidth: 0, fontSize: compact() ? 11 : 12, lineHeight: 16, numberOfLines: 1 }}>{props.project}</Text>
                <View class="flex-row items-center min-w-0" style={{ gap: 2, flexShrink: 1, maxWidth: '48%' }}>
                  <If when={props.remoteHostName !== undefined} else={<Icon name="computer" size={compact() ? 10 : 11} color={muted()} style={{ flexShrink: 0 }} />}>
                    <Text class="text-muted-foreground" style={{ fontSize: compact() ? 10 : 11, lineHeight: 16, opacity: 0.6, flexShrink: 0 }}>·</Text>
                  </If>
                  <Text testID={`projects-task-source-device-${props.id}`} class="text-muted-foreground" style={{ minWidth: 0, flexShrink: 1, fontSize: compact() ? 10 : 11, lineHeight: 16, numberOfLines: 1, textOverflow: 'ellipsis' }}>{device()}</Text>
                </View>
              </View>
            )}
          </If>
          <If when={waiting()} else={<If when={props.indicator === 'running'} else={<Text class="text-muted-foreground" style={meta}>{props.activity}</Text>}><TaskRunningStatus startedAt={props.startedAt} observedRunningAt={props.observedRunningAt} active={props.current} /></If>}>
            <View class="flex-row items-center gap-1" style={{ maxWidth: '55%' }}><Icon name={props.indicator === 'question' ? 'question' : 'shield'} size={12} color={projectsStatusColor('warning')} /><Text class="font-medium" style={{ ...meta, color: projectsStatusColor('warning'), flexShrink: 1 }}>{t(props.indicator === 'question' ? 'sessions.sidebar.session.status.questionRequired' : 'sessions.sidebar.session.status.permissionRequired')}</Text></View>
          </If>
        </View>
        <View style={{ marginTop: compact() ? 3 : 4 }}>
          <NativeShimmerText
            active={props.titleGenerating === true}
            text={props.title}
            class={`text-foreground ${props.unread ? 'font-medium' : 'font-normal'}`}
            shimmerBaseColor={muted()}
            highlightColor={String(token('foreground'))}
            style={{ width: '100%', fontSize: compact() ? 13 : 14, lineHeight: compact() ? 18 : 20, letterSpacing: -.14, numberOfLines: 2, color: token('foreground') }}
            current={() => props.current}
          />
        </View>
        <If when={!compact() || !!(props.branch || props.branchState === 'loading' || props.pathLabel || props.pinned)}>
          <View class="flex-row items-center" style={{ marginTop: compact() ? 4 : 6, height: 14, gap: 4 }}>
            <If when={props.branch || props.branchState === 'loading'} else={<If when={props.pathLabel} else={<View class="flex-1" />}><Icon name="folder-open" size={11} color={muted()} /><Text testID={`projects-task-path-${props.id}`} class="flex-1 text-muted-foreground" style={meta}>{props.pathLabel}</Text></If>}>
              <Icon name="git-branch" size={11} color={muted()} /><Text testID={`projects-task-branch-${props.id}`} class="flex-1 text-muted-foreground" style={{ ...meta, opacity: props.branch ? 1 : .6 }}>{props.branch}</Text>
            </If>
            <If when={props.pinned}><View class="items-center justify-center" style={{ width: compact() ? 18 : actionSize, marginRight: compact() ? 0 : -inset }} accessibilityLabel={t('sessions.sidebar.session.actions.pinned')}><Icon name="pushpin-2-fill" size={11} color={muted()} /></View></If>
          </View>
        </If>
      </View>
      <If when={props.menuItems && props.onMenuSelect && supportsAnchoredActionMenu()} else={<If when={props.onMenu}><Button testID={`projects-task-menu-${props.id}`} class="absolute right-0 items-center justify-center rounded-full" style={{ top: compact() ? 2 : 4, width: compact() ? 26 : actionSize, height: compact() ? 26 : actionSize, ...mobilePressTransition('icon') }} activeStyle={mobilePressActiveStyle('icon')} disabled={!props.current} accessibilityLabel={t('sessions.sidebar.session.menu.label')} onPressDown={() => { if (!claimed) suppress = false; }} onPress={() => { if (!suppress) openMenu(); }}><Icon name="more-2" size={compact() ? 13 : 14} color={muted()} /></Button></If>}>
        <NativeActionMenuButton testID={`projects-task-menu-${props.id}`} title={props.title} class="absolute right-0 items-center justify-center rounded-full" style={{ top: compact() ? 2 : 4, width: compact() ? 26 : actionSize, height: compact() ? 26 : actionSize }} coverOffset={-(compact() ? 26 : actionSize)} disabled={!props.current} accessibilityLabel={t('sessions.sidebar.session.menu.label')} items={props.menuItems!} onOpenChange={open => { if (open) { props.cancelDrag?.(); if (st.offset()) { close(); props.onReveal?.(null); } } }} onSelect={id => { if (!suppress) props.onMenuSelect?.(id); }}><Icon name="more-2" size={compact() ? 13 : 14} color={muted()} /></NativeActionMenuButton>
      </If>
      <If when={!compact()}><View class="absolute bottom-0 right-0" style={{ left: bodyInset, height: 1, backgroundColor: `color-mix(in srgb, ${token('foreground')} 7%, transparent)`, pointerEvents: 'none' }} /></If>
    </View>
  </View>;
}
