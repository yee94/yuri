/**
 * Assistant contact attachment ownership + descriptors.
 * Bytes live in the content-addressed store under dataDir/prompt-attachments.
 * The DB only stores controlled relative paths + opaque attachment IDs.
 */
import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getContactGeneration, type ContactDb } from './contact-store.ts';

/**
 * Not a product limit: uploads are buffered in memory before the content-addressed write,
 * so this only guards the Buffer ceiling. Files above the inline threshold are never
 * sent to the model as bytes; they are referenced by their on-disk path instead.
 */
export const CONTACT_ATTACHMENT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** Files up to this size are inlined as data URLs for the model; larger ones are referenced by path. */
export const CONTACT_ATTACHMENT_INLINE_MAX_BYTES = 20 * 1024 * 1024;
/** Total inlined file bytes per contact send (referenced-by-path files do not count). */
export const CONTACT_ATTACHMENT_TURN_BUDGET_BYTES = 50 * 1024 * 1024;

const ATTACHMENT_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const SHA256 = /^[a-f0-9]{64}$/;
const MIME = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const OPEN_NOFOLLOW = fsConstants.O_NOFOLLOW || 0;

/** Passive image types safe for Content-Disposition: inline. */
const SAFE_INLINE_IMAGE_MIME = new Set([
  'image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp',
  'image/bmp', 'image/avif', 'image/heic', 'image/heif',
]);

export interface ContactAttachmentRow {
  attachment_id: string;
  assistant_id: string;
  generation: number;
  sha256: string;
  size: number;
  mime: string;
  filename: string | null;
  relative_path: string;
  upload_id: string | null;
  retired_at: number | null;
  created_at: number;
}

/** Public descriptor — never includes filesystem paths. */
export interface ContactAttachmentDescriptor {
  type: 'file';
  attachmentID: string;
  sha256: string;
  size: number;
  mime: string;
  generation?: number;
  filename?: string;
}

export interface ContactAttachmentReceipt {
  assistantID: string;
  uploadID: string;
  generation: number;
  currentGeneration: number;
  state: 'committed' | 'inflight' | 'retired' | 'not_found';
  descriptor: ContactAttachmentDescriptor | null;
}

export interface PutContactAttachmentInput {
  bytes?: Uint8Array;
  stream?: AsyncIterable<Uint8Array>;
  mime?: string | null;
  /** Already URI-decoded. */
  filename?: string | null;
  /** Required with `stream`; derived from `bytes` otherwise. */
  sha256?: string | null;
  /** Required with `stream`; derived from `bytes` otherwise. */
  size?: number | null;
  /** Contact generation captured by the caller before the upload started. */
  expectedGeneration?: number | string | null;
  signal?: AbortSignal | null;
  clock?: () => number;
}

type Part = Record<string, any>;

const fail = (code: string, message: string = code): never => {
  throw Object.assign(new Error(message), { code });
};

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

const sha256Hex = (bytes: Uint8Array) => crypto.createHash('sha256').update(bytes).digest('hex');

const bareMime = (mime: unknown) => (typeof mime === 'string' ? mime.split(';', 1)[0]!.trim() : '');

export function isSafeInlineImageMime(mime: unknown): boolean {
  return SAFE_INLINE_IMAGE_MIME.has(bareMime(mime).toLowerCase());
}

/** Magic-byte checks for common raster types; non-image, SVG and HTML are stored unchecked and never inlined. */
export function assertImageContentMatchesMime(bytes: Uint8Array, mime: string): void {
  if (bytes.length === 0) fail('attachment_empty', 'Attachment body is empty');
  const lower = bareMime(mime).toLowerCase();
  const starts = (signature: number[], offset = 0) => signature.every((byte, index) => bytes[offset + index] === byte);
  const matches: Record<string, () => boolean> = {
    'image/png': () => starts([0x89, 0x50, 0x4e, 0x47]) && bytes.length >= 8,
    'image/jpeg': () => starts([0xff, 0xd8, 0xff]),
    'image/jpg': () => starts([0xff, 0xd8, 0xff]),
    'image/gif': () => starts([0x47, 0x49, 0x46]) && bytes.length >= 6,
    'image/webp': () => starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8),
    'image/bmp': () => starts([0x42, 0x4d]),
  };
  if (matches[lower] && !matches[lower]()) fail('attachment_mime_mismatch', `${lower} signature mismatch`);
}

