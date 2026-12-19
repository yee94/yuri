import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Exit, Layer, ManagedRuntime, Scope } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { buildGatewayConfig, GatewayConfig } from '../../core/config.ts';
import { CanonicalEventBus, CanonicalEventBusLive } from '../../core/event-bus.ts';
import { SqliteManagerLive, openSqliteDb } from '../../core/sqlite.ts';
import type { Settings, SettingsStore } from '../config/settings-store.ts';
import { createRemoteHostsService } from '../remote-hosts/service.ts';
import {
  matchProjectOwner,
  registerProjectOrderConsumer,
  type ProjectOwnerCandidate,
  type SessionMetaSummary,
} from './project-order-consumer.ts';

function makeMemorySettingsStore(initial: Settings, onChanged?: (next: Settings) => void): SettingsStore {
  let state: Settings = structuredClone(initial);
  let tail: Promise<unknown> = Promise.resolve();
  return {
    read: async () => structuredClone(state),
    persist: (changes) => {
      const nextTask = tail.then(async () => {
        const resolved = typeof changes === 'function' ? await changes(structuredClone(state)) : changes;
        if (Object.keys(resolved).length === 0) return structuredClone(state);
        state = { ...state, ...resolved };
        onChanged?.(structuredClone(state));
        return structuredClone(state);
      });
      tail = nextTask.catch(() => {});
      return nextTask;
    },
  };
}

describe('matchProjectOwner', () => {
  it('prefers tagged workspaces, single-path projects on root collision, and resolves worktree aliases', () => {
    const projects: ProjectOwnerCandidate[] = [
      { id: 'ws_multi', path: '/repo/a', paths: ['/repo/a', '/repo/b'], remoteProjectId: 'ws_remote' },
      { id: 'local_a', path: '/repo/a' },
      { id: 'local_nested', path: '/repo/a/sub' },
    ];
    expect(matchProjectOwner(projects, '/repo/a')).toBe('local_a');
    expect(matchProjectOwner(projects, '/repo/a', { workspaceId: 'ws_multi' })).toBe('ws_multi');
    expect(matchProjectOwner(projects, '/repo/a', { workspaceId: 'ws_remote' })).toBe('ws_multi');
    expect(matchProjectOwner(projects, '/repo/a/sub/src')).toBe('local_nested');

    const aliases = new Map<string, readonly string[]>([
      ['/repo/b', ['/worktrees/b-feat']],
    ]);
    expect(matchProjectOwner(projects, '/worktrees/b-feat/src', { worktreeAliasesByRoot: aliases })).toBe('ws_multi');
  });
});

