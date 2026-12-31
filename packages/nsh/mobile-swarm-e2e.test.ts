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
  createSwarmServiceRouter,
  type SwarmRouterTransport,
  type SwarmServiceRequest,
  type SwarmStreamCallbacks,
} from './swarm-service-router';
import type { SwarmIdentity, SwarmNetworkEnvironment, SwarmRoute, SwarmStatus } from './swarm-types';
import {
  fetchMobileSwarmCatalogSnapshot,
  mutateMobileSwarmCatalog,
  openMobileSwarmSessionPage,
  sendMobileSwarmSessionCommand,
  type MobileSwarmRuntimeDeps,
} from './mobile-swarm-client';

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

  function listPublished(service: string) {
    return [...published.values()].filter(e => e.offer.service === service);
  }

  function findHandler(service: string, deviceId: string, instanceId: string) {
    for (const entry of published.values()) {
      if (
        entry.offer.service === service &&
        entry.offer.deviceId === deviceId &&
        entry.offer.instanceId === instanceId
      ) {
        return entry;
      }
    }
    return undefined;
  }

  return { forNode, listPublished, findHandler };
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
      reject(new Error(`nsh test timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    child.stdout.on('data', chunk => {
      stdout += String(chunk);
    });
    child.stderr.on('data', chunk => {
      stderr += String(chunk);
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
    child.stdin.end(input);
  });
}

async function startRealSwarmNamedServiceRig() {
  const replica = createInMemoryReplica();
  const hub = createSharedNetworkHub();
  const dirMac = mkdtempSync(path.join(tmpdir(), 'yuri-mc-e2e-mac-'));
  const dirReplica = mkdtempSync(path.join(tmpdir(), 'yuri-mc-e2e-rep-'));

  const idPhone: Identity = {
    issuerId: 'iss-y3',
    accountId: 'acc-y3',
    networkId: 'net-y3',
    appId: 'yuri',
    deviceId: 'dev-phone',
    instanceId: 'inst-phone',
  };
  const idMac: Identity = {
    issuerId: 'iss-y3',
    accountId: 'acc-y3',
    networkId: 'net-y3',
    appId: 'yuri',
    deviceId: 'dev-mac',
    instanceId: 'gw-mac',
  };
  const idReplica: Identity = {
    issuerId: 'iss-y3',
    accountId: 'acc-y3',
    networkId: 'net-y3',
    appId: 'yuri',
    deviceId: 'dev-mbp',
    instanceId: 'gw-mbp',
  };

  const macMessages = [
    { id: 'msg-1', role: 'user', text: 'Hello from Mac Studio', time: { created: 1000 } },
    { id: 'msg-2', role: 'assistant', text: 'Initial assistant reply on Mac', time: { created: 1005 } },
  ];
  const macDispatched: Array<{ kind: string; commandId: string; body: Record<string, unknown> }> = [];
  const macListeners = new Set<(event: SourceSessionEvent) => void>();
  let macSeq = 10;

  const macSource: LocalSessionSource = {
    async loadTranscriptPage(input) {
      if (input.nativeSessionId === 'native-mac-1') {
        return {
          messages: [...macMessages],
          next: null,
          contentRevision: macMessages.length,
          eventCut: macSeq,
        };
      }
      return { messages: [], next: null, contentRevision: 0, eventCut: 0 };
    },
    async getLiveState() {
      return { status: 'idle', updatedAt: Date.now() };
    },
    async dispatchCommand(input) {
      macDispatched.push({ kind: input.kind, commandId: input.commandId, body: input.body });
      if (input.kind === 'prompt') {
        const promptText = String(input.body.text ?? '');
        const userId = input.nativeInputId || `msg-u-${macDispatched.length}`;
        macMessages.push({ id: userId, role: 'user', text: promptText, time: { created: Date.now() } });
        const replyId = `msg-a-${macDispatched.length}`;
        const replyText = `Mac Studio ACK: ${promptText}`;
        macMessages.push({ id: replyId, role: 'assistant', text: replyText, time: { created: Date.now() + 1 } });
        setTimeout(() => {
          const seq = ++macSeq;
          for (const listener of macListeners) {
            listener({
              nativeSessionId: input.nativeSessionId,
              runtimeId: input.runtimeId,
              source: 'gw-mac:default',
              seq,
              type: 'session.text.delta',
              timestamp: Date.now(),
              properties: { assistantMessageID: replyId, delta: replyText },
            });
          }
        }, 40);
        return { status: 'accepted', nativeInputId: userId, contentRevision: macMessages.length };
      }
      return { status: 'accepted', nativeInputId: input.nativeInputId };
    },
    subscribeSessionEvents(input) {
      const handler = (event: SourceSessionEvent) => {
        if (event.nativeSessionId === input.nativeSessionId) input.onEvent(event);
      };
      macListeners.add(handler);
      return {
        eventCut: macSeq,
        unsubscribe: () => macListeners.delete(handler),
      };
    },
  };

  const replicaSource: LocalSessionSource = {
    async loadTranscriptPage() {
      return { messages: [], next: null, contentRevision: 0 };
    },
    async getLiveState() {
      return { status: 'idle', updatedAt: Date.now() };
    },
    async dispatchCommand() {
      return { status: 'rejected', errorCode: 'not_owner' };
    },
  };

  const deviceNames = new Map([
    ['dev-phone', 'iPhone 16 Pro'],
    ['dev-mac', 'Mac Studio'],
    ['dev-mbp', 'MacBook Pro'],
  ]);

  const ctxMac: Context = {
    network: hub.forNode(idMac),
    replica,
    spaceId: 'space-y3',
    dataDir: dirMac,
  };
  const ctxReplica: Context = {
    network: hub.forNode(idReplica),
    replica,
    spaceId: 'space-y3',
    dataDir: dirReplica,
  };

  const catalogMac = createCatalog(ctxMac, {
    deviceName: 'Mac Studio',
    sessionSource: macSource,
    resolveDeviceName: id => deviceNames.get(id),
    getFleetAccess: () => 'full',
    autoSyncOnStart: false,
  });
  const catalogReplica = createCatalog(ctxReplica, {
    deviceName: 'MacBook Pro',
    sessionSource: replicaSource,
    resolveDeviceName: id => deviceNames.get(id),
    getFleetAccess: () => 'full',
    autoSyncOnStart: false,
  });

  await Promise.all([catalogMac.ready(), catalogReplica.ready()]);

  // Register a real project + session on Mac Studio via YC mutate
  const regRes = await catalogMac.handle(
    new Request('http://127.0.0.1/api/yuri/swarm/catalog/mutate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'registerSession',
        projectId: 'proj-mobile-swarm',
        projectName: 'Yuri Mobile Repo',
        workspaceRef: 'ws://yuri-mobile-repo',
        nativeSessionId: 'native-mac-1',
        title: 'Mobile Swarm Task',
      }),
    }),
    { principal: idMac, signal: new AbortController().signal },
  );
  expect(regRes.status).toBe(200);
  const regJson = (await regRes.json()) as {
    data: { project: { projectId: string }; location: { locationId: string }; session: { sid: string } };
  };
  const macSid = regJson.data.session.sid;

  // Store a verified read-only replica snapshot on MacBook Pro for offline fallback tests
  const storeRepRes = await catalogReplica.handle(
    new Request('http://127.0.0.1/api/yuri/swarm/catalog/mutate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'storeReplica',
        sid: macSid,
        writerEpoch: 1,
        coveredRevision: 2,
        chunks: macMessages,
      }),
    }),
    { principal: idReplica, signal: new AbortController().signal },
  );
  expect(storeRepRes.status).toBe(200);

  let macOnline = true;

  function currentRoutes(service: string): SwarmRoute[] {
    return hub
      .listPublished(service)
      .filter(entry => (macOnline ? true : entry.offer.deviceId !== 'dev-mac'))
      .map(entry => ({
        offer: {
          ...entry.offer,
          major: 1,
          metadata: entry.offer.metadata,
        },
        path: 'lan' as const,
        endpoint: `http://127.0.0.1/${entry.offer.deviceId}/${entry.offer.instanceId}`,
        observedAt: Date.now(),
        expiresAt: entry.offer.expiresAt,
      }));
  }

  function currentStatus(): SwarmStatus {
    return {
      available: true,
      connected: true,
      accountState: 'active',
      self: idPhone as SwarmIdentity,
      membershipEpoch: 1,
      devices: [
        { deviceId: 'dev-phone', name: 'iPhone 16 Pro', online: true, services: [] },
        { deviceId: 'dev-mac', name: 'Mac Studio', online: macOnline, services: ['catalog', 'session'] },
        { deviceId: 'dev-mbp', name: 'MacBook Pro', online: true, services: ['catalog', 'session'] },
      ],
      vpnFree: true,
    };
  }

  const onlineEnv: SwarmNetworkEnvironment = {
    online: true,
    transportType: 'wifi',
    lanAllowed: true,
    relayAllowed: true,
    offlineDirectAllowed: false,
    externalVpnActive: false,
  };

  async function dispatchNamedService(
    service: string,
    deviceId: string,
    instanceId: string,
    method: string,
    requestPath: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    if (!macOnline && deviceId === 'dev-mac') {
      throw new Error('writer_offline');
    }
    const target = hub.findHandler(service, deviceId, instanceId);
    if (!target) {
      return Response.json({ error: { code: 'not_found', message: 'Service not found' } }, { status: 404 });
    }
    const req = new Request(`http://swarm.local${requestPath}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      ...(body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body: JSON.stringify(body) } : {}),
      signal,
    });
    return target.handler(req, { principal: idPhone, signal: signal ?? new AbortController().signal });
  }

  const transport: SwarmRouterTransport = {
    identity: () => idPhone as SwarmIdentity,
    networkEnvironment: () => onlineEnv,
    listRoutes: service => currentRoutes(service),
    async request<T>(route: SwarmRoute, req: SwarmServiceRequest) {
      const res = await dispatchNamedService(
        req.service,
        route.offer.deviceId,
        route.offer.instanceId,
        req.method,
        req.path,
        req.body,
      );
      const textBody = await res.text();
      let parsed: unknown = {};
      try {
        parsed = textBody ? JSON.parse(textBody) : {};
      } catch {
        parsed = textBody;
      }
      return {
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        body: parsed as T,
      };
    },
    openStream(route: SwarmRoute, req: SwarmServiceRequest, callbacks: SwarmStreamCallbacks) {
      const ctrl = new AbortController();
      void (async () => {
        try {
          const res = await dispatchNamedService(
            req.service,
            route.offer.deviceId,
            route.offer.instanceId,
            req.method,
            req.path,
            req.body,
            ctrl.signal,
          );
          if (!res.ok || !res.body) {
            callbacks.onClosed?.(`http_${res.status}`);
            return;
          }
          callbacks.onReady(route);
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            while (buffer.includes('\n\n')) {
              const sep = buffer.indexOf('\n\n');
              const chunk = buffer.slice(0, sep);
              buffer = buffer.slice(sep + 2);
              let eventType = 'message';
              const dataLines: string[] = [];
              for (const line of chunk.split('\n')) {
                if (line.startsWith('event:')) eventType = line.slice(6).trim();
                else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
              }
              if (dataLines.length > 0) {
                let parsed: unknown = dataLines.join('\n');
                try {
                  parsed = JSON.parse(String(parsed));
                } catch {
                  // raw text
                }
                callbacks.onEvent({ type: eventType, data: parsed });
              }
            }
          }
        } catch {
          // closed
        }
      })();
      return {
        close() {
          ctrl.abort();
        },
      };
    },
    verifyAuthority: async () => ({ valid: true, membershipEpoch: 1 }),
  };

  return {
    idPhone,
    idMac,
    idReplica,
    macSid,
    macDispatched,
    catalogMac,
    catalogReplica,
    transport,
    currentRoutes,
    currentStatus,
    dispatchNamedService,
    setMacOnline(next: boolean) {
      macOnline = next;
    },
    emitLiveDelta(messageId: string, delta: string) {
      const seq = ++macSeq;
      for (const listener of macListeners) {
        listener({
          nativeSessionId: 'native-mac-1',
          runtimeId: 'default',
          source: 'gw-mac:default',
          seq,
          type: 'session.text.delta',
          timestamp: Date.now(),
          properties: { assistantMessageID: messageId, delta },
        });
      }
    },
    async close() {
      await catalogMac.close();
      await catalogReplica.close();
      rmSync(dirMac, { recursive: true, force: true });
      rmSync(dirReplica, { recursive: true, force: true });
    },
  };
}

describe('Mobile NSH Swarm end-to-end integration', () => {
  test('real YC createCatalog named services: catalog page/mutate, single-hop writer open/command/receipt, and offline read-only replica fallback', async () => {
    const rig = await startRealSwarmNamedServiceRig();
    try {
      const router = createSwarmServiceRouter({ transport: rig.transport });
      const deps = (): MobileSwarmRuntimeDeps => ({
        router,
        transport: rig.transport,
        status: rig.currentStatus(),
      });

      // 1. Catalog page via named 'catalog' service
      const snap = await fetchMobileSwarmCatalogSnapshot(deps());
      expect(snap.active).toBe(true);
      expect(snap.projects.some(p => p.projectId === 'proj-mobile-swarm' && p.name === 'Yuri Mobile Repo')).toBe(true);
      const sessionRow = snap.sessions.find(s => s.sid === rig.macSid);
      expect(sessionRow?.title).toBe('Mobile Swarm Task');
      expect(sessionRow?.sourceDeviceName).toBe('Mac Studio');

      // 2. Single-hop violation check: sending /command directly to non-writer MacBook Pro MUST return 409 read_only_instance (never silently multi-hop forwarded)
      const wrongHop = await rig.dispatchNamedService('session', 'dev-mbp', 'gw-mbp', 'POST', '/command', {
        sid: rig.macSid,
        commandId: 'cmd-wrong-hop',
        kind: 'prompt',
        body: { text: 'Must fail on non-writer' },
      });
      expect(wrongHop.status).toBe(409);
      const wrongBody = (await wrongHop.json()) as { error?: { code?: string } };
      expect(wrongBody.error?.code).toBe('read_only_instance');

      // 3. Single-hop /open directly to authoritative Mac Studio writer
      const opened = await openMobileSwarmSessionPage(
        deps(),
        { deviceId: 'dev-mac', instanceId: 'gw-mac' },
        { sid: rig.macSid, limit: 20 },
      );
      expect(opened.readOnly).toBe(false);
      expect(opened.messages.map(m => m.text)).toEqual([
        'Hello from Mac Studio',
        'Initial assistant reply on Mac',
      ]);
      expect(opened.liveState?.status).toBe('idle');

      // 4. Single-hop /command with idempotent commandId directly to authoritative writer
      const cmdRes = await sendMobileSwarmSessionCommand(
        deps(),
        { deviceId: 'dev-mac', instanceId: 'gw-mac' },
        {
          sid: rig.macSid,
          commandId: 'cmd-mobile-1',
          writerEpoch: opened.writerEpoch,
          kind: 'prompt',
          body: { text: 'Run checks on Mac Studio' },
        },
      );
      expect(cmdRes.status).toBe('admitted');
      expect(rig.macDispatched).toHaveLength(1);
      expect(rig.macDispatched[0]).toMatchObject({
        kind: 'prompt',
        commandId: 'cmd-mobile-1',
        body: { text: 'Run checks on Mac Studio' },
      });

      // Duplicate commandId must hit writer idempotency without double-dispatching
      const dupRes = await sendMobileSwarmSessionCommand(
        deps(),
        { deviceId: 'dev-mac', instanceId: 'gw-mac' },
        {
          sid: rig.macSid,
          commandId: 'cmd-mobile-1',
          writerEpoch: opened.writerEpoch,
          kind: 'prompt',
          body: { text: 'Run checks on Mac Studio' },
        },
      );
      expect(['admitted', 'duplicate']).toContain(dupRes.status);
      expect(rig.macDispatched).toHaveLength(1);

      // 5. Real YC catalog /mutate (pin + manualUnread + readWatermark)
      expect(
        await mutateMobileSwarmCatalog(deps(), {
          action: 'setPinned',
          sid: rig.macSid,
          pinned: true,
          pinnedAt: Date.now(),
        }),
      ).toBe(true);
      expect(
        await mutateMobileSwarmCatalog(deps(), {
          action: 'setManualUnread',
          sid: rig.macSid,
          unread: true,
        }),
      ).toBe(true);
      const afterMutate = await fetchMobileSwarmCatalogSnapshot(deps());
      const updatedRow = afterMutate.sessions.find(s => s.sid === rig.macSid);
      expect(updatedRow?.pinnedAt).toBeGreaterThan(0);
      expect(updatedRow?.manualUnread).toBe(true);

      // 6. Writer goes offline -> openMobileSwarmSessionPage falls back to verified read-only replica on MacBook Pro
      rig.setMacOnline(false);
      const replicaOpen = await openMobileSwarmSessionPage(
        deps(),
        { deviceId: 'dev-mac', instanceId: 'gw-mac' },
        { sid: rig.macSid, limit: 20 },
      );
      expect(replicaOpen.readOnly).toBe(true);
      expect(replicaOpen.liveState).toBeUndefined();
      expect(replicaOpen.messages.length).toBeGreaterThanOrEqual(2);
    } finally {
      await rig.close();
    }
  }, 30_000);

  test('real NSH Headless mobile shell: pure Swarm login enters ProjectsHome -> Tasks -> SessionSwitcher -> Chat (open, watch, send) with zero legacy Host connection', async () => {
    const rig = await startRealSwarmNamedServiceRig();
    const legacyRestCalls: string[] = [];

    // Bridge HTTP server so NSH Headless web host can forward swarm.request / swarm.stream.open directly to real YC createCatalog
    const bridgeServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const cors = {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
      };
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      if (url.pathname === '/bridge/status') {
        res.writeHead(200, { 'content-type': 'application/json', ...cors });
        res.end(JSON.stringify(rig.currentStatus()));
        return;
      }
      if (url.pathname === '/bridge/routes') {
        const svc = url.searchParams.get('service') ?? 'catalog';
        res.writeHead(200, { 'content-type': 'application/json', ...cors });
        res.end(JSON.stringify({ routes: rig.currentRoutes(svc) }));
        return;
      }
      if (url.pathname === '/bridge/request' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          service: string;
          deviceId: string;
          instanceId: string;
          method: string;
          requestPath: string;
          body?: unknown;
        };
        try {
          const response = await rig.dispatchNamedService(
            input.service,
            input.deviceId,
            input.instanceId,
            input.method,
            input.requestPath,
            input.body,
          );
          const raw = await response.text();
          let body: unknown = {};
          try {
            body = raw ? JSON.parse(raw) : {};
          } catch {
            body = raw;
          }
          res.writeHead(200, { 'content-type': 'application/json', ...cors });
          res.end(
            JSON.stringify({
              status: response.status,
              headers: Object.fromEntries(response.headers.entries()),
              body,
            }),
          );
        } catch (err) {
          res.writeHead(502, { 'content-type': 'application/json', ...cors });
          res.end(JSON.stringify({ error: String(err) }));
        }
        return;
      }
      if (url.pathname === '/bridge/stream' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          service: string;
          deviceId: string;
          instanceId: string;
          method: string;
          requestPath: string;
          body?: unknown;
        };
        const ctrl = new AbortController();
        res.on('close', () => ctrl.abort());
        try {
          const response = await rig.dispatchNamedService(
            input.service,
            input.deviceId,
            input.instanceId,
            input.method,
            input.requestPath,
            input.body,
            ctrl.signal,
          );
          res.writeHead(response.status, { ...Object.fromEntries(response.headers.entries()), ...cors });
          if (!response.body) {
            res.end();
            return;
          }
          const reader = response.body.getReader();
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              res.write(Buffer.from(value));
            }
          } catch {
            // closed
          } finally {
            res.end();
          }
        } catch {
          res.writeHead(502, cors);
          res.end();
        }
        return;
      }
      if (url.pathname === '/bridge/emit-delta' && req.method === 'POST') {
        rig.emitLiveDelta('msg-live-sse', 'Live delta from Mac Studio');
        res.writeHead(200, { 'content-type': 'application/json', ...cors });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.pathname === '/bridge/legacy-hit' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        legacyRestCalls.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json', ...cors });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, cors);
      res.end();
    });

    await new Promise<void>(resolve => bridgeServer.listen(0, '127.0.0.1', resolve));
    const bridgePort = (bridgeServer.address() as { port: number }).port;
    const bridgeUrl = `http://127.0.0.1:${bridgePort}`;

    const temp = mkdtempSync(path.join(tmpdir(), 'yuri-nsh-mobile-swarm-e2e-'));
    const appDir = stageIsolatedNshRoot(nshRoot, temp);
    const hostPath = path.join(appDir, 'mobile-swarm-e2e-host.js');
    const entryPath = path.join(appDir, 'mobile-swarm-e2e-entry.tsx');

    try {
      const baseManifest = JSON.parse(readFileSync(path.join(nshRoot, 'nsh.json'), 'utf8')) as {
        capabilities?: { network?: { http?: Array<Record<string, unknown>> }; [k: string]: unknown };
        [k: string]: unknown;
      };
      writeFileSync(
        path.join(appDir, 'nsh.json'),
        JSON.stringify(
          {
            ...baseManifest,
            web: { host: './mobile-swarm-e2e-host.js' },
            capabilities: {
              ...(baseManifest.capabilities ?? {}),
              host: [...((baseManifest.capabilities?.host as string[] | undefined) ?? []), 'test.emitDelta', 'test.log'],
              network: {
                http: [
                  ...(baseManifest.capabilities?.network?.http ?? []),
                  { host: '127.0.0.1', schemes: ['http'], methods: ['GET', 'POST', 'PUT', 'DELETE'] },
                ],
              },
            },
          },
          null,
          2,
        ),
      );

      writeFileSync(
        hostPath,
        `
        export function createHost(player) {
          const base = ${JSON.stringify(bridgeUrl)};
          const streams = new Map();

          async function pumpStream(streamId, input) {
            const ctrl = new AbortController();
            streams.set(streamId, ctrl);
            try {
              const res = await fetch(base + '/bridge/stream', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(input),
                signal: ctrl.signal,
              });
              if (!res.ok || !res.body) {
                player.hostEvent('swarm.stream.closed', { streamId, reason: 'http_' + res.status });
                return;
              }
              player.hostEvent('swarm.stream.event', { streamId, ready: true });
              const reader = res.body.getReader();
              const decoder = new TextDecoder();
              let buf = '';
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                buf += decoder.decode(value, { stream: true });
                while (buf.includes('\\n\\n')) {
                  const sep = buf.indexOf('\\n\\n');
                  const chunk = buf.slice(0, sep);
                  buf = buf.slice(sep + 2);
                  let eventType = 'message';
                  const dataLines = [];
                  for (const line of chunk.split('\\n')) {
                    if (line.startsWith('event:')) eventType = line.slice(6).trim();
                    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
                  }
                  if (dataLines.length > 0) {
                    let parsed = {};
                    try { parsed = JSON.parse(dataLines.join('\\n')); } catch {}
                    player.hostEvent('swarm.stream.event', { streamId, type: eventType, data: parsed });
                  }
                }
              }
            } catch {
              // stream aborted
            } finally {
              if (streams.get(streamId) === ctrl) streams.delete(streamId);
            }
          }

          return {
            async call(name, input) {
              if (name === 'connection.list') return { selected: null, connections: [] };
              if (name === 'authorization.cache.ready') return { owner: 'mobile-e2e', tickets: [] };
              if (name === 'authorization.cache.list') return [];
              if (name === 'appearance.reset') return { revision: 1 };
              if (name === 'appearance.apply') return { uiFontFamily: 'system-ui', monoFontFamily: 'monospace', assistantFontFamilies: { light: 'system-ui', dark: 'system-ui' }, unsupportedFonts: [] };
              if (name === 'swarm.status') {
                const res = await fetch(base + '/bridge/status');
                return await res.json();
              }
              if (name === 'swarm.network.state') {
                return {
                  online: true,
                  transportType: 'wifi',
                  lanAllowed: true,
                  relayAllowed: true,
                  offlineDirectAllowed: false,
                  externalVpnActive: false,
                };
              }
              if (name === 'swarm.watch') {
                const svc = String((input && input.service) || 'catalog');
                const res = await fetch(base + '/bridge/routes?service=' + encodeURIComponent(svc));
                return await res.json();
              }
              if (name === 'swarm.request') {
                const res = await fetch(base + '/bridge/request', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(input || {}),
                });
                return await res.json();
              }
              if (name === 'swarm.stream.open') {
                const streamId = String((input && input.streamId) || '');
                void pumpStream(streamId, input || {});
                return { ok: true };
              }
              if (name === 'swarm.stream.close') {
                const streamId = String((input && input.streamId) || '');
                const ctrl = streams.get(streamId);
                if (ctrl) { ctrl.abort(); streams.delete(streamId); }
                return { ok: true };
              }
              if (name === 'runtime.request') {
                await fetch(base + '/bridge/legacy-hit', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(input || {}),
                });
                return { status: 404, body: { error: 'no_legacy_host' } };
              }
              if (name === 'test.emitDelta') {
                await fetch(base + '/bridge/emit-delta', { method: 'POST' });
                return { ok: true };
              }
              if (name === 'runtime.listConnections') return [];
              if (name === 'runtime.state') return { connected: false, online: false, connection: null };
              return {};
            },
          };
        }
        `,
      );

      writeFileSync(
        entryPath,
        `
        import { effect, host, mount, signal, Text, View } from 'nsh';
        import { Button, NavStack } from 'nsh/base';
        import { app, startMobileSwarmRuntime, swarmStatus } from './state';
        import { ProjectsHome } from './projects';
        import { NativeSessionSwitcherPage } from './session-switcher';
        import { Chat } from './chat-page';
        import { nav, openChat } from './app-navigation';
        import { resolveMobileHomeSurfacePhase } from './mobile-swarm-home';
        import { language } from './i18n';
        import type { ChatTarget } from './model';

        function MobileSwarmE2EApp() {
          language.set('en');
          const phaseSig = signal('boot');
          const modeSig = signal<'home' | 'chat' | 'switcher'>('home');
          const activeTarget = signal<ChatTarget | null>(null);

          startMobileSwarmRuntime();

          effect(() => {
            const st = swarmStatus();
            const phase = resolveMobileHomeSurfacePhase({
              connectionsReady: true,
              connections: app.connections(),
              connection: app.connection(),
              connected: false,
              authExpired: false,
              recoveryElapsed: false,
              swarmStatus: st,
            });
            phaseSig.set(phase.phase);
          });

          const openTarget = (target: ChatTarget) => {
            activeTarget.set(target);
            modeSig.set('chat');
            openChat(target);
          };

          const currentRoute = () => {
            const t = activeTarget();
            return t ? { kind: 'chat' as const, target: t } : null;
          };

          return (
            <View class="flex-1 bg-background">
              <View testID="e2e-phase"><Text>{phaseSig()}</Text></View>
              <View testID="e2e-legacy-conn"><Text>{app.connection() ? 'has-conn' : 'no-conn'}</Text></View>
              <Button testID="e2e-open-switcher" onPress={() => modeSig.set('switcher')}>
                <Text>Open Switcher</Text>
              </Button>
              <Button testID="e2e-back-home" onPress={() => modeSig.set('home')}>
                <Text>Back Home</Text>
              </Button>
              <Button testID="e2e-emit-delta" onPress={() => { void host.call('test.emitDelta', {}); }}>
                <Text>Emit Delta</Text>
              </Button>
              <View class="flex-1">
                <If when={phaseSig() === 'connected' && modeSig() === 'home'}>
                  <ProjectsHome
                    active
                    visible
                    onOpenChat={openTarget}
                    onOpenProject={() => {}}
                    onOpenFiles={() => {}}
                    onOpenChanges={() => {}}
                    onAddProject={() => {}}
                    onEditProject={() => {}}
                    onOpenRemoteSession={(target, remoteProject) => {
                      openTarget({
                        kind: 'session',
                        id: target.sessionId,
                        title: target.title,
                        directory: target.directory,
                        remote: {
                          hubId: target.hubId,
                          hostId: target.hostId,
                          instanceId: target.instanceId,
                          ...(target.scopeGeneration ? { scopeGeneration: target.scopeGeneration } : {}),
                        },
                        ...(remoteProject ? { remoteProject } : {}),
                      });
                    }}
                  />
                </If>
                <If when={modeSig() === 'switcher'}>
                  <NavStack state={nav} class="flex-1">{() => (
                    <NativeSessionSwitcherPage
                      active
                      currentTarget={activeTarget() ?? undefined}
                      onClose={() => modeSig.set(activeTarget() ? 'chat' : 'home')}
                      onOpenChat={openTarget}
                    />
                  )}</NavStack>
                </If>
                <If when={modeSig() === 'chat' && !!activeTarget()}>
                  {() => {
                    const target = activeTarget()!;
                    const top = nav.routes().at(-1);
                    const route = top && top.kind === 'chat' ? top : { kind: 'chat' as const, target };
                    return (
                      <NavStack state={nav} class="flex-1">{() => (
                        <Chat route={route} target={target} />
                      )}</NavStack>
                    );
                  }}
                </If>
              </View>
            </View>
          );
        }

        mount(() => <MobileSwarmE2EApp />);
        `,
      );

      const shotDir = process.env.YURI_SWARM_UI_SCREENSHOT_DIR || '';
      const snap = (name: string) =>
        shotDir ? `    await app.screenshot(${JSON.stringify(path.join(shotDir, name))});` : '';
      const driverPath = path.join(appDir, 'mobile-swarm-live.test.tsx');
      writeFileSync(
        driverPath,
        [
          'import { expect, open, test } from "nsh/test";',
          'test("mobile swarm live E2E", async () => {',
          '  const app = await open("mobile-swarm-e2e-entry.tsx");',
          '  try {',
          '    await app.waitFor("id:e2e-phase >> text:connected");',
          '    await app.waitFor("id:e2e-legacy-conn >> text:no-conn");',
          '    await app.waitFor("text:Yuri Mobile Repo");',
          '    await app.waitUntil(() => app.texts().some(t => t.includes("Mac Studio")));',
          '    await app.waitFor("text:Mobile Swarm Task");',
          '    expect(app.texts().some(t => t.includes("Mac Studio · Online"))).toBe(false);',
          snap('list-phone.png'),
          `    await app.press(${JSON.stringify(`id:projects-remote-session-swarm:dev-mac:proj-mobile-swarm-${rig.macSid}`)});`,
          '    await app.waitFor("text:Hello from Mac Studio");',
          '    await app.waitFor("text:Initial assistant reply on Mac");',
          '    await app.press("id:e2e-emit-delta");',
          '    await app.waitFor("text:Live delta from Mac Studio");',
          '    await app.press("id:compact-edit");',
          '    await app.waitFor("id:composer");',
          '    await app.type("id:composer", "Follow up from iPhone");',
          '    await app.waitUntil(() => app.value("id:composer").includes("Follow up from iPhone"));',
          '    await app.press("id:send");',
          '    await app.waitFor("text:Follow up from iPhone");',
          '    await app.waitFor("text:Mac Studio ACK: Follow up from iPhone");',
          snap('chat-phone.png'),
          '    await app.press("id:e2e-open-switcher");',
          '    await app.waitFor("id:session-switcher-tasks >> text:Yuri Mobile Repo");',
          '    await app.waitFor("id:session-switcher-tasks >> text:Mobile Swarm Task");',
          '    expect(app.shows("id:session-switcher-swarm-offline")).toBe(false);',
          '    expect(app.texts().some(t => t.includes("Mac Studio · Online"))).toBe(false);',
          snap('switch-phone.png'),
          '  } finally {',
          '    app.dispose();',
          '  }',
          '});',
        ].join('\n'),
      );

      const result = await runNshTestAsync(['test', driverPath, '--target', 'web'], '', 60_000, appDir);
      if (result.status !== 0) {
        throw new Error(`nsh headless test failed (exit ${result.status}):\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      }
      expect(result.status).toBe(0);
      expect(
        rig.macDispatched.some(d => d.kind === 'prompt' && String(d.body.text ?? '').includes('Follow up from iPhone')),
      ).toBe(true);
      // Zero legacy REST /api/* calls leaked from pure Swarm session!
      expect(legacyRestCalls).toEqual([]);
    } finally {
      bridgeServer.close();
      rmSync(temp, { recursive: true, force: true });
      await rig.close();
    }
  }, 90_000);

  test('real NSH Headless: existing legacy connection never mixes or calls /api/hosts in Swarm mode; disconnect keeps same-account cache + explicit offline; revocation purges and stays off legacy pairing', async () => {
    const rig = await startRealSwarmNamedServiceRig();
    const legacyRestPaths: string[] = [];
    let swarmMode: 'online' | 'offline_same_account' | 'revoked' = 'online';

    const statusForMode = (): SwarmStatus => {
      if (swarmMode === 'online') return rig.currentStatus();
      if (swarmMode === 'offline_same_account') {
        return {
          available: true,
          connected: false,
          accountState: 'active',
          issuerId: rig.idPhone.issuerId,
          accountId: rig.idPhone.accountId,
          networkId: rig.idPhone.networkId,
          deviceId: rig.idPhone.deviceId,
          instanceId: rig.idPhone.instanceId,
          devices: [],
          reason: 'network_offline',
          vpnFree: true,
        };
      }
      return {
        available: true,
        connected: false,
        accountState: 'revoked',
        devices: [],
        reason: 'revoked',
        vpnFree: true,
      };
    };

    const bridgeServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const cors = {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
      };
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      if (url.pathname === '/bridge/status') {
        res.writeHead(200, { 'content-type': 'application/json', ...cors });
        res.end(JSON.stringify(statusForMode()));
        return;
      }
      if (url.pathname === '/bridge/set-mode' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { mode: typeof swarmMode };
        swarmMode = parsed.mode;
        res.writeHead(200, { 'content-type': 'application/json', ...cors });
        res.end(JSON.stringify(statusForMode()));
        return;
      }
      if (url.pathname === '/bridge/routes') {
        const svc = url.searchParams.get('service') ?? 'catalog';
        res.writeHead(200, { 'content-type': 'application/json', ...cors });
        res.end(JSON.stringify({ routes: swarmMode === 'online' ? rig.currentRoutes(svc) : [] }));
        return;
      }
      if (url.pathname === '/bridge/request' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          service: string;
          deviceId: string;
          instanceId: string;
          method: string;
          requestPath: string;
          body?: unknown;
        };
        if (swarmMode !== 'online') {
          res.writeHead(200, { 'content-type': 'application/json', ...cors });
          res.end(JSON.stringify({ status: swarmMode === 'revoked' ? 403 : 503, headers: {}, body: { error: { code: swarmMode } } }));
          return;
        }
        const response = await rig.dispatchNamedService(
          input.service,
          input.deviceId,
          input.instanceId,
          input.method,
          input.requestPath,
          input.body,
        );
        const raw = await response.text();
        res.writeHead(200, { 'content-type': 'application/json', ...cors });
        res.end(JSON.stringify({ status: response.status, headers: Object.fromEntries(response.headers.entries()), body: raw ? JSON.parse(raw) : {} }));
        return;
      }
      if (url.pathname === '/bridge/stream' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'text/event-stream', ...cors });
        res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        return;
      }
      if (url.pathname === '/bridge/legacy-hit' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { path?: string };
        legacyRestPaths.push(String(parsed.path ?? ''));
        res.writeHead(200, { 'content-type': 'application/json', ...cors });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, cors);
      res.end();
    });

    await new Promise<void>(resolve => bridgeServer.listen(0, '127.0.0.1', resolve));
    const bridgePort = (bridgeServer.address() as { port: number }).port;
    const bridgeUrl = `http://127.0.0.1:${bridgePort}`;

    const temp = mkdtempSync(path.join(tmpdir(), 'yuri-nsh-mobile-swarm-isolation-'));
    const appDir = stageIsolatedNshRoot(nshRoot, temp);
    const hostPath = path.join(appDir, 'mobile-swarm-iso-host.js');
    const entryPath = path.join(appDir, 'mobile-swarm-iso-entry.tsx');

    try {
      const baseManifest = JSON.parse(readFileSync(path.join(nshRoot, 'nsh.json'), 'utf8')) as {
        capabilities?: { host?: string[]; network?: { http?: Array<Record<string, unknown>> }; [k: string]: unknown };
        [k: string]: unknown;
      };
      writeFileSync(
        path.join(appDir, 'nsh.json'),
        JSON.stringify(
          {
            ...baseManifest,
            web: { host: './mobile-swarm-iso-host.js' },
            capabilities: {
              ...(baseManifest.capabilities ?? {}),
              host: [...(baseManifest.capabilities?.host ?? []), 'test.setMode'],
              network: {
                http: [
                  ...(baseManifest.capabilities?.network?.http ?? []),
                  { host: '127.0.0.1', schemes: ['http'], methods: ['GET', 'POST', 'PUT', 'DELETE'] },
                ],
              },
            },
          },
          null,
          2,
        ),
      );

      writeFileSync(
        hostPath,
        `
        export function createHost(player) {
          const base = ${JSON.stringify(bridgeUrl)};
          const legacyScope = { hostID: 'legacy-host-1', lease: 'legacy-lease-1' };
          return {
            async call(name, input) {
              if (name === 'connection.list') {
                return {
                  selected: 'legacy-host-1',
                  runtimeScope: legacyScope,
                  connections: [
                    { id: 'legacy-host-1', label: 'Old Paired Mac', url: 'https://legacy.example.invalid', authorizationID: 'legacy-auth-1', lastUsedAt: 10 },
                  ],
                };
              }
              if (name === 'authorization.cache.ready') return { owner: 'iso', tickets: [] };
              if (name === 'authorization.cache.list') return [];
              if (name === 'appearance.reset') return { revision: 1 };
              if (name === 'appearance.apply') return { uiFontFamily: 'system-ui', monoFontFamily: 'monospace', assistantFontFamilies: { light: 'system-ui', dark: 'system-ui' }, unsupportedFonts: [] };
              if (name === 'swarm.status') {
                const res = await fetch(base + '/bridge/status');
                return await res.json();
              }
              if (name === 'swarm.network.state') {
                return { online: true, transportType: 'wifi', lanAllowed: true, relayAllowed: true, offlineDirectAllowed: false, externalVpnActive: false };
              }
              if (name === 'swarm.watch') {
                const svc = String((input && input.service) || 'catalog');
                const res = await fetch(base + '/bridge/routes?service=' + encodeURIComponent(svc));
                return await res.json();
              }
              if (name === 'swarm.request') {
                const res = await fetch(base + '/bridge/request', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(input || {}),
                });
                return await res.json();
              }
              if (name === 'swarm.stream.open') {
                player.hostEvent('swarm.stream.event', { streamId: String((input && input.streamId) || ''), ready: true });
                return { ok: true };
              }
              if (name === 'swarm.stream.close') return { ok: true };
              if (name === 'test.setMode') {
                const res = await fetch(base + '/bridge/set-mode', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ mode: input.mode }),
                });
                const next = await res.json();
                player.hostEvent('swarm.status.changed', next);
                return next;
              }
              if (name === 'runtime.request') {
                await fetch(base + '/bridge/legacy-hit', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ path: (input && input.path) || '' }),
                });
                if (input && input.path === '/api/hosts') {
                  return {
                    status: 200,
                    body: {
                      hubId: 'legacy-hub',
                      hosts: [{ id: 'old-hub-host', name: 'Old Hub Host', state: 'connected', available: true, source: 'relay', instanceId: 'old-inst' }],
                      projects: [{ id: 'old-hub-proj', hostId: 'old-hub-host', remoteProjectId: 'old-hub-proj', path: '/old/hub', label: 'Legacy Hub Project' }],
                    },
                  };
                }
                return { status: 200, body: {} };
              }
              return {};
            },
          };
        }
        `,
      );

      writeFileSync(
        entryPath,
        `
        import { effect, host, mount, signal, Text, View } from 'nsh';
        import { Button, NavStack } from 'nsh/base';
        import { app, refreshSwarmStatus, startMobileSwarmRuntime, swarmStatus } from './state';
        import { ProjectsHome } from './projects';
        import { Chat } from './chat-page';
        import { nav, openChat } from './app-navigation';
        import type { ChatTarget } from './model';
        import { isMobileSwarmSelected, resolveMobileHomeShellKeys, resolveMobileHomeSurfacePhase } from './mobile-swarm-home';
        import { language } from './i18n';

        function IsolationApp() {
          language.set('en');
          // Pre-populate an existing legacy paired connection & legacy local project to prove zero mixing!
          const legacyConn = { id: 'legacy-host-1', label: 'Old Paired Mac', url: 'https://legacy.example.invalid', authorizationID: 'legacy-auth-1' };
          app.connections.set([legacyConn]);
          app.connection.set(legacyConn);
          app.online.set(true);
          app.runtimeScope.set({ hostID: 'legacy-host-1', lease: 'legacy-lease-1' });
          app.projects.set([{ id: 'legacy-local-1', name: 'Legacy Paired Project', path: '/legacy/paired' }]);

          const wasSwarm = signal(false);
          const phaseSig = signal('boot');
          const shellKeySig = signal('none');
          const viewSig = signal<'home' | 'chat'>('home');
          const activeTarget = signal<ChatTarget | null>(null);

          startMobileSwarmRuntime();

          effect(() => {
            const st = swarmStatus();
            if (isMobileSwarmSelected(st)) wasSwarm.set(true);
            const phase = resolveMobileHomeSurfacePhase({
              connectionsReady: true,
              connections: app.connections(),
              connection: app.connection(),
              online: app.online(),
              authExpired: false,
              relayAuthFailed: false,
              everConnectedForHost: true,
              recoveryElapsed: false,
              swarmStatus: st,
              previousSwarmSelected: wasSwarm(),
            });
            const keys = resolveMobileHomeShellKeys(app.connection(), st, { previousSwarmSelected: wasSwarm() });
            phaseSig.set(phase.phase);
            shellKeySig.set(keys[0] ?? 'none');
          });

          const switchMode = (mode: string) => {
            void host.call('test.setMode', { mode }).then(() => refreshSwarmStatus());
          };

          return (
            <View class="flex-1 bg-background">
              <View testID="iso-phase"><Text>{phaseSig()}</Text></View>
              <View testID="iso-shell-key"><Text>{shellKeySig()}</Text></View>
              <Button testID="iso-back-home" onPress={() => viewSig.set('home')}><Text>Home</Text></Button>
              <Button testID="iso-go-offline" onPress={() => switchMode('offline_same_account')}><Text>Go Offline</Text></Button>
              <Button testID="iso-go-revoked" onPress={() => switchMode('revoked')}><Text>Go Revoked</Text></Button>
              <View class="flex-1">
                <If when={phaseSig() === 'connected'}>
                  <View class="flex-1" style={{ display: viewSig() === 'home' ? 'flex' : 'none' }}>
                    <ProjectsHome
                      active={viewSig() === 'home'}
                      visible={viewSig() === 'home'}
                      onOpenChat={() => {}}
                      onOpenProject={() => {}}
                      onOpenFiles={() => {}}
                      onOpenChanges={() => {}}
                      onAddProject={() => {}}
                      onEditProject={() => {}}
                      onOpenRemoteSession={(target, remoteProject) => {
                        const next: ChatTarget = {
                          kind: 'session',
                          id: target.sessionId,
                          title: target.title,
                          directory: target.directory,
                          remote: {
                            hubId: target.hubId,
                            hostId: target.hostId,
                            instanceId: target.instanceId,
                            ...(target.scopeGeneration ? { scopeGeneration: target.scopeGeneration } : {}),
                          },
                          ...(remoteProject ? { remoteProject } : {}),
                        };
                        activeTarget.set(next);
                        viewSig.set('chat');
                        openChat(next);
                      }}
                    />
                  </View>
                </If>
                <If when={phaseSig() === 'connected' && viewSig() === 'chat' && !!activeTarget()}>
                  {() => {
                    const target = activeTarget()!;
                    const top = nav.routes().at(-1);
                    const route = top && top.kind === 'chat' ? top : { kind: 'chat' as const, target };
                    return (
                      <NavStack state={nav} class="flex-1">{() => (
                        <Chat route={route} target={target} />
                      )}</NavStack>
                    );
                  }}
                </If>
              </View>
            </View>
          );
        }

        mount(() => <IsolationApp />);
        `,
      );

      const shotDir = process.env.YURI_SWARM_UI_SCREENSHOT_DIR || '';
      const snap = (name: string) =>
        shotDir ? `    await app.screenshot(${JSON.stringify(path.join(shotDir, name))});` : '';
      const driverPath = path.join(appDir, 'mobile-swarm-isolation.test.tsx');
      writeFileSync(
        driverPath,
        [
          'import { expect, open, test } from "nsh/test";',
          'test("mobile swarm isolation from legacy connection", async () => {',
          '  const app = await open("mobile-swarm-iso-entry.tsx");',
          '  try {',
          '    await app.waitFor("id:iso-phase >> text:connected");',
          '    await app.waitFor("id:iso-shell-key >> text:swarm:iss-y3:acc-y3:net-y3:yuri:dev-phone:inst-phone");',
          '    await app.waitFor("text:Yuri Mobile Repo");',
          '    await app.waitFor("text:Mobile Swarm Task");',
          '    // Online Swarm project card stays clean: shows source device without redundant Online label or top banner',
          '    expect(app.shows("id:projects-swarm-offline")).toBe(false);',
          '    expect(app.texts().some(t => t.includes("Mac Studio · Online"))).toBe(false);',
          '    // Must NOT mix legacy local project or legacy /api/hosts project!',
          '    expect(app.texts().some(t => t.includes("Legacy Paired Project"))).toBe(false);',
          '    expect(app.texts().some(t => t.includes("Legacy Hub Project"))).toBe(false);',
          '',
          '    // Open Swarm chat while online, then go offline -> preserves transcript & shows concise offline read-only bar (no subagent copy, no settings button)',
          `    await app.press(${JSON.stringify(`id:projects-remote-session-swarm:dev-mac:proj-mobile-swarm-${rig.macSid}`)});`,
          '    await app.waitFor("text:Hello from Mac Studio");',
          '    await app.press("id:iso-go-offline");',
          '    await app.waitFor("id:read-only-prompt-banner");',
          '    expect(app.shows("text:Hello from Mac Studio")).toBe(true);',
          '    expect(app.shows("id:read-only-prompt-open-settings")).toBe(false);',
          '    expect(app.texts().some(t => t.includes("Subagent") || t.includes("子 Agent"))).toBe(false);',
          '    expect(app.texts().some(t => t.includes("Syncing messages"))).toBe(false);',
          '    expect(app.texts().some(t => t.includes("Mac Studio/Yuri Mobile Repo"))).toBe(true);',
          '    expect(app.shows("id:read-only-prompt-banner >> text:Offline")).toBe(true);',
          snap('offline-chat-phone.png'),
          '',
          '    // Return to ProjectsHome while still offline -> keep cache, mark offline only next to source device (no duplicate top banner, no Machine unavailable), never fall back to legacy!',
          '    await app.press("id:iso-back-home");',
          '    await app.waitUntil(() => app.texts().some(t => t.includes("Mac Studio · Offline")));',
          '    expect(app.shows("id:projects-swarm-offline")).toBe(false);',
          '    expect(app.texts().some(t => t.includes("Machine unavailable"))).toBe(false);',
          '    await app.waitFor("id:iso-phase >> text:connected");',
          '    await app.waitFor("id:iso-shell-key >> text:swarm:iss-y3:acc-y3:net-y3:yuri:dev-phone:inst-phone");',
          '    await app.waitFor("text:Yuri Mobile Repo");',
          '    expect(app.texts().some(t => t.includes("Legacy Paired Project"))).toBe(false);',
          snap('offline-phone.png'),
          '',
          '    // Revocation -> purge Swarm catalog and move to welcome (NEVER silently fall back to legacy connection!)',
          '    await app.press("id:iso-go-revoked");',
          '    await app.waitFor("id:iso-phase >> text:welcome");',
          '    await app.waitFor("id:iso-shell-key >> text:none");',
          '    expect(app.texts().some(t => t.includes("Yuri Mobile Repo"))).toBe(false);',
          '    expect(app.texts().some(t => t.includes("Legacy Paired Project"))).toBe(false);',
          '  } finally {',
          '    app.dispose();',
          '  }',
          '});',
        ].join('\n'),
      );

      const result = await runNshTestAsync(['test', driverPath, '--target', 'web'], '', 60_000, appDir);
      if (result.status !== 0) {
        throw new Error(`nsh headless isolation test failed (exit ${result.status}):\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
      }
      expect(result.status).toBe(0);
      // Zero calls to legacy /api/hosts or legacy session-index while in Swarm mode!
      expect(legacyRestPaths.filter(p => p.startsWith('/api/hosts'))).toEqual([]);
      expect(legacyRestPaths.filter(p => p.startsWith('/api/yuri/session-index'))).toEqual([]);
    } finally {
      bridgeServer.close();
      rmSync(temp, { recursive: true, force: true });
      await rig.close();
    }
  }, 90_000);
});