export function ensureContactAttachmentSchema(db: ContactDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS assistant_contact_attachment (
      attachment_id TEXT PRIMARY KEY,
      assistant_id TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT NOT NULL,
      size INTEGER NOT NULL,
      mime TEXT NOT NULL,
      filename TEXT,
      relative_path TEXT NOT NULL,
      upload_id TEXT,
      retired_at INTEGER,
      created_at INTEGER NOT NULL
    );
  `);
  if (!db.prepare('PRAGMA table_info(assistant_contact_attachment)').all().some((column) => column.name === 'retired_at')) {
    db.exec('ALTER TABLE assistant_contact_attachment ADD COLUMN retired_at INTEGER');
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS assistant_contact_attachment_assistant
      ON assistant_contact_attachment(assistant_id, generation, attachment_id);
    CREATE UNIQUE INDEX IF NOT EXISTS assistant_contact_attachment_upload
      ON assistant_contact_attachment(assistant_id, upload_id) WHERE upload_id IS NOT NULL;
  `);
}

export function parseAttachmentFilename(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned || cleaned.length > 512) return null;
  if (cleaned.includes('/') || cleaned.includes('\\') || cleaned.includes('..')) return null;
  return cleaned;
}

const toDescriptor = (row: ContactAttachmentRow): ContactAttachmentDescriptor | null => {
  if (!row.relative_path) return null;
  return {
    type: 'file',
    attachmentID: row.attachment_id,
    sha256: row.sha256,
    size: row.size,
    mime: row.mime,
    ...(Number.isSafeInteger(row.generation) ? { generation: row.generation } : {}),
    ...(row.filename ? { filename: row.filename } : {}),
  };
};

const rowByAttachmentID = (db: ContactDb, attachmentID: unknown): ContactAttachmentRow | null => {
  if (typeof attachmentID !== 'string' || !ATTACHMENT_ID.test(attachmentID.trim())) return null;
  return db.prepare('SELECT * FROM assistant_contact_attachment WHERE attachment_id=?').get(attachmentID.trim()) || null;
};

const rowByUploadID = (db: ContactDb, assistantID: string, uploadID: string): ContactAttachmentRow | null =>
  db.prepare('SELECT * FROM assistant_contact_attachment WHERE assistant_id=? AND upload_id=?').get(assistantID, uploadID) || null;

const parseGeneration = (value: unknown): number => {
  const generation = typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(generation) || (generation as number) < 0) {
    fail('validation_error', 'A nonnegative contact generation is required');
  }
  return generation as number;
};

const assertUploadOwner = (assistantID: unknown, uploadID: unknown) => {
  if (typeof assistantID !== 'string' || !assistantID || typeof uploadID !== 'string' || !ATTACHMENT_ID.test(uploadID)) {
    fail('validation_error', 'Invalid attachment upload owner');
  }
};

const receiptFromRow = (db: ContactDb, row: ContactAttachmentRow): ContactAttachmentReceipt => ({
  assistantID: row.assistant_id,
  uploadID: row.upload_id!,
  generation: row.generation,
  currentGeneration: getContactGeneration(db, row.assistant_id),
  state: row.retired_at != null ? 'retired' : row.relative_path ? 'committed' : 'inflight',
  descriptor: toDescriptor(row),
});

export function getAssistantContactAttachmentReceipt(
  db: ContactDb,
  assistantID: string,
  uploadID: string,
  generation?: number | string | null,
): ContactAttachmentReceipt {
  assertUploadOwner(assistantID, uploadID);
  const expected = generation == null ? null : parseGeneration(generation);
  const row = rowByUploadID(db, assistantID, uploadID);
  if (!row) {
    const currentGeneration = getContactGeneration(db, assistantID);
    return { assistantID, uploadID, generation: expected ?? currentGeneration, currentGeneration, state: 'not_found', descriptor: null };
  }
  if (expected !== null && row.generation !== expected) fail('contact_generation_conflict', 'Upload belongs to another contact generation');
  return receiptFromRow(db, row);
}

