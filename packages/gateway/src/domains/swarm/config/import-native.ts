import os from 'node:os';
import path from 'node:path';
import {
  readNativeConfigLayers,
  type ConfigLocations,
} from '../../../plugins/config-files.ts';
import { isPathSpec, parseNpmSpec, resolvePathSpec } from '../../../plugins/plugin-config.ts';
import { isPlainObject } from './schema.ts';
import type {
  ConfigPatchInput,
  ConfigPatchResult,
  NativeImportItem,
  NativeImportPreview,
  NativeImportSelection,
  ProviderConfig,
  SharedPluginConfig,
  YuriSharedConfigDocument,
} from './types.ts';

const SENSITIVE_KEY_RE = /(?:api[_-]?key|secret|token|password|passwd|authorization|cookie|private[_-]?key)/i;
const RAW_SECRET_RE = /^(?:sk-|ghp_|gho_|xox[baprs]-|AIza|Bearer\s+)/i;

function sanitizeObjectStripSecrets(
  value: Record<string, unknown>,
  prefix: string,
  stripped: string[],
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const fieldPath = prefix ? `${prefix}.${key}` : key;
    if (SENSITIVE_KEY_RE.test(key) && key !== 'secretRef') {
      if (isPlainObject(entry) && Object.keys(entry).length === 1 && typeof entry.secretRef === 'string') {
        result[key] = { secretRef: entry.secretRef };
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
      result[key] = sanitizeObjectStripSecrets(entry, fieldPath, stripped);
      continue;
    }
    result[key] = entry;
  }
  return result;
}

