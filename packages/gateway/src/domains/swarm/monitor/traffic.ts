import type { NetworkObservationEvent } from '../network/index.ts';
import {
  normalizeServiceTransport,
  normalizeTrafficTransport,
  sanitizeCallId,
  sanitizeDetail,
  sanitizeDeviceLabel,
  sanitizeOperation,
  sanitizeReason,
} from './sanitize.ts';
import type {
  SwarmServiceHealth,
  SwarmServiceTransport,
  SwarmTrafficEntry,
  SwarmTrafficResponse,
  SwarmTrafficStatus,
  SwarmTrafficTransport,
  TrafficRecordInput,
} from './types.ts';

export interface ObservedServiceHint {
  readonly transport: SwarmServiceTransport;
  readonly health: SwarmServiceHealth;
  readonly latencyMs?: number;
  readonly timestamp: number;
}

interface InternalTrafficRecord {
  readonly callId: string;
  operation: string;
  sourceDeviceId: string;
  targetDeviceId: string;
  transport: SwarmTrafficTransport;
  previousTransport?: SwarmTrafficTransport;
  status: SwarmTrafficStatus;
  reason?: string;
  bytesSent?: number;
  bytesReceived?: number;
  wireBytesSent?: number;
  wireBytesReceived?: number;
  retransmits?: number;
  firstByteMs?: number;
  durationMs?: number;
  transferMs?: number;
  startedAt: number;
  endedAt?: number;
  service?: string;
  queueDepth?: number;
  extraDetail?: Record<string, string | number | boolean>;
  isPendingDial?: boolean;
}

