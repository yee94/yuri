import type { NetworkObservationEvent } from '../network/index.ts';
import type { ReplicaProgressInput, SyncTimelineEntry, TrafficRouteSegment } from './types.ts';

// Only enumerated labels and measurements may cross the diagnostic boundary.
const progressMetrics = ['gaps', 'inFlightBytes', 'stagedBytes', 'receivedBytes', 'duplicateBytes', 'appliedOps',
  'pendingAcks', 'missingSources', 'lastDurableMs', 'verifyMs', 'commitMs', 'reassigned', 'reassignedBytes'] as const;
const routeMetrics = ['relayCount', 'candidateCount', 'sampleAgeMs', 'rttMs', 'goodputBps', 'queueMs', 'handshakeMs'] as const;
const states = new Set(['started', 'local_ready', 'mirror_ready', 'receiving', 'waiting', 'verifying', 'committing', 'applied', 'completed', 'failed', 'cancelled']);
const scopes = new Set(['catalog', 'body', 'config', 'knowledge', 'other']);
const waits = new Set(['source_lost', 'no_source', 'dependency', 'verification', 'storage', 'permission', 'paused', 'upstream_ack', 'network', 'unknown']);
const routeLabels = {
  goal: new Set(['directFirst', 'bulk', 'interactive', 'background', 'media', 'control', 'realtime', 'default', 'latency', 'throughput']),
  decision: new Set(['predicted', 'validated', 'adopted', 'selected', 'retained', 'rejected', 'switched', 'fallback', 'keep', 'switch', 'reject', 'failed']),
  confidence: new Set(['high', 'medium', 'low', 'unknown', 'stale', 'unverified', 'verified', 'fresh', 'expired']),
  reason: new Set(['switched', 'insufficient_samples', 'failed', 'policy_denied', 'no_exit', 'over_quota', 'hold_down',
    'healthy', 'direct_healthy', 'faster', 'better_path', 'lower_cost', 'lower_rtt', 'higher_goodput', 'cooldown', 'hysteresis',
    'stale', 'unverified', 'expired', 'policy', 'budget', 'timeout', 'unavailable', 'degraded', 'network_changed', 'source_lost',
    'denied', 'revoked', 'delivery_unknown', 'transportFailedBeforeDispatch']),
};

