import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { WebSocket } from 'ws';

import {
  allocateFreePort,
  buildWsRoute,
  createIdentity,
  createWsTracker,
  eventually,
  httpRequest,
  requireNativeBinary,
  runCliSync,
  spawnRelayProcess,
} from './helpers.mjs';

const processes = [];
const ws = createWsTracker();

const startNativeRelay = async ({ args = [], env = {} } = {}) => {
  const binary = requireNativeBinary('yuri-relay');
  const proc = await spawnRelayProcess({ binary, args, env });
  processes.push(proc);
  return proc;
};

const connectControl = async (relay, host, overrides = {}) => {
  const route = buildWsRoute(relay.wsUrl, host.params('host-control', undefined, overrides));
  const socket = await ws.open(route);
  const sync = await ws.nextJson(socket);
  return { socket, sync, route };
};

const connectPair = async (relay, host, control) => {
  const client = await ws.open(buildWsRoute(relay.wsUrl, host.params('client')));
  const connected = await ws.nextJson(control);
  expect(connected.type).toBe('connected');
  expect(typeof connected.connectionId).toBe('string');
  const data = await ws.open(buildWsRoute(relay.wsUrl, host.params('host-data', connected.connectionId)));
  return { client, data, connectionId: connected.connectionId };
};

afterEach(async () => {
  await ws.closeAll();
  await Promise.all(processes.splice(0).map((proc) => proc.stop()));
});

