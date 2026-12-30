import { shake } from 'radashi';
import { errorMessage } from '../../core/values.ts';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Context, Effect, Layer, Stream } from 'effect';
import { GatewayConfig } from '../../core/config.ts';
import { CanonicalEventBus } from '../../core/event-bus.ts';
import { SqliteManager, type SqliteDb } from '../../core/sqlite.ts';
import type { GatewayRouter } from '../../core/router.ts';
import { projectSessionMessage, projectSessionMessages, type MessageRecord } from './message-projection.ts';
import { forkSourceID, SessionProjector, type SessionIndexApi } from './session-index.ts';
import {
  SessionUpstream, bodyRoute, canonical, createSerialQueue, errorStatus, isNotFound, isPlainObject, json,
  openCodeClient, readJsonFile, route, writeJsonFile, writeJsonText, type Json, type SessionUpstreamService,
} from './shared.ts';

export type Publish = (type: string, properties: Json) => void;

/** RFC 7386 JSON merge patch. */
export const mergeMetadataPatch = (current: unknown, patch: unknown): Json => {
  const base: Json = isPlainObject(current) ? { ...current } : {};
  if (!isPlainObject(patch)) return base;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete base[key];
    else base[key] = isPlainObject(value) ? mergeMetadataPatch(base[key], value) : value;
  }
  return base;
};

/** Host archive stamp: positive = archived, 0 = explicit unarchive, absent = follow upstream. */
export const projectSessionWithMetadata = (session: Json, stored: Json | undefined): Json => {
  const metadata = stored ? mergeMetadataPatch(session.metadata, stored) : (session.metadata as Json | undefined);
  const hostArchivedAt = metadata?.yuri?.archive?.archivedAt;
  const time: Json = { ...(session.time as Json | undefined) };
  if (typeof hostArchivedAt === 'number') {
    if (hostArchivedAt > 0) time.archived = Math.trunc(hostArchivedAt);
    else delete time.archived;
  }
  const indexedActivity = (session.metadata as Json | undefined)?.yuri?.titleRefresh?.activityUpdatedAt;
  if (typeof indexedActivity === 'number' && metadata?.yuri?.titleRefresh
    && !(metadata.yuri.titleRefresh.activityUpdatedAt >= indexedActivity)) {
    metadata.yuri.titleRefresh = { ...metadata.yuri.titleRefresh, activityUpdatedAt: indexedActivity };
  }
  return { ...session, ...(metadata ? { metadata } : {}), time };
};

/** Bound SQLite's JSON parse workspace. Only split at a comma if the entire preceding
 * object validates independently. Unusual layouts still go through the normal parser. */
function importMetadata(db: SqliteDb, raw: Buffer) {
  const valid = db.prepare('SELECT json_valid(CAST(? AS TEXT)) AS valid');
  const insert = db.prepare(`INSERT OR REPLACE INTO temp.session_metadata_lookup
    SELECT key, CASE type WHEN 'object' THEN value WHEN 'array' THEN value
      WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE json_quote(value) END
    FROM json_each(CAST(? AS TEXT))`);
  const chunkBytes = 128 * 1024;
  const open = '{'.charCodeAt(0);
  if (raw[0] === open && !raw.includes(0)) {
    while (raw.length > chunkBytes) {
      const edge = raw.indexOf('},"ses_', chunkBytes);
      if (edge < 0) break;
      // The private read buffer owns this separator. Reuse it as both object delimiters.
      const chunk = raw.subarray(0, edge + 2);
      raw[edge + 1] = '}'.charCodeAt(0);
      if (!valid.get<{ valid: number }>(chunk)?.valid) {
        raw[edge + 1] = ','.charCodeAt(0);
        break;
      }
      insert.run(chunk);
      raw = raw.subarray(edge + 1);
      raw[0] = open;
    }
    if (valid.get<{ valid: number }>(raw)?.valid) {
      insert.run(raw);
      return;
    }
  }
  const catalog: unknown = JSON.parse(raw.toString('utf8'));
  if (!isPlainObject(catalog)) throw new Error('not an object');
  const single = db.prepare('INSERT OR REPLACE INTO temp.session_metadata_lookup VALUES (?, ?)');
  for (const id of Object.keys(catalog)) single.run(id, JSON.stringify(catalog[id]));
}

