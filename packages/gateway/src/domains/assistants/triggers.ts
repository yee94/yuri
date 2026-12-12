import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SqliteDb } from '../../core/sqlite.ts';
import type { YuriPluginHostService } from '../../plugins/plugin-host.ts';
import {
  ScriptRunnerError,
  type JsonObject,
  type ScriptRunEvent,
  type ScriptRunner,
} from '../scripts/contract.ts';
import {
  missingScriptDependencies,
  scanScriptDependencies,
  type ScriptDependency,
} from '../scripts/task-dependencies.ts';
import {
  httpError,
  invalid,
  isPlainObject,
  notFound,
  optionalText,
  requireText,
} from './support.ts';

export type AssistantTriggerKind = 'session.settled' | (string & {});
export type AssistantTriggerOverlap = 'queue' | 'skip';
export type SessionSettledStatusFilter = 'complete' | 'error' | 'cancelled' | 'any';

export interface SessionSettledTriggerConfig {
  readonly projectId?: string;
  readonly directory?: string;
  readonly sessionId?: string;
  readonly status: SessionSettledStatusFilter;
  readonly includeSystemSessions?: boolean;
}

export type AssistantTriggerConfig = SessionSettledTriggerConfig | JsonObject;

export interface AssistantTriggerRecord {
  readonly id: string;
  readonly assistantId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly kind: AssistantTriggerKind;
  readonly config: AssistantTriggerConfig;
  readonly source: string;
  readonly once: boolean;
  readonly overlap: AssistantTriggerOverlap;
  readonly state: {
    readonly lastRunAt: number | null;
    readonly lastStatus: string | null;
    readonly lastError: string | null;
    readonly lastRunId: string | null;
  };
  readonly missingDependencies?: ReadonlyArray<ScriptDependency>;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface IncomingTriggerEvent {
  readonly kind: AssistantTriggerKind;
  readonly source: string;
  readonly name: string;
  readonly id?: string;
  readonly at?: number;
  readonly data: JsonObject;
  readonly causalDepth?: number;
  readonly originTriggerId?: string;
  readonly isSystemSession?: boolean;
}

/**
 * Extension seam for future event sources (assistant-to-assistant, GUI plugin GitHub/MCP events).
 * Each source validates its trigger config and filters events on the host before starting QuickJS.
 */
export interface AssistantTriggerSourceAdapter {
  readonly kind: string;
  readonly normalizeConfig: (raw: unknown, existing?: AssistantTriggerConfig) => AssistantTriggerConfig;
  readonly matches: (
    trigger: AssistantTriggerRecord,
    event: IncomingTriggerEvent,
    helpers: { readonly resolveProjectDirectory: (projectId: string) => string | null },
  ) => boolean;
  readonly sampleEvent: (trigger: AssistantTriggerRecord, now: number) => ScriptRunEvent;
}

const SOURCE_MAX = 256 * 1024;
const NAME_MAX = 120;
const EVENT_DATA_MAX_BYTES = 64 * 1024;
const MAX_QUEUE_PER_TRIGGER = 100;
const MAX_CAUSAL_DEPTH = 3;
const MAX_STORED_EVENTS_PER_TRIGGER = 200;
const SESSION_STATUSES = new Set<SessionSettledStatusFilter>(['complete', 'error', 'cancelled', 'any']);
const OVERLAP_MODES = new Set<AssistantTriggerOverlap>(['queue', 'skip']);

interface TriggerRow {
  trigger_id: string;
  assistant_id: string;
  name: string;
  enabled: number;
  kind: string;
  config: string;
  source: string;
  once: number;
  overlap: string;
  script_state: string | null;
  script_dependencies: string | null;
  last_run_at: number | null;
  last_status: string | null;
  last_error: string | null;
  last_run_id: string | null;
  created_at: number;
  updated_at: number;
}

interface TriggerEventRow {
  id: number;
  trigger_id: string;
  assistant_id: string;
  event_id: string;
  source: string;
  name: string;
  payload: string;
  received_at: number;
  status: string;
  run_id: string | null;
}

function canonicalDir(dir: string): string {
  const trimmed = dir.trim();
  if (!trimmed) return '';
  try {
    return fs.realpathSync(trimmed);
  } catch {
    return path.resolve(trimmed);
  }
}

function parseJsonObject(raw: string | null | undefined): JsonObject {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as JsonObject) : {};
  } catch {
    return {};
  }
}

