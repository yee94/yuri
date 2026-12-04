import { cleanup, computed, createAnimatedValue, effect, lifecycle, reduceMotion, signal, Text, untracked, View } from 'nsh';
import { Button } from 'nsh/base';
import { mergeQuestionDelegateData, type QuestionDelegateData } from '../ui/src/lib/questionAutoDelegateData';
import type { QuestionRequest } from '../ui/src/types/question';
import type { QuestionAutoDelegateSnapshot } from '../web/server/lib/question-auto-delegate/core';
import { t } from './i18n';
import { record, type RuntimeEvent } from './model';
import {
  autoRepliedRequests, isQuestionDelegateLocked, isStaleQuestionDelegateTip, questionDelegateDeadline, questionDelegatePauseFailure,
  questionDelegatePauseResult, questionDelegateSnapshotFrom, questionDelegateView, QUESTION_DELEGATE_DELAY_MS,
  type QuestionDelegatePauseResult, type QuestionDelegateRequest,
} from './question-delegate-model';
import { createReadSWR } from './read-swr';
import { app, captureHostOperation } from './state';

type Hold = { interacted: boolean; pausePending: boolean; pauseFailed: boolean };
type Store = { scope: string; data?: QuestionDelegateData; loadFailed: boolean; unsupported: boolean };

// One snapshot per saved connection: it survives suspension, while every request stays fenced by the current Host operation.
const hostScope = () => {
  const connection = app.connection();
  return connection ? JSON.stringify([connection.id, connection.url, connection.authorizationID ?? null]) : '';
};
const store = signal<Store>({ scope: '', loadFailed: false, unsupported: false });
const holds = signal<Record<string, Hold>>({});
const reads = createReadSWR(hostScope, Number.POSITIVE_INFINITY);
const autoReplyListeners = new Set<(request: QuestionDelegateRequest) => void>();
let sequence = 0, observers = 0;

const snapshotState = (): Store => {
  const scope = hostScope(), value = store();
  return value.scope === scope ? value : { scope, loadFailed: false, unsupported: false };
};

function adopt(scope: string, snapshot: QuestionAutoDelegateSnapshot, requestSequence: number) {
  const previous = store(), before = previous.scope === scope ? previous.data : undefined;
  const data = mergeQuestionDelegateData(before, { snapshot, receivedAt: Date.now(), sequence: requestSequence, retiredEpochs: [] });
  if (data === before && !previous.loadFailed && !previous.unsupported) return;
  store.set({ scope, data, loadFailed: false, unsupported: false });
  if (lifecycle() !== 'active') return;
  for (const request of autoRepliedRequests(before, data)) for (const listener of autoReplyListeners) listener(request);
}

function loadQuestionDelegate(force = true): Promise<void> {
  const scope = hostScope();
  if (!scope) return Promise.resolve();
  return reads.load(async fresh => {
    const operation = captureHostOperation(), requestSequence = ++sequence;
    if (!operation.current()) return false;
    try {
      const snapshot = questionDelegateSnapshotFrom(await operation.request('/api/question-auto-delegate'));
      if (!fresh() || scope !== hostScope()) return false;
      adopt(scope, snapshot, requestSequence);
      return true;
    } catch (error) {
      if (!fresh() || scope !== hostScope() || !operation.current()) return false;
      // A Host without the route has no automatic answer; a failed read keeps the previous snapshot.
      const unsupported = record(error).status === 404, previous = snapshotState();
      store.set({ ...previous, loadFailed: !unsupported, unsupported });
      return unsupported;
    }
  }, force);
}

function refreshQuestionDelegate() {
  reads.invalidate();
  if (observers > 0) void loadQuestionDelegate();
}

function retainQuestionDelegate() {
  observers++;
  void loadQuestionDelegate(false);
  let released = false;
  return () => { if (!released) { released = true; observers--; } };
}

