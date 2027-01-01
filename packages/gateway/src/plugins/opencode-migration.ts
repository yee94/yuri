import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse, type ParseError } from 'jsonc-parser';
import {
  isPlainObject,
  writeConfig,
  yuriConfigFilePath,
  type ConfigLocations,
  type ConfigObject,
} from './config-files.ts';
import type {
  ConfigPatchChanges,
  ConfigPatchResult,
  ProviderConfig,
  SharedPluginConfig,
  SwarmConfigFeature,
  YuriSharedConfigDocument,
} from '../domains/swarm/config/types.ts';

export const OPENCODE_MIGRATION_STATE_FILE = '.opencode-migration.json';

const ENTITY_ID_PATTERN = /^[a-z0-9_][a-z0-9._:@/-]{0,127}$/i;
const SENSITIVE_KEY_RE =
  /(?:api[_-]?key|secret|token|password|passwd|authorization|x-api-key|cookie|private[_-]?key|credential|access[_-]?key|client[_-]?secret|bearer)/i;
const SENSITIVE_HEADER_KEY_RE = /^x-.*(?:key|token|secret|auth)/i;
const RAW_SECRET_RE = /^(?:sk-|ghp_|gho_|github_pat_|glpat-|xox[baprs]-|AIza|Bearer\s+|Basic\s+)/i;

const NATIVE_GLOBAL_FILES = ['config.json', 'opencode.json', 'opencode.jsonc'] as const;
/** Local-only OpenCode top-level compatible fields (NEVER copied to Swarm sync partition). */
const LOCAL_ONLY_COMPAT_KEYS = ['permission', 'permissions'] as const;
/** Portable non-secret OpenCode top-level compatible fields. */
const PORTABLE_COMPAT_KEYS = [
  'lsp',
  'experimental',
  'model',
  'small_model',
  'default_agent',
  'disabled_providers',
  'enabled_providers',
  'instructions',
  'formatter',
  'compaction',
  'watcher',
  'autoupdate',
  'share',
  'snapshot',
] as const;

export interface OpenCodeMigrationState {
  readonly pluginList?: boolean;
  readonly version: 1;
  readonly status: 'completed' | 'failed';
  readonly completedAt?: number;
  readonly updatedAt: number;
  readonly attempts: number;
  readonly sourceFiles: readonly string[];
  readonly strippedSecretFields?: readonly string[];
  readonly lastError?: {
    readonly code: string;
    readonly message: string;
  };
}

export interface OpenCodeMigrationResult {
  readonly status: 'already_completed' | 'completed' | 'failed';
  readonly migrated: boolean;
  readonly sourceFiles: readonly string[];
  readonly strippedSecretFields: readonly string[];
  readonly error?: { readonly code: string; readonly message: string };
}

export interface ExtractedOpenCodeCompat {
  readonly sourceFiles: readonly string[];
  readonly plugins: Record<string, SharedPluginConfig>;
  readonly providers: Record<string, ProviderConfig>;
  readonly mcp: Record<string, Record<string, unknown>>;
  readonly agents: Record<string, Record<string, unknown>>;
  readonly commands: Record<string, Record<string, unknown>>;
  readonly skills: Record<string, Record<string, unknown>>;
  readonly preferences: Record<string, unknown>;
  /** Local-only OpenCode settings (e.g. `permission`, `lsp`, `experimental`) written to local yuri.jsonc. */
  readonly localCompat: Record<string, unknown>;
  readonly strippedSecretFields: readonly string[];
}

function isPathLikeSpec(spec: string): boolean {
  return (
    spec.startsWith('file://') ||
    spec.startsWith('/') ||
    spec.startsWith('./') ||
    spec.startsWith('../') ||
    spec.startsWith('~') ||
    path.win32.isAbsolute(spec)
  );
}

function resolveLocalPluginSpec(spec: string, homedir: string, baseDir: string): string {
  if (spec.startsWith('file://')) {
    try {
      return path.resolve(fileURLToPath(spec));
    } catch {
      return spec;
    }
  }
  if (spec === '~') return path.resolve(homedir);
  if (spec.startsWith('~/')) return path.resolve(homedir, spec.slice(2));
  if (spec.startsWith('./') || spec.startsWith('../')) return path.resolve(baseDir, spec);
  if (path.win32.isAbsolute(spec)) return spec;
  return path.resolve(spec);
}

function parseNpmName(spec: string): string | null {
  if (!spec || isPathLikeSpec(spec)) return null;
  let atIdx: number;
  if (spec.startsWith('@')) {
    const slashIdx = spec.indexOf('/');
    if (slashIdx < 2 || slashIdx === spec.length - 1) return null;
    atIdx = spec.indexOf('@', slashIdx + 1);
  } else {
    atIdx = spec.indexOf('@');
    if (atIdx === 0) return null;
  }
  return atIdx === -1 ? spec : spec.slice(0, atIdx);
}

export function sanitizePluginEntityId(raw: string, fallbackIndex = 0): string {
  const cleaned = raw
    .trim()
    .replace(/^@/, '')
    .replace(/\//g, '-')
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/^[^a-zA-Z0-9_]+/, '')
    .slice(0, 120);
  if (cleaned && ENTITY_ID_PATTERN.test(cleaned)) return cleaned;
  return `plugin-${fallbackIndex}`;
}

export function derivePluginKeyFromSpec(spec: string, index = 0): string {
  if (isPathLikeSpec(spec)) {
    const stripped = spec.startsWith('file://') ? resolveLocalPluginSpec(spec, os.homedir(), process.cwd()) : spec;
    const base = path.basename(stripped).replace(/\.(?:js|ts|mjs|cjs)$/i, '');
    return sanitizePluginEntityId(base || `local-plugin-${index}`, index);
  }
  const npmName = parseNpmName(spec);
  if (npmName) return sanitizePluginEntityId(npmName, index);
  return sanitizePluginEntityId(spec, index);
}

