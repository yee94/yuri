import crypto from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { Handler, Identity, Mutation, Network, Offer, Replica } from '../contracts.ts';
import { createCatalog } from './index.ts';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function makeTempDir(prefix = 'yuri-swarm-xnode-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeIdentity(overrides: Partial<Identity> = {}): Identity {
  return {
    issuerId: 'tandem.example',
    accountId: 'acc-alice',
    networkId: 'net-main',
    appId: 'app.yuri',
    deviceId: 'dev-a',
    instanceId: 'inst-a',
    ...overrides,
  };
}

class SharedReplica implements Replica {
  private readonly store = new Map<string, Map<string, (string | null)[]>>();
  private readonly vectors = new Map<string, Record<string, number>>();
  private readonly listeners = new Set<(scope: string, keys: readonly string[]) => void>();

  constructor(private readonly actorId: string) {}

  get(scope: string, key: string): readonly (string | null)[] {
    return this.store.get(scope)?.get(key) ?? [];
  }

  *scan(scope: string, prefix: string): Iterable<[string, readonly (string | null)[]]> {
    const bucket = this.store.get(scope);
    if (!bucket) return;
    for (const [key, values] of bucket.entries()) {
      if (key.startsWith(prefix)) yield [key, values];
    }
  }

  async write(scope: string, changes: readonly Mutation[]): Promise<void> {
    let bucket = this.store.get(scope);
    if (!bucket) {
      bucket = new Map();
      this.store.set(scope, bucket);
    }
    const vec = this.vectors.get(scope) ?? {};
    const keys: string[] = [];
    for (const change of changes) {
      bucket.set(change.key, [change.value]);
      keys.push(change.key);
      vec[this.actorId] = (vec[this.actorId] ?? 0) + 1;
    }
    this.vectors.set(scope, vec);
    for (const listener of this.listeners) listener(scope, keys);
  }

  vector(scope: string): Record<string, number> {
    return { ...(this.vectors.get(scope) ?? {}) };
  }

