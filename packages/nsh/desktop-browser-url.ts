export type ParsedLoopbackHttpUrl = {
  scheme: 'http' | 'https';
  host: string;
  port: number;
  authority: string;
  origin: string;
  suffix: string;
  href: string;
};

const UNSAFE_URL_RE = /[\s\\\u0000-\u001f\u007f]/;
const LOOPBACK_URL_RE =
  /^(https?):\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\])(?::([0-9]{1,5}))?([/?#].*)?$/i;

/**
 * Parses a loopback http(s) URL (localhost, 127.0.0.1, 0.0.0.0, [::1]) without
 * relying on the global DOM URL constructor (QuickJS-safe).
 */
export function parseLoopbackHttpUrl(raw: string): ParsedLoopbackHttpUrl | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 8192 || UNSAFE_URL_RE.test(trimmed)) return null;
  const withScheme = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\])(?::[0-9]{1,5})?(?:[/?#]|$)/i.test(trimmed)
    ? `http://${trimmed}`
    : trimmed;
  const m = LOOPBACK_URL_RE.exec(withScheme);
  if (!m) return null;
  const scheme = m[1]!.toLowerCase() as 'http' | 'https';
  const rawHost = m[2]!.toLowerCase();
  const port = m[3] ? Number.parseInt(m[3], 10) : scheme === 'https' ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const displayHost = rawHost === '0.0.0.0' ? '127.0.0.1' : rawHost === '[::]' ? '[::1]' : rawHost;
  const isDefaultPort = (scheme === 'http' && port === 80) || (scheme === 'https' && port === 443);
  const authority = isDefaultPort ? displayHost : `${displayHost}:${port}`;
  const origin = `${scheme}://${authority}`;
  const rawSuffix = m[4] ?? '/';
  const suffix = rawSuffix.startsWith('/') ? rawSuffix : `/${rawSuffix}`;

  return {
    scheme,
    host: displayHost,
    port,
    authority,
    origin,
    suffix,
    href: `${origin}${suffix}`,
  };
}

export function isLoopbackHttpUrl(raw: string): boolean {
  return parseLoopbackHttpUrl(raw) !== null;
}

export function normalizeDesktopBrowserUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const loopback = parseLoopbackHttpUrl(trimmed);
  if (loopback) return loopback.href;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

function splitOriginPrefix(url: string, origin: string): string | null {
  if (!origin || url.length < origin.length) return null;
  if (url.slice(0, origin.length).toLowerCase() !== origin.toLowerCase()) return null;
  const rest = url.slice(origin.length);
  if (!rest) return '/';
  if (rest.startsWith('/') || rest.startsWith('?') || rest.startsWith('#')) {
    return rest.startsWith('/') ? rest : `/${rest}`;
  }
  return null;
}

/** Maps a WebView proxy URL (`http://127.0.0.1:<local_port>/en/`) back to the logical display URL (`http://127.0.0.1:4173/en/`). */
export function mapBrowserProxyUrlToDisplay(
  webViewUrl: string,
  proxyOrigin: string,
  targetOrigin: string,
): string | null {
  const suffix = splitOriginPrefix(webViewUrl.trim(), proxyOrigin.trim());
  if (suffix === null) return null;
  return `${targetOrigin}${suffix}`;
}

/** Maps a logical display URL onto an existing active proxy origin when the origin still matches. */
export function mapDisplayUrlToProxyUrl(
  displayUrl: string,
  proxyOrigin: string,
  targetOrigin: string,
): string | null {
  const parsed = parseLoopbackHttpUrl(displayUrl);
  if (!parsed) return null;
  if (parsed.origin.toLowerCase() !== targetOrigin.trim().toLowerCase()) return null;
  return `${proxyOrigin}${parsed.suffix}`;
}
