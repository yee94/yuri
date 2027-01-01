import { createHash } from 'node:crypto';
import { derivePluginKeyFromSpec } from '../../../plugins/opencode-migration.ts';
import { isPathSpec } from '../../../plugins/plugin-config.ts';
import type {
  ConfigPatchChanges,
  ConfigValidationError,
  ProviderConfig,
  SharedPluginConfig,
  YuriSharedConfigDocument,
} from './types.ts';

const SECRET_REF_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,127}$/i;
const ENTITY_ID_PATTERN = /^[a-z0-9_][a-z0-9._:@/-]{0,127}$/i;
const SENSITIVE_FIELD_RE = /(?:api[_-]?key|secret|token|password|passwd|authorization|cookie|private[_-]?key)/i;
const RAW_SECRET_VALUE_RE = /^(?:sk-|ghp_|gho_|xox[baprs]-|AIza|Bearer\s+)/i;

export const ALLOWED_PROJECT_OVERRIDE_SECTIONS = new Set([
  'providers',
  'plugins',
  'agents',
  'skills',
  'commands',
  'mcp',
  'preferences',
]);

export const EXECUTABLE_SECTIONS = new Set(['plugins', 'mcp', 'commands']);

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function emptySharedConfig(): YuriSharedConfigDocument {
  return {
    version: 1,
    providers: {},
    plugins: {},
    agents: {},
    skills: {},
    commands: {},
    mcp: {},
    preferences: {},
  };
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function computeProviderBindingHash(
  providerId: string,
  config: ProviderConfig,
  credentialVersion: number,
): string {
  return sha256Hex(
    stableStringify({
      providerId,
      baseURL: config.baseURL,
      secretRef: config.apiKey?.secretRef ?? null,
      credentialVersion,
      probePath: config.probePath ?? null,
      serviceIdentity: config.serviceIdentity ?? null,
      headers: config.headers ?? null,
    }),
  );
}

export function validateSecretRef(ref: unknown, field: string): ConfigValidationError | null {
  if (typeof ref !== 'string' || !SECRET_REF_PATTERN.test(ref) || ref.includes('..')) {
    return {
      field,
      code: 'INVALID_SECRET_REF',
      message: `Invalid secretRef at ${field}`,
    };
  }
  return null;
}

function scanForInlineSecrets(value: unknown, fieldPath: string): ConfigValidationError | null {
  if (typeof value === 'string') {
    const key = fieldPath.split('.').at(-1) ?? '';
    if (SENSITIVE_FIELD_RE.test(key) && key !== 'secretRef') {
      return {
        field: fieldPath,
        code: 'INLINE_SECRET_FORBIDDEN',
        message: `Inline secret value is forbidden at ${fieldPath}; use { secretRef }`,
      };
    }
    if (RAW_SECRET_VALUE_RE.test(value.trim())) {
      return {
        field: fieldPath,
        code: 'INLINE_SECRET_FORBIDDEN',
        message: `Credential-like literal is forbidden at ${fieldPath}; use { secretRef }`,
      };
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const err = scanForInlineSecrets(value[i], `${fieldPath}[${i}]`);
      if (err) return err;
    }
    return null;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === 'secretRef') {
      return validateSecretRef(value.secretRef, `${fieldPath}.secretRef`);
    }
    for (const [k, v] of Object.entries(value)) {
      const nextPath = fieldPath ? `${fieldPath}.${k}` : k;
      if (SENSITIVE_FIELD_RE.test(k) && k !== 'secretRef') {
        if (isPlainObject(v) && Object.keys(v).length === 1 && 'secretRef' in v) {
          const err = validateSecretRef(v.secretRef, `${nextPath}.secretRef`);
          if (err) return err;
          continue;
        }
        return {
          field: nextPath,
          code: 'INLINE_SECRET_FORBIDDEN',
          message: `Sensitive field ${nextPath} must use { secretRef }`,
        };
      }
      const err = scanForInlineSecrets(v, nextPath);
      if (err) return err;
    }
  }
  return null;
}