describe('project-order-consumer', () => {
  const makeBusRuntime = () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-project-order-'));
    const configLayer = Layer.succeed(
      GatewayConfig,
      buildGatewayConfig({ dataDir, runtime: 'test' }),
    );
    const busLayer = CanonicalEventBusLive.pipe(
      Layer.provide(SqliteManagerLive),
      Layer.provide(configLayer),
    );
    const runtime = ManagedRuntime.make(Layer.mergeAll(configLayer, busLayer));
    return {
      runtime,
      cleanup: async () => {
        await runtime.dispose();
        fs.rmSync(dataDir, { recursive: true, force: true });
      },
    };
  };

  it('promotes local and remote projects identically on user-send and turn-completion events', async () => {
    const { runtime, cleanup } = makeBusRuntime();
    const scope = Effect.runSync(Scope.make());
    let clock = 1_000;
    const hubId = 'hub-1';
    const writes: Settings[] = [];
    const settings = makeMemorySettingsStore(
      {
        projects: [
          { id: 'local_a', path: '/local/a' },
          { id: 'local_b', path: '/local/b' },
        ],
        hubProjectLayout: { hubId, order: ['local_a', 'local_b', 'remote_1'], collapsed: { local_b: true } },
        projectOrderActivity: { since: 500, byId: {} },
      },
      (next) => writes.push(next),
    );
    const remoteProjects: ProjectOwnerCandidate[] = [
      { id: 'remote_1', path: '/remote/yuri', remoteProjectId: 'path_remote_yuri' },
    ];
    const readRemoteWorktrees = vi.fn(async (_hostId: string, root: string) =>
      root === '/remote/yuri' ? ['/remote/yuri', '/remote/.worktrees/release-0.4'] : [],
    );
    const readRemoteSession = vi.fn(async (_hostId: string, sessionID: string): Promise<SessionMetaSummary | null> => {
      if (sessionID === 'ses_rem_sub') return { id: sessionID, parentID: 'ses_rem_root', directory: '/remote/yuri' };
      if (sessionID === 'ses_rem_sched') return { id: sessionID, title: '[Scheduled] nightly', directory: '/remote/yuri' };
      return { id: sessionID, title: 'Feature work', directory: '/remote/.worktrees/release-0.4' };
    });

    try {
      const bus = await runtime.runPromise(
        Scope.provide(
          Effect.gen(function* () {
            const eventBus = yield* CanonicalEventBus;
            yield* registerProjectOrderConsumer(eventBus, {
              hubId,
              settings,
              listRemoteProjects: (hostId) => (hostId === 'host-mc2' ? remoteProjects : []),
              resolveLocalGitRoot: async (dir) => (dir === '/local/.wt/b-branch' ? '/local/b' : null),
              readRemoteWorktrees,
              readRemoteSession,
              now: () => clock,
            });
            return eventBus;
          }),
          scope,
        ),
      );

      // 1. Remote turn completion in a Git worktree promotes remote_1 above local projects,
      //    even if the remote clock (`created`) lags behind the Hub's `since`.
      clock = 2_000;
      await runtime.runPromise(
        bus.publish({
          type: 'yuri:host-event',
          targetHostId: 'host-mc2',
          directory: 'global',
          properties: {
            hubId,
            hostId: 'host-mc2',
            instanceId: 'inst-mc2',
            generation: 'gen-1',
            directory: '/remote/.worktrees/release-0.4',
            payload: {
              type: 'session.execution.succeeded',
              created: 100, // remote clock older than Hub `since` (500)
              properties: { sessionID: 'ses_rem_1' },
            },
          },
          persist: false,
        }),
      );
      await vi.waitFor(async () => {
        const cur = await settings.read();
        expect((cur.hubProjectLayout as { order: string[] }).order).toEqual(['remote_1', 'local_a', 'local_b']);
      });
      expect((await settings.read()).hubProjectLayout).toMatchObject({ collapsed: { local_b: true } });

      // 2. Local user-send in a local Git worktree promotes local_b above remote_1.
      clock = 3_000;
      await runtime.runPromise(
        bus.publish({
          type: 'session.inbox.enqueued',
          sessionId: 'ses_loc_1',
          directory: '/local/.wt/b-branch',
          properties: { sessionID: 'ses_loc_1', item: { type: 'user' } },
          persist: false,
        }),
      );
      await vi.waitFor(async () => {
        const cur = await settings.read();
        expect((cur.hubProjectLayout as { order: string[] }).order).toEqual(['local_b', 'remote_1', 'local_a']);
      });

      // 3. Remote user-send wrapped as `yuri:session-work` promotes remote_1 back to top.
      clock = 4_000;
      await runtime.runPromise(
        bus.publish({
          type: 'yuri:host-event',
          targetHostId: 'host-mc2',
          directory: 'global',
          properties: {
            hubId,
            hostId: 'host-mc2',
            instanceId: 'inst-mc2',
            generation: 'gen-1',
            directory: '/remote/yuri',
            payload: {
              type: 'yuri:session-work',
              properties: {
                type: 'session.execution.started',
                directory: '/remote/yuri',
                properties: { sessionID: 'ses_rem_1' },
              },
            },
          },
          persist: false,
        }),
      );
      await vi.waitFor(async () => {
        const cur = await settings.read();
        expect((cur.hubProjectLayout as { order: string[] }).order).toEqual(['remote_1', 'local_b', 'local_a']);
      });

      // 4. Noise events (subagents, scheduled tasks, sync replicas, session.updated, foreign hub) never reorder.
      const writesBeforeNoise = writes.length;
      clock = 5_000;
      await runtime.runPromise(
        Effect.all([
          // Remote subagent
          bus.publish({
            type: 'yuri:host-event',
            targetHostId: 'host-mc2',
            properties: {
              hubId,
              hostId: 'host-mc2',
              directory: '/remote/yuri',
              payload: { type: 'session.execution.succeeded', properties: { sessionID: 'ses_rem_sub' } },
            },
            persist: false,
          }),
          // Remote scheduled session
          bus.publish({
            type: 'yuri:host-event',
            targetHostId: 'host-mc2',
            properties: {
              hubId,
              hostId: 'host-mc2',
              directory: '/remote/yuri',
              payload: { type: 'session.execution.succeeded', properties: { sessionID: 'ses_rem_sched' } },
            },
            persist: false,
          }),
          // Local sync replica
          bus.publish({
            type: 'session.execution.succeeded',
            sessionId: 'ses_sync',
            directory: '/local/a',
            properties: { sessionID: 'ses_sync', durable: { kind: 'sync' } },
            persist: false,
          }),
          // Local session.updated (title change etc. must not promote)
          bus.publish({
            type: 'session.updated',
            sessionId: 'ses_upd',
            directory: '/local/a',
            properties: { info: { id: 'ses_upd', title: 'Renamed', directory: '/local/a' } },
            persist: false,
          }),
          // Foreign hub remote event
          bus.publish({
            type: 'yuri:host-event',
            targetHostId: 'host-mc2',
            properties: {
              hubId: 'other-hub',
              hostId: 'host-mc2',
              directory: '/remote/yuri',
              payload: { type: 'session.execution.succeeded', properties: { sessionID: 'ses_rem_1' } },
            },
            persist: false,
          }),
        ]),
      );
      await new Promise((r) => setTimeout(r, 30));
      expect(writes.length).toBe(writesBeforeNoise);
      expect(((await settings.read()).hubProjectLayout as { order: string[] }).order).toEqual([
        'remote_1',
        'local_b',
        'local_a',
      ]);

      // 5. Worktree topology invalidation triggers a fresh remote worktree lookup.
      expect(readRemoteWorktrees).toHaveBeenCalledTimes(1);
      await runtime.runPromise(
        bus.publish({
          type: 'yuri:host-event',
          targetHostId: 'host-mc2',
          properties: {
            hubId,
            hostId: 'host-mc2',
            payload: { type: 'yuri:worktree-topology-changed', properties: {} },
          },
          persist: false,
        }),
      );
      readRemoteWorktrees.mockResolvedValueOnce(['/remote/yuri', '/remote/.worktrees/new-wt']);
      clock = 6_000;
      await runtime.runPromise(
        bus.publish({
          type: 'yuri:host-event',
          targetHostId: 'host-mc2',
          properties: {
            hubId,
            hostId: 'host-mc2',
            directory: '/remote/.worktrees/new-wt',
            payload: { type: 'turn.completed', properties: { sessionID: 'ses_rem_new' } },
          },
          persist: false,
        }),
      );
      await vi.waitFor(() => expect(readRemoteWorktrees).toHaveBeenCalledTimes(2));
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await cleanup();
    }
  });

  it('ignores local child sessions, system messages, and respects non-manual sort modes', async () => {
    const { runtime, cleanup } = makeBusRuntime();
    const scope = Effect.runSync(Scope.make());
    let clock = 2_000;
    const hubId = 'hub-2';
    const settings = makeMemorySettingsStore({
      projects: [
        { id: 'local_a', path: '/local/a' },
        { id: 'local_b', path: '/local/b' },
      ],
      hubProjectLayout: { hubId, order: ['local_a', 'local_b'], collapsed: {} },
      projectOrderActivity: { since: 1_000, byId: {} },
    });

    try {
      const bus = await runtime.runPromise(
        Scope.provide(
          Effect.gen(function* () {
            const eventBus = yield* CanonicalEventBus;
            yield* registerProjectOrderConsumer(eventBus, {
              hubId,
              settings,
              listRemoteProjects: () => [],
              isLocalChildSession: (id) => id === 'ses_child',
              now: () => clock,
            });
            return eventBus;
          }),
          scope,
        ),
      );

      await runtime.runPromise(
        Effect.all([
          bus.publish({
            type: 'session.execution.succeeded',
            sessionId: 'ses_child',
            directory: '/local/b',
            properties: { sessionID: 'ses_child' },
            persist: false,
          }),
          bus.publish({
            type: 'message.updated',
            sessionId: 'ses_root_b',
            directory: '/local/b',
            properties: { sessionID: 'ses_root_b', info: { role: 'user', clientRole: 'system' } },
            persist: false,
          }),
          bus.publish({
            type: 'message.updated',
            sessionId: 'ses_root_b',
            directory: '/local/b',
            properties: { sessionID: 'ses_root_b', info: { role: 'assistant' } },
            persist: false,
          }),
        ]),
      );
      await new Promise((r) => setTimeout(r, 30));
      expect(((await settings.read()).hubProjectLayout as { order: string[] }).order).toEqual(['local_a', 'local_b']);

      // Genuine user message promotes local_b.
      clock = 3_000;
      await runtime.runPromise(
        bus.publish({
          type: 'message.updated',
          sessionId: 'ses_root_b',
          directory: '/local/b',
          properties: { sessionID: 'ses_root_b', info: { role: 'user' } },
          persist: false,
        }),
      );
      await vi.waitFor(async () => {
        expect(((await settings.read()).hubProjectLayout as { order: string[] }).order).toEqual(['local_b', 'local_a']);
      });

      // Alphabetical sort mode ignores promotions.
      await settings.persist({ projectSortOrder: 'a-z' });
      clock = 4_000;
      await runtime.runPromise(
        bus.publish({
          type: 'session.execution.succeeded',
          sessionId: 'ses_root_a',
          directory: '/local/a',
          properties: { sessionID: 'ses_root_a' },
          persist: false,
        }),
      );
      await new Promise((r) => setTimeout(r, 30));
      expect(((await settings.read()).hubProjectLayout as { order: string[] }).order).toEqual(['local_b', 'local_a']);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await cleanup();
    }
  });

  it('streams live remote /api/yuri/events (with /api/event?scope=yuri fallback) into project-order-consumer without reordering on connect', async () => {
    const { runtime, cleanup } = makeBusRuntime();
    const scope = Effect.runSync(Scope.make());
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-remote-stream-'));
    const db = await openSqliteDb(path.join(dbDir, 'remote-hosts.sqlite'), { wal: false });
    const encoder = new TextEncoder();
    let pushSse: ((line: string) => void) | null = null;
    const ssePaths: string[] = [];
    let rejectYuriEvents = true;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/api/hosts/capabilities') {
        return Response.json({ remoteProjects: true, protocol: 1, instanceId: 'inst-mc2', version: '0.5.0' });
      }
      if (url.pathname === '/api/yuri/events') {
        ssePaths.push(url.pathname + url.search);
        if (rejectYuriEvents) {
          return Response.json({ code: 'invalid_relay_request' }, { status: 400 });
        }
      }
      if (url.pathname === '/api/event') {
        ssePaths.push(url.pathname + url.search);
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            pushSse = (line: string) => controller.enqueue(encoder.encode(line));
            init?.signal?.addEventListener('abort', () => {
              try { controller.close(); } catch { /* already closed */ }
            }, { once: true });
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.pathname === '/api/git/worktrees') {
        return Response.json([{ path: '/remote/yuri' }, { path: '/remote/wt/feat' }]);
      }
      if (url.pathname.startsWith('/api/session/')) {
        return Response.json({ data: { id: 'ses_live_1', title: 'Live work', directory: '/remote/wt/feat' } });
      }
      return Response.json({ ok: true });
    };

    const bus = await runtime.runPromise(Effect.gen(function* () { return yield* CanonicalEventBus; }));
    const remoteHosts = createRemoteHostsService({
      config: buildGatewayConfig({
        dataDir: dbDir,
        runtime: 'test',
        remoteHostsAdapter: {
          listHosts: () => [{ id: 'host-mc2', name: 'MC2', source: 'relay', baseUrl: 'http://mc2.test' }],
        },
      }),
      db,
      fetchImpl: fakeFetch,
      publishEvent: (event) => {
        void runtime.runPromise(bus.publish({
          type: event.type,
          targetHostId: event.targetHostId,
          directory: event.directory ?? 'global',
          properties: event.properties,
          persist: false,
        })).catch(() => {});
      },
    });
    const savedRemote = remoteHosts.saveProject('host-mc2', { id: 'rem_proj_1', path: '/remote/yuri', label: 'yuri' });
    let clock = 10_000;
    const settings = makeMemorySettingsStore({
      projects: [{ id: 'local_yuri', path: '/local/yuri' }],
      hubProjectLayout: { hubId: remoteHosts.hubId, order: ['local_yuri', savedRemote.id], collapsed: {} },
      projectOrderActivity: { since: 5_000, byId: {} },
    });

    try {
      await runtime.runPromise(
        Scope.provide(
          registerProjectOrderConsumer(bus, {
            hubId: remoteHosts.hubId,
            settings,
            listRemoteProjects: (hostId) => remoteHosts.projects(hostId),
            readRemoteSession: async (hostId, sessionID) => {
              const raw = (await remoteHosts.readConnectedJson(hostId, `/api/session/${encodeURIComponent(sessionID)}`)) as { data?: SessionMetaSummary } | null;
              return raw?.data ?? null;
            },
            readRemoteWorktrees: async (hostId, root) => {
              const raw = await remoteHosts.readConnectedJson(hostId, `/api/git/worktrees?directory=${encodeURIComponent(root)}`);
              return Array.isArray(raw) ? raw.map((e: { path?: string }) => e.path ?? '').filter(Boolean) : null;
            },
            now: () => clock,
          }),
          scope,
        ),
      );

      // Connect host: opens lightweight SSE (falling back from 400 /api/yuri/events to /api/event?scope=yuri)
      // and MUST NOT reorder existing projects on connection completion.
      const lease = await remoteHosts.acquireTask('host-mc2');
      lease.release();
      await vi.waitFor(() => expect(pushSse).not.toBeNull());
      expect(ssePaths).toEqual(['/api/yuri/events', '/api/event?scope=yuri&includeReasoning=false']);
      await new Promise((r) => setTimeout(r, 30));
      expect(((await settings.read()).hubProjectLayout as { order: string[] }).order).toEqual([
        'local_yuri',
        savedRemote.id,
      ]);

      // Live remote completion event in a worktree arrives over the stream -> promotes remote project to top.
      clock = 12_000;
      pushSse!(
        `data: ${JSON.stringify({
          directory: '/remote/wt/feat',
          payload: {
            type: 'yuri:session-work',
            properties: {
              type: 'session.execution.succeeded',
              directory: '/remote/wt/feat',
              properties: { sessionID: 'ses_live_1' },
            },
          },
        })}\n\n`,
      );
      await vi.waitFor(async () => {
        expect(((await settings.read()).hubProjectLayout as { order: string[] }).order).toEqual([
          savedRemote.id,
          'local_yuri',
        ]);
      });
    } finally {
      remoteHosts.close();
      db.close();
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await cleanup();
      fs.rmSync(dbDir, { recursive: true, force: true });
    }
  });
});
