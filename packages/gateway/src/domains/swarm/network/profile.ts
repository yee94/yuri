import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SwarmNetworkErrorCode } from './errors.ts';

export type ProfileSource = 'explicit_profile' | 'env' | 'packaged_vendor' | 'deployment' | 'enrollment';

export interface DirectoryProfileInput {
  readonly directoryUrl?: string;
  readonly issuerId?: string;
  readonly relayUrl?: string;
}

export interface ResolvedDirectoryProfile {
  readonly directoryUrl: string;
  readonly issuerId: string;
  readonly relayUrl?: string;
  readonly source: ProfileSource;
}

export type ResolveDirectoryProfileResult =
  | { readonly ok: true; readonly profile: ResolvedDirectoryProfile }
  | { readonly ok: false; readonly reason: SwarmNetworkErrorCode; readonly message: string };

const ISSUER_HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_PACKAGED_PROFILE_BYTES = 64 * 1024;
const ALLOWED_PACKAGED_KEYS = new Set(['directoryUrl', 'issuerId', 'relayUrl']);

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

export function validateDirectoryUrl(raw: string): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: 'directoryUrl must not be empty' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: 'directoryUrl is not a valid URL' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, message: 'directoryUrl must not contain embedded credentials' };
  }
  if (parsed.hash) {
    return { ok: false, message: 'directoryUrl must not contain a URL fragment' };
  }
  if (parsed.protocol === 'https:') {
    return { ok: true, value: trimmed.replace(/\/+$/, '') };
  }
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) {
    return { ok: true, value: trimmed.replace(/\/+$/, '') };
  }
  return {
    ok: false,
    message: 'directoryUrl must use https:// or loopback http:// (127.0.0.1 / localhost / [::1])',
  };
}

export function validateRelayUrl(raw: string): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: 'relayUrl must not be empty' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: 'relayUrl is not a valid URL' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, message: 'relayUrl must not contain embedded credentials' };
  }
  if (parsed.hash) {
    return { ok: false, message: 'relayUrl must not contain a URL fragment' };
  }
  if (parsed.protocol === 'wss:' || parsed.protocol === 'https:') {
    return { ok: true, value: trimmed };
  }
  if ((parsed.protocol === 'ws:' || parsed.protocol === 'http:') && isLoopbackHost(parsed.hostname)) {
    return { ok: true, value: trimmed };
  }
  return {
    ok: false,
    message: 'relayUrl must use wss:// (or https://) or loopback ws:// (127.0.0.1 / localhost / [::1])',
  };
}

export function validateIssuerId(raw: string): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string } {
  const trimmed = raw.trim();
  if (!ISSUER_HEX64_RE.test(trimmed)) {
    return { ok: false, message: 'issuerId must be a 64-character lowercase hex Ed25519 public key' };
  }
  return { ok: true, value: trimmed };
}

function validateCompleteSource(
  source: ProfileSource,
  raw: DirectoryProfileInput,
): ResolveDirectoryProfileResult {
  const dirRaw = typeof raw.directoryUrl === 'string' ? raw.directoryUrl.trim() : '';
  const issuerRaw = typeof raw.issuerId === 'string' ? raw.issuerId.trim() : '';
  const relayRaw = typeof raw.relayUrl === 'string' ? raw.relayUrl.trim() : '';

  if (!dirRaw || !issuerRaw) {
    return {
      ok: false,
      reason: 'invalid_profile',
      message: `Directory profile from ${source} must specify both directoryUrl and issuerId together without mixing sources`,
    };
  }

  const dirCheck = validateDirectoryUrl(dirRaw);
  if (!dirCheck.ok) {
    return { ok: false, reason: 'invalid_profile', message: dirCheck.message };
  }

  const issuerCheck = validateIssuerId(issuerRaw);
  if (!issuerCheck.ok) {
    return { ok: false, reason: 'invalid_profile', message: issuerCheck.message };
  }

  let relayUrl: string | undefined;
  if (relayRaw) {
    const relayCheck = validateRelayUrl(relayRaw);
    if (!relayCheck.ok) {
      return { ok: false, reason: 'invalid_profile', message: relayCheck.message };
    }
    relayUrl = relayCheck.value;
  }

  return {
    ok: true,
    profile: {
      directoryUrl: dirCheck.value,
      issuerId: issuerCheck.value,
      ...(relayUrl ? { relayUrl } : {}),
      source,
    },
  };
}

/**
 * Returns the fixed trusted packaged vendor directory (`vendor/tandem`) relative to this module.
 * Strictly NEVER searches process.cwd(), arbitrary ancestor directories, or sibling repositories.
 */
export function resolveTrustedVendorDir(): string | null {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return path.resolve(here, 'vendor/tandem');
  } catch {
    return null;
  }
}

