import { createServicePipe } from './service-pipe.fixture.ts';
import { describe, expect, it } from 'vitest';
import { isSwarmNetworkError } from './errors.ts';
import { executeClientHttpOverStream, handleServerHttpOverStream, type StreamByteMetrics } from './framing.ts';
import type { TandemPrincipal, TandemRoute, TandemStream } from './sdk-types.ts';

const PEER_A: TandemPrincipal = {
  issuerId: 'issuer-1',
  accountId: 'acc-1',
  networkId: 'net-1',
  appId: 'yuri',
  deviceId: 'dev-a',
  instanceId: 'inst-a',
};

const PEER_B: TandemPrincipal = {
  issuerId: 'issuer-1',
  accountId: 'acc-1',
  networkId: 'net-1',
  appId: 'yuri',
  deviceId: 'dev-b',
  instanceId: 'inst-b',
};

const ROUTE_AB: TandemRoute = {
  offerKey: {
    issuerId: 'issuer-1',
    accountId: 'acc-1',
    networkId: 'net-1',
    appId: 'yuri',
    deviceId: 'dev-b',
    instanceId: 'inst-b',
    service: 'catalog',
    offerId: 'offer-1',
  },
  generation: 1,
  revision: 'rev-1',
  path: 'direct_tcp',
  observedAt: 1000,
  expiresAt: 9999999999999,
};

function createConnectedStreamPair(streamId = 'stream-test'): {
  client: TandemStream;
  server: TandemStream;
  dropServerToClient: (err: Error) => void;
  dropClientToServer: (err: Error) => void;
  clientCancelled: () => boolean;
} {
  const c2s = createServicePipe();
  const s2c = createServicePipe();
  let cancelled = false;

  const client: TandemStream = {
    streamId,
    route: ROUTE_AB,
    peer: PEER_B,
    readServiceFrame: s2c.read,
    writeServiceFrame: c2s.write,
    shutdownWrite: async () => {
      c2s.end();
    },
    cancel: async (reason) => {
      cancelled = true;
      const err = new Error(reason ?? 'cancelled');
      c2s.fail(err);
      s2c.fail(err);
    },
    close: async () => {
      c2s.end();
      s2c.end();
    },
  };

  const server: TandemStream = {
    streamId,
    route: ROUTE_AB,
    peer: PEER_A,
    readServiceFrame: c2s.read,
    writeServiceFrame: s2c.write,
    shutdownWrite: async () => {
      s2c.end();
    },
    cancel: async (reason) => {
      const err = new Error(reason ?? 'cancelled');
      c2s.fail(err);
      s2c.fail(err);
    },
    close: async () => {
      c2s.end();
      s2c.end();
    },
  };

  return {
    client,
    server,
    dropServerToClient: (err) => s2c.fail(err),
    dropClientToServer: (err) => c2s.fail(err),
    clientCancelled: () => cancelled,
  };
}

