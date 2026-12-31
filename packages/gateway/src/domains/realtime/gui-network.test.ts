import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startGatewayServer, type GatewayServerController } from '../../server.ts';
import { createOutboundFrameBatcher, decodeFrameBatch } from '../../test/legacy-relay/batch.ts';
import { createTunnelHost, TunnelFrameType } from '../../test/legacy-relay/tunnel-host.ts';
import {
  GUI_NETWORK_CHUNK_BYTES,
  GUI_NETWORK_MAX_CONNECTIONS,
  GUI_NETWORK_WINDOW_BYTES,
  GUI_NETWORK_WS_PATH,
} from './gui-network.ts';

const servers: GatewayServerController[] = [];
const tcpServers: net.Server[] = [];
const rawSockets: Array<{ destroy?: () => void; close?: () => void }> = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  for (const sock of rawSockets) {
    try {
      sock.close?.();
      sock.destroy?.();
    } catch {
      // ignore
    }
  }
  rawSockets.length = 0;

  while (servers.length > 0) {
    const srv = servers.pop()!;
    await srv.stop().catch(() => {});
  }
  while (tcpServers.length > 0) {
    const srv = tcpServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function startTcpTarget(handler: (socket: net.Socket) => void): Promise<number> {
  const srv = net.createServer({ allowHalfOpen: true }, (socket) => {
    rawSockets.push(socket);
    handler(socket);
  });
  tcpServers.push(srv);
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  return (srv.address() as net.AddressInfo).port;
}

function packet(id: number, bytes: Uint8Array): Buffer<ArrayBuffer> {
  const frame = Buffer.allocUnsafe(bytes.length + 4);
  frame.writeUInt32BE(id, 0);
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).copy(frame, 4);
  return frame;
}

