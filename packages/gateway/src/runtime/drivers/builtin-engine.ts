import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Effect } from 'effect';
import { guard } from 'radashi';
import type { CanonicalEventBusService, PublishEventInput } from '../../core/event-bus.ts';
import type { SqliteDb } from '../../core/sqlite.ts';
import type { RuntimeRequestKind } from '../../core/types.ts';
import { isRecord } from '../../core/values.ts';
import type { ProviderTransport } from '../../domains/swarm/provider/index.ts';

export interface BuiltinSessionInfo {
  id: string;
  parentID?: string;
  fork?: { sessionID: string; boundary: string | null };
  projectID: string;
  agent?: string;
  model?: { id: string; providerID: string; variant?: string };
  cost: number;
  tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
  outcome?: 'succeeded' | 'failed' | 'interrupted';
  time: { created: number; updated: number; idle?: number; archived?: number };
  title?: string;
  metadata?: Record<string, unknown>;
  revert?: { messageID: string };
  location: { directory: string };
}

export interface BuiltinMessage {
  id: string;
  type: 'user' | 'assistant';
  time: { created: number; completed?: number };
  text?: string;
  files?: unknown[];
  agent?: string;
  model?: { id: string; providerID: string; variant?: string };
  content?: Array<{ type: 'text'; text: string }>;
  error?: { type: string; message: string };
  metadata?: Record<string, unknown>;
}