  subscribe(listener: (scope: string, keys: readonly string[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

class MeshNetwork implements Network {
  readonly published = new Map<string, { offer: Offer; handler: Handler }>();

  constructor(
    readonly self: Identity,
    private readonly peers: MeshNetwork[],
  ) {
    this.peers.push(this);
  }

  list(service: string): readonly Offer[] {
    const out: Offer[] = [];
    for (const peer of this.peers) {
      const entry = peer.published.get(service);
      if (entry) out.push(entry.offer);
    }
    return out;
  }

  publish(service: string, metadata: Record<string, unknown>, handler: Handler): () => void {
    const offer: Offer = {
      id: `offer:${this.self.instanceId}:${service}`,
      service,
      instanceId: this.self.instanceId,
      deviceId: this.self.deviceId,
      revision: '1',
      expiresAt: Date.now() + 60_000,
      metadata,
    };
    this.published.set(service, { offer, handler });
    return () => {
      if (this.published.get(service)?.handler === handler) {
        this.published.delete(service);
      }
    };
  }

  async request(eligible: readonly Offer[], request: Request): Promise<Response> {
    const target = eligible[0];
    if (!target) return Response.json({ error: 'no_offers' }, { status: 503 });
    const peer = this.peers.find((p) => p.self.instanceId === target.instanceId);
    const entry = peer?.published.get(target.service);
    if (!entry) return Response.json({ error: 'unavailable' }, { status: 503 });
    return entry.handler(request, { principal: this.self, signal: request.signal });
  }
}

function jsonReq(pathname: string, body?: unknown, method = 'POST'): Request {
  return new Request(`http://yuri.internal${pathname}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('Cross-node non-local writer routing (watch, command, receipt, create, attachment) and strict no-3rd-hop', () => {
  it('routes watch, command, receipt, create, and attachment single-hop from C to writer B, and strictly blocks 3rd hop A -> C -> B', async () => {
    const idA = makeIdentity({ deviceId: 'dev-a', instanceId: 'inst-a' });
    const idB = makeIdentity({ deviceId: 'dev-b', instanceId: 'inst-b' });
    const idC = makeIdentity({ deviceId: 'dev-c', instanceId: 'inst-c' });
    const peers: MeshNetwork[] = [];
    const replica = new SharedReplica('mesh');

    const netA = new MeshNetwork(idA, peers);
    const netB = new MeshNetwork(idB, peers);
    const netC = new MeshNetwork(idC, peers);

    const emitted: { fn: ((ev: { seq: number; type: string; timestamp: number; properties?: Record<string, unknown> }) => void) | null } = {
      fn: null,
    };
    const bCommands: Array<{ kind: string; nativeSessionId: string; commandId: string; body: Record<string, unknown> }> = [];
    let createdCounter = 0;

    const catB = createCatalog(
      { network: netB, replica, dataDir: makeTempDir('b-') },
      {
        deviceName: 'Writer B',
        sessionSource: {
          async loadTranscriptPage() {
            return { messages: [{ id: 'm1', text: 'from B' }], next: null, contentRevision: 2, eventCut: 10 };
          },
          subscribeSessionEvents({ onEvent }) {
            emitted.fn = onEvent;
            return { eventCut: 10, earliestSeq: 0, unsubscribe: () => { emitted.fn = null; } };
          },
          async dispatchCommand(input) {
            bCommands.push({
              kind: input.kind,
              nativeSessionId: input.nativeSessionId,
              commandId: input.commandId,
              body: input.body,
            });
            if (input.kind === 'create') {
              createdCounter += 1;
              return {
                status: 'completed',
                result: {
                  data: {
                    id: `ses_created_on_b_${createdCounter}`,
                    directory: input.localDirectory || '/repo/orders',
                    title: String(input.body.title ?? 'Created on B'),
                    time: { created: Date.now(), updated: Date.now() },
                  },
                },
              };
            }
            emitted.fn?.({
              seq: 11,
              type: 'message.updated',
              timestamp: Date.now(),
              properties: { inputId: input.nativeInputId, text: input.body.text },
            });
            return { status: 'accepted', contentRevision: 3, result: { acceptedOn: 'B', inputId: input.nativeInputId } };
          },
        },
      },
    );
    const catC = createCatalog(
      { network: netC, replica, dataDir: makeTempDir('c-') },
      { deviceName: 'Client C' },
    );
    cleanups.push(() => catB.close(), () => catC.close());
    await Promise.all([catB.ready(), catC.ready()]);

    // Seed project on B (replicates to C)
    const projRes = (await (await catB.handle(
      jsonReq('/api/yuri/swarm/catalog/mutate', {
        action: 'registerProject',
        name: 'Orders',
        workspaceRef: '/repo/orders',
      }),
      { principal: idB, signal: new AbortController().signal },
    )).json()) as { data: { project: { projectId: string; locationIds: string[] } } };
    const { projectId, locationIds } = projRes.data.project;

    // 1. C creates a new session on B's project via single-hop routing
    const createRes = await catC.handle(
      jsonReq('/api/yuri/swarm/catalog/session/command', {
        projectId,
        locationId: locationIds[0],
        commandId: 'cmd-create-remote-1',
        kind: 'create',
        body: { title: 'Remote Created Chat' },
      }),
      { principal: idC, signal: new AbortController().signal },
    );
    expect(createRes.status).toBe(200);
    const createBody = (await createRes.json()) as {
      servingInstance: { deviceId: string };
      data: { status: string; sid?: string; session?: { sid: string; writer: { deviceId: string } } };
    };
    expect(createBody.servingInstance.deviceId).toBe('dev-b');
    expect(createBody.data.status).toBe('admitted');
    expect(createBody.data.sid).toBeTruthy();
    const sid = createBody.data.sid!;
    expect(createBody.data.session?.writer.deviceId).toBe('dev-b');

    // 2. C uploads an attachment for sid -> single-hop to B, stored on B with verified SHA-256
    const bytes = new TextEncoder().encode('hello attachment payload for B');
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const attachReq = new Request(
      `http://yuri.internal/api/yuri/swarm/catalog/session/attachment/att_1?sid=${encodeURIComponent(sid)}&storage=temporary`,
      {
        method: 'PUT',
        headers: {
          'content-type': 'text/plain',
          'x-yuri-mime': 'text/plain',
          'x-yuri-filename': encodeURIComponent('note.txt'),
          'x-yuri-content-length': String(bytes.byteLength),
          'x-yuri-sha256': sha256,
        },
        body: bytes,
      },
    );
    const attachRes = await catC.handle(attachReq, { principal: idC, signal: new AbortController().signal });
    expect(attachRes.status).toBe(200);
    const attachBody = (await attachRes.json()) as {
      servingInstance: { deviceId: string };
      data: { success: boolean; path: string; sha256: string; size: number; mime: string };
    };
    expect(attachBody.servingInstance.deviceId).toBe('dev-b');
    expect(attachBody.data.success).toBe(true);
    expect(attachBody.data.sha256).toBe(sha256);
    expect(attachBody.data.size).toBe(bytes.byteLength);
    expect(await readFile(attachBody.data.path, 'utf8')).toBe('hello attachment payload for B');
    cleanups.push(() => rm(attachBody.data.path, { force: true }));

    // 3. C watches sid -> single-hop SSE stream from B
    const watchAbort = new AbortController();
    const watchRes = await catC.handle(
      jsonReq(`/api/yuri/swarm/catalog/session/watch?sid=${encodeURIComponent(sid)}&writerEpoch=1&afterEvent=10`, undefined, 'GET'),
      { principal: idC, signal: watchAbort.signal },
    );
    expect(watchRes.status).toBe(200);
    expect(watchRes.headers.get('content-type')).toContain('text/event-stream');
    const reader = watchRes.body!.getReader();
    const decoder = new TextDecoder();
    const readyText = decoder.decode((await reader.read()).value);
    expect(readyText).toContain('event: ready');

    // 4. C sends prompt command for sid -> single-hop to B, triggers live SSE event back on C!
    const cmdRes = await catC.handle(
      jsonReq('/api/yuri/swarm/catalog/session/command', {
        sid,
        commandId: 'cmd-prompt-remote-1',
        writerEpoch: 1,
        kind: 'prompt',
        body: { text: 'run cross-node', files: [{ uri: `file://${attachBody.data.path}`, name: 'note.txt' }] },
      }),
      { principal: idC, signal: new AbortController().signal },
    );
    expect(cmdRes.status).toBe(200);
    const cmdBody = (await cmdRes.json()) as { servingInstance: { deviceId: string }; data: { status: string } };
    expect(cmdBody.servingInstance.deviceId).toBe('dev-b');
    expect(cmdBody.data.status).toBe('admitted');

    const liveEventText = decoder.decode((await reader.read()).value);
    expect(liveEventText).toContain('event: session_event');
    expect(liveEventText).toContain('run cross-node');
    watchAbort.abort();

    // 5. C queries receipt for sid + commandId -> single-hop to B
    const recRes = await catC.handle(
      jsonReq('/api/yuri/swarm/catalog/session/receipt', { sid, commandId: 'cmd-prompt-remote-1' }),
      { principal: idC, signal: new AbortController().signal },
    );
    expect(recRes.status).toBe(200);
    const recBody = (await recRes.json()) as { servingInstance: { deviceId: string }; data: { status: string } };
    expect(recBody.servingInstance.deviceId).toBe('dev-b');
    expect(recBody.data.status).toBe('accepted');

    // Also project-level createId receipt routes single-hop to B
    const createRecRes = await catC.handle(
      jsonReq('/api/yuri/swarm/catalog/session/receipt', {
        projectId,
        locationId: locationIds[0],
        createId: 'cmd-create-remote-1',
      }),
      { principal: idC, signal: new AbortController().signal },
    );
    expect(createRecRes.status).toBe(200);
    const createRecBody = (await createRecRes.json()) as { servingInstance: { deviceId: string }; data: { status: string } };
    expect(createRecBody.servingInstance.deviceId).toBe('dev-b');
    expect(createRecBody.data.status).toBe('completed');

    // 6. STRICT NO-3RD-HOP: A calls C's published 'session' service targeting B's sid/project -> C MUST reject (409), NEVER forward to B!
    const offerC = netA.list('session').filter((o) => o.instanceId === 'inst-c');
    expect(offerC.length).toBe(1);
    const bCountBefore = bCommands.length;

    const hop3Watch = await netA.request(offerC, jsonReq('/watch', { sid, writerEpoch: 1 }));
    expect(hop3Watch.status).toBe(409);

    const hop3Cmd = await netA.request(
      offerC,
      jsonReq('/command', { sid, commandId: 'cmd-hop3', writerEpoch: 1, kind: 'prompt', body: { text: 'no 3rd hop' } }),
    );
    expect(hop3Cmd.status).toBe(409);

    const hop3Create = await netA.request(
      offerC,
      jsonReq('/command', {
        projectId,
        locationId: locationIds[0],
        commandId: 'cmd-hop3-create',
        kind: 'create',
        body: { title: 'no 3rd hop create' },
      }),
    );
    expect(hop3Create.status).toBe(409);

    const hop3Attach = await netA.request(
      offerC,
      new Request(`http://yuri.internal/attachment/att_hop3?sid=${encodeURIComponent(sid)}&storage=temporary`, {
        method: 'PUT',
        headers: {
          'content-type': 'text/plain',
          'x-yuri-content-length': String(bytes.byteLength),
          'x-yuri-sha256': sha256,
        },
        body: bytes,
      }),
    );
    expect(hop3Attach.status).toBe(409);

    // Confirm B received ZERO requests from A's 3rd-hop attempts
    expect(bCommands.length).toBe(bCountBefore);

    // 7. Service allowlist: published 'catalog' service MUST NOT accept /session/attachment or /attachment
    const catalogOfferB = netC.list('catalog').filter((o) => o.instanceId === 'inst-b');
    const badAttachViaCatalog = await netC.request(
      catalogOfferB,
      new Request(`http://yuri.internal/attachment/att_bad?sid=${encodeURIComponent(sid)}`, {
        method: 'PUT',
        headers: { 'x-yuri-content-length': '1', 'x-yuri-sha256': sha256 },
        body: 'x',
      }),
    );
    expect([403, 405]).toContain(badAttachViaCatalog.status);
  });
});

// Real two-gateway + real Tandem + real Folio end-to-end acceptance (mirrors scripts/swarm-acceptance.ts)
const TANDEM_SDK_PATH = process.env.YURI_TANDEM_SDK_PATH ?? '';
const TANDEM_NATIVE_LIB = process.env.YURI_TANDEM_NATIVE_LIB ?? '';
const FOLIO_SDK_PATH = process.env.YURI_FOLIO_SDK_PATH ?? '';
const FOLIO_LIB_PATH = process.env.YURI_FOLIO_LIB_PATH ?? '';

const hasRealSdks = Boolean(
  TANDEM_SDK_PATH &&
  TANDEM_NATIVE_LIB &&
  FOLIO_SDK_PATH &&
  FOLIO_LIB_PATH &&
  fs.existsSync(TANDEM_SDK_PATH) &&
  fs.existsSync(TANDEM_NATIVE_LIB) &&
  fs.existsSync(FOLIO_SDK_PATH) &&
  fs.existsSync(FOLIO_LIB_PATH),
);

describe.skipIf(!hasRealSdks)('Real two-gateway + Tandem + Folio cross-node session acceptance', () => {
  it('completes create, attachment upload, watch SSE, prompt command, open, receipt, and revocation across two real startGatewayServer nodes over Tandem', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'swarm-cat-2gw-'));
    const envBackup: Record<string, string | undefined> = {};
    const envOverrides: Record<string, string> = {
      HOME: root,
      XDG_CONFIG_HOME: path.join(root, 'config'),
      XDG_STATE_HOME: path.join(root, 'state'),
      XDG_DATA_HOME: path.join(root, 'data'),
      YURI_DISABLE_LEGACY_MIGRATION: '1',
      YURI_TANDEM_SDK_PATH: TANDEM_SDK_PATH,
      YURI_TANDEM_NATIVE_LIB: TANDEM_NATIVE_LIB,
      TANDEM_SDK_LIB_PATH: TANDEM_NATIVE_LIB,
      YURI_FOLIO_SDK_PATH: FOLIO_SDK_PATH,
      YURI_FOLIO_LIB_PATH: FOLIO_LIB_PATH,
    };
    for (const [k, v] of Object.entries(envOverrides)) {
      envBackup[k] = process.env[k];
      process.env[k] = v;
    }
    cleanups.push(async () => {
      for (const [k, prev] of Object.entries(envBackup)) {
        if (prev === undefined) delete process.env[k];
        else process.env[k] = prev;
      }
      await rm(root, { recursive: true, force: true });
    });

    const { TandemDirectoryServer } = (await import(pathToFileURL(path.resolve(TANDEM_SDK_PATH)).href)) as {
      TandemDirectoryServer: {
        start(opts: { allowSelfRegistration?: boolean; host: string; port: number; dataDir: string; nativeLibPath: string }): Promise<{
          directoryUrl: string;
          relayUrl: string;
          issuerId: string;
          stop?: () => Promise<void>;
          close?: () => Promise<void>;
        }>;
      };
    };
    const authority = await TandemDirectoryServer.start({ allowSelfRegistration: true,
      host: '127.0.0.1',
      port: 0,
      dataDir: path.join(root, 'authority'),
      nativeLibPath: TANDEM_NATIVE_LIB,
    });
    cleanups.push(async () => {
      await (authority.stop ?? authority.close)?.call(authority);
    });
    for (const [k, v] of Object.entries({
      YURI_TANDEM_DIRECTORY_URL: authority.directoryUrl,
      YURI_TANDEM_RELAY_URL: authority.relayUrl,
      YURI_TANDEM_ISSUER_ID: authority.issuerId,
    })) {
      envBackup[k] = process.env[k];
      process.env[k] = v;
    }

    const { startGatewayServer } = await import('../../../server.ts');

    const openGateway = async (name: string) => {
      const workspaceDir = path.join(root, `ws-${name}`);
      fs.mkdirSync(workspaceDir, { recursive: true });
      const gw = await startGatewayServer({
        host: '127.0.0.1',
        port: 0,
        runtime: 'test',
        dataDir: path.join(root, name),
        attachSignals: false,
        opencodeMode: 'builtin',
        opencodeWorkspaceDir: workspaceDir,
        messageQueueDispatchIntervalMs: 0,
      });
      cleanups.push(() => gw.stop());
      const token = await gw.ensureDesktopLocalClientToken();
      const baseUrl = `http://127.0.0.1:${gw.getPort()}`;

      const call = async <T = Record<string, unknown>>(routePath: string, input?: unknown, expected?: number) => {
        const endpoint = routePath.startsWith('/api/') ? routePath : `/api/yuri/swarm/${routePath}`;
        const method =
          input === undefined
            ? 'GET'
            : routePath === 'permissions'
              ? 'PATCH'
              : routePath === 'sync/policy'
                ? 'PUT'
                : 'POST';
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(input !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          ...(input !== undefined ? { body: JSON.stringify(input) } : {}),
        });
        if (expected !== undefined) {
          expect(res.status, `${name} ${method} ${endpoint}`).toBe(expected);
        }
        return { status: res.status, body: (await res.json()) as T };
      };

      return { gw, token, baseUrl, workspaceDir, call };
    };

