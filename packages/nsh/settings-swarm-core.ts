import {
  formatTandemLogin,
  formatTandemEnrollment,
  type TandemEnrollment,
  parseTandemLogin,
  type TandemLogin,
} from '../ui/src/lib/tandemLogin';
import type { IconName } from '../ui/src/components/icon/icons';
import type { I18nKey } from '../ui/src/lib/i18n/messages/en';
import { isAgentHostAccess, type AgentHostAccess } from './desktop-host-profile-core';
import { text, type Row } from './model';
import {
  asRecord,
  createSettingsLaneOwner,
  settingsObject,
  type SettingsRequest,
  type SettingsRequestLane,
} from './settings-protocol';

import { recoverSwarmAccount } from './swarm-account-input';

export type SwarmRequest = SettingsRequest;
export type SwarmTab = 'account' | 'services' | 'sync' | 'config';
export type SwarmSectionPhase = 'idle' | 'loading' | 'ready' | 'unavailable' | 'error';

/**
 * Matches packages/gateway/src/domains/swarm/permissions.ts:
 * catalog, folio, session, workspace, plugin, provider, worker, desktop, clipboard, usage, config, knowledge, node-update.
 */
export const SWARM_AUTHORIZABLE_SERVICES = [
  'catalog',
  'folio',
  'session',
  'workspace',
  'plugin',
  'provider',
  'worker',
  'desktop',
  'clipboard',
  'usage',
  'config',
  'knowledge',
  'node-update',
] as const;

export type SwarmAuthorizedService = (typeof SWARM_AUTHORIZABLE_SERVICES)[number];

export type SwarmAccountState = 'signed_out' | 'pending' | 'active' | 'revoked' | 'expired' | 'rejected';

export type SwarmIdentity = {
  readonly issuerId: string;
  readonly accountId: string;
  readonly networkId: string;
  readonly appId: string;
  readonly deviceId: string;
  readonly instanceId: string;
};

export type SwarmAccountInfo = {
  readonly email?: string;
  readonly handle?: string;
  readonly displayName?: string;
  readonly issuerUrl?: string;
};

export function swarmDeviceIcon(name = '', platform = ''): IconName {
  const host = name.toLowerCase();
  const os = platform.trim().toLowerCase();
  if (os === 'android') return 'device-android';
  if (os === 'ios' || os === 'ipados') return os === 'ipados' || host.includes('ipad') ? 'device-tablet' : 'smartphone';
  if (os === 'windows' || os === 'win32') return 'device-windows';
  if (os === 'linux') return 'device-linux';
  if (/ipad|tablet/.test(host)) return 'device-tablet';
  if (/iphone|\bios\b/.test(host)) return 'smartphone';
  if (host.includes('android')) return 'device-android';
  if (/linux|ubuntu|debian|fedora|centos/.test(host)) return 'device-linux';
  if (/windows|\bwin(10|11|32)?\b/.test(host)) return 'device-windows';
  if (/mac[ -]?mini|\bnuc\b/.test(host)) return 'device-mini';
  if (/mac[ -]?(studio|pro)|\btower\b/.test(host)) return 'device-studio';
  if (/imac|desktop|display/.test(host)) return 'device-desktop';
  if (/macbook|laptop|notebook/.test(host) || os === 'darwin' || os === 'macos') return 'macbook';
  return 'server';
}

export type SwarmDevice = {
  readonly fleetProfile?: { name: string; description: string; revision: number };
  readonly deviceId: string;
  readonly name: string;
  readonly online: boolean;
  readonly services: readonly string[];
  readonly access: AgentHostAccess;
  readonly approvalState: 'approved' | 'pending' | 'revoked';
  readonly mirrorReady?: boolean;
  readonly platform?: string;
  readonly lastSeenAt?: number;
  readonly fingerprint?: string;
};

/** Matches YN-api.md JoinRequest returned by GET /api/yuri/swarm/account/pending and POST /account/signIn. */
export type SwarmPendingRequest = {
  readonly requestId: string;
  readonly appId: string;
  readonly networkId: string;
  readonly deviceIdentity: string;
  readonly displayName?: string;
  readonly expiresAt?: number;
};

/** One-time recovery credentials returned ONLY on POST /api/yuri/swarm/account/register. */
export type SwarmRecoveryCredentials = {
  readonly enrollment?: string;
  readonly accountId: string;
  readonly networkId: string;
  readonly accountRecoveryKey: string;
  readonly membershipEpoch: number;
};

export type SwarmRegisterInput = {
  readonly accountId: string;
  readonly displayName?: string;
};

export type SwarmRegisterResult = {
  readonly state: 'active';
  readonly self?: SwarmIdentity;
  readonly membershipEpoch: number;
  readonly networkId: string;
  readonly accountRecoveryKey: string;
};

export type SwarmSignInInput = {
  readonly accountId: string;
  readonly networkId: string;
  readonly displayName?: string;
};

export type SwarmSignInResult = {
  readonly state: SwarmAccountState;
  readonly self?: SwarmIdentity;
  readonly membershipEpoch?: number;
  readonly joinRequest?: SwarmPendingRequest;
};

export type SwarmLoginTicket = Readonly<{
  readonly ticket: string;
  readonly expiresAt: number;
  readonly issuerId: string;
}>;

export type SwarmRedeemLoginTicketInput = Readonly<{
  readonly ticket: string;
  readonly issuerId: string;
  readonly displayName?: string;
}>;

export type SwarmRedeemLoginTicketResult = Readonly<{
  readonly state: SwarmAccountState;
  readonly accountId?: string;
  readonly networkId?: string;
  readonly self?: SwarmIdentity;
  readonly membershipEpoch?: number;
  readonly joinRequest?: SwarmPendingRequest;
}>;

export type SwarmClaimDecisionResult = {
  readonly state: SwarmAccountState;
  readonly self?: SwarmIdentity;
  readonly membershipEpoch?: number;
};

export type SwarmRecoverInput = {
  readonly accountId: string;
  readonly networkId: string;
  readonly accountRecoveryKey: string;
  readonly expectedEpoch: number;
  readonly displayName?: string;
};

export type SwarmStatus = {
  readonly available: boolean;
  readonly connected: boolean;
  readonly directoryUrl?: string;
  readonly workspaceReady: boolean;
  readonly mirrorReady?: boolean;
  readonly accountState: SwarmAccountState | 'offline';
  readonly pendingJoinRequestId?: string;
  readonly membershipEpoch: number;
  readonly pendingCount: number;
  readonly self?: SwarmIdentity;
  readonly account?: SwarmAccountInfo;
  readonly devices: readonly SwarmDevice[];
  readonly reason?: string;
};

export type SwarmServiceHealth = 'healthy' | 'degraded' | 'unavailable' | 'unknown';
export type SwarmTransportKind = 'local' | 'direct' | 'relay' | 'udp' | 'unknown';

export type SwarmServiceOffer = {
  readonly service: string;
  readonly instanceId: string;
  readonly deviceId: string;
  readonly deviceName?: string;
  readonly revision: string;
  readonly health: SwarmServiceHealth;
  readonly transport: Exclude<SwarmTransportKind, 'udp'>;
  readonly latencyMs?: number;
  readonly expiresAt?: number;
};

export type SwarmTrafficSummary = {
  readonly activeStreams?: number;
  readonly bytesSent?: number;
  readonly bytesReceived?: number;
  readonly retransmits?: number;
};

export type SwarmTrafficEntry = {
  readonly routes?: readonly SwarmRouteSample[];
  readonly callId: string;
  readonly operation: string;
  readonly sourceDevice: string;
  readonly targetDevice: string;
  readonly transport: SwarmTransportKind;
  readonly status: 'active' | 'completed' | 'failed' | 'unknown';
  readonly reason?: string;
  readonly bytesSent?: number;
  readonly bytesReceived?: number;
  readonly retransmits?: number;
  readonly firstByteMs?: number;
  readonly durationMs?: number;
  readonly startedAt?: number;
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
};

export type SwarmTrafficSnapshot = {
  readonly timeline?: readonly SwarmSyncStep[];
  readonly summary?: SwarmTrafficSummary;
  readonly entries: readonly SwarmTrafficEntry[];
};

type SwarmRouteSample = {
  segment: number; transport: SwarmTransportKind; attempt?: number; relayCount?: number; candidateCount?: number;
  decision?: string; confidence?: string; reason?: string; sampleAgeMs?: number; rttMs?: number; goodputBps?: number;
  queueMs?: number; handshakeMs?: number; bytesReceived?: number; bytesSent?: number; flapping?: boolean;
};

type SwarmSyncStep = {
  run: number; work: number; elapsedMs: number; scopeClass: string; state: string; attempt?: number; source?: number;
  sourceChanged?: boolean; waitReason?: string; gaps?: number; inFlightBytes?: number; stagedBytes?: number;
  appliedOps?: number; receivedBytes?: number; duplicateBytes?: number; pendingAcks?: number; missingSources?: number;
  lastDurableMs?: number; commitMs?: number; verifyMs?: number; reassignedBytes?: number; stalled?: boolean;
};

export type TrafficSample = Readonly<{ epoch: string; at: number; sent: number; received: number; active: number }>;
export type TrafficRate = Readonly<{ up: number; down: number }>;

