import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { rawSessionV2ToBuiltinInfo } from '../../core/legacy-migration.ts';
import { openSqliteDb, type SqliteDb } from '../../core/sqlite.ts';
import type { BuiltinCatalog, BuiltinMessage, BuiltinSessionInfo } from './builtin-engine.ts';

const CATALOG_TTL_MS = 5_000;

const DEFAULT_AGENTS: ReadonlyArray<Record<string, unknown>> = [
  { id: 'build', name: 'build', mode: 'primary', description: 'Default coding agent with full tool access' },
  { id: 'plan', name: 'plan', mode: 'primary', description: 'Read-only planning and analysis agent' },
  { id: 'general', name: 'general', mode: 'subagent', description: 'General-purpose subagent' },
  { id: 'explore', name: 'explore', mode: 'subagent', description: 'Fast read-only codebase explorer' },
];

const ENV_PROVIDER_KEYS: ReadonlyArray<[string, string]> = [
  ['OPENAI_API_KEY', 'openai'],
  ['ANTHROPIC_API_KEY', 'anthropic'],
  ['GEMINI_API_KEY', 'google'],
  ['GOOGLE_GENERATIVE_AI_API_KEY', 'google'],
  ['DEEPSEEK_API_KEY', 'deepseek'],
  ['XAI_API_KEY', 'xai'],
  ['OPENROUTER_API_KEY', 'openrouter'],
  ['MISTRAL_API_KEY', 'mistral'],
  ['GROQ_API_KEY', 'groq'],
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function readJsoncFile(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = parseJsonc(fs.readFileSync(filePath, 'utf8'), [], { allowTrailingComma: true });
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readJsonFile(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readFirstConfig(dir: string): Record<string, unknown> {
  for (const name of ['opencode.jsonc', 'opencode.json', 'config.json']) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return readJsoncFile(candidate);
  }
  return {};
}

function parseFrontmatter(markdown: string): Record<string, unknown> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match) return {};
  const result: Record<string, unknown> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const key = kv[1]!;
    const raw = kv[2]!.trim().replace(/^['"]|['"]$/g, '');
    if (raw === 'true') result[key] = true;
    else if (raw === 'false') result[key] = false;
    else result[key] = raw;
  }
  return result;
}

function scanMarkdownEntities(dir: string, kind: 'agent' | 'command'): Array<Record<string, unknown>> {
  if (!fs.existsSync(dir)) return [];
  const items: Array<Record<string, unknown>> = [];
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const name = entry.name.slice(0, -3);
      if (!name) continue;
      const meta = parseFrontmatter(fs.readFileSync(path.join(dir, entry.name), 'utf8'));
      if (kind === 'agent') {
        items.push({
          id: name,
          name,
          ...(typeof meta.mode === 'string' ? { mode: meta.mode } : {}),
          ...(typeof meta.description === 'string' ? { description: meta.description } : {}),
          ...(meta.hidden === true ? { hidden: true } : {}),
          ...(typeof meta.model === 'string' ? { model: meta.model } : {}),
        });
      } else {
        items.push({
          name,
          ...(typeof meta.description === 'string' ? { description: meta.description } : {}),
        });
      }
    }
  } catch {
    // ignore unreadable dirs
  }
  return items;
}

function normalizeCacheModel(
  providerID: string,
  modelId: string,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const limit = isRecord(raw.limit) ? raw.limit : {};
  const modalities = isRecord(raw.modalities) ? raw.modalities : {};
  const caps = isRecord(raw.capabilities) ? raw.capabilities : {};
  const inputModalities = Array.isArray(caps.input)
    ? caps.input
    : Array.isArray(modalities.input)
      ? modalities.input
      : ['text'];
  const outputModalities = Array.isArray(caps.output)
    ? caps.output
    : Array.isArray(modalities.output)
      ? modalities.output
      : ['text'];
  const variants = isRecord(raw.variants)
    ? raw.variants
    : raw.reasoning === true
      ? { low: {}, medium: {}, high: {} }
      : undefined;
  return {
    id: modelId,
    providerID,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : modelId,
    ...(typeof raw.family === 'string' ? { family: raw.family } : {}),
    limit: {
      context: typeof limit.context === 'number' && limit.context > 0 ? limit.context : 200_000,
      output: typeof limit.output === 'number' && limit.output > 0 ? limit.output : 16_384,
    },
    capabilities: {
      tools: typeof caps.tools === 'boolean' ? caps.tools : raw.tool_call !== false,
      reasoning: typeof caps.reasoning === 'boolean' ? caps.reasoning : Boolean(raw.reasoning),
      input: inputModalities,
      output: outputModalities,
    },
    ...(variants ? { variants } : {}),
  };
}

