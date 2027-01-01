// Port of the legacy `opencode/plugins.js`, `plugin-spec.js`, `plugin-icon.js` and `npm-registry.js`.
import { createHash } from 'node:crypto';
import { errorMessage } from '../core/values.ts';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  isPlainObject,
  readConfigFile,
  readConfigLayers,
  readNativeConfigLayers,
  readYuriWorkspaceLayers,
  writeConfig,
  yuriConfigFilePath,
  type ConfigLocations,
  type ConfigObject,
} from './config-files.ts';
import {
  derivePluginKeyFromSpec,
  pluginFileEntry,
  ensureLocalOpenCodeMigration,
} from './opencode-migration.ts';
import type { SharedPluginConfig, SwarmConfigFeature } from '../domains/swarm/config/types.ts';

export type PluginScope = 'user' | 'project';

const PLUGIN_FILE_NAME_PATTERN = /^[a-z0-9][a-z0-9-_.]*\.(js|ts|mjs|cjs)$/;
export const NPM_PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

const codedError = (message: string, code: string) => Object.assign(new Error(message), { code });

export function parseNpmSpec(spec: string): { name: string; version: string | null } | { malformed: true } {
  const malformed = { malformed: true } as const;
  let atIdx: number;
  if (spec.startsWith('@')) {
    const slashIdx = spec.indexOf('/');
    if (slashIdx < 2 || slashIdx === spec.length - 1) return malformed;
    atIdx = spec.indexOf('@', slashIdx + 1);
  } else {
    atIdx = spec.indexOf('@');
    if (!spec || atIdx === 0) return malformed;
  }
  if (atIdx === -1) return { name: spec, version: null };
  const version = spec.slice(atIdx + 1);
  return version ? { name: spec.slice(0, atIdx), version } : malformed;
}

export const isExactSemver = (version: string) => /^\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(version);

export const isPathSpec = (spec: string) =>
  spec.startsWith('/') ||
  spec.startsWith('./') ||
  spec.startsWith('../') ||
  spec.startsWith('~') ||
  path.win32.isAbsolute(spec);

export function resolvePathSpec(spec: string, homedir: string, cwd: string): string {
  if (spec === '~') return path.resolve(homedir);
  if (spec.startsWith('~/')) return path.resolve(homedir, spec.slice(2));
  if (spec.startsWith('./') || spec.startsWith('../')) return path.resolve(cwd, spec);
  if (path.win32.isAbsolute(spec)) return spec;
  return path.resolve(spec);
}

export const encodePluginId = (prefix: 'config' | 'file', value: string) =>
  Buffer.from(`${prefix}:${value}`).toString('base64url');

function decodePluginId(id: string, expected: 'config' | 'file') {
  const decoded = Buffer.from(id, 'base64url').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator === -1) throw codedError('Invalid plugin id', 'INVALID_SPEC');
  if (decoded.slice(0, separator) !== expected) {
    throw codedError(`Plugin ${expected === 'file' ? 'file' : 'entry'} not found`, 'NOT_FOUND');
  }
  const scoped = decoded.slice(separator + 1);
  const split = scoped.indexOf(':');
  if (split === -1) throw codedError('Plugin id value must include scope', 'INVALID_SPEC');
  return { scope: validateScope(scoped.slice(0, split)), value: scoped.slice(split + 1) };
}

function validateScope(scope: unknown): PluginScope {
  if (scope !== 'user' && scope !== 'project') throw codedError('Plugin scope must be user or project', 'INVALID_SCOPE');
  return scope;
}

function validateSpec(spec: unknown): string {
  if (typeof spec !== 'string' || !spec.trim()) throw codedError('Plugin spec must be a non-empty string', 'INVALID_SPEC');
  if (spec.includes('\0')) throw codedError('Plugin spec cannot contain null bytes', 'INVALID_SPEC');
  return spec.trim();
}

