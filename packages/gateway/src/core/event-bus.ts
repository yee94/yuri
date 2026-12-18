import crypto from 'node:crypto';
import { Context, Effect, Layer, PubSub, Stream } from 'effect';
import { GatewayConfig } from './config.ts';
import { SqliteManager, type SqliteDb } from './sqlite.ts';
import type { CanonicalEvent, CanonicalEventType } from './types.ts';

export interface PublishEventInput {
  readonly id?: string;
  readonly type: CanonicalEventType;
  readonly instanceId?: string;
  readonly directory?: string;
  readonly sessionId?: string;
  readonly targetHostId?: string;
  readonly properties?: Record<string, unknown>;
  readonly persist?: boolean;
}

export interface EventProjectionOptions {
  readonly includeReasoning?: boolean;
  readonly diffLevel?: 'L1' | 'full';
  readonly targetFilter?: (hostId: string) => boolean;
}

/**
 * Outbound-only reasoning projection: strips reasoning parts when includeReasoning=false
 * without mutating the hub's authoritative event object.
 */
export function projectEventForOutbound(
  event: CanonicalEvent,
  options: EventProjectionOptions = {},
): CanonicalEvent | null {
  // Fail-closed filtering for remote host events
  if (event.type.startsWith('yuri:host-') || event.targetHostId) {
    if (!options.targetFilter) return null;
    const targetId = event.targetHostId ?? (typeof event.properties.hostId === 'string' ? event.properties.hostId : '');
    if (!targetId || !options.targetFilter(targetId)) return null;
  }

  let properties = event.properties;
  let mutated = false;

  if (options.includeReasoning === false) {
    const part = properties.part as Record<string, unknown> | undefined;
    if (part && part.type === 'reasoning') {
      return null;
    }
    if (Array.isArray(properties.parts)) {
      const filtered = (properties.parts as Array<Record<string, unknown>>).filter((p) => p?.type !== 'reasoning');
      if (filtered.length !== properties.parts.length) {
        properties = { ...properties, parts: filtered };
        mutated = true;
      }
    }
    if (typeof properties.reasoning === 'string') {
      const { reasoning: _r, ...rest } = properties;
      properties = rest;
      mutated = true;
    }
  }

  if ((options.diffLevel ?? 'L1') === 'L1' && Array.isArray(properties.diffs)) {
    const summarized = (properties.diffs as Array<Record<string, unknown>>).map((d) => ({
      file: d.file ?? d.path ?? '',
      status: d.status ?? 'modified',
      additions: Number(d.additions ?? 0),
      deletions: Number(d.deletions ?? 0),
    }));
    properties = {
      ...properties,
      diffs: summarized,
      diffCount: summarized.length,
      hasDiffs: summarized.length > 0,
    };
    mutated = true;
  }

  return mutated ? { ...event, properties } : event;
}

export interface CanonicalEventBusService {
  readonly publish: (input: PublishEventInput) => Effect.Effect<CanonicalEvent, never>;
  readonly publishSync?: (input: PublishEventInput) => CanonicalEvent;
  readonly onEvent?: (listener: (event: CanonicalEvent) => void) => () => void;
  readonly replaySince: (
    afterSeq: number,
    options?: { readonly limit?: number; readonly directory?: string; readonly sessionId?: string },
  ) => Effect.Effect<ReadonlyArray<CanonicalEvent>, never>;
  readonly latestSeq: () => Effect.Effect<number, never>;
  readonly subscribe: () => Stream.Stream<CanonicalEvent>;
  readonly createSseResponse: (options: {
    readonly afterSeq?: number;
    readonly directory?: string;
    readonly projection?: EventProjectionOptions;
    readonly signal?: AbortSignal;
  }) => Effect.Effect<Response, never>;
}

