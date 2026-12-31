import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Layer } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGatewayConfig, GatewayConfig } from '../../../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive } from '../../../core/event-bus.ts';
import { SqliteManagerLive } from '../../../core/sqlite.ts';
import { LlmGateway, makeLlmGatewayFromDelegate, type GatewayLlmDelegate } from '../../llm/index.ts';
import type { SessionUpstreamService } from '../../sessions/shared.ts';
import { openDevicePolicies } from '../permissions.ts';
import type { Caller, Handler, Identity, Mutation, Network, Offer, Replica } from './contracts.ts';
import { createGatewayAutomation } from './index.ts';
import { memoryKey, memoryScope } from './memory-policy.ts';
import { createSmallModelService } from '../../ops/small-model.ts';

class MeshHarness {
  private readonly offers = new Map<string, { offer: Offer; handler: Handler }>();
  private readonly replicaData = new Map<string, Map<string, (string | null)[]>>();
  private readonly replicaVectors = new Map<string, Record<string, number>>();
  private readonly replicaListeners = new Set<(scope: string, keys: readonly string[]) => void>();

  createNetwork(self: Identity): Network {
    return {
      self,
      list: (service) => {
        const out: Offer[] = [];
        for (const e of this.offers.values()) {
          if (e.offer.service === service) out.push(e.offer);
        }
        return out;
      },
      publish: (service, metadata, handler) => {
        const id = `${service}:${self.instanceId}`;
        const offer: Offer = {
          id,
          service,
          instanceId: self.instanceId,
          deviceId: self.deviceId,
          revision: String(Date.now()),
          expiresAt: typeof metadata.expiresAt === 'number' ? metadata.expiresAt : Date.now() + 60_000,
          metadata,
        };
        this.offers.set(id, { offer, handler });
        return () => {
          this.offers.delete(id);
        };
      },
      request: async (eligible, request) => {
        const target = eligible[0];
        if (!target) return Response.json({ error: 'no_eligible_offer' }, { status: 503 });
        const entry = this.offers.get(target.id);
        if (!entry) return Response.json({ error: 'offer_offline' }, { status: 503 });
        return entry.handler(request, { principal: self, signal: request.signal });
      },
    };
  }

  createReplica(actorId: string): Replica {
    return {
      get: (scope, key) => this.replicaData.get(scope)?.get(key) ?? [],
      scan: (scope, prefix) => {
        const bucket = this.replicaData.get(scope);
        const out: Array<[string, readonly (string | null)[]]> = [];
        if (bucket) {
          for (const [k, v] of bucket.entries()) {
            if (k.startsWith(prefix)) out.push([k, v]);
          }
        }
        return out;
      },
      write: async (scope, changes: readonly Mutation[]) => {
        let bucket = this.replicaData.get(scope);
        if (!bucket) {
          bucket = new Map();
          this.replicaData.set(scope, bucket);
        }
        const keys: string[] = [];
        for (const c of changes) {
          keys.push(c.key);
          bucket.set(c.key, [c.value]);
        }
        const vec = this.replicaVectors.get(scope) ?? {};
        vec[actorId] = (vec[actorId] ?? 0) + changes.length;
        this.replicaVectors.set(scope, vec);
        for (const l of this.replicaListeners) l(scope, keys);
      },
      vector: (scope) => ({ ...(this.replicaVectors.get(scope) ?? {}) }),
      subscribe: (listener) => {
        this.replicaListeners.add(listener);
        return () => {
          this.replicaListeners.delete(listener);
        };
      },
    };
  }
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-gw-auto-'));
  tempDirs.push(dir);
  return dir;
}

