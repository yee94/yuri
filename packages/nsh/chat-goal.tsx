import { cleanup, colorScheme, computed, keyboardFrame, platform, reduceMotion, safeArea, signal, Scroll, Text, token, View, type ViewStyle } from 'nsh';
import { Button } from 'nsh/base';
import { NativeSheet as Sheet } from './native-sheet';
import { sessionGoalStatusLabelKey } from '../ui/src/lib/sessionGoalPresentation';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { Icon } from './Icon';
import { t } from './i18n';
import { createGoalController, SESSION_GOAL_OBJECTIVE_CHAR_LIMIT, type GoalController, type GoalScope, type GoalState, type GoalTransport } from './chat-goal-model';
import { nativeAppearance, nativeChatTextStyle } from './appearance';
import {
  desktopColorWithAlpha,
  desktopGlassActiveFill,
  desktopGlassDividerColor,
  desktopGlassHoverFill,
  desktopGlassInsetFill,
  desktopGlassModalStyle,
  desktopPalette,
} from './desktop-theme';
import { NativeToast, type ToastMessage } from './error-notice';

const action = 'min-h-11 px-3 flex-row items-center justify-center gap-2 rounded-xl bg-secondary active:bg-accent disabled:opacity-40';
const desktopBtnTransition = {
  transitionProperty: 'background-color, border-color, color, opacity, transform',
  transitionDuration: '150ms' as const,
  transitionTimingFunction: 'ease-out',
} as const;
const isReduced = () => typeof reduceMotion === 'function' && reduceMotion();
const desktopSpringBtnTransition = (stiffness = 420, damping = 26): ViewStyle =>
  isReduced()
    ? { transitionProperty: 'background-color, border-color, color, opacity', transitionDuration: '100ms', transitionTimingFunction: 'ease-out' }
    : { transitionProperty: 'background-color, border-color, color, opacity, transform, box-shadow', transitionTimingFunction: `spring(${stiffness}, ${damping})` };