    const gwB = await openGateway('B');
    const gwC = await openGateway('C');

    // Register B and join/approve C over real Tandem
    const accountId = `cat-qa-${crypto.randomUUID()}`;
    const regB = (
      await gwB.call<{ networkId: string }>('account/register', { accountId, displayName: 'Gateway B' }, 200)
    ).body;
    const statusB = (
      await gwB.call<{ workspaceReady: boolean; membershipEpoch: number; self: { deviceId: string } }>('status', undefined, 200)
    ).body;
    expect(statusB.workspaceReady).toBe(true);

    const joinC = (
      await gwC.call<{ joinRequest: { requestId: string } }>(
        'account/signIn',
        { accountId, networkId: regB.networkId, displayName: 'Gateway C' },
        200,
      )
    ).body;
    const reqId = joinC.joinRequest.requestId;
    await gwB.call('account/approve', { joinRequestId: reqId, expectedEpoch: statusB.membershipEpoch }, 200);
    await gwC.call('account/claimDecision', { joinRequestId: reqId }, 200);
    const statusC = (
      await gwC.call<{ workspaceReady: boolean; self: { deviceId: string } }>('status', undefined, 200)
    ).body;
    expect(statusC.workspaceReady).toBe(true);

    // Phase 1: Grant ONLY folio + catalog (NO 'session' service yet!)
    await gwB.call('permissions', {
      deviceId: statusC.self.deviceId,
      access: 'off',
      allowedServices: ['folio', 'catalog'],
      expectedRevision: 0,
    }, 200);
    await gwC.call('permissions', {
      deviceId: statusB.self.deviceId,
      access: 'off',
      allowedServices: ['folio', 'catalog'],
      expectedRevision: 0,
    }, 200);