/** Root event fan-out: revision tips and stream (re)opening invalidate the snapshot; observers lead with GET. */
export function onQuestionDelegateEvent(event: RuntimeEvent) {
  if (event.key !== 'global') return;
  if (event.type === 'yuri:question-auto-delegate-changed') {
    if (isStaleQuestionDelegateTip(snapshotState().data, event.body)) return;
  } else if (event.type !== 'yuri:event-stream-ready' && event.type !== 'reconnected') return;
  refreshQuestionDelegate();
}

/** Keeps the snapshot observed for a chat that has shown questions, so automatic answers are confirmed after the card leaves. */
export function observeQuestionAutoReplies(listener: (request: QuestionDelegateRequest) => void) {
  const release = retainQuestionDelegate();
  autoReplyListeners.add(listener);
  return () => { autoReplyListeners.delete(listener); release(); };
}

async function pauseRequest(identity: { requestID: string; sessionID: string; directory: string }): Promise<QuestionDelegatePauseResult> {
  const scope = hostScope(), operation = captureHostOperation(), requestSequence = ++sequence;
  try {
    const body = record(await operation.request(`/api/question-auto-delegate/requests/${encodeURIComponent(identity.requestID)}/pause`, 'POST', { ...identity, reason: 'interaction' }));
    if (scope === hostScope()) {
      try { adopt(scope, questionDelegateSnapshotFrom(body.snapshot), requestSequence); } catch { /* The refresh below stays authoritative. */ }
    }
    return questionDelegatePauseResult(body.outcome);
  } catch (error) {
    return questionDelegatePauseFailure(error);
  } finally {
    refreshQuestionDelegate();
  }
}

function patchHold(key: string, patch: Partial<Hold>) {
  const previous = holds()[key] ?? { interacted: false, pausePending: false, pauseFailed: false };
  holds.set({ ...holds(), [key]: { ...previous, ...patch } });
}
function discardHold(key: string) {
  if (!(key in holds())) return;
  const next = { ...holds() };
  delete next[key];
  holds.set(next);
}

export type QuestionDelegation = ReturnType<typeof createQuestionDelegation>;

/** Web `useQuestionDelegation`: completed interactions hold the countdown and pause it on the Host; the Host owns the timer and the answer. */
export function createQuestionDelegation(question: () => QuestionRequest) {
  const key = () => JSON.stringify([hostScope(), question().sessionID, question().id]);
  const data = () => snapshotState().data;
  const request = () => data()?.snapshot.requests.find(item => item.requestID === question().id);
  const hold = () => holds()[key()];
  const held = () => hold()?.interacted ?? false;
  const claim = signal<{ key: string; epoch?: string } | null>(null);
  const claimed = () => { const value = claim(); return !!value && value.key === key() && (!value.epoch || value.epoch === data()?.snapshot.epoch); };
  const awaitingClaim = () => claimed() && !isQuestionDelegateLocked(request());
  const startedAt = Date.now();
  cleanup(retainQuestionDelegate());

  async function pause(retry = false) {
    const id = key(), current = holds()[id];
    if (claimed() || current?.pausePending || (!retry && current?.pauseFailed)) return;
    const live = request();
    if (isQuestionDelegateLocked(live)) { if (retry) refreshQuestionDelegate(); return; }
    patchHold(id, { interacted: true, pausePending: true, pauseFailed: false });
    const result = await pauseRequest({ requestID: question().id, sessionID: live?.sessionID || question().sessionID, directory: live?.directory || '' });
    if (id in holds()) patchHold(id, { pausePending: false, ...(result === 'failed' ? { pauseFailed: true } : {}) });
  }

  // A pause that found no counting request retries once the Host lists this question as counting.
  const pendingPause = computed(() => held() && !claimed() && (!request() || request()!.state === 'counting') ? `${request()?.requestID ?? ''}:${request()?.state ?? ''}` : '');
  effect(() => { if (pendingPause()) untracked(() => { void pause(); }); });
  effect(() => { if (request()?.state === 'settled') untracked(() => discardHold(key())); });

  return {
    request,
    unsupported: () => snapshotState().unsupported,
    locked: () => claimed() || isQuestionDelegateLocked(request()),
    view: () => questionDelegateView({ enabled: data()?.snapshot.enabled !== false, request: request(), held: held(), claimed: claimed(), awaitingClaim: awaitingClaim(),
      loadFailed: snapshotState().loadFailed, pauseFailed: hold()?.pauseFailed ?? false }),
    deadline: () => questionDelegateDeadline(data(), request(), startedAt),
    delayMs: () => data()?.snapshot.delayMs ?? QUESTION_DELEGATE_DELAY_MS,
    busy: () => !!hold()?.pausePending,
    interaction: () => { if (!claimed() && !held()) void pause(); },
    retry: (retryPause: boolean) => { if (retryPause) void pause(true); else refreshQuestionDelegate(); },
    submissionClaimed: () => { claim.set({ key: key(), epoch: data()?.snapshot.epoch }); refreshQuestionDelegate(); },
    settled: () => discardHold(key()),
  };
}

