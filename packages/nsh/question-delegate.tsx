import { computed, createAnimatedValue, effect, reduceMotion, signal, Text, View } from 'nsh';
import { Button } from 'nsh/base';
import { t } from './i18n';
import { createTimeout } from './kit';
import {
  createQuestionDelegation,
  isQuestionDelegateDesktop,
  isQuestionDelegateForeground,
  observeQuestionAutoReplies,
  onQuestionDelegateEvent,
  type QuestionDelegation,
} from './question-delegate-store';

export { createQuestionDelegation, observeQuestionAutoReplies, onQuestionDelegateEvent, type QuestionDelegation };

// Web `LiveCountdown`: a caption over a draining bar. Only this leaf ticks; the bar drains on the native animation graph.
function LiveCountdown(props: { deadline: number; duration: number }) {
  const seconds = signal(0), progress = createAnimatedValue(1), timer = createTimeout();
  effect(() => {
    const deadline = props.deadline, duration = props.duration, active = isQuestionDelegateForeground(), reduced = reduceMotion();
    const fraction = () => duration > 0 ? Math.min(1, Math.max(0, deadline - Date.now()) / duration) : 0;
    const tick = () => {
      const time = Math.max(0, deadline - Date.now()); seconds.set(Math.ceil(time / 1000));
      if (reduced) progress.set(fraction());
      if (active && time > 0) timer.schedule(tick, time % 1000 || 1000);
    };
    tick(); progress.set(fraction());
    if (active && !reduced && fraction() > 0) void progress.timing(0, { duration: Math.max(0, deadline - Date.now()), easing: 'linear' });
    return () => { timer.clear(); void progress.stop(); };
  });
  return <View testID="question-delegate-countdown" class="min-w-0 gap-1">
    <Text testID="question-delegate-caption" class="text-xs text-muted-foreground" style={{ fontVariant: ['tabular-nums'], numberOfLines: 1 }}>{seconds() > 0 ? t('chat.questionDelegate.countdown', { seconds: seconds() }) : t('chat.questionDelegate.awaiting')}</Text>
    <View testID="question-delegate-progress-track" accessibilityElementsHidden class="h-1 w-full overflow-hidden rounded-full bg-foreground/10">
      <View testID="question-delegate-progress-bar" class="h-full w-full origin-left rounded-full bg-primary/70" style={{ transformOrigin: '0% 50%', transform: [{ scaleX: progress }] }} />
    </View>
  </View>;
}

/** The footer's leading slot: countdown, Host state, or a failure that retries in place; no row of its own. */
export function QuestionDelegateStatus(props: { delegation: QuestionDelegation }) {
  const desktop = isQuestionDelegateDesktop();
  const view = computed(() => props.delegation.unsupported() ? null : props.delegation.view()), action = () => view()?.action ?? null;
  return <If when={!!view()}>
    <If when={!!action()} else={<If when={!!view()?.countdown} else={<Text testID="question-delegate-status" class="text-xs text-muted-foreground" style={{ numberOfLines: 2 }}>{view()?.status ? t(view()!.status!) : ''}</Text>}><LiveCountdown deadline={props.delegation.deadline()} duration={props.delegation.delayMs()} /></If>}>
      <Button testID="question-delegate-retry" class={desktop ? 'self-start min-h-7 px-1.5 -ml-1.5 rounded-md justify-center hover:bg-accent active:bg-accent disabled:opacity-40' : 'self-start min-h-9 justify-center disabled:opacity-40'} disabled={props.delegation.busy()} onPress={() => props.delegation.retry(action()?.retryPause === true)}>
        <Text class={view()?.alert ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'} style={{ numberOfLines: 2 }}>{`${t(view()?.alert ?? view()?.status ?? 'chat.questionDelegate.uncertain')} · ${t(action()?.label ?? 'chat.questionDelegate.retry')}`}</Text>
      </Button>
    </If>
  </If>;
}