function parseDependencies(raw: string | null | undefined, source: string): ScriptDependency[] {
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed as ScriptDependency[];
    } catch {
      // fall through to rescan
    }
  }
  return scanScriptDependencies(source);
}

function boundEvent(event: IncomingTriggerEvent, now: number): ScriptRunEvent {
  const at = typeof event.at === 'number' && Number.isFinite(event.at) ? event.at : now;
  const serialized = JSON.stringify(event.data ?? {});
  const id =
    typeof event.id === 'string' && event.id.trim()
      ? event.id.trim().slice(0, 256)
      : `evt_${createHash('sha256').update(`${event.source}:${event.name}:${at}:${serialized}`).digest('hex').slice(0, 24)}`;
  if (Buffer.byteLength(serialized, 'utf8') <= EVENT_DATA_MAX_BYTES) {
    return {
      source: event.source,
      name: event.name,
      id,
      at,
      data: JSON.parse(serialized) as JsonObject,
    };
  }
  const preview = serialized.slice(0, 4096);
  return {
    source: event.source,
    name: event.name,
    id,
    at,
    data: { preview, originalBytes: Buffer.byteLength(serialized, 'utf8') },
    truncated: true,
  };
}

export const sessionSettledSourceAdapter: AssistantTriggerSourceAdapter = {
  kind: 'session.settled',
  normalizeConfig(raw, existing) {
    if (raw !== undefined && !isPlainObject(raw)) {
      throw invalid('config must be an object', 'config');
    }
    const base = isPlainObject(existing) ? existing : {};
    const merged: Record<string, unknown> = { ...base, ...(isPlainObject(raw) ? raw : {}) };
    const projectId =
      merged.projectId === null || merged.projectId === ''
        ? undefined
        : optionalText(merged.projectId, 'config.projectId', 256);
    const directory =
      merged.directory === null || merged.directory === ''
        ? undefined
        : optionalText(merged.directory, 'config.directory', 4096);
    const sessionId =
      merged.sessionId === null || merged.sessionId === ''
        ? undefined
        : optionalText(merged.sessionId, 'config.sessionId', 256);
    const rawStatus = merged.status === undefined ? 'complete' : optionalText(merged.status, 'config.status', 32);
    if (!rawStatus || !SESSION_STATUSES.has(rawStatus as SessionSettledStatusFilter)) {
      throw invalid('config.status must be complete, error, cancelled, or any', 'config.status');
    }
    if (merged.includeSystemSessions !== undefined && typeof merged.includeSystemSessions !== 'boolean') {
      throw invalid('config.includeSystemSessions must be a boolean', 'config.includeSystemSessions');
    }
    return {
      ...(projectId ? { projectId } : {}),
      ...(directory ? { directory: canonicalDir(directory) } : {}),
      ...(sessionId ? { sessionId } : {}),
      status: rawStatus as SessionSettledStatusFilter,
      ...(merged.includeSystemSessions === true ? { includeSystemSessions: true } : {}),
    };
  },
  matches(trigger, event, helpers) {
    const cfg = trigger.config as SessionSettledTriggerConfig;
    const data = event.data;
    if (event.isSystemSession && cfg.includeSystemSessions !== true) return false;
    const status = typeof data.status === 'string' ? data.status : '';
    if (cfg.status !== 'any' && cfg.status !== status) return false;
    const sessionID = typeof data.sessionID === 'string' ? data.sessionID : '';
    if (cfg.sessionId && cfg.sessionId !== sessionID) return false;
    const eventDir = typeof data.directory === 'string' ? canonicalDir(data.directory) : '';
    if (cfg.directory) {
      if (!eventDir || canonicalDir(cfg.directory) !== eventDir) return false;
    }
    if (cfg.projectId) {
      const eventProjectId = typeof data.projectId === 'string' ? data.projectId : '';
      if (eventProjectId && eventProjectId === cfg.projectId) return true;
      const projectDir = helpers.resolveProjectDirectory(cfg.projectId);
      if (!projectDir || !eventDir || canonicalDir(projectDir) !== eventDir) return false;
    }
    return true;
  },
  sampleEvent(trigger, now) {
    const cfg = trigger.config as SessionSettledTriggerConfig;
    return {
      source: 'session',
      name: 'session.settled',
      id: `sample_${trigger.id}_${now}`,
      at: now,
      data: {
        sessionID: cfg.sessionId ?? 'ses_sample',
        status: cfg.status === 'any' ? 'complete' : cfg.status,
        ...(cfg.projectId ? { projectId: cfg.projectId } : {}),
        ...(cfg.directory ? { directory: cfg.directory } : {}),
        title: 'Sample session',
        lastText: 'Sample completed session output.',
        sample: true,
      },
    };
  },
};