function validateFileName(fileName: unknown): string {
  if (typeof fileName !== 'string' || !fileName) throw codedError('Plugin file name is required', 'INVALID_FILENAME');
  if (/[/\\]|\.\./.test(fileName) || !PLUGIN_FILE_NAME_PATTERN.test(fileName)) {
    throw codedError(
      'Plugin file name must match /^[a-z0-9][a-z0-9-_.]*\\.(js|ts|mjs|cjs)$/ and cannot contain path traversal',
      'INVALID_FILENAME',
    );
  }
  return fileName;
}

export interface ParsedPluginEntry {
  readonly key?: string;
  readonly spec: string;
  readonly enabled: boolean;
  readonly options?: ConfigObject;
  readonly rawExtra?: ConfigObject;
}

function parseRaw(raw: unknown, fallbackKey?: string): ParsedPluginEntry {
  if (typeof raw === 'string') {
    const spec = raw.trim();
    const disabled = spec.startsWith('-');
    return { ...(fallbackKey ? { key: fallbackKey } : {}), spec: validateSpec(disabled ? spec.slice(1) : spec), enabled: !disabled };
  }
  if (typeof raw === 'boolean' && fallbackKey) {
    return { key: fallbackKey, spec: validateSpec(fallbackKey), enabled: raw };
  }
  if (Array.isArray(raw) && raw.length === 2 && isPlainObject(raw[1])) {
    const opts = { ...raw[1] };
    const enabled = opts.enabled !== false;
    return {
      ...(fallbackKey ? { key: fallbackKey } : {}),
      spec: validateSpec(raw[0]),
      enabled,
      options: opts,
    };
  }
  if (isPlainObject(raw) && (raw.options === undefined || isPlainObject(raw.options))) {
    const candidateSpec =
      raw.package !== undefined
        ? raw.package
        : raw.localPath !== undefined
          ? raw.localPath
          : raw.path !== undefined
            ? raw.path
            : raw.spec !== undefined
              ? raw.spec
              : fallbackKey ?? raw.id;
    const spec = validateSpec(candidateSpec);
    const options = raw.options === undefined ? undefined : { ...(raw.options as ConfigObject) };
    const enabled =
      raw.enabled === false || raw.disabled === true || options?.enabled === false
        ? false
        : true;
    const rawExtra: ConfigObject = {};
    for (const extraKey of ['version', 'digest', 'permissions', 'originInstance'] as const) {
      if (raw[extraKey] !== undefined) rawExtra[extraKey] = raw[extraKey];
    }
    return {
      key: fallbackKey ?? (typeof raw.id === 'string' ? raw.id : undefined),
      spec,
      enabled,
      ...(options === undefined ? {} : { options }),
      ...(Object.keys(rawExtra).length > 0 ? { rawExtra } : {}),
    };
  }
  throw codedError('Plugin spec must be a string or { package, options } object', 'INVALID_SPEC');
}

function serializeObjectEntry(
  spec: unknown,
  options: unknown,
  enabled = true,
  extra?: ConfigObject,
): SharedPluginConfig {
  const name = validateSpec(spec);
  const isLocal = isPathSpec(name) || name.startsWith('file://');
  const nextOptions = isPlainObject(options) ? { ...(options as ConfigObject) } : undefined;
  let effectiveEnabled = enabled;
  if (nextOptions && typeof nextOptions.enabled === 'boolean') {
    if (nextOptions.enabled === false) effectiveEnabled = false;
    delete nextOptions.enabled;
  }
  const hasOptions = nextOptions && Object.keys(nextOptions).length > 0;
  return {
    ...(extra ?? {}),
    ...(isLocal ? { localPath: name } : { package: name }),
    enabled: effectiveEnabled,
    ...(hasOptions ? { options: nextOptions } : {}),
  };
}

export function extractConfigPluginEntries(config: ConfigObject): { mode: 'array' | 'object'; entries: ParsedPluginEntry[] } {
  const raw = Object.hasOwn(config, 'plugins') ? config.plugins : config.plugin;
  if (Array.isArray(raw)) {
    const entries: ParsedPluginEntry[] = [];
    for (const item of raw) {
      try {
        entries.push(parseRaw(item));
      } catch {
        // Skip malformed individual entries without hiding valid plugins.
      }
    }
    return { mode: 'array', entries };
  }
  if (isPlainObject(raw)) {
    const entries: ParsedPluginEntry[] = [];
    for (const [key, value] of Object.entries(raw)) {
      if (value === null || value === undefined) continue;
      try {
        entries.push(parseRaw(value, key));
      } catch {
        // Skip malformed individual entries without hiding valid plugins.
      }
    }
    return { mode: 'object', entries };
  }
  return { mode: 'object', entries: [] };
}