describe('HTTP-over-TandemStream framing', () => {
  it('round-trips HTTP request/response, strips spoofed identity headers, and accounts business vs wire bytes', async () => {
    const { client, server } = createConnectedStreamPair('stream-1');
    let seenHeaders: Headers | null = null;
    let seenPath = '';
    let seenPrincipal: TandemPrincipal | null = null;

    const serverTask = handleServerHttpOverStream(server, PEER_A, async (req, caller) => {
      seenHeaders = req.headers;
      const url = new URL(req.url);
      seenPath = `${url.pathname}${url.search}`;
      seenPrincipal = caller.principal;
      const payload = await req.json();
      return Response.json({ echoed: payload, verifiedDevice: caller.principal.deviceId }, { status: 201, headers: { 'x-served': 'ok' } });
    });

    const totals = { sent: 7, received: 11 };
    const metrics: StreamByteMetrics = {
      totals,
      businessBytesSent: 0,
      businessBytesReceived: 0,
      wireBytesSent: 0,
      wireBytesReceived: 0,
    };

    const req = new Request('http://yuri.local/page?limit=20', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-tandem-principal': '{"deviceId":"spoofed-evil"}',
        'x-yuri-caller-principal': 'spoofed',
        'x-custom-ok': 'hello',
      },
      body: JSON.stringify({ hello: 'swarm' }),
    });

    const res = await executeClientHttpOverStream(client, req, { metrics });
    expect(totals.sent).toBeGreaterThan(7);
    expect(totals.received).toBeGreaterThan(11);
    const body = await res.json();
    await serverTask;
    expect(totals).toEqual({ sent: 7 + metrics.wireBytesSent, received: 11 + metrics.wireBytesReceived });

    expect(res.status).toBe(201);
    expect(res.headers.get('x-served')).toBe('ok');
    expect(seenPath).toBe('/page?limit=20');
    expect(seenPrincipal).toEqual(PEER_A);
    expect(seenHeaders!.get('x-tandem-principal')).toBeNull();
    expect(seenHeaders!.get('x-yuri-caller-principal')).toBeNull();
    expect(seenHeaders!.get('x-custom-ok')).toBe('hello');
    expect(body).toEqual({ echoed: { hello: 'swarm' }, verifiedDevice: 'dev-a' });
    expect(metrics.businessBytesSent).toBeGreaterThan(0);
    expect(metrics.wireBytesSent).toBeGreaterThan(metrics.businessBytesSent);
    expect(metrics.businessBytesReceived).toBeGreaterThan(0);
    expect(metrics.wireBytesReceived).toBeGreaterThan(metrics.businessBytesReceived);
  });

  it('streams SSE response chunks incrementally without buffering the whole response', async () => {
    const { client, server } = createConnectedStreamPair('stream-sse');
    let sendSecondChunk!: () => void;
    const secondChunkGate = new Promise<void>((resolve) => {
      sendSecondChunk = resolve;
    });

    const serverTask = handleServerHttpOverStream(server, PEER_A, async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode('data: chunk-1\n\n'));
          await secondChunkGate;
          controller.enqueue(encoder.encode('data: chunk-2\n\n'));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    const res = await executeClientHttpOverStream(client, new Request('http://yuri.local/watch'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    // First chunk MUST arrive BEFORE second chunk is even generated!
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(decoder.decode(first.value)).toBe('data: chunk-1\n\n');

    sendSecondChunk();
    const second = await reader.read();
    expect(second.done).toBe(false);
    expect(decoder.decode(second.value)).toBe('data: chunk-2\n\n');

    const end = await reader.read();
    expect(end.done).toBe(true);
    await serverTask;
  });

  it('maps failure before first business byte to transportFailedBeforeDispatch, and failure after first business byte to delivery_unknown', async () => {
    // Case A: failure BEFORE first business byte committed
    const failingBeforeWrite: TandemStream = {
      streamId: 'stream-pre',
      route: ROUTE_AB,
      peer: PEER_B,
      readServiceFrame: async () => null,
      writeServiceFrame: async () => {
        const err = new Error('connection reset before first write') as Error & { code?: string };
        err.code = 'transportFailedBeforeDispatch';
        throw err;
      },
      shutdownWrite: async () => {},
      cancel: async () => {},
      close: async () => {},
    };

    try {
      await executeClientHttpOverStream(failingBeforeWrite, new Request('http://yuri.local/test', { method: 'POST', body: 'hi' }));
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(isSwarmNetworkError(err)).toBe(true);
      if (isSwarmNetworkError(err)) {
        expect(err.code).toBe('transportFailedBeforeDispatch');
      }
    }

    // Case B: failure AFTER first business byte was written (response never arrives)
    const { client, dropServerToClient } = createConnectedStreamPair('stream-mid');
    const reqPromise = executeClientHttpOverStream(
      client,
      new Request('http://yuri.local/commit', { method: 'POST', body: 'important-mutation' }),
    );
    // Give request write a tick to commit business bytes, then drop return channel
    await new Promise((r) => setTimeout(r, 15));
    dropServerToClient(new Error('socket dropped mid-flight'));

    try {
      await reqPromise;
      expect.unreachable('should have thrown delivery_unknown');
    } catch (err) {
      expect(isSwarmNetworkError(err)).toBe(true);
      if (isSwarmNetworkError(err)) {
        expect(err.code).toBe('delivery_unknown');
        expect(err.lastKnownOffset).toBeGreaterThan(0);
        expect(err.streamId).toBe('stream-mid');
      }
    }
  });

  it('propagates AbortSignal cancellation to stream.cancel()', async () => {
    const { client, clientCancelled } = createConnectedStreamPair('stream-cancel');
    const controller = new AbortController();
    const pending = executeClientHttpOverStream(client, new Request('http://yuri.local/long', { signal: controller.signal }));

    await new Promise((r) => setTimeout(r, 10));
    controller.abort();

    try {
      await pending;
      expect.unreachable('should have thrown cancelled');
    } catch (err) {
      expect(isSwarmNetworkError(err)).toBe(true);
      if (isSwarmNetworkError(err)) {
        expect(err.code).toBe('cancelled');
      }
    }
    expect(clientCancelled()).toBe(true);
  });

  it('reuses the active frame sequence number when sending an ERR frame after RES_HEAD and RES_BODY (YP-cross F3)', async () => {
    const { client, server } = createConnectedStreamPair('stream-sse-mid-err');

    const serverTask = handleServerHttpOverStream(server, PEER_A, async () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: part1:C:\n\n'));
          setTimeout(() => {
            controller.error(new Error('upstream_sse_socket_destroyed'));
          }, 15);
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    const res = await executeClientHttpOverStream(client, new Request('http://yuri.local/v1/chat/completions'));
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe('data: part1:C:\n\n');

    try {
      await reader.read();
      expect.unreachable('second read must surface mid-stream ERR frame');
    } catch (err) {
      expect(isSwarmNetworkError(err)).toBe(true);
      if (isSwarmNetworkError(err)) {
        expect(err.message).not.toContain('Out-of-order frame sequence');
        expect(err.message).toContain('upstream_sse_socket_destroyed');
        expect(err.code).toBe('delivery_unknown');
      }
    }
    await serverTask;
  });
});
