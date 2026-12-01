import { cleanup, colorScheme, computed, effect, Image, lifecycle, PanResponder, reduceMotion, signal, Text, token, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { Haptics } from 'nsh/mobile';
import type { IconName } from '../ui/src/components/icon/icons';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import type { MobileSessionIndicator } from '../ui/src/mobile/projects/mobileSessionIndicator';
import { Icon } from './Icon';
import { t } from './i18n';
import { projectsStatusColor } from './projects-attention-indicator';
import { NativeProjectIcon } from './projects-icon';
import type { Project } from './model';
import { configuredProjectIcon, projectArchiveRailColors } from './projects-presentation';
import { nativeAppearance } from './appearance';
import { androidMotionInFlight } from './glass-surface';
import type { Theme } from '../ui/src/types/theme';
import yuriDark from '../ui/src/lib/theme/themes/yuri-2-dark.json';
import yuriLight from '../ui/src/lib/theme/themes/yuri-2-light.json';

export type TaskRailAction = {
  id: 'read' | 'pin' | 'settle' | 'restore';
  label: I18nKey;
  accessibilityLabel?: I18nKey;
  icon: IconName;
  disabled?: boolean;
  fullSwipe?: boolean;
  destructive?: boolean;
};

const inset = 18, bodyInset = inset + 54, actionSize = 36, railActionWidth = 64;
const meta = { fontSize: 11, lineHeight: 14, numberOfLines: 1 } as const;
const noActions: readonly TaskRailAction[] = [];

/** Same configured project accents as Web TaskProjectBadge; task surfaces stay neutral. */
function taskProjectIconColor(key: string | undefined): string {
  const variant = colorScheme();
  const colors: Theme['colors'] = (nativeAppearance.current()?.webTheme?.[variant] ?? (variant === 'dark' ? yuriDark : yuriLight)).colors;
  switch (key) {
    case 'keyword': case 'string': case 'number': case 'type': case 'comment':
      return colors.syntax.base[key];
    case 'constant': return colors.syntax.tokens?.constant ?? token('muted-foreground');
    case 'error': case 'success': return colors.status[key];
    case 'primary': return colors.primary.base;
    default: return token('muted-foreground');
  }
}

function TaskRunningStatus(props: { startedAt?: number; observedRunningAt?: number; active: boolean }) {
  const svg = () => 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 11 11"><circle cx="5.5" cy="5.5" r="4.65" stroke="${token('border')}" fill="none" stroke-width="1.7"/><circle cx="5.5" cy="5.5" r="4.65" stroke="${projectsStatusColor('info')}" fill="none" stroke-width="1.7" stroke-dasharray="8.2 29.3" stroke-linecap="round"/></svg>`);
  const startAt = () => props.startedAt ?? props.observedRunningAt;
  const initialStart = untracked(startAt);
  const elapsed = signal(initialStart === undefined ? 0 : Math.max(0, Date.now() - initialStart));
  effect(() => {
    const start = startAt();
    if (start === undefined) return;
    const ticking = props.active && lifecycle() === 'active';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const since = Math.max(0, Date.now() - start);
      elapsed.set(since);
      if (ticking) {
        const unit = since < 60_000 ? 1_000 : 60_000;
        timer = setTimeout(tick, unit - since % unit);
      }
    };
    tick(); cleanup(() => clearTimeout(timer));
  });
  const duration = computed(() => {
    const seconds = Math.floor(elapsed() / 1000), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
    if (seconds < 60) return `${seconds}s`;
    if (!hours) return `${minutes}m`;
    return `${hours}h${minutes % 60 ? `${minutes % 60}m` : ''}`;
  });
  return <View class="flex-row items-center gap-1">
    <View accessibilityLabel={t('sessions.sidebar.session.status.active')}><Image accessible={false} fadeDuration={0} src={svg()} style={{ width: 11, height: 11, animationName: props.active && lifecycle() === 'active' && !reduceMotion() && !androidMotionInFlight() ? 'spin' : 'none', animationDuration: 900, animationIterationCount: 'infinite', animationTimingFunction: 'linear' }} /></View>
    <If when={startAt() !== undefined}><Text class="font-medium" style={{ ...meta, color: projectsStatusColor('info'), fontVariant: ['tabular-nums'] }}>{t('sessions.sidebar.task.runningFor', { duration: props.startedAt === undefined ? `≥${duration()}` : duration() })}</Text></If>
  </View>;
}

