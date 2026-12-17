import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { errorMessage } from '../../core/values.ts';
import { defaultConfigLocations, type ConfigLocations } from '../../plugins/config-files.ts';
import {
  createPluginConfigStore,
  isPathSpec,
  parseNpmSpec,
  resolvePathSpec,
} from '../../plugins/plugin-config.ts';
import { dialUpstreamSocket, type DialUpstreamSocket } from '../realtime/upstream-ws.ts';
import {
  pcm16lePeakAbs,
  pcm16ToWav,
  type StreamingTranscriptionSession,
} from './dictation-ws.ts';

export const PLUGIN_STT_PROVIDER_PREFIX = 'plugin:';
const PLUGIN_STT_PROVIDER_PATTERN = /^plugin:[a-z0-9][a-z0-9._:-]{0,120}$/;
const SECRET_PLACEHOLDER_PATTERN = /^(?:[*•●·…]+|(?:sk-)?[*•●·…]+(?:.{0,4})?|<[^>]+>|\[[^\]]+\]|(?:your|enter|replace)[ _-].*(?:key|token).*)$/i;

export function isPluginSttProviderId(value: unknown): value is `plugin:${string}` {
  return typeof value === 'string' && PLUGIN_STT_PROVIDER_PATTERN.test(value);
}

export type AsrConfigFieldType = 'string' | 'boolean' | 'number' | 'select' | 'secret' | 'multiline';

export interface AsrConfigFieldOption {
  readonly value: string;
  readonly label: string;
}

export interface AsrConfigField {
  readonly key: string;
  readonly label: string;
  readonly type: AsrConfigFieldType;
  readonly description?: string;
  readonly placeholder?: string;
  readonly defaultValue?: string | number | boolean;
  readonly options?: readonly AsrConfigFieldOption[];
  readonly required?: boolean;
  readonly min?: number;
  readonly max?: number;
}

export interface AsrProviderDescriptor {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly source: 'builtin' | 'plugin';
  readonly pluginId?: string;
  readonly streaming: boolean;
  readonly directClient?: boolean;
  readonly available: boolean;
  readonly configured: boolean;
  readonly reason?: string;
  readonly installUrl?: string;
  readonly platforms?: readonly string[];
  readonly configSchema?: readonly AsrConfigField[];
}

export type YuriAsrClientAudioFormat = 'opus-20ms' | 'pcm16-16k';

export interface YuriAsrClientDriver {
  /** Content hash or version token used by clients to compile once and cache. */
  readonly hash?: string;
  /** Audio frame format pushed into `session.pushAudio(bytes)`. */
  readonly audioFormat: YuriAsrClientAudioFormat;
  /** Self-contained JS factory body: `(runtime) => ({ createSession(ticket, ctx) { ... } })`. */
  readonly code: string;
}

export interface YuriAsrDirectTicket {
  /** Opaque plugin-defined ticket JSON passed to `driver.createSession(ticket, ctx)`. */
  readonly ticket: Record<string, unknown>;
  /** Unix epoch ms after which the client must refresh the ticket from Host. */
  readonly expiresAt: number;
  /** Allowed WSS/HTTPS origins enforced by native client transport before opening sockets. */
  readonly allowedOrigins: readonly string[];
}

export interface ResolvedAsrClientDriver {
  readonly providerId: string;
  readonly hash: string;
  readonly audioFormat: YuriAsrClientAudioFormat;
  readonly code: string;
}

export interface ResolvedAsrDirectSession {
  readonly providerId: string;
  readonly driverHash: string;
  readonly audioFormat: YuriAsrClientAudioFormat;
  readonly expiresAt: number;
  readonly allowedOrigins: readonly string[];
  readonly ticket: Record<string, unknown>;
}

export interface YuriAsrStorage {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  delete(key: string): void;
}

export interface YuriAsrPluginContext {
  readonly platform: NodeJS.Platform;
  readonly fetch: typeof fetch;
  readonly dial: DialUpstreamSocket;
  readonly storage: YuriAsrStorage;
  readonly env: NodeJS.ProcessEnv;
  readonly dataDir: string;
}

export interface YuriAsrSessionContext extends YuriAsrPluginContext {
  readonly language?: string;
}