export const createSessionMetadata = (options: { dataDir: string; upstream: SessionUpstreamService; db: SqliteDb }) => {
  const file = path.join(options.dataDir, 'sessions-metadata.json');
  const { db } = options;
  const serial = createSerialQueue();
  let ready = false;
  let loading: Promise<void> | null = null;

  // The JSON file remains authoritative. Only materialize requested rows in JS after import.
  /** A failed or corrupt read is never an empty catalog: the store stays unwritable. */
  const load = async () => {
    if (ready) return;
    if (loading) return loading;
    loading = fs.readFile(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    }).then(raw => {
      db.exec(`CREATE TEMP TABLE IF NOT EXISTS session_metadata_lookup (id TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;
        PRAGMA temp.cache_size = -512`);
      db.transaction(() => {
        db.prepare('DELETE FROM temp.session_metadata_lookup').run();
        if (raw !== undefined) importMetadata(db, raw);
      });
      ready = true;
    }).catch(() => {
      throw new Error('session metadata could not be read');
    });
    try {
      await loading;
    } finally {
      loading = null;
    }
  };

  const lookup = (id: string): Json | undefined => {
    const row = db.prepare('SELECT body FROM temp.session_metadata_lookup WHERE id = ?').get<{ body: string }>(id);
    return row ? JSON.parse(row.body) : undefined;
  };

  const commit = async (id: string, value?: Json) => {
    const body = value && JSON.stringify(value);
    // Keep the old lookup visible until rename succeeds. Other entries are already serialized.
    const { raw } = db.prepare(`SELECT CAST('{' || COALESCE(group_concat(json_quote(id) || ':' || body), '') || '}' AS BLOB) AS raw
      FROM (SELECT id, body FROM temp.session_metadata_lookup WHERE id <> ?
        UNION ALL SELECT ?, ? WHERE ? IS NOT NULL)`).get<{ raw: Uint8Array }>(id, id, body ?? null, body ?? null)!;
    await writeJsonText(file, raw);
    try {
      if (body) db.prepare('INSERT OR REPLACE INTO temp.session_metadata_lookup VALUES (?, ?)').run(id, body);
      else db.prepare('DELETE FROM temp.session_metadata_lookup WHERE id = ?').run(id);
    } catch {
      // A committed file survives a temporary index failure. Rebuild before the next read.
      ready = false;
    }
  };

  const write = (sessionID: string, patch: Json, { allowArchive = false } = {}) => serial(async () => {
    await load();
    const client = openCodeClient(options.upstream);
    const record = (await client.session.get({ sessionID }, { signal: AbortSignal.timeout(10_000) })) as Json;
    const base = mergeMetadataPatch(lookup(sessionID), record.metadata);
    const merged = mergeMetadataPatch(base, patch);
    if (!allowArchive) {
      // Generic patches cannot set or wipe Host archive, including through null ancestor deletes.
      const archive = base.yuri?.archive;
      if (archive !== undefined) merged.yuri = { ...(merged.yuri as Json | undefined), archive };
      else if (merged.yuri) delete merged.yuri.archive;
    }
    // The OpenCode record is the durable copy; publish the side cache only after both writes land.
    await client.session.update({ sessionID, metadata: merged as never }, { signal: AbortSignal.timeout(10_000) });
    await commit(sessionID, Object.keys(merged).length ? merged : undefined);
    return { metadata: merged, record };
  });

  const forget = (sessionID: string) => serial(async () => {
    await load();
    if (lookup(sessionID) === undefined) return;
    await commit(sessionID);
  });

  return {
    record: async (sessionID: string) =>
      (await openCodeClient(options.upstream).session.get({ sessionID }, { signal: AbortSignal.timeout(10_000) })) as Json,
    get: async (sessionID: string) => { await load(); return lookup(sessionID); },
    project: async (session: Json): Promise<Json> => { await load(); return projectSessionWithMetadata(session, lookup(session.id)); },
    projectMany: async (sessions: Json[]): Promise<Json[]> => {
      await load();
      if (!sessions.length) return [];
      const rows = db.prepare(`SELECT requested.key AS ordinal, m.body FROM json_each(?) requested
        LEFT JOIN temp.session_metadata_lookup m ON m.id = requested.value`)
        .iterate<{ ordinal: number; body: string | null }>(JSON.stringify(sessions.map(s => s.id)));
      const projected = new Array<Json>(sessions.length);
      for (const { ordinal, body } of rows) {
        projected[ordinal] = projectSessionWithMetadata(sessions[ordinal]!, body === null ? undefined : JSON.parse(body));
      }
      return projected;
    },
    set: write,
    forget,
  };
};

export type SessionMetadataApi = ReturnType<typeof createSessionMetadata>;

const TITLE_ATTEMPT_TIMEOUT_MS = 10_000;
const TITLE_RETRY_DELAYS_MS = [1_000, 2_000];
const TITLE_MESSAGE_LIMIT = 16;
const TITLE_MAX_TURNS = 5;
const TITLE_USER_CHARS = 2_000;
const TITLE_ASSISTANT_CHARS = 1_200;
const TITLE_TRANSCRIPT_CHARS = 20_000;
const TITLE_CHAR_LIMIT = 80;
const TITLE_TRACKED_SESSIONS = 512;