/** Full-width flat task row; only this row's transform changes while panning. */
export function ProjectsTaskCard(props: {
  id: string; identity: string; title: string; project?: string; projectIcon?: string; projectColor?: string;
  projectMark?: Pick<Project, 'id' | 'iconImage'>;
  branch?: string; branchState?: 'loading' | 'no-git' | null; pathLabel?: string; multiPath?: boolean;
  activity: string; startedAt?: number; observedRunningAt?: number; indicator: MobileSessionIndicator; unread: boolean; pinned: boolean;
  current: boolean; selected?: boolean; revealed?: string | null; actions?: readonly TaskRailAction[];
  onReveal?: (id: string | null) => void; onSelect: () => void; onMenu?: () => void; onAction?: (id: TaskRailAction['id']) => void;
}) {
  const offset = signal(0), dragging = signal(false), width = signal(0);
  const actions = () => props.actions ?? noActions;
  const railWidth = () => actions().length * railActionWidth;
  const full = () => actions().find(action => action.fullSwipe && !action.disabled);
  const fullDistance = () => railWidth() + Math.max(64, (Math.max(railWidth() + 96, width()) - railWidth()) * .55);
  const progress = () => full() ? Math.max(0, Math.min(1, (-offset() - railWidth()) / (fullDistance() - railWidth()))) : 0;
  const fullWidth = () => railActionWidth + (Math.max(railWidth(), -offset()) - railActionWidth) * progress();
  const availability = computed(() => actions().map(action => `${action.id}:${action.label}:${!!action.disabled}:${!!action.fullSwipe}`).join('|'));
  let start = 0, suppress = false, vertical = false, claimed = false, impactDelivered = false;
  const close = () => {
    claimed = false;
    if (offset() !== 0) offset.set(0);
    if (dragging()) dragging.set(false);
  };
  effect(() => {
    props.identity; props.current; availability();
    if (claimed) suppress = true;
    untracked(close);
  });
  effect(() => {
    if (props.revealed !== props.identity) {
      if (claimed) suppress = true;
      untracked(close);
    }
  });
  const action = (id: TaskRailAction['id']) => {
    const item = actions().find(entry => entry.id === id);
    if (!props.current || !item || item.disabled) return;
    close();
    props.onReveal?.(null);
    props.onAction?.(id);
  };
  const pan = props.onReveal && PanResponder.create({
    onStartShouldSetPanResponder: () => {
      if (props.revealed && props.revealed !== props.identity) props.onReveal?.(null);
      suppress = false; vertical = false; return false;
    },
    onMoveShouldSetPanResponder: (_, g) => {
      if (!props.current || vertical || g.numberActiveTouches !== 1 || !railWidth()) return false;
      if (Math.abs(g.dy) > 10 && Math.abs(g.dy) > Math.abs(g.dx)) {
        vertical = true; suppress = true; close();
        if (props.revealed === props.identity) props.onReveal?.(null);
        return false;
      }
      return Math.abs(g.dx) > 10 && Math.abs(g.dx) > Math.abs(g.dy) && (offset() !== 0 || g.dx < 0);
    },
    onPanResponderGrant: () => { start = offset(); suppress = true; claimed = true; impactDelivered = false; dragging.set(true); props.onReveal?.(props.identity); },
    onPanResponderMove: (_, g) => {
      if (!claimed || !props.current) return;
      if (g.numberActiveTouches !== 1) { close(); props.onReveal?.(null); return; }
      const primary = full();
      const limit = primary ? Math.max(railWidth() + 96, width()) : railWidth();
      const next = Math.max(-limit, Math.min(0, start + g.dx));
      if (primary && !impactDelivered && -next >= fullDistance()) {
        impactDelivered = true;
        Haptics.impact('medium');
      }
      offset.set(next);
    },
    onPanResponderRelease: () => {
      if (!claimed || !props.current) return;
      const primary = full();
      if (primary && -offset() >= fullDistance()) { action(primary.id); return; }
      claimed = false;
      dragging.set(false);
      const open = !(start !== 0 && offset() - start > 10) && offset() < -railWidth() * .35;
      offset.set(open ? -railWidth() : 0);
      if (!open) props.onReveal?.(null);
    },
    onPanResponderTerminate: () => {
      if (!claimed) return;
      claimed = false; dragging.set(false); offset.set(start);
      if (!start) props.onReveal?.(null);
    },
    onPanResponderTerminationRequest: () => true,
    onShouldBlockNativeResponder: () => claimed,
  });
  const openMenu = () => {
    if (!props.current) return;
    close(); props.onReveal?.(null); props.onMenu?.();
  };
  const waiting = () => props.indicator === 'question' || props.indicator === 'permission';
  const waitingLabel = () => t(props.indicator === 'question' ? 'sessions.sidebar.session.status.questionRequired' : 'sessions.sidebar.session.status.permissionRequired');
  const transition = () => dragging() || reduceMotion() ? 0 : 150;
  const muted = () => String(token('muted-foreground'));
  return <View {...pan?.panHandlers} class="relative flex-col overflow-hidden" testID={`projects-task-row-${props.id}`} onLayout={pan ? event => width.set(event.bounds.size.width) : undefined}>
    <If when={offset() < 0}>
      <View class="absolute right-0 top-0 bottom-0 flex-row" style={{ width: Math.max(railWidth(), -offset()), transform: [{ translateX: Math.max(0, railWidth() + offset()) }] }}>
        <Each of={actions()} key={entry => entry.id}>{entry => {
          const isFull = () => !!entry().fullSwipe && !entry().disabled;
          const foreground = () => entry().destructive ? projectArchiveRailColors.foreground : String(token('foreground'));
          return <Button testID={`projects-task-${entry().id}-${props.id}`} accessibilityLabel={t(entry().accessibilityLabel ?? entry().label)} disabled={entry().disabled || !props.current}
            class="items-center justify-center"
            style={{ width: isFull() ? fullWidth() : railActionWidth, gap: 3, paddingHorizontal: 4, opacity: isFull() ? 1 : 1 - progress(),
              backgroundColor: entry().destructive ? projectArchiveRailColors.background : token(entry().id === 'read' ? 'muted' : 'accent'),
              position: isFull() ? 'absolute' : 'relative', right: isFull() ? 0 : undefined, top: isFull() ? 0 : undefined, bottom: isFull() ? 0 : undefined }}
            onPressDown={() => { if (!claimed) suppress = false; }}
            onPress={() => { if (!suppress) action(entry().id); }}>
            <Icon name={entry().icon} size={18} color={foreground()} /><Text class="font-medium" style={{ color: foreground(), fontSize: 10, lineHeight: 12, numberOfLines: 1 }}>{t(entry().label)}</Text>
          </Button>;
        }}</Each>
      </View>
    </If>
    <View class="relative flex-col bg-background" style={{ transform: [{ translateX: offset() }], transitionProperty: 'transform', transitionDuration: transition(), transitionTimingFunction: 'ease-out' }}>
      <View testID={`projects-task-${props.id}`} class={`relative flex-col active:bg-accent ${props.selected ? 'bg-accent' : ''}`} role="button" focusable disabled={!props.current}
        accessibilityState={props.selected === undefined ? undefined : { selected: props.selected }}
        style={{ paddingLeft: bodyInset, paddingRight: inset, paddingVertical: 14 }}
        onLongPress={props.onMenu ? () => { if (!suppress) { suppress = true; openMenu(); } } : undefined}
        onPress={() => {
          if (!props.current || suppress) return;
          if (offset()) { close(); props.onReveal?.(null); return; }
          props.onReveal?.(null); props.onSelect();
        }}>
        <View class="absolute items-center justify-center rounded-full overflow-hidden" style={{ width: 40, height: 40, left: inset, top: 14 }} accessible={false}>
          <View class="absolute inset-0 rounded-full border" style={{
            backgroundColor: `color-mix(in srgb, ${token('muted')} 45%, transparent)`,
            borderColor: `color-mix(in srgb, ${token('foreground')} 7%, transparent)`,
            pointerEvents: 'none',
          }} />
          <NativeProjectIcon project={props.projectMark} size={22} active={props.current}
            fallback={<Icon name={configuredProjectIcon(props.projectIcon) ?? (props.multiPath ? 'folders' : 'folder-open')} size={22} color={taskProjectIconColor(props.projectColor)} />} />
        </View>
        <View class="flex-row items-center" style={{ height: 16, paddingRight: props.onMenu ? actionSize : 0, gap: 6 }}>
          <If when={props.indicator === 'completed-unread'}><View class="rounded-full" style={{ width: 8, height: 8, backgroundColor: projectsStatusColor('info') }} accessibilityLabel={t('sessions.sidebar.session.status.unread')} /></If>
          <Text class="flex-1 text-muted-foreground" style={{ fontSize: 12, lineHeight: 16, numberOfLines: 1 }}>{props.project}</Text>
          <If when={waiting()} else={<If when={props.indicator === 'running'} else={<Text class="text-muted-foreground" style={meta}>{props.activity}</Text>}>
            <TaskRunningStatus startedAt={props.startedAt} observedRunningAt={props.observedRunningAt} active={props.current} />
          </If>}>
            <View class="flex-row items-center gap-1" style={{ maxWidth: '55%' }}>
              <Icon name={props.indicator === 'question' ? 'question' : 'shield'} size={12} color={projectsStatusColor('warning')} />
              <Text class="font-medium" style={{ ...meta, color: projectsStatusColor('warning'), flexShrink: 1 }}>{waitingLabel()}</Text>
            </View>
          </If>
        </View>
        <Text class={`text-foreground ${props.unread ? 'font-medium' : 'font-normal'}`} style={{ marginTop: 4, fontSize: 14, lineHeight: 20, letterSpacing: -.14, numberOfLines: 2 }}>{props.title}</Text>
        <View class="flex-row items-center" style={{ marginTop: 6, height: 14, gap: 4 }}>
          <If when={props.branch || props.branchState === 'loading'} else={
            <If when={props.pathLabel} else={<View class="flex-1" />}>
              <Icon name="folder-open" size={12} color={muted()} />
              <Text testID={`projects-task-path-${props.id}`} class="flex-1 text-muted-foreground" style={meta}>{props.pathLabel}</Text>
            </If>
          }>
            <Icon name="git-branch" size={12} color={muted()} />
            <Text testID={`projects-task-branch-${props.id}`} class="flex-1 text-muted-foreground" style={{ ...meta, opacity: props.branch ? 1 : .6 }}>{props.branch || t('common.loading')}</Text>
          </If>
          <If when={props.pinned}><View class="items-center justify-center" style={{ width: actionSize, marginRight: -inset }} accessibilityLabel={t('sessions.sidebar.session.actions.pinned')}><Icon name="pushpin-2-fill" size={12} color={muted()} /></View></If>
        </View>
      </View>
      <If when={props.onMenu}><Button testID={`projects-task-menu-${props.id}`} class="absolute right-0 items-center justify-center rounded-full active:bg-accent"
        style={{ top: 4, width: actionSize, height: actionSize }} disabled={!props.current} accessibilityLabel={t('sessions.sidebar.session.menu.label')} onPressDown={() => { if (!claimed) suppress = false; }} onPress={() => { if (!suppress) openMenu(); }}>
        <Icon name="more-2" size={14} color={muted()} />
      </Button></If>
      <View class="absolute bottom-0 right-0" style={{ left: bodyInset, height: 1, backgroundColor: `color-mix(in srgb, ${token('foreground')} 7%, transparent)`, pointerEvents: 'none' }} />
    </View>
  </View>;
}