export interface TurnContext {
  readonly session: Readonly<BuiltinSessionInfo>;
  readonly history: ReadonlyArray<BuiltinMessage>;
  readonly prompt: Readonly<BuiltinMessage>;
  readonly signal: AbortSignal;
  readonly emitText: (delta: string) => Promise<void>;
  readonly ask: (kind: RuntimeRequestKind, payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly takeSteering: () => BuiltinMessage[];
  readonly reportDiff: (diffs: Array<Record<string, unknown>>) => void;
  /** Optional in-process Y6 ProviderTransport for local-first & Tandem-routed provider calls. */
  readonly providerTransport?: ProviderTransport;
}

/** Model/tool execution for one turn. The state engine itself never invents model output. */
export type TurnExecutor = (turn: TurnContext) => Promise<void>;

export interface GuiPluginBundle {
  readonly code: string;
  readonly revision: string;
  readonly options: Record<string, unknown>;
}

export interface BuiltinCatalog {
  readonly agents?: ReadonlyArray<Record<string, unknown>>;
  readonly commands?: ReadonlyArray<Record<string, unknown>>;
  readonly mcp?: ReadonlyArray<Record<string, unknown>>;
  readonly providers?: ReadonlyArray<Record<string, unknown>>;
  /** Flat model list keyed by `providerID`; derived from `providers[].models` when omitted. */
  readonly models?: ReadonlyArray<Record<string, unknown>>;
  readonly skills?: ReadonlyArray<Record<string, unknown>>;
  readonly references?: ReadonlyArray<Record<string, unknown>>;
  readonly websearchProviders?: ReadonlyArray<Record<string, unknown>>;
  readonly config?: Record<string, unknown>;
  readonly plugins?: ReadonlyArray<Record<string, unknown>>;
  readonly guiBundle?: (pluginId: string) => GuiPluginBundle | null;
}

export interface BuiltinHistoryReader {
  readonly readSession: (sessionId: string) => Promise<BuiltinSessionInfo | null>;
  readonly readMessages: (sessionId: string) => Promise<BuiltinMessage[]>;
  readonly close: () => void;
}

export interface BuiltinEngineOptions {
  readonly db: SqliteDb;
  readonly bus: CanonicalEventBusService;
  readonly instanceId: string;
  readonly version: string;
  readonly directory: string;
  readonly turnExecutor?: TurnExecutor;
  readonly catalog?: BuiltinCatalog;
  readonly loadCatalog?: () => Promise<BuiltinCatalog> | BuiltinCatalog;
  readonly historyReader?: BuiltinHistoryReader;
  readonly providerTransport?: ProviderTransport;
}

interface PendingRequest {
  readonly id: string;
  readonly sessionID: string;
  readonly directory: string;
  readonly kind: RuntimeRequestKind;
  readonly payload: Record<string, unknown>;
  readonly createdAt: number;
  readonly resolve: (response: Record<string, unknown>) => void;
}

interface ActiveTurn {
  readonly controller: AbortController;
  readonly steering: BuiltinMessage[];
  readonly compaction: boolean;
  readonly requests: Map<string, PendingRequest>;
  done: Promise<void>;
}

const newId = (prefix: string) => `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(6).toString('hex')}`;

const notFound = (message: string) => Response.json({ _tag: 'NotFoundError', message }, { status: 404 });
const invalid = (message: string) => Response.json({ _tag: 'InvalidRequestError', message }, { status: 400 });

const COMPACTION_PROMPT =
  'Summarize the conversation so far so that it can continue from the summary alone.';

/** Accepts both the `{ text }` body and the `{ parts }` body; `null` means there is nothing to send. */
function promptContent(body: Record<string, unknown>): { text: string; files?: unknown[] } | null {
  const parts = Array.isArray(body.parts) ? body.parts.filter(isRecord) : [];
  const texts = parts.flatMap((part) => (part.type === 'text' && typeof part.text === 'string' ? [part.text] : []));
  const files = Array.isArray(body.files) ? body.files : parts.filter((part) => part.type === 'file');
  const text = typeof body.text === 'string' ? body.text : texts.length ? texts.join('\n') : null;
  if (text === null && !files.length) return null;
  return { text: text ?? '', ...(files.length || Array.isArray(body.files) ? { files } : {}) };
}

/** A configured catalog may nest models under each provider, as an array or an id-keyed record. */
function catalogModels(catalog: BuiltinCatalog): ReadonlyArray<Record<string, unknown>> {
  if (catalog.models) return catalog.models;
  return (catalog.providers ?? []).flatMap((provider) => {
    const models = Array.isArray(provider.models)
      ? provider.models.filter(isRecord)
      : isRecord(provider.models)
        ? Object.entries(provider.models).map(([id, model]) => ({ id, ...(isRecord(model) ? model : {}) }))
        : [];
    return models.map((model) => ({ ...model, providerID: provider.id }));
  });
}

const canonicalDirCache = new Map<string, string>();
const canonicalizeDir = (dir: string): string => {
  const trimmed = dir.trim().replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  const cached = canonicalDirCache.get(trimmed);
  if (cached !== undefined) return cached;
  let resolved = trimmed;
  try {
    resolved = fs.realpathSync.native(trimmed).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  } catch {
    // keep lexical path when directory does not exist on disk
  }
  if (canonicalDirCache.size >= 1024) canonicalDirCache.clear();
  canonicalDirCache.set(trimmed, resolved);
  return resolved;
};

const normalizeDirPath = (value: string) => {
  const normalized = path.resolve(value).replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized || '/';
};

export function resolveCanonicalGitRoot(directory: string): string {
  const resolved = path.resolve(directory);
  let current = resolved;
  while (true) {
    const dotGit = path.join(current, '.git');
    try {
      const stat = fs.lstatSync(dotGit);
      if (stat.isDirectory()) return normalizeDirPath(current);
      if (stat.isFile()) {
        const content = fs.readFileSync(dotGit, 'utf8');
        const match = /^gitdir:\s*(.+)$/im.exec(content);
        if (match?.[1]) {
          const gitDir = path.resolve(current, match[1].trim());
          try {
            const commonRel = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
            if (commonRel) {
              return normalizeDirPath(path.dirname(path.resolve(gitDir, commonRel)));
            }
          } catch {
            // Standalone gitdir pointer (for example a submodule) without commondir.
          }
          return normalizeDirPath(current);
        }
      }
    } catch {
      // No .git entry at this level; walk up.
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return normalizeDirPath(resolved);
}

type PageCursorOrder = 'asc' | 'desc';

interface DecodedPageCursor {
  readonly order: PageCursorOrder;
  readonly anchorId?: string;
  readonly offset: number;
}

const PAGE_CURSOR_PREFIX = 'bc1.';

function encodePageCursor(order: PageCursorOrder, anchorId: string | undefined, offset: number): string {
  const payload = JSON.stringify({
    o: order,
    ...(anchorId ? { id: anchorId } : {}),
    n: offset,
  });
  return `${PAGE_CURSOR_PREFIX}${Buffer.from(payload, 'utf8').toString('base64url')}`;
}

function decodePageCursor(raw: string | null, fallbackOrder: PageCursorOrder): DecodedPageCursor {
  if (!raw) return { order: fallbackOrder, offset: 0 };
  if (raw.startsWith(PAGE_CURSOR_PREFIX)) {
    try {
      const parsed = JSON.parse(Buffer.from(raw.slice(PAGE_CURSOR_PREFIX.length), 'base64url').toString('utf8')) as {
        o?: unknown;
        id?: unknown;
        n?: unknown;
      };
      const order: PageCursorOrder = parsed.o === 'asc' || parsed.o === 'desc' ? parsed.o : fallbackOrder;
      const offset = typeof parsed.n === 'number' && Number.isFinite(parsed.n) && parsed.n >= 0 ? Math.floor(parsed.n) : 0;
      const anchorId = typeof parsed.id === 'string' && parsed.id.length > 0 ? parsed.id : undefined;
      return { order, anchorId, offset };
    } catch {
      return { order: fallbackOrder, offset: 0 };
    }
  }
  const numeric = Number(raw);
  return {
    order: fallbackOrder,
    offset: Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : 0,
  };
}

function paginateOrdered<T extends { id: string }>(
  items: T[],
  limit: number,
  cursor: DecodedPageCursor,
): { data: T[]; nextCursor: string | null } {
  let start = cursor.offset;
  if (cursor.anchorId) {
    const anchorIndex = items.findIndex((item) => item.id === cursor.anchorId);
    if (anchorIndex >= 0) start = anchorIndex + 1;
  }
  const data = items.slice(start, start + limit);
  const nextOffset = start + data.length;
  const nextCursor = nextOffset < items.length && data.length > 0
    ? encodePageCursor(cursor.order, data.at(-1)?.id, nextOffset)
    : null;
  return { data, nextCursor };
}

const projectIdFor = (directory: string) =>
  `prj_${crypto.createHash('sha256').update(directory).digest('hex').slice(0, 16)}`;

export function createBuiltinEngine(options: BuiltinEngineOptions) {
  const { db, bus, instanceId, version, directory: defaultDirectory, catalog = {} } = options;
  const active = new Map<string, ActiveTurn>();
  const queued = new Map<string, BuiltinMessage[]>();
  const diffs = new Map<string, Array<Record<string, unknown>>>();
  let closed = false;

  db.exec(`
    CREATE TABLE IF NOT EXISTS builtin_sessions (
      id TEXT PRIMARY KEY, updated INTEGER NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS builtin_messages (
      position INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
      UNIQUE(session_id, id)
    );
    CREATE TABLE IF NOT EXISTS builtin_credentials (
      id TEXT PRIMARY KEY, integration_id TEXT NOT NULL, label TEXT NOT NULL, value TEXT NOT NULL,
      active INTEGER NOT NULL, created INTEGER NOT NULL
    );
  `);

  const publish = (input: Omit<PublishEventInput, 'instanceId'>) =>
    Effect.runPromise(bus.publish({ ...input, instanceId }));

  const publishSession = (type: string, session: BuiltinSessionInfo, properties: Record<string, unknown> = {}) =>
    publish({
      type,
      sessionId: session.id,
      directory: session.location.directory,
      properties: { sessionID: session.id, info: session, ...properties },
    });

  const getSession = (id: string): BuiltinSessionInfo | null => {
    const row = db.prepare('SELECT data FROM builtin_sessions WHERE id = ?').get<{ data: string }>(id);
    return row ? (JSON.parse(row.data) as BuiltinSessionInfo) : null;
  };

  const saveSession = (session: BuiltinSessionInfo) => {
    session.time.updated = Date.now();
    db.prepare(
      'INSERT INTO builtin_sessions (id, updated, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated = excluded.updated, data = excluded.data',
    ).run(session.id, session.time.updated, JSON.stringify(session));
  };

  const listSessions = (): BuiltinSessionInfo[] =>
    db
      .prepare('SELECT data FROM builtin_sessions ORDER BY updated DESC, rowid DESC')
      .all<{ data: string }>()
      .map((row) => JSON.parse(row.data) as BuiltinSessionInfo);

  const listMessages = (sessionId: string): BuiltinMessage[] =>
    db
      .prepare('SELECT data FROM builtin_messages WHERE session_id = ? ORDER BY position ASC')
      .all<{ data: string }>(sessionId)
      .map((row) => JSON.parse(row.data) as BuiltinMessage);

  const hydrateSession = async (
    sessionId: string,
    existing: BuiltinSessionInfo | null = null,
  ): Promise<BuiltinSessionInfo | null> => {
    if (!options.historyReader) return existing;
    const found = await options.historyReader.readSession(sessionId);
    if (!found) return existing;
    if (!existing) {
      db.prepare(
        'INSERT OR IGNORE INTO builtin_sessions (id, updated, data) VALUES (?, ?, ?)',
      ).run(found.id, found.time.updated, JSON.stringify(found));
      return getSession(sessionId) ?? found;
    }
    if ((found.time?.updated ?? 0) > (existing.time?.updated ?? 0)) {
      const merged: BuiltinSessionInfo = {
        ...existing,
        ...found,
        title: found.title || existing.title,
        time: { ...existing.time, ...found.time },
      };
      db.prepare('UPDATE builtin_sessions SET updated = ?, data = ? WHERE id = ?').run(
        merged.time.updated,
        JSON.stringify(merged),
        merged.id,
      );
      return merged;
    }
    return existing;
  };

  /**
   * Pure read-through for historical OpenCode 2 messages: never duplicates gigabytes of
   * read-only transcripts into `opencode-builtin.sqlite` when background indexers or users
   * browse historical sessions. New turns still persist into `builtin_messages`.
   */
  const listMessagesWithHistory = async (sessionId: string): Promise<BuiltinMessage[]> => {
    const local = listMessages(sessionId);
    if (!options.historyReader) return local;
    const historical = await options.historyReader.readMessages(sessionId);
    if (historical.length === 0) return local;
    if (local.length === 0) return historical;
    const byId = new Map<string, BuiltinMessage>();
    for (const msg of historical) byId.set(msg.id, msg);
    for (const msg of local) byId.set(msg.id, msg);
    return [...byId.values()].sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0));
  };

  const saveMessage = async (session: BuiltinSessionInfo, message: BuiltinMessage) => {
    // A session deleted mid-turn must not be resurrected by late writes.
    if (!getSession(session.id)) return;
    db.prepare(
      'INSERT INTO builtin_messages (session_id, id, data) VALUES (?, ?, ?) ON CONFLICT(session_id, id) DO UPDATE SET data = excluded.data',
    ).run(session.id, message.id, JSON.stringify(message));
    await publish({
      type: 'message.updated',
      sessionId: session.id,
      directory: session.location.directory,
      properties: { sessionID: session.id, message },
    });
  };

  const createSession = async (input: Record<string, unknown>): Promise<BuiltinSessionInfo> => {
    const location = isRecord(input.location) ? input.location : {};
    const directory =
      (typeof location.directory === 'string' && location.directory) ||
      (typeof input.directory === 'string' && input.directory) ||
      defaultDirectory;
    const now = Date.now();
    const canonicalRoot = resolveCanonicalGitRoot(directory);
    const projectID =
      typeof input.projectID === 'string' && input.projectID.trim()
        ? input.projectID.trim()
        : projectIdFor(canonicalRoot);
    const session: BuiltinSessionInfo = {
      id: typeof input.id === 'string' && input.id ? input.id : newId('ses'),
      ...(typeof input.parentID === 'string' ? { parentID: input.parentID } : {}),
      projectID,
      ...(typeof input.agent === 'string' ? { agent: input.agent } : {}),
      ...(isRecord(input.model) ? { model: input.model as BuiltinSessionInfo['model'] } : {}),
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: now, updated: now },
      ...(typeof input.title === 'string' ? { title: input.title } : {}),
      ...(isRecord(input.metadata) ? { metadata: input.metadata } : {}),
      location: { directory },
    };
    saveSession(session);
    await publishSession('session.created', session);
    return session;
  };

