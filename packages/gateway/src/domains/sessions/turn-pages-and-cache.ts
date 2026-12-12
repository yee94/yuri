import crypto from 'node:crypto';
import { clamp } from 'radashi';
import path from 'node:path';
import { Context, Effect, Layer, Stream } from 'effect';
import { GatewayConfig } from '../../core/config.ts';
import { CanonicalEventBus } from '../../core/event-bus.ts';
import type { GatewayRouter, RouteContext } from '../../core/router.ts';
import { SqliteManager, type SqliteDb } from '../../core/sqlite.ts';
import {
  isSettled, projectDiffEntry, projectDiffSummary, projectSessionMessage, projectSessionMessages,
  projectSlimRecord, slimRelayMessagePage, stripReasoning, stripReasoningFromMessagePage, type MessageRecord,
} from './message-projection.ts';
import { isVisibleSession } from './session-index.ts';
import {
  SessionUpstream, bodyRoute, canonical, hasPreviewProxyCredential, isNotFound, isPlainObject, json, noContent,
  openCodeClient, route, sha256, type Json, type SessionUpstreamService,
} from './shared.ts';

// ---------------------------------------------------------------------------
// Turn pages, anchor reconcile, changes
// ---------------------------------------------------------------------------

const HOST_CURSOR_PREFIX = 'oc1.';
const CONTINUATION_PREFIX = 'ocr2.';
const MAX_TOKEN_LENGTH = 8192;

export class TurnPageError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
  }
}
const pageFail = (code: string, status = 502): never => {
  throw new TurnPageError(code, status);
};

const isAuthoredUserTurn = ({ info, parts }: MessageRecord): boolean => {
  if (String(info.id).startsWith('yuri_asst_session_divider:') || String(info.id).startsWith('oc_asst_session_divider:')) return false;
  if ((info.clientRole ?? info.role) !== 'user') return false;
  if (!parts.length) return true;
  if (parts.some((part) => part?.type === 'subtask' || part?.type === 'compaction')) return false;
  return !parts.every((part) => part?.synthetic);
};

interface RawPage {
  /** Chronological old -> new, projected. */
  records: MessageRecord[];
  next: string | null;
  rawCount: number;
}

export interface TurnPageOptions {
  readonly upstream: SessionUpstreamService;
  readonly continuationSecret?: Buffer;
  readonly now?: () => number;
  readonly reconcilePageRecords?: number;
  readonly reconcilePageBytes?: number;
  readonly reconcileTotalPages?: number;
  readonly reconcileTotalBytes?: number;
}

const byteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