/** Fences an upload ID against new admission. Committed ownership and bytes are kept. */
export function retireAssistantContactAttachment(
  db: ContactDb,
  assistantID: string,
  uploadID: string,
  input: { generation?: number; descriptor?: object | null; clock?: () => number } = {},
) {
  assertUploadOwner(assistantID, uploadID);
  const { generation, descriptor = null, clock = Date.now } = input;
  if (generation !== undefined && typeof generation !== 'number') fail('validation_error', 'Retirement generation must be a number');
  const requested = generation === undefined ? null : parseGeneration(generation);
  if (descriptor !== null && (typeof descriptor !== 'object' || Array.isArray(descriptor)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(descriptor)))) {
    fail('validation_error', 'Retirement requires a descriptor or explicit null for an unknown receipt');
  }
  return db.transaction(() => {
    let row = rowByUploadID(db, assistantID, uploadID);
    const current = getContactGeneration(db, assistantID);
    const expected = requested ?? row?.generation ?? current;
    if (expected > current) fail('contact_generation_conflict', 'Future contact generation');
    if (row && row.generation !== expected) fail('contact_generation_conflict', 'Upload belongs to another contact generation');
    if (descriptor !== null) {
      const given = descriptor as Record<string, unknown>;
      const canonical = (row ? toDescriptor(row) : null) as Record<string, unknown> | null;
      if (!canonical || Object.keys(given).some((key) => !Object.hasOwn(canonical, key))
        || Object.keys(canonical).some((key) => !Object.hasOwn(given, key) || given[key] !== canonical[key])) {
        fail('idempotency_conflict', 'Attachment descriptor does not match this exact upload');
      }
    }
    if (!row) {
      // A fence is not an attachment: empty object metadata is never projected as a descriptor.
      db.prepare(`INSERT INTO assistant_contact_attachment(
        attachment_id,assistant_id,generation,sha256,size,mime,relative_path,upload_id,retired_at,created_at
      ) VALUES (?,?,?,'',0,'','',?,?,?)`).run(`retired_${crypto.randomUUID()}`, assistantID, expected, uploadID, clock(), clock());
    } else {
      db.prepare('UPDATE assistant_contact_attachment SET retired_at=COALESCE(retired_at,?) WHERE attachment_id=?').run(clock(), row.attachment_id);
    }
    row = rowByUploadID(db, assistantID, uploadID)!;
    return { ...receiptFromRow(db, row), newAdmissionAllowed: false, ownershipRetained: !!row.relative_path, bytesDeleted: false };
  });
}

/** External GET / admission: assistant match + generation === current live generation. */
export function assertContactAttachmentReadable(
  db: ContactDb,
  { attachmentID, assistantID, allowRetired = false }: { attachmentID: string; assistantID: string; allowRetired?: boolean },
): ContactAttachmentRow {
  const row = rowByAttachmentID(db, attachmentID);
  if (!row || !row.relative_path || row.assistant_id !== assistantID || (!allowRetired && row.retired_at != null)) {
    return fail('not_found', 'Attachment not found');
  }
  if (row.generation !== getContactGeneration(db, assistantID)) return fail('not_found', 'Attachment not found');
  return row;
}

/**
 * Already-admitted execution only: assistant ownership at any generation ≤ current,
 * so an in-flight turn can still materialize after a concurrent wipe.
 */
export function assertContactAttachmentOwned(
  db: ContactDb,
  { attachmentID, assistantID }: { attachmentID: string; assistantID: string },
): ContactAttachmentRow {
  const row = rowByAttachmentID(db, attachmentID);
  if (!row || !row.relative_path || row.assistant_id !== assistantID) return fail('not_found', 'Attachment not found');
  if (row.generation > getContactGeneration(db, assistantID)) return fail('not_found', 'Attachment not found');
  return row;
}

const isInside = (root: string, candidate: string) => candidate === root || candidate.startsWith(`${root}${path.sep}`);

const unsafePath = () => fail('attachment_unsafe_path', 'Unsafe attachment path');

/** Real path of the store root. The root entry itself must not be a symlink. */
async function storeRoot(dataDir: string): Promise<string> {
  if (typeof dataDir !== 'string' || !dataDir.trim()) fail('attachment_store_unavailable', 'Prompt attachment storage is unavailable');
  const root = path.resolve(dataDir.trim(), 'prompt-attachments');
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  const stat = await fsp.lstat(root);
  if (stat.isSymbolicLink()) unsafePath();
  if (!stat.isDirectory()) fail('attachment_store_unavailable', 'Prompt attachment storage is unavailable');
  return fsp.realpath(root);
}

