import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import type { QuestionDelegateData } from '../ui/src/lib/questionAutoDelegateData';
import type { QuestionAutoDelegateRequestSnapshot, QuestionAutoDelegateSnapshot } from '../web/server/lib/question-auto-delegate/core';
import { record, text } from './model';
import { isQuestionSubmissionClaimed } from './question-model';

export type QuestionDelegateRequest = QuestionAutoDelegateRequestSnapshot;
export type QuestionDelegatePauseResult = 'paused' | 'not_found' | 'claimed' | 'failed';
export type QuestionDelegateView = {
  countdown: boolean;
  status: I18nKey | null;
  alert: I18nKey | null;
  action: { label: I18nKey; retryPause: boolean } | null;
};

export const QUESTION_DELEGATE_DELAY_MS = 30_000;
const requestStates = new Set(['counting', 'paused', 'disabled', 'submitting', 'uncertain', 'settled']);
const lockedStates = new Set(['submitting', 'uncertain', 'settled']);
const pauseReasons = new Set(['interaction', 'user', 'goal']);
const submitters = new Set(['manual', 'auto']);
const resolutions = new Set(['replied', 'rejected', 'external']);
const coverageStates = new Set(['ready', 'reconciling', 'partial']);
const nullableEnum = (value: unknown, allowed: Set<string>) => value === null || typeof value === 'string' && allowed.has(value);

function invalid(): never { throw new Error('Invalid question auto-delegate snapshot'); }

/** Same acceptance as Web `snapshotSchema`; a malformed body never replaces the retained snapshot. */
export function questionDelegateSnapshotFrom(value: unknown): QuestionAutoDelegateSnapshot {
  const raw = record(value), coverage = record(raw.coverage);
  if (!text(raw.epoch) || !Number.isSafeInteger(raw.revision) || (raw.revision as number) < 0
    || typeof raw.serverNow !== 'number' || !Number.isFinite(raw.serverNow) || typeof raw.enabled !== 'boolean'
    || raw.delayMs !== QUESTION_DELEGATE_DELAY_MS || !coverageStates.has(text(coverage.state))
    || !Array.isArray(coverage.failedDirectories) || coverage.failedDirectories.some(item => typeof item !== 'string')
    || !Array.isArray(raw.requests)) invalid();
  const requests = raw.requests.map((entry): QuestionDelegateRequest => {
    const item = record(entry);
    if (typeof item.requestID !== 'string' || typeof item.sessionID !== 'string' || typeof item.directory !== 'string'
      || typeof item.questionCount !== 'number' || !requestStates.has(text(item.state))
      || !(item.deadlineAt === null || typeof item.deadlineAt === 'number' && Number.isFinite(item.deadlineAt))
      || !nullableEnum(item.pauseReason, pauseReasons) || !nullableEnum(item.submittedBy, submitters) || !nullableEnum(item.resolution, resolutions)) invalid();
    return {
      requestID: item.requestID, sessionID: item.sessionID, directory: item.directory, questionCount: item.questionCount,
      state: item.state as QuestionDelegateRequest['state'], deadlineAt: item.deadlineAt as number | null,
      pauseReason: item.pauseReason as QuestionDelegateRequest['pauseReason'], submittedBy: item.submittedBy as QuestionDelegateRequest['submittedBy'],
      resolution: item.resolution as QuestionDelegateRequest['resolution'],
    };
  });
  return { ...(raw as unknown as QuestionAutoDelegateSnapshot), coverage: coverage as QuestionAutoDelegateSnapshot['coverage'], requests };
}

/** A tip at or below the adopted revision of the same host lifetime brings nothing new. */
export function isStaleQuestionDelegateTip(data: QuestionDelegateData | undefined, tip: unknown) {
  const body = record(tip);
  return !!data && body.epoch === data.snapshot.epoch && typeof body.revision === 'number' && body.revision <= data.snapshot.revision;
}

export const isQuestionDelegateLocked = (request: QuestionDelegateRequest | undefined) => !!request && lockedStates.has(request.state);

/** Local wall-clock deadline: Host `serverNow` corrects the remaining time; before the Host lists the question, the card mount starts it. */
export function questionDelegateDeadline(data: QuestionDelegateData | undefined, request: QuestionDelegateRequest | undefined, startedAt: number) {
  if (data && request?.deadlineAt != null) return data.receivedAt + request.deadlineAt - data.snapshot.serverNow;
  return startedAt + (data?.snapshot.delayMs ?? QUESTION_DELEGATE_DELAY_MS);
}

/** Mirrors Web `QuestionAutoDelegateStatus`; `null` removes the whole strip with no blank footprint. */
export function questionDelegateView(input: {
  enabled: boolean; request: QuestionDelegateRequest | undefined; held: boolean; claimed: boolean; awaitingClaim: boolean; loadFailed: boolean; pauseFailed: boolean;
}): QuestionDelegateView | null {
  const { enabled, request, held, claimed, awaitingClaim, loadFailed, pauseFailed } = input;
  const countdown = enabled && !awaitingClaim && !held && (!request || request.state === 'counting');
  const silentPause = !claimed && (request?.state === 'paused' || held && (!request || request.state === 'counting'));
  if (silentPause && !loadFailed && !pauseFailed) return null;
  const status: I18nKey = awaitingClaim ? 'chat.questionDelegate.uncertain'
    : request?.state === 'submitting' ? 'chat.questionDelegate.submitting'
    : request?.state === 'uncertain' ? 'chat.questionDelegate.uncertain'
    : request?.state === 'settled' && request.submittedBy === 'auto' && request.resolution === 'replied' ? 'chat.questionDelegate.success'
    : request?.state === 'settled' ? 'chat.questionDelegate.settled'
    : !enabled || request?.state === 'disabled' ? 'chat.questionDelegate.disabled'
    : 'chat.questionDelegate.settled';
  return {
    countdown,
    status: countdown || silentPause ? null : status,
    alert: pauseFailed ? 'chat.questionDelegate.pauseFailed' : loadFailed ? 'chat.questionDelegate.loadFailed' : null,
    action: loadFailed || pauseFailed || awaitingClaim
      ? { label: claimed ? 'chat.questionDelegate.refreshStatus' : 'chat.questionDelegate.retry', retryPause: pauseFailed && !claimed }
      : null,
  };
}

/** Requests the Host answered automatically between two adopted snapshots of one host lifetime. */
export function autoRepliedRequests(previous: QuestionDelegateData | undefined, next: QuestionDelegateData): QuestionDelegateRequest[] {
  if (!previous || previous.snapshot.epoch !== next.snapshot.epoch || previous.snapshot.revision === next.snapshot.revision) return [];
  const before = new Map(previous.snapshot.requests.map(item => [item.requestID, item]));
  return next.snapshot.requests.filter(item => before.get(item.requestID)?.state !== 'settled'
    && item.state === 'settled' && item.submittedBy === 'auto' && item.resolution === 'replied');
}

/** Web treats `error`/`disabled` as a failed pause; `claimed` and `not_found` are answered by the following refresh. */
export function questionDelegatePauseResult(outcome: unknown): QuestionDelegatePauseResult {
  if (outcome === 'error' || outcome === 'disabled') return 'failed';
  if (outcome === 'claimed') return 'claimed';
  if (outcome === 'not_found') return 'not_found';
  return 'paused';
}

export function questionDelegatePauseFailure(error: unknown): QuestionDelegatePauseResult {
  if (record(error).status === 404) return 'not_found';
  return isQuestionSubmissionClaimed(error) ? 'claimed' : 'failed';
}