export function sanitizeValueStripSecrets(
  value: unknown,
  prefix: string,
  stripped: string[],
  inHeaders = false,
): unknown {
  if (typeof value === 'string') {
    if (RAW_SECRET_RE.test(value.trim())) {
      stripped.push(prefix || '$');
      return undefined;
    }
    return value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const cleaned = sanitizeValueStripSecrets(value[i], `${prefix}[${i}]`, stripped, false);
      if (cleaned !== undefined) out.push(cleaned);
    }
    return out;
  }
  if (!isPlainObject(value)) return value;
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === 'secretRef' && typeof value.secretRef === 'string') {
    return { secretRef: value.secretRef };
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const fieldPath = prefix ? `${prefix}.${key}` : key;
    const isSensitiveKey =
      (SENSITIVE_KEY_RE.test(key) && key !== 'secretRef') || (inHeaders && SENSITIVE_HEADER_KEY_RE.test(key));
    if (isSensitiveKey) {
      if (isPlainObject(entry) && Object.keys(entry).length === 1 && typeof entry.secretRef === 'string') {
        out[key] = { secretRef: entry.secretRef };
      } else {
        stripped.push(fieldPath);
      }
      continue;
    }
    if (typeof entry === 'string' && RAW_SECRET_RE.test(entry.trim())) {
      stripped.push(fieldPath);
      continue;
    }
    if (isPlainObject(entry)) {
      const nextIsHeaders = key.toLowerCase() === 'headers';
      const cleanedObj = sanitizeValueStripSecrets(entry, fieldPath, stripped, nextIsHeaders) as Record<string, unknown>;
      if (Object.keys(cleanedObj).length > 0 || Object.keys(entry).length === 0) {
        out[key] = cleanedObj;
      }
      continue;
    }
    const cleaned = sanitizeValueStripSecrets(entry, fieldPath, stripped, false);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}

export function sanitizeObjectStripSecrets(
  value: Record<string, unknown>,
  prefix: string,
  stripped: string[],
  inHeaders = false,
): Record<string, unknown> {
  return sanitizeValueStripSecrets(value, prefix, stripped, inHeaders) as Record<string, unknown>;
}

function sanitizeHttpBaseUrl(rawUrl: string, stripped: string[], fieldPath: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) {
    stripped.push(`${fieldPath}.credentials`);
    parsed.username = '';
    parsed.password = '';
  }
  return parsed.toString().replace(/\/$/, rawUrl.trim().endsWith('/') ? '/' : '');
}

function readJsoncStrict(filePath: string): { exists: false } | { exists: true; ok: true; value: ConfigObject } | { exists: true; ok: false; code: string; message: string } {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false };
    return {
      exists: true,
      ok: false,
      code: 'SOURCE_UNREADABLE',
      message: `Failed to read ${path.basename(filePath)}`,
    };
  }
  const errors: ParseError[] = [];
  const parsed: unknown = parse(text.replace(/^\uFEFF/, ''), errors, {
    allowTrailingComma: true,
    allowEmptyContent: true,
  });
  if (errors.length > 0 || (parsed !== undefined && !isPlainObject(parsed))) {
    return {
      exists: true,
      ok: false,
      code: 'INVALID_JSONC',
      message: `Invalid JSONC syntax in ${path.basename(filePath)}`,
    };
  }
  return { exists: true, ok: true, value: (parsed as ConfigObject | undefined) ?? {} };
}

function normalizePluginEntryObject(
  rawSpec: string,
  baseDir: string,
  opts: {
    enabled?: boolean;
    disabled?: boolean;
    options?: Record<string, unknown>;
    version?: string;
    digest?: string;
    permissions?: readonly string[];
  },
  stripped: string[],
  fieldPrefix: string,
): SharedPluginConfig {
  const isLocal = isPathLikeSpec(rawSpec);
  const resolvedLocal = isLocal ? resolveLocalPluginSpec(rawSpec, os.homedir(), baseDir) : undefined;
  let enabled = true;
  if (opts.enabled === false || opts.disabled === true) enabled = false;

  const rawOptions = opts.options ? { ...opts.options } : undefined;
  if (rawOptions && typeof rawOptions.enabled === 'boolean') {
    if (rawOptions.enabled === false) enabled = false;
    delete rawOptions.enabled;
  }
  const safeOptions = rawOptions ? sanitizeObjectStripSecrets(rawOptions, `${fieldPrefix}.options`, stripped) : undefined;
  const permissions = Array.isArray(opts.permissions)
    ? opts.permissions.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined;

  return {
    ...(isLocal ? { localPath: resolvedLocal } : { package: rawSpec }),
    enabled,
    ...(typeof opts.version === 'string' && opts.version.trim() ? { version: opts.version.trim() } : {}),
    ...(typeof opts.digest === 'string' && opts.digest.trim() ? { digest: opts.digest.trim() } : {}),
    ...(safeOptions && Object.keys(safeOptions).length > 0 ? { options: safeOptions } : {}),
    ...(permissions && permissions.length > 0 ? { permissions } : {}),
  };
}

/** Keep explicit IDs only when the package name cannot reconstruct the sync key. */
export function pluginFileEntry(entry: SharedPluginConfig, id?: string): unknown {
  const { package: pkg, localPath, enabled, options, ...extra } = entry;
  const spec = pkg ?? localPath ?? id;
  if (!spec) throw new Error('Missing plugin spec');
  const customId = id && id !== derivePluginKeyFromSpec(spec) ? id : undefined;
  const configured = options && Object.keys(options).length > 0;
  if (!customId && !configured && !Object.keys(extra).length && (pkg || localPath)) {
    return enabled === false ? `-${spec}` : spec;
  }
  return {
    ...(customId || (!pkg && !localPath) ? { id } : {}),
    ...(pkg ? { package: pkg } : localPath ? { localPath } : {}),
    ...extra,
    ...(enabled === false ? { enabled: false } : {}),
    ...(configured ? { options } : {}),
  };
}

function pluginIdentitySignature(plugin: SharedPluginConfig): string {
  if (plugin.localPath) return `local:${path.resolve(plugin.localPath)}`;
  if (plugin.package) {
    const npm = parseNpmName(plugin.package);
    return npm ? `npm:${npm}` : `pkg:${plugin.package}`;
  }
  return '';
}

