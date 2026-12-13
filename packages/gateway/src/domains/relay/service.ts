/** Relay configuration, host lifecycle and the `/api/yuri/relay/*` routes. */
import path from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { GatewayConfig, type GatewayConfigData } from '../../core/config.ts';
import { NativeEngine, type NativeEngineService } from '../../core/native-engine.ts';
import { RouteTier, type GatewayRouter, type RouteContext } from '../../core/router.ts';
import { httpError, readBody, route } from '../auth/http.ts';
import { AuthSecurityService, type AuthSecurity } from '../auth/service.ts';
import type { DialUpstreamSocket } from '../realtime/upstream-ws.ts';
import { startRelayHostClient, type RelayStatus } from './host-client.ts';
import { createRelayHostLock, createRelayIdentityLoader } from './identity.ts';

export const DEFAULT_RELAY_URL = 'wss://relay.useyuri.top/ws';
export const RELAY_HOST_UNAVAILABLE_MESSAGE =
  'Relay host is not available in development or test mode';
const CLAIM_WATCH_INTERVAL_MS = 30_000;
const REPLACEMENT_SYNC_WINDOW_MS = 3000;

/** Dev instances share the data dir with the installed app and must never take over its relay. */
export const isRelayHostRuntime = (config: Pick<GatewayConfigData, 'runtime' | 'devMode'>): boolean =>
  config.runtime === 'ssh-remote'
  || ((config.runtime === 'desktop' || config.runtime === 'web') && !config.devMode);

/** `ws(s)://host[:port]/path` only; userinfo is rejected, query and fragment are dropped. */
export function canonicalizeRelayUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if ((url.protocol !== 'ws:' && url.protocol !== 'wss:') || url.username || url.password) return null;
    url.hash = '';
    url.search = '';
    return url.toString();
  } catch {
    return null;
  }
}

const canonicalList = (value: unknown): string[] =>
  Array.isArray(value) ? [...new Set(value.map(canonicalizeRelayUrl).filter((u): u is string => u !== null))] : [];

export interface RelayHostOptions {
  readonly auth: AuthSecurity;
  /** The port the gateway actually listens on; defaults to `config.port`. */
  readonly getLocalPort?: () => number;
  readonly dial?: DialUpstreamSocket;
  readonly fetch?: typeof fetch;
}