function measurements<K extends string>(input: Partial<Record<K, number>>, keys: readonly K[]) {
  const out: Partial<Record<K, number>> = {};
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'number' && value >= 0 && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

export interface Segment extends Omit<TrafficRouteSegment, 'attempt' | 'route'> {
  readonly attemptRef?: string;
  readonly routeRef?: string;
  readonly sentBefore: number;
  readonly receivedBefore: number;
}

export function routeEvidence(event: NetworkObservationEvent) {
  const labels: Partial<Record<keyof typeof routeLabels, string>> = {};
  for (const key of ['goal', 'decision', 'confidence', 'reason'] as const) {
    const value = event[key];
    if (value && routeLabels[key].has(value)) labels[key] = value;
  }
  return { ...labels, ...measurements(event, routeMetrics),
    ...(event.attemptRef ? { attemptRef: event.attemptRef } : {}),
    ...(event.routeRef ? { routeRef: event.routeRef } : {}) };
}

/** Assign aliases only after access filtering. Nothing here survives the snapshot. */
function aliases() {
  const ids = new Map<string, number>();
  return (ref: string) => {
    if (!ids.has(ref)) ids.set(ref, ids.size + 1);
    return ids.get(ref)!;
  };
}

type Step = ReplicaProgressInput & { sourceChanged?: boolean; idleCycles: number };
const terminal = new Set(['completed', 'failed', 'cancelled']);

function idleCycles(prev: Step | undefined, input: ReplicaProgressInput) {
  if (input.paused || input.waitReason === 'paused' || !input.sourceAvailable || !input.gaps ||
      input.cycle === undefined || input.receivedBytes === undefined || input.appliedOps === undefined) return 0;
  if (input.receivedBytes !== (prev?.receivedBytes ?? 0) || input.appliedOps !== (prev?.appliedOps ?? 0)) return 0;
  if (prev?.cycle === input.cycle) return prev.idleCycles;
  return prev?.cycle === input.cycle - 1 ? prev.idleCycles + 1 : 1;
}

export class SyncDiagnostics {
  private readonly steps = new Set<Step>();
  private readonly latest = new Map<string, Step>();
  private readonly finished = new Set<string>();
  constructor(private readonly limit: number) {}

  clear() {
    this.steps.clear();
    this.latest.clear();
    this.finished.clear();
  }

  record(input: ReplicaProgressInput) {
    if (!input.runRef || !input.workRef || !states.has(input.state) || !Number.isFinite(input.elapsedMs) || input.elapsedMs < 0) return;
    if (this.finished.has(input.runRef)) return;
    const previous = this.latest.get(input.workRef);
    const prev = previous?.runRef === input.runRef ? previous : undefined;
    if (prev && prev.elapsedMs > input.elapsedMs) return;
    if (terminal.has(input.state)) {
      this.finished.add(input.runRef);
      if (this.finished.size > this.limit) this.finished.delete(this.finished.values().next().value!);
    }
    const changed = !!(prev?.sourceDeviceId && input.sourceDeviceId && prev.sourceDeviceId !== input.sourceDeviceId);
    const sameSample = prev && !changed && prev.attemptRef === input.attemptRef && prev.state === input.state &&
      prev.waitReason === input.waitReason && Math.floor(prev.elapsedMs / 1000) === Math.floor(input.elapsedMs / 1000);
    if (sameSample) this.steps.delete(prev);
    const step = { ...input, sourceChanged: changed || !!(sameSample && prev.sourceChanged), idleCycles: idleCycles(prev, input) };
    this.steps.add(step);
    this.latest.set(input.workRef, step);
    if (this.steps.size > this.limit) {
      const oldest = this.steps.values().next().value!;
      this.steps.delete(oldest);
      if (this.latest.get(oldest.workRef) === oldest) this.latest.delete(oldest.workRef);
    }
  }

  snapshot(allowed: (device: string, service: string) => boolean) {
    const run = aliases(), work = aliases(), attempt = aliases(), source = aliases(), route = aliases(), transfer = aliases(), call = aliases();
    const timeline: SyncTimelineEntry[] = [];
    const stream = aliases();
    const streams = new Map<string, string | null>();
    for (const step of this.steps) {
      if (!allowed(step.sourceDeviceId ?? '', 'folio')) continue;
      if (step.streamId && step.attemptRef) {
        const known = streams.get(step.streamId);
        streams.set(step.streamId, known === undefined || known === step.attemptRef ? step.attemptRef : null);
      }
      timeline.push({ run: run(step.runRef), work: work(step.workRef), state: step.state, elapsedMs: step.elapsedMs,
        scopeClass: scopes.has(step.scopeClass) ? step.scopeClass : 'other',
        ...(step.attemptRef ? { attempt: attempt(step.attemptRef) } : {}),
        ...(step.streamId ? { stream: stream(step.streamId) } : {}),
        ...(step.sourceDeviceId ? { source: source(step.sourceDeviceId) } : {}),
        ...(step.sourceChanged ? { sourceChanged: true } : {}),
        ...(step.idleCycles >= 3 ? { stalled: true } : {}),
        ...(step.transferRef ? { transfer: transfer(step.transferRef) } : {}),
        ...(step.callId ? { call: call(step.callId) } : {}),
        ...(step.waitReason && waits.has(step.waitReason) ? { waitReason: step.waitReason } : {}),
        ...measurements(step, progressMetrics) });
    }
    return { timeline, routes(streamId: string, segments: readonly Segment[]): TrafficRouteSegment[] {
      return segments.map(({ attemptRef, routeRef, sentBefore: _sent, receivedBefore: _received, ...sample }) => {
        // SDK attempt IDs and replica leases have separate namespaces. A multiplexed
        // stream has no single lease to which we can attribute the entire segment.
        const ref = streams.has(streamId) ? streams.get(streamId) : attemptRef;
        return { ...sample, stream: stream(streamId), ...(ref ? { attempt: attempt(ref) } : {}), ...(routeRef ? { route: route(routeRef) } : {}) };
      });
    } };
  }
}
