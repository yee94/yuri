import { createHash, randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import { GatewayHttpError, GatewayNotFoundError, GatewayValidationError } from '../../core/errors.ts';
import type { RouteContext, RouteHandler } from '../../core/router.ts';
import type { SqliteDb } from '../../core/sqlite.ts';

export const invalid = (message: string, field?: string) =>
  new GatewayValidationError({ code: 'validation_error', message, field });

export const httpError = (status: number, code: string, message: string = code) =>
  new GatewayHttpError({ status, code, message });

export const notFound = (resource: string) =>
  new GatewayNotFoundError({ resource, message: `${resource} not found` });

export const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

export const newId = (prefix: string) => `${prefix}_${randomUUID()}`;

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function requireText(value: unknown, field: string, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw invalid(`${field} is required and must be at most ${max} characters`, field);
  }
  return value.trim();
}

export function optionalText(value: unknown, field: string, max = 256): string | null {
  if (value === undefined || value === null || value === '') return null;
  return requireText(value, field, max);
}

export async function readObject(request: Request, maxBytes = 10 * 1024 * 1024): Promise<Record<string, unknown>> {
  const bytes = await readBytes(request, maxBytes);
  if (!bytes.byteLength) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw invalid('Request body must be valid JSON');
  }
  if (!isPlainObject(parsed)) throw invalid('Request body must be a JSON object');
  return parsed;
}

/** Bounded raw-body read; stops consuming as soon as the limit is crossed. */
export async function readBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const tooLarge = () => httpError(413, 'payload_too_large', `Payload exceeds ${maxBytes} bytes`);
  if (Number(request.headers.get('content-length') || 0) > maxBytes) throw tooLarge();
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Route adapter: a plain async handler; thrown gateway errors map to their HTTP status. */
export const route = (
  work: (ctx: RouteContext) => Response | Promise<Response>,
): RouteHandler => (ctx) =>
  Effect.tryPromise({
    try: async () => work(ctx),
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  });

export const json = (body: unknown, status = 200, headers?: Record<string, string>) =>
  Response.json(body, { status, headers });

export function addColumn(db: SqliteDb, table: string, column: string, definition: string): void {
  const present = db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column);
  if (!present) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export const LEASE_TTL_MS = 60_000;

/**
 * Single-row process lease: another process sharing the database cannot take over
 * while the current owner keeps renewing.
 */
export function createProcessLease(db: SqliteDb, table: string, owner: string = randomUUID()) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
    id INTEGER PRIMARY KEY CHECK(id=1),
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`);
  return {
    owner,
    acquire: (now: number) =>
      db
        .prepare(
          `INSERT INTO ${table}(id,owner,expires_at) VALUES (1,?,?)
           ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at
           WHERE ${table}.owner=excluded.owner OR ${table}.expires_at<=?`,
        )
        .run(owner, now + LEASE_TTL_MS, now).changes > 0,
    owns: (now: number) =>
      Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE id=1 AND owner=? AND expires_at>?`).get(owner, now)),
    release: () => {
      db.prepare(`DELETE FROM ${table} WHERE owner=?`).run(owner);
    },
  };
}
