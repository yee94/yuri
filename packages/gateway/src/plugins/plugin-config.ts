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

function parseRaw(raw: unknown): { spec: string; options?: ConfigObject } {
  if (typeof raw === 'string') return { spec: validateSpec(raw) };
  if (Array.isArray(raw) && raw.length === 2 && isPlainObject(raw[1])) {
    return { spec: validateSpec(raw[0]), options: { ...raw[1] } };
  }
  if (isPlainObject(raw) && (raw.options === undefined || isPlainObject(raw.options))) {
    return {
      spec: validateSpec(raw.package),
      ...(raw.options === undefined ? {} : { options: { ...(raw.options as ConfigObject) } }),
    };
  }
  throw codedError('Plugin spec must be a string or { package, options } object', 'INVALID_SPEC');
}

function serializeEntry(spec: unknown, options: unknown) {
  const name = validateSpec(spec);
  return isPlainObject(options) && Object.keys(options).length > 0 ? { package: name, options: { ...options } } : name;
}

const pluginArray = (config: ConfigObject): unknown[] => {
  if (Array.isArray(config.plugins)) return config.plugins;
  return Array.isArray(config.plugin) ? config.plugin : [];
};

function writePluginArray(
  config: ConfigObject,
  plugins: unknown[],
  filePath: string,
  options?: { readonly forbidNativeTarget?: boolean },
) {
  const next: ConfigObject = { ...config };
  delete next.plugin;
  if (plugins.length > 0) {
    next.plugins = plugins.map((raw) => {
      const parsed = parseRaw(raw);
      return Array.isArray(raw) ? serializeEntry(parsed.spec, parsed.options) : raw;
    });
  } else {
    delete next.plugins;
  }
  writeConfig(next, filePath, options);
}

