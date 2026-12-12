/**
 * Shared CLI support helpers bundled into `@yuriai/web/dist-gateway/cli-support.mjs`
 * so `yuri serve`, `yuri serve --relay-host`, `yuri connect-url`, `yuri update`, and
 * `yuri startup` run cleanly without any legacy Node.js Express server code.
 */
import { errorMessage } from './core/values.ts';
import { probeOpenCodeVersionOutput, versionOutput } from './runtime/drivers/opencode-probe.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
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

// OpenCode v2 CLI discovery & installation helpers (matches legacy opencode2-pin / update-discovery / ensure-cli)
export const MINIMUM_OPENCODE2_VERSION = '2.0.20';
export const OPENCODE2_NPM_PACKAGE = '@opencode/cli';
const INSTALL_FETCH_TIMEOUT_MS = 30_000;

export function isOpenCode1xVersion(version: unknown): boolean {
  if (typeof version !== 'string') return false;
  return /^v?1(?:\.|$)/i.test(version.trim());
}

export function isAcceptableOpenCode2HealthVersion(version: unknown): boolean {
  if (typeof version !== 'string') return false;
  const normalized = version.trim().replace(/^v/i, '');
  if (!/^2(?:\.|$)/.test(normalized)) return false;
  return /^\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(normalized);
}

function compareOpenCode2Versions(a: string, b: string): number {
  const parse = (v: string) =>
    String(v || '')
      .trim()
      .replace(/^v/i, '')
      .split('+')[0]!
      .split('-')[0]!
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isOpenCode2VersionAtLeast(
  version: unknown,
  minimum: string = MINIMUM_OPENCODE2_VERSION,
): boolean {
  if (typeof version !== 'string' || !version.trim()) return false;
  if (!isAcceptableOpenCode2HealthVersion(version)) return false;
  return compareOpenCode2Versions(version, minimum) >= 0;
}

export function parseOpenCode2VersionOutput(stdout: unknown): string {
  const tokens = String(stdout || '').trim().split(/\s+/);
  const versionToken = tokens.find((token) => /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(token));
  return versionToken ? versionToken.replace(/^v/i, '') : '';
}

export function openCodeBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'opencode.exe' : 'opencode';
}

function npmPackageForOpenCode2(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  const normalizedArch = String(arch || '').trim().toLowerCase();
  const resolvedArch =
    normalizedArch === 'x64' || normalizedArch === 'amd64' || normalizedArch === 'x86_64'
      ? 'x64'
      : normalizedArch === 'arm64' || normalizedArch === 'aarch64'
        ? 'arm64'
        : null;
  if (!resolvedArch) throw new Error(`Unsupported OpenCode architecture ${JSON.stringify(arch)}`);
  const osName = ({ darwin: 'darwin', win32: 'windows', linux: 'linux' } as Record<string, string>)[platform];
  if (!osName) throw new Error(`No opencode2 npm package mapping for platform ${platform}`);
  const suffix = resolvedArch === 'x64' ? '-baseline' : '';
  return `@opencode/cli-${osName}-${resolvedArch}${suffix}`;
}

function resolveYuriDataDir(env: NodeJS.ProcessEnv = process.env, homedir: string | (() => string) = os.homedir): string {
  if (typeof env.YURI_DATA_DIR === 'string' && env.YURI_DATA_DIR.trim()) {
    return path.resolve(env.YURI_DATA_DIR.trim());
  }
  const home = typeof homedir === 'function' ? homedir() : homedir;
  return path.join(home, '.config', 'yuri');
}

function installedOpenCode2BinaryPath(
  version: string = MINIMUM_OPENCODE2_VERSION,
  options: { dataDir?: string; env?: NodeJS.ProcessEnv; homedir?: string | (() => string); platform?: NodeJS.Platform } = {},
): string {
  const dataDir = options.dataDir || resolveYuriDataDir(options.env, options.homedir);
  return path.join(dataDir, 'opencode-cli', version, openCodeBinaryName(options.platform));
}