export function readTrafficSample(value: unknown): TrafficSample | null {
  const { epoch, at, sent, received, active } = asRecord(value);
  if (typeof epoch !== 'string' || !epoch || typeof at !== 'number' || !Number.isFinite(at) || at < 0) return null;
  if (typeof sent !== 'number' || typeof received !== 'number' || typeof active !== 'number' ||
      ![sent, received, active].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  return { epoch, at, sent, received, active };
}

export function trafficRate(previous: TrafficSample | null, next: TrafficSample): TrafficRate | null {
  if (!previous || previous.epoch !== next.epoch || next.sent < previous.sent || next.received < previous.received) return null;
  const seconds = (next.at - previous.at) / 1000;
  if (seconds <= 0 || seconds > 4) return null;
  return { up: (next.sent - previous.sent) / seconds, down: (next.received - previous.received) / seconds };
}

export function transferSpeed(entry: SwarmTrafficEntry): string {
  const { bytesSent, bytesReceived } = entry;
  const durationMs = optNumber(entry.detail?.transferMs) ?? entry.durationMs;
  if (!durationMs || durationMs < 0 || bytesSent === undefined || bytesReceived === undefined || bytesSent < 0 || bytesReceived < 0 || !bytesSent && !bytesReceived) return '—';
  return `${formatSwarmBytes(1000 * (bytesSent + bytesReceived) / durationMs)}/s`;
}

/** The native observer retains completed requests and stream-open notifications, not a live stream registry. */
export function nativeTrafficEntries(value: unknown) {
  const events = asRecord(value).events;
  if (!Array.isArray(events)) throw new Error('traffic_unavailable');
  return events.map((raw, index) => {
    const event = asRecord(raw);
    const durationMs = optNumber(event.durationMs);
    const at = optNumber(event.atMs);
    const code = Number(/^http_(\d+)$/.exec(text(event.reason))?.[1]);
    const path = text(event.path);
    return {
      callId: `${at}-${index}`, operation: text(event.service),
      transport: path === 'local' || path === 'lan' ? 'direct' : path,
      status: code ? (code >= 400 ? 'failed' : 'completed') : 'unknown',
      startedAt: at === undefined ? undefined : at - (durationMs ?? 0), durationMs,
      bytesSent: optNumber(event.appBytesTx), bytesReceived: optNumber(event.appBytesRx),
    };
  }).reverse();
}

export type SwarmSyncScopeStatus = {
  readonly scope: string;
  readonly label?: string;
  readonly state: 'synced' | 'syncing' | 'pending' | 'stale' | 'error';
  readonly appliedEntries?: number;
  readonly totalEntries?: number;
  readonly remainingBytes?: number;
  readonly vector?: Readonly<Record<string, number>>;
  readonly lastSyncedAt?: number;
  readonly reason?: string;
};

export type SwarmSyncStatus = {
  readonly state: 'idle' | 'syncing' | 'paused' | 'offline' | 'unavailable';
  readonly paused: boolean;
  readonly mirrorReady?: boolean;
  readonly hosted: {
    readonly enabled: boolean;
    readonly confirmed: boolean;
    readonly estimatedBytes?: number;
    readonly hostedScopes: readonly string[];
  };
  readonly allowRelayTransit: boolean;
  readonly lastSyncedAt?: number;
  readonly missingSources: readonly string[];
  readonly scopes: readonly SwarmSyncScopeStatus[];
};

export type SwarmSyncTriggerResult = {
  readonly state: 'synced' | 'partial' | 'offline' | 'unknown';
  readonly mirrorReady?: boolean;
  readonly peersAttempted: number;
  readonly peersSucceeded: number;
  readonly peersSkippedUnauthorized: number;
  readonly pushedOps: number;
  readonly pulledOps: number;
  readonly gaps: number;
};

export type SwarmSyncDisplay = {
  readonly labelKey: I18nKey;
  readonly descriptionKey?: I18nKey;
  readonly tone: 'online' | 'warn' | 'neutral';
};

export type SwarmSyncTriggerFeedback = {
  readonly kind: 'notice' | 'error';
  readonly key: I18nKey;
};

export type SwarmSyncPolicyPatch = {
  readonly hostedEnabled?: boolean;
  readonly hostedConfirmed?: boolean;
  readonly allowRelayTransit?: boolean;
  readonly paused?: boolean;
};

export type SwarmConfigConflict = {
  readonly key: string;
  readonly section: string;
  readonly reason?: string;
};

export type SwarmConfigSyncState = 'synced' | 'applying' | 'degraded' | 'conflict' | 'unavailable' | 'unconfigured';

export type SwarmConfigSnapshot = {
  readonly fileName: string;
  readonly document: Record<string, unknown>;
  readonly content: string;
  readonly desiredRevision?: string;
  readonly appliedRevision?: string;
  readonly state: SwarmConfigSyncState;
  readonly reason?: string;
  readonly pendingRebuild: boolean;
  readonly lastError?: string;
  readonly servingInstances: readonly string[];
  readonly conflicts: readonly SwarmConfigConflict[];
};

export type SwarmProviderBinding = {
  readonly providerId: string;
  readonly baseURL: string;
  readonly secretRef: string | null;
  readonly credentialVersion: number;
  readonly bindingRevision: string;
  readonly bindingHash: string;
  readonly enabled: boolean;
  readonly suspended: boolean;
  readonly localAuthorized: boolean;
};

export type SwarmSecretMetadata = {
  readonly secretRef: string;
  readonly purpose: string;
  readonly credentialVersion: number;
  readonly hasLocalValue: boolean;
  readonly authorizedDevices: readonly string[];
  readonly bindingHash?: string;
  readonly updatedAt?: number;
};

export type SwarmProviderSecretEntry = {
  readonly secretRef: string;
  readonly providerIds: readonly string[];
  readonly baseURL?: string;
  readonly bindingHash?: string;
  readonly credentialVersion: number;
  readonly hasLocalValue: boolean;
  readonly authorizedDevices: readonly string[];
};

export type SwarmImportItem = {
  readonly id: string;
  readonly category: 'provider' | 'plugin' | 'agent' | 'skill' | 'command' | 'mcp' | 'preference';
  readonly name: string;
  readonly summary?: string;
  readonly stripsCredentials: boolean;
  readonly conflict: boolean;
  readonly warnings: readonly string[];
};

export type SwarmImportPreview = {
  readonly available: boolean;
  readonly sourceFiles: readonly string[];
  readonly items: readonly SwarmImportItem[];
};

export type SwarmSettingsState = {
  readonly statusPhase: SwarmSectionPhase;
  readonly status: SwarmStatus | null;
  readonly statusError: string;
  readonly pendingRequests: readonly SwarmPendingRequest[];
  readonly recoveryCredentials: SwarmRecoveryCredentials | null;
  readonly loginTicket: SwarmLoginTicket | null;
  readonly pendingJoinRequest: SwarmPendingRequest | null;
  readonly lastSignInOutcome: 'rejected' | 'expired' | null;
  readonly servicesPhase: SwarmSectionPhase;
  readonly services: readonly SwarmServiceOffer[];
  readonly trafficPhase: SwarmSectionPhase;
  readonly traffic: SwarmTrafficSnapshot | null;
  readonly syncPhase: SwarmSectionPhase;
  readonly sync: SwarmSyncStatus | null;
  readonly lastSyncTrigger: SwarmSyncTriggerResult | null;
  readonly configPhase: SwarmSectionPhase;
  readonly config: SwarmConfigSnapshot | null;
  readonly configProviders: readonly SwarmProviderBinding[];
  readonly configSecrets: readonly SwarmSecretMetadata[];
  readonly importPhase: SwarmSectionPhase;
  readonly importPreview: SwarmImportPreview | null;
  readonly busyAction: string | null;
};

export type SwarmControllerDeps = {
  request: SwarmRequest;
  current: () => boolean;
  changed?: (state: SwarmSettingsState) => void;
};

const SHARED_CONFIG_SECTIONS = ['providers', 'plugins', 'agents', 'skills', 'commands', 'mcp', 'preferences'] as const;
const VALID_ACCOUNT_STATES: ReadonlySet<string> = new Set(['signed_out', 'pending', 'active', 'revoked', 'expired', 'rejected']);
const VALID_HEALTH: ReadonlySet<string> = new Set(['healthy', 'degraded', 'unavailable', 'unknown']);
const VALID_SERVICE_TRANSPORT: ReadonlySet<string> = new Set(['local', 'direct', 'relay', 'unknown']);
const VALID_TRAFFIC_TRANSPORT: ReadonlySet<string> = new Set(['local', 'direct', 'relay', 'udp', 'unknown']);
const VALID_TRAFFIC_STATUS: ReadonlySet<string> = new Set(['active', 'completed', 'failed', 'unknown']);
const VALID_SYNC_STATE: ReadonlySet<string> = new Set(['idle', 'syncing', 'paused', 'offline', 'unavailable']);
const VALID_SCOPE_STATE: ReadonlySet<string> = new Set(['synced', 'syncing', 'pending', 'stale', 'error']);
const VALID_CONFIG_STATE: ReadonlySet<string> = new Set(['synced', 'applying', 'degraded', 'conflict', 'unavailable', 'unconfigured']);
const VALID_IMPORT_CATEGORY: ReadonlySet<string> = new Set([
  'provider',
  'plugin',
  'agent',
  'skill',
  'command',
  'mcp',
  'preference',
]);

function optNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function optString(value: unknown): string | undefined {
  const s = text(value).trim();
  return s || undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const s = text(item).trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function rowArray(value: unknown): Row[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Row => Boolean(item) && typeof item === 'object' && !Array.isArray(item));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function emptySharedConfigDoc(): Record<string, unknown> {
  return {
    version: 1,
    providers: {},
    plugins: {},
    agents: {},
    skills: {},
    commands: {},
    mcp: {},
    preferences: {},
  };
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => stableSerialize(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableSerialize(v)}`).join(',')}}`;
}

/**
 * Strip JSONC comments and trailing commas outside string literals and parse a plain JSON object.
 * Returns null if invalid JSONC or not a plain object.
 */
export function parseJsoncObject(raw: string): Record<string, unknown> | null {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      if (i >= raw.length) return null;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }

  let clean = '';
  inString = false;
  escaped = false;
  for (let idx = 0; idx < out.length; idx += 1) {
    const ch = out[idx]!;
    if (inString) {
      clean += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      clean += ch;
      continue;
    }
    if (ch === ',') {
      let look = idx + 1;
      while (look < out.length && /\s/.test(out[look]!)) look += 1;
      if (out[look] === '}' || out[look] === ']') continue;
    }
    clean += ch;
  }

  try {
    const parsed: unknown = JSON.parse(clean);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function validateSwarmConfigJsonc(raw: string): boolean {
  return parseJsoncObject(raw) !== null;
}

/**
 * Compute exact section-level ConfigPatchChanges for POST /api/yuri/swarm/config/patch (YQ-api.md).
 * Deleted keys are marked with `null`; unchanged entries are omitted.
 */
export function diffSharedConfigPatch(
  previous: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, Record<string, unknown>> {
  const changes: Record<string, Record<string, unknown>> = {};
  for (const section of SHARED_CONFIG_SECTIONS) {
    const prevSec = isPlainObject(previous[section]) ? previous[section] : {};
    const nextSec = isPlainObject(next[section]) ? next[section] : {};
    const sectionDiff: Record<string, unknown> = {};
    const keys = new Set([...Object.keys(prevSec), ...Object.keys(nextSec)]);
    for (const key of keys) {
      const hadPrev = Object.hasOwn(prevSec, key);
      const hasNext = Object.hasOwn(nextSec, key);
      if (!hasNext && hadPrev) {
        sectionDiff[key] = null;
      } else if (hasNext && (!hadPrev || stableSerialize(prevSec[key]) !== stableSerialize(nextSec[key]))) {
        sectionDiff[key] = nextSec[key];
      }
    }
    if (Object.keys(sectionDiff).length > 0) {
      changes[section] = sectionDiff;
    }
  }
  return changes;
}

function parseIdentity(value: unknown): SwarmIdentity | undefined {
  const raw = asRecord(value);
  const deviceId = optString(raw.deviceId);
  const instanceId = optString(raw.instanceId);
  const accountId = optString(raw.accountId);
  if (!deviceId && !instanceId && !accountId) return undefined;
  return {
    issuerId: text(raw.issuerId),
    accountId: text(raw.accountId),
    networkId: text(raw.networkId),
    appId: text(raw.appId),
    deviceId: text(raw.deviceId),
    instanceId: text(raw.instanceId),
  };
}

function parseJoinRequest(value: unknown): SwarmPendingRequest | undefined {
  const raw = asRecord(value);
  const requestId = optString(raw.requestId);
  const deviceIdentity = optString(raw.deviceIdentity) ?? optString(raw.deviceId);
  if (!requestId || !deviceIdentity) return undefined;
  return {
    requestId,
    appId: optString(raw.appId) ?? 'yuri',
    networkId: text(raw.networkId),
    deviceIdentity,
    displayName: optString(raw.displayName) ?? optString(raw.name),
    expiresAt: optNumber(raw.expiresAt),
  };
}

export function isSwarmUnavailableError(error: unknown): boolean {
  const row = asRecord(error);
  const status = optNumber(row.status);
  if (status === 404 || status === 501 || status === 503) return true;
  const code = text(row.code).toUpperCase();
  return (
    code === 'NOT_IMPLEMENTED' ||
    code === 'SWARM_UNAVAILABLE' ||
    code === 'UNAVAILABLE' ||
    code === 'WORKSPACE_UNAVAILABLE' ||
    code === 'NOT_FOUND'
  );
}

export function extractSwarmErrorMessage(error: unknown): string {
  const row = asRecord(error);
  const nestedError = asRecord(row.error);
  return (
    optString(nestedError.message) ??
    optString(row.message) ??
    (typeof row.error === 'string' ? row.error.trim() : '') ??
    (error instanceof Error ? error.message : '')
  );
}

function displayEndpoint(value: unknown): string | undefined {
  const address = optString(value)?.split(/[?#]/, 1)[0];
  return address && /^(?:https?|wss?):\/\/[^@\s/\\]+(?:\/[^\s\\]*)?$/i.test(address) ? address : undefined;
}

function parseDeviceProfile(value: unknown): SwarmDevice['fleetProfile'] {
  const { name, description, revision } = asRecord(value);
  if (typeof name !== 'string' || typeof description !== 'string' || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return;
  return { name, description, revision };
}

export function parseSwarmStatus(value: unknown): SwarmStatus {
  const raw = settingsObject(value);
  const available = raw.available !== false;
  const connected = raw.connected === true;
  const workspaceReady = raw.workspaceReady === true;
  const self = parseIdentity(raw.self);
  const rawAccountState = text(raw.accountState);
  const accountState = rawAccountState === 'offline' ? 'offline' : VALID_ACCOUNT_STATES.has(rawAccountState)
    ? (rawAccountState as SwarmAccountState)
    : connected
      ? 'active'
      : 'signed_out';
  const membershipEpoch = Math.max(0, Math.floor(optNumber(raw.membershipEpoch) ?? 0));
  const pendingCount = Math.max(0, Math.floor(optNumber(raw.pendingCount) ?? 0));

  const accountRaw = asRecord(raw.account);
  const account: SwarmAccountInfo | undefined =
    optString(accountRaw.email) || optString(accountRaw.handle) || optString(accountRaw.displayName) || optString(accountRaw.issuerUrl)
      ? {
          email: optString(accountRaw.email),
          handle: optString(accountRaw.handle),
          displayName: optString(accountRaw.displayName),
          issuerUrl: optString(accountRaw.issuerUrl),
        }
      : undefined;

  const devices: SwarmDevice[] = [];
  const seenDevices = new Set<string>();
  for (const item of rowArray(raw.devices)) {
    const deviceId = optString(item.deviceId);
    if (!deviceId) continue;
    const rawState = text(item.approvalState);
    if (item.pending === true || rawState === 'pending') continue;
    if (seenDevices.has(deviceId)) continue;
    seenDevices.add(deviceId);
    const rawAccess = item.access ?? item.agentAccess;
    devices.push({
      deviceId,
      name: item.name === deviceId ? '' : optString(item.name) ?? '',
      fleetProfile: parseDeviceProfile(item.fleetProfile),
      online: item.online === true,
      services: stringList(item.services),
      access: isAgentHostAccess(rawAccess) ? rawAccess : 'off',
      approvalState: rawState === 'revoked' ? 'revoked' : 'approved',
      ...(typeof item.mirrorReady === 'boolean' ? { mirrorReady: item.mirrorReady } : {}),
      platform: optString(item.platform),
      lastSeenAt: optNumber(item.lastSeenAt),
      fingerprint: optString(item.fingerprint),
    });
  }

  const pendingJoinRequestId = optString(raw.pendingJoinRequestId);
  return {
    available,
    connected,
    workspaceReady,
    ...(typeof raw.mirrorReady === 'boolean' ? { mirrorReady: raw.mirrorReady } : {}),
    directoryUrl: displayEndpoint(raw.directoryUrl),
    accountState,
    ...(pendingJoinRequestId ? { pendingJoinRequestId } : {}),
    membershipEpoch,
    pendingCount,
    self,
    account,
    devices,
    reason: optString(raw.reason),
  };
}

export function parseSwarmPendingRequests(value: unknown): SwarmPendingRequest[] {
  const raw = settingsObject(value);
  const out: SwarmPendingRequest[] = [];
  const seen = new Set<string>();
  for (const item of rowArray(raw.requests ?? raw.pendingRequests)) {
    const parsed = parseJoinRequest(item);
    if (!parsed || seen.has(parsed.requestId)) continue;
    seen.add(parsed.requestId);
    out.push(parsed);
  }
  return out;
}

export function parseSwarmServices(value: unknown): SwarmServiceOffer[] {
  const raw = settingsObject(value);
  const list = rowArray(raw.services ?? raw.offers);
  const out: SwarmServiceOffer[] = [];
  for (const item of list) {
    const service = optString(item.service);
    const instanceId = optString(item.instanceId);
    const deviceId = optString(item.deviceId);
    if (!service || (!instanceId && !deviceId)) continue;
    const rawHealth = text(item.health);
    const rawTransport = text(item.transport);
    out.push({
      service,
      instanceId: instanceId ?? deviceId!,
      deviceId: deviceId ?? instanceId!,
      deviceName: optString(item.deviceName),
      revision: text(item.revision),
      health: VALID_HEALTH.has(rawHealth) ? (rawHealth as SwarmServiceHealth) : 'unknown',
      transport: VALID_SERVICE_TRANSPORT.has(rawTransport)
        ? (rawTransport as Exclude<SwarmTransportKind, 'udp'>)
        : 'unknown',
      latencyMs: optNumber(item.latencyMs),
      expiresAt: optNumber(item.expiresAt),
    });
  }
  return out;
}

function deriveServicesFromStatus(status: SwarmStatus): SwarmServiceOffer[] {
  const out: SwarmServiceOffer[] = [];
  const selfDeviceId = status.self?.deviceId;
  for (const device of status.devices) {
    for (const service of device.services) {
      out.push({
        service,
        instanceId: `${device.deviceId}:${service}`,
        deviceId: device.deviceId,
        deviceName: device.name,
        revision: '',
        health: device.online ? 'healthy' : 'unavailable',
        transport: device.deviceId === selfDeviceId ? 'local' : 'direct',
      });
    }
  }
  return out;
}

function diagnosticNumbers<K extends string>(row: Row, keys: readonly K[]) {
  const fields: Partial<Record<K, number>> = {};
  for (const key of keys) {
    const n = optNumber(row[key]);
    if (n !== undefined && n >= 0 && Number.isFinite(n)) fields[key] = n;
  }
  return fields;
}

function diagnosticLabel(value: unknown) {
  return typeof value === 'string' && /^[A-Za-z_]{1,40}$/.test(value) ? value : undefined;
}

const diagnosticSchema = 'yuri.swarm.diagnostics/1';
const diagnosticKeys = {
  waitReason: {
    storage: 'settings.swarm.diagnostics.storage',
    source_lost: 'settings.swarm.diagnostics.lost',
    no_source: 'settings.swarm.diagnostics.noSource',
    dependency: 'settings.swarm.diagnostics.waitDependency',
    verification: 'settings.swarm.diagnostics.waitVerification',
    permission: 'settings.swarm.diagnostics.waitPermission',
    paused: 'settings.swarm.sync.state.paused',
    upstream_ack: 'settings.swarm.diagnostics.waitAck',
    network: 'settings.swarm.diagnostics.waitNetwork',
    unknown: 'settings.swarm.diagnostics.waiting',
  },
  decision: {
    predicted: 'settings.swarm.diagnostics.predicted',
    validated: 'settings.swarm.diagnostics.validated',
    adopted: 'settings.swarm.diagnostics.adopted',
    selected: 'settings.swarm.diagnostics.adopted',
    retained: 'settings.swarm.diagnostics.retained',
    keep: 'settings.swarm.diagnostics.retained',
    rejected: 'settings.swarm.diagnostics.rejected',
    reject: 'settings.swarm.diagnostics.rejected',
    switched: 'settings.swarm.diagnostics.routeChange',
    switch: 'settings.swarm.diagnostics.routeChange',
    fallback: 'settings.swarm.diagnostics.fallback',
    failed: 'settings.swarm.diagnostics.routeFailed',
  },
  confidence: {
    high: 'settings.swarm.diagnostics.highConfidence',
    medium: 'settings.swarm.diagnostics.mediumConfidence',
    low: 'settings.swarm.diagnostics.lowConfidence',
    unknown: 'settings.swarm.diagnostics.unknownConfidence',
    stale: 'settings.swarm.diagnostics.staleSample',
    expired: 'settings.swarm.diagnostics.staleSample',
    unverified: 'settings.swarm.diagnostics.unverified',
    verified: 'settings.swarm.diagnostics.verifiedSample',
    fresh: 'settings.swarm.diagnostics.freshSample',
  },
  reason: {
    switched: 'settings.swarm.diagnostics.routeChange',
    insufficient_samples: 'settings.swarm.diagnostics.insufficientSamples',
    failed: 'settings.swarm.diagnostics.routeFailed',
    policy_denied: 'settings.swarm.diagnostics.policyDenied',
    no_exit: 'settings.swarm.diagnostics.noExit',
    over_quota: 'settings.swarm.diagnostics.overQuota',
    hold_down: 'settings.swarm.diagnostics.holdDown',
    healthy: 'settings.swarm.diagnostics.healthy',
    direct_healthy: 'settings.swarm.diagnostics.directHealthy',
    faster: 'settings.swarm.diagnostics.faster',
    better_path: 'settings.swarm.diagnostics.betterPath',
    lower_cost: 'settings.swarm.diagnostics.lowerCost',
    lower_rtt: 'settings.swarm.diagnostics.lowerRtt',
    higher_goodput: 'settings.swarm.diagnostics.higherGoodput',
    cooldown: 'settings.swarm.diagnostics.cooldown',
    hysteresis: 'settings.swarm.diagnostics.hysteresis',
    stale: 'settings.swarm.diagnostics.staleSample',
    unverified: 'settings.swarm.diagnostics.unverified',
    expired: 'settings.swarm.diagnostics.expired',
    policy: 'settings.swarm.diagnostics.policy',
    budget: 'settings.swarm.diagnostics.budget',
    timeout: 'settings.swarm.diagnostics.timeout',
    unavailable: 'settings.swarm.diagnostics.unavailable',
    degraded: 'settings.swarm.diagnostics.degraded',
    network_changed: 'settings.swarm.diagnostics.networkChanged',
    source_lost: 'settings.swarm.diagnostics.lost',
    denied: 'settings.swarm.diagnostics.denied',
    revoked: 'settings.swarm.diagnostics.revoked',
    delivery_unknown: 'settings.swarm.diagnostics.deliveryUnknown',
    transportFailedBeforeDispatch: 'settings.swarm.diagnostics.beforeDispatch',
  },
} satisfies Record<string, Record<string, I18nKey>>;

type DiagnosticField = keyof typeof diagnosticKeys;

export function swarmDiagnosticKey(field: DiagnosticField, value: unknown): I18nKey | undefined {
  const keys: Readonly<Record<string, I18nKey>> = diagnosticKeys[field];
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(keys, value) ? keys[value] : undefined;
}

function diagnosticCode(field: DiagnosticField, value: unknown) {
  return typeof value === 'string' && swarmDiagnosticKey(field, value) ? value : undefined;
}

const portableStates = new Set(['started', 'local_ready', 'mirror_ready', 'receiving', 'waiting', 'verifying', 'committing', 'applied', 'completed', 'failed', 'cancelled']);
const portableScopes = new Set(['catalog', 'body', 'config', 'knowledge', 'other']);
const portableGoals = new Set(['directFirst', 'bulk', 'interactive', 'background', 'media', 'control', 'realtime', 'default', 'latency', 'throughput']);

// Re-project even a versioned response before writing to the system clipboard. Native-only
// phones use the same allowlist on their own local history and never contact a mirror.
function portableDiagnostics(raw: Row) {
  const code = (values: ReadonlySet<string>, value: unknown) => typeof value === 'string' && values.has(value) ? value : undefined;
  const transport = (value: unknown) => typeof value === 'string' && VALID_TRAFFIC_TRANSPORT.has(value) ? value : 'unknown';
  return JSON.stringify({
    schema: diagnosticSchema,
    summary: diagnosticNumbers(asRecord(raw.summary), ['activeStreams', 'bytesSent', 'bytesReceived', 'retransmits']),
    timeline: rowArray(raw.timeline).map(step => ({
      ...diagnosticNumbers(step, ['run', 'work', 'source', 'attempt', 'stream', 'transfer', 'call', 'elapsedMs', 'gaps', 'inFlightBytes',
        'stagedBytes', 'receivedBytes', 'duplicateBytes', 'appliedOps', 'pendingAcks', 'missingSources', 'lastDurableMs',
        'verifyMs', 'commitMs', 'reassigned', 'reassignedBytes']),
      state: code(portableStates, step.state), scopeClass: code(portableScopes, step.scopeClass), waitReason: diagnosticCode('waitReason', step.waitReason),
      sourceChanged: step.sourceChanged === true || undefined, stalled: step.stalled === true || undefined,
    })),
    entries: rowArray(raw.entries).map(entry => ({
      ...diagnosticNumbers(entry, ['durationMs', 'bytesSent', 'bytesReceived', 'retransmits', 'firstByteMs', 'wireBytesSent', 'wireBytesReceived']),
      wireIncomplete: entry.wireIncomplete === true || undefined,
      status: typeof entry.status === 'string' && VALID_TRAFFIC_STATUS.has(entry.status) ? entry.status : 'unknown',
      transport: transport(entry.transport),
      routes: rowArray(entry.routes).map(route => ({
        ...diagnosticNumbers(route, ['segment', 'attempt', 'stream', 'route', 'relayCount', 'candidateCount', 'sampleAgeMs', 'rttMs',
          'goodputBps', 'queueMs', 'handshakeMs', 'bytesSent', 'bytesReceived']),
        transport: transport(route.transport), goal: code(portableGoals, route.goal), decision: diagnosticCode('decision', route.decision),
        confidence: diagnosticCode('confidence', route.confidence), reason: diagnosticCode('reason', route.reason), flapping: route.flapping === true || undefined,
      })),
    })),
  });
}

export function parseSwarmTraffic(value: unknown, devices?: ReadonlyMap<string, string>): SwarmTrafficSnapshot {
  const raw = settingsObject(value);
  const timeline: SwarmSyncStep[] = [];
  for (const step of rowArray(raw.timeline)) {
    const run = optNumber(step.run), work = optNumber(step.work), elapsedMs = optNumber(step.elapsedMs);
    const state = diagnosticLabel(step.state), scopeClass = diagnosticLabel(step.scopeClass);
    if (!run || !work || !state || !scopeClass || elapsedMs === undefined || elapsedMs < 0) continue;
    timeline.push({ run, work, elapsedMs, scopeClass, state, waitReason: diagnosticCode('waitReason', step.waitReason),
      sourceChanged: step.sourceChanged === true, stalled: step.stalled === true,
      ...diagnosticNumbers(step, ['attempt', 'source', 'gaps', 'inFlightBytes', 'stagedBytes', 'appliedOps', 'receivedBytes',
        'duplicateBytes', 'pendingAcks', 'missingSources', 'lastDurableMs', 'commitMs', 'verifyMs', 'reassignedBytes']) });
  }
  const summaryRaw = asRecord(raw.summary);
  const hasExplicitSummary =
    optNumber(summaryRaw.activeStreams) !== undefined ||
    optNumber(summaryRaw.bytesSent) !== undefined ||
    optNumber(summaryRaw.bytesReceived) !== undefined ||
    optNumber(summaryRaw.retransmits) !== undefined;

  const entries: SwarmTrafficEntry[] = [];
  // Support both generic `{ entries }` and real YP `GET /api/yuri/swarm/provider/traffic` `{ records }`
  for (const item of rowArray(raw.entries ?? raw.records)) {
    const callId = optString(item.callId) ?? optString(item.requestId);
    const providerId = optString(item.providerId);
    const operation = optString(item.operation) ?? (providerId ? `provider:${providerId}` : undefined);
    if (!callId || !operation) continue;

    const rawTransport = text(item.transport);
    const rawStatus = text(item.status) || text(item.outcome);
    const normalizedStatus: SwarmTrafficEntry['status'] =
      rawStatus === 'succeeded'
        ? 'completed'
        : rawStatus === 'cancelled'
          ? 'failed'
          : VALID_TRAFFIC_STATUS.has(rawStatus)
            ? (rawStatus as SwarmTrafficEntry['status'])
            : 'unknown';

    const rawDetail = asRecord(item.detail);
    const detail: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(rawDetail)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') detail[k] = v;
    }
    if (providerId) detail.providerId = providerId;
    if (optString(item.selectionReason)) detail.selectionReason = optString(item.selectionReason)!;
    if (optString(item.errorCode)) detail.errorCode = optString(item.errorCode)!;
    if (optNumber(item.httpStatus) !== undefined) detail.httpStatus = optNumber(item.httpStatus)!;

    const routes: SwarmRouteSample[] = [];
    for (const route of rowArray(item.routes)) {
      const segment = optNumber(route.segment);
      if (!segment || segment < 1) continue;
      const transport = text(route.transport);
      routes.push({ segment, transport: VALID_TRAFFIC_TRANSPORT.has(transport) ? transport as SwarmTransportKind : 'unknown',
        decision: diagnosticCode('decision', route.decision), confidence: diagnosticCode('confidence', route.confidence), reason: diagnosticCode('reason', route.reason),
        flapping: route.flapping === true,
        ...diagnosticNumbers(route, ['attempt', 'relayCount', 'candidateCount', 'sampleAgeMs', 'rttMs', 'goodputBps',
          'queueMs', 'handshakeMs', 'bytesReceived', 'bytesSent']) });
    }
    const source = optString(item.sourceDevice) ?? optString(item.sourceInstanceId) ?? '';
    const target = optString(item.targetDevice) ?? optString(item.targetInstanceId) ?? '';
    entries.push({
      ...(routes.length ? { routes } : {}),
      callId,
      operation,
      sourceDevice: devices?.get(source) || source,
      targetDevice: devices?.get(target) || target,
      transport: VALID_TRAFFIC_TRANSPORT.has(rawTransport) ? (rawTransport as SwarmTransportKind) : 'unknown',
      status: normalizedStatus,
      reason: optString(item.reason) ?? optString(item.selectionReason),
      bytesSent: optNumber(item.bytesSent),
      bytesReceived: optNumber(item.bytesReceived),
      retransmits: optNumber(item.retransmits),
      firstByteMs: optNumber(item.firstByteMs),
      durationMs: optNumber(item.durationMs),
      startedAt: optNumber(item.startedAt),
      detail: Object.keys(detail).length > 0 ? detail : undefined,
    });
  }

  let summary: SwarmTrafficSummary | undefined;
  if (hasExplicitSummary) {
    summary = {
      activeStreams: optNumber(summaryRaw.activeStreams),
      bytesSent: optNumber(summaryRaw.bytesSent),
      bytesReceived: optNumber(summaryRaw.bytesReceived),
      retransmits: optNumber(summaryRaw.retransmits),
    };
  } else if (entries.length > 0) {
    summary = {
      activeStreams: entries.filter(e => e.status === 'active').length,
      bytesSent: entries.reduce((acc, e) => acc + (e.bytesSent ?? 0), 0),
      bytesReceived: entries.reduce((acc, e) => acc + (e.bytesReceived ?? 0), 0),
    };
  }

  return { summary, entries, ...(timeline.length ? { timeline } : {}) };
}

/**
 * Merge authoritative monitor `/api/yuri/swarm/traffic` snapshot with
 * `/api/yuri/swarm/provider/traffic` details so provider-specific routing/HTTP metadata
 * is preserved without losing monitor summary counters or non-provider entries.
 */
export function mergeSwarmTrafficSnapshots(
  primary: SwarmTrafficSnapshot | null,
  provider: SwarmTrafficSnapshot | null,
): SwarmTrafficSnapshot | null {
  if (!primary) return provider;
  if (!provider || provider.entries.length === 0) return primary;

  const providerByCallId = new Map<string, SwarmTrafficEntry>();
  for (const entry of provider.entries) {
    providerByCallId.set(entry.callId, entry);
  }

  const seenCallIds = new Set<string>();
  const mergedEntries: SwarmTrafficEntry[] = primary.entries.map(entry => {
    seenCallIds.add(entry.callId);
    const extra = providerByCallId.get(entry.callId);
    if (!extra) return entry;
    const detail =
      entry.detail || extra.detail
        ? { ...(extra.detail ?? {}), ...(entry.detail ?? {}) }
        : undefined;
    return {
      ...entry,
      reason: entry.reason ?? extra.reason,
      bytesSent: entry.bytesSent ?? extra.bytesSent,
      bytesReceived: entry.bytesReceived ?? extra.bytesReceived,
      firstByteMs: entry.firstByteMs ?? extra.firstByteMs,
      durationMs: entry.durationMs ?? extra.durationMs,
      startedAt: entry.startedAt ?? extra.startedAt,
      detail,
    };
  });

  for (const extra of provider.entries) {
    if (!seenCallIds.has(extra.callId)) {
      mergedEntries.push(extra);
    }
  }

  return {
    timeline: primary.timeline,
    summary: primary.summary ?? provider.summary,
    entries: mergedEntries,
  };
}

export function parseSwarmSyncStatus(value: unknown): SwarmSyncStatus {
  const raw = settingsObject(value);
  const rawState = text(raw.state);
  const hostedRaw = asRecord(raw.hosted);
  const scopes: SwarmSyncScopeStatus[] = [];
  for (const item of rowArray(raw.scopes)) {
    const scope = optString(item.scope);
    if (!scope) continue;
    const scState = text(item.state);
    const rawVec = asRecord(item.vector);
    const vector: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawVec)) {
      if (typeof v === 'number' && Number.isFinite(v)) vector[k] = v;
    }
    scopes.push({
      scope,
      label: optString(item.label),
      state: VALID_SCOPE_STATE.has(scState) ? (scState as SwarmSyncScopeStatus['state']) : 'pending',
      appliedEntries: optNumber(item.appliedEntries),
      totalEntries: optNumber(item.totalEntries),
      remainingBytes: optNumber(item.remainingBytes),
      vector: Object.keys(vector).length > 0 ? vector : undefined,
      lastSyncedAt: optNumber(item.lastSyncedAt),
      reason: optString(item.reason),
    });
  }
  return {
    state: VALID_SYNC_STATE.has(rawState) ? (rawState as SwarmSyncStatus['state']) : 'idle',
    paused: raw.paused === true || rawState === 'paused',
    ...(typeof raw.mirrorReady === 'boolean' ? { mirrorReady: raw.mirrorReady } : {}),
    hosted: {
      enabled: hostedRaw.enabled === true,
      confirmed: hostedRaw.confirmed === true,
      estimatedBytes: optNumber(hostedRaw.estimatedBytes),
      hostedScopes: stringList(hostedRaw.hostedScopes),
    },
    allowRelayTransit: raw.allowRelayTransit !== false,
    lastSyncedAt: optNumber(raw.lastSyncedAt),
    missingSources: stringList(raw.missingSources),
    scopes,
  };
}

function parseSyncTriggerResult(value: unknown): SwarmSyncTriggerResult {
  const raw = settingsObject(value);
  const s = text(raw.state);
  const state: SwarmSyncTriggerResult['state'] =
    s === 'synced' || s === 'partial' || s === 'offline' ? s : 'unknown';
  return {
    state,
    ...(typeof raw.mirrorReady === 'boolean' ? { mirrorReady: raw.mirrorReady } : {}),
    peersAttempted: Math.max(0, Math.floor(optNumber(raw.peersAttempted) ?? 0)),
    peersSucceeded: Math.max(0, Math.floor(optNumber(raw.peersSucceeded) ?? 0)),
    peersSkippedUnauthorized: Math.max(0, Math.floor(optNumber(raw.peersSkippedUnauthorized) ?? 0)),
    pushedOps: Math.max(0, Math.floor(optNumber(raw.pushedOps) ?? 0)),
    pulledOps: Math.max(0, Math.floor(optNumber(raw.pulledOps) ?? 0)),
    gaps: Math.max(0, Math.floor(optNumber(raw.gaps) ?? 0)),
  };
}

export function isSwarmMirrorJoining(
  sync: SwarmSyncStatus | null,
  lastTrigger: SwarmSyncTriggerResult | null,
  statusMirrorReady?: boolean,
): boolean {
  if (sync && sync.mirrorReady !== undefined) return sync.mirrorReady === false;
  if (lastTrigger && lastTrigger.mirrorReady !== undefined) return lastTrigger.mirrorReady === false;
  return statusMirrorReady === false;
}

export function deriveSwarmSyncDisplay(
  sync: SwarmSyncStatus | null,
  lastTrigger: SwarmSyncTriggerResult | null,
  statusMirrorReady?: boolean,
): SwarmSyncDisplay {
  const mirrorJoining = isSwarmMirrorJoining(sync, lastTrigger, statusMirrorReady);
  if (sync) {
    const hasError = sync.scopes.some(s => s.state === 'error');
    const hasSyncing = sync.scopes.some(s => s.state === 'syncing');
    const hasIncompleteScope = sync.scopes.some(s => s.state === 'pending' || s.state === 'stale');
    const hasMissingSources = sync.missingSources.length > 0;
    const superseded = sync.mirrorReady === true && lastTrigger?.mirrorReady === false;
    const triggerOffline = !superseded && lastTrigger?.state === 'offline';
    const triggerIncomplete =
      !superseded && lastTrigger !== null &&
      (lastTrigger.state === 'partial' || lastTrigger.state === 'unknown' || lastTrigger.gaps > 0);

    if (sync.paused || sync.state === 'paused') {
      return {
        labelKey: 'settings.swarm.sync.state.paused',
        descriptionKey: mirrorJoining ? 'settings.swarm.sync.joinDescription' : undefined,
        tone: 'neutral',
      };
    }
    if (sync.state === 'offline' || sync.state === 'unavailable' || triggerOffline) {
      return {
        labelKey: 'settings.swarm.sync.state.offline',
        descriptionKey: mirrorJoining ? 'settings.swarm.sync.joinWaiting' : undefined,
        tone: 'warn',
      };
    }
    if (hasError) {
      return {
        labelKey: 'settings.swarm.sync.scope.error',
        descriptionKey: mirrorJoining ? 'settings.swarm.sync.joinDescription' : undefined,
        tone: 'warn',
      };
    }
    if (mirrorJoining) {
      return {
        labelKey: 'settings.swarm.sync.joining',
        descriptionKey: hasMissingSources ? 'settings.swarm.sync.joinWaiting' : 'settings.swarm.sync.joinDescription',
        tone: 'warn',
      };
    }
    if (sync.state === 'syncing' || hasSyncing) {
      return { labelKey: 'settings.swarm.sync.state.syncing', tone: 'warn' };
    }
    if (hasIncompleteScope || hasMissingSources || triggerIncomplete) {
      return { labelKey: 'settings.swarm.sync.incomplete', tone: 'warn' };
    }
    return { labelKey: 'settings.swarm.sync.state.idle', tone: 'online' };
  }
  if (lastTrigger) {
    if (lastTrigger.state === 'offline') {
      return {
        labelKey: 'settings.swarm.sync.state.offline',
        descriptionKey: mirrorJoining ? 'settings.swarm.sync.joinWaiting' : undefined,
        tone: 'warn',
      };
    }
    if (mirrorJoining) {
      return {
        labelKey: 'settings.swarm.sync.joining',
        descriptionKey: 'settings.swarm.sync.joinDescription',
        tone: 'warn',
      };
    }
    if (lastTrigger.state === 'synced' && lastTrigger.gaps === 0) {
      return { labelKey: 'settings.swarm.sync.state.idle', tone: 'online' };
    }
    return { labelKey: 'settings.swarm.sync.incomplete', tone: 'warn' };
  }
  if (mirrorJoining) {
    return {
      labelKey: 'settings.swarm.sync.joining',
      descriptionKey: 'settings.swarm.sync.joinDescription',
      tone: 'warn',
    };
  }
  return { labelKey: 'settings.swarm.sync.incomplete', tone: 'neutral' };
}

export function classifySwarmSyncTriggerFeedback(
  result: SwarmSyncTriggerResult,
  sync: SwarmSyncStatus | null,
  statusMirrorReady?: boolean,
): SwarmSyncTriggerFeedback {
  const mirrorJoining = isSwarmMirrorJoining(sync, result, statusMirrorReady);
  const hasScopeError = sync !== null && sync.scopes.some(s => s.state === 'error');
  const hasIncomplete =
    result.state !== 'synced' ||
    result.gaps > 0 ||
    (sync !== null && (sync.missingSources.length > 0 || sync.scopes.some(s => s.state !== 'synced')));

  if (sync?.paused || sync?.state === 'paused') {
    return { kind: 'error', key: 'settings.swarm.sync.state.paused' };
  }
  if (result.state === 'offline' || sync?.state === 'offline') {
    return {
      kind: 'error',
      key: mirrorJoining ? 'settings.swarm.sync.joinWaiting' : 'settings.swarm.sync.state.offline',
    };
  }
  if (hasScopeError) {
    return { kind: 'error', key: 'settings.swarm.sync.incomplete' };
  }
  if (mirrorJoining) {
    return {
      kind: 'notice',
      key: (sync?.missingSources.length ?? 0) > 0
        ? 'settings.swarm.sync.joinWaiting'
        : 'settings.swarm.sync.joinDescription',
    };
  }
  if (hasIncomplete) {
    return { kind: 'error', key: 'settings.swarm.sync.incomplete' };
  }
  return { kind: 'notice', key: 'settings.swarm.sync.triggeredToast' };
}

export function parseSwarmConfigSnapshot(value: unknown): SwarmConfigSnapshot {
  const raw = settingsObject(value);
  const statusRaw = isPlainObject(raw.status) ? raw.status : raw;
  const rawState = text(statusRaw.state);
  const normalizedState: SwarmConfigSyncState =
    rawState === 'applied'
      ? 'synced'
      : rawState === 'syncing'
        ? 'applying'
        : rawState === 'error'
          ? 'degraded'
          : VALID_CONFIG_STATE.has(rawState)
            ? (rawState as SwarmConfigSyncState)
            : 'synced';

  const doc = isPlainObject(raw.config)
    ? raw.config
    : typeof raw.content === 'string'
      ? (parseJsoncObject(raw.content) ?? emptySharedConfigDoc())
      : emptySharedConfigDoc();

  const content =
    typeof raw.content === 'string'
      ? raw.content
      : `${JSON.stringify(doc, null, 2)}\n`;

  const conflicts: SwarmConfigConflict[] = [];
  for (const item of rowArray(raw.conflicts ?? statusRaw.conflicts)) {
    const key = optString(item.key) ?? optString(item.path) ?? optString(item.id);
    if (!key) continue;
    conflicts.push({
      key,
      section: optString(item.section) ?? key.split('.')[0] ?? 'shared',
      reason: optString(item.reason),
    });
  }

  const lastErrorRaw = asRecord(statusRaw.lastError);
  const lastError = optString(lastErrorRaw.message) ?? optString(statusRaw.lastError);

  return {
    fileName: optString(raw.fileName) ?? 'yuri.jsonc',
    document: doc,
    content,
    desiredRevision: optString(raw.desiredRevision) ?? optString(statusRaw.desiredRevision),
    appliedRevision: optString(raw.appliedRevision) ?? optString(statusRaw.appliedRevision),
    state: normalizedState,
    reason: optString(statusRaw.reason) ?? optString(raw.reason),
    pendingRebuild: statusRaw.pendingRebuild === true,
    lastError,
    servingInstances: stringList(statusRaw.servingInstances ?? raw.servingInstances),
    conflicts,
  };
}

export function parseSwarmConfigProviders(value: unknown): SwarmProviderBinding[] {
  const raw = settingsObject(value);
  const out: SwarmProviderBinding[] = [];
  for (const item of rowArray(raw.providers)) {
    const providerId = optString(item.providerId);
    const baseURL = optString(item.baseURL);
    if (!providerId || !baseURL) continue;
    const apiKeyRaw = asRecord(item.apiKey);
    const secretRef = optString(item.secretRef) ?? optString(apiKeyRaw.secretRef) ?? null;
    out.push({
      providerId,
      baseURL,
      secretRef,
      credentialVersion: Math.max(0, Math.floor(optNumber(item.credentialVersion) ?? 0)),
      bindingRevision: text(item.bindingRevision),
      bindingHash: text(item.bindingHash),
      enabled: item.enabled !== false,
      suspended: item.suspended === true,
      localAuthorized: item.localAuthorized === true,
    });
  }
  return out;
}

export function parseSwarmConfigSecrets(value: unknown): SwarmSecretMetadata[] {
  const raw = settingsObject(value);
  const out: SwarmSecretMetadata[] = [];
  const seen = new Set<string>();
  for (const item of rowArray(raw.secrets)) {
    const secretRef = optString(item.secretRef);
    if (!secretRef || seen.has(secretRef)) continue;
    seen.add(secretRef);
    out.push({
      secretRef,
      purpose: optString(item.purpose) ?? 'provider',
      credentialVersion: Math.max(0, Math.floor(optNumber(item.credentialVersion) ?? 0)),
      hasLocalValue: item.hasLocalValue === true,
      authorizedDevices: stringList(item.authorizedDevices),
      bindingHash: optString(item.bindingHash),
      updatedAt: optNumber(item.updatedAt),
    });
  }
  return out;
}

/**
 * Combine declared Provider bindings (from GET /config/providers) with local secret metadata
 * (from GET /config/secrets) keyed by secretRef. Never includes or accepts plaintext secret display.
 */
export function buildSwarmProviderSecretEntries(
  providers: readonly SwarmProviderBinding[],
  secrets: readonly SwarmSecretMetadata[],
): SwarmProviderSecretEntry[] {
  const byRef = new Map<
    string,
    {
      secretRef: string;
      providerIds: string[];
      baseURL?: string;
      bindingHash?: string;
      credentialVersion: number;
      hasLocalValue: boolean;
      authorizedDevices: readonly string[];
    }
  >();

  for (const secret of secrets) {
    byRef.set(secret.secretRef, {
      secretRef: secret.secretRef,
      providerIds: [],
      bindingHash: secret.bindingHash,
      credentialVersion: secret.credentialVersion,
      hasLocalValue: secret.hasLocalValue,
      authorizedDevices: secret.authorizedDevices,
    });
  }

  for (const provider of providers) {
    if (!provider.secretRef) continue;
    const existing = byRef.get(provider.secretRef);
    if (existing) {
      if (!existing.providerIds.includes(provider.providerId)) {
        existing.providerIds.push(provider.providerId);
      }
      if (!existing.baseURL) existing.baseURL = provider.baseURL;
      if (provider.bindingHash) existing.bindingHash = provider.bindingHash;
      if (provider.credentialVersion > existing.credentialVersion) {
        existing.credentialVersion = provider.credentialVersion;
      }
    } else {
      byRef.set(provider.secretRef, {
        secretRef: provider.secretRef,
        providerIds: [provider.providerId],
        baseURL: provider.baseURL,
        bindingHash: provider.bindingHash || undefined,
        credentialVersion: provider.credentialVersion,
        hasLocalValue: false,
        authorizedDevices: [],
      });
    }
  }

  return [...byRef.values()].sort((a, b) => a.secretRef.localeCompare(b.secretRef));
}

export function parseSwarmImportPreview(value: unknown): SwarmImportPreview {
  const raw = settingsObject(value);
  const items: SwarmImportItem[] = [];
  for (const item of rowArray(raw.items)) {
    const id = optString(item.id);
    const kind = text(item.kind) || text(item.category);
    if (!id || !VALID_IMPORT_CATEGORY.has(kind)) continue;
    const stripped = stringList(item.strippedSecretFields);
    const name = optString(item.name) ?? id.replace(/^native:[^:]+:/, '');
    const sourcePath = optString(item.sourcePath);
    const summary = optString(item.summary) ?? sourcePath;
    items.push({
      id,
      category: kind as SwarmImportItem['category'],
      name,
      summary,
      stripsCredentials: item.stripsCredentials === true || stripped.length > 0,
      conflict: item.conflict === true || Boolean(optString(item.duplicateOf)),
      warnings: stringList(item.warnings),
    });
  }
  const sourceFiles = stringList(raw.sourceFiles);
  if (sourceFiles.length === 0 && optString(raw.sourceFile)) {
    sourceFiles.push(optString(raw.sourceFile)!);
  }
  return {
    available: raw.available !== false,
    sourceFiles,
    items,
  };
}

export function formatSwarmBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

export function parseSwarmLoginLink(raw: string): TandemLogin | null {
  return parseTandemLogin(raw.trim());
}

export function formatSwarmLoginLink(ticket: Pick<SwarmLoginTicket, 'issuerId' | 'ticket'>): string {
  return formatTandemLogin({ issuerId: ticket.issuerId, ticket: ticket.ticket });
}

export function isSwarmLoginTicketExpired(
  ticket: Pick<SwarmLoginTicket, 'expiresAt'> | null | undefined,
  now = Date.now(),
): boolean {
  if (!ticket || !Number.isFinite(ticket.expiresAt)) return true;
  return ticket.expiresAt <= now;
}

export function formatSwarmLoginRemaining(expiresAt: number, now = Date.now()): string {
  const remainingSec = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const minutes = Math.floor(remainingSec / 60);
  const seconds = remainingSec % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function shortSwarmIssuerFingerprint(issuerId: string): string {
  const clean = issuerId.trim();
  if (clean.length <= 16) return clean;
  return `${clean.slice(0, 8)}…${clean.slice(-8)}`;
}

export type SwarmLoginErrorKind = 'already_signed_in' | 'invalid' | 'directory' | 'linkExpired' | 'unavailable' | 'other';

export function classifySwarmLoginError(error: unknown): SwarmLoginErrorKind {
  const row = asRecord(error);
  const nested = asRecord(row.error);
  const code = (optString(nested.code) ?? optString(row.code) ?? '').toLowerCase();
  const status = optNumber(row.status);
  if (code === 'already_signed_in') return 'already_signed_in';
  if (code === 'issuer_mismatch' || code === 'invalid_profile' || code === 'untrusted_issuer') return 'directory';
  if (code === 'ticket_expired' || code === 'expired') return 'linkExpired';
  if (
    code === 'invalid_ticket' ||
    code === 'invalid_argument' ||
    code === 'denied' ||
    code === 'ticket_invalid' ||
    code === 'ticket_used' ||
    status === 400 ||
    status === 403 ||
    status === 410
  ) {
    return 'invalid';
  }
  if (isSwarmUnavailableError(error) || code === 'unsupported') return 'unavailable';
  return 'other';
}

export function sanitizeSwarmLoginErrorMessage(error: unknown): string {
  const msg = extractSwarmErrorMessage(error);
  if (!msg) return '';
  return msg
    .replace(/yuri:\/\/login\?[^\s'"]+/gi, '[redacted]')
    .replace(/\b[0-9a-f]{64}\b/gi, '[redacted]')
    .trim();
}

export function swarmTabForTarget(target?: string): SwarmTab | null {
  if (!target) return null;
  if (target === 'swarm.account' || target === 'swarm.devices' || target === 'swarm.invite' || target === 'swarm.login') {
    return 'account';
  }
  if (target === 'swarm.services' || target === 'swarm.traffic') return 'services';
  if (target === 'swarm.sync') return 'sync';
  if (target === 'swarm.config') return 'config';
  return null;
}

function nextOperationId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now()}-${rand}`;
}

function initialSwarmState(): SwarmSettingsState {
  return {
    statusPhase: 'idle',
    status: null,
    statusError: '',
    pendingRequests: [],
    recoveryCredentials: null,
    loginTicket: null,
    pendingJoinRequest: null,
    lastSignInOutcome: null,
    servicesPhase: 'idle',
    services: [],
    trafficPhase: 'idle',
    traffic: null,
    syncPhase: 'idle',
    sync: null,
    lastSyncTrigger: null,
    configPhase: 'idle',
    config: null,
    configProviders: [],
    configSecrets: [],
    importPhase: 'idle',
    importPreview: null,
    busyAction: null,
  };
}

export function createSwarmSettingsController(deps: SwarmControllerDeps) {
  const transport = createSettingsLaneOwner(deps.request, deps.current);
  let state: SwarmSettingsState = initialSwarmState();
  let changed = deps.changed;
  let owner: SwarmControllerDeps | null = deps;
  let disposed = false;
  let trafficRevision = 0;
  let statusRevision = 0;
  let statusInFlight: Promise<void> | null = null;
  let syncRevision = 0;
  let syncInFlight: Promise<void> | null = null;
  let claimInFlight: Promise<SwarmClaimDecisionResult> | null = null;
  let claimEpoch = 0;
  let cancelPending = false;
  let pendingJoinFromStatus = false;
  let monitorHistory: SwarmTrafficSnapshot | null = null;
  let providerHistory: SwarmTrafficSnapshot | null = null;

  const emit = (patch: Partial<SwarmSettingsState>) => {
    if (disposed) return;
    if (patch.trafficPhase === 'idle') {
      trafficRevision++;
      monitorHistory = providerHistory = null;
    }
    state = { ...state, ...patch };
    changed?.(state);
  };

  const captureLane = (): SettingsRequestLane | null => {
    if (disposed) return null;
    const lane = transport.capture();
    return lane?.current() ? lane : null;
  };

  async function refreshPendingRequests(lane: SettingsRequestLane, connected: boolean, background = false) {
    if (!connected) {
      if (state.pendingRequests.length > 0) emit({ pendingRequests: [] });
      return;
    }
    try {
      const raw = await lane.request('/api/yuri/swarm/account/pending');
      if (!lane.current()) return;
      const next = parseSwarmPendingRequests(raw);
      if (!background || stableSerialize(next) !== stableSerialize(state.pendingRequests)) {
        emit({ pendingRequests: next });
      }
    } catch {
      // A failed refresh does not resolve the previous approvals.
      return;
    }
  }

  async function runRefreshStatus(background: boolean, rev: number, attempt = 0): Promise<void> {
    const lane = captureLane();
    if (!lane) return;
    if (!background && attempt === 0) emit({ statusPhase: 'loading', statusError: '' });
    let parsed: SwarmStatus | null = null;
    try {
      const raw = await lane.request('/api/yuri/swarm/status');
      if (!lane.current() || rev !== statusRevision) return;
      parsed = parseSwarmStatus(raw);
    } catch (error) {
      if (!lane.current() || rev !== statusRevision) return;
      if (optNumber(asRecord(error).status) === 409 && attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 120));
        if (!lane.current() || rev !== statusRevision) return;
        return runRefreshStatus(background, rev, attempt + 1);
      }
      if (background && state.status) return;
      if (!state.status && isSwarmUnavailableError(error)) {
        emit({ statusPhase: 'unavailable', status: null, statusError: '', pendingRequests: [] });
      } else {
        emit({
          statusPhase: 'error',
          statusError: extractSwarmErrorMessage(error) || 'Failed to load swarm status',
        });
      }
      return;
    }
    const previous = state.status?.self;
    const switched = previous && (!parsed.connected || previous.accountId !== parsed.self?.accountId ||
      previous.networkId !== parsed.self?.networkId || previous.issuerId !== parsed.self?.issuerId ||
      previous.deviceId !== parsed.self?.deviceId || previous.instanceId !== parsed.self?.instanceId || previous.appId !== parsed.self?.appId);
    if (switched) transport.replaceLane(owner);

    let nextPendingJoinRequest = switched ? null : state.pendingJoinRequest;
    let nextLastSignInOutcome = switched ? null : state.lastSignInOutcome;
    if (switched) pendingJoinFromStatus = false;

    if (parsed.connected) {
      pendingJoinFromStatus = false;
      nextPendingJoinRequest = null;
      nextLastSignInOutcome = null;
    } else if (parsed.accountState === 'rejected' || parsed.accountState === 'expired') {
      pendingJoinFromStatus = false;
      nextPendingJoinRequest = null;
      nextLastSignInOutcome = parsed.accountState;
    } else if (parsed.accountState === 'revoked') {
      pendingJoinFromStatus = false;
      nextPendingJoinRequest = null;
    } else if (parsed.pendingJoinRequestId) {
      pendingJoinFromStatus = true;
      nextPendingJoinRequest =
        nextPendingJoinRequest?.requestId === parsed.pendingJoinRequestId
          ? nextPendingJoinRequest
          : {
              requestId: parsed.pendingJoinRequestId,
              appId: 'yuri',
              networkId: '',
              deviceIdentity: '',
            };
      nextLastSignInOutcome = null;
    } else if (parsed.accountState === 'pending') {
      pendingJoinFromStatus = true;
      nextLastSignInOutcome = null;
    } else if (pendingJoinFromStatus) {
      pendingJoinFromStatus = false;
      nextPendingJoinRequest = null;
    }

    const nextStatusPhase: SwarmSectionPhase = parsed.available ? 'ready' : 'unavailable';
    const nextStatusError = parsed.available ? '' : (parsed.reason ?? '');
    const nextLoginTicket =
      switched || !parsed.connected || state.status?.membershipEpoch !== parsed.membershipEpoch
        ? null
        : state.loginTicket;

    if (switched) {
      emit({
        ...initialSwarmState(),
        statusPhase: nextStatusPhase,
        status: parsed,
        statusError: nextStatusError,
        loginTicket: null,
        pendingJoinRequest: nextPendingJoinRequest,
        lastSignInOutcome: nextLastSignInOutcome,
      });
    } else {
      const hasChanges =
        !background ||
        state.statusPhase !== nextStatusPhase ||
        state.statusError !== nextStatusError ||
        state.loginTicket !== nextLoginTicket ||
        state.lastSignInOutcome !== nextLastSignInOutcome ||
        stableSerialize(state.pendingJoinRequest) !== stableSerialize(nextPendingJoinRequest) ||
        stableSerialize(state.status) !== stableSerialize(parsed);
      if (hasChanges) {
        emit({
          statusPhase: nextStatusPhase,
          status: parsed,
          statusError: nextStatusError,
          loginTicket: nextLoginTicket,
          pendingJoinRequest: nextPendingJoinRequest,
          lastSignInOutcome: nextLastSignInOutcome,
        });
      }
    }
    const current = switched ? captureLane() : lane;
    if (current) await refreshPendingRequests(current, parsed.connected, background);
  }

  async function refreshStatus(options?: { background?: boolean }) {
    const background = options?.background === true;
    if (background && statusInFlight) return statusInFlight;
    const rev = ++statusRevision;
    const flight = runRefreshStatus(background, rev).finally(() => {
      if (statusInFlight === flight) statusInFlight = null;
    });
    statusInFlight = flight;
    return flight;
  }

  async function refreshServices() {
    const lane = captureLane();
    if (!lane) return;
    emit({ servicesPhase: 'loading' });
    try {
      const raw = await lane.request('/api/yuri/swarm/services');
      if (!lane.current()) return;
      emit({ servicesPhase: 'ready', services: parseSwarmServices(raw) });
    } catch (error) {
      if (!lane.current()) return;
      if (isSwarmUnavailableError(error)) {
        if (state.status?.available && state.status.connected) {
          emit({ servicesPhase: 'ready', services: deriveServicesFromStatus(state.status) });
        } else {
          emit({ servicesPhase: 'unavailable', services: [] });
        }
      } else {
        emit({ servicesPhase: 'error' });
      }
    }
  }

  async function refreshTraffic(background = false) {
    const lane = captureLane();
    if (!lane) return;
    const revision = ++trafficRevision;
    if (!background) emit({ trafficPhase: 'loading' });

    const devices = new Map(state.status?.devices.map(device => [device.deviceId, device.name] as const));
    const [monitorRes, providerRes] = await Promise.allSettled([
      lane.request('/api/yuri/swarm/traffic?local=1').then(raw => parseSwarmTraffic(raw, devices)),
      lane.request('/api/yuri/swarm/provider/traffic').then(parseSwarmTraffic),
    ]);
    if (!lane.current() || revision !== trafficRevision) return;
    const denied = (result: PromiseSettledResult<SwarmTrafficSnapshot>) => result.status === 'rejected' &&
      [401, 403].includes(Number(asRecord(result.reason).status));
    if (denied(monitorRes)) {
      monitorHistory = providerHistory = null;
      emit({ trafficPhase: 'unavailable', traffic: null });
      return;
    }
    if (denied(providerRes)) providerHistory = null;
    if (monitorRes.status === 'fulfilled') monitorHistory = monitorRes.value;
    if (providerRes.status === 'fulfilled') providerHistory = providerRes.value;

    const monitorUnavailable =
      monitorRes.status === 'rejected' && isSwarmUnavailableError(monitorRes.reason);
    const providerUnavailable =
      providerRes.status === 'rejected' && isSwarmUnavailableError(providerRes.reason);
    const unsupported = (result: PromiseSettledResult<SwarmTrafficSnapshot>) =>
      result.status === 'rejected' && [404, 501].includes(Number(asRecord(result.reason).status));
    const partial = (monitorRes.status === 'rejected' && (monitorHistory || !unsupported(monitorRes))) ||
      (providerRes.status === 'rejected' && (providerHistory || !unsupported(providerRes)));
    emit({
      trafficPhase: monitorUnavailable && providerUnavailable ? 'unavailable' : partial ? 'error' : 'ready',
      traffic: mergeSwarmTrafficSnapshots(monitorHistory, providerHistory),
    });
  }

  async function copyDiagnostics(write: (text: string) => Promise<unknown>, nativeOnly = false) {
    return withAction('traffic:export', async lane => {
      const raw = nativeOnly ? { schema: diagnosticSchema, timeline: [], ...monitorHistory } :
        settingsObject(await lane.request('/api/yuri/swarm/traffic?export=1'));
      if (!lane.current() || disposed) return false;
      // Older gateways ignore the query and return owner-only device names and call metadata.
      if (raw.schema !== diagnosticSchema || !Array.isArray(raw.timeline) || !Array.isArray(raw.entries)) {
        throw new Error('diagnostics_unavailable');
      }
      await write(portableDiagnostics(raw));
      return lane.current();
    });
  }

  async function refreshSync(background = false) {
    if (background && syncInFlight) return syncInFlight;
    const lane = captureLane();
    if (!lane) return;
    const rev = ++syncRevision;
    if (!background) emit({ syncPhase: 'loading' });
    const flight = (async () => {
      try {
        const raw = await lane.request('/api/yuri/swarm/sync/status');
        if (!lane.current() || rev !== syncRevision) return;
        const parsed = parseSwarmSyncStatus(raw);
        const nextPhase: SwarmSectionPhase = parsed.state === 'unavailable' ? 'unavailable' : 'ready';
        if (!background || state.syncPhase !== nextPhase || stableSerialize(state.sync) !== stableSerialize(parsed)) {
          emit({ syncPhase: nextPhase, sync: parsed });
        }
        if (parsed.mirrorReady !== undefined && state.status && state.status.mirrorReady !== parsed.mirrorReady) {
          void refreshStatus({ background: true });
        }
      } catch (error) {
        if (!lane.current() || rev !== syncRevision) return;
        if (background && state.sync) return;
        emit({ syncPhase: isSwarmUnavailableError(error) ? 'unavailable' : 'error', sync: null });
      }
    })().finally(() => {
      if (syncInFlight === flight) syncInFlight = null;
    });
    syncInFlight = flight;
    return flight;
  }

  async function refreshConfigSecrets(lane: SettingsRequestLane) {
    const [providersRes, secretsRes] = await Promise.allSettled([
      lane.request('/api/yuri/swarm/config/providers'),
      lane.request('/api/yuri/swarm/config/secrets'),
    ]);
    if (!lane.current()) return;
    emit({
      ...(providersRes.status === 'fulfilled'
        ? { configProviders: parseSwarmConfigProviders(providersRes.value) }
        : {}),
      ...(secretsRes.status === 'fulfilled'
        ? { configSecrets: parseSwarmConfigSecrets(secretsRes.value) }
        : {}),
    });
  }

  async function refreshConfig() {
    const lane = captureLane();
    if (!lane) return;
    emit({ configPhase: 'loading' });
    try {
      const raw = await lane.request('/api/yuri/swarm/config');
      if (!lane.current()) return;
      const parsed = parseSwarmConfigSnapshot(raw);
      emit({ configPhase: parsed.state === 'unavailable' ? 'unavailable' : 'ready', config: parsed });
      if (parsed.state !== 'unavailable') {
        await refreshConfigSecrets(lane);
      }
      return;
    } catch (error) {
      if (!lane.current()) return;
      if (!isSwarmUnavailableError(error)) {
        emit({ configPhase: 'error' });
        return;
      }
    }
    try {
      const raw = await lane.request('/api/yuri/swarm/config/status');
      if (!lane.current()) return;
      const parsed = parseSwarmConfigSnapshot(raw);
      emit({ configPhase: parsed.state === 'unavailable' ? 'unavailable' : 'ready', config: parsed });
      if (parsed.state !== 'unavailable') {
        await refreshConfigSecrets(lane);
      }
    } catch (error) {
      if (!lane.current()) return;
      emit({
        configPhase: isSwarmUnavailableError(error) ? 'unavailable' : 'error',
        config: null,
        configProviders: [],
        configSecrets: [],
      });
    }
  }

  async function refreshSection(tab: SwarmTab) {
    if (tab === 'account') return refreshStatus();
    if (!state.status?.connected) return;
    if (tab === 'config') return refreshConfig();
    if (tab === 'sync') return refreshSync();
    if (state.servicesPhase === 'idle') emit({ servicesPhase: 'ready', services: deriveServicesFromStatus(state.status) });
    await refreshTraffic();
  }

  const refreshAll = refreshStatus;

  async function withAction<T>(actionId: string, work: (lane: SettingsRequestLane) => Promise<T>): Promise<T> {
    if (state.busyAction) throw new Error('ACTION_IN_PROGRESS');
    const lane = captureLane();
    if (!lane) throw new Error('Runtime changed');
    emit({ busyAction: actionId });
    try {
      return await work(lane);
    } finally {
      if (state.busyAction === actionId) emit({ busyAction: null });
    }
  }

  async function register(input: SwarmRegisterInput | { trial: true; directoryUrl?: string }): Promise<SwarmRegisterResult> {
    const trial = 'trial' in input;
    const accountId = trial ? '' : input.accountId.trim();
    if (!trial && !accountId) throw new Error('ACCOUNT_ID_REQUIRED');
    const body: Record<string, unknown> = trial ? { trial: true } : { accountId };
    if (trial && input.directoryUrl) body.directoryUrl = input.directoryUrl;
    if (!trial && input.displayName?.trim()) body.displayName = input.displayName.trim();

    const result = await withAction('account:register', async lane => {
      const raw = settingsObject(await lane.request('/api/yuri/swarm/account/register', 'POST', body));
      const self = parseIdentity(raw.self);
      const networkId = optString(raw.networkId) ?? self?.networkId ?? '';
      const accountRecoveryKey = optString(raw.accountRecoveryKey) ?? '';
      const enrollment = trial && self ? formatTandemEnrollment({ ...self, directoryUrl: text(raw.directoryUrl) }) : undefined;
      if (trial && (!enrollment || !accountRecoveryKey || raw.state !== 'active')) throw new Error('INVALID_ENROLLMENT');
      const membershipEpoch = Math.max(0, Math.floor(optNumber(raw.membershipEpoch) ?? 1));
      if (lane.current() && accountRecoveryKey) {
        emit({
          recoveryCredentials: {
            ...(enrollment ? { enrollment } : {}),
            accountId: self?.accountId || accountId,
            networkId,
            accountRecoveryKey,
            membershipEpoch,
          },
          pendingJoinRequest: null,
          lastSignInOutcome: null,
        });
      }
      return {
        state: 'active' as const,
        self,
        membershipEpoch,
        networkId,
        accountRecoveryKey,
      };
    });
    await refreshAll();
    return result;
  }

  function acknowledgeRecoveryCredentials() {
    emit({ recoveryCredentials: null });
  }

  async function signIn(input: SwarmSignInInput | TandemEnrollment): Promise<SwarmSignInResult> {
    const accountId = input.accountId.trim();
    if (!accountId) throw new Error('ACCOUNT_ID_REQUIRED');
    const networkId = input.networkId.trim();
    if (!networkId) throw new Error('NETWORK_ID_REQUIRED');
    const body: Record<string, unknown> = { accountId, networkId };
    if ('directoryUrl' in input) {
      body.directoryUrl = input.directoryUrl;
      body.issuerId = input.issuerId;
    } else if (input.displayName?.trim()) body.displayName = input.displayName.trim();

    const result = await withAction('account:signIn', async lane => {
      const raw = settingsObject(await lane.request('/api/yuri/swarm/account/signIn', 'POST', body));
      const rawState = text(raw.state);
      const nextState: SwarmAccountState = VALID_ACCOUNT_STATES.has(rawState)
        ? (rawState as SwarmAccountState)
        : 'pending';
      const joinRequest = parseJoinRequest(raw.joinRequest);
      const self = parseIdentity(raw.self);
      const membershipEpoch = optNumber(raw.membershipEpoch);
      if (lane.current()) {
        if (nextState === 'pending' && joinRequest) {
          claimEpoch++;
          pendingJoinFromStatus = false;
          emit({ pendingJoinRequest: joinRequest, lastSignInOutcome: null });
        } else if (nextState === 'rejected' || nextState === 'expired') {
          pendingJoinFromStatus = false;
          emit({ pendingJoinRequest: null, lastSignInOutcome: nextState });
        } else if (nextState === 'active') {
          pendingJoinFromStatus = false;
          emit({ pendingJoinRequest: null, lastSignInOutcome: null });
        }
      }
      return { state: nextState, self, membershipEpoch, joinRequest };
    });
    await refreshStatus({ background: state.status !== null });
    return result;
  }

  async function runClaimDecisionRequest(
    lane: SettingsRequestLane,
    id: string,
    myEpoch: number,
  ): Promise<SwarmClaimDecisionResult> {
    const raw = settingsObject(
      await lane.request('/api/yuri/swarm/account/claimDecision', 'POST', { joinRequestId: id }),
    );
    const rawState = text(raw.state);
    const nextState: SwarmAccountState = VALID_ACCOUNT_STATES.has(rawState)
      ? (rawState as SwarmAccountState)
      : 'pending';
    const self = parseIdentity(raw.self);
    const membershipEpoch = optNumber(raw.membershipEpoch);
    if (lane.current() && myEpoch === claimEpoch) {
      if (nextState === 'active') {
        pendingJoinFromStatus = false;
        emit({ pendingJoinRequest: null, lastSignInOutcome: null });
      } else if (nextState === 'rejected' || nextState === 'expired') {
        pendingJoinFromStatus = false;
        emit({ pendingJoinRequest: null, lastSignInOutcome: nextState });
      }
    }
    return { state: nextState, self, membershipEpoch };
  }

  async function claimDecision(
    joinRequestId?: string,
    options?: { background?: boolean },
  ): Promise<SwarmClaimDecisionResult> {
    const background = options?.background === true;
    const id = (joinRequestId ?? state.pendingJoinRequest?.requestId ?? state.status?.pendingJoinRequestId ?? '').trim();
    if (!id) throw new Error('JOIN_REQUEST_ID_REQUIRED');

    if (background) {
      if (state.busyAction !== null || cancelPending) {
        return { state: 'pending' };
      }
      if (claimInFlight) return claimInFlight;
      const lane = captureLane();
      if (!lane) return { state: 'pending' };
      const myEpoch = claimEpoch;
      const flight = runClaimDecisionRequest(lane, id, myEpoch).finally(() => {
        if (claimInFlight === flight) claimInFlight = null;
      });
      claimInFlight = flight;
      const result = await flight;
      if (result.state === 'active' && !cancelPending && myEpoch === claimEpoch && lane.current()) {
        await refreshStatus({ background: true });
      }
      return result;
    }

    const result = await withAction('account:claimDecision', async lane => {
      if (claimInFlight) {
        const settled = await claimInFlight.catch(() => null);
        if (!lane.current()) throw new Error('Runtime changed');
        if (settled && settled.state !== 'pending') return settled;
      }
      const myEpoch = claimEpoch;
      const flight = runClaimDecisionRequest(lane, id, myEpoch).finally(() => {
        if (claimInFlight === flight) claimInFlight = null;
      });
      claimInFlight = flight;
      return await flight;
    });
    if (result.state === 'active') {
      await refreshAll();
    }
    return result;
  }

  async function cancelJoin(joinRequestId?: string): Promise<void> {
    const id = (joinRequestId ?? state.pendingJoinRequest?.requestId ?? state.status?.pendingJoinRequestId ?? '').trim();
    if (!id) throw new Error('JOIN_REQUEST_ID_REQUIRED');
    let shouldRefresh = false;
    await withAction('account:cancelJoin', async lane => {
      cancelPending = true;
      try {
        const inFlight = claimInFlight;
        if (inFlight) {
          const settled = await inFlight.catch(() => null);
          if (!lane.current()) return;
          if (settled && (settled.state === 'active' || settled.state === 'rejected' || settled.state === 'expired')) {
            shouldRefresh = true;
            return;
          }
        }
        claimEpoch++;
        await lane.request('/api/yuri/swarm/account/cancelJoin', 'POST', { joinRequestId: id });
        if (lane.current()) {
          pendingJoinFromStatus = false;
          emit({ pendingJoinRequest: null, lastSignInOutcome: null });
          shouldRefresh = true;
        }
      } finally {
        cancelPending = false;
      }
    });
    if (shouldRefresh) {
      await refreshStatus({ background: state.status !== null });
    }
  }

  function clearPendingJoinRequest() {
    pendingJoinFromStatus = false;
    claimEpoch++;
    emit({ pendingJoinRequest: null, lastSignInOutcome: null });
  }

  async function recover(input: SwarmRecoverInput) {
    const accountId = input.accountId.trim();
    if (!accountId) throw new Error('ACCOUNT_ID_REQUIRED');
    const networkId = input.networkId.trim();
    if (!networkId) throw new Error('NETWORK_ID_REQUIRED');
    const accountRecoveryKey = input.accountRecoveryKey.trim();
    if (!accountRecoveryKey) throw new Error('RECOVERY_KEY_REQUIRED');
    if (!Number.isSafeInteger(input.expectedEpoch) || input.expectedEpoch < 0) {
      throw new Error('EXPECTED_EPOCH_REQUIRED');
    }
    const body: Record<string, unknown> = {
      accountId,
      networkId,
      accountRecoveryKey,
      expectedEpoch: input.expectedEpoch,
    };
    if (input.displayName?.trim()) body.displayName = input.displayName.trim();

    await withAction('account:recover', async lane => {
      await recoverSwarmAccount(input.expectedEpoch, expectedEpoch =>
        lane.request('/api/yuri/swarm/account/recover', 'POST', { ...body, expectedEpoch }));
      if (lane.current()) {
        emit({ pendingJoinRequest: null, lastSignInOutcome: null });
      }
    });
    await refreshAll();
  }

  async function createLoginTicket(): Promise<SwarmLoginTicket> {
    return await withAction('account:createLoginTicket', async lane => {
      const raw = settingsObject(await lane.request('/api/yuri/swarm/account/createLoginTicket', 'POST', {}));
      const ticket = optString(raw.ticket) ?? '';
      const issuerId = optString(raw.issuerId) ?? '';
      const expiresAt = optNumber(raw.expiresAt);
      if (!ticket || !issuerId || expiresAt === undefined || expiresAt <= 0) {
        throw Object.assign(new Error('INVALID_LOGIN_TICKET_RESPONSE'), { code: 'invalid_argument' });
      }
      // Validate canonical format without echoing the ticket on failure.
      try {
        formatTandemLogin({ issuerId, ticket });
      } catch {
        throw Object.assign(new Error('INVALID_LOGIN_TICKET_RESPONSE'), { code: 'invalid_argument' });
      }
      const next: SwarmLoginTicket = { ticket, expiresAt, issuerId };
      if (lane.current()) {
        emit({ loginTicket: next });
      }
      return next;
    });
  }

  function clearLoginTicket() {
    emit({ loginTicket: null });
  }

  async function redeemLoginTicket(input: SwarmRedeemLoginTicketInput): Promise<SwarmRedeemLoginTicketResult> {
    const ticket = input.ticket.trim();
    const issuerId = input.issuerId.trim();
    let canonical: TandemLogin | null = null;
    try {
      canonical = parseTandemLogin(formatTandemLogin({ issuerId, ticket }));
    } catch {
      canonical = null;
    }
    if (!canonical) {
      throw Object.assign(new Error('INVALID_LOGIN_LINK'), { code: 'invalid_argument', status: 400 });
    }
    if (state.status?.connected || state.status?.self || state.status?.accountState === 'active' || state.status?.accountState === 'offline') {
      throw Object.assign(new Error('ALREADY_SIGNED_IN'), { code: 'already_signed_in', status: 409 });
    }
    const body: Record<string, unknown> = {
      ticket: canonical.ticket,
      issuerId: canonical.issuerId,
    };
    if (input.displayName?.trim()) body.displayName = input.displayName.trim();

    const result = await withAction('account:redeemLoginTicket', async lane => {
      const raw = settingsObject(await lane.request('/api/yuri/swarm/account/redeemLoginTicket', 'POST', body));
      const rawState = text(raw.state);
      const nextState: SwarmAccountState = VALID_ACCOUNT_STATES.has(rawState)
        ? (rawState as SwarmAccountState)
        : 'pending';
      const joinRequest = parseJoinRequest(raw.joinRequest);
      const self = parseIdentity(raw.self);
      const membershipEpoch = optNumber(raw.membershipEpoch);
      const accountId = optString(raw.accountId) ?? self?.accountId;
      const networkId = optString(raw.networkId) ?? joinRequest?.networkId ?? self?.networkId;
      if (lane.current()) {
        if (nextState === 'pending' && joinRequest) {
          claimEpoch++;
          pendingJoinFromStatus = false;
          emit({ pendingJoinRequest: joinRequest, lastSignInOutcome: null });
        } else if (nextState === 'rejected' || nextState === 'expired') {
          pendingJoinFromStatus = false;
          emit({ pendingJoinRequest: null, lastSignInOutcome: nextState });
        }
      }
      return { state: nextState, accountId, networkId, self, membershipEpoch, joinRequest };
    });
    await refreshStatus({ background: state.status !== null });
    return result;
  }

  async function signOut(confirmRecoveryOrTransfer = true) {
    await withAction('account:signOut', async lane => {
      await lane.request('/api/yuri/swarm/account/signOut', 'POST', {
        confirmRecoveryOrTransfer,
      });
      if (lane.current()) {
        statusRevision++;
        syncRevision++;
        claimEpoch++;
        statusInFlight = null;
        syncInFlight = null;
        claimInFlight = null;
        cancelPending = false;
        pendingJoinFromStatus = false;
        transport.replaceLane(owner);
        emit(initialSwarmState());
      }
    });
    await refreshAll();
  }

  async function approveJoinRequest(joinRequestId: string) {
    const expectedEpoch = state.status?.membershipEpoch ?? 0;
    try {
      await withAction(`approve:${joinRequestId}`, async lane => {
        await lane.request('/api/yuri/swarm/account/approve', 'POST', {
          joinRequestId,
          expectedEpoch,
        });
        if (lane.current()) clearLoginTicket();
      });
      await refreshStatus({ background: state.status !== null });
    } catch (error) {
      if (optNumber(asRecord(error).status) === 409) {
        void refreshStatus({ background: state.status !== null });
      }
      throw error;
    }
  }

  async function rejectJoinRequest(joinRequestId: string) {
    const expectedEpoch = state.status?.membershipEpoch ?? 0;
    try {
      await withAction(`reject:${joinRequestId}`, async lane => {
        await lane.request('/api/yuri/swarm/account/reject', 'POST', {
          joinRequestId,
          expectedEpoch,
        });
        if (lane.current()) clearLoginTicket();
      });
      await refreshStatus({ background: state.status !== null });
    } catch (error) {
      if (optNumber(asRecord(error).status) === 409) {
        void refreshStatus({ background: state.status !== null });
      }
      throw error;
    }
  }

  async function revokeDevice(targetDeviceId: string) {
    const expectedEpoch = state.status?.membershipEpoch ?? 0;
    try {
      await withAction(`revoke:${targetDeviceId}`, async lane => {
        await lane.request('/api/yuri/swarm/account/revoke', 'POST', {
          targetDeviceId,
          expectedEpoch,
        });
        if (lane.current()) clearLoginTicket();
      });
      await refreshAll();
    } catch (error) {
      if (optNumber(asRecord(error).status) === 409) {
        void refreshStatus();
      }
      throw error;
    }
  }

  async function updateDeviceProfile(deviceId: string, name: string, description: string, expectedRevision: number) {
    return withAction(`profile:${deviceId}`, async lane => {
      const saved = parseDeviceProfile(await lane.request('/api/yuri/swarm/device-profile', 'PATCH', {
        deviceId, name, description, expectedRevision,
      }));
      if (!saved || !lane.current() || !state.status || saved.revision !== expectedRevision + 1) throw new Error('profile_not_saved');
      emit({ status: { ...state.status, devices: state.status.devices.map(device =>
        device.deviceId === deviceId ? { ...device, fleetProfile: saved } : device) } });
    });
  }

  async function updateLocalAccess(access: AgentHostAccess) {
    const deviceId = state.status?.self?.deviceId;
    if (!deviceId || !state.status?.workspaceReady) throw new Error('workspace_unavailable');
    await withAction('local-access', async lane => {
      const response = settingsObject(await lane.request('/api/hosts/self/metadata', 'PATCH', { agentAccess: access }));
      if (response.hostId !== 'self' || asRecord(response.annotations).agentAccess !== access) throw new Error('access_not_saved');
      if (!lane.current() || state.status?.self?.deviceId !== deviceId) return;
      emit({ status: { ...state.status, devices: state.status.devices.map(device =>
        device.deviceId === deviceId ? { ...device, access } : device) } });
    });
  }

  async function updateSyncPolicy(patch: SwarmSyncPolicyPatch) {
    await withAction('sync:policy', async lane => {
      await lane.request('/api/yuri/swarm/sync/policy', 'PUT', patch);
    });
    await refreshSync(state.sync !== null);
  }

  async function triggerSync(scope?: string): Promise<SwarmSyncTriggerResult> {
    const result = await withAction(scope ? `sync:trigger:${scope}` : 'sync:trigger', async lane => {
      const raw = await lane.request('/api/yuri/swarm/sync/trigger', 'POST', scope ? { scope } : {});
      const parsed = parseSyncTriggerResult(raw);
      if (lane.current()) emit({ lastSyncTrigger: parsed });
      return parsed;
    });
    await refreshSync(state.sync !== null);
    const latestMirrorReady = state.sync?.mirrorReady ?? result.mirrorReady;
    if (latestMirrorReady !== undefined && state.status && state.status.mirrorReady !== latestMirrorReady) {
      void refreshStatus({ background: true });
    }
    return result;
  }

  async function saveConfig(content: string): Promise<SwarmConfigSnapshot> {
    const parsedDoc = parseJsoncObject(content);
    if (!parsedDoc) throw new Error('INVALID_JSONC');
    const prevDoc = state.config?.document ?? emptySharedConfigDoc();
    const changes = diffSharedConfigPatch(prevDoc, parsedDoc);
    if (Object.keys(changes).length === 0) {
      if (state.config) return state.config;
      throw new Error('NO_CONFIG_CHANGES');
    }
    const baseRevision = state.config?.appliedRevision ?? state.config?.desiredRevision;
    const operationId = nextOperationId('cfg');
    try {
      await withAction('config:save', async lane => {
        const res = settingsObject(
          await lane.request('/api/yuri/swarm/config/patch', 'POST', {
            scope: 'shared',
            ...(baseRevision ? { baseRevision } : {}),
            operationId,
            source: 'ui',
            changes,
          }),
        );
        if (res.ok === false) {
          const err = asRecord(res.error);
          throw new Error(optString(err.message) ?? 'Config patch rejected');
        }
      });
      await refreshConfig();
      if (state.config) return state.config;
      return parseSwarmConfigSnapshot({ config: parsedDoc });
    } catch (error) {
      if (optNumber(asRecord(error).status) === 409) {
        void refreshConfig();
      }
      throw error;
    }
  }

  async function reconcileConfigFile() {
    await withAction('config:reconcile', async lane => {
      await lane.request('/api/yuri/swarm/config/file/reconcile', 'POST', {});
    });
    await refreshConfig();
  }

  async function resolveConfigConflict(key: string, resolution: 'keep_first' | 'keep_second' | 'disable') {
    const operationId = nextOperationId('conflict');
    await withAction(`config:conflict:${key}`, async lane => {
      await lane.request('/api/yuri/swarm/config/conflicts/resolve', 'POST', {
        key,
        resolution,
        operationId,
      });
    });
    await refreshConfig();
  }

  async function putConfigSecret(input: {
    readonly secretRef: string;
    readonly value: string;
    readonly providerId?: string;
  }) {
    const secretRef = input.secretRef.trim();
    if (!secretRef) throw new Error('SECRET_REF_REQUIRED');
    if (!input.value) throw new Error('SECRET_VALUE_REQUIRED');
    await withAction(`config:secret:put:${secretRef}`, async lane => {
      await lane.request('/api/yuri/swarm/config/secrets', 'POST', {
        secretRef,
        value: input.value,
        ...(input.providerId?.trim() ? { providerId: input.providerId.trim() } : {}),
      });
    });
    const lane = captureLane();
    if (lane) await refreshConfigSecrets(lane);
  }

  async function setSecretDeviceGrant(input: {
    readonly secretRef: string;
    readonly deviceId: string;
    readonly granted: boolean;
    readonly bindingHash?: string;
  }) {
    const secretRef = input.secretRef.trim();
    const deviceId = input.deviceId.trim();
    if (!secretRef || !deviceId) throw new Error('SECRET_GRANT_INVALID');
    await withAction(`config:secret:grant:${secretRef}:${deviceId}`, async lane => {
      await lane.request(
        '/api/yuri/swarm/config/secrets/grants',
        'POST',
        input.granted
          ? {
              secretRef,
              deviceId,
              ...(input.bindingHash?.trim() ? { bindingHash: input.bindingHash.trim() } : {}),
            }
          : {
              secretRef,
              deviceId,
              action: 'revoke',
            },
      );
    });
    const lane = captureLane();
    if (lane) await refreshConfigSecrets(lane);
  }

  async function loadImportPreview() {
    const lane = captureLane();
    if (!lane) return;
    emit({ importPhase: 'loading' });
    try {
      const raw = await lane.request('/api/yuri/swarm/config/native-import/preview');
      if (!lane.current()) return;
      const parsed = parseSwarmImportPreview(raw);
      emit({
        importPhase: parsed.available ? 'ready' : 'unavailable',
        importPreview: parsed,
      });
    } catch (error) {
      if (!lane.current()) return;
      emit({ importPhase: isSwarmUnavailableError(error) ? 'unavailable' : 'error' });
    }
  }

  async function applyImport(itemIds: readonly string[]) {
    if (!itemIds.length) return;
    const operationId = nextOperationId('import');
    await withAction('config:import', async lane => {
      await lane.request('/api/yuri/swarm/config/native-import/apply', 'POST', {
        itemIds: [...itemIds],
        operationId,
      });
    });
    await Promise.allSettled([refreshConfig(), loadImportPreview()]);
  }

  return {
    state: () => state,
    refreshSection,
    refreshAll,
    refreshStatus,
    refreshServices,
    refreshTraffic,
    copyDiagnostics,
    refreshSync,
    refreshConfig,
    register,
    acknowledgeRecoveryCredentials,
    createLoginTicket,
    clearLoginTicket,
    redeemLoginTicket,
    signIn,
    claimDecision,
    cancelJoin,
    clearPendingJoinRequest,
    recover,
    signOut,
    approveJoinRequest,
    rejectJoinRequest,
    revokeDevice,
    updateLocalAccess,
    updateDeviceProfile,
    updateSyncPolicy,
    triggerSync,
    saveConfig,
    reconcileConfigFile,
    resolveConfigConflict,
    putConfigSecret,
    setSecretDeviceGrant,
    loadImportPreview,
    applyImport,
    replaceLane(next: SwarmControllerDeps | null) {
      statusRevision++;
      syncRevision++;
      claimEpoch++;
      statusInFlight = null;
      syncInFlight = null;
      claimInFlight = null;
      cancelPending = false;
      pendingJoinFromStatus = false;
      owner = next;
      if (next) {
        changed = next.changed;
        transport.replaceLane({ request: next.request, current: next.current });
      } else {
        transport.replaceLane(null);
      }
      emit(initialSwarmState());
    },
    dispose() {
      disposed = true;
      statusRevision++;
      syncRevision++;
      claimEpoch++;
      statusInFlight = null;
      syncInFlight = null;
      claimInFlight = null;
      cancelPending = false;
      pendingJoinFromStatus = false;
      transport.replaceLane(null);
    },
  };
}
