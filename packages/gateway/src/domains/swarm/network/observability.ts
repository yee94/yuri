import type { RouteEvidence, TandemObserveEventKind } from './sdk-types.ts';

export type NetworkObservationKind = TandemObserveEventKind;

export interface NetworkObservationEvent extends RouteEvidence {
  readonly transferMs?: number;
  readonly streamId: string;
  readonly kind: NetworkObservationKind;
  readonly timestamp: number;
  readonly service?: string;
  readonly peerAlias?: string;
  readonly reason?: string;
  readonly handshakeMs?: number;
  readonly pathKind?: string;
  readonly previousPathKind?: string;
  readonly businessBytesSent?: number;
  readonly businessBytesReceived?: number;
  readonly wireBytesSent?: number;
  readonly wireBytesReceived?: number;
  readonly retransmits?: number;
  readonly queueDepth?: number;
}

export interface NetworkObservationInput extends Omit<NetworkObservationEvent, 'timestamp'> {
  readonly timestamp?: number;
}

function routeEvidence(input: RouteEvidence): RouteEvidence {
  const result: { -readonly [K in keyof RouteEvidence]: RouteEvidence[K] } = {};
  for (const key of ['attemptRef', 'routeRef'] as const) {
    const value = input[key];
    if (typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)) result[key] = value;
  }
  for (const key of ['goal', 'decision', 'confidence'] as const) {
    const value = input[key];
    if (typeof value === 'string' && /^[a-zA-Z_]{1,24}$/.test(value)) result[key] = value;
  }
  for (const key of ['sampleAgeMs', 'rttMs', 'goodputBps', 'queueMs', 'candidateCount', 'relayCount'] as const) {
    const value = input[key];
    if (value === undefined || !Number.isFinite(value) || value < 0) continue;
    if (key === 'relayCount' && (!Number.isInteger(value) || value > 2)) continue;
    if (key === 'candidateCount' && !Number.isSafeInteger(value)) continue;
    result[key] = value;
  }
  return result;
}

export interface ObservationBusOptions {
  readonly maxEvents?: number;
  readonly coalesceDegradedWindowMs?: number;
  readonly now?: () => number;
}

export interface ObservationBus {
  emit(event: NetworkObservationInput): void;
  subscribe(listener: (event: NetworkObservationEvent) => void): () => void;
  snapshot(limit?: number): readonly NetworkObservationEvent[];
  clear(): void;
  close(): void;
}

