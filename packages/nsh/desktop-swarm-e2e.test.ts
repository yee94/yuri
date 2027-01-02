import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import type { Context, Handler, Identity, Mutation, Network, Offer, Replica } from '../gateway/src/domains/swarm/contracts';
import { createCatalog } from '../gateway/src/domains/swarm/catalog/index';
import type { LocalSessionSource, SourceSessionEvent } from '../gateway/src/domains/swarm/catalog/types';
import { resolveNshBinSync } from './scripts/nsh-toolchain.mjs';
import { stageIsolatedNshRoot } from './tests/isolated-nsh-fixture.mjs';
import {
  createFetchBinaryPut,
  createSwarmSession,
  fetchSwarmCatalogSnapshot,
  openSwarmSessionPage,
  parseSwarmCatalogWatchFrame,
  parseSwarmSessionWatchFrame,
  projectSwarmCatalogForDesktop,
  readGatewaySwarmStatus,
  reconcileSwarmSessionReceipt,
  sendSwarmSessionCommand,
  uploadSwarmSessionAttachment,
} from './swarm-catalog-client';

const nshRoot = path.dirname(fileURLToPath(import.meta.url));
const cli = resolveNshBinSync();

function createInMemoryReplica(): Replica {
  const scopes = new Map<string, Map<string, readonly (string | null)[]>>();
  const vectors = new Map<string, Record<string, number>>();
  const listeners = new Set<(scope: string, keys: readonly string[]) => void>();
  return {
    get(scope, key) {
      return scopes.get(scope)?.get(key) ?? [];
    },
    *scan(scope, prefix) {
      const bucket = scopes.get(scope);
      if (!bucket) return;
      for (const [k, v] of bucket) {
        if (k.startsWith(prefix)) yield [k, v] as [string, readonly (string | null)[]];
      }
    },
    async write(scope, changes: readonly Mutation[]) {
      let bucket = scopes.get(scope);
      if (!bucket) {
        bucket = new Map();
        scopes.set(scope, bucket);
      }
      const vec = vectors.get(scope) ?? {};
      vec.shared = (vec.shared ?? 0) + 1;
      vectors.set(scope, vec);
      const changedKeys: string[] = [];
      for (const ch of changes) {
        bucket.set(ch.key, [ch.value]);
        changedKeys.push(ch.key);
      }
      for (const fn of listeners) fn(scope, changedKeys);
    },
    vector(scope) {
      return { ...(vectors.get(scope) ?? {}) };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function createSharedNetworkHub() {
  const published = new Map<string, { offer: Offer; handler: Handler }>();
  let offerSeq = 0;

  function forNode(self: Identity): Network {
    return {
      self,
      list(service) {
        const out: Offer[] = [];
        for (const entry of published.values()) {
          if (entry.offer.service === service) out.push(entry.offer);
        }
        return out;
      },
      publish(service, metadata, handler) {
        const id = `offer-${++offerSeq}`;
        const offer: Offer = {
          id,
          service,
          instanceId: self.instanceId,
          deviceId: self.deviceId,
          revision: String(offerSeq),
          expiresAt: Date.now() + 3_600_000,
          metadata,
        };
        published.set(id, { offer, handler });
        return () => {
          published.delete(id);
        };
      },
      async request(eligible, request) {
        for (const offer of eligible) {
          const target = published.get(offer.id);
          if (!target) continue;
          return target.handler(request, { principal: self, signal: request.signal });
        }
        throw new Error('no_eligible_offer');
      },
    };
  }

  return { forNode };
}

async function readFirstSseEvents(
  url: string,
  count: number,
  afterReady?: () => Promise<void>,
): Promise<Array<{ event?: string; data: string }>> {
  const ctrl = new AbortController();
  const res = await fetch(url, { signal: ctrl.signal });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const frames: Array<{ event?: string; data: string }> = [];
  let triggered = false;

  try {
    while (frames.length < count) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      while (buffer.includes('\n\n')) {
        const sep = buffer.indexOf('\n\n');
        const chunk = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let eventName: string | undefined;
        const dataLines: string[] = [];
        for (const line of chunk.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length > 0) {
          frames.push({ event: eventName, data: dataLines.join('\n') });
          if (!triggered && afterReady) {
            triggered = true;
            await afterReady();
          }
          if (frames.length >= count) break;
        }
      }
    }
  } finally {
    ctrl.abort();
    try {
      await reader.cancel();
    } catch {
      // already aborted
    }
  }
  return frames;
}

function runNshTestAsync(
  args: string[],
  input: string,
  timeoutMs = 60_000,
  cwd = nshRoot,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`nsh test timed out after ${timeoutMs}ms\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`));
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', status => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });

    child.stdin.write(input);
    child.stdin.end();
  });
}