export function createRelayHostService(config: GatewayConfigData, engine: NativeEngineService, options: RelayHostOptions) {
  const { auth } = options;
  const { settings } = auth;
  const identity = createRelayIdentityLoader(settings, engine);
  const lock = createRelayHostLock(path.join(config.dataDir, 'relay-host.lock'));
  const clients = new Map<string, ReturnType<typeof startRelayHostClient>>();
  // Different proxy paths can terminate at the same single-control Relay. Require
  // reciprocal 4001 closes paired with a fresh sync, never just a matching hostname.
  const replacedBy = new Map<string, { url: string; syncedAt: number }>();
  const shouldStandBy = (url: string, replacedAt: number | null, previousSync: number | null) => {
    const peer = replacedBy.get(url)?.url;
    if (peer && replacedBy.get(peer)?.url === url && clients.get(peer)?.syncedAt() != null) return true;
    if (replacedAt === null) return false;
    const hostname = new URL(url).hostname;
    for (const [other, client] of clients) {
      const synced = client.syncedAt();
      if (other === url || synced === null || Math.abs(synced - replacedAt) > REPLACEMENT_SYNC_WINDOW_MS) continue;
      if (new URL(other).hostname !== hostname) continue;
      replacedBy.set(url, { url: other, syncedAt: synced });
      const reverse = replacedBy.get(other);
      if (reverse?.url !== url) return false;
      if (reverse.syncedAt === previousSync) return true;
      replacedBy.delete(other);
      return false;
    }
    replacedBy.delete(url);
    return false;
  };
  let standbyError: string | null = null;
  let watch: ReturnType<typeof setInterval> | null = null;
  const allowed = isRelayHostRuntime(config);

  const readConfig = async () => {
    const stored = ((await settings.read()).privateRelay ?? {}) as Record<string, unknown>;
    // The environment URL only bootstraps hosts without a saved primary.
    const relayUrl =
      canonicalizeRelayUrl(stored.relayUrl) ?? canonicalizeRelayUrl(process.env.YURI_RELAY_URL) ?? DEFAULT_RELAY_URL;
    const extraRelayUrls = canonicalList(stored.extraRelayUrls).filter((url) => url !== relayUrl);
    return { enabled: stored.enabled === true, relayUrl, extraRelayUrls, relayUrls: [relayUrl, ...extraRelayUrls] };
  };

  const writeConfig = (next: { enabled: boolean; relayUrl: string; extraRelayUrls: string[] }) =>
    settings.update((current) => ({
      ...current,
      privateRelay: {
        enabled: next.enabled,
        relayUrl: next.relayUrl,
        extraRelayUrls: next.extraRelayUrls.filter((url) => url !== next.relayUrl),
      },
    }));

  const stopClient = (url: string) => {
    clients.get(url)?.stop();
    clients.delete(url);
    replacedBy.delete(url);
    for (const [other, winner] of replacedBy) if (winner.url === url) replacedBy.delete(other);
  };

  // Bumped by stop(), so a start still awaiting the identity cannot revive a stopped host.
  let generation = 0;

  const stop = () => {
    generation += 1;
    if (watch) clearInterval(watch);
    watch = null;
    for (const url of [...clients.keys()]) stopClient(url);
    lock.release();
    standbyError = null;
  };

  const standBy = () => {
    standbyError = `relay host is owned by another local Yuri process (pid ${lock.liveClaimantPid()})`;
  };

  const ensureWatch = () => {
    if (watch) return;
    watch = setInterval(() => {
      void (async () => {
        if (clients.size > 0) {
          // The loser must stop reconnecting, or both keep replacing each other.
          if (!lock.holdsClaim() && lock.liveClaimantPid() !== null) {
            for (const url of [...clients.keys()]) stopClient(url);
            standBy();
          }
        } else if (standbyError && lock.tryClaim()) {
          await start((await readConfig()).relayUrls);
        }
      })().catch(() => console.warn('[relay] claim watch failed'));
    }, CLAIM_WATCH_INTERVAL_MS);
    watch.unref?.();
  };

  const start = async (urls: string[], force = false) => {
    if (!allowed) return;
    if (!urls.some((url) => !clients.has(url))) return;
    if (!(force ? lock.forceClaim() : lock.tryClaim())) {
      standBy();
      ensureWatch();
      return;
    }
    standbyError = null;
    const startedAt = generation;
    const relayIdentity = await identity();
    if (startedAt !== generation) return;
    for (const relayUrl of urls) {
      if (clients.has(relayUrl)) continue;
      clients.set(
        relayUrl,
        startRelayHostClient({
          engine,
          relayUrl,
          identity: relayIdentity,
          getLocalPort: options.getLocalPort ?? (() => config.port),
          authorizeRequest: auth.authorizeRelayRequest,
          shouldStandBy: (replacedAt, previousSync) => shouldStandBy(relayUrl, replacedAt, previousSync),
          onStatus: (status) => {
            if (status.state === 'connected') return;
            for (const [other, winner] of replacedBy) {
              if (winner.url === relayUrl) clients.get(other)?.resume(status.state === 'disabled');
            }
          },
          dial: options.dial,
          fetch: options.fetch,
        }),
      );
    }
    ensureWatch();
  };

  const aggregate = (): RelayStatus => {
    const all = [...clients.values()].map((client) => client.getStatus());
    if (!all.length) return { state: standbyError ? 'standby' : 'disabled', lastError: standbyError, connectedClients: 0 };
    const state = all.some((s) => s.state === 'connected')
      ? 'connected'
      : all.some((s) => s.state === 'connecting') ? 'connecting' : 'error';
    return {
      state,
      lastError: all.map((s) => s.lastError).find(Boolean) ?? null,
      connectedClients: all.reduce((sum, s) => sum + s.connectedClients, 0),
    };
  };

  const getStatus = async () => {
    if (!allowed) {
      return {
        enabled: false,
        hostAllowed: false,
        state: 'unavailable',
        serverId: null,
        connectedClients: 0,
        lastError: RELAY_HOST_UNAVAILABLE_MESSAGE,
      };
    }
    const current = await readConfig();
    const { serverId, hostEncPubJwk } = await identity();
    const live = aggregate();
    return {
      enabled: current.enabled,
      hostAllowed: true,
      state: live.state,
      serverId,
      hostEncPubJwk,
      connectedClients: live.connectedClients,
      relayUrl: current.relayUrl,
      relayUrls: current.relayUrls,
      endpoints: current.relayUrls.map((relayUrl) => {
        const entry = clients.get(relayUrl)?.getStatus();
        return {
          relayUrl,
          state: entry?.state ?? 'disabled',
          connectedClients: entry?.connectedClients ?? 0,
          ...(entry?.lastError ? { lastError: entry.lastError } : {}),
        };
      }),
      relayUrlLocked: false,
      ...(live.lastError ? { lastError: live.lastError } : {}),
    };
  };

  const candidate = async (relayUrl: string) => {
    const { serverId, hostEncPubJwk } = await identity();
    return { type: 'relay' as const, relayUrl, serverId, hostEncPubJwk, priority: 30 };
  };

  const assertAllowed = () => {
    if (!allowed) throw httpError(403, RELAY_HOST_UNAVAILABLE_MESSAGE, 'RELAY_HOST_UNAVAILABLE');
  };

  const requireUrl = (value: unknown) => {
    const url = canonicalizeRelayUrl(value);
    if (!url) throw httpError(400, 'Relay URL must use ws:// or wss://', 'INVALID_RELAY_URL');
    return url;
  };

  /** Creating a relay pairing link is the demand signal. A new endpoint is appended, never replaces. */
  const ensureEnabledForPairing = async (requested?: string) => {
    assertAllowed();
    const current = await readConfig();
    const target = requested === undefined ? current.relayUrl : requireUrl(requested);
    const extraRelayUrls = current.relayUrls.includes(target) ? current.extraRelayUrls : [...current.extraRelayUrls, target];
    await writeConfig({ enabled: true, relayUrl: current.relayUrl, extraRelayUrls });
    await start((await readConfig()).relayUrls, true);
    return candidate(target);
  };

  const getPairingCandidates = async () => {
    if (!allowed) return [];
    const current = await readConfig();
    return current.enabled ? Promise.all(current.relayUrls.map(candidate)) : [];
  };

  /** Runs the host only while a paired device or pending pairing uses the relay. */
  const reconcile = async () => {
    if (!allowed) return;
    const demand = (await auth.clients.hasActiveRelayClients()) || (await auth.pairing.hasActiveRelaySession());
    const current = await readConfig();
    // SSH-managed remotes keep an explicit opt-in even without a paired device.
    if (demand || (current.enabled && config.runtime === 'ssh-remote')) {
      if (!current.enabled) await writeConfig({ ...current, enabled: true });
      await start(current.relayUrls);
    } else {
      if (current.enabled) await writeConfig({ ...current, enabled: false });
      stop();
    }
  };

  return {
    isHostAllowed: () => allowed,
    getStatus,
    getServerId: async () => (allowed ? (await identity()).serverId : null),
    getPairingCandidates,
    getPairingCandidate: async (input: { ensureEnabled: boolean; relayUrl?: string }) => {
      if (input.ensureEnabled) return ensureEnabledForPairing(input.relayUrl);
      return (await getPairingCandidates())[0] ?? null;
    },
    ensureEnabledForPairing,
    reconcile,
    async enable(relayUrl?: unknown) {
      assertAllowed();
      const current = await readConfig();
      const primary = relayUrl === undefined ? current.relayUrl : requireUrl(relayUrl);
      await writeConfig({ enabled: true, relayUrl: primary, extraRelayUrls: current.extraRelayUrls });
      if (primary !== current.relayUrl) stopClient(current.relayUrl);
      await start((await readConfig()).relayUrls, true);
      return getStatus();
    },
    async disable() {
      assertAllowed();
      await writeConfig({ ...(await readConfig()), enabled: false });
      stop();
      return getStatus();
    },
    /** Replaces the list of additional endpoints; the primary is never touched. */
    async setExtraEndpoints(urls: unknown[]) {
      assertAllowed();
      const requested = urls.map(requireUrl);
      const current = await readConfig();
      const extraRelayUrls = [...new Set(requested)].filter((url) => url !== current.relayUrl);
      await writeConfig({ enabled: current.enabled, relayUrl: current.relayUrl, extraRelayUrls });
      if (current.enabled) {
        for (const url of current.extraRelayUrls) if (!extraRelayUrls.includes(url)) stopClient(url);
        await start([current.relayUrl, ...extraRelayUrls], true);
      }
      return getStatus();
    },
    startIfEnabled: async () => {
      const current = await readConfig();
      if (current.enabled) await start(current.relayUrls);
    },
    stop,
  };
}