export interface AssistantTriggerManagerOptions {
  readonly db: SqliteDb;
  readonly clock?: () => number;
  readonly newId?: (prefix: string) => string;
  readonly assertAssistantActive: (assistantID: string) => void;
  readonly hasAssistant: (assistantID: string) => boolean;
  readonly getScriptRunner: () => ScriptRunner | null;
  readonly triggerRuns?: {
    readonly list: (query: {
      readonly triggerId: string;
      readonly assistantId?: string;
      readonly limit?: number;
      readonly before?: string | null;
      readonly detail?: boolean;
    }) => { readonly runs: ReadonlyArray<Record<string, unknown>>; readonly nextCursor: string | null; readonly complete: boolean };
    readonly get: (runId: string) => Record<string, unknown> | null;
    readonly recordSkip: (input: {
      readonly runId: string;
      readonly triggerId: string;
      readonly assistantId: string;
      readonly name: string;
      readonly source: string;
      readonly skipReason: string;
      readonly event?: unknown;
      readonly at: number;
    }) => Promise<void>;
  };
  readonly listProjects?: () => Promise<Array<Record<string, unknown>>> | Array<Record<string, unknown>>;
  readonly pluginTools?: Pick<YuriPluginHostService, 'getTool'>;
  readonly onChanged?: (assistantID: string, triggerId: string) => void;
}

