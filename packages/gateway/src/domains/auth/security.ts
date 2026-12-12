import { guard } from 'radashi';
import net from 'node:net';

/**
 * Origins of packaged (non-browser) clients whose WebView origin never matches the server host.
 * Android Capacitor uses androidScheme 'https', so it reports 'https://localhost'.
 */
export const PACKAGED_CLIENT_ORIGINS: ReadonlySet<string> = new Set([
  'yuri-ui://app',
  'capacitor://localhost',
  'https://localhost',
]);

const stripBrackets = (value: string) => {
  const trimmed = value.trim().toLowerCase();
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
};

const unmapIpv4 = (host: string) => {
  const normalized = stripBrackets(host);
  const dotted = normalized.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) return dotted[1]!;
  // URL parsing rewrites `::ffff:127.0.0.1` to its hex form `::ffff:7f00:1`.
  const hex = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hex) return normalized;
  const [high, low] = [Number.parseInt(hex[1]!, 16), Number.parseInt(hex[2]!, 16)];
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
};

export function isLoopbackBindHost(host: string): boolean {
  const normalized = unmapIpv4(host);
  if (!normalized) return false;
  if (normalized === 'localhost') return true;
  if (net.isIP(normalized) === 4) return normalized.startsWith('127.');
  return normalized === '::1';
}

export const isNetworkExposedBindHost = (host: string): boolean => !isLoopbackBindHost(host);

/** Throws when a network-exposed bind has no UI authentication and no explicit opt-out. */
export function assertSafeBindHost(config: {
  readonly host: string;
  readonly uiPassword: string | null;
  readonly allowUnauthenticatedLan: boolean;
}): void {
  if (!isNetworkExposedBindHost(config.host)) return;
  if (config.uiPassword?.trim() || config.allowUnauthenticatedLan === true) return;
  throw new Error(
    `Yuri refuses to bind to ${config.host || 'a network-exposed host'} without UI authentication. `
    + 'Set --ui-password or YURI_UI_PASSWORD before exposing it over LAN, '
    + 'or set YURI_ALLOW_UNAUTHENTICATED_LAN=true to accept the risk.',
  );
}

const firstForwarded = (headers: Headers, name: string) => headers.get(name)?.split(',')[0]?.trim() ?? '';

export function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  const protocol = firstForwarded(request.headers, 'x-forwarded-proto').toLowerCase() || url.protocol.replace(':', '');
  const host = firstForwarded(request.headers, 'x-forwarded-host') || request.headers.get('host')?.trim() || url.host;
  return `${protocol}://${host}`;
}

export const isSecureRequest = (request: Request): boolean => requestOrigin(request).startsWith('https://');

export function isRequestOriginAllowed(request: Request, publicOrigin?: unknown): boolean {
  const origin = request.headers.get('origin')?.trim() ?? '';
  if (!origin) return false;
  if (PACKAGED_CLIENT_ORIGINS.has(origin)) return true;

  const parsedOrigin = guard(() => new URL(origin).origin);
  if (parsedOrigin === undefined) return false;
  const normalized = parsedOrigin;

  const allowed = new Set<string>();
  const current = requestOrigin(request);
  try {
    const url = new URL(current);
    allowed.add(url.origin);
    const port = url.port ? `:${url.port}` : '';
    if (url.hostname === 'localhost') {
      allowed.add(`${url.protocol}//127.0.0.1${port}`);
      allowed.add(`${url.protocol}//[::1]${port}`);
    } else if (url.hostname === '127.0.0.1' || url.hostname === '[::1]') {
      allowed.add(`${url.protocol}//localhost${port}`);
    }
  } catch {
    // A malformed Host header contributes no candidate.
  }
  if (typeof publicOrigin === 'string' && publicOrigin.trim()) {
    try {
      allowed.add(new URL(publicOrigin.trim()).origin);
    } catch {
      // ignore an invalid configured origin
    }
  }
  return allowed.has(normalized);
}

export const hasCrlf = (value: string): boolean => /[\r\n\0]/.test(value);

/** Drops malformed or injectable entries; `Authorization` never survives. */
export function sanitizeForwardHeaders(headers: Readonly<Record<string, unknown>> | undefined | null): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(headers ?? {})) {
    if (typeof rawValue !== 'string') continue;
    if (hasCrlf(rawName) || hasCrlf(rawValue)) continue;
    const name = rawName.trim();
    const value = rawValue.trim();
    if (!name || !value || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue;
    if (name.toLowerCase() === 'authorization') continue;
    next[name] = value;
  }
  return next;
}

const isPrivateAddress = (host: string): boolean => {
  const value = unmapIpv4(host);
  if (value === 'localhost' || value.endsWith('.localhost') || value.endsWith('.local')) return true;
  if (net.isIP(value) === 4) {
    const [a, b] = value.split('.').map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIP(value) === 6) return value === '::' || value === '::1' || /^f[cd]/.test(value) || /^fe[89ab]/.test(value);
  return false;
};

/**
 * SSRF guard for caller-supplied outbound URLs. Checks the literal host only, so it does not defend
 * against a public name that resolves to a private address.
 */
export function isSafePublicHttpsUrl(value: string): boolean {
  if (hasCrlf(value)) return false;
  return guard(() => {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !isPrivateAddress(url.hostname);
  }) ?? false;
}
