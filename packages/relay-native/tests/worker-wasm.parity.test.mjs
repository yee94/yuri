import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';

import {
  createIdentity,
  eventually,
  requireWasmPath,
  wait,
} from './helpers.mjs';

const toArrayBuffer = (value) => {
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }
  return Buffer.from(String(value), 'utf8').buffer;
};

const toBuffer = (value) => {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return Buffer.from(String(value), 'utf8');
};

class MockCloudflareWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = 1;
  binaryType = 'arraybuffer';
  messages = [];
  closeEvent = null;
  _peer = null;
  _accepted = false;
  _hibernatedState = null;
  _attachment = null;
  _pendingIncoming = [];

  accept() {
    this._accepted = true;
    const queued = this._pendingIncoming.splice(0);
    for (const item of queued) {
      if (item.kind === 'message') {
        this._deliverLocally(item.data);
      } else if (item.kind === 'close') {
        this._deliverCloseLocally(item.code, item.reason);
      }
    }
  }

  serializeAttachment(value) {
    this._attachment = value === undefined ? null : structuredClone(value);
  }

  deserializeAttachment() {
    return this._attachment === null ? null : structuredClone(this._attachment);
  }

  send(data) {
    if (this.readyState !== 1) {
      throw new Error('Cannot send on a closed WebSocket');
    }
    const payload = typeof data === 'string' ? data : toArrayBuffer(data);
    const peer = this._peer;
    if (!peer || peer.readyState !== 1) return;
    queueMicrotask(() => {
      if (peer.readyState !== 1) return;
      peer._receiveFromPeer(payload);
    });
  }

  close(code = 1000, reason = '') {
    if (this.readyState === 3) return;
    this.readyState = 3;
    const normalizedReason = String(reason ?? '');
    this.closeEvent = { code, reason: normalizedReason };
    if (this._hibernatedState) {
      this._hibernatedState._removeWebSocket(this);
    }
    const peer = this._peer;
    if (peer && peer.readyState !== 3) {
      peer.readyState = 3;
      peer.closeEvent = { code, reason: normalizedReason };
      if (peer._hibernatedState) {
        peer._hibernatedState._removeWebSocket(peer);
      }
      queueMicrotask(() => {
        peer._receiveCloseFromPeer(code, normalizedReason);
      });
    }
  }

  _receiveFromPeer(payload) {
    if (this._hibernatedState) {
      this._hibernatedState._dispatchWebSocketMessage(this, payload);
      return;
    }
    if (!this._accepted && this._isServerEnd) {
      this._pendingIncoming.push({ kind: 'message', data: payload });
      return;
    }
    this._deliverLocally(payload);
  }

  _deliverLocally(payload) {
    const isBinary = typeof payload !== 'string';
    this.messages.push([toBuffer(payload), isBinary]);
    this.dispatchEvent(Object.assign(new Event('message'), { data: payload }));
  }

  _receiveCloseFromPeer(code, reason) {
    if (this._hibernatedState) {
      this._hibernatedState._dispatchWebSocketClose(this, code, reason, true);
      return;
    }
    if (!this._accepted && this._isServerEnd) {
      this._pendingIncoming.push({ kind: 'close', code, reason });
      return;
    }
    this._deliverCloseLocally(code, reason);
  }

  _deliverCloseLocally(code, reason) {
    this.dispatchEvent(Object.assign(new Event('close'), { code, reason, wasClean: true }));
  }
}

class MockWebSocketPair {
  constructor() {
    const client = new MockCloudflareWebSocket();
    const server = new MockCloudflareWebSocket();
    client._peer = server;
    server._peer = client;
    client._isServerEnd = false;
    server._isServerEnd = true;
    this[0] = client;
    this[1] = server;
  }
}

class MockDurableObjectStorage {
  constructor() {
    this._data = new Map();
    this._alarm = null;
  }

  async get(keyOrKeys) {
    if (Array.isArray(keyOrKeys)) {
      const result = new Map();
      for (const key of keyOrKeys) {
        if (this._data.has(key)) result.set(key, structuredClone(this._data.get(key)));
      }
      return result;
    }
    return this._data.has(keyOrKeys) ? structuredClone(this._data.get(keyOrKeys)) : undefined;
  }

  async put(keyOrEntries, value) {
    if (typeof keyOrEntries === 'string') {
      this._data.set(keyOrEntries, structuredClone(value));
      return;
    }
    for (const [key, entry] of Object.entries(keyOrEntries)) {
      this._data.set(key, structuredClone(entry));
    }
  }