const desktopPillHover = (bg?: string, border?: string): ViewStyle => {
  const dark = colorScheme() === 'dark';
  return {
    backgroundColor: bg ?? desktopGlassActiveFill(),
    borderColor: border ?? (dark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(15, 23, 42, 0.12)'),
    boxShadow: dark
      ? '0 2px 10px rgba(0, 0, 0, 0.24), inset 0 0.5px 0 rgba(255, 255, 255, 0.26)'
      : '0 2px 8px rgba(15, 23, 42, 0.08), inset 0 0.5px 0 rgba(255, 255, 255, 0.90)',
    ...(isReduced() ? {} : { transform: [{ scale: 1.03 }] }),
  };
};
const desktopCloseHover = (): ViewStyle => {
  const dark = colorScheme() === 'dark';
  return {
    backgroundColor: desktopGlassHoverFill(),
    boxShadow: dark
      ? 'inset 0 0.5px 0 rgba(255, 255, 255, 0.18)'
      : 'inset 0 0.5px 0 rgba(255, 255, 255, 0.85)',
    ...(isReduced() ? {} : { transform: [{ scale: 1.07 }] }),
  };
};
const desktopPressActive: ViewStyle = { transform: [{ scale: 0.94 }] };
const desktopCloseActive: ViewStyle = { transform: [{ scale: 0.89 }] };
const desktopActionLabel = { fontSize: 12, lineHeight: 14, fontWeight: '500' } as const;
const statusLabel = (status: 'active' | 'paused' | 'complete') => t(sessionGoalStatusLabelKey[status] as I18nKey);

function desktopGoalToneColor(status: 'active' | 'paused' | 'complete' | undefined): string {
  const p = desktopPalette();
  if (status === 'complete') return p.success;
  if (status === 'active') return p.info;
  return p.mutedForeground;
}

/** Parent forwards existing events/reconnect and cancels on hide/Host replacement. */
export function createNativeGoalOwner(scope: GoalScope, transport: GoalTransport, current: () => boolean) {
  const revision = signal(0); let serial = 0;
  const controller = createGoalController(scope, transport, current, () => revision.set(++serial));
  cleanup(controller.cancel);
  return { controller, state: computed(() => { revision(); return controller.state(); }) };
}
export type NativeGoalOwner = { state: () => GoalState; controller: Pick<GoalController, 'scope' | 'refresh' | 'setArmed' | 'captureArm' | 'toggle' | 'clear'> };

export function NativeGoalChip(props: { owner: NativeGoalOwner; enabled: boolean; draftOpen?: boolean }) {
  const state = props.owner.state;
  if (platform?.desktop === true) {
    const p = () => desktopPalette();
    const tone = () => state().goal?.status === 'complete' ? p().success : p().info;
    return <If when={props.enabled && (!!props.owner.controller.scope.sessionID || props.draftOpen === true) && (state().armed || !!state().goal)}>
      <View
        testID="chat-goal-chip"
        style={{
          height: 26,
          borderRadius: 999,
          borderWidth: 0.5,
          borderColor: desktopColorWithAlpha(tone(), p().dark ? 0.28 : 0.22),
          backgroundColor: desktopColorWithAlpha(tone(), p().dark ? 0.14 : 0.10),
          paddingLeft: 8,
          paddingRight: 3,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 5,
          flexShrink: 0,
        }}
      >
        <Icon name="target" size={13} color={tone()} />
        <Text style={{ fontSize: 12, lineHeight: 14, fontWeight: '500', color: tone() }}>{t('chat.goal.chip.label')}</Text>
        <Button
          testID="chat-goal-remove"
          class="disabled:opacity-40"
          style={{
            width: 20,
            height: 20,
            borderRadius: 999,
            alignItems: 'center',
            justifyContent: 'center',
            ...desktopSpringBtnTransition(460, 26),
          }}
          hoverStyle={desktopCloseHover()}
          activeStyle={desktopCloseActive}
          disabled={state().busy}
          accessibilityLabel={t(state().armed ? 'chat.goal.button.disarmAria' : 'chat.goal.action.clear')}
          onPress={() => { if (state().armed) props.owner.controller.setArmed(false); else void props.owner.controller.clear(); }}
        >
          <Icon name="close" size={11} color={tone()} />
        </Button>
      </View>
    </If>;
  }
  return <If when={props.enabled && (!!props.owner.controller.scope.sessionID || props.draftOpen === true) && (state().armed || !!state().goal)}>
    <View testID="chat-goal-chip" class="flex-row items-center gap-1 rounded-full bg-secondary pl-2 pr-1">
      <Icon name="target" size={16} /><Text class={state().goal?.status === 'complete' ? 'text-xs text-success' : 'text-xs text-foreground'}>{t('chat.goal.chip.label')}</Text>
      <Button testID="chat-goal-remove" class="min-h-7 min-w-7 items-center justify-center rounded-full active:bg-accent disabled:opacity-40" disabled={state().busy} accessibilityLabel={t(state().armed ? 'chat.goal.button.disarmAria' : 'chat.goal.action.clear')} onPress={() => { if (state().armed) props.owner.controller.setArmed(false); else void props.owner.controller.clear(); }}><Icon name="close" size={12} /></Button>
    </View>
  </If>;
}

/** Tiny typing leaf: no history traversal, requests, subscriptions or formatting of catalogs. */
export const NativeGoalObjectiveCounter = (props: { armed: boolean; length: number }) => {
  if (platform?.desktop === true) {
    const p = () => desktopPalette();
    return (
      <If when={props.armed && props.length > 0}>
        <Text
          testID="chat-goal-counter"
          accessibilityLabel={t('chat.goal.counter.aria')}
          style={{
            fontSize: 11.5,
            lineHeight: 14,
            fontVariant: ['tabular-nums'],
            color: props.length > SESSION_GOAL_OBJECTIVE_CHAR_LIMIT ? p().error : p().mutedForeground,
          }}
        >
          {props.length}/{SESSION_GOAL_OBJECTIVE_CHAR_LIMIT}
        </Text>
      </If>
    );
  }
  return (
    <If when={props.armed && props.length > 0}><Text testID="chat-goal-counter" accessibilityLabel={t('chat.goal.counter.aria')} class={props.length > SESSION_GOAL_OBJECTIVE_CHAR_LIMIT ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>{props.length}/{SESSION_GOAL_OBJECTIVE_CHAR_LIMIT}</Text></If>
  );
};

export function DesktopGoalPanelCard(props: { owner: NativeGoalOwner; onClose: () => void; notification?: ToastMessage | null }) {
  const state = props.owner.state, goal = () => state().goal;
  const p = () => desktopPalette();
  const curve = platform?.os === 'macos' ? { borderCurve: 'continuous' as const } : {};
  const tone = () => desktopGoalToneColor(goal()?.status);
  const pillBorder = () => colorScheme() === 'dark' ? 'rgba(255, 255, 255, 0.10)' : 'rgba(15, 23, 42, 0.06)';
  const run = async (operation: () => Promise<string>) => { if (await operation() === 'acknowledged') props.onClose(); };
  return (
    <View
      style={{
        ...desktopGlassModalStyle(20),
        ...curve,
        width: '100%',
        maxWidth: 460,
        overflow: 'hidden',
        flexDirection: 'column',
      }}
    >
      <View
        style={{
          height: 48,
          paddingHorizontal: 18,
          borderBottomWidth: 0.5,
          borderBottomColor: desktopGlassDividerColor(),
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          flexShrink: 0,
        }}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
          <View
            style={{
              width: 24,
              height: 24,
              borderRadius: 7,
              backgroundColor: goal()?.status === 'paused' ? desktopGlassInsetFill() : desktopColorWithAlpha(tone(), p().dark ? 0.16 : 0.12),
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <Icon name="target" size={13} color={tone()} />
          </View>
          <Text style={{ fontSize: 14, fontWeight: '600', color: p().foreground, numberOfLines: 1 }}>
            {t('chat.goal.dialog.titleManage')}
          </Text>
        </View>
        <Button
          testID="chat-goal-panel-close"
          accessibilityLabel={t('mobile.surface.closeAria')}
          style={{
            width: 28,
            height: 28,
            borderRadius: 8,
            alignItems: 'center',
            justifyContent: 'center',
            ...desktopSpringBtnTransition(460, 26),
          }}
          hoverStyle={desktopCloseHover()}
          activeStyle={desktopCloseActive}
          onPress={props.onClose}
        >
          <Icon name="close" size={15} color={p().mutedForeground} />
        </Button>
      </View>

      <If when={!!goal()}>
        <Scroll testID="chat-goal-panel" style={{ maxHeight: 280 }}>
          <View style={{ paddingHorizontal: 18, paddingVertical: 14, gap: 12 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 6,
                  height: 24,
                  paddingHorizontal: 9,
                  borderRadius: 999,
                  backgroundColor: desktopGlassInsetFill(),
                }}
              >
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: tone() }} />
                <Text style={{ fontSize: 12, lineHeight: 14, fontWeight: '500', color: p().foreground }}>
                  {goal() ? statusLabel(goal()!.status) : ''}
                </Text>
                <Text style={{ fontSize: 12, lineHeight: 14, color: p().mutedForeground }}>·</Text>
                <Text style={{ fontSize: 12, lineHeight: 14, color: p().mutedForeground, fontVariant: ['tabular-nums'] }}>
                  {goal()?.rounds}/{goal()?.maxRounds}
                </Text>
              </View>
            </View>
            <View
              selectable
              style={{
                borderRadius: 12,
                backgroundColor: desktopGlassInsetFill(),
                paddingHorizontal: 12,
                paddingVertical: 10,
              }}
            >
              <Text style={{ fontSize: 13.5, lineHeight: 21, color: p().foreground }}>{goal()?.objective}</Text>
            </View>
            <If when={!!goal()?.reason}>
              <View selectable style={{ paddingHorizontal: 2 }}>
                <Text style={{ fontSize: 12.5, lineHeight: 18, color: p().mutedForeground }}>{goal()?.reason}</Text>
              </View>
            </If>
          </View>
        </Scroll>

        <View
          style={{
            paddingHorizontal: 18,
            paddingVertical: 12,
            borderTopWidth: 0.5,
            borderTopColor: desktopGlassDividerColor(),
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 8,
            flexShrink: 0,
          }}
        >
          <If when={goal()?.status !== 'complete'}>
            <Button
              testID="chat-goal-panel-toggle"
              class="disabled:opacity-40"
              style={{
                height: 30,
                paddingHorizontal: 14,
                borderRadius: 999,
                borderWidth: 0.5,
                borderColor: pillBorder(),
                backgroundColor: desktopGlassInsetFill(),
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 5,
                ...desktopSpringBtnTransition(),
              }}
              hoverStyle={desktopPillHover()}
              activeStyle={desktopPressActive}
              disabled={state().busy}
              onPress={() => { void run(props.owner.controller.toggle); }}
            >
              <Icon name={goal()?.status === 'active' ? 'pause' : 'play'} size={13} color={p().foreground} />
              <Text style={{ fontSize: 12.5, lineHeight: 15, fontWeight: '500', color: p().foreground }}>
                {t(goal()?.status === 'active' ? 'chat.goal.action.pause' : 'chat.goal.action.resume')}
              </Text>
            </Button>
          </If>
          <Button
            testID="chat-goal-panel-clear"
            class="disabled:opacity-40"
            style={{
              height: 30,
              paddingHorizontal: 14,
              borderRadius: 999,
              borderWidth: 0.5,
              borderColor: desktopColorWithAlpha(p().error, p().dark ? 0.28 : 0.20),
              backgroundColor: desktopColorWithAlpha(p().error, p().dark ? 0.16 : 0.10),
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'center',
              ...desktopSpringBtnTransition(),
            }}
            hoverStyle={desktopPillHover(
              desktopColorWithAlpha(p().error, p().dark ? 0.24 : 0.16),
              desktopColorWithAlpha(p().error, p().dark ? 0.42 : 0.30),
            )}
            activeStyle={desktopPressActive}
            disabled={state().busy}
            onPress={() => { void run(props.owner.controller.clear); }}
          >
            <Text style={{ fontSize: 12.5, lineHeight: 15, fontWeight: '500', color: p().error }}>
              {t('chat.goal.action.clear')}
            </Text>
          </Button>
        </View>
      </If>
      <NativeToast testID="chat-goal-panel-toast" message={props.notification ?? null} />
    </View>
  );
}

export function NativeGoalRow(props: { owner: NativeGoalOwner; enabled: boolean; active: boolean; open: boolean; onOpenChange: (open: boolean) => void; notification?: ToastMessage | null; renderPanel?: boolean }) {
  const state = props.owner.state, goal = () => state().goal;
  if (platform?.desktop === true) {
    const p = () => desktopPalette();
    const tone = () => desktopGoalToneColor(goal()?.status);
    const toggleBorder = () => colorScheme() === 'dark' ? 'rgba(255, 255, 255, 0.10)' : 'rgba(15, 23, 42, 0.06)';
    return <If when={props.enabled}>
      <If when={!!goal()}>
        <View
          testID="chat-goal-row"
          accessibilityLabel={t('chat.goal.row.aria')}
          style={{
            flexDirection: 'row',
            minWidth: 0,
            minHeight: 30,
            alignItems: 'center',
            gap: 8,
            paddingHorizontal: 8,
            paddingVertical: 2,
            borderRadius: 10,
            ...desktopBtnTransition,
          }}
          hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
        >
          <View
            style={{
              width: 24,
              height: 24,
              borderRadius: 7,
              backgroundColor: goal()?.status === 'paused' ? desktopGlassInsetFill() : desktopColorWithAlpha(tone(), p().dark ? 0.16 : 0.12),
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <Icon name="target" size={13} color={tone()} />
          </View>
          <Button
            testID="chat-goal-details"
            accessibilityLabel={t('chat.goal.row.aria')}
            style={{
              flex: 1,
              minWidth: 0,
              height: 26,
              borderRadius: 7,
              paddingHorizontal: 4,
              flexDirection: 'row',
              alignItems: 'center',
              ...desktopBtnTransition,
            }}
            hoverStyle={{ backgroundColor: desktopGlassHoverFill() }}
            onPress={() => { if (props.active) props.onOpenChange(true); }}
          >
            <Text style={{ flex: 1, fontSize: 13, lineHeight: 18, fontWeight: '500', color: p().foreground, numberOfLines: 1, textOverflow: 'ellipsis', textAlign: 'left' }}>
              {goal()?.objective.split(/\r?\n/, 1)[0]}
            </Text>
          </Button>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, height: 26, paddingHorizontal: 8, borderRadius: 999 }}>
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: tone(), flexShrink: 0 }} />
              <Text style={{ ...desktopActionLabel, color: p().mutedForeground }}>
                {goal() ? statusLabel(goal()!.status) : ''}
              </Text>
              <Text style={{ fontSize: 11, lineHeight: 14, color: p().mutedForeground, opacity: 0.6 }}>·</Text>
              <Text style={{ ...desktopActionLabel, color: p().mutedForeground, fontVariant: ['tabular-nums'] }}>
                {goal()?.rounds}/{goal()?.maxRounds}
              </Text>
            </View>
            <If when={goal()?.status !== 'complete'}>
              <Button
                testID="chat-goal-toggle"
                class="disabled:opacity-40"
                style={{
                  height: 26,
                  paddingHorizontal: 10,
                  borderRadius: 999,
                  borderWidth: 0.5,
                  borderColor: toggleBorder(),
                  backgroundColor: desktopGlassInsetFill(),
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  flexShrink: 0,
                  ...desktopSpringBtnTransition(),
                }}
                hoverStyle={desktopPillHover()}
                activeStyle={desktopPressActive}
                disabled={state().busy || !props.active}
                onPress={() => { void props.owner.controller.toggle(); }}
              >
                <Icon name={goal()?.status === 'active' ? 'pause' : 'play'} size={12} color={p().foreground} />
                <Text style={{ ...desktopActionLabel, color: p().foreground }}>
                  {t(goal()?.status === 'active' ? 'chat.goal.action.pause' : 'chat.goal.action.resume')}
                </Text>
              </Button>
            </If>
          </View>
        </View>
      </If>
      <If when={props.renderPanel !== false}>
        <NativeGoalPanel owner={props.owner} open={props.open} active={props.active} onClose={() => props.onOpenChange(false)} notification={props.notification} />
      </If>
    </If>;
  }
  return <If when={props.enabled}>
    <If when={!!goal()}>
      <View testID="chat-goal-row" class="flex-row items-center gap-1.5 py-0.5" accessibilityLabel={t('chat.goal.row.aria')}>
        <Icon name="target" size={14} color={goal()?.status === 'active' ? nativeAppearance.current()?.webTheme?.[colorScheme()].colors.status.info ?? token('foreground') : token(goal()?.status === 'complete' ? 'success' : 'muted-foreground')} />
        <Button testID="chat-goal-details" class="flex-1 min-w-0 min-h-8 flex-row items-center" accessibilityLabel={t('chat.goal.row.aria')} onPress={() => { if (props.active) props.onOpenChange(true); }}><Text class="flex-1 text-foreground" style={{ ...nativeChatTextStyle('uiLabel'), numberOfLines: 1, textAlign: 'left' }}>{goal()?.objective.split(/\r?\n/, 1)[0]}</Text></Button>
        <Text class="text-muted-foreground" style={{ ...nativeChatTextStyle('meta'), flexShrink: 0 }}>{goal() ? statusLabel(goal()!.status) : ''}</Text>
        <Text class="text-muted-foreground" style={{ ...nativeChatTextStyle('meta'), flexShrink: 0 }}>{goal()?.rounds}/{goal()?.maxRounds}</Text>
        <If when={goal()?.status !== 'complete'}><Button testID="chat-goal-toggle" class="min-h-8 px-2 flex-row items-center gap-1.5 rounded-lg active:bg-accent disabled:opacity-40" style={{ flexShrink: 0 }} disabled={state().busy || !props.active} onPress={() => { void props.owner.controller.toggle(); }}><Icon name={goal()?.status === 'active' ? 'pause' : 'play'} size={14} /><Text class="text-foreground" style={nativeChatTextStyle('uiLabel')}>{t(goal()?.status === 'active' ? 'chat.goal.action.pause' : 'chat.goal.action.resume')}</Text></Button></If>
      </View>
    </If>
    <If when={props.renderPanel !== false}>
      <NativeGoalPanel owner={props.owner} open={props.open} active={props.active} onClose={() => props.onOpenChange(false)} notification={props.notification} />
    </If>
  </If>;
}