    // Register a real project on B
    const regProj = (
      await gwB.call<{ data: { project: { projectId: string }; location: { locationId: string } } }>('catalog/mutate', {
        action: 'registerProject',
        name: 'Orders Real',
        workspaceRef: gwB.workspaceDir,
      }, 200)
    ).body;
    const projectId = regProj.data.project.projectId;
    const locationId = regProj.data.location.locationId;

    // Wait for B -> C catalog project replication over real Folio + Tandem
    await gwB.call('sync/trigger', {});
    const deadlineProj = Date.now() + 12_000;
    let cHasProject = false;
    while (Date.now() < deadlineProj) {
      const page = (
        await gwC.call<{ data: { items: Array<{ projectId: string }> } }>('catalog/page', { collection: 'projects', limit: 20 }, 200)
      ).body;
      if (page.data.items.some((p) => p.projectId === projectId)) {
        cHasProject = true;
        break;
      }
      await delay(200);
    }
    expect(cHasProject).toBe(true);

    // Without 'session' permission, C trying to create session on B MUST get 403!
    const deniedCreate = await gwC.call('catalog/session/command', {
      projectId,
      locationId,
      commandId: 'cmd-denied-before-session-grant',
      kind: 'create',
      body: { title: 'Should Be 403' },
    });
    expect(deniedCreate.status).toBe(403);