export interface YuriAsrStreamingSession {
  readonly requiredSampleRate?: number;
  readonly autoCommitSeconds?: number;
  connect(): Promise<void>;
  appendPcm16(chunk: Buffer): void;
  /** Optional zero-transcode path when client streams 16kHz mono length-prefixed 20ms Opus packets. */
  appendOpusFrames?(framedPackets: Buffer): void;
  commit(): void;
  clear?(): void;
  close(): void;
  on(event: 'partial', listener: (ev: { text: string }) => void): unknown;
  on(event: 'final', listener: (ev: { text: string }) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  removeAllListeners?(): unknown;
}

export interface YuriAsrProviderDefinition {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly installUrl?: string;
  readonly platforms?: readonly NodeJS.Platform[];
  readonly streaming?: boolean;
  /** True when the plugin's streaming session accepts raw 16kHz mono length-prefixed 20ms Opus packets via `appendOpusFrames`. */
  readonly acceptsOpusFrames?: boolean;
  readonly sampleRate?: number;
  readonly autoCommitSeconds?: number;
  readonly configSchema?: readonly AsrConfigField[];
  readonly secretFields?: readonly string[];
  readonly isConfigured?: (
    config: Record<string, unknown>,
    ctx: YuriAsrPluginContext,
  ) => boolean | Promise<boolean>;
  readonly checkAvailability?: (
    ctx: YuriAsrPluginContext,
  ) =>
    | { available: boolean; reason?: string; installUrl?: string }
    | Promise<{ available: boolean; reason?: string; installUrl?: string }>;
  readonly createStreamingSession?: (
    config: Record<string, unknown>,
    ctx: YuriAsrSessionContext,
  ) => YuriAsrStreamingSession | Promise<YuriAsrStreamingSession>;
  readonly transcribe?: (
    input: { audio: Buffer; contentType: string; language?: string },
    config: Record<string, unknown>,
    ctx: YuriAsrPluginContext,
  ) => Promise<{ transcript: string }>;
  /** Optional reusable client-side direct driver compiled once per hash on mobile/desktop clients. */
  readonly getClientDriver?: (
    ctx: YuriAsrPluginContext,
  ) => YuriAsrClientDriver | null | Promise<YuriAsrClientDriver | null>;
  /** Optional Host-minted ticket allowing clients to connect directly to upstream ASR without Relay hops. */
  readonly issueDirectTicket?: (
    config: Record<string, unknown>,
    ctx: YuriAsrSessionContext & { readonly forceRefresh?: boolean },
  ) => YuriAsrDirectTicket | null | Promise<YuriAsrDirectTicket | null>;
}

export interface YuriAsrPluginModule {
  readonly pluginId?: string;
  readonly providers?: readonly YuriAsrProviderDefinition[];
  readonly createAsrProviders?: (
    ctx: YuriAsrPluginContext,
  ) => readonly YuriAsrProviderDefinition[] | Promise<readonly YuriAsrProviderDefinition[]>;
  readonly default?:
    | YuriAsrPluginModule
    | ((ctx: YuriAsrPluginContext) => YuriAsrPluginModule | readonly YuriAsrProviderDefinition[] | Promise<YuriAsrPluginModule | readonly YuriAsrProviderDefinition[]>);
}

interface RegisteredPluginProvider {
  readonly id: `plugin:${string}`;
  readonly pluginId: string;
  readonly sourceSpec: string;
  readonly definition: YuriAsrProviderDefinition;
  readonly secretFields: ReadonlySet<string>;
}

interface StoredPluginConfigs {
  readonly configs: Record<string, Record<string, unknown>>;
  readonly updatedAt: number;
}

function sanitizeSegment(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/^@/, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'plugin';
}

function normalizeProviderId(pluginId: string, rawId: string): `plugin:${string}` {
  const trimmed = rawId.trim().toLowerCase();
  if (isPluginSttProviderId(trimmed)) return trimmed;
  const candidate = `${PLUGIN_STT_PROVIDER_PREFIX}${sanitizeSegment(pluginId)}:${sanitizeSegment(trimmed)}`;
  if (!isPluginSttProviderId(candidate)) {
    throw new Error(`Invalid ASR plugin provider id "${rawId}" in plugin "${pluginId}"`);
  }
  return candidate;
}

function atomicWritePrivateJson(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best-effort on platforms without POSIX chmod semantics.
  }
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function createPluginStorage(dataDir: string, pluginId: string): YuriAsrStorage {
  const filePath = path.join(
    dataDir,
    'speech',
    'asr-plugin-state',
    `${sanitizeSegment(pluginId)}.json`,
  );
  const readAll = (): Record<string, unknown> => {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  return {
    get<T = unknown>(key: string): T | undefined {
      return readAll()[key] as T | undefined;
    },
    set(key: string, value: unknown): void {
      const current = readAll();
      current[key] = value;
      atomicWritePrivateJson(filePath, current);
    },
    delete(key: string): void {
      const current = readAll();
      if (!(key in current)) return;
      delete current[key];
      atomicWritePrivateJson(filePath, current);
    },
  };
}

function secretFieldSet(def: YuriAsrProviderDefinition): Set<string> {
  const secrets = new Set<string>(def.secretFields ?? []);
  for (const field of def.configSchema ?? []) {
    if (field.type === 'secret') secrets.add(field.key);
  }
  return secrets;
}

function buildDefaultConfig(def: YuriAsrProviderDefinition): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  for (const field of def.configSchema ?? []) {
    if (field.defaultValue !== undefined) {
      defaults[field.key] = field.defaultValue;
    } else if (field.type === 'boolean') {
      defaults[field.key] = false;
    } else if (field.type === 'string' || field.type === 'secret' || field.type === 'multiline' || field.type === 'select') {
      defaults[field.key] = '';
    }
  }
  return defaults;
}

function resolveExportTarget(target: unknown): string | null {
  if (typeof target === 'string' && target.trim()) return target.trim();
  if (target && typeof target === 'object' && !Array.isArray(target)) {
    const obj = target as Record<string, unknown>;
    for (const key of ['bun', 'import', 'node', 'default', 'require']) {
      const resolved = resolveExportTarget(obj[key]);
      if (resolved) return resolved;
    }
  }
  return null;
}

function resolveAsrEntryFromPackageDir(dir: string): { entryPath: string; pluginId: string } | null {
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
  const exportsField = pkg.exports;
  let rel: string | null = null;
  if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
    const exportsObj = exportsField as Record<string, unknown>;
    rel = resolveExportTarget(exportsObj['./yuri-asr']);
  }
  if (!rel && pkg.yuri && typeof pkg.yuri === 'object' && !Array.isArray(pkg.yuri)) {
    rel = resolveExportTarget((pkg.yuri as Record<string, unknown>).asr);
  }
  if (!rel) return null;
  const entryPath = path.resolve(dir, rel);
  if (!fs.existsSync(entryPath) || !fs.statSync(entryPath).isFile()) return null;
  const pluginId = typeof pkg.name === 'string' && pkg.name.trim() ? pkg.name.trim() : path.basename(dir);
  return { entryPath, pluginId };
}