function allocateUniqueKey(
  desired: string,
  existing: Record<string, SharedPluginConfig>,
  candidate: SharedPluginConfig,
): string {
  const candidateSig = pluginIdentitySignature(candidate);
  // If an entry with the same identity already exists in the current extraction pass, update it in place.
  if (candidateSig) {
    for (const [k, v] of Object.entries(existing)) {
      if (pluginIdentitySignature(v) === candidateSig) return k;
    }
  }
  if (!Object.hasOwn(existing, desired)) return desired;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const next = `${desired}-${suffix}`;
    if (!Object.hasOwn(existing, next)) return next;
  }
  return `${desired}-${randomUUID().slice(0, 8)}`;
}

function extractLayerPlugins(
  config: ConfigObject,
  baseDir: string,
  target: Record<string, SharedPluginConfig>,
  stripped: string[],
): void {
  const rawList = [config.plugin, config.plugins];
  let index = 0;
  for (const rawSection of rawList) {
    if (Array.isArray(rawSection)) {
      for (const item of rawSection) {
        let spec: string | null = null;
        let enabled: boolean | undefined;
        let disabled: boolean | undefined;
        let rawOptions: Record<string, unknown> | undefined;
        let version: string | undefined;
        let digest: string | undefined;
        let permissions: readonly string[] | undefined;
        let explicitId: string | undefined;

        if (typeof item === 'string') {
          spec = item.trim();
        } else if (Array.isArray(item) && typeof item[0] === 'string') {
          spec = item[0].trim();
          if (isPlainObject(item[1])) rawOptions = item[1];
        } else if (isPlainObject(item)) {
          const candidateSpec =
            typeof item.package === 'string'
              ? item.package.trim()
              : typeof item.localPath === 'string'
                ? item.localPath.trim()
                : typeof item.path === 'string'
                  ? item.path.trim()
                  : typeof item.spec === 'string'
                    ? item.spec.trim()
                    : '';
          spec = candidateSpec || null;
          if (typeof item.enabled === 'boolean') enabled = item.enabled;
          if (typeof item.disabled === 'boolean') disabled = item.disabled;
          if (isPlainObject(item.options)) rawOptions = item.options;
          if (typeof item.version === 'string') version = item.version;
          if (typeof item.digest === 'string') digest = item.digest;
          if (Array.isArray(item.permissions)) permissions = item.permissions as readonly string[];
          if (typeof item.id === 'string' && item.id.trim()) explicitId = item.id.trim();
        }
        if (!spec || spec.includes('\0')) continue;
        if (spec.startsWith('-') && spec.length > 1) {
          spec = spec.slice(1);
          disabled = true;
        }
        const desiredKey = explicitId
          ? sanitizePluginEntityId(explicitId, index)
          : derivePluginKeyFromSpec(spec, index);
        const normalized = normalizePluginEntryObject(
          spec,
          baseDir,
          { enabled, disabled, options: rawOptions, version, digest, permissions },
          stripped,
          `plugins.${desiredKey}`,
        );
        const key = allocateUniqueKey(desiredKey, target, normalized);
        target[key] = normalized;
        index += 1;
      }
    } else if (isPlainObject(rawSection)) {
      for (const [rawKey, rawVal] of Object.entries(rawSection)) {
        const keyTrimmed = rawKey.trim();
        if (!keyTrimmed || keyTrimmed.includes('\0')) continue;
        let spec: string | null = null;
        let enabled: boolean | undefined;
        let disabled: boolean | undefined;
        let rawOptions: Record<string, unknown> | undefined;
        let version: string | undefined;
        let digest: string | undefined;
        let permissions: readonly string[] | undefined;

        if (typeof rawVal === 'boolean') {
          spec = keyTrimmed;
          enabled = rawVal;
        } else if (typeof rawVal === 'string') {
          spec = rawVal.trim();
        } else if (isPlainObject(rawVal)) {
          const candidateSpec =
            typeof rawVal.package === 'string'
              ? rawVal.package.trim()
              : typeof rawVal.localPath === 'string'
                ? rawVal.localPath.trim()
                : typeof rawVal.path === 'string'
                  ? rawVal.path.trim()
                  : typeof rawVal.spec === 'string'
                    ? rawVal.spec.trim()
                    : keyTrimmed;
          spec = candidateSpec || null;
          if (typeof rawVal.enabled === 'boolean') enabled = rawVal.enabled;
          if (typeof rawVal.disabled === 'boolean') disabled = rawVal.disabled;
          if (isPlainObject(rawVal.options)) rawOptions = rawVal.options;
          if (typeof rawVal.version === 'string') version = rawVal.version;
          if (typeof rawVal.digest === 'string') digest = rawVal.digest;
          if (Array.isArray(rawVal.permissions)) permissions = rawVal.permissions as readonly string[];
        }
        if (!spec || spec.includes('\0')) continue;
        const desiredKey = ENTITY_ID_PATTERN.test(keyTrimmed)
          ? keyTrimmed
          : sanitizePluginEntityId(keyTrimmed, index);
        const normalized = normalizePluginEntryObject(
          spec,
          baseDir,
          { enabled, disabled, options: rawOptions, version, digest, permissions },
          stripped,
          `plugins.${desiredKey}`,
        );
        const key = allocateUniqueKey(desiredKey, target, normalized);
        target[key] = normalized;
        index += 1;
      }
    }
  }
}

