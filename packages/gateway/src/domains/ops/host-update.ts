import { createHash, randomUUID } from 'node:crypto';
import { clamp } from 'radashi';
import type { GatewayConfigData } from '../../core/config.ts';
import type { GatewayRouter, RouteContext } from '../../core/router.ts';
import { readJsonObject, writeFileAtomic } from '../config/settings-store.ts';
import { body, fail, json, route, type Body } from '../workspace/http.ts';

const ACTIVE = new Set(['checking', 'downloading', 'installing', 'restarting']);
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

type Channel = 'stable' | 'beta';
const isChannel = (value: unknown): value is Channel => value === 'stable' || value === 'beta';

interface Release {
  readonly version: string;
  readonly kind?: string;
  readonly build?: number;
  readonly rollback?: boolean;
  readonly integrity?: unknown;
  readonly artifact?: unknown;
  readonly [key: string]: unknown;
}

export function compareVersions(left: string, right: string): number {
  const a = VERSION.exec(left);
  const b = VERSION.exec(right);
  if (!a || !b) return 0;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(a[i]) - Number(b[i]);
    if (diff) return Math.sign(diff);
  }
  if (a[4] === b[4]) return 0;
  if (!a[4]) return 1;
  if (!b[4]) return -1;
  return Math.sign(a[4].localeCompare(b[4], 'en', { numeric: true }));
}

export interface HostUpdateDeps {
  readonly config: GatewayConfigData;
  readonly currentVersion: string;
  readonly serverId: () => Promise<string> | string;
  readonly now?: () => number;
}