export function validateProviderConfig(providerId: string, raw: unknown, prefix = 'providers'): ConfigValidationError | null {
  const fieldBase = `${prefix}.${providerId}`;
  if (!ENTITY_ID_PATTERN.test(providerId)) {
    return { field: fieldBase, code: 'INVALID_ID', message: `Invalid provider id at ${fieldBase}` };
  }
  if (!isPlainObject(raw)) {
    return { field: fieldBase, code: 'INVALID_PROVIDER', message: `Provider at ${fieldBase} must be an object` };
  }
  if (typeof raw.baseURL !== 'string' || !raw.baseURL.trim()) {
    return { field: `${fieldBase}.baseURL`, code: 'INVALID_URL', message: `Provider baseURL is required at ${fieldBase}.baseURL` };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.baseURL);
  } catch {
    return { field: `${fieldBase}.baseURL`, code: 'INVALID_URL', message: `Provider baseURL must be a valid URL at ${fieldBase}.baseURL` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { field: `${fieldBase}.baseURL`, code: 'INVALID_URL', message: `Provider baseURL protocol must be http/https at ${fieldBase}.baseURL` };
  }
  if (parsed.username || parsed.password) {
    return { field: `${fieldBase}.baseURL`, code: 'INLINE_SECRET_FORBIDDEN', message: `URL credentials are forbidden at ${fieldBase}.baseURL` };
  }
  if (raw.apiKey !== undefined) {
    if (!isPlainObject(raw.apiKey) || typeof raw.apiKey.secretRef !== 'string' || Object.keys(raw.apiKey).length !== 1) {
      return {
        field: `${fieldBase}.apiKey`,
        code: 'INLINE_SECRET_FORBIDDEN',
        message: `Provider apiKey at ${fieldBase}.apiKey must be { secretRef }`,
      };
    }
    const refErr = validateSecretRef(raw.apiKey.secretRef, `${fieldBase}.apiKey.secretRef`);
    if (refErr) return refErr;
  }
  if (raw.headers !== undefined) {
    if (!isPlainObject(raw.headers)) {
      return { field: `${fieldBase}.headers`, code: 'INVALID_HEADERS', message: `Headers at ${fieldBase}.headers must be an object` };
    }
    for (const [k, v] of Object.entries(raw.headers)) {
      if (typeof v !== 'string') {
        return { field: `${fieldBase}.headers.${k}`, code: 'INVALID_HEADERS', message: `Header value must be a string at ${fieldBase}.headers.${k}` };
      }
      if (SENSITIVE_FIELD_RE.test(k) || RAW_SECRET_VALUE_RE.test(v.trim())) {
        return {
          field: `${fieldBase}.headers.${k}`,
          code: 'INLINE_SECRET_FORBIDDEN',
          message: `Sensitive header is forbidden in shared config at ${fieldBase}.headers.${k}`,
        };
      }
    }
  }
  if (raw.options !== undefined) {
    const optErr = scanForInlineSecrets(raw.options, `${fieldBase}.options`);
    if (optErr) return optErr;
  }
  return null;
}

export function validatePluginConfig(pluginId: string, raw: unknown, prefix = 'plugins'): ConfigValidationError | null {
  const fieldBase = `${prefix}.${pluginId}`;
  if (!ENTITY_ID_PATTERN.test(pluginId)) {
    return { field: fieldBase, code: 'INVALID_ID', message: `Invalid plugin id at ${fieldBase}` };
  }
  if (!isPlainObject(raw)) {
    return { field: fieldBase, code: 'INVALID_PLUGIN', message: `Plugin at ${fieldBase} must be an object` };
  }
  if (raw.package !== undefined && (typeof raw.package !== 'string' || !raw.package.trim() || raw.package.includes('\0'))) {
    return { field: `${fieldBase}.package`, code: 'INVALID_SPEC', message: `Invalid package spec at ${fieldBase}.package` };
  }
  if (raw.localPath !== undefined && (typeof raw.localPath !== 'string' || !raw.localPath.trim() || raw.localPath.includes('\0'))) {
    return { field: `${fieldBase}.localPath`, code: 'INVALID_SPEC', message: `Invalid localPath at ${fieldBase}.localPath` };
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    return { field: `${fieldBase}.enabled`, code: 'INVALID_TYPE', message: `enabled must be boolean at ${fieldBase}.enabled` };
  }
  if (raw.options !== undefined) {
    if (!isPlainObject(raw.options)) {
      return { field: `${fieldBase}.options`, code: 'INVALID_TYPE', message: `options must be an object at ${fieldBase}.options` };
    }
  }
  // OpenCode passes user-supplied options verbatim to the plugin. Keep credential
  // checks on the surrounding manifest and on every non-plugin config section.
  const { options: _options, ...manifest } = raw;
  return scanForInlineSecrets(manifest, fieldBase);
}

