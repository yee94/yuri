import { cleanup, computed, effect, lifecycle, platform, signal, untracked } from 'nsh';
import { mergeQuestionDelegateData, type QuestionDelegateData } from '../ui/src/lib/questionAutoDelegateData';
import type { QuestionRequest } from '../ui/src/types/question';
import type { QuestionAutoDelegateSnapshot } from '../web/shared/question-auto-delegate';
import { createQueryClient } from './kit';
import { record, type RuntimeEvent } from './model';
import {
  autoRepliedRequests,
  isQuestionDelegateLocked,
  isStaleQuestionDelegateTip,
  questionDelegateDeadline,
  questionDelegatePauseFailure,
  questionDelegatePauseResult,
  questionDelegateSnapshotFrom,
  questionDelegateView,
  QUESTION_DELEGATE_DELAY_MS,
  type QuestionDelegatePauseResult,
  type QuestionDelegateRequest,
} from './question-delegate-model';
import { app, captureHostOperation, resolveActiveHostRuntime, type ActiveHostRuntime } from './state';

type Hold = { interacted: boolean; pausePending: boolean; pauseFailed: boolean };
type Store = { scope: string; data?: QuestionDelegateData; loadFailed: boolean; unsupported: boolean };

export const isQuestionDelegateDesktop = () => platform?.desktop === true;
export const isQuestionDelegateForeground = () =>
  isQuestionDelegateDesktop() ? lifecycle() !== 'background' : lifecycle() === 'active';

const resolveRuntime = (): ActiveHostRuntime | null =>
  typeof resolveActiveHostRuntime === 'function' ? resolveActiveHostRuntime() : null;
const connectionScope = (c: { id: string; url: string; authorizationID?: string | null } | null) =>
  c ? JSON.stringify([c.id, c.url, c.authorizationID ?? null]) : '';

// One snapshot per saved connection: survives suspension and isolates multi-window desktop hosts.
const hostScope = (rt: ActiveHostRuntime | null = resolveRuntime()) =>
  connectionScope(rt ? rt.connection() : app.connection());
const captureFor = (rt: ActiveHostRuntime | null) => (rt ? rt.captureHostOperation() : captureHostOperation());
const emptyStore = (scope: string): Store => ({ scope, loadFailed: false, unsupported: false });
const stores = signal<Record<string, Store>>({});
const holds = signal<Record<string, Hold>>({});
const delegateReads = createQueryClient({ maxEntries: 8 });
const autoReplyListeners = new Map<string, Set<(request: QuestionDelegateRequest) => void>>();
const observerCounts = new Map<string, number>();
let sequence = 0;

const snapshotState = (rt: ActiveHostRuntime | null = resolveRuntime()): Store => {
  const scope = hostScope(rt);
  return scope ? (stores()[scope] ?? emptyStore(scope)) : emptyStore('');
};
const setStoreFor = (scope: string, next: Store) => {
  if (!scope) return;
  const current = stores();
  const entries = Object.entries(current);
  const pruned = entries.length >= 16 && !(scope in current) ? Object.fromEntries(entries.slice(1)) : { ...current };
  pruned[scope] = next;
  stores.set(pruned);
};
const patchHold = (key: string, patch: Partial<Hold>) =>
  holds.set({ ...holds(), [key]: { ...(holds()[key] ?? { interacted: false, pausePending: false, pauseFailed: false }), ...patch } });
const discardHold = (key: string) => {
  if (key in holds()) {
    const next = { ...holds() };
    delete next[key];
    holds.set(next);
  }
};

function adopt(scope: string, snapshot: QuestionAutoDelegateSnapshot, requestSequence: number) {
  const previous = stores()[scope] ?? emptyStore(scope);
  const before = previous.data;
  const data = mergeQuestionDelegateData(before, { snapshot, receivedAt: Date.now(), sequence: requestSequence, retiredEpochs: [] });
  if (data === before && !previous.loadFailed && !previous.unsupported) return;
  setStoreFor(scope, { scope, data, loadFailed: false, unsupported: false });
  if (isQuestionDelegateForeground()) {
    const listeners = autoReplyListeners.get(scope);
    if (listeners?.size) {
      for (const req of autoRepliedRequests(before, data)) {
        for (const listener of listeners) listener(req);
      }
    }
  }
}