function makeIdentity(instanceId: string, deviceId: string, accountId = 'acc-1'): Identity {
  return {
    issuerId: 'tandem-test',
    accountId,
    networkId: 'net-1',
    appId: 'yuri',
    deviceId,
    instanceId,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('createGatewayAutomation: real Gateway event -> persistence check -> LLM -> usage ledger -> knowledge & permissions', () => {
  it('consumes real CanonicalEventBus events, verifies OpenCode upstream persistence, invokes LlmGateway, records usage calls, and commits summary/memory/matter', async () => {
    const dataDir = makeTempDir();
    const cfg = buildGatewayConfig({
      dataDir,
      eventLogDbPath: path.join(dataDir, 'events.sqlite'),
      runtime: 'test',
    });

    // Real OpenCode v2 upstream message state (starts unsettled, then settles)
    let turnSettled = false;
    const upstreamSessions: Record<string, Record<string, unknown>> = {
      'ses-real-1': {
        id: 'ses-real-1',
        projectID: 'proj-alpha',
        directory: '/workspace/alpha',
        title: 'Implement payment retry',
        time: { created: 1000, updated: 2000 },
      },
      'ses-sched-internal': {
        id: 'ses-sched-internal',
        projectID: 'proj-alpha',
        directory: '/workspace/alpha',
        title: '[Scheduled] Nightly check',
        metadata: { yuri: { scheduledTask: { taskID: 'nightly-1' } } },
        time: { created: 1000, updated: 2000 },
      },
    };

    const upstream: SessionUpstreamService = {
      apiBaseUrl: () => 'http://opencode.internal',
      fetch: (async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        const sessMatch = /^\/api\/session\/([^/]+)$/.exec(url.pathname);
        if (sessMatch) {
          const sid = decodeURIComponent(sessMatch[1]!);
          const sess = upstreamSessions[sid];
          if (!sess) return Response.json({ error: 'not_found' }, { status: 404 });
          return Response.json({ data: sess });
        }
        const msgMatch = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname);
        if (msgMatch) {
          const sid = decodeURIComponent(msgMatch[1]!);
          if (!upstreamSessions[sid]) return Response.json({ error: 'not_found' }, { status: 404 });
          const messages = [
            {
              id: 'msg-u1',
              sessionID: sid,
              type: 'user',
              time: { created: 1100 },
              content: [{ type: 'text', text: 'Add idempotency key to payment webhook and remember we use Stripe v2026.' }],
            },
            {
              id: 'msg-a1',
              sessionID: sid,
              type: 'assistant',
              parentID: 'msg-u1',
              model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
              time: turnSettled ? { created: 1200, completed: 1500 } : { created: 1200 },
              content: [
                {
                  type: 'tool',
                  id: 'call-1',
                  name: 'edit',
                  state: { status: turnSettled ? 'completed' : 'running', output: 'Edited webhook.ts' },
                },
                {
                  type: 'text',
                  text: 'Added idempotency key validation to webhook.ts and passed unit tests.',
                },
              ],
            },
          ];
          return Response.json({ data: messages });
        }
        if (url.pathname === '/api/session') {
          return Response.json({ data: Object.values(upstreamSessions) });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      }) as typeof globalThis.fetch,
    };

    // Real LlmGateway backed by a delegate returning structured JSON
    let llmCalls = 0;
    const llmDelegate: GatewayLlmDelegate = {
      catalog: async () => ({
        connected: ['openai'],
        providers: [{ id: 'openai', name: 'OpenAI' }],
        models: [{ providerID: 'openai', modelID: 'gpt-4.1-mini', name: 'GPT-4.1 Mini' },
          { providerID: 'openai', modelID: 'chosen', name: 'Selected model' },
          { providerID: 'offline', modelID: 'unavailable', name: 'Disconnected' }],
      }),
      complete: async (body) => {
        llmCalls += 1;
        expect(body.model).toBe('openai/chosen');
        const system = (body.messages as { role: string; content: string }[])[0]!;
        expect(system.role).toBe('system');
        const purpose = system.content.includes('"memories"') ? 'memory' : system.content;
        const jsonPayload =
          purpose.includes('summary')
            ? {
                summary: {
                  conclusions: ['Added idempotency key validation to payment webhook'],
                  remaining: ['Deploy to staging'],
                },
              }
            : purpose.includes('memory')
              ? {
                  memories: [
                    {
                      id: 'mem-stripe-version',
                      scope: 'proj-alpha',
                      kind: 'fact',
                      body: 'Project uses Stripe v2026 API',
                      shared: true,
                    },
                  ],
                }
              : {
                  matters: [
                    {
                      id: 'mat-payment-webhook',
                      projectId: 'proj-alpha',
                      title: 'Payment webhook idempotency',
                      progress: 'Code implemented and unit-tested',
                      status: 'in_progress',
                    },
                  ],
                };
        return {
          id: `llm-req-${llmCalls}`,
          providerID: 'openai',
          modelID: 'chosen',
          choices: [{ message: { content: JSON.stringify(jsonPayload) } }],
          usage: {
            inputTokens: 120,
            outputTokens: 45,
            reasoningTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0.0004,
          },
        };
      },
      createChatCompletion: async () => {
        throw new Error('not_used');
      },
      stop: async () => {},
    };

    // Capture YU usage ledger calls (beginCall / settleCall / recordTurn)
    const usageBegins: Array<Record<string, unknown>> = [];
    const usageSettles: Array<Record<string, unknown>> = [];
    const usageTurns: Array<Record<string, unknown>> = [];

    const appLayer = Layer.mergeAll(
      CanonicalEventBusLive,
      makeLlmGatewayFromDelegate(llmDelegate),
    ).pipe(Layer.provide(Layer.merge(Layer.succeed(GatewayConfig, cfg), SqliteManagerLive)));

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const eventBus = yield* CanonicalEventBus;
          const llm = yield* LlmGateway;
          const mesh = new MeshHarness();
          const self = makeIdentity('inst-gw-a', 'dev-a');
          const replica = mesh.createReplica('inst-gw-a');
          yield* Effect.promise(() => replica.write(memoryScope, [{ key: memoryKey, value: 'on:0' }]));
          const caller: Caller = { principal: self, signal: new AbortController().signal };

          const automation = createGatewayAutomation(
            { network: mesh.createNetwork(self), replica, dataDir },
            {
              eventBus,
              upstream,
              llm,
              smallModel: createSmallModelService({
                settings: { read: async () => ({ summaryModelMode: 'custom' }), persist: async () => ({}) },
                llm: llmDelegate,
              }),
              defaultInstanceId: () => 'opencode:builtin',
              usage: {
                beginCall: async (input) => {
                  usageBegins.push(input as unknown as Record<string, unknown>);
                },
                settleCall: async (input) => {
                  usageSettles.push(input as unknown as Record<string, unknown>);
                },
                recordTurn: async (input) => {
                  usageTurns.push(input as unknown as Record<string, unknown>);
                },
              },
              scheduledTasks: {
                sessionTaskKeys: (sids) => {
                  const m = new Map<string, string>();
                  if (sids.includes('ses-sched-internal')) m.set('ses-sched-internal', '["proj-alpha","nightly-1"]');
                  return m;
                },
                listRuns: () => ({
                  runs: [
                    {
                      id: 'run-legacy-1',
                      projectId: 'proj-alpha',
                      taskId: 'daily-brief',
                      taskName: 'Daily Brief',
                      trigger: 'scheduled',
                      status: 'success',
                      sessionId: null,
                      directory: null,
                      error: null,
                      startedAt: Date.parse('2026-12-31T08:00:02Z'),
                      finishedAt: Date.parse('2026-12-31T08:00:10Z'),
                      durationMs: 8000,
                      slotAt: Date.parse('2026-12-31T08:00:00Z'),
                    },
                  ],
                  nextCursor: null,
                  complete: true,
                }),
              },
              consumers: ['summary', 'memory', 'matter'],
              autoDispatch: true,
              autoRecover: false,
            },
          );
          yield* Effect.promise(() => automation.ready);
          const knowledge = (path: string, body?: unknown) => automation.handle(new Request(`http://local/api/yuri/swarm/automation/knowledge/${path}`,
            body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }), caller);
          const chosen = { providerID: 'openai', modelID: 'chosen' };
          yield* Effect.promise(async () => {
            const catalog = await (await knowledge('model')).json();
            expect(catalog).toMatchObject({ selected: null, models: [{ modelID: 'gpt-4.1-mini' }, { ...chosen, label: 'Selected model' }] });
            expect((await knowledge('model', { selected: { providerID: 'offline', modelID: 'unavailable' } })).status).toBe(400);
            expect((await knowledge('model', { selected: chosen })).status).toBe(200);
            expect(await (await knowledge('model')).json()).toMatchObject({ selected: chosen });
          });

          // 1. Unsettled turn event MUST NOT enqueue jobs or call LLM
          yield* eventBus.publish({
            type: 'session.execution.succeeded',
            instanceId: 'opencode:builtin',
            sessionId: 'ses-real-1',
            properties: { sessionID: 'ses-real-1' },
          });
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 40)));
          expect(yield* Effect.promise(() => automation.listJobs())).toHaveLength(0);
          expect(llmCalls).toBe(0);

          // 2. Internal scheduled task session MUST NOT trigger recursive extraction
          turnSettled = true;
          yield* eventBus.publish({
            type: 'session.execution.succeeded',
            instanceId: 'opencode:builtin',
            sessionId: 'ses-sched-internal',
            properties: { sessionID: 'ses-sched-internal' },
          });
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 40)));
          expect(yield* Effect.promise(() => automation.listJobs({ sid: 'ses-sched-internal' }))).toHaveLength(0);

          // 3. Settled real interactive turn event -> verifies upstream -> invokes LLM -> records usage -> commits knowledge
          yield* eventBus.publish({
            type: 'session.execution.succeeded',
            instanceId: 'opencode:builtin',
            sessionId: 'ses-real-1',
            properties: { sessionID: 'ses-real-1' },
          });

          yield* Effect.promise(async () => {
            for (let i = 0; i < 60; i += 1) {
              const jobs = await automation.listJobs({ sid: 'ses-real-1' });
              if (jobs.length === 3 && jobs.every((j) => j.state === 'committed')) break;
              await new Promise((r) => setTimeout(r, 15));
            }
          });

          const committed = yield* Effect.promise(() => automation.listJobs({ sid: 'ses-real-1' }));
          expect(committed).toHaveLength(3);
          expect(committed.every((j) => j.state === 'committed')).toBe(true);
          expect(llmCalls).toBe(3);

          // Usage ledger recorded all 3 calls (begin + settle with nested tokens) and real turn provider/model
          expect(usageBegins).toHaveLength(3);
          expect(usageBegins.every(call => call.model === 'chosen')).toBe(true);
          yield* Effect.promise(async () => {
            expect((await knowledge('model', { selected: null })).status).toBe(200);
            const runs = await (await knowledge('runs?limit=2')).json();
            expect(runs).toMatchObject({ total: 3, items: [{ ...chosen, state: 'committed', stage: 'accepted' }, { ...chosen }] });
            expect(await (await knowledge('runs?offset=2')).json()).toMatchObject({ total: 3, items: [{ ...chosen }] });
            expect(JSON.stringify(runs)).not.toMatch(/inputRef|grant|Stripe|resultDigest|excerpt|proposedChanges/);
          });
          expect(usageSettles).toHaveLength(3);
          expect(usageTurns.length).toBeGreaterThanOrEqual(1);
          expect(usageTurns[0]!.provider).toBe('anthropic');
          expect(usageTurns[0]!.model).toBe('claude-sonnet-4');
          expect(JSON.stringify(usageBegins)).not.toContain('Stripe v2026');
          expect(
            usageSettles.every((s) => {
              const tokens = s.tokens as { input?: number; output?: number } | undefined;
              return s.status === 'settled' && tokens?.input === 120 && tokens?.output === 45;
            }),
          ).toBe(true);

          // Knowledge items produced and queryable via local HTTP API
          const listRes = yield* Effect.promise(() =>
            automation.handle(new Request('http://localhost/api/yuri/swarm/automation/knowledge?projectId=proj-alpha'), caller),
          );
          expect(listRes.status).toBe(200);
          const listJson = (yield* Effect.promise(() => listRes.json())) as {
            items: Array<{ entityType: string; id: string }>;
          };
          expect(listJson.items.some((i) => i.entityType === 'summary')).toBe(true);
          expect(listJson.items.some((i) => i.entityType === 'memory' && i.id === 'mem-stripe-version')).toBe(true);
          expect(listJson.items.some((i) => i.entityType === 'matter' && i.id === 'mat-payment-webhook')).toBe(true);

          // Replica synced all three partitions
          expect([...replica.scan('swarm.knowledge.summary.proj-alpha', '')].length).toBeGreaterThanOrEqual(1);
          expect([...replica.scan('swarm.knowledge.memory.project.proj-alpha', '')].length).toBeGreaterThanOrEqual(1);
          expect([...replica.scan('swarm.knowledge.matter.proj-alpha', '')].length).toBeGreaterThanOrEqual(1);

          // 4. Existing scheduled-tasks run deduplicates swarm scheduled trigger for same taskId + instant
          const schedRes = yield* Effect.promise(() =>
            automation.triggerScheduledRun(caller, {
              taskId: 'daily-brief',
              scheduleRevision: 'v1',
              scheduledInstant: '2026-12-31T08:00:00Z',
            }),
          );
          expect(schedRes.accepted).toBe(false);
          expect(schedRes.deduplicated).toBe(true);

          yield* Effect.promise(async () => {
            await automation.close();
          });
        }).pipe(Effect.provide(appLayer)),
      ),
    );
  });

  it('works cleanly through real swarm/permissions.ts openDevicePolicies when worker service is granted vs denied', async () => {
    const mesh = new MeshHarness();
    const idSrc = makeIdentity('inst-perm-src', 'dev-src');
    const idWrk = makeIdentity('inst-perm-wrk', 'dev-wrk');
    const srcDir = makeTempDir();
    const wrkDir = makeTempDir();

    const srcPolicies = await openDevicePolicies(srcDir, mesh.createNetwork(idSrc));
    const wrkPolicies = await openDevicePolicies(wrkDir, mesh.createNetwork(idWrk));

    const upstream: SessionUpstreamService = {
      apiBaseUrl: () => 'http://opencode.internal',
      fetch: (async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === '/api/session/ses-p1') {
          return Response.json({ data: { id: 'ses-p1', projectID: 'proj-p', time: { created: 1, updated: 2 } } });
        }
        if (url.pathname === '/api/session/ses-p1/message') {
          return Response.json({
            data: [
              { id: 'u1', sessionID: 'ses-p1', type: 'user', time: { created: 10 }, content: [{ type: 'text', text: 'Summarize permission test' }] },
              { id: 'a1', sessionID: 'ses-p1', type: 'assistant', parentID: 'u1', time: { created: 11, completed: 12 }, content: [{ type: 'text', text: 'Done.' }] },
            ],
          });
        }
        return Response.json({ data: [] });
      }) as typeof globalThis.fetch,
    };

    const nowRef = { value: 1_700_000_000_000 };
    const clock = () => nowRef.value;

    await mesh.createReplica('src').write(memoryScope, [{ key: memoryKey, value: 'on:0' }]);
    const source = createGatewayAutomation(
      { network: srcPolicies.network, replica: mesh.createReplica('src'), dataDir: srcDir },
      {
        upstream,
        worker: { enabled: false, retryDelayMs: 1_000 },
        consumers: ['summary'],
        autoRecover: false,
        clock,
      },
    );
    const worker = createGatewayAutomation(
      { network: wrkPolicies.network, replica: mesh.createReplica('wrk'), dataDir: wrkDir },
      {
        worker: { enabled: true, supportedConsumers: ['summary'] },
        clock,
        invokeModel: async (req) => ({
          proposedChanges: {
            summary: {
              sid: req.input.sid,
              projectId: 'proj-p',
              range: req.input.range,
              conclusions: ['Authorized via permissions.ts worker grant'],
              remaining: [],
              evidenceRefs: [{ sid: req.input.sid, turnId: req.input.range.from }],
            },
          },
        }),
        autoRecover: false,
      },
    );
    await Promise.all([source.ready, worker.ready]);

    await source.ingestEvent({
      seq: 1,
      type: 'session.execution.succeeded',
      instanceId: 'inst-perm-src',
      sessionId: 'ses-p1',
      properties: { sessionID: 'ses-p1' },
    });

    // Without 'worker' grant in permissions.ts, dispatch is rejected (403 -> retry_wait)
    await source.dispatchPending();
    expect((await source.listJobs({ sid: 'ses-p1' }))[0]!.state).toBe('retry_wait');

    // Grant 'worker' on both sides via real permissions.ts update()
    srcPolicies.update({ deviceId: 'dev-wrk', access: 'delegate', allowedServices: ['worker'], expectedRevision: 0 });
    wrkPolicies.update({ deviceId: 'dev-src', access: 'delegate', allowedServices: ['worker'], expectedRevision: 0 });

    // Retry delay elapses -> reconcile moves retry_wait -> pending -> dispatch succeeds across permissions.ts!
    nowRef.value += 2_000;
    await source.reconcileAndRecover();
    await source.dispatchPending();
    const committed = (await source.listJobs({ sid: 'ses-p1' })).find((j) => j.state === 'committed');
    expect(committed).toBeDefined();
    expect(committed!.attempt).toBe(2);

    await Promise.all([source.close(), worker.close()]);
    srcPolicies.close();
    wrkPolicies.close();
  });

  it('enforces strict turnId lookup (no fallback to latest), propagates read failures instead of faking empty success, skips recordTurn without real provider/model, and paginates all scheduled runs without time approximation', async () => {
    const { createGatewaySourceDataPort, createGatewayExistingTaskDedup } = await import('./index.ts');

    // 1. Explicit turnId mismatch MUST return null (never fall back to latest), and missing provider/model MUST NOT fabricate recordTurn
    const turnCalls: Array<Record<string, unknown>> = [];
    let failMode: 'none' | 'session_503' | 'messages_502' | 'list_500' = 'none';

    const upstream: SessionUpstreamService = {
      apiBaseUrl: () => 'http://opencode.internal',
      fetch: (async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === '/api/session') {
          if (failMode === 'list_500') return Response.json({ error: 'boom' }, { status: 500 });
          return Response.json({ data: [{ id: 'ses-strict', projectID: 'proj-s', time: { created: 1, updated: 2 } }] });
        }
        if (url.pathname === '/api/session/ses-strict') {
          if (failMode === 'session_503') return Response.json({ error: 'unavailable' }, { status: 503 });
          return Response.json({ data: { id: 'ses-strict', projectID: 'proj-s', time: { created: 1, updated: 2 } } });
        }
        if (url.pathname === '/api/session/ses-strict/message') {
          if (failMode === 'messages_502') return Response.json({ error: 'bad_gateway' }, { status: 502 });
          return Response.json({
            data: [
              { id: 'u1', sessionID: 'ses-strict', type: 'user', time: { created: 10 }, content: [{ type: 'text', text: 'First turn' }] },
              // Intentionally NO model/provider metadata on assistant message
              { id: 'a1', sessionID: 'ses-strict', type: 'assistant', parentID: 'u1', time: { created: 11, completed: 12 }, content: [{ type: 'text', text: 'Reply 1' }] },
            ],
          });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      }) as typeof globalThis.fetch,
    };

    const sourcePort = createGatewaySourceDataPort({
      upstream,
      settings: {
        read: async () => {
          throw new Error('settings_disk_io_error');
        },
      },
      usage: {
        beginCall: async () => {},
        settleCall: async () => {},
        recordTurn: async (input) => {
          turnCalls.push(input as unknown as Record<string, unknown>);
        },
      },
    });

    // Explicit non-existent turnId MUST return null, NOT fall back to 'u1'
    expect(await sourcePort.getSettledTurnState('ses-strict', 'turn-does-not-exist')).toBeNull();

    // Matching turnId succeeds, but because original turn has no provider/model, recordTurn MUST NOT be called with fabricated values
    const found = await sourcePort.getSettledTurnState('ses-strict', 'u1');
    expect(found).not.toBeNull();
    expect(found!.turnId).toBe('u1');
    expect(turnCalls).toHaveLength(0);

    // Upstream read failures MUST reject instead of masquerading as empty/true success
    failMode = 'session_503';
    await expect(sourcePort.getSettledTurnState('ses-strict', 'u1')).rejects.toThrow();

    failMode = 'messages_502';
    await expect(sourcePort.getSettledTurnState('ses-strict', 'u1')).rejects.toThrow();

    failMode = 'list_500';
    await expect(sourcePort.listSettledTurns()).rejects.toThrow();

    await expect(sourcePort.verifyProjectExists!('proj-s')).rejects.toThrow(/settings_disk_io_error/);

    // 2. Paginated listRuns dedup: scans beyond first 20 items via nextCursor, uses run.id / exact slotAt, NEVER approximates by startedAt
    const page1Runs = Array.from({ length: 20 }, (_, i) => ({
      id: `run-p1-${i}`,
      taskId: 'nightly-sync',
      status: 'success',
      // Started 5 seconds after target instant, with NO matching slotAt -> MUST NOT match via time approximation
      startedAt: Date.parse('2026-12-31T09:00:05Z') + i * 1000,
      slotAt: null,
    }));
    const page2Runs = [
      {
        id: 'run-p2-exact-slot',
        taskId: 'nightly-sync',
        status: 'success',
        startedAt: Date.parse('2026-12-31T10:00:12Z'),
        slotAt: Date.parse('2026-12-31T10:00:00Z'),
      },
      {
        id: 'run-p2-running',
        taskId: 'other-task',
        status: 'running',
        startedAt: Date.parse('2026-12-31T11:00:00Z'),
        slotAt: null,
      },
    ];

    const seenCursors: Array<string | null | undefined> = [];
    const dedup = createGatewayExistingTaskDedup({
      selfInstanceId: 'inst-dedup',
      scheduledTasks: {
        listRuns: (query) => {
          seenCursors.push(query?.before);
          if (!query?.before) {
            return { runs: page1Runs, nextCursor: 'cursor-page-2', complete: false };
          }
          if (query.before === 'cursor-page-2') {
            return { runs: page2Runs, nextCursor: null, complete: true };
          }
          return { runs: [], nextCursor: null, complete: true };
        },
      },
    });

    // Near startedAt (09:00:05Z vs 09:00:00Z) without exact slotAt MUST NOT deduplicate
    const nearMiss = await dedup.hasExistingScheduledRun!({
      taskId: 'nightly-sync',
      scheduleRevision: 'v1',
      scheduledInstant: '2026-12-31T09:00:00Z',
    });
    expect(nearMiss.exists).toBe(false);
    // Must have paginated past page 1!
    expect(seenCursors).toContain('cursor-page-2');

    // Exact slotAt on page 2 (index > 20) MUST be found and deduplicated
    const exactPage2 = await dedup.hasExistingScheduledRun!({
      taskId: 'nightly-sync',
      scheduleRevision: 'v1',
      scheduledInstant: '2026-12-31T10:00:00Z',
    });
    expect(exactPage2.exists).toBe(true);
    expect(exactPage2.status).toBe('completed');

    // Running task on page 2 MUST deduplicate overlapping trigger
    const runningPage2 = await dedup.hasExistingScheduledRun!({
      taskId: 'other-task',
      scheduleRevision: 'v1',
      scheduledInstant: '2026-12-31T12:00:00Z',
    });
    expect(runningPage2.exists).toBe(true);
    expect(runningPage2.status).toBe('accepted');
  });
});