export function NativeGoalPanel(props: { owner: NativeGoalOwner; open: boolean; active: boolean; onClose: () => void; notification?: ToastMessage | null }) {
  const state = props.owner.state, goal = () => state().goal;
  const run = async (operation: () => Promise<string>) => { if (await operation() === 'acknowledged') props.onClose(); };
  return <Sheet open={props.open && props.active} detents={[.98]} viewportDetents closeOnSwipe onOpenChange={e => { if (!e.open) props.onClose(); }} popupClass="bg-background rounded-t-3xl" backdropClass="bg-background/50">
    <If when={props.open && props.active}><View class="flex-1 px-5 pt-3 gap-4">
      <View class="flex-row items-center gap-2"><Text class="flex-1 text-2xl font-semibold text-foreground">{t('chat.goal.dialog.titleManage')}</Text><Button testID="chat-goal-panel-close" class="min-h-11 min-w-11 items-center justify-center" accessibilityLabel={t('mobile.surface.closeAria')} onPress={props.onClose}><Icon name="close" size={20} /></Button></View>
      <If when={!!goal()}>
        <Scroll testID="chat-goal-panel" class="flex-1" contentClass="gap-4 pb-2">
          <View selectable><Text class="text-foreground" style={{ fontSize: 17, lineHeight: 26 }}>{goal()?.objective}</Text></View>
          <If when={!!goal()?.reason}><View selectable><Text class="text-sm text-muted-foreground">{goal()?.reason}</Text></View></If>
        </Scroll>
        <Text class="text-sm text-muted-foreground">{goal() ? statusLabel(goal()!.status) : ''} · {goal()?.rounds}/{goal()?.maxRounds}</Text>
        <View class="flex-row justify-end gap-2" style={{ paddingBottom: keyboardFrame().height > 0 ? 20 : Math.max(20, safeArea().bottom) }}>
          <If when={goal()?.status !== 'complete'}><Button testID="chat-goal-panel-toggle" class={action} style={{ minHeight: 48, paddingHorizontal: 16 }} disabled={state().busy} onPress={() => { void run(props.owner.controller.toggle); }}><Text class="text-foreground" style={{ fontSize: 17 }}>{t(goal()?.status === 'active' ? 'chat.goal.action.pause' : 'chat.goal.action.resume')}</Text></Button></If>
          <Button testID="chat-goal-panel-clear" class="px-4 flex-row items-center justify-center rounded-xl bg-destructive/10 active:bg-destructive/20 disabled:opacity-40" style={{ minHeight: 48 }} disabled={state().busy} onPress={() => { void run(props.owner.controller.clear); }}><Text class="text-destructive" style={{ fontSize: 17 }}>{t('chat.goal.action.clear')}</Text></Button>
        </View>
      </If>
      <NativeToast testID="chat-goal-panel-toast" message={props.notification ?? null} />
    </View></If>
  </Sheet>;
}
