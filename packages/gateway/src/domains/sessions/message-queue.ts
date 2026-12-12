import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Context, Effect, Fiber, Layer, Stream } from 'effect';
import { GatewayConfig } from '../../core/config.ts';
import { trimTrailingSlashes } from '../../core/values.ts';
import { CanonicalEventBus, type CanonicalEventBusService } from '../../core/event-bus.ts';
import type { CanonicalEvent } from '../../core/types.ts';
import type { GatewayRouter, RouteContext } from '../../core/router.ts';
import { SqliteManager, type SqliteDb } from '../../core/sqlite.ts';
import { SessionUpstream, bodyRoute, canonical, isPlainObject, json, route, sha256, type Json } from './shared.ts';

const MB = 1024 * 1024;
export const QUEUE_LIMITS = {
  content: 200_000,
  scopes: 128,
  itemsPerScope: 128,
  items: 2_048,
  scopePage: 8,
  attachments: 64,
  attachmentBytes: 25 * MB,
  itemAttachmentBytes: 50 * MB,
  admissionBytes: 70 * MB,
  receiptRetentionMs: 30 * 24 * 60 * 60 * 1000,
  receiptsPerRuntime: 16_384,
} as const;

const SCHEMA_VERSION = 5;
const MAX_DELIVERY_PARTS = 129;
const MAX_PATH = 4_096;
const HASH = /^[a-f0-9]{64}$/;

export class MessageQueueError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
const fail = (code: string): never => {
  throw new MessageQueueError(code);
};
const check = (condition: unknown, code = 'validation_error') => {
  if (!condition) fail(code);
};

const isString = (value: unknown, max = 512): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const onlyKeys = (value: unknown, keys: string): value is Json =>
  isPlainObject(value) && Object.keys(value).every((key) => keys.split(' ').includes(key));
const normalizeDirectory = (value: unknown): string | null => {
  if (typeof value !== 'string' || !value.trim() || value.startsWith('yuri-remote-location:')) return null;
  const normalized = trimTrailingSlashes(value.trim());
  return normalized.length <= MAX_PATH ? normalized : null;
};
const parse = (value: unknown): any => (typeof value === 'string' ? JSON.parse(value) : undefined);
const encode = (value: unknown) => (value === undefined ? null : JSON.stringify(value));
const marks = (values: unknown[]) => values.map(() => '?').join(',');

const runtimeKeyFor = (apiBaseUrl: string | null) => {
  if (!apiBaseUrl?.trim()) return sha256('local-managed-opencode');
  try {
    const url = new URL(apiBaseUrl);
    url.hash = '';
    url.search = '';
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    return sha256(`url:${url.toString().replace(/\/+$/, '')}`);
  } catch {
    return sha256(`url:${apiBaseUrl.trim().replace(/\/+$/, '') || 'default'}`);
  }
};

export const validDeliveryParts = (parts: unknown, allowAttachmentRefs = false): parts is Json[] =>
  Array.isArray(parts) && parts.length > 0 && parts.length <= MAX_DELIVERY_PARTS
  && parts.filter((part) => part?.type === 'file').length <= QUEUE_LIMITS.attachments
  && Buffer.byteLength(JSON.stringify(parts), 'utf8') <= QUEUE_LIMITS.admissionBytes
  && parts.every((part) => {
    if (part?.type === 'text') {
      return onlyKeys(part, 'type text synthetic') && typeof part.text === 'string' && part.text.length <= QUEUE_LIMITS.content
        && (part.synthetic === undefined || typeof part.synthetic === 'boolean');
    }
    if (part?.type !== 'file' || !isString(part.mime) || (part.filename !== undefined && !isString(part.filename))) return false;
    if (!onlyKeys(part, allowAttachmentRefs ? 'type mime attachmentID filename sha256 size url' : 'type mime url filename')) return false;
    return (allowAttachmentRefs && isString(part.attachmentID)) || isString(part.url, QUEUE_LIMITS.admissionBytes);
  });

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const SCHEMA_V5 = `
  CREATE TABLE queue_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE queue_runtime (runtime_key TEXT PRIMARY KEY, authority TEXT NOT NULL CHECK(authority IN ('shadow','active','paused')) DEFAULT 'shadow', generation INTEGER NOT NULL DEFAULT 0 CHECK(generation >= 0), updated_at INTEGER NOT NULL, activation_epoch INTEGER NOT NULL DEFAULT 0, activated_at INTEGER, manifest_hash TEXT, protocol INTEGER NOT NULL DEFAULT 4);
  CREATE TABLE worktree_lifecycle (runtime_key TEXT NOT NULL, directory TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','deleting','deleted')), deletion_token TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (runtime_key, directory));
  CREATE TABLE worktree_order (runtime_key TEXT NOT NULL, project_directory TEXT NOT NULL, ordered_paths TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0), updated_at INTEGER NOT NULL, PRIMARY KEY(runtime_key, project_directory));
  CREATE TABLE queue_scope (scope_id TEXT PRIMARY KEY, runtime_key TEXT NOT NULL, directory TEXT NOT NULL, session_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0), worktree_state TEXT NOT NULL CHECK(worktree_state IN ('active','deleting','deleted')), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(runtime_key, directory, session_id));
  CREATE TABLE queue_item (queue_item_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE, scope_id TEXT NOT NULL REFERENCES queue_scope(scope_id) ON DELETE CASCADE, content TEXT NOT NULL CHECK(length(content) <= 200000), composer_document TEXT, send_config TEXT, position INTEGER NOT NULL CHECK(position >= 0), status TEXT NOT NULL CHECK(status IN ('queued','sending','retrying','reconciling','unresolved','failed')), row_version INTEGER NOT NULL DEFAULT 1 CHECK(row_version > 0), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, due_at INTEGER NOT NULL DEFAULT 0, reconciliation_due_at INTEGER, dispatch_generation INTEGER, attachment_issues TEXT NOT NULL DEFAULT '[]', last_error_code TEXT, completed_at INTEGER, delivery_target TEXT NOT NULL DEFAULT '{"kind":"primary"}', manual_dispatch_requested INTEGER NOT NULL DEFAULT 0 CHECK(manual_dispatch_requested IN (0,1)));
  CREATE TABLE queue_attempt (queue_item_id TEXT PRIMARY KEY REFERENCES queue_item(queue_item_id) ON DELETE CASCADE, message_id TEXT NOT NULL UNIQUE, attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count >= 0), lease_owner TEXT, lease_token TEXT, lease_expires_at INTEGER, reconciliation_state TEXT, reconciled_at INTEGER, last_error_code TEXT, lease_generation INTEGER, fence_generation INTEGER, last_attempt_at INTEGER, reconciliation_started_at INTEGER, reconciliation_deadline_at INTEGER, reconciliation_checks INTEGER NOT NULL DEFAULT 0, reconciliation_next_check_at INTEGER, reconciliation_unavailable_checks INTEGER NOT NULL DEFAULT 0, edit_reservation_token TEXT, edit_reservation_owner TEXT, edit_reservation_expires_at INTEGER, edit_reservation_generation INTEGER);
  CREATE TABLE queue_attempt_history (attempt_id TEXT PRIMARY KEY, queue_item_id TEXT NOT NULL, operation_id TEXT NOT NULL, message_id TEXT NOT NULL, attempt_number INTEGER NOT NULL, lease_owner TEXT NOT NULL, lease_token TEXT NOT NULL, fence_generation INTEGER NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, outcome TEXT, error_code TEXT, UNIQUE(queue_item_id, attempt_number), UNIQUE(message_id));
  CREATE TABLE queue_completion (operation_id TEXT PRIMARY KEY, message_id TEXT NOT NULL UNIQUE, queue_item_id TEXT NOT NULL, runtime_key TEXT, source TEXT, attempt_number INTEGER, completed_at INTEGER NOT NULL, completion_json TEXT NOT NULL);
  CREATE TABLE operation_receipt (runtime_key TEXT NOT NULL, request_id TEXT NOT NULL, operation_type TEXT NOT NULL, payload_hash TEXT NOT NULL, response_json TEXT NOT NULL, committed_revision INTEGER NOT NULL CHECK(committed_revision >= 0), created_at INTEGER NOT NULL, PRIMARY KEY (runtime_key, request_id));
  CREATE TABLE attachment_upload (upload_id TEXT PRIMARY KEY, runtime_key TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('staging','ready','expired')), upload_token TEXT NOT NULL UNIQUE, object_hash TEXT, storage_key TEXT, size_bytes INTEGER, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL, ready_at INTEGER);
  CREATE TABLE attachment_object (object_hash TEXT PRIMARY KEY, storage_key TEXT NOT NULL, size_bytes INTEGER NOT NULL, created_at INTEGER NOT NULL, last_referenced_at INTEGER NOT NULL);
  CREATE TABLE queue_attachment (queue_item_id TEXT NOT NULL REFERENCES queue_item(queue_item_id) ON DELETE CASCADE, ordinal INTEGER NOT NULL, upload_id TEXT REFERENCES attachment_upload(upload_id), object_hash TEXT REFERENCES attachment_object(object_hash), locator_kind TEXT NOT NULL CHECK(locator_kind IN ('upload','server_path')), locator_value TEXT, name TEXT, media_type TEXT, size_bytes INTEGER, attachment_id TEXT, occurrence_ref_id TEXT, filename TEXT, mime_type TEXT, source TEXT, locator TEXT, PRIMARY KEY(queue_item_id, ordinal));
  CREATE TABLE queue_import (import_id TEXT PRIMARY KEY, runtime_key TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('activation','late')), client_id TEXT NOT NULL, snapshot_hash TEXT NOT NULL, item_count INTEGER NOT NULL CHECK(item_count >= 0), protocol INTEGER NOT NULL CHECK(protocol = 4), expected_generation INTEGER NOT NULL CHECK(expected_generation >= 0), state TEXT NOT NULL CHECK(state IN ('staging','sealed','committed','abandoned','expired')), manifest_hash TEXT, created_at INTEGER NOT NULL, sealed_at INTEGER, committed_at INTEGER, expires_at INTEGER NOT NULL, commit_generation INTEGER, commit_activation_epoch INTEGER, commit_added INTEGER, commit_manifest_hash TEXT, commit_revision INTEGER);
  CREATE TABLE queue_import_item (import_id TEXT NOT NULL REFERENCES queue_import(import_id) ON DELETE CASCADE, scope_ordinal INTEGER NOT NULL CHECK(scope_ordinal >= 0), item_ordinal INTEGER NOT NULL CHECK(item_ordinal >= 0), queue_item_id TEXT NOT NULL, operation_id TEXT NOT NULL, message_id TEXT NOT NULL, payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL, PRIMARY KEY(import_id,scope_ordinal,item_ordinal), UNIQUE(import_id,queue_item_id), UNIQUE(import_id,operation_id), UNIQUE(import_id,message_id));
  CREATE INDEX queue_item_scope_position ON queue_item(scope_id, position, queue_item_id);
  CREATE INDEX queue_scope_runtime_directory ON queue_scope(runtime_key, directory);
  CREATE INDEX queue_item_claim_due ON queue_item(status, due_at, scope_id, position);
  CREATE INDEX queue_item_reconcile_due ON queue_item(status, reconciliation_due_at);
  CREATE INDEX queue_attempt_history_item ON queue_attempt_history(queue_item_id, attempt_number);
  CREATE INDEX queue_attachment_object ON queue_attachment(object_hash);
  CREATE INDEX attachment_upload_runtime_expiry ON attachment_upload(runtime_key, state, expires_at);
  CREATE INDEX queue_import_runtime_state_expiry ON queue_import(runtime_key,state,expires_at);
  CREATE INDEX queue_import_item_identity ON queue_import_item(queue_item_id,operation_id,message_id);
  CREATE UNIQUE INDEX queue_import_active_snapshot_unique ON queue_import(runtime_key,kind,client_id,snapshot_hash) WHERE state IN ('staging','sealed','committed');
  INSERT INTO queue_meta(key,value) VALUES ('schema_version','${SCHEMA_VERSION}'),('global_revision','0');
`;

/** Fresh databases are created at v5; anything else that is not v5 fails without being touched. */
export const initializeMessageQueueSchema = (db: SqliteDb): void => {
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA synchronous = FULL');
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>().map((row) => row.name);
  if (!tables.includes('queue_meta')) {
    if (tables.some((name) => name.startsWith('queue_') || name.startsWith('worktree_'))) fail('message_queue_invalid_schema');
    db.transaction(() => db.exec(SCHEMA_V5));
    return;
  }
  const version = Number(db.prepare("SELECT value FROM queue_meta WHERE key = 'schema_version'").get<{ value: string }>()?.value);
  if (version !== SCHEMA_VERSION) fail('message_queue_unsupported_schema');
};