export function validatePatchChanges(
  scope: 'shared' | 'project' | 'local',
  changes: ConfigPatchChanges,
  source?: string,
): ConfigValidationError | null {
  if (!isPlainObject(changes)) {
    return { field: 'changes', code: 'INVALID_PATCH', message: 'Patch changes must be an object' };
  }
  if (scope === 'local') {
    if (changes.providers || changes.plugins || changes.agents || changes.skills || changes.commands || changes.mcp) {
      return {
        field: 'changes',
        code: 'LOCAL_SCOPE_RESTRICTED',
        message: 'Local bindings cannot silently overwrite shared providers, plugins, or models',
      };
    }
    if (changes.localBindings !== undefined && !isPlainObject(changes.localBindings)) {
      return { field: 'localBindings', code: 'INVALID_TYPE', message: 'localBindings must be an object' };
    }
    return null;
  }

  if (scope === 'project' && source === 'repo') {
    for (const sec of EXECUTABLE_SECTIONS) {
      if (Object.hasOwn(changes, sec) && (changes as Record<string, unknown>)[sec] !== undefined) {
        return {
          field: sec,
          code: 'UNTRUSTED_REPO_EXECUTABLE',
          message: `Executable section ${sec} cannot be auto-imported from untrusted repo files`,
        };
      }
    }
  }

  if (changes.providers !== undefined) {
    if (!isPlainObject(changes.providers)) {
      return { field: 'providers', code: 'INVALID_TYPE', message: 'providers must be an object' };
    }
    for (const [id, entry] of Object.entries(changes.providers)) {
      if (entry === null) continue;
      const err = validateProviderConfig(id, entry);
      if (err) return err;
    }
  }

  if (changes.plugins !== undefined) {
    if (!isPlainObject(changes.plugins)) {
      return { field: 'plugins', code: 'INVALID_TYPE', message: 'plugins must be an object' };
    }
    for (const [id, entry] of Object.entries(changes.plugins)) {
      if (entry === null) continue;
      const err = validatePluginConfig(id, entry);
      if (err) return err;
    }
  }

  for (const section of ['agents', 'skills', 'commands', 'mcp'] as const) {
    const map = changes[section];
    if (map === undefined) continue;
    if (!isPlainObject(map)) {
      return { field: section, code: 'INVALID_TYPE', message: `${section} must be an object` };
    }
    for (const [id, entry] of Object.entries(map)) {
      if (entry === null) continue;
      if (!ENTITY_ID_PATTERN.test(id)) {
        return { field: `${section}.${id}`, code: 'INVALID_ID', message: `Invalid id at ${section}.${id}` };
      }
      if (!isPlainObject(entry)) {
        return { field: `${section}.${id}`, code: 'INVALID_TYPE', message: `Entry at ${section}.${id} must be an object` };
      }
      const secretErr = scanForInlineSecrets(entry, `${section}.${id}`);
      if (secretErr) return secretErr;
    }
  }

  if (changes.preferences !== undefined) {
    if (!isPlainObject(changes.preferences)) {
      return { field: 'preferences', code: 'INVALID_TYPE', message: 'preferences must be an object' };
    }
    const secretErr = scanForInlineSecrets(changes.preferences, 'preferences');
    if (secretErr) return secretErr;
  }

  return null;
}

/** The editor accepts OpenCode syntax. Replicated patches still address each plugin by stable ID. */
function normalizePluginList(section: Record<string, unknown>, prefix = 'plugins'): ConfigValidationError | null {
  if (!Array.isArray(section.plugins)) return null;
  const plugins: Record<string, SharedPluginConfig> = Object.create(null);
  for (const [i, item] of section.plugins.entries()) {
    const field = `${prefix}[${i}]`;
    const invalid = { field, code: 'INVALID_PLUGIN', message: `Invalid plugin at ${field}` };
    const raw = typeof item === 'string' ? { package: item.trim() } : item;
    if (!isPlainObject(raw)) return invalid;
    const { id, package: name, localPath, ...rest } = raw;
    if (name !== undefined && localPath !== undefined) return invalid;
    const spec = name ?? localPath ?? id;
    if (typeof spec !== 'string' || !spec.trim() || spec.includes('\0')) return invalid;
    const disabled = spec.startsWith('-');
    const value = disabled ? spec.slice(1) : spec;
    if (!value.trim()) return invalid;
    const key = id ?? derivePluginKeyFromSpec(value);
    if (typeof key !== 'string' || !ENTITY_ID_PATTERN.test(key) || Object.hasOwn(plugins, key)) return invalid;
    const plugin = {
      enabled: true,
      ...rest,
      ...(localPath || isPathSpec(value) || value.startsWith('file://') ? { localPath: value } : { package: value }),
      ...(disabled ? { enabled: false } : {}),
    };
    const error = validatePluginConfig(key, plugin, prefix);
    if (error) return error;
    plugins[key] = plugin;
  }
  section.plugins = { ...plugins };
  return null;
}