function loadQuestionDelegate(force = true, rt: ActiveHostRuntime | null = resolveRuntime()): Promise<void> {
  const scope = hostScope(rt);
  if (!scope) return Promise.resolve();
  return delegateReads
    .fetch(
      [scope],
      async () => {
        const operation = captureFor(rt);
        const requestSequence = ++sequence;
        if (!operation.current()) throw new Error('delegate_stale');
        try {
          const snapshot = questionDelegateSnapshotFrom(await operation.request('/api/question-auto-delegate'));
          if (scope !== hostScope(rt)) throw new Error('delegate_stale');
          adopt(scope, snapshot, requestSequence);
          return true;
        } catch (error) {
          if (scope !== hostScope(rt) || !operation.current()) throw new Error('delegate_stale');
          // A Host without the route has no automatic answer; a failed read keeps the previous snapshot.
          const unsupported = record(error).status === 404;
          setStoreFor(scope, { ...(stores()[scope] ?? emptyStore(scope)), loadFailed: !unsupported, unsupported });
          if (!unsupported) throw error;
          return true;
        }
      },
      { force, staleTime: Number.POSITIVE_INFINITY },
    )
    .then(
      () => {},
      () => {},
    );
}

function refreshQuestionDelegate(rt: ActiveHostRuntime | null = resolveRuntime()) {
  const scope = hostScope(rt);
  if (!scope) {
    delegateReads.invalidateQueries();
    return;
  }
  delegateReads.invalidateQueries([scope]);
  if ((observerCounts.get(scope) ?? 0) > 0) void loadQuestionDelegate(true, rt);
}

function retainQuestionDelegate(rt: ActiveHostRuntime | null = resolveRuntime()) {
  const scope = hostScope(rt);
  if (scope) observerCounts.set(scope, (observerCounts.get(scope) ?? 0) + 1);
  void loadQuestionDelegate(false, rt);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (!scope) return;
    const next = (observerCounts.get(scope) ?? 1) - 1;
    if (next <= 0) observerCounts.delete(scope);
    else observerCounts.set(scope, next);
  };
}

/** Root event fan-out: revision tips and stream (re)opening invalidate the snapshot; observers lead with GET. */
export function onQuestionDelegateEvent(event: RuntimeEvent) {
  if (event.key !== 'global') return;
  const rt = resolveRuntime();
  if (event.type === 'yuri:question-auto-delegate-changed' || event.type === 'yuri:question-auto-delegate') {
    if (isStaleQuestionDelegateTip(snapshotState(rt).data, event.body)) return;
  } else if (event.type !== 'yuri:event-stream-ready' && event.type !== 'reconnected') return;
  refreshQuestionDelegate(rt);
}

/** Keeps the snapshot observed for a chat that has shown questions, so automatic answers are confirmed after the card leaves. */
export function observeQuestionAutoReplies(listener: (request: QuestionDelegateRequest) => void) {
  const rt = resolveRuntime();
  const scope = hostScope(rt);
  const release = retainQuestionDelegate(rt);
  if (scope) {
    let bucket = autoReplyListeners.get(scope);
    if (!bucket) {
      bucket = new Set();
      autoReplyListeners.set(scope, bucket);
    }
    bucket.add(listener);
  }
  return () => {
    if (scope) {
      const bucket = autoReplyListeners.get(scope);
      if (bucket) {
        bucket.delete(listener);
        if (bucket.size === 0) autoReplyListeners.delete(scope);
      }
    }
    release();
  };
}

