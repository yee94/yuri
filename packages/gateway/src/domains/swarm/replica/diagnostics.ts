import { randomUUID } from 'node:crypto';
import type { ReplicaProgressInput } from '../monitor/types.ts';

/** Host-local only. sourceDeviceId and streamId are access-filtering and join keys for the monitor.
 * Never forward an event over the wire. Only the monitor's anonymized projection is exportable. */
export interface ReplicaDiagnostic extends ReplicaProgressInput {
  readonly type: 'replica';
  readonly runRef: string;
  readonly mode: 'planner' | 'legacy';
  readonly phase: 'planning' | 'fetch' | 'route' | 'received' | 'commit' | 'applied' | 'release' | 'wait' | 'complete' | 'failed' | 'cancelled';
  readonly at: number;
  readonly elapsedMs: number;
  readonly sourceRef?: string;
  /** Cumulative per partition for this plan. Never sum successive samples. */
  readonly missingRanges?: number;
  readonly inFlightBytes?: number;
  readonly stagedBytes?: number;
  readonly receivedBytes?: number;
  readonly duplicateBytes?: number;
  readonly reassignedBytes?: number;
  readonly uniqueAppliedOps?: number;
}

export type ReplicaDiagnosticListener = (event: ReplicaDiagnostic) => void | Promise<void>;
type Sample = Omit<ReplicaDiagnostic, 'type' | 'runRef' | 'at' | 'elapsedMs' | 'mode' | 'workRef' | 'scopeClass' | 'state'> &
  Partial<Pick<ReplicaDiagnostic, 'scopeClass' | 'workRef'>>;
export type ReportDiagnostic = (event: Sample) => void;
const states = {
  planning: 'started', fetch: 'receiving', route: 'receiving', received: 'verifying', commit: 'committing', applied: 'applied',
  release: 'waiting', wait: 'waiting', complete: 'completed', failed: 'failed', cancelled: 'cancelled',
} as const;

export class ReplicaDiagnostics {
  private readonly observers = new Set<(event: ReplicaDiagnostic) => void>();

  subscribe(listener: ReplicaDiagnosticListener): () => void {
    const queue: ReplicaDiagnostic[] = [];
    let running = false;
    const drain = async () => {
      while (queue.length && this.observers.has(enqueue)) {
        try { await listener(queue.shift()!); } catch { /* Monitoring cannot interrupt replication. */ }
      }
      running = false;
    };
    const enqueue = (event: ReplicaDiagnostic) => {
      if (queue.length === 200) {
        const discard = queue.findIndex(e => e.phase !== 'complete' && e.phase !== 'failed' && e.phase !== 'cancelled');
        queue.splice(Math.max(0, discard), 1);
      }
      queue.push(event);
      if (!running) {
        running = true;
        queueMicrotask(() => { void drain(); });
      }
    };
    this.observers.add(enqueue);
    return () => { queue.length = 0; this.observers.delete(enqueue); };
  }

  start(mode: ReplicaDiagnostic['mode'], now: () => number): ReportDiagnostic | undefined {
    if (!this.observers.size) return;
    const runRef = randomUUID();
    const start = now();
    return event => {
      const at = now();
      const sample = Object.freeze({
        ...event, type: 'replica' as const, runRef, mode, at, elapsedMs: at - start,
        workRef: `${runRef}/${event.workRef ?? 'run'}`, scopeClass: event.scopeClass ?? 'other', state: states[event.phase],
        attemptRef: event.attemptRef && `${runRef}/${event.attemptRef}`,
        gaps: event.missingRanges, appliedOps: event.uniqueAppliedOps,
      });
      for (const observer of this.observers) observer(sample);
    };
  }

  close(): void { this.observers.clear(); }
}
