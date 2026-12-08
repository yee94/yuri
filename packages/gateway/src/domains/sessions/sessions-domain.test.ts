import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Effect, Layer, ManagedRuntime, Stream } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayConfigLive } from '../../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive } from '../../core/event-bus.ts';
import { GatewayRouter } from '../../core/router.ts';
import { SqliteManagerLive, openSqliteDb, type SqliteDb } from '../../core/sqlite.ts';
import {
  QUEUE_LIMITS, SessionUpstreamLive, SessionsDomainLive, createContentSearch, createConversations, createMessageQueueService,
  createSessionFolders, createSessionIndex, createTranscriptCache, registerSessionRoutes, resolveTranscriptCacheDbPath,
  sessionDomainServices, type SessionUpstreamService,
} from './index.ts';

type Json = Record<string, any>;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const tempDir = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-sessions-')));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const memoryDb = async (): Promise<SqliteDb> => {
  const db = await openSqliteDb(':memory:');
  cleanups.push(() => db.close());
  return db;
};
const upstreamOf = (handler: (url: URL, init?: RequestInit) => Response | Promise<Response>): SessionUpstreamService => ({
  apiBaseUrl: () => null,
  fetch: (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : null;
    return handler(new URL(request ? request.url : String(input)), init ?? request ?? undefined);
  }) as typeof globalThis.fetch,
});
const codeOf = (action: () => unknown): string | undefined => {
  try {
    action();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
};

describe('session index', () => {
  it('pins, settles, adopts, and keeps the previous snapshot when a sync fails', async () => {
    const directory = tempDir();
    const session = (id: string): Json => ({
      id, title: id, location: { directory }, time: { created: Date.now(), updated: Date.now() + 1_000 },
    });
    let failing = false;
    const index = createSessionIndex({
      db: await memoryDb(),
      upstream: upstreamOf((url) => {
        if (failing) return new Response('boom', { status: 500 });
        if (url.pathname === '/api/session') return Response.json({ data: [session('ses_a')], cursor: {} });
        return Response.json({ data: session('ses_old') });
      }),
    });
    const entry = () => index.snapshot().directories[0];

    index.enqueue([directory]);
    await index.whenIdle();
    expect(entry().sessions.map((item: Json) => item.id)).toEqual(['ses_a']);

    index.setPinned('ses_a');
    index.setSettled('ses_a');
    expect(index.snapshot().pinnedSessionIds).toEqual(['ses_a']);
    expect(entry().sessions[0].time.settled).toBeGreaterThan(0);
    index.setSettled('ses_a', { unpin: true });
    expect(index.snapshot().pinnedSessionIds).toEqual([]);
    index.clearSettled('ses_a');
    expect(entry().sessions[0].time.settled).toBeUndefined();

    expect(await index.adopt('ses_old')).toBe(true);
    expect(index.findBySessionId('ses_old')?.id).toBe('ses_old');

    const before = entry().sessions.map((item: Json) => item.id).sort();
    failing = true;
    index.enqueue([directory]);
    await index.whenIdle();
    expect(entry().sessions.map((item: Json) => item.id).sort()).toEqual(before);
    expect(entry().partial).toBe(true);
    expect(index.snapshot().sync.failedDirectories).toEqual([directory]);
  });

  it('keeps unmarked assistant workspace sessions out, including rows indexed earlier', async () => {
    const root = tempDir();
    const workspace = path.join(root, 'asst_a');
    fs.mkdirSync(workspace);
    const db = await memoryDb();
    const upstream = upstreamOf(() => Response.json({ data: [], cursor: {} }));
    const contact: Json = { id: 'ses_contact', title: 'Contact A', location: { directory: workspace }, time: { created: 1, updated: 2 } };
    expect(createSessionIndex({ db, upstream }).upsert(contact)).toBe(true);

    const index = createSessionIndex({ db, upstream, assistantWorkspaceRoot: root });
    expect(index.snapshot().directories).toEqual([]);
    expect(index.upsert({ ...contact, id: 'ses_contact_2' })).toBe(false);
  });

  it('moves an indexed session on session.moved, clears stale worktree metadata, and fences stale source refreshes', async () => {
    const sourceDir = tempDir();
    const targetDir = tempDir();
    const published: number[] = [];
    const created = Date.now() - 10_000;
    const staleUpdated = created + 1_000;
    const moveAt = created + 5_000;
    const staleSourceSession: Json = {
      id: 'ses_move',
      title: 'Liquid Glass',
      location: { directory: sourceDir },
      time: { created, updated: staleUpdated },
      metadata: { yuri: { worktree: { path: sourceDir, branch: 'main' } } },
    };
    const index = createSessionIndex({
      db: await memoryDb(),
      upstream: upstreamOf((url) => {
        if (url.pathname === '/api/session') {
          const dir = url.searchParams.get('directory');
          if (dir === sourceDir) return Response.json({ data: [staleSourceSession], cursor: {} });
          return Response.json({ data: [], cursor: {} });
        }
        return Response.json({ data: { ...staleSourceSession, location: { directory: targetDir }, time: { created, updated: moveAt } } });
      }),
      publishTip: (rev) => published.push(rev),
    });

    expect(index.upsert(staleSourceSession)).toBe(true);
    expect(index.findBySessionId('ses_move')?.directory).toBe(sourceDir);
    expect(index.findBySessionId('ses_move')?.metadata?.yuri?.worktree).toEqual({ path: sourceDir, branch: 'main' });

    await index.ingestEvent({
      seq: 1,
      id: 'evt_move',
      type: 'session.moved',
      timestamp: moveAt,
      instanceId: 'shared',
      directory: targetDir,
      sessionId: 'ses_move',
      properties: { sessionID: 'ses_move', location: { directory: targetDir }, projectID: 'proj_new' },
    });

    expect(published.length).toBeGreaterThan(0);
    const moved = index.findBySessionId('ses_move');
    expect(moved?.directory).toBe(targetDir);
    expect(moved?.projectID).toBe('proj_new');
    expect(moved?.metadata?.yuri?.worktree).toBeUndefined();

    // A stale refresh of the old source directory must not resurrect the moved session in sourceDir.
    index.enqueue([sourceDir]);
    await index.whenIdle();
    const afterStaleRefresh = index.snapshot().directories;
    expect(afterStaleRefresh.find((d: Json) => d.directory === sourceDir)?.sessions ?? []).toEqual([]);
    expect(afterStaleRefresh.find((d: Json) => d.directory === targetDir)?.sessions.map((s: Json) => s.id)).toEqual(['ses_move']);
  });
});

describe('session index recovery', () => {
  it('keeps partial state when the very first sync of a directory fails', async () => {
    const directory = tempDir();
    const index = createSessionIndex({ db: await memoryDb(), upstream: upstreamOf(() => new Response('boom', { status: 500 })) });
    index.enqueue([directory]);
    await index.whenIdle();
    expect(index.snapshot()).toMatchObject({ partial: true, directories: [{ directory, partial: true, hasMore: true, sessions: [] }] });
  });
});

describe('transcript cache', () => {
  const scope = { transport: 'local', generation: 1, directory: '/repo', sessionID: 'ses_a' };
  const info = (id: string, created = 1) => ({ id, role: 'user', time: { created } });

  it('rejects colliding paths and remote scopes', async () => {
    expect(resolveTranscriptCacheDbPath('/data/session-index.sqlite')).toBeNull();
    expect(resolveTranscriptCacheDbPath('/data/message-queue.sqlite')).toBeNull();
    expect(resolveTranscriptCacheDbPath('/data/cache.db')).toBeNull();
    expect(resolveTranscriptCacheDbPath('/data/search.sqlite', ['/data/search.sqlite'])).toBeNull();
    expect(resolveTranscriptCacheDbPath('/data/cache.sqlite')).toBe(path.resolve('/data/cache.sqlite'));

    const cache = createTranscriptCache(await memoryDb());
    for (const remote of [
      { ...scope, transport: 'remote:host' },
      { ...scope, directory: 'yuri-remote-location:abc' },
      { ...scope, sessionID: 'yuri-remote-session:abc' },
    ]) {
      expect(codeOf(() => cache.upsertSettled(remote, info('msg_1'), []))).toBe('remote_content_not_persistable');
    }
  });

  it('never downgrades full to slim and evicts least recently used first', async () => {
    const cache = createTranscriptCache(await memoryDb());
    const text = (value: string) => [{ type: 'text', text: value }];
    cache.upsertSettled(scope, info('msg_1'), text('full body'));
    expect(cache.upsertSettled(scope, info('msg_1'), [{ type: 'tool', slim: true }])).toMatchObject({ reason: 'slim-downgrade' });
    expect(cache.readMessage(scope, 'msg_1')?.completeness).toBe('full');

    cache.upsertSettled(scope, info('msg_2', 2), text('second'));
    cache.readMessage(scope, 'msg_1');
    const total = cache.readSession(scope).byteSize;
    cache.readMessage(scope, 'msg_1');
    expect(cache.evictToBytes(total - 1).evicted).toBe(1);
    expect(cache.readSession(scope).records.map((record) => record.messageID)).toEqual(['msg_1']);
  });
});

describe('content search', () => {
  it('indexes through FTS5 trigram and shares one flight', async () => {
    let listCalls = 0;
    const search = createContentSearch({
      db: await memoryDb(),
      upstream: upstreamOf((url) => {
        if (url.pathname === '/api/session') {
          listCalls += 1;
          return Response.json({
            data: [{ id: 'ses_a', title: 'Gateway', location: { directory: '/repo' }, time: { created: Date.now(), updated: Date.now() } }],
            cursor: {},
          });
        }
        return Response.json({ data: [{ id: 'msg_1', type: 'user', text: '重构网关 transcript pipeline', time: { created: Date.now() } }], cursor: {} });
      }),
    });
    cleanups.push(() => void search.stop());

    const first = search.sync();
    const resumed = search.sync({ resume: true });
    expect(resumed).toBe(first);
    await first;
    expect(listCalls).toBe(1);
    expect(search.status()).toMatchObject({ phase: 'ready', messages: 1, initializationRequired: false });
    expect(search.search('pipeline')).toMatchObject([{ sessionID: 'ses_a', messageID: 'msg_1' }]);
    expect(search.search('网关')).toHaveLength(1);
    expect(search.search('Gateway pipeline')).toMatchObject([{ sessionID: 'ses_a', messageID: 'msg_1' }]);
    expect(search.search('absent')).toHaveLength(0);
  });
});

describe('message queue', () => {
  const setup = async () => {
    const db = await memoryDb();
    let clock = 1_000_000;
    const queue = createMessageQueueService({ db, now: () => clock });
    let sequence = 0;
    const input = (overrides: Json = {}): Json => {
      sequence += 1;
      return {
        requestID: `req_${sequence}`,
        scope: { directory: '/repo', sessionID: 'ses_a' },
        item: {
          queueItemID: `item_${sequence}`, operationID: `op_${sequence}`, messageID: `msg_${sequence}`, content: 'hello',
          attachments: [], attachmentIssues: [], createdAt: clock,
        },
        ...overrides,
      };
    };
    return { db, queue, input, advance: (ms: number) => { clock += ms; } };
  };

  it('fences authority transitions by generation', async () => {
    const { queue } = await setup();
    expect(queue.getAuthority()).toMatchObject({ authority: 'shadow', generation: 0 });
    expect(queue.setAuthority('active', 0)).toMatchObject({ authority: 'active', generation: 1 });
    expect(codeOf(() => queue.setAuthority('paused', 0))).toBe('generation_conflict');
    expect(queue.pauseAuthority({ expectedGeneration: 1 })).toMatchObject({ authority: 'paused', generation: 2 });
    expect(queue.resumeAuthority({ expectedGeneration: 2 })).toMatchObject({ authority: 'active', generation: 3 });
  });

  it('keeps a single sending slot per scope and rejects stale leases', async () => {
    const { queue, input } = await setup();
    queue.admit(input());
    queue.admit(input());
    queue.setAuthority('active', 0);

    const claim = queue.claimNext({ owner: 'worker' })!;
    expect(claim.item).toMatchObject({ queueItemID: 'item_1', status: 'sending' });
    expect(queue.claimNext({ owner: 'worker' })).toBeNull();

    const ref = { queueItemID: 'item_1', leaseToken: claim.leaseToken, fenceGeneration: claim.fenceGeneration };
    queue.pauseAuthority({ expectedGeneration: 1 });
    expect(codeOf(() => queue.renewLease(ref))).toBe('lease_lost');
    queue.resumeAuthority({ expectedGeneration: 2 });
    expect(queue.getScope(queue.snapshot().scopes[0]!.scopeID).items[0]!.status).toBe('reconciling');
  });

  it('reconciles an expired send instead of resending it', async () => {
    const { queue, input, advance } = await setup();
    queue.admit(input());
    queue.setAuthority('active', 0);
    queue.claimNext({ owner: 'worker', leaseMs: 1_000 });
    advance(2_000);
    expect(queue.recoverExpiredSending()).toEqual({ recovered: 1 });
    expect(queue.claimNext({ owner: 'worker' })).toBeNull();
    expect(queue.confirmByMessage({ directory: '/repo', sessionID: 'ses_a', messageID: 'msg_1' })).toMatchObject({ completed: true });
    expect(queue.admit(input({ item: { ...input().item, queueItemID: 'item_1', operationID: 'op_1', messageID: 'msg_1' } })))
      .toMatchObject({ completed: true, duplicate: true });
  });

  it('runs the edit reservation lifecycle', async () => {
    const { queue, input, advance } = await setup();
    const admitted = queue.admit(input());
    const versions = { queueItemID: 'item_1', expectedRevision: admitted.revision };
    const reservation = queue.reserveForEdit({ ...versions, requestID: 'reserve', rowVersion: 1, owner: 'client', ttlMs: 5_000 });
    expect(codeOf(() => queue.remove({ ...versions, requestID: 'remove', expectedRowVersion: 1 }))).toBe('reserved');

    const renew = { queueItemID: 'item_1', token: reservation.token, generation: reservation.generation, ttlMs: 5_000 };
    advance(1_000);
    expect(queue.renewEditReservation(renew).expiresAt).toBeGreaterThan(reservation.expiresAt);
    advance(6_000);
    expect(codeOf(() => queue.renewEditReservation(renew))).toBe('reservation_expired');
    expect(queue.releaseEditReservation(renew)).toMatchObject({ released: true });

    const next = queue.reserveForEdit({ ...versions, requestID: 'reserve-2', rowVersion: 1, owner: 'client', ttlMs: 5_000 });
    expect(queue.reservedRemove({ ...versions, requestID: 'reserved-remove', expectedRowVersion: 1, token: next.token, generation: next.generation }))
      .toMatchObject({ removedQueueItemID: 'item_1' });
  });

  it('deduplicates by receipt, bounds receipts, and caps items per scope', async () => {
    const { queue, input, db, advance } = await setup();
    const request = input();
    const first = queue.admit(request);
    expect(queue.admit(request)).toEqual(first);
    expect(codeOf(() => queue.admit({ ...request, item: { ...request.item, content: 'changed' } }))).toBe('idempotency_conflict');
    for (let index = 1; index < QUEUE_LIMITS.itemsPerScope; index += 1) queue.admit(input());
    expect(codeOf(() => queue.admit(input()))).toBe('scope_item_limit');

    advance(QUEUE_LIMITS.receiptRetentionMs + 1);
    queue.setWorktreeOrder({ requestID: 'order', projectDirectory: '/repo', expectedRevision: 0, orderedPaths: ['/repo/a'] });
    expect(db.prepare('SELECT COUNT(*) AS count FROM operation_receipt').get()).toMatchObject({ count: 1 });

    const boundedDb = await memoryDb();
    const bounded = createMessageQueueService({ db: boundedDb, maxReceiptsPerRuntime: 2 });
    for (let index = 0; index < 4; index += 1) {
      bounded.setWorktreeOrder({ requestID: `order_${index}`, projectDirectory: `/p${index}`, expectedRevision: 0, orderedPaths: [] });
    }
    expect(boundedDb.prepare('SELECT request_id FROM operation_receipt ORDER BY request_id').all().map((row) => row.request_id))
      .toEqual(['order_2', 'order_3']);
  });

  it('seals and activates an import exactly once', async () => {
    const { queue, input } = await setup();
    const created = queue.createImport({
      requestID: 'create', kind: 'activation', clientID: 'client', snapshotHash: 'a'.repeat(64), itemCount: 1, protocol: 4, expectedGeneration: 0,
    });
    const { scope, item } = input();
    const importID = created.importID;
    expect(codeOf(() => queue.sealImport({ requestID: 'early', importID }))).toBe('validation_error');
    queue.stageImport({ requestID: 'stage', importID, scopeOrdinal: 0, itemOrdinal: 0, payload: { scope, item: { ...item, migrationImport: true, migrationState: { status: 'sending' } } } });
    const sealed = queue.sealImport({ requestID: 'seal', importID });
    const activate = { requestID: 'activate', importID, expectedGeneration: 0, manifestHash: sealed.manifestHash, protocol: 4 };
    const committed = queue.activateImport(activate);
    expect(committed).toMatchObject({ added: 1, generation: 1, activationEpoch: 1 });
    expect(queue.activateImport(activate)).toEqual(committed);
    expect(queue.getImportDetails(importID).state).toBe('committed');
    expect(queue.getAuthority().authority).toBe('active');
    expect(queue.getScope(queue.snapshot().scopes[0]!.scopeID).items[0]!.status).toBe('reconciling');
  });

  it('fails explicitly on malformed and stale assistant targets', async () => {
    const { queue, input } = await setup();
    const assistantItem = (parts: unknown) => ({
      ...input().item, deliveryTarget: { kind: 'assistant', assistantID: 'asst' }, deliveryParts: parts,
    });
    expect(codeOf(() => queue.admit(input({ item: assistantItem([]) })))).toBe('malformed_target');
    const parts = [{ type: 'text', text: 'hi' }];
    expect(codeOf(() => queue.admit(input({ item: assistantItem(parts) })))).toBe('stale_target');

    queue.setAssistantDelivery({
      captureQueueDeliveryTarget: ({ assistantID }) => ({ kind: 'assistant', assistantID }),
      sendWithCapturedConfig: async () => { throw Object.assign(new Error('stale'), { code: 'stale_target' }); },
    });
    queue.admit(input({ item: assistantItem(parts) }));
    queue.setAuthority('active', 0);
    await queue.dispatchNext({
      owner: 'worker', createMessageID: () => 'msg_dispatch', materialize: async (item) => item.deliveryParts,
      send: async () => ({ ok: true }),
    });
    expect(queue.getScope(queue.snapshot().scopes[0]!.scopeID).items[0]).toMatchObject({ status: 'failed', lastErrorCode: 'stale_target' });
  });

  it('enforces attachment size limits', async () => {
    const { queue, input } = await setup();
    const attachment = (id: string, size: number, uploadID: string) => ({
      attachmentID: id, occurrenceRefID: ['root', id], filename: `${id}.bin`, mimeType: 'application/octet-stream', size,
      source: 'local', locator: { kind: 'upload', uploadID },
    });
    const admit = (attachments: unknown[]) => () => queue.admit(input({ item: { ...input().item, attachments } }));
    expect(codeOf(admit([attachment('big', QUEUE_LIMITS.attachmentBytes + 1, 'u')]))).toBe('attachment_store_max_bytes');

    const size = 20 * 1024 * 1024;
    const uploads = ['a', 'b', 'c'].map((id) => {
      const upload = queue.createAttachmentUpload();
      queue.markAttachmentReady({ ...upload, storageKey: crypto.createHash('sha256').update(id).digest('hex'), sizeBytes: size });
      return attachment(id, size, upload.uploadID);
    });
    expect(codeOf(admit(uploads))).toBe('attachment_total_limit');
    expect(queue.snapshot().scopes).toEqual([]);
    expect(admit(uploads.slice(0, 2))).not.toThrow();
  });

  it('refuses unmarked and newer schemas', async () => {
    const unmarked = await memoryDb();
    unmarked.exec('CREATE TABLE queue_item (id TEXT)');
    expect(codeOf(() => createMessageQueueService({ db: unmarked }))).toBe('message_queue_invalid_schema');
    const { db } = await setup();
    db.exec("UPDATE queue_meta SET value='6' WHERE key='schema_version'");
    expect(codeOf(() => createMessageQueueService({ db }))).toBe('message_queue_unsupported_schema');
  });
});

describe('message queue worker', () => {
  it('dispatches a queued item once the session is idle and confirms it from the event bus', async () => {
    const dataDir = tempDir();
    const base = Layer.mergeAll(
      CanonicalEventBusLive,
      SessionUpstreamLive(upstreamOf(() => Response.json({ data: [], cursor: {} }))),
    ).pipe(Layer.provideMerge(SqliteManagerLive), Layer.provideMerge(GatewayConfigLive({ dataDir })));
    const runtime = ManagedRuntime.make(SessionsDomainLive.pipe(Layer.provideMerge(base)));
    cleanups.push(() => void runtime.dispose());
    const { messageQueue: { queue } } = await runtime.runPromise(sessionDomainServices);
    const bus = await runtime.runPromise(Effect.gen(function* () { return yield* CanonicalEventBus; }));

    const published: string[] = [];
    runtime.runFork(bus.subscribe().pipe(Stream.runForEach((event) => Effect.sync(() => void published.push(event.type)))));

    queue.admit({
      requestID: 'req', scope: { directory: '/repo', sessionID: 'ses_a' },
      item: { queueItemID: 'item', operationID: 'op', messageID: 'msg_admitted', content: 'hello', attachments: [], attachmentIssues: [], createdAt: 1 },
    });
    queue.setAuthority('active', 0);
    const sent: Array<{ item: Json; messageID: string }> = [];
    let busy = true;
    const deps = {
      isSessionBusy: () => busy,
      deliverPrompt: async (message: { item: Json; messageID: string }) => { sent.push(message); return { ok: true }; },
    };
    expect(await queue.runDispatchCycle(deps)).toMatchObject({ dispatched: 0 });
    busy = false;
    expect(await queue.runDispatchCycle(deps)).toMatchObject({ dispatched: 1 });
    expect(sent[0]!.item).toMatchObject({ sessionID: 'ses_a', parts: [{ type: 'text', text: 'hello' }] });
    expect(queue.snapshot().scopes[0]!.itemCount).toBe(1);

    await runtime.runPromise(bus.publish({
      type: 'message.updated', sessionId: 'ses_a', directory: '/repo',
      properties: { sessionID: 'ses_a', message: { id: sent[0]!.messageID, type: 'user' } },
    }));
    await vi.waitFor(() => expect(queue.snapshot().scopes[0]!.itemCount).toBe(0));
    await queue.runDispatchCycle(deps);
    expect(sent).toHaveLength(1);
    const replayed = await runtime.runPromise(bus.replaySince(0));
    expect(replayed.map((event) => event.type)).toEqual(['message.updated']);
    expect(published).toContain('yuri:message-queue-changed');
  });

  it('confirms through reconciliation lookup', async () => {
    const queue = createMessageQueueService({ db: await memoryDb() });
    queue.admit({
      requestID: 'req', scope: { directory: '/repo', sessionID: 'ses_a' },
      item: { queueItemID: 'item', operationID: 'op', messageID: 'msg_1', content: 'hello', attachments: [], attachmentIssues: [], createdAt: 1 },
    });
    queue.setAuthority('active', 0);
    expect(await queue.runDispatchCycle({ deliverPrompt: async () => ({ ok: true }), findMessage: async () => true }))
      .toEqual({ recovered: 0, dispatched: 1, confirmed: 1 });
    expect(queue.snapshot().scopes[0]!.itemCount).toBe(0);
  });
});

describe('conversations and folders', () => {
  it('creates one session per messageID and conflicts on a different payload', async () => {
    const calls: string[] = [];
    const conversations = createConversations({
      upstream: upstreamOf((url) => {
        calls.push(url.pathname);
        return Response.json({ data: url.pathname === '/api/session' ? { id: 'ses_new' } : { id: 'inbox' } });
      }),
    });
    const body = {
      input: { type: 'prompt' }, directory: '/repo', messageID: 'msg_1',
      model: { providerID: 'p', modelID: 'm' }, parts: [{ type: 'text', text: 'hi' }],
    };
    const [first, second] = await Promise.all([conversations.run(body), conversations.run(body)]);
    expect(first.status).toBe(201);
    expect(second).toEqual(first);
    expect(calls).toEqual(['/api/session', '/api/session/ses_new/prompt']);
    expect((await conversations.run({ ...body, title: 'other' })).status).toBe(409);
  });

  it('advances the session order revision monotonically', async () => {
    const published: string[] = [];
    const folders = createSessionFolders({ dataDir: tempDir(), publish: (type) => published.push(type) });
    const write = (order: string[], onlyIfAbsent = false) => folders.writeOrder({ scopeKey: 'repo', order, activity: {}, onlyIfAbsent });
    const results = await Promise.all([write(['a']), write(['b', 'a', 'b'])]);
    expect(results.map((result) => result.revision)).toEqual([1, 2]);
    expect((await write(['c'], true)).revision).toBe(2);
    expect((await folders.readOrder()).sessionOrderByScope.repo).toEqual(['b', 'a']);
    expect(published).toHaveLength(2);
  });
});

describe('sessions domain composition', () => {
  it('builds the layer and serves routes', async () => {
    const dataDir = tempDir();
    const base = Layer.mergeAll(
      CanonicalEventBusLive,
      SessionUpstreamLive(upstreamOf(() => Response.json({ data: [], cursor: {} }))),
    ).pipe(Layer.provideMerge(SqliteManagerLive), Layer.provideMerge(GatewayConfigLive({ dataDir })));

    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const router = new GatewayRouter();
      registerSessionRoutes(router, yield* sessionDomainServices);
      const call = (url: string, init?: RequestInit) => router.handle(new Request(`http://gateway${url}`, init));

      const status = yield* call('/api/yuri/message-queue/status');
      expect(yield* Effect.promise(() => status.json())).toMatchObject({ authority: 'shadow', generation: 0 });
      expect((yield* call('/api/yuri/message-queue/authority/pause', { method: 'POST', body: '{"expectedGeneration":0}' })).status).toBe(409);
      expect((yield* call('/api/yuri/session-index')).status).toBe(200);
      expect((yield* call('/api/session-folders/order')).status).toBe(200);

      const upload = yield* call('/api/yuri/message-queue/attachments/uploads', { method: 'POST', body: '{}' });
      const { uploadID, uploadToken } = (yield* Effect.promise(() => upload.json())) as Json;
      const stored = yield* call(`/api/yuri/message-queue/attachments/uploads/${uploadID}`, {
        method: 'PUT', body: 'bytes', headers: { 'x-message-queue-upload-token': uploadToken, 'x-message-queue-content-length': '5' },
      });
      expect(yield* Effect.promise(() => stored.json())).toMatchObject({ state: 'ready', sizeBytes: 5 });
    })).pipe(Effect.provide(SessionsDomainLive.pipe(Layer.provideMerge(base)))));
  });
});
