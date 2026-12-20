import { shake } from 'radashi';
import { record, text } from './model';
import { settingsObject, settingsRows } from './settings-protocol';

export const DEFAULT_PAIRING_RELAY_URL = 'wss://relay.useyuri.top/ws';
export const PAIRING_RELAY_URL_STORAGE_KEY = 'yuri.pairing.relayUrl.v1';
export const RELEASES_URL = 'https://github.com/yee94/yuri/releases';
export const SELF_HOSTED_RELAY_DOCS_URL = 'https://github.com/yee94/yuri/tree/main/packages/relay-native';

export type PairingTransportMode = 'relay' | 'lan' | 'local';

export type DesktopRelayEndpointState =
  | 'connected'
  | 'connecting'
  | 'reconnecting'
  | 'standby'
  | 'disabled'
  | 'error'
  | 'unknown';

export type DesktopRelayEndpointStatus = Readonly<{
  relayUrl: string;
  state: DesktopRelayEndpointState;
  connectedClients: number;
  lastError?: string;
}>;

export type DesktopPairingRelayCandidate = Readonly<{
  url: string;
  state: DesktopRelayEndpointState;
  connectedClients: number;
  lastError?: string;
  isPrimary: boolean;
  isRemembered: boolean;
}>;

export type DesktopPairingTransportOptions = Readonly<{
  serverName: string;
  localUrl: string | null;
  lanUrl: string | null;
  relayAvailable: boolean;
  relayUrl: string | null;
  relayUrls: string[];
  relayEndpoints: DesktopRelayEndpointStatus[];
  relayUrlLocked: boolean;
  remoteHost: boolean;
}>;

export type DesktopPairedClient = Readonly<{
  id: string;
  label: string;
  clientKind?: string;
  devicePlatform?: string;
  pairingId?: string;
  lastTransport?: string;
  lastUsedAt?: string;
  revokedAt?: string;
  connected?: boolean;
}>;

export type DesktopPendingPairing = Readonly<{
  id: string;
  label?: string;
  usesRelay: boolean;
  expiresAt?: string;
}>;

export type DesktopDevicePlatformBadge = Readonly<{
  label: string;
  icon: 'device-ios' | 'device-android' | 'device-macos' | 'device-windows' | 'device-linux';
}>;

export function pairingRelayUrlStorageKey(connectionId?: string | null): string {
  const id = typeof connectionId === 'string' ? connectionId.trim() : '';
  if (!id || id === 'local') return PAIRING_RELAY_URL_STORAGE_KEY;
  return `${PAIRING_RELAY_URL_STORAGE_KEY}:${id}`;
}

export function normalizePairingRelayUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return null;
    if (url.username || url.password) return null;
    url.username = '';
    url.password = '';
    url.hash = '';
    url.search = '';
    return url.toString();
  } catch {
    return null;
  }
}

export function formatRelayEndpointHost(url: string): string {
  const normalized = normalizePairingRelayUrl(url);
  if (!normalized) return url.trim();
  try {
    const parsed = new URL(normalized);
    const path = parsed.pathname && parsed.pathname !== '/' && parsed.pathname !== '/ws' ? parsed.pathname : '';
    return `${parsed.host}${path}`;
  } catch {
    return normalized;
  }
}

function parseRelayEndpointState(raw: unknown): DesktopRelayEndpointState {
  switch (text(raw).trim().toLowerCase()) {
    case 'connected':
      return 'connected';
    case 'connecting':
      return 'connecting';
    case 'reconnecting':
      return 'reconnecting';
    case 'standby':
      return 'standby';
    case 'disabled':
      return 'disabled';
    case 'error':
      return 'error';
    default:
      return 'unknown';
  }
}

export function isRelayEndpointUnhealthy(state: DesktopRelayEndpointState): boolean {
  return state === 'reconnecting' || state === 'error';
}

export function parseRelayEndpoints(raw: unknown): DesktopRelayEndpointStatus[] {
  const rows = settingsRows(raw);
  const out: DesktopRelayEndpointStatus[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const item = record(row);
    const relayUrl = normalizePairingRelayUrl(item.relayUrl);
    if (!relayUrl || seen.has(relayUrl)) continue;
    seen.add(relayUrl);
    const connectedClients = typeof item.connectedClients === 'number' && Number.isFinite(item.connectedClients)
      ? Math.max(0, Math.floor(item.connectedClients))
      : 0;
    const lastError = text(item.lastError).trim() || undefined;
    out.push({
      relayUrl,
      state: parseRelayEndpointState(item.state),
      connectedClients,
      ...(lastError ? { lastError } : {}),
    });
  }
  return out;
}