  const runTurn = async (sessionId: string, prompt: BuiltinMessage, turn: ActiveTurn) => {
    const session = getSession(sessionId);
    if (!session) return;
    const { signal } = turn.controller;
    const assistant: BuiltinMessage = {
      id: newId('msg'),
      type: 'assistant',
      time: { created: Date.now() },
      agent: session.agent ?? 'build',
      ...(session.model ? { model: session.model } : {}),
      content: [],
    };
    const scope = { sessionId, directory: session.location.directory };
    // Context starts at the latest successful compaction summary; the transcript itself is kept.
    const transcript = await listMessagesWithHistory(sessionId);
    const summary = transcript.findLastIndex((item) => item.type === 'assistant' && item.metadata?.compaction === true);
    const history = transcript.slice(Math.max(0, summary));
    if (!history.some((item) => item.id === prompt.id)) history.push(prompt);
    await publish({ ...scope, type: 'turn.started', properties: { sessionID: sessionId, messageID: assistant.id } });
    if (turn.compaction) {
      await publish({ ...scope, type: 'session.compaction.started', properties: { sessionID: sessionId, reason: 'manual' } });
    }
    await publish({ ...scope, type: 'session.status', properties: { sessionID: sessionId, status: { type: 'running' } } });

    let outcome: NonNullable<BuiltinSessionInfo['outcome']> = 'succeeded';
    const aborted = new Promise<never>((_, reject) => {
      const fail = () => reject(new Error('Turn interrupted'));
      if (signal.aborted) fail();
      else signal.addEventListener('abort', fail, { once: true });
    });
    try {
      const executor = options.turnExecutor;
      if (!executor) {
        throw Object.assign(new Error('No model executor is configured for the built-in runtime'), {
          type: 'MODEL_EXECUTOR_UNAVAILABLE',
        });
      }
      await Promise.race([
        aborted,
        executor({
          session,
          history,
          prompt,
          signal,
          emitText: async (delta) => {
            if (signal.aborted) return;
            const text = (assistant.content?.[0]?.text ?? '') + delta;
            assistant.content = [{ type: 'text', text }];
            await publish({
              ...scope,
              type: 'message.part.delta',
              properties: { sessionID: sessionId, messageID: assistant.id, delta },
            });
          },
          ask: async (kind, payload) => {
            const requestId = newId(kind === 'question' ? 'frm' : 'per');
            const reply = new Promise<Record<string, unknown>>((resolve) =>
              turn.requests.set(requestId, {
                id: requestId,
                sessionID: sessionId,
                directory: session.location.directory,
                kind,
                payload,
                createdAt: Date.now(),
                resolve,
              }),
            );
            await publish({
              ...scope,
              type: 'runtime.request.created',
              properties: { sessionID: sessionId, requestID: requestId, kind, payload },
            });
            return Promise.race([reply, aborted]);
          },
          takeSteering: () => turn.steering.splice(0),
          reportDiff: (next) => diffs.set(sessionId, next),
          ...(options.providerTransport ? { providerTransport: options.providerTransport } : {}),
        }),
      ]);
      if (signal.aborted) outcome = 'interrupted';
    } catch (error) {
      outcome = signal.aborted ? 'interrupted' : 'failed';
      if (outcome === 'failed') {
        const type = (error as { type?: unknown }).type;
        assistant.error = {
          type: typeof type === 'string' ? type : 'TURN_FAILED',
          message: error instanceof Error ? error.message : 'Turn failed',
        };
      }
    }

    if (closed) return;
    turn.requests.clear();
    assistant.time.completed = Date.now();
    if (turn.compaction && outcome === 'succeeded' && assistant.content?.length) assistant.metadata = { compaction: true };
    await saveMessage(session, assistant);
    const latest = getSession(sessionId);
    if (!latest) return;
    latest.outcome = outcome;
    latest.time.idle = Date.now();
    saveSession(latest);
    const type = outcome === 'succeeded' ? 'turn.completed' : outcome === 'failed' ? 'turn.failed' : 'turn.interrupted';
    if (turn.compaction) {
      await publish({
        ...scope,
        type: outcome === 'succeeded' ? 'session.compaction.ended' : 'session.compaction.failed',
        properties: {
          sessionID: sessionId,
          reason: 'manual',
          ...(assistant.error ? { error: assistant.error } : {}),
        },
      });
    }
    await publish({
      ...scope,
      type,
      properties: { sessionID: sessionId, messageID: assistant.id, ...(assistant.error ? { error: assistant.error } : {}) },
    });
    await publishSession('session.updated', latest);
  };