const URL_PATTERN = /\b(?:https?|wss?|yuri):\/\/[^\s"'<>]+/gi;
const BEARER_PATTERN = /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const SECRET_KV_PATTERN = /\b(?:token|ticket|api[_-]?key|secret|password|passwd|grant|credential|authorization|recovery[_-]?key)\s*[=:]\s*[^\s,;'"&]+/gi;
const UNIX_PATH_PATTERN = /(?:\/[A-Za-z0-9._-]+){2,}/g;
const WIN_PATH_PATTERN = /[A-Za-z]:\\(?:[^\s"'<>\\]+\\?)+/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;

export function sanitizeObservationReason(value: string | undefined, maxLength = 200): string | undefined {
  if (!value) return undefined;
  const redacted = value
    .replace(URL_PATTERN, '[redacted-url]')
    .replace(BEARER_PATTERN, '[redacted-auth]')
    .replace(JWT_PATTERN, '[redacted-token]')
    .replace(SECRET_KV_PATTERN, '[redacted-secret]')
    .replace(WIN_PATH_PATTERN, '[redacted-path]')
    .replace(UNIX_PATH_PATTERN, '[redacted-path]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (!redacted) return undefined;
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength)}…` : redacted;
}

export function sanitizePeerAlias(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const sanitized = sanitizeObservationReason(value, 64);
  if (!sanitized) return undefined;
  return sanitized.replace(/[^a-zA-Z0-9._:@ -]/g, '_');
}

function isCoalesceable(kind: NetworkObservationKind): boolean {
  return kind === 'degraded';
}

function isNonDroppable(kind: NetworkObservationKind): boolean {
  return kind === 'revoked' || kind === 'closed' || kind === 'route_changed';
}

export function createObservationBus(options: ObservationBusOptions = {}): ObservationBus {
  const maxEvents = Math.max(1, options.maxEvents ?? 512);
  const coalesceWindowMs = Math.max(0, options.coalesceDegradedWindowMs ?? 250);
  const now = options.now ?? (() => Date.now());

  const buffer: NetworkObservationEvent[] = [];
  const listeners = new Set<(event: NetworkObservationEvent) => void>();
  const lastDegradedByStream = new Map<string, number>();
  let closed = false;

  return {
    emit(input: NetworkObservationInput): void {
      if (closed) return;
      const timestamp = input.timestamp ?? now();

      if (isCoalesceable(input.kind) && !isNonDroppable(input.kind) && coalesceWindowMs > 0) {
        const last = lastDegradedByStream.get(input.streamId);
        if (last !== undefined && timestamp - last < coalesceWindowMs) {
          return;
        }
        lastDegradedByStream.set(input.streamId, timestamp);
        if (lastDegradedByStream.size > maxEvents) {
          const oldest = lastDegradedByStream.keys().next();
          if (!oldest.done) lastDegradedByStream.delete(oldest.value);
        }
      }

      if (input.kind === 'closed' || input.kind === 'revoked') {
        lastDegradedByStream.delete(input.streamId);
      }

      const event: NetworkObservationEvent = {
        streamId: input.streamId,
        kind: input.kind,
        timestamp,
        ...(input.kind === 'route_evaluated' ? routeEvidence(input) : undefined),
        ...(input.transferMs !== undefined ? { transferMs: input.transferMs } : {}),
        ...(input.service !== undefined ? { service: input.service } : {}),
        ...(input.peerAlias !== undefined ? { peerAlias: sanitizePeerAlias(input.peerAlias) } : {}),
        ...(input.reason !== undefined ? { reason: sanitizeObservationReason(input.reason) } : {}),
        ...(input.handshakeMs !== undefined ? { handshakeMs: Math.max(0, input.handshakeMs) } : {}),
        ...(input.pathKind !== undefined ? { pathKind: input.pathKind } : {}),
        ...(input.previousPathKind !== undefined ? { previousPathKind: input.previousPathKind } : {}),
        ...(input.businessBytesSent !== undefined ? { businessBytesSent: input.businessBytesSent } : {}),
        ...(input.businessBytesReceived !== undefined ? { businessBytesReceived: input.businessBytesReceived } : {}),
        ...(input.wireBytesSent !== undefined ? { wireBytesSent: input.wireBytesSent } : {}),
        ...(input.wireBytesReceived !== undefined ? { wireBytesReceived: input.wireBytesReceived } : {}),
        ...(input.retransmits !== undefined ? { retransmits: input.retransmits } : {}),
        ...(input.queueDepth !== undefined ? { queueDepth: input.queueDepth } : {}),
      };

      buffer.push(event);
      if (buffer.length > maxEvents) {
        buffer.splice(0, buffer.length - maxEvents);
      }

      for (const listener of [...listeners]) {
        if (closed) break;
        try {
          listener(event);
        } catch {
          // Never let a subscriber failure disrupt network operations or other observers
        }
      }
    },

    subscribe(listener: (event: NetworkObservationEvent) => void): () => void {
      if (closed) return () => {};
      listeners.add(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(listener);
      };
    },

    snapshot(limit?: number): readonly NetworkObservationEvent[] {
      if (limit === undefined || limit >= buffer.length) {
        return buffer.slice();
      }
      if (limit <= 0) return [];
      return buffer.slice(buffer.length - limit);
    },

    clear(): void {
      buffer.length = 0;
      lastDegradedByStream.clear();
    },

    close(): void {
      if (closed) return;
      closed = true;
      buffer.length = 0;
      listeners.clear();
      lastDegradedByStream.clear();
    },
  };
}