  async delete(keyOrKeys) {
    if (Array.isArray(keyOrKeys)) {
      let deleted = 0;
      for (const key of keyOrKeys) {
        if (this._data.delete(key)) deleted += 1;
      }
      return deleted;
    }
    return this._data.delete(keyOrKeys);
  }

  async deleteAll() {
    this._data.clear();
    this._alarm = null;
  }

  async list({ prefix = '', limit } = {}) {
    const result = new Map();
    const keys = [...this._data.keys()].sort();
    for (const key of keys) {
      if (prefix && !key.startsWith(prefix)) continue;
      result.set(key, structuredClone(this._data.get(key)));
      if (limit !== undefined && result.size >= limit) break;
    }
    return result;
  }

  async setAlarm(scheduledTime) {
    this._alarm = scheduledTime instanceof Date ? scheduledTime.getTime() : Number(scheduledTime);
  }

  async getAlarm() {
    return this._alarm;
  }

  async deleteAlarm() {
    this._alarm = null;
  }
}

class MockDurableObjectState {
  constructor(name = 'relay-v1') {
    this.id = {
      name,
      toString: () => name,
      equals: (other) => other?.toString?.() === name,
    };
    this.storage = new MockDurableObjectStorage();
    this._sockets = new Set();
    this._tags = new Map();
    this._autoResponse = null;
    this._instance = null;
    this._waitPromises = [];
    this._concurrencyChain = Promise.resolve();
  }

  attachInstance(instance) {
    this._instance = instance;
  }

  acceptWebSocket(ws, tags = []) {
    ws._hibernatedState = this;
    ws._accepted = true;
    this._sockets.add(ws);
    this._tags.set(ws, [...tags]);
  }

  getWebSockets(tag) {
    const active = [...this._sockets].filter((ws) => ws.readyState === 1);
    if (tag === undefined) return active;
    return active.filter((ws) => (this._tags.get(ws) ?? []).includes(tag));
  }

  getTags(ws) {
    return [...(this._tags.get(ws) ?? [])];
  }

  setWebSocketAutoResponse(pair) {
    this._autoResponse = pair;
  }

  getWebSocketAutoResponse() {
    return this._autoResponse;
  }

  waitUntil(promise) {
    this._waitPromises.push(Promise.resolve(promise).catch(() => {}));
  }

  blockConcurrencyWhile(fn) {
    const run = this._concurrencyChain.then(() => fn());
    this._concurrencyChain = run.catch(() => {});
    return run;
  }

  _removeWebSocket(ws) {
    this._sockets.delete(ws);
  }

  _dispatchWebSocketMessage(ws, data) {
    const instance = this._instance;
    if (!instance || typeof instance.webSocketMessage !== 'function') return;
    Promise.resolve(instance.webSocketMessage(ws, data)).catch((error) => {
      if (typeof instance.webSocketError === 'function') {
        Promise.resolve(instance.webSocketError(ws, error)).catch(() => {});
      }
    });
  }

  _dispatchWebSocketClose(ws, code, reason, wasClean) {
    const instance = this._instance;
    if (!instance || typeof instance.webSocketClose !== 'function') return;
    Promise.resolve(instance.webSocketClose(ws, code, reason, wasClean)).catch(() => {});
  }

  async fireAlarm() {
    const scheduled = await this.storage.getAlarm();
    if (scheduled === null) return false;
    await this.storage.deleteAlarm();
    if (this._instance && typeof this._instance.alarm === 'function') {
      await this._instance.alarm();
      return true;
    }
    return false;
  }

  async drainWaitUntil() {
    await Promise.all(this._waitPromises.splice(0));
  }
}

const OriginalResponse = globalThis.Response;
const OriginalWebSocketPair = globalThis.WebSocketPair;

class UpgradeAwareResponse {
  constructor(body = null, init = {}) {
    if (init && (init.status === 101 || init.webSocket)) {
      this.status = init.status ?? 101;
      this.statusText = init.statusText ?? 'Switching Protocols';
      this.ok = false;
      this.headers = new Headers(init.headers ?? {});
      this.webSocket = init.webSocket ?? null;
      this.body = null;
      return;
    }
    return new OriginalResponse(body, init);
  }

  async text() {
    return '';
  }

  async json() {
    return null;
  }
}

let workerMod;
let compiledWasmModule;