  const startTurn = (sessionId: string, prompt: BuiltinMessage, compaction = false) => {
    const turn: ActiveTurn = {
      controller: new AbortController(),
      steering: [],
      compaction,
      requests: new Map(),
      done: Promise.resolve(),
    };
    active.set(sessionId, turn);
    turn.done = runTurn(sessionId, prompt, turn)
      .catch(() => {})
      .finally(async () => {
        active.delete(sessionId);
        if (closed) return;
        const next = [...turn.steering, ...(queued.get(sessionId) ?? [])];
        const following = next.shift();
        queued.set(sessionId, next);
        const session = getSession(sessionId);
        if (following && session) {
          startTurn(sessionId, following);
        } else if (session) {
          await publish({
            sessionId,
            directory: session.location.directory,
            type: 'session.status',
            properties: { sessionID: sessionId, status: { type: 'idle' } },
          });
        }
      });
  };

  const prompt = async (session: BuiltinSessionInfo, body: Record<string, unknown>): Promise<Response> => {
    const content = promptContent(body);
    if (!content) return invalid('Prompt text is required');
    // Apply per-prompt model/agent/variant overrides when provided
    if (typeof body.agent === 'string' && body.agent) {
      session.agent = body.agent;
    }
    if (typeof body.providerID === 'string' && body.providerID && typeof body.modelID === 'string' && body.modelID) {
      session.model = {
        providerID: body.providerID,
        id: body.modelID,
        ...(typeof body.variant === 'string' && body.variant ? { variant: body.variant } : {}),
      };
    } else if (isRecord(body.model) && typeof body.model.providerID === 'string' && typeof body.model.id === 'string') {
      session.model = body.model as BuiltinSessionInfo['model'];
    }
    const id = [body.id, body.messageID].find((value): value is string => typeof value === 'string' && value !== '');
    const message: BuiltinMessage = {
      id: id ?? newId('msg'),
      type: 'user',
      time: { created: Date.now() },
      ...content,
      ...(isRecord(body.metadata) ? { metadata: body.metadata } : {}),
    };
    const delivery = body.delivery === 'queue' ? 'queue' : 'steer';
    const admitted = Response.json({
      data: { id: message.id, sessionID: session.id, type: 'user', delivery, time: message.time },
    });
    // A retried prompt id was already admitted; never run it twice.
    if (listMessages(session.id).some((item) => item.id === message.id)) return admitted;

    await saveMessage(session, message);
    saveSession(session);
    if (body.resume === false) return admitted;
    const turn = active.get(session.id);
    if (!turn) startTurn(session.id, message);
    // A compaction turn only summarizes, so new input waits for it.
    else if (delivery === 'steer' && !turn.compaction) turn.steering.push(message);
    else queued.set(session.id, [...(queued.get(session.id) ?? []), message]);
    return admitted;
  };