export const createTurnPages = (options: TurnPageOptions) => {
  const secret = options.continuationSecret ?? crypto.randomBytes(32);
  const now = options.now ?? Date.now;
  const pageRecords = options.reconcilePageRecords ?? 100;
  const pageBytes = options.reconcilePageBytes ?? 512 * 1024;
  const totalPages = options.reconcileTotalPages ?? 20;
  const totalBytes = options.reconcileTotalBytes ?? 5 * 1024 * 1024;

  const fetchPage = async (sessionID: string, before: string | null, limit: number, signal?: AbortSignal): Promise<RawPage> => {
    // Upstream rejects `order` together with `cursor`.
    const result = (await openCodeClient(options.upstream).message.list(
      { sessionID, limit, ...(before ? { cursor: before } : { order: 'desc' as const }) },
      { signal },
    )) as Json;
    if (!Array.isArray(result?.data)) pageFail('upstream');
    const next = result.cursor?.next;
    return {
      records: projectSessionMessages((result.data as unknown[]).slice().reverse()),
      next: typeof next === 'string' && next ? next : null,
      rawCount: result.data.length,
    };
  };

  const decodeCursor = (token: string): { before: string | null; boundaryID: string } => {
    try {
      const body = JSON.parse(Buffer.from(token.slice(HOST_CURSOR_PREFIX.length), 'base64url').toString('utf8')) as Json;
      if (body.v !== 1 || typeof body.boundaryID !== 'string' || !body.boundaryID
        || (body.before !== null && (typeof body.before !== 'string' || !body.before))) throw new Error();
      return { before: body.before, boundaryID: body.boundaryID };
    } catch {
      return pageFail('invalid_cursor', 400);
    }
  };

  const loadPage = async (input: {
    sessionID: string; turns?: number; scanLimit?: number; before?: string; signal?: AbortSignal;
  }) => {
    const turns = input.turns ?? 3;
    const scanLimit = input.scanLimit ?? 100;
    let before: string | null = null;
    let boundaryID: string | null = null;
    if (input.before) {
      if (input.before.length > MAX_TOKEN_LENGTH) pageFail('invalid_cursor', 400);
      if (input.before.startsWith(HOST_CURSOR_PREFIX)) ({ before, boundaryID } = decodeCursor(input.before));
      else if (/^msg_[A-Za-z0-9_]+$/.test(input.before)) {
        before = Buffer.from(JSON.stringify({ id: input.before, order: 'desc', direction: 'next' })).toString('base64url');
      } else before = input.before;
    }

    let accumulated: Array<{ record: MessageRecord; origin: string | null }> = [];
    const seen = new Set<string>();
    const requested = new Set<string>(before ? [before] : []);
    let exhausted = false;
    let scanned = 0;
    const boundaries = () => accumulated.filter((entry) => isAuthoredUserTurn(entry.record)).length;

    for (let pages = 0; ; pages += 1) {
      if (pages >= 50) pageFail('max_scan_pages', 413);
      const page: RawPage = await fetchPage(input.sessionID, before, scanLimit, input.signal);
      if (page.rawCount === 0) {
        if (page.next) pageFail('empty_page_with_cursor');
        if (boundaryID) pageFail('invalid_cursor', 400);
        exhausted = true;
        break;
      }
      if (page.records.some((record) => typeof record.info.id !== 'string' || !record.info.id)) pageFail('missing_id');
      if (page.next && requested.has(page.next)) pageFail('duplicate_cursor');
      scanned += page.rawCount;
      if (scanned > 5000) pageFail('max_scan_messages', 413);

      let records = page.records;
      if (boundaryID) {
        const index = records.findIndex((record) => record.info.id === boundaryID);
        if (index < 0) pageFail('invalid_cursor', 400);
        records = records.slice(0, index);
        boundaryID = null;
      }
      const fresh = records.filter((record) => !seen.has(record.info.id));
      for (const record of fresh) seen.add(record.info.id);
      accumulated = [...fresh.map((record) => ({ record, origin: before })), ...accumulated];

      // A full page without a cursor is a suspected truncation, not end of history.
      if (!page.next) {
        exhausted = page.rawCount < scanLimit;
        break;
      }
      if (boundaries() >= turns) break;
      before = page.next;
      requested.add(page.next);
    }

    let start = 0;
    let remaining = turns;
    for (let index = accumulated.length - 1; index >= 0; index -= 1) {
      if (!isAuthoredUserTurn(accumulated[index]!.record)) continue;
      remaining -= 1;
      if (remaining === 0) { start = index; break; }
    }
    const selected = accumulated.slice(start);
    const complete = exhausted && start === 0;
    const earliest = selected.find((entry) => isAuthoredUserTurn(entry.record));
    const cursor = complete || !earliest ? null : HOST_CURSOR_PREFIX + Buffer.from(
      JSON.stringify({ v: 1, before: earliest.origin, boundaryID: earliest.record.info.id }),
    ).toString('base64url');
    return {
      records: selected.map((entry) => entry.record),
      turnCount: selected.filter((entry) => isAuthoredUserTurn(entry.record)).length,
      cursor,
      complete,
    };
  };

  const sign = (payload: string) => crypto.createHmac('sha256', secret).update(payload).digest('base64url');

  const decodeContinuation = (token: string): Json => {
    const [payload = '', mac = ''] = token.slice(CONTINUATION_PREFIX.length).split('.');
    const expected = Buffer.from(sign(payload));
    const actual = Buffer.from(mac);
    if (!token.startsWith(CONTINUATION_PREFIX) || actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
      pageFail('invalid_continuation', 400);
    }
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Json;
    if (value.v !== 2 || value.exp < Math.floor(now() / 1000)) pageFail('invalid_continuation', 400);
    return value;
  };

  /** Gap from a stable anchor to the head, paged under per-page and per-round budgets. */
  const reconcile = async (input: {
    sessionID: string; directory?: string; anchor?: string; continuation?: string; signal?: AbortSignal;
  }) => {
    const runtime = sha256(options.upstream.apiBaseUrl() ?? 'local');
    const state = input.continuation ? decodeContinuation(input.continuation) : null;
    if (state && (state.runtime !== runtime || state.sessionID !== input.sessionID || state.directory !== (input.directory ?? null))) {
      pageFail('invalid_continuation', 400);
    }
    const anchor: string = state?.anchor ?? input.anchor!;
    let before: string | null = state?.scanBefore ?? null;
    let returnedThroughID: string | null = state?.returnedThroughID ?? null;
    let capturedHead: string | null = state?.capturedHead ?? null;
    let scannedRecords: number = state?.scannedRecords ?? 0;
    let scannedBytes: number = state?.scannedBytes ?? 0;
    const pagesEmitted: number = (state?.pagesEmitted ?? 0) + 1;

    let output: MessageRecord[] = [];
    let outputBytes = 0;
    let anchorFound = false;
    let complete = false;
    let resetRequired = false;
    let resumeBefore = before;
    const seenCursors = new Set<string>();

    for (let pages = 0; pages < 50; pages += 1) {
      const page: RawPage = await fetchPage(input.sessionID, before, 100, input.signal);
      if (page.rawCount === 0 && page.next) pageFail('empty_page_with_cursor');
      if (page.next && (page.next === before || seenCursors.has(page.next))) pageFail('duplicate_cursor');
      capturedHead ??= page.records.at(-1)?.info.id ?? null;
      let records = page.records;
      if (returnedThroughID) {
        const index = records.findIndex((record) => record.info.id === returnedThroughID);
        if (index >= 0) records = records.slice(0, index);
      }
      scannedRecords += page.rawCount;
      scannedBytes += byteLength(records);
      const anchorIndex = records.findIndex((record) => record.info.id === anchor);
      if (anchorIndex >= 0) records = records.slice(anchorIndex);

      // Emit newest-first so a budget cut resumes at `returnedThroughID`.
      let cut = records.length;
      while (cut > 0 && output.length < pageRecords) {
        const record = projectDiffSummary(records[cut - 1]!);
        const size = byteLength(record);
        if (output.length > 0 && outputBytes + size > pageBytes) break;
        output.unshift(record);
        outputBytes += size;
        cut -= 1;
      }
      if (cut > 0) {
        resumeBefore = before;
        returnedThroughID = output[0]!.info.id;
        anchorFound = false;
        break;
      }
      if (anchorIndex >= 0) {
        anchorFound = true;
        complete = true;
        break;
      }
      if (!page.next) {
        complete = true;
        resetRequired = true;
        break;
      }
      seenCursors.add(page.next);
      before = page.next;
      resumeBefore = before;
      returnedThroughID = output[0]?.info.id ?? returnedThroughID;
      if (output.length >= pageRecords || outputBytes >= pageBytes) break;
      if (scannedBytes >= totalBytes) break;
    }

    if (!complete && (pagesEmitted >= totalPages || scannedBytes >= totalBytes)) {
      complete = true;
      resetRequired = true;
    }
    let continuation: string | null = null;
    if (!complete) {
      const payload = Buffer.from(JSON.stringify({
        v: 2, runtime, directory: input.directory ?? null, sessionID: input.sessionID, anchor, capturedHead,
        scanBefore: resumeBefore, returnedThroughID, scannedRecords, scannedBytes, pagesEmitted,
        exp: Math.floor(now() / 1000) + 15 * 60,
      })).toString('base64url');
      continuation = `${CONTINUATION_PREFIX}${payload}.${sign(payload)}`;
    }
    let latestHead = capturedHead;
    if (complete && !resetRequired) {
      latestHead = (await fetchPage(input.sessionID, null, 1, input.signal)).records.at(-1)?.info.id ?? capturedHead;
    }
    return {
      records: resetRequired ? [] : output,
      anchorFound,
      capturedHeadMessageID: capturedHead,
      latestHeadMessageID: latestHead,
      continuation,
      complete,
      resetRequired,
      scannedRecords,
      responseBytes: resetRequired ? 0 : outputBytes,
    };
  };

  const exactMessage = async (sessionID: string, messageID: string, signal?: AbortSignal): Promise<MessageRecord | null> => {
    const raw = await openCodeClient(options.upstream).session.message.get({ sessionID, messageID }, { signal });
    const record = projectSessionMessage(raw);
    return record ? projectDiffSummary(record) : null;
  };

  /** L2 file list, or L3 single-file patch when `file` is given. */
  const changes = async (input: { sessionID: string; messageID: string; file?: string; signal?: AbortSignal }): Promise<Json> => {
    if (!input.file) {
      const record = await exactMessage(input.sessionID, input.messageID, input.signal);
      const diffs: unknown[] = record?.info.summary?.diffs ?? [];
      return { files: diffs.map(projectDiffEntry).filter(Boolean) };
    }
    const diffs = (await openCodeClient(options.upstream).session.diff(
      { sessionID: input.sessionID, from: input.messageID }, { signal: input.signal },
    )) as unknown;
    if (!Array.isArray(diffs)) pageFail('upstream');
    const diff = (diffs as Json[]).find((entry) => entry?.file === input.file);
    if (!diff) pageFail('change_not_found', 404);
    return { diff };
  };

  const forwardMessagePage = async (input: {
    sessionID: string;
    query: URLSearchParams;
    headers: Headers;
    signal?: AbortSignal;
    slim: boolean;
  }): Promise<Response> => {
    const base = options.upstream.apiBaseUrl() ?? 'http://opencode.internal';
    const target = new URL(`/api/session/${encodeURIComponent(input.sessionID)}/message`, base);
    const omitReasoning = input.query.get('includeReasoning') === 'false';
    for (const [key, value] of input.query) {
      if (key === 'slim' || key === 'includeReasoning') continue;
      target.searchParams.append(key, value);
    }
    const headers = new Headers();
    for (const [key, value] of input.headers) {
      const lower = key.toLowerCase();
      if (
        lower === 'host'
        || lower === 'connection'
        || lower === 'keep-alive'
        || lower === 'transfer-encoding'
        || lower === 'content-length'
        || lower === 'x-yuri-relay-connection'
      ) continue;
      headers.set(key, value);
    }
    const upstreamRes = await options.upstream.fetch(target.toString(), {
      method: 'GET',
      headers,
      signal: input.signal,
    });
    if ((!input.slim && !omitReasoning) || !upstreamRes.ok) return upstreamRes;
    const contentType = (upstreamRes.headers.get('content-type') ?? '').toLowerCase();
    if (contentType && !contentType.includes('json')) return upstreamRes;
    const rawText = await upstreamRes.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return new Response(rawText, { status: upstreamRes.status, headers: upstreamRes.headers });
    }
    const visible = omitReasoning ? stripReasoningFromMessagePage(parsed) : parsed;
    return json(input.slim ? slimRelayMessagePage(visible) : visible, upstreamRes.status);
  };

  return { loadPage, reconcile, exactMessage, changes, forwardMessagePage };
};