function resolveFromOpenCodeNpmCache(
  npmCacheDir: string,
  pkgName: string,
  requestedVersion?: string | null,
): { entryPath: string; pluginId: string } | null {
  const segments = pkgName.split('/');
  const parentDir = segments.length === 2 ? path.join(npmCacheDir, segments[0]!) : npmCacheDir;
  const baseName = segments[segments.length - 1]!;
  if (!fs.existsSync(parentDir)) return null;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(parentDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const prefix = `${baseName}@`;
  const matchingDirs = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
    .map((entry) => {
      const fullPath = path.join(parentDir, entry.name);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(fullPath).mtimeMs;
      } catch {
        // Ignore stat failures on transient cache entries.
      }
      return { name: entry.name, fullPath, mtimeMs };
    });

  const preferredOrder: string[] = [];
  if (requestedVersion?.trim()) preferredOrder.push(`${baseName}@${requestedVersion.trim()}`);
  preferredOrder.push(`${baseName}@latest`);

  matchingDirs.sort((a, b) => {
    const aIdx = preferredOrder.indexOf(a.name);
    const bIdx = preferredOrder.indexOf(b.name);
    if (aIdx !== -1 || bIdx !== -1) {
      if (aIdx === -1) return 1;
      if (bIdx === -1) return -1;
      return aIdx - bIdx;
    }
    return b.mtimeMs - a.mtimeMs;
  });

  for (const versionDir of matchingDirs) {
    const direct = resolveAsrEntryFromPackageDir(path.join(versionDir.fullPath, 'node_modules', ...segments));
    if (direct) return direct;

    let subEntries: fs.Dirent[];
    try {
      subEntries = fs.readdirSync(versionDir.fullPath, { withFileTypes: true });
    } catch {
      continue;
    }
    const installs = subEntries
      .filter((sub) => sub.isDirectory() && sub.name !== 'node_modules')
      .map((sub) => {
        const fullPath = path.join(versionDir.fullPath, sub.name);
        const numeric = /^\d+$/.test(sub.name) ? Number(sub.name) : NaN;
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(fullPath).mtimeMs;
        } catch {
          // Ignore transient cache directories.
        }
        return { fullPath, numeric, mtimeMs };
      })
      .sort((a, b) => {
        if (Number.isFinite(a.numeric) && Number.isFinite(b.numeric) && a.numeric !== b.numeric) {
          return b.numeric - a.numeric;
        }
        return b.mtimeMs - a.mtimeMs;
      });

    for (const install of installs) {
      const found = resolveAsrEntryFromPackageDir(path.join(install.fullPath, 'node_modules', ...segments));
      if (found) return found;
    }
  }
  return null;
}