// ---------------------------------------------------------------------------
// Attachment store (content addressed)
// ---------------------------------------------------------------------------

export const createAttachmentStore = (rootDir: string) => {
  const root = path.resolve(rootDir);
  const objectPath = (storageKey: string) => path.join(root, 'objects', storageKey.slice(0, 2), storageKey);

  const regularFile = async (file: string) => {
    const stat = await fsp.lstat(file).catch(() => fail('attachment_unavailable'));
    check(stat.isFile() && !stat.isSymbolicLink(), 'attachment_unavailable');
    return stat;
  };

  const write = async (input: {
    uploadID: string; stream: AsyncIterable<Uint8Array> | null; expectedSize: number; expectedSha256?: string;
  }) => {
    check(/^[a-z0-9][a-z0-9_-]{0,127}$/.test(input.uploadID));
    check(isCount(input.expectedSize));
    check(input.expectedSize <= QUEUE_LIMITS.attachmentBytes, 'attachment_store_max_bytes');
    check(input.expectedSha256 === undefined || HASH.test(input.expectedSha256));
    const staging = path.join(root, 'staging');
    await fsp.mkdir(staging, { recursive: true, mode: 0o700 });
    const temporary = path.join(staging, `${input.uploadID}.part`);
    const handle = await fsp.open(temporary, 'wx', 0o600).catch(() => fail('attachment_store_upload_exists'));
    try {
      const hash = crypto.createHash('sha256');
      let size = 0;
      for await (const chunk of input.stream ?? []) {
        size += chunk.byteLength;
        check(size <= QUEUE_LIMITS.attachmentBytes, 'attachment_store_max_bytes');
        hash.update(chunk);
        await handle.write(chunk);
      }
      check(size === input.expectedSize, 'attachment_store_size_mismatch');
      const storageKey = hash.digest('hex');
      check(!input.expectedSha256 || storageKey === input.expectedSha256, 'attachment_store_hash_mismatch');
      await handle.sync();
      await fsp.mkdir(path.dirname(objectPath(storageKey)), { recursive: true, mode: 0o700 });
      await fsp.rename(temporary, objectPath(storageKey));
      return { storageKey, size };
    } finally {
      await handle.close();
      await fsp.rm(temporary, { force: true });
    }
  };

  const open = async (storageKey: string) => {
    check(HASH.test(storageKey), 'attachment_unavailable');
    const stat = await regularFile(objectPath(storageKey));
    return { file: objectPath(storageKey), size: stat.size };
  };

  return {
    write,
    open,
    /** Turns a queued attachment into an upstream file part. */
    async materialize(attachment: Json) {
      const mime: string = attachment.mimeType;
      if (attachment.locator.kind === 'server-path') {
        await regularFile(attachment.locator.path);
        return { type: 'file', mime, filename: attachment.filename, url: pathToFileURL(attachment.locator.path).toString() };
      }
      const { file } = await open(attachment.locator.storageKey);
      return { type: 'file', mime, filename: attachment.filename, url: `data:${mime};base64,${(await fsp.readFile(file)).toString('base64')}` };
    },
    remove: (storageKey: string) => fsp.rm(objectPath(storageKey), { force: true }),
  };
};

export type AttachmentStore = ReturnType<typeof createAttachmentStore>;

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** Assistant domain port. Without it, assistant targets fail with `stale_target`. */
export interface AssistantDeliveryPort {
  readonly captureQueueDeliveryTarget: (input: { assistantID: string; scope: Json; item: Json }) => Json;
  readonly sendWithCapturedConfig?: (input: { deliveryTarget: Json; messageID: string; parts: Json[] }) => Promise<Json>;
}

interface LeaseRef {
  readonly queueItemID: string;
  readonly leaseToken: string;
  readonly fenceGeneration: number;
}

type DeliveryResult = { ok: boolean; status?: number };

/** Host callbacks for one dispatch cycle. */
export interface DispatchCycleDeps {
  /** Delivers a primary item (`item` carries sessionID, directory, parts and sendConfig). */
  readonly deliverPrompt: (message: { item: Json; messageID: string }) => Promise<DeliveryResult>;
  /** Defaults to the assistant delivery port's `sendWithCapturedConfig`. */
  readonly deliverAssistant?: (input: { deliveryTarget: Json; messageID: string; parts: Json[] }) => Promise<Json>;
  /** Busy sessions are skipped unless the user asked to send now. */
  readonly isSessionBusy?: (sessionID: string) => boolean | Promise<boolean>;
  /** Upstream lookup for reconciliation; without it only events can confirm before the item turns `unresolved`. */
  readonly findMessage?: (message: { item: Json; messageID: string }) => Promise<boolean>;
  readonly materialize?: (item: Json) => Promise<Json[]>;
  readonly createMessageID?: () => string;
  readonly owner?: string;
}

const DISPATCH_CONCURRENCY = 4;

let messageSequence = 0;
/** Time-ascending like upstream ids, so a dispatched message sorts after earlier ones. */
const createAscendingMessageID = () => {
  messageSequence = (messageSequence + 1) % 0x1000;
  const time = (BigInt(Date.now()) * 0x1000n + BigInt(messageSequence)) & 0xffffffffffffn;
  return `msg_${time.toString(16).padStart(12, '0')}${crypto.randomBytes(7).toString('hex')}`;
};

export interface MessageQueueOptions {
  readonly db: SqliteDb;
  readonly apiBaseUrl?: () => string | null;
  readonly now?: () => number;
  readonly isServerPathAllowed?: (realpath: string) => boolean;
  readonly onRevision?: (revision: number) => void;
  readonly maxReceiptsPerRuntime?: number;
  readonly attachments?: AttachmentStore;
}

