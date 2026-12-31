import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { Caller, Handler, Identity, Network, Offer } from '../contracts.ts';
import {
  FOLIO_CONTRACT_ID,
  FOLIO_SERVICE_NAME,
  FOLIO_STATUS,
  FolioAbiError,
  FolioError,
  SwarmReplica,
  SwarmReplicaLayer,
  createReplica,
  defaultFolioLibraryFilename,
  loadFolioEngine,
  type FolioEngineAdapter,
  type FolioKeyPair,
  type FolioOp,
  type PeerAccessRule,
  type ReplicaAuthConfig,
  type ReplicaInstance,
  type SignedEnvelope,
  type SignedGrant,
} from './index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RELEASE_PLATFORM_KEY = `${
  process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : process.platform
}-${process.arch}`;
const EVIDENCE_FOLIO_ROOT = path.resolve(HERE, '../../../../../../../evidence/folio-release/unpacked');

function resolveReplicaTestLibPath(): string | null {
  if (process.env.YURI_FOLIO_LIB_PATH !== undefined) {
    return process.env.YURI_FOLIO_LIB_PATH && existsSync(process.env.YURI_FOLIO_LIB_PATH)
      ? path.resolve(process.env.YURI_FOLIO_LIB_PATH)
      : null;
  }
  const filename = defaultFolioLibraryFilename();
  const platformKey = `${process.platform}-${process.arch}`;
  const candidates = [
    process.env.FOLIO_LIB_PATH,
    path.resolve(HERE, '../../../../native', platformKey, filename),
    path.resolve(EVIDENCE_FOLIO_ROOT, RELEASE_PLATFORM_KEY, 'lib', filename),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return path.resolve(c);
  }
  return null;
}

const TEST_FOLIO_LIB = resolveReplicaTestLibPath();
const HAS_NATIVE_FOLIO = TEST_FOLIO_LIB !== null;

function makeIdentity(id: string, overrides: Partial<Identity> = {}): Identity {
  return {
    issuerId: overrides.issuerId ?? 'issuer-1',
    accountId: overrides.accountId ?? 'acct-1',
    networkId: overrides.networkId ?? 'net-1',
    appId: overrides.appId ?? 'yuri',
    deviceId: overrides.deviceId ?? `dev-${id}`,
    instanceId: overrides.instanceId ?? `inst-${id}`,
  };
}

interface RecordedWireRequest {
  readonly fromInstanceId: string;
  readonly toInstanceId: string;
  readonly service: string;
  readonly url: string;
  readonly body: string;
}

type RequestInterceptor = (ctx: {
  fromInstanceId: string;
  toInstanceId: string;
  request: Request;
  proceed: () => Promise<Response>;
}) => Promise<Response>;

/**
 * Multi-node in-memory Network bus that dispatches real Request/Response over named services,
 * records every wire transmission (for zero-leak assertions), forwards AbortSignal, and supports
 * partitions and in-flight interception.
 */
class TestSwarmBus {
  private readonly nodes = new Map<
    string,
    {
      identity: Identity;
      services: Map<string, { offer: Offer; handler: Handler }>;
    }
  >();
  private readonly blockedPairs = new Set<string>();
  private offerSeq = 0;
  readonly recorded: RecordedWireRequest[] = [];
  interceptor: RequestInterceptor | null = null;

  createNetwork(identity: Identity): Network {
    const entry = {
      identity,
      services: new Map<string, { offer: Offer; handler: Handler }>(),
    };
    this.nodes.set(identity.instanceId, entry);

    return {
      self: identity,
      list: (service: string): readonly Offer[] => {
        const out: Offer[] = [];
        for (const node of this.nodes.values()) {
          const svc = node.services.get(service);
          if (svc) out.push(svc.offer);
        }
        return out;
      },
      publish: (service: string, metadata: Record<string, unknown>, handler: Handler): (() => void) => {
        this.offerSeq += 1;
        const offer: Offer = {
          id: `offer-${this.offerSeq}`,
          service,
          instanceId: identity.instanceId,
          deviceId: identity.deviceId,
          revision: String(this.offerSeq),
          expiresAt: Date.now() + 600_000,
          metadata,
        };
        entry.services.set(service, { offer, handler });
        return () => {
          const cur = entry.services.get(service);
          if (cur && cur.offer.id === offer.id) {
            entry.services.delete(service);
          }
        };
      },
      request: async (eligible: readonly Offer[], request: Request): Promise<Response> => {
        if (eligible.length === 0) {
          throw new Error('unavailable: no eligible offers');
        }
        const target = eligible[0]!;
        const bodyText = await request.clone().text();
        this.recorded.push({
          fromInstanceId: identity.instanceId,
          toInstanceId: target.instanceId,
          service: target.service,
          url: request.url,
          body: bodyText,
        });

        const proceed = async (): Promise<Response> => {
          if (request.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          if (this.isBlocked(identity.instanceId, target.instanceId)) {
            throw new Error(`network partition: ${identity.instanceId} -> ${target.instanceId}`);
          }
          const targetNode = this.nodes.get(target.instanceId);
          const svc = targetNode?.services.get(target.service);
          if (!svc) {
            throw new Error(`unavailable: offer ${target.id} not published`);
          }
          const controller = new AbortController();
          const onAbort = () => controller.abort(request.signal.reason);
          request.signal.addEventListener('abort', onAbort, { once: true });
          try {
            const caller: Caller = { principal: identity, signal: controller.signal };
            return await svc.handler(request.clone(), caller);
          } finally {
            request.signal.removeEventListener('abort', onAbort);
          }
        };

        if (this.interceptor) {
          return await this.interceptor({
            fromInstanceId: identity.instanceId,
            toInstanceId: target.instanceId,
            request,
            proceed,
          });
        }
        return await proceed();
      },
    };
  }

  disconnect(a: string, b: string): void {
    this.blockedPairs.add(`${a}->${b}`);
    this.blockedPairs.add(`${b}->${a}`);
  }

  reconnect(a: string, b: string): void {
    this.blockedPairs.delete(`${a}->${b}`);
    this.blockedPairs.delete(`${b}->${a}`);
  }

  private isBlocked(from: string, to: string): boolean {
    return this.blockedPairs.has(`${from}->${to}`);
  }
}

interface TestAuthority {
  readonly engine: FolioEngineAdapter;
  readonly issuerKeys: FolioKeyPair;
  mintNodeAuth(params: {
    readonly identity: Identity;
    readonly scopes: readonly string[];
    readonly peerGrants?: readonly PeerAccessRule[];
    readonly policyEpoch?: number;
    readonly operations?: readonly ('read' | 'write' | 'forward' | 'checkpoint')[];
    readonly expiresAt?: number;
    readonly keys?: FolioKeyPair;
  }): { keys: FolioKeyPair; grant: SignedGrant; auth: ReplicaAuthConfig };
}

async function createTestAuthority(): Promise<TestAuthority> {
  const engine = await loadFolioEngine({ folioLibPath: TEST_FOLIO_LIB! });
  const issuerKeys = engine.auth!.generateKeyPair();

  return {
    engine,
    issuerKeys,
    mintNodeAuth(params) {
      const keys = params.keys ?? engine.auth!.generateKeyPair();
      const policyEpoch = params.policyEpoch ?? 1;
      const grant = engine.auth!.issueGrant(
        {
          issuer: params.identity.issuerId,
          tenant: params.identity.accountId,
          app: params.identity.appId,
          space: params.identity.networkId,
          scopes: [...params.scopes],
          actor: keys.actor,
          publicKey: keys.publicKey,
          deviceId: params.identity.deviceId,
          operations: params.operations ?? ['read', 'write', 'forward'],
          policyEpoch,
          expiresAt: params.expiresAt ?? Date.now() + 3_600_000,
        },
        issuerKeys.privateKey,
      );
      const localGrants: Record<string, SignedGrant> = {};
      for (const s of params.scopes) {
        localGrants[s] = engine.auth!.issueGrant(
          {
            issuer: params.identity.issuerId,
            tenant: params.identity.accountId,
            app: params.identity.appId,
            space: params.identity.networkId,
            scopes: [s],
            actor: keys.actor,
            publicKey: keys.publicKey,
            deviceId: params.identity.deviceId,
            operations: params.operations ?? ['read', 'write', 'forward'],
            policyEpoch,
            expiresAt: params.expiresAt ?? Date.now() + 3_600_000,
          },
          issuerKeys.privateKey,
        );
      }
      const auth: ReplicaAuthConfig = {
        policyEpoch,
        trustedIssuers: [issuerKeys.publicKey],
        localPrivateKey: keys.privateKey,
        localGrant: grant,
        localGrants,
        peerGrants: params.peerGrants ?? [],
      };
      return { keys, grant, auth };
    },
  };
}

const tempDirs: string[] = [];
const openReplicas: ReplicaInstance[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openReplicas.length > 0) {
    const r = openReplicas.pop()!;
    await r.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe.skipIf(!HAS_NATIVE_FOLIO)('Swarm Replica — fail-closed startup & FR signing binding enforcement', () => {
  it('rejects malformed auth config, forged localGrant, or adapter without FR signing binding (no silent downgrade)', async () => {
    const authority = await createTestAuthority();
    const bus = new TestSwarmBus();
    const idA = makeIdentity('a');

    // 1. Incomplete/malformed explicit auth config rejected
    await expect(
      createReplica({
        network: bus.createNetwork(idA),
        dataDir: makeTempDir('yuri-yr-badauth-'),
        folioLibPath: TEST_FOLIO_LIB!,
        auth: { policyEpoch: 1, trustedIssuers: [], localPrivateKey: '', localGrant: undefined as unknown as SignedGrant },
      }),
    ).rejects.toThrow(FolioError);

    // 2. Forged/untrusted issuer localGrant rejected
    const evilIssuer = authority.engine.auth!.generateKeyPair();
    const nodeKeys = authority.engine.auth!.generateKeyPair();
    const forgedGrant = authority.engine.auth!.issueGrant(
      {
        issuer: idA.issuerId,
        tenant: idA.accountId,
        app: idA.appId,
        space: idA.networkId,
        scopes: ['catalog'],
        actor: nodeKeys.actor,
        publicKey: nodeKeys.publicKey,
        deviceId: idA.deviceId,
        operations: ['read', 'write'],
        policyEpoch: 1,
        expiresAt: Date.now() + 600_000,
      },
      evilIssuer.privateKey,
    );

    try {
      await createReplica({
        network: bus.createNetwork(idA),
        dataDir: makeTempDir('yuri-yr-forged-'),
        folioLibPath: TEST_FOLIO_LIB!,
        auth: {
          policyEpoch: 1,
          trustedIssuers: [authority.issuerKeys.publicKey],
          localPrivateKey: nodeKeys.privateKey,
          localGrant: forgedGrant,
        },
      });
      expect.unreachable('forged grant must be rejected');
    } catch (err) {
      expect(err).toBeInstanceOf(FolioError);
      expect((err as FolioError).code).toBe(FOLIO_STATUS.ERR_UNAUTHORIZED);
    }

    // 3. Adapter lacking native FR signing binding rejected with FolioAbiError (no silent downgrade)
    const { auth } = authority.mintNodeAuth({ identity: idA, scopes: ['catalog'] });
    const adapterWithoutAuth: FolioEngineAdapter = {
      ...authority.engine,
      info: { ...authority.engine.info, hasNativeAuth: false },
      auth: undefined,
    };
    await expect(
      createReplica({
        network: bus.createNetwork(idA),
        dataDir: makeTempDir('yuri-yr-nosig-'),
        folioAdapter: adapterWithoutAuth,
        auth,
      }),
    ).rejects.toThrow(FolioAbiError);
  });
});

describe.skipIf(!HAS_NATIVE_FOLIO)('Swarm Replica — local contract, SQLite persistence & F2 crash recovery', () => {
  it('supports signed local writes, delete, scan, untrusted keys, scope authorization, and F2 crash recovery', async () => {
    const authority = await createTestAuthority();
    const bus = new TestSwarmBus();
    const idA = makeIdentity('a');
    const dataDir = makeTempDir('yuri-yr-f2-');
    const { keys, auth } = authority.mintNodeAuth({
      identity: idA,
      scopes: ['catalog', 'memory'],
    });

    let failBeforePersist = true;
    let failAfterPersist = false;

    const r1 = await createReplica({
      network: bus.createNetwork(idA),
      dataDir,
      folioLibPath: TEST_FOLIO_LIB!,
      auth,
      syncIntervalMs: 0,
      faultHooks: {
        beforePersist: () => {
          if (failBeforePersist) {
            failBeforePersist = false;
            throw new Error('simulated sqlite failure');
          }
        },
        afterPersistBeforeCommit: () => {
          if (failAfterPersist) {
            failAfterPersist = false;
            throw new Error('simulated post-persist crash');
          }
        },
      },
    });
    openReplicas.push(r1);

    // Unauthorized local scope write rejected before touching Folio/SQLite
    await expect(r1.write('unauthorized-scope', [{ key: 'k', value: 'v' }])).rejects.toThrow(FolioError);
    expect(r1.vector('unauthorized-scope')).toEqual({});

    // F2 breakpoint 1: beforePersist failure -> abort cleanly, no seq gap
    await expect(r1.write('catalog', [{ key: 'k1', value: 'aborted' }])).rejects.toThrow('simulated sqlite failure');
    expect(r1.get('catalog', 'k1')).toEqual([]);
    expect(r1.vector('catalog')).toEqual({});

    await r1.write('catalog', [
      { key: 'k1', value: 'v1' },
      { key: '__proto__', value: 'safe-proto' },
    ]);
    expect(r1.get('catalog', 'k1')).toEqual(['v1']);
    expect(r1.get('catalog', '__proto__')).toEqual(['safe-proto']);
    expect(r1.vector('catalog')[keys.actor]).toBe(2);

    // F2 breakpoint 2: crash after SQLite commit, before folio_commit -> durable state wins & handle rebuilt
    failAfterPersist = true;
    await expect(r1.write('catalog', [{ key: 'k2', value: 'v2' }])).rejects.toThrow('simulated post-persist crash');
    expect(r1.get('catalog', 'k2')).toEqual(['v2']);
    expect(r1.vector('catalog')[keys.actor]).toBe(3);

    await r1.write('catalog', [{ key: 'k1', value: null }]);
    expect(r1.get('catalog', 'k1')).toEqual([null]);
    expect(r1.vector('catalog')[keys.actor]).toBe(4);

    // Restart from same dataDir recovers durable state + signed journal
    await r1.close();
    const r2 = await createReplica({
      network: bus.createNetwork(idA),
      dataDir,
      folioLibPath: TEST_FOLIO_LIB!,
      auth,
      syncIntervalMs: 0,
    });
    openReplicas.push(r2);
    expect(r2.get('catalog', 'k1')).toEqual([null]);
    expect(r2.get('catalog', 'k2')).toEqual(['v2']);
    expect(r2.get('catalog', '__proto__')).toEqual(['safe-proto']);
    expect(r2.vector('catalog')[keys.actor]).toBe(4);
  });
});

describe.skipIf(!HAS_NATIVE_FOLIO)('Swarm Replica — outbound zero-leak & bidirectional device/scope authorization', () => {
  it('discovers remote-only session partitions during catch-up even with local projects already present', async () => {
    const bus = new TestSwarmBus();
    const open = async (id: string) => {
      const replica = await createReplica({ network: bus.createNetwork(makeIdentity(id)),
        dataDir: makeTempDir('yuri-join-'), folioLibPath: TEST_FOLIO_LIB!, syncIntervalMs: 0,
        authorizePeer: (_peer, scope) => scope.startsWith('catalog:'),
      });
      openReplicas.push(replica);
      return replica;
    };
    const source = await open('a');
    await source.write('catalog:sessions:2', [{ key: 'session/old', value: 'history' }]);
    const member = await open('b');
    await member.write('catalog:projects', [{ key: 'project/new', value: 'new' }]);
    const result = await member.catchUp();
    expect(result.complete).toBe(true);
    expect(member.get('catalog:sessions:2', 'session/old')).toEqual(['history']);
    expect(source.get('catalog:projects', 'project/new')).toEqual(['new']);
    const empty = await createReplica({ network: bus.createNetwork(makeIdentity('c')),
      dataDir: makeTempDir('yuri-empty-'), folioLibPath: TEST_FOLIO_LIB!, syncIntervalMs: 0,
      discoveryScope: 'catalog:projects', authorizePeer: (_peer, scope) => scope.startsWith('catalog:'),
    });
    openReplicas.push(empty);
    await empty.write('usage', [{ key: 'private', value: 'local' }]);
    await empty.catchUp({ deviceId: makeIdentity('a').deviceId });
    expect(empty.get('catalog:sessions:2', 'session/old')).toEqual(['history']);
    expect(source.get('usage', 'private')).toEqual([]);
  });

  it('never leaks scope names, vectors, or ops to unauthorized peers or unauthorized scopes during outbound sync', async () => {
    const authority = await createTestAuthority();
    const bus = new TestSwarmBus();
    const idA = makeIdentity('a');
    const idB = makeIdentity('b');
    const idUnauthorized = makeIdentity('u');

    // A authorizes B ONLY for 'catalog' (NOT 'secret-vault'), and NEVER authorizes U
    const authA = authority.mintNodeAuth({
      identity: idA,
      scopes: ['catalog', 'secret-vault'],
      peerGrants: [
        { deviceId: idB.deviceId, scopes: ['catalog'], operations: ['read', 'write', 'forward'] },
      ],
    });
    const authB = authority.mintNodeAuth({
      identity: idB,
      scopes: ['catalog', 'secret-vault'],
      peerGrants: [
        { deviceId: idA.deviceId, scopes: ['catalog', 'secret-vault'], operations: ['read', 'write', 'forward'] },
      ],
    });
    const authU = authority.mintNodeAuth({
      identity: idUnauthorized,
      scopes: ['catalog', 'secret-vault'],
      peerGrants: [
        { deviceId: idA.deviceId, scopes: ['catalog', 'secret-vault'], operations: ['read', 'write', 'forward'] },
      ],
    });

    const repA = await createReplica({
      network: bus.createNetwork(idA),
      dataDir: makeTempDir('yuri-yr-leak-a-'),
      folioLibPath: TEST_FOLIO_LIB!,
      auth: authA.auth,
      syncIntervalMs: 0,
    });
    const repB = await createReplica({
      network: bus.createNetwork(idB),
      dataDir: makeTempDir('yuri-yr-leak-b-'),
      folioLibPath: TEST_FOLIO_LIB!,
      auth: authB.auth,
      syncIntervalMs: 0,
    });
    const repU = await createReplica({
      network: bus.createNetwork(idUnauthorized),
      dataDir: makeTempDir('yuri-yr-leak-u-'),
      folioLibPath: TEST_FOLIO_LIB!,
      auth: authU.auth,
      syncIntervalMs: 0,
    });
    openReplicas.push(repA, repB, repU);

    await repA.write('catalog', [{ key: 'pub/1', value: 'visible-to-b' }]);
    await repA.write('secret-vault', [{ key: 'private/key', value: 'TOP_SECRET_VALUE' }]);
    bus.recorded.length = 0;

    const summary = await repA.sync();
    expect(summary.peersSkippedUnauthorized).toBe(1);

    // 1. ZERO wire requests sent from A to unauthorized peer U
    const reqsToU = bus.recorded.filter((r) => r.fromInstanceId === idA.instanceId && r.toInstanceId === idUnauthorized.instanceId);
    expect(reqsToU).toHaveLength(0);
    expect(repU.get('catalog', 'pub/1')).toEqual([]);
    expect(repU.get('secret-vault', 'private/key')).toEqual([]);

    // 2. Wire traffic from A to B MUST NOT contain 'secret-vault' or 'TOP_SECRET_VALUE' anywhere
    const reqsToB = bus.recorded.filter((r) => r.fromInstanceId === idA.instanceId && r.toInstanceId === idB.instanceId);
    expect(reqsToB.length).toBeGreaterThan(0);
    for (const req of reqsToB) {
      expect(req.body).not.toContain('secret-vault');
      expect(req.body).not.toContain('TOP_SECRET_VALUE');
      expect(req.body).not.toContain('private/key');
    }

    // 3. Authorized scope 'catalog' converged cleanly on B; 'secret-vault' stayed completely absent on B
    expect(repB.get('catalog', 'pub/1')).toEqual(['visible-to-b']);
    expect(repB.get('secret-vault', 'private/key')).toEqual([]);
    expect(repB.vector('secret-vault')).toEqual({});

    // 4. Inbound check: if U tries to pull from A, A rejects with 403 and leaks nothing
    const uSync = await repU.sync();
    expect(uSync.peersSucceeded).toBe(0);
    expect(repU.get('catalog', 'pub/1')).toEqual([]);
    expect(repU.get('secret-vault', 'private/key')).toEqual([]);
  });
});

describe.skipIf(!HAS_NATIVE_FOLIO)('Swarm Replica — 3-node forwarding origin verification, revocation abort & catch-up', () => {
  it('verifies original author grant and Ed25519 signature across 3-node forwarding and rejects spoofing/tampering/revoked authors', async () => {
    const authority = await createTestAuthority();
    const bus = new TestSwarmBus();
    const idA = makeIdentity('a');
    const idB = makeIdentity('b');
    const idC = makeIdentity('c');
    const idD = makeIdentity('d');

    const netA = bus.createNetwork(idA);
    const netB = bus.createNetwork(idB);
    const netC = bus.createNetwork(idC);
    const netD = bus.createNetwork(idD);

    const authA = authority.mintNodeAuth({
      identity: idA,
      scopes: ['catalog'],
      peerGrants: [{ deviceId: idB.deviceId, scopes: ['catalog'], operations: ['read', 'write', 'forward'] }],
    });
    const authB = authority.mintNodeAuth({
      identity: idB,
      scopes: ['catalog'],
      peerGrants: [
        { deviceId: idA.deviceId, scopes: ['catalog'], operations: ['read', 'write', 'forward'] },
        { deviceId: idC.deviceId, scopes: ['catalog'], operations: ['read', 'write', 'forward'] },
      ],
    });
    const authC = authority.mintNodeAuth({
      identity: idC,
      scopes: ['catalog'],
      peerGrants: [
        { deviceId: idB.deviceId, scopes: ['catalog'], operations: ['read', 'write', 'forward'] },
        // D is authorized for read/write ONLY (NO forward!)
        { deviceId: idD.deviceId, scopes: ['catalog'], operations: ['read', 'write'] },
      ],
    });

    const repA = await createReplica({
      network: netA,
      dataDir: makeTempDir('yuri-yr-3hop-a-'),
      folioLibPath: TEST_FOLIO_LIB!,
      auth: authA.auth,
      syncIntervalMs: 0,
    });
    const repB = await createReplica({
      network: netB,
      dataDir: makeTempDir('yuri-yr-3hop-b-'),
      folioLibPath: TEST_FOLIO_LIB!,
      auth: authB.auth,
      syncIntervalMs: 0,
    });
    const repC = await createReplica({
      network: netC,
      dataDir: makeTempDir('yuri-yr-3hop-c-'),
      folioLibPath: TEST_FOLIO_LIB!,
      auth: authC.auth,
      syncIntervalMs: 0,
    });
    openReplicas.push(repA, repB, repC);

    // A and C never connect directly; B forwards A's signed envelopes to C
    bus.disconnect(idA.instanceId, idC.instanceId);

    await repA.write('catalog', [{ key: 'k-a', value: 'origin-a' }]);
    await repB.sync(); // B pulls A's signed envelope
    await repB.sync(); // B forwards A's signed envelope to C

    expect(repC.vector('catalog')).toEqual({ [authA.keys.actor]: 1 });
    expect(repC.get('catalog', 'k-a')).toEqual(['origin-a']);

    const offerC = netB.list(FOLIO_SERVICE_NAME).filter((o) => o.instanceId === idC.instanceId);
    const sendRaw = (senderNet: Network, payload: unknown) =>
      senderNet.request(
        offerC,
        new Request('https://folio.swarm.internal/v1/ops', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }),
      );

    // Attack 1: Unsigned bare ops (no envelopes) MUST be rejected with 403 missing_signature
    const opA2: FolioOp = {
      scope: 'catalog',
      actor: authA.keys.actor,
      seq: 2,
      deps: { [authA.keys.actor]: 1 },
      key: 'k-unsigned',
      kind: 'put',
      value: 'no-sig',
    };
    const rUnsigned = await sendRaw(netB, { type: 'ops', scope: 'catalog', batchId: 'atk-1', ops: [opA2] });
    expect(rUnsigned.status).toBe(403);
    expect(((await rUnsigned.json()) as { code: string }).code).toBe('missing_signature');

    // Attack 2: Tampered value in forwarded SignedEnvelope MUST fail Ed25519 signature check
    const validEnvA2 = authority.engine.auth!.signEnvelope(
      { scope: 'catalog', formatEpoch: 1, policyEpoch: 1, grant: authA.grant, op: opA2 },
      authA.keys.privateKey,
    );
    const tamperedEnv: SignedEnvelope = {
      ...validEnvA2,
      op: { ...opA2, value: 'tampered-by-relay-b' },
    };
    const rTampered = await sendRaw(netB, {
      type: 'ops',
      scope: 'catalog',
      batchId: 'atk-2',
      envelopes: [tamperedEnv],
    });
    expect(rTampered.status).toBe(403);
    expect(((await rTampered.json()) as { code: string }).code).toBe('invalid_signature');

    // Attack 3: B signs with B's key while claiming op.actor = A (self-reported origin spoofing)
    const spoofedEnv = authority.engine.auth!.signEnvelope(
      { scope: 'catalog', formatEpoch: 1, policyEpoch: 1, grant: authB.grant, op: opA2 },
      authB.keys.privateKey,
    );
    const rSpoof = await sendRaw(netB, {
      type: 'ops',
      scope: 'catalog',
      batchId: 'atk-3',
      envelopes: [spoofedEnv],
    });
    expect(rSpoof.status).toBe(403);
    expect(((await rSpoof.json()) as { code: string }).code).toBe('actor_mismatch');

    // Attack 4: Peer D lacks 'forward' permission and tries to forward A's genuinely signed envelope -> 403
    const rNoForward = await sendRaw(netD, {
      type: 'ops',
      scope: 'catalog',
      batchId: 'atk-4',
      envelopes: [validEnvA2],
    });
    expect(rNoForward.status).toBe(403);
    expect(((await rNoForward.json()) as { code: string }).code).toBe('forward_unauthorized');

    // Attack 5: C revokes original author A; unrevoked relay B forwarding A's valid envelope MUST be rejected
    repC.revokePeer({ deviceId: idA.deviceId, actorId: authA.keys.actor });
    const rRevokedAuthor = await sendRaw(netB, {
      type: 'ops',
      scope: 'catalog',
      batchId: 'atk-5',
      envelopes: [validEnvA2],
    });
    expect(rRevokedAuthor.status).toBe(403);
    expect(repC.get('catalog', 'k-unsigned')).toEqual([]);
    expect(repC.vector('catalog')).toEqual({ [authA.keys.actor]: 1 });
  });

  it('aborts in-flight sync immediately on peer revocation and prevents late responses from committing', async () => {
    const authority = await createTestAuthority();
    const bus = new TestSwarmBus();
    const idA = makeIdentity('a');
    const idB = makeIdentity('b');

    const authA = authority.mintNodeAuth({
      identity: idA,
      scopes: ['catalog'],
      peerGrants: [{ deviceId: idB.deviceId, scopes: ['catalog'], operations: ['read', 'write', 'forward'] }],
    });
    const authB = authority.mintNodeAuth({
      identity: idB,
      scopes: ['catalog'],
      peerGrants: [{ deviceId: idA.deviceId, scopes: ['catalog'], operations: ['read', 'write', 'forward'] }],
    });

    const repA = await createReplica({
      network: bus.createNetwork(idA),
      dataDir: makeTempDir('yuri-yr-abort-a-'),
      folioLibPath: TEST_FOLIO_LIB!,
      auth: authA.auth,
      syncIntervalMs: 0,
    });
    const repB = await createReplica({
      network: bus.createNetwork(idB),
      dataDir: makeTempDir('yuri-yr-abort-b-'),
      folioLibPath: TEST_FOLIO_LIB!,
      auth: authB.auth,
      syncIntervalMs: 0,
    });
    openReplicas.push(repA, repB);

    await repB.write('catalog', [{ key: 'late-item', value: 'must-not-commit' }]);
    const subA: string[] = [];
    repA.subscribe((scope, keys) => subA.push(`${scope}:${keys.join(',')}`));

    let inFlightSignal: AbortSignal | null = null;
    let releaseSlowWant!: () => void;
    let wantEntered!: () => void;
    const wantEnteredPromise = new Promise<void>((r) => {
      wantEntered = r;
    });

    bus.interceptor = async ({ fromInstanceId, request, proceed }) => {
      if (fromInstanceId === idA.instanceId && new URL(request.url).pathname === '/v1/want') {
        inFlightSignal = request.signal;
        // Fetch real response before blocking, then simulate a late delivery arriving after revocation
        const realResponse = await proceed();
        wantEntered();
        await new Promise<void>((resolve) => {
          releaseSlowWant = resolve;
          if (request.signal.aborted) resolve();
          else request.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        // Even if the transport layer erroneously resolves a late response after abort, replica MUST drop it!
        return realResponse;
      }
      return await proceed();
    };

    const syncPromise = repA.sync();
    await wantEnteredPromise;

    expect(inFlightSignal).not.toBeNull();
    expect(inFlightSignal!.aborted).toBe(false);

    // Revoke B while A's /v1/want is in flight!
    repA.revokePeer({ deviceId: idB.deviceId });
    expect(inFlightSignal!.aborted).toBe(true);
    releaseSlowWant();

    const summary = await syncPromise;
    expect(summary.peersSucceeded).toBe(0);
    expect(summary.results[0]?.aborted).toBe(true);
    // Late response MUST NOT have committed to SQLite or notified subscribers
    expect(repA.get('catalog', 'late-item')).toEqual([]);
    expect(repA.vector('catalog')).toEqual({});
    expect(subA).toEqual([]);
  });

  it('catches up cleanly via grantPeerAccess() and onPeerOnline() on first join or newly granted scope', async () => {
    const authority = await createTestAuthority();
    const bus = new TestSwarmBus();
    const idA = makeIdentity('a');
    const idB = makeIdentity('b');
    const idC = makeIdentity('c');

    // Initially A has NO peerGrants for B or C
    const authA = authority.mintNodeAuth({
      identity: idA,
      scopes: ['catalog', 'private'],
      peerGrants: [],
    });
    const authB = authority.mintNodeAuth({
      identity: idB,
      scopes: ['catalog', 'private'],
      peerGrants: [{ deviceId: idA.deviceId, scopes: ['catalog'], operations: ['read', 'write', 'forward'] }],
    });

    const repA = await createReplica({
      network: bus.createNetwork(idA),
      dataDir: makeTempDir('yuri-yr-catchup-a-'),
      folioLibPath: TEST_FOLIO_LIB!,
      auth: authA.auth,
      syncIntervalMs: 0,
    });
    const repB = await createReplica({
      network: bus.createNetwork(idB),
      dataDir: makeTempDir('yuri-yr-catchup-b-'),
      folioLibPath: TEST_FOLIO_LIB!,
      auth: authB.auth,
      syncIntervalMs: 0,
    });
    openReplicas.push(repA, repB);

    await repA.write('catalog', [
      { key: 'proj/1', value: 'p1' },
      { key: 'proj/2', value: 'p2' },
    ]);
    await repA.write('private', [{ key: 'only-a', value: 'secret' }]);
    await repB.write('catalog', [{ key: 'proj/b1', value: 'pb1' }]);

    // Before authorization, sync skips B completely
    const before = await repA.sync();
    expect(before.peersSkippedUnauthorized).toBe(1);
    expect(repB.get('catalog', 'proj/1')).toEqual([]);

    // Authorize B for 'catalog' with automatic catch-up
    const grantCatchUp = await repA.grantPeerAccess(
      { deviceId: idB.deviceId, scopes: ['catalog'], operations: ['read', 'write', 'forward'] },
      { catchUp: true },
    );
    expect(grantCatchUp).not.toBeNull();
    expect(grantCatchUp!.complete).toBe(true);
    expect(repB.get('catalog', 'proj/1')).toEqual(['p1']);
    expect(repB.get('catalog', 'proj/2')).toEqual(['p2']);
    expect(repA.get('catalog', 'proj/b1')).toEqual(['pb1']);
    // Un-granted scope 'private' remains untouched on B
    expect(repB.get('private', 'only-a')).toEqual([]);

    // New device C comes online for the first time with authorization on both A and C
    await repA.grantPeerAccess(
      { deviceId: idC.deviceId, scopes: ['catalog'], operations: ['read', 'write', 'forward'] },
      { catchUp: false },
    );
    const authC = authority.mintNodeAuth({
      identity: idC,
      scopes: ['catalog'],
      peerGrants: [{ deviceId: idA.deviceId, scopes: ['catalog'], operations: ['read', 'write', 'forward'] }],
    });
    const repC = await createReplica({
      network: bus.createNetwork(idC),
      dataDir: makeTempDir('yuri-yr-catchup-c-'),
      folioLibPath: TEST_FOLIO_LIB!,
      auth: authC.auth,
      syncIntervalMs: 0,
    });
    openReplicas.push(repC);

    const onlineRes = await repC.onPeerOnline({ deviceId: idA.deviceId });
    expect(onlineRes.complete).toBe(true);
    expect(onlineRes.pulledOps).toBe(3);
    expect(repC.vector('catalog')).toEqual(repA.vector('catalog'));
    expect([...repC.scan('catalog', '')]).toEqual([...repA.scan('catalog', '')]);
    expect(repC.get('private', 'only-a')).toEqual([]);
  });

  it('converges across paginated small batches (maxBatchOps=1) and integrates with Effect v4 SwarmReplicaLayer', async () => {
    const authority = await createTestAuthority();
    const bus = new TestSwarmBus();
    const idA = makeIdentity('a');
    const idB = makeIdentity('b');

    const authA = authority.mintNodeAuth({
      identity: idA,
      scopes: ['catalog'],
      peerGrants: [{ deviceId: idB.deviceId, scopes: ['catalog'], operations: ['read', 'write', 'forward'] }],
    });
    const authB = authority.mintNodeAuth({
      identity: idB,
      scopes: ['catalog'],
      peerGrants: [{ deviceId: idA.deviceId, scopes: ['catalog'], operations: ['read', 'write', 'forward'] }],
    });

    const netA = bus.createNetwork(idA);
    const netB = bus.createNetwork(idB);
    const dirA = makeTempDir('yuri-yr-eff-a-');
    const dirB = makeTempDir('yuri-yr-eff-b-');

    const repB = await createReplica({
      network: netB,
      dataDir: dirB,
      folioLibPath: TEST_FOLIO_LIB!,
      auth: authB.auth,
      syncIntervalMs: 0,
      maxBatchOps: 1,
    });
    openReplicas.push(repB);

    let captured: ReplicaInstance | undefined;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const repA = yield* SwarmReplica;
          captured = repA;
          expect(repA.engineInfo.contract).toBe(FOLIO_CONTRACT_ID);
          yield* Effect.promise(() =>
            repA.write('catalog', [
              { key: 'k1', value: 'v1' },
              { key: 'k2', value: 'v2' },
              { key: 'k3', value: 'v3' },
            ]),
          );
          yield* Effect.promise(() => repA.sync());
        }).pipe(
          Effect.provide(
            SwarmReplicaLayer({
              network: netA,
              dataDir: dirA,
              folioLibPath: TEST_FOLIO_LIB!,
              auth: authA.auth,
              syncIntervalMs: 0,
              maxBatchOps: 1,
            }),
          ),
        ),
      ),
    );

    expect(captured?.closed).toBe(true);
    expect(repB.get('catalog', 'k1')).toEqual(['v1']);
    expect(repB.get('catalog', 'k2')).toEqual(['v2']);
    expect(repB.get('catalog', 'k3')).toEqual(['v3']);
  });

  it('supports zero-external-issuer Tandem peer key pinning with top-level authorizePeer, 3-hop attestation, and anti-spoofing', async () => {
    const bus = new TestSwarmBus();
    const idA = makeIdentity('a');
    const idB = makeIdentity('b');
    const idC = makeIdentity('c');
    const idX = makeIdentity('x', { accountId: 'acct-other' });

    const netA = bus.createNetwork(idA);
    const netB = bus.createNetwork(idB);
    const netC = bus.createNetwork(idC);
    const netX = bus.createNetwork(idX);

    const allowUsage = (peer: Identity, scope: string) =>
      peer.accountId === 'acct-1' && scope === 'usage';

    // None of A, B, C receive an external issuer or pre-distributed keys — only top-level authorizePeer!
    const repA = await createReplica({
      network: netA,
      dataDir: makeTempDir('yuri-yr-pin-a-'),
      folioLibPath: TEST_FOLIO_LIB!,
      authorizePeer: allowUsage,
      syncIntervalMs: 0,
    });
    const repB = await createReplica({
      network: netB,
      dataDir: makeTempDir('yuri-yr-pin-b-'),
      folioLibPath: TEST_FOLIO_LIB!,
      authorizePeer: allowUsage,
      syncIntervalMs: 0,
    });
    const repC = await createReplica({
      network: netC,
      dataDir: makeTempDir('yuri-yr-pin-c-'),
      folioLibPath: TEST_FOLIO_LIB!,
      authorizePeer: allowUsage,
      syncIntervalMs: 0,
    });
    const repX = await createReplica({
      network: netX,
      dataDir: makeTempDir('yuri-yr-pin-x-'),
      folioLibPath: TEST_FOLIO_LIB!,
      authorizePeer: () => true,
      syncIntervalMs: 0,
    });
    openReplicas.push(repA, repB, repC, repX);

    // 3-node hop: A <-> B <-> C (A and C disconnected); B relays A's signed ops + attestation to C
    bus.disconnect(idA.instanceId, idC.instanceId);
    await repA.write('usage', [{ key: 'u/a1', value: '100' }]);
    await repA.write('private-only', [{ key: 'p/1', value: 'hidden' }]);
    bus.recorded.length = 0;

    await repB.sync(); // B exchanges keys with A & C, pulls A's signed 'usage'
    await repB.sync(); // B forwards A's original signed envelope + A's verified key attestation to C

    expect(repC.get('usage', 'u/a1')).toEqual(['100']);
    expect(repC.vector('usage')).toEqual({ [repA.actorId]: 1 });
    // 'private-only' was never authorized by authorizePeer -> zero leak!
    expect(repB.get('private-only', 'p/1')).toEqual([]);
    expect(repC.get('private-only', 'p/1')).toEqual([]);
    expect(repX.get('usage', 'u/a1')).toEqual([]);

    // Anti-spoofing: if a rogue instance tries to substitute a different Ed25519 key for already-pinned dev-a,
    // B rejects /v1/hello with 403 key_mismatch!
    const engine = await loadFolioEngine({ folioLibPath: TEST_FOLIO_LIB! });
    const rogueKeys = engine.auth!.generateKeyPair();
    const rogueGrant = engine.auth!.issueGrant(
      {
        issuer: idA.issuerId,
        tenant: idA.accountId,
        app: idA.appId,
        space: idA.networkId,
        scopes: ['__folio_identity__'],
        actor: rogueKeys.actor,
        publicKey: rogueKeys.publicKey,
        deviceId: idA.deviceId,
        operations: ['read', 'write', 'forward'],
        policyEpoch: 1,
        expiresAt: Date.now() + 600_000,
      },
      rogueKeys.privateKey,
    );
    const offerB = netA.list(FOLIO_SERVICE_NAME).filter((o) => o.instanceId === idB.instanceId);
    const swapRes = await netA.request(
      offerB,
      new Request('https://folio.swarm.internal/v1/hello', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          contract: FOLIO_CONTRACT_ID,
          identity: {
            deviceId: idA.deviceId,
            instanceId: idA.instanceId,
            actor: rogueKeys.actor,
            publicKey: rogueKeys.publicKey,
            grant: rogueGrant,
          },
        }),
      }),
    );
    expect(swapRes.status).toBe(403);
    expect(((await swapRes.json()) as { code: string }).code).toBe('key_mismatch');
  });

  it('invalidatePeerAccess(deviceId) synchronously aborts only that peer in-flight sync, re-checks dynamic policy, and does not permanently blacklist or disrupt other peers', async () => {
    const bus = new TestSwarmBus();
    const idA = makeIdentity('a');
    const idB = makeIdentity('b');
    const idC = makeIdentity('c');

    const netA = bus.createNetwork(idA);
    const netB = bus.createNetwork(idB);
    const netC = bus.createNetwork(idC);

    // Dynamic host policy table (models Gateway permissions store)
    const allowedScopesByDevice = new Map<string, Set<string>>([
      [idB.deviceId, new Set(['usage'])],
      [idC.deviceId, new Set(['usage'])],
    ]);

    const repA = await createReplica({
      network: netA,
      dataDir: makeTempDir('yuri-yr-inv-a-'),
      folioLibPath: TEST_FOLIO_LIB!,
      authorizePeer: (peer, scope) => allowedScopesByDevice.get(peer.deviceId)?.has(scope) ?? false,
      syncIntervalMs: 0,
    });
    const repB = await createReplica({
      network: netB,
      dataDir: makeTempDir('yuri-yr-inv-b-'),
      folioLibPath: TEST_FOLIO_LIB!,
      authorizePeer: (_peer, scope) => scope === 'usage',
      syncIntervalMs: 0,
    });
    const repC = await createReplica({
      network: netC,
      dataDir: makeTempDir('yuri-yr-inv-c-'),
      folioLibPath: TEST_FOLIO_LIB!,
      authorizePeer: (_peer, scope) => scope === 'usage',
      syncIntervalMs: 0,
    });
    openReplicas.push(repA, repB, repC);

    await repB.write('usage', [{ key: 'u/b1', value: 'from-b' }]);
    await repC.write('usage', [{ key: 'u/c1', value: 'from-c' }]);

    let signalB: AbortSignal | null = null;
    let signalC: AbortSignal | null = null;
    let enteredB!: () => void;
    let enteredC!: () => void;
    let releaseB!: () => void;
    let releaseC!: () => void;
    const pEnteredB = new Promise<void>((r) => {
      enteredB = r;
    });
    const pEnteredC = new Promise<void>((r) => {
      enteredC = r;
    });

    bus.interceptor = async ({ fromInstanceId, toInstanceId, request, proceed }) => {
      if (fromInstanceId === idA.instanceId && new URL(request.url).pathname === '/v1/want') {
        const realRes = await proceed();
        if (toInstanceId === idB.instanceId) {
          signalB = request.signal;
          enteredB();
          await new Promise<void>((resolve) => {
            releaseB = resolve;
            if (request.signal.aborted) resolve();
            else request.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return realRes;
        }
        if (toInstanceId === idC.instanceId) {
          signalC = request.signal;
          enteredC();
          await new Promise<void>((resolve) => {
            releaseC = resolve;
            if (request.signal.aborted) resolve();
            else request.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return realRes;
        }
      }
      return await proceed();
    };

    const offerB = netA.list(FOLIO_SERVICE_NAME).find((o) => o.instanceId === idB.instanceId)!;
    const offerC = netA.list(FOLIO_SERVICE_NAME).find((o) => o.instanceId === idC.instanceId)!;

    // Launch concurrent in-flight syncs to BOTH B and C
    const syncB = repA.syncWithOffer(offerB, 'usage');
    const syncC = repA.syncWithOffer(offerC, 'usage');
    await Promise.all([pEnteredB, pEnteredC]);

    expect(signalB!.aborted).toBe(false);
    expect(signalC!.aborted).toBe(false);

    // Permissions updated: tighten B's dynamic policy and call synchronous invalidatePeerAccess(dev-b)
    allowedScopesByDevice.set(idB.deviceId, new Set());
    const ret = repA.invalidatePeerAccess(idB.deviceId);
    expect(ret).toBeUndefined();

    // 1. Only B's in-flight request is aborted; C's in-flight request is untouched!
    expect(signalB!.aborted).toBe(true);
    expect(signalC!.aborted).toBe(false);

    releaseB();
    releaseC();
    const [resB, resC] = await Promise.all([syncB, syncC]);

    expect(resB.aborted).toBe(true);
    expect(resB.ok).toBe(false);
    expect(repA.get('usage', 'u/b1')).toEqual([]);

    // 2. C completed normally with zero disruption!
    expect(resC.ok).toBe(true);
    expect(repA.get('usage', 'u/c1')).toEqual(['from-c']);

    bus.interceptor = null;

    // 3. While B's dynamic policy remains denied, subsequent sync skips B with zero leak
    const deniedSync = await repA.syncWithOffer(offerB, 'usage');
    expect(deniedSync.skipped).toBe(true);
    expect(repA.get('usage', 'u/b1')).toEqual([]);

    // 4. B was NOT permanently blacklisted in revoked table: restoring dynamic policy lets B sync immediately
    allowedScopesByDevice.set(idB.deviceId, new Set(['usage']));
    const restoredSync = await repA.syncWithOffer(offerB, 'usage');
    expect(restoredSync.ok).toBe(true);
    expect(repA.get('usage', 'u/b1')).toEqual(['from-b']);
    expect(repB.get('usage', 'u/c1')).toEqual(['from-c']);
  });

  it('supports paused startup, setPaused(paused) bidirectional pause/resume, and onSync() observer for automatic sync results', async () => {
    const bus = new TestSwarmBus();
    const idA = makeIdentity('a');
    const idB = makeIdentity('b');

    const netA = bus.createNetwork(idA);
    const netB = bus.createNetwork(idB);

    const allowUsage = (_peer: Identity, scope: string) => scope === 'usage';

    // A starts with paused: true (e.g. waiting for monitor to load persisted policy)
    const repA = await createReplica({
      network: netA,
      dataDir: makeTempDir('yuri-yr-pause-a-'),
      folioLibPath: TEST_FOLIO_LIB!,
      authorizePeer: allowUsage,
      syncIntervalMs: 50,
      paused: true,
    });
    const repB = await createReplica({
      network: netB,
      dataDir: makeTempDir('yuri-yr-pause-b-'),
      folioLibPath: TEST_FOLIO_LIB!,
      authorizePeer: allowUsage,
      syncIntervalMs: 0,
    });
    openReplicas.push(repA, repB);

    expect(repA.paused).toBe(true);

    const syncEventsA: Array<{ peersSucceeded: number; pulledOps: number; pushedOps: number }> = [];
    const offSync = repA.onSync((summary) => {
      syncEventsA.push({
        peersSucceeded: summary.peersSucceeded,
        pulledOps: summary.pulledOps,
        pushedOps: summary.pushedOps,
      });
    });

    // While A is paused:
    // 1. Local writes on A persist locally without triggering outbound sync to B
    bus.recorded.length = 0;
    await repA.write('usage', [{ key: 'u/a1', value: 'written-while-paused' }]);
    await repB.write('usage', [{ key: 'u/b1', value: 'from-b-while-a-paused' }]);
    await new Promise((r) => setTimeout(r, 120));

    expect(bus.recorded.filter((r) => r.fromInstanceId === idA.instanceId)).toHaveLength(0);
    expect(repB.get('usage', 'u/a1')).toEqual([]);
    expect(repA.get('usage', 'u/b1')).toEqual([]);
    expect(syncEventsA).toHaveLength(0);

    // 2. Inbound sync from B to paused A is rejected with 503 sync_paused (bidirectional pause)
    const bTryWhilePaused = await repB.sync('usage');
    expect(bTryWhilePaused.peersSucceeded).toBe(0);
    expect(repA.get('usage', 'u/b1')).toEqual([]);

    // 3. Resume A via setPaused(false) -> automatic background catch-up converges BOTH directions & notifies onSync
    const resumedEvent = new Promise<void>((resolve) => {
      const off = repA.onSync((summary) => {
        if (summary.peersSucceeded >= 1 && (summary.pulledOps > 0 || summary.pushedOps > 0)) {
          off();
          resolve();
        }
      });
    });

    repA.setPaused(false);
    expect(repA.paused).toBe(false);
    await resumedEvent;

    expect(repA.get('usage', 'u/b1')).toEqual(['from-b-while-a-paused']);
    expect(repB.get('usage', 'u/a1')).toEqual(['written-while-paused']);
    expect(syncEventsA.some((e) => e.peersSucceeded === 1)).toBe(true);

    // 4. Subsequent write on A automatically pushes to B and emits onSync
    const autoPushEvent = new Promise<void>((resolve) => {
      const off = repA.onSync((summary) => {
        if (summary.pushedOps >= 1) {
          off();
          resolve();
        }
      });
    });
    await repA.write('usage', [{ key: 'u/a2', value: 'auto-after-resume' }]);
    await autoPushEvent;
    expect(repB.get('usage', 'u/a2')).toEqual(['auto-after-resume']);

    // 5. Re-pausing A halts bidirectional sync again & unsubscribe stops notifications
    offSync();
    const countAfterUnsub = syncEventsA.length;
    repA.setPaused(true);
    expect(repA.paused).toBe(true);
    bus.recorded.length = 0;
    await repA.write('usage', [{ key: 'u/a3', value: 'paused-again' }]);
    await new Promise((r) => setTimeout(r, 120));
    expect(bus.recorded.filter((r) => r.fromInstanceId === idA.instanceId)).toHaveLength(0);
    expect(repB.get('usage', 'u/a3')).toEqual([]);
    expect(syncEventsA.length).toBe(countAfterUnsub);
  });
});