function formatProviderDisplayName(providerId: string): string {
  const decoded = (() => {
    try {
      return decodeURIComponent(providerId);
    } catch {
      return providerId;
    }
  })();
  return decoded
    .replace(/^magpie-remote-magpie\//, 'Magpie ')
    .replace(/^magpie-/, 'Magpie ')
    .replace(/[-_/]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
    .trim();
}

export interface LocalOpenCodePaths {
  readonly configDir?: string;
  readonly dataDir?: string;
  readonly cacheDir?: string;
}

function resolveOpenCodePaths(overrides?: LocalOpenCodePaths): Required<LocalOpenCodePaths> {
  const home = os.homedir();
  return {
    configDir: overrides?.configDir ?? process.env.OPENCODE_CONFIG_DIR?.trim() ?? path.join(home, '.config', 'opencode'),
    dataDir:
      overrides?.dataDir ??
      process.env.OPENCODE_DATA_DIR?.trim() ??
      path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode'),
    cacheDir:
      overrides?.cacheDir ??
      path.join(process.env.XDG_CACHE_HOME || path.join(home, '.cache'), 'opencode'),
  };
}

/**
 * Dynamic, read-only local OpenCode catalog backed by the user's existing OpenCode config,
 * credentials, models cache, and recent sessions. Refreshes automatically on a short TTL.
 */
export function createLocalOpenCodeCatalog(options: {
  readonly builtinDb?: SqliteDb;
  readonly paths?: LocalOpenCodePaths;
}): () => Promise<BuiltinCatalog> {
  const paths = resolveOpenCodePaths(options.paths);
  let cached: { until: number; value: BuiltinCatalog } | null = null;
  let modelsDevCache: { mtimeMs: number; data: Record<string, unknown> } | null = null;

  const readModelsDevCache = (): Record<string, unknown> => {
    const file = path.join(paths.cacheDir, 'models.json');
    try {
      const stat = fs.statSync(file);
      if (modelsDevCache && modelsDevCache.mtimeMs === stat.mtimeMs) return modelsDevCache.data;
      const data = readJsonFile(file);
      modelsDevCache = { mtimeMs: stat.mtimeMs, data };
      return data;
    } catch {
      return {};
    }
  };

  return async (): Promise<BuiltinCatalog> => {
    const now = Date.now();
    if (cached && cached.until > now) return cached.value;

    const userConfig = readFirstConfig(paths.configDir);
    const cacheProviders = readModelsDevCache();
    const authJson = readJsonFile(path.join(paths.dataDir, 'auth.json'));

    const connectedIds = new Set<string>(Object.keys(authJson));
    for (const [envKey, providerId] of ENV_PROVIDER_KEYS) {
      if (process.env[envKey]?.trim()) connectedIds.add(providerId);
    }

    // Active credentials in builtin_credentials table
    if (options.builtinDb) {
      try {
        const credRows = options.builtinDb
          .prepare('SELECT DISTINCT integration_id FROM builtin_credentials')
          .all<{ integration_id: string }>();
        for (const row of credRows) {
          if (row.integration_id) connectedIds.add(row.integration_id);
        }
      } catch {
        // ignore before table exists
      }
    }

    // Recent models & connected credentials observed in existing OpenCode 2 database (read-only)
    const observedModelsByProvider = new Map<string, Set<string>>();
    const opencodeDbPath = path.join(paths.dataDir, 'opencode.db');
    if (fs.existsSync(opencodeDbPath)) {
      let ocDb: SqliteDb | null = null;
      try {
        ocDb = await openSqliteDb(opencodeDbPath, { readonly: true, foreignKeys: false });
        try {
          const creds = ocDb
            .prepare('SELECT DISTINCT integration_id FROM credential')
            .all<{ integration_id: string }>();
          for (const row of creds) {
            if (row.integration_id) connectedIds.add(row.integration_id);
          }
        } catch {
          // credential table may not exist
        }
        try {
          const recentModels = ocDb
            .prepare(
              `SELECT DISTINCT model FROM session_v2
               WHERE model IS NOT NULL AND model != ''
               ORDER BY time_updated DESC
               LIMIT 120`,
            )
            .all<{ model: string }>();
          for (const row of recentModels) {
            try {
              const parsed = JSON.parse(row.model) as { providerID?: string; id?: string; modelID?: string };
              const pid = typeof parsed.providerID === 'string' ? parsed.providerID.trim() : '';
              const mid = typeof parsed.id === 'string' ? parsed.id.trim() : typeof parsed.modelID === 'string' ? parsed.modelID.trim() : '';
              if (!pid || !mid || pid === 'imported') continue;
              connectedIds.add(pid);
              const set = observedModelsByProvider.get(pid) ?? new Set<string>();
              set.add(mid);
              observedModelsByProvider.set(pid, set);
            } catch {
              // skip malformed json
            }
          }
        } catch {
          // session_v2 may not exist
        }
      } catch {
        // ignore unreadable opencode.db
      } finally {
        ocDb?.close();
      }
    }

    // Also include models referenced by sessions already inside builtin_sessions
    if (options.builtinDb) {
      try {
        const builtinRows = options.builtinDb
          .prepare('SELECT data FROM builtin_sessions ORDER BY updated DESC LIMIT 120')
          .all<{ data: string }>();
        for (const row of builtinRows) {
          try {
            const sess = JSON.parse(row.data) as { model?: { providerID?: string; id?: string } };
            const pid = sess.model?.providerID?.trim();
            const mid = sess.model?.id?.trim();
            if (!pid || !mid || pid === 'imported') continue;
            connectedIds.add(pid);
            const set = observedModelsByProvider.get(pid) ?? new Set<string>();
            set.add(mid);
            observedModelsByProvider.set(pid, set);
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    }

    // Config-declared providers (`providers` in OpenCode 2, `provider` in OpenCode 1)
    const configProviders: Record<string, Record<string, unknown>> = {};
    for (const key of ['provider', 'providers'] as const) {
      const section = userConfig[key];
      if (!isRecord(section)) continue;
      for (const [pid, value] of Object.entries(section)) {
        if (!isRecord(value)) continue;
        connectedIds.add(pid);
        configProviders[pid] = { ...(configProviders[pid] ?? {}), ...value };
      }
    }

    const providers: Array<Record<string, unknown>> = [];
    const models: Array<Record<string, unknown>> = [];

    for (const providerId of [...connectedIds].sort()) {
      const cfg = configProviders[providerId];
      const cachedProvider = isRecord(cacheProviders[providerId])
        ? (cacheProviders[providerId] as Record<string, unknown>)
        : undefined;

      const providerModels = new Map<string, Record<string, unknown>>();

      if (cachedProvider && isRecord(cachedProvider.models)) {
        for (const [mid, rawModel] of Object.entries(cachedProvider.models)) {
          if (isRecord(rawModel)) {
            providerModels.set(mid, normalizeCacheModel(providerId, mid, rawModel));
          }
        }
      }

      if (cfg && isRecord(cfg.models)) {
        for (const [mid, rawModel] of Object.entries(cfg.models)) {
          const base = providerModels.get(mid) ?? {};
          const override = isRecord(rawModel) ? rawModel : {};
          providerModels.set(mid, normalizeCacheModel(providerId, mid, { ...base, ...override }));
        }
      }

      const observed = observedModelsByProvider.get(providerId);
      if (observed) {
        for (const mid of observed) {
          if (!providerModels.has(mid)) {
            providerModels.set(mid, normalizeCacheModel(providerId, mid, { name: mid, reasoning: true }));
          }
        }
      }

      if (providerModels.size === 0) continue;

      const displayName =
        (typeof cfg?.name === 'string' && cfg.name.trim()) ||
        (typeof cachedProvider?.name === 'string' && cachedProvider.name.trim()) ||
        formatProviderDisplayName(providerId);

      providers.push({
        id: providerId,
        name: displayName,
        source: cfg ? 'config' : 'env',
        models: Object.fromEntries(providerModels),
      });
      for (const model of providerModels.values()) {
        models.push(model);
      }
    }

    // Agents: built-in defaults + markdown agents + config agents
    const agentById = new Map<string, Record<string, unknown>>();
    for (const agent of DEFAULT_AGENTS) {
      agentById.set(String(agent.id), { ...agent });
    }
    for (const mdAgent of scanMarkdownEntities(path.join(paths.configDir, 'agents'), 'agent')) {
      const id = String(mdAgent.id);
      const prev = agentById.get(id);
      agentById.set(id, { mode: 'primary', ...(prev ?? {}), ...mdAgent });
    }
    for (const key of ['agent', 'agents'] as const) {
      const section = userConfig[key];
      if (!isRecord(section)) continue;
      for (const [id, value] of Object.entries(section)) {
        if (!isRecord(value)) continue;
        agentById.set(id, {
          ...(agentById.get(id) ?? {}),
          id,
          name: typeof value.name === 'string' ? value.name : id,
          mode: typeof value.mode === 'string' ? value.mode : (agentById.get(id)?.mode ?? 'primary'),
          ...value,
        });
      }
    }

    // Commands
    const commands = scanMarkdownEntities(path.join(paths.configDir, 'commands'), 'command');

    // MCP servers
    const mcp: Array<Record<string, unknown>> = [];
    if (isRecord(userConfig.mcp)) {
      for (const [name, entry] of Object.entries(userConfig.mcp)) {
        if (!isRecord(entry)) continue;
        mcp.push({ name, ...entry, status: entry.enabled === false ? 'disabled' : 'configured' });
      }
    }

    const value: BuiltinCatalog = {
      providers,
      models,
      agents: [...agentById.values()],
      commands,
      mcp,
      config: userConfig,
    };
    cached = { until: now + CATALOG_TTL_MS, value };
    return value;
  };
}

export interface OpenCodeHistoryReader {
  readonly readSession: (sessionId: string) => Promise<BuiltinSessionInfo | null>;
  readonly readMessages: (sessionId: string) => Promise<BuiltinMessage[]>;
  readonly close: () => void;
}

/**
 * Lazy read-only history reader for an existing OpenCode 2 SQLite database (`opencode.db`).
 * Hydrates historical messages and parts on demand without bulk-copying multi-GB transcripts on boot.
 */
export function createOpenCodeHistoryReader(paths?: LocalOpenCodePaths): OpenCodeHistoryReader {
  const { dataDir } = resolveOpenCodePaths(paths);
  const dbPath = path.join(dataDir, 'opencode.db');
  let dbPromise: Promise<SqliteDb | null> | null = null;
  let openedDb: SqliteDb | null = null;
  let closed = false;

  const getDb = (): Promise<SqliteDb | null> => {
    if (closed || !fs.existsSync(dbPath)) return Promise.resolve(null);
    if (!dbPromise) {
      dbPromise = openSqliteDb(dbPath, { readonly: true, foreignKeys: false })
        .then((db) => {
          if (closed) {
            db.close();
            return null;
          }
          openedDb = db;
          return db;
        })
        .catch(() => null);
    }
    return dbPromise;
  };

  return {
    readSession: async (sessionId: string): Promise<BuiltinSessionInfo | null> => {
      const db = await getDb();
      if (!db) return null;
      try {
        const row = db
          .prepare(
            `SELECT id, project_id, parent_id, directory, title, metadata,
                    cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
                    agent, model, time_created, time_updated, time_archived, time_idle, idle_outcome
             FROM session_v2
             WHERE id = ?`,
          )
          .get<Parameters<typeof rawSessionV2ToBuiltinInfo>[0]>(sessionId);
        return row ? (rawSessionV2ToBuiltinInfo(row) as unknown as BuiltinSessionInfo) : null;
      } catch {
        return null;
      }
    },

    readMessages: async (sessionId: string): Promise<BuiltinMessage[]> => {
      const db = await getDb();
      if (!db) return [];
      try {
        const msgRows = db
          .prepare(
            `SELECT id, session_id, type, time_created, data
             FROM session_message
             WHERE session_id = ?
             ORDER BY time_created ASC, rowid ASC`,
          )
          .all<{ id: string; session_id: string; type: string; time_created: number; data: string }>(sessionId);
        if (msgRows.length === 0) return [];

        const partsByMsg = new Map<string, Array<Record<string, unknown>>>();
        try {
          const partRows = db
            .prepare(
              `SELECT message_id, ordinal, type, call_id, data
               FROM session_part
               WHERE session_id = ?
               ORDER BY message_id ASC, ordinal ASC`,
            )
            .all<{ message_id: string; ordinal: number; type: string; call_id: string | null; data: string }>(
              sessionId,
            );
          for (const part of partRows) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(part.data);
            } catch {
              continue;
            }
            if (!isRecord(parsed)) continue;
            const list = partsByMsg.get(part.message_id) ?? [];
            list.push(parsed);
            partsByMsg.set(part.message_id, list);
          }
        } catch {
          // session_part may not exist in older schemas
        }

        const messages: BuiltinMessage[] = [];
        for (const row of msgRows) {
          let payload: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(row.data);
            if (isRecord(parsed)) payload = parsed;
          } catch {
            // fallback to minimal row
          }
          const parts = partsByMsg.get(row.id);
          const merged: Record<string, unknown> = {
            ...payload,
            id: row.id,
            sessionID: row.session_id,
            type: row.type,
            time: isRecord(payload.time) ? payload.time : { created: row.time_created },
          };
          if (parts && parts.length > 0 && (!Array.isArray(merged.content) || merged.content.length === 0)) {
            merged.content = parts;
          }
          messages.push(merged as unknown as BuiltinMessage);
        }
        return messages;
      } catch {
        return [];
      }
    },

    close: () => {
      closed = true;
      openedDb?.close();
      openedDb = null;
    },
  };
}