function allocatePluginObjectKey(spec: string, map: Record<string, unknown>): string {
  const base = derivePluginKeyFromSpec(spec, Object.keys(map).length);
  if (!Object.hasOwn(map, base)) return base;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!Object.hasOwn(map, candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

function writePluginsToConfig(
  config: ConfigObject,
  entries: readonly ParsedPluginEntry[],
  filePath: string,
  options?: { readonly forbidNativeTarget?: boolean },
) {
  const next: ConfigObject = { ...config };
  const useObjectMap = isPlainObject(config.plugins ?? config.plugin);
  delete next.plugin;

  if (useObjectMap) {
    const map: Record<string, SharedPluginConfig> = {};
    for (const entry of entries) {
      const key = entry.key && !Object.hasOwn(map, entry.key) ? entry.key : allocatePluginObjectKey(entry.spec, map);
      map[key] = serializeObjectEntry(entry.spec, entry.options, entry.enabled, entry.rawExtra);
    }
    next.plugins = map;
  } else if (entries.length > 0) {
    next.plugins = entries.map(entry => pluginFileEntry(serializeObjectEntry(entry.spec, entry.options, entry.enabled, entry.rawExtra), entry.key));
  } else {
    delete next.plugins;
  }
  writeConfig(next, filePath, { forbidNativeTarget: options?.forbidNativeTarget });
}

export interface PluginConfigStoreOptions {
  readonly getSwarmConfig?: () => SwarmConfigFeature | null;
}

export function createPluginConfigStore(locations: () => ConfigLocations, storeOptions?: PluginConfigStoreOptions) {
  const isIsolated = (loc: ConfigLocations): string | null =>
    loc.yuriWorkspaceDir ? path.resolve(loc.yuriWorkspaceDir) : null;

  const activeSwarm = (): SwarmConfigFeature | null => storeOptions?.getSwarmConfig?.() ?? null;

  const ensureMigratedForLocal = (loc: ConfigLocations, yuriDir: string | null) => {
    if (!yuriDir) return;
    ensureLocalOpenCodeMigration(loc, yuriDir);
  };

  const projectConfigPath = (yuriWorkspaceDir: string, directory: string) => {
    const hash = createHash('sha256').update(path.resolve(directory)).digest('hex').slice(0, 16);
    return path.join(yuriWorkspaceDir, 'projects', hash, 'yuri.jsonc');
  };

  const sources = (directory: string | null) => {
    const loc = locations();
    const yuriDir = isIsolated(loc);
    const swarm = activeSwarm();

    if (swarm) {
      const snap = swarm.getSnapshot().config;
      const swarmUserSource = {
        config: { version: 1, plugins: snap.plugins } as ConfigObject,
        filePath: swarm.configPath,
        scope: 'user' as PluginScope,
        swarmBacked: true as const,
      };
      const projectDocs =
        yuriDir && directory && fs.existsSync(projectConfigPath(yuriDir, directory))
          ? [
              {
                path: projectConfigPath(yuriDir, directory),
                scope: 'project' as const,
                config: readConfigFile(projectConfigPath(yuriDir, directory)),
              },
            ]
          : [];
      return {
        isolated: true as const,
        yuriDir,
        swarm,
        layers: {
          documents: [{ path: swarm.configPath, scope: 'user' as const, config: swarmUserSource.config }],
          projectLayers: projectDocs,
          paths: { userPath: swarm.configPath, customPath: null as string | null },
        },
        sources: [
          swarmUserSource,
          ...projectDocs.map((layer) => ({
            config: layer.config,
            filePath: layer.path,
            scope: 'project' as PluginScope,
            swarmBacked: false as const,
          })),
        ],
      };
    }

    if (yuriDir) {
      ensureMigratedForLocal(loc, yuriDir);
      const layers = readYuriWorkspaceLayers(yuriDir);
      const projectDocs =
        directory && fs.existsSync(projectConfigPath(yuriDir, directory))
          ? [
              {
                path: projectConfigPath(yuriDir, directory),
                scope: 'project' as const,
                config: readConfigFile(projectConfigPath(yuriDir, directory)),
              },
            ]
          : [];
      return {
        isolated: true as const,
        yuriDir,
        swarm: null as SwarmConfigFeature | null,
        layers: { ...layers, projectLayers: projectDocs },
        sources: [
          ...layers.documents.map((layer) => ({
            config: layer.config,
            filePath: layer.path,
            scope: 'user' as PluginScope,
            swarmBacked: false as const,
          })),
          ...projectDocs.map((layer) => ({
            config: layer.config,
            filePath: layer.path,
            scope: 'project' as PluginScope,
            swarmBacked: false as const,
          })),
        ],
      };
    }

    const layers = readConfigLayers(loc, directory);
    return {
      isolated: false as const,
      yuriDir: null as string | null,
      swarm: null as SwarmConfigFeature | null,
      layers,
      sources: [
        ...layers.documents.filter((layer) => layer.scope !== 'project').reverse(),
        ...layers.projectLayers.toReversed(),
      ].map((layer) => ({
        config: layer.config,
        filePath: layer.path,
        scope: (layer.scope === 'project' ? 'project' : 'user') as PluginScope,
        swarmBacked: false as const,
      })),
    };
  };

  const userTarget = (layers: ReturnType<typeof readConfigLayers>, yuriDir: string | null) => {
    if (yuriDir) {
      const targetPath = yuriConfigFilePath(yuriDir);
      const existing = readConfigFile(targetPath);
      return {
        targetPath,
        config: existing,
      };
    }
    const targetPath = layers.paths.customPath || layers.paths.userPath;
    const existing = layers.documents.findLast((layer) => layer.path === targetPath)?.config ?? readConfigFile(targetPath);
    return {
      targetPath,
      config: { $schema: 'https://opencode.ai/config.json', lsp: true, ...existing } as ConfigObject,
    };
  };

  const listEntries = (directory: string | null) =>
    sources(directory).sources.flatMap((source) =>
      extractConfigPluginEntries(source.config).entries.map((parsed) => ({
        id: encodePluginId('config', `${source.scope}:${parsed.spec}`),
        spec: parsed.spec,
        enabled: parsed.enabled,
        ...(parsed.key ? { pluginKey: parsed.key } : {}),
        ...(parsed.options !== undefined ? { options: parsed.options } : {}),
        scope: source.scope,
        kind: 'config' as const,
        parsedKind: isPathSpec(parsed.spec) || parsed.spec.startsWith('file://') ? ('path' as const) : ('npm' as const),
        sourcePath: source.filePath,
      })),
    );

  const target = (id: string, directory: string | null) => {
    const { scope, value: spec } = decodePluginId(id, 'config');
    const resolved = sources(directory);
    const source = resolved.sources.find(
      (candidate) =>
        candidate.scope === scope && extractConfigPluginEntries(candidate.config).entries.some((item) => item.spec === spec),
    );
    if (!source) throw codedError('Plugin entry not found', 'NOT_FOUND');
    const extracted = extractConfigPluginEntries(source.config);
    return {
      source,
      swarm: resolved.swarm,
      yuriDir: resolved.yuriDir,
      entries: [...extracted.entries],
      index: extracted.entries.findIndex((item) => item.spec === spec),
    };
  };

  const pluginDir = (scope: PluginScope, directory: string | null) => {
    const loc = locations();
    const yuriDir = isIsolated(loc);
    const swarm = activeSwarm();
    const isolatedRoot = yuriDir ?? (swarm ? path.dirname(swarm.configPath) : null);
    if (isolatedRoot) {
      if (scope === 'project') {
        if (!directory) throw codedError('Project scope requires working directory', 'INVALID_SCOPE');
        const hash = createHash('sha256').update(path.resolve(directory)).digest('hex').slice(0, 16);
        return path.join(isolatedRoot, 'projects', hash, 'plugins');
      }
      return path.join(isolatedRoot, 'plugins');
    }
    if (scope === 'project') {
      if (!directory) throw codedError('Project scope requires working directory', 'INVALID_SCOPE');
      return path.join(directory, '.opencode', 'plugins');
    }
    const { configDir, customPath } = loc;
    return path.join(customPath ? path.dirname(customPath) : configDir, 'plugins');
  };

  const fileTarget = (id: string, directory: string | null) => {
    const { scope, value } = decodePluginId(id, 'file');
    const fileName = validateFileName(value);
    return { fileName, scope, absolutePath: path.join(pluginDir(scope, directory), fileName) };
  };

  const listNativeEntries = (directory: string | null) => {
    const layers = readNativeConfigLayers(locations(), directory);
    const ordered = [
      ...layers.documents.filter((layer) => layer.scope !== 'project').reverse(),
      ...layers.projectLayers.toReversed(),
    ];
    return ordered.flatMap((layer) =>
      extractConfigPluginEntries(layer.config).entries.map((parsed) => {
        const scope: PluginScope = layer.scope === 'project' ? 'project' : 'user';
        return {
          id: encodePluginId('config', `${scope}:${parsed.spec}`),
          spec: parsed.spec,
          enabled: parsed.enabled,
          ...(parsed.options !== undefined ? { options: parsed.options } : {}),
          scope,
          kind: 'config' as const,
          parsedKind: isPathSpec(parsed.spec) || parsed.spec.startsWith('file://') ? ('path' as const) : ('npm' as const),
          sourcePath: layer.path,
          readonly: true as const,
        };
      }),
    );
  };

  const commitSwarmPlugins = async (
    swarm: SwarmConfigFeature,
    pluginChanges: Record<string, SharedPluginConfig | null>,
    opPrefix: string,
  ): Promise<void> => {
    const res = await swarm.patch({
      scope: 'shared',
      operationId: `plugin-host:${opPrefix}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
      source: 'ui',
      changes: { plugins: pluginChanges },
    });
    if (!res.ok) {
      throw codedError(res.error?.message ?? 'Failed to save plugin configuration', res.error?.code ?? 'INVALID_SPEC');
    }
  };

  return {
    listEntries,
    listNativeEntries,
    getEntry: (id: string, directory: string | null) => {
      decodePluginId(id, 'config');
      const entry = listEntries(directory).find((item) => item.id === id);
      if (!entry) throw codedError('Plugin entry not found', 'NOT_FOUND');
      return entry;
    },
    ensureUserEntries: (specs: unknown): void | Promise<void> => {
      if (!Array.isArray(specs) || specs.length > 100) {
        throw codedError('Expected up to 100 plugin package names', 'INVALID_SPEC');
      }
      const wanted = new Set(
        specs.map((value) => {
          const name = validateSpec(value);
          if (name.length > 214 || !NPM_PACKAGE_NAME_PATTERN.test(name)) {
            throw codedError('Expected an unversioned npm package name', 'INVALID_SPEC');
          }
          return name;
        }),
      );
      if (!wanted.size) return;

      const swarm = activeSwarm();
      if (swarm) {
        const currentPlugins = swarm.getSnapshot().config.plugins;
        for (const parsed of extractConfigPluginEntries({ plugins: currentPlugins }).entries) {
          if (isPathSpec(parsed.spec)) continue;
          const npm = parseNpmSpec(parsed.spec);
          if ('name' in npm) wanted.delete(npm.name);
        }
        if (!wanted.size) return;
        const additions: Record<string, SharedPluginConfig> = {};
        const workingMap: Record<string, unknown> = { ...currentPlugins };
        for (const name of wanted) {
          const key = allocatePluginObjectKey(name, workingMap);
          workingMap[key] = true;
          additions[key] = { package: name, enabled: true };
        }
        return commitSwarmPlugins(swarm, additions, 'ensure');
      }

      const loc = locations();
      const yuriDir = isIsolated(loc);
      ensureMigratedForLocal(loc, yuriDir);
      const layers = yuriDir ? readYuriWorkspaceLayers(yuriDir) : readConfigLayers(loc, null);
      for (const { config } of layers.documents) {
        const key = Object.hasOwn(config, 'plugins') ? 'plugins' : 'plugin';
        if (Object.hasOwn(config, key) && !Array.isArray(config[key]) && !isPlainObject(config[key])) {
          throw codedError('Expected an array or object of configured plugins', 'INVALID_SPEC');
        }
        for (const parsed of extractConfigPluginEntries(config).entries) {
          if (isPathSpec(parsed.spec)) continue;
          const npm = parseNpmSpec(parsed.spec);
          if ('name' in npm) wanted.delete(npm.name);
        }
      }
      if (!wanted.size) return;
      const { targetPath, config } = userTarget(layers, yuriDir);
      const currentEntries = extractConfigPluginEntries(config).entries;
      const nextEntries: ParsedPluginEntry[] = [
        ...currentEntries,
        ...[...wanted].map((spec) => ({ spec, enabled: true })),
      ];
      writePluginsToConfig(config, nextEntries, targetPath, {
        forbidNativeTarget: Boolean(yuriDir || loc.isolateNative),
      });
    },
    createEntry: (entry: ConfigObject, directory: string | null): void | Promise<void> => {
      const spec = validateSpec(entry.spec);
      const scope = validateScope(entry.scope || 'user');
      const enabled =
        entry.enabled === false || (isPlainObject(entry.options) && entry.options.enabled === false) ? false : true;
      const { layers, sources: existing, yuriDir, isolated, swarm } = sources(directory);
      if (
        existing.some(
          (source) =>
            source.scope === scope &&
            extractConfigPluginEntries(source.config).entries.some((item) => item.spec === spec),
        )
      ) {
        throw codedError(`Plugin "${spec}" already exists`, 'ENTRY_EXISTS');
      }

      if (swarm && scope === 'user') {
        const currentPlugins = swarm.getSnapshot().config.plugins;
        const key = allocatePluginObjectKey(spec, currentPlugins);
        return commitSwarmPlugins(
          swarm,
          { [key]: serializeObjectEntry(spec, entry.options, enabled) },
          `create-${key}`,
        );
      }

      let destination: { targetPath: string; config: ConfigObject };
      if (scope === 'project') {
        if (!directory) throw codedError('Project scope requires working directory', 'INVALID_SCOPE');
        const isolatedRoot = yuriDir ?? (swarm ? path.dirname(swarm.configPath) : null);
        const targetPath = isolatedRoot
          ? projectConfigPath(isolatedRoot, directory)
          : path.join(directory, '.opencode', 'opencode.json');
        destination = { targetPath, config: readConfigFile(targetPath) };
      } else {
        destination = userTarget(layers, yuriDir);
      }
      const nextEntries: ParsedPluginEntry[] = [
        ...extractConfigPluginEntries(destination.config).entries,
        {
          spec,
          enabled,
          ...(isPlainObject(entry.options) ? { options: { ...entry.options } } : {}),
        },
      ];
      writePluginsToConfig(destination.config, nextEntries, destination.targetPath, {
        forbidNativeTarget: isolated || Boolean(locations().isolateNative),
      });
    },
    updateEntry: (id: string, updates: ConfigObject, directory: string | null): void | Promise<void> => {
      const found = target(id, directory);
      const existing = found.entries[found.index]!;
      const nextSpec = updates.spec === undefined ? existing.spec : validateSpec(updates.spec);
      const nextOptions =
        updates.options === undefined
          ? existing.options
          : isPlainObject(updates.options)
            ? { ...updates.options }
            : undefined;
      const nextEnabled =
        typeof updates.enabled === 'boolean'
          ? updates.enabled
          : isPlainObject(nextOptions) && typeof nextOptions.enabled === 'boolean'
            ? nextOptions.enabled
            : existing.enabled;

      if (found.source.swarmBacked && found.swarm) {
        const key = existing.key ?? allocatePluginObjectKey(nextSpec, found.swarm.getSnapshot().config.plugins);
        return commitSwarmPlugins(
          found.swarm,
          { [key]: serializeObjectEntry(nextSpec, nextOptions, nextEnabled, existing.rawExtra) },
          `update-${key}`,
        );
      }

      found.entries[found.index] = {
        ...existing,
        spec: nextSpec,
        enabled: nextEnabled,
        ...(nextOptions !== undefined ? { options: nextOptions } : { options: undefined }),
      };
      const loc = locations();
      const yuriDir = isIsolated(loc);
      writePluginsToConfig(found.source.config, found.entries, found.source.filePath, {
        forbidNativeTarget: Boolean(yuriDir || loc.isolateNative),
      });
    },
    deleteEntry: (id: string, directory: string | null): void | Promise<void> => {
      const found = target(id, directory);
      const removed = found.entries[found.index]!;

      if (found.source.swarmBacked && found.swarm) {
        const key = removed.key;
        if (!key) throw codedError('Plugin entry not found', 'NOT_FOUND');
        return commitSwarmPlugins(found.swarm, { [key]: null }, `delete-${key}`);
      }

      found.entries.splice(found.index, 1);
      const loc = locations();
      const yuriDir = isIsolated(loc);
      writePluginsToConfig(found.source.config, found.entries, found.source.filePath, {
        forbidNativeTarget: Boolean(yuriDir || loc.isolateNative),
      });
    },
    listFiles: (directory: string | null) => {
      const scopes: PluginScope[] = directory ? ['user', 'project'] : ['user'];
      return scopes.flatMap((scope) => {
        const dir = pluginDir(scope, directory);
        if (!fs.existsSync(dir)) return [];
        return fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && PLUGIN_FILE_NAME_PATTERN.test(entry.name) && !entry.name.includes('..'))
          .map((entry) => ({
            id: encodePluginId('file', `${scope}:${entry.name}`),
            fileName: entry.name,
            scope,
            kind: 'file' as const,
            absolutePath: path.join(dir, entry.name),
          }));
      });
    },
    readFile: (id: string, directory: string | null) => {
      const { fileName, scope, absolutePath } = fileTarget(id, directory);
      if (!fs.existsSync(absolutePath)) throw codedError('Plugin file not found', 'NOT_FOUND');
      return { fileName, scope, content: fs.readFileSync(absolutePath, 'utf8') };
    },
    writeFile: (file: ConfigObject, directory: string | null, overwrite = false) => {
      const fileName = validateFileName(file.fileName);
      const dir = pluginDir(validateScope(file.scope || 'user'), directory);
      const absolutePath = path.join(dir, fileName);
      if (!overwrite && fs.existsSync(absolutePath)) {
        throw codedError(`Plugin file "${fileName}" already exists`, 'FILE_EXISTS');
      }
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(absolutePath, typeof file.content === 'string' ? file.content : '', 'utf8');
    },
    deleteFile: (id: string, directory: string | null) => {
      const { fileName, absolutePath } = fileTarget(id, directory);
      if (!fs.existsSync(absolutePath)) throw codedError(`Plugin file "${fileName}" not found`, 'NOT_FOUND');
      fs.unlinkSync(absolutePath);
    },
  };
}

const ICON_MAX_LENGTH = 3 << 19;

export function sanitizePluginIcon(value: unknown): string | undefined {
  const icon = typeof value === 'string' ? value.trim() : '';
  return icon.length > 0 && icon.length <= ICON_MAX_LENGTH && /^(https:\/\/|data:image\/)/i.test(icon) ? icon : undefined;
}

export async function readLocalPluginIcon(absolutePath: string): Promise<string | undefined> {
  try {
    const stat = await fs.promises.stat(absolutePath);
    let directory = stat.isDirectory() ? absolutePath : path.dirname(absolutePath);
    for (let depth = 0; depth < 32; depth++) {
      const manifest = path.join(directory, 'package.json');
      try {
        const metadata = await fs.promises.stat(manifest);
        if (!metadata.isFile() || metadata.size > 2 * 1024 * 1024) return undefined;
        return sanitizePluginIcon(JSON.parse(await fs.promises.readFile(manifest, 'utf8')).icon);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      }
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  } catch {
    // Optional artwork must not change the plugin path's load status.
  }
  return undefined;
}

export type NpmLookupResult =
  | {
      readonly ok: true;
      readonly latest: string | null;
      readonly versions: string[];
      readonly icon?: string;
      readonly description?: string;
      readonly readme?: string;
    }
  | { readonly ok: false; readonly status: number | 'network'; readonly error: string };

export type GetNpmInfo = (name: string, options: { forceRefresh: boolean; cwd?: string }) => Promise<NpmLookupResult>;

const describePackage = (data: Record<string, unknown>, icon: unknown) => {
  const safeIcon = sanitizePluginIcon(icon);
  return {
    ...(safeIcon ? { icon: safeIcon } : {}),
    ...(typeof data.description === 'string' ? { description: data.description.slice(0, 4096) } : {}),
    ...(typeof data.readme === 'string' ? { readme: data.readme.slice(0, 131072) } : {}),
  };
};

/** The user's npm CLI honours `.npmrc` scopes and auth; `null` falls back to the public registry. */
function lookupViaNpmCli(name: string, cwd: string | undefined): Promise<NpmLookupResult | null> {
  if (!/^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(name)) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['view', name, 'dist-tags', 'versions', 'icon', 'description', 'readme', '--json'],
      { cwd, timeout: 15_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, shell: process.platform === 'win32' },
      (error, stdout, stderr) => {
        if (error) {
          resolve(
            /\bE404\b|404 Not Found/i.test(`${stdout}\n${stderr}`)
              ? { ok: false, status: 404, error: 'Package not found' }
              : null,
          );
          return;
        }
        try {
          const data = JSON.parse(String(stdout)) as Record<string, unknown>;
          const latest = (data['dist-tags'] as { latest?: string } | undefined)?.latest ?? null;
          const raw = typeof data.versions === 'string' ? [data.versions] : data.versions;
          const versions = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
          resolve({ ok: true, latest, versions, ...describePackage(data, data.icon) });
        } catch {
          resolve(null);
        }
      },
    );
  });
}

async function lookupOverHttp(name: string): Promise<NpmLookupResult> {
  try {
    const encoded = encodeURIComponent(name).replace(/^%40/, '@');
    const response = await fetch(`https://registry.npmjs.org/${encoded}`, {
      headers: { 'User-Agent': 'yuri-gateway', Accept: 'application/json' },
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 404) return { ok: false, status: 404, error: 'Package not found' };
    if (!response.ok) return { ok: false, status: response.status, error: `Registry returned ${response.status}` };
    const data = (await response.json()) as Record<string, any>;
    const latest: string | null = data['dist-tags']?.latest ?? null;
    const release = (latest ? data.versions?.[latest] : undefined) ?? {};
    return {
      ok: true,
      latest,
      versions: Object.keys(data.versions ?? {}),
      ...describePackage({ description: release.description, readme: data.readme }, release.icon),
    };
  } catch (error) {
    return { ok: false, status: 'network', error: errorMessage(error) };
  }
}

export function createNpmInfo(): GetNpmInfo {
  const cache = new Map<string, { fetchedAt: number; payload: NpmLookupResult }>();
  const inFlight = new Map<string, Promise<NpmLookupResult>>();
  return async (name, { forceRefresh, cwd }) => {
    // The cwd selects which `.npmrc` applies, so it is part of the cache identity.
    const key = cwd ? `${cwd}\0${name}` : name;
    const cached = cache.get(key);
    if (cached && !forceRefresh && Date.now() - cached.fetchedAt < 3_600_000) return cached.payload;
    const existing = inFlight.get(key);
    if (existing && !forceRefresh) return existing;
    const lookup = (async () => {
      const result = (await lookupViaNpmCli(name, cwd)) ?? (await lookupOverHttp(name));
      if (result.ok || result.status === 404) cache.set(key, { fetchedAt: Date.now(), payload: result });
      return result;
    })();
    inFlight.set(key, lookup);
    try {
      return await lookup;
    } finally {
      if (inFlight.get(key) === lookup) inFlight.delete(key);
    }
  };
}
