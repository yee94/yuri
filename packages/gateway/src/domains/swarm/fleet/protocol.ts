import crypto from 'node:crypto';
import os from 'node:os';
import { GatewayHttpError } from '../../../core/errors.ts';
import { isRecord } from '../../../core/values.ts';
import {
  AGENT_HOST_ACCESS_VALUES,
  ANNOTATION_LIMITS,
  defaultHostAnnotations,
  sanitizeFleetCapabilities,
  sanitizeMachineProfile,
  type AgentHostAccess,
  type FleetHostNode,
  type FleetSnapshot,
  type HostAnnotations,
  type HostFleetCapabilities,
} from '../../remote-hosts/fleet-types.ts';
import type { Identity, Offer } from '../contracts.ts';
import type { FleetLocalSelfProfile, FleetOperation, RemoteHostProfilePayload } from './types.ts';

export const FLEET_SERVICE = 'fleet';
export const SWARM_HOST_PREFIX = 'swarm:';
export const FLEET_HOST_BASE_URL = 'http://fleet.swarm';
export const MAX_FLEET_BODY_BYTES = 64 * 1024;
export const DEFAULT_PROFILE_TIMEOUT_MS = 5_000;
export const DEFAULT_POLL_INTERVAL_MS = 2_500;
export const NO_STORE_HEADERS = { 'cache-control': 'private, no-store' } as const;

export const LOCAL_FLEET_CAPABILITIES: HostFleetCapabilities = {
  hostExec: true,
  hostFiles: true,
  sessionWait: true,
};

export const FLEET_OPERATION_ACCESS = new Map<FleetOperation, AgentHostAccess>([
  ['profile', 'read-only'],
  ['delegate', 'delegate'],
  ['status', 'delegate'],
  ['cancel', 'delegate'],
  ['read', 'read-only'],
  ['write', 'full'],
  ['edit', 'full'],
  ['grep', 'read-only'],
  ['exec', 'full'],
]);

const FORBIDDEN_CALLER_KEYS = new Set([
  'parentKind',
  'parentId',
  'parentDirectory',
  'caller',
  'principal',
  'deviceId',
]);

const ALIAS_RE = /^[a-zA-Z0-9._-]+$/;
const ABSOLUTE_PATH_RE = /^(\/|[a-zA-Z]:[\\/]|\\\\)/;

export function hasControlChar(value: string, allowNewlineAndTab = false): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (allowNewlineAndTab && (code === 9 || code === 10)) continue;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function stripControlChars(value: string, allowNewlineAndTab = false): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    const blocked = (code <= 0x1f || code === 0x7f) && !(allowNewlineAndTab && (code === 9 || code === 10));
    out += blocked ? ' ' : value[i]!;
  }
  return out;
}

export function swarmHostId(deviceId: string): string {
  return `${SWARM_HOST_PREFIX}${deviceId}`;
}

export function swarmPeerParentId(principal: Identity): string {
  return `swarm:${principal.deviceId}`;
}

export function hostScopedLaunchKey(peerDeviceId: string, rawLaunchKey: string): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(['swarm-host-lk', peerDeviceId, rawLaunchKey]))
    .digest('hex');
}

export function permitsAccess(actual: AgentHostAccess, required: AgentHostAccess): boolean {
  return AGENT_HOST_ACCESS_VALUES.indexOf(actual) >= AGENT_HOST_ACCESS_VALUES.indexOf(required);
}

export function assertHostAccess(
  actual: AgentHostAccess,
  required: AgentHostAccess,
  hostLabel: string,
  operation: string,
): void {
  if (permitsAccess(actual, required)) return;
  const suggestedOperation = required === 'full' && actual === 'delegate' ? 'delegate' : undefined;
  throw new GatewayHttpError({
    status: 403,
    code: 'host_access_denied',
    message: suggestedOperation
      ? `Host "${hostLabel}" allows delegation but not direct execution. Use remote delegation for this task.`
      : `Host "${hostLabel}" does not allow "${operation}" (access: ${actual}).`,
    ...(suggestedOperation ? { details: { access: actual, requested: operation, suggestedOperation } } : {}),
  });
}

export function isValidId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && value === value.trim();
}

export function isSameTenant(peer: Identity, self: Identity): boolean {
  return (
    peer.issuerId === self.issuerId &&
    peer.accountId === self.accountId &&
    peer.networkId === self.networkId &&
    peer.appId === self.appId &&
    isValidId(peer.deviceId) &&
    isValidId(peer.instanceId)
  );
}

export function parseFleetOperation(url: string): FleetOperation | null {
  try {
    const pathname = new URL(url).pathname;
    const match = /^\/api\/yuri\/host\/([a-z]+)$/.exec(pathname);
    if (!match) return null;
    const op = match[1] as FleetOperation;
    return FLEET_OPERATION_ACCESS.has(op) ? op : null;
  } catch {
    return null;
  }
}