const instantiateRelay = (state, env = {}) => {
  if (typeof workerMod.setWasmModule === 'function') {
    workerMod.setWasmModule(compiledWasmModule);
  }
  const enrichedEnv = {
    ...env,
    __WASM_MODULE: compiledWasmModule,
  };
  const instance = new workerMod.YuriRelay(state, enrichedEnv, compiledWasmModule);
  state.attachInstance(instance);
  return instance;
};

const wsUpgrade = async (relay, pathWithQuery, headers = {}) => {
  const reqHeaders = new Headers({
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'CF-Connecting-IP': '198.51.100.10',
    ...headers,
  });
  const res = await relay.fetch(new Request(`https://relay.example.com${pathWithQuery}`, {
    method: 'GET',
    headers: reqHeaders,
  }));
  expect(res.status).toBe(101);
  expect(res.webSocket).toBeTruthy();
  res.webSocket.accept();
  return res.webSocket;
};

const routeQuery = (params, basePath = '/ws') => `${basePath}?${new URLSearchParams(params).toString()}`;

const nextMessage = async (socket, timeoutMs = 3_000) => {
  if (socket.messages.length > 0) return socket.messages.shift();
  await eventually(
    () => socket.messages.length > 0 || socket.closeEvent !== null,
    { timeoutMs, intervalMs: 5, message: 'Timed out waiting for mock Worker WebSocket message' },
  );
  if (socket.messages.length > 0) return socket.messages.shift();
  throw new Error(`Socket closed (code=${socket.closeEvent?.code}) before message arrived`);
};

const nextJson = async (socket, timeoutMs = 3_000) => {
  const [buf] = await nextMessage(socket, timeoutMs);
  return JSON.parse(buf.toString('utf8'));
};

const waitClose = async (socket, { state, timeoutMs = 3_000 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (socket.closeEvent !== null) return socket.closeEvent.code;
    if (state) {
      const alarmAt = await state.storage.getAlarm();
      if (alarmAt !== null && Date.now() >= alarmAt) {
        await state.fireAlarm();
        if (socket.closeEvent !== null) return socket.closeEvent.code;
      }
    }
    await wait(5);
  }
  if (socket.closeEvent !== null) return socket.closeEvent.code;
  throw new Error('Timed out waiting for mock Worker WebSocket close');
};

const activeRelays = [];

beforeAll(async () => {
  globalThis.WebSocketPair = MockWebSocketPair;
  globalThis.Response = UpgradeAwareResponse;

  const wasmPath = requireWasmPath();
  const wasmBytes = fs.readFileSync(wasmPath);
  compiledWasmModule = new WebAssembly.Module(wasmBytes);
  workerMod = await import('../worker/src/index.ts');
  expect(workerMod.YuriRelay).toBeTypeOf('function');
  expect(workerMod.default?.fetch).toBeTypeOf('function');
});

afterEach(() => {
  for (const relay of activeRelays.splice(0)) {
    try {
      relay.dispose?.();
    } catch {
      // ignore
    }
  }
});

afterAll(() => {
  globalThis.WebSocketPair = OriginalWebSocketPair;
  globalThis.Response = OriginalResponse;
});