/** One host-owned plan and operation authority shared by direct and Relay callers. */
export function createHostUpdateService(deps: HostUpdateDeps) {
  const { config, currentVersion } = deps;
  const now = deps.now ?? Date.now;
  const adapter = config.hostUpdateAdapter;
  let state: { channel: Channel | null; operation: Body | null } = { channel: null, operation: null };
  let initialized: Promise<void> | undefined;
  let recovering = false;
  let queue: Promise<unknown> = Promise.resolve();
  const plans = new Map<Channel, { id: string; key: string; release: Release; expiresAt: number }>();
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // isolate individual listener failure
      }
    }
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const pending = queue.then(work, work);
    queue = pending.catch(() => {});
    return pending;
  };
  const persist = () => writeFileAtomic(config.hostUpdateStateFile, JSON.stringify(state), 0o600);
  const busy = () => Boolean(state.operation && ACTIVE.has(String(state.operation.status)));
  const versionFor = (kind?: unknown) => adapter?.currentVersion?.(typeof kind === 'string' ? kind : undefined) ?? currentVersion;

  const initialize = () =>
    (initialized ??= (async () => {
      const saved = await readJsonObject(config.hostUpdateStateFile);
      state = {
        channel: isChannel(saved.channel) ? saved.channel : null,
        operation: (saved.operation as Body | undefined) ?? null,
      };
      recovering = busy();
    })());

  const reconcileRestart = async () => {
    const operation = state.operation;
    if (!recovering || !operation) return;
    // Only a restarting operation can be verified by the newly running host.
    const matched = operation.status === 'restarting' && operation.version === versionFor(operation.kind);
    const status = matched ? adapter?.verifyRestart?.(operation) ?? 'succeeded' : 'failed';
    if (status === 'pending') return;
    state.operation = { ...operation, status, error: status === 'succeeded' ? null : 'update_interrupted', updatedAt: now() };
    try {
      await persist();
      recovering = false;
      notify();
    } catch (error) {
      state.operation = operation;
      throw error;
    }
  };

  const effectiveChannel = (): Channel =>
    adapter?.channel?.() ?? state.channel ?? (versionFor().includes('-') ? 'beta' : 'stable');

  /** Zero-network cached operation read; never invokes adapter.inspect(). */
  const getCachedState = async () => {
    await initialize();
    if (recovering) {
      await serial(reconcileRestart);
    }
    return {
      channel: effectiveChannel(),
      operation: state.operation ? { ...state.operation } : null,
    };
  };

  const fingerprint = (release: Release, channel: Channel, serverId: string) =>
    createHash('sha256')
      .update(JSON.stringify([release.version, release.kind, release.build, release.rollback, release.integrity, release.artifact, channel, serverId, versionFor(release.kind)]))
      .digest('hex');

  const snapshot = async (channel: Channel, update: Body | null = null, checkError: string | null = null) => ({
    serverId: await deps.serverId(),
    host: adapter?.host ?? 'cli',
    currentVersion: versionFor(update?.kind ?? state.operation?.kind),
    channel,
    supported: Boolean(adapter?.supported),
    reason: adapter?.reason ?? (adapter ? null : 'host_update_unsupported'),
    available: checkError || busy() ? null : Boolean(update),
    update,
    operation: state.operation,
    checkError,
  });

  const get = (requested?: string | null) =>
    serial(async () => {
      await initialize();
      await reconcileRestart();
      const channel = requested ?? effectiveChannel();
      if (!isChannel(channel)) throw fail(400, 'invalid_update_channel');
      if (busy() || !adapter?.supported || !adapter.inspect) return snapshot(channel);
      try {
        const release = (await adapter.inspect(channel)) as Release | null;
        if (!release) return snapshot(channel);
        if (!VERSION.test(release.version) || (channel === 'stable' && release.version.includes('-'))) {
          throw new Error('invalid_update_release');
        }
        const key = fingerprint(release, channel, await deps.serverId());
        let plan = plans.get(channel);
        if (!plan || plan.key !== key || plan.expiresAt <= now()) {
          plan = { id: randomUUID(), key, release, expiresAt: now() + 10 * 60_000 };
          plans.set(channel, plan);
        }
        const { integrity: _integrity, artifact: _artifact, ...visible } = release;
        return snapshot(channel, { ...visible, planId: plan.id, expiresAt: plan.expiresAt });
      } catch {
        // Task state stays observable when release discovery is unavailable.
        return { ...(await snapshot(channel, null, 'update_check_failed')), checkFailed: true };
      }
    });

  const start = (request: Body) =>
    serial(async () => {
      await initialize();
      await reconcileRestart();
      const { version, channel, planId } = request;
      if (typeof version !== 'string' || !VERSION.test(version) || !isChannel(channel) || typeof planId !== 'string') {
        throw fail(400, 'invalid_update_request');
      }
      const previous = state.operation;
      if (previous?.planId === planId && previous.version === version && previous.status !== 'failed') return previous;
      if (busy()) throw fail(409, 'update_in_progress');
      if (!adapter?.supported || !adapter.inspect || !adapter.execute) throw fail(501, 'host_update_unsupported');
      const plan = plans.get(channel);
      if (!plan || plan.id !== planId || plan.expiresAt <= now() || plan.release.version !== version) {
        throw fail(409, 'update_plan_expired');
      }
      const release = (await adapter.inspect(channel)) as Release | null;
      const serverId = await deps.serverId();
      if (!release || fingerprint(release, channel, serverId) !== plan.key) throw fail(409, 'update_plan_changed');
      const installedVersion = versionFor(release.kind);
      const rollbackAllowed = release.rollback && channel === 'stable' && installedVersion.includes('-') && request.allowDowngrade === true;
      if (compareVersions(release.version, installedVersion) < 0 && !rollbackAllowed) {
        throw fail(409, 'update_downgrade_requires_confirmation');
      }
      await adapter.assertReady?.();
      const saved = state;
      state = {
        channel,
        operation: {
          id: randomUUID(), planId, serverId, version, channel, kind: release.kind,
          ...(release.build === undefined ? {} : { build: release.build }),
          status: 'checking', progress: null, error: null, updatedAt: now(),
        },
      };
      try {
        await persist();
      } catch (error) {
        state = saved;
        throw error;
      }
      const operation = { ...state.operation };
      notify();
      const report = async (patch: Body) => {
        Object.assign(state.operation!, patch, { updatedAt: now() });
        await persist();
        notify();
      };
      // The accepted response flushes before the host starts shutting down.
      setTimeout(() => {
        void Promise.resolve()
          .then(() => adapter.execute!({ release, channel, stateFile: config.hostUpdateStateFile, state: structuredClone(state), report, progress }))
          .catch(() => report({ status: 'failed', error: 'update_execution_failed' }))
          .catch(() => {});
      }, 500).unref?.();
      return operation;
    });

  const progress = (percent: number) => {
    if (!busy() || !Number.isFinite(percent)) return;
    const clamped = clamp(percent, 0, 100);
    const prevRounded = typeof state.operation?.progress === 'number' ? Math.round(state.operation.progress) : null;
    Object.assign(state.operation!, { progress: clamped, updatedAt: now() });
    if (Math.round(clamped) !== prevRounded) {
      notify();
    }
    // Progress is advisory; the next status report persists it.
  };

  /** Unauthenticated loopback and URL tokens never authorize self-update; Relay loopback is not trusted. */
  const authorize = (ctx: RouteContext) => {
    const auth = ctx.auth;
    if (!auth?.authenticated || !['cookie', 'bearer', 'pairing'].includes(auth.method)) {
      throw fail(401, 'update_authentication_required');
    }
    const origin = ctx.headers.get('origin');
    if (auth.method === 'cookie' && (ctx.headers.get('sec-fetch-site') === 'cross-site' || (origin && origin !== ctx.url.origin))) {
      throw fail(403, 'update_origin_forbidden');
    }
  };

  function register(router: GatewayRouter) {
    const noStore = { 'Cache-Control': 'no-store' };
    router.get('/api/system/update', route(async (ctx) => {
      authorize(ctx);
      const result = await get(ctx.query.get('channel'));
      return json(result, 'checkFailed' in result ? 502 : 200, noStore);
    }));
    router.post('/api/system/update', route(async (ctx) => {
      authorize(ctx);
      return json({ operation: await start(await body(ctx, 16 * 1024)) }, 202, noStore);
    }));
  }

  return { register, get, start, isBusy: busy, progress, getCachedState, subscribe };
}