async function startRealTwoNodeCatalogHttpServer(options: {
  initialSignedIn?: boolean;
  signInAfterStatusCalls?: number;
  renamePeerAfterPromptText?: string;
} = {}) {
  const dirA = mkdtempSync(path.join(tmpdir(), 'yuri-swarm-e2e-a-'));
  const dirB = mkdtempSync(path.join(tmpdir(), 'yuri-swarm-e2e-b-'));
  const replica = createInMemoryReplica();
  const hub = createSharedNetworkHub();

  const idLocal: Identity = {
    issuerId: 'iss-e2e',
    accountId: 'acc-e2e',
    networkId: 'net-e2e',
    appId: 'yuri',
    deviceId: 'dev-local',
    instanceId: 'gw-local',
  };
  const idPeer: Identity = {
    issuerId: 'iss-e2e',
    accountId: 'acc-e2e',
    networkId: 'net-e2e',
    appId: 'yuri',
    deviceId: 'dev-peer',
    instanceId: 'gw-peer',
  };

  let signedIn = options.initialSignedIn ?? true;
  let statusOverride: 'normal' | 'http_503' | 'directory_offline' | 'revoked' | 'unconfigured' = 'normal';
  let statusCallCount = 0;
  let legacyHostsCallCount = 0;
  let statusCountAtSignIn: number | null = null;
  let legacyHostsCountAtSignIn: number | null = null;
  const receivedPaths: string[] = [];
  let peerCreatedCount = 0;
  let peerEventSeq = 10;
  let peerRenamed = false;

  const peerMessagesByNativeId = new Map<string, Array<{ id: string; role: string; text: string }>>([
    [
      'native-peer-1',
      [
        { id: 'peer-m1', role: 'user', text: 'Run peer check' },
        { id: 'peer-m2', role: 'assistant', text: 'Peer Mac Studio transcript ready' },
      ],
    ],
  ]);
  const peerWatchListeners = new Map<string, Set<(ev: SourceSessionEvent) => void>>();
  const peerDispatched: Array<{ kind: string; nativeSessionId: string; commandId: string; body: Record<string, unknown> }> = [];

  const peerSource: LocalSessionSource = {
    async generate(nativeId, _runtime, prompt) {
      if (nativeId !== 'native-peer-1' || !prompt.includes('Side question')) throw new Error('wrong side conversation');
      return 'Side answer from writer';
    },
    async loadTranscriptPage({ nativeSessionId }) {
      const msgs = peerMessagesByNativeId.get(nativeSessionId) ?? [];
      return { messages: msgs, next: null, contentRevision: msgs.length, eventCut: peerEventSeq };
    },
    async getLiveState() {
      return { status: 'idle', updatedAt: Date.now() };
    },
    subscribeSessionEvents({ nativeSessionId, onEvent }) {
      let set = peerWatchListeners.get(nativeSessionId);
      if (!set) peerWatchListeners.set(nativeSessionId, (set = new Set()));
      set.add(onEvent);
      return {
        eventCut: peerEventSeq,
        earliestSeq: 0,
        unsubscribe: () => {
          set?.delete(onEvent);
        },
      };
    },
    async dispatchCommand(input) {
      peerDispatched.push({
        kind: input.kind,
        nativeSessionId: input.nativeSessionId,
        commandId: input.commandId,
        body: input.body,
      });
      if (input.kind === 'create') {
        peerCreatedCount += 1;
        const nativeId = `native-peer-created-${peerCreatedCount}`;
        peerMessagesByNativeId.set(nativeId, []);
        return {
          status: 'completed',
          nativeInputId: input.nativeInputId,
          result: {
            data: {
              id: nativeId,
              directory: input.localDirectory || 'ws://peer-swarm-repo',
              title: String(input.body.title ?? `Peer Created Chat ${peerCreatedCount}`),
              time: { created: Date.now(), updated: Date.now() },
            },
          },
        };
      }
      const msgs = peerMessagesByNativeId.get(input.nativeSessionId) ?? [];
      if (!peerMessagesByNativeId.has(input.nativeSessionId)) {
        peerMessagesByNativeId.set(input.nativeSessionId, msgs);
      }
      const promptText = String(input.body.text ?? '');
      msgs.push({ id: input.nativeInputId, role: 'user', text: promptText });
      const replyId = `peer-reply-${++peerEventSeq}`;
      const replyText = `Swarm peer live reply: ${promptText.trim()}`;
      msgs.push({ id: replyId, role: 'assistant', text: replyText });
      const listeners = peerWatchListeners.get(input.nativeSessionId);
      if (listeners && listeners.size > 0) {
        const seq = peerEventSeq;
        setTimeout(() => {
          for (const fn of listeners) {
            fn({
              seq,
              type: 'session.text.delta',
              timestamp: Date.now(),
              properties: {
                sessionID: input.nativeSessionId,
                assistantMessageID: replyId,
                delta: replyText,
              },
            });
          }
        }, 15);
      }
      return {
        status: 'accepted',
        nativeInputId: input.nativeInputId,
        contentRevision: msgs.length,
        result: { acceptedOn: 'dev-peer', inputId: input.nativeInputId },
      };
    },
    async renameSession() {
      return { ok: true };
    },
    async deleteSession() {
      return { ok: true };
    },
  };

  const localSource: LocalSessionSource = {
    async loadTranscriptPage() {
      return { messages: [{ id: 'loc-m1', role: 'user', text: 'Local prompt' }], next: null, contentRevision: 1, eventCut: 1 };
    },
    async getLiveState() {
      return { status: 'idle', updatedAt: Date.now() };
    },
    async renameSession() {
      return { ok: true };
    },
    async deleteSession() {
      return { ok: true };
    },
  };

  const ctxLocal: Context = { network: hub.forNode(idLocal), replica, dataDir: dirA };
  const ctxPeer: Context = { network: hub.forNode(idPeer), replica, dataDir: dirB };

  const deviceNames = new Map([
    ['dev-local', 'MacBook Pro'],
    ['dev-peer', 'Mac Studio'],
  ]);

  const catalogPeer = createCatalog(ctxPeer, {
    isFirstDevice: () => true,
    deviceName: 'Mac Studio',
    sessionSource: peerSource,
    resolveDeviceName: id => deviceNames.get(id),
    getFleetAccess: () => 'full',
    autoSyncOnStart: false,
  });
  const catalogLocal = createCatalog(ctxLocal, {
    isFirstDevice: () => false,
    deviceName: 'MacBook Pro',
    sessionSource: localSource,
    resolveDeviceName: id => deviceNames.get(id),
    getFleetAccess: () => 'full',
    autoSyncOnStart: false,
  });

  await Promise.all([catalogPeer.ready(), catalogLocal.ready()]);

  // Seed one project + session on Peer (Mac Studio) via real YC mutate API.
  const peerRegRes = await catalogPeer.handle(
    new Request('http://127.0.0.1/api/yuri/swarm/catalog/mutate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'registerSession',
        projectId: 'proj-peer',
        projectName: 'Peer Swarm Repo',
        workspaceRef: 'ws://peer-swarm-repo',
        nativeSessionId: 'native-peer-1',
        title: 'Peer Swarm Task',
      }),
    }),
    { principal: idPeer, signal: new AbortController().signal },
  );
  expect(peerRegRes.status).toBe(200);
  const peerReg = (await peerRegRes.json()) as {
    data: { project: { projectId: string }; location: { locationId: string }; session: { sid: string } };
  };
  const peerSid = peerReg.data.session.sid;
  const peerProjectId = peerReg.data.project.projectId;
  const peerLocationId = peerReg.data.location.locationId;
  expect(ctxLocal.network.list('catalog')).toContainEqual(expect.objectContaining({
    deviceId: idPeer.deviceId, instanceId: idPeer.instanceId, metadata: expect.objectContaining({ mirrorReady: true }),
  }));
  const deviceStatus = (id: Identity) => {
    const services = ['catalog', 'session', 'workspace'].filter(service => ctxLocal.network.list(service)
      .some(offer => offer.instanceId === id.instanceId && offer.deviceId === id.deviceId));
    return { deviceId: id.deviceId, name: deviceNames.get(id.deviceId), online: true, services, mirrorReady: services.includes('catalog') };
  };

  const CORS_HEADERS: Record<string, string> = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization, x-yuri-mime, x-yuri-filename, x-yuri-content-length, x-yuri-sha256, x-yuri-request-id',
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    receivedPaths.push(`${req.method} ${url.pathname}${url.search}`);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }
    if (url.pathname === '/api/yuri/swarm/status' && req.method === 'GET') {
      statusCallCount += 1;
      if (statusOverride === 'http_503') {
        res.writeHead(503, { 'content-type': 'application/json', ...CORS_HEADERS });
        res.end(JSON.stringify({ error: 'service_unavailable' }));
        return;
      }
      if (statusOverride === 'directory_offline') {
        res.writeHead(200, { 'content-type': 'application/json', ...CORS_HEADERS });
        res.end(
          JSON.stringify({
            available: true,
            connected: false,
            accountState: 'offline',
            devices: [],
            reason: 'directory_offline',
          }),
        );
        return;
      }
      if (statusOverride === 'unconfigured') {
        res.writeHead(200, { 'content-type': 'application/json', ...CORS_HEADERS });
        res.end(
          JSON.stringify({
            available: false,
            connected: false,
            devices: [],
            reason: 'sdk_unavailable',
          }),
        );
        return;
      }
      if (statusOverride === 'revoked') {
        res.writeHead(200, { 'content-type': 'application/json', ...CORS_HEADERS });
        res.end(
          JSON.stringify({
            available: true,
            connected: false,
            accountState: 'revoked',
            devices: [],
            reason: 'revoked',
          }),
        );
        return;
      }
      if (!signedIn && options.signInAfterStatusCalls && statusCallCount >= options.signInAfterStatusCalls) {
        signedIn = true;
      }
      res.writeHead(200, { 'content-type': 'application/json', ...CORS_HEADERS });
      res.end(
        JSON.stringify(
          signedIn
            ? {
                available: true,
                connected: true,
                self: idLocal,
                workspaceReady: true,
                mirrorReady: catalogLocal.isMirrorReady(),
                membershipEpoch: 2,
                devices: [deviceStatus(idLocal), deviceStatus(idPeer)],
              }
            : {
                available: true,
                connected: false,
                devices: [],
                reason: 'signed_out',
              },
        ),
      );
      return;
    }
    if (url.pathname === '/api/yuri/swarm/account/signIn' && req.method === 'POST') {
      if (statusCountAtSignIn === null) statusCountAtSignIn = statusCallCount;
      if (legacyHostsCountAtSignIn === null) legacyHostsCountAtSignIn = legacyHostsCallCount;
      signedIn = true;
      res.writeHead(200, { 'content-type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify({ state: 'active', self: idLocal, membershipEpoch: 2 }));
      return;
    }
    if (url.pathname === '/api/yuri/swarm/account/signOut' && req.method === 'POST') {
      signedIn = false;
      res.writeHead(200, { 'content-type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === '/api/hosts' && req.method === 'GET') {
      legacyHostsCallCount += 1;
      res.writeHead(200, { 'content-type': 'application/json', ...CORS_HEADERS });
      // Poisoned legacy Hub pairing: must NEVER leak into authenticated Swarm sidebar or project picker.
      res.end(
        JSON.stringify({
          supported: true,
          hubId: 'legacy-ghost-hub',
          hosts: [
            {
              id: 'legacy-ghost-host',
              name: 'Legacy Ghost Mac',
              instanceId: 'legacy-ghost-inst',
              online: true,
              scopeGeneration: 'legacy-gen-1',
            },
          ],
          projects: [
            {
              id: 'legacy-ghost-proj-1',
              hostId: 'legacy-ghost-host',
              remoteProjectId: 'ghost-remote-1',
              name: 'Legacy Ghost Repo',
              path: '/ghost/repo',
            },
          ],
        }),
      );
      return;
    }
    if (url.pathname === '/__test__/set-status-mode' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { mode?: typeof statusOverride };
      if (payload.mode) statusOverride = payload.mode;
      res.writeHead(200, { 'content-type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify({ mode: statusOverride }));
      return;
    }
    if (url.pathname === '/__test__/sign-in' && req.method === 'POST') {
      signedIn = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ signedIn: true }));
      return;
    }
    if (url.pathname === '/__test__/rename-peer-session' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { sid?: string; title?: string };
      const renameRes = await catalogPeer.handle(
        new Request('http://127.0.0.1/api/yuri/swarm/catalog/mutate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action: 'renameSession',
            sid: payload.sid ?? peerSid,
            title: payload.title ?? 'Peer Swarm Task Updated',
          }),
        }),
        { principal: idPeer, signal: new AbortController().signal },
      );
      res.writeHead(renameRes.status, { 'content-type': 'application/json' });
      res.end(await renameRes.text());
      return;
    }
    if (url.pathname.startsWith('/api/yuri/swarm/catalog/')) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const bodyBuf = Buffer.concat(chunks);
      const ctrl = new AbortController();
      res.on('close', () => ctrl.abort());
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(', '));
      }
      const webReq = new Request(`http://127.0.0.1${url.pathname}${url.search}`, {
        method: req.method,
        headers,
        ...(req.method !== 'GET' && req.method !== 'HEAD' && bodyBuf.length > 0 ? { body: bodyBuf } : {}),
        signal: ctrl.signal,
      });
      const webRes = await catalogLocal.handle(webReq, { principal: idLocal, signal: ctrl.signal });
      if (
        !peerRenamed &&
        options.renamePeerAfterPromptText &&
        url.pathname === '/api/yuri/swarm/catalog/session/command' &&
        webRes.status === 200 &&
        peerDispatched.some(d => d.kind === 'prompt' && String(d.body.text ?? '').includes(options.renamePeerAfterPromptText!))
      ) {
        peerRenamed = true;
        setTimeout(() => {
          void catalogPeer.handle(
            new Request('http://127.0.0.1/api/yuri/swarm/catalog/mutate', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                action: 'renameSession',
                sid: peerSid,
                title: 'Peer Swarm Task Updated',
              }),
            }),
            { principal: idPeer, signal: new AbortController().signal },
          );
        }, 60);
      }
      res.writeHead(webRes.status, { ...Object.fromEntries(webRes.headers.entries()), ...CORS_HEADERS });
      if (!webRes.body) {
        res.end();
        return;
      }
      const reader = webRes.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
      } catch {
        // client aborted SSE stream
      } finally {
        res.end();
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    idLocal,
    idPeer,
    peerSid,
    peerProjectId,
    peerLocationId,
    catalogLocal,
    catalogPeer,
    peerDispatched,
    receivedPaths,
    getStatusCallCount: () => statusCallCount,
    getStatusCountAtSignIn: () => statusCountAtSignIn,
    getLegacyHostsCallCount: () => legacyHostsCallCount,
    getLegacyHostsCountAtSignIn: () => legacyHostsCountAtSignIn,
    setSignedIn: (next: boolean) => {
      signedIn = next;
    },
    close: async () => {
      server.close();
      await catalogLocal.close();
      await catalogPeer.close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    },
  };
}