export function createAssistantTriggerManager(options: AssistantTriggerManagerOptions) {
  const { db, assertAssistantActive, hasAssistant } = options;
  const clock = options.clock ?? Date.now;
  const newId = options.newId ?? ((prefix: string) => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`);

  const adapters = new Map<string, AssistantTriggerSourceAdapter>([
    [sessionSettledSourceAdapter.kind, sessionSettledSourceAdapter],
  ]);
  const draining = new Set<string>();
  const projectDirCache = new Map<string, string>();
  let closed = false;

  const missingDeps = (source: string, rawDeps?: string | null): ScriptDependency[] => {
    const deps = parseDependencies(rawDeps, source);
    if (!deps.length) return [];
    const pluginTools = options.pluginTools;
    return missingScriptDependencies(deps, (dep) => {
      if (dep.kind === 'plugin') {
        if (!pluginTools) return undefined;
        return Boolean(pluginTools.getTool(dep.pluginId, dep.tool));
      }
      return undefined;
    });
  };

  const toRecord = (row: TriggerRow): AssistantTriggerRecord => {
    const missing = missingDeps(row.source, row.script_dependencies);
    return {
      id: row.trigger_id,
      assistantId: row.assistant_id,
      name: row.name,
      enabled: row.enabled === 1,
      kind: row.kind,
      config: parseJsonObject(row.config),
      source: row.source,
      once: row.once === 1,
      overlap: row.overlap === 'skip' ? 'skip' : 'queue',
      state: {
        lastRunAt: row.last_run_at,
        lastStatus: row.last_status,
        lastError: row.last_error,
        lastRunId: row.last_run_id,
      },
      ...(missing.length > 0 ? { missingDependencies: missing } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  };

  const findRow = (assistantID: string, triggerId: string): TriggerRow | undefined =>
    db
      .prepare('SELECT * FROM assistant_trigger WHERE assistant_id=? AND trigger_id=?')
      .get<TriggerRow>(assistantID, triggerId);

  const requireAdapter = (kind: string): AssistantTriggerSourceAdapter => {
    const adapter = adapters.get(kind);
    if (!adapter) {
      throw invalid(`Unsupported trigger kind "${kind}". Supported kinds: ${[...adapters.keys()].join(', ')}`, 'kind');
    }
    return adapter;
  };

  const validateSource = (value: unknown): string => {
    if (typeof value !== 'string' || !value.trim()) {
      throw invalid('source is required', 'source');
    }
    if (value.length > SOURCE_MAX) {
      throw invalid(`source exceeds ${SOURCE_MAX} characters`, 'source');
    }
    return value;
  };

  const refreshProjectCache = async () => {
    if (!options.listProjects) return;
    try {
      const projects = await options.listProjects();
      projectDirCache.clear();
      for (const project of projects) {
        if (project.target) continue;
        const id = typeof project.id === 'string' ? project.id.trim() : '';
        const projectPath = typeof project.path === 'string' ? project.path.trim() : '';
        if (id && projectPath) projectDirCache.set(id, canonicalDir(projectPath));
      }
    } catch {
      // Keep previous cache on transient project catalog read error.
    }
  };

  const recordSkip = async (
    row: TriggerRow,
    skipReason: string,
    event: ScriptRunEvent | null,
    at: number,
  ) => {
    const runId = newId('run');
    if (options.triggerRuns) {
      await options.triggerRuns.recordSkip({
        runId,
        triggerId: row.trigger_id,
        assistantId: row.assistant_id,
        name: row.name,
        source: row.source,
        skipReason,
        event,
        at,
      });
    }
    db.prepare(
      `UPDATE assistant_trigger
       SET last_run_at=COALESCE(last_run_at, ?), last_status='skipped', last_error=NULL, last_run_id=?, updated_at=?
       WHERE trigger_id=?`,
    ).run(at, runId, at, row.trigger_id);
    options.onChanged?.(row.assistant_id, row.trigger_id);
  };

  const pruneEvents = (triggerId: string) => {
    db.prepare(
      `DELETE FROM assistant_trigger_event
       WHERE trigger_id=? AND status IN ('delivered','dropped')
         AND id NOT IN (
           SELECT id FROM assistant_trigger_event
           WHERE trigger_id=? AND status IN ('delivered','dropped')
           ORDER BY id DESC LIMIT ?
         )`,
    ).run(triggerId, triggerId, MAX_STORED_EVENTS_PER_TRIGGER);
  };

  const drainTrigger = async (triggerId: string): Promise<void> => {
    if (closed || draining.has(triggerId)) return;
    draining.add(triggerId);
    try {
      while (!closed) {
        const next = db
          .prepare(
            `SELECT * FROM assistant_trigger_event
             WHERE trigger_id=? AND status='pending'
             ORDER BY id ASC LIMIT 1`,
          )
          .get<TriggerEventRow>(triggerId);
        if (!next) break;

        const row = db
          .prepare('SELECT * FROM assistant_trigger WHERE trigger_id=?')
          .get<TriggerRow>(triggerId);
        if (!row || !hasAssistant(row.assistant_id)) {
          db.prepare("UPDATE assistant_trigger_event SET status='dropped' WHERE id=?").run(next.id);
          continue;
        }

        const runner = options.getScriptRunner();
        if (!runner) {
          // Leave pending until script runner is ready.
          break;
        }

        const parsedPayload = parseJsonObject(next.payload) as {
          event?: ScriptRunEvent;
          causalDepth?: number;
        };
        const event: ScriptRunEvent = parsedPayload.event ?? {
          source: next.source,
          name: next.name,
          id: next.event_id,
          at: next.received_at,
          data: {},
        };
        const causalDepth = typeof parsedPayload.causalDepth === 'number' ? parsedPayload.causalDepth : 0;

        const claimed = db
          .prepare("UPDATE assistant_trigger_event SET status='running' WHERE id=? AND status='pending'")
          .run(next.id).changes;
        if (!claimed) continue;

        const memory = {
          state: parseJsonObject(row.script_state),
          lastRun:
            row.last_run_at !== null && row.last_status
              ? { at: row.last_run_at, status: row.last_status }
              : null,
        };

        let handle;
        try {
          handle = await runner.start({
            source: row.source,
            name: row.name,
            trigger: 'event',
            caller: { kind: 'assistant', assistantID: row.assistant_id },
            task: null,
            assistantTrigger: {
              triggerId: row.trigger_id,
              assistantId: row.assistant_id,
              name: row.name,
              causalDepth,
            },
            event,
            assistantId: row.assistant_id,
            memory,
          });
        } catch (error) {
          if (error instanceof ScriptRunnerError && error.code === 'overlap') {
            db.prepare("UPDATE assistant_trigger_event SET status='pending' WHERE id=?").run(next.id);
            break;
          }
          const now = clock();
          const msg = error instanceof Error ? error.message : String(error);
          db.prepare("UPDATE assistant_trigger_event SET status='dropped' WHERE id=?").run(next.id);
          db.prepare(
            "UPDATE assistant_trigger SET last_run_at=?, last_status='error', last_error=?, updated_at=? WHERE trigger_id=?",
          ).run(now, msg.slice(0, 2000), now, row.trigger_id);
          options.onChanged?.(row.assistant_id, row.trigger_id);
          continue;
        }

        const startedAt = clock();
        db.transaction(() => {
          db.prepare('UPDATE assistant_trigger_event SET run_id=? WHERE id=?').run(handle.runId, next.id);
          db.prepare(
            `UPDATE assistant_trigger
             SET last_run_at=?, last_status='running', last_error=NULL, last_run_id=?,
                 enabled=CASE WHEN once=1 THEN 0 ELSE enabled END,
                 updated_at=?
             WHERE trigger_id=?`,
          ).run(startedAt, handle.runId, startedAt, row.trigger_id);
        });
        options.onChanged?.(row.assistant_id, row.trigger_id);

        const outcome = await handle.done;
        const finishedAt = outcome.finishedAt ?? clock();
        const errText = outcome.error
          ? `${outcome.error.message}${outcome.error.line ? ` (line ${outcome.error.line})` : ''}`.slice(0, 2000)
          : null;
        db.transaction(() => {
          db.prepare("UPDATE assistant_trigger_event SET status='delivered' WHERE id=?").run(next.id);
          db.prepare(
            `UPDATE assistant_trigger
             SET last_status=?, last_error=?, last_run_id=?,
                 script_state=COALESCE(?, script_state),
                 updated_at=?
             WHERE trigger_id=?`,
          ).run(
            outcome.status,
            errText,
            outcome.runId,
            outcome.state !== undefined ? JSON.stringify(outcome.state) : null,
            finishedAt,
            row.trigger_id,
          );
          pruneEvents(row.trigger_id);
        });
        options.onChanged?.(row.assistant_id, row.trigger_id);

        if (row.once === 1) {
          // One-shot trigger already fired; drop any remaining queued events cleanly.
          db.prepare("UPDATE assistant_trigger_event SET status='dropped' WHERE trigger_id=? AND status='pending'").run(
            row.trigger_id,
          );
          break;
        }
      }
    } finally {
      draining.delete(triggerId);
    }
  };

  return {
    registerSource(adapter: AssistantTriggerSourceAdapter): void {
      adapters.set(adapter.kind, adapter);
    },

    listKinds(): ReadonlyArray<string> {
      return [...adapters.keys()];
    },

    hasEnabled(kind?: AssistantTriggerKind): boolean {
      const row = kind
        ? db.prepare('SELECT 1 FROM assistant_trigger WHERE kind=? AND enabled=1 LIMIT 1').get(kind)
        : db.prepare('SELECT 1 FROM assistant_trigger WHERE enabled=1 LIMIT 1').get();
      return Boolean(row);
    },

    list(assistantID: string): AssistantTriggerRecord[] {
      assertAssistantActive(assistantID);
      return db
        .prepare('SELECT * FROM assistant_trigger WHERE assistant_id=? ORDER BY enabled DESC, created_at DESC, trigger_id ASC')
        .all<TriggerRow>(assistantID)
        .map(toRecord);
    },

    get(assistantID: string, triggerId: string): AssistantTriggerRecord {
      assertAssistantActive(assistantID);
      const row = findRow(assistantID, triggerId);
      if (!row) throw notFound('trigger');
      return toRecord(row);
    },

    create(
      assistantID: string,
      input: Record<string, unknown>,
    ): AssistantTriggerRecord {
      assertAssistantActive(assistantID);
      const name = requireText(input.name, 'name', NAME_MAX);
      const kind = requireText(input.kind ?? 'session.settled', 'kind', 128);
      const adapter = requireAdapter(kind);
      const config = adapter.normalizeConfig(input.config);
      const source = validateSource(input.source);
      const enabled = input.enabled === undefined ? true : Boolean(input.enabled);
      if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
        throw invalid('enabled must be a boolean', 'enabled');
      }
      const once = input.once === undefined ? false : Boolean(input.once);
      if (input.once !== undefined && typeof input.once !== 'boolean') {
        throw invalid('once must be a boolean', 'once');
      }
      const overlap =
        input.overlap === undefined ? 'queue' : optionalText(input.overlap, 'overlap', 16) ?? 'queue';
      if (!OVERLAP_MODES.has(overlap as AssistantTriggerOverlap)) {
        throw invalid('overlap must be queue or skip', 'overlap');
      }
      const deps = scanScriptDependencies(source);
      const now = clock();
      const triggerId = newId('trig');
      db.prepare(
        `INSERT INTO assistant_trigger
           (trigger_id, assistant_id, name, enabled, kind, config, source, once, overlap, script_state, script_dependencies, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,NULL,?,?,?)`,
      ).run(
        triggerId,
        assistantID,
        name,
        enabled ? 1 : 0,
        kind,
        JSON.stringify(config),
        source,
        once ? 1 : 0,
        overlap,
        JSON.stringify(deps),
        now,
        now,
      );
      options.onChanged?.(assistantID, triggerId);
      return toRecord(findRow(assistantID, triggerId)!);
    },

    update(
      assistantID: string,
      triggerId: string,
      patch: Record<string, unknown>,
    ): AssistantTriggerRecord {
      assertAssistantActive(assistantID);
      const existing = findRow(assistantID, triggerId);
      if (!existing) throw notFound('trigger');
      const kind = patch.kind === undefined ? existing.kind : requireText(patch.kind, 'kind', 128);
      const adapter = requireAdapter(kind);
      const name = patch.name === undefined ? existing.name : requireText(patch.name, 'name', NAME_MAX);
      const prevConfig = kind === existing.kind ? parseJsonObject(existing.config) : undefined;
      const config = patch.config === undefined && kind === existing.kind
        ? parseJsonObject(existing.config)
        : adapter.normalizeConfig(patch.config, prevConfig);
      const source = patch.source === undefined ? existing.source : validateSource(patch.source);
      if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
        throw invalid('enabled must be a boolean', 'enabled');
      }
      const enabled = patch.enabled === undefined ? existing.enabled === 1 : patch.enabled;
      if (patch.once !== undefined && typeof patch.once !== 'boolean') {
        throw invalid('once must be a boolean', 'once');
      }
      const once = patch.once === undefined ? existing.once === 1 : patch.once;
      const overlap =
        patch.overlap === undefined ? existing.overlap : optionalText(patch.overlap, 'overlap', 16) ?? existing.overlap;
      if (!OVERLAP_MODES.has(overlap as AssistantTriggerOverlap)) {
        throw invalid('overlap must be queue or skip', 'overlap');
      }
      const deps = scanScriptDependencies(source);
      const now = clock();
      db.prepare(
        `UPDATE assistant_trigger
         SET name=?, enabled=?, kind=?, config=?, source=?, once=?, overlap=?, script_dependencies=?, updated_at=?
         WHERE assistant_id=? AND trigger_id=?`,
      ).run(
        name,
        enabled ? 1 : 0,
        kind,
        JSON.stringify(config),
        source,
        once ? 1 : 0,
        overlap,
        JSON.stringify(deps),
        now,
        assistantID,
        triggerId,
      );
      options.onChanged?.(assistantID, triggerId);
      return toRecord(findRow(assistantID, triggerId)!);
    },

    remove(assistantID: string, triggerId: string): { deleted: true; triggerId: string } {
      assertAssistantActive(assistantID);
      const existing = findRow(assistantID, triggerId);
      if (!existing) throw notFound('trigger');
      db.transaction(() => {
        db.prepare('DELETE FROM assistant_trigger_event WHERE trigger_id=?').run(triggerId);
        db.prepare('DELETE FROM assistant_trigger WHERE assistant_id=? AND trigger_id=?').run(assistantID, triggerId);
      });
      options.onChanged?.(assistantID, triggerId);
      return { deleted: true, triggerId };
    },

    removeAssistant(assistantID: string): void {
      db.transaction(() => {
        db.prepare('DELETE FROM assistant_trigger_event WHERE assistant_id=?').run(assistantID);
        db.prepare('DELETE FROM assistant_trigger WHERE assistant_id=?').run(assistantID);
      });
    },

    listRuns(
      assistantID: string,
      triggerId: string,
      query?: { readonly limit?: number; readonly before?: string | null; readonly detail?: boolean },
    ) {
      assertAssistantActive(assistantID);
      const existing = findRow(assistantID, triggerId);
      if (!existing) throw notFound('trigger');
      if (!options.triggerRuns) {
        return { runs: [], nextCursor: null, complete: true };
      }
      return options.triggerRuns.list({
        triggerId,
        assistantId: assistantID,
        limit: query?.limit ?? 20,
        before: query?.before ?? null,
        detail: query?.detail === true,
      });
    },

    async testRun(
      assistantID: string,
      triggerId: string,
      input?: { readonly event?: Record<string, unknown>; readonly wait?: boolean },
    ) {
      assertAssistantActive(assistantID);
      const row = findRow(assistantID, triggerId);
      if (!row) throw notFound('trigger');
      const runner = options.getScriptRunner();
      if (!runner) throw httpError(503, 'script_runtime_unavailable', 'Script runtime is unavailable');
      const record = toRecord(row);
      const adapter = adapters.get(row.kind);
      const now = clock();
      const event: ScriptRunEvent = input?.event
        ? boundEvent(
            {
              kind: row.kind,
              source: typeof input.event.source === 'string' && input.event.source.trim() ? input.event.source.trim() : 'session',
              name: typeof input.event.name === 'string' && input.event.name.trim() ? input.event.name.trim() : row.kind,
              id: typeof input.event.id === 'string' ? input.event.id : undefined,
              at: typeof input.event.at === 'number' ? input.event.at : now,
              data: isPlainObject(input.event.data) ? (input.event.data as JsonObject) : {},
            },
            now,
          )
        : adapter
          ? adapter.sampleEvent(record, now)
          : { source: 'manual', name: row.kind, id: `sample_${triggerId}_${now}`, at: now, data: { sample: true } };

      const memory = {
        state: parseJsonObject(row.script_state),
        lastRun:
          row.last_run_at !== null && row.last_status
            ? { at: row.last_run_at, status: row.last_status }
            : null,
      };

      let handle;
      try {
        handle = await runner.start({
          source: row.source,
          name: row.name,
          trigger: 'manual',
          caller: { kind: 'user' },
          task: null,
          assistantTrigger: {
            triggerId: row.trigger_id,
            assistantId: row.assistant_id,
            name: row.name,
            causalDepth: 0,
          },
          event,
          assistantId: row.assistant_id,
          memory,
        });
      } catch (error) {
        if (error instanceof ScriptRunnerError && error.code === 'overlap') {
          throw httpError(409, 'already_running', error.message);
        }
        throw error;
      }

      const persistTestOutcome = handle.done.then((outcome) => {
        const finishedAt = outcome.finishedAt ?? clock();
        const errText = outcome.error
          ? `${outcome.error.message}${outcome.error.line ? ` (line ${outcome.error.line})` : ''}`.slice(0, 2000)
          : null;
        db.prepare(
          `UPDATE assistant_trigger
           SET last_run_at=?, last_status=?, last_error=?, last_run_id=?,
               script_state=COALESCE(?, script_state),
               updated_at=?
           WHERE trigger_id=?`,
        ).run(
          outcome.startedAt,
          outcome.status,
          errText,
          outcome.runId,
          outcome.state !== undefined ? JSON.stringify(outcome.state) : null,
          finishedAt,
          row.trigger_id,
        );
        options.onChanged?.(row.assistant_id, row.trigger_id);
        return outcome;
      });
      void persistTestOutcome.catch(() => undefined);

      if (input?.wait) await persistTestOutcome;
      const run = options.triggerRuns?.get(handle.runId) ?? null;
      return { runId: handle.runId, run };
    },

    /** Dispatches an incoming event against all enabled triggers of `event.kind`. Returns matched trigger IDs. */
    async dispatch(incoming: IncomingTriggerEvent): Promise<{ matched: string[]; skipped: string[] }> {
      if (closed) return { matched: [], skipped: [] };
      const adapter = adapters.get(incoming.kind);
      if (!adapter) return { matched: [], skipped: [] };
      const candidates = db
        .prepare('SELECT * FROM assistant_trigger WHERE kind=? AND enabled=1 ORDER BY created_at ASC, trigger_id ASC')
        .all<TriggerRow>(incoming.kind);
      if (!candidates.length) return { matched: [], skipped: [] };

      if (incoming.kind === 'session.settled' && candidates.some((row) => parseJsonObject(row.config).projectId)) {
        await refreshProjectCache();
      }

      const now = clock();
      const event = boundEvent(incoming, now);
      const causalDepth = incoming.causalDepth ?? 0;
      const matched: string[] = [];
      const skipped: string[] = [];
      const toDrain: string[] = [];

      for (const row of candidates) {
        if (!hasAssistant(row.assistant_id)) continue;
        // A trigger never re-triggers on a session it spawned itself.
        if (incoming.originTriggerId && incoming.originTriggerId === row.trigger_id) continue;

        const record = toRecord(row);
        const isMatch = adapter.matches(record, incoming, {
          resolveProjectDirectory: (projectId) => projectDirCache.get(projectId) ?? null,
        });
        if (!isMatch) continue;

        if (causalDepth >= MAX_CAUSAL_DEPTH) {
          skipped.push(row.trigger_id);
          await recordSkip(row, 'loop_guard', event, now);
          continue;
        }

        // Overlap policy when the trigger already has an active run.
        const isRunning =
          draining.has(row.trigger_id) ||
          Boolean(
            db
              .prepare("SELECT 1 FROM assistant_trigger_event WHERE trigger_id=? AND status='running' LIMIT 1")
              .get(row.trigger_id),
          );
        if (isRunning && row.overlap === 'skip') {
          const inserted = db
            .prepare(
              `INSERT OR IGNORE INTO assistant_trigger_event
                 (trigger_id, assistant_id, event_id, source, name, payload, received_at, status)
               VALUES (?,?,?,?,?,?,?,'dropped')`,
            )
            .run(
              row.trigger_id,
              row.assistant_id,
              event.id,
              event.source,
              event.name,
              JSON.stringify({ event, causalDepth }),
              now,
            ).changes;
          if (inserted) {
            skipped.push(row.trigger_id);
            await recordSkip(row, 'overlap', event, now);
          }
          continue;
        }

        let overflowDropped: ScriptRunEvent | null = null;
        const inserted = db.transaction(() => {
          const changes = db
            .prepare(
              `INSERT OR IGNORE INTO assistant_trigger_event
                 (trigger_id, assistant_id, event_id, source, name, payload, received_at, status)
               VALUES (?,?,?,?,?,?,?,'pending')`,
            )
            .run(
              row.trigger_id,
              row.assistant_id,
              event.id,
              event.source,
              event.name,
              JSON.stringify({ event, causalDepth }),
              now,
            ).changes;
          if (!changes) return false;
          const pendingCount = db
            .prepare("SELECT COUNT(*) AS count FROM assistant_trigger_event WHERE trigger_id=? AND status='pending'")
            .get<{ count: number }>(row.trigger_id)?.count ?? 0;
          if (pendingCount > MAX_QUEUE_PER_TRIGGER) {
            const oldest = db
              .prepare(
                "SELECT * FROM assistant_trigger_event WHERE trigger_id=? AND status='pending' ORDER BY id ASC LIMIT 1",
              )
              .get<TriggerEventRow>(row.trigger_id);
            if (oldest) {
              db.prepare("UPDATE assistant_trigger_event SET status='dropped' WHERE id=?").run(oldest.id);
              const payload = parseJsonObject(oldest.payload) as { event?: ScriptRunEvent };
              overflowDropped = payload.event ?? null;
            }
          }
          return true;
        });

        if (!inserted) continue;
        if (overflowDropped) {
          await recordSkip(row, 'queue_full', overflowDropped, now);
        }
        matched.push(row.trigger_id);
        toDrain.push(row.trigger_id);
      }

      for (const triggerId of toDrain) {
        void drainTrigger(triggerId);
      }
      return { matched, skipped };
    },

    /** Recovers interrupted running events after restart (never replays them) and drains remaining pending events. */
    recoverAndDrain(): void {
      if (closed) return;
      db.prepare("UPDATE assistant_trigger_event SET status='dropped' WHERE status='running'").run();
      const pending = db
        .prepare("SELECT DISTINCT trigger_id FROM assistant_trigger_event WHERE status='pending'")
        .all<{ trigger_id: string }>();
      for (const { trigger_id } of pending) {
        void drainTrigger(trigger_id);
      }
    },

    /** Wait for all currently draining triggers to settle (used in tests and graceful shutdown). */
    async waitUntilIdle(): Promise<void> {
      while (draining.size > 0) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },

    close(): void {
      closed = true;
    },
  };
}

export type AssistantTriggerManager = ReturnType<typeof createAssistantTriggerManager>;
