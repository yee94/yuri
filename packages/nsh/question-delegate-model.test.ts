import { describe, expect, it } from 'vitest';
import type { QuestionDelegateData } from '../ui/src/lib/questionAutoDelegateData';
import {
  autoRepliedRequests, isQuestionDelegateLocked, isStaleQuestionDelegateTip, questionDelegateDeadline, questionDelegatePauseFailure,
  questionDelegatePauseResult, questionDelegateSnapshotFrom, questionDelegateView, type QuestionDelegateRequest,
} from './question-delegate-model';
import { isQuestionSubmissionClaimed } from './question-model';

const request = (patch: Partial<QuestionDelegateRequest> = {}): QuestionDelegateRequest => ({
  requestID: 'frm_q', sessionID: 'ses_1', directory: '/repo', questionCount: 1, state: 'counting',
  deadlineAt: 31_000, pauseReason: null, submittedBy: null, resolution: null, ...patch,
});
const wire = (patch: Record<string, unknown> = {}) => ({
  epoch: 'qad-a', revision: 3, serverNow: 1_000, enabled: true, delayMs: 30_000,
  coverage: { state: 'ready', failedDirectories: [] }, requests: [request()], ...patch,
});
const data = (patch: Record<string, unknown> = {}, receivedAt = 50_000): QuestionDelegateData => ({
  snapshot: questionDelegateSnapshotFrom(wire(patch)), receivedAt, sequence: 1, retiredEpochs: [],
});
const base = { enabled: true, request: undefined, held: false, claimed: false, awaitingClaim: false, loadFailed: false, pauseFailed: false };

describe('question auto-delegate snapshot', () => {
  it('accepts the Host snapshot and rejects malformed bodies like Web', () => {
    expect(questionDelegateSnapshotFrom(wire()).requests[0]).toEqual(request());
    for (const patch of [{ epoch: '' }, { revision: -1 }, { delayMs: 10_000 }, { enabled: 'yes' }, { requests: [{ ...request(), state: 'waiting' }] },
      { requests: [{ ...request(), deadlineAt: '31000' }] }, { coverage: { state: 'ready' } }]) {
      expect(() => questionDelegateSnapshotFrom(wire(patch))).toThrow('Invalid question auto-delegate snapshot');
    }
  });

  it('skips tips the adopted snapshot already covers', () => {
    expect(isStaleQuestionDelegateTip(data(), { epoch: 'qad-a', revision: 3 })).toBe(true);
    expect(isStaleQuestionDelegateTip(data(), { epoch: 'qad-a', revision: 4 })).toBe(false);
    expect(isStaleQuestionDelegateTip(data(), { epoch: 'qad-b', revision: 1 })).toBe(false);
    expect(isStaleQuestionDelegateTip(undefined, { epoch: 'qad-a', revision: 1 })).toBe(false);
  });
});

describe('question auto-delegate countdown', () => {
  it('corrects the Host deadline by serverNow and falls back to card mount before discovery', () => {
    expect(questionDelegateDeadline(data(), request(), 7)).toBe(50_000 + 30_000);
    expect(questionDelegateDeadline(data(), undefined, 7)).toBe(30_007);
    expect(questionDelegateDeadline(undefined, undefined, 7)).toBe(30_007);
    expect(questionDelegateDeadline(data(), request({ state: 'paused', deadlineAt: null }), 7)).toBe(30_007);
  });

  it('shows the countdown while counting or undiscovered, and hides it when off', () => {
    expect(questionDelegateView(base)).toEqual({ countdown: true, status: null, alert: null, action: null });
    expect(questionDelegateView({ ...base, request: request() })?.countdown).toBe(true);
    expect(questionDelegateView({ ...base, enabled: false })).toMatchObject({ countdown: false, status: 'chat.questionDelegate.disabled' });
    expect(questionDelegateView({ ...base, enabled: false, request: request() })).toMatchObject({ countdown: false, status: 'chat.questionDelegate.disabled' });
  });

  it('removes the whole strip once interaction holds or the Host paused it', () => {
    expect(questionDelegateView({ ...base, held: true })).toBeNull();
    expect(questionDelegateView({ ...base, held: true, request: request() })).toBeNull();
    expect(questionDelegateView({ ...base, request: request({ state: 'paused', pauseReason: 'goal' }) })).toBeNull();
    expect(questionDelegateView({ ...base, held: true, pauseFailed: true })).toEqual({
      countdown: false, status: null, alert: 'chat.questionDelegate.pauseFailed', action: { label: 'chat.questionDelegate.retry', retryPause: true },
    });
  });

  it('reports Host submission states and the claimed lock', () => {
    expect(questionDelegateView({ ...base, request: request({ state: 'submitting' }) })?.status).toBe('chat.questionDelegate.submitting');
    expect(questionDelegateView({ ...base, request: request({ state: 'settled', submittedBy: 'auto', resolution: 'replied' }) })?.status).toBe('chat.questionDelegate.success');
    expect(questionDelegateView({ ...base, claimed: true, awaitingClaim: true })).toEqual({
      countdown: false, status: 'chat.questionDelegate.uncertain', alert: null, action: { label: 'chat.questionDelegate.refreshStatus', retryPause: false },
    });
    expect(questionDelegateView({ ...base, loadFailed: true })).toMatchObject({ countdown: true, alert: 'chat.questionDelegate.loadFailed', action: { retryPause: false } });
    expect(isQuestionDelegateLocked(request({ state: 'uncertain' }))).toBe(true);
    expect(isQuestionDelegateLocked(request({ state: 'paused' }))).toBe(false);
    expect(isQuestionDelegateLocked(undefined)).toBe(false);
  });
});

describe('question auto-delegate transitions', () => {
  it('reports automatic replies only between revisions of one Host lifetime', () => {
    const settled = request({ state: 'settled', submittedBy: 'auto', resolution: 'replied', deadlineAt: null });
    expect(autoRepliedRequests(data(), data({ revision: 4, requests: [settled] }))).toEqual([settled]);
    expect(autoRepliedRequests(data(), data({ revision: 4, requests: [{ ...settled, submittedBy: 'manual' }] }))).toEqual([]);
    expect(autoRepliedRequests(data({ requests: [settled] }), data({ revision: 4, requests: [settled] }))).toEqual([]);
    expect(autoRepliedRequests(data(), data({ epoch: 'qad-b', revision: 1, requests: [settled] }))).toEqual([]);
    expect(autoRepliedRequests(undefined, data({ requests: [settled] }))).toEqual([]);
  });

  it('classifies pause outcomes and treats disabled as non-failure', () => {
    expect(questionDelegatePauseResult('paused')).toBe('paused');
    expect(questionDelegatePauseResult('ok')).toBe('paused');
    expect(questionDelegatePauseResult('error')).toBe('failed');
    expect(questionDelegatePauseResult('disabled')).toBe('disabled');
    expect(questionDelegatePauseFailure({ status: 404 })).toBe('not_found');
    expect(questionDelegatePauseFailure({ status: 409, code: 'question_submission_claimed' })).toBe('claimed');
    expect(questionDelegatePauseFailure({ status: 409 })).toBe('failed');
    expect(questionDelegatePauseFailure(new Error('host_operation_stale'))).toBe('failed');
    expect(isQuestionSubmissionClaimed({ status: 409, code: 'question_submission_claimed' })).toBe(true);
    expect(isQuestionSubmissionClaimed({ status: 500, code: 'question_submission_claimed' })).toBe(false);
  });
});