/**
 * Resolve a stored relative path (any layout) under the root, rejecting traversal and
 * symlinked components. With `create`, missing parent directories are made owner-only.
 */
async function trustedPath(root: string, relativePath: string, create = false): Promise<string> {
  const relative = typeof relativePath === 'string' ? relativePath.replace(/\\/g, '/') : '';
  if (!relative || relative.includes('\0') || path.posix.isAbsolute(relative) || path.isAbsolute(relative)) unsafePath();
  const segments = relative.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) unsafePath();
  let current = root;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const leaf = index === segments.length - 1;
    if (!leaf && create) {
      await fsp.mkdir(current, { mode: 0o700 }).catch((error) => {
        if (errorCode(error) !== 'EEXIST') throw error;
      });
    }
    let stat;
    try {
      stat = await fsp.lstat(current);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
      if (leaf) break;
      return fail('attachment_not_found', 'Attachment not found');
    }
    if (stat.isSymbolicLink() || (!leaf && !stat.isDirectory())) unsafePath();
  }
  if (!isInside(root, current)) unsafePath();
  return current;
}

async function readFileNoFollow(absolutePath: string, expectedSize: number): Promise<Buffer> {
  let handle;
  try {
    handle = await fsp.open(absolutePath, fsConstants.O_RDONLY | OPEN_NOFOLLOW);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return fail('attachment_not_found', 'Attachment not found');
    if (errorCode(error) === 'ELOOP') return unsafePath();
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) unsafePath();
    if (stat.size > CONTACT_ATTACHMENT_MAX_BYTES) fail('PROMPT_ATTACHMENT_TOO_LARGE', 'Attachment too large');
    if (stat.size !== expectedSize) fail('PROMPT_ATTACHMENT_SIZE_MISMATCH', 'Attachment size mismatch');
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      // Bounded chunks: a single read cannot exceed 2 GiB - 1.
      const { bytesRead } = await handle.read(buffer, offset, Math.min(1024 * 1024, stat.size - offset), offset);
      if (bytesRead === 0) fail('attachment_read_failed', 'Attachment read truncated');
      offset += bytesRead;
    }
    return buffer;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function readVerified(absolutePath: string, size: number, sha256: string): Promise<Buffer> {
  const buffer = await readFileNoFollow(absolutePath, size);
  if (sha256Hex(buffer) !== sha256) fail('attachment_hash_mismatch', 'Attachment digest mismatch');
  return buffer;
}

/** Atomic content-addressed write. An existing object is re-hashed before reuse. */
async function storeObject(dataDir: string, buffer: Buffer, digest: string): Promise<string> {
  const relativePath = path.posix.join('objects', 'sha256', digest.slice(0, 2), digest);
  const root = await storeRoot(dataDir);
  const absolutePath = await trustedPath(root, relativePath, true);
  try {
    await readVerified(absolutePath, buffer.length, digest);
    return relativePath;
  } catch (error) {
    if (errorCode(error) === 'PROMPT_ATTACHMENT_SIZE_MISMATCH') {
      fail('attachment_hash_mismatch', 'Existing attachment object digest mismatch');
    }
    if (errorCode(error) !== 'attachment_not_found') throw error;
  }
  const directory = path.dirname(absolutePath);
  const temporary = path.join(directory, `.tmp-${digest}-${crypto.randomUUID()}`);
  try {
    const handle = await fsp.open(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | OPEN_NOFOLLOW, 0o600);
    try {
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, offset, Math.min(1024 * 1024, buffer.length - offset), offset);
        if (bytesWritten <= 0) fail('attachment_write_failed', 'Short write while storing attachment');
        offset += bytesWritten;
      }
      await handle.sync();
    } finally {
      await handle.close().catch(() => {});
    }
    await fsp.rename(temporary, absolutePath);
  } catch (error) {
    await fsp.unlink(temporary).catch(() => {});
    throw error;
  }
  await syncDirectory(directory);
  await readVerified(absolutePath, buffer.length, digest);
  return relativePath;
}