/** Scoped fan-out. A cursor covers a consumer's initialization gap, not completion of its async work. */
export function observeCanonicalEvents(bus: CanonicalEventBusService, consumer: {
  readonly name: string;
  readonly types?: ReadonlySet<string>;
  readonly afterSeq?: number;
  readonly handle: (event: CanonicalEvent) => void | Promise<void>;
}) {
  return Effect.gen(function* () {
    const failed = () => console.warn(`[${consumer.name}] event handling failed`);
    const deliver = (event: CanonicalEvent) => {
      if (consumer.types && !consumer.types.has(event.type)) return;
      try { consumer.handle(event)?.catch(failed); } catch { failed(); }
    };
    // Attach first. Replaying a page can itself publish events. Keep these behind the backlog.
    let pending: CanonicalEvent[] | undefined = consumer.afterSeq === undefined ? undefined : [];
    const receive = (event: CanonicalEvent) => {
      if (pending) pending.push(event);
      else deliver(event);
    };
    if (bus.onEvent) {
      const unsubscribe = bus.onEvent(receive);
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    } else {
      yield* bus.subscribe().pipe(
        Stream.runForEach((event) => Effect.sync(() => receive(event))),
        Effect.forkScoped({ startImmediately: true }),
      );
    }
    if (pending && consumer.afterSeq !== undefined) {
      const latest = yield* bus.latestSeq();
      // Frames already captured by the live listener can include non-persisted events.
      const end = pending.length ? Math.min(latest, pending[0]!.seq - 1) : latest;
      let cursor = consumer.afterSeq;
      while (cursor < end) {
        const page = yield* bus.replaySince(cursor, { limit: 500 });
        if (!page.length || page[0]!.seq <= cursor) break;
        for (const event of page) {
          if (event.seq > end) break;
          cursor = event.seq;
          deliver(event);
        }
        if (page.length < 500 || page[page.length - 1]!.seq >= end) break;
      }
      for (const event of pending) if (event.seq > end) deliver(event);
      pending = undefined;
    }
  });
}

export class CanonicalEventBus extends Context.Service<CanonicalEventBus, CanonicalEventBusService>()(
  '@yuriai/gateway/CanonicalEventBus',
) {}

const MAX_MEMORY_RING = 1024;
const MAX_RING_BYTES = 4 * 1024 * 1024;
const PERSIST_BATCH_SIZE = 64;
const PERSIST_FLUSH_MS = 50;
const MAX_PERSISTED_EVENTS = 5000;
const PRUNE_EVERY_N_WRITES = 500;
const SHARED_TEXT_ENCODER = new TextEncoder();

function estimateEventBytes(properties: Record<string, unknown>): number {
  let bytes = 256;
  for (const key of Object.keys(properties)) {
    const val = properties[key];
    if (typeof val === 'string') {
      bytes += val.length * 2;
    } else if (val && typeof val === 'object') {
      if (Array.isArray(val)) {
        bytes += val.length * 128;
      } else {
        const rec = val as Record<string, unknown>;
        for (const innerKey of Object.keys(rec)) {
          const inner = rec[innerKey];
          if (typeof inner === 'string') bytes += inner.length * 2;
          else if (Array.isArray(inner)) bytes += inner.length * 128;
          else bytes += 32;
        }
      }
    } else {
      bytes += 16;
    }
  }
  return bytes;
}

