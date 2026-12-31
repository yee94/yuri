import { createHash, randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fail, isRecord, text, type Body } from '../workspace/http.ts';
import type { ConfigPatchResult, ProviderConfig, SwarmConfigFeature } from '../swarm/config/types.ts';
import * as entities from './entities.ts';
import { localProjects, writeFileAtomic, type Settings, type SettingsStore } from './settings-store.ts';

const MASK = '••••••••';

const SHARED_PREFERENCE_KEYS: ReadonlySet<string> = new Set(`
  activityRenderMode autoCreateWorktree chatRenderMode collapsibleThinkingBlocks cornerRadius darkThemeId
  defaultAgent defaultModel defaultVariant diffLayoutPreference favoriteModels followUpBehavior fontSize
  gitModelId gitProviderId gitmojiEnabled globalBehaviorPrompt hiddenModels lightThemeId markdownDisplayMode
  monoFont padding permissionAutoAccept providerOrder questionAutoDelegateEnabled recentAgents recentEfforts
  recentModels responseStyleCustomInstructions responseStyleEnabled responseStylePreset sessionTitleRefreshEnabled
  shortcutOverrides showAssistantTps showExpandedBashTools showReasoningTraces showSubagentTaskDetails
  showToolFileIcons showTurnChangedFiles skillCatalogs smallModelOverride smallModelUseDefault
  summarizeLastMessage summaryCommitPrompt summaryLength summaryModelID summaryModelMode summaryProviderID
  summarySessionTitlePrompt summaryThreshold themeId themeVariant timeFormatPreference toolCallExpansion
  typographySizes uiFont uiLanguage usageCollapsedFamilies usageDisplayMode usageDropdownProviders
  usageExpandedFamilies usageLowQuotaPercent usageModelGroups usageProviderOrder usageSelectedModels
  usageShowPredValues useSystemTheme userMessageRenderingMode weekStartPreference zenModel
`.trim().split(/\s+/));

export const nextSwarmOpId = (prefix: string) => `ui:${prefix}:${randomUUID()}`;

const safeSegment = (value: string) => value.replace(/[^a-zA-Z0-9._-]/g, '_') || 'default';

