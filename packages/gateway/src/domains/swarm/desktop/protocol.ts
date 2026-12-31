import {
  MAX_REMOTE_DESKTOP_FRAME_BYTES,
  MAX_REMOTE_DESKTOP_SIGNAL_BYTES,
  parseRemoteDesktopClientMessage,
  type RemoteDesktopCapability,
  type RemoteDesktopClientMessage,
} from '../../ops/remote-desktop.ts';
import type { Identity } from '../contracts.ts';

export const DESKTOP_SERVICE = 'desktop';
export const DESKTOP_FRAMING = 'yrd-v1';
export const DESKTOP_STREAM_CONTENT_TYPE = 'application/vnd.yuri.desktop-stream-v1';
export const DESKTOP_HOST_BASE_URL = 'http://swarm.local';
export const SWARM_DESKTOP_HOST_PREFIX = 'swarm:';

export const DESKTOP_PATHS = {
  capability: '/api/yuri/desktop/capability',
  sessions: '/api/yuri/desktop/sessions',
  sessionStream: (sessionId: string, resume = false) =>
    `/api/yuri/desktop/sessions/${encodeURIComponent(sessionId)}/stream${resume ? '?resume=1' : ''}`,
  sessionChannel: (sessionId: string, resume = false) =>
    `/api/yuri/desktop/sessions/${encodeURIComponent(sessionId)}/channel${resume ? '?resume=1' : ''}`,
  sessionInput: (sessionId: string) =>
    `/api/yuri/desktop/sessions/${encodeURIComponent(sessionId)}/input`,
  sessionDelete: (sessionId: string) =>
    `/api/yuri/desktop/sessions/${encodeURIComponent(sessionId)}`,
} as const;

export const DESKTOP_FRAME_KIND_JSON = 1;
export const DESKTOP_FRAME_KIND_BINARY = 2;
export const DESKTOP_FRAME_HEADER_BYTES = 5;

export const DEFAULT_REATTACH_GRACE_MS = 5_000;
export const MAX_PREATTACH_SIGNALS = 64;
export const MAX_INPUT_BATCH_SIZE = 64;

