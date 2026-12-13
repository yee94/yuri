import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import type { QuestionDelegateData } from '../ui/src/lib/questionAutoDelegateData';
import type { QuestionAutoDelegateRequestSnapshot, QuestionAutoDelegateSnapshot } from '../web/shared/question-auto-delegate';
import { record, text } from './model';
import { isQuestionSubmissionClaimed } from './question-model';

export type QuestionDelegateRequest = QuestionAutoDelegateRequestSnapshot;
export type QuestionDelegatePauseResult = 'paused' | 'not_found' | 'claimed' | 'disabled' | 'failed';
export type QuestionDelegateView = { countdown: boolean; status: I18nKey | null; alert: I18nKey | null; action: { label: I18nKey; retryPause: boolean } | null };

export const QUESTION_DELEGATE_DELAY_MS = 30_000;
const sets = { state: new Set(['counting', 'paused', 'disabled', 'submitting', 'uncertain', 'settled']), locked: new Set(['submitting', 'uncertain', 'settled']), pauseReason: new Set(['interaction', 'user', 'goal']), submittedBy: new Set(['manual', 'auto']), resolution: new Set(['replied', 'rejected', 'external']), coverage: new Set(['ready', 'reconciling', 'partial']) };
const nullableEnum = (v: unknown, allowed: Set<string>) => v === null || (typeof v === 'string' && allowed.has(v));
function invalid(): never { throw new Error('Invalid question auto-delegate snapshot'); }

/** Same acceptance as Web `snapshotSchema`; a malformed body never replaces the retained snapshot. */
export function questionDelegateSnapshotFrom(value: unknown): QuestionAutoDelegateSnapshot {
  const raw = record(value), coverage = record(raw.coverage);
  if (!text(raw.epoch) || !Number.isSafeInteger(raw.revision) || (raw.revision as number) < 0 || typeof raw.serverNow !== 'number' || !Number.isFinite(raw.serverNow) || typeof raw.enabled !== 'boolean' || raw.delayMs !== QUESTION_DELEGATE_DELAY_MS || !sets.coverage.has(text(coverage.state)) || !Array.isArray(coverage.failedDirectories) || coverage.failedDirectories.some(item => typeof item !== 'string') || !Array.isArray(raw.requests)) invalid();
  const requests = raw.requests.map((entry): QuestionDelegateRequest => {
    const item = record(entry);
    if (typeof item.requestID !== 'string' || typeof item.sessionID !== 'string' || typeof item.directory !== 'string' || typeof item.questionCount !== 'number' || !sets.state.has(text(item.state)) || !(item.deadlineAt === null || (typeof item.deadlineAt === 'number' && Number.isFinite(item.deadlineAt))) || !nullableEnum(item.pauseReason, sets.pauseReason) || !nullableEnum(item.submittedBy, sets.submittedBy) || !nullableEnum(item.resolution, sets.resolution)) invalid();
    return { requestID: item.requestID, sessionID: item.sessionID, directory: item.directory, questionCount: item.questionCount, state: item.state as QuestionDelegateRequest['state'], deadlineAt: item.deadlineAt as number | null, pauseReason: item.pauseReason as QuestionDelegateRequest['pauseReason'], submittedBy: item.submittedBy as QuestionDelegateRequest['submittedBy'], resolution: item.resolution as QuestionDelegateRequest['resolution'] };
  });
  return { ...(raw as unknown as QuestionAutoDelegateSnapshot), coverage: coverage as QuestionAutoDelegateSnapshot['coverage'], requests };
}

/** A tip at or below the adopted revision of the same host lifetime brings nothing new. */
export const isStaleQuestionDelegateTip = (data: QuestionDelegateData | undefined, tip: unknown) => { const body = record(tip); return !!data && body.epoch === data.snapshot.epoch && typeof body.revision === 'number' && body.revision <= data.snapshot.revision; };
export const isQuestionDelegateLocked = (request: QuestionDelegateRequest | undefined) => !!request && sets.locked.has(request.state);
/** Local wall-clock deadline: Host `serverNow` corrects the remaining time; before the Host lists the question, the card mount starts it. */
export const questionDelegateDeadline = (data: QuestionDelegateData | undefined, request: QuestionDelegateRequest | undefined, startedAt: number) =>
  data && request?.deadlineAt != null ? data.receivedAt + request.deadlineAt - data.snapshot.serverNow : startedAt + (data?.snapshot.delayMs ?? QUESTION_DELEGATE_DELAY_MS);

/** Mirrors Web `QuestionAutoDelegateStatus`; `null` removes the whole strip with no blank footprint. */
export function questionDelegateView(input: { enabled: boolean; request: QuestionDelegateRequest | undefined; held: boolean; claimed: boolean; awaitingClaim: boolean; loadFailed: boolean; pauseFailed: boolean }): QuestionDelegateView | null {
  const { enabled, request, held, claimed, awaitingClaim, loadFailed, pauseFailed } = input;
  const countdown = enabled && !awaitingClaim && !held && (!request || request.state === 'counting');
  const silentPause = !claimed && (request?.state === 'paused' || (held && (!request || request.state === 'counting')));
  if (silentPause && !loadFailed && !pauseFailed) return null;
  const status: I18nKey = awaitingClaim || request?.state === 'uncertain' ? 'chat.questionDelegate.uncertain'
    : request?.state === 'submitting' ? 'chat.questionDelegate.submitting'
    : request?.state === 'settled' && request.submittedBy === 'auto' && request.resolution === 'replied' ? 'chat.questionDelegate.success'
    : request?.state === 'settled' ? 'chat.questionDelegate.settled'
    : !enabled || request?.state === 'disabled' ? 'chat.questionDelegate.disabled' : 'chat.questionDelegate.settled';
  return {
    countdown, status: countdown || silentPause ? null : status,
    alert: pauseFailed ? 'chat.questionDelegate.pauseFailed' : loadFailed ? 'chat.questionDelegate.loadFailed' : null,
    action: loadFailed || pauseFailed || awaitingClaim ? { label: claimed ? 'chat.questionDelegate.refreshStatus' : 'chat.questionDelegate.retry', retryPause: pauseFailed && !claimed } : null,
  };
}

/** Requests the Host answered automatically between two adopted snapshots of one host lifetime. */
export function autoRepliedRequests(previous: QuestionDelegateData | undefined, next: QuestionDelegateData): QuestionDelegateRequest[] {
  if (!previous || previous.snapshot.epoch !== next.snapshot.epoch || previous.snapshot.revision === next.snapshot.revision) return [];
  const before = new Map(previous.snapshot.requests.map(item => [item.requestID, item]));
  return next.snapshot.requests.filter(item => before.get(item.requestID)?.state !== 'settled' && item.state === 'settled' && item.submittedBy === 'auto' && item.resolution === 'replied');
}

/** `disabled` means no countdown is running; `claimed` and `not_found` are answered by the following refresh. */
export const questionDelegatePauseResult = (outcome: unknown): QuestionDelegatePauseResult =>
  outcome === 'error'
    ? 'failed'
    : outcome === 'disabled'
      ? 'disabled'
      : outcome === 'claimed'
        ? 'claimed'
        : outcome === 'not_found'
          ? 'not_found'
          : 'paused';
export const questionDelegatePauseFailure = (error: unknown): QuestionDelegatePauseResult => record(error).status === 404 ? 'not_found' : isQuestionSubmissionClaimed(error) ? 'claimed' : 'failed';