// Web `LiveCountdown`: a caption over a draining bar. Only this leaf ticks; the bar drains on the native animation graph.
function LiveCountdown(props: { deadline: number; duration: number }) {
  const seconds = signal(0);
  const progress = createAnimatedValue(1);
  effect(() => {
    const deadline = props.deadline, duration = props.duration, active = lifecycle() === 'active', reduced = reduceMotion();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fraction = () => duration > 0 ? Math.min(1, Math.max(0, deadline - Date.now()) / duration) : 0;
    const tick = () => {
      const time = Math.max(0, deadline - Date.now());
      seconds.set(Math.ceil(time / 1000));
      if (reduced) progress.set(fraction());
      if (active && time > 0) timer = setTimeout(tick, time % 1000 || 1000);
    };
    tick();
    progress.set(fraction());
    if (active && !reduced && fraction() > 0) void progress.timing(0, { duration: Math.max(0, deadline - Date.now()), easing: 'linear' });
    return () => { clearTimeout(timer); void progress.stop(); };
  });
  return (
    <View testID="question-delegate-countdown" class="min-w-0 gap-1">
      <Text class="text-xs text-muted-foreground" style={{ fontVariant: ['tabular-nums'], numberOfLines: 1 }}>
        {seconds() > 0 ? t('chat.questionDelegate.countdown', { seconds: seconds() }) : t('chat.questionDelegate.awaiting')}
      </Text>
      <View accessibilityElementsHidden class="h-1 w-full overflow-hidden rounded-full bg-foreground/10">
        <View class="h-full w-full origin-left rounded-full bg-primary/70" style={{ transform: [{ scaleX: progress }] }} />
      </View>
    </View>
  );
}

/** The footer's leading slot: countdown, Host state, or a failure that retries in place; no row of its own. */
export function QuestionDelegateStatus(props: { delegation: QuestionDelegation }) {
  const delegation = props.delegation;
  const view = computed(() => delegation.unsupported() ? null : delegation.view());
  const action = () => view()?.action ?? null;
  return (
    <If when={!!view()}>
      <If when={!!action()} else={
        <If when={!!view()?.countdown} else={
          <Text testID="question-delegate-status" class="text-xs text-muted-foreground" style={{ numberOfLines: 2 }}>{view()?.status ? t(view()!.status!) : ''}</Text>
        }>
          <LiveCountdown deadline={delegation.deadline()} duration={delegation.delayMs()} />
        </If>
      }>
        <Button testID="question-delegate-retry" class="self-start min-h-9 justify-center disabled:opacity-40" disabled={delegation.busy()}
          onPress={() => delegation.retry(action()?.retryPause === true)}>
          <Text class={view()?.alert ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'} style={{ numberOfLines: 2 }}>
            {`${t(view()?.alert ?? view()?.status ?? 'chat.questionDelegate.uncertain')} · ${t(action()?.label ?? 'chat.questionDelegate.retry')}`}
          </Text>
        </Button>
      </If>
    </If>
  );
}
