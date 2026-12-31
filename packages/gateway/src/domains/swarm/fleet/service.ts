import crypto from 'node:crypto';
import os from 'node:os';
import { GatewayHttpError } from '../../../core/errors.ts';
import { isRecord } from '../../../core/values.ts';
import type { FleetSkillAdapter, FleetSkillCaller } from '../../gui-customization/fleet.ts';
import { isTerminalStatus } from '../../remote-delegation/store.ts';
import type { RemoteDelegationRecord } from '../../remote-delegation/types.ts';
import {
  defaultHostAnnotations,
  formatFleetContext as formatFleetContextXml,
  type FleetHostNode,
  type FleetSnapshot,
} from '../../remote-hosts/fleet-types.ts';
import { HOST_EXEC_LIMITS } from '../../remote-hosts/host-exec.ts';
import { validHostFile, type FileTool, type HostFileInput } from '../../remote-hosts/host-files.ts';
import { probeLocalMachineProfile } from '../../remote-hosts/machine-profile.ts';
import type { Network, Offer } from '../contracts.ts';
import { createHostHandler } from './host-handler.ts';
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_PROFILE_TIMEOUT_MS,
  FLEET_HOST_BASE_URL,
  FLEET_SERVICE,
  hasControlChar,
  LOCAL_FLEET_CAPABILITIES,
  mapNetworkFailure,
  parseRemoteError,
  profileToFleetNode,
  sanitizeRemoteProfile,
  swarmHostId,
} from './protocol.ts';
import { createSwarmDelegationTracker, type TrackedSwarmDelegation } from './tracker.ts';
import type {
  DiscoveredSwarmPeer,
  RemoteHostProfilePayload,
  SwarmFleet,
  SwarmFleetAdapter,
  SwarmFleetOptions,
} from './types.ts';

interface BaseSnapshotView {
  readonly supported: boolean;
  readonly hubId: string;
  readonly self?: FleetHostNode;
  readonly hosts: readonly FleetHostNode[];
  readonly knownHubIds: ReadonlySet<string>;
  readonly knownHostIds: ReadonlySet<string>;
}

const isSwarmHostNode = (value: unknown): value is FleetHostNode =>
  isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string' && isRecord(value.annotations);

function groupOffersByDevice(
  offers: readonly Offer[],
  self: Network['self'],
  localHubId: string,
  now: () => number,
): Map<string, Offer[]> {
  const current = now();
  const grouped = new Map<string, Offer[]>();
  for (const offer of offers) {
    if (offer.service !== FLEET_SERVICE) continue;
    if (offer.expiresAt > 0 && offer.expiresAt <= current) continue;
    if (offer.deviceId === self.deviceId) continue;
    const metaHubId = typeof offer.metadata.hubId === 'string' ? offer.metadata.hubId.trim() : undefined;
    if (metaHubId && metaHubId === localHubId) continue;
    const bucket = grouped.get(offer.deviceId);
    if (bucket) bucket.push(offer);
    else grouped.set(offer.deviceId, [offer]);
  }
  for (const [deviceId, list] of grouped) {
    list.sort((a, b) => b.expiresAt - a.expiresAt || b.revision.localeCompare(a.revision) || a.id.localeCompare(b.id));
    // Keep offers from the newest instance of this device to avoid mixing stale restarted instances.
    const latestInstance = list[0]!.instanceId;
    grouped.set(deviceId, list.filter((offer) => offer.instanceId === latestInstance));
  }
  return grouped;
}

