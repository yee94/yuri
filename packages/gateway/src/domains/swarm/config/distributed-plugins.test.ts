import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayConfigLive } from '../../../core/config.ts';
import { CanonicalEventBusLive } from '../../../core/event-bus.ts';
import { SqliteManagerLive } from '../../../core/sqlite.ts';
import { makeYuriPluginHostLive, YuriPluginHost, type YuriPlugin, type YuriPluginHostService } from '../../../plugins/plugin-host.ts';
import { makeRuntimeSupervisorLive } from '../../../runtime/supervisor.ts';
import { makeScriptPluginHandlers } from '../../scripts/handlers/plugins.ts';
import type { Context, Handler, Identity, Offer } from '../contracts.ts';
import { createConfig, type SwarmConfigFeature } from './index.ts';
import { createTestReplica } from './test-helpers.ts';

function makeIdentity(deviceId: string): Identity {
  return {
    issuerId: 'issuer-test',
    accountId: 'acc-1',
    networkId: 'net-1',
    appId: 'yuri',
    deviceId,
    instanceId: `inst-${deviceId}`,
  };
}

class DistributedTestNetwork {
  private readonly offers = new Map<string, { offer: Offer; handler: Handler; owner: Identity }>();
  private counter = 0;
  dropResponseForInstances = new Set<string>();
  failTransportForInstances = new Set<string>();
  requestLog: Array<{ from: string; to: string; path: string }> = [];

