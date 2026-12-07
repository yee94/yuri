import type { QuestionAutoDelegateSnapshot } from '../../../web/server/lib/question-auto-delegate/core';

export interface QuestionDelegateData {
  snapshot: QuestionAutoDelegateSnapshot;
  receivedAt: number;
  sequence: number;
  retiredEpochs: string[];
}

// Revisions order one host lifetime; request sequence and retired epochs guard host restarts.
export function mergeQuestionDelegateData(previous: QuestionDelegateData | undefined, next: QuestionDelegateData): QuestionDelegateData {
  if (!previous) return next;
  if (previous.snapshot.epoch === next.snapshot.epoch) {
    if (next.snapshot.revision < previous.snapshot.revision ||
      (next.snapshot.revision === previous.snapshot.revision && next.sequence < previous.sequence)) return previous;
    return { ...next, sequence: Math.max(previous.sequence, next.sequence), retiredEpochs: previous.retiredEpochs };
  }
  if (next.sequence < previous.sequence || previous.retiredEpochs.includes(next.snapshot.epoch)) return previous;
  return { ...next, retiredEpochs: [...previous.retiredEpochs, previous.snapshot.epoch] };
}