describe('Desktop NSH Swarm end-to-end integration', () => {
  test('strictly requires real non-local writer create, attachment upload, open, watch SSE, command, receipt, and /catalog/mutate over real HTTP/SSE (zero 409 tolerance)', async () => {
    const env = await startRealTwoNodeCatalogHttpServer({ initialSignedIn: true });
    const uploadedPathsToClean: string[] = [];

    const httpRequest = async (reqPath: string, method = 'GET', body?: unknown) => {
      const response = await fetch(`${env.baseUrl}${reqPath}`, {
        method,
        headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const json = await response.json();
      if (!response.ok) {
        const errRec = (json as { error?: { code?: string; message?: string } }).error;
        throw Object.assign(new Error(errRec?.message || `HTTP ${response.status}`), {
          status: response.status,
          code: errRec?.code,
        });
      }
      return json;
    };

    try {
      // 1. Real /api/yuri/swarm/status + /api/yuri/swarm/catalog/page + desktop projection
      const statusSnap = await readGatewaySwarmStatus(httpRequest);
      expect(statusSnap.status.connected).toBe(true);
      expect(statusSnap.status.mirrorReady).toBe(false);
      expect(statusSnap.status.devices.find(device => device.deviceId === 'dev-local')?.services).not.toContain('catalog');
      expect(statusSnap.status.devices.find(device => device.deviceId === 'dev-peer')?.mirrorReady).toBe(true);
      expect(statusSnap.verifiedDeviceNames.get('dev-peer')).toBe('Mac Studio');

      const catalogSnap = await fetchSwarmCatalogSnapshot(
        httpRequest,
        statusSnap.status,
        statusSnap.verifiedDeviceNames,
      );
      expect(catalogSnap.active).toBe(true);
      expect(catalogSnap.sessions.some(s => s.sid === env.peerSid && s.sourceDeviceName === 'Mac Studio')).toBe(true);

      const projected = projectSwarmCatalogForDesktop({
        status: statusSnap.status,
        verifiedDeviceNames: statusSnap.verifiedDeviceNames,
        projects: catalogSnap.projects,
        sessions: catalogSnap.sessions,
        tasks: catalogSnap.tasks,
        localProjects: [{ id: 'p-local', name: 'Local Repo', path: '/workspace/local' }],
        localSessions: [{ id: 'native-local-1', title: 'Local Old Session', directory: '/workspace/local', updated: 1 }],
      });
      expect(projected.remoteProjects).toHaveLength(1);
      expect(projected.remoteProjects[0]?.hostName).toBe('Mac Studio');
      expect(projected.locationByRemoteProjectId.get(projected.remoteProjects[0]!.entry.project.id)).toMatchObject({
        projectId: env.peerProjectId,
        locationId: env.peerLocationId,
        deviceId: 'dev-peer',
      });

      // 2. Real cross-device create on non-local writer (dev-peer) via local gateway
      const created = await createSwarmSession(httpRequest, {
        projectId: env.peerProjectId,
        locationId: env.peerLocationId,
        commandId: 'cmd-e2e-create-peer',
        directory: 'ws://peer-swarm-repo',
        title: 'Cross-Device Created Session',
      });
      expect(created.sid).toBeTruthy();
      expect(created.writerEpoch).toBe(1);
      expect(created.servingInstance?.deviceId).toBe('dev-peer');

      // 3. Real cross-device binary attachment upload to non-local writer (dev-peer) with SHA-256 verification
      const attachmentBytes = new TextEncoder().encode('cross-device-swarm-attachment-body');
      const uploaded = await uploadSwarmSessionAttachment(createFetchBinaryPut(env.baseUrl), {
        attachmentId: 'att-e2e-peer-1',
        sid: created.sid,
        name: 'spec-check.txt',
        mime: 'text/plain',
        bytes: attachmentBytes,
        temporary: true,
      });
      uploadedPathsToClean.push(uploaded.path);
      expect(uploaded.uri).toContain('file://');
      expect(readFileSync(uploaded.path, 'utf8')).toBe('cross-device-swarm-attachment-body');

      // 4. STRICT non-local writer session/watch SSE + session/command (with uploaded attachment) -> MUST succeed (HTTP 200), NEVER 409!
      const peerWatchFrames = await readFirstSseEvents(
        `${env.baseUrl}/api/yuri/swarm/catalog/session/watch?sid=${encodeURIComponent(created.sid)}&writerEpoch=1`,
        2,
        async () => {
          const cmd = await sendSwarmSessionCommand(httpRequest, {
            sid: created.sid,
            commandId: 'cmd-e2e-peer-prompt-1',
            writerEpoch: 1,
            kind: 'prompt',
            body: {
              text: 'Analyze remote attachment',
              files: [{ uri: uploaded.uri, name: uploaded.name, mime: uploaded.mime }],
            },
          });
          expect(cmd.status).toBe('admitted');
          expect(cmd.errorCode).toBeUndefined();
        },
      );
      expect(parseSwarmSessionWatchFrame(peerWatchFrames[0]!.data)?.event).toBe('ready');
      expect(parseSwarmSessionWatchFrame(peerWatchFrames[1]!.data)).toMatchObject({
        event: 'session_event',
        type: 'session.text.delta',
      });
      expect(
        env.peerDispatched.some(
          d =>
            d.kind === 'prompt' &&
            d.commandId === 'cmd-e2e-peer-prompt-1' &&
            d.body.text === 'Analyze remote attachment',
        ),
      ).toBe(true);

      // 5. Real single-source session/open on newly created remote session returns the persisted transcript from dev-peer
      const openedCreated = await openSwarmSessionPage(httpRequest, { sid: created.sid });
      expect(openedCreated.readOnly).toBe(false);
      expect(openedCreated.messages.map(m => m.text)).toEqual([
        'Analyze remote attachment',
        'Swarm peer live reply: Analyze remote attachment',
      ]);

      // 6. Real cross-device receipt reconciliation for BOTH (sid, commandId) and (projectId, locationId, createId)
      const promptReceipt = await reconcileSwarmSessionReceipt(httpRequest, {
        sid: created.sid,
        commandId: 'cmd-e2e-peer-prompt-1',
      });
      expect(promptReceipt.status).toBe('accepted');

      const createReceipt = await reconcileSwarmSessionReceipt(httpRequest, {
        projectId: env.peerProjectId,
        locationId: env.peerLocationId,
        createId: 'cmd-e2e-create-peer',
      });
      expect(createReceipt.status).toBe('completed');

      // 7. Real /api/yuri/swarm/catalog/mutate payload verification (pin, readWatermark, manualUnread, rename, taskArchive, projectArchive)
      await httpRequest('/api/yuri/swarm/catalog/mutate', 'POST', {
        action: 'setPinned',
        sid: env.peerSid,
        pinned: true,
        pinnedAt: Date.now(),
      });
      await httpRequest('/api/yuri/swarm/catalog/mutate', 'POST', {
        action: 'setReadWatermark',
        sid: env.peerSid,
        watermark: Date.now() + 1000,
      });
      await httpRequest('/api/yuri/swarm/catalog/mutate', 'POST', {
        action: 'setManualUnread',
        sid: env.peerSid,
        unread: true,
      });
      await httpRequest('/api/yuri/swarm/catalog/mutate', 'POST', {
        action: 'renameSession',
        sid: env.peerSid,
        title: 'Peer Swarm Task Renamed',
      });

      const afterMutateSnap = await fetchSwarmCatalogSnapshot(
        httpRequest,
        statusSnap.status,
        statusSnap.verifiedDeviceNames,
      );
      const mutatedRow = afterMutateSnap.sessions.find(s => s.sid === env.peerSid);
      expect(mutatedRow?.title).toBe('Peer Swarm Task Renamed');
      expect(mutatedRow?.pinnedAt).toBeGreaterThan(0);
      expect(mutatedRow?.manualUnread).toBe(true);

      // Archive in task view and verify projection excludes it from tasks while keeping project view intact
      await httpRequest('/api/yuri/swarm/catalog/mutate', 'POST', {
        action: 'setTaskArchive',
        sid: env.peerSid,
        archivedAt: Date.now(),
      });
      const afterTaskArchive = await fetchSwarmCatalogSnapshot(
        httpRequest,
        statusSnap.status,
        statusSnap.verifiedDeviceNames,
      );
      const projAfterTaskArchive = projectSwarmCatalogForDesktop({
        status: statusSnap.status,
        verifiedDeviceNames: statusSnap.verifiedDeviceNames,
        projects: afterTaskArchive.projects,
        sessions: afterTaskArchive.sessions,
        tasks: afterTaskArchive.tasks,
        localProjects: [],
        localSessions: [],
      });
      expect(projAfterTaskArchive.remoteTasks.some(t => t.session.id === env.peerSid)).toBe(false);
      expect(projAfterTaskArchive.remoteProjects[0]?.orderedRows.some(r => r.id === env.peerSid)).toBe(true);

      // Archive in project view and verify projection excludes it from project orderedRows
      await httpRequest('/api/yuri/swarm/catalog/mutate', 'POST', {
        action: 'setProjectArchive',
        sid: env.peerSid,
        archivedAt: Date.now(),
      });
      const afterProjectArchive = await fetchSwarmCatalogSnapshot(
        httpRequest,
        statusSnap.status,
        statusSnap.verifiedDeviceNames,
      );
      const projAfterProjectArchive = projectSwarmCatalogForDesktop({
        status: statusSnap.status,
        verifiedDeviceNames: statusSnap.verifiedDeviceNames,
        projects: afterProjectArchive.projects,
        sessions: afterProjectArchive.sessions,
        tasks: afterProjectArchive.tasks,
        localProjects: [],
        localSessions: [],
      });
      expect(projAfterProjectArchive.remoteProjects[0]?.orderedRows.some(r => r.id === env.peerSid)).toBe(false);

      // 8. Real catalog/watch SSE receives ready + live changed frame on peer mutation
      const watchFrames = await readFirstSseEvents(`${env.baseUrl}/api/yuri/swarm/catalog/watch`, 2, async () => {
        await env.catalogPeer.handle(
          new Request('http://127.0.0.1/api/yuri/swarm/catalog/mutate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'renameSession', sid: created.sid, title: 'Live Watch Title' }),
          }),
          { principal: env.idPeer, signal: new AbortController().signal },
        );
      });
      expect(parseSwarmCatalogWatchFrame(watchFrames[0]!.data)?.event).toBe('ready');
      expect(parseSwarmCatalogWatchFrame(watchFrames[1]!.data)?.event).toBe('changed');
    } finally {
      for (const p of uploadedPathsToClean) {
        rmSync(p, { force: true });
      }
      await env.close();
    }
  }, 30_000);

  test('normal DesktopApplication shell backed by real YC createCatalog has zero idle polling, refreshes on desktop.swarm.authChanged without restart, isolates poisoned legacy /api/hosts, opens/sends/attaches/watches cross-device session, and creates cross-device sessions', async () => {
    const env = await startRealTwoNodeCatalogHttpServer({
      initialSignedIn: false,
      renamePeerAfterPromptText: 'Continue on Mac Studio',
    });
    const temp = mkdtempSync(path.join(tmpdir(), 'yuri-nsh-desktop-swarm-e2e-'));
    const appDir = stageIsolatedNshRoot(nshRoot, temp);
    const hostPath = path.join(appDir, 'desktop-swarm-live-host.js');
    const baseManifest = JSON.parse(readFileSync(path.join(nshRoot, 'nsh.json'), 'utf8')) as {
      theme?: string;
      capabilities?: { network?: { http?: Array<Record<string, unknown>> }; [k: string]: unknown };
      [k: string]: unknown;
    };
    const testManifest = {
      ...baseManifest,
      web: { host: './desktop-swarm-live-host.js' },
      capabilities: {
        ...(baseManifest.capabilities ?? {}),
        network: {
          http: [
            ...(baseManifest.capabilities?.network?.http ?? []),
            { host: '127.0.0.1', schemes: ['http'], methods: ['GET', 'POST', 'PUT', 'DELETE'] },
          ],
        },
      },
    };
    writeFileSync(path.join(appDir, 'nsh.json'), JSON.stringify(testManifest, null, 2));

    writeFileSync(
      hostPath,
      `
      export const params = { desktop: true, platform: 'macos' };
      export function createHost(player) {
        const baseUrl = ${JSON.stringify(env.baseUrl)};
        const runtimeScope = { hostID: 'local', lease: 'swarm-lease-1' };
        const activeStreams = new Map();
        const fixtureNow = Date.now();
        let signInTriggered = false;
        let statusReads = 0;

        async function triggerRealSignInFromSettings() {
          if (signInTriggered) return;
          signInTriggered = true;
          // Execute real POST /api/yuri/swarm/account/signIn and emit desktop.swarm.authChanged (mirroring bridge.rs).
          const res = await fetch(baseUrl + '/api/yuri/swarm/account/signIn', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ accountId: 'acc-e2e', networkId: 'net-e2e' }),
          });
          if (res.ok) {
            player.hostEvent('desktop.swarm.authChanged', {
              hostID: runtimeScope.hostID,
              path: '/api/yuri/swarm/account/signIn',
              method: 'POST',
              status: res.status,
            });
          }
        }

        async function pumpSseStream(key, reqPath, expectedHost) {
          const ctrl = new AbortController();
          activeStreams.set(key, ctrl);
          try {
            const res = await fetch(baseUrl + reqPath, { signal: ctrl.signal });
            if (!res.ok || !res.body) {
              player.hostEvent('runtime.disconnected', { key, expectedHost, reason: 'http_' + res.status });
              return;
            }
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              while (buffer.includes('\\n\\n')) {
                const sep = buffer.indexOf('\\n\\n');
                const chunk = buffer.slice(0, sep);
                buffer = buffer.slice(sep + 2);
                const dataLines = [];
                for (const line of chunk.split('\\n')) {
                  if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
                }
                if (dataLines.length > 0) {
                  // Match desktop Rust stream.rs behavior: deliver data JSON payload directly.
                  player.hostEvent('runtime.event', {
                    key,
                    expectedHost,
                    data: dataLines.join('\\n'),
                  });
                }
              }
            }
          } catch {
            // Stream closed or aborted
          } finally {
            if (activeStreams.get(key) === ctrl) activeStreams.delete(key);
          }
        }

        return {
          async call(name, input) {
            if (name === 'desktop.localServer.ensure') return { status: { openCodeReady: true } };
            if (name === 'connection.list') {
              return {
                selected: 'local',
                runtimeScope,
                connections: [
                  { id: 'local', transportID: 'swarm-e2e-transport', label: 'MacBook Pro', url: baseUrl, lastUsedAt: 1 },
                ],
              };
            }
            if (name === 'authorization.cache.ready') return { owner: 'desktop-root', tickets: [] };
            if (name === 'authorization.cache.list') return [];
            if (name === 'authorization.cache.retry') return true;
            if (name === 'desktop.ssh.list') return { hosts: [], statuses: {} };
            if (name === 'appearance.reset') return { revision: 1 };
            if (name === 'appearance.apply') return { uiFontFamily: 'system-ui', monoFontFamily: 'monospace', assistantFontFamilies: { light: 'system-ui', dark: 'system-ui' }, unsupportedFonts: [] };
            if (name === 'runtime.stream') {
              const p = String(input.path || '');
              if (p.startsWith('/api/yuri/swarm/')) {
                void pumpSseStream(input.key, p, input.expectedHost || runtimeScope);
              }
              return true;
            }
            if (name === 'runtime.stop') {
              const ctrl = activeStreams.get(input.key);
              if (ctrl) {
                activeStreams.delete(input.key);
                ctrl.abort();
              }
              return true;
            }
            if (name === 'runtime.pickAttachment') {
              return [
                {
                  uri: 'local-attachment:11111111-2222-4333-8444-555555555555',
                  name: 'clip.txt',
                  mime: 'text/plain',
                },
              ];
            }
            if (name === 'runtime.previewStagedAttachment') {
              return 'data:text/plain;base64,aGVsbG8gZGVza3RvcCBzd2FybSBhdHRhY2htZW50';
            }
            if (name === 'runtime.uploadStagedAttachment') {
              const sid = input.swarmTarget && typeof input.swarmTarget.sid === 'string' ? input.swarmTarget.sid : '';
              if (!sid) throw new Error('expected_swarm_target');
              const bytes = new TextEncoder().encode('hello desktop swarm attachment');
              const digestBuf = await crypto.subtle.digest('SHA-256', bytes);
              const digest = Array.from(new Uint8Array(digestBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
              const attId = String(input.uri || '').replace(/^local-attachment:/i, '') || 'att-e2e';
              const uploadUrl =
                baseUrl +
                '/api/yuri/swarm/catalog/session/attachment/' +
                encodeURIComponent(attId) +
                '?sid=' +
                encodeURIComponent(sid) +
                '&storage=temporary';
              const res = await fetch(uploadUrl, {
                method: 'PUT',
                headers: {
                  'content-type': String(input.mime || 'text/plain'),
                  'x-yuri-mime': String(input.mime || 'text/plain'),
                  'x-yuri-filename': encodeURIComponent(String(input.name || 'clip.txt')),
                  'x-yuri-content-length': String(bytes.byteLength),
                  'x-yuri-sha256': digest,
                },
                body: bytes,
              });
              const parsed = await res.json();
              const data = parsed && parsed.data ? parsed.data : parsed;
              if (!res.ok || !data || data.success !== true || data.sha256 !== digest || data.size !== bytes.byteLength) {
                throw new Error('swarm_attachment_upload_failed:' + res.status);
              }
              return {
                uri: 'file://' + data.path,
                name: String(input.name || 'clip.txt'),
                mime: String(data.mime || input.mime || 'text/plain'),
                size: data.size,
                swarmVerified: true,
              };
            }
            if (name === 'runtime.discardStagedAttachment') return true;
            if (name !== 'runtime.request') return null;

            const p = String(input.path || '');
            if (p === '/api/yuri/swarm/status' && ++statusReads === 2) await triggerRealSignInFromSettings();
            // Forward EVERY /api/yuri/swarm/* call directly to the real YC createCatalog HTTP server (zero Swarm mocks!).
            if (p.startsWith('/api/yuri/swarm/')) {
              const method = String(input.method || 'GET').toUpperCase();
              const res = await fetch(baseUrl + p, {
                method,
                headers: input.body !== undefined ? { 'content-type': 'application/json' } : undefined,
                body: input.body !== undefined ? JSON.stringify(input.body) : undefined,
              });
              const textBody = await res.text();
              let parsed = null;
              if (textBody) {
                try { parsed = JSON.parse(textBody); } catch { parsed = textBody; }
              }
              return { status: res.status, body: parsed };
            }
            // Existing local data & standard desktop routes
            if (p === '/api/config/settings') {
              return {
                status: 200,
                body: {
                  projects: [{ id: 'proj-local', name: 'Local Repo', path: '/workspace/local', label: 'Local Repo' }],
                },
              };
            }
            if (p === '/api/yuri/session-index') {
              return {
                status: 200,
                body: {
                  available: true,
                  revision: 1,
                  pinnedSessionIds: [],
                  directories: [
                    {
                      directory: '/workspace/local',
                      lastSyncedAt: fixtureNow,
                      hasMore: false,
                      sessions: [
                        {
                          id: 'ses-local-1',
                          title: 'Local smoke session',
                          directory: '/workspace/local',
                          time: { created: fixtureNow - 20000, updated: fixtureNow - 2000 },
                        },
                      ],
                    },
                  ],
                },
              };
            }
            if (p.startsWith('/api/session/ses-local-1/message?')) {
              return {
                status: 200,
                body: {
                  complete: true,
                  data: [
                    { id: 'lm-2', type: 'assistant', parentID: 'lm-1', finish: 'stop', content: [{ type: 'text', text: 'Local assistant reply' }] },
                    { id: 'lm-1', type: 'user', text: 'Local user question' },
                  ],
                },
              };
            }
            if (p.startsWith('/api/session/ses-local-1?')) {
              return { status: 200, body: { data: { id: 'ses-local-1', title: 'Local smoke session', directory: '/workspace/local', time: { updated: fixtureNow - 2000 } } } };
            }
            if (p === '/api/hosts') {
              const res = await fetch(baseUrl + '/api/hosts');
              const parsed = await res.json();
              return { status: res.status, body: parsed };
            }
            if (p === '/api/session/active') return { status: 200, body: { data: {} } };
            if (p === '/api/yuri/session-unread') return { status: 200, body: { sessions: {} } };
            if (p === '/api/session-folders') return { status: 200, body: { foldersMap: {}, collapsedFolderIds: [] } };
            if (p === '/api/session-folders/order') return { status: 200, body: { revision: 0, sessionOrderByScope: {}, sessionOrderActivityByScope: {} } };
            if (p === '/api/yuri/assistants/snapshot') return { status: 200, body: { assistants: [], bots: [], enabled: false } };
            if (p === '/api/yuri/assistants') return { status: 200, body: { assistants: [], enabled: false } };
            if (p.startsWith('/api/yuri/scheduled-tasks') || p.startsWith('/api/yuri/schedules') || p.startsWith('/api/scheduled-tasks')) {
              return { status: 200, body: { tasks: [] } };
            }
            if (p === '/api/config/catalog/providers') return { status: 200, body: { providers: [] } };
            if (p === '/api/agent') return { status: 200, body: [] };
            if (p.startsWith('/api/git/status')) return { status: 200, body: { isGitRepository: false } };
            return { status: 200, body: {} };
          },
        };
      }
      `,
    );

    const peerProjectId = `swarm:dev-peer:${env.peerProjectId}`;
    const peerRowId = `id:desktop-remote-session-${peerProjectId}-${env.peerSid}`;
    const peerHeaderId = `id:desktop-remote-project-header-${peerProjectId}`;
    const peerNewBtnId = `id:desktop-remote-project-new-${peerProjectId}`;

    const steps = [
      'await app.setViewport(1280, 800);',
      // 1. Starts signed out: local session renders cleanly with NO peer sessions, NO local host tag, and ZERO idle polling!
      'await app.waitFor("id:desktop-session-row-ses-local-1");',
      'expect(app.shows("id:desktop-local-project-host-proj-local")).toBe(false);',
      `expect(app.shows(${JSON.stringify(peerRowId)})).toBe(false);`,
      'await new Promise(resolve => setTimeout(resolve, 400));',
      // 2. Open Settings -> real POST /api/yuri/swarm/account/signIn emits desktop.swarm.authChanged -> main shell refreshes IMMEDIATELY without restarting or polling, and evicts poisoned Legacy Ghost Repo!
      'await app.press("id:desktop-footer-settings");',
      'await app.waitFor("id:desktop-settings-window");',
      'expect(app.shows("id:desktop-settings-nav-instances")).toBe(false); await app.press("id:desktop-settings-nav-swarm");',
      'await app.keyboard.press("Escape");',
      'await app.waitFor("id:desktop-settings-window", { state: "gone" });',
      `await app.waitFor(${JSON.stringify(peerRowId)});`,
      'await app.waitFor("id:desktop-local-project-host-proj-local");',
      'expect(app.layout("id:desktop-local-project-host-proj-local").width).toBeGreaterThan(0);',
      'expect(app.shows("id:desktop-local-project-host-proj-local >> text:This device") || app.shows("id:desktop-local-project-host-proj-local >> text:本机")).toBe(true);',
      `expect(app.shows(${JSON.stringify(`${peerHeaderId} >> text:Mac Studio`)})).toBe(true);`,
      // The project header owns the machine label. Ordinary session rows only show title and checkout.
      'expect(app.shows("id:desktop-session-row-ses-local-1 >> text:Local smoke session")).toBe(true);',
      'expect(app.shows("text:Legacy Ghost Repo")).toBe(false);',
      // 3. Existing local session still opens and displays original transcript
      'await app.press("id:desktop-session-row-ses-local-1");',
      'await app.waitFor("id:desktop-chat-transcript >> text:Local assistant reply");',
      // 4. Open cross-device Swarm session -> real POST /session/open forwards to dev-peer
      `await app.press(${JSON.stringify(peerRowId)});`,
      'await app.waitFor("id:desktop-chat-transcript >> text:Peer Mac Studio transcript ready");',
      // 5. Attach staged file + send message on non-local writer -> real binary PUT /session/attachment/:id + POST /session/command + GET /session/watch SSE live reply from dev-peer!
      'await app.waitFor("id:desktop-composer-input");',
      'await app.press("id:desktop-composer-attach");',
      'await app.waitFor("id:desktop-composer-attachments >> text:clip.txt");',
      'await app.type("id:desktop-composer-input", "Continue on Mac Studio");',
      'await app.waitUntil(() => app.value("id:desktop-composer-input").includes("Continue on Mac Studio"));',
      'await app.press("id:desktop-composer-send");',
      'await app.waitFor("id:desktop-chat-transcript >> text:[clip.txt] Continue on Mac Studio");',
      'await app.waitFor("id:desktop-chat-transcript >> text:Swarm peer live reply: [clip.txt] Continue on Mac Studio");',
      // 6. Real peer catalog mutation streams via real GET /catalog/watch SSE and updates sidebar row live
      `await app.waitFor(${JSON.stringify(`${peerRowId} >> text:Peer Swarm Task Updated`)});`,
      'await app.waitFor("id:desktop-session-title-button >> text:Peer Swarm Task Updated");',
      'await app.setViewport(1600, 800);',
      'await app.type("id:desktop-composer-input", "/btw Side question");',
      'await app.press("id:desktop-composer-send");',
      'await app.waitFor("Side answer from writer");',
      'await app.press("id:desktop-workbench-close");',
      'await app.waitFor("id:desktop-work-status-resume-btw");',
      'await app.press("id:desktop-work-status-resume-btw");',
      'await app.waitFor("Side answer from writer");',
      'await app.press("id:desktop-workbench-close");',
      // 7. Cross-device New Session from peer project header (+): verify project picker excludes poisoned Legacy Ghost Repo and makes ZERO /api/hosts requests, then create + send on dev-peer!
      `await app.hover(${JSON.stringify(peerHeaderId)});`,
      `await app.waitFor(${JSON.stringify(peerNewBtnId)});`,
      `await app.press(${JSON.stringify(peerNewBtnId)});`,
      'await app.waitFor("id:desktop-new-session-welcome");',
      'await app.waitFor("id:desktop-draft-project-chip >> text:Mac Studio");',
      'await app.press("id:desktop-draft-project-chip");',
      'await app.waitFor("id:desktop-draft-project-popover");',
      'expect(app.shows("id:desktop-draft-project-popover >> text:Peer Swarm Repo")).toBe(true);',
      'expect(app.shows("id:desktop-draft-project-popover >> text:Legacy Ghost Repo")).toBe(false);',
      'await app.keyboard.press("escape");',
      'await app.waitFor("id:desktop-new-session-input");',
      'await app.type("id:desktop-new-session-input", "Hello brand new peer session");',
      'await app.waitUntil(() => app.value("id:desktop-new-session-input") === "Hello brand new peer session");',
      'await app.press("id:desktop-new-session-send-button");',
      'await app.waitFor("id:desktop-chat-transcript >> text:Hello brand new peer session");',
      'await app.waitFor("id:desktop-chat-transcript >> text:Swarm peer live reply: Hello brand new peer session");',
      // 8. Cmd+N while viewing a cross-device Swarm session keeps that Swarm project target and creates a new cross-device session on dev-peer!
      'await app.keyboard.press("mod+n");',
      'await app.waitFor("id:desktop-new-session-welcome");',
      'await app.waitFor("id:desktop-draft-project-chip >> text:Mac Studio");',
      'await app.waitFor("id:desktop-new-session-input");',
      'await app.type("id:desktop-new-session-input", "Created via Cmd+N on Mac Studio");',
      'await app.waitUntil(() => app.value("id:desktop-new-session-input") === "Created via Cmd+N on Mac Studio");',
      'await app.press("id:desktop-new-session-send-button");',
      'await app.waitFor("id:desktop-chat-transcript >> text:Created via Cmd+N on Mac Studio");',
      'await app.waitFor("id:desktop-chat-transcript >> text:Swarm peer live reply: Created via Cmd+N on Mac Studio");',
    ].join('\n');

    const driverPath = path.join(appDir, 'swarm-desktop-live.test.tsx');
    writeFileSync(
      driverPath,
      [
        'import { expect, open, test } from "nsh/test";',
        'test("desktop swarm live E2E", async () => {',
        '  const app = await open("desktop-test-app.tsx");',
        '  try {',
        ...steps.split('\n').map(line => `    ${line}`),
        '  } finally {',
        '    app.dispose();',
        '  }',
        '});',
      ].join('\n'),
    );

    try {
      const result = await runNshTestAsync(
        ['test', driverPath, '--target', 'web'],
        '',
        60_000,
        appDir,
      );
      expect(
        result.status,
        `${result.stdout}\n${result.stderr}\nSERVER RECEIVED:\n${env.receivedPaths.join('\n')}`,
      ).toBe(0);
      // Zero idle polling while signed out for 400ms before sign-in
      expect(env.getStatusCountAtSignIn()).toBe(1);
      // Zero /api/hosts requests after Swarm sign-in (sidebar, chat, and new-session project picker)
      expect(env.getLegacyHostsCallCount()).toBe(env.getLegacyHostsCountAtSignIn());
      expect(env.receivedPaths.filter(p => p.startsWith('POST /api/yuri/swarm/catalog/session/generate'))).toHaveLength(1);
      expect(
        env.receivedPaths.some(p => p.startsWith('PUT /api/yuri/swarm/catalog/session/attachment/11111111-2222-4333-8444-555555555555?')),
      ).toBe(true);
      const continueCmd = env.peerDispatched.find(
        d => d.kind === 'prompt' && String(d.body.text ?? '').includes('Continue on Mac Studio'),
      );
      expect(continueCmd).toBeTruthy();
      const sentFiles = (continueCmd?.body.files as Array<{ uri: string; name: string; mime?: string }> | undefined) ?? [];
      expect(sentFiles).toHaveLength(1);
      expect(sentFiles[0]?.name).toBe('clip.txt');
      expect(sentFiles[0]?.uri.startsWith('file://')).toBe(true);
      const uploadedLocalPath = decodeURIComponent(sentFiles[0]!.uri.replace(/^file:\/\//, ''));
      expect(readFileSync(uploadedLocalPath, 'utf8')).toBe('hello desktop swarm attachment');
      rmSync(uploadedLocalPath, { force: true });
      expect(
        env.peerDispatched.filter(d => d.kind === 'create').length,
      ).toBeGreaterThanOrEqual(2);
      expect(
        env.peerDispatched.some(
          d => d.kind === 'prompt' && d.body.text === 'Hello brand new peer session',
        ),
      ).toBe(true);
      expect(
        env.peerDispatched.some(
          d => d.kind === 'prompt' && d.body.text === 'Created via Cmd+N on Mac Studio',
        ),
      ).toBe(true);
    } finally {
      rmSync(temp, { recursive: true, force: true });
      await env.close();
    }
  }, 75_000);

  test('authenticated Swarm startup, authorized offline read-only preservation, and explicit revocation never invoke legacy /api/hosts or leak legacy pairing in real UI', async () => {
    const env = await startRealTwoNodeCatalogHttpServer({ initialSignedIn: true });
    const temp = mkdtempSync(path.join(tmpdir(), 'yuri-nsh-desktop-swarm-boot-e2e-'));
    const appDir = stageIsolatedNshRoot(nshRoot, temp);
    const hostPath = path.join(appDir, 'desktop-swarm-boot-host.js');
    const baseManifest = JSON.parse(readFileSync(path.join(nshRoot, 'nsh.json'), 'utf8')) as {
      capabilities?: { network?: { http?: Array<Record<string, unknown>> }; [k: string]: unknown };
      [k: string]: unknown;
    };
    const testManifest = {
      ...baseManifest,
      web: { host: './desktop-swarm-boot-host.js' },
      capabilities: {
        ...(baseManifest.capabilities ?? {}),
        network: {
          http: [
            ...(baseManifest.capabilities?.network?.http ?? []),
            { host: '127.0.0.1', schemes: ['http'], methods: ['GET', 'POST', 'PUT', 'DELETE'] },
          ],
        },
      },
    };
    writeFileSync(path.join(appDir, 'nsh.json'), JSON.stringify(testManifest, null, 2));

    writeFileSync(
      hostPath,
      `
      export const params = { desktop: true, platform: 'macos' };
      export function createHost(player) {
        const baseUrl = ${JSON.stringify(env.baseUrl)};
        const runtimeScope = { hostID: 'local', lease: 'swarm-boot-lease-1' };
        const fixtureNow = Date.now();
        let outageStarted = false;
        let outageObserved = false;
        let revoked = false;

        async function transitionStatus(mode) {
          await fetch(baseUrl + '/__test__/set-status-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode }),
          });
          player.hostEvent('desktop.swarm.authChanged', {
            hostID: runtimeScope.hostID,
            path: mode === 'revoked' ? '/api/yuri/swarm/account/revoke' : '/api/yuri/swarm/status',
            method: 'POST',
            status: 200,
          });
        }

        return {
          async call(name, input) {
            if (name === 'desktop.localServer.ensure') return { status: { openCodeReady: true } };
            if (name === 'connection.list') {
              return {
                selected: 'local',
                runtimeScope,
                connections: [
                  { id: 'local', transportID: 'swarm-boot-transport', label: 'MacBook Pro', url: baseUrl, lastUsedAt: 1 },
                ],
              };
            }
            if (name === 'authorization.cache.ready') return { owner: 'desktop-root', tickets: [] };
            if (name === 'authorization.cache.list') return [];
            if (name === 'authorization.cache.retry') return true;
            if (name === 'desktop.ssh.list') return { hosts: [], statuses: {} };
            if (name === 'appearance.reset') return { revision: 1 };
            if (name === 'appearance.apply') return { uiFontFamily: 'system-ui', monoFontFamily: 'monospace', assistantFontFamilies: { light: 'system-ui', dark: 'system-ui' }, unsupportedFonts: [] };
            if (name === 'runtime.stream' || name === 'runtime.stop') return true;
            if (name !== 'runtime.request') return null;

            const p = String(input.path || '');
            if (p === '/api/yuri/swarm/account/pending' && !outageStarted) {
              outageStarted = true;
              await transitionStatus('http_503');
            }
            // Offline settings cannot fetch pending approvals. Its next status read
            // simulates the directory coming back with the membership revoked.
            if (p === '/api/yuri/swarm/status' && outageStarted && !revoked) {
              if (outageObserved) {
                revoked = true;
                await transitionStatus('revoked');
              } else outageObserved = true;
            }
            if (p.startsWith('/api/yuri/swarm/') || p === '/api/hosts') {
              const method = String(input.method || 'GET').toUpperCase();
              const res = await fetch(baseUrl + p, {
                method,
                headers: input.body !== undefined ? { 'content-type': 'application/json' } : undefined,
                body: input.body !== undefined ? JSON.stringify(input.body) : undefined,
              });
              const textBody = await res.text();
              let parsed = null;
              if (textBody) {
                try { parsed = JSON.parse(textBody); } catch { parsed = textBody; }
              }
              return { status: res.status, body: parsed };
            }
            if (p === '/api/config/settings') {
              return { status: 200, body: { projects: [{ id: 'proj-local', name: 'Local Repo', path: '/workspace/local', label: 'Local Repo' }] } };
            }
            if (p === '/api/yuri/session-index') {
              return {
                status: 200,
                body: {
                  available: true,
                  revision: 1,
                  pinnedSessionIds: [],
                  directories: [
                    {
                      directory: '/workspace/local',
                      lastSyncedAt: fixtureNow,
                      hasMore: false,
                      sessions: [{ id: 'ses-local-1', title: 'Local smoke session', directory: '/workspace/local', time: { created: fixtureNow - 20000, updated: fixtureNow - 2000 } }],
                    },
                  ],
                },
              };
            }
            if (p === '/api/session/active') return { status: 200, body: { data: {} } };
            if (p === '/api/yuri/session-unread') return { status: 200, body: { sessions: {} } };
            if (p === '/api/session-folders') return { status: 200, body: { foldersMap: {}, collapsedFolderIds: [] } };
            if (p === '/api/session-folders/order') return { status: 200, body: { revision: 0, sessionOrderByScope: {}, sessionOrderActivityByScope: {} } };
            if (p === '/api/yuri/assistants/snapshot') return { status: 200, body: { assistants: [], bots: [], enabled: false } };
            if (p === '/api/yuri/assistants') return { status: 200, body: { assistants: [], enabled: false } };
            if (p.startsWith('/api/yuri/scheduled-tasks') || p.startsWith('/api/yuri/schedules') || p.startsWith('/api/scheduled-tasks')) return { status: 200, body: { tasks: [] } };
            if (p === '/api/config/catalog/providers') return { status: 200, body: { providers: [] } };
            if (p === '/api/agent') return { status: 200, body: [] };
            if (p.startsWith('/api/git/status')) return { status: 200, body: { isGitRepository: false } };
            return { status: 200, body: {} };
          },
        };
      }
      `,
    );

    const peerProjectId = `swarm:dev-peer:${env.peerProjectId}`;
    const peerRowId = `id:desktop-remote-session-${peerProjectId}-${env.peerSid}`;
    const peerHeaderId = `id:desktop-remote-project-header-${peerProjectId}`;
    const shotDir = process.env.YURI_SWARM_UI_SCREENSHOT_DIR || '';
    const snap = (name: string) =>
      shotDir ? `    await app.screenshot(${JSON.stringify(path.join(shotDir, name))});` : '';
    const driverPath = path.join(appDir, 'swarm-desktop-boot.test.tsx');
    writeFileSync(
      driverPath,
      [
        'import { expect, open, test } from "nsh/test";',
        'test("authenticated swarm boot, offline read-only, and revocation zero legacy hub", async () => {',
        '  const app = await open("desktop-test-app.tsx");',
        '  try {',
        '    await app.setViewport(1280, 800);',
        '    await app.waitFor("id:desktop-session-row-ses-local-1");',
        `    await app.waitFor(${JSON.stringify(peerRowId)});`,
        `    expect(app.shows(${JSON.stringify(`${peerHeaderId} >> text:Mac Studio`)})).toBe(true);`,
        '    expect(app.shows("text:Legacy Ghost Repo")).toBe(false);',
        '    await app.keyboard.press("mod+n");',
        '    await app.waitFor("id:desktop-new-session-welcome");',
        '    await app.press("id:desktop-draft-project-chip");',
        '    await app.waitFor("id:desktop-draft-project-popover");',
        '    expect(app.shows("id:desktop-draft-project-popover >> text:Peer Swarm Repo")).toBe(true);',
        '    expect(app.shows("id:desktop-draft-project-popover >> text:Mac Studio")).toBe(true);',
        '    expect(app.texts().some(t => t.includes("wsref_"))).toBe(false);',
        '    expect(app.shows("id:desktop-draft-project-popover >> text:Legacy Ghost Repo")).toBe(false);',
        snap('picker.png'),
        '    await app.keyboard.press("escape");',
        '    // Open cross-device Swarm session while online',
        `    await app.press(${JSON.stringify(peerRowId)});`,
        '    await app.waitFor("id:desktop-chat-transcript >> text:Peer Mac Studio transcript ready");',
        '    expect(app.texts().some(t => t.includes("wsref_"))).toBe(false);',
        snap('chat.png'),
        '    // 1) Simulate temporary status HTTP 503 after authorization -> authorized_offline:',
        '    //    MUST preserve authorized peer project/session in sidebar & transcript, show ONLY concise localized offline status (NO subagent copy, NO settings button), block sends, and NEVER call /api/hosts!',
        '    await app.press("id:desktop-footer-settings");',
        '    await app.waitFor("id:desktop-settings-window");',
        '    expect(app.shows("id:desktop-settings-nav-instances")).toBe(false); await app.press("id:desktop-settings-nav-swarm");',
        '    await app.keyboard.press("Escape");',
        '    await app.waitFor("id:desktop-settings-window", { state: "gone" });',
        '    await app.waitFor("id:read-only-prompt-banner");',
        `    expect(app.shows(${JSON.stringify(peerRowId)})).toBe(true);`,
        '    expect(app.shows("id:desktop-chat-transcript >> text:Peer Mac Studio transcript ready")).toBe(true);',
        '    expect(app.shows("id:read-only-prompt-open-settings")).toBe(false);',
        '    expect(app.texts().some(t => t.includes("子 Agent") || t.includes("Subagent"))).toBe(false);',
        '    expect(app.shows("id:read-only-prompt-banner >> text:离线") || app.shows("id:read-only-prompt-banner >> text:Offline")).toBe(true);',
        '    expect(app.shows("text:Legacy Ghost Repo")).toBe(false);',
        snap('offline-desk.png'),
        '    // Opening New Session picker while authorized_offline excludes offline Peer Swarm Repo as writable target and STILL never calls /api/hosts',
        '    await app.keyboard.press("mod+n");',
        '    await app.waitFor("id:desktop-new-session-welcome");',
        '    await app.press("id:desktop-draft-project-chip");',
        '    await app.waitFor("id:desktop-draft-project-popover");',
        '    expect(app.shows("id:desktop-draft-project-popover >> text:Peer Swarm Repo")).toBe(false);',
        '    expect(app.shows("id:desktop-draft-project-popover >> text:Legacy Ghost Repo")).toBe(false);',
        '    await app.keyboard.press("escape");',
        '    // 2) Simulate explicit revocation -> clears authorized Swarm data AND STILL never calls /api/hosts!',
        '    await app.press("id:desktop-footer-settings");',
        '    await app.waitFor("id:desktop-settings-window");',
        '    expect(app.shows("id:desktop-settings-nav-instances")).toBe(false); await app.press("id:desktop-settings-nav-swarm");',
        '    await app.keyboard.press("Escape");',
        '    await app.waitFor("id:desktop-settings-window", { state: "gone" });',
        `    await app.waitFor(${JSON.stringify(peerRowId)}, { state: "gone" });`,
        '    expect(app.shows("text:Legacy Ghost Repo")).toBe(false);',
        '    await app.press("id:desktop-draft-project-chip");',
        '    await app.waitFor("id:desktop-draft-project-popover");',
        '    expect(app.shows("id:desktop-draft-project-popover >> text:Legacy Ghost Repo")).toBe(false);',
        '  } finally {',
        '    app.dispose();',
        '  }',
        '});',
      ].join('\n'),
    );

    try {
      const result = await runNshTestAsync(['test', driverPath, '--target', 'web'], '', 60_000, appDir);
      expect(
        result.status,
        `${result.stdout}\n${result.stderr}\nSERVER RECEIVED:\n${env.receivedPaths.join('\n')}`,
      ).toBe(0);
      expect(env.getLegacyHostsCallCount()).toBe(0);
      expect(env.peerDispatched).toHaveLength(0);
    } finally {
      rmSync(temp, { recursive: true, force: true });
      await env.close();
    }
  }, 60_000);

  test('fresh install with 0 local projects enters workspace directly when Swarm is authenticated (never blocked by legacy setup tour) while preserving tour for unconfigured local users', async () => {
    const runFreshInstallCase = async (authenticated: boolean) => {
      const env = await startRealTwoNodeCatalogHttpServer({ initialSignedIn: authenticated });
      if (!authenticated) {
        // Override to genuine unconfigured local install (sdk_unavailable)
        await fetch(`${env.baseUrl}/__test__/set-status-mode`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'unconfigured' }),
        });
      }
      const temp = mkdtempSync(path.join(tmpdir(), `yuri-nsh-fresh-${authenticated ? 'swarm' : 'local'}-`));
      const appDir = stageIsolatedNshRoot(nshRoot, temp);
      const hostPath = path.join(appDir, 'desktop-fresh-host.js');
      const baseManifest = JSON.parse(readFileSync(path.join(nshRoot, 'nsh.json'), 'utf8')) as {
        capabilities?: { network?: { http?: Array<Record<string, unknown>> }; [k: string]: unknown };
        [k: string]: unknown;
      };
      const testManifest = {
        ...baseManifest,
        web: { host: './desktop-fresh-host.js' },
        capabilities: {
          ...(baseManifest.capabilities ?? {}),
          network: {
            http: [
              ...(baseManifest.capabilities?.network?.http ?? []),
              { host: '127.0.0.1', schemes: ['http'], methods: ['GET', 'POST', 'PUT', 'DELETE'] },
            ],
          },
        },
      };
      writeFileSync(path.join(appDir, 'nsh.json'), JSON.stringify(testManifest, null, 2));
      writeFileSync(
        hostPath,
        `
        export const params = { desktop: true, platform: 'macos' };
        export function createHost() {
          const baseUrl = ${JSON.stringify(env.baseUrl)};
          const runtimeScope = { hostID: 'local', lease: 'fresh-lease-1' };
          return {
            async call(name, input) {
              if (name === 'desktop.localServer.ensure') return { status: { openCodeReady: true } };
            if (name === 'connection.list') {
                return {
                  selected: 'local',
                  runtimeScope,
                  connections: [
                    { id: 'local', transportID: 'fresh-transport', label: 'MacBook Pro', url: baseUrl, lastUsedAt: 1 },
                  ],
                };
              }
              if (name === 'authorization.cache.ready') return { owner: 'desktop-root', tickets: [] };
              if (name === 'authorization.cache.list') return [];
              if (name === 'authorization.cache.retry') return true;
              if (name === 'desktop.ssh.list') return { hosts: [], statuses: {} };
              if (name === 'appearance.reset') return { revision: 1 };
              if (name === 'appearance.apply') return { uiFontFamily: 'system-ui', monoFontFamily: 'monospace', assistantFontFamilies: { light: 'system-ui', dark: 'system-ui' }, unsupportedFonts: [] };
              if (name === 'runtime.stream' || name === 'runtime.stop') return true;
              if (name !== 'runtime.request') return null;

              const p = String(input.path || '');
              if (p.startsWith('/api/yuri/swarm/') || p === '/api/hosts') {
                const method = String(input.method || 'GET').toUpperCase();
                const res = await fetch(baseUrl + p, {
                  method,
                  headers: input.body !== undefined ? { 'content-type': 'application/json' } : undefined,
                  body: input.body !== undefined ? JSON.stringify(input.body) : undefined,
                });
                const textBody = await res.text();
                let parsed = null;
                if (textBody) {
                  try { parsed = JSON.parse(textBody); } catch { parsed = textBody; }
                }
                return { status: res.status, body: parsed };
              }
              // Fresh install: ZERO local projects, ZERO local sessions!
              if (p === '/api/config/settings') return { status: 200, body: { projects: [] } };
              if (p === '/api/yuri/session-index') return { status: 200, body: { available: true, revision: 1, pinnedSessionIds: [], directories: [] } };
              if (p === '/api/session/active') return { status: 200, body: { data: {} } };
              if (p === '/api/yuri/session-unread') return { status: 200, body: { sessions: {} } };
              if (p === '/api/session-folders') return { status: 200, body: { foldersMap: {}, collapsedFolderIds: [] } };
              if (p === '/api/session-folders/order') return { status: 200, body: { revision: 0, sessionOrderByScope: {}, sessionOrderActivityByScope: {} } };
              if (p === '/api/yuri/assistants/snapshot') return { status: 200, body: { assistants: [], bots: [], enabled: false } };
              if (p === '/api/yuri/assistants') return { status: 200, body: { assistants: [], enabled: false } };
              if (p.startsWith('/api/yuri/scheduled-tasks') || p.startsWith('/api/yuri/schedules') || p.startsWith('/api/scheduled-tasks')) return { status: 200, body: { tasks: [] } };
              if (p === '/api/config/catalog/providers') return { status: 200, body: { providers: [] } };
              if (p === '/api/agent') return { status: 200, body: [] };
              if (p.startsWith('/api/git/status')) return { status: 200, body: { isGitRepository: false } };
              return { status: 200, body: {} };
            },
          };
        }
        `,
      );

      const peerProjectId = `swarm:dev-peer:${env.peerProjectId}`;
      const peerRowId = `id:desktop-remote-session-${peerProjectId}-${env.peerSid}`;
      const driverPath = path.join(appDir, 'fresh-install.test.tsx');
      writeFileSync(
        driverPath,
        [
          'import { expect, open, test } from "nsh/test";',
          `test("fresh install ${authenticated ? 'swarm' : 'local'}", async () => {`,
          '  const app = await open("desktop-test-app.tsx");',
          '  try {',
          '    await app.setViewport(1280, 800);',
          ...(authenticated
            ? [
                `    await app.waitFor(${JSON.stringify(peerRowId)});`,
                '    await new Promise(resolve => setTimeout(resolve, 250));',
                '    expect(app.shows("id:desktop-setup-tour-shell")).toBe(false);',
                `    expect(app.shows(${JSON.stringify(peerRowId)})).toBe(true);`,
              ]
            : [
                '    await app.waitFor("id:desktop-setup-tour-shell");',
                '    expect(app.shows("id:desktop-setup-tour-shell")).toBe(true);',
              ]),
          '  } finally {',
          '    app.dispose();',
          '  }',
          '});',
        ].join('\n'),
      );

      try {
        const result = await runNshTestAsync(['test', driverPath, '--target', 'web'], '', 60_000, appDir);
        expect(
          result.status,
          `${result.stdout}\n${result.stderr}\nSERVER RECEIVED:\n${env.receivedPaths.join('\n')}`,
        ).toBe(0);
        if (authenticated) {
          expect(env.getLegacyHostsCallCount()).toBe(0);
        }
      } finally {
        rmSync(temp, { recursive: true, force: true });
        await env.close();
      }
    };

    // Case A: Authenticated Swarm + 0 local projects -> straight into workspace, NO legacy setup tour, 0 /api/hosts!
    await runFreshInstallCase(true);
    // Case B: Confirmed unconfigured non-Swarm + 0 local projects -> legacy setup tour still opens normally!
    await runFreshInstallCase(false);
  }, 90_000);
});