function resolveAsrEntryFromSpec(
  spec: string,
  options: { home: string; cwd: string; dataDir: string; env: NodeJS.ProcessEnv },
): { entryPath: string; pluginId: string } | null {
  const trimmed = spec.trim();
  if (!trimmed) return null;

  if (isPathSpec(trimmed) || trimmed.startsWith('file://')) {
    const resolved = trimmed.startsWith('file://')
      ? new URL(trimmed).pathname
      : resolvePathSpec(trimmed, options.home, options.cwd);
    try {
      const stat = fs.statSync(resolved);
      if (stat.isDirectory()) return resolveAsrEntryFromPackageDir(resolved);
      if (stat.isFile()) {
        const parentPkg = resolveAsrEntryFromPackageDir(path.dirname(resolved));
        return {
          entryPath: resolved,
          pluginId: parentPkg?.pluginId ?? path.basename(resolved, path.extname(resolved)),
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  const parsed = parseNpmSpec(trimmed);
  if ('malformed' in parsed) return null;
  const pkgName = parsed.name;
  const cacheBase = options.env.XDG_CACHE_HOME || path.join(options.home, '.cache');
  const dataBase = options.env.XDG_DATA_HOME || path.join(options.home, '.local', 'share');
  const configBase = options.env.OPENCODE_CONFIG_DIR || path.join(options.home, '.config', 'opencode');
  const openCodeNpmCached = resolveFromOpenCodeNpmCache(
    path.join(cacheBase, 'opencode', 'npm'),
    pkgName,
    parsed.version,
  );
  if (openCodeNpmCached) return openCodeNpmCached;

  const candidateRoots = [
    path.join(cacheBase, 'opencode', 'node_modules'),
    path.join(dataBase, 'opencode', 'node_modules'),
    path.join(configBase, 'node_modules'),
    path.join(options.dataDir, 'plugins', 'node_modules'),
    path.join(options.cwd, 'node_modules'),
  ];
  for (const root of candidateRoots) {
    const candidateDir = path.join(root, ...pkgName.split('/'));
    const found = resolveAsrEntryFromPackageDir(candidateDir);
    if (found) return found;
  }
  try {
    const req = createRequire(import.meta.url);
    const pkgJsonPath = req.resolve(`${pkgName}/package.json`, { paths: [options.cwd, options.dataDir] });
    return resolveAsrEntryFromPackageDir(path.dirname(pkgJsonPath));
  } catch {
    return null;
  }
}

/** Wraps a plugin's streaming session into Gateway's DictationStreamManager (`committed` + `transcript`) contract. */
class PluginStreamingSessionAdapter extends EventEmitter implements StreamingTranscriptionSession {
  readonly requiredSampleRate: number;
  readonly autoCommitSeconds: number;
  private closed = false;
  private segmentSeq = 1;
  private currentSegmentId = 'plugin-seg-1';
  private currentSegmentCommitted = false;

  constructor(
    private readonly inner: YuriAsrStreamingSession,
    defaults: { sampleRate: number; autoCommitSeconds: number },
  ) {
    super();
    this.requiredSampleRate = inner.requiredSampleRate ?? defaults.sampleRate;
    this.autoCommitSeconds = inner.autoCommitSeconds ?? defaults.autoCommitSeconds;
    if (typeof inner.appendOpusFrames === 'function') {
      this.appendOpusFrames = (framedPackets: Buffer) => {
        if (this.closed) return;
        this.inner.appendOpusFrames?.(framedPackets);
      };
    }
    inner.on('partial', (ev) => {
      if (this.closed) return;
      const transcript = typeof ev?.text === 'string' ? ev.text : '';
      this.emit('transcript', { segmentId: this.currentSegmentId, transcript, isFinal: false });
    });
    inner.on('final', (ev) => {
      if (this.closed) return;
      const segmentId = this.currentSegmentId;
      if (!this.currentSegmentCommitted) {
        this.currentSegmentCommitted = true;
        this.emit('committed', { segmentId });
      }
      const transcript = typeof ev?.text === 'string' ? ev.text : '';
      this.emit('transcript', { segmentId, transcript, isFinal: true });
      this.segmentSeq += 1;
      this.currentSegmentId = `plugin-seg-${this.segmentSeq}`;
      this.currentSegmentCommitted = false;
    });
    inner.on('error', (err) => {
      if (!this.closed) this.emit('error', err instanceof Error ? err : new Error(String(err)));
    });
    inner.on('close', () => {
      if (!this.closed) {
        this.closed = true;
        this.emit('close');
      }
    });
  }

  async connect(): Promise<void> {
    await this.inner.connect();
  }

  appendPcm16(chunk: Buffer): void {
    if (this.closed) return;
    this.inner.appendPcm16(chunk);
  }

  readonly appendOpusFrames?: (framedPackets: Buffer) => void;

  commit(): void {
    if (this.closed) return;
    if (!this.currentSegmentCommitted) {
      this.currentSegmentCommitted = true;
      this.emit('committed', { segmentId: this.currentSegmentId });
    }
    this.inner.commit();
  }

  clear(): void {
    if (this.closed) return;
    this.inner.clear?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.inner.close();
    } catch {
      // Ignore plugin close errors.
    }
    this.inner.removeAllListeners?.();
  }
}

/** Fallback streaming wrapper when an ASR plugin only implements whole-clip `transcribe()`. */
class PluginBufferedTranscriptionSession extends EventEmitter implements StreamingTranscriptionSession {
  readonly requiredSampleRate: number;
  readonly autoCommitSeconds: number;
  private chunks: Buffer[] = [];
  private closed = false;
  private segmentSeq = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly transcribeFn: (audio: Buffer, contentType: string) => Promise<{ transcript: string }>,
    options: { sampleRate: number; autoCommitSeconds: number },
  ) {
    super();
    this.requiredSampleRate = options.sampleRate;
    this.autoCommitSeconds = options.autoCommitSeconds;
  }

  async connect(): Promise<void> {
    // Nothing to pre-connect for whole-clip transcription.
  }

  appendPcm16(chunk: Buffer): void {
    if (this.closed || !chunk.length) return;
    this.chunks.push(Buffer.from(chunk));
  }

  clear(): void {
    this.chunks = [];
  }

  commit(): void {
    if (this.closed) return;
    const pcm = Buffer.concat(this.chunks);
    this.chunks = [];
    this.segmentSeq += 1;
    const segmentId = `plugin-buf-${this.segmentSeq}`;
    this.emit('committed', { segmentId });
    this.queue = this.queue.then(async () => {
      if (this.closed) return;
      if (!pcm.length || pcm16lePeakAbs(pcm) < 300) {
        this.emit('transcript', { segmentId, transcript: '', isFinal: true });
        return;
      }
      try {
        const wav = pcm16ToWav(pcm, this.requiredSampleRate);
        const result = await this.transcribeFn(wav, 'audio/wav');
        if (!this.closed) {
          this.emit('transcript', { segmentId, transcript: (result?.transcript ?? '').trim(), isFinal: true });
        }
      } catch (error) {
        if (!this.closed) this.emit('error', error instanceof Error ? error : new Error(errorMessage(error)));
      }
    });
  }

  close(): void {
    this.closed = true;
    this.chunks = [];
  }
}

/** Extracts raw 16-bit PCM payload from a RIFF WAV buffer, or returns input as-is if raw PCM. */
function extractWavPcmOrRaw(audio: Buffer, contentType: string): Buffer {
  if (audio.length >= 44 && audio.toString('ascii', 0, 4) === 'RIFF' && audio.toString('ascii', 8, 12) === 'WAVE') {
    let offset = 12;
    while (offset + 8 <= audio.length) {
      const id = audio.toString('ascii', offset, offset + 4);
      const size = audio.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      if (id === 'data') {
        return audio.subarray(dataStart, Math.min(audio.length, dataStart + size));
      }
      offset = dataStart + size + (size % 2);
    }
  }
  if (contentType.includes('pcm')) return audio;
  throw new Error('Streaming-only ASR plugin requires audio/wav or audio/pcm for file transcription');
}

export interface AsrPluginRegistryDeps {
  readonly dataDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fetchImpl: typeof fetch;
  readonly dial?: DialUpstreamSocket;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
  readonly cwd?: string;
  readonly configLocations?: () => ConfigLocations;
  readonly initialProviders?: ReadonlyArray<{ pluginId: string; definition: YuriAsrProviderDefinition }>;
}

export function createAsrPluginRegistry(deps: AsrPluginRegistryDeps) {
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? os.homedir();
  const cwd = deps.cwd ?? process.cwd();
  const dial = deps.dial ?? dialUpstreamSocket;
  const configFilePath = path.join(deps.dataDir, 'speech', 'asr-plugin-configs.json');
  const pluginConfigStore = createPluginConfigStore(deps.configLocations ?? defaultConfigLocations);

  const manualProviders = new Map<`plugin:${string}`, RegisteredPluginProvider>();
  const discoveredProviders = new Map<`plugin:${string}`, RegisteredPluginProvider>();
  const driverCache = new Map<string, ResolvedAsrClientDriver>();
  const loadErrors = new Map<string, string>();
  let loaded = false;
  let lastSpecFingerprint = '';
  let loadingPromise: Promise<void> | null = null;

  const readStoredConfigs = (): StoredPluginConfigs => {
    try {
      const raw = JSON.parse(fs.readFileSync(configFilePath, 'utf8')) as Partial<StoredPluginConfigs>;
      if (raw && typeof raw === 'object' && raw.configs && typeof raw.configs === 'object') {
        return {
          configs: raw.configs as Record<string, Record<string, unknown>>,
          updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
        };
      }
    } catch {
      // Missing or unreadable falls back to empty config map.
    }
    return { configs: {}, updatedAt: 0 };
  };

  const writeStoredConfigs = (next: StoredPluginConfigs): void => {
    atomicWritePrivateJson(configFilePath, next);
  };

  const makeContext = (pluginId: string): YuriAsrPluginContext => ({
    platform,
    fetch: deps.fetchImpl,
    dial,
    storage: createPluginStorage(deps.dataDir, pluginId),
    env: deps.env,
    dataDir: deps.dataDir,
  });

  const registerManual = (pluginId: string, definition: YuriAsrProviderDefinition): `plugin:${string}` => {
    const id = normalizeProviderId(pluginId, definition.id);
    manualProviders.set(id, {
      id,
      pluginId,
      sourceSpec: 'builtin:registered',
      definition,
      secretFields: secretFieldSet(definition),
    });
    return id;
  };

  for (const item of deps.initialProviders ?? []) {
    registerManual(item.pluginId, item.definition);
  }

  const allProviders = (): ReadonlyArray<RegisteredPluginProvider> => {
    const merged = new Map<`plugin:${string}`, RegisteredPluginProvider>();
    for (const [id, entry] of discoveredProviders) merged.set(id, entry);
    for (const [id, entry] of manualProviders) merged.set(id, entry);
    return [...merged.values()];
  };

  const getEntry = (providerId: string): RegisteredPluginProvider | undefined =>
    manualProviders.get(providerId as `plugin:${string}`) ??
    discoveredProviders.get(providerId as `plugin:${string}`);

  const discoverSpecs = (): string[] => {
    const specs: string[] = [];
    const seen = new Set<string>();
    const push = (spec: string) => {
      const trimmed = spec.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      specs.push(trimmed);
    };

    const envList = deps.env.YURI_ASR_PLUGINS;
    if (typeof envList === 'string' && envList.trim()) {
      for (const raw of envList.split(path.delimiter)) {
        for (const piece of raw.split(',')) {
          push(piece);
        }
      }
    }

    try {
      const entries = pluginConfigStore.listEntries(null);
      for (const entry of entries) {
        if (entry.scope === 'user' && entry.spec) {
          push(entry.spec);
        }
      }
    } catch {
      // Missing or malformed opencode.jsonc must not break voice service.
    }

    return specs;
  };

  const loadModuleProviders = async (
    entryPath: string,
    fallbackPluginId: string,
  ): Promise<{ pluginId: string; providers: readonly YuriAsrProviderDefinition[] }> => {
    const stat = fs.statSync(entryPath);
    const url = `${pathToFileURL(entryPath).href}?v=${Math.trunc(stat.mtimeMs)}`;
    const mod = (await import(url)) as YuriAsrPluginModule;
    const rawDefault = mod?.default;
    let resolved: YuriAsrPluginModule | readonly YuriAsrProviderDefinition[] | undefined;

    if (typeof rawDefault === 'function') {
      resolved = await rawDefault(makeContext(fallbackPluginId));
    } else if (rawDefault && typeof rawDefault === 'object') {
      resolved = rawDefault;
    } else {
      resolved = mod;
    }

    if (Array.isArray(resolved)) {
      return { pluginId: fallbackPluginId, providers: resolved };
    }
    const obj = (resolved ?? mod) as YuriAsrPluginModule;
    const pluginId = typeof obj.pluginId === 'string' && obj.pluginId.trim() ? obj.pluginId.trim() : fallbackPluginId;
    if (typeof obj.createAsrProviders === 'function') {
      const list = await obj.createAsrProviders(makeContext(pluginId));
      return { pluginId, providers: Array.isArray(list) ? list : [] };
    }
    return {
      pluginId,
      providers: Array.isArray(obj.providers) ? obj.providers : [],
    };
  };

  const computeSpecsFingerprint = (specs: readonly string[]): string => {
    const entries = specs.map((spec) => {
      const located = resolveAsrEntryFromSpec(spec, { home, cwd, dataDir: deps.dataDir, env: deps.env });
      if (!located) return [spec, null, 0] as const;
      let mtime = 0;
      try {
        mtime = Math.trunc(fs.statSync(located.entryPath).mtimeMs);
      } catch {
        mtime = 0;
      }
      return [spec, located.entryPath, mtime] as const;
    });
    return JSON.stringify(entries);
  };

  const reload = async (): Promise<void> => {
    const nextDiscovered = new Map<`plugin:${string}`, RegisteredPluginProvider>();
    loadErrors.clear();
    const specs = discoverSpecs();
    lastSpecFingerprint = computeSpecsFingerprint(specs);
    for (const spec of specs) {
      const located = resolveAsrEntryFromSpec(spec, { home, cwd, dataDir: deps.dataDir, env: deps.env });
      if (!located) continue;
      try {
        const { pluginId, providers } = await loadModuleProviders(located.entryPath, located.pluginId);
        for (const def of providers) {
          if (!def || typeof def.id !== 'string' || !def.id.trim() || typeof def.name !== 'string' || !def.name.trim()) {
            continue;
          }
          if (typeof def.createStreamingSession !== 'function' && typeof def.transcribe !== 'function') {
            continue;
          }
          const id = normalizeProviderId(pluginId, def.id);
          nextDiscovered.set(id, {
            id,
            pluginId,
            sourceSpec: spec,
            definition: def,
            secretFields: secretFieldSet(def),
          });
        }
      } catch (error) {
        loadErrors.set(spec, errorMessage(error));
      }
    }
    discoveredProviders.clear();
    driverCache.clear();
    for (const [id, entry] of nextDiscovered) {
      discoveredProviders.set(id, entry);
    }
    loaded = true;
  };

  const ensureLoaded = async (): Promise<void> => {
    const fingerprint = computeSpecsFingerprint(discoverSpecs());
    if (loaded && fingerprint === lastSpecFingerprint) return;
    loadingPromise ??= reload().finally(() => {
      loadingPromise = null;
    });
    await loadingPromise;
  };

  const getEffectiveConfig = (entry: RegisteredPluginProvider): Record<string, unknown> => {
    const stored = readStoredConfigs().configs[entry.id] ?? {};
    return { ...buildDefaultConfig(entry.definition), ...stored };
  };

  const getPublicConfig = (providerId: string): Record<string, unknown> => {
    const entry = getEntry(providerId);
    if (!entry) return {};
    const effective = getEffectiveConfig(entry);
    const view: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(effective)) {
      if (entry.secretFields.has(key)) {
        view[`${key}Configured`] = typeof value === 'string' ? value.trim().length > 0 : Boolean(value);
      } else {
        view[key] = value;
      }
    }
    for (const secretKey of entry.secretFields) {
      if (!(`${secretKey}Configured` in view)) {
        view[`${secretKey}Configured`] = false;
      }
    }
    return view;
  };

  const saveConfig = async (providerId: string, patch: unknown): Promise<Record<string, unknown>> => {
    await ensureLoaded();
    const entry = getEntry(providerId);
    if (!entry) throw Object.assign(new Error(`Unknown ASR plugin provider: ${providerId}`), { status: 404 });
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new TypeError('Invalid ASR plugin config');
    }
    const store = readStoredConfigs();
    const current = { ...buildDefaultConfig(entry.definition), ...(store.configs[entry.id] ?? {}) };
    const schemaByKey = new Map((entry.definition.configSchema ?? []).map((f) => [f.key, f]));

    for (const [key, rawValue] of Object.entries(patch as Record<string, unknown>)) {
      if (key.endsWith('Configured')) continue;
      const field = schemaByKey.get(key);
      if (entry.secretFields.has(key)) {
        if (typeof rawValue !== 'string') throw new TypeError(`Invalid secret field "${key}"`);
        const trimmed = rawValue.trim();
        if (trimmed && SECRET_PLACEHOLDER_PATTERN.test(trimmed)) {
          throw new TypeError(`Refusing placeholder value for secret field "${key}"`);
        }
        current[key] = trimmed;
        continue;
      }
      if (field) {
        if (field.type === 'boolean') {
          if (typeof rawValue !== 'boolean') throw new TypeError(`Field "${key}" must be boolean`);
          current[key] = rawValue;
        } else if (field.type === 'number') {
          const num = Number(rawValue);
          if (!Number.isFinite(num)) throw new TypeError(`Field "${key}" must be a number`);
          if (field.min !== undefined && num < field.min) throw new TypeError(`Field "${key}" below minimum`);
          if (field.max !== undefined && num > field.max) throw new TypeError(`Field "${key}" above maximum`);
          current[key] = num;
        } else {
          if (typeof rawValue !== 'string') throw new TypeError(`Field "${key}" must be string`);
          if (field.type === 'select' && field.options?.length && !field.options.some((o) => o.value === rawValue)) {
            throw new TypeError(`Invalid option for "${key}"`);
          }
          current[key] = field.type === 'multiline' ? rawValue : rawValue.trim();
        }
      } else if (
        typeof rawValue === 'string' ||
        typeof rawValue === 'number' ||
        typeof rawValue === 'boolean'
      ) {
        current[key] = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
      }
    }

    writeStoredConfigs({
      configs: { ...store.configs, [entry.id]: current },
      updatedAt: Date.now(),
    });
    return getPublicConfig(entry.id);
  };

  const sanitizeInstallUrl = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 512) return undefined;
    return /^https?:\/\/\S+$/i.test(trimmed) ? trimmed : undefined;
  };

  const evaluateProvider = async (entry: RegisteredPluginProvider): Promise<AsrProviderDescriptor> => {
    const def = entry.definition;
    const ctx = makeContext(entry.pluginId);
    let available = true;
    let reason: string | undefined;
    let installUrl = sanitizeInstallUrl(def.installUrl);

    if (def.platforms && def.platforms.length > 0 && !def.platforms.includes(platform)) {
      available = false;
      reason = `platform_unsupported:${platform}`;
    } else if (typeof def.checkAvailability === 'function') {
      try {
        const probe = await def.checkAvailability(ctx);
        available = Boolean(probe?.available);
        reason = probe?.reason;
        installUrl = sanitizeInstallUrl(probe?.installUrl) ?? installUrl;
      } catch (error) {
        available = false;
        reason = errorMessage(error);
      }
    }

    const effective = getEffectiveConfig(entry);
    let configured = true;
    if (typeof def.isConfigured === 'function') {
      try {
        configured = Boolean(await def.isConfigured(effective, ctx));
      } catch {
        configured = false;
      }
    } else if (def.configSchema?.length) {
      configured = def.configSchema.every((field) => {
        if (!field.required) return true;
        const val = effective[field.key];
        return typeof val === 'string' ? val.trim().length > 0 : val !== undefined && val !== null;
      });
    }

    return {
      id: entry.id,
      name: def.name,
      ...(def.description ? { description: def.description } : {}),
      source: 'plugin',
      pluginId: entry.pluginId,
      streaming: def.streaming ?? typeof def.createStreamingSession === 'function',
      ...(typeof def.getClientDriver === 'function' && typeof def.issueDirectTicket === 'function'
        ? { directClient: true }
        : {}),
      available,
      configured,
      ...(reason ? { reason } : {}),
      ...(installUrl ? { installUrl } : {}),
      ...(def.platforms ? { platforms: [...def.platforms] } : {}),
      ...(def.configSchema ? { configSchema: def.configSchema } : {}),
    };
  };

  const listDescriptors = async (): Promise<AsrProviderDescriptor[]> => {
    await ensureLoaded();
    const entries = allProviders();
    return Promise.all(entries.map((entry) => evaluateProvider(entry)));
  };

  const getDescriptor = async (providerId: string): Promise<AsrProviderDescriptor | null> => {
    await ensureLoaded();
    const entry = getEntry(providerId);
    if (!entry) return null;
    return evaluateProvider(entry);
  };

  const getRevision = (): string => {
    const store = readStoredConfigs();
    const summary = allProviders().map((entry) => [entry.id, getPublicConfig(entry.id)]);
    return createHash('sha256')
      .update(JSON.stringify({ updatedAt: store.updatedAt, summary }))
      .digest('hex')
      .slice(0, 16);
  };

  const createStreamingSession = async (
    providerId: string,
    options: { language?: string } = {},
  ): Promise<{ session: StreamingTranscriptionSession } | { error: string; retryable: boolean; reasonCode: string }> => {
    await ensureLoaded();
    const entry = getEntry(providerId);
    if (!entry) {
      return {
        error: `ASR plugin "${providerId}" is not installed on this host`,
        retryable: false,
        reasonCode: 'asr_plugin_not_found',
      };
    }
    const descriptor = await evaluateProvider(entry);
    if (!descriptor.available) {
      return {
        error: descriptor.reason || `ASR plugin "${descriptor.name}" is unavailable on ${platform}`,
        retryable: false,
        reasonCode: 'asr_plugin_unavailable',
      };
    }
    if (!descriptor.configured) {
      return {
        error: `ASR plugin "${descriptor.name}" is not configured`,
        retryable: false,
        reasonCode: 'stt_not_configured',
      };
    }

    const effective = getEffectiveConfig(entry);
    const ctx: YuriAsrSessionContext = {
      ...makeContext(entry.pluginId),
      ...(options.language ? { language: options.language } : {}),
    };
    const def = entry.definition;
    const sampleRate = def.sampleRate ?? 16_000;

    if (typeof def.createStreamingSession === 'function') {
      try {
        const inner = await def.createStreamingSession(effective, ctx);
        const adapter = new PluginStreamingSessionAdapter(inner, {
          sampleRate,
          autoCommitSeconds: def.autoCommitSeconds ?? 0,
        });
        await adapter.connect();
        return { session: adapter };
      } catch (error) {
        return {
          error: errorMessage(error),
          retryable: true,
          reasonCode: 'asr_plugin_error',
        };
      }
    }

    if (typeof def.transcribe === 'function') {
      const session = new PluginBufferedTranscriptionSession(
        (audio, contentType) => def.transcribe!({ audio, contentType, language: options.language }, effective, ctx),
        { sampleRate, autoCommitSeconds: def.autoCommitSeconds ?? 15 },
      );
      await session.connect();
      return { session };
    }

    return {
      error: `ASR plugin "${descriptor.name}" does not provide transcription`,
      retryable: false,
      reasonCode: 'asr_plugin_unavailable',
    };
  };

  const transcribeAudio = async (
    providerId: string,
    input: { audio: Buffer; contentType: string; language?: string },
  ): Promise<{ transcript: string }> => {
    await ensureLoaded();
    const entry = getEntry(providerId);
    if (!entry) throw Object.assign(new Error(`ASR plugin "${providerId}" is not installed`), { status: 404 });
    const descriptor = await evaluateProvider(entry);
    if (!descriptor.available) {
      throw Object.assign(new Error(descriptor.reason || `ASR plugin "${descriptor.name}" is unavailable`), { status: 503 });
    }
    if (!descriptor.configured) {
      throw Object.assign(new Error(`ASR plugin "${descriptor.name}" is not configured`), { status: 400 });
    }
    const effective = getEffectiveConfig(entry);
    const ctx = makeContext(entry.pluginId);
    if (typeof entry.definition.transcribe === 'function') {
      return entry.definition.transcribe(input, effective, ctx);
    }
    if (typeof entry.definition.createStreamingSession === 'function') {
      const pcm = extractWavPcmOrRaw(input.audio, input.contentType);
      const created = await createStreamingSession(providerId, { language: input.language });
      if ('error' in created) throw Object.assign(new Error(created.error), { status: 502 });
      const { session } = created;
      return new Promise<{ transcript: string }>((resolve, reject) => {
        let settled = false;
        let lastPartial = '';
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          session.close();
          resolve({ transcript: lastPartial.trim() });
        }, 30_000);
        const done = (err: Error | null, text?: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          session.close();
          if (err) reject(err);
          else resolve({ transcript: (text ?? '').trim() });
        };
        session.on('transcript', (ev: { transcript?: string; isFinal?: boolean }) => {
          const text = typeof ev?.transcript === 'string' ? ev.transcript : '';
          if (text) lastPartial = text;
          if (ev?.isFinal) done(null, text || lastPartial);
        });
        session.on('error', (err: Error) => done(err));
        const chunkBytes = 3200;
        for (let offset = 0; offset < pcm.length; offset += chunkBytes) {
          session.appendPcm16(pcm.subarray(offset, Math.min(pcm.length, offset + chunkBytes)));
        }
        session.commit();
      });
    }
    throw Object.assign(new Error(`ASR plugin "${descriptor.name}" does not support transcription`), { status: 503 });
  };

  const supportsOpusFrames = async (providerId: string): Promise<boolean> => {
    await ensureLoaded();
    const entry = getEntry(providerId);
    return Boolean(entry?.definition.acceptsOpusFrames);
  };

  const MAX_CLIENT_DRIVER_CODE_BYTES = 256 * 1024;
  const MAX_DIRECT_TICKET_JSON_BYTES = 32 * 1024;
  const MAX_DIRECT_TICKET_TTL_MS = 24 * 3600 * 1000;

  const isDisallowedDirectHost = (hostname: string): boolean => {
    const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!h || h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '::') return true;
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (ipv4) {
      const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
      if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
        return true;
      }
    }
    return false;
  };

  const sanitizeAllowedOrigins = (raw: unknown): string[] | null => {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8) return null;
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (typeof item !== 'string' || !item.trim() || item.length > 256) return null;
      let parsed: URL;
      try {
        parsed = new URL(item.trim());
      } catch {
        return null;
      }
      if ((parsed.protocol !== 'wss:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
        return null;
      }
      if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
      if (parsed.search || parsed.hash) return null;
      if (isDisallowedDirectHost(parsed.hostname)) return null;
      const origin = `${parsed.protocol}//${parsed.host}`;
      if (!seen.has(origin)) {
        seen.add(origin);
        out.push(origin);
      }
    }
    return out.length > 0 ? out : null;
  };

  const getClientDriver = async (providerId: string): Promise<ResolvedAsrClientDriver | null> => {
    await ensureLoaded();
    const entry = getEntry(providerId);
    if (!entry || typeof entry.definition.getClientDriver !== 'function') return null;
    const cached = driverCache.get(entry.id);
    if (cached) return cached;
    const raw = await entry.definition.getClientDriver(makeContext(entry.pluginId));
    if (!raw || typeof raw !== 'object') return null;
    const audioFormat = raw.audioFormat;
    if (audioFormat !== 'opus-20ms' && audioFormat !== 'pcm16-16k') return null;
    if (typeof raw.code !== 'string' || raw.code.trim().length === 0) return null;
    if (Buffer.byteLength(raw.code, 'utf8') > MAX_CLIENT_DRIVER_CODE_BYTES) return null;
    const computedHash = createHash('sha256')
      .update(audioFormat)
      .update('\0')
      .update(raw.code)
      .digest('hex')
      .slice(0, 32);
    const hash = typeof raw.hash === 'string' && /^[a-zA-Z0-9._-]{8,64}$/.test(raw.hash)
      ? raw.hash
      : computedHash;
    const resolved: ResolvedAsrClientDriver = {
      providerId: entry.id,
      hash,
      audioFormat,
      code: raw.code,
    };
    driverCache.set(entry.id, resolved);
    return resolved;
  };

  const issueDirectSession = async (
    providerId: string,
    options: { forceRefresh?: boolean; language?: string } = {},
  ): Promise<ResolvedAsrDirectSession | null> => {
    await ensureLoaded();
    const entry = getEntry(providerId);
    if (!entry || typeof entry.definition.issueDirectTicket !== 'function' || typeof entry.definition.getClientDriver !== 'function') {
      return null;
    }
    const descriptor = await evaluateProvider(entry);
    if (!descriptor.available || !descriptor.configured) return null;
    const driver = await getClientDriver(entry.id);
    if (!driver) return null;
    const effective = getEffectiveConfig(entry);
    const ctx = {
      ...makeContext(entry.pluginId),
      ...(options.language ? { language: options.language } : {}),
      ...(options.forceRefresh ? { forceRefresh: true } : {}),
    };
    const issued = await entry.definition.issueDirectTicket(effective, ctx);
    if (!issued || typeof issued !== 'object') return null;
    if (!issued.ticket || typeof issued.ticket !== 'object' || Array.isArray(issued.ticket)) return null;
    const ticketBytes = Buffer.byteLength(JSON.stringify(issued.ticket), 'utf8');
    if (ticketBytes > MAX_DIRECT_TICKET_JSON_BYTES) return null;
    const allowedOrigins = sanitizeAllowedOrigins(issued.allowedOrigins);
    if (!allowedOrigins) return null;
    const now = Date.now();
    if (typeof issued.expiresAt !== 'number' || !Number.isFinite(issued.expiresAt) || issued.expiresAt <= now + 5_000) {
      return null;
    }
    const expiresAt = Math.min(Math.trunc(issued.expiresAt), now + MAX_DIRECT_TICKET_TTL_MS);
    return {
      providerId: entry.id,
      driverHash: driver.hash,
      audioFormat: driver.audioFormat,
      expiresAt,
      allowedOrigins,
      ticket: issued.ticket,
    };
  };

  return {
    register: registerManual,
    reload,
    ensureLoaded,
    has: (providerId: string) => Boolean(getEntry(providerId)),
    supportsOpusFrames,
    getClientDriver,
    issueDirectSession,
    listDescriptors,
    getDescriptor,
    getPublicConfig,
    saveConfig,
    getRevision,
    getLoadErrors: () => Object.fromEntries(loadErrors),
    createStreamingSession,
    transcribeAudio,
  };
}

export type AsrPluginRegistry = ReturnType<typeof createAsrPluginRegistry>;