/** Some platforms reject directory fsync; those codes are skipped explicitly. */
async function syncDirectory(directory: string): Promise<void> {
  const unsupported = new Set(['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR', 'ENOTDIR']);
  let handle;
  try {
    handle = await fsp.open(directory, fsConstants.O_RDONLY);
    await handle.sync();
  } catch (error) {
    if (!unsupported.has(errorCode(error) ?? '')) throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function collectBytes(
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  expectedSize: number,
  signal: AbortSignal | null | undefined,
): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of source) {
    if (signal?.aborted) fail('PROMPT_ATTACHMENT_ABORTED', 'Upload aborted');
    size += chunk.byteLength;
    if (size > expectedSize) fail('PROMPT_ATTACHMENT_SIZE_MISMATCH', 'Attachment size mismatch');
    chunks.push(chunk);
  }
  if (signal?.aborted) fail('PROMPT_ATTACHMENT_ABORTED', 'Upload aborted');
  if (size !== expectedSize) fail('PROMPT_ATTACHMENT_SIZE_MISMATCH', 'Attachment size mismatch');
  return Buffer.concat(chunks, size);
}

export async function putAssistantContactAttachment(
  db: ContactDb,
  dataDir: string,
  assistantID: string,
  uploadID: string,
  input: PutContactAttachmentInput,
): Promise<ContactAttachmentDescriptor> {
  if (typeof assistantID !== 'string' || !assistantID) fail('validation_error', 'assistantID required');
  if (typeof uploadID !== 'string' || !ATTACHMENT_ID.test(uploadID.trim())) fail('validation_error', 'uploadID is invalid');
  const upload = uploadID.trim();
  const { bytes, stream, signal, clock = Date.now } = input;
  if (!bytes === !stream) fail('attachment_invalid_body', 'Provide attachment bytes or a stream');

  const generation = input.expectedGeneration == null
    ? getContactGeneration(db, assistantID)
    : parseGeneration(input.expectedGeneration);
  const checkGeneration = () => {
    if (getContactGeneration(db, assistantID) !== generation) {
      fail('contact_generation_conflict', 'Contact generation changed during upload');
    }
  };
  checkGeneration();

  const size = input.size ?? bytes?.byteLength ?? Number.NaN;
  const digest = (input.sha256 || (bytes ? sha256Hex(bytes) : '')).toLowerCase();
  const mime = bareMime(input.mime || 'application/octet-stream');
  const filename = parseAttachmentFilename(input.filename);
  if (!Number.isSafeInteger(size) || size < 0 || size > CONTACT_ATTACHMENT_MAX_BYTES) {
    fail('validation_error', 'Attachment size is required');
  }
  if (!SHA256.test(digest)) fail('validation_error', 'Attachment digest is required');
  if (!MIME.test(mime)) fail('validation_error', 'Attachment MIME type is invalid');

  const reuse = (existing: ContactAttachmentRow | null): ContactAttachmentDescriptor | null => {
    checkGeneration();
    if (!existing) return null;
    if (existing.generation !== generation) fail('contact_generation_conflict', 'Upload belongs to another contact generation');
    if (existing.retired_at != null) fail('attachment_retired', 'Upload has been retired');
    if (existing.sha256 !== digest || existing.size !== size || existing.mime !== mime) {
      fail('idempotency_conflict', 'Upload ID already used with different content');
    }
    if (!existing.relative_path) fail('attachment_upload_inflight', 'Upload has not committed; reconcile its receipt or retire it');
    return toDescriptor(existing);
  };

  const reservation = db.transaction(() => {
    const existing = reuse(rowByUploadID(db, assistantID, upload));
    if (existing) return { descriptor: existing };
    const attachmentID = `att_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
    db.prepare(`INSERT INTO assistant_contact_attachment(
      attachment_id,assistant_id,generation,sha256,size,mime,filename,relative_path,upload_id,created_at
    ) VALUES (?,?,?,?,?,?,?,'',?,?)`).run(attachmentID, assistantID, generation, digest, size, mime, filename, upload, clock());
    return { attachmentID };
  });
  if (reservation.descriptor) return reservation.descriptor;

  const checkReservation = () => {
    checkGeneration();
    const row = rowByUploadID(db, assistantID, upload);
    if (!row) return fail('attachment_write_failed', 'Upload reservation is missing');
    if (row.generation !== generation) fail('contact_generation_conflict', 'Upload belongs to another contact generation');
    if (row.retired_at != null) fail('attachment_retired', 'Upload has been retired');
    if (row.attachment_id !== reservation.attachmentID || row.sha256 !== digest || row.size !== size || row.mime !== mime) {
      fail('idempotency_conflict', 'Upload reservation changed');
    }
  };

  try {
    const buffer = await collectBytes(stream ?? [bytes!], size, signal);
    // A reset or retirement may have raced the body read.
    checkReservation();
    if (buffer.length === 0) fail('attachment_empty', 'Attachment body is empty');
    assertImageContentMatchesMime(buffer, mime);
    if (sha256Hex(buffer) !== digest) fail('attachment_hash_mismatch', 'Attachment digest mismatch');
    const relativePath = await storeObject(dataDir, buffer, digest);
    return db.transaction(() => {
      checkReservation();
      db.prepare(`UPDATE assistant_contact_attachment SET relative_path=?
        WHERE attachment_id=? AND generation=? AND retired_at IS NULL AND relative_path=''`)
        .run(relativePath, reservation.attachmentID, generation);
      return reuse(rowByUploadID(db, assistantID, upload)) ?? fail('attachment_write_failed', 'Upload ownership was not committed');
    });
  } catch (error) {
    // Only this failed, uncommitted reservation is removable. Retirement fences and objects survive.
    db.prepare("DELETE FROM assistant_contact_attachment WHERE attachment_id=? AND relative_path='' AND retired_at IS NULL")
      .run(reservation.attachmentID);
    throw error;
  }
}

const readRowBytes = async (dataDir: string, row: ContactAttachmentRow) =>
  readVerified(await trustedPath(await storeRoot(dataDir), row.relative_path), row.size, row.sha256);

export async function getAssistantContactAttachment(
  db: ContactDb,
  dataDir: string,
  assistantID: string,
  attachmentID: string,
) {
  const row = assertContactAttachmentReadable(db, { attachmentID, assistantID, allowRetired: true });
  const buffer = await readRowBytes(dataDir, row);
  return {
    bytes: buffer as Uint8Array,
    buffer,
    size: buffer.length,
    mime: row.mime,
    filename: row.filename,
    sha256: row.sha256,
    etag: `"${row.sha256}"`,
  };
}

const knownSize = (part: Part | null | undefined): number | null =>
  Number.isSafeInteger(part?.size) && part!.size >= 0 ? part!.size : null;

/** Bytes a file contributes to the inline budget: 0 when it is referenced by path instead. */
const inlineBudgetBytes = (size: number | null) =>
  size !== null && size > 0 && size <= CONTACT_ATTACHMENT_INLINE_MAX_BYTES ? size : 0;

const pathReference = (name: string, row: ContactAttachmentRow, filePath: string): Part => ({
  type: 'text',
  synthetic: true,
  text: `Attachment ${JSON.stringify(name)} (${row.mime}, ${row.size} bytes): ${JSON.stringify(filePath)}\nThe file is stored on this machine and its contents are not included in this message. Read or process it with the read/bash tools at that exact path as needed.`,
});

const unavailable = (part: Part): Part => ({
  type: 'text',
  text: `[attachment unavailable: ${typeof part.filename === 'string' && part.filename ? part.filename : part.attachmentID}]`,
  synthetic: true,
  unavailableAttachmentID: part.attachmentID,
});

async function materializeFilePart(
  db: ContactDb,
  dataDir: string,
  assistantID: string,
  part: Part,
  remainingBytes: number,
): Promise<Part | null> {
  if (typeof part.url === 'string' && part.url.startsWith('data:')) {
    return {
      type: 'file',
      mime: part.mime,
      url: part.url,
      size: knownSize(part) ?? undefined,
      ...(part.filename ? { filename: part.filename } : {}),
    };
  }
  if (typeof part.attachmentID !== 'string' || !part.attachmentID) return null;
  const row = assertContactAttachmentOwned(db, { attachmentID: part.attachmentID, assistantID });
  if (row.size > CONTACT_ATTACHMENT_INLINE_MAX_BYTES || row.size > remainingBytes) {
    // Too large to inline: leave the bytes on disk and hand the model an absolute path it can read with tools.
    const filePath = await trustedPath(await storeRoot(dataDir), row.relative_path);
    const stat = await fsp.lstat(filePath);
    if (!stat.isFile() || stat.size !== row.size) fail('attachment_hash_mismatch', 'Attachment size does not match record');
    return pathReference(row.filename || part.attachmentID, row, filePath);
  }
  const buffer = await readRowBytes(dataDir, row);
  // Integrity: a descriptor that carries size/hash must match the stored object.
  if (Number.isSafeInteger(part.size) && part.size !== buffer.length) {
    fail('attachment_hash_mismatch', 'Attachment size does not match descriptor');
  }
  if (typeof part.sha256 === 'string' && part.sha256 && part.sha256 !== row.sha256) {
    fail('attachment_hash_mismatch', 'Attachment digest does not match descriptor');
  }
  return {
    ...part,
    type: 'file',
    mime: row.mime,
    url: `data:${row.mime};base64,${buffer.toString('base64')}`,
    size: buffer.length,
    sha256: row.sha256,
    ...(row.filename ? { filename: row.filename } : {}),
  };
}

/**
 * Materialize file parts for the model. Files above the inline threshold, or beyond the
 * remaining budget, become on-disk path references. With `tolerateMissing`, a missing or
 * corrupt attachment becomes an explicit unavailable stub instead of throwing.
 */
export async function materializeContactParts(
  db: ContactDb,
  dataDir: string,
  assistantID: string,
  parts: ReadonlyArray<Part> = [],
  {
    budgetBytes = CONTACT_ATTACHMENT_TURN_BUDGET_BYTES,
    tolerateMissing = false,
    signal = null,
  }: { budgetBytes?: number; tolerateMissing?: boolean; signal?: AbortSignal | null } = {},
): Promise<Part[]> {
  const out: Part[] = [];
  let used = 0;
  for (const part of Array.isArray(parts) ? parts : []) {
    if (signal?.aborted) fail('PROMPT_ATTACHMENT_ABORTED', 'Materialize aborted');
    if (part?.type !== 'file') {
      out.push(part);
      continue;
    }
    let materialized: Part | null;
    try {
      materialized = await materializeFilePart(db, dataDir, assistantID, part, budgetBytes - used);
    } catch (error) {
      if (!tolerateMissing || typeof part.attachmentID !== 'string' || !part.attachmentID) throw error;
      materialized = unavailable(part);
    }
    if (!materialized) continue;
    if (materialized.type === 'file') {
      const actual = knownSize(materialized) ?? 0;
      // Only caller-supplied data URLs can get here over budget; they have no path to fall back to.
      if (used + actual > budgetBytes) {
        fail('attachment_budget_exceeded', `Contact attachment materialize exceeds ${budgetBytes} byte budget`);
      }
      used += actual;
    }
    out.push(materialized);
  }
  return out;
}

/**
 * Select the newest complete turns (a user message starts a turn) whose files fit the
 * budget, and expand them. A missing historical file never blocks the conversation.
 */
export async function materializeContactHistory<M extends { role?: string; parts?: Part[] }>(
  db: ContactDb,
  dataDir: string,
  assistantID: string,
  history: ReadonlyArray<M> = [],
  {
    budgetBytes = CONTACT_ATTACHMENT_TURN_BUDGET_BYTES,
    signal = null,
  }: { budgetBytes?: number; signal?: AbortSignal | null } = {},
): Promise<M[]> {
  const turns: M[][] = [];
  let current: M[] = [];
  for (const message of Array.isArray(history) ? history : []) {
    if (message?.role === 'user' && current.length > 0) {
      turns.push(current);
      current = [message];
    } else {
      current.push(message);
    }
  }
  if (current.length) turns.push(current);

  const turnFileBytes = (turn: M[]) => turn.reduce((sum, message) => sum + (message?.parts || [])
    .filter((part) => part?.type === 'file')
    .reduce((total, part) => total + inlineBudgetBytes(knownSize(part)), 0), 0);

  const selected: M[][] = [];
  let used = 0;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]!;
    const bytes = turnFileBytes(turn);
    if (used + bytes > budgetBytes && selected.length > 0) break;
    // A single oversized historical turn is skipped whole rather than partially expanded.
    if (bytes > budgetBytes) continue;
    used += bytes;
    selected.push(turn);
  }
  selected.reverse();

  const out: M[] = [];
  for (const message of selected.flat()) {
    if (signal?.aborted) fail('PROMPT_ATTACHMENT_ABORTED', 'Materialize aborted');
    if (!message?.parts?.length) {
      out.push(message);
      continue;
    }
    // Selected turns already fit the history budget as complete groups.
    out.push({
      ...message,
      parts: await materializeContactParts(db, dataDir, assistantID, message.parts, {
        budgetBytes: Number.MAX_SAFE_INTEGER,
        tolerateMissing: true,
        signal,
      }),
    });
  }
  return out;
}