export function parsePairingTransports(
  raw: unknown,
  remoteHost: boolean,
  relayStatusRaw?: unknown,
): DesktopPairingTransportOptions {
  const obj = settingsObject(raw);
  const relayStatusObj = relayStatusRaw ? settingsObject(relayStatusRaw) : {};
  const relayAvailable = obj.relayAvailable === true;
  const primary = normalizePairingRelayUrl(obj.relayUrl) ?? normalizePairingRelayUrl(relayStatusObj.relayUrl);
  const endpointsSource = Array.isArray(obj.relayEndpoints)
    ? obj.relayEndpoints
    : Array.isArray(relayStatusObj.endpoints)
      ? relayStatusObj.endpoints
      : [];
  const relayEndpoints = relayAvailable ? parseRelayEndpoints(endpointsSource) : [];
  const rawUrls = [
    ...(primary ? [primary] : []),
    ...(Array.isArray(obj.relayUrls) ? obj.relayUrls : []),
    ...(Array.isArray(relayStatusObj.relayUrls) ? relayStatusObj.relayUrls : []),
    ...relayEndpoints.map(entry => entry.relayUrl),
  ];
  const relayUrls = relayAvailable
    ? Array.from(
        new Set(
          rawUrls
            .map(normalizePairingRelayUrl)
            .filter((url): url is string => url !== null),
        ),
      )
    : [];
  const localUrl = text(obj.local).trim() || null;
  const lanUrl = text(obj.lan).trim() || null;
  return {
    serverName: text(obj.serverName).trim(),
    localUrl,
    lanUrl,
    relayAvailable,
    relayUrl: relayAvailable ? (primary ?? relayUrls[0] ?? null) : null,
    relayUrls,
    relayEndpoints,
    relayUrlLocked: obj.relayUrlLocked === true,
    remoteHost,
  };
}

export function defaultPairingTransport(opts: DesktopPairingTransportOptions): PairingTransportMode {
  if (opts.relayAvailable) return 'relay';
  if (opts.lanUrl) return 'lan';
  return 'local';
}

export function initialPairingRelayUrl(
  opts: DesktopPairingTransportOptions,
  savedLocalUrl: string | null,
): string {
  const primary = opts.relayUrl || opts.relayUrls[0] || DEFAULT_PAIRING_RELAY_URL;
  if (opts.relayUrlLocked) return primary;

  const statusByUrl = new Map(opts.relayEndpoints.map(entry => [entry.relayUrl, entry]));
  const firstConnected = opts.relayEndpoints.find(entry => entry.state === 'connected')?.relayUrl ?? null;
  const saved = normalizePairingRelayUrl(savedLocalUrl);

  if (saved) {
    const savedStatus = statusByUrl.get(saved);
    if (savedStatus && isRelayEndpointUnhealthy(savedStatus.state) && firstConnected) {
      return firstConnected;
    }
    return saved;
  }

  const primaryStatus = statusByUrl.get(primary);
  if (primaryStatus && isRelayEndpointUnhealthy(primaryStatus.state) && firstConnected) {
    return firstConnected;
  }
  return primary;
}

export function buildPairingRelayCandidates(
  opts: DesktopPairingTransportOptions,
  savedLocalUrl: string | null,
): DesktopPairingRelayCandidate[] {
  const statusByUrl = new Map(opts.relayEndpoints.map(entry => [entry.relayUrl, entry]));
  const remembered = opts.relayUrlLocked ? null : normalizePairingRelayUrl(savedLocalUrl);
  const urls = Array.from(
    new Set([
      ...opts.relayUrls,
      ...(opts.relayUrl ? [opts.relayUrl] : []),
      ...(remembered ? [remembered] : []),
    ]),
  );

  return urls.map(url => {
    const status = statusByUrl.get(url);
    return {
      url,
      state: status?.state ?? 'unknown',
      connectedClients: status?.connectedClients ?? 0,
      ...(status?.lastError ? { lastError: status.lastError } : {}),
      isPrimary: opts.relayUrl === url,
      isRemembered: remembered === url,
    };
  });
}