const DEFAULT_TITLE_RE = /^(New session - |Child session - )\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const FORK_TITLE_RE = / \(fork #\d+\)$/;
const MULTI_RUN_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/;
const MULTI_RUN_GROUP = /^g[1-9]\d*$/;

const TITLE_SYSTEM_PROMPT = [
  'You are a title generator. Output ONLY a thread title.',
  'Name the main subject of the work.',
  'Keep that subject across follow-ups, polish, commit, push, tidy, and review.',
  'Switch only when the user clearly starts a different topic.',
  'One line, no explanation.',
  'Hard limit: never exceed 6 CJK characters (or 6 words for English). No modifiers. No verbs.',
  'Use the language of the user messages.',
  'Keep technical terms, numbers, filenames, and HTTP codes exact.',
  'Never include tool names, summarizing, or generating.',
  'Always output a meaningful title.',
].join('\n');

/** Multi-run / fusion titles are structural: the UI parses them for grouping. */
const isMultiRunTitle = (title: string): boolean => {
  const segments = title.split('/');
  if (segments.length < 3 || segments.length > 5 || !MULTI_RUN_SLUG.test(segments[0]!)) return false;
  const filled = (...indexes: number[]) => indexes.every((index) => Boolean(segments[index]?.trim()));
  const suffixed = (index: number) => segments[index] === 'fusion' || /^\d+$/.test(segments[index]!);
  if (segments.length === 3) return filled(1, 2);
  if (segments.length === 4) return MULTI_RUN_GROUP.test(segments[1]!) ? filled(2, 3) : filled(1, 2) && suffixed(3);
  return MULTI_RUN_GROUP.test(segments[1]!) && filled(2, 3) && suffixed(4);
};

/** System sessions keep fixed titles; metadata is the only ownership signal. */
const isSystemOwnedSession = (session: Json): boolean => {
  const yuri = session.metadata?.yuri;
  if (!yuri) return false;
  if (yuri.worker?.parentSessionID) return true;
  if (yuri.script?.visible === false) return true;
  if (yuri.smallModel?.purpose || yuri.llm?.purpose) return true;
  if (yuri.assigned?.from === 'contact') return false;
  if (yuri.assistant?.assistantID && yuri.assistantTrigger?.visible !== true) return true;
  if (yuri.scheduledTask?.taskID && yuri.scheduledTask?.visible !== true && !forkSourceID(session)) return true;
  return false;
};

/** Automation-created visible sessions keep their script-provided title unless refreshed manually. */
const hasAutomationManagedTitle = (session: Json): boolean => {
  const yuri = session.metadata?.yuri;
  return Boolean((yuri?.scheduledTask?.taskID && !forkSourceID(session)) || yuri?.assistantTrigger?.triggerId);
};

const stripSystemReminders = (text: string) => (text.includes('<system-reminder>')
  ? text.replace(/[ \t]*<system-reminder>[\s\S]*?<\/system-reminder>[ \t]*/g, '').replace(/[ \t]*<system-reminder>[\s\S]*$/, '').trim()
  : text);

/** Attachments contribute bounded descriptors only, never bytes or URLs. */
const titleText = (record: MessageRecord): string => record.parts
  .map((part) => {
    if (part?.type === 'text' && typeof part.text === 'string' && !part.synthetic) return stripSystemReminders(part.text);
    if (part?.type !== 'file') return '';
    const filename = typeof part.filename === 'string' ? part.filename.slice(0, 200) : '';
    const mime = typeof part.mime === 'string' ? part.mime.slice(0, 100) : '';
    return `[Attachment: ${filename || mime || 'file'}${filename && mime ? ` (${mime})` : ''}; contents not included]`;
  })
  .filter((value) => value.trim())
  .join('\n')
  .slice(0, record.info.role === 'assistant' ? TITLE_ASSISTANT_CHARS : TITLE_USER_CHARS);

const isCompaction = (record: MessageRecord) =>
  record.info.clientRole === 'compaction' || record.parts.some((part) => part?.type === 'compaction');

/** Latest turns since the last compaction, anchored on the first subject there. */
const buildTitleTranscript = (records: MessageRecord[]) => {
  const scoped = records.slice(records.findLastIndex(isCompaction) + 1);
  const turns = scoped
    .filter((record) => (record.info.role === 'user' || record.info.role === 'assistant') && record.info.clientRole !== 'system')
    .map((record) => ({ role: record.info.role as string, id: record.info.id as string, text: titleText(record) }))
    .filter((turn) => turn.text);
  const latest = turns.slice(-TITLE_MAX_TURNS * 2);
  if (!latest.length) return null;
  const first = turns.find((turn) => turn.role === 'user');
  const anchor = first && !latest.includes(first) ? first.text : '';
  const body = latest.map((turn) => `${turn.role === 'user' ? 'User' : 'Assistant'}:\n${turn.text}`).join('\n\n');
  const full = anchor ? `Earlier subject anchor:\nUser:\n${anchor}\n\nLatest turns:\n${body}` : body;
  const transcript = full.length > TITLE_TRANSCRIPT_CHARS ? `…\n${full.slice(-(TITLE_TRANSCRIPT_CHARS - 2))}` : full;
  const languageSample = (latest.findLast((turn) => turn.role === 'user')?.text || anchor || transcript)
    .slice(0, 200).replace(/\s+/g, ' ').trim();
  return { transcript, languageSample };
};

const cleanTitle = (raw: unknown): string => {
  if (typeof raw !== 'string') return '';
  const line = raw
    .replace(/<think>[\s\S]*?<\/think>\s*/gi, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .split('\n')
    .map((value) => value.trim().replace(/^["'`]+|["'`]+$/g, ''))
    .find(Boolean) ?? '';
  return line.length > TITLE_CHAR_LIMIT ? `${line.slice(0, TITLE_CHAR_LIMIT - 1).trim()}…` : line;
};

/** The user text of an admission, available before the message projection is. */
const admittedRecord = (type: string, properties: Json): MessageRecord | null => {
  if (type === 'session.inbox.enqueued') {
    const item = properties.item as Json | undefined;
    if (item?.type !== 'user') return null;
    const files = Array.isArray(item.payload?.files) ? (item.payload.files as Json[]).slice(0, 8) : [];
    return {
      info: { id: properties.inboxID, role: 'user' },
      parts: [
        ...(typeof item.payload?.text === 'string' ? [{ type: 'text', text: item.payload.text }] : []),
        ...files.filter(isPlainObject).map((file) => ({ type: 'file', filename: file.name, mime: file.mime })),
      ],
    };
  }
  const message = (properties.info ?? properties.message) as Json | undefined;
  if (!isPlainObject(message)) return null;
  const record = projectSessionMessage(Array.isArray(properties.parts) ? { info: message, parts: properties.parts } : message);
  if (!record || (record.info.role ?? record.info.type) !== 'user' || record.info.clientRole === 'system') return null;
  return { ...record, info: { ...record.info, role: 'user' } };
};

export type TitleGenerator = (input: {
  sessionID: string;
  /** Complete user prompt for the model, transcript included. */
  text: string;
  system: string;
  directory?: string;
  preferredProviderID?: string;
  preferredModelID?: string;
  signal: AbortSignal;
}) => Promise<string | null>;

export interface TitleEvent {
  readonly type: string;
  readonly sessionId?: string;
  readonly properties: Record<string, unknown>;
}

/**
 * Sidebar title generation. Background titles are sparse: the first user
 * admission of a new root session or of a fork. Explicit requests always run.
 * A failed or empty generation leaves the existing title untouched.
 */
export const createSessionTitles = (options: {
  upstream: SessionUpstreamService;
  metadata: SessionMetadataApi;
  publish: Publish;
  now?: () => number;
  retryDelaysMs?: readonly number[];
  attemptTimeoutMs?: number;
}) => {
  const { metadata, publish } = options;
  const now = options.now ?? Date.now;
  const retryDelays = options.retryDelaysMs ?? TITLE_RETRY_DELAYS_MS;
  const attemptTimeout = options.attemptTimeoutMs ?? TITLE_ATTEMPT_TIMEOUT_MS;
  let generator: TitleGenerator | null = null;
  let readConfig: (() => Promise<{ sessionTitleRefreshEnabled?: boolean }>) | null = null;
  let index: Pick<SessionIndexApi, 'upsert' | 'publishChange'> | null = null;
  let stopped = false;
  const armed = new Set<string>();
  const consumed = new Set<string>();
  const forks = new Set<string>();
  const requested = new Map<string, number>();
  const jobs = new Map<string, AbortController>();
  const pending = new Set<Promise<unknown>>();

  const remember = (set: Set<string>, sessionID: string) => {
    set.add(sessionID);
    if (set.size > TITLE_TRACKED_SESSIONS) set.delete(set.values().next().value!);
  };

  const track = <T>(work: Promise<T>): Promise<T> => {
    pending.add(work);
    void work.finally(() => pending.delete(work)).catch(() => {});
    return work;
  };

  const read = async (sessionID: string) => metadata.project(await metadata.record(sessionID));

  const patchRefresh = async (sessionID: string, titleRefresh: Json, extra: Json = {}) => {
    const result = await metadata.set(sessionID, { yuri: { ...extra, titleRefresh } });
    publish('yuri:session-metadata', { sessionID, metadata: result.metadata });
    // The record predates this write, so its own metadata would resurrect cleared fields.
    const session = projectSessionWithMetadata({ ...result.record, metadata: result.metadata }, result.metadata);
    try {
      index?.upsert(session);
      index?.publishChange();
    } catch {
      // The session.updated event below re-applies the row to the index.
    }
    publish('session.updated', { sessionID, info: session });
  };

  const warn = (message: string) => (error: unknown) => {
    console.warn(`[session-title] ${message}:`, errorMessage(error));
  };

  const generate = async (
    sessionID: string,
    job: AbortController,
    input: { manual: boolean; record?: MessageRecord; fork?: boolean },
  ): Promise<boolean> => {
    const run = generator;
    if (!run) return false;
    if (!input.manual && (await readConfig?.().catch(() => null))?.sessionTitleRefreshEnabled === false) return false;
    const session = await read(sessionID);
    if (session.parentID || isSystemOwnedSession(session)) return false;
    if (!input.manual && hasAutomationManagedTitle(session)) return false;
    const title = typeof session.title === 'string' ? session.title : '';
    if (isMultiRunTitle(title)) return false;
    const authorityOf = (value: Json) => {
      const authority = value.metadata?.yuri?.titleAuthority;
      return authority?.sessionID === sessionID ? authority as Json : undefined;
    };
    const lastAutoTitle = session.metadata?.yuri?.titleRefresh?.lastAutoTitle;
    if (!input.manual) {
      if (authorityOf(session)?.source === 'manual') return false;
      const untouched = !title || DEFAULT_TITLE_RE.test(title) || !lastAutoTitle || title === lastAutoTitle;
      if (!untouched && !(input.fork && FORK_TITLE_RE.test(title))) return false;
    }

    let records = input.record ? [input.record] : [];
    if (!input.record) {
      const page = (await openCodeClient(options.upstream).message.list(
        { sessionID, limit: TITLE_MESSAGE_LIMIT, order: 'desc' },
        { signal: AbortSignal.any([job.signal, AbortSignal.timeout(30_000)]) },
      )) as unknown as Json;
      if (!Array.isArray(page.data)) throw new Error('invalid message page');
      records = projectSessionMessages([...page.data].reverse());
    }
    const context = buildTitleTranscript(records);
    if (!context) return false;
    const assistant = records.findLast((record) => record.info.role === 'assistant')?.info;
    const hint = title && !DEFAULT_TITLE_RE.test(title)
      ? `\n\nCurrent title (keep this subject unless the user clearly switched topics): "${title}"`
      : '';
    const request = {
      sessionID,
      text: `Conversation turns for title generation (name the MAIN SUBJECT of the work, not the last wrap-up step):\n\n${context.transcript}${hint}\n\nWrite the title in the user's language. Use this actual user-message sample as the language source: "${context.languageSample}"`,
      system: TITLE_SYSTEM_PROMPT,
      directory: session.location?.directory ?? session.directory,
      preferredProviderID: assistant?.providerID as string | undefined,
      preferredModelID: assistant?.modelID as string | undefined,
    };

    let next = '';
    for (let attempt = 0; !next; attempt += 1) {
      if (job.signal.aborted) return false;
      await patchRefresh(sessionID, {
        isGenerating: true, generationExpiresAt: now() + attemptTimeout, lastError: null, failedAt: null,
      }).catch(warn('failed to set generation state'));
      try {
        next = await Effect.runPromise(
          Effect.tryPromise({ try: (signal) => run({ ...request, signal }), catch: (cause) => cause }).pipe(
            Effect.timeout(attemptTimeout),
            Effect.map(cleanTitle),
          ),
          { signal: job.signal },
        );
        if (!next) throw new Error('Title generation returned an empty title');
      } catch (error) {
        if (job.signal.aborted) return false;
        const delay = retryDelays[attempt];
        if (delay === undefined) {
          warn('generation failed')(error);
          await patchRefresh(sessionID, {
            isGenerating: null, generationExpiresAt: null,
            lastError: error instanceof Error ? error.message.slice(0, 500) : 'Title generation failed', failedAt: now(),
          });
          return false;
        }
        await patchRefresh(sessionID, { isGenerating: null, generationExpiresAt: null }).catch(warn('failed to clear generation state'));
        await Effect.runPromise(Effect.sleep(delay), { signal: job.signal }).catch(() => {});
      }
    }

    // A rename from any client while the model ran wins over this result.
    const fresh = await read(sessionID);
    if (job.signal.aborted || (fresh.title ?? '') !== title || authorityOf(fresh)?.revision !== authorityOf(session)?.revision) {
      return false;
    }
    await openCodeClient(options.upstream).session.update({ sessionID, title: next }, { signal: AbortSignal.timeout(10_000) });
    const generatedAt = now();
    await patchRefresh(
      sessionID,
      { isGenerating: null, generationExpiresAt: null, lastError: null, failedAt: null, lastAutoTitle: next, generatedAt, lastGeneratedAt: generatedAt },
      { titleAuthority: { sessionID, title: next, revision: crypto.randomUUID(), source: 'summary' } },
    );
    return true;
  };

  /** One job per session; the caller has already decided it may replace a running one. */
  const start = (sessionID: string, input: Parameters<typeof generate>[2]): Promise<boolean> => {
    jobs.get(sessionID)?.abort();
    const job = new AbortController();
    jobs.set(sessionID, job);
    return track((async () => {
      try {
        return await generate(sessionID, job, input);
      } catch (error) {
        warn('failed')(error);
        return false;
      } finally {
        // A superseded job leaves the loading state to its successor.
        if (jobs.get(sessionID) === job) {
          const state = (await metadata.get(sessionID).catch(() => undefined))?.yuri?.titleRefresh;
          if (!stopped && jobs.get(sessionID) === job && (state?.isGenerating !== undefined || (input.manual && state?.requestedAt !== undefined))) {
            await patchRefresh(sessionID, { isGenerating: null, generationExpiresAt: null, requestedAt: null })
              .catch(warn('failed to clear generation state'));
          }
          if (jobs.get(sessionID) === job) jobs.delete(sessionID);
        }
      }
    })());
  };

  /** Fork first send, or a new session whose creation event never arrived. */
  const recover = async (sessionID: string, record: MessageRecord) => {
    const session = await read(sessionID);
    if (session.parentID || isSystemOwnedSession(session) || hasAutomationManagedTitle(session) || jobs.has(sessionID)) return;
    const refresh = session.metadata?.yuri?.titleRefresh;
    const title = typeof session.title === 'string' ? session.title : '';
    const isFork = forks.has(sessionID) || (Boolean(session.fork?.sessionID) && FORK_TITLE_RE.test(title));
    if (isFork) {
      forks.delete(sessionID);
      if (refresh?.forkFirstSendSessionID === sessionID) return;
      // Persisted before the model call so replays and restarts never repeat it.
      await patchRefresh(sessionID, { forkFirstSendSessionID: sessionID });
    } else if ((title && !DEFAULT_TITLE_RE.test(title)) || refresh?.generatedAt || refresh?.lastAutoTitle) {
      return;
    }
    if (!jobs.has(sessionID) && !stopped) await start(sessionID, { manual: false, record, fork: isFork });
  };

  const arm = (sessionID: string) => {
    if (!consumed.has(sessionID)) remember(armed, sessionID);
  };

  const cancel = (sessionID: string) => jobs.get(sessionID)?.abort();

  const observe = (event: TitleEvent): void => {
    if (stopped) return;
    const properties = event.properties as Json;
    const info = isPlainObject(properties.info) ? properties.info : undefined;
    const sessionID = event.sessionId ?? properties.sessionID ?? info?.sessionID ?? info?.id;
    if (typeof sessionID !== 'string' || !sessionID) return;
    const type = event.type;

    if (type === 'session.forked') {
      remember(forks, sessionID);
    } else if (type === 'session.created') {
      const created = info ?? properties;
      if (created.parentID || isSystemOwnedSession(created) || hasAutomationManagedTitle(created)) return;
      if (typeof created.title === 'string' && FORK_TITLE_RE.test(created.title)) remember(forks, sessionID);
      else arm(sessionID);
    } else if (type === 'session.deleted') {
      cancel(sessionID);
      armed.delete(sessionID);
      forks.delete(sessionID);
      requested.delete(sessionID);
    } else if (type === 'session.inbox.enqueued' || type === 'message.updated') {
      const record = admittedRecord(type, properties);
      if (!generator || !record || !titleText(record).trim()) return;
      if (armed.delete(sessionID)) {
        remember(consumed, sessionID);
        void start(sessionID, { manual: false, record });
      } else if (!jobs.has(sessionID) && (type === 'session.inbox.enqueued' || forks.has(sessionID))) {
        void track(recover(sessionID, record)).catch(warn('failed to inspect the session'));
      }
    } else if (type === 'session.execution.succeeded' || type === 'session.execution.failed' || type === 'session.idle') {
      // Fallback when no admission carried the first message's text.
      if (!generator || !armed.delete(sessionID)) return;
      remember(consumed, sessionID);
      void start(sessionID, { manual: false });
    }
  };

  return {
    setGenerator: (next: TitleGenerator | null) => { generator = next; },
    setConfigReader: (next: () => Promise<{ sessionTitleRefreshEnabled?: boolean }>) => { readConfig = next; },
    setSessionIndex: (next: Pick<SessionIndexApi, 'upsert' | 'publishChange'>) => { index = next; },
    arm,
    observe,
    cancel,
    requestManual: (sessionID: string, requestedAt: number): Promise<boolean> => {
      if (stopped || !generator || !(requestedAt > (requested.get(sessionID) ?? -Infinity))) return Promise.resolve(false);
      requested.set(sessionID, requestedAt);
      if (requested.size > TITLE_TRACKED_SESSIONS) requested.delete(requested.keys().next().value!);
      return start(sessionID, { manual: true });
    },
    whenIdle: async () => {
      while (pending.size) await Promise.allSettled([...pending]);
    },
    stop: () => {
      stopped = true;
      for (const job of jobs.values()) job.abort();
    },
  };
};

export type SessionTitlesApi = ReturnType<typeof createSessionTitles>;

const emptyFolders = () => ({ version: 1, foldersMap: {}, collapsedFolderIds: [], updatedAt: 0 });
const emptyOrder = () => ({ revision: 0, sessionOrderByScope: {} as Json, sessionOrderActivityByScope: {} as Json });

export const createSessionFolders = (options: { dataDir: string; publish: Publish }) => {
  const foldersFile = path.join(options.dataDir, 'sessions-directories.json');
  const orderFile = path.join(options.dataDir, 'session-order.json');
  const serial = createSerialQueue();

  const readOrder = async () => {
    const snapshot = (await readJsonFile(orderFile)) as ReturnType<typeof emptyOrder> | undefined;
    if (snapshot === undefined) return emptyOrder();
    if (!Number.isSafeInteger(snapshot?.revision) || snapshot.revision < 0
      || !isPlainObject(snapshot.sessionOrderByScope) || !isPlainObject(snapshot.sessionOrderActivityByScope)) {
      throw new Error('Invalid session order file');
    }
    return snapshot;
  };

  return {
    readFolders: () => serial(async () => (await readJsonFile(foldersFile)) ?? emptyFolders()),
    writeFolders: (body: Json) => serial(async () => {
      await writeJsonFile(foldersFile, body);
      options.publish('yuri:session-folders-changed', { occurredAt: Date.now() });
    }),
    readOrder: () => serial(readOrder),
    writeOrder: (input: { scopeKey: string; order: string[]; activity: Json; onlyIfAbsent?: boolean }) => serial(async () => {
      const current = await readOrder();
      if (input.onlyIfAbsent && Object.hasOwn(current.sessionOrderByScope, input.scopeKey)) return current;
      const next = {
        revision: current.revision + 1,
        sessionOrderByScope: { ...current.sessionOrderByScope, [input.scopeKey]: [...new Set(input.order)] },
        sessionOrderActivityByScope: { ...current.sessionOrderActivityByScope, [input.scopeKey]: input.activity },
      };
      await writeJsonFile(orderFile, next);
      options.publish('yuri:session-order-changed', { occurredAt: Date.now() });
      return next;
    }),
  };
};

export type SessionFoldersApi = ReturnType<typeof createSessionFolders>;

const REGISTRY_MAX = 500;
const REGISTRY_TTL_MS = 5 * 60 * 1000;
const optionalString = (value: unknown) => value === undefined || value === null || typeof value === 'string';

const validateConversation = (body: Json): string[] => {
  const errors: string[] = [];
  const allowed = new Set(['input', 'directory', 'messageID', 'model', 'parts', 'title', 'parentID', 'agent', 'variant', 'metadata', 'skills']);
  for (const key of Object.keys(body)) if (!allowed.has(key)) errors.push(`Unknown field "${key}" is not allowed`);
  const required = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  if (body.input?.type !== 'prompt') errors.push('input.type must be "prompt"');
  if (!required(body.directory)) errors.push('directory must be a non-empty string');
  if (!required(body.messageID)) errors.push('messageID must be a non-empty string');
  if (!required(body.model?.providerID) || !required(body.model?.modelID)) errors.push('model must provide providerID and modelID');
  if (!Array.isArray(body.parts) || body.parts.length === 0) errors.push('parts must contain at least one part');
  else if (body.parts.some((part: Json) => !(
    (part?.type === 'text' && required(part.text))
    || (part?.type === 'file' && required(part.mime) && required(part.url))
    || (part?.type === 'agent' && required(part.name))
  ))) errors.push('parts must be valid text, file or agent parts');
  if (body.skills !== undefined && (!Array.isArray(body.skills) || body.skills.some((skill: Json) => !required(skill?.id)))) {
    errors.push('skills must be an array of non-empty skill ids');
  }
  for (const key of ['title', 'parentID', 'agent', 'variant']) if (!optionalString(body[key])) errors.push(`${key} must be a string`);
  if (body.metadata !== undefined && !isPlainObject(body.metadata)) errors.push('metadata must be an object if provided');
  return errors;
};

type ConversationResult = Json & { ok: boolean; phase?: string };

/** Idempotent create-session + first prompt, keyed by the client messageID. */
export const createConversations = (options: {
  upstream: SessionUpstreamService;
  onSessionCreated?: (sessionID: string) => void;
  now?: () => number;
}) => {
  const now = options.now ?? Date.now;
  const registry = new Map<string, { fingerprint: string; promise: Promise<ConversationResult>; completedAt?: number }>();

  const createAndPrompt = async (body: Json): Promise<ConversationResult> => {
    const client = openCodeClient(options.upstream);
    let session: Json;
    try {
      session = (await client.session.create({
        location: { directory: body.directory.trim() },
        ...shake({ title: body.title, parentID: body.parentID, agent: body.agent, metadata: body.metadata }, (value) => !value),
        model: { id: body.model.modelID, providerID: body.model.providerID, ...(body.variant ? { variant: body.variant } : {}) },
      }, { signal: AbortSignal.timeout(30_000) })) as Json;
    } catch (error) {
      const status = errorStatus(error);
      return { ok: false, phase: 'create', error: 'Failed to create session', ...(status ? { status } : {}) };
    }
    if (!session?.id) return { ok: false, phase: 'create', error: 'Failed to create session' };
    options.onSessionCreated?.(session.id);

    const parts = body.parts as Json[];
    const messageID = body.messageID.trim();
    const files = parts.filter((part) => part.type === 'file')
      .map((part) => ({ uri: part.url, ...(part.filename ? { name: part.filename } : {}) }));
    const agents = parts.filter((part) => part.type === 'agent').map((part) => ({ name: part.name }));
    try {
      const inbox = await client.session.prompt({
        sessionID: session.id,
        id: messageID,
        text: parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n'),
        ...(files.length ? { files } : {}),
        ...(agents.length ? { agents } : {}),
        ...(body.skills?.length ? { skills: body.skills.map((skill: Json) => ({ id: skill.id, name: skill.id })) } : {}),
        ...(body.metadata ? { metadata: body.metadata } : {}),
        delivery: 'steer',
      } as never, { signal: AbortSignal.timeout(45_000) });
      return { ok: true, session, messageID, ...(inbox ? { inbox } : {}) };
    } catch (error) {
      const status = errorStatus(error);
      const tagged = typeof (error as Json)?._tag === 'string';
      const ambiguous = status ? status === 408 || status === 429 || status >= 500 : !tagged;
      return { ok: false, phase: 'prompt', session, messageID, ambiguous, error: 'Failed to submit prompt', ...(status ? { status } : {}) };
    }
  };

  const run = async (body: Json): Promise<{ status: number; body: Json }> => {
    const errors = validateConversation(body);
    if (errors.length) return { status: 400, body: { ok: false, phase: 'validate', error: 'Invalid request', errors } };
    for (const [key, entry] of registry) {
      if (entry.completedAt !== undefined && now() - entry.completedAt >= REGISTRY_TTL_MS) registry.delete(key);
    }
    const key = body.messageID.trim() as string;
    const fingerprint = canonical(body)!;
    let entry = registry.get(key);
    if (entry && entry.fingerprint !== fingerprint) {
      return { status: 409, body: { ok: false, phase: 'conflict', error: 'Conversation operation conflict' } };
    }
    if (!entry) {
      if (registry.size >= REGISTRY_MAX) {
        const oldest = [...registry].find(([, value]) => value.completedAt !== undefined);
        if (!oldest) return { status: 503, body: { ok: false, phase: 'unavailable', error: 'Conversation service busy' } };
        registry.delete(oldest[0]);
      }
      const created: { fingerprint: string; promise: Promise<ConversationResult>; completedAt?: number } = {
        fingerprint,
        promise: createAndPrompt(body).then((result) => {
          created.completedAt = now();
          return result;
        }, (error) => {
          registry.delete(key);
          throw error;
        }),
      };
      registry.set(key, created);
      entry = created;
    }
    const result = await entry.promise;
    if (result.ok) return { status: 201, body: result };
    if (result.phase === 'create') {
      const status = result.status as number | undefined;
      return { status: status && status >= 400 && status < 500 && status !== 408 && status !== 429 ? 400 : 502, body: result };
    }
    return { status: result.ambiguous ? 502 : 400, body: result };
  };

  return { run };
};

export type ConversationsApi = ReturnType<typeof createConversations>;

export interface SessionMetadataDomain {
  readonly metadata: SessionMetadataApi;
  readonly titles: SessionTitlesApi;
  readonly folders: SessionFoldersApi;
  readonly conversations: ConversationsApi;
  readonly publish: Publish;
}

export class SessionMetadataService extends Context.Service<SessionMetadataService, SessionMetadataDomain>()(
  '@yuriai/gateway/sessions/SessionMetadataService',
) {}

const MetadataLive = Layer.effect(
  SessionMetadataService,
  Effect.gen(function* () {
    const config = yield* GatewayConfig;
    const upstream = yield* SessionUpstream;
    const bus = yield* CanonicalEventBus;
    const publish: Publish = (type, properties) => {
      const input = {
        type,
        properties,
        sessionId: typeof properties.sessionID === 'string' ? properties.sessionID : undefined,
        persist: false,
      };
      if (bus.publishSync) bus.publishSync(input);
      else Effect.runFork(bus.publish(input));
    };
    const sqlite = yield* SqliteManager;
    const metadata = createSessionMetadata({ dataDir: config.dataDir, upstream, db: yield* sqlite.open(config.sessionIndexDbPath) });
    const titles = createSessionTitles({ upstream, metadata, publish });
    yield* Effect.addFinalizer(() => Effect.sync(titles.stop));
    const onBusEvent = (event: { readonly targetHostId?: string; readonly type: string; readonly sessionId?: string; readonly properties: Record<string, unknown> }) => {
      if (event.targetHostId) return;
      if (event.type === 'message.part.delta' || event.type === 'session.text.delta' || event.type === 'session.reasoning.delta' || event.type === 'message.part.updated') return;
      titles.observe(event);
    };
    if (bus.onEvent) {
      const unsubscribe = bus.onEvent(onBusEvent);
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    } else {
      yield* Effect.forkScoped(bus.subscribe().pipe(
        Stream.filter((event) => !event.targetHostId),
        Stream.runForEach((event) => Effect.sync(() => titles.observe(event))),
      ));
    }
    return {
      metadata,
      titles,
      folders: createSessionFolders({ dataDir: config.dataDir, publish }),
      conversations: createConversations({ upstream, onSessionCreated: titles.arm }),
      publish,
    };
  }),
);

const ProjectorLive = Layer.effect(
  SessionProjector,
  Effect.gen(function* () {
    const { metadata } = yield* SessionMetadataService;
    return { project: metadata.project, projectMany: metadata.projectMany };
  }),
);

export const SessionMetadataLive = ProjectorLive.pipe(Layer.provideMerge(MetadataLive));

export const registerSessionMetadataRoutes = (router: GatewayRouter, domain: SessionMetadataDomain, index: SessionIndexApi) => {
  const { metadata, titles, folders, conversations, publish } = domain;
  titles.setSessionIndex(index);
  const failure = (error: unknown) => {
    if (isNotFound(error)) return json({ error: 'session not found', code: 'not_found' }, 404);
    const message = error instanceof Error ? error.message : '';
    return /could not be read/.test(message)
      ? json({ error: 'session metadata could not be read' }, 503)
      : json({ error: 'Failed to store session metadata' }, 500);
  };

  router.get('/api/yuri/sessions/:id/metadata', route(async ({ params }) => {
    try {
      return json({ metadata: (await metadata.get(params.id!)) ?? {} });
    } catch (error) {
      return failure(error);
    }
  }));

  router.put('/api/yuri/sessions/:id/metadata', bodyRoute(async ({ params }, body) => {
    if (!isPlainObject(body.patch)) return json({ error: 'patch must be an object' }, 400);
    const yuri = body.patch.yuri as Json | undefined;
    const requestedAt = yuri?.titleRefresh?.requestedAt;
    // A manual rename voids any generation still in flight.
    if (yuri?.titleAuthority?.source === 'manual' || yuri?.titleRefresh?.requestedAt === null) titles.cancel(params.id!);
    try {
      const result = await metadata.set(params.id!, body.patch);
      if (result.metadata.yuri?.worker?.parentSessionID) {
        index.remove(params.id!);
      } else if (yuri && Object.hasOwn(yuri, 'workspaceId')) {
        const nextWorkspaceId =
          typeof result.metadata.yuri?.workspaceId === 'string' && result.metadata.yuri.workspaceId.trim()
            ? result.metadata.yuri.workspaceId.trim()
            : null;
        const dir = result.record.location?.directory ?? result.record.directory;
        const moved = index.findBySessionId(params.id!)
          ? index.move(params.id!, dir, Date.now(), { projectID: result.record.projectID, workspaceId: nextWorkspaceId })
          : index.upsert(projectSessionWithMetadata(result.record, result.metadata));
        if (moved) index.publishChange();
      }
      publish('yuri:session-metadata', { sessionID: params.id!, metadata: result.metadata });
      if (typeof requestedAt === 'number' && Number.isFinite(requestedAt)) void titles.requestManual(params.id!, requestedAt);
      return json({ metadata: result.metadata });
    } catch (error) {
      return failure(error);
    }
  }));

  router.put('/api/yuri/sessions/:id/archive', bodyRoute(async ({ params }, body) => {
    const archivedAt = body.archivedAt;
    if (typeof archivedAt !== 'number' || !Number.isFinite(archivedAt) || archivedAt < 0) {
      return json({ error: 'archivedAt must be a finite number >= 0', code: 'validation_error' }, 400);
    }
    const normalize = (value: unknown) => (typeof value === 'string' ? value.trim().replace(/\\/g, '/').replace(/\/+$/, '') : '');
    let result: Awaited<ReturnType<SessionMetadataApi['set']>>;
    try {
      const upstream = await metadata.record(params.id!);
      const directory = normalize(upstream.location?.directory ?? upstream.directory);
      const hint = normalize(body.directory);
      if (hint && directory && hint !== directory) {
        return json({ error: 'directory does not match the upstream session', code: 'directory_mismatch' }, 403);
      }
      result = await metadata.set(params.id!, { yuri: { archive: { archivedAt: Math.trunc(archivedAt) } } }, { allowArchive: true });
    } catch (error) {
      return failure(error);
    }
    const session = projectSessionWithMetadata(result.record, result.metadata);
    let indexResult: Json | undefined;
    try {
      if (archivedAt > 0) index.remove(params.id!);
      else index.upsert(session);
      index.publishChange();
    } catch {
      indexResult = { ok: false, retryable: true };
    }
    publish('session.updated', { sessionID: params.id!, info: session });
    return json({ session, ...(indexResult ? { index: indexResult } : {}) });
  }));

  router.get('/api/session-folders', route(async () => {
    try {
      return json(await folders.readFolders());
    } catch {
      return json({ error: 'Failed to read session folders' }, 500);
    }
  }));
  router.post('/api/session-folders', bodyRoute(async (_ctx, body) => {
    try {
      await folders.writeFolders(body);
      return json({ success: true });
    } catch {
      return json({ error: 'Failed to write session folders' }, 500);
    }
  }, 4 * 1024 * 1024));

  router.get('/api/session-folders/order', route(async () => {
    try {
      return json(await folders.readOrder());
    } catch {
      return json({ error: 'Failed to read session order' }, 500);
    }
  }));
  router.post('/api/session-folders/order', bodyRoute(async (_ctx, body) => {
    const { scopeKey, order, activity, onlyIfAbsent } = body;
    if (typeof scopeKey !== 'string' || !scopeKey.trim() || scopeKey.length > 4096
      || !Array.isArray(order) || order.length > 10_000
      || !order.every((id) => typeof id === 'string' && id.length > 0 && id.length < 512)
      || !isPlainObject(activity) || Object.keys(activity).length > 10_000
      || !Object.values(activity).every((value) => typeof value === 'number' && Number.isFinite(value))
      || (onlyIfAbsent !== undefined && typeof onlyIfAbsent !== 'boolean')) {
      return json({ error: 'Invalid session order' }, 400);
    }
    try {
      return json(await folders.writeOrder({ scopeKey, order, activity, onlyIfAbsent }));
    } catch {
      return json({ error: 'Failed to write session order' }, 500);
    }
  }, 4 * 1024 * 1024));

  router.post('/api/yuri/conversations', bodyRoute(async (_ctx, body) => {
    const result = await conversations.run(body);
    return json(result.body, result.status);
  }, 72 * 1024 * 1024));
};