async function pauseRequest(
  identity: { requestID: string; sessionID: string; directory: string },
  rt: ActiveHostRuntime | null,
): Promise<QuestionDelegatePauseResult> {
  const scope = hostScope(rt);
  const operation = captureFor(rt);
  const requestSequence = ++sequence;
  try {
    const body = record(
      await operation.request(
        `/api/question-auto-delegate/requests/${encodeURIComponent(identity.requestID)}/pause`,
        'POST',
        { ...identity, reason: 'interaction' },
      ),
    );
    if (scope === hostScope(rt)) {
      try {
        adopt(scope, questionDelegateSnapshotFrom(body.snapshot), requestSequence);
      } catch {
        /* The refresh below stays authoritative. */
      }
    }
    return questionDelegatePauseResult(body.outcome);
  } catch (error) {
    return questionDelegatePauseFailure(error);
  } finally {
    refreshQuestionDelegate(rt);
  }
}

export type QuestionDelegation = ReturnType<typeof createQuestionDelegation>;

/** Web `useQuestionDelegation`: completed interactions hold the countdown and pause it on the Host; the Host owns the timer and the answer. */
export function createQuestionDelegation(question: () => QuestionRequest) {
  const rt = resolveRuntime();
  const key = () => JSON.stringify([hostScope(rt), question().sessionID, question().id]);
  const data = () => snapshotState(rt).data;
  const request = () => data()?.snapshot.requests.find(item => item.requestID === question().id);
  const hold = () => holds()[key()];
  const held = () => hold()?.interacted ?? false;
  const claim = signal<{ key: string; epoch?: string } | null>(null);
  const claimed = () => {
    const v = claim();
    return !!v && v.key === key() && (!v.epoch || v.epoch === data()?.snapshot.epoch);
  };
  const startedAt = Date.now();
  const isDisabled = () => data()?.snapshot.enabled === false || request()?.state === 'disabled';
  cleanup(retainQuestionDelegate(rt));

  async function pause(retry = false) {
    const id = key();
    const current = holds()[id];
    if (claimed() || current?.pausePending || (!retry && current?.pauseFailed)) return;
    const live = request();
    if (data()?.snapshot.enabled === false || live?.state === 'disabled') {
      if (id in holds()) patchHold(id, { pausePending: false, pauseFailed: false });
      if (retry) refreshQuestionDelegate(rt);
      return;
    }
    if (isQuestionDelegateLocked(live)) {
      if (retry) refreshQuestionDelegate(rt);
      return;
    }
    patchHold(id, { interacted: true, pausePending: true, pauseFailed: false });
    const result = await pauseRequest(
      { requestID: question().id, sessionID: live?.sessionID || question().sessionID, directory: live?.directory || '' },
      rt,
    );
    if (id in holds()) {
      patchHold(id, {
        pausePending: false,
        ...(result === 'failed' ? { pauseFailed: true } : { pauseFailed: false }),
      });
    }
  }

  // A pause that found no counting request retries once the Host lists this question as counting.
  const pendingPause = computed(() =>
    held() && !claimed() && !isDisabled() && (!request() || request()!.state === 'counting')
      ? `${request()?.requestID ?? ''}:${request()?.state ?? ''}`
      : '',
  );
  effect(() => {
    if (pendingPause()) untracked(() => { void pause(); });
  });
  effect(() => {
    if (request()?.state === 'settled') untracked(() => discardHold(key()));
  });

  return {
    request,
    unsupported: () => snapshotState(rt).unsupported,
    locked: () => claimed() || isQuestionDelegateLocked(request()),
    view: () =>
      questionDelegateView({
        enabled: data()?.snapshot.enabled !== false,
        request: request(),
        held: held(),
        claimed: claimed(),
        awaitingClaim: claimed() && !isQuestionDelegateLocked(request()),
        loadFailed: snapshotState(rt).loadFailed,
        pauseFailed: hold()?.pauseFailed ?? false,
      }),
    deadline: () => questionDelegateDeadline(data(), request(), startedAt),
    delayMs: () => data()?.snapshot.delayMs ?? QUESTION_DELEGATE_DELAY_MS,
    busy: () => !!hold()?.pausePending,
    interaction: () => { if (!claimed() && !held() && !isDisabled()) void pause(); },
    retry: (retryPause: boolean) => { if (retryPause) void pause(true); else refreshQuestionDelegate(rt); },
    submissionClaimed: () => { claim.set({ key: key(), epoch: data()?.snapshot.epoch }); refreshQuestionDelegate(rt); },
    settled: () => discardHold(key()),
  };
}