function extractLayerProviders(
  config: ConfigObject,
  providers: Record<string, ProviderConfig>,
  preferences: Record<string, unknown>,
  stripped: string[],
): void {
  for (const map of [config.provider, config.providers]) {
    if (!isPlainObject(map)) continue;
    for (const [providerId, rawProvider] of Object.entries(map)) {
      if (!ENTITY_ID_PATTERN.test(providerId) || !isPlainObject(rawProvider)) continue;
      const rawBaseURL =
        typeof rawProvider.baseURL === 'string'
          ? rawProvider.baseURL
          : isPlainObject(rawProvider.settings) && typeof rawProvider.settings.baseURL === 'string'
            ? rawProvider.settings.baseURL
            : isPlainObject(rawProvider.options) && typeof rawProvider.options.baseURL === 'string'
              ? rawProvider.options.baseURL
              : null;

      let hasInlineKey = false;
      if (typeof rawProvider.apiKey === 'string' && rawProvider.apiKey.trim()) {
        stripped.push(`providers.${providerId}.apiKey`);
        hasInlineKey = true;
      }
      if (isPlainObject(rawProvider.options) && typeof rawProvider.options.apiKey === 'string' && rawProvider.options.apiKey.trim()) {
        stripped.push(`providers.${providerId}.options.apiKey`);
        hasInlineKey = true;
      }
      if (isPlainObject(rawProvider.settings) && typeof rawProvider.settings.apiKey === 'string' && rawProvider.settings.apiKey.trim()) {
        stripped.push(`providers.${providerId}.settings.apiKey`);
        hasInlineKey = true;
      }

      const safeBaseURL = rawBaseURL
        ? sanitizeHttpBaseUrl(rawBaseURL, stripped, `providers.${providerId}.baseURL`)
        : null;

      if (safeBaseURL) {
        const safeHeadersRaw = isPlainObject(rawProvider.headers)
          ? sanitizeObjectStripSecrets(rawProvider.headers, `providers.${providerId}.headers`, stripped, true)
          : undefined;
        const safeHeaders: Record<string, string> = {};
        if (safeHeadersRaw) {
          for (const [hk, hv] of Object.entries(safeHeadersRaw)) {
            if (typeof hv === 'string') safeHeaders[hk] = hv;
          }
        }
        const mergedOptions: Record<string, unknown> = isPlainObject(rawProvider.options)
          ? sanitizeObjectStripSecrets(rawProvider.options, `providers.${providerId}.options`, stripped)
          : {};
        delete mergedOptions.baseURL;
        for (const extraKey of ['name', 'package', 'settings', 'models'] as const) {
          if (rawProvider[extraKey] !== undefined) {
            const cleaned = sanitizeValueStripSecrets(
              rawProvider[extraKey],
              `providers.${providerId}.${extraKey}`,
              stripped,
            );
            if (cleaned !== undefined) {
              if (extraKey === 'settings' && isPlainObject(cleaned) && typeof cleaned.baseURL === 'string') {
                cleaned.baseURL = safeBaseURL;
              }
              mergedOptions[extraKey] = cleaned;
            }
          }
        }

        const secretRef =
          isPlainObject(rawProvider.apiKey) && typeof rawProvider.apiKey.secretRef === 'string'
            ? rawProvider.apiKey.secretRef
            : hasInlineKey
              ? `provider/${providerId}`
              : undefined;

        providers[providerId] = {
          baseURL: safeBaseURL,
          ...(secretRef ? { apiKey: { secretRef } } : {}),
          ...(Object.keys(safeHeaders).length > 0 ? { headers: safeHeaders } : {}),
          ...(Object.keys(mergedOptions).length > 0 ? { options: mergedOptions } : {}),
          ...(typeof rawProvider.probePath === 'string' ? { probePath: rawProvider.probePath } : {}),
          ...(typeof rawProvider.serviceIdentity === 'string' ? { serviceIdentity: rawProvider.serviceIdentity } : {}),
          enabled: rawProvider.enabled !== false,
        };
        continue;
      }

      // Built-in / URL-less provider overrides (e.g. custom models or options on `openai`/`anthropic`)
      const cleanedAll = sanitizeObjectStripSecrets(rawProvider, `providers.${providerId}`, stripped);
      if (isPlainObject(cleanedAll.models) && Object.keys(cleanedAll.models).length > 0) {
        const prevModels = isPlainObject(preferences.providerModels)
          ? (preferences.providerModels as Record<string, Record<string, unknown>>)
          : {};
        prevModels[providerId] = {
          ...(isPlainObject(prevModels[providerId]) ? prevModels[providerId] : {}),
          ...(cleanedAll.models as Record<string, unknown>),
        };
        preferences.providerModels = prevModels;
      }
      const { models: _models, apiKey: _apiKey, ...restOverride } = cleanedAll;
      if (Object.keys(restOverride).length > 0) {
        const prevOverrides = isPlainObject(preferences.providerOverrides)
          ? (preferences.providerOverrides as Record<string, Record<string, unknown>>)
          : {};
        prevOverrides[providerId] = {
          ...(isPlainObject(prevOverrides[providerId]) ? prevOverrides[providerId] : {}),
          ...restOverride,
        };
        preferences.providerOverrides = prevOverrides;
      }
    }
  }
}

function extractLayerMcp(
  config: ConfigObject,
  mcp: Record<string, Record<string, unknown>>,
  stripped: string[],
): void {
  if (!isPlainObject(config.mcp)) return;
  const source = isPlainObject(config.mcp.servers) ? (config.mcp.servers as Record<string, unknown>) : config.mcp;
  for (const [mcpId, rawMcp] of Object.entries(source)) {
    if (!ENTITY_ID_PATTERN.test(mcpId) || !isPlainObject(rawMcp)) continue;
    mcp[mcpId] = sanitizeObjectStripSecrets(rawMcp, `mcp.${mcpId}`, stripped);
  }
}

function extractLayerNamedSection(
  maps: ReadonlyArray<unknown>,
  target: Record<string, Record<string, unknown>>,
  sectionName: string,
  stripped: string[],
): void {
  for (const map of maps) {
    if (!isPlainObject(map)) continue;
    for (const [id, raw] of Object.entries(map)) {
      if (!ENTITY_ID_PATTERN.test(id) || !isPlainObject(raw)) continue;
      target[id] = sanitizeObjectStripSecrets(raw, `${sectionName}.${id}`, stripped);
    }
  }
}