export function extractSharedPreferences(changes: Settings): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(changes)) {
    if (SHARED_PREFERENCE_KEYS.has(key) && value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

export function overlaySharedPreferences(local: Settings, swarm: SwarmConfigFeature): Settings {
  const prefs = swarm.getSnapshot().config.preferences;
  const merged: Settings = { ...local };
  for (const [key, value] of Object.entries(prefs)) {
    if (SHARED_PREFERENCE_KEYS.has(key) && value !== undefined) {
      merged[key] = value;
    }
  }
  return merged;
}

export function assertPatchOk(result: ConfigPatchResult): void {
  if (result.ok) return;
  const code = result.error?.code ?? 'swarm_config_error';
  const message = result.error?.message ?? 'Failed to commit shared configuration';
  const status = code === 'REVISION_MISMATCH' ? 409 : 400;
  throw fail(status, code, message);
}

export async function resolveSwarmProjectId(
  directory: string | null,
  settings: SettingsStore,
): Promise<string | undefined> {
  if (!directory) return undefined;
  const resolved = path.resolve(directory);
  const current = await settings.read();
  for (const proj of localProjects(current)) {
    const candidates = [proj.path, ...(Array.isArray(proj.paths) ? proj.paths : [])];
    if (candidates.some((p) => typeof p === 'string' && path.resolve(p) === resolved)) {
      return proj.id;
    }
  }
  return `dir_${createHash('sha256').update(resolved).digest('hex').slice(0, 16)}`;
}

export const swarmPrivateTuiPath = (swarm: SwarmConfigFeature): string =>
  path.join(path.dirname(swarm.configPath), 'tui.jsonc');

export function swarmSkillPrivateDir(swarm: SwarmConfigFeature, name: string, projectId?: string): string {
  const base = path.dirname(swarm.configPath);
  return projectId
    ? path.join(base, 'project-skills', safeSegment(projectId), name)
    : path.join(base, 'skills', name);
}

export async function safePrivateSkillFile(dir: string, relative: string): Promise<string> {
  if (!relative || relative.split(/[\\/]/).some((segment) => segment === '..' || segment === '') || path.isAbsolute(relative)) {
    throw fail(400, 'validation_error', 'Invalid file path');
  }
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const root = await fsp.realpath(dir);
  const target = path.join(root, relative);
  let probe = target;
  while (probe !== root) {
    const real = await fsp.realpath(probe).catch(() => null);
    if (real && real !== root && !real.startsWith(`${root}${path.sep}`)) {
      throw fail(403, 'access_denied', 'Access denied');
    }
    probe = path.dirname(probe);
  }
  return target;
}

export function locateSwarmEntity(
  swarm: SwarmConfigFeature,
  section: 'agents' | 'commands' | 'mcp' | 'skills',
  name: string,
  projectId?: string,
): { scope: entities.Scope; projectId?: string; value: Body } | null {
  const base = swarm.getSnapshot().config;
  if (projectId) {
    const projEntry = base.projects?.[projectId]?.[section]?.[name];
    if (isRecord(projEntry)) {
      return { scope: 'project', projectId, value: projEntry as Body };
    }
  }
  const sharedEntry = base[section]?.[name];
  if (isRecord(sharedEntry)) {
    return { scope: 'user', value: sharedEntry as Body };
  }
  return null;
}

export function mergeEntityFieldsForSwarm(kind: entities.MarkdownKind, existing: Body, updates: Body): Body {
  const next: Body = { ...existing };
  const cleaned: Body = { ...updates };
  delete cleaned.scope;
  delete cleaned.native;

  // Match entities.ts: `provider/model#variant` replaces stale legacy `variant`.
  if (Object.hasOwn(cleaned, 'model') && !Object.hasOwn(cleaned, 'variant')) {
    cleaned.variant = null;
  }

  for (const [key, value] of Object.entries(cleaned)) {
    if (value === null || value === undefined) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  // Normalize alternate body key aliases if both exist (e.g. prompt -> system)
  const primaryBody = kind.bodyKeys[0]!;
  for (const alias of kind.bodyKeys.slice(1)) {
    if (typeof next[alias] === 'string' && !next[primaryBody]) {
      next[primaryBody] = next[alias];
      delete next[alias];
    }
  }
  return next;
}

export function maskSwarmMcpEntry(value: Body): Body {
  const out: Body = { ...value };
  for (const mapKey of ['environment', 'headers'] as const) {
    if (isRecord(out[mapKey])) {
      out[mapKey] = Object.fromEntries(Object.keys(out[mapKey] as Body).map((k) => [k, MASK]));
    }
  }
  if (isRecord(out.oauth) && 'clientSecret' in out.oauth) {
    out.oauth = { ...out.oauth, clientSecret: MASK };
  }
  return out;
}

export async function sanitizeMcpForSwarm(
  name: string,
  incoming: Body,
  existing: Body | undefined,
  swarm: SwarmConfigFeature,
): Promise<Body> {
  const { scope: _scope, name: _name, ...fields } = incoming;
  const result: Body = { ...(existing ?? {}), ...fields };

  for (const mapKey of ['environment', 'headers'] as const) {
    if (!Object.hasOwn(fields, mapKey)) continue;
    const rawMap = fields[mapKey];
    if (!isRecord(rawMap)) continue;
    const prevMap = isRecord(existing?.[mapKey]) ? (existing![mapKey] as Body) : {};
    const nextMap: Record<string, unknown> = {};
    for (const [entryKey, entryVal] of Object.entries(rawMap)) {
      if (entryVal === MASK) {
        if (Object.hasOwn(prevMap, entryKey)) nextMap[entryKey] = prevMap[entryKey];
        continue;
      }
      if (isRecord(entryVal) && typeof entryVal.secretRef === 'string') {
        nextMap[entryKey] = { secretRef: entryVal.secretRef };
        continue;
      }
      if (typeof entryVal === 'string' && entryVal.length > 0) {
        const ref = `mcp/${safeSegment(name)}/${mapKey}/${safeSegment(entryKey)}`;
        await swarm.putSecret({ secretRef: ref, value: entryVal, purpose: 'mcp' });
        nextMap[entryKey] = { secretRef: ref };
      }
    }
    result[mapKey] = nextMap;
  }

  if (Object.hasOwn(fields, 'oauth') && isRecord(fields.oauth)) {
    const prevOauth = isRecord(existing?.oauth) ? (existing!.oauth as Body) : {};
    const nextOauth: Body = { ...prevOauth, ...fields.oauth };
    const cs = fields.oauth.clientSecret;
    if (cs === MASK) {
      if (Object.hasOwn(prevOauth, 'clientSecret')) nextOauth.clientSecret = prevOauth.clientSecret;
      else delete nextOauth.clientSecret;
    } else if (isRecord(cs) && typeof cs.secretRef === 'string') {
      nextOauth.clientSecret = { secretRef: cs.secretRef };
    } else if (typeof cs === 'string' && cs.length > 0) {
      const ref = `mcp/${safeSegment(name)}/oauth/clientSecret`;
      await swarm.putSecret({ secretRef: ref, value: cs, purpose: 'mcp' });
      nextOauth.clientSecret = { secretRef: ref };
    }
    result.oauth = nextOauth;
  }

  return result;
}

export async function listPrivateSkillFiles(dir: string, relative = ''): Promise<string[]> {
  const entries = await fsp.readdir(path.join(dir, relative), { withFileTypes: true }).catch(() => []);
  const result: string[] = [];
  for (const entry of entries) {
    const child = path.posix.join(relative, entry.name);
    if (entry.isDirectory() && child.split('/').length < 6) {
      result.push(...(await listPrivateSkillFiles(dir, child)));
    } else if (entry.isFile() && result.length < 500) {
      result.push(child);
    }
  }
  return result;
}

export async function writeSwarmSkillSupportingFiles(
  swarm: SwarmConfigFeature,
  name: string,
  supportingFiles: unknown,
  projectId?: string,
): Promise<string[]> {
  const dir = swarmSkillPrivateDir(swarm, name, projectId);
  const written: string[] = [];
  if (!Array.isArray(supportingFiles)) return written;
  for (const extra of supportingFiles) {
    if (!isRecord(extra)) continue;
    const rel = text(extra.path);
    if (!rel) continue;
    const target = await safePrivateSkillFile(dir, rel);
    await writeFileAtomic(target, String(extra.content ?? ''), 0o600);
    written.push(rel);
  }
  return written;
}

export function buildSwarmSkillDetail(
  swarm: SwarmConfigFeature,
  name: string,
  stored: Body,
  scope: entities.Scope,
  supportingFilePaths: readonly string[],
  projectId?: string,
) {
  const dir = swarmSkillPrivateDir(swarm, name, projectId);
  const virtualPath = path.join(dir, 'SKILL.md');
  const description = text(stored.description);
  const instructions = typeof stored.instructions === 'string' ? stored.instructions : '';
  const fields = Object.keys(stored).filter((k) => k !== 'instructions' && k !== 'supportingFiles');
  return {
    name,
    description,
    scope,
    path: virtualPath,
    sources: {
      md: {
        exists: true,
        path: virtualPath,
        dir,
        fields,
        scope,
        name: text(stored.name) || name,
        description,
        instructions,
        supportingFiles: supportingFilePaths.map((file) => ({ path: file, name: path.basename(file) })),
      },
    },
    config: { ...stored, name: text(stored.name) || name, description, instructions },
  };
}

export function buildSwarmCustomProviderConfig(
  baseURL: string,
  provider: Body,
  secretRef?: string,
): ProviderConfig {
  return {
    baseURL,
    ...(secretRef ? { apiKey: { secretRef } } : {}),
    enabled: true,
    options: {
      name: provider.name,
      package: provider.package,
      settings: provider.settings,
      models: provider.models,
    },
  };
}
