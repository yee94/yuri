/**
 * Shared question auto-delegate snapshot contract types consumed by UI and NSH clients.
 */
export type QuestionAutoDelegateRequestState =
  | 'counting'
  | 'paused'
  | 'disabled'
  | 'submitting'
  | 'uncertain'
  | 'settled';

export type QuestionAutoDelegatePauseReason = 'interaction' | 'user' | 'goal' | null;

export type QuestionAutoDelegateSubmittedBy = 'manual' | 'auto' | null;

export type QuestionAutoDelegateResolution = 'replied' | 'rejected' | 'external' | null;

export type QuestionAutoDelegateCoverageState = 'ready' | 'reconciling' | 'partial';

export interface QuestionAutoDelegateRequestSnapshot {
  requestID: string;
  sessionID: string;
  directory: string;
  questionCount: number;
  state: QuestionAutoDelegateRequestState;
  deadlineAt: number | null;
  pauseReason: QuestionAutoDelegatePauseReason;
  submittedBy: QuestionAutoDelegateSubmittedBy;
  resolution: QuestionAutoDelegateResolution;
}

export interface QuestionAutoDelegateSnapshot {
  epoch: string;
  revision: number;
  serverNow: number;
  enabled: boolean;
  delayMs: 30000;
  coverage: {
    state: QuestionAutoDelegateCoverageState;
    failedDirectories: string[];
  };
  requests: QuestionAutoDelegateRequestSnapshot[];
}

export type QuestionAutoDelegateMutationOutcome =
  | 'ok'
  | 'paused'
  | 'delegated'
  | 'submitted'
  | 'claimed'
  | 'uncertain'
  | 'settled'
  | 'not_found'
  | 'disabled'
  | 'error';

export interface QuestionAutoDelegateMutationResult {
  outcome: QuestionAutoDelegateMutationOutcome;
  snapshot: QuestionAutoDelegateSnapshot;
}