const FORBIDDEN_BODY_IDENTITY_KEYS = new Set([
  'principal',
  'caller',
  'deviceId',
  'instanceId',
  'accountId',
  'issuerId',
  'networkId',
  'clientId',
  'auth',
]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type DesktopFrameKind = 'json' | 'binary';

export interface DecodedDesktopFrame {
  readonly kind: DesktopFrameKind;
  readonly payload: Uint8Array;
}

export interface SwarmDesktopCapability extends RemoteDesktopCapability {
  readonly clipboardAllowed: boolean;
  readonly occupied: boolean;
  readonly framing: typeof DESKTOP_FRAMING;
}

export interface SwarmDesktopSessionCreated {
  readonly sessionId: string;
  readonly protocolVersion: number;
  readonly framing: typeof DESKTOP_FRAMING;
  readonly clipboardAllowed: boolean;
  readonly reattachGraceMs: number;
  readonly capability: RemoteDesktopCapability;
}

export interface SwarmDesktopInputEnvelope {
  readonly seq?: number;
  readonly message: RemoteDesktopClientMessage;
}

export interface SwarmDesktopInputResult {
  readonly ok: true;
  readonly applied: number;
  readonly duplicates: number;
  readonly dropped: number;
  readonly lastSeq: number;
  readonly pong?: { readonly type: 'pong'; readonly ts?: number };
}

export type ParsedDesktopRoute =
  | { readonly kind: 'capability' }
  | { readonly kind: 'create_session' }
  | { readonly kind: 'session_stream'; readonly sessionId: string; readonly resume: boolean }
  | { readonly kind: 'session_channel'; readonly sessionId: string; readonly resume: boolean }
  | { readonly kind: 'session_input'; readonly sessionId: string }
  | { readonly kind: 'delete_session'; readonly sessionId: string };

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export interface SwarmDesktopOfferView {
  readonly id: string;
  readonly hostId: string;
  readonly deviceId: string;
  readonly instanceId: string;
  readonly service: typeof DESKTOP_SERVICE;
  readonly name: string;
  readonly revision: string;
  readonly expiresAt: number;
  readonly supported: boolean;
  readonly enabled: boolean;
  readonly platform?: string;
  readonly protocolVersion?: number;
  readonly codecs?: readonly string[];
  readonly virtualDisplay?: boolean;
  readonly metadata: Record<string, unknown>;
}

export interface ParsedLocalTargetProxyRoute {
  readonly deviceId: string;
  readonly instanceId: string;
  readonly targetPath: string;
  readonly method: 'GET' | 'POST' | 'DELETE';
  readonly isStreaming: boolean;
}

export function swarmDesktopHostId(deviceId: string, instanceId: string): string {
  return `${SWARM_DESKTOP_HOST_PREFIX}${deviceId}:${instanceId}`;
}

export function parseSwarmDesktopHostId(
  hostId: string,
): { readonly deviceId: string; readonly instanceId: string } | null {
  if (typeof hostId !== 'string' || !hostId.startsWith(SWARM_DESKTOP_HOST_PREFIX)) return null;
  const rest = hostId.slice(SWARM_DESKTOP_HOST_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep >= rest.length - 1) return null;
  const deviceId = rest.slice(0, sep);
  const instanceId = rest.slice(sep + 1);
  if (!isValidId(deviceId) || !isValidId(instanceId) || deviceId.includes('/') || instanceId.includes('/')) {
    return null;
  }
  return { deviceId, instanceId };
}

export function parseLocalTargetProxyRoute(
  pathname: string,
  rawMethod: string,
  searchParams: URLSearchParams,
): ParsedLocalTargetProxyRoute | null {
  const match =
    /^\/api\/yuri\/swarm\/desktop\/targets\/([^/]+)\/([^/]+)\/(capability|sessions(?:\/([^/]+)(?:\/(stream|channel|input))?)?)$/.exec(
      pathname,
    );
  if (!match) return null;

  let deviceId: string;
  let instanceId: string;
  try {
    deviceId = decodeURIComponent(match[1]!);
    instanceId = decodeURIComponent(match[2]!);
  } catch {
    return null;
  }
  if (!isValidId(deviceId) || !isValidId(instanceId) || deviceId.includes('/') || instanceId.includes('/')) {
    return null;
  }

  const method = rawMethod.toUpperCase();
  const tail = match[3]!;
  if (tail === 'capability' && method === 'GET') {
    return { deviceId, instanceId, targetPath: DESKTOP_PATHS.capability, method: 'GET', isStreaming: false };
  }
  if (tail === 'sessions' && method === 'POST') {
    return { deviceId, instanceId, targetPath: DESKTOP_PATHS.sessions, method: 'POST', isStreaming: false };
  }

  const rawSessionId = match[4];
  if (!rawSessionId) return null;
  let sessionId: string;
  try {
    sessionId = decodeURIComponent(rawSessionId);
  } catch {
    return null;
  }
  if (!SESSION_ID_PATTERN.test(sessionId)) return null;

  const sub = match[5];
  const resume = searchParams.get('resume') === '1' || searchParams.get('resume') === 'true';

  if (!sub && method === 'DELETE') {
    return { deviceId, instanceId, targetPath: DESKTOP_PATHS.sessionDelete(sessionId), method: 'DELETE', isStreaming: false };
  }
  if (sub === 'stream' && method === 'GET') {
    return { deviceId, instanceId, targetPath: DESKTOP_PATHS.sessionStream(sessionId, resume), method: 'GET', isStreaming: true };
  }
  if (sub === 'channel' && method === 'POST') {
    return { deviceId, instanceId, targetPath: DESKTOP_PATHS.sessionChannel(sessionId, resume), method: 'POST', isStreaming: true };
  }
  if (sub === 'input' && method === 'POST') {
    return { deviceId, instanceId, targetPath: DESKTOP_PATHS.sessionInput(sessionId), method: 'POST', isStreaming: false };
  }
  return null;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isValidId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && value === value.trim();
}

export function isSameTenant(peer: Identity, self: Identity): boolean {
  return (
    isValidId(peer.issuerId) &&
    isValidId(peer.accountId) &&
    isValidId(peer.networkId) &&
    isValidId(peer.appId) &&
    isValidId(peer.deviceId) &&
    isValidId(peer.instanceId) &&
    peer.issuerId === self.issuerId &&
    peer.accountId === self.accountId &&
    peer.networkId === self.networkId &&
    peer.appId === self.appId
  );
}

export function isSamePrincipal(a: Identity, b: Identity): boolean {
  return (
    a.issuerId === b.issuerId &&
    a.accountId === b.accountId &&
    a.networkId === b.networkId &&
    a.appId === b.appId &&
    a.deviceId === b.deviceId &&
    a.instanceId === b.instanceId
  );
}

export function ownerKeyForPrincipal(principal: Identity): string {
  return `swarm:${principal.deviceId}:${principal.instanceId}`;
}

export function hasForbiddenIdentityKeys(body: Record<string, unknown>): boolean {
  for (const key of Object.keys(body)) {
    if (FORBIDDEN_BODY_IDENTITY_KEYS.has(key)) return true;
  }
  return false;
}

export function parseDesktopRoute(request: Request): ParsedDesktopRoute | null {
  const url = new URL(request.url, DESKTOP_HOST_BASE_URL);
  const method = request.method.toUpperCase();
  const pathname = url.pathname;

  if (pathname === DESKTOP_PATHS.capability && method === 'GET') {
    return { kind: 'capability' };
  }
  if (pathname === DESKTOP_PATHS.sessions && method === 'POST') {
    return { kind: 'create_session' };
  }
  const match = /^\/api\/yuri\/desktop\/sessions\/([^/]+)(?:\/(stream|channel|input))?$/.exec(pathname);
  if (!match) return null;

  let sessionId: string;
  try {
    sessionId = decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
  if (!SESSION_ID_PATTERN.test(sessionId)) return null;

  const sub = match[2];
  const resume = url.searchParams.get('resume') === '1' || url.searchParams.get('resume') === 'true';

  if (!sub && method === 'DELETE') {
    return { kind: 'delete_session', sessionId };
  }
  if (sub === 'stream' && method === 'GET') {
    return { kind: 'session_stream', sessionId, resume };
  }
  if (sub === 'channel' && method === 'POST') {
    return { kind: 'session_channel', sessionId, resume };
  }
  if (sub === 'input' && method === 'POST') {
    return { kind: 'session_input', sessionId };
  }
  return null;
}

export function encodeDesktopFrame(kind: DesktopFrameKind, payload: string | Uint8Array): Uint8Array {
  const bytes = typeof payload === 'string' ? textEncoder.encode(payload) : payload;
  const maxBytes = kind === 'json' ? MAX_REMOTE_DESKTOP_SIGNAL_BYTES : MAX_REMOTE_DESKTOP_FRAME_BYTES;
  if (kind === 'binary' && bytes.byteLength === 0) {
    throw new Error('Binary desktop frame payload must not be empty');
  }
  if (bytes.byteLength > maxBytes) {
    throw new Error(`Desktop ${kind} frame payload exceeds maximum size (${bytes.byteLength} > ${maxBytes})`);
  }
  const out = new Uint8Array(DESKTOP_FRAME_HEADER_BYTES + bytes.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = kind === 'json' ? DESKTOP_FRAME_KIND_JSON : DESKTOP_FRAME_KIND_BINARY;
  view.setUint32(1, bytes.byteLength, false);
  out.set(bytes, DESKTOP_FRAME_HEADER_BYTES);
  return out;
}

export function createDesktopFrameDecoder() {
  let stash: Uint8Array = new Uint8Array(0);

  return {
    push(chunk: Uint8Array): DecodedDesktopFrame[] {
      if (chunk.byteLength === 0) return [];
      if (stash.byteLength === 0) {
        stash = chunk;
      } else {
        const merged = new Uint8Array(stash.byteLength + chunk.byteLength);
        merged.set(stash, 0);
        merged.set(chunk, stash.byteLength);
        stash = merged;
      }

      const frames: DecodedDesktopFrame[] = [];
      let offset = 0;

      while (stash.byteLength - offset >= DESKTOP_FRAME_HEADER_BYTES) {
        const kindByte = stash[offset]!;
        if (kindByte !== DESKTOP_FRAME_KIND_JSON && kindByte !== DESKTOP_FRAME_KIND_BINARY) {
          throw new Error(`Unknown desktop frame kind: ${kindByte}`);
        }
        const view = new DataView(stash.buffer, stash.byteOffset + offset, DESKTOP_FRAME_HEADER_BYTES);
        const len = view.getUint32(1, false);
        const kind: DesktopFrameKind = kindByte === DESKTOP_FRAME_KIND_JSON ? 'json' : 'binary';
        const maxBytes = kind === 'json' ? MAX_REMOTE_DESKTOP_SIGNAL_BYTES : MAX_REMOTE_DESKTOP_FRAME_BYTES;
        if ((kind === 'binary' && len === 0) || len > maxBytes) {
          throw new Error(`Invalid desktop ${kind} frame length: ${len}`);
        }
        const total = DESKTOP_FRAME_HEADER_BYTES + len;
        if (stash.byteLength - offset < total) {
          break;
        }
        const payload = new Uint8Array(len);
        payload.set(stash.subarray(offset + DESKTOP_FRAME_HEADER_BYTES, offset + total));
        frames.push({ kind, payload });
        offset += total;
      }

      if (offset > 0) {
        if (offset === stash.byteLength) {
          stash = new Uint8Array(0);
        } else {
          const rest = new Uint8Array(stash.byteLength - offset);
          rest.set(stash.subarray(offset));
          stash = rest;
        }
      }

      return frames;
    },
    hasPartial(): boolean {
      return stash.byteLength > 0;
    },
  };
}

export function decodeJsonFramePayload(payload: Uint8Array): unknown {
  return JSON.parse(textDecoder.decode(payload));
}

export function parseInputEnvelope(raw: unknown): SwarmDesktopInputEnvelope | null {
  if (!isPlainObject(raw)) return null;
  if (hasForbiddenIdentityKeys(raw)) return null;

  let seq: number | undefined;
  if (raw.seq !== undefined) {
    if (typeof raw.seq !== 'number' || !Number.isSafeInteger(raw.seq) || raw.seq < 1) {
      return null;
    }
    seq = raw.seq;
  }

  const candidate = raw.message !== undefined ? raw.message : raw;
  if (!isPlainObject(candidate)) return null;
  if (hasForbiddenIdentityKeys(candidate)) return null;

  const serialized = JSON.stringify(candidate);
  const message = parseRemoteDesktopClientMessage(serialized);
  if (!message) return null;
  return seq !== undefined ? { seq, message } : { message };
}

export function parseInputBatch(raw: unknown): readonly SwarmDesktopInputEnvelope[] | null {
  if (!isPlainObject(raw)) return null;
  if (hasForbiddenIdentityKeys(raw)) return null;

  if (Array.isArray(raw.inputs)) {
    if (raw.inputs.length === 0 || raw.inputs.length > MAX_INPUT_BATCH_SIZE) return null;
    const out: SwarmDesktopInputEnvelope[] = [];
    for (const item of raw.inputs) {
      const parsed = parseInputEnvelope(item);
      if (!parsed) return null;
      out.push(parsed);
    }
    return out;
  }

  const single = parseInputEnvelope(raw);
  return single ? [single] : null;
}

export function noStoreJson(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { 'cache-control': 'private, no-store' },
  });
}

export async function readBoundedJsonBody(
  request: Request,
  maxBytes = MAX_REMOTE_DESKTOP_SIGNAL_BYTES,
): Promise<{ readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly status: number; readonly code: string }> {
  const raw = await request.text();
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
    return { ok: false, status: 413, code: 'payload_too_large' };
  }
  if (!raw.trim()) {
    return { ok: true, value: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, status: 400, code: 'invalid_json' };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, status: 400, code: 'invalid_request' };
  }
  return { ok: true, value: parsed };
}
