/**
 * Shared CLI support helpers bundled into `@yuriai/web/dist-gateway/cli-support.mjs`
 * so `yuri serve`, `yuri serve --relay-host`, `yuri connect-url`, `yuri update`, and
 * `yuri startup` run cleanly without any legacy Node.js Express server code.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Effect } from 'effect';
import { createTsFallbackEngine } from './core/native-engine.ts';
import { createPairingStore, createRemoteClientStore } from './domains/auth/client-auth.ts';
import {
  assertSafeBindHost,
  isLoopbackBindHost,
  isNetworkExposedBindHost,
} from './domains/auth/security.ts';
import { createSettingsFile } from './domains/auth/settings-file.ts';
import { createRelayIdentityLoader } from './domains/relay/identity.ts';
import { canonicalizeRelayUrl, DEFAULT_RELAY_URL } from './domains/relay/service.ts';

export {
  assertSafeBindHost,
  canonicalizeRelayUrl,
  DEFAULT_RELAY_URL,
  isLoopbackBindHost,
  isNetworkExposedBindHost,
};

export function getUnauthenticatedLanErrorMessage(host: string): string {
  return (
    `Yuri refuses to bind to ${host || 'a network-exposed host'} without UI authentication. ` +
    'Set --ui-password or YURI_UI_PASSWORD before exposing it over LAN, ' +
    'or set YURI_ALLOW_UNAUTHENTICATED_LAN=true to accept the risk.'
  );
}

export function isUnsafeUnauthenticatedLanAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.YURI_ALLOW_UNAUTHENTICATED_LAN ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export function resolveEffectiveRelayUrl(input: {
  settings?: { privateRelay?: { relayUrl?: unknown } } | null;
  env?: NodeJS.ProcessEnv;
} = {}): string {
  const envUrl = canonicalizeRelayUrl((input.env ?? process.env).YURI_RELAY_URL);
  if (envUrl) return envUrl;
  const savedUrl = canonicalizeRelayUrl(input.settings?.privateRelay?.relayUrl);
  if (savedUrl) return savedUrl;
  return DEFAULT_RELAY_URL;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

export function createRemoteClientAuthRuntime(options: { storePath: string }) {
  return createRemoteClientStore(options.storePath);
}

export function createClientPairingRuntime(options: {
  storePath: string;
  remoteClientAuthRuntime: ReturnType<typeof createRemoteClientStore>;
}) {
  const store = createPairingStore(options.storePath, options.remoteClientAuthRuntime);
  return {
    createPairingSession: (input?: {
      label?: unknown;
      allowedClientKinds?: unknown;
      createdByClientId?: unknown;
      usesRelay?: unknown;
      relayUrl?: unknown;
    }) => store.create(input),
    redeemPairingSession: (input: {
      pairingId: unknown;
      secret: unknown;
      label?: unknown;
      clientKind?: unknown;
    }) => store.redeem(input),
    listPendingPairingSessions: () => store.listPending(),
  };
}

export function createRelayIdentityRuntime(options: {
  settingsPath?: string;
  readSettingsFromDiskMigrated?: () => Promise<Record<string, unknown>>;
  writeSettingsToDisk?: (settings: Record<string, unknown>) => Promise<void>;
}) {
  const engine = createTsFallbackEngine();
  if (options.settingsPath) {
    const settings = createSettingsFile({ settingsPath: options.settingsPath });
    const loadIdentity = createRelayIdentityLoader(settings, engine);
    return {
      getRelayIdentity: () => loadIdentity(),
    };
  }
  const read = options.readSettingsFromDiskMigrated ?? (async () => ({}));
  const write = options.writeSettingsToDisk ?? (async () => {});
  const settingsAdapter = {
    path: '',
    read,
    readStrict: read,
    update: async (updater: (current: Record<string, unknown>) => Record<string, unknown> | void) => {
      const current = await read();
      const next = updater({ ...current }) ?? current;
      await write(next);
      return next;
    },
  };
  const loadIdentity = createRelayIdentityLoader(settingsAdapter, engine);
  return {
    getRelayIdentity: () => loadIdentity(),
  };
}

// OpenCode v2 version checks (built-in OpenCode requires zero external CLI; explicit OPENCODE_BINARY still validated)
export function isOpenCode1xVersion(version: unknown): boolean {
  if (typeof version !== 'string') return false;
  return /^v?1\./i.test(version.trim());
}

export function isAcceptableOpenCode2HealthVersion(version: unknown): boolean {
  if (typeof version !== 'string') return false;
  return /^v?2\./i.test(version.trim());
}

export function isOpenCode2VersionAtLeast(version: unknown, minimum: string): boolean {
  if (typeof version !== 'string') return false;
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]!
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const a = parse(version);
  const b = parse(minimum);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return true;
}

export async function ensurePinnedOpenCode2Cli(options: { discoveredPath?: string } = {}) {
  // vNext Yuri Gateway embeds OpenCode 2 in-process; external CLI is optional.
  return {
    path: options.discoveredPath || '',
    version: 'builtin',
    installed: false,
  };
}

export async function installPinnedOpenCode2Cli(options: { targetDir?: string } = {}) {
  return {
    path: options.targetDir ?? '',
    version: 'builtin',
    installed: false,
  };
}

export function createOpenCodeUpdateDiscovery() {
  return {
    check: async () => ({ available: false, version: 'builtin', currentVersion: 'builtin' }),
  };
}

// Portable installation detection
export function readPortableInstallation(env: NodeJS.ProcessEnv = process.env): { root: string } | null {
  const marker = env.YURI_PORTABLE_ROOT?.trim();
  if (!marker) return null;
  if (fs.existsSync(marker)) return { root: marker };
  return null;
}

export function portableUpdateError(root: string): Error {
  return new Error(
    `Cannot run \`yuri update\` inside a self-contained Yuri installation (${root}). ` +
      'Download the latest portable archive instead.',
  );
}

// Package manager self-update helpers for published `@yuriai/web` CLI
export function getCurrentVersion(packageJsonPath?: string): string {
  try {
    const target = packageJsonPath ?? path.resolve(process.cwd(), 'package.json');
    const pkg = JSON.parse(fs.readFileSync(target, 'utf8')) as { version?: string };
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function detectPackageManager(): 'bun' | 'pnpm' | 'npm' {
  const ua = process.env.npm_config_user_agent ?? '';
  if (ua.startsWith('bun/') || typeof (globalThis as Record<string, unknown>).Bun !== 'undefined') return 'bun';
  if (ua.startsWith('pnpm/')) return 'pnpm';
  return 'npm';
}

export async function checkForUpdates(currentVersion?: string): Promise<{
  available: boolean;
  currentVersion: string;
  version?: string;
  error?: string;
}> {
  const current = currentVersion ?? getCurrentVersion();
  try {
    const res = await fetch('https://registry.npmjs.org/@yuriai%2Fweb/latest', {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return { available: false, currentVersion: current, error: `Registry returned ${res.status}` };
    const data = (await res.json()) as { version?: string };
    const latest = data.version ?? current;
    return { available: latest !== current, currentVersion: current, version: latest };
  } catch (err) {
    return {
      available: false,
      currentVersion: current,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function executeUpdate(
  pm: 'bun' | 'pnpm' | 'npm',
  options: { silent?: boolean } = {},
): { success: boolean; error?: string } {
  const args =
    pm === 'bun'
      ? ['add', '-g', '@yuriai/web@latest']
      : pm === 'pnpm'
        ? ['add', '-g', '@yuriai/web@latest']
        : ['install', '-g', '@yuriai/web@latest'];
  try {
    execFileSync(pm, args, {
      stdio: options.silent ? 'ignore' : 'inherit',
      timeout: 120_000,
    });
    return { success: true };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Keep Effect referenced cleanly for bundlers
export const _gatewayCliSupportReady = Effect.succeed(true);