export const createMessageQueueService = (options: MessageQueueOptions) => {
  const { db } = options;
  initializeMessageQueueSchema(db);
  const now = () => Math.trunc((options.now ?? Date.now)());
  const runtimeKey = () => runtimeKeyFor(options.apiBaseUrl?.() ?? null);
  const maxReceipts = options.maxReceiptsPerRuntime ?? QUEUE_LIMITS.receiptsPerRuntime;
  let assistants: AssistantDeliveryPort | null = null;

  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args);
  const one = (sql: string, ...args: unknown[]) => db.prepare(sql).get<Json>(...args);
  const many = (sql: string, ...args: unknown[]) => db.prepare(sql).all<Json>(...args);
  const count = (sql: string, ...args: unknown[]) => Number(one(sql, ...args)!.count);

  const globalRevision = () => Number(one("SELECT value FROM queue_meta WHERE key='global_revision'")!.value);
  const setGlobalRevision = (value: number) => run("UPDATE queue_meta SET value=? WHERE key='global_revision'", String(value));
  const publish = (revision: number) => {
    try { options.onRevision?.(revision); } catch (error) { console.warn('[message-queue] revision listener failed', error); }
  };
  const touchScopes = (scopeIDs: Iterable<string>, revision: number) => {
    for (const scopeID of new Set(scopeIDs)) run('UPDATE queue_scope SET revision=?,updated_at=? WHERE scope_id=?', revision, now(), scopeID);
  };

  const authorityRow = (key = runtimeKey()): Json => one('SELECT * FROM queue_runtime WHERE runtime_key=?', key)
    ?? { authority: 'shadow', generation: 0, activation_epoch: 0, activated_at: null, manifest_hash: null, protocol: 4 };

  /** Bumps the global revision only when `mutate` reports touched scopes. */
  const workerMutation = <T>(mutate: () => { value: T; scopeIDs?: string[] }): T => {
    let revision: number | null = null;
    const value = db.transaction(() => {
      const result = mutate();
      if (result.scopeIDs?.length) {
        revision = globalRevision() + 1;
        touchScopes(result.scopeIDs, revision);
        setGlobalRevision(revision);
      }
      return result.value;
    });
    if (revision !== null) publish(revision);
    return value;
  };

  /** Idempotent mutation: a replayed requestID returns the first response; a different payload conflicts. */
  const receipted = (input: any, operationType: string, mutate: (revision: number, key: string) => Json, bumps = true): Json => {
    check(isString(input?.requestID));
    const payload = canonical(JSON.parse(JSON.stringify(input))) ?? fail('validation_error');
    const hash = sha256(payload);
    const key = runtimeKey();
    let published: number | null = null;
    const response = db.transaction(() => {
      run('DELETE FROM operation_receipt WHERE runtime_key=? AND created_at<?', key, now() - QUEUE_LIMITS.receiptRetentionMs);
      const receipt = one('SELECT * FROM operation_receipt WHERE runtime_key=? AND request_id=?', key, input.requestID);
      if (receipt) {
        check(receipt.payload_hash === hash && receipt.operation_type === operationType, 'idempotency_conflict');
        return JSON.parse(receipt.response_json) as Json;
      }
      const revision = bumps ? globalRevision() + 1 : globalRevision();
      const result = mutate(revision, key);
      if (bumps) {
        setGlobalRevision(revision);
        published = revision;
      }
      const excess = count('SELECT COUNT(*) AS count FROM operation_receipt WHERE runtime_key=?', key) - (maxReceipts - 1);
      if (excess > 0) {
        run(`DELETE FROM operation_receipt WHERE rowid IN (SELECT rowid FROM operation_receipt WHERE runtime_key=?
          ORDER BY created_at,rowid LIMIT ?)`, key, excess);
      }
      run(`INSERT INTO operation_receipt(runtime_key,request_id,operation_type,payload_hash,response_json,committed_revision,created_at)
        VALUES (?,?,?,?,?,?,?)`, key, input.requestID, operationType, hash, JSON.stringify(result), revision, now());
      return result;
    });
    if (published !== null) publish(published);
    return response;
  };

  // -- reads ---------------------------------------------------------------

  const scopeRow = (scopeID: unknown) => one('SELECT * FROM queue_scope WHERE scope_id=?', scopeID ?? null);
  const itemRow = (queueItemID: unknown) => one('SELECT * FROM queue_item WHERE queue_item_id=?', queueItemID ?? null);
  const attemptRow = (queueItemID: string) => one('SELECT * FROM queue_attempt WHERE queue_item_id=?', queueItemID)!;

  /** Item and scope owned by the current runtime, or `not_found`. */
  const owned = (queueItemID: unknown, key = runtimeKey()) => {
    const row = itemRow(queueItemID) ?? fail('not_found');
    const scope = scopeRow(row.scope_id)!;
    check(scope.runtime_key === key, 'not_found');
    return { row, scope };
  };

  const attachmentsFor = (queueItemID: string) => many(`SELECT a.*, o.storage_key FROM queue_attachment a
    LEFT JOIN attachment_object o ON o.object_hash=a.object_hash WHERE a.queue_item_id=? ORDER BY a.ordinal`, queueItemID)
    .map((row): Json => ({
      attachmentID: row.attachment_id,
      occurrenceRefID: parse(row.occurrence_ref_id),
      filename: row.filename,
      mimeType: row.mime_type,
      size: row.size_bytes,
      source: row.source,
      locator: row.locator_kind === 'server_path'
        ? { kind: 'server-path', path: row.locator_value }
        : { kind: 'upload', uploadID: row.upload_id, storageKey: row.storage_key },
    }));

  const itemOutput = (row: Json, includeDeliveryConfig = false): Json => {
    const attempt = attemptRow(row.queue_item_id);
    const scope = scopeRow(row.scope_id)!;
    const stored = parse(row.composer_document);
    const { composerMentions, ...composerDocument } = stored ?? {};
    let target: Json;
    try { target = parse(row.delivery_target); } catch { target = { kind: 'malformed' }; }
    return {
      queueItemID: row.queue_item_id, operationID: row.operation_id, messageID: attempt.message_id, content: row.content,
      scopeID: row.scope_id, directory: scope.directory, sessionID: scope.session_id,
      ...(stored ? { composerDocument } : {}),
      ...(composerMentions !== undefined ? { composerMentions } : {}),
      ...(row.send_config ? { sendConfig: parse(row.send_config) } : {}),
      ...(target?.kind === 'assistant'
        ? {
          deliveryTarget: { kind: 'assistant', assistantID: target.assistantID },
          deliveryParts: target.deliveryParts,
          ...(target.syntheticParts?.length ? { syntheticParts: target.syntheticParts } : {}),
          ...(includeDeliveryConfig ? { deliveryConfig: target } : {}),
        }
        : { deliveryTarget: { kind: target?.kind === 'primary' ? 'primary' : 'malformed' } }),
      status: row.status, manualDispatchRequested: row.manual_dispatch_requested === 1, attemptCount: attempt.attempt_count,
      position: row.position, rowVersion: row.row_version, createdAt: row.created_at, dueAt: row.due_at,
      ...(row.reconciliation_due_at != null ? { reconciliationDueAt: row.reconciliation_due_at } : {}),
      ...(row.last_error_code ? { lastErrorCode: row.last_error_code } : {}),
      attachments: attachmentsFor(row.queue_item_id), attachmentIssues: parse(row.attachment_issues) ?? [],
    };
  };

  const descriptor = (row: Json, itemCount: number) => ({
    scopeID: row.scope_id, revision: row.revision, directory: row.directory, sessionID: row.session_id,
    worktreeState: row.worktree_state, itemCount,
  });

  const snapshot = () => ({
    revision: globalRevision(),
    scopes: many(`SELECT s.*, COUNT(i.queue_item_id) AS item_count FROM queue_scope s LEFT JOIN queue_item i ON i.scope_id=s.scope_id
      WHERE s.runtime_key=? GROUP BY s.scope_id ORDER BY s.directory,s.session_id`, runtimeKey())
      .map((row) => descriptor(row, Number(row.item_count))),
    worktreeOrders: many('SELECT * FROM worktree_order WHERE runtime_key=? ORDER BY project_directory', runtimeKey())
      .map((row) => ({ projectDirectory: row.project_directory, orderedPaths: parse(row.ordered_paths), revision: row.revision })),
  });

  const getScope = (scopeID: string, { offset = 0, limit = QUEUE_LIMITS.scopePage as number, expectedRevision }: {
    offset?: number; limit?: number; expectedRevision?: number;
  } = {}) => {
    check(isCount(offset) && isCount(limit) && limit >= 1 && limit <= QUEUE_LIMITS.scopePage);
    check(offset === 0 || isCount(expectedRevision));
    const scope = scopeRow(scopeID) ?? fail('not_found');
    check(scope.runtime_key === runtimeKey(), 'not_found');
    check(offset === 0 || scope.revision === expectedRevision, 'revision_conflict');
    const itemCount = count('SELECT COUNT(*) AS count FROM queue_item WHERE scope_id=?', scopeID);
    const items = many('SELECT * FROM queue_item WHERE scope_id=? ORDER BY position,queue_item_id LIMIT ? OFFSET ?', scopeID, limit, offset)
      .map((row) => itemOutput(row));
    return { ...descriptor(scope, itemCount), items, ...(offset + items.length < itemCount ? { nextOffset: offset + items.length } : {}) };
  };

  // -- validation ----------------------------------------------------------

  const validateAttachments = (attachments: unknown): Json[] => {
    check(Array.isArray(attachments) && attachments.length <= QUEUE_LIMITS.attachments);
    const result = (attachments as unknown[]).map((value): Json => {
      check(onlyKeys(value, 'attachmentID occurrenceRefID filename mimeType size source locator'));
      const attachment = value as Json;
      const ref = attachment.occurrenceRefID;
      check(isString(attachment.attachmentID) && isString(attachment.filename) && isString(attachment.mimeType));
      check(Array.isArray(ref) && ref.at(-1) === attachment.attachmentID
        && ((ref.length === 2 && ref[0] === 'root') || (ref.length === 3 && ref[0] === 'part' && isString(ref[1]))));
      check(['local', 'vscode', 'server'].includes(attachment.source) && isCount(attachment.size));
      check(attachment.size <= QUEUE_LIMITS.attachmentBytes, 'attachment_store_max_bytes');
      const locator = attachment.locator;
      if (locator?.kind === 'upload') {
        check(onlyKeys(locator, 'kind uploadID') && isString(locator.uploadID));
        return attachment;
      }
      check(locator?.kind === 'server-path' && onlyKeys(locator, 'kind path') && normalizeDirectory(locator.path));
      return { ...attachment, locator: { kind: 'server-path', path: normalizeDirectory(locator.path) } };
    });
    check(new Set(result.map((attachment) => attachment.attachmentID)).size === result.length);
    return result;
  };

  /** References must render back to exactly `content`, so the editable document cannot disagree with what is sent. */
  const validateComposer = (document: any, mentions: unknown, content: string) => {
    if (document === undefined) return check(mentions === undefined);
    check(onlyKeys(document, 'text references') && typeof document.text === 'string' && document.text.length <= 100_000
      && Array.isArray(document.references) && document.references.length <= 1_000);
    const text: string = document.text;
    let cursor = 0;
    let rendered = '';
    for (const reference of document.references as Json[]) {
      check(isPlainObject(reference) && isString(reference.id) && isString(reference.display, 514)
        && isCount(reference.start) && isCount(reference.end) && reference.start >= cursor
        && text.slice(reference.start, reference.end) === reference.display);
      rendered += text.slice(cursor, reference.start);
      if (reference.kind === 'session' && /^[A-Za-z0-9_-]{1,128}$/.test(reference.sessionId)) rendered += `@session:${reference.sessionId}`;
      else if (reference.kind === 'paste' && typeof reference.text === 'string' && reference.text.length <= 100_000) rendered += reference.text;
      else if (reference.kind === 'skill' && isString(reference.skillName, 511) && !/[\s/\\[\]]/u.test(reference.skillName)) rendered += `[skill:${reference.skillName}]`;
      else if (reference.kind === 'command' && isString(reference.reference, 8_192) && !/[\]\r\n]/u.test(reference.reference)) rendered += `[command:${reference.reference}]`;
      else fail('validation_error');
      cursor = reference.end;
    }
    check(rendered + text.slice(cursor) === content);
    if (mentions === undefined) return;
    check(Array.isArray(mentions) && mentions.length <= 1_000 && (mentions as Json[]).every((mention) =>
      onlyKeys(mention, 'kind value path label range') && ['file', 'directory', 'agent'].includes(mention.kind)
      && isString(mention.value, 8_192) && isString(mention.path, 8_192) && isString(mention.label)
      && onlyKeys(mention.range, 'start end') && isCount(mention.range.start) && isCount(mention.range.end)
      && text.slice(mention.range.start, mention.range.end) === `@${mention.value}`));
  };

  const validateSendConfig = (config: unknown) => {
    if (config === undefined) return;
    check(onlyKeys(config, 'providerID modelID agent variant') && isString((config as Json).providerID) && isString((config as Json).modelID)
      && ['agent', 'variant'].every((key) => (config as Json)[key] === undefined || isString((config as Json)[key])));
  };

  const captureDeliveryTarget = (scope: Json, item: Json, attachments: Json[]): Json => {
    const target = item.deliveryTarget;
    if (target === undefined || (target?.kind === 'primary' && Object.keys(target).length === 1)) {
      check(item.deliveryParts === undefined && item.syntheticParts === undefined, 'malformed_target');
      return { kind: 'primary' };
    }
    check(target?.kind === 'assistant' && onlyKeys(target, 'kind assistantID') && isString(target.assistantID), 'malformed_target');
    check(validDeliveryParts(item.deliveryParts, true), 'malformed_target');
    const parts = item.deliveryParts as Json[];
    const files = parts.filter((part) => part.type === 'file');
    // Every attachment is referenced exactly once; inline URLs are never admitted.
    check(files.every((part) => part.url === undefined && attachments.some((entry) => entry.attachmentID === part.attachmentID))
      && new Set(files.map((part) => part.attachmentID)).size === files.length && files.length === attachments.length, 'malformed_target');
    const synthetic = item.syntheticParts ?? [];
    check(Array.isArray(synthetic) && synthetic.length <= 64 && synthetic.every((part: Json) =>
      onlyKeys(part, 'partID text synthetic attachmentIDs deliveryPartIndexes') && isString(part.partID, 256)
      && typeof part.text === 'string' && Array.isArray(part.attachmentIDs) && Array.isArray(part.deliveryPartIndexes)
      && part.deliveryPartIndexes.length === part.attachmentIDs.length + 1
      && parts[part.deliveryPartIndexes[0]]?.text === part.text
      && part.attachmentIDs.every((id: string, index: number) => parts[part.deliveryPartIndexes[index + 1]]?.attachmentID === id)),
    'malformed_target');
    if (!assistants) return fail('stale_target');
    const captured = assistants.captureQueueDeliveryTarget({ assistantID: target.assistantID, scope, item });
    check(isPlainObject(captured) && captured.kind === 'assistant' && captured.assistantID === target.assistantID, 'stale_target');
    return { ...captured, deliveryParts: parts, syntheticParts: synthetic };
  };

  const ITEM_KEYS = 'queueItemID operationID messageID content composerDocument composerMentions sendConfig deliveryTarget '
    + 'deliveryParts syntheticParts attachments attachmentIssues createdAt dueAt migrationImport migrationState';

  const validateAdmission = (input: any) => {
    check(onlyKeys(input, 'requestID expectedRevision scope item') && onlyKeys(input.scope, 'directory sessionID') && onlyKeys(input.item, ITEM_KEYS));
    const { scope, item } = input;
    check(normalizeDirectory(scope.directory) && isString(scope.sessionID) && !scope.sessionID.startsWith('yuri-remote-session:'));
    check(isString(item.queueItemID) && isString(item.operationID) && isString(item.messageID)
      && typeof item.content === 'string' && item.content.length <= QUEUE_LIMITS.content && isCount(item.createdAt));
    check(item.dueAt === undefined || isCount(item.dueAt));
    check(Array.isArray(item.attachmentIssues) && item.attachmentIssues.every(isPlainObject));
    check(item.migrationImport || (!item.attachmentIssues.length && item.migrationState === undefined));
    const attachments = validateAttachments(item.attachments);
    validateComposer(item.composerDocument, item.composerMentions, item.content);
    validateSendConfig(item.sendConfig);
    return { attachments, target: captureDeliveryTarget(scope, item, attachments) };
  };

  // -- attachments ---------------------------------------------------------

  const resolveAttachment = (attachment: Json, scope: Json, key: string): Json => {
    if (attachment.locator.kind === 'upload') {
      const upload = one("SELECT * FROM attachment_upload WHERE upload_id=? AND runtime_key=? AND state='ready' AND expires_at>=?",
        attachment.locator.uploadID, key, now());
      check(upload && upload.size_bytes === attachment.size, 'attachment_unavailable');
      return { attachment, upload, size: upload!.size_bytes };
    }
    let realpath: string;
    let directory: string;
    let stat: fs.Stats;
    try {
      realpath = fs.realpathSync(attachment.locator.path);
      directory = fs.realpathSync(scope.directory);
      stat = fs.statSync(realpath);
    } catch {
      return fail('attachment_unavailable');
    }
    check(stat.isFile() && stat.size === attachment.size && realpath.startsWith(`${directory}${path.sep}`)
      && options.isServerPathAllowed?.(realpath) === true, 'attachment_unavailable');
    return { attachment, realpath, size: stat.size };
  };

  const bindAttachments = (queueItemID: string, attachments: Json[], scope: Json, key: string) => {
    const resolved = attachments.map((attachment) => resolveAttachment(attachment, scope, key));
    check(resolved.reduce((sum, entry) => sum + entry.size, 0) <= QUEUE_LIMITS.itemAttachmentBytes, 'attachment_total_limit');
    run('DELETE FROM queue_attachment WHERE queue_item_id=?', queueItemID);
    resolved.forEach(({ attachment, upload, realpath, size }, ordinal) => {
      if (upload) run('UPDATE attachment_object SET last_referenced_at=? WHERE object_hash=?', now(), upload.object_hash);
      run(`INSERT INTO queue_attachment(queue_item_id,ordinal,upload_id,object_hash,locator_kind,locator_value,name,media_type,
        size_bytes,attachment_id,occurrence_ref_id,filename,mime_type,source,locator) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      queueItemID, ordinal, upload?.upload_id ?? null, upload?.object_hash ?? null, upload ? 'upload' : 'server_path', realpath ?? null,
      attachment.filename, attachment.mimeType, size, attachment.attachmentID, JSON.stringify(attachment.occurrenceRefID),
      attachment.filename, attachment.mimeType, attachment.source,
      JSON.stringify(upload ? attachment.locator : { kind: 'server-path', path: realpath }));
    });
  };

  // -- mutations -----------------------------------------------------------

  const ensureScope = (input: Json, key: string): Json => {
    const directory = normalizeDirectory(input.directory)!;
    const scopeID = sha256(`${key}\0${directory}\0${input.sessionID}`);
    const state = one('SELECT state FROM worktree_lifecycle WHERE runtime_key=? AND directory=?', key, directory)?.state ?? 'active';
    run('INSERT OR IGNORE INTO worktree_lifecycle(runtime_key,directory,state,deletion_token,updated_at) VALUES (?,?,?,NULL,?)', key, directory, state, now());
    if (!scopeRow(scopeID)) {
      const scopes = () => count('SELECT COUNT(*) AS count FROM queue_scope WHERE runtime_key=?', key);
      const excess = scopes() - QUEUE_LIMITS.scopes + 1;
      if (excess > 0) {
        // Empty scopes own no durable rows, so evicting the least recently used ones is lossless.
        run(`DELETE FROM queue_scope WHERE scope_id IN (SELECT s.scope_id FROM queue_scope s WHERE s.runtime_key=?
          AND NOT EXISTS (SELECT 1 FROM queue_item i WHERE i.scope_id=s.scope_id) ORDER BY s.updated_at,s.scope_id LIMIT ?)`, key, excess);
        check(scopes() < QUEUE_LIMITS.scopes, 'scope_limit');
      }
      run('INSERT INTO queue_scope(scope_id,runtime_key,directory,session_id,revision,worktree_state,created_at,updated_at) VALUES (?,?,?,?,0,?,?,?)',
        scopeID, key, directory, input.sessionID, state, now(), now());
    }
    return scopeRow(scopeID)!;
  };

  const insertItem = (scope: Json, item: Json, target: Json, attachments: Json[], key: string, importing = false) => {
    check(count('SELECT COUNT(*) AS count FROM queue_item WHERE scope_id=?', scope.scope_id) < QUEUE_LIMITS.itemsPerScope, 'scope_item_limit');
    check(count('SELECT COUNT(*) AS count FROM queue_item i JOIN queue_scope s ON s.scope_id=i.scope_id WHERE s.runtime_key=?', key) < QUEUE_LIMITS.items, 'item_limit');
    check(!itemRow(item.queueItemID) && !one('SELECT 1 FROM queue_item WHERE operation_id=?', item.operationID)
      && !one('SELECT 1 FROM queue_attempt WHERE message_id=?', item.messageID), 'idempotency_conflict');
    const position = one('SELECT COALESCE(MAX(position),-1)+1 AS position FROM queue_item WHERE scope_id=?', scope.scope_id)!.position;
    const imported: Json | undefined = item.migrationState;
    // A legacy in-flight send is never replayed blindly: it is reconciled (activation) or left unresolved.
    const status: string = item.attachmentIssues.length ? 'unresolved'
      : imported?.status === 'sending' ? (importing ? 'reconciling' : 'unresolved')
        : imported?.status ?? 'queued';
    check(['queued', 'retrying', 'reconciling', 'unresolved', 'failed'].includes(status));
    const reconciling = status === 'reconciling';
    const document = item.composerDocument && item.composerMentions !== undefined
      ? { ...item.composerDocument, composerMentions: item.composerMentions } : item.composerDocument;
    run(`INSERT INTO queue_item(queue_item_id,operation_id,scope_id,content,composer_document,send_config,delivery_target,position,status,
      row_version,created_at,updated_at,due_at,reconciliation_due_at,last_error_code,attachment_issues) VALUES (?,?,?,?,?,?,?,?,?,1,?,?,?,?,?,?)`,
    item.queueItemID, item.operationID, scope.scope_id, item.content, encode(document), encode(item.sendConfig), JSON.stringify(target),
    position, status, item.createdAt, now(), imported?.dueAt ?? item.dueAt ?? now(),
    reconciling ? imported?.reconciliationNextCheckAt ?? now() : null, imported?.failureKind ?? null, JSON.stringify(item.attachmentIssues));
    run(`INSERT INTO queue_attempt(queue_item_id,message_id,attempt_count,reconciliation_state,reconciliation_started_at,
      reconciliation_deadline_at,reconciliation_checks,last_error_code) VALUES (?,?,?,?,?,?,?,?)`,
    item.queueItemID, item.messageID, imported?.attemptCount ?? 0, reconciling ? 'reconciling' : null,
    reconciling ? imported?.reconciliationStartedAt ?? now() : null,
    reconciling ? imported?.reconciliationDeadlineAt ?? now() + 30_000 : null,
    imported?.reconciliationChecks ?? 0, imported?.failureKind ?? null);
    bindAttachments(item.queueItemID, attachments, scope, key);
  };

  const assertVersions = (scope: Json, row: Json | null, expectedRevision: unknown, expectedRowVersion?: unknown) => {
    check(isCount(expectedRevision));
    check(scope.revision === expectedRevision, 'revision_conflict');
    if (!row) return;
    check(isCount(expectedRowVersion));
    check(row.row_version === expectedRowVersion, 'row_version_conflict');
  };
  const assertUnreserved = (queueItemID: string) => {
    const attempt = attemptRow(queueItemID);
    check(!(attempt.edit_reservation_token && attempt.edit_reservation_expires_at > now()), 'reserved');
  };
  const isInFlight = (row: Json) => row.status === 'sending' || row.status === 'reconciling';
  const clearEligibilityLeases = (scopeID: string) => run(`UPDATE queue_attempt SET lease_owner=NULL,lease_token=NULL,lease_expires_at=NULL
    WHERE queue_item_id IN (SELECT queue_item_id FROM queue_item WHERE scope_id=? AND status IN ('queued','retrying'))`, scopeID);
  const mutated = (revision: number, scopeID: string, queueItemID: string) => {
    touchScopes([scopeID], revision);
    return { revision, scopeID, queueItemID, rowVersion: itemRow(queueItemID)!.row_version };
  };

  const admit = (input: any): Json => {
    check(Buffer.byteLength(JSON.stringify(input) ?? '', 'utf8') <= QUEUE_LIMITS.admissionBytes, 'admission_payload_limit');
    return receipted(input, 'queue', (revision, key) => {
      const { attachments, target } = validateAdmission(input);
      const { item } = input;
      const completions = many('SELECT * FROM queue_completion WHERE queue_item_id=? OR operation_id=? OR message_id=?',
        item.queueItemID, item.operationID, item.messageID);
      if (completions.length) {
        check(completions.every((row) => row.queue_item_id === item.queueItemID && row.operation_id === item.operationID), 'idempotency_conflict');
        return { revision, queueItemID: item.queueItemID, operationID: item.operationID, messageID: completions[0]!.message_id, completed: true, duplicate: true };
      }
      const scope = ensureScope(input.scope, key);
      check(scope.worktree_state === 'active', 'scope_locked');
      if (input.expectedRevision !== undefined) assertVersions(scope, null, input.expectedRevision);
      insertItem(scope, item, target, attachments, key);
      return mutated(revision, scope.scope_id, item.queueItemID);
    });
  };

  const edit = (input: any) => receipted(input, 'queue', (revision, key) => {
    check(onlyKeys(input, 'requestID queueItemID expectedRevision expectedRowVersion item'));
    check(onlyKeys(input.item, 'content composerDocument composerMentions sendConfig attachments attachmentIssues dueAt') && Object.keys(input.item).length);
    const { row, scope } = owned(input.queueItemID, key);
    check(scope.worktree_state === 'active' && !isInFlight(row), 'scope_locked');
    assertVersions(scope, row, input.expectedRevision, input.expectedRowVersion);
    assertUnreserved(row.queue_item_id);
    const next = input.item;
    const content = next.content ?? row.content;
    check(typeof content === 'string' && content.length <= QUEUE_LIMITS.content);
    validateComposer(next.composerDocument, next.composerMentions, content);
    validateSendConfig(next.sendConfig);
    const document = next.composerDocument === undefined ? row.composer_document : encode(next.composerMentions === undefined
      ? next.composerDocument : { ...next.composerDocument, composerMentions: next.composerMentions });
    run(`UPDATE queue_item SET content=?,composer_document=?,send_config=?,due_at=?,attachment_issues=?,row_version=row_version+1,
      updated_at=? WHERE queue_item_id=?`, content, document, next.sendConfig === undefined ? row.send_config : encode(next.sendConfig),
    next.dueAt ?? row.due_at, next.attachmentIssues === undefined ? row.attachment_issues : JSON.stringify(next.attachmentIssues),
    now(), row.queue_item_id);
    if (next.attachments !== undefined) bindAttachments(row.queue_item_id, validateAttachments(next.attachments), scope, key);
    return mutated(revision, scope.scope_id, row.queue_item_id);
  });

  const remove = (input: any) => receipted(input, 'queue', (revision, key) => {
    check(onlyKeys(input, 'requestID queueItemID expectedRevision expectedRowVersion'));
    const { row, scope } = owned(input.queueItemID, key);
    assertVersions(scope, row, input.expectedRevision, input.expectedRowVersion);
    assertUnreserved(row.queue_item_id);
    run('DELETE FROM queue_item WHERE queue_item_id=?', row.queue_item_id);
    touchScopes([scope.scope_id], revision);
    return { revision, scopeID: scope.scope_id, removedQueueItemID: row.queue_item_id };
  });

  const manualSend = (input: any) => receipted(input, 'queue:manual-send', (revision, key) => {
    check(onlyKeys(input, 'requestID queueItemID expectedRevision expectedRowVersion'));
    const { row, scope } = owned(input.queueItemID, key);
    assertVersions(scope, row, input.expectedRevision, input.expectedRowVersion);
    check(!isInFlight(row), 'scope_locked');
    assertUnreserved(row.queue_item_id);
    clearEligibilityLeases(scope.scope_id);
    const rows = many('SELECT queue_item_id,status FROM queue_item WHERE scope_id=? ORDER BY position,queue_item_id', scope.scope_id);
    const order = [
      ...rows.filter(isInFlight),
      { queue_item_id: row.queue_item_id },
      ...rows.filter((entry) => entry.queue_item_id !== row.queue_item_id && !isInFlight(entry)),
    ];
    order.forEach((entry, index) => run('UPDATE queue_item SET position=? WHERE queue_item_id=?', index, entry.queue_item_id));
    run(`UPDATE queue_item SET status='queued',due_at=?,reconciliation_due_at=NULL,dispatch_generation=NULL,manual_dispatch_requested=1,
      last_error_code=NULL,row_version=row_version+1,updated_at=? WHERE queue_item_id=?`, now(), now(), row.queue_item_id);
    run(`UPDATE queue_attempt SET lease_owner=NULL,lease_token=NULL,lease_expires_at=NULL,reconciliation_state=NULL,
      reconciliation_started_at=NULL,reconciliation_deadline_at=NULL,reconciliation_next_check_at=NULL,last_error_code=NULL
      WHERE queue_item_id=?`, row.queue_item_id);
    return mutated(revision, scope.scope_id, row.queue_item_id);
  });

  const reorder = (input: any) => receipted(input, 'queue', (revision, key) => {
    check(onlyKeys(input, 'requestID scopeID expectedRevision queueItemIDs'));
    const scope = scopeRow(input.scopeID) ?? fail('not_found');
    check(scope.runtime_key === key, 'not_found');
    check(scope.worktree_state === 'active', 'scope_locked');
    assertVersions(scope, null, input.expectedRevision);
    const rows = many('SELECT queue_item_id,status FROM queue_item WHERE scope_id=? ORDER BY position,queue_item_id', scope.scope_id);
    const ids = input.queueItemIDs;
    check(Array.isArray(ids) && new Set(ids).size === ids.length && ids.length === rows.length
      && rows.every((row) => ids.includes(row.queue_item_id)));
    clearEligibilityLeases(scope.scope_id);
    // In-flight items keep their slot; only waiting items move.
    const pinned = new Set(rows.filter(isInFlight).map((row) => row.queue_item_id));
    const waiting = (ids as string[]).filter((id) => !pinned.has(id));
    let next = 0;
    rows.map((row) => (pinned.has(row.queue_item_id) ? row.queue_item_id : waiting[next++]))
      .forEach((id, index) => run('UPDATE queue_item SET position=?,row_version=row_version+1,updated_at=? WHERE queue_item_id=?', index, now(), id));
    touchScopes([scope.scope_id], revision);
    return { revision, scopeID: scope.scope_id };
  });

  // -- edit reservations ---------------------------------------------------

  const validTtl = (ttlMs: unknown) => isCount(ttlMs) && ttlMs >= 1_000 && ttlMs <= 300_000;
  const clearReservation = 'edit_reservation_token=NULL,edit_reservation_owner=NULL,edit_reservation_expires_at=NULL,edit_reservation_generation=NULL';

  const reserveForEdit = (input: any) => receipted(input, 'queue:edit-reserve', (_revision, key) => {
    check(onlyKeys(input, 'requestID queueItemID expectedRevision rowVersion owner ttlMs') && isString(input.owner) && validTtl(input.ttlMs));
    const { row, scope } = owned(input.queueItemID, key);
    assertVersions(scope, row, input.expectedRevision, input.rowVersion);
    check(!isInFlight(row), 'scope_locked');
    assertUnreserved(row.queue_item_id);
    const { generation } = authorityRow(key);
    const token = crypto.randomUUID();
    const expiresAt = now() + input.ttlMs;
    run(`UPDATE queue_attempt SET edit_reservation_token=?,edit_reservation_owner=?,edit_reservation_expires_at=?,
      edit_reservation_generation=? WHERE queue_item_id=?`, token, input.owner, expiresAt, generation, row.queue_item_id);
    return { revision: scope.revision, scopeID: scope.scope_id, queueItemID: row.queue_item_id, rowVersion: row.row_version, token, expiresAt, generation };
  });

  const releaseEditReservation = (input: any) => db.transaction(() => {
    check(isString(input?.queueItemID) && isString(input?.token));
    owned(input.queueItemID);
    check(run(`UPDATE queue_attempt SET ${clearReservation} WHERE queue_item_id=? AND edit_reservation_token=?`,
      input.queueItemID, input.token).changes, 'reserved');
    return { queueItemID: input.queueItemID as string, released: true };
  });

  const renewEditReservation = (input: any) => db.transaction(() => {
    check(onlyKeys(input, 'queueItemID token generation ttlMs') && isString(input.queueItemID) && isString(input.token)
      && isCount(input.generation) && validTtl(input.ttlMs));
    owned(input.queueItemID);
    check(authorityRow().generation === input.generation, 'reservation_generation_conflict');
    const attempt = attemptRow(input.queueItemID);
    check(attempt.edit_reservation_token === input.token, 'reservation_token_mismatch');
    check(attempt.edit_reservation_generation === input.generation, 'reservation_generation_conflict');
    check(attempt.edit_reservation_expires_at > now(), 'reservation_expired');
    const expiresAt = now() + input.ttlMs;
    run('UPDATE queue_attempt SET edit_reservation_expires_at=? WHERE queue_item_id=?', expiresAt, input.queueItemID);
    return { queueItemID: input.queueItemID, token: input.token, generation: input.generation, expiresAt };
  });

  const reservedRemove = (input: any) => receipted(input, 'queue:reserved-remove', (revision, key) => {
    check(onlyKeys(input, 'requestID queueItemID expectedRevision expectedRowVersion token generation')
      && isString(input.token) && isCount(input.generation));
    const { row, scope } = owned(input.queueItemID, key);
    assertVersions(scope, row, input.expectedRevision, input.expectedRowVersion);
    const attempt = attemptRow(row.queue_item_id);
    check(attempt.edit_reservation_token === input.token && attempt.edit_reservation_generation === input.generation
      && attempt.edit_reservation_expires_at > now(), 'reserved');
    run('DELETE FROM queue_item WHERE queue_item_id=?', row.queue_item_id);
    touchScopes([scope.scope_id], revision);
    return { revision, scopeID: scope.scope_id, removedQueueItemID: row.queue_item_id };
  });

  // -- worktrees -----------------------------------------------------------

  const getWorktreeOrder = (projectDirectory: unknown, key = runtimeKey()) => {
    const normalized = normalizeDirectory(projectDirectory) ?? fail('validation_error');
    const row = one('SELECT * FROM worktree_order WHERE runtime_key=? AND project_directory=?', key, normalized);
    return { projectDirectory: normalized, orderedPaths: (row ? parse(row.ordered_paths) : []) as string[], revision: (row?.revision ?? 0) as number };
  };

  const setWorktreeOrder = (input: any) => receipted(input, 'worktree_order', (revision, key) => {
    check(onlyKeys(input, 'requestID projectDirectory expectedRevision orderedPaths') && isCount(input.expectedRevision)
      && Array.isArray(input.orderedPaths) && input.orderedPaths.length <= 1_024);
    const orderedPaths = (input.orderedPaths as unknown[]).map(normalizeDirectory);
    check(orderedPaths.every(Boolean) && new Set(orderedPaths).size === orderedPaths.length);
    const current = getWorktreeOrder(input.projectDirectory, key);
    check(current.revision === input.expectedRevision, 'revision_conflict');
    const others = many('SELECT ordered_paths FROM worktree_order WHERE runtime_key=? AND project_directory<>?', key, current.projectDirectory);
    check(others.length < 1_024 && others.reduce((sum, row) => sum + parse(row.ordered_paths).length, orderedPaths.length) <= 4_096);
    run(`INSERT INTO worktree_order(runtime_key,project_directory,ordered_paths,revision,updated_at) VALUES (?,?,?,?,?)
      ON CONFLICT(runtime_key,project_directory) DO UPDATE SET ordered_paths=excluded.ordered_paths,revision=excluded.revision,
      updated_at=excluded.updated_at`, key, current.projectDirectory, JSON.stringify(orderedPaths), revision, now());
    return { revision, projectDirectory: current.projectDirectory };
  });

  /** prepare (`deleting`) / commit (`deleted`) / rollback (`active`) of a worktree removal; locks its scopes. */
  const setWorktreeState = (input: any, state: 'deleting' | 'deleted' | 'active') => receipted(input, `lifecycle:${state}`, (revision, key) => {
    const directory = normalizeDirectory(input.directory) ?? fail('validation_error');
    const old = one('SELECT * FROM worktree_lifecycle WHERE runtime_key=? AND directory=?', key, directory);
    let token: string | null = null;
    if (state === 'deleting') token = old?.state === 'deleting' ? old.deletion_token : crypto.randomUUID();
    else check(old && old.deletion_token === input.token, 'not_found');
    run(`INSERT INTO worktree_lifecycle(runtime_key,directory,state,deletion_token,updated_at) VALUES (?,?,?,?,?)
      ON CONFLICT(runtime_key,directory) DO UPDATE SET state=excluded.state,deletion_token=excluded.deletion_token,
      updated_at=excluded.updated_at`, key, directory, state, token, now());
    run('UPDATE queue_scope SET worktree_state=?,revision=?,updated_at=? WHERE runtime_key=? AND directory=?', state, revision, now(), key, directory);
    return { revision, state, ...(token ? { token } : {}) };
  });

  // -- authority -----------------------------------------------------------

  const getAuthority = () => {
    const row = authorityRow();
    return {
      authority: row.authority as 'shadow' | 'active' | 'paused', generation: row.generation as number,
      activationEpoch: row.activation_epoch as number,
      ...(row.activated_at === null ? {} : { activatedAt: row.activated_at as number }),
      ...(row.manifest_hash === null ? {} : { manifestHash: row.manifest_hash as string }),
      protocol: row.protocol as number,
    };
  };

  const releaseSending = (rows: Json[]) => {
    if (!rows.length) return;
    const ids = rows.map((row) => row.queue_item_id);
    run(`UPDATE queue_item SET status='reconciling',reconciliation_due_at=?,manual_dispatch_requested=0,row_version=row_version+1,
      updated_at=? WHERE queue_item_id IN (${marks(ids)})`, now(), now(), ...ids);
    run(`UPDATE queue_attempt SET reconciliation_state='reconciling',reconciliation_started_at=COALESCE(reconciliation_started_at,?),
      reconciliation_deadline_at=COALESCE(reconciliation_deadline_at,?),reconciliation_next_check_at=?,lease_owner=NULL,lease_token=NULL,
      lease_expires_at=NULL WHERE queue_item_id IN (${marks(ids)})`, now(), now() + 30_000, now(), ...ids);
  };

  /** CAS on `authorityGeneration`; every transition advances it and fences older leases and reservations. */
  const setAuthority = (authority: 'shadow' | 'active' | 'paused', expectedGeneration: unknown, from?: string) => workerMutation(() => {
    check(['shadow', 'active', 'paused'].includes(authority) && isCount(expectedGeneration));
    const key = runtimeKey();
    const current = authorityRow(key);
    check(current.generation === expectedGeneration && (!from || current.authority === from), 'generation_conflict');
    const sending = authority === 'active' ? [] : many(`SELECT i.queue_item_id,i.scope_id FROM queue_item i JOIN queue_scope s
      ON s.scope_id=i.scope_id WHERE s.runtime_key=? AND i.status='sending'`, key);
    releaseSending(sending);
    const generation = current.generation + 1;
    run(`INSERT INTO queue_runtime(runtime_key,authority,generation,updated_at) VALUES (?,?,?,?) ON CONFLICT(runtime_key)
      DO UPDATE SET authority=excluded.authority,generation=excluded.generation,updated_at=excluded.updated_at`, key, authority, generation, now());
    const revision = globalRevision() + 1;
    setGlobalRevision(revision);
    touchScopes(sending.map((row) => row.scope_id), revision);
    return { value: { authority, generation, revision } };
  });

  // -- dispatch (single sending slot per scope, lease fenced) --------------

  const validLease = (ms: unknown) => isCount(ms) && ms >= 1 && ms <= 300_000;

  const claimNext = ({ owner, leaseMs = 30_000, queueItemID }: { owner: string; leaseMs?: number; queueItemID?: string }) => workerMutation<Json | null>(() => {
    check(isString(owner) && validLease(leaseMs));
    const key = runtimeKey();
    const authority = authorityRow(key);
    if (authority.authority !== 'active') return { value: null };
    const row = one(`SELECT i.* FROM queue_item i JOIN queue_scope s ON s.scope_id=i.scope_id
      WHERE s.runtime_key=? AND s.worktree_state='active' AND i.status IN ('queued','retrying') AND i.due_at<=?
      AND (? IS NULL OR i.queue_item_id=?)
      AND NOT EXISTS (SELECT 1 FROM queue_attempt r WHERE r.queue_item_id=i.queue_item_id AND r.edit_reservation_token IS NOT NULL AND r.edit_reservation_expires_at>?)
      AND NOT EXISTS (SELECT 1 FROM queue_item active WHERE active.scope_id=i.scope_id AND active.status='sending')
      AND i.position=(SELECT MIN(peer.position) FROM queue_item peer WHERE peer.scope_id=i.scope_id AND peer.status IN ('queued','retrying'))
      ORDER BY i.due_at,i.created_at,i.queue_item_id LIMIT 1`, key, now(), queueItemID ?? null, queueItemID ?? null, now());
    if (!row) return { value: null };
    const leaseToken = crypto.randomUUID();
    const leaseExpiresAt = now() + leaseMs;
    run("UPDATE queue_item SET status='sending',dispatch_generation=?,row_version=row_version+1,updated_at=? WHERE queue_item_id=?",
      authority.generation, now(), row.queue_item_id);
    run(`UPDATE queue_attempt SET lease_owner=?,lease_token=?,lease_expires_at=?,lease_generation=?,fence_generation=?,
      reconciliation_state=NULL WHERE queue_item_id=?`, owner, leaseToken, leaseExpiresAt, authority.generation, authority.generation, row.queue_item_id);
    return {
      scopeIDs: [row.scope_id],
      value: { item: itemOutput(itemRow(row.queue_item_id)!, true), leaseToken, leaseExpiresAt, fenceGeneration: authority.generation },
    };
  });

  const leased = ({ queueItemID, leaseToken, fenceGeneration }: LeaseRef): Json => one(`SELECT i.* FROM queue_item i
    JOIN queue_attempt a ON a.queue_item_id=i.queue_item_id JOIN queue_scope s ON s.scope_id=i.scope_id
    JOIN queue_runtime r ON r.runtime_key=s.runtime_key
    WHERE i.queue_item_id=? AND a.lease_token=? AND a.fence_generation=? AND a.lease_expires_at>? AND i.dispatch_generation=?
    AND r.runtime_key=? AND r.authority='active' AND r.generation=? AND i.status IN ('sending','reconciling')`,
  queueItemID, leaseToken, fenceGeneration, now(), fenceGeneration, runtimeKey(), fenceGeneration) ?? fail('lease_lost');

  const clearLease = 'lease_owner=NULL,lease_token=NULL,lease_expires_at=NULL';
  const finishHistory = (queueItemID: string, outcome: string, errorCode: string | null = null) => run(
    'UPDATE queue_attempt_history SET finished_at=?,outcome=?,error_code=? WHERE queue_item_id=? AND finished_at IS NULL',
    now(), outcome, errorCode, queueItemID);

  const renewLease = (ref: LeaseRef & { leaseMs?: number }) => workerMutation(() => {
    const leaseMs = ref.leaseMs ?? 30_000;
    check(validLease(leaseMs));
    const row = leased(ref);
    const leaseExpiresAt = now() + leaseMs;
    run('UPDATE queue_attempt SET lease_expires_at=? WHERE queue_item_id=?', leaseExpiresAt, ref.queueItemID);
    return { scopeIDs: [row.scope_id], value: { queueItemID: ref.queueItemID, leaseExpiresAt } };
  });

  const beginAttempt = (ref: LeaseRef & { messageID: string }) => workerMutation(() => {
    check(isString(ref.messageID) && ref.messageID.startsWith('msg_'));
    const row = leased(ref);
    const attempt = attemptRow(ref.queueItemID);
    const attemptCount = attempt.attempt_count + 1;
    run('UPDATE queue_attempt SET message_id=?,attempt_count=?,last_attempt_at=? WHERE queue_item_id=?', ref.messageID, attemptCount, now(), ref.queueItemID);
    run('UPDATE queue_item SET manual_dispatch_requested=0 WHERE queue_item_id=?', ref.queueItemID);
    run(`INSERT INTO queue_attempt_history(attempt_id,queue_item_id,operation_id,message_id,attempt_number,lease_owner,lease_token,
      fence_generation,started_at) VALUES (?,?,?,?,?,?,?,?,?)`, crypto.randomUUID(), ref.queueItemID, row.operation_id, ref.messageID,
    attemptCount, attempt.lease_owner, ref.leaseToken, ref.fenceGeneration, now());
    return { scopeIDs: [row.scope_id], value: { queueItemID: ref.queueItemID, messageID: ref.messageID, attemptCount } };
  });

  /** Returns the item to the waiting line, with or without counting an error. */
  const requeue = (ref: LeaseRef & { dueAt: number; errorCode?: string }) => workerMutation(() => {
    check(isCount(ref.dueAt));
    const row = leased(ref);
    run('UPDATE queue_item SET status=?,due_at=?,dispatch_generation=NULL,last_error_code=?,row_version=row_version+1,updated_at=? WHERE queue_item_id=?',
      ref.errorCode ? 'retrying' : 'queued', ref.dueAt, ref.errorCode ?? null, now(), ref.queueItemID);
    run(`UPDATE queue_attempt SET ${clearLease},last_error_code=? WHERE queue_item_id=?`, ref.errorCode ?? null, ref.queueItemID);
    finishHistory(ref.queueItemID, 'retrying', ref.errorCode ?? null);
    return { scopeIDs: [row.scope_id], value: { queueItemID: ref.queueItemID, dueAt: ref.dueAt } };
  });

  const settle = (status: 'failed' | 'unresolved' | 'reconciling', ref: LeaseRef & { errorCode?: string }) => workerMutation(() => {
    const row = leased(ref);
    const attempt = attemptRow(ref.queueItemID);
    const reconciling = status === 'reconciling';
    const startedAt = reconciling ? attempt.reconciliation_started_at ?? now() : null;
    run(`UPDATE queue_item SET status=?,reconciliation_due_at=?,manual_dispatch_requested=0,last_error_code=?,row_version=row_version+1,
      updated_at=? WHERE queue_item_id=?`, status, reconciling ? now() : null, ref.errorCode ?? null, now(), ref.queueItemID);
    run(`UPDATE queue_attempt SET reconciliation_state=?,reconciliation_started_at=?,reconciliation_deadline_at=?,
      reconciliation_next_check_at=?,last_error_code=?,${clearLease} WHERE queue_item_id=?`, reconciling ? status : null, startedAt,
    reconciling ? attempt.reconciliation_deadline_at ?? startedAt + 30_000 : null, reconciling ? now() : null, ref.errorCode ?? null, ref.queueItemID);
    if (!reconciling) finishHistory(ref.queueItemID, status, ref.errorCode ?? null);
    return { scopeIDs: [row.scope_id], value: { queueItemID: ref.queueItemID, status } };
  });

  const claimDueReconcile = ({ owner, leaseMs = 30_000 }: { owner: string; leaseMs?: number }) => workerMutation<Json | null>(() => {
    check(isString(owner) && validLease(leaseMs));
    const key = runtimeKey();
    const authority = authorityRow(key);
    if (authority.authority !== 'active') return { value: null };
    const row = one(`SELECT i.* FROM queue_item i JOIN queue_scope s ON s.scope_id=i.scope_id JOIN queue_attempt a ON a.queue_item_id=i.queue_item_id
      WHERE s.runtime_key=? AND i.status='reconciling' AND COALESCE(i.reconciliation_due_at,0)<=?
      AND (a.lease_expires_at IS NULL OR a.lease_expires_at<=?) ORDER BY i.reconciliation_due_at,i.created_at LIMIT 1`, key, now(), now());
    if (!row) return { value: null };
    const leaseToken = crypto.randomUUID();
    run('UPDATE queue_attempt SET lease_owner=?,lease_token=?,lease_expires_at=?,lease_generation=?,fence_generation=? WHERE queue_item_id=?',
      owner, leaseToken, now() + leaseMs, authority.generation, authority.generation, row.queue_item_id);
    run('UPDATE queue_item SET dispatch_generation=?,updated_at=? WHERE queue_item_id=?', authority.generation, now(), row.queue_item_id);
    return { scopeIDs: [row.scope_id], value: { item: itemOutput(itemRow(row.queue_item_id)!, true), leaseToken, fenceGeneration: authority.generation } };
  });

  /** Upstream does not (yet) have the message: back off, then give up as `unresolved` without resending. */
  const recordReconcileMiss = (ref: LeaseRef) => workerMutation(() => {
    const row = leased(ref);
    const attempt = attemptRow(ref.queueItemID);
    const checks = attempt.reconciliation_checks + 1;
    const deadline = attempt.reconciliation_deadline_at ?? now() + 30_000;
    const status = checks >= 3 || now() >= deadline ? 'unresolved' : 'reconciling';
    const next = status === 'reconciling' ? Math.min(deadline, now() + 10_000) : null;
    run(`UPDATE queue_attempt SET reconciliation_checks=?,reconciliation_state=?,reconciliation_next_check_at=?,${clearLease}
      WHERE queue_item_id=?`, checks, status, next, ref.queueItemID);
    run('UPDATE queue_item SET status=?,reconciliation_due_at=?,row_version=row_version+1,updated_at=? WHERE queue_item_id=?',
      status, next, now(), ref.queueItemID);
    return { scopeIDs: [row.scope_id], value: { queueItemID: ref.queueItemID, status, checks } };
  });

  const complete = (row: Json, source: string) => {
    const attempt = attemptRow(row.queue_item_id);
    run(`INSERT INTO queue_completion(operation_id,message_id,queue_item_id,runtime_key,source,attempt_number,completed_at,completion_json)
      VALUES (?,?,?,?,?,?,?,'{}')`, row.operation_id, attempt.message_id, row.queue_item_id, runtimeKey(), source, attempt.attempt_count, now());
    finishHistory(row.queue_item_id, 'completed');
    run('DELETE FROM queue_item WHERE queue_item_id=?', row.queue_item_id);
    return { queueItemID: row.queue_item_id, operationID: row.operation_id, messageID: attempt.message_id, completed: true };
  };

  const completeAttempt = (ref: LeaseRef & { source?: string }) => workerMutation<Json>(() => {
    const done = one('SELECT * FROM queue_completion WHERE queue_item_id=?', ref.queueItemID);
    if (done) return { value: { queueItemID: done.queue_item_id, operationID: done.operation_id, messageID: done.message_id, completed: true, duplicate: true } };
    const row = leased(ref);
    return { scopeIDs: [row.scope_id], value: complete(row, ref.source ?? 'worker') };
  });

  const confirmByMessage = (input: { directory: string; sessionID: string; messageID: string }) => workerMutation<Json>(() => {
    const directory = normalizeDirectory(input.directory) ?? fail('validation_error');
    const row = one(`SELECT i.* FROM queue_item i JOIN queue_attempt a ON a.queue_item_id=i.queue_item_id JOIN queue_scope s ON s.scope_id=i.scope_id
      WHERE s.runtime_key=? AND s.directory=? AND s.session_id=? AND a.message_id=?`, runtimeKey(), directory, input.sessionID, input.messageID);
    if (!row) return { value: { completed: false } };
    return { scopeIDs: [row.scope_id], value: complete(row, 'event') };
  });

  const recoverExpiredSending = () => workerMutation(() => {
    const rows = many(`SELECT i.queue_item_id,i.scope_id FROM queue_item i JOIN queue_attempt a ON a.queue_item_id=i.queue_item_id
      JOIN queue_scope s ON s.scope_id=i.scope_id WHERE s.runtime_key=? AND i.status='sending'
      AND (a.lease_expires_at IS NULL OR a.lease_expires_at<=?)`, runtimeKey(), now());
    releaseSending(rows);
    return { scopeIDs: rows.map((row) => row.scope_id), value: { recovered: rows.length } };
  });

  /**
   * One claim → send → settle step. `send` delivers primary targets; assistant targets go through
   * the assistant port with their captured config. A post that may have been accepted is never resent.
   */
  const dispatchNext = async (input: {
    owner: string;
    createMessageID: () => string;
    send: (message: { item: Json; messageID: string }) => Promise<{ ok: boolean; status?: number }>;
    materialize: (item: Json) => Promise<Json[]>;
    sendAssistant?: AssistantDeliveryPort['sendWithCapturedConfig'];
    queueItemID?: string;
  }) => {
    const claim = claimNext({ owner: input.owner, queueItemID: input.queueItemID });
    if (!claim) return null;
    const item = claim.item as Json;
    const ref: LeaseRef = { queueItemID: item.queueItemID, leaseToken: claim.leaseToken, fenceGeneration: claim.fenceGeneration };
    const assistant = item.deliveryTarget.kind === 'assistant';
    if (item.deliveryTarget.kind === 'malformed' || (assistant && (!item.deliveryConfig || !validDeliveryParts(item.deliveryParts, true)))) {
      return settle('failed', { ...ref, errorCode: 'malformed_target' });
    }
    let begun = false;
    try {
      const parts = await input.materialize(item);
      if (assistant && !validDeliveryParts(parts)) return settle('failed', { ...ref, errorCode: 'malformed_target' });
      const sendAssistant = input.sendAssistant ?? assistants?.sendWithCapturedConfig;
      if (assistant && !sendAssistant) return settle('failed', { ...ref, errorCode: 'stale_target' });
      const messageID = input.createMessageID();
      beginAttempt({ ...ref, messageID });
      begun = true;
      const result = assistant
        ? await sendAssistant!({ deliveryTarget: item.deliveryConfig, messageID, parts })
        : await input.send({ item: { ...item, parts }, messageID });
      const status = result.status as number | undefined;
      if (!result.ok && status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        return settle('failed', { ...ref, errorCode: `http_${status}` });
      }
      return settle('reconciling', ref);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'lease_lost') return null;
      if (code === 'stale_target') return settle('failed', { ...ref, errorCode: 'stale_target' });
      if (begun) return settle('reconciling', { ...ref, errorCode: 'transport' });
      return requeue({ ...ref, dueAt: now() + 2_000, errorCode: 'pre_dispatch' });
    }
  };

  // -- worker --------------------------------------------------------------

  const materializeItem = async (item: Json): Promise<Json[]> => {
    const file = async (attachment: Json | undefined) => {
      if (!attachment || !options.attachments) return fail('attachment_unavailable');
      return options.attachments.materialize(attachment);
    };
    if (item.deliveryTarget.kind !== 'assistant') {
      return [{ type: 'text', text: item.content }, ...await Promise.all((item.attachments as Json[]).map(file))];
    }
    return Promise.all((item.deliveryParts as Json[]).map(async (part) => {
      if (part.type === 'text' || typeof part.url === 'string') return part;
      const { url } = await file((item.attachments as Json[]).find((entry) => entry.attachmentID === part.attachmentID));
      return { type: 'file', mime: part.mime, url };
    }));
  };

  /** Head of every active scope that has due waiting work. */
  const dueHeads = () => many(`SELECT i.queue_item_id,i.manual_dispatch_requested,s.session_id FROM queue_item i
    JOIN queue_scope s ON s.scope_id=i.scope_id WHERE s.runtime_key=? AND s.worktree_state='active'
    AND i.status IN ('queued','retrying') AND i.due_at<=?
    AND i.position=(SELECT MIN(peer.position) FROM queue_item peer WHERE peer.scope_id=i.scope_id AND peer.status IN ('queued','retrying'))
    ORDER BY i.due_at,i.created_at,i.queue_item_id`, runtimeKey(), now());

  /** Recover → dispatch idle scopes → reconcile. One failing item never blocks the others. */
  const runDispatchCycle = async (deps: DispatchCycleDeps) => {
    const owner = deps.owner ?? `gateway-${process.pid}`;
    const report = (error: unknown) => {
      if ((error as { code?: string }).code !== 'lease_lost') {
        console.warn('[message-queue] dispatch cycle step failed', (error as { code?: string }).code ?? 'error');
      }
    };
    const { recovered } = recoverExpiredSending();
    let dispatched = 0;
    let confirmed = 0;
    const heads = getAuthority().authority === 'active' ? dueHeads() : [];
    for (let offset = 0; offset < heads.length; offset += DISPATCH_CONCURRENCY) {
      await Promise.all(heads.slice(offset, offset + DISPATCH_CONCURRENCY).map(async (head) => {
        try {
          if (head.manual_dispatch_requested !== 1 && await deps.isSessionBusy?.(head.session_id)) return;
          const result = await dispatchNext({
            owner,
            queueItemID: head.queue_item_id,
            createMessageID: deps.createMessageID ?? createAscendingMessageID,
            materialize: deps.materialize ?? materializeItem,
            send: deps.deliverPrompt,
            sendAssistant: deps.deliverAssistant,
          });
          if (result) dispatched += 1;
        } catch (error) {
          report(error);
        }
      }));
    }
    for (let checked = 0; checked < QUEUE_LIMITS.items; checked += 1) {
      const claim = claimDueReconcile({ owner });
      if (!claim) break;
      const item = claim.item as Json;
      const ref: LeaseRef = { queueItemID: item.queueItemID, leaseToken: claim.leaseToken, fenceGeneration: claim.fenceGeneration };
      try {
        // A failed lookup is not a miss: the lease expires and the check is repeated.
        if (await deps.findMessage?.({ item, messageID: item.messageID })) {
          completeAttempt({ ...ref, source: 'query' });
          confirmed += 1;
        } else {
          recordReconcileMiss(ref);
        }
      } catch (error) {
        report(error);
      }
    }
    return { recovered, dispatched, confirmed };
  };

  /** Runs non-overlapping cycles until stopped; `stop` waits for the cycle in flight. */
  const startWorker = (deps: DispatchCycleDeps, { intervalMs = 1_000 }: { intervalMs?: number } = {}) => {
    let flight: Promise<void> | null = null;
    let stopped = false;
    const wake = (): Promise<void> => {
      if (stopped) return Promise.resolve();
      flight ??= runDispatchCycle(deps)
        .then(() => {}, (error) => console.warn('[message-queue] dispatch cycle failed', (error as { code?: string }).code ?? 'error'))
        .finally(() => { flight = null; });
      return flight;
    };
    const timer = setInterval(() => void wake(), intervalMs);
    timer.unref?.();
    void wake();
    return {
      wake,
      stop: async () => {
        stopped = true;
        clearInterval(timer);
        await flight;
      },
    };
  };

  /** Confirms queued sends from upstream user-message events. Returns an unsubscribe handle. */
  const bindEventBusConfirmation = (eventBus: Pick<CanonicalEventBusService, 'subscribe' | 'onEvent'>) => {
    const confirm = (event: CanonicalEvent) => {
      if (event.targetHostId || (event.type !== 'message.updated' && event.type !== 'session.updated')) return;
      const properties = event.properties as Json;
      const message = event.type === 'message.updated' ? properties.info ?? properties.message : undefined;
      if (message && (message.role ?? message.type) !== 'user') return;
      const messageID = message?.id ?? properties.messageID;
      const sessionID = event.sessionId ?? properties.sessionID ?? message?.sessionID;
      const directory = event.directory ?? properties.directory;
      if (!isString(messageID) || !isString(sessionID) || !normalizeDirectory(directory)) return;
      try {
        confirmByMessage({ directory: directory as string, sessionID, messageID });
      } catch (error) {
        console.warn('[message-queue] event confirmation failed', (error as { code?: string }).code ?? 'error');
      }
    };
    if (eventBus.onEvent) {
      return eventBus.onEvent(confirm);
    }
    const fiber = Effect.runFork(eventBus.subscribe().pipe(Stream.runForEach((event) => Effect.sync(() => confirm(event)))));
    return () => { void Effect.runPromise(Fiber.interrupt(fiber)); };
  };

  // -- attachment uploads --------------------------------------------------

  const createAttachmentUpload = (input: { expiresAt?: number } = {}) => {
    const expiresAt = input.expiresAt ?? now() + 60 * 60 * 1000;
    check(isCount(expiresAt) && expiresAt > now());
    const uploadID = crypto.randomUUID();
    const uploadToken = crypto.randomUUID();
    run("INSERT INTO attachment_upload(upload_id,runtime_key,state,upload_token,expires_at,created_at) VALUES (?,?,'staging',?,?,?)",
      uploadID, runtimeKey(), uploadToken, expiresAt, now());
    return { uploadID, uploadToken, expiresAt };
  };

  const getAttachmentUpload = (uploadID: string, uploadToken: unknown) => {
    check(isString(uploadToken));
    const row = one('SELECT * FROM attachment_upload WHERE upload_id=? AND runtime_key=? AND upload_token=?', uploadID, runtimeKey(), uploadToken);
    check(row && row.expires_at >= now(), 'attachment_unavailable');
    return { uploadID, state: row!.state as string, expiresAt: row!.expires_at as number };
  };

  const markAttachmentReady = (input: { uploadID: string; uploadToken: string; storageKey: string; sizeBytes: number }) => db.transaction(() => {
    check(HASH.test(input.storageKey) && isCount(input.sizeBytes));
    check(input.sizeBytes <= QUEUE_LIMITS.attachmentBytes, 'attachment_store_max_bytes');
    check(getAttachmentUpload(input.uploadID, input.uploadToken).state === 'staging', 'attachment_unavailable');
    run(`INSERT INTO attachment_object(object_hash,storage_key,size_bytes,created_at,last_referenced_at) VALUES (?,?,?,?,?)
      ON CONFLICT(object_hash) DO UPDATE SET last_referenced_at=excluded.last_referenced_at`,
    input.storageKey, input.storageKey, input.sizeBytes, now(), now());
    run("UPDATE attachment_upload SET state='ready',object_hash=?,storage_key=?,size_bytes=?,ready_at=? WHERE upload_id=?",
      input.storageKey, input.storageKey, input.sizeBytes, now(), input.uploadID);
    return { uploadID: input.uploadID, state: 'ready', objectHash: input.storageKey, storageKey: input.storageKey, sizeBytes: input.sizeBytes };
  });

  const getItemAttachment = (queueItemID: string, attachmentID: string) => {
    owned(queueItemID);
    return attachmentsFor(queueItemID).find((entry) => entry.attachmentID === attachmentID) ?? fail('not_found');
  };

  /** Drops unreferenced object rows and returns their storage keys for file deletion. */
  const collectAttachmentGarbage = () => db.transaction(() => {
    run("UPDATE attachment_upload SET state='expired' WHERE state IN ('staging','ready') AND expires_at<?", now());
    const dead = many(`SELECT o.object_hash,o.storage_key FROM attachment_object o
      WHERE NOT EXISTS (SELECT 1 FROM queue_attachment a WHERE a.object_hash=o.object_hash)
      AND NOT EXISTS (SELECT 1 FROM attachment_upload u WHERE u.object_hash=o.object_hash AND u.state='ready') LIMIT 256`);
    for (const row of dead) run('DELETE FROM attachment_object WHERE object_hash=?', row.object_hash);
    return dead.map((row) => row.storage_key as string);
  });

  // -- import state machine ------------------------------------------------

  const importRow = (importID: unknown, key: string) =>
    one('SELECT * FROM queue_import WHERE import_id=? AND runtime_key=?', importID ?? null, key) ?? fail('not_found');
  const importCommit = (row: Json) => ({
    revision: row.commit_revision, importID: row.import_id, manifestHash: row.commit_manifest_hash,
    generation: row.commit_generation, activationEpoch: row.commit_activation_epoch, added: row.commit_added,
  });
  const stagedRows = (importID: string) => many('SELECT * FROM queue_import_item WHERE import_id=? ORDER BY scope_ordinal,item_ordinal', importID);
  const manifestOf = (rows: Json[]) => sha256(canonical(rows.map((row) => ({
    scopeOrdinal: row.scope_ordinal, itemOrdinal: row.item_ordinal, payloadHash: row.payload_hash,
  })))!);

  const createImport = (input: any) => receipted(input, 'queue:import:create', (revision, key) => {
    check(onlyKeys(input, 'requestID kind clientID snapshotHash itemCount protocol expectedGeneration')
      && ['activation', 'late'].includes(input.kind) && isString(input.clientID) && HASH.test(input.snapshotHash)
      && isCount(input.itemCount) && input.itemCount <= QUEUE_LIMITS.items && input.protocol === 4 && isCount(input.expectedGeneration));
    check(authorityRow(key).generation === input.expectedGeneration, 'generation_conflict');
    run("UPDATE queue_import SET state='expired' WHERE runtime_key=? AND state IN ('staging','sealed') AND expires_at<?", key, now());
    const existing = one(`SELECT * FROM queue_import WHERE runtime_key=? AND kind=? AND client_id=? AND snapshot_hash=?
      AND state IN ('staging','sealed','committed')`, key, input.kind, input.clientID, input.snapshotHash);
    if (existing) {
      return {
        revision, importID: existing.import_id, state: existing.state, duplicate: true,
        ...(existing.state === 'committed' ? { manifestHash: existing.commit_manifest_hash, commit: importCommit(existing) } : {}),
      };
    }
    const importID = crypto.randomUUID();
    run(`INSERT INTO queue_import(import_id,runtime_key,kind,client_id,snapshot_hash,item_count,protocol,expected_generation,state,
      created_at,expires_at) VALUES (?,?,?,?,?,?,4,?,'staging',?,?)`, importID, key, input.kind, input.clientID, input.snapshotHash,
    input.itemCount, input.expectedGeneration, now(), now() + 60 * 60 * 1000);
    return { revision, importID, state: 'staging' };
  }, false);

  const getImportDetails = (importID: string) => {
    const row = importRow(importID, runtimeKey());
    return {
      state: row.state, manifestHash: row.manifest_hash ?? undefined, itemCount: row.item_count,
      ...(row.state === 'committed' ? { commit: importCommit(row) } : {}),
      staged: stagedRows(importID).map((item) => ({ scopeOrdinal: item.scope_ordinal, itemOrdinal: item.item_ordinal, payloadHash: item.payload_hash })),
    };
  };

  const stageImport = (input: any) => receipted(input, 'queue:import:stage', (revision, key) => {
    check(onlyKeys(input, 'requestID importID scopeOrdinal itemOrdinal payload payloadHash')
      && isCount(input.scopeOrdinal) && isCount(input.itemOrdinal) && isPlainObject(input.payload));
    const imported = importRow(input.importID, key);
    check(imported.expires_at >= now() && ['staging', 'sealed'].includes(imported.state), 'not_found');
    const payload = canonical(input.payload) ?? fail('validation_error');
    const hash = sha256(payload);
    check(input.payloadHash === undefined || input.payloadHash === hash);
    const existing = one('SELECT * FROM queue_import_item WHERE import_id=? AND scope_ordinal=? AND item_ordinal=?',
      input.importID, input.scopeOrdinal, input.itemOrdinal);
    if (existing) {
      check(existing.payload_hash === hash, 'idempotency_conflict');
      return { revision, importID: input.importID, staged: true, duplicate: true };
    }
    check(imported.state === 'staging' && count('SELECT COUNT(*) AS count FROM queue_import_item WHERE import_id=?', input.importID) < imported.item_count);
    const { scope, item } = input.payload;
    validateAdmission({ requestID: 'import-validation', scope, item });
    run(`INSERT INTO queue_import_item(import_id,scope_ordinal,item_ordinal,queue_item_id,operation_id,message_id,payload_json,payload_hash)
      VALUES (?,?,?,?,?,?,?,?)`, input.importID, input.scopeOrdinal, input.itemOrdinal, item.queueItemID, item.operationID, item.messageID, payload, hash);
    return { revision, importID: input.importID, staged: true };
  }, false);

  const sealImport = (input: any) => receipted(input, 'queue:import:seal', (revision, key) => {
    check(onlyKeys(input, 'requestID importID'));
    const imported = importRow(input.importID, key);
    check(imported.expires_at >= now() && ['staging', 'sealed'].includes(imported.state), 'not_found');
    const rows = stagedRows(input.importID);
    check(rows.length === imported.item_count);
    // Ordinals must be dense: scopes 0..n, items 0..m inside each scope.
    check(rows.every((row, index) => {
      const previous = rows[index - 1];
      if (!previous) return row.scope_ordinal === 0 && row.item_ordinal === 0;
      return row.scope_ordinal === previous.scope_ordinal
        ? row.item_ordinal === previous.item_ordinal + 1
        : row.scope_ordinal === previous.scope_ordinal + 1 && row.item_ordinal === 0;
    }));
    const manifestHash = manifestOf(rows);
    run("UPDATE queue_import SET state='sealed',manifest_hash=?,sealed_at=? WHERE import_id=?", manifestHash, now(), input.importID);
    return { revision, importID: input.importID, manifestHash, state: 'sealed', itemCount: rows.length };
  }, false);

  const abandonImport = (input: any) => receipted(input, 'queue:import:abandon', (revision, key) => {
    check(onlyKeys(input, 'requestID importID'));
    importRow(input.importID, key);
    run("UPDATE queue_import SET state='abandoned' WHERE import_id=? AND state IN ('staging','sealed')", input.importID);
    return { revision, importID: input.importID, state: 'abandoned' };
  }, false);

  const commitImport = (input: any, kind: 'activation' | 'late') => receipted(input, `queue:import:${kind}`, (revision, key) => {
    check(onlyKeys(input, 'requestID importID expectedGeneration manifestHash protocol') && isCount(input.expectedGeneration)
      && input.protocol === 4 && HASH.test(input.manifestHash));
    const imported = importRow(input.importID, key);
    check(imported.kind === kind, 'not_found');
    if (imported.state === 'committed') return importCommit(imported);
    check(imported.state === 'sealed' && imported.expires_at >= now(), 'not_found');
    const authority = authorityRow(key);
    check(imported.manifest_hash === input.manifestHash && imported.expected_generation === input.expectedGeneration
      && authority.generation === input.expectedGeneration, 'generation_conflict');
    check(kind === 'activation' ? authority.authority === 'shadow' : authority.authority !== 'shadow', 'authority_conflict');
    const rows = stagedRows(input.importID);
    check(rows.length === imported.item_count && manifestOf(rows) === imported.manifest_hash);
    const touched: string[] = [];
    for (const staged of rows) {
      const { scope: scopeInput, item } = JSON.parse(staged.payload_json) as Json;
      const { attachments, target } = validateAdmission({ requestID: 'import-validation', scope: scopeInput, item });
      const known = [
        ...many(`SELECT i.queue_item_id,i.operation_id FROM queue_item i JOIN queue_attempt a ON a.queue_item_id=i.queue_item_id
          WHERE i.queue_item_id=? OR i.operation_id=? OR a.message_id=?`, item.queueItemID, item.operationID, item.messageID),
        ...many('SELECT queue_item_id,operation_id FROM queue_completion WHERE queue_item_id=? OR operation_id=? OR message_id=?',
          item.queueItemID, item.operationID, item.messageID),
      ];
      if (known.length) {
        check(known.every((row) => row.queue_item_id === item.queueItemID && row.operation_id === item.operationID), 'idempotency_conflict');
        continue;
      }
      const scope = ensureScope(scopeInput, key);
      insertItem(scope, item, target, attachments, key, true);
      touched.push(scope.scope_id);
    }
    const activating = kind === 'activation';
    const generation = authority.generation + (activating ? 1 : 0);
    const epoch = authority.activation_epoch + (activating ? 1 : 0);
    if (activating) {
      run(`INSERT INTO queue_runtime(runtime_key,authority,generation,activation_epoch,activated_at,manifest_hash,protocol,updated_at)
        VALUES (?,'active',?,?,?,?,4,?) ON CONFLICT(runtime_key) DO UPDATE SET authority=excluded.authority,generation=excluded.generation,
        activation_epoch=excluded.activation_epoch,activated_at=COALESCE(queue_runtime.activated_at,excluded.activated_at),
        manifest_hash=excluded.manifest_hash,protocol=4,updated_at=excluded.updated_at`, key, generation, epoch, now(), imported.manifest_hash, now());
    }
    run(`UPDATE queue_import SET state='committed',committed_at=?,commit_generation=?,commit_activation_epoch=?,commit_added=?,
      commit_manifest_hash=?,commit_revision=? WHERE import_id=?`, now(), generation, epoch, touched.length, imported.manifest_hash, revision, input.importID);
    touchScopes(touched, revision);
    return { revision, importID: input.importID, manifestHash: imported.manifest_hash, generation, activationEpoch: epoch, added: touched.length };
  });

  // Sends interrupted by a restart are reconciled, never blindly replayed.
  recoverExpiredSending();

  return {
    snapshot, getScope, admit, edit, remove, manualSend, reorder,
    reserveForEdit, releaseEditReservation, renewEditReservation, reservedRemove,
    getWorktreeOrder: (projectDirectory: unknown) => getWorktreeOrder(projectDirectory),
    setWorktreeOrder, setWorktreeState,
    getAuthority,
    setAuthority: (authority: 'shadow' | 'active' | 'paused', expectedGeneration: number) => setAuthority(authority, expectedGeneration),
    pauseAuthority: (input: Json) => setAuthority('paused', input?.expectedGeneration, 'active'),
    resumeAuthority: (input: Json) => setAuthority('active', input?.expectedGeneration, 'paused'),
    claimNext, renewLease, beginAttempt, requeue, completeAttempt, confirmByMessage, claimDueReconcile, recordReconcileMiss,
    recoverExpiredSending, dispatchNext, runDispatchCycle, startWorker, bindEventBusConfirmation,
    markFailed: (ref: LeaseRef & { errorCode?: string }) => settle('failed', ref),
    markAmbiguous: (ref: LeaseRef & { errorCode?: string }) => settle('reconciling', ref),
    createAttachmentUpload, getAttachmentUpload, markAttachmentReady, getItemAttachment, collectAttachmentGarbage,
    createImport, getImportDetails, stageImport, sealImport, abandonImport,
    activateImport: (input: Json) => commitImport(input, 'activation'),
    commitLateImport: (input: Json) => commitImport(input, 'late'),
    setAssistantDelivery: (port: AssistantDeliveryPort | null) => { assistants = port; },
  };
};

export type MessageQueueApi = ReturnType<typeof createMessageQueueService>;

export interface MessageQueueDomain {
  readonly queue: MessageQueueApi;
  readonly attachments: AttachmentStore;
}

export class MessageQueueService extends Context.Service<MessageQueueService, MessageQueueDomain>()(
  '@yuriai/gateway/sessions/MessageQueueService',
) {}

export const MessageQueueServiceLive = Layer.effect(
  MessageQueueService,
  Effect.gen(function* () {
    const config = yield* GatewayConfig;
    const sqlite = yield* SqliteManager;
    const upstream = yield* SessionUpstream;
    const bus = yield* CanonicalEventBus;
    const db = yield* sqlite.open(config.messageQueueDbPath);
    const attachments = createAttachmentStore(config.messageQueueAttachmentRoot);
    const queue = yield* Effect.try({
      try: () => createMessageQueueService({
        db,
        apiBaseUrl: upstream.apiBaseUrl,
        attachments,
        onRevision: (revision) => {
          Effect.runFork(bus.publish({
            type: 'yuri:message-queue-changed',
            properties: { revision, occurredAt: Date.now() },
            persist: false,
          }));
        },
      }),
      catch: (cause) => cause as Error,
    });
    const unbind = queue.bindEventBusConfirmation(bus);
    yield* Effect.addFinalizer(() => Effect.sync(unbind));
    // Startup is the one moment no upload can be racing the sweep.
    yield* Effect.promise(() => Promise.all(queue.collectAttachmentGarbage().map(attachments.remove)));
    return { queue, attachments };
  }),
);

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

const STATUS: Record<string, number> = {
  validation_error: 400, malformed_target: 400, attachment_store_size_mismatch: 400, attachment_store_hash_mismatch: 400,
  not_found: 404, attachment_unavailable: 404,
  revision_conflict: 409, row_version_conflict: 409, idempotency_conflict: 409, generation_conflict: 409, authority_conflict: 409,
  scope_locked: 409, scope_limit: 409, scope_item_limit: 409, item_limit: 409, reserved: 409, reservation_expired: 409,
  reservation_generation_conflict: 409, reservation_token_mismatch: 409, stale_target: 409, attachment_store_upload_exists: 409,
  attachment_total_limit: 413, admission_payload_limit: 413, attachment_store_max_bytes: 413,
};

export const registerMessageQueueRoutes = (router: GatewayRouter, domain: MessageQueueDomain) => {
  const { queue, attachments } = domain;
  const prefix = '/api/yuri/message-queue';
  const guard = async (action: () => unknown): Promise<Response> => {
    try {
      const result = await action();
      return result instanceof Response ? result : json(result);
    } catch (error) {
      const status = error instanceof MessageQueueError ? STATUS[error.code] ?? 500 : 500;
      if (status === 500) console.error('[message-queue] route failed', error);
      return json({ code: status === 500 ? 'internal_error' : (error as MessageQueueError).code }, status);
    }
  };
  const read = (suffix: string, action: (ctx: RouteContext) => unknown) =>
    router.get(`${prefix}${suffix}`, route((ctx) => guard(() => action(ctx))));
  const write = (method: 'post' | 'put' | 'patch' | 'delete', suffix: string, action: (body: Json, params: Record<string, string>) => unknown) =>
    router[method](`${prefix}${suffix}`, bodyRoute((ctx, body) => guard(() => action(body, ctx.params)), QUEUE_LIMITS.admissionBytes + 2 * MB));
  const number = (ctx: RouteContext, name: string, fallback?: number) => (ctx.query.has(name) ? Number(ctx.query.get(name)) : fallback);

  read('/status', () => ({ capability: true, ...queue.getAuthority() }));
  read('', () => queue.snapshot());
  read('/scopes/:scopeID', (ctx) => queue.getScope(ctx.params.scopeID!, {
    offset: number(ctx, 'offset', 0), limit: number(ctx, 'limit', QUEUE_LIMITS.scopePage), expectedRevision: number(ctx, 'expectedRevision'),
  }));
  write('put', '/scopes/:scopeID/order', (body, params) => queue.reorder({ ...body, scopeID: params.scopeID }));

  write('post', '/items', (body) => queue.admit(body));
  write('patch', '/items/:id', (body, params) => queue.edit({ ...body, queueItemID: params.id }));
  write('delete', '/items/:id', (body, params) => queue.remove({ ...body, queueItemID: params.id }));
  write('post', '/items/:id/reserve', (body, params) => queue.reserveForEdit({ ...body, queueItemID: params.id }));
  write('post', '/items/:id/release', (body, params) => queue.releaseEditReservation({ ...body, queueItemID: params.id }));
  write('post', '/items/:id/send', (body, params) => queue.manualSend({ ...body, queueItemID: params.id }));
  write('post', '/items/:id/edit-reservations/:token/renew', (body, params) =>
    queue.renewEditReservation({ ...body, queueItemID: params.id, token: params.token }));
  write('delete', '/items/:id/reserved-remove', (body, params) => queue.reservedRemove({ ...body, queueItemID: params.id }));

  read('/items/:id/attachments/:aid/content', async (ctx) => {
    const attachment = queue.getItemAttachment(ctx.params.id!, ctx.params.aid!);
    // Server-path attachments stay on disk for dispatch; only uploaded bytes are served back.
    if (attachment.locator.kind !== 'upload') return fail('attachment_unavailable');
    const { file, size } = await attachments.open(attachment.locator.storageKey);
    return new Response(new Uint8Array(await fsp.readFile(file)), {
      headers: {
        'Content-Type': attachment.mimeType,
        'Content-Length': String(size),
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  read('/worktrees/order', (ctx) => queue.getWorktreeOrder(ctx.query.get('projectDirectory')));
  write('put', '/worktrees/order', (body) => queue.setWorktreeOrder(body));

  write('post', '/attachments/uploads', (body) => queue.createAttachmentUpload(body));
  router.put(`${prefix}/attachments/uploads/:uploadID`, route((ctx) => guard(async () => {
    const uploadID = ctx.params.uploadID!;
    const uploadToken = ctx.headers.get('x-message-queue-upload-token') ?? '';
    check(queue.getAttachmentUpload(uploadID, uploadToken).state === 'staging', 'attachment_unavailable');
    const stored = await attachments.write({
      uploadID,
      stream: ctx.request.body as AsyncIterable<Uint8Array> | null,
      expectedSize: Number(ctx.headers.get('x-message-queue-content-length') ?? ctx.headers.get('content-length')),
      expectedSha256: ctx.headers.get('x-message-queue-sha256') ?? undefined,
    });
    return queue.markAttachmentReady({ uploadID, uploadToken, storageKey: stored.storageKey, sizeBytes: stored.size });
  })));

  write('post', '/imports', (body) => queue.createImport(body));
  read('/imports/:importID', (ctx) => queue.getImportDetails(ctx.params.importID!));
  const imports = { items: queue.stageImport, seal: queue.sealImport, activate: queue.activateImport, 'late-commit': queue.commitLateImport, abandon: queue.abandonImport };
  for (const [action, apply] of Object.entries(imports)) {
    write('post', `/imports/:importID/${action}`, (body, params) => apply({ ...body, importID: params.importID }));
  }
  write('post', '/authority/pause', (body) => queue.pauseAuthority(body));
  write('post', '/authority/resume', (body) => queue.resumeAuthority(body));
};