export type TurnPagesApi = ReturnType<typeof createTurnPages>;

// ---------------------------------------------------------------------------
// Transcript cache
// ---------------------------------------------------------------------------

export class TranscriptCacheValidationError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}
const invalid = (label: string): never => {
  throw new TranscriptCacheValidationError(`Invalid transcript cache ${label}`);
};

/** Only an explicit `.sqlite` path enables the cache; managed databases are never reused. */
export const resolveTranscriptCacheDbPath = (value: string | null | undefined, reserved: string[] = []): string | null => {
  if (!value?.trim()) return null;
  const resolved = path.resolve(value.trim());
  const name = path.basename(resolved).toLowerCase();
  if (path.extname(name) !== '.sqlite' || name === 'session-index.sqlite' || name === 'message-queue.sqlite') return null;
  return reserved.some((other) => path.resolve(other) === resolved) ? null : resolved;
};

interface Scope {
  transport: string;
  generation: number;
  directory: string;
  sessionID: string;
}

const rejectRemoteScope = (value: Json) => {
  let partition: unknown;
  try { partition = JSON.parse(value.transport || 'null'); } catch { /* ordinary runtime identities are not JSON */ }
  const remote = (Array.isArray(partition) && partition.length === 2 && partition.every((part) => typeof part === 'string'))
    || value.hostId || value.remoteHostId
    || /(?:\/api\/hosts\/|remote-host:|^remote:|^host:|^remote@)/.test(String(value.transport ?? ''))
    || String(value.directory ?? '').startsWith('yuri-remote-location:')
    || String(value.sessionID ?? '').startsWith('yuri-remote-session:');
  if (remote) {
    throw new TranscriptCacheValidationError(
      'Remote transcripts must remain on the remote Host or in client IndexedDB', 'remote_content_not_persistable');
  }
};

const text = (value: unknown, label: string): string => (typeof value === 'string' && value ? value : invalid(label));
const integer = (value: unknown, label: string): number => {
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof parsed === 'number' && Number.isInteger(parsed) ? parsed : invalid(label);
};

const parseGeneration = (value: unknown) => {
  if (!isPlainObject(value)) return invalid('scope');
  rejectRemoteScope(value);
  return { transport: text(value.transport, 'scope'), generation: integer(value.generation, 'scope') };
};
const parseDirectoryScope = (value: unknown) => ({ ...parseGeneration(value), directory: text((value as Json).directory, 'scope') });
const parseScope = (value: unknown): Scope => ({ ...parseDirectoryScope(value), sessionID: text((value as Json).sessionID, 'scope') });

const ASSISTANT_INDEX_CAP = 2048;
const capAssistantText = (value: string) =>
  value.length <= ASSISTANT_INDEX_CAP ? value : `${value.slice(0, 1024)}\n${value.slice(-1023)}`;

const searchableText = (info: Json, parts: Json[]): string => {
  const role = info.clientRole ?? info.role;
  if (role !== 'user' && role !== 'assistant') return '';
  const body = parts.filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text.trim()).filter(Boolean).join('\n');
  return role === 'assistant' ? capAssistantText(body) : body;
};

const snippetOf = (body: string, terms: string[]) => {
  if (body.length <= 160) return body;
  const at = body.toLowerCase().indexOf(terms[0]?.toLowerCase() ?? '');
  const start = Math.max(0, at - 40);
  return `${start ? '…' : ''}${body.slice(start, start + 160).trim()}${start + 160 < body.length ? '…' : ''}`;
};

/** Terms of 3+ code points narrow through trigram MATCH; substring checks keep AND semantics for short CJK terms. */
const ftsQuery = (terms: string[]) => terms.filter((term) => [...term].length >= 3)
  .map((term) => `"${term.replaceAll('"', '""')}"`).join(' AND ');

