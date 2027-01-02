import { createServicePipe } from './service-pipe.fixture.ts';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Effect, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { Identity } from '../contracts.ts';
import {
  createNetworkService,
  isSwarmNetworkError,
  SwarmNetworkService,
  SwarmNetworkServiceLive,
  type IdentityChangeEvent,
  type NetworkObservationEvent,
  type TandemInboundHandler,
  type TandemJoinDecision,
  type TandemJoinRequest,
  type TandemKeyStore,
  type TandemMembership,
  type TandemNetworkHandle,
  type TandemObserveEvent,
  type TandemOffer,
  type TandemPrincipal,
  type TandemRoute,
  type TandemSdkDriver,
  type TandemStream,
  type TandemWatchEvent,
} from './index.ts';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'yuri-swarm-net-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/**
 * In-memory Tandem SDK contract test harness implementing TN-api.md (`tandem.network/1`)
 * strictly inside tests to verify YN adapter, framing, failure semantics, account lifecycle,
 * permission control, and observability. Production code never ships a fake SDK.
 */
function createContractHarness(opts: {
  abiMajor?: number;
  abiMinor?: number;
  capabilities?: readonly ('account' | 'services' | 'stream' | 'observe' | 'media' | 'offlineDirect')[];
  vpnRequired?: boolean;
  issuerId?: string;
} = {}) {
  const issuerId = opts.issuerId ?? 'a'.repeat(64);
  let epoch = 1;
  let nextStreamSeq = 1;
  let nextGen = 1;

  interface NodeState {
    appId: string;
    instanceId: string;
    deviceId: string;
    displayName: string;
    keyStore: TandemKeyStore;
    membership: TandemMembership | null;
    closed: boolean;
    leases: Map<string, { offer: TandemOffer; handler: TandemInboundHandler }>;
    watchers: Map<string, Set<(ev: TandemWatchEvent) => void>>;
    observers: Set<(ev: TandemObserveEvent) => void>;
    openInterceptor?: (route: TandemRoute, purpose: string, grant: string) => Promise<TandemStream | null> | TandemStream | null;
    activeStreams: Set<TandemStream>;
  }

  const nodes = new Map<string, NodeState>();
  const pendingJoinRequests = new Map<string, { req: TandemJoinRequest; node: NodeState; accountId: string }>();
  const decisions = new Map<string, { decision: TandemJoinDecision; membership?: TandemMembership; grant?: string }>();
  const registeredRequests = new Map<string, { membership: TandemMembership; networkId: string; recoveryKey: string; grant: string }>();
  const revokedDevices = new Set<string>();
  const openAttempts: Array<{ route: TandemRoute; purpose: string }> = [];

  function makeTandemError(code: string, message: string, extra?: Record<string, unknown>): Error {
    return Object.assign(new Error(message), { code, ...extra });
  }

  function broadcastWatch(service: string, event: TandemWatchEvent) {
    for (const node of nodes.values()) {
      if (node.closed) continue;
      const subs = node.watchers.get(service);
      if (!subs) continue;
      for (const fn of subs) fn(event);
    }
  }

  function emitObserve(node: NodeState, event: TandemObserveEvent) {
    for (const fn of node.observers) fn(event);
  }

  const driver: TandemSdkDriver = {
    info: {
      abiMajor: opts.abiMajor ?? 1,
      abiMinor: opts.abiMinor ?? 0,
      capabilities: opts.capabilities ?? ['account', 'services', 'stream', 'observe', 'media', 'offlineDirect'],
      vpnRequired: opts.vpnRequired ?? false,
    },
    async open(appId, profile, keyStore): Promise<TandemNetworkHandle> {
      const deviceId = `dev_${profile.instanceId.slice(-8)}`;
      const node: NodeState = {
        appId,
        instanceId: profile.instanceId,
        deviceId,
        displayName: profile.displayName ?? deviceId,
        keyStore,
        membership: null,
        closed: false,
        leases: new Map(),
        watchers: new Map(),
        observers: new Set(),
        activeStreams: new Set(),
      };
      nodes.set(profile.instanceId, node);

      // Persist a synthetic device secret through host keyStore so tests can verify encryption at rest
      const existingKey = await keyStore.get('tandem.device.ed25519');
      if (!existingKey) {
        await keyStore.set(
          'tandem.device.ed25519',
          new TextEncoder().encode(`secret-ed25519-${profile.instanceId}`),
        );
      }

      const handle: TandemNetworkHandle = {
        account: {
          async register(params) {
            const cached = registeredRequests.get(params.requestId);
            if (cached) {
              node.membership = cached.membership;
              return {
                membership: cached.membership,
                networkId: cached.networkId,
                accountRecoveryKey: cached.recoveryKey,
                appInstanceGrant: cached.grant,
              };
            }
            const networkId = `net_${params.accountId}`;
            const principal: TandemPrincipal = {
              issuerId: profile.issuerId || issuerId,
              accountId: params.accountId,
              networkId,
              appId,
              deviceId: node.deviceId,
              instanceId: node.instanceId,
            };
            const membership: TandemMembership = {
              principal,
              membershipEpoch: epoch,
              allowedServices: ['*'],
              issuedAt: Date.now(),
              expiresAt: Date.now() + 3_600_000,
            };
            node.membership = membership;
            if (params.displayName) node.displayName = params.displayName;
            const grant = `grant_${node.instanceId}_${epoch}`;
            const recoveryKey = `rec_secret_${params.accountId}_do_not_log`;
            await keyStore.set('tandem.session.grant', new TextEncoder().encode(grant));
            registeredRequests.set(params.requestId, { membership, networkId, recoveryKey, grant });
            return { membership, networkId, accountRecoveryKey: recoveryKey, appInstanceGrant: grant };
          },

          async signIn(params) {
            if (params.accountCredential === 'valid-direct-cred') {
              const principal: TandemPrincipal = {
                issuerId: profile.issuerId || issuerId,
                accountId: params.accountId,
                networkId: params.networkId,
                appId,
                deviceId: node.deviceId,
                instanceId: node.instanceId,
              };
              const membership: TandemMembership = {
                principal,
                membershipEpoch: epoch,
                allowedServices: ['*'],
                issuedAt: Date.now(),
                expiresAt: Date.now() + 3_600_000,
              };
              node.membership = membership;
              const grant = `grant_${node.instanceId}_${epoch}`;
              await keyStore.set('tandem.session.grant', new TextEncoder().encode(grant));
              return { state: 'active', membership, appInstanceGrant: grant };
            }

            const joinRequest: TandemJoinRequest = {
              requestId: params.requestId,
              appId,
              networkId: params.networkId,
              deviceIdentity: node.deviceId,
              displayName: params.displayName ?? node.displayName,
              expiresAt: Date.now() + 60_000,
            };
            pendingJoinRequests.set(params.requestId, { req: joinRequest, node, accountId: params.accountId });
            return { state: 'pending', joinRequest };
          },

          async listPending() {
            return [...pendingJoinRequests.values()].map((p) => p.req);
          },

          async approve(params) {
            if (!node.membership) throw makeTandemError('denied', 'Not signed in');
            if (params.expectedEpoch !== epoch) {
              throw makeTandemError('stale_membership', 'Membership epoch mismatch', { latestEpoch: epoch });
            }
            const pending = pendingJoinRequests.get(params.joinRequestId);
            if (!pending) throw makeTandemError('invalid_argument', 'Unknown joinRequestId');
            epoch += 1;
            const principal: TandemPrincipal = {
              issuerId: node.membership.principal.issuerId,
              accountId: pending.accountId,
              networkId: pending.req.networkId,
              appId: pending.req.appId,
              deviceId: pending.node.deviceId,
              instanceId: pending.node.instanceId,
            };
            const membership: TandemMembership = {
              principal,
              membershipEpoch: epoch,
              allowedServices: params.allowedServices ?? ['*'],
              issuedAt: Date.now(),
              expiresAt: Date.now() + 3_600_000,
            };
            const grant = `grant_${pending.node.instanceId}_${epoch}`;
            const decision: TandemJoinDecision = {
              requestId: params.joinRequestId,
              decision: 'approved',
              approver: node.membership.principal,
              membershipEpoch: epoch,
              sealedGrant: grant,
            };
            pendingJoinRequests.delete(params.joinRequestId);
            decisions.set(params.joinRequestId, { decision, membership, grant });
            node.membership = { ...node.membership, membershipEpoch: epoch };
            return decision;
          },

          async reject(params) {
            if (!node.membership) throw makeTandemError('denied', 'Not signed in');
            if (params.expectedEpoch !== epoch) {
              throw makeTandemError('stale_membership', 'Membership epoch mismatch', { latestEpoch: epoch });
            }
            pendingJoinRequests.delete(params.joinRequestId);
            const decision: TandemJoinDecision = {
              requestId: params.joinRequestId,
              decision: 'rejected',
              approver: node.membership.principal,
              membershipEpoch: epoch,
            };
            decisions.set(params.joinRequestId, { decision });
            return decision;
          },

          async claimDecision(joinRequestId) {
            const found = decisions.get(joinRequestId);
            if (!found) {
              return { state: 'pending' };
            }
            if (found.decision.decision === 'rejected') {
              return { state: 'rejected', decision: found.decision };
            }
            if (found.membership) {
              node.membership = found.membership;
              await keyStore.set('tandem.session.grant', new TextEncoder().encode(found.grant ?? 'grant'));
              return { state: 'active', membership: found.membership, decision: found.decision, appInstanceGrant: found.grant };
            }
            return { state: 'expired', decision: found.decision };
          },

          async revoke(params) {
            if (!node.membership) throw makeTandemError('denied', 'Not signed in');
            if (params.expectedEpoch !== epoch) {
              throw makeTandemError('stale_membership', 'Membership epoch mismatch', { latestEpoch: epoch });
            }
            epoch += 1;
            revokedDevices.add(params.targetDeviceId);
            for (const peerNode of nodes.values()) {
              if (peerNode.deviceId === params.targetDeviceId) {
                for (const stream of peerNode.activeStreams) {
                  void stream.cancel('revoked');
                }
                peerNode.membership = null;
              }
            }
            if (node.membership) {
              node.membership = { ...node.membership, membershipEpoch: epoch };
            }
            return { membershipEpoch: epoch, revokedDeviceId: params.targetDeviceId };
          },

          async recover(params) {
            if (params.expectedEpoch !== epoch) {
              throw makeTandemError('stale_membership', 'Membership epoch mismatch', { latestEpoch: epoch });
            }
            epoch += 1;
            const principal: TandemPrincipal = {
              issuerId: profile.issuerId || issuerId,
              accountId: params.accountId,
              networkId: params.networkId,
              appId,
              deviceId: node.deviceId,
              instanceId: node.instanceId,
            };
            const membership: TandemMembership = {
              principal,
              membershipEpoch: epoch,
              allowedServices: ['*'],
              issuedAt: Date.now(),
              expiresAt: Date.now() + 3_600_000,
            };
            node.membership = membership;
            const grant = `grant_recovered_${epoch}`;
            await keyStore.set('tandem.session.grant', new TextEncoder().encode(grant));
            return { membership, appInstanceGrant: grant };
          },

          async signOut(params) {
            const activeAdmins = [...nodes.values()].filter((n) => !n.closed && n.membership !== null);
            if (activeAdmins.length === 1 && activeAdmins[0] === node && !params?.confirmRecoveryOrTransfer) {
              throw makeTandemError('denied', 'Last admin must confirm recovery or transfer approval before signOut');
            }
            node.membership = null;
            await keyStore.delete('tandem.session.grant');
          },

          async status() {
            const active = node.membership && !revokedDevices.has(node.deviceId);
            const devices = active
              ? [...nodes.values()]
                  .filter(
                    (n) =>
                      !n.closed &&
                      n.membership &&
                      !revokedDevices.has(n.deviceId) &&
                      n.membership.principal.accountId === node.membership!.principal.accountId &&
                      n.membership.principal.appId === node.membership!.principal.appId,
                  )
                  .map((n) => ({
                    deviceId: n.deviceId,
                    name: n.displayName,
                    online: true,
                    services: [...n.leases.values()].map((l) => l.offer.key.service),
                  }))
              : [];
            return {
              available: true,
              connected: Boolean(active),
              ...(active ? { self: node.membership!.principal } : {}),
              membershipEpoch: epoch,
              devices,
              pendingCount: pendingJoinRequests.size,
              ...(!active ? { reason: revokedDevices.has(node.deviceId) ? 'revoked' : 'not_signed_in' } : {}),
            };
          },
        },

        async join(_networkId, appInstanceGrant) {
          if (!node.membership) throw makeTandemError('denied', 'Not authenticated');
          if (!appInstanceGrant) throw makeTandemError('denied', 'Missing appInstanceGrant');
          return node.membership;
        },

        async publish(service, version, opaqueMetadata, handler, publishOpts) {
          if (!node.membership) throw makeTandemError('denied', 'Not signed in');
          const gen = nextGen++;
          const offerId = publishOpts?.offerId ?? `off_${node.instanceId}_${service}_${gen}`;
          const offer: TandemOffer = {
            key: {
              issuerId: node.membership.principal.issuerId,
              accountId: node.membership.principal.accountId,
              networkId: node.membership.principal.networkId,
              appId: node.membership.principal.appId,
              deviceId: node.membership.principal.deviceId,
              instanceId: node.membership.principal.instanceId,
              service,
              offerId,
            },
            major: version,
            features: publishOpts?.features ?? [],
            membershipEpoch: node.membership.membershipEpoch,
            generation: gen,
            revision: `rev_${gen}`,
            expiresAt: Date.now() + (publishOpts?.ttlMs ?? 60_000),
            opaqueMetadata,
          };
          node.leases.set(offerId, { offer, handler });
          broadcastWatch(service, {
            type: 'added',
            cursor: `cur_${gen}`,
            key: offer.key,
            generation: gen,
            revision: offer.revision,
            offer,
          });
          return {
            offerId,
            generation: gen,
            async update(nextMeta) {
              const entry = node.leases.get(offerId);
              if (!entry) return;
              const nextRev = `rev_${nextGen++}`;
              const updated: TandemOffer = { ...entry.offer, revision: nextRev, opaqueMetadata: nextMeta };
              entry.offer = updated;
              broadcastWatch(service, {
                type: 'changed',
                cursor: `cur_${nextRev}`,
                key: updated.key,
                generation: updated.generation,
                revision: updated.revision,
                offer: updated,
              });
            },
            async renew() {
              const entry = node.leases.get(offerId);
              if (!entry) return;
              entry.offer = { ...entry.offer, expiresAt: Date.now() + (publishOpts?.ttlMs ?? 60_000) };
            },
            async withdraw() {
              const entry = node.leases.get(offerId);
              if (!entry) return;
              node.leases.delete(offerId);
              broadcastWatch(service, {
                type: 'removed',
                cursor: `cur_rm_${nextGen++}`,
                key: entry.offer.key,
                generation: entry.offer.generation,
                revision: entry.offer.revision,
                reason: 'withdrawn',
              });
            },
          };
        },

        watch(service) {
          let set = node.watchers.get(service);
          if (!set) {
            set = new Set();
            node.watchers.set(service, set);
          }
          return {
            subscribe(listener) {
              set!.add(listener);
              const items: TandemOffer[] = [];
              for (const n of nodes.values()) {
                if (n.closed || !n.membership) continue;
                for (const l of n.leases.values()) {
                  if (l.offer.key.service === service) items.push(l.offer);
                }
              }
              listener({
                type: 'snapshot',
                snapshotId: `snap_${service}_${Date.now()}`,
                items,
                next: null,
                cursor: `cur_snap_${service}`,
              });
              return () => {
                set!.delete(listener);
              };
            },
            close() {},
          };
        },

        select(eligibleOffers, selectOpts) {
          if (eligibleOffers.length === 0) {
            throw makeTandemError('unavailable', 'No eligible offers');
          }
          const ranked = [...eligibleOffers].sort((a, b) => {
            const aLocal = a.key.instanceId === node.instanceId ? 0 : 1;
            const bLocal = b.key.instanceId === node.instanceId ? 0 : 1;
            if (selectOpts?.preferLocal !== false && aLocal !== bLocal) return aLocal - bLocal;
            if (selectOpts?.affinity) {
              const aAff = a.key.instanceId === selectOpts.affinity ? 0 : 1;
              const bAff = b.key.instanceId === selectOpts.affinity ? 0 : 1;
              if (aAff !== bAff) return aAff - bAff;
            }
            return a.key.instanceId.localeCompare(b.key.instanceId);
          });
          return ranked.map((offer) => ({
            offerKey: offer.key,
            generation: offer.generation,
            revision: offer.revision,
            path: offer.key.instanceId === node.instanceId ? 'local' : 'direct_tcp',
            observedAt: Date.now(),
            expiresAt: offer.expiresAt,
          }));
        },

        async open(route, purpose, callerGrant, signal) {
          if (!node.membership) throw makeTandemError('denied', 'Not signed in');
          if (signal?.aborted) throw makeTandemError('cancelled', 'Aborted');
          openAttempts.push({ route, purpose });

          if (node.openInterceptor) {
            const intercepted = await node.openInterceptor(route, purpose, callerGrant);
            if (intercepted) return intercepted;
          }

          const targetNode = nodes.get(route.offerKey.instanceId);
          if (!targetNode || targetNode.closed || !targetNode.membership) {
            throw makeTandemError('transportFailedBeforeDispatch', 'Target node unreachable');
          }
          const leaseEntry = targetNode.leases.get(route.offerKey.offerId);
          if (!leaseEntry) {
            throw makeTandemError('stale_offer', 'Service offer withdrawn or stale');
          }

          const c2s = createServicePipe();
          const s2c = createServicePipe();
          const streamId = `s_${nextStreamSeq++}`;

          const clientStream: TandemStream = {
            streamId,
            route,
            peer: targetNode.membership.principal,
            readServiceFrame: s2c.read,
            writeServiceFrame: c2s.write,
            shutdownWrite: async () => c2s.end(),
            cancel: async (reason) => {
              const err = makeTandemError('cancelled', reason ?? 'cancelled');
              c2s.fail(err);
              s2c.fail(err);
            },
            close: async () => {
              c2s.end();
              s2c.end();
              node.activeStreams.delete(clientStream);
            },
          };

          const serverStream: TandemStream = {
            streamId,
            route,
            peer: node.membership.principal,
            readServiceFrame: c2s.read,
            writeServiceFrame: s2c.write,
            shutdownWrite: async () => s2c.end(),
            cancel: async (reason) => {
              const err = makeTandemError('cancelled', reason ?? 'cancelled');
              c2s.fail(err);
              s2c.fail(err);
            },
            close: async () => {
              c2s.end();
              s2c.end();
              targetNode.activeStreams.delete(serverStream);
            },
          };

          node.activeStreams.add(clientStream);
          targetNode.activeStreams.add(serverStream);

          void Promise.resolve(
            leaseEntry.handler(serverStream, {
              principal: node.membership.principal,
              purpose,
              openId: `open_${streamId}`,
            }),
          );

          return clientStream;
        },

        observe() {
          return {
            subscribe(listener) {
              node.observers.add(listener);
              return () => {
                node.observers.delete(listener);
              };
            },
            close() {},
          };
        },

        async close() {
          node.closed = true;
          for (const stream of node.activeStreams) {
            void stream.cancel('closed');
          }
          node.activeStreams.clear();
          node.observers.clear();
          node.watchers.clear();
        },
      };

      return handle;
    },
  };

  return {
    driver,
    issuerId,
    nodes,
    openAttempts,
    emitObserveByInstance(instanceId: string, event: TandemObserveEvent) {
      const n = nodes.get(instanceId);
      if (n) emitObserve(n, event);
    },
    setOpenInterceptor(
      instanceId: string,
      fn: ((route: TandemRoute, purpose: string, grant: string) => Promise<TandemStream | null> | TandemStream | null) | undefined,
    ) {
      const n = nodes.get(instanceId);
      if (n) n.openInterceptor = fn;
    },
    getEpoch: () => epoch,
  };
}