/** Sends a raw RFC 6455 HTTP upgrade request and returns the HTTP status code. */
function probeUpgradeStatus(
  port: number,
  requestPath: string,
  headers: Record<string, string> = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    rawSockets.push(socket);
    const key = crypto.randomBytes(16).toString('base64');
    const lines = [
      `GET ${requestPath} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
      '',
      '',
    ];
    let buf = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('upgrade probe timeout'));
    }, 5_000);
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      const idx = buf.indexOf('\r\n');
      if (idx !== -1) {
        clearTimeout(timer);
        const statusLine = buf.slice(0, idx);
        const match = /^HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine);
        socket.destroy();
        if (!match) {
          reject(new Error(`unexpected status line: ${statusLine}`));
          return;
        }
        resolve(Number(match[1]));
      }
    });
    socket.write(lines.join('\r\n'));
  });
}

function openWs(url: string, headers: Record<string, string> = {}): WebSocket {
  const SocketCtor = WebSocket as unknown as new (url: string, init: unknown) => WebSocket;
  const ws = new SocketCtor(url, { headers });
  ws.binaryType = 'arraybuffer';
  rawSockets.push(ws);
  return ws;
}

async function bootGateway(extra: Parameters<typeof startGatewayServer>[0] = {}) {
  const dataDir = await makeTempDir('yuri-gui-net-');
  const srv = await startGatewayServer({
    host: '127.0.0.1',
    port: 0,
    runtime: 'test',
    dataDir,
    messageQueueDispatchIntervalMs: 0,
    ...extra,
  });
  servers.push(srv);
  const port = srv.getPort()!;
  const origin = `http://127.0.0.1:${port}`;
  const client = await srv.auth.clients.createClient({
    label: 'Mobile GUI fixture',
    clientKind: 'mobile',
    authMethod: 'password',
  });
  const tokenRes = await fetch(`${origin}/auth/url-token`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${client.token}` },
  });
  expect(tokenRes.status).toBe(200);
  const { token } = (await tokenRes.json()) as { token: string };
  return { srv, port, origin, client, token };
}

describe('/api/gui-network/ws', () => {
  it('enforces real auth, origin, capacity (8), and client revocation gates', async () => {
    const { srv, port, origin, client, token } = await bootGateway();

    // Unauthenticated loopback without UI password -> 401
    expect(await probeUpgradeStatus(port, GUI_NETWORK_WS_PATH, { Origin: origin })).toBe(401);
    // Forged client token placed in yuri_url_token -> 401
    expect(
      await probeUpgradeStatus(port, `${GUI_NETWORK_WS_PATH}?yuri_url_token=${encodeURIComponent(client.token)}`, {
        Origin: origin,
      }),
    ).toBe(401);
    // Hostile Origin -> 403
    expect(
      await probeUpgradeStatus(port, `${GUI_NETWORK_WS_PATH}?yuri_url_token=${encodeURIComponent(token)}`, {
        Origin: 'https://untrusted.example',
      }),
    ).toBe(403);

    // Fill all 8 allowed concurrent connections, verify 9th is rejected with 503
    const opened: WebSocket[] = [];
    for (let i = 0; i < GUI_NETWORK_MAX_CONNECTIONS; i++) {
      const ws = openWs(`ws://127.0.0.1:${port}${GUI_NETWORK_WS_PATH}?yuri_url_token=${encodeURIComponent(token)}`, {
        Origin: origin,
      });
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve(), { once: true });
        ws.addEventListener('error', () => reject(new Error(`socket ${i} failed`)), { once: true });
      });
      opened.push(ws);
    }

    expect(
      await probeUpgradeStatus(port, `${GUI_NETWORK_WS_PATH}?yuri_url_token=${encodeURIComponent(token)}`, {
        Origin: origin,
      }),
    ).toBe(503);

    // Revoking the paired client immediately disconnects active gui-network sockets with 4001
    const closedPromise = new Promise<number>((resolve) => {
      opened[0]!.addEventListener('close', (ev) => resolve(ev.code), { once: true });
    });
    const revokeRes = await fetch(`${origin}/api/client-auth/clients/${encodeURIComponent(client.client.id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${client.token}` },
    });
    expect(revokeRes.status).toBe(200);
    expect(await closedPromise).toBe(4001);

    // After revocation, new upgrade with same token is rejected with 401
    expect(
      await probeUpgradeStatus(port, `${GUI_NETWORK_WS_PATH}?yuri_url_token=${encodeURIComponent(token)}`, {
        Origin: origin,
      }),
    ).toBe(401);

    void srv;
  });

  it('relays opaque bytes bidirectionally, preserves TCP half-close, and cleans up targets on disconnect', async () => {
    const { port, origin, token } = await bootGateway();
    const received: Buffer[] = [];
    let destination: net.Socket | null = null;
    const targetPort = await startTcpTarget((socket) => {
      destination = socket;
      socket.on('data', (chunk) => received.push(Buffer.from(chunk)));
      socket.on('end', () => socket.end(Buffer.from('after-fin')));
    });

    const ws = openWs(`ws://127.0.0.1:${port}${GUI_NETWORK_WS_PATH}?yuri_url_token=${encodeURIComponent(token)}`, {
      Origin: origin,
    });
    const controls: Array<Record<string, unknown>> = [];
    const dataFrames: Buffer[] = [];
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') {
        controls.push(JSON.parse(ev.data) as Record<string, unknown>);
      } else {
        dataFrames.push(Buffer.from(ev.data as ArrayBuffer));
      }
    });

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('ws open failed')), { once: true });
    });

    await vi.waitFor(() =>
      expect(controls).toContainEqual(
        expect.objectContaining({
          type: 'ready',
          version: 1,
          chunk: GUI_NETWORK_CHUNK_BYTES,
          window: GUI_NETWORK_WINDOW_BYTES,
          httpOrigin: `http://localhost:${port}`,
        }),
      ),
    );

    ws.send(JSON.stringify({ type: 'open', id: 1, hostname: '127.0.0.1', port: targetPort }));
    await vi.waitFor(() => expect(controls).toContainEqual({ type: 'opened', id: 1, credit: GUI_NETWORK_WINDOW_BYTES }));

    const payload = crypto.randomBytes(GUI_NETWORK_CHUNK_BYTES);
    ws.send(packet(1, payload));
    ws.send(JSON.stringify({ type: 'fin', id: 1 }));

    await vi.waitFor(() => expect(Buffer.concat(received)).toEqual(payload));
    await vi.waitFor(() => expect(dataFrames.length).toBe(1));
    expect(dataFrames[0]!.readUInt32BE(0)).toBe(1);
    expect(dataFrames[0]!.subarray(4).toString('utf8')).toBe('after-fin');
    expect(controls).toContainEqual({ type: 'credit', id: 1, bytes: payload.length });
    await vi.waitFor(() => expect(controls).toContainEqual({ type: 'fin', id: 1 }));

    ws.close();
    await vi.waitFor(() => expect(destination?.destroyed).toBe(true));
  });

  it('bounds outbound bytes by 128 KiB credit window and closes with 1008 on credit overflow', async () => {
    const { port, origin, token } = await bootGateway();
    const targetPort = await startTcpTarget((socket) => {
      socket.write(Buffer.alloc(256 * 1024, 7));
    });

    const ws = openWs(`ws://127.0.0.1:${port}${GUI_NETWORK_WS_PATH}?yuri_url_token=${encodeURIComponent(token)}`, {
      Origin: origin,
    });
    const receivedChunks: Buffer[] = [];
    const closePromise = new Promise<number>((resolve) => {
      ws.addEventListener('close', (ev) => resolve(ev.code), { once: true });
    });
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') {
        receivedChunks.push(Buffer.from(ev.data as ArrayBuffer).subarray(4));
      }
    });

    await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve(), { once: true }));
    ws.send(JSON.stringify({ type: 'open', id: 2, hostname: '127.0.0.1', port: targetPort }));

    await vi.waitFor(() => expect(Buffer.concat(receivedChunks).length).toBe(GUI_NETWORK_WINDOW_BYTES));
    ws.send(JSON.stringify({ type: 'credit', id: 2, bytes: GUI_NETWORK_WINDOW_BYTES }));
    await vi.waitFor(() => expect(Buffer.concat(receivedChunks)).toEqual(Buffer.alloc(256 * 1024, 7)));

    // Exceeding credit window -> protocol close 1008
    ws.send(JSON.stringify({ type: 'credit', id: 2, bytes: GUI_NETWORK_WINDOW_BYTES + 1 }));
    expect(await closePromise).toBe(1008);
  });

  it('emits fin after draining a large multi-window echo response (393529 bytes)', async () => {
    const { port, origin, token } = await bootGateway();
    const payload = crypto.randomBytes(393_529);
    const targetPort = await startTcpTarget((socket) => {
      socket.on('data', (chunk) => socket.write(chunk));
      socket.on('end', () => socket.end());
    });

    const ws = openWs(`ws://127.0.0.1:${port}${GUI_NETWORK_WS_PATH}?yuri_url_token=${encodeURIComponent(token)}`, {
      Origin: origin,
    });
    const controls: Array<Record<string, unknown>> = [];
    const receivedChunks: Buffer[] = [];
    let credit = 0;
    let sent = 0;

    const pumpSend = () => {
      while (sent < payload.length && credit > 0) {
        const size = Math.min(GUI_NETWORK_CHUNK_BYTES, payload.length - sent, credit);
        ws.send(packet(3, payload.subarray(sent, sent + size)));
        sent += size;
        credit -= size;
      }
      if (sent === payload.length) {
        ws.send(JSON.stringify({ type: 'fin', id: 3 }));
        sent += 1;
      }
    };

    ws.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') {
        const buf = Buffer.from(ev.data as ArrayBuffer);
        receivedChunks.push(buf.subarray(4));
        ws.send(JSON.stringify({ type: 'credit', id: 3, bytes: buf.length - 4 }));
        return;
      }
      const ctrl = JSON.parse(ev.data) as { type: string; credit?: number; bytes?: number };
      controls.push(ctrl);
      if (ctrl.type === 'opened') credit += ctrl.credit ?? 0;
      if (ctrl.type === 'credit') credit += ctrl.bytes ?? 0;
      if (ctrl.type === 'opened' || ctrl.type === 'credit') pumpSend();
    });

    await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve(), { once: true }));
    ws.send(JSON.stringify({ type: 'open', id: 3, hostname: '127.0.0.1', port: targetPort }));

    await vi.waitFor(() => expect(controls).toContainEqual({ type: 'fin', id: 3 }), { timeout: 10_000 });
    expect(Buffer.concat(receivedChunks)).toEqual(payload);
  });

  it('carries opaque binary traffic through Relay TunnelHost with immediate flush bypassing the 150ms batcher', async () => {
    const { srv, port, token } = await bootGateway();
    const engine = srv.nativeEngine;
    const targetPort = await startTcpTarget((socket) => {
      socket.on('data', (chunk) => socket.write(chunk));
    });

    const immediateFlags: boolean[] = [];
    const flushedFrames: Array<{ frameType: number; streamId: number; payload: Uint8Array }> = [];
    const batcher = createOutboundFrameBatcher((batchPlaintext) => {
      for (const raw of decodeFrameBatch(batchPlaintext)) {
        const decoded = Effect.runSync(engine.decodeTunnelFrame(raw));
        flushedFrames.push({
          frameType: decoded.frameType,
          streamId: decoded.streamId,
          payload: decoded.payload,
        });
      }
    }, 60_000); // Huge window proves immediate flush fires without waiting on batch timer

    const host = createTunnelHost({
      engine,
      connectionId: 'gui-network-relay-test',
      getLocalPort: () => port,
      authorizeRequest: async request => new URL(request.url).searchParams.get('yuri_url_token') === token,
      getBufferedAmount: () => 0,
      sendFrame: (frame, immediate) => {
        immediateFlags.push(Boolean(immediate));
        batcher.enqueue(frame, immediate);
      },
    });

    const encode = (type: number, streamId: number, payload: Uint8Array) =>
      Effect.runSync(engine.encodeTunnelFrame(type, streamId, payload, false));
    const sendControl = (obj: Record<string, unknown>) =>
      host.handleFrame(encode(TunnelFrameType.WsText, 2, Buffer.from(JSON.stringify(obj), 'utf8')));

    try {
      await host.handleFrame(
        encode(
          TunnelFrameType.WsOpen,
          2,
          Buffer.from(JSON.stringify({ path: GUI_NETWORK_WS_PATH, query: `yuri_url_token=${token}` }), 'utf8'),
        ),
      );
      await vi.waitFor(() => expect(flushedFrames.some((f) => f.frameType === TunnelFrameType.WsOpened)).toBe(true));

      await sendControl({ type: 'open', id: 3, hostname: '127.0.0.1', port: targetPort });
      await vi.waitFor(() =>
        expect(
          flushedFrames
            .filter((f) => f.frameType === TunnelFrameType.WsText)
            .map((f) => JSON.parse(Buffer.from(f.payload).toString('utf8'))),
        ).toContainEqual({ type: 'opened', id: 3, credit: GUI_NETWORK_WINDOW_BYTES }),
      );

      const binaryFrame = packet(3, crypto.randomBytes(8192));
      await host.handleFrame(encode(TunnelFrameType.WsBinary, 2, binaryFrame));

      await vi.waitFor(() => expect(flushedFrames.some((f) => f.frameType === TunnelFrameType.WsBinary)).toBe(true));
      const echoed = flushedFrames.find((f) => f.frameType === TunnelFrameType.WsBinary)!;
      expect(Buffer.from(echoed.payload)).toEqual(binaryFrame);
      expect(immediateFlags.some(Boolean)).toBe(true);
    } finally {
      host.close();
      batcher.dispose();
    }
  });

  it('reads remote preview files and reflects icon replacement and removal from a second gateway', async () => {
    const peer = await bootGateway({ runtime: 'ssh-remote', opencodeMode: 'builtin' });
    const hub = await bootGateway({ remoteHostsAdapter: {
      listHosts: () => [{ id: 'peer', name: 'Peer', source: 'direct' }],
      prepareHost: async () => ({ baseUrl: peer.origin, token: peer.client.token }),
    } });
    const dir = await makeTempDir('yuri-preview-');
    const file = path.join(dir, 'colors.eficy');
    await fs.writeFile(file, 'export default function Colors() { return null }');
    const headers = { Authorization: `Bearer ${hub.client.token}`, 'Content-Type': 'application/json' };
    const root = `${hub.origin}/api/hosts/peer`;
    const connect = await fetch(`${root}/connect`, { method: 'POST', headers });
    const { host } = await connect.json() as { host: { instanceId: string; scopeGeneration: string } };
    const scoped = { ...headers, 'x-yuri-target-instance': host.instanceId, 'x-yuri-target-scope-generation': host.scopeGeneration };
    const attach = await fetch(`${root}/projects`, { method: 'POST', headers: scoped, body: JSON.stringify({ path: dir }) });
    expect(attach.status).toBe(200);
    const { project } = await attach.json() as { project: { id: string; remoteProjectId: string } };
    const linked = `${root}/projects/${project.id}`;
    const edit = { method: 'PATCH', body: JSON.stringify({ icon: 'rocket', color: 'primary' }) };
    expect((await fetch(linked, { ...edit, headers: { ...scoped, 'x-yuri-target-scope-generation': 'retired' } })).status).toBe(409);
    const edited = await fetch(linked, { ...edit, headers: scoped });
    expect(await edited.json()).toMatchObject({ project: { id: project.id, icon: 'rocket', color: 'primary' } });
    const query = new URLSearchParams({ path: file, directory: dir, optional: 'true' });
    const preview = await fetch(`${root}/api/fs/read?${query}`, { headers: scoped });
    expect(preview.headers.get('x-yuri-target-scope-generation')).toBe(host.scopeGeneration);
    expect(preview.headers.get('x-yuri-file-exists')).toBe('true');
    expect(await preview.text()).toBe(await fs.readFile(file, 'utf8'));
    const iconPath = `/api/projects/${encodeURIComponent(project.remoteProjectId)}/icon`;
    const iconHeaders = { ...headers, Authorization: `Bearer ${peer.client.token}` };
    const catalog = async () => (await (await fetch(`${hub.origin}/api/hosts`, { headers })).json() as { projects: { iconImage?: { updatedAt: number } }[] }).projects[0];
    for (const color of ['red', 'blue']) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><circle r="4" fill="${color}"/></svg>`;
      const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
      const update = await fetch(peer.origin + iconPath, { method: 'PUT', headers: iconHeaders, body: JSON.stringify({ dataUrl }) });
      expect(update.status).toBe(200);
      const receipt = await update.json() as { project: { iconImage: { updatedAt: number } } };
      await vi.waitFor(async () => expect((await catalog())?.iconImage).toEqual(receipt.project.iconImage), { timeout: 4000 });
      expect(await (await fetch(root + iconPath, { headers: scoped })).text()).toBe(svg);
    }
    expect((await fetch(peer.origin + iconPath, { method: 'DELETE', headers: iconHeaders })).status).toBe(200);
    await vi.waitFor(async () => expect(await catalog()).not.toHaveProperty('iconImage'), { timeout: 4000 });
    const staleReceipt = await fetch(linked, { method: 'PATCH', headers: scoped, body: JSON.stringify({ iconImage: { updatedAt: 1 } }) });
    expect(staleReceipt.status).toBe(200);
    expect((await staleReceipt.json() as { project: unknown }).project).not.toHaveProperty('iconImage');
  }, 20000);

  it('proxies /api/hosts/:hostId/api/gui-network/ws to a remote host with instance/scope fencing', async () => {
    const remote = await bootGateway({ runtime: 'ssh-remote', opencodeMode: 'builtin' });
    const hub = await bootGateway({
      remoteHostsAdapter: {
        listHosts: () => [{ id: 'remote-1', name: 'Remote Box', source: 'direct' }],
        prepareHost: async () => ({ baseUrl: remote.origin, token: remote.client.token }),
      },
    });

    // Establish remote host connection on hub to get pinned instanceId & scopeGeneration
    const connectRes = await fetch(`${hub.origin}/api/hosts/remote-1/connect`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${hub.client.token}` },
    });
    expect(connectRes.status).toBe(200);
    const { host } = (await connectRes.json()) as {
      host: { instanceId: string; scopeGeneration: string };
    };

    const remotePath = `/api/hosts/remote-1/api/gui-network/ws?yuri_url_token=${encodeURIComponent(hub.token)}`;
    // Partial scope header -> 403
    expect(
      await probeUpgradeStatus(hub.port, remotePath, {
        Origin: hub.origin,
        'x-yuri-target-instance': host.instanceId,
      }),
    ).toBe(403);
    // Stale scope generation -> 409
    expect(
      await probeUpgradeStatus(hub.port, remotePath, {
        Origin: hub.origin,
        'x-yuri-target-instance': host.instanceId,
        'x-yuri-target-scope-generation': 'stale-scope',
      }),
    ).toBe(409);

    // Valid scoped remote gui-network upgrade relays TCP bytes end to end
    const targetPort = await startTcpTarget((socket) => {
      socket.on('data', (chunk) => socket.write(chunk));
    });
    const ws = openWs(`ws://127.0.0.1:${hub.port}${remotePath}`, {
      Origin: hub.origin,
      'x-yuri-target-instance': host.instanceId,
      'x-yuri-target-scope-generation': host.scopeGeneration,
    });
    const controls: Array<Record<string, unknown>> = [];
    const dataFrames: Buffer[] = [];
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') controls.push(JSON.parse(ev.data) as Record<string, unknown>);
      else dataFrames.push(Buffer.from(ev.data as ArrayBuffer));
    });

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('remote gui ws failed')), { once: true });
    });

    await vi.waitFor(() =>
      expect(controls).toContainEqual(
        expect.objectContaining({ type: 'ready', version: 1, httpOrigin: `http://localhost:${remote.port}` }),
      ),
    );
    ws.send(JSON.stringify({ type: 'open', id: 9, hostname: '127.0.0.1', port: targetPort }));
    await vi.waitFor(() => expect(controls).toContainEqual({ type: 'opened', id: 9, credit: GUI_NETWORK_WINDOW_BYTES }));

    const echoBody = crypto.randomBytes(4096);
    ws.send(packet(9, echoBody));
    await vi.waitFor(() => expect(dataFrames.length).toBe(1));
    expect(dataFrames[0]!.readUInt32BE(0)).toBe(9);
    expect(dataFrames[0]!.subarray(4)).toEqual(echoBody);

    // Revoking the paired client closes active remote WS bridges
    const closed = new Promise<number>((resolve) => ws.addEventListener('close', (ev) => resolve(ev.code), { once: true }));
    const revokeRes = await fetch(`${hub.origin}/api/client-auth/clients/${encodeURIComponent(hub.client.client.id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${hub.client.token}` },
    });
    expect(revokeRes.status).toBe(200);
    expect(await closed).toBe(4001);
  });

  it('serves /api/dictation/ws with ready, ping/pong, local_unsupported error, and openai-compatible streaming', async () => {
    const { port, origin, token, client } = await bootGateway();
    const ws = openWs(`ws://127.0.0.1:${port}/api/dictation/ws?yuri_url_token=${encodeURIComponent(token)}`, {
      Origin: origin,
    });
    const messages: Array<Record<string, unknown>> = [];
    ws.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') messages.push(JSON.parse(ev.data) as Record<string, unknown>);
    });
    await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve(), { once: true }));
    await vi.waitFor(() => expect(messages).toContainEqual(expect.objectContaining({ type: 'ready' })));

    ws.send(JSON.stringify({ type: 'ping' }));
    await vi.waitFor(() => expect(messages).toContainEqual({ type: 'pong' }));

    // Default provider is 'local' -> returns local_unsupported
    ws.send(JSON.stringify({ type: 'start', dictationId: 'd-local', format: 'audio/pcm;rate=16000;bits=16' }));
    await vi.waitFor(() =>
      expect(messages).toContainEqual(expect.objectContaining({
        type: 'error',
        dictationId: 'd-local',
        reasonCode: 'local_unsupported',
        retryable: false,
      })),
    );

    // Switch to openai-compatible backed by a local stub HTTP server
    const sttServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: 'hello gateway dictation' }));
      });
    });
    await new Promise<void>((resolve) => sttServer.listen(0, '127.0.0.1', resolve));
    const sttPort = (sttServer.address() as net.AddressInfo).port;
    try {
      const putRes = await fetch(`${origin}/api/voice/settings`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${client.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sttProvider: 'openai-compatible',
          sttServerUrl: `http://127.0.0.1:${sttPort}/v1`,
          sttModel: 'whisper-1',
        }),
      });
      expect(putRes.status).toBe(200);

      ws.send(JSON.stringify({ type: 'start', dictationId: 'd-cloud', format: 'audio/pcm;rate=16000;bits=16' }));
      await vi.waitFor(() => expect(messages).toContainEqual({ type: 'ack', dictationId: 'd-cloud', ackSeq: -1 }));

      // Send a non-silent PCM16 chunk (amplitude 4000 > silence threshold 300)
      const pcm = Buffer.alloc(640);
      for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(4000, i);
      ws.send(JSON.stringify({ type: 'chunk', dictationId: 'd-cloud', seq: 0, audio: pcm.toString('base64') }));
      await vi.waitFor(() => expect(messages).toContainEqual({ type: 'ack', dictationId: 'd-cloud', ackSeq: 0 }));

      ws.send(JSON.stringify({ type: 'finish', dictationId: 'd-cloud', finalSeq: 0 }));
      await vi.waitFor(() =>
        expect(messages).toContainEqual({ type: 'final', dictationId: 'd-cloud', text: 'hello gateway dictation' }),
      );
    } finally {
      ws.close();
      await new Promise<void>((resolve) => sttServer.close(() => resolve()));
    }
  });
});