function normalizePluginId(spec: string, index: number): string {
  if (isPathSpec(spec)) {
    const base = path.basename(spec).replace(/\.(?:js|ts|mjs|cjs)$/i, '');
    const clean = base.replace(/[^a-zA-Z0-9._-]/g, '-');
    return clean || `local-plugin-${index}`;
  }
  const parsed = parseNpmSpec(spec);
  if ('name' in parsed) {
    return parsed.name.replace(/^@/, '').replace(/\//g, '-');
  }
  return `plugin-${index}`;
}

export function previewNativeOpenCodeImport(
  locations: ConfigLocations,
  directory: string | null,
  existing: YuriSharedConfigDocument,
): NativeImportPreview {
  const layers = readNativeConfigLayers(locations, directory);
  const items: NativeImportItem[] = [];
  const sourceFiles: string[] = [];

  for (const layer of layers.documents) {
    sourceFiles.push(layer.path);
    const config = layer.config;
    const baseDir = path.dirname(layer.path);

    // 1. Native providers (`provider` or `providers`)
    const providerMaps = [config.provider, config.providers].filter(isPlainObject);
    for (const providerMap of providerMaps) {
      for (const [providerId, rawProvider] of Object.entries(providerMap)) {
        if (!isPlainObject(rawProvider)) continue;
        const baseURL =
          typeof rawProvider.baseURL === 'string'
            ? rawProvider.baseURL
            : isPlainObject(rawProvider.settings) && typeof rawProvider.settings.baseURL === 'string'
              ? rawProvider.settings.baseURL
              : isPlainObject(rawProvider.options) && typeof rawProvider.options.baseURL === 'string'
                ? rawProvider.options.baseURL
                : null;
        if (!baseURL) continue;
        const stripped: string[] = [];
        const warnings: string[] = [];
        let hasInlineKey = false;
        if (typeof rawProvider.apiKey === 'string' && rawProvider.apiKey.trim()) {
          stripped.push('apiKey');
          hasInlineKey = true;
        } else if (isPlainObject(rawProvider.options) && typeof rawProvider.options.apiKey === 'string') {
          stripped.push('options.apiKey');
          hasInlineKey = true;
        } else if (isPlainObject(rawProvider.settings) && typeof rawProvider.settings.apiKey === 'string') {
          stripped.push('settings.apiKey');
          hasInlineKey = true;
        }
        const safeHeaders = isPlainObject(rawProvider.headers)
          ? (sanitizeObjectStripSecrets(rawProvider.headers, 'headers', stripped) as Record<string, string>)
          : undefined;
        const safeOptions = isPlainObject(rawProvider.options)
          ? sanitizeObjectStripSecrets(rawProvider.options, 'options', stripped)
          : undefined;
        if (safeOptions) delete safeOptions.baseURL;

        const secretRef =
          isPlainObject(rawProvider.apiKey) && typeof rawProvider.apiKey.secretRef === 'string'
            ? rawProvider.apiKey.secretRef
            : hasInlineKey
              ? `provider/${providerId}`
              : undefined;
        if (hasInlineKey) {
          warnings.push('Inline credential stripped; enter key separately in Yuri credential vault');
        }
        const normalized: ProviderConfig = {
          baseURL,
          ...(secretRef ? { apiKey: { secretRef } } : {}),
          ...(safeHeaders && Object.keys(safeHeaders).length > 0 ? { headers: safeHeaders } : {}),
          ...(safeOptions && Object.keys(safeOptions).length > 0 ? { options: safeOptions } : {}),
          enabled: rawProvider.enabled !== false,
        };
        const duplicateOf = existing.providers[providerId]?.baseURL === baseURL ? providerId : undefined;
        items.push({
          id: `native:provider:${providerId}`,
          kind: 'provider',
          sourcePath: layer.path,
          value: normalized as unknown as Record<string, unknown>,
          strippedSecretFields: stripped,
          ...(duplicateOf ? { duplicateOf } : {}),
          warnings,
        });
      }
    }

    // 2. Native plugins (`plugins` or `plugin`: array OR object map, preserving disabled entries)
    const rawPluginSection = config.plugins !== undefined ? config.plugins : config.plugin;
    const pluginCandidates: Array<{
      idHint?: string;
      spec: string;
      enabled: boolean;
      rawOptions?: Record<string, unknown>;
    }> = [];
    if (Array.isArray(rawPluginSection)) {
      for (const entry of rawPluginSection) {
        let spec: string | null = null;
        let rawOptions: Record<string, unknown> | undefined;
        let enabled = true;
        let idHint: string | undefined;
        if (typeof entry === 'string') {
          spec = entry.trim();
          if (spec.startsWith('-')) {
            spec = spec.slice(1);
            enabled = false;
          }
        } else if (Array.isArray(entry) && typeof entry[0] === 'string') {
          spec = entry[0].trim();
          if (isPlainObject(entry[1])) {
            rawOptions = { ...entry[1] };
            if (rawOptions.enabled === false) {
              enabled = false;
              delete rawOptions.enabled;
            }
          }
        } else if (isPlainObject(entry)) {
          const candidate =
            typeof entry.package === 'string'
              ? entry.package
              : typeof entry.localPath === 'string'
                ? entry.localPath
                : typeof entry.path === 'string'
                  ? entry.path
                  : typeof entry.spec === 'string'
                    ? entry.spec
                    : '';
          spec = candidate.trim() || null;
          if (typeof entry.id === 'string' && entry.id.trim()) idHint = entry.id.trim();
          if (entry.enabled === false || entry.disabled === true) enabled = false;
          if (isPlainObject(entry.options)) {
            rawOptions = { ...entry.options };
            if (rawOptions.enabled === false) {
              enabled = false;
              delete rawOptions.enabled;
            }
          }
        }
        if (spec) pluginCandidates.push({ idHint, spec, enabled, rawOptions });
      }
    } else if (isPlainObject(rawPluginSection)) {
      for (const [key, entry] of Object.entries(rawPluginSection)) {
        let spec: string | null = null;
        let rawOptions: Record<string, unknown> | undefined;
        let enabled = true;
        if (typeof entry === 'boolean') {
          spec = key.trim();
          enabled = entry;
        } else if (typeof entry === 'string') {
          spec = entry.trim();
        } else if (isPlainObject(entry)) {
          const candidate =
            typeof entry.package === 'string'
              ? entry.package
              : typeof entry.localPath === 'string'
                ? entry.localPath
                : typeof entry.path === 'string'
                  ? entry.path
                  : typeof entry.spec === 'string'
                    ? entry.spec
                    : key;
          spec = candidate.trim() || null;
          if (entry.enabled === false || entry.disabled === true) enabled = false;
          if (isPlainObject(entry.options)) {
            rawOptions = { ...entry.options };
            if (rawOptions.enabled === false) {
              enabled = false;
              delete rawOptions.enabled;
            }
          }
        }
        if (spec) pluginCandidates.push({ idHint: key, spec, enabled, rawOptions });
      }
    }
    for (let i = 0; i < pluginCandidates.length; i += 1) {
      const { idHint, spec, enabled, rawOptions } = pluginCandidates[i]!;
      const stripped: string[] = [];
      const warnings: string[] = [];
      const safeOptions = rawOptions ? sanitizeObjectStripSecrets(rawOptions, 'options', stripped) : undefined;
      const isLocal = isPathSpec(spec);
      const resolvedLocal = isLocal ? resolvePathSpec(spec, os.homedir(), baseDir) : undefined;
      if (isLocal) {
        warnings.push('Local path plugin remains bound to origin machine and will not sync its absolute path');
      }
      const pluginId = idHint || normalizePluginId(spec, i);
      const normalized: SharedPluginConfig = {
        ...(isLocal ? { localPath: resolvedLocal } : { package: spec }),
        enabled,
        ...(safeOptions && Object.keys(safeOptions).length > 0 ? { options: safeOptions } : {}),
      };
      const duplicateEntry = Object.entries(existing.plugins).find(
        ([k, val]) =>
          k === pluginId ||
          (normalized.package && val.package === normalized.package) ||
          (normalized.localPath && val.localPath === normalized.localPath),
      );
      items.push({
        id: `native:plugin:${pluginId}`,
        kind: 'plugin',
        sourcePath: layer.path,
        value: normalized as unknown as Record<string, unknown>,
        strippedSecretFields: stripped,
        ...(duplicateEntry ? { duplicateOf: duplicateEntry[0] } : {}),
        warnings,
      });
    }

    // 3. Native MCP definitions (`mcp` flat or nested `mcp.servers`)
    if (isPlainObject(config.mcp)) {
      const mcpSource = isPlainObject(config.mcp.servers)
        ? (config.mcp.servers as Record<string, unknown>)
        : config.mcp;
      for (const [mcpId, rawMcp] of Object.entries(mcpSource)) {
        if (!isPlainObject(rawMcp)) continue;
        const stripped: string[] = [];
        const sanitized = sanitizeObjectStripSecrets(rawMcp, '', stripped);
        const duplicateOf = Object.hasOwn(existing.mcp, mcpId) ? mcpId : undefined;
        items.push({
          id: `native:mcp:${mcpId}`,
          kind: 'mcp',
          sourcePath: layer.path,
          value: sanitized,
          strippedSecretFields: stripped,
          ...(duplicateOf ? { duplicateOf } : {}),
          warnings: stripped.length > 0 ? ['Inline credentials stripped from MCP definition'] : [],
        });
      }
    }

    // 4. Native agents (`agent` / `agents`), commands (`command` / `commands`), skills (`skill` / `skills`)
    const extraSections = [
      { kind: 'agent' as const, existingMap: existing.agents, sources: [config.agent, config.agents] },
      { kind: 'command' as const, existingMap: existing.commands, sources: [config.command, config.commands] },
      { kind: 'skill' as const, existingMap: existing.skills, sources: [config.skill, config.skills] },
    ];
    for (const sec of extraSections) {
      for (const src of sec.sources) {
        if (!isPlainObject(src)) continue;
        for (const [id, rawVal] of Object.entries(src)) {
          if (!isPlainObject(rawVal)) continue;
          const stripped: string[] = [];
          const sanitized = sanitizeObjectStripSecrets(rawVal, '', stripped);
          const duplicateOf = Object.hasOwn(sec.existingMap, id) ? id : undefined;
          items.push({
            id: `native:${sec.kind}:${id}`,
            kind: sec.kind,
            sourcePath: layer.path,
            value: sanitized,
            strippedSecretFields: stripped,
            ...(duplicateOf ? { duplicateOf } : {}),
            warnings: stripped.length > 0 ? [`Inline credentials stripped from ${sec.kind} definition`] : [],
          });
        }
      }
    }
  }

  return {
    readonly: true,
    sourceFiles,
    items,
  };
}

export async function applyNativeOpenCodeImport(
  selection: NativeImportSelection,
  preview: NativeImportPreview,
  commitPatch: (input: ConfigPatchInput) => Promise<ConfigPatchResult>,
): Promise<ConfigPatchResult> {
  const wanted = new Set(selection.itemIds);
  const providers: Record<string, ProviderConfig> = {};
  const plugins: Record<string, SharedPluginConfig> = {};
  const mcp: Record<string, Record<string, unknown>> = {};
  const agents: Record<string, Record<string, unknown>> = {};
  const commands: Record<string, Record<string, unknown>> = {};
  const skills: Record<string, Record<string, unknown>> = {};

  for (const item of preview.items) {
    if (!wanted.has(item.id)) continue;
    const entityId = item.id.split(':').slice(2).join(':');
    if (item.kind === 'provider') {
      providers[entityId] = item.value as unknown as ProviderConfig;
    } else if (item.kind === 'plugin') {
      plugins[entityId] = item.value as unknown as SharedPluginConfig;
    } else if (item.kind === 'mcp') {
      mcp[entityId] = item.value;
    } else if (item.kind === 'agent') {
      agents[entityId] = item.value;
    } else if (item.kind === 'command') {
      commands[entityId] = item.value;
    } else if (item.kind === 'skill') {
      skills[entityId] = item.value;
    }
  }

  return commitPatch({
    scope: 'shared',
    operationId: selection.operationId,
    source: 'import',
    changes: {
      ...(Object.keys(providers).length > 0 ? { providers } : {}),
      ...(Object.keys(plugins).length > 0 ? { plugins } : {}),
      ...(Object.keys(mcp).length > 0 ? { mcp } : {}),
      ...(Object.keys(agents).length > 0 ? { agents } : {}),
      ...(Object.keys(commands).length > 0 ? { commands } : {}),
      ...(Object.keys(skills).length > 0 ? { skills } : {}),
    },
  });
}