describe('Swarm NetworkService (YN full contract)', () => {
  it('YR01 reports only local relay counters for a verified member and clears them on logout', async () => {
    const harness = createContractHarness();
    let failSample = false;
    const relay = { allowRelay: true, serveRelay: true, available: true, activeFlows: 1, wireBytesTx: 64, wireBytesRx: 32, reason: 'available' };
    const driver: TandemSdkDriver = {
      info: harness.driver.info,
      async open(...args) {
        const base = await harness.driver.open(...args);
        return { ...base, capabilities: 0x1ffn, relayStatus: () => {
          if (failSample) throw new Error('No sample');
          return { ...relay, route: 'private' };
        } };
      },
    };
    const a = createNetworkService({ dataDir: await makeTempDir(),
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_status_001' },
      sdkLoader: async () => ({ ok: true, driver, source: 'relay-counters' }) });
    try {
      expect((await a.status()).relay).toBeUndefined();
      await a.account.register({ requestId: 'status-register', accountId: 'relay-status' });
      expect((await a.status()).relay).toEqual(relay);
      expect((await a.status()).capabilities).toContain('relayChain');
      failSample = true;
      const status = await a.status();
      expect(status.connected).toBe(true);
      expect(status.relay).toBeUndefined();
      failSample = false;
      const seen: string[] = [];
      a.requireNetwork().observe(event => seen.push(event.streamId));
      harness.emitObserveByInstance(a.requireNetwork().self.instanceId, {
        streamId: 'previous-account', kind: 'route_evaluated', routeRef: 'route-1', relayCount: 1, confidence: 0.9,
      });
      expect(a.getObservations().find(e => e.routeRef === 'route-1')?.confidence).toBe('high');
      await a.account.signOut({ confirmRecoveryOrTransfer: true });
      expect((await a.status()).relay).toBeUndefined();
      expect(a.getObservations().some(e => e.streamId === 'previous-account')).toBe(false);
      await a.account.register({ requestId: 'new-owner', accountId: 'second-account' });
      harness.emitObserveByInstance(a.requireNetwork().self.instanceId, { streamId: 'second-account', kind: 'ready' });
      expect(a.getObservations().some(e => e.streamId === 'second-account')).toBe(true);
      expect(seen).toContain('previous-account');
      expect(seen).not.toContain('second-account');
    } finally {
      await a.close();
    }
  });

  it('YR12 reads only eligible route estimates without dialing and preserves SDK ranking for a fixed source', async () => {
    const harness = createContractHarness();
    const intents: unknown[] = [];
    let stale = false;
    const driver: TandemSdkDriver = {
      info: harness.driver.info,
      async open(...args) {
        const base = await harness.driver.open(...args);
        return {
          ...base,
          capabilities: 0x1ffn,
          estimate(offers: readonly TandemOffer[]) {
            if (stale) throw Object.assign(new Error('measurement expired'), { code: 'unavailable' });
            return offers.map(({ key }) => ({ offerKey: key, path: 'relay', relayCount: 2 as const,
              setupMs: 1, rttMs: 8, goodputBps: 1024, queueMs: -1, confidence: 0.9, sharedBudgetRef: 'group-2' }));
          },
          select(offers, options) {
            intents.push(options?.intent);
            return base.select(offers, options).flatMap(route => [{ ...route, path: 'relay' }, route]);
          },
        };
      },
    };
    const start = async (instanceId: string) => createNetworkService({
      dataDir: await makeTempDir(),
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId },
      sdkLoader: async () => ({ ok: true, driver, source: 'adaptive' }),
      policy: { routingMode: 'adaptive' },
    });
    const a = await start('inst_cost_a_0001');
    const b = await start('inst_cost_b_0002');
    try {
      const { networkId } = await a.account.register({ requestId: 'cost-a', accountId: 'cost-acct' });
      await b.account.signIn({ requestId: 'cost-b', accountId: 'cost-acct', networkId, accountCredential: 'valid-direct-cred' });
      b.requireNetwork().publish('folio', {}, async () => Response.json(true));
      await b.requireNetwork().flushPublications();
      const network = a.requireNetwork();
      const offers = await network.syncService('folio');
      const cost = () => network.estimate?.([...offers, { ...offers[0]!, expiresAt: 0 }], { goal: 'bulk', direction: 'receive' });
      for (let i = 0; i < 20; i++) expect(cost()).toEqual([
        { instanceId: 'inst_cost_b_0002', setupMs: 1, rttMs: 8, goodputBps: 1024, sharedBudgetRef: 'group-2' },
      ]);
      expect(harness.openAttempts).toHaveLength(0);
      stale = true;
      expect(cost()).toEqual([]);
      stale = false;
      const streams: Array<string | undefined> = [];
      const invoke = () => network.request(offers, new Request('http://swarm.local/v1/want'),
        (_transport, streamId) => streams.push(streamId));
      expect(await (await invoke()).json()).toBe(true);
      expect(streams[0]).toBeTruthy();
      expect(a.getObservations().some(e => e.kind === 'ready' && e.streamId === streams[0])).toBe(true);
      expect(intents).toEqual([{ goal: 'bulk', direction: 'receive' }]);
      expect(harness.openAttempts[0]?.route.path).toBe('relay');
      await a.setRelayTransit(false);
      expect(cost()).toEqual([]);
      expect(await (await invoke()).json()).toBe(true);
      expect(harness.openAttempts[1]?.route.path).toBe('direct_tcp');
      b.requireNetwork().publish('workspace', {}, async () => Response.json(true));
      await b.requireNetwork().flushPublications();
      const workspace = await network.syncService('workspace');
      for (const path of ['/api/fs/raw?path=file.mp4', '/api/fs/stat?path=file.mp4', '/preview/channel']) {
        await (await network.request(workspace, new Request(`http://swarm.local${path}`))).json();
      }
      expect(intents.slice(-3)).toEqual([{ goal: 'bulk', direction: 'receive' },
        { goal: 'interactive', direction: 'duplex' }, { goal: 'realtime', direction: 'duplex' }]);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  it('YR02 keeps workspace forwarding disabled until policy loads and resets it on sign-out', async () => {
    const harness = createContractHarness();
    const changes: boolean[] = [];
    const driver: TandemSdkDriver = {
      info: harness.driver.info,
      async open(...args) {
        changes.push(args[3]?.allowRelay === true);
        const base = await harness.driver.open(...args);
        return { ...base, async setAllowRelay(allowed: boolean) { changes.push(allowed); } };
      },
    };
    const svc = createNetworkService({ dataDir: await makeTempDir(), policy: { allowRelay: false },
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_policy_0001' },
      sdkLoader: async () => ({ ok: true, driver, source: 'workspace-policy' }) });
    try {
      await svc.account.register({ requestId: 'relay-policy', accountId: 'workspace-policy' });
      const previous = svc.requireNetwork();
      expect(changes).toEqual([false]);
      await previous.setAllowRelayTransit(true);
      await svc.account.signOut({ confirmRecoveryOrTransfer: true });
      expect(svc.getRelayTransit()).toBe(false);
      expect(changes).toEqual([false, true, false]);
      await expect(previous.setAllowRelayTransit(true)).rejects.toMatchObject({ code: 'closed' });
      expect(svc.getRelayTransit()).toBe(false);
    } finally {
      await svc.close();
    }
  });

  it('reports sdk_unavailable without faking connection when real SDK binding is absent', async () => {
    const dir = await makeTempDir();
    const svc = createNetworkService({
      dataDir: dir,
      sdkModulePath: path.join(dir, 'non-existent-tandem-sdk.ts'),
    });

    const st = await svc.status();
    expect(st).toMatchObject({
      available: false,
      connected: false,
      devices: [],
      reason: 'sdk_unavailable',
    });
    expect(svc.getNetwork()).toBeNull();
    try {
      svc.requireNetwork();
      expect.unreachable('requireNetwork must throw when SDK is unavailable');
    } catch (err) {
      expect(isSwarmNetworkError(err)).toBe(true);
      if (isSwarmNetworkError(err)) expect(err.code).toBe('sdk_unavailable');
    }

    const httpRes = await svc.handleHttp(new Request('http://127.0.0.1/api/yuri/swarm/status'));
    expect(httpRes.status).toBe(200);
    expect(httpRes.headers.get('cache-control')).toContain('no-store');
    expect(await httpRes.json()).toMatchObject({ available: false, connected: false, devices: [] });

    await svc.close();
  });

  it('reports an unavailable account without replacing invalid local identity data', async () => {
    const dir = await makeTempDir();
    const harness = createContractHarness();
    const start = () => createNetworkService({ dataDir: dir,
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'test-identity' }) });
    const initial = start();
    await initial.status();
    await initial.close();
    const file = path.join(dir, 'swarm', 'network', 'instance.json');
    await writeFile(file, '{}');
    const restarted = start();
    try {
      expect(await restarted.status()).toMatchObject({ available: false, connected: false, reason: 'keystore_corrupt' });
      expect(await readFile(file, 'utf8')).toBe('{}');
    } finally {
      await restarted.close();
    }
  });

  it('rejects incompatible ABI major, missing required capabilities, and any VPN requirement', async () => {
    const dir1 = await makeTempDir();
    const badAbi = createContractHarness({ abiMajor: 2 });
    const svcAbi = createNetworkService({
      dataDir: dir1,
      sdkLoader: async () => ({ ok: true, driver: badAbi.driver, source: 'test-abi' }),
    });
    expect(await svcAbi.status()).toMatchObject({ available: false, connected: false, reason: 'abi_incompatible' });
    await svcAbi.close();

    const dir2 = await makeTempDir();
    const missingCap = createContractHarness({ capabilities: ['account', 'services'] });
    const svcCap = createNetworkService({
      dataDir: dir2,
      sdkLoader: async () => ({ ok: true, driver: missingCap.driver, source: 'test-cap' }),
    });
    expect(await svcCap.status()).toMatchObject({ available: false, connected: false, reason: 'unsupported' });
    await svcCap.close();

    const dir3 = await makeTempDir();
    const vpnSdk = createContractHarness({ vpnRequired: true });
    const svcVpn = createNetworkService({
      dataDir: dir3,
      sdkLoader: async () => ({ ok: true, driver: vpnSdk.driver, source: 'test-vpn' }),
    });
    expect(await svcVpn.status()).toMatchObject({ available: false, connected: false, reason: 'vpn_prohibited' });
    await svcVpn.close();
  });

  it('manages full account lifecycle (register, pending signIn, approve, stale_membership, revoke, signOut) and identity events without plaintext credentials', async () => {
    const harness = createContractHarness();
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirC = await makeTempDir();

    const svcA = createNetworkService({
      dataDir: dirA,
      deviceName: 'MacBook-A',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
    });
    const svcB = createNetworkService({
      dataDir: dirB,
      deviceName: 'Desktop-B',
      profile: { directoryUrl: 'http://127.0.0.1:8780', relayUrl: 'wss://relay.example.test/stream?key=private', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
    });
    const svcC = createNetworkService({
      dataDir: dirC,
      deviceName: 'Rejected-C',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
    });

    const eventsA: IdentityChangeEvent[] = [];
    svcA.onIdentityChange((ev) => eventsA.push(ev));

    // Fresh state: available=true, connected=false
    expect(await svcA.status()).toMatchObject({ available: true, connected: false, devices: [], reason: 'not_signed_in' });
    expect((await svcA.status()).directoryUrl).toBeUndefined();

    // 1) Idempotent register on A via HTTP route
    const regRes = await svcA.handleHttp(
      new Request('http://127.0.0.1/api/yuri/swarm/account/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: 'reg-1', accountId: 'alice', displayName: 'MacBook-A' }),
      }),
    );
    expect(regRes.status).toBe(200);
    expect(regRes.headers.get('cache-control')).toContain('no-store');
    const regJson = (await regRes.json()) as { state: string; self: Identity; networkId: string; accountRecoveryKey: string };
    expect(regJson.state).toBe('active');
    expect(svcA.getNetwork()?.self).toEqual(regJson.self);
    expect(eventsA.at(-1)?.identity).toEqual(regJson.self);
    expect(eventsA.at(-1)?.reason).toBe('registered');

    // Verify encrypted keystore has NO plaintext secrets
    const sealedA = await readFile(path.join(dirA, 'swarm', 'network', 'keystore.sealed.json'), 'utf8');
    expect(sealedA).not.toContain('secret-ed25519');
    expect(sealedA).not.toContain('grant_');
    expect(sealedA).not.toContain(regJson.accountRecoveryKey);

    // 2) Device B signs in -> pending (MUST NOT expose getNetwork() while pending!)
    const signInB = await svcB.account.signIn({
      requestId: 'join-b-1',
      accountId: 'alice',
      networkId: regJson.networkId,
      displayName: 'Desktop-B',
    });
    expect(signInB.state).toBe('pending');
    expect(svcB.getNetwork()).toBeNull();
    expect(await svcB.status()).toMatchObject({ available: true, connected: false, accountState: 'pending' });

    // 3) Stale epoch on approve MUST return 409 stale_membership with latestEpoch
    const staleApproveRes = await svcA.handleHttp(
      new Request('http://127.0.0.1/api/yuri/swarm/account/approve', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: 'app-stale', joinRequestId: 'join-b-1', expectedEpoch: 999 }),
      }),
    );
    expect(staleApproveRes.status).toBe(409);
    expect(await staleApproveRes.json()).toMatchObject({ code: 'stale_membership', latestEpoch: 1 });

    // 4) Valid approve on A -> B claims decision and becomes active!
    const decisionB = await svcA.account.approve({
      requestId: 'app-b-1',
      joinRequestId: 'join-b-1',
      expectedEpoch: 1,
    });
    expect(decisionB.decision).toBe('approved');
    const claimedB = await svcB.account.claimDecision({ joinRequestId: 'join-b-1' });
    expect(claimedB.state).toBe('active');
    expect(svcB.getNetwork()).not.toBeNull();

    // 5) Device C signs in and gets rejected by A
    await svcC.account.signIn({ requestId: 'join-c-1', accountId: 'alice', networkId: regJson.networkId });
    const rejectedC = await svcA.account.reject({
      requestId: 'rej-c-1',
      joinRequestId: 'join-c-1',
      expectedEpoch: decisionB.membershipEpoch,
    });
    expect(rejectedC.decision).toBe('rejected');
    const claimedC = await svcC.account.claimDecision({ joinRequestId: 'join-c-1' });
    expect(claimedC.state).toBe('rejected');
    expect(svcC.getNetwork()).toBeNull();

    // 6) Revoke device B from A
    const statusBeforeRevoke = await svcA.status();
    expect(statusBeforeRevoke.directoryUrl).toBe('http://127.0.0.1:8780');
    expect(statusBeforeRevoke).not.toHaveProperty('relayUrl');
    expect(await svcB.status()).not.toHaveProperty('relayUrl');
    expect(statusBeforeRevoke.devices.length).toBe(2);
    const devBId = svcB.getNetwork()!.self.deviceId;
    const revResult = await svcA.account.revoke({
      requestId: 'rev-b-1',
      targetDeviceId: devBId,
      expectedEpoch: decisionB.membershipEpoch,
    });
    expect(revResult.revokedDeviceId).toBe(devBId);

    // 7) Last admin signOut requires explicit confirmRecoveryOrTransfer
    await expect(svcA.account.signOut()).rejects.toThrow(/confirm|last admin/i);
    await svcA.account.signOut({ confirmRecoveryOrTransfer: true });
    expect(svcA.getNetwork()).toBeNull();
    expect(eventsA.at(-1)?.identity).toBeNull();
    expect(eventsA.at(-1)?.reason).toBe('signed_out');

    // Sensitive keystore entries cleared on signOut
    const sealedAfterSignOut = await readFile(path.join(dirA, 'swarm', 'network', 'keystore.sealed.json'), 'utf8');
    expect(JSON.parse(sealedAfterSignOut).entries).toEqual({});

    await svcA.close();
    await svcB.close();
    await svcC.close();
  });

  it('implements contracts.ts Network: publish, list, streaming SSE request, T4 failure semantics, and target-side permission control (including local path)', async () => {
    const harness = createContractHarness();
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirC = await makeTempDir();

    const svcA = createNetworkService({
      dataDir: dirA,
      deviceName: 'Node-A',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
      accessPolicy: { agentAccess: 'full' },
    });
    const svcB = createNetworkService({
      dataDir: dirB,
      deviceName: 'Node-B',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
      accessPolicy: { agentAccess: 'full' },
    });
    const svcC = createNetworkService({
      dataDir: dirC,
      deviceName: 'Node-C',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
      accessPolicy: { agentAccess: 'full' },
    });

    const regA = await svcA.account.register({ requestId: 'r-a', accountId: 'bob' });
    await svcB.account.signIn({ requestId: 's-b', accountId: 'bob', networkId: regA.networkId, accountCredential: 'valid-direct-cred' });
    await svcC.account.signIn({ requestId: 's-c', accountId: 'bob', networkId: regA.networkId, accountCredential: 'valid-direct-cred' });

    const netA = svcA.requireNetwork();
    const netB = svcB.requireNetwork();
    const netC = svcC.requireNetwork();

    // Invalid service names (VPN/port/host-v1 smuggling) MUST be rejected synchronously
    expect(() => netB.publish('host-v1', {}, async () => new Response('no'))).toThrow(/invalid_service|service/i);
    expect(() => netB.publish('http://127.0.0.1:8080', {}, async () => new Response('no'))).toThrow(/invalid_service|service/i);

    // Publish two services on B; withdrawing one MUST NOT affect the other
    const mirror = netB.publish('catalog', { revision: 1 }, async () => new Response('mirror'));
    await netB.flushPublications();
    const original = netB.list('catalog')[0]!;
    await mirror.update!({ revision: 2 });
    expect(netB.list('catalog')).toMatchObject([{ id: original.id, metadata: { revision: 2 } }]);
    expect(await netA.syncService('catalog')).toMatchObject([{ id: original.id, metadata: { revision: 2 } }]);
    mirror();
    await netB.flushPublications();
    let callsOnB = 0;
    const unpubCatalogB = netB.publish('catalog', { role: 'b' }, async (req, caller) => {
      callsOnB += 1;
      const url = new URL(req.url);
      if (url.pathname === '/sse') {
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(`data: hello-${caller.principal.deviceId}\n\n`));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      if (url.pathname === '/rate-limit') {
        return Response.json({ error: 'too many requests' }, { status: 429 });
      }
      return Response.json({ servedBy: 'B', callerDevice: caller.principal.deviceId, spoofed: req.headers.get('x-tandem-principal') });
    });
    const unpubSessionB = netB.publish('session', { role: 'b-sess' }, async () => Response.json({ ok: 'session-b' }));

    let callsOnC = 0;
    const unpubCatalogC = netC.publish('catalog', { role: 'c' }, async (_req, caller) => {
      callsOnC += 1;
      return Response.json({ servedBy: 'C', callerDevice: caller.principal.deviceId });
    });

    await Promise.all([netB.flushPublications(), netC.flushPublications()]);
    const offers = await netA.syncService('catalog');
    expect(offers).toHaveLength(2);

    // 1) Empty eligible -> unavailable immediately
    try {
      await netA.request([], new Request('http://swarm.local/test'));
      expect.unreachable('empty eligible must throw unavailable');
    } catch (err) {
      expect(isSwarmNetworkError(err)).toBe(true);
      if (isSwarmNetworkError(err)) expect(err.code).toBe('unavailable');
    }

    // 2) Streaming SSE & spoofed header stripping + verified principal
    const offerB = offers.find((o) => o.instanceId === netB.self.instanceId)!;
    const offerC = offers.find((o) => o.instanceId === netC.self.instanceId)!;
    const sseRes = await netA.request([offerB], new Request('http://swarm.local/sse'));
    expect(sseRes.headers.get('content-type')).toBe('text/event-stream');
    expect(await sseRes.text()).toBe(`data: hello-${netA.self.deviceId}\n\n`);

    const normalRes = await netA.request(
      [offerB],
      new Request('http://swarm.local/check', { headers: { 'x-tandem-principal': 'evil-spoof' } }),
    );
    expect(await normalRes.json()).toEqual({ servedBy: 'B', callerDevice: netA.self.deviceId, spoofed: null });

    // 3) Real HTTP 429 returns verbatim without failover to C
    const beforeCallsC = callsOnC;
    const rlRes = await netA.request([offerB, offerC], new Request('http://swarm.local/rate-limit'));
    expect(rlRes.status).toBe(429);
    expect(callsOnC).toBe(beforeCallsC);

    // 4) T4: transportFailedBeforeDispatch on first route MUST automatically failover to second eligible candidate
    let failFirstOnce = true;
    harness.setOpenInterceptor(netA.self.instanceId, (route) => {
      if (failFirstOnce) {
        failFirstOnce = false;
        throw Object.assign(new Error(`dial failed to ${route.offerKey.instanceId}`), { code: 'transportFailedBeforeDispatch' });
      }
      return null;
    });
    const failoverRes = await netA.request([offerB, offerC], new Request('http://swarm.local/failover'));
    expect(failoverRes.status).toBe(200);
    const failoverJson = (await failoverRes.json()) as { servedBy: string };
    expect(['B', 'C']).toContain(failoverJson.servedBy);
    harness.setOpenInterceptor(netA.self.instanceId, undefined);

    // 5) T4: denied on first candidate MUST STOP immediately and NEVER failover to second candidate!
    const callsBeforeDenied = callsOnB + callsOnC;
    harness.setOpenInterceptor(netA.self.instanceId, () => {
      throw Object.assign(new Error('permission denied by target'), { code: 'denied' });
    });
    try {
      await netA.request([offerB, offerC], new Request('http://swarm.local/secret'));
      expect.unreachable('should have thrown denied');
    } catch (err) {
      expect(isSwarmNetworkError(err)).toBe(true);
      if (isSwarmNetworkError(err)) expect(err.code).toBe('denied');
    }
    expect(callsOnB + callsOnC).toBe(callsBeforeDenied);
    harness.setOpenInterceptor(netA.self.instanceId, undefined);

    // 6) T4: Local path executes identical target-side permission checks!
    const unpubLocalA = netA.publish('catalog', { role: 'local-a' }, async () => Response.json({ local: true }));
    await netA.flushPublications();
    const localOfferA = netA.list('catalog').find((o) => o.instanceId === netA.self.instanceId)!;
    expect(localOfferA).toBeDefined();

    // Tighten A's access policy to 'off' -> even local call to A MUST be rejected with denied!
    svcA.updateAccessPolicy({ agentAccess: 'off' });
    try {
      await netA.request([localOfferA], new Request('http://swarm.local/local-denied'));
      expect.unreachable('local call must enforce target-side policy');
    } catch (err) {
      expect(isSwarmNetworkError(err)).toBe(true);
      if (isSwarmNetworkError(err)) expect(err.code).toBe('denied');
    }
    unpubLocalA();

    // 7) Withdrawing catalog on B leaves session on B untouched
    unpubCatalogB();
    await netB.flushPublications();
    const remainingSession = await netA.syncService('session');
    expect(remainingSession.some((o) => o.instanceId === netB.self.instanceId)).toBe(true);

    // 8) T6 observability captured selected/ready/closed events without leaking credentials
    const obs: NetworkObservationEvent[] = [];
    const unsubObs = svcA.observe((e) => obs.push(e));
    harness.emitObserveByInstance(netA.self.instanceId, {
      streamId: 's_obs_1',
      kind: 'route_changed',
      service: 'catalog',
      previousPath: 'direct_tcp',
      path: 'relay',
      reason: 'wifi_switched',
    });
    expect(obs.some((e) => e.kind === 'route_changed' && e.previousPathKind === 'direct_tcp' && e.pathKind === 'relay')).toBe(true);
    expect(svcA.getObservations().some((e) => e.kind === 'ready')).toBe(true);
    unsubObs();

    unpubSessionB();
    unpubCatalogC();
    await svcA.close();
    await svcB.close();
    await svcC.close();
  });

  it('supports Effect v4 Scoped Layer and idempotent close with zero post-close callbacks', async () => {
    const harness = createContractHarness();
    const dir = await makeTempDir();
    const identityEvents: IdentityChangeEvent[] = [];

    const runtime = ManagedRuntime.make(
      SwarmNetworkServiceLive({
        dataDir: dir,
        profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
        sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
      }),
    );

    const service = await runtime.runPromise(
      Effect.gen(function* () {
        return yield* SwarmNetworkService;
      }),
    );

    service.onIdentityChange((ev) => identityEvents.push(ev));
    await service.account.register({ requestId: 'eff-reg-1', accountId: 'carol' });
    expect(service.getNetwork()).not.toBeNull();

    // Disposing Effect ManagedRuntime automatically calls service.close()
    await runtime.dispose();
    expect(service.getNetwork()).toBeNull();

    const countAfterClose = identityEvents.length;
    // Re-entrant close is safe and emits no extra callbacks
    await service.close();
    expect(identityEvents.length).toBe(countAfterClose);
  });

  it('never retries another candidate on delivery_unknown or stale_offer, and immediately aborts in-flight streams on policy tighten or revoke', async () => {
    const harness = createContractHarness();
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirC = await makeTempDir();

    const svcA = createNetworkService({
      dataDir: dirA,
      deviceName: 'Node-A',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_edge_a_0001' },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
      accessPolicy: { agentAccess: 'full' },
    });
    const svcB = createNetworkService({
      dataDir: dirB,
      deviceName: 'Node-B',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_edge_b_0002' },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
      accessPolicy: { agentAccess: 'full' },
    });
    const svcC = createNetworkService({
      dataDir: dirC,
      deviceName: 'Node-C',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_edge_c_0003' },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
      accessPolicy: { agentAccess: 'full' },
    });

    const regA = await svcA.account.register({ requestId: 'r-edge-a', accountId: 'dave' });
    await svcB.account.signIn({ requestId: 's-edge-b', accountId: 'dave', networkId: regA.networkId, accountCredential: 'valid-direct-cred' });
    await svcC.account.signIn({ requestId: 's-edge-c', accountId: 'dave', networkId: regA.networkId, accountCredential: 'valid-direct-cred' });

    const netA = svcA.requireNetwork();
    const netB = svcB.requireNetwork();
    const netC = svcC.requireNetwork();

    let cCalls = 0;
    let bStreamStarted!: () => void;
    const bStreamReady = new Promise<void>((r) => {
      bStreamStarted = r;
    });

    const unpubB = netB.publish('provider', {}, async (req, caller) => {
      const url = new URL(req.url);
      if (url.pathname === '/long-sse') {
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('data: start\n\n'));
              bStreamStarted();
              caller.signal.addEventListener('abort', () => {
                try {
                  controller.error(new Error('aborted'));
                } catch {
                  // already closed
                }
              });
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return Response.json({ ok: 'B' });
    });

    const unpubC = netC.publish('provider', {}, async () => {
      cCalls += 1;
      return Response.json({ ok: 'C' });
    });

    await Promise.all([netB.flushPublications(), netC.flushPublications()]);
    const offers = await netA.syncService('provider');
    const offerB = offers.find((o) => o.instanceId === netB.self.instanceId)!;
    const offerC = offers.find((o) => o.instanceId === netC.self.instanceId)!;

    // 1) delivery_unknown after first business byte written MUST NOT failover to C!
    harness.setOpenInterceptor(netA.self.instanceId, (route) => {
      if (route.offerKey.instanceId === netB.self.instanceId) {
        const pipe = createServicePipe();
        return {
          streamId: 's_drop_after_write',
          route,
          peer: netB.self,
          readServiceFrame: pipe.read,
          writeServiceFrame: async (_type, payload) => {
            // Accept first business write, then immediately break return channel!
            pipe.fail(new Error('tcp_reset_mid_flight'));
            return 9 + payload.length;
          },
          shutdownWrite: async () => {},
          cancel: async () => {},
          close: async () => {},
        };
      }
      return null;
    });

    const cBeforeUnknown = cCalls;
    try {
      await netA.request([offerB, offerC], new Request('http://swarm.local/pay', { method: 'POST', body: 'charge-once' }));
      expect.unreachable('must throw delivery_unknown');
    } catch (err) {
      expect(isSwarmNetworkError(err)).toBe(true);
      if (isSwarmNetworkError(err)) {
        expect(err.code).toBe('delivery_unknown');
        expect(err.lastKnownOffset).toBeGreaterThan(0);
      }
    }
    expect(cCalls).toBe(cBeforeUnknown);
    harness.setOpenInterceptor(netA.self.instanceId, undefined);

    // 2) stale_offer on open MUST stop without silent failover and invalidate stale offer
    harness.setOpenInterceptor(netA.self.instanceId, () => {
      throw Object.assign(new Error('generation expired'), { code: 'stale_offer' });
    });
    try {
      await netA.request([offerB, offerC], new Request('http://swarm.local/stale'));
      expect.unreachable('must throw stale_offer');
    } catch (err) {
      expect(isSwarmNetworkError(err)).toBe(true);
      if (isSwarmNetworkError(err)) expect(err.code).toBe('stale_offer');
    }
    expect(cCalls).toBe(cBeforeUnknown);
    harness.setOpenInterceptor(netA.self.instanceId, undefined);

    // Re-sync so offerB is back in directory, then test live policy tightening mid-SSE stream!
    const refreshed = await netA.syncService('provider');
    const freshOfferB = refreshed.find((o) => o.instanceId === netB.self.instanceId)!;
    const sseRes = await netA.request([freshOfferB], new Request('http://swarm.local/long-sse'));
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toBe('data: start\n\n');
    await bStreamReady;

    // Tighten B's policy to block A's device -> in-flight SSE stream MUST terminate immediately!
    svcB.updateAccessPolicy({ blockedDevices: [netA.self.deviceId] });
    await expect(reader.read()).rejects.toThrow();

    // Test account recovery after signOut
    await svcA.account.signOut({ confirmRecoveryOrTransfer: true });
    expect(svcA.getNetwork()).toBeNull();
    const recovered = await svcA.account.recover({
      requestId: 'rec-1',
      accountId: 'dave',
      networkId: regA.networkId,
      accountRecoveryKey: regA.accountRecoveryKey,
      expectedEpoch: harness.getEpoch(),
    });
    expect(recovered.state).toBe('active');
    expect(svcA.getNetwork()?.self.accountId).toBe('dave');

    // Old Network handle from before signOut MUST remain closed; new active Network comes from requireNetwork()
    await expect(netA.syncService('usage')).rejects.toThrow(/closed/i);
    const recoveredNetA = svcA.requireNetwork();
    svcB.updateAccessPolicy({ blockedDevices: [] });

    // Publish required Yuri swarm named services: usage, fleet, swarm.automation.source, swarm.automation.worker
    const requiredServiceNames = ['usage', 'fleet', 'swarm.automation.source', 'swarm.automation.worker'] as const;
    const extraUnsubs = requiredServiceNames.map((svcName) =>
      netB.publish(svcName, { svc: svcName }, async () => Response.json({ service: svcName })),
    );
    await netB.flushPublications();
    for (const svcName of requiredServiceNames) {
      const found = await recoveredNetA.syncService(svcName);
      expect(found.some((o) => o.service === svcName && o.instanceId === netB.self.instanceId)).toBe(true);
      const reply = await recoveredNetA.request(found, new Request(`http://swarm.local/${svcName}`));
      expect(await reply.json()).toEqual({ service: svcName });
    }
    for (const u of extraUnsubs) u();

    unpubB();
    unpubC();
    await svcA.close();
    await svcB.close();
    await svcC.close();
  });

  it('never discovers SDK or native library from process.cwd() or arbitrary sibling/ancestor directories when unconfigured', async () => {
    const dir = await makeTempDir();
    // Without explicit sdkModulePath or env vars, loadTandemSdk MUST NOT wander into sibling repos or cwd
    const prevYuriSdk = process.env.YURI_TANDEM_SDK_PATH;
    const prevTandemSdk = process.env.TANDEM_SDK_PATH;
    delete process.env.YURI_TANDEM_SDK_PATH;
    delete process.env.TANDEM_SDK_PATH;
    try {
      const svc = createNetworkService({ dataDir: dir });
      const st = await svc.status();
      expect(st).toMatchObject({
        available: false,
        connected: false,
        devices: [],
        reason: 'sdk_unavailable',
      });
      await svc.close();
    } finally {
      if (prevYuriSdk !== undefined) process.env.YURI_TANDEM_SDK_PATH = prevYuriSdk;
      if (prevTandemSdk !== undefined) process.env.TANDEM_SDK_PATH = prevTandemSdk;
    }
  });

  it('loads a real ES module from sdkModulePath and validates exported ABI major & capability bitmask', async () => {
    const dir = await makeTempDir();
    const modPath = path.join(dir, 'tandem-sdk-module.ts');
    await writeFile(
      modPath,
      `
export const TANDEM_ABI_MAJOR = 1;
export const TANDEM_ABI_MINOR = 0;
export const TANDEM_CAPABILITIES = (1n << 0n) | (1n << 1n) | (1n << 2n) | (1n << 3n);
export const Tandem = {
  async open() {
    return {
      account: {
        async register() { throw new Error('unused'); },
        async signIn() { throw new Error('unused'); },
        async listPending() { return []; },
        async approve() { throw new Error('unused'); },
        async reject() { throw new Error('unused'); },
        async claimDecision() { return { state: 'pending' }; },
        async revoke() { throw new Error('unused'); },
        async recover() { throw new Error('unused'); },
        async signOut() {},
        async status() {
          return { available: true, connected: false, membershipEpoch: 0, devices: [], reason: 'not_signed_in' };
        },
      },
      async join() { throw new Error('unused'); },
      async publish() { throw new Error('unused'); },
      watch() { return { subscribe() { return () => {}; }, close() {} }; },
      select() { return []; },
      async open() { throw new Error('unused'); },
      observe() { return { subscribe() { return () => {}; }, close() {} }; },
      async close() {},
    };
  },
};
`,
    );

    const svc = createNetworkService({
      dataDir: dir,
      sdkModulePath: modPath,
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: 'b'.repeat(64) },
    });

    const st = await svc.status();
    expect(st).toMatchObject({
      available: true,
      connected: false,
      devices: [],
      reason: 'not_signed_in',
      abiVersion: { major: 1, minor: 0 },
    });
    expect(st.capabilities).toEqual(['account', 'services', 'stream', 'observe']);
    await svc.close();
  });

  it('proactively emits onIdentityChange(null) on revocation event and membership expiry without calling status(), and populates status.devices[].services from active directory offers', async () => {
    const harness = createContractHarness();
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();

    // Test 1: Proactive self-revocation via observe() (including TN's 12-char truncated nodeAlias) WITHOUT calling status()
    const svcA = createNetworkService({
      dataDir: dirA,
      deviceName: 'Rev-A',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_rev_a_0001' },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
    });
    const svcB = createNetworkService({
      dataDir: dirB,
      deviceName: 'Rev-B',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_rev_b_0002' },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
    });

    const regA = await svcA.account.register({ requestId: 'r-pro-a', accountId: 'eve' });
    await svcB.account.signIn({
      requestId: 's-pro-b',
      accountId: 'eve',
      networkId: regA.networkId,
      accountCredential: 'valid-direct-cred',
    });

    const netB = svcB.requireNetwork();
    const unpubFolioB = netB.publish('folio', { scope: 'usage' }, async () => Response.json({ ok: true }));
    await netB.flushPublications();

    // Even if SDK account.status() returned services: [], status().devices[].services MUST include 'folio'!
    const stA = await svcA.status();
    const devBEntry = stA.devices.find((d) => d.deviceId === netB.self.deviceId);
    expect(devBEntry?.services).toContain('folio');

    // Subscribe on B for proactive revocation WITHOUT B ever calling status()!
    const eventsB: IdentityChangeEvent[] = [];
    let revokedNotified!: () => void;
    const revokedPromise = new Promise<void>((resolve) => {
      revokedNotified = resolve;
    });
    svcB.onIdentityChange((ev) => {
      eventsB.push(ev);
      if (ev.identity === null && ev.reason === 'revoked') {
        revokedNotified();
      }
    });

    // Authoritatively revoke B from A, then simulate Tandem eventWs pushing TN's redacted ObserveEvent on B!
    await svcA.account.revoke({
      requestId: 'rev-pro-b',
      targetDeviceId: netB.self.deviceId,
      expectedEpoch: stA.membershipEpoch!,
    });
    harness.emitObserveByInstance(netB.self.instanceId, {
      streamId: 'membership',
      kind: 'closed',
      service: 'account',
      nodeAlias: netB.self.deviceId.slice(0, 12),
      reason: 'revoked',
    });

    await Promise.race([
      revokedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for proactive revoked onIdentityChange')), 1000)),
    ]);
    expect(svcB.getNetwork()).toBeNull();
    expect(eventsB.at(-1)).toMatchObject({ identity: null, reason: 'revoked', network: null });

    unpubFolioB();
    await svcA.close();
    await svcB.close();

    // Test 2: Proactive membership expiry timer emits onIdentityChange(null, 'expired') WITHOUT calling status()
    const dirExp = await makeTempDir();
    const shortTtlDriver: TandemSdkDriver = {
      info: {
        abiMajor: 1,
        abiMinor: 0,
        capabilities: ['account', 'services', 'stream', 'observe'],
      },
      async open(appId, profile) {
        const principal: TandemPrincipal = {
          issuerId: profile.issuerId,
          accountId: 'exp-user',
          networkId: 'net-exp',
          appId,
          deviceId: 'dev_exp_1',
          instanceId: profile.instanceId,
        };
        const membership: TandemMembership = {
          principal,
          membershipEpoch: 1,
          allowedServices: ['*'],
          issuedAt: Date.now(),
          expiresAt: Date.now() + 80, // expires in 80ms!
        };
        let signedIn = false;
        return {
          account: {
            async register() {
              signedIn = true;
              return { membership, networkId: 'net-exp', accountRecoveryKey: 'rec-exp', appInstanceGrant: 'grant-exp' };
            },
            async signIn() {
              return { state: 'pending' };
            },
            async listPending() {
              return [];
            },
            async approve() {
              throw new Error('unused');
            },
            async reject() {
              throw new Error('unused');
            },
            async claimDecision() {
              return { state: 'pending' };
            },
            async revoke() {
              throw new Error('unused');
            },
            async recover() {
              throw new Error('unused');
            },
            async signOut() {
              signedIn = false;
            },
            async status() {
              return {
                available: true,
                connected: signedIn,
                ...(signedIn ? { self: principal } : {}),
                membershipEpoch: 1,
                devices: signedIn ? [{ deviceId: principal.deviceId, name: 'Exp', online: true, services: [] }] : [],
              };
            },
          },
          async join() {
            return membership;
          },
          async publish() {
            return { async update() {}, async renew() {}, async withdraw() {} };
          },
          watch() {
            return { subscribe() { return () => {}; }, close() {} };
          },
          select() {
            return [];
          },
          async open() {
            throw new Error('unused');
          },
          observe() {
            return { subscribe() { return () => {}; }, close() {} };
          },
          async close() {},
        };
      },
    };

    const svcExp = createNetworkService({
      dataDir: dirExp,
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: shortTtlDriver, source: 'short-ttl' }),
      policy: { preloadServices: [] },
    });
    const expEvents: IdentityChangeEvent[] = [];
    let expiredNotified!: () => void;
    const expiredPromise = new Promise<void>((resolve) => {
      expiredNotified = resolve;
    });
    svcExp.onIdentityChange((ev) => {
      expEvents.push(ev);
      if (ev.identity === null && ev.reason === 'expired') expiredNotified();
    });

    await svcExp.account.register({ requestId: 'reg-exp', accountId: 'exp-user' });
    expect(svcExp.getNetwork()).not.toBeNull();

    await Promise.race([
      expiredPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for proactive expired onIdentityChange')), 1000)),
    ]);
    expect(svcExp.getNetwork()).toBeNull();
    expect(expEvents.at(-1)).toMatchObject({ identity: null, reason: 'expired', network: null });
    await svcExp.close();
  });

  it('YR02 replays cancellation, disable, re-enable and late ready with no unauthorized delivery', async () => {
    const harness = createContractHarness();
    let notifyOpened!: () => void;
    let resume: (() => void) | undefined;
    let release: Promise<void>;
    const driver: TandemSdkDriver = {
      info: harness.driver.info,
      async open(...args) {
        const base = await harness.driver.open(...args);
        return {
          ...base,
          select: (offers, options) => base.select(offers, options).map(route => ({ ...route, path: 'relay' })),
          async open(...params) {
            const stream = await base.open(...params);
            notifyOpened();
            await release;
            return stream;
          },
        };
      },
    };
    const start = async (instanceId: string) => createNetworkService({
      dataDir: await makeTempDir(),
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId },
      sdkLoader: async () => ({ ok: true, driver, source: 'delayed-relay' }),
    });
    const a = await start('inst_late_a_0001');
    const b = await start('inst_late_b_0002');
    try {
      const { networkId } = await a.account.register({ requestId: 'late-a', accountId: 'late-acct' });
      await b.account.signIn({ requestId: 'late-b', accountId: 'late-acct', networkId, accountCredential: 'valid-direct-cred' });
      let calls = 0;
      b.requireNetwork().publish('provider', {}, async () => Response.json(++calls));
      await b.requireNetwork().flushPublications();
      const network = a.requireNetwork();
      const offers = await network.syncService('provider');
      const invoke = () => network.request(offers, new Request('http://swarm.local/invoke'));
      const seedCount = process.env.YURI_SWARM_NIGHTLY === '1' ? 1000 : 32;
      for (let seed = 0; seed < seedCount; seed++) {
        const opened = new Promise<void>(resolve => { notifyOpened = resolve; });
        release = new Promise<void>(resolve => { resume = resolve; });
        const cancel = new AbortController();
        const paths: string[] = [];
        const pending = network.request(offers, new Request('http://swarm.local/invoke', { signal: cancel.signal }),
          route => paths.push(route)).then(() => 'delivered', e => e.code);
        await opened;
        // All actions in a row have the same logical timestamp. Only the release order changes.
        const actions = seed === 0 ? ['cancel', 'ready'] : ['disable', 'enable'];
        if (seed > 0) {
          let state = seed;
          const index = (n: number) => {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            return Math.floor(state / 0x100000000 * n);
          };
          for (let i = 0; i < seed % 7; i++) {
            actions.splice(index(actions.length + 1), 0, ['cancel', 'enable', 'disable'][index(3)]!);
          }
          actions.splice(index(actions.length + 1), 0, 'ready');
        }
        const trace = `seed=${seed} ${actions.join(' -> ')}`;
        const policies: Promise<void>[] = [];
        for (const action of actions) {
          if (action === 'ready') resume!();
          else if (action === 'cancel') cancel.abort();
          else policies.push(a.setRelayTransit(action === 'enable'));
        }
        await Promise.all(policies);
        expect(['cancelled', 'unavailable'], trace).toContain(await pending);
        expect(paths, trace).toEqual([]);
        expect(calls, trace).toBe(0);
        expect(network.trafficSample?.().active, trace).toBe(0);
        await a.setRelayTransit(true);
      }
      expect(await (await invoke()).json()).toBe(1);
      const before = harness.openAttempts.length;
      const stop = a.observe(event => {
        if (event.kind === 'selected') void a.setRelayTransit(false);
      });
      await expect(invoke()).rejects.toMatchObject({ code: 'unavailable' });
      stop();
      expect(harness.openAttempts.length).toBe(before);
      expect(calls).toBe(1);
    } finally {
      resume?.();
      await Promise.all([a.close(), b.close()]);
    }
  });

  it('enforces setRelayTransit(false) on outbound open, inbound accept, in-flight relay SSE streams, and mid-stream route_changed to relay while preserving direct paths', async () => {
    const harness = createContractHarness();
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirC = await makeTempDir();

    // Customize harness select/open so node C is relay-only while node B is direct_tcp
    const origSelect = harness.driver.open;
    const relayAwareDriver: TandemSdkDriver = {
      info: harness.driver.info,
      async open(appId, profile, keyStore, policy) {
        const base = await origSelect.call(harness.driver, appId, profile, keyStore, policy);
        return {
          ...base,
          select(eligibleOffers, selectOpts) {
            return base.select(eligibleOffers, selectOpts).map((r) =>
              r.offerKey.instanceId === 'inst_relay_c_0003' ? { ...r, path: 'relay' } : r,
            );
          },
        };
      },
    };

    const svcA = createNetworkService({
      dataDir: dirA,
      deviceName: 'RelayTest-A',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_relay_a_0001' },
      sdkLoader: async () => ({ ok: true, driver: relayAwareDriver, source: 'relay-harness' }),
    });
    const svcB = createNetworkService({
      dataDir: dirB,
      deviceName: 'RelayTest-B-Direct',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_relay_b_0002' },
      sdkLoader: async () => ({ ok: true, driver: relayAwareDriver, source: 'relay-harness' }),
    });
    const svcC = createNetworkService({
      dataDir: dirC,
      deviceName: 'RelayTest-C-RelayOnly',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_relay_c_0003' },
      sdkLoader: async () => ({ ok: true, driver: relayAwareDriver, source: 'relay-harness' }),
    });

    const regA = await svcA.account.register({ requestId: 'rt-reg-a', accountId: 'relay-acct' });
    await svcB.account.signIn({ requestId: 'rt-si-b', accountId: 'relay-acct', networkId: regA.networkId, accountCredential: 'valid-direct-cred' });
    await svcC.account.signIn({ requestId: 'rt-si-c', accountId: 'relay-acct', networkId: regA.networkId, accountCredential: 'valid-direct-cred' });

    const netA = svcA.requireNetwork();
    const netB = svcB.requireNetwork();
    const netC = svcC.requireNetwork();

    let cHandlerCalls = 0;
    let cSseStarted!: () => void;
    const cSseReady = new Promise<void>((r) => {
      cSseStarted = r;
    });
    let bSseSendSecond!: () => void;
    const bSseGate = new Promise<void>((r) => {
      bSseSendSecond = r;
    });

    const unsubB = netB.publish('folio', { kind: 'direct' }, async (req) => {
      if (new URL(req.url).pathname === '/sse') {
        const enc = new TextEncoder();
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(enc.encode('data: b-1\n\n'));
              await bSseGate;
              controller.enqueue(enc.encode('data: b-2\n\n'));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return Response.json({ servedBy: 'B-direct' });
    });

    const unsubC = netC.publish('folio', { kind: 'relay' }, async (req, caller) => {
      cHandlerCalls += 1;
      if (new URL(req.url).pathname === '/sse') {
        const enc = new TextEncoder();
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(enc.encode('data: c-relay-1\n\n'));
              cSseStarted();
              caller.signal.addEventListener('abort', () => {
                try {
                  controller.error(new Error('relay_transit_disabled'));
                } catch {
                  // already closed
                }
              });
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return Response.json({ servedBy: 'C-relay' });
    });

    await Promise.all([netB.flushPublications(), netC.flushPublications()]);
    const offers = await netA.syncService('folio');
    const offerB = offers.find((o) => o.instanceId === netB.self.instanceId)!;
    const offerC = offers.find((o) => o.instanceId === netC.self.instanceId)!;

    // 1) Relay allowed by default: open live SSE streams on BOTH B (direct) and C (relay)
    expect(svcA.getRelayTransit()).toBe(true);
    const sseB = await netA.request([offerB], new Request('http://swarm.local/sse'));
    const readerB = sseB.body!.getReader();
    expect(new TextDecoder().decode((await readerB.read()).value)).toBe('data: b-1\n\n');

    const sseC = await netA.request([offerC], new Request('http://swarm.local/sse'));
    const readerC = sseC.body!.getReader();
    expect(new TextDecoder().decode((await readerC.read()).value)).toBe('data: c-relay-1\n\n');
    await cSseReady;

    // 2) Disable relay transit mid-flight via NetworkService.setRelayTransit(false)!
    await svcA.setRelayTransit(false);
    expect(svcA.getRelayTransit()).toBe(false);

    // In-flight relay SSE to C MUST abort immediately!
    await expect(readerC.read()).rejects.toThrow();

    // In-flight direct SSE to B MUST remain alive and finish normally!
    bSseSendSecond();
    expect(new TextDecoder().decode((await readerB.read()).value)).toBe('data: b-2\n\n');
    expect((await readerB.read()).done).toBe(true);

    // 3) New outbound request to relay-only C MUST fail with unavailable without calling open()!
    const opensBefore = harness.openAttempts.length;
    try {
      await netA.request([offerC], new Request('http://swarm.local/blocked'));
      expect.unreachable('relay-only request must fail when relay transit is disabled');
    } catch (err) {
      expect(isSwarmNetworkError(err)).toBe(true);
      if (isSwarmNetworkError(err)) expect(err.code).toBe('unavailable');
    }
    expect(harness.openAttempts.length).toBe(opensBefore);

    // 4) Mixed [offerC(relay), offerB(direct)] skips relay and succeeds via direct B!
    const mixedRes = await netA.request([offerC, offerB], new Request('http://swarm.local/ping'));
    expect(await mixedRes.json()).toEqual({ servedBy: 'B-direct' });

    // 5) Inbound enforcement: re-enable relay on A, disable relay on target C -> C rejects before handler!
    await svcA.setRelayTransit(true);
    await svcC.setRelayTransit(false);
    const cCallsBefore = cHandlerCalls;
    try {
      await netA.request([offerC], new Request('http://swarm.local/inbound-blocked'));
      expect.unreachable('target C with relay disabled must reject incoming relay stream');
    } catch (err) {
      expect(isSwarmNetworkError(err)).toBe(true);
      if (isSwarmNetworkError(err)) expect(err.code).toBe('denied');
    }
    expect(cHandlerCalls).toBe(cCallsBefore);

    // 6) Mid-stream route_changed onto 'relay' while setRelayTransit(false) MUST immediately cancel the active stream!
    await svcA.setRelayTransit(false);
    let bSwitchGateResolve!: () => void;
    const bSwitchGate = new Promise<void>((r) => {
      bSwitchGateResolve = r;
    });
    const unsubSwitchB = netB.publish('session', { kind: 'switch' }, async (_req, caller) => {
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(enc.encode('data: direct-before-switch\n\n'));
            bSwitchGateResolve();
            caller.signal.addEventListener('abort', () => {
              try {
                controller.error(new Error('aborted'));
              } catch {
                // closed
              }
            });
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    });
    await netB.flushPublications();
    const sessOffers = await netA.syncService('session');
    const sessRes = await netA.request(sessOffers, new Request('http://swarm.local/stream'));
    const sessReader = sessRes.body!.getReader();
    expect(new TextDecoder().decode((await sessReader.read()).value)).toBe('data: direct-before-switch\n\n');
    await bSwitchGate;
    // Find the active streamId from ready observation and emit route_changed -> relay!
    const readyObs = svcA.getObservations().filter((e) => e.kind === 'ready' && e.service === 'session').at(-1);
    expect(readyObs?.streamId).toBeDefined();
    harness.emitObserveByInstance(netA.self.instanceId, {
      streamId: readyObs!.streamId,
      kind: 'route_changed',
      service: 'session',
      previousPath: 'direct_tcp',
      path: 'relay',
      reason: 'wifi_lost',
    });
    await expect(sessReader.read()).rejects.toThrow();
    unsubSwitchB();

    // 7) Re-enable relay on A and C (via SwarmNetwork.setAllowRelayTransit alias used by monitor) -> succeeds again!
    await svcA.setRelayTransit(true);
    await netC.setAllowRelayTransit(true);
    expect(svcC.getRelayTransit()).toBe(true);
    const restoredRelayRes = await netA.request([offerC], new Request('http://swarm.local/restored'));
    expect(await restoredRelayRes.json()).toEqual({ servedBy: 'C-relay' });

    unsubB();
    unsubC();
    await svcA.close();
    await svcB.close();
    await svcC.close();
  });

  it('never revokes self or wipes credentials from a truncated nodeAlias prefix alone without authoritative status confirmation', async () => {
    const harness = createContractHarness();
    const dirA = await makeTempDir();

    const svcA = createNetworkService({
      dataDir: dirA,
      deviceName: 'PrefixSafe-A',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_prefix_a_0001' },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
    });

    await svcA.account.register({ requestId: 'ps-reg-a', accountId: 'prefix-acct' });
    const netA = svcA.requireNetwork();
    const events: IdentityChangeEvent[] = [];
    svcA.onIdentityChange((ev) => events.push(ev));

    // Emit a redacted/truncated nodeAlias matching A's prefix while authority STILL lists A as active!
    harness.emitObserveByInstance(netA.self.instanceId, {
      streamId: 'membership',
      kind: 'closed',
      service: 'account',
      nodeAlias: netA.self.deviceId.slice(0, 12),
      reason: 'revoked',
    });

    await new Promise((r) => setTimeout(r, 60));

    // Authority still lists A as active -> MUST NOT revoke A, MUST NOT fire onIdentityChange(null), MUST NOT delete keystore!
    expect(svcA.getNetwork()).not.toBeNull();
    expect(events.some((e) => e.identity === null)).toBe(false);
    const sealed = JSON.parse(await readFile(path.join(dirA, 'swarm', 'network', 'keystore.sealed.json'), 'utf8')) as {
      entries: Record<string, unknown>;
    };
    expect(Object.keys(sealed.entries).length).toBeGreaterThan(0);

    await svcA.close();
  });

  it('shares snapshot reconciliation across repeated status reads without suppressing explicit discovery', async () => {
    const harness = createContractHarness();
    let reads = 0;
    let clock = Date.now();
    const driver: TandemSdkDriver = {
      info: harness.driver.info,
      async open(...args) {
        const base = await harness.driver.open(...args);
        const empty: TandemOffer[] = [];
        return { ...base, getCachedOffers: () => empty, async refreshOffers() { reads++; return empty; } };
      },
    };
    const svc = createNetworkService({ dataDir: await makeTempDir(), now: () => clock,
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      policy: { preloadServices: ['catalog', 'folio'] },
      sdkLoader: async () => ({ ok: true, driver, source: 'snapshot' }) });
    try {
      await svc.account.register({ accountId: 'snapshot' });
      await Promise.all(Array.from({ length: 50 }, () => svc.status()));
      await svc.status();
      expect(reads).toBe(2);
      await Promise.all(Array.from({ length: 50 }, () => svc.requireNetwork().syncService('folio')));
      expect(reads).toBe(3);
      clock += 15000;
      await svc.status();
      expect(reads).toBe(5);
    } finally { await svc.close(); }
  });

  it('automatically recovers login state after directory outage (both runtime transient status failure and offline startup) without wiping credentials', async () => {
    const harness = createContractHarness();
    const dirA = await makeTempDir();
    let directoryDown = false;
    let denyJoinOnce = false;

    const flakyDriver: TandemSdkDriver = {
      info: harness.driver.info,
      async open(appId, profile, keyStore, policy) {
        const base = await harness.driver.open(appId, profile, keyStore, policy);
        return {
          ...base,
          account: {
            ...base.account,
            async status() {
              if (directoryDown) {
                return {
                  available: false,
                  connected: false,
                  membershipEpoch: 0,
                  devices: [],
                  reason: 'Directory request failed: offline',
                };
              }
              return base.account.status();
            },
          },
          async join(networkId, grant, claimedAppId) {
            if (denyJoinOnce) {
              denyJoinOnce = false;
              throw Object.assign(new Error('Join denied'), { code: 'denied' });
            }
            if (directoryDown) {
              throw Object.assign(new Error('Directory offline'), { code: 'unavailable' });
            }
            return base.join(networkId, grant, claimedAppId);
          },
        };
      },
    };

    const svcA = createNetworkService({
      dataDir: dirA,
      deviceName: 'Reconnect-A',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_reconn_a_0001' },
      policy: { allowOfflineDirect: false, reconnectIntervalMs: 40 },
      sdkLoader: async () => ({ ok: true, driver: flakyDriver, source: 'flaky' }),
    });

    // 1) Sign in normally
    const reg = await svcA.account.register({ requestId: 'rc-reg-1', accountId: 'reconn-acct' });
    expect(svcA.getNetwork()?.self.accountId).toBe('reconn-acct');
    const savedDeviceId = svcA.requireNetwork().self.deviceId;

    // 2) Directory goes down -> calling status() MUST NOT permanently sign out or wipe keystore!
    directoryDown = true;
    const offlineStatus = await svcA.status();
    expect(offlineStatus.connected).toBe(false);
    expect(offlineStatus.reason).toBe('directory_offline');
    const sealedDuringOutage = JSON.parse(await readFile(path.join(dirA, 'swarm', 'network', 'keystore.sealed.json'), 'utf8')) as {
      entries: Record<string, unknown>;
    };
    expect(Object.keys(sealedDuringOutage.entries).length).toBeGreaterThan(0);

    // 3) Directory comes back online -> automatic reconnect restores original login state WITHOUT re-signing in!
    const restoredRuntime = new Promise<IdentityChangeEvent>((resolve) => {
      svcA.onIdentityChange((ev) => {
        if (ev.identity && ev.reason === 'restored') resolve(ev);
      });
    });
    denyJoinOnce = true;
    directoryDown = false;
    expect((await svcA.status()).accountState).not.toBe('revoked');

    const restoredEv = await Promise.race([
      restoredRuntime,
      new Promise<IdentityChangeEvent>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for runtime auto-reconnect')), 1500)),
    ]);
    expect(restoredEv.identity?.deviceId).toBe(savedDeviceId);
    expect(svcA.getNetwork()).not.toBeNull();
    expect((await svcA.status()).connected).toBe(true);
    await svcA.close();

    // 4) Startup while directory is down -> restores automatically once directory comes back!
    directoryDown = true;
    const svcARestarted = createNetworkService({
      dataDir: dirA,
      deviceName: 'Reconnect-A',
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_reconn_a_0001' },
      policy: { allowOfflineDirect: false, reconnectIntervalMs: 40 },
      sdkLoader: async () => ({ ok: true, driver: flakyDriver, source: 'flaky' }),
    });
    // Persist session grant in harness driver so restart knows there is a persisted session
    const bootEvents: IdentityChangeEvent[] = [];
    const bootRestored = new Promise<void>((resolve) => {
      svcARestarted.onIdentityChange((ev) => {
        bootEvents.push(ev);
        if (ev.identity && ev.reason === 'restored') resolve();
      });
    });
    await svcARestarted.ready();
    expect(svcARestarted.getNetwork()).toBeNull();
    expect((await svcARestarted.status()).reason).toBe('directory_offline');

    // Bring directory back online and wait for automatic restoration
    // Note: in harness, register caches membership in memory; re-attach membership on harness node via signIn-free restore
    const reopenedNode = harness.nodes.get('inst_reconn_a_0001');
    if (reopenedNode) {
      reopenedNode.membership = {
        principal: reg.self,
        membershipEpoch: 1,
        allowedServices: ['*'],
        issuedAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
      };
    }
    directoryDown = false;
    await Promise.race([
      bootRestored,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for offline-boot auto-reconnect')), 1500)),
    ]);
    expect(svcARestarted.getNetwork()?.self.deviceId).toBe(savedDeviceId);
    expect((await svcARestarted.status()).connected).toBe(true);
    await svcARestarted.close();
  });

  it('uses bounded multi-path openRoutes strictly per target (deviceId, instanceId) within eligible & relay-policy routes without cross-instance parallel probing', async () => {
    const harness = createContractHarness();
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirC = await makeTempDir();

    const openRoutesBatches: Array<Array<{ instanceId: string; path: string }>> = [];
    let rejectDirect = false;
    let clock = Date.now();
    const origOpen = harness.driver.open;

    const multiPathDriver: TandemSdkDriver = {
      info: harness.driver.info,
      async open(appId, profile, keyStore, policy) {
        const base = await origOpen.call(harness.driver, appId, profile, keyStore, policy);
        return {
          ...base,
          capabilities: 0x1ffn,
          select(eligibleOffers, selectOpts) {
            const ranked = base.select(eligibleOffers, selectOpts);
            const expanded: TandemRoute[] = [];
            for (const r of ranked) {
              if (r.offerKey.instanceId === 'inst_mp_b_0002') {
                expanded.push({ ...r, path: 'lan' }, { ...r, path: 'ipv6' }, { ...r, path: 'relay' });
              } else {
                expanded.push({ ...r, path: 'lan' }, { ...r, path: 'relay' });
              }
            }
            return expanded;
          },
          async openRoutes(routes, purpose, grant, signal) {
            openRoutesBatches.push(routes.map((r) => ({ instanceId: r.offerKey.instanceId, path: r.path })));
            // Every batch passed to openRoutes MUST target a single (deviceId, instanceId)!
            const uniqueInstances = new Set(routes.map((r) => `${r.offerKey.deviceId}:${r.offerKey.instanceId}`));
            expect(uniqueInstances.size).toBe(1);
            if (rejectDirect && routes.every(route => route.path !== 'relay')) throw Object.assign(new Error('direct unavailable'), { code: 'transportFailedBeforeDispatch' });
            // Simulate first route failing before dispatch and second route succeeding
            for (let i = 0; i < routes.length; i++) {
              if (i === 0 && routes.length > 1) continue;
              return base.open(routes[i]!, purpose, grant, signal);
            }
            throw Object.assign(new Error('all failed'), { code: 'transportFailedBeforeDispatch' });
          },
        };
      },
    };

    const svcA = createNetworkService({
      dataDir: dirA,
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_mp_a_0001' },
      now: () => clock,
      policy: { routingMode: 'adaptive' },
      sdkLoader: async () => ({ ok: true, driver: multiPathDriver, source: 'mp' }),
    });
    const svcB = createNetworkService({
      dataDir: dirB,
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_mp_b_0002' },
      sdkLoader: async () => ({ ok: true, driver: multiPathDriver, source: 'mp' }),
    });
    const svcC = createNetworkService({
      dataDir: dirC,
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_mp_c_0003' },
      sdkLoader: async () => ({ ok: true, driver: multiPathDriver, source: 'mp' }),
    });

    const reg = await svcA.account.register({ requestId: 'mp-reg', accountId: 'mp-acct' });
    await svcB.account.signIn({ requestId: 'mp-b', accountId: 'mp-acct', networkId: reg.networkId, accountCredential: 'valid-direct-cred' });
    await svcC.account.signIn({ requestId: 'mp-c', accountId: 'mp-acct', networkId: reg.networkId, accountCredential: 'valid-direct-cred' });

    const netA = svcA.requireNetwork();
    const netB = svcB.requireNetwork();
    const netC = svcC.requireNetwork();

    const unsubB = netB.publish('provider', { id: 'b' }, async () => Response.json({ node: 'B' }));
    const unsubC = netC.publish('provider', { id: 'c' }, async () => Response.json({ node: 'C' }));
    await Promise.all([netB.flushPublications(), netC.flushPublications()]);
    const offers = await netA.syncService('provider');

    // Relay allowed -> B has 2 direct routes [lan, ipv6] + relay; openRoutes MUST batch ONLY B's direct routes [lan, ipv6] (never mixing C or relay!)
    const res1 = await netA.request(offers, new Request('http://swarm.local/invoke'));
    expect(await res1.json()).toEqual({ node: 'B' });
    expect(openRoutesBatches).toEqual([
      [
        { instanceId: 'inst_mp_b_0002', path: 'lan' },
        { instanceId: 'inst_mp_b_0002', path: 'ipv6' },
      ],
    ]);

    // Relay disabled -> relay routes MUST be stripped BEFORE openRoutes, and openRoutes never receives any 'relay' route!
    openRoutesBatches.length = 0;
    await svcA.setRelayTransit(false);
    const res2 = await netA.request(offers, new Request('http://swarm.local/invoke-direct-only'));
    expect(await res2.json()).toEqual({ node: 'B' });
    expect(openRoutesBatches.flat().some((r) => r.path === 'relay')).toBe(false);

    openRoutesBatches.length = 0;
    const fixed = offers.filter(offer => offer.instanceId === 'inst_mp_b_0002');
    const res3 = await netA.request(fixed, new Request('http://swarm.local/fixed'));
    expect(await res3.json()).toEqual({ node: 'B' });
    expect(openRoutesBatches.map(batch => batch.map(r => r.path))).toEqual([['lan', 'ipv6']]);
    await svcA.setRelayTransit(true);
    rejectDirect = true;
    openRoutesBatches.length = 0;
    for (let i = 0; i < 10; i++) expect(await (await netA.request(fixed, new Request('http://swarm.local/fixed'))).json()).toEqual({ node: 'B' });
    expect(openRoutesBatches.length).toBe(1);
    clock += 31000;
    rejectDirect = false;
    await (await netA.request(fixed, new Request('http://swarm.local/fixed'))).json();
    expect(openRoutesBatches.length).toBe(2);
    openRoutesBatches.length = 0;
    const dropInteractive = netB.publish('session', {}, async () => Response.json(true));
    await netB.flushPublications();
    const writer = await netA.syncService('session');
    expect(await (await netA.request(writer, new Request('http://swarm.local/open'))).json()).toBe(true);
    expect(openRoutesBatches.map(batch => batch.map(r => r.path))).toEqual([['lan', 'relay', 'ipv6']]);
    dropInteractive();

    unsubB();
    unsubC();
    await svcA.close();
    await svcB.close();
    await svcC.close();
  });

  it('delegates lease renewal exclusively to Tandem SDK autoRenew without starting a duplicate YN renew timer, and rejects invalid/plaintext directory profiles', async () => {
    const harness = createContractHarness();
    const dirBad = await makeTempDir();
    const svcPlaintext = createNetworkService({
      dataDir: dirBad,
      profile: { directoryUrl: 'http://remote.example.com:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: harness.driver, source: 'harness' }),
    });
    expect(await svcPlaintext.status()).toMatchObject({
      available: false,
      connected: false,
      reason: 'invalid_profile',
    });
    await svcPlaintext.close();

    // Verify publish passes autoRenew: true to SDK and never calls lease.renew() itself
    const dirPub = await makeTempDir();
    let seenAutoRenew: boolean | undefined;
    let renewCalls = 0;
    const origOpen = harness.driver.open;
    const spyDriver: TandemSdkDriver = {
      info: harness.driver.info,
      async open(appId, profile, keyStore, policy) {
        const base = await origOpen.call(harness.driver, appId, profile, keyStore, policy);
        return {
          ...base,
          async publish(service, version, opaqueMetadata, handler, publishOpts) {
            seenAutoRenew = publishOpts?.autoRenew;
            const lease = await base.publish(service, version, opaqueMetadata, handler, publishOpts);
            return {
              ...lease,
              async renew() {
                renewCalls += 1;
                return lease.renew();
              },
            };
          },
        };
      },
    };

    const svcPub = createNetworkService({
      dataDir: dirPub,
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId },
      sdkLoader: async () => ({ ok: true, driver: spyDriver, source: 'spy' }),
    });
    await svcPub.account.register({ requestId: 'ar-reg', accountId: 'ar-acct' });
    const netPub = svcPub.requireNetwork();
    const unpub = netPub.publish('folio', { ok: true }, async () => Response.json({ ok: true }));
    await netPub.flushPublications();

    expect(seenAutoRenew).toBe(true);
    expect(renewCalls).toBe(0);

    unpub();
    await svcPub.close();
  });

  it('invokes authoritative onRoute after open and before business dispatch without trusting peer response headers, and prioritizes direct on any eligible target over relay on an affinity target without replaying business (YP-cross F1 & F2)', async () => {
    const harness = createContractHarness();
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirC = await makeTempDir();

    const dialLog: Array<{ instanceId: string; path: string }> = [];
    const origOpen = harness.driver.open;

    const f12Driver: TandemSdkDriver = {
      info: harness.driver.info,
      async open(appId, profile, keyStore, policy) {
        const base = await origOpen.call(harness.driver, appId, profile, keyStore, policy);
        return {
          ...base,
          select(eligibleOffers, selectOpts) {
            // Reproduce exact tandem native RouterState.select behavior from YP-cross F2:
            // All targets announce both 'lan' and 'relay'; within 'lan' tier, affinity puts C before A!
            const ranked = base.select(eligibleOffers, selectOpts);
            const lanRoutes: TandemRoute[] = [];
            const relayRoutes: TandemRoute[] = [];
            for (const r of ranked) {
              if (r.offerKey.instanceId === profile.instanceId) {
                lanRoutes.unshift({ ...r, path: 'local' });
              } else {
                lanRoutes.push({ ...r, path: 'lan' });
                relayRoutes.push({ ...r, path: 'relay' });
              }
            }
            return [...lanRoutes, ...relayRoutes];
          },
          async open(route, purpose, grant, signal) {
            dialLog.push({ instanceId: route.offerKey.instanceId, path: route.path });
            // Simulate subnet isolation: B -> C(lan) fails ENETUNREACH before dispatch, while C(relay) and A(lan) succeed!
            if (profile.instanceId === 'inst_f12_b_0002' && route.offerKey.instanceId === 'inst_f12_c_0003' && route.path === 'lan') {
              throw Object.assign(new Error('connect ENETUNREACH 172.19.0.3'), { code: 'transportFailedBeforeDispatch' });
            }
            return base.open(route, purpose, grant, signal);
          },
          async openRoutes(routes, purpose, grant, signal) {
            // Enforce strict single-tier single-instance batching
            const tiers = new Set(routes.map((r) => (r.path === 'local' ? 'local' : r.path === 'relay' ? 'relay' : 'direct')));
            expect(tiers.size).toBe(1);
            const targets = new Set(routes.map((r) => `${r.offerKey.deviceId}:${r.offerKey.instanceId}`));
            expect(targets.size).toBe(1);
            for (const r of routes) {
              dialLog.push({ instanceId: r.offerKey.instanceId, path: r.path });
              if (profile.instanceId === 'inst_f12_b_0002' && r.offerKey.instanceId === 'inst_f12_c_0003' && r.path === 'lan') {
                continue;
              }
              return base.open(r, purpose, grant, signal);
            }
            throw Object.assign(new Error('all routes in batch failed'), { code: 'transportFailedBeforeDispatch' });
          },
        };
      },
    };

    const svcA = createNetworkService({
      dataDir: dirA,
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_f12_a_0001' },
      sdkLoader: async () => ({ ok: true, driver: f12Driver, source: 'f12' }),
    });
    const svcB = createNetworkService({
      dataDir: dirB,
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_f12_b_0002' },
      sdkLoader: async () => ({ ok: true, driver: f12Driver, source: 'f12' }),
    });
    const svcC = createNetworkService({
      dataDir: dirC,
      profile: { directoryUrl: 'http://127.0.0.1:8780', issuerId: harness.issuerId, instanceId: 'inst_f12_c_0003' },
      sdkLoader: async () => ({ ok: true, driver: f12Driver, source: 'f12' }),
    });

    const reg = await svcA.account.register({ requestId: 'f12-reg', accountId: 'f12-acct' });
    await svcB.account.signIn({ requestId: 'f12-b', accountId: 'f12-acct', networkId: reg.networkId, accountCredential: 'valid-direct-cred' });
    await svcC.account.signIn({ requestId: 'f12-c', accountId: 'f12-acct', networkId: reg.networkId, accountCredential: 'valid-direct-cred' });

    const netA = svcA.requireNetwork();
    const netB = svcB.requireNetwork();
    const netC = svcC.requireNetwork();

    const timeline: string[] = [];
    let aCalls = 0;
    let cCalls = 0;
    const unsubB = netB.publish('provider', { node: 'B' }, async () => {
      timeline.push('handler:B');
      // Peer attempts to forge transport header — onRoute MUST ignore it!
      return Response.json({ node: 'B' }, { headers: { 'x-yuri-provider-transport': 'relay' } });
    });
    const unsubA = netA.publish('provider', { node: 'A' }, async () => {
      aCalls += 1;
      timeline.push('handler:A');
      return Response.json({ node: 'A' }, { headers: { 'x-yuri-provider-transport': 'relay' } });
    });
    const unsubC = netC.publish('provider', { node: 'C' }, async () => {
      cCalls += 1;
      timeline.push('handler:C');
      // C tries to spoof 'direct' header while actually reached via relay!
      return Response.json({ node: 'C' }, { headers: { 'x-yuri-provider-transport': 'direct' } });
    });
    await Promise.all([netA.flushPublications(), netB.flushPublications(), netC.flushPublications()]);

    const offers = await netB.syncService('provider');
    const offerA = offers.find((o) => o.instanceId === netA.self.instanceId)!;
    const offerB = offers.find((o) => o.instanceId === netB.self.instanceId)!;
    const offerC = offers.find((o) => o.instanceId === netC.self.instanceId)!;

    // 1) F1: Local path reports 'local' BEFORE business handler runs, ignoring forged 'relay' header
    timeline.length = 0;
    const localRoutes: Array<'local' | 'direct' | 'relay'> = [];
    const localRes = await netB.request([offerB], new Request('http://swarm.local/local'), (t) => {
      localRoutes.push(t);
      timeline.push(`onRoute:${t}`);
    });
    expect(await localRes.json()).toEqual({ node: 'B' });
    expect(localRoutes).toEqual(['local']);
    expect(timeline).toEqual(['onRoute:local', 'handler:B']);

    // 2) F1: Relay-only target C reports 'relay' BEFORE C handler runs (ignoring forged 'direct' header)
    timeline.length = 0;
    const relayRoutes: Array<'local' | 'direct' | 'relay'> = [];
    const cOnlyRes = await netB.request([offerC], new Request('http://swarm.local/c-only'), (t) => {
      relayRoutes.push(t);
      timeline.push(`onRoute:${t}`);
    });
    expect(await cOnlyRes.json()).toEqual({ node: 'C' });
    expect(relayRoutes).toEqual(['relay']);
    expect(timeline).toEqual(['onRoute:relay', 'handler:C']);

    // 3) F2: Now BOTH A (direct LAN) and C (relay-only, even after C just succeeded!) are eligible.
    // Direct A MUST win over relay C, onRoute MUST report 'direct', and C(relay) MUST NOT be dialed!
    dialLog.length = 0;
    timeline.length = 0;
    const aBefore = aCalls;
    const cBefore = cCalls;
    const mixedRoutes: Array<'local' | 'direct' | 'relay'> = [];
    const mixedRes = await netB.request([offerC, offerA], new Request('http://swarm.local/direct-over-relay'), (t) => {
      mixedRoutes.push(t);
      timeline.push(`onRoute:${t}`);
    });
    expect(await mixedRes.json()).toEqual({ node: 'A' });
    expect(aCalls).toBe(aBefore + 1);
    expect(cCalls).toBe(cBefore);
    expect(mixedRoutes).toEqual(['direct']);
    expect(timeline).toEqual(['onRoute:direct', 'handler:A']);
    expect(dialLog.some((d) => d.instanceId === netC.self.instanceId && d.path === 'relay')).toBe(false);

    // 4) F2 non-replay guarantee: if A(lan) opens and commits business bytes then fails mid-flight,
    // delivery_unknown MUST stop immediately and NEVER replay business onto C(relay)!
    const cCallsBeforeDrop = cCalls;
    const dropRoutes: Array<'local' | 'direct' | 'relay'> = [];
    harness.setOpenInterceptor(netB.self.instanceId, (route) => {
      if (route.offerKey.instanceId === netA.self.instanceId && route.path === 'lan') {
        const pipe = createServicePipe();
        return {
          streamId: 's_f2_mid_drop',
          route,
          peer: netA.self,
          readServiceFrame: pipe.read,
          writeServiceFrame: async (_type, payload) => {
            pipe.fail(new Error('mid_flight_reset_after_business_byte'));
            return 9 + payload.length;
          },
          shutdownWrite: async () => {},
          cancel: async () => {},
          close: async () => {},
        };
      }
      return null;
    });
    try {
      await netB.request(
        [offerA, offerC],
        new Request('http://swarm.local/no-replay', { method: 'POST', body: 'charge-once' }),
        (t) => dropRoutes.push(t),
      );
      expect.unreachable('must throw delivery_unknown without replaying on C(relay)');
    } catch (err) {
      expect(isSwarmNetworkError(err)).toBe(true);
      if (isSwarmNetworkError(err)) expect(err.code).toBe('delivery_unknown');
    }
    expect(dropRoutes).toEqual(['direct']);
    expect(cCalls).toBe(cCallsBeforeDrop);
    harness.setOpenInterceptor(netB.self.instanceId, undefined);

    unsubA();
    unsubB();
    unsubC();
    await svcA.close();
    await svcB.close();
    await svcC.close();
  });
});