export function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE_HEADERS });
}

export function errorResponse(error: unknown, fallbackCode = 'fleet_operation_failed'): Response {
  if (error instanceof GatewayHttpError) {
    return jsonResponse(
      {
        code: error.code ?? fallbackCode,
        error: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
      error.status,
    );
  }
  if (error && typeof error === 'object') {
    const candidate = error as { status?: unknown; code?: unknown; message?: unknown; details?: unknown; name?: unknown };
    if (candidate.name === 'AbortError') {
      return jsonResponse({ code: 'delegation_aborted', error: 'Request aborted' }, 499);
    }
    const status =
      typeof candidate.status === 'number' && candidate.status >= 400 && candidate.status < 600
        ? candidate.status
        : 500;
    const code = typeof candidate.code === 'string' && candidate.code ? candidate.code : fallbackCode;
    const message = typeof candidate.message === 'string' && candidate.message.trim() ? candidate.message : 'Fleet operation failed';
    return jsonResponse(
      {
        code,
        error: message,
        ...(candidate.details !== undefined ? { details: candidate.details } : {}),
      },
      status,
    );
  }
  return jsonResponse({ code: fallbackCode, error: 'Fleet operation failed' }, 500);
}

export async function readBoundedJsonObject(request: Request, maxBytes = MAX_FLEET_BODY_BYTES): Promise<Record<string, unknown>> {
  let bytes: Uint8Array;
  try {
    const reader = request.body?.getReader();
    if (!reader) {
      return {};
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new GatewayHttpError({ status: 413, code: 'payload_too_large', message: 'Request payload too large' });
      }
      chunks.push(next.value);
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } catch (error) {
    if (error instanceof GatewayHttpError) throw error;
    throw new GatewayHttpError({ status: 400, code: 'validation_error', message: 'Failed to read request body' });
  }

  const text = Buffer.from(bytes).toString('utf8').trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new GatewayHttpError({ status: 400, code: 'validation_error', message: 'Request body must be valid JSON' });
  }
  if (!isRecord(parsed)) {
    throw new GatewayHttpError({ status: 400, code: 'validation_error', message: 'Request body must be a JSON object' });
  }
  return parsed;
}

/**
 * Enforces two core security boundaries on inbound host payloads:
 * 1. Rejects any caller-forging fields (parentKind, parentId, caller, principal, deviceId).
 * 2. Rejects any cross-host hop attempt (host field targeting anything other than 'self').
 */
export function assertSafeInboundBody(body: Record<string, unknown>): void {
  for (const key of FORBIDDEN_CALLER_KEYS) {
    if (body[key] !== undefined) {
      throw new GatewayHttpError({
        status: 400,
        code: 'validation_error',
        message: `Field "${key}" is not permitted; caller identity is derived from the authenticated transport.`,
      });
    }
  }
  if (body.host !== undefined) {
    const target = typeof body.host === 'string' ? body.host.trim().toLowerCase() : '';
    if (target !== 'self') {
      throw new GatewayHttpError({
        status: 403,
        code: 'delegation_recursion_denied',
        message: 'Cross-host forwarding from a swarm fleet endpoint is not permitted; this host operates only on itself.',
      });
    }
  }
}

const cleanShortText = (value: unknown, max: number): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const cleaned = stripControlChars(value).trim();
  return cleaned ? cleaned.slice(0, max) : undefined;
};