export function validateSharedDocument(input: unknown): { ok: true; document: YuriSharedConfigDocument } | { ok: false; error: ConfigValidationError } {
  const raw = isPlainObject(input) ? { ...input } : input;
  if (!isPlainObject(raw)) {
    return { ok: false, error: { field: '$', code: 'INVALID_SCHEMA', message: 'Root yuri.jsonc must be a JSON object' } };
  }
  const version = raw.version ?? 1;
  const pluginError = normalizePluginList(raw);
  if (pluginError) return { ok: false, error: pluginError };
  if (isPlainObject(raw.projects)) {
    const projects = { ...raw.projects };
    for (const [id, project] of Object.entries(projects)) {
      if (!isPlainObject(project) || !Array.isArray(project.plugins)) continue;
      const copy = { ...project };
      const error = normalizePluginList(copy, `projects.${id}.plugins`);
      if (error) return { ok: false, error };
      projects[id] = copy;
    }
    raw.projects = projects;
  }
  if (version !== 1) {
    return { ok: false, error: { field: 'version', code: 'UNSUPPORTED_VERSION', message: 'Unsupported yuri.jsonc schema version' } };
  }
  const doc: YuriSharedConfigDocument = {
    version: 1,
    providers: isPlainObject(raw.providers) ? (raw.providers as Record<string, ProviderConfig>) : {},
    plugins: isPlainObject(raw.plugins) ? (raw.plugins as Record<string, SharedPluginConfig>) : {},
    agents: isPlainObject(raw.agents) ? (raw.agents as Record<string, Record<string, unknown>>) : {},
    skills: isPlainObject(raw.skills) ? (raw.skills as Record<string, Record<string, unknown>>) : {},
    commands: isPlainObject(raw.commands) ? (raw.commands as Record<string, Record<string, unknown>>) : {},
    mcp: isPlainObject(raw.mcp) ? (raw.mcp as Record<string, Record<string, unknown>>) : {},
    preferences: isPlainObject(raw.preferences) ? (raw.preferences as Record<string, unknown>) : {},
    ...(isPlainObject(raw.projects) ? { projects: raw.projects as YuriSharedConfigDocument['projects'] } : {}),
  };

  for (const key of ['providers', 'plugins', 'agents', 'skills', 'commands', 'mcp', 'preferences'] as const) {
    if (raw[key] !== undefined && !isPlainObject(raw[key])) {
      return { ok: false, error: { field: key, code: 'INVALID_TYPE', message: `Section ${key} must be an object` } };
    }
  }

  const err = validatePatchChanges('shared', {
    providers: doc.providers,
    plugins: doc.plugins,
    agents: doc.agents,
    skills: doc.skills,
    commands: doc.commands,
    mcp: doc.mcp,
    preferences: doc.preferences,
  });
  if (err) return { ok: false, error: err };

  if (doc.projects) {
    for (const [projectId, override] of Object.entries(doc.projects)) {
      if (!isPlainObject(override)) {
        return { ok: false, error: { field: `projects.${projectId}`, code: 'INVALID_TYPE', message: `Project override must be an object at projects.${projectId}` } };
      }
      for (const k of Object.keys(override)) {
        if (!ALLOWED_PROJECT_OVERRIDE_SECTIONS.has(k)) {
          return { ok: false, error: { field: `projects.${projectId}.${k}`, code: 'DISALLOWED_PROJECT_FIELD', message: `Field ${k} is not allowed in project override` } };
        }
      }
      const pErr = validatePatchChanges('project', override as ConfigPatchChanges);
      if (pErr) {
        return {
          ok: false,
          error: {
            field: `projects.${projectId}.${pErr.field}`,
            code: pErr.code,
            message: pErr.message,
          },
        };
      }
    }
  }

  return { ok: true, document: doc };
}