function readTrustedProfile(trustedVendorDir: string, source: 'packaged_vendor' | 'deployment'):
  | { readonly found: false }
  | { readonly found: true; readonly result: ResolveDirectoryProfileResult } {
  const candidate = path.join(trustedVendorDir, 'profile.json');
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { found: false };
    }
    return {
      found: true,
      result: {
        ok: false,
        reason: 'invalid_profile',
        message: 'Failed to inspect packaged vendor/tandem/profile.json',
      },
    };
  }

  try {
    if (lstat.isSymbolicLink()) {
      return {
        found: true,
        result: {
          ok: false,
          reason: 'invalid_profile',
          message: 'Packaged vendor/tandem/profile.json must not be a symbolic link',
        },
      };
    }

    const dirLstat = fs.lstatSync(trustedVendorDir);
    if (dirLstat.isSymbolicLink()) {
      return {
        found: true,
        result: {
          ok: false,
          reason: 'invalid_profile',
          message: 'Packaged vendor/tandem directory must not be a symbolic link',
        },
      };
    }

    const realDir = fs.realpathSync(trustedVendorDir);
    const realFile = fs.realpathSync(candidate);
    const rel = path.relative(realDir, realFile);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return {
        found: true,
        result: {
          ok: false,
          reason: 'invalid_profile',
          message: 'Packaged vendor/tandem/profile.json resolves outside trusted vendor directory',
        },
      };
    }

    if (!lstat.isFile() || lstat.size > MAX_PACKAGED_PROFILE_BYTES) {
      return {
        found: true,
        result: {
          ok: false,
          reason: 'invalid_profile',
          message: 'Packaged vendor/tandem/profile.json is not a valid bounded regular file',
        },
      };
    }

    const parsed: unknown = JSON.parse(fs.readFileSync(realFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        found: true,
        result: {
          ok: false,
          reason: 'invalid_profile',
          message: 'Packaged vendor/tandem/profile.json must be a JSON object',
        },
      };
    }

    const record = parsed as Record<string, unknown>;
    const enrolled = source === 'deployment' && record.enrolled === true;
    for (const key of Object.keys(record)) {
      if (enrolled && key === 'enrolled') continue;
      if (!ALLOWED_PACKAGED_KEYS.has(key)) {
        return {
          found: true,
          result: {
            ok: false,
            reason: 'invalid_profile',
            message: `Packaged vendor/tandem/profile.json contains disallowed field "${key}"`,
          },
        };
      }
    }
    if (record.relayUrl !== undefined && typeof record.relayUrl !== 'string') {
      return {
        found: true,
        result: {
          ok: false,
          reason: 'invalid_profile',
          message: 'Packaged vendor/tandem/profile.json relayUrl must be a string',
        },
      };
    }

    return {
      found: true,
      result: validateCompleteSource(enrolled ? 'enrollment' : source, {
        directoryUrl: typeof record.directoryUrl === 'string' ? record.directoryUrl : undefined,
        issuerId: typeof record.issuerId === 'string' ? record.issuerId : undefined,
        relayUrl: typeof record.relayUrl === 'string' ? record.relayUrl : undefined,
      }),
    };
  } catch (error) {
    return {
      found: true,
      result: {
        ok: false,
        reason: 'invalid_profile',
        message: error instanceof Error ? `Failed to read packaged profile.json: ${error.message}` : 'Invalid packaged profile.json',
      },
    };
  }
}

function hasAnyDirectoryField(raw?: DirectoryProfileInput): boolean {
  if (!raw) return false;
  return Boolean(
    (typeof raw.directoryUrl === 'string' && raw.directoryUrl.trim().length > 0) ||
      (typeof raw.issuerId === 'string' && raw.issuerId.trim().length > 0) ||
      (typeof raw.relayUrl === 'string' && raw.relayUrl.trim().length > 0),
  );
}

/**
 * Resolves Tandem directory bootstrap configuration with strict trust-domain source isolation:
 * 1. Explicit `profile` (`directoryUrl`/`issuerId`/`relayUrl`),
 * 2. Explicit environment variables (`YURI_TANDEM_DIRECTORY_URL`/`YURI_TANDEM_ISSUER_ID`/`YURI_TANDEM_RELAY_URL`),
 * 3. Trusted packaged `vendor/tandem/profile.json`.
 *
 * Fields are NEVER mixed across sources (preventing cross-issuer trust confusion).
 */
export function resolveDirectoryProfile(options: {
  readonly dataDir?: string;
  readonly profile?: DirectoryProfileInput;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Strictly for internal/unit-test isolation of the fixed trusted vendor directory. */
  readonly trustedVendorDir?: string;
} = {}): ResolveDirectoryProfileResult {
  // 1. Explicit profile source (highest precedence)
  if (hasAnyDirectoryField(options.profile)) {
    return validateCompleteSource('explicit_profile', options.profile!);
  }

  // 2. Explicit environment variable source
  const env = options.env ?? process.env;
  const envInput: DirectoryProfileInput = {
    directoryUrl: env.YURI_TANDEM_DIRECTORY_URL,
    issuerId: env.YURI_TANDEM_ISSUER_ID,
    relayUrl: env.YURI_TANDEM_RELAY_URL,
  };
  if (hasAnyDirectoryField(envInput)) {
    return validateCompleteSource('env', envInput);
  }

  // 3. Trusted packaged vendor/tandem/profile.json
  const vendorDir = options.trustedVendorDir ?? resolveTrustedVendorDir();
  if (vendorDir) {
    const packaged = readTrustedProfile(vendorDir, 'packaged_vendor');
    if (packaged.found) {
      return packaged.result;
    }
  }

  // Written locally by the installer. A link or login payload can never select this path.
  if (options.dataDir) {
    const deployed = readTrustedProfile(path.join(options.dataDir, 'tandem-deployment'), 'deployment');
    if (deployed.found) return deployed.result;
  }
  return {
    ok: false,
    reason: 'profile_unconfigured',
    message: 'Tandem directory profile is not configured (no explicit profile, env vars, or packaged vendor/tandem/profile.json)',
  };
}