  forNode(self: Identity) {
    return {
      self,
      list: (service: string): readonly Offer[] =>
        [...this.offers.values()].filter((e) => e.offer.service === service).map((e) => e.offer),
      publish: (service: string, metadata: Record<string, unknown>, handler: Handler) => {
        this.counter += 1;
        const id = `${self.instanceId}:${service}:${this.counter}`;
        const offer: Offer = {
          id,
          service,
          instanceId: self.instanceId,
          deviceId: self.deviceId,
          revision: `offer-rev-${this.counter}`,
          expiresAt: Date.now() + 60_000,
          metadata,
        };
        this.offers.set(id, { offer, handler, owner: self });
        return () => {
          this.offers.delete(id);
        };
      },
      request: async (eligible: readonly Offer[], request: Request) => {
        const target = eligible[0];
        if (!target) return Response.json({ error: 'No eligible offers' }, { status: 503 });
        const entry = this.offers.get(target.id);
        if (!entry) return Response.json({ error: 'Offer unavailable' }, { status: 503 });
        const pathname = new URL(request.url).pathname;
        this.requestLog.push({ from: self.instanceId, to: target.instanceId, path: pathname });
        if (this.failTransportForInstances.has(target.instanceId)) {
          throw new Error(`transport_failed_before_dispatch:${target.instanceId}`);
        }
        const response = await entry.handler(request, { principal: self, signal: request.signal });
        if (this.dropResponseForInstances.has(target.instanceId) && pathname === '/plugin/invoke') {
          throw new Error(`response_lost_after_dispatch:${target.instanceId}`);
        }
        return response;
      },
    };
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function makeNode(
  net: DistributedTestNetwork,
  replica: ReturnType<typeof createTestReplica>,
  deviceId: string,
  opts: {
    role?: 'full' | 'mobile';
    ownedResources?: string[];
    localPolicy?: () => { deniedPlugins?: string[]; deniedGrants?: string[]; maxPluginResultBytes?: number };
  } = {},
): Promise<{
  ctx: Context;
  cfg: SwarmConfigFeature;
  host: YuriPluginHostService;
  run: <A, E>(eff: Effect.Effect<A, E>) => Promise<A>;
}> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `yuri-dist-${deviceId}-`)));
  const layer = makeYuriPluginHostLive({
    configLocations: () => ({ configDir: path.join(dir, 'native'), customPath: null, yuriWorkspaceDir: path.join(dir, 'yuri') }),
  }).pipe(
    Layer.provideMerge(makeRuntimeSupervisorLive({ reapIntervalMs: 0 })),
    Layer.provideMerge(CanonicalEventBusLive),
    Layer.provideMerge(
      Layer.mergeAll(
        GatewayConfigLive({ dataDir: dir, opencodeWorkspaceDir: dir, runtime: 'test' }),
        SqliteManagerLive,
      ),
    ),
  );
  const runtime = ManagedRuntime.make(layer);
  const host = await runtime.runPromise(Effect.service(YuriPluginHost));
  const ctx: Context = {
    network: net.forNode(makeIdentity(deviceId)),
    replica,
    dataDir: dir,
  };
  const owned = new Set(opts.ownedResources ?? []);
  const cfg = createConfig(ctx, {
    role: opts.role ?? 'full',
    watchFile: false,
    pluginHost: host,
    localPolicy: opts.localPolicy,
    hasResource: (ref) => owned.has(ref),
    ownedResources: () => [...owned],
  });
  cleanups.push(async () => {
    await cfg.close();
    await runtime.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { ctx, cfg, host, run: (eff) => runtime.runPromise(eff) };
}

describe('Y5 distributed plugin catalog, placement routing, receipts, cancellation, rollout, and scripts (S08, S11)', () => {
  it('deduplicates identical tools across A and C for mobile M, enforces version compatibility on upgrade, and pins resource placement to B (S08)', async () => {
    const net = new DistributedTestNetwork();
    const replica = createTestReplica();

    const nodeA = await makeNode(net, replica, 'dev-a');
    const nodeB = await makeNode(net, replica, 'dev-b', { ownedResources: ['worktree:proj-1'] });
    const nodeC = await makeNode(net, replica, 'dev-c');
    const nodeM = await makeNode(net, replica, 'mob-m', { role: 'mobile' });

    const callsA: unknown[] = [];
    const callsB: unknown[] = [];
    const callsC: unknown[] = [];

    const makeExporter = (host: YuriPluginHostService, version: string, log: unknown[], label: string): YuriPlugin => ({
      manifest: { id: 'doc.exporter', version, name: 'Doc Exporter', kind: 'yuri-native', hasGuiBundle: true },
      effect: host.effect,
      gui: { code: `export default "${label}@${version}"`, revision: `rev-${version}`, options: { theme: 'clean' } },
      tools: [
        {
          name: 'render',
          description: 'Portable document export',
          inputSchema: { type: 'object', properties: { doc: { type: 'string' } } },
          distributed: {
            version,
            placement: 'portable',
            effects: 'read',
            requiredGrants: ['doc.read'],
          },
          execute: (input) => {
            log.push(input);
            return Effect.succeed({ renderedBy: label, version, doc: input.doc });
          },
        },
      ],
    });

    const makeWorktreePlugin = (host: YuriPluginHostService, log: unknown[]): YuriPlugin => ({
      manifest: { id: 'repo.editor', version: '1.0.0', name: 'Repo Editor', kind: 'yuri-native', hasGuiBundle: false },
      effect: host.effect,
      tools: [
        {
          name: 'readFile',
          description: 'Read file in bound worktree',
          inputSchema: { type: 'object', properties: { relPath: { type: 'string' } } },
          distributed: {
            version: '1.0.0',
            placement: 'resource',
            effects: 'read',
            requiredGrants: ['repo.read'],
          },
          execute: (input) => {
            log.push(input);
            return Effect.succeed({ owner: 'B', relPath: input.relPath });
          },
        },
      ],
    });

    await nodeA.run(nodeA.host.register(makeExporter(nodeA.host, '1.0.0', callsA, 'A')));
    await nodeC.run(nodeC.host.register(makeExporter(nodeC.host, '1.0.0', callsC, 'C')));
    await nodeB.run(nodeB.host.register(makeWorktreePlugin(nodeB.host, callsB)));
    await Promise.all([nodeA.cfg.refreshPluginOffers(), nodeB.cfg.refreshPluginOffers(), nodeC.cfg.refreshPluginOffers()]);

    // Mobile M has ZERO plugins installed locally, sees doc.exporter.render ONCE with both A & C serving!
    const methodsM = nodeM.cfg.listPluginMethods();
    const renderEntries = methodsM.filter((m) => m.descriptor.pluginId === 'doc.exporter' && m.descriptor.method === 'render');
    expect(renderEntries).toHaveLength(1);
    expect([...renderEntries[0]!.servingInstances].sort()).toEqual(['inst-dev-a', 'inst-dev-c']);

    // Mobile M invokes portable method -> succeeds via A or C.
    const portableReply = await nodeM.cfg.invokePluginMethod({
      pluginId: 'doc.exporter',
      version: '1.0.0',
      method: 'render',
      input: { doc: 'spec.md' },
      callerGrant: { grantId: 'g-1', grants: ['doc.read'], expiresAt: Date.now() + 60_000 },
    });
    expect(portableReply.state).toBe('completed');
    expect(['inst-dev-a', 'inst-dev-c']).toContain(portableReply.executingInstance);

    // Mobile M fetches verified GUI bundle without installing backend package.
    const guiDigest = createHash('sha256').update('export default "A@1.0.0"').digest('hex');
    const guiBundle = await nodeM.cfg.fetchRemotePluginGui('doc.exporter', '1.0.0');
    expect(guiBundle).not.toBeNull();
    expect(guiBundle?.version).toBe('1.0.0');
    expect(guiBundle?.digest).toMatch(/^[a-f0-9]{64}$/);
    // Mismatched digest fails verification!
    expect(await nodeM.cfg.fetchRemotePluginGui('doc.exporter', '1.0.0', '0'.repeat(64))).toBeNull();
    expect(guiDigest.length).toBe(64);

    // Upgrade C to incompatible version 2.0.0 -> C MUST NOT receive calls for version 1.0.0!
    nodeC.host.unregisterTools('doc.exporter');
    await nodeC.run(nodeC.host.register(makeExporter(nodeC.host, '2.0.0', callsC, 'C')));
    await nodeC.cfg.refreshPluginOffers();

    const v1Entries = nodeM.cfg.listPluginMethods({ pluginId: 'doc.exporter', version: '1.0.0' });
    expect(v1Entries).toHaveLength(1);
    expect(v1Entries[0]!.servingInstances).toEqual(['inst-dev-a']);

    const callsCBefore = callsC.length;
    const afterUpgrade = await nodeM.cfg.invokePluginMethod({
      pluginId: 'doc.exporter',
      version: '1.0.0',
      method: 'render',
      input: { doc: 'after-upgrade.md' },
      callerGrant: { grantId: 'g-2', grants: ['doc.read'], expiresAt: Date.now() + 60_000 },
    });
    expect(afterUpgrade.state).toBe('completed');
    expect(afterUpgrade.executingInstance).toBe('inst-dev-a');
    expect(callsC.length).toBe(callsCBefore);

    // Resource placement: worktree:proj-1 executes ONLY on B; raw absolute paths rejected!
    const wtReply = await nodeM.cfg.invokePluginMethod({
      pluginId: 'repo.editor',
      version: '1.0.0',
      method: 'readFile',
      resourceRef: 'worktree:proj-1',
      input: { relPath: 'README.md' },
      callerGrant: { grantId: 'g-3', grants: ['repo.read'], expiresAt: Date.now() + 60_000 },
    });
    expect(wtReply.state).toBe('completed');
    expect(wtReply.executingInstance).toBe('inst-dev-b');
    expect(callsB).toHaveLength(1);

    const rawAbsReject = await nodeM.cfg.invokePluginMethod({
      pluginId: 'repo.editor',
      version: '1.0.0',
      method: 'readFile',
      resourceRef: '/Users/someone/secret-repo',
      input: { relPath: 'README.md' },
      callerGrant: { grantId: 'g-4', grants: ['repo.read'], expiresAt: Date.now() + 60_000 },
    });
    expect(rawAbsReject.state).toBe('failed');
    expect(rawAbsReject.error?.code).toBe('RAW_ABSOLUTE_PATH_FORBIDDEN');
  });

  it('retries read methods on pre-dispatch failure, submits external methods once only, and recovers lost receipts via plugin.receipt (S11)', async () => {
    const net = new DistributedTestNetwork();
    const replica = createTestReplica();

    const nodeA = await makeNode(net, replica, 'dev-a');
    const nodeC = await makeNode(net, replica, 'dev-c');
    const nodeM = await makeNode(net, replica, 'mob-m', { role: 'mobile' });

    let externalSendCount = 0;
    const makeNotifyPlugin = (host: YuriPluginHostService, label: string): YuriPlugin => ({
      manifest: { id: 'ops.notify', version: '1.0.0', name: 'Notify', kind: 'yuri-native', hasGuiBundle: false },
      effect: host.effect,
      tools: [
        {
          name: 'status',
          description: 'Read status',
          distributed: { version: '1.0.0', placement: 'portable', effects: 'read', requiredGrants: [] },
          execute: () => Effect.succeed({ ok: true, by: label }),
        },
        {
          name: 'send',
          description: 'Send external message',
          distributed: { version: '1.0.0', placement: 'portable', effects: 'external', requiredGrants: ['notify.send'] },
          execute: (input) => {
            externalSendCount += 1;
            return Effect.succeed({ sent: true, messageId: `msg-${externalSendCount}`, text: input.text });
          },
        },
      ],
    });

    await nodeA.run(nodeA.host.register(makeNotifyPlugin(nodeA.host, 'A')));
    await nodeC.run(nodeC.host.register(makeNotifyPlugin(nodeC.host, 'C')));
    await Promise.all([nodeA.cfg.refreshPluginOffers(), nodeC.cfg.refreshPluginOffers()]);

    // Read method retries across eligible nodes when first node fails before dispatch!
    net.failTransportForInstances.add('inst-dev-a');
    const readReply = await nodeM.cfg.invokePluginMethod({
      pluginId: 'ops.notify',
      version: '1.0.0',
      method: 'status',
      input: {},
      callerGrant: { grantId: 'g-r', grants: [], expiresAt: Date.now() + 60_000 },
    });
    expect(readReply.state).toBe('completed');
    expect(readReply.executingInstance).toBe('inst-dev-c');
    net.failTransportForInstances.clear();

    // External method: drop response AFTER execution on A (S11)!
    // Must NOT retry on C or execute a second time; returns state='unknown', and plugin.receipt(callId) recovers exact result!
    net.dropResponseForInstances.add('inst-dev-a');
    const unknownReply = await nodeM.cfg.invokePluginMethod({
      callId: 'call-ext-1',
      pluginId: 'ops.notify',
      version: '1.0.0',
      method: 'send',
      input: { text: 'ship it' },
      callerGrant: { grantId: 'g-ext', grants: ['notify.send'], expiresAt: Date.now() + 60_000 },
    });
    expect(unknownReply.state).toBe('unknown');
    expect(unknownReply.executingInstance).toBe('inst-dev-a');
    expect(externalSendCount).toBe(1);

    // Recover authoritative outcome via plugin.receipt(callId) without re-executing!
    net.dropResponseForInstances.clear();
    const receipt = await nodeM.cfg.getPluginReceipt('call-ext-1', 'inst-dev-a');
    expect(receipt).toMatchObject({
      callId: 'call-ext-1',
      executingInstance: 'inst-dev-a',
      state: 'completed',
      result: { sent: true, messageId: 'msg-1', text: 'ship it' },
    });
    expect(externalSendCount).toBe(1);
  });

  it('keeps legacy plugins local-only, enforces grants/shell denial/redaction/size limits, propagates cancellation, and integrates with scripts/handlers/plugins.ts', async () => {
    const net = new DistributedTestNetwork();
    const replica = createTestReplica();

    const nodeA = await makeNode(net, replica, 'dev-a', {
      localPolicy: () => ({ maxPluginResultBytes: 512 }),
    });
    const nodeM = await makeNode(net, replica, 'mob-m', { role: 'mobile' });

    let cancelledOnA = false;
    let releaseSlow: (() => void) | null = null;

    await nodeA.run(
      nodeA.host.register({
        manifest: { id: 'legacy.local', version: '1.0.0', name: 'Legacy', kind: 'yuri-native', hasGuiBundle: false },
        effect: nodeA.host.effect,
        tools: [
          {
            name: 'onlyHere',
            description: 'Legacy undeclared tool',
            execute: () => Effect.succeed({ local: true }),
          },
        ],
      }),
    );

    await nodeA.run(
      nodeA.host.register({
        manifest: { id: 'sec.suite', version: '1.0.0', name: 'Sec Suite', kind: 'yuri-native', hasGuiBundle: false },
        effect: nodeA.host.effect,
        tools: [
          {
            name: 'sensitiveRead',
            description: 'Returns data that must be redacted',
            sensitive: true,
            distributed: { version: '1.0.0', placement: 'portable', effects: 'read', requiredGrants: ['sec.read'] },
            execute: () => Effect.succeed({ ok: true, apiKey: 'sk-should-redact', summary: 'safe' }),
          },
          {
            name: 'huge',
            description: 'Returns oversized payload',
            distributed: { version: '1.0.0', placement: 'portable', effects: 'read', requiredGrants: [] },
            execute: () => Effect.succeed({ blob: 'x'.repeat(2048) }),
          },
          {
            name: 'slow',
            description: 'Cancellable call',
            distributed: { version: '1.0.0', placement: 'portable', effects: 'read', requiredGrants: [] },
            execute: (_input, ctx) =>
              Effect.promise(
                () =>
                  new Promise((resolve, reject) => {
                    releaseSlow = () => resolve({ finished: true });
                    ctx?.signal.addEventListener(
                      'abort',
                      () => {
                        cancelledOnA = true;
                        reject(new Error('aborted'));
                      },
                      { once: true },
                    );
                  }),
              ),
          },
        ],
      }),
    );
    await nodeA.cfg.refreshPluginOffers();

    // Legacy plugin without distributed declaration MUST NOT be published to M!
    expect(nodeM.cfg.listPluginMethods({ pluginId: 'legacy.local' })).toEqual([]);

    // Expired grant is rejected on receiver!
    const expired = await nodeM.cfg.invokePluginMethod({
      pluginId: 'sec.suite',
      version: '1.0.0',
      method: 'sensitiveRead',
      input: {},
      callerGrant: { grantId: 'g-exp', grants: ['sec.read'], expiresAt: Date.now() - 1000 },
    });
    expect(expired.state).toBe('failed');
    expect(expired.error?.code).toBe('GRANT_EXPIRED');

    // Arbitrary shell grant request is rejected!
    const shellDeny = await nodeM.cfg.invokePluginMethod({
      pluginId: 'sec.suite',
      version: '1.0.0',
      method: 'sensitiveRead',
      input: {},
      callerGrant: { grantId: 'g-sh', grants: ['sec.read', 'shell'], expiresAt: Date.now() + 60_000 },
    });
    expect(shellDeny.state).toBe('failed');
    expect(shellDeny.error?.code).toBe('ARBITRARY_SHELL_FORBIDDEN');

    // Valid call redacts secret fields in sensitive result!
    const okRedacted = await nodeM.cfg.invokePluginMethod({
      pluginId: 'sec.suite',
      version: '1.0.0',
      method: 'sensitiveRead',
      input: {},
      callerGrant: { grantId: 'g-ok', grants: ['sec.read'], expiresAt: Date.now() + 60_000 },
    });
    expect(okRedacted.state).toBe('completed');
    expect(JSON.stringify(okRedacted.result)).not.toContain('sk-should-redact');
    expect((okRedacted.result as Record<string, unknown>).summary).toBe('safe');

    // Oversized output is rejected!
    const tooBig = await nodeM.cfg.invokePluginMethod({
      pluginId: 'sec.suite',
      version: '1.0.0',
      method: 'huge',
      input: {},
      callerGrant: { grantId: 'g-big', grants: [], expiresAt: Date.now() + 60_000 },
    });
    expect(tooBig.state).toBe('failed');
    expect(tooBig.error?.code).toBe('RESULT_TOO_LARGE');

    // Cancellation propagates from caller to executing instance A!
    const ac = new AbortController();
    const slowPromise = nodeM.cfg.invokePluginMethod({
      callId: 'call-cancel-1',
      cancelId: 'cancel-1',
      pluginId: 'sec.suite',
      version: '1.0.0',
      method: 'slow',
      input: {},
      callerGrant: { grantId: 'g-slow', grants: [], expiresAt: Date.now() + 60_000 },
      signal: ac.signal,
    });
    await vi.waitFor(() => expect(releaseSlow).not.toBeNull());
    ac.abort();
    const cancelledReply = await slowPromise;
    expect(cancelledReply.state).toBe('cancelled');
    expect(cancelledOnA).toBe(true);

    // Scripts handler resolves distributed tool via YuriPluginHost on M, rejects unverified `target`, and redacts sensitive output!
    const scriptPlugins = makeScriptPluginHandlers(nodeM.host.tools, nodeM.host.getTool);
    const described = scriptPlugins.describe();
    expect(described.some((m) => m.name === 'yuri.plugins["sec.suite"].sensitiveRead')).toBe(true);
    const handler = scriptPlugins.handlers()['plugins["sec.suite"].sensitiveRead']!;
    const scriptCtx = {
      runId: 'run-1',
      trigger: 'adhoc' as const,
      caller: { kind: 'user' as const },
      task: null,
      signal: new AbortController().signal,
    };
    await expect(handler([{ target: { hostId: 'unverified' } }], scriptCtx)).rejects.toMatchObject({
      code: 'remote_unsupported',
    });
  });

  it('immediately stops new calls and cancels in-flight work when a plugin is disabled/revoked', async () => {
    const net = new DistributedTestNetwork();
    const replica = createTestReplica();
    const nodeA = await makeNode(net, replica, 'dev-a');
    const nodeM = await makeNode(net, replica, 'mob-m', { role: 'mobile' });

    let abortedOnRevoke = false;
    let started = false;
    await nodeA.run(
      nodeA.host.register({
        manifest: { id: 'revokable', version: '1.0.0', name: 'Revokable', kind: 'yuri-native', hasGuiBundle: false },
        effect: nodeA.host.effect,
        tools: [
          {
            name: 'work',
            description: 'Long work',
            distributed: { version: '1.0.0', placement: 'portable', effects: 'read', requiredGrants: [] },
            execute: (_input, ctx) =>
              Effect.promise(
                () =>
                  new Promise((_resolve, reject) => {
                    started = true;
                    ctx?.signal.addEventListener(
                      'abort',
                      () => {
                        abortedOnRevoke = true;
                        reject(new Error('revoked'));
                      },
                      { once: true },
                    );
                  }),
              ),
          },
        ],
      }),
    );
    await nodeA.cfg.patch({
      scope: 'shared',
      operationId: 'en-rev',
      changes: { plugins: { revokable: { package: '@example/revokable@1.0.0', enabled: true } } },
    });
    await nodeA.cfg.refreshPluginOffers();

    const inFlight = nodeM.cfg.invokePluginMethod({
      callId: 'call-rev-1',
      pluginId: 'revokable',
      version: '1.0.0',
      method: 'work',
      input: {},
      callerGrant: { grantId: 'g-rev', grants: [], expiresAt: Date.now() + 60_000 },
    });
    await vi.waitFor(() => expect(started).toBe(true));

    // Disable plugin -> immediately stops accepting new calls & cancels in-flight!
    await nodeA.cfg.patch({
      scope: 'shared',
      operationId: 'dis-rev',
      changes: { plugins: { revokable: { package: '@example/revokable@1.0.0', enabled: false } } },
    });
    await nodeA.cfg.refreshPluginOffers();

    const res = await inFlight;
    expect(abortedOnRevoke).toBe(true);
    expect(['cancelled', 'failed']).toContain(res.state);

    // Subsequent call immediately rejected (no offers left).
    const afterDisable = await nodeM.cfg.invokePluginMethod({
      pluginId: 'revokable',
      version: '1.0.0',
      method: 'work',
      input: {},
      callerGrant: { grantId: 'g-rev-2', grants: [], expiresAt: Date.now() + 60_000 },
    });
    expect(afterDisable.state).toBe('failed');
  });

  it('enforces idempotent shared-record retry, consumer attemptId, runtime local-only, rollout draining, and plugin HTTP routes', async () => {
    const net = new DistributedTestNetwork();
    const replica = createTestReplica();
    const nodeA = await makeNode(net, replica, 'dev-a');
    const nodeC = await makeNode(net, replica, 'dev-c');
    const nodeM = await makeNode(net, replica, 'mob-m', { role: 'mobile' });

    let releaseDrain: (() => void) | null = null;
    let drainStarted = false;

    const makeSuite = (host: YuriPluginHostService, label: string, version: string): YuriPlugin => ({
      manifest: { id: 'suite.ops', version, name: 'Suite Ops', kind: 'yuri-native', hasGuiBundle: false },
      effect: host.effect,
      tools: [
        {
          name: 'idemShared',
          description: 'Idempotent with shared record',
          distributed: { version, placement: 'portable', effects: 'idempotent', sharedIdempotency: true, requiredGrants: [] },
          execute: () => Effect.succeed({ by: label, mode: 'shared' }),
        },
        {
          name: 'idemLocal',
          description: 'Idempotent without shared record',
          distributed: { version, placement: 'portable', effects: 'idempotent', sharedIdempotency: false, requiredGrants: [] },
          execute: () => Effect.succeed({ by: label, mode: 'local' }),
        },
        {
          name: 'onEvent',
          description: 'Consumer method',
          distributed: { version, placement: 'consumer', effects: 'external', requiredGrants: ['event.consume'] },
          execute: (input) => Effect.succeed({ consumedBy: label, input }),
        },
        {
          name: 'runtimeHook',
          description: 'Runtime hook',
          distributed: { version, placement: 'runtime', effects: 'read', requiredGrants: [] },
          execute: () => Effect.succeed({ hookBy: label }),
        },
        {
          name: 'drainable',
          description: 'In-flight call drained across version rollout',
          distributed: { version, placement: 'portable', effects: 'read', requiredGrants: [] },
          execute: () =>
            Effect.promise(
              () =>
                new Promise((resolve) => {
                  drainStarted = true;
                  releaseDrain = () => resolve({ drainedVersion: version });
                }),
            ),
        },
      ],
    });

    await nodeA.run(nodeA.host.register(makeSuite(nodeA.host, 'A', '1.0.0')));
    await nodeC.run(nodeC.host.register(makeSuite(nodeC.host, 'C', '1.0.0')));
    await Promise.all([nodeA.cfg.refreshPluginOffers(), nodeC.cfg.refreshPluginOffers()]);

    // Runtime placement is NEVER published remotely to M, but executes locally on A.
    expect(nodeM.cfg.listPluginMethods({ pluginId: 'suite.ops', placement: 'runtime' })).toEqual([]);
    const localHook = await nodeA.cfg.invokePluginMethod({
      pluginId: 'suite.ops',
      version: '1.0.0',
      method: 'runtimeHook',
      input: {},
      callerGrant: { grantId: 'g-rt', grants: [], expiresAt: Date.now() + 60_000 },
    });
    expect(localHook).toMatchObject({ state: 'completed', result: { hookBy: 'A' } });

    // Consumer placement rejects missing attemptId and succeeds with unique attemptId.
    const noAttempt = await nodeM.cfg.invokePluginMethod({
      pluginId: 'suite.ops',
      version: '1.0.0',
      method: 'onEvent',
      input: { ev: 1 },
      callerGrant: { grantId: 'g-c1', grants: ['event.consume'], expiresAt: Date.now() + 60_000 },
    });
    expect(noAttempt.state).toBe('failed');
    expect(noAttempt.error?.code).toBe('CONSUMER_ATTEMPT_REQUIRED');

    const withAttempt = await nodeM.cfg.invokePluginMethod({
      pluginId: 'suite.ops',
      version: '1.0.0',
      method: 'onEvent',
      input: { ev: 1 },
      callerGrant: { grantId: 'g-c2', grants: ['event.consume'], expiresAt: Date.now() + 60_000, attemptId: 'att-1' },
    });
    expect(withAttempt.state).toBe('completed');

    // Idempotent with sharedIdempotency retries on pre-dispatch failure; without it does NOT retry across nodes!
    net.failTransportForInstances.add('inst-dev-a');
    const sharedRetry = await nodeM.cfg.invokePluginMethod({
      pluginId: 'suite.ops',
      version: '1.0.0',
      method: 'idemShared',
      input: {},
      callerGrant: { grantId: 'g-i1', grants: [], expiresAt: Date.now() + 60_000 },
    });
    expect(sharedRetry).toMatchObject({ state: 'completed', executingInstance: 'inst-dev-c' });

    const nonSharedNoRetry = await nodeM.cfg.invokePluginMethod({
      pluginId: 'suite.ops',
      version: '1.0.0',
      method: 'idemLocal',
      input: {},
      callerGrant: { grantId: 'g-i2', grants: [], expiresAt: Date.now() + 60_000 },
    });
    expect(nonSharedNoRetry.state).not.toBe('completed');
    expect(nonSharedNoRetry.executingInstance).toBe('inst-dev-a');
    net.failTransportForInstances.clear();

    // Rollout & draining: start in-flight call on A v1.0.0, roll A out to v2.0.0 -> accepted v1.0.0 call finishes draining!
    nodeC.host.unregister?.('suite.ops');
    await nodeC.cfg.refreshPluginOffers();

    const drainCall = nodeM.cfg.invokePluginMethod({
      callId: 'call-drain-1',
      pluginId: 'suite.ops',
      version: '1.0.0',
      method: 'drainable',
      input: {},
      callerGrant: { grantId: 'g-dr', grants: [], expiresAt: Date.now() + 60_000 },
    });
    await vi.waitFor(() => expect(drainStarted).toBe(true));

    nodeA.host.unregister?.('suite.ops');
    await nodeA.run(nodeA.host.register(makeSuite(nodeA.host, 'A', '2.0.0')));
    await nodeA.cfg.refreshPluginOffers();

    releaseDrain!();
    const drained = await drainCall;
    expect(drained).toMatchObject({ state: 'completed', result: { drainedVersion: '1.0.0' } });

    // HTTP routes on M expose methods, invoke, and receipt!
    const caller = { principal: nodeM.ctx.network.self, signal: new AbortController().signal };
    const methodsRes = await nodeM.cfg.handle(new Request('http://local/api/yuri/swarm/config/plugins/methods?pluginId=suite.ops'), caller);
    expect(methodsRes.status).toBe(200);
    const methodsBody = (await methodsRes.json()) as { methods: Array<{ descriptor: { version: string } }> };
    expect(methodsBody.methods.some((m) => m.descriptor.version === '2.0.0')).toBe(true);

    const invokeRes = await nodeM.cfg.handle(
      new Request('http://local/api/yuri/swarm/config/plugins/invoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          callId: 'http-plugin-call-1',
          pluginId: 'suite.ops',
          version: '2.0.0',
          method: 'idemShared',
          input: {},
          callerGrant: { grantId: 'g-http', grants: [], expiresAt: Date.now() + 60_000 },
        }),
      }),
      caller,
    );
    expect(invokeRes.status).toBe(200);
    expect(await invokeRes.json()).toMatchObject({ state: 'completed', result: { by: 'A', mode: 'shared' } });

    const receiptRes = await nodeM.cfg.handle(
      new Request('http://local/api/yuri/swarm/config/plugins/receipts/http-plugin-call-1?instance=inst-dev-a'),
      caller,
    );
    expect(receiptRes.status).toBe(200);
    expect(((await receiptRes.json()) as { receipt: unknown }).receipt).toMatchObject({ callId: 'http-plugin-call-1', state: 'completed' });
  });
});