export function createPluginConfigStore(locations: () => ConfigLocations) {
  const isIsolated = (loc: ConfigLocations): string | null =>
    loc.yuriWorkspaceDir ? path.resolve(loc.yuriWorkspaceDir) : null;

  const projectConfigPath = (yuriWorkspaceDir: string, directory: string) => {
    const hash = createHash('sha256').update(path.resolve(directory)).digest('hex').slice(0, 16);
    return path.join(yuriWorkspaceDir, 'projects', hash, 'yuri.jsonc');
  };

  const sources = (directory: string | null) => {
    const loc = locations();
    const yuriDir = isIsolated(loc);
    if (yuriDir) {
      const layers = readYuriWorkspaceLayers(yuriDir);
      const projectDocs = directory && fs.existsSync(projectConfigPath(yuriDir, directory))
        ? [{ path: projectConfigPath(yuriDir, directory), scope: 'project' as const, config: readConfigFile(projectConfigPath(yuriDir, directory)) }]
        : [];
      return {
        isolated: true as const,
        yuriDir,
        layers: { ...layers, projectLayers: projectDocs },
        sources: [
          ...layers.documents.map((layer) => ({
            config: layer.config,
            filePath: layer.path,
            scope: 'user' as PluginScope,
          })),
          ...projectDocs.map((layer) => ({
            config: layer.config,
            filePath: layer.path,
            scope: 'project' as PluginScope,
          })),
        ],
      };
    }
    const layers = readConfigLayers(loc, directory);
    return {
      isolated: false as const,
      yuriDir: null as string | null,
      layers,
      sources: [
        ...layers.documents.filter((layer) => layer.scope !== 'project').reverse(),
        ...layers.projectLayers.toReversed(),
      ].map((layer) => ({
        config: layer.config,
        filePath: layer.path,
        scope: (layer.scope === 'project' ? 'project' : 'user') as PluginScope,
      })),
    };
  };

  const userTarget = (layers: ReturnType<typeof readConfigLayers>, yuriDir: string | null) => {
    if (yuriDir) {
      const targetPath = yuriConfigFilePath(yuriDir);
      const existing = readConfigFile(targetPath);
      return {
        targetPath,
        config: { version: 1, ...existing } as ConfigObject,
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
      pluginArray(source.config).map((raw) => {
        const parsed = parseRaw(raw);
        return {
          id: encodePluginId('config', `${source.scope}:${parsed.spec}`),
          spec: parsed.spec,
          ...(parsed.options !== undefined ? { options: parsed.options } : {}),
          scope: source.scope,
          kind: 'config' as const,
          parsedKind: isPathSpec(parsed.spec) ? ('path' as const) : ('npm' as const),
          sourcePath: source.filePath,
        };
      }),
    );

  const target = (id: string, directory: string | null) => {
    const { scope, value: spec } = decodePluginId(id, 'config');
    const source = sources(directory).sources.find(
      (candidate) => candidate.scope === scope && pluginArray(candidate.config).some((raw) => parseRaw(raw).spec === spec),
    );
    if (!source) throw codedError('Plugin entry not found', 'NOT_FOUND');
    const plugins = [...pluginArray(source.config)];
    return { source, plugins, index: plugins.findIndex((raw) => parseRaw(raw).spec === spec) };
  };

  const pluginDir = (scope: PluginScope, directory: string | null) => {
    const loc = locations();
    const yuriDir = isIsolated(loc);
    if (yuriDir) {
      if (scope === 'project') {
        if (!directory) throw codedError('Project scope requires working directory', 'INVALID_SCOPE');
        const hash = createHash('sha256').update(path.resolve(directory)).digest('hex').slice(0, 16);
        return path.join(yuriDir, 'projects', hash, 'plugins');
      }
      return path.join(yuriDir, 'plugins');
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
      pluginArray(layer.config).map((raw) => {
        const parsed = parseRaw(raw);
        const scope: PluginScope = layer.scope === 'project' ? 'project' : 'user';
        return {
          id: encodePluginId('config', `${scope}:${parsed.spec}`),
          spec: parsed.spec,
          ...(parsed.options !== undefined ? { options: parsed.options } : {}),
          scope,
          kind: 'config' as const,
          parsedKind: isPathSpec(parsed.spec) ? ('path' as const) : ('npm' as const),
          sourcePath: layer.path,
          readonly: true as const,
        };
      }),
    );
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
    ensureUserEntries: (specs: unknown) => {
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
      const loc = locations();
      const yuriDir = isIsolated(loc);
      const layers = yuriDir ? readYuriWorkspaceLayers(yuriDir) : readConfigLayers(loc, null);
      for (const { config } of layers.documents) {
        const key = Object.hasOwn(config, 'plugins') ? 'plugins' : 'plugin';
        if (Object.hasOwn(config, key) && !Array.isArray(config[key])) {
          throw codedError('Expected an array of configured plugins', 'INVALID_SPEC');
        }
        for (const raw of pluginArray(config)) {
          const { spec } = parseRaw(raw);
          if (isPathSpec(spec)) continue;
          const parsed = parseNpmSpec(spec);
          if ('name' in parsed) wanted.delete(parsed.name);
        }
      }
      if (!wanted.size) return;
      const { targetPath, config } = userTarget(layers, yuriDir);
      writePluginArray(config, [...pluginArray(config), ...wanted], targetPath, {
        forbidNativeTarget: Boolean(yuriDir || loc.isolateNative),
      });
    },
    createEntry: (entry: ConfigObject, directory: string | null) => {
      const spec = validateSpec(entry.spec);
      const scope = validateScope(entry.scope || 'user');
      const { layers, sources: existing, yuriDir, isolated } = sources(directory);
      if (existing.some((source) => source.scope === scope && pluginArray(source.config).some((raw) => parseRaw(raw).spec === spec))) {
        throw codedError(`Plugin "${spec}" already exists`, 'ENTRY_EXISTS');
      }
      let destination: { targetPath: string; config: ConfigObject };
      if (scope === 'project') {
        if (!directory) throw codedError('Project scope requires working directory', 'INVALID_SCOPE');
        const targetPath = yuriDir
          ? projectConfigPath(yuriDir, directory)
          : path.join(directory, '.opencode', 'opencode.json');
        destination = { targetPath, config: readConfigFile(targetPath) };
      } else {
        destination = userTarget(layers, yuriDir);
      }
      writePluginArray(
        destination.config,
        [...pluginArray(destination.config), serializeEntry(spec, entry.options)],
        destination.targetPath,
        { forbidNativeTarget: isolated || Boolean(locations().isolateNative) },
      );
    },
    updateEntry: (id: string, updates: ConfigObject, directory: string | null) => {
      const found = target(id, directory);
      const existing = parseRaw(found.plugins[found.index]);
      found.plugins[found.index] = serializeEntry(
        updates.spec === undefined ? existing.spec : updates.spec,
        updates.options === undefined ? existing.options : updates.options,
      );
      const loc = locations();
      writePluginArray(found.source.config, found.plugins, found.source.filePath, {
        forbidNativeTarget: Boolean(isIsolated(loc) || loc.isolateNative),
      });
    },
    deleteEntry: (id: string, directory: string | null) => {
      const found = target(id, directory);
      found.plugins.splice(found.index, 1);
      const loc = locations();
      writePluginArray(found.source.config, found.plugins, found.source.filePath, {
        forbidNativeTarget: Boolean(isIsolated(loc) || loc.isolateNative),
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