export function sanitizeRemoteAnnotations(value: unknown, fallbackAccess: AgentHostAccess = 'read-only'): HostAnnotations {
  if (!isRecord(value)) {
    return { ...defaultHostAnnotations('remote'), agentAccess: fallbackAccess };
  }
  const rawAccess = value.agentAccess;
  const agentAccess: AgentHostAccess =
    typeof rawAccess === 'string' && AGENT_HOST_ACCESS_VALUES.includes(rawAccess as AgentHostAccess)
      ? (rawAccess as AgentHostAccess)
      : fallbackAccess;

  let alias: string | undefined;
  if (typeof value.alias === 'string') {
    const trimmed = value.alias.trim();
    if (trimmed && trimmed.length <= ANNOTATION_LIMITS.aliasMax && ALIAS_RE.test(trimmed)) {
      alias = trimmed;
    }
  }

  const tags: string[] = [];
  if (Array.isArray(value.tags)) {
    const seen = new Set<string>();
    for (const entry of value.tags.slice(0, ANNOTATION_LIMITS.tagsMax)) {
      const tag = cleanShortText(entry, ANNOTATION_LIMITS.tagMax);
      if (!tag || seen.has(tag.toLowerCase())) continue;
      seen.add(tag.toLowerCase());
      tags.push(tag);
    }
  }

  const description =
    typeof value.description === 'string'
      ? stripControlChars(value.description.replace(/\r\n?/g, '\n'), true).trim().slice(0, ANNOTATION_LIMITS.descriptionMax)
      : '';

  let defaultWorkdir: string | undefined;
  if (typeof value.defaultWorkdir === 'string') {
    const workdir = value.defaultWorkdir.trim();
    if (workdir && workdir.length <= ANNOTATION_LIMITS.workdirMax && !hasControlChar(workdir) && ABSOLUTE_PATH_RE.test(workdir)) {
      defaultWorkdir = workdir;
    }
  }

  let defaultModel: string | undefined;
  if (typeof value.defaultModel === 'string') {
    const model = value.defaultModel.trim();
    const slash = model.indexOf('/');
    if (model && slash >= 1 && slash <= 256 && slash < model.length - 1 && model.length - slash - 1 <= 256 && !/[\s\p{Cc}]/u.test(model)) {
      defaultModel = model;
    }
  }

  const updatedAt = typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : 0;

  return {
    ...(alias ? { alias } : {}),
    tags,
    description,
    agentAccess,
    ...(defaultWorkdir ? { defaultWorkdir } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    updatedAt,
  };
}

export function sanitizeRemoteProjects(
  value: unknown,
): ReadonlyArray<{ readonly id: string; readonly path: string; readonly label?: string }> {
  if (!Array.isArray(value)) return [];
  const projects: Array<{ readonly id: string; readonly path: string; readonly label?: string }> = [];
  for (const entry of value.slice(0, 64)) {
    if (!isRecord(entry)) continue;
    const id = cleanShortText(entry.id, 128);
    const projectPath = cleanShortText(entry.path, ANNOTATION_LIMITS.workdirMax);
    if (!id || !projectPath) continue;
    const label = cleanShortText(entry.label, 128);
    projects.push({ id, path: projectPath, ...(label ? { label } : {}) });
  }
  return projects;
}

/**
 * Validates and sanitizes an untrusted peer profile response against the Tandem-authenticated offer.
 * Rejects any response that attempts to spoof a different deviceId or instanceId.
 */
export function sanitizeRemoteProfile(raw: unknown, offer: Offer): RemoteHostProfilePayload | null {
  if (!isRecord(raw)) return null;
  if (raw.deviceId !== undefined && raw.deviceId !== offer.deviceId) return null;
  if (raw.instanceId !== undefined && raw.instanceId !== offer.instanceId) return null;

  const name =
    cleanShortText(raw.name, 128) ??
    cleanShortText(offer.metadata.name, 128) ??
    offer.deviceId;
  const version = cleanShortText(raw.version, 64);
  const machine = sanitizeMachineProfile(raw.machine);
  const fleetCapabilities = sanitizeFleetCapabilities(raw.fleetCapabilities) ?? sanitizeFleetCapabilities(offer.metadata.capabilities);
  const annotations = sanitizeRemoteAnnotations(raw.annotations, 'read-only');
  const projects = sanitizeRemoteProjects(raw.projects);
  const models = Array.isArray(raw.models)
    ? raw.models.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0 && entry.length <= 512)
    : undefined;
  const defaultModel = cleanShortText(raw.defaultModel, 512) ?? annotations.defaultModel;

  return {
    deviceId: offer.deviceId,
    instanceId: offer.instanceId,
    name,
    ...(version ? { version } : {}),
    ...(machine ? { machine } : {}),
    ...(fleetCapabilities ? { fleetCapabilities } : {}),
    annotations,
    projects,
    ...(models ? { models } : {}),
    ...(defaultModel ? { defaultModel } : {}),
  };
}

/** Boundary adapter: maps a Tandem Swarm peer profile to the external FleetHostNode DTO. */
export function profileToFleetNode(profile: RemoteHostProfilePayload): FleetHostNode {
  return {
    id: swarmHostId(profile.deviceId),
    role: 'remote',
    name: profile.name,
    source: 'direct',
    state: 'connected',
    available: true,
    instanceId: profile.instanceId,
    ...(profile.version ? { version: profile.version } : {}),
    ...(profile.machine ? { machine: profile.machine } : {}),
    ...(profile.fleetCapabilities ? { fleetCapabilities: profile.fleetCapabilities } : {}),
    annotations: profile.annotations,
    projects: profile.projects,
  };
}