  const interrupt = async (sessionId: string): Promise<boolean> => {
    queued.delete(sessionId);
    const turn = active.get(sessionId);
    if (!turn) return false;
    turn.steering.length = 0;
    turn.controller.abort();
    await turn.done;
    return true;
  };

  const compact = async (session: BuiltinSessionInfo): Promise<Response> => {
    const busy = () => Response.json({ _tag: 'SessionBusyError', message: 'Session is running' }, { status: 409 });
    if (active.has(session.id)) return busy();
    if (!listMessages(session.id).length) return new Response(null, { status: 204 });
    if (!options.turnExecutor) {
      return Response.json(
        { _tag: 'ServiceUnavailableError', message: 'No model executor is configured for the built-in runtime' },
        { status: 503 },
      );
    }
    const message: BuiltinMessage = {
      id: newId('msg'),
      type: 'user',
      time: { created: Date.now() },
      text: COMPACTION_PROMPT,
      metadata: { compaction: true },
    };
    await saveMessage(session, message);
    // The write above yields, so another request may have started a turn meanwhile.
    if (active.has(session.id)) return busy();
    startTurn(session.id, message, true);
    return new Response(null, { status: 204 });
  };

  const listCredentials = () =>
    db
      .prepare('SELECT id, integration_id, label, value, active, created FROM builtin_credentials ORDER BY created, rowid')
      .all<{ id: string; integration_id: string; label: string; value: string; active: number; created: number }>()
      // Secrets are write-only over HTTP: only the credential type leaves the store.
      .map((row) => ({
        id: row.id,
        integrationID: row.integration_id,
        label: row.label,
        type: (JSON.parse(row.value) as { type?: unknown }).type,
        active: row.active === 1,
        time: { created: row.created },
      }));