describe('native yuri-relay CLI & HTTP health contract', () => {
  it('supports --help, --version, --json, invalid flag exit code 1, and --healthcheck', async () => {
    const binary = requireNativeBinary('yuri-relay');

    const help = runCliSync(binary, ['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage: yuri-relay');

    const helpJson = runCliSync(binary, ['--json', '--help']);
    expect(helpJson.status).toBe(0);
    expect(JSON.parse(helpJson.stdout)).toMatchObject({ status: 'ok', help: expect.stringContaining('Usage: yuri-relay') });

    const version = runCliSync(binary, ['--version']);
    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);

    const versionJson = runCliSync(binary, ['--json', '--version']);
    expect(versionJson.status).toBe(0);
    expect(JSON.parse(versionJson.stdout)).toMatchObject({ status: 'ok', version: expect.stringMatching(/^\d+\.\d+\.\d+/) });

    for (const badArgs of [
      ['--unknown-flag'],
      ['--port'],
      ['--port', '65536'],
      ['--path', 'ws'],
      ['--path', '/ws?bad=1'],
      ['--public-url', 'http://relay.example.com/ws'],
    ]) {
      const result = runCliSync(binary, badArgs);
      expect(result.status).toBe(1);
    }

    const badJson = runCliSync(binary, ['--json', '--unknown-flag']);
    expect(badJson.status).toBe(1);
    expect(JSON.parse(badJson.stdout)).toMatchObject({ status: 'error' });

    const badEnv = runCliSync(binary, ['--port', '0'], {
      env: { YURI_RELAY_SERVER_MAX_HOSTS: '0' },
    });
    expect(badEnv.status).toBe(1);

    const badReplayEnv = runCliSync(binary, ['--port', '0'], {
      env: { YURI_RELAY_SERVER_TIMESTAMP_SKEW_MS: '100', YURI_RELAY_SERVER_REPLAY_MS: '100' },
    });
    expect(badReplayEnv.status).toBe(1);

    const relay = await startNativeRelay();
    expect(relay.startupJson).toMatchObject({
      status: 'ok',
      host: '127.0.0.1',
      port: relay.port,
      path: '/ws',
      url: relay.wsUrl,
    });

    const healthy = runCliSync(binary, ['--host', '127.0.0.1', '--port', String(relay.port), '--healthcheck']);
    expect(healthy.status).toBe(0);

    const closedPort = await allocateFreePort();
    const unhealthy = runCliSync(binary, ['--host', '127.0.0.1', '--port', String(closedPort), '--healthcheck']);
    expect(unhealthy.status).toBe(1);
  });

  it('serves GET/HEAD /healthz and /readyz with cache-control: no-store and 404 for unknown routes', async () => {
    const relay = await startNativeRelay();

    for (const pathname of ['/healthz', '/readyz']) {
      const getRes = await httpRequest(relay.httpBaseUrl, pathname, { method: 'GET' });
      expect(getRes.status).toBe(200);
      expect(getRes.headers['cache-control']).toBe('no-store');
      expect(getRes.json).toEqual({ status: 'ok' });

      const headRes = await httpRequest(relay.httpBaseUrl, pathname, { method: 'HEAD' });
      expect(headRes.status).toBe(200);
      expect(headRes.headers['cache-control']).toBe('no-store');
      expect(headRes.body).toBe('');
    }

    for (const [method, pathname] of [
      ['POST', '/healthz'],
      ['GET', '/does-not-exist'],
      ['POST', '/v1/push/send'],
    ]) {
      const res = await httpRequest(relay.httpBaseUrl, pathname, { method });
      expect(res.status).toBe(404);
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });
});

describe('native yuri-relay Layer 1 WebSocket parity contract', () => {
  it('rejects bad paths, duplicate/unknown query keys, and prototype-property roles with 1008', async () => {
    const relay = await startNativeRelay();
    const host = createIdentity();

    expect(await ws.openExpectClose(`${relay.wsUrl.replace('/ws', '/bad')}?v=1&role=client&serverId=${host.serverId}`)).toBe(1008);
    expect(await ws.openExpectClose(`${relay.wsUrl}?v=1&v=1&role=client&serverId=${host.serverId}`)).toBe(1008);
    expect(await ws.openExpectClose(`${relay.wsUrl}?v=1&role=client&serverId=${host.serverId}&extra=1`)).toBe(1008);
    expect(await ws.openExpectClose(`${relay.wsUrl}?v=2&role=client&serverId=${host.serverId}`)).toBe(1008);
    expect(await ws.openExpectClose(`${relay.wsUrl}?v=1&role=client&serverId=not-32-bytes`)).toBe(1008);

    for (const role of ['constructor', '__proto__', 'toString']) {
      expect(await ws.openExpectClose(buildWsRoute(relay.wsUrl, { v: '1', role, serverId: host.serverId }))).toBe(1008);
    }
  });

  it('verifies Node P-256 signatures, rejects replay/tampering/stale timestamps with 4010, and keeps active control intact', async () => {
    const relay = await startNativeRelay();
    const host = createIdentity();

    const { socket: control, sync, route: signedControlRoute } = await connectControl(relay, host);
    expect(sync).toEqual({ type: 'sync', connectionIds: [] });

    // Replay of identical signed URL
    expect(await ws.openExpectClose(signedControlRoute)).toBe(4010);

    // Tampered role signature (signed for host-data instead of host-control)
    const wrongRoleRoute = buildWsRoute(relay.wsUrl, host.params('host-control', undefined, { signRole: 'host-data' }));
    expect(await ws.openExpectClose(wrongRoleRoute)).toBe(4010);

    // Forged random 64-byte signature
    const forgedSig = crypto.randomBytes(64).toString('base64url');
    const forgedRoute = buildWsRoute(relay.wsUrl, host.params('host-control', undefined, { sig: forgedSig }));
    expect(await ws.openExpectClose(forgedRoute)).toBe(4010);

    // Stale (expired) timestamp and far-future timestamp
    const staleRoute = buildWsRoute(relay.wsUrl, host.params('host-control', undefined, { ts: Date.now() - 120_000 }));
    expect(await ws.openExpectClose(staleRoute)).toBe(4010);

    const futureRoute = buildWsRoute(relay.wsUrl, host.params('host-control', undefined, { ts: Date.now() + 120_000 }));
    expect(await ws.openExpectClose(futureRoute)).toBe(4010);

    // Active control must remain open and functional
    expect(control.readyState).toBe(WebSocket.OPEN);
    const { client, data } = await connectPair(relay, host, control);
    client.send('still-alive');
    expect((await ws.nextMessage(data))[0].toString('utf8')).toBe('still-alive');
  });

  it('preserves pre-attach text/binary frame order, full 128KiB bidirectional frames, duplicate host-data 4002, unknown host 4008, and oversize disconnect', async () => {
    const relay = await startNativeRelay();
    const host = createIdentity();

    // Unknown host
    expect(await ws.openExpectClose(buildWsRoute(relay.wsUrl, host.params('client')))).toBe(4008);

    const { socket: control } = await connectControl(relay, host);
    const client = await ws.open(buildWsRoute(relay.wsUrl, host.params('client')));
    const connected = await ws.nextJson(control);
    expect(connected.type).toBe('connected');
    const { connectionId } = connected;

    // Pre-attach mixed UTF-8 text and binary frames
    client.send('中文消息');
    client.send(Buffer.from([0x00, 0x01, 0xfe, 0xff]));
    client.send('third-frame');

    const data = await ws.open(buildWsRoute(relay.wsUrl, host.params('host-data', connectionId)));
    const received = [
      await ws.nextMessage(data),
      await ws.nextMessage(data),
      await ws.nextMessage(data),
    ];
    expect(received.map(([buf, isBinary]) => [buf.toString('hex'), isBinary])).toEqual([
      [Buffer.from('中文消息', 'utf8').toString('hex'), false],
      ['0001feff', true],
      [Buffer.from('third-frame', 'utf8').toString('hex'), false],
    ]);

    // Full 128KiB frames in both directions
    const downPayload = crypto.randomBytes(128 * 1024);
    data.send(downPayload);
    const [downBuf, downBinary] = await ws.nextMessage(client);
    expect(downBinary).toBe(true);
    expect(downBuf.equals(downPayload)).toBe(true);

    const upPayload = crypto.randomBytes(128 * 1024);
    client.send(upPayload);
    const [upBuf, upBinary] = await ws.nextMessage(data);
    expect(upBinary).toBe(true);
    expect(upBuf.equals(upPayload)).toBe(true);

    // Duplicate host-data for already attached connectionId -> 4002
    expect(await ws.openExpectClose(buildWsRoute(relay.wsUrl, host.params('host-data', connectionId)))).toBe(4002);

    // Unknown connectionId -> 4002
    const unknownConnId = crypto.randomBytes(16).toString('base64url');
    expect(await ws.openExpectClose(buildWsRoute(relay.wsUrl, host.params('host-data', unknownConnId)))).toBe(4002);

    // Oversize frame (> 128KiB) closes both ends and notifies control
    client.send(Buffer.alloc(128 * 1024 + 1, 0x42));
    const clientClose = await ws.waitClose(client);
    expect([1009, 4029]).toContain(clientClose);
    await ws.waitClose(data);
    const disconnected = await ws.nextJson(control);
    expect(disconnected).toEqual({ type: 'disconnected', connectionId });
  });

  it('preserves data tunnels during control grace, syncs connectionIds on recovery, and closes clients with 1012 on grace expiry', async () => {
    const relay = await startNativeRelay({
      env: { YURI_RELAY_SERVER_GRACE_MS: '120' },
    });
    const host = createIdentity();

    const { socket: firstControl } = await connectControl(relay, host);
    const { client, data, connectionId } = await connectPair(relay, host, firstControl);

    // Disconnect control to enter grace
    firstControl.close();
    await ws.waitClose(firstControl);

    // Data tunnel keeps working during grace
    data.send('during-grace-to-client');
    expect((await ws.nextMessage(client))[0].toString('utf8')).toBe('during-grace-to-client');
    client.send('during-grace-to-host');
    expect((await ws.nextMessage(data))[0].toString('utf8')).toBe('during-grace-to-host');

    // Reconnect within grace -> sync carries existing connectionId
    const { socket: recoveredControl, sync } = await connectControl(relay, host);
    expect(sync).toEqual({ type: 'sync', connectionIds: [connectionId] });

    // Disconnect again and let grace expire -> client closes with 1012
    recoveredControl.close();
    await ws.waitClose(recoveredControl);

    expect(await ws.waitClose(client, 3_000)).toBe(1012);
    await ws.waitClose(data, 3_000);
  });

  it('closes replaced control and its clients with 4001 and sends empty sync to replacement control', async () => {
    const relay = await startNativeRelay();
    const host = createIdentity();

    const { socket: firstControl } = await connectControl(relay, host);
    const { client, data } = await connectPair(relay, host, firstControl);

    const { socket: replacement, sync } = await connectControl(relay, host);
    expect(sync).toEqual({ type: 'sync', connectionIds: [] });
    expect(await ws.waitClose(firstControl)).toBe(4001);
    expect(await ws.waitClose(client)).toBe(4001);
    await ws.waitClose(data);
    expect(replacement.readyState).toBe(WebSocket.OPEN);
  });

  it('enforces pendingMs timeout (4029) and notifies control disconnected', async () => {
    const relay = await startNativeRelay({
      env: { YURI_RELAY_SERVER_PENDING_MS: '80' },
    });
    const host = createIdentity();
    const { socket: control } = await connectControl(relay, host);

    const client = await ws.open(buildWsRoute(relay.wsUrl, host.params('client')));
    const connected = await ws.nextJson(control);
    expect(connected.type).toBe('connected');

    expect(await ws.waitClose(client, 3_000)).toBe(4029);
    const disconnected = await ws.nextJson(control);
    expect(disconnected).toEqual({ type: 'disconnected', connectionId: connected.connectionId });
  });

  it('enforces maxClientsPerHost, maxClientsPerIp, maxConnections, maxHosts, and host-control admission rate limits (4029)', async () => {
    // 1) maxClientsPerHost = 1
    {
      const relay = await startNativeRelay({
        env: { YURI_RELAY_SERVER_MAX_CLIENTS_PER_HOST: '1' },
      });
      const host = createIdentity();
      const { socket: control } = await connectControl(relay, host);
      await connectPair(relay, host, control);
      expect(await ws.openExpectClose(buildWsRoute(relay.wsUrl, host.params('client')))).toBe(4029);
      await relay.stop();
    }

    // 2) maxClientsPerIp = 1 across two distinct hosts
    {
      const relay = await startNativeRelay({
        env: { YURI_RELAY_SERVER_MAX_CLIENTS_PER_IP: '1' },
      });
      const hostA = createIdentity();
      const hostB = createIdentity();
      const { socket: controlA } = await connectControl(relay, hostA);
      await connectControl(relay, hostB);
      await connectPair(relay, hostA, controlA);
      expect(await ws.openExpectClose(buildWsRoute(relay.wsUrl, hostB.params('client')))).toBe(4029);
      await relay.stop();
    }

    // 3) maxConnections = 1 (with dependent caps <= maxConnections)
    {
      const relay = await startNativeRelay({
        env: {
          YURI_RELAY_SERVER_MAX_CONNECTIONS: '1',
          YURI_RELAY_SERVER_MAX_CLIENTS_PER_HOST: '1',
          YURI_RELAY_SERVER_MAX_PENDING_CLIENTS: '1',
        },
      });
      const hostA = createIdentity();
      const hostB = createIdentity();
      const { socket: controlA } = await connectControl(relay, hostA);
      await connectControl(relay, hostB);
      await connectPair(relay, hostA, controlA);
      expect(await ws.openExpectClose(buildWsRoute(relay.wsUrl, hostB.params('client')))).toBe(4029);
      await relay.stop();
    }

    // 4) maxHosts = 1
    {
      const relay = await startNativeRelay({
        env: { YURI_RELAY_SERVER_MAX_HOSTS: '1' },
      });
      const hostA = createIdentity();
      const hostB = createIdentity();
      await connectControl(relay, hostA);
      expect(await ws.openExpectClose(buildWsRoute(relay.wsUrl, hostB.params('host-control')))).toBe(4029);
      await relay.stop();
    }

    // 5) host-control admission rate limit -> 4029 without replacing active control
    {
      const relay = await startNativeRelay({
        env: { YURI_RELAY_SERVER_MAX_HOST_CONTROL_ADMISSIONS_PER_SERVER: '2' },
      });
      const host = createIdentity();
      const { socket: control } = await connectControl(relay, host);
      // 2nd admission attempt consumes remaining quota (forged sig -> 4010)
      const forged = buildWsRoute(relay.wsUrl, host.params('host-control', undefined, {
        sig: crypto.randomBytes(64).toString('base64url'),
      }));
      expect(await ws.openExpectClose(forged)).toBe(4010);
      // 3rd admission attempt must hit rate limit 4029
      expect(await ws.openExpectClose(buildWsRoute(relay.wsUrl, host.params('host-control')))).toBe(4029);
      // Original active control stays open
      expect(control.readyState).toBe(WebSocket.OPEN);
      await relay.stop();
    }
  });

  it('replies to native WebSocket ping with matching pong payload', async () => {
    const relay = await startNativeRelay();
    const host = createIdentity();
    const { socket: control } = await connectControl(relay, host);

    control.ping('keepalive-ping');
    const pong = await ws.waitPong(control);
    expect(pong.toString('utf8')).toBe('keepalive-ping');
    expect(control.readyState).toBe(WebSocket.OPEN);
  });

  it('forwards 100 frames on tunnel 1 in strict order while tunnel 2 progresses independently', async () => {
    const relay = await startNativeRelay();
    const host = createIdentity();
    const { socket: control } = await connectControl(relay, host);

    const first = await connectPair(relay, host, control);
    const second = await connectPair(relay, host, control);

    for (let i = 0; i < 100; i += 1) {
      first.client.send(`frame:${i}`);
    }
    second.client.send('independent-tunnel');

    const [secondMsg] = await ws.nextMessage(second.data);
    expect(secondMsg.toString('utf8')).toBe('independent-tunnel');

    await eventually(() => first.data.messages.length === 100, {
      timeoutMs: 5_000,
      intervalMs: 5,
      message: `Expected 100 frames on first tunnel, got ${first.data.messages.length}`,
    });
    expect(first.data.messages.map(([buf]) => buf.toString('utf8'))).toEqual(
      Array.from({ length: 100 }, (_, i) => `frame:${i}`),
    );
  });
});