/** Boundary adapter: maps the local Swarm identity + self profile to the external FleetHostNode DTO. */
export function toExternalSelfNode(
  self: Identity,
  profile: FleetLocalSelfProfile,
  access: AgentHostAccess,
  fallbackName?: string,
  fallbackVersion?: string,
): FleetHostNode {
  const version = profile.version ?? fallbackVersion;
  const baseAnnotations = profile.annotations ?? defaultHostAnnotations('self');
  return {
    id: 'self',
    role: 'hub',
    name: profile.name?.trim() || fallbackName?.trim() || profile.machine?.hostname || os.hostname() || self.deviceId,
    source: 'local',
    state: 'connected',
    available: true,
    instanceId: self.instanceId,
    ...(version ? { version } : {}),
    ...(profile.machine ? { machine: profile.machine } : {}),
    fleetCapabilities: profile.fleetCapabilities ?? LOCAL_FLEET_CAPABILITIES,
    annotations: { ...baseAnnotations, agentAccess: access },
    projects: profile.projects ?? [],
  };
}

/** Boundary adapter: maps Swarm state to the external FleetSnapshot DTO (hubId adapted from self.instanceId). */
export function toExternalFleetSnapshot(
  selfInstanceId: string,
  selfNode: FleetHostNode,
  hosts: readonly FleetHostNode[],
): FleetSnapshot {
  return {
    supported: true,
    hubId: selfInstanceId,
    self: selfNode,
    hosts: [...hosts],
  };
}

/** Boundary adapter: maps Swarm listFleet() output to the external FleetSkillAdapter DTO shape. */
export function toExternalListResponse(
  selfInstanceId: string,
  selfNode: FleetHostNode,
  hosts: readonly FleetHostNode[],
): {
  readonly supported: true;
  readonly hubId: string;
  readonly self?: FleetHostNode;
  readonly hosts: FleetHostNode[];
} {
  return {
    supported: true,
    hubId: selfInstanceId,
    self: selfNode.annotations.agentAccess === 'off' ? undefined : selfNode,
    hosts: [...hosts],
  };
}

export function mapNetworkFailure(error: unknown, fallbackCode = 'host_unavailable'): GatewayHttpError {
  if (error instanceof GatewayHttpError) return error;
  if (error && typeof error === 'object') {
    const candidate = error as { code?: unknown; status?: unknown; message?: unknown; name?: unknown; details?: unknown };
    if (candidate.name === 'AbortError' || candidate.code === 'cancelled') {
      return new GatewayHttpError({ status: 499, code: 'delegation_aborted', message: 'Request aborted.' });
    }
    if (candidate.code === 'denied' || candidate.code === 'revoked' || candidate.code === 'forbidden' || candidate.code === 'access_revoked') {
      return new GatewayHttpError({
        status: 403,
        code: 'host_access_denied',
        message: typeof candidate.message === 'string' && candidate.message.trim() ? candidate.message : 'Remote host denied access.',
        ...(candidate.details !== undefined ? { details: candidate.details } : {}),
      });
    }
    if (typeof candidate.status === 'number' && candidate.status >= 400 && candidate.status < 600) {
      return new GatewayHttpError({
        status: candidate.status,
        code: typeof candidate.code === 'string' && candidate.code ? candidate.code : fallbackCode,
        message: typeof candidate.message === 'string' && candidate.message.trim() ? candidate.message : 'Remote host error.',
        ...(candidate.details !== undefined ? { details: candidate.details } : {}),
      });
    }
    if (candidate.code === 'unavailable' || candidate.code === 'stale_offer' || candidate.code === 'transportFailedBeforeDispatch') {
      return new GatewayHttpError({
        status: 503,
        code: 'host_unavailable',
        message: typeof candidate.message === 'string' && candidate.message.trim() ? candidate.message : 'Remote host is unavailable.',
      });
    }
    if (typeof candidate.message === 'string' && candidate.message.trim()) {
      return new GatewayHttpError({ status: 503, code: fallbackCode, message: candidate.message });
    }
  }
  return new GatewayHttpError({ status: 503, code: fallbackCode, message: 'Remote host is unavailable.' });
}

export async function parseRemoteError(response: Response, fallbackCode = 'fleet_operation_failed'): Promise<GatewayHttpError> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = undefined;
  }
  const info = isRecord(payload) ? payload : {};
  const rawCode = typeof info.code === 'string' && info.code.trim() ? info.code.trim() : undefined;
  const message =
    (typeof info.error === 'string' && info.error.trim() ? info.error.trim() : undefined) ??
    (typeof info.message === 'string' && info.message.trim() ? info.message.trim() : undefined) ??
    `Remote host responded with HTTP ${response.status}`;

  if (response.status === 403 && (!rawCode || rawCode === 'forbidden' || rawCode === 'access_revoked')) {
    return new GatewayHttpError({
      status: 403,
      code: 'host_access_denied',
      message,
      ...(info.details !== undefined ? { details: info.details } : {}),
    });
  }

  return new GatewayHttpError({
    status: response.status >= 400 && response.status < 600 ? response.status : 502,
    code: rawCode ?? fallbackCode,
    message,
    ...(info.details !== undefined ? { details: info.details } : {}),
  });
}