function installedOpenCode2BinaryCandidates(
  options: { dataDir?: string; env?: NodeJS.ProcessEnv; homedir?: string | (() => string); platform?: NodeJS.Platform } = {},
): string[] {
  const root = path.dirname(path.dirname(installedOpenCode2BinaryPath(undefined, options)));
  let versions: string[];
  try {
    versions = fs.readdirSync(root).filter((name) => /^2\.\d+\.\d+$/.test(name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw error;
  }
  return versions
    .sort((a, b) => compareOpenCode2Versions(b, a))
    .map((version) => installedOpenCode2BinaryPath(version, options));
}

export function readOpenCode2BinaryVersion(
  binaryPath: string,
  options: { spawnSync?: typeof spawnSync; probeTimeoutMs?: number } = {},
): string {
  if (typeof binaryPath !== 'string' || !binaryPath.trim()) return '';
  try {
    return parseOpenCode2VersionOutput(versionOutput(binaryPath, options));
  } catch {
    return '';
  }
}

export async function probeOpenCode2BinaryVersion(
  binaryPath: string,
  options: Parameters<typeof probeOpenCodeVersionOutput>[1] = {},
): Promise<string> {
  return parseOpenCode2VersionOutput(await probeOpenCodeVersionOutput(binaryPath, options));
}

export function createOpenCodeUpdateDiscovery(
  options: { fetchImpl?: typeof fetch; now?: () => number } = {},
): () => Promise<string> {
  const fetchImpl = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const now = options.now ?? Date.now;
  let snapshot: { version: string | null; error: string | null } | null = null;
  let expiresAt = 0;
  let pending: Promise<{ version: string | null; error: string | null }> | null = null;

  const registry = () => {
    if (snapshot && now() < expiresAt) return Promise.resolve(snapshot);
    if (pending) return pending;
    pending = (async () => {
      try {
        const response = await fetchImpl(
          `https://registry.npmjs.org/${encodeURIComponent(OPENCODE2_NPM_PACKAGE)}/latest`,
          {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(5000),
          },
        );
        if (!response.ok) throw new Error(`OpenCode registry returned HTTP ${response.status}`);
        const payload = (await response.json()) as { version?: unknown };
        const version =
          typeof payload.version === 'string' && /^2\.\d+\.\d+$/.test(payload.version) ? payload.version : null;
        if (!version) throw new Error('OpenCode registry did not return a stable 2.x version');
        snapshot = { version, error: null };
        expiresAt = now() + 5 * 60_000;
      } catch (error) {
        snapshot = {
          version: snapshot?.version ?? null,
          error: error instanceof Error ? error.message : 'OpenCode registry check failed',
        };
        expiresAt = now() + 30_000;
      }
      return snapshot;
    })().finally(() => {
      pending = null;
    });
    return pending;
  };

  return async () => {
    const remote = await registry();
    if (remote.error || !remote.version) throw new Error(remote.error || 'OpenCode registry check failed');
    return remote.version;
  };
}

const discoverLatestVersion = createOpenCodeUpdateDiscovery();

function resolveNpmRegistry(options: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): string {
  const env = options.env || process.env;
  const candidates = [
    env.NPM_CONFIG_REGISTRY,
    options.cwd ? path.join(options.cwd, '.npmrc') : null,
    path.join(os.homedir(), '.npmrc'),
  ].filter((v): v is string => Boolean(v));
  for (const candidate of candidates) {
    try {
      if (!candidate.endsWith('.npmrc')) {
        if (/^https?:\/\//.test(candidate)) return candidate.replace(/\/+$/, '');
        continue;
      }
      if (!fs.existsSync(candidate)) continue;
      const match = fs.readFileSync(candidate, 'utf8').match(/^\s*registry\s*=\s*(\S+)\s*$/m);
      if (match?.[1]) return match[1].replace(/\/+$/, '');
    } catch {
      // Fall back to default registry.
    }
  }
  return 'https://registry.npmjs.org';
}

function findBinaryRecursive(root: string, binaryName: string): string | null {
  const entries = fs.readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === binaryName.toLowerCase()) {
      return fullPath;
    }
    if (entry.isDirectory()) {
      const found = findBinaryRecursive(fullPath, binaryName);
      if (found) return found;
    }
  }
  return null;
}

type InstallStage = 'download' | 'integrity' | 'extract' | 'write' | 'probe';
type DownloadProgress = (received: number, total?: number) => void;

async function downloadVerifiedArchive(
  fetchImpl: typeof fetch, url: string, archive: string, integrity: string | undefined,
  idleMs: number, onStage?: (stage: InstallStage) => void, onDownload?: DownloadProgress,
) {
  const partial = `${archive}.part`;
  const verify = async (file: string) => {
    onStage?.('integrity');
    const hash = createHash('sha512');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return integrity === `sha512-${hash.digest('base64')}`;
  };
  if (fs.existsSync(archive)) {
    if (await verify(archive)) return;
    fs.unlinkSync(archive);
  }
  onStage?.('write');
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  const offset = fs.existsSync(partial) ? fs.statSync(partial).size : 0;
  const controller = new AbortController();
  // A slow connection is fine while it continues to deliver data.
  const timer = setTimeout(() => controller.abort(new DOMException('Download stalled', 'TimeoutError')), idleMs);
  const request = (start: number) => fetchImpl(url, {
    signal: controller.signal, redirect: 'error',
    headers: { 'Accept-Encoding': 'identity', ...(start ? { Range: `bytes=${start}-` } : {}) },
  });
  try {
    onStage?.('download');
    let response = await request(offset);
    if (offset && response.status === 416) {
      await response.body?.cancel();
      response = await request(0);
    }
    const resume = response.status === 206 && offset > 0 &&
      response.headers.get('content-range')?.startsWith(`bytes ${offset}-`);
    if ((!resume && response.status !== 200) || !response.body) {
      await response.body?.cancel();
      throw new Error(`OpenCode download failed (HTTP ${response.status})`);
    }
    const reader = response.body.getReader();
    const size = Number(resume ? response.headers.get('content-range')?.split('/')[1] : response.headers.get('content-length'));
    const total = Number.isSafeInteger(size) && size > 0 ? size : undefined;
    let received = resume ? offset : 0;
    let lastProgress = Date.now();
    onStage?.('write');
    const fd = fs.openSync(partial, resume ? 'a' : 'w', 0o600);
    try {
      onStage?.('download');
      onDownload?.(received, total);
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        timer.refresh();
        fs.writeFileSync(fd, value);
        received += value.byteLength;
        if (onDownload && Date.now() - lastProgress >= 250) {
          lastProgress = Date.now();
          onDownload(received, total);
        }
      }
      onDownload?.(received, total);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    controller.abort();
    if ((error as NodeJS.ErrnoException)?.syscall === 'write') onStage?.('write');
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (!await verify(partial)) {
    fs.unlinkSync(partial);
    throw new Error('OpenCode package integrity check failed');
  }
  onStage?.('write');
  fs.renameSync(partial, archive);
}

export async function installPinnedOpenCode2Cli(
  options: {
    version?: string;
    platform?: NodeJS.Platform;
    arch?: string;
    dataDir?: string;
    targetDir?: string;
    env?: NodeJS.ProcessEnv;
    homedir?: string | (() => string);
    cwd?: string;
    spawnSync?: typeof spawnSync;
    fetch?: typeof fetch;
    timeoutMs?: number;
    extractDir?: string;
    officialRegistryOnly?: boolean;
    probeTimeoutMs?: number;
    verifiedArchivePath?: string;
    onStage?: (stage: InstallStage) => void;
    onDownload?: DownloadProgress;
    onProbeRetry?: (attempt: number) => void;
    extract?: (archivePath: string, extractDir: string) => Promise<void> | void;
  } = {},
): Promise<string> {
  const version = options.version || (await discoverLatestVersion());
  if (!/^2\.\d+\.\d+$/.test(version) || (!options.version && !isOpenCode2VersionAtLeast(version))) {
    throw new Error(`Invalid stable OpenCode installation target: ${version}`);
  }
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const dataDir = options.dataDir || options.targetDir || resolveYuriDataDir(options.env, options.homedir);
  const binaryName = openCodeBinaryName(platform);
  const outputBinary = installedOpenCode2BinaryPath(version, { dataDir, platform });
  const run = typeof options.spawnSync === 'function' ? options.spawnSync : spawnSync;
  const fetchImpl = typeof options.fetch === 'function' ? options.fetch : fetch;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs! : INSTALL_FETCH_TIMEOUT_MS;

  const cacheDir = path.join(dataDir, 'opencode-cli', '.cache', version, `${platform}-${arch}`);
  const archivePath = (options.officialRegistryOnly && options.verifiedArchivePath) || path.join(cacheDir, 'opencode2-cli.tgz');
  const packageName = npmPackageForOpenCode2(platform, arch);

  if (options.officialRegistryOnly || !fs.existsSync(archivePath)) {
    options.onStage?.('download');
    const registry = options.officialRegistryOnly ? 'https://registry.npmjs.org' : resolveNpmRegistry(options);
    const requestOptions = (): RequestInit => ({
      signal: AbortSignal.timeout(timeoutMs),
      ...(options.officialRegistryOnly ? { redirect: 'error' } : {}),
    });
    const metadataResponse = await fetchImpl(`${registry}/${encodeURIComponent(packageName)}/${version}`, requestOptions());
    if (!metadataResponse.ok) {
      throw new Error(
        `Failed to resolve ${packageName}@${version} on ${registry}: ${metadataResponse.status} ${metadataResponse.statusText}`,
      );
    }
    const metadata = (await metadataResponse.json()) as { dist?: { tarball?: string; integrity?: string } };
    const tarball = metadata?.dist?.tarball;
    if (typeof tarball !== 'string' || !/^https?:\/\//.test(tarball)) {
      throw new Error(`No tarball found for ${packageName}@${version} on ${registry}`);
    }
    if (options.officialRegistryOnly && new URL(tarball).origin !== registry) {
      throw new Error('Unexpected OpenCode download source');
    }
    if (options.officialRegistryOnly) {
      await downloadVerifiedArchive(fetchImpl, tarball, archivePath, metadata.dist?.integrity, timeoutMs, options.onStage, options.onDownload);
    } else {
      const tarResp = await fetchImpl(tarball, requestOptions());
      if (!tarResp.ok) throw new Error(`Failed to download ${tarball}: ${tarResp.status} ${tarResp.statusText}`);
      const bytes = Buffer.from(await tarResp.arrayBuffer());
      options.onStage?.('write');
      fs.mkdirSync(path.dirname(archivePath), { recursive: true });
      const temp = `${archivePath}.tmp`;
      fs.writeFileSync(temp, bytes);
      fs.renameSync(temp, archivePath);
    }
  }

  options.onStage?.('extract');
  const extractDir = options.extractDir || path.join(cacheDir, 'extract');
  if (typeof options.extract === 'function') {
    await options.extract(archivePath, extractDir);
  } else {
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.mkdirSync(extractDir, { recursive: true });
    const result = run('tar', ['-xzf', archivePath, '-C', extractDir], {
      encoding: 'utf8',
      stdio: 'pipe',
      windowsHide: true,
    });
    if (result.status !== 0) {
      throw new Error(`tar extract failed: ${(result.stderr || result.stdout || '').trim()}`);
    }
  }

  const extractedBinary = findBinaryRecursive(extractDir, binaryName);
  if (!extractedBinary) {
    throw new Error(`Archive ${archivePath} did not contain ${binaryName}`);
  }
  options.onStage?.('write');
  fs.mkdirSync(path.dirname(outputBinary), { recursive: true });
  fs.copyFileSync(extractedBinary, outputBinary);
  if (platform !== 'win32') {
    fs.chmodSync(outputBinary, 0o755);
  }

  options.onStage?.('probe');
  const preparedVersion = await probeOpenCode2BinaryVersion(outputBinary, options);
  if (preparedVersion !== version) {
    throw new Error(`Installed opencode2 version mismatch: expected ${version}, got ${preparedVersion || 'unknown'}`);
  }
  return outputBinary;
}

export async function ensurePinnedOpenCode2Cli(
  input: {
    pin?: string;
    discoveredPath?: string;
    autoInstall?: boolean;
    env?: NodeJS.ProcessEnv;
    dataDir?: string;
    homedir?: string | (() => string);
    platform?: NodeJS.Platform;
    arch?: string;
    readVersion?: (binaryPath: string) => string;
    install?: typeof installPinnedOpenCode2Cli;
    resolveLatestVersion?: () => Promise<string>;
    spawnSync?: typeof spawnSync;
  } = {},
) {
  const pin = input.pin || MINIMUM_OPENCODE2_VERSION;
  const discoveredPath = typeof input.discoveredPath === 'string' ? input.discoveredPath.trim() : '';
  const env = input.env || process.env;
  const autoInstallEnv = String(env.YURI_OPENCODE2_AUTO_INSTALL ?? '').trim().toLowerCase();
  const autoInstall = input.autoInstall ?? (autoInstallEnv !== '0' && autoInstallEnv !== 'false' && autoInstallEnv !== 'no');
  const readVersion =
    typeof input.readVersion === 'function'
      ? input.readVersion
      : (binaryPath: string) => readOpenCode2BinaryVersion(binaryPath, input);
  const install = typeof input.install === 'function' ? input.install : installPinnedOpenCode2Cli;

  if (discoveredPath) {
    const version = readVersion(discoveredPath);
    if (isAcceptableOpenCode2HealthVersion(version)) {
      return { path: discoveredPath, version, source: 'discovered', installed: false };
    }
  }

  const candidates = [
    ...new Set([...installedOpenCode2BinaryCandidates(input), installedOpenCode2BinaryPath(pin, input)]),
  ];
  for (const cached of candidates) {
    const cachedVersion = readVersion(cached);
    if (isOpenCode2VersionAtLeast(cachedVersion, pin)) {
      return { path: cached, version: cachedVersion, source: 'installed', installed: false };
    }
  }

  if (!autoInstall) {
    const error = Object.assign(
      new Error('Unable to locate OpenCode 2. Set OPENCODE_BINARY or install @opencode/cli@2.'),
      { code: 'OPENCODE_CLI_MISSING' },
    );
    throw error;
  }

  const target = input.pin || (await (input.resolveLatestVersion || discoverLatestVersion)());
  if (!/^2\.\d+\.\d+$/.test(target) || !isOpenCode2VersionAtLeast(target)) {
    throw new Error(`Invalid stable OpenCode installation target: ${target}`);
  }
  const installedPath = await install({ ...input, version: target });
  const version = readVersion(installedPath);
  if (version !== target) {
    throw new Error(`Installed OpenCode version mismatch: expected ${target}, got ${version || 'unknown'}`);
  }
  return { path: installedPath, version, source: 'installed', installed: true };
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
      error: errorMessage(err),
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
    return { success: false, error: errorMessage(err) };
  }
}

// Keep Effect referenced cleanly for bundlers
export const _gatewayCliSupportReady = Effect.succeed(true);