describe('Cloudflare Workers WASM entrypoint & configuration invariants', () => {
  it('routes all requests to single authoritative Durable Object "relay-v1"', async () => {
    const fetchSpy = vi.fn(async () => new Response('ok'));
    const getSpy = vi.fn(() => ({ fetch: fetchSpy }));
    const idFromNameSpy = vi.fn(() => 'do-id');
    const request = new Request('https://relay.example.com/healthz');
    const result = await workerMod.default.fetch(request, {
      YURI_RELAY: { idFromName: idFromNameSpy, get: getSpy },
    });
    expect(await result.text()).toBe('ok');
    expect(idFromNameSpy).toHaveBeenCalledWith('relay-v1');
    expect(getSpy).toHaveBeenCalledWith('do-id');
    expect(fetchSpy).toHaveBeenCalledWith(request);
  });

  it('serves /healthz and /readyz, returns 426 on non-upgrade /ws, 404 on /v1/push/*, and fails closed on bad config', async () => {
    for (const badEnv of [
      { YURI_RELAY_PATH: 'ws' },
      { YURI_RELAY_PATH: '/ws?x=1' },
      { YURI_RELAY_LIMITS_JSON: '[]' },
      { YURI_RELAY_LIMITS_JSON: '{"maxHosts":0}' },
      { YURI_RELAY_LIMITS_JSON: '{"unknownKey":1}' },
    ]) {
      const state = new MockDurableObjectState();
      expect(() => instantiateRelay(state, badEnv)).toThrow();
    }

    const state = new MockDurableObjectState();
    const relay = instantiateRelay(state, { YURI_RELAY_HIBERNATION: 'false' });
    activeRelays.push(relay);

    for (const pathname of ['/healthz', '/readyz']) {
      const getRes = await relay.fetch(new Request(`https://relay.example.com${pathname}`));
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get('cache-control')).toBe('no-store');
      expect(await getRes.json()).toEqual({ status: 'ok' });

      const headRes = await relay.fetch(new Request(`https://relay.example.com${pathname}`, { method: 'HEAD' }));
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('cache-control')).toBe('no-store');
      expect(await headRes.text()).toBe('');
    }

    expect((await relay.fetch(new Request('https://relay.example.com/ws'))).status).toBe(426);
    expect((await relay.fetch(new Request('https://relay.example.com/v1/push/send', { method: 'POST' }))).status).toBe(404);
    expect((await relay.fetch(new Request('https://relay.example.com/healthz', { method: 'POST' }))).status).toBe(404);
  });

  it('exposes createWasmEngine for direct control-plane unit & benchmark invocation', async () => {
    expect(workerMod.createWasmEngine).toBeTypeOf('function');
    const engine = workerMod.createWasmEngine(compiledWasmModule, { path: '/ws', limits: {} });
    expect(engine).toBeTruthy();
    engine.destroy?.();
  });
});