export interface TrafficTrackerOptions {
  readonly selfDeviceId: string;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

const DEFAULT_MAX_ENTRIES = 200;

function isInternalControlStream(streamId: string): boolean {
  return streamId === 'select' || streamId.startsWith('watch:') || streamId.startsWith('lease:');
}

function isDialStream(streamId: string): boolean {
  return streamId.startsWith('dial:');
}

function isNormalCloseReason(reason: string | undefined): boolean {
  if (!reason) return true;
  return reason === 'ok' || reason === 'closed';
}

function finiteNonNegative(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export class TrafficTracker {
  private readonly selfDeviceId: string;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly serviceHints = new Map<string, ObservedServiceHint>();
  private readonly observedServices = new Set<string>();
  private readonly records = new Map<string, InternalTrafficRecord>();
  private readonly pendingDials = new Map<string, string[]>();

  constructor(options: TrafficTrackerOptions) {
    this.selfDeviceId = options.selfDeviceId;
    this.maxEntries = Math.max(10, Math.min(2000, options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.now = options.now ?? Date.now;
  }

  ingestObservation(event: NetworkObservationEvent): void {
    if (event.service) {
      this.observedServices.add(event.service);
    }

    const isControl = isInternalControlStream(event.streamId);
    const isDial = isDialStream(event.streamId);
    const streamId = sanitizeCallId(event.streamId);
    const existingBefore = isControl ? undefined : this.records.get(streamId);
    const alreadyFailed = existingBefore?.status === 'failed';

    this.updateServiceHint(event, { isDial, alreadyFailed });

    if (isControl) {
      return;
    }

    const ts = typeof event.timestamp === 'number' && Number.isFinite(event.timestamp) ? event.timestamp : this.now();
    const service = event.service ? sanitizeOperation(event.service) : undefined;
    const peerId = event.peerAlias ? (sanitizeDeviceLabel(event.peerAlias) ?? '') : '';
    const dialKey = `${service ?? ''}|${peerId}`;

    if (isDial && event.kind === 'selected') {
      const rec: InternalTrafficRecord = {
        callId: streamId,
        operation: service ? `${service}.stream` : 'swarm.stream',
        sourceDeviceId: this.selfDeviceId,
        targetDeviceId: peerId,
        transport: normalizeTrafficTransport(event.pathKind),
        status: 'unknown',
        startedAt: ts,
        ...(service ? { service } : {}),
        isPendingDial: true,
      };
      this.records.set(streamId, rec);
      const queue = this.pendingDials.get(dialKey) ?? [];
      queue.push(streamId);
      this.pendingDials.set(dialKey, queue);
      this.evictIfNeeded();
      return;
    }

    let rec = this.records.get(streamId);
    if (!rec) {
      let inheritedStart = ts;
      let inheritedTransport = normalizeTrafficTransport(event.pathKind);

      // Fold a matching pending dial into the established real stream
      if (!isDialStream(event.streamId) && event.kind === 'ready') {
        const queue = this.pendingDials.get(dialKey);
        if (queue && queue.length > 0) {
          const dialId = queue.shift()!;
          if (queue.length === 0) this.pendingDials.delete(dialKey);
          const dialRec = this.records.get(dialId);
          if (dialRec) {
            inheritedStart = Math.min(ts, dialRec.startedAt);
            if (inheritedTransport === 'unknown') inheritedTransport = dialRec.transport;
            this.records.delete(dialId);
          }
        }
      }

      rec = {
        callId: streamId,
        operation: service ? `${service}.stream` : 'swarm.stream',
        sourceDeviceId: this.selfDeviceId,
        targetDeviceId: peerId,
        transport: inheritedTransport,
        status: 'unknown',
        startedAt: inheritedStart,
        ...(service ? { service } : {}),
      };
      this.records.set(streamId, rec);
    }

    if (rec.isPendingDial && (event.kind === 'closed' || event.kind === 'revoked')) {
      rec.isPendingDial = false;
      const queue = this.pendingDials.get(dialKey);
      if (queue) {
        const idx = queue.indexOf(streamId);
        if (idx >= 0) queue.splice(idx, 1);
        if (queue.length === 0) this.pendingDials.delete(dialKey);
      }
    }

    if (service && !rec.service) {
      rec.service = service;
      if (rec.operation === 'swarm.stream') rec.operation = `${service}.stream`;
    }
    if (peerId && !rec.targetDeviceId) {
      rec.targetDeviceId = peerId;
    }
    if (event.pathKind) {
      const nextTransport = normalizeTrafficTransport(event.pathKind);
      if (event.kind === 'route_changed') {
        rec.previousTransport = event.previousPathKind
          ? normalizeTrafficTransport(event.previousPathKind)
          : rec.transport;
      }
      if (nextTransport !== 'unknown') {
        rec.transport = nextTransport;
      }
    }

    const handshakeMs = finiteNonNegative(event.handshakeMs);
    if (handshakeMs !== undefined && rec.firstByteMs === undefined) {
      rec.firstByteMs = handshakeMs;
    }

    const bizSent = finiteNonNegative(event.businessBytesSent);
    const bizRecv = finiteNonNegative(event.businessBytesReceived);
    const wireSent = finiteNonNegative(event.wireBytesSent);
    const wireRecv = finiteNonNegative(event.wireBytesReceived);
    const retransmits = finiteNonNegative(event.retransmits);
    const queueDepth = finiteNonNegative(event.queueDepth);

    if (bizSent !== undefined) {
      rec.bytesSent = rec.bytesSent !== undefined ? Math.max(rec.bytesSent, bizSent) : bizSent;
    } else if (wireSent !== undefined && rec.bytesSent === undefined) {
      rec.bytesSent = wireSent;
    }

    if (bizRecv !== undefined) {
      rec.bytesReceived = rec.bytesReceived !== undefined ? Math.max(rec.bytesReceived, bizRecv) : bizRecv;
    } else if (wireRecv !== undefined && rec.bytesReceived === undefined) {
      rec.bytesReceived = wireRecv;
    }

    if (wireSent !== undefined) {
      rec.wireBytesSent = rec.wireBytesSent !== undefined ? Math.max(rec.wireBytesSent, wireSent) : wireSent;
    }
    if (wireRecv !== undefined) {
      rec.wireBytesReceived = rec.wireBytesReceived !== undefined ? Math.max(rec.wireBytesReceived, wireRecv) : wireRecv;
    }
    if (retransmits !== undefined) {
      rec.retransmits = rec.retransmits !== undefined ? Math.max(rec.retransmits, retransmits) : retransmits;
    }
    if (queueDepth !== undefined) rec.queueDepth = queueDepth;

    const cleanReason = sanitizeReason(event.reason);
    const isLifecycleEchoReason =
      (event.kind === 'ready' && cleanReason === 'ready') ||
      (event.kind === 'selected' && cleanReason === 'selected');
    if (cleanReason && !isNormalCloseReason(cleanReason) && !isLifecycleEchoReason && rec.status !== 'failed') {
      rec.reason = cleanReason;
    }

    // A later SDK close notification may have only a coarse timestamp.
    rec.transferMs ??= finiteNonNegative(event.transferMs);
    switch (event.kind) {
      case 'ready':
      case 'route_changed':
      case 'degraded':
        if (rec.status !== 'completed' && rec.status !== 'failed') {
          rec.status = 'active';
        }
        break;
      case 'revoked':
        rec.status = 'failed';
        rec.endedAt = rec.endedAt !== undefined ? Math.max(rec.endedAt, ts) : ts;
        rec.durationMs = Math.max(0, rec.endedAt - rec.startedAt);
        if (cleanReason && !isNormalCloseReason(cleanReason)) {
          rec.reason = cleanReason;
        } else if (!rec.reason) {
          rec.reason = 'revoked';
        }
        break;
      case 'closed':
        rec.endedAt = rec.endedAt !== undefined ? Math.max(rec.endedAt, ts) : ts;
        rec.durationMs = Math.max(0, rec.endedAt - rec.startedAt);
        if (!isDial && isNormalCloseReason(cleanReason)) {
          if (rec.status !== 'failed') {
            rec.status = 'completed';
          }
        } else {
          rec.status = 'failed';
          if (cleanReason) {
            rec.reason = cleanReason;
          } else if (!rec.reason) {
            rec.reason = isDial ? 'dial_closed' : 'closed';
          }
        }
        break;
      default:
        break;
    }

    this.evictIfNeeded();
  }

  recordTraffic(input: TrafficRecordInput): void {
    const callId = sanitizeCallId(input.callId);
    const operation = sanitizeOperation(input.operation);
    const startedAt = finiteNonNegative(input.startedAt) ?? this.now();
    const transport = normalizeTrafficTransport(input.transport);
    const reason = sanitizeReason(input.reason);
    const detail = sanitizeDetail(input.detail);

    const existing = this.records.get(callId);
    const next: InternalTrafficRecord = {
      callId,
      operation,
      sourceDeviceId: sanitizeDeviceLabel(input.sourceDevice) ?? existing?.sourceDeviceId ?? this.selfDeviceId,
      targetDeviceId: sanitizeDeviceLabel(input.targetDevice) ?? existing?.targetDeviceId ?? '',
      transport: transport !== 'unknown' ? transport : (existing?.transport ?? 'unknown'),
      previousTransport: existing?.previousTransport,
      status: input.status,
      reason: reason ?? existing?.reason,
      bytesSent: finiteNonNegative(input.bytesSent) ?? existing?.bytesSent,
      bytesReceived: finiteNonNegative(input.bytesReceived) ?? existing?.bytesReceived,
      wireBytesSent: finiteNonNegative(input.wireBytesSent) ?? existing?.wireBytesSent,
      wireBytesReceived: finiteNonNegative(input.wireBytesReceived) ?? existing?.wireBytesReceived,
      retransmits: finiteNonNegative(input.retransmits) ?? existing?.retransmits,
      firstByteMs: finiteNonNegative(input.firstByteMs) ?? existing?.firstByteMs,
      durationMs: finiteNonNegative(input.durationMs) ?? existing?.durationMs,
      startedAt: existing ? Math.min(existing.startedAt, startedAt) : startedAt,
      endedAt: input.status === 'completed' || input.status === 'failed' ? this.now() : existing?.endedAt,
      service: existing?.service,
      queueDepth: existing?.queueDepth,
      extraDetail: detail ? { ...(existing?.extraDetail ?? {}), ...detail } : existing?.extraDetail,
    };

    this.records.set(callId, next);
    this.evictIfNeeded();
  }

  getObservedServices(): ReadonlySet<string> {
    return this.observedServices;
  }

  getServiceHint(service: string, deviceId: string): ObservedServiceHint | undefined {
    return this.serviceHints.get(`${service}|${deviceId}`) ?? this.serviceHints.get(`${service}|*`);
  }

  snapshot(deviceNames: ReadonlyMap<string, string>, limit = 100): SwarmTrafficResponse {
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    let activeStreams = 0;
    let bytesSent = 0;
    let bytesReceived = 0;
    let retransmits = 0;

    const visible: InternalTrafficRecord[] = [];
    for (const rec of this.records.values()) {
      if (rec.isPendingDial) continue;
      if (rec.status === 'active') activeStreams += 1;
      if (rec.bytesSent !== undefined) bytesSent += rec.bytesSent;
      if (rec.bytesReceived !== undefined) bytesReceived += rec.bytesReceived;
      if (rec.retransmits !== undefined) retransmits += rec.retransmits;
      visible.push(rec);
    }

    visible.sort((a, b) => b.startedAt - a.startedAt || a.callId.localeCompare(b.callId));
    const sliced = visible.slice(0, boundedLimit);

    const entries: SwarmTrafficEntry[] = sliced.map((rec) => {
      const detailObj: Record<string, string | number | boolean> = {
        ...(rec.extraDetail ?? {}),
      };
      if (rec.service) detailObj.service = rec.service;
      if (rec.transferMs !== undefined) detailObj.transferMs = rec.transferMs;
      if (rec.previousTransport && rec.previousTransport !== 'unknown') {
        detailObj.previousTransport = rec.previousTransport;
      }
      if (rec.wireBytesSent !== undefined) detailObj.wireBytesSent = rec.wireBytesSent;
      if (rec.wireBytesReceived !== undefined) detailObj.wireBytesReceived = rec.wireBytesReceived;
      if (rec.queueDepth !== undefined) detailObj.queueDepth = rec.queueDepth;

      const sourceDevice = deviceNames.get(rec.sourceDeviceId) ?? rec.sourceDeviceId;
      const targetDevice = deviceNames.get(rec.targetDeviceId) ?? rec.targetDeviceId;

      return {
        callId: rec.callId,
        operation: rec.operation,
        sourceDevice,
        targetDevice,
        transport: rec.transport,
        status: rec.status,
        ...(rec.reason ? { reason: rec.reason } : {}),
        ...(rec.bytesSent !== undefined ? { bytesSent: rec.bytesSent } : {}),
        ...(rec.bytesReceived !== undefined ? { bytesReceived: rec.bytesReceived } : {}),
        ...(rec.retransmits !== undefined ? { retransmits: rec.retransmits } : {}),
        ...(rec.firstByteMs !== undefined ? { firstByteMs: rec.firstByteMs } : {}),
        ...(rec.durationMs !== undefined ? { durationMs: rec.durationMs } : {}),
        startedAt: rec.startedAt,
        ...(Object.keys(detailObj).length > 0 ? { detail: detailObj } : {}),
      };
    });

    return {
      summary: {
        activeStreams,
        bytesSent,
        bytesReceived,
        retransmits,
      },
      entries,
    };
  }

  private evictIfNeeded(): void {
    if (this.records.size <= this.maxEntries) return;
    for (const [id, rec] of this.records) {
      if (this.records.size <= this.maxEntries) break;
      if (rec.status === 'active') continue;
      this.records.delete(id);
    }
    while (this.records.size > this.maxEntries) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
  }

  private updateServiceHint(
    event: NetworkObservationEvent,
    context: { readonly isDial: boolean; readonly alreadyFailed: boolean },
  ): void {
    if (!event.service) return;
    const key = event.peerAlias ? `${event.service}|${event.peerAlias}` : `${event.service}|*`;
    const prev = this.serviceHints.get(key);
    const transport = event.pathKind
      ? normalizeServiceTransport(event.pathKind)
      : (prev?.transport ?? 'unknown');
    const latencyMs =
      typeof event.handshakeMs === 'number' && Number.isFinite(event.handshakeMs)
        ? Math.max(0, event.handshakeMs)
        : prev?.latencyMs;
    const reason = sanitizeReason(event.reason);

    let health: SwarmServiceHealth = prev?.health ?? 'unknown';
    switch (event.kind) {
      case 'ready':
        if (!context.alreadyFailed) {
          health = 'healthy';
        }
        break;
      case 'route_changed':
        if (!context.alreadyFailed) {
          health = prev?.health === 'unavailable' ? 'degraded' : 'healthy';
        }
        break;
      case 'degraded':
        health = 'degraded';
        break;
      case 'revoked':
      case 'stale':
        health = 'unavailable';
        break;
      case 'closed':
        if (!context.isDial && isNormalCloseReason(reason)) {
          if (!context.alreadyFailed) {
            health = 'healthy';
          }
        } else {
          health = 'degraded';
        }
        break;
      default:
        break;
    }

    this.serviceHints.set(key, {
      transport,
      health,
      ...(latencyMs !== undefined ? { latencyMs } : {}),
      timestamp: event.timestamp,
    });
  }
}
