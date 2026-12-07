/** A small, process-local replay window. No transcript content or credentials are persisted. */
import crypto from 'node:crypto';

export interface NotificationPayload {
  readonly title: string;
  readonly body?: string;
  readonly tag?: string;
  readonly kind?: string;
  readonly sessionId?: string;
  readonly assistantID?: string;
  readonly directory?: string;
  readonly requireHidden?: boolean;
}

const FIELD_LIMITS = { tag: 256, kind: 64, sessionId: 256, assistantID: 256, directory: 1024 } as const;

export function createNativeNotificationStream(
  options: { now?: () => number; maxEntries?: number; ttlMs?: number; heartbeatMs?: number } = {},
) {
  const { now = Date.now, maxEntries = 128, ttlMs = 15 * 60_000, heartbeatMs = 60_000 } = options;
  const epoch = crypto.randomUUID();
  const history: Array<{ sequence: number; at: number; data: Record<string, unknown> }> = [];
  const clients = new Set<(entry: { sequence: number; data: Record<string, unknown> }) => void>();
  let sequence = 0;

  const prune = () => {
    while (history.length && (history.length > maxEntries || history[0]!.at < now() - ttlMs)) history.shift();
  };

  return {
    publish(payload: NotificationPayload) {
      if (!payload?.title?.trim()) return;
      const data: Record<string, unknown> = {
        type: 'notification',
        title: payload.title.slice(0, 256),
        body: String(payload.body ?? '').slice(0, 1024),
        requireHidden: payload.requireHidden === true,
      };
      for (const [field, limit] of Object.entries(FIELD_LIMITS)) {
        const value = payload[field as keyof typeof FIELD_LIMITS];
        if (typeof value === 'string') data[field] = value.slice(0, limit);
      }
      const entry = { sequence: ++sequence, at: now(), data };
      history.push(entry);
      prune();
      for (const client of clients) client(entry);
    },

    connect(input: { lastEventId: string | null; signal?: AbortSignal; authorize?: () => Promise<boolean> }): Response {
      const encoder = new TextEncoder();
      let cleanup = () => {};
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            let closed = false;
            let checking = false;
            let heartbeat: ReturnType<typeof setInterval> | undefined;
            const send = (entry: { sequence: number; data: Record<string, unknown> }) =>
              write(`id: ${epoch}:${entry.sequence}\ndata: ${JSON.stringify(entry.data)}\n\n`);
            cleanup = () => {
              if (closed) return;
              closed = true;
              clients.delete(send);
              clearInterval(heartbeat);
              input.signal?.removeEventListener('abort', cleanup);
              try {
                controller.close();
              } catch {
                // already cancelled
              }
            };
            // A slow consumer is disconnected; its last processed cursor recovers retained events.
            const write = (chunk: string) => {
              if (closed) return;
              if ((controller.desiredSize ?? 0) <= 0) return cleanup();
              controller.enqueue(encoder.encode(chunk));
            };
            if (input.signal?.aborted) return cleanup();
            input.signal?.addEventListener('abort', cleanup, { once: true });

            prune();
            const suffix = input.lastEventId?.startsWith(`${epoch}:`) ? input.lastEventId.slice(epoch.length + 1) : '';
            const last = /^\d+$/.test(suffix) ? Number(suffix) : -1;
            const known = last >= 0 && last <= sequence;
            // Unknown or expired cursors are an explicit gap, never a successful replay.
            const gap = Boolean(input.lastEventId && (!known || last < (history[0]?.sequence ?? sequence + 1) - 1));
            if (known) for (const entry of history) if (entry.sequence > last) send(entry);
            send({ sequence, data: { type: 'ready', gap } });
            clients.add(send);
            heartbeat = setInterval(async () => {
              if (checking) return;
              checking = true;
              try {
                if (input.authorize && !(await input.authorize())) cleanup();
                else write(': heartbeat\n\n');
              } catch {
                cleanup();
              } finally {
                checking = false;
              }
            }, heartbeatMs);
            heartbeat.unref?.();
          },
          cancel: () => cleanup(),
        },
        new ByteLengthQueuingStrategy({ highWaterMark: 1024 * 1024 }),
      );
      return new Response(body, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no',
        },
      });
    },
  };
}
