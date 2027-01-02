import type { FolioOp, FolioRange, FolioVector, ScopeCoverage } from './types.ts';

/** Structural boundary of Folio 007 planner/1. No SDK object crosses the network. */
export interface PlannerConfig {
  binding: string;
  policyEpoch: number;
  durableState: { scope: string; revision: number; vector: FolioVector }[];
  targets: { scope: string; formatEpoch: number; required: FolioVector }[];
  budget: {
    maxSources: number; maxInFlightBytes: number; maxStagedBytes: number;
    maxBatchBytes: number; maxBatchOps: number; leaseMs: number;
  };
}

export interface PlannerSource {
  ref: string;
  policyEpoch: number;
  expiresAt: number;
  coverage: ScopeCoverage[];
  cost?: { setupMs?: number; rttMs?: number; receiveBps?: number; queueMs?: number; sharedBudgetRef?: string };
}

export type FetchAction = {
  type: 'fetch'; lease: string; sourceRef: string; scope: string;
  ranges: FolioRange[]; byteLimit: number; expiresAt: number;
};

export type PlannerAction = FetchAction
  | { type: 'commit'; batchRef: string; scope: string; expectedRevision: number; dependencies: FolioVector; ops: FolioOp[] }
  | { type: 'release'; lease: string; reason: string }
  | { type: 'wait'; reason: string; nextWake?: number }
  | { type: 'complete'; durableCut: Record<string, FolioVector> };

export type PlannerEvent =
  | { type: 'received'; lease: string; ops: FolioOp[]; bytes: number }
  | { type: 'failed'; lease: string; reason: string }
  | { type: 'committed'; batchRef: string; durableRevision: number; applied: FolioVector }
  | { type: 'rebase'; scope: string; revision: number; vector: FolioVector };

export interface PlannerProgress {
  scope: string;
  missingRanges: number;
  inFlightBytes: number;
  stagedBytes: number;
  receivedBytes: number;
  duplicateBytes: number;
  reassignedBytes: number;
  uniqueAppliedOps: number;
}

export interface FolioPlanner {
  update(sources: PlannerSource[], now: number): void;
  next(now: number): PlannerAction[];
  report(event: PlannerEvent, now: number): void;
  progress(): PlannerProgress[];
  cancel(): void;
  close(): void;
}

export type OpenPlanner = (config: PlannerConfig) => FolioPlanner;
