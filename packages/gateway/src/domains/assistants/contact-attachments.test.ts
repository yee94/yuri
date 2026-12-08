import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openSqliteDb, type SqliteDb } from '../../core/sqlite.ts';
import {
  assertContactAttachmentOwned,
  assertContactAttachmentReadable,
  CONTACT_ATTACHMENT_INLINE_MAX_BYTES,
  CONTACT_ATTACHMENT_MAX_BYTES,
  CONTACT_ATTACHMENT_TURN_BUDGET_BYTES,
  ensureContactAttachmentSchema,
  getAssistantContactAttachment,
  getAssistantContactAttachmentReceipt,
  isSafeInlineImageMime,
  materializeContactHistory,
  materializeContactParts,
  putAssistantContactAttachment,
  retireAssistantContactAttachment,
} from './contact-attachments.ts';
import { bumpContactGeneration, ensureContactSchema } from './contact-store.ts';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const sha = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');

let dataDir: string;
let db: SqliteDb;

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-contact-att-'));
  db = await openSqliteDb(':memory:');
  ensureContactSchema(db);
  ensureContactAttachmentSchema(db);
});

afterEach(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const put = (uploadID: string, bytes: Uint8Array, mime = 'text/plain', filename = 'note.txt') =>
  putAssistantContactAttachment(db, dataDir, 'a1', uploadID, { bytes, mime, filename });
const objectPath = (digest: string) => path.join(dataDir, 'prompt-attachments', 'objects', 'sha256', digest.slice(0, 2), digest);
const get = (attachmentID: string, assistantID = 'a1') => getAssistantContactAttachment(db, dataDir, assistantID, attachmentID);
const gate = () => {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  return { opened, release };
};
const rowCount = () => db.prepare('SELECT COUNT(*) AS n FROM assistant_contact_attachment').get<{ n: number }>()!.n;
const insertRow = (attachmentID: string, relativePath: string, body: Buffer) => db.prepare(
  `INSERT INTO assistant_contact_attachment(attachment_id,assistant_id,generation,sha256,size,mime,relative_path,created_at)
   VALUES (?,'a1',0,?,?,'text/plain',?,1)`,
).run(attachmentID, sha(body), body.length, relativePath);

describe('contact attachment storage', () => {
  it('exposes the limits and only treats passive raster images as inline-safe', () => {
    expect([CONTACT_ATTACHMENT_INLINE_MAX_BYTES, CONTACT_ATTACHMENT_TURN_BUDGET_BYTES, CONTACT_ATTACHMENT_MAX_BYTES])
      .toEqual([20 * 1024 * 1024, 50 * 1024 * 1024, 2 * 1024 * 1024 * 1024]);
    expect(['image/png', 'image/JPEG; q=1', 'image/webp', 'image/gif'].every(isSafeInlineImageMime)).toBe(true);
    expect(['image/svg+xml', 'text/html', 'application/pdf', undefined].some(isSafeInlineImageMime)).toBe(false);
  });

  it('stores content-addressed owner-only objects and returns a path-free descriptor', async () => {
    const descriptor = await put('u1', PNG, 'image/png', 'shot.png');
    expect(descriptor).toEqual({
      type: 'file', attachmentID: expect.stringMatching(/^att_/), sha256: sha(PNG), size: PNG.length,
      mime: 'image/png', generation: 0, filename: 'shot.png',
    });
    const stored = objectPath(sha(PNG));
    expect(fs.readFileSync(stored)).toEqual(PNG);
    expect(fs.statSync(stored).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(stored)).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(path.dirname(stored))).toEqual([sha(PNG)]);
    expect(await get(descriptor.attachmentID)).toMatchObject({ bytes: PNG, mime: 'image/png', etag: `"${sha(PNG)}"` });
  });

  it('replays the same upload and rejects different content under one upload ID', async () => {
    const first = await put('u1', Buffer.from('hello'));
    expect(await put('u1', Buffer.from('hello'))).toEqual(first);
    await expect(put('u1', Buffer.from('other'))).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect((await put('u2', Buffer.from('hello'))).attachmentID).not.toBe(first.attachmentID);
    expect(rowCount()).toBe(2);
  });

  it('rejects forged images, digest and size mismatches without leaving a reservation', async () => {
    await expect(put('u1', Buffer.from('<svg/>'), 'image/png')).rejects.toMatchObject({ code: 'attachment_mime_mismatch' });
    await expect(putAssistantContactAttachment(db, dataDir, 'a1', 'u2', { bytes: PNG, sha256: 'a'.repeat(64) }))
      .rejects.toMatchObject({ code: 'attachment_hash_mismatch' });
    await expect(putAssistantContactAttachment(db, dataDir, 'a1', 'u3', { bytes: PNG, size: 3 }))
      .rejects.toMatchObject({ code: 'PROMPT_ATTACHMENT_SIZE_MISMATCH' });
    await expect(put('u4', Buffer.alloc(0))).rejects.toMatchObject({ code: 'attachment_empty' });
    await expect(put('../u5', PNG)).rejects.toMatchObject({ code: 'validation_error' });
    expect(rowCount()).toBe(0);
  });

  it('reserves a streaming upload so a concurrent one is refused until it commits', async () => {
    const body = Buffer.from('streamed body');
    const { opened, release } = gate();
    const input = { sha256: sha(body), size: body.length, mime: 'text/plain' };
    const first = putAssistantContactAttachment(db, dataDir, 'a1', 'u1', {
      ...input,
      stream: (async function* () { yield body.subarray(0, 4); await opened; yield body.subarray(4); })(),
    });
    expect(getAssistantContactAttachmentReceipt(db, 'a1', 'u1', 0)).toMatchObject({ state: 'inflight', descriptor: null });
    await expect(putAssistantContactAttachment(db, dataDir, 'a1', 'u1', { ...input, bytes: body }))
      .rejects.toMatchObject({ code: 'attachment_upload_inflight' });
    release();
    const descriptor = await first;
    expect(getAssistantContactAttachmentReceipt(db, 'a1', 'u1')).toMatchObject({ state: 'committed', descriptor });
  });

  it('enforces the captured generation before and during an upload', async () => {
    await expect(putAssistantContactAttachment(db, dataDir, 'a1', 'u1', { bytes: PNG, expectedGeneration: 3 }))
      .rejects.toMatchObject({ code: 'contact_generation_conflict' });
    const { opened, release } = gate();
    const pending = putAssistantContactAttachment(db, dataDir, 'a1', 'u2', {
      sha256: sha(PNG), size: PNG.length, expectedGeneration: '0',
      stream: (async function* () { await opened; yield PNG; })(),
    });
    bumpContactGeneration(db, 'a1');
    release();
    await expect(pending).rejects.toMatchObject({ code: 'contact_generation_conflict' });
    expect(rowCount()).toBe(0);
  });

  it('retires uploads without deleting ownership and fences unknown upload IDs', async () => {
    const descriptor = await put('u1', Buffer.from('hello'));
    expect(() => retireAssistantContactAttachment(db, 'a1', 'u1', { descriptor: { ...descriptor, size: 1 } }))
      .toThrow(expect.objectContaining({ code: 'idempotency_conflict' }));
    expect(retireAssistantContactAttachment(db, 'a1', 'u1', { generation: 0, descriptor }))
      .toMatchObject({ state: 'retired', ownershipRetained: true, bytesDeleted: false, newAdmissionAllowed: false });
    await expect(put('u1', Buffer.from('hello'))).rejects.toMatchObject({ code: 'attachment_retired' });
    expect(() => assertContactAttachmentReadable(db, { attachmentID: descriptor.attachmentID, assistantID: 'a1' }))
      .toThrow(expect.objectContaining({ code: 'not_found' }));
    expect((await get(descriptor.attachmentID)).size).toBe(5);

    expect(getAssistantContactAttachmentReceipt(db, 'a1', 'ghost')).toMatchObject({ state: 'not_found' });
    expect(retireAssistantContactAttachment(db, 'a1', 'ghost')).toMatchObject({ state: 'retired', ownershipRetained: false });
    await expect(put('ghost', PNG)).rejects.toMatchObject({ code: 'attachment_retired' });
  });

  it('hides earlier generations from readers but keeps them owned for admitted turns', async () => {
    const { attachmentID } = await put('u1', Buffer.from('hello'));
    bumpContactGeneration(db, 'a1');
    await expect(get(attachmentID)).rejects.toMatchObject({ code: 'not_found' });
    expect(assertContactAttachmentOwned(db, { attachmentID, assistantID: 'a1' }).generation).toBe(0);
    expect(() => assertContactAttachmentOwned(db, { attachmentID, assistantID: 'a2' }))
      .toThrow(expect.objectContaining({ code: 'not_found' }));
  });

  it('reads migrated layouts and rejects traversal, symlinks and corrupted bytes', async () => {
    const body = Buffer.from('legacy');
    const root = path.join(dataDir, 'prompt-attachments');
    for (const relative of [`${sha(body).slice(0, 2)}/${sha(body)}.txt`, 'a1/att_old-0123456789ab']) {
      fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      fs.writeFileSync(path.join(root, relative), body);
    }
    insertRow('att_legacy', `${sha(body).slice(0, 2)}/${sha(body)}.txt`, body);
    insertRow('att_gateway', 'a1/att_old-0123456789ab', body);
    expect((await get('att_legacy')).bytes).toEqual(body);
    expect((await get('att_gateway')).bytes).toEqual(body);

    fs.writeFileSync(path.join(dataDir, 'outside'), body);
    insertRow('att_traversal', '../outside', body);
    insertRow('att_absolute', path.join(dataDir, 'outside'), body);
    fs.symlinkSync(path.join(dataDir, 'outside'), path.join(root, 'leaf-link'));
    insertRow('att_leaf', 'leaf-link', body);
    fs.symlinkSync(dataDir, path.join(root, 'dir-link'));
    insertRow('att_dir', 'dir-link/outside', body);
    for (const id of ['att_traversal', 'att_absolute', 'att_leaf', 'att_dir']) {
      await expect(get(id)).rejects.toMatchObject({ code: 'attachment_unsafe_path' });
    }
    fs.writeFileSync(path.join(root, 'a1/att_old-0123456789ab'), 'LEGACY');
    await expect(get('att_gateway')).rejects.toMatchObject({ code: 'attachment_hash_mismatch' });
  });

  it('does not write through a symlinked object directory', async () => {
    fs.mkdirSync(path.join(dataDir, 'prompt-attachments'), { recursive: true });
    const outside = path.join(dataDir, 'elsewhere');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(dataDir, 'prompt-attachments', 'objects'));
    await expect(put('u1', PNG)).rejects.toMatchObject({ code: 'attachment_unsafe_path' });
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});

describe('contact attachment materialization', () => {
  it('inlines files within budget and references the rest by absolute path', async () => {
    const small = await put('u1', Buffer.from('hello'));
    const second = await put('u2', Buffer.from('world!'), 'text/plain', 'second.txt');
    const parts = await materializeContactParts(db, dataDir, 'a1', [{ type: 'text', text: 'hi' }, { ...small, id: 'p1' }, { ...second }], { budgetBytes: 8 });
    expect(parts[0]).toEqual({ type: 'text', text: 'hi' });
    expect(parts[1]).toMatchObject({ id: 'p1', type: 'file', url: `data:text/plain;base64,${Buffer.from('hello').toString('base64')}` });
    expect(parts[2]).toMatchObject({ type: 'text', synthetic: true });
    expect(parts[2]!.text).toContain(JSON.stringify(fs.realpathSync(objectPath(second.sha256))));
  });

  it('references files above the inline threshold by path', async () => {
    const large = await put('u1', Buffer.alloc(CONTACT_ATTACHMENT_INLINE_MAX_BYTES + 1, 7), 'application/octet-stream', 'big.bin');
    const [part] = await materializeContactParts(db, dataDir, 'a1', [large as unknown as Record<string, unknown>]);
    expect(part).toMatchObject({ type: 'text', synthetic: true });
    expect(part!.text).toContain('"big.bin"');
    expect(part!.url).toBeUndefined();
  });

  it('fails on a missing attachment unless asked to tolerate it', async () => {
    const parts = [{ type: 'file', attachmentID: 'att_missing', filename: 'gone.txt' }];
    await expect(materializeContactParts(db, dataDir, 'a1', parts)).rejects.toMatchObject({ code: 'not_found' });
    expect(await materializeContactParts(db, dataDir, 'a1', parts, { tolerateMissing: true })).toEqual([
      { type: 'text', synthetic: true, text: '[attachment unavailable: gone.txt]', unavailableAttachmentID: 'att_missing' },
    ]);
  });

  it('keeps the newest complete turns in budget and soft-fails damaged history', async () => {
    const old = await put('u1', Buffer.from('old-file'));
    const damaged = await put('u2', Buffer.from('damaged!'), 'text/plain', 'damaged.txt');
    fs.writeFileSync(objectPath(damaged.sha256), 'tampered');
    const history: Array<{ role: string; content: string; parts?: Array<Record<string, unknown>> }> = [
      { role: 'user', content: 'first', parts: [{ ...old }] },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'second', parts: [{ ...damaged }] },
      { role: 'assistant', content: 'sure' },
    ];
    const all = await materializeContactHistory(db, dataDir, 'a1', history);
    expect(all[0]!.parts![0]!.url).toMatch(/^data:text\/plain;base64,/);
    expect(all[2]!.parts![0]!.text).toBe('[attachment unavailable: damaged.txt]');
    const recent = await materializeContactHistory(db, dataDir, 'a1', history, { budgetBytes: 10 });
    expect(recent.map((message) => message.content)).toEqual(['second', 'sure']);
  });
});