for (const hibernation of [false, true]) {
  const modeLabel = hibernation ? 'Hibernation (YURI_RELAY_HIBERNATION=true)' : 'Standard (YURI_RELAY_HIBERNATION=false)';

  describe(`Workers WASM Relay parity — ${modeLabel}`, () => {
    const createTestRelay = (limits = {}) => {
      const state = new MockDurableObjectState();
      const env = {
        YURI_RELAY_HIBERNATION: hibernation ? 'true' : 'false',
        ...(Object.keys(limits).length > 0 ? { YURI_RELAY_LIMITS_JSON: JSON.stringify(limits) } : {}),
      };
      const relay = instantiateRelay(state, env);
      activeRelays.push(relay);
      return { state, env, relay };
    };

    it('accepts Node P-256 signatures, rejects replay/forgery/stale timestamps (4010), and keeps active control', async () => {
      const { relay, state } = createTestRelay();
      const host = createIdentity();
      const signedParams = host.params('host-control');

      const control = await wsUpgrade(relay, routeQuery(signedParams));
      expect(await nextJson(control)).toEqual({ type: 'sync', connectionIds: [] });

      // Replay
      expect(await waitClose(await wsUpgrade(relay, routeQuery(signedParams)), { state })).toBe(4010);

      // Forged signature
      const forged = host.params('host-control', undefined, {
        sig: crypto.randomBytes(64).toString('base64url'),
      });
      expect(await waitClose(await wsUpgrade(relay, routeQuery(forged)), { state })).toBe(4010);

      // Expired timestamp
      const stale = host.params('host-control', undefined, { ts: Date.now() - 120_000 });
      expect(await waitClose(await wsUpgrade(relay, routeQuery(stale)), { state })).toBe(4010);

      expect(control.readyState).toBe(1);
    });

    it('preserves pre-attach text/binary order, full 128KiB frames, duplicate host-data 4002, unknown host 4008, and oversize disconnect', async () => {
      const { relay, state } = createTestRelay();
      const host = createIdentity();

      // Unknown host -> 4008
      expect(await waitClose(await wsUpgrade(relay, routeQuery(host.params('client'))), { state })).toBe(4008);

      const control = await wsUpgrade(relay, routeQuery(host.params('host-control')));
      await nextJson(control);

      const client = await wsUpgrade(relay, routeQuery(host.params('client')));
      const { connectionId } = await nextJson(control);

      client.send('中文');
      client.send(new Uint8Array([0x00, 0xff]));
      client.send('third');

      const data = await wsUpgrade(relay, routeQuery(host.params('host-data', connectionId)));
      const frames = [await nextMessage(data), await nextMessage(data), await nextMessage(data)];
      expect(frames.map(([buf, binary]) => [buf.toString('hex'), binary])).toEqual([
        [Buffer.from('中文', 'utf8').toString('hex'), false],
        ['00ff', true],
        [Buffer.from('third', 'utf8').toString('hex'), false],
      ]);

      // Exact 128KiB payload both directions
      const fullDown = crypto.randomBytes(128 * 1024);
      data.send(fullDown);
      const [downBuf, downBin] = await nextMessage(client);
      expect(downBin).toBe(true);
      expect(downBuf.equals(fullDown)).toBe(true);

      const fullUp = crypto.randomBytes(128 * 1024);
      client.send(fullUp);
      const [upBuf, upBin] = await nextMessage(data);
      expect(upBin).toBe(true);
      expect(upBuf.equals(fullUp)).toBe(true);

      // Duplicate host-data -> 4002
      expect(await waitClose(await wsUpgrade(relay, routeQuery(host.params('host-data', connectionId))), { state })).toBe(4002);

      // Oversize frame closes both paired sockets and notifies control
      client.send(new Uint8Array(128 * 1024 + 1));
      expect([1009, 4029]).toContain(await waitClose(client, { state }));
      await waitClose(data, { state });
      expect(await nextJson(control)).toEqual({ type: 'disconnected', connectionId });
    });

    it('rejects duplicate query keys and prototype-property roles with 1008', async () => {
      const { relay, state } = createTestRelay();
      const host = createIdentity();

      expect(await waitClose(await wsUpgrade(relay, `${routeQuery(host.params('client'))}&v=1`), { state })).toBe(1008);
      for (const role of ['constructor', '__proto__', 'toString']) {
        expect(await waitClose(await wsUpgrade(relay, routeQuery({ v: '1', role, serverId: host.serverId })), { state })).toBe(1008);
      }
    });

    it('preserves pairs across control grace, syncs on recovery, expires with 1012, and closes with 4001 on active replacement', async () => {
      const { relay, state } = createTestRelay({ graceMs: 80 });
      const host = createIdentity();

      const control = await wsUpgrade(relay, routeQuery(host.params('host-control')));
      await nextJson(control);
      const client = await wsUpgrade(relay, routeQuery(host.params('client')));
      const { connectionId } = await nextJson(control);
      const data = await wsUpgrade(relay, routeQuery(host.params('host-data', connectionId)));

      // Enter grace
      control.close(1000, '');
      await wait(15);
      data.send('during-grace');
      expect((await nextMessage(client))[0].toString('utf8')).toBe('during-grace');

      // Recover during grace
      const recovered = await wsUpgrade(relay, routeQuery(host.params('host-control')));
      expect(await nextJson(recovered)).toEqual({ type: 'sync', connectionIds: [connectionId] });

      // Active replacement -> 4001 for old control & old client, empty sync for replacement
      const replacement = await wsUpgrade(relay, routeQuery(host.params('host-control')));
      expect(await nextJson(replacement)).toEqual({ type: 'sync', connectionIds: [] });
      expect(await waitClose(recovered, { state })).toBe(4001);
      expect(await waitClose(client, { state })).toBe(4001);

      // Pair under replacement, then let grace expire -> 1012
      const client2 = await wsUpgrade(relay, routeQuery(host.params('client')));
      const { connectionId: conn2 } = await nextJson(replacement);
      const data2 = await wsUpgrade(relay, routeQuery(host.params('host-data', conn2)));
      replacement.close(1000, '');

      expect(await waitClose(client2, { state, timeoutMs: 2_000 })).toBe(1012);
      await waitClose(data2, { state, timeoutMs: 2_000 });
    });

    it('enforces CF-Connecting-IP rate limits (4029) and ignores spoofed X-Forwarded-For', async () => {
      const { relay, state } = createTestRelay({ maxClientsPerIp: 1 });
      const host = createIdentity();

      const control = await wsUpgrade(relay, routeQuery(host.params('host-control')), {
        'CF-Connecting-IP': '203.0.113.1',
      });
      await nextJson(control);

      // First client from IP A succeeds
      const client1 = await wsUpgrade(relay, routeQuery(host.params('client')), {
        'CF-Connecting-IP': '203.0.113.2',
        'X-Forwarded-For': '10.0.0.1',
      });
      const { connectionId } = await nextJson(control);
      await wsUpgrade(relay, routeQuery(host.params('host-data', connectionId)), {
        'CF-Connecting-IP': '203.0.113.1',
      });
      expect(client1.readyState).toBe(1);

      // Second client from same CF-Connecting-IP with different spoofed X-Forwarded-For is rejected (4029)
      const client2 = await wsUpgrade(relay, routeQuery(host.params('client')), {
        'CF-Connecting-IP': '203.0.113.2',
        'X-Forwarded-For': '10.0.0.99',
      });
      expect(await waitClose(client2, { state })).toBe(4029);

      // Client from distinct CF-Connecting-IP succeeds
      const client3 = await wsUpgrade(relay, routeQuery(host.params('client')), {
        'CF-Connecting-IP': '203.0.113.3',
      });
      const msg3 = await nextJson(control);
      expect(msg3.type).toBe('connected');
      expect(client3.readyState).toBe(1);
    });

    it('forwards 100 frames without reordering while letting a second pair progress independently', async () => {
      const { relay } = createTestRelay();
      const host = createIdentity();

      const control = await wsUpgrade(relay, routeQuery(host.params('host-control')));
      await nextJson(control);

      const first = await wsUpgrade(relay, routeQuery(host.params('client')));
      const { connectionId: firstId } = await nextJson(control);
      const firstData = await wsUpgrade(relay, routeQuery(host.params('host-data', firstId)));

      const second = await wsUpgrade(relay, routeQuery(host.params('client')));
      const { connectionId: secondId } = await nextJson(control);
      const secondData = await wsUpgrade(relay, routeQuery(host.params('host-data', secondId)));

      for (let i = 0; i < 100; i += 1) first.send(`frame:${i}`);
      second.send('independent');

      expect((await nextMessage(secondData))[0].toString('utf8')).toBe('independent');
      await eventually(() => firstData.messages.length === 100, {
        timeoutMs: 3_000,
        intervalMs: 5,
      });
      expect(firstData.messages.map(([buf]) => buf.toString('utf8'))).toEqual(
        Array.from({ length: 100 }, (_, i) => `frame:${i}`),
      );
    });

    if (hibernation) {
      it('recovers active paired tunnels via deserializeAttachment after Durable Object hibernation eviction and rebuild', async () => {
        const { state, env, relay: beforeEviction } = createTestRelay({ graceMs: 80 });
        const host = createIdentity();

        const controlParams = host.params('host-control');
        const control = await wsUpgrade(beforeEviction, routeQuery(controlParams));
        expect(await nextJson(control)).toEqual({ type: 'sync', connectionIds: [] });

        const client = await wsUpgrade(beforeEviction, routeQuery(host.params('client')));
        const { connectionId } = await nextJson(control);
        const data = await wsUpgrade(beforeEviction, routeQuery(host.params('host-data', connectionId)));

        // Verify pre-hibernation forwarding
        client.send('before-hibernation');
        expect((await nextMessage(data))[0].toString('utf8')).toBe('before-hibernation');

        // Confirm attachments were serialized on hibernated server-side WebSockets
        const acceptedSockets = state.getWebSockets();
        expect(acceptedSockets.length).toBeGreaterThanOrEqual(3);
        expect(acceptedSockets.every((ws) => ws.deserializeAttachment() !== null)).toBe(true);

        // Simulate Durable Object hibernation eviction: construct a brand-new YuriRelay over the SAME state
        const afterWakeup = instantiateRelay(state, env);
        activeRelays.push(afterWakeup);
        expect(afterWakeup).not.toBe(beforeEviction);

        // Replaying the pre-hibernation signed host-control URL must still be rejected with 4010
        const replayedControl = await wsUpgrade(afterWakeup, routeQuery(controlParams));
        expect(await waitClose(replayedControl, { state })).toBe(4010);

        // Continue forwarding text + binary frames in both directions through the rebuilt DO instance
        client.send('after-hibernation-text');
        const binPayload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
        client.send(binPayload);

        const [afterText, afterTextBinary] = await nextMessage(data);
        expect(afterTextBinary).toBe(false);
        expect(afterText.toString('utf8')).toBe('after-hibernation-text');

        const [afterBin, afterBinBinary] = await nextMessage(data);
        expect(afterBinBinary).toBe(true);
        expect(afterBin.equals(Buffer.from(binPayload))).toBe(true);

        data.send('host-reply-after-wakeup');
        const [replyBuf, replyBin] = await nextMessage(client);
        expect(replyBin).toBe(false);
        expect(replyBuf.toString('utf8')).toBe('host-reply-after-wakeup');

        // Closing control after wakeup enters grace and alarm() expires client with 1012
        control.close(1000, '');
        expect(await waitClose(client, { state, timeoutMs: 2_000 })).toBe(1012);
        await waitClose(data, { state, timeoutMs: 2_000 });
      });
    }
  });
}