  const handleCredential = async (request: Request, segments: string[]): Promise<Response | null> => {
    const [credentialId, ...rest] = segments;
    if (rest.length) return null;
    const method = request.method;
    const existing = credentialId ? listCredentials().find((item) => item.id === credentialId) : undefined;
    if (method === 'GET') {
      if (!credentialId) return Response.json({ data: listCredentials() });
      return existing ? Response.json({ data: existing }) : notFound('Credential not found');
    }
    if (method === 'DELETE') {
      if (!existing) return notFound('Credential not found');
      db.prepare('DELETE FROM builtin_credentials WHERE id = ?').run(existing.id);
      return new Response(null, { status: 204 });
    }
    if (method !== 'POST' && method !== 'PUT') return null;
    // A cross-origin page can send other content types without a preflight.
    if ((request.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase() !== 'application/json') {
      return invalid('Content-Type must be application/json');
    }
    const body = await readBody(request);
    if (!body) return invalid('Request body must be a JSON object');
    if (credentialId && !existing) return notFound('Credential not found');
    const integrationID = typeof body.integrationID === 'string' && body.integrationID ? body.integrationID : existing?.integrationID;
    const value = isRecord(body.value) && typeof body.value.type === 'string' ? JSON.stringify(body.value) : null;
    if (!integrationID || (!value && !existing)) return invalid('integrationID and value are required');
    const id = existing?.id ?? newId('cred');
    const label = typeof body.label === 'string' ? body.label : (existing?.label ?? integrationID);
    const activate = body.activate === true || (!existing && !listCredentials().some((item) => item.integrationID === integrationID));
    db.transaction(() => {
      if (activate) db.prepare('UPDATE builtin_credentials SET active = 0 WHERE integration_id = ?').run(integrationID);
      if (existing) {
        db.prepare('UPDATE builtin_credentials SET integration_id = ?, label = ?, active = ? WHERE id = ?').run(
          integrationID, label, activate || existing.active ? 1 : 0, id,
        );
        if (value) db.prepare('UPDATE builtin_credentials SET value = ? WHERE id = ?').run(value, id);
      } else {
        db.prepare(
          'INSERT INTO builtin_credentials (id, integration_id, label, value, active, created) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(id, integrationID, label, value, activate ? 1 : 0, Date.now());
      }
    });
    return Response.json({ data: listCredentials().find((item) => item.id === id) });
  };

  const fork = async (source: BuiltinSessionInfo, before: string | undefined): Promise<Response> => {
    const messages = await listMessagesWithHistory(source.id);
    const boundary = before ? messages.findIndex((message) => message.id === before) : messages.length;
    if (boundary < 0) return notFound(`Message not found: ${before}`);
    const created = await createSession({
      title: source.title ? `${source.title} (fork)` : undefined,
      agent: source.agent,
      model: source.model,
      metadata: source.metadata,
      location: source.location,
    });
    created.fork = { sessionID: source.id, boundary: before ?? null };
    saveSession(created);
    for (const message of messages.slice(0, boundary)) await saveMessage(created, message);
    return Response.json({ data: created });
  };

  const deleteSession = async (session: BuiltinSessionInfo) => {
    await interrupt(session.id);
    db.transaction(() => {
      db.prepare('DELETE FROM builtin_messages WHERE session_id = ?').run(session.id);
      db.prepare('DELETE FROM builtin_sessions WHERE id = ?').run(session.id);
    });
    diffs.delete(session.id);
    await publishSession('session.deleted', session);
  };

  const readBody = async (request: Request): Promise<Record<string, unknown> | null> => {
    const text = await request.text();
    if (!text.trim()) return {};
    return guard(() => {
      const value: unknown = JSON.parse(text);
      return isRecord(value) ? value : null;
    }) ?? null;
  };

  const handleSession = async (request: Request, url: URL, segments: string[]): Promise<Response | null> => {
    const method = request.method;
    const [sessionId, action, ...rest] = segments;

    if (!sessionId) {
      if (method === 'GET') {
        const directory = url.searchParams.get('directory');
        const canonicalRequested = directory ? canonicalizeDir(directory) : null;
        const parentID = url.searchParams.get('parentID');
        const searchTerms = (url.searchParams.get('search') ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
        const limit = Math.max(1, Number(url.searchParams.get('limit')) || 50);
        const fallbackOrder: PageCursorOrder = url.searchParams.get('order') === 'asc' ? 'asc' : 'desc';
        const decodedCursor = decodePageCursor(url.searchParams.get('cursor'), fallbackOrder);
        const matched = listSessions().filter(
          (session) =>
            (!directory ||
              session.location.directory === directory ||
              canonicalizeDir(session.location.directory) === canonicalRequested) &&
            (!parentID || (parentID === 'null' ? !session.parentID : session.parentID === parentID)) &&
            (searchTerms.length === 0 || searchTerms.every((term) => (session.title ?? '').toLowerCase().includes(term))),
        );
        if (decodedCursor.order === 'asc') matched.reverse();
        const page = paginateOrdered(matched, limit, decodedCursor);
        return Response.json({
          data: page.data,
          cursor: { next: page.nextCursor },
        });
      }
      if (method !== 'POST') return null;
      const body = await readBody(request);
      if (!body) return invalid('Request body must be a JSON object');
      if (typeof body.id === 'string' && getSession(body.id)) return Response.json({ data: getSession(body.id) });
      return Response.json({ data: await createSession(body) });
    }

    if (sessionId === 'active' && !action && method === 'GET') {
      return Response.json({ data: Object.fromEntries([...active.keys()].map((id) => [id, { type: 'running' }])) });
    }

    const existingSession = getSession(sessionId);
    const session =
      !action && method === 'GET'
        ? await hydrateSession(sessionId, existingSession)
        : existingSession ?? (await hydrateSession(sessionId));
    if (!session) return notFound(`Session not found: ${sessionId}`);

    if (!action) {
      if (method === 'GET') return Response.json({ data: session });
      if (method === 'DELETE') {
        await deleteSession(session);
        return new Response(null, { status: 204 });
      }
      if (method !== 'PATCH') return null;
      const body = await readBody(request);
      if (!body) return invalid('Request body must be a JSON object');
      if (typeof body.title === 'string') session.title = body.title;
      if (isRecord(body.metadata)) session.metadata = body.metadata;
      if (body.archived === true) session.time.archived = Date.now();
      if (body.archived === false) delete session.time.archived;
      saveSession(session);
      await publishSession('session.updated', session);
      return new Response(null, { status: 204 });
    }

    const serializePendingRequest = (pending: PendingRequest) => ({
      ...pending.payload,
      id: pending.id,
      sessionID: pending.sessionID,
      time: { created: pending.createdAt },
    });

    const listPendingForSession = (kind: RuntimeRequestKind) => {
      const turn = active.get(sessionId);
      if (!turn) return [];
      const items: Record<string, unknown>[] = [];
      for (const pending of turn.requests.values()) {
        if (pending.kind === kind) items.push(serializePendingRequest(pending));
      }
      return items;
    };

    const listInbox = () => {
      const steering = (active.get(sessionId)?.steering ?? []).map((item) => ({
        id: item.id,
        sessionID: sessionId,
        text: item.text ?? '',
        delivery: 'steer' as const,
        time: item.time,
        ...(item.files ? { files: item.files } : {}),
      }));
      const waiting = (queued.get(sessionId) ?? []).map((item) => ({
        id: item.id,
        sessionID: sessionId,
        text: item.text ?? '',
        delivery: 'queue' as const,
        time: item.time,
        ...(item.files ? { files: item.files } : {}),
      }));
      return [...steering, ...waiting];
    };

    if (method === 'GET') {
      if (action === 'message') {
        const messages = await listMessagesWithHistory(sessionId);
        if (rest[0]) {
          const message = messages.find((item) => item.id === rest[0]);
          return message ? Response.json({ data: message }) : notFound(`Message not found: ${rest[0]}`);
        }
        const limit = Math.max(1, Number(url.searchParams.get('limit')) || 200);
        const fallbackOrder: PageCursorOrder = url.searchParams.get('order') === 'desc' ? 'desc' : 'asc';
        const decodedCursor = decodePageCursor(url.searchParams.get('cursor'), fallbackOrder);
        const ordered = decodedCursor.order === 'desc' ? messages.slice().reverse() : messages;
        const page = paginateOrdered(ordered, limit, decodedCursor);
        return Response.json({
          data: page.data,
          cursor: { next: page.nextCursor },
        });
      }
      if (action === 'diff') return Response.json({ data: diffs.get(sessionId) ?? [] });
      if (action === 'inbox') return Response.json({ data: listInbox() });
      if (action === 'form') {
        if (rest[0]) {
          const pending = active.get(sessionId)?.requests.get(rest[0]);
          return pending && pending.kind === 'question'
            ? Response.json({ data: serializePendingRequest(pending) })
            : notFound('Pending request not found');
        }
        return Response.json({ data: listPendingForSession('question') });
      }
      if (action === 'permission') return Response.json({ data: listPendingForSession('permission') });
      return null;
    }

    if (method === 'DELETE') {
      if (action === 'inbox' && rest[0]) {
        const inboxId = rest[0];
        const turn = active.get(sessionId);
        const steerIdx = turn ? turn.steering.findIndex((item) => item.id === inboxId) : -1;
        if (steerIdx >= 0 && turn) {
          turn.steering.splice(steerIdx, 1);
          return new Response(null, { status: 204 });
        }
        const waiting = queued.get(sessionId) ?? [];
        const queueIdx = waiting.findIndex((item) => item.id === inboxId);
        if (queueIdx >= 0) {
          waiting.splice(queueIdx, 1);
          queued.set(sessionId, waiting);
          return new Response(null, { status: 204 });
        }
        return notFound('Inbox item not found');
      }
      if (action === 'revert' && !rest[0]) {
        if (active.has(sessionId)) {
          return Response.json({ _tag: 'SessionBusyError', message: 'Session is running' }, { status: 409 });
        }
        delete session.revert;
        saveSession(session);
        await publishSession('session.updated', session);
        return new Response(null, { status: 204 });
      }
      return null;
    }

    if (method === 'PATCH') {
      if (action === 'inbox' && rest[0]) {
        const inboxId = rest[0];
        const body = await readBody(request);
        if (!body || (body.delivery !== 'steer' && body.delivery !== 'queue')) {
          return invalid('delivery must be steer or queue');
        }
        const turn = active.get(sessionId);
        const waiting = queued.get(sessionId) ?? [];
        const steerIdx = turn ? turn.steering.findIndex((item) => item.id === inboxId) : -1;
        const queueIdx = waiting.findIndex((item) => item.id === inboxId);
        if (steerIdx < 0 && queueIdx < 0) return notFound('Inbox item not found');
        if (body.delivery === 'steer' && queueIdx >= 0 && turn && !turn.compaction) {
          const [moved] = waiting.splice(queueIdx, 1);
          queued.set(sessionId, waiting);
          if (moved) turn.steering.push(moved);
        } else if (body.delivery === 'queue' && steerIdx >= 0 && turn) {
          const [moved] = turn.steering.splice(steerIdx, 1);
          if (moved) queued.set(sessionId, [moved, ...waiting]);
        }
        return new Response(null, { status: 204 });
      }
      return null;
    }

    if (method !== 'POST') return null;
    const body = await readBody(request);
    if (!body) return invalid('Request body must be a JSON object');

    switch (action) {
      case 'prompt':
        return prompt(session, body);
      case 'abort':
      case 'interrupt':
        return Response.json({ interrupted: await interrupt(sessionId) });
      case 'compact':
        return compact(session);
      case 'fork':
        return fork(session, typeof body.before === 'string' ? body.before : undefined);
      case 'move': {
        const rawDir = typeof body.directory === 'string' ? body.directory.trim() : '';
        if (!rawDir) return invalid('directory is required');
        const nextDir = path.resolve(session.location.directory, rawDir);
        const nextProjectId = projectIdFor(resolveCanonicalGitRoot(nextDir));
        session.location = { directory: nextDir };
        session.projectID = nextProjectId;
        session.time.updated = Date.now();
        saveSession(session);
        await publish({
          sessionId,
          directory: nextDir,
          type: 'session.moved',
          properties: { sessionID: sessionId, location: { directory: nextDir }, projectID: nextProjectId },
        });
        return new Response(null, { status: 204 });
      }
      case 'agent':
        if (typeof body.agent !== 'string') return invalid('agent is required');
        session.agent = body.agent;
        break;
      case 'model':
        if (!isRecord(body.model)) return invalid('model is required');
        session.model = body.model as BuiltinSessionInfo['model'];
        break;
      case 'permission':
      case 'form': {
        const isCancel = action === 'form' && rest[1] === 'cancel';
        const isReply = rest[1] === 'reply';
        const pending = isReply || isCancel ? active.get(sessionId)?.requests.get(rest[0] ?? '') : undefined;
        if (!pending) return notFound('Pending request not found');
        active.get(sessionId)?.requests.delete(rest[0]!);
        pending.resolve(isCancel ? { cancelled: true } : body);
        await publish({
          sessionId,
          directory: session.location.directory,
          type: 'runtime.request.resolved',
          properties: { sessionID: sessionId, requestID: rest[0] },
        });
        return new Response(null, { status: 204 });
      }
      case 'revert': {
        if (active.has(sessionId)) {
          return Response.json({ _tag: 'SessionBusyError', message: 'Session is running' }, { status: 409 });
        }
        if (rest[0] === 'stage') {
          const messageID = body.messageID;
          const allMessages = await listMessagesWithHistory(sessionId);
          if (typeof messageID !== 'string' || !allMessages.some((item) => item.id === messageID)) {
            return notFound('Message not found');
          }
          session.revert = { messageID };
        } else if (rest[0] === 'commit') {
          if (!session.revert) return invalid('No staged revert');
          db.prepare(
            `DELETE FROM builtin_messages WHERE session_id = ? AND position >=
             (SELECT position FROM builtin_messages WHERE session_id = ? AND id = ?)`,
          ).run(sessionId, sessionId, session.revert.messageID);
          delete session.revert;
        } else {
          return null;
        }
        break;
      }
      default:
        return null;
    }

    saveSession(session);
    await publishSession('session.updated', session);
    return new Response(null, { status: 204 });
  };

  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const requested =
      url.searchParams.get('location[directory]') || url.searchParams.get('directory') || defaultDirectory;
    const located = (data: unknown) => Response.json({ location: { directory: requested }, data });

    if (url.pathname === '/health' || url.pathname === '/api/health') {
      return Response.json({ healthy: true, version, engine: 'gateway-state' });
    }
    const segments = url.pathname.split('/').filter(Boolean);
    if (segments[0] !== 'api') return notFound('Not found');

    if (segments[1] === 'session') {
      return (await handleSession(request, url, segments.slice(2))) ?? notFound('Not found');
    }
    if (segments[1] === 'credential') {
      return (await handleCredential(request, segments.slice(2))) ?? notFound('Not found');
    }
    if (request.method === 'POST' && segments.slice(1).join('/') === 'location/reload') {
      return Response.json({ reloaded: true, directory: requested });
    }
    if (
      request.method === 'POST' &&
      (segments.slice(1).join('/') === 'websearch' || segments.slice(1).join('/') === 'websearch/query')
    ) {
      return located({ providerID: 'builtin', results: [] });
    }
    if (
      request.method === 'POST' &&
      segments[1] === 'experimental' &&
      segments[2] === 'session' &&
      segments[3] &&
      segments[4] === 'wait' &&
      segments.length === 5
    ) {
      const turn = active.get(segments[3]);
      if (turn) await turn.done.catch(() => {});
      return new Response(null, { status: 204 });
    }
    if (request.method !== 'GET') return notFound('Not found');

    const directoryFilter = url.searchParams.get('location[directory]') || url.searchParams.get('directory');
    const canonicalFilter = directoryFilter ? canonicalizeDir(directoryFilter) : null;
    const listAllPending = (kind: RuntimeRequestKind) => {
      const items: Record<string, unknown>[] = [];
      for (const turn of active.values()) {
        for (const pending of turn.requests.values()) {
          if (pending.kind !== kind) continue;
          if (canonicalFilter && canonicalizeDir(pending.directory) !== canonicalFilter) continue;
          items.push({
            ...pending.payload,
            id: pending.id,
            sessionID: pending.sessionID,
            time: { created: pending.createdAt },
          });
        }
      }
      return items;
    };

    if (segments[1] === 'sessions' && segments[2] && segments[3] === 'delivery' && segments.length === 4) {
      return Response.json({
        compactionRunning: active.get(segments[2])?.compaction === true,
        data: [],
      });
    }

    const activeCatalog = options.loadCatalog ? await options.loadCatalog() : catalog;
    switch (segments.slice(1).join('/')) {
      case 'info':
        // This engine has no scheduler of its own.
        return Response.json({ version, mode: 'builtin', automationsDisabled: true, ready: true });
      case 'location':
        return Response.json({
          directory: requested,
          project: { id: projectIdFor(resolveCanonicalGitRoot(requested)), canonical: resolveCanonicalGitRoot(requested) },
        });
      case 'permission/saved':
        return Response.json({ data: [] });
      case 'permission/request':
      case 'permission':
        return Response.json({ data: listAllPending('permission') });
      case 'form':
        return Response.json({ data: listAllPending('question') });
      case 'model':
        return located(catalogModels(activeCatalog));
      case 'project': {
        const canonicalCache = new Map<string, string>();
        const existsCache = new Map<string, boolean>();
        const canonicalFor = (dir: string) => {
          const hit = canonicalCache.get(dir);
          if (hit !== undefined) return hit;
          const next = resolveCanonicalGitRoot(dir);
          canonicalCache.set(dir, next);
          return next;
        };
        const exists = (dir: string) => {
          const hit = existsCache.get(dir);
          if (hit !== undefined) return hit;
          const ok = fs.existsSync(dir);
          existsCache.set(dir, ok);
          return ok;
        };
        const projects = new Map<string, { canonical: string; score: number }>();
        const recordProject = (id: string, dir: string) => {
          const canonical = canonicalFor(dir);
          const score = (exists(dir) ? 2 : 0) + (canonical !== normalizeDirPath(dir) ? 1 : 0);
          const prev = projects.get(id);
          if (!prev || score > prev.score) {
            projects.set(id, { canonical, score });
          }
        };
        for (const session of listSessions()) {
          const dir = session.location.directory;
          if (!dir) continue;
          const id = session.projectID || projectIdFor(canonicalFor(dir));
          recordProject(id, dir);
        }
        const defaultCanonical = canonicalFor(defaultDirectory);
        const defaultId = projectIdFor(defaultCanonical);
        if (!projects.has(defaultId)) {
          projects.set(defaultId, { canonical: defaultCanonical, score: 1 });
        }
        return Response.json(
          [...projects.entries()].map(([id, entry]) => ({ id, canonical: entry.canonical })),
        );
      }
      case 'agent':
        return located(activeCatalog.agents ?? []);
      case 'command':
        return located(activeCatalog.commands ?? []);
      case 'mcp':
        return located(activeCatalog.mcp ?? []);
      case 'provider':
        return located(activeCatalog.providers ?? []);
      case 'skill':
        return located(activeCatalog.skills ?? []);
      case 'reference':
        return located(activeCatalog.references ?? []);
      case 'websearch/provider':
      case 'websearch/providers':
        return located(activeCatalog.websearchProviders ?? []);
      case 'config':
        return Response.json(activeCatalog.config ?? {});
      case 'plugin':
        return located(activeCatalog.plugins ?? []);
      case 'plugin/gui': {
        const pluginId = url.searchParams.get('id');
        const bundle = pluginId ? activeCatalog.guiBundle?.(pluginId) : null;
        return bundle ? located(bundle) : notFound('GUI plugin not found');
      }
      default:
        return notFound('Not found');
    }
  };

  return {
    fetch,
    activeTurns: () => active.size,
    /** Interrupts running turns and records their outcome, for a restart that keeps the transcript. */
    drain: async () => {
      await Promise.all([...active.keys()].map(interrupt));
    },
    close: async () => {
      closed = true;
      queued.clear();
      const turns = [...active.values()];
      for (const turn of turns) turn.controller.abort();
      await Promise.all(turns.map((turn) => turn.done));
      options.historyReader?.close();
    },
  };
}

export type BuiltinEngine = ReturnType<typeof createBuiltinEngine>;
