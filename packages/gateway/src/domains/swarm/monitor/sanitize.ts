import { sanitizeObservationReason, sanitizePeerAlias } from '../network/index.ts';
import type {
  SwarmServiceHealth,
  SwarmServiceTransport,
  SwarmTrafficTransport,
  SwarmTrafficResponse,
} from './types.ts';

/** Never serialize the owner view wholesale. Only the anonymous projected steps and segments are portable. */
export function diagnosticExport(snapshot: SwarmTrafficResponse) {
  return {
    schema: 'yuri.swarm.diagnostics/1',
    summary: snapshot.summary,
    timeline: snapshot.timeline ?? [],
    entries: snapshot.entries.map(entry => ({
      transport: entry.transport, status: entry.status, durationMs: entry.durationMs,
      bytesSent: entry.bytesSent, bytesReceived: entry.bytesReceived, retransmits: entry.retransmits,
      firstByteMs: entry.firstByteMs, routes: entry.routes,
      wireBytesSent: finiteMeasurement(entry.detail?.wireBytesSent),
      wireBytesReceived: finiteMeasurement(entry.detail?.wireBytesReceived),
      // Endpoints cannot report unseen hops.
      ...(entry.transport === 'relay' ? { wireIncomplete: true } : {}),
    })),
  };
}

function finiteMeasurement(value: unknown) {
  return typeof value === 'number' && value >= 0 && Number.isFinite(value) ? value : undefined;
}

const SENSITIVE_DETAIL_KEY = /(token|secret|password|passwd|auth|credential|api[_-]?key|prompt|body|content|url|uri|path|cookie|header|grant|private[_-]?key)/i;

const VALID_HEALTH = new Set<SwarmServiceHealth>(['healthy', 'degraded', 'unavailable', 'unknown']);

export function normalizeServiceHealth(value: unknown): SwarmServiceHealth | undefined {
  return typeof value === 'string' && VALID_HEALTH.has(value as SwarmServiceHealth)
    ? (value as SwarmServiceHealth)
    : undefined;
}

export function normalizeServiceTransport(pathKind: string | undefined): SwarmServiceTransport {
  if (!pathKind) return 'unknown';
  const normalized = pathKind.trim().toLowerCase();
  if (normalized === 'local') return 'local';
  if (normalized === 'relay') return 'relay';
  if (
    normalized === 'direct' ||
    normalized === 'lan' ||
    normalized === 'ipv6' ||
    normalized === 'udp' ||
    normalized === 'direct_tcp' ||
    normalized === 'direct_ipv6' ||
    normalized === 'direct_udp'
  ) {
    return 'direct';
  }
  return 'unknown';
}

export function normalizeTrafficTransport(pathKind: string | undefined): SwarmTrafficTransport {
  if (!pathKind) return 'unknown';
  const normalized = pathKind.trim().toLowerCase();
  if (normalized === 'local') return 'local';
  if (normalized === 'relay') return 'relay';
  if (normalized === 'udp' || normalized === 'direct_udp') return 'udp';
  if (
    normalized === 'direct' ||
    normalized === 'lan' ||
    normalized === 'ipv6' ||
    normalized === 'direct_tcp' ||
    normalized === 'direct_ipv6'
  ) {
    return 'direct';
  }
  return 'unknown';
}

export function sanitizeReason(value: string | undefined): string | undefined {
  return sanitizeObservationReason(value, 160);
}

export function sanitizeDeviceLabel(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = sanitizeObservationReason(value, 64);
  return cleaned || undefined;
}

export function sanitizeCallId(value: string): string {
  return sanitizePeerAlias(value) ?? 'call';
}

export function sanitizeOperation(value: string): string {
  const cleaned = sanitizeObservationReason(value, 64);
  if (!cleaned) return 'unknown';
  return cleaned.replace(/[^a-zA-Z0-9._:-]/g, '_');
}

export function sanitizeDetail(
  raw: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!key || SENSITIVE_DETAIL_KEY.test(key)) continue;
    if (typeof val === 'boolean') {
      out[key] = val;
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      out[key] = val;
    } else if (typeof val === 'string') {
      const cleaned = sanitizeObservationReason(val, 120);
      if (cleaned) out[key] = cleaned;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
