/**
 * Pure session source-device view-model helpers shared by desktop and mobile NSH session lists.
 *
 * Accepts explicit verified `sourceDeviceName?: string` (from catalog data or callers) or a
 * verified instance/host name. Never mutates or pollutes local session identity, and suppresses
 * unnecessary labels on single-machine lists or redundant remote project headers.
 */

const SENSITIVE_QUERY_KEY = /(?:^|[_-])(?:token|secret|key|auth|password|pass|code|ticket|session|sig|signature)$/i;
const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;
const SSH_USER_HOST_PATTERN = /^[^\s@]+@[^\s@]+$/;

export type SessionSourceDeviceEntry = Readonly<{
  deviceId: string;
  name: string;
  online?: boolean;
}>;

export type SessionSourceDeviceFields = Readonly<{
  sourceDeviceName?: string;
  sourceDeviceId?: string;
}>;

export type SessionSourceDisplayContext = Readonly<{
  /** Verified display name of the current local machine, when known. */
  localDeviceName?: string | null;
  /** Verified device ID of the current local machine, when known. */
  localDeviceId?: string | null;
  /**
   * Whether the current list spans more than one computer.
   * When `false`, rows whose source matches the local machine are suppressed.
   */
  hasMultipleDevices?: boolean;
  /**
   * Host/device name already displayed on the enclosing container header (for example,
   * a remote project header). Matching child rows suppress redundant repetition.
   */
  containerHostName?: string | null;
}>;

function redactUrlCredentials(value: string): string {
  if (!URL_SCHEME_PATTERN.test(value)) return value;
  const schemeEnd = value.indexOf('://') + 3;
  const hashIndex = value.indexOf('#', schemeEnd);
  const withoutHash = hashIndex >= 0 ? value.slice(0, hashIndex) : value;
  const hashPart = hashIndex >= 0 ? value.slice(hashIndex) : '';
  const queryIndex = withoutHash.indexOf('?', schemeEnd);
  const basePart = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
  const queryPart = queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : '';

  const slashIndex = basePart.indexOf('/', schemeEnd);
  const authority = slashIndex >= 0 ? basePart.slice(schemeEnd, slashIndex) : basePart.slice(schemeEnd);
  const pathPart = slashIndex >= 0 ? basePart.slice(slashIndex) : '';
  const atIndex = authority.lastIndexOf('@');
  const cleanAuthority = atIndex >= 0 ? authority.slice(atIndex + 1) : authority;
  const cleanBase = `${basePart.slice(0, schemeEnd)}${cleanAuthority}${pathPart}`;

  if (!queryPart) return `${cleanBase}${hashPart}`;

  const cleanParams = queryPart
    .split('&')
    .map(segment => {
      if (!segment) return segment;
      const eqIndex = segment.indexOf('=');
      const rawKey = eqIndex >= 0 ? segment.slice(0, eqIndex) : segment;
      let decodedKey = rawKey;
      try {
        decodedKey = decodeURIComponent(rawKey);
      } catch {
        // Keep raw key if malformed percent-encoding.
      }
      return SENSITIVE_QUERY_KEY.test(decodedKey) ? `${rawKey}=%5BREDACTED%5D` : segment;
    })
    .join('&');

  return `${cleanBase}?${cleanParams}${hashPart}`;
}