export type RelayHost = ReturnType<typeof createRelayHostService>;

export class RelayHostService extends Context.Service<RelayHostService, RelayHost>()('@yuriai/gateway/RelayHostService') {}

export const RelayHostServiceLive = (options: Omit<RelayHostOptions, 'auth'> = {}) =>
  Layer.effect(
    RelayHostService,
    Effect.gen(function* () {
      const config = yield* GatewayConfig;
      const engine = yield* NativeEngine;
      const auth = yield* AuthSecurityService;
      return yield* Effect.acquireRelease(
        Effect.sync(() => createRelayHostService(config, engine, { ...options, auth })),
        (service) => Effect.sync(() => service.stop()),
      );
    }),
  );

/** Also connects pairing, `/health` and device revocation to the relay. */
export function registerRelayRoutes(router: GatewayRouter, service: RelayHost, auth: AuthSecurity): void {
  const tier = RouteTier.YURI_CORE_AND_REALTIME;
  auth.setRelayHooks({
    getPairingCandidate: service.getPairingCandidate,
    getPairingCandidates: service.getPairingCandidates,
    getStatus: service.getStatus,
    reconcile: service.reconcile,
    getServerId: service.getServerId,
  });

  /** A UI session, local desktop shell, or password-authenticated SSH desktop operator; never a paired remote client or relayed request. */
  const isOwner = async (ctx: RouteContext) => {
    if (ctx.headers.has('x-yuri-relay-connection')) return false;
    const identity = await auth.authenticate(ctx.request, { allowUrlToken: false });
    if (!identity) return false;
    if (identity.clientId) {
      const client = await auth.clients.get(identity.clientId);
      return client?.clientKind === 'desktop-local'
        || (client?.clientKind === 'desktop' && client.authMethod === 'password');
    }
    return identity.method === 'cookie' || identity.method === 'loopback';
  };

  router.get('/api/yuri/relay/status', route(async () => Response.json(await service.getStatus())), tier);
  router.post('/api/yuri/relay/enable', route(async (ctx) => {
    if (!(await isOwner(ctx))) throw httpError(403, 'Only the owner UI session can enable private relay', 'OWNER_REQUIRED');
    return Response.json(await service.enable((await readBody(ctx.request, 16 * 1024)).relayUrl));
  }), tier);
  router.post('/api/yuri/relay/disable', route(async (ctx) => {
    if (!(await isOwner(ctx))) throw httpError(403, 'Only the owner UI session can disable private relay', 'OWNER_REQUIRED');
    return Response.json(await service.disable());
  }), tier);
  router.post('/api/yuri/relay/endpoints', route(async (ctx) => {
    const { relayUrls } = await readBody(ctx.request, 16 * 1024);
    if (!Array.isArray(relayUrls)) throw httpError(400, 'relayUrls must be an array of ws:// or wss:// endpoints');
    if (!(await isOwner(ctx))) throw httpError(403, 'Only the owner UI session can manage relay endpoints', 'OWNER_REQUIRED');
    return Response.json(await service.setExtraEndpoints(relayUrls));
  }), tier);
}