export function extractNativeOpenCodeCompat(
  locations: ConfigLocations,
): { ok: true; data: ExtractedOpenCodeCompat } | { ok: false; code: string; message: string; sourceFiles: string[] } {
  const candidatePaths: string[] = [];
  const seen = new Set<string>();
  const addPath = (filePath: string | null) => {
    if (!filePath) return;
    const resolved = path.resolve(filePath);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    candidatePaths.push(resolved);
  };
  for (const name of NATIVE_GLOBAL_FILES) {
    addPath(path.join(locations.configDir, name));
  }
  addPath(locations.customPath);

  const sourceFiles: string[] = [];
  const plugins: Record<string, SharedPluginConfig> = {};
  const providers: Record<string, ProviderConfig> = {};
  const mcp: Record<string, Record<string, unknown>> = {};
  const agents: Record<string, Record<string, unknown>> = {};
  const commands: Record<string, Record<string, unknown>> = {};
  const skills: Record<string, Record<string, unknown>> = {};
  const preferences: Record<string, unknown> = {};
  const localCompat: Record<string, unknown> = {};
  const strippedSecretFields: string[] = [];

  for (const filePath of candidatePaths) {
    const read = readJsoncStrict(filePath);
    if (!read.exists) continue;
    sourceFiles.push(filePath);
    if (!read.ok) {
      return { ok: false, code: read.code, message: read.message, sourceFiles };
    }
    const config = read.value;
    const baseDir = path.dirname(filePath);
    extractLayerPlugins(config, baseDir, plugins, strippedSecretFields);
    extractLayerProviders(config, providers, preferences, strippedSecretFields);
    extractLayerMcp(config, mcp, strippedSecretFields);
    extractLayerNamedSection([config.agent, config.agents], agents, 'agents', strippedSecretFields);
    extractLayerNamedSection([config.command, config.commands], commands, 'commands', strippedSecretFields);
    extractLayerNamedSection([config.skill, config.skills], skills, 'skills', strippedSecretFields);
    for (const localKey of LOCAL_ONLY_COMPAT_KEYS) {
      if (config[localKey] !== undefined) {
        const cleaned = sanitizeValueStripSecrets(config[localKey], localKey, strippedSecretFields);
        if (cleaned !== undefined) localCompat[localKey] = cleaned;
      }
    }
    for (const prefKey of PORTABLE_COMPAT_KEYS) {
      if (config[prefKey] !== undefined) {
        const cleaned = sanitizeValueStripSecrets(config[prefKey], `preferences.${prefKey}`, strippedSecretFields);
        if (cleaned !== undefined) {
          preferences[prefKey] = cleaned;
          localCompat[prefKey] = cleaned;
        }
      }
    }
  }

  return {
    ok: true,
    data: {
      sourceFiles,
      plugins,
      providers,
      mcp,
      agents,
      commands,
      skills,
      preferences,
      localCompat,
      strippedSecretFields,
    },
  };
}

export function readMigrationState(statePath: string): OpenCodeMigrationState | null {
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<OpenCodeMigrationState>;
    if (parsed && parsed.version === 1 && (parsed.status === 'completed' || parsed.status === 'failed')) {
      return {
        version: 1,
        status: parsed.status,
        pluginList: parsed.pluginList === true,
        ...(typeof parsed.completedAt === 'number' ? { completedAt: parsed.completedAt } : {}),
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
        attempts: typeof parsed.attempts === 'number' ? parsed.attempts : 1,
        sourceFiles: Array.isArray(parsed.sourceFiles)
          ? parsed.sourceFiles.filter((x): x is string => typeof x === 'string')
          : [],
        ...(Array.isArray(parsed.strippedSecretFields)
          ? { strippedSecretFields: parsed.strippedSecretFields.filter((x): x is string => typeof x === 'string') }
          : {}),
        ...(parsed.lastError && typeof parsed.lastError.code === 'string' && typeof parsed.lastError.message === 'string'
          ? { lastError: { code: parsed.lastError.code, message: parsed.lastError.message } }
          : {}),
      };
    }
  } catch {
    // Missing or corrupt state allows retry.
  }
  return null;
}