export const createTranscriptCache = (db: SqliteDb, now: () => number = Date.now) => {
  const key = 'transport, generation, directory, session_id, message_id';
  db.exec(`
    CREATE TABLE IF NOT EXISTS transcript_index (
      transport TEXT NOT NULL, generation INTEGER NOT NULL, directory TEXT NOT NULL, session_id TEXT NOT NULL,
      message_id TEXT NOT NULL, created_at INTEGER NOT NULL, content_hash TEXT NOT NULL,
      completeness TEXT NOT NULL CHECK(completeness IN ('slim', 'full')), byte_size INTEGER NOT NULL,
      last_accessed_at INTEGER NOT NULL, PRIMARY KEY (${key}));
    CREATE TABLE IF NOT EXISTS transcript_content (
      transport TEXT NOT NULL, generation INTEGER NOT NULL, directory TEXT NOT NULL, session_id TEXT NOT NULL,
      message_id TEXT NOT NULL, info_json TEXT NOT NULL, parts_json TEXT NOT NULL, PRIMARY KEY (${key}),
      FOREIGN KEY (${key}) REFERENCES transcript_index(${key}) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS transcript_index_lru ON transcript_index(last_accessed_at, created_at, message_id);
    CREATE TABLE IF NOT EXISTS transcript_search (
      id INTEGER PRIMARY KEY, transport TEXT NOT NULL, generation INTEGER NOT NULL, directory TEXT NOT NULL,
      session_id TEXT NOT NULL, message_id TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL,
      body TEXT NOT NULL, UNIQUE (${key}));
    CREATE VIRTUAL TABLE IF NOT EXISTS transcript_search_fts USING fts5(body, content='transcript_search', content_rowid='id', tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS transcript_search_ai AFTER INSERT ON transcript_search BEGIN
      INSERT INTO transcript_search_fts(rowid, body) VALUES (new.id, new.body); END;
    CREATE TRIGGER IF NOT EXISTS transcript_search_ad AFTER DELETE ON transcript_search BEGIN
      INSERT INTO transcript_search_fts(transcript_search_fts, rowid, body) VALUES ('delete', old.id, old.body); END;
  `);

  let last = 0;
  const clock = () => (last = Math.max(now(), last + 1));
  const identityWhere = 'transport = ? AND generation = ? AND directory = ? AND session_id = ? AND message_id = ?';
  const sessionWhere = 'transport = ? AND generation = ? AND directory = ? AND session_id = ?';
  const identity = (scope: Scope, messageID: string) =>
    [scope.transport, scope.generation, scope.directory, scope.sessionID, messageID];
  const select = `SELECT i.*, c.info_json, c.parts_json FROM transcript_index i JOIN transcript_content c USING (${key})`;

  const toRecord = (row: Json) => {
    const parts = JSON.parse(row.parts_json) as Json[];
    return {
      scope: { transport: row.transport, generation: row.generation, directory: row.directory, sessionID: row.session_id },
      messageID: row.message_id as string,
      info: JSON.parse(row.info_json) as Json,
      parts,
      partCompleteness: parts.map((part) => (part?.slim === true ? 'slim' : 'full')),
      completeness: row.completeness as 'slim' | 'full',
      contentHash: row.content_hash as string,
      byteSize: row.byte_size as number,
      lastAccessedAt: row.last_accessed_at as number,
      sortKey: { created: row.created_at as number, messageID: row.message_id as string },
    };
  };
  const read = (args: unknown[]) => db.prepare(`${select} WHERE i.transport = ? AND i.generation = ? AND i.directory = ?
    AND i.session_id = ? AND i.message_id = ?`).get<Json>(...args);

  const deleteWhere = (where: string, args: unknown[]) => db.transaction(() => {
    db.prepare(`DELETE FROM transcript_search ${where}`).run(...args);
    db.prepare(`DELETE FROM transcript_index ${where}`).run(...args);
  });

  return {
    readSession(input: unknown) {
      const scope = parseScope(input);
      const args = [scope.transport, scope.generation, scope.directory, scope.sessionID];
      db.prepare(`UPDATE transcript_index SET last_accessed_at = ? WHERE ${sessionWhere}`).run(clock(), ...args);
      const records = db.prepare(`${select} WHERE i.transport = ? AND i.generation = ? AND i.directory = ? AND i.session_id = ?
        ORDER BY i.created_at, i.message_id`).all<Json>(...args).map(toRecord);
      return { scope, records, byteSize: records.reduce((sum, record) => sum + record.byteSize, 0) };
    },
    readMessage(input: unknown, messageID: unknown) {
      const args = identity(parseScope(input), text(messageID, 'message ID'));
      db.prepare(`UPDATE transcript_index SET last_accessed_at = ? WHERE ${identityWhere}`).run(clock(), ...args);
      const row = read(args);
      return row ? toRecord(row) : undefined;
    },
    upsertSettled(input: unknown, info: unknown, parts: unknown) {
      const scope = parseScope(input);
      if (!isPlainObject(info) || !Array.isArray(parts)) return invalid('payload');
      const messageID = text(info.id, 'message ID');
      if (!isSettled(info)) return { status: 'skipped' as const, reason: 'not-settled' as const };
      const args = identity(scope, messageID);
      const completeness = parts.some((part) => part?.slim === true) ? 'slim' : 'full';
      const existing = read(args);
      if (existing?.completeness === 'full' && completeness === 'slim') {
        return { status: 'skipped' as const, reason: 'slim-downgrade' as const, record: toRecord(existing) };
      }
      const payload = canonical({ info, parts }) ?? invalid('payload');
      const hash = sha256(payload);
      if (existing?.content_hash === hash) {
        db.prepare(`UPDATE transcript_index SET last_accessed_at = ? WHERE ${identityWhere}`).run(clock(), ...args);
        return { status: 'skipped' as const, reason: 'unchanged' as const, record: toRecord(existing) };
      }
      const created = Number.isFinite(info.time?.created) ? info.time.created : 0;
      db.transaction(() => {
        db.prepare(`INSERT OR REPLACE INTO transcript_index(${key}, created_at, content_hash, completeness, byte_size, last_accessed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...args, created, hash, completeness, Buffer.byteLength(payload), clock());
        db.prepare(`INSERT OR REPLACE INTO transcript_content(${key}, info_json, parts_json) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(...args, JSON.stringify(info), JSON.stringify(parts));
        db.prepare(`DELETE FROM transcript_search WHERE ${identityWhere}`).run(...args);
        const body = searchableText(info, parts);
        if (body) {
          db.prepare(`INSERT INTO transcript_search(${key}, role, created_at, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(...args, info.clientRole ?? info.role, created, body);
        }
      });
      return { status: 'written' as const, record: toRecord(read(args)!) };
    },
    removeMessage(input: unknown, messageID: unknown) {
      deleteWhere(`WHERE ${identityWhere}`, identity(parseScope(input), text(messageID, 'message ID')));
    },
    clearSession(input: unknown) {
      const scope = parseScope(input);
      deleteWhere(`WHERE ${sessionWhere}`, [scope.transport, scope.generation, scope.directory, scope.sessionID]);
    },
    clearGeneration(input: unknown) {
      const { transport, generation } = parseGeneration(input);
      deleteWhere('WHERE transport = ? AND generation = ?', [transport, generation]);
    },
    clearAll() {
      deleteWhere('', []);
    },
    evictToBytes(maxBytes: unknown, protect: unknown = []) {
      if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || !Array.isArray(protect)) return invalid('payload');
      const budget = Math.max(0, maxBytes);
      const protectedKeys = new Set(protect.map((scope) => canonical(parseScope(scope))));
      let remainingBytes = db.prepare('SELECT COALESCE(SUM(byte_size), 0) AS total FROM transcript_index').get<{ total: number }>()!.total;
      let evicted = 0;
      let freedBytes = 0;
      for (const row of db.prepare('SELECT * FROM transcript_index ORDER BY last_accessed_at, created_at, message_id').all<Json>()) {
        if (remainingBytes <= budget) break;
        const scope = { transport: row.transport, generation: row.generation, directory: row.directory, sessionID: row.session_id };
        if (protectedKeys.has(canonical(scope))) continue;
        deleteWhere(`WHERE ${identityWhere}`, identity(scope, row.message_id));
        remainingBytes -= row.byte_size;
        freedBytes += row.byte_size;
        evicted += 1;
      }
      return { evicted, freedBytes, remainingBytes };
    },
    searchContent(input: unknown, query: unknown, limit?: unknown) {
      const scope = parseDirectoryScope(input);
      const terms = (typeof query === 'string' ? query : '').toLowerCase().split(/\s+/).filter(Boolean);
      if (!terms.length) return { hits: [] };
      const requested = limit === undefined || limit === '' ? 30 : integer(limit, 'limit');
      const conditions = ['transport = ?', 'generation = ?', 'directory = ?', ...terms.map(() => 'instr(lower(body), ?) > 0')];
      const args: unknown[] = [scope.transport, scope.generation, scope.directory, ...terms];
      const match = ftsQuery(terms);
      if (match) {
        conditions.push('id IN (SELECT rowid FROM transcript_search_fts WHERE transcript_search_fts MATCH ?)');
        args.push(match);
      }
      args.push(clamp(requested, 1, 50));
      const rows = db.prepare(`SELECT session_id, message_id, role, created_at, body FROM transcript_search
        WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC, message_id DESC LIMIT ?`).all<Json>(...args);
      return {
        hits: rows.map((row) => ({
          sessionID: row.session_id, messageID: row.message_id, role: row.role, createdAt: row.created_at,
          snippet: snippetOf(row.body, terms),
        })),
      };
    },
  };
};

export type TranscriptCacheApi = ReturnType<typeof createTranscriptCache>;

// ---------------------------------------------------------------------------
// Global content search
// ---------------------------------------------------------------------------

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const isIndexable = (session: Json) => !session.parentID && !session.hidden && isVisibleSession(session);

const searchProjection = (record: MessageRecord) => {
  const { info, parts } = record;
  const role = info.clientRole ?? info.role;
  if ((role !== 'user' && role !== 'assistant') || !isSettled(info)) return null;
  const body = parts.filter((part) => part.type === 'text' && !part.synthetic && !part.ignored && !part.slim)
    .map((part) => String(part.text ?? '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ''))
    .join('\n').trim();
  if (!body) return null;
  return {
    id: String(info.id), role: role as string, created: Number(info.time?.created) || 0,
    body: role === 'assistant' ? capAssistantText(body) : body,
  };
};

export const createContentSearch = (options: { db: SqliteDb; upstream: SessionUpstreamService; now?: () => number }) => {
  const { db, upstream } = options;
  const now = options.now ?? Date.now;
  db.exec(`
    CREATE TABLE IF NOT EXISTS search_session(runtime TEXT, id TEXT, directory TEXT, title TEXT, updated REAL, since REAL, indexed_at REAL, PRIMARY KEY(runtime,id));
    CREATE TABLE IF NOT EXISTS search_message(id INTEGER PRIMARY KEY, runtime TEXT, session TEXT, message TEXT, role TEXT, created REAL, body TEXT, UNIQUE(runtime,session,message));
    CREATE INDEX IF NOT EXISTS search_message_scope ON search_message(runtime,session);
    CREATE TABLE IF NOT EXISTS search_coverage(runtime TEXT PRIMARY KEY, started_at REAL NOT NULL, completed_at REAL, since REAL, verified_at REAL);
    CREATE TABLE IF NOT EXISTS search_dirty(runtime TEXT, id TEXT, revision INTEGER NOT NULL, PRIMARY KEY(runtime,id));
    CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(body, content='search_message', content_rowid='id', tokenize='trigram');
    CREATE TRIGGER IF NOT EXISTS search_insert AFTER INSERT ON search_message BEGIN
      INSERT INTO search_fts(rowid,body) VALUES(new.id,new.body); END;
    CREATE TRIGGER IF NOT EXISTS search_delete AFTER DELETE ON search_message BEGIN
      INSERT INTO search_fts(search_fts,rowid,body) VALUES('delete',old.id,old.body); END;
  `);
  const runtimeKey = () => sha256(upstream.apiBaseUrl()?.trim() || 'local-managed-opencode');

  let state = { phase: 'pending', total: 0, completed: 0, failed: 0, updatedAt: null as number | null };
  let flight: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const abort = new AbortController();

  const coverage = (runtime: string) => db.prepare(
    'SELECT started_at AS indexStartedAt, completed_at AS indexCompletedAt, since AS coveredSince, verified_at AS verifiedAt FROM search_coverage WHERE runtime=?',
  ).get<Json>(runtime) ?? { indexStartedAt: null, indexCompletedAt: null, coveredSince: null, verifiedAt: null };
  const pending = (runtime: string) =>
    db.prepare('SELECT id, revision FROM search_dirty WHERE runtime=?').all<{ id: string; revision: number }>(runtime);

  const removeSession = (runtime: string, id: string) => db.transaction(() => {
    db.prepare('DELETE FROM search_message WHERE runtime=? AND session=?').run(runtime, id);
    db.prepare('DELETE FROM search_session WHERE runtime=? AND id=?').run(runtime, id);
    db.prepare('DELETE FROM search_dirty WHERE runtime=? AND id=?').run(runtime, id);
  });

  const listProjectedMessages = async (sessionID: string, since: number) => {
    const client = openCodeClient(upstream);
    const projected: Array<NonNullable<ReturnType<typeof searchProjection>>> = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = (await client.message.list(
        { sessionID, limit: 100, ...(cursor ? { cursor } : { order: 'desc' as const }) }, { signal: abort.signal },
      )) as Json;
      if (!Array.isArray(page?.data)) throw new Error('Invalid global message page');
      const pageRecords = projectSessionMessages(page.data);
      for (let i = 0; i < pageRecords.length; i += 1) {
        const record = pageRecords[i]!;
        if (record.info.time?.created < since) continue;
        const item = searchProjection(record);
        if (item) projected.push(item);
      }
      cursor = typeof page.cursor?.next === 'string' ? page.cursor.next : undefined;
      if (cursor && seen.has(cursor)) throw new Error('Repeated message cursor');
      if (cursor) seen.add(cursor);
      if (page.data.length && page.data.every((record: Json) => Number(record.time?.created) < since)) break;
    } while (cursor);
    return projected;
  };

  const listCatalog = async (since: number) => {
    const client = openCodeClient(upstream);
    const sessions: Json[] = [];
    const excluded: string[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = (await client.session.list(
        { limit: 100, ...(cursor ? { cursor } : { order: 'desc' as const }) }, { signal: abort.signal },
      )) as Json;
      if (!Array.isArray(page?.data)) throw new Error('Invalid global session page');
      for (const session of page.data) {
        if (typeof session?.id !== 'string' || !Number.isFinite(session.time?.updated)) throw new Error('Invalid session checkpoint');
        if (!isIndexable(session)) excluded.push(session.id);
        else if (session.time.updated >= since) sessions.push(session);
      }
      cursor = typeof page.cursor?.next === 'string' ? page.cursor.next : undefined;
      if (cursor && seen.has(cursor)) throw new Error('Repeated session cursor');
      if (cursor) seen.add(cursor);
      if (page.data.some((session: Json) => session.time.updated < since)) return { sessions, excluded, exhausted: !cursor };
    } while (cursor);
    return { sessions, excluded, exhausted: true };
  };

  const indexSession = async (runtime: string, session: Json, since: number, revision?: number) => {
    const items = await listProjectedMessages(session.id, since);
    if (stopped || runtime !== runtimeKey()) return;
    // Projection and checkpoint commit together only after every page succeeded.
    db.transaction(() => {
      db.prepare('DELETE FROM search_message WHERE runtime=? AND session=?').run(runtime, session.id);
      const insert = db.prepare('INSERT OR REPLACE INTO search_message(runtime,session,message,role,created,body) VALUES(?,?,?,?,?,?)');
      for (let i = 0; i < items.length; i += 1) {
        const projected = items[i]!;
        insert.run(runtime, session.id, projected.id, projected.role, projected.created, projected.body);
      }
      db.prepare('INSERT OR REPLACE INTO search_session(runtime,id,directory,title,updated,since,indexed_at) VALUES(?,?,?,?,?,?,?)')
        .run(runtime, session.id, session.location?.directory ?? session.directory ?? '', session.title ?? '',
          session.time?.updated ?? 0, since, now());
      if (revision !== undefined) {
        db.prepare('DELETE FROM search_dirty WHERE runtime=? AND id=? AND revision=?').run(runtime, session.id, revision);
      }
    });
  };

  const pass = async (runtime: string, incremental: boolean, catchUp = false, singleWorker = false) => {
    const since = now() - RETENTION_MS;
    const durable = coverage(runtime);
    if (!incremental && durable.indexCompletedAt === null) {
      db.prepare('INSERT INTO search_coverage(runtime,started_at) VALUES(?,?) ON CONFLICT(runtime) DO NOTHING').run(runtime, now());
    }
    const dirty = new Map(pending(runtime).map((row) => [row.id, row.revision]));
    const scanCatalog = !incremental;
    const watermark = Number(durable.verifiedAt ?? durable.indexCompletedAt ?? 0);
    const catchUpSince = catchUp && durable.indexCompletedAt !== null && watermark > 0
      ? Math.max(since, watermark - 60_000)
      : null;
    if (!scanCatalog && catchUpSince === null && dirty.size === 0) {
      return;
    }
    const catalog = scanCatalog
      ? await listCatalog(since)
      : catchUpSince !== null
        ? await listCatalog(catchUpSince)
        : { sessions: [] as Json[], excluded: [] as string[], exhausted: false };
    for (const id of catalog.excluded) { removeSession(runtime, id); dirty.delete(id); }
    const listed = new Set(catalog.sessions.map((session) => session.id));
    // Dirty IDs outside the bounded catalog are classified directly.
    for (const id of dirty.keys()) {
      if (listed.has(id)) continue;
      try {
        const session = (await openCodeClient(upstream).session.get({ sessionID: id }, { signal: abort.signal })) as Json;
        if (isIndexable(session) && session.time?.updated >= since) catalog.sessions.push(session);
        else removeSession(runtime, id);
      } catch (error) {
        if (isNotFound(error)) removeSession(runtime, id);
        else state.failed += 1;
      }
    }
    state.total = catalog.sessions.length;
    const paced = incremental || singleWorker;
    let next = 0;
    const worker = async () => {
      while (!stopped && runtime === runtimeKey() && next < catalog.sessions.length) {
        const session = catalog.sessions[next++]!;
        const checkpoint = db.prepare('SELECT updated, since FROM search_session WHERE runtime=? AND id=?').get<Json>(runtime, session.id);
        if (!dirty.has(session.id) && checkpoint && checkpoint.updated === session.time?.updated && checkpoint.since <= since) {
          state.completed += 1;
          continue;
        }
        try {
          await indexSession(runtime, session, since, dirty.get(session.id));
          state.completed += 1;
        } catch {
          state.failed += 1;
        }
        if (paced && !stopped && next < catalog.sessions.length) {
          await new Promise<void>((resolve) => {
            const pace = setTimeout(resolve, 25);
            pace.unref?.();
          });
        }
      }
    };
    if (paced) {
      await worker();
    } else {
      await Promise.all([worker(), worker()]);
    }
    if (stopped || runtime !== runtimeKey()) return;
    db.transaction(() => {
      db.prepare('DELETE FROM search_message WHERE runtime=? AND created<?').run(runtime, since);
      db.prepare('UPDATE search_session SET since=MAX(since,?) WHERE runtime=?').run(since, runtime);
    });
    if (scanCatalog && catalog.exhausted) {
      const known = new Set(catalog.sessions.map((session) => session.id));
      for (const row of db.prepare('SELECT id FROM search_session WHERE runtime=?').all<{ id: string }>(runtime)) {
        if (!known.has(row.id)) removeSession(runtime, row.id);
      }
    }
    state.phase = state.failed ? 'partial' : 'ready';
    state.updatedAt = now();
    if (scanCatalog && !state.failed && !pending(runtime).length) {
      db.prepare('UPDATE search_coverage SET completed_at=COALESCE(completed_at,?), since=?, verified_at=? WHERE runtime=?')
        .run(now(), since, now(), runtime);
    } else if (catchUpSince !== null && !state.failed && !pending(runtime).length) {
      db.prepare('UPDATE search_coverage SET verified_at=? WHERE runtime=?').run(now(), runtime);
    }
  };

  /** Single flight: concurrent callers (including explicit resume) share the running pass. */
  const sync = ({ incremental = false, resume = false, catchUp = false, singleWorker = false } = {}): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (flight) {
      if (resume) state.phase = 'indexing';
      return flight;
    }
    state = { ...state, phase: resume || state.phase !== 'ready' ? 'indexing' : 'ready', completed: 0, failed: 0 };
    flight = pass(runtimeKey(), incremental, catchUp, singleWorker)
      .catch(() => { state.phase = 'error'; })
      .finally(() => { flight = null; });
    return flight;
  };

  let catchUpRetries = 0;
  let scheduledCatchUp = false;
  const schedule = (delay: number, { catchUp = false } = {}) => {
    if (stopped) return;
    if (catchUp) scheduledCatchUp = true;
    if (timer) return;
    timer = setTimeout(async () => {
      timer = undefined;
      const runCatchUp = scheduledCatchUp;
      scheduledCatchUp = false;
      await sync({ incremental: true, catchUp: runCatchUp });
      if (stopped) return;
      if (runCatchUp && state.phase === 'error' && catchUpRetries < 3) {
        catchUpRetries += 1;
        schedule(30_000, { catchUp: true });
      } else if (pending(runtimeKey()).length) {
        schedule(30_000);
      }
    }, delay);
    timer.unref?.();
  };

  const status = () => {
    const runtime = runtimeKey();
    const durable = coverage(runtime);
    return {
      runtime,
      ...state,
      since: now() - RETENTION_MS,
      ...durable,
      initializationRequired: durable.indexCompletedAt === null,
      ...db.prepare('SELECT COUNT(*) AS messages, COUNT(DISTINCT session) AS sessions, COALESCE(SUM(length(CAST(body AS BLOB))),0) AS textBytes FROM search_message WHERE runtime=?')
        .get<Json>(runtime),
    };
  };

  const search = (query: string, { limit = 30, directory }: { limit?: number; directory?: string } = {}) => {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const maxHits = clamp(limit, 1, 50);
    const runtime = runtimeKey();
    const runQuery = (extraWhere: string[], extraArgs: unknown[], remaining: number, excludeSessions: string[] = []): Array<Json & { snippet: string }> => {
      if (remaining <= 0) return [];
      const conditions = ['m.runtime=?', ...extraWhere];
      const args: unknown[] = [runtime, ...extraArgs];
      if (directory) { conditions.push('s.directory=?'); args.push(directory); }
      if (excludeSessions.length) {
        conditions.push(`m.session NOT IN (${excludeSessions.map(() => '?').join(',')})`);
        args.push(...excludeSessions);
      }
      args.push(remaining);
      return db.prepare(`WITH matches AS (
        SELECT m.id, ROW_NUMBER() OVER (PARTITION BY m.session ORDER BY m.created DESC, m.message DESC) AS position
        FROM search_message m JOIN search_session s ON s.runtime=m.runtime AND s.id=m.session
        WHERE ${conditions.join(' AND ')}
      ) SELECT m.session AS sessionID, m.message AS messageID, m.role, m.created AS createdAt, m.body, s.title, s.directory
        FROM matches JOIN search_message m ON m.id=matches.id JOIN search_session s ON s.runtime=m.runtime AND s.id=m.session
        WHERE matches.position=1 ORDER BY m.created DESC, m.message DESC, m.session DESC LIMIT ?`)
        .all<Json>(...args).map((row) => {
          const { body, ...hit } = row;
          return { ...hit, snippet: snippetOf(String(body ?? ''), terms) };
        });
    };

    const bodyConditions = terms.map(() => 'instr(lower(m.body),?)>0');
    const bodyArgs: unknown[] = [...terms];
    const match = ftsQuery(terms);
    if (match) {
      bodyConditions.push('m.id IN (SELECT rowid FROM search_fts WHERE search_fts MATCH ?)');
      bodyArgs.push(match);
    }
    const hits = runQuery(bodyConditions, bodyArgs, maxHits);
    if (terms.length > 1 && hits.length < maxHits) {
      const seen = hits.map((hit) => String(hit.sessionID));
      const crossConditions = terms.map(() => '(instr(lower(s.title),?)>0 OR instr(lower(m.body),?)>0)');
      const crossArgs: unknown[] = terms.flatMap((term) => [term, term]);
      const orTerms = terms.filter((term) => term.length >= 3);
      if (orTerms.length > 0) {
        const orMatch = orTerms.map((term) => `"${term.replace(/"/g, '""')}"`).join(' OR ');
        crossConditions.push(
          `(${orTerms.map(() => 'instr(lower(s.title),?)>0').join(' OR ')} OR m.id IN (SELECT rowid FROM search_fts WHERE search_fts MATCH ?))`,
        );
        crossArgs.push(...orTerms, orMatch);
      }
      hits.push(...runQuery(crossConditions, crossArgs, maxHits - hits.length, seen));
      hits.sort((a, b) => Number(b.createdAt) - Number(a.createdAt) || String(b.messageID).localeCompare(String(a.messageID)));
    }
    return hits;
  };

  const pendingDirtyIds = new Set<string>();
  let dirtyFlushTimer: ReturnType<typeof setTimeout> | undefined;
  const flushPendingDirty = (scheduleSync = true) => {
    if (dirtyFlushTimer !== undefined) {
      clearTimeout(dirtyFlushTimer);
      dirtyFlushTimer = undefined;
    }
    if (pendingDirtyIds.size === 0 || stopped) return;
    const ids = [...pendingDirtyIds];
    pendingDirtyIds.clear();
    const runtime = runtimeKey();
    db.transaction(() => {
      const stmt = db.prepare(
        'INSERT INTO search_dirty(runtime,id,revision) VALUES(?,?,1) ON CONFLICT(runtime,id) DO UPDATE SET revision=revision+1',
      );
      for (let i = 0; i < ids.length; i += 1) {
        stmt.run(runtime, ids[i]!);
      }
    });
    if (scheduleSync) schedule(5_000);
  };

  const markDirty = (sessionID: string) => {
    if (stopped) return;
    pendingDirtyIds.add(sessionID);
    if (dirtyFlushTimer === undefined) {
      dirtyFlushTimer = setTimeout(flushPendingDirty, 2_000);
      dirtyFlushTimer.unref?.();
    }
  };

  return {
    sync,
    search,
    status,
    start: () => {
      const runtime = runtimeKey();
      const durable = coverage(runtime);
      if (durable.indexCompletedAt !== null) {
        schedule(5_000, { catchUp: true });
      } else if (pending(runtime).length > 0) {
        schedule(5_000);
      }
    },
    markDirty,
    renameSession: (sessionID: string, title: string) => {
      if (stopped || !title) return;
      const runtime = runtimeKey();
      const changes = db.prepare('UPDATE search_session SET title=? WHERE runtime=? AND id=?').run(title, runtime, sessionID).changes;
      if (changes === 0) markDirty(sessionID);
    },
    removeSession: (sessionID: string) => {
      pendingDirtyIds.delete(sessionID);
      removeSession(runtimeKey(), sessionID);
    },
    stop: async () => {
      try {
        flushPendingDirty(false);
      } catch {
        // Best-effort durable flush before shutdown.
      }
      stopped = true;
      clearTimeout(timer);
      clearTimeout(dirtyFlushTimer);
      dirtyFlushTimer = undefined;
      pendingDirtyIds.clear();
      abort.abort();
      await flight;
    },
  };
};

const CONTENT_SEARCH_SETTLED_EVENTS = new Set([
  'session.deleted',
  'session.renamed',
  'turn.completed',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.idle',
]);

export type ContentSearchApi = ReturnType<typeof createContentSearch>;

export interface TranscriptDomain {
  readonly turnPages: TurnPagesApi;
  /** null unless `config.transcriptCacheDbPath` is set to a valid path. */
  readonly transcriptCache: TranscriptCacheApi | null;
  readonly contentSearch: ContentSearchApi;
}

export class TranscriptService extends Context.Service<TranscriptService, TranscriptDomain>()(
  '@yuriai/gateway/sessions/TranscriptService',
) {}

export const TranscriptServiceLive = Layer.effect(
  TranscriptService,
  Effect.gen(function* () {
    const config = yield* GatewayConfig;
    const sqlite = yield* SqliteManager;
    const bus = yield* CanonicalEventBus;
    const upstream = yield* SessionUpstream;
    const cachePath = resolveTranscriptCacheDbPath(config.transcriptCacheDbPath, [
      config.sessionIndexDbPath, config.messageQueueDbPath, config.contentSearchDbPath,
    ]);
    const transcriptCache = cachePath ? createTranscriptCache(yield* sqlite.open(cachePath)) : null;
    const contentSearch = createContentSearch({ db: yield* sqlite.open(config.contentSearchDbPath), upstream });
    const handleSearchEvent = (event: { readonly targetHostId?: string; readonly sessionId?: string; readonly type: string; readonly properties?: Record<string, unknown> }) => {
      // Remote Host fanout never enters the local index.
      if (event.targetHostId || !event.sessionId) return;
      const baseType = event.type.includes('.') ? event.type.replace(/\.\d+$/, '') : event.type;
      if (!CONTENT_SEARCH_SETTLED_EVENTS.has(baseType)) return;
      if (baseType === 'session.deleted') contentSearch.removeSession(event.sessionId);
      else if (baseType === 'session.renamed') contentSearch.renameSession(event.sessionId, String(event.properties?.title ?? ''));
      else contentSearch.markDirty(event.sessionId);
    };
    if (bus.onEvent) {
      const unsubscribe = bus.onEvent(handleSearchEvent);
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    } else {
      yield* Effect.forkScoped(bus.subscribe().pipe(
        Stream.runForEach((event) => Effect.sync(() => handleSearchEvent(event))),
      ));
    }
    contentSearch.start();
    yield* Effect.addFinalizer(() => Effect.promise(() => contentSearch.stop()));
    return { turnPages: createTurnPages({ upstream }), transcriptCache, contentSearch };
  }),
);

const boundedID = (value: string | undefined | null) => typeof value === 'string' && value.length > 0 && value.length <= 512;

export const registerTranscriptRoutes = (router: GatewayRouter, domain: TranscriptDomain) => {
  const { turnPages, transcriptCache, contentSearch } = domain;
  const signalFor = (ctx: RouteContext) => AbortSignal.any([ctx.request.signal, AbortSignal.timeout(45_000)]);
  const upstreamFailure = (ctx: RouteContext, error: unknown) => {
    if (error instanceof TurnPageError) return json({ error: error.code, code: error.code }, error.status);
    if (ctx.request.signal.aborted) return json({ error: 'aborted' }, 499);
    if (isNotFound(error)) return json({ error: 'not found', code: 'not_found' }, 404);
    if ((error as Json)?._tag === 'InvalidRequestError') return json({ error: 'invalid message', code: 'invalid_message' }, 400);
    return json({ error: 'upstream' }, 502);
  };
  const withReasoning = <T extends MessageRecord>(ctx: RouteContext, records: T[]) =>
    ctx.query.get('includeReasoning') === 'false' ? records.map(stripReasoning) : records;

  router.get('/api/yuri/sessions/:id/messages/reconcile', route(async (ctx) => {
    const anchor = ctx.query.get('anchor') || undefined;
    const continuation = ctx.query.get('continuation') || undefined;
    if (Boolean(anchor) === Boolean(continuation) || (anchor && !boundedID(anchor))
      || (continuation && continuation.length > MAX_TOKEN_LENGTH)) {
      return json({ error: 'invalid reconcile params' }, 400);
    }
    try {
      const result = await turnPages.reconcile({
        sessionID: ctx.params.id!, directory: ctx.query.get('directory') || undefined, anchor, continuation, signal: signalFor(ctx),
      });
      return json({ ...result, records: withReasoning(ctx, result.records) });
    } catch (error) {
      return upstreamFailure(ctx, error);
    }
  }));

  router.get('/api/yuri/sessions/:id/messages', route(async (ctx) => {
    const number = (name: string, min: number, max: number) => {
      const raw = ctx.query.get(name);
      if (raw === null || raw === '') return undefined;
      const value = Number(raw);
      return Number.isInteger(value) && value >= min && value <= max ? value : null;
    };
    const turns = number('turns', 1, 10);
    const scanLimit = number('scanLimit', 10, 200);
    if (turns === null || scanLimit === null) return json({ error: 'invalid turns or scanLimit' }, 400);
    try {
      const page = await turnPages.loadPage({
        sessionID: ctx.params.id!, turns, scanLimit, before: ctx.query.get('before') || undefined, signal: signalFor(ctx),
      });
      return json({ ...page, records: withReasoning(ctx, page.records.map(projectSlimRecord)), partsProjection: 'slim-v1' });
    } catch (error) {
      return upstreamFailure(ctx, error);
    }
  }));

  router.get('/api/session/:id/message', route(async (ctx) => {
    if (!boundedID(ctx.params.id)) return json({ error: 'invalid session', code: 'invalid_session' }, 400);
    const slimParam = ctx.query.get('slim');
    const projectionHeader = (ctx.headers.get('x-yuri-message-projection') || '').trim().toLowerCase();
    const headerRequestsSlim = projectionHeader === 'compact-tool-output-v1' || projectionHeader === 'slim';
    const slim = slimParam === '1'
      || (slimParam !== '0' && (ctx.headers.has('x-yuri-relay-connection') || headerRequestsSlim));
    try {
      return await turnPages.forwardMessagePage({
        sessionID: ctx.params.id!,
        query: ctx.query,
        headers: ctx.headers,
        signal: signalFor(ctx),
        slim,
      });
    } catch (error) {
      return upstreamFailure(ctx, error);
    }
  }));

  router.get('/api/session/:id/message/:messageID', route(async (ctx) => {
    if (!boundedID(ctx.params.id) || !boundedID(ctx.params.messageID)) return json({ error: 'invalid message', code: 'invalid_message' }, 400);
    try {
      const record = await turnPages.exactMessage(ctx.params.id!, ctx.params.messageID!, signalFor(ctx));
      return record ? json(withReasoning(ctx, [record])[0]) : json({ error: 'not found', code: 'not_found' }, 404);
    } catch (error) {
      return upstreamFailure(ctx, error);
    }
  }));

  router.get('/api/yuri/sessions/:id/changes', route(async (ctx) => {
    const messageID = ctx.query.get('messageID');
    const file = ctx.query.get('file') || undefined;
    if (!boundedID(messageID)) return json({ error: 'invalid message', code: 'invalid_message' }, 400);
    if (file && (file.length > 4096 || /[\u0000-\u001f]/.test(file))) return json({ error: 'invalid file', code: 'invalid_file' }, 400);
    try {
      return json(await turnPages.changes({ sessionID: ctx.params.id!, messageID: messageID!, file, signal: signalFor(ctx) }));
    } catch (error) {
      return upstreamFailure(ctx, error);
    }
  }));

  // Transcript cache. Message bodies are never logged.
  const prefix = '/api/yuri/transcript-cache';
  const cached = (method: 'get' | 'put' | 'post' | 'delete', suffix: string,
    handler: (cache: TranscriptCacheApi, ctx: RouteContext, body: Json) => Response) => {
    router[method](`${prefix}${suffix}`, bodyRoute((ctx, body) => {
      if (hasPreviewProxyCredential(ctx)) return json({ error: 'Forbidden' }, 403);
      if (ctx.query.get('hostId') || body.hostId || body.scope?.hostId || ctx.headers.get('x-yuri-remote-host')) {
        return json({ code: 'remote_content_not_persistable', error: 'Remote content cannot be cached on the Hub' }, 403);
      }
      if (!transcriptCache) return json({ error: 'Transcript cache is unavailable for this runtime' }, 501);
      try {
        return handler(transcriptCache, ctx, body);
      } catch (error) {
        if (error instanceof TranscriptCacheValidationError) {
          return json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, error.code ? 403 : 400);
        }
        return json({ error: 'Transcript cache request failed' }, 500);
      }
    }, 72 * 1024 * 1024));
  };
  const query = (ctx: RouteContext): Json => Object.fromEntries(ctx.query);
  cached('get', '/search', (cache, ctx) => json({ available: true, ...cache.searchContent(query(ctx), ctx.query.get('q') ?? '', ctx.query.get('limit') ?? undefined) }));
  cached('post', '/search', (cache, _ctx, body) => json({ available: true, ...cache.searchContent(body.scope ?? body, body.q ?? body.query, body.limit) }));
  cached('get', '/session', (cache, ctx) => {
    const result = cache.readSession(query(ctx));
    return json({ available: true, ...result, records: withReasoning(ctx, result.records) });
  });
  cached('get', '/message', (cache, ctx) => {
    const record = cache.readMessage(query(ctx), ctx.query.get('messageID'));
    return record ? json({ available: true, record: withReasoning(ctx, [record])[0] }) : json({ error: 'message_not_found' }, 404);
  });
  cached('put', '/message', (cache, _ctx, body) => json(cache.upsertSettled(body.scope ?? body, body.info, body.parts)));
  cached('delete', '/message', (cache, _ctx, body) => { cache.removeMessage(body.scope ?? body, body.messageID); return noContent(); });
  cached('delete', '/session', (cache, _ctx, body) => { cache.clearSession(body.scope ?? body); return noContent(); });
  cached('delete', '/generation', (cache, _ctx, body) => { cache.clearGeneration(body); return noContent(); });
  cached('delete', '/all', (cache) => { cache.clearAll(); return noContent(); });
  cached('post', '/clear', (cache) => { cache.clearAll(); return noContent(); });
  cached('post', '/evict', (cache, _ctx, body) => json(cache.evictToBytes(body.maxBytes, body.protect)));

  // Content search
  router.post('/api/yuri/content-search/resume', route((ctx) => {
    if (hasPreviewProxyCredential(ctx) || ctx.auth?.method === 'url-token') return json({ error: 'Forbidden' }, 403);
    const origin = ctx.headers.get('origin');
    if (ctx.auth?.method === 'cookie'
      && (ctx.headers.get('sec-fetch-site') === 'cross-site' || (origin && origin !== ctx.url.origin))) {
      return json({ error: 'origin_forbidden' }, 403);
    }
    void contentSearch.sync({ resume: true });
    return Response.json({ index: contentSearch.status() }, { status: 202, headers: { 'Cache-Control': 'no-store' } });
  }));
  router.get('/api/yuri/content-search', route((ctx) => {
    if (hasPreviewProxyCredential(ctx)) return json({ error: 'Forbidden' }, 403);
    const directory = ctx.query.get('directory') ?? undefined;
    if (ctx.query.get('hostId') || ctx.headers.get('x-yuri-remote-host') || directory?.startsWith('yuri-remote-location:')) {
      return json({ code: 'remote_scope_forbidden', error: 'Use the Host-scoped content search API' }, 403);
    }
    const q = ctx.query.get('q') ?? '';
    const limit = ctx.query.has('limit') ? Number(ctx.query.get('limit')) : 30;
    if (q.length > 500 || !Number.isInteger(limit) || limit < 1 || limit > 50) return json({ error: 'Invalid content search query' }, 400);
    try {
      const hits = contentSearch.search(q, { limit, directory });
      const index = contentSearch.status();
      if (q.trim().length > 0 && index.initializationRequired) {
        void contentSearch.sync({ incremental: false, singleWorker: true });
      }
      return json({ hits, index: contentSearch.status() });
    } catch {
      return json({ error: 'Global content search failed' }, 500);
    }
  }));
};