export const CanonicalEventBusLive = Layer.effect(
  CanonicalEventBus,
  Effect.gen(function* () {
    const config = yield* GatewayConfig;
    const sqlite = yield* SqliteManager;
    const pubsub = yield* PubSub.bounded<CanonicalEvent>(2048);

    let db: SqliteDb | null = null;
    try {
      db = yield* sqlite.open(config.eventLogDbPath);
      db.exec(`
        CREATE TABLE IF NOT EXISTS gateway_events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL,
          type TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          instance_id TEXT NOT NULL,
          directory TEXT,
          session_id TEXT,
          target_host_id TEXT,
          properties_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_gateway_events_dir ON gateway_events(directory, seq);
        CREATE INDEX IF NOT EXISTS idx_gateway_events_session ON gateway_events(session_id, seq);
      `);
    } catch {
      db = null;
    }

    let currentSeq = 0;
    if (db) {
      const row = db.prepare('SELECT MAX(seq) as maxSeq FROM gateway_events').get<{ maxSeq: number | null }>();
      currentSeq = Number(row?.maxSeq ?? 0);
    }

    const ring: Array<{ event: CanonicalEvent; bytes: number } | undefined> = [];
    let ringHead = 0;
    let ringBytes = 0;
    const directListeners = new Set<(event: CanonicalEvent) => void>();

    const insertStmt = db
      ? db.prepare(
          `INSERT INTO gateway_events (seq, id, type, timestamp, instance_id, directory, session_id, target_host_id, properties_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
      : null;
    const pruneStmt = db ? db.prepare('DELETE FROM gateway_events WHERE seq <= ?') : null;

    let pendingPersist: CanonicalEvent[] = [];
    let persistTimer: ReturnType<typeof setTimeout> | undefined;
    let persistedSincePrune = 0;
    let idCounter = 0;
    const idPrefix = crypto.randomBytes(2).toString('hex');

    const flushPersist = () => {
      if (persistTimer !== undefined) {
        clearTimeout(persistTimer);
        persistTimer = undefined;
      }
      if (!db || !insertStmt || pendingPersist.length === 0) return;
      const batch = pendingPersist;
      pendingPersist = [];
      try {
        db.transaction(() => {
          for (let i = 0; i < batch.length; i += 1) {
            const evt = batch[i]!;
            insertStmt.run(
              evt.seq,
              evt.id,
              evt.type,
              evt.timestamp,
              evt.instanceId,
              evt.directory ?? null,
              evt.sessionId ?? null,
              evt.targetHostId ?? null,
              JSON.stringify(evt.properties),
            );
          }
          persistedSincePrune += batch.length;
          if (pruneStmt && persistedSincePrune >= PRUNE_EVERY_N_WRITES && currentSeq > MAX_PERSISTED_EVENTS) {
            persistedSincePrune = 0;
            pruneStmt.run(currentSeq - MAX_PERSISTED_EVENTS);
          }
        });
      } catch {
        // Never drop live broadcast if disk write temporarily fails
      }
    };

    const schedulePersistFlush = () => {
      if (persistTimer !== undefined) return;
      persistTimer = setTimeout(flushPersist, PERSIST_FLUSH_MS);
      persistTimer.unref?.();
    };

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        flushPersist();
        directListeners.clear();
        ring.length = 0;
        ringHead = 0;
        ringBytes = 0;
      }),
    );

    const recordAndDispatch = (input: PublishEventInput): CanonicalEvent => {
      currentSeq += 1;
      idCounter = (idCounter + 1) & 0xffff;
      const properties = input.properties ?? {};
      const evt: CanonicalEvent = {
        seq: currentSeq,
        id: input.id ?? `evt_${currentSeq}_${idPrefix}${idCounter.toString(16).padStart(4, '0')}`,
        type: input.type,
        timestamp: Date.now(),
        instanceId: input.instanceId ?? 'opencode:builtin',
        directory: input.directory,
        sessionId: input.sessionId,
        targetHostId: input.targetHostId,
        properties,
      };

      if (input.persist !== false && insertStmt) {
        pendingPersist.push(evt);
        if (pendingPersist.length >= PERSIST_BATCH_SIZE) {
          flushPersist();
        } else {
          schedulePersistFlush();
        }
      }

      // SQLite replay flushes pending writes before reading. Only the in-memory fallback needs a ring.
      if (!db) {
        const bytes = estimateEventBytes(properties);
        ring.push({ event: evt, bytes });
        ringBytes += bytes;
        while (ring.length - ringHead > MAX_MEMORY_RING || (ringBytes > MAX_RING_BYTES && ring.length - ringHead > 1)) {
          ringBytes -= ring[ringHead]!.bytes;
          ring[ringHead++] = undefined;
        }
        if (ringHead >= 256 && ringHead * 2 >= ring.length) {
          ring.splice(0, ringHead);
          ringHead = 0;
        }
      }

      if (directListeners.size > 0) {
        for (const listener of directListeners) {
          try {
            listener(evt);
          } catch {
            // Never let one listener break event delivery to others
          }
        }
      }
      return evt;
    };

    const publishSync = (input: PublishEventInput): CanonicalEvent => {
      const evt = recordAndDispatch(input);
      if (!PubSub.publishUnsafe(pubsub, evt)) {
        void Effect.runPromise(PubSub.publish(pubsub, evt));
      }
      return evt;
    };

    const publish = (input: PublishEventInput): Effect.Effect<CanonicalEvent, never> =>
      Effect.suspend(() => {
        const evt = recordAndDispatch(input);
        if (PubSub.publishUnsafe(pubsub, evt)) {
          return Effect.succeed(evt);
        }
        return PubSub.publish(pubsub, evt).pipe(Effect.as(evt));
      });

    const onEvent = (listener: (event: CanonicalEvent) => void): (() => void) => {
      directListeners.add(listener);
      return () => {
        directListeners.delete(listener);
      };
    };

    const replaySince = (
      afterSeq: number,
      options: { readonly limit?: number; readonly directory?: string; readonly sessionId?: string } = {},
    ): Effect.Effect<ReadonlyArray<CanonicalEvent>, never> =>
      Effect.sync(() => {
        const limit = Math.min(Math.max(1, options.limit ?? 500), 2000);
        if (db) {
          flushPersist();
          const clauses = ['seq > ?'];
          const params: unknown[] = [afterSeq];
          if (options.directory) {
            clauses.push('directory = ?');
            params.push(options.directory);
          }
          if (options.sessionId) {
            clauses.push('session_id = ?');
            params.push(options.sessionId);
          }
          params.push(limit);
          const rows = db
            .prepare(
              `SELECT seq, id, type, timestamp, instance_id, directory, session_id, target_host_id, properties_json
               FROM gateway_events WHERE ${clauses.join(' AND ')} ORDER BY seq ASC LIMIT ?`,
            )
            .iterate<Record<string, unknown>>(...params);
          return Array.from(rows, (r) => ({
            seq: Number(r.seq),
            id: String(r.id),
            type: String(r.type),
            timestamp: Number(r.timestamp),
            instanceId: String(r.instance_id),
            directory: typeof r.directory === 'string' ? r.directory : undefined,
            sessionId: typeof r.session_id === 'string' ? r.session_id : undefined,
            targetHostId: typeof r.target_host_id === 'string' ? r.target_host_id : undefined,
            properties: JSON.parse(String(r.properties_json || '{}')) as Record<string, unknown>,
          }));
        }
        const out: CanonicalEvent[] = [];
        for (let i = ringHead; i < ring.length && out.length < limit; i += 1) {
          const e = ring[i]!.event;
          if (e.seq <= afterSeq) continue;
          if (options.directory && e.directory !== options.directory) continue;
          if (options.sessionId && e.sessionId !== options.sessionId) continue;
          out.push(e);
        }
        return out;
      });

    const subscribe = () => Stream.fromPubSub(pubsub);

    const createSseResponse: CanonicalEventBusService['createSseResponse'] = (options) =>
      Effect.sync(() => {
        let cleanupFn: (() => void) | null = null;

        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            let closed = false;
            let replaying = true;
            let lastSentSeq = options.afterSeq ?? 0;
            const bufferedLive: CanonicalEvent[] = [];

            const sendEvent = (evt: CanonicalEvent) => {
              if (closed || evt.seq <= lastSentSeq) return;
              lastSentSeq = evt.seq;
              const projected = projectEventForOutbound(evt, options.projection);
              if (!projected) return;
              const frame = `id: ${projected.seq}\nevent: ${projected.type}\ndata: ${JSON.stringify(projected)}\n\n`;
              try {
                controller.enqueue(SHARED_TEXT_ENCODER.encode(frame));
              } catch {
                closed = true;
              }
            };

            // Subscribe BEFORE replay so zero events are dropped in the replay/live gap
            const unsubscribe = onEvent((evt) => {
              if (closed) return;
              if (options.directory && evt.directory && evt.directory !== options.directory) return;
              if (replaying) {
                bufferedLive.push(evt);
              } else {
                sendEvent(evt);
              }
            });

            const replayed =
              options.afterSeq !== undefined
                ? Effect.runSync(replaySince(options.afterSeq, { directory: options.directory }))
                : [];

            // Protocol invariant: replay -> { type: 'ready' } -> live stream (deduplicated by seq)
            for (const item of replayed) {
              sendEvent(item);
            }
            const readyPayload = {
              type: 'ready',
              seq: currentSeq,
              timestamp: Date.now(),
            };
            if (!closed) {
              try {
                controller.enqueue(SHARED_TEXT_ENCODER.encode(`event: ready\ndata: ${JSON.stringify(readyPayload)}\n\n`));
              } catch {
                closed = true;
              }
            }
            replaying = false;
            for (const item of bufferedLive) {
              sendEvent(item);
            }
            bufferedLive.length = 0;

            const heartbeat = setInterval(() => {
              if (closed) {
                clearInterval(heartbeat);
                return;
              }
              try {
                controller.enqueue(SHARED_TEXT_ENCODER.encode(': heartbeat\n\n'));
              } catch {
                cleanup();
              }
            }, 30_000);
            heartbeat.unref?.();

            const cleanup = () => {
              if (closed) return;
              closed = true;
              clearInterval(heartbeat);
              unsubscribe();
              try {
                controller.close();
              } catch {
                // already closed
              }
            };
            cleanupFn = cleanup;

            if (options.signal) {
              if (options.signal.aborted) cleanup();
              else options.signal.addEventListener('abort', cleanup, { once: true });
            }
          },
          cancel() {
            cleanupFn?.();
          },
        });

        return new Response(body, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-store, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          },
        });
      });

    return {
      publish,
      publishSync,
      onEvent,
      replaySince,
      latestSeq: () => Effect.sync(() => currentSeq),
      subscribe,
      createSseResponse,
    };
  }),
);