function writeMigrationStateAtomic(statePath: string, state: OpenCodeMigrationState): void {
  fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
  const tempPath = `${statePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(tempPath, statePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

function recordMigrationFailure(
  statePath: string,
  prev: OpenCodeMigrationState | null,
  sourceFiles: readonly string[],
  code: string,
  message: string,
): OpenCodeMigrationResult {
  const error = { code, message };
  try {
    writeMigrationStateAtomic(statePath, {
      version: 1,
      status: 'failed',
      updatedAt: Date.now(),
      attempts: (prev?.attempts ?? 0) + 1,
      sourceFiles,
      lastError: error,
    });
  } catch {
    // Best-effort state persistence; failing to persist leaves retry enabled.
  }
  return { status: 'failed', migrated: false, sourceFiles, strippedSecretFields: [], error };
}

function existingPluginSignatures(rawPlugins: unknown, baseDir: string): { keys: Set<string>; sigs: Set<string> } {
  const keys = new Set<string>();
  const sigs = new Set<string>();
  const temp: Record<string, SharedPluginConfig> = {};
  extractLayerPlugins({ plugins: rawPlugins }, baseDir, temp, []);
  if (isPlainObject(rawPlugins)) {
    for (const k of Object.keys(rawPlugins)) keys.add(k);
  }
  for (const [k, v] of Object.entries(temp)) {
    keys.add(k);
    const sig = pluginIdentitySignature(v);
    if (sig) sigs.add(sig);
  }
  return { keys, sigs };
}

function mergePreferencesPreferExisting(
  existingPrefs: Record<string, unknown>,
  incomingPrefs: Record<string, unknown>,
): { merged: Record<string, unknown>; changed: boolean } {
  const merged: Record<string, unknown> = { ...existingPrefs };
  let changed = false;
  for (const [key, value] of Object.entries(incomingPrefs)) {
    if ((key === 'providerModels' || key === 'providerOverrides') && isPlainObject(value)) {
      const prevMap = isPlainObject(merged[key]) ? { ...(merged[key] as Record<string, unknown>) } : {};
      let mapChanged = false;
      for (const [provId, provVal] of Object.entries(value)) {
        if (!Object.hasOwn(prevMap, provId)) {
          prevMap[provId] = provVal;
          mapChanged = true;
        } else if (key === 'providerModels' && isPlainObject(prevMap[provId]) && isPlainObject(provVal)) {
          const prevModels = { ...(prevMap[provId] as Record<string, unknown>) };
          let modelsChanged = false;
          for (const [modelId, modelVal] of Object.entries(provVal)) {
            if (!Object.hasOwn(prevModels, modelId)) {
              prevModels[modelId] = modelVal;
              modelsChanged = true;
            }
          }
          if (modelsChanged) {
            prevMap[provId] = prevModels;
            mapChanged = true;
          }
        }
      }
      if (mapChanged) {
        merged[key] = prevMap;
        changed = true;
      }
      continue;
    }
    if (!Object.hasOwn(merged, key)) {
      merged[key] = value;
      changed = true;
    }
  }
  return { merged, changed };
}

// Only compact the previous generated format. A hand-edited JSONC file with comments
// or trailing commas is kept byte-for-byte instead of reformatting its plugin nodes.
function compactGeneratedConfig(file: string) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  let doc: ConfigObject;
  try { doc = JSON.parse(text); } catch { return; }
  if (!isPlainObject(doc) || doc.version !== 1) return;
  const compact = (raw: unknown, id?: string) => {
    if (!isPlainObject(raw) || (typeof raw.package !== 'string' && typeof raw.localPath !== 'string')) return raw;
    return pluginFileEntry(raw as SharedPluginConfig, id);
  };
  if (Array.isArray(doc.plugins)) doc.plugins = doc.plugins.map(item => compact(item));
  else if (isPlainObject(doc.plugins)) {
    const entries = Object.entries(doc.plugins);
    if (!entries.every(([, v]) => isPlainObject(v) && (typeof v.package === 'string' || typeof v.localPath === 'string'))) return;
    doc.plugins = entries.map(([key, entry]) => compact(entry, key));
  } else return;
  delete doc.version;
  if (isPlainObject(doc.providers) && !Object.keys(doc.providers).length) delete doc.providers;
  if (isPlainObject(doc.preferences)) {
    for (const key of PORTABLE_COMPAT_KEYS) {
      if (Object.hasOwn(doc, key) && isDeepStrictEqual(doc[key], doc.preferences[key])) delete doc.preferences[key];
    }
    if (!Object.keys(doc.preferences).length) delete doc.preferences;
  }
  writeConfig(doc, file, { forbidNativeTarget: true });
}

/**
 * Idempotently migrates OpenCode global compatible config into `<yuriConfigDir>/yuri.jsonc`.
 * - Never writes native OpenCode files.
 * - Existing Yuri settings always take precedence.
 * - Completed migration is recorded in `.opencode-migration.json` so deleted items never resurrect.
 * - Failed migration (malformed source, unreadable/unwritable target) is NOT marked complete and retries automatically.
 * - Inline plaintext secrets are stripped.
 */
export function ensureLocalOpenCodeMigration(
  locations: ConfigLocations,
  yuriConfigDir: string,
): OpenCodeMigrationResult {
  const resolvedYuriDir = path.resolve(yuriConfigDir);
  const targetPath = yuriConfigFilePath(resolvedYuriDir);
  const statePath = path.join(resolvedYuriDir, OPENCODE_MIGRATION_STATE_FILE);

  const prevState = readMigrationState(statePath);
  if (prevState?.status === 'completed') {
    if (!prevState.pluginList) {
      try {
        compactGeneratedConfig(targetPath);
        writeMigrationStateAtomic(statePath, { ...prevState, pluginList: true });
      } catch {
        return { status: 'failed', migrated: false, sourceFiles: prevState.sourceFiles, strippedSecretFields: [], error: { code: 'TARGET_WRITE_FAILED', message: 'Could not update plugin format' } };
      }
    }
    return {
      status: 'already_completed',
      migrated: false,
      sourceFiles: prevState.sourceFiles,
      strippedSecretFields: prevState.strippedSecretFields ?? [],
    };
  }

  const extracted = extractNativeOpenCodeCompat(locations);
  if (!extracted.ok) {
    return recordMigrationFailure(statePath, prevState, extracted.sourceFiles, extracted.code, extracted.message);
  }
  const data = extracted.data;

  const targetRead = readJsoncStrict(targetPath);
  if (targetRead.exists && !targetRead.ok) {
    return recordMigrationFailure(statePath, prevState, data.sourceFiles, targetRead.code, targetRead.message);
  }

  const current: ConfigObject = targetRead.exists ? { ...targetRead.value } : {};
  const next: ConfigObject = { ...current };
  let changed = false;

  // 1. Plugins (supports existing object map OR legacy array; existing Yuri entries win!)
  const incomingPlugins = Object.entries(data.plugins);
  if (incomingPlugins.length > 0) {
    const existingRawPlugins = Object.hasOwn(current, 'plugins') ? current.plugins : current.plugin;
    const { keys: existingKeys, sigs: existingSigs } = existingPluginSignatures(existingRawPlugins, resolvedYuriDir);
    if (existingRawPlugins === undefined || Array.isArray(existingRawPlugins)) {
      const mergedArr = [...(existingRawPlugins ?? [])];
      for (const [key, entry] of incomingPlugins) {
        const sig = pluginIdentitySignature(entry);
        if (existingKeys.has(key) || (sig && existingSigs.has(sig))) continue;
        const spec = entry.package ?? entry.localPath;
        if (!spec) continue;
        mergedArr.push(pluginFileEntry(entry, key));
        changed = true;
      }
      if (changed) {
        delete next.plugin;
        next.plugins = mergedArr;
      }
    } else {
      const mergedMap: Record<string, unknown> = isPlainObject(existingRawPlugins) ? { ...existingRawPlugins } : {};
      let pluginChanged = false;
      for (const [key, entry] of incomingPlugins) {
        const sig = pluginIdentitySignature(entry);
        if (existingKeys.has(key) || (sig && existingSigs.has(sig))) continue;
        mergedMap[key] = entry;
        pluginChanged = true;
      }
      if (pluginChanged) {
        delete next.plugin;
        next.plugins = mergedMap;
        changed = true;
      }
    }
  }

  // 2. Named object sections: providers, mcp, agents, commands, skills (existing Yuri entries win!)
  const mergeNamed = (section: 'providers' | 'mcp' | 'agents' | 'commands' | 'skills', incoming: Record<string, unknown>) => {
    const entries = Object.entries(incoming);
    if (entries.length === 0) return;
    const existingSection = isPlainObject(current[section]) ? { ...(current[section] as Record<string, unknown>) } : {};
    let secChanged = false;
    for (const [key, val] of entries) {
      if (Object.hasOwn(existingSection, key)) continue;
      existingSection[key] = val;
      secChanged = true;
    }
    if (secChanged) {
      next[section] = existingSection;
      changed = true;
    }
  };
  mergeNamed('providers', data.providers);
  mergeNamed('mcp', data.mcp);
  mergeNamed('agents', data.agents);
  mergeNamed('commands', data.commands);
  mergeNamed('skills', data.skills);

  // 3. Preferences (existing Yuri entries win!)
  if (Object.keys(data.preferences).length > 0) {
    const existingPrefs = isPlainObject(current.preferences) ? (current.preferences as Record<string, unknown>) : {};
    const extra = Object.fromEntries(Object.entries(data.preferences).filter(([key]) => !Object.hasOwn(data.localCompat, key)));
    const prefRes = mergePreferencesPreferExisting(existingPrefs, extra);
    if (prefRes.changed) {
      next.preferences = prefRes.merged;
      changed = true;
    }
  }

  // 4. Local-only and OpenCode-compatible top-level keys (`permission`, `lsp`, `experimental`, etc.)
  // Existing Yuri settings always take precedence; `permission`/`permissions` stay strictly local!
  for (const [key, val] of Object.entries(data.localCompat)) {
    if (Object.hasOwn(current, key)) continue;
    next[key] = val;
    changed = true;
  }

  if (changed) {
    try {
      writeConfig(next, targetPath, { forbidNativeTarget: true });
    } catch (error) {
      return recordMigrationFailure(
        statePath,
        prevState,
        data.sourceFiles,
        'TARGET_WRITE_FAILED',
        error instanceof Error ? error.message : 'Failed to write yuri.jsonc',
      );
    }
  }

  try {
    writeMigrationStateAtomic(statePath, {
      version: 1,
      pluginList: true,
      status: 'completed',
      completedAt: Date.now(),
      updatedAt: Date.now(),
      attempts: (prevState?.attempts ?? 0) + 1,
      sourceFiles: data.sourceFiles,
      ...(data.strippedSecretFields.length > 0 ? { strippedSecretFields: data.strippedSecretFields } : {}),
    });
  } catch (error) {
    return recordMigrationFailure(
      statePath,
      prevState,
      data.sourceFiles,
      'STATE_WRITE_FAILED',
      error instanceof Error ? error.message : 'Failed to persist migration state',
    );
  }

  return {
    status: 'completed',
    migrated: changed,
    sourceFiles: data.sourceFiles,
    strippedSecretFields: data.strippedSecretFields,
  };
}

const swarmMigrationFlights = new WeakMap<SwarmConfigFeature, Promise<OpenCodeMigrationResult>>();

/**
 * Safely migrates local compatible config into a signed-in Swarm space's synced `yuri.jsonc`.
 * - If `<localYuriConfigDir>` already completed local migration, migrates from `<localYuriConfigDir>/yuri.jsonc`
 *   instead of native OpenCode so items deleted locally before sign-in NEVER resurrect!
 * - Otherwise extracts from native OpenCode read-only.
 * - Existing Swarm settings always take precedence.
 * - NEVER copies plaintext local secrets or local-only `permission`/`permissions` into the sync partition.
 * - Failure is NOT marked complete and retries cleanly.
 * - Concurrent calls on the same `SwarmConfigFeature` share a single in-flight promise.
 */
export function ensureSwarmOpenCodeMigration(
  swarmConfig: SwarmConfigFeature,
  locations: ConfigLocations,
  options?: { readonly localYuriConfigDir?: string },
): Promise<OpenCodeMigrationResult> {
  const existingFlight = swarmMigrationFlights.get(swarmConfig);
  if (existingFlight) return existingFlight;

  const flight = runSwarmOpenCodeMigration(swarmConfig, locations, options).finally(() => {
    if (swarmMigrationFlights.get(swarmConfig) === flight) {
      swarmMigrationFlights.delete(swarmConfig);
    }
  });
  swarmMigrationFlights.set(swarmConfig, flight);
  return flight;
}

async function runSwarmOpenCodeMigration(
  swarmConfig: SwarmConfigFeature,
  locations: ConfigLocations,
  options?: { readonly localYuriConfigDir?: string },
): Promise<OpenCodeMigrationResult> {
  const swarmDir = path.dirname(swarmConfig.configPath);
  const statePath = path.join(swarmDir, OPENCODE_MIGRATION_STATE_FILE);

  const prevState = readMigrationState(statePath);
  if (prevState?.status === 'completed') {
    return {
      status: 'already_completed',
      migrated: false,
      sourceFiles: prevState.sourceFiles,
      strippedSecretFields: prevState.strippedSecretFields ?? [],
    };
  }

  let extracted: { ok: true; data: ExtractedOpenCodeCompat } | { ok: false; code: string; message: string; sourceFiles: string[] };

  const localYuriDir = options?.localYuriConfigDir ? path.resolve(options.localYuriConfigDir) : null;
  const localState = localYuriDir ? readMigrationState(path.join(localYuriDir, OPENCODE_MIGRATION_STATE_FILE)) : null;
  const localYuriPath = localYuriDir ? yuriConfigFilePath(localYuriDir) : null;

  if (localState?.status === 'completed' && localYuriPath) {
    // Local migration already finished: treat local yuri.jsonc as authoritative so local deletions never resurrect!
    const read = readJsoncStrict(localYuriPath);
    if (read.exists && !read.ok) {
      return recordMigrationFailure(statePath, prevState, [localYuriPath], read.code, read.message);
    }
    const plugins: Record<string, SharedPluginConfig> = {};
    const providers: Record<string, ProviderConfig> = {};
    const mcp: Record<string, Record<string, unknown>> = {};
    const agents: Record<string, Record<string, unknown>> = {};
    const commands: Record<string, Record<string, unknown>> = {};
    const skills: Record<string, Record<string, unknown>> = {};
    const preferences: Record<string, unknown> = {};
    const strippedSecretFields: string[] = [];
    if (read.exists) {
      const doc = read.value;
      extractLayerPlugins(doc, localYuriDir!, plugins, strippedSecretFields);
      extractLayerProviders(doc, providers, preferences, strippedSecretFields);
      extractLayerMcp(doc, mcp, strippedSecretFields);
      extractLayerNamedSection([doc.agent, doc.agents], agents, 'agents', strippedSecretFields);
      extractLayerNamedSection([doc.command, doc.commands], commands, 'commands', strippedSecretFields);
      extractLayerNamedSection([doc.skill, doc.skills], skills, 'skills', strippedSecretFields);
      // Portable top-level keys (lsp, experimental, model, etc.) enter shared preferences;
      // NEVER copy local-only `permission`/`permissions` into the Swarm sync partition!
      for (const prefKey of PORTABLE_COMPAT_KEYS) {
        if (doc[prefKey] !== undefined) {
          const cleaned = sanitizeValueStripSecrets(doc[prefKey], `preferences.${prefKey}`, strippedSecretFields);
          if (cleaned !== undefined) preferences[prefKey] = cleaned;
        }
      }
      if (isPlainObject(doc.preferences)) {
        const cleanedPrefs = sanitizeObjectStripSecrets(doc.preferences, 'preferences', strippedSecretFields);
        delete cleanedPrefs.permission;
        delete cleanedPrefs.permissions;
        Object.assign(preferences, cleanedPrefs);
      }
    }
    extracted = {
      ok: true,
      data: {
        sourceFiles: read.exists ? [localYuriPath] : [],
        plugins,
        providers,
        mcp,
        agents,
        commands,
        skills,
        preferences,
        localCompat: {},
        strippedSecretFields,
      },
    };
  } else {
    extracted = extractNativeOpenCodeCompat(locations);
  }

  if (!extracted.ok) {
    return recordMigrationFailure(statePath, prevState, extracted.sourceFiles, extracted.code, extracted.message);
  }
  const data = extracted.data;

  const existing: YuriSharedConfigDocument = swarmConfig.getSnapshot().config;
  const changes: Record<string, Record<string, unknown>> = {};

  // Existing Swarm settings always take precedence!
  const { keys: existingPluginKeys, sigs: existingPluginSigs } = existingPluginSignatures(existing.plugins, swarmDir);
  const pluginPatch: Record<string, SharedPluginConfig> = {};
  for (const [key, entry] of Object.entries(data.plugins)) {
    const sig = pluginIdentitySignature(entry);
    if (existingPluginKeys.has(key) || (sig && existingPluginSigs.has(sig))) continue;
    pluginPatch[key] = entry;
  }
  if (Object.keys(pluginPatch).length > 0) changes.plugins = pluginPatch;

  const providerPatch: Record<string, ProviderConfig> = {};
  for (const [id, entry] of Object.entries(data.providers)) {
    if (Object.hasOwn(existing.providers, id)) continue;
    providerPatch[id] = entry;
  }
  if (Object.keys(providerPatch).length > 0) changes.providers = providerPatch;

  for (const section of ['mcp', 'agents', 'commands', 'skills'] as const) {
    const incoming = data[section];
    const currentSection = existing[section];
    const patchMap: Record<string, Record<string, unknown>> = {};
    for (const [id, val] of Object.entries(incoming)) {
      if (Object.hasOwn(currentSection, id)) continue;
      patchMap[id] = val;
    }
    if (Object.keys(patchMap).length > 0) changes[section] = patchMap;
  }

  if (Object.keys(data.preferences).length > 0) {
    const prefRes = mergePreferencesPreferExisting(existing.preferences, data.preferences);
    if (prefRes.changed) {
      const prefDiff: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(prefRes.merged)) {
        if (!Object.hasOwn(existing.preferences, k) || existing.preferences[k] !== v) {
          prefDiff[k] = v;
        }
      }
      if (Object.keys(prefDiff).length > 0) changes.preferences = prefDiff;
    }
  }

  const hasChanges = Object.keys(changes).length > 0;
  if (hasChanges) {
    let patchRes: ConfigPatchResult;
    try {
      patchRes = await swarmConfig.patch({
        scope: 'shared',
        operationId: `opencode-migration:${(prevState?.attempts ?? 0) + 1}:${randomUUID()}`,
        source: 'import',
        changes: changes as ConfigPatchChanges,
      });
    } catch (error) {
      return recordMigrationFailure(
        statePath,
        prevState,
        data.sourceFiles,
        'SWARM_PATCH_FAILED',
        error instanceof Error ? error.message : 'Failed to commit migrated config to Swarm',
      );
    }
    if (!patchRes.ok) {
      return recordMigrationFailure(
        statePath,
        prevState,
        data.sourceFiles,
        patchRes.error?.code ?? 'SWARM_PATCH_REJECTED',
        patchRes.error?.message ?? 'Swarm rejected migrated config',
      );
    }
  }

  try {
    writeMigrationStateAtomic(statePath, {
      version: 1,
      status: 'completed',
      completedAt: Date.now(),
      updatedAt: Date.now(),
      attempts: (prevState?.attempts ?? 0) + 1,
      sourceFiles: data.sourceFiles,
      ...(data.strippedSecretFields.length > 0 ? { strippedSecretFields: data.strippedSecretFields } : {}),
    });
  } catch (error) {
    return recordMigrationFailure(
      statePath,
      prevState,
      data.sourceFiles,
      'STATE_WRITE_FAILED',
      error instanceof Error ? error.message : 'Failed to persist Swarm migration state',
    );
  }

  return {
    status: 'completed',
    migrated: hasChanges,
    sourceFiles: data.sourceFiles,
    strippedSecretFields: data.strippedSecretFields,
  };
}