export function createFleet(network: Network, options: SwarmFleetOptions = {}): SwarmFleet {
  const now = options.now ?? Date.now;
  const profileTimeoutMs = options.profileTimeoutMs ?? DEFAULT_PROFILE_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const shutdown = new AbortController();
  let closed = false;

  const localHubId = options.hubId ?? network.self.instanceId;
  const tracker = createSwarmDelegationTracker(options.db);
  const followers = new Map<string, { controller: AbortController; done: Promise<void> }>();

  const handle = createHostHandler({
    self: network.self,
    options,
    isClosed: () => closed,
    shutdownSignal: shutdown.signal,
  });

  const publishMetadata: Record<string, unknown> = {
    protocol: 1,
    hubId: localHubId,
    deviceId: network.self.deviceId,
    instanceId: network.self.instanceId,
    name: options.selfName?.trim() || os.hostname() || network.self.deviceId,
    capabilities: LOCAL_FLEET_CAPABILITIES,
  };

  const unpublish = network.publish(FLEET_SERVICE, publishMetadata, handle);

  const readBaseSnapshot = async (): Promise<BaseSnapshotView> => {
    const knownHubIds = new Set<string>([localHubId, network.self.instanceId]);
    const knownHostIds = new Set<string>();

    if (options.getLocalFleet) {
      const full = await options.getLocalFleet();
      if (full.hubId) knownHubIds.add(full.hubId);
      if (full.self.instanceId) knownHubIds.add(full.self.instanceId);
      for (const host of full.hosts) {
        knownHostIds.add(host.id);
        if (host.instanceId) knownHubIds.add(host.instanceId);
      }
      if (options.base) {
        const baseRaw = await options.base.listFleet();
        if (isRecord(baseRaw) && Array.isArray(baseRaw.hosts)) {
          const baseHosts = baseRaw.hosts.filter(isSwarmHostNode);
          const baseSelf = isSwarmHostNode(baseRaw.self) ? baseRaw.self : undefined;
          return {
            supported: true,
            hubId: typeof baseRaw.hubId === 'string' ? baseRaw.hubId : full.hubId,
            self: baseSelf,
            hosts: baseHosts,
            knownHubIds,
            knownHostIds,
          };
        }
      }
      return {
        supported: true,
        hubId: full.hubId,
        self: full.self.annotations.agentAccess === 'off' ? undefined : full.self,
        hosts: full.hosts.filter((h) => h.annotations.agentAccess !== 'off'),
        knownHubIds,
        knownHostIds,
      };
    }

    if (options.base) {
      const baseRaw = await options.base.listFleet();
      if (isRecord(baseRaw) && Array.isArray(baseRaw.hosts)) {
        const baseHosts = baseRaw.hosts.filter(isSwarmHostNode);
        const baseSelf = isSwarmHostNode(baseRaw.self) ? baseRaw.self : undefined;
        const hubId = typeof baseRaw.hubId === 'string' ? baseRaw.hubId : localHubId;
        knownHubIds.add(hubId);
        if (baseSelf?.instanceId) knownHubIds.add(baseSelf.instanceId);
        for (const host of baseHosts) {
          knownHostIds.add(host.id);
          if (host.instanceId) knownHubIds.add(host.instanceId);
        }
        return {
          supported: true,
          hubId,
          self: baseSelf,
          hosts: baseHosts,
          knownHubIds,
          knownHostIds,
        };
      }
    }

    const machine = await probeLocalMachineProfile();
    const access = options.getSelfAccess ? await options.getSelfAccess() : 'off';
    const selfNode: FleetHostNode = {
      id: 'self',
      role: 'hub',
      name: options.selfName?.trim() || machine.hostname || os.hostname() || network.self.deviceId,
      source: 'local',
      state: 'connected',
      available: true,
      instanceId: localHubId,
      ...(options.version ? { version: options.version } : {}),
      machine,
      fleetCapabilities: LOCAL_FLEET_CAPABILITIES,
      annotations: { ...defaultHostAnnotations('self'), agentAccess: access },
      projects: [],
    };
    return {
      supported: true,
      hubId: localHubId,
      self: access === 'off' ? undefined : selfNode,
      hosts: [],
      knownHubIds,
      knownHostIds,
    };
  };

  const fetchPeerProfile = async (
    offers: readonly Offer[],
    includeModels: boolean,
    signal?: AbortSignal,
  ): Promise<{ ok: true; profile: RemoteHostProfilePayload } | { ok: false; denied: boolean; error: GatewayHttpError }> => {
    const primary = offers[0]!;
    const timeout = AbortSignal.timeout(profileTimeoutMs);
    const combined = signal ? AbortSignal.any([shutdown.signal, signal, timeout]) : AbortSignal.any([shutdown.signal, timeout]);
    const url = `${FLEET_HOST_BASE_URL}/api/yuri/host/profile${includeModels ? '?includeModels=1' : ''}`;
    let res: Response;
    try {
      res = await network.request(offers, new Request(url, { method: 'GET', signal: combined }));
    } catch (error) {
      const mapped = mapNetworkFailure(error, 'host_unavailable');
      return { ok: false, denied: mapped.status === 403, error: mapped };
    }
    if (!res.ok) {
      const mapped = await parseRemoteError(res, 'host_unavailable');
      return { ok: false, denied: mapped.status === 403, error: mapped };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return {
        ok: false,
        denied: false,
        error: new GatewayHttpError({ status: 502, code: 'remote_response_invalid', message: 'Invalid peer profile response' }),
      };
    }
    const profile = sanitizeRemoteProfile(body, primary);
    if (!profile) {
      return {
        ok: false,
        denied: false,
        error: new GatewayHttpError({ status: 502, code: 'remote_response_invalid', message: 'Invalid peer profile response' }),
      };
    }
    return { ok: true, profile };
  };

  const discoverSwarmPeers = async (
    baseView: BaseSnapshotView,
    signal?: AbortSignal,
  ): Promise<DiscoveredSwarmPeer[]> => {
    if (closed) return [];
    const grouped = groupOffersByDevice(network.list(FLEET_SERVICE), network.self, baseView.hubId, now);
    const candidates: Array<{ deviceId: string; offers: Offer[] }> = [];
    for (const [deviceId, offers] of grouped) {
      const primary = offers[0]!;
      const metaHubId = typeof primary.metadata.hubId === 'string' ? primary.metadata.hubId.trim() : undefined;
      // Deduplicate against already configured remote-hosts (including agentAccess='off' hosts)
      if (
        (metaHubId && baseView.knownHubIds.has(metaHubId)) ||
        baseView.knownHubIds.has(primary.instanceId) ||
        baseView.knownHostIds.has(deviceId) ||
        baseView.knownHostIds.has(swarmHostId(deviceId))
      ) {
        continue;
      }
      candidates.push({ deviceId, offers });
    }

    const probed = await Promise.allSettled(
      candidates.map(async ({ deviceId, offers }) => {
        const result = await fetchPeerProfile(offers, false, signal);
        if (!result.ok) return null;
        const { profile } = result;
        if (profile.annotations.agentAccess === 'off') return null;
        if (profile.hubId && baseView.knownHubIds.has(profile.hubId)) return null;
        return {
          deviceId,
          instanceId: profile.instanceId,
          ...(profile.hubId ? { hubId: profile.hubId } : {}),
          offers,
          node: profileToFleetNode(profile),
        } satisfies DiscoveredSwarmPeer;
      }),
    );

    const peers: DiscoveredSwarmPeer[] = [];
    const seenHubIds = new Set<string>(baseView.knownHubIds);
    for (const outcome of probed) {
      if (outcome.status !== 'fulfilled' || !outcome.value) continue;
      const peer = outcome.value;
      if (peer.hubId && seenHubIds.has(peer.hubId)) continue;
      if (peer.hubId) seenHubIds.add(peer.hubId);
      peers.push(peer);
    }
    return peers;
  };

  type ResolvedTarget =
    | { readonly kind: 'base'; readonly hostRef: string }
    | { readonly kind: 'swarm'; readonly peer: DiscoveredSwarmPeer };

  const resolveHostTarget = async (ref: string, signal?: AbortSignal): Promise<ResolvedTarget> => {
    const needle = ref.trim();
    if (!needle) throw new GatewayHttpError({ status: 400, code: 'validation_error', message: 'Host reference is required' });
    if (needle.toLowerCase() === 'self' || closed) {
      return { kind: 'base', hostRef: needle };
    }

    const baseView = await readBaseSnapshot();
    const peers = await discoverSwarmPeers(baseView, signal);

    type Candidate =
      | { readonly kind: 'base'; readonly node: FleetHostNode }
      | { readonly kind: 'swarm'; readonly peer: DiscoveredSwarmPeer; readonly node: FleetHostNode };

    const candidates: Candidate[] = [
      ...(baseView.self ? [{ kind: 'base' as const, node: baseView.self }] : []),
      ...baseView.hosts.map((node) => ({ kind: 'base' as const, node })),
      ...peers.map((peer) => ({ kind: 'swarm' as const, peer, node: peer.node })),
    ];

    const lower = needle.toLowerCase();
    const tiers: Array<(entry: Candidate) => boolean> = [
      (entry) => entry.node.id === needle || (entry.kind === 'swarm' && entry.peer.deviceId === needle),
      (entry) => entry.node.annotations.alias?.toLowerCase() === lower,
      (entry) => entry.node.name === needle,
    ];

    for (const matches of tiers) {
      const found = candidates.filter(matches);
      if (found.length > 1) {
        throw new GatewayHttpError({
          status: 409,
          code: 'host_ambiguous',
          message: `Host reference "${needle}" matches ${found.length} hosts`,
        });
      }
      if (found.length === 1) {
        const hit = found[0]!;
        return hit.kind === 'swarm'
          ? { kind: 'swarm', peer: hit.peer }
          : { kind: 'base', hostRef: hit.node.id };
      }
    }

    // If base exists, let base handle any edge case (e.g., disabled 'off' host returning 403 vs 404)
    if (options.base) {
      return { kind: 'base', hostRef: needle };
    }
    throw new GatewayHttpError({ status: 404, code: 'host_not_found', message: 'Host not found' });
  };

  const listFleet: SwarmFleetAdapter['listFleet'] = async (opts) => {
    if (closed) {
      if (options.base) return options.base.listFleet(opts);
      const baseView = await readBaseSnapshot();
      return { supported: baseView.supported, hubId: baseView.hubId, self: baseView.self, hosts: [...baseView.hosts] };
    }

    if (opts?.host) {
      const target = await resolveHostTarget(opts.host);
      if (target.kind === 'base') {
        if (!options.base) throw new GatewayHttpError({ status: 404, code: 'host_not_found', message: 'Host not found' });
        return options.base.listFleet({ host: target.hostRef });
      }
      const res = await fetchPeerProfile(target.peer.offers, true);
      if (!res.ok) throw res.error;
      if (res.profile.annotations.agentAccess === 'off') {
        throw new GatewayHttpError({ status: 403, code: 'host_access_denied', message: 'Host is disabled for agent access' });
      }
      return {
        host: profileToFleetNode(res.profile),
        models: [...(res.profile.models ?? [])],
        defaultModel: res.profile.defaultModel,
      };
    }

    const baseView = await readBaseSnapshot();
    const peers = await discoverSwarmPeers(baseView);
    return {
      supported: true,
      hubId: baseView.hubId,
      self: baseView.self,
      hosts: [...baseView.hosts, ...peers.map((peer) => peer.node)],
    };
  };

  const formatFleetContext = async (): Promise<string> => {
    if (closed && options.base?.formatFleetContext) {
      return await options.base.formatFleetContext();
    }
    const baseView = await readBaseSnapshot();
    const peers = await discoverSwarmPeers(baseView);
    const selfForXml: FleetHostNode = baseView.self ?? {
      id: 'self',
      role: 'hub',
      name: options.selfName?.trim() || os.hostname() || network.self.deviceId,
      source: 'local',
      state: 'connected',
      available: true,
      instanceId: baseView.hubId,
      annotations: { ...defaultHostAnnotations('self'), agentAccess: 'off' },
      projects: [],
    };
    const snapshot: FleetSnapshot = {
      supported: true,
      hubId: baseView.hubId,
      self: selfForXml,
      hosts: [...baseView.hosts, ...peers.map((peer) => peer.node)],
    };
    return formatFleetContextXml(snapshot);
  };

  const requireBase = (): FleetSkillAdapter => {
    if (!options.base) {
      throw new GatewayHttpError({ status: 501, code: 'fleet_unsupported', message: 'Fleet operation is unavailable.' });
    }
    return options.base;
  };

  const assertNotDelegatedSession = async (caller: FleetSkillCaller): Promise<void> => {
    if (caller.parentKind === 'session' && options.isDelegatedSession && (await options.isDelegatedSession(caller.parentId))) {
      throw new GatewayHttpError({
        status: 403,
        code: 'delegation_recursion_denied',
        message: 'This session was started by a remote delegation and may not delegate or execute on other hosts.',
      });
    }
  };

  const requestPeerJson = async (
    offers: readonly Offer[],
    op: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    fallbackCode = 'fleet_operation_failed',
  ): Promise<Record<string, unknown>> => {
    const combined = signal ? AbortSignal.any([shutdown.signal, signal]) : shutdown.signal;
    const req = new Request(`${FLEET_HOST_BASE_URL}/api/yuri/host/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: combined,
    });
    let res: Response;
    try {
      res = await network.request(offers, req);
    } catch (error) {
      throw mapNetworkFailure(error, fallbackCode);
    }
    if (!res.ok) {
      throw await parseRemoteError(res, fallbackCode);
    }
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      parsed = undefined;
    }
    if (!isRecord(parsed)) {
      throw new GatewayHttpError({
        status: 502,
        code: 'remote_response_invalid',
        message: `Remote host_${op} returned an invalid response.`,
      });
    }
    return parsed;
  };

  const fileOnHost: SwarmFleetAdapter['fileOnHost'] = async (
    tool: FileTool,
    input: HostFileInput,
    caller: FleetSkillCaller,
    signal?: AbortSignal,
  ) => {
    await assertNotDelegatedSession(caller);
    if (!validHostFile(tool, input)) {
      throw new GatewayHttpError({ status: 400, code: 'validation_error', message: 'Invalid host file arguments.' });
    }
    const target = await resolveHostTarget(input.host, signal);
    if (target.kind === 'base') {
      return requireBase().fileOnHost(tool, { ...input, host: target.hostRef }, caller, signal);
    }
    const { host: _ignoredHost, ...payload } = input;
    const result = await requestPeerJson(target.peer.offers, tool, payload, signal, `remote_${tool}_failed`);
    const valid =
      tool === 'write'
        ? result.bytes === Buffer.byteLength(input.content!)
        : tool === 'edit'
          ? result.replacements === input.edits!.length
          : typeof result.text === 'string' &&
            typeof result.truncated === 'boolean' &&
            (tool !== 'read' || !result.truncated || (typeof result.nextOffset === 'number' && result.nextOffset > (input.offset ?? 1)));
    if (!valid) {
      throw new GatewayHttpError({
        status: 502,
        code: 'remote_response_invalid',
        message: `Invalid host_${tool} response.`,
      });
    }
    return result;
  };

  const execOnHost: SwarmFleetAdapter['execOnHost'] = async (input, caller, signal) => {
    await assertNotDelegatedSession(caller);
    const command = typeof input.command === 'string' ? input.command : '';
    if (!command.trim() || command.length > HOST_EXEC_LIMITS.commandMax || command.includes('\0')) {
      throw new GatewayHttpError({
        status: 400,
        code: 'validation_error',
        message: `command must be 1..${HOST_EXEC_LIMITS.commandMax} characters without NUL bytes.`,
      });
    }
    if (typeof input.host !== 'string' || !input.host.trim()) {
      throw new GatewayHttpError({ status: 400, code: 'validation_error', message: 'host is required.' });
    }
    for (const key of ['timeoutMs', 'maxOutputBytes'] as const) {
      const value = input[key];
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
        throw new GatewayHttpError({ status: 400, code: 'validation_error', message: `${key} must be a finite number.` });
      }
    }
    if (input.cwd !== undefined && (typeof input.cwd !== 'string' || !input.cwd.trim() || hasControlChar(input.cwd, true))) {
      throw new GatewayHttpError({ status: 400, code: 'validation_error', message: 'cwd must be a non-empty path.' });
    }

    const target = await resolveHostTarget(input.host, signal);
    if (target.kind === 'base') {
      return requireBase().execOnHost({ ...input, host: target.hostRef }, caller, signal);
    }
    const payload: Record<string, unknown> = {
      command,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
    };
    return requestPeerJson(target.peer.offers, 'exec', payload, signal, 'remote_exec_failed');
  };

  const resolveDeviceOffers = (deviceId: string): readonly Offer[] => {
    const grouped = groupOffersByDevice(network.list(FLEET_SERVICE), network.self, localHubId, now);
    const offers = grouped.get(deviceId);
    if (!offers || offers.length === 0) {
      throw new GatewayHttpError({
        status: 503,
        code: 'host_unavailable',
        message: `Swarm host "${swarmHostId(deviceId)}" is currently unavailable.`,
      });
    }
    return offers;
  };

  const normalizeDelegationRecord = (
    raw: unknown,
    meta: {
      readonly deviceId: string;
      readonly hostId: string;
      readonly hostName: string;
      readonly hostAlias?: string;
    },
    caller: { readonly parentKind: FleetSkillCaller['parentKind']; readonly parentId: string },
  ): RemoteDelegationRecord => {
    if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.status !== 'string') {
      throw new GatewayHttpError({
        status: 502,
        code: 'remote_response_invalid',
        message: 'Remote host returned an invalid delegation record.',
      });
    }
    const base = raw as unknown as RemoteDelegationRecord;
    return {
      ...base,
      hostId: meta.hostId,
      hostName: meta.hostName,
      ...(meta.hostAlias ? { hostAlias: meta.hostAlias } : {}),
      parentKind: caller.parentKind,
      parentId: caller.parentId,
    };
  };

  const stopFollower = (id: string) => {
    const existing = followers.get(id);
    if (!existing) return;
    existing.controller.abort();
    followers.delete(id);
  };

  const sleepWithSignal = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      if (ms <= 0 || signal.aborted) return resolve();
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      signal.addEventListener('abort', finish, { once: true });
    });

  const startAsyncFollower = (tracked: TrackedSwarmDelegation) => {
    if (closed || (!options.onDelegationSettled && !options.onWaitingInput)) return;
    if (isTerminalStatus(tracked.lastRecord.status)) return;
    if (followers.has(tracked.id)) return;

    const controller = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, controller.signal]);
    const done = (async () => {
      let lastStatus = tracked.lastRecord.status;
      let lastPendingId = tracked.lastRecord.report?.pendingRequest?.id;
      let consecutiveFailures = 0;

      while (!signal.aborted) {
        await sleepWithSignal(pollIntervalMs, signal);
        if (signal.aborted) return;

        const current = tracker.get(tracked.id);
        if (!current || isTerminalStatus(current.lastRecord.status)) return;

        try {
          const offers = resolveDeviceOffers(current.deviceId);
          const response = await requestPeerJson(
            offers,
            'status',
            { delegationId: current.remoteDelegationId },
            signal,
            'remote_status_failed',
          );
          const updated = normalizeDelegationRecord(
            response.delegation,
            {
              deviceId: current.deviceId,
              hostId: current.hostId,
              hostName: current.hostName,
              hostAlias: current.hostAlias,
            },
            { parentKind: current.parentKind, parentId: current.parentId },
          );
          consecutiveFailures = 0;
          tracker.upsert({ ...current, lastRecord: updated, updatedAt: now() });

          if (updated.status === 'waiting_input') {
            const pendingId = updated.report?.pendingRequest?.id;
            if (lastStatus !== 'waiting_input' || pendingId !== lastPendingId) {
              lastStatus = updated.status;
              lastPendingId = pendingId;
              try {
                await options.onWaitingInput?.(updated);
              } catch {
                // Wake-up failures must not break polling.
              }
            }
            continue;
          }

          lastStatus = updated.status;
          if (isTerminalStatus(updated.status)) {
            if (updated.status === 'completed' || updated.status === 'failed') {
              try {
                await options.onDelegationSettled?.(updated);
              } catch {
                // Wake-up failures must not lose persisted state.
              }
            }
            return;
          }
        } catch (error) {
          if (signal.aborted) return;
          const mapped = mapNetworkFailure(error);
          if (mapped.status === 403 || mapped.status === 404) return;
          consecutiveFailures += 1;
          if (consecutiveFailures > 20) return;
        }
      }
    })()
      .catch(() => {})
      .finally(() => {
        if (followers.get(tracked.id)?.controller === controller) {
          followers.delete(tracked.id);
        }
      });

    followers.set(tracked.id, { controller, done });
  };

  const scopedLaunchKey = (caller: FleetSkillCaller, rawKey: string): string =>
    crypto
      .createHash('sha256')
      .update(JSON.stringify(['swarm-fleet-lk', network.self.deviceId, caller.parentKind, caller.parentId, rawKey]))
      .digest('hex');

  const delegate: SwarmFleetAdapter['delegate'] = async (input, caller, signal) => {
    await assertNotDelegatedSession(caller);

    const delegationId = typeof input.delegationId === 'string' && input.delegationId.trim() ? input.delegationId.trim() : undefined;
    if (delegationId) {
      const tracked = tracker.get(delegationId);
      if (!tracked) {
        return requireBase().delegate(input, caller, signal);
      }
      if (tracked.parentKind !== caller.parentKind || tracked.parentId !== caller.parentId) {
        throw new GatewayHttpError({
          status: 403,
          code: 'delegation_forbidden',
          message: 'This delegation belongs to another parent.',
        });
      }
      if (typeof input.host === 'string' && input.host.trim()) {
        const resolved = await resolveHostTarget(input.host, signal);
        if (resolved.kind !== 'swarm' || resolved.peer.deviceId !== tracked.deviceId) {
          throw new GatewayHttpError({
            status: 400,
            code: 'validation_error',
            message: 'host does not match the delegation being continued.',
          });
        }
      }
      const offers = resolveDeviceOffers(tracked.deviceId);
      const response = await requestPeerJson(
        offers,
        'delegate',
        {
          delegationId: tracked.remoteDelegationId,
          prompt: input.task,
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.wait ? { wait: input.wait } : {}),
        },
        signal,
        'remote_launch_failed',
      );
      const record = normalizeDelegationRecord(
        response.delegation,
        {
          deviceId: tracked.deviceId,
          hostId: tracked.hostId,
          hostName: tracked.hostName,
          hostAlias: tracked.hostAlias,
        },
        caller,
      );
      const nextTracked: TrackedSwarmDelegation = {
        ...tracked,
        lastRecord: record,
        updatedAt: now(),
      };
      tracker.upsert(nextTracked);
      if (input.wait !== 'sync' && !isTerminalStatus(record.status)) {
        startAsyncFollower(nextTracked);
      }
      return record;
    }

    const hostRef = typeof input.host === 'string' ? input.host.trim() : '';
    if (!hostRef) {
      throw new GatewayHttpError({ status: 400, code: 'validation_error', message: 'host is required.' });
    }
    const target = await resolveHostTarget(hostRef, signal);
    if (target.kind === 'base') {
      return requireBase().delegate({ ...input, host: target.hostRef }, caller, signal);
    }

    const rawLaunchKey = typeof input.launchKey === 'string' && input.launchKey.trim() ? input.launchKey.trim() : undefined;
    if (rawLaunchKey) {
      const existing = tracker.findByLaunchKey(rawLaunchKey);
      if (existing && (existing.parentKind !== caller.parentKind || existing.parentId !== caller.parentId)) {
        throw new GatewayHttpError({
          status: 409,
          code: 'launch_key_conflict',
          message: 'launchKey is already used by another caller.',
        });
      }
    }

    let inheritedModel = caller.model;
    if (!inheritedModel && input.model === undefined && input.mode !== 'assistant' && options.resolveCallerModel) {
      inheritedModel = await options.resolveCallerModel(caller, signal);
    }

    const effectiveLaunchKey = rawLaunchKey ? scopedLaunchKey(caller, rawLaunchKey) : `lk_${crypto.randomUUID()}`;
    const payload: Record<string, unknown> = {
      prompt: input.task,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.directory ? { directory: input.directory } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.model === undefined && inheritedModel ? { inheritedModel } : {}),
      ...(input.assistantId ? { assistantId: input.assistantId } : {}),
      ...(input.wait ? { wait: input.wait } : {}),
      launchKey: effectiveLaunchKey,
    };

    const response = await requestPeerJson(target.peer.offers, 'delegate', payload, signal, 'remote_launch_failed');
    const record = normalizeDelegationRecord(
      response.delegation,
      {
        deviceId: target.peer.deviceId,
        hostId: target.peer.node.id,
        hostName: target.peer.node.name,
        hostAlias: target.peer.node.annotations.alias,
      },
      caller,
    );

    const tracked: TrackedSwarmDelegation = {
      id: record.id,
      remoteDelegationId: record.id,
      deviceId: target.peer.deviceId,
      hostId: target.peer.node.id,
      hostName: target.peer.node.name,
      ...(target.peer.node.annotations.alias ? { hostAlias: target.peer.node.annotations.alias } : {}),
      parentKind: caller.parentKind,
      parentId: caller.parentId,
      ...(rawLaunchKey ? { launchKey: rawLaunchKey } : {}),
      lastRecord: record,
      createdAt: record.createdAt || now(),
      updatedAt: record.updatedAt || now(),
    };
    tracker.upsert(tracked);

    if (input.wait !== 'sync' && !isTerminalStatus(record.status)) {
      startAsyncFollower(tracked);
    }
    return record;
  };

  const getStatus: SwarmFleetAdapter['getStatus'] = async (input, caller) => {
    const delegationId = typeof input.delegationId === 'string' && input.delegationId.trim() ? input.delegationId.trim() : undefined;
    if (delegationId) {
      const tracked = tracker.get(delegationId);
      if (!tracked) {
        return requireBase().getStatus(input, caller);
      }
      if (tracked.parentKind !== caller.parentKind || tracked.parentId !== caller.parentId) {
        throw new GatewayHttpError({ status: 404, code: 'delegation_not_found', message: 'Delegation not found' });
      }
      if (closed) {
        return { delegation: tracked.lastRecord };
      }
      const offers = resolveDeviceOffers(tracked.deviceId);
      const response = await requestPeerJson(
        offers,
        'status',
        { delegationId: tracked.remoteDelegationId },
        undefined,
        'remote_status_failed',
      );
      const updated = normalizeDelegationRecord(
        response.delegation,
        {
          deviceId: tracked.deviceId,
          hostId: tracked.hostId,
          hostName: tracked.hostName,
          hostAlias: tracked.hostAlias,
        },
        caller,
      );
      tracker.upsert({ ...tracked, lastRecord: updated, updatedAt: now() });
      return { delegation: updated };
    }

    const limit = Math.min(Math.max(Math.trunc(input.limit ?? 20) || 20, 1), 100);
    const basePromise = options.base
      ? options.base.getStatus({ ...input, parentId: caller.parentId, limit }, caller)
      : Promise.resolve({ delegations: [] });
    const trackedList = tracker.listForParent(caller.parentKind, caller.parentId, limit);

    const refreshSwarm = closed
      ? Promise.resolve(trackedList.map((item) => item.lastRecord))
      : Promise.all(
          trackedList.map(async (item) => {
            if (isTerminalStatus(item.lastRecord.status)) return item.lastRecord;
            try {
              const offers = resolveDeviceOffers(item.deviceId);
              const response = await requestPeerJson(
                offers,
                'status',
                { delegationId: item.remoteDelegationId },
                undefined,
                'remote_status_failed',
              );
              const updated = normalizeDelegationRecord(
                response.delegation,
                {
                  deviceId: item.deviceId,
                  hostId: item.hostId,
                  hostName: item.hostName,
                  hostAlias: item.hostAlias,
                },
                caller,
              );
              tracker.upsert({ ...item, lastRecord: updated, updatedAt: now() });
              return updated;
            } catch {
              // Preserve last known record when one remote host is temporarily unreachable.
              return item.lastRecord;
            }
          }),
        );

    const [baseRaw, swarmRecords] = await Promise.all([basePromise, refreshSwarm]);
    const baseRecords =
      isRecord(baseRaw) && Array.isArray(baseRaw.delegations)
        ? (baseRaw.delegations as RemoteDelegationRecord[])
        : [];
    const byId = new Map<string, RemoteDelegationRecord>();
    for (const rec of baseRecords) {
      if (rec && typeof rec.id === 'string') byId.set(rec.id, rec);
    }
    for (const rec of swarmRecords) {
      byId.set(rec.id, rec);
    }
    const merged = [...byId.values()]
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
      .slice(0, limit);
    return { delegations: merged };
  };

  const cancel: SwarmFleetAdapter['cancel'] = async (delegationId, caller) => {
    const id = delegationId.trim();
    const tracked = tracker.get(id);
    if (!tracked) {
      return requireBase().cancel(delegationId, caller);
    }
    if (tracked.parentKind !== caller.parentKind || tracked.parentId !== caller.parentId) {
      throw new GatewayHttpError({ status: 404, code: 'delegation_not_found', message: 'Delegation not found' });
    }
    const offers = resolveDeviceOffers(tracked.deviceId);
    const response = await requestPeerJson(
      offers,
      'cancel',
      { delegationId: tracked.remoteDelegationId },
      undefined,
      'remote_cancel_failed',
    );
    const updated = normalizeDelegationRecord(
      response.delegation,
      {
        deviceId: tracked.deviceId,
        hostId: tracked.hostId,
        hostName: tracked.hostName,
        hostAlias: tracked.hostAlias,
      },
      caller,
    );
    tracker.upsert({ ...tracked, lastRecord: updated, updatedAt: now() });
    if (isTerminalStatus(updated.status)) {
      stopFollower(tracked.id);
    }
    return { delegation: updated };
  };

  const adapter: SwarmFleetAdapter = {
    listFleet,
    fileOnHost,
    execOnHost,
    delegate,
    getStatus,
    cancel,
    formatFleetContext,
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    shutdown.abort();
    unpublish();
    const active = [...followers.values()];
    for (const entry of active) entry.controller.abort();
    await Promise.allSettled(active.map((entry) => entry.done));
    followers.clear();
  };

  return {
    ...adapter,
    adapter,
    handle,
    close,
  };
}