function sameDeviceName(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = normalizeSourceDeviceName(left);
  const b = normalizeSourceDeviceName(right);
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

/**
 * Normalizes a verified device/host display name for compact single-line rendering in session lists:
 * trims whitespace, collapses control chars/newlines, compacts SSH `user@host`, and redacts URL secrets.
 */
export function normalizeSourceDeviceName(
  raw: string | null | undefined,
  options?: { isSsh?: boolean },
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const collapsed = raw.replace(/[\r\n\t\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  const redacted = redactUrlCredentials(collapsed);
  if (!redacted) return undefined;
  if (options?.isSsh && !URL_SCHEME_PATTERN.test(redacted) && SSH_USER_HOST_PATTERN.test(redacted)) {
    const compacted = redacted.slice(redacted.indexOf('@') + 1).trim();
    return compacted || undefined;
  }
  return redacted;
}

/**
 * Builds an immutable `deviceId -> displayName` map from verified Swarm status devices
 * (`GET /api/yuri/swarm/status` `devices[]`).
 */
export function buildVerifiedDeviceNameMap(
  devices: readonly SessionSourceDeviceEntry[] | null | undefined,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (!devices) return map;
  for (const device of devices) {
    const id = typeof device?.deviceId === 'string' ? device.deviceId.trim() : '';
    const name = normalizeSourceDeviceName(device?.name);
    if (id && name) map.set(id, name);
  }
  return map;
}

/**
 * Reads only explicit top-level `sourceDeviceName` / `sourceDeviceId` fields from a session/catalog
 * object. Never extracts device names from untrusted title, directory path, or arbitrary metadata.
 */
export function readSessionSourceDeviceFields(value: unknown): SessionSourceDeviceFields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const obj = value as Record<string, unknown>;
  const sourceDeviceName = normalizeSourceDeviceName(
    typeof obj.sourceDeviceName === 'string' ? obj.sourceDeviceName : undefined,
  );
  const rawDeviceId = typeof obj.sourceDeviceId === 'string' ? obj.sourceDeviceId.trim() : '';
  const sourceDeviceId = rawDeviceId || undefined;
  return {
    ...(sourceDeviceName ? { sourceDeviceName } : {}),
    ...(sourceDeviceId ? { sourceDeviceId } : {}),
  };
}

/**
 * Resolves the verified source computer name for a session row by priority:
 * 1. Explicit `sourceDeviceName`
 * 2. `sourceDeviceId` present in `verifiedDeviceNames`
 * 3. Verified `remoteHostName` (compacted for SSH hosts)
 * Never falls back to raw opaque IDs or unverified strings.
 */
export function resolveVerifiedSourceDeviceName(input: {
  sourceDeviceName?: string | null;
  sourceDeviceId?: string | null;
  remoteHostName?: string | null;
  isSshHost?: boolean;
  verifiedDeviceNames?: ReadonlyMap<string, string> | null;
}): string | undefined {
  const explicit = normalizeSourceDeviceName(input.sourceDeviceName, { isSsh: input.isSshHost });
  if (explicit) return explicit;
  const deviceId = typeof input.sourceDeviceId === 'string' ? input.sourceDeviceId.trim() : '';
  if (deviceId && input.verifiedDeviceNames) {
    const verified = normalizeSourceDeviceName(input.verifiedDeviceNames.get(deviceId));
    if (verified) return verified;
  }
  return normalizeSourceDeviceName(input.remoteHostName, { isSsh: input.isSshHost });
}

/**
 * Returns `true` when a list of sessions spans more than one computer (so source names carry
 * real disambiguation value rather than single-machine noise).
 */
export function hasMultipleSourceDevices(
  items: readonly { sourceDeviceName?: string | null; isRemote?: boolean }[],
  localDeviceName?: string | null,
): boolean {
  const normLocal = normalizeSourceDeviceName(localDeviceName)?.toLowerCase();
  const distinctNames = new Set<string>();
  let sawLocal = false;
  let sawRemote = false;

  for (const item of items) {
    if (item.isRemote) sawRemote = true;
    else sawLocal = true;
    const name = normalizeSourceDeviceName(item.sourceDeviceName)?.toLowerCase();
    if (!name) continue;
    distinctNames.add(name);
    if (distinctNames.size >= 2) return true;
    if (normLocal && name !== normLocal) return true;
  }

  return sawLocal && sawRemote;
}

/**
 * Final display resolver for session list rows across desktop and mobile.
 * Returns `undefined` when showing a device name would add single-machine or redundant-header noise.
 */
export function resolveSessionListSourceDeviceLabel(input: {
  sourceDeviceName?: string | null;
  sourceDeviceId?: string | null;
  remoteHostName?: string | null;
  isRemote?: boolean;
  isSshHost?: boolean;
  verifiedDeviceNames?: ReadonlyMap<string, string> | null;
  context?: SessionSourceDisplayContext;
}): string | undefined {
  const resolved = resolveVerifiedSourceDeviceName(input);
  if (!resolved) return undefined;

  const ctx = input.context;
  if (ctx?.containerHostName && sameDeviceName(resolved, ctx.containerHostName)) {
    return undefined;
  }

  if (ctx && ctx.hasMultipleDevices === false && !input.isRemote) {
    const localId = typeof ctx.localDeviceId === 'string' ? ctx.localDeviceId.trim() : '';
    const rowId = typeof input.sourceDeviceId === 'string' ? input.sourceDeviceId.trim() : '';
    if (localId && rowId && localId === rowId) return undefined;
    if (ctx.localDeviceName) {
      if (sameDeviceName(resolved, ctx.localDeviceName)) return undefined;
      // Distinct computer even in a 1-row filtered list: preserve cross-device label.
      return resolved;
    }
    return undefined;
  }

  return resolved;
}

/**
 * Guards against duplicating the device name when a caller already formatted `"Project · Device"`
 * into the primary project label.
 */
export function isSourceDeviceAlreadyInLabel(
  containerLabel: string | null | undefined,
  deviceName: string | null | undefined,
): boolean {
  const label = typeof containerLabel === 'string' ? containerLabel.trim() : '';
  const device = normalizeSourceDeviceName(deviceName);
  if (!label || !device) return false;
  const suffix = `· ${device}`.toLowerCase();
  return label.toLowerCase().endsWith(suffix);
}
