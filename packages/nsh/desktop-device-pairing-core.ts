import { record, text } from './model';
import { settingsObject, settingsRows } from './settings-protocol';

export const DEFAULT_PAIRING_RELAY_URL = 'wss://relay.useyuri.top/ws';
export const PAIRING_RELAY_URL_STORAGE_KEY = 'yuri.pairing.relayUrl.v1';
export const RELEASES_URL = 'https://github.com/yee94/yuri/releases';
export const SELF_HOSTED_RELAY_DOCS_URL = 'https://github.com/yee94/yuri/tree/main/packages/relay-server';

export type PairingTransportMode = 'relay' | 'lan' | 'local';

export type DesktopPairingTransportOptions = Readonly<{
  serverName: string;
  localUrl: string | null;
  lanUrl: string | null;
  relayAvailable: boolean;
  relayUrl: string | null;
  relayUrls: readonly string[];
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

export function parsePairingTransports(raw: unknown, remoteHost: boolean): DesktopPairingTransportOptions {
  const obj = settingsObject(raw);
  const relayAvailable = obj.relayAvailable === true;
  const primary = normalizePairingRelayUrl(obj.relayUrl);
  const rawList = Array.isArray(obj.relayUrls) ? obj.relayUrls : [];
  const relayUrls = relayAvailable
    ? Array.from(
        new Set(
          [...rawList, ...(primary ? [primary] : [])]
            .map(normalizePairingRelayUrl)
            .filter((entry): entry is string => Boolean(entry)),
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
    relayUrl: relayAvailable ? primary : null,
    relayUrls,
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
  const saved = opts.relayUrlLocked || opts.remoteHost ? null : normalizePairingRelayUrl(savedLocalUrl);
  return saved || opts.relayUrl || DEFAULT_PAIRING_RELAY_URL;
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
    body: {
      ...(typedLabel ? { label: typedLabel } : {}),
      allowedClientKinds: ['mobile', 'desktop'],
      ...(serverUrl ? { serverUrl } : {}),
      includeRelay,
      includeDirect,
      ...(relayUrl ? { relayUrl } : {}),
    },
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