export type CreatePairingRequestResult =
  | {
      ok: true;
      body: {
        label?: string;
        allowedClientKinds: ['mobile', 'desktop'];
        serverUrl?: string;
        includeRelay: boolean;
        includeDirect: boolean;
        relayUrl?: string;
      };
    }
  | { ok: false; error: 'invalid_relay_url' };

export function buildCreatePairingRequest(input: {
  transport: PairingTransportMode;
  fallback: boolean;
  label: string;
  relayUrlInput: string;
  opts: DesktopPairingTransportOptions;
}): CreatePairingRequestResult {
  const { transport, fallback, opts } = input;
  const typedLabel = input.label.trim() || undefined;
  let serverUrl: string | undefined;
  let includeRelay: boolean;
  let includeDirect = true;

  if (transport === 'local') {
    serverUrl = opts.localUrl ?? undefined;
    includeRelay = false;
  } else if (transport === 'lan') {
    serverUrl = opts.lanUrl ?? undefined;
    includeRelay = fallback;
  } else if (fallback && opts.lanUrl) {
    serverUrl = opts.lanUrl;
    includeRelay = true;
  } else {
    includeDirect = false;
    includeRelay = true;
  }

  if (!opts.relayAvailable) includeRelay = false;
  const relayUrl = includeRelay ? normalizePairingRelayUrl(input.relayUrlInput) : null;
  if (includeRelay && !relayUrl) {
    return { ok: false, error: 'invalid_relay_url' };
  }

  return {
    ok: true,
    body: shake({
      ...(typedLabel ? { label: typedLabel } : {}),
      allowedClientKinds: ['mobile', 'desktop'],
      serverUrl: serverUrl || undefined,
      includeRelay,
      includeDirect,
      relayUrl: relayUrl || undefined,
    }),
  };
}

export function parsePairedClients(raw: unknown): DesktopPairedClient[] {
  const obj = settingsObject(raw);
  const rows = settingsRows(obj.clients ?? raw);
  const out: DesktopPairedClient[] = [];
  for (const row of rows) {
    const item = record(row);
    const id = text(item.id).trim();
    if (!id) continue;
    out.push({
      id,
      label: text(item.label).trim() || id,
      clientKind: text(item.clientKind).trim() || undefined,
      devicePlatform: text(item.devicePlatform).trim() || undefined,
      pairingId: text(item.pairingId).trim() || undefined,
      lastTransport: text(item.lastTransport).trim() || undefined,
      lastUsedAt: text(item.lastUsedAt).trim() || undefined,
      revokedAt: text(item.revokedAt).trim() || undefined,
      connected: typeof item.connected === 'boolean' ? item.connected : undefined,
    });
  }
  return out;
}

export function parsePendingPairings(raw: unknown): DesktopPendingPairing[] {
  const obj = settingsObject(raw);
  const rows = settingsRows(obj.pending ?? raw);
  const out: DesktopPendingPairing[] = [];
  for (const row of rows) {
    const item = record(row);
    const id = text(item.id).trim();
    if (!id) continue;
    out.push({
      id,
      label: text(item.label).trim() || undefined,
      usesRelay: item.usesRelay === true,
      expiresAt: text(item.expiresAt).trim() || undefined,
    });
  }
  return out;
}

export function isPairedClientOnline(client: DesktopPairedClient, nowMs = Date.now()): boolean {
  if (client.revokedAt) return false;
  if (client.clientKind === 'desktop-local') return true;
  if (client.connected === true) return true;
  const lastUsedMs = client.lastUsedAt ? Date.parse(client.lastUsedAt) : Number.NaN;
  return Number.isFinite(lastUsedMs) && nowMs - lastUsedMs < 90_000;
}

export function devicePlatformBadge(platform?: string | null): DesktopDevicePlatformBadge | null {
  switch ((platform || '').trim().toLowerCase()) {
    case 'ios':
      return { label: 'iOS', icon: 'device-ios' };
    case 'android':
      return { label: 'Android', icon: 'device-android' };
    case 'macos':
    case 'darwin':
      return { label: 'macOS', icon: 'device-macos' };
    case 'windows':
    case 'win32':
      return { label: 'Windows', icon: 'device-windows' };
    case 'linux':
      return { label: 'Linux', icon: 'device-linux' };
    default:
      return null;
  }
}