    // Phase 2: Grant 'session' service on B for C
    await gwB.call('permissions', {
      deviceId: statusC.self.deviceId,
      access: 'off',
      allowedServices: ['folio', 'catalog', 'session'],
      expectedRevision: 1,
    }, 200);

    // 1. C creates a real OpenCode builtin session on B over Tandem!
    const createOk = await gwC.call<{ servingInstance: { deviceId: string }; data: { sid: string } }>('catalog/session/command', {
      projectId,
      locationId,
      commandId: 'cmd-real-create-1',
      kind: 'create',
      body: { title: 'Real Cross-Node Session' },
    }, 200);
    expect(createOk.body.servingInstance.deviceId).toBe(statusB.self.deviceId);
    const sid = createOk.body.data.sid;
    expect(sid).toBeTruthy();

    // 2. C uploads binary attachment to B via PUT /api/yuri/swarm/catalog/session/attachment/:id?sid=...
    const attachBytes = new TextEncoder().encode('real tandem binary attachment bytes');
    const attachSha = crypto.createHash('sha256').update(attachBytes).digest('hex');
    const putRes = await fetch(
      `${gwC.baseUrl}/api/yuri/swarm/catalog/session/attachment/att_real_1?sid=${encodeURIComponent(sid)}&storage=temporary`,
      {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${gwC.token}`,
          'content-type': 'text/plain',
          'x-yuri-mime': 'text/plain',
          'x-yuri-filename': encodeURIComponent('spec.txt'),
          'x-yuri-content-length': String(attachBytes.byteLength),
          'x-yuri-sha256': attachSha,
        },
        body: attachBytes,
      },
    );
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as { servingInstance: { deviceId: string }; data: { path: string; sha256: string; size: number } };
    expect(putBody.servingInstance.deviceId).toBe(statusB.self.deviceId);
    expect(putBody.data.sha256).toBe(attachSha);
    expect(await readFile(putBody.data.path, 'utf8')).toBe('real tandem binary attachment bytes');
    cleanups.push(() => rm(putBody.data.path, { force: true }));

    // 3. C opens SSE session/watch stream on B over real Tandem
    const watchCtrl = new AbortController();
    const watchRes = await fetch(
      `${gwC.baseUrl}/api/yuri/swarm/catalog/session/watch?sid=${encodeURIComponent(sid)}&writerEpoch=1`,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${gwC.token}` },
        signal: watchCtrl.signal,
      },
    );
    expect(watchRes.status).toBe(200);
    expect(watchRes.headers.get('content-type')).toContain('text/event-stream');
    const reader = watchRes.body!.getReader();
    const decoder = new TextDecoder();
    const readyFrame = decoder.decode((await reader.read()).value);
    expect(readyFrame).toContain('event: ready');

    // 4. C sends a prompt command to B's real builtin-engine (resume: false avoids needing an external LLM provider)
    const promptCmd = await gwC.call<{ servingInstance: { deviceId: string }; data: { status: string } }>('catalog/session/command', {
      sid,
      commandId: 'cmd-real-prompt-1',
      writerEpoch: 1,
      kind: 'prompt',
      body: {
        text: 'Hello from Gateway C over real Tandem',
        resume: false,
        files: [{ uri: `file://${putBody.data.path}`, name: 'spec.txt', mime: 'text/plain' }],
      },
    }, 200);
    expect(promptCmd.body.servingInstance.deviceId).toBe(statusB.self.deviceId);
    expect(promptCmd.body.data.status).toBe('admitted');

    // Duplicate retry of same commandId returns duplicate without re-running
    const promptDup = await gwC.call<{ data: { status: string } }>('catalog/session/command', {
      sid,
      commandId: 'cmd-real-prompt-1',
      writerEpoch: 1,
      kind: 'prompt',
      body: {
        text: 'Hello from Gateway C over real Tandem',
        resume: false,
        files: [{ uri: `file://${putBody.data.path}`, name: 'spec.txt', mime: 'text/plain' }],
      },
    }, 200);
    expect(promptDup.body.data.status).toBe('duplicate');

    // Watch stream receives live event from B's CanonicalEventBus
    let sawEvent = false;
    const watchDeadline = Date.now() + 5_000;
    while (Date.now() < watchDeadline) {
      const chunk = await Promise.race([
        reader.read(),
        delay(1_000).then(() => ({ done: false, value: undefined })),
      ]);
      if (chunk.value) {
        const text = decoder.decode(chunk.value);
        if (text.includes('event: session_event')) {
          sawEvent = true;
          break;
        }
      }
      if (chunk.done) break;
    }
    expect(sawEvent).toBe(true);
    watchCtrl.abort();

    // 5. C opens transcript page from B and sees the exact real message persisted in B's builtin-engine!
    const opened = await gwC.call<{ servingInstance: { deviceId: string }; data: { readOnly: boolean; page: unknown[] } }>(
      'catalog/session/open',
      { sid },
      200,
    );
    expect(opened.body.servingInstance.deviceId).toBe(statusB.self.deviceId);
    expect(opened.body.data.readOnly).toBe(false);
    expect(JSON.stringify(opened.body.data.page)).toContain('Hello from Gateway C over real Tandem');

    // 6. C queries receipt from B
    const receipt = await gwC.call<{ servingInstance: { deviceId: string }; data: { status: string } }>(
      'catalog/session/receipt',
      { sid, commandId: 'cmd-real-prompt-1' },
      200,
    );
    expect(receipt.body.servingInstance.deviceId).toBe(statusB.self.deviceId);
    expect(receipt.body.data.status).toBe('accepted');

    // 7. Revoke 'session' permission on B -> C immediately receives 403!
    await gwB.call('permissions', {
      deviceId: statusC.self.deviceId,
      access: 'off',
      allowedServices: ['folio', 'catalog'],
      expectedRevision: 2,
    }, 200);
    const afterRevoke = await gwC.call('catalog/session/command', {
      sid,
      commandId: 'cmd-after-revoke',
      writerEpoch: 1,
      kind: 'prompt',
      body: { text: 'must fail after revoke', resume: false },
    });
    expect(afterRevoke.status).toBe(403);
  }, 45_000);
});
